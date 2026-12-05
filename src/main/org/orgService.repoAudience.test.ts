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

function harness(policy: Partial<OrgPolicy>, more: { runs?: FlowRun[]; journal?: unknown[]; deps?: Record<string, unknown>; workers?: Worker[] } = {}) {
  const crew = more.workers ?? [reader];
  const runs = more.runs ?? [run];
  const repos: ConnectedRepo[] = [{ name: 'billing', url: 'https://github.com/acme/billing', path: '/data/repos/billing', defaultBranch: 'main', addedBy: 'Bo', at: 0 }];
  const errands: string[] = [];
  const audit: string[] = [];
  const svc = new OrgService({
    workers: {
      roster: () => crew,
      get: (id) => crew.find((w) => w.id === id) ?? null,
      save: (w) => ({ ok: true, worker: w }),
      setEnabled: () => ({ ok: true }),
      remove: () => ({ ok: true }),
      runErrand: async (_id, text) => {
        errands.push(text);
        return { ok: false, error: 'no' };
      },
      journalFor: () => (more.journal ?? []) as never,
      spentThisMonth: () => new Map(),
      workerNames: () => [reader.name],
      changesOf: () => [],
    },
    runs: { listRuns: () => runs, getRun: (id) => runs.find((r) => r.id === id) ?? null, steerRun: () => ({ ok: true }), resumeRun: () => ({ ok: true }) },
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
    ...(more.deps as object),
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

// RRW-repo-audience-partial-enforcement: the report and the threads were
// closed, and the same text was still served by every other page that reads
// a run, the journal, the worker's files and the Library.
describe('what a worker wrote, on every route that serves it', () => {
  const policy: Partial<OrgPolicy> = { teams: { payments: [SAM] }, repoAudiences: { billing: { groups: ['team:payments'] } } };
  const failed = {
    id: 'run-2',
    workerId: 'reader',
    flowId: 'analysis',
    number: 2,
    createdAt: 5,
    state: { kind: 'done', success: false },
    flowSnapshot: { steps: [{ id: 'answer', output: 'answer.md' }] },
    attempts: [{ stepId: 'answer', outcome: 'error', startedAt: 6, endedAt: 7, errorMessage: 'refund.ts:12 RATE is not defined' }],
    artifacts: { 'answer.md': { name: 'answer.md', body: 'partial: refund = total *' } },
    digest: { headline: 'How the refund rate is worked out', summary: 'refund uses RATE' },
    workerExchanges: [{ question: 'Which refund RATE applies?', answer: 'The refund RATE in billing/src', status: 'answered', askedAt: 6 }],
  } as unknown as FlowRun;
  const journal = [
    { id: 'j1', workerId: 'reader', kind: 'completed', at: 3, title: '', note: 'refund is total * RATE', runId: 'run-1' },
    { id: 'j2', workerId: 'reader', kind: 'note', at: 4, title: '', note: 'refund RATE lives in billing/src/refund.ts' },
    { id: 'j3', workerId: 'reader', kind: 'shift', at: 5, title: 'Scheduled check', note: 'refund code unchanged', orchestrationId: 'batch-1' },
  ];
  const team = { id: 'team-1', name: 'Payments crew', whoCanBrief: 'org' as string, audience: undefined as unknown, members: [{ workerId: 'reader', role: 'analyst' }], budgetUSDPerTask: 5, createdAt: 0, knowledge: { status: 'ready', body: 'refund = total * RATE, says the team' } };
  const task = {
    id: 'task-1',
    teamId: 'team-1',
    teamName: 'Payments crew',
    title: 'Explain the rate',
    brief: 'Explain the rate',
    status: 'done',
    stageIndex: 0,
    stages: [{ kind: 'work', title: 'Look', status: 'done', ask: 'Read refund.ts', error: 'refund.ts was slow to read', assignments: [{ workerId: 'reader', workerName: 'Reader', ask: 'Read refund.ts closely', status: 'done', error: 'refund timeout' }] }],
    spentUSD: 1,
    budgetUSD: 5,
    files: [{ name: 'report.md', author: 'Reader', at: 1 }],
    pack: { summary: 'refund = total * RATE', files: ['report.md'] },
    planNote: 'Plan: read refund.ts',
    deliverables: ['A note on refund'],
    comments: [{ id: 'c1', text: 'refund looks right', by: 'Reader', at: 1 }],
    room: { messages: [{ id: 'm1', speaker: { kind: 'coordinator' }, text: 'refund is in billing/src', at: 1, exchange: 1 }] },
    createdAt: 0,
    updatedAt: 1,
    finishedAt: 1,
  };
  const briefs: string[] = [];
  const saved: Array<Record<string, unknown>> = [];
  const depsFor = (t: typeof team = team) => ({
    orchestration: () => ({ items: [], producer: { reply: 'Nothing to do: the refund code has not changed.' } }),
    workerFiles: { list: () => [{ name: 'refund-notes.md', bytes: 6, modifiedAt: 1 }], read: () => Buffer.from('refund') },
    teams: {
      list: () => ({ teams: [t], tasks: [task] }),
      save: (next: Record<string, unknown>) => {
        saved.push(next);
        return { ok: true, team: next };
      },
      readFile: () => ({ ok: true, body: 'refund = total * RATE' }),
      brief: (_id: string, text: string) => {
        briefs.push(text);
        return { ok: true, task };
      },
    },
  });
  const deps = depsFor();
  const make = () => harness(policy, { runs: [run, failed], journal, deps });
  const text = (x: unknown) => JSON.stringify(x);
  const got = <T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> => {
    if (!res.ok) throw new Error((res as unknown as { error: string }).error);
    return res as Extract<T, { ok: true }>;
  };

  it('lists a worker’s runs without their result or error', () => {
    const h = make();
    const mine = got(h.svc.workerRuns(lee, 'reader'));
    expect(mine.withheld).toEqual(['billing']);
    expect(mine.runs.map((r) => [r.runId, r.outcome])).toEqual([['run-2', 'failed'], ['run-1', 'done']]);
    expect(mine.runs.every((r) => r.result === undefined && r.error === undefined)).toBe(true);
    expect(text(mine)).not.toContain('refund');
    for (const who of [sam, pat, boss]) {
      const theirs = got(h.svc.workerRuns(who, 'reader'));
      expect(theirs.withheld).toBeUndefined();
      expect(theirs.runs[0].error).toContain('refund.ts');
      expect(theirs.runs[1].result?.body).toContain('refund');
    }
  });

  it('shows one run, and its steps, without the error it stopped on', () => {
    const h = make();
    const detail = got(h.svc.runDetail(lee, 'run-2'));
    expect(detail.run.state).toBe('failed');
    expect(detail.withheld).toEqual(['billing']);
    expect(text(detail)).not.toContain('refund');
    const steps = got(h.svc.runSteps(lee, 'run-2'));
    expect(steps.withheld).toEqual(['billing']);
    expect(text(steps)).not.toContain('refund');
    expect(got(h.svc.runLive(lee, 'run-2')).withheld).toEqual(['billing']);
    // RRW-docs-audience-step-errors: the report's steps carried the error too.
    const report = got(h.svc.runReport(lee, 'run-2'));
    expect(report.steps[0]).toMatchObject({ step: 'answer', status: 'error' });
    expect(text(report)).not.toContain('refund');
    expect(text(got(h.svc.runReport(pat, 'run-2')).steps)).toContain('refund.ts');
    // RRW-runfiles-names-not-withheld: a run names its files after what it found.
    expect(got(h.svc.runFiles(lee, 'run-1'))).toEqual({ ok: true, files: [], withheld: ['billing'] });
    expect(got(h.svc.runFiles(pat, 'run-1')).files).toEqual([{ name: 'refund.ts' }]);
    for (const who of [sam, pat]) expect(got(h.svc.runSteps(who, 'run-2')).withheld).toBeUndefined();
    expect(text(got(h.svc.runDetail(pat, 'run-2')))).toContain('refund.ts');
    expect(text(got(h.svc.runSteps(pat, 'run-2')))).toContain('refund.ts');
    // RRW-docs-audience-step-errors: paused on a failed step, the pause names
    // the step and not the error it stopped on.
    const stuck = { ...failed, id: 'run-3', number: 3, state: { kind: 'paused', nextStepId: 'answer', reason: 'failure' } } as unknown as FlowRun;
    const p = harness(policy, { runs: [run, stuck], journal });
    const theirs = got(p.svc.runDetail(lee, 'run-3'));
    expect(theirs.run.pause).toMatchObject({ reason: 'failure', step: 'answer' });
    expect(theirs.run.pause?.error).toBeUndefined();
    expect(text(theirs)).not.toContain('refund');
    expect(got(p.svc.runDetail(pat, 'run-3')).run.pause?.error).toContain('refund.ts:12');
  });

  it('shows the worker’s page without what it wrote', () => {
    const h = make();
    const page = got(h.svc.workerDetail(lee, 'reader'));
    expect(page.withheld).toEqual(['billing']);
    expect(page.stats).toMatchObject({ runs: 2, failed: 1 });
    expect(page.history).toHaveLength(2);
    expect(page.delivered).toHaveLength(1);
    expect(page.delivered[0].withheld).toEqual(['billing']);
    expect(page.questions).toEqual([]);
    expect(page.learned).toEqual([]);
    expect(page.shifts[0]).toMatchObject({ title: 'Scheduled check', decision: 'nothing' });
    expect(text(page)).not.toContain('refund');
    const whole = got(h.svc.workerDetail(pat, 'reader'));
    expect(whole.withheld).toBeUndefined();
    expect(whole.questions[0].answer).toContain('refund');
    expect(whole.learned[0].note).toContain('refund');
    expect(whole.shifts[0].reasoning).toContain('refund');
    expect(whole.delivered[0].summary).toContain('refund');
  });

  it('pages its feed, shifts and journal the same way', () => {
    const h = make();
    const feed = got(h.svc.workerFeed(lee, 'reader', { before: 100, days: 1 }));
    expect(feed.withheld).toEqual(['billing']);
    expect(feed.history).toHaveLength(2);
    expect(feed.questions).toEqual([]);
    const shifts = got(h.svc.workerShifts(lee, 'reader'));
    expect(shifts.withheld).toEqual(['billing']);
    expect(shifts.shifts).toHaveLength(1);
    const log = got(h.svc.workerJournal(lee, 'reader'));
    expect(log.withheld).toEqual(['billing']);
    expect(log.notes).toEqual([]);
    expect(log.entries.map((e) => e.kind)).toEqual(['shift', 'completed']);
    const card = got(h.svc.getWorker(lee, 'reader'));
    expect(card.withheld).toEqual(['billing']);
    expect(card.recent).toHaveLength(3);
    expect(text([feed, shifts, log, card])).not.toContain('refund');
    for (const who of [sam, pat]) {
      expect(text(got(h.svc.workerFeed(who, 'reader', { before: 100, days: 1 })))).toContain('refund.ts');
      expect(text(got(h.svc.workerShifts(who, 'reader')))).toContain('refund');
      expect(got(h.svc.workerJournal(who, 'reader')).notes[0].note).toContain('refund');
      expect(text(got(h.svc.getWorker(who, 'reader')))).toContain('refund');
    }
  });

  it('lists finished work and finds runs by their row, not by what they wrote', () => {
    const h = make();
    const work = h.svc.work(lee);
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({ runId: 'run-1', withheld: ['billing'] });
    expect(text(work)).not.toContain('refund');
    expect(text(h.svc.work(pat))).toContain('refund');
    // A hit would say the word is in there.
    expect(h.svc.searchWork(lee, 'refund')).toEqual([]);
    const byName = h.svc.searchWork(lee, 'reader');
    expect(byName.map((x) => x.runId).sort()).toEqual(['run-1', 'run-2']);
    expect(text(byName)).not.toContain('refund');
    expect(h.svc.searchWork(pat, 'refund').length).toBe(2);
  });

  it('keeps its files, and their names', () => {
    const h = make();
    expect(got(h.svc.workerFileList(lee, 'reader'))).toEqual({ ok: true, files: [], withheld: ['billing'] });
    expect(h.svc.workerFile(lee, 'reader', 'refund-notes.md')).toMatchObject({ ok: false, error: expect.stringContaining('billing') });
    expect(got(h.svc.workerFileList(sam, 'reader')).files).toHaveLength(1);
    expect(h.svc.workerFile(sam, 'reader', 'refund-notes.md')).toMatchObject({ ok: true });
  });

  it('lists the Library without bodies, and opening an item reads no more', () => {
    const h = make();
    const items = h.svc.library(lee).filter((x) => x.kind !== 'task');
    expect(items.map((x) => x.id)).toEqual(['j1']);
    expect(items.every((x) => x.withheld?.[0] === 'billing' && x.body === undefined && x.outcome === undefined && !x.links.length)).toBe(true);
    expect(text(items)).not.toContain('refund');
    // Not found by a word only its text holds.
    expect(h.svc.library(lee, { query: 'refund' }).filter((x) => x.kind !== 'task')).toEqual([]);
    const opened = got(h.svc.libraryItem(lee, 'j1'));
    expect(opened.item.body).toBeUndefined();
    expect(text(opened)).not.toContain('refund');
    for (const who of [sam, pat, boss]) {
      expect(got(h.svc.libraryItem(who, 'j1')).item.body).toContain('refund.ts');
      expect(text(h.svc.library(who))).toContain('refund = total * RATE');
      expect(got(h.svc.libraryItem(who, 'document:task-1:report.md')).item.body).toContain('refund');
    }
  });

  // Many teams have a member that reads code so the team can answer people
  // who may not see the code itself, and the team is the only way to it. Who
  // a team answers is set on the team, not by the repo's audience.
  it('leaves a team answering whoever may brief it, repo audience or not', () => {
    const h = make();
    briefs.length = 0;
    for (const who of [lee, sam, pat, boss]) {
      const page = got(h.svc.teamPage(who, 'Payments crew'));
      expect(page.tasks[0]).toMatchObject({ id: 'task-1', status: 'done', planNote: 'Plan: read refund.ts' });
      expect(page.tasks[0].pack?.summary).toContain('refund');
      expect(page.tasks[0].room?.messages[0].text).toContain('refund');
      expect(got(h.svc.teamTaskPage(who, 'task-1')).task.stagesDetail[0].pieces[0].ask).toContain('refund');
      expect(h.svc.teamTasks(who)[0].packSummary).toContain('refund');
      expect(got(h.svc.teamTaskFile(who, 'task-1', 'report.md')).body).toContain('refund');
      expect(got(h.svc.teamKnowledge(who, 'team-1')).body).toContain('refund');
      expect(got(h.svc.libraryItem(who, 'document:task-1:report.md')).item.body).toContain('refund');
      expect(h.svc.library(who).find((x) => x.id === 'task:task-1')).toMatchObject({ body: 'refund = total * RATE' });
      expect(h.svc.briefTeam(who, 'Payments crew', 'explain the rate')).toMatchObject({ ok: true });
    }
    expect(briefs).toHaveLength(4);
    // The member's own pages stay closed to the same person.
    expect(got(h.svc.workerRuns(lee, 'reader')).withheld).toEqual(['billing']);
  });

  // RRW-docs-team-read-access: a team is listed for anyone who can see one
  // member. Someone who may not give it tasks, and is outside the repo's
  // audience, sees its tasks and stages without what its members wrote.
  it('shows a team without its text to someone who can see a member but may not brief it', () => {
    const closed = { ...team, whoCanBrief: 'managers' };
    const h = harness(policy, { runs: [run, failed], journal, deps: depsFor(closed) });
    const page = got(h.svc.teamPage(lee, 'Payments crew'));
    expect(page.team.canBrief).toBe(false);
    expect(page.tasks[0]).toMatchObject({ id: 'task-1', status: 'done', withheld: ['billing'], brief: 'Explain the rate' });
    expect(page.tasks[0].stagesDetail[0]).toMatchObject({ title: 'Look', status: 'done' });
    expect(page.tasks[0].pack).toMatchObject({ summary: '', files: ['report.md'] });
    expect(page.tasks[0].room).toBeUndefined();
    const one = got(h.svc.teamTaskPage(lee, 'task-1'));
    const list = h.svc.teamTasks(lee);
    expect(list[0].withheld).toEqual(['billing']);
    const items = h.svc.library(lee, { documents: true });
    expect(items.find((x) => x.id === 'task:task-1')).toMatchObject({ withheld: ['billing'] });
    expect(text([page, one, list, items])).not.toContain('refund');
    const kept = { ok: false, error: expect.stringContaining('billing') };
    expect(h.svc.teamTaskFile(lee, 'task-1', 'report.md')).toMatchObject(kept);
    expect(h.svc.teamTaskZip(lee, 'task-1')).toMatchObject(kept);
    expect(h.svc.keepTeamFiles(lee, 'task-1', ['report.md'])).toMatchObject(kept);
    expect(h.svc.teamKnowledge(lee, 'team-1')).toMatchObject(kept);
    expect(h.svc.libraryItem(lee, 'document:task-1:report.md')).toMatchObject(kept);
    // RRW-docs-withheld-field-overclaim: a document's row says so too.
    expect(items.find((x) => x.id === 'document:task-1:report.md')).toMatchObject({ withheld: ['billing'] });
    expect(h.svc.library(pat, { documents: true }).find((x) => x.id === 'document:task-1:report.md')?.withheld).toBeUndefined();
    // On the repo, managing a member, or an admin: everything, as before.
    for (const who of [sam, pat, boss]) {
      const theirs = got(h.svc.teamPage(who, 'Payments crew'));
      expect(theirs.tasks[0].withheld).toBeUndefined();
      expect(theirs.tasks[0].pack?.summary).toContain('refund');
      expect(got(h.svc.teamTaskFile(who, 'task-1', 'report.md')).body).toContain('refund');
      expect(got(h.svc.teamKnowledge(who, 'team-1')).body).toContain('refund');
    }
    // Named in the team's own audience: they may brief it, so they read it.
    const named = harness(policy, { runs: [run, failed], journal, deps: depsFor({ ...closed, audience: { people: [LEE] } }) });
    expect(got(named.svc.teamPage(lee, 'Payments crew')).tasks[0].pack?.summary).toContain('refund');
  });

  // RRW-sec-team-exemption-single-manager-opens: one member's manager could
  // open the team to everyone, and with it another manager's worker's code.
  it('lets only the code-reading member’s manager, or an admin, open a team wider', () => {
    const helper: Worker = { ...reader, id: 'helper', name: 'Helper', projectPath: '/data/notes', manager: { name: 'Lee', slackUserId: LEE }, visibility: 'private' };
    const mixed = { ...team, whoCanBrief: 'managers', members: [...team.members, { workerId: 'helper', role: 'writer' }] };
    const h = harness(policy, { runs: [run, failed], journal, deps: depsFor(mixed), workers: [reader, helper] });
    saved.length = 0;
    const refused = { ok: false, error: expect.stringContaining('Reader reads a repo the org keeps to an audience') };
    expect(h.svc.updateTeamSettings(lee, 'team-1', { whoCanBrief: 'org' })).toMatchObject(refused);
    expect(h.svc.updateTeamSettings(lee, 'team-1', { audience: { people: ['U0ACMEZED'] } })).toMatchObject(refused);
    expect(saved).toEqual([]);
    // What doesn't open it wider is still theirs to change.
    expect(h.svc.updateTeamSettings(lee, 'team-1', { guidance: 'Be brief.' })).toMatchObject({ ok: true });
    expect(h.svc.updateTeamSettings(lee, 'team-1', { whoCanBrief: 'managers' })).toMatchObject({ ok: true });
    expect(h.svc.updateTeamSettings(pat, 'team-1', { whoCanBrief: 'org' })).toMatchObject({ ok: true });
    expect(h.svc.updateTeamSettings(boss, 'team-1', { audience: { people: [LEE] } })).toMatchObject({ ok: true });
    // Taking the audience off a team anyone may brief opens it to them all.
    const fenced = harness(policy, { runs: [run, failed], journal, deps: depsFor({ ...mixed, whoCanBrief: 'org', audience: { people: [LEE] } }), workers: [reader, helper] });
    expect(fenced.svc.updateTeamSettings(lee, 'team-1', { audience: null })).toMatchObject(refused);
    expect(fenced.svc.updateTeamSettings(pat, 'team-1', { audience: null })).toMatchObject({ ok: true });
    // Off a team only its managers brief, it opens nothing.
    const shut = harness(policy, { runs: [run, failed], journal, deps: depsFor({ ...mixed, audience: { people: [LEE] } }), workers: [reader, helper] });
    expect(shut.svc.updateTeamSettings(lee, 'team-1', { audience: null })).toMatchObject({ ok: true });
    // No audience on the repo: any member's manager, as before.
    const open = harness({}, { runs: [run, failed], journal, deps: depsFor(mixed), workers: [reader, helper] });
    expect(open.svc.updateTeamSettings(lee, 'team-1', { whoCanBrief: 'org' })).toMatchObject({ ok: true });
  });

  it('changes nothing where no repo has an audience', () => {
    const h = harness({}, { runs: [run, failed], journal, deps });
    expect(got(h.svc.workerRuns(lee, 'reader')).runs[1].result?.body).toContain('refund');
    expect(got(h.svc.workerDetail(lee, 'reader')).withheld).toBeUndefined();
    expect(got(h.svc.teamPage(lee, 'Payments crew')).tasks[0].pack?.summary).toContain('refund');
    expect(got(h.svc.libraryItem(lee, 'j1')).item.body).toContain('refund.ts');
    expect(h.svc.searchWork(lee, 'refund').length).toBe(2);
  });
});
