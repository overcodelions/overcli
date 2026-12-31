// Shared type definitions used by both the Electron main process and the
// renderer. Modeled on the Swift app's Conversation / Project / StreamEvent
// types so the JSON persistence shape stays compatible where it can.

import type { Flow, FlowArtifact, FlowRun, FlowToolDescriptor } from './flows/schema';
import type { TranscriptLevel } from './transcriptLevel';
import type { Candidate, Orchestration, RecentPrompt, RunIn } from './flows/orchestration';
import type { LandingAudit, LandingUpdateResult } from './flows/landingAudit';
import type { Schedule } from './flows/schedule';
import type { FlowRiskFinding } from './flows/riskScan';
import type { ImportSet, ImportedService } from './servicesImport';
import type { SharePreview, SharedRepoMatch, SharedStack } from './stackShare';
import type { WorktreeChoice } from './worktrees';
import type { BranchChoice } from './refChoices';
import type { StatusAction, StatusPrefsPatch, StatusSummary, StatusSurfacePrefs } from './statusSurface';
import type { MachineValueForm } from './machineValues';
import type {
  LeaseDecision,
  MachineEntry,
  MachineValueNeed,
  PortHolderKind,
  MachineValuesView,
  SharedValuesView,
  ServiceOption,
  ServiceBinding,
  ServiceProposal,
  ServiceFinding,
  ServiceRuntime,
  ReadinessProbe,
  RemovedServices,
  ServiceSpec,
  StackView,
  OutputMatch,
  OutputLevel,
} from './services';
import type {
  HeldHandoff,
  HireMessage,
  HireQuestion,
  Worker,
  WorkerContract,
  WorkerErrandResult,
  WorkerJournalEntry,
  WorkerScorecard,
  WorkerTrustLevel,
  WorkersAway,
} from './flows/worker';
import type { PortableWorker, WorkerImportNotes } from './flows/workerYaml';
import type { PersonalizationQuestion, UserProfile } from './flows/personalize';
import type { WorkerReport } from './flows/workerReport';
import type { Treasury, TreasuryAllocation } from './flows/treasury';
import type { Team, TeamHireRequest, TeamMember, TeamRosterDraft, TeamTask } from './flows/team';
import type { ProcessDef, ProcessItem, ProcessSchedule, ProcessStage } from './org/process';
import type { OrgImportReport } from './org/orgImport';
import type { ScheduleTrigger } from './flows/schedule';
import type { FlowTemplate } from './flows/templates';
import type { ChangelogRelease } from './changelog';
import type { ErrandPlace, WorkerAsk, WorktreeSnapshot } from './workerMentions';
import type { InboundHandoff } from './handoff';
import type { BranchStatus, PromptHit, RepoBranch, RunTranscript, WorkLogEntry, WorkPr } from './workRecords';
// Type-only, so the types ⇄ modelCatalog cycle is erased at compile time.
import type { FlowModelDefaults } from './modelCatalog';
import type { CiDeployBlock, CiDeployFile, CiTarget, WorkerCiPermissionPolicy } from './flows/ciDeploy';
import { DEFAULT_CLEANUP_RULES, type CleanupRules } from './cleanupRules';

export type UUID = string;
export type Backend = 'claude' | 'codex' | 'gemini' | 'ollama' | 'copilot';
export type PermissionMode = 'default' | 'plan' | 'auto' | 'acceptEdits' | 'bypassPermissions';
/// What the last update check found. `unknown` until one has answered, and
/// always in dev builds, which never check.
export type UpdateStatus =
  | { state: 'unknown' }
  | { state: 'latest' }
  | { state: 'available' | 'downloaded'; version: string };
export type EffortLevel = 'low' | 'medium' | 'high' | 'max' | '';
export type ResponseStyle = 'normal' | 'concise' | 'efficient';
export type ResponseMode = 'full' | 'swift' | 'turbo' | 'warp';

/// Curated rebound presets surfaced in the UI. 'custom' means the user
/// edited the underlying fields directly and we shouldn't try to pin a
/// preset name on the result. See `src/main/reboundPresets.ts` for the
/// source of truth on how each one resolves to backend/model/persona.
export type ReviewPreset =
  'half-finished' | 'security' | 'cheap-paranoid' | 'skeptical-user' | 'design-review' | 'independent' | 'custom';

/// Persona keys for the reviewer prompt preamble. The actual prompt
/// text lives in the same table — storing the key lets us tweak wording
/// without migrating saved conversations.
export type PersonaKey = 'half-finished' | 'security' | 'critic' | 'skeptical-user' | 'design';

export interface ToolUseBlock {
  id: string;
  name: string;
  /// Raw JSON string of the tool's arguments. The Swift app also parsed this
  /// for known tools; we do the same lazily at render time.
  inputJSON: string;
  filePath?: string;
  oldString?: string;
  newString?: string;
}

export interface ToolResultBlock {
  id: string;
  content: string;
  isError: boolean;
  /// Files a shell command changed, attached by main after the call returns
  /// (see `commandFileChanges.ts`). Edit and Write carry their own diff in
  /// their input; a `sed -i` or a heredoc'd script carries nothing, and
  /// without this the most important edit of a turn shows up as a wall of
  /// script with no way to see what it did.
  fileChanges?: CommandFileChange[];
}

/// One file a command changed, measured by snapshotting the working tree on
/// either side of the call.
export interface CommandFileChange {
  /// Absolute, so the row can open the file.
  path: string;
  /// Relative to the repo root, for display.
  relPath: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  /// Unified diff for just this file. Absent for binaries and for patches
  /// over the size cap — the counts still say how much moved.
  patch?: string;
}

export interface AssistantEventInfo {
  model: string | null;
  text: string;
  toolUses: ToolUseBlock[];
  thinking: string[];
  /// Opaque (redacted / encrypted) reasoning — visible as a pill but not rendered
  hasOpaqueReasoning?: boolean;
  /// Set on streaming snapshots synthesized from `stream_event` deltas so
  /// the runner can skip reviewer-digest bookkeeping that the final
  /// non-partial `assistant` event will do once anyway. The renderer still
  /// shows partial events — that's the whole point.
  isPartial?: boolean;
  /// Progress narration ("I'll trace…", "Now checking…") rather than the
  /// answer. Codex marks its messages this way; a hidden turn's reply leaves
  /// them out.
  commentary?: boolean;
  /// Token usage reported on this assistant message. Pulled from the
  /// CLI's `message.usage` block on the consolidated `assistant` line
  /// (not on per-token deltas). The SubagentDrawer's inline card sums
  /// these across a subagent's stream to surface "12 tool uses · 78k
  /// tokens"-style totals. Absent on streaming snapshots.
  usage?: ModelUsage;
}

export interface SystemInitInfo {
  sessionId: string;
  model: string;
  cwd: string;
  apiKeySource: string;
  tools: string[];
  slashCommands: string[];
  mcpServers: Array<{ name: string; status: string }>;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /// Size of this model's context window, as reported by the CLI's
  /// per-model `modelUsage` block on the result line (e.g. 1_000_000 for
  /// `claude-opus-5[1m]`). Only the result path carries it — per-message
  /// usage blocks come straight from the API and don't include it. It is
  /// the denominator for the footer's context meter; absent means we show
  /// occupancy in raw tokens instead of a percentage.
  contextWindow?: number;
}

export interface ResultInfo {
  subtype: string;
  isError: boolean;
  durationMs: number;
  totalCostUSD: number;
  modelUsage: Record<string, ModelUsage>;
}

export interface RateLimitInfo {
  status: string;
  rateLimitType: string;
  remaining?: number;
  resetsAt?: number;
  limit?: number;
}

export interface PermissionRequestInfo {
  backend?: Backend;
  requestId: string;
  toolName: string;
  description: string;
  toolInput: string;
  decided?: 'allow' | 'deny';
  /// Set when the app answered on its own — an unattended worker's policy —
  /// rather than a person clicking. The card shows the decision and why,
  /// and offers no buttons: the answer has already been given.
  decidedBy?: 'policy';
  decisionNote?: string;
  /// Filesystem path the request references (when the main process can
  /// pick one out of toolInput). Used by the card to offer an "Allow +
  /// add this directory for the session" action.
  requestedPath?: string;
  /// True when requestedPath is outside the conversation's current set of
  /// allowed directories (cwd + projects + workspaces + prior grants).
  outsideAllowedDirs?: boolean;
  /// What "Always allow" grants, as a Claude Code rule. Undefined: the
  /// request predates the chat policy (or is a flow step's) — grant the
  /// tool name. Null: this call shouldn't be remembered (a risky or
  /// compound command), so the card offers Allow only.
  alwaysAllowRule?: string | null;
  /// Set when the call is one overcli always asks about. Shown on the card.
  riskNote?: string;
}

export interface CodexApprovalInfo {
  callId: string;
  kind: 'exec' | 'patch';
  command?: string;
  changesSummary?: string;
  reason?: string;
  decided?: 'allow' | 'deny';
}

export interface UserInputQuestionOption {
  label: string;
  description: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options?: UserInputQuestionOption[] | null;
}

export interface UserInputAnswer {
  answers: string[];
}

export interface UserInputRequestInfo {
  backend?: Backend;
  requestId: string;
  threadId?: string;
  turnId: string;
  itemId: string;
  questions: UserInputQuestion[];
  submitted?: boolean;
}

export interface PatchFileChange {
  id: string;
  path: string;
  kind: 'add' | 'modify' | 'delete' | 'move';
  movedFrom?: string;
  additions: number;
  deletions: number;
  /// Unified-diff text (optional — older patches may only carry summary).
  diff?: string;
}

export interface PatchApplyInfo {
  id: string;
  files: PatchFileChange[];
  success: boolean;
  stderr?: string;
}

/// One sub-agent inside a running Workflow/Task, distilled from the
/// `workflow_progress` array on `task_progress` system events. The CLI
/// emits the full agent set on every progress tick, so the renderer keys
/// these by `index` and lets newer ticks overwrite older ones.
export interface TaskAgentProgress {
  index: number;
  label: string;
  phaseTitle?: string;
  /// 'start' | 'done' | 'error' | 'queued' … — whatever the CLI reports.
  state: string;
  /// First ~1 sentence of the agent's prompt, for the row subtitle.
  promptPreview?: string;
  /// First chunk of the agent's final answer once it's done.
  resultPreview?: string;
  lastToolName?: string;
  lastToolSummary?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
}

/// A background Workflow/Task lifecycle update. Claude Code runs the
/// `Workflow` tool (and background `Agent`s) as a detached task and
/// reports progress out-of-band via `system` lines carrying a `task_id`
/// and the originating `tool_use_id`. We fold every subtype
/// (task_started / task_progress / task_updated / task_notification)
/// into this one shape; the renderer buckets them by `toolUseId` so the
/// inline Workflow card can show live phase/agent progress instead of a
/// dead generic tool card.
export interface TaskProgressInfo {
  taskId: string;
  /// The `Workflow`/`Task` tool_use block this task belongs to. Ties the
  /// out-of-band progress stream back to the inline card in the transcript.
  toolUseId: string;
  /// Coarse lifecycle phase derived from the system subtype.
  phase: 'started' | 'progress' | 'completed';
  /// Fine-grained status string when the CLI provides one ("completed",
  /// "failed", …); undefined while merely running.
  status?: string;
  taskType?: string;
  workflowName?: string;
  description?: string;
  /// Rolled-up usage for the whole task (tokens / tool calls / duration).
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  /// Per-agent progress, present on `task_progress` ticks. Empty on the
  /// started/completed bookends.
  agents?: TaskAgentProgress[];
}

export interface ReviewInfo {
  backend: string;
  text: string;
  isRunning: boolean;
  error?: string;
  startedAt: number;
  round: number;
  mode?: string;
  thinking?: string;
  /// One-line summaries of tool calls the reviewer made while
  /// producing the verdict — `Read /path/to/file`, `Grep validateStages`,
  /// `Bash ls`. Streamed live so the user sees the reviewer doing work
  /// instead of just a spinner. Empty when the reviewer didn't invoke
  /// any tools (most non-claude paths today).
  toolActivity?: string[];
  raw?: string;
}

/// One conversation with a turn in flight, as reported by
/// `runner:runningSnapshot`. The authoritative answer to "is this
/// conversation busy right now" — see the channel's doc comment.
export interface RunningConversation {
  conversationId: UUID;
  activityLabel?: string;
}

/// Image attachment sent alongside a user prompt. `dataBase64` is the raw
/// file bytes in standard base64 (no `data:` prefix). Each backend encodes
/// this differently on the wire — claude takes base64 inline, codex wants
/// a file path so we write temp files, gemini is text-only today.
export interface Attachment {
  id: string;
  mimeType: string;
  dataBase64: string;
  label?: string;
  size?: number;
}

export type StreamEventKind =
  | { type: 'localUser'; text: string; attachments?: Attachment[] }
  | { type: 'systemInit'; info: SystemInitInfo }
  | { type: 'assistant'; info: AssistantEventInfo }
  | { type: 'toolResult'; results: ToolResultBlock[] }
  | { type: 'result'; info: ResultInfo }
  | { type: 'rateLimit'; info: RateLimitInfo }
  | { type: 'permissionRequest'; info: PermissionRequestInfo }
  | { type: 'codexApproval'; info: CodexApprovalInfo }
  | { type: 'userInputRequest'; info: UserInputRequestInfo }
  | { type: 'patchApply'; info: PatchApplyInfo }
  | { type: 'reviewResult'; info: ReviewInfo }
  | { type: 'taskProgress'; info: TaskProgressInfo }
  | { type: 'systemNotice'; text: string }
  | { type: 'metaReminder'; text: string }
  /// A background Task/Agent finishing. The harness injects these into the
  /// transcript as plain `user` messages with no distinguishing flag, so
  /// without this they render as something the user typed.
  | { type: 'taskNotification'; summary: string; body: string }
  | { type: 'easterEgg'; text: string; from: string }
  /// A worker asked from this thread with `@worker:`. The card reads the ask
  /// itself from `Conversation.workerAsks` by id, so it updates in place as
  /// the reply lands and survives a restart.
  | { type: 'workerAsk'; askId: string }
  | { type: 'stderr'; line: string }
  | { type: 'parseError'; message: string }
  | { type: 'streamDelta' }
  | { type: 'other'; label: string };

export interface StreamEvent {
  id: string;
  timestamp: number;
  /// Timestamp of the first partial snapshot for this stable event id. The
  /// renderer replaces partial assistant snapshots in place, so `timestamp`
  /// advances while this anchor stays fixed for latency diagnostics.
  firstSeenAt?: number;
  /// Timestamp when this assistant id first contained visible prose.
  firstVisibleAt?: number;
  raw: string;
  kind: StreamEventKind;
  /// Bumps on in-place mutation of the partial-assistant slot so the renderer
  /// can tell a row changed even when its id didn't.
  revision: number;
  /// Set when this event came from a Task/Agent subagent rather than the
  /// main turn — value is the parent Task tool_use id from Claude's
  /// transport. The renderer routes these into a side store keyed by
  /// this id so the right-drawer SubagentDrawer can show the nested
  /// stream while the main transcript stays clean.
  parentToolUseId?: string;
  /// Set when the event came from the rebound reviewer rather than the
  /// primary backend. Lets consumers that only care about primary output
  /// (reviewer-digest bookkeeping, fork preamble, last-assistant-text
  /// extractors, the latest-tool-reveal in ChatView) filter these out,
  /// and drives the renderer's per-block "Codex · collab · round 2"
  /// header. `verdict: true` is set on exactly one assistant event per
  /// round (the final text-bearing message) — server-side, at
  /// turn/completed only. The renderer renders a small check next to
  /// that bubble's CLI label and demotes the round's other assistant
  /// text bubbles to intermediate styling. While the round is still in
  /// flight no event carries `verdict`, so nothing is dimmed and no
  /// check appears prematurely.
  reviewer?: {
    backend: Backend;
    round: number;
    mode: 'review' | 'collab';
    verdict?: boolean;
  };
}

export interface Conversation {
  id: UUID;
  name: string;
  /// Who set `name`. `'auto'` names are re-titled from the conversation as
  /// it goes (see src/shared/conversationTitle.ts); `'user'` names are never
  /// touched. Absent on chats from before auto-naming, which are left as
  /// they are — there's no telling whether their name was typed.
  nameSource?: 'auto' | 'user';
  /// The turn count when the name was last auto-titled (or the model said
  /// to keep it), so re-titling stays rare.
  autoNamedAtTurn?: number;
  /// When the last auto-title changed the name, and what it was before —
  /// the sidebar's hint: a brief fade on the row and "was …" in its tooltip.
  autoNamedAt?: number;
  previousName?: string;
  sessionId?: string;
  createdAt: number;
  lastActiveAt?: number;
  /// Last time the *user* sent a turn here. `lastActiveAt` also moves when
  /// an agent finishes on its own, so it can't order a list by "what I was
  /// last working on" — this can.
  lastPromptAt?: number;
  totalCostUSD: number;
  turnCount: number;
  currentModel: string;
  permissionMode: PermissionMode;
  /// When set, the user has queued a permission-mode change that should
  /// apply the next time they send a turn instead of interrupting the
  /// current or idle session immediately.
  pendingPermissionMode?: PermissionMode;
  worktreePath?: string;
  branchName?: string;
  baseBranch?: string;
  /// The branch the chat's checkout was on after its last turn, when that is
  /// not the one it started on — a branch switched to mid-chat. Stamped on
  /// turn completion only, so opening an old chat never re-files it.
  workBranch?: string;
  /// The conversation is BORROWING a worktree someone else owns — today
  /// only a flow run's (`FlowRun.worktreePath`), attached via "New chat
  /// here" on the run pane so a fresh context can keep working in the
  /// same tree. It still looks and behaves like an agent conversation
  /// (`isAgentConversation` keys off `worktreePath`), but deleting it
  /// must NOT `git worktree remove` — the run still owns that tree and
  /// its Review & merge path depends on it. See `removeAgent`.
  adoptedWorktree?: boolean;
  /// The workspace counterpart of `adoptedWorktree`: a chat borrowing a
  /// workspace flow run's per-repo worktrees. Its cwd is the run's
  /// coordinator root (`coordinatorRootPath`), and these are what git status
  /// and the changes bar read — the repos' main trees would report someone
  /// else's work. `name` is each tree's link name under that root. Never
  /// `workspaceAgentMemberIds`: there are no member rows, and the run, not
  /// this chat, owns the trees.
  adoptedWorkspaceWorktrees?: Array<{ name: string; worktreePath: string }>;
  orphaned?: boolean;
  hidden?: boolean;
  reviewBackend?: string | null;
  reviewMode?: 'review' | 'collab' | null;
  /// User-facing rebound configuration. The renderer picks a preset
  /// (e.g. 'half-finished', 'security'); selecting a preset writes the
  /// concrete reviewBackend / reviewMode / reviewModel / reviewPersona
  /// fields below. Editing anything in the Advanced section flips the
  /// preset to 'custom'. Stored separately from the resolved fields so
  /// the closed-state pill can show "rebound · half-finished" instead
  /// of "rebound · claude · review", and so the panel can show the
  /// active preset selection on reopen.
  reviewPreset?: ReviewPreset | null;
  /// Reviewer model override. Passed as `--model X` (claude) or `-m X`
  /// (codex/gemini). Null leaves the reviewer CLI on its default model.
  /// Ignored for ollama (use reviewOllamaModel instead).
  reviewModel?: string | null;
  /// Reviewer persona key. Resolved into a prompt preamble at run time
  /// from the table in `src/main/reboundPresets.ts` — storing the key
  /// (not the body) lets us tune persona wording without migrating
  /// saved conversations.
  reviewPersona?: PersonaKey | null;
  /// Captured reviewer session ids per backend. Persisted across app
  /// restarts so the next review can resume into the same warm thread
  /// instead of cold-starting (warm thread = cache reuse on the
  /// persona + transcript prefix, plus the reviewer's own prior
  /// verdicts stay in context). Today only `claude` is populated
  /// (via `--resume <id>`); the keyed shape leaves room for `codex`
  /// and others to join without renaming. Updated by the
  /// `reviewerSessionConfigured` IPC event after each successful
  /// review captures or refreshes its session id.
  reviewerSessionIds?: Partial<Record<Backend, string>>;
  collabMaxTurns?: number | null;
  /// SHA-256 hashes of synthetic collab pingPrompts overcli has fed to
  /// the primary CLI. The primary's transcript persists those as
  /// `role: 'user'` messages, which on restart history-replay would
  /// otherwise render as misattributed user-style bubbles. We use these
  /// hashes at replay time to skip them. The list grows by one per
  /// collab round and is small (64 chars/entry) — bounded by round
  /// count, not by prompt size.
  syntheticPrompts?: string[];
  /// Ollama-specific reviewer model override. When the reviewer is
  /// `ollama`, this takes precedence over the app-wide Ollama default.
  reviewOllamaModel?: string | null;
  /// Codex-only: when the Codex reviewer fires, launch it with a
  /// workspace-write sandbox and auto-approve so it can actually edit
  /// files instead of bouncing off its default read-only sandbox.
  /// Ignored for non-Codex reviewers.
  reviewYolo?: boolean | null;
  primaryBackend?: Backend;
  claudeModel?: string;
  codexModel?: string;
  geminiModel?: string;
  ollamaModel?: string;
  copilotModel?: string;
  codexRolloutPath?: string;
  /// Every rollout file codex has created for this conversation. codex proto
  /// has no --resume, each spawn writes a fresh file — we merge on load.
  codexRolloutPaths?: string[];
  effortLevel?: EffortLevel;
  /// Controls visible answer length and, in efficient mode, asks the model
  /// to consolidate independent tool work. It does not lower reasoning
  /// effort or change the selected model.
  responseStyle?: ResponseStyle;
  /// Named speed preset shown in the conversation header. The underlying
  /// responseStyle/turbo/model fields remain explicit so runners do not need
  /// to interpret a UI concept.
  responseMode?: ResponseMode;
  /// Values displaced by Warp so selecting Full/Swift/Turbo can restore the
  /// user's prior model and effort. Models are kept per backend because a
  /// conversation can switch providers while Warp remains selected.
  responseModeRestore?: {
    models: Partial<Record<Exclude<Backend, 'ollama'>, string>>;
    effortLevel?: EffortLevel;
  };
  /// Trade depth for latency on this conversation: `--effort low`,
  /// `--strict-mcp-config`, and a directive to consolidate tool calls.
  /// Absent means off — there is deliberately no global default, because
  /// turbo is a per-task judgement, not a mode to leave running.
  /// Claude CLI also uses this to suppress global MCP startup. The SDK
  /// transport honors the low-effort half but has no CLI argv to tighten.
  turbo?: boolean;
  /// Per-conversation Claude in Chrome override. Undefined inherits the
  /// global `claudeChrome` setting; true/false pin it for this conversation
  /// regardless. Unlike `turbo` there IS a global default, because the
  /// browser connection is a standing capability rather than a per-task
  /// judgement — but the override exists so one conversation can drive the
  /// browser without handing the same power to every scheduled shift, and
  /// so conversations that never touch the web don't carry ~22 extra tool
  /// definitions in context. Spawn-time, so changing it respawns the
  /// process (`paramsChanged` on cli, a fresh client on sdk) — which is
  /// what we want, since the extension attaches at startup.
  chrome?: boolean;
  /// This conversation's transcript level, picked in the header. Undefined
  /// follows `AppSettings.defaultTranscriptLevel`.
  transcriptLevel?: TranscriptLevel;
  colosseumId?: UUID;
  workspaceAgentMemberIds?: UUID[];
  workspaceAgentCoordinatorId?: UUID;
  /// Set on a workspace-agent member after the user runs "Check out
  /// locally" on it: the worktree was removed and the project repo was
  /// switched onto `branchName`. The coordinator keeps the member in
  /// `workspaceAgentMemberIds` so the review sheet can render a
  /// "demoted to local" card instead of a perpetual spinner — the other
  /// members remain reviewable as usual.
  checkedOutLocally?: boolean;
  /// Set on a workspace-agent coordinator after all its members were
  /// checked out locally AND the user opted to keep conversing. The
  /// coordinator's symlink root has been rebound to point at each
  /// project's main repo (not the removed worktrees), so resuming the
  /// session via --resume continues the chat against the branches that
  /// are now checked out locally. Separate from `checkedOutLocally`
  /// (members use that flag; the coordinator becomes
  /// `continuedLocally` instead).
  continuedLocally?: boolean;
  /// Set on workspace-agent coordinators: a synthetic directory whose
  /// symlinks point at each member's worktree. Used as the coordinator's
  /// cwd so the agent's file-system tools land in the worktrees, not the
  /// projects' main trees. Absent on single-project conversations and on
  /// plain workspace conversations.
  coordinatorRootPath?: string;
  /// Read-only agents check out someone else's branch into a
  /// detached-HEAD worktree so the user can read + converse about the
  /// changes without touching their main project tree. The flag drives
  /// header actions (Promote to agent, Dismiss) and selecting a canned
  /// first-turn prompt via `reviewAgentKind`.
  reviewAgent?: boolean;
  /// Branch being reviewed — only set when `reviewAgent` is true. Kept
  /// separate from `branchName` because the worktree is detached and
  /// doesn't own its own branch.
  reviewTargetBranch?: string;
  /// Which read-only flow this agent was spawned for. 'review' = PR-style
  /// code review; 'docs' = produce user-facing documentation for the
  /// feature in the target branch. Defaults to 'review' when absent for
  /// back-compat with conversations saved before `docs` existed.
  reviewAgentKind?: 'review' | 'docs';
  /// Directories the user has granted this conversation access to beyond
  /// its cwd. Passed to Claude as `--add-dir` on every spawn so mid-turn
  /// cross-project approvals persist across process restarts.
  allowedDirs?: string[];
  /// One-shot context blob prepended to the next `send` — set when this
  /// conversation was created as a fork of another. Consumed + cleared on
  /// the first turn so the new CLI sees the prior exchange once without
  /// flooding every subsequent turn.
  forkPreamble?: string;
  /// Same one-shot prepend mechanism as forkPreamble, but triggered when
  /// the surrounding workspace's project list changes after this conv has
  /// already started. Lets the live CLI subprocess pick up new/removed
  /// member projects without needing a session restart — the rewritten
  /// CLAUDE.md / AGENTS.md / GEMINI.md only matters at session start.
  pendingContextUpdate?: string;
  /// Workers asked from this thread with `@worker:`, oldest first. See
  /// src/shared/workerMentions.ts.
  workerAsks?: WorkerAsk[];
  /// On a worktree: whether workers asked from here work in it (`here`, the
  /// default) or on a branch of their own off it.
  workerPlace?: 'here' | 'branch';
}

