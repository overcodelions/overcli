import { describe, expect, it } from 'vitest';
import type { Conversation, Project, StreamEvent, StreamEventKind, Workspace } from '../shared/types';
import type { FlowRun } from '../shared/flows/schema';
import {
  FAILED_VISIBLE_MS,
  MAX_STATUS_SESSIONS,
  RUN_ENDED_VISIBLE_MS,
  isOrgStepWaiting,
  orgSessions,
  withoutName,
  spentSince,
  startOfDay,
  buildStatusSummary,
  describeToolInput,
  isStillPending,
  pendingRequest,
  type StatusFeedInput,
} from './statusSummary';

const NOW = 1_000_000_000;

function conv(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return { id, name: `Chat ${id}`, createdAt: 0, ...overrides } as Conversation;
}

function project(name: string, conversations: Conversation[]): Project {
  return { id: name, name, path: `/${name}`, conversations };
}

let seq = 0;
function ev(kind: StreamEventKind): StreamEvent {
  seq += 1;
  return { id: `e${seq}`, timestamp: seq, raw: '', kind, revision: 0 } as StreamEvent;
}

const user = () => ev({ type: 'localUser', text: 'go' });
const permission = (requestId: string, extra: Record<string, unknown> = {}) =>
  ev({
    type: 'permissionRequest',
    info: { requestId, toolName: 'Bash', description: 'Run it', toolInput: '{"command":"npm test"}', ...extra },
  } as StreamEventKind);
const codex = (callId: string, decided?: 'allow' | 'deny') =>
  ev({ type: 'codexApproval', info: { callId, kind: 'exec', command: 'rm -rf build', decided } });

function runner(over: Partial<StatusFeedInput['runners'][string]> = {}): StatusFeedInput['runners'][string] {
  return {
    events: [],
    isRunning: false,
    runningSince: null,
    activityLabel: undefined,
    errorMessage: undefined,
    completedAt: null,
    ...over,
  };
}

function input(
  runners: StatusFeedInput['runners'],
  opts: { projects?: Project[]; workspaces?: Workspace[]; lastSelectedAt?: Record<string, number>; errorSeenAt?: Record<string, number> } = {},
): StatusFeedInput {
  const ids = Object.keys(runners);
  return {
    projects: opts.projects ?? [project('acme-web', ids.map((id) => conv(id)))],
    workspaces: opts.workspaces ?? [],
    runners,
    lastSelectedAt: opts.lastSelectedAt ?? {},
    errorSeenAt: opts.errorSeenAt ?? {},
    now: NOW,
  };
}

describe('describeToolInput', () => {
  it('leads with the command, file or url', () => {
    expect(describeToolInput('{"command":"npm test"}', 'x')).toBe('npm test');
    expect(describeToolInput('{"file_path":"/a/b.ts","content":"…"}', 'x')).toBe('/a/b.ts');
    expect(describeToolInput('not json', 'x')).toBe('not json');
    expect(describeToolInput('', 'fallback')).toBe('fallback');
    expect(describeToolInput(JSON.stringify({ command: 'a'.repeat(500) }), 'x').length).toBe(160);
  });
});

describe('pendingRequest', () => {
  it('finds an undecided request in the running turn', () => {
    const p = pendingRequest([user(), permission('r1')]);
    expect(p).toEqual({
      kind: 'approval',
      approval: { kind: 'permission', requestId: 'r1' },
      line: 'Wants to use Bash',
      what: 'npm test',
    });
  });

  it('ignores decided, policy-decided and earlier-turn requests', () => {
    expect(pendingRequest([user(), permission('r1', { decided: 'allow' })])).toBeNull();
    expect(pendingRequest([user(), permission('r1', { decidedBy: 'policy' })])).toBeNull();
    expect(pendingRequest([permission('old'), user()])).toBeNull();
  });

  it('offers a plan or a question as open-only', () => {
    expect(pendingRequest([user(), permission('p', { toolName: 'ExitPlanMode' })])).toEqual({
      kind: 'open',
      line: 'Plan ready for review',
    });
    const q = ev({
      type: 'userInputRequest',
      info: { requestId: 'q', turnId: 't', itemId: 'i', questions: [] },
    });
    expect(pendingRequest([user(), q])).toEqual({ kind: 'open', line: 'Has a question for you' });
  });

  it('reads codex approvals', () => {
    expect(pendingRequest([user(), codex('c1')])).toMatchObject({
      kind: 'approval',
      approval: { kind: 'codex', callId: 'c1', codexKind: 'exec' },
      what: 'rm -rf build',
    });
    expect(pendingRequest([user(), codex('c1', 'deny')])).toBeNull();
  });
});

