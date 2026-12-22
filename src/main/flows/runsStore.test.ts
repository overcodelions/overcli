import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTestHost } from '../testHost';

let userDataDir = '';
const { mockGetPath } = vi.hoisted(() => ({
  mockGetPath: vi.fn(() => userDataDir),
}));

useTestHost(mockGetPath);

import type { FlowRun } from '../../shared/flows/schema';
import { deleteRun, flushRuns, loadAllRuns, saveRun } from './runsStore';

const MAX_ARTIFACT_BYTES = 256 * 1024;

function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    id: 'run-1',
    flowId: 'solve-ticket',
    flowSnapshot: {
      id: 'solve-ticket',
      name: 'Solve ticket',
      input: 'user_prompt',
      participants: [
        {
          id: 'primary',
          name: 'Primary',
          backend: 'claude',
          model: 'claude-sonnet-4-6',
          kind: 'primary',
        },
      ],
      steps: [
        {
          id: 'plan',
          participantId: 'primary',
          role: 'planner',
          inputs: ['user_prompt'],
          tools: ['Read'],
          output: 'plan.md',
        },
      ],
      source: 'user',
      filePath: '/tmp/solve-ticket.yaml',
    },
    projectPath: '/tmp/project',
    userPrompt: 'Fix the bug',
    conversationIds: {},
    artifacts: {},
    state: { kind: 'done', success: true },
    createdAt: 1,
    attempts: [],
    ...overrides,
  };
}

function runDir(): string {
  return path.join(userDataDir, 'flow-runs');
}

function runPath(id: string): string {
  return path.join(runDir(), `${id}.json`);
}

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runs-'));
  mockGetPath.mockReturnValue(userDataDir);
});

afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('saveRun', () => {
  it('truncates oversized artifact bodies before writing them to disk', async () => {
    const bigBody = 'a'.repeat(MAX_ARTIFACT_BYTES + 17);
    saveRun(
      makeRun({
        artifacts: {
          diff: {
            name: 'diff',
            kind: 'diff',
            body: bigBody,
            producedByStepId: 'build',
            producedAt: 123,
          },
        },
      }),
    );
    await flushRuns();

    const stored = JSON.parse(fs.readFileSync(runPath('run-1'), 'utf8')) as FlowRun;
    expect(stored.artifacts.diff.body).toContain('truncated 17 characters when persisted');
    expect(stored.artifacts.diff.body.startsWith('a'.repeat(MAX_ARTIFACT_BYTES))).toBe(true);
  });
});

describe('deleteRun', () => {
  it('removes the persisted run file when it exists', async () => {
    saveRun(makeRun({ id: 'run-delete' }));
    await flushRuns();
    expect(fs.existsSync(runPath('run-delete'))).toBe(true);

    deleteRun('run-delete');

    expect(fs.existsSync(runPath('run-delete'))).toBe(false);
  });
});

describe('loadAllRuns', () => {
  it('returns runs sorted by newest createdAt first', () => {
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(runPath('old'), JSON.stringify(makeRun({ id: 'old', createdAt: 1 })));
    fs.writeFileSync(runPath('new'), JSON.stringify(makeRun({ id: 'new', createdAt: 20 })));
    fs.writeFileSync(runPath('mid'), JSON.stringify(makeRun({ id: 'mid', createdAt: 10 })));

    const runs = loadAllRuns();

    expect(runs.map((run) => run.id)).toEqual(['new', 'mid', 'old']);
  });

  it('demotes running runs to paused(interrupted) but restores paused runs as-is', async () => {
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(
      runPath('running'),
      JSON.stringify(
        makeRun({
          id: 'running',
          state: { kind: 'running', currentStepId: 'plan' },
          // A dangling in-flight attempt for the interrupted step.
          attempts: [{ stepId: 'plan', startedAt: 5, conversationId: 'conv-1' }],
        }),
      ),
    );
    const pausedState = { kind: 'paused', nextStepId: 'plan', reason: 'failure' } as const;
    fs.writeFileSync(
      runPath('paused'),
      JSON.stringify(makeRun({ id: 'paused', state: pausedState })),
    );

    const runs = loadAllRuns();
    // loadAllRuns persists the corrected state via the now-async saveRun, so
    // flush before asserting the on-disk write landed.
    await flushRuns();

    const byId = Object.fromEntries(runs.map((run) => [run.id, run.state]));
    // A `running` run died mid-step → demoted to paused(interrupted) pointing
    // at the step it died on, and the fix is persisted so a second restart is
    // a no-op. Earlier work is kept; resume re-runs the interrupted step.
    expect(byId.running).toEqual({ kind: 'paused', nextStepId: 'plan', reason: 'interrupted' });
    expect(JSON.parse(fs.readFileSync(runPath('running'), 'utf8')).state).toEqual({
      kind: 'paused',
      nextStepId: 'plan',
      reason: 'interrupted',
    });
    // The dangling attempt is closed out as aborted so the timeline is honest.
    const restored = runs.find((r) => r.id === 'running')!;
    expect(restored.attempts[0].outcome).toBe('aborted');
    expect(restored.attempts[0].endedAt).toBeGreaterThan(0);
    // A `paused` run sits between steps with no live subprocess → survives
    // restart untouched, so it stays resumable via resumeRun.
    expect(byId.paused).toEqual(pausedState);
    expect(JSON.parse(fs.readFileSync(runPath('paused'), 'utf8')).state).toEqual(pausedState);
  });
});

