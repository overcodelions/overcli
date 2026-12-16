import { describe, expect, it } from 'vitest';
import {
  PILL_DOT,
  PILL_OPEN_WIDTH,
  PILL_STRIP,
  SNAP_MARGIN,
  answerFor,
  clampRect,
  defaultPillOn,
  displaySetKey,
  emptyStatusSummary,
  isMuted,
  menuBarTitle,
  openAction,
  orgDecision,
  pillHomeRect,
  pillSizedRect,
  requestKey,
  sanitizeStatusPrefs,
  savedPillHome,
  snapHome,
  statusHeadline,
  stripSession,
  topApproval,
  topState,
  usageLine,
  type StatusSession,
  type StatusSummary,
} from './statusSurface';

const area = { x: 0, y: 25, width: 1440, height: 875 };
const second = { x: 1440, y: 0, width: 1920, height: 1080 };
const displays = [
  { id: 1, workArea: area },
  { id: 2, workArea: second },
];

function counts(c: Partial<Record<'needsYou' | 'working' | 'failed' | 'done', number>>) {
  const s = emptyStatusSummary();
  Object.assign(s.counts, c);
  return s;
}

function session(over: Partial<StatusSession>): StatusSession {
  return { id: 'c', kind: 'chat', title: 'T', place: 'acme-web', state: 'working', line: 'Working', since: 0, ...over };
}

function summary(sessions: StatusSession[], extra: Partial<StatusSummary> = {}): StatusSummary {
  const s = emptyStatusSummary();
  s.sessions = sessions;
  for (const x of sessions) s.counts[x.state] += 1;
  return { ...s, ...extra };
}

describe('labels', () => {
  it('leads with what needs you, then what is working', () => {
    expect(statusHeadline(counts({ needsYou: 1, working: 2 }))).toBe('1 needs you · 2 working');
    expect(statusHeadline(counts({ needsYou: 2 }))).toBe('2 need you');
    expect(statusHeadline(counts({ working: 3, done: 1 }))).toBe('3 working');
    expect(statusHeadline(counts({ failed: 1, done: 2 }))).toBe('1 failed');
    expect(statusHeadline(counts({ done: 2 }))).toBe('2 finished');
    expect(statusHeadline(emptyStatusSummary())).toBe('All quiet');
    expect(statusHeadline(null)).toBe('overcli is closed');
  });

  it('counts only what needs you in the menu bar', () => {
    expect(menuBarTitle(counts({ needsYou: 2, working: 5 }))).toBe(' 2');
    expect(menuBarTitle(counts({ working: 5 }))).toBe('');
    expect(menuBarTitle(null)).toBe('');
  });

  it('picks the most pressing state', () => {
    expect(topState(counts({ done: 1, failed: 1 }))).toBe('failed');
    expect(topState(counts({ working: 1, needsYou: 1 }))).toBe('needsYou');
    expect(topState(emptyStatusSummary())).toBeNull();
    expect(topState(null)).toBeNull();
  });

  it('writes the usage line only from what it has', () => {
    expect(usageLine(summary([], { spentTodayUSD: 4.123, limit: { label: '5h limit', usedPercent: 61.6 } }))).toBe(
      'Today $4.12 · 5h limit 62%',
    );
    expect(usageLine(summary([], { spentTodayUSD: 0 }))).toBe('');
    expect(usageLine(summary([], { limit: { label: '5h limit', usedPercent: 3 } }))).toBe('5h limit 3%');
    expect(usageLine(null)).toBe('');
  });
});

describe('what the strip leads with', () => {
  it('leads with what needs you', () => {
    const s = summary([session({ id: 'w', state: 'working' }), session({ id: 'n', state: 'needsYou' })]);
    expect(stripSession(s)?.id).toBe('n');
  });

  it('else the longest-running work', () => {
    const s = summary([
      session({ id: 'new', since: 900 }),
      session({ id: 'old', since: 100 }),
      session({ id: 'd', state: 'done' }),
    ]);
    expect(stripSession(s)?.id).toBe('old');
  });

  it('else a failure before a finish, and nothing when idle', () => {
    expect(stripSession(summary([session({ id: 'd', state: 'done' }), session({ id: 'f', state: 'failed' })]))?.id).toBe('f');
    expect(stripSession(summary([]))).toBeNull();
    expect(stripSession(null)).toBeNull();
  });
});

