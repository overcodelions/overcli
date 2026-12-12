// The summary behind the menu-bar item and the floating status pill (see
// shared/statusSurface.ts), built from the main window's conversations and
// runners, and from flow runs. Pure: no store, no IPC — statusFeed.ts feeds
// it and publishes.
//
// A flow is one row per run, never one per step: its steps run in hidden
// conversations of their own, which are left out here. A run's pause is
// never answerable from the pill — those gates are pushes, deploys and risky
// steps, worth seeing before saying yes — so a run row only ever opens.

import type { StreamEvent, UUID } from '@shared/types';
import {
  STATUS_STATE_ORDER,
  emptyStatusSummary,
  type StatusApproval,
  type StatusSession,
  type StatusSummary,
} from '@shared/statusSurface';
import { flowRunActivityAt, flowRunTitle, type FlowRun } from '@shared/flows/schema';
import { runNeedsYou } from './attentionInbox';
import { findConvLocation, type LookupSource } from './conversationLookup';
import { pauseReasonLabel, runStepPosition } from './components/workers/deskRunRail';
import type { RunnerState } from './runnersStore';
import type { OrgDesktopTask, OrgProposal, OrgWaiting } from './components/workers/org/orgTabStore';

/// What overgo has waiting on you, per org server (the org tab store's
/// lists — the same ones the title bar's overgo count reads).
export interface OrgSources {
  servers: readonly { id: string; me?: { org: string } }[];
  waiting: Readonly<Record<string, OrgWaiting[]>>;
  proposals: Readonly<Record<string, OrgProposal[]>>;
  desktop: Readonly<Record<string, OrgDesktopTask[]>>;
}

/// A failed turn stays on the pill until you open it, or this long.
export const FAILED_VISIBLE_MS = 60 * 60 * 1000;
/// A flow run you started stays on the pill this long after it ends, unless
/// you open it first.
export const RUN_ENDED_VISIBLE_MS = 15 * 60 * 1000;
/// How many rows the pill and the tray carry. The counts still cover all.
export const MAX_STATUS_SESSIONS = 12;
/// How far back a pending request is looked for: the running turn, not the
/// whole transcript.
const SCAN_LIMIT = 400;

type RunnerSlice = Pick<RunnerState, 'events' | 'isRunning' | 'runningSince' | 'activityLabel' | 'errorMessage' | 'completedAt'>;

export interface StatusFeedInput extends LookupSource {
  runners: Record<UUID, RunnerSlice>;
  /// When each conversation was last opened (store `lastSelectedAt`).
  lastSelectedAt: Record<UUID, number>;
  /// When this feed first saw each conversation's current error.
  errorSeenAt: Record<UUID, number>;
  /// Flow runs (flows store `runs`). Absent: no run rows.
  runs?: Readonly<Record<string, FlowRun>>;
  /// When you last opened each run (flows store `lastOpenedAtByRun`).
  runOpenedAt?: Record<string, number>;
  /// When you last touched a run (see runTouched.ts) — keeps a paused run you
  /// are still working with counted as needing you.
  touchedAt?: (run: FlowRun) => number;
  /// overgo's lists. Absent: no org rows.
  org?: OrgSources;
  now: number;
}

type Pending =
  | { kind: 'approval'; approval: StatusApproval; line: string; what: string }
  | { kind: 'open'; line: string };

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/// The part of a tool call worth showing in one line: the command, the file,
/// the URL — whatever the input leads with.
export function describeToolInput(toolInput: string, fallback: string): string {
  try {
    const parsed = JSON.parse(toolInput) as Record<string, unknown>;
    for (const key of ['command', 'file_path', 'path', 'url', 'pattern', 'query', 'prompt', 'description']) {
      const v = parsed[key];
      if (typeof v === 'string' && v.trim()) return clip(v, 160);
    }
  } catch {
    // Not JSON — fall through to the raw text.
  }
  return clip(toolInput || fallback, 160);
}

/// The newest request in the running turn that is still waiting on a person.
export function pendingRequest(events: readonly StreamEvent[]): Pending | null {
  const stop = Math.max(0, events.length - SCAN_LIMIT);
  for (let i = events.length - 1; i >= stop; i--) {
    const k = events[i].kind;
    if (k.type === 'localUser') break;
    if (k.type === 'permissionRequest') {
      const info = k.info;
      if (info.decided || info.decidedBy) continue;
      if (info.toolName === 'ExitPlanMode') return { kind: 'open', line: 'Plan ready for review' };
      return {
        kind: 'approval',
        approval: { kind: 'permission', requestId: info.requestId },
        line: `Wants to use ${info.toolName}`,
        what: describeToolInput(info.toolInput, info.description),
      };
    }
    if (k.type === 'codexApproval') {
      const info = k.info;
      if (info.decided) continue;
      return {
        kind: 'approval',
        approval: { kind: 'codex', callId: info.callId, codexKind: info.kind },
        line: info.kind === 'exec' ? 'Wants to run a command' : 'Wants to edit files',
        what: clip(info.command ?? info.changesSummary ?? info.reason ?? '', 160),
      };
    }
    if (k.type === 'userInputRequest') {
      if (k.info.submitted) continue;
      return { kind: 'open', line: 'Has a question for you' };
    }
  }
  return null;
}

