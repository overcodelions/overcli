import { describe, expect, it } from 'vitest';
import { PrGate, coverageOf, coverageTooLow, limitReached, parseCoverageRule, parsePrLimits, parseRiskRules, riskNote, riskOf, type PrOwners } from './prGate';
import type { OpenPr, PrHost } from './prWatch';
import type { ConnectedRepo } from './repos';

const web: ConnectedRepo = { name: 'web', url: 'https://github.com/acme/web.git', path: '/r/web', defaultBranch: 'main', host: 'github', addedBy: 'Pat', at: 1 };
const api: ConnectedRepo = { name: 'api', url: 'https://github.com/acme/api.git', path: '/r/api', defaultBranch: 'main', host: 'github', addedBy: 'Pat', at: 1 };
const pr = (branch: string): OpenPr => ({ id: branch, url: `https://x/${branch}`, title: branch, branch, head: 'abc', updatedAt: '', draft: false, author: [] });

function gate(limits: { perWorker?: number; perRepo?: number }, open: Record<string, OpenPr[] | null>, owned: PrOwners['owned'] = []) {
  let state: PrOwners = { owned };
  const logs: string[] = [];
  const g = new PrGate({
    limits: () => limits,
    store: { load: () => state, save: (s) => (state = s) },
    host: (repo) => ({ open: async () => open[repo.name] ?? null }) as unknown as PrHost,
    repos: () => [web, api],
    branchPrefix: () => 'agent/',
    log: (m) => logs.push(m),
    now: () => 1_000_000_000,
  });
  return { g, logs, state: () => state };
}

describe('open pull request limits', () => {
  it('reads blank and zero as no limit, and refuses what is not a whole number', () => {
    expect(parsePrLimits({ perWorker: '', perRepo: 0 })).toEqual({ ok: true, limits: {} });
    expect(parsePrLimits({ perWorker: '3', perRepo: 10 })).toEqual({ ok: true, limits: { perWorker: 3, perRepo: 10 } });
    expect(parsePrLimits({ perWorker: 2.5 })).toMatchObject({ ok: false, error: expect.stringContaining('per worker') });
    expect(parsePrLimits({ perRepo: 'lots' })).toMatchObject({ ok: false, error: expect.stringContaining('per repo') });
    expect(parsePrLimits(undefined)).toEqual({ ok: true, limits: {} });
  });

  it('says which limit was reached', () => {
    expect(limitReached({}, { worker: 99, repo: 99 }, 'web')).toBeNull();
    expect(limitReached({ perWorker: 2 }, { worker: 2, repo: 0 }, 'web')).toContain('limit per worker is 2');
    expect(limitReached({ perRepo: 5 }, { worker: 0, repo: 4 }, 'web')).toBeNull();
    expect(limitReached({ perRepo: 5 }, { worker: 0, repo: 5 }, 'web')).toContain('in web, and the limit per repo is 5');
  });

  it('asks the host nothing with no limits set', async () => {
    const { g } = gate({}, {});
    expect(await g.held(web, 'w1')).toBeNull();
  });

  it('counts workers\' open pull requests in a repo by branch prefix, not people\'s', async () => {
    const { g } = gate({ perRepo: 2 }, { web: [pr('agent/a'), pr('feature/human'), pr('agent/b')] });
    expect(await g.held(web, 'w1')).toContain('2 open pull requests in web');
    const { g: room } = gate({ perRepo: 3 }, { web: [pr('agent/a'), pr('feature/human'), pr('agent/b')] });
    expect(await room.held(web, 'w1')).toBeNull();
  });

  it('counts one worker\'s open pull requests across repos, from the ones it was recorded opening', async () => {
    const owned = [
      { repo: 'web', branch: 'agent/a', workerId: 'w1', at: 1 },
      { repo: 'api', branch: 'agent/b', workerId: 'w1', at: 1 },
      { repo: 'web', branch: 'agent/c', workerId: 'w2', at: 1 },
    ];
    const open = { web: [pr('agent/a'), pr('agent/c')], api: [pr('agent/b')] };
    expect(await gate({ perWorker: 2 }, open, owned).g.held(web, 'w1')).toContain('already has 2 open pull requests');
    expect(await gate({ perWorker: 2 }, open, owned).g.held(web, 'w2')).toBeNull();
  });

  it('forgets pull requests that merged or closed, so they make room', async () => {
    const owned = [
      { repo: 'web', branch: 'agent/merged', workerId: 'w1', at: 1 },
      { repo: 'web', branch: 'agent/open', workerId: 'w1', at: 1 },
    ];
    const { g, state } = gate({ perWorker: 2 }, { web: [pr('agent/open')] }, owned);
    expect(await g.held(web, 'w1')).toBeNull();
    expect(state().owned.map((o) => o.branch)).toEqual(['agent/open']);
  });

  it('holds nothing back when the host can\'t be asked', async () => {
    const { g, logs } = gate({ perRepo: 1 }, { web: null });
    expect(await g.held(web, 'w1')).toBeNull();
    expect(logs[0]).toContain("Couldn't count");
  });

  it('records who opened a pull request, once per branch', () => {
    const { g, state } = gate({}, {});
    g.record(web, 'agent/a', 'w1');
    g.record(web, 'agent/a', 'w1');
    g.record(web, 'agent/b', undefined);
    expect(state().owned).toEqual([{ repo: 'web', branch: 'agent/a', workerId: 'w1', at: 1_000_000_000 }]);
  });
});

