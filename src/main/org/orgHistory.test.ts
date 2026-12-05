import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ORG_BUNDLE_FORMAT, ORG_BUNDLE_VERSION, type OrgBundle } from './orgBundle';
import { HISTORY_SETTLE_MS, OrgHistory, OrgHistoryRepo, bundleFromFiles, historyFiles } from './orgHistory';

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
    const repo = new OrgHistoryRepo(tmp());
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
    });
    return { history, repo, timers, set, change: (b: OrgBundle) => (now = b) };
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

  it('is for admins only', () => {
    const { history } = keeper({ admin: false });
    const first = history.save(true)!;
    const sam = { name: 'Sam', admin: false };
    expect(history.list(sam)).toMatchObject({ ok: false });
    expect(history.show(sam, first.hash)).toMatchObject({ ok: false });
    expect(history.exportAt(sam, first.hash)).toMatchObject({ ok: false });
    expect(history.restore(sam, first.hash, 'rules', false)).toMatchObject({ ok: false });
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
});
