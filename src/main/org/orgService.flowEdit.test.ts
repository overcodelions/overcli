import { describe, expect, it, vi } from 'vitest';
import type { Flow, FlowStep } from '../../shared/flows/schema';
import type { Worker } from '../../shared/flows/worker';
import type { Backend } from '../../shared/types';
import { DEFAULT_ORG_POLICY, type OrgCaller } from '../../shared/org/policy';
import { OrgService } from './orgService';
import { serializeFlow } from '../../shared/flows/yaml';

const PAT = 'U0ACMEPAT';
const pat: OrgCaller = { slackUserId: PAT, name: 'Pat', admin: false };
const sam: OrgCaller = { slackUserId: 'U0ACMESAM', name: 'Sam', admin: false };
const admin: OrgCaller = { slackUserId: 'U0ACMEBOSS', name: 'Bo', admin: true };

function worker(id: string, over: Partial<Worker> = {}): Worker {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    jobDescription: 'Finds open tickets each morning and fixes the small ones.',
    projectPath: '/data/Workers',
    cadence: null,
    trust: 'probation',
    caps: { maxItemsPerShift: 1, runIn: 'worktree', allowExternalActions: false } as Worker['caps'],
    budgetUSDPerMonth: 20,
    heartbeatModel: 'claude-sonnet-5',
    heartbeatBackend: 'claude',
    flowIds: ['fix'],
    enabled: true,
    createdAt: 0,
    manager: { name: 'Pat', slackUserId: PAT },
    ...over,
  };
}

function modelFlow(id: string, participants: Array<{ backend: Backend; model: string; name: string }>): Flow {
  return {
    id,
    name: `Flow ${id}`,
    input: 'user_prompt',
    source: 'user',
    filePath: `/data/flows/${id}.yaml`,
    participants: participants.map((p, i) => ({ id: `p${i}`, kind: i === 0 ? 'primary' : 'reviewer', ...p })),
    steps: [{ id: 'step_1', participantId: 'p0', prompt: 'Do it.' }],
  } as unknown as Flow;
}

function harness(roster: Worker[], flows: Flow[], revise: (f: Flow, ask: string) => { ok: true; flow: Flow } | { ok: false; error: string } = (f) => ({ ok: true, flow: f }), healthy: Backend[] = ['claude']) {
  const workers = new Map(roster.map((w) => [w.id, w]));
  const library = new Map(flows.map((f) => [f.id, f]));
  const saved: Flow[] = [];
  const svc = new OrgService({
    workers: {
      roster: () => [...workers.values()],
      get: (id) => workers.get(id) ?? null,
      save: (w) => {
        workers.set(w.id, w);
        return { ok: true, worker: w };
      },
      setEnabled: () => ({ ok: true }),
      remove: () => ({ ok: true }),
      runErrand: async () => ({ ok: false, error: 'no' }),
      journalFor: () => [],
      spentThisMonth: () => new Map(),
      workerNames: () => [...workers.values()].map((w) => w.name),
    },
    runs: { listRuns: () => [], getRun: () => null, steerRun: () => ({ ok: true }), resumeRun: () => ({ ok: true }) },
    rejectRun: () => ({ ok: true }),
    policy: () => ({ ...DEFAULT_ORG_POLICY }),
    draft: async () => ({ ok: false, error: 'no' }),
    saveHire: () => ({ ok: false, error: 'no' }),
    hires: { list: () => [], save: () => {} },
    reviseFlow: async ({ flow, ask }) => revise(flow, ask),
    models: {
      flows: (ids) => ids.flatMap((id) => library.get(id) ?? []),
      save: (f) => {
        saved.push(f);
        library.set(f.id, f);
        return { ok: true };
      },
      healthy: async () => healthy,
    },
    audit: { append: () => {}, recent: () => [], all: () => [] },
    now: () => 0,
  });
  return { svc, workers, saved };
}

void modelFlow;

