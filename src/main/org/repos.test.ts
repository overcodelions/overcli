import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFlowYaml } from '../../shared/flows/yaml';
import { validateFlow } from '../../shared/flows/validation';
import { enabledToolsFor, resolveStepEffect } from '../flows/runtime';
import { setTrustedCommands } from '../flows/trustedCommands';
import { applyRepoGrants, bindAllowList } from './repoGrants';
import { BranchLander, PR_STEP_OUTPUT, branchFor, pullRequestText, ticketed, describe as describeLanded, landedBranches, testUserRefusal } from './landBranches';
import { TRIGGER_STARTS } from './askPreface';
import type { FlowRun } from '../../shared/flows/schema';
import { RepoService, serverGitNote, checkTestCommand, credentialHelper, newPullRequestLink, parseRepoUrl, pullRequestBase, prFlowId, prFlowYaml, prePushHook, workspaceFlowYaml, type ConnectedRepo, type OrgWorkspace } from './repos';

// These tests run real git — clones, branches and pushes into temp repos —
// and on a slow CI runner one can pass the 5s default, so they get longer.
vi.setConfig({ testTimeout: 20_000 });

const repo: ConnectedRepo = { name: 'app', url: 'https://github.com/acme/app.git', path: '/data/repos/app', defaultBranch: 'main', testCommand: 'npm test', addedBy: 'Bo', at: 0 };

