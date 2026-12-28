// What a batch says about itself on the Batches page: the ask it came from,
// how long it took, and where each item got to. The records already hold all
// of this; "Batch · 4 asks" and a column of "done" showed none of it.

import type { Flow, FlowRun } from '@shared/flows/schema';
import type { Orchestration, OrchestrationItem } from '@shared/flows/orchestration';
import { PAUSE_TEXT } from './components/workers/pauseCopy';
import { elapsedLabel } from './components/workers/nowCards';

/// The title the Launch button gives every batch. It only counts.
const COUNT_TITLE = /^Batch( · \d+ asks?)?$/;

/// The headline of a batch: what you typed to get it, when the title is only a
/// count. A worker's or schedule's producer prompt is an assembled planning
/// prompt, never something a person said, so those keep their title.
export function batchHeadline(batch: Orchestration): string {
  if (batch.origin?.kind === 'worker') return batch.origin.errand?.trim() || batch.title;
  if (batch.origin?.kind === 'schedule' || !COUNT_TITLE.test(batch.title)) return batch.title;
  return batch.producer?.prompt.replace(/\s+/g, ' ').trim() || batch.title;
}

/// "ABC-12: Fix the thing" → its ticket and the rest, so a list of tickets
/// scans by title with the keys lined up as keys.
export function splitTicket(title: string): { ticket?: string; text: string } {
  const m = /^([A-Z][A-Z0-9]*-\d+)\s*[:–—-]?\s+(\S.*)$/.exec(title.trim());
  return m ? { ticket: m[1], text: m[2] } : { text: title };
}

/// "ABC-1, ABC-2, ABC-3 +4": what a batch covered, for its folded line.
/// Undefined when its asks aren't tickets.
export function batchTickets(batch: Orchestration): string | undefined {
  const keys = [...new Set(batch.items.flatMap((i) => splitTicket(i.candidate.title).ticket ?? []))];
  if (keys.length === 0) return undefined;
  return keys.slice(0, 3).join(', ') + (keys.length > 3 ? ` +${keys.length - 3}` : '');
}

/// The one flow every item runs, or undefined when they differ. Said once on
/// the batch instead of on every row.
export function sharedFlowId(batch: Orchestration): string | undefined {
  const first = batch.items[0]?.flowId;
  return first && batch.items.every((i) => i.flowId === first) ? first : undefined;
}

/// "17m", "1h 20m", "under 1m".
export function spanLabel(ms: number): string {
  return ms < 60_000 ? 'under 1m' : elapsedLabel(ms);
}

const stepWords = (id: string) => id.replace(/[-_]+/g, ' ');

/// The line under an item's title: where it is or why it stopped, and
/// otherwise what it was about.
export function itemDetail(
  item: OrchestrationItem,
  run?: FlowRun,
  flow?: Flow,
): { text: string; tone: 'waiting' | 'failed' | 'plain' } | null {
  if (item.status === 'paused') {
    if (run?.state.kind !== 'paused') return { text: 'Stopped, waiting for you', tone: 'waiting' };
    return {
      text: `${PAUSE_TEXT[run.state.reason]}, before ${stepWords(run.state.nextStepId)}`,
      tone: 'waiting',
    };
  }
  if (item.status === 'failed' && item.note) return { text: item.note, tone: 'failed' };
  if (item.status === 'running' && run?.state.kind === 'running') {
    const id = run.state.currentStepId;
    const steps = (run.flowSnapshot ?? flow)?.steps ?? [];
    const at = steps.findIndex((s) => s.id === id);
    const where = at >= 0 ? ` (step ${at + 1} of ${steps.length})` : '';
    return { text: `Working on ${stepWords(id)}${where}`, tone: 'plain' };
  }
  const text = (item.status === 'done' && run?.digest?.headline) || item.note || item.candidate.note;
  return text ? { text, tone: 'plain' } : null;
}

const DAY = 86_400_000;

/// A batch with nothing left to say: finished over a day ago, nothing in it
/// waiting on you. The list folds these to a line.
export function isOldNews(batch: Orchestration, now: number): boolean {
  return (
    !!batch.completedAt &&
    now - batch.completedAt > DAY &&
    batch.items.every((i) => i.status === 'done' || i.status === 'cancelled')
  );
}

export type BoardColumnKey = 'needsYou' | 'running' | 'queued' | 'done' | 'cancelled';
export interface BoardEntry {
  batch: Orchestration;
  item: OrchestrationItem;
  /// Into `batch.items`.
  index: number;
}

const BOARD_COLUMN: Partial<Record<OrchestrationItem['status'], BoardColumnKey>> = {
  paused: 'needsYou',
  failed: 'needsYou',
  running: 'running',
  queued: 'queued',
  done: 'done',
  cancelled: 'cancelled',
};
const BOARD_ORDER: BoardColumnKey[] = ['queued', 'running', 'needsYou', 'done', 'cancelled'];

/// Every item across the batches by where it has got to, left to right. The four columns are
/// always there, so each keeps its place and an empty one says so; Cancelled
/// only turns up when something was.
/// Proposed items aren't here: they are approved as a batch, above the board.
export function boardColumns(batches: Orchestration[]): { key: BoardColumnKey; entries: BoardEntry[] }[] {
  const all = batches.flatMap((batch) => batch.items.map((item, index) => ({ batch, item, index })));
  return BOARD_ORDER.map((key) => {
    const entries = all.filter((e) => BOARD_COLUMN[e.item.status] === key);
    // What finished last is what you came to read.
    if (key === 'done') entries.sort((a, b) => (b.item.finishedAt ?? 0) - (a.item.finishedAt ?? 0));
    return { key, entries };
  }).filter((c) => c.key !== 'cancelled' || c.entries.length > 0);
}
