import { applyTierModels, orgTierModelsFor, pickWorkerTurn, setWorkerTierKind } from '../shared/flows/tierModels';
import { codexReachesBedrock, servedByBedrock } from '../main/backends/ergo';
import type { NotifyPerson } from '../main/slack/wire';
import { runEvidenceDir } from '../main/flows/runEvidence';
import { roleToolsFor } from '../shared/org/roleTools';
import fs from 'node:fs';
// Building the same engines the app builds, without the app.
//
// This is `registerIpc` (src/main/index.ts:294) with the renderer removed. The
// construction ORDER is copied deliberately and must stay in step with it:
// runner, then runtime, then orchestrator (which drives the runtime and
// listens to it), then the worker engine (which parks through the
// orchestrator), then the single run observer that fans out to both. Getting
// that order wrong does not fail loudly — it produces an orchestrator that
// never pumps its queue.
//
// The one thing that is genuinely different is the emit tee. In the app it
// ends at `mainWindow.webContents.send`; here it ends at stderr, and the
// permission tap sits in the middle, because a run with nobody watching has to
// answer its own tool prompts. See permissions.ts.

import { isCodingWorker } from '../shared/flows/worker';
import type { ProcessService } from '../main/org/processes';
import type { TestSystemsService } from '../main/org/testSystems';
import path from 'node:path';
import { RunActivity } from '../main/flows/runActivity';
import { fileEphemeralLedger, withSessionLedger, type EphemeralLedger } from '../main/org/ephemeralPurge';
import { isEphemeralWorker, setUnlistedWorkerTools } from '../shared/org/ephemeral';
import { workerFilesDir } from '../main/flows/workerFiles';
import { randomUUID } from 'node:crypto';
import { projectIdFor } from '../main/projectIds';
import { loadAllFlows, loadAllFlowsRecent, saveFlow } from '../main/flows/storage';
import { answerOnlyFlow, teamPieceFlow } from '../shared/flows/team';
import { draftFlowFromPrompt } from '../main/flows/drafter';
import { workerOrigin } from '../shared/flows/worker';
import { currentBranch } from '../main/git';
import { healthyBackends } from '../main/health';
import { UpdateCheck, serverVersion } from '../main/org/updateCheck';
import { effectiveScopes } from '../shared/flows/toolScope';
import { host, setHost, type NotifyArgs } from '../main/host';
import { nodeHost } from '../main/hostNode';
import { withWebhookNotify } from '../main/webhookNotify';
import { Store } from '../main/store';
import { RunnerManager } from '../main/runner';
import { FlowRuntimeImpl } from '../main/flows/runtime';
import { OrchestratorImpl } from '../main/flows/orchestrator';
import { WorkerEngine } from '../main/flows/workerEngine';
import { SchedulerEngine } from '../main/flows/scheduler';
import { pickDrafterBackend, resolveWorkerModel } from '../shared/flows/drafterBackend';
import { capFlow, capModel, setWorkerModelCeiling, workerModelCeiling } from '../shared/flows/modelCeiling';
import { runHandoffOutputs } from '../shared/flows/worker';
import type { MainToRendererEvent, UUID } from '../shared/types';
import type { PermissionPolicy } from './args';
import { permissionTap, type PermissionDecision } from './permissions';
import type { SlackBridge } from '../main/slack/slackBridge';
import { createOrgControl, createSlackBridge } from '../main/slack/wire';
import { isAdmin } from '../shared/org/policy';
import { slackConversations, type SlackConversations } from '../main/slack/conversations';
import { configuredSlackToken } from '../main/slack/slackSettings';
import type { TeamEngine } from '../main/flows/teamEngine';
import type { SlackCommands } from '../main/slack/slackCommands';
import type { SsoService } from '../main/org/sso';
import type { ConnectionsService } from '../main/org/connections';
import type { TriggerService } from '../main/org/triggers';
import { createTeamEngine, runDeliverablesFor } from '../main/flows/teamWire';
import { draftHire, drafterDepsFor, saveDraftedHire } from '../main/org/hireDraft';
import { bindAllowList, refreshAllowList } from '../main/org/repoGrants';
import { baseAllowList, configureAccess, noteRefusal } from '../main/org/workerAccess';
import type { AccessLevel } from '../shared/org/access';
import { BranchLander, describe as describeLanded, type Landed } from '../main/org/landBranches';
import { flowRunTitle, type FlowRun } from '../shared/flows/schema';
import { runRepoTests } from './repoTests';
import { credentialGitEnv, type ConnectedRepo } from '../main/org/repos';
import { execFile } from 'node:child_process';
import { setSafeFetch } from '../main/safeFetch';
import { setWebReadsTrusted } from '../main/flows/trustedCommands';
import { loadOrgPolicy, orgDir, fileHandbook, jsonOrgStore } from '../main/org/orgStores';
import { CiWatcher, continueBranchOf, keeperOf, readFailure, type CiWatch } from '../main/org/ciWatch';
import { buildStatus, runReach } from '../main/org/buildStatus';
import { editPullRequest } from '../main/org/prEdit';
import { branchOpen, continueBranchFor } from '../main/org/continueBranch';
import { findOpenPullRequest, openGatedPullRequest, raiseIfNowHighRisk, raiseOnce, serial } from '../main/org/prOpen';
import { PrGate, coverageTooLow, type PrOwners } from '../main/org/prGate';
import { gitHostOf, prTargetOf, prTargetsOf, repliesCallAllowed, repliesFlowId, repliesFlowYaml, repliesPrompt } from '../main/org/prReplies';
import type { PrTarget } from '../shared/flows/orchestration';
import { PrWatcher, prHostFor, prKeepers, type PrWatchState } from '../main/org/prWatch';
import { TicketWatcher, githubHostFor, jiraHostFor, linearHostFor, ticketAsker, ticketConversation, ticketReplyText, ticketWatchersOf, type TicketHost, type TicketWatchState, type Tracker } from '../main/org/ticketWatch';
import { openIm, postMessage } from '../main/slack/slackApi';
import { guardCredentials } from '../main/org/credentialGuard';
import { BedrockProxy, type BedrockSigner } from '../main/org/bedrockProxy';
import { lockedCloudEnv, relayToolCloudEnv, WorkerCloudBroker, writeEmptyCloudConfig } from '../main/org/workerCloud';
import { setRelayToolEnv } from '../main/org/runToolRelay';
import { setWatchToolEnv } from '../main/org/mcpDirect';
import { OVERDB_TOOL } from '../shared/overdbConnection';
import { TEST_SYSTEMS_TOOL } from '../shared/testSystems';
import { addCheckoutEnv, addConversationEnv, addRunEnv } from '../main/runEnv';
import { closeToolGateway, openToolGateway, type ToolGateway } from '../main/org/toolGateway';
import { OVERAPI_PUBLIC_ONLY } from '../main/org/overapi';
import { ToolEnvVault, toolEnvVaultExists } from '../main/org/toolEnvVault';
import { activeWorkerUser } from '../main/org/workerUser';
import { useRemoteToolVault } from '../main/org/tools';
import { readClaudeMcpServers, restoreClaudeStdioEnv, sealClaudeStdioEnv, useClaudeEnvVault, writeMcpServer, type McpServerConfig } from '../main/mcpConfig';
import { log } from '../main/diagnostics';
import { Pool, configurePoolLimits, limitNow, poolLimits } from '../main/flows/pools';
import { CapacityRecorder, machineLoad, type CapacityStore } from '../main/org/capacity';
import { serverShapedFlow } from '../main/org/serverFlow';
import { ticketFlowId, ticketFlowYaml, ticketOf, ticketPrompt, trackerOf } from '../main/org/ticketFollowUp';
import { parseFlowYaml } from '../shared/flows/yaml';
import type { SecretsService } from '../main/org/secrets/service';
import { teamHireJobDescription } from '../shared/flows/team';
import type { OrgService } from '../main/org/orgService';
import type { AccessService } from '../main/org/accessService';
import { guardrailSkipped } from '../shared/org/policy';
import { useOverdbWorkerLookup, useRunFilesLookup, useFormerNamesLookup } from '../main/org/overdbBinding';

export interface HeadlessEngines {
  runner: RunnerManager;
  flowRuntime: FlowRuntimeImpl;
  orchestrator: OrchestratorImpl;
  workerEngine: WorkerEngine;
  /// What each run is doing, step by step, for the console.
  runActivity: RunActivity;
  /// Sessions of ephemeral workers, by conversation, for the purge.
  ephemeralLedger: EphemeralLedger;
  /// The server's limit on answers at once, when it has one (pools.ts).
  answerPool: Pool | null;
  /// The emit tee, exposed so `buildDaemonEngines` can hand the scheduler the
  /// SAME one every other engine writes to. Building a second tee would give
  /// the scheduler a channel the permission tap never sees.
  emit: (event: MainToRendererEvent) => void;
  dispose: () => void;
}

