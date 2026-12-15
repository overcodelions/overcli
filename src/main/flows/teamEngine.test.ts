import { describe, expect, it, vi } from 'vitest';

vi.mock('../diagnostics', () => ({ log: vi.fn() }));

import { TeamEngine, type TeamStoreDeps } from './teamEngine';
import type { MainToRendererEvent } from '../../shared/types';
import type { Orchestration, OrchestrationItemStatus } from '../../shared/flows/orchestration';
import type { Worker } from '../../shared/flows/worker';
import type { Team, TeamHireRequest, TeamTask } from '../../shared/flows/team';
import { piecesWaiting } from '../../shared/flows/team';

const worker = (id: string, name: string, enabled = true): Worker =>
  ({
    id,
    name,
    enabled,
    jobDescription: `${name}'s job`,
    projectPath: '/ws/acme',
    heartbeatBackend: id === 'rook' ? 'codex' : 'claude',
  }) as Worker;

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

function makeHarness(opts: {
  turns?: string[];
  seedTeams?: Team[];
  seedTasks?: TeamTask[];
  spend?: number;
  commissionEmitsFirst?: boolean;
  memberReplies?: string[];
  /// Make team hiring available; each call answers one hire request.
  hire?: (req: TeamHireRequest) => { ok: true; worker: Worker } | { ok: false; error: string };
  /// Fake git for the task branch: scripted absorb results, in order.
  code?: { absorbs: Array<'ok' | 'conflict'> };
  /// Whether the crew is away, asked each time a stage would start.
  crewAway?: () => boolean;
  /// What a paused run waits on you for (FlowRuntime via describeRunPause).
  pauseOf?: (runId: string) => string | null;
  /// What a run was refused (FlowRuntime's refusedTools).
  refusedOf?: (runId: string) => { tools: string[]; flowId: string } | null;
  allowTools?: (flowId: string, tools: string[]) => { ok: true } | { ok: false; error: string };
} = {}) {
  const notified: Array<{ title: string; body: string }> = [];
  const codeCalls: string[] = [];
  const absorbs = [...(opts.code?.absorbs ?? [])];
  const crew = [worker('maya', 'Maya'), worker('ade', 'Ade'), worker('rook', 'Rook')];
  const hireRequests: TeamHireRequest[] = [];
  const emitted: MainToRendererEvent[] = [];
  const files = new Map<string, string>();
  const teams = new Map<string, Team>((opts.seedTeams ?? []).map((t) => [t.id, t]));
  const tasks = new Map<string, TeamTask>((opts.seedTasks ?? []).map((t) => [t.id, t]));
  const batches = new Map<string, Orchestration>();
  const commissions: Array<{
    workerId: string;
    prompt: string;
    stage: number;
    id: string;
    projectPath?: string;
    allowExternalActions?: boolean;
    planApproved?: boolean;
    externalActionGrant?: string[];
    baseBranch?: string;
    adoptWorktrees?: { branch: string; repos: Array<{ worktreePath: string }> };
  }> = [];
  const turns = [...(opts.turns ?? [])];
  const turnMessages: string[] = [];
  const turnAttachments: string[][] = [];
  const memberPrompts: Array<{ name: string; prompt: string; attachments: string[] }> = [];
  const memberReplies = [...(opts.memberReplies ?? [])];
  const deliverables = new Map<string, Array<{ name: string; body?: string }>>();
  const cancelledBatches: string[] = [];
  let ids = 0;
  let spend = opts.spend ?? 0;

  const store: TeamStoreDeps = {
    loadTeams: () => [...teams.values()],
    saveTeam: (t) => void teams.set(t.id, structuredClone(t)),
    deleteTeam: (id) => void teams.delete(id),
    loadTasks: () => [...tasks.values()].map((t) => structuredClone(t)),
    saveTask: (t) => void tasks.set(t.id, structuredClone(t)),
    deleteTask: (id) => void tasks.delete(id),
    taskDir: (id) => `/data/team-files/${id}`,
    writeFile: (taskId, name, body) => void files.set(`${taskId}/${name}`, body),
    readFile: (taskId, name) => files.get(`${taskId}/${name}`) ?? null,
    removeTaskDir: () => {},
    copyIn: (taskId, name, sourcePath) => void files.set(`${taskId}/${name}`, `copied from ${sourcePath}`),
    writeBytes: (taskId, name, bytes) => void files.set(`${taskId}/${name}`, bytes.toString('utf8')),
    readBytes: (taskId, name) => {
      const body = files.get(`${taskId}/${name}`);
      return body === undefined ? null : Buffer.from(body, 'utf8');
    },
    pathOf: (taskId, name) => `/data/team-files/${taskId}/${name}`,
  };

  let engine: TeamEngine;
  const batchFor = (
    workerId: string,
    team: { teamId: string; teamName: string; taskId: string; stage: number },
    id: string,
    status: OrchestrationItemStatus,
    runId?: string,
  ): Orchestration =>
    ({
      id,
      title: 'x',
      projectPath: '/p',
      runIn: 'cwd',
      maxConcurrent: 1,
      producer: { prompt: '', reply: '' },
      createdAt: 0,
      origin: { kind: 'worker', workerId, workerName: workerId, task: 'errand', team },
      items: [{ candidate: { id: 'c', title: 't', prompt: '' }, flowId: 'f', status, runId }],
    }) as Orchestration;

  engine = new TeamEngine({
    emit: (e) => emitted.push(e),
    notify: (n) => void notified.push(n),
    workers: () => crew,
    ...(opts.pauseOf ? { pauseOf: opts.pauseOf } : {}),
    ...(opts.refusedOf ? { refusedOf: opts.refusedOf } : {}),
    ...(opts.allowTools ? { allowTools: opts.allowTools } : {}),
    ...(opts.code
      ? {
          code: {
            open: ({ title, projectPath }: { title: string; projectPath: string }) => {
              codeCalls.push(`open ${title} ${projectPath}`);
              return {
                ok: true as const,
                code: { branch: 'team/x', repos: [{ name: 'overcli', projectPath, base: 'main', worktreePath: '/wt' }] },
              };
            },
            pieceRepos: (runId: string) => [{ projectPath: '/code/overcli', worktreePath: `/runs/${runId}`, branchName: `agent/${runId}` }],
            absorb: ({ message }: { message: string }) => {
              codeCalls.push(`absorb ${message}`);
              return absorbs.shift() === 'conflict'
                ? { ok: false as const, error: 'overcli: conflict in README.md' }
                : { ok: true as const, merged: ['overcli'] };
            },
            land: () => {
              codeCalls.push('land');
              return { ok: true as const, message: 'Merged' };
            },
            push: () => {
              codeCalls.push('push');
              return { ok: true as const, message: 'Pushed', compareUrl: 'https://git.example/acme/overcli/pull-requests/new' };
            },
            ahead: () => [codeCalls.filter((c) => c.startsWith('absorb')).length],
            close: () => void codeCalls.push('close'),
          },
        }
      : {}),
    projects: () => [
      { name: 'Acme', path: '/ws/acme' },
      { name: 'overcli', path: '/code/overcli' },
      { name: 'overgit', path: '/code/overgit' },
    ],
    ...(opts.hire
      ? {
          hire: async (req: TeamHireRequest) => {
            hireRequests.push(req);
            const res = opts.hire!(req);
            if (res.ok) crew.push(res.worker);
            return res;
          },
        }
      : {}),
    commission: async (workerId, args) => {
      const id = `batch-${++ids}`;
      commissions.push({
        workerId,
        prompt: args.prompt,
        stage: args.team.stage,
        id,
        projectPath: args.projectPath,
        allowExternalActions: args.allowExternalActions,
        planApproved: args.planApproved,
        externalActionGrant: args.externalActionGrant,
        baseBranch: args.baseBranch,
        adoptWorktrees: args.adoptWorktrees,
      });
      const b = batchFor(workerId, args.team, id, 'running', `run-${id}`);
      batches.set(id, b);
      // The orchestrator emits the batch while parkDirect is still in flight.
      if (opts.commissionEmitsFirst) engine.observeEvent({ type: 'orchestrationUpdate', orchestration: b });
      return { ok: true, orchestrationId: id };
    },
    batch: (id) => batches.get(id) ?? null,
    cancelBatch: (id) => void cancelledBatches.push(id),
    ...(opts.crewAway ? { crewAway: opts.crewAway } : {}),
    memberTurn: async ({ worker, prompt, attachments }) => {
      memberPrompts.push({ name: worker.name, prompt, attachments: (attachments ?? []).map((a) => a.label ?? a.id) });
      const next = memberReplies.shift();
      return next === undefined ? { ok: false, error: 'no scripted reply' } : { ok: true, text: next };
    },
    coordinatorTurn: async ({ message, attachments }) => {
      turnMessages.push(message);
      turnAttachments.push((attachments ?? []).map((a) => a.label ?? a.id));
      const next = turns.shift();
      return next === undefined ? { ok: false, error: 'no scripted turn' } : { ok: true, text: next };
    },
    deliverablesFor: (runId) => deliverables.get(runId) ?? [],
    spendForRuns: () => spend,
    now: () => 1_000,
    newId: () => `id-${++ids}`,
    store,
  });

  /// Finish (or fail) one commissioned piece, as the orchestrator would.
  const settle = (
    batchId: string,
    status: OrchestrationItemStatus,
    answer = `answer from ${batchId}`,
    written: Array<{ name: string; sourcePath: string }> = [],
  ) => {
    const b = batches.get(batchId)!;
    const runId = `run-${batchId}`;
    deliverables.set(runId, [{ name: 'notes', body: 'supporting' }, { name: 'answer', body: answer }, ...written]);
    const next = { ...b, items: [{ ...b.items[0], status, runId, note: status === 'failed' ? 'boom' : undefined }] };
    batches.set(batchId, next);
    engine.observeEvent({ type: 'orchestrationUpdate', orchestration: next });
  };

  return {
    engine,
    crew,
    notified,
    emitted,
    files,
    tasks,
    commissions,
    cancelledBatches,
    turnMessages,
    turnAttachments,
    memberPrompts,
    settle,
    hireRequests,
    codeCalls,
    setSpend: (n: number) => (spend = n),
    pushTurn: (t: string) => turns.push(t),
  };
}

const team = (overrides: Partial<Team> = {}): Team => ({
  id: 'team-1',
  name: 'Discovery',
  members: [
    { workerId: 'maya', role: 'Market analyst' },
    { workerId: 'ade', role: 'Architect' },
    { workerId: 'rook', role: 'Challenger' },
  ],
  budgetUSDPerTask: 12,
  checkpoints: { askFirst: true, reviewBeforeChallenge: false, finalReview: true },
  createdAt: 0,
  ...overrides,
});

const PLAN = `<team_plan>${JSON.stringify({
  title: 'Teams proposal',
  deliverables: ['PROPOSAL.md'],
  stages: [
    {
      kind: 'contribute',
      title: 'Market and shape',
      assignments: [
        { member: 'Maya', ask: 'Market' },
        { member: 'Ade', ask: 'Feasibility' },
      ],
    },
    { kind: 'challenge', title: 'Attack', assignments: [{ member: 'Rook', ask: 'Object' }] },
    { kind: 'synthesize', title: 'Pack', ask: 'Write the pack' },
  ],
})}</team_plan>`;

const PACK = '<summary>Build it.</summary><file name="PROPOSAL.md"># Proposal</file><file name="challenge-log.md">| # |</file>';

function task(h: ReturnType<typeof makeHarness>): TeamTask {
  return h.engine.list().tasks[0];
}

