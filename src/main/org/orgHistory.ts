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
// An admin can give it an address to back up to (Setup → History): each
// commit is pushed there as well, and a push that failed is tried again.

import { execFile, execFileSync } from 'node:child_process';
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
  // A tool behind the server's own gateway is at a port picked afresh at
  // every start: not a change to the org, so not one here.
  for (const p of Object.keys(files)) files[p] = files[p].replace(/(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])):\d{2,5}(?=[/"'\s]|$)/gm, '$1:0');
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

type GitOpts = { timeoutMs?: number; author?: string; date?: string; env?: Record<string, string>; input?: string };
export type GitRun = (dir: string, args: string[], opts?: GitOpts) => string;
/// The same, off the server's main thread: for a push, which waits on a network.
export type GitRunAsync = (dir: string, args: string[], opts?: GitOpts) => Promise<string>;

/// git as the server itself, with nobody's config but the repository's own:
/// no hooks, no signing, no prompts.
const gitArgs = (args: string[]) => ['-c', `core.hooksPath=${os.devNull}`, '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args];
const gitEnv = (opts: GitOpts): NodeJS.ProcessEnv => {
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, GIT_INDEX_FILE: _i, ...env } = process.env;
  const who = opts.author ?? 'overgo';
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: who,
    GIT_AUTHOR_EMAIL: 'overgo@localhost',
    GIT_COMMITTER_NAME: 'overgo',
    GIT_COMMITTER_EMAIL: 'overgo@localhost',
    ...(opts.date ? { GIT_AUTHOR_DATE: opts.date, GIT_COMMITTER_DATE: opts.date } : {}),
    ...(opts.env ?? {}),
  };
};
const GIT_BUFFER = 64 * 1024 * 1024;

export const runGit: GitRun = (dir, args, opts = {}) =>
  execFileSync('git', gitArgs(args), {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: GIT_BUFFER,
    timeout: opts.timeoutMs ?? 30_000,
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(opts.input === undefined ? {} : { input: opts.input }),
    env: gitEnv(opts),
  });

export const runGitAsync: GitRunAsync = (dir, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile('git', gitArgs(args), { cwd: dir, encoding: 'utf8', maxBuffer: GIT_BUFFER, timeout: opts.timeoutMs ?? 30_000, env: gitEnv(opts) }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      (err as { stderr?: string }).stderr = stderr;
      reject(err);
    });
    child.stdin?.end(opts.input ?? '');
  });

/// A lock this old was left by a git that died: every git run here that
/// takes it is over within its 30 seconds.
const STALE_LOCK_MS = 60_000;
const firstLine = (err: unknown) => String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 200);

const CHANGE: Record<string, HistoryEntry['files'][number]['change']> = { A: 'added', M: 'changed', D: 'removed', R: 'renamed' };

export class OrgHistoryRepo {
  private readonly gitAsync: GitRunAsync;
  /// Where the backup is, once read: undefined is "not read yet".
  private url: string | null | undefined;

  constructor(
    readonly dir: string,
    private readonly git: GitRun = runGit,
    gitAsync?: GitRunAsync,
  ) {
    // A git handed in (a test's) runs the push too, unless it brings its own.
    this.gitAsync = gitAsync ?? (git === runGit ? runGitAsync : async (d, a, o) => git(d, a, o));
  }