describe('answering', () => {
  const ask = session({
    id: 'a',
    state: 'needsYou',
    approval: { kind: 'permission', requestId: 'r1', what: 'npm test' },
  });

  it('answers only the request that can be answered in place', () => {
    const plan = session({ id: 'p', state: 'needsYou', line: 'Plan ready for review' });
    const org = session({ id: 'o', kind: 'org', state: 'needsYou', line: 'needs approval: push' });
    // Something else leads the strip: the keys answer nothing.
    expect(topApproval(summary([org, plan, ask]))).toBeNull();
    expect(topApproval(summary([ask, org, plan]))?.id).toBe('a');
    expect(answerFor(org, true)).toBeNull();
    expect(orgDecision(org, true)).toBeNull();
    const step = session({
      id: 'q', kind: 'org', state: 'needsYou', line: 'needs approval: push', orgApproval: { stepId: 'push', since: 5 },
      org: { serverId: 's', workerId: 'w', runId: 'r' },
    });
    expect(orgDecision(step, false)).toEqual({ type: 'orgDecide', serverId: 's', runId: 'r', stepId: 'push', since: 5, approve: false });
    // The keys answer chats only, never a step on a shared server.
    expect(topApproval(summary([step]))).toBeNull();
    expect(topApproval(summary([plan]))).toBeNull();
    expect(answerFor(ask, true)).toEqual({
      type: 'answer',
      conversationId: 'a',
      approval: { kind: 'permission', requestId: 'r1' },
      allow: true,
    });
    expect(answerFor(plan, true)).toBeNull();
  });

  it('tells a new request from one already shown', () => {
    const again = { ...ask, approval: { kind: 'permission' as const, requestId: 'r2', what: 'npm test' } };
    expect(requestKey(ask)).not.toBe(requestKey(again));
    expect(requestKey(ask)).toBe(requestKey({ ...ask, since: 99 }));
  });

  it('opens a chat or a run', () => {
    expect(openAction({ id: 'c', kind: 'chat' })).toEqual({ type: 'open', conversationId: 'c' });
    expect(openAction({ id: 'r', kind: 'run' })).toEqual({ type: 'openRun', runId: 'r' });
    expect(openAction({ id: 'k', kind: 'org', org: { serverId: 's', workerId: 'w', runId: 'r1' } })).toEqual({
      type: 'openOrg',
      serverId: 's',
      workerId: 'w',
      runId: 'r1',
    });
  });
});

describe('prefs', () => {
  it('defaults to the menu bar and peeks on, pill and chime off', () => {
    expect(sanitizeStatusPrefs(null)).toEqual({ menuBar: true, pill: false, peek: true, chime: false });
  });

  it('keeps valid fields and drops malformed ones', () => {
    expect(
      sanitizeStatusPrefs({
        menuBar: false,
        pill: true,
        peek: false,
        chime: true,
        mutedUntil: 5,
        pillHomes: { '1,2': { displayId: 2, x: 10, y: 20 }, bad: { displayId: 1, x: 0, y: 0 }, '3': { x: 1 } },
      }),
    ).toEqual({
      menuBar: false,
      pill: true,
      pillChosen: true,
      peek: false,
      chime: true,
      mutedUntil: 5,
      pillHomes: { '1,2': { displayId: 2, x: 10, y: 20 } },
    });
    expect(sanitizeStatusPrefs({ pill: 'yes', pillHome: { displayId: 'x', x: 1, y: 2 } })).toEqual({
      menuBar: true,
      pill: false,
      peek: true,
      chime: false,
    });
  });

  it('keeps a place per set of screens, falling back to the old single place', () => {
    expect(displaySetKey([2, 1])).toBe(displaySetKey([1, 2]));
    const prefs = sanitizeStatusPrefs({
      pillHome: { displayId: 1, x: 5, y: 5 },
      pillHomes: { '1,2': { displayId: 2, x: 9, y: 9 } },
    });
    expect(savedPillHome(prefs, '1,2')).toEqual({ displayId: 2, x: 9, y: 9 });
    expect(savedPillHome(prefs, '1')).toEqual({ displayId: 1, x: 5, y: 5 });
  });

  it('mutes until a time', () => {
    expect(isMuted({ mutedUntil: 100 }, 50)).toBe(true);
    expect(isMuted({ mutedUntil: 100 }, 150)).toBe(false);
    expect(isMuted({}, 0)).toBe(false);
  });

  it('shows the pill by itself only with a second screen', () => {
    expect(defaultPillOn(1)).toBe(false);
    expect(defaultPillOn(2)).toBe(true);
  });
});