const dirs: string[] = [];
afterEach(() => {
  setTrustedCommands([]);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function service(env: Record<string, string | undefined> = {}, stored: { testsAsServer?: boolean; repos?: ConnectedRepo[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-repos-'));
  dirs.push(root);
  let state: { repos: ConnectedRepo[]; workspaces?: OrgWorkspace[]; testsAsServer?: boolean } = { repos: [], ...stored };
  const calls: string[] = [];
  const projects: string[] = [];
  const workspaces: string[] = [];
  const logged: string[] = [];
  const svc = new RepoService({
    store: { load: () => structuredClone(state), save: (s) => (state = structuredClone(s)) },
    reposDir: path.join(root, 'repos'),
    git: async (args, cwd) => {
      calls.push(args.filter((a) => !a.startsWith('credential.')).join(' '));
      if (args.includes('clone')) fs.mkdirSync(path.join(args[args.length - 1], '.git', 'hooks'), { recursive: true });
      if (args[0] === 'symbolic-ref') return { ok: true, stdout: 'origin/trunk\n' };
      return cwd || args.includes('clone') ? { ok: true, stdout: '' } : { ok: false, error: 'no' };
    },
    registerProject: (p) => projects.push(p),
    registerWorkspace: (ws) => {
      workspaces.push('remove' in ws ? `-${ws.id}` : `${ws.id}:${ws.repos.map((r) => r.name).join('+')}${ws.instructions ? ' (with instructions)' : ''}`);
      return { ok: true, rootPath: 'remove' in ws ? '' : path.join(root, 'workspaces', ws.id) };
    },
    env: (name) => env[name],
    log: (m) => logged.push(m),
    now: () => 1,
  });
  return { svc, root, calls, projects, workspaces, env, logged, state: () => state };
}

describe('connecting a repo', () => {
  it('clones it, registers it, and refuses pushes to its default branch', async () => {
    const h = service({ GH_TOKEN: 'ghs_test' });
    const res = await h.svc.connect({ url: 'https://github.com/acme/app', testCommand: 'npm test' }, 'Bo');
    expect(res).toMatchObject({ ok: true, repo: { name: 'app', host: 'github', defaultBranch: 'trunk', testCommand: 'npm test', url: 'https://github.com/acme/app.git' } });
    const dir = path.join(h.root, 'repos', 'app');
    expect(h.calls[0]).toBe(`-c clone https://github.com/acme/app.git ${dir}`);
    expect(h.projects).toEqual([dir]);
    expect(fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), 'utf8')).toContain('refs/heads/trunk');
    expect((await h.svc.connect({ url: 'https://github.com/acme/app' }, 'Bo')).ok).toBe(false);
  });

  it('needs the host\'s token over https, none over ssh, and a plain test command', async () => {
    expect(await service().svc.connect({ url: 'https://github.com/acme/app' }, 'Bo')).toMatchObject({ ok: false, error: expect.stringContaining('GH_TOKEN') });
    expect(await service().svc.connect({ url: 'https://bitbucket.org/acme/app' }, 'Bo')).toMatchObject({ ok: false, error: expect.stringContaining('BITBUCKET_TOKEN') });
    const bb = service({ BITBUCKET_TOKEN: 'bb_test' });
    expect(await bb.svc.connect({ url: 'https://bitbucket.org/acme/app' }, 'Bo')).toMatchObject({ ok: true, repo: { host: 'bitbucket' } });
    expect(bb.svc.canPush({ url: 'https://bitbucket.org/acme/app.git' })).toBe(true);
    const ssh = service();
    expect(await ssh.svc.connect({ url: 'git@bitbucket.org:acme/site.git' }, 'Bo')).toMatchObject({ ok: true, repo: { name: 'site', host: 'bitbucket' } });
    expect(ssh.calls[0]).toMatch(/^clone git@bitbucket\.org:acme\/site\.git /);
    expect(credentialHelper('bitbucket')).toBe('!f() { test "$1" = get && echo "username=${BITBUCKET_USER:-x-token-auth}" && echo "password=$BITBUCKET_TOKEN"; }; f');
    expect(checkTestCommand('npm test && curl evil.example').ok).toBe(false);
    expect(checkTestCommand('npm run test:unit')).toEqual({ ok: true, command: 'npm run test:unit' });
    expect(parseRepoUrl('https://x-access-token:abc@github.com/acme/app').ok).toBe(false);
    expect(parseRepoUrl('git@github.com:acme/app.git')).toMatchObject({ ok: true, name: 'app', host: 'github', ssh: true, web: 'https://github.com/acme/app' });
    expect(prePushHook('main')).toContain('exit 1');
  });
});

describe('the pull request flow', () => {
  const flow = parseFlowYaml({ yaml: prFlowYaml(repo), id: prFlowId(repo), source: 'user', filePath: '' })!;

  it('plans, changes, then writes the pull request in a step that waits for a yes and runs nothing', () => {
    expect(flow).not.toBeNull();
    expect(validateFlow(flow).errors).toEqual([]);
    expect(flow.steps.map((s) => s.id)).toEqual(['plan', 'build', 'pull-request']);
    const pr = flow.steps.find((s) => s.id === 'pull-request')!;
    expect(resolveStepEffect(pr)).toBe('external');
    expect(pr.tools).toEqual(['Read', 'Grep', 'Glob']);
    expect(pr.output).toBe('pull-request.md');
    expect(resolveStepEffect(flow.steps.find((s) => s.id === 'build')!)).toBe('local');
  });
});

describe('the pre-push hook', () => {
  it('refuses the default branch and lets a branch through', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-hook-'));
    dirs.push(root);
    const git = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
    git(['init', '-q', '--bare', '-b', 'main', 'remote.git'], root);
    git(['clone', '-q', 'remote.git', 'work'], root);
    const work = path.join(root, 'work');
    fs.writeFileSync(path.join(work, 'test.js'), "process.exit(require('fs').readFileSync('README.md','utf8').includes('PASSING') ? 0 : 1)\n");
    fs.writeFileSync(path.join(work, 'README.md'), 'broken\n');
    git(['checkout', '-q', '-b', 'main'], work);
    git(['add', '-A'], work);
    git(['commit', '-qm', 'init'], work);
    git(['push', '-q', 'origin', 'main'], work);
    fs.writeFileSync(path.join(work, '.git', 'hooks', 'pre-push'), prePushHook('main'), { mode: 0o755 });
    fs.writeFileSync(path.join(work, 'notes.txt'), 'x\n');
    git(['add', '-A'], work);
    git(['commit', '-qm', 'straight to main'], work);
    expect(() => git(['push', '-q', 'origin', 'main'], work)).toThrow(/pushes to main are refused/);
    git(['reset', '-q', '--hard', 'HEAD~1'], work);
    git(['switch', '-q', '-c', 'overcli/fix'], work);
    git(['push', '-q', '-u', 'origin', 'overcli/fix'], work);
    expect(git(['branch', '--list', 'overcli/fix'], path.join(root, 'remote.git'))).toContain('overcli/fix');
  });
});

describe('narrowed grants', () => {
  it('gives a step only the commands the server allows', () => {
    const run = { unattended: true, unattendedAllowedTools: ['Read', 'Bash(git status:*)', 'Bash(npm test:*)'] };
    expect(enabledToolsFor(run, { tools: ['Read', 'Bash'] })).toEqual(['Read', 'Bash(git status:*)', 'Bash(npm test:*)']);
    expect(enabledToolsFor(run, { tools: ['Bash(npm test:*)', 'Bash(git push:*)'] })).toEqual(['Bash(npm test:*)']);
    // A connector tool the step names that only reads stays; one that writes doesn't.
    expect(enabledToolsFor(run, { tools: ['mcp__tracker__search_issues', 'mcp__tracker__create_issue'] })).toEqual(['mcp__tracker__search_issues']);
    expect(enabledToolsFor({ unattended: false }, { tools: ['Bash'] })).toEqual(['Bash']);
  });

  it('keeps the serve allow-list in step with the connected repos', () => {
    const list = ['Read', 'Edit'];
    bindAllowList(list);
    applyRepoGrants({ trustedCommands: () => ['Bash(npm test:*)'], codeTools: () => ['Bash(git push:*)', 'Bash(npm test:*)'] });
    expect(list).toEqual(['Read', 'Edit', 'Bash(git push:*)', 'Bash(npm test:*)']);
    applyRepoGrants({ trustedCommands: () => [], codeTools: () => [] });
    expect(list).toEqual(['Read', 'Edit']);
  });
});

describe('workspaces', () => {
  async function three() {
    const h = service({ GH_TOKEN: 'ghs_test' });
    for (const [url, testCommand] of [['https://github.com/acme/app', 'npm test'], ['https://github.com/acme/api', 'go test ./...'], ['https://github.com/acme/infra', '']]) {
      await h.svc.connect({ url, testCommand }, 'Bo');
    }
    return h;
  }

  it('groups connected repos, rebuilds on change, and outlives a disconnected member', async () => {
    const h = await three();
    expect(h.svc.createWorkspace({ name: 'Storefront', repos: ['app'] }, 'Bo')).toMatchObject({ ok: false, error: expect.stringContaining('at least two') });
    expect(h.svc.createWorkspace({ name: 'Storefront', repos: ['app', 'nope'] }, 'Bo')).toMatchObject({ ok: false, error: expect.stringContaining("nope isn't a connected repo") });
    const made = h.svc.createWorkspace({ name: 'Storefront', repos: ['app', 'api', 'infra'], instructions: 'The API owns prices.' }, 'Bo');
    expect(made).toMatchObject({ ok: true, workspace: { id: 'ws-storefront', repos: ['app', 'api', 'infra'], instructions: 'The API owns prices.' } });
    expect(h.workspaces).toEqual(['ws-storefront:app+api+infra (with instructions)']);
    expect(h.svc.createWorkspace({ name: 'storefront', repos: ['app', 'api'] }, 'Bo').ok).toBe(false);
    expect(h.svc.codeTools()).toEqual(['Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git log:*)', ...['app', 'api', 'infra'].flatMap((n) => [`Bash(git -C ${n} status:*)`, `Bash(git -C ${n} diff:*)`, `Bash(git -C ${n} log:*)`])]);
    expect(h.svc.trustedCommands()).toEqual([]);
    h.svc.disconnect('infra');
    expect(h.svc.workspace('Storefront')?.repos).toEqual(['app', 'api']);
    h.svc.disconnect('api');
    expect(h.svc.workspaces()).toEqual([]);
    expect(h.workspaces.at(-1)).toBe('-ws-storefront');
    expect(h.svc.list().map((r) => r.name)).toEqual(['app']);
  });

  it('gives a flow that plans across them and pushes one branch per repo, tested by each repo\'s hook', async () => {
    const h = await three();
    const made = h.svc.createWorkspace({ name: 'Storefront', repos: ['app', 'api', 'infra'] }, 'Bo');
    if (!made.ok) throw new Error(made.error);
    const yaml = workspaceFlowYaml(made.workspace, h.svc.list());
    const flow = parseFlowYaml({ yaml, id: 'org-pr-ws-storefront', source: 'user', filePath: '' })!;
    expect(validateFlow(flow).errors).toEqual([]);
    expect(flow.steps.map((x) => x.id)).toEqual(['plan', 'build', 'pull-request']);
    const pr = flow.steps.find((x) => x.id === 'pull-request')!;
    expect(resolveStepEffect(pr)).toBe('external');
    expect(pr.systemPromptOverride).toContain('which repos it touches');
    expect(flow.steps.find((x) => x.id === 'plan')!.systemPromptOverride).toContain('- api/: https://github.com/acme/api.git, pull requests against trunk, tests: go test ./...');
  });

  it('lets planning and building read each repo\'s git by name, and nothing that writes', async () => {
    const h = await three();
    const made = h.svc.createWorkspace({ name: 'Storefront', repos: ['app', 'api'] }, 'Bo');
    if (!made.ok) throw new Error(made.error);
    const flow = parseFlowYaml({ yaml: workspaceFlowYaml(made.workspace, h.svc.list()), id: 'org-pr-ws-storefront', source: 'user', filePath: '' })!;
    const tools = (id: string) => flow.steps.find((x) => x.id === id)!.tools ?? [];
    for (const id of ['plan', 'build']) expect(tools(id)).toEqual(expect.arrayContaining(['Bash(git -C app log:*)', 'Bash(git -C api status:*)', 'Bash(git -C api diff:*)']));
    expect(tools('pull-request').some((t) => t.startsWith('Bash'))).toBe(false);
    expect([...tools('plan'), ...tools('build')].filter((t) => t.startsWith('Bash')).every((t) => /^Bash\(git -C (app|api) (status|diff|log):\*\)$/.test(t))).toBe(true);
    expect(flow.steps.find((x) => x.id === 'plan')!.systemPromptOverride).toContain('git -C app log');
  });
});

describe('bringing clones up to date before a run forks', () => {
  it('fetches every branch of connected repos only, and moves the default branch to origin\'s', async () => {
    const h = service({ GH_TOKEN: 'ghs_test' });
    await h.svc.connect({ url: 'https://github.com/acme/app' }, 'Bo');
    const app = h.svc.list()[0];
    h.calls.length = 0;
    expect(await h.svc.freshen([app.path, '/somewhere/else'])).toEqual([]);
    // Not checked out here (the fake HEAD is elsewhere): only the branch moves.
    expect(h.calls).toEqual(['fetch --prune origin', 'rev-parse --abbrev-ref HEAD', 'fetch origin trunk:trunk']);
  });

  it('puts a clone left on another branch back on its default, unless that would lose work', async () => {
    let dirty = '';
    const calls: string[] = [];
    const svc = new RepoService({
      store: { load: () => ({ repos: [{ name: 'app', url: 'https://github.com/acme/app.git', path: '/r/app', defaultBranch: 'trunk', addedBy: 'Bo', at: 0 }] }), save: () => {} },
      reposDir: '/r',
      git: async (args) => {
        calls.push(args.join(' '));
        return { ok: true, stdout: args[1] === '--abbrev-ref' ? 'feature/acme-7-left-here\n' : args[0] === 'status' ? dirty : '' };
      },
      registerProject: () => {},
      registerWorkspace: () => ({ ok: true, rootPath: '' }),
      env: () => undefined,
      log: () => {},
      now: () => 1,
    });
    expect(await svc.freshen(['/r/app'])).toEqual([]);
    expect(calls.slice(2)).toEqual(['fetch origin trunk:trunk', 'status --porcelain', 'checkout --quiet trunk']);
    calls.length = 0;
    dirty = ' M src/a.ts\n';
    expect(await svc.freshen(['/r/app'])).toEqual(['app: left on feature/acme-7-left-here with uncommitted changes, so runs fork from there.']);
    expect(calls).not.toContain('checkout --quiet trunk');
  });
});

describe('the server pushing a finished run', () => {
  it('refuses to run repo tests as the server unless an operator chose that', () => {
    expect(testUserRefusal({})).toContain('OVERCLI_TEST_UID');
    expect(testUserRefusal({ OVERCLI_TEST_UID: '1001' })).toBeUndefined();
    expect(testUserRefusal({ OVERCLI_TEST_AS_SERVER: '1' })).toBeUndefined();
    expect(testUserRefusal({ OVERCLI_TEST_AS_SERVER: '0' })).toContain('OVERCLI_TEST_UID');
  });
  it('refuses a test user it could not switch to, or root', () => {
    expect(testUserRefusal({ OVERCLI_TEST_UID: 'runner' })).toContain('not a number');
    expect(testUserRefusal({ OVERCLI_TEST_UID: '0' })).toContain('root');
    expect(testUserRefusal({ OVERCLI_TEST_UID: '1001', OVERCLI_TEST_GID: 'staff' })).toContain('OVERCLI_TEST_GID');
    expect(testUserRefusal({ OVERCLI_TEST_UID: ' 1001 ', OVERCLI_TEST_GID: '1001' })).toBeUndefined();
  });
  it('says tests are turned off, not that they failed, when the server would not run them', async () => {
    const pushed: string[][] = [];
    const attached: string[] = [];
    const lander = new BranchLander({
      git: async (args) => {
        if (args[0] === 'push') pushed.push(args);
        return { ok: true, stdout: args[0] === 'status' ? ' M a\n' : args[0] === 'rev-list' ? '1\n' : '' };
      },
      repos: () => [{ name: 'app', url: 'https://github.com/acme/app.git', path: '/x', defaultBranch: 'main', testCommand: 'npm test', addedBy: 'Bo', at: 0 }],
      test: async () => ({ ok: false, error: testUserRefusal({})!, refused: true }),
      attach: (_id, _name, body) => attached.push(body),
      log: () => {},
    });
    const run = { id: 'abcdef123', flowId: 'org-pr-app', projectPath: '/x', userPrompt: 'x', artifacts: {}, workspaceWorktrees: [{ name: 'app', projectPath: '/x', worktreePath: '/x-wt', branchName: 'agent/x' }] };
    const [landed] = await lander.land(run as never);
    expect(pushed).toEqual([]);
    expect(landed.skipped).toMatch(/^repo tests are turned off on this server, so nothing was pushed\. The server would run them as its own user/);
    expect(landed.skipped).not.toContain('failed');
    expect(attached[0]).toContain('app: not pushed — repo tests are turned off on this server');
  });
  it('still lands the other repos, with their links, when one of them throws', async () => {
    const attached: string[] = [];
    const lander = new BranchLander({
      git: async (args, cwd) => {
        if (cwd === '/a-wt' && args[0] === 'status') throw new Error('disk gone');
        return { ok: true, stdout: args[0] === 'status' ? ' M a\n' : args[0] === 'rev-list' ? '1\n' : '' };
      },
      repos: () => [
        { name: 'a', url: 'https://github.com/acme/a.git', path: '/a', defaultBranch: 'main', addedBy: 'Bo', at: 0 },
        { name: 'b', url: 'https://github.com/acme/b.git', path: '/b', defaultBranch: 'main', addedBy: 'Bo', at: 0 },
      ],
      attach: (_id, _name, body) => attached.push(body),
      log: () => {},
    });
    const run = { id: 'abcdef123', flowId: 'org-pr-ws', projectPath: '/ws', userPrompt: 'x', artifacts: {}, workspaceWorktrees: [
      { name: 'a', projectPath: '/a', worktreePath: '/a-wt', branchName: 'agent/a' },
      { name: 'b', projectPath: '/b', worktreePath: '/b-wt', branchName: 'agent/b' },
    ] };
    const landed = await lander.land(run as never);
    expect(landed[0]).toEqual({ repo: 'a', error: 'disk gone' });
    expect(landed[1].url).toContain('github.com/acme/b/compare/main...');
    expect(attached).toHaveLength(1);
  });
  it("pushes a worker's own flow that ran in a connected repo, under the branch prefix, unless it pushed itself", async () => {
    const pushed: string[][] = [];
    let remote = '';
    const lander = new BranchLander({
      git: async (args) => {
        if (args[0] === 'push') pushed.push(args);
        return { ok: true, stdout: args[0] === 'status' ? '' : args[0] === 'rev-list' ? '2\n' : args[0] === 'for-each-ref' ? remote : '' };
      },
      repos: () => [{ name: 'app', url: 'https://github.com/acme/app.git', path: '/x', defaultBranch: 'main', addedBy: 'Bo', at: 0 }],
      attach: () => {},
      log: () => {},
      branchPrefix: () => 'bots/',
    });
    const run = { id: 'abcdef123', flowId: 'solve-ticket', workerId: 'w1', projectPath: '/ws', userPrompt: 'Fix ACME-412', artifacts: {}, state: { kind: 'done', success: true },
      workspaceWorktrees: [{ name: 'app', projectPath: '/x', worktreePath: '/x-wt', branchName: 'agent/x' }] };
    lander.onRun(run as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(pushed[0]?.at(-1)).toMatch(/^HEAD:refs\/heads\/bots\/ACME-412-fix-abcdef$/);
    remote = 'origin/main\norigin/agent/ACME-412\n';
    const [again] = await lander.land(run as never);
    expect(again).toMatchObject({ repo: 'app', branch: 'agent/ACME-412' });
    expect(pushed).toHaveLength(1);
    // Launched from a proposal: the branch keeps its words, the pull request its writer's.
    remote = '';
    const proposed = await lander.land({ ...run, id: 'fedcba987', orchestrationItemTitle: 'ACME-412: Fix the export subquery',
      artifacts: { [PR_STEP_OUTPUT]: { name: PR_STEP_OUTPUT, kind: 'markdown', body: 'Use EXISTS in exportSpec', producedByStepId: 'pull-request', producedAt: 0 } } } as never);
    expect(proposed[0].branch).toBe('bots/ACME-412-fix-the-export-subquery-fedcba');
    expect(pushed).toHaveLength(2);
    // A team member's piece lands with its task, not on its own.
    lander.onRun({ ...run, id: 'team1', team: { teamId: 't', teamName: 'T' } } as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(pushed).toHaveLength(2);
    // A run nobody's worker made, outside the connected repos, is left alone.
    lander.onRun({ ...run, id: 'zzz', workerId: undefined, flowId: 'solve-ticket' } as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(pushed).toHaveLength(2);
  });

  it('names the branch and the pull request after the ticket, whatever the writer called it', () => {
    expect(branchFor('feature/', 'Replace LEFT JOIN in the member spec', 'ACME-5568', 'abcdef123')).toBe('feature/ACME-5568-replace-left-join-in-the-member-spec-abcdef');
    expect(branchFor('feature/', 'ACME-5568: Replace LEFT JOIN', 'ACME-5568', 'abcdef123')).toBe('feature/ACME-5568-replace-left-join-abcdef');
    expect(branchFor('feature/', 'Tidy the docs', null, 'abcdef123')).toBe('feature/tidy-the-docs-abcdef');
    // Cut where a dash falls: never "--" before the run id.
    expect(branchFor('feature/', 'ACME-77: allow large non-CSV uploads on /private and show upload errors', 'ACME-77', '7b222e58')).toBe('feature/ACME-77-allow-large-non-csv-uploads-on-private-7b222e');
    expect(ticketed({ title: 'Replace LEFT JOIN', body: 'b' }, 'ACME-5568')).toEqual({ title: 'ACME-5568: Replace LEFT JOIN', body: 'b' });
    expect(ticketed({ title: 'ACME-5568: Replace LEFT JOIN', body: '' }, 'ACME-5568').title).toBe('ACME-5568: Replace LEFT JOIN');
  });

  it('titles an unwritten pull request by what the run was launched as, never the preface in front of its ask', () => {
    const asked = { artifacts: {}, userPrompt: `${TRIGGER_STARTS}\nTriage the ticket, solve it end to end` };
    expect(pullRequestText(asked).title).toBe('Triage the ticket, solve it end to end');
    expect(pullRequestText({ ...asked, orchestrationItemTitle: 'ACME-412: Fix the upload timeout' }).title).toBe('ACME-412: Fix the upload timeout');
  });

  it("doesn't push a repo whose checkout started on another branch and that the run never touched", async () => {
    const pushed: string[][] = [];
    const lander = new BranchLander({
      git: async (args) => {
        if (args[0] === 'push') pushed.push(args);
        // No merge under way, as git says when there's no MERGE_HEAD.
        if (args.includes('MERGE_HEAD')) return { ok: false, error: '' };
        // Clean, but ahead of main: it started on an earlier run's branch, which origin has.
        return { ok: true, stdout: args[0] === 'rev-parse' ? 'started-here\n' : args[0] === 'rev-list' ? '1\n' : args[0] === 'for-each-ref' ? 'origin/feature/someone-elses\n' : '' };
      },
      repos: () => [{ name: 'app', url: 'https://github.com/acme/app.git', path: '/x', defaultBranch: 'main', addedBy: 'Bo', at: 0 }],
      attach: () => {},
      log: () => {},
    });
    const run = { id: 'abcdef123', flowId: 'solve-ticket', projectPath: '/ws', userPrompt: 'ACME-1: x', artifacts: {},
      workspaceWorktrees: [{ name: 'app', projectPath: '/x', worktreePath: '/x-wt', branchName: 'agent/x' }] };
    expect(await lander.land({ ...run, baselineCommitsByMember: { app: { path: '/x-wt', commit: 'started-here' } } } as never)).toEqual([{ repo: 'app', skipped: 'no changes' }]);
    // Without a recorded start, as before: what origin already has is its branch.
    expect((await lander.land(run as never))[0]).toMatchObject({ branch: 'feature/someone-elses' });
    expect(pushed).toEqual([]);
  });

  it('commits and pushes without running hooks', async () => {
    const calls: string[][] = [];
    const lander = new BranchLander({
      git: async (args) => {
        calls.push(args);
        return { ok: true, stdout: args[0] === 'status' ? ' M a\n' : args[0] === 'rev-list' ? '1\n' : '' };
      },
      repos: () => [{ name: 'app', url: 'https://github.com/acme/app.git', path: '/x', defaultBranch: 'main', addedBy: 'Bo', at: 0 }],
      attach: () => {},
      log: () => {},
    });
    await lander.land({
      id: 'abcdef123',
      flowId: 'org-pr-app',
      projectPath: '/x',
      userPrompt: 'x',
      artifacts: {},
      workspaceWorktrees: [{ name: 'app', projectPath: '/x', worktreePath: '/x-wt', branchName: 'agent/x' }],
    } as never);
    expect(calls.find((c) => c[0] === 'commit')).toContain('--no-verify');
    expect(calls.find((c) => c[0] === 'push')).toContain('--no-verify');
  });

  it('commits each changed worktree, pushes it past the tests, and attaches the links', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-land-'));
    dirs.push(root);
    const run = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
    const clones: Record<string, string> = {};
    for (const name of ['app', 'api']) {
      run(['init', '-q', '--bare', '-b', 'main', `${name}.git`], root);
      run(['clone', '-q', `${name}.git`, name], root);
      const dir = path.join(root, name);
      fs.writeFileSync(path.join(dir, 'test.js'), "process.exit(require('fs').readFileSync('README.md','utf8').includes('BROKEN') ? 1 : 0)\n");
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
      run(['checkout', '-q', '-b', 'main'], dir);
      run(['add', '-A'], dir);
      run(['commit', '-qm', 'init'], dir);
      run(['push', '-q', 'origin', 'main'], dir);
      fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), prePushHook('main'), { mode: 0o755 });
      run(['worktree', 'add', '-q', '-b', 'agent/x', path.join(root, `${name}-wt`), 'main'], dir);
      clones[name] = dir;
    }
    fs.appendFileSync(path.join(root, 'app-wt', 'README.md'), 'Version: 1.0\n');
    fs.appendFileSync(path.join(root, 'api-wt', 'README.md'), 'BROKEN\n');
    const attached: string[] = [];
    const lander = new BranchLander({
      git: async (args, cwd) => {
        try {
          return { ok: true, stdout: execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString() };
        } catch (err) {
          const e = err as { stderr?: Buffer; stdout?: Buffer };
          return { ok: false, error: `${e.stderr ?? ''}${e.stdout ?? ''}` };
        }
      },
      repos: () => [
        { name: 'app', url: 'https://github.com/acme/app.git', path: clones.app, defaultBranch: 'main', testCommand: 'node test.js', addedBy: 'Bo', at: 0 },
        { name: 'api', url: 'https://github.com/acme/api.git', path: clones.api, defaultBranch: 'main', testCommand: 'node test.js', addedBy: 'Bo', at: 0 },
      ],
      test: async (command, cwd) => {
        try {
          execFileSync('/bin/sh', ['-c', command], { cwd, stdio: 'pipe' });
          return { ok: true };
        } catch (err) {
          const e = err as { stderr?: Buffer; stdout?: Buffer };
          return { ok: false, error: String(e.stderr ?? '') + String(e.stdout ?? '') };
        }
      },
      attach: (_id, name, body) => attached.push(`${name}\n${body}`),
      log: () => {},
    });
    const landed = await lander.land({
      id: 'abcdef123',
      flowId: 'org-pr-ws-shop',
      projectPath: path.join(root, 'ws'),
      userPrompt: 'Add version',
      artifacts: { [PR_STEP_OUTPUT]: { name: PR_STEP_OUTPUT, kind: 'markdown', body: 'Add the version line\n\nAdds Version: 1.0 to both READMEs.', producedByStepId: 'pull-request', producedAt: 0 } },
      workspaceWorktrees: [
        { name: 'app', projectPath: clones.app, worktreePath: path.join(root, 'app-wt'), branchName: 'agent/x' },
        { name: 'api', projectPath: clones.api, worktreePath: path.join(root, 'api-wt'), branchName: 'agent/x' },
      ],
    } as unknown as FlowRun);
    expect(landed[0]).toEqual({ repo: 'app', branch: 'overcli/add-the-version-line-abcdef', url: 'https://github.com/acme/app/compare/main...overcli/add-the-version-line-abcdef?expand=1' });
    expect(landed[1].skipped).toContain('its tests failed, so nothing was pushed');
    expect(run(['log', '-1', '--format=%s', 'overcli/add-the-version-line-abcdef'], path.join(root, 'app.git')).trim()).toBe('Add the version line');
    expect(run(['branch', '--list'], path.join(root, 'api.git'))).not.toContain('overcli/');
    expect(attached[0]).toContain('Open a pull request for app: https://github.com/acme/app/compare/main...overcli/add-the-version-line-abcdef?expand=1');
    expect(attached[0]).toContain('api: not pushed — its tests failed');
  });
});

describe('the server pushing a single-repo run', () => {
  it('pushes the run\'s one worktree and links its pull request', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-land1-'));
    dirs.push(root);
    const run = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
    run(['init', '-q', '--bare', '-b', 'trunk', 'app.git'], root);
    run(['clone', '-q', 'app.git', 'app'], root);
    const app = path.join(root, 'app');
    fs.writeFileSync(path.join(app, 'README.md'), '# app\n');
    run(['checkout', '-q', '-b', 'trunk'], app);
    run(['add', '-A'], app);
    run(['commit', '-qm', 'init'], app);
    run(['push', '-q', 'origin', 'trunk'], app);
    run(['worktree', 'add', '-q', '-b', 'agent/y', path.join(root, 'wt'), 'trunk'], app);
    fs.appendFileSync(path.join(root, 'wt', 'README.md'), 'More.\n');
    const lander = new BranchLander({
      git: async (args, cwd) => {
        try {
          return { ok: true, stdout: execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString() };
        } catch (err) {
          return { ok: false, error: String((err as { stderr?: Buffer }).stderr ?? err) };
        }
      },
      repos: () => [{ name: 'app', url: 'git@bitbucket.org:acme/app.git', path: app, defaultBranch: 'trunk', addedBy: 'Bo', at: 0 }],
      test: async (command, cwd) => {
        try {
          execFileSync('/bin/sh', ['-c', command], { cwd, stdio: 'pipe' });
          return { ok: true };
        } catch (err) {
          const e = err as { stderr?: Buffer; stdout?: Buffer };
          return { ok: false, error: String(e.stderr ?? '') + String(e.stdout ?? '') };
        }
      },
      attach: () => {},
      log: () => {},
    });
    const landed = await lander.land({
      // As the runtime records it: projectPath is the worktree, the repo is sourceProjectPath.
      id: '999888777', flowId: 'org-pr-app', projectPath: path.join(root, 'wt'), sourceProjectPath: app, worktreePath: path.join(root, 'wt'), userPrompt: 'Say more in the README',
      artifacts: {},
    } as unknown as FlowRun);
    expect(landed).toEqual([{ repo: 'app', branch: 'overcli/say-more-in-the-readme-999888', url: 'https://bitbucket.org/acme/app/pull-requests/new?source=overcli/say-more-in-the-readme-999888&dest=trunk' }]);
    expect(run(['log', '-1', '--format=%s', 'overcli/say-more-in-the-readme-999888'], path.join(root, 'app.git')).trim()).toBe('Say more in the README');
  });
});