  /// Take away a lock a git that died left behind, or nothing here can be
  /// committed again until someone deletes it by hand.
  private clearStaleLock(): void {
    const lock = path.join(this.dir, '.git', 'index.lock');
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) fs.rmSync(lock, { force: true });
    } catch {
      // no lock
    }
  }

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
    this.clearStaleLock();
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

  /// When a commit was made. Null: there is no such commit.
  at(hash: string): number | null {
    if (!HASH.test(hash) || !this.has()) return null;
    try {
      const at = Number(this.git(this.dir, ['log', '-1', '--format=%at', hash]).trim());
      return Number.isFinite(at) && at > 0 ? at * 1000 : null;
    } catch {
      return null;
    }
  }

  /// Every file of a commit, read by one git and not one for each file.
  filesAt(hash: string): Record<string, string> | null {
    if (!HASH.test(hash) || !this.has()) return null;
    try {
      const names = this.git(this.dir, ['ls-tree', '-r', '--name-only', '-z', hash]).split('\0').filter((n) => n && !n.includes('\n'));
      if (!names.length) return {};
      // `<id> blob <bytes>\n<the file>\n` for each name asked for, in order.
      const all = Buffer.from(this.git(this.dir, ['cat-file', '--batch'], { input: names.map((n) => `${hash}:${n}\n`).join('') }), 'utf8');
      const out: Record<string, string> = {};
      let pos = 0;
      for (const n of names) {
        const nl = all.indexOf(0x0a, pos);
        if (nl < 0) break;
        const head = all.subarray(pos, nl).toString('utf8').split(' ');
        if (head[head.length - 1] === 'missing') {
          pos = nl + 1;
          continue;
        }
        const size = Number(head[2]);
        if (!Number.isFinite(size)) break;
        out[n] = all.subarray(nl + 1, nl + 1 + size).toString('utf8');
        pos = nl + 1 + size + 1;
      }
      return out;
    } catch {
      return null;
    }
  }

  private ensure(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (this.has()) return;
    this.git(this.dir, ['init', '-q']);
    this.git(this.dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  }

  /// Where a copy of every commit is pushed: the remote named `backup`.
  backupUrl(): string | null {
    if (this.url !== undefined) return this.url;
    if (!this.has()) return null;
    try {
      this.url = this.git(this.dir, ['remote', 'get-url', 'backup']).trim() || null;
    } catch {
      this.url = null;
    }
    return this.url;
  }

  hasBackup(): boolean {
    return this.backupUrl() !== null;
  }

  private credentialsFile(): string {
    return path.join(this.dir, '.git', 'backup-credentials');
  }

  /// Earlier builds kept the sign-in in a file here. Nothing writes it now
  /// (it is in the server's secrets store); what's left of it is taken away.
  private dropOldSignIn(): void {
    fs.rmSync(this.credentialsFile(), { force: true });
    try {
      this.git(this.dir, ['config', '--local', '--unset-all', 'credential.helper']);
    } catch {
      // wasn't set
    }
  }

  /// Point the backup at an address. Its sign-in is not kept here.
  setBackup(url: string): void {
    this.ensure();
    if (this.backupUrl() !== null) this.git(this.dir, ['remote', 'remove', 'backup']);
    this.url = undefined;
    this.git(this.dir, ['remote', 'add', '--', 'backup', url]);
    this.dropOldSignIn();
  }

  removeBackup(): void {
    if (!this.has()) return;
    if (this.backupUrl() !== null) this.git(this.dir, ['remote', 'remove', 'backup']);
    this.url = undefined;
    this.dropOldSignIn();
  }

  /// Push every commit to the backup. `why`, when it failed, is for a person:
  /// never git's own words, which can carry an address.
  /// `login` is handed to git for this one push, in its environment: never
  /// on its command line, in its config or on disk.
  /// It waits on a network, so it never runs on the server's main thread.
  async push(login?: { username: string; token: string }): Promise<{ ok: boolean; why?: string }> {
    const url = this.backupUrl();
    if (!url) return { ok: false, why: 'No backup address is set.' };
    // An https address reaches https and nothing else, wherever it redirects.
    const only = /^https:\/\//i.test(url) ? ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'http.followRedirects=false'] : [];
    try {
      // No helper but ours, which answers from the two variables below.
      const helper = login ? ['-c', 'credential.helper=', '-c', 'credential.helper=!f() { echo "username=${OVERGO_BACKUP_USER}"; echo "password=${OVERGO_BACKUP_TOKEN}"; }; f'] : [];
      await this.gitAsync(this.dir, [...only, ...helper, 'push', '-q', 'backup', 'HEAD:refs/heads/main'], { timeoutMs: 60_000, ...(login ? { env: { OVERGO_BACKUP_USER: login.username, OVERGO_BACKUP_TOKEN: login.token } } : {}) });
      return { ok: true };
    } catch (err) {
      return { ok: false, why: pushFailure(String((err as { stderr?: unknown }).stderr ?? '') + String(err instanceof Error ? err.message : err)) };
    }
  }
}

