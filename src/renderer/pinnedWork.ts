// What a pin protects from bulk archive and cleanup.
//
// A pin names one chat or run, but the disk behind it can belong to something
// else: a workspace agent's trees hang off hidden member chats, and a chat
// opened on a flow run borrows the run's trees. Keeping the pinned row while
// removing those would leave it pointing at nothing, so they are held too.

import type { Conversation, UUID, WorktreeSweepEntry } from '@shared/types';
import type { FlowRun } from '@shared/flows/schema';
import { runTabKey } from './conversationTabs';

export interface PinHolds {
  convIds: Set<UUID>;
  runIds: Set<UUID>;
  worktreePaths: Set<string>;
}

export function pinHolds(args: {
  /// `settings.pinnedWork`: tab keys.
  pinned: readonly string[] | undefined;
  owners: Array<{ conversations?: Conversation[] }>;
  runs: FlowRun[];
}): PinHolds {
  const holds: PinHolds = { convIds: new Set(), runIds: new Set(), worktreePaths: new Set() };
  if (!args.pinned?.length) return holds;
  const pinned = new Set(args.pinned);
  const convs = args.owners.flatMap((o) => o.conversations ?? []);

  for (const c of convs) {
    if (!pinned.has(c.id)) continue;
    holds.convIds.add(c.id);
    for (const id of c.workspaceAgentMemberIds ?? []) holds.convIds.add(id);
    for (const t of c.adoptedWorkspaceWorktrees ?? []) holds.worktreePaths.add(t.worktreePath);
  }
  for (const c of convs) {
    if (holds.convIds.has(c.id) && c.worktreePath) holds.worktreePaths.add(c.worktreePath);
  }
  for (const run of args.runs) {
    const trees = [run.worktreePath, ...(run.workspaceWorktrees ?? []).map((m) => m.worktreePath)];
    if (!pinned.has(runTabKey(run.id)) && !trees.some((t) => t && holds.worktreePaths.has(t))) continue;
    holds.runIds.add(run.id);
    for (const id of Object.values(run.conversationIds)) holds.convIds.add(id);
  }
  return holds;
}

/// Scan results with everything a pin holds filed as live, which is what every
/// cleanup path already refuses to touch. Derived rather than stored, so
/// unpinning puts a row straight back without a rescan.
export function holdPinned(entries: WorktreeSweepEntry[], holds: PinHolds): WorktreeSweepEntry[] {
  return entries.map((e) => {
    const claim = e.claim;
    const held =
      holds.worktreePaths.has(e.worktreePath) ||
      (!!claim?.runId && holds.runIds.has(claim.runId)) ||
      (!!claim?.convId && holds.convIds.has(claim.convId)) ||
      (claim?.adoptedConvIds ?? []).some((id) => holds.convIds.has(id));
    if (!held || e.bucket === 'foreign') return e;
    return { ...e, bucket: 'live', claim: claim && { ...claim, pinned: true } };
  });
}
