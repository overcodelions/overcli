import { describe, expect, it, vi } from 'vitest';

// The store persists to <userData>/orchestrations via electron's app.getPath.
// Stub the store module so the engine runs without electron/fs.
vi.mock('./orchestrationsStore', () => ({
  saveOrchestration: vi.fn(),
  loadAllOrchestrations: vi.fn(() => []),
  deleteOrchestration: vi.fn(),
}));
// `captureLandingCommit` shells out to record the commit an item landed on.
// The fake runs here have no repo behind them, so resolve every rev to a
// fixed sha; the one test that cares overrides this per-call.
vi.mock('../git', () => ({
  runGitAsync: vi.fn(async () => ({ stdout: `${'a'.repeat(40)}\n`, stderr: '', exitCode: 0 })),
}));
// Health probing executes backend binaries — stub it so propose()'s backend
// pick is deterministic (not exercised here, but keeps imports cheap).
vi.mock('../health', () => ({
  probeBackendHealth: async () => ({ kind: 'ready' }),
  healthyBackends: async () => new Set(['claude', 'codex', 'gemini', 'copilot', 'ollama']),
}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workerFilesDir } from './workerFiles';

import { runGitAsync } from '../git';
import { loadAllOrchestrations, saveOrchestration } from './orchestrationsStore';
import { OrchestratorImpl, type BatchLauncher } from './orchestrator';
import type { FlowRun } from '../../shared/flows/schema';

/// A fake launcher that records start calls and lets the test drive each
/// child run to a terminal state by hand — modelling the runtime's async
/// completion without spawning anything.
///
/// `producerReply` stands in for the producer turn's output — supply it when
/// the test exercises propose/park, which are the only paths that reach the
/// runner.
function makeHarness(opts: {
  producerReply?: string;
  launchPolicy?: { unattended?: boolean; unattendedAllowedTools?: string[]; keepQueue?: boolean };
  preferredBackend?: 'claude' | 'codex' | 'gemini' | 'copilot' | 'ollama';
  /// Make `forkBatchWorktrees` fail with this error.
  forkError?: string;
  /// Child runs stop for your OK inside startRun, as a worker run whose
  /// first step reaches outside does — reporting it before the id is back.
  startPaused?: boolean;
} = {}) {
  const runs = new Map<string, FlowRun>();
  let counter = 0;
  const started: Array<{
    runId: string;
    prompt: string;
    flowId: string;
    runIn?: string;
    baseBranch?: string;
    worktreeName?: string;
    adoptWorktrees?: unknown;
    mergeWhenBehind?: boolean;
    mergeRepos?: string[];
    workerId?: string;
    workerName?: string;
    onlyReads?: boolean;
    allowExternalActions?: boolean;
    chrome?: boolean;
    unattended?: boolean;
    unattendedAllowedTools?: string[];
  }> = [];

  const emitted: any[] = [];
  /// Every args object the producer handed to runner.oneShot, so a test can
  /// assert how the turn was budgeted.
  const oneShotCalls: any[] = [];
  let observer: ((run: FlowRun) => void) | null = null;

  /// Run ids the engine asked to hold / release, in order.
  const holds: string[] = [];
  const releases: string[] = [];
  /// Every `forkBatchWorktrees` call, with the real temp folder it made — the
  /// engine checks that a shared batch's worktree still exists on disk.
  const forks: Array<{ name: string; baseBranch?: string; dir: string }> = [];
  const launcher: BatchLauncher = {
    async startRun(args) {
      const runId = `run-${++counter}`;
      const run = {
        id: runId,
        flowId: args.flowId,
        userPrompt: args.userPrompt,
        state: opts.startPaused
          ? { kind: 'paused', nextStepId: 's1', reason: 'externalAction' }
          : { kind: 'running', currentStepId: 's1' },
        branchName: `agent/${runId}`,
        projectPath: `/wt/${runId}`,
        parentOrchestrationId: args.parentOrchestrationId,
      } as unknown as FlowRun;
      runs.set(runId, run);
      if (opts.startPaused) observer?.(run);
      started.push({
        runId,
        prompt: args.userPrompt,
        flowId: args.flowId,
        runIn: args.runIn,
        baseBranch: args.baseBranch,
        worktreeName: args.worktreeName,
        adoptWorktrees: args.adoptWorktrees,
        mergeWhenBehind: args.mergeWhenBehind,
        mergeRepos: args.mergeRepos,
        workerId: args.workerId,
        workerName: args.workerName,
        onlyReads: args.onlyReads,
        allowExternalActions: args.allowExternalActions,
        chrome: args.chrome,
        unattended: args.unattended,
        unattendedAllowedTools: args.unattendedAllowedTools,
      });
      return { ok: true, runId };
    },
    abortRun({ runId }) {
      const run = runs.get(runId);
      if (run) {
        (run as any).state = { kind: 'aborted' };
        observer?.(run);
      }
      return { ok: true };
    },
    getRun(runId) {
      return runs.get(runId) ?? null;
    },
    holdRun({ runId }) {
      holds.push(runId);
      const run = runs.get(runId);
      if (run?.state.kind === 'running') (run as any).holdRequested = true;
      return { ok: true };
    },
    async forkBatchWorktrees(args) {
      if (opts.forkError) return { ok: false, error: opts.forkError };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-orch-shared-'));
      forks.push({ name: args.name, baseBranch: args.baseBranch, dir });
      return {
        ok: true,
        worktrees: {
          branch: `agent/${args.name}`,
          repos: [{ name: 'proj', projectPath: args.projectPath, worktreePath: dir }],
          batch: args.baseBranch ? { baseBranch: args.baseBranch } : {},
        },
      };
    },
    // Mirrors the runtime: withdraw a pending hold, and continue a run the
    // hold already stopped — but nothing paused for another reason.
    releaseHold({ runId }) {
      releases.push(runId);
      const run = runs.get(runId);
      if (!run) return { ok: false, error: 'no run' };
      delete (run as any).holdRequested;
      if (run.state.kind === 'paused' && run.state.reason === 'held') {
        (run as any).state = { kind: 'running', currentStepId: run.state.nextStepId };
        observer?.(run);
      }
      return { ok: true };
    },
  };

  const engine = new OrchestratorImpl(
    // runner — unused by the dispatch path, stubbed for the producer path.
    {
      oneShot: async (a: any) => {
        oneShotCalls.push(a);
        return { ok: true, text: opts.producerReply ?? '<candidates>[]</candidates>' };
      },
    } as any,
    launcher,
    (e) => emitted.push(e),
    () => [{ id: 'p', name: 'proj', path: '/proj' } as any],
    () => ({
      backendPaths: {},
      disabledBackends: {},
      preferredBackend: opts.preferredBackend ?? 'claude',
    }) as any,
    opts.launchPolicy,
  );
  // The runtime calls the observer on every run update; wire the fake to it.
  observer = (run) => engine.onRunUpdate(run);

  // onRunUpdate fires pump() fire-and-forget (`void this.pump()`), which
  // awaits the async startRun. Flush microtasks so the follow-on launch has
  // landed before the test asserts.
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  const finish = async (runId: string, kind: 'done' | 'aborted' = 'done') => {
    const run = runs.get(runId);
    if (!run) throw new Error(`no run ${runId}`);
    (run as any).state = kind === 'done' ? { kind: 'done', success: true } : { kind: 'aborted' };
    observer!(run);
    await flush();
  };
  /// Drive a run to an arbitrary non-terminal state (paused / running-again).
  const transition = async (runId: string, state: any) => {
    const run = runs.get(runId);
    if (!run) throw new Error(`no run ${runId}`);
    (run as any).state = state;
    observer!(run);
    await flush();
  };

  return { engine, launcher, started, runs, finish, transition, emitted, oneShotCalls, flush, holds, releases, forks };
}

describe('worker answer turns', () => {
  const args = { projectPath: '/proj', prompt: 'plan', flowId: 'f', runIn: 'cwd' as const, maxConcurrent: 1 };

  it('names the worker of a turn while it runs, so tools it calls can say who asked', async () => {
    const h = makeHarness();
    let during: string | undefined;
    const inner = (h.engine as any).runner.oneShot;
    (h.engine as any).runner.oneShot = async (a: any) => {
      during = h.engine.workerForTurn(a.conversationId);
      return inner(a);
    };
    await h.engine.parkProposal({ ...args, origin: { kind: 'worker', workerId: 'w-1', workerName: 'Ada' } as any });
    const conv = h.oneShotCalls[0].conversationId;
    expect(conv).toBeTruthy();
    expect(during).toBe('w-1');
    expect(h.engine.workerForTurn(conv)).toBeUndefined();
  });

  it('keeps the desk conversation it was given', async () => {
    const h = makeHarness();
    await h.engine.parkProposal({ ...args, conversationId: 'desk-1' as any, origin: { kind: 'worker', workerId: 'w-1', workerName: 'Ada' } as any });
    expect(h.oneShotCalls[0].conversationId).toBe('desk-1');
  });

  it('mints no conversation for a turn that is not a worker\'s', async () => {
    const h = makeHarness();
    await h.engine.parkProposal(args);
    expect(h.oneShotCalls[0].conversationId).toBeUndefined();
  });
});

describe('producer permissions', () => {
  const args = { projectPath: '/proj', prompt: 'plan', flowId: 'f', runIn: 'cwd' as const, maxConcurrent: 1 };

  it('uses the launch policy for producer calls', async () => {
    const interactive = makeHarness({ launchPolicy: { unattended: false } });
    await interactive.engine.parkProposal(args);
    expect(interactive.oneShotCalls[0]).toMatchObject({ permissionMode: 'default', enabledTools: undefined });

    const deny = makeHarness({ launchPolicy: { unattended: true, unattendedAllowedTools: [] } });
    await deny.engine.parkProposal(args);
    expect(deny.oneShotCalls[0]).toMatchObject({ permissionMode: 'acceptEdits', enabledTools: [] });

    const listed = makeHarness({ launchPolicy: { unattended: true, unattendedAllowedTools: ['Read'] } });
    await listed.engine.parkProposal(args);
    expect(listed.oneShotCalls[0]).toMatchObject({ permissionMode: 'acceptEdits', enabledTools: ['Read'] });
  });

  // A desktop planner with a live Slack connector posted the brief itself
  // instead of proposing the run that posts it. Its turn must ask, and be told no.
  it('keeps a desktop planning turn to reads: a send is refused, a lookup is not', async () => {
    const h = makeHarness({ launchPolicy: { unattended: false } });
    await h.engine.parkProposal(args);
    const { permissionMode, permit } = h.oneShotCalls[0];
    expect(permissionMode).not.toBe('bypassPermissions');
    expect(permit('mcp__claude_ai_Slack__slack_send_message', JSON.stringify({ channel_id: 'U1', message: 'hi' }))).toBe(false);
    expect(permit('mcp__claude_ai_Slack__slack_read_channel', JSON.stringify({ channel_id: 'C1' }))).toBe(true);
    expect(permit('Bash', JSON.stringify({ command: 'cat > /proj/brief.html <<EOF\nx\nEOF' }))).toBe(false);
  });

  // Neither shipped caller omits the policy, so nothing but this test holds
  // the default at fail-closed.
  it('treats a caller that names no launch policy as unattended, with no tools', async () => {
    const unnamed = makeHarness();
    await unnamed.engine.parkProposal(args);
    expect(unnamed.oneShotCalls[0]).toMatchObject({ permissionMode: 'acceptEdits', enabledTools: [] });
  });

  it('forwards the worker heartbeat backend without silently changing providers', async () => {
    const h = makeHarness({ preferredBackend: 'codex' });
    const result = await h.engine.parkProposal({ ...args, backend: 'codex', model: 'gpt-5.6-luna' });
    expect(result.ok).toBe(true);
    expect(h.oneShotCalls[0]).toMatchObject({ backend: 'codex', model: 'gpt-5.6-luna' });
  });
});

function items(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    candidate: { id: `c${i}`, title: `Ask ${i}`, prompt: `do ${i}` },
    flowId: 'flow-a',
  }));
}

