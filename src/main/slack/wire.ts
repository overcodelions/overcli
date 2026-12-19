// Build the Slack bridge over the engines — shared by the app (index.ts) and
// `overcli serve` (cli/engines.ts), so the two hosts cannot drift on how an
// answer reaches a run or how a rejection settles its batch item.

import { setOrgTierModels } from '../../shared/flows/tierModels';
import { adminReply, statusReply } from './statusReply';
import { initialsPicture } from '../../shared/flows/avatars';
import { log } from '../diagnostics';
import { collectKnownSecretValues, redactSecrets, setOutboundScrub } from '../secretScrub';
import { isEphemeralMessage } from '../../shared/org/ephemeral';
import type { FlowRuntimeImpl } from '../flows/runtime';
import type { OrchestratorImpl } from '../flows/orchestrator';
import type { WorkerEngine } from '../flows/workerEngine';
import { SlackBridge, TRIGGER_DROP_ACTION, TRIGGER_POST_ACTION, TRIGGER_RETRY_ACTION, type SlackBridgeStatus } from './slackBridge';
import { configuredSlackToken } from './slackSettings';
import { fileThreadStore } from './threadStore';
import { createOrgService, rejectWorkerRun, type OrgEngines } from '../org/wire';
import { reachesOutside, type OrgService } from '../org/orgService';
import { createToken, fileAccessStore, fileAuditStore, linkTokensToSlack, listTokens, loadOrgPolicy, revokeToken, revokeTokensFor, updateOrgFile } from '../org/orgStores';
import { AccessService } from '../org/accessService';
import { SlackCommands, type TeamCardRef } from './slackCommands';
import { SsoService, SSO_CLIENT_SECRET_ENV } from '../org/sso';
import { ConnectionsService } from '../org/connections';
import { ToolSignIn } from '../org/toolSignIn';
import { installTool, installedToolUrl, uninstallTool } from '../org/tools';
import { TestSystemsService, testSystemsServerScript } from '../org/testSystems';
import { checkSystem, discoverSystem } from '../org/testSystemsServer';
import { TEST_SYSTEMS_FILE, TEST_SYSTEMS_VERSION, TEST_SYSTEMS_TOOL, type TestSystemsFile } from '../../shared/testSystems';
import { makeNotifyPerson, type NotifyPerson } from './notifyPerson';
import { shortfall, talkNotInPack, taskAfterRetries } from '../../shared/flows/team';
import type { AboutCard } from './aboutCards';
import { deliverText, postedName, slug } from './deliver';
import { isMissingScope, setChannelGuard, slackConnectCheck, listPeople, unescapeSlack, downloadFile, fetchMessage, fetchRecent, openIm, fetchThread, deleteMessage, addReaction, lookupByEmail, openView, permalink, postMessage, slackRead, updateMessage, uploadFile } from './slackApi';
import { FrontDoor, namedWorker, type FrontDoorState, type FrontDoorWorker } from './frontDoor';
import { isEmptyAudience } from '../../shared/org/policy';
import { answerGeneral, routeRequest } from './frontDoorRoute';
import { freshEnough, libraryCandidates, matchExisting, matchWork, whenText, type WorkCandidate } from './existingWork';
import { answerFromWork, type AnswerSource } from './existingAnswer';
import { drafterDepsFor } from '../org/hireDraft';
import { canManage, canSee, inAudience, isAdmin, type AudienceRole, type OrgCaller } from '../../shared/org/policy';
import { managerFor } from '../../shared/flows/org';
import { asksForOk, type ProcessPerson, type ProcessState } from '../../shared/org/process';
import { ProcessService } from '../org/processes';
import { jsonOrgStore } from '../org/orgStores';
import fs from 'node:fs';
import { filedCopyOf, workerFilesDir } from '../flows/workerFiles';
import { teamTaskDir } from '../flows/teamsStore';
import path from 'node:path';
import { TriggerService, triggerFiles } from '../org/triggers';
import { callTool, callToolEach, forWorker } from '../org/mcpDirect';
import { slugOf } from '../org/ciWatch';
import type { ConnectedRepo } from '../org/repos';
import { readClaudeMcpServers } from '../mcpConfig';
import { serverToolConfig } from '../org/toolGateway';
import { fileDigestState, orgDir } from '../org/orgStores';
import { digestDue } from '../org/orgService';
import { Store } from '../store';
import { setOrgModelDefaults } from '../../shared/modelCatalog';
import { ceilingPreview } from '../../shared/flows/modelCeiling';
import { isCodingWorker, workerSlackTag } from '../../shared/flows/worker';
import { loadAllFlows } from '../flows/storage';
import { setProviderModels } from '../backends/providerModels';
import { changesOfRun } from '../org/runChanges';

/// How long someone's pause in typing is: past it, what they sent is one
/// request. Asked directly, every request waits this long, so it's short; a
/// watched channel answers unasked, and can wait for a slower typist.
const QUIET_MS = 5000;
const WATCHED_QUIET_MS = 12_000;
/// A watched channel's message that already reads as a whole question.
const QUICK_QUIET_MS = 4000;

/// Whoever else is in a channel: someone with no access of their own. What
/// they can see is what a reply in the channel may draw on.
const EVERYONE: OrgCaller = { name: 'everyone in the channel', admin: false };
/// How long a question's candidates are reused, between answering it and
/// looking it up.
const CANDIDATES_TTL_MS = 60_000;

export function createSlackBridge(engines: {
  flowRuntime: Pick<FlowRuntimeImpl, 'getRun' | 'listRuns' | 'steerRun' | 'resumeRun' | 'abortRun' | 'runIdForConversation'>;
  orchestrator: Pick<OrchestratorImpl, 'get' | 'rejectItem'>;
  workerEngine: Pick<WorkerEngine, 'roster'>;
  onStatus?: (status: SlackBridgeStatus) => void;
}): SlackBridge {
  const { flowRuntime, orchestrator, workerEngine } = engines;
  const tokens = () => ({ bot: configuredSlackToken('bot'), app: configuredSlackToken('app') });
  return new SlackBridge({
    tokens,
    expectedTeamId: () => loadOrgPolicy().policy.slackTeamId,
    workers: () => workerEngine.roster(),
    getRun: (id) => flowRuntime.getRun(id),
    listRuns: () => flowRuntime.listRuns(),
    steerRun: (args) => flowRuntime.steerRun(args),
    resumeRun: (args) => flowRuntime.resumeRun(args),
    rejectRun: (runId) => rejectWorkerRun({ flowRuntime, orchestrator }, runId),
    runChanges: async (runId, diff) => {
      const run = flowRuntime.getRun(runId);
      return run ? changesOfRun(run, { diff }) : null;
    },
    store: fileThreadStore,
    standIn: () => loadOrgPolicy().policy.admins[0],
    onStatus: engines.onStatus,
    log: (level, message) => {
      const t = tokens();
      const known = collectKnownSecretValues(process.env, [t.bot, t.app]);
      log(level, 'slack', redactSecrets(message, known).text);
    },
  });
}

/// A file a worker's reply names, to attach. Only ever one in the worker's own
/// files, with links resolved first: a reply naming `/etc/passwd`, or a link it
/// planted pointing out, sends nothing. One a run left in the workspace is sent
/// from the copy filed under the worker.
function ownFile(workerId: string, file: string, maxBytes: number): Buffer | null {
  try {
    const root = fs.realpathSync(workerFilesDir(workerId));
    const inside = (p: string | null): string | null => {
      if (!p || !fs.existsSync(p)) return null;
      const real = fs.realpathSync(p);
      return real.startsWith(root + path.sep) ? real : null;
    };
    const real = inside(file) ?? inside(filedCopyOf(workerId, file));
    if (!real) return null;
    const st = fs.statSync(real);
    return st.isFile() && st.size <= maxBytes ? fs.readFileSync(real) : null;
  } catch {
    return null;
  }
}

/// The org control plane and its Slack commands, built together because each
/// needs the other: hires waiting on approval are announced in Slack, and the
/// Slack commands act through the control plane.
/// A worker's run telling someone in Slack, through the server.
export type { NotifyPerson } from './notifyPerson';