describe('the server pushing a run whose worktree is named for its ticket', () => {
  it('finds the connected repo from sourceProjectPath, so it tests, opens the pull request and names the repo', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-land3-'));
    dirs.push(root);
    const run = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
    run(['init', '-q', '--bare', '-b', 'trunk', 'app.git'], root);
    run(['clone', '-q', 'app.git', 'app'], root);
    const app = path.join(root, 'app');
    fs.writeFileSync(path.join(app, 'README.md'), '# app\n');
    run(['checkout', '-q', '-b', 'trunk'], app);
    run(['add', '-A'], app);
    run(['commit', '-qm', 'init'], app);
    run(['push', '-q', 'origin', 'trunk'], app);
    const wt = path.join(root, 'worktrees', 'app', 'ACME-7884');
    run(['worktree', 'add', '-q', '-b', 'agent/acme', wt, 'trunk'], app);
    fs.appendFileSync(path.join(wt, 'README.md'), 'More.\n');
    const opened: Array<{ repo: string; branch: string; title: string }> = [];
    const tested: string[] = [];
    const logs: string[] = [];
    const lander = new BranchLander({
      git: async (args, cwd) => {
        try {
          return { ok: true, stdout: execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString() };
        } catch (err) {
          return { ok: false, error: String((err as { stderr?: Buffer }).stderr ?? err) };
        }
      },
      repos: () => [{ name: 'app', url: 'git@bitbucket.org:acme/app.git', path: app, defaultBranch: 'trunk', testCommand: 'true', addedBy: 'Bo', at: 0 }],
      test: async (command) => {
        tested.push(command);
        return { ok: true };
      },
      openPr: async (repo, branch, title) => {
        opened.push({ repo: repo.name, branch, title });
        return { url: 'https://bitbucket.org/acme/app/pull-requests/7', draft: true };
      },
      attach: () => {},
      log: (m) => logs.push(m),
    });
    const landed = await lander.land({
      id: '777666555', flowId: 'org-pr-app', projectPath: wt, sourceProjectPath: app, worktreePath: wt, userPrompt: 'Add a README line',
      artifacts: {},
    } as unknown as FlowRun);
    expect(tested).toEqual(['true']);
    expect(opened).toEqual([{ repo: 'app', branch: 'overcli/add-a-readme-line-777666', title: 'Add a README line' }]);
    expect(landed).toEqual([{ repo: 'app', branch: 'overcli/add-a-readme-line-777666', url: 'https://bitbucket.org/acme/app/pull-requests/7', pr: 'draft' }]);
    expect(describeLanded(landed)).toBe('- Opened a draft pull request for app: https://bitbucket.org/acme/app/pull-requests/7 (branch overcli/add-a-readme-line-777666)');
    expect(logs).toEqual([]);
  });

  it('says so when the run is not in a connected repo, instead of staying quiet', async () => {
    const logs: string[] = [];
    const lander = new BranchLander({
      git: async () => ({ ok: false, error: 'no git here' }),
      repos: () => [],
      attach: () => {},
      log: (m) => logs.push(m),
    });
    await lander.land({ id: 'r1', flowId: 'org-pr-app', projectPath: '/wt/x', sourceProjectPath: '/repos/gone', worktreePath: '/wt/x', userPrompt: 'x', artifacts: {} } as unknown as FlowRun);
    expect(logs[0]).toContain("/repos/gone isn't a connected repo");
  });
});

