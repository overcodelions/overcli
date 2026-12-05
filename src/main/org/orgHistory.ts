// The org's history: every change to its workers, teams, processes and setup
// kept as a commit in a git repository on the server, so an admin can see
// who changed what and when, read the difference, take the org as it was at
// any point as an org file, and put its rules or handbook back.
//
// What is committed is the org file (orgBundle.ts) laid out as one readable
// file per thing, so it carries what an org file carries and never what one
// never does: no secret value, no token, nothing of who the server is.
// Workers' journals stay out too: they record work, not setup, and would
// make every run a change.
//
// The repository is a second copy of the org's setup beside the live one.
// Give it a remote named `backup` and each commit is pushed there as well.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { OrgCaller } from '../../shared/org/policy';
import { parseWorkerYaml } from '../../shared/flows/workerYaml';
import { ORG_BUNDLE_FORMAT, ORG_BUNDLE_VERSION, PORTABLE_RULES, orgBundleFilename, parseOrgBundle, type OrgBundle } from './orgBundle';

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export interface HistoryEntry {
  hash: string;
  at: number;
  by: string;
  /// The change, in a sentence: the first thing recorded for it.
  what: string;
  /// Anything else recorded in the same few seconds.
  more: string[];
  files: Array<{ path: string; change: 'added' | 'changed' | 'removed' | 'renamed' }>;
}

const HASH = /^[0-9a-f]{7,40}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DIFF_MAX = 400_000;
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unnamed';
const named = (dir: string, name: string, id: string, ext: string) => `${dir}/${slug(name)}--${id}.${ext}`;

const SETUP_FILES = { rules: 'setup/rules.json', handbook: 'setup/handbook.md', tools: 'setup/tools.json', repos: 'setup/repos.json', workspaces: 'setup/workspaces.json', databases: 'setup/databases.json', apis: 'setup/apis.json' } as const;

/// An org file as the files kept in history. No dates in them: the same org
/// is the same files, so a commit happens only when something changed.
export function historyFiles(bundle: OrgBundle): Record<string, string> {
  const files: Record<string, string> = { 'org.json': json({ format: bundle.format, version: bundle.version, source: bundle.source }) };
  for (const w of bundle.workers) {
    if (!ID.test(w.sourceId)) continue;
    const parsed = parseWorkerYaml(w.yaml);
    const name = parsed.ok ? parsed.bundle.worker.name : w.sourceId;
    const { yaml, sourceId: _id, ...meta } = w;
    files[named('workers', name, w.sourceId, 'yaml')] = yaml.endsWith('\n') ? yaml : `${yaml}\n`;
    files[named('workers', name, w.sourceId, 'json')] = json(meta);
  }
  for (const t of bundle.teams) if (ID.test(t.sourceId)) files[named('teams', t.name, t.sourceId, 'json')] = json(t);
  for (const p of bundle.processes) if (ID.test(p.sourceId)) files[named('processes', p.name, p.sourceId, 'json')] = json(p);
  const s = bundle.setup ?? {};
  if (s.rules) files[SETUP_FILES.rules] = json(s.rules);
  if (s.handbook) files[SETUP_FILES.handbook] = `${s.handbook.trim()}\n`;
  for (const k of ['tools', 'repos', 'workspaces', 'databases', 'apis'] as const) if (s[k]?.length) files[SETUP_FILES[k]] = json(s[k]);
  return files;
}

