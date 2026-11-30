// Two checks on a pull request a worker is about to open, both set on the
// Repos page (Pull requests) and both off until someone sets them:
//
// - Open pull request limits. Workers can open pull requests far faster than
//   people can review and test them. With a limit set, a worker at it still
//   pushes its branch (nothing is lost) but the pull request isn't opened:
//   the run says why and leaves the link to open it by hand. Its existing
//   pull requests merging or closing makes room again.
//
// - Risk tiers. File patterns an admin writes say which paths are high risk
//   and which are low. Each pull request is labelled from the files it
//   changes, so the host's own rules (who must review, what may auto-merge)
//   can act on the label. GitHub gets a label; Bitbucket has no labels on
//   pull requests, so its title starts with the tag instead.

import picomatch from 'picomatch';
import type { ConnectedRepo } from './repos';
import type { OpenPr, PrHost } from './prWatch';
import type { CiCheck } from './ciWatch';

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

// ---- LIMITS ---------------------------------------------------------------

export interface PrLimits {
  /// Most pull requests one worker may have open at once, across every repo.
  perWorker?: number;
  /// Most pull requests all workers together may have open in one repo.
  perRepo?: number;
}

export const MAX_PR_LIMIT = 500;

/// Blank, null or 0 is "no limit"; anything else must be a whole number.
export function parsePrLimits(raw: unknown): Result<{ limits: PrLimits }> {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const limits: PrLimits = {};
  for (const [key, label] of [['perWorker', 'per worker'], ['perRepo', 'per repo']] as const) {
    const v = r[key];
    if (v === undefined || v === null || v === '' || v === 0 || v === '0') continue;
    const n = typeof v === 'string' ? Number(v.trim()) : v;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_PR_LIMIT) {
      return { ok: false, error: `The limit ${label} must be a whole number from 1 to ${MAX_PR_LIMIT}, or blank for no limit.` };
    }
    limits[key] = n;
  }
  return { ok: true, limits };
}

/// Why a new pull request is held back, or null when there's room.
export function limitReached(limits: PrLimits, open: { worker?: number; repo: number }, repoName: string): string | null {
  if (limits.perWorker && open.worker !== undefined && open.worker >= limits.perWorker) {
    return `this worker already has ${open.worker} open pull ${open.worker === 1 ? 'request' : 'requests'}, and the limit per worker is ${limits.perWorker} (Repos → Pull requests)`;
  }
  if (limits.perRepo && open.repo >= limits.perRepo) {
    return `workers already have ${open.repo} open pull ${open.repo === 1 ? 'request' : 'requests'} in ${repoName}, and the limit per repo is ${limits.perRepo} (Repos → Pull requests)`;
  }
  return null;
}

// ---- RISK -----------------------------------------------------------------

export interface RiskRules {
  /// A change touching any of these is high risk.
  high: string[];
  /// A change touching only these (and nothing high) is low risk.
  low: string[];
}

export type RiskTier = 'high' | 'medium' | 'low';
export const MAX_RISK_PATTERNS = 100;

/// Patterns one per line or as a list; blank lines and `#` comments dropped.
export function parseRiskRules(raw: unknown): Result<{ rules: RiskRules }> {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const list = (v: unknown): string[] => {
    const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : [];
    return [...new Set(items.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter((x) => x && !x.startsWith('#')))];
  };
  const rules: RiskRules = { high: list(r.high), low: list(r.low) };
  for (const [name, patterns] of [['High risk', rules.high], ['Low risk', rules.low]] as const) {
    if (patterns.length > MAX_RISK_PATTERNS) return { ok: false, error: `${name} has ${patterns.length} patterns; at most ${MAX_RISK_PATTERNS}.` };
    for (const p of patterns) {
      if (p.length > 200) return { ok: false, error: `${name}: "${p.slice(0, 40)}…" is too long for a file pattern.` };
      if (p.startsWith('/')) return { ok: false, error: `${name}: "${p}" starts with /. Patterns are relative to the repo root, like src/billing/**.` };
      try {
        picomatch(p);
      } catch {
        return { ok: false, error: `${name}: "${p}" isn't a file pattern.` };
      }
    }
  }
  return { ok: true, rules };
}

export function hasRiskRules(rules: RiskRules | undefined): rules is RiskRules {
  return !!rules && (rules.high.length > 0 || rules.low.length > 0);
}

