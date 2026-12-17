// The org control plane as MCP tools, bound to one caller.
//
// Each request to `serve`'s /mcp endpoint builds a server with these tools
// registered for the person its token names, so every tool runs as that
// person and `OrgService` decides what they may do. A manager adding this
// server to Claude can say "hire me a product analyst that reports to Clara"
// and Claude walks the hire through these tools; the rules are the same as in
// Slack and the console because they all call the same service.

import { randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { ASK_MAX, WORKER_SPEND_ROWS, WORKER_SPEND_ROWS_MAX, type OrgService } from '../main/org/orgService';
import type { AccessService } from '../main/org/accessService';
import { parseAudience, type Audience, type OrgCaller } from '../shared/org/policy';
import { SERVER_TOOL } from '../shared/org/roleTools';

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

type R = { ok: true } | { ok: false; error: string };

function out<T extends R>(res: T): CallToolResult {
  if (!res.ok) return failure(res.error);
  const { ok: _ok, ...rest } = res as { ok: true } & Record<string, unknown>;
  return json(Object.keys(rest).length ? rest : { ok: true });
}

const VISIBILITY = z.enum(['private', 'team', 'org']);

/// Who, picked: people by Slack member id (find_people turns a name into one),
/// the org's groups as `team:<name>`, and roles. null clears it.
const AUDIENCE = z
  .object({
    people: z.array(z.string()).optional().describe('Slack member ids, e.g. U0123ABCD. Use find_people to look them up.'),
    groups: z.array(z.string()).optional().describe('The org\'s groups, as team:<name>.'),
    roles: z.array(z.enum(['admin', 'approver', 'hirer'])).optional().describe('admin: admins; approver: hire approvers; hirer: people who can hire.'),
  })
  .nullable()
  .optional();

const SCOPE = z
  .object({ mode: z.enum(['read', 'only']), calls: z.array(z.string()).optional().describe('For only: the tool calls it may make.') })
  .nullable()
  .describe('read: only its read calls; only: just these calls; null: the whole tool again.');

/// A tool's audience argument, checked as the console's update route checks it.
function audienceOf(raw: unknown): { ok: true; audience: Audience | null | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, audience: raw };
  const a = parseAudience(raw);
  return a.ok ? { ok: true, audience: a.audience } : a;
}

/// How long ask_worker waits before handing back an id to check later.
const ASK_WAIT_MS = 50_000;

