import { describe, expect, it } from 'vitest';
import type { Conversation, WorktreeSweepEntry } from '@shared/types';
import type { FlowRun } from '@shared/flows/schema';
import { DEFAULT_CLEANUP_RULES } from '@shared/cleanupRules';
import { estimateTidyCandidates } from './components/sheets/cleanupNudge';
import { isActionable, pickRetirable, planCleanup } from './components/sheets/cleanup';
import { holdPinned, pinHolds } from './pinnedWork';

const conv = (id: string, over: Partial<Conversation> = {}) => ({ id, name: id, createdAt: 1, ...over }) as Conversation;
const run = (id: string, over: Partial<FlowRun> = {}) =>
  ({ id, flowId: 'audit', conversationIds: {}, state: { kind: 'done', success: true }, createdAt: 1, ...over }) as unknown as FlowRun;
const tree = (path: string, claim: Partial<NonNullable<WorktreeSweepEntry['claim']>>, over: Partial<WorktreeSweepEntry> = {}) =>
  ({
    worktreePath: path,
    projectPath: '/acme',
    projectName: 'acme',
    branchName: 'feat/x',
    baseBranch: 'main',
    bucket: 'reclaimable',
    dirtyFiles: 0,
    commitsAhead: 0,
    isMergedIntoBase: true,
    sizeKb: 1,
    claim: { worktreePath: path, title: path, activeAt: 1, kind: claim.runId ? 'run' : 'conversation', ...claim },
    ...over,
  }) as WorktreeSweepEntry;

const rules = { ...DEFAULT_CLEANUP_RULES, keepPerProducer: 0 };
const NOW = 1_700_000_000_000;

describe('pinHolds', () => {
  it('holds nothing without pins', () => {
    const holds = pinHolds({ pinned: undefined, owners: [{ conversations: [conv('a')] }], runs: [run('r')] });
    expect([holds.convIds.size, holds.runIds.size, holds.worktreePaths.size]).toEqual([0, 0, 0]);
  });

  it("holds a pinned workspace agent's members, whose trees are its own", () => {
    const holds = pinHolds({
      pinned: ['lead'],
      owners: [
        { conversations: [conv('m1', { worktreePath: '/wt/m1' }), conv('other', { worktreePath: '/wt/o' })] },
        { conversations: [conv('lead', { workspaceAgentMemberIds: ['m1'] })] },
      ],
      runs: [],
    });
    expect([...holds.convIds]).toEqual(['lead', 'm1']);
    expect([...holds.worktreePaths]).toEqual(['/wt/m1']);
  });

  it('holds a pinned run with its chats, and a run whose tree a pinned chat borrowed', () => {
    const holds = pinHolds({
      pinned: ['run:r1', 'borrower', 'wsBorrower'],
      owners: [
        {
          conversations: [
            conv('borrower', { worktreePath: '/wt/r2', adoptedWorktree: true }),
            conv('wsBorrower', { adoptedWorkspaceWorktrees: [{ name: 'api', worktreePath: '/wt/r3-api' }] }),
          ],
        },
      ],
      runs: [
        run('r1', { conversationIds: { planner: 'p1' } }),
        run('r2', { worktreePath: '/wt/r2' }),
        run('r3', { workspaceWorktrees: [{ worktreePath: '/wt/r3-api' }] as FlowRun['workspaceWorktrees'] }),
        run('r4', { worktreePath: '/wt/r4' }),
      ],
    });
    expect([...holds.runIds]).toEqual(['r1', 'r2', 'r3']);
    expect(holds.convIds.has('p1')).toBe(true);
  });
});

describe('holdPinned', () => {
  const holds = { convIds: new Set(['a']), runIds: new Set(['r1']), worktreePaths: new Set<string>() };
  const entries = [
    tree('/wt/a', { convId: 'a' }),
    tree('/wt/b', { convId: 'b' }),
    tree('/wt/r1-api', { runId: 'r1' }),
    tree('/wt/r1-web', { runId: 'r1' }, { bucket: 'has-work' }),
    tree('/wt/r2', { runId: 'r2', adoptedConvIds: ['a'] }),
  ];

  it('keeps held trees out of selection, removal and auto-tidy', () => {
    const out = holdPinned(entries, holds);
    expect(out.filter(isActionable).map((e) => e.worktreePath)).toEqual(['/wt/b']);
    expect(pickRetirable(out, rules, NOW).map((e) => e.worktreePath)).toEqual(['/wt/b']);
    const plan = planCleanup(out);
    expect(plan.removeAgentIds).toEqual(['b']);
    expect(plan.removeRunIds).toEqual([]);
    expect(plan.removeAdoptedIds).toEqual([]);
  });

  it('leaves the scan itself alone, so unpinning puts a row back', () => {
    holdPinned(entries, holds);
    expect(entries[0].bucket).toBe('reclaimable');
  });
});

it('the sidebar count leaves pinned work out', () => {
  const owners = [{ conversations: [conv('a', { worktreePath: '/wt/a' }), conv('b', { worktreePath: '/wt/b' })] }];
  const runs = [run('r1', { worktreePath: '/wt/r1' })];
  const count = (pinned: string[]) =>
    estimateTidyCandidates({ owners, runs, runningById: {}, rules, holds: pinHolds({ pinned, owners, runs }), now: NOW });
  expect(count([])).toBe(3);
  expect(count(['a', 'run:r1'])).toBe(1);
});