describe('TeamEngine', () => {
  it('runs a task from brief to reviewed pack', async () => {
    const h = makeHarness({
      seedTeams: [team()],
      turns: ['<team_questions>["Who is it for?"]</team_questions>', PLAN, PACK],
    });
    h.engine.start();

    const res = h.engine.brief('team-1', 'A proposal for teams');
    expect(res.ok).toBe(true);
    await flush();
    expect(task(h).status).toBe('questions');
    expect(task(h).questions).toEqual(['Who is it for?']);

    expect(h.engine.answer(task(h).id, ['Solo builders']).ok).toBe(true);
    await flush();
    expect(h.turnMessages[1]).toContain('A: Solo builders');
    expect(task(h).status).toBe('proposed');
    expect(task(h).stages).toHaveLength(3);

    expect(h.engine.approve(task(h).id).ok).toBe(true);
    await flush();
    // Both members of the first stage are commissioned at once.
    expect(h.commissions.map((c) => [c.workerId, c.stage])).toEqual([
      ['maya', 0],
      ['ade', 0],
    ]);
    expect(h.commissions[0].prompt).toContain('Market');
    expect(h.commissions[0].prompt).toContain('brief.md');

    h.settle(h.commissions[0].id, 'done', 'Maya says hi');
    expect(task(h).stageIndex).toBe(0);
    h.settle(h.commissions[1].id, 'done');
    await flush();

    // Stage 2 reads stage 1's pieces from the shared folder.
    expect(h.commissions[2]).toMatchObject({ workerId: 'rook', stage: 1 });
    expect(h.commissions[2].prompt).toContain('Maya says hi');
    expect(h.commissions[2].prompt).toContain('ATTACK');
    const piece = [...h.files.entries()].find(([k]) => k.endsWith('01-market-and-shape-maya.md'));
    expect(piece?.[1]).toContain('Maya says hi');
    expect(piece?.[1]).toContain('Supporting material');

    h.settle(h.commissions[2].id, 'done', '1. High: too costly');
    await flush();
    expect(h.turnMessages[2]).toContain('too costly');

    const t = task(h);
    expect(t.status).toBe('review');
    expect(t.pack).toEqual({ summary: 'Build it.', files: ['pack/PROPOSAL.md', 'pack/challenge-log.md'] });
    expect(h.files.get(`${t.id}/pack/PROPOSAL.md`)).toBe('# Proposal\n');
    expect(h.engine.readFile(t.id, 'pack/PROPOSAL.md')).toEqual({ ok: true, body: '# Proposal\n' });

    expect(h.engine.accept(t.id).ok).toBe(true);
    expect(task(h).status).toBe('done');
  });

  it('copies the files a run wrote into the shared folder and links them from the piece', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done', 'The written answer', [
      { name: 'designs/00-index.html', sourcePath: '/run/designs/00-index.html' },
      { name: '../escape.html', sourcePath: '/run/escape.html' },
    ]);
    const t = task(h);
    expect(h.files.get(`${t.id}/files/maya/designs/00-index.html`)).toBe('copied from /run/designs/00-index.html');
    expect(h.files.get(`${t.id}/files/maya/escape.html`)).toBe('copied from /run/escape.html');
    const piece = h.files.get(`${t.id}/01-market-and-shape-maya.md`)!;
    // The answer is the run's last STEP output, not the last file it wrote.
    expect(piece).toMatch(/^# Market and shape — Maya\n\nThe written answer/);
    expect(piece).toContain('`files/maya/designs/00-index.html`');
    expect(t.stages[0].assignments[0].filesCopied).toBe(true);
    expect(h.engine.filePath(t.id, 'files/maya/designs/00-index.html')).toBe(`/data/team-files/${t.id}/files/maya/designs/00-index.html`);
    expect(h.engine.filePath(t.id, '../../etc/passwd')).toBeNull();
  });

  it('puts a member’s own document in the pack as it is, and only one the folder lists', async () => {
    const pack = '<summary>Ship it.</summary><include name="designs.html" from="files/maya/designs/00-index.html"/><include name="secrets" from="../../etc/passwd"/><file name="designs.html">a retyped copy</file><file name="notes.md"># Notes</file>';
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN, pack] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done', 'Designs', [{ name: 'designs/00-index.html', sourcePath: '/run/designs/00-index.html' }]);
    h.settle(h.commissions[1].id, 'done', 'Ade too');
    await flush();
    h.settle(h.commissions[2].id, 'done', 'No objections');
    await flush();
    const t = task(h);
    expect(t.pack?.files).toEqual(['pack/designs.html', 'pack/notes.md']);
    expect(h.files.get(`${t.id}/pack/designs.html`)).toBe('copied from /run/designs/00-index.html');
    expect([...h.files.keys()].some((k) => k.includes('passwd') || k.endsWith('pack/secrets.md'))).toBe(false);
  });

  it('puts a deliverable a member made in the pack as they made it, whatever the coordinator retyped', async () => {
    // The plan asks for PROPOSAL.md; Maya's run writes one.
    const pack = '<summary>Ship it.</summary><file name="PROPOSAL.md"># a shorter retyped proposal</file>';
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN, pack] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done', 'Wrote it', [{ name: 'out/PROPOSAL.md', sourcePath: '/run/out/PROPOSAL.md' }]);
    h.settle(h.commissions[1].id, 'done', 'Ade too');
    await flush();
    h.settle(h.commissions[2].id, 'done', 'No objections');
    await flush();
    const t = task(h);
    expect(t.pack?.files).toEqual(['pack/PROPOSAL.md']);
    expect(h.files.get(`${t.id}/pack/PROPOSAL.md`)).toBe('copied from /run/out/PROPOSAL.md');
    expect(t.files.find((f) => f.name === 'pack/PROPOSAL.md')?.author).toBe('Maya');
    // And the coordinator was told so.
    expect(h.turnMessages.at(-1)).toContain('- PROPOSAL.md: by Maya, files/maya/out/PROPOSAL.md');
  });

  it('matches a batch update that arrives before the launch call returns', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: false } })], turns: [PLAN, PACK], commissionEmitsFirst: true });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    const a = task(h).stages[0].assignments;
    expect(a.map((x) => x.orchestrationId)).toEqual([h.commissions[0].id, h.commissions[1].id]);
    expect(a.every((x) => x.status === 'running')).toBe(true);
  });

  it('says when a piece stops for you, once, and forgets it when the piece goes on', async () => {
    const h = makeHarness({
      seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })],
      turns: [PLAN],
      pauseOf: (runId) => (runId.endsWith(h.commissions[0].id) ? 'wants your OK to use bash for "check"' : null),
    });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'paused');
    h.settle(h.commissions[0].id, 'paused');
    // Held by you (no reason): marked paused, but nobody is pinged.
    h.settle(h.commissions[1].id, 'paused');
    await flush();
    const [maya, ade] = task(h).stages[0].assignments;
    expect(maya).toMatchObject({ status: 'paused', waitingFor: 'wants your OK to use bash for "check"' });
    expect(ade.status).toBe('paused');
    expect(ade.waitingFor).toBeUndefined();
    expect(h.notified.filter((n) => n.title === 'Discovery needs you')).toEqual([{ title: 'Discovery needs you', body: 'Maya wants your OK to use bash for "check".' }]);
    expect(piecesWaiting(task(h)).map((a) => a.workerName)).toEqual(['Maya']);
    h.settle(h.commissions[0].id, 'running');
    await flush();
    expect(task(h).stages[0].assignments[0].waitingFor).toBeUndefined();
    expect(piecesWaiting(task(h))).toEqual([]);
  });

  it('retries one failed piece while the rest of the stage is still working', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    // Ade's piece fails; Maya's is still running.
    h.settle(h.commissions[1].id, 'failed');
    await flush();
    expect(task(h).status).toBe('running');
    expect(h.engine.retryPiece(task(h).id, 'maya').ok).toBe(false);
    expect(h.engine.retryPiece(task(h).id, 'ade').ok).toBe(true);
    await flush();
    expect(h.commissions).toHaveLength(3);
    expect(h.commissions[2].workerId).toBe('ade');
    expect(task(h).stages[0].assignments.map((x) => x.status)).toEqual(['running', 'running']);
  });

  it('takes your comments: re-plans on one about the plan, briefs later pieces with one on a file, and redoes a piece with a note', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN, PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'A proposal for teams');
    await flush();
    expect(task(h).status).toBe('proposed');
    const planned = h.engine.comment(task(h).id, { text: 'Cover pricing too.', about: 'plan' });
    expect(planned).toMatchObject({ ok: true, comment: { outcome: 'replanned' } });
    await flush();
    expect(h.turnMessages[1]).toContain('Cover pricing too.');

    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done', 'Maya says hi');
    // A comment on Maya's piece while Ade still works; then Maya's piece again, with a note.
    expect(h.engine.comment(task(h).id, { text: 'This number looks too high.', file: 'pieces/01-maya.md', quote: '$1.2M' }).ok).toBe(true);
    expect(h.engine.redoPiece(task(h).id, 'maya', 'Use list prices, not guesses.').ok).toBe(true);
    await flush();
    const redo = h.commissions[h.commissions.length - 1];
    expect(redo.workerId).toBe('maya');
    expect(redo.prompt).toContain('WHAT THE USER SAID ABOUT THE WORK SO FAR');
    expect(redo.prompt).toContain('the passage "$1.2M"');
    expect(redo.prompt).toContain('was done again, so use the new version. What was asked: Use list prices, not guesses.');
    expect(h.engine.comment(task(h).id, { text: 'x', workerId: 'nobody' }).ok).toBe(false);
  });

  it('waits when a piece fails, and a retry relaunches only that piece', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'failed');
    await flush();
    expect(task(h).status).toBe('waiting');
    expect(task(h).waiting?.reason).toBe('failed');
    expect(task(h).waiting?.message).toContain('Ade');

    expect(h.engine.retry(task(h).id).ok).toBe(true);
    await flush();
    expect(h.commissions).toHaveLength(3);
    expect(h.commissions[2].workerId).toBe('ade');
    // A stale update from the failed batch changes nothing.
    h.settle(h.commissions[1].id, 'failed');
    expect(task(h).status).toBe('running');
  });

  it('can carry on without a failed piece', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'failed');
    await flush();
    expect(h.engine.continueTask(task(h).id).ok).toBe(true);
    await flush();
    expect(task(h).stages[0].status).toBe('done');
    expect(h.commissions[2].workerId).toBe('rook');
  });

  describe('the bench, for a task already under way', () => {
    const noCheckpoints = () => team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } });
    const failAde = async () => {
      const h = makeHarness({ seedTeams: [noCheckpoints()], turns: [PLAN] });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      h.engine.approve(task(h).id);
      await flush();
      h.settle(h.commissions[0].id, 'done');
      h.settle(h.commissions[1].id, 'failed');
      await flush();
      return h;
    };

    it('won’t approve a plan while a member is paused', async () => {
      const h = makeHarness({ seedTeams: [team()], turns: ['<team_questions>[]</team_questions>', PLAN] });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      if (task(h).status === 'questions') h.engine.answer(task(h).id, []);
      await flush();
      expect(task(h).status).toBe('proposed');
      h.crew[2].enabled = false;
      expect(h.engine.approve(task(h).id)).toMatchObject({ ok: false, error: expect.stringContaining('Rook is paused') });
      expect(h.commissions).toEqual([]);
      h.crew[2].enabled = true;
      expect(h.engine.approve(task(h).id).ok).toBe(true);
    });

    it('carries on past a failed piece whose member is paused, but not when a later piece is theirs', async () => {
      const h = await failAde();
      h.crew[1].enabled = false;
      expect(h.engine.continueTask(task(h).id).ok).toBe(true);
      await flush();
      expect(h.commissions[2].workerId).toBe('rook');

      const h2 = await failAde();
      h2.crew[2].enabled = false;
      expect(h2.engine.continueTask(task(h2).id)).toMatchObject({ ok: false, error: expect.stringContaining('Rook is paused') });
      expect(h2.commissions).toHaveLength(2);
    });

    it('won’t retry a stage when a member whose piece runs again is paused', async () => {
      const h = await failAde();
      h.crew[1].enabled = false;
      expect(h.engine.retry(task(h).id)).toMatchObject({ ok: false, error: expect.stringContaining('Ade is paused') });
      expect(h.commissions).toHaveLength(2);
      h.crew[1].enabled = true;
      expect(h.engine.retry(task(h).id).ok).toBe(true);
    });

    it('retries one piece only when its own member is back', async () => {
      const h = await failAde();
      h.crew[0].enabled = false;
      h.crew[1].enabled = false;
      expect(h.engine.retryPiece(task(h).id, 'ade')).toMatchObject({ ok: false, error: expect.stringContaining('Ade is paused') });
      h.crew[1].enabled = true;
      // Maya, paused, has nothing left to run here.
      expect(h.engine.retryPiece(task(h).id, 'ade').ok).toBe(true);
      await flush();
      expect(h.commissions[2].workerId).toBe('ade');
    });
  });

  describe('skipping', () => {
    const noStops = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };

    it('stops a running piece and carries on without it, without asking', async () => {
      const h = makeHarness({ seedTeams: [team({ checkpoints: noStops })], turns: [PLAN] });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      h.engine.approve(task(h).id);
      await flush();
      expect(h.engine.skipPiece(task(h).id, 0, 'ade').ok).toBe(true);
      expect(h.cancelledBatches).toEqual([h.commissions[1].id]);
      expect(task(h).stages[0].assignments[1].status).toBe('skipped');
      // The stopped batch reporting itself cancelled is not a failure.
      h.settle(h.commissions[1].id, 'cancelled');
      h.settle(h.commissions[0].id, 'done');
      await flush();
      expect(task(h).status).toBe('running');
      expect(task(h).stages[0].status).toBe('done');
      expect(h.commissions[2].workerId).toBe('rook');
    });

    it('skips a later stage so it never runs', async () => {
      const h = makeHarness({ seedTeams: [team({ checkpoints: noStops })], turns: [PLAN, PACK] });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      h.engine.approve(task(h).id);
      await flush();
      expect(h.engine.skipStage(task(h).id, 1).ok).toBe(true);
      expect(task(h).stages[1].status).toBe('skipped');
      h.settle(h.commissions[0].id, 'done');
      h.settle(h.commissions[1].id, 'done');
      await flush();
      expect(h.commissions.map((c) => c.workerId)).toEqual(['maya', 'ade']);
      expect(task(h).status).toBe('review');
    });

    it('skipping the only piece of a stage that has not started skips the stage', async () => {
      const h = makeHarness({ seedTeams: [team({ checkpoints: noStops })], turns: [PLAN] });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      h.engine.approve(task(h).id);
      await flush();
      expect(h.engine.skipPiece(task(h).id, 1, 'rook').ok).toBe(true);
      expect(task(h).stages[1].status).toBe('skipped');
    });

    it('moves past a checkpoint on the stage you skip', async () => {
      const h = makeHarness({
        seedTeams: [team({ checkpoints: { ...noStops, reviewBeforeChallenge: true } })],
        turns: [PLAN, PACK],
      });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      h.engine.approve(task(h).id);
      await flush();
      h.settle(h.commissions[0].id, 'done');
      h.settle(h.commissions[1].id, 'done');
      await flush();
      expect(task(h).waiting?.reason).toBe('checkpoint');
      expect(h.engine.skipStage(task(h).id, 1).ok).toBe(true);
      await flush();
      expect(h.commissions).toHaveLength(2);
      expect(task(h).status).toBe('review');
    });

    it('will not skip the final pack, a finished stage, or a finished piece', async () => {
      const h = makeHarness({ seedTeams: [team({ checkpoints: noStops })], turns: [PLAN] });
      h.engine.start();
      h.engine.brief('team-1', 'x');
      await flush();
      h.engine.approve(task(h).id);
      await flush();
      h.settle(h.commissions[0].id, 'done');
      await flush();
      expect(h.engine.skipStage(task(h).id, 2).ok).toBe(false);
      expect(h.engine.skipPiece(task(h).id, 0, 'maya').ok).toBe(false);
      h.settle(h.commissions[1].id, 'done');
      await flush();
      expect(h.engine.skipStage(task(h).id, 0).ok).toBe(false);
    });
  });

  it('stops at the budget and continues once you add to it', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.setSpend(12.5);
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    expect(task(h).status).toBe('waiting');
    expect(task(h).waiting?.reason).toBe('budget');
    expect(h.engine.continueTask(task(h).id).ok).toBe(false);
    expect(h.engine.continueTask(task(h).id, { extraBudgetUSD: 6 }).ok).toBe(true);
    await flush();
    expect(task(h).budgetUSD).toBe(18);
    expect(h.commissions[2].workerId).toBe('rook');
  });

  it('keeps who may give a team tasks, through its own edits and other ones', () => {
    const h = makeHarness({ seedTeams: [team({ guidance: 'Ade checks the numbers last.' })] });
    h.engine.start();
    const t = team();
    const base = { id: t.id, name: t.name, members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints };
    const now = () => h.engine.list().teams.find((x: { id: string }) => x.id === t.id);
    h.engine.save({ ...base, whoCanBrief: 'org' });
    expect(now()?.whoCanBrief).toBe('org');
    // An edit that doesn't mention it leaves it alone.
    h.engine.save({ ...base, purpose: 'Changed' });
    expect(now()?.whoCanBrief).toBe('org');
    h.engine.save({ ...base, audience: { people: ['U0PAT'] } });
    expect(now()?.audience).toEqual({ people: ['U0PAT'] });
    h.engine.save(base);
    expect(now()?.audience).toEqual({ people: ['U0PAT'] });
    // Both cleared when said outright, as the settings page does.
    h.engine.save({ ...base, whoCanBrief: 'managers', audience: undefined });
    expect(now()?.whoCanBrief).toBeUndefined();
    expect(now()?.audience).toBeUndefined();
  });

  it('keeps a team\'s guidance through an edit that leaves it out, and clears it when emptied', () => {
    const h = makeHarness({ seedTeams: [team({ guidance: 'Ade checks the numbers last.' })] });
    h.engine.start();
    const t = team();
    h.engine.save({ id: t.id, name: t.name, members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints });
    expect(h.engine.list().teams[0].guidance).toBe('Ade checks the numbers last.');
    h.engine.save({ id: t.id, name: t.name, members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints, guidance: '' });
    expect(h.engine.list().teams[0].guidance).toBeUndefined();
  });

  it('refuses a short name that is an older team\'s initials', () => {
    const h = makeHarness({ seedTeams: [team({ name: 'Pricing Desk' })] });
    h.engine.start();
    const t = team();
    expect(h.engine.save({ name: 'Another', shortName: 'pd', members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints })).toMatchObject({ ok: false, error: expect.stringContaining('already goes by "pd"') });
    expect(h.engine.save({ id: t.id, name: 'Pricing Desk', shortName: 'pd', members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints })).toMatchObject({ ok: true });
  });

  it('keeps a team\'s short name unique, through an edit that leaves it out', () => {
    const h = makeHarness({ seedTeams: [team({ shortName: 'pd' })] });
    h.engine.start();
    const t = team();
    h.engine.save({ id: t.id, name: 'Renamed', members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints });
    expect(h.engine.list().teams[0].shortName).toBe('pd');
    expect(h.engine.save({ name: 'Another', shortName: 'PD', members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints })).toMatchObject({ ok: false, error: expect.stringContaining('already goes by') });
    h.engine.save({ id: t.id, name: 'Renamed', shortName: '', members: t.members, budgetUSDPerTask: 20, checkpoints: t.checkpoints });
    expect(h.engine.list().teams[0].shortName).toBeUndefined();
  });

  it('plans by the team\'s guidance', async () => {
    const h = makeHarness({ seedTeams: [team({ guidance: 'Maya always drafts.' })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    expect(h.turnMessages[0]).toContain('HOW THIS TEAM WORKS');
    expect(h.turnMessages[0]).toContain('Maya always drafts.');
  });

  it('disbands a team: cancels its open task, keeps it and its tasks, and takes no more work', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    expect(h.engine.disband('team-1', 'Pat')).toEqual({ ok: true, cancelled: 1 });
    expect(task(h).status).toBe('cancelled');
    expect(h.engine.list().teams[0].disbanded).toMatchObject({ by: 'Pat' });
    expect(h.engine.list().tasks).toHaveLength(1);
    expect(h.engine.brief('team-1', 'more')).toMatchObject({ ok: false, error: expect.stringMatching(/disbanded/) });
    expect(h.engine.learn('team-1')).toMatchObject({ ok: false });
    expect(h.engine.disband('team-1', 'Pat')).toMatchObject({ ok: false });
  });

  it('lifts a task to its team\'s raised budget', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    const t = team();
    h.engine.save({ id: t.id, name: t.name, members: t.members, budgetUSDPerTask: 100, checkpoints: t.checkpoints });
    expect(task(h).budgetUSD).toBe(100);
    h.engine.save({ id: t.id, name: t.name, members: t.members, budgetUSDPerTask: 5, checkpoints: t.checkpoints });
    expect(task(h).budgetUSD).toBe(100);
  });

  it('pauses before a challenge when the team asks to read the draft first', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: true, finalReview: true } })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    expect(task(h).waiting?.reason).toBe('checkpoint');
    expect(h.commissions).toHaveLength(2);
    h.engine.continueTask(task(h).id);
    await flush();
    expect(h.commissions).toHaveLength(3);
  });

  it('gives every planning turn the files attached to the brief', async () => {
    const h = makeHarness({ seedTeams: [team()], turns: ['<team_questions>["Which market?"]</team_questions>', PLAN] });
    h.engine.start();
    const spec = { id: 's', label: 'spec.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF').toString('base64') };
    h.engine.brief('team-1', 'Build from the spec', [spec]);
    await flush();
    h.engine.answer(task(h).id, ['Spain']);
    await flush();
    // Rebuilt from the shared folder for the second turn, not held in memory.
    expect(h.turnAttachments).toEqual([['spec.pdf'], ['spec.pdf']]);
    expect(task(h).attachments).toEqual(['attachments/spec.pdf']);
    expect(h.files.get(`${task(h).id}/brief.md`)).toContain('`attachments/spec.pdf`');
  });

  it('asks the coordinator again when its plan cannot be used, then gives up', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } })], turns: ['no plan here', 'still none'] });
    h.engine.start();
    h.engine.brief('team-1', 'x');
    await flush();
    expect(h.turnMessages[1]).toContain('YOUR LAST REPLY COULD NOT BE USED');
    expect(task(h).status).toBe('failed');
    h.pushTurn(PLAN);
    expect(h.engine.retry(task(h).id).ok).toBe(true);
    await flush();
    expect(task(h).status).toBe('proposed');
  });

  it('queues a second task while one is active, and starts it when the first ends', async () => {
    const h = makeHarness({ seedTeams: [team()], turns: [] });
    h.engine.start();
    const one = h.engine.brief('team-1', 'one');
    const two = h.engine.brief('team-1', 'two');
    const three = h.engine.brief('team-1', 'three');
    if (!one.ok || !two.ok || !three.ok) throw new Error('brief failed');
    expect(one.task.status).toBe('planning');
    expect(two.task.status).toBe('queued');
    expect(three.task.status).toBe('queued');
    // A queued task can be dropped before it starts.
    expect(h.engine.cancel(three.task.id)).toEqual({ ok: true });
    expect(h.engine.cancel(one.task.id)).toEqual({ ok: true });
    await flush();
    const tasks = h.engine.list().tasks;
    // Started: the harness has no coordinator reply, so its planning ends at once.
    expect(tasks.find((t) => t.id === two.task.id)!.status).not.toBe('queued');
    expect(tasks.find((t) => t.id === three.task.id)!.status).toBe('cancelled');
  });

  describe('a task waiting on a person', () => {
    const seeded = (id: string, over: Partial<TeamTask>): TeamTask => ({
      id,
      teamId: 'team-1',
      teamName: 'Discovery',
      brief: id,
      status: 'queued',
      createdAt: 0,
      updatedAt: 0,
      stages: [],
      stageIndex: 0,
      spentUSD: 0,
      budgetUSD: 12,
      folder: `/data/team-files/${id}`,
      files: [],
      ...over,
    });
    const piece = { workerId: 'maya', workerName: 'Maya', ask: 'x', status: 'pending' as const };
    const planned = { stages: [{ kind: 'contribute' as const, title: 'W', assignments: [piece], status: 'pending' as const }] };
    // Busy for real: a task seeded as running has no run behind it, and
    // starting up marks it failed.
    const toApprove = (id: string) => seeded(id, { status: 'proposed', createdAt: 5, ...planned });
    const of = (h: ReturnType<typeof makeHarness>, id: string) => h.engine.list().tasks.find((t) => t.id === id)!;
    const setBusy = async (h: ReturnType<typeof makeHarness>, id: string) => {
      expect(h.engine.approve(id)).toEqual({ ok: true });
      await flush();
      expect(of(h, id).status).toBe('running');
    };

    it.each([
      ['questions', { status: 'questions', questions: ['Which?'] }],
      ['a plan to approve', { status: 'proposed', ...planned }],
      ['a checkpoint', { status: 'waiting', ...planned, waiting: { reason: 'checkpoint', message: 'OK?' } }],
    ] as Array<[string, Partial<TeamTask>]>)('doesn’t hold up a new request while it waits on %s', async (_what, over) => {
      const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded('asks', over)], turns: [] });
      h.engine.start();
      const next = h.engine.brief('team-1', 'next');
      if (!next.ok) throw new Error(next.error);
      expect(next.task.status).toBe('planning');
    });

    it('lets what was queued behind it start, including after a restart', async () => {
      const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded('asks', { status: 'questions', questions: ['Which?'], createdAt: 1 }), seeded('behind', { createdAt: 2 })], turns: [] });
      h.engine.start();
      await flush();
      expect(of(h, 'behind').status).not.toBe('queued');
      expect(of(h, 'asks').status).toBe('questions');
    });

    it('still holds the line while the team works', async () => {
      const h = makeHarness({ seedTeams: [team()], seedTasks: [toApprove('busy')], turns: [] });
      h.engine.start();
      await setBusy(h, 'busy');
      const next = h.engine.brief('team-1', 'next');
      if (!next.ok) throw new Error(next.error);
      expect(next.task.status).toBe('queued');
    });

    it('goes next, ahead of what hasn’t started, when approved while the team is busy', async () => {
      // Asked for after the one still in line, so only being approved puts it first.
      const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded('asks', { status: 'proposed', createdAt: Number.MAX_SAFE_INTEGER, ...planned }), toApprove('busy')], turns: [] });
      h.engine.start();
      await setBusy(h, 'busy');
      const earlier = h.engine.brief('team-1', 'earlier');
      if (!earlier.ok) throw new Error(earlier.error);
      expect(earlier.task.status).toBe('queued');
      expect(h.engine.approve('asks')).toEqual({ ok: true, queued: true });
      expect(of(h, 'asks')).toMatchObject({ status: 'queued', resumes: 'approved' });
      expect(h.engine.cancel('busy')).toEqual({ ok: true });
      await flush();
      // Its plan ran rather than being planned all over again.
      expect(of(h, 'asks').resumes).toBeUndefined();
      expect(of(h, 'asks').status).not.toBe('queued');
      expect(of(h, 'asks').status).not.toBe('planning');
      expect(of(h, earlier.task.id).status).toBe('queued');
    });

    it('starts straight away when approved and the team is free', async () => {
      const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded('asks', { status: 'proposed', ...planned })], turns: [] });
      h.engine.start();
      expect(h.engine.approve('asks')).toEqual({ ok: true });
      expect(of(h, 'asks').status).not.toBe('queued');
    });

    it('carries on from where it stopped once the team is free', async () => {
      const stages = [{ kind: 'contribute' as const, title: 'W', assignments: [{ ...piece, status: 'done' as const }], status: 'done' as const }, ...planned.stages];
      const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded('asks', { status: 'waiting', stages, stageIndex: 1, waiting: { reason: 'checkpoint', message: 'OK?' } }), toApprove('busy')], turns: [] });
      h.engine.start();
      await setBusy(h, 'busy');
      expect(h.engine.continueTask('asks')).toEqual({ ok: true, queued: true });
      expect(of(h, 'asks')).toMatchObject({ status: 'queued', resumes: 'carryOn', stageIndex: 1 });
      expect(of(h, 'asks').waiting).toBeUndefined();
      h.engine.cancel('busy');
      await flush();
      expect(of(h, 'asks').resumes).toBeUndefined();
      expect(of(h, 'asks').status).not.toBe('queued');
      expect(of(h, 'asks').status).not.toBe('planning');
      expect(of(h, 'asks').stageIndex).toBeGreaterThanOrEqual(1);
    });

    it('can be stopped while it waits its turn', async () => {
      const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded('asks', { status: 'proposed', ...planned }), toApprove('busy')], turns: [] });
      h.engine.start();
      await setBusy(h, 'busy');
      expect(h.engine.approve('asks')).toEqual({ ok: true, queued: true });
      expect(h.engine.cancel('asks')).toEqual({ ok: true });
      h.engine.cancel('busy');
      await flush();
      expect(of(h, 'asks').status).toBe('cancelled');
    });
  });

  it('remembers the Slack thread a task was asked in, and carries it when planned again', async () => {
    const h = makeHarness({ seedTeams: [team()], turns: ['<team_answer>Here.</team_answer>', PLAN] });
    h.engine.start();
    const slackThread = { channel: 'C0ACME', threadTs: '100.1' };
    const asked = h.engine.brief('team-1', 'a question', [], undefined, { slackThread });
    if (!asked.ok) throw new Error(asked.error);
    expect(asked.task.slackThread).toEqual(slackThread);
    await flush();
    const again = h.engine.planAsTask(asked.task.id);
    if (!again.ok) throw new Error(again.error);
    expect(again.task.slackThread).toEqual(slackThread);
    const plain = h.engine.brief('team-1', 'no thread');
    if (!plain.ok) throw new Error(plain.error);
    expect(plain.task.slackThread).toBeUndefined();
  });

  it('re-runs a coordinator stage that a restart interrupted', async () => {
    const seeded: TeamTask = {
      id: 'task-9',
      teamId: 'team-1',
      teamName: 'Discovery',
      brief: 'x',
      status: 'running',
      createdAt: 0,
      updatedAt: 0,
      stages: [
        { kind: 'contribute', title: 'W', assignments: [], status: 'done' },
        { kind: 'synthesize', title: 'Pack', assignments: [], status: 'running' },
      ],
      stageIndex: 1,
      spentUSD: 0,
      budgetUSD: 12,
      folder: '/data/team-files/task-9',
      files: [],
    };
    const h = makeHarness({ seedTeams: [team()], seedTasks: [seeded], turns: [PACK] });
    h.engine.start();
    await flush();
    expect(task(h).status).toBe('review');
    expect(task(h).pack?.files).toEqual(['pack/PROPOSAL.md', 'pack/challenge-log.md']);
  });

  it('validates and saves teams, and will not delete one mid-task', async () => {
    const h = makeHarness({ turns: [] });
    h.engine.start();
    expect(h.engine.save({ name: 'Nobody', members: [], budgetUSDPerTask: 5, checkpoints: { askFirst: true, reviewBeforeChallenge: false, finalReview: true } })).toMatchObject({ ok: false });
    const saved = h.engine.save({ name: ' Duo ', members: [{ workerId: 'maya', role: ' Analyst ' }, { workerId: 'ade', role: '' }], budgetUSDPerTask: 5, checkpoints: { askFirst: true, reviewBeforeChallenge: false, finalReview: true } });
    if (!saved.ok) throw new Error(saved.error);
    expect(saved.team.name).toBe('Duo');
    expect(saved.team.members[0].role).toBe('Analyst');
    h.engine.brief(saved.team.id, 'x');
    expect(h.engine.remove(saved.team.id)).toMatchObject({ ok: false });
    h.engine.cancel(task(h).id);
    expect(h.engine.remove(saved.team.id)).toEqual({ ok: true });
    expect(h.engine.list()).toEqual({ teams: [], tasks: [] });
  });
});

