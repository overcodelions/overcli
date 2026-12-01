// Setup → Tuning: what goes wrong across the org's workers, found by counting
// what their runs already record, each with the org-level fix one click away.
//
// Worker Tuning fixes one worker's job and flows. These are the problems no
// single worker's page can see or fix: a tool refused across workers, a rule
// that makes every manager ask an admin for the same thing, a step that stops
// for an OK on every run and is approved every time. A manager lost an
// afternoon to the first: his worker lacked a tool, its runs were refused,
// and nothing anywhere said "give it the tool".
//
// No model reads anything here: plain counts over the last weeks of runs, the
// same answer every time. Each suggestion is about the org as it is NOW, so
// it goes away by itself once its fix is in (the tool given, the rule set,
// the step allowed): there is nothing to dismiss or keep in step.

import { parseMcpToolName } from '../../shared/flows/mcpTools';
import { mcpServerKey } from '../../shared/flows/toolScope';
import { modelSpeed } from '../../shared/modelCatalog';
import { modelAtTier } from '../../shared/flows/drafterBackend';
import { aboveCeiling, type ModelCeiling } from '../../shared/flows/modelCeiling';
import type { Backend } from '../../shared/types';
import type { Flow } from '../../shared/flows/schema';

export const ORG_TUNING_DAYS = 30;
/// A step stopped for an OK in at least this many runs…
export const PAUSE_MIN_RUNS = 3;
/// …and was approved in at least this share of them.
export const PAUSE_APPROVED_SHARE = 0.8;
/// Workers that don't write code spent at least this on Thinking or Frontier
/// steps before a ceiling is suggested…
export const CEILING_MIN_USD = 10;
/// …a worker's planning turns on such a model, before moving them…
export const PLANNING_MIN_USD = 3;
/// …and one step that neither plans nor reviews, over at least as many runs.
export const STEP_MIN_USD = 5;
export const STEP_MIN_RUNS = 3;
/// Steps whose job is reasoning: a Thinking model there is the point.
const REASONING_ROLES = new Set(['planner', 'plan-reviewer', 'reviewer', 'code-reviewer', 'security-reviewer', 'adversarial-reviewer', 'debugger', 'researcher']);

export interface OrgTuningRun {
  id: string;
  workerId: string;
  flowId: string;
  createdAt: number;
  refusedTools?: string[];
  /// Of those, the servers it had but wasn't let use in that run.
  refusedHeld?: string[];
  pausedSteps?: Array<{ stepId: string; reason: string; at: number }>;
  /// The steps it ran, in order (an attempt each).
  ranSteps: string[];
  /// A step's label by id, from its flow.
  stepLabels: Record<string, string>;
  flowName: string;
  /// What each step cost in this run, and on which model.
  stepCosts?: Array<{ stepId: string; role: string; backend: Backend; model: string; costUSD: number }>;
}

/// A worker's own turn outside any run (turnCostLog.ts).
export interface OrgTuningTurn {
  workerId: string;
  kind: string;
  costUSD: number;
  at: number;
}

export interface OrgTuningWorker {
  id: string;
  name: string;
  /// Who manages it: one manager's workers share one key.
  managerKey: string;
  /// What its runs may use: its role's tools and its own.
  tools: string[];
  roleToolsAlways: boolean;
  alwaysAllow: string[];
  /// Its job description: what says a tool is meant for its runs.
  job?: string;
  /// Its flows' steps: the tools each lists (absent: it may use any) and
  /// the step's own instructions.
  flows?: Array<{ name: string; steps: Array<{ id: string; tools?: string[]; text: string }> }>;
  /// Whether it writes code: the model ceiling never holds it.
  coding?: boolean;
  /// An admin lifted it above the model ceiling.
  aboveCeiling?: boolean;
  /// The model it plans its work on.
  planning?: { backend: Backend; model: string };
}

export type OrgTuningAction =
  | { kind: 'giveTool'; tool: string; workerIds: string[] }
  | { kind: 'clearTool'; tool: string }
  | { kind: 'useOwnTools'; workerIds: string[] }
  | { kind: 'alwaysAllowStep'; workerId: string; key: string }
  | { kind: 'shareWorker'; workerId: string; people: string[] }
  /// A flow change, not a switch: opens the worker's own Tuning with `ask`.
  | { kind: 'tuneFlow'; workerId: string; tool: string; ask: string }
  /// The org's model ceiling, through the rules.
  | { kind: 'setCeiling'; ceiling: ModelCeiling }
  /// The model a worker plans on.
  | { kind: 'planningModel'; workerId: string; model: string }
  /// One step of a flow onto another model on the same backend.
  | { kind: 'stepModel'; workerId: string; flowId: string; stepId: string; backend: Backend; model: string };

