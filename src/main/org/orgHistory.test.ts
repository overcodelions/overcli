import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ORG_BUNDLE_FORMAT, ORG_BUNDLE_VERSION, type OrgBundle } from './orgBundle';
import { HISTORY_SETTLE_MS, OrgHistory, OrgHistoryRepo, bundleFromFiles, historyFiles, runGit, type BackupLogin } from './orgHistory';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const bundle = (over: { handbook?: string; rules?: Record<string, unknown>; yaml?: string; teams?: OrgBundle['teams'] } = {}): OrgBundle => ({
  format: ORG_BUNDLE_FORMAT,
  version: ORG_BUNDLE_VERSION,
  exportedAt: 5,
  source: { kind: 'server', org: 'Acme' },
  workers: [{ sourceId: ID, yaml: over.yaml ?? 'not a worker file\n', trust: 'trusted', enabled: true, manager: { name: 'Pat' } }],
  teams: over.teams ?? [],
  processes: [],
  setup: { rules: over.rules ?? { timezone: 'Europe/London', orgBudgetUSD: 500 }, handbook: over.handbook ?? 'Be kind.' },
});

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'org-history-'));
  dirs.push(d);
  return path.join(d, 'org-history');
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('the org as files', () => {
  it('is one readable file per thing, the same files for the same org', () => {
    const files = historyFiles(bundle({ teams: [{ sourceId: 't1', name: 'Launch Crew', budgetUSDPerTask: 5, members: [] }] }));
    expect(Object.keys(files).sort()).toEqual(['org.json', 'setup/handbook.md', 'setup/rules.json', 'teams/launch-crew--t1.json', `workers/${ID}--${ID}.json`, `workers/${ID}--${ID}.yaml`]);
    // No date in any of them: exporting later is not a change.
    expect(historyFiles({ ...bundle({ teams: [{ sourceId: 't1', name: 'Launch Crew', budgetUSDPerTask: 5, members: [] }] }), exportedAt: 99 })).toEqual(files);
    expect(JSON.parse(files[`workers/${ID}--${ID}.json`])).toEqual({ trust: 'trusted', enabled: true, manager: { name: 'Pat' } });
  });

  it('doesn\u2019t count the port a local tool got at this start as a change', () => {
    const at = (port: number) => historyFiles(bundle({ yaml: `tools:\n  - name: acme-graph\n    url: http://127.0.0.1:${port}/t/acme-graph\n    docs: https://example.com:8443/x\n` }));
    expect(at(39171)).toEqual(at(39421));
    expect(at(39171)[`workers/${ID}--${ID}.yaml`]).toContain('http://127.0.0.1:0/t/acme-graph');
    // Anywhere else keeps its port.
    expect(at(39171)[`workers/${ID}--${ID}.yaml`]).toContain('https://example.com:8443/x');
  });

  it('goes back into an org file', () => {
    const back = bundleFromFiles(historyFiles(bundle()), 77);
    if (!back.ok) throw new Error(back.error);
    expect(back.bundle.exportedAt).toBe(77);
    expect(back.bundle.source).toEqual({ kind: 'server', org: 'Acme' });
    expect(back.bundle.workers).toEqual([{ sourceId: ID, yaml: 'not a worker file\n', trust: 'trusted', enabled: true, manager: { name: 'Pat' } }]);
    expect(back.bundle.setup).toMatchObject({ handbook: 'Be kind.', rules: { timezone: 'Europe/London', orgBudgetUSD: 500 } });
  });
});