describe('startBatch in the background', () => {
  it('answers with the batch recorded, before its runs have started', async () => {
    const h = makeHarness();
    const args = { title: 'a', projectPath: '/proj', maxConcurrent: 2, items: items(2) };
    const res = await h.engine.startBatch(args, { background: true });
    expect(res.ok).toBe(true);
    expect(h.started).toHaveLength(0);
    const id = res.ok ? res.orchestrationId : '';
    expect(h.engine.get(id)?.items.map((i) => i.status)).toEqual(['queued', 'queued']);
    await vi.waitFor(() => expect(h.engine.get(id)?.items.map((i) => i.runId)).toEqual(['run-1', 'run-2']));
  });
});

describe('the server\'s limit on code runs', () => {
  it('holds code runs across batches to the limit, oldest batch first, and lets runs in place by', async () => {
    const h = makeHarness();
    h.engine.setCodeRunCap(2);
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 2, items: items(2) });
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 2, items: items(2) });
    // Two places, both taken by the first batch.
    expect(h.started).toHaveLength(2);
    expect(h.engine.codeRunLoad()).toEqual({ running: 2, cap: 2 });
    // A run in place builds nothing in a checkout of its own, so it goes.
    await h.engine.startBatch({ title: 'c', projectPath: '/proj', runIn: 'cwd', maxConcurrent: 1, items: items(1) });
    expect(h.started).toHaveLength(3);
    expect(h.started[2].runIn).toBe('cwd');
    // One finishes: the second batch takes its place, and no more.
    await h.finish('run-1');
    expect(h.started).toHaveLength(4);
    expect(h.engine.codeRunLoad().running).toBe(2);
    // A paused run isn't doing anything: its place goes to the next.
    await h.transition('run-2', { kind: 'paused', nextStepId: 's2', reason: 'externalAction' });
    expect(h.started).toHaveLength(5);
    expect(h.engine.codeRunLoad().running).toBe(2);
  });

  it('counts the code runs waiting for a place, and none while there is room', async () => {
    const h = makeHarness();
    h.engine.setCodeRunCap(2);
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 2, items: items(2) });
    expect(h.engine.codeRunsWaiting()).toBe(0);
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 2, items: items(3) });
    // Three queued, but the batch would only launch two at once.
    expect(h.engine.codeRunsWaiting()).toBe(2);
    // b takes the freed place; with one of its own running it would start one more.
    await h.finish('run-1');
    expect(h.engine.codeRunsWaiting()).toBe(1);
  });

  it('gives an aborted batch\'s places to a batch waiting for them', async () => {
    const h = makeHarness();
    h.engine.setCodeRunCap(1);
    const a = await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    expect(h.started).toHaveLength(1);
    h.engine.abort({ id: (a as { orchestrationId: string }).orchestrationId });
    await h.flush();
    expect(h.started).toHaveLength(2);
  });

  it('starts what fits when the limit is raised', async () => {
    const h = makeHarness();
    let cap = 1;
    h.engine.setCodeRunCap(() => cap);
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 3, items: items(3) });
    expect(h.started).toHaveLength(1);
    h.engine.pokeCodeQueue();
    await h.flush();
    expect(h.started).toHaveLength(1);
    cap = 3;
    h.engine.pokeCodeQueue();
    await h.flush();
    expect(h.started).toHaveLength(3);
  });

  it('waits behind a run that is going on, and counts it as waiting', async () => {
    const h = makeHarness();
    h.engine.setCodeRunCap(1);
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    const resumed = h.engine.codePlaces.take('resumed-run');
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    expect(h.engine.codeRunsWaiting()).toBe(2);
    await h.finish('run-1');
    expect(await resumed).toBe(true);
    expect(h.started).toHaveLength(1);
    expect(h.engine.codeRunLoad()).toEqual({ running: 1, cap: 1 });
    h.engine.codePlaces.release('resumed-run');
    await h.flush();
    expect(h.started).toHaveLength(2);
  });

  it('saves each run as it starts, so a restart cannot start it again', async () => {
    const h = makeHarness();
    vi.mocked(saveOrchestration).mockClear();
    const saved: string[][] = [];
    vi.mocked(saveOrchestration).mockImplementation((o) => void saved.push(o.items.map((i) => i.runId ?? i.status)));
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 2, items: items(2) });
    vi.mocked(saveOrchestration).mockImplementation(() => {});
    expect(saved).toContainEqual(['run-1', 'queued']);
  });

  it('keeps the queue through a restart, and starts it only when told', async () => {
    const queued = (id: string, createdAt: number) => ({ id, title: id, projectPath: '/proj', runIn: 'worktree', maxConcurrent: 1, createdAt, items: items(1).map((i) => ({ ...i, status: 'queued' })) });
    vi.mocked(loadAllOrchestrations).mockReturnValueOnce([queued('newer', 2), queued('older', 1)] as never);
    const h = makeHarness({ launchPolicy: { keepQueue: true } });
    expect(loadAllOrchestrations).toHaveBeenLastCalledWith({ keepQueue: true });
    h.engine.setCodeRunCap(1);
    h.engine.pokeCodeQueue();
    await h.flush();
    expect(h.started).toHaveLength(0);
    expect(h.engine.carryOnQueued()).toBe(2);
    await h.flush();
    expect(h.started).toHaveLength(1);
    expect(h.engine.get('older' as never)?.items[0].runId).toBe('run-1');
    await h.finish('run-1');
    expect(h.engine.get('newer' as never)?.items[0].runId).toBe('run-2');
  });

  it('starts nothing more once it is shutting down', async () => {
    const h = makeHarness();
    h.engine.setCodeRunCap(1);
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 1, items: items(2) });
    h.engine.stopLaunching();
    await h.finish('run-1', 'aborted');
    expect(h.started).toHaveLength(1);
  });

  it('holds workers\' runs with no checkout to a limit of their own, and a person\'s to none', async () => {
    const h = makeHarness();
    h.engine.setCodeRunCap(1);
    h.engine.setLightRunCap(1);
    const origin = { kind: 'worker', workerId: 'w1', workerName: 'Rae' } as never;
    const light = (title: string) => h.engine.startBatch({ title, projectPath: '/proj', runIn: 'cwd', maxConcurrent: 1, items: items(1), origin });
    await light('review 1');
    await light('review 2');
    expect(h.started).toHaveLength(1);
    expect(h.engine.lightRunLoad()).toEqual({ running: 1, waiting: 1, cap: 1 });
    // Neither limit takes from the other.
    expect(h.engine.codeRunsWaiting()).toBe(0);
    await h.engine.startBatch({ title: 'code', projectPath: '/proj', maxConcurrent: 1, items: items(1), origin });
    await h.engine.startBatch({ title: 'mine', projectPath: '/proj', runIn: 'cwd', maxConcurrent: 1, items: items(1) });
    expect(h.started).toHaveLength(3);
    await h.finish('run-1');
    expect(h.started).toHaveLength(4);
    expect(h.engine.lightRunLoad()).toEqual({ running: 1, waiting: 0, cap: 1 });
  });

  it('has no limit until one is set', async () => {
    const h = makeHarness();
    await h.engine.startBatch({ title: 'a', projectPath: '/proj', maxConcurrent: 3, items: items(3) });
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 3, items: items(3) });
    expect(h.started).toHaveLength(6);
    // Still counted, for the metrics.
    expect(h.engine.codeRunLoad()).toEqual({ running: 6, cap: null });
  });
});