describe('pill geometry', () => {
  it('clamps a rect inside an area', () => {
    expect(clampRect({ x: -50, y: 2000, width: 100, height: 50 }, area)).toEqual({ x: 0, y: 850, width: 100, height: 50 });
  });

  it('goes back where it was left on a display that is still there', () => {
    const { rect, displayId } = pillHomeRect({ displayId: 2, x: 2000, y: 40 }, displays, 1);
    expect(displayId).toBe(2);
    expect(rect).toEqual({ x: 2000, y: 40, ...PILL_STRIP });
  });

  it('starts top-right on a screen the overcli window is not on', () => {
    const { rect, displayId } = pillHomeRect(undefined, displays, 1, 1);
    expect(displayId).toBe(2);
    expect(rect).toEqual({ x: 1440 + 1920 - PILL_STRIP.width - SNAP_MARGIN, y: SNAP_MARGIN, ...PILL_STRIP });
    expect(pillHomeRect(undefined, displays, 1, 2).displayId).toBe(1);
    expect(pillHomeRect(undefined, [displays[0]], 1, 1).displayId).toBe(1);
    expect(pillHomeRect({ displayId: 9, x: 0, y: 0 }, displays, 1, 1).displayId).toBe(2);
  });

  it('snaps to the nearest corner or edge middle', () => {
    expect(snapHome({ x: 30, y: 60, ...PILL_STRIP }, area)).toEqual({ x: SNAP_MARGIN, y: 25 + SNAP_MARGIN, ...PILL_STRIP });
    const mid = snapHome({ x: 600, y: 860, ...PILL_STRIP }, area);
    expect(mid).toEqual({
      x: (1440 - PILL_STRIP.width) / 2,
      y: 900 - PILL_STRIP.height - SNAP_MARGIN,
      ...PILL_STRIP,
    });
  });

  it('hangs from its nearest corner as it grows and shrinks', () => {
    const topRight = { x: 1440 - PILL_STRIP.width - SNAP_MARGIN, y: 25 + SNAP_MARGIN, ...PILL_STRIP };
    const open = pillSizedRect(topRight, { width: PILL_OPEN_WIDTH, height: 300 }, area);
    expect(open.x + open.width).toBe(topRight.x + topRight.width);
    expect(open.y).toBe(topRight.y);
    const dot = pillSizedRect(topRight, PILL_DOT, area);
    expect(dot.x + dot.width).toBe(topRight.x + topRight.width);

    const bottomLeft = { x: SNAP_MARGIN, y: 900 - PILL_STRIP.height - SNAP_MARGIN, ...PILL_STRIP };
    const up = pillSizedRect(bottomLeft, { width: PILL_OPEN_WIDTH, height: 300 }, area);
    expect(up.x).toBe(SNAP_MARGIN);
    expect(up.y + up.height).toBe(bottomLeft.y + bottomLeft.height);
  });

  it('grows and shrinks around its middle when centred on an edge', () => {
    const topMid = snapHome({ x: 540, y: 30, ...PILL_STRIP }, area);
    const dot = pillSizedRect(topMid, PILL_DOT, area);
    expect(dot.x + dot.width / 2).toBe(topMid.x + topMid.width / 2);
    const open = pillSizedRect(topMid, { width: PILL_OPEN_WIDTH, height: 300 }, area);
    expect(open.x + open.width / 2).toBe(topMid.x + topMid.width / 2);
    expect(snapHome(dot, area)).toEqual(topMid);
  });

  it('snaps halfway between the middle and a corner, and stays put there as it changes size', () => {
    const wide = { x: 0, y: 25, width: 2560, height: 1385 };
    const dropped = { x: 1970, y: 1340, ...PILL_DOT };
    const home = snapHome(dropped, wide);
    expect(home.x + home.width / 2).toBe(1920);
    expect(home.y + home.height).toBe(1410);
    for (const size of [PILL_DOT, PILL_STRIP, { width: PILL_OPEN_WIDTH, height: 300 }]) {
      const r = pillSizedRect(home, size, wide);
      expect(r.x + r.width / 2).toBe(1920);
      expect(r.y + r.height).toBe(1410);
    }
  });

  it('snaps a dot to the spot the dot is nearest, not its strip', () => {
    const wide = { x: 0, y: 25, width: 2560, height: 1385 };
    const home = snapHome({ x: 2250, y: 1340, ...PILL_DOT }, wide);
    expect(home.x + home.width).toBe(2560);
  });

  it('keeps to corners and the middle on a narrow screen', () => {
    const narrow = { x: 0, y: 0, width: 800, height: 1200 };
    const home = snapHome({ x: 0, y: 0, ...PILL_DOT }, narrow);
    expect(home.x).toBe(SNAP_MARGIN);
    expect(pillSizedRect(home, PILL_DOT, narrow).x).toBe(SNAP_MARGIN);
  });

  it('round-trips any size back to its home', () => {
    const right = 1440 - PILL_STRIP.width - SNAP_MARGIN;
    const bottom = 900 - PILL_STRIP.height - SNAP_MARGIN;
    const middle = (1440 - PILL_STRIP.width) / 2;
    for (const home of [
      { x: middle, y: 25 + SNAP_MARGIN, ...PILL_STRIP },
      { x: middle, y: bottom, ...PILL_STRIP },
      { x: 360 - PILL_STRIP.width / 2, y: bottom, ...PILL_STRIP },
      { x: 1080 - PILL_STRIP.width / 2, y: 25 + SNAP_MARGIN, ...PILL_STRIP },
      { x: SNAP_MARGIN, y: 25 + SNAP_MARGIN, ...PILL_STRIP },
      { x: right, y: 25 + SNAP_MARGIN, ...PILL_STRIP },
      { x: SNAP_MARGIN, y: bottom, ...PILL_STRIP },
      { x: right, y: bottom, ...PILL_STRIP },
    ]) {
      for (const size of [PILL_DOT, PILL_STRIP, { width: PILL_OPEN_WIDTH, height: 300 }]) {
        expect(snapHome(pillSizedRect(home, size, area), area)).toEqual(home);
      }
    }
  });
});