export function createOrgControl(
  engines: OrgEngines,
  slack: SlackBridge,
  /// Who the Slack front door takes requests from. The org's server: anyone
  /// in the workspace. The desktop: its owner only (`slackOwnerId`), since
  /// the work runs on their laptop and their model account.
  options: { frontDoorOwner?: () => string | undefined } = {},
): { org: OrgService; commands: SlackCommands; access: AccessService; sso: SsoService; triggers: TriggerService; frontDoor: FrontDoor; connections: ConnectionsService; processes: ProcessService; testSystems: TestSystemsService; notifyPerson: NotifyPerson } {
  let commands: SlackCommands | null = null;
  // What workers say to people is scrubbed of credentials, by the org's rule:
  // the patterns, the environment's secrets, and every stored one whatever
  // it is called.
  setOutboundScrub({
    enabled: () => loadOrgPolicy().policy.redactSecrets,
    known: () => [...(engines.secrets?.values() ?? []), configuredSlackToken('bot'), configuredSlackToken('app')],
    // An ephemeral worker's messages lose personal data too: posted under its
    // name, signed with it, or in a thread it is talking in.
    personal: (ctx) => isEphemeralMessage(ctx, engines.workerEngine.roster(), loadOrgPolicy().policy),
    // No more code in one message than the org allows: the rest is in the
    // console. The org's server only: the desktop's Slack is its owner's.
    codeLines: () => (options.frontDoorOwner ? 0 : loadOrgPolicy().policy.slackCodeLines),
  });
  // Nothing posted into a channel shared with another organisation unless
  // the org allows it. The org's server only, as above.
  setChannelGuard(
    options.frontDoorOwner
      ? null
      : {
          allowExternal: () => loadOrgPolicy().policy.externalSlackChannels,
          isExternal: slackConnectCheck((message) => log('warn', 'slack', message)),
        },
  );
  // Model ids as the server's provider (Bedrock, Vertex) names them.
  setProviderModels(() => loadOrgPolicy().policy.providerModels);
  // Which model each tier means here (Setup → Models), over the machine's own settings.
  setOrgModelDefaults(() => loadOrgPolicy().policy.modelDefaults);
  // The org's own tiers (Setup → Models): a step or worker turn at a tier set
  // there runs on its model, from whichever provider (shared/flows/tierModels.ts).
  setOrgTierModels(() => loadOrgPolicy().policy.tierModels);
  // Each person's own Google Drive. Its client comes from Setup → Secrets
  // (or the environment); its encryption key stays in the secrets store.
  const secrets = engines.secrets;
  const connections =
    engines.connections ??
    new ConnectionsService({
      dir: () => orgDir(),
      publicUrl: () => loadOrgPolicy().policy.publicUrl,
      ...(secrets ? { privateSecrets: { get: (name) => secrets.getPrivate(name), set: (name, value) => secrets.setPrivate(name, value) } } : {}),
      log: (message) => log('info', 'org', message),
    });
  // Remote tools an admin signs in to once for everyone, sealed with the
  // same key; renewed on a timer so the header workers read stays good.
  const toolSignIn =
    engines.toolSignIn ??
    new ToolSignIn({
      dir: () => orgDir(),
      publicUrl: () => loadOrgPolicy().policy.publicUrl,
      sealKey: () => connections.encryptionKey(),
      install: (name, url, token) => installTool({ name, kind: 'http', url, headers: { Authorization: `Bearer ${token}` } }),
      installedUrl: (name) => installedToolUrl(name),
      log: (message) => log('info', 'org', message),
    });
  toolSignIn.keepFresh();
  let triggers: TriggerService | null = null;
  const access = new AccessService({
    policy: () => loadOrgPolicy().policy,
    ssoRequired: () => !!loadOrgPolicy().policy.sso?.required && !!loadOrgPolicy().policy.publicUrl,
    store: fileAccessStore,
    tokens: {
      create: (args) => createToken(args),
      revokeFor: (id) => revokeTokensFor(id),
      revoke: (id) => revokeToken(id),
      list: () => listTokens(),
      link: (name, admin, id, slackName) => linkTokensToSlack(name, admin, id, slackName),
    },
    linkManagers: (name, id, slackName) => org.linkManagers(name, id, slackName),
    // Workers a ceiling would hold: enabled, not lifted, not writing code.
    ceilingPreview: () =>
      ceilingPreview(
        engines.workerEngine.roster().filter((w) => w.enabled && !w.aboveModelCeiling && !isCodingWorker(w)),
        loadAllFlows({ projectPaths: Store.load().projects.map((p) => p.path) }),
      ),
    updateOrg: (mutate) => updateOrgFile(mutate),
    orgFileExists: () => loadOrgPolicy().fromFile,
    slackTeamId: () => slack.teamId(),
    record: (caller, what) =>
      fileAuditStore.append({ at: Date.now(), by: caller.name, ...(caller.slackUserId ? { slackUserId: caller.slackUserId } : {}), what }),
    slack: {
      // Slack is optional: without a connected bot the DM is simply not
      // sent, and the console shows the link to hand over instead.
      dmInvite: async (invite, link, orgName) => (slack.teamId() && commands ? commands.dmInvite(invite, link, orgName) : false),
      askAdmins: (request, admins, orgName) => {
        if (slack.teamId()) commands?.askAdmins(request, admins, orgName);
      },
      tellRequester: (id, text) => {
        if (slack.teamId()) commands?.tellRequester(id, text);
      },
      dmLinkSlack: async (id, linkId, signedInAs, orgName) => (slack.teamId() && commands ? commands.dmLinkSlack(id, linkId, signedInAs, orgName) : false),
    },
  });
  const org = createOrgService({
    ...engines,
    connections,
    // Read when Setup → Tuning opens, long after the door below is made.
    missedAsks: () => frontDoor.missedAsks(),
    toolSignIn,
    triggers: () => triggers,
    health: () => {
      const s = slack.getStatus();
      return [
        ...(engines.health?.() ?? []),
        {
          name: 'Slack',
          ok: s.enabled ? s.connected : null,
          detail: !s.enabled
            ? 'Off. Questions and approvals wait in the console.'
            : s.connected
              ? `Connected to ${s.team ?? 'Slack'}. ${s.openThreads} DM${s.openThreads === 1 ? '' : 's'} waiting on managers.`
              : `Not connected${s.error ? `: ${s.error}` : '.'}`,
        },
        ...(loadOrgPolicy().policy.sso
          ? (() => {
              const st = sso.status();
              return [{ name: 'Company sign-in', ok: st.enabled, detail: st.enabled ? `Through ${st.provider}${st.required ? ', for everyone' : ''}.` : st.problem ?? 'Not set up.' }];
            })()
          : []),
      ];
    },
  }, {
    onHireAwaitingApproval: (hire, approvers) => commands?.notifyApprovers(hire, approvers),
    onHireDecided: (hire, outcome) => commands?.notifyDecided(hire, outcome),
    onToolsWanted: (hire, tools, admins) => commands?.notifyToolsWanted(hire, tools, admins),
    onToolRequest: (r, admins) => commands?.notifyToolRequest(r, admins),
    onToolRequestDecided: (r) => commands?.notifyToolRequestDecided(r),
    onToolTrouble: (t, admins) => commands?.notifyToolTrouble(t, admins),
    onAskDone: (ask) => {
      commands?.askAnswered(ask);
      // A trigger's work finished and written up: out where its first answer went.
      if (ask.via === 'trigger' && ask.handedBack && ask.replyTo?.startsWith('ask:')) {
        void triggers?.handedBack(ask.replyTo.slice('ask:'.length), ask.status === 'answered' ? { ok: true, reply: ask.reply ?? '' } : { ok: false, error: ask.error ?? 'it could not answer.' });
      }
    },
  });
  // The Monday digest: to everyone who manages a worker, and the admins.
  const digestTimer = setInterval(() => {
    const policy = loadOrgPolicy().policy;
    const week = digestDue(Date.now(), policy.timezone, fileDigestState.lastWeek());
    if (!week || !commands || !slack.getStatus().connected) return;
    fileDigestState.sent(week);
    const people = new Set([...policy.admins, ...engines.workerEngine.roster().filter((w) => w.enabled).map((w) => w.manager?.slackUserId).filter((id): id is string => !!id)]);
    for (const id of people) void commands.sendDigest(id).catch(() => false);
  }, 15 * 60_000);
  digestTimer.unref?.();
  slack.setAlwaysAllow((slackUserId, runId) => {
    const policy = loadOrgPolicy().policy;
    const name = (policy.people?.[slackUserId] as { name?: string } | undefined)?.name ?? slackUserId;
    return org.alwaysAllowStep({ slackUserId, name, admin: isAdmin(policy, { slackUserId, name, admin: false }) }, runId);
  });
  commands = new SlackCommands({
    // Replies under a worker's results go to it (the door is made below).
    adoptThread: (channel, threadTs, worker) => frontDoor.adopt(channel, threadTs, worker),
    askInThread: (channel, threadTs, user, workerId, text) => frontDoor.askIn(channel, threadTs, user, workerId, text),
    // The pack's summary, read against the pack itself: what the team found,
    // said for whoever asked, with its labels named.
    plainPack: async (task) => {
      if (!task.pack) return null;
      const sources: AnswerSource[] = [
        { label: `${task.teamName}'s summary of what it found`, who: task.teamName, body: task.pack.summary },
        { label: `${task.teamName}'s pack, for what its labels mean`, who: task.teamName, body: packText(task.id) },
      ].filter((x) => x.body.trim());
      const got = await answerFromWork(drafterDepsFor(engines.runner), `What did ${task.teamName} find? The request was: ${task.title ?? task.brief}`, sources);
      return got?.text ?? null;
    },
    processes: () => processes,
    processDms: (() => {
      const store = jsonOrgStore<Record<string, Array<{ channel: string; ts: string }>>>('process-decision-dms.json', () => ({}));
      return { load: () => store.load(), save: (all) => store.save(all) };
    })(),
    org,
    access,
    policy: () => loadOrgPolicy().policy,
    botToken: () => configuredSlackToken('bot'),
    teamId: () => slack.teamId(),
    log: (level, message) => log(level, 'slack', message),
    readFile: (file, maxBytes) => {
      try {
        return fs.statSync(file).size <= maxBytes ? fs.readFileSync(file) : null;
      } catch {
        return null;
      }
    },
    libraryUrl: () => loadOrgPolicy().policy.publicUrl ?? null,
    places: () => {
      const store = Store.load();
      return [...store.workspaces.map((w) => ({ name: w.name, path: w.rootPath })), ...store.projects.map((x) => ({ name: x.name, path: x.path }))];
    },
    teamThreads: (() => {
      const store = jsonOrgStore<Record<string, string>>('team-question-threads.json', () => ({}));
      return { load: () => store.load(), save: (all) => store.save(all) };
    })(),
    teamCards: (() => {
      const store = jsonOrgStore<Record<string, TeamCardRef>>('team-cards.json', () => ({}));
      return { load: () => store.load(), save: (all) => store.save(all) };
    })(),
    pieceLook: (runId) => {
      const run = engines.flowRuntime.getRun(runId);
      if (!run) return null;
      const activity = engines.runActivity?.list(runId) ?? [];
      const said = activity.filter((x) => x.kind === 'tool' || x.kind === 'said').at(-1);
      const words = activity.filter((x) => x.kind === 'said').at(-1)?.text;
      const waitingOn = run.state.kind === 'paused' ? run.flowSnapshot.steps.find((s) => s.id === (run.state as { nextStepId?: string }).nextStepId) : undefined;
      return { ...(said ? { last: { text: said.text, at: said.at } } : {}), ...(words ? { said: words } : {}), ...(waitingOn ? { reaches: reachesOutside(waitingOn) } : {}) };
    },
    // A file in the task's own folder, by a plain name, links resolved.
    teamFile: (taskId, name, maxBytes) => {
      // Folders allowed ("pack/report.html"); no hidden parts or `..`, and
      // links resolved below keep it inside the task's own folder.
      if (!/^[\w.-]{1,40}$/.test(taskId) || !/^[\w. ()/-]{1,300}$/.test(name) || name.split('/').some((p) => !p || p.startsWith('.'))) return null;
      try {
        const root = fs.realpathSync(teamTaskDir(taskId));
        const real = fs.realpathSync(path.join(root, name));
        if (!real.startsWith(root + path.sep)) return null;
        const st = fs.statSync(real);
        return st.isFile() && st.size <= maxBytes ? fs.readFileSync(real) : null;
      } catch {
        return null;
      }
    },
  });
  slack.setCommands(commands);
  slack.setThreadFor((runId) => org.slackThreadFor({ runId }));
  // Cards a restart left behind catch up once Slack has had a moment to connect.
  const catchUp = setTimeout(() => commands?.refreshTeamCards(engines.teams?.()?.list().tasks ?? []), 8000);
  catchUp.unref?.();
  const sso = new SsoService({
    sso: () => loadOrgPolicy().policy.sso,
    publicUrl: () => loadOrgPolicy().policy.publicUrl,
    clientSecret: () => process.env[SSO_CLIENT_SECRET_ENV]?.trim() || undefined,
    // org.json's people first; then Slack, which knows everyone's work email.
    resolvePerson: async (email) => {
      const listed = loadOrgPolicy().policy.people[email];
      if (listed) return { slackUserId: listed };
      const bot = configuredSlackToken('bot');
      if (!bot) return null;
      const found = await lookupByEmail(bot, email);
      if (!found.ok) {
        log('info', 'org', `Company sign-in: no Slack member for this email (${found.error}).`);
        return null;
      }
      return { slackUserId: found.data.id, name: found.data.name };
    },
    signIn: (person) => access.signInWithSso(person),
  });
  // Apps workers QA, signed in by the test-systems tool (testSystems.ts).
  const testSystemsStore = jsonOrgStore<TestSystemsFile>(TEST_SYSTEMS_FILE, () => ({ version: TEST_SYSTEMS_VERSION, systems: [] }));
  const testSystems = new TestSystemsService({
    load: () => testSystemsStore.load(),
    save: (f) => testSystemsStore.save(f),
    file: () => path.join(orgDir(), TEST_SYSTEMS_FILE),
    isAdmin: (c) => isAdmin(loadOrgPolicy().policy, c),
    tools: {
      install: (input) => installTool(input),
      uninstall: (name) => uninstallTool(name),
      env: () => {
        const env = readClaudeMcpServers()[TEST_SYSTEMS_TOOL]?.env;
        if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
        return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));
      },
    },
    serverScript: testSystemsServerScript,
    check: checkSystem,
    discover: discoverSystem,
    record: (caller, what) => fileAuditStore.append({ at: Date.now(), by: caller.name, ...(caller.slackUserId ? { slackUserId: caller.slackUserId } : {}), what }),
  });
  // Work moving between teams and people's decisions. A team stage briefs
  // its team as the stage's owner; a people stage DMs its deciders.
  const processes = new ProcessService({
    store: jsonOrgStore<ProcessState>('processes.json', () => ({ processes: [], items: [] })),
    teams: () => {
      const roster = engines.workerEngine.roster();
      return (engines.teams?.()?.list().teams ?? [])
        .filter((t) => !t.disbanded)
        .map((t) => {
          const lead = t.members.map((m) => managerFor(roster, m.workerId)).find(Boolean);
          return { id: t.id, name: t.name, ...(lead ? { owner: { name: lead.name, ...(lead.slackUserId ? { slackUserId: lead.slackUserId } : {}) } } : {}) };
        });
    },
    task: (taskId) => {
      const t = taskAfterRetries(engines.teams?.()?.list().tasks ?? [], taskId);
      if (!t) return null;
      // A pack that fell short and nobody signed off holds the process.
      const short = t.status === 'done' && !t.packAccepted ? shortfall(t) : null;
      return {
        id: t.id,
        status: short ? 'failed' : t.status,
        ...(t.title ? { title: t.title } : {}),
        ...(t.pack ? { pack: { summary: t.pack.summary, files: t.pack.files } } : {}),
        ...(talkNotInPack(t) ? { discussed: true } : {}),
        ...(t.code?.branch ? { branch: t.code.branch } : {}),
        ...(short ? { error: `Its pack fell short${short.why ? `: ${short.why}` : '.'}` } : t.error ? { error: t.error } : {}),
        ...(t.waiting ? { waiting: t.waiting.message } : {}),
      };
    },
    brief: (teamId, text, by, code, slackThread) => {
      const teams = engines.teams?.();
      if (!teams) return { ok: false, error: 'Teams are not running here.' };
      const res = teams.brief(teamId, text, [], code?.projectPath, { requestedBy: by, ...(code?.startFrom ? { startFrom: code.startFrom } : {}), ...(slackThread ? { slackThread } : {}) });
      return res.ok ? { ok: true, taskId: res.task.id } : res;
    },
    readFile: (taskId, name) => {
      const res = engines.teams?.()?.readFile(taskId, name);
      return res?.ok ? res.body : null;
    },
    cancelTask: (taskId) => void engines.teams?.()?.cancel(taskId),
    cancelAsk: (askId) => void org.cancelAsk(askId),
    workerAccess: (caller, workerId) => {
      const policy = loadOrgPolicy().policy;
      const roster = engines.workerEngine.roster();
      return canManage(policy, roster, workerId, caller) ? 'manage' : canSee(policy, roster, workerId, caller) ? 'see' : null;
    },
    workers: () => {
      const roster = engines.workerEngine.roster();
      return roster
        .filter((w) => w.enabled)
        .map((w) => {
          const lead = managerFor(roster, w.id);
          return { id: w.id, name: w.name, ...(lead ? { owner: { name: lead.name, ...(lead.slackUserId ? { slackUserId: lead.slackUserId } : {}) } } : {}) };
        });
    },
    // Whoever put the worker in the stage could see it then (the process
    // checks), so its visibility doesn't stop it now. It acts on the work as
    // from its manager only when its manager put it there; otherwise it
    // takes it as a proposal, as from anyone else.
    askWorker: (workerId, text, by, trusted, conversation) => {
      const started = org.startAsk({ name: by.name, ...(by.slackUserId ? { slackUserId: by.slackUserId } : {}), admin: true }, workerId, text, 'console', undefined, undefined, conversation, undefined, !trusted);
      if (!started.ok) return started;
      started.done.catch(() => {});
      return { ok: true, askId: started.askId };
    },
    workerTask: (askId) => {
      const found = org.askStatus({ name: 'overcli', admin: true }, askId);
      if (!found.ok) return null;
      const ask = found.ask;
      if (ask.status === 'working') return { status: 'running' };
      if (ask.status === 'failed') return { status: 'failed', ...(ask.error ? { error: ask.error } : {}) };
      // It answered by starting work: done when that work ends.
      const progress = ask.orchestrationId ? org.errandProgress(ask.orchestrationId) : null;
      if (progress && !progress.done) {
        if (progress.items.some((i) => i.status === 'proposed')) return { status: 'waiting', waiting: 'its plan waits for an OK' };
        const paused = progress.items.find((i) => i.paused);
        return paused ? { status: 'waiting', waiting: paused.paused } : { status: 'running' };
      }
      // It answered without starting anything, and stops for an OK: the
      // process asks the stage's owner rather than handing the proposal on.
      if (!ask.orchestrationId && !ask.launched && asksForOk(ask.reply)) return { status: 'waiting', waiting: 'it asks for an OK before it goes ahead', asksApproval: ask.reply ?? '' };
      const links = progress?.links ?? [];
      return {
        status: 'done',
        title: ask.workerName,
        pack: { summary: [ask.reply ?? '', links.length ? `Links: ${links.join(' ')}` : ''].filter(Boolean).join('\n\n'), files: [] },
      };
    },
    isAdmin: (caller) => isAdmin(loadOrgPolicy().policy, caller),
    groupMembers: (groupId) => org.directory().groups.find((g) => g.id === groupId)?.members ?? [],
    hasRole: (person, roles) => inAudience(loadOrgPolicy().policy, { name: person.name, admin: false, ...(person.slackUserId ? { slackUserId: person.slackUserId } : {}) }, { roles: roles as AudienceRole[] }),
    notify: (to, text, decide, thread) => void commands?.processNotify(to, text, decide, thread),
    decided: (itemId, stageId, text, final) => void commands?.processDecided(itemId, stageId, text, final),
    log: (message) => log('info', 'org', message),
  });
  processes.start();
  // Workers acting on business events: watches, webhooks, Slack channels.
  triggers = new TriggerService({
    // A question typed over a few messages is answered once, as one.
    quietMs: WATCHED_QUIET_MS,
    quickQuietMs: QUICK_QUIET_MS,
    progress: (id) => org.errandProgress(id),
    handTo: (hand, ev) => {
      const brief = ev.url ? `${ev.text}\n\nSource: ${ev.url}` : ev.text;
      if (hand.kind === 'process') {
        const res = processes.submit({ name: ev.triggerName }, hand.processId, { title: ev.title, brief, source: 'trigger', ...(ev.url ? { sourceUrl: ev.url } : {}) });
        return res.ok ? { ok: true, label: `${res.process.name} (${res.process.stages[0].name})` } : res;
      }
      const teams = engines.teams?.();
      const team = teams?.list().teams.find((t) => t.id === hand.teamId && !t.disbanded);
      if (!teams || !team) return { ok: false, error: 'That team is gone.' };
      const roster = engines.workerEngine.roster();
      const lead = team.members.map((m) => managerFor(roster, m.workerId)).find(Boolean);
      const res = teams.brief(team.id, brief, [], undefined, lead ? { requestedBy: { name: lead.name, ...(lead.slackUserId ? { slackUserId: lead.slackUserId } : {}) } } : {});
      return res.ok ? { ok: true, label: `${team.name} (a team task)` } : res;
    },
    ...triggerFiles(orgDir()),
    worker: (id) => {
      const w = engines.workerEngine.roster().find((x) => x.id === id);
      return w ? { id: w.id, name: w.name, enabled: w.enabled, tagline: workerSlackTag(w), avatarUrl: w.avatarUrl ?? initialsPicture(w.id, w.name) } : null;
    },
    ask: (workerId, triggerName, text, startsOnItsOwn, about) => {
      const started = org.startAsk({ name: triggerName, admin: true }, workerId, text, 'trigger', undefined, undefined, undefined, about?.said, false, startsOnItsOwn, about ? { ...(about.slackUserId ? { slackUserId: about.slackUserId } : {}), where: about.where } : undefined);
      return started.ok
        ? { ok: true, askId: started.askId, done: started.done.then((r) => (r.ok ? { ok: true as const, reply: r.reply, launched: r.launched, ...(r.choices?.length ? { choices: r.choices } : {}), ...(r.orchestrationId ? { orchestrationId: r.orchestrationId } : {}) } : r)) }
        : started;
    },
    // With the tool gateway on, on the server's own key: the shared one may not call.
    // A worker's watch starts its tool as the worker would: its cloud role.
    toolConfig: (name, workerId) => {
      const config = readClaudeMcpServers()[name];
      return config ? forWorker(serverToolConfig(config), name, workerId) : null;
    },
    callTool,
    callToolEach,
    connectedRepos: () => {
      const list = org.repoList({ name: 'overcli', admin: true });
      if (!list.ok) return [];
      return (list as { repos: ConnectedRepo[] }).repos.flatMap((r) => {
        const slug = slugOf(r);
        return slug ? [{ owner: slug.owner, name: slug.name }] : [];
      });
    },
    slack: {
      post: async (channel, text, threadTs, as) => {
        const bot = configuredSlackToken('bot');
        if (!bot || !slack.teamId()) return false;
        let res = await postMessage(bot, { channel, text, ...(threadTs ? { threadTs } : {}), ...(as ? { username: postedName(as.name, as.tagline), ...(as.iconUrl ? { iconUrl: as.iconUrl } : {}) } : {}) });
        // An app installed before it could post under another name: as
        // itself, the worker's name in front unless the text already leads with it.
        if (!res.ok && as && isMissingScope(res.error)) res = await postMessage(bot, { channel, text: text.startsWith(`*${as.name}*`) ? text : `*${as.name}:* ${text}`, ...(threadTs ? { threadTs } : {}) });
        if (!res.ok) log('warn', 'slack', `A trigger could not post to ${channel}: ${res.error}`);
        return res.ok;
      },
      reply: async (workerId, channel, threadTs, text, as, asked) => {
        const bot = configuredSlackToken('bot');
        if (!bot || !slack.teamId()) return false;
        let posted = false;
        // No `people`: what set it off can be anyone's words, so it tags no one.
        await deliverText(
          {
            post: async (c, said, ts) => {
              let res = await postMessage(bot, { channel: c, text: said, threadTs: ts, username: postedName(as.name, as.tagline), ...(as.iconUrl ? { iconUrl: as.iconUrl } : {}) });
              if (!res.ok && isMissingScope(res.error)) res = await postMessage(bot, { channel: c, text: `*${as.name}:* ${said}`, threadTs: ts });
              if (!res.ok) log('warn', 'slack', `A trigger could not post to ${c}: ${res.error}`);
              posted ||= res.ok;
            },
            upload: async (c, ts, filename, bytes) => {
              const res = await uploadFile(bot, { channel: c, threadTs: ts, filename, bytes, as });
              if (!res.ok) log('warn', 'slack', `A trigger could not attach ${filename}: ${res.error}`);
              return res.ok;
            },
            readFile: () => null,
            workerFile: ownFile,
            showUrls: true,
            attachNamed: true,
          },
          channel,
          threadTs,
          as.name,
          text,
          `${slug(as.name)}-answer.md`,
          workerId,
          as,
          false,
          asked,
        );
        return posted;
      },
      postTs: async (channel, text, threadTs, as, blocks) => {
        const bot = configuredSlackToken('bot');
        if (!bot || !slack.teamId()) return null;
        const who = as ? { username: postedName(as.name, as.tagline), ...(as.iconUrl ? { iconUrl: as.iconUrl } : {}) } : {};
        let res = await postMessage(bot, { channel, text, threadTs, ...who, ...(blocks ? { blocks } : {}) });
        if (!res.ok && as && isMissingScope(res.error)) res = await postMessage(bot, { channel, text, threadTs, ...(blocks ? { blocks } : {}) });
        return res.ok ? res.data.ts : null;
      },
      update: async (channel, ts, text, blocks) => {
        const bot = configuredSlackToken('bot');
        if (!bot) return false;
        // A section collapses behind "Show more" unless it says to expand: the
        // text alone, as a post sends it, never does.
        const res = await updateMessage(bot, { channel, ts, text, blocks: blocks?.length ? blocks : [{ type: 'section', text: { type: 'mrkdwn', text }, expand: true }] });
        return res.ok;
      },
      remove: async (channel, ts) => {
        const bot = configuredSlackToken('bot');
        if (!bot) return false;
        return (await deleteMessage(bot, { channel, ts })).ok;
      },
      message: async (channel, ts) => {
        const bot = configuredSlackToken('bot');
        if (!bot) return null;
        const res = await fetchMessage(bot, channel, ts);
        return res.ok ? res.data : null;
      },
      thread: async (channel, threadTs) => {
        const bot = configuredSlackToken('bot');
        if (!bot) return null;
        const res = await fetchThread(bot, channel, threadTs);
        return res.ok ? res.data.map((m) => ({ ts: m.ts, ...(m.user ? { user: m.user } : {}), ...(m.username ? { name: m.username } : {}), text: m.text })) : null;
      },
      react: async (channel, ts, name) => {
        const bot = configuredSlackToken('bot');
        if (!bot) return false;
        const res = await addReaction(bot, { channel, ts, name });
        if (!res.ok) log('warn', 'slack', `A trigger could not react in ${channel}: ${res.error}`);
        return res.ok;
      },
      dm: async (slackUserId, text) => {
        const bot = configuredSlackToken('bot');
        if (!bot) return false;
        const im = await openIm(bot, slackUserId);
        if (!im.ok) return false;
        const res = await postMessage(bot, { channel: im.data, text });
        if (!res.ok) log('warn', 'slack', `A trigger could not DM ${slackUserId}: ${res.error}`);
        return res.ok;
      },
      botUserId: () => slack.botUserId(),
    },
    tellOwner: async (workerId, text, choices, replyTo) => {
      const bot = configuredSlackToken('bot');
      const to = org.managerSlackId(workerId);
      const w = engines.workerEngine.roster().find((x) => x.id === workerId);
      if (!bot || !to || !w) return false;
      const im = await openIm(bot, to);
      if (!im.ok) return false;
      const icon = w.avatarUrl ?? initialsPicture(w.id, w.name);
      let res = await postMessage(bot, { channel: im.data, text, username: w.name, ...(icon ? { iconUrl: icon } : {}) });
      if (!res.ok && isMissingScope(res.error)) res = await postMessage(bot, { channel: im.data, text });
      if (!res.ok) {
        log('warn', 'slack', `A trigger could not tell ${w.name}'s manager: ${res.error}`);
        return false;
      }
      // A reply in that DM is for the worker, with the DM as its context, and
      // the answers it offered are one tap each there.
      frontDoor.adopt(res.data.channel, res.data.ts, { id: w.id, name: w.name }, replyTo);
      await frontDoor.offer(res.data.channel, res.data.ts, w.name, choices).catch(() => undefined);
      return true;
    },
    limitNotice: async (workerId, triggerId, text) => {
      const bot = configuredSlackToken('bot');
      const to = org.managerSlackId(workerId);
      const w = engines.workerEngine.roster().find((x) => x.id === workerId);
      if (!bot || !to || !w) return false;
      const im = await openIm(bot, to);
      if (!im.ok) return false;
      const icon = w.avatarUrl ?? initialsPicture(w.id, w.name);
      const blocks = [
        { type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2990) } },
        { type: 'actions', elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Try the skipped ones now' }, action_id: TRIGGER_RETRY_ACTION, value: triggerId }] },
      ];
      let res = await postMessage(bot, { channel: im.data, text, blocks, username: w.name, ...(icon ? { iconUrl: icon } : {}) });
      if (!res.ok && isMissingScope(res.error)) res = await postMessage(bot, { channel: im.data, text, blocks });
      if (!res.ok) log('warn', 'slack', `A trigger's limit notice could not reach ${w.name}'s manager: ${res.error}`);
      return res.ok;
    },
    review: async (workerId, deliverableId, text, inThread) => {
      const bot = configuredSlackToken('bot');
      const to = org.managerSlackId(workerId);
      const w = engines.workerEngine.roster().find((x) => x.id === workerId);
      if (!bot || !to || !w) return null;
      const im = await openIm(bot, to);
      if (!im.ok) return null;
      const icon = w.avatarUrl ?? initialsPicture(w.id, w.name);
      const thread = inThread ? { threadTs: inThread.ts } : {};
      const blocks = [
        { type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2990) } },
        { type: 'actions', elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Post it to the thread' }, action_id: TRIGGER_POST_ACTION, value: deliverableId },
          { type: 'button', text: { type: 'plain_text', text: 'Don’t post' }, action_id: TRIGGER_DROP_ACTION, value: deliverableId },
        ] },
      ];
      let res = await postMessage(bot, { channel: im.data, text, blocks, ...thread, username: w.name, ...(icon ? { iconUrl: icon } : {}) });
      if (!res.ok && isMissingScope(res.error)) res = await postMessage(bot, { channel: im.data, text, blocks, ...thread });
      if (!res.ok) {
        log('warn', 'slack', `A test-mode answer could not reach ${w.name}'s manager: ${res.error}`);
        return null;
      }
      // Replies under the card change the answer (setReviewReply below).
      return { channel: res.data.channel, ts: inThread ? inThread.ts : res.data.ts };
    },
    // On the console's Slack page too, not only what came through the door.
    heard: (m) => void frontDoor.heard(m).catch((err: unknown) => log('warn', 'slack', `A trigger's Slack message could not be logged: ${String(err)}`)),
    log: (message) => log('info', 'org', message),
  });
  slack.setEventTap((ev) => triggers?.slackEvent(ev) ?? false);
  // Try the skipped ones now: only the worker's manager, and the button
  // gives way to how many it took up. Pressed again later in the day, it
  // takes whatever was skipped since.
  slack.setTriggerRetry(async ({ triggerId, user, channel, ts }) => {
    const bot = configuredSlackToken('bot');
    const t = triggers?.get(triggerId);
    if (!bot || !triggers || !t || org.managerSlackId(t.workerId) !== user) return;
    const n = triggers.retrySkipped(triggerId);
    const text = n ? `Trying the ${n === 1 ? 'one' : n} it skipped on _${t.name}_ now, at <@${user}>'s word.` : `Nothing left to try on _${t.name}_: what it skipped has been tried already.`;
    await updateMessage(bot, { channel, ts, text, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Try any skipped since' }, action_id: TRIGGER_RETRY_ACTION, value: triggerId }] },
    ] }).catch(() => undefined);
  });
  // A reply under a test-mode card: its manager changing the answer.
  slack.setReviewReply(async ({ channel, threadTs, user, text }) => {
    const d = triggers?.heldIn(channel, threadTs);
    if (!triggers || !d || org.managerSlackId(d.workerId) !== user) return false;
    void triggers.revise(d.id, text).catch((err) => log('warn', 'slack', `A test-mode revision failed: ${String(err)}`));
    return true;
  });
  // Post it / Don't post under a test-mode answer: only the worker's manager
  // decides, and the buttons give way to what was decided.
  slack.setTriggerReview(async ({ post, deliverableId, user, channel, ts }) => {
    const bot = configuredSlackToken('bot');
    const d = triggers?.deliverables().find((x) => x.id === deliverableId);
    if (!bot || !triggers || !d || org.managerSlackId(d.workerId) !== user) return;
    const said = (d.result ?? '').trim();
    const head = `_Test mode · ${d.source.triggerName ?? 'trigger'}:_ *${d.workerName}* on _${d.title}_`;
    let outcome: string;
    if (post) {
      const res = await triggers.release(deliverableId);
      outcome = res.ok ? `✅ Posted to the thread by <@${user}>.` : `⚠️ ${res.error}`;
    } else {
      outcome = triggers.drop(deliverableId) ? `Not posted. Set aside by <@${user}>.` : 'That answer was already posted or set aside.';
    }
    const body = `${head}\n${said.slice(0, 2600)}\n\n${outcome}`;
    const still = triggers.deliverables().find((x) => x.id === deliverableId)?.status === 'held';
    const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: body.slice(0, 2990) } }];
    // It couldn't be posted: keep the buttons, to try again.
    if (still) blocks.push({ type: 'actions', elements: [
      { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Post it to the thread' }, action_id: TRIGGER_POST_ACTION, value: deliverableId },
      { type: 'button', text: { type: 'plain_text', text: 'Don’t post' }, action_id: TRIGGER_DROP_ACTION, value: deliverableId },
    ] });
    await updateMessage(bot, { channel, ts, text: body, blocks }).catch(() => undefined);
  });
  // "@overgo …" and DMs: whichever worker fits takes the request.
  const names = new Map<string, string>();
  const bot = () => (slack.teamId() ? configuredSlackToken('bot') : undefined);
  const owner = options.frontDoorOwner;
  // A team task's pack, every file of it, as one text.
  const packText = (taskId: string): string => {
    const teams = engines.teams?.();
    const task = teams?.list().tasks.find((t) => t.id === taskId);
    return (task?.pack?.files ?? [])
      .map((f) => {
        const got = teams?.readFile?.(taskId, f);
        return got?.ok ? got.body : '';
      })
      .join('\n\n');
  };
  // What the caller can see in the Library, and finished process items: what
  // the front door looks through before handing a question to anyone. In a
  // channel (`shared`), only what everyone can see: what a person with no
  // access of their own would, and in the Library as open to everyone.
  const workCandidates = (caller: OrgCaller, shared: boolean): WorkCandidate[] => {
    const consoleUrl = loadOrgPolicy().policy.publicUrl;
    const tasks = new Map((engines.teams?.()?.list().tasks ?? []).map((t) => [t.id, t]));
    const viewer = shared ? EVERYONE : caller;
    const items = org.library(viewer, { limit: 300 }).filter((i) => !shared || i.visibility === 'org');
    const candidates: WorkCandidate[] = libraryCandidates(items, {
      ...(consoleUrl ? { consoleUrl } : {}),
      taskStatus: (taskId) => {
        const t = tasks.get(taskId);
        if (t?.status !== 'review') return undefined;
        return t.requestedBy?.slackUserId && t.requestedBy.slackUserId === caller.slackUserId ? 'waiting on your review' : 'waiting on review';
      },
      room: (taskId) => tasks.get(taskId)?.room?.messages,
    });
    for (const p of processes.list(viewer)) {
      const got = processes.get(viewer, p.id);
      if (!got.ok) continue;
      for (const i of got.items) {
        if (i.status !== 'done') continue;
        const last = i.artifacts.at(-1);
        candidates.push({
          hit: { kind: 'process', title: i.title, who: p.name, at: i.finishedAt ?? i.updatedAt, ...(consoleUrl ? { url: `${consoleUrl.replace(/\/+$/, '')}/#process/${encodeURIComponent(p.id)}/${encodeURIComponent(i.id)}` } : {}) },
          body: last ? `${last.summary}\n${i.brief}` : i.brief,
          ...(last?.taskId ? { group: `task:${last.taskId}` } : {}),
        });
      }
    }
    // The room's Ask is only for whoever asked for the task: not offered to anyone else.
    for (const c of candidates) if (c.hit.teamTaskId && !org.mayTalkToRoom(caller, c.hit.teamTaskId)) c.hit.canAsk = false;
    return candidates;
  };
  // The answer and the lookup after it read the same candidates: built once
  // for a question, not again when the answer comes back empty.
  let lastCandidates: { key: string; at: number; list: WorkCandidate[] } | null = null;
  const candidatesFor = (caller: OrgCaller, shared: boolean): WorkCandidate[] => {
    const key = `${caller.slackUserId ?? caller.name}:${shared}`;
    const now = Date.now();
    if (lastCandidates?.key === key && now - lastCandidates.at < CANDIDATES_TTL_MS) return lastCandidates.list;
    const list = workCandidates(caller, shared);
    lastCandidates = { key, at: now, list };
    return list;
  };
  // A team's knowledge goes into a channel's answer only when the team is
  // open to everyone: one of its members is (as the Library has it).
  const openToEveryone = (team: { members: Array<{ workerId: string }> }): boolean => {
    const roster = engines.workerEngine.roster();
    return team.members.some((m) => roster.find((w) => w.id === m.workerId)?.visibility === 'org');
  };
  const frontDoor = new FrontDoor({
    gatherMs: QUIET_MS,
    // A worker shared with someone, not this person: named so the door can
    // say so. A private one stays unnamed, as if it weren't there.
    unseen: (caller, text) => {
      const visible = new Set(org.listWorkers(caller).map((w) => w.id));
      const others = engines.workerEngine
        .roster()
        .filter((w) => w.enabled && !visible.has(w.id) && ((w.audience && !isEmptyAudience(w.audience)) || (w.visibility ?? 'private') !== 'private'));
      const hit = namedWorker(text, others.map((w) => ({ id: w.id, name: w.name })));
      const w = hit && others.find((x) => x.id === hit.worker.id);
      return w ? { id: w.id, name: w.name, ...(w.manager?.name ? { manager: w.manager.name } : {}) } : null;
    },
    // Only those the person may start: the router never offers one they can't.
    processes: (caller) =>
      processes.list(caller).filter((p) => p.stages.length && p.canStart).map((p) => ({ id: p.id, name: p.name, ...(p.shortName ? { shortName: p.shortName, ...(p.shortNameAuto ? { shortNameAuto: true } : {}) } : {}), ...(p.purpose ? { purpose: p.purpose } : {}), firstStage: p.stages[0].name })),
    aboutCard: (caller, name): AboutCard | null => commands?.aboutFor(caller, name) ?? null,
    submitProcess: (caller, processId, brief, thread, updates) => {
      const res = processes.submit({ name: caller.name, ...(caller.slackUserId ? { slackUserId: caller.slackUserId } : {}) }, processId, { brief, source: 'slack', ...(thread ? { slackThread: thread } : {}), ...(updates ? { updatesThread: updates } : {}) });
      return res.ok ? { ok: true, itemId: res.item.id, title: res.item.title, process: res.process.name, stage: res.process.stages[0].name } : res;
    },
    processReply: (caller, itemId, text) => {
      const res = processes.reply(caller, itemId, text);
      return res.ok ? res.said : res.error;
    },
    status: (caller) => statusReply(org.today(caller), loadOrgPolicy().policy.publicUrl, processes.waitingOn(caller)),
    admin: (caller, text) =>
      adminReply(text, {
        today: () => org.today(caller),
        work: () => {
          const res = org.report(caller, 30);
          return res.ok ? res.report.byWorker.map((r) => ({ name: r.name, itemsDone: r.itemsDone, runs: r.runs, workedMs: r.workedMs })) : null;
        },
      }, loadOrgPolicy().policy.publicUrl),
    // What the caller can see in the Library, and finished process items,
    // matched against the question: what already answers it is offered first.
    findExisting: (caller, text, { shared }) => matchExisting(text, candidatesFor(caller, shared), Date.now()),
    // What the room said, with the task's pack beside it to name what its
    // labels stand for: the question answered from those, for Slack.
    plain: async (question, answer, taskId) => {
      const task = engines.teams?.()?.list().tasks.find((t) => t.id === taskId);
      const pack = packText(taskId);
      const sources: AnswerSource[] = [
        { label: `What ${task?.teamName ?? 'the team'} said just now`, who: task?.teamName ?? 'the team', body: answer },
        ...(pack.trim() ? [{ label: `${task?.teamName ?? 'The team'}'s pack, for what its labels mean`, who: task?.teamName ?? 'the team', body: pack }] : []),
      ];
      return (await answerFromWork(drafterDepsFor(engines.runner), question, sources))?.text ?? null;
    },
    // The finished work that matches, and what each team the caller can see
    // knows: read, and the question answered from them. A question that wants
    // the latest is answered only from what is a day old at most; anything
    // older and the team looks again.
    answer: async (caller, text, { shared }) => {
      const now = Date.now();
      const work = matchWork(text, candidatesFor(caller, shared), now).filter((m) => !m.weak && freshEnough(text, m.candidate.hit.at, now)).slice(0, 3);
      const seen = new Set(org.teams(shared ? EVERYONE : caller).map((t) => t.id));
      const sources: AnswerSource[] = [
        ...work.map(({ candidate: c }): AnswerSource => ({
          label: `${c.hit.who}'s ${c.hit.kind === 'team' ? 'task' : 'work'} "${c.hit.title}" (${whenText(c.hit.at, now)})`,
          who: c.hit.who,
          body: c.body ?? '',
          hit: { ...c.hit, summary: '' },
        })),
        ...(engines.teams?.()?.list().teams ?? [])
          .filter((t) => seen.has(t.id) && (!shared || openToEveryone(t)) && t.knowledge?.status === 'ready' && t.knowledge.body?.trim() && freshEnough(text, t.knowledge.updatedAt, now))
          .map((t): AnswerSource => ({ label: `What ${t.name} knows${t.knowledge!.updatedAt ? ` (as of ${whenText(t.knowledge!.updatedAt, now)})` : ''}`, who: t.name, body: t.knowledge!.body! })),
      ].filter((s) => s.body.trim());
      const got = await answerFromWork(drafterDepsFor(engines.runner), text, sources);
      if (!got) return null;
      return { text: got.text, who: got.used[0].who, hits: got.used.flatMap((s) => (s.hit ? [s.hit] : [])), from: got.used.map((s) => s.label) };
    },
    askTeam: (caller, taskId, text) => {
      const res = org.teamRoom(caller, taskId, { kind: 'ask', text });
      return res.ok ? { ok: true, ...(res.queued ? { queued: true } : {}) } : res;
    },
    // Only to see when it has answered: the ask itself went through teamRoom's checks.
    teamRoom: (taskId) => engines.teams?.()?.list().tasks.find((t) => t.id === taskId)?.room,
    ...(owner
      ? {
          mayAsk: (slackUserId: string) => {
            const id = owner();
            if (!id) return "This is someone's own overcli, and it isn't taking requests from Slack. Its owner can turn that on under Settings → Your org → Slack.";
            return id === slackUserId ? true : "This is someone's own overcli, so it only takes requests from them. Ask your org's workers instead.";
          },
        }
      : {}),
    caller: async (slackUserId) => {
      let name = names.get(slackUserId);
      const token = bot();
      if (!name && token) {
        const res = await slackRead<{ user?: { real_name?: string; profile?: { display_name?: string; real_name?: string } } }>('users.info', token, { user: slackUserId });
        name = res.ok ? res.data.user?.profile?.display_name || res.data.user?.profile?.real_name || res.data.user?.real_name : undefined;
        if (name) {
          names.set(slackUserId, name);
          org.learnName(slackUserId, name);
        }
      }
      const display = name ?? `<@${slackUserId}>`;
      // On the desktop its owner is the only one through, and every worker
      // there is theirs, managed or not.
      const isOwner = !!owner && owner() === slackUserId;
      return { slackUserId, name: display, admin: isOwner || isAdmin(loadOrgPolicy().policy, { slackUserId, name: display, admin: false }) };
    },
    workers: (caller) => {
      const roster = new Map(engines.workerEngine.roster().map((w) => [w.id, w]));
      return org
        .listWorkers(caller)
        .filter((w) => w.enabled)
        .map((w): FrontDoorWorker => ({
          id: w.id,
          name: w.name,
          ...(w.tagline ? { tagline: w.tagline } : {}),
          ...(w.slackTag ? { slackTag: w.slackTag } : {}),
          ...(roster.get(w.id)?.jobDescription ? { job: roster.get(w.id)!.jobDescription } : {}),
          ...(w.manager ? { manager: w.manager } : {}),
          ...(w.tools.length ? { tools: w.tools.filter((t) => t.ok).map((t) => t.name) } : {}),
          ...(w.place && w.place.kind !== 'folder' ? { code: w.place.kind === 'workspace' ? `${w.place.name} (${(w.place.repos ?? []).join(', ')})` : w.place.name } : {}),
          avatarUrl: roster.get(w.id)?.avatarUrl ?? initialsPicture(w.id, w.name),
          ...(roster.get(w.id)?.slackHomeChannels?.length ? { homeChannels: roster.get(w.id)!.slackHomeChannels } : {}),
        }));
    },
    teams: (caller) =>
      org
        .teams(caller)
        .filter((t) => t.canBrief)
        .map((t) => ({ id: t.id, name: t.name, ...(t.shortName ? { shortName: t.shortName, ...(t.shortNameAuto ? { shortNameAuto: true } : {}) } : {}), ...(t.purpose ? { purpose: t.purpose } : {}), members: t.members.map((m) => m.name) })),
    following: (caller) => {
      const res = org.watching(caller, { limit: 0 });
      return res.ok ? res.mine.map((r) => ({ item: r.item, ...(r.status ? { status: r.status } : {}), worker: r.worker })) : [];
    },
    follow: async (caller, itemId, on, opts) => {
      const res = await org.followOrSetUp(caller, itemId, on, opts);
      return res.ok ? { worker: res.worker, trigger: res.trigger, everyMinutes: res.everyMinutes, ...(res.status ? { status: res.status } : {}), ...(res.setUp ? { setUp: true } : {}) } : res.error;
    },
    track: (caller, workerId, itemId, on) => {
      const res = org.trackItem(caller, workerId, itemId, on);
      return res.ok ? { worker: res.worker, tracked: res.tracked } : res.error;
    },
    briefTeam: (caller, teamId, brief, thread, attachments) => {
      const res = org.briefTeam(caller, teamId, brief, thread, attachments);
      return res.ok ? { ok: true, queued: res.task.status === 'queued' } : res;
    },
    ask: (caller, workerId, text, attachments, conversation, said, replyTo) => {
      const started = org.startAsk(caller, workerId, text, 'slack', attachments, replyTo, conversation, said === undefined ? undefined : unescapeSlack(said));
      return started.ok ? { ok: true, done: started.done, ...(started.warning ? { warning: started.warning } : {}) } : started;
    },
    handBack: (askId) => org.handBack(askId),
    continueRun: (caller, orchestrationId, text, attachments, conversation, said) => {
      const went = org.continueRun(caller, orchestrationId, text, { via: 'slack', attachments, conversation, ...(said === undefined ? {} : { said: unescapeSlack(said) }) });
      return went ? { ok: true, done: went.done } : null;
    },
    progress: (id) => org.errandProgress(id),
    route: (text, workers, related) => routeRequest(drafterDepsFor(engines.runner), text, workers, related),
    general: (_caller, text, context, workers) => answerGeneral(drafterDepsFor(engines.runner), text, context, workers),
    slack: {
      post: async (channel, text, threadTs, as) => {
        const token = bot();
        if (!token) return false;
        let res = await postMessage(token, { channel, text, threadTs, ...(as ? { username: postedName(as.name, as.tagline), ...(as.iconUrl ? { iconUrl: as.iconUrl } : {}) } : {}) });
        // An app installed before it could post under another name: as
        // itself, the worker's name written in front instead.
        if (!res.ok && as && isMissingScope(res.error)) res = await postMessage(token, { channel, text: `*${as.name}:* ${text}`, threadTs });
        if (!res.ok) log('warn', 'slack', `The front door could not post to ${channel}: ${res.error}`);
        return res.ok;
      },
      thread: async (channel, threadTs) => {
        const token = bot();
        if (!token) return [];
        const res = await fetchThread(token, channel, threadTs);
        return res.ok ? res.data : [];
      },
      recent: async (channel, beforeTs, limit) => {
        const token = bot();
        if (!token) return [];
        const res = await fetchRecent(token, channel, beforeTs, limit);
        return res.ok ? res.data : [];
      },
      download: async (url, maxBytes) => {
        const token = bot();
        if (!token) return null;
        const res = await downloadFile(token, url, maxBytes);
        return res.ok ? res.data : null;
      },
      postBlocks: async (channel, text, blocks, threadTs) => {
        const token = bot();
        if (!token) return false;
        const res = await postMessage(token, { channel, text, blocks, threadTs });
        return res.ok;
      },
      update: async (channel, ts, text, blocks) => {
        const token = bot();
        if (!token) return false;
        const res = await updateMessage(token, { channel, ts, text, blocks: blocks ?? [{ type: 'section', text: { type: 'mrkdwn', text }, expand: true }] });
        return res.ok;
      },
      remove: async (channel, ts) => {
        const token = bot();
        if (!token) return false;
        const res = await deleteMessage(token, { channel, ts });
        return res.ok;
      },
      react: async (channel, ts, name) => {
        const token = bot();
        if (!token) return false;
        const res = await addReaction(token, { channel, ts, name });
        if (!res.ok) log('warn', 'slack', `The front door could not react in ${channel}: ${res.error}`);
        return res.ok;
      },
      openView: async (triggerId, view) => {
        const token = bot();
        if (!token) return false;
        const res = await openView(token, triggerId, view);
        if (!res.ok) log('warn', 'slack', `The front door could not show a trace: ${res.error}`);
        return res.ok;
      },
      postTs: async (channel, text, threadTs, as, blocks) => {
        const token = bot();
        if (!token) return null;
        const who = as ? { username: postedName(as.name, as.tagline), ...(as.iconUrl ? { iconUrl: as.iconUrl } : {}) } : {};
        let res = await postMessage(token, { channel, text, threadTs, ...who, ...(blocks ? { blocks } : {}) });
        if (!res.ok && as && isMissingScope(res.error)) res = await postMessage(token, { channel, text, threadTs, ...(blocks ? { blocks } : {}) });
        return res.ok ? res.data.ts : null;
      },
      upload: async (channel, threadTs, filename, bytes, as) => {
        const token = bot();
        if (!token) return false;
        const res = await uploadFile(token, { channel, threadTs, filename, bytes, ...(as ? { as } : {}) });
        if (!res.ok) log('warn', 'slack', `The front door could not attach ${filename}: ${res.error}`);
        return res.ok;
      },
      dm: async (user, text) => {
        const token = bot();
        if (!token) return false;
        const im = await openIm(token, user);
        if (!im.ok) return false;
        const res = await postMessage(token, { channel: im.data, text });
        if (!res.ok) log('warn', 'slack', `The front door could not DM ${user}: ${res.error}`);
        return res.ok;
      },
      permalink: async (channel, ts) => {
        const token = bot();
        if (!token) return null;
        const res = await permalink(token, channel, ts);
        return res.ok ? res.data : null;
      },
    },
    libraryUrl: () => loadOrgPolicy().policy.publicUrl ?? null,
    readFile: (file, maxBytes) => {
      try {
        return fs.statSync(file).size <= maxBytes ? fs.readFileSync(file) : null;
      } catch {
        return null;
      }
    },
    workerFile: ownFile,
    workerFolder: (workerId, folder) => {
      try {
        const root = fs.realpathSync(workerFilesDir(workerId));
        const real = fs.realpathSync(folder);
        // Inside its files, not the whole of them.
        if (!real.startsWith(root + path.sep) || !fs.statSync(real).isDirectory()) return null;
        return fs.readdirSync(real, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
      } catch {
        return null;
      }
    },
    // Who a worker's reply can tag: everyone the org knows by a Slack id.
    people: () =>
      org.peopleDirectory().flatMap((p) => (p.slackUserId ? [{ name: p.name, slackUserId: p.slackUserId, ...(p.handle ? { handle: p.handle } : {}) }] : [])),
    store: jsonOrgStore<FrontDoorState>('front-door.json', () => ({ threads: [], follows: [] })),
    log: (message) => log('info', 'slack', message),
  });
  slack.setFrontDoor(frontDoor);
  frontDoor.start();
  // A worker answering in a Slack thread hands part of it to a colleague: the
  // thread sees the ask and the colleague's answer, each under their name.
  const face = (id: string, name: string) => engines.workerEngine.get(id)?.avatarUrl ?? initialsPicture(id, name);
  engines.workerEngine.onReferral((e) => {
    void frontDoor
      .referred({ ...e, from: { ...e.from, avatarUrl: face(e.from.workerId, e.from.workerName) }, to: { ...e.to, avatarUrl: face(e.to.workerId, e.to.workerName) } })
      .catch((err: unknown) => log('warn', 'slack', `Front door: a handoff could not be shown: ${String(err)}`));
  });
  org.setTellManager((workerId, text) => triggers.tell(workerId, text));
  // A worker's message to a person or a channel, sent here (the tool
  // gateway's built-in notify): the bot's token never reaches a worker.
  const notifyPerson = makeNotifyPerson({
    botToken: () => configuredSlackToken('bot'),
    teamId: () => slack.teamId(),
    workerFor: (conversationId) => {
      const runId = engines.flowRuntime.runIdForConversation(conversationId);
      const run = runId ? engines.flowRuntime.getRun(runId) : null;
      const w = run?.workerId ? engines.workerEngine.get(run.workerId) : undefined;
      return w ? { id: w.id, name: w.name, tagline: workerSlackTag(w), ...(w.avatarUrl ? { avatarUrl: w.avatarUrl } : {}), ...(run?.id ? { runId: run.id } : {}) } : undefined;
    },
    // A reply under a worker's channel post (its shift's top ten, say) goes
    // to that worker, with the run as its context.
    posted: ({ channel, ts, worker, runId }) => frontDoor.adopt(channel, ts, worker, runId ? `run:${runId}` : undefined),
    managerSlackId: (id) => org.managerSlackId(id),
    listPeople: (bot) => listPeople(bot),
    postMessage: (bot, post) => postMessage(bot, post),
    audit: (entry) => fileAuditStore.append(entry),
  });
  return { org, commands, access, sso, triggers, frontDoor, connections, processes, testSystems, notifyPerson };
}