describe('OrchestratorImpl dispatch', () => {
  it('parks an item whose run paused before its id came back', async () => {
    const h = makeHarness({ startPaused: true });
    const res = await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    await h.flush();
    expect(h.engine.get((res as { orchestrationId: string }).orchestrationId)!.items[0].status).toBe('paused');
  });

  it('passes deny and allow-list policy to worker child runs', async () => {
    const deny = makeHarness({ launchPolicy: { unattended: true, unattendedAllowedTools: [] } });
    await deny.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    expect(deny.started[0]).toMatchObject({ unattended: true, unattendedAllowedTools: [] });
    const listed = makeHarness({ launchPolicy: { unattended: true, unattendedAllowedTools: ['Read'] } });
    await listed.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    expect(listed.started[0]).toMatchObject({ unattended: true, unattendedAllowedTools: ['Read'] });
  });
  it('launches child runs unattended, with no tools, when no policy was named', async () => {
    const unnamed = makeHarness();
    await unnamed.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    expect(unnamed.started[0]).toMatchObject({ unattended: true, unattendedAllowedTools: [] });
    // An explicitly interactive caller still launches attended children.
    const interactive = makeHarness({ launchPolicy: { unattended: false } });
    await interactive.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    expect(interactive.started[0]).toMatchObject({ unattended: false });
    expect(interactive.started[0].unattendedAllowedTools).toBeUndefined();
  });
  it('never launches more than maxConcurrent at once, and pumps as runs finish', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      items: items(5),
    });
    expect(res.ok).toBe(true);

    // Cap is 2 → only 2 launched up front.
    expect(h.started).toHaveLength(2);

    // Finish one → exactly one more pumps in (back to 2 in flight).
    await h.finish('run-1');
    expect(h.started).toHaveLength(3);

    await h.finish('run-2');
    expect(h.started).toHaveLength(4);

    await h.finish('run-3');
    expect(h.started).toHaveLength(5); // last item launched

    // No more items to pump.
    await h.finish('run-4');
    await h.finish('run-5');
    expect(h.started).toHaveLength(5);

    const o = h.engine.list()[0];
    expect(o.items.every((i) => i.status === 'done')).toBe(true);
    expect(o.completedAt).toBeGreaterThan(0);
  });

  it('records branch + status on completion and marks aborted runs failed', async () => {
    const h = makeHarness();
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(2) });
    expect(h.started).toHaveLength(1);

    await h.finish('run-1', 'done');
    let o = h.engine.list()[0];
    expect(o.items[0].status).toBe('done');
    expect(o.items[0].branchName).toBe('agent/run-1');

    // Second item launched after the first finished; abort it.
    expect(h.started).toHaveLength(2);
    await h.finish('run-2', 'aborted');
    o = h.engine.list()[0];
    expect(o.items[1].status).toBe('failed');
    expect(o.completedAt).toBeGreaterThan(0);
  });

  /// `branchName` is a display string that routinely stops resolving — a
  /// worker shift commits, re-points the work onto a dated branch, then
  /// deletes the scratch branch and its worktree. `headSha` is the pointer
  /// that survives that, and it is the only way back to the code once
  /// `pruneOldRuns` has taken the run itself.
  it('records the commit an item landed on, from the run cwd', async () => {
    const sha = 'b'.repeat(40);
    vi.mocked(runGitAsync).mockResolvedValueOnce({
      stdout: `${sha}\n`,
      stderr: '',
      exitCode: 0,
    } as never);

    const h = makeHarness();
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    await h.finish('run-1');
    await h.flush();

    expect(vi.mocked(runGitAsync)).toHaveBeenCalledWith(
      ['rev-parse', '--verify', 'HEAD'],
      '/wt/run-1',
    );
    expect(h.engine.list()[0].items[0].headSha).toBe(sha);
  });

  /// The worktree is gone by the time the run reports terminal — the ordinary
  /// case for a flow that cleans up after itself. The branch is still live in
  /// the owner checkout, so the capture has to fall through to it rather than
  /// give up on the first non-zero exit.
  it('falls back to the branch when the run cwd is gone', async () => {
    const sha = 'c'.repeat(40);
    vi.mocked(runGitAsync)
      .mockResolvedValueOnce({ stdout: '', stderr: 'not a git repository', exitCode: 128 } as never)
      .mockResolvedValueOnce({ stdout: `${sha}\n`, stderr: '', exitCode: 0 } as never);

    const h = makeHarness();
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    await h.finish('run-1');
    await h.flush();

    expect(vi.mocked(runGitAsync)).toHaveBeenLastCalledWith(
      ['rev-parse', '--verify', 'agent/run-1'],
      '/wt/run-1',
    );
    expect(h.engine.list()[0].items[0].headSha).toBe(sha);
  });

  /// A retry is a fresh attempt: leaving the prior attempt's commit on the
  /// item would leave the ledger pointing at work the retry replaced.
  it('clears the recorded commit when an item is retried', async () => {
    const h = makeHarness();
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    await h.finish('run-1', 'aborted');
    await h.flush();
    const o = h.engine.list()[0];
    expect(o.items[0].headSha).toBeTruthy();

    h.engine.retry({ id: o.id });
    expect(h.engine.list()[0].items[0].headSha).toBeUndefined();
  });

  it('abort cancels queued items and aborts running ones', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      items: items(5),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    expect(h.started).toHaveLength(2);

    h.engine.abort({ id });
    const o = h.engine.get(id)!;
    // 2 were running → failed; 3 queued → cancelled.
    expect(o.items.filter((i) => i.status === 'failed')).toHaveLength(2);
    expect(o.items.filter((i) => i.status === 'cancelled')).toHaveLength(3);
    expect(o.completedAt).toBeGreaterThan(0);
  });

  it('abort settles paused items so the batch completes and can be cleared', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(3),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;

    // run-1 parks at a checkpoint (frees the slot → run-2 pumps), so the batch
    // has a paused item + a running one + a queued one when we abort.
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'preStep' });
    let o = h.engine.get(id)!;
    expect(o.items[0].status).toBe('paused');
    expect(o.completedAt).toBeUndefined();

    h.engine.abort({ id });
    o = h.engine.get(id)!;
    // paused → cancelled, running → failed, queued → cancelled. Nothing left
    // non-terminal, so the batch completes and the UI can show "Clear".
    expect(o.items[0].status).toBe('cancelled'); // was paused
    expect(o.items.some((i) => i.status === 'failed')).toBe(true); // was running
    expect(o.items.every((i) => i.status === 'failed' || i.status === 'cancelled')).toBe(true);
    expect(o.completedAt).toBeGreaterThan(0);
  });

  it('rejectItem settles one paused item and leaves the rest of the batch alone', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(2),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;

    // run-1 parks → the slot frees → run-2 pumps. One paused, one running.
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'preStep' });
    let o = h.engine.get(id)!;
    const paused = o.items.find((i) => i.status === 'paused')!;

    expect(h.engine.rejectItem({ id, candidateId: paused.candidate.id })).toMatchObject({
      ok: true,
    });
    o = h.engine.get(id)!;
    const settled = o.items.find((i) => i.candidate.id === paused.candidate.id)!;
    expect(settled.status).toBe('cancelled');
    expect(settled.note).toBe('Rejected.');
    expect(settled.finishedAt).toBeGreaterThan(0);
    // The running item is untouched, so the batch stays open.
    expect(o.items.some((i) => i.status === 'running')).toBe(true);
    expect(o.completedAt).toBeUndefined();
  });

  it('rejectItem completes the batch when it settles the last open item', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(1),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'failure' });

    const o = h.engine.get(id)!;
    h.engine.rejectItem({ id, candidateId: o.items[0].candidate.id });
    expect(h.engine.get(id)!.completedAt).toBeGreaterThan(0);
  });

  it('rejectItem refuses work that is not paused', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(1),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    const o = h.engine.get(id)!;
    // Still running — rejecting it here would orphan a live child run.
    expect(h.engine.rejectItem({ id, candidateId: o.items[0].candidate.id })).toMatchObject({
      ok: false,
    });
    expect(h.engine.get(id)!.items[0].status).toBe('running');
  });

  it('a paused item frees its slot, pumps the next, then resumes + finishes', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(3),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    expect(h.started).toHaveLength(1); // cap 1 → only run-1 up

    // run-1 hits a pause_before step → parks. The slot frees, so run-2 pumps.
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'preStep' });
    let o = h.engine.get(id)!;
    expect(o.items[0].status).toBe('paused');
    expect(h.started).toHaveLength(2); // run-2 launched despite cap 1
    expect(o.completedAt).toBeUndefined(); // paused is NOT terminal

    // User continues run-1 → back to running (display), still tracked.
    await h.transition('run-1', { kind: 'running', currentStepId: 's2' });
    o = h.engine.get(id)!;
    expect(o.items[0].status).toBe('running');

    // run-1 finishes → routes correctly even though run-2 launched meanwhile.
    await h.finish('run-1', 'done');
    o = h.engine.get(id)!;
    expect(o.items[0].status).toBe('done');

    // Finish the rest.
    await h.finish('run-2', 'done');
    expect(h.started).toHaveLength(3);
    await h.finish('run-3', 'done');
    o = h.engine.get(id)!;
    expect(o.items.every((i) => i.status === 'done')).toBe(true);
    expect(o.completedAt).toBeGreaterThan(0);
  });

  it('pause holds the queue and running runs; resume releases them and pumps', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      items: items(4),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    expect(h.started).toHaveLength(2);

    expect(h.engine.pause({ id })).toEqual({ ok: true });
    let o = h.engine.get(id)!;
    expect(o.pausedAt).toBeGreaterThan(0);
    expect(h.holds).toEqual(['run-1', 'run-2']);

    // run-1 finishes its step and stops at the boundary; run-2 finishes the
    // flow outright. Neither frees a slot for the queue while paused.
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'held' });
    await h.finish('run-2');
    o = h.engine.get(id)!;
    expect(o.items.map((i) => i.status)).toEqual(['paused', 'done', 'queued', 'queued']);
    expect(h.started).toHaveLength(2);
    expect(o.completedAt).toBeUndefined();

    expect(h.engine.resume({ id })).toEqual({ ok: true });
    await h.flush();
    o = h.engine.get(id)!;
    expect(o.pausedAt).toBeUndefined();
    expect(h.releases).toEqual(['run-1']);
    expect(o.items[0].status).toBe('running');
    // One slot was free (run-2 finished), so exactly one queued item launched.
    expect(h.started).toHaveLength(3);
  });

  it('resume leaves a run paused for its own reason alone', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(2),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    h.engine.pause({ id });
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'externalAction' });
    h.engine.resume({ id });
    await h.flush();
    const o = h.engine.get(id)!;
    expect(o.items[0].status).toBe('paused');
    // Its slot is free again, so the queue moves.
    expect(h.started).toHaveLength(2);
  });

  it('refuses to pause a batch with nothing running or queued, and abort clears a pause', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(2),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    h.engine.pause({ id });
    h.engine.abort({ id });
    const o = h.engine.get(id)!;
    expect(o.pausedAt).toBeUndefined();
    expect(o.completedAt).toBeGreaterThan(0);
    expect(h.engine.pause({ id }).ok).toBe(false);
  });

  it('retries a failed item — re-queues, relaunches, and reactivates the batch', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      items: items(2),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;

    await h.finish('run-1', 'aborted'); // → failed
    await h.finish('run-2', 'done');
    let o = h.engine.get(id)!;
    expect(o.items[0].status).toBe('failed');
    expect(o.completedAt).toBeGreaterThan(0);
    const startedBefore = h.started.length; // 2

    // Retry just the failed one.
    const r = h.engine.retry({ id, candidateId: 'c0' });
    expect(r.ok).toBe(true);
    await h.flush();
    o = h.engine.get(id)!;
    // It relaunched (a 3rd start) and the batch is active again.
    expect(h.started.length).toBe(startedBefore + 1);
    expect(o.items[0].status).toBe('running');
    expect(o.completedAt).toBeUndefined();

    // And it can complete normally on the retry.
    await h.finish('run-3', 'done');
    o = h.engine.get(id)!;
    expect(o.items.every((i) => i.status === 'done')).toBe(true);
  });

  it('retry with no failed items is a no-op error', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      items: items(1),
    });
    const id = (res as { orchestrationId: string }).orchestrationId;
    await h.finish('run-1', 'done');
    expect(h.engine.retry({ id }).ok).toBe(false);
  });

  it('rejects a batch with no items', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      items: [],
    });
    expect(res.ok).toBe(false);
  });

  it('emits an orchestrationUpdate on launch and on each completion', async () => {
    const h = makeHarness();
    await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(1) });
    const updatesBefore = h.emitted.filter((e) => e.type === 'orchestrationUpdate').length;
    expect(updatesBefore).toBeGreaterThan(0);
    await h.finish('run-1');
    const updatesAfter = h.emitted.filter((e) => e.type === 'orchestrationUpdate').length;
    expect(updatesAfter).toBeGreaterThan(updatesBefore);
  });
});

