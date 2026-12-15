// What feeds the sidebar's Active section. The rule under test: rows are
// ranked by what the USER last touched — typing in a chat or opening it —
// never by what a backend is doing on its own.

import { describe, expect, it } from 'vitest';

import { collectActiveCandidates } from './Sidebar';
import { collectStreamItems } from './sidebarItems';
import { selectActiveEntries } from '../activeSection';
import type { Conversation, Project, UUID } from '@shared/types';
import type { FlowRun } from '@shared/flows/schema';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

function conv(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    name: id,
    createdAt: NOW - 60 * MIN,
    totalCostUSD: 0,
    turnCount: 1,
    currentModel: 'claude-opus-5',
    permissionMode: 'default',
    ...overrides,
  } as Conversation;
}

function project(name: string, conversations: Conversation[]): Project {
  return { id: name, name, path: `/repo/${name}`, conversations } as Project;
}

function run(id: string, overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    id,
    flowId: 'f',
    flowSnapshot: { id: 'f', name: 'flow', steps: [], participants: [] },
    projectPath: '/repo/a',
    userPrompt: 'do the thing',
    conversationIds: {},
    artifacts: {},
    state: { kind: 'running' },
    createdAt: NOW - 90 * MIN,
    attempts: [],
    ...overrides,
  } as unknown as FlowRun;
}

const NO_SELECTION = {
  openedConversationId: null,
  lastSelectedAt: {} as Record<UUID, number>,
  openedRunId: null,
  lastOpenedAtByRun: {} as Record<string, number>,
};

const order = (projects: Project[], runs: FlowRun[], runners: any, selection: any) =>
  selectActiveEntries(
    collectActiveCandidates(
      projects,
      [],
      Object.fromEntries(runs.map((r) => [r.id, r])) as Record<UUID, FlowRun>,
      runners,
      { ...NO_SELECTION, ...selection },
      NOW,
    ),
    { now: NOW },
  ).map((c) => (c.entry.kind === 'flow' ? c.entry.run.id : c.entry.conv.id));

