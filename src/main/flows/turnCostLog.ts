// What every one-off model turn cost: a worker planning a shift or answering
// at its desk, a supervisor's reply, a team-room turn, the Slack front door,
// the small helpers (a job rewrite, a picture pick).
//
// None of these make a flow run, so none of them reached the run summaries
// that budgets, the spend page and Tuning read (runSummaryLog.ts). For a
// worker that mostly answers questions that was most of what it cost. Each
// priced turn now leaves one line here, and the worker's spend counts the
// ones made for it.
//
// Append-only JSONL beside the run summaries. Read back whole and cached by
// size, since nothing but an append changes it; trimmed to a year when it
// grows past a few MB.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { host } from '../host';
import { log } from '../diagnostics';

/// What the turn was for.
export type TurnKind = 'planning' | 'supervisor' | 'team' | 'slack' | 'helper' | 'other';

/// What a caller says about a turn before it runs, so its cost lands on the
/// right worker.
export interface TurnCostTag {
  kind: TurnKind;
  workerId?: string;
}

export interface TurnCost extends TurnCostTag {
  id: string;
  at: number;
  costUSD: number;
  backend: string;
  model: string;
}

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP_MS = 366 * 86_400_000;

function filePath(): string {
  try {
    return path.join(host().dataDir(), 'turn-costs.jsonl');
  } catch {
    return path.join(process.cwd(), '.overcli-test-turn-costs.jsonl');
  }
}

let cache: { file: string; size: number; rows: TurnCost[] } | null = null;

export function appendTurnCost(entry: Omit<TurnCost, 'id' | 'at'> & { at?: number }): void {
  if (!(entry.costUSD > 0) || !Number.isFinite(entry.costUSD)) return;
  const row: TurnCost = {
    id: randomUUID(),
    at: entry.at ?? Date.now(),
    costUSD: entry.costUSD,
    backend: entry.backend,
    model: entry.model,
    kind: entry.kind,
    ...(entry.workerId ? { workerId: entry.workerId } : {}),
  };
  try {
    fs.appendFileSync(filePath(), JSON.stringify(row) + '\n', 'utf-8');
  } catch (err) {
    log('warn', 'flows.turnCosts', 'could not record a turn’s cost', err);
  }
}

function parse(raw: string): TurnCost[] {
  const out: TurnCost[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line) as TurnCost;
      if (r && typeof r.id === 'string' && typeof r.at === 'number' && typeof r.costUSD === 'number') out.push(r);
    } catch {
      // a torn line from a crash mid-write: skip it
    }
  }
  return out;
}

/// Every recorded turn, oldest first.
export function loadTurnCosts(): TurnCost[] {
  const file = filePath();
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return [];
  }
  if (cache && cache.file === file && cache.size === size) return cache.rows;
  let rows: TurnCost[];
  try {
    rows = parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    log('warn', 'flows.turnCosts', 'could not read turn costs', err);
    return [];
  }
  if (size > MAX_BYTES) {
    const since = Date.now() - KEEP_MS;
    rows = rows.filter((r) => r.at >= since);
    try {
      fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf-8');
      size = fs.statSync(file).size;
    } catch (err) {
      log('warn', 'flows.turnCosts', 'could not trim turn costs', err);
    }
  }
  cache = { file, size, rows };
  return rows;
}

/// Turns made for a worker in [fromMs, toMs).
export function workerTurnCostsBetween(fromMs: number, toMs = Infinity): TurnCost[] {
  return loadTurnCosts().filter((r) => !!r.workerId && r.at >= fromMs && r.at < toMs);
}
