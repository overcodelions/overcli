// Changing how a worker works by saying what should change: "run the tests
// before you push", "stop for me after the plan". The model revises the
// flow (reviseFlowFromPrompt); what comes back is held to what the flow
// could already do before anyone reads it, so a sentence can't widen a
// worker: no tool its steps didn't have, every outside step still asking,
// and only an admin takes a checkpoint out. Models stay as they were unless
// the caller may move them (`models`: its manager or an admin, who reads the
// change before it's saved). Nothing here saves.

import { resolveStepModel, type Flow, type FlowModelRef, type FlowStep } from '../../shared/flows/schema';
import { canonicalizePremiumModel, friendlyModelLabel, isSupportedPremiumModel, modelTier, PREMIUM_MODELS, type ModelSpeed } from '../../shared/modelCatalog';
import { commandGrant } from '../../shared/org/access';
import { SERVER_TOOL } from '../../shared/org/roleTools';
import { resolveStepEffect } from '../flows/stepEffect';

/// A narrowed shell grant a step may list (`Bash(git -C /data/repos/* log:*)`):
/// one command by how it starts, nothing chained or redirected. Bare `Bash`
/// (any command) is not one.
export function isCommandRule(t: string): boolean {
  return /^Bash\(.+\)$/.test(t) && commandGrant(t) !== null;
}

/// More than any flow a manager would read as a list.
export const FLOW_EDIT_MAX_STEPS = 12;

/// A step as the Job tab shows it.
export interface FlowStepView {
  id: string;
  label: string;
  tools: string[];
  /// It stops for someone before it starts.
  checkpoint: boolean;
  /// It acts outside the server, so it asks first.
  external: boolean;
  onlyIfChanged: boolean;
  /// Where a failed or rejected step sends the work, and how many times,
  /// before it stops for someone. Earlier step = a loop; itself = a retry.
  onFail?: { to: string; label: string; times: number };
  /// A second model checks this step. `rounds` only for back-and-forth:
  /// a plain review's round count is fixed by the runner.
  critic?: { rounds?: number };
  /// The model it runs on as written ("Claude Opus 5.5") and its kind: fast,
  /// standard, thinking, frontier, or local (on the machine). Absent when
  /// the step names none.
  model?: { label: string; tier: ModelSpeed | 'local' };
}