describe('TeamEngine room', () => {
  const reviewTask = (status: TeamTask['status'] = 'review'): TeamTask => ({
    id: 'task-r',
    teamId: 'team-1',
    teamName: 'Discovery',
    brief: 'Translate supplier PDFs',
    title: 'Auto-translation',
    status,
    createdAt: 0,
    updatedAt: 0,
    stages: [],
    stageIndex: 0,
    spentUSD: 0,
    budgetUSD: 12,
    folder: '/data/team-files/task-r',
    files: [
      { name: '01-market-maya.md', author: 'Maya', at: 0 },
      { name: '01-tech-ade.md', author: 'Ade', at: 0 },
      { name: 'pack/PROPOSAL.md', author: 'Coordinator', at: 0 },
    ],
    pack: { summary: 'Build it.', files: ['pack/PROPOSAL.md'] },
  });
  const room = (opts: {
    turns?: string[];
    memberReplies?: string[];
    status?: TeamTask['status'];
    autoStart?: boolean;
    refusedOf?: (runId: string) => { tools: string[]; flowId: string } | null;
    allowTools?: (flowId: string, tools: string[]) => { ok: true } | { ok: false; error: string };
    /// The approved plan's stages, for tests that read its order.
    stages?: TeamTask['stages'];
  }) => {
    // Most room tests hold hand-offs for you, so each step can be seen.
    const checkpoints = { askFirst: true, reviewBeforeChallenge: false, finalReview: true, approveRoomWork: !opts.autoStart };
    const h = makeHarness({
      seedTeams: [team({ checkpoints })],
      seedTasks: [{ ...reviewTask(opts.status), ...(opts.stages ? { stages: opts.stages, stageIndex: opts.stages.length } : {}) }],
      turns: opts.turns,
      memberReplies: opts.memberReplies,
      refusedOf: opts.refusedOf,
      allowTools: opts.allowTools,
    });
    h.files.set('task-r/01-market-maya.md', 'Maya market notes');
    h.files.set('task-r/01-tech-ade.md', 'Ade tech notes');
    h.files.set('task-r/pack/PROPOSAL.md', '# Proposal v1');
    h.engine.start();
    return h;
  };
  const said = (h: ReturnType<typeof makeHarness>) =>
    (task(h).room?.messages ?? []).map((m) => `${m.speaker.kind === 'member' ? m.speaker.name : m.speaker.kind}${m.wrapUp ? '*' : ''}: ${m.text}`);

  it('routes a question, lets members answer and respond, then wraps up', async () => {
    const h = room({
      turns: ['<route>["Maya", "Ade"]</route>', 'Agreed: OCR first.'],
      memberReplies: ['Market says Spain first.', 'OCR is the hard part, Maya.', 'PASS', 'Ade is right about OCR.'],
    });
    expect(h.engine.addFiles('task-r', [{ id: 'f', mimeType: 'application/pdf', dataBase64: 'eA==', label: 'gap.pdf' }])).toEqual({ ok: true, names: ['attachments/gap.pdf'] });
    expect(h.engine.roomAsk('task-r', 'What is the riskiest part?')).toEqual({ ok: true });
    await flush();
    expect(said(h)).toEqual([
      'you: What is the riskiest part?',
      'Maya: Market says Spain first.',
      'Ade: OCR is the hard part, Maya.',
      'Ade: Ade is right about OCR.',
      'coordinator*: Agreed: OCR first.',
    ]);
    // Ade answers having read Maya, and each sees only its own pieces.
    expect(h.memberPrompts[1].prompt).toContain('Maya: Market says Spain first.');
    expect(h.memberPrompts[1].prompt).toContain('Ade tech notes');
    expect(h.memberPrompts[1].prompt).not.toContain('Maya market notes');
    expect(h.memberPrompts[2].prompt).toContain('reply with exactly: PASS');
    expect(task(h).room?.busy).toBeNull();
    expect(h.files.get('task-r/conversation.md')).toContain('OCR is the hard part');
  });

  it('saves what you attach and hands it to whoever answers', async () => {
    const h = room({ turns: [], memberReplies: ['That screenshot shows the old flow.'] });
    const shot = { id: 'a1', label: 'screen.png', mimeType: 'image/png', dataBase64: Buffer.from('PNG').toString('base64') };
    expect(h.engine.roomAsk('task-r', '@maya what is wrong here?', [shot])).toEqual({ ok: true });
    await flush();
    expect(h.files.get('task-r/attachments/screen.png')).toBe('PNG');
    expect(task(h).room?.messages[0].attachments).toEqual(['attachments/screen.png']);
    expect(h.memberPrompts[0].attachments).toEqual(['screen.png']);
    expect(h.memberPrompts[0].prompt).toContain('[attached: screen.png]');
  });

  it('lets the member you name answer, and needs no wrap-up for one voice', async () => {
    const h = room({ turns: ['<route>["Ade"]</route>'], memberReplies: ['Here is the pricing.'] });
    h.engine.roomAsk('task-r', '@maya what about pricing?');
    await flush();
    expect(said(h)).toEqual(['you: @maya what about pricing?', 'Maya: Here is the pricing.']);
    // Routed only to tell talk from work; the name you used wins.
    expect(h.turnMessages).toHaveLength(1);
    expect(h.turnMessages[0]).toContain('The user addressed Maya directly');
  });

  it('has the coordinator answer when the question is about the pack as a whole', async () => {
    const h = room({ turns: ['<route>[]</route>', 'The pack says build it.'] });
    h.engine.roomAsk('task-r', 'Summarise the verdict');
    await flush();
    expect(said(h)).toEqual(['you: Summarise the verdict', 'coordinator: The pack says build it.']);
  });

  it('folds the conversation into a new pack version and keeps the old one', async () => {
    const h = room({
      status: 'done',
      turns: ['<route>[]</route>', 'OCR matters.', '<summary>Now with OCR.</summary><file name="PROPOSAL.md"># Proposal v2</file>'],
    });
    expect(h.engine.updatePack('task-r')).toMatchObject({ ok: false });
    h.engine.roomAsk('task-r', 'What about scans?');
    await flush();
    expect(h.engine.updatePack('task-r')).toEqual({ ok: true });
    await flush();
    const t = task(h);
    expect(h.files.get('task-r/pack/PROPOSAL.md')).toBe('# Proposal v2\n');
    expect(h.files.get('task-r/pack-v1/PROPOSAL.md')).toBe('# Proposal v1');
    expect(t.pack).toMatchObject({ summary: 'Now with OCR.', version: 2 });
    expect(t.files.map((f) => f.name)).toContain('pack-v1/PROPOSAL.md');
    expect(t.status).toBe('review');
    // Only the file whose text moved counts as changed in this version.
    expect(t.pack?.changed).toEqual(['pack/PROPOSAL.md']);
    expect(h.engine.updatePack('task-r')).toMatchObject({ ok: false });
  });

  it('updates the pack with only the wrap-up changes you picked, even when nothing new was said', async () => {
    const h = room({
      status: 'done',
      turns: ['<summary>As before.</summary><file name="PROPOSAL.md"># Proposal v1</file>'],
    });
    expect(h.engine.updatePack('task-r', { changes: ['  Add the risk table. ', 42, ''] })).toEqual({ ok: true });
    await flush();
    expect(h.turnMessages.at(-1)).toContain("THE CHANGES THE USER PICKED FROM THE TEAM'S WRAP-UP\n- Add the risk table.\n");
    // Rewritten word for word: nothing in this version changed.
    expect(task(h).pack).toMatchObject({ version: 2, changed: [] });
  });

  it('puts files members made into the pack itself when you ask, rather than handing it off', async () => {
    const h = room({
      turns: [
        '<pack>Put Eli\'s restyled page in the pack.</pack>',
        '<summary>Now with the new page.</summary><include name="REPORT.html" from="maya/page.html"/><include name="GONE.html" from="files/x.html"/>',
      ],
    });
    h.files.set('task-r/files/maya/page.html', '<h1>New</h1>');
    task(h).files.push({ name: 'files/maya/page.html', author: 'Maya', at: 5 });
    h.engine.roomAsk('task-r', 'copy them into the pack');
    await flush();
    await flush();
    const t = task(h);
    expect(t.room!.messages.some((m) => m.handoff)).toBe(false);
    expect(h.commissions).toHaveLength(0);
    expect(h.turnMessages.at(-1)).toContain("WHAT THE USER JUST ASKED YOU TO DO TO THE PACK\nPut Eli's restyled page in the pack.");
    expect(h.turnMessages.at(-1)).toContain('- files/maya/page.html (Maya)');
    expect(h.files.get('task-r/pack/REPORT.html')).toBe('<h1>New</h1>');
    expect(t.pack).toMatchObject({ version: 2, files: ['pack/PROPOSAL.md', 'pack/REPORT.html'], changed: ['pack/REPORT.html'] });
    expect(t.files.find((f) => f.name === 'pack/REPORT.html')?.author).toBe('Maya');
    expect(t.room!.messages.at(-1)!.text).toContain('GONE.html (no file files/x.html in the shared folder)');
  });

  it('updates the pack in place from edits, keeping what it does not mention', async () => {
    const h = room({
      turns: [
        '<summary>Spain first.</summary><edit name="PROPOSAL.md"><find>v1</find><replace>v2, Spain first</replace></edit><edit name="PROPOSAL.md"><find>missing</find><replace>x</replace></edit>',
      ],
    });
    h.files.set('task-r/pack/RISKS.md', '# Risks');
    task(h).pack!.files.push('pack/RISKS.md');
    expect(h.engine.updatePack('task-r', { changes: ['Say Spain first.'] })).toEqual({ ok: true });
    await flush();
    const t = task(h);
    expect(h.turnMessages.at(-1)).toContain('Send ONLY what changes');
    expect(h.files.get('task-r/pack/PROPOSAL.md')).toBe('# Proposal v2, Spain first');
    expect(h.files.get('task-r/pack/RISKS.md')).toBe('# Risks');
    expect(t.pack).toMatchObject({ version: 2, files: ['pack/PROPOSAL.md', 'pack/RISKS.md'], changed: ['pack/PROPOSAL.md'] });
    expect(t.room!.messages.at(-1)!.text).toBe(
      "Updated the pack (version 2). Spain first. Couldn't make one change: PROPOSAL.md (the text it replaces was not found). Ask again to retry it.",
    );
  });

  it('refuses while the team is still working, and queues what you say while someone is answering', async () => {
    const h = room({ status: 'proposed', turns: [] });
    expect(h.engine.roomAsk('task-r', 'hi')).toMatchObject({ ok: false });
    const h2 = room({ turns: ['<route>["Maya"]</route>', '<route>["Maya"]</route>'] });
    h2.engine.roomAsk('task-r', 'one');
    expect(h2.engine.roomAsk('task-r', 'two')).toEqual({ ok: true, queued: true });
    expect(task(h2).room!.queue).toMatchObject([{ text: 'two' }]);
    await flush();
    await flush();
    // Once the first answer is in, the queued question goes in by itself.
    expect(task(h2).room!.queue ?? []).toHaveLength(0);
    expect(task(h2).room!.messages.filter((m) => m.speaker.kind === 'you').map((m) => m.text)).toEqual(['one', 'two']);
  });

  describe('handing off work', () => {
    const WORK = `<work>${JSON.stringify({
      title: 'Redo the designs on the console',
      assign: [{ name: 'Maya', ask: 'Redraw D-01 against the console billing UI.' }],
    })}</work>`;

    it('takes a request from someone else as feedback: nothing is proposed or started', async () => {
      const h = room({ turns: [WORK] });
      h.engine.roomAsk('task-r', 'Sam: can you do the redesign on the console', [], { feedback: true });
      await flush();
      const t = task(h);
      expect(t.room!.messages.some((m) => m.handoff)).toBe(false);
      expect(t.stages.some((s) => s.fromRoom)).toBe(false);
      expect(t.room!.messages.at(-1)).toMatchObject({ speaker: { kind: 'coordinator' }, text: expect.stringContaining('Noted as feedback, so nothing has started') });
      // The conversation keeps it, for when the pack is next updated.
      expect(t.room!.messages[0].text).toContain('Sam: can you do the redesign');
    });

    it('won’t rewrite the pack on someone else’s word either', async () => {
      const h = room({ turns: ['<pack>Put it all in the pack.</pack>'] });
      h.engine.roomAsk('task-r', 'Sam: update the pack', [], { feedback: true });
      await flush();
      expect(h.files.get('task-r/pack/PROPOSAL.md')).toBe('# Proposal v1');
      expect(task(h).room!.messages.at(-1)?.text).toContain('Noted as feedback');
    });

    it('keeps it feedback when it had to wait its turn', async () => {
      const h = room({ turns: [] });
      const t = task(h);
      t.room = { messages: [], busy: { speaker: 'Maya', since: 0 } };
      expect(h.engine.roomAsk('task-r', 'Sam: redo it', [], { feedback: true })).toEqual({ ok: true, queued: true });
      expect(task(h).room!.queue).toEqual([expect.objectContaining({ text: 'Sam: redo it', feedback: true })]);
    });

    it('turns a request to do something into a proposal, and runs it as a stage once started', async () => {
      const h = room({ turns: [WORK] });
      h.engine.roomAsk('task-r', '@maya can you do the redesign on the console');
      await flush();
      const proposal = task(h).room!.messages[1];
      expect(proposal.handoff).toMatchObject({ title: 'Redo the designs on the console', status: 'proposed' });
      expect(h.memberPrompts).toHaveLength(0);
      expect(h.commissions).toHaveLength(0);

      expect(h.engine.roomStartWork('task-r', proposal.id)).toEqual({ ok: true });
      await flush();
      let t = task(h);
      expect(t.status).toBe('running');
      expect(t.stages[0]).toMatchObject({ title: 'Redo the designs on the console', fromRoom: { messageId: proposal.id } });
      expect(t.room!.messages[1].handoff).toMatchObject({ status: 'started', stage: 0 });
      expect(h.commissions).toHaveLength(1);
      const prompt = h.commissions[0].prompt;
      expect(prompt).toContain('FOLLOW-UP WORK');
      expect(prompt).toContain('can you do the redesign on the console');
      expect(prompt).toContain('Redraw D-01 against the console billing UI.');
      expect(prompt).toContain('# Proposal v1');
      expect(prompt).toContain('/data/team-files/task-r/files/maya/');

      h.settle(h.commissions[0].id, 'done', 'Redrew D-01 with the credit banner.', [
        { name: 'designs/01-page.html', sourcePath: '/run/designs/01-page.html' },
      ]);
      await flush();
      t = task(h);
      expect(t.status).toBe('review');
      expect(h.files.get('task-r/files/maya/designs/01-page.html')).toBe('copied from /run/designs/01-page.html');
      const report = t.room!.messages.at(-1)!;
      expect(report).toMatchObject({ speaker: { kind: 'member', name: 'Maya' }, workReport: { stage: 0 } });
      expect(report.text).toContain('Redrew D-01 with the credit banner.');
      expect(report.text).toContain('`files/maya/designs/01-page.html`');

      // The pack update reads what the work produced.
      h.pushTurn('<summary>With the new designs.</summary><file name="PROPOSAL.md"># Proposal v2</file>');
      expect(h.engine.updatePack('task-r')).toEqual({ ok: true });
      await flush();
      expect(h.turnMessages.at(-1)).toContain('WORK MEMBERS DID SINCE');
      expect(h.turnMessages.at(-1)).toContain('Redrew D-01 with the credit banner.');
    });

    it('says when a member was refused a tool, and lets you allow it and run its part again', async () => {
      const both = `<work>${JSON.stringify({
        title: 'Read the workbooks',
        assign: [
          { name: 'Maya', ask: 'Read the budget workbook.' },
          { name: 'Ade', ask: 'Read the cost workbook.' },
        ],
      })}</work>`;
      const allowed: Array<[string, string[]]> = [];
      const h = room({
        turns: [both],
        refusedOf: () => ({ tools: ['Bash'], flowId: 'budget-plan' }),
        allowTools: (flowId, tools) => {
          allowed.push([flowId, tools]);
          return { ok: true };
        },
      });
      h.engine.roomAsk('task-r', 'everyone read the workbooks');
      await flush();
      h.engine.roomStartWork('task-r', task(h).room!.messages[1].id);
      await flush();
      for (const c of [...h.commissions]) h.settle(c.id, 'done', 'Could not open the workbook.');
      await flush();
      const reports = task(h).room!.messages.filter((m) => m.workReport);
      expect(reports).toHaveLength(2);
      // The coordinator reads the room as text: the reason is in it.
      expect(reports[0].text).toContain('Refused Bash');
      expect(reports[0].text).toContain('not a file-access problem');
      expect(reports[0].refused).toEqual({ tools: ['Bash'], flowId: 'budget-plan' });

      expect(h.engine.roomAllowTools('task-r', reports[0].id)).toEqual({ ok: true });
      expect(h.engine.roomAllowTools('task-r', reports[1].id)).toEqual({ ok: true });
      expect(allowed).toEqual([['budget-plan', ['Bash']], ['budget-plan', ['Bash']]]);
      const msgs = task(h).room!.messages;
      expect(msgs.filter((m) => m.refused?.allowed)).toHaveLength(2);
      // Both join one proposal to run that stage again, with their own asks.
      const rerun = msgs.filter((m) => m.handoff?.rerunOf !== undefined);
      expect(rerun).toHaveLength(1);
      expect(rerun[0].handoff).toMatchObject({ status: 'proposed', title: 'Read the workbooks' });
      expect(rerun[0].handoff!.assignments.map((a) => a.ask)).toEqual(['Read the budget workbook.', 'Read the cost workbook.']);
    });

    it('adds a member you allow to the re-run already going, instead of proposing it behind', async () => {
      const both = `<work>${JSON.stringify({
        title: 'Read the workbooks',
        assign: [
          { name: 'Maya', ask: 'Read the budget workbook.' },
          { name: 'Ade', ask: 'Read the cost workbook.' },
        ],
      })}</work>`;
      const h = room({ turns: [both], refusedOf: () => ({ tools: ['Bash'], flowId: 'budget-plan' }), allowTools: () => ({ ok: true }) });
      h.engine.roomAsk('task-r', 'everyone read the workbooks');
      await flush();
      h.engine.roomStartWork('task-r', task(h).room!.messages[1].id);
      await flush();
      for (const c of [...h.commissions]) h.settle(c.id, 'done', 'Could not open the workbook.');
      await flush();
      const [maya, ade] = task(h).room!.messages.filter((m) => m.workReport);

      h.engine.roomAllowTools('task-r', maya.id);
      const rerun = task(h).room!.messages.find((m) => m.handoff?.rerunOf !== undefined)!;
      expect(h.engine.roomStartWork('task-r', rerun.id)).toEqual({ ok: true });
      await flush();
      const before = h.commissions.length;

      expect(h.engine.roomAllowTools('task-r', ade.id)).toEqual({ ok: true });
      await flush();
      const t = task(h);
      expect(t.room!.messages.filter((m) => m.handoff?.rerunOf !== undefined)).toHaveLength(1);
      expect(t.stages[t.stageIndex].assignments.map((a) => a.workerName)).toEqual(['Maya', 'Ade']);
      expect(h.commissions).toHaveLength(before + 1);
      expect(h.commissions.at(-1)!.prompt).toContain('Read the cost workbook.');
      // Allowing the tool was the OK: both re-runs start with it approved.
      expect(h.commissions.slice(before - 1).map((c) => c.externalActionGrant)).toEqual([['bash'], ['bash']]);
    });

    describe('in steps', () => {
      const STEPPED = `<work>${JSON.stringify({
        title: 'Re-cost and rebuild the report',
        assign: [
          { name: 'Maya', ask: 'Rebuild the report from the new figures.', after: ['Ade'] },
          { name: 'Ade', ask: 'Re-cost the director swap.' },
        ],
      })}</work>`;
      const start = async (h: ReturnType<typeof room>) => {
        h.engine.roomAsk('task-r', 'swap the director and rebuild the report');
        await flush();
        const proposal = task(h).room!.messages[1];
        expect(h.engine.roomStartWork('task-r', proposal.id)).toEqual({ ok: true });
        await flush();
        return proposal;
      };

      it('runs a member after the one whose work it builds on, with their new files in hand', async () => {
        const h = room({ turns: [STEPPED] });
        const proposal = await start(h);
        let t = task(h);
        expect(proposal.text).toContain('Ade, then Maya');
        expect(t.stages.map((st) => [st.title, st.assignments.map((a) => a.workerName)])).toEqual([
          ['Re-cost and rebuild the report (1/2)', ['Ade']],
          ['Re-cost and rebuild the report (2/2)', ['Maya']],
        ]);
        expect(t.room!.messages[1].handoff).toMatchObject({ status: 'started', stage: 0, stages: [0, 1] });
        // Only the first step runs; it is told who builds on it.
        expect(h.commissions).toHaveLength(1);
        expect(h.commissions[0].prompt).toContain('step 1 of 2');
        expect(h.commissions[0].prompt).toContain('Maya builds on your work next');

        h.settle(h.commissions[0].id, 'done', 'Re-costed.', [{ name: 'costs.md', sourcePath: '/run/costs.md' }]);
        await flush();
        t = task(h);
        expect(t.status).toBe('running');
        expect(t.room!.messages.at(-1)).toMatchObject({ speaker: { name: 'Ade' }, workReport: { stage: 0 } });
        expect(h.commissions).toHaveLength(2);
        const second = h.commissions[1].prompt;
        expect(second).toContain('step 2 of 2');
        expect(second).toContain('/data/team-files/task-r/files/ade/costs.md');

        h.settle(h.commissions[1].id, 'done', 'Rebuilt.');
        await flush();
        t = task(h);
        expect(t.status).toBe('review');
        expect(t.room!.messages.filter((m) => m.workReport).map((m) => m.speaker.kind === 'member' && m.speaker.name)).toEqual(['Ade', 'Maya']);
      });

      it('follows the plan\'s order for the same people when the coordinator gave none', async () => {
        const planned = (title: string, workerId: string, workerName: string): TeamTask['stages'][number] => ({
          kind: 'contribute',
          title,
          assignments: [{ workerId, workerName, ask: 'x', status: 'done' }],
          status: 'done',
        });
        const flat = `<work>${JSON.stringify({
          title: 'Again',
          assign: [
            { name: 'Maya', ask: 'Compile.' },
            { name: 'Ade', ask: 'Research.' },
          ],
        })}</work>`;
        const h = room({ turns: [flat], stages: [planned('Research', 'ade', 'Ade'), planned('Compile', 'maya', 'Maya')] });
        h.engine.roomAsk('task-r', 'do it again');
        await flush();
        const handoff = task(h).room!.messages[1].handoff!;
        expect(handoff.assignments).toMatchObject([
          { workerName: 'Maya', after: ['ade'] },
          { workerName: 'Ade' },
        ]);
        expect(handoff.assignments[1].after).toBeUndefined();

        // "after": [] says they are independent: side by side.
        const apart = `<work>${JSON.stringify({
          title: 'Apart',
          assign: [
            { name: 'Maya', ask: 'Compile.', after: [] },
            { name: 'Ade', ask: 'Research.', after: [] },
          ],
        })}</work>`;
        const h2 = room({ turns: [apart], stages: [planned('Research', 'ade', 'Ade'), planned('Compile', 'maya', 'Maya')] });
        h2.engine.roomAsk('task-r', 'do it again');
        await flush();
        expect(task(h2).room!.messages[1].handoff!.assignments.every((a) => !a.after?.length)).toBe(true);
      });

      it('stops every step when you stop it, and skips steps with nothing to build on', async () => {
        const h = room({ turns: [STEPPED] });
        await start(h);
        expect(h.engine.cancel('task-r')).toEqual({ ok: true });
        let t = task(h);
        expect(t.status).toBe('review');
        expect(t.stages[1]).toMatchObject({ status: 'skipped' });
        expect(t.room!.messages.at(-1)!.text).toBe('Maya did not start their part: you stopped the work.');
        expect(h.commissions).toHaveLength(1);

        const h2 = room({ turns: [STEPPED] });
        await start(h2);
        h2.settle(h2.commissions[0].id, 'failed');
        await flush();
        t = task(h2);
        expect(t.status).toBe('review');
        expect(t.stages[1]).toMatchObject({ status: 'skipped' });
        expect(t.room!.messages.at(-1)!.text).toBe('Maya did not start their part: nothing came of the step before.');
        expect(h2.commissions).toHaveLength(1);
      });
    });

    it('keeps talking while the work runs, but holds new work until it reports back', async () => {
      const h = room({ turns: [WORK] });
      h.engine.roomAsk('task-r', 'redo the designs');
      await flush();
      h.engine.roomStartWork('task-r', task(h).room!.messages[1].id);
      await flush();

      h.pushTurn('<route>[]</route>');
      h.pushTurn('Maya is still on it; nothing back yet.');
      expect(h.engine.roomAsk('task-r', 'how is it going?')).toEqual({ ok: true });
      await flush();
      expect(h.turnMessages.at(-1)).toContain('RIGHT NOW: Maya is doing "Redo the designs on the console"');
      expect(task(h).room!.messages.at(-1)).toMatchObject({
        speaker: { kind: 'coordinator' },
        text: 'Maya is still on it; nothing back yet.',
      });
      expect(task(h).status).toBe('running');

      h.pushTurn(WORK);
      h.engine.roomAsk('task-r', 'and then redo the mobile one');
      await flush();
      const proposal = task(h).room!.messages.at(-1)!;
      expect(proposal.handoff?.status).toBe('proposed');
      expect(h.engine.roomStartWork('task-r', proposal.id)).toMatchObject({ ok: false });
      expect(h.engine.updatePack('task-r')).toMatchObject({ ok: false });
    });

    it('lets the team take a new task while work handed off from the room runs', async () => {
      const h = room({ turns: [WORK] });
      h.engine.roomAsk('task-r', 'redo the designs');
      await flush();
      h.engine.roomStartWork('task-r', task(h).room!.messages[1].id);
      await flush();
      const res = h.engine.brief('team-1', 'Next idea');
      expect(res).toMatchObject({ ok: true });
      const another = h.engine.brief('team-1', 'And another');
      expect(another.ok && another.task.status).toBe('queued');
    });

    it('can set a proposal aside', async () => {
      const h = room({ turns: [WORK] });
      h.engine.roomAsk('task-r', 'redo the designs');
      await flush();
      const id = task(h).room!.messages[1].id;
      expect(h.engine.roomDismissWork('task-r', id)).toEqual({ ok: true });
      expect(task(h).room!.messages[1].handoff!.status).toBe('dismissed');
      expect(h.engine.roomStartWork('task-r', id)).toMatchObject({ ok: false });
    });

    it('hands off what a member said they would do', async () => {
      const h = room({ turns: ['<route>["Maya"]</route>'], memberReplies: ['I would redraw D-01 first.'] });
      h.engine.roomAsk('task-r', 'could the designs use the console?');
      await flush();
      const answer = task(h).room!.messages[1];
      expect(h.engine.roomHandOff('task-r', answer.id)).toEqual({ ok: true });
      const proposal = task(h).room!.messages.at(-1)!;
      expect(proposal.handoff!.assignments[0]).toMatchObject({ workerId: 'maya' });
      expect(proposal.handoff!.assignments[0].ask).toContain('I would redraw D-01 first.');
      expect(proposal.handoff!.title).toBe('Could the designs use the console?');
    });

    it('holds hand-offs for you when the team never set the checkpoint', async () => {
      const checkpoints = { askFirst: true, reviewBeforeChallenge: false, finalReview: true };
      const h = makeHarness({ seedTeams: [team({ checkpoints })], seedTasks: [reviewTask()], turns: [WORK] });
      h.engine.start();
      h.engine.roomAsk('task-r', '@maya redo the designs on the console');
      await flush();
      expect(task(h).room!.messages[1].handoff?.status).toBe('proposed');
      expect(h.commissions).toHaveLength(0);
    });

    describe('without approving follow-up work', () => {
      it('never gives work from the room the grant, even when pieces work without asking', async () => {
        const checkpoints = { askFirst: true, reviewBeforeChallenge: false, finalReview: true, approveRoomWork: false };
        const h = makeHarness({ seedTeams: [team({ checkpoints, piecesAskFirst: false })], seedTasks: [reviewTask()], turns: [WORK] });
        h.engine.start();
        h.engine.roomAsk('task-r', '@maya redo the designs on the console');
        await flush();
        expect(h.commissions).toHaveLength(1);
        expect(h.commissions[0].allowExternalActions).toBeUndefined();
      });

      it('starts the work as soon as it is handed off', async () => {
        const h = room({ turns: [WORK], autoStart: true });
        h.engine.roomAsk('task-r', '@maya redo the designs on the console');
        await flush();
        const t = task(h);
        expect(t.room!.messages[1].handoff).toMatchObject({ status: 'started', stage: 0 });
        expect(t.room!.messages[1].text).toContain('Maya is on it');
        expect(t.status).toBe('running');
        expect(h.commissions).toHaveLength(1);
      });

      it('queues work asked for while other work runs, and starts it when that reports back', async () => {
        const h = room({ turns: [WORK], autoStart: true });
        h.engine.roomAsk('task-r', 'redo the designs');
        await flush();
        h.pushTurn(`<work>${JSON.stringify({ title: 'Redo the mobile one', assign: [{ name: 'Ade', ask: 'Mobile too.' }] })}</work>`);
        h.engine.roomAsk('task-r', 'and then redo the mobile one');
        await flush();
        const queued = task(h).room!.messages.at(-1)!;
        expect(queued.handoff?.status).toBe('queued');
        expect(queued.text).toContain('once "Redo the designs on the console" reports back');
        expect(h.commissions).toHaveLength(1);

        h.settle(h.commissions[0].id, 'done', 'Redrew D-01.');
        await flush();
        const t = task(h);
        expect(t.status).toBe('running');
        expect(t.stages.map((s) => s.title)).toEqual(['Redo the designs on the console', 'Redo the mobile one']);
        expect(t.room!.messages.find((m) => m.id === queued.id)!.handoff).toMatchObject({ status: 'started', stage: 1 });
        expect(h.commissions).toHaveLength(2);

        h.settle(h.commissions[1].id, 'done', 'Mobile done.');
        await flush();
        expect(task(h).status).toBe('review');
      });

      it('can take queued work back before it starts', async () => {
        const h = room({ turns: [WORK, WORK], autoStart: true });
        h.engine.roomAsk('task-r', 'redo the designs');
        await flush();
        h.engine.roomAsk('task-r', 'again');
        await flush();
        const queued = task(h).room!.messages.at(-1)!;
        expect(h.engine.roomDismissWork('task-r', queued.id)).toEqual({ ok: true });
        h.settle(h.commissions[0].id, 'done', 'Done.');
        await flush();
        expect(task(h).status).toBe('review');
        expect(h.commissions).toHaveLength(1);
      });

      it('holds queued work for you once you stop the work ahead of it', async () => {
        const h = room({ turns: [WORK, WORK], autoStart: true });
        h.engine.roomAsk('task-r', 'redo the designs');
        await flush();
        h.engine.roomAsk('task-r', 'again');
        await flush();
        const queued = task(h).room!.messages.at(-1)!;
        expect(h.engine.cancel('task-r')).toEqual({ ok: true });
        expect(task(h).status).toBe('review');
        expect(task(h).room!.messages.find((m) => m.id === queued.id)!.handoff!.status).toBe('proposed');
        expect(h.commissions).toHaveLength(1);
      });
    });

    it('stops the work, not the task, and says so in the room', async () => {
      const h = room({ turns: [WORK] });
      h.engine.roomAsk('task-r', 'redo the designs');
      await flush();
      h.engine.roomStartWork('task-r', task(h).room!.messages[1].id);
      await flush();
      expect(h.engine.cancel('task-r')).toEqual({ ok: true });
      const t = task(h);
      expect(t.status).toBe('review');
      expect(t.stages[0].status).toBe('failed');
      expect(t.room!.messages.at(-1)).toMatchObject({ failed: true, text: expect.stringContaining('You stopped it.') });
      expect(h.engine.roomAsk('task-r', 'ok, something else')).toEqual({ ok: true });
    });
  });
});

