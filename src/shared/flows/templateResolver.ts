// Remap a template's participant backend+model picks to whatever the
// user actually has available. Templates ship with sensible defaults
// (Claude Opus for design, ollama for build, Claude Sonnet for verify)
// — but those defaults assume Claude + Ollama are configured. If the
// user only has Codex, or only has Claude, we want the template to
// still produce a workable flow without making them edit every step.
//
// Approach: each template participant has an *intended speed tier*
// (thinking / standard / fast) implied by its placeholder model. We
// pick the best available model at that tier from the user's healthy
// backends, preferring the template's original backend when it's
// healthy. Ollama-backed participants are treated as "fast intent",
// so when ollama isn't available we fall back to a fast premium
// model (e.g. claude-haiku) — matching the user's explicit ask:
// "if the user only has claude then it should use the opus for the
// design, haiku for the coding, and sonnet for the review".

import type { Backend } from '../types';
import {
  friendlyModelLabel,
  modelSpeed,
  tierDefault,
  type FlowModelDefaults,
  type ModelSpeed,
} from '../modelCatalog';
import type { Flow, FlowModelRef, FlowParticipant } from './schema';

export interface TemplateResolveContext {
  /// Backends the user currently has working ('ready' health). Order
  /// doesn't matter; the resolver applies its own preference.
  healthyBackends: Backend[];
  /// Installed ollama models, in detection order. Empty if ollama
  /// isn't running. The resolver picks the first one for fast steps.
  ollamaModels: string[];
  /// The user's Settings → Flows tier pins. Omitted means every tier is
  /// auto, which is what the resolver did before the setting existed.
  modelDefaults?: FlowModelDefaults;
}

/// Preference order when the template-original backend isn't healthy.
/// Claude first because it's the most common entry point; the others
/// follow in capability/coverage order.
const PREMIUM_PREFERENCE: Backend[] = ['claude', 'codex', 'gemini', 'copilot'];

/// What tier did the template intend for this participant? Ollama is
/// always treated as 'fast' regardless of the specific model since
/// templates use ollama as the "local fast worker" slot.
function intendedTier(p: Pick<FlowParticipant, 'backend' | 'model'>): ModelSpeed {
  if (p.backend === 'ollama') return 'fast';
  return modelSpeed(p.model);
}

/// Pick a premium model at the requested tier from the user's healthy
/// backends. Prefers `preferredBackend` if healthy, then falls through
/// PREMIUM_PREFERENCE. If no backend has a model at the exact tier,
/// degrades gracefully (thinking → standard → fast) so the user still
/// gets *something* runnable.
function pickPremium(
  tier: ModelSpeed,
  preferredBackend: Backend,
  healthy: Backend[],
  defaults?: FlowModelDefaults,
): { backend: Backend; model: string } | undefined {
  const order = collectBackendOrder(preferredBackend, healthy);
  const firstAtTier = (b: Backend, t: ModelSpeed) =>
    b === 'ollama' ? undefined : tierDefault(b as Exclude<Backend, 'ollama'>, t, defaults);
  // Exact-tier match.
  for (const b of order) {
    const m = firstAtTier(b, tier);
    if (m) return { backend: b, model: m };
  }
  // Tier fallback ladder. 'frontier' drops to 'thinking' first (a backend
  // without Fable still gets its strongest reasoning model); 'thinking'
  // drops to 'standard' then 'fast'; 'fast' bumps up to 'standard' then
  // 'thinking'; 'standard' tries 'fast' before 'thinking'. 'frontier' sits last on the non-frontier ladders so the
  // expensive model is only ever a last resort, never an auto-upgrade.
  // Always lands on *some* model from a healthy backend if any premium
  // backend is up.
  const fallback: ModelSpeed[] =
    tier === 'frontier'
      ? ['thinking', 'standard', 'fast']
      : tier === 'thinking'
      ? ['standard', 'fast', 'frontier']
      : tier === 'fast'
      ? ['standard', 'thinking', 'frontier']
      // 'standard' steps down before up: a backend with no middle model
      // (Claude files Sonnet as fast) gets Sonnet for a balanced step, not
      // Opus at several times the price.
      : ['fast', 'thinking', 'frontier'];
  for (const t of fallback) {
    for (const b of order) {
      const m = firstAtTier(b, t);
      if (m) return { backend: b, model: m };
    }
  }
  return undefined;
}

