import { describe, expect, it } from 'vitest';
import type { Flow, FlowStep } from '../../shared/flows/schema';
import { copyFlowId, describeFlowEdit, holdFlowEdit, stepLabel, stepsOf } from './flowEdit';

function step(id: string, over: Partial<FlowStep> = {}): FlowStep {
  return { id, participantId: 'primary', role: 'implementer', inputs: ['user_prompt'], tools: ['Read', 'Edit'], output: `${id}.md`, ...over };
}

function flow(steps: FlowStep[]): Flow {
  return {
    id: 'fix',
    name: 'Fix a ticket',
    input: 'user_prompt',
    participants: [{ id: 'primary', name: 'Claude', backend: 'claude', model: 'claude-sonnet-5-5', kind: 'primary' }],
    steps,
    source: 'user',
    filePath: '/data/flows/fix.yaml',
  };
}

const sonnet = { label: 'Claude Sonnet 5.5', tier: 'fast' };
const push = step('push', { tools: ['Read', 'Bash(git push:*)'], effect: 'external', pauseBefore: true });
const before = flow([step('plan'), step('change'), push]);

describe('a flow changed by saying so', () => {
  it('reads as plain steps', () => {
    expect(stepLabel({ id: 'run_tests' })).toBe('Run tests');
    expect(stepsOf(before)).toEqual([
      { id: 'plan', label: 'Plan', tools: ['Read', 'Edit'], checkpoint: false, external: false, onlyIfChanged: false, model: sonnet },
      { id: 'change', label: 'Change', tools: ['Read', 'Edit'], checkpoint: false, external: false, onlyIfChanged: false, model: sonnet },
      { id: 'push', label: 'Push', tools: ['Read', 'Bash(git push:*)'], checkpoint: true, external: true, onlyIfChanged: false, model: sonnet },
    ]);
  });

  it('names the model each step runs on, and its kind', () => {
    const steps = stepsOf(flow([step('plan', { participantId: undefined, model: { backend: 'claude', model: 'claude-opus-5-5' } }), step('build'), step('loose', { participantId: 'gone' })]));
    expect(steps.map((s) => s.model)).toEqual([{ label: 'Claude Opus 5.5', tier: 'thinking' }, sonnet, undefined]);
  });

  it('carries the loops: where a step sends work back, and who checks it', () => {
    const steps = stepsOf(flow([
      step('plan', { rebound: { critic: { backend: 'claude', model: 'm' }, mode: 'review', maxIters: 3 } }),
      step('draft', { rebound: { critic: { backend: 'claude', model: 'm' }, mode: 'collab', maxIters: 3 } }),
      step('build'),
      step('run_review', { onFail: { action: 'goto', target: 'build', maxRetries: 2 } }),
      step('ship', { onFail: { action: 'pause' } }),
    ]));
    expect(steps[0].critic).toEqual({});
    expect(steps[1].critic).toEqual({ rounds: 3 });
    expect(steps[3].onFail).toEqual({ to: 'build', label: 'Build', times: 2 });
    expect(steps[4].onFail).toBeUndefined();
  });

  it('takes a new step built from tools it already had, and says so', () => {
    const after = flow([step('plan'), step('change'), step('check', { onlyIfChanged: true }), push]);
    const held = holdFlowEdit(before, after, { admin: false });
    if (!held.ok) throw new Error(held.error);
    expect(describeFlowEdit(before, held.flow)).toEqual(['Adds “Check” after “Change”.']);
  });

  it('refuses a tool none of its steps had', () => {
    const after = flow([step('plan', { tools: ['Read', 'WebFetch'] }), step('change'), push]);
    expect(holdFlowEdit(before, after, { admin: false })).toEqual({ ok: false, error: expect.stringContaining('WebFetch') });
  });

  it('takes up tools from servers the worker already holds, and names the server it lacks', () => {
    const after = flow([step('plan', { tools: ['Read', 'mcp__cloudwatch__execute_log_insights_query'] }), step('file', { tools: ['mcp__atlassian'] }), push]);
    expect(holdFlowEdit(before, after, { admin: false, servers: ['cloudwatch', 'atlassian'] }).ok).toBe(true);
    expect(holdFlowEdit(before, after, { admin: false, servers: ['cloudwatch'] })).toEqual({ ok: false, error: expect.stringMatching(/needs the atlassian tool\. Give it that on Setup → Tools/) });
    expect(holdFlowEdit(before, after, { admin: true })).toEqual({ ok: false, error: expect.stringMatching(/needs the cloudwatch tool\./) });
  });

  it('lets a step post through the server’s own notify call, which nobody installs', () => {
    const post = step('post', { tools: ['Read', 'mcp__overgo__notify'], effect: 'external' });
    const after = flow([step('plan'), step('change'), push, post]);
    const held = holdFlowEdit(before, after, { admin: false, servers: [] });
    expect(held.ok).toBe(true);
    if (held.ok) expect(held.flow.steps.at(-1)?.tools).toEqual(['Read', 'mcp__overgo__notify']);
    // Only the server's own tool: another server is still refused.
    const slack = flow([step('plan'), step('change'), push, step('post', { tools: ['mcp__slack__slack_post_message'], effect: 'external' })]);
    expect(holdFlowEdit(before, slack, { admin: false, servers: [] })).toEqual({ ok: false, error: expect.stringMatching(/needs the slack tool/) });
  });

  it('keeps a step that names no tools to reading, rather than letting it use any', () => {
    const held = holdFlowEdit(before, flow([step('plan'), step('change'), step('report', { tools: [] }), push]), { admin: false });
    if (!held.ok) throw new Error(held.error);
    expect(held.flow.steps.find((s) => s.id === 'report')!.tools).toEqual(['Read']);
  });

  it('keeps an outside step asking, and the models it had', () => {
    const after = flow([step('plan'), step('change'), { ...push, effect: 'local', model: { backend: 'claude', model: 'claude-opus-5-5' }, participantId: 'nobody' }]);
    after.participants = [{ id: 'primary', name: 'Big', backend: 'claude', model: 'claude-opus-5-5', kind: 'primary' }];
    const held = holdFlowEdit(before, after, { admin: false });
    if (!held.ok) throw new Error(held.error);
    const p = held.flow.steps[2];
    expect(p.effect).toBe('external');
    expect(p.model).toBeUndefined();
    expect(p.participantId).toBe('primary');
    expect(held.flow.participants[0].model).toBe('claude-sonnet-5-5');
  });

  it('says which model swaps it put back, rather than saving less without a word', () => {
    const after = flow([step('plan'), step('change'), { ...push, model: { backend: 'claude', model: 'claude-opus-5-5' } }]);
    after.participants = [{ id: 'primary', name: 'Big', backend: 'claude', model: 'claude-opus-5-5', kind: 'primary' }];
    const held = holdFlowEdit(before, after, { admin: false });
    if (!held.ok) throw new Error(held.error);
    expect(held.kept).toEqual(['Plan', 'Change', 'Push'].map((s) => `“${s}” stays on Claude Sonnet 5.5, not Claude Opus 5.5.`));
    // Nothing a step does changed: there is nothing to save, and it says why.
    expect(describeFlowEdit(before, held.flow)).toEqual([]);
    const plain = holdFlowEdit(before, flow([step('plan'), step('change', { onlyIfChanged: true }), push]), { admin: false });
    expect(plain.ok && plain.kept).toEqual([]);
  });

  it('keeps a step on its participant when the one asked for runs another model', () => {
    const two = (steps: FlowStep[]): Flow => ({
      ...flow(steps),
      participants: [
        { id: 'primary', name: 'Claude', backend: 'claude', model: 'claude-sonnet-5-5', kind: 'primary' },
        { id: 'big', name: 'Big', backend: 'claude', model: 'claude-opus-5-5', kind: 'primary' },
        { id: 'twin', name: 'Twin', backend: 'claude', model: 'claude-sonnet-5-5', kind: 'primary' },
      ],
    });
    const held = holdFlowEdit(two([step('plan'), step('change')]), two([step('plan', { participantId: 'twin' }), step('change', { participantId: 'big' })]), { admin: true });
    if (!held.ok) throw new Error(held.error);
    // Same model: only a relabel, so it moves. Another model: it stays, and says so.
    expect(held.flow.steps.map((s) => s.participantId)).toEqual(['twin', 'primary']);
    expect(held.kept).toEqual(['“Change” stays on Claude Sonnet 5.5, not Claude Opus 5.5.']);
  });

  it('says when a step’s second model stays as it was', () => {
    const checked = flow([step('plan', { rebound: { critic: { backend: 'claude', model: 'claude-sonnet-5-5' }, mode: 'review', maxIters: 2 } })]);
    const held = holdFlowEdit(checked, flow([step('plan', { rebound: { critic: { backend: 'claude', model: 'claude-opus-5-5' }, mode: 'review', maxIters: 2 } })]), { admin: false });
    expect(held.ok && held.kept).toEqual(['“Plan” is still checked by Claude Sonnet 5.5, not Claude Opus 5.5.']);
  });

  describe('when its manager may move models', () => {
    const three = (steps: FlowStep[], big = 'claude-opus-5-5'): Flow => ({
      ...flow(steps),
      participants: [
        { id: 'primary', name: 'Claude', backend: 'claude', model: 'claude-sonnet-5-5', kind: 'primary' },
        { id: 'big', name: 'Big', backend: 'claude', model: big, kind: 'primary' },
      ],
    });

    it('moves a step to a participant on another model, and says so', () => {
      const was = three([step('plan'), step('change')]);
      const held = holdFlowEdit(was, three([step('plan', { participantId: 'big' }), step('change')]), { admin: false, models: true });
      if (!held.ok) throw new Error(held.error);
      expect(held.flow.steps[0].participantId).toBe('big');
      expect(held.kept).toEqual([]);
      expect(describeFlowEdit(was, held.flow)).toEqual(['“Plan” runs on Claude Opus 5.5 instead of Claude Sonnet 5.5.']);
    });

    it('takes a participant’s new model in the catalog’s spelling, and refuses one the server doesn’t offer', () => {
      const was = three([step('plan', { participantId: 'big' })]);
      const held = holdFlowEdit(was, three([step('plan', { participantId: 'big' })], 'claude-fable-5.2'), { admin: false, models: true });
      if (!held.ok) throw new Error(held.error);
      expect(held.flow.participants[1].model).toBe('claude-fable-5-2');
      expect(describeFlowEdit(was, held.flow)).toEqual(['“Plan” runs on Claude Fable 5.2 instead of Claude Opus 5.5.']);
      expect(holdFlowEdit(was, three([step('plan')], 'claude-opus-9'), { admin: false, models: true })).toEqual({ ok: false, error: expect.stringContaining('isn’t a claude model this server offers') });
    });

    it('moves a step’s critic, and names it rather than a vaguer change', () => {
      const checked = flow([step('plan', { rebound: { critic: { backend: 'claude', model: 'claude-sonnet-5-5' }, mode: 'review', maxIters: 2 } })]);
      const held = holdFlowEdit(checked, flow([step('plan', { rebound: { critic: { backend: 'claude', model: 'claude-opus-5-5' }, mode: 'review', maxIters: 2 } })]), { admin: false, models: true });
      if (!held.ok) throw new Error(held.error);
      expect(describeFlowEdit(checked, held.flow)).toEqual(['“Plan” is checked by Claude Opus 5.5 instead of Claude Sonnet 5.5.']);
    });

    it('still keeps an outside step asking and its tools held', () => {
      const after = three([step('plan'), step('change'), { ...push, effect: 'local', participantId: 'big' }]);
      const held = holdFlowEdit(three([step('plan'), step('change'), push]), after, { admin: false, models: true });
      if (!held.ok) throw new Error(held.error);
      expect(held.flow.steps[2]).toMatchObject({ effect: 'external', participantId: 'big' });
      expect(holdFlowEdit(before, flow([step('plan', { tools: ['WebFetch'] })]), { admin: false, models: true }).ok).toBe(false);
    });
  });

  it('drops a wider permission mode', () => {
    const held = holdFlowEdit(before, flow([step('plan', { permissionMode: 'bypassPermissions' }), step('change'), push]), { admin: false });
    expect(held.ok && held.flow.steps[0].permissionMode).toBeUndefined();
  });

  it('lets only an admin take a checkpoint out', () => {
    const after = flow([step('plan'), step('change'), { ...push, pauseBefore: false }]);
    expect(holdFlowEdit(before, after, { admin: false })).toEqual({ ok: false, error: 'Only an admin can take out the stop before “Push”.' });
    expect(holdFlowEdit(before, flow([step('plan'), step('change')]), { admin: false }).ok).toBe(false);
    const held = holdFlowEdit(before, after, { admin: true });
    expect(held.ok && describeFlowEdit(before, held.flow)).toEqual(['No longer stops before “Push”.']);
  });

  it('keeps its id, file and inputs whatever comes back', () => {
    const held = holdFlowEdit(before, { ...flow([step('plan'), step('change'), push]), id: 'other', filePath: '/elsewhere.yaml', source: 'project' }, { admin: false });
    expect(held.ok && [held.flow.id, held.flow.filePath, held.flow.source]).toEqual(['fix', '/data/flows/fix.yaml', 'user']);
  });

  it('says when nothing changed, and when the order did', () => {
    expect(describeFlowEdit(before, before)).toEqual([]);
    expect(describeFlowEdit(before, flow([step('change'), step('plan'), push]))).toEqual(['Puts the steps in a new order.']);
  });

  it('names a copy after the worker, clear of ones taken', () => {
    expect(copyFlowId('fix', 'Ada Lovelace', () => false)).toBe('fix-ada-lovelace');
    expect(copyFlowId('fix', 'Ada', (id) => id === 'fix-ada')).toBe('fix-ada-2');
  });
});

describe('a new shell command in a changed flow', () => {
  const gitLog = 'Bash(git -C /data/repos/* log:*)';
  const asked = flow([step('plan', { tools: ['Read', gitLog] }), step('change'), push]);

  it('is refused for a manager, saying who can allow it', () => {
    const held = holdFlowEdit(before, asked, { admin: false });
    expect(held).toMatchObject({ ok: false });
    if (!held.ok) expect(held.error).toContain('Setup → Workers → Permissions');
  });

  it('is taken when the org already grants it, or an admin saves it', () => {
    expect(holdFlowEdit(before, asked, { admin: false, granted: [gitLog] }).ok).toBe(true);
    expect(holdFlowEdit(before, asked, { admin: true, anyCommand: true }).ok).toBe(true);
  });

  it('never opens every command, or a chained one, even for an admin', () => {
    for (const t of ['Bash', 'Bash(git log; rm -rf /:*)', 'Bash(git log | sh:*)']) {
      expect(holdFlowEdit(before, flow([step('plan', { tools: ['Read', t] }), step('change'), push]), { admin: true, anyCommand: true }).ok).toBe(false);
    }
  });
});