describe('TeamEngine hiring', () => {
  const HIRING_PLAN = `<team_plan>${JSON.stringify({
    title: 'Priced proposal',
    stages: [
      {
        kind: 'contribute',
        title: 'Market and price',
        assignments: [
          { member: 'Maya', ask: 'Market' },
          { member: 'Pricing analyst', ask: 'Price it' },
        ],
      },
      { kind: 'synthesize', title: 'Pack', ask: 'Write the pack' },
    ],
    hires: [{ name: 'Pricing analyst', role: 'Prices the offer', job: 'Builds pricing models.', why: 'Nobody prices.' }],
  })}</team_plan>`;
  const noQuestions = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };

  it('hires what the approved plan needs, puts them on the team, then runs', async () => {
    const h = makeHarness({
      seedTeams: [team({ checkpoints: noQuestions })],
      turns: [HIRING_PLAN],
      hire: () => ({ ok: true, worker: worker('pia', 'Pia') }),
    });
    h.engine.start();
    h.engine.brief('team-1', 'A priced proposal');
    await flush();
    expect(h.turnMessages[0]).toContain('HIRING: if the brief clearly needs');
    expect(task(h).status).toBe('proposed');
    expect(task(h).hires).toMatchObject([{ name: 'Pricing analyst', status: 'proposed' }]);

    h.engine.approve(task(h).id);
    await flush();
    expect(h.hireRequests).toEqual([
      { job: 'Builds pricing models.', role: 'Prices the offer', teamName: 'Discovery', teamId: 'team-1', purpose: undefined },
    ]);
    expect(task(h).hires?.[0]).toMatchObject({ status: 'hired', workerId: 'pia' });
    expect(task(h).stages[0].assignments[1]).toMatchObject({ workerId: 'pia', workerName: 'Pia' });
    expect(h.engine.list().teams[0].members.at(-1)).toEqual({ workerId: 'pia', role: 'Prices the offer' });
    expect(h.commissions.map((c) => c.workerId)).toEqual(['maya', 'pia']);
  });

  it('holds the plan when a hire fails, and can carry on without them', async () => {
    const h = makeHarness({
      seedTeams: [team({ checkpoints: noQuestions })],
      turns: [HIRING_PLAN],
      hire: () => ({ ok: false, error: 'drafter down' }),
    });
    h.engine.start();
    h.engine.brief('team-1', 'A priced proposal');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    expect(task(h).status).toBe('waiting');
    expect(task(h).waiting?.message).toContain('drafter down');
    expect(h.commissions).toHaveLength(0);

    expect(h.engine.retry(task(h).id).ok).toBe(true);
    await flush();
    expect(h.hireRequests).toHaveLength(2);
    expect(task(h).status).toBe('waiting');

    expect(h.engine.continueTask(task(h).id).ok).toBe(true);
    await flush();
    expect(task(h).hires).toBeUndefined();
    expect(task(h).stages[0].assignments.map((a) => a.workerId)).toEqual(['maya']);
    expect(h.commissions.map((c) => c.workerId)).toEqual(['maya']);
  });

  it('tells the coordinator it cannot hire when hiring is unavailable', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: noQuestions })], turns: [HIRING_PLAN, PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'A priced proposal');
    await flush();
    expect(h.turnMessages[0]).toContain('HIRING: not possible');
    // The hiring plan is refused and the retry plans with the team as is.
    expect(h.turnMessages[1]).toContain('cannot hire');
    expect(task(h).status).toBe('proposed');
    expect(task(h).hires).toBeUndefined();
  });

  it('suggests a roster from the crew and new hires', async () => {
    const h = makeHarness({
      turns: [
        `<team_roster>${JSON.stringify({
          name: 'Pricing',
          purpose: 'Prices things',
          note: 'Maya knows the market.',
          members: [
            { worker: 'maya', role: 'Market' },
            { worker: 'Nobody', role: 'x' },
            { hire: 'Builds pricing models. Loves spreadsheets.', role: '' },
          ],
        })}</team_roster>`,
      ],
    });
    const res = await h.engine.draftRoster({ brief: 'price our product' });
    expect(res).toEqual({
      ok: true,
      draft: {
        name: 'Pricing',
        purpose: 'Prices things',
        note: 'Maya knows the market.',
        members: [
          { kind: 'worker', workerId: 'maya', role: 'Market' },
          { kind: 'hire', job: 'Builds pricing models. Loves spreadsheets.', role: 'Builds pricing models' },
        ],
      },
    });
    expect(h.turnMessages[0]).toContain("- Rook [works in Acme] — Rook's job");
  });
});