export interface Project {
  id: UUID;
  name: string;
  path: string;
  conversations: Conversation[];
  lastOpenedAt?: number;
  /// Scaffolded by "New everyday project" rather than pointed at with the
  /// folder picker. The welcome pane keys its non-engineer copy off this
  /// rather than off "is a git repo" — everyday projects ARE git repos (that
  /// is what makes undo work), so the repo test says "code project" for
  /// exactly the folders that are not one.
  everyday?: boolean;
}

export interface Workspace {
  id: UUID;
  name: string;
  projectIds: UUID[];
  rootPath: string;
  conversations: Conversation[];
  createdAt: number;
  instructions?: string;
}

export type ColosseumStatus = 'running' | 'comparing' | 'merged' | 'cancelled';

export interface Colosseum {
  id: UUID;
  name: string;
  prompt: string;
  baseBranch: string;
  projectId: UUID;
  contenderIds: UUID[];
  createdAt: number;
  status: ColosseumStatus;
  winnerId?: UUID;
}

/// Snapshot of the agent worktree's git state relative to its base branch
/// and to the project checkout the worktree was spawned from. Drives the
/// diff/merge/push sheet's status pills and enables/disables action
/// buttons. Computed synchronously on demand — cheap enough since we
/// already shell out to git for the diff.
export type RemoteKind = 'github' | 'other' | 'none';

/// A checkout against its upstream branch, as of the last fetch.
export interface RepoSyncStatus {
  isRepo: boolean;
  /// Top folder of the checkout; a project can be a folder inside a repo.
  root: string;
  /// Empty on a detached HEAD.
  branch: string;
  /// Null when none is set, or the remote branch is gone.
  upstream: string | null;
  ahead: number;
  behind: number;
  /// The branch the remote calls its own: main, master, whatever it is.
  defaultBranch?: string;
  /// Tracked files with uncommitted changes. Untracked ones don't count.
  changed: number;
  /// Edits stashed here to get them out of a sync's way, not put back yet.
  setAside?: { stash: string; branch: string };
  fetchError?: string;
}

/// One uncommitted change that is keeping a checkout from moving.
export interface RepoEdit {
  /// From the top of the repo.
  path: string;
  /// Not in HEAD, so there is no earlier version to go back to.
  added: boolean;
  /// Null for a binary file.
  additions: number | null;
  deletions: number | null;
  /// The commits waiting upstream change this file too.
  incoming: boolean;
}

export type RepoSwitchResult = { ok: true; from: string; moved: number } | { ok: false; error: string };

export type RepoFastForwardResult = { ok: true; moved: number } | { ok: false; error: string };

/// Why an init did not happen. The renderer picks its wording from this
/// rather than from the error string: "couldn't start a history" has several
/// causes with completely different remedies (install something / pick a
/// different folder / nothing you can do), and guessing one of them in the UI
/// is how someone with no git installed got told their folder was nested
/// inside another project.
export type InitRepoFailure = 'no-folder' | 'no-git' | 'needs-xcode-tools' | 'already-tracked' | 'too-large' | 'failed';

export interface WorktreeStatus {
  filesChanged: number;
  insertions: number;
  deletions: number;
  commitsAhead: number;
  hasUncommittedChanges: boolean;
  /// Worktree branch is already merged into its base branch (nothing to
  /// re-merge). Computed from `merge-base --is-ancestor`.
  isMergedIntoBase: boolean;
  /// Landed as a squash: the base has the same change in a commit of its own.
  squashMerged?: boolean;
  /// Whatever branch the main project checkout is currently on. `null`
  /// means detached HEAD or a git error.
  currentProjectBranch: string | null;
  remoteKind: RemoteKind;
  /// Count of dirty files in the *main* project checkout — flags the
  /// "agent wrote to the wrong tree" case so the UI can offer a rescue.
  mainTreeDirtyFiles: number;
}

/// What a swept worktree is, from least to most deletable. See
/// `classifyWorktree` for the precedence rules.
///   foreign     — outside `~/.overcli/worktrees`; another tool's or the
///                 user's own. Reported for honest accounting, never offered.
///   live        — in use RIGHT NOW: a turn is streaming, or the flow run
///                 that owns it hasn't reached a terminal state. Never
///                 offered; the work would be pulled out from under it.
///   has-work    — idle, but holds uncommitted or unmerged changes.
///                 Offered, never pre-selected.
///   reclaimable — idle, clean, nothing unmerged. Safe.
///
/// Note what `live` deliberately no longer means: merely being CLAIMED by a
/// conversation or run. A worker that ran 42 shifts leaves 42 claimed trees,
/// every one of them finished — treating those as untouchable is what forced
/// the old split between a disk pane (orphans only) and a conversation
/// modal, and left no surface that could clear a finished shift outright.
export type WorktreeSweepBucket = 'foreign' | 'live' | 'has-work' | 'reclaimable';

/// What app state says about a worktree: who made it, what it was for, and
/// whether that thing is still going. The renderer supplies the claims its
/// conversations make; main adds the flow runtime's (a run knows the worker
/// or schedule behind it, which nothing in the renderer's conversation list
/// records). A tree nothing claims is an orphan and carries no claim at all.
export interface WorktreeClaim {
  worktreePath: string;
  kind: 'conversation' | 'run';
  /// The conversation that owns the tree.
  convId?: UUID;
  runId?: UUID;
  /// What to call this unit in a cleanup list — the conversation name, or
  /// the run's title.
  title: string;
  /// Producer attribution, when there is one. A worker's shift carries both
  /// worker and flow; a schedule carries `scheduleName`; a chat you opened
  /// yourself carries none of them.
  workerId?: UUID;
  workerName?: string;
  flowId?: string;
  flowName?: string;
  scheduleName?: string;
  /// Working right now — a streaming turn, or a run in a non-terminal state.
  /// The one condition that makes a tree untouchable.
  busy?: boolean;
  /// The conversation is archived, or the run reached a terminal state.
  finished?: boolean;
  /// When this unit last did anything. Ages a row that has no commits to be
  /// dated by.
  activeAt?: number;
  /// A run paused on someone: live, but not doing anything.
  waiting?: boolean;
  /// A workspace run paused so long it may give up clean trees, keeping the
  /// run. Only ever trees: its question is still waiting.
  parked?: boolean;
  /// Held by a pin in Working on. Set by the renderer, never by the scan.
  pinned?: boolean;
  /// Conversations that BORROWED this tree (`adoptedWorktree`) rather than
  /// owning it. Removing the tree has to take these rows with it, or they're
  /// left pointing at a directory that no longer exists.
  adoptedConvIds?: UUID[];
}

/// A daemon the OS runs for you. Mirrors `MachineService` in
/// `main/services/machineServices.ts`; shared code cannot import from main.
export interface MachineServiceView {
  id: string;
  name: string;
  manager: 'brew' | 'systemd' | 'systemd-user' | 'windows';
  status: 'running' | 'stopped' | 'error' | 'unknown';
  port?: number;
  cache?: 'redis' | 'memcached';
  /// Start and stop need rights overcli cannot get without a prompt.
  needsAdmin?: boolean;
  user?: string;
  pid?: number;
}

/// Mirrors `MachineServiceList`: what was listed, and why a manager that is
/// installed couldn't be asked.
export interface MachineServiceListView {
  services: MachineServiceView[];
  problems: string[];
}

export interface WorktreeSweepEntry {
  worktreePath: string;
  projectPath: string;
  projectName: string;
  /// null for a detached HEAD (review worktrees).
  branchName: string | null;
  baseBranch: string;
  bucket: WorktreeSweepBucket;
  /// Which bit of app state still claims this tree, if any.
  referenced: 'conversation' | 'run' | null;
  /// The claim itself, when there is one — who made the tree and whether
  /// that work is still going. Absent on an orphan, which is exactly what
  /// makes it an orphan.
  claim?: WorktreeClaim;
  /// Timestamp of the last commit in the worktree. An orphan has no
  /// conversation left to date it by, so this is what the pane's age filter
  /// runs on. Absent when the branch has no commits or the tree is gone.
  lastCommitAt?: number;
  dirtyFiles: number;
  commitsAhead: number;
  isMergedIntoBase: boolean;
  /// Apparent disk usage from `du -sk`. 0 when unreadable or prunable.
  sizeKb: number;
  locked: boolean;
  /// git says the registration is stale (directory gone). Cleared by
  /// `git worktree prune`, not by `git worktree remove`.
  prunable: boolean;
}

/// A Claude transcript folder whose worktree is gone. Deleting a conversation
/// never removed these — Claude wrote them, keyed by the directory the session
/// ran in, and once that worktree is deleted nothing in the app can reach the
/// folder again. See `main/transcriptSweep.ts`.
export interface OrphanTranscriptEntry {
  /// Absolute path of the folder under `~/.claude/projects`.
  dirPath: string;
  sizeKb: number;
  fileCount: number;
  /// Newest file mtime in the folder, when there is one.
  modifiedAt?: number;
}

export interface WorktreeSweepResult {
  entries: WorktreeSweepEntry[];
  scannedAt: number;
  /// Whether this scan measured disk usage. False when it was skipped —
  /// either asked for, or because the candidate set was too big to be worth
  /// the walk. The UI has to say so rather than showing every size as "—"
  /// and letting it read as "empty".
  measuredSizes: boolean;
}

/// How long a conversation can sit untouched before Settings → Conversations
/// offers it up. Two weeks covers a normal context switch (a sprint, a
/// holiday) without letting finished work pile up for months. Archived
/// conversations age at half this — see `isStaleConversation`.
export const DEFAULT_STALE_DAYS = 14;

export const STALE_DAY_CHOICES = [7, 14, 30, 90] as const;

/// Choices for the Storage pane's "older than" view filter. Purely a display
/// filter, so it needs no rescan and can be swept through freely. 0 means no
/// filter.
export const AGE_FILTER_CHOICES = [0, 7, 30, 60, 90, 180] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/// When a conversation was last touched. `lastActiveAt` is only written when
/// a turn streams or the conversation is opened, so a never-run conversation
/// falls back to when it was created.
export function conversationActiveAt(conv: { lastActiveAt?: number; createdAt?: number }): number {
  return conv.lastActiveAt ?? conv.createdAt ?? 0;
}

/// Whether a conversation has gone quiet long enough to offer up. An archived
/// one is held to half the threshold: archiving is the user explicitly saying
/// "done with this for now", a far stronger signal than mere silence.
export function isStaleConversation(args: {
  lastActiveAt?: number;
  createdAt?: number;
  archived: boolean;
  staleDays: number;
  now: number;
}): boolean {
  const days = args.archived ? args.staleDays / 2 : args.staleDays;
  return args.now - conversationActiveAt(args) > days * DAY_MS;
}

export interface BackendHealth {
  kind: 'ready' | 'unauthenticated' | 'missing' | 'unknown' | 'error';
  message?: string;
}

/// CLI extensions (skills, subagents, slash commands, plugins, MCP
/// servers) discovered by scanning each CLI's on-disk config. Unlike
/// `SystemInitInfo.slashCommands` this is populated at app-start — no
/// first-turn required — and models availability per-CLI so the UI can
/// show which backends expose each item.
export type CapabilityKind = 'skill' | 'agent' | 'command' | 'plugin' | 'mcp';
export type CapabilitySource = 'user' | 'project' | 'plugin' | 'builtin';

export interface CapabilityEntry {
  kind: CapabilityKind;
  /// Stable key across scans, e.g. "skill:atlassian:triage-issue",
  /// "mcp:github". Used for React keys and dedup across CLI sources.
  id: string;
  name: string;
  description?: string;
  source: CapabilitySource;
  /// Plugin bundle this came from, when source === 'plugin'.
  pluginId?: string;
  /// File backing this capability (SKILL.md, agent .md, command .md).
  /// For MCP this is the config file where the server is defined.
  path?: string;
  /// Which CLIs currently expose this capability. MCP servers may appear
  /// in multiple CLIs; skills/agents/commands today are typically one.
  clis: Backend[];
}

export interface CapabilitiesReport {
  generatedAt: number;
  entries: CapabilityEntry[];
  /// Non-fatal scan errors, per source, so the UI can surface them
  /// without failing the whole scan.
  warnings: string[];
  /// Account-level connectors ("claude.ai Gmail") Claude has reported
  /// recently. Not entries: they live on the Claude account, not in a config
  /// file, so nothing the sheet does to a server (copy it to another CLI)
  /// applies — but a worker can still be scoped to one.
  accountConnectors?: string[];
}

/// Curated skill that can be installed into a CLI's skills/ directory.
/// `targets` lists the backends this skill can be installed into;
/// Gemini is intentionally excluded today because gemini-cli has no
/// `skills/` convention to write into.
export type SkillTarget = Extract<Backend, 'claude' | 'codex'>;

export interface MarketplaceSkill {
  /// Stable id used as the install directory name (e.g. "git-helper").
  id: string;
  name: string;
  description: string;
  targets: SkillTarget[];
  /// Per-target installed status, set by the main process at list time.
  installed: Partial<Record<SkillTarget, boolean>>;
}

/// CLIs that can host MCP servers. Unlike `SkillTarget`, Gemini is
/// included — all three CLIs have an MCP server config format that
/// `mcpConfig.ts` knows how to read and write.
export type McpCli = Extract<Backend, 'claude' | 'codex' | 'gemini'>;

/// One value a catalog MCP server needs. Collected in overcli at install
/// time and written into the server's `env` block in each target CLI's
/// config (where the CLIs already read MCP env from) — unless the entry's
/// template references the key as `${KEY}` in its `args`, in which case it
/// is substituted there instead. Some servers read the two from different
/// places and only honour the command line.
export interface McpSecretField {
  /// Env var name, e.g. "BRAVE_API_KEY"; or the `${KEY}` an entry's args
  /// interpolate, e.g. "AWS_REGION".
  key: string;
  label: string;
  /// Short hint, e.g. where to generate the token.
  help?: string;
  /// URL to the provider's token page.
  link?: string;
  /// When true, the field is non-blocking (Apply works if left empty) and
  /// rendered as plain text rather than a masked secret — e.g. a profile
  /// name that isn't actually a credential.
  optional?: boolean;
  /// Prefilled at install and used when an optional field is left blank.
  /// Only ever a sane public default (a region, an endpoint) — never a
  /// credential.
  defaultValue?: string;
}

/// A curated MCP server the user can one-click install into any of their
/// CLIs. Two auth shapes: `stdio` servers that take API keys via `env`
/// (collected by overcli), and `remote` servers configured by URL whose
/// OAuth login the CLI completes on first connect.
export interface McpCatalogItem {
  /// Stable id, also used as the MCP server name written to config.
  id: string;
  name: string;
  description: string;
  /// UI grouping bucket, e.g. "Dev tools".
  category: string;
  transport: 'stdio' | 'remote';
  targets: McpCli[];
  /// Env-var credentials to collect at install. Empty when none needed.
  secrets: McpSecretField[];
  /// Shown for remote/OAuth servers — explains login finishes in the CLI.
  authNote?: string;
  docsUrl?: string;
  /// Per-target installed status, set by the main process at list time.
  installed: Partial<Record<McpCli, boolean>>;
  /// Per-target "installed, but the config predates the current template"
  /// — the vendor retired or re-shaped the server. Implies `installed`.
  /// Reinstalling overwrites the entry in place.
  legacy: Partial<Record<McpCli, boolean>>;
  /// Why the installed config is stale, shown next to Reinstall.
  legacyNote?: string;
}

/// One thing `aws sso login` can be pointed at. Named profiles come first:
/// logging in with `--profile X` mints the token for whatever SSO session X
/// references, so a session that some profile already names never needs a
/// row of its own. Orphan sessions — configured but referenced by no profile
/// — get `kind: 'sso-session'` and are logged in with `--sso-session`.
export interface AwsSsoTarget {
  /// Passed verbatim to `--profile` / `--sso-session`. Always matches
  /// `AWS_NAME_RE`; anything else is dropped before it reaches this type.
  name: string;
  kind: 'profile' | 'sso-session';
  /// For `kind: 'profile'`, the `sso_session` it points at (absent on a
  /// legacy profile that inlines `sso_start_url` instead).
  ssoSession?: string;
  startUrl?: string;
  ssoRegion?: string;
  region?: string;
  /// The permission set's name, such as `AWSReadOnlyAccess`.
  role?: string;
  /// There is a token that hasn't expired. False can also mean one the CLI
  /// could still renew by itself.
  signedIn?: boolean;
}

/// An MCP server that reaches AWS through the signing proxy.
export interface AwsMcpServer {
  name: string;
  clis: McpCli[];
  /// Null when none is set (the default credentials), or when `mixed`.
  profile: string | null;
  /// Its CLIs don't agree on the profile.
  mixed?: boolean;
}

/// What the AWS card's Manage panel needs to draw itself. Deliberately
/// carries no credential material: `staticProfiles` holds *section names*
/// read from `~/.aws/credentials` and nothing else, so the panel can say
/// "these use static keys, no SSO login needed" without any secret value
/// crossing the IPC boundary.
export interface AwsAuthOverview {
  /// null when no `aws` binary was found — the panel says so rather than
  /// offering buttons that would fail.
  cliPath: string | null;
  configPath: string;
  ssoTargets: AwsSsoTarget[];
  staticProfiles: string[];
  servers: AwsMcpServer[];
}

/// `unknown` when the check itself failed, such as offline.
export type AwsServerState = 'in' | 'out' | 'unknown';

/// One AWS MCP server on an SSO profile, and whether it can reach AWS.
export interface AwsServerStatus {
  server: string;
  profile: string;
  /// Servers with the same one share a sign-in.
  session: string;
  state: AwsServerState;
}

/// `command` is the exact shell line we tried to run, kept separate from the
/// prose so the UI can offer it as a copyable block — same convention as
/// `TerminalLaunchResult` in main/terminal.ts.
export type AwsSsoLoginResult =
  | { ok: true; output: string }
  | { ok: false; error: string; output?: string; command?: string };

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number;
  modifiedAt?: string;
}

export interface OllamaDetectionReport {
  installed: boolean;
  running: boolean;
  version?: string;
  binaryPath?: string;
  models: OllamaModelInfo[];
  installHint?: { brewAvailable: boolean; downloadUrl: string };
}

export type OllamaTier = 'tiny' | 'small' | 'medium' | 'large';

export interface OllamaRecommendedModel {
  tag: string;
  displayName: string;
  sizeGB: number;
  license: string;
  /// Maker of the model (e.g. "Alibaba Cloud", "Meta", "Mistral AI"). The
  /// UI groups/filters by this and we surface it on the pull card so it's
  /// clear whose weights you're downloading.
  company: string;
  /// ISO-3166 alpha-2 of the maker's primary jurisdiction. "EU" is used
  /// for pan-European consortia. Useful for users with data-sovereignty
  /// or regulatory constraints.
  country: string;
  /// Approximate public release of this model family/size in `YYYY-MM`.
  /// Helps users spot stale models at a glance — AI moves fast enough
  /// that a 2-year-old coder model is usually not the right default.
  releasedAt?: string;
  note?: string;
  /// True if the model's training supports Ollama's tool-calling protocol.
  /// Used to promote agentic-capable models in the picker and to show a
  /// "Tools" badge in the UI. Models without this still work as chat-only.
  supportsTools?: boolean;
}

export interface OllamaHardwareReport {
  platform: string;
  arch: string;
  totalRamGB: number;
  cpuModel: string;
  gpu?: string;
  appleSilicon: boolean;
  recommendedTier: OllamaTier;
  recommendedModels: OllamaRecommendedModel[];
}

export type OllamaPullEvent =
  | { type: 'status'; tag: string; message: string }
  | {
      type: 'progress';
      tag: string;
      percent: number;
      completed: number;
      total: number;
      message?: string;
    }
  | { type: 'done'; tag: string; success: boolean; message?: string };

export type OllamaServerStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface OllamaServerLogLine {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  timestamp: number;
}

export type OllamaSecuritySeverity = 'critical' | 'high' | 'medium' | 'info';

export interface OllamaSecurityFinding {
  id: string;
  severity: OllamaSecuritySeverity;
  title: string;
  detail: string;
  /// Present only when overcli can fix this itself via 'ollama:applyFix'.
  fixId?: 'update-ollama' | 'restart-loopback';
  /// Shown as copyable text when there is no automatic fix.
  manualCommand?: string;
  url?: string;
}

export interface OllamaSecurityReport {
  installedVersion?: string;
  latestVersion?: string;
  /// Source of installedVersion: the running server, or the binary on disk.
  versionSource: 'server' | 'binary' | 'unknown';
  updateAvailable: boolean;
  checkedAt: number;
  findings: OllamaSecurityFinding[];
}

export type ThemePreference = 'light' | 'dark' | 'system';

/// A source of installable flows. Exactly one of `indexUrl` / `dir` is set:
/// a registry is either remote (an index.json served over http(s)) or local
/// (a folder of YAML files on disk).
export interface FlowRegistry {
  id: string;          // slug
  name: string;
  indexUrl?: string;   // http(s) URL to index.json
  /// Absolute path to a directory of `*.yaml` flow files. Read directly —
  /// no index.json, no sha256 to hand-maintain. overcli only reads the
  /// folder; keeping it current (e.g. `git pull` on a repo you own) is the
  /// user's job, which is what makes a private registry cost nothing to run.
  dir?: string;
}

export function isLocalRegistry(r: FlowRegistry): r is FlowRegistry & { dir: string } {
  return typeof r.dir === 'string' && r.dir.length > 0;
}

export interface FlowRegistryEntry {
  registryId: string;
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  author?: { name: string; url?: string };
  version: string;
  sha256: string;
  /// Where the YAML lives — `yamlUrl` for remote registries (absolute,
  /// resolved from the index entry's `yaml_url`), `yamlPath` for local ones.
  yamlUrl?: string;
  yamlPath?: string;
  /// Local registries only: the file's mtime. Surfaced in the browse UI
  /// because overcli can't tell you whether the folder is behind its remote —
  /// it never talks to git — so the honest signal is "last touched when".
  updatedAt?: number;
}

export interface InstalledRegistryFlow {
  registryId: string;
  id: string;
  version: string;
  filename: string;    // basename under <userData>/flows/
}

export type SidebarLayout = 'stream' | 'projects';

/// One org server this app signs in to. Its token is in the keychain, never here.
export interface OrgServerEntry {
  /// `primary` for the first (it keeps the original keychain key), else made
  /// from the address.
  id: string;
  /// Normalized address (https, or http to this machine).
  url: string;
  /// The org's name, as the server last said.
  name?: string;
  /// Who this app is signed in as there.
  who?: string;
  /// "Let my chats reach <org>, as me".
  inChats?: boolean;
  /// What those chats may do: only read, or read and ask before each change
  /// (a dialog in the app). Absent: 'ask'.
  chatAccess?: 'read' | 'ask';
  /// "Take work from my org workers": tasks workers hand to this person's
  /// desktop (ask_desktop) show here, each waiting for an Allow.
  takesWork?: boolean;
}

/// An org server as Settings and the Org tab show it.
export interface OrgServerStatus extends OrgServerEntry {
  isDefault: boolean;
  tokenConfigured: boolean;
  /// Its token comes from $OVERCLI_ORG_TOKEN (the default server only).
  fromEnv: boolean;
  me?: { org: string; name: string; canHire: boolean; admin?: boolean };
  error?: string;
  /// The MCP server name chats see it as: `overgo`, or `overgo-<org>` with several.
  chatTool: string;
}

/// One flow's exception to the flow write jail (`AppSettings.flowSandboxOverrides`).
export interface FlowSandboxOverride {
  /// The flow file's `contentHash` when the user granted this. The grant
  /// only holds while the file is byte-for-byte what they granted it for.
  contentHash?: string;
  /// Run this flow's steps outside the jail altogether.
  off?: boolean;
  /// Folders outside the run its steps may also write while jailed, e.g.
  /// `~/.gradle` for a build that needs its shared cache and lock files.
  /// `~/` is expanded at run time.
  writableDirs?: string[];
}

