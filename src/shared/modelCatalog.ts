// Shared catalog of premium-model ids per backend. Same list the welcome
// pane uses to populate the model picker; the flow editor + participants
// editor both read from here so they stay in sync. Local Ollama models
// aren't here — those are detected live via the `ollama:detect` IPC.

import type { Backend } from './types';

/// Premium models per backend. New models added here automatically
/// surface in every picker that imports `PREMIUM_MODELS`. The first
/// entry per backend is the auto-pick default — the "(pick a model)"
/// fallback and the template resolver's per-tier substitution both take
/// the first matching id. We keep `claude-opus-5-6` first so it's the
/// default Claude model (the newest Opus-tier thinking model). Opus 5.5
/// stays directly behind it: nothing here falls back on its own —
/// the id goes straight to `claude --model` — so a machine whose CLI
/// predates 5.6 needs the previous Opus one click away in every picker.
/// `claude-fable-5-2` is the most premium/advanced model (roughly 2x the
/// cost of Opus), listed after the Opus entries for anyone who
/// explicitly wants it; Fable 5.1 trails it for the same reason Opus 5.5
/// trails Opus 5.6. Order also picks the per-tier default: the
/// template resolver substitutes the *first* id at a given speed tier, so
/// `claude-sonnet-5-6` leads the Sonnets to make Sonnet 5.6 the default
/// 'fast' Claude model; Sonnet 5.5 stays right behind it for the same
/// reason Opus 5.5 trails Opus 5.6. Each Claude line keeps its current and
/// previous version only.
///
/// When an older model is retired here, flows that still reference it are
/// auto-lifted to the next-highest version in the same family on load —
/// see `liftMissingModel`.
export const PREMIUM_MODELS: Record<Exclude<Backend, 'ollama'>, string[]> = {
  claude: ['claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5'],
  // `gpt-6.2-sol` (Nov 17 2026) is the auto-pick default: the everyday
  // Sol line at the same $2/$10 price as 6.1. `gpt-6.1-sol` and
  // `gpt-5.6-sol` stay right behind it for the same reason Opus 5.5 trails
  // Opus 5.6 — a CLI or account that predates 6.2 needs them one click
  // away. `gpt-6.3-astra` (Dec 2026) is OpenAI's frontier model, priced
  // well above the Sol line, so like `claude-fable-5-2` the frontier tier
  // is opt-in; `gpt-6.2-astra` and `gpt-6-astra` trail it as the
  // not-rolled-out-yet fallbacks. `gpt-6.1-terra` (Oct
  // 2026) is the standard-tier default; `gpt-5.6-terra` trails it for the
  // same reason as the Sol pair. `gpt-6-luna` is the fast/cheap default;
  // `gpt-5.6-luna` trails it the same way.
  // `ergo-1.0` is Amazon's open-weights Ergo (Dec 1 2026), run by Codex on
  // Bedrock rather than OpenAI (src/main/backends/ergo.ts). Last, so no tier
  // default ever lands on a model that needs Bedrock access.
  codex: ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-5.6-terra', 'gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'ergo-1.0'],
  // Gemini's Flash line iterates far faster than its Pro line — 3.7 Flash
  // shipped while 3.1 Pro is still the newest Pro id. Pro leads the list so
  // it stays the auto-pick + drafter default (first entry = strongest).
  gemini: [
    'gemini-3.1-pro',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
  ],
  // Copilot CLI accepts a curated set of ids served via GitHub's Bedrock
  // gateway. These are the public Copilot-CLI-supported set as of
  // mid-2026; the user can override via Settings → Models if a newer id
  // ships.
  copilot: ['claude-haiku-4.5', 'claude-sonnet-4.6', 'gpt-5.5'],
};

export function premiumModelsForBackend(backend: Exclude<Backend, 'ollama'>): string[] {
  return PREMIUM_MODELS[backend];
}

export function isSupportedPremiumModel(backend: Exclude<Backend, 'ollama'>, model: string): boolean {
  return PREMIUM_MODELS[backend]?.includes(model) ?? false;
}

