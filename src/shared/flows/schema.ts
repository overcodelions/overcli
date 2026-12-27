// Flow definitions and runtime state. Flows are an alternate session-entry
// primitive: instead of picking a single backend/model/permission combo for a
// conversation, a Flow defines a sequence of LLM steps with per-step model +
// tools + role, optional rebound critique, and artifact handoff. Premium
// models plan/review, local Ollama models build/test.
//
// A Flow lives on disk as YAML (round-tripped via ./yaml.ts). A FlowRun is the
// in-memory + persisted state of one execution of a Flow; each step backs onto
// a real (hidden) Conversation so the existing runner/reviewer/stream UI just
// works.

import { isSamePath } from '../pathScope';
import type { Backend, ModelUsage, PermissionMode, PersonaKey, UUID } from '../types';
import type { StepEffort } from '../effort';
import type { RunChange } from './runChanges';

/// Built-in role presets surface as a friendly picker in the builder UI and
/// resolve to default system prompts at run time (see ./roles.ts). `'custom'`
/// means the user typed their own prompt; the preset name no longer applies.
export type FlowRolePreset =
  | 'planner'
  | 'implementer'
  | 'plan-reviewer'
  | 'reviewer'
  | 'test-writer'
  | 'researcher'
  | 'shipper'
  | 'technical-writer'
  | 'editor'
  | 'debugger'
  | 'code-reader'
  | 'code-reviewer'
  | 'security-reviewer'
  | 'adversarial-reviewer'
  | 'custom';

/// Backend + model selection. Models are strings here on purpose so the
/// schema doesn't need a migration every time a new model ships — the
/// builder UI picks from a live registry.
export interface FlowModelRef {
  backend: Backend;
  model: string;
}

/// A participant in the flow — the conceptual "Primary" / "Worker" /
/// "Reviewer" roles users actually think in, decoupled from any
/// particular step. Each participant gets ONE persistent conversation
/// across all steps it owns, so memory + context carry forward naturally
/// (the planner remembers its plan when it later reviews the diff). The
/// user can switch to any participant's tab in the run UI and chat with
/// it directly ("hijack").
export interface FlowParticipant {
  /// Stable id referenced by `step.participantId`. Lowercase slug.
  id: string;
  /// Friendly name shown in tabs and the builder ("Primary", "Worker").
  name: string;
  backend: Backend;
  model: string;
  /// Conceptual role — drives default coloring in the UI and ordering of
  /// tabs. 'custom' means none of the above; arbitrary participant.
  kind?: 'primary' | 'worker' | 'reviewer' | 'custom';
}

/// Standard participant id every auto-migrated old flow uses for the
/// first synthesized participant. Stable so re-saves produce the same
/// YAML round-trip.
export const DEFAULT_PARTICIPANT_ID = 'primary' as const;

/// Per-step rebound config. Maps onto the existing ReviewerManager: the
/// `critic` model is what overcli already calls "reviewBackend/reviewModel",
/// and `mode` mirrors the existing review/collab modes.
///
/// `maxIters` caps how many rounds the critic gets before the step has to
/// move on — but ONLY in `collab` mode, where it becomes the runner's
/// `collabMaxTurns`. In `review` mode the round count is fixed by the
/// runner: round 1 always, round 2 only if the step actually changed code,
/// never a round 3. So a text-producing step (design, research) that wants
/// real back-and-forth needs `mode: collab`; in `review` mode it gets a
/// single verdict and `maxIters` is ignored.
export interface FlowReboundConfig {
  critic: FlowModelRef;
  mode: 'review' | 'collab';
  maxIters: number;
  persona?: PersonaKey;
}

/// What to do when a step fails (hard error or rebound exhausted without an
/// approval). `pause` (default) leaves the run paused so the user can decide;
/// `goto` re-runs a named earlier step up to `maxRetries` times; `abort`
/// terminates the run.
export type FlowFailureAction =
  | { action: 'pause' }
  | { action: 'goto'; target: string; maxRetries: number }
  | { action: 'abort' };

