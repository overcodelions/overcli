import { describe, expect, it } from 'vitest';
import { PrGate, coverageOf, coverageTooLow, editsRisk, keepRiskNotes, limitReached, parseCoverageRule, parsePrLimits, parseRiskRules, riskNote, riskNotesIn, riskOf, riskTagsOf, withoutRiskTags, type PrOwners } from './prGate';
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

  // RRW-perf-prwatch-default-polls-whole-workspace: who pushed what is
  // forgotten too, a month after its pull request is gone.
  it('forgets who pushed a branch once its pull request is long gone, not while it may still be opened', () => {
    const { g, state } = gate({ perWorker: 5 }, { web: [pr('agent/open')] });
    const MONTH = 30 * 24 * 60 * 60_000;
    state().pushers = [
      { repo: 'web', branch: 'agent/old-merged', workerId: 'w1', at: 1_000_000_000 - MONTH - 1 },
      { repo: 'web', branch: 'agent/open', workerId: 'w1', at: 1_000_000_000 - MONTH - 1 },
      { repo: 'web', branch: 'agent/held-last-week', workerId: 'w1', at: 1_000_000_000 - 7 * 24 * 60 * 60_000 },
      { repo: 'api', branch: 'agent/not-listed', workerId: 'w1', at: 1 },
    ];
    // The watcher lists a repo's open pull requests every few minutes.
    g.sawOpen('web', [pr('agent/open')]);
    expect(state().pushers!.map((p) => p.branch)).toEqual(['agent/open', 'agent/held-last-week', 'agent/not-listed']);
    expect(g.whose(web, 'agent/held-last-week', { workerId: 'w1' })).toBe('mine');
  });

  // RRW-own-prs-includes-team-branches: a fix pushed onto a teammate's
  // pull request doesn't make that pull request the worker's own.
  it('does not count a teammate’s branch it pushed a fix onto as its own', () => {
    const { g } = gate({}, {}, [{ repo: 'web', branch: 'feature/opened-for-it', workerId: 'w1', at: 1 }]);
    g.recordPush(web, 'agent/WEB-7-mine', 'w1');
    g.recordPush(web, 'feature/dana-checkout', 'w1');
    expect(g.branchesOf('w1')).toEqual({ web: ['feature/opened-for-it', 'agent/WEB-7-mine'] });
  });

  it('holds nothing back when the host can\'t be asked', async () => {
    const { g, logs } = gate({ perRepo: 1 }, { web: null });
    expect(await g.held(web, 'w1')).toBeNull();
    expect(logs[0]).toContain("Couldn't count");
  });

  it('lists a worker\u2019s own branches by repo, from what it opened and what its runs pushed', () => {
    const { g } = gate({}, {});
    g.record(web, 'agent/a', 'w1');
    g.recordPush(web, 'agent/a', 'w1');
    g.recordPush(api, 'agent/b', 'w1');
    g.recordPush(web, 'agent/c', 'w2');
    expect(g.branchesOf('w1')).toEqual({ web: ['agent/a'], api: ['agent/b'] });
    expect(g.branchesOf('w3')).toEqual({});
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

  it('reads a check reported under the one named, and the lowest of several', () => {
    const named = { check: 'codecov/patch' };
    expect(coverageOf([{ name: 'codecov/patch/backend', state: 'failed', description: '40.00% of diff hit (target 80.00%)' }], named)).toEqual({ check: 'codecov/patch/backend', percent: 40 });
    expect(coverageOf([{ name: 'codecov/patchwork', state: 'failed', description: '40% of diff hit' }], named)).toBeNull();
    // The well-covered part of the change doesn't answer for the rest.
    expect(coverageOf([{ name: 'codecov/patch/docs', state: 'passed', description: '100.00% of diff hit' }, codecov('35.00% of diff hit')], {})).toEqual({ check: 'codecov/patch', percent: 35 });
    // A check with no number doesn't hide one that has it.
    expect(coverageOf([{ name: 'diff-coverage', state: 'passed' }, codecov('40.00% of diff hit')], {})).toEqual({ check: 'codecov/patch', percent: 40 });
    // "patch" inside another word isn't patch coverage, nor is "cov" inside "discover".
    expect(coverageOf([{ name: 'dispatch-coverage-upload', state: 'passed', description: 'uploaded 12% of files' }], {})).toBeNull();
    expect(coverageOf([{ name: 'discover-changed-tests', state: 'passed', description: '12% of tests selected' }, codecov('40.00% of diff hit')], {})).toEqual({ check: 'codecov/patch', percent: 40 });
    expect(coverageOf([{ name: 'changed-files-discovery', state: 'passed', description: '3% of files' }], {})).toBeNull();
    for (const name of ['codecov/patch', 'coverage/changed-lines', 'diff-coverage', 'patch_coverage', 'Coverage (new code)']) {
      expect(coverageOf([{ name, state: 'passed', description: '50% covered' }], {})).toEqual({ check: name, percent: 50 });
    }
  });

  it('reads the number that is the coverage, not the first percentage in the line', () => {
    const of = (description: string, check?: string) => coverageOf([{ name: check ?? 'codecov/patch', state: 'passed', description }], check ? { check } : {})?.percent;
    expect(of('Coverage increased (+0.02%) to 91.3%', 'coverage/coveralls')).toBe(91.3);
    expect(of('Coverage decreased (-1.5%) to 64%', 'coverage/coveralls')).toBe(64);
    expect(of('Required 80%, changed lines covered 45%')).toBe(45);
    expect(of('92,05% of diff hit (target 80,00%)')).toBe(92.05);
    expect(of('target 80.00%: 62.50% of diff hit')).toBe(62.5);
    expect(of('Changed lines: 40%')).toBe(40);
    expect(of('no figure here')).toBeUndefined();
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
    // A raise that didn't go through is unmarked, so it can be tried again; others stay.
    expect(g.markRaised('https://x/pull/2')).toBe(true);
    g.unmarkRaised('https://x/pull/1');
    g.unmarkRaised('https://x/pull/never');
    expect(g.markRaised('https://x/pull/1')).toBe(true);
    expect(g.markRaised('https://x/pull/2')).toBe(false);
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

  it('says whose a branch is: the worker it opened the pull request for, one whose run pushed onto it, or the run continuing it', () => {
    const { g, state } = gate({}, {}, [{ repo: 'web', branch: 'agent/WEB-3-nav', workerId: 'w1', at: 1 }]);
    expect(g.whose(web, 'agent/WEB-3-nav', { workerId: 'w1' })).toBe('mine');
    expect(g.whose(web, 'agent/WEB-3-nav', { workerId: 'w2' })).toBe('another');
    expect(g.whose(web, 'agent/WEB-3-nav', {})).toBe('another');
    // A branch with the prefix and no record is still not just anyone's.
    expect(g.whose(web, 'agent/WEB-9-unknown', { workerId: 'w2' })).toBe('another');
    expect(g.whose(web, 'pat/hotfix', { workerId: 'w1' })).toBe('none');
    expect(g.whose(web, '', { workerId: 'w1' })).toBe('none');
    // w2's run pushed a fix onto it: both may edit it now, and w1 still owns it for the limits.
    g.recordPush(web, 'agent/WEB-3-nav', 'w2');
    g.recordPush(web, 'agent/WEB-3-nav', 'w2');
    g.recordPush(web, 'agent/WEB-3-nav', undefined);
    expect(g.whose(web, 'agent/WEB-3-nav', { workerId: 'w2' })).toBe('mine');
    expect(g.whose(web, 'agent/WEB-3-nav', { workerId: 'w1' })).toBe('mine');
    expect(g.whose(api, 'agent/WEB-3-nav', { workerId: 'w2' })).toBe('another');
    expect(state().pushers).toEqual([{ repo: 'web', branch: 'agent/WEB-3-nav', workerId: 'w2', at: 1_000_000_000 }]);
    expect(state().owned).toEqual([{ repo: 'web', branch: 'agent/WEB-3-nav', workerId: 'w1', at: 1 }]);
    // The server started this run to continue the branch: that run may, on that branch only.
    expect(g.whose(web, 'agent/WEB-3-nav', { workerId: 'w3', continues: 'agent/WEB-3-nav' })).toBe('mine');
    expect(g.whose(web, 'agent/WEB-3-nav', { workerId: 'w3', continues: 'agent/WEB-4-other' })).toBe('another');
    expect(g.whose(web, 'pat/hotfix', { workerId: 'w3', continues: 'pat/hotfix' })).toBe('none');
  });
});

describe('the risk tier is the server’s to write', () => {
  const note = riskNote({ tier: 'high', files: ['src/billing/a.ts'] });
  const low = riskNote({ tier: 'low', files: [] });

  it('reads the risk tags a title starts with, and takes them off what a worker wrote', () => {
    expect(riskTagsOf('[risk: high] BILL-7: Totals')).toBe('[risk: high] ');
    expect(riskTagsOf(' [Risk: High]  [risk: low] x')).toBe('[risk: high] [risk: low] ');
    expect(riskTagsOf('BILL-7: Totals [risk: high]')).toBe('');
    expect(withoutRiskTags('[risk: low] [risk: medium]  BILL-7: Totals')).toBe('BILL-7: Totals');
    expect(withoutRiskTags('BILL-7: [risk: low] stays mid-title')).toBe('BILL-7: [risk: low] stays mid-title');
    expect(withoutRiskTags('[risk: low]')).toBe('');
  });

  it('keeps the notes the server signed and drops ones a worker signed', () => {
    expect(riskNotesIn(`Words\n\n${note}\n`)).toEqual([note]);
    expect(riskNotesIn('**Risk: low** — my own view, not signed')).toEqual([]);
    expect(keepRiskNotes('New words', `Old\n\n${note}`)).toBe(`New words\n\n${note}`);
    expect(keepRiskNotes(`New words\n\n${low}`, `Old\n\n${note}`)).toBe(`New words\n\n${note}`);
    expect(keepRiskNotes('', `Old\n\n${note}`)).toBe(note);
    expect(keepRiskNotes(`${low}\n\nNew words`, 'Old, no tier')).toBe('New words');
    // Nothing of the server's on either side: the text is the worker's, untouched.
    expect(keepRiskNotes('  A\n\n\n\nB  ', 'Old')).toBe('  A\n\n\n\nB  ');
    expect(keepRiskNotes('**Risk: low** — my own view', 'Old')).toBe('**Risk: low** — my own view');
  });

  it('knows when an edit touched the tier', () => {
    const current = { title: '[risk: high] T', description: `D\n\n${note}` };
    expect(editsRisk({ title: 'New' }, current)).toBe(true);
    expect(editsRisk({ description: 'New' }, current)).toBe(true);
    expect(editsRisk({ title: 'New', description: 'New' }, { title: 'T', description: 'D' })).toBe(false);
    expect(editsRisk({ title: '[risk: low] New' }, { title: 'T', description: 'D' })).toBe(true);
    expect(editsRisk({ description: low }, { title: 'T', description: 'D' })).toBe(true);
    expect(editsRisk({}, current)).toBe(false);
  });
});

describe('a pull request the server just opened that the host does not list yet', () => {
  const justNow = 1_000_000_000 - 60_000;
  const longAgo = 1_000_000_000 - 60 * 60_000;

  it('still counts against the worker and the repo, for ten minutes', async () => {
    const { g } = gate({ perWorker: 1 }, { web: [] }, [{ repo: 'web', branch: 'agent/a', workerId: 'w1', at: justNow }]);
    expect(await g.held(web, 'w1')).toContain('limit per worker is 1');
    expect(await g.held(web, 'w2')).toBeNull();
    const repoWide = gate({ perRepo: 1 }, { web: [] }, [{ repo: 'web', branch: 'release-fix', workerId: 'w1', at: justNow }]);
    expect(await repoWide.g.held(web, 'w2')).toContain('limit per repo is 1');
    expect(await repoWide.g.held(api, 'w2')).toBeNull();
  });

  it('is not counted twice once the host lists it, nor at all once it is old and gone', async () => {
    const listed = { web: [{ id: '1', url: 'u', title: 't', branch: 'agent/a', head: 'h', updatedAt: '', draft: false, author: [] } as unknown as OpenPr] };
    const { g } = gate({ perWorker: 2 }, listed, [{ repo: 'web', branch: 'agent/a', workerId: 'w1', at: justNow }]);
    expect(await g.held(web, 'w1')).toBeNull();
    const old = gate({ perWorker: 1 }, { web: [] }, [{ repo: 'web', branch: 'agent/a', workerId: 'w1', at: longAgo }]);
    expect(await old.g.held(web, 'w1')).toBeNull();
    expect(old.state().owned).toEqual([]);
  });

  it('asks each repo once, and all of them at the same time', async () => {
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    let state: PrOwners = {
      owned: [
        { repo: 'web', branch: 'agent/a', workerId: 'w1', at: longAgo },
        { repo: 'api', branch: 'agent/b', workerId: 'w1', at: longAgo },
      ],
    };
    const pr = (branch: string) => ({ id: branch, url: 'u', title: 't', branch, head: 'h', updatedAt: '', draft: false, author: [] }) as unknown as OpenPr;
    const g = new PrGate({
      limits: () => ({ perWorker: 2, perRepo: 5 }),
      store: { load: () => state, save: (s) => (state = s) },
      host: (repo) =>
        ({
          open: async () => {
            asked.push(repo.name);
            most = Math.max(most, ++inFlight);
            await new Promise((r) => setTimeout(r, 5));
            inFlight--;
            return [pr(repo.name === 'web' ? 'agent/a' : 'agent/b')];
          },
        }) as unknown as PrHost,
      repos: () => [web, api],
      branchPrefix: () => 'agent/',
      log: () => {},
      now: () => 1_000_000_000,
    });
    expect(await g.held(web, 'w1')).toContain('this worker already has 2 open pull requests');
    expect(asked.sort()).toEqual(['api', 'web']);
    expect(most).toBe(2);
  });
});