/// Snap a near-miss model id to its canonical catalog spelling for a
/// backend. AI-drafted flows frequently emit a model with the wrong
/// version separator: most commonly `claude-haiku-4.5` (dotted — which is
/// literally the Copilot spelling) on the `claude` backend, whose catalog
/// id is `claude-haiku-4-5` (dashed). They name the same model, but
/// `isSupportedPremiumModel` is an exact-string match, so the dotted form
/// fails validation. This compares against the catalog ignoring `.` vs `-`
/// version-separator differences and returns the catalog's spelling when
/// one matches; otherwise returns the input unchanged so genuinely-unknown
/// ids still surface a clear "not supported" error.
export function canonicalizePremiumModel(
  backend: Exclude<Backend, 'ollama'>,
  model: string,
): string {
  const list = PREMIUM_MODELS[backend];
  if (!list) return model;
  if (list.includes(model)) return model;
  const norm = (s: string) => s.toLowerCase().replace(/\./g, '-');
  const wanted = norm(model);
  return list.find((m) => norm(m) === wanted) ?? model;
}

/// Parse a model id into a comparable version. Splits the id at its first
/// run of digits: everything before is the `prefix`, everything after is
/// the `suffix`, and the run itself becomes a numeric `version` tuple. The
/// `familyKey` (prefix + suffix) identifies the model *line* independent of
/// version, so `claude-opus-4-8`, `claude-opus-5`, and `claude-opus-5-5`
/// all share the key `claude-opus|` while `gpt-5.4-mini`/`gpt-5.6-mini`
/// share `gpt|mini`. Returns null for ids with no numeric version.
function parseModelVersion(id: string): { familyKey: string; version: number[] } | null {
  const m = id.match(/\d+(?:[.-]\d+)*/);
  if (!m || m.index === undefined) return null;
  const run = m[0];
  const prefix = id.slice(0, m.index).replace(/[-.]+$/, '');
  const suffix = id.slice(m.index + run.length).replace(/^[-.]+/, '');
  const version = run.split(/[.-]/).map((n) => Number(n));
  return { familyKey: `${prefix}|${suffix}`, version };
}