describe('loadAllRuns path canonicalization', () => {
  // `caseSensitiveFs()` reads `process.platform`, and the rewrite is a
  // deliberate no-op on Linux where the two spellings are two directories.
  // Pin it, or this asserts macOS behaviour and goes red on Ubuntu CI.
  function onPlatform<T>(value: string, body: () => T): T {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...original, value });
    try {
      return body();
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  }

  /// The same directory as `userDataDir`, spelled the way a run written
  /// before the app declared its `productName` spelled it.
  function staleDataDir(): string {
    return path.join(path.dirname(userDataDir), path.basename(userDataDir).toUpperCase());
  }

  it('rewrites every stale userData path on a run, and persists the fix', async () => {
    const stale = staleDataDir();
    const wsRoot = path.join(stale, 'workspaces', 'ws-1');
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(
      runPath('run-1'),
      JSON.stringify(
        makeRun({
          projectPath: path.join(stale, 'coordinators', 'run-1'),
          sourceProjectPath: wsRoot,
          worktreePath: path.join(stale, 'coordinators', 'run-1', 'repo'),
          dismissedWorkspaceMemberPaths: [path.join(wsRoot, 'repo')],
          workspaceWorktrees: [
            {
              name: 'repo',
              projectPath: path.join(wsRoot, 'repo'),
              worktreePath: path.join(stale, 'coordinators', 'run-1', 'repo'),
              branchName: 'flow/run-1',
            },
          ],
          baselineCommitsByMember: {
            repo: { path: path.join(wsRoot, 'repo'), commit: 'abc123' },
          },
        }),
      ),
    );

    const [run] = onPlatform('darwin', () => loadAllRuns());
    await flushRuns();

    const canonicalWs = path.join(userDataDir, 'workspaces', 'ws-1');
    expect(run.sourceProjectPath).toBe(canonicalWs);
    expect(run.projectPath).toBe(path.join(userDataDir, 'coordinators', 'run-1'));
    expect(run.worktreePath).toBe(path.join(userDataDir, 'coordinators', 'run-1', 'repo'));
    expect(run.dismissedWorkspaceMemberPaths).toEqual([path.join(canonicalWs, 'repo')]);
    expect(run.workspaceWorktrees![0]).toMatchObject({
      projectPath: path.join(canonicalWs, 'repo'),
      worktreePath: path.join(userDataDir, 'coordinators', 'run-1', 'repo'),
    });
    expect(run.baselineCommitsByMember!.repo.path).toBe(path.join(canonicalWs, 'repo'));
    // Written back, so the stale spelling is not carried forward and a second
    // load has nothing to do.
    const stored = JSON.parse(fs.readFileSync(runPath('run-1'), 'utf8')) as FlowRun;
    expect(stored.sourceProjectPath).toBe(canonicalWs);
  });

  it('leaves a run whose paths are already canonical alone, without rewriting it', async () => {
    const canonical = path.join(userDataDir, 'workspaces', 'ws-1');
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(
      runPath('run-1'),
      JSON.stringify(makeRun({ projectPath: canonical })),
    );
    // Pinned well into the past so the "unchanged" assertion can't pass
    // merely because a rewrite landed inside the same filesystem tick.
    const before = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(runPath('run-1'), before, before);

    const [run] = onPlatform('darwin', () => loadAllRuns());
    await flushRuns();

    expect(run.projectPath).toBe(canonical);
    expect(fs.statSync(runPath('run-1')).mtimeMs).toBe(before.getTime());
  });

  it('does not touch a project path that lives outside userData', async () => {
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(
      runPath('run-1'),
      JSON.stringify(makeRun({ projectPath: '/Users/bob/git/overcli' })),
    );

    const [run] = onPlatform('darwin', () => loadAllRuns());
    await flushRuns();

    expect(run.projectPath).toBe('/Users/bob/git/overcli');
  });
});

describe('models dropped since the run was saved', () => {
  it('moves the snapshot and overrides on, so a paused run can continue', async () => {
    const run = makeRun({
      state: { kind: 'paused', nextStepId: 'plan', reason: 'preStep' },
      modelOverrides: { primary: 'claude-opus-5' },
    });
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(runPath(run.id), JSON.stringify(run));
    const [loaded] = loadAllRuns();
    expect(loaded.flowSnapshot.participants[0].model).toBe('claude-sonnet-5-5');
    expect(loaded.modelOverrides).toEqual({ primary: 'claude-opus-5-5' });
  });
});
