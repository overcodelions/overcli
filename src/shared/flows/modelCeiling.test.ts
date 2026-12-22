import { afterEach, describe, expect, it } from 'vitest';
import { aboveCeiling, capFlow, capModel, ceilingPreview, setWorkerModelCeiling, workerModelCeiling } from './modelCeiling';
import { setOrgModelDefaults, tierDefault } from '../modelCatalog';
import { parseOrgPolicy } from '../org/policy';
import type { Flow } from './schema';

const flow = (over: Partial<Flow> = {}): Flow =>
  ({
    id: 'digest',
    name: 'Digest',
    participants: [
      { id: 'primary', name: 'Planner', backend: 'claude', model: 'claude-opus-5-6' },
      { id: 'quick', name: 'Writer', backend: 'claude', model: 'claude-sonnet-5-6' },
      { id: 'local', name: 'Local', backend: 'ollama', model: 'qwen3.5:9b' },
    ],
    steps: [
      { id: 'plan', participantId: 'primary', role: 'planner', inputs: ['user_prompt'], tools: [], output: 'plan.md' },
      {
        id: 'write',
        participantId: 'quick',
        role: 'custom',
        inputs: ['plan.md'],
        tools: [],
        output: 'digest.md',
        rebound: { critic: { backend: 'claude', model: 'claude-fable-5-2' }, mode: 'review', maxIters: 2 },
      },
    ],
    ...over,
  }) as unknown as Flow;

afterEach(() => {
  setWorkerModelCeiling(() => undefined);
  setOrgModelDefaults(() => undefined);
});

describe('capModel', () => {
  it('lowers a model above the ceiling to the backend model at it', () => {
    expect(capModel('claude', 'claude-opus-5-6', 'fast')).toBe('claude-sonnet-5-6');
    expect(capModel('claude', 'claude-fable-5-2', 'thinking')).toBe('claude-opus-5-6');
    expect(capModel('codex', 'gpt-6.2-sol', 'fast')).toBe('gpt-6-luna');
  });

  it('leaves models at or under it, local models, and no ceiling alone', () => {
    expect(capModel('claude', 'claude-sonnet-5-6', 'fast')).toBe('claude-sonnet-5-6');
    expect(capModel('claude', 'claude-opus-5-6', 'thinking')).toBe('claude-opus-5-6');
    expect(capModel('ollama', 'qwen3.5:9b', 'fast')).toBe('qwen3.5:9b');
    expect(capModel('claude', 'claude-opus-5-6', undefined)).toBe('claude-opus-5-6');
  });

  it("uses the org's pin for the ceiling tier", () => {
    setOrgModelDefaults(() => ({ claude: { fast: 'claude-haiku-5-5' } }));
    expect(capModel('claude', 'claude-opus-5-6', 'fast')).toBe('claude-haiku-5-5');
  });

  it('treats a Standard ceiling on Claude as Fast, which is all Claude has under Thinking', () => {
    expect(capModel('claude', 'claude-opus-5-6', 'standard')).toBe('claude-sonnet-5-6');
    expect(aboveCeiling('claude', 'claude-sonnet-5-6', 'standard')).toBe(false);
  });
});

describe('capFlow', () => {
  it('holds participants and critics to the ceiling and says what changed', () => {
    const { flow: capped, lowered } = capFlow(flow(), 'fast');
    expect(capped.participants.map((p) => p.model)).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-6', 'qwen3.5:9b']);
    expect(capped.steps[1].rebound?.critic.model).toBe('claude-sonnet-5-6');
    expect(lowered).toEqual(['Planner: claude-opus-5-6 → claude-sonnet-5-6', 'write critic: claude-fable-5-2 → claude-sonnet-5-6']);
  });

  it('returns the same flow when nothing is above it', () => {
    const f = flow();
    expect(capFlow(f, undefined).flow).toBe(f);
    const thinking = capFlow(flow({ steps: flow().steps.slice(0, 1) }), 'thinking');
    expect(thinking.lowered).toEqual([]);
  });
});

describe('workerModelCeiling', () => {
  it('asks the host, and is none without one or without a worker', () => {
    expect(workerModelCeiling('w1')).toBeUndefined();
    setWorkerModelCeiling((id) => (id === 'w1' ? 'fast' : undefined));
    expect(workerModelCeiling('w1')).toBe('fast');
    expect(workerModelCeiling('w2')).toBeUndefined();
    expect(workerModelCeiling(undefined)).toBeUndefined();
  });
});

describe('ceilingPreview', () => {
  it('counts each worker once when anything it runs is above each ceiling', () => {
    const counts = ceilingPreview(
      [
        { heartbeatModel: 'claude-sonnet-5-6', flowIds: ['digest'] },
        { heartbeatModel: 'claude-sonnet-5-6', flowIds: [] },
        { heartbeatModel: 'claude-opus-5-6', flowIds: ['missing'] },
      ],
      [flow()],
    );
    expect(counts).toEqual({ fast: 2, standard: 2, thinking: 1 });
  });
});

describe('org model rules', () => {
  it('reads modelDefaults and workerModelCeiling from org.json', () => {
    const { policy, warnings } = parseOrgPolicy({
      modelDefaults: { claude: { fast: 'claude-haiku-5-5', thinking: 'claude-opus-5-6' } },
      workerModelCeiling: 'thinking',
    });
    expect(warnings).toEqual([]);
    expect(policy.modelDefaults).toEqual({ claude: { fast: 'claude-haiku-5-5', thinking: 'claude-opus-5-6' } });
    expect(policy.workerModelCeiling).toBe('thinking');
  });

  it('says what it could not read instead of keeping it', () => {
    const { policy, warnings } = parseOrgPolicy({
      modelDefaults: { claude: { fast: 'claude-nope', quick: 'claude-haiku-5-5' }, llama: { fast: 'x' } },
      workerModelCeiling: 'frontier',
    });
    expect(policy.modelDefaults).toBeUndefined();
    expect(policy.workerModelCeiling).toBeUndefined();
    expect(warnings).toHaveLength(4);
    expect(warnings.every((w) => w.startsWith('modelDefaults') || w.startsWith('workerModelCeiling'))).toBe(true);
  });

  it("puts the org's pin over the machine's own", () => {
    setOrgModelDefaults(() => ({ claude: { fast: 'claude-haiku-5-5' } }));
    expect(tierDefault('claude', 'fast', { claude: { fast: 'claude-sonnet-5' } })).toBe('claude-haiku-5-5');
    expect(tierDefault('claude', 'thinking', { claude: { thinking: 'claude-opus-5-5' } })).toBe('claude-opus-5-5');
  });
});