export function registerOrgTools(server: McpServer, org: OrgService, caller: OrgCaller, access?: AccessService): void {
  // Hints for the client: read-only tools can run without a confirmation,
  // and letting a worker go should always get one.
  const tool: McpServer['registerTool'] = (name, config, cb) =>
    server.registerTool(name, { ...config, annotations: { ...annotationsFor(name), ...config.annotations } }, cb);
  tool(
    'whoami',
    { description: 'Who you are to this overcli org: admin or not, whether you may hire, and your monthly worker allowance.', inputSchema: {} },
    async () => json(org.whoami(caller)),
  );

  tool(
    'list_workers',
    {
      description:
        'The AI workers you can see: name, what it does, who manages it, who it reports to, budget and spend this month, ' +
        'and how many of its runs are waiting on a person. youManage says whether you may change it.',
      inputSchema: {},
    },
    async () => json(org.listWorkers(caller)),
  );

  tool(
    'get_worker',
    {
      description:
        "One worker in full: its job, what it delivered this month and how it was rated, the questions it asked and who " +
        'answered, what it has learned, and whether its record has earned more trust. ' +
        `Its tools list leaves out the server's own ${SERVER_TOOL} tool, which every worker has without an install: its notify call posts to a person or a Slack channel (C…) the bot is in.`,
      inputSchema: { worker: z.string().describe('Worker name or id.') },
    },
    async ({ worker }) => out(org.workerDetail(caller, worker)),
  );

  tool(
    'org_chart',
    { description: 'The org chart: each manager, the workers they manage, and every worker\'s reports, as a tree.', inputSchema: {} },
    async () => json(org.orgChart(caller)),
  );

  tool(
    'ask_worker',
    {
      description:
        "Send a worker an errand or a question. It plans from its job description and journal and replies; it may also start " +
        'work, which it reports. If it is not done within about 50 seconds you get an askId instead: call check_question with it. ' +
        'Before asking again about something you already asked, call my_asks: the answer may already be there. ' +
        'To carry on from an earlier question (more detail, a correction, a next step), pass its askId as followUpOn: ' +
        'the worker sees what was asked and what it answered, so you need not repeat it.',
      inputSchema: {
        worker: z.string().optional().describe('Worker name or id. May be left out with followUpOn: the same worker answers.'),
        message: z.string().min(1).describe('What you want, in plain words.'),
        followUpOn: z.string().optional().describe('askId of an earlier question this carries on from (from ask_worker or my_asks).'),
      },
    },
    async ({ worker, message, followUpOn }) => {
      let target = worker;
      let replyTo: string | undefined;
      let conversation: string | undefined;
      if (followUpOn) {
        const prior = org.askStatus(caller, followUpOn);
        if (!prior.ok) return out(prior);
        const { ask } = prior;
        if (ask.status === 'working') {
          return json({ askId: ask.id, status: 'working', note: `${ask.workerName} is still on that question. Call check_question with this askId; follow up once it has answered.` });
        }
        const named = target ? org.getWorker(caller, target) : undefined;
        if (named?.ok && named.worker.id !== ask.workerId) {
          return failure(`That question was for ${ask.workerName}. Leave worker out, or ask ${target} afresh.`);
        }
        target = ask.workerId;
        replyTo = `ask:${ask.id}`;
        // An ask from before MCP asks had their own conversation went to the
        // desk; carry on from it in one of its own, the quote above is enough.
        conversation = ask.conversation ?? `mcp:${ask.id}`;
      } else {
        // A conversation of its own, like a Slack thread. Without one it would
        // join the worker's desk thread for the day: shared with whoever else
        // asks there, and every unrelated question paying to re-read the
        // ones before it. A follow-up carries this key on.
        conversation = `mcp:${randomUUID()}`;
      }
      if (!target) return failure('Say which worker, or pass followUpOn.');
      const started = org.startAsk(caller, target, message, 'mcp', undefined, replyTo, conversation);
      if (!started.ok) return out(started);
      // Answer inside the client's patience, or say where to look later.
      const later = new Promise<'later'>((resolve) => setTimeout(() => resolve('later'), ASK_WAIT_MS).unref?.());
      const first = await Promise.race([started.done, later]);
      if (first === 'later') {
        return json({ askId: started.askId, status: 'working', note: 'Still working. Call check_question with this askId in a minute.' });
      }
      return out(first);
    },
  );

  tool(
    'list_tools',
    {
      description:
        "The tools (MCP servers) installed on this org server, which workers use each, and any a worker names that is not installed — " +
        'the usual reason a worker cannot reach Jira, a CRM or the like. Admins install them on the console\'s Tools page. ' +
        `Not listed: the server's own ${SERVER_TOOL} tool, which every worker has. Its notify call sends Slack messages to people or channels, so posting results never needs a Slack tool installed.`,
      inputSchema: {},
    },
    async () => out(org.tools(caller)),
  );

  tool(
    'list_secrets',
    {
      description:
        "Admins: the secrets this server uses (git host tokens, Slack tokens, API keys) — which are set, where they're kept, and what needs a missing one. Never the values. " +
        'Values are set on the console (Setup → Secrets), not here, so they never pass through a chat.',
      inputSchema: {},
    },
    async () => out(org.secretList(caller)),
  );

  tool(
    'list_repos',
    { description: "The code repos connected to this server, each repo's test command, and which workers change it. Workers change a repo by pushing a branch and handing back the link to open a pull request.", inputSchema: {} },
    async () => out(org.repoList(caller)),
  );

  tool(
    'connect_repo',
    {
      description:
        'Admins: connect a code repo (GitHub, Bitbucket or any git host) so workers can change it by pushing branches. Clones it onto the server and refuses pushes to its default branch. ' +
        'Over https it needs the host\'s token on the server (GH_TOKEN, BITBUCKET_TOKEN or GIT_TOKEN); git@ addresses use the server\'s ssh key. testCommand (e.g. "npm test") runs before every push. Confirm with the person first.',
      inputSchema: { url: z.string(), name: z.string().optional(), testCommand: z.string().optional() },
    },
    async ({ url, name, testCommand }) => out(await org.connectRepo(caller, { url, ...(name ? { name } : {}), ...(testCommand ? { testCommand } : {}) })),
  );

  tool(
    'let_worker_change_repo',
    {
      description:
        "Point a worker you manage at a connected repo, or a workspace of repos: it works there from now on, and each code change arrives as a pushed branch per repo with the link to open each pull request (on probation, each push waits for its manager's yes). repo: a repo's or a workspace's name.",
      inputSchema: { worker: z.string(), repo: z.string() },
    },
    async ({ worker, repo }) => out(org.letWorkOnRepo(caller, worker, repo)),
  );

  tool(
    'stop_worker_changing_repo',
    {
      description:
        'Undo let_worker_change_repo for a worker you manage: its flows that push branches are taken away, so it can no longer change code or open pull requests. ' +
        'It keeps its other flows and its schedule, and still reads where it worked. For a worker whose job only reads.',
      inputSchema: { worker: z.string() },
    },
    async ({ worker }) => out(org.stopWorkOnRepo(caller, worker)),
  );

  tool(
    'create_workspace',
    {
      description:
        'Admins: group connected repos into a workspace, so one worker or team can change them together (an API and the app that uses it). Each run gets its own worktree of every repo. ' +
        'instructions: what every run in it should know — which repo owns what, what must stay in step. Confirm with the person first.',
      inputSchema: { name: z.string(), repos: z.array(z.string()), instructions: z.string().optional() },
    },
    async ({ name, repos, instructions }) => out(org.createWorkspace(caller, { name, repos, ...(instructions ? { instructions } : {}) })),
  );

  tool(
    'push_team_code',
    {
      description: "Push a finished team task's branch from every repo it changed, and get one link per repo to open its pull request. For whoever asked for the task, or an admin.",
      inputSchema: { taskId: z.string() },
    },
    async ({ taskId }) => out(org.pushTeamCode(caller, taskId)),
  );

  tool(
    'list_triggers',
    { description: 'What sets a worker off on its own: watches (a tool checked every few minutes), webhooks and Slack channel events, with what each has handled.', inputSchema: { worker: z.string() } },
    async ({ worker }) => out(org.triggers(caller, worker)),
  );

  tool(
    'create_trigger',
    {
      description:
        'Give a worker you manage a trigger: when something happens, it does a task and delivers the result. ' +
        'kind "watch": every N minutes call one of the server\'s tools (e.g. a Jira search) and act once per NEW item — the first check only records what is already there. ' +
        'A watch can ask once per repo: set watch.repos to "connected" (every connected Bitbucket/GitHub repo) or a list of names, and put {{repo}} (and {{owner}}) in the args where the repo goes, e.g. path "/repositories/acme/{{repo}}/pullrequests"; each item is told apart by its repo. ' +
        'kind "webhook": returns a secret URL path to post events to. kind "slack": a new message, a mention, or an emoji reaction in a channel. ' +
        'deliver: post to a Slack channel, reply in the Slack thread (slack triggers), or have the worker deliver it with its tools (e.g. "comment on the ticket"). ' +
        'Confirm the details with the person first.',
      inputSchema: {
        worker: z.string(),
        name: z.string().describe('e.g. "New bugs in Support Backlog"'),
        kind: z.enum(['watch', 'webhook', 'slack']),
        instructions: z.string().describe('What to do with each event, in plain words. With slack on: listen, only extras (may be empty).'),
        watch: z
          .object({ server: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional(), everyMinutes: z.number().int().min(5).optional(), itemsPath: z.string().optional(), idPath: z.string().optional(), repos: z.union([z.literal('connected'), z.array(z.string()).max(100)]).optional(), settle: z.boolean().optional().describe('Fire on a new item only once a later check still lists it, so a pull request pushed to several times in a row (id@head ids) is one event, at the last push. Costs one check of delay.'), cooldownMinutes: z.number().int().min(0).max(10080).optional().describe('At most once per item in this many minutes, the item being its id before @ (a pull request whatever its head): pushes to one handled less than this ago wait, then only its newest head fires. Stops a review loop with workers that keep pushing fixes.') })
          .optional(),
        slack: z.object({ channel: z.string(), on: z.enum(['message', 'mention', 'reaction', 'listen']).describe('listen: sit in the channel and answer only questions it can, in the thread; instructions are optional extras'), reaction: z.string().optional(), contains: z.string().optional() }).optional(),
        deliverToSlackChannel: z.string().optional().describe('A channel ID to post each result in.'),
        replyInThread: z.boolean().optional(),
        workerDelivers: z.string().optional().describe('What the worker should do with the result itself, e.g. "Comment your triage on the ticket."'),
        maxPerDay: z.number().int().min(1).max(500).optional(),
      },
    },
    async (a) =>
      out(
        org.createTrigger(caller, a.worker, {
          name: a.name,
          kind: a.kind,
          instructions: a.instructions,
          maxPerDay: a.maxPerDay ?? 50,
          deliver: [
            ...(a.deliverToSlackChannel ? [{ kind: 'slack' as const, channel: a.deliverToSlackChannel }] : []),
            ...(a.replyInThread ? [{ kind: 'thread' as const }] : []),
            ...(a.workerDelivers ? [{ kind: 'worker' as const, text: a.workerDelivers }] : []),
          ],
          ...(a.watch ? { watch: { server: a.watch.server, tool: a.watch.tool, args: a.watch.args ?? {}, everyMinutes: a.watch.everyMinutes ?? 15, ...(a.watch.itemsPath ? { itemsPath: a.watch.itemsPath } : {}), ...(a.watch.idPath ? { idPath: a.watch.idPath } : {}), ...(a.watch.repos ? { repos: a.watch.repos } : {}), ...(a.watch.settle ? { settle: true } : {}), ...(a.watch.cooldownMinutes ? { cooldownMinutes: a.watch.cooldownMinutes } : {}) } } : {}),
          ...(a.slack ? { slack: a.slack } : {}),
        }),
      ),
  );

  tool(
    'set_trigger_enabled',
    { description: 'Switch one of a worker\'s triggers off or on.', inputSchema: { triggerId: z.string(), enabled: z.boolean() } },
    async ({ triggerId, enabled }) => out(org.updateTrigger(caller, triggerId, { enabled })),
  );

  tool(
    'library',
    {
      description: 'What workers delivered, newest first: results of their triggers and their finished work, with links. Filter by worker and words.',
      inputSchema: { worker: z.string().optional(), query: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
    },
    async ({ worker, query, limit }) => {
      const w = worker ? org.resolve(caller, worker) : null;
      if (worker && !w) return out({ ok: false, error: 'No worker by that name that you can see.' });
      return json(org.library(caller, { ...(w ? { workerId: w.id } : {}), ...(query ? { query } : {}), limit: limit ?? 30 }));
    },
  );

  tool(
    'check_question',
    {
      description:
        'Where a question sent with ask_worker got to: still working, answered (with the reply), or failed. When the answer started work (a run for an analysis or a change), ' +
        '`work` lists those runs with their status and, once each is done, its answer: the analysis itself, not just the reply that started it.',
      inputSchema: { askId: z.string() },
    },
    async ({ askId }) => out(org.askStatus(caller, askId)),
  );

  tool(
    'my_asks',
    {
      description:
        "Questions you've sent workers, newest first, with each one's askId, status and reply. Use it to pick up an " +
        "answer you asked for earlier (\"anything back from Ada?\") instead of asking again, or to find an askId for followUpOn. " +
        'An ask whose answer started work has `work`: those runs, with each one\'s answer once done (clipped; check_question gives it whole).',
      inputSchema: {
        worker: z.string().optional().describe('Only questions to this worker.'),
        limit: z.number().int().min(1).max(50).optional().describe('How many. Default 10.'),
      },
    },
    async ({ worker, limit }) => {
      const res = org.myAsks(caller, { ...(worker ? { worker } : {}), ...(limit ? { limit } : {}) });
      if (!res.ok) return out(res);
      return json({
        asks: res.asks.map((a) => ({
          askId: a.id,
          worker: a.workerName,
          asked: a.text,
          at: new Date(a.at).toISOString(),
          status: a.status,
          ...(a.reply ? { reply: a.reply } : {}),
          ...(a.error ? { error: a.error } : {}),
          ...(a.replyTo?.startsWith('ask:') ? { followUpOn: a.replyTo.slice(4) } : {}),
          ...(a.work ? { work: a.work } : {}),
        })),
      });
    },
  );

  tool(
    'list_waiting',
    {
      description:
        'Questions and approvals waiting on you from the workers you manage (every worker, for an admin). ' +
        'Answer a question with answer_question; settle an approval with decide_approval. ' +
        'Work proposed at a scheduled run is separate: list_proposals.',
      inputSchema: {},
    },
    async () => json(org.listWaiting(caller)),
  );

  tool(
    'answer_question',
    {
      description: 'Answer a question a worker\'s run is paused on. The run carries on with your answer.',
      inputSchema: {
        runId: z.string().describe('From list_waiting.'),
        answer: z.string().min(1),
      },
    },
    async ({ runId, answer }) => out(org.answer(caller, runId, answer)),
  );

  tool(
    'decide_approval',
    {
      description:
        'Approve or reject a step a worker wants to run that acts outside its sandbox (a push, a message, a publish). ' +
        'Approval covers that one step, or with forRun the later steps of the same run that need only the same tools (list_waiting says how many: coversLater).',
      inputSchema: {
        runId: z.string().describe('From list_waiting.'),
        approve: z.boolean(),
        forRun: z.boolean().optional().describe('Also approve the later steps that need only the same tools. Only when list_waiting shows coversLater.'),
      },
    },
    async ({ runId, approve, forRun }) => out(org.decideRun(caller, runId, approve, forRun === true)),
  );

  tool(
    'draft_hire',
    {
      description:
        'Start hiring an AI worker from a job description, or continue a hire the drafter asked questions about (pass hireId ' +
        'and answer). Returns either the drafter\'s questions or a drafted contract to review. Nothing is hired until confirm_hire.',
      inputSchema: {
        jobDescription: z.string().optional().describe('What the worker should do, for whom, from which sources. Required to start.'),
        hireId: z.string().optional().describe('To continue a hire in progress.'),
        answer: z.string().optional().describe("Your answers to the drafter's questions."),
        skipQuestions: z.boolean().optional().describe('Draft straight away instead of letting the drafter ask first.'),
      },
    },
    async (args) => out(await org.draftHire(caller, args)),
  );

  tool(
    'confirm_hire',
    {
      description:
        'Hire a drafted worker. You become its manager. It is hired now if it fits your allowance and the org policy; ' +
        'otherwise it waits for an approver, who is notified. It keeps the schedule in its draft (change it later with set_worker_schedule); on probation, ' +
        'each scheduled run proposes its work and waits for your approval (list_proposals).',
      inputSchema: {
        hireId: z.string(),
        reportsTo: z.string().optional().describe('A worker name or id it reports to.'),
        visibility: VISIBILITY.optional().describe('Who may ask it things. Defaults to private (only you).'),
        budgetUSDPerMonth: z.number().positive().optional().describe("Overrides the drafter's budget."),
        projectPath: z.string().optional().describe('Overrides the project it works in.'),
      },
    },
    async ({ hireId, ...options }) => out(org.confirmHire(caller, hireId, options)),
  );

  tool(
    'list_hires',
    { description: 'Hires in progress that are yours, and (for approvers) hires waiting on approval.', inputSchema: {} },
    async () => json(org.listHires(caller)),
  );

  tool(
    'cancel_hire',
    { description: 'Drop a hire you started: a draft you decided against, or one still waiting on an approver.', inputSchema: { hireId: z.string() } },
    async ({ hireId }) => out(org.cancelHire(caller, hireId)),
  );

  tool(
    'decide_hire',
    {
      description: 'As an approver or admin: approve or turn down a hire waiting on approval.',
      inputSchema: { hireId: z.string(), approve: z.boolean() },
    },
    async ({ hireId, approve }) => out(org.decideHire(caller, hireId, approve)),
  );

  tool(
    'update_worker',
    {
      description:
        "Change a worker you manage. Pass only what changes. manager: hand it to someone else (null clears). reportsTo: the worker it reports to (null clears). " +
        'visibility or audience: who may ask it things (audience picks people, groups and roles; null goes back to visibility). budgetUSDPerMonth. ' +
        'jobDescription: its job, in full. tagline: the line under its name. slackTag: a few words beside its name in Slack (empty: its tagline, cut short). toolScopes: how much of each tool it may use. ' +
        'Admins only: anyoneMayStart (it starts work for anyone who may ask it), startAudience (it starts work for these), approvers (who else approves its work), ' +
        'continueOpenPrs (it looks after the team\'s open pull requests), prAuthors (whose pull requests; [] for everyone\'s), ' +
        'prCommentAuthors (whose review comments it answers; [] for none), skipCheckpoints (runs skip its flows\' checkpoints). ' +
        'keepOwnPrsMergeable: its own pull requests are watched and it fixes their conflicts and broken builds (off unless turned on). ' +
        'prQuietDays: a conflict on a pull request no person has pushed to or commented on for this many days waits for its next scheduled shift; broken builds, comments and direct asks do not wait (null: never wait). ' +
        'canDelegate: it may hand work to colleagues (shown in the Slack thread it was asked in). delegatesTo: exactly which colleagues, by name; null or [] for anyone working in the same place. ' +
        'Adding a colleague someone else manages needs their manager or an admin, since it spends that colleague\'s budget. ' +
        'People are named by Slack member id: look them up with find_people first. Confirm the change with the person.',
      inputSchema: {
        worker: z.string(),
        manager: z
          .object({ name: z.string().min(1), slackUserId: z.string().optional() })
          .nullable()
          .optional(),
        reportsTo: z.string().nullable().optional(),
        visibility: VISIBILITY.optional(),
        audience: AUDIENCE.describe('Who may ask it things. null: its visibility decides again.'),
        budgetUSDPerMonth: z.number().positive().optional(),
        jobDescription: z.string().min(1).max(20_000).optional(),
        tagline: z.string().max(200).optional().describe('Empty clears it.'),
        slackTag: z.string().max(30).optional().describe('Up to 30 characters, e.g. "Competitive analyst". Empty clears it.'),
        toolScopes: z.record(z.string(), SCOPE).optional().describe('By tool (MCP server) name.'),
        anyoneMayStart: z.boolean().optional(),
        startAudience: AUDIENCE,
        approvers: AUDIENCE,
        continueOpenPrs: z.boolean().optional(),
        keepOwnPrsMergeable: z.boolean().optional(),
        prAuthors: z.array(z.string()).optional(),
        prCommentAuthors: z.array(z.string()).optional(),
        prQuietDays: z.number().int().min(1).max(90).nullable().optional(),
        skipCheckpoints: z.boolean().optional(),
        canDelegate: z.boolean().optional(),
        delegatesTo: z.array(z.string()).nullable().optional(),
      },
    },
    async ({ worker, audience, startAudience, approvers, ...rest }) => {
      const patch: Parameters<OrgService['update']>[2] = { ...rest };
      for (const [key, raw] of [['audience', audience], ['startAudience', startAudience], ['approvers', approvers]] as const) {
        const a = audienceOf(raw);
        if (!a.ok) return failure(a.error);
        if (a.audience !== undefined) (patch as Record<string, unknown>)[key] = a.audience;
      }
      const changed = Object.keys(patch);
      if (!changed.length) return failure('Nothing to change: pass at least one setting.');
      const res = org.update(caller, worker, patch);
      if (!res.ok) return out(res);
      return json({ changed, worker });
    },
  );

  tool(
    'find_people',
    {
      description:
        "Look people and groups up by name, handle or email, to name them in a worker's audience, startAudience or approvers: " +
        'returns each person\'s Slack member id and the groups they are in, and matching groups as team:<name>.',
      inputSchema: { query: z.string().min(1).describe('A name, handle, email or group name, e.g. "Emmanuel" or "design".') },
    },
    async ({ query }) => out(org.findPeople(caller, query)),
  );

  tool(
    'list_runs',
    {
      description:
        "Recent runs of the workers you can see, newest first: id, title, state and cost. To find the run to read with get_run. " +
        'state: running, paused, done, failed or stopped.',
      inputSchema: {
        worker: z.string().optional().describe('Worker name or id.'),
        since: z.string().optional().describe('ISO date or time, e.g. 2026-11-01.'),
        state: z.enum(['running', 'paused', 'done', 'failed', 'stopped']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ worker, since, state, limit }) => {
      const at = since ? Date.parse(since) : NaN;
      if (since && !Number.isFinite(at)) return failure('since should be a date, like 2026-11-01.');
      return out(org.recentRuns(caller, { ...(worker ? { worker } : {}), ...(since ? { since: at } : {}), ...(state ? { state } : {}), ...(limit ? { limit } : {}) }));
    },
  );

  tool(
    'worker_spend',
    {
      description:
        "What a worker's spend is made of, for its manager or an admin: the runs charged to it this month (or from `from`), biggest first, " +
        'with its whole cost beside what was charged to the window, when it started and ended, and the days it spent on; and each planning, ' +
        'desk or Slack turn outside a run. Includes runs whose records are gone, by flow name. Returns the biggest `limit` rows (default ' +
        `${WORKER_SPEND_ROWS}); \`omitted\` gives how many more there were and their cost, and the totals count every row. ` +
        'Use it when a worker\'s spend jumps or it hits its budget.',
      inputSchema: {
        worker: z.string().describe('Worker name or id.'),
        from: z.string().optional().describe('ISO date or time, e.g. 2026-11-01. Default: the 1st of this month.'),
        to: z.string().optional().describe('ISO date or time, exclusive.'),
        limit: z.number().int().min(1).max(WORKER_SPEND_ROWS_MAX).optional().describe(`Rows to return, biggest first. Default ${WORKER_SPEND_ROWS}, at most ${WORKER_SPEND_ROWS_MAX}.`),
      },
    },
    async ({ worker, from, to, limit }) => {
      const f = from ? Date.parse(from) : NaN;
      const t = to ? Date.parse(to) : NaN;
      if ((from && !Number.isFinite(f)) || (to && !Number.isFinite(t))) return failure('from and to should be dates, like 2026-11-01.');
      return out(org.workerSpend(caller, worker, { ...(from ? { from: f } : {}), ...(to ? { to: t } : {}), ...(limit ? { limit } : {}) }));
    },
  );

  tool(
    'rerun_run',
    {
      description:
        'Pick a worker\'s run that stopped up again where it stopped, keeping its plan and the work before that step: ' +
        'a check that asked for changes sends its findings back to the step before it. Far cheaper than asking for the work again, ' +
        'which starts a new run and pays for the plan a second time. Leave step out to pick up where it stopped. ' +
        'Its manager, an admin, or whoever asked for the work; naming one of its flow\'s steps is for its manager or an admin. ' +
        'Not for a run waiting on an approval or an answer, or one that finished. A step that needs approval waits for it again (waiting in the result).',
      inputSchema: { runId: z.string(), step: z.string().optional() },
    },
    async ({ runId, step }) => out(org.rerunRun(caller, runId, step)),
  );

  tool(
    'get_run',
    {
      description:
        'Why a run did what it did: its worker, flow and state (and why it is paused), its cost split by model, each step with how long it took ' +
        'and its tokens (input, output, cacheRead, cacheWrite; cacheRead far above input means prompt caching is working), the text of what it wrote ' +
        '(plan, pull request, what was pushed, review, CI, replies to review comments, ticket update; each clipped to a few thousand characters, marked when clipped), ' +
        'its `answer` once it ends (what the run found or wrote, such as an analysis\'s answer.md, the same as the worker\'s page shows), ' +
        'and, for a run that added to a pushed branch, whether it was told of conflicts, a merged default branch or why the build failed. ' +
        'Pass runId (from list_runs, list_waiting or list_work), or a worker and words from the run\'s title for its newest such run.',
      inputSchema: {
        runId: z.string().optional(),
        worker: z.string().optional(),
        title: z.string().optional().describe('Words from its title, with worker.'),
      },
    },
    async ({ runId, worker, title }) => {
      if (runId) return out(org.runReport(caller, runId));
      if (!worker) return failure('Pass a runId, or a worker and words from the run\'s title.');
      const found = org.recentRuns(caller, { worker, limit: 100 });
      if (!found.ok) return out(found);
      const words = (title ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const hit = found.runs.find((r) => words.every((w) => r.title.toLowerCase().includes(w)));
      return hit ? out(org.runReport(caller, hit.runId)) : failure(`No recent run of that worker's matches "${title ?? ''}".`);
    },
  );

  tool(
    'pr_watch',
    {
      description:
        "What the pull request watcher holds for a worker's repos: whether the worker looks after open pull requests and whose, how many it tracks, " +
        'and per pull request its build, conflict, comment count, what is gathered and waiting to be handed over (it waits until a pull request has been quiet for ten minutes), ' +
        'and its wakes today against the daily limit. For "why hasn\'t it picked up that pull request?". Read from the server\'s record; the code host is not asked.',
      inputSchema: { worker: z.string().describe('Worker name or id.') },
    },
    async ({ worker }) => out(org.prWatch(caller, worker)),
  );

  tool(
    'set_worker_paused',
    {
      description: 'Pause a worker you manage (no shifts, no errands) or resume it.',
      inputSchema: { worker: z.string(), paused: z.boolean() },
    },
    async ({ worker, paused }) => out(org.setPaused(caller, worker, paused)),
  );

  tool(
    'retire_worker',
    {
      description: 'Let a worker you manage go, permanently. Confirm with the person first. Its finished work and journal stay; its reports move up to its own boss.',
      inputSchema: { worker: z.string() },
    },
    async ({ worker }) => out(org.retire(caller, worker)),
  );

  tool(
    'today',
    {
      description:
        "Your day: what is waiting on you (questions, approvals, proposed work, hires to approve, team tasks), what your workers delivered " +
        'since yesterday, what each is doing now, and your spend this month with a month-end projection.',
      inputSchema: {},
    },
    async () => json(org.today(caller)),
  );

  tool(
    'list_work',
    {
      description: 'Finished work from the workers you can see, newest first, with ratings. mine: only workers you manage.',
      inputSchema: { mine: z.boolean().optional(), days: z.number().int().min(1).max(90).optional() },
    },
    async ({ mine, days }) => json(org.work(caller, { mine, days })),
  );

  tool(
    'rate_work',
    {
      description:
        "Say whether a finished piece of work was useful. It goes into the worker's journal, so its next run leans toward " +
        'what you found useful. entryId comes from list_work or today.',
      inputSchema: { entryId: z.string(), useful: z.boolean(), note: z.string().max(500).optional() },
    },
    async (args) => out(org.rate(caller, args)),
  );

  tool(
    'set_worker_trust',
    {
      description:
        'Promote or demote a worker you manage. probation: every run waits for approval. trusted: it starts its own runs and ' +
        'asks only before acting outside its sandbox. autonomous (admins only): it acts on its own.',
      inputSchema: { worker: z.string(), trust: z.enum(['probation', 'trusted', 'autonomous']) },
    },
    async ({ worker, trust }) => out(org.setTrust(caller, worker, trust)),
  );

  tool(
    'list_roles',
    { description: "The org's approved role catalog, and whether each fits your allowance.", inputSchema: {} },
    async () => json(org.roles(caller)),
  );

  tool(
    'hire_role',
    {
      description: 'Draft a hire from a catalog role, straight to an offer to confirm with confirm_hire.',
      inputSchema: {
        role: z.string().describe('A role name from list_roles.'),
        extra: z.string().optional().describe('Anything specific to this hire: the product area, the sources, who it reports to.'),
      },
    },
    async ({ role, extra }) => out(await org.hireRole(caller, role, extra)),
  );

  tool(
    'publish_worker',
    {
      description:
        "Put a worker you built on your own overcli onto the org's roster, from its share file (Workers → Share in the " +
        'app, or overcli workers push). You become its manager; it arrives on probation with a fresh journal, and waits ' +
        'for an approver if it is over your allowance.',
      inputSchema: {
        yaml: z.string().min(1).describe('The worker share file, as text.'),
        reportsTo: z.string().optional(),
        visibility: VISIBILITY.optional(),
        projectPath: z.string().optional(),
      },
    },
    async ({ yaml, ...options }) => out(org.publishWorker(caller, yaml, options)),
  );

  tool(
    'list_teams',
    { description: 'Teams of workers you can see, their members, and whether you can give them work.', inputSchema: {} },
    async () => json(org.teams(caller)),
  );

  tool(
    'list_team_tasks',
    { description: 'Team tasks you can see: their stages, what they need, and whether they are waiting on you.', inputSchema: {} },
    async () => json(org.teamTasks(caller)),
  );

  tool(
    'brief_team',
    {
      description:
        "Give a team a task. Its coordinator may ask you questions, then proposes a plan you approve (decide_team_task) " +
        'before any member starts.',
      inputSchema: { team: z.string().describe('Team name or id.'), task: z.string().min(10) },
    },
    async ({ team, task }) => out(org.briefTeam(caller, team, task)),
  );

  tool(
    'decide_team_task',
    {
      description:
        'Steer a team task you asked for: answer its questions, approve or revise its plan, carry on past a checkpoint, cancel, or retry one whose outcome is partial or failed.',
      inputSchema: {
        taskId: z.string(),
        action: z.enum(['answer', 'approve', 'revise', 'continue', 'cancel', 'retry']),
        answers: z.array(z.string()).optional().describe('For answer: one per question, in order.'),
        feedback: z.string().optional().describe('For revise: what to change in the plan.'),
      },
    },
    async ({ taskId, action, answers, feedback }) =>
      out(
        org.decideTeamTask(
          caller,
          taskId,
          action === 'answer'
            ? { kind: 'answer', answers: answers ?? [] }
            : action === 'revise'
              ? { kind: 'revise', feedback: feedback ?? '' }
              : { kind: action },
        ),
      ),
  );

  tool(
    'org_people',
    { description: 'Admins: everyone with access, their role, workers, spend and allowance.', inputSchema: {} },
    async () => out(org.people(caller)),
  );

  tool(
    'org_health',
    { description: 'Admins: whether Slack, the models and the workers are healthy, and spend by manager.', inputSchema: {} },
    async () => out(org.health(caller)),
  );

  tool(
    'decision_log',
    {
      description:
        'Admins: decisions — hires, approvals, promotions, rule changes, offboarding — and who made them, newest first. ' +
        'Filter by words (a person, a worker, "approved") and a date range.',
      inputSchema: {
        query: z.string().optional(),
        from: z.string().optional().describe('ISO date, e.g. 2026-10-01.'),
        to: z.string().optional().describe('ISO date, exclusive.'),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async ({ query, from, to, limit }) => {
      const at = (d?: string) => (d && Number.isFinite(Date.parse(d)) ? Date.parse(d) : undefined);
      return out(org.auditLog(caller, { limit: limit ?? 60, ...(query ? { query } : {}), ...(at(from) ? { from: at(from) } : {}), ...(at(to) ? { to: at(to) } : {}) }));
    },
  );

  tool(
    'list_proposals',
    {
      description:
        'Work your workers on probation proposed at their scheduled runs, waiting for you to approve. Approve or skip with decide_proposal.',
      inputSchema: {},
    },
    async () => json(org.proposals(caller)),
  );

  tool(
    'decide_proposal',
    {
      description: 'Approve some or all items a worker proposed (they start running), and skip others.',
      inputSchema: {
        batchId: z.string().describe('From list_proposals.'),
        approve: z.union([z.literal('all'), z.array(z.string())]).describe('"all", or candidate ids to approve.'),
        skip: z.array(z.string()).optional().describe('Candidate ids to skip.'),
      },
    },
    async ({ batchId, approve, skip }) => out(await org.decideProposal(caller, batchId, { approve, skip })),
  );

  tool(
    'run_worker_now',
    {
      description:
        "Start a worker's scheduled run now instead of waiting for its next time. A worker on probation only proposes its work; " +
        'approve it with decide_proposal. To give a worker one specific task, use ask_worker instead.',
      inputSchema: { worker: z.string() },
    },
    async ({ worker }) => out(await org.runNow(caller, worker)),
  );

  tool(
    'set_worker_schedule',
    {
      description:
        'When a worker runs on its own. "when_asked" turns the schedule off. "daily" runs at a time on the given weekdays ' +
        '(0 = Sunday); "every" repeats every N minutes (at least 30), optionally within hours of the day. Times are the org\'s time zone.',
      inputSchema: {
        worker: z.string(),
        kind: z.enum(['when_asked', 'daily', 'every']),
        time: z.string().regex(/^\d{2}:\d{2}$/).optional().describe('For daily, e.g. 09:00.'),
        days: z.array(z.number().int().min(0).max(6)).optional(),
        everyMinutes: z.number().int().min(30).optional(),
        between: z.object({ start: z.string(), end: z.string() }).optional().describe('For every: e.g. 08:00 to 18:00.'),
      },
    },
    async ({ worker, kind, time, days, everyMinutes, between }) => {
      const cadence =
        kind === 'when_asked'
          ? null
          : kind === 'daily'
            ? { kind: 'daily' as const, time: time ?? '09:00', ...(days?.length ? { days } : {}) }
            : { kind: 'interval' as const, everyMinutes: everyMinutes ?? 60, ...(days?.length ? { days } : {}), ...(between ? { window: between } : {}) };
      return out(org.update(caller, worker, { cadence }));
    },
  );

  // ---- tuning a worker, from a chat: the same tools the console's Tuning
  // page uses. Reads go through; every change asks the person first in an
  // overcli chat (the relay's guard), as any change does.
  tool(
    'worker_tuning',
    {
      description:
        "How a worker's recent work is going: each recent run graded good, rough or failed (with why), the verdict before and after its last change, " +
        'what people said about it, refused steps, slow steps, and overgo’s reviews with their suggestions. Start here when improving a worker.',
      inputSchema: { worker: z.string() },
    },
    async ({ worker }) => out(org.workerTuning(caller, worker)),
  );

  tool(
    'worker_flows',
    {
      description: "How a worker works: each of its flows (the usual one marked), step by step, and which other workers share it. The flowId is what draft_flow_change takes.",
      inputSchema: { worker: z.string() },
    },
    async ({ worker }) => out(org.workerFlows(caller, worker)),
  );

  tool(
    'add_worker_note',
    {
      description: "Add a note a worker reads before every run: a fact it should always know, or a lesson from a run that went wrong. One clear sentence or two.",
      inputSchema: { worker: z.string(), note: z.string().min(1).max(1000) },
    },
    async ({ worker, note }) => {
      const res = org.addWorkerNote(caller, worker, note);
      return res.ok ? json({ added: note, worker }) : out(res);
    },
  );

  // A draft by its id, or yaml written by hand; neither is the flow as saved.
  const draftYaml = (worker: string, flowId: string, draftId?: string, yaml?: string): { ok: true; yaml?: string } | { ok: false; error: string } => {
    if (draftId) return org.flowDraft(caller, worker, flowId, draftId);
    return { ok: true, ...(yaml ? { yaml } : {}) };
  };

  tool(
    'draft_flow_change',
    {
      description:
        "Have overgo write a change to one of a worker's flows from plain words (e.g. \"run the tests before you push\"). Returns the new flow, what changed and a draftId; nothing is saved. " +
        'Pass draftId from an earlier draft to change that draft again. Then try_flow_change on a past run, or save_flow_change, with the draftId: never copy the yaml back, it is long and slow to resend. ' +
        'If other workers share the flow (worker_flows\' sharedWith), say before saving that it will become this worker\'s own copy. ' +
        "It may change which model a step uses, for the worker's manager or an admin and only to a model the server offers; anything asked for that the server kept is in notChanged: say so. " +
        'To have it post results to Slack, just say so ("post the top 10 to channel C…"): it adds a step that uses the server\'s notify call.',
      inputSchema: { worker: z.string(), flowId: z.string(), ask: z.string().min(1).max(ASK_MAX), draftId: z.string().optional(), yaml: z.string().optional().describe('Only for a flow you wrote by hand; a draft goes by draftId.') },
    },
    async ({ worker, flowId, ask, draftId, yaml }) => {
      const src = draftYaml(worker, flowId, draftId, yaml);
      return out(src.ok ? await org.suggestFlow(caller, worker, flowId, ask, src.yaml) : src);
    },
  );

  tool(
    'save_flow_change',
    {
      description:
        "Save a drafted flow change by its draftId, from draft_flow_change, so the worker works that way from its next run. " +
        "If other workers run the same flow (worker_flows' sharedWith), the worker gets its own copy and theirs is left as it was, unless everyone is set: " +
        "then it changes for all of them, which needs you to manage them all or be an admin. Tell the person which happened: the result's said and copied, and anything in notChanged (a model changes only for the worker's manager or an admin, and only to a model the server offers).",
      inputSchema: { worker: z.string(), flowId: z.string(), draftId: z.string().optional(), yaml: z.string().optional().describe('Only for a flow you wrote by hand; a draft goes by draftId.'), everyone: z.boolean().optional() },
    },
    async ({ worker, flowId, draftId, yaml, everyone }) => {
      const src = draftYaml(worker, flowId, draftId, yaml);
      if (src.ok && !src.yaml) return out({ ok: false, error: 'Pass the draftId from draft_flow_change.' });
      return out(src.ok ? org.saveFlowEdit(caller, worker, flowId, src.yaml!, everyone === true) : src);
    },
  );

  tool(
    'try_flow_change',
    {
      description: "Try a drafted flow change, by its draftId, on one of the worker's past runs, to compare before and after without saving it. Returns an id: check it with flow_trial.",
      inputSchema: { worker: z.string(), flowId: z.string(), runId: z.string(), draftId: z.string().optional(), yaml: z.string().optional().describe('Only for a flow you wrote by hand; a draft goes by draftId.') },
    },
    async ({ worker, flowId, runId, draftId, yaml }) => {
      const src = draftYaml(worker, flowId, draftId, yaml);
      return out(src.ok ? await org.tryFlowChange(caller, worker, { flowId, runId, ...(src.yaml ? { yaml: src.yaml } : {}) }) : src);
    },
  );

  tool(
    'flow_trial',
    {
      description: 'How a try_flow_change run went, against the run it was tried on: outcome, minutes, errors, refused steps, and its output.',
      inputSchema: { worker: z.string(), trialId: z.string(), beforeRunId: z.string().optional() },
    },
    async ({ worker, trialId, beforeRunId }) => out(org.trialResult(caller, worker, trialId, beforeRunId)),
  );

  if (access) {
    tool(
      'org_rules',
      { description: "Admins: the org's rules — who may hire, allowances, approvers, the org-wide budget and alerts, teams, roles, retention, sign-in.", inputSchema: {} },
      async () => out(access.rules(caller)),
    );

    tool(
      'offboard_person',
      {
        description:
          'Admins: someone has left. Hands every worker they manage, and their hires in progress, to a successor; then signs them out ' +
          'everywhere and takes them off every rule. Confirm with the person first: it cannot be undone.',
        inputSchema: {
          slackUserId: z.string().describe('Who left.'),
          successor: z.object({ name: z.string(), slackUserId: z.string() }).optional().describe('Who takes their workers. Needed when they manage any.'),
        },
        annotations: { destructiveHint: true },
      },
      async ({ slackUserId, successor }) => {
        if (successor) {
          const handed = org.handOverAll(caller, slackUserId, successor);
          if (!handed.ok) return out(handed);
        } else if (org.listWorkers(caller).some((w) => w.managerSlackUserId === slackUserId)) {
          return out({ ok: false, error: 'They still manage workers. Name a successor.' });
        }
        return out(access.removePerson(caller, slackUserId));
      },
    );

    tool(
      'set_org_rules',
      {
        description:
          "Admins: change some of the org's rules. Pass only the keys to change; null removes an optional one. " +
          'Keys: name, publicUrl, timezone, hirers ("*" or Slack ids), budgetAllowanceUSD, approvers, orgVisibilityNeedsAdmin, webFetch ("ask", "safe": only addresses a worker was shown or the org’s own sites, "any"), ownDomains (the org’s own sites), ' +
          'allowedMcpServers, teams ({name: [Slack ids]}), roles ([{name, job, tools, budgetUSDPerMonth}]), orgBudgetUSD, alertAtPercent, ' +
          'retentionDays, answersAtOnce, codeRunsAtOnce and lightRunsAtOnce (answers, runs in their own checkout, and runs with none such as reviews, that every worker together may have going at once; null: what the machine can take), sso ({issuer, clientId, allowedDomains, required}), people ({email: Slack id}), fleet ([{name, url}]), ' +
          'redactSecrets (scrub credentials out of what workers say), sensitiveTools (tool names whose output may hold customer data: a worker holding one keeps nothing past its conversation, and personal data is scrubbed from what it posts), providerModels ({model id: Bedrock or Vertex id}), ' +
          'modelDefaults ({provider: {fast|standard|thinking|frontier: model id}}: which model each tier means here), workerModelCeiling ("fast", "standard" or "thinking": the highest tier a worker that doesn’t write code may run). ' +
          'repoAudiences ({repo name: {people, groups ("team:<name>"), roles}}: who may see a repo’s code; a worker that reads it answers only them, its manager and admins), ' +
          'groundRules (text every worker reads above its job: what no worker here does, whoever asks), slackCodeLines (most lines of code one Slack message may carry; 0 or unset: no limit), ' +
          'externalSlackChannels (true lets overgo post in Slack Connect channels; default false), bedrockGuardrail ({id, version}: a Bedrock guardrail on workers’ Claude calls that go through the server’s Bedrock proxy; not with a Bedrock API key or OVERCLI_WORKER_CLOUD=host). ' +
          'Read org_rules first, and confirm the change with the person.',
        inputSchema: { patch: z.record(z.string(), z.unknown()) },
      },
      async ({ patch }) => out(access.setRules(caller, patch)),
    );
  }
}

const READ_ONLY = new Set([
  'worker_tuning', 'worker_flows', 'draft_flow_change', 'flow_trial',
  'whoami', 'list_workers', 'get_worker', 'org_chart', 'list_waiting', 'list_hires', 'today', 'list_work',
  'list_roles', 'list_teams', 'list_team_tasks', 'find_people', 'list_runs', 'worker_spend', 'get_run', 'pr_watch', 'org_people', 'org_health', 'decision_log', 'list_proposals', 'org_rules', 'check_question', 'my_asks', 'list_tools', 'list_triggers', 'library', 'list_repos', 'list_secrets',
]);

function annotationsFor(name: string): Record<string, boolean> {
  if (READ_ONLY.has(name)) return { readOnlyHint: true, openWorldHint: false };
  if (name === 'retire_worker') return { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
  return { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
}