/// `buildEngines` plus the one engine a one-shot run never needs: the thing
/// that watches the clock. Everything a daemon does beyond `run` is here.
export interface DaemonEngines extends HeadlessEngines {
  scheduler: SchedulerEngine;
  /// Notes how busy the server is, for Setup → Capacity. Started by `serve`
  /// with the other clocks, after the state-dir lock.
  capacity: CapacityRecorder;
  /// Built but not started: `serve` starts it after taking the state-dir
  /// lock, so a second daemon refused at the lock never opens a Slack socket
  /// that would steal the first one's replies.
  slack: SlackBridge;
  /// Team tasks. Started by `serve` with the other engines.
  teams: TeamEngine;
  /// The org control plane: what `--control` serves and the Slack commands
  /// act through.
  org: OrgService;
  /// Invites, join requests and pairing the overcli app.
  access: AccessService;
  /// The Slack commands and DMs the org layer sends through.
  commands: SlackCommands;
  /// Signing in with the company's identity provider.
  sso: SsoService;
  /// People's own connected accounts (their Google Drive).
  connections: ConnectionsService;
  /// Workers acting on business events. Started by `serve`.
  triggers: TriggerService;
  processes: ProcessService;
  /// Setup → Apps to test.
  testSystems: TestSystemsService;
  /// What people asked in Slack and what came of it, for the console.
  slackConversations: SlackConversations;
}

/// A workspace root is not itself a git repo, but the runtime mints a worktree
/// per member when a run targets one. Testing only `currentBranch` silently
/// downgrades every scheduled workspace run to `cwd` — unattended edits landing
/// straight in the user's checked-out tree, which is exactly what picking a
/// worktree is supposed to prevent. Copied from index.ts:385-391, and shared by
/// the worker engine and the scheduler so the two cannot disagree.
/// The pull requests a landing went to, once each, for a follow-up's thread.
function prLinksOf(landed: Array<{ repo: string; url?: string; pr?: string; updated?: true; existed?: true }>): Array<{ repo: string; url: string }> {
  const seen = new Set<string>();
  return landed.flatMap((l) => (l.url && (l.pr || l.updated || l.existed) && !seen.has(l.url) && seen.add(l.url) ? [{ repo: l.repo, url: l.url }] : []));
}

function isGitRepoOrWorkspace(projectPath: string): boolean {
  return (
    currentBranch(projectPath).isRepo ||
    Store.load().workspaces.some((w) => w.rootPath === projectPath)
  );
}

export interface EngineOptions {
  /// Persistent root. Absent means `$OVERCLI_HOME` / `~/.overcli`.
  stateDir?: string;
  policy: PermissionPolicy;
  allowTools: string[];
  /// See `ServeOptions.maxAccess`.
  maxAccess?: AccessLevel;
  /// See `permissionTap`. The CLI sets this when the file it is running is a
  /// worker whose caps do not include external actions.
  denyCodexApprovals?: boolean;
  /// Let a tool call that only reads through the allow-list (the org server:
  /// see `permissionTap`).
  allowToolReads?: boolean;
  /// Limits on answers and code runs at once across every worker (pools.ts),
  /// read each time so a change applies without a restart. Absent: no limit
  /// beyond each worker's own.
  pools?: { answers: () => number | null; code: () => number | null; light?: () => number | null };
  /// Keep work that was queued when the process stopped, for `serve` to start
  /// (`orchestrator.carryOnQueued`). Absent: a restart cancels it.
  keepQueue?: boolean;
  /// Every event, after the runtime and worker engine have observed it and
  /// after the permission tap has answered anything it needed to.
  onEvent?: (event: MainToRendererEvent) => void;
  onPermission?: (d: PermissionDecision) => void;
  onNotify?: (args: NotifyArgs) => void;
  /// Secrets managed from the console (`overcli serve`), loaded before the
  /// engines start so everything reads them from the environment.
  secrets?: SecretsService;
}

