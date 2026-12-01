import { describe, expect, it } from 'vitest';

import type { Backend } from '../types';
import {
  pickDrafterBackend,
  drafterModelFor,
  drafterModelHints,
  resolveProducerModel,
  resolveWorkerModel,
  modelAtTier,
} from './drafterBackend';
import { modelSpeed } from '../modelCatalog';

const allHealthy = () => true;
const allEnabled = () => true;

describe('pickDrafterBackend', () => {
  it('uses the preferred backend when healthy + enabled', () => {
    expect(
      pickDrafterBackend({ preferred: 'codex', isHealthy: allHealthy, isEnabled: allEnabled }),
    ).toBe('codex');
  });

  it('falls back to the first healthy premium backend when preferred is unhealthy', () => {
    const healthy = new Set<Backend>(['gemini', 'copilot']);
    expect(
      pickDrafterBackend({
        preferred: 'codex',
        isHealthy: (b) => healthy.has(b),
        isEnabled: allEnabled,
      }),
    ).toBe('gemini');
  });

  it('falls back to claude-first ordering when no preference is set', () => {
    expect(
      pickDrafterBackend({ preferred: undefined, isHealthy: allHealthy, isEnabled: allEnabled }),
    ).toBe('claude');
  });

  it('skips disabled backends', () => {
    expect(
      pickDrafterBackend({
        preferred: 'claude',
        isHealthy: allHealthy,
        isEnabled: (b) => b !== 'claude',
      }),
    ).toBe('codex');
  });

  it('never selects ollama, even when preferred', () => {
    const onlyOllama = (b: Backend) => b === 'ollama';
    expect(
      pickDrafterBackend({ preferred: 'ollama', isHealthy: onlyOllama, isEnabled: allEnabled }),
    ).toBeNull();
  });

  it('returns null when nothing is usable', () => {
    expect(
      pickDrafterBackend({ preferred: 'claude', isHealthy: () => false, isEnabled: allEnabled }),
    ).toBeNull();
  });
});

describe('drafterModelFor', () => {
  it('returns the strongest premium model per backend', () => {
    // claude defaults to opus-5.5 (first entry, the newest thinking model);
    // fable-5.1 is the frontier opt-in, not the drafter default.
    expect(drafterModelFor('claude')).toBe('claude-opus-5-5');
    expect(drafterModelFor('codex')).toBe('gpt-6.2-sol');
    expect(drafterModelFor('gemini')).toBe('gemini-3.1-pro');
  });
});

describe('drafterModelHints', () => {
  it('maps a model to each speed tier for a backend', () => {
    // fable-5.1 is 'frontier' (not 'thinking'), so the thinking hint is the
    // first thinking model — opus-5.5. sonnet is classified 'fast', so claude
    // has no 'standard' model — standard degrades DOWN to the fast pick
    // (sonnet-5-5), keeping "cheaper steps" actually cheaper.
    expect(drafterModelHints('claude')).toEqual({
      thinking: 'claude-opus-5-5',
      standard: 'claude-sonnet-5-5',
      fast: 'claude-sonnet-5-5',
    });
    // codex: GPT-6.1 Sol reasons, GPT-6.1 Terra is the middle tier and
    // GPT-5.6 Luna the cheap one — so no tier has to degrade into a
    // neighbour or into a legacy gpt-5.x id.
    expect(drafterModelHints('codex')).toEqual({
      thinking: 'gpt-6.2-sol',
      standard: 'gpt-6.1-terra',
      fast: 'gpt-5.6-luna',
    });
  });

  it('fills all three tiers for gemini from pro / flash / flash-lite', () => {
    // Flash-Lite is the cheap tier, so the critic-loop hint lands on the
    // cheapest model rather than degrading into Flash.
    expect(drafterModelHints('gemini')).toEqual({
      thinking: 'gemini-3.1-pro',
      standard: 'gemini-3.7-flash',
      fast: 'gemini-3.5-flash-lite',
    });
  });

  it('falls all the way back to the thinking pick when a backend has only one tier', () => {
    // copilot lists gpt-5.5 (thinking) plus two fast claude ids, so it has
    // a fast model to degrade into; the thinking-only path is the guard
    // for a backend whose catalog is a single strong model.
    const hints = drafterModelHints('copilot');
    expect(hints.thinking).toBe('gpt-5.5');
    expect(hints.standard).toBe(hints.fast);
  });
});

describe('drafterModelHints — user pins', () => {
  it('hands the drafter the model the user pinned', () => {
    expect(drafterModelHints('codex', { codex: { standard: 'gpt-5.4' } })).toEqual({
      thinking: 'gpt-6.2-sol',
      standard: 'gpt-5.4',
      fast: 'gpt-5.6-luna',
    });
  });

  it('a pin on one backend does not leak into another', () => {
    const hints = drafterModelHints('claude', { codex: { fast: 'gpt-5.4-mini' } });
    expect(hints.fast).toBe('claude-sonnet-5-5');
  });

  it('degrades a pinned-but-retired model back to auto', () => {
    expect(drafterModelHints('claude', { claude: { thinking: 'claude-opus-4-1' } }).thinking).toBe(
      'claude-opus-5-5',
    );
  });

  it('still degrades a tier the backend lacks, pin or no pin', () => {
    // Claude has no standard-tier model; the hint degrades downward to fast
    // so critic loops stay cheap.
    const hints = drafterModelHints('claude', {});
    expect(hints.standard).toBe(hints.fast);
    expect(hints.standard).toBe('claude-sonnet-5-5');
  });
});