const step = (id: string, over: Partial<FlowStep> = {}): FlowStep => ({ id, participantId: 'primary', role: 'implementer', inputs: ['user_prompt'], tools: ['Read', 'Edit'], output: `${id}.md`, ...over });
const fix: Flow = {
  id: 'fix',
  name: 'Fix',
  input: 'user_prompt',
  participants: [{ id: 'primary', name: 'Claude', backend: 'claude', model: 'claude-sonnet-5-5', kind: 'primary' }],
  steps: [step('plan'), step('change')],
  source: 'user',
  filePath: '/data/flows/fix.yaml',
};
// The model's answer to "check it before you finish".
const addCheck = (f: Flow) => ({ ok: true as const, flow: { ...f, steps: [...f.steps, step('check')] } });

describe('how a worker works, changed by saying so', () => {
  it('shows its flows as steps, with who else runs them', () => {
    const res = harness([worker('triage'), worker('scout', { manager: { name: 'Sam', slackUserId: 'U0ACMESAM' } })], [fix]).svc.workerFlows(pat, 'Triage');
    expect(res).toMatchObject({ ok: true, canChange: true, flows: [{ id: 'fix', usual: true, sharedWith: ['Scout'], othersNotYours: ['Scout'], steps: [{ label: 'Plan' }, { label: 'Change' }] }] });
  });

  it('suggests without saving, then saves in place when nobody else runs it', async () => {
    const h = harness([worker('triage')], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it before you finish');
    if (!s.ok) throw new Error(s.error);
    expect(s.changes).toEqual(['Adds “Check” after “Change”.']);
    expect(h.saved).toHaveLength(0);
    const saved = h.svc.saveFlowEdit(pat, 'Triage', 'fix', s.yaml, false);
    expect(saved).toMatchObject({ ok: true, flowId: 'fix', copied: false });
    expect(h.saved[0].steps.map((x) => x.id)).toEqual(['plan', 'change', 'check']);
  });

  it('lets its manager move a step to another model from the editor, and saves it', () => {
    const two: Flow = { ...fix, participants: [...fix.participants, { id: 'big', name: 'Big', backend: 'claude', model: 'claude-opus-5-5', kind: 'primary' }] };
    const h = harness([worker('triage')], [two]);
    const yaml = serializeFlow({ ...two, steps: [step('plan', { participantId: 'big' }), step('change')] });
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', yaml, false)).toMatchObject({ ok: true, changes: ['“Plan” runs on Claude Opus 5.5 instead of Claude Sonnet 5.5.'] });
    expect(h.saved[0].steps[0].participantId).toBe('big');
    expect(h.svc.saveFlowEdit(sam, 'Triage', 'fix', yaml, false).ok).toBe(false);
  });

  it('undoes an applied step change from its suggestion, in one go', async () => {
    const h = harness([worker('triage')], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it before you finish');
    if (!s.ok) throw new Error(s.error);
    h.svc.saveFlowEdit(pat, 'Triage', 'fix', s.yaml, false);
    let reviews = [{ id: 'a', workerId: [...h.workers.keys()][0], at: 0, by: 'Pat', summary: '', looked: { runs: 0, answers: 0 }, suggestions: [{ id: 's1', area: 'flow', flowId: 'fix', title: 'T', why: '', change: 'C', runs: [], state: 'applied', appliedAt: 0 }] }];
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.reviews = { list: () => reviews, save: (r: typeof reviews) => (reviews = structuredClone(r)) };
    expect(h.svc.undoSuggestion(pat, 'Triage', 'a', 's1')).toEqual({ ok: true });
    expect(h.saved.at(-1)!.steps.map((x) => x.id)).toEqual(['plan', 'change']);
    expect(reviews[0].suggestions[0].state).toBe('dismissed');
  });

  it('gives it its own copy of a flow others run, unless told to change it for everyone', async () => {
    const h = harness([worker('triage'), worker('scout')], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it');
    if (!s.ok) throw new Error(s.error);
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', s.yaml, false)).toMatchObject({ ok: true, flowId: 'fix-triage', copied: true, said: expect.stringMatching(/^Saved as Triage's own copy, .* Scout keeps the original/) });
    expect(h.workers.get('triage')!.flowIds).toEqual(['fix-triage']);
    expect(h.workers.get('scout')!.flowIds).toEqual(['fix']);
    expect(h.saved[0]).toMatchObject({ id: 'fix-triage', name: 'Fix (Triage)' });
  });

  it('changes it for another manager’s worker only by an admin', async () => {
    const h = harness([worker('triage'), worker('scout', { manager: { name: 'Sam', slackUserId: 'U0ACMESAM' } })], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it');
    if (!s.ok) throw new Error(s.error);
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', s.yaml, true)).toEqual({ ok: false, error: expect.stringContaining('Scout runs it too') });
    expect(h.svc.saveFlowEdit(admin, 'Triage', 'fix', s.yaml, true)).toMatchObject({ ok: true, flowId: 'fix', copied: false, said: expect.stringContaining('Triage and Scout') });
  });

  it('won’t save a flow sent back with a tool it never had', () => {
    const h = harness([worker('triage')], [fix]);
    const wider = serializeFlow({ ...fix, steps: [step('plan', { tools: ['Read', 'Bash'] }), step('change')] });
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', wider, false)).toEqual({ ok: false, error: expect.stringContaining('Bash') });
    expect(h.saved).toHaveLength(0);
  });

  it('is for its manager', async () => {
    expect((await harness([worker('triage')], [fix], addCheck).svc.suggestFlow(sam, 'Triage', 'fix', 'check it')).ok).toBe(false);
    expect(harness([worker('triage')], [fix]).svc.workerFlows(sam, 'Triage').ok).toBe(false);
  });

  it('keeps the change in its history, and restoring puts the flow back', async () => {
    const h = harness([worker('triage'), worker('scout')], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it');
    if (!s.ok) throw new Error(s.error);
    h.svc.saveFlowEdit(pat, 'Triage', 'fix', s.yaml, false);
    const hist = h.svc.workerHistory(pat, 'Triage');
    if (!hist.ok) throw new Error(hist.error);
    expect(hist.versions.map((v) => v.changed[0])).toEqual(['how it works', 'how it works, as it was']);
    expect(hist.versions[0].flow?.steps.map((x) => x.label)).toEqual(['Plan', 'Change', 'Check']);
    expect(h.svc.restoreWorker(pat, 'Triage', hist.versions[1].id).ok).toBe(true);
    expect(h.workers.get('triage')!.flowIds).toEqual(['fix']);
  });
});

describe('a worker changed by saying so once: its job, how it works, or both', () => {
  const deps = (h: ReturnType<typeof harness>) => (h.svc as unknown as { deps: Record<string, unknown> }).deps;
  const shoot = (f: Flow): Flow => ({ ...f, steps: [...f.steps, step('screenshots', { tools: ['Read', 'mcp__test-systems__open_system', 'mcp__test-systems__browser_take_screenshot'] })] });

  it('routes one ask to the job and the flow, saving nothing until asked', async () => {
    const h = harness([worker('triage')], [fix]);
    deps(h).reviseWorker = async (a: { jobDescription: string; flow?: Flow }) => ({ ok: true, jobDescription: `${a.jobDescription} Takes screenshots of what it checks.`, flow: addCheck(a.flow!).flow, note: 'Both.' });
    const r = await h.svc.reviseWorker(pat, 'Triage', 'check it and take screenshots');
    if (!r.ok) throw new Error(r.error);
    expect(r.job).toContain('Takes screenshots');
    expect(r.flow).toMatchObject({ flowId: 'fix', changes: ['Adds “Check” after “Change”.'], sharedWith: [] });
    expect(h.saved).toHaveLength(0);
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', r.flow!.yaml, false)).toMatchObject({ ok: true });
  });

  it('names a tool the new flow needs that the worker lacks, instead of failing', async () => {
    const h = harness([worker('triage')], [fix]);
    deps(h).reviseWorker = async (a: { flow?: Flow }) => ({ ok: true, flow: shoot(a.flow!), note: 'Flow.' });
    const r = await h.svc.reviseWorker(pat, 'Triage', 'take screenshots with test-systems');
    if (!r.ok) throw new Error(r.error);
    expect(r.needsTools).toEqual(['test-systems']);
    expect(r.flowProblem).toContain('doesn’t have yet');
    expect(r.flow).toBeUndefined();
  });

  it('counts its role’s tools as its own', async () => {
    const h = harness([worker('triage', { role: 'QA' })], [fix]);
    deps(h).policy = () => ({ ...DEFAULT_ORG_POLICY, roles: [{ name: 'QA', job: 'Tests.', tools: ['test-systems'], budgetUSDPerMonth: 100 }] });
    deps(h).reviseWorker = async (a: { flow?: Flow }) => ({ ok: true, flow: shoot(a.flow!), note: 'Flow.' });
    const r = await h.svc.reviseWorker(pat, 'Triage', 'take screenshots with test-systems');
    if (!r.ok) throw new Error(r.error);
    expect(r.needsTools).toBeUndefined();
    expect(r.flow?.changes.join(' ')).toContain('Screenshots');
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', r.flow!.yaml, false)).toMatchObject({ ok: true });
  });

  it('is its manager’s to ask', async () => {
    const h = harness([worker('triage')], [fix]);
    deps(h).reviseWorker = async () => ({ ok: true, jobDescription: 'x', note: '' });
    expect((await h.svc.reviseWorker(sam, 'Triage', 'do more')).ok).toBe(false);
  });
});

describe('clearing a worker setting', () => {
  it('stays cleared when the store merges an edit onto what it has, as the worker engine does', () => {
    const h = harness([worker('triage', { visibility: 'org', audience: {}, reportsTo: 'boss' })], [fix]);
    const store = (h.svc as unknown as { deps: { workers: { save: (w: Worker) => unknown } } }).deps.workers;
    store.save = (w: Worker) => {
      const merged = { ...h.workers.get(w.id)!, ...w };
      h.workers.set(w.id, merged);
      return { ok: true, worker: merged };
    };
    expect(h.svc.update(admin, 'triage', { visibility: 'org', audience: null, reportsTo: null })).toMatchObject({ ok: true });
    expect(h.workers.get('triage')!.audience).toBeUndefined();
    expect(h.workers.get('triage')!.reportsTo).toBeUndefined();
  });
});

describe('planning model, by hand', () => {
  it('shows its model and its backend\u2019s choices, lets its manager pick one, and refuses one its backend lacks', () => {
    const h = harness([worker('triage', { heartbeatModel: 'claude-sonnet-5-5', heartbeatBackend: 'claude' })], [fix]);
    const before = h.svc.update(pat, 'triage', {});
    expect(before.ok && before.worker.planning).toMatchObject({ backend: 'claude', model: 'claude-sonnet-5-5', choices: expect.arrayContaining([{ backend: 'claude', id: 'claude-opus-5-5', tier: 'thinking', label: 'Claude Opus 5.5' }]) });
    // A list of workers names the model and leaves the choices to its own page.
    expect(h.svc.listWorkers(pat).find((w) => w.id === 'triage')?.planning).toEqual({ backend: 'claude', model: 'claude-sonnet-5-5' });
    const res = h.svc.update(pat, 'triage', { heartbeatModel: 'claude-opus-5-5' });
    expect(res.ok && res.worker.planning?.model).toBe('claude-opus-5-5');
    expect(h.svc.update(pat, 'triage', { heartbeatModel: 'gpt-6.2-sol' })).toMatchObject({ ok: false, error: expect.stringContaining('isn\u2019t a claude model') });
    const hist = h.svc.workerHistory(pat, 'Triage');
    if (!hist.ok) throw new Error(hist.error);
    expect(hist.versions[0].changed).toEqual(['its conversation model']);
  });

  it('keeps lifting it above the ceiling on its History, and says both in words in the decision log', () => {
    const h = harness([worker('triage', { heartbeatModel: 'claude-sonnet-5-5', heartbeatBackend: 'claude' })], [fix]);
    const said: string[] = [];
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.audit = { append: (e: { what: string }) => said.push(e.what), list: () => [] };
    expect(h.svc.update(admin, 'triage', { aboveModelCeiling: true, heartbeatModel: 'claude-opus-5-5' }).ok).toBe(true);
    const hist = h.svc.workerHistory(admin, 'Triage');
    if (!hist.ok) throw new Error(hist.error);
    expect(hist.versions[0].changed).toEqual(expect.arrayContaining(['its conversation model', 'the model limit']));
    expect(said.some((x) => x.includes('its conversation model to Claude Opus 5.5') && x.includes('let it use any model'))).toBe(true);
  });

  it('offers only the backends signed in here, and Ergo only where Bedrock is in reach', () => {
    const h = harness([worker('triage', { heartbeatModel: 'claude-sonnet-5-5', heartbeatBackend: 'claude' })], [fix]);
    const deps = (h.svc as unknown as { deps: Record<string, unknown> }).deps;
    const backendsOffered = () => {
      const r = h.svc.update(pat, 'triage', {});
      return [...new Set((r.ok && r.worker.planning?.choices || []).map((c) => c.backend))];
    };
    // Before the first sign-in check: its own backend only.
    expect(backendsOffered()).toEqual(['claude']);
    // Codex with no OpenAI sign-in, but Bedrock in reach: Ergo alone.
    vi.stubEnv('AWS_REGION', 'us-east-1');
    deps.models = { flows: () => [], save: () => ({ ok: true }), healthy: async () => ['claude'], healthyNow: () => ['claude'], codexBedrock: () => true };
    const bedrockOnly = h.svc.update(pat, 'triage', {});
    expect((bedrockOnly.ok && bedrockOnly.worker.planning?.choices || []).filter((c) => c.backend === 'codex').map((c) => c.id)).toEqual(['ergo-1.0']);
    vi.unstubAllEnvs();
    deps.models = { flows: () => [], save: () => ({ ok: true }), healthy: async () => ['claude', 'codex'], healthyNow: () => ['claude', 'codex'] };
    expect(backendsOffered()).toEqual(['claude', 'codex']);
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', '');
    vi.stubEnv('OVERCLI_BEDROCK_GATEWAY', '');
    try {
      const r = h.svc.update(pat, 'triage', {});
      expect((r.ok && r.worker.planning?.choices || []).map((c) => c.id)).not.toContain('ergo-1.0');
      vi.stubEnv('AWS_REGION', 'us-east-1');
      const r2 = h.svc.update(pat, 'triage', {});
      expect((r2.ok && r2.worker.planning?.choices || []).map((c) => c.id)).toContain('ergo-1.0');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('moves it to another backend with a model of that backend, and only then', () => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    const h = harness([worker('triage', { heartbeatModel: 'claude-sonnet-5-5', heartbeatBackend: 'claude' })], [fix]);
    const said: string[] = [];
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.audit = { append: (e: { what: string }) => said.push(e.what), list: () => [] };
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.models = { flows: () => [], save: () => ({ ok: true }), healthy: async () => ['claude', 'codex'], healthyNow: () => ['claude', 'codex'] };
    const before = h.svc.update(pat, 'triage', {});
    expect(before.ok && before.worker.planning?.choices).toEqual(expect.arrayContaining([{ backend: 'codex', id: 'ergo-1.0', tier: 'thinking', label: 'Amazon Ergo 1.0 (Codex, Bedrock)' }]));
    expect(h.svc.update(pat, 'triage', { heartbeatBackend: 'codex' })).toMatchObject({ ok: false, error: expect.stringContaining('Pick a model') });
    expect(h.svc.update(pat, 'triage', { heartbeatBackend: 'codex', heartbeatModel: 'claude-opus-5-5' })).toMatchObject({ ok: false, error: expect.stringContaining('isn\u2019t a codex model') });
    expect(h.workers.get('triage')).toMatchObject({ heartbeatBackend: 'claude', heartbeatModel: 'claude-sonnet-5-5' });
    const res = h.svc.update(pat, 'triage', { heartbeatBackend: 'codex', heartbeatModel: 'ergo-1.0' });
    expect(res.ok && res.worker.planning).toMatchObject({ backend: 'codex', model: 'ergo-1.0' });
    expect(h.workers.get('triage')).toMatchObject({ heartbeatBackend: 'codex', heartbeatModel: 'ergo-1.0' });
    expect(said.some((x) => x.includes('its conversation model to Amazon Ergo 1.0 (Codex, Bedrock)'))).toBe(true);
    const hist = h.svc.workerHistory(pat, 'Triage');
    if (!hist.ok) throw new Error(hist.error);
    expect(hist.versions[0].changed).toEqual(['its conversation model']);
    // Restore puts the backend back with the model.
    const back = h.svc.restoreWorker(pat, 'Triage', hist.versions[1].id);
    expect(back).toMatchObject({ ok: true });
    expect(h.workers.get('triage')).toMatchObject({ heartbeatBackend: 'claude', heartbeatModel: 'claude-sonnet-5-5' });
    vi.unstubAllEnvs();
  });
});

describe('org tuning, applied', () => {
  it('moves a worker planning on Opus to the fast model, says how to undo it, and Restore puts it back', () => {
    const h = harness([worker('triage', { heartbeatModel: 'claude-opus-5-5', heartbeatBackend: 'claude' })], [fix]);
    const turns = [1, 2, 3, 4].map((i) => ({ workerId: 'triage', kind: 'planning', costUSD: 1, at: Date.now() - i * 60_000 }));
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.turnCosts = () => turns;
    const t = h.svc.orgTuning(admin);
    if (!t.ok) throw new Error(t.error);
    const s = t.suggestions.find((x) => x.action.kind === 'planningModel')!;
    const done = h.svc.applyOrgTuning(admin, s.id);
    expect(done).toMatchObject({ ok: true, undo: expect.stringContaining('Triage\u2019s History') });
    expect(h.workers.get('triage')!.heartbeatModel).toBe('claude-sonnet-5-5');
    const hist = h.svc.workerHistory(admin, 'Triage');
    if (!hist.ok) throw new Error(hist.error);
    expect(hist.versions[0].changed).toEqual(['its conversation model']);
    expect(h.svc.restoreWorker(admin, 'Triage', hist.versions[1].id).ok).toBe(true);
    expect(h.workers.get('triage')!.heartbeatModel).toBe('claude-opus-5-5');
  });

  const refusedRun = (workerId: string) =>
    ({ id: `r-${workerId}`, workerId, flowId: 'fix', createdAt: 0, attempts: [], refusedTools: ['mcp__test-systems__open_system'], flowSnapshot: fix, state: { kind: 'done', success: true } }) as unknown as Flow;

  it('is for admins, gives the refused tool, and then the suggestion is gone', () => {
    const h = harness([worker('triage')], [fix]);
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.runs = { listRuns: () => [refusedRun('triage')], getRun: () => null };
    expect(h.svc.orgTuning(pat).ok).toBe(false);
    const t = h.svc.orgTuning(admin);
    if (!t.ok) throw new Error(t.error);
    expect(t.suggestions.map((s) => s.id)).toEqual(['give:test-systems']);
    expect(h.svc.applyOrgTuning(admin, 'give:test-systems')).toMatchObject({ ok: true, done: 'Give test-systems to Triage' });
    expect(h.workers.get('triage')!.mcpServers).toContain('test-systems');
    const after = h.svc.orgTuning(admin);
    expect(after.ok && after.suggestions).toEqual([]);
    expect(h.svc.applyOrgTuning(admin, 'give:test-systems').ok).toBe(false);
  });

  it('shares a worker with people who keep asking for it, keeping who it was open to, and then the suggestion is gone', () => {
    const h = harness([worker('triage', { visibility: 'org', audience: { people: ['U0KEEP'] } })], [fix]);
    const asks = [1, 2].map((i) => ({ workerId: 'triage', user: 'U0EMM', by: 'Emm', at: Date.now() - i * 1000 }));
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.missedAsks = () => asks;
    const t = h.svc.orgTuning(admin);
    if (!t.ok) throw new Error(t.error);
    const s = t.suggestions.find((x) => x.action.kind === 'shareWorker')!;
    expect(s.title).toBe('Share Triage with Emm');
    expect(h.svc.applyOrgTuning(admin, s.id)).toMatchObject({ ok: true });
    expect(h.workers.get('triage')!.audience).toEqual({ people: ['U0KEEP', 'U0EMM'] });
    const after = h.svc.orgTuning(admin);
    expect(after.ok && after.suggestions.filter((x) => x.action.kind === 'shareWorker')).toEqual([]);
  });
});

describe('a drafted flow change, saved by its id', () => {
  it('saves and tries the draft without the flow being sent back', async () => {
    const h = harness([worker('triage')], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it before you finish');
    if (!s.ok) throw new Error(s.error);
    const d = h.svc.flowDraft(pat, 'Triage', 'fix', s.draftId);
    expect(d).toEqual({ ok: true, yaml: s.yaml });
    if (!d.ok) return;
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', d.yaml, false)).toMatchObject({ ok: true });
    expect(h.saved[0].steps.map((x) => x.id)).toEqual(['plan', 'change', 'check']);
  });

  it('is only for the worker, flow and people it was drafted for', async () => {
    const h = harness([worker('triage'), worker('scout')], [fix], addCheck);
    const s = await h.svc.suggestFlow(pat, 'Triage', 'fix', 'check it before you finish');
    if (!s.ok) throw new Error(s.error);
    expect(h.svc.flowDraft(pat, 'Scout', 'fix', s.draftId).ok).toBe(false);
    expect(h.svc.flowDraft(pat, 'Triage', 'other', s.draftId).ok).toBe(false);
    expect(h.svc.flowDraft(sam, 'Triage', 'fix', s.draftId).ok).toBe(false);
    expect(h.svc.flowDraft(pat, 'Triage', 'fix', 'nope').ok).toBe(false);
  });
});

describe('a shell command the org grants, in a changed flow', () => {
  const gitLog = 'Bash(git -C /data/repos/* log:*)';
  const yaml = serializeFlow({ ...fix, steps: [step('plan', { tools: ['Read', gitLog] }), step('change')] });

  it('needs the org to grant it before its manager can save it', () => {
    const h = harness([worker('triage')], [fix]);
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', yaml, false).ok).toBe(false);
    (h.svc as unknown as { deps: Record<string, unknown> }).deps.policy = () => ({ ...DEFAULT_ORG_POLICY, workerAccess: { level: 'shell', commands: ['git -C /data/repos/* log'] } });
    expect(h.svc.saveFlowEdit(pat, 'Triage', 'fix', yaml, false)).toMatchObject({ ok: true });
  });

  it('is an admin’s to add without an org grant', () => {
    const h = harness([worker('triage')], [fix]);
    expect(h.svc.saveFlowEdit(admin, 'Triage', 'fix', yaml, false)).toMatchObject({ ok: true });
  });
});
