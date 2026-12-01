// The highest model a worker that doesn't write code may run on.
//
// A research, digest or triage worker spends most of what it costs in its
// flow's steps, and the flow drafter gives planning and review steps the
// thinking tier. Without a ceiling every one of those runs on the flagship,
// whatever the worker's job. With one, a step above it runs at the ceiling
// instead: the same flow, the same backend, a cheaper model.
//
// Workers that write code are left alone (planning a code change is where the
// flagship earns its price), and an admin can lift one worker above it.

import type { Backend } from '../types';
import { modelSpeed, type FlowModelDefaults, type ModelSpeed } from '../modelCatalog';
import { modelAtTier } from './drafterBackend';
import type { Flow } from './schema';

export const MODEL_CEILINGS = ['fast', 'standard', 'thinking'] as const;
export type ModelCeiling = (typeof MODEL_CEILINGS)[number];

const RANK: Record<ModelSpeed, number> = { fast: 0, standard: 1, thinking: 2, frontier: 3 };

export function isModelCeiling(v: unknown): v is ModelCeiling {
  return typeof v === 'string' && (MODEL_CEILINGS as readonly string[]).includes(v);
}

/// Whether `model` sits above `ceiling`. Local models never do.
export function aboveCeiling(backend: Backend, model: string, ceiling: ModelCeiling): boolean {
  if (backend === 'ollama' || !model.trim()) return false;
  return RANK[modelSpeed(model)] > RANK[ceiling];
}

/// `model`, or the backend's model at the ceiling when it sits above it.
export function capModel(backend: Backend, model: string, ceiling: ModelCeiling | undefined, defaults?: FlowModelDefaults): string {
  if (!ceiling || !aboveCeiling(backend, model, ceiling)) return model;
  return modelAtTier(backend, ceiling, defaults) || model;
}

/// The flow with every participant, legacy step model and critic held to the
/// ceiling, and what was lowered (`name: from → to`), for the run's log.
export function capFlow(flow: Flow, ceiling: ModelCeiling | undefined, defaults?: FlowModelDefaults): { flow: Flow; lowered: string[] } {
  if (!ceiling) return { flow, lowered: [] };
  const lowered: string[] = [];
  const cap = (label: string, backend: Backend, model: string) => {
    const to = capModel(backend, model, ceiling, defaults);
    if (to !== model) lowered.push(`${label}: ${model} → ${to}`);
    return to;
  };
  const participants = flow.participants.map((p) => ({ ...p, model: cap(p.name || p.id, p.backend, p.model) }));
  const steps = flow.steps.map((s) => {
    const model = s.model ? { ...s.model, model: cap(s.id, s.model.backend, s.model.model) } : undefined;
    const critic = s.rebound?.critic;
    const rebound = s.rebound && critic ? { ...s.rebound, critic: { ...critic, model: cap(`${s.id} critic`, critic.backend, critic.model) } } : s.rebound;
    return { ...s, ...(model ? { model } : {}), ...(rebound ? { rebound } : {}) };
  });
  return lowered.length ? { flow: { ...flow, participants, steps }, lowered } : { flow, lowered };
}

let ceilingOf: (workerId: string) => ModelCeiling | undefined = () => undefined;

/// How a host says which ceiling a worker is under: set by the server, from
/// the org's rule, the worker's own exemption, and whether it writes code.
export function setWorkerModelCeiling(read: (workerId: string) => ModelCeiling | undefined): void {
  ceilingOf = read;
}

/// The ceiling for this worker's turns and runs. Undefined: none.
export function workerModelCeiling(workerId: string | undefined): ModelCeiling | undefined {
  if (!workerId) return undefined;
  try {
    return ceilingOf(workerId);
  } catch {
    return undefined;
  }
}

/// For the rules page: how many workers each ceiling would move down, counting
/// a worker once when its planning model or any model in its flows is above.
export function ceilingPreview(
  workers: Array<{ heartbeatModel: string; heartbeatBackend?: Backend; flowIds: string[] }>,
  flows: Flow[],
): Record<ModelCeiling, number> {
  const byId = new Map(flows.map((f) => [f.id, f]));
  const out = { fast: 0, standard: 0, thinking: 0 } as Record<ModelCeiling, number>;
  for (const w of workers) {
    const models: Array<[Backend, string]> = [[w.heartbeatBackend ?? 'claude', w.heartbeatModel]];
    for (const id of w.flowIds) {
      const f = byId.get(id);
      if (!f) continue;
      for (const p of f.participants) models.push([p.backend, p.model]);
      for (const s of f.steps) {
        if (s.model) models.push([s.model.backend, s.model.model]);
        if (s.rebound?.critic) models.push([s.rebound.critic.backend, s.rebound.critic.model]);
      }
    }
    for (const c of MODEL_CEILINGS) if (models.some(([b, m]) => aboveCeiling(b, m, c))) out[c] += 1;
  }
  return out;
}
