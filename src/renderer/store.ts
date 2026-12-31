// Central renderer store. Holds everything the UI binds to: projects,
// workspaces, conversations, per-conversation runner state (events,
// isRunning, activity), settings, sheet state, file editor state.
//
// Uses Zustand for minimal ceremony. Every UI action is a method on this
// store; components subscribe to the slices they care about via selectors.
//
// Slice plan: pure-UI fields (sheets, file editor, sidebar, tool-activity
// toggle) live in `uiSlice.ts` and are spread in below. Future slices to
// extract: runners (events/isRunning/currentModel — the hot path), data
// (projects/workspaces/conversations + persistence), settings.

import { create } from 'zustand';
import {
  AppSettings,
  Attachment,
  AwsAuthOverview,
  AwsSsoLoginResult,
  BackendHealth,
  CapabilitiesReport,
  Colosseum,
  Conversation,
  DEFAULT_SETTINGS,
  MarketplaceSkill,
  McpCatalogItem,
  PersistedFileTabs,
  PersistedConversationTabs,
  Project,
  SkillTarget,
  StreamEvent,
  SystemInitInfo,
  UUID,
  Workspace,
  Backend,
  PermissionMode,
  EffortLevel,
  PersonaKey,
  ReviewPreset,
  ResponseMode,
  ResponseStyle,
  MainToRendererEvent,
  LogLevel,
  IPCInvokeMap,
  InitRepoFailure,
} from '@shared/types';
import { buildResponseModePrompt } from './responseMode';
import { sendToRunner } from './runnerSend';
import { withoutMissingWorktree } from './missingWorktree';
import { TIERS, modelTier, resolvePreset } from '@shared/reboundPresets';
import { effortForBackend } from '@shared/effort';
import { flowStarKey, type Flow } from '@shared/flows/schema';
import { defaultFileViewMode, FileViewMode } from './filePreview';
import { isEverydayProject, pickDocumentToShow } from '@shared/everydayProjects';
import { documentToReveal } from './turnDocuments';
import { isPathUnder, isSamePath } from '@shared/pathScope';
import { workBranchAfterTurn } from '@shared/workRecords';
import { workspaceSymlinkNames, pathBasename } from '@shared/workspaceNames';
import { suggestWorkspaceName } from '@shared/suggestWorkspaceName';
import {
  buildExcerpt,
  composeTitle,
  findRefs,
  leadingRef,
  placeholderName,
  shouldRetitle,
  refMissing,
} from '@shared/conversationTitle';
import { appendContextNotice, wrapAgentContext } from '@shared/contextNotices';
import {
  buildWorkerAskInstruction,
  errandOutcomeNote,
  errandPlaceFor,
  isWritingItem,
  worksInThreadCheckout,
  type WorktreeSnapshot,
  newlySettled,
  settledKey,
  snapshotsToDrop,
  type ErrandItemLike,
  workerAskContextNote,
  workerThreadKey,
  type ThreadTurn,
  type WorkerAsk,
} from '@shared/workerMentions';
import {
  findConversation as findConversationFromIndex,
  findContainerPath as findContainerPathFromIndex,
  findConvLocation,
  findConvWithProjectPath,
  findOwnerProject,
  isActiveConversation,
  serviceWorkspaceIdsForConversation,
} from './conversationLookup';
import { attachMentionedServiceLogs } from './serviceLogContext';
import {
  createUiSlice,
  uiSliceInitialState,
  MAX_TABS_PER_SCOPE,
  type FileTab,
  type ScopeTabs,
} from './uiSlice';
import { dropBuffer } from './fileBuffers';
import {
  useRunnersStore,
  getRunner,
  getAllRunners,
  mergeTaskProgress,
  foldContextUsage,
} from './runnersStore';
import { useFlowsStore } from './flowsStore';
import { isPopoutWindow, popoutConversationId } from './popoutWindow';
import { closeTab, closeTabsToRight, cycleTab, moveTab, openTab, parseTabKey, pruneTabs, runTabKey } from './conversationTabs';
import { applyConversationChanges, diffConversations, indexConversations } from './conversationSync';
import {
  conversationTranscriptLevel,
  defaultTranscriptLevel,
  type TranscriptLevel,
} from '@shared/transcriptLevel';

/// Whether a send asks the model to narrate: any level above quiet. The
/// prewarm and the send must agree — it's argv on the cli transport.
function narrates(conv: Pick<Conversation, 'transcriptLevel'> | null, settings: AppSettings): boolean {
  return conversationTranscriptLevel(conv, defaultTranscriptLevel(settings)) !== 'quiet';
}
import {
  enabledBackends,
  isBackendEnabled,
  isSameModel,
  nextTurnModel,
  pickDefaultBackend,
  startingPermissionMode,
} from './components/conversationHeaderHelpers';
import { togglePinned } from './places';
import { isSupportedPremiumModel, latestAtTier, premiumModelsForBackend } from '@shared/modelCatalog';
import type { PaletteScope } from './components/sheets/commandPalette';
const ALL_BACKENDS: Backend[] = ['claude', 'codex', 'gemini', 'copilot', 'ollama'];

/// Forward a diagnostic line to the main-process session log. Fire-and-forget:
/// the `.catch` keeps an IPC rejection from becoming an unhandled rejection,
/// and we still echo to the DevTools console so the message stays visible there.
function logToMain(level: LogLevel, scope: string, message: string): void {
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  sink(`[${scope}] ${message}`);
  void window.overcli.invoke('diagnostics:log', { level, scope, message }).catch(() => {});
}

export type ActiveSheet =
  /// `section` opens a specific page (e.g. 'labs' from the start page hint).
  | { type: 'settings'; section?: string }
  | { type: 'debug' }
  | { type: 'about' }
  /// `manage` opens straight to that MCP server's Manage panel.
  | { type: 'capabilities'; manage?: string }
  | { type: 'newAgent'; projectId: UUID }
  | { type: 'newWorkspace' }
  /// A picked folder turned out to hold several repos rather than be one.
  /// Offers them as a workspace before anything is added.
  | { type: 'folderOfRepos'; parentPath: string; repoPaths: string[] }
  | { type: 'newEverydayProject' }
  /// Turn an existing folder into an everyday project, or turn one back.
  /// `suggested`: opened by Overcli itself right after a folder of documents
  /// was added, rather than asked for from the project's menu.
  | { type: 'everydayConversion'; projectId: UUID; suggested?: boolean }
  | { type: 'newDocument'; dirPath: string }
  | { type: 'versions'; projectPath: string }
  | { type: 'editWorkspace'; workspaceId: UUID }
  | { type: 'newWorkspaceAgent'; workspaceId: UUID }
  | { type: 'newColosseum'; projectId: UUID }
  | { type: 'colosseumCompare'; colosseumId: UUID }
  | { type: 'worktreeDiff'; convId: UUID }
  | { type: 'projectDiff'; convId: UUID }
  | { type: 'workspaceDiff'; convId: UUID }
  | { type: 'workspaceAgentReview'; coordinatorId: UUID }
  | { type: 'flowRunReview'; runId: UUID }
  | { type: 'archiveConversation'; convId: UUID }
  | { type: 'archiveAllInProject'; projectId: UUID }
  | { type: 'archiveAllInWorkspace'; workspaceId: UUID }
  | { type: 'cleanup' }
  | { type: 'fileFinder'; rootPath: string }
  /// `scope` preselects a filter chip. The compose button opens it on
  /// Places when it cannot tell which project the user means; ⌘K opens it
  /// bare.
  | { type: 'quickSwitcher'; scope?: PaletteScope }
  /// Launch a flow from outside the Flows pane (today: the ⌘K palette).
  /// Renders bare — the launcher panel is already a floating card, so the
  /// sheet host must not wrap it in a second one.
  /// `target` preselects the launcher's project/workspace, in its
  /// `project:<path>` | `workspace:<rootPath>` form.
  | { type: 'flowLaunch'; flowId: string; target?: string }
  /// One worker turn, at reading size, with find and notes. Carries both ids
  /// rather than the turn itself: a sheet holding a copy of an orchestration
  /// would keep rendering it after the desk deleted it.
  | { type: 'shiftReader'; workerId: UUID; orchestrationId: string }
  /// The code a finished orchestration item left behind, addressed by commit
  /// because the run and its worktree are usually gone by the time anyone
  /// looks. Carries plain values, not ids: there is no live record left to
  /// re-resolve them from.
  | {
      type: 'shiftWork';
      projectPath: string;
      headSha: string;
      title: string;
      baseBranch?: string;
    }
  | { type: 'shortcutsHelp' }
  /// The CLI/git setup guide, and the concept explainer the first-run
  /// screen shows once. Both are reachable from the Help menu — see
  /// buildMenu in src/main/index.ts.
  | { type: 'setup' }
  | { type: 'basics' }
  /// The full user guide (docs/guide), optionally opened on one page.
  | { type: 'guide'; page?: string }
  | { type: 'whatsNew' };

export type DetailMode =
  | 'conversation'
  | 'services'
  | 'stats'
  | 'local'
  | 'explorer'
  | 'flows'
  | 'orchestrator'
  | 'workers'
  | 'work';

export interface OpenFileHighlight {
  startLine: number;
  endLine: number;
  requestId: string;
}

/// Working-tree snapshot for a conversation's cwd (main project or
/// worktree). Mirrors the `git:commitStatus` IPC response so renderer
/// components can consume it directly without reshaping.
export interface GitStatus {
  isRepo: boolean;
  currentBranch: string;
  changes: Array<{ path: string; status: string; additions: number; deletions: number }>;
  insertions: number;
  deletions: number;
}

// RunnerState + newRunnerState live in ./runnersStore.ts. Re-exported
// here for now so existing imports (`import { RunnerState } from '../store'`)
// keep working during the migration.
export type { RunnerState } from './runnersStore';

interface StoreState {
  /// False until `init()` has put the persisted state in. Nothing that keys
  /// off "the user has no projects" may render before this flips, or it
  /// renders the answer for an empty disk and then takes it back — which is
  /// what made the welcome screen flash on every launch.
  storeLoaded: boolean;
  // Persistent model
  projects: Project[];
  workspaces: Workspace[];
  colosseums: Colosseum[];
  settings: AppSettings;
  lastInit?: SystemInitInfo;

  // Session UI state
  selectedConversationId: UUID | null;
  /// Conversations open as tabs above the chat, in strip order. Opening a
  /// conversation from anywhere adds it; see conversationTabs.ts.
  conversationTabs: UUID[];
  /// The conversation shown beside the selected one, or null when the view
  /// isn't split. Never the selected conversation itself.
  splitConversationId: UUID | null;
  /// Conversations currently in windows of their own. The main window shows
  /// a placeholder for these rather than a second live composer.
  poppedOutConversationIds: UUID[];
  focusedProjectId: UUID | null;
  focusedWorkspaceId: UUID | null;
  detailMode: DetailMode;
  activeSheet: ActiveSheet | null;
  openFilePath: string | null;
  openFileHighlight: OpenFileHighlight | null;
  openFileMode: FileViewMode;
  /// Two-file comparison picked by ⌥-click in a file tree. See uiSlice.
  compareBase: string | null;
  comparePair: { a: string; b: string } | null;
  compareDirty: boolean;
  /// Last view mode chosen per file extension. See uiSlice.
  fileViewModeByExt: Record<string, FileViewMode>;
  everydayRoots: string[];
  versionRestoreToken: number;
  /// Open editor tabs for the scope on screen, and the saved tabs for
  /// every other scope. See uiSlice + ./fileScope.ts.
  tabs: FileTab[];
  fileScopeKey: string | null;
  fileTabsByScope: Record<string, ScopeTabs>;
  /// Root directory for the standalone file explorer view. Set by
  /// `openExplorer`; consumed by ExplorerPane when detailMode is
  /// 'explorer'. Unlike conversation-scoped file browsing, this is
  /// independent of any runner/worktree.
  explorerRootPath: string | null;
  showHiddenConversations: boolean;
  sidebarVisible: boolean;
  /// Whether the service list is folded away on Services — see uiSlice. Kept
  /// apart from `sidebarVisible` so no transition can leave the other hidden.
  servicesListHidden: boolean;
  /// Parent Task tool_use id currently being inspected in the
  /// SubagentDrawer. `null` means the drawer is closed.
  subagentDrawerParentId: string | null;
  /// Conversation owning the active subagent. See uiSlice.
  subagentDrawerConversationId: string | null;
  /// Per-conversation list of dismissed subagent tabs. See uiSlice.
  dismissedSubagents: Record<string, string[]>;
  /// Paths with unsaved editor edits. See uiSlice; the text itself lives
  /// in ./fileBuffers.ts.
  dirtyFiles: Record<string, true>;
  /// Whether release notes are waiting to be read. See uiSlice.
  whatsNewUnseen: boolean;
  /// Where the file editor renders. See uiSlice for the contract.
  fileEditorSide: 'inline' | 'side';
  pendingFinderQuery: string;
  conversationDrafts: Record<UUID, string>;
  /// Per-conversation pending attachments (images). Cleared on send, the
  /// same way `conversationDrafts` is. Keyed by a sentinel ID when the
  /// user is on the welcome page and no conversation exists yet.
  conversationAttachments: Record<string, Attachment[]>;
  backendHealth: Record<string, BackendHealth>;
  installedReviewers: Record<string, boolean>;
  capabilities: CapabilitiesReport | null;
  marketplaceSkills: MarketplaceSkill[] | null;
  /// Curated MCP server catalog with per-CLI installed status. Null until
  /// the first `mcp:listCatalog` resolves.
  mcpCatalog: McpCatalogItem[] | null;
  /// Live Ollama server status. Pushed from main via the
  /// `ollamaServerStatus` event. Used to warn users in-chat when they're
  /// talking to an Ollama-backed conversation and the server is down.
  ollamaServerStatus: 'stopped' | 'starting' | 'running' | 'error' | 'unknown';
  /// Monotonic counter bumped every time the user expresses intent to
  /// start a new conversation (sidebar "+", Cmd+N, etc.). The
  /// WelcomePane subscribes to this so the composer textarea grabs focus
  /// even when the pane was already mounted (e.g., user clicks "+" while
  /// already on welcome) — the initial autoFocus on mount can't catch
  /// that case on its own.
  welcomeFocusToken: number;

  // Runtime
  // (per-conversation runner state has moved to ./runnersStore.ts —
  //  components subscribe via useRunner / useRunnerEvents / etc.)
  /// Session-scoped "most recently selected" timestamps, used by the
  /// command palette to sort its default (empty-query) ordering.
  /// Transient; resets on app restart.
  lastSelectedAt: Record<UUID, number>;
  /// Cached git working-tree status per conversation. Populated on
  /// demand via `refreshGitStatus`. Both the header CommitButton and
  /// the ChangesBar above the composer read from this so they show
  /// the same numbers — the earlier, event-derived count in ChangesBar
  /// could drift from real git state during edit-then-revert loops.
  gitStatusByConv: Record<UUID, GitStatus>;
  /// Whether a project's root path is a git working tree. Probed on
  /// init and whenever a project is added. Agents require a worktree,
  /// so the sidebar hides the "+ agent" affordance when this is false.
  /// Undefined means "not yet probed" — treat as unknown, not false.
  projectIsGitRepo: Record<UUID, boolean>;
  /// Live text of in-flight document rewrites, keyed by requestId. The
  /// editor reads its own key to show the document being rewritten as it
  /// streams, rather than sitting behind a spinner.
  documentRevisions: Record<string, string>;

  // Actions
  init(): Promise<void>;
  selectConversation(id: UUID | null): void;
  /// Tab actions take a tab key: a conversation id, or `run:<id>` for a
  /// flow run (see conversationTabs.ts).
  activateTab(key: string): void;
  closeConversationTab(key: string): void;
  closeOtherConversationTabs(key: string): void;
  closeConversationTabsToRight(key: string): void;
  moveConversationTab(key: string, before: string | null): void;
  cycleConversationTab(step: 1 | -1): void;
  /// Show `id` beside the selected conversation. Opening the selected one
  /// itself is a no-op.
  openConversationToSide(id: UUID): void;
  closeSplit(): void;
  /// Swap the two sides: the conversation beside becomes the selected one.
  swapSplit(): void;
  popOutConversation(id: UUID): Promise<void>;
  popInConversation(id: UUID): void;
  startNewConversation(projectId: UUID): void;
  startNewConversationInWorkspace(workspaceId: UUID): void;
  /// A new chat in the scratch folder, for work that belongs to no project.
  startNewConversationInScratch(): Promise<void>;
  setDetailMode(mode: DetailMode): void;
  openExplorer(rootPath: string): void;
  closeExplorer(): void;
  openSheet(sheet: ActiveSheet | null): void;
  openFile(path: string, highlight?: OpenFileHighlight, mode?: FileViewMode): void;
  setOpenFileMode(mode: FileViewMode): void;
  selectTab(path: string): void;
  selectAdjacentTab(delta: number): void;
  retargetTab(from: string, to: string): void;
  closeTab(path: string): void;
  closeFile(): void;
  pickCompare(path: string): void;
  closeCompare(): void;
  setCompareDirty(dirty: boolean): void;
  switchFileScope(key: string | null): void;
  markFileDirty(path: string): void;
  clearFileDirty(path: string): void;
  toggleSidebar(): void;
  setWhatsNewUnseen(unseen: boolean): void;
  openSubagentDrawer(parentToolUseId: string, conversationId?: string): void;
  closeSubagentDrawer(): void;
  dismissSubagent(conversationId: UUID, parentToolUseId: string): void;
  resetDismissedSubagents(conversationId: UUID): void;
  openSideFile(path: string, highlight?: OpenFileHighlight, mode?: FileViewMode): void;
  setDraft(id: UUID, text: string): void;
  addAttachment(key: string, attachment: Attachment): void;
  removeAttachment(key: string, attachmentId: string): void;
  clearAttachments(key: string): void;

  // Persistence bridges
  saveProjects(): Promise<void>;
  saveWorkspaces(): Promise<void>;
  saveColosseums(): Promise<void>;
  saveSettings(next: AppSettings): Promise<void>;
  /// Pin a chat or flow run to Working on, or unpin it. Takes a tab key.
  togglePinnedWork(key: string): Promise<void>;
  toggleFlowStar(flow: { source: Flow['source']; id: string }): Promise<void>;

