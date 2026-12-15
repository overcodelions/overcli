import { describe, expect, it } from 'vitest';
import type { OrgCaller } from '../../shared/org/policy';
import type { ProcessPerson, ProcessState } from '../../shared/org/process';
import { ProcessService, type ProcessTaskLook } from './processes';

const owner: OrgCaller = { name: 'Pat', slackUserId: 'U0PAT', admin: false };
const lead: ProcessPerson = { name: 'Dana', slackUserId: 'U0DANA' };
const judge: OrgCaller = { name: 'Sam', slackUserId: 'U0SAM', admin: false };
const someone: OrgCaller = { name: 'Riley', slackUserId: 'U0RILEY', admin: false };

function harness() {
  let state: ProcessState = { processes: [], items: [] };
  const tasks = new Map<string, ProcessTaskLook>();
  const briefs: Array<{ teamId: string; text: string; by: string; taskId: string; code?: { projectPath: string; startFrom?: string }; thread?: { channel: string; threadTs: string } }> = [];
  const told: Array<{ to: string; text: string; decide: boolean; thread?: string }> = [];
  const cancelled: string[] = [];
  const asked: Array<{ workerId: string; text: string; by: string; askId: string; trusted: boolean; conversation?: string }> = [];
  const cancelledAsks: string[] = [];
  let loads = 0;
  let n = 0;
  const clock = { at: 1000 };
  const svc = new ProcessService({
    store: { load: () => (loads++, structuredClone(state)), save: (s) => { state = structuredClone(s); } },
    teams: () => [
      { id: 't-product', name: 'Product', owner: lead },
      { id: 't-build', name: 'Build', owner: { name: 'Lee', slackUserId: 'U0LEE' } },
    ],
    task: (id) => tasks.get(id) ?? null,
    brief: (teamId, text, by, code, thread) => {
      const taskId = `task-${++n}`;
      briefs.push({ teamId, text, by: by.name, taskId, ...(code ? { code } : {}), ...(thread ? { thread } : {}) });
      tasks.set(taskId, { status: 'planning' });
      return { ok: true, taskId };
    },
    readFile: (taskId, name) => `contents of ${name} from ${taskId}`,
    workers: () => [
      { id: 'w-scribe', name: 'Scribe', owner: { name: 'Lee', slackUserId: 'U0LEE' } },
      { id: 'w-ledger', name: 'Ledger', owner: { name: 'Lee', slackUserId: 'U0LEE' } },
    ],
    // Lee manages both; the Ledger is private to Lee.
    workerAccess: (c, id) => (c.admin || c.slackUserId === 'U0LEE' ? 'manage' : id === 'w-ledger' ? null : 'see'),
    askWorker: (workerId, text, by, trusted, conversation) => {
      const askId = `ask-${++n}`;
      asked.push({ workerId, text, by: by.name, askId, trusted, ...(conversation ? { conversation } : {}) });
      tasks.set(askId, { status: 'running' });
      return { ok: true, askId };
    },
    workerTask: (id) => tasks.get(id) ?? null,
    cancelTask: (id) => cancelled.push(id),
    cancelAsk: (id) => cancelledAsks.push(id),
    isAdmin: (c) => c.admin,
    groupMembers: (id) => (id === 'team:Product leads' ? [{ name: 'Sam', slackUserId: 'U0SAM' }, { name: 'Ana', slackUserId: 'U0ANA' }] : []),
    notify: (to, text, decide, thread) => told.push({ to: to.name, text, decide: !!decide, ...(thread ? { thread: `${thread.channel}:${thread.threadTs}` } : {}) }),
    decided: (_item, _stage, text, final) => told.push({ to: final ? 'decided' : 'vote', text, decide: false }),
    log: () => {},
    now: () => clock.at + n,
  });
  const make = () =>
    svc.save(owner, { access: { who: 'everyone' },
      name: 'Idea to launch',
      stages: [
        { id: 'prfaq', name: 'PRFAQ', kind: 'team', teamId: 't-product', ask: 'Write the PR/FAQ and define the MLP.' },
        { id: 'validate', name: 'Validate', kind: 'people', approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }] },
        { id: 'build', name: 'Develop', kind: 'team', teamId: 't-build' },
      ],
    });
  return { svc, tasks, briefs, asked, told, cancelled, cancelledAsks, make, clock, state: () => state, loads: () => loads };
}

