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
  return `**Risk: ${v.tier}** — ${why}. ${RISK_NOTE_SIGNED}`;
}

/// How the server signs its risk note. A line carrying it claims to be the
/// server's, so only the server may write one.
const RISK_NOTE_SIGNED = '(Set by overgo from the risk paths on its Repos page.)';
const RISK_NOTE_LINE = /^[ \t]*\*\*Risk: (?:low|medium|high)\*\*.*\(Set by overgo from the risk paths on its Repos page\.\)[ \t]*$/gim;
const RISK_TAGS = /^(?:\s*\[risk: (?:low|medium|high)\])+\s*/i;

/// The risk tags a title starts with (`[risk: high] `), as the server wrote
/// them on Bitbucket, or '' when it has none.
export function riskTagsOf(title: string): string {
  const tags = RISK_TAGS.exec(title)?.[0].match(/\[risk: (?:low|medium|high)\]/gi) ?? [];
  return tags.length ? `${tags.map((t) => t.toLowerCase()).join(' ')} ` : '';
}

/// A title without risk tags at its start: what a worker wrote, which never
/// sets the tier.
export function withoutRiskTags(title: string): string {
  return title.replace(RISK_TAGS, '').trim();
}

/// The server's risk notes in a description, one per line it signed.
export function riskNotesIn(description: string): string[] {
  return (description.match(RISK_NOTE_LINE) ?? []).map((l) => l.trim());
}

/// A description a worker wrote, with the risk notes the server already put
/// on the pull request (`current`) kept at its end. A line in the worker's
/// text that is signed as the server's is dropped: the tier is the server's
/// to say, at opening and on every edit after.
export function keepRiskNotes(written: string, current: string): string {
  const notes = riskNotesIn(current);
  const forged = riskNotesIn(written).length > 0;
  if (!notes.length && !forged) return written;
  const own = (forged ? written.replace(RISK_NOTE_LINE, '').replace(/\n{3,}/g, '\n\n') : written).trim();
  return notes.length ? `${own}${own ? '\n\n' : ''}${notes.join('\n')}` : own;
}