export function buildStatusSummary(input: StatusFeedInput): StatusSummary {
  const summary = emptyStatusSummary();
  const all: StatusSession[] = [];
  for (const [id, runner] of Object.entries(input.runners)) {
    const loc = findConvLocation(input, id);
    if (!loc || loc.kind === 'flow' || loc.conversation.hidden) continue;
    const place = loc.kind === 'project' ? loc.project.name : loc.workspace.name;
    const title = loc.conversation.name?.trim() || 'Untitled conversation';
    // A request outlives its turn in the transcript; only a running turn's
    // request is still waiting on anyone.
    const pending = runner.isRunning ? pendingRequest(runner.events) : null;
    let session: StatusSession | null = null;
    if (pending) {
      session = { id, kind: 'chat', title, place, state: 'needsYou', line: pending.line, since: runner.runningSince ?? null };
      if (pending.kind === 'approval') session.approval = { ...pending.approval, what: pending.what };
    } else if (runner.isRunning) {
      session = {
        id,
        kind: 'chat',
        title,
        place,
        state: 'working',
        line: runner.activityLabel?.trim() || 'Working',
        since: runner.runningSince ?? null,
      };
    } else if (runner.errorMessage) {
      const seen = input.errorSeenAt[id] ?? input.now;
      const opened = (input.lastSelectedAt[id] ?? 0) > seen;
      if (!opened && input.now - seen < FAILED_VISIBLE_MS) {
        session = { id, kind: 'chat', title, place, state: 'failed', line: clip(runner.errorMessage, 120), since: seen };
      }
    } else if (runner.completedAt != null) {
      session = { id, kind: 'chat', title, place, state: 'done', line: 'Finished', since: runner.completedAt };
    }
    if (!session) continue;
    summary.counts[session.state] += 1;
    all.push(session);
  }
  for (const run of Object.values(input.runs ?? {})) {
    const session = runSession(run, input);
    if (!session) continue;
    summary.counts[session.state] += 1;
    all.push(session);
  }
  for (const session of orgSessions(input.org)) {
    summary.counts[session.state] += 1;
    all.push(session);
  }
  const spent = spentSince(input.runners, startOfDay(input.now));
  if (spent > 0) summary.spentTodayUSD = Math.round(spent * 100) / 100;
  all.sort(
    (a, b) =>
      STATUS_STATE_ORDER.indexOf(a.state) - STATUS_STATE_ORDER.indexOf(b.state) || (b.since ?? 0) - (a.since ?? 0),
  );
  summary.sessions = all.slice(0, MAX_STATUS_SESSIONS);
  return summary;
}

/// What overgo has waiting on you, one needs-you row each: a worker's
/// question or approval, a batch it proposes, a task for this desktop. Only
/// what waits on you — the org's other work is other people's, and would
/// bury your own. Titled by the worker, so the row reads "Ada · asks: …".
export function orgSessions(org: OrgSources | undefined): StatusSession[] {
  if (!org) return [];
  const out: StatusSession[] = [];
  for (const s of org.servers) {
    const place = s.me?.org?.trim() || 'overgo';
    for (const w of org.waiting[s.id] ?? []) {
      // The server's titles often lead with the worker's name, which the row
      // already shows: "Gage · needs approval: Gage: Test run…".
      const text = withoutName(w.question || w.title, w.workerName);
      const detail = [w.why?.trim(), w.reaches?.length ? `Reaches ${w.reaches.join(', ')}` : '']
        .filter(Boolean)
        .join(' · ');
      out.push({
        id: `q:${s.id}:${w.runId}:${w.stepId}`,
        kind: 'org',
        title: w.workerName,
        place,
        state: 'needsYou',
        line: w.kind === 'approval' ? `needs approval: ${text}` : `asks: ${text}`,
        since: w.since,
        org: { serverId: s.id, workerId: w.workerId, runId: w.runId },
        ...(detail ? { detail } : {}),
        ...(w.kind === 'approval' ? { orgApproval: { stepId: w.stepId, since: w.since } } : {}),
      });
    }
    for (const p of org.proposals[s.id] ?? []) {
      const n = p.items.length;
      out.push({
        id: `p:${s.id}:${p.batchId}`,
        kind: 'org',
        title: p.workerName,
        place,
        state: 'needsYou',
        line: `proposes ${n} thing${n === 1 ? '' : 's'} to do`,
        since: p.at,
        org: { serverId: s.id, workerId: p.workerId },
      });
    }
    for (const d of org.desktop[s.id] ?? []) {
      out.push({
        id: `d:${s.id}:${d.id}`,
        kind: 'org',
        title: d.workerName,
        place,
        state: 'needsYou',
        line: `for your desktop: ${withoutName(d.task, d.workerName)}`,
        since: d.at,
        org: { serverId: s.id, workerId: d.workerId },
      });
    }
  }
  return out;
}