describe('OrchestratorImpl runIn', () => {
  it('defaults to a worktree per item, forked from the batch base branch', async () => {
    const h = makeHarness();
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      baseBranch: 'main',
      maxConcurrent: 2,
      items: items(2),
    });
    expect(h.started.map((s) => s.runIn)).toEqual(['worktree', 'worktree']);
    expect(h.started.map((s) => s.baseBranch)).toEqual(['main', 'main']);
  });

  it('starts a worker\'s follow-up on the branch its change was pushed to', async () => {
    const h = makeHarness();
    const asked: unknown[] = [];
    h.engine.continueBranch = async (args) => {
      asked.push(args);
      return args.title.includes('ACME-7') ? 'overcli/fix-acme-7-abc123' : null;
    };
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 2,
      origin: { kind: 'worker', workerId: 'w1', workerName: 'Triage' },
      items: [
        { candidate: { id: 'c0', title: 'ACME-7: soften the wording', prompt: 'do it' }, flowId: 'flow-a' },
        { candidate: { id: 'c1', title: 'Something else', prompt: 'do that' }, flowId: 'flow-a' },
      ],
    });
    expect(asked[0]).toEqual({ projectPath: '/proj', workerId: 'w1', title: 'ACME-7: soften the wording', prompt: 'do it' });
    expect(h.started.map((s) => s.baseBranch)).toEqual(['overcli/fix-acme-7-abc123', undefined]);
    expect(h.started[0].prompt).toContain('This follows up overcli/fix-acme-7-abc123');
    expect(h.started[1].prompt).toBe('do that');
  });

  it('does not start a run whose branch is refused or can\u2019t be worked out, unless it pushes nothing', async () => {
    const h = makeHarness();
    h.engine.continueBranch = async (args) => {
      if (args.title === 'throws') throw new Error('origin is down');
      return { refused: 'not yours' };
    };
    const go = (title: string, flowId: string) =>
      h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, origin: { kind: 'worker', workerId: 'w1', workerName: 'Triage' }, items: [{ candidate: { id: title, title, prompt: 'do it' }, flowId }] });
    await go('refused', 'flow-a');
    await go('throws', 'flow-a');
    expect(h.started).toHaveLength(0);
    const notes = h.engine.list().flatMap((o) => o.items.map((i) => [i.status, i.note]));
    expect(notes).toContainEqual(['failed', 'not yours']);
    expect(notes).toContainEqual(['failed', expect.stringContaining('origin is down')]);
    await go('a ticket', 'org-ticket-actions-jira');
    expect(h.started).toHaveLength(1);
  });

  it('tells a run on an open pull request why its build failed, read by the server', async () => {
    const h = makeHarness();
    h.engine.continueBranch = async () => 'feature/ACME-9-sort';
    const asked: unknown[] = [];
    h.engine.buildFailureOf = async (args) => {
      asked.push(args);
      return 'acme-web:\nStep "Core Unit Test" failed.\nFailing tests:\n- SortTest.sortsByDate';
    };
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      origin: { kind: 'worker', workerId: 'w1', workerName: 'Mario' },
      items: [{ candidate: { id: 'c0', title: 'PR #42 acme-web: fix the sort test', prompt: 'fix it' }, flowId: 'flow-a' }],
    });
    expect(asked).toEqual([{ projectPath: '/proj', branch: 'feature/ACME-9-sort' }]);
    expect(h.started[0].prompt).toContain('WHY ITS LATEST BUILD FAILED');
    expect(h.started[0].prompt).toContain('SortTest.sortsByDate');
    // The host built it merged with its target: the run starts from that too.
    expect(h.started[0].mergeWhenBehind).toBe(true);
  });

  it('names only the continued pull request’s repos for the default-branch merge', async () => {
    const h = makeHarness();
    h.engine.continueBranch = async () => 'feature/ACME-9-sort';
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      origin: {
        kind: 'worker',
        workerId: 'w1',
        workerName: 'Mario',
        prTargets: [{ owner: 'acme', repo: 'acme-web', number: 42 }],
        prLinks: [{ repo: 'acme-web', url: 'https://bitbucket.org/acme/acme-web/pull-requests/42' }],
      },
      items: [{ candidate: { id: 'c0', title: 'PR #42 acme-web: reply on the pull request', prompt: 'reply' }, flowId: 'flow-a' }],
    });
    expect(h.started[0].mergeRepos).toEqual(['acme-web']);
  });

  it('launches cwd items in the project tree, with no base branch to fork from', async () => {
    const h = makeHarness();
    // A base branch is meaningless in the main tree — it must not leak through
    // to the launch even when the caller sends one.
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      runIn: 'cwd',
      baseBranch: 'main',
      maxConcurrent: 1,
      items: items(1),
    });
    expect(h.started[0].runIn).toBe('cwd');
    expect(h.started[0].baseBranch).toBeUndefined();
  });

  it("puts a cwd batch in a worktree after all when its worker's run would get one now", async () => {
    const origin = { kind: 'worker', workerId: 'w1', workerName: 'Dev', task: 'shift' } as never;
    const batch = (h: ReturnType<typeof makeHarness>) => h.engine.startBatch({ title: 'b', projectPath: '/proj', runIn: 'cwd', maxConcurrent: 1, items: items(1), origin });
    // Its flows gained a step that edits code since it was queued: a worktree, off the default branch.
    const moved = makeHarness();
    moved.engine.runInNow = (workerId, projectPath) => (workerId === 'w1' && projectPath === '/proj' ? 'worktree' : 'cwd');
    await batch(moved);
    expect(moved.started[0]).toMatchObject({ runIn: 'worktree', baseBranch: undefined, workerId: 'w1' });
    // Still a reader, or an explicit in-place preference: as queued.
    const stays = makeHarness();
    stays.engine.runInNow = () => 'cwd';
    await batch(stays);
    expect(stays.started[0].runIn).toBe('cwd');
    // Not a worker's batch: never asked.
    const person = makeHarness();
    person.engine.runInNow = () => { throw new Error('asked'); };
    await person.engine.startBatch({ title: 'b', projectPath: '/proj', runIn: 'cwd', maxConcurrent: 1, items: items(1) });
    expect(person.started[0].runIn).toBe('cwd');
  });

  it('serializes a cwd batch even when the caller asks for concurrency', async () => {
    const h = makeHarness();
    // Two agents in one working tree would edit the same files underneath each
    // other, so the cap is overruled to 1 no matter what was requested.
    const res = await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      runIn: 'cwd',
      maxConcurrent: 4,
      items: items(3),
    });
    expect(res.ok).toBe(true);

    expect(h.started).toHaveLength(1);
    await h.finish('run-1');
    expect(h.started).toHaveLength(2);
    await h.finish('run-2');
    expect(h.started).toHaveLength(3);

    const o = h.engine.list()[0];
    expect(o.maxConcurrent).toBe(1);
    expect(o.runIn).toBe('cwd');
  });

  it('keeps a retried cwd item in the project tree', async () => {
    const h = makeHarness();
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      runIn: 'cwd',
      maxConcurrent: 1,
      items: items(1),
    });
    await h.finish('run-1', 'aborted');

    const o = h.engine.list()[0];
    expect(h.engine.retry({ id: o.id }).ok).toBe(true);
    await h.flush();

    expect(h.started).toHaveLength(2);
    expect(h.started[1].runIn).toBe('cwd');
  });

  it('treats a batch persisted before runIn existed as a worktree batch', async () => {
    const h = makeHarness();
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(1),
    });
    // Simulate the legacy record: no `runIn` on disk at all.
    const o = h.engine.list()[0];
    delete (o as { runIn?: string }).runIn;
    await h.finish('run-1', 'aborted');
    h.engine.retry({ id: o.id });
    await h.flush();

    expect(h.started[1].runIn).toBe('worktree');
  });
});

