// What the step editor's critic pickers offer. Pure, so the "never lose what
// the flow file already says" rule can be tested without rendering.

import type { Backend, PersonaKey } from '@shared/types';
import type { FlowModelRef } from '@shared/flows/schema';
import { PREMIUM_MODELS, friendlyModelLabel } from '@shared/modelCatalog';
import { PERSONA_DISPLAY } from '@shared/reboundPresets';

export interface CriticModelChoice {
  value: string;
  label: string;
  ref: FlowModelRef;
}

export interface CriticModelGroup {
  label: string;
  choices: CriticModelChoice[];
}

/// The CLIs that can review. Copilot takes its prompt in argv, which the
/// reviewer's stdin dispatch can't feed (see reboundPresets.ts).
const CRITIC_BACKENDS: ReadonlyArray<{ backend: Exclude<Backend, 'ollama'>; label: string }> = [
  { backend: 'claude', label: 'Claude' },
  { backend: 'codex', label: 'Codex' },
  { backend: 'gemini', label: 'Gemini' },
];

export function criticValue(ref: FlowModelRef): string {
  return `${ref.backend}:${ref.model}`;
}

/// Every model a critic can run on, by CLI. A critic the flow already names
/// but the lists don't have (a local model not pulled here, a hand-typed id)
/// comes first as its own choice, so opening the editor never changes it.
export function criticModelGroups(current: FlowModelRef, ollamaModels: string[]): CriticModelGroup[] {
  const choice = (backend: Backend, model: string, label: string): CriticModelChoice => {
    const ref = { backend, model };
    return { value: criticValue(ref), label, ref };
  };
  const groups: CriticModelGroup[] = CRITIC_BACKENDS.map(({ backend, label }) => ({
    label,
    choices: (PREMIUM_MODELS[backend] ?? []).map((m) => choice(backend, m, friendlyModelLabel(backend, m))),
  }));
  groups.push({ label: 'Local', choices: ollamaModels.map((m) => choice('ollama', m, `${m} (local)`)) });
  const listed = groups.some((g) => g.choices.some((c) => c.value === criticValue(current)));
  if (!listed) {
    groups.unshift({
      label: 'Set in this flow',
      choices: [choice(current.backend, current.model, criticValue(current))],
    });
  }
  return groups.filter((g) => g.choices.length > 0);
}

/// Personas for the picker. One the flow names that this version doesn't know
/// stays selectable for the same reason.
export function criticPersonaChoices(current: string | undefined): Array<{ value: string; label: string }> {
  const known = (Object.keys(PERSONA_DISPLAY) as PersonaKey[]).map((key) => ({
    value: key as string,
    label: PERSONA_DISPLAY[key].label,
  }));
  if (current && !known.some((p) => p.value === current)) known.unshift({ value: current, label: current });
  return known;
}
