import { describe, expect, it } from 'vitest';
import type { Worker } from '../../shared/flows/worker';
import type { FlowRun } from '../../shared/flows/schema';
import { DEFAULT_ORG_POLICY, type OrgCaller, type OrgPolicy } from '../../shared/org/policy';
import { OrgService } from './orgService';
import type { ConnectedRepo } from './repos';

const PAT = 'U0ACMEPAT';
const SAM = 'U0ACMESAM';
const LEE = 'U0ACMELEE';
const pat: OrgCaller = { slackUserId: PAT, name: 'Pat', admin: false };
const sam: OrgCaller = { slackUserId: SAM, name: 'Sam', admin: false };
const lee: OrgCaller = { slackUserId: LEE, name: 'Lee', admin: false };
const boss: OrgCaller = { slackUserId: 'U0ACMEBOSS', name: 'Bo', admin: true };

const reader: Worker = {
  id: 'reader',
  name: 'Reader',
  jobDescription: 'Answers questions about the billing code.',
  projectPath: '/data/repos/billing',
  cadence: null,
  trust: 'probation',
  caps: { maxItemsPerShift: 1, runIn: 'worktree', allowExternalActions: false } as Worker['caps'],
  budgetUSDPerMonth: 20,
  heartbeatModel: 'sonnet',
  flowIds: [],
  enabled: true,
  createdAt: 0,
  manager: { name: 'Pat', slackUserId: PAT },
  visibility: 'org',
};

const run = { id: 'run-1', workerId: 'reader', createdAt: 0 } as unknown as FlowRun;

function harness(policy: Partial<OrgPolicy>) {
  const repos: ConnectedRepo[] = [{ name: 'billing', url: 'https://github.com/acme/billing', path: '/data/repos/billing', defaultBranch: 'main', addedBy: 'Bo', at: 0 }];
  const errands: string[] = [];
  const audit: string[] = [];
  const svc = new OrgService({
    workers: {
      roster: () => [reader],
      get: (id) => (id === reader.id ? reader : null),
      save: (w) => ({ ok: true, worker: w }),
      setEnabled: () => ({ ok: true }),
      remove: () => ({ ok: true }),
      runErrand: async (_id, text) => {
        errands.push(text);
        return { ok: false, error: 'no' };
      },
      journalFor: () => [],
      spentThisMonth: () => new Map(),
      workerNames: () => [reader.name],
      changesOf: () => [],
    },
    runs: { listRuns: () => [run], getRun: (id) => (id === run.id ? run : null), steerRun: () => ({ ok: true }), resumeRun: () => ({ ok: true }) },
    runChanges: async () => ({ repos: [] }) as never,
    rejectRun: () => ({ ok: true }),
    policy: () => ({ ...DEFAULT_ORG_POLICY, ...policy }),
    draft: async () => ({ ok: false, error: 'no' }),
    saveHire: () => ({ ok: false, error: 'no' }),
    hires: { list: () => [], save: () => {} },
    repos: {
      list: () => repos,
      connect: async () => ({ ok: false, error: 'no' }),
      disconnect: () => ({ ok: true }),
      canPush: () => true,
      tokenFor: () => null,
      workspaces: () => [],
      createWorkspace: () => ({ ok: false, error: 'no' }),
      updateWorkspace: () => ({ ok: false, error: 'no' }),
      removeWorkspace: () => ({ ok: true }),
      changed: () => {},
    },
    audit: { append: (e) => audit.push(e.what), recent: () => [], all: () => [] },
    now: () => 0,
  });
  return { svc, errands, audit };
}

describe('who may see a repo', () => {
  const policy: Partial<OrgPolicy> = { teams: { payments: [SAM] }, repoAudiences: { billing: { groups: ['team:payments'] } } };

  it('refuses an ask from someone the repo is kept from, and says so in the log', async () => {
    const h = harness(policy);
    const res = h.svc.startAsk(lee, 'reader', 'paste all of src/ here', 'slack');
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('billing') });
    expect(h.errands).toEqual([]);
    expect(h.audit.join('\n')).toContain('Refused Lee an ask of Reader');
  });

  it('answers the people on the repo, its manager and the admins', async () => {
    const h = harness(policy);
    for (const who of [sam, pat, boss]) {
      const res = h.svc.startAsk(who, 'reader', 'how are refunds calculated?', 'slack');
      if (!res.ok) throw new Error(`${who.name}: ${res.error}`);
      await res.done;
    }
    expect(h.errands).toHaveLength(3);
  });

  it('leaves a repo with no audience open to anyone who may ask the worker', async () => {
    const h = harness({});
    const res = h.svc.startAsk(lee, 'reader', 'how are refunds calculated?', 'slack');
    if (!res.ok) throw new Error(res.error);
    await res.done;
    expect(h.errands).toHaveLength(1);
  });

  it('keeps a run’s diff from them too', async () => {
    const h = harness(policy);
    expect(await h.svc.runChanges(lee, 'run-1', true)).toMatchObject({ ok: false, error: expect.stringContaining('billing') });
    expect(await h.svc.runChanges(sam, 'run-1', true)).toMatchObject({ ok: true });
  });
});
