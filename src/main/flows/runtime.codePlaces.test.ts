// The server's limit on code runs, for every way a run goes on.
//
// The orchestrator only ever held back the runs it launched. One that was
// resumed, re-run or carried on after a restart went straight ahead, so a
// server set to 4 could have 5 going, with nobody in line. These drive the
// real FlowRuntimeImpl against the same queue.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { useTestHost } from '../testHost';
import type { FlowRun } from '../../shared/flows/schema';

const seeded = vi.hoisted(() => ({ runs: [] as FlowRun[] }));

useTestHost('/tmp/overcli-code-places-tests');
vi.mock('./runsStore', () => ({
  loadAllRuns: () => seeded.runs,
  saveRun: vi.fn(),
  deleteRun: vi.fn(),
}));
vi.mock('./storage', () => ({ loadAllFlows: () => [] }));

import { CodePlaces } from './pools';
import { FlowRuntimeImpl } from './runtime';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'overcli-places-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const flush = () => new Promise((r) => setTimeout(r, 0));

function pausedRun(id: string, over: Partial<FlowRun> = {}): FlowRun {
  return {
    id,
    flowId: 'f',
    flowSnapshot: {
      id: 'f',
      name: 'F',
      input: 'user_prompt',
      participants: [{ id: 'p', name: 'P', backend: 'claude', model: 'claude-sonnet-5', kind: 'primary' }],
      steps: [{ id: 'build', participantId: 'p', role: 'implementer', inputs: ['user_prompt'], tools: ['Read'], output: 'out.md' }],
      source: 'user',
      filePath: '/tmp/f.yaml',
    },
    projectPath: dir,
    worktreePath: dir,
    branchName: `agent/${id}`,
    sourceProjectPath: dir,
    userPrompt: 'do it',
    conversationIds: {},
    artifacts: {},
    state: { kind: 'paused', nextStepId: 'build', reason: 'interrupted' },
    createdAt: Date.now(),
    attempts: [],
    ...over,
  } as unknown as FlowRun;
}

function harness(runs: FlowRun[], cap: number) {
  seeded.runs = runs;
  const sends: string[] = [];
  const rt = new FlowRuntimeImpl(
    { send: (a: { conversationId: string }) => (sends.push(a.conversationId), { ok: true as const }), stop: () => {}, prewarm: () => {}, dropIfPrewarmed: () => {} } as never,
    () => {},
    () => [],
    () => ({ backends: {}, backendPaths: {}, disabledBackends: {} }) as never,
  );
  const places = new CodePlaces();
  places.setCap(() => cap);
  rt.codePlaces = places;
  return { rt, places, sends };
}