/// Whether an edit touched what only the server sets: the pull request has a
/// risk tag or note to keep, or the new text tried to write one.
export function editsRisk(edit: { title?: string; description?: string }, current: { title: string; description: string }): boolean {
  const title = edit.title !== undefined && (riskTagsOf(current.title) !== '' || withoutRiskTags(edit.title) !== edit.title.trim());
  const description = edit.description !== undefined && (riskNotesIn(current.description).length > 0 || riskNotesIn(edit.description).length > 0);
  return title || description;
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

// A check named like patch or diff coverage. Each word starts where a word
// does: "dispatch-coverage-upload" is not patch coverage, and
// "discover-changed-tests" is not coverage at all.
const COVERAGE_NAME = /(?<![a-z])(patch|diff|changed|new[- ]?code).*(?<![a-z])(?:code)?cov|(?<![a-z])(?:code)?cov.*(?<![a-z])(patch|diff|changed|new[- ]?code)/i;

const PERCENT = '(\\d{1,3}(?:[.,]\\d+)?)';
const PERCENT_OF_DIFF = new RegExp(`${PERCENT}\\s*%\\s*of\\s+(?:the\\s+)?(?:diff|patch|changed|new)`, 'i');
const PERCENT_COVERED = new RegExp(`cover(?:ed|age)(?:\\s+is)?[:\\s]+${PERCENT}\\s*%`, 'i');
// Not a change in coverage ("+0.02%"), and not the tail of a longer number.
const PERCENT_PLAIN = new RegExp(`(?<![-+\\d.,])${PERCENT}\\s*%`);

/// The share of changed lines covered that a check's description states.
/// "62.50% of diff hit (target 80.00%)" is 62.5; "Coverage increased (+0.02%)
/// to 91.3%" is 91.3; a decimal comma reads as a point. The wording that says
/// what the number is wins over the first number in the line. A description
/// that leads with its target and names the result no other way ("Required
/// 80%: got 45%") still reads as the first: name the check on the Repos page
/// and make its description lead with the result.
function percentIn(description: string): number | null {
  const m = PERCENT_OF_DIFF.exec(description) ?? PERCENT_COVERED.exec(description) ?? PERCENT_PLAIN.exec(description);
  if (!m) return null;
  const percent = Number(m[1].replace(',', '.'));
  return Number.isFinite(percent) && percent <= 100 ? percent : null;
}

/// The coverage on changed lines CI reported. With a check named on the
/// Repos page, that check or any reported under it (`codecov/patch` also
/// reads `codecov/patch/backend`); otherwise any check named like patch or
/// diff coverage. Of the ones that state a percentage, the lowest: a rule
/// that raises risk on low coverage must not be answered by the one part of
/// the change that happens to be well covered, or by a check with no number.
export function coverageOf(checks: readonly CiCheck[], rule: Pick<CoverageRule, 'check'>): { check: string; percent: number } | null {
  const want = rule.check?.toLowerCase();
  let lowest: { check: string; percent: number } | null = null;
  for (const c of checks) {
    if (c.state === 'pending') continue;
    const name = c.name.toLowerCase();
    const reports = want ? name === want || name.startsWith(`${want}/`) : COVERAGE_NAME.test(c.name) || /of diff hit/i.test(c.description ?? '');
    const percent = reports && c.description ? percentIn(c.description) : null;
    if (percent !== null && (!lowest || percent < lowest.percent)) lowest = { check: c.name, percent };
  }
  return lowest;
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
  /// Which workers' runs pushed onto which branch: a branch can have several
  /// (one opened it, another added a fix). Kept apart from `owned`, which
  /// the limits count by.
  pushers?: Array<{ repo: string; branch: string; workerId: string; at: number }>;
  /// Pull requests already raised to high risk for low coverage: once each.
  raised?: string[];
}
const MAX_OWNED = 2000;
/// How long a pull request the server just opened is counted without the
/// host's list: a list can lag the create by a moment.
const JUST_OPENED_MS = 10 * 60_000;
/// How long a pushed branch with no open pull request is remembered as its worker's.
const PUSHER_KEEP_MS = 30 * 24 * 60 * 60_000;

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
    const now = this.deps.now?.() ?? Date.now();
    // Each repo asked once, and all of them at once: a worker with pull
    // requests in several repos shouldn't wait on them one after another.
    const asked = new Map<string, Promise<OpenPr[] | null>>();
    const list = (r: ConnectedRepo) => {
      if (!asked.has(r.name)) asked.set(r.name, Promise.resolve(this.deps.host(r)?.open()).then((l) => l ?? null, () => null));
      return asked.get(r.name)!;
    };
    // One the server opened a moment ago that the host's list doesn't show
    // yet still counts: two runs landing together would otherwise both find room.
    const justOpened = (o: PrOwners['owned'][number], open: OpenPr[]) => now - o.at < JUST_OPENED_MS && !open.some((p) => p.branch === o.branch);
    const mineByRepo = new Map<string, PrOwners['owned']>();
    if (limits.perWorker && workerId) {
      for (const o of owned) if (o.workerId === workerId) mineByRepo.set(o.repo, [...(mineByRepo.get(o.repo) ?? []), o]);
    }
    const repos = this.deps.repos();
    const [openHere, mineOpen] = await Promise.all([
      limits.perRepo ? list(repo) : Promise.resolve(null),
      Promise.all(
        [...mineByRepo].map(async ([name, mine]) => {
          const r = repos.find((x) => x.name === name);
          return { mine, open: r ? await list(r) : null };
        }),
      ),
    ]);
    let repoCount = 0;
    if (limits.perRepo) {
      if (!openHere) {
        this.deps.log(`Couldn't count the open pull requests in ${repo.name}, so its limit wasn't checked.`);
      } else {
        const prefix = this.deps.branchPrefix();
        const here = owned.filter((o) => o.repo === repo.name);
        const mine = new Set(here.map((o) => o.branch));
        repoCount = openHere.filter((p) => (prefix && p.branch.startsWith(prefix)) || mine.has(p.branch)).length + here.filter((o) => justOpened(o, openHere)).length;
      }
    }
    let workerCount: number | undefined;
    if (limits.perWorker && workerId) {
      workerCount = 0;
      for (const { mine, open } of mineOpen) {
        if (!open) continue;
        const branches = new Set(mine.map((o) => o.branch));
        workerCount += open.filter((p) => branches.has(p.branch)).length + mine.filter((o) => justOpened(o, open)).length;
      }
    }
    const openIn = new Map<string, OpenPr[] | null>();
    for (const [name, pending] of asked) openIn.set(name, await pending);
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

  /// A branch the server just pushed for a worker's run, whether or not it
  /// opened the pull request (a held one, or a link someone opens by hand).
  recordPush(repo: ConnectedRepo, branch: string, workerId: string | undefined): void {
    if (!workerId) return;
    const state = this.deps.store.load();
    const pushers = (state.pushers ?? []).filter((p) => !(p.repo === repo.name && p.branch === branch && p.workerId === workerId));
    pushers.push({ repo: repo.name, branch, workerId, at: this.deps.now?.() ?? Date.now() });
    this.deps.store.save({ ...state, pushers: pushers.slice(-MAX_OWNED) });
  }

  /// The branches this worker's runs pushed, or whose pull requests the
  /// server opened for it, by repo name: its own pull requests' branches.
  /// A push onto someone else's branch (a fix added to a teammate's pull
  /// request) doesn't make it the worker's: a pushed branch counts when it
  /// carries the server's branch prefix.
  branchesOf(workerId: string): Record<string, string[]> {
    const state = this.deps.store.load();
    const prefix = this.deps.branchPrefix();
    const out: Record<string, string[]> = {};
    for (const o of [...state.owned, ...(state.pushers ?? []).filter((p) => !!prefix && p.branch.startsWith(prefix))]) {
      if (o.workerId !== workerId) continue;
      const here = (out[o.repo] ??= []);
      if (!here.includes(o.branch)) here.push(o.branch);
    }
    return out;
  }

  /// Whose branch this is to a worker asking to edit its pull request:
  /// `mine` when the server opened its pull request for that worker, one of
  /// that worker's runs pushed onto it, or the run asking was started to
  /// continue it (`continues`, chosen by the server, never by the run);
  /// `another` when the server pushed it for someone else; `none` when the
  /// server didn't push it at all.
  whose(repo: ConnectedRepo, branch: string, by: { workerId?: string; continues?: string }): 'mine' | 'another' | 'none' {
    if (!branch || !this.pushed(repo, branch)) return 'none';
    if (by.continues === branch) return 'mine';
    if (!by.workerId) return 'another';
    const state = this.deps.store.load();
    const same = (o: { repo: string; branch: string; workerId: string }) => o.repo === repo.name && o.branch === branch && o.workerId === by.workerId;
    return state.owned.some(same) || (state.pushers ?? []).some(same) ? 'mine' : 'another';
  }

  /// True the first time a pull request is marked raised; false after.
  markRaised(prUrl: string): boolean {
    const state = this.deps.store.load();
    if (state.raised?.includes(prUrl)) return false;
    this.deps.store.save({ ...state, raised: [...(state.raised ?? []), prUrl].slice(-MAX_OWNED) });
    return true;
  }

  /// The raise didn't go through: it may be tried again.
  unmarkRaised(prUrl: string): void {
    const state = this.deps.store.load();
    if (state.raised?.includes(prUrl)) this.deps.store.save({ ...state, raised: state.raised.filter((u) => u !== prUrl) });
  }

  /// A repo's open pull requests, as someone else just listed them (the pull
  /// request watcher, every few minutes): what closed is forgotten here too,
  /// not only when a limit is being counted.
  sawOpen(repo: string, open: OpenPr[]): void {
    this.forgetClosed(new Map([[repo, open]]));
  }

  /// Ones no longer open in a repo just listed are merged or closed: forgotten,
  /// unless just opened (a host's list can lag the create by a moment).
  private forgetClosed(openIn: Map<string, OpenPr[] | null>): void {
    const now = this.deps.now?.() ?? Date.now();
    const state = this.deps.store.load();
    const stillOpen = (o: { repo: string; branch: string; at: number }) => {
      const open = openIn.get(o.repo);
      return !open || now - o.at < JUST_OPENED_MS || open.some((p) => p.branch === o.branch);
    };
    const owned = state.owned.filter(stillOpen);
    // Who pushed a branch is forgotten too, so a worker's own branches don't
    // grow to every one it ever pushed. Later than a pull request is: a
    // pushed branch may have none yet (a held one, or a link someone opens
    // by hand), and its worker must still be able to take it up again.
    const pushers = state.pushers?.filter((p) => now - p.at < PUSHER_KEEP_MS || stillOpen(p));
    if (owned.length !== state.owned.length || (pushers?.length ?? 0) !== (state.pushers?.length ?? 0)) this.deps.store.save({ ...state, owned, ...(pushers ? { pushers } : {}) });
  }
}