describe('resolveProducerModel', () => {
  it('passes through a model the backend supports', () => {
    expect(resolveProducerModel('codex', 'gpt-5.6-sol')).toBe('gpt-5.6-sol');
    expect(resolveProducerModel('claude', 'claude-opus-5')).toBe('claude-opus-5');
  });

  it("falls back to the backend's strongest model when nothing is pinned", () => {
    expect(resolveProducerModel('codex', undefined)).toBe('gpt-6.2-sol');
    expect(resolveProducerModel('claude', '   ')).toBe('claude-opus-5-5');
  });

  it('translates a cross-backend pin to the same tier', () => {
    // The reported failure: a worker hired while Claude was the default keeps
    // planning after the user switches to Codex, instead of dying with
    // "Model claude-sonnet-5 is not supported for backend codex".
    expect(resolveProducerModel('codex', 'claude-sonnet-5')).toBe('gpt-5.6-luna');
    // ...and the reverse direction, at the tier the pin actually named.
    expect(resolveProducerModel('claude', 'gpt-5.6-sol')).toBe('claude-opus-5-5');
  });

  it('does not silently upgrade a cheap pin into an expensive model', () => {
    // A heartbeat is "the cheap shift-planning turn"; translating it onto the
    // flagship would quietly multiply the worker's monthly spend.
    const translated = resolveProducerModel('codex', 'claude-haiku-4-5');
    expect(translated).toBe('gpt-5.6-luna');
    expect(modelSpeed(translated)).toBe('fast');
  });

  it('honours the tier pin the user set for the destination backend', () => {
    expect(
      resolveProducerModel('codex', 'claude-sonnet-5', { codex: { fast: 'gpt-5.4-mini' } }),
    ).toBe('gpt-5.4-mini');
  });

  it('canonicalizes a dotted pin rather than treating it as foreign', () => {
    // `claude-haiku-4.5` is the copilot spelling of a claude id; on copilot it
    // is supported and must pass through untranslated.
    expect(resolveProducerModel('copilot', 'claude-haiku-4-5')).toBe('claude-haiku-4.5');
  });

  it('sends an unrecognised id to the standard tier', () => {
    // No catalog knows it, so `modelSpeed` returns 'standard' — a neutral
    // guess is better than failing an unattended shift. The runner would have
    // rejected the raw id anyway, so passing it through is not an option.
    expect(resolveProducerModel('codex', 'some-imported-model')).toBe('gpt-6.1-terra');
  });

  it('degrades downward when the backend has no model at the tier', () => {
    // Claude ships no 'standard' model. Resolving upward put shift planning
    // on Opus — the flagship — for a turn defined as the cheap one.
    const translated = resolveProducerModel('claude', 'some-imported-model');
    expect(translated).toBe('claude-sonnet-5-5');
    expect(modelSpeed(translated)).toBe('fast');
  });

  it('maps a frontier pin to the strongest model the backend has', () => {
    expect(resolveProducerModel('codex', 'claude-fable-5-1')).toBe('gpt-6.2-sol');
  });

  it('leaves local ollama ids alone', () => {
    // Local model names are never in the premium catalog; there is nothing to
    // validate against and nothing to translate to.
    expect(resolveProducerModel('ollama', 'qwen2.5-coder:32b')).toBe('qwen2.5-coder:32b');
  });
});

describe('modelAtTier', () => {
  it('steps a missing middle tier down to the fast model, never up to the flagship', () => {
    // Claude has no standard model. The Slack front door asked for it and,
    // getting nothing back, ran every general answer on Opus.
    expect(modelAtTier('claude', 'standard')).toBe('claude-sonnet-5-5');
    expect(modelSpeed(modelAtTier('claude', 'standard'))).toBe('fast');
    expect(modelAtTier('codex', 'standard')).toBe('gpt-6.1-terra');
  });

  it("honours the org's tier pins", () => {
    expect(modelAtTier('claude', 'fast', { claude: { fast: 'claude-haiku-5-5' } })).toBe('claude-haiku-5-5');
  });
});

describe('resolveWorkerModel', () => {
  it('gives a worker with no planning model the fast tier, not the flagship', () => {
    expect(resolveWorkerModel('claude', undefined)).toBe('claude-sonnet-5-5');
    expect(resolveWorkerModel('claude', '  ')).toBe('claude-sonnet-5-5');
    expect(resolveWorkerModel('codex', '')).toBe('gpt-5.6-luna');
  });

  it('keeps a pinned model, and translates one from another backend', () => {
    expect(resolveWorkerModel('claude', 'claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(resolveWorkerModel('codex', 'claude-sonnet-5')).toBe('gpt-5.6-luna');
  });
});