/// Someone asked the Slack front door for a worker by name that isn't
/// shared with them, so it went to another worker.
export interface OrgTuningMiss {
  workerId: string;
  /// Their Slack id, and their name as read then.
  user: string;
  by: string;
  at: number;
}

/// Asked for a worker they can't use at least this many times…
export const MISS_MIN_ASKS = 2;

export interface OrgTuningSuggestion {
  /// Stable while the problem stands: what Apply names.
  id: string;
  title: string;
  why: string;
  /// The button's words.
  apply: string;
  action: OrgTuningAction;
  runs: number;
  /// What `runs` counts, when not runs.
  unit?: 'asks' | 'turns';
  workers: string[];
  lastAt: number;
}

export function orgTuning(input: {
  now: number;
  runs: OrgTuningRun[];
  workers: OrgTuningWorker[];
  /// Tools any manager may give (OrgPolicy.allowedMcpServers).
  cleared: string[];
  /// Tools installed on this server. Absent: no registry to ask, so any.
  installed?: string[];
  /// Asks for a worker that still isn't shared with the asker.
  missed?: OrgTuningMiss[];
  /// Workers' own turns, for what planning costs.
  turns?: OrgTuningTurn[];
  /// The org's model ceiling now (Setup → Models).
  ceiling?: ModelCeiling;
}): OrgTuningSuggestion[] {
  const since = input.now - ORG_TUNING_DAYS * 86_400_000;
  const runs = input.runs.filter((r) => r.createdAt >= since);
  const byId = new Map(input.workers.map((w) => [w.id, w]));
  const names = (ids: Iterable<string>) => [...ids].map((id) => byId.get(id)?.name ?? 'a retired worker');
  const out: OrgTuningSuggestion[] = [];

  // ---- Tools its runs were refused ----
  const refused = new Map<string, { runs: Set<string>; workers: Set<string>; lastAt: number }>();
  for (const r of runs) {
    if (!byId.has(r.workerId)) continue;
    const servers = new Set((r.refusedTools ?? []).map((t) => parseMcpToolName(t)?.server).filter((s): s is string => !!s));
    for (const s of servers) {
      const e = refused.get(s) ?? { runs: new Set(), workers: new Set(), lastAt: 0 };
      e.runs.add(r.id);
      e.workers.add(r.workerId);
      e.lastAt = Math.max(e.lastAt, r.createdAt);
      refused.set(s, e);
    }
  }
  const installed = input.installed ? new Set(input.installed) : null;
  const cleared = new Set(input.cleared);
  for (const [tool, e] of refused) {
    const runsOf = (ids: string[]) => runs.filter((r) => ids.includes(r.workerId) && e.runs.has(r.id)).length;
    const lacking = [...e.workers].filter((id) => !byId.get(id)!.tools.includes(tool));
    // Refused one it HAD at the time (not one given since), and still not
    // let use its tools on its own.
    const heldIn = (id: string) => runs.some((r) => r.workerId === id && e.runs.has(r.id) && (r.refusedHeld ?? []).includes(tool));
    const holding = [...e.workers].filter((id) => byId.get(id)!.tools.includes(tool) && !byId.get(id)!.roleToolsAlways && heldIn(id));
    if (lacking.length && (!installed || installed.has(tool))) {
      const n = runsOf(lacking);
      const who = names(lacking);
      out.push({
        id: `give:${tool}`,
        title: `Give ${tool} to ${list(who)}`,
        why: `${plural(n, 'run')} by ${list(who)} ${n === 1 ? 'was' : 'were'} refused ${tool} in the last ${ORG_TUNING_DAYS} days because ${lacking.length === 1 ? 'it doesn’t' : 'they don’t'} have it. Nothing in a flow can fix that; giving the tool does.`,
        apply: lacking.length === 1 ? `Give ${who[0]} ${tool}` : `Give all ${lacking.length} ${tool}`,
        action: { kind: 'giveTool', tool, workerIds: lacking },
        runs: n,
        workers: who,
        lastAt: e.lastAt,
      });
      // Several managers' workers need it, and each would have to ask an
      // admin: let any manager give it.
      const managers = new Set(lacking.map((id) => byId.get(id)!.managerKey));
      if (managers.size >= 2 && !cleared.has(tool)) {
        out.push({
          id: `clear:${tool}`,
          title: `Let any manager give ${tool}`,
          why: `Workers of ${managers.size} different managers were refused ${tool}. Each of those managers has to ask an admin for it today.`,
          apply: `Let managers give ${tool}`,
          action: { kind: 'clearTool', tool },
          runs: n,
          workers: who,
          lastAt: e.lastAt,
        });
      }
    }
    if (holding.length) {
      const n = runsOf(holding);
      const who = names(holding);
      out.push({
        id: `own:${tool}:${holding.slice().sort().join(',')}`,
        title: `Let ${list(who)} use ${holding.length === 1 ? 'its' : 'their'} tools on ${holding.length === 1 ? 'its' : 'their'} own`,
        why: `${list(who)} ${holding.length === 1 ? 'has' : 'have'} ${tool}, but ${plural(n, 'run')} that started without a person’s OK ${n === 1 ? 'was' : 'were'} refused it.`,
        apply: holding.length === 1 ? `Let ${who[0]} use its tools` : `Let all ${holding.length} use their tools`,
        action: { kind: 'useOwnTools', workerIds: holding },
        runs: n,
        workers: who,
        lastAt: e.lastAt,
      });
    }
  }

  // ---- Steps that stop for an OK every time, and get it ----
  const stops = new Map<string, { workerId: string; key: string; label: string; flowName: string; paused: number; approved: number; lastAt: number }>();
  for (const r of runs) {
    const w = byId.get(r.workerId);
    if (!w) continue;
    const seen = new Set<string>();
    for (const p of r.pausedSteps ?? []) {
      // Only the outside-action stop: a flow's own checkpoint and a risky
      // step's look are meant to be looked at, whatever the record says.
      if (p.reason !== 'externalAction' || seen.has(p.stepId)) continue;
      seen.add(p.stepId);
      const key = `${r.flowId}/${p.stepId}`;
      if (w.alwaysAllow.includes(key)) continue;
      const id = `${w.id}|${key}`;
      const e = stops.get(id) ?? { workerId: w.id, key, label: r.stepLabels[p.stepId] ?? p.stepId, flowName: r.flowName, paused: 0, approved: 0, lastAt: 0 };
      e.paused += 1;
      if (r.ranSteps.includes(p.stepId)) e.approved += 1;
      e.lastAt = Math.max(e.lastAt, p.at);
      stops.set(id, e);
    }
  }
  for (const e of stops.values()) {
    if (e.paused < PAUSE_MIN_RUNS || e.approved / e.paused < PAUSE_APPROVED_SHARE) continue;
    const name = byId.get(e.workerId)!.name;
    out.push({
      id: `allow:${e.workerId}|${e.key}`,
      title: `Let ${name} run “${e.label}” without asking`,
      why: `${name} stopped for an OK before “${e.label}” (${e.flowName}) in ${plural(e.paused, 'run')}, and it was approved ${e.approved === e.paused ? 'every time' : `${e.approved} times`}. Each stop waits on a person.`,
      apply: 'Always allow this step',
      action: { kind: 'alwaysAllowStep', workerId: e.workerId, key: e.key },
      runs: e.paused,
      workers: [name],
      lastAt: e.lastAt,
    });
  }

  // ---- Workers people ask for by name but can't use ----
  // Each such ask went to some other worker, often one that does a worse
  // job of it, and the person may never learn why.
  const wanted = new Map<string, Map<string, { by: string; n: number; lastAt: number }>>();
  for (const m of input.missed ?? []) {
    if (m.at < since || !byId.has(m.workerId)) continue;
    const people = wanted.get(m.workerId) ?? new Map();
    const p = people.get(m.user) ?? { by: m.by, n: 0, lastAt: 0 };
    p.n += 1;
    p.lastAt = Math.max(p.lastAt, m.at);
    p.by = m.by;
    people.set(m.user, p);
    wanted.set(m.workerId, people);
  }
  for (const [workerId, people] of wanted) {
    const askers = [...people.entries()].filter(([, p]) => p.n >= MISS_MIN_ASKS);
    if (!askers.length) continue;
    const name = byId.get(workerId)!.name;
    const who = askers.map(([, p]) => p.by);
    const n = askers.reduce((s, [, p]) => s + p.n, 0);
    out.push({
      id: `share:${workerId}:${askers.map(([u]) => u).sort().join(',')}`,
      title: `Share ${name} with ${list(who)}`,
      why: `${list(who)} asked for ${name} by name ${plural(n, 'time')} in the last ${ORG_TUNING_DAYS} days, but ${name} isn’t shared with ${who.length === 1 ? 'them' : 'them all'}, so each ask went to another worker. Sharing changes who can ask ${name}, so check with its manager first.`,
      apply: who.length === 1 ? `Share ${name} with ${who[0]}` : `Share ${name} with all ${who.length}`,
      action: { kind: 'shareWorker', workerId, people: askers.map(([u]) => u) },
      runs: n,
      unit: 'asks',
      workers: [name],
      lastAt: Math.max(...askers.map(([, p]) => p.lastAt)),
    });
  }

  // ---- A tool its job names that no step of its flow uses ----
  // Holding a tool isn't using it: a step with its own tool list and its own
  // checklist does what those say. A ranking worker's job said to read the
  // roadmap tool; its gather step listed every other tool and never that one,
  // so every run ranked without it, and the worker said it had no access.
  for (const w of input.workers) {
    const steps = (w.flows ?? []).flatMap((f) => f.steps.map((s) => ({ ...s, flow: f.name })));
    // A step with no list may use any tool it holds: nothing is skipped.
    if (!steps.length || !w.job?.trim() || steps.some((s) => s.tools === undefined)) continue;
    const mine = runs.filter((r) => r.workerId === w.id);
    if (!mine.length) continue;
    for (const tool of w.tools) {
      if (!namedIn(w.job, tool)) continue;
      const key = mcpServerKey(tool);
      const listed = steps.some((s) => (s.tools ?? []).some((t) => (parseMcpToolName(t)?.server ?? /^mcp__(.+)$/.exec(t)?.[1]) === key));
      // Named in a step that can reach outside tools; a step that only reads
      // files ("rank by its insight count") uses what another step fetched.
      if (listed || steps.some((s) => (s.tools ?? []).some((t) => t.startsWith('mcp__')) && namedIn(s.text, tool))) continue;
      const flows = [...new Set(steps.map((s) => s.flow))];
      out.push({
        id: `unused:${w.id}:${tool}`,
        title: `${w.name}’s job uses ${tool}, but no step of its flow does`,
        why: `${w.name} has ${tool} and its job says to use it, but each step of ${list(flows.map((f) => `“${f}”`))} lists its own tools and follows its own instructions, and none names ${tool}. So its runs never call it, and work that needs it goes without. Add it to the step that should use it, and say in that step what to get from it.`,
        apply: `Change ${w.name}’s flow`,
        action: {
          kind: 'tuneFlow',
          workerId: w.id,
          tool,
          ask: `My job says to use ${tool}, but no step of my flow lists it or says what to do with it, so my runs never call it. Add ${tool} to the step that gathers what the job needs from it (read calls only) and say in that step exactly what to get from it and where to record it, so later steps can use it.`,
        },
        runs: mine.length,
        workers: [w.name],
        lastAt: Math.max(...mine.map((r) => r.createdAt)),
      });
    }
  }

  out.push(...costSuggestions(input, runs, since));
  return out.sort((a, b) => b.runs - a.runs || b.lastAt - a.lastAt);
}