describe('the server pushing a follow-up', () => {
  function setUp() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-land2-'));
    dirs.push(root);
    const run = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
    run(['init', '-q', '--bare', '-b', 'trunk', 'app.git'], root);
    run(['clone', '-q', 'app.git', 'app'], root);
    const app = path.join(root, 'app');
    fs.writeFileSync(path.join(app, 'README.md'), '# app\n');
    run(['checkout', '-q', '-b', 'trunk'], app);
    run(['add', '-A'], app);
    run(['commit', '-qm', 'init'], app);
    run(['push', '-q', 'origin', 'trunk'], app);
    // The first run's change, pushed by the server, its pull request open.
    run(['checkout', '-q', '-b', 'first'], app);
    fs.appendFileSync(path.join(app, 'README.md'), 'First.\n');
    run(['commit', '-qam', 'First change'], app);
    run(['push', '-q', 'origin', 'HEAD:refs/heads/overcli/first-change-111111'], app);
    run(['checkout', '-q', 'trunk'], app);
    // The follow-up's checkout, started from that branch.
    run(['worktree', 'add', '-q', '-b', 'agent/z', path.join(root, 'wt'), 'origin/overcli/first-change-111111'], app);
    fs.appendFileSync(path.join(root, 'wt', 'README.md'), 'Softer.\n');
    const lander = new BranchLander({
      git: async (args, cwd) => {
        try {
          return { ok: true, stdout: execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString() };
        } catch (err) {
          return { ok: false, error: String((err as { stderr?: Buffer }).stderr ?? err) };
        }
      },
      repos: () => [{ name: 'app', url: 'git@bitbucket.org:acme/app.git', path: app, defaultBranch: 'trunk', addedBy: 'Bo', at: 0 }],
      attach: () => {},
      log: () => {},
    });
    const followUp = { id: '222333444', flowId: 'org-pr-app', projectPath: path.join(root, 'wt'), sourceProjectPath: app, worktreePath: path.join(root, 'wt'), userPrompt: 'Soften the wording', artifacts: {}, continues: 'overcli/first-change-111111' } as unknown as FlowRun;
    return { root, app, run, lander, followUp };
  }

  it('adds what a landed run changed when carried on in its checkout to its branch, and nothing when it changed nothing', async () => {
    const { root, run, lander, followUp } = setUp();
    await lander.land(followUp);
    const wt = path.join(root, 'wt');
    const head = run(['rev-parse', 'HEAD'], wt).trim();
    fs.appendFileSync(path.join(wt, 'README.md'), 'Fixed for CI.\n');
    const onto = [{ repo: 'app', branch: 'overcli/first-change-111111', head }];
    expect(await lander.landAgain(followUp, onto, 'Soften the wording: fix CI')).toEqual([{ repo: 'app', branch: 'overcli/first-change-111111', updated: true }]);
    expect(run(['log', '--format=%s', 'overcli/first-change-111111'], path.join(root, 'app.git')).trim().split('\n')).toEqual(['Soften the wording: fix CI', 'Soften the wording', 'First change', 'init']);
    const after = run(['rev-parse', 'HEAD'], wt).trim();
    expect(await lander.landAgain(followUp, [{ ...onto[0], head: after }], 'x')).toEqual([{ repo: 'app', skipped: 'no changes' }]);
    expect(await lander.landAgain(followUp, [{ repo: 'web', branch: 'b', head: after }], 'x')).toEqual([{ repo: 'web', error: 'its checkout is not part of that run' }]);
  });

  it("never adds to a branch it wasn't started on to add to, whatever its checkout sits on", async () => {
    const { root, run, lander, followUp } = setUp();
    // Unrelated work whose checkout happened to start on the earlier run's commits.
    const landed = await lander.land({ ...followUp, continues: undefined } as unknown as FlowRun);
    expect(landed).toEqual([{ repo: 'app', branch: 'overcli/soften-the-wording-222333', url: 'https://bitbucket.org/acme/app/pull-requests/new?source=overcli/soften-the-wording-222333&dest=trunk' }]);
    expect(run(['log', '-1', '--format=%s', 'overcli/first-change-111111'], path.join(root, 'app.git')).trim()).toBe('First change');
  });

  it("pushes a branch of its own when the branch it continues isn't in this repo", async () => {
    const { lander, followUp } = setUp();
    const [landed] = await lander.land({ ...followUp, continues: 'overcli/somewhere-else-999999' } as unknown as FlowRun);
    expect(landed).toMatchObject({ branch: 'overcli/soften-the-wording-222333' });
    expect(landed.updated).toBeUndefined();
  });

  it('adds its commits to the branch it was built on, so the open pull request has them', async () => {
    const { root, run, lander, followUp } = setUp();
    const landed = await lander.land(followUp);
    expect(landed).toEqual([{ repo: 'app', branch: 'overcli/first-change-111111', updated: true }]);
    expect(run(['log', '--format=%s', 'overcli/first-change-111111'], path.join(root, 'app.git')).trim().split('\n')).toEqual(['Soften the wording', 'First change', 'init']);
    expect(run(['branch', '--list'], path.join(root, 'app.git'))).not.toContain('soften');
    expect(describeLanded(landed)).toBe('- app: added to overcli/first-change-111111, so its open pull request has the new commits');
    expect(landedBranches(describeLanded(landed))).toEqual(['overcli/first-change-111111']);
  });

  it('lands nothing when the run checked out an earlier branch itself and changed nothing', async () => {
    const { root, run, lander, followUp } = setUp();
    // Started on trunk, told to work from that branch, checked it out, found nothing to change.
    run(['checkout', '-q', '--', 'README.md'], path.join(root, 'wt'));
    const trunk = run(['rev-parse', 'origin/trunk'], path.join(root, 'wt')).trim();
    const later = { ...followUp, baselineCommit: trunk, createdAt: Date.now() + 5_000 } as FlowRun;
    expect(await lander.land(later)).toEqual([{ repo: 'app', skipped: 'no changes' }]);
    // Without a recorded start, as before: what origin already has is its branch.
    expect((await lander.land({ ...later, createdAt: undefined } as unknown as FlowRun))[0]).toMatchObject({ branch: 'overcli/first-change-111111' });
  });

  it('reads the branch back from a link written before the line named it', () => {
    expect(landedBranches('- Open a pull request for app: https://bitbucket.org/acme/app/pull-requests/new?source=feature/fix-it-abc123&dest=trunk')).toEqual(['feature/fix-it-abc123']);
    expect(landedBranches('- Open a pull request for app: https://github.com/acme/app/compare/main...overcli/fix-it-abc123?expand=1')).toEqual(['overcli/fix-it-abc123']);
    expect(landedBranches('- app: not pushed — its tests failed')).toEqual([]);
  });

  it('merges in what was pushed to its branch meanwhile and adds to it, never opening a second pull request', async () => {
    const { root, app, run, lander, followUp } = setUp();
    run(['checkout', '-q', 'first'], app);
    fs.writeFileSync(path.join(app, 'NOTES.md'), 'Someone else.\n');
    run(['add', '-A'], app);
    run(['commit', '-qm', 'Pushed meanwhile'], app);
    run(['push', '-q', 'origin', 'HEAD:refs/heads/overcli/first-change-111111'], app);
    const landed = await lander.land(followUp);
    expect(landed).toEqual([{ repo: 'app', branch: 'overcli/first-change-111111', updated: true }]);
    const log = run(['log', '--format=%s', 'overcli/first-change-111111'], path.join(root, 'app.git'));
    expect(log).toContain('Pushed meanwhile');
    expect(log).toContain('Soften the wording');
    expect(run(['branch', '--list'], path.join(root, 'app.git'))).not.toContain('soften');
  });

  it('pushes nothing when what was pushed meanwhile conflicts, and opens no second pull request, never forcing it', async () => {
    const { root, app, run, lander, followUp } = setUp();
    run(['checkout', '-q', 'first'], app);
    fs.appendFileSync(path.join(app, 'README.md'), 'Someone else.\n');
    run(['commit', '-qam', 'Pushed meanwhile'], app);
    run(['push', '-q', 'origin', 'HEAD:refs/heads/overcli/first-change-111111'], app);
    const [landed] = await lander.land(followUp);
    expect(landed.repo).toBe('app');
    expect(landed.skipped).toContain('conflict');
    expect(landed.branch).toBeUndefined();
    expect(run(['log', '-1', '--format=%s', 'overcli/first-change-111111'], path.join(root, 'app.git')).trim()).toBe('Pushed meanwhile');
    expect(run(['branch', '--list'], path.join(root, 'app.git'))).not.toContain('soften');
    expect(run(['status', '--porcelain'], path.join(root, 'wt'))).not.toContain('UU');
  });
});

