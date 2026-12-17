// Server-wide limits on how much runs at once, across every worker.
//
// Each worker already has its own limits (answersAtOnce, a shift's items),
// but nothing stopped twenty workers each doing their most at the same time
// on one box. Two pools, because the two kinds of work cost the box very
// different things:
//
//   - answers: a worker answering a conversation. One agent process, mostly
//     waiting on the model, so memory bound (a few hundred MB each).
//   - code: a run in its own checkout. Builds, installs and tests, so CPU
//     bound, and a worktree on disk each. Everything that works in a checkout
//     takes its place from one queue (`CodePlaces`), however it was started.
//   - light: a worker's run with no checkout (a review, research, a ticket
//     update). Short and cheap each, but a burst of pull requests starts one
//     apiece, each an agent and its tools in memory.
//
// A null cap is no limit: the desktop app, where one person is watching.

import os from 'node:os';

/// A counting semaphore. `take` waits its turn, first come first served;
/// `tryTake` doesn't wait, for callers that come back on their own (the
/// orchestrator's pump).
export class Pool {
  private held = 0;
  private waiters: Array<() => void> = [];

  private readonly capOf: () => number | null;

  /// A number, or a function read each time a place is asked for, so a
  /// changed limit applies without a restart (raised: see `poke`).
  constructor(cap: number | null | (() => number | null)) {
    this.capOf = typeof cap === 'function' ? cap : () => cap;
  }

  get cap(): number | null {
    return this.capOf();
  }

  get inUse(): number {
    return this.held;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  tryTake(): boolean {
    const cap = this.cap;
    if (cap !== null && this.held >= cap) return false;
    this.held++;
    return true;
  }

  /// Resolves with this slot's release, which is safe to call more than once.
  take(): Promise<() => void> {
    const release = this.releaser();
    // Behind anyone already waiting, even with a slot free, so nobody jumps the queue.
    if (this.waiters.length === 0 && this.tryTake()) return Promise.resolve(release);
    return new Promise((resolve) => {
      this.waiters.push(() => resolve(release));
    });
  }

  release(): void {
    this.held = Math.max(0, this.held - 1);
    this.poke();
  }

  /// Let in whoever the limit now has room for: after a release, or after
  /// the limit was raised.
  poke(): void {
    while (this.waiters.length > 0 && this.tryTake()) this.waiters.shift()!();
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.release();
    };
  }
}

/// Places for work in a checkout of its own, each held under a key: a run's
/// id, or a batch item's until its run exists. Two kinds of caller share it:
///
///   - The orchestrator's batches keep their own queue and only `tryTake`.
///   - Work already begun (a run resumed, re-run or carried on after a
///     restart) and starts with no batch `take`, and wait here in turn.
///
/// Those waiting here go before any batch: finishing what was started frees
/// its checkout sooner than starting something else.
export class CodePlaces {
  private held = new Set<string>();
  private waiters: Array<{ key: string; settle: (got: boolean) => void; got: Promise<boolean> }> = [];
  private capOf: () => number | null = () => null;

  /// Called when there is room and nobody waits here: the batches' turn.
  onRoom: (() => void) | null = null;

  /// Read each time a place is asked for, so a changed limit applies without
  /// a restart (raised: see `poke`).
  setCap(cap: () => number | null): void {
    this.capOf = cap;
  }

  get cap(): number | null {
    return this.capOf();
  }