  // Project / workspace mutations
  addProject(project: Project): Promise<void>;
  renameProject(id: UUID, name: string): Promise<void>;
  removeProject(id: UUID): Promise<void>;
  removeWorkspace(id: UUID): Promise<void>;
  pickProject(): Promise<void>;
  /// Resolve the folder-of-repos prompt: add the repos as one workspace, as
  /// separate projects, or add the parent folder as a single project after all.
  addFolderOfRepos(
    parentPath: string,
    repoPaths: string[],
    as: 'workspace' | 'projects' | 'folder',
  ): Promise<void>;
  /// Start a conversation across exactly these projects: the workspace that
  /// already holds that set if there is one, else a new one named after them.
  /// How "add another repo" in the composer and the in-chat offer both land.
  openWorkspaceWith(projectIds: UUID[], draft?: string): Promise<Workspace | null>;
  newConversation(projectId: UUID): Promise<Conversation>;
  /// Fill in a conversation's `baseBranch` — the branch its project was on
  /// when it opened, which the header uses to warn about later drift. Runs
  /// off the creation path on purpose (see `newConversation`) and only ever
  /// fills a blank, so it is safe to call late.
  captureBaseBranch(conversationId: UUID, cwd: string): Promise<void>;
  captureWorkBranch(conversationId: UUID): Promise<void>;
  newConversationInWorkspace(workspaceId: UUID): Promise<Conversation | null>;
  /// Open a fresh conversation inside an EXISTING worktree owned by
  /// something else — today a flow run's, so you can keep working in
  /// that tree with a clean context. `projectPath` is the repo the
  /// worktree was forked from (`FlowRun.sourceProjectPath`); the
  /// conversation is filed under that project. Returns null when no
  /// project matches that path. See `Conversation.adoptedWorktree`.
  newConversationInWorktree(args: {
    projectPath: string;
    worktreePath: string;
    branchName?: string;
    baseBranch?: string;
    name: string;
  }): Promise<Conversation | null>;
  /// The workspace form of `newConversationInWorktree`: a fresh chat in a
  /// workspace flow run's coordinator root, filed under the workspace whose
  /// root is `workspaceRootPath` (`FlowRun.sourceProjectPath`). Returns null
  /// when no workspace matches. See `Conversation.adoptedWorkspaceWorktrees`.
  newConversationInWorkspaceWorktrees(args: {
    workspaceRootPath: string;
    coordinatorRootPath: string;
    worktrees: Array<{ name: string; worktreePath: string }>;
    branchName?: string;
    baseBranch?: string;
    name: string;
  }): Promise<Conversation | null>;
  newWorkspace(name: string, projectIds: UUID[], instructions?: string): Promise<Workspace | null>;
  renameWorkspace(workspaceId: UUID, name: string): Promise<boolean>;
  updateWorkspaceProjects(workspaceId: UUID, projectIds: UUID[]): Promise<boolean>;
  updateWorkspaceInstructions(workspaceId: UUID, instructions: string): Promise<boolean>;
  newWorkspaceAgent(args: {
    workspaceId: UUID;
    name: string;
    /// Per-member base branches, keyed by project id. Each member project
    /// in the workspace branches off its own resolved base, so a repo on
    /// `main` and one on `master` can coexist in the same workspace agent.
    baseBranches: Record<UUID, string>;
    /// Optional progress reporter — worktree creation across many member
    /// repos can take seconds per repo, so the sheet shows a live status.
    onProgress?: (message: string) => void;
  }): Promise<Conversation | null>;
  /// Apply newly-added workspace projects to every existing worktree agent
  /// (coordinator) in the workspace: mint a worktree per agent for each
  /// added project, extend the coordinator's member set, rebuild its
  /// symlink root, and queue a context notice. Lets an agent created before
  /// the projects existed pick them up. Idempotent — a project the agent
  /// already has a worktree for is skipped. Returns how many agents were
  /// updated plus any per-worktree failure messages.
  applyProjectsToWorkspaceAgents(args: {
    workspaceId: UUID;
    projectIds: UUID[];
    baseBranches: Record<UUID, string>;
    onProgress?: (message: string) => void;
  }): Promise<{ appliedAgents: number; failures: string[] }>;
  /// Read-only docs agent that spans every member repo in a workspace.
  /// Creates no worktrees — the coordinator runs in the workspace's
  /// symlink root so it can read every member project at HEAD, and the
  /// auto-fired prompt instructs it to output docs as markdown in chat
  /// for the specific `topic` the user described.
  newWorkspaceDocsAgent(args: {
    workspaceId: UUID;
    name: string;
    topic: string;
  }): Promise<Conversation | null>;
  cancelColosseum(id: UUID): Promise<void>;
  resolveColosseum(id: UUID, winnerId: UUID): Promise<void>;
  removeColosseum(id: UUID): Promise<void>;
  removeConversation(id: UUID): Promise<void>;
  /// Agent-specific teardown: git worktree remove (including branch),
  /// then remove the conversation entry. For workspace-agent
  /// coordinators, removes every member's worktree too.
  removeAgent(
    id: UUID,
    opts?: {
      /// Leave the branch behind. Cleanup offers this because a merged
      /// branch is free to keep and a deleted one is only recoverable
      /// through the reflog — the tree is the thing taking up the disk.
      keepBranch?: boolean;
      /// Clean up's rule: delete the branch only if git calls it merged.
      keepUnmergedBranch?: boolean;
    },
  ): Promise<{ ok: boolean; error?: string; warning?: string }>;
  /// Drop an agent conversation's worktree while KEEPING the conversation.
  ///
  /// The missing verb before Cleanup existed: reclaiming a tree a chat owned
  /// meant deleting the chat, so people either kept gigabytes of finished
  /// worktrees or lost the transcripts with them. The row survives as a
  /// normal project conversation — history intact, worktree fields cleared —
  /// and the next turn runs in the project checkout.
  releaseWorktree(
    id: UUID,
    opts?: { keepBranch?: boolean; keepUnmergedBranch?: boolean; unattended?: boolean },
  ): Promise<{ ok: boolean; error?: string; warning?: string }>;
  /// Clear the worktree from conversations whose tree is already gone from
  /// disk (removed by an older delete, or by hand). Returns how many changed.
  forgetMissingWorktrees(ids: UUID[]): Promise<number>;
  /// Auto-commit the dirty worktree, stash any project-side changes,
  /// remove the worktree (keeping the branch), switch the project repo
  /// onto that branch, and demote the conversation from agent to a normal
  /// project conversation (history preserved, worktree fields cleared).
  checkoutAgentLocally(
    id: UUID,
    commitSubject: string,
    commitBody?: string,
  ): Promise<
    | { ok: true; message: string; stashed: boolean; autoCommitted: boolean }
    | { ok: false; error: string }
  >;
  /// Workspace-coordinator variant of checkoutAgentLocally: demote every
  /// live member in one shot so the coordinator's members don't end up in
  /// a mixed (partly-demoted, partly-agent) state. Collects per-member
  /// errors but continues so a single failing project doesn't block the
  /// rest. Marks the coordinator itself `checkedOutLocally` when all
  /// members land successfully.
  checkoutWorkspaceLocally(
    coordinatorId: UUID,
    commitSubject: string,
    commitBody?: string,
  ): Promise<{
    ok: boolean;
    results: Array<{ memberId: UUID; projectName: string; ok: boolean; message?: string; error?: string }>;
  }>;
  /// After a coordinator has been `checkedOutLocally`, rebind its
  /// symlink root to point at each project's main repo and mark it
  /// `continuedLocally`. Next message on the coordinator resumes the
  /// prior session (via --resume on the CLI) so the chat context
  /// carries over, while file tools now operate against the real
  /// project repos that have the agent branches checked out.
  continueWorkspaceLocally(
    coordinatorId: UUID,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /// Turn a review agent (detached-HEAD worktree) into a regular agent
  /// by creating a branch at HEAD. Clears the review flag so the header
  /// drops the review-specific buttons.
  promoteReviewAgent(id: UUID): Promise<{ ok: true } | { ok: false; error: string }>;
  /// Switch the main project checkout onto the branch the review was
  /// inspecting and remove the review worktree. The conversation is
  /// demoted to a normal project conversation.
  checkoutReviewBranchLocally(id: UUID): Promise<
    | { ok: true; message: string; stashed: boolean }
    | { ok: false; error: string }
  >;
  setConversationHidden(id: UUID, hidden: boolean): Promise<void>;
  archiveInactiveInProject(projectId: UUID): Promise<number>;
  archiveInactiveInWorkspace(workspaceId: UUID): Promise<number>;
  setPrimaryBackend(id: UUID, backend: Backend): Promise<void>;
  setPermissionMode(id: UUID, mode: PermissionMode): Promise<void>;
  setBackendModel(id: UUID, backend: Backend, model: string): Promise<void>;
  setEffortLevel(id: UUID, effort: EffortLevel): Promise<void>;
  setTurbo(id: UUID, turbo: boolean | undefined): Promise<void>;
  /// Per-conversation Claude in Chrome override. `undefined` clears it back
  /// to inheriting the global `claudeChrome` setting.
  setChrome(id: UUID, chrome: boolean | undefined): Promise<void>;
  /// Pick this conversation's transcript level. See shared/transcriptLevel.ts.
  setTranscriptLevel(id: UUID, level: TranscriptLevel): Promise<void>;
  setResponseStyle(id: UUID, style: ResponseStyle): Promise<void>;
  setResponseMode(id: UUID, backend: Backend, mode: ResponseMode): Promise<void>;
  applyClaudeFastPreset(id: UUID): Promise<void>;
  setReviewBackend(id: UUID, backend: string | null): Promise<void>;
  setReviewMode(id: UUID, mode: 'review' | 'collab'): Promise<void>;
  setReviewModel(id: UUID, model: string | null): Promise<void>;
  setReviewPersona(id: UUID, persona: PersonaKey | null): Promise<void>;
  /// Apply a curated rebound preset. Resolves the preset against the
  /// conversation's current primary backend and writes all the
  /// underlying review* fields in one shot. Pass 'off' to clear the
  /// reviewer entirely; pass 'custom' to mark that the user is editing
  /// the underlying fields directly without a preset.
  setReviewPreset(id: UUID, preset: ReviewPreset | 'off'): Promise<void>;
  setCollabMaxTurns(id: UUID, turns: number): Promise<void>;
  setReviewOllamaModel(id: UUID, model: string | null): Promise<void>;
  setReviewYolo(id: UUID, yolo: boolean): Promise<void>;
  /// A name the person typed: it sticks, and auto-naming leaves it alone.
  renameConversation(id: UUID, name: string): Promise<void>;
  /// Hand the name back to auto-naming and re-title it from the chat now.
  resetConversationName(id: UUID): Promise<void>;

  // Runner
  send(conversationId: UUID, prompt: string): Promise<void>;
  prewarmConversation(conversationId: UUID): void;
  /// Warm a backend process for the conversation the start page is about to
  /// create. Reads the target registered by `setPendingNewConversation`; a
  /// no-op when there is none, or when the target isn't prewarm-eligible.
  prewarmNewConversation(): void;
  stop(conversationId: UUID): Promise<void>;
  resetConversation(conversationId: UUID): Promise<void>;
  /// Stop asking for the rest of the running turn, answering what's waiting
  /// now. `safe` leaves risky calls asking; `everything` is Bypass's.
  allowRestOfTurn(conversationId: UUID, allow: 'everything' | 'safe'): Promise<void>;
  respondPermission(
    conversationId: UUID,
    requestId: string,
    approved: boolean,
    addDir?: string,
    scope?: 'once' | 'always',
    rule?: string,
  ): Promise<void>;
  respondCodexApproval(
    conversationId: UUID,
    callId: string,
    kind: 'exec' | 'patch',
    approved: boolean,
  ): Promise<void>;
  respondUserInput(
    conversationId: UUID,
    requestId: string,
    answers: Record<string, { answers: string[] }>,
  ): Promise<void>;
  /// `@worker:` from a thread: ask that worker, show its reply inline, and
  /// hand the reply to the thread's own agent on its next turn.
  /// `runsInCheckout`: the worker works in its project's checkout rather than
  /// forking worktrees, so off a worktree it works in this thread's files.
  askWorker(
    conversationId: UUID,
    worker: { id: string; name: string; projectPath?: string; runsInCheckout?: boolean },
    question: string,
  ): Promise<void>;
  /// A worker's batch changed. If it came from an `@worker:` ask, tell that
  /// thread's agent (once) about any of its work that finished or failed.
  noteWorkerErrandUpdate(o: { id: string; items: readonly ErrandItemLike[] }): void;
  /// On a worktree: where workers asked from this thread do their work.
  setWorkerPlace(conversationId: UUID, place: 'here' | 'branch'): void;
  patchWorkerAsk(conversationId: UUID, askId: string, patch: Partial<WorkerAsk>): void;
  loadHistoryIfNeeded(conversationId: UUID): Promise<void>;
  /// Fill a subagent's drawer from its transcript file when the live stream
  /// carried none of its steps (a background agent). Leaves streamed
  /// buckets alone.
  loadSubagentTranscript(conversationId: UUID, toolUseId: string): Promise<void>;
  /// Background warm-up: after startup hydration, ensure each flow run's
  /// conversations have their transcript in the runner AND their markdown
  /// pre-rendered, so the first click into a run paints instantly instead of
  /// reading history off disk and highlighting on the spot. Idle-scheduled
  /// and self-throttling; safe to call once after runs hydrate.
  prefetchFlowRunHistories(): Promise<void>;

  // Health
  refreshBackendHealth(force?: boolean): Promise<void>;
  refreshInstalledReviewers(): Promise<void>;
  refreshCapabilities(): Promise<void>;
  refreshMarketplaceSkills(): Promise<void>;
  installMarketplaceSkill(skillId: string, targets: SkillTarget[]): Promise<{ ok: true } | { ok: false; error: string }>;
  uninstallMarketplaceSkill(skillId: string, targets: SkillTarget[]): Promise<{ ok: true } | { ok: false; error: string }>;
  removeInstalledSkill(skillPath: string): Promise<{ ok: true } | { ok: false; error: string }>;
  copyMcpToCli(name: string, fromCli: Backend, toCli: Backend): Promise<{ ok: true } | { ok: false; error: string }>;
  refreshMcpCatalog(): Promise<void>;
  installMcpCatalogEntry(
    id: string,
    targets: Backend[],
    secrets?: Record<string, string>,
  ): Promise<
    | { ok: true; written: Backend[]; errors: string[] }
    | { ok: false; error: string }
  >;
  uninstallMcpCatalogEntry(
    id: string,
    targets: Backend[],
  ): Promise<
    | { ok: true; removed: Backend[]; errors: string[] }
    | { ok: false; error: string }
  >;
  loginMcpServer(
    cli: Backend,
    name: string,
  ): Promise<
    | { ok: true; output: string }
    | { ok: false; error: string; output?: string }
  >;
  listAwsSsoTargets(): Promise<AwsAuthOverview>;
  awsSsoLogin(
    target: string,
    kind: 'profile' | 'sso-session',
    mode?: 'app' | 'terminal',
  ): Promise<AwsSsoLoginResult>;
  awsSsoLogout(): Promise<AwsSsoLoginResult>;
  awsUseProfile(server: string, profile: string): Promise<AwsSsoLoginResult>;
  addMcpServer(
    name: string,
    config: Record<string, unknown>,
    targets: Backend[],
  ): Promise<
    | { ok: true; written: Backend[]; errors: string[] }
    | { ok: false; error: string }
  >;
  refreshGitStatus(conversationId: UUID): Promise<void>;
  refreshProjectGitStatus(projectId: UUID): Promise<void>;
  clearDocumentRevision(requestId: string): void;
  refreshEverydayRoots(): void;
  syncProjectMarkers(): Promise<void>;
  checkpointProject(
    projectPath: string,
    message: string,
  ): Promise<{ ok: boolean; skipped?: string }>;
  noteVersionsRestored(projectPath: string): void;
  askAboutDocument(filePath: string): void;
  protectProject(projectId: UUID): Promise<ReturnType<IPCInvokeMap['git:initRepo']>>;
  createEverydayProject(title: string, goal: string): Promise<ReturnType<IPCInvokeMap['fs:createEverydayProject']>>;
  /// `reason` rides along on failure so the sheet can offer the remedy —
  /// notably "install git", which is the one cause the user can actually fix.
  convertToEverydayProject(projectId: UUID): Promise<
    { ok: true } | { ok: false; error: string; reason?: InitRepoFailure }
  >;
  revertEverydayProject(projectId: UUID): Promise<{ ok: true } | { ok: false; error: string }>;

  // Event routing — called from the preload's onMainEvent bridge.
  ingestMainEvent(event: MainToRendererEvent): void;
}

function uuid(): string {
  // Electron's renderer exposes the browser Crypto API. randomUUID needs a
  // secure context; getRandomValues does not — so the fallback stays
  // cryptographically strong instead of dropping to Math.random().
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// newRunnerState is imported from ./runnersStore — kept as a single
// source of truth for the initial shape.

/// How long the green completion checkmark stays visible after the user
/// is on the conversation when it finishes (or selects it once finished).
/// Long enough to register, short enough to feel like a flash.
const COMPLETION_FLASH_MS = 3000;

/// How long a history-load read may be in flight before a re-select is
/// allowed to retry it. A disk read of a trimmed transcript settles in
/// well under a second even when the main process is busy, so a load
/// still "in flight" past this window has been stranded (the invoke never
/// settled) — retrying self-heals instead of leaving the transcript blank.
const STALE_HISTORY_LOAD_MS = 15_000;

/// Clear the completion marker after a brief flash, but only if the
/// conversation hasn't completed *again* in the meantime — comparing
/// the captured timestamp avoids racing a fresh completion that landed
/// during the timeout.
function scheduleClearCompletion(conversationId: UUID, completedAt: number): void {
  setTimeout(() => {
    const runner = getRunner(conversationId);
    if (runner?.completedAt === completedAt) {
      useRunnersStore.getState().patchRunner(conversationId, { completedAt: null });
    }
  }, COMPLETION_FLASH_MS);
}

/// Hand a conversation's backend runtime back to main because the
/// conversation is being deleted or archived.
///
/// A finished turn leaves the CLI resident — `claude -p --input-format
/// stream-json` holds its process, and every MCP server it started, until
/// stdin closes. That session shows `isRunning: false`, so none of the
/// existing "stop it first" paths touch it, and dropping the row here used
/// to leave it running with nothing left to reference it. Best-effort: a
/// failure to release must not block the user's delete.
///
/// `onlyIfIdle` is for archive, which the UI advertises as safe to do while
/// a turn is running — main declines rather than cutting it short.
async function releaseRuntime(id: UUID, onlyIfIdle = false): Promise<void> {
  try {
    await window.overcli.invoke('runner:release', { conversationId: id, onlyIfIdle });
  } catch (err) {
    logToMain('warn', 'renderer.releaseRuntime', `Failed to release runtime for ${id}: ${String(err)}`);
  }
}

/// `conversationId:toolUseId` of subagent buckets filled from the agent's
/// transcript file rather than the live stream. Only these get re-read —
/// a streamed bucket is already live and a file read would duplicate it.
const fileSourcedSubagents = new Set<string>();

function findConversation(state: StoreState, id: UUID): Conversation | null {
  return findConversationFromIndex(lookupSource(state), id);
}

/// Build a `LookupSource` that includes flow-run conversations. Flow
/// participants get synthesized into the conversation index so
/// `store.send`, `loadHistoryIfNeeded`, and the other helpers
/// transparently work on flow chats — without registering them as real
/// sidebar conversations.
function lookupSource(state: StoreState): {
  projects: typeof state.projects;
  workspaces: typeof state.workspaces;
  flowRuns: ReturnType<typeof useFlowsStore.getState>['runs'];
} {
  return {
    projects: state.projects,
    workspaces: state.workspaces,
    flowRuns: useFlowsStore.getState().runs,
  };
}

function isAgentConversation(conv: Conversation): boolean {
  return !!conv.worktreePath || (conv.workspaceAgentMemberIds?.length ?? 0) > 0;
}

/// Workspace-agent coordinators still worth acting on. Archived (`hidden`)
/// agents are gone from the sidebar, and `continuedLocally` ones have had
/// their worktrees dissolved back into the main repos — minting new members
/// into either is work the user never asked for and can't see.
export function isLiveWorkspaceAgent(conv: Conversation): boolean {
  if (conv.hidden || conv.continuedLocally) return false;
  return (conv.workspaceAgentMemberIds?.length ?? 0) > 0;
}

/// Whether deleting `conv` should also `git worktree remove` its tree.
/// True for agents that minted their own worktree; false for one that
/// merely borrowed a flow run's — the run still owns that tree and needs
/// it for Review & merge, so deleting the chat drops only the row.
export function ownsWorktree(
  conv: Conversation,
): conv is Conversation & { worktreePath: string } {
  return !!conv.worktreePath && !conv.adoptedWorktree;
}

export function withClaudeFastPreset(conversation: Conversation): Conversation {
  return withFastestPreset(conversation, 'claude');
}

function modelForBackend(
  conversation: Conversation,
  backend: Exclude<Backend, 'ollama'>,
): string | undefined {
  if (backend === 'claude') return conversation.claudeModel ?? conversation.currentModel;
  if (backend === 'codex') return conversation.codexModel ?? conversation.currentModel;
  if (backend === 'gemini') return conversation.geminiModel ?? conversation.currentModel;
  return conversation.copilotModel ?? conversation.currentModel;
}

function setConversationBackendModel(
  conversation: Conversation,
  backend: Exclude<Backend, 'ollama'>,
  model: string,
): Conversation {
  const next = { ...conversation, currentModel: model };
  if (backend === 'claude') next.claudeModel = model;
  if (backend === 'codex') next.codexModel = model;
  if (backend === 'gemini') next.geminiModel = model;
  if (backend === 'copilot') next.copilotModel = model;
  return next;
}

function restoreWarpPreset(
  conversation: Conversation,
  activeBackend: Backend,
  fallbackModel?: string,
): Conversation {
  if (conversation.responseMode !== 'warp') return conversation;
  const restore = conversation.responseModeRestore;
  let next: Conversation = { ...conversation, responseModeRestore: undefined };
  for (const backend of ['claude', 'codex', 'gemini', 'copilot'] as const) {
    const model = restore?.models[backend];
    if (model !== undefined) {
      next = setConversationBackendModel(next, backend, model);
    }
  }
  if (activeBackend !== 'ollama') {
    const activeModel = restore?.models[activeBackend] ?? fallbackModel;
    if (activeModel !== undefined) {
      next = setConversationBackendModel(next, activeBackend, activeModel);
    }
  }
  if (restore) next.effortLevel = restore.effortLevel;
  return next;
}

export function withFastestPreset(
  conversation: Conversation,
  backend: Exclude<Backend, 'ollama'>,
): Conversation {
  const model = latestAtTier(backend, 'fast') ?? conversation.currentModel;
  const priorModels = conversation.responseModeRestore?.models ?? {};
  const displacedModel = modelForBackend(conversation, backend);
  const responseModeRestore = {
    models:
      priorModels[backend] !== undefined || displacedModel === undefined
        ? priorModels
        : { ...priorModels, [backend]: displacedModel },
    effortLevel:
      conversation.responseModeRestore?.effortLevel ?? conversation.effortLevel,
  };
  const next: Conversation = {
    ...conversation,
    currentModel: model,
    effortLevel:
      backend === 'claude' || backend === 'codex' ? 'low' : conversation.effortLevel,
    responseStyle: 'efficient',
    responseMode: 'warp',
    responseModeRestore,
    turbo: true,
  };
  if (backend === 'claude') next.claudeModel = model;
  if (backend === 'codex') next.codexModel = model;
  if (backend === 'gemini') next.geminiModel = model;
  if (backend === 'copilot') next.copilotModel = model;
  return next;
}

export function withResponseMode(
  conversation: Conversation,
  backend: Backend,
  mode: ResponseMode,
  fallbackModel?: string,
): Conversation {
  const restored = mode === 'warp'
    ? conversation
    : restoreWarpPreset(conversation, backend, fallbackModel);
  if (mode === 'full') {
    const full =
      backend !== 'ollama' && fallbackModel
        ? setConversationBackendModel(restored, backend, fallbackModel)
        : restored;
    return { ...full, responseStyle: 'normal', responseMode: mode, turbo: false };
  }
  if (mode === 'swift') {
    return { ...restored, responseStyle: 'efficient', responseMode: mode, turbo: false };
  }
  if (mode === 'warp' && backend !== 'ollama') return withFastestPreset(conversation, backend);
  return {
    ...restored,
    responseStyle: 'efficient',
    responseMode: 'turbo',
    effortLevel:
      backend === 'claude' || backend === 'codex' ? 'low' : restored.effortLevel,
    turbo: true,
  };
}

/// Ask the main process which Ollama models are actually pulled locally
/// and pick one. Prefers the configured default *only* if it's installed —
/// otherwise falls back to whatever is on disk. Returns null if Ollama
/// detection fails or no models are pulled, so callers can surface a
/// clear error instead of blindly using a tag the server doesn't have.
/// Fire-and-forget server start for when the user picks a local model. Only
/// from 'stopped' — 'error' needs the banner, and 'unknown'/'starting'/
/// 'running' have nothing to do.
function warmOllamaServer(get: () => StoreState): void {
  if (get().ollamaServerStatus !== 'stopped') return;
  void window.overcli.invoke('ollama:startServer').catch(() => {});
}

async function pickInstalledOllamaModel(settings: AppSettings): Promise<string | null> {
  // The Ollama server can bind :11434 a beat before `/api/tags` lists the
  // on-disk models, so a send right after a "start server" prompt may race
  // an empty list. One short retry covers that without blocking any other
  // failure mode (no models pulled, server truly down) for long.
  const detectOnce = async (): Promise<string[]> => {
    try {
      const det = await window.overcli.invoke('ollama:detect');
      return det.models.map((m) => m.name);
    } catch {
      return [];
    }
  };
  let names = await detectOnce();
  if (names.length === 0) {
    await new Promise((r) => setTimeout(r, 800));
    names = await detectOnce();
  }
  if (names.length === 0) return null;
  const configured = settings.backendDefaultModels.ollama;
  if (configured && names.includes(configured)) return configured;
  return names[0];
}

async function ensureWorkspaceRoot(
  projects: Project[],
  workspaceId: UUID,
  projectIds: UUID[],
  instructions?: string,
): Promise<string | null> {
  const refs = projectIds
    .map((pid) => projects.find((p) => p.id === pid))
    .filter((p): p is Project => !!p)
    .map((p) => ({ name: p.name, path: p.path }));
  if (refs.length === 0) return null;
  const res = await window.overcli.invoke('workspace:ensureSymlinkRoot', {
    workspaceId,
    projects: refs,
    instructions,
  });
  if (!res.ok) {
    logToMain('warn', 'renderer.createWorkspaceRoot', `Failed to create workspace root: ${res.error}`);
    return null;
  }
  return res.rootPath;
}

/// Format the in-band notice prepended to the next user prompt when a
/// workspace's project list changes mid-conversation. Shape mirrors the
/// CLAUDE.md / AGENTS.md guidance so the agent treats it as authoritative
/// context, not as a user instruction to act on.
function buildWorkspaceUpdateNotice(
  rootPath: string,
  added: Array<{ name: string; path: string }>,
  removed: Array<{ name: string; path: string }>,
): string {
  const lines: string[] = ['[Workspace context update]'];
  if (added.length) {
    lines.push('Added member projects:');
    for (const p of added) lines.push(`- ${p.name} → ${p.path}`);
  }
  if (removed.length) {
    if (added.length) lines.push('');
    lines.push('Removed member projects:');
    for (const p of removed) lines.push(`- ${p.name}`);
  }
  lines.push('');
  lines.push(
    `The workspace CLAUDE.md / AGENTS.md / GEMINI.md at ${rootPath} have been refreshed with the current member list. Treat the change above as the authoritative diff, since the live session was already running when the rewrite happened.`,
  );
  return lines.join('\n');
}

/// Notice queued onto a worktree-agent coordinator after new member
/// projects are provisioned into it. Unlike the workspace-conversation
/// notice, the paths that matter here are the coordinator's own symlink
/// root and its per-member worktrees — the branches the agent should
/// actually edit — not the workspace's read-only symlink tree.
function buildWorkspaceAgentUpdateNotice(
  coordinatorRootPath: string | undefined,
  added: Array<{ name: string }>,
): string {
  const lines: string[] = ['[Workspace agent update]', 'New member projects were added to this agent:'];
  for (const p of added) lines.push(`- ${p.name}`);
  lines.push('');
  lines.push(
    coordinatorRootPath
      ? `Your working root ${coordinatorRootPath} now includes a fresh git worktree for each new project above. Read them before continuing — edits there land on this agent's branch, not the main tree.`
      : 'A fresh git worktree for each new project above was linked into your working root. Read them before continuing.',
  );
  return lines.join('\n');
}

/// For a coordinator's memberIds, return the list of
/// `{name, worktreePath}` records the main-process helper wants. The
/// name is the project's human name (with numeric dedup on collision)
/// so it matches what the on-disk symlink gets called — and what
/// `git:workspaceCommitStatus` prefixes each changed path with, so the
/// chat's changes bar can map a file back to its member worktree.
export function collectCoordinatorMembers(
  projects: Array<{ name: string; conversations: Array<{ id: string; worktreePath?: string }> }>,
  memberIds: UUID[],
): Array<{ name: string; worktreePath: string }> {
  const out: Array<{ name: string; worktreePath: string }> = [];
  const used = new Set<string>();
  const seen = new Set<string>();
  for (const memberId of memberIds) {
    for (const proj of projects) {
      const member = proj.conversations.find((x) => x.id === memberId);
      if (!member?.worktreePath) continue;
      if (seen.has(member.worktreePath)) break;
      seen.add(member.worktreePath);
      let name = proj.name;
      let i = 2;
      while (used.has(name)) {
        name = `${proj.name}-${i}`;
        i += 1;
      }
      used.add(name);
      out.push({ name, worktreePath: member.worktreePath });
      break;
    }
  }
  return out;
}

/// Provision one member for a workspace-agent coordinator: mint a git
/// worktree in `project` off `baseBranch`, then build the hidden member
/// Conversation that lives under the project and points the coordinator at
/// it. Returns the conversation plus the `{name, worktreePath}` record the
/// coordinator symlink root wants, or an error string when the worktree
/// couldn't be created. Shared by `newWorkspaceAgent` (initial members)
/// and `applyProjectsToWorkspaceAgents` (members added to a running agent).
async function provisionCoordinatorMember(params: {
  project: { id: UUID; name: string; path: string };
  agentSlug: string;
  agentName: string;
  baseBranch: string;
  branchPrefix: string;
  coordinatorId: UUID;
  permissionMode: Conversation['permissionMode'];
  backend: Backend;
}): Promise<
  | { ok: true; conversation: Conversation; member: { name: string; worktreePath: string } }
  | { ok: false; error: string }
> {
  const res = await window.overcli.invoke('git:createWorktree', {
    projectPath: params.project.path,
    agentName: params.agentSlug,
    baseBranch: params.baseBranch,
    branchPrefix: params.branchPrefix,
  });
  if (!res.ok) return { ok: false, error: res.error };
  const conversation: Conversation = {
    id: uuid(),
    name: `${params.agentName} · ${params.project.name}`,
    createdAt: Date.now(),
    totalCostUSD: 0,
    turnCount: 0,
    currentModel: '',
    permissionMode: params.permissionMode,
    primaryBackend: params.backend,
    worktreePath: res.worktreePath,
    branchName: res.branchName,
    baseBranch: params.baseBranch,
    workspaceAgentCoordinatorId: params.coordinatorId,
    hidden: true, // members are visible under the coordinator, not in the project list
  };
  return { ok: true, conversation, member: { name: params.project.name, worktreePath: res.worktreePath } };
}

function findContainerPath(state: StoreState, convId: UUID): string | null {
  return findContainerPathFromIndex(lookupSource(state), convId);
}

/// Directories we pass to Claude as `--add-dir` so its session-scope check
/// admits them. Covers the conversation's container (project/workspace
/// root + workspace-member projects) plus any dirs the user approved
/// on-the-fly via the permission card.
function computeAllowedDirs(state: StoreState, convId: UUID): string[] {
  const dirs: string[] = [];
  for (const p of state.projects) {
    const c = p.conversations.find((x) => x.id === convId);
    if (c) {
      dirs.push(p.path);
      if (c.worktreePath) {
        dirs.push(c.worktreePath);
        // Include the sibling-worktrees container (~/.overcli/worktrees/<slug>)
        // so subagents inspecting adjacent branches' worktrees don't trip
        // the add-dir gate on a path the user would obviously expect to
        // be in scope.
        const parent = parentDir(c.worktreePath);
        if (parent) dirs.push(parent);
      }
      for (const d of c.allowedDirs ?? []) dirs.push(d);
      return dirs;
    }
  }
  for (const w of state.workspaces) {
    const c = w.conversations?.find((x) => x.id === convId);
    if (c) {
      if (c.coordinatorRootPath) {
        // Coordinator: cwd is a root of symlinks to member worktrees.
        // Add the member worktrees explicitly — the main project paths
        // are intentionally NOT listed so the agent doesn't escape back
        // to the main tree.
        dirs.push(c.coordinatorRootPath);
        for (const memberId of c.workspaceAgentMemberIds ?? []) {
          for (const proj of state.projects) {
            const member = proj.conversations.find((x) => x.id === memberId);
            if (member?.worktreePath) dirs.push(member.worktreePath);
          }
        }
        for (const t of c.adoptedWorkspaceWorktrees ?? []) dirs.push(t.worktreePath);
      } else {
        dirs.push(w.rootPath);
        for (const pid of w.projectIds) {
          const proj = state.projects.find((p) => p.id === pid);
          if (proj) dirs.push(proj.path);
        }
      }
      if (c.worktreePath) {
        dirs.push(c.worktreePath);
        const parent = parentDir(c.worktreePath);
        if (parent) dirs.push(parent);
      }
      for (const d of c.allowedDirs ?? []) dirs.push(d);
      return dirs;
    }
  }
  return dirs;
}

function parentDir(p: string): string | null {
  const idx = p.lastIndexOf('/');
  if (idx <= 0) return null;
  return p.slice(0, idx);
}

/// True once backend health has been probed at least once. Until then we
/// avoid gating UI, since "nothing ready" is indistinguishable from "not
/// checked yet" on a fresh launch.
export function backendHealthLoaded(backendHealth: Record<string, BackendHealth>): boolean {
  return Object.keys(backendHealth).length > 0;
}

/// True if at least one CLI is installed AND authenticated.
export function anyBackendReady(backendHealth: Record<string, BackendHealth>): boolean {
  return Object.values(backendHealth).some((h) => h.kind === 'ready');
}

/// Whether project/chat entry points should be blocked: health has been
/// probed and no backend is usable. Shared by the welcome pane and sidebar
/// so the gate stays consistent.
export function noBackendReady(backendHealth: Record<string, BackendHealth>): boolean {
  return backendHealthLoaded(backendHealth) && !anyBackendReady(backendHealth);
}

const PREWARM_FLEET_CAP = 3;
const PREWARM_MIN_CHARS = 8;
const prewarmed = new Set<string>();

/// Record an id as warmed, evicting the oldest when the fleet is full.
///
/// An LRU, not a one-shot allowance: `Set` iterates in insertion order, so
/// the oldest id is dropped to make room rather than prewarm going
/// permanently dead once the cap is first reached. Callers check
/// `prewarmed.has` themselves — marking is deliberately separate, so the
/// startup warm can claim an id and have the first keystrokes in that same
/// conversation skip a second, identical spawn.
function markPrewarmed(id: string): void {
  if (prewarmed.size >= PREWARM_FLEET_CAP) {
    const oldest = prewarmed.values().next().value;
    if (oldest !== undefined) prewarmed.delete(oldest);
  }
  prewarmed.add(id);
}

/// What the start page WOULD create if the user hit enter right now.
///
/// Every other composer in the app warms a backend process while you type
/// (`setDraft` → `prewarmConversation`), which is what hides CLI boot and MCP
/// registration behind the seconds you spend typing. The start page couldn't:
/// its draft lives under a `__`-prefixed sentinel key and there is no
/// conversation to warm until `handleSend` mints one — so a chat started from
/// the start page paid the whole cold start AFTER enter, while every
/// continued conversation paid none. That asymmetry is the lag.
///
/// The fix is to mint the conversation's id up front. `WelcomePane` registers
/// its current target here, `setDraft` warms a process against
/// `conversationId`, and `newConversation` then creates the conversation with
/// that same id — so the process warmed during typing is the one the first
/// turn lands on.
interface PendingNewConversation {
  /// The composer key this target belongs to, so `setDraft` only acts on
  /// keystrokes from the start page's own composer.
  draftKey: string;
  projectId?: UUID;
  workspaceId?: UUID;
  backend: Backend;
  model: string;
  permissionMode: PermissionMode;
  effortLevel: EffortLevel;
  conversationId: UUID;
  /// True once `runner:prewarm` has actually gone out for `conversationId`.
  /// Only then is the id worth handing to `newConversation` — without a warm
  /// process behind it, it is just a uuid.
  warmed: boolean;
}

let pendingNewConversation: PendingNewConversation | null = null;

/// Register (or clear) the start page's current target. Called from a
/// `WelcomePane` effect rather than during render, so it costs nothing per
/// keystroke.
///
/// The minted id survives pill edits — model, effort and permission mode are
/// argv the runner can respawn for, and it already treats a mismatched warm
/// process as one wasted spawn. Only a change of container invalidates the
/// warm outright, since `cwd` is what the process is actually bound to, so
/// that is the one case that re-mints.
export function setPendingNewConversation(
  next: Omit<PendingNewConversation, 'conversationId' | 'warmed'> | null,
): void {
  if (!next) {
    pendingNewConversation = null;
    return;
  }
  const prev = pendingNewConversation;
  const sameContainer =
    !!prev && prev.projectId === next.projectId && prev.workspaceId === next.workspaceId;
  pendingNewConversation = {
    ...next,
    conversationId: sameContainer ? prev.conversationId : uuid(),
    warmed: sameContainer ? prev.warmed : false,
  };
}

/// The id `newConversation` should use so the first turn inherits the warm
/// process. Null unless a process was actually warmed for this exact
/// container — an unwarmed id buys nothing and would only complicate the
/// caller. Consumed on read: an id can only be spent on one conversation.
function takeWarmedConversationId(target: {
  projectId?: UUID;
  workspaceId?: UUID;
}): UUID | null {
  const pending = pendingNewConversation;
  if (!pending?.warmed) return null;
  if (pending.projectId !== target.projectId) return null;
  if (pending.workspaceId !== target.workspaceId) return null;
  pendingNewConversation = null;
  return pending.conversationId;
}

/// `computeAllowedDirs` for a conversation that doesn't exist yet. Mirrors
/// the fresh-conversation branches there (no worktree, no user-approved
/// dirs); keep the two in step. Load-bearing for the workspace case:
/// `allowedDirs` becomes `--add-dir` argv but is NOT part of `LaunchParams`,
/// so a warm process spawned without the member repos would be reused by the
/// send rather than respawned, and the agent would silently lack them.
function allowedDirsForNewConversation(
  state: StoreState,
  target: { projectId?: UUID; workspaceId?: UUID },
): string[] {
  if (target.projectId) {
    const project = state.projects.find((p) => p.id === target.projectId);
    return project ? [project.path] : [];
  }
  const ws = state.workspaces.find((w) => w.id === target.workspaceId);
  if (!ws) return [];
  const dirs = [ws.rootPath];
  for (const pid of ws.projectIds) {
    const proj = state.projects.find((p) => p.id === pid);
    if (proj) dirs.push(proj.path);
  }
  return dirs;
}

export const useStore = create<StoreState>((set, get) => ({
  projects: [],
  workspaces: [],
  colosseums: [],
  settings: { ...DEFAULT_SETTINGS },
  selectedConversationId: null,
  conversationTabs: [],
  splitConversationId: null,
  poppedOutConversationIds: [],
  focusedProjectId: null,
  focusedWorkspaceId: null,
  ...uiSliceInitialState,
  showHiddenConversations: false,
  pendingFinderQuery: '',
  conversationDrafts: {},
  conversationAttachments: {},
  backendHealth: {},
  installedReviewers: {},
  capabilities: null,
  marketplaceSkills: null,
  mcpCatalog: null,
  ollamaServerStatus: 'unknown',
  welcomeFocusToken: 0,
  lastSelectedAt: {},
  gitStatusByConv: {},
  projectIsGitRepo: {},
  documentRevisions: {},
  versionRestoreToken: 0,
  storeLoaded: false,
  ...createUiSlice<StoreState>(set, get),

  async init() {
    let state: Awaited<ReturnType<typeof window.overcli.invoke<'store:load'>>>;
    try {
      state = await window.overcli.invoke('store:load');
    } catch (err) {
      // A load that never resolves would otherwise leave the app on a blank
      // pane forever, since the empty-state screens now wait on this flag.
      // An unreadable store IS an empty one as far as the UI goes.
      set({ storeLoaded: true });
      throw err;
    }
    // Restore the non-conversation part of the last view (detail mode, focused
    // project/workspace) so a renderer reload — e.g. after a long macOS sleep
    // discards and reloads the render process — lands the user back where they
    // were instead of resetting to the default conversation view. The sibling
    // stores (flow run, orchestration) are restored just below.
    //
    // This `set` comes FIRST, before any of the reconcile/probe work below.
    // Everything the first paint needs is already in the persisted store, so
    // making the window wait on symlink reconciliation, git probes and CLI
    // health spawns only bought a blank app for several seconds on startup.
    const view = state.view;
    set({
      storeLoaded: true,
      projects: state.projects,
      workspaces: state.workspaces,
      colosseums: state.colosseums,
      settings: state.settings,
      lastInit: state.lastInit,
      selectedConversationId: state.selectedConversationId ?? null,
      // Reopening the app is touching what you had open. Without this the
      // restored conversation carries no selection stamp, so the sidebar's
      // Active section ranks it by whenever you last typed in it and the
      // thing on screen isn't at the top. (The restored flow run gets the
      // same treatment via setActiveRun, just below.)
      lastSelectedAt: state.selectedConversationId
        ? { [state.selectedConversationId]: Date.now() }
        : {},
      detailMode: (view?.detailMode as DetailMode) ?? 'conversation',
      focusedProjectId: view?.focusedProjectId ?? null,
      focusedWorkspaceId: view?.focusedWorkspaceId ?? null,
      // Editor tabs come back per scope. `useFileScope` hydrates the live
      // `tabs` for whichever scope this view resolves to, right after the
      // fields above land.
      fileTabsByScope: hydrateFileTabs(state.fileTabs),
      ...restoreConversationTabs(state),
    });
    // A reloaded main window may have conversations already out in windows
    // of their own; it must show their placeholders, not a second composer.
    void window.overcli
      .invoke('conversation:poppedOutList')
      .then((ids) => set({ poppedOutConversationIds: ids }))
      .catch(() => {});

    // The restored conversation's transcript is the one thing the user is
    // actually looking at, so it goes out before every other startup chore.
    // Reading it costs ~70ms; it used to land last, behind ~200 git
    // subprocesses and a round of CLI health spawns, which is what made
    // opening the app sit on "Loading history…" for seconds.
    //
    // One exception: a workspace coordinator's cwd is its
    // `coordinatorRootPath`, which the reconcile below can still backfill or
    // move. Loading that one early would read the wrong (or no) transcript,
    // so it waits for its root — see the matching call after the reconcile.
    const selectedId = state.selectedConversationId ?? null;
    const selectedIsCoordinator =
      !!selectedId &&
      state.workspaces.some((ws) =>
        (ws.conversations ?? []).some(
          (c) => c.id === selectedId && !!c.workspaceAgentMemberIds?.length,
        ),
      );
    // Warming the restored conversation is the difference between the first
    // message of a session paying for CLI boot, MCP registration and session
    // resume and paying for none of it. `setDraft` only warms once a draft
    // reaches PREWARM_MIN_CHARS, which covers a paragraph but not a short
    // first message — "you there?" trips the threshold two keystrokes before
    // Enter, so the spawn happened after the send either way. The process is
    // reaped if it goes unused, so the cost of being wrong is one idle CLI.
    //
    // Only conversations with an explicit backend qualify: health has not
    // been probed at this point, so letting `pickDefaultBackend` guess here
    // could spawn a CLI that isn't installed.
    const warmSelected = () => {
      if (!selectedId) return;
      const conv = findConversation(get(), selectedId);
      if (!conv?.primaryBackend) return;
      if (prewarmed.has(selectedId)) return;
      markPrewarmed(selectedId);
      get().prewarmConversation(selectedId);
    };

    if (selectedId && !selectedIsCoordinator) {
      void get().loadHistoryIfNeeded(selectedId);
      warmSelected();
    }

    if (view?.activeRunId) {
      const { useFlowsStore } = await import('./flowsStore');
      useFlowsStore.getState().setActiveRun(view.activeRunId);
    }
    if (view?.activeOrchestrationId || view?.orchestrator) {
      const { useOrchestratorStore } = await import('./orchestratorStore');
      if (view.activeOrchestrationId) {
        useOrchestratorStore.getState().setActiveOrchestration(view.activeOrchestrationId);
      }
      // Rehydrate the sticky batch-launch defaults (main-tree vs worktree, its
      // coupled cap, PR-on-finish) so a reload doesn't revert the user's choice
      // to the worktree default.
      if (view.orchestrator) {
        useOrchestratorStore.getState().restoreDefaults(view.orchestrator);
      }
    }

    // Reconcile every workspace's symlink root: backfills `rootPath` for
    // workspaces saved before this existed, and refreshes the symlink set
    // when a member project has been added/removed/renamed since launch.
    // Workspaces reconcile in parallel — each is an independent tree, and
    // done one at a time the coordinator round trips added up to a visible
    // stall (every coordinator ever created is reconciled on every launch).
    let workspacesChanged = false;
    const workspaces: Workspace[] = await Promise.all(
      state.workspaces.map(async (ws) => {
        const rootPath = await ensureWorkspaceRoot(state.projects, ws.id, ws.projectIds);
        // Backfill coordinator symlink roots for agents saved before the
        // per-coordinator root existed. Without this, existing workspace
        // agents keep writing via workspace-level symlinks into the main
        // tree. We also reconcile links in case a member's worktree moved.
        let convsChanged = false;
        const reconciledConvs: Conversation[] = await Promise.all(
          (ws.conversations ?? []).map(async (conv) => {
            const memberIds = conv.workspaceAgentMemberIds;
            if (!memberIds?.length) return conv;
            const members = collectCoordinatorMembers(state.projects, memberIds);
            if (members.length === 0) return conv;
            const res = await window.overcli.invoke('workspace:ensureCoordinatorSymlinkRoot', {
              coordinatorId: conv.id,
              members,
            });
            if (res.ok && res.rootPath !== conv.coordinatorRootPath) {
              convsChanged = true;
              return { ...conv, coordinatorRootPath: res.rootPath };
            }
            return conv;
          }),
        );
        const nextWs: Workspace = { ...ws };
        if (convsChanged) nextWs.conversations = reconciledConvs;
        if (rootPath && rootPath !== ws.rootPath) nextWs.rootPath = rootPath;
        if (convsChanged || (rootPath && rootPath !== ws.rootPath)) {
          workspacesChanged = true;
          return nextWs;
        }
        return ws;
      }),
    );
    if (workspacesChanged) {
      set({ workspaces });
      await get().saveWorkspaces();
    }
    if (selectedId && selectedIsCoordinator) {
      void get().loadHistoryIfNeeded(selectedId);
      // Same warm as above, held until here for the same reason the history
      // load is: a coordinator's cwd is the root the reconcile just settled.
      warmSelected();
    }

    get().refreshEverydayRoots();
    void get().syncProjectMarkers();
    // Not awaited: nothing later in `init` reads backend health, and probing
    // means spawning every CLI (`--version`, then an auth check) — up to a
    // second of startup that used to sit in front of the conversation load.
    void get().refreshBackendHealth();
    void get().refreshInstalledReviewers();
    void get().refreshCapabilities();
    void get().refreshMarketplaceSkills();
    void get().refreshMcpCatalog();
    for (const p of state.projects) void get().refreshProjectGitStatus(p.id);
    // Seed Ollama server status once at startup so the conversation
    // banner can tell on first paint whether the local server is up.
    // Live updates flow through `ingestMainEvent` after this.
    void window.overcli
      .invoke('ollama:serverStatus')
      .then((res) => set({ ollamaServerStatus: res.status }))
      .catch(() => {});
  },

  selectConversation(id) {
    // Skip the project's lastOpenedAt bump when the owning project
    // already has *any* active conv (running or recently-active) — its
    // sort position is already pinned by that conv, so re-selecting
    // shouldn't shuffle the Projects list. We only bump when the
    // project would otherwise be dormant, e.g. the user dug into it
    // from "More projects" and we want it to surface.
    const before = get();
    const owningProject = id ? findOwnerProject(before, id) : null;
    const projectAlreadyActive = owningProject
      ? owningProject.conversations.some(
          (c) => !c.hidden && isActiveConversation(c, !!getRunner(c.id)?.isRunning),
        )
      : false;
    const bumpProject = !!id && !!owningProject && !projectAlreadyActive;
    // Opening a conversation counts as touching it. Without this,
    // `lastActiveAt` only ever moved when a turn streamed, so a conversation
    // you read regularly but never sent to still looked abandoned — and
    // Settings → Conversations would offer it for deletion dated by its
    // *creation*. Throttled to an hour: staleness is measured in days, so
    // finer granularity would only buy extra writes on every click.
    const touched = id ? findConversation(before, id) : null;
    const bumpActive =
      !!touched && Date.now() - (touched.lastActiveAt ?? 0) > 60 * 60 * 1000;
    set((s) => ({
      selectedConversationId: id,
      conversationTabs: id ? openTab(s.conversationTabs, id, currentTabKey()) : s.conversationTabs,
      // Picking the conversation that was beside the selected one swaps the
      // two sides rather than showing the same chat twice.
      splitConversationId:
        id && id === s.splitConversationId ? s.selectedConversationId : s.splitConversationId,
      detailMode: id ? 'conversation' : s.detailMode,
      focusedProjectId: id ? null : s.focusedProjectId,
      focusedWorkspaceId: id ? null : s.focusedWorkspaceId,
      // The explorer root is global state but it describes ONE conversation's
      // folder, so leaving it set across a switch showed the previous
      // project's files next to the new conversation — clicking a changed
      // file in repo B while an everyday project's documents were open put
      // that project's tree beside it and never swapped out. Cleared on a
      // real switch; re-selecting the same conversation leaves it alone, and
      // Back/Forward restores it directly (see navHistory.applyLocation).
      explorerRootPath: id === s.selectedConversationId ? s.explorerRootPath : null,
      // The editor isn't cleared here any more: `useFileScope` sees the new
      // conversation and swaps in that conversation's own tabs (see
      // ./fileScope.ts), so the files you had open come back when you
      // return instead of being dropped on every switch.
      lastSelectedAt: id ? { ...s.lastSelectedAt, [id]: Date.now() } : s.lastSelectedAt,
      projects: bumpProject
        ? s.projects.map((p) =>
            p.conversations.some((c) => c.id === id) ? { ...p, lastOpenedAt: Date.now() } : p,
          )
        : s.projects,
    }));
    if (bumpActive && id) {
      mutateConversation(set, get, id, (c) => ({ ...c, lastActiveAt: Date.now() }));
    }
    persistSelection(id);
    if (bumpProject || bumpActive) {
      void saveConversationState(get);
    }
    if (id) {
      void get().loadHistoryIfNeeded(id);
      const completedAt = getRunner(id)?.completedAt;
      if (completedAt) scheduleClearCompletion(id, completedAt);
    }
  },

  activateTab(key) {
    const tab = parseTabKey(key);
    if (tab.kind === 'conversation') {
      get().selectConversation(tab.id);
      return;
    }
    useFlowsStore.getState().setActiveRun(tab.id);
    get().setDetailMode('flows');
  },

  closeConversationTab(key) {
    const s = get();
    const active = currentTabKey();
    const next = closeTab(s.conversationTabs, key, active);
    set({
      conversationTabs: next.tabs,
      splitConversationId: s.splitConversationId === key ? null : s.splitConversationId,
    });
    if (next.selected === active) return;
    if (next.selected) {
      get().activateTab(next.selected);
      return;
    }
    // The last tab closed: back to the empty view of whatever it was.
    if (parseTabKey(key).kind === 'run') {
      useFlowsStore.getState().setActiveRun(null);
    } else {
      set({ selectedConversationId: null });
      persistSelection(null);
    }
  },

  closeOtherConversationTabs(key) {
    set({
      conversationTabs: get().conversationTabs.filter((t) => t === key),
      splitConversationId: null,
    });
    if (currentTabKey() !== key) get().activateTab(key);
  },

  closeConversationTabsToRight(key) {
    const s = get();
    const active = currentTabKey();
    const next = closeTabsToRight(s.conversationTabs, key, active);
    if (next.tabs.length === s.conversationTabs.length) return;
    set({
      conversationTabs: next.tabs,
      splitConversationId:
        s.splitConversationId && !next.tabs.includes(s.splitConversationId) ? null : s.splitConversationId,
    });
    if (next.selected && next.selected !== active) get().activateTab(next.selected);
  },

  moveConversationTab(id, before) {
    set((s) => ({ conversationTabs: moveTab(s.conversationTabs, id, before) }));
  },

  cycleConversationTab(step) {
    const active = currentTabKey();
    const next = cycleTab(get().conversationTabs, active, step);
    if (next && next !== active) get().activateTab(next);
  },

  openConversationToSide(id) {
    const s = get();
    if (!s.selectedConversationId) {
      get().selectConversation(id);
      return;
    }
    if (id === s.selectedConversationId) return;
    set((st) => ({
      splitConversationId: id,
      conversationTabs: openTab(st.conversationTabs, id, st.selectedConversationId),
    }));
    void get().loadHistoryIfNeeded(id);
  },

  closeSplit() {
    set({ splitConversationId: null });
  },

  swapSplit() {
    const side = get().splitConversationId;
    if (side) get().selectConversation(side);
  },

  async popOutConversation(id) {
    const res = await window.overcli.invoke('conversation:popOut', { id });
    if (!res.ok) {
      useRunnersStore.getState().patchRunner(id, { errorMessage: res.error });
      return;
    }
    // Its own window now: no point keeping it beside the selection too.
    set((s) => ({
      splitConversationId: s.splitConversationId === id ? null : s.splitConversationId,
      poppedOutConversationIds: s.poppedOutConversationIds.includes(id)
        ? s.poppedOutConversationIds
        : [...s.poppedOutConversationIds, id],
    }));
  },

  popInConversation(id) {
    void window.overcli.invoke('conversation:popIn', { id });
  },

  startNewConversation(projectId) {
    // Show the composer-first WelcomePane for this project instead of
    // materializing an empty conversation. The conversation is created
    // when the user actually sends their first message.
    set((s) => ({
      selectedConversationId: null,
      detailMode: 'conversation',
      focusedProjectId: projectId,
      focusedWorkspaceId: null,
      // A new chat is a blank slate: an explorer opened from some earlier
      // conversation is not part of it. See selectConversation.
      explorerRootPath: null,
      welcomeFocusToken: s.welcomeFocusToken + 1,
    }));
    persistSelection(null);
  },

  startNewConversationInWorkspace(workspaceId) {
    set((s) => ({
      selectedConversationId: null,
      detailMode: 'conversation',
      focusedProjectId: null,
      focusedWorkspaceId: workspaceId,
      explorerRootPath: null,
      welcomeFocusToken: s.welcomeFocusToken + 1,
    }));
    persistSelection(null);
  },

  async startNewConversationInScratch() {
    const res = await window.overcli.invoke('fs:ensureScratchFolder');
    if (!res.ok) {
      window.alert(`Couldn't open the scratch folder: ${res.error}`);
      return;
    }
    let scratch = get().projects.find((p) => p.path === res.path);
    if (!scratch) {
      scratch = {
        id: uuid(),
        name: 'Scratch',
        path: res.path,
        conversations: [],
        lastOpenedAt: Date.now(),
      };
      await get().addProject(scratch);
    }
    get().startNewConversation(scratch.id);
  },

  // setDetailMode, openSheet, openFile/setOpenFileMode/closeFile,
  // toggleFileTree and toggleSidebar now live in
  // ./uiSlice.ts and are spread into the store above.

  openExplorer(rootPath) {
    // When a conversation is in context, the user expects Explore to open
    // a file browser alongside the chat — not to swap the whole right
    // side over to the standalone explorer view and lose the
    // conversation. Branch on whether a conversation is selected:
    //   - Conversation view showing → open the explorer in the
    //     conversation's right pane (ConversationPane swaps FileEditorPane
    //     out for ExplorerPane when explorerRootPath is non-null).
    //     detailMode, selectedConversationId, focus IDs all stay put.
    //   - Anywhere else (Flows / Orchestrator / Stats / Local / Welcome) →
    //     switch detailMode to 'explorer' so App.tsx renders the standalone
    //     ExplorerPane full-screen, and clear focus so the sidebar doesn't
    //     lie about what's selected. Gate on detailMode, not just
    //     selectedConversationId: those other views often leave a
    //     conversation selected under the hood, and keying off it alone
    //     made Explore a no-op there (it set the root but never swapped the
    //     visible pane).
    const state = get();
    // Both branches leave the editor alone: the explorer root is its own
    // tab scope, so `useFileScope` parks the conversation's tabs and
    // restores whatever was open in this explorer root last time.
    if (state.detailMode === 'conversation' && state.selectedConversationId) {
      set({ explorerRootPath: rootPath });
      return;
    }
    set({
      detailMode: 'explorer',
      explorerRootPath: rootPath,
      selectedConversationId: null,
      focusedProjectId: null,
      focusedWorkspaceId: null,
    });
    persistSelection(null);
  },

  closeExplorer() {
    // Symmetric counterpart to openExplorer: clears the explorer root and
    // drops 'explorer' detailMode if we'd entered the standalone view.
    // Leaving the in-conversation case untouched (detailMode stays
    // 'conversation') means just the right pane collapses.
    set((s) => ({
      explorerRootPath: null,
      detailMode: s.detailMode === 'explorer' ? 'conversation' : s.detailMode,
    }));
  },

  setDraft(id, text) {
    set((s) => ({ conversationDrafts: { ...s.conversationDrafts, [id]: text } }));
    // Empty → non-empty is the earliest honest signal that a turn is coming.
    // Warming here hides CLI boot, MCP registration and session resume behind
    // the seconds the user spends typing. Synthetic draft keys (flow hijack,
    // `__`-prefixed panes) are not conversations. Delayed past the first
    // couple keystrokes, and capped by `markPrewarmed`, so a whole fleet of
    // idle drafts doesn't spawn a CLI process each.
    if (text.length < PREWARM_MIN_CHARS) return;
    // The start page is the exception to the `__`-prefix rule: it has no
    // conversation to warm, so it registers the one it is about to create and
    // we warm that id instead. See `setPendingNewConversation`.
    const pending =
      pendingNewConversation?.draftKey === id ? pendingNewConversation : null;
    if (!pending && (id.startsWith('__') || id.includes(':'))) return;
    const warmId = pending ? pending.conversationId : id;
    if (prewarmed.has(warmId)) return;
    markPrewarmed(warmId);
    if (pending) get().prewarmNewConversation();
    else get().prewarmConversation(warmId);
  },

  addAttachment(key, attachment) {
    set((s) => ({
      conversationAttachments: {
        ...s.conversationAttachments,
        [key]: [...(s.conversationAttachments[key] ?? []), attachment],
      },
    }));
  },

  removeAttachment(key, attachmentId) {
    set((s) => ({
      conversationAttachments: {
        ...s.conversationAttachments,
        [key]: (s.conversationAttachments[key] ?? []).filter((a) => a.id !== attachmentId),
      },
    }));
  },

  clearAttachments(key) {
    set((s) => {
      const next = { ...s.conversationAttachments };
      delete next[key];
      return { conversationAttachments: next };
    });
  },

  async saveProjects() {
    if (popoutConversationId) return syncFromConversationWindow(get);
    await coalescedSave('projects', () =>
      window.overcli.invoke('store:saveProjects', get().projects),
    );
  },
  async saveWorkspaces() {
    if (popoutConversationId) return syncFromConversationWindow(get);
    await coalescedSave('workspaces', () =>
      window.overcli.invoke('store:saveWorkspaces', get().workspaces),
    );
  },
  async saveColosseums() {
    if (isPopoutWindow) return;
    await window.overcli.invoke('store:saveColosseums', get().colosseums);
  },
  async saveSettings(next) {
    const prev = get().settings;
    set({ settings: next });
    // A popped-out window holds a copy of the settings, not the app's; the
    // main window's next save would write its own copy straight back.
    if (isPopoutWindow) return;
    await window.overcli.invoke('store:saveSettings', next);
    // Only re-probe when something that can change a backend's health
    // actually moved. Health probing executes every installed CLI, and this
    // action is how the app persists things like pane widths, theme and
    // toggles — so dragging a divider used to end in a round of CLI spawns
    // (and the reviewer list re-probing all of them again). That's the
    // stutter you'd see on pointer-up.
    if (!backendSettingsChanged(prev, next)) return;
    await get().refreshBackendHealth();
    await get().refreshInstalledReviewers();
  },

  async togglePinnedWork(key) {
    const { settings } = get();
    await get().saveSettings({ ...settings, pinnedWork: togglePinned(settings.pinnedWork ?? [], key) });
  },

  async toggleFlowStar(flow) {
    const key = flowStarKey(flow);
    const current = get().settings.starredFlows ?? [];
    const next = current.includes(key)
      ? current.filter((k) => k !== key)
      : [...current, key];
    await get().saveSettings({ ...get().settings, starredFlows: next });
  },

  async addProject(project) {
    set((s) => ({ projects: [...s.projects, project] }));
    get().refreshEverydayRoots();
    // A folder that already carries a marker is an everyday project the
    // moment it is added, even on a machine that has never seen it.
    void get().syncProjectMarkers();
    await get().saveProjects();
    void get().refreshProjectGitStatus(project.id);
  },

  async renameProject(id, name) {
    set((s) => ({
      projects: s.projects.map((p) => (p.id === id ? { ...p, name } : p)),
    }));
    await get().saveProjects();
  },

  async removeProject(id) {
    const state = get();
    const project = state.projects.find((p) => p.id === id);
    if (!project) return;

    const removedConversationIds = new Set(project.conversations.map((c) => c.id));
    const impactedWorkspaces = state.workspaces.filter((w) => w.projectIds.includes(id));
    const deletedWorkspaceIds = new Set(
      impactedWorkspaces
        .filter((w) => w.projectIds.filter((pid) => pid !== id).length === 0)
        .map((w) => w.id),
    );

    const allRunners = getAllRunners();
    const runningIds = new Set<UUID>();
    for (const conv of project.conversations) {
      if (allRunners[conv.id]?.isRunning) runningIds.add(conv.id);
    }
    for (const ws of impactedWorkspaces) {
      for (const conv of ws.conversations ?? []) {
        const touchesProject =
          deletedWorkspaceIds.has(ws.id) ||
          conv.workspaceAgentMemberIds?.some((memberId) => removedConversationIds.has(memberId));
        if (touchesProject && allRunners[conv.id]?.isRunning) runningIds.add(conv.id);
      }
    }
    for (const convId of runningIds) {
      await get().stop(convId);
    }

    for (const colosseum of state.colosseums.filter((c) => c.projectId === id)) {
      await get().removeColosseum(colosseum.id);
    }

    const remainingProject = get().projects.find((p) => p.id === id);
    for (const conv of [...(remainingProject?.conversations ?? [])]) {
      if (isAgentConversation(conv)) await get().removeAgent(conv.id);
      else await get().removeConversation(conv.id);
    }

    for (const ws of impactedWorkspaces.filter((w) => deletedWorkspaceIds.has(w.id))) {
      for (const conv of [...(ws.conversations ?? [])]) {
        if (isAgentConversation(conv)) await get().removeAgent(conv.id);
        else await get().removeConversation(conv.id);
      }
    }
    for (const ws of impactedWorkspaces.filter((w) => deletedWorkspaceIds.has(w.id))) {
      const res = await window.overcli.invoke('workspace:removeSymlinkRoot', ws.id);
      if (!res.ok)
        logToMain('warn', 'renderer.removeWorkspaceRoot', `Failed to remove workspace root for ${ws.name}: ${res.error}`);
    }

    const current = get();
    const remainingProjects = current.projects.filter((p) => p.id !== id);
    const nextWorkspaces: Workspace[] = [];
    for (const ws of current.workspaces) {
      const nextProjectIds = ws.projectIds.filter((pid) => pid !== id);
      if (nextProjectIds.length === 0) continue;

      const nextConversations = (ws.conversations ?? []).flatMap((conv) => {
        const memberIds = conv.workspaceAgentMemberIds;
        if (!memberIds?.length) return [conv];
        const filtered = memberIds.filter((memberId) => !removedConversationIds.has(memberId));
        if (filtered.length === 0) return [];
        if (filtered.length === memberIds.length) return [conv];
        return [{ ...conv, workspaceAgentMemberIds: filtered }];
      });

      let rootPath = ws.rootPath;
      if (ws.projectIds.includes(id)) {
        rootPath =
          (await ensureWorkspaceRoot(remainingProjects, ws.id, nextProjectIds)) ?? rootPath;
      }

      nextWorkspaces.push({
        ...ws,
        projectIds: nextProjectIds,
        conversations: nextConversations,
        rootPath,
      });
    }

    set((s) => {
      const nextGitRepo = { ...s.projectIsGitRepo };
      delete nextGitRepo[id];
      return {
        projects: s.projects.filter((p) => p.id !== id),
        workspaces: nextWorkspaces,
        projectIsGitRepo: nextGitRepo,
        focusedProjectId: s.focusedProjectId === id ? null : s.focusedProjectId,
        focusedWorkspaceId:
          s.focusedWorkspaceId && !nextWorkspaces.some((w) => w.id === s.focusedWorkspaceId)
            ? null
            : s.focusedWorkspaceId,
      };
    });
    await get().saveProjects();
    await get().saveWorkspaces();
    get().refreshEverydayRoots();
  },

  async removeWorkspace(id) {
    const workspace = get().workspaces.find((w) => w.id === id);
    if (!workspace) return;

    const allRunners = getAllRunners();
    const runningIds = (workspace.conversations ?? [])
      .filter((conv) => allRunners[conv.id]?.isRunning)
      .map((conv) => conv.id);
    for (const convId of runningIds) {
      await get().stop(convId);
    }

    for (const conv of [...(workspace.conversations ?? [])]) {
      if (isAgentConversation(conv)) await get().removeAgent(conv.id);
      else await get().removeConversation(conv.id);
    }

    const res = await window.overcli.invoke('workspace:removeSymlinkRoot', id);
    if (!res.ok) {
      logToMain('warn', 'renderer.removeWorkspaceRoot', `Failed to remove workspace root for ${workspace.name}: ${res.error}`);
    }

    set((s) => ({
      workspaces: s.workspaces.filter((w) => w.id !== id),
      focusedWorkspaceId: s.focusedWorkspaceId === id ? null : s.focusedWorkspaceId,
    }));
    await get().saveWorkspaces();
  },

  async pickProject() {
    const paths = await window.overcli.invoke('fs:pickDirectory');
    if (!paths || paths.length === 0) return;
    const existing = new Set(get().projects.map((p) => p.path));
    const fresh = paths.filter((p) => !existing.has(p));
    if (fresh.length === 0) {
      // Already here, so opening it means going to it.
      const known = get().projects.find((p) => p.path === paths[0]);
      if (known) get().startNewConversation(known.id);
      return;
    }
    // "Open a folder" never asks what kind of folder it is; it looks. One
    // folder that holds several repos is the moment a workspace explains
    // itself, so ask before adding it as a single project nobody can commit
    // in. A folder of documents is added, then offered the documents view.
    const kind =
      fresh.length === 1
        ? await window.overcli
            .invoke('fs:inspectFolder', { path: fresh[0] })
            .catch(() => ({ kind: 'other' as const }))
        : { kind: 'other' as const };
    if (kind.kind === 'repos') {
      get().openSheet({ type: 'folderOfRepos', parentPath: fresh[0], repoPaths: kind.repoPaths });
      return;
    }
    const added: Project[] = fresh.map((p) => ({
      id: uuid(),
      name: pathBasename(p) || 'Project',
      path: p,
      conversations: [],
      lastOpenedAt: Date.now(),
    }));
    for (const project of added) {
      await get().addProject(project);
    }
    get().startNewConversation(added[added.length - 1].id);
    if (kind.kind === 'documents') {
      get().openSheet({ type: 'everydayConversion', projectId: added[0].id, suggested: true });
    }
  },

  async addFolderOfRepos(parentPath, repoPaths, as) {
    const toAdd = as === 'folder' ? [parentPath] : repoPaths;
    const ids: UUID[] = [];
    for (const p of toAdd) {
      const existing = get().projects.find((proj) => proj.path === p);
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      const project: Project = {
        id: uuid(),
        name: pathBasename(p) || 'Project',
        path: p,
        conversations: [],
        lastOpenedAt: Date.now(),
      };
      await get().addProject(project);
      ids.push(project.id);
    }
    if (ids.length === 0) return;
    if (as === 'workspace' && ids.length >= 2) {
      const same = get().workspaces.find(
        (w) => w.projectIds.length === ids.length && ids.every((id) => w.projectIds.includes(id)),
      );
      const ws = same ?? (await get().newWorkspace(pathBasename(parentPath) || 'Workspace', ids));
      if (ws) {
        get().startNewConversationInWorkspace(ws.id);
        return;
      }
    }
    get().startNewConversation(ids[ids.length - 1]);
  },

  async openWorkspaceWith(projectIds, draft) {
    const ids = Array.from(new Set(projectIds));
    if (ids.length < 2) return null;
    const same = (w: Workspace) =>
      w.projectIds.length === ids.length && ids.every((id) => w.projectIds.includes(id));
    let ws = get().workspaces.find(same) ?? null;
    if (!ws) {
      const names = ids
        .map((id) => get().projects.find((p) => p.id === id)?.name)
        .filter((n): n is string => !!n);
      ws = await get().newWorkspace(suggestWorkspaceName(names) || 'Workspace', ids);
    }
    if (!ws) return null;
    get().startNewConversationInWorkspace(ws.id);
    if (draft) get().setDraft('__welcome__', draft);
    return ws;
  },

  async protectProject(projectId) {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) {
      return { ok: false as const, reason: 'no-folder' as const, error: 'Project not found.' };
    }
    const res = await window.overcli.invoke('git:initRepo', { projectPath: project.path });
    if (res.ok) await get().refreshProjectGitStatus(projectId);
    return res;
  },

  async createEverydayProject(title, goal) {
    const res = await window.overcli.invoke('fs:createEverydayProject', { title, goal });
    if (!res.ok) return res;
    const project: Project = {
      id: uuid(),
      name: title.trim() || pathBasename(res.path),
      path: res.path,
      conversations: [],
      lastOpenedAt: Date.now(),
      everyday: true,
    };
    await get().addProject(project);
    get().startNewConversation(project.id);
    return res;
  },

  /// The other way into an everyday project: a folder someone already has,
  /// rather than one Overcli scaffolded. Three steps, in this order —
  /// history, marker, flag.
  ///
  /// History first because undo is what makes the everyday framing honest:
  /// the whole pitch is "try it, you can put anything back", and relabelling
  /// a folder that has no history would make that promise to someone who
  /// cannot keep it. `initRepo` refuses very large folders, so this can
  /// legitimately fail — in which case nothing is relabelled.
  async convertToEverydayProject(projectId) {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) return { ok: false as const, error: 'Project not found.' };
    // A folder already under history — including one nested inside a bigger
    // repo, which `initRepo` rightly refuses to init — needs no init.
    if (get().projectIsGitRepo[projectId] !== true) {
      const init = await get().protectProject(projectId);
      if (!init.ok) return init;
    }
    const marked = await window.overcli.invoke('fs:setEverydayMarker', {
      projectPath: project.path,
      everyday: true,
    });
    if (!marked.ok) return marked;
    set((s) => ({
      projects: s.projects.map((p) => (p.id === projectId ? { ...p, everyday: true } : p)),
    }));
    await get().saveProjects();
    get().refreshEverydayRoots();
    return { ok: true as const };
  },

  /// Undo the relabel, and only the relabel. The history stays: it is the
  /// user's undo timeline by the time they change their mind, and throwing
  /// it away is a separate, separately-confirmed decision (`git:removeHistory`,
  /// from the versions sheet).
  ///
  /// `everyday: false` rather than deleting the key, because
  /// `syncProjectMarkers` back-fills a marker for any project still flagged
  /// `true` — an undefined flag would simply be re-marked on next load.
  async revertEverydayProject(projectId) {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) return { ok: false as const, error: 'Project not found.' };
    const cleared = await window.overcli.invoke('fs:setEverydayMarker', {
      projectPath: project.path,
      everyday: false,
    });
    if (!cleared.ok) return cleared;
    set((s) => ({
      projects: s.projects.map((p) => (p.id === projectId ? { ...p, everyday: false } : p)),
    }));
    await get().saveProjects();
    get().refreshEverydayRoots();
    return { ok: true as const };
  },

  async newConversation(projectId) {
    const preferred = pickDefaultBackend(get().settings, get().backendHealth);
    const project = get().projects.find((p) => p.id === projectId);
    const conv: Conversation = {
      // Adopts the id the start page already warmed a process against, when
      // there is one — that is what lets the first turn skip CLI boot.
      id: takeWarmedConversationId({ projectId }) ?? uuid(),
      name: 'New conversation',
      nameSource: 'auto',
      createdAt: Date.now(),
      totalCostUSD: 0,
      turnCount: 0,
      currentModel: '',
      permissionMode: startingPermissionMode(get().settings, preferred),
      primaryBackend: preferred,
    };
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId
          ? { ...p, conversations: [...p.conversations, conv], lastOpenedAt: Date.now() }
          : p,
      ),
    }));
    // Deliberately NOT awaited. `coalescedSave` resolves on a 250ms timer, so
    // awaiting it inserted a quarter second of dead time between "user hit
    // enter" and the send going out — for a write nothing downstream reads.
    // In-memory state is already correct, and the coalescer folds this into
    // whatever save is in flight rather than dropping it.
    void get().saveProjects();
    get().selectConversation(conv.id);
    // Stamp the branch AFTER the pane has switched. This used to run first,
    // and awaited `git:commitStatus` — four git subprocesses plus a
    // line-count read of every untracked file — for the one string it wanted.
    // On a cold repo that was the whole 1-2s gap between hitting enter and
    // the conversation appearing. `baseBranch` only feeds the header's
    // drift warning, which nothing renders on the first frame, so it lands a
    // moment later on a conversation that is already open.
    if (project?.path) void get().captureBaseBranch(conv.id, project.path);
    return conv;
  },

  async captureBaseBranch(conversationId, cwd) {
    try {
      const res = await window.overcli.invoke('git:currentBranch', { cwd });
      if (!res.isRepo || !res.branch) return;
      // Only ever fills a blank. A conversation that already knows its base
      // branch — an agent on its own worktree, or a re-entrant call — must
      // not be re-stamped with whatever the project happens to be on now.
      mutateConversation(set, get, conversationId, (c) =>
        c.baseBranch ? c : { ...c, baseBranch: res.branch },
      );
      void get().saveProjects();
    } catch {
      /* best effort: a non-git project just leaves baseBranch undefined */
    }
  },

  async captureWorkBranch(conversationId) {
    const where = workBranchCheckout(get(), conversationId);
    const started = turnStartBranch.get(conversationId);
    turnStartBranch.delete(conversationId);
    if (!where) return;
    try {
      const res = await window.overcli.invoke('git:currentBranch', { cwd: where.cwd });
      if (!res.isRepo || !res.branch) return;
      const conv = findConversation(get(), conversationId);
      if (!conv) return;
      const workBranch = workBranchAfterTurn(
        conv,
        res.branch,
        where.shared ? { turnStartedOn: started ? await started : null } : undefined,
      );
      if (workBranch === conv.workBranch) return;
      mutateConversation(set, get, conversationId, (c) => ({ ...c, workBranch }));
      // The full save, not a patch: clearing the field sends `undefined`,
      // which a patch over IPC would drop. Rare — only on a branch switch.
      void saveConversationState(get);
    } catch {
      /* best effort: the chat keeps whatever branch it had */
    }
  },

  async newConversationInWorktree(args) {
    // The worktree already exists and belongs to someone else (a flow
    // run) — we only build the conversation row that points at it, so
    // `cwd = conv.worktreePath` (see refreshGitStatus / the runner turn
    // args) lands every turn in that tree. `adoptedWorktree` is what
    // keeps `removeAgent` from deleting it later.
    const project = get().projects.find((p) => isSamePath(p.path, args.projectPath));
    if (!project) return null;
    const conv: Conversation = {
      id: uuid(),
      name: args.name,
      createdAt: Date.now(),
      totalCostUSD: 0,
      turnCount: 0,
      currentModel: '',
      permissionMode: startingPermissionMode(get().settings, pickDefaultBackend(get().settings, get().backendHealth)),
      primaryBackend: pickDefaultBackend(get().settings, get().backendHealth),
      worktreePath: args.worktreePath,
      branchName: args.branchName,
      baseBranch: args.baseBranch,
      adoptedWorktree: true,
    };
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === project.id
          ? { ...p, conversations: [...p.conversations, conv], lastOpenedAt: Date.now() }
          : p,
      ),
    }));
    // Not awaited, for the reason spelled out in `newConversation`.
    void get().saveProjects();
    get().selectConversation(conv.id);
    return conv;
  },

  async newConversationInWorkspaceWorktrees(args) {
    const ws = get().workspaces.find((w) => isSamePath(w.rootPath, args.workspaceRootPath));
    if (!ws) return null;
    const conv: Conversation = {
      id: uuid(),
      name: args.name,
      createdAt: Date.now(),
      totalCostUSD: 0,
      turnCount: 0,
      currentModel: '',
      permissionMode: startingPermissionMode(get().settings, pickDefaultBackend(get().settings, get().backendHealth)),
      primaryBackend: pickDefaultBackend(get().settings, get().backendHealth),
      // The run's root, not one minted for this chat: archiving a coordinator
      // removes the root named by ITS OWN id, so this one is never touched.
      coordinatorRootPath: args.coordinatorRootPath,
      adoptedWorkspaceWorktrees: args.worktrees,
      branchName: args.branchName,
      baseBranch: args.baseBranch,
    };
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === ws.id ? { ...w, conversations: [...(w.conversations ?? []), conv] } : w,
      ),
    }));
    // Not awaited, for the reason spelled out in `newConversation`.
    void get().saveWorkspaces();
    get().selectConversation(conv.id);
    return conv;
  },

  async newWorkspace(name, projectIds, instructions) {
    if (!name.trim() || projectIds.length === 0) return null;
    const id = uuid();
    const trimmed = instructions?.trim() || undefined;
    const rootPath = await ensureWorkspaceRoot(get().projects, id, projectIds, trimmed);
    if (!rootPath) return null;
    const ws: Workspace = {
      id,
      name: name.trim(),
      projectIds,
      rootPath,
      conversations: [],
      createdAt: Date.now(),
      instructions: trimmed,
    };
    set((s) => ({ workspaces: [...s.workspaces, ws] }));
    await get().saveWorkspaces();
    return ws;
  },

  /// Rename a workspace. The root folder is keyed by id, so this is a label
  /// change only and nothing moves on disk.
  async renameWorkspace(workspaceId, name) {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return false;
    if (ws.name === trimmed) return true;
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === workspaceId ? { ...w, name: trimmed } : w)),
    }));
    await get().saveWorkspaces();
    return true;
  },

  /// Replace a workspace's member project list. Rebuilds the symlink root
  /// so the new set of project links is materialized on disk before we
  /// persist. Existing agents/conversations inside the workspace are kept
  /// as-is — their worktrees already live under each project's own repo,
  /// so dropping a project here doesn't orphan any state.
  async updateWorkspaceProjects(workspaceId, projectIds) {
    if (projectIds.length === 0) return false;
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return false;
    const rootPath = await ensureWorkspaceRoot(
      get().projects,
      workspaceId,
      projectIds,
      ws.instructions,
    );
    if (!rootPath) return false;

    // Compute the project-list diff so we can queue an in-band notice for
    // each running conversation in the workspace. The MD files have been
    // rewritten by ensureWorkspaceRoot, but live CLI subprocesses already
    // read them at session start and won't re-read mid-session.
    const oldIds = new Set(ws.projectIds);
    const newIds = new Set(projectIds);
    const projectsById = new Map(get().projects.map((p) => [p.id, p]));
    const added = projectIds
      .filter((id) => !oldIds.has(id))
      .map((id) => projectsById.get(id))
      .filter((p): p is NonNullable<typeof p> => !!p);
    const removed = ws.projectIds
      .filter((id) => !newIds.has(id))
      .map((id) => projectsById.get(id))
      .filter((p): p is NonNullable<typeof p> => !!p);
    const notice = added.length || removed.length
      ? buildWorkspaceUpdateNotice(rootPath, added, removed)
      : null;

    set((s) => ({
      workspaces: s.workspaces.map((w) => {
        if (w.id !== workspaceId) return w;
        const conversations = notice
          ? (w.conversations ?? []).map((c) => ({
              ...c,
              pendingContextUpdate: appendContextNotice(c.pendingContextUpdate, notice),
            }))
          : w.conversations;
        return { ...w, projectIds, rootPath, conversations };
      }),
    }));
    await get().saveWorkspaces();
    return true;
  },

  /// Update a workspace's freeform instructions and re-materialize the
  /// context files so the new text reaches every backend's CLAUDE.md /
  /// AGENTS.md / GEMINI.md on disk. Future turns pick it up automatically
  /// since the CLIs reload their instructions file per invocation.
  async updateWorkspaceInstructions(workspaceId, instructions) {
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return false;
    const trimmed = instructions.trim() || undefined;
    const rootPath = await ensureWorkspaceRoot(
      get().projects,
      workspaceId,
      ws.projectIds,
      trimmed,
    );
    if (!rootPath) return false;
    const instructionsChanged = (ws.instructions ?? '') !== (trimmed ?? '');
    const notice = instructionsChanged
      ? `[Workspace context update]\nThe workspace instructions in CLAUDE.md / AGENTS.md / GEMINI.md at ${rootPath} have been updated. Re-read them before answering subsequent questions.`
      : null;
    set((s) => ({
      workspaces: s.workspaces.map((w) => {
        if (w.id !== workspaceId) return w;
        const conversations = notice
          ? (w.conversations ?? []).map((c) => ({
              ...c,
              pendingContextUpdate: appendContextNotice(c.pendingContextUpdate, notice),
            }))
          : w.conversations;
        return { ...w, instructions: trimmed, rootPath, conversations };
      }),
    }));
    await get().saveWorkspaces();
    return true;
  },

  async newConversationInWorkspace(workspaceId) {
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return null;
    const preferred = pickDefaultBackend(get().settings, get().backendHealth);
    const conv: Conversation = {
      // See `newConversation` — adopts the start page's warmed id.
      id: takeWarmedConversationId({ workspaceId }) ?? uuid(),
      name: 'New conversation',
      nameSource: 'auto',
      createdAt: Date.now(),
      totalCostUSD: 0,
      turnCount: 0,
      currentModel: '',
      permissionMode: startingPermissionMode(get().settings, preferred),
      primaryBackend: preferred,
    };
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === workspaceId
          ? { ...w, conversations: [...(w.conversations ?? []), conv] }
          : w,
      ),
    }));
    // Not awaited, for the reason spelled out in `newConversation`.
    void get().saveWorkspaces();
    get().selectConversation(conv.id);
    return conv;
  },

  async newWorkspaceAgent(args) {
    const state = get();
    const preferred = pickDefaultBackend(state.settings, state.backendHealth);
    const ws = state.workspaces.find((w) => w.id === args.workspaceId);
    if (!ws) return null;
    const name = args.name.trim();
    if (!name) return null;
    const agentSlug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!agentSlug) return null;
    const coordinatorId = uuid();
    const memberIds: UUID[] = [];
    const coordinatorMembers: Array<{ name: string; worktreePath: string }> = [];
    const memberProjects = ws.projectIds
      .map((pid) => state.projects.find((p) => p.id === pid))
      .filter((p): p is NonNullable<typeof p> => !!p);

    // Spawn a git worktree in each member project and create a child
    // agent conversation there. The coordinator itself has no worktree
    // — it's a bookkeeping row that the sidebar renders as the parent
    // and that the user clicks to see the combined review sheet.
    for (let i = 0; i < memberProjects.length; i++) {
      const project = memberProjects[i];
      const projectId = project.id;
      const baseBranch = args.baseBranches[projectId];
      if (!baseBranch) {
        logToMain('warn', 'renderer.worktreeBaseBranch', `No base branch for ${project.name}; skipping.`);
        continue;
      }
      args.onProgress?.(
        `Creating worktree in ${project.name} (${i + 1} of ${memberProjects.length})…`,
      );
      const res = await provisionCoordinatorMember({
        project,
        agentSlug,
        agentName: name,
        baseBranch,
        branchPrefix: state.settings.agentBranchPrefix,
        coordinatorId,
        permissionMode: startingPermissionMode(state.settings, preferred),
        backend: preferred,
      });
      if (!res.ok) {
        logToMain('warn', 'renderer.createWorktree', `Worktree create failed in ${project.name}: ${res.error}`);
        continue;
      }
      const memberConv = res.conversation;
      memberIds.push(memberConv.id);
      coordinatorMembers.push(res.member);
      set((s) => ({
        projects: s.projects.map((p) =>
          p.id === projectId ? { ...p, conversations: [...p.conversations, memberConv] } : p,
        ),
      }));
    }

    if (memberIds.length === 0) {
      return null;
    }

    // Build the coordinator's synthetic cwd: symlinks into each member
    // worktree so agent edits land on the agent branches, not on main.
    args.onProgress?.('Linking coordinator workspace…');
    let coordinatorRootPath: string | undefined;
    const rootRes = await window.overcli.invoke('workspace:ensureCoordinatorSymlinkRoot', {
      coordinatorId,
      members: coordinatorMembers,
    });
    if (rootRes.ok) {
      coordinatorRootPath = rootRes.rootPath;
    } else {
      logToMain('warn', 'renderer.coordinatorRoot', `Coordinator root create failed: ${rootRes.error}`);
    }

    const coordinator: Conversation = {
      id: coordinatorId,
      name,
      createdAt: Date.now(),
      totalCostUSD: 0,
      turnCount: 0,
      currentModel: '',
      permissionMode: startingPermissionMode(state.settings, preferred),
      primaryBackend: preferred,
      workspaceAgentMemberIds: memberIds,
      branchName: `${state.settings.agentBranchPrefix}${agentSlug}`,
      coordinatorRootPath,
      // No coordinator-level baseBranch: each member branches off its
      // own base, stored on the member conversation.
    };
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === args.workspaceId
          ? { ...w, conversations: [...(w.conversations ?? []), coordinator] }
          : w,
      ),
    }));
    await get().saveProjects();
    await get().saveWorkspaces();
    get().selectConversation(coordinatorId);
    return coordinator;
  },

  async applyProjectsToWorkspaceAgents(args) {
    const state = get();
    const ws = state.workspaces.find((w) => w.id === args.workspaceId);
    if (!ws) return { appliedAgents: 0, failures: [] };
    const coordinators = (ws.conversations ?? []).filter(isLiveWorkspaceAgent);
    if (coordinators.length === 0) return { appliedAgents: 0, failures: [] };
    const projectsById = new Map(state.projects.map((p) => [p.id, p]));
    const addedProjects = args.projectIds
      .map((id) => projectsById.get(id))
      .filter((p): p is NonNullable<typeof p> => !!p);
    if (addedProjects.length === 0) return { appliedAgents: 0, failures: [] };

    const backend = pickDefaultBackend(state.settings, state.backendHealth);
    const failures: string[] = [];
    let appliedAgents = 0;

    for (const coordinator of coordinators) {
      // Re-derive the slug the same way newWorkspaceAgent does, so each new
      // member's branch matches the agent's other members.
      const agentSlug = coordinator.name
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (!agentSlug) continue;

      // Projects this coordinator already has a worktree for — skip them so
      // re-applying (or a project that was added twice) is idempotent.
      const existingProjectPaths = new Set<string>();
      for (const memberId of coordinator.workspaceAgentMemberIds ?? []) {
        for (const proj of get().projects) {
          const m = proj.conversations.find((x) => x.id === memberId);
          if (m?.worktreePath) existingProjectPaths.add(proj.path);
        }
      }

      const newMemberIds: UUID[] = [];
      const addedForCoordinator: typeof addedProjects = [];
      for (const project of addedProjects) {
        if (existingProjectPaths.has(project.path)) continue;
        const baseBranch = args.baseBranches[project.id];
        if (!baseBranch) {
          failures.push(`${coordinator.name} · ${project.name}: no base branch selected`);
          continue;
        }
        args.onProgress?.(`Creating worktree in ${project.name} for ${coordinator.name}…`);
        const res = await provisionCoordinatorMember({
          project,
          agentSlug,
          agentName: coordinator.name,
          baseBranch,
          branchPrefix: state.settings.agentBranchPrefix,
          coordinatorId: coordinator.id,
          permissionMode: startingPermissionMode(state.settings, backend),
          backend,
        });
        if (!res.ok) {
          failures.push(`${coordinator.name} · ${project.name}: ${res.error}`);
          continue;
        }
        const memberConv = res.conversation;
        const projectId = project.id;
        set((s) => ({
          projects: s.projects.map((p) =>
            p.id === projectId ? { ...p, conversations: [...p.conversations, memberConv] } : p,
          ),
        }));
        newMemberIds.push(memberConv.id);
        addedForCoordinator.push(project);
      }

      if (newMemberIds.length === 0) continue;

      // Rebuild the coordinator's symlink root over the full member set so
      // the new worktrees show up in its cwd. collectCoordinatorMembers reads
      // the freshly-set project conversations, so it sees the new members.
      const allMemberIds = [...(coordinator.workspaceAgentMemberIds ?? []), ...newMemberIds];
      const members = collectCoordinatorMembers(get().projects, allMemberIds);
      args.onProgress?.(`Linking ${coordinator.name}…`);
      let coordinatorRootPath = coordinator.coordinatorRootPath;
      const rootRes = await window.overcli.invoke('workspace:ensureCoordinatorSymlinkRoot', {
        coordinatorId: coordinator.id,
        members,
      });
      if (rootRes.ok) {
        coordinatorRootPath = rootRes.rootPath;
      } else {
        logToMain('warn', 'renderer.coordinatorRoot', `Coordinator root rebuild failed: ${rootRes.error}`);
        failures.push(`${coordinator.name}: link refresh failed (${rootRes.error})`);
      }

      const notice = buildWorkspaceAgentUpdateNotice(coordinatorRootPath, addedForCoordinator);
      set((s) => ({
        workspaces: s.workspaces.map((w) =>
          w.id === args.workspaceId
            ? {
                ...w,
                conversations: (w.conversations ?? []).map((c) =>
                  c.id === coordinator.id
                    ? {
                        ...c,
                        workspaceAgentMemberIds: allMemberIds,
                        coordinatorRootPath,
                        pendingContextUpdate: appendContextNotice(c.pendingContextUpdate, notice),
                      }
                    : c,
                ),
              }
            : w,
        ),
      }));
      appliedAgents += 1;
    }

    await get().saveProjects();
    await get().saveWorkspaces();
    return { appliedAgents, failures };
  },

  async newWorkspaceDocsAgent(args) {
    const state = get();
    const preferred = pickDefaultBackend(state.settings, state.backendHealth);
    const ws = state.workspaces.find((w) => w.id === args.workspaceId);
    if (!ws) return null;
    const name = args.name.trim();
    const topic = args.topic.trim();
    if (!name || !topic) return null;
    const coordinatorId = uuid();
    const projectNames = ws.projectIds
      .map((pid) => state.projects.find((p) => p.id === pid)?.name)
      .filter((n): n is string => !!n);
    const coordinator: Conversation = {
      id: coordinatorId,
      name: `docs · ${name}`,
      createdAt: Date.now(),
      totalCostUSD: 0,
      turnCount: 0,
      currentModel: '',
      permissionMode: startingPermissionMode(state.settings, preferred),
      primaryBackend: preferred,
      reviewAgent: true,
      reviewAgentKind: 'docs',
    };
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === args.workspaceId
          ? { ...w, conversations: [...(w.conversations ?? []), coordinator] }
          : w,
      ),
    }));
    await get().saveWorkspaces();
    get().selectConversation(coordinatorId);
    void get().send(coordinatorId, buildWorkspaceDocsPrompt({ topic, projectNames }));
    return coordinator;
  },

  async cancelColosseum(id) {
    const colosseum = get().colosseums.find((c) => c.id === id);
    if (!colosseum) return;
    for (const contenderId of colosseum.contenderIds) {
      await get().stop(contenderId);
    }
    set((s) => ({
      colosseums: s.colosseums.map((c) =>
        c.id === id ? { ...c, status: 'cancelled' } : c,
      ),
    }));
    await get().saveColosseums();
  },

  async resolveColosseum(id, winnerId) {
    set((s) => ({
      colosseums: s.colosseums.map((c) =>
        c.id === id ? { ...c, winnerId, status: 'merged' } : c,
      ),
    }));
    await get().saveColosseums();
  },

  async removeColosseum(id) {
    const colosseum = get().colosseums.find((c) => c.id === id);
    if (!colosseum) return;
    for (const contenderId of colosseum.contenderIds) {
      await get().removeAgent(contenderId);
    }
    set((s) => ({
      colosseums: s.colosseums.filter((c) => c.id !== id),
    }));
    await get().saveColosseums();
  },

  async removeConversation(id) {
    // Snapshot before we drop the row so we can clean up sidecar state
    // that lives outside overcli.json (currently just Ollama transcripts).
    const conv = findConversation(get(), id);
    // Release the backend runtime first — once the row is gone there's
    // nothing left in the UI that could reach the process.
    await releaseRuntime(id);
    set((s) => ({
      projects: s.projects.map((p) => ({
        ...p,
        conversations: p.conversations.filter((c) => c.id !== id),
      })),
      workspaces: s.workspaces.map((w) => ({
        ...w,
        conversations: (w.conversations ?? []).filter((c) => c.id !== id),
      })),
      selectedConversationId:
        s.selectedConversationId === id ? null : s.selectedConversationId,
    }));
    await get().saveProjects();
    await get().saveWorkspaces();
    if (conv?.primaryBackend === 'ollama' && conv.sessionId) {
      await window.overcli.invoke('ollama:deleteSession', conv.sessionId);
    }
  },

  async removeAgent(id, opts) {
    const state = get();
    // Resolve the agent conversation and any workspace-member children.
    const hit = findConvWithProjectPath(state, id);
    if (!hit) return { ok: false, error: 'conversation not found' };
    const conv: Conversation = hit.conv;
    const ownerProjectPath = hit.ownerProjectPath;

    const errors: string[] = [];
    const warnings: string[] = [];
    // Workspace-agent coordinator: remove every member's worktree, then
    // the coordinator's own symlink root. The coordinator itself has no
    // worktree, just a bookkeeping row + the synthetic root.
    if (conv.workspaceAgentMemberIds && conv.workspaceAgentMemberIds.length > 0) {
      for (const memberId of conv.workspaceAgentMemberIds) {
        for (const p of state.projects) {
          const m = p.conversations.find((c) => c.id === memberId);
          if (!m) continue;
          if (m.worktreePath && m.branchName) {
            const res = await window.overcli.invoke('git:removeWorktree', {
              projectPath: p.path,
              worktreePath: m.worktreePath,
              branchName: m.branchName,
              ...(opts?.keepUnmergedBranch ? { keepUnmerged: true } : {}),
            });
            if (res.warning) warnings.push(`${p.name}: ${res.warning}`);
            if (!res.ok) {
              // Keep the member row so the tree stays reachable (see the
              // single-agent branch below). It outlives its coordinator and
              // shows up as a normal project conversation, flagged orphaned.
              errors.push(`${p.name}: ${res.error ?? 'worktree removal failed'}`);
              mutateConversation(set, get, memberId, (c) => ({ ...c, orphaned: true }));
              await releaseRuntime(memberId);
              break;
            }
          }
          await get().removeConversation(memberId);
          break;
        }
      }
      await saveConversationState(get);
      await window.overcli.invoke('workspace:removeCoordinatorSymlinkRoot', id);
      await get().removeConversation(id);
      return {
        ok: errors.length === 0,
        error: errors.join('; ') || undefined,
        warning: warnings.join('\n') || undefined,
      };
    }

    // Single-project agent: git worktree remove + drop the conversation.
    // Review agents live on a detached HEAD with no branch, so we pass
    // an empty branchName and let git skip the branch-delete step.
    // Adopted worktrees are the exception (see `ownsWorktree`): the tree
    // belongs to a flow run, which still needs it for Review & merge, so
    // we drop only the conversation row and leave tree and branch alone.
    if (ownsWorktree(conv) && ownerProjectPath) {
      const res = await window.overcli.invoke('git:removeWorktree', {
        projectPath: ownerProjectPath,
        // An empty branch name is how `removeWorktree` is told to skip the
        // branch delete — it's the same path review agents take, since they
        // live on a detached HEAD with no branch to delete.
        branchName: opts?.keepBranch ? '' : (conv.branchName ?? ''),
        ...(opts?.keepUnmergedBranch ? { keepUnmerged: true } : {}),
        worktreePath: conv.worktreePath,
      });
      if (res.warning) warnings.push(res.warning);
      // Removal failed — a locked worktree, a file the OS won't release, a
      // submodule git refuses to blow away. Dropping the row here would
      // strand the tree: nothing else in the app records that path, so no
      // code path could ever reach it again (that leak is why Clean up's
      // orphan group exists). Keep the conversation instead and flag it so
      // the user can see what happened and retry.
      if (!res.ok) {
        mutateConversation(set, get, id, (c) => ({ ...c, orphaned: true }));
        await releaseRuntime(id);
        await saveConversationState(get);
        return {
          ok: false,
          error: res.error ?? 'worktree removal failed',
          warning: warnings.join('\n') || undefined,
        };
      }
    }
    await get().removeConversation(id);
    if (conv.colosseumId) {
      set((s) => {
        const next = s.colosseums.flatMap((c) => {
          if (c.id !== conv!.colosseumId) return [c];
          const contenderIds = c.contenderIds.filter((cid) => cid !== id);
          if (contenderIds.length === 0) return [];
          return [
            {
              ...c,
              contenderIds,
              winnerId: c.winnerId === id ? undefined : c.winnerId,
              status:
                c.winnerId === id && c.status !== 'cancelled'
                  ? 'comparing'
                  : c.status,
            },
          ];
        });
        return { colosseums: next };
      });
      await get().saveColosseums();
    }
    return {
      ok: errors.length === 0,
      error: errors.join('; ') || undefined,
      warning: warnings.join('\n') || undefined,
    };
  },

  async forgetMissingWorktrees(ids) {
    let changed = 0;
    for (const id of ids) {
      const hit = findConvWithProjectPath(get(), id);
      // A coordinator's tree is its members'; each member is checked itself.
      if (!hit?.conv.worktreePath || hit.conv.workspaceAgentMemberIds?.length) continue;
      await releaseRuntime(id);
      mutateConversation(set, get, id, (c) => withoutMissingWorktree(c));
      changed++;
    }
    if (changed > 0) await saveConversationState(get);
    return changed;
  },

  async releaseWorktree(id, opts) {
    const hit = findConvWithProjectPath(get(), id);
    if (!hit?.ownerProjectPath) return { ok: false, error: 'conversation not found' };
    const { conv, ownerProjectPath } = hit;
    // A borrowed tree belongs to the flow run that made it — the run still
    // needs it for Review & merge, so releasing here would break the run to
    // tidy a row that owns nothing. Detaching the row is `removeConversation`.
    if (!ownsWorktree(conv)) {
      return { ok: false, error: 'this conversation does not own a worktree' };
    }
    // A coordinator's disk lives in its members' trees, not its own. Releasing
    // it would leave the members behind and the coordinator pointing at a
    // symlink root with nothing under it.
    if (conv.workspaceAgentMemberIds && conv.workspaceAgentMemberIds.length > 0) {
      return { ok: false, error: 'release a workspace agent from its own review sheet' };
    }
    const keepBranch = opts?.keepUnmergedBranch ? false : (opts?.keepBranch ?? true);
    const res = await window.overcli.invoke('git:releaseWorktree', {
      projectPath: ownerProjectPath,
      worktreePath: conv.worktreePath,
      branchName: conv.branchName ?? null,
      keepBranch,
      ...(opts?.keepUnmergedBranch ? { keepUnmerged: true } : {}),
      sessionId: conv.sessionId,
      ...(opts?.unattended ? { unattended: true, conversationId: id } : {}),
    });
    if (!res.ok) {
      // A `kept:` answer is a deliberate refusal (its chat is running, or it
      // has new changes): the tree is fine and still in use, so leave the row
      // as it is.
      if (res.error?.startsWith('kept:')) return res;
      // Same reasoning as `removeAgent`: a tree we failed to remove must stay
      // reachable, so the row keeps its worktree fields and is flagged.
      mutateConversation(set, get, id, (c) => ({ ...c, orphaned: true }));
      await saveConversationState(get);
      return res;
    }
    // The runtime was spawned in a directory that no longer exists; the next
    // turn has to start in the project checkout.
    await releaseRuntime(id);
    mutateConversation(set, get, id, (c) => {
      const { worktreePath: _wt, orphaned: _or, ...rest } = c;
      // The branch is where the work went. Keep the pointer when the branch
      // survived, drop it when we deleted it so nothing claims a branch that
      // is gone.
      if (keepBranch || res.branchKept) return rest;
      const { branchName: _br, ...noBranch } = rest;
      return noBranch;
    });
    await saveConversationState(get);
    return res;
  },

  async checkoutAgentLocally(id, commitSubject, commitBody) {
    const hit = findConvWithProjectPath(get(), id);
    if (!hit?.ownerProjectPath) {
      return { ok: false, error: 'conversation not found' };
    }
    const { conv, ownerProjectPath } = hit;
    if (!conv.worktreePath || !conv.branchName) {
      return { ok: false, error: 'agent has no worktree to check out' };
    }
    const res = await window.overcli.invoke('git:checkoutAgentLocally', {
      projectPath: ownerProjectPath,
      worktreePath: conv.worktreePath,
      branchName: conv.branchName,
      commitSubject,
      commitBody,
      sessionId: conv.sessionId,
    });
    if (!res.ok) return res;
    // Transfer: drop worktree-specific fields so the conversation shows
    // up as a normal project conversation. `branchName` is preserved
    // (the project repo is now ON that branch) and `checkedOutLocally`
    // is set so a workspace-agent coordinator's review sheet can render
    // a "demoted" card for this member instead of a stuck spinner.
    // `baseBranch` is preserved so the file-diff view can still compare
    // the agent's commits against where they branched from.
    mutateConversation(set, get, id, (c) => {
      const { worktreePath: _wt, orphaned: _or, ...rest } = c;
      return { ...rest, checkedOutLocally: true };
    });
    await saveConversationState(get);
    return res;
  },

  async checkoutWorkspaceLocally(coordinatorId, commitSubject, commitBody) {
    const state = get();
    let coordinator: Conversation | null = null;
    for (const ws of state.workspaces) {
      const match = (ws.conversations ?? []).find((c) => c.id === coordinatorId);
      if (match) {
        coordinator = match;
        break;
      }
    }
    if (!coordinator) {
      return { ok: false, results: [] };
    }
    const memberIds = coordinator.workspaceAgentMemberIds ?? [];
    const results: Array<{
      memberId: UUID;
      projectName: string;
      ok: boolean;
      message?: string;
      error?: string;
    }> = [];
    // Process sequentially so checkout ops in different project repos
    // don't race each other if they ever touch shared state (global git
    // config, credential helper, etc.).
    for (const memberId of memberIds) {
      let projectName = '(unknown project)';
      let member: Conversation | null = null;
      for (const p of get().projects) {
        const m = p.conversations.find((c) => c.id === memberId);
        if (m) {
          member = m;
          projectName = p.name;
          break;
        }
      }
      if (!member) {
        results.push({ memberId, projectName, ok: false, error: 'member not found' });
        continue;
      }
      if (!member.worktreePath || !member.branchName) {
        // Already demoted or never had a worktree — nothing to do, but
        // don't fail the aggregate.
        results.push({ memberId, projectName, ok: true, message: 'already checked out' });
        continue;
      }
      const res = await get().checkoutAgentLocally(memberId, commitSubject, commitBody);
      if (res.ok) {
        results.push({ memberId, projectName, ok: true, message: res.message });
      } else {
        results.push({ memberId, projectName, ok: false, error: res.error });
      }
    }
    const allOk = results.every((r) => r.ok);
    if (allOk) {
      // Demote the coordinator so the workspace review sheet reads as
      // "wrapped up" and the header drops live-agent affordances. Keep
      // the conversation + its members listed so the chat history and
      // per-project branches remain accessible.
      mutateConversation(set, get, coordinatorId, (c) => ({ ...c, checkedOutLocally: true }));
      await saveConversationState(get);
    }
    return { ok: allOk, results };
  },

  async continueWorkspaceLocally(coordinatorId) {
    const state = get();
    let coordinator: Conversation | null = null;
    for (const ws of state.workspaces) {
      const match = (ws.conversations ?? []).find((c) => c.id === coordinatorId);
      if (match) {
        coordinator = match;
        break;
      }
    }
    if (!coordinator) return { ok: false, error: 'coordinator not found' };
    if (!coordinator.checkedOutLocally) {
      return {
        ok: false,
        error: 'coordinator has not been checked out locally — run "Check out all locally" first',
      };
    }
    const memberIds = coordinator.workspaceAgentMemberIds ?? [];
    const projects: Array<{ name: string; projectPath: string; branchName?: string | null }> = [];
    const used = new Set<string>();
    for (const memberId of memberIds) {
      for (const p of state.projects) {
        const m = p.conversations.find((c) => c.id === memberId);
        if (!m) continue;
        let name = p.name;
        let i = 2;
        while (used.has(name)) {
          name = `${p.name}-${i}`;
          i += 1;
        }
        used.add(name);
        projects.push({ name, projectPath: p.path, branchName: m.branchName ?? null });
        break;
      }
    }
    if (projects.length === 0) {
      return { ok: false, error: 'no member projects resolved — nothing to rebind' };
    }
    const res = await window.overcli.invoke('workspace:rebindCoordinatorRootToProjects', {
      coordinatorId,
      projects,
    });
    if (!res.ok) return res;
    // Keep coordinatorRootPath as-is (the path didn't change — only what
    // its symlinks point at and its CLAUDE.md/AGENTS.md context files).
    // Clear checkedOutLocally so the review sheet stops rendering the
    // coordinator as wrapped up, and flip continuedLocally so the UI
    // can show a "continued locally" label.
    mutateConversation(set, get, coordinatorId, (c) => ({
      ...c,
      checkedOutLocally: false,
      continuedLocally: true,
    }));
    await saveConversationState(get);
    return { ok: true };
  },

  async promoteReviewAgent(id) {
    const state = get();
    const hit = findConvWithProjectPath(state, id);
    if (!hit?.ownerProjectPath) return { ok: false, error: 'conversation not found' };
    const { conv, ownerProjectPath } = hit;
    if (!conv.worktreePath || !conv.reviewAgent) {
      return { ok: false, error: 'not a review agent' };
    }
    const agentName = conv.name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'review';
    const res = await window.overcli.invoke('git:promoteReviewWorktree', {
      projectPath: ownerProjectPath,
      worktreePath: conv.worktreePath,
      agentName,
      branchPrefix: state.settings.agentBranchPrefix,
    });
    if (!res.ok) return res;
    mutateConversation(set, get, id, (c) => ({
      ...c,
      branchName: res.branchName,
      baseBranch: c.reviewTargetBranch ?? c.baseBranch,
      reviewAgent: false,
      reviewTargetBranch: undefined,
    }));
    await saveConversationState(get);
    return { ok: true };
  },

  async checkoutReviewBranchLocally(id) {
    const hit = findConvWithProjectPath(get(), id);
    if (!hit?.ownerProjectPath) return { ok: false, error: 'conversation not found' };
    const { conv, ownerProjectPath } = hit;
    if (!conv.worktreePath || !conv.reviewTargetBranch) {
      return { ok: false, error: 'not a review agent' };
    }
    const res = await window.overcli.invoke('git:switchProjectToBranch', {
      projectPath: ownerProjectPath,
      worktreePath: conv.worktreePath,
      targetBranch: conv.reviewTargetBranch,
    });
    if (!res.ok) return res;
    mutateConversation(set, get, id, (c) => {
      const {
        worktreePath: _wt,
        branchName: _bn,
        baseBranch: _bb,
        reviewAgent: _ra,
        reviewTargetBranch: _rt,
        orphaned: _or,
        ...rest
      } = c;
      return rest;
    });
    await saveConversationState(get);
    return res;
  },

  async setConversationHidden(id, hidden) {
    mutateConversation(set, get, id, (c) => ({ ...c, hidden }));
    // Archiving is the user saying "I'm done with this for now" — the
    // strongest signal we get that its session can be released. The
    // sessionId is persisted, so unarchiving and sending resumes the thread.
    if (hidden) await releaseRuntime(id, true);
    await saveConversationState(get);
  },

  async archiveInactiveInProject(projectId) {
    const state = get();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) return 0;
    const selectedId = state.selectedConversationId;
    const allRunners = getAllRunners();
    const pinned = new Set(state.settings.pinnedWork ?? []);
    const ids = project.conversations
      .filter(
        (c) =>
          !c.hidden &&
          c.id !== selectedId &&
          !pinned.has(c.id) &&
          !(allRunners[c.id]?.isRunning ?? false),
      )
      .map((c) => c.id);
    if (!ids.length) return 0;
    const idSet = new Set(ids);
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId
          ? {
              ...p,
              conversations: p.conversations.map((c) =>
                idSet.has(c.id) ? { ...c, hidden: true } : c,
              ),
            }
          : p,
      ),
    }));
    // Bulk archive is where the parked-session count actually comes down:
    // it's the one action that touches every conversation the user has
    // stopped caring about in a single pass.
    await Promise.all(ids.map((id) => releaseRuntime(id, true)));
    await get().saveProjects();
    return ids.length;
  },

  async archiveInactiveInWorkspace(workspaceId) {
    const state = get();
    const workspace = state.workspaces.find((w) => w.id === workspaceId);
    if (!workspace) return 0;
    const selectedId = state.selectedConversationId;
    const allRunners = getAllRunners();
    const pinned = new Set(state.settings.pinnedWork ?? []);
    const ids = (workspace.conversations ?? [])
      .filter(
        (c) =>
          !c.hidden &&
          c.id !== selectedId &&
          !pinned.has(c.id) &&
          !(allRunners[c.id]?.isRunning ?? false),
      )
      .map((c) => c.id);
    if (!ids.length) return 0;
    const idSet = new Set(ids);
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === workspaceId
          ? {
              ...w,
              conversations: (w.conversations ?? []).map((c) =>
                idSet.has(c.id) ? { ...c, hidden: true } : c,
              ),
            }
          : w,
      ),
    }));
    await Promise.all(ids.map((id) => releaseRuntime(id, true)));
    await get().saveWorkspaces();
    return ids.length;
  },

  async setPrimaryBackend(id, backend) {
    mutateConversation(set, get, id, (c) => {
      const next = { ...c, primaryBackend: backend };
      // `auto` is Claude-only; switching to a non-Claude backend silently
      // demotes it to `default` so the picker label and the actual
      // mapped behaviour stay in sync.
      if (backend !== 'claude') {
        if (next.permissionMode === 'auto') next.permissionMode = 'default';
        if (next.pendingPermissionMode === 'auto') next.pendingPermissionMode = undefined;
      }
      // Re-resolve any non-custom rebound preset against the new
      // primary. Needed because presets like 'half-finished' say "same
      // CLI as primary" — without this, switching primary mid-convo
      // would leave the resolved reviewBackend pointing at the old CLI.
      if (next.reviewPreset && next.reviewPreset !== 'custom') {
        const resolved = resolvePreset(next.reviewPreset, backend);
        if (resolved) {
          next.reviewBackend = resolved.reviewBackend;
          next.reviewMode = resolved.reviewMode;
          next.reviewModel = resolved.reviewModel;
          next.reviewPersona = resolved.reviewPersona;
        }
      }
      if (backend === 'ollama') {
        const restored = restoreWarpPreset(next, c.primaryBackend ?? 'claude');
        Object.assign(next, restored);
        next.responseMode = undefined;
        next.responseStyle = 'normal';
        next.turbo = false;
      } else if (next.responseMode === 'warp') {
        return withFastestPreset(next, backend);
      }
      return next;
    });
    await saveConversationState(get);
    // Choosing local models is the server's on switch. Start it now so it's
    // warm by the first send; the send path also starts it if this lost.
    if (backend === 'ollama') warmOllamaServer(get);
    // Auto-pick an Ollama model on first switch if none is set, so the
    // user doesn't hit "model required" on the first send.
    if (backend === 'ollama') {
      const s = get();
      const conv = findConversation(s, id);
      if (conv && !conv.ollamaModel) {
        const pick = await pickInstalledOllamaModel(s.settings);
        if (pick) {
          mutateConversation(set, get, id, (c) => ({
            ...c,
            ollamaModel: pick,
            currentModel: pick,
          }));
          await saveConversationState(get);
        }
      }
    }
  },
  async setPermissionMode(id, mode) {
    const prev = (() => {
      const s = get();
      const c = findConversation(s, id);
      return {
        mode: c?.permissionMode ?? 'default',
        pending: c?.pendingPermissionMode,
      };
    })();
    mutateConversation(set, get, id, (c) => {
      if (prev.mode === mode) {
        if (!prev.pending) return c;
        return { ...c, pendingPermissionMode: undefined };
      }
      return { ...c, pendingPermissionMode: mode };
    });
    await saveConversationState(get);
    // A running turn keeps the mode it launched with, so switching to Bypass
    // mid-turn would still leave its prompts asking.
    if (!getRunner(id)?.isRunning || prev.mode === 'bypassPermissions') return;
    if (mode === 'bypassPermissions') await get().allowRestOfTurn(id, 'everything');
    else await window.overcli.invoke('runner:allowRestOfTurn', { conversationId: id, allow: 'off' });
  },
  async allowRestOfTurn(id, allow) {
    await window.overcli.invoke('runner:allowRestOfTurn', { conversationId: id, allow });
    // Approve what's already waiting too. ExitPlanMode stays a choice:
    // approving it means "go build the plan", not "stop asking". Risky calls
    // keep their card unless this came from Bypass.
    for (const e of getRunner(id)?.events ?? []) {
      if (e.kind.type !== 'permissionRequest') continue;
      const info = e.kind.info;
      if (info.decided || (info.backend && info.backend !== 'claude') || info.toolName === 'ExitPlanMode') continue;
      if (allow === 'safe' && info.riskNote) continue;
      await get().respondPermission(id, info.requestId, true);
    }
  },
  async setBackendModel(id, backend, model) {
    if (backend !== 'ollama' && model && !isSupportedPremiumModel(backend, model)) {
      return;
    }
    mutateConversation(set, get, id, (c) => {
      const base =
        c.responseMode === 'warp' && backend !== 'ollama'
          ? restoreWarpPreset(c, backend)
          : c;
      const next = { ...base, currentModel: model };
      if (backend === 'claude') next.claudeModel = model;
      if (backend === 'codex') next.codexModel = model;
      if (backend === 'gemini') next.geminiModel = model;
      if (backend === 'ollama') next.ollamaModel = model;
      if (backend === 'copilot') next.copilotModel = model;
      if (
        c.responseMode === 'warp' &&
        backend !== 'ollama' &&
        model !== latestAtTier(backend, 'fast')
      ) {
        next.responseMode = 'turbo';
      }
      return next;
    });
    await saveConversationState(get);
    if (backend === 'ollama') warmOllamaServer(get);
  },
  async setEffortLevel(id, effort) {
    mutateConversation(set, get, id, (c) =>
      (c.responseMode === 'turbo' || c.responseMode === 'warp') && effort !== 'low'
        ? {
            ...c,
            effortLevel: effort,
            responseStyle: 'efficient',
            responseMode: 'swift',
            turbo: false,
          }
        : { ...c, effortLevel: effort },
    );
    await saveConversationState(get);
  },
  async setChrome(id, chrome) {
    // Flow-run conversations are synthesized, so `mutateConversation` is a
    // no-op for them — the override lives on the run instead.
    const hit = findConvLocation(lookupSource(get()), id);
    if (hit?.kind === 'flow') {
      await useFlowsStore.getState().setRunChrome(hit.run.id, chrome ?? null);
      return;
    }
    mutateConversation(set, get, id, (c) => ({ ...c, chrome }));
    await saveConversationState(get);
  },

  async setTranscriptLevel(id, level) {
    mutateConversation(set, get, id, (c) => ({ ...c, transcriptLevel: level }));
    await saveConversationState(get);
  },

  async setTurbo(id, turbo) {
    mutateConversation(set, get, id, (c) => ({ ...c, turbo, responseMode: undefined }));
    await saveConversationState(get);
  },
  async setResponseStyle(id, style) {
    mutateConversation(set, get, id, (c) => ({ ...c, responseStyle: style, responseMode: undefined }));
    await saveConversationState(get);
  },
  async setResponseMode(id, backend, mode) {
    const settings = get().settings;
    const fallbackModel =
      backend === 'ollama'
        ? undefined
        : settings.backendDefaultModels?.[backend] ?? premiumModelsForBackend(backend)[0];
    mutateConversation(set, get, id, (c) =>
      withResponseMode(c, backend, mode, fallbackModel),
    );
    await saveConversationState(get);
  },
  async applyClaudeFastPreset(id) {
    mutateConversation(set, get, id, withClaudeFastPreset);
    await saveConversationState(get);
  },
  async setReviewBackend(id, backend) {
    mutateConversation(set, get, id, (c) => {
      const next = { ...c, reviewBackend: backend };
      // Re-map the reviewer model to the new CLI's equivalent tier.
      // Without this, switching CLI in Advanced strands the model on
      // the previous CLI's id (e.g. `gpt-5.5` after switching to
      // claude), which doesn't match any of the new CLI's tier rows
      // and makes the picker look unselected. Strategy: detect the
      // previous tier (cheap/smart) using the previous backend; map
      // to the new backend's same tier. Fall back to null (CLI
      // default) when the previous model isn't a recognized tier or
      // the new backend has no tier table (ollama).
      if (backend && c.reviewBackend && c.reviewModel) {
        const prevBackend = c.reviewBackend as Backend;
        const prevTier = modelTier(prevBackend, c.reviewModel);
        const newTiers = TIERS[backend as Backend];
        next.reviewModel = prevTier && newTiers ? newTiers[prevTier] : null;
      } else if (backend && !TIERS[backend as Backend]) {
        // Switching to a backend with no tier table (ollama) — clear.
        next.reviewModel = null;
      }
      return next;
    });
    await saveConversationState(get);
  },
  async setReviewMode(id, mode) {
    mutateConversation(set, get, id, (c) => ({
      ...c,
      reviewMode: mode,
      // Seed a sensible default when switching to collab for the first
      // time. Deeper loops rarely help and burn tokens.
      collabMaxTurns: mode === 'collab' && (c.collabMaxTurns == null) ? 3 : c.collabMaxTurns,
    }));
    await saveConversationState(get);
  },
  async setCollabMaxTurns(id, turns) {
    mutateConversation(set, get, id, (c) => ({ ...c, collabMaxTurns: turns }));
    await saveConversationState(get);
  },
  async setReviewOllamaModel(id, model) {
    mutateConversation(set, get, id, (c) => ({ ...c, reviewOllamaModel: model }));
    await saveConversationState(get);
  },
  async setReviewYolo(id, yolo) {
    mutateConversation(set, get, id, (c) => ({ ...c, reviewYolo: yolo }));
    await saveConversationState(get);
  },
  async setReviewModel(id, model) {
    // Manual edit — preset no longer describes the configuration.
    mutateConversation(set, get, id, (c) => {
      const backend = (c.reviewBackend ?? c.primaryBackend) as Backend | null | undefined;
      if (backend && backend !== 'ollama' && model && !isSupportedPremiumModel(backend, model)) {
        return c;
      }
      return { ...c, reviewModel: model, reviewPreset: 'custom' };
    });
    await saveConversationState(get);
  },
  async setReviewPersona(id, persona) {
    mutateConversation(set, get, id, (c) => ({ ...c, reviewPersona: persona, reviewPreset: 'custom' }));
    await saveConversationState(get);
  },
  async setReviewPreset(id, preset) {
    mutateConversation(set, get, id, (c) => {
      if (preset === 'off') {
        return {
          ...c,
          reviewPreset: null,
          reviewBackend: null,
          reviewMode: null,
          reviewModel: null,
          reviewPersona: null,
        };
      }
      if (preset === 'custom') {
        // No field changes — just mark the configuration as user-edited
        // so the picker shows "Custom…" instead of pinning a preset
        // name on something the user has since modified.
        return { ...c, reviewPreset: 'custom' };
      }
      const primary = c.primaryBackend ?? 'claude';
      const resolved = resolvePreset(preset, primary);
      // resolvePreset returns null when the preset can't apply (e.g. a
      // tier-based preset on Ollama). Leave fields unchanged in that
      // case — the renderer should have disabled the row.
      if (!resolved) return c;
      return {
        ...c,
        reviewPreset: preset,
        reviewBackend: resolved.reviewBackend,
        reviewMode: resolved.reviewMode,
        reviewModel: resolved.reviewModel,
        reviewPersona: resolved.reviewPersona,
      };
    });
    await saveConversationState(get);
  },
  async renameConversation(id, name) {
    mutateConversation(set, get, id, (c) => ({
      ...c,
      name,
      nameSource: 'user',
      autoNamedAt: undefined,
      previousName: undefined,
    }));
    await saveConversationState(get);
  },
  async resetConversationName(id) {
    mutateConversation(set, get, id, (c) => ({ ...c, nameSource: 'auto', autoNamedAtTurn: undefined }));
    await saveConversationState(get);
    await autoNameConversation(set, get, id);
  },

  prewarmConversation(conversationId) {
    const state = get();
    const conv = findConversation(state, conversationId);
    if (!conv) return;
    if (useRunnersStore.getState().runners[conversationId]?.isRunning) return;
    const cwd = findContainerPath(state, conversationId);
    if (!cwd) return;
    const backend = conv.primaryBackend ?? pickDefaultBackend(state.settings, state.backendHealth);
    // canPrewarm in the runner rejects everything else anyway; bailing here
    // saves the IPC hop.
    if (backend !== 'claude' && backend !== 'codex') return;
    if (!isBackendEnabled(state.settings, backend)) return;
    let model = backend === 'codex' ? conv.codexModel ?? conv.currentModel : conv.claudeModel ?? conv.currentModel;
    if (!model) {
      model = state.settings.backendDefaultModels?.[backend] ?? premiumModelsForBackend(backend)[0] ?? '';
    }
    void window.overcli.invoke('runner:prewarm', {
      conversationId,
      backend,
      cwd,
      model,
      permissionMode: conv.pendingPermissionMode ?? conv.permissionMode ?? 'default',
      // Load-bearing: paramsChanged does not compare sessionId, so a warm
      // process spawned without it would swallow the next turn into a
      // brand-new, context-free session.
      sessionId: conv.sessionId,
      effortLevel: conv.effortLevel ?? effortForBackend(state.settings, backend),
      turbo: conv.turbo,
      // Load-bearing for the same reason as sessionId above: `--chrome` is
      // argv, so a prewarm that disagrees with the send is a spawn we throw
      // away and respawn on the first turn.
      chrome: conv.chrome,
      narrate: narrates(conv, state.settings),
      allowedDirs: backend === 'claude' ? computeAllowedDirs(state, conversationId) : undefined,
      claudeTransport: backend === 'claude' ? state.settings.claudeTransport ?? 'cli' : undefined,
    });
  },

  prewarmNewConversation() {
    const pending = pendingNewConversation;
    if (!pending) return;
    const state = get();
    // canPrewarm in the runner rejects everything else anyway; bailing here
    // saves the IPC hop.
    if (pending.backend !== 'claude' && pending.backend !== 'codex') return;
    if (!isBackendEnabled(state.settings, pending.backend)) return;
    const cwd = pending.projectId
      ? state.projects.find((p) => p.id === pending.projectId)?.path
      : state.workspaces.find((w) => w.id === pending.workspaceId)?.rootPath;
    if (!cwd) return;
    // Same resolution `send` does for an unset model, so the warm process
    // launches on the model the first turn will ask for.
    const model =
      pending.model ||
      state.settings.backendDefaultModels?.[pending.backend] ||
      premiumModelsForBackend(pending.backend)[0] ||
      '';
    // Only now is the id worth handing to `newConversation`.
    pending.warmed = true;
    void window.overcli.invoke('runner:prewarm', {
      conversationId: pending.conversationId,
      backend: pending.backend,
      cwd,
      model,
      permissionMode: pending.permissionMode,
      effortLevel: pending.effortLevel,
      // A brand-new conversation has no session to resume and no per-conv
      // turbo/chrome override, so the send ships these unset too — leaving
      // them off here is what keeps `paramsChanged` quiet. Narration has no
      // per-conv override yet either, so it follows the default.
      narrate: narrates(null, state.settings),
      allowedDirs:
        pending.backend === 'claude'
          ? allowedDirsForNewConversation(state, pending)
          : undefined,
      claudeTransport:
        pending.backend === 'claude' ? state.settings.claudeTransport ?? 'cli' : undefined,
    });
  },

  async send(conversationId, prompt) {
    const state = get();
    const conv = findConversation(state, conversationId);
    if (!conv) return;
    const priorEvents = getRunner(conversationId)?.events ?? [];
    const cwd = findContainerPath(state, conversationId);
    if (!cwd) return;
    // Flow-run conversations are synthesized on demand from FlowRun
    // data, not stored in `projects[]`/`workspaces[]`. They're meant to
    // stay hidden (the run pane is their UI), and the regular
    // mutateConversation path is a no-op for them — so skip the
    // un-archive write.
    const isFlowConv =
      findConvLocation(lookupSource(state), conversationId)?.kind === 'flow';
    // Un-archive a hidden conversation — the act of typing is the user
    // bringing it back into focus. Flow convs stay hidden.
    if (conv.hidden && !isFlowConv) await state.setConversationHidden(conv.id, false);

    // Snapshot attachments before clearing so they survive the wire call
    // even though we're racing to empty the draft state optimistically.
    const attachments = state.conversationAttachments[conversationId] ?? [];

    // Clear the draft + attachments immediately so the input box resets.
    // Also clear any stale error notice from a prior attempt and flip the
    // runner to running optimistically so the Composer swaps to Stop before
    // the backend's first `running: true` event lands (avoids a double-send
    // window on slow first turns like Gemini ACP startup). We also push a
    // local `localUser` event into events[] so the user's bubble appears
    // instantly and the empty-conversation intro disappears — without this
    // the intro flashes for the IPC roundtrip. The optimistic id is
    // tracked in `pendingLocalUserIds` so `mergeIncomingEvents` can fold
    // in the main-emitted localUser when it arrives instead of double-rendering.
    const optimisticUserId = `local-${uuid()}`;
    const optimisticEvent: StreamEvent = {
      id: optimisticUserId,
      timestamp: Date.now(),
      raw: prompt,
      kind: {
        type: 'localUser',
        text: prompt,
        attachments: attachments.length ? attachments : undefined,
      },
      revision: 0,
    };
    set((s) => {
      const nextAtts = { ...s.conversationAttachments };
      delete nextAtts[conversationId];
      return {
        conversationDrafts: { ...s.conversationDrafts, [conversationId]: '' },
        conversationAttachments: nextAtts,
      };
    });
    const wasRunning = getRunner(conversationId)?.isRunning ?? false;
    useRunnersStore.getState().patchRunner(conversationId, (runner) => {
      const nextPending = new Set(runner.pendingLocalUserIds);
      nextPending.add(optimisticUserId);
      return {
        events: [...runner.events, optimisticEvent],
        pendingLocalUserIds: nextPending,
        userSentAt: Date.now(),
        errorMessage: undefined,
        isRunning: true,
        runningSince: runner.isRunning ? runner.runningSince ?? Date.now() : Date.now(),
        activityLabel: runner.activityLabel ?? 'Thinking…',
        completedAt: null,
      };
    });

    const backend = conv.primaryBackend ?? pickDefaultBackend(state.settings, state.backendHealth);
    if (!isBackendEnabled(state.settings, backend)) {
      useRunnersStore.getState().patchRunner(conversationId, {
        errorMessage: `${backend} is disabled in Settings > Backends.`,
        isRunning: false,
        activityLabel: undefined,
      });
      return;
    }
    const effectivePermissionMode = conv.pendingPermissionMode ?? conv.permissionMode ?? 'default';

    // Never ship an empty premium model. `buildArgs` omits `--model` when it's
    // blank, and the backend CLI then silently substitutes its own default —
    // so the user runs on a model they didn't pick, with the header still
    // showing the one they did. Resolve the configured default, then the
    // catalog's first id, so the flag is always explicit. (Ollama resolves its
    // own tag from the local pull list below.)
    let model = nextTurnModel(conv, backend, state.settings);

    if (backend !== 'ollama' && model && !isSupportedPremiumModel(backend, model)) {
      useRunnersStore.getState().patchRunner(conversationId, {
        errorMessage: `Model "${model}" is not supported for backend "${backend}".`,
        isRunning: false,
        activityLabel: undefined,
      });
      return;
    }

    // Ollama has no account-level "default model" — the user must name a
    // pulled tag explicitly. If the conversation still has none (common
    // on a fresh convo where Ollama is the default backend), resolve one
    // from the local pull list now so we don't ship the request with an
    // empty model and rely on a hardcoded fallback.
    if (backend === 'ollama' && !model) {
      const pick = await pickInstalledOllamaModel(state.settings);
      if (!pick) {
        useRunnersStore.getState().patchRunner(conversationId, {
          errorMessage:
            'No Ollama models pulled yet. Open Settings → Local models to pull one.',
          isRunning: false,
          activityLabel: undefined,
        });
        return;
      }
      model = pick;
      mutateConversation(set, get, conversationId, (c) => ({
        ...c,
        ollamaModel: pick,
        currentModel: pick,
      }));
    }

    if (conv.pendingPermissionMode) {
      mutateConversation(set, get, conversationId, (c) => ({
        ...c,
        permissionMode: c.pendingPermissionMode ?? c.permissionMode,
        pendingPermissionMode: undefined,
      }));
    }

    // If this conversation was forked from another, prepend the captured
    // transcript so the new CLI sees the prior thread once. Cleared after
    // this turn — subsequent sends don't re-ship it.
    let outgoingPrompt = conv.forkPreamble
      ? `${conv.forkPreamble}\n\nNew user message:\n\n${prompt}`
      : prompt;
    // Workspace-context updates queued while this conv was running (e.g.
    // a project added to the workspace). Same one-shot prepend pattern as
    // forkPreamble — the live CLI subprocess only reads CLAUDE.md /
    // AGENTS.md / GEMINI.md at session start, so an in-band notice is
    // the practical way to surface mid-session workspace edits to the
    // agent without restarting the thread.
    if (conv.pendingContextUpdate) {
      // Tagged, so the bubble can show what went with the message rather
      // than the notes themselves (visibleUserPrompt).
      outgoingPrompt = wrapAgentContext(conv.pendingContextUpdate, outgoingPrompt);
    }
    outgoingPrompt = buildResponseModePrompt(
      outgoingPrompt,
      conv.responseStyle ?? 'normal',
      priorEvents,
      conv.responseMode,
      effectivePermissionMode,
    );

    // `@service:<name>` stays compact in the visible user turn, while the
    // model receives a fresh bounded tail from every matching live service.
    // Resolve at send time rather than completion time so the attached output
    // includes everything printed while the user finished typing.
    const workspaceIds = serviceWorkspaceIdsForConversation(lookupSource(state), conversationId);
    try {
      outgoingPrompt = await attachMentionedServiceLogs(outgoingPrompt, workspaceIds, {
        views: (ids) => window.overcli.invoke('services:viewAll', ids),
        log: (workspaceId, serviceId) => window.overcli.invoke('services:log', { workspaceId, serviceId }),
      });
    } catch (err) {
      // Log attachment is additive. A stale service supervisor must not
      // eat the user's actual turn or leave its optimistic runner stuck.
      logToMain('warn', 'renderer.serviceLogContext', `Could not attach service logs: ${String(err)}`);
    }

    // Stamped BEFORE the send goes out, not after it comes back. Hitting
    // enter is the user's turn — the sidebar should reorder on that, not on
    // however long the backend takes to accept the request (and not never,
    // if the invoke rejects).
    const promptedAt = Date.now();
    mutateConversation(set, get, conversationId, (c) => ({
      ...c,
      lastActiveAt: promptedAt,
      lastPromptAt: promptedAt,
      turnCount: c.turnCount + 1,
      name:
        c.name === 'New conversation' && prompt.trim().length > 0
          ? placeholderName(prompt)
          : c.name,
    }));

    // Where a shared checkout stood when this turn began, so the turn's end
    // can tell whether THIS chat moved it (see captureWorkBranch).
    noteTurnStartBranch(get(), conversationId);

    // Only Claude reports its model again after a mid-session switch, so say
    // which one this turn runs on here. A CLI that does report still wins.
    const priorModel = getRunner(conversationId)?.currentModel ?? '';
    if (model && !isSameModel(priorModel, model)) {
      useRunnersStore.getState().patchRunner(conversationId, { currentModel: model });
    }

    const refused = await sendToRunner({
      conversationId,
      prompt: outgoingPrompt,
      // Always preserve the human-authored form for main-process echoes. The
      // model may receive fork/context/mode scaffolding in `outgoingPrompt`.
      displayText: prompt,
      backend,
      localUserId: optimisticUserId,
      cwd,
      model: model ?? '',
      permissionMode: effectivePermissionMode,
      sessionId: conv.sessionId,
      // An explicit empty string is Auto and must win over a fixed global
      // default; undefined means this conversation predates the setting and
      // should inherit it.
      effortLevel: conv.effortLevel ?? effortForBackend(get().settings, backend),
      // Undefined defers to the global setting in the runner, so an
      // untouched conversation follows Settings the way it always has.
      turbo: conv.turbo,
      // Undefined defers to the global setting in the runner, so an
      // untouched conversation follows Settings.
      chrome: conv.chrome,
      narrate: narrates(conv, get().settings),
      codexRolloutPaths: conv.codexRolloutPaths,
      attachments: attachments.length ? attachments : undefined,
      reviewBackend: conv.reviewBackend ?? null,
      reviewMode: conv.reviewMode ?? null,
      reviewModel: conv.reviewModel ?? null,
      reviewPersona: conv.reviewPersona ?? null,
      reviewerSessionIds: conv.reviewerSessionIds,
      collabMaxTurns: conv.collabMaxTurns ?? null,
      reviewOllamaModel: conv.reviewOllamaModel ?? null,
      reviewYolo: conv.reviewYolo ?? null,
      allowedDirs: backend === 'claude' ? computeAllowedDirs(get(), conversationId) : undefined,
      claudeTransport: backend === 'claude' ? get().settings.claudeTransport ?? 'cli' : undefined,
    });
    if (refused) {
      // Nothing started, so no event will clear the optimistic running state.
      // A follow-up refused mid-turn leaves the turn already going alone.
      useRunnersStore.getState().patchRunner(conversationId, (runner) => ({
        errorMessage: refused,
        currentModel: priorModel,
        isRunning: wasRunning && runner.isRunning,
        activityLabel: wasRunning ? runner.activityLabel : undefined,
      }));
    } else if (conv.forkPreamble || conv.pendingContextUpdate) {
      // Only once the send was accepted: a refused one is sent again, and
      // must still carry the fork's history and the queued notes.
      mutateConversation(set, get, conversationId, (c) => ({
        ...c,
        forkPreamble: c.forkPreamble === conv.forkPreamble ? undefined : c.forkPreamble,
        pendingContextUpdate: c.pendingContextUpdate === conv.pendingContextUpdate ? undefined : c.pendingContextUpdate,
      }));
    }

    await saveConversationState(get);
  },

  async stop(conversationId) {
    await window.overcli.invoke('runner:stop', { conversationId });
  },

  async resetConversation(conversationId) {
    await window.overcli.invoke('runner:newConversation', { conversationId });
    useRunnersStore.getState().resetRunner(conversationId);
    mutateConversation(set, get, conversationId, (c) => ({
      ...c,
      sessionId: undefined,
      turnCount: 0,
      totalCostUSD: 0,
      codexRolloutPath: undefined,
      codexRolloutPaths: undefined,
    }));
    await saveConversationState(get);
  },

  async respondPermission(conversationId, requestId, approved, addDir, scope, rule) {
    await window.overcli.invoke('runner:respondPermission', {
      conversationId,
      requestId,
      approved,
      addDir,
      scope,
      rule,
    });
    if (approved && addDir) {
      mutateConversation(set, get, conversationId, (c) => {
        const existing = c.allowedDirs ?? [];
        if (existing.includes(addDir)) return c;
        return { ...c, allowedDirs: [...existing, addDir] };
      });
      await saveConversationState(get);
    }
    const r = getRunner(conversationId);
    if (r) {
      const events = r.events.map((e) => {
        if (e.kind.type === 'permissionRequest' && e.kind.info.requestId === requestId) {
          return {
            ...e,
            revision: e.revision + 1,
            kind: {
              ...e.kind,
              info: { ...e.kind.info, decided: approved ? 'allow' : 'deny' as const },
            } as typeof e.kind,
          };
        }
        return e;
      });
      useRunnersStore.getState().patchRunner(conversationId, { events });
    }
  },

  async respondCodexApproval(conversationId, callId, kind, approved) {
    await window.overcli.invoke('runner:respondCodexApproval', {
      conversationId,
      callId,
      kind,
      approved,
    });
    const r = getRunner(conversationId);
    if (r) {
      const events = r.events.map((e) => {
        if (e.kind.type === 'codexApproval' && e.kind.info.callId === callId) {
          return {
            ...e,
            revision: e.revision + 1,
            kind: {
              ...e.kind,
              info: { ...e.kind.info, decided: approved ? 'allow' : 'deny' as const },
            } as typeof e.kind,
          };
        }
        return e;
      });
      useRunnersStore.getState().patchRunner(conversationId, { events });
    }
  },

  async respondUserInput(conversationId, requestId, answers) {
    await window.overcli.invoke('runner:respondUserInput', {
      conversationId,
      requestId,
      answers,
    });
    const r = getRunner(conversationId);
    if (r) {
      const events = r.events.map((e) => {
        if (e.kind.type === 'userInputRequest' && e.kind.info.requestId === requestId) {
          return {
            ...e,
            revision: e.revision + 1,
            kind: {
              ...e.kind,
              info: { ...e.kind.info, submitted: true },
            } as typeof e.kind,
          };
        }
        return e;
      });
      useRunnersStore.getState().patchRunner(conversationId, {
        events,
        activityLabel: 'Continuing…',
      });
    }
  },

  async loadSubagentTranscript(conversationId, toolUseId) {
    const state = get();
    const conv = findConversation(state, conversationId);
    if (!conv?.sessionId) return;
    if ((conv.primaryBackend ?? pickDefaultBackend(state.settings, state.backendHealth)) !== 'claude') return;
    const key = `${conversationId}:${toolUseId}`;
    const current = useRunnersStore.getState().runners[conversationId]?.subagentEvents[toolUseId];
    if (current?.length && !fileSourcedSubagents.has(key)) return;
    const cwd = findContainerPath(state, conversationId);
    if (!cwd) return;
    let events: StreamEvent[];
    try {
      events = await window.overcli.invoke('runner:loadSubagentTranscript', {
        projectPath: cwd,
        sessionId: conv.sessionId,
        toolUseId,
      });
    } catch {
      return;
    }
    if (events.length === 0) return;
    useRunnersStore.getState().patchRunner(conversationId, (runner) => {
      const existing = runner.subagentEvents[toolUseId];
      // Live rows showed up while we were reading — they win.
      if (existing?.length && !fileSourcedSubagents.has(key)) return {};
      fileSourcedSubagents.add(key);
      // Each read mints fresh ids, so the file's view replaces the last one
      // wholesale rather than merging.
      return { subagentEvents: { ...runner.subagentEvents, [toolUseId]: events } };
    });
  },

  setWorkerPlace(conversationId, place) {
    mutateConversation(set, get, conversationId, (c) => ({ ...c, workerPlace: place }));
  },

  patchWorkerAsk(conversationId, askId, patch) {
    mutateConversation(set, get, conversationId, (c) => ({
      ...c,
      workerAsks: (c.workerAsks ?? []).map((a) => (a.id === askId ? { ...a, ...patch } : a)),
    }));
  },

  noteWorkerErrandUpdate(o) {
    const s = get();
    const conversations = [
      ...s.projects.flatMap((p) => p.conversations),
      ...s.workspaces.flatMap((w) => w.conversations ?? []),
    ];
    for (const conv of conversations) {
      for (const ask of conv.workerAsks ?? []) {
        if (ask.orchestrationId !== o.id) continue;
        const settled = newlySettled(o.items, ask.reported);
        if (!settled.length) continue;
        const note = errandOutcomeNote(ask.workerName, settled);
        mutateConversation(set, get, conv.id, (c) => ({
          ...c,
          pendingContextUpdate: appendContextNotice(c.pendingContextUpdate, note),
          workerAsks: (c.workerAsks ?? []).map((a) =>
            a.id === ask.id ? { ...a, reported: [...(a.reported ?? []), ...settled.map(settledKey)] } : a,
          ),
        }));
      }
    }
  },

  async askWorker(conversationId, worker, question) {
    const conv = findConversation(get(), conversationId);
    if (!conv) return;
    const turns = threadTurns(getRunner(conversationId)?.events ?? []);
    // On a worktree, the work goes where the thread chose. A thread ask is
    // its owner asking, so its work may start on its own, one piece at a
    // time; working here, the worktree is saved first so whatever starts has
    // an Undo. If the save fails, or another worker is still changing these
    // files, nothing starts on its own and each piece waits for Start (which
    // saves again, and won't start without one).
    const place = errandPlaceFor(conv, { checkoutPath: findContainerPath(get(), conversationId), worker });
    // The card and the cleared box come first, so the click registers at
    // once; the save (which walks the whole tree) runs after, still before
    // the worker is asked.
    const ask: WorkerAsk = {
      id: uuid(),
      workerId: worker.id,
      workerName: worker.name,
      question,
      askedAt: Date.now(),
      status: 'asking',
      ...(place ? { place } : {}),
    };
    set((s) => ({ conversationDrafts: { ...s.conversationDrafts, [conversationId]: '' } }));
    mutateConversation(set, get, conversationId, (c) => ({ ...c, workerAsks: [...(c.workerAsks ?? []), ask] }));
    useRunnersStore.getState().patchRunner(conversationId, (runner) => ({
      events: [...runner.events, ...workerAskEvents([ask])],
    }));
    let saved: WorktreeSnapshot | undefined;
    let holdLaunch = false;
    // Another worker is still changing these files (an ask sent from a
    // card's answer buttons can arrive then; the composer waits). Nothing
    // starts on its own behind it, and no save is taken: it would catch that
    // work half done, and undoing "the answer's changes" would undo that
    // worker's too. Each piece waits for Start, which saves once it's free.
    let checkoutBusy = false;
    if (worksInThreadCheckout(place)) {
      try {
        const { checkoutHolderNow } = await import('./checkoutHolder');
        checkoutBusy = !!checkoutHolderNow(conv.workerAsks, place.worktreePath);
      } catch {
        checkoutBusy = false;
      }
    }
    if (checkoutBusy) {
      holdLaunch = true;
    } else if (worksInThreadCheckout(place)) {
      try {
        const snap = await window.overcli.invoke('git:snapshotWorktree', { cwd: place.worktreePath });
        if (snap.ok) saved = snap.snapshot;
        else holdLaunch = true;
      } catch {
        holdLaunch = true;
      }
    }
    const patchAsk = (patch: Partial<WorkerAsk>) =>
      mutateConversation(set, get, conversationId, (c) => ({
        ...c,
        workerAsks: (c.workerAsks ?? []).map((a) => (a.id === ask.id ? { ...a, ...patch } : a)),
      }));
    let res: Awaited<ReturnType<typeof window.overcli.invoke<'workers:runErrand'>>>;
    try {
      res = await window.overcli.invoke('workers:runErrand', {
        id: worker.id,
        instruction: buildWorkerAskInstruction(question, turns),
        conversation: workerThreadKey(conversationId),
        ...(place ? { place } : {}),
        ...(holdLaunch ? { holdLaunch: true } : {}),
      });
    } catch (e) {
      res = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (!res.ok) {
      patchAsk({ status: 'failed', error: res.error });
      return;
    }
    const answered: Partial<WorkerAsk> = {
      status: 'answered',
      reply: res.result.reply,
      orchestrationId: res.result.orchestrationId,
      proposed: res.result.count,
      started: res.result.queued,
      ...(res.result.choices?.length ? { choices: res.result.choices } : {}),
    };
    patchAsk(answered);
    // Whatever started on its own in this worktree gets the save taken before
    // the ask as its Undo point.
    if (saved && res.result.queued > 0 && res.result.orchestrationId) {
      try {
        const batch = await window.overcli.invoke('orchestrator:get', { id: res.result.orchestrationId });
        const startedHere = (batch?.items ?? []).filter((i) => i.status !== 'proposed' && i.status !== 'cancelled' && isWritingItem(i));
        if (startedHere.length) {
          const snapshot = saved;
          const cur = findConversation(get(), conversationId)?.workerAsks?.find((a) => a.id === ask.id);
          patchAsk({
            restorePoints: {
              ...(cur?.restorePoints ?? {}),
              ...Object.fromEntries(startedHere.map((i) => [i.candidate.id, snapshot])),
            },
          });
        }
      } catch {
        // The work still runs; it just has no Undo.
      }
    }
    // The answer itself can change files, outside any errand. If nothing
    // started and the worktree moved on from the save while it answered,
    // save it again now: Undo reverses just the difference between the two,
    // so whatever else changes from here on is kept.
    if (saved && worksInThreadCheckout(place) && !(res.result.queued > 0)) {
      try {
        const moved = await window.overcli.invoke('git:changedSinceSnapshot', { cwd: place.worktreePath, snapshot: saved });
        if (moved.ok && moved.changed) {
          const after = await window.overcli.invoke('git:snapshotWorktree', { cwd: place.worktreePath });
          if (after.ok) patchAsk({ answerChange: { before: saved, after: after.snapshot } });
        }
      } catch {
        // No Undo for the answer; the files are as it left them.
      }
    }
    // A save nothing ended up needing (nothing started on it, the answer
    // changed no files) is let go now rather than kept until it ages out.
    if (saved && worksInThreadCheckout(place)) {
      const spare = snapshotsToDrop(findConversation(get(), conversationId)?.workerAsks, [saved.commit]);
      if (spare.length) void window.overcli.invoke('git:dropWorktreeSnapshots', { cwd: place.worktreePath, commits: spare }).catch(() => undefined);
    }
    // The thread's own agent sees the reply once, on its next turn.
    const note = workerAskContextNote({ ...ask, ...answered });
    mutateConversation(set, get, conversationId, (c) => ({
      ...c,
      pendingContextUpdate: appendContextNotice(c.pendingContextUpdate, note),
    }));
  },

  async loadHistoryIfNeeded(conversationId) {
    const state = get();
    const conv = findConversation(state, conversationId);
    if (!conv) return;
    const existing = getRunner(conversationId);
    // If the runner already holds live events for this conversation, those
    // ARE the transcript — captured in full this session as the run/chat
    // streamed. Merging the on-disk history on top would DOUBLE every
    // message: history events are minted with fresh random ids (and so are
    // live events), so the two id namespaces never match and the id-based
    // dedup in the merge below can't collapse them. This is the "messages
    // duplicate when I click into a step / click away and back" bug — the
    // first visit to a participant tab that streamed this session would
    // merge a second copy of everything. Treat it as loaded and skip the
    // disk read; history is only needed to repopulate an EMPTY runner (e.g.
    // after an app restart, when the in-memory events are gone).
    if (existing && existing.events.length > 0) {
      if (!existing.historyLoaded) {
        useRunnersStore.getState().patchRunner(conversationId, { historyLoaded: true });
      }
      return;
    }
    // A load that started recently (visible OR quiet) is still settling —
    // don't fire a second read on top of it. `historyLoadStartedAt` is
    // cleared when the load settles, so a load that somehow never settles
    // self-heals after the window rather than blocking every retry. Note we
    // deliberately do NOT gate on `historyLoaded`/`historyLoading` here: an
    // EMPTY runner that cached `historyLoaded: true` — from a load that
    // errored, or raced a not-yet-present worktree/session file (the
    // workspace-coordinator "history never loads" bug) — must be allowed to
    // re-attempt, otherwise the stale flag hides an intact transcript
    // forever until the app restarts.
    if (
      existing?.historyLoadStartedAt != null &&
      Date.now() - existing.historyLoadStartedAt < STALE_HISTORY_LOAD_MS
    ) {
      return;
    }
    const cwd = findContainerPath(state, conversationId);
    if (!cwd) return;
    // First load shows the "Loading history…" spinner. A RELOAD of a runner
    // that already settled empty runs QUIETLY (no spinner flip): a
    // genuinely-empty new conversation shouldn't flash a spinner on every
    // open, while a conversation whose transcript is now readable gets it
    // merged in silently.
    const quiet = !!existing?.historyLoaded;
    useRunnersStore
      .getState()
      .patchRunner(conversationId, { historyLoading: !quiet, historyLoadStartedAt: Date.now() });
    let events;
    try {
      events = await window.overcli.invoke('runner:loadHistory', {
        conversationId,
        backend: conv.primaryBackend ?? pickDefaultBackend(state.settings, state.backendHealth),
        projectPath: cwd,
        sessionId: conv.sessionId,
        codexRolloutPaths: conv.codexRolloutPaths,
        conversationCreatedAt: conv.createdAt,
        conversationLastActiveAt: conv.lastActiveAt,
        syntheticPrompts: conv.syntheticPrompts,
      });
      // Worker asks aren't in the agent's transcript; they live on the
      // conversation. Merged here, they sort into place by timestamp below.
      events = [...events, ...workerAskEvents(conv.workerAsks)];
    } catch (e) {
      // The main-process load can reject — e.g. fs.readFileSync throwing on
      // an oversized JSONL from a long-running watched flow, or any other
      // disk/parse error. Without this catch, historyLoading would stay
      // `true` forever: the "Loading history…" spinner would never clear,
      // AND the historyLoading guard above would block every retry. Mark it
      // loaded so the chat falls back to the empty/intro view, and clear the
      // spinner so a re-open can try again.
      console.error('loadHistoryIfNeeded failed', conversationId, e);
      useRunnersStore.getState().patchRunner(conversationId, {
        historyLoading: false,
        historyLoaded: true,
        historyLoadStartedAt: null,
      });
      return;
    }
    useRunnersStore.getState().patchRunner(conversationId, (existingRunner) => {
      // History events are inserted at the front; live events (if any came
      // in during the load) stay at the back, in timestamp order.
      //
      // Dedup with a Set (O(n)) rather than filter+findIndex (O(n²)). A
      // watched flow's watcher conversation accumulates a turn per tick, so
      // its history can reach thousands of events — the quadratic scan here
      // froze the renderer (macOS beachball) when such a flow was opened.
      // First occurrence wins, so history events take precedence over any
      // live duplicate, matching the prior behaviour.
      const seen = new Set<string>();
      const merged = [];
      // Replayed subagent rows (tagged by the history loader) feed the
      // drawer's per-parent buckets, same as their live counterparts. Any
      // live rows that arrived during the load stay after the replay.
      const replayedSubagents: Record<string, StreamEvent[]> = {};
      for (const e of events) {
        if (e.parentToolUseId) (replayedSubagents[e.parentToolUseId] ??= []).push(e);
      }
      const subagentEvents = { ...existingRunner.subagentEvents };
      for (const [parentId, replayed] of Object.entries(replayedSubagents)) {
        if (!subagentEvents[parentId]?.length) fileSourcedSubagents.add(`${conversationId}:${parentId}`);
        subagentEvents[parentId] = [...replayed, ...(subagentEvents[parentId] ?? [])];
      }
      for (const e of events) {
        if (e.parentToolUseId) continue;
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        merged.push(e);
      }
      for (const e of existingRunner.events) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        merged.push(e);
      }
      merged.sort((a, b) => a.timestamp - b.timestamp);
      // Seed the context meter off the replayed transcript. Reopening a
      // long-running conversation is exactly when "how full is this?"
      // matters, and waiting for the next live turn to answer would be too
      // late. Replayed usage has no contextWindow (the session JSONL
      // doesn't record one), so this shows raw occupancy until the next
      // real result line supplies the denominator.
      const context = foldContextUsage(
        { tokens: existingRunner.contextTokens, window: existingRunner.contextWindow },
        merged,
        existingRunner.currentModel,
      );
      return {
        events: merged,
        subagentEvents,
        historyLoading: false,
        historyLoaded: true,
        historyLoadStartedAt: null,
        contextTokens: context.tokens,
        contextWindow: context.window,
      };
    });
  },

  async prefetchFlowRunHistories() {
    const { useFlowsStore } = await import('./flowsStore');
    // Most-recent runs first — they're the ones the user is most likely to
    // click, so they get warmed before the cap is hit.
    const runs = Object.values(useFlowsStore.getState().runs).sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
    );
    // Yield to the browser's idle time between conversations so warming never
    // competes with user interaction or the main process's own work.
    const idle = () =>
      new Promise<void>((resolve) => {
        const ric = (globalThis as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        }).requestIdleCallback;
        if (ric) ric(() => resolve(), { timeout: 500 });
        else setTimeout(resolve, 50);
      });
    // Markdown pre-render is the bigger first-paint cost for in-session runs
    // (whose history is already in the runner). Lazy-import so the warmer
    // doesn't statically pull marked/hljs into the store's module graph.
    let renderMarkdownHtml: ((s: string) => string) | null = null;
    try {
      ({ renderMarkdownHtml } = await import('./components/Markdown'));
    } catch {
      renderMarkdownHtml = null;
    }
    // Cap total conversations warmed so a session with many runs can't turn
    // this into an unbounded background crawl; the rest warm lazily on click.
    const MAX_PREFETCH_CONVS = 60;
    // Only the tail of each transcript paints first (ChatView scrolls to the
    // bottom on open and Virtuoso renders just the visible window), so warm
    // the last few text bubbles rather than the whole history.
    const WARM_TAIL_EVENTS = 12;
    let warmed = 0;
    for (const run of runs) {
      for (const convId of Object.values(run.conversationIds)) {
        if (warmed >= MAX_PREFETCH_CONVS) return;
        await idle();
        await get().loadHistoryIfNeeded(convId);
        warmed += 1;
        if (!renderMarkdownHtml) continue;
        const runner = getRunner(convId);
        if (!runner) continue;
        const tail = runner.events.slice(-WARM_TAIL_EVENTS);
        for (const ev of tail) {
          const text =
            ev.kind.type === 'assistant'
              ? ev.kind.info.text
              : ev.kind.type === 'localUser' || ev.kind.type === 'metaReminder'
                ? ev.kind.text
                : '';
          if (text) renderMarkdownHtml(text);
        }
      }
    }
  },

  /// `force` drops main's probe cache first. Used by the sign-in banner,
  /// which polls while the user completes an OAuth round-trip in Terminal
  /// and needs the badge to flip the moment it lands — everywhere else a
  /// cached answer (main caps it at 15s) is what you want, since probing
  /// means executing every backend's CLI.
  async refreshBackendHealth(force?: boolean) {
    if (force) await window.overcli.invoke('health:invalidate');
    const out: Record<string, BackendHealth> = {};
    await Promise.all(
      ALL_BACKENDS.map(async (backend) => {
        if (!isBackendEnabled(get().settings, backend)) {
          out[backend] = { kind: 'unknown', message: 'Disabled in settings' };
          return;
        }
        out[backend] = await window.overcli.invoke('runner:probeHealth', backend);
      }),
    );
    set({ backendHealth: out });
  },

  async refreshInstalledReviewers() {
    const installed = await window.overcli.invoke('runner:listInstalledReviewers');
    set({ installedReviewers: installed });
  },

  async refreshCapabilities() {
    const report = await window.overcli.invoke('capabilities:scan');
    set({ capabilities: report });
  },

  async refreshMarketplaceSkills() {
    const list = await window.overcli.invoke('skills:listMarketplace');
    set({ marketplaceSkills: list });
  },

  async installMarketplaceSkill(skillId, targets) {
    const res = await window.overcli.invoke('skills:installMarketplace', { skillId, targets });
    if (res.ok) {
      await get().refreshMarketplaceSkills();
      await get().refreshCapabilities();
    }
    return res;
  },

  async uninstallMarketplaceSkill(skillId, targets) {
    const res = await window.overcli.invoke('skills:uninstallMarketplace', { skillId, targets });
    if (res.ok) {
      await get().refreshMarketplaceSkills();
      await get().refreshCapabilities();
    }
    return res;
  },

  async removeInstalledSkill(skillPath) {
    const res = await window.overcli.invoke('skills:uninstallByPath', { path: skillPath });
    if (res.ok) {
      await get().refreshCapabilities();
      await get().refreshMarketplaceSkills();
    }
    return res;
  },

  async copyMcpToCli(name, fromCli, toCli) {
    const res = await window.overcli.invoke('capabilities:copyMcp', { name, fromCli, toCli });
    if (res.ok) await get().refreshCapabilities();
    return res;
  },

  async addMcpServer(name, config, targets) {
    const res = await window.overcli.invoke('capabilities:addMcp', { name, config, targets });
    if (res.ok) await get().refreshCapabilities();
    return res;
  },

  async refreshMcpCatalog() {
    const list = await window.overcli.invoke('mcp:listCatalog');
    set({ mcpCatalog: list });
  },

  async installMcpCatalogEntry(id, targets, secrets) {
    const res = await window.overcli.invoke('mcp:installCatalog', { id, targets, secrets });
    if (res.ok) {
      await get().refreshMcpCatalog();
      await get().refreshCapabilities();
    }
    return res;
  },

  async uninstallMcpCatalogEntry(id, targets) {
    const res = await window.overcli.invoke('mcp:uninstallCatalog', { id, targets });
    if (res.ok) {
      await get().refreshMcpCatalog();
      await get().refreshCapabilities();
    }
    return res;
  },

  async loginMcpServer(cli, name) {
    return window.overcli.invoke('mcp:login', { cli, name });
  },

  // Not cached in the store: the panel is short-lived and `~/.aws/config`
  // can change under us between openings.
  async listAwsSsoTargets() {
    return window.overcli.invoke('aws:listSsoTargets');
  },

  async awsSsoLogin(target, kind, mode) {
    return window.overcli.invoke('aws:ssoLogin', { target, kind, ...(mode ? { mode } : {}) });
  },

  async awsSsoLogout() {
    return window.overcli.invoke('aws:ssoLogout');
  },

  async awsUseProfile(server, profile) {
    return window.overcli.invoke('aws:useProfile', { server, profile });
  },

  /// Save a version at a boundary — a kept rewrite, documents arriving, a
  /// finished run. Fire-and-forget on purpose: a checkpoint that fails must
  /// never interrupt the thing the user was actually doing, and "nothing
  /// changed" is the ordinary case rather than an error.
  async checkpointProject(projectPath, message) {
    if (!projectPath) return { ok: false };
    try {
      return await window.overcli.invoke('versions:checkpoint', { projectPath, message });
    } catch {
      // Best effort by design.
      return { ok: false };
    }
  },

  /// Bumped after `versions:restore` so any open editor re-reads from disk
  /// instead of auto-saving its pre-restore buffer back over the file.
  noteVersionsRestored(projectPath) {
    // `git read-tree -u --reset` rewrites the WHOLE working tree, so every
    // buffer under this project is stale — not only the file on screen.
    // A buffer left behind gets re-shown on the next tab click and auto-saved
    // back over the restored file, silently undoing the restore.
    const dirtyFiles = { ...get().dirtyFiles };
    for (const key of Object.keys(dirtyFiles)) {
      if (!isPathUnder(key, projectPath)) continue;
      dropBuffer(key);
      delete dirtyFiles[key];
    }
    set((s) => ({ dirtyFiles, versionRestoreToken: s.versionRestoreToken + 1 }));
  },

  /// Hand a document to the chat instead of building a second, weaker chat
  /// inside the editor. The bar below a document is a COMMAND surface — one
  /// instruction, one rewrite, one review — and it genuinely cannot answer
  /// "what does this say about pricing?". The conversation that can already
  /// exists, with Read tools pointed at this project; all that was missing
  /// was the door.
  askAboutDocument(filePath) {
    const state = get();
    const owner = state.projects.find((p) => isPathUnder(filePath, p.path));
    // Not every document the pane can open lives in a project: worker and
    // flow output is written outside every project root, and the ask bar is
    // offered for markdown ANYWHERE. Falling out of the function there made
    // the button dead — a click with no reaction, which reads as broken
    // rather than as unsupported. So when no project owns the file we still
    // open a chat, in whatever project is in context, and hand it the
    // absolute path: a Read tool can open that just as well as an @-mention.
    const project =
      owner ??
      state.projects.find((p) =>
        p.conversations.some((c) => c.id === state.selectedConversationId),
      ) ??
      state.projects.find((p) => p.id === state.focusedProjectId) ??
      state.projects[0];
    if (!project) return;
    const reference = owner ? `@${filePath.slice(owner.path.length + 1)}` : `\`${filePath}\``;
    // Seeded, not sent: the user still says what they actually want to know.
    get().setDraft('__welcome__', `About ${reference} — `);
    get().startNewConversation(project.id);
  },

  /// Recompute the paths `uiSlice` consults. Called wherever the project
  /// list changes, so "is this file in an everyday project?" has one answer
  /// across the app instead of one per call site.
  /// Ask each project's own folder whether it is an everyday project, and
  /// adopt the answer. This is what survives a reinstall, a second machine,
  /// or a folder handed to someone else — the store's own flag does not.
  async syncProjectMarkers() {
    const projects = get().projects;
    if (projects.length === 0) return;
    let marks: Record<string, boolean> | undefined;
    try {
      marks = await window.overcli.invoke('fs:syncProjectMarkers', {
        projects: projects.map((p) => ({ path: p.path, everyday: p.everyday })),
      });
    } catch {
      return;
    }
    // A missing or malformed reply means "learned nothing", never a crash:
    // this runs on every load, and a project's everyday-ness is not worth
    // taking the store down for.
    if (!marks || typeof marks !== 'object') return;
    let changed = false;
    const next = projects.map((p) => {
      const marked = marks[p.path];
      if (marked === undefined || marked === (p.everyday === true)) return p;
      changed = true;
      return { ...p, everyday: marked };
    });
    if (changed) {
      set({ projects: next });
      void get().saveProjects();
    }
    get().refreshEverydayRoots();
  },

  refreshEverydayRoots() {
    const roots = get().projects.filter(isEverydayProject).map((p) => p.path);
    const prev = get().everydayRoots;
    if (prev.length === roots.length && prev.every((r, i) => r === roots[i])) return;
    set({ everydayRoots: roots });
  },

  clearDocumentRevision(requestId) {
    set((s) => {
      if (!(requestId in s.documentRevisions)) return {};
      const next = { ...s.documentRevisions };
      delete next[requestId];
      return { documentRevisions: next };
    });
  },

  async refreshProjectGitStatus(projectId) {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project?.path) return;
    try {
      // `projectIsGitRepo` is a boolean and nothing here reads the diff, so
      // this asks the one-subprocess branch probe rather than
      // `git:commitStatus` (four git invocations plus a line count of every
      // untracked file). `init` fires this for EVERY project at startup —
      // with a few dozen projects the expensive version was a couple of
      // hundred git processes saturating the machine while the window was
      // still trying to paint its first conversation.
      const res = await window.overcli.invoke('git:currentBranch', { cwd: project.path });
      // A probe that never ran tells us nothing. Recording its `false` as
      // fact is how a real repo ends up wearing the non-code framing
      // ("What can we dig into in overdb?", the everyday-project offer) for
      // the life of the window: `init` fires this for every project at once,
      // one spawn each, and nothing re-probes afterwards. Leave the entry
      // untouched — `undefined` already means "assume code project".
      if (res.probeFailed) return;
      set((s) => ({
        projectIsGitRepo: { ...s.projectIsGitRepo, [projectId]: !!res.isRepo },
      }));
    } catch {
      /* Same reasoning: an IPC that threw is an unanswered probe, not a
         verdict. Leave whatever we knew before. */
    }
  },

  async refreshGitStatus(conversationId) {
    const s = get();
    let cwd: string | null = null;
    for (const p of s.projects) {
      const c = p.conversations.find((x) => x.id === conversationId);
      if (c) {
        cwd = c.worktreePath ?? p.path;
        break;
      }
    }
    // Either the workspace's member projects (plain workspace conv) or
    // the coordinator's member worktrees (workspace agent). Both are
    // aggregated by `git:workspaceCommitStatus`, which runs commitStatus
    // in each listed path and prefixes the returned paths with `name/`.
    let workspaceProjects: Array<{ name: string; path: string }> | null = null;
    if (!cwd) {
      for (const w of s.workspaces) {
        const c = (w.conversations ?? []).find((x) => x.id === conversationId);
        if (!c) continue;
        if (c.worktreePath) {
          cwd = c.worktreePath;
        } else if (c.adoptedWorkspaceWorktrees?.length) {
          workspaceProjects = c.adoptedWorkspaceWorktrees.map((t) => ({
            name: t.name,
            path: t.worktreePath,
          }));
        } else if (c.workspaceAgentMemberIds?.length) {
          workspaceProjects = collectCoordinatorMembers(s.projects, c.workspaceAgentMemberIds).map(
            (m) => ({ name: m.name, path: m.worktreePath }),
          );
        } else {
          const projs = w.projectIds
            .map((pid) => s.projects.find((p) => p.id === pid))
            .filter((p): p is NonNullable<typeof p> => !!p && !!p.path)
            .map((p) => ({ name: p.name, path: p.path }));
          workspaceProjects = workspaceSymlinkNames(projs);
        }
        break;
      }
    }
    let res;
    if (workspaceProjects) {
      res = await window.overcli.invoke('git:workspaceCommitStatus', {
        projects: workspaceProjects,
      });
    } else if (cwd) {
      res = await window.overcli.invoke('git:commitStatus', { cwd });
    } else {
      return;
    }
    set((state) => ({
      gitStatusByConv: { ...state.gitStatusByConv, [conversationId]: res },
    }));
  },

  ingestMainEvent(event) {
    if (event.type === 'conversationPoppedOut') {
      set((s) => ({
        poppedOutConversationIds: event.out
          ? s.poppedOutConversationIds.includes(event.id)
            ? s.poppedOutConversationIds
            : [...s.poppedOutConversationIds, event.id]
          : s.poppedOutConversationIds.filter((id) => id !== event.id),
      }));
      return;
    }
    if (event.type === 'conversationChangesFromWindow') {
      // Main window only: a conversation window's edits, to apply and save.
      if (isPopoutWindow) return;
      const s = get();
      const out = applyConversationChanges(s.projects, s.workspaces, event.changes);
      if (!out.changed) return;
      set({ projects: out.projects, workspaces: out.workspaces });
      void saveConversationState(get);
      return;
    }
    if (event.type === 'conversationSynced') {
      // Conversation window only: its conversation as the main window saved
      // it. That copy wins, and becomes what the next diff is taken against.
      if (event.conversation.id !== popoutConversationId) return;
      mutateConversation(set, get, event.conversation.id, () => event.conversation);
      noteSyncedConversation(event.conversation);
      return;
    }
    if (event.type === 'uiScaleChanged') {
      // Main already saved it; only the in-memory copy needs to follow.
      set((s) => ({ settings: { ...s.settings, uiScale: event.uiScale } }));
      return;
    }
    if (event.type === 'orgServers') {
      // Main owns the org server list (org/orgServers.ts): keep this copy in
      // step, so the next settings save carries the same.
      set((s) => ({ settings: { ...s.settings, orgServers: event.servers, orgDefaultServerId: event.defaultId, orgServerUrl: event.orgServerUrl } }));
      return;
    }
    if (event.type === 'orgSignIn' && event.orgServerUrl) {
      // Likewise the org address a sign-in saved, or the next settings save
      // from here would write the stale copy back over it.
      set((s) => ({ settings: { ...s.settings, orgServerUrl: event.orgServerUrl } }));
      return;
    }
    if (event.type === 'documentRevise') {
      set((s) => ({
        documentRevisions: { ...s.documentRevisions, [event.requestId]: event.text },
      }));
      return;
    }
    if (event.type === 'stream') {
      // Pull the most recent system:init info out of this batch BEFORE we
      // commit state — the slash-commands, MCP-servers, and plugins
      // sheets all read `lastInit` and without this they silently stay
      // empty because the init event only arrives on the first turn.
      let initForGlobal: SystemInitInfo | undefined;
      for (const e of event.events) {
        if (e.kind.type === 'systemInit') initForGlobal = e.kind.info;
      }
      useRunnersStore.getState().patchRunner(event.conversationId, (runner) => {
        // Split subagent events (parentToolUseId set by the Claude
        // parser) out of the main transcript so they only feed the
        // SubagentDrawer's per-parent buckets.
        const mainIncoming: StreamEvent[] = [];
        const subBuckets: Record<string, StreamEvent[]> = {};
        // Background Workflow/Task progress arrives out-of-band keyed by
        // tool_use id; fold it into taskProgressByToolUse rather than the
        // main transcript so the inline WorkflowCard can render it live.
        let nextTaskProgress = runner.taskProgressByToolUse;
        for (const e of event.events) {
          if (e.kind.type === 'taskProgress') {
            const info = e.kind.info;
            if (nextTaskProgress === runner.taskProgressByToolUse) {
              nextTaskProgress = { ...runner.taskProgressByToolUse };
            }
            nextTaskProgress[info.toolUseId] = mergeTaskProgress(
              nextTaskProgress[info.toolUseId],
              info,
            );
          } else if (e.parentToolUseId) {
            (subBuckets[e.parentToolUseId] ??= []).push(e);
          } else {
            mainIncoming.push(e);
          }
        }
        const nextEvents = mergeIncomingEvents(runner.events, mainIncoming);
        let nextSubagentEvents = runner.subagentEvents;
        if (Object.keys(subBuckets).length > 0) {
          nextSubagentEvents = { ...runner.subagentEvents };
          for (const [parentId, batch] of Object.entries(subBuckets)) {
            nextSubagentEvents[parentId] = mergeIncomingEvents(
              nextSubagentEvents[parentId] ?? [],
              batch,
            );
          }
        }
        const pending = new Set(runner.pendingLocalUserIds);
        for (const e of event.events) {
          if (e.kind.type === 'localUser') pending.delete(e.id);
        }
        let currentModel = runner.currentModel;
        for (const e of event.events) {
          if (e.kind.type === 'systemInit' && e.kind.info.model) {
            currentModel = e.kind.info.model;
          }
        }
        // Context meter. Folded off `mainIncoming` (not `event.events`) so
        // a subagent's own window can't be mistaken for this
        // conversation's, and after `currentModel` is resolved so a batch
        // that carries both init and result picks the right usage entry.
        const context = foldContextUsage(
          { tokens: runner.contextTokens, window: runner.contextWindow },
          mainIncoming,
          currentModel,
        );
        return {
          events: nextEvents,
          subagentEvents: nextSubagentEvents,
          taskProgressByToolUse: nextTaskProgress,
          pendingLocalUserIds: pending,
          currentModel,
          contextTokens: context.tokens,
          contextWindow: context.window,
        };
      });
      if (initForGlobal) set({ lastInit: initForGlobal });
    } else if (event.type === 'running') {
      const wasRunning = getRunner(event.conversationId)?.isRunning ?? false;
      const justCompleted = wasRunning && !event.isRunning;
      const justStarted = !wasRunning && event.isRunning;
      const completedAt = justCompleted ? Date.now() : justStarted ? null : undefined;
      // The biggest checkpoint boundary of all: an agent just finished
      // changing this person's documents. Without it, a turn that rewrote
      // sixteen files leaves them all sitting as one undifferentiated "new
      // change" with nothing in the history to go back to.
      if (justCompleted) {
        const owner = get().projects.find((p) =>
          p.conversations.some((c) => c.id === event.conversationId),
        );
        const project = owner && isEverydayProject(owner) ? owner : undefined;
        const conv = owner?.conversations.find((c) => c.id === event.conversationId);
        // A code project gets no checkpoint — overcli must never commit
        // someone's repo for them — so there is no version to read "what did
        // this turn make?" off. The turn itself is the record: if it WROTE a
        // document, that document is the answer it just handed back, and
        // leaving the user to find the path in the transcript is the same
        // hunt the everyday reveal exists to remove.
        if (owner && !project && conv && !conv.worktreePath && !get().openFilePath) {
          const runner = getRunner(event.conversationId);
          const doc = runner?.runningSince
            ? documentToReveal(runner.events, runner.runningSince)
            : undefined;
          if (doc) get().openFile(doc, undefined, 'preview');
        }
        // An agent conversation runs in its own worktree (see the cwd
        // resolution in `refreshGitStatus`). Nothing it wrote is in the
        // user's folder yet — it lands on merge — so checkpointing the
        // project here would capture no change and then open a document from
        // an older version, which reads as the app losing the work.
        if (project && conv && !conv.worktreePath) {
          const title = (conv.name ?? '').trim();
          const message = title ? `Claude worked on “${title}”` : 'Claude made some changes';
          // Checkpoint first, then show what it made. Having to ask "what is
          // the file?" after a turn that wrote sixteen of them is the whole
          // problem — the answer should already be on screen.
          void (async () => {
            const saved = await get().checkpointProject(project.path, message);
            // Only show a document when this turn actually wrote one. A chat
            // that answered a question changes nothing, so the checkpoint is
            // skipped and `versions[0]` is still the PREVIOUS version — which
            // in a young project is the scaffold commit, i.e. the brief. That
            // is how "ask a question, get the brief opened at you" happened,
            // every turn, for as long as nothing else had been written.
            if (!saved.ok) return;
            // Never yank someone off a file they are already reading.
            if (get().openFilePath) return;
            const latest = await window.overcli.invoke('versions:list', {
              projectPath: project.path,
              limit: 1,
            });
            if (!latest.ok || latest.versions.length === 0) return;
            const pick = pickDocumentToShow(latest.versions[0].files.map((f) => f.path));
            // Rendered, not split. A document you are being SHOWN is one to
            // read — the editing half of a split is answering a question the
            // user has not asked yet, and for markdown it lands them in
            // syntax rather than in the thing that was written. Opening one
            // yourself still respects the everyday split default; this is the
            // one path where the app chose the file, not the person.
            if (pick) get().openFile(`${project.path}/${pick}`, undefined, 'preview');
          })();
        }
      }
      useRunnersStore.getState().patchRunner(event.conversationId, (runner) => ({
        isRunning: event.isRunning,
        // Stamped on the idle→running edge only, so a long turn's activity
        // label churn doesn't keep pushing the reconcile grace window out.
        runningSince: !event.isRunning
          ? null
          : justStarted
            ? Date.now()
            : runner.runningSince ?? Date.now(),
        activityLabel: event.activityLabel,
        ...(completedAt !== undefined ? { completedAt } : {}),
      }));
      if (justCompleted && get().selectedConversationId === event.conversationId) {
        scheduleClearCompletion(event.conversationId, completedAt as number);
      }
      // The main window does the bookkeeping for a finished turn (it hears
      // the same events); a conversation window doing it too would notify,
      // retitle and record the branch twice.
      if (justCompleted && !isPopoutWindow) {
        // Bump lastActiveAt so the sidebar's "Active" 10-min window
        // restarts at finish time, not at the original prompt — long
        // runs were dropping off the list the instant they finished.
        const lastActiveAt = Date.now();
        mutateConversation(set, get, event.conversationId, (c) => ({ ...c, lastActiveAt }));
        // Targeted write — this is the hottest save in the app and it only
        // moves one scalar. The bulk path would clone every conversation in
        // the store across IPC to do it. Fall back to the full save only if
        // main doesn't know this conversation yet.
        void window.overcli
          .invoke('store:patchConversation', {
            id: event.conversationId,
            patch: { lastActiveAt },
          })
          .then((ok) => {
            if (!ok) return saveConversationState(get);
          })
          .catch(() => saveConversationState(get));
        // Main-side guard skips the bounce if the window is focused or
        // we already nudged in the last 10s, so this is safe to fire on
        // every completion regardless of view state.
        void window.overcli.invoke('app:notifyCompleted');
        // The turn may have switched branch; the Work list files the chat
        // under the branch it ended up on.
        void get().captureWorkBranch(event.conversationId);
        void autoNameConversation(set, get, event.conversationId);
      }
      const state = get();
      const conv = findConversation(state, event.conversationId);
      const colosseumId = conv?.colosseumId;
      if (colosseumId) {
        const colosseum = state.colosseums.find((c) => c.id === colosseumId);
        if (colosseum && colosseum.status !== 'cancelled' && colosseum.status !== 'merged') {
          const runners = getAllRunners();
          const allStopped = colosseum.contenderIds.every(
            (cid) => !(runners[cid]?.isRunning ?? false),
          );
          const nextStatus = allStopped ? 'comparing' : 'running';
          if (colosseum.status !== nextStatus) {
            set((s) => ({
              colosseums: s.colosseums.map((c) =>
                c.id === colosseumId ? { ...c, status: nextStatus } : c,
              ),
            }));
            void get().saveColosseums();
          }
        }
      }
    } else if (event.type === 'error') {
      useRunnersStore.getState().patchRunner(event.conversationId, {
        errorMessage: event.message,
        isRunning: false,
      });
    } else if (event.type === 'sessionConfigured') {
      const store = get();
      const conv = findConversation(store, event.conversationId);
      if (!conv) return;
      // For flow conversations the runtime side already captured this
      // sessionId on `FlowRun.sessionIdsByParticipant` (the synthesized
      // conv reads from there). The regular `mutateConversation` path
      // is a no-op for flow convs and the extra `saveConversationState`
      // write is wasted churn — skip it.
      if (findConvLocation(lookupSource(store), event.conversationId)?.kind === 'flow') {
        return;
      }
      mutateConversation(set, get, event.conversationId, (c) => {
        const next = { ...c, sessionId: event.sessionId };
        if (event.rolloutPath) {
          const existing = c.codexRolloutPaths ?? [];
          // Append to the list (not replace) — codex proto spawns a fresh
          // rollout every subprocess; we want to merge them on history load.
          if (existing[existing.length - 1] !== event.rolloutPath) {
            next.codexRolloutPaths = [...existing, event.rolloutPath];
          }
          next.codexRolloutPath = event.rolloutPath;
        }
        return next;
      });
      void saveConversationState(get);
    } else if (event.type === 'reviewerSessionConfigured') {
      // Persist the captured reviewer session id on the conversation so
      // the next review can resume the same warm thread — survives app
      // restart. Keyed by reviewer backend; today only `claude` fires
      // this, but the keyed shape leaves room for codex/others later.
      const store = get();
      const conv = findConversation(store, event.conversationId);
      if (!conv) return;
      mutateConversation(set, get, event.conversationId, (c) => {
        const ids = { ...(c.reviewerSessionIds ?? {}) };
        ids[event.reviewBackend] = event.sessionId;
        return { ...c, reviewerSessionIds: ids };
      });
      void saveConversationState(get);
    } else if (event.type === 'codexRuntimeMode') {
      useRunnersStore.getState().patchRunner(event.conversationId, {
        codexRuntimeMode: event.mode,
        codexSandboxMode: event.sandbox,
        codexApprovalPolicy: event.approval,
      });
    } else if (event.type === 'syntheticPrompt') {
      // Record the hash on the conversation so history replay can skip
      // the matching `role: 'user'` entry the primary CLI persisted —
      // otherwise the wrapped reviewer feedback resurfaces as a
      // misattributed user-style bubble after restart.
      mutateConversation(set, get, event.conversationId, (c) => {
        const existing = c.syntheticPrompts ?? [];
        if (existing.includes(event.hash)) return c;
        return { ...c, syntheticPrompts: [...existing, event.hash] };
      });
      void saveConversationState(get);
    } else if (event.type === 'ollamaServerStatus') {
      set({ ollamaServerStatus: event.status });
    } else if (event.type === 'flowRunUpdate') {
      // Lazy import to avoid a circular ref between store.ts and flowsStore.
      void import('./flowsStore').then(({ useFlowsStore }) => {
        useFlowsStore.getState().applyRunUpdate(event.run);
      });
    } else if (event.type === 'flowArtifactProduced') {
      void import('./flowsStore').then(({ useFlowsStore }) => {
        const s = useFlowsStore.getState();
        const run = s.runs[event.runId];
        if (!run) return;
        s.applyRunUpdate({
          ...run,
          artifacts: { ...run.artifacts, [event.artifact.name]: event.artifact },
        });
      });
    } else if (event.type === 'flowRunDeleted') {
      const runKey = runTabKey(event.runId);
      if (get().conversationTabs.includes(runKey)) {
        set((s) => ({ conversationTabs: s.conversationTabs.filter((t) => t !== runKey) }));
      }
      void import('./flowsStore').then(({ useFlowsStore }) => {
        useFlowsStore.getState().removeRun(event.runId);
      });
    } else if (event.type === 'flowLaunchProgress') {
      void import('./flowsStore').then(({ useFlowsStore }) => {
        useFlowsStore.getState().setLaunchProgress(event.projectPath, {
          completed: event.completed,
          total: event.total,
          message: event.message,
        });
      });
    } else if (event.type === 'orchestrationUpdate') {
      void import('./orchestratorStore').then(({ useOrchestratorStore }) => {
        useOrchestratorStore.getState().applyOrchestrationUpdate(event.orchestration);
      });
      useStore.getState().noteWorkerErrandUpdate(event.orchestration);
    } else if (event.type === 'orchestrationDeleted') {
      void import('./orchestratorStore').then(({ useOrchestratorStore }) => {
        useOrchestratorStore.getState().removeOrchestration(event.id);
      });
    } else if (event.type === 'orchestrationProducerProgress') {
      // Worker shift-planning turns stream to the Workers pane; only the
      // user's own Ask-pane turns feed the orchestrator's producer view.
      if (event.workerId) {
        const workerId = event.workerId;
        void import('./workersStore').then(({ useWorkersStore }) => {
          useWorkersStore.getState().applyShiftProgress(workerId, event.text, event.tools);
        });
      } else {
        void import('./orchestratorStore').then(({ useOrchestratorStore }) => {
          useOrchestratorStore.getState().applyProducerProgress(event.text, event.tools);
        });
      }
    } else if (event.type === 'workerShiftProgress') {
      void import('./workersStore').then(({ useWorkersStore }) => {
        useWorkersStore.getState().setShiftActive(event.workerId, event.active, event.task, event.warm);
      });
    } else if (event.type === 'scheduleUpdate') {
      void import('./schedulesStore').then(({ useSchedulesStore }) => {
        useSchedulesStore.getState().applyUpdate(event.schedule, event.nextFireAt);
      });
    } else if (event.type === 'scheduleDeleted') {
      void import('./schedulesStore').then(({ useSchedulesStore }) => {
        useSchedulesStore.getState().removeLocal(event.id);
      });
    } else if (event.type === 'workerUpdate') {
      // Anything that moves a worker forward can also have filed something
      // into its cabinet, and the per-item deliverables cache never expires
      // on its own. Drop this worker's entries so open rows re-read.
      void import('./deliverablesCache').then(({ invalidateDeliverables }) =>
        invalidateDeliverables(event.worker.id),
      );
      void import('./workersStore').then(({ useWorkersStore }) => {
        useWorkersStore.getState().applyUpdate(event.worker, event.nextShiftAt, event.scorecard);
      });
    } else if (event.type === 'treasuryUpdate') {
      void import('./workersStore').then(({ useWorkersStore }) => {
        useWorkersStore.getState().applyTreasury(event.treasury, event.allocation);
      });
    } else if (event.type === 'workersAway') {
      void import('./workersStore').then(({ useWorkersStore }) => {
        useWorkersStore.getState().applyAway(event.away);
      });
    } else if (event.type === 'workerHandoffs') {
      void import('./workersStore').then(({ useWorkersStore }) => {
        useWorkersStore.getState().applyHandoffs(event.handoffs);
      });
    } else if (event.type === 'teamUpdate') {
      void import('./teamsStore').then(({ useTeamsStore }) => {
        const before = useTeamsStore.getState().teams[event.team.id];
        useTeamsStore.getState().applyTeam(event.team);
        // A new member may be a worker main just hired for the team, whose
        // flows main wrote straight to disk: the library mirror has to read
        // them before the worker's settings can show them.
        const known = new Set(before?.members.map((m) => m.workerId));
        if (event.team.members.some((m) => !known.has(m.workerId))) {
          void useFlowsStore.getState().reload(get().projects.map((p) => p.path));
        }
      });
    } else if (event.type === 'teamDeleted') {
      void import('./teamsStore').then(({ useTeamsStore }) => {
        useTeamsStore.getState().removeTeamLocal(event.id);
      });
    } else if (event.type === 'teamTaskUpdate') {
      void import('./teamsStore').then(({ useTeamsStore }) => {
        useTeamsStore.getState().applyTask(event.task);
      });
    } else if (event.type === 'teamTaskProgress') {
      void import('./teamsStore').then(({ useTeamsStore }) => {
        useTeamsStore.getState().applyProgress(event.taskId, event.stage, event.tail, event.chars);
      });
    } else if (event.type === 'teamTaskDeleted') {
      void import('./teamsStore').then(({ useTeamsStore }) => {
        useTeamsStore.getState().removeTaskLocal(event.id);
      });
    } else if (event.type === 'workerDeleted') {
      void import('./workersStore').then(({ useWorkersStore }) => {
        useWorkersStore.getState().removeLocal(event.id);
      });
    } else if (
      // The rebind marker also reaches the log as a line; the event itself
      // moves the row's branch chip without waiting for the rebind to finish.
      event.type === 'serviceStatus' ||
      event.type === 'serviceLines' ||
      event.type === 'serviceRebound'
    ) {
      // Services are long-lived runtime shared by the whole workspace, so
      // they live in their own store — see servicesStore.ts.
      void import('./servicesStore').then(({ useServicesStore }) => {
        const store = useServicesStore.getState();
        if (event.type === 'serviceStatus') store.ingestStatus(event.workspaceId, event.runtime);
        else if (event.type === 'serviceRebound') store.ingestRebound(event.workspaceId, event.serviceId, event.to);
        else store.ingestLines(event.workspaceId, event.serviceId, event.lines);
      });
    }
  },
}));