export interface RiskVerdict {
  tier: RiskTier;
  /// For high: the changed files that made it high. For medium: the files that
  /// aren't on the low list. Empty for low.
  files: string[];
}

/// The tier of a change from the files it touches. Null when no rules are set
/// or the files couldn't be read: an unlabelled pull request, not a guess.
export function riskOf(files: readonly string[] | undefined, rules: RiskRules | undefined): RiskVerdict | null {
  if (!hasRiskRules(rules) || !files?.length) return null;
  const opts = { dot: true };
  const high = rules.high.length ? picomatch(rules.high, opts) : () => false;
  const low = rules.low.length ? picomatch(rules.low, opts) : () => false;
  const risky = files.filter((f) => high(f));
  if (risky.length) return { tier: 'high', files: risky };
  const other = files.filter((f) => !low(f));
  if (!other.length) return { tier: 'low', files: [] };
  return { tier: 'medium', files: other };
}

export const riskLabel = (tier: RiskTier): string => `risk: ${tier}`;

/// The line added to the pull request's description, saying why it got its tier.
export function riskNote(v: RiskVerdict): string {
  const shown = v.files.slice(0, 5).map((f) => `\`${f}\``).join(', ');
  const more = v.files.length > 5 ? ` and ${v.files.length - 5} more` : '';
  const why =
    v.tier === 'high' ? `it changes high-risk paths: ${shown}${more}` : v.tier === 'low' ? 'every file it changes is on the low-risk list' : `${shown}${more} ${v.files.length === 1 ? 'is' : 'are'} on neither list`;
  return `**Risk: ${v.tier}** — ${why}. (Set by overgo from the risk paths on its Repos page.)`;
}

// ---- COVERAGE ---------------------------------------------------------------
//
// Low coverage on the lines a pull request changes raises it to high risk,
// once its CI has run. Never the other way: a worker writes its own tests,
// and a high number says less than a low one.

export interface CoverageRule {
  /// Below this share of changed lines covered (1–100), the pull request is high risk.
  minPercent: number;
  /// The CI check that reports it, as CI names it (`codecov/patch`). Absent:
  /// any check named like patch or diff coverage.
  check?: string;
}

/// Blank or 0 turns it off (null rule).
export function parseCoverageRule(raw: unknown): Result<{ rule: CoverageRule | null }> {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const v = r.minPercent;
  if (v === undefined || v === null || v === '' || v === 0 || v === '0') return { ok: true, rule: null };
  const n = typeof v === 'string' ? Number(v.trim()) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > 100) return { ok: false, error: 'The coverage threshold must be a percentage from 1 to 100, or blank to turn it off.' };
  const check = typeof r.check === 'string' ? r.check.trim() : '';
  if (check.length > 100) return { ok: false, error: 'The coverage check name is too long.' };
  return { ok: true, rule: { minPercent: n, ...(check ? { check } : {}) } };
}

const COVERAGE_NAME = /(patch|diff|changed|new[- ]?code).*cov|cov.*(patch|diff|changed|new[- ]?code)/i;

/// The coverage on changed lines CI reported, from the check's description
/// ("62.50% of diff hit (target 80.00%)"): the first percentage in it.
export function coverageOf(checks: readonly CiCheck[], rule: Pick<CoverageRule, 'check'>): { check: string; percent: number } | null {
  const want = rule.check?.toLowerCase();
  const found = checks.find((c) => c.state !== 'pending' && (want ? c.name.toLowerCase() === want : COVERAGE_NAME.test(c.name) || /of diff hit/i.test(c.description ?? '')));
  const m = found?.description ? /(\d+(?:\.\d+)?)\s*%/.exec(found.description) : null;
  if (!found || !m) return null;
  const percent = Number(m[1]);
  return Number.isFinite(percent) ? { check: found.name, percent } : null;
}

/// Why a pull request is raised to high risk, or null when its coverage is fine or unknown.
export function coverageTooLow(checks: readonly CiCheck[], rule: CoverageRule | undefined): string | null {
  if (!rule) return null;
  const cov = coverageOf(checks, rule);
  if (!cov || cov.percent >= rule.minPercent) return null;
  return `${cov.check} reports ${cov.percent}% of changed lines covered, below the ${rule.minPercent}% set on the Repos page`;
}

// ---- WHOSE PULL REQUESTS ---------------------------------------------------

