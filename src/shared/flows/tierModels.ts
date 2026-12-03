// The org's own tiers: one model for each of Fast, Standard, Thinking and
// Frontier, from whichever provider the server can run (Setup → Models).
//
// A flow step names a concrete model; its tier is that model's. On a server
// with tier models set, a step runs on its tier's model instead, whatever its
// flow names, so the server decides what runs without anyone editing flows.
// A tier left on Auto leaves its steps as their flows name them. Worker turns
// follow the same rule: the tier of the model a worker plans on, or Fast when
// it has none of its own.

import type { Backend } from '../types';
import { friendlyModelLabel, modelSpeed, type FlowModelDefaults, type ModelSpeed } from '../modelCatalog';
import { modelAtTier, pickDrafterBackend, resolveWorkerModel } from './drafterBackend';
import { capModel, type ModelCeiling } from './modelCeiling';
import type { Flow, FlowModelRef } from './schema';

/// One row of tiers: a model for each tier set, the rest on Auto.
export type TierModels = Partial<Record<ModelSpeed, FlowModelRef>>;

/// The org's two rows: workers that write code, and everyone else. A run no
/// worker started (a person's own) takes the coders' row.
export interface OrgTierModels {
  code?: TierModels;
  other?: TierModels;
}

export type WorkerTierKind = 'code' | 'other';

export const TIER_ORDER: readonly ModelSpeed[] = ['fast', 'standard', 'thinking', 'frontier'];

const same = (a: FlowModelRef, b: FlowModelRef) => a.backend === b.backend && a.model === b.model;

/// The tier `ref` counts as here: the lowest one the org chose it for, else
/// the catalog's. So a model picked for Fast stays Fast, whatever the catalog
/// calls it (Ergo always reasons, so the catalog calls it Thinking).
export function orgTierOf(ref: FlowModelRef, tiers: TierModels | undefined): ModelSpeed {
  for (const t of TIER_ORDER) {
    const chosen = tiers?.[t];
    if (chosen && same(chosen, ref)) return t;
  }
  return modelSpeed(ref.model);
}

/// `ref` on the org's model for its tier, or unchanged when that tier is on
/// Auto. A local model (Ollama) is nobody's tier and stays.
export function onOrgTier(ref: FlowModelRef, tiers: TierModels | undefined): FlowModelRef {
  if (!tiers || ref.backend === 'ollama' || !ref.model) return ref;
  const chosen = tiers[orgTierOf(ref, tiers)];
  return chosen ? { backend: chosen.backend, model: chosen.model } : ref;
}

/// The flow with every participant, step model and critic on its tier's
/// model, and what moved (`from → to`), for the run's log.
export function applyTierModels(flow: Flow, tiers: TierModels | undefined): { flow: Flow; moved: string[] } {
  if (!tiers || !Object.values(tiers).some(Boolean)) return { flow, moved: [] };
  const moved = new Set<string>();
  const move = (ref: FlowModelRef): FlowModelRef => {
    const to = onOrgTier(ref, tiers);
    if (!same(to, ref)) moved.add(`${friendlyModelLabel(ref.backend, ref.model)} → ${friendlyModelLabel(to.backend, to.model)}`);
    return to;
  };
  const participants = (flow.participants ?? []).map((p) => {
    const to = move({ backend: p.backend, model: p.model });
    if (same(to, p)) return p;
    // A name that only named the old model moves with it.
    const name = p.name === friendlyModelLabel(p.backend, p.model) ? friendlyModelLabel(to.backend, to.model) : p.name;
    return { ...p, backend: to.backend, model: to.model, name };
  });
  const steps = flow.steps.map((s) => {
    const p = s.participantId ? participants.find((x) => x.id === s.participantId) : undefined;
    const model = s.model ? (p ? { backend: p.backend, model: p.model } : move(s.model)) : undefined;
    const critic = s.rebound?.critic;
    const rebound = s.rebound && critic ? { ...s.rebound, critic: { ...critic, ...move({ backend: critic.backend, model: critic.model }) } } : s.rebound;
    return { ...s, ...(model ? { model } : {}), ...(rebound ? { rebound } : {}) };
  });
  return moved.size ? { flow: { ...flow, participants, steps }, moved: [...moved] } : { flow, moved: [] };
}