export interface FlowStep {
  /// Stable id used in `inputs` references and `on_fail.target`. Slug-like.
  id: string;
  /// Which participant runs this step. After migration this is the
  /// authoritative model assignment; `model` below is retained on the
  /// type for the legacy code path that wrote step-level model directly
  /// before participants existed. The loader synthesizes participants
  /// when only `model` is present so both forms read cleanly.
  participantId: string;
  /// LEGACY. Old-format flows specify the model per step; the loader
  /// synthesizes a participant for each unique backend+model and points
  /// `participantId` at it. Kept on the type so existing flow files
  /// round-trip without losing data. New flows should leave this empty
  /// and rely on `participantId`.
  model?: FlowModelRef;
  role: FlowRolePreset;
  /// When set, overrides the preset prompt. Setting this from the builder
  /// flips `role` to `'custom'`.
  systemPromptOverride?: string;
  /// Refs to artifact names produced by earlier steps, or the sentinel
  /// `'user_prompt'` for the run's input. Order-preserving — the runtime
  /// concatenates them into the step's user message in this order.
  inputs: string[];
  /// Tool ids the step is allowed to call. Surfaces in the picker as
  /// checkboxes; the runtime translates to backend-specific flags.
  tools: string[];
  /// Permission mode the step's underlying conversation should run in.
  /// Defaults applied by the runtime if absent — typically `acceptEdits`
  /// for steps with write/bash tools, `default` otherwise.
  permissionMode?: PermissionMode;
  /// Trade depth for latency on this step: `--effort low` and no MCP
  /// servers. Absent falls back to the global `turboMode` setting, so a
  /// flow can opt individual steps in (or leave scaffolding steps fast and
  /// review steps deep) without touching the app-wide toggle.
  turbo?: boolean;
  /// Reasoning effort for this step, on backends that take one (claude,
  /// codex). On the step rather than the model, so one model can plan at
  /// `high` and write up at `low`. Absent is Auto: the CLI decides. `turbo`
  /// wins over it, since turbo always runs at low.
  effort?: StepEffort;
  /// What kind of side effect this step is allowed to produce. `local`
  /// covers edits and commands inside the run's cwd; `external` covers
  /// pushes, deploys, messages, tickets, PRs, and other writes outside it.
  /// Worker-owned runs automatically pause before every external step.
  /// Optional for compatibility with older flow files; the runtime applies
  /// a conservative legacy inference when it is absent.
  effect?: 'local' | 'external';
  /// Whether this step's output is an approval verdict that gates the rest
  /// of the flow. Built-in reviewer roles gate automatically. Custom roles
  /// should set this explicitly so action/delivery prose that merely mentions
  /// an earlier approval cannot be mistaken for a reviewer.
  verdictGate?: boolean;
  rebound?: FlowReboundConfig;
  onFail?: FlowFailureAction;
  /// When true, the runtime pauses BEFORE entering this step. The just-
  /// finished prior step's conversation remains live and resumable — the
  /// user can keep chatting with it (ask follow-ups, redirect, give more
  /// context) just like a normal conversation. On `continue`, the prior
  /// step's artifact is re-extracted from the latest assistant message so
  /// any changes made via conversation propagate forward. The first step
  /// ignores this (no prior conversation to converse with).
  pauseBefore?: boolean;
  /// Skip this step when the run has changed nothing in its repo but notes
  /// (Markdown, plain text other than files a build reads, see `isNoteFile`)
  /// — a check of code that was never written. Runs it whenever the change
  /// can't be measured. YAML `only_if_changed`; set on a team piece's check
  /// (see `teamPieceFlow`).
  onlyIfChanged?: boolean;
  /// Colleagues this step may hand work to, by name. On a worker-owned run,
  /// `<handoff to="Name">` blocks in THIS step's output are sent to them as
  /// errands when the run finishes. Opt-in and named, because a step's
  /// output quotes outside content: on any other step, or to anyone not
  /// listed, a handoff block is just text.
  handsOff?: string[];
  /// Name of the artifact this step produces (e.g. `'plan.md'`, `'diff'`,
  /// `'review.md'`, `'pr_url'`). Referenced by later steps' `inputs`.
  output: string;
}

/// A flow definition. Round-trips to/from YAML via ./yaml.ts.
export interface Flow {
  /// Stable id — typically the file basename without `.yaml`.
  id: string;
  name: string;
  description?: string;
  /// What feeds the run's `user_prompt` artifact. v1 only supports the
  /// literal `'user_prompt'` (a free-text input collected at launch). Future
  /// values can be `jira:<ticket>`, `file:<path>`, etc.
  input: 'user_prompt';
  /// Optional text prefilled into the launch composer when this flow is
  /// run. Users can edit it before launching. Round-trips to YAML as
  /// `default_prompt`. Absent when the flow has no canned prompt.
  defaultPrompt?: string;
  /// Declared participants for the flow. Steps reference these by id.
  /// Every flow has at least one participant after load; the loader
  /// synthesizes them from per-step models for old-format flows.
  participants: FlowParticipant[];
  steps: FlowStep[];
  /// Free-form labels, round-tripped from the YAML's top-level `tags:`. The
  /// registry index already carries these for published flows, so an
  /// installed flow arrives pre-tagged; hand-written flows get whatever the
  /// author typed. Used to group and filter the library.
  tags?: string[];
  /// Retired from active duty: hidden from the library's main groups (a
  /// collapsed Archived section holds it) and from every launch picker.
  /// The file stays on disk and runs that reference it still resolve —
  /// archiving is shelving, not deleting.
  archived?: boolean;
  /// Resolved at load time: sha256 of the file's bytes as read. A sandbox
  /// exception the user grants is pinned to it (shared/flows/sandboxOverrides.ts),
  /// so any rewrite of the file, by a step, a pull or the user, lapses it.
  /// Never written back to YAML.
  contentHash?: string;
  /// Resolved at load time — where this flow was read from.
  ///
  /// `generated` is machinery a worker drafted to answer one errand, not
  /// something the user authored. It loads and runs exactly like the others —
  /// a run must be able to resolve it — but it is kept out of the library's
  /// main groups and every launch picker, because a worker answering questions
  /// all week would otherwise bury the handful of flows the user actually
  /// wrote. Promote one to `user` and it becomes an ordinary flow.
  source: 'user' | 'project' | 'generated';
  /// Absolute path on disk. Re-saves write back to this path.
  filePath: string;
}

/// A typed artifact a step produced. `body` is the raw text for markdown/text/
/// diff and a URL string for `kind: 'url'`.
export type FlowArtifactKind = 'markdown' | 'diff' | 'text' | 'url';

export interface FlowArtifact {
  name: string;
  kind: FlowArtifactKind;
  body: string;
  producedByStepId: string;
  producedAt: number;
}

/// Per-step run history. Records each attempt + its outcome so the run pane
/// can show "build failed, retried, then succeeded" timelines.
export interface FlowStepAttempt {
  startedAt: number;
  endedAt?: number;
  conversationId: UUID;
  /// Result of this attempt:
  /// - `success`: produced its output artifact cleanly.
  /// - `reboundExhausted`: critic never approved within maxIters.
  /// - `error`: hard failure (subprocess crashed, output parse failed, …).
  /// - `aborted`: user aborted the run mid-step.
  outcome?: 'success' | 'question' | 'reboundExhausted' | 'error' | 'aborted';
  errorMessage?: string;
  reboundRounds?: number;
  /// Accumulated token usage for this attempt. Summed from `assistant`
  /// stream events' `usage` block. Absent when the backend doesn't
  /// report usage (Ollama, in some configurations).
  usage?: ModelUsage;
  /// Cumulative cost in USD as reported by the CLI's last `result`
  /// event on this step's conversation. Absent for backends that
  /// don't price (Ollama) or don't report (some CLIs).
  costUSD?: number;
  /// The artifact this attempt produced, as it should be DISPLAYED in the
  /// run UI. For diff-kind outputs this body is the step's INCREMENTAL
  /// change (what this step alone touched), which differs from the
  /// cumulative diff kept in `FlowRun.artifacts[name]` (that one is what
  /// gets handed to downstream steps as input). Storing it per-attempt
  /// lets the UI show each step's own contribution instead of re-looking
  /// up the name-keyed map, where multiple steps that share an output
  /// name (e.g. two steps both producing `diff`) would otherwise collide.
  artifact?: FlowArtifact;
}