describe('OrchestratorImpl parked proposals', () => {
  const REPLY = [
    'Found three small asks.',
    '<candidates>',
    JSON.stringify([
      { id: 'a', title: 'A', prompt: 'do a' },
      { id: 'b', title: 'B', prompt: 'do b', flowId: 'docs-flow' },
      { id: 'c', title: 'C', prompt: 'do c' },
    ]),
    '</candidates>',
  ].join('\n');

  const park = (h: ReturnType<typeof makeHarness>) =>
    h.engine.parkProposal({
      scheduleId: 'sched-1',
      scheduleName: 'Morning triage',
      projectPath: '/proj',
      prompt: 'pull feedback',
      flowId: 'default-flow',
      runIn: 'worktree',
      maxConcurrent: 2,
    });

  it('parks every candidate and launches nothing', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await park(h);

    expect(res).toMatchObject({ ok: true, count: 3 });
    // The whole point: a schedule fired, and no worktree was forked.
    expect(h.started).toHaveLength(0);
    const o = h.engine.list()[0];
    expect(o.items.map((i) => i.status)).toEqual(['proposed', 'proposed', 'proposed']);
    expect(o.origin).toMatchObject({ kind: 'schedule', scheduleId: 'sched-1' });
    expect(o.completedAt).toBeUndefined();
  });

  // The Orchestrator ledger was drowning in "0/0 done" headers: every firing
  // whose producer answered in prose left a record with no runs in it, no
  // completedAt to make it clearable, and nothing to show if you opened it.
  it('records nothing when a schedule\'s producer proposed nothing', async () => {
    const h = makeHarness({ producerReply: 'Nothing worth doing today.' });
    const res = await park(h);

    expect(res).toMatchObject({ ok: true, count: 0 });
    expect(h.engine.list()).toHaveLength(0);
  });

  // …but the same empty turn from a worker IS that worker's desk conversation,
  // prose reply and all, so the record has to survive. The ledger hides it
  // (see ledgerBatches); the engine must not delete it.
  it('keeps an empty worker batch — it carries the errand reply', async () => {
    const h = makeHarness({ producerReply: 'Ran the suite: all green, nothing to fix.' });
    const res = await h.engine.parkProposal({
      origin: {
        kind: 'worker',
        workerId: 'w1',
        workerName: 'Warden',
        task: 'errand',
        errand: 'how did the tests go?',
      },
      projectPath: '/proj',
      prompt: 'how did the tests go?',
      flowId: 'default-flow',
      runIn: 'worktree',
      maxConcurrent: 2,
    });

    expect(res).toMatchObject({ ok: true, count: 0 });
    const kept = h.engine.get((res as { orchestrationId: string }).orchestrationId);
    expect(kept?.producer?.reply).toMatch(/all green/);
  });

  it('launches the first N and parks the rest when the schedule opted in', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await h.engine.parkProposal({
      scheduleId: 'sched-1',
      scheduleName: 'Morning triage',
      projectPath: '/proj',
      prompt: 'pull feedback',
      flowId: 'default-flow',
      runIn: 'worktree',
      maxConcurrent: 2,
      autoApprove: { maxItems: 2 },
    });

    expect(res).toMatchObject({ ok: true, count: 3, queued: 2 });
    const o = h.engine.list()[0];
    // maxConcurrent caps how many are in flight; the auto-launch cap governs
    // how many were committed to at all. Item 2 is queued behind item 1's
    // slot, item 3 was never committed.
    expect(o.items[2].status).toBe('proposed');
    expect(o.items[2].note).toMatch(/2-item auto-launch cap/i);
    expect(o.items.slice(0, 2).map((i) => i.status)).not.toContain('proposed');
    expect(h.started).toHaveLength(2);
    // The overflow keeps the batch on the approval surface rather than
    // letting it look finished.
    expect(o.completedAt).toBeUndefined();
  });

  // The Orchestrator banner's "Discard the rest" leans on this: declining the
  // parked overflow must not touch the children the cap already launched.
  it('declines parked overflow without disturbing the launched items', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await h.engine.parkProposal({
      scheduleId: 'sched-1',
      scheduleName: 'Morning triage',
      projectPath: '/proj',
      prompt: 'pull feedback',
      flowId: 'default-flow',
      runIn: 'worktree',
      maxConcurrent: 2,
      autoApprove: { maxItems: 2 },
    });
    const id = (res as { orchestrationId: string }).orchestrationId;

    const declined = await h.engine.approveBatch({ id, approve: [] });

    expect(declined).toMatchObject({ ok: true, queued: 0 });
    const o = h.engine.list()[0];
    expect(o.items[0].status).toBe('running');
    expect(o.items[1].status).toBe('running');
    expect(o.items[2].status).toBe('cancelled');
    // Two children are still working, so the batch is not settled.
    expect(o.completedAt).toBeUndefined();
  });

  it('launches everything when the cap is above what the producer found', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await h.engine.parkProposal({
      scheduleId: 'sched-1',
      scheduleName: 'Morning triage',
      projectPath: '/proj',
      prompt: 'pull feedback',
      flowId: 'default-flow',
      runIn: 'worktree',
      maxConcurrent: 3,
      autoApprove: { maxItems: 10 },
    });

    expect(res).toMatchObject({ ok: true, count: 3, queued: 3 });
    const o = h.engine.list()[0];
    expect(o.items.some((i) => i.status === 'proposed')).toBe(false);
    expect(o.items.every((i) => !i.note)).toBe(true);
    expect(h.started).toHaveLength(3);
  });

  // A schedule written by an older build, or hand-edited on disk, must not be
  // able to talk the engine into an unbounded unattended dispatch — the cap is
  // re-clamped here, not just at save time.
  it('clamps a nonsense cap instead of trusting it', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await h.engine.parkProposal({
      scheduleId: 'sched-1',
      scheduleName: 'Morning triage',
      projectPath: '/proj',
      prompt: 'pull feedback',
      flowId: 'default-flow',
      runIn: 'worktree',
      maxConcurrent: 2,
      autoApprove: { maxItems: Number.NaN },
    });

    expect(res).toMatchObject({ ok: true, count: 3, queued: 0 });
    expect(h.started).toHaveLength(0);
    expect(h.engine.list()[0].items.map((i) => i.status)).toEqual([
      'proposed',
      'proposed',
      'proposed',
    ]);
  });

  // Regression: the producer ran under a flat 300s wall clock, so a schedule
  // whose prompt spanned two issue trackers and three repos failed every
  // single morning with "Timed out after 300s." — mid-investigation, while
  // the turn was still streaming tool calls. The budget has to key off
  // silence, with the wall clock demoted to a far-off backstop.
  it('budgets the producer turn on silence, not a short wall clock', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);

    expect(h.oneShotCalls).toHaveLength(1);
    const call = h.oneShotCalls[0];
    expect(call.idleTimeoutMs).toBeGreaterThanOrEqual(60_000);
    // The absolute cap still exists — a runaway producer can't sit forever —
    // but it must be well clear of how long a real investigation takes.
    expect(call.timeoutMs).toBeGreaterThan(300_000);
  });

  it('falls back to the schedule flow but honours a per-candidate suggestion', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const o = h.engine.list()[0];
    expect(o.items.map((i) => i.flowId)).toEqual(['default-flow', 'docs-flow', 'default-flow']);
  });

  it('launches only the approved items and cancels the rest', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const o = h.engine.list()[0];

    const res = await h.engine.approveBatch({
      id: o.id,
      approve: [{ candidateId: 'a' }, { candidateId: 'c', flowId: 'other-flow' }],
    });

    expect(res).toMatchObject({ ok: true, queued: 2 });
    expect(h.started).toHaveLength(2);
    expect(h.started.map((s) => s.flowId)).toEqual(['default-flow', 'other-flow']);
    const after = h.engine.list()[0];
    expect(after.items.find((i) => i.candidate.id === 'b')!.status).toBe('cancelled');
  });

  it('launches one proposal and leaves the rest proposed with keepUnpicked', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const o = h.engine.list()[0];

    const res = await h.engine.approveBatch({ id: o.id, approve: [{ candidateId: 'b' }], keepUnpicked: true });

    expect(res).toMatchObject({ ok: true, queued: 1 });
    expect(h.started).toHaveLength(1);
    const after = h.engine.list()[0];
    expect(after.items.filter((i) => i.status === 'proposed').map((i) => i.candidate.id)).toEqual(['a', 'c']);
    expect(after.completedAt).toBeUndefined();
  });

  it('rejects one proposal on its own', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const o = h.engine.list()[0];

    expect(h.engine.rejectItem({ id: o.id, candidateId: 'a' })).toMatchObject({ ok: true });

    const after = h.engine.list()[0];
    expect(after.items.map((i) => i.status)).toEqual(['cancelled', 'proposed', 'proposed']);
    expect(h.started).toHaveLength(0);
  });

  it('approves the whole batch when no picks are given', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const res = await h.engine.approveBatch({ id: h.engine.list()[0].id });
    expect(res).toMatchObject({ ok: true, queued: 3 });
    // Cap of 2 still holds — approval dispatches, it doesn't flood.
    expect(h.started).toHaveLength(2);
  });

  it('settles the batch when every item is declined', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const res = await h.engine.approveBatch({ id: h.engine.list()[0].id, approve: [] });
    expect(res).toMatchObject({ ok: true, queued: 0 });
    expect(h.started).toHaveLength(0);
    expect(h.engine.list()[0].completedAt).toBeDefined();
  });

  it('refuses to approve a batch that has nothing parked', async () => {
    const h = makeHarness();
    await h.engine.startBatch({
      title: 'b',
      projectPath: '/proj',
      maxConcurrent: 1,
      items: items(1),
    });
    const res = await h.engine.approveBatch({ id: h.engine.list()[0].id });
    expect(res).toMatchObject({ ok: false });
  });

  it('aborting a parked batch cancels the proposals', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await park(h);
    const o = h.engine.list()[0];
    h.engine.abort({ id: o.id });
    const after = h.engine.list()[0];
    expect(after.items.every((i) => i.status === 'cancelled')).toBe(true);
    expect(after.completedAt).toBeDefined();
  });
});