describe('a repo address as the host hands it out', () => {
  it('drops the account name a clone address carries, and still refuses a token', () => {
    expect(parseRepoUrl('https://pat@bitbucket.org/acme/app.git')).toMatchObject({ ok: true, url: 'https://bitbucket.org/acme/app.git', host: 'bitbucket', name: 'app' });
    expect(parseRepoUrl('https://pat:sekrit@bitbucket.org/acme/app.git')).toMatchObject({ ok: false });
    expect(parseRepoUrl('https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/acme/app')).toMatchObject({ ok: false });
    expect(parseRepoUrl('https://x-token-auth@bitbucket.org/acme/app.git')).toMatchObject({ ok: false });
  });
});

describe('the note every step of a repo run ends with', () => {
  it('tells a run on a connected repo not to fetch, and which tests guard the push', () => {
    const note = serverGitNote(['./gradlew test']);
    expect(note).toContain('Do not run git fetch, pull');
    expect(note).toContain('origin/<branch> is current');
    expect(note).toContain('runs ./gradlew test and refuses a failing push');
    expect(serverGitNote([])).not.toContain('refuses a failing push');
  });
});

describe('repo tests no longer turned on from the Repos page', () => {
  it('clears what the old switch turned on, and the commands beside it, once', () => {
    const repo = { name: 'app', url: 'https://github.com/acme/app', path: '/r/app', defaultBranch: 'main', testCommand: './gradlew test', addedBy: 'Bo', at: 1 } as ConnectedRepo;
    const h = service({}, { testsAsServer: true, repos: [repo] });
    expect(h.state().testsAsServer).toBeUndefined();
    expect(h.state().repos[0].testCommand).toBeUndefined();
    expect(h.logged[0]).toContain('Cleared the test commands of app');
    const untouched = service({}, { repos: [repo] });
    expect(untouched.state().repos[0].testCommand).toBe('./gradlew test');
  });
});

