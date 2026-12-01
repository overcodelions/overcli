// What a landing tells the risk rules: the files the branch changes, and
// again when new commits go onto a pull request that is already open.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowRun } from '../../shared/flows/schema';
import { BranchLander, type LandDeps } from './landBranches';
import { riskOf } from './prGate';

// Real git into temp repos, which a slow CI runner can take past the 5s default.
vi.setConfig({ testTimeout: 20_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const BRANCH = 'agent/acme-12-totals-aaaaaa';
const RULES = { high: ['src/billing/**'], low: ['README.md', 'docs/**'] };
const gitSync = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
const realGit: LandDeps['git'] = async (args, cwd) => {
  try {
    return { ok: true, stdout: gitSync(args, cwd) };
  } catch (err) {
    const e = err as { stderr?: Buffer; stdout?: Buffer };
    return { ok: false, error: `${e.stderr ?? ''}${e.stdout ?? ''}` };
  }
};

/// A repo with `trunk` on origin holding a billing file, and a lander whose
/// pull request step records what it was told.
function setUp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-land-risk-'));
  dirs.push(root);
  gitSync(['init', '-q', '--bare', '-b', 'trunk', 'app.git'], root);
  gitSync(['clone', '-q', 'app.git', 'app'], root);
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(app, 'src', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(app, 'README.md'), '# app\n');
  fs.writeFileSync(path.join(app, 'src', 'billing', 'total.ts'), Array.from({ length: 30 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n');
  gitSync(['checkout', '-q', '-b', 'trunk'], app);
  gitSync(['add', '-A'], app);
  gitSync(['commit', '-qm', 'init'], app);
  gitSync(['push', '-q', 'origin', 'trunk'], app);
  const opened: Array<{ branch: string; files?: string[] }> = [];
  const reassessed: Array<{ repo: string; branch: string; files: string[] }> = [];
  const held: { why?: string; note?: string } = {};
  const lander = new BranchLander({
    // As the server's git does: what git warned comes back after what it printed.
    git: async (args, cwd) => {
      const res = await realGit(args, cwd);
      return res.ok && args[0] === 'diff' ? { ok: true, stdout: `${res.stdout}warning: in the working copy of 'README.md', LF will be replaced by CRLF\n` } : res;
    },
    repos: () => [{ name: 'app', url: 'git@bitbucket.org:acme/app.git', path: app, defaultBranch: 'trunk', addedBy: 'Bo', at: 0 }],
    attach: () => {},
    log: () => {},
    openPr: async (_repo, branch, _title, _body, ctx) => {
      opened.push({ branch, ...(ctx?.files ? { files: ctx.files } : {}) });
      if (held.why) return { held: held.why };
      if (held.note) return { url: 'https://bitbucket.org/acme/app/pull-requests/7', draft: true, note: held.note };
      return { url: 'https://bitbucket.org/acme/app/pull-requests/7', draft: true, ...(branch === BRANCH ? { existed: true as const } : {}) };
    },
    reassessPr: async (repo, branch, files) => void reassessed.push({ repo: repo.name, branch, files }),
  });
  const worktree = (from: string) => {
    const wt = path.join(root, 'wt');
    gitSync(['worktree', 'add', '-q', '-b', 'agent/z', wt, from], app);
    return wt;
  };
  const runAt = (wt: string, extra: Partial<FlowRun> = {}) =>
    ({ id: '333444555', flowId: 'org-pr-app', projectPath: wt, sourceProjectPath: app, worktreePath: wt, userPrompt: 'Tidy the totals', artifacts: {}, ...extra }) as unknown as FlowRun;
  return { root, app, lander, opened, reassessed, worktree, runAt, held };
}

describe('the files a landing reports for the risk tier', () => {
  it('lists a moved file where it was as well as where it went, so moving it out of a high-risk path stays high risk', async () => {
    const { lander, opened, worktree, runAt } = setUp();
    const wt = worktree('trunk');
    fs.mkdirSync(path.join(wt, 'src', 'misc'));
    gitSync(['mv', 'src/billing/total.ts', 'src/misc/total.ts'], wt);
    fs.appendFileSync(path.join(wt, 'src', 'misc', 'total.ts'), 'export const sneaky = true;\n');

    await lander.land(runAt(wt));

    expect(opened).toHaveLength(1);
    expect(opened[0].files?.sort()).toEqual(['src/billing/total.ts', 'src/misc/total.ts']);
    expect(riskOf(opened[0].files, RULES)).toEqual({ tier: 'high', files: ['src/billing/total.ts'] });
    // Listed only where it landed, it read as medium.
    expect(riskOf(['src/misc/total.ts'], RULES)?.tier).toBe('medium');
  });

  it('looks again when new commits go onto a pull request that is already open', async () => {
    const { app, lander, opened, reassessed, worktree, runAt } = setUp();
    // The pull request was opened for a README change: low risk.
    gitSync(['checkout', '-q', '-b', 'feature', 'trunk'], app);
    fs.appendFileSync(path.join(app, 'README.md'), 'More.\n');
    gitSync(['commit', '-qam', 'Say more'], app);
    gitSync(['push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`], app);
    gitSync(['checkout', '-q', 'trunk'], app);
    gitSync(['fetch', '-q', 'origin'], app);
    // A follow-up run adds a billing change to it.
    const wt = worktree(`origin/${BRANCH}`);
    fs.appendFileSync(path.join(wt, 'src', 'billing', 'total.ts'), 'export const later = true;\n');

    const landed = await lander.land(runAt(wt, { continues: BRANCH }));

    expect(landed).toMatchObject([{ repo: 'app', branch: BRANCH, updated: true }]);
    expect(reassessed).toEqual([{ repo: 'app', branch: BRANCH, files: ['README.md', 'src/billing/total.ts'] }]);
    expect(riskOf(reassessed[0].files, RULES)?.tier).toBe('high');
    // A new pull request is never looked at twice: its tier was just set.
    expect(opened.every((o) => o.branch === BRANCH)).toBe(true);
  });

  it('reads only file names, not what git warned after them', async () => {
    const { lander, opened, worktree, runAt } = setUp();
    const wt = worktree('trunk');
    fs.appendFileSync(path.join(wt, 'README.md'), 'More.\n');
    await lander.land(runAt(wt));
    expect(opened[0].files).toEqual(['README.md']);
    expect(riskOf(opened[0].files, RULES)?.tier).toBe('low');
  });

  it('carries a held-back pull request, and a note about one it opened, onto the landing', async () => {
    const first = setUp();
    first.held.why = 'this worker already has 3 open pull requests';
    const wt = first.worktree('trunk');
    fs.appendFileSync(path.join(wt, 'README.md'), 'More.\n');
    const [heldBack] = await first.lander.land(first.runAt(wt));
    expect(heldBack).toMatchObject({ repo: 'app', prHeld: 'this worker already has 3 open pull requests' });
    expect(heldBack.pr).toBeUndefined();

    const second = setUp();
    second.held.note = 'Its "risk: high" label wouldn\'t go on';
    const wt2 = second.worktree('trunk');
    fs.appendFileSync(path.join(wt2, 'README.md'), 'More.\n');
    const [noted] = await second.lander.land(second.runAt(wt2));
    expect(noted).toMatchObject({ pr: 'draft', prNote: 'Its "risk: high" label wouldn\'t go on' });
  });

  it('does not look again at a branch it just opened a pull request for', async () => {
    const { lander, opened, reassessed, worktree, runAt } = setUp();
    const wt = worktree('trunk');
    fs.appendFileSync(path.join(wt, 'README.md'), 'More.\n');
    await lander.land(runAt(wt));
    expect(opened).toHaveLength(1);
    expect(reassessed).toEqual([]);
  });
});
