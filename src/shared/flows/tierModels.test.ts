import { describe, expect, it } from 'vitest';

import { parseOrgPolicy } from '../org/policy';
import type { Flow } from './schema';
import { applyTierModels, onOrgTier, orgTierModelsFor, orgTierOf, pickWorkerTurn, setOrgTierModels, setWorkerTierKind, type TierModels } from './tierModels';

const ERGO = { backend: 'codex' as const, model: 'ergo-1.0' };
const tiers: TierModels = { fast: ERGO, standard: ERGO };

const flow = {
  id: 'f',
  name: 'Answer a data question',
  participants: [
    { id: 'planner', name: 'Claude Opus 5.5', backend: 'claude', model: 'claude-opus-5-5' },
    { id: 'analyst', name: 'Analyst', backend: 'claude', model: 'claude-sonnet-5-5' },
  ],
  steps: [
    { id: 'clarify', role: 'Clarify', participantId: 'planner', model: { backend: 'claude', model: 'claude-opus-5-5' } },
    { id: 'analyze', role: 'Analyze', participantId: 'analyst', model: { backend: 'claude', model: 'claude-sonnet-5-5' } },
    { id: 'check', role: 'Check', model: { backend: 'claude', model: 'claude-haiku-5-5' }, rebound: { critic: { backend: 'claude', model: 'claude-sonnet-5-5' } } },
    { id: 'local', role: 'Local', model: { backend: 'ollama', model: 'qwen3:8b' } },
  ],
} as unknown as Flow;

describe('the org tier of a model', () => {
  it('is the lowest tier the org chose it for, else the catalog\'s', () => {
    expect(orgTierOf(ERGO, undefined)).toBe('thinking');
    expect(orgTierOf(ERGO, tiers)).toBe('fast');
    expect(orgTierOf({ backend: 'claude', model: 'claude-opus-5-5' }, tiers)).toBe('thinking');
  });

  it('moves a model onto its tier\'s choice, and leaves Auto tiers and local models alone', () => {
    expect(onOrgTier({ backend: 'claude', model: 'claude-sonnet-5-5' }, tiers)).toEqual(ERGO);
    expect(onOrgTier({ backend: 'claude', model: 'claude-opus-5-5' }, tiers)).toEqual({ backend: 'claude', model: 'claude-opus-5-5' });
    expect(onOrgTier({ backend: 'ollama', model: 'qwen3:8b' }, { fast: ERGO })).toEqual({ backend: 'ollama', model: 'qwen3:8b' });
    expect(onOrgTier({ backend: 'claude', model: 'claude-sonnet-5-5' }, undefined)).toEqual({ backend: 'claude', model: 'claude-sonnet-5-5' });
  });
});

describe('applyTierModels', () => {
  it('moves each participant, lone step and critic at a set tier, and says what moved', () => {
    const { flow: out, moved } = applyTierModels(flow, tiers);
    expect(out.participants.map((p) => [p.id, p.backend, p.model])).toEqual([
      ['planner', 'claude', 'claude-opus-5-5'],
      ['analyst', 'codex', 'ergo-1.0'],
    ]);
    // A step follows its participant.
    expect(out.steps.find((s) => s.id === 'analyze')?.model).toEqual(ERGO);
    expect(out.steps.find((s) => s.id === 'check')?.model).toEqual(ERGO);
    expect(out.steps.find((s) => s.id === 'check')?.rebound?.critic).toMatchObject(ERGO);
    expect(out.steps.find((s) => s.id === 'local')?.model).toEqual({ backend: 'ollama', model: 'qwen3:8b' });
    expect(moved).toEqual(['Claude Sonnet 5.5 → Amazon Ergo 1.0 (Codex, Bedrock)', 'Claude Haiku 5.5 → Amazon Ergo 1.0 (Codex, Bedrock)']);
    // The stored flow is untouched.
    expect(flow.participants[1].model).toBe('claude-sonnet-5-5');
  });

  it('renames a participant only when its name was just its model', () => {
    const { flow: out } = applyTierModels(flow, { thinking: ERGO });
    expect(out.participants[0]).toMatchObject({ name: 'Amazon Ergo 1.0 (Codex, Bedrock)', backend: 'codex' });
    expect(out.participants[1].name).toBe('Analyst');
  });

  it('changes nothing with every tier on Auto', () => {
    expect(applyTierModels(flow, {})).toEqual({ flow, moved: [] });
    expect(applyTierModels(flow, undefined)).toEqual({ flow, moved: [] });
  });
});