export function buildEngines(options: EngineOptions): HeadlessEngines {
  setHost(
    nodeHost({
      dataDir: options.stateDir,
      onNotify: options.onNotify,
    }),
  );

  let runner: RunnerManager;
  let flowRuntime: FlowRuntimeImpl;
  let workerEngine: WorkerEngine;

  // Declared before the engines exist because they all take it, and it has to
  // reach them once they do — the same forward reference `flowAwareEmit` makes
  // in index.ts, for the same reason.
  let answerPermissions: (event: MainToRendererEvent) => void = () => {};

  // What each run is doing, step by step, for the console. Kept as long as
  // the org keeps things (Setup → Records), and a week when it keeps forever.
  const runActivity = new RunActivity(
    (conversationId) => flowRuntime?.listRuns().find((r) => Object.values(r.conversationIds).includes(conversationId))?.id,
    { dir: path.join(host().dataDir(), 'run-activity'), keepDays: () => loadOrgPolicy().policy.retentionDays ?? 7 },
  );
  runActivity.prune();
  const pruneTimer = setInterval(() => runActivity.prune(), 6 * 60 * 60 * 1000);
  pruneTimer.unref?.();

  const emit = (event: MainToRendererEvent) => {
    // Order matters. The runtime's own tap auto-denies external actions on a
    // worker run that was never granted them, and it has to see the event
    // BEFORE our policy does — otherwise `--permissions auto-approve` would
    // quietly overrule a worker's caps.
    flowRuntime?.observeEvent(event);
    workerEngine?.observeEvent(event);
    answerPermissions(event);
    runActivity.observe(event);
    options.onEvent?.(event);
  };

  runner = new RunnerManager(emit, () => Store.load().settings);
  answerPermissions = permissionTap({
    policy: options.policy,
    allowTools: options.allowTools,
    responder: runner,
    onDecision: options.onPermission,
    denyCodexApprovals: options.denyCodexApprovals,
    // A worker looking at its own files with ls and cat, which the allow-list
    // would otherwise refuse.
    readOnlyRoots: (conversationId) => {
      const workerId = flowRuntime?.listRuns().find((r) => Object.values(r.conversationIds).includes(conversationId))?.workerId;
      return workerId ? [workerFilesDir(workerId)] : [];
    },
    ...(options.allowToolReads ? { allowToolReads: true } : {}),
  });

  flowRuntime = new FlowRuntimeImpl(
    runner,
    emit,
    () => Store.load().projects,
    () => Store.load().settings,
    () => Store.load().workspaces,
    // A cost-ceiling abort is the one notification a headless run cannot
    // afford to lose — under `overcli serve` there is nobody at the machine
    // by definition. Wrapped here for the same reason the worker engine's
    // notify below is: this goes to the runtime DIRECTLY and never passes
    // through `host().notify`, so without the wrap it reaches nobody. No
    // notification passes through two wraps, so nothing double-posts.
    withWebhookNotify(options.onNotify ?? (() => {})),
  );
  // A flow written on a desktop with Codex or Gemini still runs here: a step
  // on a backend this machine lacks moves to one it has, at the same tier.
  flowRuntime.backendsAvailable = async () => {
    const settings = Store.load().settings;
    const healthy = await healthyBackends(settings.backendPaths);
    return [...healthy].filter((b) => settings.disabledBackends[b] !== true);
  };

  const orchestrator = new OrchestratorImpl(
    runner,
    flowRuntime,
    emit,
    () => Store.load().projects,
    () => Store.load().settings,
    {
      unattended: options.policy !== 'auto-approve',
      unattendedAllowedTools: options.policy === 'allow-list' ? options.allowTools : [],
      ...(options.keepQueue ? { keepQueue: true } : {}),
    },
  );
  if (options.pools) flowRuntime.codePlaces = orchestrator.codePlaces;
  if (options.pools?.light) {
    flowRuntime.lightPlaces = orchestrator.lightPlaces;
    orchestrator.setLightRunCap(options.pools.light);
  }
  if (options.pools) orchestrator.setCodeRunCap(options.pools.code);

  const answerPool = options.pools ? new Pool(options.pools.answers) : null;
  // A worker with no tool list runs with every tool the org configured
  // (runner.ts `codexMcpConfig`, and Claude's own config), so it holds the
  // sensitive ones and is ephemeral. The same names a run with no list loads.
  setUnlistedWorkerTools(() => Object.keys(readClaudeMcpServers()));
  const ephemeralLedger = fileEphemeralLedger(path.join(orgDir(), 'ephemeral-sessions.json'));
  workerEngine = new WorkerEngine({
    // An ephemeral worker's sessions are noted as they happen, so its
    // transcripts can be purged when the conversation ends (ephemeralPurge.ts).
    parker: withSessionLedger(orchestrator, {
      ledger: ephemeralLedger,
      isEphemeral: (id) => {
        const w = workerEngine?.get(id as UUID);
        return !!w && isEphemeralWorker(w, loadOrgPolicy().policy);
      },
      log: (m) => log('warn', 'org', m),
    }),
    isEphemeral: (w) => isEphemeralWorker(w, loadOrgPolicy().policy),
    isGitRepo: isGitRepoOrWorkspace,
    // `readsOnlyWorker` below refuses a non-coding worker's writes here.
    readsInPlace: true,
    ...(answerPool ? { answerPool } : {}),
    emit,
    // Wrapped here rather than relying on the host: this notify goes to the
    // engine DIRECTLY and never passes through `host().notify`, so without
    // the wrap a headless worker's approval pause reaches nobody. The host's
    // own wrap (hostNode.ts) covers the paths that do go through it; no
    // notification passes through both, so nothing double-posts.
    notify: withWebhookNotify(options.onNotify ?? (() => {})),
    // Copied from index.ts:360. The worker asks its supervisor a question
    // mid-flow; without this the engine declines every escalation, which
    // headless reads as "the worker refused to answer" rather than "nobody
    // wired the model up".
    supervisorTurn: async ({ worker, prompt, cwd }) => {
      const settings = Store.load().settings;
      const healthy = await healthyBackends(settings.backendPaths);
      const bedrock = codexReachesBedrock(settings.backendPaths?.codex);
      const turn = pickWorkerTurn({
        backend: worker.heartbeatBackend,
        model: worker.heartbeatModel,
        preferredBackend: settings.preferredBackend,
        isReady: (b, m) => healthy.has(b) || servedByBedrock(b, m, bedrock),
        isEnabled: (b) => settings.disabledBackends[b] !== true,
        ceiling: workerModelCeiling(worker.id),
        defaults: settings.flowModelDefaults,
        tiers: orgTierModelsFor(worker.id),
      });
      if (!turn) return { ok: false, error: 'No signed-in model is available to answer the flow.' };
      return runner.oneShot({
        backend: turn.backend,
        model: turn.model,
        prompt,
        costTag: { kind: 'supervisor', workerId: worker.id },
        cwd,
        permissionMode: 'plan',
        timeoutMs: 180_000,
        idleTimeoutMs: 60_000,
      });
    },
    // What the worker already has under way, so a question asked mid-run
    // isn't planned as the same work again.
    // Tools the org gives every worker (Setup → Tools → Who can use it).
    sharedMcpServers: () => loadOrgPolicy().policy.sharedMcpServers ?? [],
    toolDefaults: () => loadOrgPolicy().policy.toolDefaults,
    roleTools: (w) => roleToolsFor(w, loadOrgPolicy().policy.roles),
    activeRuns: (workerId) => flowRuntime.listRuns().filter((r) => r.workerId === workerId && (r.state.kind === 'running' || r.state.kind === 'paused')),
    // Copied from index.ts: which flows a worker has, so its planning turn
    // can send each candidate to the one that fits. Without it every item
    // ran through the worker's first flow — a worker given a repo's flow
    // still answered with its research flow.
    flowsFor: (ids) => {
      const byId = new Map(loadAllFlowsRecent({ projectPaths: Store.load().projects.map((p) => p.path) }).map((f) => [f.id, f]));
      return ids.flatMap((id) => {
        const f = byId.get(id);
        return f ? [{ id: f.id, name: f.name, ...(f.description ? { description: f.description } : {}), steps: f.steps.map((s) => s.id), stepTools: f.steps.map((s) => ({ ...(s.role ? { role: s.role } : {}), ...(s.effect ? { effect: s.effect } : {}), ...(s.tools ? { tools: s.tools } : {}) })) }] : [];
      });
    },
    // A team member's piece runs its flow cut down to the piece, as in the app.
    pieceFlow: (flowId, opts) => {
      const flow = loadAllFlows({ projectPaths: Store.load().projects.map((p) => p.path) }).find((f) => f.id === flowId);
      if (!flow) return { ok: false, error: `flow "${flowId}" not found` };
      const piece = teamPieceFlow(flow, { check: opts?.check, readOnly: opts?.readOnly });
      const saved = saveFlow({ flow: piece, target: 'generated' });
      return saved.ok ? { ok: true, flowId: piece.id } : saved;
    },
    // A question no flow covers: draft a read-only flow to find out, as in the
    // app (index.ts), and launch it.
    generatedFlow: async ({ worker, errand, request, runIn, launch }) => {
      const drafted = await draftFlowFromPrompt(
        {
          description:
            `${request}\n\nThis flow exists to ANSWER a question, so it only reads. Give its ` +
            `steps the tools to read files, search the code and its history, and look ` +
            `things up through the tools it has. No commands, edits, writes, commits or ` +
            `pushes: those are taken away, and a step that tries one waits on a person. ` +
            `The final step must output a written answer.`,
        },
        drafterDepsFor(runner),
      );
      if (!drafted.ok) return drafted;
      // Single-use, so a distinct id per errand: reusing one would have a
      // later errand overwrite the flow an earlier run is still executing.
      // Held to reads by its tools, whatever the draft gave it.
      const flow = answerOnlyFlow({ ...drafted.flow, id: `generated-${randomUUID().slice(0, 8)}`, source: 'generated' as const });
      const saved = saveFlow({ flow, target: 'generated' });
      if (!saved.ok) return saved;
      // Parked unless the worker's trust lets it start: on Asks first it waits
      // for its manager like anything else it proposes.
      const parked = await orchestrator.parkDirect({
        title: `[Errand] ${flow.name}`,
        projectPath: worker.projectPath,
        prompt: errand,
        flowId: flow.id,
        runIn,
        maxConcurrent: 1,
        origin: { ...workerOrigin({ ...worker, writesCode: workerEngine.writesCode(worker) }, 'errand', errand), ...workerEngine.roleOrigin(worker) },
        note: `Investigate: ${request.replace(/\s+/g, ' ').slice(0, 300)}`,
        autoLaunch: launch,
      });
      if (!parked.ok) return parked;
      return { ok: true, orchestrationId: parked.orchestrationId, flowId: flow.id, queued: parked.queued };
    },
    // The shared reading, as the desktop uses: what each step recorded and
    // the files the run wrote. A copy here filed only the first, so an HTML
    // report a worker rendered never reached its Files and died with the
    // run's scratch folder.
    deliverablesFor: runDeliverablesFor((id) => flowRuntime.getRun(id)),
    runHandoffOutputs: (runId) => {
      const run = flowRuntime.getRun(runId);
      return run ? runHandoffOutputs(run) : [];
    },
  });

  // A worker's tool scopes, enforced on its runs (toolScope.ts).
  flowRuntime.setToolScopes((id) => effectiveScopes(workerEngine.get(id)?.toolScopes, loadOrgPolicy().policy.toolDefaults));
  // A replies run's posts, held to the pull requests saved with its batch.
  flowRuntime.setCallGuard((call) => repliesCallAllowed(call, (id) => prTargetsOf(orchestrator.get(id as UUID))));
  workerEngine.handbook = () => fileHandbook.read();
  workerEngine.groundRules = () => loadOrgPolicy().policy.groundRules;
  flowRuntime.skipsCheckpoints = (id) => workerEngine.get(id)?.caps.skipCheckpoints === true;
  // Judged by the folder the run works in (a team piece runs in the team's
  // repo, whatever the worker's own folder is), falling back to the worker's.
  flowRuntime.readsOnlyWorker = (id, projectPath) => {
    const w = workerEngine.get(id);
    return !!w && !workerEngine.writesCode(w) && isGitRepoOrWorkspace(projectPath || w.projectPath);
  };
  // Where a queued batch runs is decided again at launch (orchestrator):
  // the worker's flows may have gained a step that edits code since.
  orchestrator.runInNow = (id, projectPath) => {
    const w = workerEngine.get(id);
    return w ? workerEngine.runInFor(w, projectPath) : null;
  };
  flowRuntime.standingGrants = (id, flowId) =>
    (workerEngine.get(id)?.caps.alwaysAllow ?? []).filter((k) => k.startsWith(`${flowId}/`)).map((k) => `step:${k.slice(flowId.length + 1)}`);
  flowRuntime.setRunObserver((run) => {
    orchestrator.onRunUpdate(run);
  });

  return {
    runner,
    flowRuntime,
    orchestrator,
    workerEngine,
    runActivity,
    ephemeralLedger,
    answerPool,
    emit,
    dispose: () => {
      try {
        runner.killAll();
      } catch {
        // Disposal runs on the way out, including from a signal handler. A
        // backend that already died must not turn a clean exit into a crash.
      }
    },
  };
}