/// The "stewardship tail" of a run. After a flow's work is done, the user
/// can put the run into a `watching` state: it stops doing work and instead
/// periodically polls an external source (a Jira ticket, a PR, a Zendesk
/// case, …) for new comments and ANSWERS them — reusing the participant's
/// existing conversation, so it replies with full context of the work it
/// did. It never does fresh work; if a comment actually requests work it
/// escalates (notifies the user) and keeps watching. The user ends it by
/// archiving the run. This struct is the persisted state of one such watch.
export interface WatchState {
  /// Which WatchSource drives this watch (e.g. `'jira'`, `'github-pr'`,
  /// `'generic'`). Resolved against the source registry at tick time so a
  /// run persisted under an unknown id degrades to the generic source
  /// rather than crashing.
  sourceId: string;
  /// What's being watched, in the source's own addressing scheme — a Jira
  /// key (`'PROJ-123'`), a PR URL, a Zendesk id, or free text for the
  /// AI-defined source.
  binding: string;
  /// Free-text, natural-language description of WHAT to watch and HOW to
  /// respond — written by the user (optionally AI-drafted). This is what
  /// makes a watch definable without a dedicated integration: the watcher
  /// is an LLM with tools, so a clear description plus whatever tools the
  /// user has (MCP, web fetch, gh, …) is enough. Named sources (Jira, …)
  /// are just presets that pre-phrase this; the `ai` source relies on it
  /// entirely. Folded into every tick prompt.
  instructions?: string;
  /// Participant whose persistent conversation answers comments. Reusing a
  /// participant means the watcher already holds the full context of the
  /// work the flow did, so its answers are grounded, not cold.
  participantId: string;
  /// Model for the cheap "detect" pass that runs on EVERY tick (poll the
  /// source, diff against the cursor, decide if anything genuinely needs a
  /// reply). Most ticks are no-ops, so this is a fast/cheap same-backend
  /// model. When a tick finds a real question, the runtime escalates to the
  /// participant's full model for the grounded "answer" pass. Absent → ticks
  /// just run on the participant's model (no tiering).
  watchModel?: string;
  /// Comment ids the watcher has actually replied to — the dedup set, and the
  /// ONLY thing gating re-answers (there is deliberately no high-water cursor).
  /// Each tick re-scans the recent thread and answers any genuinely-unanswered
  /// question whose id isn't in here, so a question that was skipped or blocked
  /// stays answerable and is simply re-detected next tick rather than getting
  /// stranded behind an advancing marker. Capped by the runtime.
  answeredIds?: string[];
  /// Poll cadence in milliseconds. Floored by the runtime so a stray small
  /// value can't busy-loop the source's API.
  pollIntervalMs: number;
  /// Wall-clock (ms epoch) of the last completed tick. Absent before the
  /// first one. The sweep fires the next tick at `lastTickAt + pollIntervalMs`.
  lastTickAt?: number;
  /// Auto-archive deadline (ms epoch). Absent = watch until the user
  /// archives manually. A watcher past its deadline is archived on the
  /// next sweep so a forgotten watch can't poll forever.
  expiresAt?: number;
  /// Running count of comments answered across all ticks. Surfaced in the UI.
  answered: number;
  /// Set once the watcher has flagged that a comment needs real work and
  /// the user has been notified. The run stays `watching` (it still answers
  /// questions), but the UI shows the escalation so the user knows to step
  /// back in.
  escalated: boolean;
  /// Set when the watcher is stuck unable to reach the source's tools even at
  /// the top of the detect model ladder, and the user has been notified once.
  /// Cleared as soon as a tick reaches the tools again, so the "can't reach
  /// tools" notification fires once per stuck streak rather than every tick.
  toolsUnreachable?: boolean;
  /// One-line, human-readable summary of what the most recent tick saw or
  /// did. Surfaced in the watch banner.
  lastNote?: string;
  /// Append-only log of every completed tick (oldest first), capped by the
  /// runtime. This is what makes a watch *readable*: the user can open it
  /// and see each check — when it ran, what it saw, how many comments it
  /// answered, and whether it escalated — rather than just a running total.
  log?: WatchTickLogEntry[];
}

/// One entry in a watch's tick log — a single poll cycle's outcome.
export interface WatchTickLogEntry {
  /// When the tick completed (ms epoch).
  at: number;
  /// Comments answered in this tick.
  answered: number;
  /// Whether this tick flagged that a comment needs real work.
  needsWork: boolean;
  /// One-line summary of what this tick saw or did.
  note: string;
}