describe('pickWorkerTurn', () => {
  const ready = (b: string, m?: string) => b === 'claude' || (b === 'codex' && m === 'ergo-1.0');
  const base = { isReady: ready, isEnabled: () => true };

  it('runs a worker on its tier\'s model, Fast when it has none of its own', () => {
    expect(pickWorkerTurn({ ...base, backend: 'claude', model: 'claude-sonnet-5-5', tiers })).toEqual(ERGO);
    expect(pickWorkerTurn({ ...base, tiers })).toEqual(ERGO);
    expect(pickWorkerTurn({ ...base, backend: 'claude', model: 'claude-opus-5-5', tiers })).toEqual({ backend: 'claude', model: 'claude-opus-5-5' });
  });

  it('lands a turn the limit lowers on the org\'s model for that tier', () => {
    expect(pickWorkerTurn({ ...base, backend: 'claude', model: 'claude-opus-5-5', ceiling: 'standard', tiers })).toEqual(ERGO);
    expect(pickWorkerTurn({ ...base, backend: 'claude', model: 'claude-opus-5-5', ceiling: 'standard' })).toMatchObject({ backend: 'claude' });
  });

  it('stays on a backend that can run it when the tier\'s can\'t', () => {
    const r = pickWorkerTurn({ ...base, isReady: (b) => b === 'claude', backend: 'claude', model: 'claude-sonnet-5-5', tiers });
    expect(r).toEqual({ backend: 'claude', model: 'claude-sonnet-5-5' });
    expect(pickWorkerTurn({ ...base, isReady: () => false, tiers })).toBeNull();
  });

  // Ergo is a Thinking model: under a Fast limit it became Codex's Fast
  // model, an OpenAI one, on a server with no OpenAI sign-in, and the
  // conversation turn failed with a 401.
  it('holds Ergo to its limit on a backend that can run the lower model', () => {
    const fast = pickWorkerTurn({ ...base, backend: 'codex', model: 'ergo-1.0', ceiling: 'fast' });
    expect(fast?.backend).toBe('claude');
    expect(fast?.model).toMatch(/^claude-/);
    expect(pickWorkerTurn({ ...base, backend: 'codex', model: 'ergo-1.0', ceiling: 'thinking' })).toEqual(ERGO);
    // With an OpenAI sign-in the lower Codex model runs, as before.
    const signedIn = pickWorkerTurn({ ...base, isReady: () => true, backend: 'codex', model: 'ergo-1.0', ceiling: 'fast' });
    expect(signedIn?.backend).toBe('codex');
  });
});

describe('org.json tierModels', () => {
  it('keeps a row each for coders and everyone else, on models their provider offers, and says what it dropped', () => {
    const { policy, warnings } = parseOrgPolicy({
      tierModels: {
        code: { thinking: { backend: 'claude', model: 'ergo-1.0' } },
        other: { fast: ERGO, standard: ERGO, huge: ERGO, frontier: null },
        everyone: { fast: ERGO },
      },
    } as never);
    expect(policy.tierModels).toEqual({ other: { fast: ERGO, standard: ERGO } });
    expect(warnings.filter((w) => w.startsWith('tierModels'))).toEqual([
      'tierModels.code: thinking "ergo-1.0" is not a claude model overcli offers.',
      'tierModels.other: there is no "huge" tier (fast, standard, thinking or frontier).',
      'tierModels: "everyone" is not a row (code or other).',
    ]);
  });

  it('reads a single row, from before there were two, as both', () => {
    expect(parseOrgPolicy({ tierModels: { fast: ERGO } } as never).policy.tierModels).toEqual({ code: { fast: ERGO }, other: { fast: ERGO } });
  });
});

describe('which row a run takes', () => {
  it('a worker\'s by its Writes code, and the coders\' for a run no worker started', () => {
    const claude = { backend: 'claude' as const, model: 'claude-opus-5-5' };
    setOrgTierModels(() => ({ code: { thinking: claude }, other: { fast: ERGO } }));
    setWorkerTierKind((id) => (id === 'reader-1' ? 'other' : 'code'));
    try {
      expect(orgTierModelsFor('reader-1')).toEqual({ fast: ERGO });
      expect(orgTierModelsFor('coder')).toEqual({ thinking: claude });
      expect(orgTierModelsFor(undefined)).toEqual({ thinking: claude });
    } finally {
      setOrgTierModels(() => undefined);
      setWorkerTierKind(() => 'code');
    }
    expect(orgTierModelsFor('reader-1')).toBeUndefined();
  });
});