describe('collectActiveCandidates', () => {
  it('ranks pinned chats and runs, and still leaves archived ones out', () => {
    const picked = collectActiveCandidates(
      [project('a', [conv('chat'), conv('other'), conv('gone', { hidden: true })])],
      [],
      { r1: run('r1') } as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
      {},
      ['run:r1', 'gone', 'chat'],
    );
    expect(
      picked.map((c) => [c.entry.kind === 'flow' ? c.entry.run.id : c.entry.conv.id, c.pinRank]),
    ).toEqual([['chat', 2], ['other', undefined], ['r1', 0]]);
  });

  // A worker run lives at its worker's desk, not in the project's flow list.
  // Active is the exception, and only while the run is actually happening:
  // this section answers "what is going on right now", and a run nobody
  // started that is spending money is exactly that.
  it('shows a worker run while it is running, and drops it when it finishes', () => {
    const userRun = run('user-run', { createdAt: NOW - MIN });
    const working = run('worker-run', {
      workerId: 'worker-1',
      createdAt: NOW - 2 * MIN,
    } as Partial<FlowRun>);
    expect(order([project('a', [])], [userRun, working], {}, {})).toEqual([
      'user-run',
      'worker-run',
    ]);

    const finished = run('worker-run', {
      workerId: 'worker-1',
      createdAt: NOW - 2 * MIN,
      state: { kind: 'done' },
    } as Partial<FlowRun>);
    expect(order([project('a', [])], [userRun, finished], {}, {})).toEqual(['user-run']);
  });

  it('keeps a finished run in Active while it is still answering you', () => {
    // Hijack-chatting a run that has already completed streams turns through
    // its participant conversations. The row has to stay put mid-reply — for
    // a worker's run as much as your own.
    const streaming = { c1: { isRunning: true } };
    const workerRun = run('worker-run', {
      workerId: 'worker-1',
      state: { kind: 'done' },
      conversationIds: { writer: 'c1' },
      createdAt: NOW - 90 * MIN,
    } as unknown as Partial<FlowRun>);
    expect(order([project('a', [])], [workerRun], streaming, {})).toContain('worker-run');

    const userRun = run('user-run', {
      state: { kind: 'done' },
      conversationIds: { writer: 'c1' },
      createdAt: NOW - 90 * MIN,
    } as unknown as Partial<FlowRun>);
    expect(order([project('a', [])], [userRun], streaming, {})).toContain('user-run');
  });

  it('does not let a waking roster evict the worker run you have open', () => {
    const answering = run('answering', {
      workerId: 'w0',
      state: { kind: 'done' },
      conversationIds: { writer: 'c1' },
      createdAt: NOW - 90 * MIN,
    } as unknown as Partial<FlowRun>);
    const woken = [1, 2, 3, 4].map((n) =>
      run(`worker-${n}`, { workerId: `w${n}`, createdAt: NOW - n } as Partial<FlowRun>),
    );
    expect(
      order([project('a', [])], [answering, ...woken], { c1: { isRunning: true } }, {
        openedRunId: 'answering',
      }),
    ).toContain('answering');
  });

  it('keeps a worker run that is waiting on you', () => {
    const paused = run('worker-run', {
      workerId: 'worker-1',
      state: { kind: 'paused' },
    } as Partial<FlowRun>);
    expect(order([project('a', [])], [paused], {}, {})).toContain('worker-run');
  });

  it('does not let finished worker runs change the Active floor', () => {
    const projects = [project('a', [conv('chat', { lastPromptAt: NOW - MIN })])];
    const userRuns = [run('user-run', { createdAt: NOW - 2 * MIN })];
    const done = { kind: 'done' } as FlowRun['state'];
    const workerRuns = [
      run('worker-1', { workerId: 'worker-1', state: done } as Partial<FlowRun>),
      run('worker-2', { workerId: 'worker-2', state: done } as Partial<FlowRun>),
    ];
    expect(order(projects, [...userRuns, ...workerRuns], {}, {})).toEqual(order(projects, userRuns, {}, {}));
  });

  it('caps how many worker runs a waking roster can put in Active', () => {
    // Six workers firing at once must not evict the work you are doing.
    const workerRuns = [1, 2, 3, 4, 5, 6].map((n) =>
      run(`worker-${n}`, {
        workerId: `w${n}`,
        createdAt: NOW - n * MIN,
      } as Partial<FlowRun>),
    );
    const shown = order([project('a', [])], workerRuns, {}, {});
    expect(shown).toEqual(['worker-1', 'worker-2', 'worker-3']); // newest first
  });

  it('cannot evict the chat you are reading, however many workers wake up', () => {
    const chats = [1, 2, 3, 4, 5, 6].map((n) =>
      conv(`chat-${n}`, { lastPromptAt: NOW - n * MIN, lastActiveAt: NOW - n * MIN }),
    );
    const workerRuns = [1, 2, 3, 4, 5].map((n) =>
      run(`worker-${n}`, { workerId: `w${n}`, createdAt: NOW - n } as Partial<FlowRun>),
    );
    const shown = order([project('a', chats)], workerRuns, {}, {
      openedConversationId: 'chat-6' as UUID,
      lastSelectedAt: { 'chat-6': NOW } as Record<UUID, number>,
    });
    expect(shown).toContain('chat-6');
  });

  it('names a worker run after its worker, not its project', () => {
    const candidates = collectActiveCandidates(
      [project('a', [])],
      [],
      { r: run('r', { workerId: 'w1' } as Partial<FlowRun>) } as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
      { w1: { name: 'Chief of Staff' } },
    );
    const entry = candidates.find((c) => c.entry.kind === 'flow')!.entry;
    expect(entry).toMatchObject({ ownerKind: 'worker', ownerName: 'Chief of Staff' });
  });

  it('does not move a row when you open it', () => {
    // The reported bug: clicking a row in the Active section sent it to the
    // top, so the list reshuffled under the pointer. Opening earns the row a
    // slot; it must not change where that slot is.
    const projects = [
      project('a', [
        conv('typed-30m-ago', { lastPromptAt: NOW - 30 * MIN, lastActiveAt: NOW - 30 * MIN }),
        conv('typed-5m-ago', { lastPromptAt: NOW - 5 * MIN, lastActiveAt: NOW - 5 * MIN }),
      ]),
    ];
    const openRun = run('open-run');
    const before = order(projects, [openRun], {}, {});

    const afterClick = order(projects, [openRun], {}, {
      openedRunId: 'open-run',
      lastOpenedAtByRun: { 'open-run': NOW },
    });
    expect(afterClick).toEqual(before);

    const afterChatClick = order(projects, [openRun], {}, {
      openedConversationId: 'typed-30m-ago' as UUID,
      lastSelectedAt: { 'typed-30m-ago': NOW } as Record<UUID, number>,
    });
    expect(afterChatClick).toEqual(before);
  });

  it('keeps the chat you are reading in the section while its agent works', () => {
    const projects = [
      project('a', [
        conv('watching', { lastPromptAt: NOW - 20 * MIN, lastActiveAt: NOW - MIN }),
        conv('typed-later', { lastPromptAt: NOW - 10 * MIN, lastActiveAt: NOW - 10 * MIN }),
      ]),
    ];
    const selection = {
      openedConversationId: 'watching' as UUID,
      lastSelectedAt: { watching: NOW - 30_000 } as Record<UUID, number>,
    };
    // Ordered by the user's own turns, so the later-typed chat still leads.
    expect(order(projects, [], { watching: { isRunning: true } }, selection)).toEqual([
      'typed-later',
      'watching',
    ]);
  });

  it('never drops the open chat, however many backends are busy', () => {
    const busy = Array.from({ length: 12 }, (_, i) =>
      conv(`busy-${i}`, { lastPromptAt: NOW - (i + 1) * MIN, lastActiveAt: NOW }),
    );
    const open = conv('open', { lastPromptAt: NOW - 120 * MIN, lastActiveAt: NOW - 120 * MIN });
    const runners = Object.fromEntries(busy.map((c) => [c.id, { isRunning: true }]));
    const rows = order([project('a', [...busy, open])], [], runners, {
      openedConversationId: 'open' as UUID,
      lastSelectedAt: { open: NOW } as Record<UUID, number>,
    });
    // Kept despite the cap being full of busy chats — but at its own place in
    // the order (last typed in two hours ago), not hoisted to the top.
    expect(rows).toContain('open');
    expect(rows[rows.length - 1]).toBe('open');
  });

  it('keeps a finished run you were just in after you switch to another', () => {
    // Straight from the bug report: XYZ-6644 (done, last activity well
    // outside the liveness window) is open, you switch to another run, and
    // it vanished — five other things were active, so nothing was backfilled.
    const busyChats = Array.from({ length: 5 }, (_, i) =>
      conv(`busy-${i}`, { lastPromptAt: NOW - (40 + i) * MIN, lastActiveAt: NOW - MIN }),
    );
    const done = run('xyz-6644', {
      state: { kind: 'done' },
      createdAt: NOW - 120 * MIN,
      attempts: [{ stepId: 's', startedAt: NOW - 100 * MIN, endedAt: NOW - 90 * MIN }],
    } as Partial<FlowRun>);

    const whileOpen = order([project('a', busyChats)], [done], {}, {
      openedRunId: 'xyz-6644',
      lastOpenedAtByRun: { 'xyz-6644': NOW - 30_000 },
    });
    expect(whileOpen).toContain('xyz-6644');

    // Switched away — no longer open, still not "active". It must stay.
    const afterLeaving = order([project('a', busyChats)], [done], {}, {
      openedRunId: 'other-run',
      lastOpenedAtByRun: { 'xyz-6644': NOW - 30_000 },
    });
    expect(afterLeaving).toEqual(whileOpen);
  });

  it('ignores backend progress: a run advancing steps does not move its row', () => {
    const projects = [
      project('a', [conv('mine', { lastPromptAt: NOW - MIN, lastActiveAt: NOW - MIN })]),
    ];
    const quiet = run('r', { attempts: [] });
    const advanced = run('r', {
      // Ten steps' worth of runtime activity, all of it after the user's turn.
      attempts: Array.from({ length: 10 }, (_, i) => ({
        stepId: `s${i}`,
        startedAt: NOW - 30_000,
        endedAt: NOW,
        conversationId: 'c',
      })),
    });
    expect(order(projects, [quiet], {}, {})[0]).toBe('mine');
    expect(order(projects, [advanced], {}, {})[0]).toBe('mine');
  });
});