function pushFailure(text: string): string {
  const t = text.toLowerCase();
  if (/overcli: not running git/.test(t)) return 'The server\u2019s git guard wouldn\u2019t push from the history repository: its config names an address the server doesn\u2019t trust.';
  if (/src refspec|does not match any/.test(t)) return 'Nothing has been saved yet to push.';
  if (/authentication failed|could not read username|invalid username|permission .* denied|\b403\b|\b401\b/.test(t)) return 'The address refused the sign-in. Check the token can write to that repository.';
  if (/not found|\b404\b/.test(t)) return 'There is no repository at that address, or the token can\u2019t see it.';
  if (/rejected|non-fast-forward|fetch first/.test(t)) return 'That repository already has other history in it. Use an empty one.';
  if (/could not resolve host|unable to access|timed out|etimedout|connection refused|does not appear to be a git repository/.test(t)) return 'The server couldn\u2019t reach a repository at that address.';
  return 'The push didn\u2019t go through.';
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
  /// A line for the decision log, for what is done to the history itself.
  record?(caller: OrgCaller, what: string): void;
  /// The backup's sign-in, in the server's secrets store with the host it is
  /// for. Absent: only a repository that needs no sign-in can be a backup.
  login?: { get(): Promise<BackupLogin | null>; set(login: BackupLogin): Promise<boolean>; remove(): Promise<boolean> };
  now(): number;
  log?(text: string): void;
  setTimeout?(fn: () => void, ms: number): unknown;
}

export interface BackupLogin {
  /// The host it signs in to: it is never sent anywhere else.
  host: string;
  username: string;
  token: string;
}

/// How long changes made together wait to be one commit.
export const HISTORY_SETTLE_MS = 10_000;
const NOT_ADMIN = 'Only admins can read the org’s history.';
const UNLOGGED = 'Changed without a line in the decision log.';
const WHILE_AWAY = 'Changed since the server last ran.';

/// A push that keeps failing is tried less and less often, up to this long
/// apart: a backup host that is down is not asked every ten minutes for ever.
const PUSH_RETRY_MS = 10 * 60_000;
const PUSH_RETRY_MAX_MS = 6 * 3_600_000;

type Pushed = { ok: boolean; why?: string };

export class OrgHistory {
  private pending: Array<{ by: string; what: string }> = [];
  private armed = false;
  private busy = false;
  /// No git on this server: off until it is restarted with one.
  private broken = false;
  /// Why the last save didn't go through. It is tried again.
  private failing: string | null = null;
  private backup: { at: number; ok: boolean; why?: string } | null = null;
  private login: BackupLogin | null = null;
  private pushing: Promise<Pushed> | null = null;
  private pushAgain = false;
  private pushFails = 0;
  private nextPushAt = 0;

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

  /// The backup's sign-in out of the secrets store, once at start.
  async start(): Promise<void> {
    try {
      this.login = (await this.deps.login?.get()) ?? null;
    } catch {
      this.login = null;
    }
  }

