// What overcli shows outside its own window: a menu-bar item and a small
// floating status pill you can park on any screen.
//
// The main window's renderer owns conversation state, so it builds a
// `StatusSummary` and publishes it to main; main draws the tray and the pill
// from it. Anything the pill or tray asks for (open a chat, allow or deny a
// request) goes back to the main window as a `StatusAction` and is carried
// out there by the same code the chat's own cards use.
//
// Pure on purpose: labels, what the pill leads with, and its geometry are
// decided here and tested.

export type StatusSessionState = 'needsYou' | 'working' | 'failed' | 'done';

/// Most pressing first. The pill's dots, the tray icon and the list order all
/// follow this.
export const STATUS_STATE_ORDER: readonly StatusSessionState[] = ['needsYou', 'working', 'failed', 'done'];

/// A request the pill can answer in place. Anything that needs reading first
/// (a plan, a question, a flow's gate) is not one of these: it only opens.
export type StatusApproval =
  | { kind: 'permission'; requestId: string }
  | { kind: 'codex'; callId: string; codexKind: 'exec' | 'patch' };

export interface StatusSession {
  /// A chat's conversation id, a flow run's id, or an org item's key.
  id: string;
  /// A chat, a flow run (one row per run, never one per step), or something
  /// on an overgo org server waiting on you. Org items only ever open: they
  /// touch shared repos and other people's work, so they are read first.
  kind: 'chat' | 'run' | 'org';
  title: string;
  /// The project or workspace it lives in, or the flow's name.
  place: string;
  state: StatusSessionState;
  /// One line: what it is doing, or what it is waiting on.
  line: string;
  /// When it entered this state (ms), if known.
  since: number | null;
  approval?: StatusApproval & { what: string };
  /// A flow run's place in its steps (1-based), for the step bar.
  steps?: { position: number; total: number };
  /// Where an org item opens in the overgo tab.
  org?: { serverId: string; workerId: string; runId?: string };
  /// More on what is asked, for the alert: an approval's reason and reach.
  detail?: string;
  /// An org step waiting for approval: the pill offers Approve / Refuse for
  /// this one step, named by its id and when it began waiting, so the answer
  /// can't land on a later step. The server still decides whether you may.
  orgApproval?: { stepId: string; since: number };
}

export interface StatusSummary {
  sessions: StatusSession[];
  counts: Record<StatusSessionState, number>;
  /// Cost of turns finished since local midnight, as far as this session of
  /// overcli has seen them.
  spentTodayUSD?: number;
  /// The rolling usage window, when the CLI has reported one recently. Added
  /// by main, which reads it.
  limit?: { label: string; usedPercent: number };
}

export type StatusAction =
  | { type: 'open'; conversationId: string }
  | { type: 'openRun'; runId: string }
  | { type: 'openOrg'; serverId: string; workerId: string; runId?: string }
  /// Approve or refuse one org step: the one that was shown, no other.
  | { type: 'orgDecide'; serverId: string; runId: string; stepId: string; since: number; approve: boolean }
  | { type: 'answer'; conversationId: string; approval: StatusApproval; allow: boolean }
  | { type: 'showApp' };

export interface PillHome {
  /// The display the pill was left on. Gone displays fall back to another.
  displayId: number;
  x: number;
  y: number;
}

export interface StatusSurfacePrefs {
  menuBar: boolean;
  pill: boolean;
  /// True once you have turned the pill on or off yourself. Until then it
  /// follows `defaultPillOn`.
  pillChosen?: boolean;
  /// Where the pill was left, per set of attached screens (`displaySetKey`):
  /// the desk and the laptop on its own each keep their own place.
  pillHomes?: Record<string, PillHome>;
  /// Before per-setup places: one place for every setup. Still read.
  pillHome?: PillHome;
  /// Open the pill for a moment when something new needs you.
  peek: boolean;
  /// A soft chime with that.
  chime: boolean;
  /// No peeks or chimes until then (epoch ms).
  mutedUntil?: number;
}

export type StatusPrefsPatch = {
  menuBar?: boolean;
  pill?: boolean;
  peek?: boolean;
  chime?: boolean;
  /// Null unmutes.
  mutedUntil?: number | null;
};

export const DEFAULT_STATUS_PREFS: StatusSurfacePrefs = { menuBar: true, pill: false, peek: true, chime: false };