export interface AppSettings {
  backendPaths: Partial<Record<Backend, string>>;
  backendDefaultModels: Partial<Record<Backend, string>>;
  /// Which model each speed tier means when a flow is generated or a
  /// template is resolved, per backend. Distinct from
  /// `backendDefaultModels` (one model for new conversations): a flow
  /// spends several models at once, and what it needs pinned is the
  /// *tier* mapping — which model is "the thinking one", which is "the
  /// fast one". An unset tier means auto: the newest catalog model at
  /// that tier, so the default keeps up with the catalog on its own.
  flowModelDefaults?: FlowModelDefaults;
  /// Backends hidden/disabled in the UI. Disabled backends are not used as
  /// defaults and are skipped by health probes.
  disabledBackends: Partial<Record<Backend, boolean>>;
  /// Preferred default backend for new conversations and agents. If unset
  /// or disabled, falls back to the first enabled backend.
  preferredBackend?: Backend;
  /// Starting mode for new conversations. `auto` applies to Claude only;
  /// other backends start in `default` (see startingPermissionMode).
  defaultPermissionMode: PermissionMode;
  /// Which one-time moves of `defaultPermissionMode` this store has had.
  /// 1: the old built-in `plan` became `auto`. See migratePermissionDefault.
  permissionDefaultsVersion?: number;
  /// Set when the one-time move from Plan to Auto changed the default.
  permissionDefaultMovedFromPlan?: boolean;
  /// Fallback reasoning effort for backends with no explicit entry in
  /// `backendDefaultEfforts`.
  defaultEffort: EffortLevel;
  /// Per-backend reasoning effort, overriding `defaultEffort`. Exists
  /// because "Auto" is not neutral: it defers to each CLI's own default,
  /// and those differ sharply — a Claude model can land on `high` while
  /// codex lands on its own middle tier. Tuning one backend's latency
  /// used to mean moving the other's at the same time.
  /// See `effortForBackend`.
  backendDefaultEfforts?: Partial<Record<Backend, EffortLevel>>;
  agentBranchPrefix: string;
  showCost: boolean;
  /// Run every flow-owned backend CLI inside an OS-enforced write jail
  /// (macOS Seatbelt): it may write its run's worktree, the repo's git dir
  /// (hooks and config excepted), temp dirs and its own state dirs, and
  /// nothing else. On by default; no effect off macOS. Interactive chat is
  /// never jailed. See src/main/sandbox/seatbeltProfile.ts.
  sandboxFlowWrites: boolean;
  /// The user's exceptions to that jail, per flow, keyed by the flow's file
  /// path. Kept here rather than in the flow file so a repo, a worker or the
  /// jailed step itself cannot loosen its own jail. See
  /// shared/flows/sandboxOverrides.ts.
  flowSandboxOverrides?: Record<string, FlowSandboxOverride>;
  /// Whether the Services tab is available at all. Off by default: most
  /// projects have nothing to run, and a tab that is always empty is clutter
  /// for everyone it does not apply to. Turning it on is the one decision
  /// needed before anything else in that pane means something.
  servicesEnabled?: boolean;
  /// Org workers (alpha): Slack, signing in to an org's server, publishing
  /// workers to it, and the guide to running one. Off until asked for —
  /// it is early, and a person running workers on their own needs none of it.
  orgAlpha?: boolean;
  /// Stop every running service when overcli quits. On by default, because a
  /// service left behind is a port held by a process the user has no way to
  /// find. Turn it off to keep a database or a backend up between sessions.
  servicesStopOnQuit?: boolean;
  /// Send logins, installs and "open a terminal here" to a system terminal
  /// window (Terminal.app, PowerShell) instead of the built-in drawer. Off by
  /// default: the drawer works on every platform and needs no permission to
  /// control another app.
  useSystemTerminal?: boolean;
  /// The pre-levels eye toggle. When `defaultTranscriptLevel` is unset, true
  /// maps to Detailed and false to Summary — see
  /// `defaultTranscriptLevel()` in shared/transcriptLevel.ts.
  defaultShowToolActivity: boolean;
  /// How much of an agent's work a conversation shows unless it picks its
  /// own level in the header. Unset on settings saved before levels.
  defaultTranscriptLevel?: TranscriptLevel;
  autoDowngrade: boolean;
  /// Where to POST a copy of every notification, so scheduled runs and
  /// unattended workers can reach you when you are not at the desktop.
  /// Empty or unset means off — the OS notification is then the only
  /// channel, which is the behaviour that predates this field.
  ///
  /// Deliberately a plain setting rather than a `HostSecrets` entry: an
  /// incoming-webhook URL is a capability URL for one channel, not an
  /// account credential, and putting it in the keychain would make it
  /// unreadable to the headless host, which has no keychain at all.
  /// See `src/main/webhookNotify.ts`.
  notificationWebhookUrl?: string;
  /// Header name the notification webhook's auth token is sent under.
  /// Defaults to `Authorization` when empty or unset. Configurable because
  /// receivers disagree: ntfy and PagerDuty want `Authorization`, plenty of
  /// bespoke endpoints want `X-API-Key` or a vendor-specific name.
  ///
  /// The header NAME is a plain setting; the TOKEN is not, and never appears
  /// in this type. It lives in `host().secrets` under `WEBHOOK_TOKEN_KEY`, or
  /// in `$OVERCLI_NOTIFY_WEBHOOK_TOKEN` headless. `AppSettings` is written to
  /// `overcli.json` in the clear — a credential does not belong here.
  notificationWebhookAuthHeader?: string;
  /// Which notifications reach the webhook. 'all' (the default) forwards
  /// everything; 'failures' forwards only the ones that report something
  /// went wrong. The point of the narrow setting is that a channel carrying
  /// every finished shift gets muted, and a muted channel is the same as no
  /// webhook — see `src/main/webhookNotify.ts`.
  notificationWebhookFilter?: 'all' | 'failures';
  /// Connect to Slack so workers' questions and approval requests reach their
  /// managers as DMs, and the replies come back. The bot and app tokens live
  /// in `host().secrets` (or `$OVERCLI_SLACK_BOT_TOKEN` /
  /// `$OVERCLI_SLACK_APP_TOKEN` headless), never here. See
  /// `src/main/slack/slackBridge.ts`.
  slackEnabled?: boolean;
  /// Your own Slack member ID. On the desktop the Slack front door (a DM or
  /// an @mention asking for work) takes requests from this person only — it
  /// is your laptop and your model account. Unset: it takes none.
  slackOwnerId?: string;
  /// Your org's overcli control plane (`overcli serve --control`), for
  /// publishing workers you build here to the org. The token lives in
  /// `host().secrets`, never here.
  orgServerUrl?: string;
  /// Before several org servers: the one server's chat switch. Read once to
  /// make `orgServers`; the switch is per server now.
  orgInChats?: boolean;
  /// The org servers this app is signed in to (or was), each with its own
  /// token in the keychain (org/orgServers.ts). Main owns the list: a
  /// settings save from the renderer keeps main's copy. Unset: made from
  /// `orgServerUrl` the first time it's read.
  orgServers?: OrgServerEntry[];
  /// Which one publishing, the overdb and overapi inboxes and `orgServerUrl`
  /// use when nothing names another. Unset or gone: the first.
  orgDefaultServerId?: string;
  /// Hard USD ceiling for a SINGLE flow run. When a run's accumulated spend
  /// (`FlowRun.costUSD`) crosses this, the runtime aborts it mid-execution
  /// and fires a notification naming the flow, the cost and the ceiling.
  /// Unset, zero, negative or NaN all mean off — which is the behaviour that
  /// predates this field, and the default.
  ///
  /// Distinct from the treasury (`src/shared/flows/treasury.ts`): that is a
  /// MONTHLY pool, drawn per worker, consulted before a new turn is allowed
  /// to start. It never looks at a turn already in flight, so it cannot stop
  /// one run looping overnight under `overcli serve`. This can.
  ///
  /// It is a stop-loss, not a hard cap. overcli drives backend CLIs as
  /// subprocesses and only learns cost from their `result` events, so the
  /// ceiling is checked AFTER a turn reports — a single very expensive turn
  /// can overshoot it before anything can intervene.
  ///
  /// Deliberately absent from `DEFAULT_SETTINGS`: `undefined` already means
  /// off, and every optional setting here follows that shape.
  maxRunCostUSD?: number;
  /// Theme preference. 'system' follows the OS's dark-mode setting via
  /// the `prefers-color-scheme` media query.
  theme: ThemePreference;
  /// Interface size — the window's zoom factor (1 = 100%). Applied by main
  /// with `setZoomFactor`, so it scales the px-sized UI too. Clamped on read;
  /// see shared/uiScale.ts.
  uiScale: number;
  /// Persisted pane widths. Clamped on read to the component's min/max
  /// so a stored-too-large value from a wider monitor doesn't pin the
  /// app's content region to zero.
  sidebarWidth: number;
  editorPaneWidth: number;
  /// The flow library's sort, remembered across visits. Unset: most used.
  flowLibrarySort?: string;
  /// The share (0–1) of the chat room the conversation beside the selected
  /// one takes. A share, not px, so opening the file editor narrows both
  /// chats in proportion and closing it gives back the same split. Unset is
  /// an even split.
  splitPaneRatio?: number;
  /// Width of the file-tree column inside the standalone explorer view.
  explorerTreeWidth: number;
  /// Width of the service list beside its detail pane.
  servicesListWidth?: number;
  /// How the primary sidebar is organised.
  ///
  /// 'stream' is one flat, newest-first list of everything you have worked
  /// on, with the owning project printed once per run of consecutive rows.
  /// 'projects' is the project/workspace tree. They are two answers to two
  /// different questions — "what was I doing" and "where does this live" —
  /// rather than a feature and its absence, which is why this is a choice
  /// and not a boolean.
  sidebarLayout?: SidebarLayout;
  /// Set once Places has been made the layout for an install that was on
  /// Recent from before Places became the default — so that move happens
  /// once, and choosing Recent again afterwards sticks.
  placesDefaultApplied?: boolean;
  /// Sidebar shortcut strip for running/recent conversations.
  showActiveSidebarSection?: boolean;
  /// Places pinned to the top of the Places sidebar — project and workspace
  /// ids, in the order they show.
  pinnedPlaces?: string[];
  /// Chats and flow runs held at the top of Working on, in the order they
  /// show. Same keys as the tab strip: a conversation id, or `run:<id>`.
  pinnedWork?: string[];
  /// Set once the user has opened Flows → Schedules. Until then the segment
  /// carries a discovery glow. Persisted rather than per-session so the hint
  /// doesn't come back every launch — a highlight that never retires is one
  /// the eye learns to skip.
  seenSchedules?: boolean;
  /// Auto-tidy: which finished worktrees retire on their own, and when a
  /// producer holding too many should say so. See `shared/cleanupRules.ts`.
  cleanup?: CleanupRules;
  /// Which Labs surfaces are shown. Absent means all on — see shared/labs.ts.
  /// Deliberately not in DEFAULT_SETTINGS, so a file from before Labs keeps
  /// everything its owner already had.
  labs?: import('./labs').Labs;
  /// Set once the one-time "there's more in Labs" line on the start page has
  /// been acted on or dismissed, so it never comes back.
  seenLabsHint?: boolean;
  /// "Not now" on that card hides it until this time (ms), once. A second
  /// "Not now" retires it for good — see LabsHint.
  labsHintSnoozedUntil?: number;
  /// Projects (by path) whose "this can run things" card was dismissed.
  servicesHintDismissed?: string[];
  /// When true, the sidebar footer shows a "Debug" button that opens the
  /// DebugSheet. Off by default to keep the footer lean; developers can
  /// flip it on in Settings → Advanced.
  showDebug?: boolean;
  /// Transport used to drive Claude. 'cli' (default) spawns `claude -p`
  /// with stream-json over stdio — the long-standing path. 'sdk' is the
  /// in-process @anthropic-ai/claude-agent-sdk path; it survives future
  /// restrictions on `-p` and exposes typed events / direct permission
  /// callbacks. Opt-in while the SDK transport is being built out.
  claudeTransport?: 'cli' | 'sdk';
  /// When true, the Claude CLI is launched with `--debug mcp`, which prints
  /// MCP server startup/registration diagnostics to stderr. overcli forwards
  /// stderr as `stderr` stream events, so the output shows up in the Debug
  /// viewer — use it to diagnose MCP issues (e.g. the permission broker not
  /// registering in a crowded MCP config). Off by default; it's noisy.
  claudeMcpDebug?: boolean;
  /// Sets CLAUDE_CODE_ARTIFACT on every Claude spawn, which unlocks the
  /// Artifact tool and the `/design` canvas skill in the headless sessions
  /// overcli drives. Off by default: it turns on a tool that publishes to
  /// claude.ai, and it leans on an undocumented env var (see
  /// shared/claudeArtifacts.ts) that can move in any CLI release.
  claudeArtifacts?: boolean;
  /// Launches Claude with `--chrome`, connecting the session to the Claude
  /// in Chrome extension so it can drive a real browser tab. Off by default
  /// and deliberately opt-in: it hands every conversation — including the
  /// unattended ones a scheduled shift or a worker errand runs — control of
  /// the user's signed-in browser, which is a far wider blast radius than
  /// the repo tree a normal turn touches. Browser actions do route through
  /// the usual permission checks (the broker on the cli transport,
  /// `canUseTool` on the sdk one), so prompts still land in overcli's
  /// approval UI; this only decides whether the tools exist at all.
  claudeChrome?: boolean;
  /// Flow keys (`${source}:${id}`) the user has starred. Starred flows
  /// sort first in the welcome pane's "Or run a flow" row.
  starredFlows?: string[];
  /// Flow model upgrades the user declined in the library's "Upgrade
  /// models" review, keyed by `modelUpgradeSkipKey` (flow + from + to).
  /// Keyed on the target too, so a newer release is offered afresh.
  skippedModelUpgrades?: string[];
  /// Where a flow launched from the start page or the Flows library runs
  /// by default: 'cwd' works directly in the project/workspace tree,
  /// 'worktree' mints a fresh worktree off the base branch. The launcher's
  /// toggle still overrides it per run — this only picks its initial side.
  defaultFlowRunIn?: 'cwd' | 'worktree';
  flowRegistries?: FlowRegistry[];
  installedRegistryFlows?: InstalledRegistryFlow[];
  /// Which auto-update feed the app follows. 'stable' tracks tagged
  /// releases (the `latest` channel); 'nightly' tracks the rolling nightly
  /// prerelease. The in-app updater is the single source of truth — whatever
  /// build you installed, this setting decides what it upgrades to.
  updateChannel?: 'stable' | 'nightly';
  /// How long a conversation's backend process may sit idle — turn finished,
  /// nothing pending — before overcli tears it down. `claude -p --input-format
  /// stream-json` (and codex app-server) stay resident with every configured
  /// MCP server loaded for as long as stdin is open, so a session the user
  /// walked away from an hour ago still costs its full footprint. The next
  /// send respawns and `--resume`s the stored sessionId, so reaping is
  /// invisible apart from a slightly slower first turn. 0 disables it.
  idleSessionTimeoutMinutes?: number;
  /// Name conversations from what they turn out to be about (a fast model
  /// turn after replies, ticket keys up front). Default on; a name you type
  /// is never changed either way.
  autoNameConversations?: boolean;
  /// Newest version whose release notes the user has been shown. Drives the
  /// "What's new" panel — see src/main/whatsNew.ts. Absent means the baseline
  /// hasn't been seeded yet (a fresh install, or an install that predates the
  /// feature); main stamps it on first launch so nothing is shown for a
  /// version the user was already running.
  lastSeenVersion?: string;
}

/// The user's current "where am I" view, persisted alongside the selected
/// conversation so a full renderer re-init — e.g. macOS discarding the render
/// process during a long sleep, then Electron reloading the page — restores
/// the exact flow run / orchestrator batch / project screen instead of
/// dropping back to the default conversation view. `detailMode` is the
/// renderer's DetailMode union, kept loose here to avoid coupling shared types
/// to renderer code.
export interface PersistedView {
  detailMode?: string;
  focusedProjectId?: UUID | null;
  focusedWorkspaceId?: UUID | null;
  activeRunId?: string | null;
  activeOrchestrationId?: string | null;
  /// Sticky orchestrator batch-launch defaults. These live only in the
  /// renderer store, whose fresh default is `runIn: 'worktree'`; without
  /// persisting them a renderer reload silently reverted a user's "main tree"
  /// choice back to worktrees for the next batch. `runIn` is the flows RunIn
  /// union, kept loose here to avoid coupling shared types across modules.
  orchestrator?: {
    runIn?: 'cwd' | 'worktree' | 'shared';
    maxConcurrent?: number;
    openPrOnFinish?: boolean;
    /// How the Batches page lays out its asks.
    layout?: 'list' | 'board';
  };
}

/// Open file-editor tabs, keyed by scope — `conv:<id>`, `flow:<runId>` or
/// `explorer:<rootPath>` (see the renderer's fileScope.ts). Only the paths
/// and which one was in front are persisted: view mode and any jumped-to
/// line range are per-session, and unsaved buffers deliberately never
/// reach disk.
export type PersistedFileTabs = Record<string, PersistedScopeTabs>;
/// One scope's worth of `PersistedFileTabs` — also what an explorer carries
/// into and back out of its own window.
export type PersistedScopeTabs = { paths: string[]; activePath?: string | null };

/// The conversations open as tabs above the chat, in strip order, and the
/// one shown beside the selected conversation when the view is split. See
/// the renderer's conversationTabs.ts.
export type PersistedConversationTabs = { ids: UUID[]; splitId?: UUID };

/// One change a popped-out conversation window made, sent through main to
/// the main window, which applies and saves it. Field by field so a change
/// only the main window made (a retitle) isn't undone — see the renderer's
/// conversationSync.ts.
export type ConversationChange =
  | { kind: 'patch'; id: UUID; patch: Partial<Conversation> }
  /// A conversation the window created (a fork, say), with where it lives.
  | { kind: 'add'; owner: { kind: 'project' | 'workspace'; id: UUID }; conversation: Conversation };

/// What the "What's new" panel renders, assembled in src/main/whatsNew.ts
/// from the CHANGELOG.md that ships in the app bundle.
export interface WhatsNewReport {
  /// The running build's version, i.e. `app.getVersion()`.
  currentVersion: string;
  /// Releases the user hasn't seen, newest first, capped — see `olderCount`.
  releases: ChangelogRelease[];
  /// Unseen releases dropped by the cap. Surfaced in the UI rather than
  /// silently truncated, so a long-absent user knows there's more.
  olderCount: number;
  /// Whether to surface this unprompted — auto-open on launch plus the dot
  /// on the title bar's About button. False for a freshly seeded install
  /// (nothing is "new" on your first launch) and on the nightly channel,
  /// where a panel every launch would just train the dismissal reflex.
  unseen: boolean;
}