describe('TeamEngine projects', () => {
  const noQuestions = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };

  it("runs every piece in the team's project and tells members it is not their usual one", async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: noQuestions, projectPath: '/code/overcli' })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'Ship the release candidate');
    await flush();
    expect(task(h).projectPath).toBe('/code/overcli');
    expect(h.turnMessages[0]).toContain('WORKS IN: the overcli project');
    h.engine.approve(task(h).id);
    await flush();
    expect(h.commissions.map((c) => c.projectPath)).toEqual(['/code/overcli', '/code/overcli']);
    expect(h.commissions[0].prompt).toContain('THE PROJECT: overcli — /code/overcli');
    expect(h.commissions[0].prompt).toContain('not Acme');
  });

  it('lets one brief work somewhere else, or in each member\'s own project', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: noQuestions, projectPath: '/code/overcli' })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'Ship overgit', [], '/code/overgit');
    expect(task(h).projectPath).toBe('/code/overgit');
    h.engine.cancel(task(h).id);
    h.engine.brief('team-1', 'Just research', [], null);
    expect(h.engine.list().tasks.find((t) => t.brief === 'Just research')?.projectPath).toBeUndefined();
    expect(h.engine.brief('team-1', 'x', [], '/gone').ok).toBe(false);
  });

  it("hires plan members into the task's project", async () => {
    const HIRING = `<team_plan>${JSON.stringify({
      stages: [{ kind: 'contribute', title: 'Cut it', assignments: [{ member: 'Release lead', ask: 'Cut the release' }] }],
      hires: [{ name: 'Release lead', role: 'Cuts releases', job: 'Cuts releases.', why: 'Nobody ships.' }],
    })}</team_plan>`;
    const h = makeHarness({
      seedTeams: [team({ checkpoints: noQuestions, projectPath: '/code/overcli' })],
      turns: [HIRING],
      hire: () => ({ ok: true, worker: { ...worker('rel', 'Rel'), projectPath: '/code/overcli' } }),
    });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    expect(h.hireRequests[0]).toMatchObject({ projectPath: '/code/overcli', projectName: 'overcli' });
    // Their piece runs where they live, so it carries no "not your usual project" note.
    const piece = h.commissions.find((c) => c.workerId === 'rel')!;
    expect(piece.projectPath).toBe('/code/overcli');
    expect(piece.prompt).not.toContain('THE PROJECT:');
  });

  it('shows the roster drafter where everyone works, and takes a project the brief names', async () => {
    const h = makeHarness({
      turns: [
        `<team_roster>${JSON.stringify({
          name: 'Release crew',
          purpose: 'Ships it',
          project: 'overcli',
          members: [{ worker: 'Maya', role: 'Checks' }, { hire: 'Cuts releases.', role: 'Release lead' }],
        })}</team_roster>`,
      ],
    });
    const res = await h.engine.draftRoster({ brief: 'release team for overcli' });
    expect(h.turnMessages[0]).toContain('- Maya [works in Acme]');
    expect(h.turnMessages[0]).toContain("THE USER'S PROJECTS: Acme, overcli, overgit");
    expect(res.ok && res.draft.projectPath).toBe('/code/overcli');
  });

  it('shows the roster drafter only the team\'s project when asked to', async () => {
    const h = makeHarness({
      turns: [
        `<team_roster>${JSON.stringify({
          name: 'Release crew',
          members: [{ hire: 'Checks releases.', role: 'Checker' }, { hire: 'Cuts releases.', role: 'Release lead' }],
        })}</team_roster>`,
      ],
    });
    await h.engine.draftRoster({
      brief: 'release team',
      current: { members: [], projectPath: '/code/overcli', ownProjectOnly: true },
    });
    expect(h.turnMessages[0]).toContain('nobody yet');
    expect(h.turnMessages[0]).not.toContain('Maya');
    expect(h.turnMessages[0]).toContain('only overcli people');
  });
});