/// The engines `overcli serve` runs on: everything `buildEngines` builds, plus
/// a `SchedulerEngine`, plus the two wirings `run` never needed.
///
/// This is the rest of `registerIpc` (src/main/index.ts:383-404, :585-586) —
/// the half that only matters once the process outlives a single run. Kept as a
/// separate function rather than an option on `buildEngines` so that `run`'s
/// behaviour is untouched by construction: a one-shot run must NOT arm a
/// scheduler and start firing unrelated saved schedules underneath itself.
export function buildDaemonEngines(options: EngineOptions): DaemonEngines {
  // Every overapi this server starts inherits this, so APIs set up before
  // their tools carried it stay on public addresses too (org/overapi.ts).
  process.env[OVERAPI_PUBLIC_ONLY] = '1';
  // Research without asking, unless the org's rules say to ask. Before the
  // engines: restoring runs at startup already decides which steps ask.
  // A step that fetches pages needn't stop first unless the rules say ask;
  // on `safe`, each fetch is judged as it happens instead (safeFetch.ts).
  setWebReadsTrusted(() => loadOrgPolicy().policy.webFetch !== 'ask');
  setSafeFetch({ mode: () => loadOrgPolicy().policy.webFetch, ownDomains: () => loadOrgPolicy().policy.ownDomains });
  // Teams fold run and batch events into their tasks, so they hear the same
  // emit every other engine does. Built below, after the engines it drives.
  let teams: TeamEngine | null = null;
  let slackCommands: SlackCommands | null = null;
  // How much runs at once across every worker: from the machine, unless the
  // environment says (deploy/README.md).
  // How much runs at once across every worker: the environment, else
  // Setup → Work at once, else what the machine can take (deploy/README.md).
  const limits = poolLimits(process.env);
  configurePoolLimits(limits);
  const pools = options.pools ?? {
    answers: () => limitNow(limits.answers, loadOrgPolicy().policy.answersAtOnce),
    code: () => limitNow(limits.code, loadOrgPolicy().policy.codeRunsAtOnce),
    light: () => limitNow(limits.light, loadOrgPolicy().policy.lightRunsAtOnce),
  };
  const engines = buildEngines({
    ...options,
    pools,
    keepQueue: true,
    // A worker asked a question reads its own tools while it works out the
    // answer; nobody is there to approve a lookup.
    allowToolReads: true,
    // What workers were refused, counted for Setup → Permissions.
    onPermission: (d) => {
      options.onPermission?.(d);
      if (d.approved || d.kind !== 'permission') return;
      const who = workerFor(d.conversationId);
      if (who) noteRefusal({ worker: who, tool: d.toolName, ...(d.detail ? { detail: d.detail } : {}), at: Date.now() });
    },
    onNotify: (args) => {
      options.onNotify?.(args);
      slackCommands?.onNotice(args);
    },
    onEvent: (event) => {
      options.onEvent?.(event);
      teams?.observeEvent(event);
      slackCommands?.onEvent(event);
    },
  });
  const { flowRuntime, orchestrator, workerEngine, emit } = engines;
  // After buildEngines: the rule is read from the org's files, which need the host it installs.
  const load = machineLoad();
  const capacity = new CapacityRecorder({
    sample: () => ({
      answers: { inUse: engines.answerPool?.inUse ?? 0, waiting: engines.answerPool?.waiting ?? 0, cap: engines.answerPool?.cap ?? null },
      code: { ...orchestrator.codeRunLoad(), waiting: orchestrator.codeRunsWaiting() },
      ...load(),
    }),
    store: jsonOrgStore<CapacityStore>('capacity.json', () => ({ hours: [] })),
  });
  log('info', 'org.pools', `answers at once: ${pools.answers() ?? 'no limit'}; code runs at once: ${pools.code() ?? 'no limit'}; light runs at once: ${pools.light?.() ?? 'no limit'}`);
  // A limit raised on Setup → Work at once lets waiting work in within
  // seconds, rather than when something next finishes.
  const poolPoke = setInterval(() => {
    engines.answerPool?.poke();
    orchestrator.pokeCodeQueue();
  }, 10_000);
  poolPoke.unref?.();
  // The worker behind a conversation: a run's, or its own desk and Slack
  // threads' (where questions are answered).
  function chatWorkerFor(conversationId: string) {
    const turn = orchestrator.workerForTurn(conversationId);
    if (turn) return workerEngine.get(turn) ?? undefined;
    return workerEngine.roster().find((w) => w.deskSession?.conversationId === conversationId || Object.values(w.threadSessions ?? {}).some((t) => t.conversationId === conversationId));
  }
  /// The worker record behind a conversation: its run's, or its chat's.
  function workerRecordFor(conversationId: string) {
    const runId = flowRuntime.runIdForConversation(conversationId as Parameters<typeof flowRuntime.runIdForConversation>[0]);
    const workerId = runId ? flowRuntime.getRun(runId)?.workerId : undefined;
    if (workerId) return workerEngine.get(workerId) ?? undefined;
    return chatWorkerFor(conversationId);
  }

  // Workers' cloud access (workerCloud.ts): every worker process starts without
  // the server's cloud identity, and a worker's run gets its own role from the
  // broker. Claude on Bedrock thinks through the signing proxy instead
  // (bedrockProxy.ts). OVERCLI_WORKER_CLOUD=host turns all of it off: workers
  // then reach whatever the server can, as before.
  function startWorkerCloud(): void {
    const skipped = guardrailSkipped(process.env, !!loadOrgPolicy().policy.bedrockGuardrail);
    if (skipped) log('warn', 'org.cloud', skipped);
    if (process.env.OVERCLI_WORKER_CLOUD?.trim().toLowerCase() === 'host') {
      log('warn', 'org.cloud', 'OVERCLI_WORKER_CLOUD=host: workers use the server\'s own cloud role. Unset it to give them roles of their own.');
      return;
    }
    const region = process.env.AWS_REGION?.trim() || process.env.AWS_DEFAULT_REGION?.trim() || undefined;
    let emptyConfig: string;
    try {
      emptyConfig = writeEmptyCloudConfig(path.join(host().dataDir(), 'worker-cloud'), region);
    } catch (err) {
      // Without it a profile on the box could still reach the server's role:
      // refuse to start rather than run workers half fenced.
      throw new Error(`Could not write the workers' cloud config: ${err instanceof Error ? err.message : String(err)}`);
    }
    const sdk = (() => {
      let loaded: Promise<typeof import('../main/org/workerCloudSdk')> | null = null;
      return () => (loaded ??= import('../main/org/workerCloudSdk'));
    })();
    let sts: ReturnType<Awaited<ReturnType<typeof sdk>>['stsCalls']> | null = null;
    const stsCalls = () => (sts ??= sdk().then((m) => m.stsCalls(region)));
    const broker = new WorkerCloudBroker({
      workerFor: (id) => {
        const w = workerRecordFor(id);
        return w ? { name: w.name, ...(w.cloudRole ? { cloudRole: w.cloudRole } : {}) } : undefined;
      },
      workerById: (id) => {
        const w = workerEngine.get(id as Parameters<typeof workerEngine.get>[0]);
        return w ? { name: w.name, ...(w.cloudRole ? { cloudRole: w.cloudRole } : {}) } : undefined;
      },
      env: () => process.env,
      assume: async (arn, session) => (await stsCalls()).assume(arn, session),
      identity: async () => (await stsCalls()).identity(),
      log: (m) => log('info', 'org.cloud', m),
    });
    const onBedrock = /^(1|true|yes)$/i.test(process.env.CLAUDE_CODE_USE_BEDROCK?.trim() ?? '') && !process.env.AWS_BEARER_TOKEN_BEDROCK?.trim();
    if (onBedrock && !region) throw new Error('CLAUDE_CODE_USE_BEDROCK is on but AWS_REGION is not set: workers could not reach the model.');
    // The guardrail rides on the proxy, so Claude carries it only when its
    // calls go through the proxy: not with a Bedrock API key (Claude then
    // calls Bedrock itself) nor with OVERCLI_WORKER_CLOUD=host (no proxy at
    // all). `guardrailSkipped` above warns about both.
    // The proxy also carries Codex's calls to Bedrock-hosted open models
    // (Ergo, backends/ergo.ts), so it runs wherever a region is set, not only
    // for Claude on Bedrock. Its signer loads on the first call, so an idle
    // proxy costs one loopback listener. With a Bedrock API key on the server
    // those calls carry the key instead of the role's signature.
    let proxy: BedrockProxy | null = null;
    if (region) {
      let signer: Promise<BedrockSigner> | null = null;
      proxy = new BedrockProxy({
        region,
        signer: { sign: async (r) => (await (signer ??= sdk().then((m) => m.bedrockSigner(region)))).sign(r) },
        bearerToken: () => process.env.AWS_BEARER_TOKEN_BEDROCK?.trim() || undefined,
        log: (m) => log('warn', 'org.cloud', m),
        guardrail: () => loadOrgPolicy().policy.bedrockGuardrail,
      });
    }
    addRunEnv((env) => ({ ...lockedCloudEnv(env, emptyConfig), ...(onBedrock ? (proxy?.env() ?? {}) : {}), ...(proxy?.gatewayEnv() ?? {}) }));
    addConversationEnv((id) => broker.envFor(id));
    // A repo's setup and checks, run by the server in a checkout: the checks
    // role, else the run's worker's, else none; session checks-<repo>.
    addCheckoutEnv((ctx) => broker.envForChecks(ctx.repo, ctx.workerId));
    // Saved tools run as the server through the relay: give them the
    // worker's role too, except the server's own.
    setRelayToolEnv((ctx, env, toolEnv) => relayToolCloudEnv(ctx.tool, env, toolEnv, { serverTools: [OVERDB_TOOL, TEST_SYSTEMS_TOOL], emptyConfig, worker: broker.envFor(ctx.conversationId) }));
    // A worker's watch (a tool asked between runs) the same way, as that
    // worker: it would otherwise read with the server's role.
    setWatchToolEnv((tool, workerId, env, toolEnv) => relayToolCloudEnv(tool, env, toolEnv, { serverTools: [OVERDB_TOOL, TEST_SYSTEMS_TOOL], emptyConfig, worker: broker.envForWatch(workerId) }));
    void Promise.all([broker.start(), proxy?.start()]).then(
      () => log('info', 'org.cloud', `workers get cloud roles of their own${onBedrock ? ', and Claude on Bedrock through the server' : ''}${proxy ? '; Bedrock-hosted models reach Codex through the server' : ''}`),
      (err) => log('error', 'org.cloud', `worker cloud access did not start: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  function workerFor(conversationId: string): string | undefined {
    const run = flowRuntime.workerForConversation(conversationId as Parameters<typeof flowRuntime.workerForConversation>[0]);
    if (run) return run.workerName;
    return chatWorkerFor(conversationId)?.name;
  }

  const scheduler = new SchedulerEngine({
    launcher: flowRuntime,
    parker: orchestrator,
    isGitRepo: isGitRepoOrWorkspace,
    emit,
    // Same reasoning as the worker engine's notify above: this goes to the
    // engine directly and never passes through `host().notify`, so without the
    // wrap a scheduled run finishing on a headless box reaches nobody at all.
    notify: withWebhookNotify(options.onNotify ?? (() => {})),
  });

  // One observer slot on the runtime, two consumers — `setRunObserver` REPLACES
  // (runtime.ts:4067, `this.runObserver = cb`), so this deliberately overwrites
  // the orchestrator-only observer `buildEngines` just installed rather than
  // adding to it. The orchestrator pumps its queue on a terminal child run; the
  // scheduler clears its overlap guard and notifies. Each ignores runs it did
  // not launch, so the fan-out is free.
  // Built before the observer so the fan-out below can reach it. Inert until
  // `serve` calls `start()`.
  // Team tasks run here exactly as on the desktop. A team that needs a new
  // member hires it the way an unattended hire is made: drafted, on demand,
  // on probation, with no connectors.
  teams = createTeamEngine({
    emit,
    notify: withWebhookNotify(options.onNotify ?? (() => {})),
    runner: engines.runner,
    flowRuntime,
    orchestrator,
    workerEngine,
    drafterDeps: () => drafterDepsFor(engines.runner),
    hire: async (req) => {
      const drafted = await draftHire({
        runner: engines.runner,
        crew: workerEngine.workerNames(),
        jobDescription: teamHireJobDescription(req),
        interview: false,
      });
      if (!drafted.ok) return drafted;
      if (drafted.kind !== 'drafted') return { ok: false, error: 'The hire drafter asked a question instead of drafting.' };
      return saveDraftedHire(workerEngine, drafted.drafted, {
        projectPath: req.projectPath,
        extra: { hiredFor: { teamName: req.teamName.trim() || 'New team', ...(req.teamId ? { teamId: req.teamId } : {}) } },
      });
    },
  });

  // Connected repos add their PR commands to this list as they come and go.
  // The allow-list follows the org's access level when one is set
  // (workerAccess.ts), within what the flags allow; repo grants ride on top.
  configureAccess({ managed: options.policy === 'allow-list', allowTools: options.allowTools, ...(options.maxAccess ? { maxAccess: options.maxAccess } : {}), access: () => loadOrgPolicy().policy.workerAccess });
  if (options.policy === 'allow-list') {
    bindAllowList(options.allowTools, baseAllowList);
    setInterval(refreshAllowList, 5_000).unref();
  }
  // Claude's file tools may not read or change credential files
  // (credentialGuard.ts), and with the gateway on, a remote tool's token is
  // in no worker's config (toolGateway.ts). Neither stops a shell command.
  guardCredentials(host().dataDir());
  startWorkerCloud();
  const toolFile = { read: () => readClaudeMcpServers(), write: (name: string, c: McpServerConfig) => writeMcpServer('claude', name, c) };
  let gateway: ToolGateway | null = null;
  // The org's Slack sender for the gateway's notify, set once the org is up.
  let notifyFromRun: NotifyPerson | null = null;
  let handOffFromRun: ((req: { conversationId: string; task: string; kind?: string }) => { ok: true; message: string } | { ok: false; error: string }) | null = null;
  // The repos a run can read builds on, for the gateway's build_status, set once the org is up.
  let buildReposFor: ((conversationId: string) => ConnectedRepo[]) | null = null;
  // Whose a branch is to the run asking, for the gateway's update_pull_request; set once prGate is up.
  let branchOwner: ((repo: ConnectedRepo, branch: string, conversationId: string) => 'mine' | 'another' | 'none') | null = null;
  // Whose run the overdb tool is serving, for its query log (overdbBinding.ts):
  // a flow run's worker, or the worker someone is chatting with directly.
  useOverdbWorkerLookup(workerFor);
  // Where test-systems keeps a run's screenshots: with the run, not in its repo.
  useRunFilesLookup((id) => {
    const runId = flowRuntime.runIdForConversation(id);
    return runId ? runEvidenceDir(runId) : undefined;
  });
  // A renamed worker still opens the apps that name it by an old name.
  useFormerNamesLookup((id) => {
    const runId = flowRuntime.runIdForConversation(id);
    const workerId = runId ? flowRuntime.getRun(runId)?.workerId : undefined;
    return (workerId ? workerEngine.get(workerId)?.formerNames : chatWorkerFor(id)?.formerNames) ?? [];
  });
  // Command tools' env is sealed, and their launches pinned, with the gateway
  // on, and always while workers run as a user of their own: they can read
  // and write ~/.claude.json, so it must hold no token and say nothing the
  // server starts (toolEnvVault.ts).
  const gatewayOn = process.env.OVERCLI_TOOL_GATEWAY === '1';
  if (gatewayOn || activeWorkerUser()) {
    // A vault that can't be opened stops the server: starting without it
    // would run every command tool without its settings, and the next write
    // would replace what it holds.
    useClaudeEnvVault(new ToolEnvVault(orgDir()));
    const sealed = sealClaudeStdioEnv(undefined, (ignored) =>
      log('warn', 'org.tools', `${ignored.join(', ')} changed in ~/.claude.json outside overcli; runs keep the settings overcli saved. Save the change from the console to use it.`));
    if (sealed.length) log('info', 'org.tools', `sealed the settings of ${sealed.join(', ')} out of the CLIs' config`);
  } else {
    try {
      if (toolEnvVaultExists(orgDir())) {
        const restored = restoreClaudeStdioEnv(new ToolEnvVault(orgDir()));
        if (restored.length) log('info', 'org.tools', `put the settings of ${restored.join(', ')} back in the CLIs' config`);
      }
    } catch (err) {
      log('error', 'org.tools', `could not put command tools' settings back: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (gatewayOn) {
    openToolGateway(
      {
        dir: orgDir,
        callerFor: (id) => flowRuntime.workerForConversation(id),
        onCall: (c) => log(c.allowed ? 'info' : 'warn', 'org.tools', `${c.who} ${c.allowed ? 'called' : 'was refused'} ${c.tool}.${c.call}`),
        log: (message) => log('warn', 'org.tools', message),
        notify: (req) => (notifyFromRun ? notifyFromRun(req) : Promise.resolve({ ok: false as const, error: 'Slack isn’t set up on this server, so nothing was sent.' })),
        handOff: (req) => (handOffFromRun ? handOffFromRun(req) : { ok: false as const, error: 'The server is still starting. Try again in a minute.' }),
        // Read with the server's token, on a repo the run can already reach (buildStatus.ts).
        buildStatus: (req) =>
          buildReposFor
            ? buildStatus(buildReposFor(req.conversationId), req, { env: (n) => process.env[n] })
            : Promise.resolve({ ok: false as const, error: 'The server is still starting. Try again in a minute.' }),
        // A pull request the server pushed for this worker, in a repo the run can reach (prEdit.ts).
        updatePullRequest: (req) => {
          const whose = branchOwner;
          return buildReposFor && whose
            ? editPullRequest(buildReposFor(req.conversationId), req, { env: (n) => process.env[n], whose: (repo, branch) => whose(repo, branch, req.conversationId) })
            : Promise.resolve({ ok: false as const, error: 'The server is still starting. Try again in a minute.' });
        },
      },
      toolFile,
    ).then(
      (opened) => {
        gateway = opened;
        useRemoteToolVault(opened);
      },
      (err) => log('error', 'org.tools', `tool gateway did not start: ${err instanceof Error ? err.message : String(err)}`),
    );
  } else {
    if (activeWorkerUser()) {
      log('warn', 'org.tools', 'the tool gateway is off (OVERCLI_TOOL_GATEWAY), so remote tools\' tokens go back in ~/.claude.json, where workers can read them. Turn it on to keep them in the server.');
    }
    try {
      closeToolGateway(orgDir(), toolFile);
    } catch (err) {
      log('error', 'org.tools', `could not put tools back from the gateway's vault: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const slack = createSlackBridge({ flowRuntime, orchestrator, workerEngine });
  // The server's version, and whether a newer release is out (Readiness).
  const updates = new UpdateCheck({ current: serverVersion(), enabled: () => process.env.OVERCLI_UPDATE_CHECK !== '0' });
  updates.start();
  const { org, commands, access, sso, triggers, connections, processes, testSystems, frontDoor, notifyPerson } = createOrgControl(
    { runner: engines.runner, flowRuntime, orchestrator, workerEngine, teams: () => teams, runActivity: engines.runActivity, sweepCheckouts: true, health: () => [updates.health(), capacity.health()], version: () => updates.status(), ...(options.secrets ? { secrets: options.secrets } : {}) },
    slack,
  );
  slackCommands = commands;
  notifyFromRun = notifyPerson;
  handOffFromRun = (req) => org.handOffToDesktop(req);

  // A finished repo or workspace run's change, committed and pushed by the
  // server (landBranches.ts).
  // Git gets the host tokens and nothing else secret; the tests get no secrets at all.
  const gitEnv = credentialGitEnv;
  // A worker's flow on a connected repo or workspace ships through the
  // server: its own push and "did it ship" steps give way to the server's
  // pull-request step, and the server pushes and hands back the links.
  // The org's model ceiling (Setup → Models): a worker that doesn't write code
  // runs no turn and no step above it, unless an admin lifted it.
  setWorkerModelCeiling((id) => {
    const ceiling = loadOrgPolicy().policy.workerModelCeiling;
    const w = ceiling ? workerEngine.get(id) : undefined;
    return w && !w.aboveModelCeiling && !workerEngine.writesCode(w) ? ceiling : undefined;
  });
  // Which row of the org's tiers a worker takes (Setup → Models): its Writes code.
  setWorkerTierKind((id) => {
    const w = workerEngine.get(id);
    return w && !workerEngine.writesCode(w) ? 'other' : 'code';
  });
  flowRuntime.reshapeFlow = (given, at) => {
    // The org's tiers first (Setup → Models): each step on its tier's model,
    // from its worker's row (the coders' when no worker started it).
    const tiers = orgTierModelsFor(at.workerId);
    const tiered = applyTierModels(given, tiers);
    if (tiered.moved.length) log('info', 'flows', `"${given.name}" runs on the org's tier models: ${tiered.moved.join(', ')}.`);
    const original = tiered.flow;
    if (!at.workerId) return original;
    const capped = capFlow(original, workerModelCeiling(at.workerId), Store.load().settings.flowModelDefaults);
    const lowered = capped.lowered;
    // A step the limit lowered lands on the org's model for the tier it fell to.
    const flow = lowered.length ? applyTierModels(capped.flow, tiers).flow : capped.flow;
    if (lowered.length) log('info', 'flows', `"${flow.name}" runs under the org's model limit: ${lowered.join(', ')}.`);
    const list = org.repoList({ name: 'overcli', admin: true });
    if (!list.ok) return flow;
    const places = new Set([...list.repos.map((r: ConnectedRepo) => r.path), ...list.workspaces.map((w: { rootPath: string }) => w.rootPath)]);
    if (!places.has(at.projectPath)) return flow;
    const shaped = serverShapedFlow(flow, { modelDefaults: Store.load().settings.flowModelDefaults });
    if (shaped) log('info', 'flows', `"${flow.name}" runs here with the server's push in place of ${flow.steps.length - shaped.steps.length + 1} shipping step(s).`);
    // The pull request writer it adds is a Fast step like any other.
    return shaped ? applyTierModels(shaped, tiers).flow : flow;
  };
  const serverGit = (args: string[], cwd: string) =>
    new Promise<{ ok: true; stdout: string } | { ok: false; error: string }>((resolve) => {
      execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv() }, (err, stdout, stderr) =>
        resolve(err ? { ok: false, error: `${stderr}${stdout}`.trim() || err.message } : { ok: true, stdout: `${stdout}${stderr}` }),
      );
    });
  // git with its exit code, for a caller that tells "no" (1) from "couldn't" (anything else).
  const gitCode = (args: string[], cwd: string) =>
    new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv() }, (err, stdout) =>
        resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1) : 0, stdout: String(stdout) }),
      );
    });
  const connectedRepos = (): ConnectedRepo[] => {
    const list = org.repoList({ name: 'overcli', admin: true });
    return list.ok ? (list as { repos: ConnectedRepo[] }).repos : [];
  };
  // A follow-up on a change the server already pushed (the same worker, repo
  // and ticket) starts on that change's branch, and its push adds to it
  // (BranchLander.builtOn), so the open pull request gets the new commits.
  // Not once the branch is merged or gone: then it starts fresh.
  orchestrator.continueBranch = (args) => {
    const list = org.repoList({ name: 'overcli', admin: true });
    return continueBranchFor(args, {
      repos: () => (list.ok ? (list as { repos: ConnectedRepo[] }).repos : []),
      workspaces: () => (list.ok ? (list as { workspaces: Array<{ rootPath: string; repos: string[] }> }).workspaces : []),
      runs: () => flowRuntime.listRuns(),
      ciWatches: () => ci.list(),
      fixAskedOn: (workerId, branch, repos) => ci.fixAskedOn(workerId, branch, repos),
      pushedByWorker: (workerId, repo, branch) => prGate.whose(repo, branch, { workerId }) === 'mine',
      // Still there on origin, and not merged yet: worth building on.
      mayContinueOpenPrs: (workerId) => workerEngine.get(workerId)?.caps.continueOpenPrs === true,
      hasOpenPr: async (repo, branch) => !!(await findOpenPullRequest(repo, branch, { env: (n) => process.env[n] })),
      open: (repo, branch) => branchOpen(serverGit, repo, branch),
    });
  };
  // A run on an open pull request's branch is told why its build failed,
  // read here with the server's token: a worker's own tool may not read logs.
  // The connected repos a place holds: a workspace's members, or the one repo.
  const reposAt = (projectPath: string): ConnectedRepo[] => {
    const list = org.repoList({ name: 'overcli', admin: true });
    if (!list.ok) return [];
    const { repos, workspaces } = list as { repos: ConnectedRepo[]; workspaces: Array<{ rootPath: string; repos: string[] }> };
    const ws = workspaces.find((w) => w.rootPath === projectPath);
    return ws ? repos.filter((r) => ws.repos.includes(r.name)) : repos.filter((r) => r.path === projectPath);
  };
  // A run's reach for build_status: its worker's repo or workspace, and the
  // repos its own checkouts came from.
  buildReposFor = (conversationId) => {
    const w = workerRecordFor(conversationId);
    const runId = flowRuntime.runIdForConversation(conversationId as Parameters<typeof flowRuntime.runIdForConversation>[0]);
    return runReach(w ?? undefined, runId ? (flowRuntime.getRun(runId) ?? undefined) : undefined, reposAt);
  };
  orchestrator.buildFailureOf = async ({ projectPath, branch }) => {
    const here = reposAt(projectPath);
    const said = await Promise.all(
      here.map(async (r) => {
        const head = await serverGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`], r.path);
        if (!head.ok) return '';
        const why = await readFailure(r, head.stdout.trim(), { env: (n) => process.env[n] }).catch(() => '');
        return why ? `${r.name}:\n${why}` : '';
      }),
    );
    return said.filter(Boolean).join('\n\n').slice(0, 8000);
  };
  // What the repo's own CI says about each pushed commit: a red build goes
  // back to the worker to fix on the same branch, a few rounds at most.
  const tellManager = async (workerId: string, text: string, blocks?: unknown[]): Promise<boolean> => {
    const bot = configuredSlackToken('bot');
    const to = org.managerSlackId(workerId);
    const w = workerEngine.get(workerId);
    if (!bot || !to || !w) return false;
    const im = await openIm(bot, to);
    if (!im.ok) return false;
    const withBlocks = blocks?.length ? { blocks } : {};
    const res = await postMessage(bot, { channel: im.data, text, ...withBlocks, username: w.name, ...(w.avatarUrl ? { iconUrl: w.avatarUrl } : {}) }).then((r) => (!r.ok && r.error === 'missing_scope' ? postMessage(bot, { channel: im.data, text, ...withBlocks }) : r));
    if (!res.ok) return false;
    // A reply in that DM goes to the worker, with the DM as its context.
    frontDoor.adopt(res.data.channel, res.data.ts, { id: w.id, name: w.name });
    return true;
  };
  // The open pull request limits (Repos → Pull requests): which worker opened
  // which, since the host only knows the server's token opened them all.
  const prGate = new PrGate({
    limits: () => org.prLimits(),
    store: jsonOrgStore<PrOwners>('pr-owners.json', () => ({ owned: [] })),
    host: (repo) => prHostFor(repo, { env: (n) => process.env[n] }),
    repos: connectedRepos,
    branchPrefix: () => Store.load().settings.agentBranchPrefix || 'agent/',
    log: (message) => log('info', 'org.prs', message),
  });
  branchOwner = (repo, branch, conversationId) => {
    const runId = flowRuntime.runIdForConversation(conversationId);
    const run = runId ? flowRuntime.getRun(runId) : undefined;
    return prGate.whose(repo, branch, { ...(run?.workerId ? { workerId: run.workerId } : {}), ...(run?.continues ? { continues: run.continues } : {}) });
  };
  // Who looks after each repo's pull requests: a red build on one is theirs
  // to fix, not the pushing worker's (Repos → When CI fails). Only on pull
  // requests opened for review: the pull request watcher skips drafts.
  const prKeeper = (repo: string) => (org.prMode() === 'open' ? prKeepers(workerEngine.roster(), reposAt)[repo] ?? null : null);
  const ci = new CiWatcher({
    store: jsonOrgStore<{ watches: CiWatch[] }>('ci-watches.json', () => ({ watches: [] })),
    repo: (name) => connectedRepos().find((r) => r.name === name),
    env: (name) => process.env[name],
    rounds: () => org.ciRounds(),
    keeper: prKeeper,
    followUp: ({ workerId, flowId, title, prompt, prLinks }) => workerEngine.followUp(workerId, { title, prompt, flowId, kind: 'ci', ...(prLinks?.length ? { prLinks } : {}) }),
    tail: (args) => tailRun(args),
    tell: tellManager,
    attach: (runId, name, body) => void flowRuntime.attachArtifact(runId, name, body),
    // Low coverage on the lines a pull request changes raises it to high
    // risk, once per pull request (Repos → Pull requests). Never lowered.
    settled: (w, verdict) => {
      const why = w.prUrl ? coverageTooLow(verdict.checks, org.coverageRule()) : null;
      const repo = connectedRepos().find((r) => r.name === w.repo);
      if (!why || !repo || !w.prUrl) return;
      // Marked first and unmarked if the host won't take it, so a later
      // build tries again; never left to reject unhandled (prOpen.ts).
      void raiseOnce(repo, w.prUrl, why, { gate: prGate, env: (n) => process.env[n], log: (level, message) => log(level, 'org.prs', message) }).catch((err: unknown) =>
        log('warn', 'org.prs', `Couldn't raise ${w.prUrl} to high risk: ${String(err)}`),
      );
    },
    log: (message) => log('info', 'org.ci', message),
  });
  ci.start();
  // The team's open pull requests, checked every few minutes with no model:
  // a worker that looks after them is woken only when one needs it (prWatch.ts).
  const prWatch = new PrWatcher({
    store: jsonOrgStore<PrWatchState>('pr-watch.json', () => ({ repos: {} })),
    // The team's pull requests (continueOpenPrs), and its own: the branches
    // its runs pushed (keepOwnPrsMergeable, off unless its manager turns it on).
    watchers: () =>
      workerEngine
        .roster()
        .filter((w) => w.enabled && (w.caps.continueOpenPrs || w.caps.keepOwnPrsMergeable === true))
        .flatMap((w) => {
          const ownBranches = w.caps.keepOwnPrsMergeable === true ? prGate.branchesOf(w.id) : {};
          if (!w.caps.continueOpenPrs && !Object.keys(ownBranches).length) return [];
          // One that only keeps its own: just the repos it has a branch in,
          // not every repo of its workspace, each polled every few minutes.
          const repos = w.caps.continueOpenPrs ? reposAt(w.projectPath) : reposAt(w.projectPath).filter((r) => ownBranches[r.name]?.length);
          if (!repos.length) return [];
          return [{ workerId: w.id, name: w.name, repos, authors: w.caps.prAuthors, commentAuthors: w.caps.prCommentAuthors, perWake: w.caps.maxItemsPerShift, ownBranches, ...(w.caps.prQuietDays ? { quietDays: w.caps.prQuietDays } : {}), scheduled: w.cadence !== null, ...(w.lastShiftAt ? { lastShiftAt: w.lastShiftAt } : {}), ...(w.caps.continueOpenPrs ? {} : { onlyOwn: true }) }];
        }),
    // What merged or closed stops being anyone's branch to keep.
    listed: (repo, open) => prGate.sawOpen(repo, open),
    // Planning what it was handed, or its runs still going: the rest wait.
    busy: (workerId) => !!workerEngine.planning(workerId) || flowRuntime.listRuns().some((r) => r.workerId === workerId && r.state.kind === 'running'),
    host: (repo) => prHostFor(repo, { env: (n) => process.env[n], git: gitCode }),
    // A push the CI watcher leaves to whoever looks after the pull request
    // (keeperOf) is theirs to hear about here, not the watcher's business.
    ownPush: (repo, branch, head) => !!head && ci.list().some((w) => w.repo === repo.name && w.branch === branch && (w.sha.startsWith(head) || head.startsWith(w.sha)) && !keeperOf(w, prKeeper)),
    // Each wake names its pull requests in full: planned in a session of its
    // own, not the desk's, or every wake re-reads every wake before it.
    wake: (workerId, text, prs) => workerEngine.runErrand(workerId, text, undefined, { prLinks: prs, standalone: true }),
    log: (message) => log('info', 'org.prs', message),
  });
  prWatch.start();
  // The tickets workers worked on, listened on for comments (ticketWatch.ts):
  // a reply there from someone who may ask the worker wakes it, in that
  // ticket's own conversation, and its answer goes back on the ticket.
  const ticketWatch = new TicketWatcher({
    store: jsonOrgStore<TicketWatchState>('ticket-watch.json', () => ({ tickets: {} })),
    watchers: () =>
      ticketWatchersOf(
        workerEngine.roster(),
        flowRuntime.listRuns().map((r) => ({ workerId: r.workerId, trial: r.trial, createdAt: r.createdAt, title: flowRunTitle(r), userPrompt: r.userPrompt })),
        Date.now(),
      ),
    hosts: () => {
      const env = (n: string) => process.env[n];
      const out: Partial<Record<Tracker, TicketHost>> = {};
      const jira = jiraHostFor(env), linear = linearHostFor(env), github = githubHostFor(env);
      if (jira) out.jira = jira;
      if (linear) out.linear = linear;
      if (github) out.github = github;
      return out;
    },
    asker: (workerId, author, tracker) => ticketAsker({ policy: loadOrgPolicy().policy, roster: workerEngine.roster(), workerId, author, tracker }),
    busy: (workerId) => !!workerEngine.planning(workerId) || flowRuntime.listRuns().some((r) => r.workerId === workerId && r.state.kind === 'running'),
    wake: async (workerId, ticket, text, from) => {
      const res = await workerEngine.runErrand(workerId, text, undefined, { conversation: ticketConversation(ticket), ...(from.manages ? {} : { untrusted: true }) });
      if (res.ok) return ticketReplyText(res.result);
      log('info', 'org.tickets', `Worker ${workerId} didn't take the comments on ${ticket.key}: ${res.error}`);
      return null;
    },
    log: (message) => log('info', 'org.tickets', message),
  });
  ticketWatch.start();
  const watchCi = async (run: FlowRun, landed: Landed[]) => {
    const w = run.workerId ? workerEngine.get(run.workerId) : undefined;
    if (!w || run.flowId.startsWith('org-ticket-')) return;
    const fixing = !!continueBranchOf(run.userPrompt);
    for (const l of landed) {
      const unchanged = l.skipped === 'no changes';
      if (unchanged ? !fixing : !l.branch || l.skipped || l.error) continue;
      const place = run.workspaceWorktrees?.find((m: { name: string; worktreePath: string }) => m.name === l.repo)?.worktreePath ?? run.worktreePath;
      const head = place ? await serverGit(['rev-parse', 'HEAD'], place) : null;
      if (!head?.ok) continue;
      // A CI fix that changed nothing in a repo: if that repo was the red one, its manager hears.
      if (unchanged) {
        ci.landedNothing(l.repo, head.stdout.trim());
        continue;
      }
      if (!l.branch) continue;
      ci.watch({ runId: run.id, workerId: w.id, workerName: w.name, flowId: run.flowId, title: flowRunTitle(run), repo: l.repo, branch: l.branch, sha: head.stdout.trim(), ...(l.url && (l.pr || l.updated || l.existed) ? { prUrl: l.url } : {}) });
    }
  };
  // The replies on a pull request's comments, once its fixes are pushed (prReplies.ts).
  const replyOnPr = async (workerId: string, host: string, run: FlowRun, landed: Landed[]) => {
    const flow = parseFlowYaml({ yaml: repliesFlowYaml(host), id: repliesFlowId(host), source: 'user', filePath: '' });
    const saved = flow ? saveFlow({ flow, target: 'user' }) : { ok: false as const, error: 'the flow did not parse' };
    if (!flow || !saved.ok) return log('warn', 'org.repos', `Couldn't set up the pull request replies: ${saved.ok ? '' : saved.error}`);
    const withCommits = await Promise.all(
      landed.map(async (l) => {
        const place = run.workspaceWorktrees?.find((m: { name: string; worktreePath: string }) => m.name === l.repo)?.worktreePath ?? run.worktreePath;
        const head = l.updated && place ? await serverGit(['rev-parse', '--short=12', 'HEAD'], place) : null;
        return head?.ok ? { ...l, commit: head.stdout.trim() } : l;
      }),
    );
    // The pull requests the fixes went to: the only ones its posts may land on.
    const targets = withCommits.filter((l) => l.updated).map((l) => prTargetOf(l.url)).filter((t): t is PrTarget => !!t);
    const res = await workerEngine.followUp(workerId, { title: `${flowRunTitle(run)}: reply on the pull request`, prompt: repliesPrompt(run, withCommits), flowId: flow.id, kind: 'replies', prTargets: targets, prLinks: prLinksOf(withCommits) });
    if (!res.ok) log('warn', 'org.repos', `Couldn't start the pull request replies: ${res.error}`);
  };
  // Pull requests are opened one at a time, so two runs landing together
  // can't both count the open ones before either opens (prOpen.ts `serial`).
  const prTurn = serial();
  const lander = new BranchLander({
    test: async (command, cwd) => {
      await flowRuntime.readyCheckout(cwd);
      return runRepoTests(command, cwd);
    },
    git: serverGit,
    repos: connectedRepos,
    attach: (runId, name, body) => void flowRuntime.attachArtifact(runId, name, body),
    log: (message) => options.onNotify?.({ title: 'Push', body: message }),
    branchPrefix: () => Store.load().settings.agentBranchPrefix || 'agent/',
    // The pull request itself, as a draft unless the Repos page says otherwise.
    // Held back when a worker or repo is at its open pull request limit, unless
    // this branch's is already open. Labelled with its risk tier when risk paths are set.
    openPr: (repo, branch, title, body, ctx) =>
      prTurn(() =>
        openGatedPullRequest(
          repo,
          { branch, title, body, ...(ctx?.workerId ? { workerId: ctx.workerId } : {}), ...(ctx?.files ? { files: ctx.files } : {}) },
          { mode: () => org.prMode(), riskRules: () => org.riskRules(), gate: prGate, env: (n) => process.env[n], warn: (message) => log('warn', 'org.prs', message) },
        ),
      ),
    // New commits on a pull request already open: raised to high risk if what it changes now is.
    // Not waited for: the push has landed, and a host slow to take the label mustn't hold its note.
    reassessPr: async (repo, branch, files) => {
      void raiseIfNowHighRisk(repo, branch, files, { riskRules: () => org.riskRules(), gate: prGate, env: (n) => process.env[n], log: (level, message) => log(level, 'org.prs', message) }).catch((err: unknown) =>
        log('warn', 'org.prs', `Couldn't look again at the risk of ${repo.name} ${branch}: ${String(err)}`),
      );
    },
    onNothing: (run, landed) => void watchCi(run, landed).catch((err: unknown) => log('warn', 'org.ci', `Couldn't check the CI fix: ${String(err)}`)),
    // Pushed: the ticket it was for gets the link, from its worker's tracker.
    onLanded: (run, landed) => {
      // Whose runs pushed which branch: who may edit its pull request later (prGate.ts `whose`).
      for (const l of landed) {
        const repo = l.branch && !l.skipped && !l.error ? connectedRepos().find((r) => r.name === l.repo) : undefined;
        if (repo && l.branch) prGate.recordPush(repo, l.branch, run.workerId);
      }
      void watchCi(run, landed).catch((err: unknown) => log('warn', 'org.ci', `Couldn't start watching CI: ${String(err)}`));
      const w = run.workerId ? workerEngine.get(run.workerId) : undefined;
      // Fixes added to the team's open pull request: its comments hear what was fixed.
      const host = w?.caps.continueOpenPrs ? gitHostOf(w.mcpServers) : null;
      if (w && host && run.continues && !run.flowId.startsWith('org-ticket-') && !run.flowId.startsWith('org-pr-replies-') && landed.some((l) => l.updated)) {
        void replyOnPr(w.id, host, run, landed).catch((err: unknown) => log('warn', 'org.repos', `Couldn't start the pull request replies: ${String(err)}`));
      }
      // Held back by an open pull request limit: its manager hears, with the
      // link to open it by hand, since nothing opens it later on its own.
      const held = landed.filter((l) => l.prHeld && l.branch);
      if (w && held.length) {
        const lines = held.map((l) => `*${w.name}* pushed \`${l.branch}\` (${l.repo}) for _${flowRunTitle(run)}_ but didn't open its pull request: ${l.prHeld}.${l.url ? ` To open it yourself: ${l.url}` : ''}`);
        const text = `${lines.join('\n')}\nAs its open pull requests merge or close, its next ones open as usual.`;
        void tellManager(w.id, text).then((told) => {
          if (!told) log('info', 'org.prs', `Couldn't tell ${w.name}'s manager about a held-back pull request (no Slack bot or manager).`);
        });
      }
      const ticket = ticketOf(run);
      const server = trackerOf(w?.mcpServers);
      if (!w || !ticket || !server || run.flowId.startsWith('org-ticket-')) return;
      // Only a pull request opened just now is news to the ticket: commits
      // added to one already open (a CI fix, a follow-up) were told when it
      // opened, and telling again is a second comment saying the same.
      // Nor one held back by a limit: there's no pull request yet, so the
      // ticket mustn't move to review.
      if (!landed.some((l) => l.branch && !l.error && !l.skipped && !l.updated && !l.existed && !l.prHeld)) return;
      const flow = parseFlowYaml({ yaml: ticketFlowYaml(server), id: ticketFlowId(server), source: 'user', filePath: '' });
      const saved = flow ? saveFlow({ flow, target: 'user' }) : { ok: false as const, error: 'the flow did not parse' };
      if (!flow || !saved.ok) return log('warn', 'org.repos', `Couldn't set up the ticket update for ${ticket}: ${saved.ok ? '' : saved.error}`);
      const status = org.ticketStatus();
      void workerEngine.followUp(w.id, { title: `${ticket}: comment the pull request and move it to ${status ?? 'review'}`, prompt: ticketPrompt(run, ticket, landed, status), flowId: flow.id, kind: 'ticket', prLinks: prLinksOf(landed) }).then((res) => {
        if (!res.ok) log('warn', 'org.repos', `Couldn't start the ticket update for ${ticket}: ${res.error}`);
      });
    },
  });

  // A CI fix carried on in the run that made the change: whoever ran its
  // implementer step, in its own checkout, with its plan and work in front
  // of it. What that turn changes is committed onto the same branch, and CI
  // is watched again on it, as the same run. Refused when its checkout is
  // gone or it has no such step: the watcher starts a fix run instead.
  const tailRun = async ({ runId, prompt, round, repos }: { runId: string; prompt: string; round: number; repos: Array<{ repo: string; branch: string }> }): Promise<{ ok: true } | { ok: false; error: string }> => {
    const run = flowRuntime.getRun(runId);
    const step = run && [...run.flowSnapshot.steps].reverse().find((s) => s.role === 'implementer');
    if (!run || !step) return { ok: false, error: 'that run has no step that changes code' };
    const can = flowRuntime.canChatWithRun(run.id, step.id);
    if (!can.ok) return can;
    const checkout = (repo: string) => run.workspaceWorktrees?.find((m) => m.name === repo)?.worktreePath ?? run.worktreePath;
    const onto: Array<{ repo: string; branch: string; head: string }> = [];
    for (const r of repos) {
      const place = checkout(r.repo);
      const head = place ? await serverGit(['rev-parse', 'HEAD'], place) : null;
      if (!head?.ok) return { ok: false, error: `${r.repo}'s checkout is gone` };
      onto.push({ ...r, head: head.stdout.trim() });
    }
    void (async () => {
      const said = await flowRuntime.chatWithRun({ runId, stepId: step.id, text: prompt, timeoutMs: 45 * 60_000 });
      void flowRuntime.attachArtifact(runId, `ci-fix-${round + 1}.md`, said.ok ? said.reply : `The fix didn't finish: ${said.error}`);
      const landed = await lander.landAgain(run, onto, `${flowRunTitle(run)}: fix CI`);
      const who = run.workerName ?? 'The worker';
      for (const l of landed) {
        const o = onto.find((x) => x.repo === l.repo)!;
        const head = l.branch && !l.error && !l.skipped ? await serverGit(['rev-parse', 'HEAD'], checkout(l.repo)!) : null;
        if (head?.ok && l.branch) {
          ci.watch({ runId, workerId: run.workerId ?? '', workerName: who, flowId: run.flowId, title: flowRunTitle(run), repo: l.repo, branch: l.branch, sha: head.stdout.trim() });
          continue;
        }
        const why = l.skipped && l.skipped !== 'no changes' ? l.skipped : l.error;
        ci.landedNothing(l.repo, o.head, why ? `${who}'s fix wasn't pushed: ${why}` : undefined);
      }
    })().catch((err: unknown) => log('warn', 'org.ci', `The CI fix in run ${runId} stopped: ${String(err)}`));
    return { ok: true };
  };

  // "Push again" on a run whose push was refused, once that's put right.
  org.setRelander(async (runId) => {
    const run = flowRuntime.getRun(runId);
    const places = run ? (run.workspaceWorktrees?.length ? run.workspaceWorktrees.map((m) => m.worktreePath) : run.worktreePath ? [run.worktreePath] : []) : [];
    if (!run || !places.some((p) => fs.existsSync(p))) return null;
    return describeLanded(await lander.land(run));
  });

  flowRuntime.setRunObserver((run) => {
    orchestrator.onRunUpdate(run);
    scheduler.onRunUpdate(run);
    void slack.onRunUpdate(run);
    lander.onRun(run);
  });
  // Runs that finished in the last day without being pushed (a server from
  // before every repo run was pushed here): pushed now, once.
  for (const run of flowRuntime.listRuns()) if (Date.now() - run.createdAt < 86_400_000) lander.onRun(run);

  // index.ts:585. Missing from `buildEngines`, which is survivable for `run`
  // (a one-shot `workShiftNow` rarely escalates) but not for a daemon: without
  // it a standing worker that asks its supervisor a question mid-shift gets no
  // answer, and the failure reads as "the worker refused" rather than "nobody
  // wired the model up".
  flowRuntime.setWorkerSupervisor((request) => workerEngine.answerFlowQuestion(request));

  return {
    ...engines,
    scheduler,
    capacity,
    slack,
    org,
    access,
    commands,
    sso,
    connections,
    triggers,
    processes,
    testSystems,
    slackConversations: slackConversations({
      log: () => frontDoor.conversations(),
      stats: () => frontDoor.stats(),
      followed: (user) => frontDoor.followedThreads(user),
      unfollow: (channel, threadTs, user) => frontDoor.subscribe(channel, threadTs, user, false),
      botToken: () => configuredSlackToken('bot'),
      admin: (caller) => isAdmin(loadOrgPolicy().policy, caller),
    }),
    teams,
    // Ordered: stop the clocks before killing the children, so neither engine
    // can arm a fresh timer or launch a run on the way out. Each step is
    // independently guarded — disposal runs from a signal handler, and one
    // engine that is already dead must not strand the other two.
    dispose: () => {
      clearInterval(poolPoke);
      orchestrator.stopLaunching();
      capacity.stop();
      try {
        slack.stop();
      } catch {
        // already down
      }
      useRemoteToolVault(null);
      useClaudeEnvVault(null);
      gateway?.stop();
      try {
        scheduler.dispose();
      } catch {
        // already down
      }
      try {
        workerEngine.dispose();
      } catch {
        // already down
      }
      engines.dispose();
    },
  };
}

/// Make sure the project the run works in is in the store, because
/// `FlowRuntimeImpl` resolves flows and workspaces through
/// `() => Store.load().projects`. In the app the user added it years ago; in
/// CI the store is empty and the checkout is whatever the runner handed us.
export function ensureProject(projectPath: string, name?: string): void {
  const store = Store.load();
  if (store.projects.some((p) => p.path === projectPath)) return;
  Store.saveProjects([
    ...store.projects,
    {
      id: projectIdFor('cli', projectPath),
      name: name ?? projectPath.split('/').filter(Boolean).pop() ?? 'project',
      path: projectPath,
      conversations: [],
    },
  ]);
}

/// Kept importable from here, where it was (shared/org/policy.ts has it now,
/// so the rules page can say the same thing the startup log does).
export { guardrailSkipped };