/// Renderer → main requests. Responses come back via invoke's return value.
export interface IPCInvokeMap {
  'store:load': () => {
    projects: Project[];
    workspaces: Workspace[];
    colosseums: Colosseum[];
    settings: AppSettings;
    selectedConversationId?: UUID;
    lastInit?: SystemInitInfo;
    view?: PersistedView;
    fileTabs?: PersistedFileTabs;
    conversationTabs?: PersistedConversationTabs;
  };
  'store:saveProjects': (projects: Project[]) => void;
  'store:saveWorkspaces': (workspaces: Workspace[]) => void;
  /// Patch a single conversation's metadata without shipping (and
  /// re-sanitizing) the entire projects/workspaces tree. Resolves false if
  /// the conversation isn't on disk yet, so the caller can fall back to a
  /// full save.
  'store:patchConversation': (args: { id: UUID; patch: Partial<Conversation> }) => boolean;
  /// A short title for a conversation from an excerpt of it, or `keep` when
  /// the current name still fits. See src/main/conversationTitle.ts.
  'conversation:suggestTitle': (args: {
    current: string | null;
    excerpt: string;
  }) => { ok: true; title: string } | { ok: true; keep: true } | { ok: false; error: string };
  'store:saveColosseums': (colosseums: Colosseum[]) => void;
  'store:saveSettings': (settings: AppSettings) => void;
  'store:saveSelection': (id: UUID | null) => void;
  'store:saveView': (view: PersistedView) => void;
  'store:saveFileTabs': (tabs: PersistedFileTabs) => void;
  'store:saveConversationTabs': (tabs: PersistedConversationTabs) => void;
  /// Send a canned notification to a webhook URL and report whether it
  /// landed. Takes the values as arguments rather than reading the saved
  /// setting so Settings can test what is currently TYPED, before Save —
  /// otherwise the button could only ever test the previous value. Omit a
  /// field to fall back to the configured one.
  ///
  /// `token` is three-valued and all three are meaningful:
  ///   - `undefined` — use whatever is saved (or the env var).
  ///   - `null` or `''` — test with NO auth. This has to stay expressible so
  ///     a user can isolate whether the token is what is breaking the call;
  ///     collapsing it into "use the saved one" would make an unauthenticated
  ///     test impossible while a token is stored.
  ///   - a string — test this exact token, which may never have been saved.
  'notify:testWebhook': (input?: { url?: string; token?: string | null; header?: string }) => {
    ok: boolean;
    error?: string;
  };
  /// Whether an auth token is configured, and whether it came from the
  /// environment (in which case the UI cannot clear it — only the operator
  /// who set the variable can). Deliberately never returns the token itself:
  /// secrets do not travel back to the renderer, which is why the Settings
  /// field shows a placeholder instead of a prefilled value.
  'notify:webhookTokenStatus': () => { configured: boolean; fromEnv: boolean };
  /// Store the webhook auth token, or clear it with `null`/empty. Returns
  /// `ok: false` when the host cannot persist secrets — headless, where the
  /// environment is the store — so the UI can say where to put it instead of
  /// reporting a save that did not happen.
  'notify:setWebhookToken': (token: string | null) => { ok: boolean };
  /// The Slack bridge: whether it is on, connected, and which tokens exist.
  /// Like the webhook token, the tokens themselves never come back.
  'slack:status': () => SlackStatus;
  /// Store a Slack token, or clear it with null. `ok: false` with an error
  /// for a token of the wrong shape, or a host that cannot persist secrets.
  'slack:setToken': (args: { kind: 'bot' | 'app'; token: string | null }) => { ok: boolean; error?: string };
  /// Reconnect with the stored tokens — after changing one, say. The on/off
  /// switch is `AppSettings.slackEnabled`, applied when settings are saved.
  'slack:reconnect': () => { ok: boolean; error?: string };
  /// Check the bot token against Slack without starting anything.
  'slack:test': () => { ok: boolean; team?: string; error?: string };
  /// Your org server: whether a token is stored, and who it says you are.
  'org:status': (args?: { url?: string; serverId?: string }) => { tokenConfigured: boolean; fromEnv: boolean; who?: { org: string; name: string; canHire: boolean; admin?: boolean }; error?: string };
  /// The Org tab's call to one org server's console API, through main (which
  /// adds the token). Only paths on org/orgTabRoutes.ts's list go.
  'org:call': (args: { serverId: string; method: 'GET' | 'POST'; path: string; body?: unknown }) => { ok: true; data: any } | { ok: false; error: string; status?: number; signIn?: true };
  /// Every org server, each with who you are there (asked of each server now).
  'org:servers': () => OrgServerStatus[];
  /// Sign out of one server (its entry stays, to sign in again), or remove it.
  'org:removeServer': (args: { serverId: string }) => { ok: boolean };
  'org:setDefaultServer': (args: { serverId: string }) => { ok: boolean };
  /// That server's "Let my chats reach …, as me".
  'org:setInChats': (args: { serverId: string; on: boolean }) => { ok: boolean };
  'org:setChatAccess': (args: { serverId: string; access: 'read' | 'ask' }) => { ok: boolean };
  'org:setTakesWork': (args: { serverId: string; on: boolean }) => { ok: boolean };
  'org:answerChange': (args: { id: string; allow: boolean }) => { ok: boolean };
  /// A worker's picture from a picture service the server uses, as a data:
  /// URL the window may show (its CSP takes no remote images). Null: not one
  /// of those services, or it couldn't be fetched.
  'org:picture': (url: string) => string | null;
  /// Add a server with a pasted token instead of signing in.
  'org:addWithToken': (args: { url: string; token: string }) => { ok: true; serverId: string } | { ok: false; error: string };
  'org:setToken': (token: string | null) => { ok: boolean; error?: string };
  /// Sign this app in to an org: an invite link signs in at once; a server
  /// address starts pairing — the browser opens on the org's page to confirm
  /// the code, and an `orgSignIn` event says how it ended.
  'org:signIn': (args: { url: string }) =>
    | { ok: true; signedIn: true; org: string; name: string }
    | { ok: true; signedIn: false; userCode: string; verifyUrl: string }
    | { ok: false; error: string };
  'org:cancelSignIn': () => { ok: true };
  'org:signOut': (args?: { serverId?: string }) => { ok: boolean };
  /// Publish one of your workers to the org server, under the org's rules.
  /// `signIn` on a failure that signing in fixes, so the card links to it.
  'org:publishWorker': (args: { id: UUID; visibility?: 'private' | 'team' | 'org'; serverId?: string }) => { ok: true; message: string } | { ok: false; error: string; signIn?: true };
  /// A team, its members published first (or reused), onto the org.
  'org:publishTeam': (args: { id: UUID; serverId?: string }) => { ok: true; message: string } | { ok: false; error: string; signIn?: true };
  /// A local process onto the org. Its teams have to be published first:
  /// the server finds each by the id it had here.
  'org:publishProcess': (args: { id: string; serverId?: string }) => { ok: true; message: string } | { ok: false; error: string; signIn?: true };
  /// Move everything on this desktop (workers, teams, processes) to an org
  /// server. `dryRun` first: what would land, nothing changed. No secret
  /// goes: tools arrive waiting for their keys.
  'org:moveOrg': (args: { dryRun: boolean; start?: boolean; serverId?: string }) => { ok: true; server: string; report: OrgImportReport } | { ok: false; error: string; signIn?: true };
  /// What "Publish my setup" would send: tools (key names only), workspaces
  /// and projects. Nothing secret crosses to the renderer.
  'org:setupPreview': () =>
    | {
        ok: true;
        server: string;
        /// The server is this machine: it already reads your own config.
        sameMachine: boolean;
        admin: boolean;
        tools: Array<{ name: string; kind: 'command' | 'http'; target: string; keys: string[] }>;
        workspaces: Array<{ id: UUID; name: string; projectIds: UUID[] }>;
        projects: Array<{ id: UUID; name: string; url?: string }>;
      }
    | { ok: false; error: string; signIn?: true };
  /// Publish the picked parts. Key values are read in main, for the tools in
  /// `sendKeysFor` only.
  'org:publishSetup': (args: { tools: string[]; sendKeysFor: string[]; workspaceIds: UUID[]; projectIds: UUID[] }) => { ok: true; message: string } | { ok: false; error: string; signIn?: true };
  /// The last outbound webhook attempt, so Settings can say the webhook is
  /// configured but not arriving. Null when nothing has been sent since the
  /// app started. In-memory and desktop-only: a headless run's failures go to
  /// its own diagnostics log, not here.
  'notify:webhookDelivery': () => {
    at: number;
    ok: boolean;
    error?: string;
    consecutiveFailures: number;
  } | null;
  /// Quit and install a downloaded update now (triggered from UpdateToast).
  'update:quitAndInstall': () => void;
  /// Release notes the user hasn't seen yet, parsed from the bundled
  /// CHANGELOG.md. Cheap enough to call on every launch — the file is read
  /// and parsed once per process.
  'app:whatsNew': () => WhatsNewReport;
  /// Stamp `lastSeenVersion` at the running version, clearing the unseen
  /// flag. Called when the What's New sheet is opened.
  'app:markWhatsNewSeen': () => void;
  /// The running build's version. Nightly builds stamp package.json at CI
  /// time, so this is the only honest source — a constant in the renderer
  /// goes stale the moment it isn't hand-edited alongside a release.
  'app:version': () => string;
  'app:updateStatus': () => UpdateStatus;
  'runner:send': (args: {
    conversationId: UUID;
    prompt: string;
    backend: Backend;
    cwd: string;
    model: string;
    permissionMode: PermissionMode;
    sessionId?: string;
    effortLevel?: EffortLevel;
    turbo?: boolean;
    /// Per-conversation Claude in Chrome override. Undefined defers to the
    /// global `claudeChrome` setting.
    chrome?: boolean;
    /// Ask the model to say what it's about to do and what it did — set
    /// for any output level above quiet. Claude only; spawn-time.
    narrate?: boolean;
    codexRolloutPaths?: string[];
    attachments?: Attachment[];
    /// Reviewer ("rebound") config for this turn. When `reviewBackend` is
    /// set, the runner fires the reviewer after the primary turn
    /// completes and streams reviewResult events back.
    reviewBackend?: string | null;
    reviewMode?: 'review' | 'collab' | null;
    reviewModel?: string | null;
    reviewPersona?: PersonaKey | null;
    /// Persisted reviewer session ids per backend. When present for the
    /// active reviewer backend, the runner primes ReviewerManager's
    /// in-memory map so the next reviewer invocation resumes the warm
    /// thread (survives app restart). Today only `claude` is wired.
    reviewerSessionIds?: Partial<Record<Backend, string>>;
    collabMaxTurns?: number | null;
    reviewOllamaModel?: string | null;
    reviewYolo?: boolean | null;
    /// Absolute paths Claude should be allowed to read beyond its cwd.
    /// Renderer fills this from the conversation's project/workspace and
    /// the persisted `conversation.allowedDirs`.
    allowedDirs?: string[];
    /// Optimistic id the renderer assigned to the user's bubble so it can
    /// show instantly. Main uses the same id on its emitted localUser event
    /// so `mergeIncomingEvents` updates in place instead of double-rendering.
    localUserId?: string;
    /// Cleaner version of `prompt` to show in the UI bubble. The model
    /// still receives `prompt` verbatim (full scaffolding / role
    /// instructions / output contract). Used by flow runtime to hide
    /// the noisy meta-instructions from the user-facing transcript.
    /// Falls back to `prompt` when omitted.
    displayText?: string;
    /// Transport to use for Claude turns. Defaults to 'cli' when omitted.
    /// 'sdk' routes through @anthropic-ai/claude-agent-sdk instead of
    /// spawning `claude -p`. Ignored for non-claude backends.
    claudeTransport?: 'cli' | 'sdk';
  }) => { ok: true } | { ok: false; error: string };
  /// Spawn a conversation's backend process before the user sends, so CLI
  /// startup and session resume happen off the critical path. Best-effort:
  /// the runner ignores it when a runtime already exists.
  'runner:prewarm': (args: {
    conversationId: UUID;
    backend: Backend;
    cwd: string;
    model: string;
    permissionMode: PermissionMode;
    sessionId?: string;
    effortLevel?: EffortLevel;
    turbo?: boolean;
    /// Must match what the eventual send will ask for: `--chrome` is argv,
    /// so a mismatch makes `paramsChanged` discard the warm process.
    chrome?: boolean;
    /// Same reason: the narration directive is in the system prompt.
    narrate?: boolean;
    allowedDirs?: string[];
    claudeTransport?: 'cli' | 'sdk';
  }) => void;
  'runner:stop': (args: { conversationId: UUID }) => void;
  'runner:newConversation': (args: { conversationId: UUID }) => void;
  /// Tear down every runtime holding a conversation — subprocess, ollama
  /// session, gemini ACP client, warm reviewer — because the conversation
  /// itself is going away (delete) or being parked (archive). Distinct from
  /// `runner:stop`, which the UI only reaches for a *running* turn: a
  /// finished-but-resident session is invisible to the running indicator and
  /// would otherwise leak until quit. `onlyIfIdle` declines to cut a turn
  /// short — archive passes it, delete does not.
  'runner:release': (args: { conversationId: UUID; onlyIfIdle?: boolean }) => void;
  'runner:respondPermission': (args: {
    conversationId: UUID;
    requestId: string;
    approved: boolean;
    /// When present, persist the directory on the conversation's
    /// allowedDirs and respawn Claude with it on the next turn so the
    /// directory gate admits it.
    addDir?: string;
    /// 'always' with approved=true remembers `rule` for this project:
    /// matching requests resolve without surfacing a prompt.
    scope?: 'once' | 'always';
    /// Paired with scope='always': the rule to remember — the card's
    /// `alwaysAllowRule` (`Bash(npm test:*)`), or the tool name for
    /// requests that don't carry one.
    rule?: string;
  }) => void;
  /// Answer the running turn's remaining approval prompts as allowed:
  /// `everything` after a mid-turn switch to Bypass, `safe` (risky calls
  /// still ask) from the card. Claude only; cleared when the next turn starts.
  'runner:allowRestOfTurn': (args: { conversationId: UUID; allow: 'everything' | 'safe' | 'off' }) => void;
  'runner:respondCodexApproval': (args: {
    conversationId: UUID;
    callId: string;
    kind: 'exec' | 'patch';
    approved: boolean;
  }) => void;
  'runner:respondUserInput': (args: {
    conversationId: UUID;
    requestId: string;
    answers: Record<string, UserInputAnswer>;
  }) => void;
  'runner:loadHistory': (args: {
    conversationId: UUID;
    backend: Backend;
    projectPath: string;
    sessionId?: string;
    codexRolloutPaths?: string[];
    conversationCreatedAt?: number;
    conversationLastActiveAt?: number;
    /// SHA-256 hashes of synthetic collab pingPrompts the primary's
    /// transcript persists. Replay skips any user-role message whose
    /// content hashes to one of these so reviewer feedback doesn't
    /// resurface as a user-style bubble after restart.
    syntheticPrompts?: string[];
  }) => StreamEvent[];
  /// One Claude subagent's transcript, read from its own file beside the
  /// session. Background agents may never stream their steps to the parent,
  /// so the drawer reads them from disk instead.
  'runner:loadSubagentTranscript': (args: {
    projectPath: string;
    sessionId: string;
    toolUseId: string;
  }) => StreamEvent[];
  /// Conversations main currently believes have a turn in flight. The
  /// renderer polls this to reconcile its own per-conversation `isRunning`
  /// flags: the indicator is edge-triggered, so a single dropped `running`
  /// event would otherwise leave a spinner (and any flow run that reads it
  /// via `runIsLive`) stuck busy until the window reloads.
  'runner:runningSnapshot': () => RunningConversation[];
  'runner:probeHealth': (backend: Backend) => BackendHealth;
  'runner:listInstalledReviewers': () => Record<string, boolean>;
  /// Drop main's backend-health probe cache, so the next `runner:probeHealth`
  /// re-executes the CLIs instead of answering from the last 15s.
  'health:invalidate': () => void;
  'capabilities:scan': () => CapabilitiesReport;
  'skills:listMarketplace': () => MarketplaceSkill[];
  'skills:installMarketplace': (args: {
    skillId: string;
    targets: SkillTarget[];
  }) => { ok: true } | { ok: false; error: string };
  'skills:uninstallMarketplace': (args: {
    skillId: string;
    targets: SkillTarget[];
  }) => { ok: true } | { ok: false; error: string };
  /// Removes any installed skill — marketplace or hand-rolled. Validates
  /// the path lives directly under ~/.claude/skills or ~/.codex/skills
  /// before deleting the skill's directory.
  'skills:uninstallByPath': (args: { path: string }) => { ok: true } | { ok: false; error: string };
  /// Copies an MCP server config from one CLI to another, translating
  /// between JSON (`mcpServers`) and TOML (`[mcp_servers.<name>]`) as
  /// needed. The source CLI must already have the server configured;
  /// the target CLI gets it added (or replaced if already present).
  'capabilities:copyMcp': (args: {
    name: string;
    fromCli: Backend;
    toCli: Backend;
  }) => { ok: true } | { ok: false; error: string };
  /// Creates an MCP server entry in every target CLI in one shot.
  /// Partial success is reported via `written` + `errors`.
  'capabilities:addMcp': (args: {
    name: string;
    config: Record<string, unknown>;
    targets: Backend[];
  }) => { ok: true; written: Backend[]; errors: string[] } | { ok: false; error: string };
  /// Curated MCP catalog: list entries with per-CLI installed status.
  'mcp:listCatalog': () => McpCatalogItem[];
  /// Install a catalog entry into the given CLIs, merging any collected
  /// secrets into the server's `env` block. Partial success via `written`
  /// + `errors`, same shape as `capabilities:addMcp`.
  'mcp:installCatalog': (args: {
    id: string;
    targets: Backend[];
    secrets?: Record<string, string>;
  }) => { ok: true; written: Backend[]; errors: string[] } | { ok: false; error: string };
  /// Remove a catalog entry from the given CLIs.
  'mcp:uninstallCatalog': (args: {
    id: string;
    targets: Backend[];
  }) => { ok: true; removed: Backend[]; errors: string[] } | { ok: false; error: string };
  /// Trigger a remote MCP server's OAuth login. Only Codex supports this
  /// (spawns `codex mcp login <name>`); Claude/Gemini return a message
  /// pointing at their in-session login.
  'mcp:login': (args: {
    cli: Backend;
    name: string;
  }) => { ok: true; output: string } | { ok: false; error: string; output?: string };
  /// SSO profiles/sessions from `~/.aws/config`, for the AWS catalog
  /// entry's Manage panel. Reads config files only — never spawns `aws`
  /// beyond a best-effort `--version`, and never returns a credential.
  'aws:listSsoTargets': () => AwsAuthOverview;
  /// Whether each AWS MCP server is signed in. Runs the CLI when a saved
  /// token has expired, since it may be able to renew it.
  'aws:status': () => AwsServerStatus[];
  /// Run `aws sso login` for one profile or SSO session. `mode: 'app'`
  /// (the default) spawns it here and opens the verification URL in the
  /// browser; `mode: 'terminal'` hands the same command to Terminal.app
  /// for the cases the in-app path can't cover (a CLI too old for
  /// `--no-browser`, a device-code flow, anything prompting on stdin).
  'aws:ssoLogin': (args: {
    target: string;
    kind: 'profile' | 'sso-session';
    mode?: 'app' | 'terminal';
  }) => AwsSsoLoginResult;
  /// Run `aws sso logout`. No target: the CLI signs out every profile.
  'aws:ssoLogout': () => AwsSsoLoginResult;
  /// Run an AWS MCP server as this profile from now on, signing in first if
  /// it needs it.
  'aws:useProfile': (args: { server: string; profile: string }) => AwsSsoLoginResult;
  'fs:pickDirectory': () => string[] | null;
  /// File → Open File…. The files picked, each now readable and savable for
  /// this session wherever it is (main's openedFiles.ts).
  'fs:pickFiles': () => string[] | null;
  /// The folder for chats that belong to no project, made on first use.
  'fs:ensureScratchFolder': () => { ok: true; path: string } | { ok: false; error: string };
  /// What a just-picked folder most likely is — see main/childRepos.ts.
  'fs:inspectFolder': (args: { path: string }) =>
    | { kind: 'repo' }
    | { kind: 'repos'; repoPaths: string[] }
    | { kind: 'documents' }
    | { kind: 'other' };
  'fs:fileInfo': (args: { path: string; rootPath?: string }) => FileInfoResult;
  /// HEIC/TIFF/BMP → JPEG so the bubble can show it and the model can read it.
  'attachments:convertImage': (args: { dataBase64: string; label?: string }) =>
    | { ok: true; dataBase64: string; mimeType: 'image/jpeg'; label: string }
    | { ok: false; error: string };
  'fs:readFile': (args: {
    path: string;
    rootPath?: string;
  }) => { ok: true; content: string; resolvedPath: string } | { ok: false; error: string };
  'fs:readLargeTextPreview': (args: { path: string; rootPath?: string }) =>
    | {
        ok: true;
        content: string;
        resolvedPath: string;
        truncated: boolean;
        totalBytes: number;
        previewBytes: number;
      }
    | { ok: false; error: string };
  'fs:readArtifactPreview': (args: { path: string; rootPath?: string }) => ArtifactPreviewResult;
  /// `path` may be a hint relative to `rootPath` (workspace/flow tabs keep
  /// their `<member>/…` prefix); it goes through the same resolver as reads.
  'fs:writeFile': (args: {
    path: string;
    content: string;
    rootPath?: string;
  }) => { ok: true } | { ok: false; error: string };
  'fs:listFiles': (root: string) => string[];
  /// `truncated`: the walk hit its cap, so the tree shows part of the folder;
  /// `unlistedDirs` are the folders it found but didn't open, listed on expand.
  'fs:listFileEntries': (root: string) => { entries: FileTreeEntry[]; truncated: boolean; unlistedDirs: string[] };
  /// Files under `root` whose relative path contains `query`, searched on
  /// disk past the listing's cap. `truncated`: more matched than were returned.
  /// `caller` names who is asking (the tree's filter, the file finder): a
  /// refined query cancels only that caller's earlier search.
  'fs:findFileEntries': (root: string, query: string, caller?: string) => { entries: FileTreeEntry[]; truncated: boolean };
  /// Start watching `root` so the file tree can relist itself when an agent
  /// (or anything else) writes into the project. Refcounted in main — every
  /// `fs:watchTree` needs a matching `fs:unwatchTree`. `key` is the resolved
  /// root carried by the `fileTreeChanged` events; `ok: false` means the
  /// platform refused a recursive watch and only manual refresh will work.
  'fs:watchTree': (root: string) => { ok: boolean; key: string };
  'fs:unwatchTree': (root: string) => void;
  'fs:openInFinder': (path: string) => void;
  'fs:openPath': (path: string) => { ok: true } | { ok: false; error: string };
  /// Null browser = none installed (or not macOS); the caller hides the action.
  'fs:browserName': () => { name: string } | null;
  'fs:openInBrowser': (
    path: string,
  ) => { ok: true; browser: string } | { ok: false; error: string };
  /// Copy a previewed file into the OS Downloads folder (macOS/Windows/Linux
  /// via Electron's `app.getPath('downloads')`). Never overwrites: a name
  /// clash gets ` (2)`, ` (3)`, … before the extension. `savedPath` is the
  /// file that was actually written.
  'fs:saveToDownloads': (path: string) => { ok: true; savedPath: string } | { ok: false; error: string };
  /// Resolve a clicked symbol to its definition site(s). Runs entirely off
  /// the conversation — ripgrep first, then a one-shot fast-model query if
  /// that's ambiguous. See src/main/symbolLookup.ts.
  'symbols:findDefinition': (args: {
    /// Project root to search within.
    cwd: string;
    /// Absolute path of the file the symbol was clicked in.
    filePath: string;
    symbol: string;
    /// 1-based line of the click, for disambiguating context.
    line: number;
  }) => SymbolLookupResult;
  /// Second pass for an ambiguous grep answer: skips the grep tier and asks
  /// a fast model to pick the definition. Only reached when the user clicks
  /// "Refine" in the candidate picker, so a lookup never spends model time
  /// unasked.
  'symbols:refineDefinition': (args: {
    cwd: string;
    filePath: string;
    symbol: string;
    line: number;
  }) => SymbolLookupResult;
  /// Write a flow artifact's body to a temp file and open it with the OS
  /// default app. Flow artifacts live only in memory (no on-disk path), so
  /// this materializes one on demand. `kind` picks the file extension.
  'flows:openArtifact': (args: {
    name: string;
    kind: 'markdown' | 'diff' | 'text' | 'url';
    body: string;
  }) => { ok: true } | { ok: false; error: string };
  /// Read the local files an HTML preview references (stylesheets, images,
  /// fonts) so the renderer can inline them. The preview iframe is
  /// sandboxed onto an opaque origin and cannot fetch `file://` itself.
  'preview:htmlAssets': (args: { path: string; rootPath?: string; refs: string[] }) => HtmlPreviewAssetsResult;
  /// Compile a .tsx/.jsx component into a self-contained script the
  /// preview iframe can run. `contents` carries the editor's unsaved
  /// buffer so the preview tracks what you are looking at.
  'preview:reactBundle': (args: { path: string; rootPath?: string; contents?: string }) => ReactPreviewBundleResult;
  /// Hand a finished preview document to the main process and get back an
  /// `overcli-preview://` URL for it. The renderer's own CSP forbids the
  /// inline script a compiled component needs, and a srcDoc frame inherits
  /// that CSP — a document served over its own scheme does not.
  /// `policy` picks the document's CSP: `bundle` (the default) for a
  /// component Overcli compiled and inlined itself, `document` for a
  /// hand-written .html file, which is nearly always a CDN page and renders
  /// blank without remote script.
  'preview:publishDocument': (args: {
    html: string;
    policy?: 'bundle' | 'local' | 'document';
  }) => { ok: true; url: string } | { ok: false; error: string };
  'preview:projectHints': (args: { path: string; rootPath?: string }) => ProjectPreviewHintsResult;
  'preview:runProjectCommand': (args: { cwd: string; command: string }) => { ok: true } | { ok: false; error: string };
  'git:run': (args: { args: string[]; cwd: string }) => {
    stdout: string;
    stderr: string;
    exitCode: number;
  };
  /// Discard uncommitted changes to a single file, resetting it to HEAD.
  /// Destructive; the renderer confirms first and the main process
  /// re-validates the cwd against registered roots.
  'git:restoreFile': (args: { cwd: string; path: string }) => { ok: true } | { ok: false; error: string };
  'git:createWorktree': (args: {
    projectPath: string;
    agentName: string;
    baseBranch: string;
    branchPrefix: string;
  }) => { ok: true; worktreePath: string; branchName: string } | { ok: false; error: string };
  /// A worktree with `branch` checked out: reused if one already has it,
  /// else added fresh. `mainCheckout` means the project itself is on it.
  'git:worktreeForBranch': (args: { projectPath: string; branch: string }) =>
    | { ok: true; worktreePath: string; reused: boolean; mainCheckout: boolean }
    | { ok: false; error: string };
  /// Linked worktrees (not the main checkout) that have a branch checked out.
  'git:listLinkedWorktrees': (args: { projectPath: string }) => Array<{ branch: string; worktreePath: string }>;
  'git:createReviewWorktree': (args: {
    projectPath: string;
    agentName: string;
    targetBranch: string;
  }) => { ok: true; worktreePath: string; resolvedTarget: string } | { ok: false; error: string };
  'git:promoteReviewWorktree': (args: {
    projectPath: string;
    worktreePath: string;
    agentName: string;
    branchPrefix: string;
  }) => { ok: true; branchName: string } | { ok: false; error: string };
  'git:switchProjectToBranch': (args: {
    projectPath: string;
    worktreePath: string;
    targetBranch: string;
  }) => { ok: true; message: string; stashed: boolean } | { ok: false; error: string };
  'git:switchBranch': (args: {
    cwd: string;
    targetBranch: string;
  }) => { ok: true; message: string; stashed: boolean } | { ok: false; error: string };
  'git:removeWorktree': (args: { projectPath: string; worktreePath: string; branchName: string; keepUnmerged?: boolean }) => {
    ok: boolean;
    error?: string;
    warning?: string; branchKept?: boolean;
  };
  /// Scan every project for worktrees and classify them for cleanup. The
  /// renderer passes the worktree paths its conversations still claim; main
  /// adds the flow runtime's. Anything git knows about but neither side
  /// claims is an orphan. Disk only — releasing a worktree a conversation
  /// still owns belongs to `git:conversationWorktreeStates` and the store's
  /// `removeAgent`, since that deletes history rather than reclaiming space.
  'git:scanWorktrees': (args: {
    projects: Array<{ path: string; name: string }>;
    /// Claims from the renderer's conversations. Main adds the flow
    /// runtime's run claims before scanning.
    claims: WorktreeClaim[];
    /// Days before a paused workspace run counts as parked. Absent: never.
    parkedAfterDays?: number;
    /// `'auto'` (the default) measures disk only on installs small enough
    /// for it to be worth the wait; `true` forces it, `false` skips it. The
    /// `du` per worktree is most of the scan's time and decides nothing —
    /// the buckets are identical either way.
    measureSizes?: boolean | 'auto';
  }) => WorktreeSweepResult;
  /// Cheap per-conversation worktree check for Settings → Conversations: is
  /// there uncommitted or unmerged work that deleting would destroy? No `du`
  /// — that pane is about history, not disk, and sizing is what makes the
  /// Storage scan slow.
  'git:conversationWorktreeStates': (args: {
    targets: Array<{
      convId: UUID;
      projectPath: string;
      worktreePath: string;
      branchName: string | null;
      baseBranch: string;
    }>;
  }) => Array<{
    convId: UUID;
    exists: boolean;
    dirtyFiles: number;
    commitsAhead: number;
    isMergedIntoBase: boolean;
  }>;
  /// Claude transcript folders left behind by worktrees that are gone.
  /// Read-only; `transcripts:removeOrphans` is the destructive half and
  /// re-derives everything rather than trusting what this returned.
  /// Conversation worktrees under ~/.overcli/worktrees that are gone from disk.
  'git:missingWorktrees': (args: { paths: string[] }) => string[];
  'transcripts:scanOrphans': () => {
    entries: OrphanTranscriptEntry[];
    scannedAt: number;
  };
  'transcripts:removeOrphans': (args: { dirPaths: string[] }) => {
    removed: number;
    freedKb: number;
    failures: Array<{ dirPath: string; error: string }>;
  };
  'git:sweepWorktrees': (args: {
    entries: Array<{
      projectPath: string;
      worktreePath: string;
      branchName: string | null;
      baseBranch?: string;
      dirtyAtScan?: number;
    }>;
  }) => {
    removed: number;
    freedKb: number;
    failures: Array<{ worktreePath: string; error: string }>;
    warnings: string[];
  };
  /// Remove an agent's worktree while its CONVERSATION stays. Cleanup's
  /// "release" verb: the tree is what takes up the disk, the transcript is
  /// what people are afraid of losing. Keeps the branch unless told
  /// otherwise, and re-homes the Claude session file so history replay and
  /// `--resume` survive the conversation's cwd changing to the project root.
  'git:releaseWorktree': (args: {
    projectPath: string;
    worktreePath: string;
    branchName: string | null;
    /// Default true. Deleting the branch as well is offered for the case
    /// where the work is already merged and the branch is just noise.
    keepBranch?: boolean;
    /// With `keepBranch: false`: keep a branch git won't call merged.
    keepUnmerged?: boolean;
    sessionId?: string;
    /// Nobody is watching (auto-tidy): the tree is checked again at the
    /// moment of removal, and kept if its chat is running or it has changes.
    unattended?: boolean;
    conversationId?: UUID;
  }) => { ok: boolean; error?: string; warning?: string; branchKept?: boolean };
  'git:checkoutAgentLocally': (args: {
    projectPath: string;
    worktreePath: string;
    branchName: string;
    commitSubject: string;
    commitBody?: string;
    /// When present, relocate the Claude session file from the worktree's
    /// cwd slug to the project's cwd slug so history + --resume survive.
    sessionId?: string;
  }) => { ok: true; message: string; stashed: boolean; autoCommitted: boolean } | { ok: false; error: string };
  'git:listBaseBranches': (projectPath: string) => string[];
  /// Same list, but fetches from origin first so branches pushed
  /// elsewhere (a PR opened on another machine) show up in the picker.
  'git:listBaseBranchesFresh': (projectPath: string) => string[];
  'git:detectBaseBranch': (projectPath: string) => string;
  'git:mergeAgent': (args: {
    projectPath: string;
    worktreePath: string;
    branchName: string;
    target: string;
    baseBranch: string;
    commitSubject: string;
    commitBody?: string;
  }) => { ok: true; message: string } | { ok: false; error: string };
  'git:rebaseAgent': (args: {
    projectPath: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    commitSubject: string;
    commitBody?: string;
  }) => { ok: true; message: string } | { ok: false; error: string };
  'git:pushBranch': (args: {
    worktreePath: string;
    branchName: string;
    commitSubject: string;
    commitBody?: string;
  }) => { ok: true; message: string; compareUrl?: string } | { ok: false; error: string };
  'git:openPR': (args: {
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    title: string;
    body: string;
    commitSubject: string;
    commitBody?: string;
  }) => { ok: true; message: string; url?: string } | { ok: false; error: string };
  'git:worktreeStatus': (args: {
    projectPath: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    baselineCommit?: string | null;
  }) => WorktreeStatus;
  'git:worktreeDiff': (args: { cwd: string; baseBranch: string; baselineCommit?: string | null }) => {
    stdout: string;
    stderr: string;
    exitCode: number;
  };
  'git:rescueMainTree': (args: {
    projectPath: string;
    worktreePath: string;
    branchName: string;
  }) => { ok: true; message: string } | { ok: false; error: string };
  'git:commitStatus': (args: { cwd: string }) => {
    isRepo: boolean;
    currentBranch: string;
    // `commitState` splits committed-on-branch from uncommitted working-tree
    // edits (`'both'` = committed with further pending edits). HEAD-relative,
    // so `git:commitStatus` reports every file as `'uncommitted'`.
    changes: Array<{
      path: string;
      status: string;
      additions: number;
      deletions: number;
      commitState: 'committed' | 'uncommitted' | 'both';
    }>;
    insertions: number;
    deletions: number;
  };
  /// Base-relative twin of `git:commitStatus` for flow worktrees: counts
  /// committed + uncommitted changes vs the run's fork point so the chat
  /// ChangesBar matches the review sheet's diff.
  'git:worktreeChanges': (args: { worktreePath: string; baseBranch: string; baselineCommit?: string | null }) => {
    isRepo: boolean;
    currentBranch: string;
    changes: Array<{
      path: string;
      status: string;
      additions: number;
      deletions: number;
      commitState: 'committed' | 'uncommitted' | 'both';
    }>;
    insertions: number;
    deletions: number;
    /// Ref the counts were measured against, for labelling the bar. Null
    /// when we fell back to the run's frozen fork point.
    baseRef: string | null;
  };
  'git:currentBranch': (args: { cwd: string }) => {
    isRepo: boolean;
    branch: string;
    /// The probe never ran (spawn failure, git missing). `isRepo: false`
    /// here means "unknown", not "not a repo" — don't record it as fact.
    probeFailed?: boolean;
  };
  /// Where a checkout stands against its upstream, fetching first if asked.
  'git:repoSyncStatus': (args: { cwd: string; fetch?: boolean }) => RepoSyncStatus;
  /// Fast-forward a checkout to its upstream as last fetched. One with edits
  /// is refused unless `keepEdits`, and then git still refuses to touch them.
  'git:fastForwardRepo': (args: { cwd: string; keepEdits?: boolean }) => RepoFastForwardResult;
  /// The edits holding a checkout back, and one of them as a diff.
  'git:repoEdits': (args: { cwd: string }) => RepoEdit[];
  'git:repoEditDiff': (args: { cwd: string; path: string }) => string;
  /// Stash the edits, then pull or go to the default branch. If that second
  /// step fails the edits are put straight back.
  'git:stashAndMove': (args: { cwd: string; to: 'upstream' | 'default' }) => RepoSwitchResult;
  /// Return stashed edits to the branch they came from.
  'git:putBackEdits': (args: { cwd: string; stash: string }) => { ok: true } | { ok: false; error: string };
  /// Put a clean checkout on its default branch, then fast-forward that.
  'git:switchToDefault': (args: { cwd: string }) => RepoSwitchResult;
  'git:workspaceCommitStatus': (args: {
    projects: Array<{
      name: string;
      path: string;
      baseBranch?: string;
      baselineCommit?: string | null;
    }>;
  }) => {
    isRepo: boolean;
    /// Set only when every member is on the same branch (a worktree workspace
    /// run puts them all on the run's branch); empty when they diverge.
    currentBranch: string;
    changes: Array<{
      path: string;
      status: string;
      additions: number;
      deletions: number;
      commitState: 'committed' | 'uncommitted' | 'both';
    }>;
    insertions: number;
    deletions: number;
    /// Set only when every member agreed on the same base ref.
    baseRef: string | null;
  };
  /// Resolve the commit a base-relative diff should start from, live. The
  /// renderer needs this for per-file diffs, which run through `git:run`
  /// rather than one of the aggregate probes.
  'git:resolveDiffBase': (args: { cwd: string; preferredBranch?: string | null; fallbackCommit?: string | null }) => {
    commit: string;
    ref: string | null;
  };
  'git:commitAll': (args: {
    cwd: string;
    message: string;
  }) => { ok: true; sha: string; subject: string } | { ok: false; error: string };
  'git:initRepo': (args: {
    projectPath: string;
  }) => { ok: true; branch: string } | { ok: false; reason: InitRepoFailure; error: string };
  /// Whether git is usable on this machine. `needs-xcode-tools` is macOS
  /// with the Command Line Tools stub — git is one dialog away, not absent.
  'git:availability': (args?: {
    refresh?: boolean;
  }) => { state: 'ok'; version: string } | { state: 'needs-xcode-tools' } | { state: 'missing' };
  /// Opens a Terminal window running the platform's git install command.
  /// `command` comes back either way so the UI can offer it as copyable text
  /// when we could not open a window (Linux, or a refused Apple Event).
  'git:install': () => { ok: true; command: string } | { ok: false; error: string; command?: string };
  'git:removeHistory': (args: { projectPath: string }) => { ok: true } | { ok: false; error: string };
  /// Convert an existing project folder to or from an everyday project by
  /// writing or deleting its marker. The store's `everyday` flag alone would
  /// not survive a reinstall or a second machine.
  'fs:setEverydayMarker': (args: {
    projectPath: string;
    everyday: boolean;
  }) => { ok: true } | { ok: false; error: string };
  'fs:syncProjectMarkers': (args: { projects: Array<{ path: string; everyday?: boolean }> }) => Record<string, boolean>;
  'fs:listDocuments': (args: {
    dirPath: string;
  }) => { ok: true; entries: DocumentEntry[] } | { ok: false; error: string };
  /// Which documents in this everyday project a worker put there, and which
  /// worker. Separate from `fs:listDocuments` because it reads every worker's
  /// publish ledger, and the grid must paint before that lands.
  'everyday:filedBy': (args: { projectPath: string }) => FiledByMap;
  /// Documents workers filed into this project lately, newest first,
  /// wherever in the folder they landed.
  'everyday:recentlyFiled': (args: { projectPath: string; since: number; limit: number }) => Array<{
    path: string;
    name: string;
    workerId: UUID;
    workerName: string;
    at: number;
  }>;
  'versions:checkpoint': (args: { projectPath: string; message: string }) => {
    ok: boolean;
    skipped?: 'nothing-to-save' | 'too-large';
    error?: string;
  };
  'versions:list': (args: {
    projectPath: string;
    limit?: number;
  }) => { ok: true; versions: ProjectVersion[] } | { ok: false; error: string };
  'versions:diff': (args: {
    projectPath: string;
    sha: string;
    file?: string;
  }) => { ok: true; diff: string } | { ok: false; error: string };
  'versions:restore': (args: {
    projectPath: string;
    sha: string;
    label: string;
  }) => { ok: true } | { ok: false; error: string };
  /// Put ONE document back, leaving the rest of the folder alone. Distinct
  /// from `versions:restore`, which resets the whole tree — a document view
  /// must not offer a button that quietly reverts every other file.
  'versions:restoreFile': (args: {
    projectPath: string;
    sha: string;
    /// Absolute, as the documents grid holds it. Main derives the
    /// repo-relative form and refuses anything outside the project.
    filePath: string;
    label: string;
  }) => { ok: true } | { ok: false; error: string };
  'fs:cancelRevise': (args: { requestId: string }) => { stopped: boolean };
  'fs:reviseDocument': (args: {
    path: string;
    content: string;
    instruction: string;
    rootPath?: string;
    /// Correlates the `documentRevise` progress events with this call.
    requestId?: string;
    /// Set when `content` is a SELECTED PASSAGE rather than the whole file.
    /// The passage is what gets rewritten; this is the surrounding document,
    /// passed as read-only context so the rewrite fits where it lands.
    fullDocument?: string;
  }) => { ok: true; content: string } | { ok: false; error: string };
  'fs:createBlankDocument': (args: {
    dirPath: string;
    name: string;
    ext: string;
  }) => { ok: true; path: string } | { ok: false; error: string };
  'fs:createDocumentFromPrompt': (args: {
    dirPath: string;
    description: string;
  }) => { ok: true; path: string; backend: string } | { ok: false; error: string };
  /// Each file carries EITHER a `sourcePath` (the usual case — the main
  /// process copies disk to disk) or `dataBase64` (a `File` with no path
  /// behind it, such as a pasted image). `rejections` reports the files that
  /// were skipped while others landed.
  'fs:copyIntoProject': (args: {
    projectPath: string;
    files: Array<{ name: string; dataBase64?: string; sourcePath?: string }>;
  }) =>
    | { ok: true; written: number; rejections: string[] }
    | { ok: false; error: string };
  /// The folder is scaffolded and the history started in one call. A failed
  /// history is NOT a failed creation — the folder exists and is usable — so
  /// it comes back as `historyOn: false` plus the reason, and the caller
  /// decides how much of a problem that is.
  'fs:createEverydayProject': (args: { title: string; goal: string }) =>
    | { ok: true; path: string; historyOn: true }
    | {
        ok: true;
        path: string;
        historyOn: false;
        historyReason: InitRepoFailure;
        historyError: string;
      }
    | { ok: false; error: string };
  'git:workspaceCommitAll': (args: { projects: Array<{ name: string; path: string }>; message: string }) =>
    | {
        ok: true;
        committed: Array<{ name: string; sha: string }>;
        skipped: Array<{ name: string; reason: string }>;
        subject: string;
      }
    | { ok: false; error: string };
  'workspace:ensureSymlinkRoot': (args: {
    workspaceId: UUID;
    projects: Array<{ name: string; path: string }>;
    instructions?: string;
  }) => { ok: true; rootPath: string } | { ok: false; error: string };
  'workspace:removeSymlinkRoot': (workspaceId: UUID) => { ok: true } | { ok: false; error: string };
  'workspace:ensureCoordinatorSymlinkRoot': (args: {
    coordinatorId: UUID;
    members: Array<{ name: string; worktreePath: string }>;
  }) => { ok: true; rootPath: string } | { ok: false; error: string };
  'workspace:rebindCoordinatorRootToProjects': (args: {
    coordinatorId: UUID;
    projects: Array<{
      name: string;
      projectPath: string;
      branchName?: string | null;
    }>;
  }) => { ok: true; rootPath: string } | { ok: false; error: string };
  'workspace:removeCoordinatorSymlinkRoot': (coordinatorId: UUID) => { ok: true } | { ok: false; error: string };
  /// `command` is present on failure when we know what the user should run
  /// themselves — a blocked Apple Event means we opened a window but couldn't
  /// type into it, so the UI offers the line to copy.
  'auth:openCliLogin': (backend: Backend) => { ok: true } | { ok: false; error: string; command?: string };
  'terminal:popConversation': (args: {
    cwd: string;
    backend: Backend;
    sessionId?: string;
    /// The session's model. Without it the popped-out CLI resumes on its own
    /// default, silently dropping the model the conversation was running on.
    model?: string;
  }) => { ok: true } | { ok: false; error: string; command?: string };
  /// Open a terminal window sitting in a folder, nothing typed. Used by the
  /// file tree's per-folder terminal button.
  'terminal:openFolder': (args: { path: string }) => { ok: true } | { ok: false; error: string };
  /// A shell in the app's own terminal drawer, started in a folder inside a
  /// registered project. Output arrives as `terminalData` events.
  'terminal:create': (args: {
    cwd: string;
    cols: number;
    rows: number;
  }) => { ok: true; session: TerminalSession } | { ok: false; error: string };
  /// A drawer shell with a conversation's CLI resumed in it — the in-app
  /// counterpart of `terminal:popConversation`, which opens a window instead.
  'terminal:createForConversation': (args: {
    cwd: string;
    backend: Backend;
    sessionId?: string;
    model?: string;
    cols: number;
    rows: number;
  }) => { ok: true; session: TerminalSession } | { ok: false; error: string };
  'terminal:write': (args: { id: string; data: string }) => void;
  'terminal:resize': (args: { id: string; cols: number; rows: number }) => void;
  'terminal:close': (args: { id: string }) => void;
  /// Recent output, to repaint a view opened over a shell already running.
  'terminal:snapshot': (args: { id: string }) => string | null;
  /// A command from a description, or a fix for one that failed, from a fast
  /// model. For the user to check and run: see src/main/terminalAssist.ts.
  'terminal:assist': (args: TerminalAssistRequest) => TerminalAssistAnswer;
  /// The commands in that terminal's shell history file, oldest first.
  'terminal:history': (args: { id: string }) => string[];
  /// The drawer's shells, so a reloaded renderer picks its tabs back up.
  'terminal:list': () => TerminalSession[];
  /// Move a shell into its own overcli window, or focus it if it's there.
  'terminal:popOut': (args: { id: string }) => { ok: true } | { ok: false; error: string };
  /// Close a shell's own window, putting it back in the drawer.
  'terminal:popIn': (args: { id: string }) => void;
  /// The main window's summary of running, waiting and finished
  /// conversations, for the menu-bar item and the status pill. Ignored from
  /// any other window.
  'status:publish': (summary: StatusSummary) => void;
  /// The pill's first look at the summary; updates arrive as `statusSummary`.
  'statusPill:summary': () => StatusSummary | null;
  /// Open a conversation, or answer a request, from the pill.
  'statusPill:action': (action: StatusAction) => void;
  /// The pill's content size changed (hover expand, rows came and went).
  'statusPill:resize': (size: { width: number; height: number }) => void;
  /// Menu-bar item and pill switches. Main owns these, apart from settings,
  /// so they apply at once and no Settings save can undo them.
  'statusSurface:getPrefs': () => StatusSurfacePrefs;
  'statusSurface:setPrefs': (patch: StatusPrefsPatch) => StatusSurfacePrefs;
  /// Right-click on the pill: mute, peeks, chime, hide.
  'statusPill:menu': () => void;
  /// The pill is being dragged: put its window's top-left here.
  'statusPill:dragTo': (to: { x: number; y: number }) => void;
  /// The drag ended: snap and remember the place.
  'statusPill:dragEnd': () => void;
  /// The pointer came onto or left the card. Off it, the window's clear
  /// margin passes clicks through to whatever is behind.
  'statusPill:mouse': (args: { over: boolean }) => void;
  /// Move an explorer (tree + editor) rooted at `root` into its own overcli
  /// window, carrying its tabs, or focus the window if it's already out.
  'explorer:popOut': (args: { root: string; tabs?: PersistedScopeTabs }) => { ok: true } | { ok: false; error: string };
  /// Close an explorer's own window; its tabs come back via `explorerPoppedOut`.
  'explorer:popIn': (args: { root: string }) => void;
  /// Move a conversation into its own overcli window, or focus it if it's
  /// already out. The main window keeps saving it; see conversationSync.ts.
  'conversation:popOut': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Close a conversation's own window, putting it back in the main window.
  'conversation:popIn': (args: { id: UUID }) => void;
  /// Conversations in windows of their own, so a reloaded main window knows.
  'conversation:poppedOutList': () => UUID[];
  /// From a conversation window: what it changed, for the main window to
  /// apply and save.
  'conversation:syncFromWindow': (args: { changes: ConversationChange[] }) => void;
  /// The tabs an explorer window was popped out with, for it to open.
  'explorer:initialTabs': (args: { root: string }) => PersistedScopeTabs | null;
  /// The explorer window's current tabs, kept by main so closing the window
  /// hands back what was open at the end rather than at the start.
  'explorer:reportTabs': (args: { root: string; tabs: PersistedScopeTabs }) => void;
  /// Roots whose explorer is in its own window, for a reloaded main window.
  'explorer:list': () => string[];
  'app:openExternal': (url: string) => void;
  /// The org server the app runs on this Mac, to try the org setup.
  'org:localServer': (action: 'start' | 'stop' | 'status' | 'linkUsed') => LocalOrgServerStatus;
  'app:showAbout': () => void;
  'app:reloadStats': () => StatsReport;
  /// Shell out to `claude -p "/usage"` for Claude's real limit percentages —
  /// it writes nothing to disk, so this is the only way to get them. Takes
  /// ~6s, hence its own channel: the Usage page renders from the cached
  /// snapshot first and calls this afterwards. Resolves false when claude is
  /// missing, logged out, or changed its wording.
  'app:refreshClaudeUsage': () => boolean;
  /// Notify the OS that an agent finished while the app wasn't focused.
  /// macOS: dock bounce. Windows/Linux: taskbar flash. No-op when the
  /// window is already focused. Debounced in main to avoid a chain of
  /// bounces when many agents finish in quick succession.
  'app:notifyCompleted': () => void;
  'ollama:detect': () => OllamaDetectionReport;
  'ollama:hardware': () => OllamaHardwareReport;
  'ollama:catalog': () => OllamaRecommendedModel[];
  'ollama:install': () => {
    started: 'brew' | 'browser';
    detail?: string;
    command?: string;
  };
  'ollama:startServer': () => { ok: boolean; message: string };
  'ollama:stopServer': () => { ok: boolean; message: string };
  'ollama:serverStatus': () => {
    status: OllamaServerStatus;
    log: OllamaServerLogLine[];
  };
  'ollama:pullModel': (args: { tag: string }) => { ok: true } | { ok: false; error: string };
  'ollama:cancelPull': (args: { tag: string }) => void;
  'ollama:deleteModel': (args: { tag: string }) => { ok: true } | { ok: false; error: string };
  'ollama:deleteSession': (sessionId: string) => void;
  'ollama:securityAudit': (args?: { force?: boolean }) => OllamaSecurityReport;
  'ollama:applyFix': (args: { fixId: 'update-ollama' | 'restart-loopback' }) => {
    ok: boolean;
    message: string;
    command?: string;
  };
  'diagnostics:list': () => SilentLogEntry[];
  'diagnostics:clear': () => void;
  'diagnostics:log': (args: { level: LogLevel; scope: string; message: string }) => void;
  /// Flows — see src/shared/flows/. Library is the user-global +
  /// project-local YAML files; runs are in-memory state machines that
  /// drive a sequence of step Conversations.
  'flows:list': (args: { projectPaths?: string[] }) => Flow[];
  'flows:save': (args: {
    flow: Flow;
    /// `generated` writes to the worker-drafted bucket, which the library
    /// keeps out of its main groups — see Flow['source'].
    target: Flow['source'];
    /// Required when target === 'project'. The flow file is written to
    /// <projectPath>/.overcli/flows/<flow.id>.yaml.
    projectPath?: string;
    /// `risks` is the advisory heuristic scan of the saved flow's step
    /// prompts. Like the registry path, it never blocks: a flow with
    /// findings is still written, and the builder shows them after the save.
  }) => { ok: true; filePath: string; risks: FlowRiskFinding[] } | { ok: false; error: string };
  'flows:delete': (args: {
    flowId: string;
    source: Flow['source'];
    projectPath?: string;
  }) => { ok: true } | { ok: false; error: string };
  'flows:validate': (args: {
    yaml: string;
    id?: string;
  }) => { ok: true; flow: Flow } | { ok: false; errors: Array<{ path: string; message: string }> };
  /// A flow as a CI job: the flow YAML plus a generated GitHub Actions
  /// workflow or Jenkinsfile. Preview only — nothing is written.
  'flows:ciDeploy': (args: {
    flowId: string;
    target: CiTarget;
    projectPath: string;
    prompt?: string;
  }) =>
    | {
        ok: true;
        files: CiDeployFile[];
        steps: string[];
        notes: string[];
        warnings: string[];
        toolNotice: string;
        block: CiDeployBlock | null;
        existing: string[];
      }
    | { ok: false; error: string };
  /// The same files, written into the project. `overwritten` names the ones
  /// that already existed with different contents.
  'flows:ciDeployWrite': (args: {
    flowId: string;
    target: CiTarget;
    projectPath: string;
    prompt?: string;
  }) =>
    | { ok: true; written: string[]; overwritten: string[] }
    | { ok: false; error: string };
  'flows:toolCatalog': (args: { backend: Backend }) => FlowToolDescriptor[];
  /// Bundled-with-the-app curated templates shown in the "+ New flow"
  /// picker. Not part of the user/project library — these are immutable
  /// starting points; selecting one clones it into a fresh editor draft.
  'flows:listTemplates': () => FlowTemplate[];
  /// Draft a flow from a natural-language description using Claude. The
  /// renderer surfaces this behind a "✨ Describe a flow" button. On
  /// success, the user drops into the editor with the generated draft.
  'flows:draftFromPrompt': (args: { description: string }) => { ok: true; flow: Flow } | { ok: false; error: string };
  /// Revise the flow currently open in the builder. Takes the draft's YAML
  /// plus a plain-English instruction ("drop the test step", "review for
  /// security before shipping") and returns the whole flow with that change
  /// applied, validated the same way a fresh draft is. `id` carries the
  /// draft's existing id through — the YAML body doesn't hold it, and a
  /// revision must keep it so the next save updates the flow rather than
  /// forking a new file.
  'flows:reviseFromPrompt': (args: {
    yaml: string;
    instruction: string;
    id?: string;
  }) => { ok: true; flow: Flow } | { ok: false; error: string };
  'flows:startRun': (args: {
    flowId: string;
    projectPath: string;
    userPrompt: string;
    /// Images / files attached to the launch prompt. Handed to the
    /// step(s) that read `user_prompt` (typically the first / planning
    /// step) so the flow can act on a screenshot, spec, or log.
    attachments?: Attachment[];
    /// Optional. `cwd` (default) runs in the project/workspace as-is.
    /// `worktree` creates a fresh git worktree off `baseBranch` and runs
    /// there — isolates file changes from the user's main checkout.
    runIn?: 'cwd' | 'worktree';
    /// Required when `runIn === 'worktree'`.
    baseBranch?: string;
    /// Run inside the worktree(s) that already have this branch checked out
    /// instead of forking new ones. A workspace needs one in every member.
    /// Implies `runIn: 'worktree'`; `baseBranch` is ignored.
    existingBranch?: string;
  }) =>
    | { ok: true; runId: UUID }
    | {
        ok: false;
        error: string;
        preflight?: {
          problems: Array<{ path: string; message: string; hint?: string }>;
        };
      };
  /// Every retained run, straight out of main's memory. Deliberately does NOT
  /// carry the unreviewed-run ids: those cost a `git status` per worktree and
  /// this call is on the startup path, where the runs themselves are wanted
  /// immediately and the review dot is a decoration that can land a moment
  /// later. Ask for it with `flows:listUnreviewedRuns`.
  'flows:listRuns': () => { runs: FlowRun[] };
  /// Just the dirty ids. The renderer calls this after hydration and again on
  /// window focus: the user may have committed or cleaned a worktree in
  /// another app, and a stale "unreviewed" dot outlives its truth otherwise.
  /// Separate from `flows:listRuns` because it is orders of magnitude more
  /// expensive — see `unreviewedDoneRunIds`.
  'flows:listUnreviewedRuns': () => UUID[];
  'flows:getRun': (args: { runId: UUID }) => FlowRun | null;
  /// The uncapped body of a step's output (run updates carry a capped copy).
  'flows:artifactBody': (args: { runId: UUID; stepId: string }) => string | null;
  'flows:resumeRun': (args: {
    runId: UUID;
    /// Optional per-artifact overrides. Each key/value replaces the
    /// artifact body in the run's artifact map before the next step
    /// reads its inputs. Used by the pause-card "edit artifact" affordance.
    editedArtifacts?: Record<string, string>;
    /// On a FAILURE pause, roll forward past the failed step (handing its
    /// already-recorded output to the next step) instead of re-running it.
    /// The "override the gate" escape hatch; ignored on other pauses.
    override?: boolean;
  }) => { ok: true } | { ok: false; error: string };
  /// Rewind a run and re-execute from `stepId`, rolling forward through
  /// every later step. Artifacts from EARLIER steps are kept (they're this
  /// step's inputs); this step and everything after it re-run and overwrite
  /// their own outputs — so edits made to an upstream artifact via hijack
  /// chat finally propagate downstream. Valid only from a settled state
  /// (paused / done / aborted), never while a step is actively running.
  'flows:rerunFromStep': (args: { runId: UUID; stepId: string }) => { ok: true } | { ok: false; error: string };
  /// Adopt the projects added to this run's workspace since it launched —
  /// a worktree each, on the run's own branch, symlinked into the run's
  /// root. Additive only: existing members and their baselines are never
  /// touched. Resume and re-run already do this implicitly; this is the
  /// paused run's "the workspace grew" banner asking for it on its own, so
  /// the user can keep chatting in the same pause. Returns the member names
  /// actually adopted (short of what was pending means a repo failed to
  /// check out — see the log).
  'flows:adoptWorkspaceMembers': (args: {
    runId: UUID;
  }) => { ok: true; adopted: string[] } | { ok: false; error: string };
  /// Stop offering the "workspace grew" banner for the projects pending on
  /// this run right now. Records those paths, so a project added LATER still
  /// raises the banner for itself. Display-only: resume / re-run still adopt
  /// dismissed members. Returns the paths just dismissed.
  'flows:dismissWorkspaceMembers': (args: {
    runId: UUID;
  }) => { ok: true; dismissed: string[] } | { ok: false; error: string };
  /// Bring a single-project flow worktree into the main project checkout,
  /// then re-home every Claude participant session and persistently rebind
  /// the run's cwd so post-completion chat can continue there.
  'flows:checkoutRunLocally': (args: {
    runId: UUID;
    commitSubject: string;
    commitBody?: string;
  }) => { ok: true; message: string; stashed: boolean; autoCommitted: boolean } | { ok: false; error: string };
  'flows:abortRun': (args: { runId: UUID }) => { ok: true } | { ok: false; error: string };
  /// Put a completed run into the post-completion `watching` state — it
  /// stops doing work and periodically polls `binding` (via the named
  /// source + the user's own tools) for follow-up comments, answering them
  /// through `participantId`'s conversation. `instructions` is the natural-
  /// language description for the AI-defined source (`sourceId: 'ai'`).
  'flows:enterWatch': (args: {
    runId: UUID;
    sourceId: string;
    binding: string;
    instructions?: string;
    participantId?: string;
    pollIntervalSec?: number;
    ttlHours?: number;
  }) => { ok: true } | { ok: false; error: string };
  /// End a watched run (the watch off-switch). Also marks any other run
  /// `archived` as a clean terminal.
  'flows:archiveRun': (args: { runId: UUID }) => { ok: true } | { ok: false; error: string };
  /// All-time run tallies per flow id, from the same summary log the Usage
  /// page reads. Drives the library's most-used-first ordering — computed in
  /// main so a renderer with only the 50 retained runs doesn't undercount.
  'flows:runCounts': () => Record<string, { count: number; lastAt: number }>;
  /// List the registered watch sources for the watch-entry picker.
  'flows:listWatchSources': () => Array<{ id: string; displayName: string }>;
  /// Set (or clear) a per-participant model override on a live run. The
  /// override drives all subsequent turns for that participant. Pass
  /// `null` to revert to the declared model.
  'flows:setModelOverride': (args: {
    runId: UUID;
    participantId: string;
    model: string | null;
  }) => { ok: true } | { ok: false; error: string };
  /// Set (or clear) Claude in Chrome on a live run. Pass `null` to fall
  /// back to the global `claudeChrome` setting.
  'flows:setChrome': (args: { runId: UUID; chrome: boolean | null }) => { ok: true } | { ok: false; error: string };
  /// Give a run its own display title (sidebar + library rows). Works at
  /// any point in a run's life — including mid-flight, which is when a
  /// user most wants to label what's in the list. Pass an empty string to
  /// clear it and fall back to the prompt-derived title.
  'flows:renameRun': (args: { runId: UUID; title: string }) => { ok: true } | { ok: false; error: string };
  /// Stamp "the user just typed at this run". Sent when a hijack turn goes
  /// out to a participant — the turn itself rides the generic `runner:send`
  /// path, which knows nothing about runs, so the run would otherwise have
  /// no record that the user drove it. Ordering-only; nothing in the runtime
  /// reads it.
  'flows:noteUserTurn': (args: { runId: UUID }) => { ok: true } | { ok: false; error: string };
  /// Queue a course correction to be injected at the top of the next step's
  /// prompt. Empty `text` withdraws a queued steer.
  'flows:steerRun': (args: { runId: UUID; text: string }) => { ok: true } | { ok: false; error: string };
  /// Permanently remove a run from memory + disk. Aborts mid-flight
  /// subprocesses if still running. Idempotent — deleting an unknown
  /// id returns ok.
  /// Pass `force: true` to skip the unreviewed-work guard. Without it, a run
  /// whose worktree(s) hold uncommitted changes OR commits never merged into
  /// the run's base branch returns
  /// `{ ok: false, needsConfirm: true, dirty }` and deletes nothing, so the
  /// renderer can warn before the work is discarded. `fileCount` and
  /// `unmergedCommits` stay separate because they are lost by different
  /// mechanisms — the worktree removal takes the files, the branch delete
  /// takes the commits — and the dialog names both.
  'flows:deleteRun': (args: { runId: UUID; force?: boolean; keepUnmergedBranches?: boolean }) =>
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
      };
  'flows:retireRunWorktrees': (args: { runId: UUID; worktreePaths: string[] }) =>
    | { ok: true; removed: string[]; kept: Array<{ worktreePath: string; reason: string }> }
    | { ok: false; error: string };
  'flows:listRegistries': () => FlowRegistry[];
  'flows:upsertRegistry': (args: {
    registry: FlowRegistry;
    authHeader?: string | null;
  }) => { ok: true } | { ok: false; error: string };
  'flows:removeRegistry': (args: { registryId: string }) => { ok: true } | { ok: false; error: string };
  'flows:browseRegistry': (args: { registryId?: string; force?: boolean }) => {
    ok: true;
    entries: FlowRegistryEntry[];
    errors: Array<{ registryId: string; error: string }>;
  };
  /// `risks` is an advisory heuristic scan of the flow's step prompts (see
  /// shared/flows/riskScan.ts). It NEVER blocks the install — a non-empty array
  /// comes back alongside a successfully written file, and it is the caller's
  /// job to show it.
  'flows:installFromRegistry': (args: {
    registryId: string;
    id: string;
    version: string;
  }) =>
    | {
        ok: true;
        filePath: string;
        risks: FlowRiskFinding[];
        /// Model references rebound because this machine could not run them
        /// as published. Empty when the flow ran here as written.
        adapted: Array<{ where: string; from: string; to: string }>;
        /// Local (Ollama) references this machine cannot run right now, left
        /// as published rather than moved to a cloud backend without asking.
        keptLocal: Array<{ where: string; model: string }>;
      }
    | { ok: false; error: string };
  'flows:previewRegistryFlow': (args: {
    registryId: string;
    id: string;
    version: string;
  }) => { ok: true; flow: Flow; risks: FlowRiskFinding[] } | { ok: false; error: string };

  // ---- Orchestrator (batch fan-out over flows) --------------------------
  /// Run one producer turn: ask the user's preferred AI (with its MCP
  /// tools) to investigate `message` and return a list of small,
  /// self-contained asks. The reply text is shown in the conversation
  /// pane; `candidates` is the parsed `<candidates>` block. `priorReply`
  /// carries the previous turn so a refinement ("only the docs ones")
  /// builds on context. Read-only — the producer never edits files.
  'orchestrator:propose': (args: {
    message: string;
    projectPath: string;
    priorPrompt?: string;
    priorReply?: string;
  }) => { ok: true; reply: string; candidates: Candidate[] } | { ok: false; error: string };
  /// Launch a batch: one child flow run per item, never more than
  /// `maxConcurrent` in flight. `runIn` decides where those runs work —
  /// `worktree` (the default) gives each item its own fresh worktree forked
  /// from `baseBranch`; `cwd` runs them in the project's own working tree,
  /// which forces `maxConcurrent` to 1 (one checkout can't host two agents)
  /// and ignores `baseBranch`; `shared` forks one worktree off `baseBranch`
  /// for the whole batch, also one item at a time. Returns the new orchestration id; progress
  /// streams back via `orchestrationUpdate`.
  'orchestrator:startBatch': (args: {
    title: string;
    projectPath: string;
    runIn?: RunIn;
    baseBranch?: string;
    maxConcurrent: number;
    producer?: { prompt: string; reply: string };
    items: Array<{
      candidate: Candidate;
      flowId: string;
      baseBranch?: string;
    }>;
  }) => { ok: true; orchestrationId: UUID } | { ok: false; error: string };
  /// All orchestrations (in-memory + restored), newest first.
  'orchestrator:list': () => Orchestration[];
  'orchestrator:get': (args: { id: UUID }) => Orchestration | null;
  /// Recent producer seed prompts (newest first) for the Ask pane's
  /// quick-pick. Only fresh asks are recorded — never refinements.
  'orchestrator:recentPrompts': () => RecentPrompt[];
  /// Record a fresh seed prompt. Dedupes by exact text + caps; returns the
  /// updated list.
  'orchestrator:recordRecentPrompt': (args: { text: string }) => RecentPrompt[];
  /// Forget one recent prompt by exact text. Returns the updated list.
  'orchestrator:deleteRecentPrompt': (args: { text: string }) => RecentPrompt[];
  /// Abort a whole batch: queued items become `cancelled`, running child
  /// runs are aborted. Idempotent.
  'orchestrator:abort': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Stop one item of a batch; the rest carry on.
  'orchestrator:abortItem': (args: { id: UUID; candidateId: string }) => { ok: true } | { ok: false; error: string };
  /// Pause a batch: nothing queued launches, and running child runs stop at
  /// their next step boundary. Idempotent.
  'orchestrator:pause': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Undo `orchestrator:pause`: held child runs continue and the queue
  /// launches again. Idempotent.
  'orchestrator:resume': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Re-queue failed/cancelled items. With `candidateId`, retry just that
  /// item; without, retry all failed/cancelled items in the batch. Each
  /// retry launches a fresh child run in a new worktree.
  'orchestrator:retry': (args: { id: UUID; candidateId?: string }) => { ok: true } | { ok: false; error: string };
  /// Permanently delete a batch record (does not touch the child runs'
  /// own history). Idempotent.
  'orchestrator:delete': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Release a batch a schedule parked. Items named in `approve` are queued
  /// (with an optional flow remap); any other `proposed` item is cancelled.
  /// Omit `approve` to accept the whole batch as proposed.
  'orchestrator:approveBatch': (args: {
    id: UUID;
    approve?: Array<{
      candidateId: string;
      flowId?: string;
      baseBranch?: string;
    }>;
    /// Leave proposals not named in `approve` proposed instead of cancelling them.
    keepUnpicked?: boolean;
  }) => { ok: true; queued: number } | { ok: false; error: string };
  /// Reject ONE paused or proposed item — the per-item form of the decline that
  /// approveBatch applies to unpicked proposals. Settles the item to
  /// `cancelled`, which is what journals the rejection on a worker-origin
  /// batch and feeds the demotion streak. The child run is the CALLER's to
  /// delete first (via `flows:deleteRun`), so the dirty-worktree confirm
  /// stays in one place and a decline there leaves the item untouched.
  'orchestrator:rejectItem': (args: { id: UUID; candidateId: string }) => { ok: true } | { ok: false; error: string };

  // ---- Schedules --------------------------------------------------------
  /// Every schedule, newest first, each with its computed next fire time.
  /// `nextFireAt` is null for a disabled schedule.
  'schedules:list': () => Array<{
    schedule: Schedule;
    nextFireAt: number | null;
  }>;
  /// Create (no `id`) or replace (with `id`). Validates with the same
  /// `validateSchedule` the editor uses, so Save can never fail for a reason
  /// the form didn't already show.
  'schedules:save': (args: {
    schedule: Omit<Schedule, 'id' | 'createdAt' | 'history'> & { id?: UUID };
  }) => { ok: true; schedule: Schedule } | { ok: false; error: string };
  'schedules:setEnabled': (args: { id: UUID; enabled: boolean }) => { ok: true } | { ok: false; error: string };
  /// Delete the trigger. Any run it already started is left alone — it's real
  /// work in a real worktree.
  'schedules:delete': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Fire once, right now, without touching the cadence. The way to check a
  /// schedule does what you think before trusting it to run unattended.
  'schedules:runNow': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };

  // ---- Workers (standing personas) --------------------------------------
  /// Every hired worker, newest first, each with its computed next shift time
  /// and its scorecard (both derived in main — the renderer never computes
  /// them, so they can't disagree with what the engine will actually do).
  // Teams: a named group of workers that takes on one task at a time and
  // hands back a finished pack. See shared/flows/team.ts.
  'teams:list': () => { teams: Team[]; tasks: TeamTask[] };
  'teams:save': (args: {
    team: Omit<Team, 'id' | 'createdAt' | 'updatedAt'> & { id?: UUID };
  }) => { ok: true; team: Team } | { ok: false; error: string };
  'teams:delete': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Suggest a team for what you describe — crew workers who fit and jobs to
  /// hire for. Nothing is saved; the editor shows it for review.
  'teams:draftRoster': (args: {
    brief: string;
    current?: { name?: string; purpose?: string; members: TeamMember[]; projectPath?: string; ownProjectOnly?: boolean };
  }) => { ok: true; draft: TeamRosterDraft } | { ok: false; error: string };
  /// Merge a team task's branch into one repo's base, in your checkout.
  'teams:landCode': (args: { taskId: UUID; projectPath: string }) =>
    | { ok: true; message: string }
    | { ok: false; error: string };
  /// Push a team task's branch from one repo; `url` opens a pull request.
  'teams:pushCode': (args: { taskId: UUID; projectPath: string }) =>
    | { ok: true; message: string; url?: string }
    | { ok: false; error: string };
  /// Hire one worker for a team: drafted, saved on the crew with no shifts.
  'teams:hireMember': (args: { request: TeamHireRequest }) =>
    | { ok: true; worker: Worker }
    | { ok: false; error: string };
  /// `projectPath`: where this task works, over the team's project; `null`
  /// for each member in their own.
  'teams:brief': (args: { teamId: UUID; brief: string; attachments?: Attachment[]; projectPath?: string | null }) =>
    | { ok: true; task: TeamTask }
    | { ok: false; error: string };
  'teams:answer': (args: { taskId: UUID; answers: string[] }) => { ok: true } | { ok: false; error: string };
  'teams:revise': (args: { taskId: UUID; feedback: string }) => { ok: true } | { ok: false; error: string };
  'teams:approve': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  'teams:continue': (args: { taskId: UUID; extraBudgetUSD?: number }) =>
    | { ok: true }
    | { ok: false; error: string };
  /// Pick a task whose follow-ups have sprawled up as a fresh run from its
  /// pack. `conversation`: bring the conversation along too.
  'teams:continueAsNew': (args: { taskId: UUID; brief: string; conversation?: boolean }) =>
    | { ok: true; task: TeamTask }
    | { ok: false; error: string };
  'teams:retry': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  'teams:cancel': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  /// Skip a stage that has not finished, or — with `workerId` — one
  /// member's piece of it. Running work is stopped.
  'teams:skip': (args: { taskId: UUID; stage: number; workerId?: UUID }) =>
    | { ok: true }
    | { ok: false; error: string };
  'teams:accept': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  /// A comment on the work: a passage of a file, the questions or plan, or
  /// to one member. Kept for every later piece; acted on now where it can be.
  'teams:comment': (args: { taskId: UUID; text: string; file?: string; quote?: string; about?: 'questions' | 'plan' | 'coordinator'; workerId?: UUID }) =>
    | { ok: true; comment: import('./flows/team').TeamComment }
    | { ok: false; error: string };
  /// Start a member's piece of the current stage again, with a note to it.
  'teams:redoPiece': (args: { taskId: UUID; workerId: UUID; note?: string }) => { ok: true } | { ok: false; error: string };
  'teams:deleteTask': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  /// Reveal a task's shared folder in Finder. By task id, not path: the
  /// folder lives under userData, outside what `fs:openPath` may open.
  'teams:openFolder': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  /// Open one task file in its default app (a design page in the browser).
  'teams:openFile': (args: { taskId: UUID; name: string }) => { ok: true } | { ok: false; error: string };
  /// `queued`: someone was answering, so it goes in when they finish.
  'teams:roomAsk': (args: { taskId: UUID; text: string; attachments?: Attachment[] }) => { ok: true; queued?: boolean } | { ok: false; error: string };
  'teams:roomContinue': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  'teams:roomStop': (args: { taskId: UUID }) => { ok: true } | { ok: false; error: string };
  /// `changes`: the wrap-up's "worth changing in the pack" items you picked;
  /// the rewrite makes those and leaves the rest of the wrap-up's out.
  'teams:updatePack': (args: { taskId: UUID; changes?: string[] }) => { ok: true } | { ok: false; error: string };
  'teams:roomStartWork': (args: { taskId: UUID; messageId: string }) => { ok: true } | { ok: false; error: string };
  'teams:roomDismissWork': (args: { taskId: UUID; messageId: string }) => { ok: true } | { ok: false; error: string };
  'teams:roomHandOff': (args: { taskId: UUID; messageId: string }) => { ok: true } | { ok: false; error: string };
  /// Give a member the tools its report says it was refused, and propose
  /// running its part again.
  'teams:roomAllowTools': (args: { taskId: UUID; messageId: string }) => { ok: true } | { ok: false; error: string };
  'teams:readFile': (args: { taskId: UUID; name: string }) =>
    | { ok: true; body: string }
    | { ok: false; error: string };
  // Processes: one piece of work moving through teams and people's
  // decisions, stage by stage. See shared/org/process.ts. On the desktop the
  // caller is always this app's owner.
  'processes:list': () => ProcessSummary[];
  'processes:get': (args: { id: string }) =>
    | { ok: true; process: ProcessDef & { canSteer: boolean }; items: ProcessItemView[]; teams: Array<{ id: string; name: string }>; workers?: Array<{ id: string; name: string }> }
    | { ok: false; error: string };
  /// How work comes in besides by hand: its schedules and its tool watches.
  'processes:intake': (args: { id: string }) => {
    schedules: Array<ProcessSchedule & { nextAt: number; when: string }>;
    watches: Array<{ id: string; server: string; tool: string; everyMinutes: number; lastFiredAt?: number; lastError?: string }>;
  };
  'processes:addSchedule': (args: { id: string; cadence: ScheduleTrigger; title: string; brief: string }) => { ok: true } | { ok: false; error: string };
  'processes:removeSchedule': (args: { id: string; scheduleId: string }) => { ok: true } | { ok: false; error: string };
  /// The tools a watch can ask, the calls one offers, and what a watch sees now.
  'processes:tools': () => string[];
  'processes:toolCalls': (args: { server: string }) => { ok: true; tools: Array<{ name: string; description?: string }> } | { ok: false; error: string };
  'processes:testWatch': (args: { server: string; tool: string; args: Record<string, unknown> }) =>
    | { ok: true; items: Array<{ id: string; title: string; url?: string }> }
    | { ok: false; error: string };
  'processes:addWatch': (args: { id: string; server: string; tool: string; args: Record<string, unknown>; everyMinutes: number; instructions?: string }) =>
    | { ok: true }
    | { ok: false; error: string };
  'processes:removeWatch': (args: { triggerId: string }) => { ok: true } | { ok: false; error: string };
  /// Create (no `id`) or change one. Checked with `validateProcess`.
  /// Where a process's code can live: this app's workspaces and projects.
  'processes:places': () => Array<{ name: string; path: string; kind: 'workspace' | 'project' }>;
  'processes:save': (args: { id?: string; name: string; shortName?: string; purpose?: string; about?: string; templateId?: string; codeIn?: { name: string; path: string } | null; stages: ProcessStage[] }) =>
    | { ok: true; process: ProcessDef; updated: boolean }
    | { ok: false; error: string };
  'processes:archive': (args: { id: string }) => { ok: true } | { ok: false; error: string };
  /// A process drafted from a picture of one: `image` is a data URL or a
  /// file path. Not saved. See main/org/processDraft.ts.
  'processes:draftFromImage': (args: { image: string; note?: string }) =>
    | { ok: true; draft: { name: string; about?: string; stages: Array<ProcessStage & { suggestedRole?: string }> }; notes: string[] }
    | { ok: false; error: string };
  'processes:submit': (args: { processId: string; title?: string; brief: string }) =>
    | { ok: true; item: ProcessItem }
    | { ok: false; error: string };
  'processes:act': (args: { itemId: string; action: ProcessItemAction; note?: string; stageIndex?: number; answers?: Record<string, string> }) =>
    | { ok: true; item: ProcessItem }
    | { ok: false; error: string };
  'workers:list': () => Array<{
    worker: Worker;
    nextShiftAt: number | null;
    scorecard: WorkerScorecard;
  }>;
  /// Hire (no `id`) or update (with `id`). Validates with the same
  /// `validateWorker` the editor uses. Trust is not accepted here: hires
  /// start on probation, and promotion goes through `workers:setTrust`.
  'workers:save': (args: {
    worker: Omit<Worker, 'id' | 'createdAt' | 'trust'> & { id?: UUID };
  }) => { ok: true; worker: Worker } | { ok: false; error: string };
  /// Write a note against one of a worker's turns. It lands in the worker's
  /// journal, which means the worker reads it before planning its next shift
  /// — a note is a word in its ear, not a sticky on the screen.
  'workers:note': (args: {
    id: UUID;
    orchestrationId: string;
    note: string;
  }) => { ok: true } | { ok: false; error: string };
  'workers:setEnabled': (args: { id: UUID; enabled: boolean }) => { ok: true } | { ok: false; error: string };
  /// Which of the worker's own outputs renders when you open it: `newest`,
  /// `off`, or the filename of one of the outputs it actually produces.
  'workers:setAutoRender': (args: { id: UUID; autoRender: string }) => { ok: true } | { ok: false; error: string };
  /// The explicit promote/demote act — the only way trust goes UP.
  'workers:setTrust': (args: { id: UUID; trust: WorkerTrustLevel }) => { ok: true } | { ok: false; error: string };
  /// Fire the worker. Its parked batches, launched runs, and journal all
  /// survive — the persona is removed, not its output.
  'workers:delete': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Work one shift right now, out of band. Advances the shift number but
  /// not the cadence.
  'workers:workShiftNow': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// Hand a worker a one-off instruction, planned through its standing job
  /// description without advancing its scheduled cadence.
  'workers:runErrand': (args: {
    id: UUID;
    instruction: string;
    attachments?: Attachment[];
    /// Asked from a chat thread (`@worker:`), not typed at the worker's desk:
    /// the thread is a conversation of its own for the worker, and what it
    /// proposes starts only within its trust cap.
    conversation?: string;
    /// With `conversation`, when the thread is on a worktree.
    place?: ErrandPlace;
    /// Start nothing on its own this time: the worktree couldn't be saved
    /// for Undo, or another worker is still changing it, so its work waits
    /// for Start.
    holdLaunch?: boolean;
  }) => { ok: true; result: WorkerErrandResult } | { ok: false; error: string };
  /// Save a worktree's full state before a worker works in it (see
  /// src/main/worktreeSnapshot.ts), put it back, or merge a branch into it.
  'git:snapshotWorktree': (args: { cwd: string }) => { ok: true; snapshot: WorktreeSnapshot } | { ok: false; error: string };
  /// Whether the worktree has moved on from a save: new commits or files.
  'git:changedSinceSnapshot': (args: { cwd: string; snapshot: WorktreeSnapshot }) =>
    | { ok: true; changed: boolean }
    | { ok: false; error: string };
  /// Reverse only what changed between two saves, keeping everything since.
  'git:revertSnapshotChange': (args: { cwd: string; before: WorktreeSnapshot; after: WorktreeSnapshot }) =>
    | { ok: true; files: number }
    | { ok: false; error: string };
  'git:restoreWorktreeSnapshot': (args: { cwd: string; snapshot: WorktreeSnapshot }) => { ok: true } | { ok: false; error: string };
  /// Let go of saves nothing can put back any more (by snapshot commit).
  'git:dropWorktreeSnapshots': (args: { cwd: string; commits: string[] }) => { ok: true; dropped: number };
  'git:mergeBranchInto': (args: { cwd: string; branch: string; expectBranch?: string }) => { ok: true } | { ok: false; error: string };
  /// Everything in the worker's own directory, newest first. Deliverables the
  /// engine filed there plus anything the worker wrote for itself.
  /// Persist the roster's reading order, top first. The full list, not a
  /// delta — see `WorkerEngine.reorder`. This is also the FUNDING order: the
  /// treasury pays workers down this list (see `workers:treasury`).
  'workers:reorder': (args: { ids: UUID[] }) => { ok: true };
  /// The monthly pool and the waterfall it produces across the roster. Both
  /// come from main because the allocation is priced against the run-summary
  /// log, and a renderer-side copy of that arithmetic could tell the user a
  /// worker was funded that the engine then refused to run.
  'workers:treasury': () => {
    treasury: Treasury;
    allocation: TreasuryAllocation;
  };
  /// Finished worker items whose commit never reached its base branch,
  /// triaged by whether it still merges. Runs git in every project that has
  /// one, so callers fetch it on demand rather than on a timer — see
  /// main/flows/strandedLandings.ts.
  'workers:auditLandings': () => LandingAudit;
  /// Merge base into a stranded item's commit on a fresh branch. Clean →
  /// committed and the item moves to that branch; conflicts → the merge is
  /// parked in its own worktree (recorded on the item) for someone to resolve.
  'workers:updateLanding': (args: { orchestrationId: UUID; headSha: string; baseBranch: string }) => LandingUpdateResult;
  /// Accept a parked update once its merge is committed; the item moves to it.
  'workers:finishLandingUpdate': (args: {
    orchestrationId: UUID;
    headSha: string;
    baseBranch: string;
  }) => { ok: true; branchName: string; headSha: string } | { ok: false; error: string };
  /// Back a parked update out: abort, remove its worktree and branch.
  'workers:discardLandingUpdate': (args: {
    orchestrationId: UUID;
    headSha: string;
  }) => { ok: true; keptBranch?: string } | { ok: false; error: string };
  /// What the roster has actually done — shifts, outcomes, tokens, time.
  /// `sinceMs` is an epoch-ms floor; 0 means all time.
  'workers:report': (args: { sinceMs: number }) => WorkerReport;
  /// Set the monthly pool every worker draws from.
  'workers:setTreasury': (args: { monthlyUSD: number }) => { ok: true } | { ok: false; error: string };
  /// Split the money left this month by funding order across enabled workers.
  'workers:distributeFunds': () =>
    | {
        ok: true;
        workers: Worker[];
        treasury: Treasury;
        allocation: TreasuryAllocation;
      }
    | { ok: false; error: string };
  'workers:files': (args: { id: UUID }) => {
    /// The worker's directory. The renderer scopes the file editor to this so
    /// opening a worker's file can't expose its neighbours — every worker's
    /// directory sits next to every other one under userData.
    root: string;
    files: Array<{
      name: string;
      path: string;
      bytes: number;
      modifiedAt: number;
    }>;
  };
  /// One file's contents. Refuses paths outside the worker's directory and
  /// files too large to preview.
  'workers:file': (args: { id: UUID; name: string }) => { ok: true; body: string } | { ok: false; error: string };
  /// Open the worker's directory in the OS file manager.
  /// The on-disk copies of one finished item's output, addressed by the same
  /// facts that filed them. The desk uses this to link a plan row straight at
  /// the files rather than reproducing main's naming rule in the renderer.
  'workers:deliverables': (args: {
    id: UUID;
    task: 'shift' | 'errand';
    /// The batch's ledger title — `[Shift 3] Warden` / `[Errand] …`.
    label: string;
    /// The candidate's title.
    title: string;
    /// When the item finished, which is the stamp the filing used.
    at: number;
  }) => Array<{
    name: string;
    path: string;
    bytes: number;
    modifiedAt: number;
  }>;
  /// Batched form of `workers:deliverables` — one round trip for every row a
  /// page renders instead of one per row. See renderer/deliverablesCache.ts.
  'workers:deliverablesBatch': (args: {
    requests: Array<{
      id: UUID;
      task: 'shift' | 'errand';
      label: string;
      title: string;
      at: number;
    }>;
  }) => Array<
    Array<{
      name: string;
      path: string;
      bytes: number;
      modifiedAt: number;
    }>
  >;
  /// Delete one job's output — a folder and its contents, or a loose file.
  /// `name` is relative to the worker's own root and is validated there.
  'workers:deleteFile': (args: {
    id: UUID;
    name: string;
  }) => { ok: true; removed: string } | { ok: false; error: string };
  'workers:revealFiles': (args: { id: UUID }) => { ok: true } | { ok: false; error: string };
  /// The worker's journal, newest first — its episodic memory, rendered as
  /// the shift history in the Workers pane.
  'workers:journal': (args: { id: UUID }) => WorkerJournalEntry[];
  'workers:handoffs': () => HeldHandoff[];
  /// Whether the whole crew is off duty — see `WorkersAway`. Null when on.
  'workers:away': () => WorkersAway | null;
  /// Go away (or move the return date). `until` omitted means until you
  /// come back by hand.
  'workers:setAway': (args: { until?: number }) => { ok: true; away: WorkersAway } | { ok: false; error: string };
  /// Back on duty: every worker's clock restarts from now.
  'workers:comeBack': () => { ok: true };
  'workers:cancelHandoff': (args: { id: string }) => { ok: true } | { ok: false; error: string };
  'workers:sendHandoffNow': (args: { id: string }) => { ok: true } | { ok: false; error: string };
  /// Return this worker to a just-hired clean slate: remove its journal, files,
  /// shift/errand ledgers and child flow runs, then restart numbering at shift
  /// #1. Trust, budget, job description and historical usage spend remain.
  'workers:resetMemory': (args: { id: UUID }) =>
    | {
        ok: true;
        entries: number;
        files: number;
        shifts: number;
        errands: number;
        runs: number;
      }
    | { ok: false; error: string };
  /// Rub out ONE turn: its ledger, the flow runs it launched, the output they
  /// filed, and its journal entries. If it was the worker's most recent shift
  /// the number is handed back, so the next shift is that number again.
  /// `shiftGivenBack` is null when it wasn't (an errand, or an older shift).
  'workers:deleteActivity': (args: { id: UUID; orchestrationId: UUID }) =>
    | {
        ok: true;
        task: 'shift' | 'errand';
        /// What to call it in the confirmation — `Shift 7` / `that errand`.
        label: string;
        entries: number;
        files: number;
        runs: number;
        shiftGivenBack: number | null;
      }
    | { ok: false; error: string };
  /// Work the most recent shift again from the state it started in: delete
  /// what it did, hand its number back, and plan it afresh over the same
  /// window. Refuses anything but the latest shift — an older one cannot have
  /// its number back, so re-running it would silently be a new shift instead.
  'workers:redoShift': (args: {
    id: UUID;
    orchestrationId: UUID;
  }) => { ok: true; shift: number } | { ok: false; error: string };
  /// The worker as a shareable YAML document: the JOB, with the flows it
  /// launches embedded whole, and none of the employment — no id, no trust,
  /// no project path, no history. See src/shared/flows/workerYaml.ts.
  /// `missingFlowIds` are flows this worker references that the library can
  /// no longer supply, so the sender learns before the recipient does.
  'workers:share': (args: {
    id: UUID;
  }) => { ok: true; yaml: string; filename: string; missingFlowIds: string[] } | { ok: false; error: string };
  /// The same document, written wherever the user points the save dialog.
  /// `filePath: null` means they dismissed it — a cancel is not an error.
  'workers:shareToFile': (args: { id: UUID }) => { ok: true; filePath: string | null } | { ok: false; error: string };
  /// Save one generated file wherever the user points, instead of writing it
  /// into a project.
  ///
  /// The escape hatch for the cases where "write it into the project" has no
  /// answer: a workspace flow spans several repos and belongs to none of them,
  /// and a Jenkins job is often configured outside a repository entirely.
  /// `filePath: null` means they dismissed the dialog, which is not an error.
  'ci:saveFile': (args: { defaultName: string; contents: string }) =>
    | { ok: true; filePath: string | null }
    | { ok: false; error: string };
  /// The worker as a CI job: the share bundle plus a generated GitHub Actions
  /// workflow or Jenkinsfile. Preview only — nothing is written.
  'workers:ciDeploy': (args: { id: UUID; target: CiTarget; permissionPolicy?: WorkerCiPermissionPolicy }) =>
    | {
        ok: true;
        files: CiDeployFile[];
        steps: string[];
        notes: string[];
        warnings: string[];
        /// Standing context about the feature, identical on every plan.
        toolNotice: string;
        /// Set when there is no correct project to write into — a workspace
        /// worker. The write handler refuses too.
        block: CiDeployBlock | null;
        existing: string[];
        projectPath: string;
      }
    | { ok: false; error: string };
  /// The same files, written into the worker's project. Returns the paths
  /// written, plus which of them already existed with different content —
  /// every generated file invites hand-editing, so a second write can
  /// silently clobber one.
  'workers:ciDeployWrite': (args: { id: UUID; target: CiTarget; permissionPolicy?: WorkerCiPermissionPolicy }) =>
    | { ok: true; written: string[]; overwritten: string[] }
    | { ok: false; error: string };
  /// Read a share file: installs any flows the library is missing (never
  /// overwriting one it already has) and returns the worker to open in the
  /// hire editor. Hiring is still the user's click — this only prepares it.
  'workers:import': (args: { yaml: string }) =>
    | {
        ok: true;
        worker: PortableWorker;
        notes: WorkerImportNotes;
        summary: string;
      }
    | { ok: false; error: string };
  /// The same, from a file the user picks. `canceled` when they dismiss the
  /// dialog, which is neither a success to act on nor an error to show.
  'workers:importFromFile': () =>
    | { ok: true; canceled: true }
    | {
        ok: true;
        canceled?: false;
        worker: PortableWorker;
        notes: WorkerImportNotes;
        summary: string;
      }
    | { ok: false; error: string };
  /// Read an imported worker for the details that are about whoever shared
  /// it — the previous owner's manager, channel, repo, working hours — and
  /// return them as questions, pre-filled with anything this install already
  /// learned from an earlier import. Optional and side-effect free: skipping
  /// it hires the worker exactly as it arrived. See
  /// src/shared/flows/personalize.ts.
  'workers:personalizeScan': (args: {
    name: string;
    jobDescription: string;
    /// The worker's primary flow, so the scan sees hardcoded owner details in
    /// the steps and not only in the prose. Sent as an id the library can
    /// resolve; an unresolvable id simply scans the prose.
    flowId?: string;
  }) =>
    | { ok: true; questions: PersonalizationQuestion[]; note: string }
    | { ok: false; error: string };
  /// Fold personalization answers into the stored profile, so the next
  /// imported worker arrives with them already filled in.
  'workers:rememberProfile': (args: {
    questions: PersonalizationQuestion[];
  }) => { ok: true; profile: UserProfile };
  /// The stored profile, for pre-filling and for showing the user what this
  /// install remembers about them.
  'workers:profile': () => { ok: true; profile: UserProfile };
  /// Forget one remembered fact, or all of them when `key` is omitted.
  'workers:forgetProfile': (args: { key?: string }) => { ok: true; profile: UserProfile };
  /// One hire-drafter turn: a free-text job description in, a reviewed-not-
  /// saved contract out — plus a drafted Flow when no existing flow fit.
  /// `flowError` is set when a flow was asked for and the flow drafter
  /// failed: the contract is still reviewable, but the flow picker is empty
  /// on purpose and the review screen says why.
  /// "Ask the crew": pick the worker whose job a request is, or nobody. Only
  /// picks — the renderer shows the pick and the user sends it.
  'workers:routeErrand': (args: { ask: string }) =>
    | { ok: true; workerId: string | null; why: string; confident: boolean }
    | { ok: false; error: string };
  'workers:draftFromPrompt': (args: {
    jobDescription: string;
    /// Files the user attached to the hire (a spec, an example deliverable,
    /// a screenshot). Sent to the drafting CLI alongside the description.
    attachments?: Attachment[];
    /// The rest of a hire conversation after the job description.
    conversation?: HireMessage[];
    /// Let the drafter answer with questions instead of a contract.
    interview?: boolean;
  }) =>
    | {
        ok: true;
        contract: WorkerContract;
        summary: string;
        /// The flows the worker lands with, primary first. An entry with a
        /// `flow` is newly drafted and saves together with the worker.
        flowPlan: Array<{ flowId: string; flow?: Flow }>;
        /// The wrap-up flow, kept out of `flowPlan` because nothing routes
        /// to it. A `flow` means newly drafted, saved with the worker.
        wrapUp?: { flowId: string; flow?: Flow };
        flowError?: string;
      }
    | { ok: true; question: string; questions?: HireQuestion[] }
    | { ok: false; error: string };
  /// One revision turn across a worker's two halves: the instruction is
  /// routed to the job description (planning), the flow (execution), or
  /// both. Nothing is saved — the editor shows both proposed halves and
  /// only its Save commits them.
  'workers:reviseFromPrompt': (args: {
    jobDescription: string;
    /// The worker's saved flow, by id.
    flowId?: string;
    /// An UNSAVED ride-along flow (hire-drafted, or already AI-revised),
    /// passed whole because main can't resolve it from disk yet. Takes
    /// precedence over `flowId` — it's the freshest state of the same flow.
    flow?: Flow;
    instruction: string;
    /// Files attached to the instruction — they ride with the routing turn
    /// and with any flow edit it delegates to.
    attachments?: Attachment[];
  }) => { ok: true; jobDescription?: string; flow?: Flow; note: string } | { ok: false; error: string };

  // ── services ─────────────────────────────────────────────────────────────
  /// A workspace's services, their bindings and their live state. Cheap and
  /// side-effect free: a workspace with no services must not create anything
  /// on disk just by being looked at.
  'services:view': (workspaceId: string) => StackView;
  /// Buffered output for one service. Pulled on selection; new lines arrive
  /// on the `serviceLines` event.
  /// Every workspace that has services. The pane shows them all at once: a
  /// stack left running in another workspace is still holding ports, and
  /// having to go looking for it is how you end up with two copies of one
  /// service.
  'services:viewAll': (workspaceIds: string[]) => StackView[];
  'services:log': (args: { workspaceId: string; serviceId: string }) => string[];
  'services:clearLog': (args: { workspaceId: string; serviceId: string }) => void;
  /// Lines matching `query` across every service in these workspaces: the
  /// in-memory output, or each service's log file tail with `includeFiles`.
  'services:searchOutput': (args: {
    workspaceIds: string[];
    query: string;
    includeFiles: boolean;
    /// Applied before the per-service and total caps, so an old error is
    /// not crowded out by newer ordinary lines. Default all.
    level?: OutputLevel;
  }) => OutputMatch[];
  /// Every line a service has printed, timestamped, on disk — past the pane's
  /// cap and across restarts of the app. Handed to agents by path.
  'services:logFile': (args: { workspaceId: string; serviceId: string }) => string;
  'services:revealLogFile': (args: { workspaceId: string; serviceId: string }) => void;
  /// Distinct exceptions in a service's output, newest first — kept after the
  /// lines they came from have been trimmed.
  'services:exceptions': (args: {
    workspaceId: string;
    serviceId: string;
  }) => import('./exceptions').CaughtException[];
  /// The folder holding this service's own config — the one whose contents
  /// are injected or linked into whichever worktree it is bound to.
  'services:configDir': (args: { workspaceId: string; serviceId: string }) => string;
  /// Reveal that folder in Finder, so putting an .env or a properties file
  /// there is a drag rather than a path to memorise.
  'services:revealConfigDir': (args: { workspaceId: string; serviceId: string }) => void;
  /// Start a service and whatever it waits on. A port held by ANOTHER stack
  /// comes back as `started: false` with the lease decision, so the pane can
  /// offer taking the port, running alongside on an offset, or leaving it —
  /// never resolved silently. Pass `offset` to take one of those options.
  'services:start': (args: {
    workspaceId: string;
    serviceId: string;
    offset?: number;
    /// Skip the check for an outside holder — for a port that belongs to
    /// overcli itself, where the saved port is the thing that is wrong.
    ignoreHeld?: boolean;
  }) => { started: boolean; lease?: LeaseDecision };
  'services:stop': (args: { workspaceId: string; serviceId: string }) => void;
  'services:restart': (args: { workspaceId: string; serviceId: string }) => void;
  /// Point one service at a different checkout: stop, reproject its config,
  /// restart, re-wait for readiness. The identity, its log and its place in
  /// the graph are untouched.
  'services:rebind': (args: {
    workspaceId: string;
    serviceId: string;
    ref: string;
    path: string;
    portOffset?: number;
  }) => void;
  /// The bulk case, since several services usually share one worktree.
  /// Resolves the ids that actually moved — pinned services stay put.
  'services:rebindAll': (args: {
    workspaceId: string;
    targets: { serviceId: string; ref: string; path: string }[];
  }) => string[];
  'services:add': (args: {
    workspaceId: string;
    spec: ServiceSpec;
    binding?: Omit<ServiceBinding, 'serviceId'>;
  }) => void;
  /// Take services out of a stack, stopping any that are running. Resolves
  /// what was taken, which is what `services:restore` puts back.
  'services:removeMany': (args: { workspaceId: string; serviceIds: string[] }) => RemovedServices;
  /// Undo a removal: back in their places, bound where they were, stopped.
  'services:restore': (args: { workspaceId: string; removed: RemovedServices }) => void;
  /// What kind of thing this is — free text, because the useful grouping in
  /// one shop is meaningless in the next.
  'services:setGroup': (args: { workspaceId: string; serviceId: string; group?: string }) => void;
  /// Replace a service's own startup options. On a base, these are the shared
  /// set every copy inherits.
  'services:setOptions': (args: {
    workspaceId: string;
    serviceId: string;
    options: ServiceOption[];
  }) => void;
  /// Replace what a service runs, as argv. Takes effect on the next start.
  'services:setCommand': (args: { workspaceId: string; serviceId: string; command: string[] }) => void;
  'services:setWatch': (args: {
    workspaceId: string;
    serviceId: string;
    selfReloads: boolean;
    watch: string[];
  }) => void;
  /// Change launch mode, restarting the service immediately when it is live.
  'services:setDebug': (args: {
    workspaceId: string;
    serviceId: string;
    enabled: boolean;
    debugPort?: number;
  }) => void;
  /// What "up" means for a service, and how long it gets before the pane calls
  /// it slow. Takes effect on the next start.
  'services:setReady': (args: {
    workspaceId: string;
    serviceId: string;
    ready: ReadinessProbe;
    readyTimeoutSec?: number;
  }) => void;
  /// Whether a service runs once and exits rather than staying up.
  'services:setTask': (args: { workspaceId: string; serviceId: string; task: boolean }) => void;
  /// What a service waits for before it starts. A loop or an unknown id is
  /// dropped rather than saved.
  'services:setDeps': (args: { workspaceId: string; serviceId: string; deps: string[] }) => void;
  /// One-off tasks worth offering for the checkout a service is bound to.
  'services:taskPresets': (args: {
    workspaceId: string;
    serviceId: string;
  }) => import('./services').TaskPreset[];
  /// Readiness probes detection would consider for a service, best first,
  /// each with why. Read fresh from the checkout it is bound to.
  'services:readyCandidates': (args: {
    workspaceId: string;
    serviceId: string;
  }) => import('./services').ReadyCandidate[];
  /// A task in the same checkout as a service, optionally run before it.
  /// Resolves the new task's id.
  'services:addTask': (args: {
    workspaceId: string;
    serviceId: string;
    name: string;
    command: string[];
    subpath?: string;
    runBefore: boolean;
  }) => string | null;
  /// Another service off the same module and checkout, differing only in the
  /// options it states — one Gradle module becoming five processors that can
  /// all run at once. Resolves the new service's id.
  'services:duplicate': (args: {
    workspaceId: string;
    serviceId: string;
    name: string;
    group?: string;
    options?: ServiceOption[];
    debugPort?: number;
  }) => string | null;
  /// Why a service failed to start — deterministic rules over the output, the
  /// environment it was given and the repo, each finding carrying the evidence
  /// that produced it.
  'services:explainFailure': (args: {
    workspaceId: string;
    serviceId: string;
  }) => ServiceFinding[];
  /// Every checkout of the repo at this path. Asked of the main process
  /// because `git worktree` is not on the renderer's git allowlist, and a
  /// refusal there was indistinguishable from a repo with one checkout.
  'services:worktrees': (checkout: string) => WorktreeChoice[];
  /// Everywhere a service could run: the checkouts that exist, and the
  /// branches that do not have one yet. Two lists rather than one, because
  /// pointing at a checkout is free and checking a branch out moves a working
  /// tree somebody else may be in.
  'services:refs': (checkout: string) => {
    worktrees: WorktreeChoice[];
    branches: BranchChoice[];
    defaultBranch?: string;
  };
  /// Which of these service folders have a package.json but no node_modules —
  /// a fresh worktree, where a start would fail on missing modules. Returns
  /// the folders that need an install, as given.
  'services:needsInstall': (dirs: string[]) => string[];
  /// Check a branch out into the checkout this service is bound to. Refused on
  /// a dirty tree — discarding uncommitted work to start a service is not a
  /// trade the app makes on its own.
  'services:checkoutRef': (args: {
    workspaceId: string;
    serviceId: string;
    ref: string;
  }) => { ok: true } | { ok: false; reason: string };
  /// Ask a model why a service would not start, after the deterministic rules
  /// have had their say. Everything it is told — the command, the resolved
  /// options, the environment — is scrubbed of known credentials first.
  /// `kind: 'command'` asks instead for the start command of a service that has
  /// none, read out of its checkout and the file it was imported from.
  /// `kind: 'explain'` explains `command` — the editor's text, unsaved edits
  /// included — step by step.
  'services:askAi': (args: {
    workspaceId: string;
    serviceId: string;
    kind?: 'fix' | 'command' | 'explain';
    command?: string;
  }) =>
    /// `command` is a start command the answer proposes, when it proposes one.
    /// `run` is what to run once before starting again, in order.
    | { ok: true; backend: Backend; text: string; command?: string; run?: string[] }
    | { ok: false; error: string };
  /// Open one of those `run` steps in a terminal, in the service's folder.
  'services:runInTerminal': (args: { workspaceId: string; serviceId: string; command: string }) =>
    | { ok: true }
    | { ok: false; error: string; command?: string };
  'services:cancelAskAi': (args: { workspaceId: string; serviceId: string }) => boolean;
  /// Stop whatever is listening on a port. For the service overcli started
  /// that outlived the app, and now cannot have its port back. Never
  /// automatic: the process there might be something the user cares about.
  'services:freePort': (port: number) => { stopped: string[]; refused: string[] };
  /// Whether anything still answers on a port, and its name when it can be
  /// found — for clearing a "port taken" banner once the port is free.
  'services:portStatus': (
    port: number,
    asking?: { workspaceId: string; serviceId: string },
  ) => { open: boolean; holder?: string; holderKind?: PortHolderKind };
  /// Values shared by every service on this machine — a database user, an SQS
  /// prefix — filled into any `${NAME}` in an option or injected variable.
  /// Secrets come back without their values — see `MachineEntry`.
  'services:machineValues': () => MachineValuesView;
  'services:saveMachineValues': (entries: MachineEntry[]) => void;
  'services:deleteMachineBackup': () => void;
  /// `${NAME}`s these stacks use that are not defined, and who uses each.
  'services:machineValueNeeds': (workspaceIds: string[]) => MachineValueNeed[];
  /// Hand a machine value to exactly these services — newly chosen ones as
  /// `NAME=${NAME}` or as an option like `-Ddatabase.port=${NAME}`.
  'services:setMachineValueUsers': (args: {
    name: string;
    workspaceIds: string[];
    selected: { workspaceId: string; serviceId: string }[];
    form?: MachineValueForm;
  }) => void;
  /// Values typed identically into several services, offered as machine values.
  'services:sharedValues': (workspaceIds: string[]) => SharedValuesView;
  /// Move the chosen ones into the machine values and point the services at them.
  'services:consolidateSharedValues': (args: { workspaceIds: string[]; ids: string[] }) => {
    values: number;
    services: number;
  };
  /// What a service will actually start with, shared and own options merged.
  'services:resolvedOptions': (args: { workspaceId: string; serviceId: string }) => {
    key: string;
    value?: string;
    origin: 'shared' | 'own';
    overrides?: boolean;
  }[];
  /// Pin a service to a ref so a bulk rebind leaves it alone, or unpin it.
  'services:setPinned': (args: {
    workspaceId: string;
    serviceId: string;
    pinnedRef?: string;
  }) => void;
  /// Configuration these projects already have — IntelliJ run configurations,
  /// a VS Code launch.json, a Tiltfile, a compose file, a Procfile. Offered
  /// before detection, because a file that states the options beats a guess.
  'services:findImports': (args: {
    projects: { id: string; name: string; path: string }[];
  }) => { projectId: string; sets: ImportSet[] }[];
  /// Pick one configuration file anywhere on disk and read it. Null when the
  /// dialog was cancelled.
  'services:importFile': () => ({ file: string } & ({ set: ImportSet } | { error: string })) | null;
  /// Some or all of a stack as a file someone else can run: repos by remote,
  /// credentials as `${NAME}`, nothing that only means something here.
  'services:shareStack': (args: {
    workspaceId: string;
    name: string;
    projects: { id: string; name: string; path: string }[];
    serviceIds?: string[];
    includePins?: boolean;
  }) => SharePreview;
  /// Save a share's text where the user picks. False when they cancelled.
  'services:saveShare': (args: { text: string; name: string }) => boolean;
  /// Pick a shared stack file and read it. Null when the dialog was cancelled.
  'services:readShared': () => ({ file: string } & ({ stack: SharedStack } | { error: string })) | null;
  /// Where each of an incoming stack's repos is on this machine.
  'services:matchShared': (args: {
    stack: SharedStack;
    projects: { id: string; name: string; path: string }[];
  }) => SharedRepoMatch[];
  /// Pick a folder for a repo the match did not find. Null when cancelled.
  'services:pickFolder': (args: { title: string }) => string | null;
  /// Add an incoming stack, each repo's services bound where it was placed.
  'services:importShared': (args: {
    workspaceId: string;
    stack: SharedStack;
    places: Record<string, { projectId?: string; path: string } | undefined>;
  }) => { added: string[]; skipped: { name: string; reason: string }[] };
  /// Daemons installed on this machine rather than in a checkout — mariadb,
  /// memcached, redis — from brew, systemd or Windows services. Empty where
  /// none of those exist.
  'machine:list': () => MachineServiceListView;
  'machine:control': (args: {
    name: string;
    manager: MachineServiceView['manager'];
    action: 'start' | 'stop' | 'restart';
  }) => { ok: true } | { ok: false; reason: string };
  /// Flush a cache: `flush_all` to memcached, `FLUSHALL` to redis.
  'machine:clearCache': (args: { kind: 'redis' | 'memcached'; port: number }) =>
    | { ok: true }
    | { ok: false; reason: string };
  /// Add an imported set. Configurations of one module become a base plus a
  /// copy each carrying only its differences, and credentials in the shared
  /// set are lifted into the machine values.
  'services:import': (args: {
    workspaceId: string;
    projectId: string;
    projectPath: string;
    projectName: string;
    services: ImportedService[];
    /// The workspace's other projects, where a module named in this project's
    /// config may actually live.
    siblings?: { id: string; name: string; path: string }[];
    /// `skipped` is what could not be added, with why — nothing says which
    /// project it belongs to, or the repo it names is not in the workspace.
    /// `needsCommand` was added, bound where it lives, but nothing says how to
    /// start it.
  }) => {
    added: string[];
    lifted: string[];
    skipped: { name: string; reason: string }[];
    needsCommand: string[];
  };
  /// Propose services for a set of checkouts, with the evidence each
  /// conclusion came from. Adds nothing: a proposal the user has not seen is
  /// not a decision they have made.
  /// What a project could run, by name, without adding anything. See index.ts.
  'services:peek': (args: { path: string; name: string }) => { name: string; runner: string }[];
  'services:scan': (args: {
    projects: { id: string; name: string; path: string }[];
  }) => { projectId: string; serviceId: string; proposal: ServiceProposal }[];
  /// Work other tools dropped in `~/.overcli/inbox` — see shared/handoff.ts.
  /// The renderer decides where each one opens; main only reads the folder.
  'handoffs:list': () => InboundHandoff[];
  /// Started or dismissed: the file moves to `done/`.
  'handoffs:resolve': (id: string) => boolean;
  /// Finished runs as the work log keeps them — outlives run eviction. See
  /// main/work/workLog.ts.
  'work:log': () => WorkLogEntry[];
  /// PRs per repo from `gh pr list`, for matching work to where it landed.
  /// A repo gh can't answer for comes back as an empty list.
  'work:prs': (args: { repoPaths: string[] }) => Record<string, WorkPr[]>;
  /// Transcripts whose typed prompts contain every word of the query.
  'work:searchPrompts': (args: { query: string }) => PromptHit[];
  /// Where each branch stands in git, keyed `${repo}::${branch}`.
  /// Branches whose names carry a ticket key, across `repos`, by key.
  'work:ticketBranches': (args: { repos: string[]; keys: string[] }) => Record<string, RepoBranch[]>;
  'work:branchStatus': (args: {
    items: Array<{ repo: string; branch: string; worktreePath?: string }>;
  }) => Record<string, BranchStatus>;
  /// A run's steps read back from its transcripts — works after the run
  /// itself was evicted. See main/work/runTranscript.ts.
  'work:runTranscript': (args: { runId: string; cwd?: string }) => RunTranscript;
}