describe('TeamEngine: a result that falls short', () => {
  const alone = { askFirst: false, approvePlan: false, reviewBeforeChallenge: false, finalReview: true };
  const ONE = `<team_plan>${JSON.stringify({ title: 'Count', stages: [{ kind: 'contribute', title: 'Count', assignments: [{ member: 'Maya', ask: 'Count' }] }, { kind: 'synthesize', title: 'Pack', ask: 'Write it' }] })}</team_plan>`;
  const short = (): TeamTask => ({ id: 't0', teamId: 'team-1', teamName: 'Discovery', brief: 'Count them', status: 'review', createdAt: 0, updatedAt: 0, stages: [], stageIndex: 0, spentUSD: 0, budgetUSD: 12, folder: '/f', files: [], pack: { summary: 'No.', files: [], outcome: 'failed', missing: 'Needs a script.' } });

  it('tries again as a fresh task that knows what went wrong, and settles the first', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: alone })], seedTasks: [short()], turns: [ONE] });
    h.engine.start();
    expect(h.engine.tryAgain('t0').ok).toBe(true);
    await flush();
    const all = h.engine.list().tasks;
    expect(all.find((t) => t.id === 't0')).toMatchObject({ status: 'done' });
    const next = all.find((t) => t.id !== 't0')!;
    expect(all.find((t) => t.id === 't0')!.retriedAs).toBe(next.id);
    expect(next.brief).toBe("Count them\n\nTHE LAST TRY FELL SHORT: Needs a script. Do it another way: don't repeat what didn't work.");
    expect(h.engine.tryAgain('t0').ok).toBe(false);
  });

  it('only tries again what fell short', () => {
    const fine = short();
    fine.pack!.outcome = 'delivered';
    const h = makeHarness({ seedTeams: [team({ checkpoints: alone })], seedTasks: [fine] });
    h.engine.start();
    expect(h.engine.tryAgain('t0')).toMatchObject({ ok: false });
  });
});