// Reported: a handful of flow runs sat permanently in Working on despite not
// having been touched in days. `runIsActive` returned true unconditionally for
// `paused` and `watching` — the states that mean "waiting on you" — so a run
// left mid-flow last week never aged out and crowded out live work.
describe('runs that are waiting on the user', () => {
  const DAY = 24 * 60 * MIN;
  const candidateFor = (r: FlowRun) =>
    collectActiveCandidates([], [], { [r.id]: r } as Record<UUID, FlowRun>, {}, NO_SELECTION, NOW)
      .find((c) => c.entry.kind === 'flow');

  it('keeps a recently paused run — it is a question somebody asked you', () => {
    const r = run('r1', {
      state: { kind: 'paused', nextStepId: 's2' },
      createdAt: NOW - 2 * DAY,
      attempts: [{ stepId: 's1', at: NOW - 2 * DAY }],
    } as never);
    expect(candidateFor(r)?.active).toBe(true);
  });

  it('lets a long-stale paused run fall out of the section', () => {
    const r = run('r2', {
      state: { kind: 'paused', nextStepId: 's2' },
      createdAt: NOW - 30 * DAY,
      attempts: [{ stepId: 's1', at: NOW - 30 * DAY }],
    } as never);
    expect(candidateFor(r)?.active).toBe(false);
  });

  it('ages out a stale watching run too', () => {
    const r = run('r3', {
      state: { kind: 'watching', watch: { escalated: false } },
      createdAt: NOW - 30 * DAY,
      attempts: [{ stepId: 's1', at: NOW - 30 * DAY }],
    } as never);
    expect(candidateFor(r)?.active).toBe(false);
  });

  it('still shows a stale paused run you have open', () => {
    const r = run('r4', {
      state: { kind: 'paused', nextStepId: 's2' },
      createdAt: NOW - 30 * DAY,
      attempts: [{ stepId: 's1', at: NOW - 30 * DAY }],
    } as never);
    const found = collectActiveCandidates(
      [],
      [],
      { [r.id]: r } as Record<UUID, FlowRun>,
      {},
      { ...NO_SELECTION, openedRunId: 'r4' },
      NOW,
    ).find((c) => c.entry.kind === 'flow');
    expect(found?.active).toBe(true);
  });

  it('keeps a stale paused run whose backend is still streaming', () => {
    // Hijack-chatting a paused run streams through its participant
    // conversation; liveness has to win over the age check.
    const r = run('r5', {
      state: { kind: 'paused', nextStepId: 's2' },
      createdAt: NOW - 30 * DAY,
      conversationIds: { p1: 'conv-live' },
      attempts: [{ stepId: 's1', at: NOW - 30 * DAY }],
    } as never);
    const found = collectActiveCandidates(
      [],
      [],
      { [r.id]: r } as Record<UUID, FlowRun>,
      { 'conv-live': { isRunning: true } } as never,
      NO_SELECTION,
      NOW,
    ).find((c) => c.entry.kind === 'flow');
    expect(found?.active).toBe(true);
  });
});