/// One local subresource of an HTML preview. Stylesheets come back as
/// text (they get inlined into a `<style>` tag, with their own imports and
/// `url()` refs already folded in); everything else comes back as a data
/// URL that can be dropped straight into the attribute it came from.
export type HtmlPreviewAsset =
  { ok: true; kind: 'css'; text: string } | { ok: true; kind: 'data'; dataUrl: string } | { ok: false; error: string };

export type HtmlPreviewAssetsResult =
  /// Keyed by the ref exactly as it appeared in the document.
  { ok: true; assets: Record<string, HtmlPreviewAsset> } | { ok: false; error: string };

/// What happened to the Tailwind pass for a React preview. `not-used` is
/// a file with no className at all; `unavailable` is a project without
/// Tailwind installed — both are normal, and neither is an error.
export interface ReactPreviewTailwind {
  status: 'compiled' | 'not-used' | 'unavailable' | 'failed' | 'skipped';
  version?: number;
  message?: string;
}

export type ReactPreviewBundleResult =
  | {
      ok: true;
      /// A self-contained IIFE: React, the component, and its imports.
      js: string;
      /// CSS the component imported directly, already bundled.
      css: string;
      tailwindCss?: string;
      tailwind: ReactPreviewTailwind;
      /// The element the bundle mounts into; the shell must provide it.
      rootElementId: string;
      /// Whether the component was compiled against the project's React or
      /// Overcli's own copy — worth surfacing, since they can differ.
      reactSource: 'project' | 'overcli';
      warnings: string[];
    }
  | {
      ok: false;
      error: string;
      details?: string[];
      hint?: 'esbuild-missing' | 'react-missing' | 'build-failed';
    };

