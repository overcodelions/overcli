// Per-conversation subprocess manager. Holds one long-lived `claude` or
// `codex proto` process per conversation. Parses line-delimited JSON off
// stdout, emits typed StreamEvents to the renderer via the `mainEmitter`
// supplied at construction, and buffers a writer handle on stdin so we can
// feed new user turns without respawning.

import { fetchesChecked, judgeFetch, judgeFetchResolved, noteSeen, seedOnce } from './safeFetch';
import { watchToolEvents } from './toolWatch';
import { isAccountConnector } from '../shared/flows/mcpTools';
import { spawn, spawnSync, ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { log } from './diagnostics';
import { bedrockRegion, ERGO_MODEL, ergoCodexRoute, isErgoModel, needsLocalGateway, type ErgoCodexRoute } from './backends/ergo';
import { providerModelOverride } from './backends/providerModels';
import { localGatewayRunning, startLocalGateway } from './bedrockGateway';
import { codexConfiguredServers, codexMcpOverrides } from './backends/codexMcp';
import { codexGateInstalled, codexGateVerdict, codexHookCalls } from './codexGate';
import { host, runningUnderElectron } from './host';
import {
  Backend,
  PermissionMode,
  PermissionRequestInfo,
  EffortLevel,
  PersonaKey,
  StreamEvent,
  ToolUseBlock,
  UUID,
  StreamEventKind,
  MainToRendererEvent,
  AppSettings,
  Attachment,
  ReviewInfo,
  RunningConversation,
  UserInputAnswer,
} from '../shared/types';
import {
  PERSONA_REQUIRES_CODE_CHANGES,
  didMutateCode,
  isAllGoodReviewerResponse,
} from '../shared/reboundPresets';
// Claude parser internals now live behind backends/claude.ts. The runner
// only sees opaque parserState on ActiveProcess and dispatches via spec.
import {
  CodexAppServerParserState,
  makeCodexAppServerParserState,
  parseCodexAppServerNotification,
  translateApprovalRequest,
  translateUserInputRequest,
} from './parsers/codex-app-server';
import {
  CodexAppServerApprovalPolicy,
  CodexAppServerClient,
  CodexAppServerSandboxMode,
} from './codex-app-server';
import {
  makeAssistantEvent,
  makeAssistantEventWithTools,
  makeErrorEvent,
  makeResultEvent,
  makeSystemInitEvent,
  makeToolResultEvent,
  ollamaUsage,
} from './parsers/ollama';
import {
  backendNeedsShell,
  buildBackendEnv,
  listBackendPathCandidates,
  resolveBackendPath,
  spawnFailureMessage,
} from './backendPaths';
import {
  OllamaChatMessage,
  detectOllama,
  ollamaServer,
} from './ollama';
import {
  OLLAMA_BUILTIN_TOOLS,
  OLLAMA_READONLY_TOOLS,
  buildOllamaToolSystemPrompt,
  modelSupportsTools,
  resolveNativeTools,
  runOllamaToolLoop,
} from './ollamaTools';
import { loadOllamaSession, saveOllamaSession } from './ollamaStore';
import { recordOllamaUsage } from './ollamaUsageLog';
import { claudeSupportsEffort, ReviewerManager } from './reviewer';
import { GeminiAcpClient } from './geminiAcp';
import { ClaudePermissionBroker, ApprovalRequest } from './claudePermissionBroker';
import { ClaudeSdkClient, type ClaudeSdkStartOptions } from './claude-sdk-client';
import { claudeSdkExecutablePath } from './claudeSdkExecutable';
import { claudeArtifactEnv } from '../shared/claudeArtifacts';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import {
  appendClaudeAllowRule,
  codexTransportPermissions,
  extractRequestedPath,
  geminiPermissionMapping,
  isInsideAllowedDirs,
  normalizeAllowedDirs,
} from './permissionRules';
import { alwaysAllowRule, decideBeforeAsking, riskNote, safeForRestOfTurn, noteRestOfTurn, readsSecretShaped, type RestOfTurnState, riskyAskRules } from './permissionPolicy';
import { summarizeToolUse } from './toolDescription';
import { CommandChangeTracker } from './commandFileChanges';
import { collapsePartialAssistants } from './streamSnapshot';
import { getBackendSpec } from './backends';
import { codexExecSnapshotText } from './backends/codex';
import { withBatchingDirective, resolveTurboEffort } from './backends/turbo';
import { claudeSystemPromptAppend } from './backends/claude';
import {
  BROKER_LAUNCH_PARAM_KEYS,
  changedLaunchParams,
  LaunchParams,
  launchParamsChanged,
} from './launchParams';
import { collectKnownSecretValues, redactSecrets } from './secretScrub';
import type { BackendCtx, BackendSendArgs } from './backends';
import { resolveSymlinkWritableRoots } from './workspace';
import { appendReportedTurnCost, type TurnCostTag } from './flows/turnCostLog';
import {
  sandboxedCommand,
  sandboxRootsFor,
  sandboxSupported,
  writeSeatbeltProfile,
} from './sandbox/seatbeltProfile';
import { blockedMcpServerTools, buildClaudeMcpConfigArg, pinnedClaudeTool, readClaudeMcpServers, sealedClaudeTools, type McpServerConfig } from './mcpConfig';
import { knownMcpServers } from './flows/mcpToolCache';
import { isSupportedPremiumModel } from '../shared/modelCatalog';
import { effortSupported } from '../shared/effort';
import { isSafeIdSegment } from '../shared/flows/safeId';
import { stripSecrets } from './org/secrets';
import { activeWorkerUser, shareWithWorkers, workerLaunch } from './org/workerUser';
import { withShellToolchain } from './services/shellEnv';
import { conversationEnv, runEnv } from './runEnv';
import { credentialDenyRules } from './org/credentialGuard';
import { bindToolGateway, boundGatewayTools, builtinGatewayTools } from './org/toolGateway';
import { overdbToolsForRun } from './org/overdbBinding';
import { type RunLaunch, bindRunTools, closeRunToolRelay, releaseRunTools, runToolRelayEnv, setRunToolsReadOnly } from './org/runToolRelay';
import { orgChatRelayServers, orgChatTools } from './org/orgChatTools';

type Emit = (event: MainToRendererEvent) => void;

/// Error text for a turn the caller stopped on purpose. Callers match on it
/// to stay quiet instead of showing a failure the user caused deliberately.
export const ONE_SHOT_CANCELLED = 'Cancelled.';

/// Result of a `RunnerManager.oneShot` call: the assistant's full text on
/// success, or a surfaced error string.
/// `sessionId` is the CLI session the turn ran under, when one was
/// announced. Callers that want a THREAD rather than a one-off — the worker
/// desk — hand it back as `resumeSessionId` on the next turn, which is what
/// turns a sequence of one-shots into a conversation the model remembers.
export type OneShotResult =
  | { ok: true; text: string; sessionId?: string }
  | { ok: false; error: string };

/// A watchdog that fires only after a stretch of *silence*: every `bump()`
/// restarts the clock, so work that keeps producing output keeps the timer
/// permanently at arm's length and only a genuinely stalled caller expires.
///
/// Split out of `oneShot` so the reset semantics are testable on their own —
/// the bug this exists to prevent (killing a healthy turn that was still
/// streaming) is invisible to any test that can't advance a clock.
///
/// A watchdog with no `idleMs` is inert: `bump` never arms anything, which
/// is how callers that want a plain wall clock opt out.
export function makeIdleWatchdog(args: { idleMs?: number; onExpire: () => void }): {
  bump: () => void;
  cancel: () => void;
} {
  let timer: NodeJS.Timeout | undefined;
  let cancelled = false;
  return {
    bump: () => {
      if (!args.idleMs || cancelled) return;
      clearTimeout(timer);
      timer = setTimeout(args.onExpire, args.idleMs);
    },
    cancel: () => {
      cancelled = true;
      clearTimeout(timer);
    },
  };
}

/// Activity label used when a turn has ended but a detached background
/// agent is still working. Shared between the emit site and the stale-state
/// sweep, which treats it as a bounded (not indefinite) wait.
export const AGENT_WORKING_LABEL = 'Agent working…';

/// How long a reviewer ("rebound") turn may run before we cancel it. The
/// running indicator is pinned on ("Rebounding…") for the whole await, so
/// a reviewer that never resolves would leave the conversation — and any
/// flow run that owns it — spinning forever.
const REVIEWER_TIMEOUT_MS = 10 * 60_000;

/// Grace period before the sweep is willing to believe a conversation
/// marked running has no transport. Several send paths emit the optimistic
/// "Thinking…" strip before the subprocess/session is registered.
const NO_TRANSPORT_GRACE_MS = 60_000;

/// How long an `Agent working…` wait may go without any event before we
/// conclude the background agent's `completed` notification is never
/// coming and release the indicator.
const BACKGROUND_TASK_IDLE_MS = 5 * 60_000;

/// Cadence of the stale-running sweep. Only armed while at least one
/// conversation is marked running.
const RECONCILE_INTERVAL_MS = 30_000;

/// Cadence of the idle-session reap. Armed for the manager's whole life —
/// unlike the running sweep, the states it collects are ones no event will
/// ever announce (a session goes idle by *stopping* on its own).
const IDLE_REAP_INTERVAL_MS = 60_000;

/// Fallback idle timeout when settings carry no `idleSessionTimeoutMinutes`
/// (a store written by an older build). Matches DEFAULT_SETTINGS.
const DEFAULT_IDLE_TIMEOUT_MIN = 30;

/// Whether an idle backend runtime may be torn down to reclaim its memory.
///
/// Every resident session costs its backend's full footprint — for `claude
/// -p --input-format stream-json` that's the CLI plus one child process per
/// configured MCP server, held for as long as stdin stays open. Nothing in
/// the protocol says "I'm done for now", so a conversation the user replied
/// to once and left alone looks identical to one mid-turn until you check
/// what it still owes. This is that check.
///
/// Reaping is safe precisely because it's invisible: the sessionId is
/// persisted in the store, so the next send respawns with `--resume` and the
/// thread continues. The cost is one slower first turn, which is why the
/// conservative cases below all decline.
/// Whether `prewarm` should spawn anything for this conversation.
///
/// Split out from the method so the eligibility rules — the part that would
/// actually cost something if wrong — are testable without spawning a CLI.
///
/// Only backends that keep a resident process across turns can be warmed:
///   - claude on the 'cli' transport. The SDK transport runs `query()`
///     in-process per turn, so there is no subprocess to start early.
///   - codex in 'app-server' mode. `codex exec` respawns per turn by design,
///     so a warm process would be killed unused. (The mode isn't known here
///     — the caller probes it after this returns true.)
/// gemini drives its own ACP session pool, copilot passes its prompt in argv
/// so the process cannot exist before the prompt does, and ollama is HTTP
/// with no process at all.
export function canPrewarm(args: {
  backend: Backend;
  /// 'sdk' means Claude runs in-process; nothing to spawn.
  claudeTransport?: 'cli' | 'sdk';
  /// This conversation is pinned to the SDK transport after a broker failure.
  claudeSdkFallback: boolean;
  /// Any runtime already backing this conversation — subprocess, ollama
  /// session, or gemini ACP session.
  hasRuntime: boolean;
  /// A real send is already mid-flight for this conversation.
  sendPending: boolean;
}): boolean {
  if (args.hasRuntime || args.sendPending) return false;
  if (args.backend === 'claude') {
    return args.claudeTransport !== 'sdk' && !args.claudeSdkFallback;
  }
  return args.backend === 'codex';
}

/// The turn state the idle reap should judge a subprocess by.
///
/// `turnInFlight` is undefined for two unrelated reasons: a transport that
/// cannot report turn state (ollama, gemini ACP — treated as "still
/// working"), and a process on which no turn has ever *started*. `spawnFor`
/// never stamps the field and a prewarm never writes stdin, so an unused
/// prewarm sits at undefined for its whole life. Left as-is, that trips
/// `shouldReapIdle`'s first guard before `canResume` is ever read — which
/// made the reap's `unusedPrewarm` allowance dead code, and an unused
/// prewarm immortal: exactly the leak that allowance was written to close.
///
/// A never-used prewarm has no turn by definition, so resolve it here
/// rather than flipping the stamp in `spawnFor`: `hasWorkInFlight` and
/// `staleRunningReason` read the same field and want the conservative
/// "assume busy" reading for a freshly spawned process.
export function reapTurnInFlight(args: {
  /// Spawned by `prewarm` and not yet used for a real turn.
  prewarmed?: boolean;
  turnInFlight?: boolean;
}): boolean | undefined {
  if (args.prewarmed) return false;
  return args.turnInFlight;
}

export function shouldReapIdle(args: {
  /// Whether the backend still owes output for the current turn. Undefined
  /// for transports that don't track it — treated as "still working".
  turnInFlight?: boolean;
  /// A prompt is on screen waiting for the user. Killing the process now
  /// would strand the dialog and lose the turn.
  hasPendingPrompts: boolean;
  /// Whether the next send can pick the thread back up — a sessionId to
  /// `--resume`, or (codex exec) a transcript we replay ourselves. Without
  /// one, reaping isn't a memory optimization, it's silent history loss.
  canResume: boolean;
  /// Last time anything happened on this conversation.
  lastActivityAt: number;
  /// Configured timeout in minutes; 0 (or negative) disables reaping.
  timeoutMinutes: number;
  now: number;
}): boolean {
  if (args.timeoutMinutes <= 0) return false;
  if (args.turnInFlight !== false) return false;
  if (args.hasPendingPrompts) return false;
  if (!args.canResume) return false;
  return args.now - args.lastActivityAt >= args.timeoutMinutes * 60_000;
}

/// Why a conversation's running state can no longer be cleared by an
/// incoming event, or null if it's a legitimately busy turn. Deliberately
/// conservative: a long tool call (a test suite, a big build) is silent for
/// minutes at a time, so silence alone is never enough — we also need to
/// know that nothing is left to produce the closing event.
export function staleRunningReason(args: {
  /// Activity label we last published for the conversation.
  label?: string;
  /// When the conversation flipped from idle to running.
  since: number;
  /// Last event of any kind seen for the conversation.
  lastEventAt: number;
  /// Whether any transport (subprocess, ollama/gemini session, in-flight
  /// broker prep, or a live reviewer round) could still speak for it.
  hasTransport: boolean;
  /// Whether the backend still owes output for this turn. Undefined for
  /// transports that don't track it (ollama, gemini ACP) — treated as
  /// "still working", i.e. never stale on this rule alone.
  turnInFlight?: boolean;
  /// Whether a reviewer round is actually running right now.
  reviewerRunning?: boolean;
  now: number;
}): string | null {
  if (!args.hasTransport) {
    // Grace period: several send paths flip the indicator on before the
    // subprocess/session lands in its map.
    if (args.now - args.since < NO_TRANSPORT_GRACE_MS) return null;
    return 'no live transport for this conversation';
  }
  const silentMs = args.now - args.lastEventAt;
  if (silentMs <= BACKGROUND_TASK_IDLE_MS) return null;
  if (args.reviewerRunning) return null;
  // The backend closed out the turn (`result` landed) and no reviewer is
  // running, so nothing outside this process is going to speak again. What
  // remains is our own bookkeeping — a wait on a detached agent's
  // `completed` notification, or a hand-off that lost its release — and it
  // has been quiet long enough to call it.
  if (args.turnInFlight === false) {
    const what = args.label === AGENT_WORKING_LABEL ? 'background agent' : `"${args.label ?? ''}"`;
    return `turn already ended; ${what} silent for ${Math.round(silentMs / 1000)}s`;
  }
  return null;
}

/// What the runner last told the renderer about a conversation's activity,
/// plus the timing needed to spot a state that can no longer be cleared by
/// an incoming event. See `reconcileRunning`.
interface RunningRecord {
  label?: string;
  /// When the conversation first flipped to running (not updated by
  /// subsequent label changes within the same busy stretch).
  since: number;
  /// Last event of any kind we saw for this conversation.
  lastEventAt: number;
}

/// True once an AskUserQuestion tool_use's inputJSON actually carries a
/// non-empty `questions` array. A streaming snapshot or a consolidated
/// message with omitted input parses to `{}`, which would otherwise pass
/// the presence check below and end the turn before there's anything for
/// the question card to render, leaving the UI on its empty-options
/// fallback until the process is already dead.
export function askUserQuestionHasData(inputJSON: string): boolean {
  try {
    const parsed = JSON.parse(inputJSON);
    return Array.isArray(parsed?.questions) && parsed.questions.length > 0;
  } catch {
    return false;
  }
}

/// SHA-256 hex of a synthetic collab pingPrompt, used to mark it for
/// skip-on-replay. Hashing keeps `Conversation.syntheticPrompts` bounded
/// at 64 chars/entry regardless of prompt size, so a long collab
/// session can't bloat persisted state.
function hashSyntheticPrompt(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex');
}

/// True when `binary` starts with a `#!` shebang, i.e. it's an
/// interpreter script (e.g. npm's `#!/usr/bin/env node` codex) rather
/// than a self-contained native executable. Used to break codex-version
/// ties toward the native binary, which has no `node`-on-PATH dependency.
function isShebangScript(binary: string): boolean {
  try {
    const fd = fs.openSync(binary, 'r');
    try {
      const buf = Buffer.alloc(2);
      const read = fs.readSync(fd, buf, 0, 2, 0);
      return read === 2 && buf[0] === 0x23 && buf[1] === 0x21; // "#!"
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export interface CodexBinaryCaps {
  hasAppServer: boolean;
  /// [major, minor, patch]; [-1, -1, -1] when unknown (not probed / unparsable).
  version: [number, number, number];
  isScript: boolean;
}

/// True when candidate `a` should be preferred over `b`: a higher version
/// wins, and on a version tie a native binary beats a `#!node` script
/// (which can't run without `node` on PATH). Pure so the selection policy
/// is unit-testable without spawning real binaries.
export function codexCandidateBeats(a: CodexBinaryCaps, b: CodexBinaryCaps): boolean {
  for (let i = 0; i < 3; i++) {
    if (a.version[i] !== b.version[i]) return a.version[i] > b.version[i];
  }
  return !a.isScript && b.isScript;
}

/// From probed (binary, caps) pairs, pick the best app-server-capable
/// binary — newest version, native over script on a tie — or null when
/// none support app-server. Pure: the caller supplies the probed caps.
export function pickBestCodexCandidate(
  candidates: Array<{ binary: string; caps: CodexBinaryCaps }>,
): string | null {
  let best: { binary: string; caps: CodexBinaryCaps } | null = null;
  for (const c of candidates) {
    if (!c.caps.hasAppServer) continue;
    if (!best || codexCandidateBeats(c.caps, best.caps)) best = c;
  }
  return best?.binary ?? null;
}

/// When a live conversation is torn down to apply changed launch params
/// (model / permission mode / cwd / transport), the respawn must resume
/// the same backend session or all prior context is lost. The caller's
/// sessionId wins when present — the normal chat path threads
/// `conv.sessionId` through on every send. Otherwise fall back to the
/// sessionId the live process captured off the stream, so callers that
/// don't track it themselves (e.g. the flow hijack chat, where bumping a
/// participant's model is the entire point) resume instead of starting a
/// brand-new, context-free session.
export function resumeSessionAfterParamChange(
  callerSessionId: string | undefined,
  liveSessionId: string | undefined,
): string | undefined {
  return callerSessionId || liveSessionId;
}

/// Whether `active` is still the process a conversation runs on. Output and
/// exits from any other process (one killed to respawn) must not touch the
/// conversation: not its running state, not its errors, not its retries.
export function isCurrentProcess<T>(registered: T | undefined, active: T): boolean {
  return registered === active;
}

/// Whether a child process's 'error' is a signal that couldn't be delivered
/// (Node emits it from `kill()`, with `syscall: 'kill'`), rather than the
/// process failing to start or dying.
export function isSignalError(err: NodeJS.ErrnoException): boolean {
  return err.syscall === 'kill';
}

/// The frames that emitted a conversation's "idle", for the session log.
/// A flow reads that event as its step finishing, so when a step ends early
/// this line is what says which code path ended it.
export function idleSourceFrames(stack: string | undefined): string {
  return (stack ?? '')
    .split('\n')
    .slice(1)
    .map((l) => l.trim().replace(/^at /, ''))
    // The emit wrapper and this logger are always on top; skip them.
    .filter((l) => l && !/logIdleSource|RunnerManager\.emit|this\.emit/.test(l))
    .slice(0, 3)
    .map((l) => l.replace(/\(?(?:[^()\s]*[\\/])?([^\\/()\s]+:\d+):\d+\)?$/, '($1)'))
    .join(' < ');
}

function logIdleSource(conversationId: UUID): void {
  log('info', 'runner.idle', `conv=${conversationId} from ${idleSourceFrames(new Error().stack)}`);
}

/// The end of a CLI's stderr, for the session log: redacted, one line,
/// capped. The log is shown to managers in the console (run Logs).
export function stderrTailForLog(stderr: string, max = 400): string {
  const tail = stderr.trim().slice(-max).replace(/\s+/g, ' ');
  return redactSecrets(tail, collectKnownSecretValues(process.env)).text;
}

/// A conversation's turn is still owed: a send is preparing its launch, or
/// its current process took a turn that hasn't returned a result. While it
/// is, a "turn over" for the conversation can't be about that turn.
export function turnPending(args: { sendPending: boolean; turnInFlight: boolean | undefined }): boolean {
  return args.sendPending || args.turnInFlight === true;
}

/// Whether a closing process may report its conversation idle (running:false).
/// Only the conversation's CURRENT process may: a superseded one — killed to
/// apply changed launch params, then draining asynchronously — closes while a
/// replacement turn is already live on the same conversation, and that turn
/// owns the running state. Letting the dead process speak for the conversation
/// makes the flow runtime mistake its close for the new step's finish, which
/// fails the step off an empty buffer ("produced no <output>") while the real
/// turn is still working. `claudeSendPending` covers the same hazard one step
/// earlier, when the replacement Claude send is still preparing its broker and
/// hasn't registered a process yet. Explicit stop() emits its own
/// running:false, so staying quiet here never strands the indicator.
export function shouldSkipIdleOnClose(args: {
  isCurrent: boolean;
  backend: Backend;
  claudeSendPending: boolean;
}): boolean {
  if (!args.isCurrent) return true;
  return args.backend === 'claude' && args.claudeSendPending;
}

/// Whether tearing down a conversation's process should also release its
/// Claude permission broker registration.
///
/// It must NOT when the caller is killing the process only to relaunch the
/// same conversation with changed argv. `prepareClaudeBroker` runs before
/// `sendSubprocess` and is the only thing that registers a session, but the
/// respawn happens synchronously inside `sendSubprocess` — so releasing here
/// unlinks the mcp-config file and drops `claudeMcpByConv` with no chance to
/// re-register before `spawnFor` reads it. `buildArgs` then omits
/// `--mcp-config` and `--permission-prompt-tool` silently, and the replacement
/// process has no way to ask for permission for the rest of the session.
///
/// Holding the registration across a respawn is safe: the config file carries
/// only the broker port, token and conversation id — nothing about the argv
/// that changed — and the broker rebinds `session.socket` when the new helper
/// authenticates, with its close handler guarded on socket identity so the
/// dying helper can't unbind its replacement.
export function shouldReleaseClaudeBroker(args: {
  backend: Backend;
  /// True when the caller relaunches this same conversation synchronously
  /// after the kill, rather than ending it.
  respawning: boolean;
}): boolean {
  return args.backend === 'claude' && !args.respawning;
}

/// Re-exported from `./backendPaths`, where it now lives so the JSON-RPC
/// backend clients (`geminiAcp`, `codex-app-server`) can share it without an
/// import cycle back through this file. Kept exported here for the existing
/// callers and `runner.test.ts`.
export { spawnFailureMessage };

/// Turn a per-turn MCP allowlist into the flags the claude spec understands.
///
/// Three states, and the empty one carries the point: `undefined` inherits
/// the user's whole config (every caller that never asked for scoping), a
/// list that resolves to at least one configured server becomes an inline
/// `--mcp-config`, and a list that resolves to NOTHING — deliberately empty,
/// or naming servers the user has since removed — collapses to plain
/// `--strict-mcp-config`, which loads none at all. That last case must not
/// fall back to "inherit everything": a worker asking for one server it no
/// longer has should get zero, not seven.
///
/// Only claude can be NARROWED this way today. An empty list is expressible
/// on any backend — that's plain strict — but a backend with no way to say
/// "these three" inherits everything rather than losing them all: stripping
/// tools a job needs breaks the worker, where paying for tools it doesn't
/// only costs what this feature was already costing yesterday.
export function resolveMcpScope(
  args: { backend: Backend; cwd: string; mcpAllowlist?: string[]; skipGlobalMcp?: boolean },
): { skipGlobalMcp?: boolean } {
  const allowlist = effectiveMcpAllowlist(args.mcpAllowlist);
  if (!allowlist) return { skipGlobalMcp: args.skipGlobalMcp };
  if (allowlist.length === 0) return { skipGlobalMcp: true };
  return args.backend === 'claude' ? { skipGlobalMcp: true } : { skipGlobalMcp: args.skipGlobalMcp };
}

let sandboxUnsupportedLogged = false;

/// Whether this send's backend process goes inside the Seatbelt write jail.
/// Exported for tests; `platform` is injectable for the same reason.
///
/// Codex is jailed only when its OWN sandbox is off (`danger-full-access`,
/// i.e. bypassPermissions). Seatbelt profiles cannot nest: verified on
/// macOS 26, `codex exec -s workspace-write` under an outer sandbox-exec
/// fails every shell call with "Operation not permitted", while
/// `-s danger-full-access` works. Under the other modes codex's own
/// workspace-write sandbox already confines writes to the cwd.
export function shouldSandboxSpawn(
  args: Pick<SendArgs, 'sandboxFsWrites' | 'backend' | 'permissionMode'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (args.sandboxFsWrites !== true) return false;
  if (args.backend === 'ollama') return false;
  if (!sandboxSupported(platform)) {
    if (!sandboxUnsupportedLogged) {
      sandboxUnsupportedLogged = true;
      log('info', 'runner.sandbox', `write-sandboxing for flow steps is not available on ${platform} yet; spawning unwrapped`);
    }
    return false;
  }
  if (args.backend === 'codex') {
    return codexTransportPermissions(args.permissionMode).sandbox === 'danger-full-access';
  }
  return true;
}

/// Where a jailed conversation's package-manager caches go. The jail denies
/// writes to `~/.npm` and friends, so npm and uv are pointed at a writable
/// per-conversation scratch dir instead. `root` is injectable for tests.
export function sandboxScratchDir(conversationId: string, root: string = os.tmpdir()): string {
  return path.join(root, 'overcli-sandbox', conversationId);
}

/// How long a scratch dir may sit untouched before the startup sweep takes
/// it. A flow participant's conversation is rarely deleted, so `release`
/// alone would leave most of them behind for good.
const SANDBOX_SCRATCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/// Delete one conversation's scratch dir. Best-effort and async: it is only
/// a cache, and an npm cache can be big enough that a sync rm would stall
/// the main process.
export function removeSandboxScratch(conversationId: string, root?: string): Promise<void> {
  return fs.promises
    .rm(sandboxScratchDir(conversationId, root), { recursive: true, force: true })
    .catch((err) => log('warn', 'runner.sandbox', `could not remove scratch for conv=${conversationId}`, err));
}

/// Delete every scratch dir not touched within `maxAgeMs`, skipping the ids
/// in `keep` (conversations with a live process). `spawnFor` bumps a dir's
/// mtime on each jailed launch, so age measures disuse, not creation.
export async function sweepSandboxScratch(
  keep: ReadonlySet<string>,
  now = Date.now(),
  maxAgeMs = SANDBOX_SCRATCH_MAX_AGE_MS,
  root: string = os.tmpdir(),
): Promise<string[]> {
  const base = path.join(root, 'overcli-sandbox');
  let names: string[];
  try {
    names = await fs.promises.readdir(base);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (keep.has(name)) continue;
    try {
      const st = await fs.promises.stat(path.join(base, name));
      if (now - st.mtimeMs < maxAgeMs) continue;
      await fs.promises.rm(path.join(base, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Raced with another sweep or a launch; leave it for next time.
    }
  }
  return removed;
}

/// The tools a read-only Codex turn stands in for: its sandboxed shell reads
/// like Read/Glob/Grep/LS, and it has its own web search. Web fetches get no
/// network in the read-only sandbox, so they come out narrower, never wider.
export const CODEX_READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch']);

/// Whether a Codex turn held to reading gives no more than `enabledTools`:
/// reads, and some of them. Shell entries (`Bash`, `Bash(git log:*)`, a
/// worker's per-repo git reads, `Bash(npm test:*)`) count when Read is on the
/// list too: Codex's read-only sandbox lets no command write or reach the
/// network, and a turn that may Read any file learns nothing new from a
/// command that can only read. Anything else (Edit, Write, a tool Codex
/// lacks) is more than the sandbox can stand in for.
export function codexReadsOnly(enabledTools: string[] | undefined): boolean {
  if (!enabledTools?.length) return false;
  const shell = (t: string) => /^Bash(\(.*\))?$/s.test(t);
  if (enabledTools.some(shell) && !enabledTools.includes('Read')) return false;
  return enabledTools.every((t) => CODEX_READ_TOOLS.has(t) || shell(t)) && enabledTools.some((t) => ['Read', 'Glob', 'Grep', 'LS'].includes(t));
}

/// The allowlist as the launch should honour it. An account connector
/// ("claude.ai Gmail") lives on the user's Claude account, not in any config
/// file, and `--strict-mcp-config` drops every one of them — so a list that
/// names one cannot be enforced by strict mode without removing the very
/// server it asks for. Such a list widens to no restriction: loading servers
/// the job does not touch costs time, losing its mailbox breaks the job.
///
/// Strict mode is dropped for a connector list, but config-file servers not
/// on it are still blocked, via `--disallowedTools` — see `mcpBlockedTools`.
export function effectiveMcpAllowlist(list: string[] | undefined): string[] | undefined {
  if (!list) return undefined;
  return list.some(isAccountConnector) ? undefined : list;
}

/// The `--disallowedTools` names for a turn whose allowlist names an account
/// connector — the one case `effectiveMcpAllowlist` cannot narrow via
/// `--strict-mcp-config` and still has something left to keep off-limits.
export function mcpBlockedTools(args: Pick<SendArgs, 'backend' | 'mcpAllowlist' | 'cwd'>): string[] | undefined {
  if (args.backend !== 'claude' || !args.mcpAllowlist?.some(isAccountConnector)) return undefined;
  let seen: string[] = [];
  try {
    // Every server ever reported, not just recent ones: a connector that
    // aged out of the offer list must still be refused if it comes back.
    seen = knownMcpServers();
  } catch {
    // No record yet (or no host in a test): config files still count.
  }
  return blockedMcpServerTools(args.mcpAllowlist, args.cwd, undefined, seen);
}

/// Servers kept off the turn, plus calls its worker's scope refuses, plus the
/// credential files an org server keeps from every process (credentialGuard.ts).
function deniedTools(args: Pick<SendArgs, 'backend' | 'mcpAllowlist' | 'cwd' | 'mcpDeniedTools'>): string[] | undefined {
  const all = [...(mcpBlockedTools(args) ?? []), ...(args.backend === 'claude' ? [...(args.mcpDeniedTools ?? []), ...credentialDenyRules()] : [])];
  return all.length ? [...new Set(all)] : undefined;
}

/// A path segment that reads as a token: long, one run of letters, digits,
/// `-` and `_`, with a digit in it (or very long). "mcp", "v1" and "sse"
/// are not; "a8f3…" and a signed key are.
const TOKEN_SEGMENT = /^(?=.*\d)[A-Za-z0-9_-]{16,}$|^[A-Za-z0-9_.-]{32,}$/;

/// Whether a remote address itself carries a credential: a user:password,
/// a query string (`?token=…`), or a token-like path segment
/// (`/s/<secret>/mcp`). Such an address goes through the relay too.
export function urlCarriesCredentials(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.username || u.password || u.search) return true;
    return u.pathname.split('/').some((segment) => TOKEN_SEGMENT.test(segment));
  } catch { return true; }
}

/// Whether a tool's config can hold a credential, so a run's temp config
/// must carry a relay descriptor for it instead: a command's env and args
/// (a token is often an argument), a remote address's headers or a token in
/// the address itself, and the gateway's per-run key. A plain remote
/// address with no headers has nothing to hide, and may be one the CLI
/// signs in to itself, which only it can do.
export function toolCarriesCredentials(config: McpServerConfig): boolean {
  if (typeof config.command === 'string') return true;
  if (config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers) && Object.keys(config.headers).length) return true;
  if (typeof config.url !== 'string') return false;
  return /^http:\/\/127\.0\.0\.1:\d+\/t\//.test(config.url) || urlCarriesCredentials(config.url);
}

/// The tools on an allowlist the relay serves, as the relay should start
/// them. While workers run as a user of their own, they can write the
/// config and a repo brings its own `.mcp.json`, so neither may say what the
/// server starts: a tool the server wrote is relayed as it pinned it
/// (mcpConfig.ts), whatever now sits under its name, and any other command
/// tool goes to the worker's CLI, which starts it as the worker.
export function relayedTools(servers: Record<string, McpServerConfig>, databases: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  const isolated = !!activeWorkerUser();
  const out: Record<string, McpServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    if (name in databases) {
      // The database tool's entry is already the pinned one, bound to the
      // run (overdbBinding.ts). Checked again here: nothing a worker can
      // write may reach the relay under this name either.
      if (isolated && !pinnedClaudeTool(name)) continue;
      out[name] = config;
      continue;
    }
    if (isolated) {
      const pinned = pinnedClaudeTool(name);
      if (pinned) { out[name] = pinned; continue; }
      if (typeof config.command === 'string') continue;
    }
    if (toolCarriesCredentials(config)) out[name] = config;
  }
  return out;
}

/// The write jail's profile for this send, written under `dir`, or null when
/// the send isn't jailed (see `shouldSandboxSpawn`). `dir` must lie outside
/// every writable root: a jailed step that could edit the profile would
/// rewrite the jail of the next one.
export function seatbeltProfileFor(
  args: Pick<SendArgs, 'backend' | 'cwd' | 'conversationId'> & Partial<Pick<SendArgs, 'sandboxFsWrites' | 'permissionMode' | 'allowedDirs'>>,
  dir: () => string = () => path.join(host().dataDir(), 'seatbelt'),
): { profile: string; roots: ReturnType<typeof sandboxRootsFor> } | null {
  if (!shouldSandboxSpawn({ backend: args.backend, sandboxFsWrites: args.sandboxFsWrites, permissionMode: args.permissionMode ?? 'default' })) return null;
  const roots = sandboxRootsFor({
    backend: args.backend,
    cwd: args.cwd,
    extraWritable: args.allowedDirs ?? [],
    extraRepos: resolveSymlinkWritableRoots(args.cwd),
  });
  return { profile: writeSeatbeltProfile(roots, dir()), roots };
}

/// How the run's relayed stdio tools start: in the run's folder, and inside
/// the run's write jail when the run has one. The relay lives in the app,
/// outside every jail, so this is what keeps a tool the model drives (or a
/// tool a run planted in its own `.mcp.json`) as confined as the run itself.
export function relayLaunchFor(
  args: Pick<SendArgs, 'backend' | 'cwd' | 'conversationId'> & Partial<Pick<SendArgs, 'sandboxFsWrites' | 'permissionMode' | 'allowedDirs'>>,
  profileDir?: () => string,
): RunLaunch {
  const jail = seatbeltProfileFor(args, profileDir);
  // Workers can write the run's folder and the shared HOME, where a planted
  // .npmrc, node_modules or config would steer the tool the server starts.
  // A tool started for them gets a folder and HOME only the server writes.
  const home = activeWorkerUser() ? relayToolHome() : undefined;
  return { cwd: home ?? args.cwd, ...(home ? { home } : {}), ...(jail ? { sandboxProfile: jail.profile } : {}) };
}

/// The server's own folder its relayed tools start in while workers run as
/// a user of their own: under the data dir, which workers can't write.
function relayToolHome(): string {
  const dir = path.join(host().dataDir(), 'tool-home');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/// The MCP servers a Gemini chat's ACP session is opened with: overgo through
/// the run tool relay when the chat gets it, in ACP's stdio shape.
export function geminiMcpServers(args: Pick<SendArgs, 'conversationId'> & Partial<Pick<SendArgs, 'interactive' | 'flowStep'>>): Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> {
  return Object.entries(orgChatRelayServers(args)).map(([name, s]) => ({
    name,
    command: s.command,
    args: s.args,
    env: Object.entries(s.env).map(([k, value]) => ({ name: k, value })),
  }));
}

/// A run's own tools, each gateway one carrying a key bound to the run
/// (toolGateway.ts), so the gateway knows whose call it is. A run on the
/// whole config gets just its gateway tools here, on top of that config.
/// A run on an allowlist gets every tool on it, and each one that could
/// carry a credential as a relay descriptor (runToolRelay.ts), so the temp
/// config the CLI reads never holds a tool's env, args or headers.
export function selectedClaudeMcpConfig(
  args: Pick<SendArgs, 'backend' | 'mcpAllowlist' | 'cwd' | 'conversationId' | 'skipGlobalMcp' | 'turbo'> & Partial<Pick<SendArgs, 'sandboxFsWrites' | 'permissionMode' | 'allowedDirs' | 'interactive' | 'flowStep'>>,
  profileDir?: () => string,
): string {
  if (args.backend !== 'claude') return '';
  const allowlist = effectiveMcpAllowlist(args.mcpAllowlist);
  if (allowlist) {
    const raw = bindToolGateway(buildClaudeMcpConfigArg(allowlist, args.cwd) ?? '', args.conversationId);
    // The server's own tool on a worker's run (toolGateway.ts), beside its allowlist.
    const builtin = builtinGatewayTools(args.conversationId);
    if (!raw && !Object.keys(builtin).length) { bindRunTools({}, args.conversationId); return ''; }
    try {
      const configured: Record<string, McpServerConfig> = { ...(raw ? JSON.parse(raw).mcpServers ?? {} : {}), ...builtin };
      const databases = overdbToolsForRun(() => configured, args.conversationId);
      const servers: Record<string, McpServerConfig> = { ...configured, ...databases };
      const relay = relayedTools(servers, databases);
      const direct = Object.fromEntries(Object.entries(servers).filter(([name]) => !(name in relay)));
      return JSON.stringify({ mcpServers: { ...direct, ...bindRunTools(relay, args.conversationId, relayLaunchFor(args, profileDir)) } });
    } catch { throw new Error('Could not configure the run’s tool relay.'); }
  }
  if (args.skipGlobalMcp || args.turbo) return '';
  const bound = {
    // Command tools whose env the server keeps sealed: the config's entry has
    // no credentials, so the run gets the real tool through the relay.
    ...sealedClaudeTools(readClaudeMcpServers(args.cwd)),
    ...boundGatewayTools(() => readClaudeMcpServers(args.cwd), args.conversationId),
    ...overdbToolsForRun(() => readClaudeMcpServers(args.cwd), args.conversationId),
    ...builtinGatewayTools(args.conversationId),
    // overgo, for a chat with "Let my chats reach overgo" on: its token stays
    // in the relay, never in the config the CLI reads (orgChatTools.ts).
    ...orgChatTools(args),
  };
  return Object.keys(bound).length ? JSON.stringify({ mcpServers: bindRunTools(bound, args.conversationId, relayLaunchFor(args, profileDir)) }) : '';
}

/// The MCP servers a Codex run gets, as config overrides, when its servers are
/// narrowed: on an allowlist (a worker's run), with the user's servers
/// skipped, or for a turn that only reads. The same set a Claude run on that
/// allowlist gets (`selectedClaudeMcpConfig`) in place of every server Codex
/// would load from its own config files (codexMcp.ts). A read-only turn gets
/// its relayed tools alone, in the relay's read-only mode (`oneShot`): an
/// unrelayed one would run with nothing between its calls and the model.
/// On a server (the gate installed, or workers running as their own user) a
/// run with no allowlist gets none of the servers in Codex's shared config,
/// which carry the server's credentials. It gets what a Claude run with no
/// list gets, every tool the org configured, built as an allowlist of all of
/// them: those that carry a credential through the relay, so the config Codex
/// reads holds none. Without that a worker with every tool ran on Codex with
/// none of them. Only a run with no list at all gets every tool: a list that
/// names account connectors gets its other servers.
/// Undefined: nothing narrows it, Codex loads its config as it is.
export function codexMcpConfig(
  args: Pick<SendArgs, 'backend' | 'mcpAllowlist' | 'cwd' | 'conversationId' | 'skipGlobalMcp'> & Partial<Pick<SendArgs, 'sandboxFsWrites' | 'permissionMode' | 'allowedDirs' | 'readOnlyTools'>>,
  env: NodeJS.ProcessEnv,
  profileDir?: () => string,
): Record<string, unknown> | undefined {
  if (args.backend !== 'codex') return undefined;
  // A list that names a Claude account connector reads as no list
  // (`effectiveMcpAllowlist`), and Claude narrows it again by blocking every
  // other server (`mcpBlockedTools`). Codex has no such step and can't reach
  // those connectors: it gets the list without them, never every tool.
  const allowlist = args.mcpAllowlist ? args.mcpAllowlist.filter((name) => !isAccountConnector(name)) : undefined;
  const onServer = codexGateInstalled() || !!activeWorkerUser();
  if (!allowlist && !args.skipGlobalMcp && !args.readOnlyTools && !onServer) return undefined;
  let servers: Record<string, McpServerConfig> = {};
  let databases: Record<string, McpServerConfig> = {};
  try {
    // The org's tools by name from the server's own config, not the run's
    // folder, where a worker could add one.
    const list = allowlist ?? (onServer && !args.skipGlobalMcp ? Object.keys(readClaudeMcpServers()) : undefined);
    if (list) {
      const raw = list.length ? bindToolGateway(buildClaudeMcpConfigArg(list, args.cwd) ?? '', args.conversationId) : '';
      const configured: Record<string, McpServerConfig> = { ...(raw ? JSON.parse(raw).mcpServers ?? {} : {}), ...builtinGatewayTools(args.conversationId) };
      databases = overdbToolsForRun(() => configured, args.conversationId);
      servers = { ...configured, ...databases };
    }
  } catch {
    throw new Error('Could not configure the run’s tool relay.');
  }
  const relay = relayedTools(servers, databases);
  const direct = args.readOnlyTools ? {} : Object.fromEntries(Object.entries(servers).filter(([name]) => !(name in relay)));
  const relayed = bindRunTools(relay, args.conversationId, relayLaunchFor(args, profileDir));
  const { config, skipped } = codexMcpOverrides({
    configured: codexConfiguredServers(env, args.cwd),
    direct,
    relayed,
    relayEnv: runToolRelayEnv(args.conversationId),
  });
  if (skipped.length) log('warn', 'runner.codex', `conv=${args.conversationId} left out ${skipped.join(', ')}: Codex can't run ${skipped.length === 1 ? 'it' : 'them'} that way.`);
  return config;
}

/// What the relay token a spawn's env carries is, without keeping the token:
/// a changed one means the resident process holds a dead token.
function relayKeyOf(conversationId: string): string {
  const token = runToolRelayEnv(conversationId).OVERCLI_TOOL_RELAY_TOKEN;
  return token ? createHash('sha256').update(token).digest('hex').slice(0, 16) : '';
}

export function claudeMcpLaunchFingerprint(
  args: Pick<SendArgs, 'backend' | 'mcpAllowlist' | 'skipGlobalMcp' | 'turbo' | 'cwd'>,
  selectedConfig: string,
): string {
  if (args.backend !== 'claude') return '';
  // An empty selected config has two opposite meanings: undefined allowlist
  // inherits the user's global servers, while [] (or unresolved names) pairs
  // an empty config with --strict-mcp-config and loads none. Keep that mode in
  // the launch identity so a warm unrestricted process cannot be reused for a
  // later fail-closed turn. skipGlobalMcp is included for callers that request
  // strict mode directly; turbo is already compared separately but belongs to
  // the effective MCP scope too.
  const strict = !!(args.turbo || args.skipGlobalMcp || effectiveMcpAllowlist(args.mcpAllowlist) !== undefined);
  let sourceDigest = '';
  try {
    const source = strict ? buildClaudeMcpConfigArg(effectiveMcpAllowlist(args.mcpAllowlist) ?? [], args.cwd) ?? '' : JSON.stringify(readClaudeMcpServers(args.cwd));
    sourceDigest = createHash('sha256').update(source).digest('hex');
  } catch {}
  return JSON.stringify({ strict, selectedConfig, sourceDigest, blocked: mcpBlockedTools(args) ?? [] });
}

export function sanitizeSpawnArgs(spawnArgs: string[], prompt?: string): string[] {
  let inMcpConfig = false;
  return spawnArgs.map((arg) => {
    if (arg === '--mcp-config') {
      inMcpConfig = true;
      return arg;
    }
    if (inMcpConfig && !arg.startsWith('--')) return '<mcp config redacted>';
    if (inMcpConfig) inMcpConfig = false;
    if (prompt && arg === prompt) return '<prompt redacted>';
    return arg.length > 120 ? `${arg.slice(0, 120)}…` : arg;
  });
}

/// True when CLI stderr indicates the cached --resume id no longer exists
/// (history wiped, project moved, etc.). Substring-matched against the
/// messages claude/codex/gemini emit for this case. Intentionally broad —
/// `resume` + `not found` co-occurring is treated as stale even when not
/// adjacent — so callers should only feed it stderr from a failed resume.
export function isStaleSessionError(text: string): boolean {
  const t = (text || '').toLowerCase();
  return (
    t.includes('no conversation found with session id') ||
    t.includes('session not found') ||
    (t.includes('resume') && t.includes('not found'))
  );
}

/// True when `claude -p` exited because the permission-prompt-tool we
/// wired (`mcp__overcli__approve`) wasn't among the MCP tools it loaded.
/// Our broker is a stdio MCP server registered via `--mcp-config`; in a
/// config crowded with many other MCP servers, Claude can validate the
/// prompt-tool before our server finishes registering, then bail. The
/// SDK transport approves via a direct in-process callback with no broker,
/// so this is the signal to fall the conversation back to it.
export function isBrokerPromptToolMissingError(text: string): boolean {
  const t = (text || '').toLowerCase();
  return (
    t.includes('mcp__overcli__approve') &&
    t.includes('permission-prompt-tool') &&
    t.includes('not found')
  );
}

/// Whether this send would cancel a flow step that is still generating.
///
/// `sendOllama` aborts whatever is in flight so a new chat message supersedes
/// the previous one — right for ordinary chat, disastrous during a flow. The
/// run pane's composer says "your messages don't advance the flow", which
/// reads as a promise that typing is harmless; instead it silently destroyed
/// minutes of local generation (observed as a step dying at 0.0s with "Ollama
/// error: aborted" the moment a message was sent). Flow-driven turns still
/// supersede each other, and plain chat is unchanged.
export function hijackWouldCancelFlowStep(
  session: { inFlight?: unknown; flowStepInFlight?: boolean },
  send: { flowStep?: boolean },
): boolean {
  return !!session.inFlight && !!session.flowStepInFlight && !send.flowStep;
}

/// Claude Code `ask` rules for a chat turn: the risky commands that must
/// get a card even past an allow rule already in the user's settings.json.
/// Not in bypass mode — that mode is the user saying "don't ask" — and not
/// for unattended sends, where nobody would see the card.
export function chatAskRules(args: Pick<SendArgs, 'interactive' | 'backend' | 'permissionMode'>): string[] | undefined {
  if (!args.interactive || args.backend !== 'claude' || args.permissionMode === 'bypassPermissions') return undefined;
  return riskyAskRules();
}

/// Narration is Claude-only: it's a system-prompt addition, and the other
/// backends have nowhere equivalent to put it.
function narrateFor(args: Pick<SendArgs, 'backend' | 'narrate'>): boolean {
  return args.backend === 'claude' && !!args.narrate;
}

interface SendArgs {
  conversationId: UUID;
  prompt: string;
  backend: Backend;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  sessionId?: string;
  effortLevel?: EffortLevel;
  /// Set by the flow runtime on step-driven sends. Distinguishes a step's
  /// own turn from a user hijack typed into the run pane's composer, so the
  /// hijack can be refused rather than aborting the step.
  flowStep?: boolean;
  /// Set at the IPC boundary for sends that come from the app's own
  /// composer, where a person is watching. Turns on the chat permission
  /// policy (see permissionPolicy.ts): reads go through without a card,
  /// risky commands always get one. Flow steps, watches and hidden one-shots
  /// leave it unset and keep the name-only behaviour they're built around.
  interactive?: boolean;
  /// Run the backend CLI inside an OS write jail (macOS Seatbelt) that only
  /// lets it write its cwd, the repo's git dir, temp dirs, the extra
  /// `allowedDirs` and the CLI's own state dirs. Set by the flow runtime on
  /// every flow-owned send when `AppSettings.sandboxFlowWrites` is on; chat
  /// never sets it. See src/main/sandbox/seatbeltProfile.ts.
  sandboxFsWrites?: boolean;
  /// Per-send turbo override. Undefined defers to the global setting;
  /// flow steps set it explicitly from `step.turbo`.
  turbo?: boolean;
  /// Per-send Claude in Chrome override. Undefined defers to the global
  /// `claudeChrome` setting; the renderer sets it from `conversation.chrome`.
  chrome?: boolean;
  /// Append the narration directive to Claude's system prompt. Set by the
  /// renderer for output levels above quiet. See shared/transcriptLevel.ts.
  narrate?: boolean;
  /// See the note on `oneShot`'s `skipGlobalMcp`.
  skipGlobalMcp?: boolean;
  /// See the note on `oneShot`'s `mcpAllowlist`.
  mcpAllowlist?: string[];
  /// MCP calls this turn may not make (a worker's tool scope), refused by the
  /// CLI itself whatever the permission mode. claude only.
  mcpDeniedTools?: string[];
  /// Codex only, set by `oneShot`: this turn only reads. Its relayed tools
  /// show and run read-only tools alone, and no unrelayed one loads.
  readOnlyTools?: boolean;
  /// Codex only: held by overcli's gate hook (codexGate.ts) instead of its
  /// own sandbox. Set by the runner, never by a caller.
  codexGated?: boolean;
  codexRolloutPaths?: string[];
  attachments?: Attachment[];
  reviewBackend?: string | null;
  reviewMode?: 'review' | 'collab' | null;
  reviewModel?: string | null;
  reviewPersona?: PersonaKey | null;
  /// Persisted reviewer session ids per backend (from a prior app
  /// session). See ReviewerManager — used as a warm-resume hint
  /// across restarts. Today only the `claude` slot is populated.
  reviewerSessionIds?: Partial<Record<Backend, string>>;
  collabMaxTurns?: number | null;
  reviewOllamaModel?: string | null;
  reviewYolo?: boolean | null;
  allowedDirs?: string[];
  localUserId?: string;
  /// Visible-bubble override. When set, the on-screen user bubble shows
  /// this text instead of the (possibly noisy) `prompt` the model
  /// actually consumes. Used by flow runtime to hide role + output
  /// scaffolding from the user-facing transcript.
  displayText?: string;
  /// Transport to use for Claude turns. Defaults to 'cli' when omitted.
  /// 'sdk' routes through @anthropic-ai/claude-agent-sdk instead of
  /// spawning `claude -p`. Ignored for non-claude backends.
  claudeTransport?: 'cli' | 'sdk';
  /// Per-call tool allowlist. Currently only honored by the Ollama
  /// backend (it builds its own in-prompt tool catalog and dispatches
  /// calls itself). For Claude/Codex/Gemini/Copilot the tool surface is
  /// controlled by the CLI's permission mode; this field is ignored
  /// there. Undefined = no restriction.
  enabledTools?: string[];
}

interface PermissionResponse {
  requestId: string;
  approved: boolean;
}

interface ActiveProcess {
  proc?: ChildProcessWithoutNullStreams;
  backend: Backend;
  /// Spawned by `prewarm` and not yet used for a real turn. Such a process
  /// holds no conversation state at all, which makes it the one runtime we
  /// can always discard for free — see the reap's `canResume` and
  /// `dropIfPrewarmed`. Cleared by the first `sendSubprocess` that lands
  /// on it.
  prewarmed?: boolean;
  sessionId?: string;
  launchModel: string;
  launchProvider: string;
  /// Resolved turbo at spawn time. Two steps sharing a participant share a
  /// conversation, so a turbo step following a non-turbo one would silently
  /// inherit the wrong launch args without this in the change check.
  launchTurbo: boolean;
  /// Whether this process was launched with the artifact gate open. The
  /// var is read once at spawn, so a mid-conversation toggle has to force a
  /// respawn or the setting silently applies only to new conversations.
  launchArtifacts: boolean;
  /// Whether this process was launched with `--chrome`. The extension
  /// attaches at startup, so like `launchArtifacts` a mid-conversation
  /// toggle has to force a respawn — without this in the change check the
  /// header picker flips, the next turn reuses the resident process, and
  /// the browser tools never appear even though the UI says they should.
  launchChrome: boolean;
  /// Whether this process was launched with the narration directive in its
  /// system prompt. Changing the conversation's output level respawns.
  launchNarrate: boolean;
  /// Whether codex was given network access (`networkFor`). The exec
  /// transport bakes it into argv, so a toggle must respawn; app-server
  /// takes it per turn and hot-swaps like the permission mode does.
  launchNetwork: boolean;
  /// Whether this process was spawned inside the Seatbelt write jail. A jail
  /// is fixed at exec time, so toggling `sandboxFlowWrites`, or a chat
  /// process being reused by a flow step, must respawn.
  launchSandbox: boolean;
  /// Digest of the tool relay token in this process's env (LaunchParams).
  launchRelayKey: string;
  launchPermissionMode: PermissionMode;
  launchAllowedTools: string;
  launchMcpFingerprint?: string;
  /// See LaunchParams.
  launchMcpRevision: number;
  /// Effort this process was spawned with. Claude bakes `--effort` into its
  /// argv and codex into `-c model_reasoning_effort`, so neither can be
  /// changed on a live subprocess — without this stamp a mid-conversation
  /// effort change silently did nothing while the header claimed otherwise.
  /// The codex app-server transport passes effort per turn and hot-swaps
  /// instead of respawning; see `canHotSwap`.
  launchEffort?: EffortLevel;
  stdoutBuffer: string;
  stderrBuffer: string;
  codexAppServerState?: CodexAppServerParserState;
  codexAppServer?: CodexAppServerClient;
  codexMode?: 'exec' | 'app-server';
  /// Set when the model is served by another provider (Ergo on Bedrock):
  /// the model id and provider config codex is given for every turn.
  codexRoute?: ErgoCodexRoute;
  /// Every config override codex starts its thread with: the provider's and
  /// the run's MCP servers.
  codexConfig?: Record<string, unknown>;
  /// Held by overcli's gate hook: no sandbox of Codex's own (codexGate.ts).
  codexGated?: boolean;
  /// Claude Agent SDK client, when this conversation is on the 'sdk'
  /// transport (Settings → Labs → Experimental). Mutually
  /// exclusive with `proc`: SDK turns are driven in-process and have no
  /// subprocess. The runner subscribes to the client's `line` event and
  /// pipes each SDKMessage (stringified) into the standard claudeBackend
  /// `parseChunk` pipeline so event handling is single-sourced.
  claudeSdk?: ClaudeSdkClient;
  /// Whether the SDK client's first turn has been started. Lets the
  /// runner emit a synthetic systemInit fallback only if the SDK doesn't
  /// surface one (it should always, but we don't want to leak that
  /// assumption into the chat UI).
  claudeSdkStarted?: boolean;
  /// Tracks the transport this active record was created with so paramsChanged
  /// can detect a CLI ↔ SDK toggle and respawn.
  claudeTransport?: 'cli' | 'sdk';
  /// Pending permission/approval handlers indexed by requestId / callId.
  /// We look them up on response so the renderer's allow/deny decisions
  /// reach the live subprocess.
  /// `message`: what a refusal tells the model; absent, "denied by user".
  pendingPermissions: Map<string, (approved: boolean, message?: string) => void>;
  /// Prompts the rest of this turn answers without asking: `everything`
  /// after a mid-turn switch to Bypass (the mode itself lands on the next
  /// spawn), `safe` from the card's "Allow rest of turn", which still asks
  /// about risky calls. Cleared when the next turn starts. See allowRestOfTurn.
  allowRestOfTurn?: 'everything' | 'safe';
  /// What the `safe` grant has let through so far this turn, which narrows
  /// what it lets through next (permissionPolicy.ts, `noteRestOfTurn`).
  restOfTurn?: RestOfTurnState;
  pendingCodexApprovals: Map<string, (approved: boolean) => void>;
  pendingUserInputs: Map<string, (answers: Record<string, UserInputAnswer>) => void>;
  /// Accumulated context for the current turn so we can feed the
  /// reviewer ("rebound") a digest of what the primary just did when the
  /// turn completes. Reset on each `result` event.
  currentUserPrompt: string;
  currentAssistantText: string;
  currentToolActivity: string[];
  /// Tool_use_ids of background `Agent`/`Workflow` tasks the primary has
  /// launched this burst that haven't reported `completed` yet. A detached
  /// agent keeps streaming `taskProgress` out-of-band AFTER the launching
  /// turn's `result` fires, so a non-empty set at turn end means "primary
  /// paused waiting on a background agent" — we hold the reviewer/rebound
  /// until it drains rather than reviewing a half-finished step. Cleared
  /// per fresh send; drained by `task_notification` (phase 'completed').
  pendingBackgroundTasks: Set<string>;
  /// Prior turns of (user, assistant) text so the reviewer has the
  /// conversation context, not just the latest exchange. Without this
  /// the reviewer can't tell what e.g. "ok 2" is answering. Pushed at
  /// each new send (just before currentUserPrompt is overwritten).
  priorTurns: { userPrompt: string; assistantText: string }[];
  /// Snapshot of the rebound config that came in with this turn. The
  /// renderer passes it on send; we stash it here so the turn-complete
  /// hook can fire the reviewer without having to re-fetch store state.
  reviewBackend: Backend | null;
  reviewMode: 'review' | 'collab' | null;
  /// Reviewer model override (claude/codex/gemini). See SendArgs.reviewModel.
  reviewModel: string | null;
  /// Reviewer persona key (resolved into a prompt preamble in
  /// reviewer.ts via reboundPresets.PERSONA_PREAMBLES).
  reviewPersona: PersonaKey | null;
  /// Persisted reviewer session ids per backend (warm-resume hints
  /// that survive app restart). Captured from the conv state at send
  /// time and passed through to reviewer.run().
  reviewerSessionIds: Partial<Record<Backend, string>>;
  collabMaxTurns: number;
  /// User-picked Ollama model for the reviewer (when `reviewBackend`
  /// is `ollama`). When null, we fall back to the app-wide default then
  /// the first pulled model.
  reviewOllamaModel: string | null;
  /// Codex-only yolo toggle — see SendArgs.reviewYolo.
  reviewYolo: boolean;
  /// Bumps on each human-originated send so collab loops that kick off
  /// on a stale burst don't keep ping-ponging after the user has moved
  /// on. Reviewer completion compares this to its captured snapshot.
  collabBurst: number;
  /// Number of collab rounds fired in the current burst. Ping-pong
  /// stops when this hits `collabMaxTurns`.
  collabRoundsInBurst: number;
  cwd: string;
  /// Directories this Claude subprocess was launched with `--add-dir` for.
  /// Used by handleClaudeApproval to decide whether a requested path is
  /// already inside the session's scope.
  allowedDirs: string[];
  /// Rules the user "always allowed" during this subprocess's life — a
  /// tool name, or a scoped rule like `Bash(npm test:*)`. The settings.json
  /// write takes effect on the NEXT spawn; this set covers the narrower case
  /// where Claude re-invokes the same tool later in the current turn.
  sessionAllowedTools: Set<string>;
  /// A Codex gate call's open card, by request id: closed if its hook gives
  /// up before anyone answers (`codexCallAbandoned`).
  permissionCards?: Map<string, { eventId: string; info: PermissionRequestInfo }>;
  /// Whether the chat permission policy applies. See SendArgs.interactive.
  guarded: boolean;
  /// Opaque per-backend parser state, owned by the spec via
  /// `BackendSpec.makeParserState()`. The runner only stores it; the
  /// spec's `parseChunk` reads/writes it. Backends that haven't been
  /// migrated to parseChunk yet (codex/gemini) continue to read their
  /// state from named ActiveProcess fields below.
  parserState?: unknown;
  /// Stashed args from the most recent user-initiated send. Used by the
  /// Allow+Add Dir auto-resume path to respawn Claude with updated
  /// `--add-dir` flags and `--resume` the session without making the
  /// user type a fresh message.
  lastSendArgs?: SendArgs;
  /// Rolling stderr tail kept separate from `stderrBuffer` (which is
  /// reset to '' after each line is forwarded as a stream event). The
  /// exit handler reads this so failure messages surface the CLI's real
  /// complaint instead of "Run the CLI manually for details."
  recentStderr: string;
  /// Whether the backend still owes us output for the current turn. Set at
  /// each send, cleared when its `result` event lands. Once it's false the
  /// only thing keeping the running indicator on is our own bookkeeping
  /// (a rebound await, a background-agent wait), so the stale-state sweep
  /// can safely retract an indicator that's been silent since.
  turnInFlight?: boolean;
  /// Last time this conversation did anything — spawned, sent, or produced
  /// output. The idle reap measures its silence from here. See
  /// `shouldReapIdle`.
  lastActivityAt: number;
}

/// Compile-time twin of the runtime guard in `launchParams.test.ts`: every
/// `launch*` field stamped on an ActiveProcess has to be one the reuse check
/// reads. Adding a field to ActiveProcess without adding it to LaunchParams
/// makes this alias resolve to a non-`never` union and stops typechecking,
/// so the next argv-shaping field cannot be forgotten the way `launchChrome`
/// was (#265).
type _AssertNever<T extends never> = T;
type _AllLaunchFieldsCompared = _AssertNever<
  Exclude<Extract<keyof ActiveProcess, `launch${string}`>, keyof LaunchParams>
>;

interface GeminiAcpSession {
  client: GeminiAcpClient;
  sessionId?: string;
  initialized: boolean;
  promptInFlight: boolean;
  /// Follow-up prompts typed while `promptInFlight` is true queue here
  /// instead of racing a second session/prompt alongside the first (Gemini
  /// ACP serializes prompts per-session; an overlapping call would reset
  /// the streaming snapshot and confuse the UI).
  queuedPrompt?: { args: SendArgs; syntheticFromCollab: boolean };
  closing: boolean;
  /// Last time this session did anything. Same role as `ActiveProcess.
  /// lastActivityAt` — the gemini ACP client is a resident subprocess too.
  lastActivityAt: number;
  stderrBuffer: string;
  currentModelId: string;
  currentModeId: string;
  currentAssistantEventId?: string;
  currentAssistantText: string;
  currentThinkingText: string;
  currentToolUses: ToolUseBlock[];
  currentToolUseIndex: Map<string, number>;
  currentAssistantNeedsSplit: boolean;
  currentUserPrompt: string;
  currentToolActivity: string[];
  /// See ActiveProcess.priorTurns — same purpose for the gemini-acp
  /// session (gives the reviewer conversation context, not just the
  /// latest exchange).
  priorTurns: { userPrompt: string; assistantText: string }[];
  reviewBackend: Backend | null;
  reviewMode: 'review' | 'collab' | null;
  reviewModel: string | null;
  reviewPersona: PersonaKey | null;
  reviewerSessionIds: Partial<Record<Backend, string>>;
  collabMaxTurns: number;
  reviewOllamaModel: string | null;
  reviewYolo: boolean;
  collabBurst: number;
  collabRoundsInBurst: number;
  cwd: string;
  /// Spawned inside the Seatbelt write jail. See `shouldSandboxSpawn`.
  sandboxed: boolean;
  /// The runner's MCP revision when it started.
  mcpRevision: number;
  turnStartedAt: number;
  pendingPermissions: Map<
    string,
    {
      requestId: string;
      toolCallId: string;
      options: Array<{ optionId: string; kind: string; name: string }>;
      resolve: (approved: boolean) => void;
    }
  >;
}

/// Ollama sessions are HTTP-based — no child process, no stdin. We keep
/// the chat history in-memory and replay it on every /api/chat call
/// (Ollama has no server-side session state of its own).
interface OllamaSession {
  messages: OllamaChatMessage[];
  /// Parallel to `messages` — index-aligned per-message wallclock
  /// timestamps used when we write the persisted transcript. Necessary
  /// so `loadHistory` can replay messages with monotonically increasing
  /// StreamEvent timestamps after an app restart.
  messageTimestamps: number[];
  inFlight?: AbortController;
  /// Whether the in-flight turn belongs to a flow step. Hijack sends refuse
  /// to interrupt one — see `sendOllama`.
  flowStepInFlight?: boolean;
  sessionId: string;
  lastModel: string;
  initEmitted: boolean;
  /// Parallel to ActiveProcess.collabBurst — bumps on every
  /// human-originated send so stale collab ping-pongs abort when the
  /// user moves on.
  collabBurst: number;
  collabRoundsInBurst: number;
  /// See ActiveProcess.priorTurns. For ollama we could derive this from
  /// `messages` but tracking it explicitly mirrors the other two paths
  /// and avoids re-walking the array on every reviewer fire.
  priorTurns: { userPrompt: string; assistantText: string }[];
  /// Most-recent user prompt + assistant text for the in-flight turn,
  /// captured at send time and updated as the response streams. Pushed
  /// onto priorTurns at the next send. Kept separate from `messages`
  /// because messages is structured for the Ollama API and the reviewer
  /// wants plain pairs.
  currentUserPrompt: string;
  currentAssistantText: string;
}

export class RunnerManager {
  private procs = new Map<UUID, ActiveProcess>();
  private ollamaSessions = new Map<UUID, OllamaSession>();
  private geminiAcpSessions = new Map<UUID, GeminiAcpSession>();
  private geminiAcpSupported: boolean | null = null;
  private emit: Emit;
  private settingsProvider: () => AppSettings;
  private reviewer: ReviewerManager;
  private codexCapabilities = new Map<string, CodexBinaryCaps>();
  /// codex exec has no --resume: every turn spawns a fresh session that
  /// knows nothing about prior exchanges. The exec fallback (used for
  /// pre-0.30 codex binaries that lack app-server) stitches context back
  /// by prepending the accumulated transcript to the next prompt.
  /// Cleared on newConversation().
  private codexExecTranscriptByConversation = new Map<
    UUID,
    { user: string; assistant: string }[]
  >();
  private claudeBroker: ClaudePermissionBroker;
  /// Per-conversation temp --mcp-config path for Claude's permission-prompt-tool.
  /// Present while the Claude subprocess is alive; cleared on close/kill.
  private claudeMcpByConv = new Map<UUID, string>();
  private claudeBrokerEnvByConv = new Map<UUID, Record<string, string>>();
  /// Conversations whose next Claude turn has been requested but hasn't yet
  /// reached the synchronous `sendSubprocess` step (broker prep in flight).
  /// While set, swallow stray `running: false` emits from the *previous*
  /// turn's subprocess close — otherwise a fast follow-up that arrives in
  /// the gap between the old proc exiting and the new one spawning gets
  /// its optimistic "Thinking…" strip clobbered.
  private claudeSendPending = new Set<UUID>();
  /// A Codex run's gate-hook broker env (codexGate.ts), by conversation.
  private codexGateEnvByConv = new Map<UUID, Record<string, string>>();
  /// Conversations whose worktree is being released (see `holdTurns`).
  private turnHolds = new Map<UUID, number>();
  /// Conversations that fell back to the SDK transport after the CLI's
  /// permission-prompt-tool failed to load (broker server didn't register
  /// among a crowded set of MCP servers). Sticky for the conversation's
  /// life so follow-up turns don't re-attempt — and re-fail — the broker
  /// path. In-memory only: a brand-new conversation always tries CLI first.
  private claudeSdkFallbackConvs = new Set<UUID>();

  /// In-flight `oneShot` turns, keyed by their throwaway conversation id.
  /// `tapOneShot` accumulates assistant text into these and resolves them
  /// when the turn finishes — see `oneShot`.
  /// Caller-supplied cancel handles → the throwaway conversation id of the
  /// turn they belong to. `oneShot` mints its own id internally, so without
  /// this a caller has nothing to name when it wants to stop a turn it
  /// started.
  private oneShotCancelKeys = new Map<string, UUID>();

  private oneShotWaiters = new Map<
    UUID,
    {
      text: string;
      settled: boolean;
      /// The CLI session this turn announced, handed back on success so a
      /// caller can resume the same thread next time.
      sessionId?: string;
      finish: (r: OneShotResult) => void;
      /// Approval requests this turn may grant itself (see `oneShot`'s `permit`).
      permit?: (toolName: string, toolInput?: string) => boolean;
      refusal?: string;
      /// Live progress plumbing — populated only when the caller passed an
      /// `onProgress` hook (the orchestrator producer, which streams its
      /// investigation into the UI). `partial` is the cumulative snapshot of
      /// the message currently streaming; `tools`/`seenToolIds` track which
      /// tools the turn has invoked so the UI can show "calling X".
      partial: string;
      tools: string[];
      seenToolIds: Set<string>;
      /// Codex: the reply is the last message (see tapOneShot), not all of them.
      lastMessageOnly?: boolean;
      answered?: boolean;
      /// The turn ended in error (its result said so), and the last notice it
      /// gave, which says why: a failed turn with no reply is an error, not an
      /// empty answer.
      failed?: boolean;
      lastNotice?: string;
      onProgress?: (snap: { text: string; tools: string[] }) => void;
      /// The CLI's latest reported cost for this turn (cumulative for the
      /// process, so the last one is the turn's), recorded when it ends.
      costUSD?: number;
      /// Re-arms the caller's idle watchdog. `tapOneShot` calls this on every
      /// streamed event so a turn that is slow but alive isn't killed — only
      /// one that has genuinely gone quiet. No-op when the caller passed no
      /// `idleTimeoutMs`.
      bump: () => void;
    }
  >();

  /// What we last told the renderer about each busy conversation. The
  /// running indicator is edge-triggered (`running: true` … `running:
  /// false`), so any path that turns it on and then fails to turn it off
  /// pins a spinner for the rest of the session. This map is the single
  /// record of those edges; `reconcileRunning` sweeps it for states that
  /// no incoming event can ever clear.
  private runningConvs = new Map<UUID, RunningRecord>();
  /// The last `systemInit` each conversation's process emitted. The CLI
  /// sends one per process, and it's the only carrier of the commands it
  /// bundles rather than keeps on disk (`/design`, `/slides`, …). The
  /// transcript on disk never records it, so a renderer reload that rebuilds
  /// a conversation from history would lose it for as long as the same
  /// process lives. `runner:loadHistory` folds this back in.
  private lastInitByConv = new Map<UUID, StreamEvent>();
  /// Diffs the working tree around shell commands so a `sed -i` shows up in
  /// the transcript the way an Edit does.
  readonly commandChanges: CommandChangeTracker;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private idleReapTimer: NodeJS.Timeout | null = null;

  constructor(emit: Emit, settingsProvider: () => AppSettings) {
    // Tee every emitted event through the one-shot tap before it reaches
    // the renderer. For a tracked one-shot conversation the tap consumes
    // the event (returns true) so it never reaches the renderer — these
    // hidden conversations have no UI and shouldn't create phantom runner
    // state or fire completion notifications. A no-op for normal convs.
    this.emit = (event) => {
      if (event.type === 'running' && event.isRunning === false) logIdleSource(event.conversationId);
      watchToolEvents(event);
      if (this.tapOneShot(event)) return;
      this.trackRunning(event);
      this.rememberInit(event);
      emit(event);
      if (event.type === 'stream') this.commandChanges.observe(event.conversationId, event.events);
    };
    this.commandChanges = new CommandChangeTracker((conversationId, ev) =>
      this.emit({ type: 'stream', conversationId, events: [ev] }),
    );
    this.settingsProvider = settingsProvider;
    this.reviewer = new ReviewerManager(emit);
    this.claudeBroker = new ClaudePermissionBroker((req) => this.handleClaudeApproval(req), (conv, requestId) => this.codexCallAbandoned(conv, requestId));
    // Unlike the running sweep, this one is armed for the manager's whole
    // life: an idle session produces no event to arm it on.
    this.idleReapTimer = setInterval(() => this.reapIdleSessions(), IDLE_REAP_INTERVAL_MS);
    this.idleReapTimer.unref?.();
    // Jailed conversations leave npm/uv caches in $TMPDIR. Sweep the ones
    // nobody has launched in a week, once, after startup has settled.
    const scratchSweep = setTimeout(() => {
      void sweepSandboxScratch(new Set(this.procs.keys())).then((removed) => {
        if (removed.length > 0) log('info', 'runner.sandbox', `swept ${removed.length} stale sandbox scratch dirs`);
      });
    }, 60_000);
    scratchSweep.unref?.();
  }

  /// Conversations main currently believes are busy. The renderer
  /// reconciles its own per-conversation flags against this so a `running`
  /// event lost in transit (or a spinner left over from a state main has
  /// since abandoned) self-heals instead of spinning until the next reload.
  runningSnapshot(): RunningConversation[] {
    this.reconcileRunning();
    return Array.from(this.runningConvs.entries()).map(([conversationId, rec]) => ({
      conversationId,
      activityLabel: rec.label,
    }));
  }

  /// Fold an outgoing event into `runningConvs`. Every event carrying a
  /// conversation id counts as liveness for that conversation — the sweep
  /// uses the gap since the last one to tell a working turn from a wait
  /// that will never end.
  private rememberInit(event: MainToRendererEvent): void {
    if (event.type !== 'stream') return;
    for (const e of event.events) {
      if (e.kind.type === 'systemInit' && !e.parentToolUseId) {
        this.lastInitByConv.set(event.conversationId, e);
      }
    }
  }

  lastSystemInit(conversationId: UUID): StreamEvent | undefined {
    return this.lastInitByConv.get(conversationId);
  }

  private trackRunning(event: MainToRendererEvent): void {
    const convId = 'conversationId' in event ? (event.conversationId as UUID) : null;
    if (!convId) return;
    const now = Date.now();
    // Every event is also liveness for the idle reap. Stamping here rather
    // than at each parse site means a transport can't drift into "idle"
    // while it's visibly producing output.
    this.touchActivity(convId, now);
    if (event.type === 'running') {
      if (!event.isRunning) {
        this.runningConvs.delete(convId);
        if (this.runningConvs.size === 0) this.stopReconcileTimer();
        return;
      }
      const prev = this.runningConvs.get(convId);
      this.runningConvs.set(convId, {
        label: event.activityLabel,
        since: prev?.since ?? now,
        lastEventAt: now,
      });
      this.ensureReconcileTimer();
      return;
    }
    const rec = this.runningConvs.get(convId);
    if (rec) rec.lastEventAt = now;
  }

  /// Whether any runtime for this conversation still owes work — a turn
  /// mid-flight, a prompt waiting on the user, a queued follow-up. The
  /// conservative reading: a transport that doesn't report turn state
  /// counts as busy.
  private hasWorkInFlight(conversationId: UUID): boolean {
    const active = this.procs.get(conversationId);
    if (active) {
      if (active.turnInFlight !== false) return true;
      if (
        active.pendingPermissions.size > 0 ||
        active.pendingCodexApprovals.size > 0 ||
        active.pendingUserInputs.size > 0
      ) {
        return true;
      }
    }
    const gemini = this.geminiAcpSessions.get(conversationId);
    if (gemini && (gemini.promptInFlight || gemini.queuedPrompt || gemini.pendingPermissions.size > 0)) {
      return true;
    }
    if (this.ollamaSessions.get(conversationId)?.inFlight) return true;
    return this.reviewer.isRunning(conversationId);
  }

  /// Mark a conversation as having just done something, for the idle reap.
  private touchActivity(convId: UUID, now = Date.now()): void {
    const proc = this.procs.get(convId);
    if (proc) proc.lastActivityAt = now;
    const gemini = this.geminiAcpSessions.get(convId);
    if (gemini) gemini.lastActivityAt = now;
  }

  /// Tear down every backend runtime that has been idle past the configured
  /// timeout. Returns the conversation ids reaped (for tests and logging).
  ///
  /// These sessions are not "leaked" in the usual sense — the maps are
  /// correct, every entry has a real process behind it. They're parked: a
  /// finished turn holding a full CLI + MCP-server footprint against the
  /// possibility of a follow-up that may never come. Since `--resume` makes
  /// the respawn transparent, holding them is a bet we should only take for
  /// a bounded time.
  reapIdleSessions(now = Date.now()): UUID[] {
    const timeoutMinutes = this.settingsProvider().idleSessionTimeoutMinutes ?? DEFAULT_IDLE_TIMEOUT_MIN;
    if (timeoutMinutes <= 0) return [];
    const reaped: UUID[] = [];
    for (const [convId, active] of Array.from(this.procs)) {
      const hasPendingPrompts =
        active.pendingPermissions.size > 0 ||
        active.pendingCodexApprovals.size > 0 ||
        active.pendingUserInputs.size > 0;
      // codex exec has no --resume; the runner replays the accumulated
      // transcript instead, and that lives on the manager (not the proc),
      // so it survives the teardown.
      const codexExec = active.backend === 'codex' && active.codexMode === 'exec';
      // A never-used prewarm counts as resumable: `canResume` exists to stop
      // us reaping history we can't get back, and a process that has never
      // taken a turn has no history. Without this it would be the one runtime
      // the reap could never collect — no sessionId ever arrives, because
      // nothing ever ran on it.
      const unusedPrewarm = !!active.prewarmed;
      if (
        !shouldReapIdle({
          // See `reapTurnInFlight`: an unused prewarm reads as undefined
          // here, which would reject it before `canResume` below is read.
          turnInFlight: reapTurnInFlight(active),
          hasPendingPrompts,
          canResume: !!active.sessionId || codexExec || unusedPrewarm,
          lastActivityAt: active.lastActivityAt,
          timeoutMinutes,
          now,
        })
      ) {
        continue;
      }
      log(
        'info',
        'runner.reapIdle',
        `${active.backend} conv=${convId} idle ${Math.round((now - active.lastActivityAt) / 60_000)}m — releasing; next send resumes session ${active.sessionId ?? '(none)'}`,
      );
      this.killProc(convId);
      reaped.push(convId);
    }
    for (const [convId, session] of Array.from(this.geminiAcpSessions)) {
      if (
        !shouldReapIdle({
          // Gemini ACP has no `result` event to clear a turn on;
          // `promptInFlight` carries the same meaning and polarity.
          turnInFlight: session.promptInFlight,
          hasPendingPrompts: session.pendingPermissions.size > 0 || !!session.queuedPrompt,
          canResume: !!session.sessionId,
          lastActivityAt: session.lastActivityAt,
          timeoutMinutes,
          now,
        })
      ) {
        continue;
      }
      log(
        'info',
        'runner.reapIdle',
        `gemini conv=${convId} idle ${Math.round((now - session.lastActivityAt) / 60_000)}m — releasing`,
      );
      this.killGeminiAcp(convId);
      reaped.push(convId);
    }
    return reaped;
  }

  private ensureReconcileTimer(): void {
    if (this.reconcileTimer) return;
    this.reconcileTimer = setInterval(() => this.reconcileRunning(), RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref?.();
  }

  private stopReconcileTimer(): void {
    if (!this.reconcileTimer) return;
    clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
  }

  /// Retract running states that can no longer be cleared by an incoming
  /// event: the conversation has no transport left to speak through, or
  /// it's parked waiting on a background agent whose completion signal
  /// never arrived. Emitting `running: false` here goes through the normal
  /// emit path, so the renderer, the flow runtime, and this map all settle
  /// together.
  reconcileRunning(now = Date.now()): void {
    for (const [convId, rec] of Array.from(this.runningConvs)) {
      const reason = this.staleRunningReason(convId, rec, now);
      if (!reason) continue;
      log(
        'warn',
        'runner.reconcileRunning',
        `clearing stale running state for conv=${convId} (${reason})`,
      );
      this.emit({ type: 'running', conversationId: convId, isRunning: false });
    }
    if (this.runningConvs.size === 0) this.stopReconcileTimer();
  }

  private staleRunningReason(convId: UUID, rec: RunningRecord, now: number): string | null {
    const proc = this.procs.get(convId);
    const reviewerRunning = this.reviewer.isRunning(convId);
    return staleRunningReason({
      ...rec,
      now,
      hasTransport:
        !!proc ||
        this.ollamaSessions.has(convId) ||
        this.geminiAcpSessions.has(convId) ||
        this.claudeSendPending.has(convId) ||
        reviewerRunning,
      turnInFlight: proc?.turnInFlight,
      reviewerRunning,
    });
  }

  /// `reviewer.run` with a hard ceiling. Every caller pins the running
  /// indicator on ("Rebounding…") for the duration and only releases it in
  /// its `finally`, so an await that never settles is indistinguishable
  /// from a conversation that never stops working. On timeout we cancel
  /// the reviewer — which also settles the underlying promise — and hand
  /// back an errored result, which every caller already treats as "no
  /// usable feedback, stop here".
  private async runReviewer(
    args: Parameters<ReviewerManager['run']>[0],
  ): Promise<ReviewInfo> {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<ReviewInfo>((resolve) => {
      timer = setTimeout(() => {
        log(
          'warn',
          'runner.reviewerTimeout',
          `reviewer (${args.reviewBackend}) for conv=${args.conversationId} exceeded ` +
            `${Math.round(REVIEWER_TIMEOUT_MS / 1000)}s — cancelling`,
        );
        this.reviewer.stop(args.conversationId);
        resolve({
          backend: args.reviewBackend,
          text: '',
          isRunning: false,
          error: 'Reviewer timed out.',
          startedAt,
          round: 0,
          mode: args.reviewMode ?? 'review',
        });
      }, REVIEWER_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.reviewer.run(args), expiry]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /// Run a single headless turn against any backend and resolve with the
  /// assistant's full text. Unlike `send`, this is fire-and-forget from the
  /// caller's view: it mints a throwaway conversation, taps the emit stream
  /// for the assistant reply, tears the conversation down when the turn
  /// ends, and never surfaces in the sidebar. Used by build-time helpers
  /// like the flow drafter that need a one-shot completion from whichever
  /// CLI the user prefers — not an interactive chat.
  /// Stop an in-flight `oneShot` started with this `cancelKey`. Resolves the
  /// turn as cancelled, which runs the same teardown as any other ending —
  /// so the CLI subprocess dies rather than grinding on to its timeout with
  /// nobody waiting for the answer. Returns false when there is nothing to
  /// stop (already finished, or never started).
  cancelOneShot(cancelKey: string): boolean {
    const conversationId = this.oneShotCancelKeys.get(cancelKey);
    if (!conversationId) return false;
    const waiter = this.oneShotWaiters.get(conversationId);
    if (!waiter || waiter.settled) return false;
    waiter.finish({ ok: false, error: ONE_SHOT_CANCELLED });
    return true;
  }

  async oneShot(args: {
    backend: Backend;
    model: string;
    prompt: string;
    cwd: string;
    /// Whom this turn's cost is for, and what it was (turnCostLog.ts). Absent:
    /// recorded as `other`, on no worker.
    costTag?: TurnCostTag;
    /// Images/documents to send alongside the prompt. `send` has always
    /// supported these; oneShot simply never offered them, which is why a
    /// worker errand could not take a screenshot.
    attachments?: Attachment[];
    /// One-shot work must opt into browser access explicitly.
    chrome?: boolean;
    timeoutMs?: number;
    /// Idle watchdog, in ms. When set, the turn also fails if it produces no
    /// streamed output for this long — and, crucially, that budget RESETS on
    /// every event, so a turn making slow progress survives. `timeoutMs`
    /// stays an absolute ceiling on top of it; whichever trips first wins.
    ///
    /// Callers doing open-ended investigation (the orchestrator producer,
    /// which fans out across MCP servers and can legitimately grind for
    /// 10+ minutes) want this. A wall clock alone can't tell "wedged" from
    /// "busy", so it either kills healthy long turns or lets hung ones sit.
    idleTimeoutMs?: number;
    /// Permission mode for the hidden turn. Defaults to `'default'` — right
    /// for pure text generation (the drafter), which never calls tools. A
    /// caller that NEEDS the turn to invoke tools unattended (e.g. the
    /// orchestrator producer calling MCP servers to gather requests) passes
    /// `'bypassPermissions'`, otherwise tool calls stall on an approval no
    /// one can answer until the turn times out.
    permissionMode?: PermissionMode;
    /// Live progress hook. When set, fires as the turn streams — with the
    /// running assistant text and the list of tools it has invoked so far —
    /// so a caller can surface "what it's doing" instead of a blank spinner.
    /// Throttle/coalesce on the consumer side; the runner calls it once per
    /// batched stream event.
    onProgress?: (snap: { text: string; tools: string[] }) => void;
    /// Skip the user's global MCP config for this turn (`--strict-mcp-config`).
    /// Every spawn otherwise boots each configured server before the first
    /// token — seven of them on a well-connected machine — which dominates
    /// the latency of a turn that never calls a tool. Opt-in, because the
    /// orchestrator producer's whole job IS those servers.
    ///
    /// Deliberately NOT `turbo`: turbo also pins effort to 'low', which would
    /// quietly downgrade every flow draft and worker hire.
    skipGlobalMcp?: boolean;
    /// Restrict this turn to a named subset of the user's MCP servers,
    /// instead of the all-or-nothing choice `skipGlobalMcp` offers.
    ///
    /// A worker turn is the case this exists for: the producer's job IS the
    /// MCP servers, so it cannot go strict, but a worker that reads Jira has
    /// no use for Slack, Puppeteer, AWS and the rest — and it was paying for
    /// every one of their tool schemas on every shift and every desk message.
    /// Undefined inherits everything, as before; `[]` loads none.
    mcpAllowlist?: string[];
    /// See SendArgs.mcpDeniedTools.
    mcpDeniedTools?: string[];
    /// Which approval requests this hidden turn grants itself. Nobody can
    /// answer one, so every other request is refused at once. Absent: all are.
    permit?: (toolName: string, toolInput?: string) => boolean;
    /// What a request `permit` refuses tells the model, instead of "denied
    /// by user": otherwise it reports a person said no and offers to ask
    /// again, which no reply can change.
    refusal?: string;
    /// Pin this turn to a conversation the caller owns, instead of a
    /// throwaway. Paired with `resumeSessionId` it makes consecutive
    /// one-shots a single thread — see `OneShotResult.sessionId`.
    conversationId?: UUID;
    /// Resume a prior CLI session rather than starting cold. The model keeps
    /// everything it read and reasoned about last turn, so the caller need
    /// not replay the conversation as text (and the turn need not re-do the
    /// exploration that produced the last answer).
    resumeSessionId?: string;
    /// Restrict this turn to a named subset of tools. Claude and Ollama can
    /// enforce this; one-shot calls reject an explicit list for the other
    /// transports rather than silently granting their unrestricted defaults.
    /// `[]` means no tools at all.
    enabledTools?: string[];
    /// Handle the caller can later pass to `cancelOneShot` to stop this turn
    /// and reclaim its subprocess.
    cancelKey?: string;
  }): Promise<OneShotResult> {
    // Codex can hold a turn to reading: its read-only sandbox for the shell,
    // and its relayed tools in the relay's read-only mode (`codexMcpConfig`).
    // So an allowlist of reads alone is enforceable there. An empty one is
    // not ("no tools" can't switch the shell off), nor one naming anything
    // that writes or runs commands.
    const codexReadOnly = args.backend === 'codex' && codexReadsOnly(args.enabledTools);
    if (args.enabledTools !== undefined && !['claude', 'ollama'].includes(args.backend) && !codexReadOnly) {
      return {
        ok: false,
        error: args.backend === 'codex'
          ? `Tool allowlists are not enforceable for codex one-shot turns beyond reading (${[...CODEX_READ_TOOLS].join(', ')}, and shell commands alongside Read); this one asks for ${args.enabledTools.length ? (() => { const more = args.enabledTools.filter((t) => !CODEX_READ_TOOLS.has(t) && !/^Bash(\(.*\))?$/s.test(t)); return more.length ? more.join(', ') : 'shell commands without Read'; })() : 'no tools at all'}. Use Claude or Ollama.`
          : `Tool allowlists are not enforceable for ${args.backend} one-shot turns. Use Claude or Ollama.`,
      };
    }
    const conversationId = args.conversationId ?? randomUUID();
    const timeoutMs = args.timeoutMs ?? 120_000;
    const idleTimeoutMs = args.idleTimeoutMs;
    return await new Promise<OneShotResult>((resolve) => {
      let done = false;
      const finish = (r: OneShotResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        idle.cancel();
        // Spent whether it worked or not: a turn that timed out still paid
        // for what it read before it went quiet.
        // The backend reports the SESSION's running total, which for a
        // resumed conversation includes every earlier turn: charge only the
        // step from where that session last stood.
        const waiter = this.oneShotWaiters.get(conversationId);
        if (waiter?.costUSD) {
          appendReportedTurnCost({
            cumulativeUSD: waiter.costUSD,
            backend: args.backend,
            model: args.model,
            ...(waiter.sessionId ? { sessionId: waiter.sessionId } : {}),
            ...(args.resumeSessionId ? { resumedFrom: args.resumeSessionId } : {}),
            ...(args.costTag ?? { kind: 'other' as const }),
          });
        }
        this.oneShotWaiters.delete(conversationId);
        if (codexReadOnly) setRunToolsReadOnly(conversationId, null);
        if (args.cancelKey) this.oneShotCancelKeys.delete(args.cancelKey);
        // Best-effort teardown so no subprocess / ACP session lingers. We
        // call the kill helpers directly rather than `stop()` because
        // `stop()` emits a `running:false` the renderer would see for this
        // otherwise-invisible conversation.
        try {
          this.killProc(conversationId);
          this.killOllama(conversationId);
          this.killGeminiAcp(conversationId);
        } catch {
          // ignore — the conversation may already be gone
        }
        resolve(r);
      };
      const timer = setTimeout(
        () => finish({ ok: false, error: `Timed out after ${Math.round(timeoutMs / 1000)}s.` }),
        timeoutMs,
      );
      // Armed here, then re-armed by `tapOneShot` on every streamed event.
      const idle = makeIdleWatchdog({
        idleMs: idleTimeoutMs,
        onExpire: () =>
          finish({
            ok: false,
            error: `No output for ${Math.round((idleTimeoutMs ?? 0) / 1000)}s — giving up.`,
          }),
      });
      idle.bump();
      if (args.cancelKey) this.oneShotCancelKeys.set(args.cancelKey, conversationId);
      // Before the send: its tools are bound, and listed, as it spawns.
      if (codexReadOnly) setRunToolsReadOnly(conversationId, args.mcpDeniedTools ?? []);
      if (fetchesChecked()) seedOnce(conversationId, args.prompt);
      this.oneShotWaiters.set(conversationId, {
        text: '',
        settled: false,
        sessionId: args.resumeSessionId,
        finish,
        partial: '',
        tools: [],
        seenToolIds: new Set(),
        ...(args.backend === 'codex' ? { lastMessageOnly: true } : {}),
        onProgress: args.onProgress,
        bump: idle.bump,
        ...(args.permit ? { permit: args.permit } : {}),
        ...(args.refusal ? { refusal: args.refusal } : {}),
      });
      const sent = this.send({
        conversationId,
        prompt: args.prompt,
        attachments: args.attachments,
        backend: args.backend,
        cwd: args.cwd,
        model: args.model,
        skipGlobalMcp: args.skipGlobalMcp,
        mcpAllowlist: args.mcpAllowlist,
        ...(args.mcpDeniedTools?.length ? { mcpDeniedTools: args.mcpDeniedTools } : {}),
        sessionId: args.resumeSessionId,
        // Default: pure generation with no edits, prompts off so the hidden
        // conversation can't stall on an unanswerable approval. Callers that
        // need unattended tool use (the producer) override this.
        // A read-only Codex turn runs in Codex's read-only sandbox.
        permissionMode: codexReadOnly ? 'plan' : (args.permissionMode ?? 'default'),
        ...(codexReadOnly ? { readOnlyTools: true } : {}),
        reviewBackend: null,
        reviewMode: null,
        reviewModel: null,
        reviewPersona: null,
        enabledTools: args.enabledTools ?? (args.backend === 'ollama' ? [] : undefined),
        // Hidden work never inherits the global browser setting. Flow runs
        // may opt in explicitly with their per-run Chrome switch.
        chrome: args.chrome ?? false,
      });
      if (!sent.ok) finish({ ok: false, error: sent.error });
    });
  }

  /// Feed an emitted event into any matching one-shot waiter: accumulate
  /// final (non-partial, non-reviewer) assistant text, and resolve when the
  /// turn ends (`running:false`) or errors. Returns true when the event
  /// belongs to a tracked one-shot conversation so the caller can drop it
  /// instead of forwarding to the renderer. Returns false (no-op) for any
  /// untracked conversation.
  private tapOneShot(event: MainToRendererEvent): boolean {
    const cid = (event as { conversationId?: UUID }).conversationId;
    if (!cid) return false;
    const waiter = this.oneShotWaiters.get(cid);
    if (!waiter) return false;
    if (waiter.settled) return true; // mid-teardown — swallow trailing events
    if (event.type === 'stream') {
      // Any streamed event is proof of life — reset the idle budget before
      // looking at what's in it. Tool-only batches carry no assistant text
      // but are exactly the activity a long investigation consists of.
      waiter.bump();
      for (const ev of event.events) {
        // A hidden turn has nobody to answer its approval prompt, so a tool
        // call that raises one would wait forever. Refuse it at once and the
        // model carries on and ends its reply. (A coordinator in plan mode
        // wrote its whole plan, then called ExitPlanMode — which asks — and
        // sat there.)
        // The one exception is what the caller said this turn may do: a
        // worker reading its own tools while it works out an answer.
        // Safe fetches: what the turn was shown is what it may open.
        if (ev.kind.type === 'toolResult' && fetchesChecked()) for (const r of ev.kind.results) noteSeen(cid, r.content);
        if (ev.kind.type === 'permissionRequest' && !ev.kind.info.decided && ev.kind.info.toolName === 'WebFetch' && fetchesChecked()) {
          const { requestId } = ev.kind.info;
          void judgeFetchResolved(judgeFetch(cid, ev.kind.info.toolInput)).then((verdict) => {
            log('info', 'runner.permission', `${verdict.allow ? 'allowed' : 'refused'} WebFetch in a hidden turn (safe fetch: ${verdict.why})`);
            this.respondPermission(cid, requestId, verdict.allow, undefined, 'once', undefined, verdict.allow ? undefined : verdict.note);
          });
          continue;
        }
        if (ev.kind.type === 'permissionRequest' && !ev.kind.info.decided) {
          const ok = !!waiter.permit?.(ev.kind.info.toolName, ev.kind.info.toolInput);
          this.respondPermission(cid, ev.kind.info.requestId, ok, undefined, 'once', ev.kind.info.toolName, ok ? undefined : waiter.refusal);
          continue;
        }
        if (ev.kind.type === 'systemNotice' && ev.kind.text) waiter.lastNotice = ev.kind.text;
        if (ev.kind.type === 'result') {
          if (ev.kind.info.isError) waiter.failed = true;
          if (typeof ev.kind.info.totalCostUSD === 'number') waiter.costUSD = ev.kind.info.totalCostUSD;
          continue;
        }
        if (ev.kind.type !== 'assistant' || ev.reviewer) continue;
        const info = ev.kind.info;
        if (info.isPartial) {
          // Cumulative snapshot of the message currently streaming.
          if (info.text) waiter.partial = info.text;
        } else if (info.text) {
          // A message finished — fold it into the final text and clear the
          // in-progress snapshot. Messages are separate paragraphs.
          // Codex narrates as it works ("I'll trace…", "Now checking…") in
          // messages of their own and ends the turn with its answer, so its
          // reply is the last message, the last one not marked commentary
          // when it marks them (Ergo on Bedrock may not).
          if (waiter.lastMessageOnly) {
            if (!info.commentary || !waiter.answered) waiter.text = info.text;
            if (!info.commentary) waiter.answered = true;
          } else {
            waiter.text = waiter.text ? `${waiter.text}\n\n${info.text}` : info.text;
          }
          waiter.partial = '';
        }
        // Collect tool invocations (dedup by id) from partial or final
        // events so live activity shows as soon as a tool is called.
        for (const tu of info.toolUses ?? []) {
          if (tu.id && !waiter.seenToolIds.has(tu.id)) {
            waiter.seenToolIds.add(tu.id);
            if (tu.name) waiter.tools.push(tu.name);
          }
        }
      }
      waiter.onProgress?.({
        text: (waiter.lastMessageOnly ? waiter.partial || waiter.text : waiter.text + waiter.partial).trim(),
        tools: waiter.tools.slice(),
      });
    } else if (event.type === 'sessionConfigured') {
      // The id the CLI minted (or confirmed, on a resume). Recorded rather
      // than forwarded: this conversation is invisible to the renderer, and
      // the only consumer is the caller waiting on the promise.
      waiter.sessionId = event.sessionId;
    } else if (event.type === 'error') {
      waiter.settled = true;
      waiter.finish({ ok: false, error: event.message });
    } else if (event.type === 'running' && event.isRunning === false) {
      waiter.settled = true;
      if (waiter.failed && !(waiter.text + waiter.partial).trim()) waiter.finish({ ok: false, error: waiter.lastNotice || 'The turn failed before it answered.' });
      else waiter.finish({ ok: true, text: waiter.text, sessionId: waiter.sessionId });
    }
    return true;
  }

  /// Trim a SendArgs to the subset BackendSpec implementations need. Keeps
  /// the spec interface free of fields only the runner cares about
  /// (reviewer config, codex rollout paths, optimistic localUserId).
  private toBackendArgs(args: SendArgs): BackendSendArgs {
    return {
      conversationId: args.conversationId,
      prompt: args.prompt,
      cwd: args.cwd,
      model: args.model,
      permissionMode: args.permissionMode,
      sessionId: args.sessionId,
      // Resolved here rather than in each spec so claude and codex stay in
      // lockstep on what turbo means.
      effortLevel: resolveTurboEffort(args.turbo, args.effortLevel),
      attachments: args.attachments,
      allowedDirs: args.allowedDirs,
      allowedTools: args.backend === 'ollama' ? undefined : args.enabledTools,
      disallowedTools: deniedTools(args),
      askRules: chatAskRules(args),
      mcpDebug: this.settingsProvider().claudeMcpDebug ?? false,
      chrome: this.chromeFor(args),
      narrate: narrateFor(args),
      networkAccess: this.networkFor(args),
      turbo: args.turbo ?? false,
      ...(args.codexGated ? { codexGated: true } : {}),
      ...resolveMcpScope(args),
    };
  }


  /// Lookups the runner exposes to BackendSpec implementations. Holds
  /// the per-conv state that specs occasionally need to weave into their
  /// args/envelope (Claude's MCP config path, Codex's transcript-replay
  /// for the no-resume exec path).
  private backendCtx(): BackendCtx {
    return {
      mcpConfigPathFor: (id) => this.claudeMcpByConv.get(id),
      // Probed (and cached) per binary path in reviewer.ts — same
      // question the reviewer rebound already asks before it passes
      // `--effort`.
      claudeSupportsEffort: () => claudeSupportsEffort(this.resolveBinary('claude')),
      codexExecTranscriptFor: (id) => this.codexExecTranscriptByConversation.get(id),
    };
  }

  /// Broker handler: a Claude-hosted MCP helper asked us for permission.
  /// Emit a PermissionRequest the renderer can show, and register a
  /// resolver in pendingPermissions so the user's Allow/Deny routes back
  /// through respondPermission → broker → helper → Claude.
  private handleClaudeApproval(req: ApprovalRequest): void {
    const active = this.procs.get(req.conversationId);
    if (!active) {
      this.claudeBroker.resolve(req.conversationId, req.requestId, {
        behavior: 'deny',
        message: 'no active overcli session',
      });
      return;
    }
    if (active.backend === 'codex') {
      this.handleCodexGate(req, active);
      return;
    }
    this.askAboutCall(req.conversationId, active, req.requestId, req.toolName, req.toolInput, (approved, message) => {
      this.claudeBroker.resolve(
        req.conversationId,
        req.requestId,
        approved ? { behavior: 'allow', updatedInput: req.toolInput } : { behavior: 'deny', message: message ?? 'denied by user' },
      );
    });
  }

  /// A call Codex's gate hook asks about (codexGate.ts): mapped to the calls
  /// overcli's rules name, decided by this run's deny, ask and allow rules
  /// and permission mode as Claude's would be, and the rest asked about the
  /// way Claude's are, one at a time. Any refusal refuses the call.
  private handleCodexGate(req: ApprovalRequest, active: ActiveProcess): void {
    const respond = (approved: boolean, message?: string): void => {
      this.claudeBroker.resolve(req.conversationId, req.requestId, approved ? { behavior: 'allow' } : { behavior: 'deny', message: message ?? 'Refused.' });
    };
    const calls = codexHookCalls(req.toolName, req.toolInput, active.cwd);
    if (calls === 'internal') return respond(true);
    const sent = active.lastSendArgs;
    const b = sent ? this.toBackendArgs(sent) : undefined;
    const ctx = {
      permissionMode: sent?.permissionMode ?? ('default' as const),
      allowRules: b?.allowedTools,
      // What a Claude run is refused (`deniedTools`): the servers kept off,
      // and the calls the worker's scope refuses and the credential files,
      // which `deniedTools` only hands Claude's own flag. The gate matches
      // the files' path rules itself (namesGuardedPath), for edits and for
      // paths a shell line names.
      denyRules: [...new Set([...(b?.disallowedTools ?? []), ...(sent?.mcpDeniedTools ?? []), ...credentialDenyRules()])],
      askRules: b?.askRules,
      cwd: active.cwd,
      allowedDirs: active.allowedDirs,
      readOnly: !!sent?.readOnlyTools,
    };
    const verdicts = calls.map((c) => codexGateVerdict(c, ctx));
    const refused = verdicts.indexOf('deny');
    if (refused >= 0) {
      return respond(false, `Refused by policy: this run may not ${calls[refused].toolName === 'Bash' ? 'run that command' : `use ${calls[refused].toolName} there`}, and no reply can change that.`);
    }
    const asks = calls.filter((_, i) => verdicts[i] === 'ask');
    const next = (i: number): void => {
      if (i >= asks.length) return respond(true);
      const c = asks[i];
      this.askAboutCall(req.conversationId, active, `${req.requestId}:${i}`, c.toolName, c.input, (approved, message) =>
        approved ? next(i + 1) : respond(false, message ?? 'Refused.'),
      );
    };
    next(0);
  }

  /// A Codex gate call whose hook stopped waiting (codex-hook.sh refuses
  /// after 540 s): its open cards are closed as refused, so a late Allow
  /// can't look as if it did something.
  private codexCallAbandoned(conversationId: UUID, requestId: string): void {
    const active = this.procs.get(conversationId);
    if (!active || active.backend !== 'codex') return;
    for (const key of [...active.pendingPermissions.keys()]) {
      if (key !== requestId && !key.startsWith(`${requestId}:`)) continue;
      active.pendingPermissions.delete(key);
      const card = active.permissionCards?.get(key);
      active.permissionCards?.delete(key);
      if (!card) continue;
      this.emit({
        type: 'stream',
        conversationId,
        events: [{
          id: card.eventId,
          timestamp: Date.now(),
          raw: '',
          kind: { type: 'permissionRequest', info: { ...card.info, decided: 'deny', decidedBy: 'policy', decisionNote: 'Nobody answered in time, so Codex was told no. Ask it to try again.' } },
          revision: 1,
        }],
      });
    }
  }

  /// The question a call overcli didn't already allow becomes: the session's
  /// rules first, then a card (or a hidden turn's own policy, `tapOneShot`).
  /// `decide` hears the answer.
  private askAboutCall(
    conversationId: UUID,
    active: ActiveProcess,
    requestId: string,
    toolName: string,
    toolInput: unknown,
    decide: (approved: boolean, message?: string) => void,
  ): void {
    if (decideBeforeAsking(toolName, toolInput, active.sessionAllowedTools, active.guarded) === 'allow') {
      decide(true);
      return;
    }
    // AskUserQuestion carries its own in-card answer UI and is not a
    // permission gate — auto-allow so the user answers once, in the card.
    if (toolName === 'AskUserQuestion') {
      decide(true);
      return;
    }
    if (this.allowedForRestOfTurn(active, toolName, toolInput)) {
      decide(true);
      return;
    }
    // ExitPlanMode is a real gate: allowing it tells Claude the plan is
    // approved, so it leaves plan mode and proceeds straight into coding.
    // Do NOT auto-allow — fall through to the pending-permission path so
    // the plan card's Approve/Deny drives the decision (allow → implement,
    // deny → keep planning). Auto-allowing here silently defeated plan mode.
    active.pendingPermissions.set(requestId, (approved: boolean, message?: string) => {
      active.permissionCards?.delete(requestId);
      decide(approved, message);
    });
    const toolInputStr = typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput, null, 2);
    const requestedPath = extractRequestedPath(toolName, toolInput);
    const outsideAllowedDirs = !!requestedPath && !isInsideAllowedDirs(requestedPath, active.cwd, active.allowedDirs);
    const info: PermissionRequestInfo = {
      backend: active.backend === 'codex' ? 'codex' : 'claude',
      requestId,
      toolName,
      description: '',
      toolInput: toolInputStr,
      requestedPath: requestedPath ?? undefined,
      outsideAllowedDirs: outsideAllowedDirs || undefined,
      ...this.permissionHints(active, toolName, toolInput),
    };
    const eventId = randomUUID();
    // Kept for a gate call, so the card can be closed if its hook gives up.
    if (active.backend === 'codex') (active.permissionCards ??= new Map()).set(requestId, { eventId, info });
    this.emit({
      type: 'stream',
      conversationId,
      events: [
        {
          id: eventId,
          timestamp: Date.now(),
          raw: JSON.stringify({ toolName, toolInput }),
          kind: { type: 'permissionRequest', info },
          revision: 0,
        },
      ],
    });
  }

  /// What the card offers beyond Allow/Deny: the rule "Always allow" would
  /// write, and why a risky call is being asked about. Flow-step cards keep
  /// the old name-only grant.
  private permissionHints(
    active: ActiveProcess,
    toolName: string,
    input: unknown,
  ): Pick<PermissionRequestInfo, 'alwaysAllowRule' | 'riskNote'> {
    if (!active.guarded) return {};
    return {
      alwaysAllowRule: alwaysAllowRule(toolName, input),
      riskNote: riskNote(toolName, input) ?? undefined,
    };
  }

  /// Ensure the Claude subprocess we're about to spawn has a registered
  /// MCP permission broker session. Idempotent when the existing proc's
  /// launch parameters still match.
  private async prepareClaudeBroker(args: SendArgs): Promise<void> {
    if (args.backend === 'codex') return this.prepareCodexGate(args);
    if (args.backend !== 'claude') return;
    const convId = args.conversationId;
    const existing = this.procs.get(convId);
    const selected = selectedClaudeMcpConfig(args);
    const paramsMatch =
      !!existing &&
      existing.backend === 'claude' &&
      !launchParamsChanged(
        existing,
        this.launchParamsFor(args, args.effortLevel, selected),
        BROKER_LAUNCH_PARAM_KEYS,
      );
    if (paramsMatch && this.claudeMcpByConv.has(convId)) return;
    const helperScript = path.join(__dirname, 'claudePermissionHelper.js');
    // Claude spawns this helper itself (via the mcp-config `command`). We hand
    // it our own binary so the helper runs as Node.
    //
    // Under Electron `process.execPath` is the Overcli binary, so it needs
    // ELECTRON_RUN_AS_NODE=1 to boot as plain Node rather than as a second GUI
    // instance. That REQUIRES the `runAsNode` electron fuse to stay enabled in
    // package.json (build.electronFuses): with the fuse off, packaged binaries
    // ignore the variable and launch a full Overcli window on every turn. Do
    // not disable that fuse.
    //
    // Headless (`overcli run`) `process.execPath` is already node, and setting
    // the variable there is at best inert and at worst confusing to anything
    // downstream that reads it as "we are inside Electron".
    const extraMcpServers = selected ? JSON.parse(selected).mcpServers : {};
    const { configPath, launchEnv } = await this.claudeBroker.registerSession(
      convId,
      helperScript,
      process.execPath,
      runningUnderElectron() ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      extraMcpServers,
    );
    this.claudeMcpByConv.set(convId, configPath);
    this.claudeBrokerEnvByConv.set(convId, launchEnv);
  }

  /// A Codex run on a host with overcli's gate hook: registered with the
  /// permission broker its hook asks (codexGate.ts), once per conversation,
  /// so a resident process keeps the token it was started with.
  private async prepareCodexGate(args: SendArgs): Promise<void> {
    if (!codexGateInstalled() || this.codexGateEnvByConv.has(args.conversationId)) return;
    const { launchEnv } = await this.claudeBroker.registerHookSession(args.conversationId);
    this.codexGateEnvByConv.set(args.conversationId, { ...launchEnv, OVERCLI_CODEX_GATE: '1' });
  }

  private releaseCodexGate(conversationId: UUID): void {
    if (!this.codexGateEnvByConv.delete(conversationId)) return;
    this.claudeBroker.unregisterSession(conversationId);
  }

  /// Drive a Claude turn through @anthropic-ai/claude-agent-sdk instead of
  /// `claude -p`. Mirrors the CLI path's flow — emitLocalUser, prior-turn
  /// bookkeeping, reviewer wiring — but the transport is an in-process
  /// query() instead of a subprocess. SDK messages are serialized to JSON
  /// and fed through the same claudeBackend.parseChunk pipeline as CLI
  /// stdout, so all event handling is single-sourced.
  private sendClaudeSdk(
    args: SendArgs,
    options: { userEventAlreadyEmitted: boolean },
  ): { ok: true } | { ok: false; error: string } {
    args = { ...args, effortLevel: resolveTurboEffort(args.turbo, args.effortLevel) };
    const convId = args.conversationId;
    if (!options.userEventAlreadyEmitted) {
      this.emitLocalUser(convId, args.prompt, args.attachments, args.localUserId, args.displayText);
    }

    try {
      const existing = this.procs.get(convId);
      // The shared field comparison lives in launchParamsChanged so this
      // path and the cli one below cannot drift — they already had, and
      // this site was the one missing launchMcpFingerprint. The transport
      // check is sdk-only and stays here.
      const paramsChanged =
        !!existing &&
        (launchParamsChanged(existing, this.launchParamsFor(args, args.effortLevel)) ||
          existing.claudeTransport !== 'sdk');
      if (paramsChanged) {
        // killProc discards the live sessionId; carry it into the respawn
        // (createClaudeSdkActive passes it as resumeSessionId) so a
        // model/permission change resumes rather than silently restarting
        // the conversation. See resumeSessionAfterParamChange.
        const resumeId = resumeSessionAfterParamChange(args.sessionId, existing?.sessionId);
        if (resumeId !== args.sessionId) args = { ...args, sessionId: resumeId };
        this.killProc(convId);
      }

      let active = this.procs.get(convId);
      if (!active) {
        active = this.createClaudeSdkActive(args);
        this.procs.set(convId, active);
      }

      // Carry the just-completed turn into reviewer history before we
      // overwrite currentUserPrompt. Skip empty pairs (initial send /
      // aborted turn with no assistant text).
      if (active.currentUserPrompt || active.currentAssistantText) {
        active.priorTurns.push({
          userPrompt: active.currentUserPrompt,
          assistantText: active.currentAssistantText,
        });
      }
      // A real turn is landing — the process is no longer a discardable
      // cache entry.
      active.prewarmed = false;
      active.currentUserPrompt = args.prompt;
      active.currentAssistantText = '';
      active.currentToolActivity = [];
      active.pendingBackgroundTasks.clear();
      active.turnInFlight = true;
      active.lastActivityAt = Date.now();
      active.reviewBackend = (args.reviewBackend as Backend | null) ?? null;
      active.reviewMode = args.reviewMode ?? null;
      active.reviewModel = args.reviewModel ?? null;
      active.reviewPersona = args.reviewPersona ?? null;
      active.reviewerSessionIds = { ...(args.reviewerSessionIds ?? {}) };
      active.collabMaxTurns = args.collabMaxTurns ?? 3;
      active.reviewOllamaModel = args.reviewOllamaModel ?? null;
      active.reviewYolo = !!args.reviewYolo;
      active.cwd = args.cwd;
      active.lastSendArgs = args;
      active.collabBurst += 1;
      active.collabRoundsInBurst = 0;
      this.reviewer.resetRounds(convId);
      this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Thinking…' });

      active.claudeSdk!.sendTurn({ prompt: args.prompt, attachments: args.attachments });
      return { ok: true };
    } catch (err: any) {
      const message = err?.message ?? String(err);
      this.emit({ type: 'error', conversationId: convId, message });
      return { ok: false, error: message };
    }
  }

  private createClaudeSdkActive(args: SendArgs): ActiveProcess {
    const convId = args.conversationId;
    const allowedDirs = normalizeAllowedDirs(args.cwd, args.allowedDirs);
    const active: ActiveProcess = {
      proc: undefined,
      backend: 'claude',
      lastActivityAt: Date.now(),
      sessionId: args.sessionId,
      ...this.launchParamsFor(args, args.effortLevel),
      stdoutBuffer: '',
      stderrBuffer: '',
      recentStderr: '',
      pendingPermissions: new Map(),
      pendingCodexApprovals: new Map(),
      pendingUserInputs: new Map(),
      currentUserPrompt: args.prompt,
      currentAssistantText: '',
      currentToolActivity: [],
      pendingBackgroundTasks: new Set(),
      priorTurns: [],
      reviewBackend: (args.reviewBackend as Backend | null) ?? null,
      reviewMode: args.reviewMode ?? null,
      reviewModel: args.reviewModel ?? null,
      reviewPersona: args.reviewPersona ?? null,
      reviewerSessionIds: { ...(args.reviewerSessionIds ?? {}) },
      collabMaxTurns: args.collabMaxTurns ?? 3,
      reviewOllamaModel: args.reviewOllamaModel ?? null,
      reviewYolo: !!args.reviewYolo,
      collabBurst: 0,
      collabRoundsInBurst: 0,
      allowedDirs,
      sessionAllowedTools: new Set(),
      guarded: !!args.interactive,
      parserState: getBackendSpec('claude').makeParserState?.(),
      claudeTransport: 'sdk',
    };
    const client = new ClaudeSdkClient({
      cwd: args.cwd,
      model: args.model || undefined,
      permissionMode: args.permissionMode,
      allowedDirs: allowedDirs.length ? allowedDirs : undefined,
      resumeSessionId: args.sessionId,
      effortLevel: args.effortLevel,
      canUseTool: this.buildClaudeSdkCanUseTool(convId),
      askRules: chatAskRules(args),
      // Same resolution the cli transport does in `toBackendArgs`. Both
      // paths spawn the same binary, so the gate has to be opened on each
      // or Claude in Chrome works on one transport and not the other.
      chrome: this.chromeFor(args),
      appendSystemPrompt: claudeSystemPromptAppend(narrateFor(args), args.permissionMode),
      // This transport loads the whole config, so its gateway tools get the
      // conversation's own key, as the cli transport's do.
      mcpServers: bindRunTools({
        ...sealedClaudeTools(readClaudeMcpServers(args.cwd)),
        ...boundGatewayTools(() => readClaudeMcpServers(args.cwd), convId),
        ...overdbToolsForRun(() => readClaudeMcpServers(args.cwd), convId),
        ...builtinGatewayTools(convId),
        ...orgChatTools(args),
      }, convId, relayLaunchFor(args)) as ClaudeSdkStartOptions['mcpServers'],
      // The SDK spawns the same binary the cli transport does, so the
      // artifact gate has to be opened on both paths or `/design` works in
      // one transport and not the other.
      env: { ...stripSecrets(runEnv(withShellToolchain(process.env), args.cwd)), ...claudeArtifactEnv(this.artifactsFor('claude')), ...this.claudeBrokerEnvByConv.get(convId), ...runToolRelayEnv(convId), ...conversationEnv(convId) },
      // We don't ship the SDK's bundled binary; point it at the user's
      // installed `claude` (the same one the cli transport spawns).
      pathToClaudeCodeExecutable: claudeSdkExecutablePath(
        this.settingsProvider().backendPaths.claude,
      ),
      // The SDK spawns the CLI itself; as the worker user when there is one,
      // the same as the cli transport's launchCommand.
      ...(activeWorkerUser() ? { spawnClaudeCodeProcess: spawnAsWorker } : {}),
    });
    active.claudeSdk = client;
    client.on('line', (line: string) => {
      // The SDK's typed messages share the wire shape of `claude -p`'s
      // JSONL output, so we feed them straight through parseChunk. The
      // trailing newline matters: parseChunk splits on '\n' and any
      // partial-line buffering is preserved per chunk.
      this.handleStdout(convId, active, line + '\n');
    });
    client.on('error', (err: Error) => {
      this.emit({
        type: 'error',
        conversationId: convId,
        message: `Claude SDK error: ${err.message}`,
      });
      // Only the conversation's current client may report it idle — a
      // superseded client's late error must not stop a turn that has since
      // started on the same conversation (see the close handler below).
      if (this.procs.get(convId) === active) {
        // The turn is over: a flow only takes "idle" as a step's end once
        // no turn is owed (see isTurnPending).
        active.turnInFlight = false;
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
    });
    client.on('close', () => {
      // The SDK consumer loop exited (either close() called or query()
      // finished). Tear down the active record so the next send creates
      // a fresh client; the session id we captured earlier still lets
      // the next query() resume the conversation.
      const isCurrent = this.procs.get(convId) === active;
      if (isCurrent) {
        this.procs.delete(convId);
        this.reviewer.dispose(convId);
      }
      // Same rule as handleActiveClose: a superseded client (killProc →
      // respawn on a model/permission change) drains asynchronously, and by
      // the time its close lands a replacement turn may already be live on
      // this conversation. Reporting idle would yank the running state out
      // from under that turn — and a flow step running on this conversation
      // would be finished off an empty buffer.
      if (isCurrent) {
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
    });
    return active;
  }

  /// Build the SDK `canUseTool` callback for a conversation. Mirrors
  /// handleClaudeApproval but resolves a Promise<PermissionResult> instead
  /// of a JSON-RPC response — no MCP broker round-trip needed. Permission
  /// decisions still flow through pendingPermissions so the renderer's
  /// existing respondPermission path drives them.
  private buildClaudeSdkCanUseTool(conversationId: UUID): CanUseTool {
    return async (toolName, input, ctx) => {
      const active = this.procs.get(conversationId);
      if (!active) {
        return { behavior: 'deny', message: 'no active overcli session' };
      }
      if (decideBeforeAsking(toolName, input, active.sessionAllowedTools, active.guarded) === 'allow') {
        return { behavior: 'allow', updatedInput: input };
      }
      // AskUserQuestion carries its own in-card answer UI and is not a
      // permission gate — auto-allow so the user answers once, in the card.
      if (toolName === 'AskUserQuestion') {
        return { behavior: 'allow', updatedInput: input };
      }
      if (this.allowedForRestOfTurn(active, toolName, input)) {
        return { behavior: 'allow', updatedInput: input };
      }
      // ExitPlanMode is a real gate: allowing it tells Claude the plan is
      // approved and it leaves plan mode. Fall through to the pending-
      // permission path so the plan card drives the decision; auto-allowing
      // defeated plan mode (the model proceeded straight into coding).
      const requestId = randomUUID();
      let refusal: string | undefined;
      const approved = await new Promise<boolean>((resolve) => {
        active.pendingPermissions.set(requestId, (ok, message) => {
          refusal = message;
          resolve(ok);
        });
        const toolInputStr = JSON.stringify(input, null, 2);
        const requestedPath = extractRequestedPath(toolName, input);
        const outsideAllowedDirs =
          !!requestedPath && !isInsideAllowedDirs(requestedPath, active.cwd, active.allowedDirs);
        this.emit({
          type: 'stream',
          conversationId,
          events: [
            {
              id: randomUUID(),
              timestamp: Date.now(),
              raw: JSON.stringify({ toolName, toolInput: input }),
              kind: {
                type: 'permissionRequest',
                info: {
                  backend: 'claude',
                  requestId,
                  toolName,
                  description: ctx.description ?? '',
                  toolInput: toolInputStr,
                  requestedPath: requestedPath ?? undefined,
                  outsideAllowedDirs: outsideAllowedDirs || undefined,
                  ...this.permissionHints(active, toolName, input),
                },
              },
              revision: 0,
            },
          ],
        });
      });
      return approved
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: refusal ?? 'denied by user' };
    };
  }

  /// Spawn (or reuse) a subprocess for this conversation, write the prompt
  /// onto its stdin in the backend's native envelope format, and return
  /// once the write completes. All events stream back async via `emit`.
  send(
    args: SendArgs,
    options: { suppressLocalUser?: boolean } = {},
  ): { ok: true } | { ok: false; error: string } {
    args = materializeNonImageAttachments(args);
    if (args.backend !== 'ollama' && args.model?.trim() && !isSupportedPremiumModel(args.backend, args.model)) {
      return {
        ok: false,
        error: `Model "${args.model}" is not supported for backend "${args.backend}".`,
      };
    }
    if (args.backend === 'codex' && isErgoModel(args.model)) {
      const waiting = this.awaitBedrockGateway(args, options);
      if (waiting) return waiting;
      // Never on to OpenAI's provider: say what's missing instead.
      const route = this.codexRouteFor(args.model, this.buildEnv(this.resolveBinary('codex'), 'codex', args.cwd));
      if (route && 'error' in route) return { ok: false, error: route.error };
    }
    const convId = args.conversationId;
    if (this.turnHolds.has(convId)) {
      return { ok: false, error: 'Its worktree is being tidied away. Send again in a moment.' };
    }
    // Hidden one-shot turns have no transcript to show a diff in.
    if (!this.oneShotWaiters.has(convId)) this.commandChanges.beginTurn(convId, args.cwd);
    // Switching backends mid-conversation tears down whatever runtime was
    // holding this conversation's state (subprocess or Ollama session).
    const existing = this.procs.get(convId);
    if (existing && existing.backend !== args.backend) {
      this.killProc(convId);
    }
    const existingOllama = this.ollamaSessions.get(convId);
    if (existingOllama && args.backend !== 'ollama') {
      this.killOllama(convId);
    }
    const existingGeminiAcp = this.geminiAcpSessions.get(convId);
    if (existingGeminiAcp && args.backend !== 'gemini') {
      this.killGeminiAcp(convId);
    }
    if (args.backend === 'ollama') {
      return this.sendOllama(args);
    }

    const userEventAlreadyEmitted = !!options.suppressLocalUser;

    // A conversation that previously hit the broker-not-found failure is
    // pinned to the SDK transport for the rest of its life — retrying the
    // CLI path would just fail the same way again.
    if (
      args.backend === 'claude' &&
      args.claudeTransport !== 'sdk' &&
      this.claudeSdkFallbackConvs.has(convId)
    ) {
      args = { ...args, claudeTransport: 'sdk' };
    }

    // Prefer Gemini ACP when available. If a legacy Gemini subprocess is
    // already bound to this conversation (fallback path), keep using it
    // until the conversation is reset or switched away.
    if (args.backend === 'gemini' && !(existing && existing.backend === 'gemini') && this.geminiAcpSupported !== false) {
      if (!userEventAlreadyEmitted) {
        this.emitLocalUser(convId, args.prompt, args.attachments, args.localUserId, args.displayText);
      }
      void this.sendGeminiAcp(args, { syntheticFromCollab: false, userEventAlreadyEmitted: true });
      return { ok: true };
    }

    if (args.backend === 'claude' && args.claudeTransport === 'sdk') {
      // The SDK transport spawns claude inside the agent SDK, not through
      // `spawnFor`, so the write jail does not reach it. Flow steps only land
      // here via the broker-not-found fallback above; say so rather than
      // pretend the step is contained.
      if (shouldSandboxSpawn(args)) {
        const message = 'This flow step cannot run sandboxed on the SDK transport, so it was stopped. Start a new conversation to retry on the CLI.';
        log('warn', 'runner.sandbox', `claude conv=${convId} refused: SDK transport is not write-jailed`);
        this.emit({ type: 'error', conversationId: convId, message });
        return { ok: false, error: message };
      }
      // SDK transport: drives Claude in-process via @anthropic-ai/claude-agent-sdk
      // instead of spawning `claude -p`. Permission prompts route through
      // canUseTool → pendingPermissions, mirroring the broker's flow but
      // without the MCP round-trip.
      return this.sendClaudeSdk(args, { userEventAlreadyEmitted });
    }

    if (args.backend === 'claude' || (args.backend === 'codex' && codexGateInstalled())) {
      // Claude needs an MCP permission-prompt server registered before the
      // subprocess starts so `--permission-prompt-tool` has something to
      // call. Do that async, then hand off to the standard subprocess path.
      // Codex held by overcli's gate hook needs the same broker, for its hook.
      this.claudeSendPending.add(args.conversationId);
      void (async () => {
        try {
          await this.prepareClaudeBroker(args);
        } catch (err) {
          this.claudeSendPending.delete(args.conversationId);
          this.emit({
            type: 'error',
            conversationId: args.conversationId,
            message: `Failed to set up the permission broker: ${(err as Error).message}`,
          });
          this.emit({ type: 'running', conversationId: args.conversationId, isRunning: false });
          return;
        }
        this.claudeSendPending.delete(args.conversationId);
        this.sendSubprocess(args, { syntheticFromCollab: false, userEventAlreadyEmitted });
      })();
      return { ok: true };
    }

    return this.sendSubprocess(args, { syntheticFromCollab: false, userEventAlreadyEmitted });
  }

  /// Spawn a conversation's backend process before the turn that will use
  /// it, so CLI startup happens off the critical path.
  ///
  /// Flow steps run strictly one after another and each participant gets its
  /// own conversation, so the first step of every new participant pays a
  /// cold start — node boot, config load, MCP server registration — while
  /// the previous step is still generating and this process is mostly idle.
  /// Warming there hides the whole cost.
  ///
  /// Fire-and-forget and best-effort by contract: it never throws, never
  /// emits conversation events, and nothing may depend on it having run. The
  /// worst case is one wasted process — if the eventual send disagrees on
  /// model / permission mode / cwd, `sendSubprocess` respawns exactly as it
  /// would have without the warm-up.
  ///
  /// Only backends that keep a resident process across turns are eligible:
  ///   - claude on the 'cli' transport. The SDK transport runs `query()`
  ///     in-process per turn, so there is no subprocess to start early.
  ///   - codex in 'app-server' mode. `codex exec` respawns per turn by
  ///     design, so a warm process would just be killed unused.
  /// gemini (ACP, with its own session pool), copilot (its prompt rides in
  /// argv, so the process cannot exist before the prompt does) and ollama
  /// (HTTP, no process at all) are skipped.
  prewarm(args: SendArgs): void {
    const convId = args.conversationId;
    if (this.turnHolds.has(convId)) return;
    // A runtime already here means there is nothing to warm — including a
    // live prewarm, since `spawnFor` sets `procs` synchronously.
    const eligible = canPrewarm({
      backend: args.backend,
      claudeTransport: args.claudeTransport,
      claudeSdkFallback: this.claudeSdkFallbackConvs.has(convId),
      hasRuntime:
        this.procs.has(convId) ||
        this.ollamaSessions.has(convId) ||
        this.geminiAcpSessions.has(convId),
      sendPending: this.claudeSendPending.has(convId),
    });
    if (!eligible) return;
    // A model the send would reject is a spawn we'd throw away. `canPrewarm`
    // has already narrowed the backend to claude / codex, so the premium
    // catalog is the right check.
    const premium = args.backend as Exclude<Backend, 'ollama'>;
    if (args.model?.trim() && !isSupportedPremiumModel(premium, args.model)) return;

    // Spawn with the prompt stripped. Claude and codex app-server both take
    // the prompt over stdin after launch, so argv is identical either way and
    // the eventual send won't see a param change. `spawnFor` stamps
    // `currentUserPrompt` from this, and the empty string is already the
    // "initial send" case `sendSubprocess` skips when it rolls prior turns.
    const warmArgs: SendArgs = {
      ...args,
      prompt: '',
      displayText: undefined,
      attachments: undefined,
    };

    void (async () => {
      try {
        if (args.backend === 'codex') {
          const binary = this.resolveBinary('codex');
          // Same probe `spawnFor` would run on the real send — cached per
          // binary, so paying it here just moves it off the critical path.
          if (this.pickCodexMode(binary, this.buildEnv(binary)) !== 'app-server') return;
        }
        await this.prepareClaudeBroker(warmArgs);
        // Re-check after the await, immediately before spawning. Nothing can
        // interleave between this line and `spawnFor`'s own `procs.set`, so a
        // real send that arrived during the await either already has its
        // process here (we bail) or will find ours (it reuses it).
        if (this.procs.has(convId)) return;
        const warm = this.spawnFor(warmArgs);
        warm.prewarmed = true;
        // Stamped the way `sendSubprocess` stamps a fresh spawn: with the
        // configured tier, '' when there is none. `spawnFor` leaves it
        // undefined, which never equals the '' the first send compares, so
        // every warm process was respawned on the turn it was warmed for.
        warm.launchEffort = warmArgs.effortLevel ?? '';
        log('info', 'runner.prewarm', `${args.backend} conv=${convId} warmed`);
      } catch (err) {
        log('warn', 'runner.prewarm', `${args.backend} conv=${convId} prewarm failed`, err);
      }
    })();
  }

  /// Tear down a conversation's process only if it is still an unused
  /// prewarm. Used when the work that a warm-up was speculating on goes away
  /// (a run aborted, a branch not taken), so the process doesn't linger to
  /// the idle reap. A process that has taken a real turn is left alone —
  /// this must never be a back door to killing a live session.
  /// Whether the conversation still owes a turn (see `turnPending`). A flow
  /// asks before reading a "turn over" as its step finishing.
  isTurnPending(conversationId: UUID): boolean {
    return turnPending({
      sendPending: this.claudeSendPending.has(conversationId),
      turnInFlight: this.procs.get(conversationId)?.turnInFlight,
    });
  }

  /// Refuse new turns on a conversation while its worktree is being
  /// released (git.ts `releaseWorktree`), so one can't start in a directory
  /// that's about to go. Returns the function that lets them through again.
  holdTurns(conversationId: UUID): () => void {
    this.turnHolds.set(conversationId, (this.turnHolds.get(conversationId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.turnHolds.get(conversationId) ?? 1) - 1;
      if (n > 0) this.turnHolds.set(conversationId, n);
      else this.turnHolds.delete(conversationId);
    };
  }

  dropIfPrewarmed(conversationId: UUID): void {
    if (this.procs.get(conversationId)?.prewarmed) this.killProc(conversationId);
  }

  stop(conversationId: UUID): void {
    this.cancelGeminiAcp(conversationId);
    this.killProc(conversationId);
    this.killOllama(conversationId);
    // Also halt any rebounding reviewer in flight; otherwise a Stop click
    // during the "Rebounding…" phase doesn't actually stop the reviewer
    // subprocess, and a collab-mode reviewer would still queue a next
    // round when it finished after the user asked to stop.
    this.reviewer.stop(conversationId);
    this.emit({ type: 'running', conversationId, isRunning: false });
  }

  newConversation(conversationId: UUID): void {
    // Kill the underlying runtime so the next send starts a fresh session.
    this.killProc(conversationId);
    this.killOllama(conversationId);
    this.killGeminiAcp(conversationId);
    this.codexExecTranscriptByConversation.delete(conversationId);
  }

  /// Release every runtime holding a conversation that's going away
  /// (deleted) or being parked (archived).
  ///
  /// The UI's existing teardown is `stop()`, but it's only offered for a
  /// *running* conversation — a finished turn leaves a resident CLI with all
  /// its MCP servers loaded and no running indicator to hang a Stop button
  /// on. Deleting the row from the store used to leave that process behind
  /// with nothing left referencing it, so it survived until quit.
  ///
  /// Identical teardown to `newConversation` today; kept separate because
  /// the intents diverge (one keeps the row and wants a fresh session, the
  /// other is disposing of the conversation entirely).
  ///
  /// `onlyIfIdle` is the archive path: the UI tells the user "archiving is
  /// safe" next to a running session, so archiving must never cut a turn
  /// short. Delete passes it off — the user confirmed the destruction.
  release(conversationId: UUID, opts: { onlyIfIdle?: boolean } = {}): void {
    if (opts.onlyIfIdle && this.hasWorkInFlight(conversationId)) return;
    this.killProc(conversationId);
    this.killOllama(conversationId);
    this.killGeminiAcp(conversationId);
    this.reviewer.dispose(conversationId);
    this.codexExecTranscriptByConversation.delete(conversationId);
    this.claudeSdkFallbackConvs.delete(conversationId);
    this.commandChanges.forget(conversationId);
    // The conversation is going (or parked); its sandbox caches go with it.
    void removeSandboxScratch(conversationId);
    // Drop any running record too: no transport is left to emit the
    // `running: false` that would normally clear it, and the reconcile
    // sweep only runs while something is marked running.
    this.runningConvs.delete(conversationId);
    if (this.runningConvs.size === 0) this.stopReconcileTimer();
  }

  /// Stop asking for the rest of the running turn. Bypass picked mid-turn
  /// needs this because the running Claude process keeps the mode it was
  /// launched with until the next send respawns it; the card's "Allow rest
  /// of turn" is the same thing short of risky calls. `off` undoes it when
  /// the user switches back before sending.
  allowRestOfTurn(conversationId: UUID, allow: 'everything' | 'safe' | 'off'): void {
    const active = this.procs.get(conversationId);
    // A secret read earlier in the turn still counts: it was read whoever
    // approved it.
    if (active) { active.allowRestOfTurn = allow === 'off' ? undefined : allow; active.restOfTurn = active.restOfTurn?.readSecret ? { readSecret: true } : {}; }
  }

  /// ExitPlanMode is never swept up: approving it means "go build the
  /// plan", not "stop asking".
  private allowedForRestOfTurn(active: ActiveProcess, toolName: string, input: unknown): boolean {
    if (!active.allowRestOfTurn || toolName === 'ExitPlanMode') return false;
    if (active.allowRestOfTurn === 'everything') return true;
    const state = (active.restOfTurn ??= {});
    if (!safeForRestOfTurn(toolName, input, active.cwd ?? '', state)) return false;
    noteRestOfTurn(state, toolName, input);
    return true;
  }

  respondPermission(
    conversationId: UUID,
    requestId: string,
    approved: boolean,
    addDir?: string,
    scope?: 'once' | 'always',
    rule?: string,
    /// What a refusal tells the model instead of "denied by user": a policy
    /// that refuses should say why, or the model reports a permissions
    /// problem that isn't one. Claude only.
    denyMessage?: string,
  ): void {
    const gemini = this.geminiAcpSessions.get(conversationId);
    if (gemini) {
      const pending = gemini.pendingPermissions.get(requestId);
      if (!pending) return;
      pending.resolve(approved);
      gemini.pendingPermissions.delete(requestId);
      return;
    }

    const active = this.procs.get(conversationId);
    if (!active) return;
    // "Always allow" persists by appending to Claude Code's own allow list
    // in <cwd>/.claude/settings.json. Claude Code reads that on every spawn
    // and auto-allows matching tools without calling our permission-prompt-
    // tool, so the grant survives subprocess restarts and is shared across
    // every conversation rooted at the same project directory. The rule is
    // the one the card showed (`Bash(npm test:*)`, not `Bash`) — see
    // alwaysAllowRule.
    if (approved && scope === 'always' && rule) {
      active.sessionAllowedTools.add(rule);
      try {
        appendClaudeAllowRule(active.cwd, rule);
      } catch (err) {
        log('warn', 'runner.persistAllowRule', 'failed to persist always-allow rule', err);
      }
    }
    const cb = active.pendingPermissions.get(requestId);
    if (cb) {
      cb(approved, approved ? undefined : denyMessage);
      active.pendingPermissions.delete(requestId);
    }
    // When the user granted a new session directory, Claude's directory
    // gate is checked at launch — not by the permission-prompt-tool — so
    // the current subprocess can't pick it up mid-run. Kill the proc and
    // auto-respawn with the updated --add-dir set, resuming the session
    // so the user doesn't have to re-send anything.
    if (approved && addDir && active.backend === 'claude') {
      const abs = path.resolve(addDir);
      if (!active.allowedDirs.includes(abs)) active.allowedDirs.push(abs);
      const stashed = active.lastSendArgs;
      const sessionId = active.sessionId;
      this.killProc(conversationId);
      this.emit({
        type: 'stream',
        conversationId,
        events: [
          {
            id: randomUUID(),
            timestamp: Date.now(),
            raw: '',
            kind: {
              type: 'systemNotice',
              text: `Added ${abs} to session. Resuming…`,
            },
            revision: 0,
          },
        ],
      });
      if (stashed) {
        // Re-launch with the widened allowlist. --resume picks up the
        // prior session so Claude sees the permission grant and can
        // retry the blocked tool call on its own. Attachments are
        // dropped — they were already delivered on the original turn;
        // re-sending would double them.
        const resumeArgs: SendArgs = {
          ...stashed,
          prompt: 'Continue with the newly granted directory access.',
          sessionId: sessionId ?? stashed.sessionId,
          allowedDirs: [...(stashed.allowedDirs ?? []), abs],
          attachments: undefined,
          localUserId: undefined,
        };
        this.send(resumeArgs, { suppressLocalUser: true });
      }
    }
  }

  respondCodexApproval(
    conversationId: UUID,
    callId: string,
    kind: 'exec' | 'patch',
    approved: boolean,
  ): void {
    const active = this.procs.get(conversationId);
    if (!active) return;
    const cb = active.pendingCodexApprovals.get(callId);
    if (cb) {
      cb(approved);
      active.pendingCodexApprovals.delete(callId);
    }
    // The pendingCodexApprovals callback (registered in
    // handleCodexAppServerRequest) already routed the JSON-RPC response
    // through the app-server client. Other codex modes (exec) don't have
    // an approval surface, so there's nothing more to do here.
  }

  respondUserInput(
    conversationId: UUID,
    requestId: string,
    answers: Record<string, UserInputAnswer>,
  ): void {
    const active = this.procs.get(conversationId);
    if (!active) return;
    const cb = active.pendingUserInputs.get(requestId);
    if (cb) {
      cb(answers);
      active.pendingUserInputs.delete(requestId);
    }
  }

  killAll(): void {
    for (const id of Array.from(this.procs.keys())) this.killProc(id);
    for (const id of Array.from(this.ollamaSessions.keys())) this.killOllama(id);
    for (const id of Array.from(this.geminiAcpSessions.keys())) this.killGeminiAcp(id);
    this.claudeBroker.shutdown();
    closeRunToolRelay();
    this.stopReconcileTimer();
    // The idle-reap timer deliberately survives: on macOS `killAll` also
    // fires on `window-all-closed`, and the app can be reopened from the
    // dock into the same manager. It's unref'd, so it never holds the
    // process open on its own.
  }

  // --- Internals ---

  private killProc(conversationId: UUID, opts: { respawning?: boolean } = {}): void {
    const active = this.procs.get(conversationId);
    if (!active) return;
    // Unregistered before it's signalled: anything the signal sets off
    // synchronously (a failed kill's 'error', an already-exited process's
    // close) then reads it as superseded, and can't end the conversation's
    // turn or release what the relaunch is about to use.
    this.procs.delete(conversationId);
    if (active.codexMode === 'app-server' && active.codexAppServer) {
      active.codexAppServer.kill();
    } else if (active.claudeSdk) {
      // SDK transport: closing the input iterable lets the underlying
      // query() drain and exit cleanly. No SIGTERM to send.
      try {
        active.claudeSdk.close();
      } catch {}
    } else if (active.proc) {
      try {
        active.proc.stdin.end();
      } catch {}
      try {
        active.proc.kill('SIGTERM');
      } catch {}
    }
    // A Codex or Gemini chat's relay key (overgo) goes with the chat.
    if (active.backend !== 'claude' && !opts.respawning) releaseRunTools(conversationId);
    // And a Codex chat's gate-hook registration (codexGate.ts).
    if (active.backend === 'codex' && !opts.respawning) this.releaseCodexGate(conversationId);
    if (shouldReleaseClaudeBroker({ backend: active.backend, respawning: opts.respawning ?? false })) {
      this.claudeBroker.unregisterSession(conversationId);
      this.claudeMcpByConv.delete(conversationId);
      this.claudeBrokerEnvByConv.delete(conversationId);
      releaseRunTools(conversationId);
      // Explicit teardown (stop / backend switch) clears the SDK-fallback
      // pin, so the next Claude turn tries the default CLI path again —
      // e.g. after the user trims a crowded MCP config.
      this.claudeSdkFallbackConvs.delete(conversationId);
    }
    // Tear down any persistent reviewer too — the conversation's primary
    // is going away, so the warm reviewer thread has nothing left to
    // collab with.
    this.reviewer.dispose(conversationId);
  }

  private killOllama(conversationId: UUID): void {
    const s = this.ollamaSessions.get(conversationId);
    if (!s) return;
    s.inFlight?.abort();
    this.ollamaSessions.delete(conversationId);
    this.reviewer.dispose(conversationId);
  }

  private sendSubprocess(
    args: SendArgs,
    options: { syntheticFromCollab: boolean; userEventAlreadyEmitted: boolean },
  ): { ok: true } | { ok: false; error: string } {
    const convId = args.conversationId;
    if (!options.syntheticFromCollab && !options.userEventAlreadyEmitted) {
      this.emitLocalUser(convId, args.prompt, args.attachments, args.localUserId, args.displayText);
    }

    try {
      const existing = this.procs.get(convId);
      // The user's configured tier, kept separate from anything a future
      // caller might substitute, so `paramsChanged` and the launch stamp
      // always compare against what the user actually chose.
      const configuredEffort = args.effortLevel ?? '';
      const paramsChanged =
        !!existing && launchParamsChanged(existing, this.launchParamsFor(args, configuredEffort));
      // Codex app-server lets us override approvalPolicy/sandboxPolicy/model/cwd
      // per turn via turn/start params, so a permission-mode (or model/cwd) change
      // should NOT kill the thread — that would lose conversation history.
      // The runtime stamp on the active record is updated below so subsequent
      // change-detection compares against the latest values.
      // …except across a jail boundary: the outer Seatbelt profile is fixed
      // at exec, and codex's own sandbox cannot nest inside it. Nor across a
      // provider boundary: Ergo's provider (Bedrock) is set when the process
      // and thread start, so moving to or from it needs a fresh process. Nor
      // when its MCP servers have to start again.
      const canHotSwap =
        !!existing &&
        existing.backend === 'codex' &&
        existing.codexMode === 'app-server' &&
        !launchParamsChanged(existing, this.launchParamsFor(args, configuredEffort), ['launchSandbox', 'launchProvider', 'launchMcpRevision']);
      if (paramsChanged && !canHotSwap) {
        log(
          'info',
          'runner.respawn',
          `${args.backend} conv=${convId} pid=${existing?.proc?.pid ?? '-'} changed=${changedLaunchParams(existing!, this.launchParamsFor(args, configuredEffort)).join(',') || '(none)'}`,
        );
        // killProc drops the live process *and* its in-memory sessionId,
        // so the respawn below must be told to --resume or it starts a
        // brand-new, context-free session. See resumeSessionAfterParamChange.
        const resumeId = resumeSessionAfterParamChange(args.sessionId, existing?.sessionId);
        if (resumeId !== args.sessionId) args = { ...args, sessionId: resumeId };
        // `respawning` keeps the Claude permission broker registered across
        // the relaunch below. The broker is only ever registered by
        // `prepareClaudeBroker`, which already ran before this method — so
        // releasing it here would leave `spawnFor` with no mcp-config path and
        // silently drop `--permission-prompt-tool`. See shouldReleaseClaudeBroker.
        this.killProc(convId, { respawning: true });
      }
      const spawnedNow = !this.procs.get(convId);
      const active = this.procs.get(convId) ?? this.spawnFor(args);
      active.allowRestOfTurn = undefined;
      active.restOfTurn = undefined;
      // spawnFor stamps whatever effort argv got, which under auto-effort is
      // this turn's classified tier. The stamp has to hold the *configured*
      // tier instead or the next turn reads its own auto-lowering back as a
      // user-initiated change and respawns.
      if (spawnedNow) active.launchEffort = configuredEffort;
      // App-server hot-swap: refresh the launch stamp so subsequent
      // sends compare against the latest params, and re-emit codexRuntimeMode
      // so the header shows the new sandbox/approval pair immediately.
      if (canHotSwap && paramsChanged) {
        active.launchPermissionMode = args.permissionMode;
        active.launchModel = args.model;
        active.launchEffort = configuredEffort;
        active.launchTurbo = args.turbo ?? false;
        active.launchNetwork = this.networkFor(args);
        active.cwd = args.cwd;
        const perms = codexTransportPermissions(args.permissionMode);
        this.emit({
          type: 'codexRuntimeMode',
          conversationId: convId,
          mode: 'app-server',
          sandbox: perms.sandbox,
          approval: perms.approval,
        });
      }
      // Carry forward the just-completed turn into the reviewer's
      // conversation context before we reset for the new prompt. Skip
      // empty pairs (initial send, or aborted turns with no assistant
      // text) so the transcript isn't padded with blanks.
      if (active.currentUserPrompt || active.currentAssistantText) {
        active.priorTurns.push({
          userPrompt: active.currentUserPrompt,
          assistantText: active.currentAssistantText,
        });
      }
      // A real turn is landing — the process is no longer a discardable
      // cache entry.
      active.prewarmed = false;
      active.currentUserPrompt = args.prompt;
      active.currentAssistantText = '';
      active.currentToolActivity = [];
      active.pendingBackgroundTasks.clear();
      active.turnInFlight = true;
      active.lastActivityAt = Date.now();
      active.reviewBackend = (args.reviewBackend as Backend | null) ?? null;
      active.reviewMode = args.reviewMode ?? null;
      active.reviewModel = args.reviewModel ?? null;
      active.reviewPersona = args.reviewPersona ?? null;
      active.reviewerSessionIds = { ...(args.reviewerSessionIds ?? {}) };
      active.collabMaxTurns = args.collabMaxTurns ?? 3;
      active.reviewOllamaModel = args.reviewOllamaModel ?? null;
      active.reviewYolo = !!args.reviewYolo;
      active.cwd = args.cwd;
      active.lastSendArgs = args;
      // Per-backend turn-boundary reset. Specs that accumulate per-turn
      // state (codex's exec snapshot, gemini's coalesce buffer) drop it
      // here. Claude leaves resetForNewTurn undefined so its in-flight
      // tracking survives the boundary — important when the user fires
      // a follow-up while the previous response is still streaming;
      // wiping inFlightEventId mid-stream would orphan the trailing
      // chunks into a duplicate bubble. Claude's parser self-manages
      // via message_start / message_stop instead.
      getBackendSpec(args.backend).resetForNewTurn?.(active.parserState);
      if (!options.syntheticFromCollab) {
        active.collabBurst += 1;
        active.collabRoundsInBurst = 0;
        this.reviewer.resetRounds(convId);
      }
      this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Thinking…' });
      if (args.backend === 'codex' && active.codexMode === 'app-server' && active.codexAppServer) {
        void this.sendCodexAppServerTurn(convId, active, args);
        return { ok: true };
      }
      const envelope = this.buildEnvelope(args, active);
      if (!active.proc) {
        throw new Error('subprocess transport is not available');
      }
      if (
        args.backend === 'gemini' ||
        args.backend === 'copilot' ||
        (args.backend === 'codex' && active.codexMode === 'exec')
      ) {
        active.proc.stdin.end(envelope + '\n');
      } else {
        active.proc.stdin.write(envelope + '\n');
      }
      return { ok: true };
    } catch (err: any) {
      const message = err?.message ?? String(err);
      this.emit({ type: 'error', conversationId: convId, message });
      return { ok: false, error: message };
    }
  }

  private sendOllama(
    args: SendArgs,
    options: { syntheticFromCollab?: boolean } = {},
  ): { ok: true } | { ok: false; error: string } {
    const convId = args.conversationId;
    // The renderer resolves a pulled model tag before calling us (see
    // `pickInstalledOllamaModel`). The settings-level default is a last-
    // resort fallback — we deliberately don't hardcode a tag here,
    // because invented tags lead to runtime 404s on the pull list.
    const model = args.model || this.settingsProvider().backendDefaultModels.ollama;
    if (!model) {
      this.emit({
        type: 'error',
        conversationId: convId,
        message:
          'No Ollama model selected. Pick one in the conversation header, or pull one from Settings → Local models.',
      });
      return { ok: false, error: 'no ollama model selected' };
    }

    let session = this.ollamaSessions.get(convId);
    if (!session) {
      // Try to hydrate from the on-disk transcript if the renderer
      // recorded a sessionId last time. `args.sessionId` is persisted
      // onto the conversation via the `sessionConfigured` event we emit
      // on first turn, so after an app restart it comes back in here.
      const persisted = args.sessionId ? loadOllamaSession(args.sessionId) : null;
      session = {
        messages: persisted?.messages ?? [],
        messageTimestamps:
          persisted?.messageTimestamps && persisted.messageTimestamps.length === persisted.messages.length
            ? [...persisted.messageTimestamps]
            : evenlySpreadTimestamps(persisted?.updatedAt ?? Date.now(), persisted?.messages.length ?? 0),
        sessionId: persisted?.sessionId ?? args.sessionId ?? randomUUID(),
        lastModel: persisted?.lastModel ?? model,
        // If we loaded transcript from disk, the renderer already has the
        // events via `loadHistory` at conversation open — don't re-emit
        // the systemInit, it would duplicate the row in chat.
        initEmitted: !!persisted,
        collabBurst: 0,
        collabRoundsInBurst: 0,
        priorTurns: [],
        currentUserPrompt: '',
        currentAssistantText: '',
      };
      this.ollamaSessions.set(convId, session);
    }
    // Human-originated sends start a fresh collab burst; synthetic
    // ping-pong re-entries reuse the current burst.
    if (!options.syntheticFromCollab) {
      session.collabBurst += 1;
      session.collabRoundsInBurst = 0;
      this.reviewer.resetRounds(convId);
    }

    // Push a local-user bubble into the UI up front, matching the
    // subprocess path. Attachments are dropped — vision-capable local
    // models would need a different message shape, not in scope here.
    // Collab synthetic prompts don't show as user bubbles. Human-originated
    // sends (with a renderer-assigned localUserId) already rendered the
    // bubble optimistically — skip to avoid double-rendering.
    if (!options.syntheticFromCollab && !args.localUserId) {
      const userEvent: StreamEvent = {
        id: randomUUID(),
        timestamp: Date.now(),
        raw: args.prompt,
        kind: { type: 'localUser', text: args.prompt, attachments: args.attachments },
        revision: 0,
      };
      this.emit({ type: 'stream', conversationId: convId, events: [userEvent] });
    }

    if (!session.initEmitted) {
      const initEvent = makeSystemInitEvent(model, args.cwd, session.sessionId);
      this.emit({ type: 'stream', conversationId: convId, events: [initEvent] });
      this.emit({
        type: 'sessionConfigured',
        conversationId: convId,
        sessionId: session.sessionId,
      });
      session.initEmitted = true;
    }

    session.lastModel = model;
    // Carry the just-completed turn into reviewer history before
    // overwriting current. Skip empty pairs (initial send / aborted
    // turn with no assistant text).
    if (session.currentUserPrompt || session.currentAssistantText) {
      session.priorTurns.push({
        userPrompt: session.currentUserPrompt,
        assistantText: session.currentAssistantText,
      });
    }
    session.currentUserPrompt = args.prompt;
    session.currentAssistantText = '';
    session.messages.push({ role: 'user', content: args.prompt });
    session.messageTimestamps.push(Date.now());

    // Never let a hijack message kill a flow step mid-turn. The composer
    // says "your messages don't advance the flow", which reads as a promise
    // that typing is harmless — but this used to abort whatever was in
    // flight, and on a local model that silently threw away minutes of
    // generation. (Observed: a step died at 0.0s with "Ollama error:
    // aborted" the instant a message was sent.) Refuse the send instead;
    // the user still has Abort if they really mean to stop the step.
    if (hijackWouldCancelFlowStep(session, args)) {
      return {
        ok: false,
        error:
          'That step is mid-turn. Your message would have cancelled it, so it was not sent — ' +
          'wait for the step to finish, or press Abort to stop it first.',
      };
    }
    const controller = new AbortController();
    session.inFlight?.abort();
    session.inFlight = controller;
    session.flowStepInFlight = !!args.flowStep;

    this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Thinking…' });

    // Tool wiring runs through runOllamaToolLoop in ollamaTools.ts —
    // the same helper the reviewer uses, so both stay in lockstep on
    // narration scrubbing, inline-tool-call parsing, the one-shot
    // nudge, and the round cap. We deliberately don't pass `tools` on
    // the wire: Ollama's templating is unreliable across qwen-coder /
    // llama-coder builds, so the helper embeds the schema in-prompt and
    // parses tool calls out of the content channel.
    const toolsEnabled = modelSupportsTools(model);
    // No explicit allowlist (interactive chat / hijack) means READ-ONLY:
    // the mutating tools (write_file/edit_file/bash) are only ever handed
    // out when a caller names them — today just flow steps, which the user
    // has reviewed and which clear preflight first. A bare `[]` (the
    // one-shot generation path) stays an empty allowlist = no tools.
    const enabledToolSet = args.enabledTools
      ? new Set(args.enabledTools)
      : new Set(OLLAMA_READONLY_TOOLS);

    const startedAt = Date.now();
    let finished = false;
    // Accumulated text from the FINAL (non-tool-calling) assistant reply.
    // Reviewer hook uses this; mid-turn text between tool calls is shown
    // but not fed to the reviewer (noise).
    let finalAssistantText = '';
    const finishWith = (opts?: { err?: string }) => {
      if (finished) return;
      finished = true;
      const events: StreamEvent[] = [];
      const result = makeResultEvent({
        durationMs: Date.now() - startedAt,
        error: opts?.err,
      });
      events.push(result);
      this.emit({ type: 'stream', conversationId: convId, events });
      const handsOffToReviewer = !opts?.err && !!finalAssistantText && !!args.reviewBackend;
      if (handsOffToReviewer) {
        this.emit({
          type: 'running',
          conversationId: convId,
          isRunning: true,
          activityLabel: 'Rebounding…',
        });
      } else {
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
      if (!opts?.err) {
        // Persist after the whole turn (including tool rounds) finishes.
        saveOllamaSession({
          sessionId: session!.sessionId,
          lastModel: session!.lastModel,
          messages: session!.messages,
          messageTimestamps: session!.messageTimestamps,
        });
      }
      if (session!.inFlight === controller) {
        session!.inFlight = undefined;
        session!.flowStepInFlight = false;
      }

      if (handsOffToReviewer) {
        void this.runOllamaReviewHook({
          convId,
          session: session!,
          userPrompt: args.prompt,
          assistantText: finalAssistantText,
          reviewBackend: args.reviewBackend as Backend,
          reviewMode: args.reviewMode ?? null,
          reviewModel: args.reviewModel ?? null,
          reviewPersona: args.reviewPersona ?? null,
          reviewerSessionIds: args.reviewerSessionIds ?? {},
          collabMaxTurns: args.collabMaxTurns ?? 3,
          reviewOllamaModel: args.reviewOllamaModel ?? null,
          reviewYolo: !!args.reviewYolo,
          cwd: args.cwd,
        });
      }
    };

    // Mark the start of "this turn" in the transcript — the loop helper
    // uses this to scrub prior tool-narration from the wire while keeping
    // anything from this turn forward (narration + nudge system message)
    // verbatim so the re-run round sees the model's own promise.
    const turnStartIndex = session.messages.length - 1;

    // Per-round UI bubble identity — each round needs a fresh
    // `assistant` event id so the renderer paints a new bubble instead
    // of mutating the previous round's. The loop helper's `roundStart`
    // event tells us when to mint a new one.
    let assistantEventId = randomUUID();
    let assistantRevision = 0;
    let postedToolCallsThisRound = false;

    // Ollama reports its counters once per round, on the `done` frame. Write
    // each round down as it lands — unlike every other backend there's no
    // transcript on disk for computeStats() to re-read later.
    const logOllamaUsage = (counts?: { promptEvalCount?: number; evalCount?: number }) => {
      const usage = ollamaUsage(counts);
      if (!usage) return;
      recordOllamaUsage({
        ts: Date.now(),
        cwd: args.cwd,
        model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      });
    };

    const driveLoop = async () => {
      const messageCountBefore = session!.messages.length;
      // Picking a local model is the on switch: bring the server up here
      // instead of making the user find a Start button. If it can't start,
      // the turn fails below with the usual "can't reach Ollama" message.
      if (ollamaServer.getStatus() !== 'running') {
        this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Starting Ollama…' });
        await ollamaServer.ensureRunning();
        this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Thinking…' });
      }
      // Resolve the tool protocol BEFORE building the prompt: the prompt and
      // the wire must agree on which one is in play, or the model renders our
      // text format using its own control tokens and corrupts the JSON (see
      // resolveNativeTools). Lives here rather than in the synchronous caller
      // because the capability probe is async — it's cached after the first
      // call per model, so this costs one local round-trip per session.
      const nativeTools = toolsEnabled
        ? await resolveNativeTools(model, enabledToolSet)
        : undefined;
      const systemPrompt = toolsEnabled
        ? buildOllamaToolSystemPrompt(args.cwd, enabledToolSet, { nativeTools: !!nativeTools })
        : '';
      const outcome = await runOllamaToolLoop(
        {
          model,
          cwd: args.cwd,
          signal: controller.signal,
          systemPrompt,
          messages: session!.messages,
          turnStartIndex,
          nudgeOnNarration: toolsEnabled,
          enabledTools: enabledToolSet,
          nativeTools,
        },
        (ev) => {
          if (ev.type === 'roundStart') {
            assistantEventId = randomUUID();
            assistantRevision = 0;
            postedToolCallsThisRound = false;
          } else if (ev.type === 'assistantDelta') {
            assistantRevision += 1;
            this.emit({
              type: 'stream',
              conversationId: convId,
              events: [
                makeAssistantEvent(model, ev.cumulative, assistantEventId, assistantRevision, {
                  thinking: ev.thinking,
                  isPartial: true,
                }),
              ],
            });
          } else if (ev.type === 'thinkingDelta') {
            // Thinking-only so far. Paint the bubble with an empty body and
            // the reasoning attached — otherwise a thinking model on a big
            // prompt shows nothing at all for minutes while it reasons.
            assistantRevision += 1;
            this.emit({
              type: 'stream',
              conversationId: convId,
              events: [
                makeAssistantEvent(model, '', assistantEventId, assistantRevision, {
                  thinking: ev.thinking,
                  isPartial: true,
                }),
              ],
            });
            this.emit({
              type: 'running',
              conversationId: convId,
              isRunning: true,
              activityLabel: 'Thinking…',
            });
          } else if (ev.type === 'roundComplete') {
            if (ev.toolCalls.length > 0 && !postedToolCallsThisRound) {
              // Finalize the bubble with tool_uses attached so the UI
              // can render the call inline with the intermediate text.
              assistantRevision += 1;
              postedToolCallsThisRound = true;
              this.emit({
                type: 'stream',
                conversationId: convId,
                events: [
                  makeAssistantEventWithTools(
                    model,
                    ev.text,
                    assistantEventId,
                    assistantRevision,
                    ev.toolCalls,
                    { thinking: ev.thinking, usage: ollamaUsage(ev.usage) },
                  ),
                ],
              });
              logOllamaUsage(ev.usage);
            } else if (ev.toolCalls.length === 0) {
              // Final round with no tools. Repaint the bubble one last
              // time so the round's reasoning and token usage land on a
              // settled (non-delta) event — the flow header's "local"
              // token chip and the usage rollups read `usage` off exactly
              // this event, and the streaming deltas never carry it.
              assistantRevision += 1;
              this.emit({
                type: 'stream',
                conversationId: convId,
                events: [
                  makeAssistantEvent(model, ev.text, assistantEventId, assistantRevision, {
                    thinking: ev.thinking,
                    usage: ollamaUsage(ev.usage),
                  }),
                ],
              });
              logOllamaUsage(ev.usage);
              // Keep finalAssistantText current for the reviewer hook below.
              if (ev.text) {
                finalAssistantText = ev.text;
                session!.currentAssistantText = ev.text;
              }
            }
          } else if (ev.type === 'toolResult') {
            this.emit({
              type: 'stream',
              conversationId: convId,
              events: [
                makeToolResultEvent([
                  {
                    id: ev.call.id,
                    content: ev.result.content,
                    isError: ev.result.isError,
                  },
                ]),
              ],
            });
          }
        },
      );

      // Sync messageTimestamps to whatever the loop appended. Granular
      // per-message timestamps aren't load-bearing — these only affect
      // the relative ordering of replayed rows — so a turn-end Date.now
      // is fine.
      while (session!.messageTimestamps.length < session!.messages.length) {
        session!.messageTimestamps.push(Date.now());
      }

      if (!outcome.ok) {
        const friendly = ollamaFriendlyError(outcome.error);
        this.emit({
          type: 'stream',
          conversationId: convId,
          events: [makeErrorEvent(friendly)],
        });
        // Roll back any messages added this turn (including the user
        // prompt) so a retry doesn't double-count them — matches the
        // prior single-round behaviour but extended to clean up any
        // partial tool-call rounds the helper may have pushed before
        // failing.
        while (session!.messages.length > messageCountBefore - 1) {
          session!.messages.pop();
          session!.messageTimestamps.pop();
        }
        finishWith({ err: friendly });
        return;
      }

      finishWith();
    };

    void driveLoop().catch((err) => {
      const message = err?.message ?? String(err);
      this.emit({
        type: 'stream',
        conversationId: convId,
        events: [makeErrorEvent(message)],
      });
      finishWith({ err: message });
    });
    return { ok: true };
  }

  /// Reviewer hook for the Ollama primary. Fires the secondary CLI (or
  /// another Ollama model) against the just-completed turn and, in
  /// collab mode, feeds the reviewer's text back into the primary so
  /// the loop continues. Mirrors the subprocess path's maybeRunReviewer
  /// but operates on an OllamaSession instead of an ActiveProcess.
  private async runOllamaReviewHook(params: {
    convId: UUID;
    session: OllamaSession;
    userPrompt: string;
    assistantText: string;
    reviewBackend: Backend;
    reviewMode: 'review' | 'collab' | null;
    reviewModel: string | null;
    reviewPersona: PersonaKey | null;
    reviewerSessionIds: Partial<Record<Backend, string>>;
    collabMaxTurns: number;
    reviewOllamaModel: string | null;
    reviewYolo: boolean;
    cwd: string;
  }): Promise<void> {
    const { convId, session, reviewBackend } = params;
    const settings = this.settingsProvider();
    const capturedBurst = session.collabBurst;
    const capturedRound = session.collabRoundsInBurst + 1;
    session.collabRoundsInBurst = capturedRound;
    let nextRoundQueued = false;
    try {

    // Review mode: reviewer can fire up to 2 times.
    //   - Round 1: always (subject to other gates below).
    //   - Round 2: only when the primary actually made code changes
    //     in response to the round-1 feedback. Lets the reviewer
    //     verify the fix landed; skips when the primary just pushed
    //     back in text (no new work to review).
    //   - Round 3+: never, no matter what. Hard stop avoids loops.
    // Collab mode keeps the reviewer firing until collabMaxTurns.
    // (Ollama has no tool tracking on its session, so didMutateCode
    // sees an empty list and round 2 is effectively never allowed —
    // ollama primaries don't edit files anyway.)
    if (params.reviewMode !== 'collab') {
      if (capturedRound > 2) return;
      if (capturedRound === 2 && !didMutateCode([])) return;
    }
    // Skip the review entirely when the persona only makes sense on
    // code-changing turns (half-finished, security) and the assistant
    // didn't actually edit anything. Ollama can't invoke edit tools
    // today, so for those personas this always skips on ollama —
    // intentional: a "look for stubs" reviewer firing on text-only
    // turns just rubber-stamps and burns tokens.
    if (
      params.reviewPersona &&
      PERSONA_REQUIRES_CODE_CHANGES[params.reviewPersona] &&
      !didMutateCode([])
    ) {
      return;
    }

    const result = await this.runReviewer({
      conversationId: convId,
      reviewBackend,
      reviewMode: params.reviewMode,
      reviewModel: params.reviewModel,
      reviewPersona: params.reviewPersona,
      reviewerSessionIds: params.reviewerSessionIds,
      cwd: params.cwd,
      summary: {
        primaryBackend: 'ollama',
        userPrompt: params.userPrompt,
        assistantText: params.assistantText,
        // Ollama doesn't emit tool_use events today, so tool activity is
        // empty. The reviewer prompt handles the empty case gracefully.
        toolActivity: '',
        priorTurns: session.priorTurns,
      },
      backendPathOverride: settings.backendPaths[reviewBackend],
      ollamaModel:
        reviewBackend === 'ollama'
          ? await this.resolveOllamaReviewerModel(params.reviewOllamaModel)
          : undefined,
      yolo: params.reviewYolo,
    });

    // Stale burst — user sent a new message; abandon.
    if (session.collabBurst !== capturedBurst) return;
    // Reviewer errored or had nothing to say.
    if (result.error || !result.text.trim()) return;
    // Reviewer signaled "all good" with no actionable feedback. Don't
    // burn a primary turn asking it to "incorporate or push back" when
    // there's nothing to engage with. The verdict card still renders.
    if (isAllGoodReviewerResponse(result.text, params.reviewPersona)) return;
    // Round-cap gate. Collab uses the configured budget; review mode
    // gets a cap of 2 so its single round-1 feedback passes through
    // (round 2+ is short-circuited at the top of this method, so the
    // 2 here is just a number that doesn't trip on round 1).
    const cap = params.reviewMode === 'collab' ? params.collabMaxTurns || 3 : 2;
    if (capturedRound >= cap) return;
    // Session torn down.
    if (this.ollamaSessions.get(convId) !== session) return;

    // Ping-pong: feed the reviewer's critique back to the primary as a
    // synthetic user turn. We re-enter sendOllama with the
    // `syntheticFromCollab` flag so it doesn't emit a user bubble and
    // doesn't bump the burst counter.
    const pingPrompt = [
      `The secondary reviewer (${reviewBackend}) had this take on your last turn:`,
      '',
      result.text,
      '',
      `Please respond — either incorporate their feedback or push back with reasoning.`,
    ].join('\n');

    this.emit({
      type: 'syntheticPrompt',
      conversationId: convId,
      hash: hashSyntheticPrompt(pingPrompt),
    });
    this.emit({
      type: 'running',
      conversationId: convId,
      isRunning: true,
      activityLabel: `Collab round ${capturedRound + 1}…`,
    });

    nextRoundQueued = true;
    this.sendOllama(
      {
        conversationId: convId,
        prompt: pingPrompt,
        backend: 'ollama',
        cwd: params.cwd,
        model: session.lastModel,
        permissionMode: 'default',
        reviewBackend,
        reviewMode: params.reviewMode,
        reviewModel: params.reviewModel,
        reviewPersona: params.reviewPersona,
        reviewerSessionIds: params.reviewerSessionIds,
        collabMaxTurns: params.collabMaxTurns,
        reviewOllamaModel: params.reviewOllamaModel,
        reviewYolo: params.reviewYolo,
      },
      { syntheticFromCollab: true },
    );
    } finally {
      if (!nextRoundQueued) {
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
    }
  }

  private async sendGeminiAcp(
    args: SendArgs,
    options: { syntheticFromCollab: boolean; userEventAlreadyEmitted: boolean },
  ): Promise<void> {
    const convId = args.conversationId;
    // If a prompt is still streaming, stash this turn and drain it when
    // the current one resolves. Without this guard, resetting session
    // state (currentAssistantText etc.) mid-stream would blank the bubble
    // and a second session/prompt would race the first.
    const inFlight = this.geminiAcpSessions.get(convId);
    if (inFlight?.promptInFlight) {
      if (!options.syntheticFromCollab && !options.userEventAlreadyEmitted) {
        this.emitLocalUser(convId, args.prompt, args.attachments, args.localUserId, args.displayText);
      }
      inFlight.queuedPrompt = {
        args,
        syntheticFromCollab: options.syntheticFromCollab,
      };
      return;
    }

    let session: GeminiAcpSession;
    try {
      session = await this.ensureGeminiAcpSession(args);
      this.geminiAcpSupported = true;
    } catch (err: any) {
      if (this.geminiAcpSupported !== true) {
        this.geminiAcpSupported = false;
        this.killGeminiAcp(convId);
        this.sendSubprocess(args, {
          syntheticFromCollab: options.syntheticFromCollab,
          userEventAlreadyEmitted: options.userEventAlreadyEmitted,
        });
        return;
      }
      const message = err?.message ?? String(err);
      this.emit({ type: 'error', conversationId: convId, message });
      this.emit({ type: 'running', conversationId: convId, isRunning: false });
      return;
    }

    if (!options.syntheticFromCollab && !options.userEventAlreadyEmitted) {
      this.emitLocalUser(convId, args.prompt, args.attachments, args.localUserId, args.displayText);
    }

    if (session.currentUserPrompt || session.currentAssistantText) {
      session.priorTurns.push({
        userPrompt: session.currentUserPrompt,
        assistantText: session.currentAssistantText,
      });
    }
    session.currentUserPrompt = args.prompt;
    session.currentAssistantText = '';
    session.currentThinkingText = '';
    session.currentToolUses = [];
    session.currentToolUseIndex.clear();
    session.currentToolActivity = [];
    session.currentAssistantEventId = undefined;
    session.currentAssistantNeedsSplit = false;
    session.reviewBackend = (args.reviewBackend as Backend | null) ?? null;
    session.reviewMode = args.reviewMode ?? null;
    session.reviewModel = args.reviewModel ?? null;
    session.reviewPersona = args.reviewPersona ?? null;
    session.reviewerSessionIds = { ...(args.reviewerSessionIds ?? {}) };
    session.collabMaxTurns = args.collabMaxTurns ?? 3;
    session.reviewOllamaModel = args.reviewOllamaModel ?? null;
    session.reviewYolo = !!args.reviewYolo;
    session.cwd = args.cwd;
    session.turnStartedAt = Date.now();
    if (!options.syntheticFromCollab) {
      session.collabBurst += 1;
      session.collabRoundsInBurst = 0;
      this.reviewer.resetRounds(convId);
    }

    this.emit({
      type: 'running',
      conversationId: convId,
      isRunning: true,
      activityLabel: 'Thinking…',
    });
    session.promptInFlight = true;

    try {
      const result = await session.client.request('session/prompt', {
        sessionId: session.sessionId,
        prompt: buildGeminiAcpPromptBlocks(args.prompt, args.attachments ?? []),
      });
      session.promptInFlight = false;
      const resultInfo = geminiAcpResultInfo(result, Date.now() - session.turnStartedAt);
      this.emit({
        type: 'stream',
        conversationId: convId,
        events: [
          {
            id: randomUUID(),
            timestamp: Date.now(),
            raw: JSON.stringify(result),
            kind: { type: 'result', info: resultInfo },
            revision: 0,
          },
        ],
      });
      const handsOffToReviewer = !resultInfo.isError && !!session.reviewBackend;
      if (handsOffToReviewer) {
        this.emit({
          type: 'running',
          conversationId: convId,
          isRunning: true,
          activityLabel: 'Rebounding…',
        });
      } else {
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
      void this.maybeRunGeminiAcpReviewer(convId, session, resultInfo.isError);
      this.drainGeminiAcpQueue(convId);
    } catch (err: any) {
      session.promptInFlight = false;
      const message = err?.message ?? String(err);
      this.emit({ type: 'error', conversationId: convId, message });
      this.emit({ type: 'running', conversationId: convId, isRunning: false });
      this.drainGeminiAcpQueue(convId);
    }
  }

  private drainGeminiAcpQueue(convId: UUID): void {
    const session = this.geminiAcpSessions.get(convId);
    if (!session) return;
    const queued = session.queuedPrompt;
    if (!queued) return;
    session.queuedPrompt = undefined;
    // The local user bubble was already emitted when the prompt queued, so
    // pass `userEventAlreadyEmitted: true` to avoid a duplicate.
    void this.sendGeminiAcp(queued.args, {
      syntheticFromCollab: queued.syntheticFromCollab,
      userEventAlreadyEmitted: true,
    });
  }

  private async ensureGeminiAcpSession(args: SendArgs): Promise<GeminiAcpSession> {
    const convId = args.conversationId;
    let session = this.geminiAcpSessions.get(convId);
    const sandboxed = shouldSandboxSpawn(args);
    if (session && (session.cwd !== args.cwd || session.sandboxed !== sandboxed || session.mcpRevision !== this.mcpRevision)) {
      if (!args.sessionId) args = { ...args, sessionId: session.sessionId };
      this.killGeminiAcp(convId);
      session = undefined;
    }
    if (!session) {
      const binary = this.resolveBinary('gemini');
      const env = this.buildEnv(binary);
      const next = {} as GeminiAcpSession;
      next.sessionId = undefined;
      next.initialized = false;
      next.promptInFlight = false;
      next.closing = false;
      next.lastActivityAt = Date.now();
      next.stderrBuffer = '';
      next.currentModelId = '';
      next.currentModeId = '';
      next.currentAssistantEventId = undefined;
      next.currentAssistantText = '';
      next.currentThinkingText = '';
      next.currentToolUses = [];
      next.currentToolUseIndex = new Map();
      next.currentAssistantNeedsSplit = false;
      next.currentUserPrompt = '';
      next.currentToolActivity = [];
      next.priorTurns = [];
      next.reviewBackend = null;
      next.reviewMode = null;
      next.reviewModel = null;
      next.reviewPersona = null;
      next.reviewerSessionIds = {};
      next.collabMaxTurns = 3;
      next.reviewOllamaModel = null;
      next.reviewYolo = false;
      next.collabBurst = 0;
      next.collabRoundsInBurst = 0;
      next.cwd = args.cwd;
      next.sandboxed = sandboxed;
      next.mcpRevision = this.mcpRevision;
      next.turnStartedAt = 0;
      next.pendingPermissions = new Map();
      next.client = new GeminiAcpClient({
        binary,
        cwd: args.cwd,
        env,
        launch: (command, argv) => this.launchCommand(args, command, argv),
        onNotification: async (method, params) => this.handleGeminiAcpNotification(convId, method, params),
        onRequest: async (id, method, params) => this.handleGeminiAcpRequest(convId, id, method, params),
        onStderr: (chunk) => this.handleGeminiAcpStderr(convId, chunk),
        onClose: (code) => this.handleGeminiAcpClose(convId, code),
      });
      this.geminiAcpSessions.set(convId, next);
      session = next;
    }

    if (!session.initialized) {
      await session.client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          auth: { terminal: false },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'overcli', version: '0.1.0' },
      });

      const resumed = !!args.sessionId;
      const opened = resumed
        ? await session.client.request('session/resume', {
            sessionId: args.sessionId,
            cwd: args.cwd,
            mcpServers: geminiMcpServers(args),
          })
        : await session.client.request('session/new', { cwd: args.cwd, mcpServers: geminiMcpServers(args) });

      session.initialized = true;
      session.sessionId = resumed ? args.sessionId : opened.sessionId;
      session.currentModelId = opened.models?.currentModelId ?? args.model ?? 'gemini';
      session.currentModeId = opened.modes?.currentModeId ?? geminiAcpPermissionMode(args.permissionMode);
      await this.applyGeminiAcpSettings(session, args);

      this.emit({
        type: 'stream',
        conversationId: convId,
        events: [
          {
            id: randomUUID(),
            timestamp: Date.now(),
            raw: JSON.stringify(opened),
            kind: {
              type: 'systemInit',
              info: {
                sessionId: session.sessionId ?? '',
                model: session.currentModelId || args.model || 'gemini',
                cwd: args.cwd,
                apiKeySource: 'acp',
                tools: [],
                slashCommands: [],
                mcpServers: [],
              },
            },
            revision: 0,
          },
        ],
      });
      this.emit({
        type: 'sessionConfigured',
        conversationId: convId,
        sessionId: session.sessionId ?? '',
      });
    } else {
      await this.applyGeminiAcpSettings(session, args);
    }

    return session;
  }

  private async applyGeminiAcpSettings(session: GeminiAcpSession, args: SendArgs): Promise<void> {
    if (!session.sessionId) return;
    const desiredMode = geminiAcpPermissionMode(args.permissionMode);
    if (desiredMode && session.currentModeId !== desiredMode) {
      await session.client.request('session/set_mode', {
        sessionId: session.sessionId,
        modeId: desiredMode,
      });
      session.currentModeId = desiredMode;
    }
    const desiredModel = args.model?.trim();
    if (desiredModel && session.currentModelId !== desiredModel) {
      await session.client.request('session/set_model', {
        sessionId: session.sessionId,
        modelId: desiredModel,
      });
      session.currentModelId = desiredModel;
    }
  }

  private async handleGeminiAcpNotification(convId: UUID, method: string, params: any): Promise<void> {
    if (method !== 'session/update') return;
    const session = this.geminiAcpSessions.get(convId);
    if (!session) return;

    const update = params?.update;
    if (!update) return;
    const events: StreamEvent[] = [];

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = geminiAcpTextContent(update.content);
        if (text) {
          session.currentAssistantText += text;
          events.push(this.geminiAcpAssistantSnapshot(session, update));
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = geminiAcpTextContent(update.content);
        if (text) {
          session.currentThinkingText += text;
          events.push(this.geminiAcpAssistantSnapshot(session, update));
        }
        break;
      }
      case 'tool_call': {
        const toolUse = geminiAcpToolUse(update);
        if (toolUse) {
          this.upsertGeminiAcpToolUse(session, toolUse);
          const line = summarizeToolUse(toolUse.name, toolUse.inputJSON, toolUse.filePath);
          if (line) session.currentToolActivity.push(line);
          events.push(this.geminiAcpAssistantSnapshot(session, update));
        }
        break;
      }
      case 'tool_call_update': {
        const toolUse = geminiAcpToolUse(update);
        if (toolUse) {
          this.upsertGeminiAcpToolUse(session, toolUse);
          events.push(this.geminiAcpAssistantSnapshot(session, update));
        }
        if (update.status === 'completed' || update.status === 'failed') {
          events.push({
            id: randomUUID(),
            timestamp: Date.now(),
            raw: JSON.stringify(update),
            kind: {
              type: 'toolResult',
              results: [
                {
                  id: update.toolCallId ?? randomUUID(),
                  content: geminiAcpToolResultText(update),
                  isError: update.status === 'failed',
                },
              ],
            },
            revision: 0,
          });
          session.currentAssistantNeedsSplit = true;
        }
        break;
      }
      case 'current_mode_update':
        session.currentModeId = update.currentModeId ?? session.currentModeId;
        break;
      default:
        break;
    }

    if (!events.length) return;
    this.emit({ type: 'stream', conversationId: convId, events });
    const last = events[events.length - 1];
    if (last.kind.type === 'assistant') {
      if (last.kind.info.toolUses.length > 0) {
        this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Running tools…' });
      } else if (last.kind.info.text.trim() || last.kind.info.thinking.length > 0) {
        this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Writing…' });
      }
    } else if (last.kind.type === 'toolResult') {
      this.emit({ type: 'running', conversationId: convId, isRunning: true, activityLabel: 'Reading tool output…' });
    }
  }

  private async handleGeminiAcpRequest(
    convId: UUID,
    id: string | number | null,
    method: string,
    params: any,
  ): Promise<any> {
    if (method !== 'session/request_permission') {
      throw new Error(`Unsupported ACP client request: ${method}`);
    }
    const session = this.geminiAcpSessions.get(convId);
    if (!session) throw new Error('Gemini ACP session missing');

    const toolUse = geminiAcpToolUse(params?.toolCall);
    const events: StreamEvent[] = [];
    if (toolUse) {
      this.upsertGeminiAcpToolUse(session, toolUse);
      const line = summarizeToolUse(toolUse.name, toolUse.inputJSON, toolUse.filePath);
      if (line) session.currentToolActivity.push(line);
      events.push(this.geminiAcpAssistantSnapshot(session, params?.toolCall));
    }

    const requestId = String(id);
    events.push({
      id: randomUUID(),
      timestamp: Date.now(),
      raw: JSON.stringify(params),
      kind: {
        type: 'permissionRequest',
        info: {
          backend: 'gemini',
          requestId,
          toolName: geminiAcpPermissionToolName(params?.toolCall),
          description: params?.toolCall?.title ?? '',
          toolInput: geminiAcpPermissionInput(params?.toolCall),
        },
      },
      revision: 0,
    });
    this.emit({ type: 'stream', conversationId: convId, events });

    return await new Promise((resolve) => {
      session.pendingPermissions.set(requestId, {
        requestId,
        toolCallId: params?.toolCall?.toolCallId ?? '',
        options: Array.isArray(params?.options) ? params.options : [],
        resolve: (approved: boolean) => {
          resolve({ outcome: geminiAcpPermissionOutcome(params?.options ?? [], approved) });
        },
      });
    });
  }

  private handleGeminiAcpStderr(convId: UUID, chunk: string): void {
    const session = this.geminiAcpSessions.get(convId);
    if (!session) return;
    session.stderrBuffer += chunk;
    if (session.stderrBuffer.length > 5000) {
      session.stderrBuffer = session.stderrBuffer.slice(-5000);
    }
  }

  private handleGeminiAcpClose(convId: UUID, code: number | null): void {
    const session = this.geminiAcpSessions.get(convId);
    if (!session) return;
    const closing = session.closing;
    const wasRunning = session.promptInFlight;
    const stderr = session.stderrBuffer.trim();
    this.geminiAcpSessions.delete(convId);
    if (!closing && wasRunning && code != null && code !== 0 && code !== 143) {
      this.emit({
        type: 'error',
        conversationId: convId,
        message: `gemini ACP exited with status ${code}. ${stderr ? `Recent stderr: ${stderr.slice(-500)}` : ''}`.trim(),
      });
      this.emit({ type: 'running', conversationId: convId, isRunning: false });
    }
  }

  private cancelGeminiAcp(conversationId: UUID): void {
    const session = this.geminiAcpSessions.get(conversationId);
    if (!session) return;
    session.queuedPrompt = undefined;
    if (!session.promptInFlight || !session.sessionId) return;
    void session.client.notify('session/cancel', { sessionId: session.sessionId });
  }

  private killGeminiAcp(conversationId: UUID): void {
    const session = this.geminiAcpSessions.get(conversationId);
    if (!session) return;
    session.queuedPrompt = undefined;
    session.closing = true;
    if (session.sessionId) {
      void session.client.request('session/close', { sessionId: session.sessionId }).catch(() => {});
    }
    session.client.close();
    this.geminiAcpSessions.delete(conversationId);
    this.reviewer.dispose(conversationId);
  }

  private geminiAcpAssistantSnapshot(session: GeminiAcpSession, raw: any): StreamEvent {
    if (session.currentAssistantNeedsSplit) {
      session.currentAssistantEventId = undefined;
      session.currentAssistantText = '';
      session.currentThinkingText = '';
      session.currentToolUses = [];
      session.currentToolUseIndex.clear();
      session.currentAssistantNeedsSplit = false;
    }
    if (!session.currentAssistantEventId) session.currentAssistantEventId = randomUUID();
    return {
      id: session.currentAssistantEventId,
      timestamp: Date.now(),
      raw: typeof raw === 'string' ? raw : JSON.stringify(raw),
      kind: {
        type: 'assistant',
        info: {
          model: session.currentModelId || 'gemini',
          text: session.currentAssistantText,
          toolUses: [...session.currentToolUses],
          thinking: session.currentThinkingText ? [session.currentThinkingText] : [],
        },
      },
      revision: 0,
    };
  }

  private upsertGeminiAcpToolUse(session: GeminiAcpSession, toolUse: ToolUseBlock): void {
    const idx = session.currentToolUseIndex.get(toolUse.id);
    if (idx == null) {
      session.currentToolUseIndex.set(toolUse.id, session.currentToolUses.length);
      session.currentToolUses.push(toolUse);
      return;
    }
    session.currentToolUses[idx] = toolUse;
  }

  private async maybeRunGeminiAcpReviewer(
    convId: UUID,
    session: GeminiAcpSession,
    resultIsError: boolean,
  ): Promise<void> {
    if (resultIsError) return;
    if (!session.reviewBackend) return;
    const settings = this.settingsProvider();
    const capturedBurst = session.collabBurst;
    const capturedRound = session.collabRoundsInBurst + 1;
    session.collabRoundsInBurst = capturedRound;
    let nextRoundQueued = false;
    try {

    // Review mode: reviewer fires up to 2x — round 1 always, round 2
    // only when the primary made code changes in response to feedback
    // (so the fix gets verified). Round 3+ never. See ollama hook for
    // full rationale.
    if (session.reviewMode !== 'collab') {
      if (capturedRound > 2) return;
      if (capturedRound === 2 && !didMutateCode(session.currentToolActivity)) return;
    }
    // Skip the review entirely when the persona only makes sense on
    // code-changing turns and this turn was text-only.
    if (
      session.reviewPersona &&
      PERSONA_REQUIRES_CODE_CHANGES[session.reviewPersona] &&
      !didMutateCode(session.currentToolActivity)
    ) {
      return;
    }

    const result = await this.runReviewer({
      conversationId: convId,
      reviewBackend: session.reviewBackend,
      reviewMode: session.reviewMode,
      reviewModel: session.reviewModel,
      reviewPersona: session.reviewPersona,
      reviewerSessionIds: session.reviewerSessionIds,
      cwd: session.cwd,
      summary: {
        primaryBackend: 'gemini',
        userPrompt: session.currentUserPrompt,
        assistantText: session.currentAssistantText,
        toolActivity: session.currentToolActivity.join('\n'),
        priorTurns: session.priorTurns,
      },
      backendPathOverride: settings.backendPaths[session.reviewBackend],
      ollamaModel:
        session.reviewBackend === 'ollama'
          ? await this.resolveOllamaReviewerModel(session.reviewOllamaModel)
          : undefined,
      yolo: session.reviewYolo,
    });

    if (session.collabBurst !== capturedBurst) return;
    if (result.error || !result.text.trim()) return;
    // Reviewer signaled "all good" → skip the synthetic feed-back round.
    if (isAllGoodReviewerResponse(result.text, session.reviewPersona)) return;
    // Round-cap: collab uses configured budget; review uses 2 so the
    // single round-1 feedback passes (round 2+ is short-circuited at
    // the top of this method).
    const cap = session.reviewMode === 'collab' ? session.collabMaxTurns || 3 : 2;
    if (capturedRound >= cap) return;
    if (this.geminiAcpSessions.get(convId) !== session) return;

    nextRoundQueued = true;

    const pingPrompt = [
      `The secondary reviewer (${session.reviewBackend}) had this take on your last turn:`,
      '',
      result.text,
      '',
      `Please respond — either incorporate their feedback or push back with reasoning.`,
    ].join('\n');

    this.emit({
      type: 'syntheticPrompt',
      conversationId: convId,
      hash: hashSyntheticPrompt(pingPrompt),
    });
    this.emit({
      type: 'running',
      conversationId: convId,
      isRunning: true,
      activityLabel: `Collab round ${capturedRound + 1}…`,
    });

    await this.sendGeminiAcp(
      {
        conversationId: convId,
        prompt: pingPrompt,
        backend: 'gemini',
        cwd: session.cwd,
        model: session.currentModelId,
        permissionMode: 'default',
        sessionId: session.sessionId,
        reviewBackend: session.reviewBackend,
        reviewMode: session.reviewMode,
        reviewModel: session.reviewModel,
        reviewPersona: session.reviewPersona,
        reviewerSessionIds: session.reviewerSessionIds,
        collabMaxTurns: session.collabMaxTurns,
        reviewOllamaModel: session.reviewOllamaModel,
        reviewYolo: session.reviewYolo,
      },
      { syntheticFromCollab: true, userEventAlreadyEmitted: true },
    );
    } finally {
      if (!nextRoundQueued) {
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
    }
  }

  /// `binary argv`, wrapped in the Seatbelt write jail when this send asks
  /// for it (see `shouldSandboxSpawn`), otherwise unchanged. The profile is
  /// written under the app's data dir, which no jailed step can write — a
  /// profile in $TMPDIR could be rewritten by one step to free the next.
  private launchCommand(
    args: SendArgs,
    binary: string,
    argv: string[],
  ): { command: string; args: string[] } {
    const jail = seatbeltProfileFor(args);
    // Seatbelt is macOS-only; the worker user is Linux-only. Never both.
    if (!jail) return workerLaunch(binary, argv);
    const { profile, roots } = jail;
    log(
      'info',
      'runner.sandbox',
      `${args.backend} conv=${args.conversationId} write-jailed to ${roots.writable.length} roots (${roots.denied.length} re-denied) :: ${profile}`,
    );
    return sandboxedCommand(binary, argv, profile);
  }

  private spawnFor(args: SendArgs): ActiveProcess {
    const binary = this.resolveBinary(args.backend);
    const env = { ...this.buildEnv(binary, args.backend, args.cwd), ...(args.backend === 'claude' ? { ...this.claudeBrokerEnvByConv.get(args.conversationId), ...runToolRelayEnv(args.conversationId) } : {}), ...conversationEnv(args.conversationId) };
    if (shouldSandboxSpawn(args)) {
      const scratch = sandboxScratchDir(args.conversationId);
      try {
        // Marks the dir in use, so the startup sweep measures disuse.
        fs.mkdirSync(scratch, { recursive: true });
        const now = new Date();
        fs.utimesSync(scratch, now, now);
      } catch {
        // npm and uv create it themselves; this is only the sweep's clock.
      }
      env.npm_config_cache = path.join(scratch, 'npm');
      env.UV_CACHE_DIR = path.join(scratch, 'uv');
    }
    // Held by overcli's gate hook (codexGate.ts): Codex runs without its own
    // sandbox and its hook asks the broker about each call.
    const codexGate = args.backend === 'codex' ? this.codexGateEnvByConv.get(args.conversationId) : undefined;
    if (codexGate) Object.assign(env, codexGate);
    const codexPerms = args.backend === 'codex'
      ? (codexGate ? { sandbox: 'danger-full-access', approval: 'never' } : codexTransportPermissions(args.permissionMode))
      : null;
    // `send` refused an Ergo turn with no route already.
    const routed = args.backend === 'codex' ? this.codexRouteFor(args.model, env) : undefined;
    const codexRoute = routed && !('error' in routed) ? routed : undefined;
    if (codexRoute) {
      Object.assign(env, codexRoute.env);
      for (const k of codexRoute.unsetEnv ?? []) delete env[k];
    }
    const codexMcp = args.backend === 'codex' ? codexMcpConfig(args, env) : undefined;
    // Web search is Codex's own, and no hook sees it: off unless the run may.
    const noWebSearch = !!codexGate && !!args.enabledTools && !args.enabledTools.includes('WebSearch');
    const codexConfig = codexRoute || codexMcp || noWebSearch
      ? { ...(codexRoute?.config ?? {}), ...(codexMcp ?? {}), ...(noWebSearch ? { web_search: 'disabled' } : {}) }
      : undefined;
    const codexMode: 'exec' | 'app-server' | undefined =
      args.backend === 'codex' ? this.pickCodexMode(binary, env) : undefined;
    if (args.backend === 'codex' && codexMode === 'app-server' && codexPerms) {
      return this.spawnCodexAppServer(args, binary, env, codexPerms, codexRoute, codexConfig, !!codexGate);
    }
    const spawnArgs = this.buildArgs({ ...(codexRoute ? { ...args, model: codexRoute.model } : args), ...(codexGate ? { codexGated: true } : {}) }, codexMode, codexConfig);
    // An empty model means `buildArgs` drops `--model` and the CLI silently
    // picks its own default — the user ends up on a model they didn't choose
    // while the header still shows the one they did. Callers are expected to
    // resolve a concrete id (flow steps carry their participant's model; chat
    // falls back to the configured default), so blank here is a bug upstream.
    // Warn rather than substitute: guessing a model would hide the defect the
    // same way the CLI's default did.
    // Copilot rides the prompt in argv (claude/codex/gemini use stdin), so the
    // raw text would otherwise land in session.log on disk. Redact it, and cap
    // any other long arg, so this line stays a diagnostic and not a transcript.
    const safeArgs = sanitizeSpawnArgs(spawnArgs, args.prompt);
    log(
      args.model ? 'info' : 'warn',
      'runner.spawn',
      `${args.backend} conv=${args.conversationId} model=${args.model || '(unset — CLI will pick its own default)'} :: ${binary} ${safeArgs.join(' ')}`,
    );
    const shell = backendNeedsShell(binary);
    const launch = this.launchCommand(args, binary, spawnArgs);
    const proc = spawn(launch.command, launch.args, {
      cwd: args.cwd,
      env,
      shell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const active: ActiveProcess = {
      proc,
      backend: args.backend,
      sessionId: args.sessionId,
      ...this.launchParamsFor(args, args.effortLevel),
      stdoutBuffer: '',
      stderrBuffer: '',
      recentStderr: '',
      codexMode,
      pendingPermissions: new Map(),
      pendingCodexApprovals: new Map(),
      pendingUserInputs: new Map(),
      currentUserPrompt: args.prompt,
      currentAssistantText: '',
      currentToolActivity: [],
      pendingBackgroundTasks: new Set(),
      priorTurns: [],
      reviewBackend: (args.reviewBackend as Backend | null) ?? null,
      reviewMode: args.reviewMode ?? null,
      reviewModel: args.reviewModel ?? null,
      reviewPersona: args.reviewPersona ?? null,
      reviewerSessionIds: { ...(args.reviewerSessionIds ?? {}) },
      collabMaxTurns: args.collabMaxTurns ?? 3,
      reviewOllamaModel: args.reviewOllamaModel ?? null,
      reviewYolo: !!args.reviewYolo,
      collabBurst: 0,
      collabRoundsInBurst: 0,
      allowedDirs: normalizeAllowedDirs(args.cwd, args.allowedDirs),
      sessionAllowedTools: new Set(),
      guarded: !!args.interactive,
      lastActivityAt: Date.now(),
      parserState: getBackendSpec(args.backend).makeParserState?.({ codexMode }),
    };
    this.procs.set(args.conversationId, active);
    if (args.backend === 'codex' && codexMode && codexPerms) {
      this.emit({
        type: 'codexRuntimeMode',
        conversationId: args.conversationId,
        mode: codexMode,
        sandbox: codexPerms.sandbox,
        approval: codexPerms.approval,
      });
    }

    proc.stdout.setEncoding('utf-8');
    proc.stdout.on('data', (chunk: string) => this.handleStdout(args.conversationId, active, chunk));
    proc.stderr.setEncoding('utf-8');
    proc.stderr.on('data', (chunk: string) => this.handleStderr(args.conversationId, active, chunk));
    // A spawn failure (e.g. the CLI isn't installed / not on PATH) emits
    // 'error' and often no 'close'. Without a listener Node rethrows it as
    // an uncaught exception that crashes the main process, and the turn
    // hangs forever. Surface a clean error and run the normal close cleanup.
    let spawnFailed = false;
    proc.on('error', (err: NodeJS.ErrnoException) => {
      // A signal that couldn't be delivered (EPERM: the process runs as the
      // worker user and the server lacks CAP_KILL) is not the process going
      // away. Node raises it synchronously from inside `proc.kill()`; read as
      // a close, it ended the conversation's live turn and released its
      // broker and MCP config, so the relaunch came up without them.
      if (isSignalError(err)) {
        log('warn', 'runner.kill', `${args.backend} conv=${args.conversationId} pid=${proc.pid ?? '-'} couldn't be signalled (${err.code ?? err.message}); the server needs CAP_KILL to stop worker processes`);
        return;
      }
      spawnFailed = true;
      const message = spawnFailureMessage(
        { backend: args.backend, binary, cwd: args.cwd },
        err,
      );
      this.emit({ type: 'error', conversationId: args.conversationId, message });
      this.handleActiveClose(args.conversationId, active, null);
    });
    proc.on('close', (code, signal) => {
      // A failed spawn emits both `error` and `close` on Node. The error
      // handler already cleaned up and surfaced the useful cause; processing
      // close too would overwrite it with "exited with status -2".
      if (!spawnFailed) this.handleActiveClose(args.conversationId, active, code, signal);
    });
    return active;
  }


  private buildArgs(args: SendArgs, _codexMode?: 'proto' | 'exec' | 'app-server', codexConfig?: Record<string, unknown>): string[] {
    return getBackendSpec(args.backend).buildArgs({ ...this.toBackendArgs(args), codexConfig }, this.backendCtx());
  }

  private buildEnvelope(args: SendArgs, _active: ActiveProcess): string {
    return getBackendSpec(args.backend).buildEnvelope(this.toBackendArgs(args), this.backendCtx());
  }

  private handleStdout(convId: UUID, active: ActiveProcess, chunk: string): void {
    // See handleParsedEvents: a superseded process's last words are dropped.
    if (!isCurrentProcess(this.procs.get(convId), active)) return;
    const spec = getBackendSpec(active.backend);
    if (!spec.parseChunk) return;
    const result = spec.parseChunk(chunk, active.parserState);
    const sessionConfigured = result.sessionConfigured;
    if (sessionConfigured?.sessionId && !active.sessionId) {
      active.sessionId = sessionConfigured.sessionId;
    }
    if (result.liveActivity) {
      // Codex exec emits a single growing assistant snapshot per chunk
      // with no end-of-turn marker on the stream itself; the runner
      // bumps the running pill so the user sees we're still alive.
      this.emit({
        type: 'running',
        conversationId: convId,
        isRunning: true,
        activityLabel: result.liveActivity,
      });
    }
    // A single stdout read can carry dozens of `stream_event` deltas for
    // the same in-flight message. Each delta produces an assistant
    // snapshot with the same id — only the last one has useful content.
    // Collapse intra-chunk duplicates so we ship one snapshot per id to
    // the renderer instead of forcing it to merge + re-render each one.
    const collapsed = collapsePartialAssistants(result.events);
    this.handleParsedEvents(convId, active, collapsed, sessionConfigured);
  }

  private handleParsedEvents(
    convId: UUID,
    active: ActiveProcess,
    emitted: StreamEvent[],
    sessionConfigured?: { sessionId: string; rolloutPath?: string },
  ): void {
    // A superseded process (killed to relaunch with changed params, e.g. a
    // prewarm the real send respawned) can still flush output on its way
    // out: the CLI answers SIGTERM / stdin EOF with a final `result`. That
    // result belongs to no turn, and passing it on would end the live
    // turn's running state — which a flow reads as its step finishing, off
    // an empty buffer. Only the conversation's current process speaks.
    if (!isCurrentProcess(this.procs.get(convId), active)) return;
    if (emitted.length) {
      let turnEnded = false;
      let nextActivity: string | undefined;
      for (const e of emitted) {
        if (e.kind.type === 'codexApproval') {
          active.pendingCodexApprovals.set(e.kind.info.callId, () => {});
        } else if (e.kind.type === 'result') {
          turnEnded = true;
          active.turnInFlight = false;
        } else if (e.kind.type === 'assistant') {
          if (e.kind.info.text && e.kind.info.text.length > active.currentAssistantText.length) {
            active.currentAssistantText = e.kind.info.text;
          }
          // Skip reviewer-digest bookkeeping for streaming snapshots —
          // the final non-partial `assistant` event arrives with the
          // complete tool-use list and will log it once. Without this
          // guard a long response pushes hundreds of duplicate entries
          // into the reviewer summary.
          if (!e.kind.info.isPartial) {
            for (const t of e.kind.info.toolUses) {
              const line = summarizeToolUse(t.name, t.inputJSON, t.filePath);
              if (line) active.currentToolActivity.push(line);
              // Every call the turn makes, however it was approved (the CLI's
              // own rules, a remembered one, a card): a credential-shaped read
              // makes the safe grant ask for tool calls from here on.
              if (readsSecretShaped(t.name, t.inputJSON)) (active.restOfTurn ??= {}).readSecret = true;
            }
          }
          if (e.kind.info.toolUses.length > 0) nextActivity = 'Running tools…';
          else if (e.kind.info.text.length > 0 || e.kind.info.thinking.length > 0) nextActivity = 'Writing…';
        } else if (e.kind.type === 'toolResult' || e.kind.type === 'patchApply') {
          nextActivity = 'Reading tool output…';
        } else if (e.kind.type === 'taskProgress') {
          // Track detached background agents/workflows so the reviewer
          // doesn't fire while one is still working. `started`/`progress`
          // mark it in-flight; `completed` (from task_notification) drains
          // it. See pendingBackgroundTasks + the turnEnded gate below.
          const { toolUseId, phase } = e.kind.info;
          if (toolUseId) {
            if (phase === 'completed') active.pendingBackgroundTasks.delete(toolUseId);
            else active.pendingBackgroundTasks.add(toolUseId);
          }
        }
      }
      this.emit({ type: 'stream', conversationId: convId, events: emitted });

      // AskUserQuestion in headless mode: Claude Code resolves the tool
      // with an empty result and lets the model keep talking ("I'll wait
      // for your pick"), which is noise since the real answer arrives as
      // the next user turn. End the turn now so the UI shows only the
      // question card. Claude resumes naturally via --resume sessionId
      // when the user submits.
      const asksQuestion = emitted.some(
        (e) =>
          e.kind.type === 'assistant' &&
          e.kind.info.toolUses.some(
            (t) => t.name === 'AskUserQuestion' && askUserQuestionHasData(t.inputJSON),
          ),
      );

      if (turnEnded && active.pendingBackgroundTasks.size > 0) {
        // The primary ended its turn but launched a background agent that's
        // still working (e.g. "I'll wait for the Explore agent to complete
        // and then produce the plan"). Firing the rebound now would review a
        // half-finished step. Hold it: when the agent completes, Claude
        // auto-continues into a follow-up turn whose `result` fires the
        // reviewer with the pending set drained.
        this.emit({
          type: 'running',
          conversationId: convId,
          isRunning: true,
          activityLabel: AGENT_WORKING_LABEL,
        });
      } else if (turnEnded) {
        if (active.reviewBackend) {
          this.emit({
            type: 'running',
            conversationId: convId,
            isRunning: true,
            activityLabel: 'Rebounding…',
          });
        } else {
          this.emit({ type: 'running', conversationId: convId, isRunning: false });
        }
        void this.maybeRunReviewer(convId, active);
      } else if (asksQuestion && active.backend === 'claude') {
        this.killProc(convId);
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      } else if (nextActivity) {
        this.emit({
          type: 'running',
          conversationId: convId,
          isRunning: true,
          activityLabel: nextActivity,
        });
      }
    }
    if (sessionConfigured) {
      active.sessionId = sessionConfigured.sessionId;
      this.emit({
        type: 'sessionConfigured',
        conversationId: convId,
        sessionId: sessionConfigured.sessionId,
        rolloutPath: sessionConfigured.rolloutPath,
      });
    }
  }

  private handleActiveClose(conversationId: UUID, active: ActiveProcess, code: number | null, signal: NodeJS.Signals | null = null): void {
    // A superseded proc (param change / quick resend spawned a replacement)
    // can fire its async 'close' AFTER the new proc registered a fresh broker
    // session + temp mcp-config for the same conversation. Only tear down
    // broker/mcp state when THIS close belongs to the current proc — otherwise
    // we'd unlink the live proc's --mcp-config file out from under it, and it
    // dies with "MCP config file not found".
    const isCurrent = this.procs.get(conversationId) === active;
    if (isCurrent) {
      this.procs.delete(conversationId);
    }
    if (active.backend === 'claude' && isCurrent) {
      this.claudeBroker.unregisterSession(conversationId);
      this.claudeMcpByConv.delete(conversationId);
      this.claudeBrokerEnvByConv.delete(conversationId);
      releaseRunTools(conversationId);
    }
    if (active.backend === 'codex' && isCurrent) this.releaseCodexGate(conversationId);
    const skipRunningFalse = shouldSkipIdleOnClose({
      isCurrent,
      backend: active.backend,
      claudeSendPending: this.claudeSendPending.has(conversationId),
    });
    log(
      code === 0 || code === 143 || signal === 'SIGTERM' ? 'info' : 'warn',
      'runner.close',
      `${active.backend} conv=${conversationId} pid=${active.proc?.pid ?? '-'} code=${code ?? '-'} signal=${signal ?? '-'} current=${isCurrent} idle=${skipRunningFalse ? 'skipped' : 'emitted'}` +
        (active.recentStderr.trim() ? ` stderr="${stderrTailForLog(active.recentStderr)}"` : ''),
    );
    // Codex exec close fires the reviewer right below for code===0 — keep
    // the running indicator on (as "Rebounding…") so the sidebar doesn't
    // flicker idle between primary close and reviewer launch.
    const codexExecHandsOffToReviewer =
      active.backend === 'codex' &&
      active.codexMode === 'exec' &&
      code === 0 &&
      !!active.reviewBackend;
    if (!skipRunningFalse) {
      if (codexExecHandsOffToReviewer) {
        this.emit({
          type: 'running',
          conversationId,
          isRunning: true,
          activityLabel: 'Rebounding…',
        });
      } else {
        this.emit({
          type: 'running',
          conversationId,
          isRunning: false,
        });
      }
    }
    if (active.backend === 'codex' && active.codexMode === 'exec') {
      this.emit({
        type: 'stream',
        conversationId,
        events: [
          {
            id: randomUUID(),
            timestamp: Date.now(),
            raw: '',
            kind: {
              type: 'result',
              info: {
                subtype: code === 0 ? 'success' : 'error',
                isError: code !== 0,
                durationMs: 0,
                totalCostUSD: 0,
                modelUsage: {},
              },
            },
            revision: 0,
          } as StreamEvent,
        ],
      });
      if (code === 0) {
        const userText = active.currentUserPrompt.trim();
        const assistantText = codexExecSnapshotText(active.parserState).trim();
        if (userText && assistantText) {
          const transcript = this.codexExecTranscriptByConversation.get(conversationId) ?? [];
          transcript.push({ user: userText, assistant: assistantText });
          this.codexExecTranscriptByConversation.set(conversationId, transcript);
        }
        void this.maybeRunReviewer(conversationId, active);
      } else {
        const tail = (active.stderrBuffer || active.stdoutBuffer || '').slice(-1200);
        if (this.maybeRetryCodexModelDowngrade(conversationId, active, active.launchModel, tail)) {
          return;
        }
      }
    }
    // A superseded process exits nonzero as a matter of course (it was
    // killed mid-launch). Its exit is not the conversation's failure: retrying
    // would tear down the live process's broker and relaunch over it, and
    // the error would land on a turn that is going fine.
    if (isCurrent && code != null && code !== 0 && code !== 143) {
      if (this.maybeRetryStaleSession(conversationId, active)) {
        return;
      }
      if (this.maybeRetryClaudeSdkFallback(conversationId, active)) {
        return;
      }
      // CLI errors lead with the cause and trail with noise (e.g. a dump
      // of every MCP tool name), so show the head — not just the tail —
      // keeping a slice of the end for context.
      const raw = (active.recentStderr || active.stderrBuffer || active.stdoutBuffer || '').trim();
      const tail = raw.length > 600 ? `${raw.slice(0, 400)} … ${raw.slice(-200)}` : raw;
      this.emit({
        type: 'error',
        conversationId,
        message:
          `${active.backend} exited with status ${code}. ` +
          (tail ? `Recent stderr: ${tail}` : 'Run the CLI manually for details.'),
      });
    }
  }

  private maybeRetryCodexModelDowngrade(
    conversationId: UUID,
    active: ActiveProcess,
    failedModel: string,
    errorText: string,
  ): boolean {
    if (active.backend !== 'codex') return false;
    const settings = this.settingsProvider();
    if (!settings.autoDowngrade) return false;
    if (!this.isCodexModelUnavailableError(errorText)) return false;
    const nextModel = this.nextCodexFallbackModel(failedModel);
    if (!nextModel) return false;
    const stashed = active.lastSendArgs;
    if (!stashed) return false;

    this.emit({
      type: 'stream',
      conversationId,
      events: [
        {
          id: randomUUID(),
          timestamp: Date.now(),
          raw: '',
          kind: {
            type: 'systemNotice',
            text: `Model ${failedModel} unavailable. Retrying with ${nextModel}...`,
          },
          revision: 0,
        },
      ],
    });

    const retryArgs: SendArgs = {
      ...stashed,
      model: nextModel,
      localUserId: undefined,
    };
    this.send(retryArgs, { suppressLocalUser: true });
    return true;
  }

  /// When the underlying CLI bails because the cached --resume id no
  /// longer exists (history wiped, project moved, etc.), re-send the
  /// turn without the session id so the user gets a working response
  /// instead of "Run the CLI manually for details." Matches the
  /// messages emitted by claude/codex/gemini for this case.
  private maybeRetryStaleSession(conversationId: UUID, active: ActiveProcess): boolean {
    const stashed = active.lastSendArgs;
    if (!stashed?.sessionId) return false;
    if (!isStaleSessionError(active.recentStderr)) return false;

    this.emit({
      type: 'stream',
      conversationId,
      events: [
        {
          id: randomUUID(),
          timestamp: Date.now(),
          raw: '',
          kind: {
            type: 'systemNotice',
            text: 'Previous session no longer exists in CLI history. Starting a fresh one…',
          },
          revision: 0,
        },
      ],
    });

    const retryArgs: SendArgs = { ...stashed, sessionId: undefined, localUserId: undefined };
    this.send(retryArgs, { suppressLocalUser: true });
    return true;
  }

  /// When `claude -p` bails because our `mcp__overcli__approve`
  /// permission-prompt-tool never loaded, re-run the turn on the in-process
  /// SDK transport, which approves tools via a direct canUseTool callback
  /// and needs no broker — so it's immune to whatever kept the broker from
  /// registering. The conversation is pinned to SDK from here on (so
  /// follow-ups don't re-fail the broker path); CLI stays the default for
  /// every other conversation. Only fires from the CLI transport, so it
  /// can't loop.
  private maybeRetryClaudeSdkFallback(conversationId: UUID, active: ActiveProcess): boolean {
    if (active.backend !== 'claude') return false;
    if (active.claudeTransport === 'sdk') return false;
    if (!isBrokerPromptToolMissingError(active.recentStderr)) return false;
    const stashed = active.lastSendArgs;
    if (!stashed) return false;

    // The broker session is useless to the SDK path and its temp config
    // would otherwise linger; drop it before re-sending.
    this.claudeBroker.unregisterSession(conversationId);
    this.claudeMcpByConv.delete(conversationId);
    this.claudeBrokerEnvByConv.delete(conversationId);
    releaseRunTools(conversationId);
    this.claudeSdkFallbackConvs.add(conversationId);

    this.emit({
      type: 'stream',
      conversationId,
      events: [
        {
          id: randomUUID(),
          timestamp: Date.now(),
          raw: '',
          kind: {
            type: 'systemNotice',
            text: 'Claude’s permission broker did not load (often a crowded MCP-server config); continuing this conversation on the in-process SDK transport.',
          },
          revision: 0,
        },
      ],
    });

    const retryArgs: SendArgs = {
      ...stashed,
      claudeTransport: 'sdk',
      localUserId: undefined,
    };
    this.send(retryArgs, { suppressLocalUser: true });
    return true;
  }

  private isCodexModelUnavailableError(text: string): boolean {
    const t = text.toLowerCase();
    return (
      (t.includes('model') && t.includes('not found')) ||
      (t.includes('model') && t.includes('not available')) ||
      (t.includes('unknown model')) ||
      (t.includes('invalid model')) ||
      (t.includes('unsupported model'))
    );
  }

  private nextCodexFallbackModel(model: string): string | null {
    const m = (model || '').trim().toLowerCase();
    // GPT-6.3 Astra (Dec 2026), GPT-6.2 Sol/Astra (Nov 2026), 6.1 Sol (Sept 2026), Terra (Oct 2026) and 6 Luna
    // may not be rolled out everywhere yet; step back to the previous
    // release of the same line before leaving it.
    if (m === 'gpt-6.2-sol') return 'gpt-6.1-sol';
    if (m === 'gpt-6.3-astra') return 'gpt-6.2-astra';
    if (m === 'gpt-6.2-astra') return 'gpt-6-astra';
    if (m === 'gpt-6.1-sol') return 'gpt-5.6-sol';
    if (m === 'gpt-6.1-terra') return 'gpt-5.6-terra';
    if (m === 'gpt-6-luna') return 'gpt-5.6-luna';
    // GPT-5.6 (sol/terra/luna) may not be enabled on every account yet;
    // fall back to the equivalent-tier 5.5/5.4 model when it's rejected.
    if (m === 'gpt-5.6-sol') return 'gpt-5.5';
    if (m === 'gpt-5.6-terra') return 'gpt-5.5';
    if (m === 'gpt-5.6-luna') return 'gpt-5.4-mini';
    if (m === 'gpt-5.5-mini') return 'gpt-5.4-mini';
    if (m === 'gpt-5.4-mini') return 'gpt-5.4';
    return null;
  }

  private handleStderr(convId: UUID, active: ActiveProcess, chunk: string): void {
    active.stderrBuffer += chunk;
    // Keep only the last ~5KB so a chatty CLI doesn't bloat memory.
    if (active.stderrBuffer.length > 5000) {
      active.stderrBuffer = active.stderrBuffer.slice(-5000);
    }
    // Mirror to recentStderr so the exit handler has something to show
    // after the consume-and-clear flow below empties stderrBuffer. Same
    // 5KB cap.
    active.recentStderr += chunk;
    if (active.recentStderr.length > 5000) {
      active.recentStderr = active.recentStderr.slice(-5000);
    }
    // Forward each complete line as a stderr stream event so the debug
    // viewer can show the raw output.
    const lines = active.stderrBuffer.split('\n');
    if (lines.length > 1) {
      const events: StreamEvent[] = lines.slice(0, -1).map((line) => ({
        id: randomUUID(),
        timestamp: Date.now(),
        raw: line,
        kind: { type: 'stderr', line } as StreamEventKind,
        revision: 0,
      }));
      this.emit({ type: 'stream', conversationId: convId, events });
      active.stderrBuffer = lines[lines.length - 1];
    }
  }

  private resolveBinary(backend: Backend): string {
    const settings = this.settingsProvider();
    const override = settings.backendPaths[backend];
    if (backend === 'codex' && !override) {
      const picked = this.pickCodexBinary();
      if (picked) return picked;
    }
    const resolved = resolveBackendPath(backend, override);
    if (resolved) return resolved;
    // Last resort: hope it's on PATH (which we extend via buildEnv).
    return backend;
  }

  /// codex 0.30+ ships an `app-server` transport that overcli prefers; older
  /// builds (e.g. homebrew 0.29) only have `exec`, which fails outside a
  /// trusted git repo. When multiple codex binaries are installed (common
  /// when `npm i -g @openai/codex` lands a fresh one alongside a stale
  /// homebrew install), PATH order alone can pick the older one. Probe
  /// every visible candidate and return the *newest* app-server-capable
  /// one — first-match would let a stale-but-app-server binary earlier on
  /// PATH win over a newer install. On a version tie, prefer a native
  /// binary over a `#!/usr/bin/env node` script: the script only runs when
  /// `node` is itself resolvable, so it fails (exit 127) under a bare
  /// launchd PATH. null falls back to the default first-match resolver.
  private pickCodexBinary(): string | null {
    const env = buildBackendEnv(process.env);
    return pickBestCodexCandidate(
      listBackendPathCandidates('codex', env).map((binary) => ({
        binary,
        caps: this.detectCodexCapabilities(binary, env),
      })),
    );
  }

  private detectCodexCapabilities(binary: string, env: NodeJS.ProcessEnv): CodexBinaryCaps {
    const cached = this.codexCapabilities.get(binary);
    if (cached) return cached;
    const shell = backendNeedsShell(binary);
    // Cold node-shebang scripts spawn a child interpreter; give the probe
    // headroom over a warm run (~0.1s) so a slow disk doesn't misreport a
    // capable binary as exec-only.
    const help = spawnSync(binary, ['--help'], {
      encoding: 'utf-8',
      timeout: 5000,
      env,
      shell,
    });
    const helpText = `${help.stdout ?? ''}\n${help.stderr ?? ''}`;
    // app-server arrived in codex 0.30+ (still marked experimental). Older
    // binaries fall back to the `exec --json` one-shot path.
    const hasAppServer = /^\s*app-server\s+/m.test(helpText);
    // Only app-server-capable candidates compete on version, so skip the
    // extra `--version` spawn for the rest.
    const version = hasAppServer
      ? this.probeCodexVersion(binary, env, shell)
      : ([-1, -1, -1] as [number, number, number]);
    const caps = { hasAppServer, version, isScript: isShebangScript(binary) };
    this.codexCapabilities.set(binary, caps);
    return caps;
  }

  private probeCodexVersion(
    binary: string,
    env: NodeJS.ProcessEnv,
    shell: boolean,
  ): [number, number, number] {
    const res = spawnSync(binary, ['--version'], {
      encoding: 'utf-8',
      timeout: 5000,
      env,
      shell,
    });
    const text = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const m = text.match(/(\d+)\.(\d+)\.(\d+)/);
    if (!m) return [-1, -1, -1];
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }

  private pickCodexMode(
    binary: string,
    env: NodeJS.ProcessEnv,
  ): 'exec' | 'app-server' {
    return this.detectCodexCapabilities(binary, env).hasAppServer
      ? 'app-server'
      : 'exec';
  }

  private spawnCodexAppServer(
    args: SendArgs,
    binary: string,
    env: NodeJS.ProcessEnv,
    codexPerms: { sandbox: string; approval: string },
    codexRoute?: ErgoCodexRoute,
    codexConfig?: Record<string, unknown>,
    codexGated = false,
  ): ActiveProcess {
    const client = new CodexAppServerClient({
      binary,
      cwd: args.cwd,
      env,
      launch: (command, argv) => this.launchCommand(args, command, argv),
      // Re-attach to the persisted codex thread if we have one. The
      // client tries thread/resume first and falls back to thread/start
      // on any failure (deleted thread, older codex, sandbox change).
      resumeId: args.sessionId,
    });
    const active: ActiveProcess = {
      proc: undefined,
      backend: args.backend,
      lastActivityAt: Date.now(),
      sessionId: args.sessionId,
      ...this.launchParamsFor(args, args.effortLevel),
      stdoutBuffer: '',
      stderrBuffer: '',
      recentStderr: '',
      // Priced by the model codex actually calls (Ergo's Bedrock id).
      codexAppServerState: makeCodexAppServerParserState(codexRoute?.model ?? args.model),
      codexAppServer: client,
      codexMode: 'app-server',
      codexRoute,
      codexConfig,
      codexGated,
      pendingPermissions: new Map(),
      pendingCodexApprovals: new Map(),
      pendingUserInputs: new Map(),
      currentUserPrompt: args.prompt,
      currentAssistantText: '',
      currentToolActivity: [],
      pendingBackgroundTasks: new Set(),
      priorTurns: [],
      reviewBackend: (args.reviewBackend as Backend | null) ?? null,
      reviewMode: args.reviewMode ?? null,
      reviewModel: args.reviewModel ?? null,
      reviewPersona: args.reviewPersona ?? null,
      reviewerSessionIds: { ...(args.reviewerSessionIds ?? {}) },
      collabMaxTurns: args.collabMaxTurns ?? 3,
      reviewOllamaModel: args.reviewOllamaModel ?? null,
      reviewYolo: !!args.reviewYolo,
      collabBurst: 0,
      collabRoundsInBurst: 0,
      allowedDirs: normalizeAllowedDirs(args.cwd, args.allowedDirs),
      sessionAllowedTools: new Set(),
      guarded: !!args.interactive,
      // app-server takes its own transport; parserState exists only for
      // the inline handleStdout path (which app-server never reaches).
      parserState: undefined,
    };
    this.procs.set(args.conversationId, active);
    this.emit({
      type: 'codexRuntimeMode',
      conversationId: args.conversationId,
      mode: 'app-server',
      sandbox: codexPerms.sandbox,
      approval: codexPerms.approval,
    });

    client.on('notification', ({ method, params, raw }) => {
      const result = parseCodexAppServerNotification(method, params, active.codexAppServerState!, raw);
      this.handleParsedEvents(args.conversationId, active, result.events, result.sessionConfigured);
    });
    client.on('request', ({ id, method }) => {
      void this.handleCodexAppServerRequest(args.conversationId, active, id, method);
    });
    client.on('stderr', (chunk) => this.handleStderr(args.conversationId, active, chunk));
    client.on('close', (code) => this.handleActiveClose(args.conversationId, active, code));
    return active;
  }

  private async sendCodexAppServerTurn(
    convId: UUID,
    active: ActiveProcess,
    args: SendArgs,
  ): Promise<void> {
    try {
      // Held by overcli's gate hook: no sandbox of Codex's own (codexGate.ts).
      const transport = active.codexGated ? { sandbox: 'danger-full-access', approval: 'never' } : codexTransportPermissions(args.permissionMode);
      // The app-server transport bypasses `buildEnvelope`, so the batching
      // directive has to be prepended here too or it would apply on the
      // exec transport only.
      const result = await active.codexAppServer!.sendUserInput(withBatchingDirective(args.prompt), {
        cwd: args.cwd,
        model: active.codexRoute?.model ?? args.model,
        configOverrides: active.codexConfig,
        sandbox: transport.sandbox as CodexAppServerSandboxMode,
        approval: transport.approval as CodexAppServerApprovalPolicy,
        effortLevel: resolveTurboEffort(args.turbo, args.effortLevel),
        attachments: args.attachments,
        // For coordinator-style cwds (a folder of symlinks into each
        // member worktree) workspace-write would otherwise sandbox out
        // edits whose path resolved through a symlink.
        writableRoots: resolveSymlinkWritableRoots(args.cwd),
        networkAccess: this.networkFor(args),
        // overgo, for a chat with "Let my chats reach overgo" on: the relay
        // helper only; the org token stays in this process (orgChatTools.ts).
        mcpServers: orgChatRelayServers(args),
      });
      // Update on any threadId we don't already have. The fresh-conv
      // case (no prior sessionId) is the original trigger; the
      // resume-failed-fallback case (had a sessionId, but resume
      // failed and the client started a fresh thread with a NEW id)
      // also matches and overwrites the now-orphaned id so the
      // conversation re-pins to the live thread.
      if (result.threadId && result.threadId !== active.sessionId) {
        active.sessionId = result.threadId;
        this.emit({
          type: 'sessionConfigured',
          conversationId: convId,
          sessionId: result.threadId,
        });
      }
    } catch (err: any) {
      const message = err?.message ?? String(err);
      if (this.maybeRetryCodexModelDowngrade(convId, active, args.model, message)) {
        return;
      }
      // The turn failed and is over (see isTurnPending).
      active.turnInFlight = false;
      this.emit({ type: 'error', conversationId: convId, message });
      this.emit({ type: 'running', conversationId: convId, isRunning: false });
    }
  }

  private async handleCodexAppServerRequest(
    conversationId: UUID,
    active: ActiveProcess,
    id: string | number | null,
    method: string,
    params?: any,
  ): Promise<void> {
    const client = active.codexAppServer;
    if (!client) return;
    const translated = translateApprovalRequest(method, params);
    if (translated) {
      // Route the user's eventual decision through the JSON-RPC channel
      // with the right method-specific decision shape. The existing
      // pendingCodexApprovals/respondCodexApproval pipeline (used by proto)
      // is reused so the renderer surface is unchanged.
      active.pendingCodexApprovals.set(translated.callId, (approved: boolean) => {
        void client.respondToServerRequest(id, translated.buildResult(approved));
      });
      this.emit({ type: 'stream', conversationId, events: [translated.event] });
      return;
    }
    const userInput = translateUserInputRequest(method, params, id);
    if (userInput) {
      active.pendingUserInputs.set(userInput.requestId, (answers: Record<string, UserInputAnswer>) => {
        void client.respondToServerRequest(id, userInput.buildResult(answers));
      });
      this.emit({ type: 'stream', conversationId, events: [userInput.event] });
      this.emit({
        type: 'running',
        conversationId,
        isRunning: true,
        activityLabel: 'Waiting for your answer…',
      });
      return;
    }
    // Unknown request type — surface a notice and respond with a benign
    // default so the agent doesn't hang.
    this.emit({
      type: 'stream',
      conversationId,
      events: [
        {
          id: randomUUID(),
          timestamp: Date.now(),
          raw: method,
          kind: {
            type: 'systemNotice',
            text: `codex requested ${method} (auto-handled; not yet wired to UI)`,
          },
          revision: 0,
        },
      ],
    });
    switch (method) {
      case 'item/permissions/requestApproval':
        await client.respondToServerRequest(id, { permissions: {}, scope: 'turn' });
        return;
      default:
        await client.rejectServerRequest(id, `Unhandled server request: ${method}`);
    }
  }

  /// Pick a model tag for the Ollama reviewer. Priority: per-conversation
  /// override (set in the rebound picker) → app-wide Ollama default →
  /// first pulled model. The last fallback means the review doesn't fail
  /// just because the user never set a default and only has one model.
  private async resolveOllamaReviewerModel(
    override?: string | null,
  ): Promise<string | undefined> {
    const picked = override?.trim();
    if (picked) return picked;
    const configured = this.settingsProvider().backendDefaultModels.ollama?.trim();
    if (configured) return configured;
    try {
      const det = await detectOllama();
      return det.models[0]?.name;
    } catch {
      return undefined;
    }
  }

  /// Fires the reviewer ("rebound") for the just-completed turn if the
  /// conversation has one configured. One-shot per turn — we don't hold
  /// a persistent reviewer subprocess. In collab mode, the reviewer's
  /// response is then fed back to the primary as a synthetic user turn,
  /// and the cycle repeats up to `collabMaxTurns` rounds per burst.
  private async maybeRunReviewer(convId: UUID, active: ActiveProcess): Promise<void> {
    if (!active.reviewBackend) return;
    const settings = this.settingsProvider();
    const capturedBurst = active.collabBurst;
    const capturedRound = active.collabRoundsInBurst + 1;
    active.collabRoundsInBurst = capturedRound;
    // Track whether we kicked off another collab round. If we don't,
    // the conversation has truly settled and the running indicator
    // (which we left on as "Rebounding…" at turn end) needs to flip
    // back to false so the sidebar doesn't read as perpetually busy.
    let nextRoundQueued = false;
    try {

    // Review mode: reviewer fires up to 2x — round 1 always, round 2
    // only when the primary made code changes in response to feedback
    // (so the fix gets verified). Round 3+ never. See ollama hook for
    // full rationale.
    if (active.reviewMode !== 'collab') {
      if (capturedRound > 2) return;
      if (capturedRound === 2 && !didMutateCode(active.currentToolActivity)) return;
    }
    // Skip the review entirely when the persona only makes sense on
    // code-changing turns and this turn was text-only — saves real
    // tokens on conversational/Q&A turns where half-finished/security
    // would just rubber-stamp.
    if (
      active.reviewPersona &&
      PERSONA_REQUIRES_CODE_CHANGES[active.reviewPersona] &&
      !didMutateCode(active.currentToolActivity)
    ) {
      return;
    }

    const result = await this.runReviewer({
      conversationId: convId,
      reviewBackend: active.reviewBackend,
      reviewMode: active.reviewMode,
      reviewModel: active.reviewModel,
      reviewPersona: active.reviewPersona,
      reviewerSessionIds: active.reviewerSessionIds,
      cwd: active.cwd,
      summary: {
        primaryBackend: active.backend,
        userPrompt: active.currentUserPrompt,
        assistantText: active.currentAssistantText,
        toolActivity: active.currentToolActivity.join('\n'),
        priorTurns: active.priorTurns,
      },
      backendPathOverride: settings.backendPaths[active.reviewBackend],
      // Ollama reviewer needs a model tag — it doesn't infer one from
      // auth like Claude/Codex do. Prefer the configured default; fall
      // back to the first pulled model so an unset default doesn't hard-
      // fail the review.
      ollamaModel:
        active.reviewBackend === 'ollama'
          ? await this.resolveOllamaReviewerModel(active.reviewOllamaModel)
          : undefined,
      yolo: active.reviewYolo,
    });

    // Collab mode: feed the reviewer's text back to the primary as a
    // synthetic user turn, which starts another primary→reviewer cycle.
    // We stop if:
    //   - mode is plain review (not collab)
    //   - the user sent a new message during the review (burst changed)
    //   - the reviewer errored or produced no usable text
    //   - we've hit the per-burst rounds cap
    //   - the primary subprocess has died
    if (active.collabBurst !== capturedBurst) return;
    if (result.error || !result.text.trim()) return;
    // Reviewer signaled "all good" → skip the synthetic feed-back round.
    if (isAllGoodReviewerResponse(result.text, active.reviewPersona)) return;
    // Round-cap: collab uses configured budget; review uses 2 so the
    // single round-1 feedback passes (round 2+ is short-circuited at
    // the top of this method).
    const cap = active.reviewMode === 'collab' ? active.collabMaxTurns || 3 : 2;
    if (capturedRound >= cap) return;
    if (!this.procs.get(convId) || this.procs.get(convId) !== active) return;

    nextRoundQueued = true;

    // Build a ping-pong prompt. Make it clear to the primary who is
    // speaking so the loop reads coherently in the chat.
    const pingPrompt = [
      `The secondary reviewer (${active.reviewBackend}) had this take on your last turn:`,
      '',
      result.text,
      '',
      `Please respond — either incorporate their feedback or push back with reasoning.`,
    ].join('\n');

    this.emit({
      type: 'syntheticPrompt',
      conversationId: convId,
      hash: hashSyntheticPrompt(pingPrompt),
    });

    try {
      if (active.backend === 'gemini') {
        this.killProc(convId);
        this.sendSubprocess(
          {
            conversationId: convId,
            prompt: pingPrompt,
            backend: 'gemini',
            cwd: active.cwd,
            model: '',
            permissionMode: 'default',
            sessionId: active.sessionId,
            reviewBackend: active.reviewBackend,
            reviewMode: active.reviewMode,
            reviewModel: active.reviewModel,
            reviewPersona: active.reviewPersona,
            reviewerSessionIds: active.reviewerSessionIds,
            collabMaxTurns: active.collabMaxTurns,
            reviewOllamaModel: active.reviewOllamaModel,
            reviewYolo: active.reviewYolo,
          },
          { syntheticFromCollab: true, userEventAlreadyEmitted: true },
        );
        return;
      }
      // Reuse the existing primary subprocess via the envelope path —
      // same format user sends take, just without emitting a
      // localUser event to the chat (collab synthetic prompts
      // shouldn't appear as user bubbles).
      if (active.currentUserPrompt || active.currentAssistantText) {
        active.priorTurns.push({
          userPrompt: active.currentUserPrompt,
          assistantText: active.currentAssistantText,
        });
      }
      active.currentUserPrompt = pingPrompt;
      active.currentAssistantText = '';
      active.currentToolActivity = [];
      active.pendingBackgroundTasks.clear();
      active.turnInFlight = true;
      this.emit({
        type: 'running',
        conversationId: convId,
        isRunning: true,
        activityLabel: `Collab round ${capturedRound + 1}…`,
      });
      if (active.codexMode === 'app-server' && active.codexAppServer) {
        void this.sendCodexAppServerTurn(
          convId,
          active,
          {
            conversationId: convId,
            prompt: pingPrompt,
            backend: active.backend,
            cwd: active.cwd,
            model: active.launchModel,
            permissionMode: active.launchPermissionMode,
          },
        );
        return;
      }
      const envelope = this.buildEnvelope(
        {
          conversationId: convId,
          prompt: pingPrompt,
          backend: active.backend,
          cwd: active.cwd,
          model: '',
          permissionMode: 'default',
        },
        active,
      );
      if (!active.proc) return;
      active.proc.stdin.write(envelope + '\n');
    } catch {
      // If stdin died, skip silently; the session already reported the
      // failure via the process close handler.
    }
    } finally {
      if (!nextRoundQueued) {
        this.emit({ type: 'running', conversationId: convId, isRunning: false });
      }
    }
  }

  private mcpRevision = 0;

  /// What the CLIs' own MCP servers can reach has changed. Each open chat
  /// restarts its CLI on its next send, resuming the conversation.
  mcpAccessChanged(): void {
    this.mcpRevision += 1;
  }

  /// The launch identity this send would spawn with. One builder feeds both
  /// the stamp on a new active record and the reuse check in
  /// `launchParamsChanged`, so a field can no longer be compared but never
  /// stamped (which read as "changed" forever) or stamped but never compared
  /// (which changed the UI and nothing else — #265's `launchChrome`).
  ///
  /// `effortLevel` is passed in rather than read off `args` because the two
  /// send paths normalize it differently: the cli path compares the user's
  /// configured tier, not the tier auto-effort picked for this turn.
  ///
  /// `selectedMcpConfig` is a parameter only so callers that already built it
  /// (the broker prep) don't pay for a second read of the user's mcp files.
  private launchParamsFor(
    args: SendArgs,
    effortLevel: EffortLevel | undefined,
    selectedMcpConfig: string = selectedClaudeMcpConfig(args),
  ): LaunchParams {
    const live = this.procs.get(args.conversationId);
    return {
      launchPermissionMode: args.permissionMode,
      launchAllowedTools: (args.enabledTools ?? []).join(' '),
      launchMcpFingerprint: claudeMcpLaunchFingerprint(args, selectedMcpConfig),
      launchModel: args.model,
      launchProvider: args.backend === 'codex' && isErgoModel(args.model) ? 'bedrock' : '',
      launchTurbo: args.turbo ?? false,
      launchArtifacts: this.artifactsFor(args.backend),
      launchChrome: this.chromeFor(args),
      launchNarrate: narrateFor(args),
      launchNetwork: this.networkFor(args),
      launchEffort: effortLevel,
      launchSandbox: shouldSandboxSpawn(args),
      // Read after `selectedMcpConfig` has (re)bound the run's tools.
      launchRelayKey: relayKeyOf(args.conversationId),
      // A follow-up sent mid-turn must not kill the turn for this; the first
      // send after it does the restart.
      launchMcpRevision: live?.turnInFlight ? live.launchMcpRevision : this.mcpRevision,
      cwd: args.cwd,
    };
  }

  /// Whether this spawn opens the artifact gate. Backend-scoped so toggling
  /// the setting doesn't respawn codex/gemini processes that never read it.
  private artifactsFor(backend: Backend): boolean {
    return backend === 'claude' && (this.settingsProvider().claudeArtifacts ?? false);
  }

  /// Whether this spawn attaches Claude in Chrome. The per-conversation
  /// override wins over the global setting; backend-scoped for the same
  /// reason as `artifactsFor`, since only claude takes `--chrome`.
  private chromeFor(args: { backend: Backend; chrome?: boolean }): boolean {
    return (
      args.backend === 'claude' && (args.chrome ?? this.settingsProvider().claudeChrome ?? false)
    );
  }

  /// Codex's side of the same switch, set by a browsing worker's runs and
  /// planning turns. Codex cannot attach Claude in Chrome; this asks its
  /// workspace-write sandbox for network access instead. Codex 0.158 already
  /// reaches the network there, so this is belt-and-braces for builds that
  /// don't — which is also why there is no chat-header switch for it: on a
  /// current build it would change nothing. Explicit only: the global
  /// default is named for Claude in Chrome.
  private networkFor(args: { backend: Backend; chrome?: boolean }): boolean {
    return args.backend === 'codex' && args.chrome === true;
  }

  /// Ergo runs on Bedrock. When nothing in the run's environment can carry
  /// the call (no overgo gateway, no Bedrock API key), start a local signing
  /// gateway with the user's own credentials and send again once it's up.
  /// Null when the send can go ahead now.
  private awaitBedrockGateway(
    args: SendArgs,
    options: { suppressLocalUser?: boolean },
  ): { ok: true } | null {
    if (localGatewayRunning()) return null;
    const env = this.buildEnv(this.resolveBinary('codex'), 'codex', args.cwd);
    if (!needsLocalGateway(env)) return null;
    this.emit({ type: 'running', conversationId: args.conversationId, isRunning: true, activityLabel: 'Connecting to Bedrock…' });
    startLocalGateway(bedrockRegion(env)).then(
      () => {
        const result = this.send(args, options);
        if (!result.ok) {
          this.emit({ type: 'error', conversationId: args.conversationId, message: result.error });
          this.emit({ type: 'running', conversationId: args.conversationId, isRunning: false });
        }
      },
      (err) => {
        this.emit({
          type: 'error',
          conversationId: args.conversationId,
          message: `Could not start the Bedrock gateway Ergo needs: ${err instanceof Error ? err.message : String(err)}`,
        });
        this.emit({ type: 'running', conversationId: args.conversationId, isRunning: false });
      },
    );
    return { ok: true };
  }

  /// The provider codex reaches `model` through, when it isn't OpenAI's, or
  /// why it can't be reached: Ergo is never sent to OpenAI's provider, which
  /// would refuse it or, worse, take it for another model.
  private codexRouteFor(model: string, env: NodeJS.ProcessEnv): ErgoCodexRoute | { error: string } | undefined {
    if (!isErgoModel(model)) return undefined;
    const route = ergoCodexRoute(model, env, providerModelOverride(ERGO_MODEL));
    if ('error' in route) log('warn', 'runner.ergo', route.error);
    return route;
  }

  /// Environment for a spawned backend. `backend` is optional because the
  /// codex/gemini call sites only want PATH resolution; naming it opts the
  /// spawn into Claude-specific env (today: the artifact gate).
  private buildEnv(binary: string, backend?: Backend, cwd?: string): NodeJS.ProcessEnv {
    const base = buildBackendEnv(stripSecrets(runEnv(withShellToolchain(process.env), cwd)), binary);
    if (backend !== 'claude') return base;
    return { ...base, ...claudeArtifactEnv(this.artifactsFor(backend)) };
  }

  private emitLocalUser(
    conversationId: UUID,
    prompt: string,
    attachments?: Attachment[],
    id?: string,
    displayText?: string,
  ): void {
    // When the renderer assigned an id up front, it already pushed the
    // user bubble into the UI optimistically with the *display* prompt —
    // no need to re-emit. This avoids a race where main's emission carries
    // a different payload (e.g. a fork preamble the renderer intentionally
    // excluded from the on-screen bubble) and clobbers the local version.
    if (id) return;
    // Visible text in the bubble. Flow turns pass a cleaned-up version
    // so the user doesn't see the role+contract scaffolding the model
    // needs internally.
    const visible = displayText ?? prompt;
    this.emit({
      type: 'stream',
      conversationId,
      events: [
        {
          id: randomUUID(),
          timestamp: Date.now(),
          raw: prompt,
          kind: { type: 'localUser', text: visible, attachments },
          revision: 0,
        },
      ],
    });
  }

  killAllReviewers(): void {
    this.reviewer.stopAll();
  }

}

/// Non-image attachments (CSV / text / JSON / logs / …) can't ride the
/// per-backend image content blocks, so we land them on disk in the same
/// `~/.overcli/attachments` dir the codex app-server already uses for
/// images and inline a `[Attached file: <path>]` line at the head of the
/// prompt. The agent then reads the file with whichever native filesystem
/// tool its CLI exposes — uniform across Claude / Codex / Gemini / Ollama.
/// Image attachments pass through unchanged so the existing typed-block
/// envelopes keep working.
export function materializeNonImageAttachments(args: SendArgs): SendArgs {
  const attachments = args.attachments ?? [];
  if (attachments.length === 0) return args;
  const imageOnly: Attachment[] = [];
  const refs: string[] = [];
  for (const a of attachments) {
    if (a.mimeType.startsWith('image/')) {
      imageOnly.push(a);
      continue;
    }
    try {
      const filePath = writeAttachmentFile(a);
      const label = a.label ? ` (${a.label})` : '';
      refs.push(`[Attached file: ${filePath}${label}]`);
    } catch (err) {
      refs.push(
        `[Attachment ${a.label ?? a.id} couldn't be saved: ${(err as Error).message}]`,
      );
    }
  }
  if (refs.length === 0) return args;
  const header = refs.join('\n');
  const prompt = args.prompt ? `${header}\n\n${args.prompt}` : header;
  return { ...args, prompt, attachments: imageOnly.length > 0 ? imageOnly : undefined };
}

const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let lastSweepAt = 0;
function sweepOldAttachments(dir: string): void {
  const now = Date.now();
  if (now - lastSweepAt < 60 * 60 * 1000) return;
  lastSweepAt = now;
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (now - fs.statSync(p).mtimeMs > ATTACHMENT_MAX_AGE_MS) fs.rmSync(p, { force: true });
    }
  } catch { /* best effort */ }
}

export function safeAttachmentBase(id: string | undefined, dir: string, ext: string): string {
  const base = id && isSafeIdSegment(id) ? id : randomUUID();
  const file = path.join(dir, `${base}${ext}`);
  if (!path.resolve(file).startsWith(path.resolve(dir) + path.sep)) {
    throw new Error('Unsafe attachment path');
  }
  return file;
}

/// The Claude Agent SDK's spawn hook, for runs as the worker user.
function spawnAsWorker(o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) {
  const launch = workerLaunch(o.command, o.args);
  return spawn(launch.command, launch.args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ['pipe', 'pipe', 'pipe'] });
}

export function writeAttachmentFile(a: Attachment): string {
  const dir = path.join(os.homedir(), '.overcli', 'attachments');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  shareWithWorkers(dir);
  sweepOldAttachments(dir);
  const ext = attachmentExtension(a);
  const file = safeAttachmentBase(a.id, dir, ext);
  fs.writeFileSync(file, Buffer.from(a.dataBase64, 'base64'), { mode: 0o600 });
  shareWithWorkers(file);
  return file;
}

function attachmentExtension(a: Attachment): string {
  if (a.label) {
    const dot = a.label.lastIndexOf('.');
    if (dot > 0 && dot < a.label.length - 1) {
      const ext = a.label.slice(dot).toLowerCase();
      if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
    }
  }
  switch (a.mimeType) {
    case 'text/plain':
      return '.txt';
    case 'text/csv':
      return '.csv';
    case 'text/markdown':
      return '.md';
    case 'application/json':
      return '.json';
    case 'text/yaml':
    case 'application/x-yaml':
      return '.yaml';
    case 'application/xml':
    case 'text/xml':
      return '.xml';
    case 'application/pdf':
      return '.pdf';
    case 'application/msword':
      return '.doc';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return '.docx';
    case 'application/vnd.ms-excel':
      return '.xls';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return '.xlsx';
    case 'application/vnd.ms-powerpoint':
      return '.ppt';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return '.pptx';
    case 'application/vnd.oasis.opendocument.text':
      return '.odt';
    case 'application/vnd.oasis.opendocument.spreadsheet':
      return '.ods';
    case 'application/vnd.oasis.opendocument.presentation':
      return '.odp';
    case 'application/rtf':
      return '.rtf';
    default:
      return '.bin';
  }
}

function buildGeminiAcpPromptBlocks(prompt: string, attachments: Attachment[]): any[] {
  const blocks: any[] = attachments
    .filter((a) => a.mimeType.startsWith('image/'))
    .map((a) => ({
      type: 'image',
      data: a.dataBase64,
      mimeType: a.mimeType,
    }));
  if (prompt) blocks.push({ type: 'text', text: prompt });
  if (blocks.length === 0) blocks.push({ type: 'text', text: '(no text)' });
  return blocks;
}

function geminiAcpPermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'acceptEdits':
      return 'autoEdit';
    case 'bypassPermissions':
      return 'yolo';
    // `auto` is Claude-only; gemini ACP has no equivalent classifier mode.
    case 'auto':
    case 'default':
    default:
      return 'default';
  }
}

function geminiAcpTextContent(content: any): string {
  if (!content) return '';
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (content.type === 'content') return geminiAcpTextContent(content.content);
  return '';
}

function geminiAcpToolUse(update: any): ToolUseBlock | null {
  if (!update?.toolCallId) return null;
  const diff = Array.isArray(update.content) ? update.content.find((c: any) => c?.type === 'diff') : null;
  const content = Array.isArray(update.content) ? update.content.find((c: any) => c?.type === 'content') : null;
  const locationPath = Array.isArray(update.locations) ? update.locations[0]?.path : undefined;
  const filePath = diff?.path ?? locationPath;
  const name = geminiAcpToolName(update, diff, content);
  const input = geminiAcpToolInput(name, update, diff, content, filePath);
  return {
    id: update.toolCallId,
    name,
    inputJSON: JSON.stringify(input),
    filePath,
    oldString: typeof diff?.oldText === 'string' ? diff.oldText : undefined,
    newString: typeof diff?.newText === 'string' ? diff.newText : undefined,
  };
}

function geminiAcpToolName(update: any, diff: any, content: any): string {
  if (update?.kind === 'read') return 'Read';
  if (update?.kind === 'execute') return 'Bash';
  if (update?.kind === 'edit') {
    if (diff && typeof diff.oldText === 'string' && diff.oldText.length === 0) return 'Write';
    return 'Edit';
  }
  if (update?.kind === 'search') return 'Read';
  if (content && geminiAcpTextContent(content)) return update?.title ?? 'tool';
  return update?.title ?? 'tool';
}

function geminiAcpToolInput(
  name: string,
  update: any,
  diff: any,
  content: any,
  filePath?: string,
): Record<string, any> {
  if (name === 'Read') return { file_path: filePath ?? update?.title ?? '' };
  if (name === 'Bash') return { command: update?.title ?? '' };
  if (name === 'Write') return { file_path: filePath ?? '', content: diff?.newText ?? '' };
  if (name === 'Edit') {
    return {
      file_path: filePath ?? '',
      old_string: diff?.oldText ?? '',
      new_string: diff?.newText ?? '',
    };
  }
  return {
    title: update?.title ?? '',
    kind: update?.kind ?? 'other',
    file_path: filePath,
    content: content ? geminiAcpTextContent(content) : undefined,
  };
}

function geminiAcpToolResultText(update: any): string {
  if (!Array.isArray(update?.content)) return '';
  const text = update.content.map((c: any) => geminiAcpTextContent(c)).filter(Boolean).join('\n');
  if (text) return text;
  const diff = update.content.find((c: any) => c?.type === 'diff');
  if (diff?.path) return diff.path;
  return '';
}

function geminiAcpPermissionToolName(toolCall: any): string {
  return geminiAcpToolName(toolCall, Array.isArray(toolCall?.content) ? toolCall.content.find((c: any) => c?.type === 'diff') : null, null);
}

function geminiAcpPermissionInput(toolCall: any): string {
  const toolUse = geminiAcpToolUse(toolCall);
  return toolUse?.inputJSON ?? '';
}

function geminiAcpPermissionOutcome(
  options: Array<{ optionId: string; kind: string }>,
  approved: boolean,
): Record<string, any> {
  if (approved) {
    const allow = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always');
    if (allow) return { outcome: 'selected', optionId: allow.optionId };
  } else {
    const deny = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
    if (deny) return { outcome: 'selected', optionId: deny.optionId };
    return { outcome: 'cancelled' };
  }
  return { outcome: 'cancelled' };
}

function geminiAcpResultInfo(result: any, durationMs: number) {
  const quota = result?._meta?.quota;
  const modelUsage: Record<string, any> = {};
  const modelEntries = Array.isArray(quota?.model_usage) ? quota.model_usage : [];
  for (const entry of modelEntries) {
    const tokens = entry?.token_count ?? {};
    modelUsage[entry?.model ?? 'gemini'] = {
      inputTokens: tokens.input_tokens ?? 0,
      outputTokens: tokens.output_tokens ?? 0,
      cacheReadInputTokens: tokens.cached_tokens ?? 0,
      cacheCreationInputTokens: 0,
    };
  }
  const stopReason = result?.stopReason ?? '';
  return {
    subtype: stopReason,
    isError: stopReason === 'cancelled',
    durationMs,
    totalCostUSD: 0,
    modelUsage,
  };
}

/// Backfills per-message timestamps for legacy persisted sessions that
/// were saved before we tracked them individually. Spreads N points
/// ending at `end` across one second apart each, so replay order is
/// stable even if the real timing is lost.
function evenlySpreadTimestamps(end: number, count: number): number[] {
  if (count <= 0) return [];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(end - (count - 1 - i) * 1000);
  }
  return out;
}

function ollamaFriendlyError(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('econnrefused') || lower.includes('connect enoent')) {
    return 'Ollama server isn\'t running. Open the Local tab and click Start server, then try again.';
  }
  if (lower.includes('model') && (lower.includes('not found') || lower.includes('does not exist'))) {
    return `${raw} — pull it from the Local tab first.`;
  }
  return raw;
}

/// Write a base64 attachment to a temp file that codex proto can read by
/// path. Stored under `~/.overcli/attachments/<uuid>.<ext>` so the file
/// sticks around for the lifetime of the codex subprocess (which may read
/// it asynchronously); cleanup happens at app quit since temp files are
/// cheap and leaving them means reopened sessions can re-reference the
/// same path if needed.
function writeAttachmentToTemp(a: Attachment): string {
  const dir = path.join(os.homedir(), '.overcli', 'attachments');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  shareWithWorkers(dir);
  const ext = mimeToExt(a.mimeType);
  const file = safeAttachmentBase(a.id, dir, ext);
  fs.writeFileSync(file, Buffer.from(a.dataBase64, 'base64'), { mode: 0o600 });
  shareWithWorkers(file);
  return file;
}

function mimeToExt(mime: string): string {
  switch (mime) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'image/gif':
      return '.gif';
    case 'image/webp':
      return '.webp';
    default:
      return '.bin';
  }
}