/// Compare two version tuples lexicographically, padding the shorter with
/// zeros so `[5]` (opus 5) sorts above `[4, 8]` (opus 4.8).
function compareModelVersion(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/// Auto-lift a model id that's no longer in the catalog (e.g. a retired
/// `claude-opus-4-8`) to the *next-highest* version in the same model
/// family that we still ship. This keeps existing flows runnable after we
/// drop an old model: a flow pinned to Opus 4.8 lifts to Opus 5.5 rather
/// than failing validation with "not supported".
///
///   - Already-supported ids pass through untouched.
///   - A missing id whose family we recognise lifts to the smallest
///     catalog version strictly greater than it (so 4.8 → 5.5, not → 5.6),
///     falling back to the family's highest version when nothing newer
///     exists (a downgrade beats an unrunnable flow).
///   - An id from an unknown family (e.g. a long-retired dated snapshot)
///     passes through unchanged so validation can still reject it.
///
/// Handles dot/dash version spellings via `parseModelVersion`, so a lift is
/// also a canonicalization for stale ids.
export function liftMissingModel(backend: Exclude<Backend, 'ollama'>, model: string): string {
  const list = PREMIUM_MODELS[backend];
  if (!list || list.includes(model)) return model;
  const target = parseModelVersion(model);
  if (!target) return model;
  const family = list
    .map((id) => ({ id, parsed: parseModelVersion(id) }))
    .filter(
      (e): e is { id: string; parsed: { familyKey: string; version: number[] } } =>
        e.parsed !== null && e.parsed.familyKey === target.familyKey,
    );
  if (family.length === 0) return model;
  const higher = family
    .filter((e) => compareModelVersion(e.parsed.version, target.version) > 0)
    .sort((a, b) => compareModelVersion(a.parsed.version, b.parsed.version));
  if (higher.length > 0) return higher[0].id;
  // Nothing newer in the family — settle for its highest available version.
  const highest = family
    .slice()
    .sort((a, b) => compareModelVersion(b.parsed.version, a.parsed.version));
  return highest[0].id;
}

/// The newest catalog model in the same family AND the same speed tier as
/// `model` — the id an "upgrade my flows" pass should offer. Returns `model`
/// itself when nothing newer ships. A retired id still moves as long as
/// `MODEL_SPEED` knows its tier: a worker's planning model is stored bare and
/// never lifted on load, so it has to be offered the upgrade here.
///
/// Deliberately narrower than `snapToTierDefault`: the drafter may swap Haiku
/// for Sonnet because *it* picked the tier, but a model the user chose by hand
/// only ever moves within its own line — Opus 5.5 → Opus 5.6, Sonnet 5.5 →
/// Sonnet 5.6 — so an upgrade never changes what kind of model a step runs, and
/// staying inside the tier keeps a frontier release from ambushing a
/// thinking-tier pin.
export function newestInFamily(backend: Exclude<Backend, 'ollama'>, model: string): string {
  const list = PREMIUM_MODELS[backend];
  if (!list) return model;
  const target = parseModelVersion(model);
  if (!target) return model;
  const tier = modelSpeed(model);
  let best = model;
  let bestVersion = target.version;
  for (const id of list) {
    if (modelSpeed(id) !== tier) continue;
    const parsed = parseModelVersion(id);
    if (!parsed || parsed.familyKey !== target.familyKey) continue;
    if (compareModelVersion(parsed.version, bestVersion) > 0) {
      best = id;
      bestVersion = parsed.version;
    }
  }
  return best;
}

/// Speed tier per model id. Drives a ⚡ marker in the picker so users
/// can spot the fast/cheap tier at a glance.
///   - 'fast': low latency, low cost; good for workers and quick tasks
///   - 'standard': mid tier; balanced cost vs. quality
///   - 'thinking': premium reasoning models, slower + more expensive
///   - 'frontier': the most advanced + most expensive tier (Fable 5.2,
///     ~2x Opus; GPT-6 Astra on codex). Kept distinct from 'thinking' so
///     the template resolver
///     only assigns it to steps that explicitly ask for it (e.g.
///     planning) instead of substituting it for any thinking step.
export type ModelSpeed = 'fast' | 'standard' | 'thinking' | 'frontier';

const MODEL_SPEED: Record<string, ModelSpeed> = {
  // Claude
  'claude-fable-5-2': 'frontier',
  'claude-fable-5-1': 'frontier',
  // Superseded by 5.1 but kept here so a flow or conversation still pinned
  // to it renders its tier marker correctly until `liftMissingModel` moves
  // it forward.
  'claude-fable-5': 'frontier',
  'claude-opus-5-6': 'thinking',
  'claude-opus-5-5': 'thinking',
  'claude-opus-5': 'thinking',
  'claude-opus-4-8': 'thinking',
  'claude-sonnet-5-6': 'fast',
  'claude-sonnet-5-5': 'fast',
  'claude-sonnet-5': 'fast',
  'claude-sonnet-4-6': 'fast',
  'claude-haiku-5-5': 'fast',
  'claude-haiku-4-5': 'fast',
  // Codex (OpenAI). GPT-5.6 (sol/terra/luna) is the current generation and
  // maps cleanly onto all three tiers on its own: sol is the flagship
  // reasoning model, terra the balanced everyday workhorse, luna the
  // cheapest of the family.
  //
  // terra sat at 'fast' for a while, mirroring how Claude parks Sonnet
  // there. That left 'standard' with no GPT-5.6 model at all, so every
  // codex critic loop defaulted to `gpt-5.4` — a whole generation back —
  // while luna, the actually-cheap model, was never anyone's default.
  // Filing terra as the middle tier and luna as the cheap one fixes both
  // ends at once, and matches how reboundPresets already splits the family
  // (luna = cheap, sol = smart).
  //
  // GPT-6 Astra is the frontier entry: a full generation up from the 5.6
  // line and priced to match, so like Fable it only lands on steps that
  // ask for 'frontier' outright.
  'gpt-6.3-astra': 'frontier',
  'gpt-6.2-astra': 'frontier',
  'gpt-6-astra': 'frontier',
  // GPT-6.1/6.2 Sol nearly match Astra but are priced like the Sol line, so
  // they hold the thinking tier rather than joining Astra at frontier.
  'gpt-6.2-sol': 'thinking',
  'gpt-6.1-sol': 'thinking',
  'gpt-5.6-sol': 'thinking',
  // GPT-6.1 Terra is the balanced 6.1 model, so it takes over terra's
  // middle tier.
  'gpt-6.1-terra': 'standard',
  'gpt-5.6-terra': 'standard',
  'gpt-6-luna': 'fast',
  'gpt-5.6-luna': 'fast',
  'gpt-5.5': 'thinking',
  'gpt-5.4': 'standard',
  'gpt-5.4-mini': 'fast',
  // Always reasons (its effort can't be turned off).
  'ergo-1.0': 'thinking',
  // Gemini. Flash is the mid tier and Flash-Lite the cheap one — the same
  // full-vs-lite split as gpt-5.4 / gpt-5.4-mini above, which finally gives
  // the gemini backend a real 'standard' model for critic loops.
  'gemini-3.1-pro': 'thinking',
  'gemini-3.7-flash': 'standard',
  'gemini-3.6-flash': 'standard',
  'gemini-3.5-flash-lite': 'fast',
  'gemini-3.1-flash-lite': 'fast',
  // Retired from the catalog but kept here so a conversation still pinned
  // to a 2.5 id renders its tier marker correctly until `liftMissingModel`
  // moves it forward.
  'gemini-2.5-pro': 'thinking',
  'gemini-2.5-flash': 'fast',
  // Copilot (uses the underlying model's profile)
  'claude-haiku-4.5': 'fast',
  'claude-sonnet-4.6': 'fast',
};

export function modelSpeed(model: string): ModelSpeed {
  return MODEL_SPEED[model] ?? 'standard';
}

/// A model's speed tier, widened with `local` for anything running on the
/// machine. Local models are recognised by their tag (`qwen3.5:9b`) rather
/// than by the step's backend, because a bare id is all some call sites
/// have — and an on-device model's tier is the fact that it is on-device,
/// not where it lands on a cloud capability ladder it was never ranked on.
export function modelTier(model: string): ModelSpeed | 'local' {
  return model === 'ollama' || model.includes(':') ? 'local' : modelSpeed(model);
}

/// Pretty label for a backend+model combo. Used in the flow editor's
/// unified picker and in run UI breadcrumbs.
///
/// Conventions:
///   - Claude: "Claude Opus 4.7" — title-cased name, dot version
///   - Codex (GPT): "GPT-5.4 mini" / "GPT-5.6 Sol" — keep "GPT" as a
///     literal initialism; dot version. Descriptor qualifiers stay
///     lowercase ("mini") since "MINI" looked shouty; the release
///     codenames (Sol/Terra/Luna, and GPT-6's Astra) are proper names, so
///     they're title-cased like the Gemini qualifiers.
///   - Gemini: "Gemini 2.5 Pro" — title-cased qualifier
///   - Copilot: "{underlying model} (Copilot)" — render the underlying
///     model's nice form, suffix with the gateway in parens
export function friendlyModelLabel(backend: Backend, model: string): string {
  if (!model) return `${backend} (pick model)`;
  if (backend === 'claude') {
    return titleCaseClaude(model);
  }
  if (backend === 'codex') {
    if (model === 'ergo-1.0') return 'Amazon Ergo 1.0 (Codex, Bedrock)';
    return formatGptId(model) + ' (Codex)';
  }
  if (backend === 'gemini') {
    return titleCaseGemini(model);
  }
  if (backend === 'copilot') {
    // Copilot serves underlying claude-* / gpt-* ids; reuse the same
    // formatters so they read consistently.
    if (model.startsWith('claude-')) return titleCaseClaude(normalizeClaudeId(model)) + ' (Copilot)';
    if (model.startsWith('gpt-')) return formatGptId(model) + ' (Copilot)';
    return `${model} (Copilot)`;
  }
  if (backend === 'ollama') {
    return `${model} (local)`;
  }
  return `${backend}:${model}`;
}

/// Convert `claude-opus-4-7` (or `claude-opus-4.7`) → `Claude Opus 4.7`.
function titleCaseClaude(model: string): string {
  // Normalize the version separator so `4-7` and `4.7` both end up as `4.7`.
  const tail = model.replace(/^claude-/, '');
  const versionFixed = tail.replace(/-(\d+)-(\d+)$/, '-$1.$2');
  return (
    'Claude ' +
    versionFixed
      .split('-')
      .map((part) => (/^\d/.test(part) ? part : (part[0]?.toUpperCase() ?? '') + part.slice(1)))
      .join(' ')
  );
}

/// Map `claude-haiku-4.5` (Copilot-style) to `claude-haiku-4-5` so the
/// shared formatter handles both spellings.
function normalizeClaudeId(model: string): string {
  return model.replace(/(\d+)\.(\d+)$/, '$1-$2');
}

/// `gpt-5.4-mini` → `GPT-5.4 mini`; `gpt-5.6-sol` → `GPT-5.6 Sol`.
function formatGptId(model: string): string {
  // Capture the GPT prefix + version, then format any trailing qualifier.
  const m = model.match(/^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i);
  if (!m) return model;
  const [, version, qualifier] = m;
  if (!qualifier) return `GPT-${version}`;
  // "mini" is a size descriptor and stays lowercase; the release
  // codenames (sol/terra/luna, astra) are proper names, so title-case them.
  const lower = qualifier.toLowerCase();
  const nice = lower === 'mini' ? 'mini' : (lower[0]?.toUpperCase() ?? '') + lower.slice(1);
  return `GPT-${version} ${nice}`;
}

/// `gemini-3.1-pro` → `Gemini 3.1 Pro`; `gemini-3.5-flash-lite` →
/// `Gemini 3.5 Flash-Lite` (each hyphen segment of the qualifier is
/// title-cased, matching how Google writes the name).
function titleCaseGemini(model: string): string {
  const m = model.match(/^gemini-(\d+(?:\.\d+)?)-(.+)$/i);
  if (!m) return model;
  const [, version, qualifier] = m;
  const nice = qualifier
    .split('-')
    .map((part) => (part[0]?.toUpperCase() ?? '') + part.slice(1))
    .join('-');
  return `Gemini ${version} ${nice}`;
}

/// Tier classification used to group choices in pickers. Premium = paid
/// API backends, Local = ollama, Other = the catch-all fallback for
/// hand-typed model ids the user wants to use despite not being in the
/// catalog.
export function modelTierLabel(backend: Backend): 'Premium' | 'Local' | 'Other' {
  if (backend === 'ollama') return 'Local';
  if (
    backend === 'claude' ||
    backend === 'codex' ||
    backend === 'gemini' ||
    backend === 'copilot'
  ) {
    return 'Premium';
  }
  return 'Other';
}

/// Per-tier model overrides for one backend. An absent (or blank) tier means
/// "auto" — resolve it from the catalog via `latestAtTier`.
export type ModelTierDefaults = Partial<Record<ModelSpeed, string>>;

/// The user's flow model defaults, keyed by backend. Lives in AppSettings;
/// consumed by the flow drafter, the template resolver, and the worker
/// drafter so all three agree on which model a given tier means.
export type FlowModelDefaults = Partial<
  Record<Exclude<Backend, 'ollama'>, ModelTierDefaults>
>;

/// The catalog's own pick for a tier — what "auto" resolves to.
///
/// Takes the FIRST catalog entry at the tier (list order encodes intent:
/// copilot parks Haiku ahead of Sonnet at the fast tier because fast means
/// *cheap*, not *newest*), then lifts it to the highest version within that
/// entry's own family AT THE SAME TIER. The lift is the self-maintaining
/// part: appending `claude-sonnet-5-2` below `claude-sonnet-5` can't silently
/// leave the default pinned to the older sibling, which is how codex's
/// standard tier ended up on a last-generation model. Staying inside the
/// family keeps the lift from crossing into a pricier line, and staying
/// inside the tier keeps it from promoting a `standard` default onto a
/// `thinking` model.
///
/// Returns undefined when the backend has no model at that tier at all.
export function latestAtTier(
  backend: Exclude<Backend, 'ollama'>,
  tier: ModelSpeed,
): string | undefined {
  const models = PREMIUM_MODELS[backend];
  if (!models) return undefined;
  const atTier = models.filter((m) => modelSpeed(m) === tier);
  const lead = atTier[0];
  if (!lead) return undefined;
  const leadParsed = parseModelVersion(lead);
  if (!leadParsed) return lead;
  let best = lead;
  let bestVersion = leadParsed.version;
  for (const id of atTier.slice(1)) {
    const parsed = parseModelVersion(id);
    if (!parsed || parsed.familyKey !== leadParsed.familyKey) continue;
    if (compareModelVersion(parsed.version, bestVersion) > 0) {
      best = id;
      bestVersion = parsed.version;
    }
  }
  return best;
}

/// The model a tier resolves to for a backend, honouring the user's
/// Settings → Flows override when they've pinned one. An override that
/// isn't a supported id (a stale pin left behind when we retire a model)
/// falls back to auto rather than poisoning every flow the user drafts.
///
/// The override is deliberately NOT required to sit at the tier it's
/// filed under — pinning `fast` to a thinking model is a legitimate (if
/// expensive) choice, and second-guessing it would make the setting a lie.
export function tierDefault(
  backend: Exclude<Backend, 'ollama'>,
  tier: ModelSpeed,
  defaults?: FlowModelDefaults,
): string | undefined {
  // The org's pin first: on a server it is the admin's rule (org.json
  // `modelDefaults`), over whatever the machine's own settings say.
  for (const pins of [orgPins(), defaults]) {
    const override = pins?.[backend]?.[tier]?.trim();
    if (!override) continue;
    const canon = canonicalizePremiumModel(backend, override);
    if (isSupportedPremiumModel(backend, canon)) return canon;
  }
  return latestAtTier(backend, tier);
}

let readOrgModelDefaults: () => FlowModelDefaults | undefined = () => undefined;

/// Where the org's tier pins are read from: set by a host that has org rules
/// (the server), so every tier lookup in the process honours them.
export function setOrgModelDefaults(read: () => FlowModelDefaults | undefined): void {
  readOrgModelDefaults = read;
}

function orgPins(): FlowModelDefaults | undefined {
  try {
    return readOrgModelDefaults();
  } catch {
    return undefined;
  }
}

/// Rewrite a model id to whatever its own tier currently resolves to.
///
/// This is the enforcement half of the flow model defaults: a drafting CLI
/// picks the *tier* well (planning deserves reasoning, formatting doesn't)
/// but routinely names a stale id from its training data — `gpt-5.4-mini`
/// where `gpt-6-luna` is current. Tier intent is the drafter's call; the
/// specific id is ours.
///
/// Only ids we already ship are snapped. An unrecognised id is left alone so
/// `liftMissingModel` and then validation can deal with it — silently turning
/// a typo into a working model would hide a genuine drafting error.
export function snapToTierDefault(
  backend: Exclude<Backend, 'ollama'>,
  model: string,
  defaults?: FlowModelDefaults,
): string {
  if (!isSupportedPremiumModel(backend, model)) return model;
  return tierDefault(backend, modelSpeed(model), defaults) ?? model;
}
