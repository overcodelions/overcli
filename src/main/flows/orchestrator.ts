// Orchestrator engine — the main-process half of the Orchestrator tab.
//
// Two responsibilities, cleanly split:
//   1. PRODUCE — `propose` runs one hidden AI turn (the user's preferred CLI,
//      with its own MCP tools) that investigates the user's ask and returns a
//      list of small, self-contained candidates. This is a normal one-shot,
//      NOT the flow step machine — so it can reach MCP servers today without
//      waiting on flow-level MCP enumeration.
//   2. DISPATCH — `startBatch` turns the user's mapped candidates into a
//      queue and `pump`s them into child FlowRuns, each in its own worktree,
//      never exceeding `maxConcurrent`. When a child run reaches a terminal
//      state the runtime calls `onRunUpdate`, which records the result and
//      pumps the next queued item.
//
// The orchestration record is the ledger (see shared/flows/orchestration.ts):
// it persists across restarts and remembers the producer turn so "why did I
// launch these" stays answerable.

import { orgTierModelsFor, pickWorkerTurn } from '../../shared/flows/tierModels';
import { codexReachesBedrock, servedByBedrock } from '../backends/ergo';
import { readsOnlyWithin, writesOnlyIn } from '../permissionPolicy';
import { workerFilesDir } from './workerFiles';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hasEverydayMarker } from '../everydayProject';

import type {
  AppSettings,
  Attachment,
  Backend,
  MainToRendererEvent,
  Project,
  UUID,
} from '../../shared/types';
import type { AdoptedWorktrees, FlowRun, FlowRunTeam } from '../../shared/flows/schema';
import { flowRunOwnerPath } from '../../shared/flows/schema';
import { log } from '../diagnostics';
import { runGitAsync } from '../git';
import { teamPieceSlug } from './branchName';
import type {
  Candidate,
  Orchestration,
  OrchestrationItem,
  RunIn,
} from '../../shared/flows/orchestration';
import {
  isOrchestrationComplete,
  isResidueOrchestration,
  parseCandidates,
} from '../../shared/flows/orchestration';
import type { PendingLandingUpdate } from '../../shared/flows/landingAudit';
import { SCHEDULE_AUTO_APPROVE_MAX } from '../../shared/flows/schedule';
import {
  pickDrafterBackend,
  resolveProducerModel,
  resolveWorkerModel,
} from '../../shared/flows/drafterBackend';
import { healthyBackends } from '../health';
import { capModel, workerModelCeiling } from '../../shared/flows/modelCeiling';
import { holdsCheckout } from '../../shared/workerMentions';
import { BUILD_FAILED_HEADING } from './mergeOnConflict';
import { CodePlaces } from './pools';
import type { RunnerManager } from '../runner';
import {
  deleteOrchestration,
  loadAllOrchestrations,
  saveOrchestration,
} from './orchestrationsStore';

/// The slice of the flow runtime the orchestrator drives. Kept narrow (an
/// interface rather than the concrete class) so the two modules don't form
/// an import cycle and the engine stays unit-testable with a fake launcher.
export interface FlowLauncher {
  startRun(args: {
    flowId: string;
    projectPath: string;
    userPrompt: string;
    runIn?: 'cwd' | 'worktree';
    baseBranch?: string;
    worktreeName?: string;
    adoptWorktrees?: AdoptedWorktrees;
    /// The place its code run already holds — see FlowRuntimeStartArgs.codePlace.
    codePlace?: string;
    parentOrchestrationId?: UUID;
    orchestrationItemTitle?: string;
    continues?: string;
    /// Fixing the continued branch's red build: merge its default branch in, even cleanly.
    mergeWhenBehind?: boolean;
    /// The repos the continued pull request is in: only these get the default branch merged in.
    mergeRepos?: string[];
    scheduleId?: UUID;
    scheduleName?: string;
    /// Chain provenance for a run fired by an `onFlowComplete` schedule. The
    /// scheduler is typed against THIS interface, not the runtime's wider
    /// arg bag, so both have to carry the fields.
    chainDepth?: number;
    chainParentRunId?: UUID;
    workerId?: UUID;
    workerName?: string;
    /// Its worker's work changes no code: see FlowRun.onlyReads.
    onlyReads?: boolean;
    team?: FlowRunTeam;
    allowExternalActions?: boolean;
    externalActionGrant?: string[];
    /// Start with the browser switch on — see FlowRuntimeStartArgs.chrome.
    chrome?: boolean;
    unattended?: boolean;
    unattendedAllowedTools?: string[];
    title?: string;
  }): Promise<{ ok: true; runId: UUID } | { ok: false; error: string }>;
  abortRun(args: { runId: UUID }): { ok: true } | { ok: false; error: string };
  getRun(runId: UUID): FlowRun | null;
}

/// What a batch needs from the runtime beyond launching and aborting:
/// stopping a child at its next step boundary, and letting it go again. The
/// scheduler launches runs but never pauses a batch, so it keeps the
/// narrower `FlowLauncher`.
export interface BatchLauncher extends FlowLauncher {
  holdRun(args: { runId: UUID }): { ok: true } | { ok: false; error: string };
  releaseHold(args: { runId: UUID }): { ok: true } | { ok: false; error: string };
  /// Fork the one worktree a `shared` batch's items all work in.
  forkBatchWorktrees(args: {
    projectPath: string;
    name: string;
    baseBranch?: string;
  }): Promise<{ ok: true; worktrees: AdoptedWorktrees } | { ok: false; error: string }>;
}

/// What every item of a shared batch is told, appended last so it wins over
/// the ask itself. Asks are written to stand alone, and producers like to
/// say "use the ticket in the branch name" or "do not commit" — obeyed here,
/// either one strands the work off the branch the batch is reviewed on.
/// The key a batch item's place is held under (`CodePlaces`) until its run
/// exists, when the run's own id takes over. Ids hold no newline.
function codeKey(orchestrationId: UUID, candidateId: string): string {
  return `${orchestrationId}\n${candidateId}`;
}

/// Whether a batch is the work of a worker whose work only reads.
function onlyReadsOf(o: Orchestration): boolean {
  return o.origin?.kind === 'worker' && o.origin.onlyReads === true;
}

/// One checkout, however its path was written.
function treeKey(worktreePath: string): string {
  return worktreePath.replace(/[\\/]+$/, '');
}

export function sharedBranchInstruction(branch: string): string {
  return [
    '',
    '',
    `This ask is one of a batch that works in a single shared worktree on branch \`${branch}\`. ` +
      'That overrides anything above about branches or committing: do not create, switch or rename ' +
      `branches — stay on \`${branch}\` — and when the work is complete, commit it there. ` +
      'Do not push or open a pull request; later asks in this batch build on the same branch.',
  ].join('\n');
}

/// A flow with its own branching habit (`git checkout -b bugfix/<ticket>`)
/// moves a shared batch's worktree off the batch branch, and every later item
/// would then commit to that branch instead. Run between items: when a repo's
/// checkout has moved to a branch that still builds on the batch branch, move
/// the batch branch up to it and switch back — the same commit, so it is safe
/// with uncommitted edits in the tree. The detour branch is left alone. A
/// checkout that diverged is only logged: moving the batch branch there would
/// drop its own commits from it.
export async function reclaimSharedBranch(shared: AdoptedWorktrees): Promise<void> {
  const { branch } = shared;
  await Promise.all(
    shared.repos.map(async (r) => {
      if (!existsSync(r.worktreePath)) return;
      const cur = await runGitAsync(['branch', '--show-current'], r.worktreePath);
      const head = cur.exitCode === 0 ? cur.stdout.trim() : '';
      if (head === branch) return;
      const builds = await runGitAsync(['merge-base', '--is-ancestor', branch, 'HEAD'], r.worktreePath);
      if (builds.exitCode !== 0) {
        log('warn', 'orchestrator', `${r.name}: shared worktree is on ${head || 'a detached HEAD'}, which has diverged from ${branch}; leaving it.`);
        return;
      }
      const moved = await runGitAsync(['branch', '-f', branch, 'HEAD'], r.worktreePath);
      const back = moved.exitCode === 0 ? await runGitAsync(['switch', branch], r.worktreePath) : moved;
      if (back.exitCode !== 0) {
        log('warn', 'orchestrator', `${r.name}: couldn't put the shared worktree back on ${branch}: ${back.stderr.trim()}`);
      }
    }),
  );
}

/// System prompt for the producer turn. Steers the model to triage rather
/// than solve, and — critically — to end with a machine-readable
/// `<candidates>` block the renderer parses. Mirrors the drafter's
/// "investigate then emit a strict contract" approach.
function producerSystemPrompt(): string {
  return [
    'You are the orchestrator producer for overcli. The user wants to turn a source of',
    'requests (product feedback, tickets, a backlog — often reachable through your MCP tools)',
    'into a list of SMALL, SELF-CONTAINED asks that can each be handled by a single autonomous',
    'flow run.',
    '',
    'Do the investigation the user asks for (use your available tools — list/search/read), then',
    'TRIAGE: keep only asks that are individually low-ambiguity and finishable in one focused',
    'change. Drop anything that is really an epic, needs a design decision, or spans many areas —',
    'mention in prose why you dropped the big ones, but do NOT put them in the list.',
    '',
    'Write a short, human plain-language summary of what you found FIRST. Then, on its own,',
    'emit EXACTLY ONE block in this shape (and nothing after it):',
    '',
    '<candidates>',
    '[',
    '  {',
    '    "id": "stable-id-or-ticket-key",',
    '    "title": "short headline of the ask",',
    '    "prompt": "a self-contained instruction a coding agent can act on with no other context",',
    '    "note": "one line: source / votes / why it is small",',
    '    "size": "small" | "medium"',
    '  }',
    '  // … one object per ask …',
    ']',
    '</candidates>',
    '',
    'Rules for the block:',
    '  - It MUST be valid JSON (double quotes, no trailing commas, no comments inside the real output).',
    '  - "prompt" is the ONLY thing the launched flow will see — make it stand on its own.',
    '  - To add to a branch you already pushed (so its open pull request gets the commits rather than a',
    '    second one opening), put [continue-branch: <exact branch name>] in that "prompt". Naming the branch',
    '    or pull request any other way does not move the push: it goes to a new branch. Mark one branch per',
    '    prompt. The run is not started if you may not push to that branch, or it is merged or gone.',
    '  - Prefer 3–8 candidates. If nothing qualifies, emit an empty array: <candidates>[]</candidates>.',
    '  - Do not write anything after the closing </candidates> tag.',
  ].join('\n');
}

