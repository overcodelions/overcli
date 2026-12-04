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

describe('turn costs from running totals', () => {
  const base = { backend: 'claude', model: 'claude-sonnet-5-5', kind: 'planning' as const, workerId: 'w1' };

  it('charges a resumed turn only the step from its session’s last total', async () => {
    const { turns, runs } = await fresh();
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.4, sessionId: 's1', at: 1000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.45, sessionId: 's1', resumedFrom: 's1', at: 2000 });
    // A fork: the CLI handed back a new session id for the resumed thread.
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.5, sessionId: 's2', resumedFrom: 's1', at: 3000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.6, sessionId: 's2', resumedFrom: 's2', at: 4000 });
    expect(turns.loadTurnCosts().map((t) => Number(t.costUSD.toFixed(4)))).toEqual([9.4, 0.05, 0.05, 0.1]);
    expect(runs.workerSpendSince('w1', 0)).toBeCloseTo(9.6);
  });

  it('charges a fresh session whole, and a total that started again whole', async () => {
    const { turns } = await fresh();
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 2, sessionId: 'a', at: 1000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 0.3, sessionId: 'b', at: 2000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 0.5, sessionId: 'a', resumedFrom: 'a', at: 3000 });
    expect(turns.loadTurnCosts().map((t) => t.costUSD)).toEqual([2, 0.3, 0.5]);
  });

  it('keeps a session’s total for a turn that added nothing, without showing it as spend', async () => {
    const { turns, runs } = await fresh();
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 1, sessionId: 's', at: 1000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 1, sessionId: 's', resumedFrom: 's', at: 2000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 1.2, sessionId: 's', resumedFrom: 's', at: 3000 });
    expect(turns.loadTurnCosts()).toHaveLength(3);
    expect(runs.workerSpendItems('w1', 0).map((i) => Number(i.chargedUSD.toFixed(4)))).toEqual([1, 0.2]);
  });

  it('repairs old planning rows that recorded running totals, once', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    const row = (at: number, costUSD: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ id: `r${at}`, at, costUSD, ...base, ...extra });
    // Two planning conversations interleaved, another worker's, and a Slack turn.
    fs.writeFileSync(file, [
      row(1, 1.0), row(2, 1.05), row(3, 0.3), row(4, 1.1), row(5, 0.35),
      row(6, 4, { workerId: 'w2' }), row(7, 0.2, { kind: 'slack' }),
    ].join('\n') + '\n');
    const { turns } = await fresh();
    const costs = turns.loadTurnCosts().map((t) => [t.workerId, t.kind, Number(t.costUSD.toFixed(4))]);
    expect(costs).toEqual([
      ['w1', 'planning', 1], ['w1', 'planning', 0.05], ['w1', 'planning', 0.3], ['w1', 'planning', 0.05], ['w1', 'planning', 0.05],
      ['w2', 'planning', 4], ['w1', 'slack', 0.2],
    ]);
    // Written back, so the next start reads it as done and changes nothing.
    const written = fs.readFileSync(file, 'utf-8');
    expect(written).toContain('"cumulativeUSD":1.1');
    const again = await fresh();
    again.turns.loadTurnCosts();
    expect(fs.readFileSync(file, 'utf-8')).toBe(written);
  });

  it('does not chain two fresh conversations hours apart when repairing', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    const hour = 60 * 60 * 1000;
    const row = (id: string, at: number, costUSD: number) => JSON.stringify({ id, at, costUSD, ...base });
    // Two fresh planning conversations, four hours apart, then a third
    // that resumes the second a few minutes later.
    fs.writeFileSync(file, [row('a', hour, 0.3), row('b', 5 * hour, 0.35), row('c', 5 * hour + 300_000, 0.4)].join('\n') + '\n');
    const { turns } = await fresh();
    expect(turns.loadTurnCosts().map((t) => Number(t.costUSD.toFixed(4)))).toEqual([0.3, 0.35, 0.05]);
  });

  it('chains old rows only for the same worker, backend and model', async () => {
    const rows = [
      { id: 'a', at: 1, costUSD: 1, ...base },
      { id: 'b', at: 2, costUSD: 1.2, ...base, model: 'acme-other-model' },
      { id: 'c', at: 3, costUSD: 1.3, ...base, workerId: 'w9' },
      { id: 'd', at: 4, costUSD: 1.1, ...base },
    ];
    const { turns } = await fresh();
    expect(turns.repairRunningTotals(rows)).toBe(true);
    expect(rows.map((r) => Number(r.costUSD.toFixed(4)))).toEqual([1, 1.2, 1.3, 0.1]);
  });

  it('charges the first resumed turn after an upgrade from the old rows, not the whole total', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    // Two conversations running when the upgrade landed, written the old way.
    fs.writeFileSync(file, [
      { id: 'o1', at: 1000, costUSD: 9.4, ...base },
      { id: 'o2', at: 2000, costUSD: 3, ...base },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const { turns, runs } = await fresh();
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.45, sessionId: 'live-a', resumedFrom: 'live-a', at: 3000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 3.1, sessionId: 'live-b', resumedFrom: 'live-b', at: 4000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.5, sessionId: 'live-a', resumedFrom: 'live-a', at: 5000 });
    expect(turns.loadTurnCosts().map((t) => Number(t.costUSD.toFixed(4)))).toEqual([9.4, 3, 0.05, 0.1, 0.05]);
    expect(runs.workerSpendSince('w1', 0)).toBeCloseTo(9.4 + 3 + 0.2);
  });

  it('charges nothing for an unknown resumed session with no safe baseline, and keeps its total', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    // Nothing fits: an old row above the total, one for another model, and a
    // lower total that belongs to a different, known session.
    fs.writeFileSync(file, [
      { id: 'o1', at: 1000, costUSD: 20, cumulativeUSD: 20, ...base },
      { id: 'o2', at: 1500, costUSD: 1, cumulativeUSD: 1, ...base, model: 'acme-other-model' },
      { id: 'o3', at: 1800, costUSD: 2, cumulativeUSD: 2, sessionId: 'someone-else', ...base },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const { turns } = await fresh();
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.45, sessionId: 'live', resumedFrom: 'live', at: 2000 });
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 9.5, sessionId: 'live', resumedFrom: 'live', at: 3000 });
    const live = turns.loadTurnCosts().filter((t) => t.sessionId === 'live');
    expect(live.map((t) => [Number(t.costUSD.toFixed(4)), t.cumulativeUSD])).toEqual([[0, 9.45], [0.05, 9.5]]);
  });

  it('keeps the cache in step with appends instead of parsing the log again', async () => {
    const { turns } = await fresh();
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 1, sessionId: 's', at: 1000 });
    turns.loadTurnCosts();
    const read = vi.spyOn(fs, 'readFileSync');
    for (let i = 1; i <= 5; i++) {
      turns.appendReportedTurnCost({ ...base, cumulativeUSD: 1 + i / 10, sessionId: 's', resumedFrom: 's', at: 1000 + i });
    }
    const rows = turns.loadTurnCosts();
    const reads = read.mock.calls.filter((c) => String(c[0]).endsWith('turn-costs.jsonl')).length;
    read.mockRestore();
    expect(reads).toBe(0);
    expect(rows.map((t) => Number(t.costUSD.toFixed(4)))).toEqual([1, 0.1, 0.1, 0.1, 0.1, 0.1]);
    // A writer outside this process leaves the size mismatched, so the next
    // read parses afresh and sees it.
    fs.appendFileSync(path.join(userDataDir, 'turn-costs.jsonl'), JSON.stringify({ id: 'x', at: 9000, costUSD: 0.7, ...base, kind: 'slack', cumulativeUSD: 0.7 }) + '\n');
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 1.6, sessionId: 's', resumedFrom: 's', at: 9001 });
    expect(turns.loadTurnCosts().map((t) => t.id)).toContain('x');
    expect(turns.loadTurnCosts()).toHaveLength(8);
  });

  it('does not rewrite a big log when nothing in it is old enough to trim', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    const now = Date.now();
    const pad = 'x'.repeat(200);
    const lines: string[] = [];
    for (let i = 0; i < 20_000; i++) lines.push(JSON.stringify({ id: `r${i}-${pad}`, at: now - i, costUSD: 0.01, cumulativeUSD: 0.01, ...base, kind: 'slack' }));
    fs.writeFileSync(file, lines.join('\n') + '\n');
    expect(fs.statSync(file).size).toBeGreaterThan(4 * 1024 * 1024);
    const { turns } = await fresh();
    const write = vi.spyOn(fs, 'writeFileSync');
    const rename = vi.spyOn(fs, 'renameSync');
    expect(turns.loadTurnCosts()).toHaveLength(20_000);
    turns.appendReportedTurnCost({ ...base, cumulativeUSD: 0.5, sessionId: 'n', resumedFrom: 'n', at: now });
    turns.loadTurnCosts();
    // appendFileSync goes through writeFileSync, so count only the swap file.
    const wrote = write.mock.calls.filter((c) => String(c[0]).endsWith('.tmp')).length + rename.mock.calls.length;
    write.mockRestore();
    rename.mockRestore();
    expect(wrote).toBe(0);
  });

  it('trims a big log of rows older than a year, once', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    const now = Date.now();
    const pad = 'x'.repeat(200);
    const lines: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const at = i < 100 ? now - 400 * 86_400_000 : now - i;
      lines.push(JSON.stringify({ id: `r${i}-${pad}`, at, costUSD: 0.01, cumulativeUSD: 0.01, ...base, kind: 'slack' }));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const { turns } = await fresh();
    expect(turns.loadTurnCosts()).toHaveLength(19_900);
    const written = fs.readFileSync(file, 'utf-8');
    const again = await fresh();
    const rename = vi.spyOn(fs, 'renameSync');
    again.turns.loadTurnCosts();
    const renamed = rename.mock.calls.length;
    rename.mockRestore();
    expect(renamed).toBe(0);
    expect(fs.readFileSync(file, 'utf-8')).toBe(written);
  });

  it('swaps the repaired file in whole, and keeps a turn appended since the read', async () => {
    const file = path.join(userDataDir, 'turn-costs.jsonl');
    fs.writeFileSync(file, [1, 1.05].map((c, i) => JSON.stringify({ id: `r${i}`, at: i + 1, costUSD: c, ...base })).join('\n') + '\n');
    const { turns } = await fresh();
    const realStat = fs.statSync;
    let calls = 0;
    // Another turn lands between the read and the rewrite.
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
      if (String(p) === file && ++calls === 2) fs.appendFileSync(file, JSON.stringify({ id: 'late', at: 9, costUSD: 0.2, ...base, kind: 'slack' }) + '\n');
      return realStat(p, o as never);
    }) as typeof fs.statSync);
    const rows = turns.loadTurnCosts();
    spy.mockRestore();
    expect(rows.map((r) => r.id)).toEqual(['r0', 'r1', 'late']);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(fs.readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(3);
  });
});