export type FlowRunState =
  | { kind: 'running'; currentStepId: string }
  /// `reason`:
  /// - `preStep`: parked at a `pause_before` step; Continue finalizes the
  ///   prior step's artifact from any hijack chat, then advances.
  /// - `externalAction`: a worker-owned run is waiting for approval before
  ///   a push, message, publish, deploy, or external service mutation.
  /// - `riskyStep`: the heuristic content scan (shared/flows/riskScan.ts)
  ///   found something high-severity in the step's own prompt — a credential
  ///   file reference, or network egress on a step that claims to be local.
  ///   Unlike `externalAction` this applies to EVERY run, not just
  ///   worker-owned ones: a flow you launch yourself has no worker boundary,
  ///   and an install-time warning is no help once you have clicked Run.
  ///   Resumes exactly like `externalAction` — the same one-shot,
  ///   per-step approval.
  /// - `needsInput`: the owning Worker could not answer a flow question and
  ///   escalated it to the user.
  /// - `failure`: a step failed (or a reviewer rejected) and the on-fail
  ///   policy left the run for the user to decide.
  /// - `interrupted`: the run was mid-step when the app last closed. On
  ///   restart it's demoted from `running` to here (its subprocess is dead)
  ///   with `nextStepId` pointing at the interrupted step, so Continue
  ///   re-runs that step from scratch instead of the run being abandoned as
  ///   `aborted`. Earlier steps' artifacts are intact and kept as inputs.
  /// - `held`: a person paused the batch this run belongs to (a worker's
  ///   shift, usually). The step that was running finished; the run stopped
  ///   before `nextStepId` instead of starting it. Resuming the batch
  ///   continues it — through the same pre-step gates a plain advance
  ///   would have met, so a hold never skips an approval.
  | {
      kind: 'paused';
      nextStepId: string;
      reason: 'preStep' | 'externalAction' | 'riskyStep' | 'needsInput' | 'failure' | 'interrupted' | 'held';
    }
  | { kind: 'done'; success: boolean }
  | { kind: 'aborted' }
  /// Post-completion stewardship tail — see WatchState. Reached from `done`
  /// when the user opts the run into watching; left via `archived`.
  | { kind: 'watching'; watch: WatchState }
  /// Terminal end of a watched run. Keeps the final WatchState so the UI can
  /// still show "answered N comments" after the watch is closed.
  | { kind: 'archived'; watch?: WatchState };

/// What a worker's run says it achieved, in its own words: the `<headline>`
/// (and optional `<summary>` / `<points>`) its final step writes for the
/// Today digest. Optional on the run — runs from before it existed, and runs
/// whose step wrote none, are summarised from their deliverable instead.
export interface FlowRunDigest {
  headline: string;
  summary?: string;
  points?: string[];
}