describe('buildStatusSummary', () => {
  it('sorts needs-you, working, failed, done and counts each', () => {
    const s = buildStatusSummary(
      input(
        {
          done: runner({ completedAt: NOW - 1000 }),
          working: runner({ isRunning: true, runningSince: NOW - 5000, activityLabel: 'Reading files' }),
          waiting: runner({ isRunning: true, runningSince: NOW - 9000, events: [user(), permission('r1')] }),
          failed: runner({ errorMessage: 'Rate limited\nretry later' }),
          idle: runner(),
        },
        { errorSeenAt: { failed: NOW - 60_000 } },
      ),
    );
    expect(s.sessions.map((x) => x.id)).toEqual(['waiting', 'working', 'failed', 'done']);
    expect(s.counts).toEqual({ needsYou: 1, working: 1, failed: 1, done: 1 });
    expect(s.sessions[0]).toMatchObject({
      title: 'Chat waiting',
      place: 'acme-web',
      approval: { kind: 'permission', requestId: 'r1', what: 'npm test' },
    });
    expect(s.sessions[1].line).toBe('Reading files');
    expect(s.sessions[2].line).toBe('Rate limited retry later');
  });

  it('does not treat a stopped turn’s leftover request as waiting', () => {
    const s = buildStatusSummary(input({ a: runner({ events: [user(), permission('r1')] }) }));
    expect(s.sessions).toEqual([]);
  });

  it('drops a failure once opened, or once it is old', () => {
    const r = { a: runner({ errorMessage: 'boom' }) };
    const seen = { a: NOW - 1000 };
    expect(buildStatusSummary(input(r, { errorSeenAt: seen })).counts.failed).toBe(1);
    expect(buildStatusSummary(input(r, { errorSeenAt: seen, lastSelectedAt: { a: NOW - 10 } })).counts.failed).toBe(0);
    expect(buildStatusSummary(input(r, { errorSeenAt: { a: NOW - FAILED_VISIBLE_MS - 1 } })).counts.failed).toBe(0);
  });

  it('leaves out hidden, flow and unknown conversations', () => {
    const s = buildStatusSummary(
      input(
        { shown: runner({ isRunning: true }), hidden: runner({ isRunning: true }), stray: runner({ isRunning: true }) },
        { projects: [project('acme-api', [conv('shown'), conv('hidden', { hidden: true })])] },
      ),
    );
    expect(s.sessions.map((x) => x.id)).toEqual(['shown']);
  });

  it('names a workspace conversation by its workspace', () => {
    const ws: Workspace = { id: 'w', name: 'acme-stack', rootPath: '/w', projectIds: [], createdAt: 0, conversations: [conv('c')] };
    const s = buildStatusSummary(input({ c: runner({ isRunning: true }) }, { projects: [], workspaces: [ws] }));
    expect(s.sessions[0].place).toBe('acme-stack');
  });

  it('caps the rows but counts everything', () => {
    const runners: StatusFeedInput['runners'] = {};
    for (let i = 0; i < MAX_STATUS_SESSIONS + 5; i++) runners[`c${i}`] = runner({ isRunning: true, runningSince: i });
    const s = buildStatusSummary(input(runners));
    expect(s.sessions).toHaveLength(MAX_STATUS_SESSIONS);
    expect(s.counts.working).toBe(MAX_STATUS_SESSIONS + 5);
  });
});

describe('isStillPending', () => {
  it('is false once the chat has answered it', () => {
    const events = [user(), permission('r1')];
    expect(isStillPending(events, { kind: 'permission', requestId: 'r1' })).toBe(true);
    expect(isStillPending([user(), permission('r1', { decided: 'deny' })], { kind: 'permission', requestId: 'r1' })).toBe(false);
    expect(isStillPending(events, { kind: 'permission', requestId: 'other' })).toBe(false);
    expect(isStillPending([codex('c1')], { kind: 'codex', callId: 'c1', codexKind: 'exec' })).toBe(true);
    expect(isStillPending([codex('c1', 'allow')], { kind: 'codex', callId: 'c1', codexKind: 'exec' })).toBe(false);
  });

  it('never lets the pill approve a plan', () => {
    expect(
      isStillPending([permission('p', { toolName: 'ExitPlanMode' })], { kind: 'permission', requestId: 'p' }),
    ).toBe(false);
  });
});