function buildWorkspaceDocsPrompt(args: { topic: string; projectNames: string[] }): string {
  const repoList = args.projectNames.length
    ? args.projectNames.map((n) => `- \`${n}\``).join('\n')
    : '- (the repos in this workspace)';
  return [
    `You are a documentation agent. The user wants end-user documentation for the following feature/topic:`,
    ``,
    `> ${args.topic.split('\n').join('\n> ')}`,
    ``,
    `Your cwd is a workspace symlink root containing these member repos (each reachable as a top-level directory):`,
    ``,
    repoList,
    ``,
    `This feature likely spans more than one repo. **Do not edit files and do not commit anywhere.** Output everything as markdown in this chat.`,
    ``,
    `Investigate first:`,
    ``,
    `1. Search each repo for code related to the topic — names, routes, types, config keys, migrations, UI components. Cast a wide net, then narrow.`,
    `2. For each piece you find, read enough surrounding code to understand what the user-facing contract is: CLI flags, HTTP endpoints, UI controls, library exports, config shape.`,
    `3. Work out how the pieces connect across repos (who calls whom, shared schemas, published packages consumed by siblings).`,
    `4. If you can't find the feature in any repo, say so plainly and ask the user for a hint (a file path, a function name, a branch) rather than inventing content.`,
    ``,
    `Then produce **end-user documentation for this feature**. Structure:`,
    ``,
    `- **Overview** — what the feature is and why it exists, in plain language (2–4 sentences).`,
    `- **How to use it** — the concrete steps an end user follows, end-to-end. Call out which repo/service each step touches when it matters.`,
    `- **Configuration / options** — every user-facing setting or flag the feature exposes. Name, default, effect, which repo it lives in.`,
    `- **Cross-repo flow** — a brief diagram-in-prose (or fenced sketch) showing how the repos cooperate for this feature.`,
    `- **What changed for existing users** — migration notes, behavior deltas, anything that could surprise someone who knew the old flow.`,
    `- **Limitations & known edge cases** — what it doesn't do, rough edges, follow-ups.`,
    ``,
    `Write for end users of the product, not contributors. Keep it skimmable and well-formatted markdown. Cite file:line for specific behavior.`,
  ].join('\n');
}