// Reported from the running app: a run driven to step seven and left paused
// showed in Working on AND under "Earlier" at the bottom of the same list.
// Appearing twice is by design — Working on is a shortcut strip over the list
// below it, as the old Active section was. Being filed under "Earlier" was
// not: `flowRunPromptedAt` is max(createdAt, pendingContinue.startedAt), and
// pendingContinue is explicitly not persisted, so a run's timeline position
// was pinned to its creation date however much work had happened since.
describe('where a run sits on the Stream timeline', () => {
  const DAY = 24 * 60 * MIN;

  const streamAtFor = (r: FlowRun) => {
    const entries = collectStreamItems(
      [],
      [],
      { [r.id]: r } as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
    );
    return entries.find((e) => e.item.kind === 'flow')?.at;
  };

  it('files a long-running flow under its latest step, not its creation', () => {
    const r = run('r1', {
      state: { kind: 'paused', nextStepId: 's8' },
      createdAt: NOW - 10 * DAY,
      attempts: [
        { stepId: 's1', startedAt: NOW - 10 * DAY, endedAt: NOW - 10 * DAY },
        { stepId: 's7', startedAt: NOW - 2 * MIN, endedAt: NOW - MIN },
      ],
    } as never);
    expect(streamAtFor(r)).toBe(NOW - MIN);
  });

  it('leaves a run that never advanced at its creation', () => {
    const r = run('r2', { createdAt: NOW - 10 * DAY, attempts: [] } as never);
    expect(streamAtFor(r)).toBe(NOW - 10 * DAY);
  });

  it('does not let the timeline drag a run backwards', () => {
    // A Continue pressed after the last step ended still wins.
    const r = run('r3', {
      createdAt: NOW - 10 * DAY,
      pendingContinue: { priorStepId: 's1', priorOutput: '', startedAt: NOW - MIN },
      attempts: [{ stepId: 's1', startedAt: NOW - 3 * DAY, endedAt: NOW - 3 * DAY }],
    } as never);
    expect(streamAtFor(r)).toBe(NOW - MIN);
  });

  it('keeps the Working-on ordering key free of backend progress', () => {
    // The other half of the split: a flow walking itself through steps must
    // not climb the live list the user is clicking in.
    const r = run('r4', {
      createdAt: NOW - 10 * DAY,
      attempts: [{ stepId: 's7', startedAt: NOW - 2 * MIN, endedAt: NOW - MIN }],
    } as never);
    const candidate = collectActiveCandidates(
      [],
      [],
      { [r.id]: r } as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
    ).find((c) => c.entry.kind === 'flow');
    expect(candidate?.promptedAt).toBe(NOW - 10 * DAY);
  });
});