describe.skipIf(!hasGit)('the history kept in git', () => {
  it('commits a change with who made it and what it was, and nothing when nothing changed', () => {
    const repo = new OrgHistoryRepo(tmp());
    const first = repo.commit(historyFiles(bundle()), { by: 'overgo', what: 'Started keeping history.', at: 1_700_000_000_000 });
    expect(first?.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(repo.commit(historyFiles(bundle()), { by: 'Pat', what: 'Nothing.', at: 1_700_000_100_000 })).toBeNull();
    const second = repo.commit(historyFiles(bundle({ handbook: 'Be kind. Be brief.' })), { by: 'Pat <x>', what: 'Changed the handbook.', more: ['Paused Open.'], at: 1_700_000_200_000 });
    const { entries, total } = repo.log();
    expect(total).toBe(2);
    expect(entries[0]).toEqual({ hash: second!.hash, at: 1_700_000_200_000, by: 'Pat x', what: 'Changed the handbook.', more: ['Paused Open.'], files: [{ path: 'setup/handbook.md', change: 'changed' }] });
    expect(entries[1].files.map((f) => f.change)).toEqual(['added', 'added', 'added', 'added', 'added']);
    const shown = repo.show(second!.hash)!;
    expect(shown.diff).toContain('-Be kind.');
    expect(shown.diff).toContain('+Be kind. Be brief.');
    expect(repo.fileAt(first!.hash, 'setup/handbook.md')).toBe('Be kind.\n');
    expect(repo.show('not-a-hash')).toBeNull();
    expect(repo.fileAt(first!.hash, '../../etc/passwd')).toBeNull();
  });

  it('drops the file of what was removed, and finds one worker’s changes', () => {
    const repo = new OrgHistoryRepo(tmp());
    repo.commit(historyFiles(bundle()), { by: 'overgo', what: 'First.', at: 1_700_000_000_000 });
    repo.commit(historyFiles(bundle({ handbook: 'Other.' })), { by: 'Pat', what: 'Handbook.', at: 1_700_000_100_000 });
    repo.commit(historyFiles(bundle({ handbook: 'Other.', yaml: 'changed\n' })), { by: 'Pat', what: 'Changed a worker.', at: 1_700_000_200_000 });
    expect(repo.log({ worker: ID }).entries.map((e) => e.what)).toEqual(['Changed a worker.', 'First.']);
    const gone = repo.commit(historyFiles({ ...bundle({ handbook: 'Other.' }), workers: [] }), { by: 'Pat', what: 'Retired it.', at: 1_700_000_300_000 });
    expect(repo.show(gone!.hash)!.entry.files.map((f) => f.change)).toEqual(['removed', 'removed']);
    expect(fs.existsSync(path.join(repo.dir, 'workers', `${ID}--${ID}.yaml`))).toBe(false);
    expect(repo.hasBackup()).toBe(false);
  });

  const keeper = (over: { admin?: boolean } = {}) => {
    let now: OrgBundle = bundle();
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const set: unknown[] = [];
    const pushes: Array<{ args: string[]; env?: Record<string, string> }> = [];
    const repo = new OrgHistoryRepo(tmp(), (dir, args, opts) => {
      if (args.includes('push')) pushes.push({ args, ...(opts?.env ? { env: opts.env } : {}) });
      return runGit(dir, args, opts);
    });
    let kept: BackupLogin | null = null;
    let at = 1_700_000_000_000;
    const history = new OrgHistory({
      repo,
      snapshot: () => now,
      isAdmin: () => over.admin !== false,
      setRules: (_c, patch) => (set.push(patch), { ok: true }),
      setHandbook: (_c, text) => (set.push(text), { ok: true }),
      ruleLabel: (k) => ({ timezone: 'Time zone', orgBudgetUSD: 'Monthly org budget' } as Record<string, string>)[k] ?? k,
      now: () => (at += 60_000),
      setTimeout: (fn, ms) => timers.push({ fn, ms }),
      login: { get: async () => kept, set: async (l) => ((kept = l), true), remove: async () => ((kept = null), true) },
    });
    return { history, repo, timers, set, pushes, kept: () => kept, change: (b: OrgBundle) => (now = b) };
  };
  const pat = { name: 'Pat', admin: true };

  it('makes one commit of what was recorded together, and one for a change nothing recorded', () => {
    const { history, timers, change } = keeper();
    history.save(true);
    change(bundle({ handbook: 'New.' }));
    history.note({ by: 'Pat', what: 'Changed the handbook.' });
    history.note({ by: 'Pat', what: 'Started a run of Open now.' });
    expect(timers.map((t) => t.ms)).toEqual([HISTORY_SETTLE_MS]);
    timers[0].fn();
    // Recorded, but the org's setup is the same: no commit.
    history.note({ by: 'Sam', what: 'Asked Open something.' });
    timers[1].fn();
    change(bundle({ handbook: 'New.', rules: { timezone: 'Europe/Paris' } }));
    history.save();
    const listed = history.list(pat);
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.entries.map((e) => [e.by, e.what, e.more])).toEqual([
      ['overgo', 'Changed without a line in the decision log.', []],
      ['Pat', 'Changed the handbook.', ['Started a run of Open now.']],
      ['overgo', 'Started keeping history: the org as it is now.', []],
    ]);
    expect(listed).toMatchObject({ total: 3, keeping: true, backup: { set: false } });
  });

  it('gives the org as it was as an org file, and puts rules or the handbook back through their own setters', () => {
    const { history, set, change } = keeper();
    const first = history.save(true)!;
    change(bundle({ handbook: 'New.', rules: { timezone: 'Europe/Paris', hirers: ['U0ACMEPAT'] } }));
    history.save();
    const file = history.exportAt(pat, first.hash);
    if (!file.ok) throw new Error(file.error);
    expect(file.bundle.setup?.handbook).toBe('Be kind.');
    expect(file.filename).toMatch(/^acme-org-\d{4}-\d\d-\d\d\.json$/);
    // What would change, and nothing changed.
    expect(history.restore(pat, first.hash, 'rules', true)).toEqual({ ok: true, part: 'rules', changes: ['Time zone', 'hirers', 'Monthly org budget'], dryRun: true });
    expect(set).toEqual([]);
    expect(history.restore(pat, first.hash, 'rules', false)).toMatchObject({ ok: true, changes: ['Time zone', 'hirers', 'Monthly org budget'] });
    // A rule that wasn't set then is taken off again.
    expect(set).toEqual([{ timezone: 'Europe/London', hirers: null, orgBudgetUSD: 500 }]);
    expect(history.restore(pat, first.hash, 'handbook', false)).toMatchObject({ ok: true, changes: ['Handbook'] });
    expect(set[1]).toBe('Be kind.');
    expect(history.restore(pat, first.hash, 'workers', false)).toMatchObject({ ok: false });
    expect(history.restore(pat, 'abc', 'rules', false)).toMatchObject({ ok: false });
  });

  it('pushes each commit to its backup, says why when it can\u2019t, and tries again at the next look', async () => {
    const { history, repo, change } = keeper();
    history.save(true);
    const remote = path.join(path.dirname(repo.dir), 'backup.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const there = () => execFileSync('git', ['-C', remote, 'log', '--format=%s', 'main'], { encoding: 'utf8' }).trim().split('\n');
    // The page's own door takes an https address only.
    for (const url of [remote, 'ext::sh -c id', 'ssh://git@example.com/acme/org.git', 'https://pat:secret@example.com/acme/org.git', 'not an address']) expect(await history.setBackup(pat, { url })).toMatchObject({ ok: false });
    expect(repo.hasBackup()).toBe(false);
    repo.setBackup(`file://${remote}`);
    expect(await history.pushNow(pat)).toEqual({ ok: true, pushed: true });
    expect(there()).toEqual(['Started keeping history: the org as it is now.']);
    change(bundle({ handbook: 'New.' }));
    history.note({ by: 'Pat', what: 'Changed the handbook.' });
    history.save();
    await history.idle();
    expect(there()[0]).toBe('Changed the handbook.');
    expect(history.list(pat)).toMatchObject({ backup: { set: true, url: `file://${remote}`, ok: true } });
    // The backup goes away: the next commit says so, and the look after it catches up.
    fs.renameSync(remote, `${remote}.gone`);
    change(bundle({ handbook: 'Newer.' }));
    history.save();
    await history.idle();
    expect(history.list(pat)).toMatchObject({ backup: { set: true, ok: false, why: 'The server couldn\u2019t reach a repository at that address.' } });
    fs.renameSync(`${remote}.gone`, remote);
    history.save();
    await history.idle();
    expect(history.list(pat)).toMatchObject({ backup: { ok: true } });
    expect(there()).toHaveLength(3);
    expect(await history.removeBackup(pat)).toEqual({ ok: true });
    expect(history.list(pat)).toMatchObject({ backup: { set: false } });
    expect(await history.pushNow(pat)).toMatchObject({ ok: false });
    // Two dozen git runs: slow on a busy machine.
  }, 30_000);

  it('keeps the backup\u2019s token in the secrets store, and hands it to git for the push alone', async () => {
    const { history, repo, pushes, kept } = keeper();
    history.save(true);
    // Nothing answers at this address: what matters is where the token went.
    const res = await history.setBackup(pat, { url: 'https://localhost:1/acme/org.git', username: 'bot', token: 'tok-acme-1' });
    expect(res).toMatchObject({ ok: true, pushed: false });
    // Committed, then pushed once: not once by the save and again after it.
    expect(pushes).toHaveLength(1);
    expect(kept()).toEqual({ host: 'localhost:1', username: 'bot', token: 'tok-acme-1' });
    expect(pushes.at(-1)!.env).toEqual({ OVERGO_BACKUP_USER: 'bot', OVERGO_BACKUP_TOKEN: 'tok-acme-1' });
    expect(pushes.at(-1)!.args.join(' ')).not.toContain('tok-acme-1');
    // Not in the repository's config, not in a file beside it.
    const onDisk = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? onDisk(path.join(dir, e.name)) : e.name === 'index' || /^[0-9a-f]{38}$/.test(e.name) ? '' : fs.readFileSync(path.join(dir, e.name), 'utf8'))).join('\n');
    expect(onDisk(repo.dir)).not.toContain('tok-acme-1');
    expect(JSON.stringify(history.list(pat))).not.toContain('tok-acme-1');
    // Another host with the token box left blank: the old token stays home.
    await history.setBackup(pat, { url: 'https://localhost:2/acme/org.git' });
    expect(pushes.at(-1)!.env).toBeUndefined();
    expect(await history.removeBackup(pat)).toEqual({ ok: true });
    expect(kept()).toBeNull();
  }, 30_000);

  it('says \u201cstarted\u201d once: a later start is a change since it last ran', () => {
    const { history, change } = keeper();
    history.save(true);
    change(bundle({ handbook: 'New.' }));
    history.save(true);
    const listed = history.list(pat);
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.entries.map((e) => e.what)).toEqual(['Changed since the server last ran.', 'Started keeping history: the org as it is now.']);
  });

  it('is for admins only', async () => {
    const { history } = keeper({ admin: false });
    const first = history.save(true)!;
    const sam = { name: 'Sam', admin: false };
    expect(history.list(sam)).toMatchObject({ ok: false });
    expect(history.show(sam, first.hash)).toMatchObject({ ok: false });
    expect(history.exportAt(sam, first.hash)).toMatchObject({ ok: false });
    expect(history.restore(sam, first.hash, 'rules', false)).toMatchObject({ ok: false });
    expect(await history.setBackup(sam, { url: 'https://example.com/acme/org.git' })).toMatchObject({ ok: false });
    expect(await history.removeBackup(sam)).toMatchObject({ ok: false });
    expect(await history.pushNow(sam)).toMatchObject({ ok: false });
  });

  it('turns itself off, once, when git can’t be run, and the org carries on', () => {
    const said: string[] = [];
    const history = new OrgHistory({
      repo: new OrgHistoryRepo(tmp(), () => {
        throw new Error('spawn git ENOENT');
      }),
      snapshot: () => bundle(),
      isAdmin: () => true,
      now: () => 1,
      log: (t) => said.push(t),
    });
    expect(history.save(true)).toBeNull();
    expect(history.save()).toBeNull();
    expect(said).toEqual(['Org history is off: spawn git ENOENT']);
    expect(history.list(pat)).toMatchObject({ ok: true, entries: [], keeping: false });
  });

  it('carries on after a save that failed, and clears a lock a git that died left', () => {
    const { history, repo, change } = keeper();
    history.save(true);
    const lock = path.join(repo.dir, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    change(bundle({ handbook: 'New.' }));
    history.note({ by: 'Pat', what: 'Changed the handbook.' });
    // A fresh lock may be a git still running: this save fails, and history stays on.
    expect(history.save()).toBeNull();
    expect(history.list(pat)).toMatchObject({ keeping: true, failing: true });
    // Old enough to be nobody's: taken away, and what was said goes with the commit.
    const old = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(lock, old, old);
    expect(history.save()).not.toBeNull();
    const listed = history.list(pat);
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.failing).toBeUndefined();
    expect(listed.entries[0].what).toBe('Changed the handbook.');
  }, 30_000);

  it('pushes one at a time, and less often while the backup keeps failing', async () => {
    let now = 1_700_000_000_000;
    let pushes = 0;
    let release: (() => void) | null = null;
    const said: string[] = [];
    const repo = Object.assign(new OrgHistoryRepo(tmp()), {
      hasBackup: () => true,
      backupUrl: () => 'https://example.com/acme/org.git',
      push: async () => {
        pushes++;
        await new Promise<void>((r) => (release = r));
        return { ok: false, why: 'The server couldn’t reach a repository at that address.' };
      },
    });
    let org = bundle();
    const history = new OrgHistory({ repo, snapshot: () => org, isAdmin: () => true, now: () => now, log: (t) => said.push(t) });
    const settle = async () => {
      await Promise.resolve();
      release?.();
      await history.idle();
    };
    // The save returns while the push is still out: nothing waits on the network.
    expect(history.save(true)).not.toBeNull();
    expect(pushes).toBe(1);
    org = bundle({ handbook: 'New.' });
    history.save();
    expect(pushes).toBe(1);
    await settle();
    // The first retry is the next look; after that it waits longer each time.
    history.save();
    await settle();
    expect(pushes).toBe(2);
    history.save();
    await settle();
    expect(pushes).toBe(2);
    now += 21 * 60_000;
    history.save();
    await settle();
    expect(pushes).toBe(3);
    // Said when it starts failing, not at every try.
    expect(said).toEqual(['Org history: the push to its backup failed. The server couldn’t reach a repository at that address.']);
    // A person asking doesn't wait it out.
    const asked = history.pushNow(pat);
    await settle();
    expect(await asked).toMatchObject({ ok: true, pushed: false });
    expect(pushes).toBe(4);
  }, 30_000);
});

describe('a push the server git guard refused', () => {
  it('says so, rather than the push just not going through', async () => {
    const dir = tmp();
    const repo = new OrgHistoryRepo(dir, runGit, async () => {
      throw Object.assign(new Error('Command failed: git push'), { stderr: `overcli: not running git in ${dir}: its own config sets remote.backup.url, which could send the server's credentials elsewhere or start a program.` });
    });
    repo.setBackup('https://example.com/acme/history.git');
    const res = await repo.push();
    expect(res.ok).toBe(false);
    expect(res.why).toMatch(/git guard/);
  });
});