/// Persist both the projects and workspaces slices. Every path that
/// calls `mutateConversation` needs this, since the conversation might
/// live inside a workspace — saving only projects drops updates like
/// `sessionId`, `turnCount`, model, and settings for workspace
/// conversations on reload (symptom: empty chat pane after clicking a
/// workspace conversation you'd been working in).
/// Renderer-side coalescing window for the two bulk saves.
///
/// `store:saveProjects` structured-clones every project and every
/// conversation across the IPC boundary — hundreds of KB, serialized on the
/// renderer's own thread before main ever sees it. There are ~55 call sites
/// and several can fire per completed turn, so bursts of them stalled the UI
/// on the clone alone. Each key keeps at most one scheduled write; callers
/// arriving inside the window await that same write. The payload is read at
/// fire time rather than call time, so a coalesced write still carries the
/// newest state — collapsing N writes into one loses nothing.
const SAVE_COALESCE_MS = 250;

const pendingSaves = new Map<string, { promise: Promise<void>; fire: () => void }>();

function coalescedSave(key: string, run: () => Promise<unknown>): Promise<void> {
  const existing = pendingSaves.get(key);
  if (existing) return existing.promise;
  let timer: ReturnType<typeof setTimeout>;
  let fired = false;
  let fire = () => {};
  const promise = new Promise<void>((resolve) => {
    const go = () => {
      if (fired) return;
      fired = true;
      clearTimeout(timer);
      pendingSaves.delete(key);
      void Promise.resolve(run())
        .catch(() => undefined)
        .then(() => resolve());
    };
    fire = go;
    timer = setTimeout(go, SAVE_COALESCE_MS);
  });
  pendingSaves.set(key, { promise, fire });
  return promise;
}