describe('flow runs', () => {
  function run(id: string, over: Record<string, unknown> = {}) {
    return {
      id,
      flowId: 'f',
      title: `Run ${id}`,
      createdAt: NOW - 60_000,
      attempts: [],
      conversationIds: {},
      flowSnapshot: { name: 'Release notes', steps: [{ id: 's1', name: 'draft' }, { id: 's2', name: 'review' }] },
      state: { kind: 'running', currentStepId: 's1' },
      ...over,
    } as unknown as FlowRun;
  }
  const withRuns = (runs: Record<string, FlowRun>, extra: Partial<StatusFeedInput> = {}) => ({
    ...input({}),
    runs,
    ...extra,
  });

  it('shows one working row per run you started, never its step conversations', () => {
    const s = buildStatusSummary(withRuns({ r: run('r') }));
    expect(s.sessions).toHaveLength(1);
    expect(s.sessions[0]).toMatchObject({
      id: 'r',
      kind: 'run',
      state: 'working',
      place: 'Release notes',
      steps: { position: 1, total: 2 },
    });
    expect(s.sessions[0].approval).toBeUndefined();
  });

  it('keeps a worker’s running runs off the pill', () => {
    expect(buildStatusSummary(withRuns({ r: run('r', { workerId: 'w1' }) })).sessions).toEqual([]);
  });

  it('shows a paused run that needs you, worker or not, with no answer buttons', () => {
    const paused = { kind: 'paused', nextStepId: 's2', reason: 'externalAction' };
    const s = buildStatusSummary(
      withRuns({ a: run('a', { state: paused }), b: run('b', { state: paused, workerId: 'w1' }) }),
    );
    expect(s.counts.needsYou).toBe(2);
    expect(s.sessions.every((x) => x.kind === 'run' && !x.approval)).toBe(true);
  });

  it('leaves out a run you held yourself', () => {
    const held = { kind: 'paused', nextStepId: 's2', reason: 'held' };
    expect(buildStatusSummary(withRuns({ a: run('a', { state: held }) })).sessions).toEqual([]);
  });

  it('shows a finished or failed run briefly, until you open it', () => {
    const ended = (success: boolean) =>
      run(success ? 'ok' : 'bad', { state: { kind: 'done', success }, attempts: [{ endedAt: NOW - 1000 }] });
    const runs = { ok: ended(true), bad: ended(false) };
    expect(buildStatusSummary(withRuns(runs)).counts).toMatchObject({ done: 1, failed: 1 });
    expect(buildStatusSummary(withRuns(runs, { runOpenedAt: { ok: NOW, bad: NOW } })).sessions).toEqual([]);
    expect(buildStatusSummary(withRuns(runs, { now: NOW + RUN_ENDED_VISIBLE_MS + 5000 })).sessions).toEqual([]);
  });

  it('shows a finished run as working while you talk to one of its participants', () => {
    const done = run('r', {
      state: { kind: 'done', success: true },
      attempts: [{ endedAt: NOW - 1000 }],
      conversationIds: { reviewer: 'c1' },
      flowSnapshot: { name: 'Release notes', steps: [], participants: [{ id: 'reviewer', name: 'Reviewer' }] },
    });
    const live = { c1: runner({ isRunning: true, runningSince: NOW - 500, activityLabel: 'Running tests' }) };
    // Opened, long ago, and a worker's: still shown, because the turn is yours.
    const s = buildStatusSummary({
      ...withRuns({ r: { ...done, workerId: 'w1' } as FlowRun }, { runOpenedAt: { r: NOW } }),
      runners: live,
      now: NOW + RUN_ENDED_VISIBLE_MS + 5000,
    });
    expect(s.sessions).toEqual([
      expect.objectContaining({ id: 'r', kind: 'run', state: 'working', line: 'Reviewer · Running tests' }),
    ]);

    const asking = { c1: runner({ isRunning: true, events: [user(), permission('p1')] }) };
    const q = buildStatusSummary({ ...withRuns({ r: done }), runners: asking });
    expect(q.sessions[0]).toMatchObject({ state: 'needsYou', line: 'Reviewer · Wants to use Bash' });
    expect(q.sessions[0].approval).toBeUndefined();
  });
});