  /// Commit the org as it is now, if it differs from the last commit. Also
  /// run on a timer, so a change nothing recorded is still kept. The push to
  /// the backup follows on its own: nothing here waits for it.
  save(atStart = false, opts: { push?: boolean } = {}): { hash: string } | null {
    if (this.busy || this.broken) return null;
    this.busy = true;
    const said = this.pending;
    this.pending = [];
    // What was said about a change that couldn't be saved is said with the save that works.
    const putBack = () => {
      this.pending = [...said, ...this.pending].slice(-200);
    };
    try {
      const bundle = this.deps.snapshot();
      if (!bundle) {
        putBack();
        return null;
      }
      const people = [...new Set(said.map((s) => s.by))];
      const lines = said.map((s) => (people.length > 1 ? `${s.by}: ${s.what}` : s.what));
      const made = this.deps.repo.commit(historyFiles(bundle), {
        by: people.length === 1 ? people[0] : people.length ? 'Several people' : 'overgo',
        // "Started" once, for the first commit there ever is.
        what: lines[0] ?? (this.deps.repo.log({ limit: 1 }).total === 0 ? 'Started keeping history: the org as it is now.' : atStart ? WHILE_AWAY : UNLOGGED),
        more: lines.slice(1),
        at: this.deps.now(),
      });
      this.failing = null;
      // After a commit, and again at each look while the last push failed.
      if (opts.push !== false && (made || !this.backup?.ok) && this.deps.repo.hasBackup()) void this.pushBackup(false);
      return made;
    } catch (err) {
      putBack();
      const why = firstLine(err);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || /\bENOENT\b/.test(why)) {
        // No git on the server. Said once; the org runs on without it.
        this.broken = true;
        this.deps.log?.(`Org history is off: ${why}`);
      } else {
        // Anything else passes (a lock, a slow disk): the next change or look tries again.
        if (this.failing !== why) this.deps.log?.(`Org history: a save didn’t go through and will be tried again: ${why}`);
        this.failing = why;
      }
      return null;
    } finally {
      this.busy = false;
    }
  }

  /// Push to the backup, one push at a time. `force` is a person asking:
  /// it doesn't wait out a run of failures, and it pushes what is there now
  /// even when a push is already on its way.
  private pushBackup(force: boolean): Promise<Pushed> {
    if (this.pushing) {
      // What was committed since that push began goes in one more after it.
      this.pushAgain = true;
      return this.pushing;
    }
    if (!force && this.deps.now() < this.nextPushAt) return Promise.resolve(this.backup ?? { ok: false });
    this.pushing = this.pushUntilCurrent().finally(() => {
      this.pushing = null;
    });
    return this.pushing;
  }

  private async pushUntilCurrent(): Promise<Pushed> {
    let res: Pushed;
    do {
      this.pushAgain = false;
      res = await this.pushOnce();
    } while (this.pushAgain && res.ok);
    this.pushAgain = false;
    return res;
  }

  private async pushOnce(): Promise<Pushed> {
    // Its sign-in goes to the host it was saved for and no other.
    let host = '';
    try {
      host = new URL(this.deps.repo.backupUrl() ?? '').host;
    } catch {
      // not an address with a host
    }
    let res: Pushed;
    try {
      res = await this.deps.repo.push(this.login && this.login.host === host ? { username: this.login.username, token: this.login.token } : undefined);
    } catch {
      res = { ok: false, why: 'The push didn’t go through.' };
    }
    const was = this.backup;
    const now = this.deps.now();
    this.backup = { at: now, ...res };
    if (res.ok) {
      if (was && !was.ok) this.deps.log?.('Org history: the backup is being pushed to again.');
      this.pushFails = 0;
      this.nextPushAt = 0;
    } else {
      this.pushFails++;
      // The first retry is the next look; after that, twice as long each time.
      this.nextPushAt = this.pushFails < 2 ? 0 : now + Math.min(PUSH_RETRY_MAX_MS, PUSH_RETRY_MS * 2 ** (this.pushFails - 1));
      // Our own words for it, never git's: said when it changes, not at every try.
      if (!was || was.ok || was.why !== res.why) this.deps.log?.(`Org history: the push to its backup failed. ${res.why ?? ''}`.trim());
    }
    return res;
  }

  /// Resolves once no push is on its way.
  async idle(): Promise<void> {
    while (this.pushing) await this.pushing.catch(() => undefined);
  }

  list(caller: OrgCaller, q: { limit?: number; offset?: number; worker?: string } = {}): Result<{ entries: HistoryEntry[]; total: number; keeping: boolean; failing?: boolean; backup: { set: boolean; url?: string; at?: number; ok?: boolean; why?: string } }> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: NOT_ADMIN };
    const { entries, total } = this.deps.repo.log(q);
    const url = this.deps.repo.backupUrl();
    return { ok: true, entries, total, keeping: !this.broken, ...(this.failing ? { failing: true } : {}), backup: { set: !!url, ...(url ? { url } : {}), ...(url && this.backup ? this.backup : {}) } };
  }

  /// Keep a copy of every commit in a repository somewhere else: its https
  /// address and, for a private one, a token that can write to it. Pushed at
  /// once, so a wrong address or token is known now and not at the next change.
  async setBackup(caller: OrgCaller, input: { url?: unknown; username?: unknown; token?: unknown }): Promise<Result<{ pushed: boolean; why?: string }>> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: 'Only admins can set where the org’s history is backed up.' };
    if (this.broken) return { ok: false, error: 'History is off on this server, so there is nothing to back up.' };
    const raw = typeof input.url === 'string' ? input.url.trim() : '';
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return { ok: false, error: 'That isn’t an address. It looks like https://host/owner/repository.git.' };
    }
    // https only: other transports can run a program or read the server's files.
    if (u.protocol !== 'https:' || !u.hostname || /\s/.test(raw)) return { ok: false, error: 'Use the repository’s https address.' };
    if (u.username || u.password) return { ok: false, error: 'Leave the name and token out of the address, and put the token in its own box.' };
    const token = typeof input.token === 'string' ? input.token.trim() : '';
    const username = (typeof input.username === 'string' ? input.username.trim() : '') || 'git';
    if (token.length > 4000 || username.length > 200 || /[\r\n]/.test(token + username)) return { ok: false, error: 'That token or name can’t be used.' };
    // The token first: an address saved without the sign-in it needs would
    // only fail every push.
    if (token) {
      const login = { host: u.host, username, token };
      if (!this.deps.login || !(await this.deps.login.set(login))) return { ok: false, error: 'The token couldn’t be kept in this server’s secrets store, so nothing was saved. If its secrets are managed outside overgo, they can’t be changed from here.' };
      this.login = login;
    }
    try {
      this.deps.repo.setBackup(u.toString());
    } catch (err) {
      this.deps.log?.(`Org history: the backup address couldn’t be saved: ${firstLine(err)}`);
      return { ok: false, error: 'The address couldn’t be saved. The server’s log says why.' };
    }
    this.deps.record?.(caller, `Set where the org’s history is backed up: ${u.host}${u.pathname}.`);
    return this.commitThenPush();
  }

  async removeBackup(caller: OrgCaller): Promise<Result> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: 'Only admins can set where the org’s history is backed up.' };
    try {
      this.deps.repo.removeBackup();
    } catch (err) {
      this.deps.log?.(`Org history: the backup couldn’t be removed: ${firstLine(err)}`);
      return { ok: false, error: 'The backup couldn’t be removed. The server’s log says why.' };
    }
    this.backup = null;
    this.login = null;
    this.pushFails = 0;
    this.nextPushAt = 0;
    await this.deps.login?.remove();
    this.deps.record?.(caller, 'Stopped backing up the org’s history. What was already pushed stays where it is.');
    return { ok: true };
  }

  async pushNow(caller: OrgCaller): Promise<Result<{ pushed: boolean; why?: string }>> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: 'Only admins can do that.' };
    if (!this.deps.repo.hasBackup()) return { ok: false, error: 'No backup address is set.' };
    return this.commitThenPush();
  }

  /// Commit what there is, then one push of it, waited for.
  private async commitThenPush(): Promise<Result<{ pushed: boolean; why?: string }>> {
    this.save(false, { push: false });
    const res = await this.pushBackup(true);
    return { ok: true, pushed: res.ok, ...(res.why ? { why: res.why } : {}) };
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
    const at = this.deps.repo.at(hash);
    const files = at === null ? null : this.deps.repo.filesAt(hash);
    if (at === null || !files) return { ok: false, error: 'That version isn’t in the history.' };
    const made = bundleFromFiles(files, at);
    if (!made.ok) return made;
    return { ok: true, bundle: made.bundle, filename: orgBundleFilename(made.bundle.source.org, at) };
  }

  /// Put the org's rules or its handbook back as they were at a commit.
  /// `dryRun` says what would change and changes nothing. Workers go back
  /// from their own History tab.
  restore(caller: OrgCaller, hash: string, part: string, dryRun: boolean): Result<{ part: 'rules' | 'handbook'; changes: string[]; dryRun: boolean }> {
    if (!this.deps.isAdmin(caller)) return { ok: false, error: 'Only admins can put the org back to an earlier version.' };
    const at = this.deps.repo.at(hash);
    if (at === null) return { ok: false, error: 'That version isn’t in the history.' };
    const now = this.deps.snapshot();
    if (!now) return { ok: false, error: 'The org as it is now couldn’t be read, so nothing was changed.' };
    const day = new Date(at).toISOString().slice(0, 10);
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
