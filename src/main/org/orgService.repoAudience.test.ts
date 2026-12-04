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

const run = {
  id: 'run-1',
  workerId: 'reader',
  flowId: 'analysis',
  createdAt: 0,
  state: { kind: 'done', success: true },
  flowSnapshot: { steps: [{ id: 'answer', output: 'answer.md' }] },
  attempts: [{ stepId: 'answer', outcome: 'success', startedAt: 1, endedAt: 2, artifact: { body: 'refund = total * RATE  // from billing/src/refund.ts' } }],
  artifacts: { 'plan.md': { name: 'plan.md', body: 'Read billing/src/refund.ts and explain the rate.' }, 'answer.md': { name: 'answer.md', body: 'refund = total * RATE  // from billing/src/refund.ts' } },
} as unknown as FlowRun;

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
    runActivity: () => [{ at: 1, kind: 'said', text: 'reading billing/src/refund.ts' }],
    runDeliverables: () => [{ name: 'refund.ts', sourcePath: '/data/runs/run-1/refund.ts' }] as never,
    readRunFile: () => Buffer.from('export const RATE = 0.1;'),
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

  // Refused an ask, they could read the same code through the run's pages.
  it('shows them the run but not what it read or wrote', () => {
    const h = harness(policy);
    const steps = h.svc.runSteps(lee, 'run-1');
    if (!steps.ok) throw new Error(steps.error);
    expect(steps.steps[0]).toMatchObject({ id: 'answer', outcome: 'success', activity: [] });
    expect(steps.steps[0].body).toBeUndefined();
    const live = h.svc.runLive(lee, 'run-1');
    if (!live.ok) throw new Error(live.error);
    expect(live.run.state).toBe('done');
    expect(live.activity).toEqual([]);
    expect(h.svc.runFile(lee, 'run-1', 'refund.ts')).toMatchObject({ ok: false, error: expect.stringContaining('billing') });
  });

  it('shows the people on the repo and its manager everything, as before', () => {
    const h = harness(policy);
    for (const who of [sam, pat]) {
      const steps = h.svc.runSteps(who, 'run-1');
      if (!steps.ok) throw new Error(steps.error);
      expect(steps.steps[0].body).toContain('refund.ts');
      const live = h.svc.runLive(who, 'run-1');
      expect(live.ok && live.activity.length).toBe(1);
      expect(h.svc.runFile(who, 'run-1', 'refund.ts')).toMatchObject({ ok: true });
    }
  });

  // The same text, through the report a chat reads and the worker's threads.
  it('keeps what the run wrote out of its report and the worker’s threads', () => {
    const h = harness(policy);
    const report = h.svc.runReport(lee, 'run-1');
    if (!report.ok) throw new Error(report.error);
    expect(report.run.state).toBe('done');
    expect(report.steps[0]).toMatchObject({ step: 'answer', status: 'success' });
    expect(report.artifacts).toEqual([]);
    expect(report.answer).toBeUndefined();
    expect(report.withheld).toContain('billing');
    const threads = h.svc.workerThreads(lee, 'reader');
    if (!threads.ok) throw new Error(threads.error);
    expect(threads.withheld).toEqual(['billing']);
    expect(threads.threads.length).toBeGreaterThan(0);
    expect(threads.threads[0].runs[0]).toMatchObject({ runId: 'run-1', state: 'done' });
    expect(JSON.stringify([report, threads])).not.toContain('refund');
  });

  it('gives the people on the repo and its manager the report and threads whole', () => {
    const h = harness(policy);
    for (const who of [sam, pat, boss]) {
      const report = h.svc.runReport(who, 'run-1');
      if (!report.ok) throw new Error(report.error);
      expect(report.withheld).toBeUndefined();
      expect(JSON.stringify(report)).toContain('refund.ts');
      const threads = h.svc.workerThreads(who, 'reader');
      if (!threads.ok) throw new Error(threads.error);
      expect(threads.withheld).toBeUndefined();
      expect(JSON.stringify(threads.threads)).toContain('refund.ts');
    }
  });

  // A listen trigger asked with the trigger's rights, whoever wrote the message.
  it('asks for the person a Slack trigger heard', async () => {
    const h = harness(policy);
    const trigger: OrgCaller = { name: 'Billing questions', admin: true };
    const ask = (slackUserId?: string) =>
      h.svc.startAsk(trigger, 'reader', 'how are refunds calculated?', 'trigger', undefined, undefined, undefined, undefined, false, false, { ...(slackUserId ? { slackUserId } : {}), where: 'a channel' } as never);
    expect(ask(LEE)).toMatchObject({ ok: false, error: expect.stringContaining('billing') });
    for (const who of [SAM, PAT]) {
      const res = ask(who);
      if (!res.ok) throw new Error(`${who}: ${res.error}`);
      await res.done;
    }
    expect(h.errands).toHaveLength(2);
  });

  // A retry that lost the message's author ran with the trigger's rights.
  it('refuses a Slack message whose author isn’t known, and leaves other triggers alone', async () => {
    const h = harness(policy);
    const trigger: OrgCaller = { name: 'Billing questions', admin: true };
    const unsigned = h.svc.startAsk(trigger, 'reader', 'how are refunds calculated?', 'trigger', undefined, undefined, undefined, undefined, false, false, { where: 'a channel' } as never);
    expect(unsigned).toMatchObject({ ok: false, error: expect.stringContaining('billing') });
    expect(h.audit.join('\n')).toContain('who wrote the message isn\'t known');
    // A watch or a webhook has no author: set up by someone who could ask.
    const watch = h.svc.startAsk(trigger, 'reader', 'a new ticket: refunds are wrong', 'trigger');
    if (!watch.ok) throw new Error(watch.error);
    await watch.done;
    expect(h.errands).toHaveLength(1);
    // No audience on the repo: an unsigned message is answered as before.
    const open = harness({});
    const res = open.svc.startAsk(trigger, 'reader', 'how are refunds calculated?', 'trigger', undefined, undefined, undefined, undefined, false, false, { where: 'a channel' } as never);
    if (!res.ok) throw new Error(res.error);
    await res.done;
    expect(open.errands).toHaveLength(1);
  });
});