export interface FlowRun {
  id: UUID;
  flowId: string;
  /// Snapshot of the flow at launch time — flows can be edited after a run
  /// starts, and we want the run to keep using the version it began with.
  flowSnapshot: Flow;
  /// The cwd every step runs in. For runs launched with `runIn: 'cwd'`
  /// this is the project/workspace root verbatim; for `runIn: 'worktree'`
  /// this is the fresh worktree path (and `sourceProjectPath` records
  /// where the worktree was forked from).
  projectPath: string;
  userPrompt: string;
  /// participantId → backing Conversation id. Each participant gets ONE
  /// persistent Conversation across every step it runs, so the planner
  /// remembers its plan when it later reviews, and the user can hijack a
  /// participant from any tab to chat directly with it. Conversations are
  /// created with `hidden: true` so they don't show up in the sidebar.
  conversationIds: Record<string, UUID>;
  /// Per-participant model override applied AFTER launch. Keyed by
  /// participantId → model id (same backend as the participant's declared
  /// model — the picker only offers same-backend choices). When present it
  /// becomes the participant's effective model for everything the rest of
  /// the run does: step orchestration, the synthetic finalize turn,
  /// answering questions the model asks, and hijack chat. Lets the user
  /// bump a struggling small model mid-run without re-running the flow.
  /// Persisted with the run, so the upgrade survives an app restart.
  /// `resolveRunStepModel` / `effectiveParticipantModel` are the readers.
  modelOverrides?: Record<string, string>;
  /// Claude in Chrome for this run, set after launch from the run pane.
  /// Undefined inherits the global `claudeChrome` setting. Applies to every
  /// claude turn the run drives — steps, the finalize turn, output re-asks
  /// and hijack chat — and persists with the run.
  chrome?: boolean;
  artifacts: Record<string, FlowArtifact>;
  /// The worker's own account of the run, when its final step gave one.
  digest?: FlowRunDigest;
  /// Launched with no human present, by a launcher enforcing its own
  /// permission policy (the `overcli` CLI). Clamps `resolvePermissionMode` so
  /// tool calls route through the approval broker instead of being
  /// auto-allowed — see FlowRuntimeStartArgs.unattended.
  unattended?: boolean;
  /// Tools this unattended run may use, intersected with each step's own
  /// `tools:`. See FlowRuntimeStartArgs.unattendedAllowedTools.
  unattendedAllowedTools?: string[];
  /// Its worker's role tools (server names). In a worker run with no grant
  /// for external actions, a call of one is allowed when `roleToolsCleared`:
  /// a person approved the run, or its manager always allows them.
  roleTools?: string[];
  roleToolsCleared?: boolean;
  /// A person approved this worker run before it started.
  launchApproved?: boolean;
  /// A test run, from a worker's Tuning tab: a change tried on a past job.
  /// It only reads: any call that would change something outside is refused
  /// and kept in `trialHeld` for its manager to read. See `trialAllowsMcp`.
  trial?: boolean;
  trialHeld?: Array<{ tool: string; input: string }>;
  /// What a worker run changed outside the server, on an org server: each
  /// call of a tool that doesn't only read, once it came back without an
  /// error, said in a few words (runChanges.ts), the newest 40. Never the
  /// call's arguments: only what kind of change, on what, and a short detail
  /// with secrets scrubbed. Empty: watched, and nothing changed.
  changed?: RunChange[];
  /// Tools a worker run asked for and was refused because its step does not
  /// list them, in the order first asked. What the person adds to the
  /// worker's flow for the work to go through next time.
  refusedTools?: string[];
  /// Of those, the tools (servers) it HAD, refused only because the run
  /// wasn't allowed its tools on its own: a different fix from one it lacks.
  refusedHeld?: string[];
  /// Each time it stopped before a step for a person's OK, and why. Whether
  /// the step then ran (an attempt for it) says it was approved: a step that
  /// always stops and is always approved is one to allow (orgTuning.ts).
  pausedSteps?: Array<{ stepId: string; reason: string; at: number }>;
  state: FlowRunState;
  createdAt: number;
  /// Total USD this run has spent so far, accumulated live as each turn's
  /// `result` event streams in. THE ONLY run-level cost total in the app —
  /// `FlowStepAttempt.costUSD` is per attempt, and the runtime's own
  /// per-step buffer holds the CONVERSATION's cumulative cost, which resets
  /// at every step and is separate per participant. This field is what
  /// `AppSettings.maxRunCostUSD` is checked against; without it a ceiling
  /// would only ever see one participant's spend.
  ///
  /// Accumulated by delta, not by summing reported values: the backends
  /// report `totalCostUSD` cumulatively per conversation, so `+=` on each
  /// event would count the same dollars once per turn.
  ///
  /// Absent on runs that predate the field, and on backends that don't
  /// price (Ollama) or don't report cost.
  costUSD?: number;
  /// `costUSD` split by the local day each dollar was spent (`costDays.ts`),
  /// so a monthly budget counts only what was spent that month. Absent on
  /// runs that predate the field.
  costByDay?: Record<string, number>;
  /// The same dollars by the UTC hour they were spent (`costHours.ts`), for
  /// the Reports Day view. Absent on runs from before it was kept, and short
  /// of `costUSD` by what was spent before then.
  costByHour?: Record<string, number>;
  /// `costUSD` by the model it went on (the model id, or the backend for its
  /// default), for Reports. Absent on runs from before it was kept, and short
  /// of `costUSD` by what was spent before then.
  costByModel?: Record<string, number>;
  /// Per-step attempts, in order. A step that ran twice via `on_fail.goto`
  /// has two entries.
  attempts: Array<{ stepId: string } & FlowStepAttempt>;
  /// Visible worker↔flow handoffs. A participant may ask its owning Worker
  /// for a decision instead of stopping for the user; the runtime records
  /// both sides here so the exchange is inspectable in the run pane.
  workerExchanges?: FlowWorkerExchange[];
  /// Set when the run was launched with `runIn: 'worktree'`. Absent for
  /// runs that share the project's main checkout. The renderer uses these
  /// to surface the worktree's branch + offer review/merge actions on a
  /// completed run.
  worktreePath?: string;
  /// Set after a single-project flow worktree is brought into the main
  /// project with "Check out locally". At that point `projectPath` has been
  /// rebound to `sourceProjectPath` and `worktreePath` has been cleared, so
  /// participant chat, history replay, re-runs, and watch turns all continue
  /// from the real checkout instead of trying to spawn in a deleted tree.
  checkedOutLocally?: boolean;
  branchName?: string;
  /// Branch the worktree(s) were forked from (single project AND every
  /// member of a workspace worktree run share one base). Persisted so the
  /// review/merge UI can run `git diff <baseBranch>`, status, rebase and
  /// merge-to-base without re-deriving it. Absent for `runIn: 'cwd'` runs.
  baseBranch?: string;
  /// Original project the worktree was forked from. Same as `projectPath`
  /// for non-worktree runs (omitted when redundant).
  sourceProjectPath?: string;
  /// Set when a worker run on an everyday project ran in a plain throwaway
  /// folder instead of a git worktree: there is no branch to merge, since
  /// Overcli files the finished documents into the project itself. The
  /// folder is removed with the run.
  scratchRoot?: boolean;
  /// The run's worktree(s) were adopted, not forked (see AdoptedWorktrees),
  /// so deleting it leaves the worktrees alone. `true`: a team piece working
  /// straight on its task branch — nothing to review or merge from the run,
  /// the team does that. `'batch'`: one item of an Orchestrator batch that
  /// shares a single worktree — the run reviews and merges the whole branch,
  /// every item's work so far.
  adoptedWorktree?: boolean | 'batch';
  /// `git rev-parse HEAD` captured at the moment the run started, in the
  /// run's cwd. Used to compute real `git diff <baselineCommit>` output
  /// for `diff`-kind artifacts so they reflect what actually changed on
  /// disk rather than whatever the model dumped into its `<output>`
  /// block. Absent for runs in non-git cwds (the diff falls back to the
  /// model's output in that case).
  baselineCommit?: string;
  /// For workspace runs whose `projectPath` is the workspace's symlink
  /// root (not itself a git repo), capture each member project's HEAD
  /// keyed by the same symlink name `workspaceCommitStatus` uses. The
  /// diff is built by running `git diff <baseline>` in each member and
  /// concatenating with the prefix, so the artifact reflects ALL repos
  /// the flow touched — not just one.
  baselineCommitsByMember?: Record<string, { path: string; commit: string }>;
  /// Per-participant CLI session id, captured from the first
  /// `sessionConfigured` event each step emits. Persisted so that on
  /// app restart the renderer can resume the participant's transcript
  /// via `runner:loadHistory` (which needs `{backend, projectPath,
  /// sessionId}`) — without this the chat panel only shows the artifact
  /// and the user can't see what the model actually said. Keyed by
  /// participantId to mirror `conversationIds`.
  sessionIdsByParticipant?: Record<string, string>;
  /// For workspace runs launched with `runIn: 'worktree'`: one worktree
  /// per member project, surfaced through a coordinator symlink root
  /// (which becomes the run's `projectPath`). Tracked here so the run
  /// can capture per-member baselines for diff aggregation and so a
  /// future "clean up worktrees" action knows what to remove.
  workspaceWorktrees?: Array<{
    name: string;
    projectPath: string;
    worktreePath: string;
    branchName: string;
  }>;
  /// Project paths the user dismissed the "workspace grew" banner for.
  ///
  /// Keyed by PATH, not a single "hide it" flag, so dismissal can't blind the
  /// run permanently: dismissing the repos pending today leaves a repo added
  /// tomorrow un-dismissed, and the banner comes back for that one alone.
  ///
  /// Purely a display record. Adoption on resume / re-run still picks these
  /// up — dismissing means "stop offering", not "never add this repo".
  dismissedWorkspaceMemberPaths?: string[];
  /// Set while a Continue click is being processed and the runtime is
  /// round-tripping a synthetic "finalize" turn through the prior step's
  /// participant before advancing. Cleared once the next step actually
  /// starts (or on abort). The renderer keeps the Pause banner visible
  /// in a "Continuing…" state while this is set so the user sees that
  /// their click was received and work is in flight, instead of the
  /// banner vanishing instantly. Not persisted: it's a transient runtime
  /// signal — on restart, any in-flight finalize is already dead.
  pendingContinue?: {
    priorStepId: string;
    priorOutput: string;
    startedAt: number;
  };
  /// Set when the run's batch was paused while a step was running. The step
  /// is left to finish — killing it mid-edit would leave a half-written
  /// worktree — and the run stops at the next boundary with reason `held`
  /// instead of starting the step after it. Cleared by that stop, by the
  /// batch resuming first, or by an abort. Persisted, so a pause asked for
  /// just before a quit is still honoured by a run continued after it.
  holdRequested?: boolean;
  /// Since when the run has waited for a place on the server: its step starts
  /// once the code runs ahead of it leave room (pools.ts). Only while
  /// `running`, and only where there is a limit.
  waitingForPlace?: number;
  /// A workspace run that checked out only some of its repos: those of the
  /// open pull request it continues. The rest aren't missing, so a resume
  /// doesn't add them.
  onlyPrRepos?: boolean;
  /// Checkouts (`workspaceWorktrees` paths) whose repo's setup has run. Each
  /// is readied when a step first needs it (`readyRepos`), not at launch.
  readied?: string[];
  /// A course correction the user typed while a step was running. Held
  /// until the NEXT step starts, then injected at the top of that step's
  /// prompt and cleared. Persisted (unlike `pendingContinue`): a
  /// correction queued before a quit should still land after reload.
  /// Setting it again replaces it; empty text withdraws it.
  pendingSteer?: {
    text: string;
    at: number;
    queuedDuringStepId?: string;
  };
  /// What people told the run while it ran (a steer with `by`), oldest
  /// first, kept after each is used: the thread shows them where they came.
  told?: Array<{ by: string; text: string; at: number; stepId?: string }>;
  /// Set when this run was launched as one item of an Orchestrator batch.
  /// Links the child run back to its parent orchestration so the batch
  /// ledger can group it and the runtime can notify the orchestrator to
  /// pump the next queued item when this run reaches a terminal state.
  parentOrchestrationId?: UUID;
  /// Human title of the orchestration item this run came from (the
  /// candidate's title). Display only — lets a run surfaced on its own
  /// (sidebar, run pane) show which ask spawned it.
  orchestrationItemTitle?: string;
  /// The pushed branch this run was started on to add to (a CI fix, a
  /// follow-up for the same ticket), its pull request open. The only branch
  /// the server adds this run's commits to; any other run gets its own.
  continues?: string;
  /// Set when a Schedule fired this run rather than the user launching it.
  /// The scheduler uses it to route the run's terminal state home; the UI
  /// uses `scheduleName` to say so out loud, because a run the user has no
  /// memory of starting is otherwise alarming.
  scheduleId?: UUID;
  scheduleName?: string;
  /// How many `onFlowComplete` hops produced this run. Absent (or 0) for a run
  /// a human or a time-based schedule started; 1 for the first link in a
  /// chain, and so on. Read by `SchedulerEngine.onRunUpdate` to refuse a hop
  /// past `MAX_CHAIN_DEPTH`, which is the only thing standing between a
  /// mis-wired pair of schedules and an unbounded loop.
  ///
  /// Persisted on the run rather than recomputed, deliberately: the chain that
  /// produced a run is a fact about its history, and the schedules that formed
  /// it may be edited or deleted before it finishes.
  chainDepth?: number;
  /// The upstream run whose completion fired this one. Provenance for a run
  /// nobody launched by hand — without it a chained run in the sidebar has no
  /// way to say where it came from.
  chainParentRunId?: UUID;
  /// Set when a Worker's shift launched this run. Mirrors `scheduleId` —
  /// routes the terminal state back to the worker engine and lets the UI
  /// say which worker started work nobody watched.
  workerId?: UUID;
  workerName?: string;
  /// The worker's own run number, #1, #2, … — what people read and say.
  /// Display only: the id stays the key. Runs from before numbering have none.
  number?: number;
  /// Set when a team commissioned this run as a piece of one of its tasks.
  /// Lets the Work view fold every piece of a task into one entry, even after
  /// the batch that launched it is gone.
  team?: FlowRunTeam;
  /// Snapshot of the owning Worker's explicit permission to perform pushes,
  /// sends, publishes, and service updates without the runtime boundary.
  /// Missing on historical runs is deliberately equivalent to false.
  allowExternalActions?: boolean;
  /// Snapshot of its worker's choice to run through the flow's own
  /// checkpoints (`pauseBefore`). Never waives an approval to act outside.
  skipCheckpoints?: boolean;
  /// Its worker reads code and doesn't change it, running in the connected
  /// repos themselves: no file edits outside its own files folder, and only
  /// shell commands that read, whatever its trust.
  readsOnly?: boolean;
  /// Its worker's work changes no code, as far as its flows say (see
  /// Orchestration origin `onlyReads`). A judgment, not a lock: nothing here
  /// refuses a write, as `readsOnly` does. It decides one thing, that this
  /// run doesn't make a thread working in the same checkout wait.
  onlyReads?: boolean;
  /// A one-shot grant, not a standing one: the id of the step the user just
  /// approved by clicking Continue on an `externalAction` / `riskyStep`
  /// pause. Consulted
  /// by `resolvePermissionMode` and the auto-deny loop in `observeEvent` so
  /// that ONE step's approval doesn't leave the run's tool broker open, and
  /// cleared by `onStepFinished` once that step completes so it can never
  /// carry into a later step nobody approved.
  externalActionApprovedStepId?: string;
  /// A standing grant for the rest of THIS run, given by approving a step
  /// "for this run": the outside tools that step needed (the shell, say),
  /// lowercased. A later step whose only reason to ask is tools all on this
  /// list goes ahead; one that needs anything else, or reads as pushing,
  /// sending or editing a service, still asks. See `runGrantCovers`.
  externalActionRunGrant?: string[];
  /// When the user last typed AT this run: a hijack turn sent to one of its
  /// participants, or a correction held for the next step. Persisted, and
  /// deliberately distinct from `attempts` — those are the runtime's own
  /// progress, and a flow walking itself through ten steps must not outrank
  /// something the user actually typed in. This is the other half: a hijack
  /// chat IS the user driving the run, and without it a run you have been
  /// talking to for ten minutes sits at the bottom of Working on, ordered by
  /// the moment it was launched.
  lastUserTurnAt?: number;
  /// User-supplied name for THIS run, set from the sidebar / library row.
  /// Overrides the prompt-derived title everywhere a run is listed (see
  /// `flowRunTitle`). Absent until the user renames the run — a run is
  /// identified by what was asked of it until they say otherwise.
  title?: string;
}