function collectBackendOrder(preferred: Backend, healthy: Backend[]): Backend[] {
  const order: Backend[] = [];
  if (preferred !== 'ollama' && healthy.includes(preferred)) order.push(preferred);
  for (const b of PREMIUM_PREFERENCE) {
    if (b === preferred) continue;
    if (healthy.includes(b)) order.push(b);
  }
  return order;
}

/// Pick the replacement backend+model for a single template participant
/// based on what's available. Returns `undefined` to mean "leave as-is"
/// (no healthy backends, or the original was already a custom fit).
export function pickForParticipant(
  p: FlowParticipant,
  ctx: TemplateResolveContext,
): { backend: Backend; model: string } | undefined {
  const tier = intendedTier(p);

  // Fast intent + ollama actually available → prefer the user's first
  // installed ollama model. This keeps the "local worker" pattern from
  // the template when the user has set it up.
  if (tier === 'fast' && ctx.healthyBackends.includes('ollama') && ctx.ollamaModels.length > 0) {
    return { backend: 'ollama', model: ctx.ollamaModels[0] };
  }

  // Otherwise pick a premium model at the intended tier.
  const pick = pickPremium(tier, p.backend, ctx.healthyBackends, ctx.modelDefaults);
  if (pick) return pick;

  return undefined;
}

/// A flow whose steps use a backend this machine can't run, moved to one it
/// can at the same tier: a premium thinking step stays a thinking step, a
/// local fast one becomes a fast one. Steps on a backend it has are left as
/// they are. A flow written on a desktop with Codex still runs on a server
/// with only Claude. Returns the input itself when nothing moved.
export function rebindMissingBackends(
  flow: Flow,
  ctx: {
    healthyBackends: Backend[];
    preferredBackend?: Backend;
    modelDefaults?: FlowModelDefaults;
    /// A model this machine runs although its backend isn't signed in (Ergo
    /// on Codex, served by Bedrock): it stays where it is.
    servesAnyway?: (r: FlowModelRef) => boolean;
  },
): { flow: Flow; moved: Array<{ from: string; to: string }> } {
  const missing = (r: FlowModelRef) => !ctx.healthyBackends.includes(r.backend) && !ctx.servesAnyway?.(r);
  const refs: FlowModelRef[] = [...(flow.participants ?? []), ...flow.steps.flatMap((s) => (!s.participantId && s.model ? [s.model] : []))];
  if (!ctx.healthyBackends.length || !refs.some(missing)) return { flow, moved: [] };
  const out: Flow = JSON.parse(JSON.stringify(flow));
  const moved: Array<{ from: string; to: string }> = [];
  const rebind = (r: FlowModelRef) => {
    if (!missing(r)) return undefined;
    const pick = pickPremium(intendedTier(r), ctx.preferredBackend ?? 'claude', ctx.healthyBackends, ctx.modelDefaults);
    if (pick) moved.push({ from: friendlyModelLabel(r.backend, r.model), to: friendlyModelLabel(pick.backend, pick.model) });
    return pick;
  };
  for (const p of out.participants ?? []) {
    const was = friendlyModelLabel(p.backend, p.model);
    const pick = rebind(p);
    if (!pick) continue;
    p.backend = pick.backend;
    p.model = pick.model;
    // A name the author gave stays; one that only named the old model moves.
    if (p.name === was) p.name = friendlyModelLabel(pick.backend, pick.model);
  }
  for (const step of out.steps) {
    if (!step.model) continue;
    const p = step.participantId ? out.participants?.find((x) => x.id === step.participantId) : undefined;
    if (p) step.model = { backend: p.backend, model: p.model };
    else {
      const pick = rebind(step.model);
      if (pick) step.model = pick;
    }
  }
  return { flow: out, moved };
}

/// Walk a template's participants (and legacy step-level model refs)
/// and rebind each to a working model from the user's environment.
/// Returns a fresh flow object — never mutates the input.
export function resolveTemplateForUser(flow: Flow, ctx: TemplateResolveContext): Flow {
  const out: Flow = JSON.parse(JSON.stringify(flow));
  for (const p of out.participants) {
    const pick = pickForParticipant(p, ctx);
    if (!pick) continue;
    p.backend = pick.backend;
    p.model = pick.model;
    p.name = friendlyModelLabel(pick.backend, pick.model);
  }
  // Sync the legacy step-level `model` field so downstream code that
  // still reads it sees the same picks. Participants are the source of
  // truth post-migration, but keep these mirrored for safety.
  for (const step of out.steps) {
    if (!step.model) continue;
    const p = out.participants.find((x) => x.id === step.participantId);
    if (p) step.model = { backend: p.backend, model: p.model };
  }
  return out;
}