describe('TeamEngine without plan approval', () => {
  const alone = { askFirst: false, approvePlan: false, reviewBeforeChallenge: false, finalReview: true };
  const HIRING = PLAN.replace('"stages"', '"hires":[{"name":"Pricing analyst","role":"Prices","job":"Prices things.","why":"Nobody does."}],"stages"').replace('"member":"Ade"', '"member":"Pricing analyst"');

  it('starts the plan as soon as it is made, never asking', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: alone })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    expect(task(h)).toMatchObject({ status: 'running', selfStarted: true });
    expect(h.commissions.map((c) => c.workerId)).toEqual(['maya', 'ade']);
    expect(h.notified.map((n) => n.title)).not.toContain('Discovery has a plan');
  });

  it('never gives a plan nobody approved the grant to act outside', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: alone, piecesAskFirst: false })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    expect(h.commissions.map((c) => c.allowExternalActions)).toEqual([undefined, undefined]);
    expect(h.commissions.map((c) => c.planApproved)).toEqual([undefined, undefined]);
  });

  it('still waits for a plan that hires, and its approval counts', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: alone, piecesAskFirst: false })], turns: [HIRING], hire: () => ({ ok: true, worker: worker('pia', 'Pia') }) });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    expect(task(h).status).toBe('proposed');
    expect(h.hireRequests).toEqual([]);
    h.engine.approve(task(h).id);
    await flush();
    expect(h.commissions.map((c) => c.allowExternalActions)).toEqual([true, true]);
    expect(h.commissions.map((c) => c.planApproved)).toEqual([true, true]);
  });

  it('waits when the setting is turned back on while it plans', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: alone })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    const t = h.engine.list().teams[0];
    h.engine.save({ id: t.id, name: t.name, members: t.members, budgetUSDPerTask: 20, checkpoints: { ...alone, approvePlan: true } });
    await flush();
    expect(task(h).status).toBe('proposed');
  });
});

describe('TeamEngine piece permissions', () => {
  const noQuestions = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };
  const firstStage = async (overrides: Partial<Team>) => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: noQuestions, ...overrides })], turns: [PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    return h.commissions;
  };

  it("holds pieces to each member's own permissions by default", async () => {
    expect((await firstStage({})).map((c) => c.allowExternalActions)).toEqual([undefined, undefined]);
    expect((await firstStage({ piecesAskFirst: true })).map((c) => c.allowExternalActions)).toEqual([undefined, undefined]);
  });

  it('lets pieces of an approved plan work without asking only when you turn ask-first off', async () => {
    expect((await firstStage({ piecesAskFirst: false })).map((c) => c.allowExternalActions)).toEqual([true, true]);
  });

  it('saves a new team asking first, and keeps "ask first" off only when you turn it off', () => {
    const h = makeHarness();
    h.engine.start();
    const base = { members: [{ workerId: 'maya', role: '' }, { workerId: 'ade', role: '' }], budgetUSDPerTask: 5, checkpoints: noQuestions };
    const asks = h.engine.save({ ...base, name: 'Asks' });
    const free = h.engine.save({ ...base, name: 'Free', piecesAskFirst: false });
    if (!asks.ok || !free.ok) throw new Error('not saved');
    expect(asks.team.piecesAskFirst).toBeUndefined();
    expect(asks.team.checkpoints.approveRoomWork).toBe(true);
    expect(free.team.piecesAskFirst).toBe(false);
  });
});

describe('TeamEngine cancel', () => {
  const noQuestions = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };
  const start = () => {
    const h = makeHarness({
      seedTeams: [team({ checkpoints: noQuestions, projectPath: '/code/overcli' })],
      turns: [PLAN, PACK],
      code: { absorbs: ['ok', 'ok', 'ok'] },
    });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    return h;
  };

  it('stops the running pieces, and nothing they finish lands afterwards', async () => {
    const h = start();
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    expect(h.commissions).toHaveLength(2);
    expect(h.engine.cancel(task(h).id)).toEqual({ ok: true });
    expect(h.cancelledBatches).toEqual(h.commissions.map((c) => c.id));
    expect(task(h).stages[0].assignments.map((a) => a.status)).toEqual(['failed', 'failed']);

    // The runs report in after all: no files copied, no merge, no next stage.
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    const t = task(h);
    expect(t.status).toBe('cancelled');
    expect(h.codeCalls.filter((c) => c.startsWith('absorb'))).toEqual([]);
    expect(t.files.filter((f) => f.stage === 0)).toEqual([]);
    expect(h.commissions).toHaveLength(2);
  });

  it('commissions nothing more once cancelled mid-launch, and stops the piece in flight', async () => {
    const h = start();
    await flush();
    h.engine.approve(task(h).id);
    // The first commission is in flight; the second has not been asked for.
    h.engine.cancel(task(h).id);
    await flush();
    expect(h.commissions).toHaveLength(1);
    expect(h.cancelledBatches).toEqual([h.commissions[0].id]);
    expect(task(h).status).toBe('cancelled');
  });
});

describe('TeamEngine away', () => {
  const noQuestions = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };
  const start = async (away: { now: boolean }) => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: noQuestions })], turns: [PLAN], crewAway: () => away.now });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    return h;
  };

  it('holds the next stage while the crew is away, and starts it when you come back', async () => {
    const away = { now: true };
    const h = await start(away);
    expect(h.commissions).toHaveLength(0);
    expect(task(h)).toMatchObject({ status: 'waiting', waiting: { reason: 'away' } });

    away.now = false;
    h.engine.observeEvent({ type: 'workersAway', away: null });
    await flush();
    expect(task(h).status).toBe('running');
    expect(h.commissions).toHaveLength(2);
  });

  it('holds a stage that comes due while away, and lets you start one yourself', async () => {
    const away = { now: false };
    const h = await start(away);
    expect(h.commissions).toHaveLength(2);
    away.now = true;
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    // The challenge stage would start now; it waits instead.
    expect(h.commissions).toHaveLength(2);
    expect(task(h).waiting?.reason).toBe('away');

    expect(h.engine.continueTask(task(h).id)).toEqual({ ok: true });
    await flush();
    expect(h.commissions.map((c) => c.workerId)).toEqual(['maya', 'ade', 'rook']);
  });
});

describe('TeamEngine task branch', () => {
  const noQuestions = { askFirst: false, reviewBeforeChallenge: false, finalReview: true };
  const start = async (absorbs: Array<'ok' | 'conflict'>) => {
    const h = makeHarness({
      seedTeams: [team({ checkpoints: noQuestions, projectPath: '/code/overcli' })],
      turns: [PLAN, PACK],
      code: { absorbs },
    });
    h.engine.start();
    h.engine.brief('team-1', 'Ship it');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    return h;
  };

  it('cuts the branch when the plan is approved, and forks the pieces that share a stage off it', async () => {
    const h = await start(['ok', 'ok', 'ok']);
    expect(h.codeCalls[0]).toBe('open Teams proposal /code/overcli');
    expect(task(h).code?.branch).toBe('team/x');
    expect(h.commissions.map((c) => c.baseBranch)).toEqual(['team/x', 'team/x']);
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    expect(h.codeCalls.filter((c) => c.startsWith('absorb'))).toEqual(['absorb Maya: Market and shape', 'absorb Ade: Market and shape']);
    expect(h.commissions[2].workerId).toBe('rook');
  });

  it('runs a piece that has its stage to itself in the task branch\'s own worktree', async () => {
    const h = await start(['ok', 'ok', 'ok']);
    expect(h.commissions[0].adoptWorktrees).toBeUndefined();
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    const rook = h.commissions[2];
    expect(rook.baseBranch).toBeUndefined();
    expect(rook.adoptWorktrees).toEqual({
      branch: 'team/x',
      repos: task(h).code!.repos.map((r) => ({ name: r.name, projectPath: r.projectPath, worktreePath: r.worktreePath })),
    });
  });

  it('stops the stage on a conflict; Retry merges again, Continue drops it', async () => {
    const h = await start(['ok', 'conflict', 'ok']);
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    expect(task(h).status).toBe('waiting');
    expect(task(h).waiting?.message).toContain('conflict in README.md');
    expect(h.commissions).toHaveLength(2);

    expect(h.engine.retry(task(h).id).ok).toBe(true);
    await flush();
    // Resolved: the next stage starts from the merged branch.
    expect(h.commissions[2]).toMatchObject({ workerId: 'rook' });
  });

  it('can carry on without changes that would not merge, and land the branch at the end', async () => {
    const h = await start(['conflict', 'ok', 'ok']);
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    expect(task(h).status).toBe('waiting');
    expect(h.engine.continueTask(task(h).id).ok).toBe(true);
    await flush();
    h.settle(h.commissions[2].id, 'done', '1. High: too costly');
    await flush();
    expect(task(h).status).toBe('review');
    expect(h.engine.landCode(task(h).id, '/code/overcli')).toEqual({ ok: true, message: 'Merged' });
    expect(task(h).code?.repos[0].landed).toBe(true);
  });

  it('counts the commits each merge brings, and pushes the branch for a pull request', async () => {
    const h = await start(['ok', 'ok', 'ok']);
    expect(task(h).code?.repos[0].ahead).toBeUndefined();
    h.settle(h.commissions[0].id, 'done');
    h.settle(h.commissions[1].id, 'done');
    await flush();
    expect(task(h).code?.repos[0].ahead).toBe(2);

    expect(h.engine.pushCode(task(h).id, '/code/overcli')).toEqual({
      ok: true,
      message: 'Pushed',
      url: 'https://git.example/acme/overcli/pull-requests/new',
    });
    expect(task(h).code?.repos[0].pushed?.url).toBe('https://git.example/acme/overcli/pull-requests/new');
    expect(h.engine.pushCode(task(h).id, '/elsewhere')).toEqual({ ok: false, error: 'That repo is not part of this task.' });
  });

  it('gives a task with no project no branch', async () => {
    const h = makeHarness({ seedTeams: [team({ checkpoints: noQuestions })], turns: [PLAN], code: { absorbs: [] } });
    h.engine.start();
    h.engine.brief('team-1', 'Research only');
    await flush();
    h.engine.approve(task(h).id);
    await flush();
    expect(task(h).code).toBeUndefined();
    expect(h.commissions[0].baseBranch).toBeUndefined();
  });
});