describe('OrchestratorImpl worker batches', () => {
  const CANDIDATES = [
    { id: 'a', title: 'Fix the flaky test', prompt: 'do a', suggestedFlowId: 'contract-alt' },
    { id: 'b', title: 'Trim the bundle', prompt: 'do b', suggestedFlowId: 'rogue-flow' },
    { id: 'c', title: 'Rename the module', prompt: 'do c' },
    { id: 'd', title: 'Document the API', prompt: 'do d' },
  ];
  const REPLY = `plan prose\n<candidates>${JSON.stringify(CANDIDATES)}</candidates>`;

  function parkAsWorker(
    h: ReturnType<typeof makeHarness>,
    over: Record<string, unknown> = {},
  ) {
    return h.engine.parkProposal({
      origin: { kind: 'worker', workerId: 'w1', workerName: 'Scout' },
      projectPath: '/proj',
      prompt: 'shift plan',
      flowId: 'contract-main',
      runIn: 'worktree',
      maxConcurrent: 2,
      title: '[Shift 1] Scout',
      ...over,
    });
  }

  it('sends only the message when it is resuming the session that heard the rest', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, {
      prompt: 'and the one before it?',
      conversationId: 'conv-desk',
      resumeSessionId: 'sess-a',
      priorTurns: [{ prompt: 'how did the release go?', reply: 'Clean.' }],
    });
    const call = h.oneShotCalls[0];
    expect(call.conversationId).toBe('conv-desk');
    expect(call.resumeSessionId).toBe('sess-a');
    // No producer system prompt, no replayed thread: the model is still
    // holding both, and re-sending them pays twice for context it never lost.
    expect(call.prompt).toBe('and the one before it?');
  });

  it('still establishes the producer on a cold turn', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, {
      prompt: 'and the one before it?',
      conversationId: 'conv-desk',
      priorTurns: [{ prompt: 'how did the release go?', reply: 'Clean.' }],
    });
    const call = h.oneShotCalls[0];
    expect(call.resumeSessionId).toBeUndefined();
    expect(call.prompt).toContain('CONTEXT');
    expect(call.prompt).toContain('how did the release go?');
    expect(call.prompt).toContain('and the one before it?');
  });

  it('carries an MCP allowlist through to the producer turn', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, { mcpAllowlist: ['atlassian'] });
    expect(h.oneShotCalls[0].mcpAllowlist).toEqual(['atlassian']);
  });

  it('drops journaled rejections case-insensitively and reports the count', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await parkAsWorker(h, { excludeTitles: ['  FIX THE FLAKY TEST '] });
    expect(res).toMatchObject({ ok: true, count: 3, excluded: 1 });
    const o = h.engine.list()[0];
    expect(o.items.map((i) => i.candidate.id)).toEqual(['b', 'c', 'd']);
  });

  it('hard-caps recorded items at maxItems, taking the best-first prefix', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await parkAsWorker(h, { maxItems: 2 });
    // The cap trim is NOT "previously rejected" — excluded must stay 0.
    expect(res).toMatchObject({ ok: true, count: 2, excluded: 0 });
    expect(h.engine.list()[0].items.map((i) => i.candidate.id)).toEqual(['a', 'b']);
  });

  it('permits a zero-item cap even when the producer returned candidates', async () => {
    const h = makeHarness({ producerReply: REPLY });
    const res = await parkAsWorker(h, { maxItems: 0 });
    expect(res).toMatchObject({ ok: true, count: 0 });
    expect(h.engine.list()[0].items).toEqual([]);
  });

  it('honours a suggested flow on the contract and clamps one off it', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, { allowedFlowIds: ['contract-main', 'contract-alt'] });
    const flows = h.engine.list()[0].items.map((i) => i.flowId);
    // a's suggestion is on the contract → honoured; b's rogue suggestion and
    // the unsuggested rest → the primary contract flow.
    expect(flows).toEqual(['contract-alt', 'contract-main', 'contract-main', 'contract-main']);
  });

  it('records the worker origin and stamps workerId onto auto-launched child runs', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, {
      autoApprove: { maxItems: 1 },
      origin: {
        kind: 'worker',
        workerId: 'w1',
        workerName: 'Scout',
        allowExternalActions: true,
      },
    });
    const o = h.engine.list()[0];
    expect(o.origin).toEqual({
      kind: 'worker',
      workerId: 'w1',
      workerName: 'Scout',
      allowExternalActions: true,
    });
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({
      workerId: 'w1',
      workerName: 'Scout',
      allowExternalActions: true,
    });
  });

  it('launches nothing more from a worker batch queued before the crew went away', async () => {
    const h = makeHarness({ producerReply: REPLY });
    let awaySince: number | undefined;
    h.engine.setCrewAwaySince(() => awaySince);
    await parkAsWorker(h, { autoApprove: { maxItems: 3 }, maxConcurrent: 1 });
    expect(h.started).toHaveLength(1);

    awaySince = h.engine.list()[0].createdAt + 1;
    await h.finish('run-1', 'done');
    expect(h.started).toHaveLength(1);
    expect(h.engine.list()[0].completedAt).toBeUndefined();

    awaySince = undefined;
    h.engine.resumeWorkerBatches();
    await h.flush();
    expect(h.started).toHaveLength(2);
  });

  it('launches a worker batch parked while the crew is away', async () => {
    const h = makeHarness({ producerReply: REPLY });
    h.engine.setCrewAwaySince(() => 0);
    await parkAsWorker(h, { autoApprove: { maxItems: 1 } });
    expect(h.started).toHaveLength(1);
  });

  it('launches a browsing worker\'s runs with the browser switch on', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, {
      autoApprove: { maxItems: 1 },
      origin: { kind: 'worker', workerId: 'w1', workerName: 'Scout', browser: true },
    });
    expect(h.started[0].chrome).toBe(true);
    // The planning turn answers errands, so it browses too.
    expect(h.oneShotCalls[0].chrome).toBe(true);
  });

  it("lets a worker's planning turn write only in its own files folder, and says why the rest is refused", async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h);
    const { permit, refusal } = h.oneShotCalls[0];
    const own = workerFilesDir('w1');
    const join = path.join;
    expect(permit('Write', JSON.stringify({ file_path: join(own, 'clients.csv'), content: 'a,b' }))).toBe(true);
    expect(permit('Write', JSON.stringify({ file_path: '/proj/clients.csv', content: 'a,b' }))).toBe(false);
    expect(permit('Bash', JSON.stringify({ command: `python3 -c 'x' > ${join(own, 'clients.csv')}` }))).toBe(false);
    expect(refusal).toContain('no reply in this conversation can change that');
    expect(refusal).toContain(own);
  });

  it('names a team piece after its task branch, not a ticket key in its prompt', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, {
      autoApprove: { maxItems: 1 },
      baseBranch: 'team/fix-login',
      origin: {
        kind: 'worker',
        workerId: 'w1',
        workerName: 'Scout',
        team: { teamId: 't1', teamName: 'Squad', taskId: 'task-1', stage: 1 },
      },
    });
    expect(h.started[0].baseBranch).toBe('team/fix-login');
    expect(h.started[0].worktreeName).toBe('fix-login-s2-scout');
  });

  it('says on the batch whether it started alone, and who approved it', async () => {
    const h = makeHarness();
    const alone = await h.engine.parkDirect({ projectPath: '/proj', prompt: 'answer it', title: 'Q', flowId: 'contract-main', runIn: 'worktree', maxConcurrent: 1, autoLaunch: true });
    const waits = await h.engine.parkDirect({ projectPath: '/proj', prompt: 'answer it', title: 'Q', flowId: 'contract-main', runIn: 'worktree', maxConcurrent: 1 });
    if (!alone.ok || !waits.ok) throw new Error('park failed');
    expect(h.engine.list().find((o) => o.id === alone.orchestrationId)?.autoLaunched).toBe(true);
    expect(h.engine.list().find((o) => o.id === waits.orchestrationId)?.autoLaunched).toBeUndefined();
    expect(await h.engine.approveBatch({ id: waits.orchestrationId, by: 'Pat' })).toMatchObject({ ok: true, queued: 1 });
    expect(h.engine.list().find((o) => o.id === waits.orchestrationId)?.approvedBy).toBe('Pat');
  });

  it('hands a direct team piece the task branch worktrees to work in', async () => {
    const h = makeHarness();
    const adoptWorktrees = {
      branch: 'team/fix-login',
      repos: [{ name: 'api', projectPath: '/proj', worktreePath: '/team/api' }],
    };
    const res = await h.engine.parkDirect({
      origin: {
        kind: 'worker',
        workerId: 'w1',
        workerName: 'Scout',
        team: { teamId: 't1', teamName: 'Squad', taskId: 'task-1', stage: 2 },
      },
      projectPath: '/proj',
      prompt: 'write the tests',
      title: 'Squad: tests',
      flowId: 'contract-main',
      runIn: 'worktree',
      adoptWorktrees,
      maxConcurrent: 1,
      autoLaunch: true,
    });
    expect(res.ok).toBe(true);
    expect(h.started[0].adoptWorktrees).toEqual(adoptWorktrees);
    // Nothing is forked, so there is no branch to name.
    expect(h.started[0].worktreeName).toBeUndefined();
  });

  it('leaves a worker run off a team to name itself', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, { autoApprove: { maxItems: 1 }, baseBranch: 'main' });
    expect(h.started[0].worktreeName).toBeUndefined();
  });

  it('leaves the browser off for a worker that does not browse', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, {
      autoApprove: { maxItems: 1 },
      origin: { kind: 'worker', workerId: 'w1', workerName: 'Scout' },
    });
    expect(h.started[0].chrome).toBeUndefined();
    expect(h.oneShotCalls[0].chrome).toBeUndefined();
  });

  it('runs the planning turn on the heartbeat model override', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, { model: 'claude-sonnet-5-5' });
    expect(h.oneShotCalls[0].model).toBe('claude-sonnet-5-5');
  });

  it('translates a heartbeat model the chosen backend cannot run', async () => {
    // A worker hired under one default provider, run under another: the pin
    // and the backend are resolved from different places and drift apart.
    // Passing the stale id straight through killed the shift with "Model X is
    // not supported for backend Y" — unattended, where nobody sees it.
    const h = makeHarness({ producerReply: REPLY });
    await parkAsWorker(h, { model: 'gpt-5.6-luna' });
    expect(h.oneShotCalls[0].backend).toBe('claude');
    expect(h.oneShotCalls[0].model).toBe('claude-sonnet-5-6');
  });

  it('keeps an unrecognised heartbeat model on a cheap tier', () => {
    // Never silently promote shift planning onto the flagship.
    const h = makeHarness({ producerReply: REPLY });
    return parkAsWorker(h, { model: 'tiny-heartbeat' }).then(() => {
      expect(h.oneShotCalls[0].model).toBe('claude-sonnet-5-6');
    });
  });

  it('never stamps a worker on a schedule batch child run', async () => {
    const h = makeHarness({ producerReply: REPLY });
    await h.engine.parkProposal({
      scheduleId: 's1',
      scheduleName: 'Morning',
      projectPath: '/proj',
      prompt: 'seed',
      flowId: 'flow-a',
      runIn: 'worktree',
      maxConcurrent: 2,
      autoApprove: { maxItems: 1 },
    });
    expect(h.started).toHaveLength(1);
    expect(h.started[0].workerId).toBeUndefined();
    expect(h.engine.list()[0].origin).toEqual({
      kind: 'schedule',
      scheduleId: 's1',
      scheduleName: 'Morning',
    });
  });
});