/// "run_tests" → "Run tests".
export function stepLabel(s: Pick<FlowStep, 'id'>): string {
  const t = s.id.replace(/[_-]+/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : s.id;
}

export function stepsOf(flow: Pick<Flow, 'steps'> & Partial<Pick<Flow, 'participants'>>): FlowStepView[] {
  return flow.steps.map((s, i) => {
    // Only participants are read from the flow.
    const m = resolveStepModel(flow as Flow, s);
    return {
    id: s.id,
    label: stepLabel(s),
    tools: [...(s.tools ?? [])],
    // The first step has nothing before it to stop after.
    checkpoint: i > 0 && s.pauseBefore === true,
    external: resolveStepEffect(s) === 'external',
    onlyIfChanged: s.onlyIfChanged === true,
    ...(s.onFail?.action === 'goto' ? { onFail: { to: s.onFail.target, label: stepLabel({ id: s.onFail.target }), times: s.onFail.maxRetries } } : {}),
    ...(s.rebound ? { critic: s.rebound.mode === 'collab' ? { rounds: s.rebound.maxIters } : {} } : {}),
    ...(m.model ? { model: { label: friendlyModelLabel(m.backend, m.model), tier: modelTier(m.model) } } : {}),
    };
  });
}

/// `kept`: what it asked for and was put back, in words, so whoever asked
/// hears it instead of the save quietly doing less: models, for now.
type Held = { ok: true; flow: Flow; kept: string[] } | { ok: false; error: string };

/// Said beside the models it put back: what a step costs and how well it
/// thinks is its manager's call (or an admin's), and they see it moving.
export const MODELS_KEPT = 'Only its manager or an admin can change which model a step runs on.';

const sameModel = (a: FlowModelRef, b: FlowModelRef) => a.backend === b.backend && a.model === b.model;

/// A model this server offers, in its catalog spelling, or why not. One the
/// flow already ran on stays, offered or not: only a new pick is checked. A
/// local (ollama) model is whatever the machine has, so any name goes.
function offered(ref: FlowModelRef, who: string, had: FlowModelRef[]): { ok: true; ref: FlowModelRef } | { ok: false; error: string } {
  if (had.some((h) => sameModel(h, ref))) return { ok: true, ref };
  const model = (ref.model ?? '').trim();
  if (ref.backend === 'ollama') return model ? { ok: true, ref: { ...ref, model } } : { ok: false, error: `Pick a model for ${who}.` };
  if (!(ref.backend in PREMIUM_MODELS)) return { ok: false, error: `${who} names ${ref.backend}, which isn’t a backend flows run on.` };
  const id = canonicalizePremiumModel(ref.backend, model);
  if (!id || !isSupportedPremiumModel(ref.backend, id)) return { ok: false, error: `${model || 'No model'} isn’t a ${ref.backend} model this server offers (${who}).` };
  return { ok: true, ref: { ...ref, model: id } };
}

export interface FlowEditRules { admin: boolean; servers?: string[]; models?: boolean; granted?: string[]; anyCommand?: boolean }

/// `after` kept within what `before` allowed. Errors say what to ask for
/// instead; quiet repairs (models, permission modes, approvals) are made.
/// `servers` are the MCP servers the worker already holds: its flow may take
/// up their tools, since whoever gave it the server already said it may use
/// them. Anything else new is refused. `models`: the caller may change which
/// model each step runs on (participants, a step's own model, its critic),
/// held to the models this server offers. Without it they're put back and
/// `kept` says so.
///
/// `granted`: tools the org already lets every worker use (Setup → Workers →
/// Permissions, e.g. `Bash(git log:*)`), so a step may take them up as it may a
/// server's. `anyCommand`: a new narrowed shell grant (isCommandRule) is
/// fine too: an admin, who could grant it org-wide anyway, or an org whose
/// workers may already run any command.
export function holdFlowEdit(before: Flow, after: Flow, opts: FlowEditRules): Held {
  if (!after.steps.length) return { ok: false, error: 'It needs at least one step.' };
  if (after.steps.length > FLOW_EDIT_MAX_STEPS) return { ok: false, error: `Keep it to ${FLOW_EDIT_MAX_STEPS} steps or fewer.` };
  const was = new Map(before.steps.map((s) => [s.id, s]));
  const tools = new Set(before.steps.flatMap((s) => s.tools ?? []));
  const anyUntooled = before.steps.some((s) => !(s.tools ?? []).length);
  const modes = new Set(before.steps.flatMap((s) => (s.permissionMode ? [s.permissionMode] : [])));
  const critics: FlowModelRef[] = [
    ...before.participants.map((p) => ({ backend: p.backend, model: p.model })),
    ...before.steps.flatMap((s) => (s.rebound ? [s.rebound.critic] : [])),
    ...before.steps.flatMap((s) => (s.model ? [s.model] : [])),
  ];
  const people = new Set(before.steps.flatMap((s) => s.handsOff ?? []));
  // The participants it keeps: as asked when models may move, else as they were.
  let cast = before.participants;
  if (opts.models) {
    if (!after.participants?.length) return { ok: false, error: 'It needs at least one participant to run its steps.' };
    const ids = new Set<string>();
    cast = [];
    for (const p of after.participants) {
      if (!p.id?.trim()) return { ok: false, error: 'Every participant needs an id.' };
      if (ids.has(p.id)) return { ok: false, error: `Two participants are called “${p.id}”.` };
      ids.add(p.id);
      const ok = offered({ backend: p.backend, model: p.model }, `“${p.name || p.id}”`, critics);
      if (!ok.ok) return ok;
      cast.push({ ...structuredClone(p), model: ok.ref.model });
    }
  }
  const participants = new Set(cast.map((p) => p.id));
  const primary = cast[0]?.id;
  // The server's own tool (notify, ask_desktop) comes with every worker's run,
  // so nobody installs it: "post the top 10 to #triage" is a step it may add.
  // Each call is still judged when it's made (toolGateway.ts, runtime.ts).
  const servers = new Set([...(opts.servers ?? []), SERVER_TOOL]);
  // An MCP tool is `mcp__<server>__<tool>`; `mcp__<server>` alone is all of them.
  const granted = new Set(opts.granted ?? []);
  const held = (t: string) => granted.has(t) || (opts.anyCommand === true && isCommandRule(t)) || [...servers].some((n) => t === `mcp__${n}` || t.startsWith(`mcp__${n}__`));

  if (!opts.admin) {
    const stops = before.steps.filter((s, i) => i > 0 && s.pauseBefore);
    const kept = new Map(after.steps.map((s, i) => [s.id, i > 0 && s.pauseBefore === true]));
    const gone = stops.find((s) => !kept.get(s.id));
    if (gone) return { ok: false, error: `Only an admin can take out the stop before “${stepLabel(gone)}”.` };
  }

  const steps: FlowStep[] = [];
  for (const s of after.steps) {
    const old = was.get(s.id);
    // No tools listed lets a step use any. A flow that had no such step gets
    // none: an empty step is one that only writes up what came before it
    // (a report, a summary), so it reads and nothing else.
    const readOnly = !(s.tools ?? []).length && !anyUntooled;
    const list = readOnly ? ['Read'] : (s.tools ?? []);
    const extra = readOnly ? [] : [...new Set(list.filter((t) => !tools.has(t) && !held(t)))];
    const missing = [...new Set(extra.flatMap((t) => /^mcp__(.+?)(?:__|$)/.exec(t)?.slice(1, 2) ?? []))];
    if (missing.length) {
      return { ok: false, error: `That needs the ${missing.join(' and ')} tool${missing.length === 1 ? '' : 's'}. Give it ${missing.length === 1 ? 'that' : 'those'} on Setup → Tools first.` };
    }
    if (extra.length) {
      const how = extra.some(isCommandRule) ? ' An admin can allow a command for every worker on Setup → Workers → Permissions, or save this change themselves.' : '';
      return { ok: false, error: `That needs ${extra.join(', ')}, which none of its steps can use now.${how}` };
    }
    const { model: asked, rebound, ...rest } = s;
    if (opts.models) {
      // Its model is its manager's to move: take the participant, its own
      // model and its critic as asked, each one the server offers.
      const step: FlowStep = { ...rest, ...(readOnly ? { tools: list } : {}), participantId: participants.has(s.participantId) ? s.participantId : (old && participants.has(old.participantId) ? old.participantId : primary ?? s.participantId) };
      if (asked?.model) {
        const ok = offered(asked, `“${stepLabel(s)}”`, critics);
        if (!ok.ok) return ok;
        step.model = ok.ref;
      }
      if (rebound) {
        const ok = offered(rebound.critic, `the check on “${stepLabel(s)}”`, critics);
        if (!ok.ok) return ok;
        step.rebound = { ...rebound, critic: ok.ref };
      }
      steps.push(keepAsking(step, old, modes, people));
      continue;
    }
    // Moving a step it already had to another participant on a different
    // model is a model change by another name: it stays where it was, and
    // modelsKept says so. One on the same model is only a relabel.
    const wanted = participants.has(s.participantId) ? s.participantId : (old?.participantId ?? primary ?? s.participantId);
    const from = old ? before.participants.find((p) => p.id === old.participantId) : undefined;
    const to = before.participants.find((p) => p.id === wanted);
    const movesModel = !!old && wanted !== old.participantId && !!from && !!to && !sameModel(from, to);
    const step: FlowStep = {
      ...rest,
      ...(readOnly ? { tools: list } : {}),
      ...(old?.model ? { model: old.model } : {}),
      participantId: movesModel ? old.participantId : wanted,
    };
    if (old?.rebound) step.rebound = rebound ? { ...rebound, critic: old.rebound.critic } : old.rebound;
    else if (rebound && critics.some((c) => sameModel(c, rebound.critic))) step.rebound = rebound;
    steps.push(keepAsking(step, old, modes, people));
  }
  const flow: Flow = {
      ...after,
      id: before.id,
      name: after.name?.trim() || before.name,
      input: before.input,
      participants: structuredClone(cast),
      steps,
      ...(before.tags ? { tags: [...before.tags] } : {}),
      ...(before.archived ? { archived: true } : {}),
      source: before.source,
      filePath: before.filePath,
  };
  return { ok: true, flow, kept: modelsKept(after, flow) };
}

/// What a step may not widen whatever else moves: its permission mode, who it
/// hands off to, and asking before it acts outside.
function keepAsking(step: FlowStep, old: FlowStep | undefined, modes: Set<string>, people: Set<string>): FlowStep {
  if (step.permissionMode && !modes.has(step.permissionMode)) {
    if (old?.permissionMode) step.permissionMode = old.permissionMode;
    else delete step.permissionMode;
  }
  if (step.handsOff) {
    const to = step.handsOff.filter((n) => people.has(n));
    if (to.length) step.handsOff = to;
    else delete step.handsOff;
  }
  // A step that asked before still asks, whatever its new words say.
  if (old && resolveStepEffect(old) === 'external') step.effect = 'external';
  return step;
}

/// Each step whose model the change asked to move and that stays put, or
/// whose second model (its critic) does, in words.
function modelsKept(asked: Flow, held: Flow): string[] {
  const out: string[] = [];
  const name = (m: FlowModelRef) => friendlyModelLabel(m.backend, m.model);
  const heldById = new Map(held.steps.map((s) => [s.id, s]));
  for (const s of asked.steps) {
    const h = heldById.get(s.id);
    if (!h) continue;
    // A participant it named that the flow doesn't have reads as no model.
    const want = s.model ?? asked.participants?.find((p) => p.id === s.participantId);
    const have = resolveStepModel(held, h);
    if (want?.model && have.model && !sameModel(want, have)) out.push(`“${stepLabel(s)}” stays on ${name(have)}, not ${name(want)}.`);
    if (s.rebound?.critic.model && h.rebound && !sameModel(s.rebound.critic, h.rebound.critic)) out.push(`“${stepLabel(s)}” is still checked by ${name(h.rebound.critic)}, not ${name(s.rebound.critic)}.`);
  }
  return out;
}

/// What changed, in words, for the person to read before saving. Empty:
/// nothing a step does changed.
export function describeFlowEdit(before: Flow, after: Flow): string[] {
  const out: string[] = [];
  const was = new Map(before.steps.map((s, i) => [s.id, { s, i }]));
  const now = new Map(after.steps.map((s, i) => [s.id, { s, i }]));
  for (const s of before.steps) if (!now.has(s.id)) out.push(`Takes out “${stepLabel(s)}”.`);
  after.steps.forEach((s, i) => {
    const o = was.get(s.id);
    if (!o) {
      out.push(i > 0 ? `Adds “${stepLabel(s)}” after “${stepLabel(after.steps[i - 1])}”.` : `Adds “${stepLabel(s)}” first.`);
      return;
    }
    const a = o.s;
    const stopA = o.i > 0 && a.pauseBefore === true;
    const stopB = i > 0 && s.pauseBefore === true;
    if (!stopA && stopB) out.push(`Stops for someone before “${stepLabel(s)}”.`);
    if (stopA && !stopB) out.push(`No longer stops before “${stepLabel(s)}”.`);
    const gained = (s.tools ?? []).filter((t) => !(a.tools ?? []).includes(t));
    const lost = (a.tools ?? []).filter((t) => !(s.tools ?? []).includes(t));
    if (gained.length) out.push(`“${stepLabel(s)}” can also use ${gained.join(', ')}.`);
    if (lost.length) out.push(`“${stepLabel(s)}” no longer uses ${lost.join(', ')}.`);
    if ((a.systemPromptOverride ?? '') !== (s.systemPromptOverride ?? '') || a.role !== s.role || a.output !== s.output) out.push(`Changes what “${stepLabel(s)}” does.`);
    if (!a.onlyIfChanged && s.onlyIfChanged) out.push(`Skips “${stepLabel(s)}” when nothing changed.`);
    if (a.onlyIfChanged && !s.onlyIfChanged) out.push(`Always runs “${stepLabel(s)}”.`);
    const from = resolveStepModel(before, a);
    const to = resolveStepModel(after, s);
    if (from.model && to.model && !sameModel(from, to)) out.push(`“${stepLabel(s)}” runs on ${friendlyModelLabel(to.backend, to.model)} instead of ${friendlyModelLabel(from.backend, from.model)}.`);
    if (a.rebound && s.rebound && !sameModel(a.rebound.critic, s.rebound.critic)) out.push(`“${stepLabel(s)}” is checked by ${friendlyModelLabel(s.rebound.critic.backend, s.rebound.critic.model)} instead of ${friendlyModelLabel(a.rebound.critic.backend, a.rebound.critic.model)}.`);
    const loop = (x: FlowStep) => (x.rebound ? { ...x.rebound, critic: null } : null);
    if (JSON.stringify(a.inputs) !== JSON.stringify(s.inputs) || JSON.stringify(a.onFail ?? null) !== JSON.stringify(s.onFail ?? null) || JSON.stringify(loop(a)) !== JSON.stringify(loop(s))) {
      if (!out.some((x) => x.includes(`“${stepLabel(s)}” does`))) out.push(`Changes how “${stepLabel(s)}” is checked or fed.`);
    }
  });
  const order = (f: Flow, keep: Set<string>) => f.steps.map((s) => s.id).filter((id) => keep.has(id));
  const both = new Set(before.steps.map((s) => s.id).filter((id) => now.has(id)));
  if (order(before, both).join('\n') !== order(after, both).join('\n')) out.push('Puts the steps in a new order.');
  return out;
}

/// A free id for a worker's own copy of a shared flow.
export function copyFlowId(flowId: string, workerName: string, taken: (id: string) => boolean): string {
  const who = workerName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
  const base = `${flowId}-${who}`.slice(0, 60).replace(/-+$/, '');
  if (!taken(base)) return base;
  for (let n = 2; ; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
}