/// Which worker opened which pull request, by repo and branch. The host only
/// knows the server's token opened them all, so the server remembers.
export interface PrOwners {
  owned: Array<{ repo: string; branch: string; workerId: string; at: number }>;
  /// Pull requests already raised to high risk for low coverage: once each.
  raised?: string[];
}
const MAX_OWNED = 2000;

export interface PrGateDeps {
  limits(): PrLimits;
  store: { load(): PrOwners; save(state: PrOwners): void };
  host(repo: ConnectedRepo): PrHost | null;
  repos(): ConnectedRepo[];
  /// What every branch the server pushes starts with.
  branchPrefix(): string;
  log(message: string): void;
  now?(): number;
}

export class PrGate {
  constructor(private readonly deps: PrGateDeps) {}

  /// Why a worker's new pull request in this repo is held back, or null.
  /// A host that can't be asked holds nothing back: the limit slows workers
  /// down, it isn't a lock, and a host outage mustn't stop every push.
  async held(repo: ConnectedRepo, workerId: string | undefined): Promise<string | null> {
    const limits = this.deps.limits();
    if (!limits.perRepo && !(limits.perWorker && workerId)) return null;
    const owned = this.deps.store.load().owned;
    const openIn = new Map<string, OpenPr[] | null>();
    const list = async (r: ConnectedRepo) => {
      if (!openIn.has(r.name)) openIn.set(r.name, (await this.deps.host(r)?.open().catch(() => null)) ?? null);
      return openIn.get(r.name)!;
    };
    let repoCount = 0;
    if (limits.perRepo) {
      const open = await list(repo);
      if (!open) {
        this.deps.log(`Couldn't count the open pull requests in ${repo.name}, so its limit wasn't checked.`);
      } else {
        const prefix = this.deps.branchPrefix();
        const mine = new Set(owned.filter((o) => o.repo === repo.name).map((o) => o.branch));
        repoCount = open.filter((p) => (prefix && p.branch.startsWith(prefix)) || mine.has(p.branch)).length;
      }
    }
    let workerCount: number | undefined;
    if (limits.perWorker && workerId) {
      workerCount = 0;
      const byRepo = new Map<string, Set<string>>();
      for (const o of owned) if (o.workerId === workerId) byRepo.set(o.repo, (byRepo.get(o.repo) ?? new Set()).add(o.branch));
      for (const [name, branches] of byRepo) {
        const r = this.deps.repos().find((x) => x.name === name);
        const open = r ? await list(r) : null;
        if (!open) continue;
        workerCount += open.filter((p) => branches.has(p.branch)).length;
      }
    }
    this.forgetClosed(openIn);
    return limitReached(limits, { repo: repoCount, ...(workerCount !== undefined ? { worker: workerCount } : {}) }, repo.name);
  }

  /// A pull request the server just opened for a worker.
  record(repo: ConnectedRepo, branch: string, workerId: string | undefined): void {
    if (!workerId) return;
    const state = this.deps.store.load();
    const owned = state.owned.filter((o) => !(o.repo === repo.name && o.branch === branch));
    owned.push({ repo: repo.name, branch, workerId, at: this.deps.now?.() ?? Date.now() });
    this.deps.store.save({ ...state, owned: owned.slice(-MAX_OWNED) });
  }

  /// Whether the server pushed this branch: it carries the branch prefix,
  /// or the server opened its pull request for a worker.
  pushed(repo: ConnectedRepo, branch: string): boolean {
    const prefix = this.deps.branchPrefix();
    if (prefix && branch.startsWith(prefix)) return true;
    return this.deps.store.load().owned.some((o) => o.repo === repo.name && o.branch === branch);
  }

  /// True the first time a pull request is marked raised; false after.
  markRaised(prUrl: string): boolean {
    const state = this.deps.store.load();
    if (state.raised?.includes(prUrl)) return false;
    this.deps.store.save({ ...state, raised: [...(state.raised ?? []), prUrl].slice(-MAX_OWNED) });
    return true;
  }

  /// Ones no longer open in a repo just listed are merged or closed: forgotten,
  /// unless just opened (a host's list can lag the create by a moment).
  private forgetClosed(openIn: Map<string, OpenPr[] | null>): void {
    const now = this.deps.now?.() ?? Date.now();
    const state = this.deps.store.load();
    const owned = state.owned.filter((o) => {
      const open = openIn.get(o.repo);
      return !open || now - o.at < 10 * 60_000 || open.some((p) => p.branch === o.branch);
    });
    if (owned.length !== state.owned.length) this.deps.store.save({ ...state, owned });
  }
}