/// The files of one commit back into an org file, through the same checks
/// as one handed in from outside.
export function bundleFromFiles(files: Record<string, string>, at: number): { ok: true; bundle: OrgBundle } | { ok: false; error: string } {
  const read = (p: string): unknown => {
    try {
      return files[p] === undefined ? undefined : (JSON.parse(files[p]) as unknown);
    } catch {
      return undefined;
    }
  };
  const idOf = (p: string) => /--([A-Za-z0-9_-]{1,64})\.[a-z]+$/.exec(p)?.[1];
  const head = (read('org.json') ?? {}) as { source?: unknown };
  const workers: unknown[] = [];
  const teams: unknown[] = [];
  const processes: unknown[] = [];
  for (const p of Object.keys(files).sort()) {
    const id = idOf(p);
    if (!id) continue;
    if (p.startsWith('workers/') && p.endsWith('.yaml')) workers.push({ ...((read(p.replace(/\.yaml$/, '.json')) as object | undefined) ?? {}), sourceId: id, yaml: files[p] });
    else if (p.startsWith('teams/')) teams.push(read(p));
    else if (p.startsWith('processes/')) processes.push(read(p));
  }
  const setup: Record<string, unknown> = {};
  for (const k of ['rules', 'tools', 'repos', 'workspaces', 'databases', 'apis'] as const) if (read(SETUP_FILES[k]) !== undefined) setup[k] = read(SETUP_FILES[k]);
  if (files[SETUP_FILES.handbook]) setup.handbook = files[SETUP_FILES.handbook].trim();
  return parseOrgBundle({ format: ORG_BUNDLE_FORMAT, version: ORG_BUNDLE_VERSION, exportedAt: at, source: head.source ?? { kind: 'server' }, workers, teams: teams.filter(Boolean), processes: processes.filter(Boolean), ...(Object.keys(setup).length ? { setup } : {}) });
}

// ---- THE REPOSITORY --------------------------------------------------------

export type GitRun = (dir: string, args: string[], opts?: { timeoutMs?: number; author?: string; date?: string }) => string;

/// git as the server itself, with nobody's config but the repository's own:
/// no hooks, no signing, no prompts.
export const runGit: GitRun = (dir, args, opts = {}) => {
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, GIT_INDEX_FILE: _i, ...env } = process.env;
  const who = opts.author ?? 'overgo';
  return execFileSync('git', ['-c', `core.hooksPath=${os.devNull}`, '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: who,
      GIT_AUTHOR_EMAIL: 'overgo@localhost',
      GIT_COMMITTER_NAME: 'overgo',
      GIT_COMMITTER_EMAIL: 'overgo@localhost',
      ...(opts.date ? { GIT_AUTHOR_DATE: opts.date, GIT_COMMITTER_DATE: opts.date } : {}),
    },
  });
};

const CHANGE: Record<string, HistoryEntry['files'][number]['change']> = { A: 'added', M: 'changed', D: 'removed', R: 'renamed' };

export class OrgHistoryRepo {
  constructor(
    readonly dir: string,
    private readonly git: GitRun = runGit,
  ) {}

  private has(): boolean {
    return fs.existsSync(path.join(this.dir, '.git'));
  }