/// How long a peek stays open when nobody touches it.
export const PEEK_MS = 8000;
/// "Mute for an hour".
export const MUTE_MS = 60 * 60 * 1000;

/// The pill is for seeing overcli on another screen, so with a second screen
/// attached it shows by itself — tucked away in a menu, it was easy to miss.
/// With one screen it waits to be asked.
export function defaultPillOn(displayCount: number): boolean {
  return displayCount > 1;
}

export function emptyStatusSummary(): StatusSummary {
  return { sessions: [], counts: { needsYou: 0, working: 0, failed: 0, done: 0 } };
}

function readHome(h: unknown): PillHome | undefined {
  if (!h || typeof h !== 'object') return undefined;
  const r = h as Record<string, unknown>;
  if (!Number.isFinite(r.displayId) || !Number.isFinite(r.x) || !Number.isFinite(r.y)) return undefined;
  return { displayId: r.displayId as number, x: r.x as number, y: r.y as number };
}

/// Read prefs from disk without trusting their shape.
export function sanitizeStatusPrefs(raw: unknown): StatusSurfacePrefs {
  const out: StatusSurfacePrefs = { ...DEFAULT_STATUS_PREFS };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.menuBar === 'boolean') out.menuBar = r.menuBar;
  if (typeof r.pill === 'boolean') {
    out.pill = r.pill;
    out.pillChosen = true;
  }
  if (typeof r.peek === 'boolean') out.peek = r.peek;
  if (typeof r.chime === 'boolean') out.chime = r.chime;
  if (Number.isFinite(r.mutedUntil)) out.mutedUntil = r.mutedUntil as number;
  const home = readHome(r.pillHome);
  if (home) out.pillHome = home;
  if (r.pillHomes && typeof r.pillHomes === 'object') {
    const homes: Record<string, PillHome> = {};
    for (const [k, v] of Object.entries(r.pillHomes as Record<string, unknown>)) {
      const h = readHome(v);
      if (h && /^[\d,-]{1,200}$/.test(k)) homes[k] = h;
    }
    if (Object.keys(homes).length) out.pillHomes = homes;
  }
  return out;
}

export function isMuted(prefs: Pick<StatusSurfacePrefs, 'mutedUntil'>, now: number): boolean {
  return (prefs.mutedUntil ?? 0) > now;
}

/// Names a set of attached screens, whatever order they are listed in.
export function displaySetKey(ids: readonly number[]): string {
  return [...ids].sort((a, b) => a - b).join(',');
}

/// Where the pill was left with this set of screens attached.
export function savedPillHome(prefs: StatusSurfacePrefs, setKey: string): PillHome | undefined {
  return prefs.pillHomes?.[setKey] ?? prefs.pillHome;
}

/// The state that colours the whole surface, or null when nothing is going on.
export function topState(summary: StatusSummary | null): StatusSessionState | null {
  if (!summary) return null;
  return STATUS_STATE_ORDER.find((s) => summary.counts[s] > 0) ?? null;
}

/// The request the keyboard answers: the one the strip shows, and only when it can be answered in place. Null when something else leads the strip.
export function topApproval(summary: StatusSummary | null): (StatusSession & { approval: NonNullable<StatusSession['approval']> }) | null {
  const s = stripSession(summary);
  if (!s || s.state !== 'needsYou' || !s.approval || s.kind !== 'chat') return null;
  return s as StatusSession & { approval: NonNullable<StatusSession['approval']> };
}

/// What the collapsed strip leads with: what needs you; else the thing that
/// has been working longest; else a failure; else what finished.
export function stripSession(summary: StatusSummary | null): StatusSession | null {
  const sessions = summary?.sessions ?? [];
  const needs = sessions.find((s) => s.state === 'needsYou');
  if (needs) return needs;
  const working = sessions.filter((s) => s.state === 'working');
  if (working.length) {
    return working.reduce((a, b) => ((b.since ?? Infinity) < (a.since ?? Infinity) ? b : a));
  }
  return sessions.find((s) => s.state === 'failed') ?? sessions.find((s) => s.state === 'done') ?? null;
}

/// Names one waiting request, so the pill can tell a new one from one it has
/// already shown.
export function requestKey(s: StatusSession): string {
  const a = s.approval;
  const which = a ? (a.kind === 'permission' ? a.requestId : a.callId) : s.line;
  return `${s.kind}:${s.id}:${which}`;
}

