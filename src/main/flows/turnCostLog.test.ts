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

vi.mock('../diagnostics', () => ({
  log: vi.fn(),
}));

async function fresh() {
  vi.resetModules();
  return { turns: await import('./turnCostLog'), runs: await import('./runSummaryLog') };
}

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-turn-costs-'));
});

afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('turn costs', () => {
  it('keeps each priced turn, and nothing for a free one', async () => {
    const { turns } = await fresh();
    turns.appendTurnCost({ costUSD: 0.42, backend: 'claude', model: 'claude-opus-5-5', kind: 'planning', workerId: 'w1', at: 1000 });
    turns.appendTurnCost({ costUSD: 0, backend: 'ollama', model: 'qwen3.5:9b', kind: 'planning', workerId: 'w1' });
    turns.appendTurnCost({ costUSD: 0.1, backend: 'claude', model: 'claude-sonnet-5-5', kind: 'slack', at: 2000 });
    expect(turns.loadTurnCosts().map((t) => [t.kind, t.costUSD, t.workerId])).toEqual([
      ['planning', 0.42, 'w1'],
      ['slack', 0.1, undefined],
    ]);
    // Only the worker's own, in the window.
    expect(turns.workerTurnCostsBetween(0).map((t) => t.costUSD)).toEqual([0.42]);
    expect(turns.workerTurnCostsBetween(1500)).toEqual([]);
  });

  it('skips a torn line rather than losing the rest', async () => {
    const { turns } = await fresh();
    turns.appendTurnCost({ costUSD: 1, backend: 'claude', model: 'm', kind: 'team', workerId: 'w1' });
    fs.appendFileSync(path.join(userDataDir, 'turn-costs.jsonl'), '{"id":"half');
    turns.appendTurnCost({ costUSD: 2, backend: 'claude', model: 'm', kind: 'team', workerId: 'w1' });
    expect(turns.loadTurnCosts().map((t) => t.costUSD)).toEqual([1]);
  });

  it("counts a worker's turns in its spend, beside its runs", async () => {
    const { turns, runs } = await fresh();
    turns.appendTurnCost({ costUSD: 1.5, backend: 'claude', model: 'claude-opus-5-5', kind: 'planning', workerId: 'w1', at: 5000 });
    turns.appendTurnCost({ costUSD: 9, backend: 'claude', model: 'claude-opus-5-5', kind: 'slack', at: 5000 });
    expect(runs.workerSpendSince('w1', 0)).toBe(1.5);
    expect(runs.workerSpendByWorkerSince(0).get('w1')).toBe(1.5);
    expect(runs.workerRunCostsBetween(0, 10_000)).toEqual([expect.objectContaining({ workerId: 'w1', costUSD: 1.5, at: 5000, id: expect.stringMatching(/^turn:/) })]);
    expect(runs.workerRunCostsBetween(6000, 10_000)).toEqual([]);
  });
});