describe('risk tiers', () => {
  const rules = { high: ['src/billing/**', 'migrations/**'], low: ['docs/**', '**/*.md', '**/*.test.ts'] };

  it('takes patterns one per line, dropping blanks and comments', () => {
    expect(parseRiskRules({ high: 'src/billing/**\n\n# auth too\nsrc/auth/**\n', low: ['docs/**', 'docs/**'] })).toEqual({ ok: true, rules: { high: ['src/billing/**', 'src/auth/**'], low: ['docs/**'] } });
    expect(parseRiskRules({ high: '/src/billing/**' })).toMatchObject({ ok: false, error: expect.stringContaining('relative to the repo root') });
  });

  it('is high when any file is high, low when every file is low, else medium', () => {
    expect(riskOf(['src/billing/total.ts', 'docs/a.md'], rules)).toEqual({ tier: 'high', files: ['src/billing/total.ts'] });
    expect(riskOf(['docs/a.md', 'src/x.test.ts', '.github/README.md'], rules)).toEqual({ tier: 'low', files: [] });
    expect(riskOf(['src/ui/button.ts', 'docs/a.md'], rules)).toEqual({ tier: 'medium', files: ['src/ui/button.ts'] });
  });

  it('labels nothing with no rules or no files', () => {
    expect(riskOf(['src/a.ts'], { high: [], low: [] })).toBeNull();
    expect(riskOf(['src/a.ts'], undefined)).toBeNull();
    expect(riskOf([], rules)).toBeNull();
    expect(riskOf(undefined, rules)).toBeNull();
  });

  it('says why in the description', () => {
    expect(riskNote({ tier: 'high', files: ['src/billing/a.ts'] })).toBe('**Risk: high** — it changes high-risk paths: `src/billing/a.ts`. (Set by overgo from the risk paths on its Repos page.)');
    expect(riskNote({ tier: 'medium', files: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })).toContain('and 2 more are on neither list');
  });
});

describe('low coverage raises risk', () => {
  const codecov = (description: string, state: 'passed' | 'failed' | 'pending' = 'passed') => ({ name: 'codecov/patch', state, description });

  it('reads blank as off, and a threshold from 1 to 100', () => {
    expect(parseCoverageRule({ minPercent: '' })).toEqual({ ok: true, rule: null });
    expect(parseCoverageRule({ minPercent: '70', check: ' codecov/patch ' })).toEqual({ ok: true, rule: { minPercent: 70, check: 'codecov/patch' } });
    expect(parseCoverageRule({ minPercent: 150 })).toMatchObject({ ok: false, error: expect.stringContaining('1 to 100') });
  });

  it('finds a patch coverage check by its name, or the one named', () => {
    expect(coverageOf([{ name: 'build', state: 'passed', description: '100% done' }, codecov('62.50% of diff hit (target 80.00%)')], {})).toEqual({ check: 'codecov/patch', percent: 62.5 });
    expect(coverageOf([{ name: 'coverage/changed-lines', state: 'failed', description: 'Changed lines: 40%' }], {})).toEqual({ check: 'coverage/changed-lines', percent: 40 });
    expect(coverageOf([{ name: 'build', state: 'passed', description: '55%' }], { check: 'Build' })).toEqual({ check: 'build', percent: 55 });
    // Project coverage isn't the changed lines'; a check still running has no number yet.
    expect(coverageOf([{ name: 'codecov/project', state: 'passed', description: '91% (+0.1%)' }], {})).toBeNull();
    expect(coverageOf([codecov('', 'pending')], {})).toBeNull();
  });

  it('raises only below the threshold, and does nothing without a rule or a number', () => {
    const rule = { minPercent: 70 };
    expect(coverageTooLow([codecov('62.50% of diff hit (target 80.00%)')], rule)).toBe('codecov/patch reports 62.5% of changed lines covered, below the 70% set on the Repos page');
    expect(coverageTooLow([codecov('70.00% of diff hit')], rule)).toBeNull();
    expect(coverageTooLow([codecov('10% of diff hit')], undefined)).toBeNull();
    expect(coverageTooLow([{ name: 'build', state: 'passed' }], rule)).toBeNull();
  });

  it('raises a pull request once', () => {
    const { g } = gate({}, {});
    expect(g.markRaised('https://x/pull/1')).toBe(true);
    expect(g.markRaised('https://x/pull/1')).toBe(false);
    g.record(web, 'agent/a', 'w1');
    expect(g.markRaised('https://x/pull/1')).toBe(false);
  });
});

describe('branches the server pushed', () => {
  it('knows them by the prefix, or by a pull request it opened for a worker', () => {
    const { g } = gate({}, {}, [{ repo: 'web', branch: 'release-fix', workerId: 'w1', at: 1 }]);
    expect(g.pushed(web, 'agent/WEB-3-nav')).toBe(true);
    expect(g.pushed(web, 'release-fix')).toBe(true);
    expect(g.pushed(api, 'release-fix')).toBe(false);
    expect(g.pushed(web, 'pat/hotfix')).toBe(false);
  });
});
