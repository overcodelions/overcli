// Claude's real limit numbers.
//
// Codex stamps `rate_limits` into every rollout file, so its quota is just
// sitting on disk. Claude Code writes nothing equivalent — the transcript scan
// can tell you how many tokens you burned but never what share of your
// allowance that was, which is why the Claude card reads "estimated".
//
// `claude -p "/usage"` prints the real thing headlessly (verified: exit 0,
// same numbers as the interactive slash command). At ~6s it is far too slow to
// block the Usage page, so this module shells out on demand, caches the parsed
// result to disk, and computeStats() reads whatever the last refresh left
// behind. The page kicks off a refresh after it has already rendered.
//
// Parsing text meant for humans is inherently brittle: if the wording changes
// this returns null and the card falls back to the token estimate, which is
// exactly what it showed before this file existed.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { host } from './host';
import { QuotaWindow } from '../shared/types';
import { logSilent } from './diagnostics';
import { backendNeedsShell, buildBackendEnv, resolveBackendPath } from './backendPaths';

/// `/usage` took 6–7s on a warm machine. Well past that means something is
/// wrong (auth prompt, hung network) — give up and keep the estimate.
const TIMEOUT_MS = 30_000;

export interface ClaudeUsageSnapshot {
  /// Epoch ms this was captured, so the UI can admit when it's stale.
  capturedAt: number;
  planType?: string;
  windows: QuotaWindow[];
}

/// The three lines we care about look like:
///   Current session: 15% used · resets Aug 19 at 6:59pm (America/New_York)
///   Current week (all models): 22% used · resets Aug 25 at 10:59am (…)
///   Current week (Fable): 9% used · resets Aug 25 at 10:59am (…)
/// Newer versions put extra facts between the two, and not on every line:
///   Current week (all models): 20% used · day 2 of 7 · resets Dec 22 at 10am (…)
/// so whatever follows "used" is split on "·" and only the reset is read.
/// Everything below "What's contributing to your limits usage?" is prose we
/// deliberately ignore.
const LINE = /^Current\s+([^:]+):\s*([\d.]+)%\s*used(?:\s*·\s*(.+))?$/;

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/// A weekly line is any label mentioning "week"; everything else is the
/// rolling session window. Only used to pick which token total to pair the
/// percentage with, so a wording change degrades to "session" rather than
/// breaking the parse.
function minutesFor(label: string): number {
  return /week/i.test(label) ? 10080 : 300;
}

export function parseClaudeUsage(text: string, capturedAt: number): ClaudeUsageSnapshot | null {
  const windows: QuotaWindow[] = [];
  for (const raw of text.split('\n')) {
    const m = LINE.exec(raw.trim());
    if (!m) continue;
    const label = m[1].trim();
    const percent = Number(m[2]);
    if (!isFinite(percent)) continue;
    const reset = m[3]
      ?.split('·')
      .map((part) => /^resets\s+(.+)$/.exec(part.trim())?.[1])
      .find(Boolean);
    windows.push({
      label: titleCase(label),
      usedPercent: percent,
      windowMinutes: minutesFor(label),
      // The printed reset carries no year and a named timezone, so
      // reconstructing an epoch from it would be guesswork. Keep the string
      // Claude Code already formatted for a human and show it verbatim,
      // minus the trailing "(America/New_York)" the card has no room for.
      resetsAt: null,
      resetsLabel: reset?.replace(/\s*\([^)]*\)\s*$/, '').trim() || undefined,
      tokens: 0,
    });
  }
  if (windows.length === 0) return null;
  return {
    capturedAt,
    planType: /subscription/i.test(text) ? 'subscription' : undefined,
    windows,
  };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RESET =
  /^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i;

/// Turn a printed reset ("Aug 19 at 6:59pm", or just "6:59pm") into an epoch,
/// read in local time — Claude Code prints the machine's own timezone, which
/// `parseClaudeUsage` has already stripped. `reference` is when the text was
/// captured: the reset is always after it, which settles the missing year
/// (a Jan 2 reset seen on Dec 31) and the missing day for a bare time.
export function parseResetLabel(label: string, reference: number): number | null {
  const m = RESET.exec(label.trim());
  if (!m) return null;
  let hour = Number(m[4]) % 12;
  if (m[6].toLowerCase() === 'pm') hour += 12;
  const minute = m[5] ? Number(m[5]) : 0;
  if (!m[1]) {
    const d = new Date(reference);
    d.setHours(hour, minute, 0, 0);
    if (d.getTime() < reference) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return null;
  const year = m[3] ? Number(m[3]) : new Date(reference).getFullYear();
  const d = new Date(year, month, Number(m[2]), hour, minute, 0, 0);
  if (!m[3] && d.getTime() < reference - 86_400_000) d.setFullYear(year + 1);
  return d.getTime();
}

function cachePath(): string | null {
  try {
    return path.join(host().dataDir(), 'claude-usage.json');
  } catch {
    // No Electron app — a test or the stats CLI harness.
    return null;
  }
}

/// Keyed on the cache file's mtime, not just "read once": the stats scan runs
/// in a long-lived utility process (statsWorker.ts) while refreshes run in
/// main, so the worker only ever learns about a new snapshot from the file.
let memo: { mtimeMs: number; snap: ClaudeUsageSnapshot } | null = null;

/// Last known snapshot, no subprocess. Safe to call from the synchronous
/// stats scan.
export function readClaudeUsage(): ClaudeUsageSnapshot | null {
  const target = cachePath();
  if (!target) return memo?.snap ?? null;
  try {
    const { mtimeMs } = fs.statSync(target);
    if (memo && memo.mtimeMs === mtimeMs) return memo.snap;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (parsed && Array.isArray(parsed.windows) && typeof parsed.capturedAt === 'number') {
      memo = { mtimeMs, snap: parsed as ClaudeUsageSnapshot };
      return memo.snap;
    }
  } catch {
    // Missing or unreadable — no snapshot yet.
  }
  return null;
}

function writeCache(snap: ClaudeUsageSnapshot): void {
  const target = cachePath();
  if (!target) return;
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
    fs.renameSync(tmp, target);
    memo = { mtimeMs: fs.statSync(target).mtimeMs, snap };
  } catch (e) {
    logSilent('claudeUsage.writeCache', e);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

function runUsage(): Promise<string | null> {
  return new Promise((resolve) => {
    const binary = resolveBackendPath('claude');
    if (!binary) return resolve(null);
    let child;
    try {
      child = spawn(binary, ['-p', '/usage'], {
        // Home is always trusted, so print mode can't stall on a
        // directory-trust prompt the way an arbitrary cwd might.
        cwd: os.homedir(),
        env: buildBackendEnv(process.env, binary),
        shell: backendNeedsShell(binary),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (e) {
      logSilent('claudeUsage.spawn', e);
      return resolve(null);
    }
    let out = '';
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      done(null);
    }, TIMEOUT_MS);
    child.stdout?.on('data', (d) => {
      out += String(d);
    });
    child.on('error', (e) => {
      logSilent('claudeUsage.run', e);
      done(null);
    });
    child.on('close', (code) => done(code === 0 ? out : null));
  });
}

/// Shell out to `claude -p "/usage"`, parse it, cache it. Returns null when
/// claude isn't installed, isn't logged in, or changed its wording — callers
/// fall back to the token estimate.
export async function refreshClaudeUsage(now = Date.now()): Promise<ClaudeUsageSnapshot | null> {
  const text = await runUsage();
  if (!text) return null;
  const snap = parseClaudeUsage(text, now);
  if (snap) writeCache(snap);
  return snap;
}