/// Whether the very step an approval was shown for is still the one waiting.
/// A run can stop at one approval after another, so its id is not enough.
export function isOrgStepWaiting(
  waiting: readonly Pick<OrgWaiting, 'runId' | 'kind' | 'stepId' | 'since'>[],
  step: { runId: string; stepId: string; since: number },
): boolean {
  return waiting.some(
    (w) => w.kind === 'approval' && w.runId === step.runId && w.stepId === step.stepId && w.since === step.since,
  );
}

/// Drop a leading "Name:" or "Name -" the row already shows.
export function withoutName(text: string, name: string): string {
  const t = text.trim();
  const n = name.trim();
  if (!n || t.length <= n.length || t.slice(0, n.length).toLowerCase() !== n.toLowerCase()) return t;
  const rest = t.slice(n.length).replace(/^\s*[:\-–—]\s*/, '');
  return rest.length < t.length - n.length ? rest : t;
}

export function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/// What finished turns cost since `since`, across every runner — chats and
/// flow steps alike. Each turn's result carries its own cost. Events are in
/// order, so each runner is read from the end only as far back as `since`.
export function spentSince(runners: StatusFeedInput['runners'], since: number): number {
  let total = 0;
  for (const r of Object.values(runners)) {
    for (let i = r.events.length - 1; i >= 0; i--) {
      const e = r.events[i];
      if (e.timestamp < since) break;
      if (e.kind.type === 'result' && Number.isFinite(e.kind.info.totalCostUSD)) total += e.kind.info.totalCostUSD;
    }
  }
  return total;
}

function stepLine(run: FlowRun): string | null {
  const step = runStepPosition(run);
  return step ? `Step ${step.position}/${step.total} · ${step.step}` : null;
}

/// A flow run's row, or null when it has nothing to say. A worker's runs
/// show only when they need you: a shift can start a dozen at once, and
/// listing every one as working would bury your own chats.
export function runSession(run: FlowRun, input: StatusFeedInput): StatusSession | null {
  const own = !run.workerId;
  const base = { id: run.id, kind: 'run' as const, title: flowRunTitle(run), place: run.flowSnapshot.name || 'Flow' };
  const state = run.state;
  const pos = runStepPosition(run);
  const steps = pos ? { steps: { position: pos.position, total: pos.total } } : {};
  // A run that is not running can still have a turn going: you talking to
  // one of its participants after it finished or paused. That's your own
  // conversation, worker run or not, so it shows as working (or as needing
  // you, when that turn asks for something) instead of "Finished".
  if (state.kind !== 'running') {
    const talk = liveParticipant(run, input.runners);
    if (talk) {
      const pending = pendingRequest(talk.runner.events);
      return {
        ...base,
        state: pending ? 'needsYou' : 'working',
        line: `${talk.name} · ${pending?.line ?? (talk.runner.activityLabel?.trim() || 'Working')}`,
        since: talk.runner.runningSince ?? null,
      };
    }
  }
  if (state.kind === 'paused') {
    if (!runNeedsYou(run, input.now, input.touchedAt)) return null;
    const line = [stepLine(run), pauseReasonLabel(run) ?? 'Paused'].filter(Boolean).join(' · ');
    return { ...base, ...steps, state: 'needsYou', line, since: flowRunActivityAt(run) };
  }
  if (!own) return null;
  if (state.kind === 'running') {
    return { ...base, ...steps, state: 'working', line: stepLine(run) ?? 'Running', since: run.createdAt ?? null };
  }
  if (state.kind === 'done') {
    const endedAt = flowRunActivityAt(run);
    const opened = (input.runOpenedAt?.[run.id] ?? 0) >= endedAt;
    if (opened || input.now - endedAt > RUN_ENDED_VISIBLE_MS) return null;
    return state.success
      ? { ...base, state: 'done', line: 'Finished', since: endedAt }
      : { ...base, state: 'failed', line: 'Failed', since: endedAt };
  }
  return null;
}

/// The first of a run's participants with a turn running, and its name.
function liveParticipant(
  run: FlowRun,
  runners: StatusFeedInput['runners'],
): { name: string; runner: RunnerSlice } | null {
  for (const [participantId, convId] of Object.entries(run.conversationIds ?? {})) {
    const runner = runners[convId];
    if (!runner?.isRunning) continue;
    const p = run.flowSnapshot.participants?.find((x) => x.id === participantId);
    return { name: p?.name?.trim() || participantId, runner };
  }
  return null;
}

/// Is this request still waiting? Checked again at the moment of answering:
/// the pill's copy can be a few hundred ms old, and a request answered in the
/// chat meanwhile must not be answered twice.
export function isStillPending(events: readonly StreamEvent[], approval: StatusApproval): boolean {
  return events.some((e) => {
    const k = e.kind;
    if (approval.kind === 'permission') {
      return (
        k.type === 'permissionRequest' &&
        k.info.requestId === approval.requestId &&
        !k.info.decided &&
        !k.info.decidedBy &&
        k.info.toolName !== 'ExitPlanMode'
      );
    }
    return k.type === 'codexApproval' && k.info.callId === approval.callId && !k.info.decided;
  });
}