/// Fire every scheduled save immediately. Used on window teardown so a
/// reload inside the coalescing window can't strand the last mutation.
export function flushPendingSaves(): void {
  for (const entry of Array.from(pendingSaves.values())) entry.fire();
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushPendingSaves);
}

/// Whether a settings change can plausibly change a backend's health badge:
/// a different binary path, or a backend enabled/disabled. Everything else
/// (widths, theme, model defaults, toggles) leaves the CLIs exactly as they
/// were, so re-probing them is pure stall.
export function backendSettingsChanged(prev: AppSettings, next: AppSettings): boolean {
  if (prev === next) return false;
  const keys = new Set([
    ...Object.keys(prev.backendPaths ?? {}),
    ...Object.keys(next.backendPaths ?? {}),
  ]);
  for (const k of keys) {
    if ((prev.backendPaths as Record<string, unknown>)?.[k] !==
        (next.backendPaths as Record<string, unknown>)?.[k]) {
      return true;
    }
  }
  const flags = new Set([
    ...Object.keys(prev.disabledBackends ?? {}),
    ...Object.keys(next.disabledBackends ?? {}),
  ]);
  for (const k of flags) {
    if ((prev.disabledBackends as Record<string, unknown>)?.[k] !==
        (next.disabledBackends as Record<string, unknown>)?.[k]) {
      return true;
    }
  }
  return false;
}

