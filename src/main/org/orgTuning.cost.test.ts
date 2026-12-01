import { describe, expect, it } from 'vitest';
import { moveStepModel, orgTuning, type OrgTuningRun, type OrgTuningWorker } from './orgTuning';
import type { Flow } from '../../shared/flows/schema';

const NOW = 100 * 86_400_000;
const DAY = 86_400_000;
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';

const worker = (id: string, over: Partial<OrgTuningWorker> = {}): OrgTuningWorker => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  managerKey: 'U0PAT',
  tools: [],
  roleToolsAlways: false,
  alwaysAllow: [],
  ...over,
});

let n = 0;
const run = (workerId: string, steps: Array<[string, string, string, number]>, over: Partial<OrgTuningRun> = {}): OrgTuningRun => ({
  id: `r${++n}`,
  workerId,
  flowId: 'digest',
  createdAt: NOW - DAY,
  ranSteps: steps.map((s) => s[0]),
  stepLabels: { plan: 'Plan', format: 'Format' },
  flowName: 'Digest',
  stepCosts: steps.map(([stepId, role, model, costUSD]) => ({ stepId, role, backend: 'claude', model, costUSD })),
  ...over,
});

const base = { now: NOW, cleared: [] as string[] };
const kinds = (s: ReturnType<typeof orgTuning>) => s.map((x) => x.action.kind);

describe('org tuning: what costs more than the work needs', () => {
  it('suggests a Fast ceiling when workers that do not write code spend on Thinking steps', () => {
    const runs = [1, 2, 3].map(() => run('ada', [['plan', 'planner', OPUS, 4]]));
    const s = orgTuning({ ...base, runs, workers: [worker('ada')] });
    expect(s.find((x) => x.action.kind === 'setCeiling')).toMatchObject({
      title: 'Limit workers that don’t write code to Fast models',
      action: { kind: 'setCeiling', ceiling: 'fast' },
      runs: 3,
      workers: ['Ada'],
    });
  });

  it('only keeps them off Frontier when Frontier is all they overspend on', () => {
    const runs = [1, 2, 3].map(() => run('ada', [['plan', 'planner', 'claude-fable-5-2', 4]]));
    const s = orgTuning({ ...base, runs, workers: [worker('ada')] });
    expect(s.find((x) => x.action.kind === 'setCeiling')?.action).toEqual({ kind: 'setCeiling', ceiling: 'thinking' });
  });

  it('leaves coding workers, lifted workers, small spend and an org with a ceiling alone', () => {
    const runs = [1, 2, 3].map(() => run('cody', [['plan', 'planner', OPUS, 4]]));
    expect(kinds(orgTuning({ ...base, runs, workers: [worker('cody', { coding: true })] }))).not.toContain('setCeiling');
    expect(kinds(orgTuning({ ...base, runs, workers: [worker('cody', { aboveCeiling: true })] }))).not.toContain('setCeiling');
    expect(kinds(orgTuning({ ...base, runs: runs.slice(0, 1), workers: [worker('cody')] }))).not.toContain('setCeiling');
    expect(kinds(orgTuning({ ...base, runs, workers: [worker('cody')], ceiling: 'thinking' }))).not.toContain('setCeiling');
  });

  it('suggests planning on the fast model when planning turns on a Thinking model add up', () => {
    const turns = [1, 2, 3, 4].map((i) => ({ workerId: 'ada', kind: 'planning', costUSD: 1, at: NOW - i * DAY }));
    const s = orgTuning({ ...base, runs: [], turns, workers: [worker('ada', { coding: true, planning: { backend: 'claude', model: OPUS } })] });
    expect(s).toEqual([expect.objectContaining({ title: `Move Ada’s conversation model to ${SONNET}`, unit: 'turns', runs: 4, action: { kind: 'planningModel', workerId: 'ada', model: SONNET } })]);
    // Already held there by the ceiling: nothing to change.
    const held = orgTuning({ ...base, runs: [], turns, ceiling: 'fast', workers: [worker('ada', { planning: { backend: 'claude', model: OPUS } })] });
    expect(kinds(held)).not.toContain('planningModel');
    // Slack and helper turns aren't its planning.
    const other = turns.map((t) => ({ ...t, kind: 'slack' }));
    expect(orgTuning({ ...base, runs: [], turns: other, workers: [worker('ada', { coding: true, planning: { backend: 'claude', model: OPUS } })] })).toEqual([]);
  });

  it('suggests moving a step that neither plans nor reviews off a Thinking model', () => {
    const runs = [1, 2, 3].map(() => run('cody', [['plan', 'planner', OPUS, 3], ['format', 'technical-writer', OPUS, 2]]));
    const s = orgTuning({ ...base, runs, workers: [worker('cody', { coding: true })] });
    expect(s).toEqual([
      expect.objectContaining({
        title: `Run Cody’s “Format” step on ${SONNET}`,
        runs: 3,
        action: { kind: 'stepModel', workerId: 'cody', flowId: 'digest', stepId: 'format', backend: 'claude', model: SONNET },
      }),
    ]);
  });
});