/// What costs more than the work needs: Thinking and Frontier models where no
/// planning or review is going on. Each sums what the runs and turns reported,
/// so a backend that doesn't price (a local model) never shows up.
function costSuggestions(
  input: Parameters<typeof orgTuning>[0],
  runs: OrgTuningRun[],
  since: number,
): OrgTuningSuggestion[] {
  const out: OrgTuningSuggestion[] = [];
  const byId = new Map(input.workers.map((w) => [w.id, w]));
  const usd = (n: number) => `$${n.toFixed(2)}`;
  // Thinking or Frontier.
  const pricey = (b: Backend, m: string) => aboveCeiling(b, m, 'standard');
  const tierWord = (m: string) => (modelSpeed(m) === 'frontier' ? 'Frontier' : 'Thinking');
  // Already run lower by the ceiling, whatever its flow says.
  const held = (w: OrgTuningWorker, b: Backend, m: string) => !!input.ceiling && !w.coding && !w.aboveCeiling && aboveCeiling(b, m, input.ceiling);

  // ---- A ceiling, when there is none ----
  if (!input.ceiling) {
    let cost = 0;
    let lastAt = 0;
    let frontierOnly = true;
    const who = new Set<string>();
    const inRuns = new Set<string>();
    for (const r of runs) {
      const w = byId.get(r.workerId);
      if (!w || w.coding || w.aboveCeiling) continue;
      for (const s of r.stepCosts ?? []) {
        if (!pricey(s.backend, s.model) || !(s.costUSD > 0)) continue;
        cost += s.costUSD;
        who.add(w.name);
        inRuns.add(r.id);
        lastAt = Math.max(lastAt, r.createdAt);
        if (modelSpeed(s.model) !== 'frontier') frontierOnly = false;
      }
    }
    if (cost >= CEILING_MIN_USD) {
      const ceiling: ModelCeiling = frontierOnly ? 'thinking' : 'fast';
      const to = ceiling === 'fast' ? 'Fast' : 'Thinking';
      out.push({
        id: `ceiling:${ceiling}`,
        title: frontierOnly ? 'Keep workers that don’t write code off Frontier models' : 'Limit workers that don’t write code to Fast models',
        why: `${list([...who])} ran steps on ${frontierOnly ? 'Frontier' : 'Thinking or Frontier'} models in ${plural(inRuns.size, 'run')} over the last ${ORG_TUNING_DAYS} days, ${usd(cost)} of what they cost. None of them writes code, where those models earn their price. A model limit runs those steps on the ${to} model instead. Tick Can use any model on a worker’s Where it works page to exempt it, and compare a few results before and after.`,
        apply: `Set the model limit to ${ceiling === 'fast' ? 'Fast only' : 'Up to Thinking'}`,
        action: { kind: 'setCeiling', ceiling },
        runs: inRuns.size,
        workers: [...who],
        lastAt,
      });
    }
  }

  // ---- Planning on a Thinking model ----
  const turns = (input.turns ?? []).filter((t) => t.at >= since && t.kind !== 'helper' && t.kind !== 'slack');
  for (const w of input.workers) {
    const p = w.planning;
    if (!p || !pricey(p.backend, p.model) || held(w, p.backend, p.model)) continue;
    const mine = turns.filter((t) => t.workerId === w.id);
    const cost = mine.reduce((n, t) => n + t.costUSD, 0);
    if (cost < PLANNING_MIN_USD) continue;
    const to = modelAtTier(p.backend, 'fast');
    if (!to || to === p.model) continue;
    out.push({
      id: `planning:${w.id}:${to}`,
      title: `Move ${w.name}’s conversation model to ${to}`,
      why: `${w.name} answers people, replies and decides what to run on ${p.model}, a ${tierWord(p.model)} model: ${plural(mine.length, 'turn')} for ${usd(cost)} in the last ${ORG_TUNING_DAYS} days. The work itself runs in its flows’ steps, which keep their own models. New hires start on the Fast model.`,
      apply: `Use ${to}`,
      action: { kind: 'planningModel', workerId: w.id, model: to },
      runs: mine.length,
      unit: 'turns',
      workers: [w.name],
      lastAt: Math.max(...mine.map((t) => t.at)),
    });
  }

  // ---- A step on a pricier model than its kind of work needs ----
  // Routine work (formatting, summing up, posting) on Thinking or Frontier
  // goes to Fast; planning or review on Frontier goes to Thinking. A step
  // whose work can't be told from its role and name is left alone: drafted
  // flows call most steps `custom`, and a wrong "this doesn't plan" is worse
  // than no card.
  const steps = new Map<string, { w: OrgTuningWorker; flowId: string; flowName: string; stepId: string; label: string; kind: StepKind; backend: Backend; model: string; cost: number; runs: Set<string>; lastAt: number }>();
  for (const r of runs) {
    const w = byId.get(r.workerId);
    if (!w) continue;
    for (const s of r.stepCosts ?? []) {
      if (!pricey(s.backend, s.model) || held(w, s.backend, s.model) || !(s.costUSD > 0)) continue;
      const label = r.stepLabels[s.stepId] ?? s.stepId;
      const kind = stepKind(s.role, `${s.stepId} ${label}`);
      if (kind === 'unclear' || (kind === 'reasoning' && modelSpeed(s.model) !== 'frontier')) continue;
      const key = `${w.id}|${r.flowId}|${s.stepId}|${s.model}`;
      const e = steps.get(key) ?? { w, flowId: r.flowId, flowName: r.flowName, stepId: s.stepId, label, kind, backend: s.backend, model: s.model, cost: 0, runs: new Set<string>(), lastAt: 0 };
      e.cost += s.costUSD;
      e.runs.add(r.id);
      e.lastAt = Math.max(e.lastAt, r.createdAt);
      steps.set(key, e);
    }
  }
  for (const e of steps.values()) {
    if (e.runs.size < STEP_MIN_RUNS || e.cost < STEP_MIN_USD) continue;
    const routine = e.kind === 'routine';
    const to = modelAtTier(e.backend, routine ? 'fast' : 'thinking');
    if (!to || to === e.model) continue;
    const spent = `It ran on ${e.model}, a ${tierWord(e.model)} model, in ${plural(e.runs.size, 'run')} over the last ${ORG_TUNING_DAYS} days, for ${usd(e.cost)}.`;
    const shared = `Every worker using “${e.flowName}” gets the change, so try it on a past run from ${e.w.name}’s Tuning tab if you’re unsure.`;
    out.push({
      id: `step:${e.w.id}:${e.flowId}:${e.stepId}:${to}`,
      title: `Run ${e.w.name}’s “${e.label}” step on ${to}`,
      why: routine
        ? `“${e.label}” in “${e.flowName}” is routine work: it puts together what earlier steps found rather than working anything out. ${spent} Work like it usually does as well on the Fast model. It starts its own conversation there and still gets every earlier step’s output. ${shared}`
        : `“${e.label}” in “${e.flowName}” plans or reviews, which is what Thinking models are for, but it runs on a Frontier one. ${spent} Frontier costs about twice as much, and planning rarely needs it. ${shared}`,
      apply: `Move it to ${to}`,
      action: { kind: 'stepModel', workerId: e.w.id, flowId: e.flowId, stepId: e.stepId, backend: e.backend, model: to },
      runs: e.runs.size,
      workers: [e.w.name],
      lastAt: e.lastAt,
    });
  }
  return out;
}