export type ArtifactPreviewResult =
  | {
      ok: true;
      kind: 'image';
      resolvedPath: string;
      sizeBytes: number;
      mimeType: string;
      dataUrl: string;
    }
  | {
      ok: true;
      kind: 'pdf';
      resolvedPath: string;
      sizeBytes: number;
      mimeType: string;
      fileUrl: string;
      dataUrl?: string;
    }
  | {
      ok: true;
      kind: 'office';
      resolvedPath: string;
      sizeBytes: number;
      extension: string;
      family: 'document' | 'spreadsheet' | 'presentation';
      convertedPdfDataUrl?: string;
      convertedPdfSizeBytes?: number;
      /// Quick Look renders Office documents to HTML rather than PDF, so the
      /// macOS fallback fills this instead of `convertedPdfDataUrl`.
      convertedHtml?: string;
      /// The deck's own slide size, used to scale `convertedHtml` to the pane.
      slideWidth?: number;
      slideHeight?: number;
      converterPath?: string;
      converterKind?: 'libreoffice' | 'quicklook' | 'office-com';
      conversionError?: string;
    }
  | { ok: false; error: string };

export type FileInfoResult =
  | {
      ok: true;
      resolvedPath: string;
      sizeBytes: number;
      tooLarge: boolean;
      largeText: boolean;
      unsupportedBinary: boolean;
      error?: string;
    }
  /// `missing` means the path resolved to nothing on disk — usually a file
  /// the agent deleted. The file view treats that as "show me the deletion
  /// diff", not as a hard error.
  /// `outside` means the file exists at `resolvedPath` but sits outside every
  /// root the viewer reads from; the pane offers the default app and Finder.
  | { ok: false; error: string; missing?: boolean; outside?: boolean; resolvedPath?: string };