/// Fold prior context into the next producer prompt. The producer is a
/// one-shot with no persistent session, so the thread has to be replayed —
/// `priorTurns` carries as many exchanges as the caller wants remembered
/// (a worker's errand thread passes several, so "no, the other one" resolves
/// against the whole conversation rather than only the last thing said).
function buildProducerPrompt(args: {
  message: string;
  priorPrompt?: string;
  priorReply?: string;
  priorTurns?: Array<{ prompt: string; reply: string }>;
  /// Set when this turn RESUMES the session that produced the earlier
  /// exchanges. The model already holds the persona, the rules and the whole
  /// thread — re-sending them would be paying twice for context it never
  /// lost, and replaying turns it remembers reads as the user repeating
  /// themselves. Send the new message and nothing else.
  warmResume?: boolean;
}): string {
  if (args.warmResume) return args.message;
  const parts = [producerSystemPrompt(), '', '---', ''];
  const turns =
    args.priorTurns && args.priorTurns.length > 0
      ? args.priorTurns
      : args.priorPrompt && args.priorReply
        ? [{ prompt: args.priorPrompt, reply: args.priorReply }]
        : [];
  if (turns.length > 0) {
    parts.push(
      turns.length > 1
        ? 'CONTEXT — this is a continuing conversation. Earlier, oldest first:'
        : 'CONTEXT — this is a refinement. Earlier in this session:',
      '',
    );
    for (const turn of turns) {
      parts.push(`User asked: ${turn.prompt}`, '', 'You replied:', turn.reply, '');
    }
    parts.push(
      '---',
      '',
      `Now the user refines their ask. Re-emit the FULL updated <candidates> block reflecting`,
      'the refinement (not just the delta).',
      '',
    );
  }
  parts.push('USER REQUEST:', args.message);
  return parts.join('\n');
}