  get running(): number {
    return this.held.size;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  hasRoom(): boolean {
    const cap = this.cap;
    return cap === null || this.held.size < cap;
  }

  /// True when `key` has a place, including one it already had. Never goes
  /// ahead of someone waiting.
  tryTake(key: string): boolean {
    if (this.held.has(key)) return true;
    if (this.waiters.length > 0 || !this.hasRoom()) return false;
    this.held.add(key);
    return true;
  }

  /// Waits its turn. False: `release` was called for it first (its run was
  /// stopped while it waited), so it has no place.
  take(key: string): Promise<boolean> {
    if (this.tryTake(key)) return Promise.resolve(true);
    const already = this.waiters.find((w) => w.key === key);
    if (already) return already.got;
    let settle: (got: boolean) => void = () => {};
    const got = new Promise<boolean>((resolve) => (settle = resolve));
    this.waiters.push({ key, settle, got });
    return got;
  }

  /// The same work under another key: a batch item's, once it is a run.
  move(from: string, to: string): void {
    if (this.held.delete(from)) this.held.add(to);
  }

  /// Give a place back, or stop waiting for one. Safe for a key with neither.
  release(key: string): void {
    const at = this.waiters.findIndex((w) => w.key === key);
    if (at >= 0) this.waiters.splice(at, 1)[0].settle(false);
    if (this.held.delete(key)) this.poke();
  }

  /// Let in whoever there is room for: after a release, or a raised limit.
  poke(): void {
    while (this.waiters.length > 0 && this.hasRoom()) {
      const next = this.waiters.shift()!;
      this.held.add(next.key);
      next.settle(true);
    }
    if (this.waiters.length === 0 && this.hasRoom()) this.onRoom?.();
  }
}

export const ANSWERS_AT_ONCE_ENV = 'OVERCLI_ANSWERS_AT_ONCE';
export const CODE_RUNS_AT_ONCE_ENV = 'OVERCLI_CODE_RUNS_AT_ONCE';
export const LIGHT_RUNS_AT_ONCE_ENV = 'OVERCLI_LIGHT_RUNS_AT_ONCE';

/// Where one limit comes from. `env`: absent when the variable isn't set,
/// null for `0` (no limit). It wins over the console's rule, the way a
/// secret in `.env` does; the rule wins over what the machine can take.
export interface PoolLimit {
  machine: number;
  env?: number | null;
}

export interface PoolLimits {
  answers: PoolLimit;
  code: PoolLimit;
  light: PoolLimit;
}

/// What the server's machine can take, and what the environment says.
/// Answers: two per GiB after 2 GiB for the server itself, between 4 and 64.
/// Code runs: one per CPU. Light runs: one per two CPUs, at least 2.
export function poolLimits(
  env: Record<string, string | undefined>,
  machine: { cpus: number; memBytes: number } = { cpus: os.availableParallelism(), memBytes: os.totalmem() },
): PoolLimits {
  const gib = machine.memBytes / 1024 ** 3;
  const answers = fromEnv(env[ANSWERS_AT_ONCE_ENV]);
  const code = fromEnv(env[CODE_RUNS_AT_ONCE_ENV]);
  const light = fromEnv(env[LIGHT_RUNS_AT_ONCE_ENV]);
  return {
    answers: { machine: Math.max(4, Math.min(64, Math.floor((gib - 2) * 2))), ...(answers !== undefined ? { env: answers } : {}) },
    code: { machine: Math.max(1, machine.cpus), ...(code !== undefined ? { env: code } : {}) },
    light: { machine: Math.max(2, Math.ceil(machine.cpus / 2)), ...(light !== undefined ? { env: light } : {}) },
  };
}

/// The limit now: the environment's, else the rule's, else the machine's.
export function limitNow(limit: PoolLimit, rule: number | undefined): number | null {
  if (limit.env !== undefined) return limit.env;
  return rule ?? limit.machine;
}

/// undefined: not set (or not a number), so the default. null: `0`, no limit.
function fromEnv(raw: string | undefined): number | null | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return undefined;
  return n === 0 ? null : n;
}

/// This server's limits, for the console's Setup → Capacity. Null: not
/// an org server (nothing configured them).
let configured: PoolLimits | null = null;

export function configurePoolLimits(limits: PoolLimits | null): void {
  configured = limits;
}

export function poolLimitsHere(): PoolLimits | null {
  return configured;
}