describe('code runs and the server limit', () => {
  it('has a resumed run wait in line, then go on when one ends', async () => {
    const h = harness([pausedRun('a'), pausedRun('b')], 1);
    expect(h.rt.resumeRun({ runId: 'a' }).ok).toBe(true);
    expect(h.rt.resumeRun({ runId: 'b' }).ok).toBe(true);
    await flush();
    expect(h.sends).toHaveLength(1);
    expect(h.places.running).toBe(1);
    expect(h.places.waiting).toBe(1);
    expect(h.rt.getRun('b')?.state.kind).toBe('running');
    expect(h.rt.getRun('b')?.waitingForPlace).toBeGreaterThan(0);

    h.rt.abortRun({ runId: 'a' });
    await flush();
    expect(h.sends).toHaveLength(2);
    expect(h.rt.getRun('b')?.waitingForPlace).toBeUndefined();
    expect(h.places.running).toBe(1);
  });

  it('has a re-run step wait too', async () => {
    const h = harness([pausedRun('a'), pausedRun('b', { state: { kind: 'done', success: true } as never })], 1);
    h.rt.resumeRun({ runId: 'a' });
    expect(h.rt.rerunFromStep({ runId: 'b', stepId: 'build' }).ok).toBe(true);
    await flush();
    expect(h.sends).toHaveLength(1);
    expect(h.places.waiting).toBe(1);
  });

  it('leaves the line when a waiting run is stopped or deleted', async () => {
    const h = harness([pausedRun('a'), pausedRun('b'), pausedRun('c')], 1);
    for (const runId of ['a', 'b', 'c']) h.rt.resumeRun({ runId });
    await flush();
    h.rt.abortRun({ runId: 'b' });
    h.rt.deleteRun({ runId: 'c', force: true });
    await flush();
    expect(h.places.waiting).toBe(0);
    h.rt.abortRun({ runId: 'a' });
    await flush();
    expect(h.sends).toHaveLength(1);
    expect(h.places.running).toBe(0);
  });

  it('does not take a run waiting in line for one that went silent', async () => {
    const h = harness([pausedRun('a'), pausedRun('b')], 1);
    h.rt.resumeRun({ runId: 'a' });
    h.rt.resumeRun({ runId: 'b' });
    await flush();
    const sweep = (at: number) => (h.rt as unknown as { sweepStuckSteps(now: number): void }).sweepStuckSteps(at);
    sweep(Date.now());
    (h.rt as unknown as { stepActivity: Map<string, number> }).stepActivity.set('a', Date.now() + 1e12);
    sweep(Date.now() + 1e11);
    expect(h.rt.getRun('b')?.state.kind).toBe('running');
    expect(h.places.waiting).toBe(1);
  });

  it('lets a run that works in place by', async () => {
    const h = harness([pausedRun('a'), pausedRun('b', { worktreePath: undefined, branchName: undefined })], 1);
    h.rt.resumeRun({ runId: 'a' });
    h.rt.resumeRun({ runId: 'b' });
    await flush();
    expect(h.sends).toHaveLength(2);
    expect(h.places.running).toBe(1);
  });

  it('has a worker\'s run with no checkout wait among the light runs', async () => {
    const bare = { worktreePath: undefined, branchName: undefined, workerId: 'w1' };
    const h = harness([pausedRun('a'), pausedRun('b', bare), pausedRun('c', bare)], 1);
    const light = new CodePlaces();
    light.setCap(() => 1);
    h.rt.lightPlaces = light;
    for (const runId of ['a', 'b', 'c']) h.rt.resumeRun({ runId });
    await flush();
    expect(h.sends).toHaveLength(2);
    expect([h.places.running, light.running, light.waiting]).toEqual([1, 1, 1]);
    h.rt.abortRun({ runId: 'b' });
    await flush();
    expect(h.sends).toHaveLength(3);
    h.rt.abortRun({ runId: 'c' });
    await flush();
    expect([h.places.running, light.running]).toEqual([1, 0]);
  });

  it('holds a start of its own before anything is checked out, and gives the place back if it fails', async () => {
    const h = harness([pausedRun('a')], 1);
    h.rt.resumeRun({ runId: 'a' });
    await flush();
    const now = vi.fn(async () => ({ ok: false as const, error: 'no' }));
    (h.rt as unknown as { startRunNow: unknown }).startRunNow = now;
    const started = h.rt.startRun({ flowId: 'f', projectPath: dir, userPrompt: 'x', runIn: 'worktree' });
    await flush();
    expect(now).not.toHaveBeenCalled();
    h.rt.abortRun({ runId: 'a' });
    expect(await started).toEqual({ ok: false, error: 'no' });
    expect(now).toHaveBeenCalledTimes(1);
    expect(h.places.running).toBe(0);
    // In place, or with a place from its batch: no second one.
    await h.rt.startRun({ flowId: 'f', projectPath: dir, userPrompt: 'x', runIn: 'cwd' });
    await h.rt.startRun({ flowId: 'f', projectPath: dir, userPrompt: 'x', runIn: 'worktree', codePlace: 'item' });
    expect(now).toHaveBeenLastCalledWith(expect.objectContaining({ codePlace: 'item' }));
  });

  it('has a follow-up in a finished run\'s checkout wait, and gives the place back after', async () => {
    const done = pausedRun('b', { state: { kind: 'done', success: true } as never, conversationIds: { p: 'conv-b' } as never });
    const h = harness([pausedRun('a'), done], 1);
    h.rt.resumeRun({ runId: 'a' });
    await flush();
    void h.rt.chatWithRun({ runId: 'b', text: 'now split it by region' });
    await flush();
    expect(h.sends).not.toContain('conv-b');
    h.rt.abortRun({ runId: 'a' });
    await flush();
    expect(h.sends).toContain('conv-b');
    expect(h.places.running).toBe(1);
    for (const [, heard] of (h.rt as unknown as { finalizeWaiters: Map<string, () => void> }).finalizeWaiters) heard();
    await flush();
    expect(h.places.running).toBe(0);
  });

  it('checks out repos its workspace gained only with a place, once, and not for a run stopped meanwhile', async () => {
    const h = harness([pausedRun('a'), pausedRun('b'), pausedRun('c')], 1);
    h.rt.resumeRun({ runId: 'a' });
    await flush();
    const adopted: string[] = [];
    const inner = h.rt as unknown as { pendingWorkspaceMembers(r: FlowRun): unknown[]; adoptWorkspaceMembers(r: FlowRun): Promise<void> };
    inner.pendingWorkspaceMembers = (r) => (adopted.includes(r.id) ? [] : [{ name: 'new' }]);
    inner.adoptWorkspaceMembers = async (r) => void adopted.push(r.id);
    h.rt.resumeRun({ runId: 'b' });
    h.rt.resumeRun({ runId: 'b' });
    h.rt.resumeRun({ runId: 'c' });
    h.rt.abortRun({ runId: 'c' });
    await flush();
    expect(adopted).toEqual([]);
    h.rt.abortRun({ runId: 'a' });
    await flush();
    expect(adopted).toEqual(['b']);
    expect(h.sends).toHaveLength(2);
    expect(h.rt.getRun('b')?.state.kind).toBe('running');
    expect(h.places.running).toBe(1);
    h.rt.abortRun({ runId: 'b' });
    await flush();
    expect(h.places.running).toBe(0);
    expect(h.rt.getRun('c')?.state.kind).toBe('aborted');
  });
});