/// Turn saved tabs from disk back into live tab objects. View mode and
/// highlight are deliberately not persisted: a restored tab opens in File with
/// no line jump, because a line number captured days ago usually points
/// somewhere else by now. A restored .md or .tsx still lands in Preview, since
/// that is its natural default; the per-extension memory is session-scoped and
/// so is empty at hydration time.
export function hydrateFileTabs(
  persisted: PersistedFileTabs | undefined,
): Record<string, ScopeTabs> {
  if (!persisted) return {};
  const out: Record<string, ScopeTabs> = {};
  for (const [scope, entry] of Object.entries(persisted)) {
    const tabs: FileTab[] = entry.paths.slice(0, MAX_TABS_PER_SCOPE).map((p) => ({
      path: p,
      mode: defaultFileViewMode(p, false),
      highlight: null,
    }));
    if (!tabs.length) continue;
    const activePath = entry.activePath && tabs.some((t) => t.path === entry.activePath)
      ? entry.activePath
      : tabs[0].path;
    out[scope] = { tabs, activePath };
  }
  return out;
}

/// Project the tab state down to what's worth persisting. The scope on
/// screen lives in `tabs`/`openFilePath` rather than in `fileTabsByScope`
/// (it's only flushed there on a scope switch), so it's merged in here —
/// otherwise quitting without changing views would save a stale list.
export function serializeFileTabs(s: StoreState): PersistedFileTabs {
  const out: PersistedFileTabs = {};
  for (const [scope, entry] of Object.entries(s.fileTabsByScope)) {
    if (!entry.tabs.length) continue;
    out[scope] = { paths: entry.tabs.map((t) => t.path), activePath: entry.activePath };
  }
  if (s.fileScopeKey) {
    if (s.tabs.length) {
      out[s.fileScopeKey] = { paths: s.tabs.map((t) => t.path), activePath: s.openFilePath };
    } else {
      delete out[s.fileScopeKey];
    }
  }
  return out;
}