describe('processes', () => {
  it('works in the channel thread it came from, at every team stage', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const thread = { channel: 'C0ACME', threadTs: '100.1' };
    const sub = h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Let customers export reports to CSV', source: 'slack', slackThread: thread });
    if (!sub.ok) throw new Error(sub.error);
    expect(h.briefs[0].thread).toEqual(thread);
    expect(h.state().items[0].slackThread).toEqual(thread);
    const quiet = h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Something from a DM', source: 'slack' });
    if (!quiet.ok) throw new Error(quiet.error);
    expect(h.briefs[1].thread).toBeUndefined();
  });

  it('hands on what was agreed after the pack was written, when the pack doesn’t have it', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Let customers export reports to CSV', source: 'slack' });
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'The brief.', files: ['pack/BRIEF.md'] }, discussed: true });
    h.svc.poll();
    expect(h.state().items[0].artifacts[0].files).toEqual(['pack/BRIEF.md', 'conversation.md']);
  });

  it('hands on the pack alone when it already has what was said', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Let customers export reports to CSV', source: 'slack' });
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'The brief.', files: ['pack/BRIEF.md'] } });
    h.svc.poll();
    expect(h.state().items[0].artifacts[0].files).toEqual(['pack/BRIEF.md']);
  });

  it('follows a retried task', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Let customers export reports to CSV', source: 'slack' });
    h.tasks.set('task-1', { status: 'failed', error: 'Its pack fell short.' });
    h.svc.poll();
    expect(h.state().items[0].blocked).toBeDefined();
    const notices = h.told.length;
    h.tasks.set('task-1', { id: 'task-9', status: 'running' });
    h.svc.poll();
    expect(h.state().items[0].taskId).toBe('task-9');
    expect(h.state().items[0].blocked).toBeUndefined();
    expect(h.state().items[0].stageNote).toBe('Working');
    h.tasks.set('task-1', { id: 'task-9', status: 'failed', error: 'Its pack fell short.' });
    h.svc.poll();
    expect(h.state().items[0].blocked).toBeDefined();
    expect(h.told.length).toBeGreaterThan(notices);
  });

  it('moves an item through team and people stages, handing each pack on', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Let customers export reports to CSV', source: 'slack' });
    if (!sub.ok) throw new Error(sub.error);

    // Stage 1: briefed as the team's lead, with the stage's ask and the request.
    expect(h.briefs[0]).toMatchObject({ teamId: 't-product', by: 'Dana' });
    expect(h.briefs[0].text).toContain('Write the PR/FAQ and define the MLP.');
    expect(h.briefs[0].text).toContain('Let customers export reports to CSV');
    expect(h.told.some((t) => t.to === 'Riley' && t.text.includes('now at *PRFAQ*'))).toBe(true);

    h.tasks.set('task-1', { status: 'review' });
    h.svc.poll();
    expect(h.state().items[0].stageNote).toBe('Pack waiting on Dana’s sign-off');
    // The pack waits on Dana, the stage's owner, and nobody else.
    const dana = h.svc.get({ name: 'Dana', slackUserId: 'U0DANA', admin: false }, made.process.id);
    const riley = h.svc.get(someone, made.process.id);
    if (!dana.ok || !riley.ok) throw new Error('get');
    expect(dana.items[0]).toMatchObject({ ownerTurn: 'pack', yourTurn: true, waitsOn: 'Dana' });
    expect(riley.items[0]).toMatchObject({ yourTurn: false, waitsOn: 'Dana' });
    expect(h.svc.waitingOn({ name: 'Dana', slackUserId: 'U0DANA' }).map((w) => w.stage)).toEqual(['PRFAQ']);

    h.tasks.set('task-1', { status: 'done', title: 'CSV export PR/FAQ', pack: { summary: 'Customers want CSV.', files: ['pack/PRFAQ.md'] } });
    h.svc.poll();
    const atValidate = h.state().items[0];
    expect(atValidate.stageIndex).toBe(1);
    expect(atValidate.artifacts[0]).toMatchObject({ stageName: 'PRFAQ', title: 'CSV export PR/FAQ' });
    expect(atValidate.ownerTurn).toBeUndefined();
    // Anyone who can see the item opens what a stage handed on, and only that.
    expect(h.svc.artifactFile(someone, atValidate.id, 'task-1', 'pack/PRFAQ.md')).toMatchObject({ ok: true, body: 'contents of pack/PRFAQ.md from task-1' });
    expect(h.svc.artifactFile(someone, atValidate.id, 'task-1', 'secrets.md').ok).toBe(false);
    expect(h.told.find((t) => t.to === 'Sam')).toMatchObject({ decide: true });

    // Only the people deciding (or the owner) approve.
    expect(h.svc.act(someone, atValidate.id, 'approve').ok).toBe(false);
    expect(h.svc.act(judge, atValidate.id, 'approve').ok).toBe(true);

    // Stage 3 gets the earlier pack, files and all.
    expect(h.briefs[1]).toMatchObject({ teamId: 't-build', by: 'Lee' });
    expect(h.briefs[1].text).toContain('## PRFAQ: CSV export PR/FAQ');
    expect(h.briefs[1].text).toContain('contents of pack/PRFAQ.md from task-1');

    h.tasks.set('task-2', { status: 'done', pack: { summary: 'Shipped.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0].status).toBe('done');
    expect(h.told.some((t) => t.to === 'Riley' && t.text.includes('made it through'))).toBe(true);
  });

  it('sends back with a note the earlier team is briefed with', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Dark mode', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Draft', files: [] } });
    h.svc.poll();
    expect(h.svc.act(judge, sub.item.id, 'sendBack').ok).toBe(false);
    expect(h.svc.act(judge, sub.item.id, 'sendBack', { note: 'Size the market first.' }).ok).toBe(true);
    expect(h.state().items[0].stageIndex).toBe(0);
    expect(h.briefs[1].text).toContain('sent back to this stage by Sam, who said:\nSize the market first.');

    // From further on, the owner picks which earlier stage it goes back to.
    h.tasks.set('task-2', { status: 'done', pack: { summary: 'Sized', files: [] } });
    h.svc.poll();
    expect(h.svc.act(judge, sub.item.id, 'approve').ok).toBe(true);
    expect(h.state().items[0].stageIndex).toBe(2);
    expect(h.svc.act(owner, sub.item.id, 'sendBack', { note: 'Start over.', stageIndex: 0 }).ok).toBe(true);
    expect(h.state().items[0].stageIndex).toBe(0);
  });

  it('says when a team stage is stuck, once, and lets an owner start it again', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Dark mode', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'failed', error: 'out of budget' });
    h.svc.poll();
    h.svc.poll();
    expect(h.state().items[0].blocked).toContain('out of budget');
    expect(h.told.filter((t) => t.text.includes('is stuck')).length).toBe(2); // Dana and Pat, once each
    expect(h.svc.act(someone, sub.item.id, 'retry').ok).toBe(false);
    expect(h.svc.act({ name: 'Dana', slackUserId: 'U0DANA', admin: false }, sub.item.id, 'retry').ok).toBe(true);
    expect(h.cancelled).toEqual(['task-1']);
    expect(h.state().items[0].blocked).toBeUndefined();
  });

  it('only lets the owner or an admin change a process, and checks its stages', () => {
    const h = harness();
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'X', stages: [{ id: 'a', name: 'Build', kind: 'team', teamId: 'nope' }] })).toMatchObject({ ok: false, error: expect.stringContaining('gone') });
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'X', stages: [{ id: 'a', name: 'Decide', kind: 'people', approvers: [] }] })).toMatchObject({ ok: false, error: expect.stringContaining('who decides') });
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    expect(h.svc.save(someone, { access: { who: 'everyone' }, id: made.process.id, name: 'Mine now', stages: made.process.stages }).ok).toBe(false);
    expect(h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, id: made.process.id, name: 'Renamed', stages: made.process.stages }).ok).toBe(true);
  });

  it('keeps a short name unique, through an edit that leaves it out, and clears it when emptied', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const stages = made.process.stages;
    expect(h.svc.save(owner, { id: made.process.id, name: made.process.name, shortName: ' LRB ', stages })).toMatchObject({ ok: true, process: { shortName: 'lrb' } });
    expect(h.svc.find('lrb')?.id).toBe(made.process.id);
    expect(h.svc.save(owner, { id: made.process.id, name: 'Renamed', stages })).toMatchObject({ ok: true, process: { shortName: 'lrb' } });
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'Another', shortName: 'lrb', stages })).toMatchObject({ ok: false, error: expect.stringContaining('already goes by') });
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'Another', shortName: 'bug', stages })).toMatchObject({ ok: false, error: expect.stringContaining('too common') });
    const cleared = h.svc.save(owner, { id: made.process.id, name: 'Renamed', shortName: '', stages });
    expect(cleared.ok && cleared.process.shortName).toBeUndefined();
  });

  it('goes by its initials until someone sets a short name', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const renamed = h.svc.save(owner, { id: made.process.id, name: 'Launch review board', stages: made.process.stages });
    expect(renamed.ok && renamed.process.shortName).toBeUndefined();
    expect(h.svc.list(owner)[0]).toMatchObject({ shortName: 'lrb', shortNameAuto: true });
    expect(h.svc.find('lrb')?.id).toBe(made.process.id);
    h.svc.save(owner, { id: made.process.id, name: 'Launch review board', shortName: 'dual', stages: made.process.stages });
    expect(h.svc.list(owner)[0].shortName).toBe('dual');
    expect(h.svc.list(owner)[0].shortNameAuto).toBeUndefined();
  });

  it('refuses a short name that is an older process\'s initials', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    h.svc.save(owner, { id: made.process.id, name: 'Dual-track product delivery', stages: made.process.stages });
    expect(h.svc.find('dtpd')?.id).toBe(made.process.id);
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'Another', shortName: 'DTPD', stages: made.process.stages })).toMatchObject({ ok: false, error: expect.stringContaining('already goes by "dtpd"') });
    expect(h.svc.find('dtpd')?.id).toBe(made.process.id);
  });

  it('lets one worker take a stage, handing its answer on', () => {
    const h = harness();
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'Notes', stages: [{ id: 'w', name: 'Write notes', kind: 'worker' }] })).toMatchObject({ ok: false, error: 'Pick the worker for Write notes.' });
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Release notes',
      stages: [
        { id: 'w', name: 'Write notes', kind: 'worker', workerId: 'w-scribe', ask: 'Draft the release notes.' },
        { id: 't', name: 'Publish', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Notes for 4.2', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    // Nobody here manages the Scribe: it's asked as a proposal, from Riley.
    expect(h.asked[0]).toMatchObject({ workerId: 'w-scribe', by: 'Riley', trusted: false });
    expect(h.asked[0].text).toContain('Do this stage yourself.');
    h.tasks.set(h.asked[0].askId, { status: 'done', title: 'Scribe', pack: { summary: 'Here are the notes.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0].stageIndex).toBe(1);
    expect(h.briefs[0].text).toContain('## Write notes: Scribe\nHere are the notes.');
  });

  it('stops a worker stage that asks for an OK, and goes ahead once its manager approves', () => {
    const h = harness();
    const lee: OrgCaller = { name: 'Lee', slackUserId: 'U0LEE', admin: false };
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Insight to delivery',
      stages: [
        { id: 'w', name: 'Insight to Delivery', kind: 'worker', workerId: 'w-scribe', ask: 'Find or create the ticket.' },
        { id: 't', name: 'Build It', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit(someone, made.process.id, { brief: 'Publish All for plugins', source: 'slack' });
    if (!sub.ok) throw new Error(sub.error);
    expect(h.asked[0]).toMatchObject({ trusted: false, by: 'Riley' });
    expect(h.asked[0].text).toContain('If something needs an OK before you do it, say so and stop');
    const proposal = 'I propose creating one ENG ticket. I haven\'t created it yet because I need your approval first.';
    h.tasks.set(h.asked[0].askId, { status: 'waiting', waiting: 'it asks for an OK', asksApproval: proposal });
    h.svc.poll();
    const waiting = h.state().items[0];
    // Not handed on as if it were the work: it waits for the stage's owner.
    expect(waiting).toMatchObject({ stageIndex: 0, ownerTurn: 'approval', proposal });
    expect(h.told.filter((t) => t.to === 'Lee' && t.decide)).toHaveLength(1);
    h.svc.poll();
    expect(h.told.filter((t) => t.to === 'Lee' && t.decide)).toHaveLength(1);
    // The one who put it in doesn't OK it; the owner of the process can't
    // either, not managing the worker.
    expect(h.svc.act(someone, waiting.id, 'approve')).toMatchObject({ ok: false });
    expect(h.svc.act(owner, waiting.id, 'approve')).toMatchObject({ ok: false, error: expect.stringContaining('Lee') });
    const ok = h.svc.act(lee, waiting.id, 'approve', { note: 'Put it under the Platform team.', stageId: 'w' });
    expect(ok).toMatchObject({ ok: true, item: { stageIndex: 0 } });
    expect(h.state().items[0].ownerTurn).toBeUndefined();
    expect(h.state().items[0].approval).toBeUndefined();
    // Asked again, as from Lee, told to go ahead with what it proposed.
    expect(h.asked[1]).toMatchObject({ workerId: 'w-scribe', by: 'Lee', trusted: true });
    expect(h.asked[1].text).toContain('Lee approved what you proposed for this stage. Go ahead and do it now');
    expect(h.asked[1].text).toContain('one ENG ticket');
    expect(h.asked[1].text).toContain('Lee added: Put it under the Platform team.');
    h.tasks.set(h.asked[1].askId, { status: 'done', title: 'Scribe', pack: { summary: 'Created ENG-7400.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0].stageIndex).toBe(1);
    expect(h.briefs[0].text).toContain('Created ENG-7400.');
  });

  it('sends a worker waiting for an OK back to itself with what to change', () => {
    const h = harness();
    const lee: OrgCaller = { name: 'Lee', slackUserId: 'U0LEE', admin: false };
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Two step',
      stages: [
        { id: 't', name: 'Plan', kind: 'team', teamId: 't-product' },
        { id: 'w', name: 'Ticket', kind: 'worker', workerId: 'w-scribe' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit(someone, made.process.id, { brief: 'Dark mode', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Plan', files: [] } });
    h.svc.poll();
    h.tasks.set(h.asked[0].askId, { status: 'waiting', asksApproval: 'Shall I create the ticket in OPS?' });
    h.svc.poll();
    const res = h.svc.act(lee, h.state().items[0].id, 'sendBack', { note: 'Use ENG, not OPS.' });
    expect(res).toMatchObject({ ok: true, item: { stageIndex: 1 } });
    expect(h.asked[1].text).toContain('Use ENG, not OPS.');
    expect(h.state().items[0].proposal).toBeUndefined();
  });

  it('lists items that finished since a time, newest first, for those who can see them', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const a = h.svc.submit(someone, made.process.id, { title: 'Dark mode', brief: 'Dark mode', source: 'console' });
    const b = h.svc.submit(someone, made.process.id, { title: 'Exports', brief: 'Exports', source: 'console' });
    if (!a.ok || !b.ok) throw new Error('submit');
    const since = h.clock.at;
    expect(h.svc.act(owner, a.item.id, 'stop').ok).toBe(true);
    expect(h.svc.finishedSince(owner, since)).toMatchObject([{ title: 'Dark mode', status: 'stopped', process: 'Idea to launch', stageName: 'PRFAQ' }]);
    expect(h.svc.finishedSince(owner, Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it('reports in the thread it came from, and takes replies there: an OK, then a finished item sent back to work', () => {
    const h = harness();
    const lee: OrgCaller = { name: 'Lee', slackUserId: 'U0LEE', admin: false };
    const made = h.svc.save(lee, { access: { who: 'everyone' },
      name: 'Insight to delivery',
      stages: [
        { id: 'w', name: 'Insight', kind: 'worker', workerId: 'w-scribe' },
        { id: 'b', name: 'Build It', kind: 'worker', workerId: 'w-ledger' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const thread = { channel: 'D0LEE', threadTs: '111.1' };
    const sub = h.svc.submit({ name: 'Lee', slackUserId: 'U0LEE' }, made.process.id, { brief: 'Publish All for plugins', source: 'slack', updatesThread: thread });
    if (!sub.ok) throw new Error(sub.error);
    const id = sub.item.id;
    // The worker keeps one conversation in the thread; Lee hears there.
    expect(h.asked[0]).toMatchObject({ conversation: 'slack:D0LEE:111.1', trusted: true });
    expect(h.told.find((t) => t.to === 'Lee' && t.text.includes('is now at *Insight*'))?.thread).toBe('D0LEE:111.1');
    h.tasks.set(h.asked[0].askId, { status: 'done', title: 'Scribe', pack: { summary: 'Found ENG-7533.', files: [] } });
    h.svc.poll();
    expect(h.told.find((t) => t.text.startsWith('*Insight* · Scribe handed on:'))).toMatchObject({ to: 'Lee', thread: 'D0LEE:111.1' });
    // Build It stops for an OK: asked in the thread, and "go ahead" gives it.
    h.tasks.set(h.asked[1].askId, { status: 'waiting', asksApproval: 'Shall I start building ENG-7533?' });
    h.svc.poll();
    expect(h.told.find((t) => t.decide && t.to === 'Lee')?.thread).toBe('D0LEE:111.1');
    expect(h.svc.reply(lee, id, 'go ahead')).toMatchObject({ ok: true, said: expect.stringContaining('Approved') });
    expect(h.asked[2]).toMatchObject({ workerId: 'w-ledger', trusted: true, conversation: 'slack:D0LEE:111.1' });
    // Said while it works: a note, nothing restarted.
    expect(h.svc.reply(lee, id, 'remember the EU region too')).toMatchObject({ ok: true, said: expect.stringContaining('Noted') });
    expect(h.asked).toHaveLength(3);
    h.tasks.set(h.asked[2].askId, { status: 'done', title: 'Ledger', pack: { summary: 'PR opened.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0].status).toBe('done');
    expect(h.told.find((t) => t.text.includes('made it through'))?.text).toContain('goes back to *Build It*');
    // A thanks is just that.
    expect(h.svc.reply(lee, id, 'thanks!')).toMatchObject({ ok: true, said: expect.stringContaining('Glad') });
    expect(h.state().items[0].status).toBe('done');
    // "Looks good but the build fails": back to its last stage, with the words.
    const back = h.svc.reply(lee, id, 'Triage looks good but the build is failing, some fixes are needed');
    expect(back).toMatchObject({ ok: true, said: expect.stringContaining('Back to *Build It*') });
    expect(h.state().items[0]).toMatchObject({ status: 'active', stageIndex: 1 });
    expect(h.asked[3].workerId).toBe('w-ledger');
    expect(h.asked[3].text).toContain('the build is failing, some fixes are needed');
    expect(h.state().items[0].finishedAt).toBeUndefined();
  });

  it('records a reply from someone who can’t give the OK as a note, not a refusal', () => {
    const h = harness();
    const lee: OrgCaller = { name: 'Lee', slackUserId: 'U0LEE', admin: false };
    const pat: OrgCaller = { name: 'Pat', slackUserId: 'U0PAT', admin: false };
    const made = h.svc.save(lee, { access: { who: 'everyone' }, name: 'One step', stages: [{ id: 'b', name: 'Build It', kind: 'worker', workerId: 'w-ledger' }] });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit(pat, made.process.id, { brief: 'Publish All for plugins', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set(h.asked[0].askId, { status: 'waiting', asksApproval: 'Shall I start building?' });
    h.svc.poll();
    expect(h.state().items[0]).toMatchObject({ ownerTurn: 'approval' });
    expect(h.svc.reply(pat, sub.item.id, 'please also cover the EU region')).toMatchObject({ ok: true, said: expect.stringContaining('Noted') });
    expect(h.state().items[0]).toMatchObject({ status: 'active', stageIndex: 0, ownerTurn: 'approval' });
    expect(h.state().items[0].history.some((e) => e.kind === 'note' && e.note === 'please also cover the EU region')).toBe(true);
    // The person who decides still gives the OK by replying.
    expect(h.svc.reply(lee, sub.item.id, 'go ahead')).toMatchObject({ ok: true, said: expect.stringContaining('Approved') });
  });

  it('sends a finished item back to the stage the reply names, and only for those it concerns', () => {
    const h = harness();
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Two step',
      stages: [
        { id: 'w', name: 'Write notes', kind: 'worker', workerId: 'w-scribe' },
        { id: 't', name: 'Publish', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit(someone, made.process.id, { brief: 'Notes for 4.2', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    expect(h.svc.act(owner, sub.item.id, 'stop').ok).toBe(true);
    expect(h.svc.reopen(judge, sub.item.id, 'redo it')).toMatchObject({ ok: false });
    const res = h.svc.reopen(someone, sub.item.id, 'Scribe missed the API changes');
    expect(res).toMatchObject({ ok: true, item: { status: 'active', stageIndex: 0 } });
  });

  it('lets a group decide: everyone in it is asked, and any one of them can approve', () => {
    const h = harness();
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Approvals',
      stages: [
        { id: 'p', name: 'Plan', kind: 'team', teamId: 't-product' },
        { id: 'ok', name: 'Approve', kind: 'people', approvers: [], approverGroups: [{ id: 'team:Product leads', name: 'Product leads' }] },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Dark mode', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Plan', files: [] } });
    h.svc.poll();
    expect(h.told.filter((t) => t.decide).map((t) => t.to)).toEqual(['Sam', 'Ana']);
    // Who decides is said to those who see the whole process, not to Riley,
    // who sees it as an outline (and so without its approvers).
    expect(h.state().items[0].stageNote).toBe('Waiting for a decision');
    const ana = h.svc.get({ name: 'Ana', slackUserId: 'U0ANA', admin: false }, made.process.id);
    const riley = h.svc.get({ name: 'Riley', admin: false }, made.process.id);
    if (!ana.ok || !riley.ok) throw new Error('get');
    expect(ana.items[0].waitsOn).toBe('Product leads');
    expect(riley.items[0].waitsOn).toBe('its approvers');
    expect(h.told.find((t) => t.to === 'Riley' && t.text.includes('now at *Approve*'))?.text).toContain('waiting on its approvers to decide');
    const refused = h.svc.act({ name: 'Riley', admin: false }, sub.item.id, 'approve');
    expect(refused.ok ? '' : refused.error).not.toContain('Product leads');
    expect(h.svc.waitingOn({ name: 'Ana', slackUserId: 'U0ANA' })).toHaveLength(1);
    expect(h.svc.act({ name: 'Ana', slackUserId: 'U0ANA', admin: false }, sub.item.id, 'approve').ok).toBe(true);
  });

  it('waits for enough approvals when a decision needs more than one, and lets anyone send it back at once', () => {
    const h = harness();
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'X', stages: [{ id: 'ok', name: 'Approve', kind: 'people', approvers: [{ name: 'Sam' }], needs: 2 }] })).toMatchObject({ ok: false, error: expect.stringContaining('needs 2 approvals but only 1') });
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Two keys',
      stages: [
        { id: 'p', name: 'Plan', kind: 'team', teamId: 't-product' },
        { id: 'ok', name: 'Approve', kind: 'people', approvers: [], approverGroups: [{ id: 'team:Product leads', name: 'Product leads' }], needs: 'all' },
        { id: 'b', name: 'Build', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Dark mode', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Plan', files: [] } });
    h.svc.poll();
    const sam = { name: 'Sam', slackUserId: 'U0SAM', admin: false };
    const ana = { name: 'Ana', slackUserId: 'U0ANA', admin: false };
    expect(h.svc.act(sam, sub.item.id, 'approve').ok).toBe(true);
    expect(h.state().items[0]).toMatchObject({ stageIndex: 1, stageNote: '1 of 2 approved, waiting on 1 more' });
    expect(h.svc.act(sam, sub.item.id, 'approve')).toMatchObject({ ok: false, error: 'You already approved this.' });
    expect(h.svc.waitingOn(sam)).toHaveLength(0);
    expect(h.svc.waitingOn(ana)).toHaveLength(1);
    expect(h.svc.act(ana, sub.item.id, 'approve').ok).toBe(true);
    expect(h.state().items[0].stageIndex).toBe(2);
    expect(h.state().items[0].votes).toBeUndefined();
    expect(h.told.filter((t) => t.to === 'decided').map((t) => t.text)).toEqual(['Approved by Sam, Ana.']);

    // Back at the decision, one send back is enough.
    expect(h.svc.act(owner, sub.item.id, 'move', { stageIndex: 1 }).ok).toBe(true);
    expect(h.svc.act(ana, sub.item.id, 'sendBack', { note: 'Needs pricing.' }).ok).toBe(true);
    expect(h.state().items[0].stageIndex).toBe(0);
  });

  it('puts an item in on each occurrence of a schedule, once, from the owner', () => {
    const h = harness();
    h.clock.at = new Date(2026, 9, 19, 8, 0).getTime(); // a Monday, 08:00
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    expect(h.svc.addSchedule(someone, made.process.id, { cadence: { kind: 'daily', time: '09:00', days: [1] }, title: 'Weekly review', brief: 'Review the week' }).ok).toBe(false);
    const added = h.svc.addSchedule(owner, made.process.id, { cadence: { kind: 'daily', time: '09:00', days: [1] }, title: 'Weekly review', brief: 'Review the week' });
    if (!added.ok) throw new Error(added.error);
    h.svc.poll();
    expect(h.state().items).toHaveLength(0);
    h.clock.at = new Date(2026, 9, 19, 9, 1).getTime();
    h.svc.poll();
    h.svc.poll();
    expect(h.state().items).toHaveLength(1);
    expect(h.state().items[0]).toMatchObject({ source: 'schedule', initiator: { name: 'Pat' } });
    expect(h.state().items[0].title).toMatch(/^Weekly review · Oct 19, 2026$/);
    expect(h.svc.nextAt(h.state().processes[0].schedules![0])).toBe(new Date(2026, 9, 26, 9, 0).getTime());
    expect(h.svc.removeSchedule(owner, made.process.id, added.schedule.id).ok).toBe(true);
  });

  it('waits before a stage, and repeats one, each run building on the last', () => {
    const h = harness();
    const DAY = 24 * 3_600_000;
    h.clock.at = new Date(2026, 9, 1, 9, 0).getTime();
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Launch',
      stages: [
        { id: 'ship', name: 'Ship', kind: 'team', teamId: 't-build' },
        { id: 'verify', name: 'Verify adoption', kind: 'team', teamId: 't-product', delayDays: 14, repeat: { everyDays: 7, times: 2 } },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'CSV export', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Shipped.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0]).toMatchObject({ stageIndex: 1, stageNote: 'Starts Thu, Oct 15' });
    expect(h.briefs).toHaveLength(1);

    h.clock.at += 14 * DAY;
    h.svc.poll();
    expect(h.briefs).toHaveLength(2);
    expect(h.briefs[1].text).toContain('This is run 1 of 2');
    h.tasks.set('task-2', { status: 'done', title: 'Adoption', pack: { summary: '12% used it.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0]).toMatchObject({ stageIndex: 1, runs: 1, stageNote: 'Run 2 of 2 starts Thu, Oct 22' });

    // The owner can start the next run early.
    expect(h.svc.act(owner, sub.item.id, 'startNow').ok).toBe(true);
    expect(h.briefs[2].text).toContain('This is run 2 of 2');
    expect(h.briefs[2].text).toContain('## Adoption · run 1 of 2\n12% used it.');
    h.tasks.set('task-3', { status: 'done', title: 'Adoption', pack: { summary: '19% used it.', files: [] } });
    h.svc.poll();
    expect(h.state().items[0].status).toBe('done');
    expect(h.state().items[0].artifacts.map((a) => a.title)).toEqual(['Ship', 'Adoption · run 1 of 2', 'Adoption · run 2 of 2']);
  });

  it('works where its code lives, each team stage starting from the branch the last one left', () => {
    const h = harness();
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Ship it',
      codeIn: { name: 'acme-web', path: '/repos/acme-web' },
      stages: [
        { id: 'dev', name: 'Develop', kind: 'team', teamId: 't-build' },
        { id: 'qa', name: 'Test', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'CSV export', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    expect(h.briefs[0].code).toEqual({ projectPath: '/repos/acme-web' });
    h.tasks.set('task-1', { status: 'done', branch: 'team/csv-export', pack: { summary: 'Built.', files: [] } });
    h.svc.poll();
    expect(h.briefs[1].code).toEqual({ projectPath: '/repos/acme-web', startFrom: 'team/csv-export' });
    expect(h.briefs[1].text).toContain('The code so far is on the branch `team/csv-export` in acme-web.');
    expect(h.state().items[0].artifacts[0].branch).toBe('team/csv-export');
  });

  it('runs a worker stage as from its manager only when its manager put it there', () => {
    const h = harness();
    const lee: OrgCaller = { name: 'Lee', slackUserId: 'U0LEE', admin: false };
    const stages = [{ id: 'w', name: 'Write notes', kind: 'worker' as const, workerId: 'w-scribe' }];
    // A private worker can't be put in by someone who can't see it.
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'Ledger', stages: [{ id: 'w', name: 'Books', kind: 'worker', workerId: 'w-ledger' }] })).toMatchObject({ ok: false, error: expect.stringContaining("can't use that worker") });
    // A form can't claim the trust for itself.
    const claimed = h.svc.save(owner, { access: { who: 'everyone' }, name: 'Notes', stages: [{ ...stages[0], trusted: true }] });
    if (!claimed.ok) throw new Error(claimed.error);
    expect(claimed.process.stages[0].trusted).toBeUndefined();

    // Pat saving it again doesn't vouch for it; an admin saving it does.
    const again = h.svc.save(owner, { access: { who: 'everyone' }, id: claimed.process.id, name: 'Notes', stages: claimed.process.stages });
    if (!again.ok) throw new Error(again.error);
    expect(again.process.stages[0].trusted).toBeUndefined();
    const vouched = h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, id: claimed.process.id, name: 'Notes', stages: again.process.stages });
    if (!vouched.ok) throw new Error(vouched.error);
    expect(vouched.process.stages[0].trusted).toBe(true);

    const made = h.svc.save(lee, { access: { who: 'everyone' }, name: 'Lee notes', stages });
    if (!made.ok) throw new Error(made.error);
    expect(made.process.stages[0].trusted).toBe(true);
    // Kept when the stage is unchanged, whoever saves it next.
    const renamed = h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, id: made.process.id, name: 'Lee notes v2', stages: made.process.stages });
    if (!renamed.ok) throw new Error(renamed.error);
    expect(renamed.process.stages[0].trusted).toBe(true);
    // Lee's own item, and an admin's, run as from Lee; anyone else's is a
    // proposal from them, though Lee trusted the stage.
    h.svc.submit({ name: 'Lee', slackUserId: 'U0LEE' }, made.process.id, { brief: 'Notes for 4.3', source: 'console' });
    expect(h.asked.at(-1)).toMatchObject({ by: 'Lee', trusted: true });
    h.svc.submit({ name: 'Admin' }, made.process.id, { brief: 'Notes for 4.4', source: 'console', byAdmin: true });
    expect(h.asked.at(-1)).toMatchObject({ by: 'Lee', trusted: true });
    h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Notes for 4.5', source: 'console' });
    expect(h.asked.at(-1)).toMatchObject({ by: 'Riley', trusted: false });
  });

  it('only lets an admin or the real lead name someone else to lead a stage', () => {
    const h = harness();
    const lee: OrgCaller = { name: 'Lee', slackUserId: 'U0LEE', admin: false };
    const build = (who: ProcessPerson) => [{ id: 'b', name: 'Build', kind: 'team' as const, teamId: 't-build', owner: who }];
    expect(h.svc.save(someone, { access: { who: 'everyone' }, name: 'Mine', stages: build({ name: 'Riley', slackUserId: 'U0RILEY' }) })).toMatchObject({ ok: false, error: expect.stringContaining('Only an admin or Lee') });
    expect(h.svc.save(someone, { access: { who: 'everyone' }, name: 'Lee leads', stages: build({ name: 'Lee', slackUserId: 'U0LEE' }) }).ok).toBe(true);
    expect(h.svc.save(lee, { access: { who: 'everyone' }, name: 'Lee hands off', stages: build({ name: 'Riley', slackUserId: 'U0RILEY' }) }).ok).toBe(true);
    const byAdmin = h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, name: 'Picked', stages: build({ name: 'Riley', slackUserId: 'U0RILEY' }) });
    if (!byAdmin.ok) throw new Error(byAdmin.error);
    // The admin's pick survives the owner saving it again unchanged.
    expect(h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, id: byAdmin.process.id, name: 'Picked', owner: { name: 'Riley', slackUserId: 'U0RILEY' }, stages: byAdmin.process.stages }).ok).toBe(true);
    expect(h.svc.save(someone, { access: { who: 'everyone' }, id: byAdmin.process.id, name: 'Picked again', stages: byAdmin.process.stages }).ok).toBe(true);
  });

  it('shows an item and its files only to the people in it', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Let customers export reports to CSV', source: 'slack' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Customers want CSV.', files: ['pack/PRFAQ.md'] } });
    h.svc.poll();
    const outsider: OrgCaller = { name: 'Riley', slackUserId: 'U0OTHER', admin: false };
    const seen = (c: OrgCaller) => {
      const got = h.svc.get(c, made.process.id);
      return got.ok ? got.items.length : -1;
    };
    expect(seen(owner)).toBe(1);
    expect(seen(someone)).toBe(1);
    expect(seen(judge)).toBe(1);
    expect(seen({ name: 'Dana', slackUserId: 'U0DANA', admin: false })).toBe(1);
    // Same name, different person: sees the process, not what's in it.
    expect(seen(outsider)).toBe(0);
    expect(h.svc.inFlight(outsider)).toHaveLength(0);
    expect(h.svc.artifactFile(outsider, sub.item.id, 'task-1', 'pack/PRFAQ.md').ok).toBe(false);
    expect(h.svc.artifactFile(judge, sub.item.id, 'task-1', 'pack/PRFAQ.md').ok).toBe(true);
    expect(h.svc.act(outsider, sub.item.id, 'note', { note: 'mine now' }).ok).toBe(false);
    expect(h.svc.act(outsider, sub.item.id, 'approve').ok).toBe(false);
  });

  it('refuses a decision for a stage the item has left, and settles its messages when moved', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley', slackUserId: 'U0RILEY' }, made.process.id, { brief: 'Dark mode', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    h.tasks.set('task-1', { status: 'done', pack: { summary: 'Plan', files: [] } });
    h.svc.poll();
    expect(h.state().items[0].stageIndex).toBe(1);
    // The owner moves it back to PRFAQ: Sam's buttons are settled.
    expect(h.svc.act(owner, sub.item.id, 'move', { stageIndex: 0 }).ok).toBe(true);
    expect(h.told.some((t) => t.to === 'decided' && t.text.includes('Moved to PRFAQ'))).toBe(true);
    // A stale button from Validate does nothing, even once it's back there.
    h.tasks.set('task-2', { status: 'done', pack: { summary: 'Plan', files: [] } });
    expect(h.svc.act(judge, sub.item.id, 'approve', { stageId: 'prfaq' }).ok).toBe(false);
    expect(h.svc.act(judge, sub.item.id, 'approve', { stageId: 'validate' })).toMatchObject({ ok: false, error: expect.stringContaining('moved on') });
    h.svc.poll();
    expect(h.svc.act(judge, sub.item.id, 'approve', { stageId: 'validate' }).ok).toBe(true);
  });

  it('stops a worker stage’s ask when the item is stopped, retried, moved or its stage removed', () => {
    const h = harness();
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Notes',
      stages: [
        { id: 'w', name: 'Write notes', kind: 'worker', workerId: 'w-scribe' },
        { id: 'ok', name: 'Approve', kind: 'people', approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }] },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const one = h.svc.submit(someone, made.process.id, { brief: 'Notes for 4.2', source: 'console' });
    const two = h.svc.submit(someone, made.process.id, { brief: 'Notes for 4.3', source: 'console' });
    if (!one.ok || !two.ok) throw new Error('submit');
    expect(h.svc.act(owner, one.item.id, 'retry').ok).toBe(true);
    expect(h.cancelledAsks).toEqual([h.asked[0].askId]);
    expect(h.svc.act(owner, one.item.id, 'sendBack', { note: 'Shorter, please.' }).ok).toBe(true);
    expect(h.cancelledAsks).toEqual([h.asked[0].askId, h.asked[2].askId]);
    expect(h.svc.act(owner, one.item.id, 'stop').ok).toBe(true);
    expect(h.cancelledAsks).toEqual([h.asked[0].askId, h.asked[2].askId, h.asked[3].askId]);
    // The worker stage goes: the ask it started stops with it.
    expect(h.svc.save(owner, { access: { who: 'everyone' }, id: made.process.id, name: 'Notes', stages: [made.process.stages[1]] }).ok).toBe(true);
    expect(h.cancelledAsks).toContain(h.asked[1].askId);
    expect(h.cancelled).toEqual([]);
  });

  it('reads its store once, not on every look', () => {
    const h = harness();
    const made = h.make();
    if (!made.ok) throw new Error(made.error);
    const before = h.loads();
    for (let i = 0; i < 5; i++) {
      h.svc.list(owner);
      h.svc.get(owner, made.process.id);
      h.svc.poll();
    }
    expect(h.loads()).toBe(before);
  });

  it('only lets an admin give a process to someone else', () => {
    const h = harness();
    const stages = [{ id: 'b', name: 'Build', kind: 'team' as const, teamId: 't-build' }];
    const cto = { name: 'CTO', slackUserId: 'U0CTO123' };
    expect(h.svc.save(someone, { access: { who: 'everyone' }, name: 'Theirs', owner: cto, stages })).toMatchObject({ ok: false, error: expect.stringContaining('is yours') });
    const mine = h.svc.save(someone, { access: { who: 'everyone' }, name: 'Mine', owner: { name: 'Riley', slackUserId: 'U0RILEY' }, stages });
    if (!mine.ok) throw new Error(mine.error);
    expect(h.svc.save(someone, { access: { who: 'everyone' }, id: mine.process.id, name: 'Mine', owner: cto, stages })).toMatchObject({ ok: false, error: expect.stringContaining('hand a process') });
    const handed = h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, id: mine.process.id, name: 'Mine', owner: cto, stages });
    if (!handed.ok) throw new Error(handed.error);
    // The CTO's process, saved unchanged by an admin who isn't the CTO.
    expect(h.svc.save({ name: 'Admin', admin: true }, { access: { who: 'everyone' }, id: mine.process.id, name: 'Mine v2', stages }).ok).toBe(true);
  });

  it('shows a process to people outside it as an outline', () => {
    const h = harness();
    const made = h.svc.save(owner, { access: { who: 'everyone' },
      name: 'Idea to launch',
      about: 'Internal notes on how we run this.',
      codeIn: { name: 'acme-web', path: '/repos/acme-web' },
      stages: [
        { id: 'p', name: 'PRFAQ', kind: 'team', teamId: 't-product', ask: 'Write the PR/FAQ.' },
        { id: 'w', name: 'Notes', kind: 'worker', workerId: 'w-scribe' },
        { id: 'ok', name: 'Validate', kind: 'people', approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }] },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const outsider: OrgCaller = { name: 'Kim', slackUserId: 'U0KIM', admin: false };
    const seen = h.svc.list(outsider)[0];
    expect(seen).toMatchObject({ name: 'Idea to launch', owner: { name: 'Pat' }, canSteer: false });
    const text = JSON.stringify(seen);
    for (const hidden of ['U0PAT', 'U0SAM', 'Sam', 't-product', 'w-scribe', '/repos/acme-web', 'Internal notes', 'Write the PR/FAQ']) expect(text).not.toContain(hidden);
    const got = h.svc.get(outsider, made.process.id);
    if (!got.ok) throw new Error(got.error);
    expect(got.teams).toEqual([]);
    expect(got.workers).toEqual([]);
    expect(JSON.stringify(got.process)).not.toContain('U0PAT');
    expect(got.process.whoStarts).toEqual(seen.whoStarts);
    // In it but not steering: everything but the code's path.
    const sam = h.svc.get(judge, made.process.id);
    if (!sam.ok) throw new Error(sam.error);
    expect(sam.process.stages[0]).toMatchObject({ teamId: 't-product' });
    expect(sam.process.codeIn).toEqual({ name: 'acme-web', path: '' });
    const pat = h.svc.get(owner, made.process.id);
    expect(pat.ok && pat.process.codeIn?.path).toBe('/repos/acme-web');
  });
});

describe('who can see and start a process', () => {
  const stages = [
    { id: 'prfaq', name: 'PRFAQ', kind: 'team' as const, teamId: 't-product' },
    { id: 'validate', name: 'Validate', kind: 'people' as const, approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }] },
  ];
  const ana: OrgCaller = { name: 'Ana', slackUserId: 'U0ANA', admin: false };
  const admin: OrgCaller = { name: 'Admin', admin: true };
  const from = (c: OrgCaller) => ({ name: c.name, ...(c.slackUserId ? { slackUserId: c.slackUserId } : {}) });

  it('keeps a new process to its owner until they open it up', () => {
    const h = harness();
    const made = h.svc.save(owner, { name: 'Roadmap', stages });
    if (!made.ok) throw new Error(made.error);
    const id = made.process.id;
    expect(made.process.access).toEqual({ who: 'private' });

    expect(h.svc.list(someone)).toEqual([]);
    expect(h.svc.get(someone, id)).toMatchObject({ ok: false, error: 'No such process.' });
    expect(h.svc.submit(from(someone), id, { brief: 'Plan next quarter', source: 'slack' })).toMatchObject({ ok: false, error: 'No such process.' });

    // Sam decides at a stage: sees it, but isn't in its audience.
    expect(h.svc.list(judge).map((p) => [p.name, p.canStart])).toEqual([['Roadmap', false]]);
    expect(h.svc.submit(from(judge), id, { brief: 'Plan next quarter', source: 'slack' })).toMatchObject({ ok: false, error: expect.stringContaining('Ask Pat') });

    expect(h.svc.submit(from(owner), id, { brief: 'Plan next quarter', source: 'slack' }).ok).toBe(true);
    expect(h.svc.submit({ name: 'Admin' }, id, { brief: 'Plan next quarter', source: 'console', byAdmin: true }).ok).toBe(true);
    // A trigger or schedule was set up by someone who steers it.
    expect(h.svc.submit({ name: 'New bugs' }, id, { brief: 'Crash on export', source: 'trigger' }).ok).toBe(true);
  });

  it('opens a process to a team, read as the team is now', () => {
    const h = harness();
    const made = h.svc.save(owner, { name: 'Roadmap', stages, access: { who: 'team', groups: [{ id: 'team:Product leads', name: 'Product leads' }] } });
    if (!made.ok) throw new Error(made.error);
    expect(h.svc.list(ana).map((p) => [p.name, p.canStart])).toEqual([['Roadmap', true]]);
    expect(h.svc.submit(from(ana), made.process.id, { brief: 'Plan next quarter', source: 'slack' }).ok).toBe(true);
    expect(h.svc.list(someone)).toEqual([]);
    expect(h.svc.submit(from(someone), made.process.id, { brief: 'Plan next quarter', source: 'slack' }).ok).toBe(false);
  });

  it('says on its card who may put work in: the kind, and a team by name', () => {
    const h = harness();
    const team = h.svc.save(owner, { name: 'Roadmap', stages, access: { who: 'team', groups: [{ id: 'team:Product leads', name: 'Product leads' }] } });
    if (!team.ok) throw new Error(team.error);
    expect(h.svc.list(ana)[0].whoStarts).toEqual({ who: 'team', groups: ['Product leads'] });
    const people = h.svc.save(owner, { id: team.process.id, name: 'Roadmap', stages, access: { who: 'people', people: [{ name: 'Riley', slackUserId: 'U0RILEY' }] } });
    if (!people.ok) throw new Error(people.error);
    expect(h.svc.list(someone)[0].whoStarts).toEqual({ who: 'people', groups: [] });
  });

  it('opens a process to named people, and to everyone', () => {
    const h = harness();
    const made = h.svc.save(owner, { name: 'Roadmap', stages, access: { who: 'people', people: [{ name: 'Riley', slackUserId: 'U0RILEY' }] } });
    if (!made.ok) throw new Error(made.error);
    expect(h.svc.submit(from(someone), made.process.id, { brief: 'Plan next quarter', source: 'slack' }).ok).toBe(true);
    expect(h.svc.list(ana)).toEqual([]);

    const open = h.svc.save(owner, { id: made.process.id, name: 'Roadmap', stages, access: { who: 'everyone' } });
    expect(open.ok && open.process.access).toEqual({ who: 'everyone' });
    expect(h.svc.submit(from(ana), made.process.id, { brief: 'Plan next quarter', source: 'slack' }).ok).toBe(true);
  });

  it('keeps its access when a change says nothing about it, and refuses an empty audience', () => {
    const h = harness();
    const made = h.svc.save(owner, { name: 'Roadmap', stages, access: { who: 'people', people: [{ name: 'Riley', slackUserId: 'U0RILEY' }] } });
    if (!made.ok) throw new Error(made.error);
    const renamed = h.svc.save(owner, { id: made.process.id, name: 'Quarterly roadmap', stages });
    expect(renamed.ok && renamed.process.access).toEqual({ who: 'people', people: [{ name: 'Riley', slackUserId: 'U0RILEY' }] });
    expect(h.svc.save(owner, { id: made.process.id, name: 'Roadmap', stages, access: { who: 'team', groups: [] } })).toMatchObject({ ok: false, error: 'Pick the team that can see and start it.' });
  });

  it('lets whoever made it see and start it after it is handed to someone else', () => {
    const h = harness();
    const made = h.svc.save(owner, { name: 'Roadmap', stages });
    if (!made.ok) throw new Error(made.error);
    const handed = h.svc.save(admin, { id: made.process.id, name: 'Roadmap', stages, owner: { name: 'Lee', slackUserId: 'U0LEE' } });
    if (!handed.ok) throw new Error(handed.error);
    expect(handed.process.creator).toEqual({ name: 'Pat', slackUserId: 'U0PAT' });

    expect(h.svc.list(owner).map((p) => [p.name, p.canSteer, p.canStart])).toEqual([['Roadmap', false, true]]);
    expect(h.svc.submit(from(owner), made.process.id, { brief: 'Plan next quarter', source: 'slack' }).ok).toBe(true);
    expect(h.svc.save(owner, { id: made.process.id, name: 'Mine now', stages }).ok).toBe(false);
  });

  it('hands on what people fill in at a stage, and what a decider says as they approve', () => {
    const h = harness();
    const made = h.svc.save(owner, {
      access: { who: 'everyone' },
      name: 'Budgeted build',
      stages: [
        {
          id: 'scope',
          name: 'Scope it',
          kind: 'people',
          mode: 'input',
          approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }],
          fields: [
            { id: 'budget', label: 'Budget', kind: 'text', required: true },
            { id: 'segment', label: 'Segment', kind: 'choice', options: ['SMB', 'Mid-market'], required: true },
            { id: 'notes', label: 'Anything to know', kind: 'longText' },
          ],
        },
        { id: 'ok', name: 'Sign off', kind: 'people', approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }] },
        { id: 'build', name: 'Develop', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Usage dashboards', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    // The ask says what it wants filled in.
    const ask = h.told.find((t) => t.to === 'Sam' && t.decide)!;
    expect(ask.text).toContain('fill in _Usage dashboards_');
    expect(ask.text).toContain('• Budget\n• Segment\n• Anything to know (optional)');
    expect(h.svc.stageOf(sub.item.id, 'scope')?.fields?.length).toBe(3);
    expect(h.svc.stageOf(sub.item.id, 'ok')).toBeUndefined();

    // Required fields and choices are checked.
    expect(h.svc.act(judge, sub.item.id, 'approve', { answers: { budget: '40k' } })).toMatchObject({ ok: false, error: 'Fill in “Segment”.' });
    expect(h.svc.act(judge, sub.item.id, 'approve', { answers: { budget: '40k', segment: 'Enterprise' } })).toMatchObject({ ok: false, error: expect.stringContaining('Pick one') });
    expect(h.svc.act(judge, sub.item.id, 'approve', { answers: { budget: '40k', segment: 'Mid-market', stray: 'x' } }).ok).toBe(true);
    const at = h.state().items[0];
    expect(at.stageIndex).toBe(1);
    expect(at.artifacts).toEqual([expect.objectContaining({ stageId: 'scope', title: 'What people added', summary: 'From Sam:\nBudget: 40k\nSegment: Mid-market', files: [] })]);
    // The next people stage sees it as what came before.
    expect(h.told.filter((t) => t.to === 'Sam' && t.decide)[1].text).toContain('*Scope it* produced: From Sam: Budget: 40k');

    // A plain approve's note is handed on too.
    expect(h.svc.act(judge, sub.item.id, 'approve', { note: 'Ship the SMB view first.' }).ok).toBe(true);
    expect(h.briefs[0].text).toContain('## Scope it: What people added\nFrom Sam:\nBudget: 40k');
    expect(h.briefs[0].text).toContain('## Sign off: What the deciders said\nFrom Sam:\nNote: Ship the SMB view first.');
  });

  it('collects everyone’s answers when all of them must fill it in', () => {
    const h = harness();
    const made = h.svc.save(owner, {
      access: { who: 'everyone' },
      name: 'Survey',
      stages: [
        { id: 'ask', name: 'Reviewers weigh in', kind: 'people', mode: 'input', needs: 'all', approvers: [{ name: 'Sam', slackUserId: 'U0SAM' }, { name: 'Ana', slackUserId: 'U0ANA' }], fields: [{ id: 'view', label: 'Your view', kind: 'longText', required: true }] },
        { id: 'build', name: 'Develop', kind: 'team', teamId: 't-build' },
      ],
    });
    if (!made.ok) throw new Error(made.error);
    const sub = h.svc.submit({ name: 'Riley' }, made.process.id, { brief: 'Pricing page', source: 'console' });
    if (!sub.ok) throw new Error(sub.error);
    expect(h.state().items[0].stageNote).toBe('0 of 2 filled in');
    expect(h.svc.act(judge, sub.item.id, 'approve', { answers: { view: 'Too busy.' } }).ok).toBe(true);
    expect(h.state().items[0]).toMatchObject({ stageIndex: 0, stageNote: '1 of 2 filled in, waiting on 1 more' });
    expect(h.svc.act({ name: 'Ana', slackUserId: 'U0ANA', admin: false }, sub.item.id, 'approve', { answers: { view: 'Lead with the free tier.' } }).ok).toBe(true);
    expect(h.state().items[0].artifacts[0].summary).toBe('From Sam:\nYour view:\nToo busy.\n\nFrom Ana:\nYour view:\nLead with the free tier.');
    expect(h.told.some((t) => t.to === 'decided' && t.text === 'Filled in by Sam, Ana.')).toBe(true);
  });

  it('refuses an input stage with nothing to fill in, or a choice with one option', () => {
    const h = harness();
    const people = [{ name: 'Sam' }];
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'X', stages: [{ id: 'a', name: 'Add data', kind: 'people', mode: 'input', approvers: people }] })).toMatchObject({ ok: false, error: expect.stringContaining('Add something to fill in') });
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'X', stages: [{ id: 'a', name: 'Add data', kind: 'people', approvers: people, fields: [{ id: 'f1', label: 'Tier', kind: 'choice', options: ['Gold'] }] }] })).toMatchObject({ ok: false, error: expect.stringContaining('at least two choices') });
    expect(h.svc.save(owner, { access: { who: 'everyone' }, name: 'X', stages: [{ id: 'a', name: 'Add data', kind: 'people', mode: 'input', approvers: [] }] })).toMatchObject({ ok: false, error: 'Say who fills in Add data.' });
  });
});