/// One row in the documents view: a single level of a folder, with the
/// modified time a file card shows. Distinct from `FileTreeEntry` (a flat
/// recursive walk for the code tree) because browsing documents is a
/// folder-at-a-time activity.
/// One entry in an everyday project's version history — a commit, named for
/// the people who will read it rather than for git.
export interface ProjectVersionFile {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface ProjectVersion {
  sha: string;
  /// ISO 8601, author date.
  at: string;
  subject: string;
  files: ProjectVersionFile[];
}

/// Who filed a document, for the documents grid's attribution line. Keyed by
/// basename; a document nobody's worker filed is simply absent.
export type FiledByMap = Record<string, { workerId: UUID; workerName: string }>;

export interface DocumentEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  mtimeMs: number;
}

export interface FileTreeEntry {
  path: string;
  sizeBytes: number;
}

/// One possible definition site for a clicked symbol. Every candidate the
/// renderer receives has already been checked against disk in
/// `symbolLookup.verifyCandidate` — the path resolves inside the project
/// root, the line exists, and the line mentions the symbol.
export interface SymbolCandidate {
  /// Project-relative, for display.
  path: string;
  /// Absolute, for `openFile`.
  absolutePath: string;
  /// 1-based.
  line: number;
  /// The matched source line, trimmed — lets the picker show what it found
  /// without a second read.
  snippet: string;
  /// Which tier produced it: `grep` is the free ripgrep pre-filter,
  /// `model` a fast-model query.
  source: 'grep' | 'model';
}

export type SymbolLookupResult =
  | {
      ok: true;
      /// Most likely first. A single candidate means jump straight there;
      /// several means show a picker.
      candidates: SymbolCandidate[];
      via: 'grep' | 'model' | 'cache';
      /// Set when `via` is `model` — which rung of the ladder answered.
      model?: string;
      /// The grep tier answered but couldn't pick a winner, so a model
      /// could still narrow it down. The picker turns this into a "Refine"
      /// action (`symbols:refineDefinition`) rather than spending a model
      /// call the user didn't ask for — grep answers in ~20ms and the model
      /// tier costs seconds.
      refinable?: boolean;
    }
  | { ok: false; error: string };