// Persist the conversation tab strip and the split. Same reasoning as the
// file tabs below; only the main window owns them.
if (typeof window !== 'undefined' && !isPopoutWindow) {
  useStore.subscribe((s, prev) => {
    if (s.conversationTabs === prev.conversationTabs && s.splitConversationId === prev.splitConversationId) {
      return;
    }
    void coalescedSave('conversationTabs', () => {
      const { conversationTabs, splitConversationId } = useStore.getState();
      return window.overcli.invoke('store:saveConversationTabs', {
        ids: conversationTabs,
        ...(splitConversationId ? { splitId: splitConversationId } : {}),
      });
    });
  });
}

// Close the tab (and the side view) of a conversation that's gone — removed,
// an agent torn down, its project dropped. One subscription instead of a line
// in each of those paths, so a new way to delete can't leave a dead tab.
if (typeof window !== 'undefined' && !isPopoutWindow) {
  useStore.subscribe((s, prev) => {
    if (s.projects === prev.projects && s.workspaces === prev.workspaces) return;
    if (s.conversationTabs.length === 0 && !s.splitConversationId) return;
    const known = new Set<UUID>();
    for (const p of s.projects) for (const c of p.conversations) known.add(c.id);
    for (const w of s.workspaces) for (const c of w.conversations ?? []) known.add(c.id);
    // Run tabs leave on `flowRunDeleted`; runs load separately from this tree.
    const tabs = s.conversationTabs.filter((id) => parseTabKey(id).kind === 'run' || known.has(id));
    const split = s.splitConversationId && known.has(s.splitConversationId) ? s.splitConversationId : null;
    if (tabs.length !== s.conversationTabs.length || split !== s.splitConversationId) {
      useStore.setState({ conversationTabs: tabs, splitConversationId: split });
    }
  });
}