let readTiers: () => OrgTierModels | undefined = () => undefined;
let kindOf: (workerId: string) => WorkerTierKind = () => 'code';

/// Where the org's tiers are read from: set by a host with org rules.
export function setOrgTierModels(read: () => OrgTierModels | undefined): void {
  readTiers = read;
}

/// Which row a worker's runs and turns take: its Writes code, as the host
/// knows it. Unset: every worker takes the coders' row.
export function setWorkerTierKind(read: (workerId: string) => WorkerTierKind): void {
  kindOf = read;
}

/// The row a run or turn takes: its worker's, or the coders' when no worker
/// started it.
export function orgTierModelsFor(workerId?: string): TierModels | undefined {
  try {
    const all = readTiers();
    if (!all) return undefined;
    const kind = workerId ? kindOf(workerId) : 'code';
    return all[kind === 'other' ? 'other' : 'code'];
  } catch {
    return undefined;
  }
}

/// The backend and model a worker's own turn (its conversation, a supervisor
/// or team turn) runs on: its model's tier here (Fast when it has none),
/// on a backend that can run it, under the org's model limit, and on the
/// tier's model again after the limit lowered it. Null: nothing can run it.
export function pickWorkerTurn(args: {
  backend?: Backend;
  model?: string;
  preferredBackend?: Backend;
  /// Whether `backend` can run here, for `model` (Ergo on a Codex with no
  /// OpenAI sign-in can, nothing else on it can).
  isReady(backend: Backend, model: string | undefined): boolean;
  isEnabled(backend: Backend): boolean;
  ceiling?: ModelCeiling;
  defaults?: FlowModelDefaults;
  tiers?: TierModels;
}): { backend: Backend; model: string } | null {
  const { tiers } = args;
  let want: { backend?: Backend; model?: string } = { backend: args.backend, model: args.model };
  if (tiers) {
    if (!args.model?.trim()) {
      if (tiers.fast) want = { ...tiers.fast };
    } else {
      want = onOrgTier({ backend: args.backend ?? args.preferredBackend ?? 'claude', model: args.model }, tiers);
    }
  }
  const backend = pickDrafterBackend({
    preferred: want.backend ?? args.preferredBackend,
    isHealthy: (b) => args.isReady(b, want.model),
    isEnabled: args.isEnabled,
  });
  if (!backend) return null;
  // The tier's model only means something on its own backend. Moved off it,
  // the worker's own model when that's where it landed, else that backend's
  // Fast (`resolveWorkerModel` with no model of its own).
  // A model with no backend of its own was always meant for whichever runs
  // it; `resolveWorkerModel` translates one that doesn't belong there.
  const own = !want.backend || backend === want.backend ? want.model : backend === args.backend ? args.model : undefined;
  const model = capModel(backend, resolveWorkerModel(backend, own, args.defaults), args.ceiling, args.defaults);
  if (tiers) {
    const to = onOrgTier({ backend, model }, tiers);
    if (to.backend === backend || (args.isEnabled(to.backend) && args.isReady(to.backend, to.model))) return to;
  }
  // Held to its ceiling, a model can land on one this server can't run: Ergo
  // (a Thinking model) under a Fast ceiling became Codex's Fast model, an
  // OpenAI one, on a Codex with no OpenAI sign-in, and the turn failed. The
  // ceiling's tier on a backend that can run it instead.
  if (model !== own && !args.isReady(backend, model)) {
    const at = (b: Backend) => (args.ceiling && modelAtTier(b, args.ceiling, args.defaults)) || capModel(b, resolveWorkerModel(b, undefined, args.defaults), args.ceiling, args.defaults);
    const other = pickDrafterBackend({ preferred: args.preferredBackend, isHealthy: (b) => b !== backend && args.isReady(b, at(b)), isEnabled: args.isEnabled });
    if (other) return { backend: other, model: at(other) };
  }
  return { backend, model };
}
