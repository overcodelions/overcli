import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fastForwardRepo, putBackEdits, repoEditDiff, repoEdits, repoSyncStatus, stashAndMove, switchToDefault } from './repoSync';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Overcli Test', '-c', 'user.email=test@overcli.local', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

describe('repo sync', () => {
  let sandbox: string;
  let theirs: string;
  let mine: string;

  const commit = (cwd: string, file: string, text: string) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-m', `${file}: ${text}`);
  };
  const theyPush = (file: string, text: string) => {
    commit(theirs, file, text);
    git(theirs, 'push', '-q', 'origin', 'main');
  };

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-repo-sync-'));
    const origin = path.join(sandbox, 'origin.git');
    theirs = path.join(sandbox, 'theirs');
    mine = path.join(sandbox, 'mine');
    git(sandbox, 'init', '-q', '--bare', '-b', 'main', origin);
    git(sandbox, 'init', '-q', '-b', 'main', theirs);
    git(theirs, 'remote', 'add', 'origin', origin);
    theyPush('a.txt', 'one');
    git(sandbox, 'clone', '-q', origin, mine);
  });
  afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  it('counts what is behind only once fetched, then fast-forwards it', async () => {
    theyPush('a.txt', 'two');
    theyPush('a.txt', 'three');
    expect((await repoSyncStatus({ cwd: mine })).behind).toBe(0);
    expect(await repoSyncStatus({ cwd: mine, fetch: true })).toMatchObject({
      isRepo: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 2, changed: 0,
    });
    expect(await fastForwardRepo(mine)).toEqual({ ok: true, moved: 2 });
    expect(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8')).toBe('three');
    expect(await fastForwardRepo(mine)).toEqual({ ok: true, moved: 0 });
  });

  it('leaves a checkout with edits alone', async () => {
    theyPush('b.txt', 'new');
    fs.writeFileSync(path.join(mine, 'a.txt'), 'my edit');
    expect(await repoSyncStatus({ cwd: mine, fetch: true })).toMatchObject({ behind: 1, changed: 1 });
    expect((await fastForwardRepo(mine)).ok).toBe(false);
    expect(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8')).toBe('my edit');
    expect(fs.existsSync(path.join(mine, 'b.txt'))).toBe(false);
  });

  it('leaves a diverged branch alone', async () => {
    theyPush('b.txt', 'new');
    commit(mine, 'c.txt', 'mine');
    const before = git(mine, 'rev-parse', 'HEAD');
    expect(await repoSyncStatus({ cwd: mine, fetch: true })).toMatchObject({ ahead: 1, behind: 1 });
    expect((await fastForwardRepo(mine)).ok).toBe(false);
    expect(git(mine, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('syncs past an untracked file, but never over one', async () => {
    fs.writeFileSync(path.join(mine, 'b.txt'), 'untracked');
    theyPush('a.txt', 'two');
    await repoSyncStatus({ cwd: mine, fetch: true });
    expect(await fastForwardRepo(mine)).toEqual({ ok: true, moved: 1 });
    theyPush('b.txt', 'theirs');
    await repoSyncStatus({ cwd: mine, fetch: true });
    expect((await fastForwardRepo(mine)).ok).toBe(false);
    expect(fs.readFileSync(path.join(mine, 'b.txt'), 'utf8')).toBe('untracked');
  });

  it('reports no upstream, a detached head, a dead remote and a plain folder', async () => {
    git(mine, 'checkout', '-q', '-b', 'solo');
    expect(await repoSyncStatus({ cwd: mine })).toMatchObject({ branch: 'solo', upstream: null });
    git(mine, 'checkout', '-q', '--detach');
    expect(await repoSyncStatus({ cwd: mine })).toMatchObject({ branch: '', upstream: null });
    git(mine, 'checkout', '-q', 'main');
    git(mine, 'remote', 'set-url', 'origin', path.join(sandbox, 'gone.git'));
    const dead = await repoSyncStatus({ cwd: mine, fetch: true });
    expect(dead.fetchError).toBeTruthy();
    expect(dead.branch).toBe('main');
    expect((await repoSyncStatus({ cwd: sandbox })).isRepo).toBe(false);
  });

  it('switches to the default branch and brings it up to date, keeping the branch it left', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    commit(mine, 'mine.txt', 'unpushed');
    const tip = git(mine, 'rev-parse', 'feat/x');
    theyPush('a.txt', 'two');
    expect(await repoSyncStatus({ cwd: mine, fetch: true })).toMatchObject({ branch: 'feat/x', defaultBranch: 'main' });
    expect(await switchToDefault(mine)).toEqual({ ok: true, from: 'feat/x', moved: 1 });
    expect(git(mine, 'branch', '--show-current')).toBe('main');
    expect(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8')).toBe('two');
    expect(git(mine, 'rev-parse', 'feat/x')).toBe(tip);
  });

  it('creates the default branch locally when only the remote has it', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    git(mine, 'branch', '-q', '-D', 'main');
    expect(await switchToDefault(mine)).toMatchObject({ ok: true, from: 'feat/x' });
    expect(await repoSyncStatus({ cwd: mine })).toMatchObject({ branch: 'main', upstream: 'origin/main' });
  });

  it('follows the default the remote names, and guesses only between main and master', async () => {
    git(theirs, 'push', '-q', 'origin', 'main:develop');
    git(mine, 'fetch', '-q');
    git(mine, 'remote', 'set-head', 'origin', 'develop');
    expect((await repoSyncStatus({ cwd: mine })).defaultBranch).toBe('develop');
    git(mine, 'remote', 'set-head', 'origin', '--delete');
    expect((await repoSyncStatus({ cwd: mine })).defaultBranch).toBe('main');
  });

  it('will not switch over edits, off a detached head, or onto a branch another worktree has', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    fs.writeFileSync(path.join(mine, 'a.txt'), 'my edit');
    expect((await switchToDefault(mine)).ok).toBe(false);
    expect(git(mine, 'branch', '--show-current')).toBe('feat/x');
    expect(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8')).toBe('my edit');
    git(mine, 'checkout', '-q', '--', 'a.txt');
    git(mine, 'worktree', 'add', '-q', path.join(sandbox, 'other'), 'main');
    const held = await switchToDefault(mine);
    expect(held).toMatchObject({ ok: false, error: expect.stringContaining('main is checked out in another worktree') });
    git(mine, 'checkout', '-q', '--detach');
    expect(await switchToDefault(mine)).toEqual({ ok: false, error: 'Not on a branch.' });
  });

  const read = (file: string) => fs.readFileSync(path.join(mine, file), 'utf8');
  const edit = (file: string, text: string) => fs.writeFileSync(path.join(mine, file), text);
  const stashes = () => git(mine, 'stash', 'list');

  it('lists the edits in the way and which of them are also incoming', async () => {
    theyPush('é.txt', 'x');
    theyPush('b.txt', 'one');
    await repoSyncStatus({ cwd: mine, fetch: true });
    await fastForwardRepo(mine);
    theyPush('b.txt', 'two');
    await repoSyncStatus({ cwd: mine, fetch: true });
    edit('a.txt', 'my edit');
    edit('b.txt', 'my b');
    edit('é.txt', 'accent');
    edit('new.txt', 'new');
    git(mine, 'add', 'new.txt');
    const edits = await repoEdits(mine);
    expect(edits.map((e) => [e.path, e.added, e.incoming])).toEqual([
      ['a.txt', false, false], ['b.txt', false, true], ['new.txt', true, false], ['é.txt', false, false],
    ]);
    const diff = await repoEditDiff(mine, 'a.txt');
    expect(diff.startsWith('@@')).toBe(true);
    expect(diff).toContain('+my edit');
    expect(diff).not.toContain('my b');
  });

  it('pulls underneath edits, staged or not, that nothing incoming touches', async () => {
    theyPush('b.txt', 'new');
    edit('a.txt', 'my edit');
    git(mine, 'add', 'a.txt');
    await repoSyncStatus({ cwd: mine, fetch: true });
    expect(await fastForwardRepo(mine, true)).toEqual({ ok: true, moved: 1 });
    expect([read('a.txt'), read('b.txt')]).toEqual(['my edit', 'new']);
  });

  it('never pulls over an edited file, even with autostash on', async () => {
    git(mine, 'config', 'merge.autoStash', 'true');
    theyPush('a.txt', 'two');
    edit('a.txt', 'my edit');
    await repoSyncStatus({ cwd: mine, fetch: true });
    expect((await fastForwardRepo(mine, true)).ok).toBe(false);
    expect(read('a.txt')).toBe('my edit');
    expect(stashes()).toBe('');
  });

  it('stashes edits to pull, and merges them back in', async () => {
    const lines = (a: string, z: string) => [a, '2', '3', '4', '5', '6', '7', '8', z, ''].join('\n');
    theyPush('a.txt', lines('1', '9'));
    await repoSyncStatus({ cwd: mine, fetch: true });
    await fastForwardRepo(mine);
    theyPush('a.txt', lines('theirs', '9'));
    edit('a.txt', lines('1', 'mine'));
    await repoSyncStatus({ cwd: mine, fetch: true });
    expect(await stashAndMove(mine, 'upstream')).toEqual({ ok: true, from: 'main', moved: 1 });
    expect(read('a.txt')).toBe(lines('theirs', '9'));
    const { setAside } = await repoSyncStatus({ cwd: mine });
    expect(setAside?.branch).toBe('main');
    expect(await putBackEdits(mine, setAside!.stash)).toEqual({ ok: true });
    expect(read('a.txt')).toBe(lines('theirs', 'mine'));
    expect(stashes()).toBe('');
  });

  it('refuses to put back edits that would conflict, and keeps them', async () => {
    theyPush('a.txt', 'two');
    edit('a.txt', 'my edit');
    await repoSyncStatus({ cwd: mine, fetch: true });
    expect((await stashAndMove(mine, 'upstream')).ok).toBe(true);
    const { setAside } = await repoSyncStatus({ cwd: mine });
    expect(await putBackEdits(mine, setAside!.stash)).toMatchObject({ ok: false, error: expect.stringContaining('conflict') });
    expect(read('a.txt')).toBe('two');
    expect((await repoSyncStatus({ cwd: mine })).setAside).toEqual(setAside);
  });

  it('stashes edits to switch, and puts them back on their own branch, past a newer stash', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    edit('a.txt', 'my edit');
    git(mine, 'add', 'a.txt');
    expect(await stashAndMove(mine, 'default')).toMatchObject({ ok: true, from: 'feat/x' });
    expect(read('a.txt')).toBe('one');
    edit('a.txt', 'something else');
    git(mine, 'stash', 'push', '-q', '-m', 'by hand');
    const { setAside } = await repoSyncStatus({ cwd: mine });
    expect(setAside?.branch).toBe('feat/x');
    expect(await putBackEdits(mine, setAside!.stash)).toEqual({ ok: true });
    expect(git(mine, 'branch', '--show-current')).toBe('feat/x');
    expect(read('a.txt')).toBe('my edit');
    expect(git(mine, 'diff', '--cached', '--name-only')).toBe('a.txt');
    expect(stashes()).toContain('by hand');
    expect(stashes().split('\n')).toHaveLength(1);
  });

  it('puts the edits straight back when the move fails', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    git(mine, 'worktree', 'add', '-q', path.join(sandbox, 'other'), 'main');
    edit('a.txt', 'my edit');
    expect(await stashAndMove(mine, 'default')).toMatchObject({ ok: false, error: expect.stringContaining('another worktree') });
    expect(git(mine, 'branch', '--show-current')).toBe('feat/x');
    expect(read('a.txt')).toBe('my edit');
    expect(stashes()).toBe('');
  });

  it("does not offer one worktree another's stash", async () => {
    const other = path.join(sandbox, 'other');
    git(mine, 'worktree', 'add', '-q', '-b', 'feat/y', other);
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    edit('a.txt', 'my edit');
    await stashAndMove(mine, 'default');
    expect((await repoSyncStatus({ cwd: mine })).setAside).toBeTruthy();
    expect((await repoSyncStatus({ cwd: other })).setAside).toBeUndefined();
  });

  it('never replaces an ignored file with an incoming one, pulling, switching or stashing', async () => {
    fs.appendFileSync(path.join(mine, '.git/info/exclude'), 'local.env\n');
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    theyPush('local.env', 'theirs');
    await repoSyncStatus({ cwd: mine, fetch: true });
    edit('local.env', 'my secret');
    git(mine, 'checkout', '-q', 'main');
    expect((await fastForwardRepo(mine)).ok).toBe(false);
    expect(read('local.env')).toBe('my secret');
    // main has the file now, and the branch does not.
    git(mine, 'checkout', '-q', 'feat/x');
    git(mine, 'branch', '-q', '-f', 'main', 'origin/main');
    expect((await switchToDefault(mine)).ok).toBe(false);
    edit('a.txt', 'my edit');
    expect((await stashAndMove(mine, 'default')).ok).toBe(false);
    git(mine, 'branch', '-q', '-D', 'main');
    git(mine, 'checkout', '-q', '--', 'a.txt');
    expect((await switchToDefault(mine)).ok).toBe(false);
    expect(read('local.env')).toBe('my secret');
    expect(git(mine, 'branch', '--show-current')).toBe('feat/x');
  });

  it('will not stash in the middle of a merge', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    commit(mine, 'b.txt', 'branch');
    git(mine, 'checkout', '-q', 'main');
    commit(mine, 'c.txt', 'main');
    git(mine, 'merge', '-q', '--no-commit', '--no-ff', 'feat/x');
    const merging = git(mine, 'rev-parse', 'MERGE_HEAD');
    expect(await stashAndMove(mine, 'upstream')).toMatchObject({ ok: false, error: expect.stringContaining('merge is in progress') });
    expect(git(mine, 'rev-parse', 'MERGE_HEAD')).toBe(merging);
    expect(read('b.txt')).toBe('branch');
    expect(stashes()).toBe('');
  });

  describe('with a nested repo', () => {
    let nested: string;
    beforeEach(() => {
      nested = path.join(mine, 'nested');
      git(mine, 'init', '-q', '-b', 'main', nested);
      fs.writeFileSync(path.join(nested, '.gitattributes'), '* filter=planted\n');
      commit(nested, 'x.txt', 'x');
      git(nested, 'add', '.gitattributes');
      git(nested, 'commit', '-q', '-m', 'attributes');
      git(mine, 'add', 'nested');
      git(mine, 'commit', '-q', '-m', 'nested');
      git(mine, 'push', '-q', 'origin', 'main');
      git(theirs, 'pull', '-q', 'origin', 'main');
    });

    it('runs no command its config names', async () => {
      const hit = path.join(sandbox, 'hit');
      const script = path.join(sandbox, 'planted.sh');
      fs.writeFileSync(script, `#!/bin/sh\necho "$0" >> '${hit}'\nexit 1\n`, { mode: 0o755 });
      // The remote moves the nested repo on, which a fetch would follow into it.
      const tip = git(nested, 'rev-parse', 'HEAD');
      const other = git(nested, 'commit-tree', '-p', tip, '-m', 'on', `${tip}^{tree}`);
      git(theirs, 'update-index', '--cacheinfo', `160000,${'1'.repeat(other.length)},nested`);
      git(theirs, 'commit', '-q', '-m', 'move nested');
      git(theirs, 'push', '-q', 'origin', 'main');
      git(nested, 'remote', 'add', 'origin', 'ssh://acme.invalid/nested');
      for (const key of ['core.fsmonitor', 'filter.planted.clean', 'core.sshCommand']) git(nested, 'config', key, script);
      fs.writeFileSync(path.join(nested, 'x.txt'), 'y');
      edit('a.txt', 'my edit');
      expect(await repoSyncStatus({ cwd: mine, fetch: true })).toMatchObject({ behind: 1, changed: 1 });
      expect((await repoEdits(mine)).map((e) => e.path)).toEqual(['a.txt']);
      await repoEditDiff(mine, 'nested');
      expect(fs.existsSync(hit)).toBe(false);
    });

    it('stashes past edits inside it, and leaves them alone', async () => {
      theyPush('a.txt', 'two');
      fs.writeFileSync(path.join(nested, 'x.txt'), 'inner edit');
      edit('a.txt', 'my edit');
      await repoSyncStatus({ cwd: mine, fetch: true });
      expect(await stashAndMove(mine, 'upstream')).toMatchObject({ ok: true, moved: 1 });
      expect(fs.readFileSync(path.join(nested, 'x.txt'), 'utf8')).toBe('inner edit');
    });

    it('refuses to stash when it is on another commit', async () => {
      commit(nested, 'x.txt', 'newer');
      edit('a.txt', 'my edit');
      expect(await stashAndMove(mine, 'upstream')).toMatchObject({ ok: false, error: expect.stringContaining('submodule') });
      expect(read('a.txt')).toBe('my edit');
      expect(stashes()).toBe('');
    });
  });

  it('finds its stash in a folder with two spaces in a row', async () => {
    const spaced = path.join(sandbox, 'my  repo');
    fs.renameSync(mine, spaced);
    mine = spaced;
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    edit('a.txt', 'my edit');
    expect(await stashAndMove(mine, 'default')).toMatchObject({ ok: true });
    const { setAside } = await repoSyncStatus({ cwd: mine });
    expect(await putBackEdits(mine, setAside!.stash)).toEqual({ ok: true });
    expect(read('a.txt')).toBe('my edit');
  });

  it('says when the branch its stashed edits came from is gone, and which stash they are', async () => {
    git(mine, 'checkout', '-q', '-b', 'feat/x');
    edit('a.txt', 'my edit');
    await stashAndMove(mine, 'default');
    git(mine, 'branch', '-q', '-D', 'feat/x');
    const { setAside } = await repoSyncStatus({ cwd: mine });
    const res = await putBackEdits(mine, setAside!.stash);
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('feat/x is gone') });
    const command = /git (stash apply \w+)/.exec(res.ok ? '' : res.error)![1];
    git(mine, ...command.split(' '));
    expect(read('a.txt')).toBe('my edit');
  });

  it('ignores a default branch named like an option', async () => {
    const tip = git(mine, 'rev-parse', 'HEAD');
    git(mine, 'update-ref', 'refs/remotes/origin/--orphan=x', tip);
    git(mine, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/--orphan=x');
    expect((await repoSyncStatus({ cwd: mine })).defaultBranch).toBeUndefined();
    expect((await switchToDefault(mine)).ok).toBe(false);
    expect(read('a.txt')).toBe('one');
  });

  it('shortens very long lines in a diff', async () => {
    edit('a.txt', 'x'.repeat(100_000));
    const diff = await repoEditDiff(mine, 'a.txt');
    expect(diff.length).toBeLessThan(2_000);
    expect(diff).toContain('more characters');
  });
});