/// The tab on screen: the open flow run while in Flows, else the selected
/// conversation.
export function currentTabKey(): string | null {
  const s = useStore.getState();
  const runId = useFlowsStore.getState().activeRunId;
  if (s.detailMode === 'flows' && runId) return runTabKey(runId);
  return s.selectedConversationId;
}

// Opening a flow run from anywhere — the sidebar, the palette, a launch —
// puts it in the tab strip beside the tab you were on. A worker's runs live
// on its desk, not in Flows, so they stay out.
if (typeof window !== 'undefined' && !isPopoutWindow) {
  useFlowsStore.subscribe((f, prev) => {
    const id = f.activeRunId;
    if (!id || id === prev.activeRunId) return;
    if (f.runs[id]?.workerId) return;
    const s = useStore.getState();
    const after = s.detailMode === 'flows' && prev.activeRunId ? runTabKey(prev.activeRunId) : s.selectedConversationId;
    const tabs = openTab(s.conversationTabs, runTabKey(id), after);
    if (tabs !== s.conversationTabs) useStore.setState({ conversationTabs: tabs });
  });
}

/// Restore the tab strip and split from disk, dropping conversations that
/// are gone. The restored selection is always a tab, and never also the
/// conversation beside it.
function restoreConversationTabs(state: {
  projects: Project[];
  workspaces: Workspace[];
  selectedConversationId?: UUID;
  conversationTabs?: PersistedConversationTabs;
}): Pick<StoreState, 'conversationTabs' | 'splitConversationId'> {
  const known = indexConversations(state.projects, state.workspaces);
  // Runs aren't loaded yet at this point; a run tab that has since been
  // deleted shows nothing and goes when closed.
  const exists = (id: UUID) => parseTabKey(id).kind === 'run' || known.has(id);
  let tabs = pruneTabs(state.conversationTabs?.ids ?? [], exists);
  const selected = state.selectedConversationId;
  if (selected && exists(selected)) tabs = openTab(tabs, selected, null);
  const split = state.conversationTabs?.splitId;
  return {
    conversationTabs: tabs,
    splitConversationId: split && split !== selected && exists(split) ? split : null,
  };
}

function persistSelection(id: UUID | null): void {
  if (isPopoutWindow) return;
  void window.overcli.invoke('store:saveSelection', id);
}

/// What a conversation window last agreed with main, per conversation. Its
/// saves send only what changed since (see conversationSync.ts).
let syncBaseline = new Map<UUID, Conversation>();

/// Take the tree as it stands as agreed with main — on a conversation
/// window's boot, and after each sync.
export function setConversationSyncBaseline(projects: Project[], workspaces: Workspace[]): void {
  syncBaseline = new Map([...indexConversations(projects, workspaces)].map(([id, v]) => [id, v.conversation]));
}

function noteSyncedConversation(conversation: Conversation): void {
  // The object now in the store, so the next diff sees it as unchanged.
  const live = findConversation(useStore.getState(), conversation.id);
  if (live) syncBaseline.set(conversation.id, live);
}

async function syncFromConversationWindow(get: () => StoreState): Promise<void> {
  const { projects, workspaces } = get();
  const changes = diffConversations(syncBaseline, projects, workspaces);
  setConversationSyncBaseline(projects, workspaces);
  if (changes.length) await window.overcli.invoke('conversation:syncFromWindow', { changes });
}

// Persist open tabs whenever they change. A subscription rather than a call
// in each action: opening, closing, reordering and switching scopes all end
// up here, and the 250ms coalescing window collapses the burst you get from
// an agent touching several files at once into one write. A popped-out
// window holds one scope's tabs, not the app's, so it never saves.
if (typeof window !== 'undefined' && !isPopoutWindow) {
  useStore.subscribe((s, prev) => {
    if (
      s.tabs === prev.tabs &&
      s.openFilePath === prev.openFilePath &&
      s.fileTabsByScope === prev.fileTabsByScope
    ) {
      return;
    }
    void coalescedSave('fileTabs', () =>
      window.overcli.invoke('store:saveFileTabs', serializeFileTabs(useStore.getState())),
    );
  });
}

/// Conversations with a naming turn in flight, so a quick run of finished
/// turns asks once.
const naming = new Set<UUID>();

/// Re-title a conversation from what it's about, when it's ours to name and
/// due (see `shouldRetitle`). Ticket keys and PR numbers lead the title and
/// come from the person's words and the branch, not the model. Any failure
/// leaves the name as it was — at worst the ref is still prefixed.
async function autoNameConversation(
  set: (fn: (s: StoreState) => Partial<StoreState>) => void,
  get: () => StoreState,
  id: UUID,
): Promise<void> {
  if (get().settings.autoNameConversations === false || naming.has(id)) return;
  const conv = findConversation(get(), id);
  if (!conv || conv.nameSource !== 'auto') return;
  const runner = useRunnersStore.getState().runners[id];
  if (!runner) return;

  const messages: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  for (const e of runner.events) {
    if (e.reviewer || e.parentToolUseId) continue;
    if (e.kind.type === 'localUser') messages.push({ role: 'user', text: e.kind.text });
    else if (e.kind.type === 'assistant' && !e.kind.info.isPartial && e.kind.info.text.trim()) {
      messages.push({ role: 'assistant', text: e.kind.info.text });
    }
  }
  if (!messages.some((m) => m.role === 'assistant')) return;

  const ref = leadingRef(
    findRefs(
      messages.filter((m) => m.role === 'user').map((m) => m.text),
      conv.workBranch ?? conv.branchName,
    ),
  );
  if (!shouldRetitle({ turnCount: conv.turnCount, titledAtTurn: conv.autoNamedAtTurn })) {
    // Not due for a new title, but a ticket or PR turned up: put it in
    // front of the name as it stands, no model call.
    if (refMissing(conv.name, ref)) {
      const prefixed = composeTitle(ref, conv.name);
      mutateConversation(set, get, id, (c) =>
        c.nameSource === 'auto' && c.name === conv.name ? { ...c, name: prefixed } : c,
      );
      await saveConversationState(get);
    }
    return;
  }

  const firstTitle = conv.autoNamedAtTurn === undefined;
  naming.add(id);
  let next: string | null = null;
  try {
    const res = await window.overcli.invoke('conversation:suggestTitle', {
      current: firstTitle ? null : conv.name,
      excerpt: buildExcerpt(messages),
    });
    if (res.ok && 'title' in res) next = composeTitle(ref, res.title);
    // Kept, or no model to ask: still make sure the ref leads the name.
    else if (refMissing(conv.name, ref)) next = composeTitle(ref, conv.name);
    if (!res.ok && !next) return; // try again next turn
  } catch {
    return;
  } finally {
    naming.delete(id);
  }

  const now = findConversation(get(), id);
  // Renamed by hand (or handed off) while we were asking: theirs wins.
  if (!now || now.nameSource !== 'auto' || now.name !== conv.name) return;
  mutateConversation(set, get, id, (c) =>
    next && next !== c.name
      ? { ...c, name: next, previousName: c.name, autoNamedAt: Date.now(), autoNamedAtTurn: c.turnCount }
      : { ...c, autoNamedAtTurn: c.turnCount },
  );
  await saveConversationState(get);
}

async function saveConversationState(get: () => StoreState): Promise<void> {
  await get().saveProjects();
  await get().saveWorkspaces();
}

/// Apply a mutator to one conversation, rebuilding only the project or
/// workspace that actually owns it.
///
/// The previous version mapped every project AND every workspace on every
/// call, so touching a single `lastActiveAt` minted a fresh object for all
/// 40-odd projects and invalidated every sidebar subscriber. Conversation
/// ids are unique across the tree, so stopping at the first match is
/// equivalent — and it leaves untouched groups referentially stable, which
/// is what keeps the sidebar from re-rendering wholesale on every completed
/// turn.
/// One transcript row per worker ask. The row carries only the id; the card
/// reads the ask from the conversation, so it updates as the reply lands.
function workerAskEvents(asks: readonly WorkerAsk[] | undefined): StreamEvent[] {
  return (asks ?? []).map((ask) => ({
    id: `worker-ask-${ask.id}`,
    timestamp: ask.askedAt,
    raw: '',
    kind: { type: 'workerAsk', askId: ask.id },
    revision: 0,
  }));
}

/// The thread's turns as plain text, for the context a worker is asked with.
/// Main-agent prose only: no subagent rows, no reviewer commentary.
function threadTurns(events: readonly StreamEvent[]): ThreadTurn[] {
  const turns: ThreadTurn[] = [];
  for (const e of events) {
    if (e.parentToolUseId || e.reviewer) continue;
    if (e.kind.type === 'localUser' && e.kind.text.trim()) turns.push({ who: 'user', text: e.kind.text });
    else if (e.kind.type === 'assistant' && e.kind.info.text.trim()) turns.push({ who: 'assistant', text: e.kind.info.text });
  }
  return turns;
}

function mutateConversation(
  set: (fn: (s: StoreState) => Partial<StoreState>) => void,
  _get: () => StoreState,
  id: UUID,
  mutator: (c: Conversation) => Conversation,
): void {
  set((s) => {
    let found = false;
    const projects = s.projects.map((p) => {
      if (found) return p;
      const idx = p.conversations.findIndex((c) => c.id === id);
      if (idx === -1) return p;
      found = true;
      const conversations = p.conversations.slice();
      conversations[idx] = mutator(conversations[idx]);
      return { ...p, conversations };
    });
    if (found) return { projects };

    const workspaces = s.workspaces.map((w) => {
      if (found) return w;
      const list = w.conversations ?? [];
      const idx = list.findIndex((c) => c.id === id);
      if (idx === -1) return w;
      found = true;
      const conversations = list.slice();
      conversations[idx] = mutator(conversations[idx]);
      return { ...w, conversations };
    });
    return found ? { workspaces } : {};
  });
}

/// The checkout a chat's work branch is read from, and whether other chats
/// share it. A project chat without a worktree of its own sits in the
/// project's main folder, which every such chat shares. A workspace chat
/// spans repos, so it has no one branch — unless it has a worktree of its own.
function workBranchCheckout(s: StoreState, conversationId: UUID): { cwd: string; shared: boolean } | null {
  for (const p of s.projects) {
    const c = p.conversations.find((x) => x.id === conversationId);
    if (c) return c.worktreePath ? { cwd: c.worktreePath, shared: false } : { cwd: p.path, shared: true };
  }
  const wt = s.workspaces.flatMap((w) => w.conversations ?? []).find((x) => x.id === conversationId)?.worktreePath;
  return wt ? { cwd: wt, shared: false } : null;
}

/// Per conversation, the branch its shared checkout was on when its current
/// turn began. Held as the pending read so a fast turn can still await it.
const turnStartBranch = new Map<UUID, Promise<string | null>>();

function noteTurnStartBranch(s: StoreState, conversationId: UUID): void {
  const where = workBranchCheckout(s, conversationId);
  if (!where?.shared) return;
  turnStartBranch.set(
    conversationId,
    window.overcli
      .invoke('git:currentBranch', { cwd: where.cwd })
      .then((res) => (res.isRepo && res.branch ? res.branch : null))
      .catch(() => null),
  );
}

/// Incoming stream events either append to the tail OR replace an existing
/// assistant slot whose id matches (the partial-assistant slot gets updated
/// in place during streaming so the tail bubble updates without visible
/// flicker). We identify replacements by matching ids, bump revision.
export function mergeIncomingEvents(existing: StreamEvent[], incoming: StreamEvent[]): StreamEvent[] {
  const byId = new Map<string, number>();
  existing.forEach((e, i) => byId.set(e.id, i));
  const out = [...existing];
  for (const e of incoming) {
    const idx = byId.get(e.id);
    if (idx != null) {
      const prev = out[idx];
      if (prev.kind.type === 'assistant' && e.kind.type === 'assistant') {
        const prevVisible = prev.kind.info.text.trim().length > 0;
        const nextVisible = e.kind.info.text.trim().length > 0;
        out[idx] = {
          ...e,
          firstSeenAt: prev.firstSeenAt ?? prev.timestamp,
          firstVisibleAt:
            prev.firstVisibleAt ??
            (prevVisible ? prev.timestamp : nextVisible ? e.timestamp : undefined),
          revision: prev.revision + 1,
        };
      } else {
        out[idx] = { ...e, revision: prev.revision + 1 };
      }
    } else {
      byId.set(e.id, out.length);
      const visible = e.kind.type === 'assistant' && e.kind.info.text.trim().length > 0;
      out.push(
        e.kind.type === 'assistant'
          ? {
              ...e,
              firstSeenAt: e.firstSeenAt ?? e.timestamp,
              firstVisibleAt: e.firstVisibleAt ?? (visible ? e.timestamp : undefined),
            }
          : e,
      );
    }
  }
  return out;
}