// Reported from the running app: a run being hijack-chatted showed LAST in
// Working on. Order keys off `promptedAt` — what the user did — and a hijack
// turn is exactly that, but it goes out over the generic conversation path,
// so the run's only user timestamp was its launch.
describe('a run the user is chatting with', () => {
  it('climbs Working on when the user types at it', () => {
    const older = run('r1', { createdAt: NOW - 5 * MIN, lastUserTurnAt: NOW - MIN } as never);
    const newer = run('r2', { createdAt: NOW - 2 * MIN } as never);
    const ordered = selectActiveEntries(
      collectActiveCandidates(
        [],
        [],
        { r1: older, r2: newer } as unknown as Record<UUID, FlowRun>,
        {},
        NO_SELECTION,
        NOW,
      ),
      { now: NOW },
    );
    expect(ordered.map((c) => (c.entry as { run: FlowRun }).run.id)).toEqual(['r1', 'r2']);
  });

  it('still ignores the steps the runtime takes on its own', () => {
    // The other half of the rule: backend progress must not reorder anything.
    const r = run('r1', {
      createdAt: NOW - 5 * MIN,
      attempts: [{ stepId: 's1', startedAt: NOW - MIN, endedAt: NOW }],
    } as never);
    const candidate = collectActiveCandidates(
      [],
      [],
      { r1: r } as unknown as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
    ).find((c) => c.entry.kind === 'flow');
    expect(candidate?.promptedAt).toBe(NOW - 5 * MIN);
  });
});