export interface FlowWorkerExchange {
  id: UUID;
  stepId: string;
  participantId: string;
  askedAt: number;
  question: string;
  answeredAt?: number;
  answer?: string;
  /// The worker up the owner's reporting chain that answered, when the owner
  /// itself escalated. Absent when the owner answered.
  answeredBy?: { workerId: UUID; workerName: string };
  status: 'asking' | 'answered' | 'escalated' | 'failed';
  note?: string;
}

/// Maximum length of a user-supplied run title. Titles are display-only
/// and live in the sidebar's narrow column, so anything longer is the
/// user pasting a wall of text rather than naming something.
export const MAX_RUN_TITLE_LENGTH = 200;

/// Display title for a run, in priority order: the name the user gave it,
/// then the first non-empty line of the prompt (so runs of the same flow
/// are distinguishable at a glance), then the flow's own name. Shared so
/// the sidebar, the library list, and search all agree on what a run is
/// called.
export function flowRunTitle(run: FlowRun): string {
  const explicit = run.title?.trim();
  if (explicit) return explicit;
  // A batch child's candidate headline was written to BE a title — far
  // better than the self-contained (i.e. long) prompt underneath it.
  const itemTitle = run.orchestrationItemTitle?.trim();
  if (itemTitle) return itemTitle;
  const firstLine = run.userPrompt
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return run.flowSnapshot.name;
  return shortenPromptTitle(firstLine);
}