/// Tools that write files, which a turn working out an answer never needs.
const WRITES_FILES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export class OrchestratorImpl {
  /// A worker's run that follows up a change already pushed starts on that
  /// change's branch (the server's, see engines). Null: the usual base.
  /// `refused`: its ask names a branch it can't push to, and why.
  continueBranch?: (args: { projectPath: string; workerId: string; title: string; prompt: string }) => Promise<string | null | { refused: string }>;
  /// Why that branch's latest build failed, read by the server (failing tests,
  /// the end of the step's log), or '' when it didn't fail or can't be read.
  /// A worker's own tool may not read build logs at all.
  buildFailureOf?: (args: { projectPath: string; branch: string }) => Promise<string>;
  /// Where a worker's run would be put now (workerEngine.runInFor). A batch
  /// queued to run in place whose worker has since gained a step that edits
  /// code gets a worktree after all, or its edits land on the checked-out
  /// branch unguarded. Null: as queued.
  runInNow?: (workerId: string, projectPath: string) => 'cwd' | 'worktree' | null;
  private batches = new Map<UUID, Orchestration>();
  /// childRunId → orchestrationId, so `onRunUpdate` can route a terminal
  /// run back to its batch in O(1).
  private runToBatch = new Map<UUID, UUID>();
  /// A worker's answer turn in progress: its conversation, and whose it is.
  /// Its desk keeps the conversation only once the turn ends, but the tools
  /// it calls meanwhile (overdb's query log) need to know who is asking.
  private workerTurns = new Map<UUID, UUID>();
  private readonly unattended: boolean;
  /// When the worker crew went away, if it is away. Set by the worker engine
  /// once it exists — see `setCrewAwaySince`.
  private crewAwaySince: () => number | undefined = () => undefined;
  /// Places for code runs across the whole server (pools.ts), shared with the
  /// runtime so a run resumed or started outside a batch waits for one too.
  /// No limit until `setCodeRunCap`: only each batch's own `maxConcurrent`.
  readonly codePlaces = new CodePlaces();
  /// The same for workers' runs with no checkout (`setLightRunCap`).
  readonly lightPlaces = new CodePlaces();
  /// Batches whose queue came through a restart and waits for `carryOnQueued`.
  private restored = new Set<UUID>();
  /// Shutting down: nothing more launches (see `stopLaunching`).
  private stopped = false;

  constructor(
    private runner: RunnerManager,
    private launcher: BatchLauncher,
    private emit: (event: MainToRendererEvent) => void,
    private getProjects: () => Project[],
    private getSettings: () => AppSettings,
    /// `keepQueue`: work that was queued when the process stopped stays
    /// queued, for `carryOnQueued` (the org server). Otherwise it is cancelled.
    private launchPolicy: { unattended?: boolean; unattendedAllowedTools?: string[]; keepQueue?: boolean } = {},
  ) {
    this.codePlaces.onRoom = () => this.kickCodeQueue();
    this.lightPlaces.onRoom = () => this.kickCodeQueue();
    // Omitting the policy must not hand a turn MORE authority than asking for
    // it would. An unnamed caller is unattended.
    this.unattended = this.launchPolicy.unattended ?? true;
    // Restore persisted batches as a read-only ledger. loadAll already
    // demoted any `running` item to `failed` (its child subprocess died on
    // exit) and any `queued` item to `cancelled` (we do NOT auto-launch new
    // runs on restart — see orchestrationsStore.loadAllOrchestrations), so
    // what comes back has nothing left to pump. Unless `keepQueue`: then the
    // queue comes back too, and waits for `carryOnQueued`.
    for (const o of loadAllOrchestrations({ keepQueue: this.launchPolicy.keepQueue === true })) {
      // Residue from earlier builds, which persisted every item-less batch:
      // nothing shows it, nothing can clear it, so boot is the moment to be
      // rid of it. Worker batches are never residue — see
      // isResidueOrchestration.
      if (isResidueOrchestration(o)) {
        deleteOrchestration(o.id);
        continue;
      }
      this.batches.set(o.id, o);
      if (!o.pausedAt && o.items.some((i) => i.status === 'queued')) this.restored.add(o.id);
      for (const item of o.items) {
        // Map items whose child run can still finish. Only `paused` runs are
        // resumable — the runtime checkpoints them, so the user can continue
        // one in the Flows tab and its terminal update must route back here.
        if (item.runId && item.status === 'paused') {
          this.runToBatch.set(item.runId, o.id);
        }
      }
    }
  }

  // ---- PRODUCE ----------------------------------------------------------

  async propose(args: {
    message: string;
    projectPath: string;
    priorPrompt?: string;
    priorReply?: string;
    /// The whole thread so far, oldest first, when the caller keeps one.
    priorTurns?: Array<{ prompt: string; reply: string }>;
    /// Files the user attached to the ask.
    attachments?: Attachment[];
    /// Override the producer's model (a worker's cheap heartbeat model).
    /// Paired with `backend` below when the caller knows it; on its own it is
    /// translated to the chosen backend's equivalent tier rather than trusted
    /// blindly — see `resolveProducerModel`.
    model?: string;
    /// The backend `model` was chosen for. Preferred over the user's default
    /// when it's healthy and enabled, so a worker pinned to Codex keeps
    /// planning on Codex after the user switches their default to Claude.
    /// Falls back to the usual health pick when it isn't usable, and the
    /// model is translated to match whatever backend wins.
    backend?: Backend;
    /// Attribute this turn's streamed progress to a worker's shift. The
    /// renderer routes attributed progress to the Workers pane instead of
    /// the Orchestrator's Ask pane.
    progressWorkerId?: UUID;
    /// Load only these MCP servers for the producer turn (see
    /// `RunnerManager.oneShot`). Undefined inherits the user's whole config.
    mcpAllowlist?: string[];
    /// Calls the worker's tool scope refuses (see `RunnerManager.oneShot`).
    mcpDeniedTools?: string[];
    /// Attach the browser to the producer turn (see `RunnerManager.oneShot`).
    /// A worker that browses answers errands from this turn, so it needs the
    /// same access its runs get — otherwise "what does the site say?" at the
    /// desk has to be launched as a whole run just to open a page.
    chrome?: boolean;
    /// A worker's own files folder: the one place this turn may write, so a
    /// file it was asked for (a CSV, a report) can be sent without a run.
    ownDir?: string;
    /// Run the turn as part of a caller-owned conversation rather than a
    /// throwaway one, resuming `resumeSessionId` when it is set. The worker
    /// desk uses this to hold one thread per day instead of re-establishing
    /// the worker from scratch on every message.
    conversationId?: UUID;
    resumeSessionId?: string;
  }): Promise<
    | { ok: true; reply: string; candidates: Candidate[]; sessionId?: string }
    | { ok: false; error: string }
  > {
    const message = args.message.trim();
    if (!message) return { ok: false, error: 'Message is empty.' };

    const settings = this.getSettings();
    // Resolved up front — probing runs a CLI, so it's async (see health.ts)
    // and can't happen inside a sync predicate.
    const healthy = await healthyBackends(settings.backendPaths);
    // Ergo on Codex needs Bedrock, not an OpenAI sign-in (backends/ergo.ts).
    const bedrock = codexReachesBedrock(settings.backendPaths?.codex);
    const isReady = (b: Backend, m: string | undefined) => healthy.has(b) || servedByBedrock(b, m, bedrock);
    const isEnabled = (b: Backend) => settings.disabledBackends[b] !== true;
    // A worker's turn: its tier's model here, under the org's limit
    // (shared/flows/tierModels.ts). Anything else: the backend it asked for.
    const workerTurn = args.progressWorkerId
      ? pickWorkerTurn({
          backend: args.backend,
          model: args.model,
          preferredBackend: settings.preferredBackend,
          isReady,
          isEnabled,
          ceiling: workerModelCeiling(args.progressWorkerId),
          defaults: settings.flowModelDefaults,
          tiers: orgTierModelsFor(args.progressWorkerId),
        })
      : null;
    const backend = workerTurn?.backend ?? pickDrafterBackend({
      preferred: args.backend ?? settings.preferredBackend,
      isHealthy: (b: Backend) => isReady(b, args.model),
      isEnabled,
    });
    if (backend && args.backend && backend !== args.backend) {
      log('info', 'flows', `This turn runs on ${backend}${workerTurn ? ` (${workerTurn.model})` : ''} rather than ${args.backend}${args.model ? ` ${args.model}` : ''}: the org's tier model, or ${args.backend} isn't available here.`);
    }
    if (!backend) {
      return {
        ok: false,
        error:
          'No CLI is signed in to investigate with. Set up Claude, Codex, Gemini, or Copilot in Settings first.',
      };
    }
    // Working out an answer reads; the run it proposes does the changing.
    // So the server's file-writing grants stay with the runs. A write into
    // the worker's own files folder comes to `permit`, call by call.
    const ownDir = args.ownDir;
    const enabledTools = this.unattended
      ? (this.launchPolicy.unattendedAllowedTools ?? []).filter((t) => !WRITES_FILES.has(t) && t !== '*')
      : undefined;
    // Never trust a pinned model against a backend it may not belong to: the
    // pin and the backend are resolved from different places and can drift
    // apart (a worker hired under one default provider, run under another).
    // A worker's turn with no planning model of its own runs on the fast tier,
    // not the flagship (`resolveWorkerModel`).
    // and never above the org's ceiling for it (`workerModelCeiling`).
    const model = workerTurn ? workerTurn.model : resolveProducerModel(backend, args.model, settings.flowModelDefaults);
    // Run in the project so MCP servers scoped to that repo (and the model's
    // own file tools) resolve; fall back to home if no project path given.
    const cwd = args.projectPath?.trim();
    if (!cwd) return { ok: false, error: 'No project selected for the batch.' };
    const prompt = buildProducerPrompt({ ...args, warmResume: !!args.resumeSessionId });

    // Producer turns can be slow (tool round-trips against a remote source),
    // so give them a longer leash than the default one-shot timeout. They
    // also MUST call tools (MCP servers, search, read). Interactive turns keep
    // their permissive behavior; unattended restricted turns pass the caller's
    // exact allowlist and fail closed if the selected transport cannot enforce
    // it. We stream progress (running text + tools invoked) so the UI can show
    // the investigation live rather than a blank spinner; throttled so a
    // chatty turn can't flood IPC.
    let lastEmit = 0;
    let lastToolCount = -1;
    const conversationId = args.conversationId ?? (args.progressWorkerId ? (randomUUID() as UUID) : undefined);
    if (conversationId && args.progressWorkerId) this.workerTurns.set(conversationId, args.progressWorkerId as UUID);
    const result = await this.runner.oneShot({
      backend,
      model,
      prompt,
      costTag: { kind: 'planning', ...(args.progressWorkerId ? { workerId: args.progressWorkerId } : {}) },
      attachments: args.attachments,
      cwd,
      mcpAllowlist: args.mcpAllowlist,
      ...(args.mcpDeniedTools?.length ? { mcpDeniedTools: args.mcpDeniedTools } : {}),
      // A worker working out an answer reads freely: its own tools (its turn
      // loads only those) and its own repo, with `git log` or `rg`. Nobody
      // is there to approve a look. It may write only in its own files
      // folder. Other writes, anything outside its folders, and calls its
      // scope refuses, are still refused.
      permit: (tool: string, input?: string) =>
        !(args.mcpDeniedTools ?? []).includes(tool) &&
        (readsOnlyWithin(tool, input ?? '', cwd, ownDir ? [cwd, ownDir] : [cwd]) || (!!ownDir && writesOnlyIn(tool, input ?? '', ownDir))),
      // Without this the model reads "denied by user", tells the person
      // their approval didn't reach it, and offers to try again.
      refusal: `Refused by policy, not by a person: while working out an answer you may only read${ownDir ? `, and write files in your own files folder (${ownDir}) with the Write tool` : ''}. Shell commands that write, and writes anywhere else, are never allowed here, and no reply in this conversation can change that, so don't offer one. ${ownDir ? 'To send a file, write it there yourself and name its full path. ' : ''}Work that needs more goes in as a proposed run.`,
      ...(args.chrome ? { chrome: true } : {}),
      conversationId,
      resumeSessionId: args.resumeSessionId,
      // A producer that searches two issue trackers and diffs three repos is
      // doing dozens of MCP round-trips; a flat 5-minute wall clock killed
      // healthy runs mid-investigation. Budget on SILENCE instead (the same
      // shape as the flow runtime's step watchdog) with a generous absolute
      // ceiling behind it, so a turn that keeps working keeps going and only
      // a genuinely stalled one — or a runaway — gets cut.
      timeoutMs: 30 * 60_000,
      idleTimeoutMs: 5 * 60_000,
      // Never bypassPermissions: `permit` only hears calls that ask, and a
      // bypassed turn asks for nothing. A desktop shift planner that way sent
      // the day's brief to Slack itself and proposed nothing. 'default' sends
      // every call that isn't a plain read to `permit`.
      permissionMode: this.unattended ? 'acceptEdits' : 'default',
      enabledTools,
      onProgress: (snap) => {
        const now = Date.now();
        // Always emit when a new tool fires (the high-signal moment);
        // otherwise coalesce text updates to ~5/sec.
        if (snap.tools.length === lastToolCount && now - lastEmit < 200) return;
        lastEmit = now;
        lastToolCount = snap.tools.length;
        // Strip the candidates block from the live view — it's noise until
        // parsed into rows.
        const text = snap.text.replace(/<candidates>[\s\S]*$/i, '').trim();
        this.emit({
          type: 'orchestrationProducerProgress',
          text,
          tools: snap.tools,
          workerId: args.progressWorkerId,
        });
      },
    }).finally(() => {
      if (conversationId) this.workerTurns.delete(conversationId);
    });
    if (!result.ok) return { ok: false, error: result.error };

    const candidates = parseCandidates(result.text);
    return { ok: true, reply: result.text, candidates, sessionId: result.sessionId };
  }

  /// The worker whose answer turn is running in this conversation, if any.
  workerForTurn(conversationId: string): UUID | undefined {
    return this.workerTurns.get(conversationId as UUID);
  }

  // ---- DISPATCH ---------------------------------------------------------

  async startBatch(args: {
    title: string;
    projectPath: string;
    runIn?: RunIn;
    baseBranch?: string;
    maxConcurrent: number;
    producer?: { prompt: string; reply: string };
    /// Provenance, when something other than the user pressed Launch. A worker
    /// running the flow it just drafted passes its own origin here so the
    /// batch journals and scores through `syncOrchestration` exactly like a
    /// shift — work that skipped that fold would be invisible to the worker's
    /// performance review.
    origin?: Orchestration['origin'];
    items: Array<{ candidate: Candidate; flowId: string; baseBranch?: string }>;
  }, opts: {
    /// Answer once the batch is recorded instead of once its first runs have
    /// started, which waits for their worktrees. Launch uses it so the page
    /// can move on; a run that can't start shows on its own ask either way.
    background?: boolean;
  } = {}): Promise<{ ok: true; orchestrationId: UUID } | { ok: false; error: string }> {
    const projectPath = args.projectPath?.trim();
    if (!projectPath) return { ok: false, error: 'No project selected for the batch.' };
    const items = args.items.filter((i) => i.candidate && i.flowId);
    if (items.length === 0) return { ok: false, error: 'No items to launch.' };

    const runIn: RunIn = args.runIn === 'cwd' || args.runIn === 'shared' ? args.runIn : 'worktree';
    // A cwd or shared batch puts every item in one working tree, so two items
    // in flight would edit the same files underneath each other. Serialize it
    // — the queue still drains, just strictly one at a time. (The UI pins the
    // stepper to 1 in those modes; this is the load-bearing enforcement.)
    const cap =
      runIn !== 'worktree' ? 1 : Math.max(1, Math.min(8, Math.floor(args.maxConcurrent) || 1));
    // Nothing forks from a base branch in cwd mode — the run just uses
    // whatever the tree has checked out. Drop it rather than record a value
    // the launch will ignore.
    const baseBranch = runIn === 'cwd' ? undefined : args.baseBranch?.trim() || undefined;
    const orchestration: Orchestration = {
      id: randomUUID(),
      title: args.title?.trim() || 'Batch',
      projectPath,
      runIn,
      baseBranch,
      maxConcurrent: cap,
      producer: args.producer,
      origin: args.origin,
      createdAt: Date.now(),
      items: items.map<OrchestrationItem>((i) => ({
        candidate: i.candidate,
        flowId: i.flowId,
        // A shared batch's items all fork from the batch's one base.
        baseBranch:
          runIn === 'worktree' ? i.baseBranch?.trim() || baseBranch : undefined,
        status: 'queued',
      })),
    };
    this.batches.set(orchestration.id, orchestration);
    this.persistAndEmit(orchestration);
    if (opts.background) {
      // After the reply is on its way: a launch does some of its work before
      // its first await, and that would hold the reply up too.
      setImmediate(() => {
        this.pump(orchestration.id).catch((err: unknown) => log('error', 'orchestrator', 'Launching a batch failed.', err));
      });
    } else {
      await this.pump(orchestration.id);
    }
    return { ok: true, orchestrationId: orchestration.id };
  }

  // ---- PARK (scheduled proposals) ---------------------------------------

  /// Run the producer turn and record what it found as a batch. By default
  /// nothing launches — every item lands `proposed`.
  ///
  /// This is the only entry point a schedule gets. `startBatch` dispatches
  /// immediately, which is fine when a human just clicked Launch and is
  /// looking at the candidate list; it is not fine at 8am with nobody there,
  /// because the producer decides how many items exist and a bad pull would
  /// fork a dozen worktrees unsupervised. Parking keeps the expensive half of
  /// the decision with the user while still doing the slow half (the
  /// investigation) on their behalf.
  ///
  /// `autoApprove` hands the cheap half back too, for schedules whose producer
  /// the user has learned to trust — but through the cap, not around it. The
  /// first `maxItems` candidates queue and pump; everything past the cap stays
  /// `proposed`, so an unexpectedly large morning degrades into a normal
  /// parked batch instead of a dozen unsupervised worktrees.
  async parkProposal(args: {
    scheduleId?: UUID;
    scheduleName?: string;
    /// Explicit provenance. When absent, built from scheduleId/scheduleName —
    /// the worker engine passes its own `{ kind: 'worker', … }` here.
    origin?: Orchestration['origin'];
    projectPath: string;
    prompt: string;
    flowId: string;
    runIn: RunIn;
    baseBranch?: string;
    /// Work in these existing worktrees instead of forking (a worker asked
    /// from a thread on a worktree). The batch adopts them and owns nothing.
    adoptWorktrees?: AdoptedWorktrees;
    /// Run the planning turn here instead of in `projectPath` — a checkout of
    /// the same project, such as the worktree a worker was asked from. The
    /// batch still belongs to `projectPath`.
    producerCwd?: string;
    maxConcurrent: number;
    /// Title for the batch, already carrying its `[SR-n]` sequence so two
    /// mornings' worth of the same schedule are tellable apart in the ledger.
    title?: string;
    /// Set to dispatch without waiting for approval, up to `maxItems`.
    autoApprove?: { maxItems: number };
    /// Producer model override (a worker's heartbeat model).
    model?: string;
    /// Backend the producer model belongs to (a worker's heartbeat backend).
    backend?: Backend;
    /// Hard cap on recorded items per firing (a worker's items-per-shift
    /// cap). Distinct from `autoApprove.maxItems`, which bounds only the
    /// auto-launched prefix — this bounds the whole batch.
    maxItems?: number;
    /// When set, a candidate's `suggestedFlowId` is honored only if it's in
    /// this list; anything else falls back to `flowId`. A worker's planner
    /// may route items among the flows on its contract, never to an
    /// arbitrary flow it hallucinated — under autoApprove that would be an
    /// unattended launch into machinery nobody vetted for this worker.
    allowedFlowIds?: string[];
    /// Prior turn of the same thread, when this park is a follow-up. Handed
    /// to the producer so "no, the other spec" resolves against what was just
    /// said instead of starting cold.
    priorPrompt?: string;
    priorReply?: string;
    /// The whole thread so far, oldest first, when the caller keeps one.
    priorTurns?: Array<{ prompt: string; reply: string }>;
    /// Files the user attached to the ask.
    attachments?: Attachment[];
    /// Candidate titles to drop, case-insensitively — a worker's journaled
    /// rejections. The producer prompt asks the model not to re-propose them,
    /// but this filter is the guarantee: a rejected idea cannot come back
    /// even when the model ignores the instruction.
    excludeTitles?: string[];
    /// See `propose`. A worker carries its own MCP allowlist and, at the
    /// desk, its own conversation.
    mcpAllowlist?: string[];
    mcpDeniedTools?: string[];
    conversationId?: UUID;
    resumeSessionId?: string;
  }): Promise<
    | {
        ok: true;
        orchestrationId: UUID;
        count: number;
        queued: number;
        excluded: number;
        sessionId?: string;
      }
    | { ok: false; error: string }
  > {
    const projectPath = args.projectPath?.trim();
    if (!projectPath) return { ok: false, error: 'Schedule has no project.' };

    const produced = await this.propose({
      message: args.prompt,
      projectPath: args.producerCwd?.trim() || projectPath,
      model: args.model,
      backend: args.backend,
      priorPrompt: args.priorPrompt,
      priorReply: args.priorReply,
      priorTurns: args.priorTurns,
      attachments: args.attachments,
      mcpAllowlist: args.mcpAllowlist,
      ...(args.mcpDeniedTools?.length ? { mcpDeniedTools: args.mcpDeniedTools } : {}),
      conversationId: args.conversationId,
      resumeSessionId: args.resumeSessionId,
      progressWorkerId: args.origin?.kind === 'worker' ? args.origin.workerId : undefined,
      // Read off the origin rather than passed separately, so the planning
      // turn and the runs it launches can't disagree about the browser.
      chrome: args.origin?.kind === 'worker' && args.origin.browser === true,
      ...(args.origin?.kind === 'worker' ? { ownDir: workerFilesDir(args.origin.workerId) } : {}),
    });
    if (!produced.ok) return { ok: false, error: produced.error };

    const excluded = new Set(
      (args.excludeTitles ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
    );
    let kept = excluded.size
      ? produced.candidates.filter((c) => !excluded.has(c.title.trim().toLowerCase()))
      : produced.candidates;
    // Counted BEFORE the maxItems trim: `excluded` is reported to the user
    // as "dropped as previously rejected", and the cap trim is not that.
    const excludedCount = produced.candidates.length - kept.length;
    // Hard bound on how many items one firing may record at all (a worker's
    // items-per-shift cap). Producer order is best-first, so take the prefix.
    if (args.maxItems !== undefined) {
      kept = kept.slice(0, Math.max(0, Math.floor(args.maxItems)));
    }

    // Clamped here as well as validated at save time: a schedule persisted by
    // an older build, or hand-edited on disk, must not be able to talk this
    // engine into an unbounded unattended dispatch.
    const autoCap = args.autoApprove
      ? Math.max(0, Math.min(SCHEDULE_AUTO_APPROVE_MAX, Math.floor(args.autoApprove.maxItems) || 0))
      : 0;
    const runIn: RunIn = args.runIn === 'cwd' ? 'cwd' : 'worktree';
    const baseBranch = runIn === 'cwd' ? undefined : args.baseBranch?.trim() || undefined;
    const origin: Orchestration['origin'] =
      args.origin ??
      (args.scheduleId && args.scheduleName
        ? { kind: 'schedule', scheduleId: args.scheduleId, scheduleName: args.scheduleName }
        : undefined);
    const orchestration: Orchestration = {
      id: randomUUID(),
      title: args.title?.trim() || args.scheduleName || 'Batch',
      projectPath,
      runIn,
      baseBranch,
      ...(runIn === 'worktree' && args.adoptWorktrees ? { adoptWorktrees: args.adoptWorktrees } : {}),
      // Adopted worktrees are one checkout for every item, as `cwd` is: one
      // at a time, whatever the caller asked for.
      maxConcurrent:
        runIn === 'cwd' || args.adoptWorktrees ? 1 : Math.max(1, Math.min(8, Math.floor(args.maxConcurrent) || 1)),
      producer: { prompt: args.prompt, reply: produced.reply },
      origin,
      createdAt: Date.now(),
      ...(autoCap > 0 && kept.length ? { autoLaunched: true } : {}),
      items: kept.map<OrchestrationItem>((candidate, index) => ({
        candidate,
        // The producer may name a flow per candidate; the caller's flow is
        // the fallback, since there was nobody around to pick one. With
        // `allowedFlowIds` set, an off-list suggestion falls back too.
        flowId: resolveItemFlowId(candidate.suggestedFlowId, args.flowId, args.allowedFlowIds),
        baseBranch: runIn === 'cwd' ? undefined : baseBranch,
        // Producer order is the only ranking available at 8am — it triages
        // best-first by construction — so the cap takes a prefix of it.
        status: index < autoCap ? 'queued' : 'proposed',
        note:
          autoCap > 0 && index >= autoCap
            ? `Held back — over the ${autoCap}-item auto-launch cap.`
            : undefined,
      })),
    };
    // A producer that proposed nothing has produced no batch worth keeping,
    // unless a worker asked — then the empty record is that worker's desk turn
    // and carries its prose answer (see isResidueOrchestration). Skipping the
    // record here is what stops a schedule that fires all day from filling the
    // ledger with rows the user can neither read nor clear. The caller still
    // gets an id and an honest `count: 0`; it just won't resolve through
    // `get`, which is already null-tolerant.
    const residue = isResidueOrchestration(orchestration);
    if (!residue) {
      this.batches.set(orchestration.id, orchestration);
      this.persistAndEmit(orchestration);
    }
    const queued = orchestration.items.filter((i) => i.status === 'queued').length;
    // Without `autoApprove` there is deliberately no `pump` — that's what
    // approval is for. With it, the queued prefix goes now and the parked
    // remainder still waits for a human.
    if (queued > 0) await this.pump(orchestration.id);
    return {
      ok: true,
      orchestrationId: orchestration.id,
      count: orchestration.items.length,
      queued,
      excluded: excludedCount,
      sessionId: produced.sessionId,
    };
  }

  /// Park a batch the CALLER already decided on — no producer turn, no
  /// candidates to parse, no model spend. The one item is built from the
  /// caller's own words.
  ///
  /// This exists because a planning turn is a judgment call, and there are
  /// asks that carry no judgment left to make: a worker's desk `/run`, where
  /// the manager has named the flow, named the work, and is standing there.
  /// Routing those through `propose` bought nothing and cost a full research
  /// turn — the producer, holding every tool the flow holds, would answer the
  /// ask itself and emit no candidates, so the flow never ran.
  ///
  /// Everything downstream is deliberately identical to `parkProposal`: same
  /// record, same statuses, same approval gate, same ledger row. Only the
  /// candidate's provenance differs.
  async parkDirect(args: {
    origin?: Orchestration['origin'];
    projectPath: string;
    /// The work itself, verbatim — this becomes the flow's first-step prompt.
    prompt: string;
    /// Batch title AND the candidate's headline.
    title: string;
    flowId: string;
    runIn: RunIn;
    baseBranch?: string;
    /// Work in these worktrees rather than forking (see Orchestration).
    adoptWorktrees?: AdoptedWorktrees;
    maxConcurrent: number;
    /// Launch immediately instead of parking. Off by default: the guarantee
    /// that nothing typed at a desk dispatches unattended lives with the
    /// caller, and the caller is the worker engine.
    autoLaunch?: boolean;
    note?: string;
  }): Promise<
    { ok: true; orchestrationId: UUID; count: number; queued: number } | { ok: false; error: string }
  > {
    const projectPath = args.projectPath?.trim();
    if (!projectPath) return { ok: false, error: 'That worker has no project.' };
    const prompt = args.prompt?.trim();
    if (!prompt) return { ok: false, error: 'Say what you want run.' };

    const runIn: RunIn = args.runIn === 'cwd' ? 'cwd' : 'worktree';
    const baseBranch = runIn === 'cwd' ? undefined : args.baseBranch?.trim() || undefined;
    const candidate: Candidate = {
      id: randomUUID(),
      title: args.title.trim() || prompt.split('\n')[0].slice(0, 80),
      prompt,
      note: args.note,
    };
    const orchestration: Orchestration = {
      id: randomUUID(),
      title: args.title.trim() || 'Direct run',
      projectPath,
      runIn,
      baseBranch,
      ...(runIn === 'worktree' && args.adoptWorktrees ? { adoptWorktrees: args.adoptWorktrees } : {}),
      // Adopted worktrees are one checkout for every item, as `cwd` is: one
      // at a time, whatever the caller asked for.
      maxConcurrent:
        runIn === 'cwd' || args.adoptWorktrees ? 1 : Math.max(1, Math.min(8, Math.floor(args.maxConcurrent) || 1)),
      // No `reply`: there was no turn to reply. The prompt is recorded so the
      // ledger can still show what was asked for and by whom.
      producer: { prompt, reply: '' },
      origin: args.origin,
      createdAt: Date.now(),
      ...(args.autoLaunch ? { autoLaunched: true } : {}),
      items: [
        {
          candidate,
          flowId: args.flowId,
          baseBranch: runIn === 'cwd' ? undefined : baseBranch,
          status: args.autoLaunch ? 'queued' : 'proposed',
        },
      ],
    };
    this.batches.set(orchestration.id, orchestration);
    this.persistAndEmit(orchestration);
    const queued = orchestration.items.filter((i) => i.status === 'queued').length;
    if (queued > 0) await this.pump(orchestration.id);
    return { ok: true, orchestrationId: orchestration.id, count: 1, queued };
  }

  /// Release a parked batch. Items named in `approve` are queued (with an
  /// optional flow remap); every other `proposed` item is cancelled, because
  /// the user reviewed the list and left them out on purpose. Omit `approve`
  /// to take the whole batch as proposed. `keepUnpicked` launches just the
  /// named items and leaves the rest proposed — the per-item Launch on the
  /// Today reader, where the user has looked at one proposal, not the list.
  async approveBatch(args: {
    id: UUID;
    approve?: Array<{ candidateId: string; flowId?: string; baseBranch?: string }>;
    keepUnpicked?: boolean;
    /// Who approved, by name, for the work's own record.
    by?: string;
  }): Promise<{ ok: true; queued: number } | { ok: false; error: string }> {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    const proposed = o.items.filter((i) => i.status === 'proposed');
    if (proposed.length === 0) return { ok: false, error: 'Nothing is waiting for approval.' };

    type Pick = { candidateId?: string; flowId?: string; baseBranch?: string };
    const picks: Map<string, Pick> | null = args.approve
      ? new Map(args.approve.map((a) => [a.candidateId, a as Pick]))
      : null;
    let queued = 0;
    for (const item of proposed) {
      // No `approve` list at all means "take it as proposed" — every item gets
      // an empty override rather than being read as unpicked.
      const pick: Pick | undefined = picks ? picks.get(item.candidate.id) : {};
      if (!pick) {
        if (args.keepUnpicked) continue;
        item.status = 'cancelled';
        item.note = 'Not approved.';
        item.finishedAt = Date.now();
        continue;
      }
      if (pick.flowId?.trim()) item.flowId = pick.flowId.trim();
      if (o.runIn !== 'cwd' && pick.baseBranch?.trim()) item.baseBranch = pick.baseBranch.trim();
      item.status = 'queued';
      queued++;
    }
    if (queued && args.by) o.approvedBy = args.by;
    this.persistAndEmit(o);
    if (queued === 0) {
      if (args.keepUnpicked) return { ok: false, error: 'That proposal is no longer waiting.' };
      // Everything was declined — the batch is settled, not launched.
      this.maybeComplete(o);
      return { ok: true, queued: 0 };
    }
    await this.pump(o.id);
    return { ok: true, queued };
  }

  /// Reject one PAUSED or PROPOSED item — the per-item form of the decline
  /// approveBatch applies to unpicked proposals. A paused run is a proposal that got
  /// further before the user saw it, and turning it down should count the
  /// same way: settling the item to `cancelled` is what journals the
  /// rejection on a worker-origin batch and feeds the demotion streak.
  ///
  /// The child run itself is the CALLER's to delete, before calling this —
  /// the renderer routes deletion through the dirty-worktree confirm, and a
  /// decline at that prompt must leave the item exactly as it was.
  rejectItem(args: { id: UUID; candidateId: string }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    const item = o.items.find((i) => i.candidate.id === args.candidateId);
    if (!item) return { ok: false, error: `Item ${args.candidateId} not found in batch.` };
    if (item.status !== 'paused' && item.status !== 'proposed') {
      return { ok: false, error: 'Only paused or proposed work can be rejected here.' };
    }
    // The run is already deleted (or was never told about this batch's
    // interest) — drop the link so a stale terminal event can't resurrect
    // the item after it settles.
    if (item.runId) this.runToBatch.delete(item.runId);
    item.status = 'cancelled';
    item.note = 'Rejected.';
    item.finishedAt = Date.now();
    this.persistAndEmit(o);
    this.maybeComplete(o);
    // A paused run turned down no longer holds its checkout.
    void this.pump(o.id);
    this.kickTrees(o.id);
    return { ok: true };
  }

  /// Fill open concurrency slots with queued items. Each launch mints a
  /// child FlowRun — in its own worktree, or in the project's working tree
  /// for a `runIn: 'cwd'` batch (which is capped at one slot, so those items
  /// land one at a time). The run links back via `parentOrchestrationId` so
  /// `onRunUpdate` can pump the next item when it finishes. Safe to call
  /// repeatedly — it's a no-op once the cap is reached or the queue is empty.
  private async pump(orchestrationId: UUID): Promise<void> {
    const o = this.batches.get(orchestrationId);
    if (!o || this.stopped || this.restored.has(orchestrationId)) return;
    // Paused: the queue waits for `resume`. Not a completion check either —
    // queued items keep the batch open, which is the point.
    if (o.pausedAt) return;
    // Crew away: a worker batch queued before you left must not keep
    // launching its items with nobody watching. One parked while away (a
    // direct run you sent) goes ahead. `resumeWorkerBatches` refills the
    // slots when you come back.
    const awaySince = this.crewAwaySince();
    if (o.origin?.kind === 'worker' && awaySince !== undefined && o.createdAt < awaySince) return;
    // Between items, put a shared batch's worktrees back on its branch.
    if (o.runIn === 'shared' && o.adoptWorktrees && !o.items.some((i) => i.status === 'running')) {
      await reclaimSharedBranch(o.adoptWorktrees);
    }
    let launchedAny = false;
    let freedTree = false;
    // Loop because a slot may free up (a synchronous startRun failure)
    // while we're still filling — re-evaluate until no queued item can go.
    while (!this.stopped) {
      const running = o.items.filter((i) => i.status === 'running').length;
      if (running >= o.maxConcurrent) break;
      // Work that changes an adopted checkout waits its turn there, whichever
      // batch has it (`treeHeld`); `kickTrees` pumps this batch when it frees.
      const next = o.items.find((i) => i.status === 'queued' && !this.treeHeld(o, i));
      if (!next) break;
      // A worker's run waits for a place on the server. Checked and taken before
      // any await, so two pumps can't both take the last one; `kickCodeQueue`
      // pumps this batch again when one frees.
      const places = this.placesOf(o);
      const place = places ? codeKey(o.id, next.candidate.id) : null;
      if (places && place && !places.tryTake(place)) break;
      // Optimistically mark running so we don't double-launch it on the
      // next loop iteration before startRun resolves.
      next.status = 'running';
      next.startedAt = Date.now();
      launchedAny = true;
      let res: Awaited<ReturnType<FlowLauncher['startRun']>>;
      try {
        // A shared batch forks its one worktree on its first launch, and
        // again if it has since gone (merged and removed from a review) —
        // every item adopts it. A fork that fails can't go better for the
        // next item, so it fails them all; Retry tries again.
        if (o.runIn === 'shared' && !o.adoptWorktrees?.repos.every((r) => existsSync(r.worktreePath))) {
          const forked = await this.launcher.forkBatchWorktrees({
            projectPath: o.projectPath,
            // Not mined from the asks: a ticket key from the first one would
            // name a branch that carries all of them after just that one.
            name: `batch-${o.id.slice(0, 8)}`,
            baseBranch: o.baseBranch,
          });
          if (!forked.ok) {
            for (const i of o.items) {
              if (i !== next && i.status !== 'queued') continue;
              i.status = 'failed';
              i.note = forked.error;
              i.finishedAt = Date.now();
            }
            if (place) places?.release(place);
            continue;
          }
          o.adoptWorktrees = forked.worktrees;
        }
        // Batches persisted before `runIn` existed have it undefined — they
        // were all worktree batches, so that's the default. A shared batch's
        // runs are worktree runs that adopt rather than fork.
        const worker = o.origin?.kind === 'worker' ? o.origin : undefined;
        // Decided when the batch was queued, and checked again now that it
        // launches (see `runInNow`).
        const movedToWorktree = o.runIn === 'cwd' && !!worker && this.runInNow?.(worker.workerId, o.projectPath) === 'worktree';
        const runIn: 'cwd' | 'worktree' = o.runIn === 'cwd' && !movedToWorktree ? 'cwd' : 'worktree';
        let baseBranch = runIn === 'cwd' ? undefined : (next.baseBranch ?? o.baseBranch);
        // A team piece forks off its task branch; name it after that branch
        // rather than whatever ticket key the member's prompt happens to quote.
        const adoptWorktrees = runIn === 'cwd' ? undefined : o.adoptWorktrees;
        const picked =
          runIn === 'worktree' && !baseBranch && !adoptWorktrees && worker && !worker.team && this.continueBranch
            ? await this.continueBranch({ projectPath: o.projectPath, workerId: worker.workerId, title: next.candidate.title, prompt: next.candidate.prompt }).catch((err: unknown) => ({
                refused: `Not started: couldn't work out which branch its work goes on (${err instanceof Error ? err.message : String(err)}).`,
              }))
            : null;
        // Started anyway, its work would be pushed somewhere the ask didn't
        // say. A run that pushes no code (an answer, a ticket, a reply) goes ahead.
        const pushes = !worker?.onlyReads && !/^org-(?:ticket|pr-replies)-/.test(next.flowId);
        if (picked && typeof picked === 'object' && pushes) throw new Error(picked.refused);
        const continued = typeof picked === 'string' ? picked : null;
        if (continued) baseBranch = continued;
        // The repos the continued pull request is in, from the batch's own record
        // (the replies' targets, the CI watch's links), never from prose.
        const mergeRepos = continued && worker ? [...new Set([...(worker.prTargets ?? []).map((t) => t.repo), ...(worker.prLinks ?? []).map((l) => l.repo)])] : [];
        const failure = continued && this.buildFailureOf ? await this.buildFailureOf({ projectPath: o.projectPath, branch: continued }).catch(() => '') : '';
        const worktreeName =
          !adoptWorktrees && worker?.team && baseBranch?.startsWith('team/')
            ? teamPieceSlug(baseBranch, worker.team.stage, worker.workerName)
            : undefined;
        res = await this.launcher.startRun({
          flowId: next.flowId,
          projectPath: o.projectPath,
          userPrompt:
            o.runIn === 'shared' && adoptWorktrees
              ? next.candidate.prompt + sharedBranchInstruction(adoptWorktrees.branch)
              : continued
                ? `${next.candidate.prompt}\n\nThis follows up ${continued}, already pushed with its pull request open: your checkout starts from it, so its commits are here. Build on them; the server adds what you change to that branch.${failure ? `\n\n${BUILD_FAILED_HEADING} (read by the server from the build itself)\n${failure}` : ''}`
                : next.candidate.prompt,
          runIn,
          baseBranch,
          ...(worktreeName ? { worktreeName } : {}),
          ...(adoptWorktrees ? { adoptWorktrees } : {}),
          ...(place ? { codePlace: place } : {}),
          parentOrchestrationId: o.id,
          orchestrationItemTitle: next.candidate.title,
          // Its push adds to that branch, and to no other (BranchLander).
          ...(continued ? { continues: continued } : {}),
          // Its build failed: the host built it merged with its target, so the run starts from that too.
          ...(continued && failure ? { mergeWhenBehind: true } : {}),
          ...(mergeRepos.length ? { mergeRepos } : {}),
          // Stamp the worker on child runs of a worker's batch — the run
          // summary's `workerId` is what the monthly budget rollup groups by,
          // and nothing can reconstruct the tag after launch.
          ...(o.origin?.kind === 'worker'
            ? {
                workerId: o.origin.workerId,
                workerName: o.origin.workerName,
                allowExternalActions: o.origin.allowExternalActions,
                ...(o.origin.externalActionGrant?.length ? { externalActionGrant: o.origin.externalActionGrant } : {}),
                // Its role's tools: cleared in a run a person approved, or
                // when its manager always allows them.
                ...(o.origin.roleTools?.length ? { roleTools: o.origin.roleTools, roleToolsCleared: o.origin.roleToolsAlways === true || !o.autoLaunched } : {}),
                ...(!o.autoLaunched ? { launchApproved: true } : {}),
                ...(o.origin.trial ? { trial: true } : {}),
                ...(o.origin.onlyReads ? { onlyReads: true } : {}),
                ...(o.origin.browser ? { chrome: true } : {}),
                ...(o.origin.team
                  ? { team: { teamId: o.origin.team.teamId, teamName: o.origin.team.teamName, taskId: o.origin.team.taskId } }
                  : {}),
              }
            : {}),
          // The RESOLVED policy, not the raw one: spreading an omitted policy
          // handed every child `unattended: undefined`, which the runtime
          // reads as attended — a batch's children getting more authority
          // than its producer turn, from the same unnamed caller.
          unattended: this.unattended,
          unattendedAllowedTools: this.unattended
            ? (this.launchPolicy.unattendedAllowedTools ?? [])
            : this.launchPolicy.unattendedAllowedTools,
        });
      } catch (err) {
        // startRun should return {ok:false}, but guard against an unexpected
        // throw so a single bad launch can't wedge the item at `running`.
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (res.ok) {
        next.runId = res.runId;
        // Its run holds the place from here; the runtime moved it already,
        // unless the run has ended or paused since.
        if (place) places?.move(place, res.runId);
        // Read afresh: `abort` and `abortItem` settle it while startRun is awaited.
        const settled = (next as OrchestrationItem).status;
        if (settled === 'failed' || settled === 'cancelled') {
          // Stopped while it was launching (`abort`, `abortItem`): the run
          // that just came back has nobody waiting for it.
          try {
            this.launcher.abortRun({ runId: res.runId });
          } catch {
            // best-effort
          }
          this.releasePlace(res.runId);
          freedTree = true;
          continue;
        }
        this.runToBatch.set(res.runId, o.id);
        // On disk now, not once the rest of the batch has launched: a restart
        // in between would find this one still queued and start it twice.
        this.persistAndEmit(o);
        // Close a race: if the child run already reached a terminal state
        // synchronously (e.g. an immediate abort inside executeStep) before
        // we recorded its runId, its terminal update would have found no
        // matching item and been dropped. Re-check now that runId is set.
        // A pause is lost the same way: a worker run whose first step needs
        // your OK stops inside startRun, and its item read "running" with
        // nobody told it was waiting on them.
        const cur = this.launcher.getRun(res.runId);
        if (cur && (cur.state.kind === 'done' || cur.state.kind === 'aborted' || cur.state.kind === 'paused')) {
          this.onRunUpdate(cur);
        }
      } else {
        // Launch failed (preflight, worktree collision, etc.) — mark the
        // item failed and keep going so one bad item can't stall the batch.
        next.status = 'failed';
        next.note = res.error;
        next.finishedAt = Date.now();
        // Another batch may be waiting for the place.
        if (place) places?.release(place);
        freedTree = true;
      }
    }
    if (launchedAny) this.persistAndEmit(o);
    this.maybeComplete(o);
    // A launch that failed gave back the checkout it would have worked in.
    if (freedTree && o.adoptWorktrees) this.kickTrees(o.id);
  }

  /// Whether `next` has to wait for a checkout another run is changing.
  ///
  /// A batch that adopts worktrees works in somebody's live checkout: a
  /// thread's worktree a worker was asked from, or a team task's branch. Its
  /// own items go one at a time (`maxConcurrent` is 1), but two batches can
  /// adopt the same one (two asks in a thread), so the wait is across
  /// batches. A run paused on a question still holds the checkout: it picks
  /// up where it stopped, and edits made under it meanwhile would be the
  /// mess this exists to stop. Work that only reads (`holdsCheckout`: an
  /// answer-only flow, or a worker whose flows change no code) neither waits
  /// nor holds. A `shared` batch forked its worktree for itself alone.
  private treeHeld(o: Orchestration, next: OrchestrationItem): boolean {
    if (o.runIn === 'shared' || !o.adoptWorktrees || !holdsCheckout(next, onlyReadsOf(o))) return false;
    const trees = new Set(o.adoptWorktrees.repos.map((r) => treeKey(r.worktreePath)));
    for (const other of this.batches.values()) {
      if (other.runIn === 'shared' || !other.adoptWorktrees?.repos.some((r) => trees.has(treeKey(r.worktreePath)))) continue;
      if (other.items.some((i) => i !== next && this.holdsTree(other, i))) return true;
    }
    return false;
  }

  /// Whether an item is in its checkout now. Only while its run is really
  /// there: an item left "paused" by a run that was since deleted must not
  /// keep everyone else out of the checkout for good. One just launched has
  /// no run id yet and holds it all the same.
  private holdsTree(o: Orchestration, i: OrchestrationItem): boolean {
    if (!holdsCheckout(i, onlyReadsOf(o))) return false;
    if (i.status === 'running') return !i.runId || !!this.launcher.getRun(i.runId);
    if (i.status === 'paused') return !!i.runId && this.launcher.getRun(i.runId)?.state.kind === 'paused';
    return false;
  }

  /// An adopted checkout may have freed: pump every batch with work waiting
  /// on one, oldest first, so asks take it in the order they were made.
  private kickTrees(except?: UUID): void {
    const waiting = [...this.batches.values()]
      .filter((o) => o.id !== except && o.runIn !== 'shared' && !!o.adoptWorktrees && o.items.some((i) => i.status === 'queued'))
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const o of waiting) void this.pump(o.id);
  }

  /// The server's limit on code runs at once (pools.ts), a number or read
  /// each time. Null: no limit.
  setCodeRunCap(cap: number | null | (() => number | null)): void {
    this.codePlaces.setCap(typeof cap === 'function' ? cap : () => cap);
    this.codePlaces.poke();
  }

  /// The limit may have been raised: start what now fits. Does nothing
  /// while the server is at its limit, so it is cheap to call on a timer.
  pokeCodeQueue(): void {
    this.codePlaces.poke();
    this.lightPlaces.poke();
  }

  /// The server's limit on workers' runs with no checkout, as `setCodeRunCap`.
  setLightRunCap(cap: number | null | (() => number | null)): void {
    this.lightPlaces.setCap(typeof cap === 'function' ? cap : () => cap);
    this.lightPlaces.poke();
  }

  /// Light runs going now, waiting, and the limit on them. For the metrics.
  lightRunLoad(): { running: number; waiting: number; cap: number | null } {
    return { running: this.lightPlaces.running, waiting: this.waitingFor(this.lightPlaces), cap: this.lightPlaces.cap };
  }

  /// Which places this batch's next run needs one of: a code run's, or a
  /// worker's light one's. A person's own run in place needs none.
  private placesOf(o: Orchestration): CodePlaces | null {
    if (this.isCodeRun(o)) return this.codePlaces;
    return o.origin?.kind === 'worker' ? this.lightPlaces : null;
  }

  private releasePlace(key: string): void {
    this.codePlaces.release(key);
    this.lightPlaces.release(key);
  }

  /// Start what was queued when the server last stopped, oldest batch first,
  /// as places allow. Call once, at start, after the workers have loaded.
  /// Returns how many pieces of work it kept.
  carryOnQueued(): number {
    const batches = [...this.restored]
      .map((id) => this.batches.get(id))
      .filter((o): o is Orchestration => !!o)
      .sort((a, b) => a.createdAt - b.createdAt);
    this.restored.clear();
    let n = 0;
    for (const o of batches) {
      n += o.items.filter((i) => i.status === 'queued').length;
      void this.pump(o.id);
    }
    return n;
  }

  /// The process is going down: runs end as their agents are stopped, and
  /// the places they free must not start the next in line.
  stopLaunching(): void {
    this.stopped = true;
  }

  /// Code runs going now, and the limit on them. For logs and metrics.
  codeRunLoad(): { running: number; cap: number | null } {
    return { running: this.codePlaces.running, cap: this.codePlaces.cap };
  }

  /// Code runs queued behind the server's limit: runs waiting to go on, and
  /// the queued items of batches that would launch them now if there were
  /// room. For Setup → Capacity and the metrics.
  codeRunsWaiting(): number {
    return this.waitingFor(this.codePlaces);
  }

  private waitingFor(places: CodePlaces): number {
    if (places.hasRoom()) return 0;
    const awaySince = this.crewAwaySince();
    let n = places.waiting;
    for (const o of this.batches.values()) {
      if (o.pausedAt || (o.origin?.kind === 'worker' && awaySince !== undefined && o.createdAt < awaySince)) continue;
      const queued = o.items.filter((i) => i.status === 'queued').length;
      if (!queued || this.placesOf(o) !== places) continue;
      n += Math.min(queued, Math.max(0, o.maxConcurrent - o.items.filter((i) => i.status === 'running').length));
    }
    return n;
  }

  /// Whether this batch's next run works in a checkout of its own: what the
  /// server limits. A run in place (one at a time per batch already) or in
  /// an everyday project's scratch folder (runtime.ts) builds nothing.
  private isCodeRun(o: Orchestration): boolean {
    const worker = o.origin?.kind === 'worker' ? o.origin : undefined;
    // The same decision `pump` makes at launch (see `runInNow`).
    const movedToWorktree = o.runIn === 'cwd' && !!worker && this.runInNow?.(worker.workerId, o.projectPath) === 'worktree';
    if (o.runIn === 'cwd' && !movedToWorktree) return false;
    return !(worker && hasEverydayMarker(o.projectPath));
  }

  /// A place may have freed: pump every batch with work
  /// queued, oldest first. Each takes places in that order, since a pump
  /// checks and takes one before its first await.
  private kickCodeQueue(): void {
    if (this.codePlaces.cap === null && this.lightPlaces.cap === null) return;
    const waiting = [...this.batches.values()]
      .filter((o) => o.items.some((i) => i.status === 'queued'))
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const o of waiting) void this.pump(o.id);
  }

  /// Called by the runtime (via the registered observer) on EVERY run
  /// update. We react to a batch child run's transitions: pausing (free the
  /// slot, pump the next item — a human checkpoint shouldn't stall the batch),
  /// resuming, and finishing.
  onRunUpdate(run: FlowRun): void {
    const orchId = run.parentOrchestrationId ?? this.runToBatch.get(run.id);
    if (!orchId) return;
    const o = this.batches.get(orchId);
    if (!o) return;
    const item = o.items.find((i) => i.runId === run.id);
    if (!item) return;

    const kind = run.state.kind;

    // Paused: the flow hit a `pause_before` step and is waiting for the user
    // to continue it in the Flows tab. It's no longer doing work, so park it
    // and free its concurrency slot — pump the next queued item so the batch
    // keeps flowing while the human checkpoint is outstanding.
    if (kind === 'paused') {
      if (item.status === 'paused') return; // already parked — idempotent
      item.status = 'paused';
      item.branchName = run.branchName ?? item.branchName;
      // Drop the slot-occupying mapping is NOT needed (we keep runToBatch so
      // the eventual resume→finish still routes here); we just stop counting
      // it as running via the status.
      this.persistAndEmit(o);
      this.releasePlace(run.id);
      void this.pump(orchId);
      return;
    }

    // Resumed: a parked item went back to work (the user clicked Continue).
    // Flip it back to running for display. Note this can transiently exceed
    // the batch's own cap — acceptable, since the slot was reallocated while
    // it was parked and we honor the user's resume. Never the server's: the
    // runtime has it wait for a place first (`FlowRun.waitingForPlace`).
    if (kind === 'running') {
      if (item.status === 'paused') {
        item.status = 'running';
        this.persistAndEmit(o);
      }
      return;
    }

    // Terminal. Reachable from either `running` or `paused` (a paused run can
    // be aborted while parked). Ignore if the item is already terminal.
    if (kind === 'done' || kind === 'aborted') {
      if (item.status !== 'running' && item.status !== 'paused') return;
      item.status = kind === 'done' ? 'done' : 'failed';
      item.finishedAt = Date.now();
      item.branchName = run.branchName ?? item.branchName;
      if (kind === 'aborted' && !item.note) item.note = 'Run aborted.';
      this.runToBatch.delete(run.id);
      this.persistAndEmit(o);
      // Fire-and-forget: the item is already terminal and persisted above, so
      // a slow or failing git call can't hold up the batch or lose the
      // result. It lands as a second persist+emit when it resolves.
      void this.captureLandingCommit(o.id, item.candidate.id, run);
      // A slot freed up (if it was running) — fill it, and any place on the
      // server or checkout it held.
      this.releasePlace(run.id);
      void this.pump(orchId);
      this.kickTrees(orchId);
    }
  }

  abort(args: { id: UUID }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    // Cancel queued items FIRST, before aborting any running one. Aborting a
    // running child run emits its terminal update synchronously, which calls
    // onRunUpdate → pump — and pump would happily launch a still-queued item
    // mid-abort. Draining the queue up front means there's nothing left for
    // that pump to start.
    o.pausedAt = undefined;
    for (const item of o.items) {
      // `queued` never launched, and neither did `proposed` (aborting a
      // parked batch is how the user says "not this morning's list"); a
      // `paused` item with no run (shouldn't happen, but be defensive) has
      // nothing to kill — settle all three straight to cancelled so they
      // can't hold the batch open.
      if (
        item.status === 'queued' ||
        item.status === 'proposed' ||
        (item.status === 'paused' && !item.runId)
      ) {
        item.status = 'cancelled';
        item.finishedAt = Date.now();
      }
    }
    for (const item of o.items) {
      // Kill anything tied to a live or checkpointed child run: `running`
      // items hold a concurrency slot, `paused` ones are parked at a
      // `pause_before` step waiting for the user. Neither is terminal, so if
      // abort skips them the batch never completes — leaving the ledger stuck
      // on "Abort batch" with no "Clear" and abort appearing to do nothing.
      if ((item.status === 'running' || item.status === 'paused') && item.runId) {
        const runId = item.runId;
        this.runToBatch.delete(runId);
        // running was in flight → failed; paused never produced a result and
        // the user chose to abort → cancelled.
        item.status = item.status === 'running' ? 'failed' : 'cancelled';
        item.note = item.note ?? 'Batch aborted.';
        item.finishedAt = Date.now();
        try {
          // The run's own abort path may emit a terminal update that
          // re-enters onRunUpdate — harmless now: the item is already
          // terminal so onRunUpdate's `status !== 'running'` guard no-ops.
          this.launcher.abortRun({ runId });
        } catch {
          // best-effort
        }
        this.releasePlace(runId);
      }
    }
    this.persistAndEmit(o);
    this.maybeComplete(o);
    // Its checkout is free.
    this.kickTrees(o.id);
    return { ok: true };
  }

  /// Stop one item and leave the rest of its batch as it is: Stop on one
  /// piece of work, where `abort` is Stop on the list. Settles the way
  /// `abort` settles each item (a running one failed, one that was waiting
  /// or parked cancelled), then lets the next queued item take its slot.
  abortItem(args: { id: UUID; candidateId: string }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    const item = o.items.find((i) => i.candidate.id === args.candidateId);
    if (!item) return { ok: false, error: `Item ${args.candidateId} not found in batch.` };
    if (item.status !== 'queued' && item.status !== 'running' && item.status !== 'paused') {
      return { ok: false, error: 'That work has already stopped.' };
    }
    const runId = item.runId;
    // Settled before its run is told: the run's own abort emits a terminal
    // update that re-enters onRunUpdate, which then finds nothing to do.
    if (runId) this.runToBatch.delete(runId);
    item.status = item.status === 'running' ? 'failed' : 'cancelled';
    item.note = item.note ?? 'Stopped.';
    item.finishedAt = Date.now();
    if (runId) {
      try {
        this.launcher.abortRun({ runId });
      } catch {
        // best-effort
      }
      this.releasePlace(runId);
    }
    this.persistAndEmit(o);
    this.maybeComplete(o);
    void this.pump(o.id);
    this.kickTrees(o.id);
    return { ok: true };
  }

  /// Pause a batch a person wants to stop for now without throwing it away:
  /// nothing queued launches, and each running child finishes the step it is
  /// on and stops before the next one (reason `held`). Children already
  /// paused for their own reasons stay as they are. Stopping at a boundary
  /// rather than killing the step means Resume picks up with nothing lost.
  pause(args: { id: UUID }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    if (o.pausedAt) return { ok: true };
    if (!o.items.some((i) => i.status === 'queued' || i.status === 'running')) {
      return { ok: false, error: 'Nothing in this batch is running or waiting to run.' };
    }
    o.pausedAt = Date.now();
    for (const item of o.items) {
      if (item.status !== 'running' || !item.runId) continue;
      try {
        this.launcher.holdRun({ runId: item.runId });
      } catch {
        // best-effort — the queue is held regardless
      }
    }
    this.persistAndEmit(o);
    return { ok: true };
  }

  /// Wire the worker crew's away state into `pump`.
  setCrewAwaySince(fn: () => number | undefined): void {
    this.crewAwaySince = fn;
  }

  /// The crew is back: fill open slots in every worker batch that `pump`
  /// held while it was away.
  resumeWorkerBatches(): void {
    for (const o of this.batches.values()) {
      if (o.origin?.kind === 'worker') void this.pump(o.id);
    }
  }

  /// Undo `pause`: withdraw holds not yet reached, continue the children a
  /// hold stopped, and fill open slots from the queue again.
  resume(args: { id: UUID }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    if (!o.pausedAt) return { ok: true };
    o.pausedAt = undefined;
    this.persistAndEmit(o);
    for (const item of o.items) {
      if ((item.status !== 'running' && item.status !== 'paused') || !item.runId) continue;
      try {
        this.launcher.releaseHold({ runId: item.runId });
      } catch {
        // best-effort — a run that can't be released can still be continued by hand
      }
    }
    void this.pump(args.id);
    return { ok: true };
  }

  /// Re-queue failed/cancelled items so they launch again as fresh runs (in a
  /// fresh worktree, or back in the project's tree for a cwd batch — `pump`
  /// re-reads the batch's `runIn`). With `candidateId`, retry just that one;
  /// without, retry every failed/cancelled item. Reactivates a completed batch.
  retry(args: { id: UUID; candidateId?: string }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (!o) return { ok: false, error: `Batch ${args.id} not found.` };
    const targets = o.items.filter(
      (i) =>
        (i.status === 'failed' || i.status === 'cancelled') &&
        (!args.candidateId || i.candidate.id === args.candidateId),
    );
    if (targets.length === 0) return { ok: false, error: 'Nothing to retry.' };
    for (const item of targets) {
      // Drop any stale run mapping and clear the prior attempt's traces so the
      // item launches clean. The old child run (if any) keeps its own history;
      // retry mints a brand-new run.
      if (item.runId) this.runToBatch.delete(item.runId);
      item.status = 'queued';
      item.runId = undefined;
      item.note = undefined;
      item.branchName = undefined;
      item.headSha = undefined;
      item.startedAt = undefined;
      item.finishedAt = undefined;
      item.queuedAt = undefined;
    }
    // Re-queuing means the batch is active again.
    o.completedAt = undefined;
    this.persistAndEmit(o);
    void this.pump(args.id);
    return { ok: true };
  }

  delete(args: { id: UUID }): { ok: true } | { ok: false; error: string } {
    const o = this.batches.get(args.id);
    if (o) {
      // Stop anything still in flight before forgetting the record, else
      // its terminal update would route to a batch that no longer exists.
      for (const item of o.items) {
        if (item.status === 'running' && item.runId) {
          try {
            this.launcher.abortRun({ runId: item.runId });
          } catch {
            // best-effort
          }
          this.runToBatch.delete(item.runId);
          this.releasePlace(item.runId);
        }
      }
    }
    this.batches.delete(args.id);
    this.restored.delete(args.id);
    deleteOrchestration(args.id);
    this.emit({ type: 'orchestrationDeleted', id: args.id });
    // Whatever it was running gave its checkout back.
    this.kickTrees();
    return { ok: true };
  }

  list(): Orchestration[] {
    return Array.from(this.batches.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: UUID): Orchestration | null {
    return this.batches.get(id) ?? null;
  }

  // ---- internals --------------------------------------------------------

  private maybeComplete(o: Orchestration): void {
    if (!o.completedAt && isOrchestrationComplete(o)) {
      o.completedAt = Date.now();
      // Everything settled while it was paused; a finished batch has no
      // Resume to offer.
      o.pausedAt = undefined;
      this.persistAndEmit(o);
    }
  }

  /// Record the commit an item's work ended up on, so the ledger can still
  /// reach it after the run is gone (see `OrchestrationItem.headSha`).
  ///
  /// Two sources, in order, because the two failure modes are opposite:
  ///   1. `HEAD` in the run's own cwd. For a worktree run that IS the
  ///      worktree, and it stays right even if the flow renamed or deleted
  ///      the branch out from under us. For a `runIn: 'cwd'` run it's the
  ///      project's HEAD, which is exactly where that run committed.
  ///   2. The branch, resolved in the OWNER checkout. Covers the case (1)
  ///      can't: a flow that removed its own worktree mid-run — which worker
  ///      shifts do routinely — leaving the directory gone but the ref live.
  /// Both failing means there is nothing to point at, and we leave `headSha`
  /// unset rather than storing a guess.
  private async captureLandingCommit(
    orchId: UUID,
    candidateId: string,
    run: FlowRun,
  ): Promise<void> {
    const revParse = async (rev: string, cwd: string): Promise<string | null> => {
      try {
        const res = await runGitAsync(['rev-parse', '--verify', rev], cwd);
        const sha = res.stdout.trim();
        return res.exitCode === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
      } catch {
        return null;
      }
    };

    const sha =
      (await revParse('HEAD', run.projectPath)) ??
      (run.branchName ? await revParse(run.branchName, flowRunOwnerPath(run)) : null);
    if (!sha) return;

    // Re-resolve rather than closing over the item: an await ago the batch
    // could have been deleted, or the item retried (which clears runId and
    // starts a fresh attempt). Writing through a stale reference would
    // resurrect a pointer the retry deliberately cleared.
    const o = this.batches.get(orchId);
    if (!o) return;
    const item = o.items.find((i) => i.candidate.id === candidateId);
    if (!item || item.runId !== run.id || item.headSha === sha) return;
    item.headSha = sha;
    this.persistAndEmit(o);
  }

  /// Record the outcome of an "update with base" on the item whose work is
  /// at `headSha` (see main/flows/landingUpdate). Matched by commit rather
  /// than candidate id because the audit that drives it only knows the
  /// commit. `pending` parks a conflicted merge on the item; `landed` moves
  /// the item to the merged branch and clears anything parked. Returns false
  /// when no item matches — the batch was deleted or already repointed.
  setLandingUpdate(
    orchId: UUID,
    headSha: string,
    patch: { pending: PendingLandingUpdate } | { landed: { headSha: string; branchName: string } } | { clear: true },
  ): boolean {
    const o = this.batches.get(orchId);
    const item = o?.items.find((i) => i.headSha === headSha);
    if (!o || !item) return false;
    if ('pending' in patch) {
      item.landingUpdate = patch.pending;
    } else if ('landed' in patch) {
      item.headSha = patch.landed.headSha;
      item.branchName = patch.landed.branchName;
      delete item.landingUpdate;
    } else {
      delete item.landingUpdate;
    }
    this.persistAndEmit(o);
    return true;
  }

  private persistAndEmit(o: Orchestration): void {
    // Every way into the queue passes here, so this is where its age starts.
    for (const i of o.items) if (i.status === 'queued') i.queuedAt ??= Date.now();
    saveOrchestration(o);
    this.emit({ type: 'orchestrationUpdate', orchestration: structuredClone(o) });
  }
}

function resolveItemFlowId(
  suggested: string | undefined,
  fallback: string,
  allowed: string[] | undefined,
): string {
  const s = suggested?.trim();
  if (!s) return fallback;
  if (allowed && !allowed.includes(s)) return fallback;
  return s;
}