// Reported from the running app: the same "acme · workspace" header printed
// three times in a row, once per row. Lanes are run-length groups keyed on
// `owner.id`, and a flow run keyed itself on its PATH while the chats in the
// same place were keyed on the project's id — so a run sitting between two
// chats could never share their lane, and split it in two.
describe('which lane a flow run lands in', () => {
  const ownerIds = (projects: Project[], runs: FlowRun[]) =>
    collectStreamItems(
      projects,
      [],
      Object.fromEntries(runs.map((r) => [r.id, r])) as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
    ).map((e) => e.owner.id);

  it('shares an owner with the chats living in the same project', () => {
    const p = project('a', [conv('c1')]);
    const ids = ownerIds([p], [run('r1', { projectPath: '/repo/a' } as never)]);
    expect(new Set(ids)).toEqual(new Set([p.id]));
  });

  it('falls back to the path when the run is somewhere we do not know', () => {
    // Two unknown paths sharing a basename must stay apart: a merged lane
    // would claim work happened somewhere it didn't.
    const ids = ownerIds(
      [],
      [
        run('r1', { projectPath: '/elsewhere/one/api' } as never),
        run('r2', { projectPath: '/elsewhere/two/api' } as never),
      ],
    );
    expect(ids).toEqual(['path:/elsewhere/one/api', 'path:/elsewhere/two/api']);
  });
});

// Reported from the running app: a worker's run showed in the sidebar while
// it was running and was gone the moment it finished, so a night of
// unattended work left no trace anywhere but the Workers tab. Working on is
// still the user's own workbench and drops it — but the stream is a record of
// what happened, and finishing is not un-happening.
describe('a worker run that has finished', () => {
  const streamIds = (
    runs: FlowRun[],
    runners: Record<string, { isRunning: boolean }> = {},
    selection: Partial<typeof NO_SELECTION> = {},
  ) =>
    collectStreamItems(
      [project('a', [])],
      [],
      Object.fromEntries(runs.map((r) => [r.id, r])) as Record<UUID, FlowRun>,
      runners as never,
      { ...NO_SELECTION, ...selection },
      NOW,
      { 'worker-1': { name: 'Chief of Staff' } },
    ).map((e) => (e.item.kind === 'flow' ? e.item.run.id : e.item.conv.id));

  const finished = (id: string, workerId = 'worker-1') =>
    run(id, {
      workerId,
      state: { kind: 'done', summary: '' },
      createdAt: NOW - 30 * MIN,
    } as never);

  it('stays in the stream, under its worker', () => {
    const r = finished('worker-run');
    const entries = collectStreamItems(
      [],
      [],
      { [r.id]: r } as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
      { 'worker-1': { name: 'Chief of Staff' } },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].owner).toMatchObject({ id: 'worker:worker-1', kind: 'worker' });
    expect(entries[0].item).toMatchObject({ ownerName: 'Chief of Staff', isLive: false });
  });

  it('appears exactly once while it is still running', () => {
    // Live worker runs are collected twice over — once for the pin, once on
    // the timeline — and a duplicate key would break React's row identity.
    const r = run('worker-run', { workerId: 'worker-1' } as never);
    expect(streamIds([r])).toEqual(['worker-run']);
  });

  it('is not pinned awake once it stops', () => {
    const live = run('live', { workerId: 'worker-1' } as never);
    const done = finished('done');
    const entries = collectStreamItems(
      [],
      [],
      { live, done } as unknown as Record<UUID, FlowRun>,
      {},
      NO_SELECTION,
      NOW,
      {},
    );
    expect(entries.find((e) => e.key === 'f:live')?.pinned).toBe(true);
    expect(entries.find((e) => e.key === 'f:done')?.pinned).toBe(false);
  });

  it('lists more finished runs than the Working-on cap allows', () => {
    // The cap is about who gets a pinned slot in Working on, not about who is
    // allowed to have happened.
    const runs = [1, 2, 3, 4, 5].map((n) => finished(`worker-${n}`, `w${n}`));
    expect(streamIds(runs)).toHaveLength(5);
  });

  it('still leaves Working on alone', () => {
    expect(order([project('a', [])], [finished('worker-run')], {}, {})).not.toContain(
      'worker-run',
    );
  });

  it('stays out of the stream once archived', () => {
    const archived = run('worker-run', {
      workerId: 'worker-1',
      state: { kind: 'archived' },
    } as never);
    expect(streamIds([archived])).toEqual([]);
  });
});
