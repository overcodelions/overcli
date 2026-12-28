import { describe, expect, it } from 'vitest';

import type { FlowRun } from '@shared/flows/schema';
import type { Orchestration, OrchestrationItem } from '@shared/flows/orchestration';
import { batchHeadline, batchTickets, boardColumns, isOldNews, itemDetail, sharedFlowId, spanLabel, splitTicket } from './batchStory';

const item = (status: OrchestrationItem['status'], extra: Partial<OrchestrationItem> = {}) =>
  ({ candidate: { id: 'c', title: 't', prompt: '', note: 'one small fix' }, flowId: 'f', status, ...extra }) as OrchestrationItem;
const batch = (extra: Partial<Orchestration>) =>
  ({ id: 'b', title: 'Batch · 2 asks', projectPath: '/p', maxConcurrent: 1, createdAt: 1, items: [], ...extra }) as Orchestration;
const producer = { prompt: 'fix these\n\nABC-1  and ABC-2', reply: '' };

describe('batchHeadline', () => {
  it('shows what you asked when the title only counts', () => {
    expect(batchHeadline(batch({ producer }))).toBe('fix these ABC-1 and ABC-2');
    expect(batchHeadline(batch({ title: 'Batch', producer }))).toBe('fix these ABC-1 and ABC-2');
    expect(batchHeadline(batch({}))).toBe('Batch · 2 asks');
  });
  it('keeps a real title, and never shows an assembled prompt', () => {
    expect(batchHeadline(batch({ title: 'Papercuts', producer }))).toBe('Papercuts');
    const schedule = { kind: 'schedule', scheduleId: 's', scheduleName: 'Nightly' } as const;
    expect(batchHeadline(batch({ producer, origin: schedule }))).toBe('Batch · 2 asks');
    const worker = { kind: 'worker', workerId: 'w', workerName: 'W' } as const;
    expect(batchHeadline(batch({ title: 'W · shift', producer, origin: worker }))).toBe('W · shift');
    expect(batchHeadline(batch({ producer, origin: { ...worker, errand: 'check it' } }))).toBe('check it');
  });
});

describe('splitTicket', () => {
  it('lifts a leading key, with or without punctuation', () => {
    expect(splitTicket('ABC-12: Fix it')).toEqual({ ticket: 'ABC-12', text: 'Fix it' });
    expect(splitTicket('ABC-12 Fix it')).toEqual({ ticket: 'ABC-12', text: 'Fix it' });
    expect(splitTicket('ABC-12 - Fix it')).toEqual({ ticket: 'ABC-12', text: 'Fix it' });
  });
  it('leaves other titles whole', () => {
    expect(splitTicket('Fix ABC-12')).toEqual({ text: 'Fix ABC-12' });
    expect(splitTicket('ABC-12')).toEqual({ text: 'ABC-12' });
  });
});

it('names a flow only when every item runs it', () => {
  expect(sharedFlowId(batch({ items: [item('done'), item('queued')] }))).toBe('f');
  expect(sharedFlowId(batch({ items: [item('done'), item('done', { flowId: 'g' })] }))).toBeUndefined();
});

it('says how long in minutes and hours', () => {
  expect([20_000, 17 * 60_000, 80 * 60_000].map(spanLabel)).toEqual(['under 1m', '17m', '1h 20m']);
});

describe('itemDetail', () => {
  const run = (state: FlowRun['state'], extra = {}) =>
    ({ state, flowSnapshot: { steps: [{ id: 'plan' }, { id: 'code-review' }] }, ...extra }) as unknown as FlowRun;

  it('says why a paused run stopped, even when the run is gone', () => {
    const paused = run({ kind: 'paused', nextStepId: 'code-review', reason: 'preStep' });
    expect(itemDetail(item('paused'), paused)).toEqual({ text: 'Stopped at a checkpoint, before code review', tone: 'waiting' });
    expect(itemDetail(item('paused'))?.tone).toBe('waiting');
  });
  it('says where a running one is and what failed', () => {
    expect(itemDetail(item('running'), run({ kind: 'running', currentStepId: 'code-review' }))?.text).toBe(
      'Working on code review (step 2 of 2)',
    );
    expect(itemDetail(item('failed', { note: 'no disk' }))).toEqual({ text: 'no disk', tone: 'failed' });
  });
  it('prefers the outcome over the note once done', () => {
    const done = run({ kind: 'done', success: true }, { digest: { headline: 'Fixed in one query' } });
    expect(itemDetail(item('done'), done)?.text).toBe('Fixed in one query');
    expect(itemDetail(item('done'))?.text).toBe('one small fix');
  });
});

describe('isOldNews', () => {
  const DAY = 86_400_000;
  it('is a clean finish more than a day ago', () => {
    const b = batch({ completedAt: 1000, items: [item('done'), item('cancelled')] });
    expect(isOldNews(b, 1000 + DAY + 1)).toBe(true);
    expect(isOldNews(b, 1000 + DAY / 2)).toBe(false);
  });
  it('never hides work that is going or needs you', () => {
    expect(isOldNews(batch({ items: [item('paused')] }), 9 * DAY)).toBe(false);
    expect(isOldNews(batch({ completedAt: 1, items: [item('done'), item('failed')] }), 9 * DAY)).toBe(false);
  });
});

it('runs the board from queued to done, last finished first, keeping empty columns', () => {
  const a = batch({ id: 'a', items: [item('done', { finishedAt: 5 }), item('failed'), item('proposed')] });
  const b = batch({ id: 'b', items: [item('paused'), item('done', { finishedAt: 9 }), item('cancelled')] });
  const cols = boardColumns([a, b]).map((c) => [c.key, c.entries.map((e) => `${e.batch.id}${e.index}`)]);
  expect(cols).toEqual([
    ['queued', []],
    ['running', []],
    ['needsYou', ['a1', 'b0']],
    ['done', ['b1', 'a0']],
    ['cancelled', ['b2']],
  ]);
  expect(boardColumns([]).map((c) => c.key)).toEqual(['queued', 'running', 'needsYou', 'done']);
});

it('names a batch by its tickets, the first three', () => {
  const t = (title: string) => item('done', { candidate: { id: title, title, prompt: '' } });
  expect(batchTickets(batch({ items: [t('A-1: x'), t('A-1 y'), t('plain')] }))).toBe('A-1');
  expect(batchTickets(batch({ items: ['A-1 x', 'A-2 x', 'A-3 x', 'A-4 x'].map(t) }))).toBe('A-1, A-2, A-3 +1');
  expect(batchTickets(batch({ items: [t('plain')] }))).toBeUndefined();
});