/// A prompt pasted as one long line is a terrible title. Cut it down to the
/// first sentence when that's short enough, else the last word boundary
/// before the cap — every surface that lists runs gets the same short form.
const RUN_TITLE_MAX = 90;
function shortenPromptTitle(line: string): string {
  if (line.length <= RUN_TITLE_MAX) return line;
  const sentence = line.split(/(?<=[.!?])\s+/)[0];
  if (sentence.length <= RUN_TITLE_MAX) return sentence;
  const cut = line.lastIndexOf(' ', RUN_TITLE_MAX);
  return `${line.slice(0, cut > 40 ? cut : RUN_TITLE_MAX)}…`;
}

/// The project/workspace a run logically belongs to — i.e. where the user
/// launched it from. For `runIn: 'worktree'` runs, `projectPath` is the
/// throwaway worktree (single project) or coordinator symlink root
/// (workspace), so it never equals the original project/workspace root;
/// `sourceProjectPath` records that original. For `runIn: 'cwd'` runs
/// `sourceProjectPath` is absent and `projectPath` IS the root. Match runs
/// to their sidebar/library owner with this, not `projectPath` directly —
/// otherwise worktree runs vanish from their workspace's Flows list.
export function flowRunOwnerPath(run: FlowRun): string {
  return run.sourceProjectPath ?? run.projectPath;
}

/// Does `path` name the project/workspace that owns `run`? The one way to
/// ask — every sidebar section, count and search filter goes through here.
///
/// `isSamePath`, never `===`. A run's owner path was written when the run
/// was created, possibly months ago, while `path` comes from the store as it
/// stands now, and the two spellings have drifted: runs made before the app
/// declared its `productName` hold `…/Application Support/overcli/workspaces/<id>`
/// where the workspace record now holds `…/Overcli/…`. One directory on a
/// case-insensitive volume, two strings.
///
/// Strict compares here failed silently and asymmetrically, which is what
/// made the bug so odd to look at: `resolveOwner` already case-folded, so a
/// run's row in "Working on" printed "workspace · acme" correctly — while
/// the acme group itself, filtering with `===`, showed no Flows section at
/// all. The run named a workspace that appeared not to contain it.
export function flowRunIsOwnedBy(run: FlowRun, path: string): boolean {
  return isSamePath(flowRunOwnerPath(run), path);
}

/// True when a Worker's shift or errand launched this run rather than the
/// user. A worker run belongs to that worker's desk, never to the generic
/// Flows list or the top-of-sidebar Active pool.
export interface FlowRunTeam {
  teamId: UUID;
  teamName: string;
  taskId: UUID;
}

/// Worktrees a run works in without owning them: a team task's checkouts of
/// its task branch, one per repo. The run neither forks nor removes them —
/// the team merges into them and takes them down when the task closes.
export interface AdoptedWorktrees {
  branch: string;
  repos: Array<{ name: string; projectPath: string; worktreePath: string }>;
  /// Set when an Orchestrator batch shares these (`runIn: 'shared'`) rather
  /// than a team: the batch forked them itself, and each run may review and
  /// merge the branch against this base. Empty `baseBranch` = each repo's
  /// own default.
  batch?: { baseBranch?: string };
}

export function isWorkerRun(run: Pick<FlowRun, 'workerId'>): boolean {
  return !!run.workerId;
}

/// Latest meaningful timestamp for a run: the most recent of its creation
/// and any step attempt's end (or start, while still running). Used to
/// keep recently-finished runs in the sidebar's "Active" set for a grace
/// window, mirroring how recently-touched conversations linger there.
export function flowRunActivityAt(run: FlowRun): number {
  return run.attempts.reduce(
    (max, a) => Math.max(max, a.endedAt ?? a.startedAt ?? 0),
    run.createdAt ?? 0,
  );
}