describe('what a team knows', () => {
  const KNOWN = '<summary>Roadmap and owners.</summary><file name="TEAM_KNOWLEDGE.md"># Roadmap\nQ1: acme exports (ACME-12, owner Maya).</file>';

  it('learns from every member, then the coordinator writes it up, with nothing to approve or review', async () => {
    const h = makeHarness({ seedTeams: [team()], turns: [KNOWN] });
    h.engine.start();
    expect(h.engine.learn('team-1').ok).toBe(true);
    await flush();
    const t = task(h);
    expect(t).toMatchObject({ kind: 'learn', status: 'running', title: 'What Discovery knows', budgetUSD: 10 });
    expect(h.commissions.map((c) => c.workerId)).toEqual(['maya', 'ade', 'rook']);
    expect(h.engine.list().teams[0].knowledge?.status).toBe('learning');
    // A second pass while one runs is refused.
    expect(h.engine.learn('team-1').ok).toBe(false);
    for (const c of h.commissions) h.settle(c.id, 'done', 'What I found');
    await flush();
    expect(task(h).status).toBe('done');
    expect(h.engine.list().teams[0].knowledge).toMatchObject({ status: 'ready', body: '# Roadmap\nQ1: acme exports (ACME-12, owner Maya).' });
  });

  it('stays on the bench while a member is paused: nothing starts, and it says why', async () => {
    const h = makeHarness({ seedTeams: [team()], turns: [KNOWN] });
    h.engine.start();
    h.crew[1].enabled = false;
    const learn = h.engine.learn('team-1');
    expect(learn).toMatchObject({ ok: false });
    expect(!learn.ok && learn.error).toBe('Discovery is on the bench: Ade is paused, so this can\'t start. Resume Ade or take Ade off the team, then try again.');
    expect(h.engine.brief('team-1', 'Write the proposal')).toMatchObject({ ok: false });
    await flush();
    expect(h.commissions).toEqual([]);
    expect(h.engine.list().tasks).toEqual([]);
    // Back from the bench: it learns.
    h.crew[1].enabled = true;
    expect(h.engine.learn('team-1').ok).toBe(true);
  });

  it('saves a team of one, and plans and runs its work', async () => {
    const h = makeHarness({
      turns: [`<team_plan>${JSON.stringify({ title: 'Design', deliverables: ['DESIGN.md'], stages: [{ kind: 'contribute', title: 'Draft the design', assignments: [{ member: 'Maya', ask: 'Draft it' }] }, { kind: 'synthesize', title: 'Pack' }] })}</team_plan>`],
    });
    h.engine.start();
    const saved = h.engine.save({ name: 'Solo', members: [{ workerId: 'maya', role: 'Architect' }], budgetUSDPerTask: 5, checkpoints: { askFirst: false, reviewBeforeChallenge: false, finalReview: true } });
    if (!saved.ok) throw new Error(saved.error);
    const asked = h.engine.brief(saved.team.id, 'Design the queue');
    if (!asked.ok) throw new Error(asked.error);
    await flush();
    expect(task(h)).toMatchObject({ status: 'proposed', title: 'Design' });
    expect(h.engine.approve(asked.task.id)).toEqual({ ok: true });
    await flush();
    expect(task(h).status).toBe('running');
    expect(task(h).stages[0].assignments.map((a) => a.workerName)).toEqual(['Maya']);
  });

  it('lets a team of one debate its pack, with no one to answer but itself', async () => {
    const seeded: TeamTask = {
      id: 'task-solo',
      teamId: 'team-1',
      teamName: 'Discovery',
      brief: 'x',
      status: 'review',
      createdAt: 0,
      updatedAt: 0,
      stages: [],
      stageIndex: 0,
      spentUSD: 0,
      budgetUSD: 12,
      folder: '/data/team-files/task-solo',
      files: [],
      pack: { summary: 'The design.', files: ['pack/DESIGN.md'] },
    };
    const h = makeHarness({
      seedTeams: [team({ members: [{ workerId: 'maya', role: 'Architect' }] })],
      seedTasks: [seeded],
      turns: ['<route>["Maya"]</route>', 'Agreed: use a queue.'],
      memberReplies: ['Use a queue here.', 'PASS'],
    });
    h.files.set('task-solo/pack/DESIGN.md', '# Design');
    h.engine.start();
    expect(h.engine.roomAsk('task-solo', 'Should this be a queue?')).toEqual({ ok: true });
    await flush();
    const room = task(h).room!;
    expect(room.busy).toBeNull();
    expect(room.messages.map((m) => m.text)).toContain('Use a queue here.');
  });

  it('answers “what have you made?” from its own records, without running anything', async () => {
    const past = (id: string, over: Partial<TeamTask>): TeamTask => ({
      id,
      teamId: 'team-1',
      teamName: 'Discovery',
      brief: id,
      status: 'done',
      createdAt: 0,
      updatedAt: 0,
      finishedAt: 1_000,
      stages: [],
      stageIndex: 0,
      spentUSD: 0,
      budgetUSD: 12,
      folder: `/data/team-files/${id}`,
      files: [],
      ...over,
    });
    const h = makeHarness({
      seedTeams: [team()],
      seedTasks: [
        past('brief', { title: 'Brief for offline mode', pack: { summary: 'Offline mode, first release.', files: ['pack/brief-offline.md'] } }),
        past('elsewhere', { teamId: 'team-2', title: 'Another team’s brief', pack: { summary: 'Theirs.', files: [] } }),
      ],
      turns: ['<team_answer>One so far: **Brief for offline mode**.</team_answer>'],
    });
    h.engine.start();
    const asked = h.engine.brief('team-1', 'which briefs have been produced?');
    if (!asked.ok) throw new Error(asked.error);
    await flush();
    expect(h.turnMessages[0]).toContain('WHAT THE TEAM HAS PRODUCED');
    expect(h.turnMessages[0]).toContain('Brief for offline mode · delivered · files: brief-offline.md · Offline mode, first release.');
    expect(h.turnMessages[0]).not.toContain('Another team’s brief');
    expect(h.turnMessages[0]).toContain('what the team has produced already answers this');
    expect(h.engine.list().tasks.find((t) => t.id === asked.task.id)).toMatchObject({ status: 'done', answered: true });
  });

  it('answers straight from what it knows, files the answer, and can ask it again as work', async () => {
    const knows = { status: 'ready' as const, body: 'Q1: acme exports.', updatedAt: 1 };
    const h = makeHarness({ seedTeams: [team({ knowledge: knows })], turns: ['<team_answer>Next is **acme exports** (Q1).</team_answer>', PLAN] });
    h.engine.start();
    h.engine.brief('team-1', 'what is next on the roadmap');
    await flush();
    const t = task(h);
    expect(t).toMatchObject({ status: 'done', answered: true, pack: { summary: 'Next is **acme exports** (Q1).', files: ['pack/answer.md'] } });
    // It started from what the team knows, and the folder has a copy.
    expect(h.turnMessages[0]).toContain('WHAT THE TEAM KNOWS');
    expect(h.turnMessages[0]).toContain('Q1: acme exports.');
    expect(h.files.get(`${t.id}/team-knowledge.md`)).toContain('Q1: acme exports.');
    expect(h.engine.planAsTask(t.id).ok).toBe(true);
    await flush();
    const again = h.engine.list().tasks.find((x) => x.id !== t.id)!;
    expect(again).toMatchObject({ forcePlan: true, status: 'proposed' });
    expect(h.turnMessages[1]).not.toContain('<team_answer>');
  });

  it('keeps what it knows when the team is edited, and when a refresh is stopped', async () => {
    const knows = { status: 'ready' as const, body: 'Q1: acme exports.', updatedAt: 1 };
    const h = makeHarness({ seedTeams: [team({ knowledge: knows })] });
    h.engine.start();
    const t0 = h.engine.list().teams[0];
    expect(h.engine.save({ ...t0, name: "Discovery Two" } as never).ok).toBe(true);
    expect(h.engine.list().teams[0].knowledge?.body).toBe('Q1: acme exports.');
    const res = h.engine.learn('team-1');
    expect(res.ok).toBe(true);
    await flush();
    h.engine.cancel(task(h).id);
    expect(h.engine.list().teams[0].knowledge).toMatchObject({ status: 'ready', body: 'Q1: acme exports.', error: "The last refresh didn't finish: You stopped it." });
  });

  it('refreshes a week-old brief when the team is idle, unless set to only when asked, and not twice a day', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const stale = { status: 'ready' as const, body: 'Q1: acme exports.', updatedAt: 1 };
    const h = makeHarness({ seedTeams: [team({ knowledge: stale }), team({ id: 'team-2', name: 'Quiet', knowledge: stale, knowledgeRefresh: 'off' })] });
    h.engine.start();
    expect(h.engine.refreshDue(1 + week - 1)).toEqual([]);
    expect(h.engine.refreshDue(1 + week)).toEqual(['team-1']);
    // Busy learning now: not again.
    expect(h.engine.refreshDue(1 + week + 1)).toEqual([]);
    await flush();
    h.engine.cancel(h.engine.list().tasks[0].id);
    // Stopped, so it still knows the old brief; tried today, so not until tomorrow.
    expect(h.engine.refreshDue(1 + week + 60_000)).toEqual([]);
    expect(h.engine.refreshDue(1 + week + 24 * 60 * 60 * 1000 + 1)).toEqual(['team-1']);
    expect(h.engine.setKnowledgeRefresh('team-1', 'off').ok).toBe(true);
    expect(h.engine.list().teams.find((t) => t.id === 'team-1')?.knowledgeRefresh).toBe('off');
  });

  it('refreshes a day-old brief for a team set to daily', () => {
    const day = 24 * 60 * 60 * 1000;
    const known = { status: 'ready' as const, body: 'Q1: acme exports.', updatedAt: 1 };
    const h = makeHarness({ seedTeams: [team({ knowledge: known, knowledgeRefresh: 'daily' }), team({ id: 'team-2', name: 'Weekly', knowledge: known })] });
    h.engine.start();
    expect(h.engine.refreshDue(1 + day - 1)).toEqual([]);
    expect(h.engine.refreshDue(1 + day)).toEqual(['team-1']);
  });
});

describe('TeamEngine continueAsNew', () => {
  const sprawled = (status: TeamTask['status'] = 'done'): TeamTask => ({
    id: 'task-old',
    teamId: 'team-1',
    teamName: 'Discovery',
    brief: 'Plan the year',
    title: 'Break-even plan',
    status,
    createdAt: 0,
    updatedAt: 0,
    stages: [
      { kind: 'synthesize', title: 'Pack', assignments: [], status: 'done' },
      {
        kind: 'contribute',
        title: 'Rebuild the plan',
        assignments: [{ workerId: 'ade', workerName: 'Ade', ask: 'Rebuild', status: 'failed' }],
        status: 'failed',
        fromRoom: { messageId: 'm1', exchange: 0 },
      },
    ],
    stageIndex: 2,
    spentUSD: 0,
    budgetUSD: 12,
    folder: '/data/team-files/task-old',
    files: [
      { name: 'brief.md', author: 'You', at: 0 },
      { name: 'findings.md', author: 'Maya', at: 0 },
      { name: 'pack/PROPOSAL.md', author: 'Coordinator', at: 0 },
    ],
    pack: { summary: 'Cut costs.', files: ['pack/PROPOSAL.md'], version: 6 },
    room: { messages: [{ id: 'm0', speaker: { kind: 'you' }, text: 'Rebuild it', at: 0, exchange: 0 }] },
  });

  it('starts a fresh run with the pack and folder under earlier/, and links the two', async () => {
    const h = makeHarness({ seedTeams: [team()], seedTasks: [sprawled()], turns: [PLAN] });
    h.files.set('task-old/brief.md', '# Brief');
    h.files.set('task-old/findings.md', 'Maya found savings');
    h.files.set('task-old/pack/PROPOSAL.md', '# Proposal v6');
    h.engine.start();

    const res = h.engine.continueAsNew('task-old', 'Now the hiring plan', { conversation: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    await flush();

    const fresh = h.engine.list().tasks.find((t) => t.id === res.task.id)!;
    expect(fresh.continuesFrom).toEqual({
      taskId: 'task-old',
      title: 'Break-even plan',
      packVersion: 6,
      stages: 2,
      open: ['Rebuild the plan'],
      conversation: true,
    });
    expect(h.files.get(`${fresh.id}/earlier/pack/PROPOSAL.md`)).toBe('# Proposal v6');
    expect(h.files.get(`${fresh.id}/earlier/findings.md`)).toBe('Maya found savings');
    expect(h.files.get(`${fresh.id}/earlier/conversation.md`)).toContain('Rebuild it');
    expect(h.files.get(`${fresh.id}/brief.md`)).toContain('## Continues');
    expect(h.turnMessages[0]).toContain('THIS CONTINUES AN EARLIER TASK: "Break-even plan"');
    expect(h.turnMessages[0]).toContain('- Rebuild the plan');

    const old = h.engine.list().tasks.find((t) => t.id === 'task-old')!;
    expect(old.continuedAs?.taskId).toBe(fresh.id);
    expect(h.engine.continueAsNew('task-old', 'again')).toEqual({ ok: false, error: 'This task was already continued in a new run.' });
    // The old room takes nothing more: it all goes to the new task.
    const there = { ok: false, error: 'This task continued in a new run. Ask there.' };
    expect(h.engine.roomAsk('task-old', 'one more thing')).toEqual(there);
    expect(h.engine.roomContinue('task-old')).toEqual(there);
    expect(h.engine.updatePack('task-old')).toEqual(there);
  });

  it('leaves the conversation behind unless asked', async () => {
    const h = makeHarness({ seedTeams: [team()], seedTasks: [sprawled()], turns: [PLAN] });
    h.engine.start();
    const res = h.engine.continueAsNew('task-old', '');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    await flush();
    expect(res.task.brief).toBe('Carry on from Pack v6.');
    expect(res.task.continuesFrom?.conversation).toBe(false);
    expect(h.files.has(`${res.task.id}/earlier/conversation.md`)).toBe(false);
  });

  it('refuses a task with no pack yet', () => {
    const h = makeHarness({ seedTeams: [team()], seedTasks: [{ ...sprawled(), pack: undefined }] });
    h.engine.start();
    expect(h.engine.continueAsNew('task-old', 'next')).toEqual({ ok: false, error: 'Only a task with a pack can be continued.' });
  });
});

describe('TeamEngine room interrupted by a restart', () => {
  const busyTask = (doing?: 'pack'): TeamTask => ({
    id: 'task-i',
    teamId: 'team-1',
    teamName: 'Discovery',
    brief: 'b',
    status: 'review',
    createdAt: 0,
    updatedAt: 0,
    stages: [],
    stageIndex: 0,
    spentUSD: 0,
    budgetUSD: 12,
    folder: '/data/team-files/task-i',
    files: [],
    pack: { summary: 's', files: [] },
    room: {
      messages: [{ id: 'q', speaker: { kind: 'you' }, text: 'Fold it in', at: 0, exchange: 0 }],
      busy: { speaker: 'Coordinator', since: 0, ...(doing ? { doing } : {}) },
    },
  });

  it('says a pack update was cut short, and offers it again', () => {
    const h = makeHarness({ seedTeams: [team()], seedTasks: [busyTask('pack')] });
    h.engine.start();
    const last = task(h).room!.messages.at(-1)!;
    expect(last).toMatchObject({ text: 'Updating the pack was interrupted when Overcli closed.', failed: true, retry: 'pack' });
    expect(task(h).room!.busy).toBeNull();
  });

  it('offers a cut-short answer as the question again', () => {
    const h = makeHarness({ seedTeams: [team()], seedTasks: [busyTask()] });
    h.engine.start();
    expect(task(h).room!.messages.at(-1)).toMatchObject({ text: 'Interrupted when Overcli closed — ask again.', retry: 'ask' });
  });
});