type StepKind = 'reasoning' | 'routine' | 'unclear';

const ROUTINE_ROLES = new Set(['technical-writer', 'editor', 'shipper']);
/// Words in a step's name that say it works something out.
const REASONING_WORDS = /\b(plan|planning|design|architect|review|research|investigat\w*|analy[sz]\w*|triage|diagnos\w*|debug|decide|decision|spec|assess\w*|evaluat\w*|critique|audit|judge|verify|root.?cause|explor\w*|scope|strategy|think)\b/i;
/// Words that say it only puts things together, reformats or sends.
const ROUTINE_WORDS = /\b(format\w*|summar\w*|write.?up|report|post|notify|publish|send|collect|gather|fetch|extract|convert|clean\w*|label|tag|compile|digest|announce|share|deliver|tidy)\b/i;

/// What kind of work a step does, from its role and its name. Reasoning wins
/// over routine ("Review and summarise" reviews).
export function stepKind(role: string, name: string): StepKind {
  const words = name.replace(/[_-]+/g, ' ');
  if (REASONING_ROLES.has(role) || REASONING_WORDS.test(words)) return 'reasoning';
  if (ROUTINE_ROLES.has(role) || ROUTINE_WORDS.test(words)) return 'routine';
  return 'unclear';
}

/// `flow` with one step on `model`: a participant already on it, or a new
/// one. Other steps keep theirs. Null when the step is gone.
export function moveStepModel(flow: Flow, stepId: string, backend: Backend, model: string): Flow | null {
  const step = flow.steps.find((s) => s.id === stepId);
  if (!step) return null;
  const existing = flow.participants.find((p) => p.backend === backend && p.model === model);
  let id = existing?.id ?? 'fast';
  for (let n = 2; !existing && flow.participants.some((p) => p.id === id); n++) id = `fast_${n}`;
  const participants = existing ? flow.participants : [...flow.participants, { id, name: model, backend, model }];
  return {
    ...flow,
    participants,
    steps: flow.steps.map((s) => (s.id === stepId ? { ...s, participantId: id, ...(s.model ? { model: { backend, model } } : {}) } : s)),
  };
}

/// Whether text names a tool: by its name, or by its last distinctive word
/// (`overapi-productboard` is the job's "Productboard").
function namedIn(text: string, tool: string): boolean {
  const t = text.toLowerCase();
  const name = tool.toLowerCase();
  if (t.includes(name)) return true;
  const last = name.split(/[^a-z0-9]+/).filter(Boolean).pop() ?? '';
  return last.length >= 6 && last !== name && new RegExp(`(^|[^a-z0-9])${last}($|[^a-z0-9])`).test(t);
}

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

function list(xs: string[]): string {
  if (xs.length <= 2) return xs.join(' and ');
  if (xs.length <= 4) return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
  return `${xs.slice(0, 3).join(', ')} and ${xs.length - 3} more`;
}