export type ProjectPreviewHintsResult =
  | {
      ok: true;
      rootPath: string;
      packageManager: 'npm' | 'pnpm' | 'yarn';
      commands: ProjectPreviewCommand[];
    }
  | { ok: false; error: string };

export interface ProjectPreviewCommand {
  id: string;
  label: string;
  command: string;
  kind: 'dev' | 'storybook' | 'preview' | 'test';
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface SilentLogEntry {
  timestamp: number;
  level: LogLevel;
  scope: string;
  message: string;
  stack?: string;
}

export interface DailyBackendBucket {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  linesAdded: number;
  linesDeleted: number;
}

export interface DailyBucket {
  /// YYYY-MM-DD key in local time. Days with no activity are still
  /// present with zero counts so the chart has continuous x-axis data.
  day: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  linesAdded: number;
  linesDeleted: number;
  /// Per-backend breakdown so the chart can render stacked bars. Keys
  /// match the `Backend` type. Missing keys = zero for that backend.
  byBackend?: Partial<Record<Backend, DailyBackendBucket>>;
}

export interface StatsReport {
  generatedAt: number;
  totalSessions: number;
  totalTurns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheRead: number;
  totalCacheCreation: number;
  totalLinesAdded: number;
  totalLinesDeleted: number;
  byBackend: BackendStats[];
  byProject: ProjectStats[];
  /// `byProject` rolled up: worktrees folded into their repo, coordinator
  /// roots folded into the flow that made them.
  projectGroups: ProjectGroupStats[];
  byModel: Array<{
    model: string;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cacheRead: number;
    cacheCreation: number;
  }>;
  byTier: TierStats[];
  quotas: BackendQuota[];
  flowImpact: FlowImpactStats;
  /// Last 365 days of activity for the stats-page chart, merged from the
  /// persisted daily snapshots so days whose transcripts have since been
  /// pruned are still in here.
  daily: DailyBucket[];
  /// Claude activity over the trailing 8 hours, for "where did my limit
  /// go". Weighted by estimated API cost, not raw tokens — a cache read
  /// costs a tenth of fresh input, so raw counts blame the wrong session.
  recent: RecentUsage;
}

export interface RecentUsage {
  start: number;
  end: number;
  bucketMs: number;
  buckets: RecentBucket[];
  /// Sorted by estimated cost, heaviest first.
  sessions: RecentSession[];
  /// Single replies, costliest first.
  heaviestTurns: RecentTurn[];
  byType: {
    input: RecentTypeTotal;
    output: RecentTypeTotal;
    cacheRead: RecentTypeTotal;
    cacheWrite: RecentTypeTotal;
  };
  /// Claude's 5h session window, when `/usage` gave us a reset time that
  /// overlaps this range. Absent rather than guessed otherwise.
  limitWindow?: { start: number; resetsAt: number; usedPercent: number };
  /// What tool results cost to carry in context, costliest first. MCP tools
  /// are grouped by server.
  byTool: RecentToolUse[];
  /// At most a few changes worth making, biggest estimated saving first.
  recommendations: RecentRecommendation[];
  /// The prompt every reply re-sends before any tool runs — system prompt
  /// plus tool definitions, MCP servers' included.
  overhead: { tokensPerReply: number; costUSD: number };
}

/// `impactUSD` is a rough figure: what acting on it would have saved over
/// the range, or for a chatty tool what carrying its results cost.
export type RecentRecommendation =
  | {
      /// A large fixed prompt in a session that barely uses MCP.
      kind: 'mcp-overhead';
      sessionId: string;
      impactUSD: number;
      baselineTokens: number;
      mcpCalls: number;
      turns: number;
      /// Light enough work that Turbo's lower effort won't cost anything.
      suggestTurbo: boolean;
    }
  | {
      /// A big, never-compacted conversation re-read on every reply.
      kind: 'long-session';
      sessionId: string;
      impactUSD: number;
      avgContextTokens: number;
      /// Roughly what it would carry once compacted.
      compactedTokens: number;
      turns: number;
    }
  | {
      /// One tool whose results took a big share, or came back huge.
      kind: 'chatty-tool';
      /// The session that paid most for it.
      sessionId: string;
      impactUSD: number;
      tool: string;
      mcp: boolean;
      calls: number;
      resultTokens: number;
      largestResult: number;
    };

export interface RecentToolUse {
  /// The tool, or for MCP the server ("Atlassian Rovo").
  name: string;
  mcp: boolean;
  calls: number;
  /// Estimated tokens the results put into context.
  resultTokens: number;
  largestResult: number;
  /// Writing the results into the cache, plus re-reading them on every
  /// later reply until the conversation compacts.
  costUSD: number;
  /// For an MCP server, its tools by calls, e.g. ["getConfluencePage ×4"].
  tools?: string[];
}

export interface RecentBucket {
  start: number;
  costUSD: number;
  tokens: number;
  /// Estimated cost per session id within the bucket.
  bySession: Record<string, number>;
}

export interface RecentTypeTotal {
  tokens: number;
  costUSD: number;
}

export interface RecentSession {
  /// Claude session id — the transcript file name, and `Conversation.sessionId`.
  id: string;
  title?: string;
  projectPath: string;
  /// The project or workspace this session belongs to, by name — for a
  /// worker's run, the project it was launched from rather than its
  /// throwaway run folder.
  context?: string;
  models: string[];
  /// Replies on the main thread (subagent replies are in the totals but not here).
  turns: number;
  subagents: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUSD: number;
  /// Mean prompt size per main-thread reply — what each reply re-sends.
  avgContextTokens: number;
  /// Smallest prompt the main thread sent — the system prompt and tool
  /// definitions every reply carries regardless of the conversation.
  baselineTokens: number;
  firstTs: number;
  lastTs: number;
}

export interface RecentTurn {
  ts: number;
  sessionId: string;
  model: string;
  isSubagent: boolean;
  tokens: number;
  costUSD: number;
  /// Tool calls in the reply, e.g. ["Task ×6", "Read"].
  tools: string[];
}

export type ModelTier = 'frontier' | 'thinking' | 'standard' | 'fast' | 'local';

export interface TierStats {
  tier: ModelTier;
  models: string[];
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreation: number;
}

export interface FlowImpactStats {
  totalRuns: number;
  completedRuns: number;
  totalTurns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUSD: number;
  totalWallClockMs: number;
  byFlow: FlowImpactRow[];
}

export interface FlowImpactRow {
  flowId: string;
  flowName: string;
  runs: number;
  completedRuns: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUSD: number;
  wallClockMs: number;
  lastRunAt: number;
}

export interface QuotaWindow {
  label: string;
  /// Real percentage when the CLI reports one; null when we can only
  /// count tokens ourselves.
  usedPercent: number | null;
  windowMinutes: number;
  /// Epoch ms when the window resets, when the CLI tells us.
  resetsAt: number | null;
  /// Pre-formatted reset text for CLIs that print a human string with no
  /// year (claude's `/usage`), where reconstructing an epoch would be
  /// guesswork. Shown verbatim when present.
  resetsLabel?: string;
  tokens: number;
}

export interface BackendQuota {
  backend: Backend;
  /// 'reported' = read from the CLI's own rate-limit payload.
  /// 'inferred' = counted from transcripts by us.
  source: 'reported' | 'inferred';
  /// True when `source` is 'reported' but the snapshot is old enough that the
  /// percentages may have moved since.
  stale?: boolean;
  planType?: string;
  /// Epoch ms the reported snapshot was written. 0 when inferred.
  capturedAt: number;
  windows: QuotaWindow[];
}

export interface BackendStats {
  backend: Backend;
  sessions: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  tokensLast5h: number;
  tokensLast24h: number;
  tokensLast7d: number;
  sessionsToday: number;
  lastActive?: number;
  linesAdded: number;
  linesDeleted: number;
}

export type ProjectGroupKind = 'repo' | 'worktree' | 'workspace' | 'flow' | 'other';

export interface ProjectGroupStats {
  id: string;
  name: string;
  kind: ProjectGroupKind;
  sessions: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreation: number;
  linesAdded: number;
  linesDeleted: number;
  children: ProjectStats[];
}

export interface ProjectStats {
  id: string;
  name: string;
  sessions: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreation: number;
  linesAdded: number;
  linesDeleted: number;
  /// Rollup bucket this row belongs to. Rows sharing a groupId are one
  /// line in the stats table — a repo and all of its worktrees, or every
  /// run of one flow.
  groupId: string;
  groupName: string;
  groupKind: ProjectGroupKind;
  /// Label for this row inside its group (worktree name, run id). Empty
  /// when the group has only this row.
  leafName: string;
}

/// Main → renderer push events. The runner emits stream events here as they
/// come off the CLI's stdout. Events are tagged with the conversationId so
/// the renderer can route them to the right pane.
/// Menu items that the renderer has to carry out. Kept as a named union so
/// adding an item to the Help menu without teaching App what it means is a
/// type error rather than a menu entry that silently does nothing.
export type MenuCommand =
  | 'newConversation'
  | 'newConversationInWorkspace'
  | 'newConversationInScratch'
  | 'newConversationChoosePlace'
  | 'openFile'
  | 'openFolder'
  | 'setup'
  | 'basics'
  | 'guide'
  | 'shortcuts'
  | 'whatsNew'
  | 'about'
  | 'settings'
  | 'closeTab';

/// What the terminal asks a model for: see main/terminalAssist.ts.
export type TerminalAssistRequest = { shell: string; folder: string } & (
  | { kind: 'describe'; request: string }
  | { kind: 'fix'; command: string; output: string; exitCode: number }
);

/// `command` is null when the answer is that no command would help.
export type TerminalAssistAnswer = { ok: true; command: string | null; why: string } | { ok: false; error: string };

/// One shell in the terminal drawer, as main reports it.
export interface TerminalSession {
  id: string;
  cwd: string;
  /// The shell's name (`zsh`, `bash`, `powershell`), for the tab.
  shell: string;
  pid: number;
  /// Null while the shell is running.
  exitCode: number | null;
  /// Set when the shell marks where each command starts and ends: the key its
  /// marks carry. See main/shellIntegration.ts.
  markKey?: string;
  /// Showing in its own window rather than the drawer.
  poppedOut?: boolean;
}

/// What Settings shows about the Slack bridge. Never carries a token.
export interface SlackStatus {
  enabled: boolean;
  connected: boolean;
  team?: string;
  error?: string;
  /// Questions and approvals DMed and still waiting on a manager.
  openThreads: number;
  botConfigured: boolean;
  appConfigured: boolean;
  /// Set from the environment, so the UI cannot change it.
  botFromEnv: boolean;
  appFromEnv: boolean;
}

export type MainToRendererEvent =
  | { type: 'slackStatus'; status: SlackStatus }
  /// How a pairing sign-in to the org server ended.
  /// The org servers changed in main (signed in, out, removed, switched):
  /// the renderer's copy of these settings follows.
  | { type: 'orgServers'; servers: OrgServerEntry[]; defaultId?: string; orgServerUrl?: string }
  /// A chat wants to change something on an org server: ask the person
  /// (OrgChangeDialog), answering with org:answerChange. `done`: it was
  /// settled another way (timed out); close it.
  | { type: 'orgChangeRequest'; id: string; chat?: string; org?: string; name?: string; args?: unknown; done?: boolean }
  /// `orgServerUrl` on success: main saved it, the renderer's copy follows.
  | { type: 'orgSignIn'; outcome: 'signedIn' | 'denied' | 'expired' | 'failed'; org?: string; name?: string; error?: string; orgServerUrl?: string }
  | { type: 'terminalData'; id: string; data: string }
  | { type: 'terminalExit'; id: string; exitCode: number }
  /// Main started a drawer shell on its own (a login, an install): show it.
  | { type: 'terminalOpened'; session: TerminalSession }
  /// A shell moved into its own window (`out`) or back to the drawer.
  | { type: 'terminalPoppedOut'; id: string; out: boolean }
  /// An explorer moved into its own window (`out`) or back. Coming back, it
  /// carries the tabs that were open in the window.
  | { type: 'explorerPoppedOut'; root: string; out: boolean; tabs?: PersistedScopeTabs }
  /// A conversation moved into its own window (`out`) or back.
  | { type: 'conversationPoppedOut'; id: UUID; out: boolean }
  /// To the main window: changes a conversation window made, to apply and save.
  | { type: 'conversationChangesFromWindow'; changes: ConversationChange[] }
  /// To a conversation window: its conversation as the main window last saved it.
  | { type: 'conversationSynced'; conversation: Conversation }
  /// The status pill's copy of what's going on (see shared/statusSurface.ts).
  /// Sent to the pill window only.
  | { type: 'statusSummary'; summary: StatusSummary | null }
  /// The pill's switches changed (its own right-click menu, the tray,
  /// Settings). Sent to the pill window only.
  | { type: 'statusPrefs'; prefs: StatusSurfacePrefs }
  /// Which corner the pill hangs from, so its card stays pinned there while
  /// the window around it grows and shrinks. Sent to the pill window only.
  | { type: 'statusAnchor'; x: 'left' | 'center' | 'right'; bottom: boolean }
  /// Something the pill or the menu-bar item asked for, carried out by the
  /// main window (see renderer/statusFeed.ts). Sent to the main window only.
  | { type: 'statusAction'; action: StatusAction }
  | {
      /// Live text from an in-flight document rewrite. The rewrite runs on
      /// the hidden one-shot transport, which has no conversation to stream
      /// into — without this the editor sits unchanged behind a spinner for
      /// the whole turn, which is the one place this app stops showing its
      /// work.
      type: 'documentRevise';
      requestId: string;
      text: string;
    }
  | {
      type: 'stream';
      conversationId: UUID;
      events: StreamEvent[];
    }
  | {
      type: 'running';
      conversationId: UUID;
      isRunning: boolean;
      activityLabel?: string;
    }
  | {
      type: 'error';
      conversationId: UUID;
      message: string;
    }
  | {
      type: 'sessionConfigured';
      conversationId: UUID;
      sessionId: string;
      rolloutPath?: string;
    }
  | {
      // Surfaces a captured reviewer session id (per backend) so the
      // renderer can persist it on the conversation under
      // `reviewerSessionIds[reviewBackend]`. The next time a review
      // fires for the same backend (this conversation, even after an
      // app restart), it gets passed back via runner:send so the
      // reviewer resumes its warm thread instead of cold-starting.
      // Today only `claude` ever fires this; the keyed shape keeps
      // room for codex/other backends to join later.
      type: 'reviewerSessionConfigured';
      conversationId: UUID;
      reviewBackend: Backend;
      sessionId: string;
    }
  | {
      type: 'codexRuntimeMode';
      conversationId: UUID;
      mode: 'proto' | 'exec' | 'app-server';
      sandbox: string;
      approval: string;
    }
  | {
      /// Notifies the renderer that overcli just fed a synthetic
      /// collab pingPrompt to the primary CLI. The renderer adds the
      /// hash to `Conversation.syntheticPrompts` and persists, so
      /// history replay can skip it instead of rendering the wrapped
      /// reviewer feedback as a misattributed user bubble.
      type: 'syntheticPrompt';
      conversationId: UUID;
      hash: string;
    }
  | {
      type: 'ollamaPull';
      event: OllamaPullEvent;
    }
  | {
      type: 'ollamaServerLog';
      line: OllamaServerLogLine;
    }
  | {
      type: 'ollamaServerStatus';
      status: OllamaServerStatus;
    }
  | {
      /// Flow run state transition — emitted whenever a run advances
      /// (step started/completed, paused, aborted, finished). The
      /// renderer's flowsStore reacts by patching its in-memory copy
      /// of the run; the active flow run pane re-renders.
      type: 'flowRunUpdate';
      run: FlowRun;
    }
  | {
      /// A step produced a named artifact. Bundled separately from the
      /// run update for fine-grained UI invalidation (the artifact panel
      /// updates without rebuilding the whole step list).
      type: 'flowArtifactProduced';
      runId: UUID;
      artifact: FlowArtifact;
    }
  | {
      /// A run was deleted from main. Renderer evicts it from its
      /// in-memory map so the library doesn't keep showing a ghost.
      type: 'flowRunDeleted';
      runId: UUID;
    }
  | {
      /// Progress of a flow launch's worktree preparation, before the run
      /// exists. Worktree checkout can take a few seconds (more for a
      /// multi-repo workspace), so the launching pane shows this under its
      /// spinner instead of a blank wait. Keyed by the launch target's
      /// `projectPath` (a pane guards its own in-flight launch, so two
      /// concurrent launches to the same target don't happen).
      type: 'flowLaunchProgress';
      projectPath: string;
      completed: number;
      total: number;
      message: string;
    }
  | {
      /// Progress of a Clean up worktree scan. Inspecting a
      /// candidate means a `git status` walk plus a `du` over the tree, so a
      /// large install spends a minute or more here — the pane shows this
      /// rather than an unmoving spinner. `total` is the number of candidates
      /// left after live/foreign worktrees are ruled out, not every worktree
      /// found.
      type: 'worktreeScanProgress';
      completed: number;
      total: number;
    }
  | {
      /// The user picked something from the native application menu. The
      /// menu can't open a sheet or start a conversation by itself — those
      /// live in the renderer — so every item that isn't a plain `role`
      /// arrives here and App routes it. Immediate, never batched: a menu
      /// click is a one-off, not part of a stream burst.
      type: 'menuCommand';
      command: MenuCommand;
      /// Which workspace, for `newConversationInWorkspace`.
      workspaceId?: UUID;
    }
  | {
      /// Interface size changed from the keyboard or the View menu, which
      /// main persists itself. Sent so the renderer's copy of the settings
      /// follows — its next save writes the whole object back.
      type: 'uiScaleChanged';
      uiScale: number;
    }
  | {
      /// Something changed under a watched explorer root (see
      /// `fs:watchTree`). Debounced in main and already filtered against the
      /// tree's skip list, so a tree seeing this should just relist itself.
      /// `root` is the resolved path returned by `fs:watchTree`.
      type: 'fileTreeChanged';
      root: string;
      /// Paths changed under root; absent means refresh the entire tree.
      changedPaths?: string[];
    }
  | {
      /// An orchestration (batch) changed — an item launched, a child run
      /// finished and the next pumped, or the batch completed. The
      /// renderer's orchestratorStore replaces its copy. Coarse-grained on
      /// purpose: a batch is small (a handful of items) so whole-record
      /// updates are cheap and keep the ledger trivially consistent.
      type: 'orchestrationUpdate';
      orchestration: Orchestration;
    }
  | {
      /// An orchestration record was deleted from main.
      type: 'orchestrationDeleted';
      id: UUID;
    }
  | {
      /// A schedule changed — saved, toggled, fired, or its run finished.
      /// Whole-record like `orchestrationUpdate`: a schedule is tiny and the
      /// consistency is worth more than the diffing. `nextFireAt` rides along
      /// because it's derived in main from the trigger and the last firing,
      /// and recomputing it in the renderer would let the two disagree.
      type: 'scheduleUpdate';
      schedule: Schedule;
      nextFireAt: number | null;
    }
  | {
      /// A schedule was deleted from main.
      type: 'scheduleDeleted';
      id: UUID;
    }
  | {
      /// A worker changed — hired, edited, promoted/demoted, toggled, worked
      /// a shift, or a verdict landed in its journal. Whole-record like
      /// `scheduleUpdate`; `nextShiftAt` and the scorecard ride along because
      /// both are derived in main (from the cadence and the journal) and
      /// recomputing them in the renderer would let the two disagree.
      type: 'workerUpdate';
      worker: Worker;
      nextShiftAt: number | null;
      scorecard: WorkerScorecard;
    }
  | {
      /// A team was created or edited.
      type: 'teamUpdate';
      team: Team;
    }
  | {
      type: 'teamDeleted';
      id: UUID;
    }
  | {
      /// A team task changed — planned, a stage moved, a piece landed.
      /// Whole-record, like `orchestrationUpdate`.
      type: 'teamTaskUpdate';
      task: TeamTask;
    }
  | {
      type: 'teamTaskDeleted';
      id: UUID;
    }
  | {
      /// The coordinator's turn as it streams: what it has written so far,
      /// so the desk can show work instead of a static "writing…". Not
      /// persisted — a restart reruns the turn. `stage` null is planning.
      type: 'teamTaskProgress';
      taskId: UUID;
      /// A stage index, null for planning, or 'room' for a turn in the
      /// team's room after the pack.
      stage: number | null | 'room';
      /// The tail of the text so far, bounded.
      tail: string;
      /// Characters written so far, for a running count.
      chars: number;
    }
  | {
      /// A worker was fired (deleted) from main.
      type: 'workerDeleted';
      id: UUID;
    }
  | {
      /// The pool, or anything that changes who it reaches: a reorder, a cap
      /// edit, a pause, a hire, a firing, or a run whose cost just landed.
      ///
      /// One event carrying the WHOLE allocation rather than a funding field
      /// on `workerUpdate`, because funding is not a property of a worker —
      /// one worker spending a dollar changes what every worker below it may
      /// draw, and N per-worker events would render a roster that briefly
      /// doesn't add up.
      type: 'treasuryUpdate';
      treasury: Treasury;
      allocation: TreasuryAllocation;
    }
  | {
      /// Live progress of the in-flight producer turn — the running
      /// assistant text and the tools it has invoked so far. Lets the
      /// Orchestrator's Ask pane stream the investigation like the chat
      /// interface instead of showing a blank spinner. Only one producer
      /// turn runs at a time. `workerId` is set when the turn is a worker's
      /// shift-planning pass — those stream to the Workers pane instead of
      /// the Ask pane.
      type: 'orchestrationProducerProgress';
      text: string;
      tools: string[];
      workerId?: UUID;
    }
  | {
      /// The dated handoffs still waiting to go out, whole list, soonest
      /// first. Sent whenever one is held, sent, cancelled or dropped.
      type: 'workerHandoffs';
      handoffs: HeldHandoff[];
    }
  | {
      /// The crew went away, came back, or moved its return date.
      type: 'workersAway';
      away: WorkersAway | null;
    }
  | {
      /// A worker's shift lifecycle: `active: true` when the planning turn
      /// starts (the row shows "working a shift"), `false` when the shift
      /// settles either way. The streaming text/tools ride on
      /// `orchestrationProducerProgress` with the same `workerId`.
      type: 'workerShiftProgress';
      workerId: UUID;
      active: boolean;
      /// Which entry point is running. Both a cadence shift and a typed errand
      /// stream through this event, and telling the user "working a shift"
      /// while they watch their own errand plan is simply wrong — main knows
      /// which it is, so it says so rather than making the UI guess.
      task?: 'shift' | 'errand';
      /// Whether this turn resumed the desk conversation rather than opening
      /// cold. Same reasoning as `task`: main knows, so it says so. The UI
      /// tells you "picking up where you left off" only when that is true,
      /// and a stored session for today is not enough to know it.
      warm?: boolean;
    }
  /// Auto-updater lifecycle (see src/main/updater.ts). Not tied to a
  /// conversation — consumed by the global UpdateToast.
  | {
      /// A service changed state — spawned, became ready, exited, failed. The
      /// pane keeps no state machine of its own; this is the whole story.
      type: 'serviceStatus';
      workspaceId: string;
      runtime: ServiceRuntime;
    }
  | {
      /// A batch of service output lines, stdout and stderr interleaved as
      /// they actually arrived.
      type: 'serviceLines';
      workspaceId: string;
      serviceId: string;
      lines: string[];
    }
  | {
      /// A service was pointed at a different checkout. Carried separately
      /// from `serviceStatus` so the log can show a marker where the binding
      /// changed — which is what makes "this broke when I switched branches"
      /// visible rather than remembered.
      type: 'serviceRebound';
      workspaceId: string;
      serviceId: string;
      from: string;
      to: string;
    }
  | { type: 'update:available'; payload: { version: string } }
  | { type: 'update:progress'; payload: { percent: number } }
  | { type: 'update:downloaded'; payload: { version: string } }
  | {
      /// The inbox folder changed. The whole pending list, oldest first —
      /// it is a handful of small records, so replacing beats patching.
      type: 'handoffsChanged';
      handoffs: InboundHandoff[];
    };

export const DEFAULT_SETTINGS: AppSettings = {
  backendPaths: {},
  backendDefaultModels: {},
  flowModelDefaults: {},
  disabledBackends: {},
  defaultPermissionMode: 'auto',
  permissionDefaultsVersion: 2,
  defaultEffort: '',
  backendDefaultEfforts: {},
  agentBranchPrefix: 'agent/',
  showCost: false,
  sandboxFlowWrites: true,
  servicesEnabled: false,
  servicesStopOnQuit: true,
  defaultShowToolActivity: false,
  autoDowngrade: true,
  theme: 'system',
  uiScale: 1,
  sidebarWidth: 260,
  editorPaneWidth: 540,
  explorerTreeWidth: 280,
  servicesListWidth: 480,
  sidebarLayout: 'projects',
  showActiveSidebarSection: true,
  showDebug: false,
  cleanup: { ...DEFAULT_CLEANUP_RULES },
  claudeTransport: 'cli',
  claudeMcpDebug: false,
  claudeArtifacts: false,
  claudeChrome: false,
  starredFlows: [],
  defaultFlowRunIn: 'worktree',
  flowRegistries: [
    {
      id: 'official',
      name: 'Official',
      indexUrl: 'https://raw.githubusercontent.com/overcodelions/overcli-flow-registry/main/index.json',
    },
  ],
  installedRegistryFlows: [],
  updateChannel: 'stable',
  idleSessionTimeoutMinutes: 30,
  autoNameConversations: true,
};

/// An org server the desktop app started on this Mac ("Try it on this Mac").
export interface LocalOrgServerStatus {
  running: boolean;
  starting: boolean;
  /// Its console, e.g. http://127.0.0.1:7420.
  url: string | null;
  /// The one-time link that signs in the first admin, until it has been used.
  firstAdminLink: string | null;
  stateDir: string;
  error: string | null;
  log: string[];
}

/// A process on the list: how many items are live, and at which stage.
export type ProcessSummary = ProcessDef & { active: number; byStage: number[]; canSteer: boolean };

/// An item as the board shows it to one person (see ProcessService.view).
export interface ProcessItemView extends ProcessItem {
  stageName: string;
  /// The viewer may approve, send back or stop it here.
  canDecide: boolean;
  /// The viewer owns the process: stop, move, start again.
  canSteer: boolean;
  /// It waits on the viewer: a decision, or their team's or worker's
  /// questions, plan, pack or paused run.
  yourTurn: boolean;
  /// Who it waits on, when it waits on someone.
  waitsOn?: string;
}

export type ProcessItemAction = 'approve' | 'sendBack' | 'stop' | 'retry' | 'move' | 'note' | 'startNow';