describe('where a ticket moves after its pull request', () => {
  it('keeps the status as the tracker names it, one line, and empty goes back to in review', () => {
    const { svc } = service();
    expect(svc.ticketStatus()).toBeUndefined();
    expect(svc.setTicketStatus('  Ready  for QA ').ok).toBe(true);
    expect(svc.ticketStatus()).toBe('Ready for QA');
    // Another repo setting saved later keeps it.
    expect(svc.setPrMode('open').ok).toBe(true);
    expect(svc.ticketStatus()).toBe('Ready for QA');
    expect(svc.setTicketStatus('x'.repeat(61)).ok).toBe(false);
    expect(svc.ticketStatus()).toBe('Ready for QA');
    expect(svc.setTicketStatus('').ok).toBe(true);
    expect(svc.ticketStatus()).toBeUndefined();
  });
});

describe('open pull request limits and risk paths', () => {
  it('are off until set, survive other settings saved later, and clear when emptied', () => {
    const { svc } = service();
    expect(svc.prLimits()).toEqual({});
    expect(svc.riskRules()).toBeUndefined();
    expect(svc.setPrLimits({ perWorker: '3', perRepo: '' }).ok).toBe(true);
    expect(svc.setRiskRules({ high: 'src/billing/**', low: 'docs/**' }).ok).toBe(true);
    expect(svc.setPrMode('open').ok).toBe(true);
    expect(svc.prLimits()).toEqual({ perWorker: 3 });
    expect(svc.riskRules()).toEqual({ high: ['src/billing/**'], low: ['docs/**'] });
    expect(svc.setPrLimits({ perWorker: 'x' }).ok).toBe(false);
    expect(svc.prLimits()).toEqual({ perWorker: 3 });
    expect(svc.setPrLimits({ perWorker: '', perRepo: '' }).ok).toBe(true);
    expect(svc.setRiskRules({ high: '', low: '' }).ok).toBe(true);
    expect(svc.prLimits()).toEqual({});
    expect(svc.riskRules()).toBeUndefined();
  });
});

describe('the coverage rule', () => {
  it('is off until set, survives other settings, and a blank threshold turns it off', () => {
    const { svc } = service();
    expect(svc.coverageRule()).toBeUndefined();
    expect(svc.setCoverageRule({ minPercent: '70', check: 'codecov/patch' }).ok).toBe(true);
    expect(svc.setPrMode('open').ok).toBe(true);
    expect(svc.coverageRule()).toEqual({ minPercent: 70, check: 'codecov/patch' });
    expect(svc.setCoverageRule({ minPercent: '' }).ok).toBe(true);
    expect(svc.coverageRule()).toBeUndefined();
  });
});

describe('pullRequestBase', () => {
  it('is where a pull request lives, less its number, on hosts it knows', () => {
    expect(pullRequestBase('https://github.com/acme/app.git')).toBe('https://github.com/acme/app/pull/');
    expect(pullRequestBase('git@bitbucket.org:acme/web.git')).toBe('https://bitbucket.org/acme/web/pull-requests/');
    expect(pullRequestBase('https://git.acme.dev/acme/app.git')).toBeNull();
    expect(pullRequestBase('not a url')).toBeNull();
  });
});