export function answerFor(s: StatusSession, allow: boolean): StatusAction | null {
  if (!s.approval || s.kind !== 'chat') return null;
  const approval: StatusApproval =
    s.approval.kind === 'permission'
      ? { kind: 'permission', requestId: s.approval.requestId }
      : { kind: 'codex', callId: s.approval.callId, codexKind: s.approval.codexKind };
  return { type: 'answer', conversationId: s.id, approval, allow };
}

/// Approve or refuse an org step from the pill or the menu, when it is one.
/// Never bound to a key: a step on a shared server is decided looking at it.
export function orgDecision(s: StatusSession, approve: boolean): StatusAction | null {
  if (s.kind !== 'org' || !s.orgApproval || !s.org?.runId) return null;
  return { type: 'orgDecide', serverId: s.org.serverId, runId: s.org.runId, ...s.orgApproval, approve };
}

/// What a row opens.
export function openAction(session: Pick<StatusSession, 'id' | 'kind' | 'org'>): StatusAction {
  if (session.kind === 'org' && session.org) return { type: 'openOrg', ...session.org };
  if (session.kind === 'run') return { type: 'openRun', runId: session.id };
  return { type: 'open', conversationId: session.id };
}

/// The pill's one-line headline (tooltips, the tray).
export function statusHeadline(summary: StatusSummary | null): string {
  if (!summary) return 'overcli is closed';
  const c = summary.counts;
  if (c.needsYou > 0) {
    const rest = c.working > 0 ? ` · ${c.working} working` : '';
    return `${c.needsYou} ${c.needsYou === 1 ? 'needs' : 'need'} you${rest}`;
  }
  if (c.working > 0) return `${c.working} working`;
  if (c.failed > 0) return `${c.failed} failed`;
  if (c.done > 0) return `${c.done} finished`;
  return 'All quiet';
}

/// Text beside the menu-bar icon: how many things are waiting on you, and
/// nothing else. A working count changes all the time and is noise up there —
/// the icon's badge says "busy", and the pill has the breakdown.
export function menuBarTitle(summary: StatusSummary | null): string {
  const n = summary?.counts.needsYou ?? 0;
  return n > 0 ? ` ${n}` : '';
}