describe('org tuning: what a step does decides its card', () => {
  const coder = worker('mario', { coding: true });
  const three = (stepId: string, model: string) => [1, 2, 3].map(() => run('mario', [[stepId, 'custom', model, 6]], { stepLabels: { [stepId]: stepId[0].toUpperCase() + stepId.slice(1) } }));

  it('never offers Fast for a step named for planning or design, whatever its role', () => {
    expect(orgTuning({ ...base, runs: three('plan', OPUS), workers: [coder] })).toEqual([]);
    expect(orgTuning({ ...base, runs: three('design', OPUS), workers: [coder] })).toEqual([]);
  });

  it('steps a planning step down from Frontier to Thinking, not to Fast', () => {
    const s = orgTuning({ ...base, runs: three('plan', 'claude-fable-5-2'), workers: [coder] });
    expect(s).toEqual([expect.objectContaining({ title: 'Run Mario’s “Plan” step on claude-opus-5-5', action: expect.objectContaining({ model: OPUS }) })]);
    expect(s[0].why).toContain('plans or reviews');
  });

  it('leaves a step alone when its name says nothing about the work', () => {
    expect(orgTuning({ ...base, runs: three('step_3', OPUS), workers: [coder] })).toEqual([]);
  });

  it('moves a step named for routine work to Fast', () => {
    const s = orgTuning({ ...base, runs: three('post_summary', OPUS), workers: [coder] });
    expect(s[0]).toMatchObject({ action: { kind: 'stepModel', model: SONNET } });
    expect(s[0].why).toContain('routine work');
  });

  it('reads the kind of work from the role and the name, reasoning first', async () => {
    const { stepKind } = await import('./orgTuning');
    expect(stepKind('custom', 'Plan')).toBe('reasoning');
    expect(stepKind('custom', 'review_and_summarise')).toBe('reasoning');
    expect(stepKind('planner', 'Go')).toBe('reasoning');
    expect(stepKind('editor', 'Polish')).toBe('routine');
    expect(stepKind('custom', 'format-digest')).toBe('routine');
    expect(stepKind('implementer', 'Build')).toBe('unclear');
  });
});

describe('moveStepModel', () => {
  const flow = {
    id: 'digest',
    name: 'Digest',
    participants: [{ id: 'primary', name: 'Opus', backend: 'claude', model: OPUS }],
    steps: [
      { id: 'plan', participantId: 'primary' },
      { id: 'format', participantId: 'primary' },
    ],
  } as unknown as Flow;

  it('gives the step a participant on the model, and leaves the rest', () => {
    const moved = moveStepModel(flow, 'format', 'claude', SONNET)!;
    expect(moved.participants).toEqual([...flow.participants, { id: 'fast', name: SONNET, backend: 'claude', model: SONNET }]);
    expect(moved.steps.map((s) => s.participantId)).toEqual(['primary', 'fast']);
  });

  it('reuses a participant already on it, and is null for a step that is gone', () => {
    const withFast = { ...flow, participants: [...flow.participants, { id: 'quick', name: 'Sonnet', backend: 'claude', model: SONNET }] } as Flow;
    const moved = moveStepModel(withFast, 'format', 'claude', SONNET)!;
    expect(moved.participants).toHaveLength(2);
    expect(moved.steps[1].participantId).toBe('quick');
    expect(moveStepModel(flow, 'nope', 'claude', SONNET)).toBeNull();
  });
});