  private tracked(dir = this.dir, under = ''): string[] {
    const out: string[] = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!under && e.name === '.git') continue;
      const rel = under ? `${under}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...this.tracked(path.join(dir, e.name), rel));
      else out.push(rel);
    }
    return out;
  }

  /// The org as these files, committed if anything differs from the last
  /// commit. Null: nothing changed.
  commit(files: Record<string, string>, c: { by: string; what: string; more?: string[]; at: number }): { hash: string } | null {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!this.has()) {
      this.git(this.dir, ['init', '-q']);
      this.git(this.dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
    for (const p of this.tracked()) if (!(p in files)) fs.rmSync(path.join(this.dir, p), { force: true });
    for (const [p, text] of Object.entries(files)) {
      // Made here from slugs and ids; refused all the same if it could leave.
      if (p.includes('..') || path.isAbsolute(p) || p.startsWith('.git')) continue;
      const file = path.join(this.dir, p);
      let was: string | null = null;
      try {
        was = fs.readFileSync(file, 'utf8');
      } catch {
        // new
      }
      if (was === text) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
    }
    this.git(this.dir, ['add', '-A']);
    if (!this.git(this.dir, ['status', '--porcelain']).trim()) return null;
    const line = (s: string) => s.replace(/\s+/g, ' ').trim();
    const subject = line(c.what).slice(0, 200) || 'Changed.';
    const body = (c.more ?? []).map(line).filter(Boolean).slice(0, 40).join('\n');
    this.git(this.dir, ['commit', '-q', '-m', subject, ...(body ? ['-m', body] : [])], { author: line(c.by).replace(/[<>]/g, '').slice(0, 80) || 'overgo', date: new Date(c.at).toISOString() });
    return { hash: this.git(this.dir, ['rev-parse', 'HEAD']).trim() };
  }

  private pathsFor(worker?: string): string[] {
    return worker && ID.test(worker) ? ['--', `:(glob)workers/*--${worker}.*`] : [];
  }

  log(q: { limit?: number; offset?: number; worker?: string } = {}): { entries: HistoryEntry[]; total: number } {
    if (!this.has()) return { entries: [], total: 0 };
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const offset = Math.max(0, q.offset ?? 0);
    let out: string;
    let total: number;
    try {
      total = Number(this.git(this.dir, ['rev-list', '--count', 'HEAD', ...this.pathsFor(q.worker)]).trim()) || 0;
      out = this.git(this.dir, ['log', `--skip=${offset}`, `--max-count=${limit}`, '-M', '--name-status', '--format=%x1e%H%x1f%at%x1f%an%x1f%s%x1f%b%x1f', ...this.pathsFor(q.worker)]);
    } catch {
      // No commit yet.
      return { entries: [], total: 0 };
    }
    const entries = out
      .split('\x1e')
      .filter((r) => r.trim())
      .map((r): HistoryEntry => {
        const [hash, at, by, what, body, rest] = r.split('\x1f');
        const files = (rest ?? '')
          .split('\n')
          .map((l) => l.split('\t'))
          .filter((f) => f.length >= 2 && CHANGE[f[0][0]])
          .map((f) => ({ path: f[f.length - 1], change: CHANGE[f[0][0]] }));
        return { hash: hash.trim(), at: Number(at) * 1000, by, what, more: (body ?? '').split('\n').map((l) => l.trim()).filter(Boolean), files };
      });
    return { entries, total };
  }

  /// One commit and what it changed, as a diff.
  show(hash: string): { entry: HistoryEntry; diff: string; cut: boolean } | null {
    if (!HASH.test(hash) || !this.has()) return null;
    try {
      const one = this.git(this.dir, ['log', '-1', '-M', '--name-status', '--format=%x1e%H%x1f%at%x1f%an%x1f%s%x1f%b%x1f', hash]);
      const [h, at, by, what, body, rest] = one.split('\x1e')[1].split('\x1f');
      const files = rest
        .split('\n')
        .map((l) => l.split('\t'))
        .filter((f) => f.length >= 2 && CHANGE[f[0][0]])
        .map((f) => ({ path: f[f.length - 1], change: CHANGE[f[0][0]] }));
      const diff = this.git(this.dir, ['show', '--format=', '-M', '--no-color', '--unified=3', hash]);
      return { entry: { hash: h.trim(), at: Number(at) * 1000, by, what, more: body.split('\n').map((l) => l.trim()).filter(Boolean), files }, diff: diff.slice(0, DIFF_MAX), cut: diff.length > DIFF_MAX };
    } catch {
      return null;
    }
  }

  fileAt(hash: string, file: string): string | null {
    if (!HASH.test(hash) || !this.has() || file.includes('..') || file.startsWith('-') || file.includes(':')) return null;
    try {
      return this.git(this.dir, ['show', `${hash}:${file}`]);
    } catch {
      return null;
    }
  }

  filesAt(hash: string): Record<string, string> | null {
    if (!HASH.test(hash) || !this.has()) return null;
    try {
      const names = this.git(this.dir, ['ls-tree', '-r', '--name-only', '-z', hash]).split('\0').filter(Boolean);
      const out: Record<string, string> = {};
      for (const n of names) {
        const text = this.fileAt(hash, n);
        if (text !== null) out[n] = text;
      }
      return out;
    } catch {
      return null;
    }
  }

  /// Whether whoever runs the server gave this repository somewhere else to
  /// keep a copy: a remote named `backup`.
  hasBackup(): boolean {
    if (!this.has()) return false;
    try {
      return this.git(this.dir, ['remote']).split('\n').some((r) => r.trim() === 'backup');
    } catch {
      return false;
    }
  }

  push(): boolean {
    try {
      this.git(this.dir, ['push', '-q', 'backup', 'HEAD:refs/heads/main'], { timeoutMs: 60_000 });
      return true;
    } catch {
      return false;
    }
  }
}

// ---- KEEPING IT ------------------------------------------------------------

export interface OrgHistoryDeps {
  repo: OrgHistoryRepo;
  /// The org as an org file, without journals. Null: it can't be exported.
  snapshot(): OrgBundle | null;
  isAdmin(caller: OrgCaller): boolean;
  /// The rules page's own setter, and the handbook's: a restore goes through
  /// the same checks as a person changing them.
  setRules?(caller: OrgCaller, patch: Record<string, unknown>): Result;
  setHandbook?(caller: OrgCaller, text: string): Result;
  ruleLabel?(key: string): string;
  now(): number;
  log?(text: string): void;
  setTimeout?(fn: () => void, ms: number): unknown;
}

/// How long changes made together wait to be one commit.
export const HISTORY_SETTLE_MS = 10_000;
const NOT_ADMIN = 'Only admins can read the org’s history.';
const UNLOGGED = 'Changed without a line in the decision log.';

export class OrgHistory {
  private pending: Array<{ by: string; what: string }> = [];
  private armed = false;
  private busy = false;
  private broken = false;
  private backup: { at: number; ok: boolean } | null = null;

  constructor(private readonly deps: OrgHistoryDeps) {}

  /// Something was recorded in the decision log: a commit follows shortly,
  /// with everything else recorded meanwhile, if the org's setup changed.
  note(entry: { by: string; what: string }): void {
    this.pending.push({ by: entry.by, what: entry.what });
    if (this.pending.length > 200) this.pending.shift();
    if (this.armed) return;
    this.armed = true;
    (this.deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms).unref?.()))(() => {
      this.armed = false;
      this.save();
    }, HISTORY_SETTLE_MS);
  }

  /// Commit the org as it is now, if it differs from the last commit. Also
  /// run on a timer, so a change nothing recorded is still kept.
  save(first = false): { hash: string } | null {
    if (this.busy || this.broken) return null;
    this.busy = true;
    const said = this.pending;
    this.pending = [];
    try {
      const bundle = this.deps.snapshot();
      if (!bundle) return null;
      const people = [...new Set(said.map((s) => s.by))];
      const lines = said.map((s) => (people.length > 1 ? `${s.by}: ${s.what}` : s.what));
      const made = this.deps.repo.commit(historyFiles(bundle), {
        by: people.length === 1 ? people[0] : people.length ? 'Several people' : 'overgo',
        what: lines[0] ?? (first ? 'Started keeping history: the org as it is now.' : UNLOGGED),
        more: lines.slice(1),
        at: this.deps.now(),
      });
      if (made && this.deps.repo.hasBackup()) this.backup = { at: this.deps.now(), ok: this.deps.repo.push() };
      return made;
    } catch (err) {
      // Usually no git on the server. Said once; the org runs on without it.
      this.broken = true;
      this.deps.log?.(`Org history is off: ${String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 200)}`);
      return null;
    } finally {
      this.busy = false;
    }
  }

  list(caller: OrgCaller, q: { limit?: number; offset?: number; worker?: string } = {}): Result<{ entries: HistoryEntry[]; total: number; keeping: boolean; backup: { set: boolean; at?: number; ok?: boolean } }> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: NOT_ADMIN };
    const { entries, total } = this.deps.repo.log(q);
    return { ok: true, entries, total, keeping: !this.broken, backup: { set: this.deps.repo.hasBackup(), ...(this.backup ?? {}) } };
  }

  show(caller: OrgCaller, hash: string): Result<{ entry: HistoryEntry; diff: string; cut: boolean }> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: NOT_ADMIN };
    const one = this.deps.repo.show(hash);
    return one ? { ok: true, ...one } : { ok: false, error: 'That version isn’t in the history.' };
  }

  /// The org as it was at a commit, as an org file: to keep somewhere else,
  /// or to import on a new server.
  exportAt(caller: OrgCaller, hash: string): Result<{ bundle: OrgBundle; filename: string }> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: NOT_ADMIN };
    const one = this.deps.repo.show(hash);
    const files = one ? this.deps.repo.filesAt(hash) : null;
    if (!one || !files) return { ok: false, error: 'That version isn’t in the history.' };
    const made = bundleFromFiles(files, one.entry.at);
    if (!made.ok) return made;
    return { ok: true, bundle: made.bundle, filename: orgBundleFilename(made.bundle.source.org, one.entry.at) };
  }

  /// Put the org's rules or its handbook back as they were at a commit.
  /// `dryRun` says what would change and changes nothing. Workers go back
  /// from their own History tab.
  restore(caller: OrgCaller, hash: string, part: string, dryRun: boolean): Result<{ part: 'rules' | 'handbook'; changes: string[]; dryRun: boolean }> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: 'Only admins can put the org back to an earlier version.' };
    const one = this.deps.repo.show(hash);
    if (!one) return { ok: false, error: 'That version isn’t in the history.' };
    const now = this.deps.snapshot();
    if (!now) return { ok: false, error: 'The org as it is now couldn’t be read, so nothing was changed.' };
    const day = new Date(one.entry.at).toISOString().slice(0, 10);
    if (part === 'handbook') {
      const then = (this.deps.repo.fileAt(hash, SETUP_FILES.handbook) ?? '').trim();
      if (then === (now.setup?.handbook ?? '').trim()) return { ok: true, part, changes: [], dryRun };
      if (dryRun) return { ok: true, part, changes: ['Handbook'], dryRun };
      if (!this.deps.setHandbook) return { ok: false, error: 'There’s no handbook on this server.' };
      const res = this.deps.setHandbook(caller, then);
      if (!res.ok) return res;
      this.note({ by: caller.name, what: `Put the handbook back as it was on ${day}.` });
      return { ok: true, part, changes: ['Handbook'], dryRun };
    }
    if (part !== 'rules') return { ok: false, error: 'Rules or the handbook can be put back from here. A worker goes back from its own History tab.' };
    let then: Record<string, unknown> = {};
    try {
      then = JSON.parse(this.deps.repo.fileAt(hash, SETUP_FILES.rules) ?? '{}') as Record<string, unknown>;
    } catch {
      return { ok: false, error: 'That version’s rules can’t be read.' };
    }
    const cur = (now.setup?.rules ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const k of PORTABLE_RULES) if (JSON.stringify(then[k] ?? null) !== JSON.stringify(cur[k] ?? null)) patch[k] = then[k] ?? null;
    const changes = Object.keys(patch).map((k) => this.deps.ruleLabel?.(k) ?? k);
    if (dryRun || !changes.length) return { ok: true, part, changes, dryRun };
    if (!this.deps.setRules) return { ok: false, error: 'Rules can’t be changed on this server.' };
    const res = this.deps.setRules(caller, patch);
    if (!res.ok) return res;
    this.note({ by: caller.name, what: `Put the org’s rules back as they were on ${day}: ${changes.join(', ')}.` });
    return { ok: true, part, changes, dryRun };
  }
}