describe('spend today', () => {
  const result = (cost: number, at: number) =>
    ({ id: `r${at}`, timestamp: at, raw: '', revision: 0, kind: { type: 'result', info: { totalCostUSD: cost } } }) as unknown as StreamEvent;

  it('adds up turns finished since midnight, across runners', () => {
    const day = startOfDay(NOW);
    const runners = {
      a: runner({ events: [result(9, day - 1), result(1.25, day + 10), result(0.5, day + 20)] }),
      b: runner({ events: [result(2, day + 5)] }),
    };
    expect(spentSince(runners, day)).toBeCloseTo(3.75);
    expect(buildStatusSummary(input(runners)).spentTodayUSD).toBe(3.75);
  });

  it('says nothing when nothing was spent', () => {
    expect(buildStatusSummary(input({ a: runner() })).spentTodayUSD).toBeUndefined();
  });
});

describe('overgo items', () => {
  const org = {
    servers: [{ id: 's1', me: { org: 'Acme' } }, { id: 's2' }],
    waiting: {
      s1: [
        { runId: 'r1', workerId: 'w1', workerName: 'Ada', kind: 'approval', title: 'Push release branch', stepId: 'st', since: 50 },
        { runId: 'r2', workerId: 'w2', workerName: 'Bo', kind: 'question', title: 'Q', question: 'Which repo?', stepId: 'st', since: 60 },
      ],
    },
    proposals: { s2: [{ batchId: 'b', workerId: 'w3', workerName: 'Cy', at: 70, task: 'shift', items: [{ candidateId: 'c', title: 't' }] }] },
    desktop: { s1: [{ id: 'd1', workerId: 'w1', workerName: 'Ada', task: 'Check the staging page', kind: 'browser', at: 40, status: 'waiting' }] },
  } as unknown as Parameters<typeof orgSessions>[0];

  it('makes one needs-you row per item, titled by the worker, that only opens', () => {
    const rows = orgSessions(org);
    expect(rows.map((r) => r.line)).toEqual([
      'needs approval: Push release branch',
      'asks: Which repo?',
      'for your desktop: Check the staging page',
      'proposes 1 thing to do',
    ]);
    expect(rows.every((r) => r.kind === 'org' && r.state === 'needsYou' && !r.approval)).toBe(true);
    expect(rows[0]).toMatchObject({
      title: 'Ada',
      place: 'Acme',
      orgApproval: { stepId: 'st', since: 50 },
      org: { serverId: 's1', workerId: 'w1', runId: 'r1' },
    });
    // A question is answered in overgo, not approved from the pill.
    expect(rows[1].orgApproval).toBeUndefined();
    expect(rows[3].place).toBe('overgo');
  });

  it('counts them with everything else that needs you', () => {
    const s = buildStatusSummary({ ...input({ c: runner({ isRunning: true }) }), org });
    expect(s.counts.needsYou).toBe(4);
    expect(s.counts.working).toBe(1);
    expect(s.sessions[0].kind).toBe('org');
  });

  it('adds nothing without an org', () => {
    expect(orgSessions(undefined)).toEqual([]);
  });
});

describe('isOrgStepWaiting', () => {
  const step = { runId: 'r', stepId: 'push', since: 50 };
  it('holds only for the step that was shown', () => {
    expect(isOrgStepWaiting([{ ...step, kind: 'approval' }], step)).toBe(true);
    expect(isOrgStepWaiting([{ ...step, kind: 'approval', stepId: 'deploy' }], step)).toBe(false);
    // The same step, come round again.
    expect(isOrgStepWaiting([{ ...step, kind: 'approval', since: 90 }], step)).toBe(false);
    expect(isOrgStepWaiting([{ ...step, kind: 'question' }], step)).toBe(false);
    expect(isOrgStepWaiting([], step)).toBe(false);
  });
});

describe('withoutName', () => {
  it('drops a leading worker name the row already shows', () => {
    expect(withoutName('Gage: Test run on #12', 'Gage')).toBe('Test run on #12');
    expect(withoutName('gage - push it', 'Gage')).toBe('push it');
    expect(withoutName('Gagetown rollout', 'Gage')).toBe('Gagetown rollout');
    expect(withoutName('Push it', 'Gage')).toBe('Push it');
  });

  it('carries an approval’s reason and reach into its row', () => {
    const rows = orgSessions({
      servers: [{ id: 's' }],
      waiting: {
        s: [
          {
            runId: 'r', workerId: 'w', workerName: 'Gage', kind: 'approval', title: 'Gage: Test run on #12',
            stepId: 'x', since: 1, why: 'Pushes to a shared branch', reaches: ['github.com'],
          },
        ],
      },
      proposals: {},
      desktop: {},
    } as unknown as Parameters<typeof orgSessions>[0]);
    expect(rows[0].line).toBe('needs approval: Test run on #12');
    expect(rows[0].detail).toBe('Pushes to a shared branch · Reaches github.com');
  });
});