/// The footer's money-and-limits line, or '' when there is nothing to say.
export function usageLine(summary: StatusSummary | null): string {
  if (!summary) return '';
  const parts: string[] = [];
  if (summary.spentTodayUSD !== undefined && summary.spentTodayUSD > 0) {
    parts.push(`Today $${summary.spentTodayUSD.toFixed(2)}`);
  }
  if (summary.limit) parts.push(`${summary.limit.label} ${Math.round(summary.limit.usedPercent)}%`);
  return parts.join(' · ');
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayArea {
  id: number;
  workArea: Rect;
}

/// The pill's window is its card plus a transparent margin on every side, so
/// the card's shadow and glow have room to show. The margin passes clicks
/// through to whatever is behind it (see the pill's mouse handling).
export const PILL_SHADOW_MARGIN = 14;
/// The visible card's sizes.
export const CARD_STRIP = { width: 340, height: 40 } as const;
export const CARD_DOT = { width: 40, height: 40 } as const;
export const CARD_OPEN_WIDTH = 360;
export const CARD_MAX_HEIGHT = 480;

const FRAME = 2 * PILL_SHADOW_MARGIN;
/// The window around the collapsed strip. A pill's "home" is always this
/// size; every other size (the idle dot, the open list) is laid out from it.
export const PILL_STRIP = { width: CARD_STRIP.width + FRAME, height: CARD_STRIP.height + FRAME } as const;
/// The window around the idle dot.
export const PILL_DOT = { width: CARD_DOT.width + FRAME, height: CARD_DOT.height + FRAME } as const;
export const PILL_OPEN_WIDTH = CARD_OPEN_WIDTH + FRAME;
export const PILL_MAX_HEIGHT = CARD_MAX_HEIGHT + FRAME;
/// Gap between a snapped window and the screen's edge. The shadow margin
/// already keeps the card itself that far in.
export const SNAP_MARGIN = 0;

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/// Keep a rect wholly inside an area (top-left wins if it can't fit).
export function clampRect(r: Rect, area: Rect): Rect {
  const width = Math.min(r.width, area.width);
  const height = Math.min(r.height, area.height);
  return {
    x: Math.round(clamp(r.x, area.x, area.x + area.width - width)),
    y: Math.round(clamp(r.y, area.y, area.y + area.height - height)),
    width,
    height,
  };
}

export type PillAnchorX = 'left' | 'center' | 'right';

/// A pill this close to a spot along an edge counts as centred on it.
const CENTER_SLACK = 24;

/// The spots along the top and bottom edges a pill sits centred on: the
/// middle, and halfway from there to each corner. A screen too narrow to tell
/// the halfway spots from the corners has only the middle.
function edgeCenters(area: Rect): number[] {
  const at = (f: number) => area.x + area.width * f;
  const roomy = area.width / 4 - PILL_STRIP.width / 2 > 2 * CENTER_SLACK;
  return roomy ? [at(0.25), at(0.5), at(0.75)] : [at(0.5)];
}

/// Where a pill hangs from: the nearest corner, or a spot along an edge. A
/// pill on the right grows leftward, one along an edge grows both ways, one in
/// the bottom half grows upward — so it never opens off the screen, and the
/// spot you put it in stays put as it changes shape.
export function pillAnchors(r: Rect, area: Rect): { x: PillAnchorX; bottom: boolean } {
  const mid = r.x + r.width / 2;
  const centred = edgeCenters(area).some((c) => Math.abs(mid - c) <= CENTER_SLACK);
  return {
    x: centred ? 'center' : mid > area.x + area.width / 2 ? 'right' : 'left',
    bottom: r.y + r.height / 2 > area.y + area.height / 2,
  };
}

function anchoredX(a: PillAnchorX, from: Rect, width: number): number {
  return a === 'right' ? from.x + from.width - width : a === 'center' ? from.x + (from.width - width) / 2 : from.x;
}

/// The places a pill snaps to: each corner, and the spots along the top and
/// bottom edges.
export function snapTargets(area: Rect): Rect[] {
  const { width, height } = PILL_STRIP;
  const xs = [
    area.x + SNAP_MARGIN,
    ...edgeCenters(area).map((c) => c - width / 2),
    area.x + area.width - width - SNAP_MARGIN,
  ];
  const ys = [area.y + SNAP_MARGIN, area.y + area.height - height - SNAP_MARGIN];
  return ys.flatMap((y) => xs.map((x) => ({ x: Math.round(x), y: Math.round(y), width, height })));
}

/// The home nearest where a pill of any size was dropped, judged by where the
/// pill would sit at that size: a dot goes to the spot the dot is closest to,
/// not the one its wider strip would be.
export function snapHome(dropped: Rect, area: Rect): Rect {
  let best = snapTargets(area)[0];
  let bestD = Infinity;
  for (const t of snapTargets(area)) {
    const at = pillSizedRect(t, dropped, area);
    const d = Math.hypot(at.x - dropped.x, at.y - dropped.y);
    if (d < bestD) {
      best = t;
      bestD = d;
    }
  }
  return best;
}

/// Where the pill's home is. Where it was left, if that screen is still
/// attached. Otherwise the top-right corner of a screen the overcli window is
/// NOT on (`avoidId`) — the pill is for the other screen — or of the primary
/// display when there is only one.
export function pillHomeRect(
  home: PillHome | undefined,
  displays: DisplayArea[],
  primaryId: number,
  avoidId?: number,
): { rect: Rect; displayId: number } {
  const { width, height } = PILL_STRIP;
  const saved = home ? displays.find((d) => d.id === home.displayId) : undefined;
  if (saved && home) {
    return { rect: clampRect({ x: home.x, y: home.y, width, height }, saved.workArea), displayId: saved.id };
  }
  const others = avoidId === undefined ? [] : displays.filter((d) => d.id !== avoidId);
  const target =
    others.find((d) => d.id === primaryId) ?? others[0] ?? displays.find((d) => d.id === primaryId) ?? displays[0];
  const wa = target?.workArea ?? { x: 0, y: 0, width: 1440, height: 900 };
  return {
    rect: { x: wa.x + wa.width - width - SNAP_MARGIN, y: wa.y + SNAP_MARGIN, width, height },
    displayId: target?.id ?? primaryId,
  };
}

/// Lay the pill out at `size` from its home, hanging from its nearest corner.
export function pillSizedRect(home: Rect, size: { width: number; height: number }, area: Rect): Rect {
  const a = pillAnchors(home, area);
  const x = anchoredX(a.x, home, size.width);
  const y = a.bottom ? home.y + home.height - size.height : home.y;
  return clampRect({ x, y, width: size.width, height: size.height }, area);
}