describe('one worktree for the whole batch', () => {
  const items = ['a', 'b', 'c'].map((id) => ({
    candidate: { id, title: id.toUpperCase(), prompt: `do ${id}` },
    flowId: 'f',
    baseBranch: 'ignored-per-item',
  }));

  it('forks once and runs every item in it, one at a time', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({
      title: 'Batch',
      projectPath: '/proj',
      runIn: 'shared',
      baseBranch: 'develop',
      maxConcurrent: 4,
      items,
    });
    expect(res.ok).toBe(true);
    expect(h.forks).toHaveLength(1);
    expect(h.forks[0].baseBranch).toBe('develop');
    expect(h.started).toHaveLength(1);

    await h.finish('run-1');
    await h.finish('run-2');
    expect(h.started).toHaveLength(3);
    expect(h.forks).toHaveLength(1);
    for (const s of h.started) {
      expect(s.runIn).toBe('worktree');
      // Told to stay on the batch branch, after (so over) the ask's own words.
      expect(s.prompt).toMatch(/^do [abc]\n\n.*stay on `agent\/batch-/s);
      expect(s.adoptWorktrees).toMatchObject({
        repos: [{ worktreePath: h.forks[0].dir }],
        batch: { baseBranch: 'develop' },
      });
    }
  });

  it('forks again when the worktree has gone between items', async () => {
    const h = makeHarness();
    await h.engine.startBatch({ title: 'Batch', projectPath: '/proj', runIn: 'shared', maxConcurrent: 1, items });
    fs.rmSync(h.forks[0].dir, { recursive: true, force: true });
    await h.finish('run-1');
    expect(h.forks).toHaveLength(2);
    expect(h.started[1].adoptWorktrees).toMatchObject({ repos: [{ worktreePath: h.forks[1].dir }] });
  });

  it('fails the whole queue when the fork fails, rather than retrying per item', async () => {
    const h = makeHarness({ forkError: 'no repo here' });
    const res = await h.engine.startBatch({
      title: 'Batch',
      projectPath: '/proj',
      runIn: 'shared',
      maxConcurrent: 1,
      items,
    });
    expect(res.ok).toBe(true);
    expect(h.started).toHaveLength(0);
    const batch = h.engine.list().find((b) => b.id === (res as { orchestrationId: string }).orchestrationId)!;
    expect(batch.items.map((i) => [i.status, i.note])).toEqual([
      ['failed', 'no repo here'],
      ['failed', 'no repo here'],
      ['failed', 'no repo here'],
    ]);
  });
});

describe('work in an adopted checkout', () => {
  // A thread's worktree a worker was asked from: every item of every ask in
  // that thread adopts the same one.
  const here = { branch: 'feat/a', repos: [{ name: 'proj', projectPath: '/proj', worktreePath: '/wt/a' }] };
  const three =
    '<candidates>[{"id":"one","title":"One","prompt":"do one"},{"id":"two","title":"Two","prompt":"do two"},{"id":"three","title":"Three","prompt":"do three"}]</candidates>';
  const ask = (h: ReturnType<typeof makeHarness>, over: Record<string, unknown> = {}) =>
    h.engine.parkProposal({ projectPath: '/proj', prompt: 'plan', flowId: 'fix', runIn: 'worktree', adoptWorktrees: here, maxConcurrent: 4, autoApprove: { maxItems: 3 }, ...over });
  const statuses = (h: ReturnType<typeof makeHarness>, id: string) => h.engine.get(id)!.items.map((i) => i.status);

  it('runs its items one at a time, whatever concurrency was asked for', async () => {
    const h = makeHarness({ producerReply: three });
    const res = await ask(h);
    if (!res.ok) throw new Error(res.error);
    expect(h.engine.get(res.orchestrationId)!.maxConcurrent).toBe(1);
    expect(h.started.map((s) => s.prompt)).toEqual(['do one']);
    expect(statuses(h, res.orchestrationId)).toEqual(['running', 'queued', 'queued']);
    await h.finish('run-1');
    expect(h.started.map((s) => s.prompt)).toEqual(['do one', 'do two']);
    await h.finish('run-2');
    await h.finish('run-3');
    expect(statuses(h, res.orchestrationId)).toEqual(['done', 'done', 'done']);
  });

  it('still runs items on branches of their own side by side', async () => {
    const h = makeHarness({ producerReply: three });
    await ask(h, { adoptWorktrees: undefined, baseBranch: 'feat/a' });
    expect(h.started).toHaveLength(3);
  });

  it('makes a second ask in the same checkout wait for the first, and starts it when that frees', async () => {
    const h = makeHarness({ producerReply: three });
    const first = await ask(h, { autoApprove: { maxItems: 1 } });
    const second = await ask(h, { autoApprove: { maxItems: 1 } });
    if (!first.ok || !second.ok) throw new Error('park failed');
    expect(h.started).toHaveLength(1);
    expect(statuses(h, second.orchestrationId)[0]).toBe('queued');
    // A different checkout is nobody's business.
    const elsewhere = await ask(h, { autoApprove: { maxItems: 1 }, adoptWorktrees: { branch: 'feat/b', repos: [{ name: 'proj', projectPath: '/proj', worktreePath: '/wt/b' }] } });
    if (!elsewhere.ok) throw new Error(elsewhere.error);
    expect(h.started).toHaveLength(2);
    expect(statuses(h, elsewhere.orchestrationId)[0]).toBe('running');
    await h.finish('run-1');
    expect(h.started).toHaveLength(3);
    expect(statuses(h, second.orchestrationId)[0]).toBe('running');
  });

  it('keeps the checkout for a run paused on a question, until it is answered or stopped', async () => {
    const h = makeHarness({ producerReply: three });
    const res = await ask(h, { autoApprove: { maxItems: 2 } });
    if (!res.ok) throw new Error(res.error);
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'needsInput' });
    expect(statuses(h, res.orchestrationId)).toEqual(['paused', 'queued', 'proposed']);
    expect(h.started).toHaveLength(1);
    await h.transition('run-1', { kind: 'running', currentStepId: 's2' });
    await h.finish('run-1');
    expect(statuses(h, res.orchestrationId)).toEqual(['done', 'running', 'proposed']);
  });

  it('is not held by an item whose run is gone', async () => {
    const h = makeHarness({ producerReply: three });
    const first = await ask(h, { autoApprove: { maxItems: 1 } });
    if (!first.ok) throw new Error(first.error);
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'needsInput' });
    // The run is deleted out from under its item, which stays "paused".
    h.runs.delete('run-1');
    const second = await ask(h, { autoApprove: { maxItems: 1 } });
    if (!second.ok) throw new Error(second.error);
    expect(statuses(h, first.orchestrationId)[0]).toBe('paused');
    expect(statuses(h, second.orchestrationId)[0]).toBe('running');
  });

  it('lets a worker whose work only reads go ahead beside a writer, neither waiting nor holding, and marks its runs', async () => {
    const reader = { kind: 'worker' as const, workerId: 'w-review', workerName: 'Release Warden', onlyReads: true };
    const writer = { kind: 'worker' as const, workerId: 'w-fix', workerName: 'Fixer' };
    // Behind a writer: it doesn't wait.
    const h = makeHarness({ producerReply: three });
    await ask(h, { autoApprove: { maxItems: 1 }, origin: writer });
    const reads = await ask(h, { autoApprove: { maxItems: 1 }, origin: reader });
    if (!reads.ok) throw new Error(reads.error);
    expect(statuses(h, reads.orchestrationId)[0]).toBe('running');
    expect(h.started.map((s) => s.onlyReads)).toEqual([undefined, true]);
    // Ahead of a writer: it doesn't hold.
    const g = makeHarness({ producerReply: three });
    await ask(g, { autoApprove: { maxItems: 1 }, origin: reader });
    const writes = await ask(g, { autoApprove: { maxItems: 1 }, origin: writer });
    if (!writes.ok) throw new Error(writes.error);
    expect(statuses(g, writes.orchestrationId)[0]).toBe('running');
    // Two writers still take turns.
    const again = await ask(g, { autoApprove: { maxItems: 1 }, origin: writer });
    if (!again.ok) throw new Error(again.error);
    expect(statuses(g, again.orchestrationId)[0]).toBe('queued');
  });

  it('lets a run that only reads go ahead beside one that writes', async () => {
    const h = makeHarness({ producerReply: three });
    const writes = await ask(h, { autoApprove: { maxItems: 1 } });
    const reads = await ask(h, { autoApprove: { maxItems: 1 }, flowId: 'generated-answer' });
    if (!writes.ok || !reads.ok) throw new Error('park failed');
    expect(h.started.map((s) => s.flowId)).toEqual(['fix', 'generated-answer']);
  });

  it('frees the checkout when the run holding it is stopped, rejected or its batch deleted', async () => {
    for (const free of ['abort', 'abortItem', 'delete'] as const) {
      const h = makeHarness({ producerReply: three });
      const first = await ask(h, { autoApprove: { maxItems: 1 } });
      const second = await ask(h, { autoApprove: { maxItems: 1 } });
      if (!first.ok || !second.ok) throw new Error('park failed');
      if (free === 'abortItem') h.engine.abortItem({ id: first.orchestrationId, candidateId: 'one' });
      else h.engine[free]({ id: first.orchestrationId });
      await h.flush();
      expect(statuses(h, second.orchestrationId)[0]).toBe('running');
    }
  });
});

describe('stopping one item', () => {
  it('stops that run and lets the rest of the batch carry on', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 2, items: items(3) });
    if (!res.ok) throw new Error(res.error);
    const id = res.orchestrationId;
    expect(h.engine.abortItem({ id, candidateId: 'c0' })).toEqual({ ok: true });
    await h.flush();
    const batch = h.engine.get(id)!;
    expect(batch.items.map((i) => [i.status, i.note])).toEqual([
      ['failed', 'Stopped.'],
      ['running', undefined],
      ['running', undefined],
    ]);
    expect(h.runs.get('run-1')!.state.kind).toBe('aborted');
    expect(h.runs.get('run-2')!.state.kind).toBe('running');
    expect(batch.completedAt).toBeUndefined();
  });

  it('cancels one that was waiting or parked, and refuses one already over', async () => {
    const h = makeHarness();
    const res = await h.engine.startBatch({ title: 'b', projectPath: '/proj', maxConcurrent: 1, items: items(3) });
    if (!res.ok) throw new Error(res.error);
    const id = res.orchestrationId;
    expect(h.engine.abortItem({ id, candidateId: 'c1' })).toEqual({ ok: true });
    await h.transition('run-1', { kind: 'paused', nextStepId: 's2', reason: 'needsInput' });
    // The pause freed its slot, so the last one started; stop the parked one.
    expect(h.engine.abortItem({ id, candidateId: 'c0' })).toEqual({ ok: true });
    expect(h.engine.get(id)!.items.map((i) => i.status)).toEqual(['cancelled', 'cancelled', 'running']);
    expect(h.runs.get('run-1')!.state.kind).toBe('aborted');
    expect(h.engine.abortItem({ id, candidateId: 'c0' })).toMatchObject({ ok: false, error: expect.stringContaining('already stopped') });
    expect(h.engine.abortItem({ id, candidateId: 'nope' })).toMatchObject({ ok: false });
    expect(h.engine.abortItem({ id: 'nope', candidateId: 'c0' })).toMatchObject({ ok: false });
    await h.finish('run-2');
    expect(h.engine.get(id)!.completedAt).toBeDefined();
  });
});