/// Descriptor for a tool that a step can be configured to use. Built from
/// (Ollama built-in tools, Claude built-in tools, MCP servers, …). The
/// builder renders these as a checkbox list; `available` controls whether
/// the box is greyed (e.g. Ollama can't yet drive Bash, so it's listed but
/// disabled).
export interface FlowToolDescriptor {
  /// Stable id used in `FlowStep.tools[]`. Examples: `'read_file'`,
  /// `'Bash'`, `'mcp:jira'`.
  id: string;
  displayName: string;
  description?: string;
  category: 'builtin' | 'mcp';
  /// Backends that can actually execute this tool. The builder uses this
  /// + the step's selected backend to decide whether to grey the checkbox.
  supportedBackends: Backend[];
  /// When false, render checkbox but disabled, with `unavailableReason`
  /// in the tooltip. Lets us list e.g. write tools for Ollama even though
  /// they don't yet work, so users can see the roadmap.
  available: boolean;
  unavailableReason?: string;
}

/// Sentinel input ref for the run's user prompt. Referenced by step
/// `inputs[]` to pull the launch-time free-text into the step's message.
export const FLOW_USER_PROMPT_REF = 'user_prompt' as const;

/// Resolve the effective backend+model for a step. Prefers the
/// participant lookup (the post-migration source of truth) but falls
/// back to the legacy step-level `model` field so partially-migrated
/// flows still produce a usable answer. Returns a placeholder ref with
/// empty model when neither is set — validation surfaces that as an
/// error.
export function resolveStepModel(flow: Flow, step: FlowStep): FlowModelRef {
  if (step.participantId) {
    const p = flow.participants?.find((x) => x.id === step.participantId);
    if (p) return { backend: p.backend, model: p.model };
  }
  if (step.model) return step.model;
  return { backend: 'claude', model: '' };
}

/// The model a participant should actually run, accounting for any
/// post-launch override on the run. Returns the override when present,
/// otherwise the participant's declared model. Backend is unaffected —
/// overrides are model-only within the same backend.
export function effectiveParticipantModel(run: FlowRun, participantId: string): string {
  const override = run.modelOverrides?.[participantId];
  if (override) return override;
  const p = run.flowSnapshot.participants?.find((x) => x.id === participantId);
  return p?.model ?? '';
}

/// Like `resolveStepModel`, but run-aware: applies the run's per-
/// participant `modelOverrides` so a mid-run model bump drives the actual
/// step execution, not just hijack chat. Use this in the runtime; use
/// `resolveStepModel` for pre-run / editor contexts where no run exists.
export function resolveRunStepModel(run: FlowRun, step: FlowStep): FlowModelRef {
  const base = resolveStepModel(run.flowSnapshot, step);
  const override = step.participantId
    ? run.modelOverrides?.[step.participantId]
    : undefined;
  return override ? { ...base, model: override } : base;
}

/// Resolve the FlowParticipant a step is assigned to. May be undefined
/// for malformed flows; callers should treat that as a validation
/// failure rather than crashing.
export function resolveStepParticipant(
  flow: Flow,
  step: FlowStep,
): FlowParticipant | undefined {
  if (!step.participantId) return undefined;
  return flow.participants?.find((p) => p.id === step.participantId);
}

/// Stable identity for "the user starred this specific flow". Must
/// combine `source` and `id` because the same id can exist in both the
/// user and project layers (`storage.ts:81-89` — project wins).
/// Whether a flow belongs in a launch picker. Archived flows are shelved by
/// the user; `generated` ones are a worker's single-use drafts, and offering
/// dozens of them beside the handful the user wrote is the same clutter the
/// separate bucket avoids in the library. Both stay runnable — an existing run
/// resolves them fine; they just aren't offered.
export function isSelectableFlow(flow: Pick<Flow, 'archived' | 'source'>): boolean {
  return !flow.archived && flow.source !== 'generated';
}

export function flowStarKey(flow: Pick<Flow, 'source' | 'id'>): string {
  return `${flow.source}:${flow.id}`;
}

/// Canonical form of a tag: trimmed and lowercased, or null if there's
/// nothing left. Shared by the YAML parser and the editor's tag input so
/// the editor can't produce a tag that a save-then-load would silently
/// rewrite (type "Review", get "review" back, wonder what happened).
export function normalizeFlowTag(raw: string): string | null {
  const tag = raw.trim().toLowerCase();
  return tag.length > 0 ? tag : null;
}

/// Where a flow came from, which is the axis users actually sort on: "the
/// ones I wrote" vs "the ones I installed" vs "the ones that ship with this
/// repo". Installed flows are identified by their entry in
/// `settings.installedRegistryFlows` — matched on filename, which
/// `registry.ts:154` mints as `installed-<registryId>-<entryId>.yaml`.
export type FlowOrigin = 'project' | 'installed' | 'mine';

export function flowOrigin(
  flow: Pick<Flow, 'source' | 'id'>,
  installed: ReadonlyArray<{ filename: string }> | undefined,
): FlowOrigin {
  if (flow.source === 'project') return 'project';
  const file = `${flow.id}.yaml`;
  return (installed ?? []).some((i) => i.filename === file) ? 'installed' : 'mine';
}

/// The project directory a project-layer flow belongs to, recovered from
/// its on-disk path (`<projectPath>/.overcli/flows/<id>.yaml`). The
/// storage-layer IPCs (`flows:save` / `flows:delete`) need it to resolve
/// the file, and a Flow only carries the full path. Undefined for
/// user-layer flows (which don't need one) and for a project flow whose
/// path doesn't match the expected shape.
export function flowProjectPath(
  flow: Pick<Flow, 'source' | 'filePath'>,
): string | undefined {
  if (flow.source !== 'project') return undefined;
  const m = /^(.*)\/\.overcli\/flows\/[^/]+$/.exec(flow.filePath);
  return m ? m[1] : undefined;
}
