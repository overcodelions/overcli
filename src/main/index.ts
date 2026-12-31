// 2026-04-18
// Updated 2026-04-18.
// Electron main process entry. Creates the single main window and
// registers every IPC handler the renderer invokes. Main-process state
// lives here — the Store, the RunnerManager, health probes, stats.

// First, before anything can read the userData path. See devProfile.ts.
import { codexReachesBedrock, servedByBedrock } from './backends/ergo';
import { effectiveScopes } from '../shared/flows/toolScope';
import { runHoldingCheckout, worksInThreadCheckout } from '../shared/workerMentions';
import './devProfile';
import { randomUUID } from 'node:crypto';

import { app, BrowserWindow, dialog, ipcMain, powerMonitor, session, shell, Menu, nativeTheme } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { Store, flushStoreSync } from './store';
import { isAgentWrittenPath, recordWritesFromEvents } from './writtenPaths';
import { isOpenedFile, noteOpenedFile } from './openedFiles';
import { RunnerManager } from './runner';
import { SymbolLookupManager, resolveSearchRoot } from './symbolLookup';
import { loadClaudeSubagentHistory, loadHistory, migrateClaudeSessionCwd } from './history';
import {
  probeBackendHealth,
  healthyBackends,
  invalidateHealthCache,
  listInstalledReviewers,
  resolveBackendPath,
} from './health';
import { primeBackendUpdates } from './backendUpdater';
import {
  runGit,
  createWorktreeAsync,
  createReviewWorktree,
  worktreeForBranch,
  listLinkedWorktrees,
  promoteReviewWorktree,
  switchProjectToBranch,
  switchBranch,
  releaseWorktree,
  removeWorktreeAsync,
  checkoutAgentLocally,
  detectBaseBranch,
  listBaseBranches,
  listBaseBranchesFresh,
  mergeAgent,
  rebaseAgent,
  pushBranch,
  openPR,
  worktreeStatus,
  worktreeDiff,
  rescueMainTree,
  commitStatus,
  worktreeChanges,
  resolveDiffBase,
  currentBranch,
  currentBranchAsync,
  restoreFileToHead,
  workspaceCommitStatus,
  commitAll,
  workspaceCommitAll,
  initRepo,
  removeRepoHistory,
  gitAvailability,
  gitInstallCommand,
  forgetGitAvailability,
  originRemote,
} from './git';
import { fastForwardRepo, putBackEdits, repoEditDiff, repoEdits, repoSyncStatus, stashAndMove, switchToDefault } from './repoSync';
import { copyIntoProject, createEverydayProject, setEverydayMarker, syncProjectMarkers } from './everydayProject';
import { inspectFolder } from './childRepos';
import { ensureScratchFolder } from './scratchFolder';
import { newConversationInItems, newConversationMenuKey } from './newConversationMenu';
import { isDocumentLikePath } from '../shared/everydayProjects';
import { createBlankDocument, createDocumentFromPrompt, listDocuments, reviseDocument } from './documents';
import { suggestConversationTitle } from './conversationTitle';
import { askForCommand, readShellHistory } from './terminalAssist';
import {
  checkpointProject,
  checkpointStatusPorcelain,
  listVersions,
  restoreVersion,
  restoreVersionFile,
} from './versions';
import { commitAllAsync, readVersionDiff } from './git';
import { scanWorktrees, sweepWorktrees, missingManagedWorktrees, conversationWorktreeStates } from './worktreeSweep';
import { flowRunClaims } from './flowRunClaims';
import { scanOrphanTranscripts, removeOrphanTranscripts } from './transcriptSweep';
import { computeStatsOffThread, stopStatsWorker } from './statsService';
import { readClaudeUsage, refreshClaudeUsage } from './claudeUsage';
import { scanCapabilities } from './capabilities';
import { recordMcpSeenFromEvent } from './flows/mcpToolCache';
import { ensureMcpSeen } from './flows/mcpProbe';
import { routeErrand } from './flows/workerRouter';
import { findBrowser, openInBrowser } from './openInBrowser';
import { addMcpServerToTargets, isMcpCli, readMcpServer, writeMcpServer } from './mcpConfig';
import { listMcpCatalog, installMcpCatalogEntry, uninstallMcpCatalogEntry } from './mcpCatalog';
import { loginCodexMcp } from './mcpLogin';
import { listAwsMcpServers, setAwsMcpProfile } from './awsMcpServers';
import { isSafeAwsName, readAwsAuthOverview } from './awsProfiles';
import { awsServerStatus, probeAwsProfile } from './awsStatus';
import {
  awsEnv,
  awsSsoLoginCommand,
  awsSsoLogoutCommand,
  resolveAwsBinary,
  runAwsSsoLogin,
  runAwsSsoLogout,
} from './awsSsoLogin';
import { backendNeedsShell, buildBackendEnv } from './backendPaths';
import { resolveFilePath as resolveFilePathIn, resolveWriteTarget } from './resolveFilePath';
import { isLaunchableFile } from './externalOpen';
import { listFileEntriesAsync, listFileEntriesSync, listFileTreeAsync, type WalkResult } from './fileWalk';
import { FileSearchCoordinator } from './fileSearch';
import { closeAllTreeWatchers, noteRelistCost, unwatchTree, watchTree } from './fileTreeWatch';
import { HandoffInbox, defaultInboxDir } from './handoffInbox';
import { ConnectionsInbox, defaultConnectionsDir } from './overdbInbox';
import { ApisInbox, defaultApisDir } from './overapiInbox';
import { loadWorkLog } from './work/workLog';
import { lookupPrs } from './work/prLookup';
import { searchPrompts, warmPromptIndex } from './work/promptIndex';
import { loadRunTranscript } from './work/runTranscript';
import { branchStatuses } from './work/branchStatus';
import { ticketBranches } from './work/ticketBranches';
import { readHtmlPreviewAssets } from './htmlPreviewAssets';
import { convertOfficeToPreview, officeFamilyForExtension } from './officePreview';
import { buildReactPreviewBundle } from './reactPreviewBundle';
import {
  handlePreviewProtocol,
  publishPreviewDocument,
  registerPreviewScheme,
  type PreviewPolicy,
} from './previewProtocol';
import {
  listMarketplaceSkills,
  installMarketplaceSkill,
  uninstallMarketplaceSkill,
  uninstallSkillByPath,
} from './skillsCatalog';
import {
  OLLAMA_CATALOG,
  brewManagesOllama,
  detectHardware,
  detectOllama,
  deleteModel,
  installOllama,
  ollamaServer,
  pullModel,
} from './ollama';
import { deleteOllamaSession } from './ollamaStore';
import { auditOllama, updateOllama } from './ollamaSecurity';
import { clearSilentLog, listSilentLog, log, type LogLevel } from './diagnostics';
import { StatusSurface } from './statusSurface';
import { DEFAULT_STATUS_PREFS, type StatusAction, type StatusPrefsPatch, type StatusSummary } from '../shared/statusSurface';
import { checkBeforeQuit, initAutoUpdater, refreshUpdateChannel, quitAndInstall, updateStatus } from './updater';
import { getWhatsNew, markWhatsNewSeen, seedWhatsNewBaseline } from './whatsNew';
import { host } from './host';
import { ServicesManager, fsRepoReader, importFile as importServicesFile } from './services/manager';
import { detectServices } from './services/detect';
import { parseSharedStack } from './services/stackShare';
import { clearCache, controlMachineService, listMachineServices } from './services/machineServices';
import { splitSuggestedCommand, tidySuggestion } from './services/askModel';
import { shellEnv } from './services/shellEnv';
import { electronSecretCipher, installElectronHost, unlockStoredSecrets } from './hostElectron';
import {
  configuredWebhookAuthHeader,
  configuredWebhookToken,
  configuredWebhookUrl,
  lastWebhookDelivery,
  sendWebhookNotification,
  validateWebhookUrl,
  WEBHOOK_TOKEN_ENV,
  WEBHOOK_TOKEN_KEY,
} from './webhookNotify';
import { loadAllFlows, loadAllFlowsRecent, saveFlow, deleteFlow, validateFlowYaml } from './flows/storage';
import { answerOnlyFlow, teamHireJobDescription, teamPieceFlow, type TeamHireRequest } from '../shared/flows/team';
import { buildWorkerShare, describeImport, importWorkerYaml } from './flows/workerShare';
import { buildCiDeploy, buildFlowCiDeploy, type CiWorkspace } from '../shared/flows/ciDeploy';
import { serializeFlow } from '../shared/flows/yaml';
import {
  ensureWorkerFilesDir,
  listWorkerFiles,
  readWorkerFile,
  workerFilesDir,
  deleteWorkerFile,
  deliverableFiles,
} from './flows/workerFiles';
import { filedByWorker, recentlyFiled } from './flows/workerPublish';
import { listToolCatalog } from './flows/toolCatalog';
import { FlowRuntime, forRenderer } from './flows/runtime';
import type { SlackBridge } from './slack/slackBridge';
import type { SlackCommands } from './slack/slackCommands';
import { processScheduleText, type ProcessService } from './org/processes';
import { draftProcessFromImage, imageFromDataUrl, imageFromFile } from './org/processDraft';
import { workerTagline } from '../shared/flows/worker';
import type { TriggerService } from './org/triggers';
import type { OrgService } from './org/orgService';
import type { OrgCaller } from '../shared/org/policy';
import { testSlackTokens } from './slack/slackBridge';
import {
  configuredSlackToken,
  slackEnabled,
  slackTokenFromEnv,
  storeSlackToken,
  validateSlackToken,
} from './slack/slackSettings';
import { createOrgControl, createSlackBridge } from './slack/wire';
import {
  normalizeOrgUrl,
  orgCall,
  parseInviteLink,
  pollPairing,
  processPublishPayload,
  publishProcessToOrg,
  importOrgTo,
  publishTeamToOrg,
  publishSetupToOrg,
  publishOverdbConnectionToOrg,
  publishOverapiProjectToOrg,
  publishToOrg,
  redeemInvite,
  signOutAt,
  startPairing,
  whoamiAt,
} from './org/orgClient';
import { installOrgChatGuard, setOrgChatSource, type OrgChangeRequest } from './org/orgChatTools';
import { orgPicture } from './org/orgPictures';
import { orgTabAllowed, orgTabTimeout } from './org/orgTabRoutes';
import { chatToolNames, defaultServerId, forgetOrgServer, listOrgServers, onOrgServersChanged, orgServerAccess, orgTokenFor, orgTokenKey, rememberSignIn, saveOrgServers, tokenFromEnv, updateOrgServer } from './org/orgServers';
import { shareForOrg, teamForOrg, toolTemplatesFor } from './org/orgShare';
import { exportOrgBundle } from './org/orgMigrate';
import { gatherSetup, keyValuesFor } from './org/setupShare';
import { readClaudeMcpServers } from './mcpConfig';
import { draftHire, drafterDepsFor, hireDraftContext, saveDraftedHire } from './org/hireDraft';
import { OrchestratorImpl } from './flows/orchestrator';
import { auditWorkerLandings } from './flows/strandedLandings';
import { discardLandingUpdate, finishLandingUpdate, startLandingUpdate } from './flows/landingUpdate';
import { SchedulerEngine } from './flows/scheduler';
import { WorkerEngine } from './flows/workerEngine';
import type { TeamEngine } from './flows/teamEngine';
import { createTeamEngine, runDeliverablesFor } from './flows/teamWire';
import { flushTeamTasks } from './flows/teamsStore';
import { runHandoffOutputs, workerOrigin, type Worker } from '../shared/flows/worker';
import { pickDrafterBackend, resolveProducerModel } from '../shared/flows/drafterBackend';
import { workerModelCeiling } from '../shared/flows/modelCeiling';
import { orgTierModelsFor, pickWorkerTurn } from '../shared/flows/tierModels';
import { DEFAULT_TREASURY_USD, allocateTreasury } from '../shared/flows/treasury';
import {
  draftWorkerFromPrompt,
  personalizeImportedWorker,
  reviseWorkerFromPrompt,
} from './flows/workerDrafter';
import { prefillFromProfile, rememberAnswers } from '../shared/flows/personalize';
import {
  forgetProfileFact,
  loadUserProfile,
  saveUserProfile,
} from './flows/userProfileStore';
import { flushRuns } from './flows/runsStore';
import { loadRunSummaries } from './flows/runSummaryLog';
import { emptyWorkerReportTotals } from '../shared/flows/workerReport';
import { flowDeletionBlocker } from './flows/flowGuards';
import { listRecentPrompts, recordRecentPrompt, deleteRecentPrompt } from './flows/recentPromptsStore';
import { listWatchSources } from './flows/watch/source';
import {
  listRegistries,
  upsertRegistry,
  removeRegistry,
  browseRegistries,
  installFromRegistry,
  previewRegistryFlow,
} from './flows/registry';
import { FLOW_TEMPLATES } from '../shared/flows/templates';
import { draftFlowFromPrompt, reviseFlowFromPrompt, type DraftDeps } from './flows/drafter';
import {
  ensureWorkspaceSymlinkRoot,
  removeWorkspaceSymlinkRoot,
  ensureCoordinatorSymlinkRoot,
  rebindCoordinatorRootToProjects,
  removeCoordinatorSymlinkRoot,
} from './workspace';
import { openTerminalAt, openTerminalIn, runInTerminal, setEmbeddedTerminal } from './terminal';
import { PtyManager, type PtySpawn } from './ptyManager';
import { writeShellIntegration } from './shellIntegration';
import { convertImageToJpeg } from './attachmentImages';
import { LocalOrgServer } from './org/localServer';
import { DEFAULT_UI_SCALE, stepUiScale } from '../shared/uiScale';
import {
  ArtifactPreviewResult,
  Backend,
  MainToRendererEvent,
  SlackStatus,
  PersistedScopeTabs,
  ConversationChange,
  Conversation,
  UUID,
  MenuCommand,
  ProjectPreviewCommand,
  ProjectPreviewHintsResult,
  StreamEventKind,
  StreamEvent,
  WorktreeClaim,
  TerminalAssistRequest,
} from '../shared/types';

// Dev vs prod: we go to the Vite dev server ONLY when VITE_DEV_SERVER_URL
// is explicitly set (the `dev:electron` npm script sets it). Anything else
// — packaged .app, unpackaged `npm start`, direct `electron .` — loads
// from the built file:// HTML. Earlier this was `!app.isPackaged`, which
// incorrectly sent `npm start` at the Vite URL that wasn't running.
const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const isDev = !!DEV_URL;
const MAX_OPEN_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 1 * 1024 * 1024;
const LARGE_TEXT_PREVIEW_BYTES = 256 * 1024;

let mainWindow: BrowserWindow | null = null;
/// The menu-bar item and the floating status pill (see statusSurface.ts).
/// Null until the app is ready, and in the IPC test.
let statusSurface: StatusSurface | null = null;
let runner: RunnerManager | null = null;
// FlowRuntime is constructed alongside the RunnerManager so it can drive
// step conversations through the existing send pipeline. Stays null until
// Phase 4 lands the runtime module — until then, the flow runtime IPC
// handlers below short-circuit to "not initialized" so the renderer can
// already load flows and build them without a crash on Run.
let flowRuntime: FlowRuntime | null = null;
let orchestrator: OrchestratorImpl | null = null;
let scheduler: SchedulerEngine | null = null;
let workerEngine: WorkerEngine | null = null;
let teamEngine: TeamEngine | null = null;

let slackBridge: SlackBridge | null = null;
let slackCommands: SlackCommands | null = null;
/// Processes on this desktop, through its own team engine. Built with the
/// org control (it moves items on its own poll timer), kept for the IPC.
let processService: ProcessService | null = null;
let orgTriggers: TriggerService | null = null;
let orgService: OrgService | null = null;
let symbolLookup: SymbolLookupManager | null = null;
let handoffInbox: HandoffInbox | null = null;
let connectionsInbox: ConnectionsInbox | null = null;
let apisInbox: ApisInbox | null = null;
/// Long-lived service processes, one supervisor per workspace. Built lazily
/// because most sessions never open the Services pane, and because it needs
/// the host's data directory, which is installed at boot.
let servicesManager: ServicesManager | null = null;
const pendingServiceLines = new Map<string, { workspaceId: string; serviceId: string; lines: string[] }>();
let serviceLinesFlush: NodeJS.Immediate | undefined;

// Since Electron 43, file dialogs open in Downloads when no defaultPath is
// given. Open them where the user last picked something this session (their
// home folder before that), and put a bare suggested filename in that folder.
let lastDialogDir = os.homedir();
function dialogDefaultPath(defaultPath?: string): string {
  if (!defaultPath) return lastDialogDir;
  return path.isAbsolute(defaultPath) ? defaultPath : path.join(lastDialogDir, defaultPath);
}
/// `win` null opens the dialog as a window of its own instead of a sheet.
async function showOpenDialog(win: BrowserWindow | null, opts: Electron.OpenDialogOptions) {
  const full = { ...opts, defaultPath: dialogDefaultPath(opts.defaultPath) };
  const res = await (win ? dialog.showOpenDialog(win, full) : dialog.showOpenDialog(full));
  if (!res.canceled && res.filePaths[0]) lastDialogDir = path.dirname(res.filePaths[0]);
  return res;
}
async function showSaveDialog(win: BrowserWindow, opts: Electron.SaveDialogOptions) {
  const res = await dialog.showSaveDialog(win, { ...opts, defaultPath: dialogDefaultPath(opts.defaultPath) });
  if (!res.canceled && res.filePath) lastDialogDir = path.dirname(res.filePath);
  return res;
}

/// Whoever is at this desktop, as the org layer knows people: the app's owner,
/// with every right. Named after the manager on their crew who carries their
/// Slack id, when there is one; else just "You".
function desktopCaller(): OrgCaller {
  const slackUserId = Store.load().settings.slackOwnerId?.trim() || undefined;
  const named = slackUserId
    ? workerEngine?.list().map((row) => row.worker.manager).find((m) => m?.slackUserId === slackUserId && m.name.trim())?.name.trim()
    : undefined;
  return { name: named ?? 'You', ...(slackUserId ? { slackUserId } : {}), admin: true };
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: 'overcli',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#1c1c21',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  // Open maximized (fills the screen, stays on the desktop).
  mainWindow.maximize();

  if (isDev && DEV_URL) {
    mainWindow.loadURL(DEV_URL);
    // DevTools stay closed by default (View > Toggle Developer Tools, Cmd+Opt+I);
    // set OPEN_DEVTOOLS=1 to have them open on launch.
    if (process.env.OPEN_DEVTOOLS === '1') mainWindow.webContents.openDevTools({ mode: 'undocked' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    // Nobody left to publish or to answer: the pill says so. Off macOS a
    // window left up would also keep the app from quitting.
    if (process.platform === 'darwin') statusSurface?.setSummary(null);
    else {
      statusSurface?.dispose();
      statusSurface = null;
    }
    // A conversation window saves through the main window; with that gone
    // its changes would have nowhere to land, so it goes too.
    for (const { win } of conversationWindows.values()) {
      if (!win.isDestroyed()) win.close();
    }
  });

  // A dead or hung renderer leaves a blank window and nothing anywhere else:
  // the renderer cannot report its own death. Say so in the session log.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    log('error', 'renderer.gone', `reason=${details.reason} exitCode=${details.exitCode}`);
  });
  mainWindow.on('unresponsive', () => log('warn', 'renderer.unresponsive', 'main window stopped responding'));
  mainWindow.on('responsive', () => log('info', 'renderer.unresponsive', 'main window responding again'));

  // Interface size. Re-applied on every load, not once: a reload or a dev
  // HMR full refresh can hand the page back at the origin's zoom.
  const win = mainWindow;
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.setZoomFactor(Store.load().settings.uiScale);
  });

  // The navigate/window-open lock that keeps the renderer on its own origin
  // and bounces external links to the browser is NOT installed here. It is
  // installed once, for every webContents, by the `web-contents-created`
  // handler in `whenReady` — which runs before this window exists.
  //
  // This function used to install its own copy as well. `setWindowOpenHandler`
  // is a setter, so that one was harmlessly replaced; `will-navigate` is an
  // event, so BOTH listeners fired and every link that took the navigate path
  // was handed to `shell.openExternal` twice — two browser tabs per click.
  // One registration, one tab.
}

// Allowlist for URLs handed to `shell.openExternal` — anywhere a URL
// flows from the renderer (or from in-page markdown) to the OS. Custom
// URI schemes can trigger privileged actions in other apps (itms-services,
// slack://, file://, etc.), so we only allow plain web + mail + tel.
function isSafeExternalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' || u.protocol === 'tel:';
  } catch {
    return false;
  }
}

/// Put the saved interface size on every open window. Cheap and idempotent,
/// so it runs on every settings save rather than diffing for a change.
function applyUiScale(): void {
  const scale = Store.load().settings.uiScale;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.setZoomFactor(scale);
  }
}

/// Interface size from the keyboard or the View menu. Main owns the change —
/// it persists, applies, and tells the renderer, whose settings copy would
/// otherwise write the old size back on its next save.
function setUiScale(next: number): void {
  const settings = Store.load().settings;
  Store.saveSettings({ ...settings, uiScale: next });
  applyUiScale();
  emitToRenderer({ type: 'uiScaleChanged', uiScale: Store.load().settings.uiScale });
}

function slackStatus(): SlackStatus {
  const bridge = slackBridge?.getStatus() ?? { enabled: false, connected: false, openThreads: 0 };
  return {
    ...bridge,
    enabled: slackEnabled(),
    botConfigured: configuredSlackToken('bot') !== null,
    appConfigured: configuredSlackToken('app') !== null,
    botFromEnv: slackTokenFromEnv('bot'),
    appFromEnv: slackTokenFromEnv('app'),
  };
}

function emitToRenderer(event: MainToRendererEvent): void {
  noteAgentWrites(event);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('main:event', event);
  }
  forwardToConversationWindow(event);
}

/// Conversations moved into windows of their own, by conversation id, with
/// the last copy of the conversation each was sent (see `syncConversationWindows`).
const conversationWindows = new Map<UUID, { win: BrowserWindow; lastSent: string }>();

/// A conversation window hears its own conversation's events — the stream,
/// running state, errors — and nothing else. The main window still hears
/// them too: it is the one that records and saves what they change.
function forwardToConversationWindow(event: MainToRendererEvent): void {
  if (conversationWindows.size === 0) return;
  if (event.type === 'uiScaleChanged') {
    for (const { win } of conversationWindows.values()) {
      if (!win.isDestroyed()) win.webContents.send('main:event', event);
    }
    return;
  }
  const id = (event as { conversationId?: unknown }).conversationId;
  if (typeof id !== 'string') return;
  const entry = conversationWindows.get(id);
  if (entry && !entry.win.isDestroyed()) entry.win.webContents.send('main:event', event);
}

function findStoredConversation(id: UUID): Conversation | undefined {
  const s = Store.load();
  for (const p of s.projects) {
    const c = p.conversations.find((x) => x.id === id);
    if (c) return c;
  }
  for (const w of s.workspaces) {
    const c = (w.conversations ?? []).find((x) => x.id === id);
    if (c) return c;
  }
  return undefined;
}

/// After the main window saves, hand each conversation window its
/// conversation as saved, when it changed. This is how a retitle, a branch
/// capture or anything else the main window did reaches the other window.
function syncConversationWindows(): void {
  for (const [id, entry] of conversationWindows) {
    if (entry.win.isDestroyed()) continue;
    const conversation = findStoredConversation(id);
    if (!conversation) continue;
    const json = JSON.stringify(conversation);
    if (json === entry.lastSent) continue;
    entry.lastSent = json;
    entry.win.webContents.send('main:event', { type: 'conversationSynced', conversation } satisfies MainToRendererEvent);
  }
}

/// True when an IPC call came from a conversation window. Those never write
/// the store directly — two renderers saving their own copy of the whole
/// tree would undo each other — so a stray save from one is dropped.
function fromConversationWindow(sender: Electron.WebContents): boolean {
  for (const { win } of conversationWindows.values()) {
    if (!win.isDestroyed() && win.webContents === sender) return true;
  }
  return false;
}

/// The services manager, built on first use. Its events are translated here
/// rather than in the engine: `main/services/` stays free of Electron so it
/// can be unit-tested without a main process, and wrapped by a CLI later.
///
/// `workspaces` under the data directory is passed as a forbidden launch
/// root — a symlink farm exists so the AGENT's cwd can see every member side
/// by side, and launching a service there makes node resolve modules out of
/// the repo and git find the wrong root.
function services(): ServicesManager {
  if (servicesManager) return servicesManager;
  servicesManager = new ServicesManager(
    host().dataDir(),
    (event) => {
      if (event.kind === 'status') {
        emitToRenderer({
          type: 'serviceStatus',
          workspaceId: event.workspaceId,
          runtime: event.runtime,
        });
        return;
      }
      if (event.kind === 'line') {
        const key = `${event.workspaceId}/${event.serviceId}`;
        const pending = pendingServiceLines.get(key) ?? { workspaceId: event.workspaceId, serviceId: event.serviceId, lines: [] };
        pending.lines.push(event.line);
        pendingServiceLines.set(key, pending);
        if (!serviceLinesFlush) serviceLinesFlush = setImmediate(() => {
          serviceLinesFlush = undefined;
          for (const batch of pendingServiceLines.values()) emitToRenderer({ type: 'serviceLines', ...batch });
          pendingServiceLines.clear();
        });
        return;
      }
      emitToRenderer({
        type: 'serviceRebound',
        workspaceId: event.workspaceId,
        serviceId: event.serviceId,
        from: event.from,
        to: event.to,
      });
    },
    [path.join(host().dataDir(), 'workspaces')],
    electronSecretCipher,
    // In development overcli's own vite and tsc run from this checkout, and
    // must never be named as something to stop.
    app.isPackaged ? undefined : app.getAppPath(),
    shellEnv,
  );
  // Asked now, in the background, so the first start does not wait on the
  // user's rc files.
  void shellEnv();
  return servicesManager;
}

/// Watch the event stream for files agents write, so the viewer can open them
/// again afterwards (see writtenPaths.ts). Every backend's events funnel
/// through `emitToRenderer`, which makes it the one place that sees them all
/// — parsing each CLI's own tool-call shape separately would leave whichever
/// backend was added next silently unsupported.
function noteAgentWrites(event: MainToRendererEvent): void {
  if (event.type !== 'stream') return;
  recordWritesFromEvents(event.events);
}

/// Native OS notification. The only way a scheduled run reaches the user when
/// the window is behind everything else or they've walked away — which is the
/// normal case for scheduled work, not the exception.
///
/// The notification itself is the host's job now (`hostElectron.ts`), so the
/// scheduler and the worker engine can hand the same callback to a headless
/// host that writes a log line instead. What stays here is the click, because
/// only this file knows about `mainWindow`.
///
/// The outbound webhook is deliberately NOT added here, even though this
/// function is the choke point for every `deps.notify(...)` site. It sits on
/// the host instead (`hostElectron.ts` / `hostNode.ts` / `cli/engines.ts`),
/// because this file is Electron-only: the watch loop bypasses this function
/// entirely and `overcli serve` never loads this file at all. Adding a second
/// wrap here would double-post every desktop notification. See the header of
/// `webhookNotify.ts`.
function showDesktopNotification(args: { title: string; body: string }): void {
  host().notify(args);
}

/// Bring the window forward when the user clicks a notification. Installed on
/// the host at boot; a notification that does nothing when clicked is worse
/// than no notification.
function focusMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

// Installed at module scope, before anything can reach for stored state:
// `host()` throws when nothing is installed, and half this file's imports
// read `overcli.json` the moment they are touched. Safe this early because
// `electronHost` only calls `app.getPath` lazily, inside `dataDir()`.
installElectronHost(focusMainWindow);

/// Deps for every AI drafting call. Carries the user's proven flows so a
/// draft copies the shape of what already works here instead of inventing a
/// deeper one.
function drafterDeps(): DraftDeps {
  return drafterDepsFor(runner!);
}

/// Hire a worker for a team, start to finish, with nobody at the review
/// screen: the drafter writes the contract and its flow, and the worker joins
/// the crew ON DEMAND — no shifts — tagged with the team it was hired for.
/// You approved it by asking for it (in the team editor) or by approving the
/// plan that needs it; it starts on probation like every hire, and its
/// settings are an ordinary worker's to change afterwards. It starts without
/// connectors or the browser: those are yours to grant, not the drafter's.
async function hireForTeam(req: TeamHireRequest): Promise<{ ok: true; worker: Worker } | { ok: false; error: string }> {
  if (!workerEngine) return { ok: false, error: 'Workers are not running.' };
  const drafted = await draftHire({
    runner: runner!,
    crew: workerEngine.workerNames(),
    jobDescription: teamHireJobDescription(req),
    interview: false,
  });
  if (!drafted.ok) return drafted;
  if (drafted.kind !== 'drafted') return { ok: false, error: 'The hire drafter asked a question instead of drafting.' };
  // The team's project when it has one: a hire for an overcli release team
  // works in overcli, whatever the drafter guessed from the job.
  const saved = saveDraftedHire(workerEngine, drafted.drafted, {
    projectPath: req.projectPath,
    extra: { hiredFor: { teamName: req.teamName.trim() || 'New team', ...(req.teamId ? { teamId: req.teamId } : {}) } },
  });
  if (saved.ok) log('info', 'teams', `Hired ${saved.worker.name} for ${req.teamName}`);
  return saved;
}

// Exported for tests only — production code always reaches this through the
// `app.whenReady()` wiring at the bottom of the file.
export function registerIpc(): void {
  // The flow runtime needs to tap every stream event the runner emits so
  // it can detect step completion + accumulate assistant text for artifact
  // extraction. Wrap the renderer emit callback to tee events into the
  // runtime first; nothing changes for renderer-facing behavior.
  const flowAwareEmit = (event: MainToRendererEvent) => {
    // What MCP servers and tools Claude actually has — account connectors
    // included, which no config file lists. See mcpToolCache.
    recordMcpSeenFromEvent(event);
    if (flowRuntime) flowRuntime.observeEvent(event);
    // The worker engine folds worker-batch orchestration updates into each
    // worker's journal. Tapped here (not via setRunObserver) because the
    // verdicts it cares about — approve/reject — are batch transitions, not
    // run transitions. It ignores every other event type.
    if (workerEngine) workerEngine.observeEvent(event);
    // Teams watch the batches they commissioned to know when a stage's
    // pieces are in. Ignores every batch without `origin.team`.
    if (teamEngine) teamEngine.observeEvent(event);
    slackCommands?.onEvent(event);
    emitToRenderer(event);
  };
  runner = new RunnerManager(flowAwareEmit, () => Store.load().settings);
  // overgo in chats: the org's address and this app's sign-in, read when a
  // chat starts, only while the switch is on (org/orgChatTools.ts).
  setOrgChatSource(() => {
    const list = listOrgServers();
    const names = chatToolNames(list);
    return list.flatMap((e) => {
      if (!e.inChats) return [];
      const at = orgServerAccess(e.id);
      return at.ok ? [{ tool: names.get(e.id) ?? 'overgo', url: at.url, token: at.token, serverId: e.id, org: e.name ?? e.url, access: e.chatAccess ?? 'ask' }] : [];
    });
  });
  // Tasks org workers hand to this desktop: checked every minute on each
  // server that takes them, with a notification for each new one. The Org
  // tab shows them; nothing runs until the person allows it there.
  setInterval(() => void pollDesktopTasks(), 60_000).unref?.();
  setTimeout(() => void pollDesktopTasks(), 15_000).unref?.();
  // Every change a chat wants to make on an org server waits for the person,
  // in a dialog the model can't answer for them (org/orgChatTools.ts).
  installOrgChatGuard(confirmOrgChange);
  // Main changes the org server list; the renderer's copy follows.
  onOrgServersChanged((s) => {
    connectionsInbox?.refreshStatus();
    emitToRenderer({ type: 'orgServers', servers: s.orgServers ?? [], ...(s.orgDefaultServerId ? { defaultId: s.orgDefaultServerId } : {}), ...(s.orgServerUrl ? { orgServerUrl: s.orgServerUrl } : {}) });
  });
  flowRuntime = new FlowRuntime(
    runner,
    flowAwareEmit,
    () => Store.load().projects,
    () => Store.load().settings,
    () => Store.load().workspaces,
    // Cost-ceiling aborts announce themselves through the same notifier the
    // scheduler and worker engine use below. It already routes through the
    // host's `withWebhookNotify` wrap, so the desktop toast and the outbound
    // webhook both fire; wrapping it again here would double-post.
    showDesktopNotification,
  );
  // The orchestrator drives the runtime (launching child runs) and listens
  // to it (pumping the queue when a child finishes). Wire the observer AFTER
  // both exist so the runtime can notify the orchestrator on every terminal
  // run update.
  orchestrator = new OrchestratorImpl(
    runner,
    flowRuntime,
    flowAwareEmit,
    () => Store.load().projects,
    () => Store.load().settings,
    // Explicitly interactive: a producer turn in the desktop app has a window
    // behind it. Omitting this now fails closed — see OrchestratorImpl.
    { unattended: false },
  );
  // The scheduler is the other thing that launches runs nobody is watching.
  // It borrows the orchestrator for `orchestrate` targets, which is why it's
  // built after it.
  scheduler = new SchedulerEngine({
    launcher: flowRuntime,
    parker: orchestrator,
    // A workspace root is not itself a git repo, but the runtime mints a
    // worktree per member when a run targets one (see `workspaceWorktrees` in
    // flows/runtime). Testing only `currentBranch` silently downgraded every
    // scheduled workspace run to `cwd` — unattended edits landing straight in
    // the user's checked-out tree, which is exactly what picking a worktree is
    // supposed to prevent.
    isGitRepo: (projectPath) =>
      currentBranch(projectPath).isRepo || Store.load().workspaces.some((w) => w.rootPath === projectPath),
    emit: flowAwareEmit,
    notify: showDesktopNotification,
  });
  // One observer slot on the runtime, two consumers. The orchestrator pumps
  // its queue on a terminal child run; the scheduler clears its overlap guard
  // and notifies. Each ignores runs it didn't launch, so the fan-out is free.
  // A worker's tool scopes, enforced on its runs (toolScope.ts).
  flowRuntime.setToolScopes((id) => effectiveScopes(workerEngine?.get(id)?.toolScopes, undefined));
  // The tools a worker holds: all its runs load, and all a read may use.
  flowRuntime.setWorkerTools((id) => workerEngine?.runToolsOf(id));
  flowRuntime.setRunObserver((run) => {
    orchestrator?.onRunUpdate(run);
    scheduler?.onRunUpdate(run);
    void slackBridge?.onRunUpdate(run);
  });
  scheduler.start();
  // Workers park their shifts through the orchestrator exactly like scheduled
  // `orchestrate` targets do, so the engine is one more parkProposal caller —
  // built after the orchestrator for the same reason the scheduler is.
  // A run's deliverables: its step artifacts in step order (the answer last),
  // plus the files it wrote into a synthetic root. Shared by workers, which
  // file them into a cabinet, and teams, which file them into a task folder.
  const workerDeliverablesFor = runDeliverablesFor((id) => flowRuntime?.getRun(id) ?? null);
  workerEngine = new WorkerEngine({
    parker: orchestrator,
    isGitRepo: (projectPath) =>
      currentBranch(projectPath).isRepo || Store.load().workspaces.some((w) => w.rootPath === projectPath),
    emit: flowAwareEmit,
    notify: showDesktopNotification,
    supervisorTurn: async ({ worker, prompt, cwd }) => {
      const settings = Store.load().settings;
      const healthy = await healthyBackends(settings.backendPaths);
      const bedrock = codexReachesBedrock(settings.backendPaths?.codex);
      // The worker's model as its other turns get it (orchestrator.ts): held to
      // its limit and the org's tier rows, and never lowered onto a model this
      // machine can't run, such as Ergo onto an OpenAI one with no sign-in.
      const turn = pickWorkerTurn({
        backend: worker.heartbeatBackend,
        model: worker.heartbeatModel,
        preferredBackend: settings.preferredBackend,
        isReady: (candidate, m) => healthy.has(candidate) || servedByBedrock(candidate, m, bedrock),
        isEnabled: (candidate) => settings.disabledBackends[candidate] !== true,
        ceiling: workerModelCeiling(worker.id),
        defaults: settings.flowModelDefaults,
        tiers: orgTierModelsFor(worker.id),
      });
      if (!turn) {
        return {
          ok: false,
          error: 'No signed-in model is available to answer the flow.',
        };
      }
      const { backend, model } = turn;
      return runner!.oneShot({
        backend,
        model,
        prompt,
        costTag: { kind: 'supervisor', workerId: worker.id },
        cwd,
        permissionMode: 'plan',
        timeoutMs: 180_000,
        idleTimeoutMs: 60_000,
      });
    },
    clearActivity: (workerId) => {
      let shifts = 0;
      let errands = 0;
      const batches = (orchestrator?.list() ?? []).filter(
        (batch) => batch.origin?.kind === 'worker' && batch.origin.workerId === workerId,
      );
      for (const batch of batches) {
        if (batch.origin?.kind === 'worker' && batch.origin.task === 'errand') errands += 1;
        else shifts += 1; // pre-errand worker batches carry no task and are shifts
        orchestrator?.delete({ id: batch.id });
      }

      const runs = (flowRuntime?.listRuns() ?? []).filter((run) => run.workerId === workerId);
      for (const run of runs) {
        const deleted = flowRuntime?.deleteRun({ runId: run.id, force: true });
        if (deleted?.ok) emitToRenderer({ type: 'flowRunDeleted', runId: run.id });
      }
      return { shifts, errands, runs: runs.length };
    },
    // The single-turn twin of `clearActivity`. Deleting the batch first is
    // what stops anything still in flight — its terminal update would
    // otherwise route to a ledger that no longer exists.
    deleteActivity: (workerId, orchestrationId) => {
      const batch = orchestrator?.get(orchestrationId) ?? null;
      if (!batch || batch.origin?.kind !== 'worker' || batch.origin.workerId !== workerId) {
        return { runs: 0 };
      }
      const runIds = batch.items.map((item) => item.runId).filter((id): id is string => !!id);
      orchestrator?.delete({ id: orchestrationId });
      let runs = 0;
      for (const runId of runIds) {
        const deleted = flowRuntime?.deleteRun({ runId, force: true });
        if (deleted?.ok) {
          emitToRenderer({ type: 'flowRunDeleted', runId });
          runs += 1;
        }
      }
      return { runs };
    },
    // Triage path 3: the errand needs real investigation and no flow on the
    // worker's contract fits. Draft one, file it in the generated bucket (kept
    // out of the library's groups and every picker), and launch it through the
    // orchestrator with the worker's own origin so the run journals and scores
    // like any other work it does.
    // A run's artifacts die with the run (MAX_RETAINED_RUNS). Hand the engine
    // a way to read the deliverable so it can file a copy under the worker.
    deliverablesFor: (runId) => workerDeliverablesFor(runId),
    // Only steps that declared `hands_off` are read for handoff blocks.
    runHandoffOutputs: (runId) => {
      const run = flowRuntime?.getRun(runId);
      return run ? runHandoffOutputs(run) : [];
    },
    // The composer in the run pane keeps talking to a run's last participant
    // after the flow is done, and those turns write into the same run root.
    // This is how the engine recognises one of its own runs behind a bare
    // conversation id so it can file what the turn produced.
    runIdForConversation: (conversationId) =>
      flowRuntime?.listRuns().find((run) => Object.values(run.conversationIds).includes(conversationId))
        ?.id ?? null,
    // Everyday projects checkpoint on boundaries, and a worker filing a
    // document into one is a boundary. Fire-and-forget: the file is already
    // there, and a failed commit is a missing version, not a lost document.
    checkpoint: ({ projectPath, message }) => {
      void checkpointProject(
        { projectPath, message },
        { statusPorcelain: checkpointStatusPorcelain, commit: commitAllAsync },
      )
        .then((res) => {
          if (!res.ok && !res.skipped) {
            log('warn', 'versions.checkpoint', `no version saved for ${projectPath}`, res.error);
          }
        })
        .catch((err) => log('warn', 'versions.checkpoint', `checkpoint threw for ${projectPath}`, err));
    },
    activeRuns: (workerId) =>
      (flowRuntime?.listRuns() ?? []).filter((r) => r.workerId === workerId && (r.state.kind === 'running' || r.state.kind === 'paused')),
    flowsFor: (ids) => {
      const byId = new Map(
        loadAllFlowsRecent({ projectPaths: Store.load().projects.map((p) => p.path) }).map((f) => [f.id, f]),
      );
      return ids.flatMap((id) => {
        const f = byId.get(id);
        return f ? [{ id: f.id, name: f.name, description: f.description, steps: f.steps.map((s) => s.id), stepTools: f.steps.map((s) => ({ ...(s.role ? { role: s.role } : {}), ...(s.effect ? { effect: s.effect } : {}), ...(s.tools ? { tools: s.tools } : {}) })) }] : [];
      });
    },
    pieceFlow: (flowId, opts) => {
      const flow = loadAllFlows({ projectPaths: Store.load().projects.map((p) => p.path) }).find((f) => f.id === flowId);
      if (!flow) return { ok: false, error: `flow "${flowId}" not found` };
      const piece = teamPieceFlow(flow, { check: opts?.check, readOnly: opts?.readOnly });
      const saved = saveFlow({ flow: piece, target: 'generated' });
      return saved.ok ? { ok: true, flowId: piece.id } : saved;
    },
    generatedFlow: async ({ worker, errand, request, runIn, launch, adoptWorktrees, baseBranch }) => {
      const drafted = await draftFlowFromPrompt(
        {
          description:
            `${request}\n\nThis flow exists to ANSWER a question, so it only reads. Give its ` +
            `steps the tools to read files, search the code and its history, and look ` +
            `things up through the tools it has. No commands, edits, writes, commits or ` +
            `pushes: those are taken away, and a step that tries one waits on a person. ` +
            `The final step must output a written answer.`,
        },
        drafterDeps(),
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
      const parked = await orchestrator!.parkDirect({
        title: `[Errand] ${flow.name}`,
        projectPath: worker.projectPath,
        prompt: errand,
        flowId: flow.id,
        runIn,
        // Asked from a thread on a worktree: read that worktree, or fork from
        // its branch, rather than the worker's own checkout.
        ...(adoptWorktrees ? { adoptWorktrees } : {}),
        ...(baseBranch ? { baseBranch } : {}),
        maxConcurrent: 1,
        // `resolveStepEffect` is a heuristic over step text — a "report the
        // answer" step can still read as external. Stamped through the shared
        // helper, as the shift and errand parks are, so one worker doesn't gate
        // on path 3 after being waived on paths 1 and 2.
        origin: workerOrigin(worker, 'errand', errand),
        note: `Investigate: ${request.replace(/\s+/g, ' ').slice(0, 300)}`,
        autoLaunch: launch,
      });
      if (!parked.ok) return parked;
      return { ok: true, orchestrationId: parked.orchestrationId, flowId: flow.id, queued: parked.queued };
    },
  });
  flowRuntime.setWorkerSupervisor((request) => workerEngine!.answerFlowQuestion(request));
  // Questions and approvals that reach a person go to their manager in Slack
  // when the bridge is on. Built here, after every engine it reads.
  slackBridge = createSlackBridge({
    flowRuntime,
    orchestrator,
    workerEngine,
    onStatus: () => emitToRenderer({ type: 'slackStatus', status: slackStatus() }),
  });
  // `/worker`, `/hire` and hire approvals in Slack, through the same org
  // rules `overcli serve`'s control plane enforces.
  const orgControl = createOrgControl({ runner: runner!, flowRuntime, orchestrator, workerEngine, teams: () => teamEngine }, slackBridge, {
    frontDoorOwner: () => Store.load().settings.slackOwnerId?.trim() || undefined,
  });
  slackCommands = orgControl.commands;
  processService = orgControl.processes;
  orgTriggers = orgControl.triggers;
  orgService = orgControl.org;
  // Watches that feed processes poll from here, like the org server's.
  orgControl.triggers.start();
  if (slackEnabled()) void slackBridge.start();
  // Away mode holds worker batches queued before you left (see pump).
  orchestrator.setCrewAwaySince(() => workerEngine?.awayState()?.since);
  workerEngine.start();
  // Teams commission their members through the worker engine, so they are
  // built after it and only ever reach a worker through `commission`.
  teamEngine = createTeamEngine({
    emit: flowAwareEmit,
    notify: showDesktopNotification,
    runner: runner!,
    flowRuntime,
    orchestrator,
    workerEngine,
    drafterDeps,
    hire: hireForTeam,
  });
  teamEngine.start();
  // A sleeping Mac runs no timers. Both engines arm a `setTimeout` for the
  // next due moment, and a host that sleeps across it wakes with the alarm
  // already in the past and no promise about when the runtime will service
  // it. Telling them the moment the host is back turns "some minutes after
  // the lid opens, and we'll call it missed while overcli was closed" into
  // "now, and we know why it was late". Registered once, after both engines
  // exist, because a resume concerns both.
  powerMonitor.on('resume', () => {
    scheduler?.onHostResume();
    workerEngine?.onHostResume();
  });
  // Symbol lookup resolves its backend per call rather than capturing one:
  // the user can change the preferred backend in Settings mid-session, and
  // a lookup is short-lived enough that there's nothing to migrate.
  symbolLookup = new SymbolLookupManager({
    backendFor: () => {
      const settings = Store.load().settings;
      // Only these three take a stdin prompt and a `-m/--model` override
      // (see buildLookupArgs). Copilot wants its prompt in argv; ollama
      // isn't a subprocess at all.
      const supported: Backend[] = ['claude', 'codex', 'gemini'];
      const preferred = settings.preferredBackend;
      const order =
        preferred && supported.includes(preferred)
          ? [preferred, ...supported.filter((b) => b !== preferred)]
          : supported;
      for (const backend of order) {
        if (settings.disabledBackends?.[backend]) continue;
        const binary = resolveBackendPath(backend, settings.backendPaths[backend]);
        if (binary) return { backend, binary };
      }
      return { backend: preferred ?? 'claude', binary: null };
    },
  });

  ipcMain.handle('status:publish', (e, summary) => {
    if (!mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents) return;
    statusSurface?.setSummary(summary);
  });
  ipcMain.handle('statusPill:summary', () => statusSurface?.getSummary() ?? null);
  ipcMain.handle('statusPill:action', (e, action: StatusAction) => {
    if (!statusSurface?.isPill(e.sender)) return;
    runStatusAction(action);
  });
  ipcMain.handle('statusPill:resize', (e, size: { width: number; height: number }) => {
    if (!statusSurface?.isPill(e.sender)) return;
    if (!Number.isFinite(size?.width) || !Number.isFinite(size?.height)) return;
    statusSurface.resizePill(size);
  });
  ipcMain.handle('statusSurface:getPrefs', () => statusSurface?.getPrefs() ?? { ...DEFAULT_STATUS_PREFS, menuBar: false });
  ipcMain.handle('statusSurface:setPrefs', (_e, patch: StatusPrefsPatch) =>
    statusSurface ? statusSurface.setPrefs(patch ?? {}) : { ...DEFAULT_STATUS_PREFS, menuBar: false },
  );
  ipcMain.handle('statusPill:menu', (e) => {
    if (statusSurface?.isPill(e.sender)) statusSurface.showPillMenu();
  });
  ipcMain.handle('statusPill:dragTo', (e, to: { x: number; y: number }) => {
    if (!statusSurface?.isPill(e.sender) || !Number.isFinite(to?.x) || !Number.isFinite(to?.y)) return;
    statusSurface.dragTo(to);
  });
  ipcMain.handle('statusPill:dragEnd', (e) => {
    if (statusSurface?.isPill(e.sender)) statusSurface.dragEnd();
  });
  ipcMain.handle('statusPill:mouse', (e, args: { over: boolean }) => {
    if (statusSurface?.isPill(e.sender)) statusSurface.setPointerOver(args?.over === true);
  });

  ipcMain.handle('store:load', async () => {
    const state = Store.load();
    // Restored editor tabs are checked against disk once, here, so the
    // renderer never hydrates a strip of tabs for files that are gone.
    await Store.pruneFileTabs();
    return state;
  });
  ipcMain.handle('store:saveProjects', (e, projects) => {
    if (fromConversationWindow(e.sender)) return;
    Store.saveProjects(projects);
    syncConversationWindows();
  });
  ipcMain.handle('store:saveWorkspaces', (e, workspaces) => {
    if (fromConversationWindow(e.sender)) return;
    Store.saveWorkspaces(workspaces);
    refreshWorkspaceMenu();
    syncConversationWindows();
  });
  ipcMain.handle('store:patchConversation', (e, { id, patch }) => {
    if (fromConversationWindow(e.sender)) return true;
    const ok = Store.patchConversation(id, patch);
    if (ok && conversationWindows.has(id)) syncConversationWindows();
    return ok;
  });
  ipcMain.handle('conversation:suggestTitle', (_e, args) => suggestConversationTitle(drafterDeps(), args));
  ipcMain.handle('store:saveColosseums', (_e, colosseums) => Store.saveColosseums(colosseums));
  ipcMain.handle('store:saveSettings', (_e, settings) => {
    const wasSlack = slackEnabled();
    // The org server list is main's (org/orgServers.ts): a renderer copy
    // from before a sign-in must not undo it.
    const mine = Store.load().settings;
    Store.saveSettings(Array.isArray(mine.orgServers) ? { ...settings, orgServers: mine.orgServers, orgDefaultServerId: mine.orgDefaultServerId, orgServerUrl: mine.orgServerUrl } : settings);
    refreshUpdateChannel();
    applyUiScale();
    // The Slack switch rides the sheet's auto-save like every other setting, so
    // the bridge follows it here rather than through a call of its own that
    // the sheet's next Save would overwrite.
    const isSlack = slackEnabled();
    if (slackBridge && isSlack !== wasSlack) {
      if (isSlack) void slackBridge.start();
      else slackBridge.stop();
    }
  });
  ipcMain.handle('store:saveSelection', (_e, id) => Store.saveSelection(id));
  ipcMain.handle('store:saveView', (_e, view) => Store.saveView(view));
  ipcMain.handle('store:saveFileTabs', (_e, tabs) => Store.saveFileTabs(tabs));
  ipcMain.handle('store:saveConversationTabs', (e, tabs) => {
    if (fromConversationWindow(e.sender)) return;
    Store.saveConversationTabs(tabs);
  });
  ipcMain.handle('notify:testWebhook', async (_e, input) => {
    const raw = input?.url ?? configuredWebhookUrl() ?? '';
    const checked = validateWebhookUrl(raw);
    if (!checked.ok) return { ok: false, error: checked.error };
    // `token` is three-valued: absent means "use what is saved", while an
    // explicit null/'' means "test with no auth at all". `??` alone would
    // collapse those two, making an unauthenticated test impossible while a
    // token is stored — which is exactly the comparison a user needs when
    // the authenticated call is the one failing.
    const token =
      input && 'token' in input ? (input.token?.trim() || null) : configuredWebhookToken();
    const header = input?.header?.trim() || configuredWebhookAuthHeader();
    return await sendWebhookNotification(
      checked.url,
      {
        title: 'overcli test notification',
        body: 'If you can read this, overcli can reach you when you are away from the desktop.',
      },
      token ? { header, token } : null,
    );
  });
  ipcMain.handle('notify:webhookDelivery', () => lastWebhookDelivery());
  ipcMain.handle('notify:webhookTokenStatus', () => ({
    configured: configuredWebhookToken() !== null,
    fromEnv: Boolean(process.env[WEBHOOK_TOKEN_ENV]?.trim()),
  }));
  ipcMain.handle('notify:setWebhookToken', async (_e, token) => {
    const trimmed = token?.trim();
    try {
      return { ok: await host().secrets.set(WEBHOOK_TOKEN_KEY, trimmed ? trimmed : null) };
    } catch (err) {
      log('warn', 'webhook.notify', `Could not store the webhook auth token: ${String(err)}`);
      return { ok: false };
    }
  });
  ipcMain.handle('slack:status', () => slackStatus());
  ipcMain.handle('slack:setToken', async (_e, { kind, token }) => {
    const invalid = validateSlackToken(kind, token ?? '');
    if (invalid) return { ok: false, error: invalid };
    try {
      const ok = await storeSlackToken(kind, token);
      // A running bridge holds the old token: reconnect so the new one is used.
      if (ok && slackBridge?.running && slackEnabled()) void slackBridge.start();
      emitToRenderer({ type: 'slackStatus', status: slackStatus() });
      return ok ? { ok } : { ok, error: 'This build cannot store secrets — set the environment variable instead.' };
    } catch (err) {
      log('warn', 'slack', `Could not store the Slack ${kind} token: ${String(err)}`);
      return { ok: false, error: 'Could not store the token.' };
    }
  });
  ipcMain.handle('slack:reconnect', async () => {
    if (!slackBridge) return { ok: false, error: 'Workers are not running yet.' };
    if (!slackEnabled()) return { ok: false, error: 'Turn Slack on and save first.' };
    return await slackBridge.start();
  });
  ipcMain.handle('slack:test', () => testSlackTokens(configuredSlackToken('bot')));
  ipcMain.handle('org:status', async (_e, args) => {
    const list = listOrgServers();
    const entry = args?.serverId ? list.find((e) => e.id === args.serverId) : args?.url ? list.find((e) => { const u = normalizeOrgUrl(args.url!); return u.ok && e.url === u.url; }) : list.find((e) => e.id === defaultServerId());
    const token = entry ? orgTokenFor(entry.id) : null;
    const status = { tokenConfigured: !!token, fromEnv: !!entry && tokenFromEnv(entry.id) };
    if (!entry || !token) return status;
    const who = await whoamiAt(entry.url, token);
    return who.ok ? { ...status, who: who.data } : { ...status, error: who.error };
  });
  // Every server, each asked who you are there, in parallel. Its org name
  // and your name are kept on the entry for when it can't be reached.
  ipcMain.handle('org:servers', async () => {
    const list = listOrgServers();
    const def = defaultServerId();
    const names = chatToolNames(list);
    return Promise.all(
      list.map(async (e) => {
        const token = orgTokenFor(e.id);
        const base = { ...e, isDefault: e.id === def, tokenConfigured: !!token, fromEnv: tokenFromEnv(e.id), chatTool: names.get(e.id) ?? 'overgo' };
        if (!token) return base;
        const who = await whoamiAt(e.url, token);
        if (!who.ok) return { ...base, error: who.error };
        if (who.data.org !== e.name || who.data.name !== e.who) updateOrgServer(e.id, { name: who.data.org, who: who.data.name });
        return { ...base, name: who.data.org, who: who.data.name, me: who.data };
      }),
    );
  });
  ipcMain.handle('org:setToken', async (_e, token) => {
    // The default server's token, pasted (or cleared).
    const id = defaultServerId();
    if (!id) return { ok: false, error: 'Add the org server first: paste its address and the token together.' };
    try {
      const ok = await host().secrets.set(orgTokenKey(id), token?.trim() || null);
      // A pasted token is a sign-in like the others: send what was waiting on one.
      if (ok && token?.trim()) {
        void connectionsInbox?.retry();
        void apisInbox?.retry();
      } else if (ok) {
        connectionsInbox?.refreshStatus();
      }
      return ok ? { ok } : { ok, error: 'This build cannot store secrets — set $OVERCLI_ORG_TOKEN instead.' };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });
  ipcMain.handle('org:addWithToken', async (_e, { url, token }) => {
    const t = String(token ?? '').trim();
    if (!t.startsWith('ocli_')) return { ok: false, error: 'That does not look like an overcli token (ocli_…).' };
    const base = normalizeOrgUrl(String(url ?? ''));
    if (!base.ok) return base;
    const who = await whoamiAt(base.url, t);
    if (!who.ok) return { ok: false, error: who.error };
    const kept = await rememberSignIn(base.url, t, { org: who.data.org, name: who.data.name });
    if (!kept.ok) return kept;
    void connectionsInbox?.retry();
    void apisInbox?.retry();
    return { ok: true, serverId: kept.entry.id };
  });
  ipcMain.handle('org:removeServer', async (_e, { serverId }) => {
    const at = orgServerAccess(serverId);
    if (at.ok) await signOutAt(at.url, at.token);
    return { ok: await forgetOrgServer(serverId, true) };
  });
  ipcMain.handle('org:setDefaultServer', (_e, { serverId }) => {
    const list = listOrgServers();
    if (!list.some((e) => e.id === serverId)) return { ok: false };
    saveOrgServers(list, serverId);
    return { ok: true };
  });
  ipcMain.handle('org:call', async (_e, args) => {
    const method = args?.method === 'POST' ? 'POST' : 'GET';
    const path = String(args?.path ?? '');
    if (!orgTabAllowed(method, path)) return { ok: false, error: 'The Org tab cannot do that here. Open the console for it.' };
    const at = orgServerAccess(String(args?.serverId ?? ''));
    if (!at.ok) return at;
    const res = await orgCall<Record<string, unknown>>(at.url, at.token, method, path, method === 'POST' ? (args?.body ?? {}) : undefined, orgTabTimeout(method, path));
    return res.ok ? { ok: true, data: res.data } : { ...res, ...(res.status === 401 ? { signIn: true as const } : {}) };
  });
  // The person's answer to a chat's change (OrgChangeDialog); once only.
  ipcMain.handle('org:answerChange', (_e, { id, allow }) => {
    const answer = orgChangeAnswers.get(String(id));
    answer?.(allow === true);
    return { ok: !!answer };
  });
  ipcMain.handle('org:setTakesWork', (_e, { serverId, on }) => {
    const ok = updateOrgServer(serverId, { takesWork: on === true });
    if (ok && on) void pollDesktopTasks();
    return { ok };
  });
  ipcMain.handle('org:setChatAccess', (_e, { serverId, access }) => ({ ok: updateOrgServer(serverId, { chatAccess: access === 'read' ? 'read' : 'ask' }) }));
  ipcMain.handle('org:picture', (_e, url) => orgPicture(String(url ?? '')));
  ipcMain.handle('org:setInChats', (_e, { serverId, on }) => ({ ok: updateOrgServer(serverId, { inChats: on === true }) }));
  // Signing this app in to the org. One sign-in at a time: each one takes a
  // number, and a newer sign-in, Cancel or Sign out bumps it, so anything an
  // older one was still waiting on lands nowhere.
  let signInGen = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const stopSignIn = () => {
    signInGen++;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  };
  const deviceName = `overcli app on ${os.hostname().replace(/\.local$/, '')}`;
  const keepOrg = async (base: string, token: string, about: { org?: string; name?: string } = {}): Promise<string | null> => {
    const kept = await rememberSignIn(base, token, about);
    return kept.ok ? null : kept.error;
  };
  ipcMain.handle('org:signIn', async (_e, { url }) => {
    stopSignIn();
    const gen = signInGen;
    const invite = parseInviteLink(url);
    if (invite) {
      const base = normalizeOrgUrl(invite.base);
      if (!base.ok) return base;
      const res = await redeemInvite(base.url, invite.code, deviceName);
      if (!res.ok) return res;
      const failed = await keepOrg(base.url, res.data.token, { org: res.data.org, name: res.data.name });
      if (failed) return { ok: false, error: failed };
      emitToRenderer({ type: 'orgSignIn', outcome: 'signedIn', org: res.data.org, name: res.data.name, orgServerUrl: base.url });
      void connectionsInbox?.retry();
      void apisInbox?.retry();
      return { ok: true, signedIn: true, org: res.data.org, name: res.data.name };
    }
    const base = normalizeOrgUrl(url);
    if (!base.ok) return base;
    const started = await startPairing(base.url, deviceName);
    if (!started.ok) return started;
    if (gen !== signInGen) return { ok: false, error: 'Cancelled.' };
    const { pairId, pollSecret, userCode, verifyUrl, expiresAt } = started.data;
    // The server is only an address someone pasted: open its page only when
    // it is a web page on that same server.
    // This machine by any of its names (localhost, 127.0.0.1, ::1, 0.0.0.0)
    // is the same server: which one comes back depends on how it was reached.
    const here = (h: string) => (['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(h) ? 'this machine' : h);
    const sameServer = (() => {
      try {
        const a = new URL(verifyUrl);
        const b = new URL(base.url);
        return a.protocol === b.protocol && a.port === b.port && here(a.hostname) === here(b.hostname);
      } catch {
        return false;
      }
    })();
    if (!isSafeExternalUrl(verifyUrl) || !sameServer) {
      const sent = (() => {
        try {
          return new URL(verifyUrl).origin;
        } catch {
          return 'something that is not an address';
        }
      })();
      return { ok: false, error: `The org server sent back a sign-in page on another address (${sent}, not ${base.url}). Check the address and try again.` };
    }
    void shell.openExternal(verifyUrl);
    // One poll at a time, two seconds apart. A blip is retried; only a run of
    // failures ends the sign-in.
    let misses = 0;
    const poll = async (): Promise<void> => {
      if (gen !== signInGen) return;
      if (Date.now() > expiresAt + 5_000) {
        stopSignIn();
        emitToRenderer({ type: 'orgSignIn', outcome: 'expired' });
        return;
      }
      const res = await pollPairing(base.url, pairId, pollSecret);
      if (gen !== signInGen) return;
      if (!res.ok) {
        if (++misses < 5) {
          pollTimer = setTimeout(() => void poll(), 2_000);
          return;
        }
        stopSignIn();
        emitToRenderer({ type: 'orgSignIn', outcome: 'failed', error: res.error });
        return;
      }
      misses = 0;
      if (res.data.status === 'waiting') {
        pollTimer = setTimeout(() => void poll(), 2_000);
        return;
      }
      stopSignIn();
      if (res.data.status === 'signedIn') {
        const failed = await keepOrg(base.url, res.data.token, { org: res.data.org, name: res.data.name });
        emitToRenderer(
          failed
            ? { type: 'orgSignIn', outcome: 'failed', error: failed }
            : { type: 'orgSignIn', outcome: 'signedIn', org: res.data.org, name: res.data.name, orgServerUrl: base.url },
        );
        if (!failed) {
          void connectionsInbox?.retry();
          void apisInbox?.retry();
        }
      } else {
        emitToRenderer({ type: 'orgSignIn', outcome: res.data.status });
      }
    };
    pollTimer = setTimeout(() => void poll(), 2_000);
    return { ok: true, signedIn: false, userCode, verifyUrl };
  });
  ipcMain.handle('org:cancelSignIn', () => {
    stopSignIn();
    return { ok: true };
  });
  ipcMain.handle('org:signOut', async (_e, args) => {
    stopSignIn();
    // Signed out on the server first, so the token stops working there too;
    // the local copy goes whatever the server says. The server stays on the
    // list, to sign in again; its chat switch goes off.
    const id = args?.serverId ?? defaultServerId();
    if (!id) return { ok: true };
    const at = orgServerAccess(id);
    if (at.ok) await signOutAt(at.url, at.token);
    const ok = await forgetOrgServer(id);
    // A sign-out need not change the list, so it is told here too.
    connectionsInbox?.refreshStatus();
    return { ok };
  });
  ipcMain.handle('org:publishWorker', async (_e, { id, visibility, serverId }) => {
    const at = orgServerAccess(serverId);
    if (!at.ok) return at;
    const url = { url: at.url };
    const { token } = at;
    const worker = workerEngine?.list().find((row) => row.worker.id === id)?.worker;
    if (!worker) return { ok: false, error: 'No such worker.' };
    const { yaml, tools } = shareForOrg(worker);
    return publishToOrg(url.url, token, yaml, visibility ? { visibility } : {}, tools, worker.id);
  });
  ipcMain.handle('org:publishTeam', async (_e, { id, serverId }) => {
    const at = orgServerAccess(serverId);
    if (!at.ok) return at;
    const url = { url: at.url };
    const { token } = at;
    const team = teamEngine?.list().teams.find((t) => t.id === id);
    if (!team) return { ok: false, error: 'No such team.' };
    const built = teamForOrg(team, (workerEngine?.list() ?? []).map((row) => row.worker));
    if (!built.ok) return built;
    return publishTeamToOrg(url.url, token, built.payload);
  });
  ipcMain.handle('org:publishProcess', async (_e, { id, serverId }) => {
    const at = orgServerAccess(serverId);
    if (!at.ok) return at;
    const url = { url: at.url };
    const { token } = at;
    const got = processService?.get(desktopCaller(), id);
    if (!got?.ok) return { ok: false, error: got?.error ?? 'Processes are not running here.' };
    // "You" on this desktop is whoever the org knows this token as.
    const who = await whoamiAt(url.url, token);
    const slackUserId = Store.load().settings.slackOwnerId?.trim();
    const me = who.ok ? { name: who.data.name, ...(slackUserId ? { slackUserId } : {}) } : undefined;
    const built = processPublishPayload(got.process, got.teams, me);
    if (!built.ok) return built;
    return publishProcessToOrg(url.url, token, built.payload);
  });
  // Move everything here to an org server: one org file, built in memory and
  // sent, never written to disk. Its tools go as setup minus every value.
  ipcMain.handle('org:moveOrg', async (_e, { dryRun, start, serverId }) => {
    const at = orgServerAccess(serverId);
    if (!at.ok) return at;
    if (!orgService) return { ok: false, error: 'The org layer is not running here.' };
    const built = exportOrgBundle(orgService, processService ?? undefined, desktopCaller(), 'desktop');
    if (!built.ok) return built;
    const byId = new Map((workerEngine?.list() ?? []).map((row) => [row.worker.id, row.worker]));
    for (const w of built.bundle.workers) {
      const tools = toolTemplatesFor(byId.get(w.sourceId)?.mcpServers ?? []);
      if (tools.length) w.tools = tools;
    }
    // Built here from this desktop's own org, not read from a file: the
    // signed-in admin is vouching for it, so trust and managers come along.
    const res = await importOrgTo(at.url, at.token, built.bundle, { dryRun: !!dryRun, start: !!start, keepTrust: true });
    return res.ok ? { ok: true, server: at.url, report: res.report } : res;
  });
  // Publish my setup: what this desktop has, for the org server's admin to
  // install and connect. The renderer only ever sees key NAMES; values are
  // read here, for the tools the person ticked, when they press Publish.
  const orgSignedIn = () => orgServerAccess();
  const desktopSetup = () => {
    const store = Store.load();
    return gatherSetup(readClaudeMcpServers(), store.projects.map((p) => ({ id: p.id, name: p.name, path: p.path })));
  };
  ipcMain.handle('org:setupPreview', async () => {
    const at = orgSignedIn();
    if (!at.ok) return at;
    const [setup, who] = await Promise.all([desktopSetup(), whoamiAt(at.url, at.token)]);
    const host_ = new URL(at.url).hostname;
    return {
      ok: true as const,
      server: at.url,
      sameMachine: ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host_),
      admin: who.ok ? who.data.admin : false,
      tools: setup.tools.map((t) => ({ name: t.name, kind: t.kind, target: t.target, keys: t.keys })),
      workspaces: Store.load().workspaces.map((w) => ({ id: w.id, name: w.name, projectIds: w.projectIds })),
      projects: setup.repos.map((r) => ({ id: r.projectId, name: r.name, ...(r.url ? { url: r.url } : {}) })),
    };
  });
  ipcMain.handle('org:publishSetup', async (_e, args: { tools: string[]; sendKeysFor: string[]; workspaceIds: string[]; projectIds: string[] }) => {
    const at = orgSignedIn();
    if (!at.ok) return at;
    const setup = await desktopSetup();
    const store = Store.load();
    const spaces = store.workspaces.filter((w) => args.workspaceIds.includes(w.id));
    const wanted = new Set([...args.projectIds, ...spaces.flatMap((w) => w.projectIds)]);
    const repos = setup.repos.filter((r) => wanted.has(r.projectId));
    const nameOf = new Map(repos.map((r) => [r.projectId, r.name]));
    const tools = setup.tools.filter((t) => args.tools.includes(t.name));
    const servers = readClaudeMcpServers();
    const keys = Object.fromEntries(
      tools.filter((t) => args.sendKeysFor.includes(t.name) && servers[t.name]).map((t) => [t.name, keyValuesFor(servers[t.name], t.template)]),
    );
    return publishSetupToOrg(at.url, at.token, {
      tools: tools.map((t) => t.template),
      repos: repos.map((r) => ({ name: r.name, ...(r.url ? { url: r.url } : {}), localPath: r.localPath })),
      workspaces: spaces.map((w) => ({
        name: w.name,
        repos: w.projectIds.map((id) => nameOf.get(id)).filter((n): n is string => !!n),
        ...(w.instructions ? { instructions: w.instructions } : {}),
      })),
      ...(Object.keys(keys).length ? { keys } : {}),
    });
  });
  ipcMain.handle('update:quitAndInstall', () => quitAndInstall());
  ipcMain.handle('app:whatsNew', () => getWhatsNew());
  ipcMain.handle('app:markWhatsNewSeen', () => markWhatsNewSeen());
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('app:updateStatus', () => updateStatus());

  // Everything arriving here was typed into the app by a person who is
  // watching, so the chat permission policy applies. See SendArgs.interactive.
  ipcMain.handle('runner:send', (_e, args) => {
    const res = runner!.send({ ...args, interactive: true });
    if (!res.ok) {
      log('warn', 'runner.refused', `${args.backend} conv=${args.conversationId} model=${args.model || '-'} :: ${res.error}`);
    }
    return res;
  });
  ipcMain.handle('runner:prewarm', (_e, args) => runner!.prewarm({ ...args, prompt: '', interactive: true }));
  ipcMain.handle('runner:stop', (_e, { conversationId }) => runner!.stop(conversationId));
  ipcMain.handle('runner:newConversation', (_e, { conversationId }) => runner!.newConversation(conversationId));
  ipcMain.handle('runner:release', (_e, { conversationId, onlyIfIdle }) =>
    runner!.release(conversationId, { onlyIfIdle }),
  );
  ipcMain.handle('runner:respondPermission', (_e, { conversationId, requestId, approved, addDir, scope, rule }) =>
      runner!.respondPermission(conversationId, requestId, approved, addDir, scope, rule),
  );
  ipcMain.handle('runner:allowRestOfTurn', (_e, { conversationId, allow }) =>
      runner!.allowRestOfTurn(conversationId, allow),
  );
  ipcMain.handle('runner:respondCodexApproval', (_e, { conversationId, callId, kind, approved }) =>
      runner!.respondCodexApproval(conversationId, callId, kind, approved),
  );
  ipcMain.handle('runner:respondUserInput', (_e, { conversationId, requestId, answers }) =>
    runner!.respondUserInput(conversationId, requestId, answers),
  );
  ipcMain.handle('runner:runningSnapshot', () => runner?.runningSnapshot() ?? []);
  // The transcript never holds the CLI's init event, so a renderer reload
  // mid-process would otherwise lose its live slash commands until respawn.
  ipcMain.handle('runner:loadHistory', (_e, args) => {
    const loaded = loadHistory(args);
    const events = runner ? runner.commandChanges.store.apply(args.conversationId, loaded) : loaded;
    const init = runner?.lastSystemInit(args.conversationId);
    return init ? [...events, init] : events;
  });
  ipcMain.handle('runner:loadSubagentTranscript', (_e, { projectPath, sessionId, toolUseId }) =>
    loadClaudeSubagentHistory(sessionId, projectPath, new Set([toolUseId])),
  );
  ipcMain.handle('runner:probeHealth', (_e, backend: Backend) => {
    const settings = Store.load().settings;
    return probeBackendHealth(backend, settings.backendPaths[backend]);
  });
  ipcMain.handle('runner:listInstalledReviewers', () => listInstalledReviewers());
  // Drop the probe cache so the next refresh re-executes the CLIs. The
  // sign-in banner polls through this while the user finishes an OAuth
  // round-trip in Terminal, where a cached "unauthenticated" would leave the
  // badge stale for up to the TTL.
  ipcMain.handle('health:invalidate', () => invalidateHealthCache());
  ipcMain.handle('capabilities:scan', () => scanCapabilities());
  ipcMain.handle('skills:listMarketplace', () => listMarketplaceSkills());
  ipcMain.handle('skills:installMarketplace', (_e, { skillId, targets }) => installMarketplaceSkill(skillId, targets));
  ipcMain.handle('skills:uninstallMarketplace', (_e, { skillId, targets }) =>
    uninstallMarketplaceSkill(skillId, targets),
  );
  ipcMain.handle('skills:uninstallByPath', (_e, { path: p }) => uninstallSkillByPath(p));
  ipcMain.handle('capabilities:copyMcp', (_e, { name, fromCli, toCli }) => {
    if (!isMcpCli(fromCli) || !isMcpCli(toCli)) {
      return { ok: false as const, error: `Unsupported CLI for MCP copy.` };
    }
    if (fromCli === toCli) {
      return {
        ok: false as const,
        error: `Source and target CLI are the same.`,
      };
    }
    try {
      const config = readMcpServer(fromCli, name);
      if (!config) {
        return {
          ok: false as const,
          error: `MCP server "${name}" not found in ${fromCli} config.`,
        };
      }
      writeMcpServer(toCli, name, config);
      return { ok: true as const };
    } catch (err: any) {
      return { ok: false as const, error: err?.message ?? String(err) };
    }
  });
  ipcMain.handle('capabilities:addMcp', (_e, args) => addMcpServerToTargets(args));
  ipcMain.handle('mcp:listCatalog', () => listMcpCatalog());
  ipcMain.handle('mcp:installCatalog', (_e, { id, targets, secrets }) => installMcpCatalogEntry(id, targets, secrets));
  ipcMain.handle('mcp:uninstallCatalog', (_e, { id, targets }) => uninstallMcpCatalogEntry(id, targets));
  ipcMain.handle('mcp:login', async (_e, { cli, name }) => {
    if (cli !== 'codex') {
      return {
        ok: false as const,
        error:
          cli === 'claude'
            ? 'Claude logs in to remote MCP servers from inside a session — open a Claude chat and run /mcp.'
            : `overcli can't trigger login for ${cli} yet.`,
      };
    }
    const settings = Store.load().settings;
    const binary = resolveBackendPath('codex', settings.backendPaths.codex);
    if (!binary) {
      return {
        ok: false as const,
        error: 'Codex binary not found. Set its path in Settings.',
      };
    }
    return loginCodexMcp({
      binary,
      name,
      env: buildBackendEnv(process.env, binary),
      useShell: backendNeedsShell(binary),
      onUrl: (url) => {
        if (isSafeExternalUrl(url)) shell.openExternal(url);
      },
    });
  });

  // Config-file reads and an existsSync probe only — deliberately no
  // `aws --version`, which costs ~800ms of blocked main thread for a string
  // the panel doesn't show.
  ipcMain.handle('aws:listSsoTargets', () =>
    readAwsAuthOverview({ cliPath: resolveAwsBinary(), servers: listAwsMcpServers() }),
  );

  ipcMain.handle('aws:status', () => {
    const binary = resolveAwsBinary();
    return awsServerStatus(readAwsAuthOverview({ cliPath: binary, servers: listAwsMcpServers() }), async (target) =>
      binary ? probeAwsProfile({ binary, target, env: awsEnv() }) : 'unknown',
    );
  });

  ipcMain.handle('aws:ssoLogin', async (_e, { target, kind, mode }) => {
    // This handler is the trust boundary: `target` reaches both `spawn`
    // argv and — in terminal mode — an AppleScript `do script`. Validate
    // here, not only in the renderer.
    if (typeof target !== 'string' || !isSafeAwsName(target)) {
      return { ok: false as const, error: 'That profile name has characters overcli won\'t pass to a command.' };
    }
    if (kind !== 'profile' && kind !== 'sso-session') {
      return { ok: false as const, error: 'Unknown login target.' };
    }
    const binary = resolveAwsBinary();
    if (!binary) {
      return {
        ok: false as const,
        error: 'AWS CLI not found. Install aws-cli v2, then reopen this panel.',
      };
    }
    const command = awsSsoLoginCommand(binary, target, kind);
    if (mode === 'terminal') {
      const launched = await runInTerminal(command, 'aws-sso-login');
      return launched.ok
        ? { ok: true as const, output: `Running \`${command}\` in the terminal.` }
        : { ok: false as const, error: launched.error, command };
    }
    const res = await runAwsSsoLogin({
      binary,
      target,
      kind,
      env: awsEnv(),
      onUrl: (url) => {
        if (isSafeExternalUrl(url)) shell.openExternal(url);
      },
    });
    // A chat that started while signed out has no tools until it restarts.
    if (res.ok) runner?.mcpAccessChanged();
    // A failure carries the command so the panel can offer it as a copyable
    // block — same convention as TerminalLaunchResult.
    return res.ok ? res : { ...res, command };
  });

  ipcMain.handle('aws:useProfile', async (_e, { server, profile }) => {
    // Only a profile and a server we listed: these go into argv and configs.
    const binary = resolveAwsBinary();
    const known = readAwsAuthOverview({ cliPath: binary, servers: listAwsMcpServers() });
    const target = known.ssoTargets.find((t) => t.kind === 'profile' && t.name === profile);
    if (!target && !known.staticProfiles.includes(profile)) {
      return { ok: false as const, error: 'That profile is no longer in your AWS config.' };
    }
    if (!known.servers.some((s) => s.name === server)) {
      return { ok: false as const, error: 'That MCP server is no longer set up.' };
    }
    if (target && !target.signedIn) {
      if (!binary) return { ok: false as const, error: 'AWS CLI not found. Install aws-cli v2, then reopen this panel.' };
      const signIn = await runAwsSsoLogin({
        binary,
        target: target.name,
        kind: 'profile',
        env: awsEnv(),
        onUrl: (url) => {
          if (isSafeExternalUrl(url)) shell.openExternal(url);
        },
      });
      if (!signIn.ok) return { ...signIn, command: awsSsoLoginCommand(binary, target.name, 'profile') };
    }
    const set = setAwsMcpProfile({ server, profile, region: target?.region });
    // Even on failure: some of the CLIs may have been switched.
    runner?.mcpAccessChanged();
    return set.ok ? { ok: true as const, output: '' } : set;
  });

  ipcMain.handle('aws:ssoLogout', async () => {
    const binary = resolveAwsBinary();
    if (!binary) {
      return {
        ok: false as const,
        error: 'AWS CLI not found. Install aws-cli v2, then reopen this panel.',
      };
    }
    const res = await runAwsSsoLogout({ binary, env: awsEnv() });
    if (res.ok) runner?.mcpAccessChanged();
    return res.ok ? res : { ...res, command: awsSsoLogoutCommand(binary) };
  });

  ipcMain.handle('fs:pickDirectory', async () => {
    if (!mainWindow) return null;
    const res = await showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'multiSelections'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths;
  });
  ipcMain.handle('fs:pickFiles', async () => {
    if (!mainWindow) return null;
    // Not a sheet on the Mac: attached to the main window on macOS 27, the
    // dialog came up with its files enabled but took no clicks on them.
    const parent = process.platform === 'darwin' ? null : mainWindow;
    const res = await showOpenDialog(parent, { properties: ['openFile', 'multiSelections'] });
    if (res.canceled || res.filePaths.length === 0) return null;
    // Picking a file here is the same consent as opening it from Finder:
    // exactly that file can be read and saved, not its folder.
    return res.filePaths.map((p) => (isPathUnderRegisteredRoot(p) ? p : (noteOpenedFile(p) ?? p)));
  });
  ipcMain.handle('fs:ensureScratchFolder', () => ensureScratchFolder());
  ipcMain.handle('fs:inspectFolder', (_e, args: { path: string }) =>
    inspectFolder(args?.path ?? '', isDocumentLikePath),
  );
  ipcMain.handle('fs:fileInfo', (_e, args: { path: string; rootPath?: string }) =>
    fileInfo(args?.path ?? '', args?.rootPath),
  );
  ipcMain.handle('attachments:convertImage', (_e, args: { dataBase64: string; label?: string }) =>
    convertImageToJpeg({ dataBase64: args?.dataBase64 ?? '', label: args?.label }),
  );
  ipcMain.handle('fs:readFile', (_e, args: { path: string; rootPath?: string }) => {
    const hint = args?.path ?? '';
    const resolved = resolveFilePath(hint, args?.rootPath);
    if (!resolved) {
      // Distinguish "file isn't on disk" from "file isn't under a known
      // root" — the old shared message blamed the project list even when
      // the real cause was a missing/renamed file the agent claimed to
      // have written.
      if (path.isAbsolute(hint) && isReadablePath(hint)) {
        return { ok: false, error: `File not found at ${hint}.` };
      }
      return {
        ok: false,
        error: `Could not find "${hint}" in any registered project.`,
      };
    }
    if (!isReadablePath(resolved)) {
      return {
        ok: false,
        error: 'File is outside any registered project, workspace, or worktree.',
      };
    }
    try {
      const stat = fs.statSync(resolved);
      if (stat.size > MAX_OPEN_FILE_BYTES) {
        return { ok: false, error: fileTooLargeMessage(stat.size) };
      }
      if (isKnownBinaryExtension(resolved) || isLikelyBinaryFile(resolved, stat.size)) {
        return {
          ok: false,
          error: 'This file cannot be previewed in Overcli. Open it with the system app or reveal it in Finder.',
        };
      }
      const content = fs.readFileSync(resolved, 'utf-8');
      if (content.includes('\0')) {
        return {
          ok: false,
          error: 'This file cannot be previewed in Overcli. Open it with the system app or reveal it in Finder.',
        };
      }
      return { ok: true, content, resolvedPath: resolved };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'Could not read file' };
    }
  });
  ipcMain.handle('fs:readLargeTextPreview', (_e, args: { path: string; rootPath?: string }) =>
    readLargeTextPreview(args?.path ?? '', args?.rootPath),
  );
  ipcMain.handle('fs:readArtifactPreview', async (_e, args: { path: string; rootPath?: string }) =>
    readArtifactPreview(args?.path ?? '', args?.rootPath),
  );
  ipcMain.handle('fs:writeFile', (_e, { path: p, content, rootPath }) => {
    // Tabs opened from a workspace/flow diff keep their member-prefixed
    // relative path (`<member>/src/foo.ts`) so the ChangesBar and diff
    // logic can peel the prefix — reads already run that through the
    // resolver, and saving has to as well. Writing the hint as given made
    // `path.resolve` fall back to the main process cwd, which ENOENTs at
    // best and lands in an unrelated tree at worst.
    //
    // `resolveWriteTarget`, not the read cascade: see the note there for
    // why a write anchors on the caller's root instead of searching.
    const target = resolveWriteTarget(p, rootPath, os.homedir());
    if (!target) {
      return {
        ok: false,
        error: `Could not place "${p}" — no project root for this file.`,
      };
    }
    // A file the person opened in overcli from Finder saves where it is.
    if (!isPathUnderRegisteredRoot(target) && !isOpenedFile(target)) {
      return {
        ok: false,
        error: 'File is outside any registered project, workspace, or worktree.',
      };
    }
    try {
      fs.writeFileSync(target, content, 'utf-8');
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'Could not write file' };
    }
  });
  ipcMain.handle('fs:listFiles', (_e, root: string) => {
    if (!isPathUnderRegisteredRoot(root)) return [];
    return listFilesRecursiveAsync(root);
  });
  ipcMain.handle('fs:listFileEntries', (_e, root: string) => {
    if (!isPathUnderRegisteredRoot(root)) return Promise.resolve({ entries: [], truncated: false, unlistedDirs: [] });
    return listFileEntriesShared(root);
  });
  const fileSearch = new FileSearchCoordinator();
  const fileSearchSenders = new Set<number>();
  ipcMain.handle('fs:findFileEntries', (e, root: string, query: string, caller?: string) => {
    if (!isPathUnderRegisteredRoot(root) || typeof query !== 'string') {
      return Promise.resolve({ entries: [], truncated: false, unlistedDirs: [] });
    }
    if (!fileSearchSenders.has(e.sender.id)) {
      fileSearchSenders.add(e.sender.id);
      e.sender.once('destroyed', () => { fileSearch.clear(e.sender.id); fileSearchSenders.delete(e.sender.id); });
    }
    return fileSearch.find(e.sender.id, root, query, typeof caller === 'string' ? caller : '');
  });
  // Live tree watching. The renderer's file tree lists its root once per
  // mount; without this, a file the agent writes only appears after the pane
  // is closed and reopened. The returned `key` is the resolved root the
  // change events carry.
  ipcMain.handle('fs:watchTree', (_e, root: string) => {
    if (!isPathUnderRegisteredRoot(root)) return { ok: false, key: path.resolve(root) };
    return watchTree(root, (key, changedPaths) => {
      // The walk's own cache would otherwise hand the renderer the same
      // stale listing it already has.
      fileListCache.delete(key);
      // Every window: an explorer popped out into its own window watches too.
      emitToAllWindows({ type: 'fileTreeChanged', root: key, changedPaths });
    });
  });
  ipcMain.handle('fs:unwatchTree', (_e, root: string) => {
    unwatchTree(root);
  });
  // Work handed over by other tools (overdb first). The inbox itself is
  // started in `whenReady`, not here — see `startHandoffInbox`.
  ipcMain.handle('handoffs:list', () => handoffInbox?.list() ?? []);
  ipcMain.handle('handoffs:resolve', (_e, id: string) =>
    typeof id === 'string' ? (handoffInbox?.resolve(id) ?? false) : false,
  );
  // The Work view: finished runs that outlive eviction, the PR each branch
  // landed in, and a search over everything you typed. See src/main/work.
  ipcMain.handle('work:log', () => loadWorkLog());
  ipcMain.handle('work:prs', (_e, args: { repoPaths?: unknown }) =>
    lookupPrs(Array.isArray(args?.repoPaths) ? args.repoPaths.filter((p): p is string => typeof p === 'string') : []),
  );
  ipcMain.handle('work:searchPrompts', (_e, args: { query?: unknown }) =>
    typeof args?.query === 'string' ? searchPrompts(args.query) : [],
  );
  ipcMain.handle('work:ticketBranches', (_e, args: { repos?: unknown; keys?: unknown }) => {
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return ticketBranches(strings(args?.repos), strings(args?.keys));
  });
  ipcMain.handle('work:branchStatus', (_e, args: { items?: unknown }) =>
    branchStatuses(
      Array.isArray(args?.items)
        ? args.items.filter(
            (x): x is { repo: string; branch: string; worktreePath?: string } =>
              !!x &&
              typeof (x as { repo?: unknown }).repo === 'string' &&
              typeof (x as { branch?: unknown }).branch === 'string' &&
              ['string', 'undefined'].includes(typeof (x as { worktreePath?: unknown }).worktreePath),
          )
        : [],
    ),
  );
  ipcMain.handle('work:runTranscript', (_e, args: { runId?: unknown; cwd?: unknown }) =>
    typeof args?.runId === 'string' && /^[A-Za-z0-9-]{8,}$/.test(args.runId)
      ? loadRunTranscript({ runId: args.runId, ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}) })
      : { steps: [] },
  );
  ipcMain.handle('fs:openInFinder', (_e, p: string) => {
    // Showing a file in Finder reveals nothing the viewer couldn't already
    // see by browsing, so any existing absolute path is fine. This is the way
    // out for a file the in-app viewer won't open because it's outside every
    // registered root.
    if (typeof p !== 'string') return;
    if (isReadablePath(p) || (path.isAbsolute(p) && fs.existsSync(p))) shell.showItemInFolder(p);
  });
  ipcMain.handle('fs:openPath', async (_e, p: string) => {
    const resolved = resolveFilePath(p);
    if (!resolved) return { ok: false, error: `Could not find "${p}".` };
    if (!isReadablePath(resolved)) {
      // Outside every root: still openable in its default app, as long as
      // that app isn't the file itself running (see externalOpen.ts).
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        return { ok: false, error: `Could not find "${p}".` };
      }
      if (!stat.isFile() || isLaunchableFile(resolved, stat.mode)) {
        return {
          ok: false,
          error: 'This file can run code, so Overcli won\'t open it from outside your projects. Reveal it in Finder instead.',
        };
      }
    }
    const error = await shell.openPath(resolved);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle('fs:browserName', () => {
    const browser = findBrowser();
    return browser ? { name: browser.name } : null;
  });
  ipcMain.handle('fs:openInBrowser', async (_e, p: string) => {
    const resolved = resolveFilePath(p);
    if (!resolved || !isReadablePath(resolved)) {
      return {
        ok: false,
        error: 'File is outside any registered project, workspace, or worktree.',
      };
    }
    const browser = findBrowser();
    if (!browser) return { ok: false, error: 'No browser found to open this with.' };
    return openInBrowser(resolved, browser);
  });
  ipcMain.handle('fs:saveToDownloads', async (_e, p: string) => {
    const resolved = resolveFilePath(p);
    if (!resolved || !isReadablePath(resolved)) {
      return {
        ok: false,
        error: 'File is outside any registered project, workspace, or worktree.',
      };
    }
    try {
      const downloads = app.getPath('downloads');
      const parsed = path.parse(resolved);
      // Never clobber an existing download — same convention browsers use.
      let target = path.join(downloads, parsed.base);
      let n = 2;
      while (fs.existsSync(target)) {
        target = path.join(downloads, `${parsed.name} (${n})${parsed.ext}`);
        n += 1;
      }
      // Async copy, not copyFileSync: a large artifact would otherwise
      // freeze every IPC channel and the window for the whole copy.
      await fs.promises.copyFile(resolved, target);
      return { ok: true, savedPath: target };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message ?? 'Could not save to Downloads',
      };
    }
  });
  /// Shared guard for both symbol entry points: the file and the project
  /// root both have to be inside something the user registered.
  const resolveSymbolArgs = (
    args: { cwd?: string; filePath?: string; symbol?: string; line?: number } | undefined,
  ): { ok: true; cwd: string; filePath: string; symbol: string; line: number } | { ok: false; error: string } => {
    const filePath = resolveFilePath(args?.filePath ?? '');
    if (!filePath || !isReadablePath(filePath)) {
      return { ok: false, error: 'File is outside any registered project.' };
    }
    // The renderer sends the *conversation's* root. In a flow run that is
    // routinely not the tree the open file lives in — worktree runs mint a
    // worktree outside the project, and workspace/coordinator roots are
    // directories of symlinks. Searching the root as sent finds nothing
    // there, so resolve to the tree the file actually belongs to and
    // validate that, since it's the one we read.
    const cwd = resolveSearchRoot(filePath, args?.cwd ?? '');
    if (!cwd || !isPathUnderRegisteredRoot(cwd)) {
      return { ok: false, error: 'Project root is not registered.' };
    }
    if (!symbolLookup) {
      return { ok: false, error: 'Symbol lookup is not available.' };
    }
    return {
      ok: true,
      cwd,
      filePath,
      symbol: args?.symbol ?? '',
      line: args?.line ?? 1,
    };
  };

  ipcMain.handle('symbols:findDefinition', async (_e, args) => {
    const checked = resolveSymbolArgs(args);
    if (!checked.ok) return { ok: false as const, error: checked.error };
    return symbolLookup!.find(checked);
  });
  ipcMain.handle('symbols:refineDefinition', async (_e, args) => {
    const checked = resolveSymbolArgs(args);
    if (!checked.ok) return { ok: false as const, error: checked.error };
    return symbolLookup!.refine(checked);
  });
  ipcMain.handle(
    'flows:openArtifact',
    async (_e, { name, kind, body }: { name: string; kind: string; body: string }) => {
      // Flow artifacts have no on-disk path — materialize the body in a
      // temp dir and hand it to the OS default app. The name is sanitized
      // to a safe basename so it can't escape the temp dir.
      const ext = kind === 'markdown' ? '.md' : kind === 'diff' ? '.diff' : '.txt';
      const safeBase = (name || 'artifact').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
      const base = safeBase.toLowerCase().endsWith(ext) ? safeBase : `${safeBase}${ext}`;
      try {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-artifact-'));
        const file = path.join(dir, base);
        fs.writeFileSync(file, body, 'utf-8');
        const error = await shell.openPath(file);
        return error ? { ok: false, error } : { ok: true };
      } catch (err: any) {
        return { ok: false, error: err?.message ?? 'Could not open artifact' };
      }
    },
  );
  ipcMain.handle('preview:htmlAssets', (_e, args: { path: string; rootPath?: string; refs: string[] }) =>
      readHtmlPreviewAssets(
        {
          path: resolveFilePath(args?.path ?? '', args?.rootPath) ?? '',
          rootPath: args?.rootPath,
          refs: args?.refs ?? [],
        },
        isReadablePath,
      ),
  );
  ipcMain.handle('preview:reactBundle', (_e, args: { path: string; rootPath?: string; contents?: string }) =>
      buildReactPreviewBundle(
        {
          path: resolveFilePath(args?.path ?? '', args?.rootPath) ?? '',
          rootPath: args?.rootPath,
          contents: args?.contents,
        },
        { isReadable: isReadablePath },
      ),
  );
  ipcMain.handle('preview:publishDocument', (_e, args: { html: string; policy?: PreviewPolicy }) =>
      publishPreviewDocument(args?.html ?? '', args?.policy),
  );
  ipcMain.handle('preview:projectHints', (_e, args: { path: string; rootPath?: string }) =>
    projectPreviewHints(args?.path ?? '', args?.rootPath),
  );
  ipcMain.handle('preview:runProjectCommand', (_e, { cwd, command }: { cwd: string; command: string }) => {
      if (!isPathUnderRegisteredRoot(cwd)) {
      return {
        ok: false,
        error: 'Preview command cwd is outside registered project roots.',
      };
      }
      if (!/^[A-Za-z0-9 .:_/-]+$/.test(command)) {
      return {
        ok: false,
        error: 'Preview command contains unsupported characters.',
      };
      }
      return openTerminalAt(cwd, command, 'workspace-command');
  });

  ipcMain.handle('git:run', (_e, { args, cwd }) => {
    if (!isRendererSafeGitInvocation(args, cwd)) {
      return {
        stdout: '',
        stderr: 'Refused: git args outside the renderer allowlist.',
        exitCode: 1,
      };
    }
    return runGit(args, cwd);
  });
  ipcMain.handle('git:createWorktree', (_e, args) => createWorktreeAsync(args));
  ipcMain.handle('git:createReviewWorktree', (_e, args) => createReviewWorktree(args));
  ipcMain.handle('git:worktreeForBranch', (_e, args) => worktreeForBranch(args));
  ipcMain.handle('git:listLinkedWorktrees', (_e, { projectPath }) => listLinkedWorktrees(projectPath));
  ipcMain.handle('git:promoteReviewWorktree', (_e, args) => promoteReviewWorktree(args));
  ipcMain.handle('git:switchProjectToBranch', (_e, args) => switchProjectToBranch(args));
  ipcMain.handle('git:switchBranch', (_e, args) => switchBranch(args));
  // Async: `git worktree remove --force` deletes the whole tree, seconds on
  // one with node_modules, and cleanup sends these one after another.
  ipcMain.handle('git:removeWorktree', (_e, args) => removeWorktreeAsync(args));
  // The renderer supplies conversation claims (it owns that state); the flow
  // runtime is asked here so a run's tree is never reported as an orphan just
  // because the renderer doesn't track runs — and because the run is the only
  // record of WHICH worker or schedule made the tree, which is what cleanup
  // groups by.
  ipcMain.handle('git:scanWorktrees', (_e, args) => {
    const claims: WorktreeClaim[] = [
      ...(args.claims ?? []),
      ...flowRunClaims(flowRuntime ? flowRuntime.listRuns() : [], {
        parkedAfterMs: args.parkedAfterDays ? args.parkedAfterDays * 24 * 60 * 60 * 1000 : undefined,
      }),
    ];
    return scanWorktrees({ projects: args.projects, claims, measureSizes: args.measureSizes }, (p) =>
      emitToRenderer({ type: 'worktreeScanProgress', ...p }),
    );
  });
  ipcMain.handle('git:sweepWorktrees', (_e, args) => sweepWorktrees(args));
  ipcMain.handle('git:missingWorktrees', (_e, args) => missingManagedWorktrees(args.paths));
  ipcMain.handle('transcripts:scanOrphans', () => scanOrphanTranscripts());
  ipcMain.handle('transcripts:removeOrphans', (_e, args) => removeOrphanTranscripts(args));
  ipcMain.handle('git:conversationWorktreeStates', (_e, args) => conversationWorktreeStates(args));
  // Release: drop the tree, keep the conversation (git.ts releaseWorktree).
  ipcMain.handle('git:releaseWorktree', (_e, args) => releaseWorktree(args, {
    turnPending: (id) => runner?.isTurnPending(id) ?? false,
    holdTurns: (id) => runner?.holdTurns(id) ?? (() => {}),
    migrateSession: migrateClaudeSessionCwd,
  }));
  ipcMain.handle('git:checkoutAgentLocally', (_e, args) => {
    const res = checkoutAgentLocally(args);
    if (!res.ok) return res;
    // Re-home the Claude session file from the worktree's cwd slug to the
    // project's cwd slug, so history replay and `--resume` still find it
    // now that the conversation's cwd has changed. No-op for non-Claude
    // backends (no file under that slug).
    if (args.sessionId) {
      migrateClaudeSessionCwd({
        worktreePath: args.worktreePath,
        projectPath: args.projectPath,
        sessionId: args.sessionId,
      });
    }
    return res;
  });
  ipcMain.handle('git:listBaseBranches', (_e, projectPath: string) => listBaseBranches(projectPath));
  ipcMain.handle('git:listBaseBranchesFresh', (_e, projectPath: string) => listBaseBranchesFresh(projectPath));
  ipcMain.handle('git:detectBaseBranch', (_e, projectPath: string) => detectBaseBranch(projectPath));
  ipcMain.handle('git:mergeAgent', (_e, args) => mergeAgent(args));
  ipcMain.handle('git:rebaseAgent', (_e, args) => rebaseAgent(args));
  ipcMain.handle('git:pushBranch', (_e, args) => pushBranch(args));
  ipcMain.handle('git:openPR', (_e, args) => openPR(args));
  ipcMain.handle('git:worktreeStatus', (_e, args) => worktreeStatus(args));
  ipcMain.handle('git:worktreeDiff', (_e, args) => worktreeDiff(args));
  ipcMain.handle('git:rescueMainTree', (_e, args) => rescueMainTree(args));
  ipcMain.handle('git:commitStatus', (_e, { cwd }) => commitStatus(cwd));
  ipcMain.handle('git:worktreeChanges', (_e, args) => worktreeChanges(args));
  ipcMain.handle('git:resolveDiffBase', (_e, args) => resolveDiffBase(args));
  ipcMain.handle('git:currentBranch', (_e, { cwd }) => currentBranchAsync(cwd));
  ipcMain.handle('git:restoreFile', (_e, { cwd, path }) => {
    // Destructive git write — re-validate the cwd here rather than trusting
    // the renderer, mirroring the `git:run` allowlist gate.
    if (typeof cwd !== 'string' || typeof path !== 'string' || !isPathUnderRegisteredRoot(cwd)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return restoreFileToHead({ cwd, path });
  });
  ipcMain.handle('git:workspaceCommitStatus', (_e, { projects }) => workspaceCommitStatus(projects));
  ipcMain.handle('git:repoSyncStatus', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) {
      return { isRepo: false, root: '', branch: '', upstream: null, ahead: 0, behind: 0, changed: 0 };
    }
    return repoSyncStatus({ cwd: args.cwd, fetch: args.fetch === true });
  });
  ipcMain.handle('git:fastForwardRepo', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) {
      return { ok: false as const, error: 'Refused: path outside a registered project root.' };
    }
    return fastForwardRepo(args.cwd, args.keepEdits === true);
  });
  ipcMain.handle('git:repoEdits', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) return [];
    return repoEdits(args.cwd);
  });
  ipcMain.handle('git:repoEditDiff', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || typeof args.path !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) return '';
    return repoEditDiff(args.cwd, args.path);
  });
  ipcMain.handle('git:stashAndMove', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) {
      return { ok: false as const, error: 'Refused: path outside a registered project root.' };
    }
    return stashAndMove(args.cwd, args.to === 'default' ? 'default' : 'upstream');
  });
  ipcMain.handle('git:putBackEdits', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || typeof args.stash !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) {
      return { ok: false as const, error: 'Refused: path outside a registered project root.' };
    }
    return putBackEdits(args.cwd, args.stash);
  });
  ipcMain.handle('git:switchToDefault', async (_e, args) => {
    if (typeof args?.cwd !== 'string' || !isPathUnderRegisteredRoot(args.cwd)) {
      return { ok: false as const, error: 'Refused: path outside a registered project root.' };
    }
    return switchToDefault(args.cwd);
  });
  ipcMain.handle('git:commitAll', (_e, args) => commitAll(args));
  ipcMain.handle('git:workspaceCommitAll', (_e, args) => workspaceCommitAll(args));
  ipcMain.handle('git:initRepo', async (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return initRepo(args);
  });
  /// "Is git here?" — asked by any surface that promises undo, so it can say
  /// what is wrong before the user hits a raw git error.
  ipcMain.handle('git:availability', (_e, args) => gitAvailability({ refresh: args?.refresh === true }));
  /// Install git the same way Overcli installs everything else the user
  /// needs: a visible Terminal window they can watch and answer. On Linux
  /// there is no single command, so `runInTerminal` opens nothing and the
  /// caller shows the guidance instead.
  ipcMain.handle('git:install', async () => {
    const command = gitInstallCommand();
    if (!command) {
      return {
        ok: false as const,
        error: 'Install Git with your distribution’s package manager, then reopen this project.',
      };
    }
    const launched = await runInTerminal(command, 'git-install');
    // The install runs on in that window long after osascript returns, so
    // re-probing here would just re-cache "missing". Forget instead, and let
    // the next surface that cares ask a fresh question.
    forgetGitAvailability();
    return launched.ok ? { ok: true as const, command } : { ...launched, command };
  });
  ipcMain.handle('git:removeHistory', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return removeRepoHistory(args);
  });
  // Scaffold AND prepare in one handler. Doing the init here means the folder
  // is already a repo before the renderer registers it, so `addProject`'s own
  // git-status probe sees the truth on its first look.
  ipcMain.handle('fs:syncProjectMarkers', (_e, args) =>
    syncProjectMarkers(
      (Array.isArray(args?.projects) ? args.projects : []).filter(
        (p: { path?: unknown }) => typeof p?.path === 'string' && isPathUnderRegisteredRoot(p.path),
      ),
    ),
  );
  ipcMain.handle('fs:listDocuments', (_e, args) => {
    if (typeof args?.dirPath !== 'string' || !isPathUnderRegisteredRoot(args.dirPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return listDocuments(args);
  });
  ipcMain.handle('everyday:filedBy', (_e, args) => {
    // An empty map, not a refusal: this decorates a grid that has already
    // painted, and a caption is never worth an error state.
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) return {};
    if (!workerEngine) return {};
    // `workerIds` + `get`, deliberately not `list()` — the latter builds a
    // scorecard per worker (two whole-file log reads each) and nothing here
    // reads one.
    const workers = workerEngine
      .workerIds()
      .map((id) => workerEngine?.get(id))
      .filter((w): w is NonNullable<typeof w> => w !== null && w !== undefined);
    return filedByWorker(workers, args.projectPath);
  });
  ipcMain.handle('everyday:recentlyFiled', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) return [];
    if (!workerEngine) return [];
    const workers = workerEngine
      .workerIds()
      .map((id) => workerEngine?.get(id))
      .filter((w): w is NonNullable<typeof w> => w !== null && w !== undefined);
    const since = typeof args.since === 'number' ? args.since : 0;
    const limit = Math.max(1, Math.min(20, Number(args.limit) || 3));
    return recentlyFiled(workers, args.projectPath, { since, limit });
  });
  ipcMain.handle('versions:checkpoint', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return checkpointProject(args, {
      statusPorcelain: checkpointStatusPorcelain,
      commit: commitAllAsync,
    });
  });
  ipcMain.handle('versions:list', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return listVersions(args);
  });
  ipcMain.handle('versions:diff', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    if (typeof args?.sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(args.sha)) {
      return { ok: false as const, error: 'Refused: not a valid version id.' };
    }
    return readVersionDiff({
      cwd: args.projectPath,
      sha: args.sha,
      file: args.file,
    });
  });
  ipcMain.handle('versions:restore', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return restoreVersion(args);
  });
  ipcMain.handle('versions:restoreFile', (_e, args) => {
    // BOTH paths are checked. The project root is the repo git runs in, and
    // the file is what it is told to overwrite — a caller that passed a
    // legitimate root and a file somewhere else would otherwise get a write
    // outside the project.
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    if (typeof args?.filePath !== 'string' || !isPathUnderRegisteredRoot(args.filePath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    if (typeof args?.sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(args.sha)) {
      return { ok: false as const, error: 'Refused: not a valid version id.' };
    }
    return restoreVersionFile(args);
  });
  ipcMain.handle('fs:cancelRevise', (_e, args) => {
    const requestId = typeof args?.requestId === 'string' ? args.requestId : '';
    return {
      stopped: requestId ? (runner?.cancelOneShot(requestId) ?? false) : false,
    };
  });
  ipcMain.handle('fs:reviseDocument', (_e, args) => {
    if (typeof args?.path !== 'string' || !isPathUnderRegisteredRoot(args.path)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    if (args.rootPath !== undefined) {
      if (typeof args.rootPath !== 'string' || !isPathUnderRegisteredRoot(args.rootPath)) {
        return {
          ok: false as const,
          error: 'Refused: path outside a registered project root.',
        };
      }
      const rel = path.relative(args.rootPath, args.path);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return {
          ok: false as const,
          error: 'Refused: path outside a registered project root.',
        };
      }
    }
    const requestId = typeof args?.requestId === 'string' ? args.requestId : '';
    return reviseDocument(drafterDeps(), args, (text) => {
      if (requestId) flowAwareEmit({ type: 'documentRevise', requestId, text });
    });
  });
  ipcMain.handle('fs:createBlankDocument', (_e, args) => {
    if (typeof args?.dirPath !== 'string' || !isPathUnderRegisteredRoot(args.dirPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return createBlankDocument(args);
  });
  ipcMain.handle('fs:createDocumentFromPrompt', (_e, args) => {
    if (typeof args?.dirPath !== 'string' || !isPathUnderRegisteredRoot(args.dirPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return createDocumentFromPrompt(drafterDeps(), args);
  });
  ipcMain.handle('fs:copyIntoProject', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return copyIntoProject(args);
  });
  ipcMain.handle('fs:setEverydayMarker', (_e, args) => {
    if (typeof args?.projectPath !== 'string' || !isPathUnderRegisteredRoot(args.projectPath)) {
      return {
        ok: false as const,
        error: 'Refused: path outside a registered project root.',
      };
    }
    return setEverydayMarker(args.projectPath, args.everyday === true);
  });
  ipcMain.handle('fs:createEverydayProject', async (_e, args) => {
    const made = createEverydayProject({
      title: String(args?.title ?? ''),
      goal: String(args?.goal ?? ''),
    });
    if (!made.ok) return made;
    const init = await initRepo({ projectPath: made.path });
    // The folder is real either way — the caller registers it and starts a
    // conversation. `historyReason` is what lets the sheet explain the
    // missing undo honestly instead of inventing a cause.
    return init.ok
      ? { ...made, historyOn: true as const }
      : {
          ...made,
          historyOn: false as const,
          historyReason: init.reason,
          historyError: init.error,
        };
  });

  ipcMain.handle('workspace:ensureSymlinkRoot', (_e, { workspaceId, projects, instructions }) =>
    ensureWorkspaceSymlinkRoot(workspaceId, projects, instructions),
  );
  ipcMain.handle('workspace:removeSymlinkRoot', (_e, workspaceId: string) => removeWorkspaceSymlinkRoot(workspaceId));
  ipcMain.handle('workspace:ensureCoordinatorSymlinkRoot', (_e, { coordinatorId, members }) =>
    ensureCoordinatorSymlinkRoot(coordinatorId, members),
  );
  ipcMain.handle('workspace:rebindCoordinatorRootToProjects', (_e, { coordinatorId, projects }) =>
      rebindCoordinatorRootToProjects(coordinatorId, projects),
  );
  ipcMain.handle('workspace:removeCoordinatorSymlinkRoot', (_e, coordinatorId: string) =>
    removeCoordinatorSymlinkRoot(coordinatorId),
  );

  ipcMain.handle('services:view', (_e, workspaceId: string) => services().view(workspaceId));
  ipcMain.handle('services:viewAll', (_e, workspaceIds: string[]) => services().viewAll(workspaceIds));
  ipcMain.handle('services:configDir', (_e, { workspaceId, serviceId }) =>
    services().configDir(workspaceId, serviceId),
  );
  ipcMain.handle('services:revealConfigDir', (_e, { workspaceId, serviceId }) => {
    shell.showItemInFolder(services().configDir(workspaceId, serviceId));
  });
  ipcMain.handle('services:log', (_e, { workspaceId, serviceId }) => [
    ...services().log(workspaceId, serviceId),
  ]);
  ipcMain.handle('services:searchOutput', (_e, { workspaceIds, query, includeFiles, level }) =>
    services().searchOutput(workspaceIds, query, includeFiles, level),
  );
  ipcMain.handle('services:exceptions', (_e, { workspaceId, serviceId }) =>
    services().exceptions(workspaceId, serviceId),
  );
  ipcMain.handle('services:logFile', (_e, { workspaceId, serviceId }) =>
    services().logFile(workspaceId, serviceId),
  );
  ipcMain.handle('services:revealLogFile', (_e, { workspaceId, serviceId }) => {
    const file = services().logFile(workspaceId, serviceId);
    shell.showItemInFolder(fs.existsSync(file) ? file : path.dirname(file));
  });
  ipcMain.handle('services:clearLog', (_e, { workspaceId, serviceId }) =>
    services().clearLog(workspaceId, serviceId),
  );
  ipcMain.handle('services:start', (_e, { workspaceId, serviceId, offset, ignoreHeld }) =>
    services().start(workspaceId, serviceId, { offset, ignoreHeld }),
  );
  ipcMain.handle('services:stop', (_e, { workspaceId, serviceId }) =>
    services().stop(workspaceId, serviceId),
  );
  ipcMain.handle('services:restart', (_e, { workspaceId, serviceId }) =>
    services().restart(workspaceId, serviceId),
  );
  ipcMain.handle('services:rebind', (_e, { workspaceId, serviceId, ref, path: checkout, portOffset }) =>
    services().rebind(workspaceId, serviceId, { ref, path: checkout, portOffset }),
  );
  ipcMain.handle('services:rebindAll', (_e, { workspaceId, targets }) =>
    services().rebindAll(workspaceId, targets),
  );
  ipcMain.handle('services:add', (_e, { workspaceId, spec, binding }) =>
    services().addService(workspaceId, spec, binding),
  );
  ipcMain.handle('services:removeMany', (_e, { workspaceId, serviceIds }) =>
    services().removeServices(workspaceId, serviceIds),
  );
  ipcMain.handle('services:restore', (_e, { workspaceId, removed }) =>
    services().restoreServices(workspaceId, removed),
  );
  ipcMain.handle('services:setPinned', (_e, { workspaceId, serviceId, pinnedRef }) =>
    services().setPinned(workspaceId, serviceId, pinnedRef),
  );
  ipcMain.handle('services:scan', (_e, { projects }) => services().scan(projects));
  // Detection alone, for the start page's "this can run things" card. Goes
  // round the manager on purpose: it may be off, and building it just to ask
  // would touch the keychain for a question that only reads files.
  ipcMain.handle('services:peek', (_e, args: { path: string; name: string }) => {
    try {
      return detectServices(fsRepoReader(args.path), args.name)
        .filter((p) => p.confidence !== 'low')
        .map((p) => ({ name: p.spec.name, runner: p.spec.runner }));
    } catch {
      return [];
    }
  });
  ipcMain.handle('services:findImports', (_e, { projects }) => services().findImports(projects));
  ipcMain.handle('machine:list', () => listMachineServices());
  ipcMain.handle('machine:control', (_e, { name, manager, action }) =>
    controlMachineService({ name, manager }, action),
  );
  ipcMain.handle('machine:clearCache', (_e, { kind, port }) => clearCache(kind, port));
  ipcMain.handle('services:importFile', async () => {
    if (!mainWindow) return null;
    const res = await showOpenDialog(mainWindow, {
      title: 'Import services from a file',
      properties: ['openFile', 'showHiddenFiles'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const file = res.filePaths[0];
    return { file, ...importServicesFile(file) };
  });
  ipcMain.handle('services:shareStack', (_e, { workspaceId, name, projects, serviceIds, includePins }) =>
    services().shareStack(workspaceId, { name, projects, serviceIds, includePins }),
  );
  ipcMain.handle('services:saveShare', async (_e, { text, name }: { text: string; name: string }) => {
    if (!mainWindow) return false;
    const res = await showSaveDialog(mainWindow, {
      title: 'Save shared stack',
      defaultPath: `${String(name).replace(/[^A-Za-z0-9_-]+/g, '-') || 'stack'}.overcli-stack.json`,
      filters: [{ name: 'Shared stack', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return false;
    fs.writeFileSync(res.filePath, String(text), 'utf8');
    return true;
  });
  ipcMain.handle('services:readShared', async () => {
    if (!mainWindow) return null;
    const res = await showOpenDialog(mainWindow, {
      title: 'Import a shared stack',
      properties: ['openFile'],
      filters: [{ name: 'Shared stack', extensions: ['json'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const file = res.filePaths[0];
    try {
      return { file, ...parseSharedStack(fs.readFileSync(file, 'utf8')) };
    } catch (error: unknown) {
      return { file, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle('services:matchShared', (_e, { stack, projects }) =>
    services().matchSharedRepos(stack, projects),
  );
  ipcMain.handle('services:pickFolder', async (_e, { title }: { title: string }) => {
    if (!mainWindow) return null;
    const res = await showOpenDialog(mainWindow, { title, properties: ['openDirectory'] });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });
  // Checked again here, not trusted from the sheet: what it holds becomes
  // commands this machine runs.
  ipcMain.handle('services:importShared', (_e, { workspaceId, stack, places }) => {
    const parsed = parseSharedStack(JSON.stringify(stack));
    if ('error' in parsed) throw new Error(parsed.error);
    return services().importShared(workspaceId, parsed.stack, places);
  });
  ipcMain.handle('services:import', (_e, { workspaceId, projectId, projectPath, projectName, services: imported, siblings }) =>
    services().importServices(workspaceId, { projectId, projectPath, projectName, services: imported, siblings }),
  );
  ipcMain.handle('services:setGroup', (_e, { workspaceId, serviceId, group }) =>
    services().setGroup(workspaceId, serviceId, group),
  );
  ipcMain.handle('services:setOptions', (_e, { workspaceId, serviceId, options }) =>
    services().setOptions(workspaceId, serviceId, options),
  );
  ipcMain.handle('services:setCommand', (_e, { workspaceId, serviceId, command }) =>
    services().setCommand(workspaceId, serviceId, command),
  );
  ipcMain.handle('services:setWatch', (_e, { workspaceId, serviceId, selfReloads, watch }) =>
    services().setWatch(workspaceId, serviceId, selfReloads, watch),
  );
  ipcMain.handle('services:setDebug', (_e, { workspaceId, serviceId, enabled, debugPort }) =>
    services().setDebug(workspaceId, serviceId, enabled, debugPort),
  );
  ipcMain.handle('services:setReady', (_e, { workspaceId, serviceId, ready, readyTimeoutSec }) =>
    services().setReady(workspaceId, serviceId, ready, readyTimeoutSec),
  );
  ipcMain.handle('services:setTask', (_e, { workspaceId, serviceId, task }) =>
    services().setTask(workspaceId, serviceId, task),
  );
  ipcMain.handle('services:setDeps', (_e, { workspaceId, serviceId, deps }) =>
    services().setDeps(workspaceId, serviceId, deps),
  );
  ipcMain.handle('services:taskPresets', (_e, { workspaceId, serviceId }) =>
    services().taskPresets(workspaceId, serviceId),
  );
  ipcMain.handle('services:readyCandidates', (_e, { workspaceId, serviceId }) =>
    services().readyCandidates(workspaceId, serviceId),
  );
  ipcMain.handle('services:addTask', (_e, { workspaceId, serviceId, name, command, subpath, runBefore }) =>
    services().addTask(workspaceId, serviceId, { name, command, subpath, runBefore }),
  );
  ipcMain.handle('services:duplicate', (_e, { workspaceId, serviceId, name, group, options, debugPort }) =>
    services().duplicate(workspaceId, serviceId, { name, group, options, debugPort }),
  );
  ipcMain.handle('services:explainFailure', (_e, { workspaceId, serviceId }) =>
    services().explainFailure(workspaceId, serviceId),
  );
  ipcMain.handle('services:worktrees', (_e, checkout: string) =>
    services().worktreesFor(checkout),
  );
  ipcMain.handle('services:refs', (_e, checkout: string) => services().refsFor(checkout));
  // Existence checks only — nothing is read, so this cannot leak file contents.
  ipcMain.handle('services:needsInstall', (_e, dirs: string[]) =>
    (Array.isArray(dirs) ? dirs : []).filter(
      (dir) =>
        typeof dir === 'string' &&
        path.isAbsolute(dir) &&
        fs.existsSync(path.join(dir, 'package.json')) &&
        !fs.existsSync(path.join(dir, 'node_modules')),
    ),
  );
  ipcMain.handle('services:checkoutRef', (_e, { workspaceId, serviceId, ref }) =>
    services().checkoutRef(workspaceId, serviceId, ref),
  );
  // The long tail of "why did this not start", after the deterministic rules
  // have had their say. A second step on purpose: the model is asked only
  // where the rules were going to be silent, and the pane labels what comes
  // back as a guess.
  // `kind: 'command'` is the same ask for a service with no command at all:
  // nothing failed, so the question is how it starts, not why it did not.
  // `kind: 'explain'` reads a command someone has in the editor, unsaved or not.
  ipcMain.handle('services:askAi', async (_e, { workspaceId, serviceId, kind, command }) => {
    const ask =
      kind === 'command'
        ? services().commandPrompt(workspaceId, serviceId)
        : kind === 'explain'
          ? services().explainPrompt(workspaceId, serviceId, command ?? '')
          : await services().fixPrompt(workspaceId, serviceId);
    if (!ask) return { ok: false as const, error: 'That service is gone.' };

    const settings = Store.load().settings;
    const healthy = await healthyBackends(settings.backendPaths);
    const backend = pickDrafterBackend({
      preferred: settings.preferredBackend,
      isHealthy: (candidate) => healthy.has(candidate),
      isEnabled: (candidate) => settings.disabledBackends[candidate] !== true,
    });
    if (!backend) {
      return { ok: false as const, error: 'No signed-in model is available to ask.' };
    }

    const result = await runner!.oneShot({
      backend,
      model: resolveProducerModel(backend, undefined, settings.flowModelDefaults),
      prompt: ask.prompt,
      cwd: ask.cwd,
      // Reading the checkout is most of the value — the answer is usually in a
      // properties file. Planning mode lets it read and stops it editing.
      permissionMode: 'plan',
      timeoutMs: 120_000,
      idleTimeoutMs: 45_000,
      skipGlobalMcp: true,
      cancelKey: `services:askAi:${workspaceId}:${serviceId}`,
    });
    if (!result.ok) return { ok: false as const, error: result.error };
    const { text, command: suggested, run } = splitSuggestedCommand(result.text);
    return { ok: true as const, backend, text: tidySuggestion(text), command: suggested, run };
  });
  // A step from an answer, run where the user can watch it and answer any
  // prompt: the built-in terminal, else a Terminal window. The folder comes
  // from the service, and the line is refused if it carries shell syntax.
  ipcMain.handle('services:runInTerminal', async (_e, { workspaceId, serviceId, command }) => {
    const cwd = services().runFolder(workspaceId, serviceId);
    if (!cwd) return { ok: false as const, error: 'That service has no checkout to run in.' };
    if (typeof command !== 'string' || command.trim() === '') {
      return { ok: false as const, error: 'Nothing to run.' };
    }
    return openTerminalAt(cwd, command.trim(), 'service-fix');
  });
  ipcMain.handle('services:cancelAskAi', (_e, { workspaceId, serviceId }) =>
    runner!.cancelOneShot(`services:askAi:${workspaceId}:${serviceId}`),
  );
  ipcMain.handle('services:freePort', (_e, port: number) => services().freePort(port));
  ipcMain.handle(
    'services:portStatus',
    (_e, port: number, asking?: { workspaceId: string; serviceId: string }) =>
      services().portStatus(port, asking),
  );
  ipcMain.handle('services:machineValues', () => services().machineValues());
  ipcMain.handle('services:saveMachineValues', (_e, values) => services().saveMachineValues(values));
  ipcMain.handle('services:deleteMachineBackup', () => services().deleteMachineBackup());
  ipcMain.handle('services:machineValueNeeds', (_e, workspaceIds: string[]) =>
    services().machineValueNeeds(Array.isArray(workspaceIds) ? workspaceIds : []),
  );
  ipcMain.handle('services:sharedValues', (_e, workspaceIds: string[]) =>
    services().sharedValues(Array.isArray(workspaceIds) ? workspaceIds : []),
  );
  ipcMain.handle('services:consolidateSharedValues', (_e, { workspaceIds, ids }) =>
    services().consolidateSharedValues(
      Array.isArray(workspaceIds) ? workspaceIds : [],
      Array.isArray(ids) ? ids : [],
    ),
  );
  ipcMain.handle('services:setMachineValueUsers', (_e, { name, workspaceIds, selected, form }) =>
    services().setMachineValueUsers(
      String(name ?? ''),
      Array.isArray(workspaceIds) ? workspaceIds : [],
      Array.isArray(selected) ? selected : [],
      form?.kind === 'option' ? { kind: 'option', key: String(form.key ?? '').trim() } : { kind: 'env' },
    ),
  );
  ipcMain.handle('services:resolvedOptions', (_e, { workspaceId, serviceId }) =>
    services().resolvedOptions(workspaceId, serviceId),
  );

  ipcMain.handle('org:localServer', async (_e, action: 'start' | 'stop' | 'status' | 'linkUsed') => {
    localOrgServer ??= new LocalOrgServer();
    if (action === 'start') return localOrgServer.start();
    if (action === 'stop') return localOrgServer.stop();
    if (action === 'linkUsed') localOrgServer.forgetFirstAdminLink();
    return localOrgServer.status();
  });
  ipcMain.handle('app:openExternal', (_e, url: string) => {
    if (!isSafeExternalUrl(url)) return;
    return shell.openExternal(url);
  });
  ipcMain.handle('app:showAbout', () => {
    dialog.showMessageBox({
      type: 'info',
      title: 'About overcli',
      message: 'overcli',
      detail: 'Electron GUI wrapper around the Claude CLI.\nPorted from the Swift/SwiftUI build.',
    });
  });
  ipcMain.handle('app:reloadStats', () => computeStatsOffThread());
  ipcMain.handle('app:refreshClaudeUsage', async () => (await refreshClaudeUsage()) !== null);

  // Cross-platform "an agent finished, look at me" attention nudge.
  // Skipped when the window is focused (the sidebar checkmark is enough)
  // and debounced so a batch of completions doesn't flash repeatedly.
  let lastAttentionAt = 0;
  const ATTENTION_DEBOUNCE_MS = 10_000;
  ipcMain.handle('app:notifyCompleted', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isFocused()) return;
    const now = Date.now();
    if (now - lastAttentionAt < ATTENTION_DEBOUNCE_MS) return;
    lastAttentionAt = now;
    if (process.platform === 'darwin') {
      // app.dock is undefined on Win/Linux; the platform check above
      // guards this, but we keep the optional chain for safety.
      app.dock?.bounce('informational');
    } else {
      // flashFrame(true) starts the flash; the OS clears it when the
      // user focuses the window. No need to flashFrame(false) on a
      // timer — that would steal the attention prematurely.
      mainWindow.flashFrame(true);
    }
  });

  ipcMain.handle('auth:openCliLogin', (_e, backend: Backend) => {
    if (backend === 'ollama') {
      return {
        ok: false,
        error: 'Ollama does not need CLI login — start the server from the banner.',
      };
    }
    const settings = Store.load().settings;
    const bin = resolveBackendPath(backend, settings.backendPaths[backend]);
    // Prefer the resolved absolute path so Terminal.app (which inherits a
    // different PATH than Electron) still finds the binary. If we couldn't
    // resolve it, fall back to the bare command — better than nothing.
    const cmd = bin ?? backend;
    const quoted = cmd.includes(' ') ? `"${cmd}"` : cmd;
    const args = backend === 'claude' ? 'auth login' : backend === 'codex' ? 'login' : 'auth login';
    return runInTerminal(`${quoted} ${args}`, 'agent-launch');
  });

  ipcMain.handle('terminal:popConversation', (_e, args: ConversationResumeArgs) => {
    const resume = conversationResumeCommand(args);
    if (!resume.ok) return resume;
    return openTerminalAt(args.cwd, resume.command, 'agent-launch', { external: true });
  });

  ipcMain.handle('terminal:openFolder', async (_e, { path: target }: { path: string }) => {
    // Same containment rule as popping a conversation out: only folders
    // inside a project, workspace or worktree the user has registered.
    if (!isPathUnderRegisteredRoot(target)) {
      return {
        ok: false,
        error: 'That folder is not inside a registered project root.',
      };
    }
    try {
      const stat = await fs.promises.stat(target);
      if (!stat.isDirectory()) {
        return { ok: false, error: 'That path is not a folder.' };
      }
    } catch {
      return { ok: false, error: 'That folder no longer exists.' };
    }
    return openTerminalIn(target, 'file-tree', { external: true });
  });

  // The in-app terminal drawer. Same containment rule as the external
  // window: a shell only starts inside a folder the user has registered.
  ipcMain.handle(
    'terminal:create',
    async (_e, { cwd, cols, rows }: { cwd: string; cols: number; rows: number }) => {
      if (!isPathUnderRegisteredRoot(cwd)) {
        return { ok: false, error: 'That folder is not inside a registered project root.' };
      }
      try {
        if (!(await fs.promises.stat(cwd)).isDirectory()) {
          return { ok: false, error: 'That path is not a folder.' };
        }
      } catch {
        return { ok: false, error: 'That folder no longer exists.' };
      }
      const manager = getPtyManager();
      if (!manager.ok) return manager;
      try {
        return { ok: true, session: manager.pty.create({ cwd, cols, rows }) };
      } catch (err) {
        log('error', 'terminal.create', 'Could not start a shell', err);
        return { ok: false, error: `Could not start a shell: ${(err as Error).message}` };
      }
    },
  );
  ipcMain.handle('terminal:createForConversation', async (_e, args: ConversationResumeArgs & { cols: number; rows: number }) => {
    const resume = conversationResumeCommand(args);
    if (!resume.ok) return resume;
    const manager = getPtyManager();
    if (!manager.ok) return manager;
    try {
      const session = manager.pty.create({
        cwd: args.cwd,
        cols: args.cols,
        rows: args.rows,
        command: resume.command,
      });
      return { ok: true, session };
    } catch (err) {
      log('error', 'terminal.create', 'Could not start a shell', err);
      return { ok: false, error: `Could not start a shell: ${(err as Error).message}` };
    }
  });
  ipcMain.handle('terminal:write', (_e, { id, data }: { id: string; data: string }) => {
    if (typeof data === 'string') ptyManager?.write(id, data);
  });
  ipcMain.handle(
    'terminal:resize',
    (_e, { id, cols, rows }: { id: string; cols: number; rows: number }) => {
      ptyManager?.resize(id, cols, rows);
    },
  );
  ipcMain.handle('terminal:close', (_e, { id }: { id: string }) => {
    ptyManager?.close(id);
    const win = terminalWindows.get(id);
    if (win && !win.isDestroyed()) win.close();
  });
  ipcMain.handle('terminal:snapshot', (_e, { id }: { id: string }) => ptyManager?.snapshot(id) ?? null);
  ipcMain.handle('terminal:assist', (_e, args: TerminalAssistRequest) => askForCommand(drafterDeps(), args));
  ipcMain.handle('terminal:history', (_e, { id }: { id: string }) => {
    const session = ptyManager?.list().find((t) => t.id === id);
    return session ? readShellHistory(session.shell) : [];
  });
  ipcMain.handle('terminal:list', () =>
    (ptyManager?.list() ?? []).map((t) => ({ ...t, poppedOut: terminalWindows.has(t.id) })),
  );
  ipcMain.handle('terminal:popOut', (_e, { id }: { id: string }) => popOutTerminal(id));
  ipcMain.handle('terminal:popIn', (_e, { id }: { id: string }) => {
    const win = terminalWindows.get(id);
    if (win && !win.isDestroyed()) win.close();
  });
  ipcMain.handle('explorer:popOut', (_e, { root, tabs }: { root: string; tabs?: PersistedScopeTabs }) =>
    popOutExplorer(root, tabs),
  );
  ipcMain.handle('explorer:popIn', (_e, { root }: { root: string }) => {
    const entry = explorerWindows.get(root);
    if (entry && !entry.win.isDestroyed()) entry.win.close();
  });
  ipcMain.handle('explorer:initialTabs', (_e, { root }: { root: string }) => explorerWindows.get(root)?.tabs ?? null);
  ipcMain.handle('explorer:reportTabs', (_e, { root, tabs }: { root: string; tabs: PersistedScopeTabs }) => {
    const entry = explorerWindows.get(root);
    if (entry) entry.tabs = tabs;
  });
  ipcMain.handle('explorer:list', () => [...explorerWindows.keys()]);
  ipcMain.handle('conversation:popOut', (_e, { id }: { id: UUID }) => popOutConversation(id));
  ipcMain.handle('conversation:popIn', (_e, { id }: { id: UUID }) => {
    const entry = conversationWindows.get(id);
    if (entry && !entry.win.isDestroyed()) entry.win.close();
  });
  ipcMain.handle('conversation:poppedOutList', () => [...conversationWindows.keys()]);
  ipcMain.handle('conversation:syncFromWindow', (_e, { changes }: { changes: ConversationChange[] }) => {
    if (!changes?.length) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      log('warn', 'conversation.sync', `no main window to save ${changes.length} change(s) from a conversation window`);
      return;
    }
    mainWindow.webContents.send('main:event', { type: 'conversationChangesFromWindow', changes } satisfies MainToRendererEvent);
  });

  ipcMain.handle('ollama:detect', () => detectOllama());
  ipcMain.handle('ollama:hardware', () => detectHardware());
  ipcMain.handle('ollama:catalog', () => OLLAMA_CATALOG);
  ipcMain.handle('ollama:install', () =>
      installOllama((url) => {
        void shell.openExternal(url);
      }),
  );
  ipcMain.handle('ollama:startServer', () => ollamaServer.start());
  ipcMain.handle('ollama:stopServer', () => ollamaServer.requestStop());
  ipcMain.handle('ollama:serverStatus', () => ({
    status: ollamaServer.getStatus(),
    log: ollamaServer.getLog(),
  }));

  // Forward server log + status changes to the renderer as push events.
  ollamaServer.onLog((line) => emitToRenderer({ type: 'ollamaServerLog', line }));
  ollamaServer.onStatusChange((status) => emitToRenderer({ type: 'ollamaServerStatus', status }));
  ipcMain.handle('ollama:pullModel', async (_e, { tag }: { tag: string }) => {
    const controller = new AbortController();
    pendingPulls.set(tag, controller);
    const res = await pullModel(
      tag,
      (ev) => {
        emitToRenderer({
          type: 'ollamaPull',
          event: { ...ev, tag },
        });
      },
      controller.signal,
    );
    pendingPulls.delete(tag);
    return res;
  });
  ipcMain.handle('ollama:cancelPull', (_e, { tag }: { tag: string }) => {
    pendingPulls.get(tag)?.abort();
    pendingPulls.delete(tag);
  });
  ipcMain.handle('ollama:deleteModel', async (_e, { tag }: { tag: string }) => {
    return deleteModel(tag);
  });
  ipcMain.handle('ollama:deleteSession', (_e, sessionId: string) => {
    deleteOllamaSession(sessionId);
  });
  ipcMain.handle('ollama:securityAudit', async (_e, args?: { force?: boolean }) => {
    // Always re-derive via detectOllama() rather than trusting a path from
    // the renderer — the binary path here is spawned via spawnSync, and this
    // module has no business executing a path it did not find itself.
    const det = await detectOllama();
    return auditOllama({
      serverVersion: det.version,
      binaryPath: det.binaryPath,
      serverRunning: det.running,
      serverManaged: ollamaServer.isManaged(),
      force: args?.force,
    });
  });

  ipcMain.handle('ollama:applyFix', async (_e, { fixId }: { fixId: 'update-ollama' | 'restart-loopback' }) => {
      if (fixId === 'update-ollama') {
        // detectOllama() only fills installHint when Ollama is MISSING, so ask
        // Homebrew directly — a Mac that has brew but installed Ollama from
        // the .dmg must not be told to run `brew upgrade`.
        return updateOllama((url) => {
          void shell.openExternal(url);
        }, brewManagesOllama());
      }
      if (!ollamaServer.isManaged()) {
        return {
          ok: false,
          message: 'That server was started outside overcli — quit it, then start the server here.',
        };
      }
      ollamaServer.stop();
      await new Promise((r) => setTimeout(r, 1200));
      const res = await ollamaServer.start();
    return {
      ok: res.ok,
      message: `Restarted bound to 127.0.0.1 only. ${res.message}`,
    };
  });
  ipcMain.handle('diagnostics:list', () => listSilentLog());
  ipcMain.handle('diagnostics:clear', () => clearSilentLog());
  ipcMain.handle('diagnostics:log', (_e, args) => {
    // Renderer payload is untrusted: coerce scope/message and let log()
    // normalize the level so a malformed entry can't be silently dropped.
    const { level, scope, message } = (args ?? {}) as {
      level?: LogLevel;
      scope?: unknown;
      message?: unknown;
    };
    log(level ?? 'info', String(scope ?? 'renderer'), String(message ?? ''));
  });

  // Flows: library CRUD + tool catalog. The runtime handlers
  // (startRun/listRuns/etc.) are stubbed until Phase 4 wires
  // FlowRuntime; this gives the renderer something safe to call
  // through the IPC contract.
  ipcMain.handle('flows:list', (_e, args: { projectPaths?: string[] } = {}) =>
    loadAllFlows({ projectPaths: args.projectPaths }),
  );
  ipcMain.handle('flows:save', (_e, args) => saveFlow(args));
  ipcMain.handle('flows:runCounts', () => {
    const counts: Record<string, { count: number; lastAt: number }> = {};
    for (const s of loadRunSummaries()) {
      const c = counts[s.flowId] ?? (counts[s.flowId] = { count: 0, lastAt: 0 });
      c.count += 1;
      c.lastAt = Math.max(c.lastAt, s.terminalAt);
    }
    return counts;
  });
  ipcMain.handle('flows:delete', (_e, args) => {
    const blocker = flowDeletionBlocker(
      args.flowId,
      workerEngine?.list().map((r) => r.worker) ?? [],
      scheduler?.list() ?? [],
    );
    if (blocker) return { ok: false, error: blocker } as const;
    return deleteFlow(args);
  });
  ipcMain.handle('flows:validate', (_e, args) => validateFlowYaml(args));
  ipcMain.handle('flows:toolCatalog', (_e, args) => listToolCatalog(args));
  ipcMain.handle('flows:listTemplates', () => FLOW_TEMPLATES);
  ipcMain.handle('flows:draftFromPrompt', (_e, args) => draftFlowFromPrompt(args, drafterDeps()));
  ipcMain.handle('flows:reviseFromPrompt', (_e, args) => reviseFlowFromPrompt(args, drafterDeps()));
  ipcMain.handle('flows:startRun', (_e, args) =>
    flowRuntime ? flowRuntime.startRun(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:listRuns', () => ({ runs: flowRuntime ? flowRuntime.listRuns().map(forRenderer) : [] }));
  ipcMain.handle('flows:listUnreviewedRuns', async () => (flowRuntime ? await flowRuntime.unreviewedDoneRunIds() : []));
  ipcMain.handle('flows:getRun', (_e, { runId }) => {
    const run = flowRuntime?.getRun(runId);
    return run ? forRenderer(run) : null;
  });
  ipcMain.handle('flows:artifactBody', (_e, { runId, stepId }) => flowRuntime?.artifactBody(runId, stepId) ?? null);
  ipcMain.handle('flows:resumeRun', (_e, args) =>
    flowRuntime ? flowRuntime.resumeRun(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:rerunFromStep', (_e, args) =>
    // The person at the app, re-running a step of a run on their own machine.
    flowRuntime ? flowRuntime.rerunFromStep({ runId: args.runId, stepId: args.stepId, atDesk: true }) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:adoptWorkspaceMembers', (_e, { runId }) =>
    flowRuntime
      ? flowRuntime.adoptPendingWorkspaceMembers(runId)
      : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:dismissWorkspaceMembers', (_e, { runId }) =>
    flowRuntime
      ? flowRuntime.dismissWorkspaceMembers(runId)
      : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:checkoutRunLocally', (_e, args) =>
    flowRuntime
      ? flowRuntime.checkoutRunLocally(args)
      : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:abortRun', (_e, args) =>
    flowRuntime ? flowRuntime.abortRun(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:setModelOverride', (_e, { runId, participantId, model }) =>
    flowRuntime
      ? flowRuntime.setModelOverride(runId, participantId, model)
      : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:setChrome', (_e, { runId, chrome }) =>
    flowRuntime
      ? flowRuntime.setChrome(runId, chrome)
      : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:renameRun', (_e, args) =>
    flowRuntime ? flowRuntime.renameRun(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:noteUserTurn', (_e, args) =>
    flowRuntime ? flowRuntime.noteUserTurn(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:steerRun', (_e, args) =>
    flowRuntime ? flowRuntime.steerRun(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:enterWatch', (_e, args) =>
    flowRuntime ? flowRuntime.enterWatch(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:archiveRun', (_e, args) =>
    flowRuntime ? flowRuntime.archiveRun(args) : ({ ok: false, error: 'Flow runtime not initialized.' } as const),
  );
  ipcMain.handle('flows:listWatchSources', () => listWatchSources());
  ipcMain.handle('flows:retireRunWorktrees', (_e, args) => {
    if (!flowRuntime) return { ok: false, error: 'Flow runtime not initialized.' } as const;
    return flowRuntime.retireRunWorktrees(args);
  });
  ipcMain.handle('flows:deleteRun', async (_e, args) => {
    if (!flowRuntime) return { ok: false, error: 'Flow runtime not initialized.' } as const;
    const result = await flowRuntime.deleteRunChecked({ runId: args.runId, force: args.force, keepUnmergedBranches: args.keepUnmergedBranches });
    if (result.ok) {
      emitToRenderer({ type: 'flowRunDeleted', runId: args.runId });
    }
    return result;
  });
  ipcMain.handle('flows:listRegistries', () => listRegistries());
  ipcMain.handle('flows:upsertRegistry', (_e, args) => upsertRegistry(args));
  ipcMain.handle('flows:removeRegistry', (_e, args) => removeRegistry(args));
  ipcMain.handle('flows:browseRegistry', (_e, args) => browseRegistries(args ?? {}));
  ipcMain.handle('flows:installFromRegistry', (_e, args) =>
    // Bind the installed copy to what this machine can run — the same inputs
    // the new-flow picker hands `resolveTemplateForUser`, minus any backend
    // the user switched off, which is not "available" however healthy it is.
    installFromRegistry(args, async () => {
      const settings = Store.load().settings;
      const [healthy, ollama] = await Promise.all([
        healthyBackends(settings.backendPaths),
        detectOllama().catch(() => null),
      ]);
      return {
        healthyBackends: [...healthy].filter((b) => settings.disabledBackends[b] !== true),
        ollamaModels: ollama?.running ? ollama.models.map((m) => m.name) : [],
        modelDefaults: settings.flowModelDefaults,
      };
    }),
  );
  ipcMain.handle('flows:previewRegistryFlow', (_e, args) => previewRegistryFlow(args));

  // Orchestrator: producer turn + batch dispatch over flows.
  ipcMain.handle('orchestrator:propose', (_e, args) =>
    orchestrator ? orchestrator.propose(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:startBatch', (_e, args) =>
    orchestrator ? orchestrator.startBatch(args, { background: true }) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:list', () => (orchestrator ? orchestrator.list() : []));
  ipcMain.handle('orchestrator:get', (_e, { id }) => (orchestrator ? orchestrator.get(id) : null));
  ipcMain.handle('orchestrator:abort', (_e, args) =>
    orchestrator ? orchestrator.abort(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:abortItem', (_e, args) =>
    orchestrator ? orchestrator.abortItem(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:pause', (_e, args) =>
    orchestrator ? orchestrator.pause(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:resume', (_e, args) =>
    orchestrator ? orchestrator.resume(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:retry', (_e, args) =>
    orchestrator ? orchestrator.retry(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:approveBatch', (_e, args) =>
    orchestrator ? orchestrator.approveBatch(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:rejectItem', (_e, args) =>
    orchestrator ? orchestrator.rejectItem(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  ipcMain.handle('orchestrator:delete', (_e, args) =>
    orchestrator ? orchestrator.delete(args) : ({ ok: false, error: 'Orchestrator not initialized.' } as const),
  );
  // Recent producer prompts live in their own tiny store, independent of
  // whether the orchestrator engine is up — they're just a UI convenience.
  ipcMain.handle('orchestrator:recentPrompts', () => listRecentPrompts());
  ipcMain.handle('orchestrator:recordRecentPrompt', (_e, { text }) => recordRecentPrompt(text));
  ipcMain.handle('orchestrator:deleteRecentPrompt', (_e, { text }) => deleteRecentPrompt(text));

  ipcMain.handle('schedules:list', () =>
    scheduler
      ? scheduler.list().map((schedule) => ({
          schedule,
          nextFireAt: scheduler!.nextFireAt(schedule.id),
        }))
      : [],
  );
  ipcMain.handle('schedules:save', (_e, { schedule }) =>
    scheduler ? scheduler.save(schedule) : ({ ok: false, error: 'Scheduler not initialized.' } as const),
  );
  ipcMain.handle('schedules:setEnabled', (_e, { id, enabled }) =>
    scheduler ? scheduler.setEnabled(id, enabled) : ({ ok: false, error: 'Scheduler not initialized.' } as const),
  );
  ipcMain.handle('schedules:delete', (_e, { id }) =>
    scheduler ? scheduler.remove(id) : ({ ok: false, error: 'Scheduler not initialized.' } as const),
  );
  ipcMain.handle('schedules:runNow', (_e, { id }) =>
    scheduler ? scheduler.runNow(id) : ({ ok: false, error: 'Scheduler not initialized.' } as const),
  );

  // Processes: work moving through teams and your decisions, stage by stage.
  // The board asks often, so each read first catches up with the team tasks
  // rather than waiting for the service's own poll.
  const noProcesses = { ok: false, error: 'Processes are not running yet.' } as const;
  ipcMain.handle('processes:list', () => {
    processService?.poll();
    return processService ? processService.list(desktopCaller()) : [];
  });
  ipcMain.handle('processes:get', (_e, { id }) => {
    processService?.poll();
    return processService ? processService.get(desktopCaller(), id) : noProcesses;
  });
  ipcMain.handle('processes:places', () => {
    const store = Store.load();
    return [...store.workspaces.map((w) => ({ name: w.name, path: w.rootPath, kind: 'workspace' as const })), ...store.projects.map((p) => ({ name: p.name, path: p.path, kind: 'project' as const }))];
  });
  ipcMain.handle('processes:save', (_e, { id, name, shortName, purpose, about, templateId, codeIn, stages }) => {
    if (!processService) return noProcesses;
    const me = desktopCaller();
    // A new process is yours; a changed one keeps its owner. The app has no
    // audience to pick, so one made here is open to whoever reaches it, as
    // before; published to an org, it starts private there.
    return processService.save(me, { ...(id ? { id } : { owner: { name: me.name, ...(me.slackUserId ? { slackUserId: me.slackUserId } : {}) }, access: { who: 'everyone' } }), name, shortName, purpose, about, templateId, ...(codeIn !== undefined ? { codeIn } : {}), stages });
  });
  // A process drafted from a picture of one (a data URL, or a file the
  // picker chose), matched against this app's teams and workers. Not saved:
  // the editor opens with it.
  ipcMain.handle('processes:draftFromImage', async (_e, { image, note }) => {
    if (!processService) return noProcesses;
    const raw = typeof image === 'string' ? image : '';
    const picture = raw.startsWith('data:') ? imageFromDataUrl(raw) : raw ? imageFromFile(raw) : imageFromDataUrl(raw);
    if (!picture.ok) return picture;
    const teams = (teamEngine?.list().teams ?? []).filter((t) => !t.disbanded).map((t) => ({ id: t.id, name: t.name, ...(t.purpose ? { purpose: t.purpose } : {}), members: t.members.map((m) => ({ role: m.role })) }));
    const workers = (workerEngine?.roster() ?? []).filter((w) => w.enabled).map((w) => ({ id: w.id, name: w.name, tagline: workerTagline(w) }));
    return draftProcessFromImage(drafterDeps(), { image: picture.image, ...(typeof note === 'string' && note.trim() ? { note: note.slice(0, 1000) } : {}), teams, workers });
  });
  ipcMain.handle('processes:archive', (_e, { id }) => (processService ? processService.archive(desktopCaller(), id) : noProcesses));
  ipcMain.handle('processes:submit', (_e, { processId, title, brief }) => {
    if (!processService) return noProcesses;
    const me = desktopCaller();
    const res = processService.submit({ name: me.name, ...(me.slackUserId ? { slackUserId: me.slackUserId } : {}) }, processId, { title, brief, source: 'desktop', byAdmin: me.admin });
    return res.ok ? { ok: true as const, item: res.item } : res;
  });
  ipcMain.handle('processes:act', (_e, { itemId, action, note, stageIndex, answers }) =>
    processService ? processService.act(desktopCaller(), itemId, action, { note, stageIndex, answers }) : noProcesses,
  );
  ipcMain.handle('processes:intake', (_e, { id }) => {
    const def = processService?.get(desktopCaller(), id);
    const schedules = def?.ok ? (def.process.schedules ?? []).map((s) => ({ ...s, nextAt: processService!.nextAt(s), when: processScheduleText(s.cadence) })) : [];
    const watches = (orgTriggers?.list() ?? [])
      .filter((t) => t.hand?.kind === 'process' && t.hand.processId === id && t.watch)
      .map((t) => ({ id: t.id, server: t.watch!.server, tool: t.watch!.tool, everyMinutes: t.watch!.everyMinutes, ...(t.lastFiredAt ? { lastFiredAt: t.lastFiredAt } : {}), ...(t.lastError ? { lastError: t.lastError } : {}) }));
    return { schedules, watches };
  });
  ipcMain.handle('processes:addSchedule', (_e, { id, cadence, title, brief }) => {
    if (!processService) return noProcesses;
    const res = processService.addSchedule(desktopCaller(), id, { cadence, title, brief });
    return res.ok ? { ok: true as const } : res;
  });
  ipcMain.handle('processes:removeSchedule', (_e, { id, scheduleId }) => (processService ? processService.removeSchedule(desktopCaller(), id, scheduleId) : noProcesses));
  ipcMain.handle('processes:tools', () => {
    const res = orgService?.tools(desktopCaller());
    return res?.ok ? res.tools.map((t) => t.name) : [];
  });
  ipcMain.handle('processes:toolCalls', async (_e, { server }) => (orgService ? orgService.serverTools(desktopCaller(), server) : noProcesses));
  ipcMain.handle('processes:testWatch', async (_e, { server, tool, args }) =>
    orgService ? orgService.testWatch(desktopCaller(), { server, tool, args, everyMinutes: 15 }) : noProcesses,
  );
  ipcMain.handle('processes:addWatch', (_e, { id, server, tool, args, everyMinutes, instructions }) => {
    if (!orgTriggers || !processService) return noProcesses;
    if (!processService.canSteer(desktopCaller(), id)) return { ok: false, error: 'No such process.' };
    const name = processService.find(id)?.name ?? 'A process';
    const res = orgTriggers.create({
      workerId: '',
      hand: { kind: 'process', processId: id },
      name: `${name}: new items in ${server}`,
      kind: 'watch',
      watch: { server, tool, args, everyMinutes: Math.max(5, Math.round(everyMinutes || 15)) },
      instructions: instructions ?? '',
      deliver: [],
      maxPerDay: 50,
      enabled: true,
      createdBy: desktopCaller().name,
    });
    return res.ok ? { ok: true as const } : res;
  });
  ipcMain.handle('processes:removeWatch', (_e, { triggerId }) => {
    const t = orgTriggers?.get(triggerId);
    if (!t || t.hand?.kind !== 'process') return { ok: false, error: 'No such watch.' };
    orgTriggers!.remove(triggerId);
    return { ok: true as const };
  });

  // Teams: groups of workers that take on one task at a time.
  const noTeams = { ok: false, error: 'Team engine not initialized.' } as const;
  ipcMain.handle('teams:list', () => (teamEngine ? teamEngine.list() : { teams: [], tasks: [] }));
  ipcMain.handle('teams:save', (_e, { team }) => (teamEngine ? teamEngine.save(team) : noTeams));
  ipcMain.handle('teams:delete', (_e, { id }) => (teamEngine ? teamEngine.remove(id) : noTeams));
  ipcMain.handle('teams:draftRoster', (_e, { brief, current }) =>
    teamEngine ? teamEngine.draftRoster({ brief: String(brief ?? ''), current }) : noTeams,
  );
  ipcMain.handle('teams:landCode', (_e, { taskId, projectPath }) =>
    teamEngine ? teamEngine.landCode(taskId, String(projectPath ?? '')) : noTeams,
  );
  ipcMain.handle('teams:pushCode', (_e, { taskId, projectPath }) =>
    teamEngine ? teamEngine.pushCode(taskId, String(projectPath ?? '')) : noTeams,
  );
  ipcMain.handle('teams:hireMember', (_e, { request }) => (teamEngine ? teamEngine.hireMember(request) : noTeams));
  ipcMain.handle('teams:brief', (_e, { teamId, brief, attachments, projectPath }) =>
    teamEngine
      ? teamEngine.brief(
          teamId,
          brief,
          Array.isArray(attachments) ? attachments : [],
          projectPath === null || typeof projectPath === 'string' ? projectPath : undefined,
        )
      : noTeams,
  );
  ipcMain.handle('teams:answer', (_e, { taskId, answers }) =>
    teamEngine ? teamEngine.answer(taskId, Array.isArray(answers) ? answers.map(String) : []) : noTeams,
  );
  ipcMain.handle('teams:revise', (_e, { taskId, feedback }) => (teamEngine ? teamEngine.revise(taskId, feedback) : noTeams));
  ipcMain.handle('teams:approve', (_e, { taskId }) => (teamEngine ? teamEngine.approve(taskId) : noTeams));
  ipcMain.handle('teams:continue', (_e, { taskId, extraBudgetUSD }) =>
    teamEngine ? teamEngine.continueTask(taskId, { extraBudgetUSD }) : noTeams,
  );
  ipcMain.handle('teams:continueAsNew', (_e, { taskId, brief, conversation }) =>
    teamEngine ? teamEngine.continueAsNew(taskId, String(brief ?? ''), { conversation: conversation === true }) : noTeams,
  );
  ipcMain.handle('teams:retry', (_e, { taskId }) => (teamEngine ? teamEngine.retry(taskId) : noTeams));
  ipcMain.handle('teams:skip', (_e, { taskId, stage, workerId }) =>
    teamEngine
      ? workerId
        ? teamEngine.skipPiece(taskId, Number(stage), workerId)
        : teamEngine.skipStage(taskId, Number(stage))
      : noTeams,
  );
  ipcMain.handle('teams:cancel', (_e, { taskId }) => (teamEngine ? teamEngine.cancel(taskId) : noTeams));
  ipcMain.handle('teams:accept', (_e, { taskId }) => (teamEngine ? teamEngine.accept(taskId) : noTeams));
  ipcMain.handle('teams:comment', (_e, { taskId, text, file, quote, about, workerId }) =>
    teamEngine ? teamEngine.comment(taskId, { text, ...(file ? { file } : {}), ...(quote ? { quote } : {}), ...(about ? { about } : {}), ...(workerId ? { workerId } : {}) }) : noTeams,
  );
  ipcMain.handle('teams:redoPiece', (_e, { taskId, workerId, note }) => (teamEngine ? teamEngine.redoPiece(taskId, workerId, note) : noTeams));
  ipcMain.handle('teams:deleteTask', (_e, { taskId }) => (teamEngine ? teamEngine.deleteTask(taskId) : noTeams));
  ipcMain.handle('teams:readFile', (_e, { taskId, name }) => (teamEngine ? teamEngine.readFile(taskId, name) : noTeams));
  ipcMain.handle('teams:openFolder', async (_e, { taskId }) => {
    const folder = teamEngine?.folderOf(taskId);
    if (!folder) return { ok: false, error: 'That task no longer exists.' } as const;
    fs.mkdirSync(folder, { recursive: true });
    const error = await shell.openPath(folder);
    return error ? ({ ok: false, error } as const) : ({ ok: true } as const);
  });
  ipcMain.handle('teams:openFile', async (_e, { taskId, name }) => {
    const file = teamEngine?.filePath(taskId, name);
    if (!file) return { ok: false, error: 'That file is not in the shared folder.' } as const;
    const error = await shell.openPath(file);
    return error ? ({ ok: false, error } as const) : ({ ok: true } as const);
  });
  ipcMain.handle('teams:roomAsk', (_e, { taskId, text, attachments }) =>
    teamEngine ? teamEngine.roomAsk(taskId, text, Array.isArray(attachments) ? attachments : []) : noTeams,
  );
  ipcMain.handle('teams:roomContinue', (_e, { taskId }) => (teamEngine ? teamEngine.roomContinue(taskId) : noTeams));
  ipcMain.handle('teams:roomStop', (_e, { taskId }) => (teamEngine ? teamEngine.roomStop(taskId) : noTeams));
  ipcMain.handle('teams:updatePack', (_e, { taskId, changes }) => (teamEngine ? teamEngine.updatePack(taskId, { changes }) : noTeams));
  ipcMain.handle('teams:roomStartWork', (_e, { taskId, messageId }) =>
    teamEngine ? teamEngine.roomStartWork(taskId, messageId) : noTeams,
  );
  ipcMain.handle('teams:roomDismissWork', (_e, { taskId, messageId }) =>
    teamEngine ? teamEngine.roomDismissWork(taskId, messageId) : noTeams,
  );
  ipcMain.handle('teams:roomHandOff', (_e, { taskId, messageId }) =>
    teamEngine ? teamEngine.roomHandOff(taskId, messageId) : noTeams,
  );
  ipcMain.handle('teams:roomAllowTools', (_e, { taskId, messageId }) =>
    teamEngine ? teamEngine.roomAllowTools(taskId, messageId) : noTeams,
  );

  // Workers: standing personas that plan their own shifts.
  ipcMain.handle('workers:list', () => (workerEngine ? workerEngine.list() : []));
  ipcMain.handle('workers:save', (_e, { worker }) =>
    workerEngine ? workerEngine.save(worker) : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:note', (_e, { id, orchestrationId, note }) =>
    workerEngine
      ? workerEngine.note(id, orchestrationId, note)
      : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:setEnabled', (_e, { id, enabled }) =>
    workerEngine
      ? workerEngine.setEnabled(id, enabled)
      : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:setAutoRender', (_e, { id, autoRender }) =>
    workerEngine
      ? workerEngine.setAutoRender(id, autoRender)
      : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:setTrust', (_e, { id, trust }) =>
    workerEngine ? workerEngine.setTrust(id, trust) : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:delete', (_e, { id }) =>
    workerEngine ? workerEngine.remove(id) : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:workShiftNow', (_e, { id }) =>
    workerEngine ? workerEngine.workShiftNow(id) : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:runErrand', (_e, { id, instruction, attachments, conversation, place, holdLaunch }) =>
    workerEngine
      ? workerEngine.runErrand(
          id,
          instruction,
          attachments,
          // From a chat thread: the question is yours, but the thread's turns
          // ride along and can quote anything (files, issues, web pages), so
          // nothing in it is written to the worker's memory (`untrusted`). It
          // is still its owner asking at the desktop (`atDesk`), so its work
          // starts as it would at the desk, unless the worktree couldn't be
          // saved for Undo (`holdLaunch`). See errandLaunchRule.
          // Checked here as well as in the window that asked: a worker run
          // already changing that checkout holds the launch, whatever the
          // renderer said.
          conversation
            ? {
                conversation,
                untrusted: true,
                atDesk: true,
                ...(holdLaunch || (worksInThreadCheckout(place) && !!runHoldingCheckout(flowRuntime?.listRuns() ?? [], place.worktreePath)) ? { holdLaunch: true } : {}),
                ...(place ? { place } : {}),
              }
            : { atDesk: true },
        )
      : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  // A worker's errand in a thread's worktree: save it first, put it back on
  // Undo, or bring in a worker's own branch.
  ipcMain.handle('git:snapshotWorktree', async (_e, { cwd }) => (await import('./worktreeSnapshot')).snapshotWorktree(cwd));
  ipcMain.handle('git:changedSinceSnapshot', async (_e, { cwd, snapshot }) =>
    (await import('./worktreeSnapshot')).changedSinceSnapshot(cwd, snapshot),
  );
  ipcMain.handle('git:revertSnapshotChange', async (_e, { cwd, before, after }) =>
    (await import('./worktreeSnapshot')).revertSnapshotChange(cwd, before, after),
  );
  ipcMain.handle('git:restoreWorktreeSnapshot', async (_e, { cwd, snapshot }) =>
    (await import('./worktreeSnapshot')).restoreWorktreeSnapshot(cwd, snapshot),
  );
  ipcMain.handle('git:dropWorktreeSnapshots', async (_e, { cwd, commits }) =>
    (await import('./worktreeSnapshot')).dropSnapshots(cwd, Array.isArray(commits) ? commits : []),
  );
  ipcMain.handle('git:mergeBranchInto', async (_e, { cwd, branch, expectBranch }) =>
    (await import('./worktreeSnapshot')).mergeBranchInto(cwd, branch, expectBranch),
  );
  ipcMain.handle('workers:reorder', (_e, { ids }) =>
    workerEngine ? workerEngine.reorder(ids) : ({ ok: true } as const),
  );
  // Read from the orchestrator's live batches, not the store on disk: the
  // store's loader also applies retention, and the app already holds them.
  ipcMain.handle('workers:auditLandings', () => auditWorkerLandings(orchestrator ? orchestrator.list() : []));
  // The three "update with base" steps. Each resolves the item from the live
  // batch by commit — the project and branch come from the record, not from
  // the renderer — and writes the outcome back through the orchestrator so
  // it persists and every window sees it.
  const landingItem = (orchestrationId: string, headSha: string) => {
    const o = orchestrator?.get(orchestrationId);
    const item = o?.items.find((i) => i.headSha === headSha);
    return o && item ? { o, item } : null;
  };
  ipcMain.handle('workers:updateLanding', async (_e, { orchestrationId, headSha, baseBranch }) => {
    const found = landingItem(orchestrationId, headSha);
    if (!found) return { ok: false as const, error: 'That shift is no longer on record.' };
    if (found.item.landingUpdate) return { ok: true as const, status: 'conflicts' as const, pending: found.item.landingUpdate };
    const res = await startLandingUpdate({
      projectPath: found.o.projectPath,
      headSha,
      baseBranch,
      branchName: found.item.branchName,
    });
    if (res.ok && res.status === 'merged') {
      orchestrator?.setLandingUpdate(orchestrationId, headSha, { landed: { headSha: res.headSha, branchName: res.branchName } });
    } else if (res.ok) {
      orchestrator?.setLandingUpdate(orchestrationId, headSha, { pending: res.pending });
    }
    return res;
  });
  ipcMain.handle('workers:finishLandingUpdate', async (_e, { orchestrationId, headSha, baseBranch }) => {
    const found = landingItem(orchestrationId, headSha);
    if (!found?.item.landingUpdate) return { ok: false as const, error: 'There is no update in progress for that shift.' };
    const res = await finishLandingUpdate({ projectPath: found.o.projectPath, pending: found.item.landingUpdate, baseBranch });
    if (res.ok) {
      orchestrator?.setLandingUpdate(orchestrationId, headSha, { landed: { headSha: res.headSha, branchName: res.branchName } });
    }
    return res;
  });
  ipcMain.handle('workers:discardLandingUpdate', async (_e, { orchestrationId, headSha }) => {
    const found = landingItem(orchestrationId, headSha);
    if (!found?.item.landingUpdate) return { ok: true as const };
    const res = await discardLandingUpdate({ projectPath: found.o.projectPath, pending: found.item.landingUpdate, headSha });
    if (res.ok) orchestrator?.setLandingUpdate(orchestrationId, headSha, { clear: true });
    return res;
  });
  ipcMain.handle('workers:treasury', () =>
    workerEngine
      ? workerEngine.treasury()
      : {
          treasury: { monthlyUSD: DEFAULT_TREASURY_USD },
          allocation: allocateTreasury([], () => 0, DEFAULT_TREASURY_USD),
        },
  );
  ipcMain.handle('workers:report', (_e, { sinceMs }) =>
    workerEngine
      ? workerEngine.report(sinceMs)
      : {
          generatedAt: Date.now(),
          sinceMs,
          byWorker: [],
          totals: emptyWorkerReportTotals(),
          daily: [],
        },
  );
  ipcMain.handle('workers:setTreasury', (_e, { monthlyUSD }) =>
    workerEngine
      ? workerEngine.setTreasury(monthlyUSD)
      : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:distributeFunds', () =>
    workerEngine ? workerEngine.distributeFunds() : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:files', (_e, { id }) => ({
    root: workerFilesDir(id),
    files: listWorkerFiles(id),
  }));
  ipcMain.handle('workers:file', (_e, { id, name }) => readWorkerFile(id, name));
  ipcMain.handle('workers:deleteFile', (_e, { id, name }) => deleteWorkerFile(id, name));
  ipcMain.handle('workers:deliverables', (_e, { id, task, label, title, at }) =>
    deliverableFiles({ workerId: id, task, label, title, at }),
  );
  ipcMain.handle('workers:deliverablesBatch', (_e, { requests }) =>
    (requests as Array<{ id: string; task: any; label: string; title: string; at: number }>).map((r) =>
      deliverableFiles({ workerId: r.id, task: r.task, label: r.label, title: r.title, at: r.at }),
    ),
  );
  ipcMain.handle('workers:revealFiles', (_e, { id }) => {
    try {
      shell.openPath(ensureWorkerFilesDir(id));
      return { ok: true } as const;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } as const;
    }
  });
  // Sharing a worker. The file is the JOB — see workerShare.ts for what is
  // deliberately left behind, and why an import lands in the hire editor
  // rather than on the roster.
  ipcMain.handle('workers:share', (_e, { id }) => {
    const worker = workerEngine?.list().find((row) => row.worker.id === id)?.worker;
    if (!worker) return { ok: false, error: 'No such worker.' } as const;
    const store = Store.load();
    const share = buildWorkerShare({
      worker,
      library: loadAllFlows({
        projectPaths: store.projects.map((p) => p.path),
      }),
    });
    return {
      ok: true,
      yaml: share.yaml,
      filename: share.filename,
      missingFlowIds: share.missingFlowIds,
    } as const;
  });
  ipcMain.handle('workers:shareToFile', async (_e, { id }) => {
    const worker = workerEngine?.list().find((row) => row.worker.id === id)?.worker;
    if (!worker) return { ok: false, error: 'No such worker.' } as const;
    const store = Store.load();
    const share = buildWorkerShare({
      worker,
      library: loadAllFlows({
        projectPaths: store.projects.map((p) => p.path),
      }),
    });
    if (!mainWindow) return { ok: false, error: 'No window to open a dialog from.' } as const;
    const res = await showSaveDialog(mainWindow, {
      title: `Share ${worker.name}`,
      defaultPath: share.filename,
      filters: [{ name: 'Worker', extensions: ['yaml', 'yml'] }],
    });
    if (res.canceled || !res.filePath) return { ok: true, filePath: null } as const;
    try {
      fs.writeFileSync(res.filePath, share.yaml, 'utf-8');
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } as const;
    }
    return { ok: true, filePath: res.filePath } as const;
  });
  // Deploying a worker as a CI job. Shares the same bundle as workers:share;
  // ciPlanFor additionally resolves the worker's flows so buildCiDeploy can
  // see what backends they need.
  /// Which of a plan's files already exist with DIFFERENT contents, so the
  /// preview can say "replaces" before the write rather than reporting it
  /// afterwards. Same contents is not a replacement — re-deploying an
  /// unchanged worker should not look destructive.
  function existingOf(projectPath: string, files: Array<{ path: string; contents: string }>): string[] {
    if (!projectPath) return [];
    const out: string[] = [];
    for (const f of files) {
      try {
        const abs = path.join(projectPath, f.path);
        if (fs.existsSync(abs) && fs.readFileSync(abs, 'utf-8') !== f.contents) out.push(f.path);
      } catch {
        // Unreadable is not "will be replaced" — the write will report it.
      }
    }
    return out;
  }
  /// The workspace a worker is scoped to, resolved to something a pipeline can
  /// check out.
  ///
  /// Compared case-insensitively on macOS and Windows, and that is load-bearing
  /// rather than pedantic: a worker can hold
  /// `.../Application Support/overcli/workspaces/<id>` while the store holds
  /// `.../Application Support/Overcli/workspaces/<id>` — same directory on a
  /// case-insensitive volume, different string. A strict `===` reports every
  /// such worker as an ordinary project one.
  ///
  /// Members without a git remote are separated out rather than dropped: a
  /// local-only project cannot be reproduced on a runner, and a job that
  /// silently covered less of the workspace than it claimed would be worse
  /// than one that says so.
  function workspaceFor(projectPath: string): CiWorkspace | undefined {
    if (!projectPath) return undefined;
    const fold = (p: string) =>
      (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p).replace(
        /\/+$/,
        '',
      );
    const target = fold(path.resolve(projectPath));
    const store = Store.load();
    const ws = store.workspaces.find((w) => w.rootPath && fold(path.resolve(w.rootPath)) === target);
    if (!ws) return undefined;

    const byId = new Map(store.projects.map((p) => [p.id, p]));
    const members: CiWorkspace['members'] = [];
    const unreachable: string[] = [];
    const seenDirs = new Set<string>();
    for (const pid of ws.projectIds ?? []) {
      const project = byId.get(pid);
      if (!project?.path) continue;
      const remote = originRemote(project.path);
      if (!remote) {
        unreachable.push(project.name);
        continue;
      }
      // Directory names must be unique and path-safe: two projects called
      // "api" in different orgs would otherwise check out over each other.
      let dir = project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'member';
      let n = 2;
      while (seenDirs.has(dir)) dir = `${dir}-${n++}`;
      seenDirs.add(dir);
      members.push({ name: project.name, dir, remote });
    }
    return { name: ws.name, members, unreachable };
  }

  function ciPlanFor(
    id: string,
    target: 'github' | 'jenkins',
    permissionPolicy?: import('../shared/flows/ciDeploy').WorkerCiPermissionPolicy,
  ) {
    const worker = workerEngine?.list().find((row) => row.worker.id === id)?.worker;
    if (!worker) return { ok: false as const, error: 'No such worker.' };
    const store = Store.load();
    const library = loadAllFlows({ projectPaths: store.projects.map((p) => p.path) });
    const share = buildWorkerShare({ worker, library });
    const flows = worker.flowIds
      .map((fid) => library.find((f) => f.id === fid))
      .filter((f): f is NonNullable<typeof f> => Boolean(f));
    return {
      ok: true as const,
      worker,
      plan: buildCiDeploy({
        worker,
        flows,
        target,
        permissionPolicy,
        workerYaml: share.yaml,
        missingFlowIds: share.missingFlowIds,
        workspace: workspaceFor(worker.projectPath),
      }),
    };
  }
  ipcMain.handle('workers:ciDeploy', (_e, { id, target, permissionPolicy }) => {
    const res = ciPlanFor(id, target, permissionPolicy);
    if (!res.ok) return res;
    return {
      ok: true,
      files: res.plan.files,
      steps: res.plan.steps,
      notes: res.plan.notes,
      warnings: res.plan.warnings,
      toolNotice: res.plan.toolNotice,
      block: res.plan.block ?? null,
      existing: existingOf(res.worker.projectPath, res.plan.files),
      projectPath: res.worker.projectPath,
    } as const;
  });
  ipcMain.handle('workers:ciDeployWrite', (_e, { id, target, permissionPolicy }) => {
    const res = ciPlanFor(id, target, permissionPolicy);
    if (!res.ok) return res;
    if (!res.worker.projectPath) {
      return { ok: false, error: 'This worker has no project to write into.' } as const;
    }
    // Enforced here as well as in the UI: the renderer disables the button,
    // but the handler is what actually touches the disk.
    if (res.plan.block) {
      return { ok: false, error: res.plan.block.reason } as const;
    }
    const written: string[] = [];
    // Every generated file says "Safe to edit" in its own header, so a
    // second Preview → Write is a real hazard: it would silently clobber
    // whatever the user changed since the first write. Reported rather than
    // blocked — this dialog has no "cancel", and the files ARE regenerated
    // from the worker on every write — but the caller needs to know which
    // ones it just replaced.
    const overwritten: string[] = [];
    try {
      for (const file of res.plan.files) {
        const abs = path.join(res.worker.projectPath, file.path);
        if (fs.existsSync(abs)) {
          const prior = fs.readFileSync(abs, 'utf-8');
          if (prior !== file.contents) overwritten.push(file.path);
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, file.contents, 'utf-8');
        written.push(file.path);
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } as const;
    }
    return { ok: true, written, overwritten } as const;
  });
  // The flow twin of workers:ciDeploy. Simpler because a flow has no cadence,
  // trust, journal or budget — see buildFlowCiDeploy.
  function flowCiPlanFor(
    flowId: string,
    target: 'github' | 'jenkins',
    prompt?: string,
    /// Project path OR workspace root the job should cover.
    scope = '',
  ) {
    const store = Store.load();
    const flow = loadAllFlows({ projectPaths: store.projects.map((p) => p.path) }).find(
      (f) => f.id === flowId,
    );
    if (!flow) return { ok: false as const, error: `Flow "${flowId}" not found.` };
    return {
      ok: true as const,
      plan: buildFlowCiDeploy({
        flow,
        target,
        flowYaml: serializeFlow(flow),
        prompt,
        // The chosen target may be a workspace rather than a project — a flow
        // that reads across sixteen repos is exactly the shape a runner suits.
        workspace: workspaceFor(scope),
      }),
    };
  }
  ipcMain.handle('flows:ciDeploy', (_e, { flowId, target, projectPath, prompt }) => {
    const res = flowCiPlanFor(flowId, target, prompt, projectPath);
    if (!res.ok) return res;
    return {
      ok: true,
      files: res.plan.files,
      steps: res.plan.steps,
      notes: res.plan.notes,
      warnings: res.plan.warnings,
      toolNotice: res.plan.toolNotice,
      block: res.plan.block ?? null,
      existing: existingOf(projectPath, res.plan.files),
    } as const;
  });
  ipcMain.handle('flows:ciDeployWrite', (_e, { flowId, target, projectPath, prompt }) => {
    const res = flowCiPlanFor(flowId, target, prompt, projectPath);
    if (!res.ok) return res;
    if (!projectPath) return { ok: false, error: 'No project to write into.' } as const;
    // A workspace root is not a repository — enforced here as well as in the
    // UI, because this handler is what touches the disk.
    if (res.plan.block) return { ok: false, error: res.plan.block.reason } as const;
    const written: string[] = [];
    const overwritten: string[] = [];
    try {
      for (const file of res.plan.files) {
        const abs = path.join(projectPath, file.path);
        if (fs.existsSync(abs) && fs.readFileSync(abs, 'utf-8') !== file.contents) {
          overwritten.push(file.path);
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, file.contents, 'utf-8');
        written.push(file.path);
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) } as const;
    }
    return { ok: true, written, overwritten } as const;
  });
  ipcMain.handle('ci:saveFile', async (_e, { defaultName, contents }) => {
    if (!mainWindow) return { ok: false, error: 'No window to open a dialog from.' } as const;
    const res = await showSaveDialog(mainWindow, {
      title: `Save ${defaultName}`,
      defaultPath: defaultName,
    });
    if (res.canceled || !res.filePath) return { ok: true, filePath: null } as const;
    try {
      fs.writeFileSync(res.filePath, contents, 'utf-8');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) } as const;
    }
    return { ok: true, filePath: res.filePath } as const;
  });
  ipcMain.handle('workers:import', (_e, { yaml }) => receiveWorkerYaml(yaml));
  ipcMain.handle('workers:importFromFile', async () => {
    if (!mainWindow) return { ok: false, error: 'No window to open a dialog from.' } as const;
    const res = await showOpenDialog(mainWindow, {
      title: 'Import a worker',
      properties: ['openFile'],
      filters: [{ name: 'Worker', extensions: ['yaml', 'yml'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: true, canceled: true } as const;
    let body: string;
    try {
      body = fs.readFileSync(res.filePaths[0], 'utf-8');
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } as const;
    }
    return receiveWorkerYaml(body);
  });
  ipcMain.handle('workers:journal', (_e, { id }) => (workerEngine ? workerEngine.journalFor(id) : []));
  ipcMain.handle('workers:handoffs', () => (workerEngine ? workerEngine.heldHandoffs() : []));
  ipcMain.handle('workers:away', () => (workerEngine ? workerEngine.awayState() : null));
  ipcMain.handle('workers:setAway', (_e, { until }) =>
    workerEngine ? workerEngine.setAway(until) : ({ ok: false, error: 'Worker engine not initialized.' } as const),
  );
  ipcMain.handle('workers:comeBack', () => (workerEngine ? workerEngine.comeBack() : ({ ok: true } as const)));
  ipcMain.handle('workers:cancelHandoff', (_e, { id }) =>
    workerEngine ? workerEngine.cancelHandoff(id) : { ok: false, error: 'Workers are not running.' },
  );
  ipcMain.handle('workers:sendHandoffNow', (_e, { id }) =>
    workerEngine ? workerEngine.sendHandoffNow(id) : { ok: false, error: 'Workers are not running.' },
  );
  ipcMain.handle('workers:deleteActivity', (_e, { id, orchestrationId }) =>
    workerEngine
      ? workerEngine.forgetActivity(id, orchestrationId)
      : ({ ok: false, error: 'Workers are not running.' } as const),
  );
  ipcMain.handle('workers:redoShift', (_e, { id, orchestrationId }) =>
    workerEngine
      ? workerEngine.redoShift(id, orchestrationId)
      : ({ ok: false, error: 'Workers are not running.' } as const),
  );
  ipcMain.handle('workers:resetMemory', (_e, { id }) =>
    workerEngine ? workerEngine.resetMemory(id) : ({ ok: false, error: 'Workers are not running.' } as const),
  );
  ipcMain.handle('workers:personalizeScan', async (_e, { name, jobDescription, flowId }) => {
    const store = Store.load();
    const flow = flowId
      ? loadAllFlows({ projectPaths: store.projects.map((p) => p.path) }).find((f) => f.id === flowId)
      : undefined;
    const res = await personalizeImportedWorker({ name, jobDescription, flow }, drafterDeps());
    if (!res.ok) return res;
    // Pre-fill in main rather than shipping the whole profile to the renderer:
    // the profile is the only personal record this app keeps, and the only
    // thing the import form needs from it is the answers to the questions it
    // is about to ask.
    return {
      ok: true,
      questions: prefillFromProfile(res.questions, loadUserProfile()),
      note: res.note,
    } as const;
  });
  ipcMain.handle('workers:routeErrand', (_e, { ask }) =>
    routeErrand(ask, workerEngine ? workerEngine.roster() : [], drafterDeps()),
  );
  ipcMain.handle('workers:rememberProfile', (_e, { questions }) => ({
    ok: true,
    profile: saveUserProfile(rememberAnswers(loadUserProfile(), questions ?? [], Date.now())),
  }));
  ipcMain.handle('workers:profile', () => ({ ok: true, profile: loadUserProfile() }));
  ipcMain.handle('workers:forgetProfile', (_e, { key } = {}) => ({
    ok: true,
    profile: forgetProfileFact(key),
  }));
  ipcMain.handle(
    'workers:draftFromPrompt',
    async (_e, { jobDescription, attachments, conversation, interview }) => {
    return draftWorkerFromPrompt(
      { ...(await hireDraftContext(workerEngine ? workerEngine.workerNames() : [])), jobDescription, attachments, conversation, interview, polish: true },
      drafterDeps(),
    );
    },
  );
  ipcMain.handle(
    'workers:reviseFromPrompt',
    (_e, { jobDescription, flowId, flow: unsavedFlow, instruction, attachments }) => {
      const store = Store.load();
      // An unsaved ride-along flow (hire-drafted, or already revised once)
      // is the freshest state and can't be found on disk — prefer it.
      const flow =
        unsavedFlow ??
        (flowId
          ? loadAllFlows({
              projectPaths: store.projects.map((p) => p.path),
            }).find((f) => f.id === flowId)
          : undefined);
      return reviseWorkerFromPrompt({ jobDescription, instruction, flow, attachments }, drafterDeps());
    },
  );
}

// In-flight Ollama pulls, keyed by model tag. Cancelling is just aborting
// the HTTP request we opened in pullModel.
const pendingPulls = new Map<string, AbortController>();

function fileInfo(hint: string, rootPath?: string) {
  const resolved = resolveFilePath(hint, rootPath);
  if (!resolved) {
    if (path.isAbsolute(hint) && isReadablePath(hint)) {
      return { ok: false, missing: true, error: `File not found at ${hint}.` };
    }
    return {
      ok: false,
      missing: true,
      error: `Could not find "${hint}" in any registered project.`,
    };
  }
  if (!isReadablePath(resolved)) {
    // The file exists, the viewer just won't read it. Say where it is so the
    // pane can offer the default app and Finder instead of a dead end.
    return {
      ok: false,
      outside: true,
      resolvedPath: resolved,
      error: 'This file is outside the projects and workspaces Overcli can show.',
    };
  }
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { ok: false, error: 'Path is not a regular file.' };
    const artifactPreview =
      isArtifactPreviewExtension(resolved) || isDesignCanvasFile(resolved, stat.size);
    const largeText = !artifactPreview && stat.size > MAX_TEXT_FILE_BYTES && stat.size <= MAX_OPEN_FILE_BYTES;
    const tooLarge = stat.size > MAX_OPEN_FILE_BYTES;
    const unsupportedBinary =
      !artifactPreview && (isKnownBinaryExtension(resolved) || isLikelyBinaryFile(resolved, stat.size));
    return {
      ok: true,
      resolvedPath: resolved,
      sizeBytes: stat.size,
      tooLarge,
      largeText,
      unsupportedBinary,
      error: tooLarge
        ? fileTooLargeMessage(stat.size)
        : unsupportedBinary
          ? 'This file cannot be previewed in Overcli. Open it with the system app or reveal it in Finder.'
          : undefined,
    };
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return {
        ok: false,
        missing: true,
        error: `File not found at ${resolved}.`,
      };
    }
    return { ok: false, error: err?.message ?? 'Could not inspect file' };
  }
}

function readLargeTextPreview(hint: string, rootPath?: string) {
  const resolved = resolveFilePath(hint, rootPath);
  if (!resolved)
    return {
      ok: false,
      error: `Could not find "${hint}" in any registered project.`,
    };
  if (!isReadablePath(resolved)) {
    return {
      ok: false,
      error: 'File is outside any registered project, workspace, or worktree.',
    };
  }
  try {
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_OPEN_FILE_BYTES) return { ok: false, error: fileTooLargeMessage(stat.size) };
    if (isKnownBinaryExtension(resolved) || isLikelyBinaryFile(resolved, stat.size)) {
      return {
        ok: false,
        error: 'This file cannot be previewed in Overcli. Open it with the system app or reveal it in Finder.',
      };
    }
    const fd = fs.openSync(resolved, 'r');
    try {
      const size = Math.min(stat.size, LARGE_TEXT_PREVIEW_BYTES);
      const buffer = Buffer.alloc(size);
      const bytesRead = fs.readSync(fd, buffer, 0, size, 0);
      return {
        ok: true,
        content: buffer.subarray(0, bytesRead).toString('utf-8'),
        resolvedPath: resolved,
        truncated: stat.size > bytesRead,
        totalBytes: stat.size,
        previewBytes: bytesRead,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message ?? 'Could not read large text preview',
    };
  }
}

async function readArtifactPreview(hint: string, rootPath?: string): Promise<ArtifactPreviewResult> {
  const resolved = resolveFilePath(hint, rootPath);
  if (!resolved)
    return {
      ok: false,
      error: `Could not find "${hint}" in any registered project.`,
    };
  if (!isReadablePath(resolved)) {
    return {
      ok: false,
      error: 'File is outside any registered project, workspace, or worktree.',
    };
  }
  try {
    const stat = fs.statSync(resolved);
    const ext = path.extname(resolved).slice(1).toLowerCase();
    const officeFamily = officeFamilyForExtension(ext);
    if (officeFamily) {
      const converted = await convertOfficeToPreview(resolved, officeFamily, MAX_OPEN_FILE_BYTES);
      return {
        ok: true,
        kind: 'office',
        resolvedPath: resolved,
        sizeBytes: stat.size,
        extension: ext,
        family: officeFamily,
        ...converted,
      };
    }

    const mimeType = mimeForPreviewExtension(ext);
    if (!mimeType)
      return {
        ok: false,
        error: `No artifact preview available for .${ext || 'file'}.`,
      };
    if (stat.size > MAX_OPEN_FILE_BYTES) return { ok: false, error: fileTooLargeMessage(stat.size) };
    if (mimeType === 'application/pdf') {
      const data = fs.readFileSync(resolved).toString('base64');
      return {
        ok: true,
        kind: 'pdf',
        resolvedPath: resolved,
        sizeBytes: stat.size,
        mimeType,
        fileUrl: pathToFileUrl(resolved),
        dataUrl: `data:${mimeType};base64,${data}`,
      };
    }
    const data = fs.readFileSync(resolved).toString('base64');
    return {
      ok: true,
      kind: 'image',
      resolvedPath: resolved,
      sizeBytes: stat.size,
      mimeType,
      dataUrl: `data:${mimeType};base64,${data}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message ?? 'Could not read artifact preview',
    };
  }
}

function pathToFileUrl(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  const prefixed = normalized.startsWith('/') ? normalized : `/${normalized}`;
  return encodeURI(`file://${prefixed}`);
}

function fileTooLargeMessage(bytes: number): string {
  return `File is ${formatMegabytes(bytes)} MB. Overcli only opens files under 5 MB.`;
}

function formatMegabytes(bytes: number): string {
  return Math.max(1, Math.ceil(bytes / 1024 / 1024)).toString();
}

const BINARY_EXTENSIONS = new Set([
  '7z',
  'a',
  'app',
  'avi',
  'bin',
  'bz2',
  'class',
  'dmg',
  'dll',
  'dylib',
  'eot',
  'exe',
  'gz',
  'icns',
  'jar',
  'mov',
  'mp3',
  'mp4',
  'o',
  'otf',
  'pkg',
  'rar',
  'so',
  'sqlite',
  'sqlite3',
  'tar',
  'tgz',
  'ttf',
  'war',
  'wasm',
  'woff',
  'woff2',
  'xz',
  'zip',
]);

function isKnownBinaryExtension(filePath: string): boolean {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function isArtifactPreviewExtension(filePath: string): boolean {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return !!mimeForPreviewExtension(ext) || !!officeFamilyForExtension(ext);
}

/// A design canvas published by Claude Code's `/design` skill: one HTML file
/// holding both the canvas editor and the design content (the `.dc.html`
/// artboards live in a JSON script block inside it). The editor alone is
/// ~2.4 MB, so every canvas trips the large-text cap and would render as a
/// truncated wall of minified source instead of as the design it is.
///
/// Sniffed rather than assumed from the extension, because the thing we want
/// to exempt is this specific generated shape, not every large .html on disk.
/// Both markers sit in the head, inside the first kilobyte.
function isDesignCanvasFile(filePath: string, sizeBytes: number): boolean {
  if (path.extname(filePath).toLowerCase() !== '.html') return false;
  if (sizeBytes === 0) return false;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const sample = Buffer.alloc(Math.min(sizeBytes, 4096));
    const bytesRead = fs.readSync(fd, sample, 0, sample.length, 0);
    const head = sample.subarray(0, bytesRead).toString('utf8');
    return head.includes('appifact-capabilities') || head.includes('design canvas published from Claude Code');
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function isLikelyBinaryFile(filePath: string, sizeBytes: number): boolean {
  if (sizeBytes === 0) return false;
  const fd = fs.openSync(filePath, 'r');
  try {
    const sample = Buffer.alloc(Math.min(sizeBytes, 4096));
    const bytesRead = fs.readSync(fd, sample, 0, sample.length, 0);
    if (sample.subarray(0, bytesRead).includes(0)) return true;
    let controlBytes = 0;
    for (let i = 0; i < bytesRead; i += 1) {
      const byte = sample[i];
      const allowedWhitespace = byte === 9 || byte === 10 || byte === 12 || byte === 13;
      if (byte < 32 && !allowedWhitespace) controlBytes += 1;
    }
    return bytesRead > 0 && controlBytes / bytesRead > 0.08;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function projectPreviewHints(hint: string, rootPath?: string): ProjectPreviewHintsResult {
  const resolved = resolveFilePath(hint, rootPath);
  if (!resolved)
    return {
      ok: false,
      error: `Could not find "${hint}" in any registered project.`,
    };
  const packageRoot = findNearestPackageRoot(path.dirname(resolved));
  if (!packageRoot) return { ok: false, error: 'No package.json found for this component.' };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf-8'));
    const scripts = typeof pkg?.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
    const packageManager = detectPackageManager(packageRoot);
    const commands = previewCommandsForScripts(scripts, packageManager);
    if (commands.length === 0) {
      return {
        ok: false,
        error: 'No dev, preview, Storybook, or visual test scripts found.',
      };
    }
    return { ok: true, rootPath: packageRoot, packageManager, commands };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message ?? 'Could not read package preview scripts.',
    };
  }
}

/// Take a worker share file: install the flows it carries that this library
/// is missing, and hand back the worker for the hire editor. Nothing is
/// hired here — see src/main/flows/workerShare.ts.
function receiveWorkerYaml(yaml: string) {
  const store = Store.load();
  const library = loadAllFlows({
    projectPaths: store.projects.map((p) => p.path),
  });
  const res = importWorkerYaml({
    yaml: typeof yaml === 'string' ? yaml : '',
    existingFlowIds: library.map((f) => f.id),
    // User-global, like any other flow you install from a registry: the
    // importer has not told us which project this worker will watch yet, so
    // there is no project directory to write it into.
    saveFlow: (flow) => {
      const saved = saveFlow({ flow, target: 'user' });
      return saved.ok ? ({ ok: true } as const) : ({ ok: false, error: saved.error } as const);
    },
  });
  if (!res.ok) return { ok: false, error: res.error } as const;
  return {
    ok: true,
    worker: res.result.bundle.worker,
    notes: res.result.notes,
    summary: describeImport(res.result.notes),
  } as const;
}

function findNearestPackageRoot(start: string): string | null {
  let current = path.resolve(start);
  while (isPathUnderRegisteredRoot(current)) {
    if (fs.existsSync(path.join(current, 'package.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function detectPackageManager(root: string): 'npm' | 'pnpm' | 'yarn' {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function previewCommandsForScripts(
  scripts: Record<string, unknown>,
  packageManager: 'npm' | 'pnpm' | 'yarn',
): ProjectPreviewCommand[] {
  const commands: ProjectPreviewCommand[] = [];
  const add = (id: string, label: string, kind: ProjectPreviewCommand['kind']) => {
    if (typeof scripts[id] !== 'string') return;
    commands.push({
      id,
      label,
      kind,
      command: scriptCommand(packageManager, id),
    });
  };
  add('dev', 'Run dev server', 'dev');
  add('start', 'Run start', 'dev');
  add('storybook', 'Run Storybook', 'storybook');
  add('preview', 'Run preview server', 'preview');
  add('test:visual', 'Run visual tests', 'test');
  add('test:e2e', 'Run e2e tests', 'test');
  return commands;
}

function scriptCommand(packageManager: 'npm' | 'pnpm' | 'yarn', script: string): string {
  if (packageManager === 'yarn') return `yarn ${script}`;
  if (packageManager === 'pnpm') return `pnpm run ${script}`;
  return script === 'start' ? 'npm start' : `npm run ${script}`;
}

function mimeForPreviewExtension(ext: string): string | null {
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'bmp':
      return 'image/bmp';
    case 'ico':
      return 'image/x-icon';
    default:
      return null;
  }
}

// Collect every directory the user has explicitly registered with the app
// (projects, workspaces, worktrees). Filesystem IPC handlers treat these
// as the only legal roots — a compromised renderer can't reach into
// `~/.ssh/` or `~/Library/LaunchAgents/` because those aren't registered.
function registeredRoots(): string[] {
  const state = Store.load();
  const roots = new Set<string>();
  for (const project of state.projects) {
    if (project.path) roots.add(project.path);
    for (const c of project.conversations ?? []) {
      if (c.worktreePath) roots.add(c.worktreePath);
    }
  }
  for (const workspace of state.workspaces) {
    if (workspace.rootPath) roots.add(workspace.rootPath);
    for (const c of workspace.conversations ?? []) {
      if (c.worktreePath) roots.add(c.worktreePath);
      if (c.coordinatorRootPath) roots.add(c.coordinatorRootPath);
    }
  }
  // Flow runs launched in a worktree live outside the project/workspace
  // tree — single-project runs fork a worktree, workspace runs fork one
  // PER member and front them with a coordinator symlink root. None of
  // these are registered above, so opening a ChangesBar file (which
  // realpaths through the coordinator symlink to the worktree) would be
  // rejected as "outside any registered root". Register every live run's
  // cwd + worktree paths so the file viewer/diff can reach them.
  if (flowRuntime) {
    for (const run of flowRuntime.listRuns()) {
      if (run.projectPath) roots.add(run.projectPath);
      if (run.worktreePath) roots.add(run.worktreePath);
      for (const w of run.workspaceWorktrees ?? []) {
        if (w.worktreePath) roots.add(w.worktreePath);
      }
    }
  }
  // Each worker's own directory. It lives under userData rather than in a
  // project, so nothing above registers it and the file viewer rejected every
  // deliverable a worker filed — the Files tab could list them and not open
  // one. Registered PER WORKER, never by the shared parent: the editor is
  // already scoped to one worker's root, and registering `worker-files/`
  // itself would make every colleague's directory legal to read through a
  // path that merely resolves inside it.
  if (workerEngine) {
    for (const workerId of workerEngine.workerIds()) {
      try {
        roots.add(workerFilesDir(workerId));
      } catch {
        // An id that isn't path-safe can't have a directory to register.
      }
    }
  }
  return [...roots];
}

// Containment checks compare a target against the realpath'd form of every
// registered root. Computing that means a `realpathSync` per root on EVERY
// file IPC call (open / preview / diff / git) — and each syscall is
// intercepted by on-access antivirus, so on a busy machine these dominate
// file-open latency.
//
// `realpath` of a registered directory is effectively immutable for the app's
// lifetime, so memoize it per raw path. The root *set* is NOT cached —
// `registeredRoots()` is recomputed fresh each call (cheap: in-memory store
// state only, no syscalls) — so a newly-added project or flow-run
// worktree is recognized immediately and a removed one drops out at once.
// Only successful realpaths are memoized; a root not yet on disk (a worktree
// registered just before it's created) is retried each call until it exists.
const rootRealpathMemo = new Map<string, string>();

function realpathRoot(root: string): string | null {
  const key = path.resolve(root);
  const memo = rootRealpathMemo.get(key);
  if (memo !== undefined) return memo;
  try {
    // `.native` (vs plain realpathSync) canonicalizes CASE on case-insensitive
    // filesystems (macOS/Windows). A registered root persisted with different
    // casing than the live userData dir — e.g. `.../overcli/…` vs the on-disk
    // `.../Overcli/…` after an app-name case change — resolves to the same
    // directory, and normalizing both sides here lets the case-sensitive
    // `path.relative` containment check still recognize files under it.
    const real = fs.realpathSync.native(key);
    rootRealpathMemo.set(key, real);
    return real;
  } catch {
    return null; // not memoized — the directory may appear later
  }
}

function resolvedRegisteredRoots(): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const root of registeredRoots()) {
    const real = realpathRoot(root);
    if (real && !seen.has(real)) {
      seen.add(real);
      resolved.push(real);
    }
  }
  return resolved;
}

// The renderer only needs a handful of read-oriented git subcommands to
// power the file editor, diff sheets, and branch pickers. Anything else —
// `clone`, `fetch`, `push`, `-c core.sshCommand=…`, `-C /some/dir` — is
// refused here and routed instead through the typed worktree helpers
// (git.ts exports like `mergeAgent`, `pushBranch`), which build argv
// themselves and never take free-form input.
const RENDERER_GIT_ALLOWLIST = new Set([
  'status',
  'branch',
  'diff',
  'for-each-ref',
  'rev-parse',
  'log',
  'show',
  'ls-files',
]);
function isRendererSafeGitInvocation(args: unknown, cwd: unknown): boolean {
  if (!Array.isArray(args) || args.length === 0) return false;
  if (typeof cwd !== 'string' || !cwd) return false;
  if (!isPathUnderRegisteredRoot(cwd)) return false;
  const first = args[0];
  if (typeof first !== 'string') return false;
  // Reject pre-subcommand flags that alter git's behavior globally
  // (`-c core.sshCommand=…` is the classic RCE, `-C dir` hops cwd,
  // `--exec-path` points at an attacker binary).
  if (first.startsWith('-')) return false;
  if (!RENDERER_GIT_ALLOWLIST.has(first)) return false;
  for (const a of args) {
    if (typeof a !== 'string') return false;
  }
  return true;
}

// Validate that `target` resolves inside one of the registered roots.
// Resolves symlinks via realpath on the nearest existing ancestor so a
// symlink planted inside a project can't point out to an unrelated file.
function isPathUnderRegisteredRoot(target: string): boolean {
  if (!target) return false;
  // A relative path would be resolved against the main process cwd, which
  // in a dev build is the overcli checkout itself — a registered project.
  // That let unresolved hints pass containment and then fail (or write)
  // somewhere the caller never meant. Callers resolve before validating.
  if (!path.isAbsolute(target)) return false;
  const roots = resolvedRegisteredRoots();
  if (roots.length === 0) return false;
  const resolvedTarget = resolveExistingAncestor(path.resolve(target));
  for (const resolvedRoot of roots) {
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true;
  }
  return false;
}

// Read-only carve-out for `~/.claude/plans/`. Claude writes plan files
// here from inside overcli, but the directory is never registered as a
// project/workspace/worktree so the normal validator rejects it. Allow
// reads (preview, info, large-text, artifact) but keep writes routed
// through `isPathUnderRegisteredRoot` — a compromised renderer should
// not be able to overwrite the user's plans, and the rest of `~/.claude/`
// (settings, auth, memory) stays off-limits.
function isReadablePlanPath(target: string): boolean {
  if (!target) return false;
  const plansRoot = path.join(os.homedir(), '.claude', 'plans');
  const resolvedTarget = resolveExistingAncestor(path.resolve(target));
  let resolvedRoot: string;
  try {
    resolvedRoot = fs.realpathSync.native(plansRoot);
  } catch {
    return false;
  }
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/// Readable is deliberately wider than writable. `isPathUnderRegisteredRoot`
/// is the rule for changing a file; for SHOWING one it would hide an agent's
/// own scratch output (a `/tmp` chunk it just wrote) behind an error, while
/// protecting nothing — the run made that file and its contents already
/// reached the user. `isAgentWrittenPath` opens exactly those, by provenance:
/// a path this session watched a tool create. Writes keep the strict rule.
function isReadablePath(target: string): boolean {
  return isPathUnderRegisteredRoot(target) || isReadablePlanPath(target) || isAgentWrittenPath(target) || isOpenedFile(target);
}

// `fs.realpathSync` throws if any segment is missing (e.g. a file about
// to be created). Walk up the chain until a realpathable ancestor is
// found, resolve that, then re-attach the non-existing tail. Uses
// `path.dirname` rather than splitting on `path.sep` so Windows drive
// roots (`C:\`) and POSIX root (`/`) both terminate cleanly.
function resolveExistingAncestor(p: string): string {
  const absolute = path.resolve(p);
  const tail: string[] = [];
  let current = absolute;
  while (true) {
    try {
      // `.native` canonicalizes case on case-insensitive filesystems so this
      // matches the same-cased roots from `realpathRoot` (see note there).
      return path.join(fs.realpathSync.native(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/// Thin wrapper over the injected-fs resolver in `resolveFilePath.ts` —
/// see that file for the cascade and why the caller's own root wins.
function resolveFilePath(hint: string, rootPath?: string): string | null {
  return resolveFilePathIn(hint, {
    rootPath,
    roots: registeredRoots(),
    scopeRoots: searchScope(rootPath),
    exists: (c) => fs.existsSync(c),
    listFiles: listFilesRecursive,
    home: os.homedir(),
  });
}

/// The roots a recursive basename search may walk for a click that came
/// from `rootPath`: that root itself, plus the project (or workspace, and
/// its member projects) the conversation was forked from. Nothing else —
/// a file mentioned in one conversation belongs to that conversation's
/// checkout or the repo behind it, never to an unrelated project's tree.
///
/// This is deliberately NOT `registeredRoots()`. That set is a security
/// allowlist and holds one entry per conversation that ever forked a
/// worktree, so it only grows; searching it meant a full recursive walk of
/// every tree the user had ever opened (hundreds, ~500k files) on any hint
/// that didn't resolve — e.g. clicking the chip for a deleted file.
///
/// Returns undefined when the click has no root context, which leaves the
/// resolver searching every root as it did before.
function searchScope(rootPath?: string): string[] | undefined {
  if (!rootPath) return undefined;
  const canon = (p: string) => realpathRoot(p) ?? path.resolve(p);
  const target = canon(rootPath);
  const scope = new Set<string>([rootPath]);
  const add = (p?: string) => {
    if (p) scope.add(p);
  };
  const isTarget = (p?: string) => !!p && canon(p) === target;

  const state = Store.load();
  for (const project of state.projects) {
    if (isTarget(project.path) || (project.conversations ?? []).some((c) => isTarget(c.worktreePath))) {
      add(project.path);
    }
  }
  for (const workspace of state.workspaces) {
    const owns =
      isTarget(workspace.rootPath) ||
      (workspace.conversations ?? []).some((c) => isTarget(c.worktreePath) || isTarget(c.coordinatorRootPath));
    if (!owns) continue;
    add(workspace.rootPath);
    // Workspace roots front their members through symlinks, but a hint can
    // name a member's real path — keep the member checkouts in scope too.
    for (const id of workspace.projectIds ?? []) {
      add(state.projects.find((p) => p.id === id)?.path);
    }
  }
  if (flowRuntime) {
    for (const run of flowRuntime.listRuns()) {
      const owns =
        isTarget(run.projectPath) ||
        isTarget(run.worktreePath) ||
        (run.workspaceWorktrees ?? []).some((w) => isTarget(w.worktreePath));
      if (!owns) continue;
      add(run.projectPath);
      add(run.worktreePath);
    }
  }
  return [...scope];
}

// A recursive walk costs a readdir per directory, each one antivirus-taxed,
// so the same tree getting listed twice in a second (resolver cascade, then
// the file finder mounting) is worth avoiding. Short TTL: long enough to
// collapse those bursts, short enough that a file the agent just wrote shows
// up in the finder without the user wondering why it's missing.
const FILE_LIST_TTL_MS = 15_000;
const fileListCache = new Map<string, { at: number; files: string[] }>();

// The tree can be mounted twice over the same root (standalone explorer and
// a conversation's right pane), and both relist on the same watcher event.
// Sharing the in-flight walk halves that without ever serving a stale
// listing the way a TTL cache would — the whole point of the event is that
// what's on disk just changed.
const inFlightEntryWalks = new Map<string, Promise<WalkResult>>();

function listFileEntriesShared(root: string): Promise<WalkResult> {
  const key = path.resolve(root);
  const running = inFlightEntryWalks.get(key);
  if (running) return running;
  const startedAt = Date.now();
  const walk = listFileTreeAsync(root)
    .then((result) => {
      // What the walk cost is what paces the watcher: a root that takes half
      // a second to list doesn't get relisted every 1.5s.
      noteRelistCost(root, Date.now() - startedAt);
      return result;
    })
    .finally(() => {
      inFlightEntryWalks.delete(key);
    });
  inFlightEntryWalks.set(key, walk);
  return walk;
}

function listFilesRecursive(root: string): string[] {
  const key = path.resolve(root);
  const hit = fileListCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < FILE_LIST_TTL_MS) return hit.files;
  const files = listFileEntriesSync(root).map((entry) => entry.path);
  fileListCache.set(key, { at: now, files });
  return files;
}

// Same cache as `listFilesRecursive`, off the main thread. `fs:listFiles` is
// the `@`-mention and file-finder path — both hot enough, and frequent
// enough on a cache miss, that the sync walk stalled the whole app's IPC.
// `resolveFilePath` still needs the sync version (see its own comment), but
// it shares this cache, so an async listing here still serves its hits.
async function listFilesRecursiveAsync(root: string): Promise<string[]> {
  const key = path.resolve(root);
  const hit = fileListCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < FILE_LIST_TTL_MS) return hit.files;
  const entries = await listFileEntriesAsync(root);
  const files = entries.map((entry) => entry.path);
  fileListCache.set(key, { at: now, files });
  return files;
}

let workspaceMenuKey = '';

/// The File menu names each workspace, and a native menu can't change its
/// items in place, so a workspace added, renamed or removed rebuilds it.
function refreshWorkspaceMenu(): void {
  if (newConversationMenuKey(Store.load().workspaces) !== workspaceMenuKey) buildMenu();
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const { workspaces } = Store.load();
  workspaceMenuKey = newConversationMenuKey(workspaces);
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          } as Electron.MenuItemConstructorOptions,
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Conversation',
          accelerator: 'CmdOrCtrl+N',
          click: () => placeMenuCommand('newConversation'),
        },
        {
          label: 'New Conversation In',
          submenu: newConversationInItems(workspaces, placeMenuCommand),
        },
        { type: 'separator' },
        {
          label: 'Open File…',
          accelerator: 'CmdOrCtrl+O',
          click: () => placeMenuCommand('openFile'),
        },
        {
          label: 'Open Folder…',
          accelerator: 'Shift+CmdOrCtrl+O',
          click: () => placeMenuCommand('openFolder'),
        },
        { type: 'separator' },
        {
          // ⌘W closes the tab you are on, like a browser or an editor. It used
          // to be the native `close` role, which shut the whole main window
          // and left nothing to bring it back short of a restart. Popout
          // windows have no tab strip of their own here, so for them it
          // still closes the window.
          label: 'Close Tab',
          accelerator: 'CmdOrCtrl+W',
          click: (_item, win) => {
            if (!win) return;
            if (win === mainWindow) menuCommand('closeTab');
            else win.close();
          },
        },
        {
          label: 'Close Window',
          accelerator: 'Shift+CmdOrCtrl+W',
          click: (_item, win) => win?.close(),
        },
      ],
    },
    {
      // Spelled out instead of `role: 'editMenu'` so we can stop the
      // native Undo/Redo accelerators from swallowing Cmd/Ctrl+Z before
      // it reaches the web content. The native role runs
      // document.execCommand('undo'), which is a no-op inside CodeMirror
      // (it manages its own history), so the menu was silently eating the
      // keystroke and undo looked broken in the file editor. With
      // `registerAccelerator: false` the shortcut is still shown in the
      // menu but the keydown falls through to CodeMirror's / the browser's
      // own undo handling.
      label: 'Edit',
      submenu: [
        {
          role: 'undo',
          accelerator: 'CmdOrCtrl+Z',
          registerAccelerator: false,
        },
        {
          role: 'redo',
          accelerator: 'Shift+CmdOrCtrl+Z',
          registerAccelerator: false,
        },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac
          ? ([
              { role: 'pasteAndMatchStyle' },
              { role: 'delete' },
              { role: 'selectAll' },
            ] as Electron.MenuItemConstructorOptions[])
          : ([
              { role: 'delete' },
              { type: 'separator' },
              { role: 'selectAll' },
            ] as Electron.MenuItemConstructorOptions[])),
      ],
    },
    {
      // `role: 'viewMenu'` spelled out so its zoom items go through the
      // interface-size setting. The native roles zoom by Chromium's own
      // levels and remember nothing, so the size was lost on the next launch
      // and Settings showed a value that was no longer true.
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => setUiScale(DEFAULT_UI_SCALE) },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+=',
          click: () => setUiScale(stepUiScale(Store.load().settings.uiScale, 1)),
        },
        // Same action under Cmd/Ctrl+Plus (Shift+= on most layouts, the
        // keypad key on the rest). Hidden so the menu lists it once.
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+Plus',
          visible: false,
          click: () => setUiScale(stepUiScale(Store.load().settings.uiScale, 1)),
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          click: () => setUiScale(stepUiScale(Store.load().settings.uiScale, -1)),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      // `role: 'windowMenu'` spelled out so a closed main window can be
      // brought back from here, not only from the dock.
      role: 'window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { label: 'Overcli Main Window', accelerator: 'CmdOrCtrl+Shift+0', click: () => showMainWindow() },
        // No `close` role off the Mac: its accelerator there is Ctrl+W,
        // which is Close Tab (File menu), and bound to both it could still
        // shut the window. File → Close Window (Ctrl+Shift+W) closes it.
        ...(isMac ? ([{ type: 'separator' }, { role: 'front' }] as Electron.MenuItemConstructorOptions[]) : []),
      ],
    },
    {
      // Everything the app knew how to explain about itself used to be
      // reachable only by pressing a key nobody had been told about, or by
      // having zero projects. A menu is where people look when they are
      // stuck, so this is where those surfaces live now.
      role: 'help',
      submenu: [
        { label: 'Overcli Guide', click: () => menuCommand('guide') },
        { label: 'How Overcli Works', click: () => menuCommand('basics') },
        {
          label: 'Keyboard Shortcuts',
          accelerator: 'CmdOrCtrl+/',
          // Shown, not registered — same reason as Undo/Redo above. The
          // renderer binds Cmd+/ itself and skips it inside an editor, so
          // CodeMirror keeps Mod-/ for toggling comments.
          registerAccelerator: false,
          click: () => menuCommand('shortcuts'),
        },
        { type: 'separator' },
        { label: 'Setup — CLIs and Git', click: () => menuCommand('setup') },
        { label: 'Settings…', click: () => menuCommand('settings') },
        { type: 'separator' },
        { label: "What's New", click: () => menuCommand('whatsNew') },
        { label: 'About Overcli', click: () => menuCommand('about') },
        { type: 'separator' },
        {
          label: 'Overcli Website',
          click: () => void shell.openExternal('https://overcli.app'),
        },
        {
          label: 'Report an Issue',
          click: () =>
            void shell.openExternal('https://github.com/overcodelions/overcli/issues/new'),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/// A menu item the renderer has to carry out — opening a sheet, starting a
/// conversation. Sent straight out rather than through any batching path:
/// one click, one event.
function menuCommand(command: MenuCommand, workspaceId?: UUID): void {
  emitToRenderer({ type: 'menuCommand', command, workspaceId });
}

/// A File menu item that takes the main window somewhere. Brought forward
/// first, or picking one from a popout would change a window behind it.
function placeMenuCommand(command: MenuCommand, workspaceId?: UUID): void {
  showMainWindow();
  menuCommand(command, workspaceId);
}

/// Brings the main window forward, making it again if it was closed. A
/// closed main window used to stay gone while any popout was still open,
/// because the dock only reopened when there were no windows at all.
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Skia Graphite (Chromium's Metal GPU backend, default on macOS) produces
// "Graphite insertRecording failed" GPU-process crashes and visible render
// glitches on older Intel Macs. Apple Silicon handles it fine and benefits
// from it, so only opt Intel Macs out. Mirrors the appleSilicon check in
// ollama.ts. Must run before app `ready`.
if (process.platform === 'darwin' && process.arch !== 'arm64') {
  app.commandLine.appendSwitch('disable-features', 'SkiaGraphite');
}

/// In dev the renderer is served over HTTP by Vite, and HMR appends a fresh
/// `?t=<timestamp>` cache-buster to every module on every edit. Chromium
/// treats each of those as a brand-new, permanently-cacheable URL, so the
/// HTTP cache (and the V8 code cache keyed off it) grows without bound —
/// months of dev had accumulated ~32k entries and 1.6GB of userData. Prod
/// loads from `file://` and never enters this cache, so this is dev-only.
/// Open `~/.overcli/inbox` and follow it. At launch rather than lazily, so a
/// handoff that arrived while the app was closed is on the tray from the
/// first frame. Deliberately NOT in `registerIpc`: the IPC test calls that,
/// and it must not create a folder in the real home directory — the folder
/// existing is how other tools decide overcli is installed.
function startHandoffInbox(): void {
  handoffInbox = new HandoffInbox(defaultInboxDir(), (handoffs) =>
    emitToRenderer({ type: 'handoffsChanged', handoffs }),
  );
  try {
    handoffInbox.start();
  } catch (e) {
    log('warn', 'handoffInbox.start', 'Could not open the handoff inbox', e);
  }
}

/// New tasks on the org servers this desktop takes work from, each told once.
const toldDesktopTasks = new Set<string>();
async function pollDesktopTasks(): Promise<void> {
  for (const e of listOrgServers()) {
    if (!e.takesWork) continue;
    const at = orgServerAccess(e.id);
    if (!at.ok) continue;
    const res = await orgCall<{ tasks?: Array<{ id: string; workerName: string; task: string; status: string }> }>(at.url, at.token, 'GET', '/api/desktop/tasks');
    if (!res.ok) continue;
    for (const t of res.data.tasks ?? []) {
      if (toldDesktopTasks.has(t.id) || t.status !== 'waiting') continue;
      toldDesktopTasks.add(t.id);
      host().notify({ title: `${t.workerName} handed you a task`, body: `${t.task.slice(0, 160)}${t.task.length > 160 ? '…' : ''} Open Workers → Org to allow or decline it.` });
    }
  }
}

/// A chat asking to change something on an org server: one question at a
/// time, shown in the app's own window (OrgChangeDialog), with what it would
/// do laid out field by field. The window comes forward; unanswered in ten
/// minutes, or no window at all (headless): no.
const ORG_CHANGE_WAIT_MS = 10 * 60_000;
const orgChangeAnswers = new Map<string, (allow: boolean) => void>();
let orgChangeQueue: Promise<unknown> = Promise.resolve();
function confirmOrgChange(req: OrgChangeRequest): Promise<boolean> {
  const ask = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
      if (!win) return resolve(false);
      const chat = (() => {
        const s = Store.load();
        for (const list of [...s.projects.map((p) => p.conversations), ...s.workspaces.map((w) => w.conversations)]) {
          const c = list?.find((x) => x.id === req.conversationId);
          if (c) return c.name;
        }
        return null;
      })();
      const id = randomUUID();
      const timer = setTimeout(() => {
        orgChangeAnswers.delete(id);
        emitToRenderer({ type: 'orgChangeRequest', id, done: true });
        resolve(false);
      }, ORG_CHANGE_WAIT_MS);
      orgChangeAnswers.set(id, (allow) => {
        clearTimeout(timer);
        orgChangeAnswers.delete(id);
        resolve(allow);
      });
      if (!win.isFocused()) {
        if (win.isMinimized()) win.restore();
        win.show();
        if (process.platform === 'darwin') app.dock?.bounce('critical');
        host().notify({ title: `A chat wants to change something on ${req.org}`, body: `${chat ? `“${chat}”` : 'A chat'} is waiting for you to allow or refuse it.` });
      }
      emitToRenderer({ type: 'orgChangeRequest', id, ...(chat ? { chat } : {}), org: req.org, name: req.name, args: req.args ?? {} });
    });
  const next = orgChangeQueue.then(ask, ask);
  orgChangeQueue = next.catch(() => false);
  return next.catch(() => false);
}

/// Open `~/.overcli/inbox/connections` — databases overdb publishes to the
/// org — and push what is there. Making the folder is what tells overdb this
/// app can take them, so it is made whether or not anyone is signed in to an
/// org; what arrives before a sign-in waits for one. Not in `registerIpc`,
/// for the same reason as the handoff inbox.
function startConnectionsInbox(): void {
  const signInFirst = { ok: false as const, error: 'Sign this app in to your org first: Settings → Your orgs.', retry: true };
  // One notice per push that has to wait, not one per scan.
  const toldWaiting = new Set<string>();
  connectionsInbox = new ConnectionsInbox(
    defaultConnectionsDir(),
    async (push) => {
      // The default org server: the one publishing goes to.
      const at = orgServerAccess();
      if (!at.ok) return { ...signInFirst, error: at.error };
      const url = { url: at.url };
      const token = at.token;
      return publishOverdbConnectionToOrg(url.url, token, push);
    },
    {
      pushed: (push, message) => {
        toldWaiting.delete(push.id);
        host().notify({ title: `${push.connection.name} sent to your org`, body: message });
      },
      waiting: (push, error) => {
        log('info', 'overdbInbox', `${push.connection.name} is waiting: ${error}`);
        if (toldWaiting.has(push.id)) return;
        toldWaiting.add(push.id);
        host().notify({ title: `${push.connection.name} from overdb is waiting`, body: `It goes to your org once this is fixed: ${error}` });
      },
      rejected: (name, reason) => host().notify({ title: 'A database from overdb was not sent', body: `${name}: ${reason}` }),
    },
    () => {
      const at = orgServerAccess();
      return at.ok ? { signedIn: true, url: at.url, ...(at.entry.name ? { org: at.entry.name } : {}) } : { signedIn: false, error: at.error };
    },
  );
  try {
    connectionsInbox.start();
  } catch (e) {
    log('warn', 'connectionsInbox.start', 'Could not open the connections inbox', e);
  }
}

/// Open `~/.overcli/inbox/apis` — APIs overapi publishes to the org — and
/// push what is there. The same as the connections inbox above: making the
/// folder is what tells overapi this app can take them.
function startApisInbox(): void {
  const signInFirst = { ok: false as const, error: 'Sign this app in to your org first: Settings → Your org.', retry: true };
  apisInbox = new ApisInbox(
    defaultApisDir(),
    async (push) => {
      // The default org server: the one publishing goes to.
      const at = orgServerAccess();
      if (!at.ok) return { ...signInFirst, error: at.error };
      const url = { url: at.url };
      const token = at.token;
      return publishOverapiProjectToOrg(url.url, token, push);
    },
    {
      pushed: (push, message) => host().notify({ title: `${push.project.title || push.project.name} sent to your org`, body: message }),
      waiting: (push, error) => log('info', 'overapiInbox', `${push.project.name} is waiting: ${error}`),
      rejected: (name, reason) => host().notify({ title: 'An API from overapi was not sent', body: `${name}: ${reason}` }),
    },
  );
  try {
    apisInbox.start();
  } catch (e) {
    log('warn', 'apisInbox.start', 'Could not open the APIs inbox', e);
  }
}

async function clearDevHttpCache(): Promise<void> {
  if (!isDev) return;
  try {
    await session.defaultSession.clearCodeCaches({ urls: [] });
    await session.defaultSession.clearCache();
    log('info', 'main.devCache', 'Cleared dev HTTP + code caches');
  } catch (err) {
    log('warn', 'main.devCache', 'Failed to clear dev caches', err);
  }
}

// Scheme privileges are only accepted before the app is ready, so this
// cannot move into whenReady below.
registerPreviewScheme();

// Finder's "Open With", a file dropped on the Dock icon, `open -a Overcli x`.
// macOS can send this before the app is ready — it is how a cold launch from
// a file arrives — so it is registered here and the files wait for a window.
const filesToOpen: string[] = [];
let readyForFiles = false;
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (readyForFiles) openFileWindow(filePath);
  else filesToOpen.push(filePath);
});

app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  handlePreviewProtocol();
  void clearDevHttpCache();
  // In dev the dock shows Electron's default icon because we're running the
  // Electron binary directly (no .app bundle). Override it so dev matches prod.
  if (isDev && process.platform === 'darwin' && app.dock) {
    const devIcon = path.join(__dirname, '..', '..', 'build', 'icon.png');
    if (fs.existsSync(devIcon)) app.dock.setIcon(devIcon);
  }
  // Apply navigation + window-open locks to every webContents — not just
  // mainWindow — so any future child contents inherits the same clamps.
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      const current = contents.getURL();
      if (url === current) return;
      event.preventDefault();
      if (isSafeExternalUrl(url)) shell.openExternal(url);
    });
  });
  // Before anything below can read one: sign-ins, webhook token, services.
  await unlockStoredSecrets(() => {
    // Slack found no tokens and stopped; it has them now.
    if (slackBridge && !slackBridge.running && slackEnabled()) void slackBridge.start();
  });
  registerIpc();
  startHandoffInbox();
  startConnectionsInbox();
  startApisInbox();
  // Build the Work search's prompt index once the window is up, so the first
  // search doesn't pay for reading every transcript.
  setTimeout(() => warmPromptIndex(), 20_000);
  // Learn the user's MCP servers and account connectors in the background,
  // so the first hire or flow draft already knows them. A no-op once any
  // real Claude session has reported them.
  void ensureMcpSeen(resolveBackendPath('claude', Store.load().settings.backendPaths.claude)).catch(() => {});
  buildMenu();
  // Before the window exists, so the renderer's first `app:whatsNew` call
  // already sees a baseline and a fresh install isn't handed four changelogs.
  seedWhatsNewBaseline();
  createWindow();
  statusSurface = new StatusSurface({
    prefsPath: path.join(app.getPath('userData'), 'status-surface.json'),
    preloadPath: path.join(__dirname, '..', 'preload', 'index.js'),
    loadRenderer: loadRendererInto,
    onAction: runStatusAction,
    mainWindowBounds: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null),
    readLimit: statusLimit,
    log,
  });
  statusSurface.start();
  readyForFiles = true;
  for (const f of filesToOpen.splice(0)) openFileWindow(f);

  // Nudge self-updating CLIs (claude, codex) in the background, hidden, so
  // they're on the latest version next time the user runs a turn. Throttled
  // to once/day and fire-and-forget — never blocks window creation.
  primeBackendUpdates();

  // Self-update the app itself from the GitHub Releases feed. No-op in dev and
  // on unsigned macOS builds (Squirrel rejects those).
  initAutoUpdater(() => mainWindow);

  // Dock click. Reopens the main window whenever it is gone, not only when
  // every window is — a popout left open used to block it.
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  });
});

app.on('window-all-closed', () => {
  runner?.killAll();
  if (process.platform !== 'darwin') app.quit();
});

type ConversationResumeArgs = { cwd: string; backend: Backend; sessionId?: string; model?: string };

/// The CLI line that picks a conversation back up in a terminal — the system
/// one or the drawer's. Built here from validated parts, never taken from the
/// renderer as a string, because it is typed into a shell.
function conversationResumeCommand({
  cwd,
  backend,
  sessionId,
  model,
}: ConversationResumeArgs): { ok: true; command: string } | { ok: false; error: string } {
  if (backend === 'ollama') {
    return {
      ok: false,
      error: 'Ollama runs in-app — there is no CLI to resume in a terminal.',
    };
  }
  if (!isPathUnderRegisteredRoot(cwd)) {
    return {
      ok: false,
      error: 'Workspace path is not inside a registered project root.',
    };
  }
  // Only Claude/Gemini support `--resume`; Codex ignores sessionId
  // entirely when popping to terminal. Validate only the backends that
  // actually embed the ID into the shell command.
  const needsResumeId = backend === 'claude' || backend === 'gemini';
  // Session IDs come from backend CLIs (UUID-like for claude/gemini).
  // Anything with shell metacharacters is rejected so it can't escape
  // into the shell line as a separate command.
  if (needsResumeId && sessionId && !/^[A-Za-z0-9._-]+$/.test(sessionId)) {
    return {
      ok: false,
      error: 'Session ID contains unexpected characters.',
    };
  }
  const settings = Store.load().settings;
  const bin = resolveBackendPath(backend, settings.backendPaths[backend]);
  const cmd = bin ?? backend;
  const quoted = cmd.includes(' ') ? `"${cmd}"` : cmd;
  // Codex has no --resume flag; just drop the user into the interactive
  // TUI in the workspace and they can pick up from there.
  const resumeSuffix = sessionId && needsResumeId ? ` --resume ${sessionId}` : '';
  // Carry the session's model across. Without it the CLI resumes on its own
  // default and silently swaps the model out from under the conversation.
  // Same metacharacter guard as the session id — this lands in a shell line,
  // so anything exotic is dropped rather than escaped.
  const modelFlag = backend === 'claude' || backend === 'copilot' ? '--model' : '-m';
  const modelSuffix = model && /^[A-Za-z0-9._-]+$/.test(model) ? ` ${modelFlag} ${model}` : '';
  return { ok: true, command: `${quoted}${resumeSuffix}${modelSuffix}` };
}

function emitToAllWindows(event: MainToRendererEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('main:event', event);
  }
}

/// Shells moved out of the drawer into windows of their own, by terminal id.
const terminalWindows = new Map<string, BrowserWindow>();

/// A shell in its own overcli window: the same shell, still running, just
/// somewhere with more room. Closing the window hands it back to the drawer
/// rather than ending it, so nothing running there is lost by tidying up.
function popOutTerminal(id: string): { ok: true } | { ok: false; error: string } {
  const existing = terminalWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return { ok: true };
  }
  if (!ptyManager?.list().some((t) => t.id === id)) {
    return { ok: false, error: 'That terminal has already closed.' };
  }
  const win = createPopoutWindow({ terminal: id }, { width: 960, height: 600, minWidth: 420, minHeight: 240, title: 'Terminal' });
  terminalWindows.set(id, win);
  win.on('closed', () => {
    terminalWindows.delete(id);
    emitToAllWindows({ type: 'terminalPoppedOut', id, out: false });
  });
  emitToAllWindows({ type: 'terminalPoppedOut', id, out: true });
  return { ok: true };
}

/// The renderer bundle, told by its query string which one thing to show
/// (see the renderer's main.tsx).
function loadRendererInto(win: BrowserWindow, query: Record<string, string>): void {
  if (isDev && DEV_URL) {
    const url = new URL(DEV_URL);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query });
  }
}

/// The rolling usage window for the pill's footer, from the last `/usage`
/// the app captured. Older than six hours says nothing useful about now.
function statusLimit(): StatusSummary['limit'] | null {
  const snap = readClaudeUsage();
  if (!snap || Date.now() - snap.capturedAt > 6 * 60 * 60 * 1000) return null;
  const w = snap.windows.find((x) => x.windowMinutes === 300 && x.usedPercent !== null);
  return w && w.usedPercent !== null ? { label: '5h limit', usedPercent: w.usedPercent } : null;
}

/// Carry out what the pill or the menu-bar item asked for. Opening anything
/// brings the main window forward; an answer is given without stealing focus.
/// Either way the main window does the work, with the chat's own code.
function runStatusAction(action: StatusAction): void {
  // Answers and org decisions happen without taking focus; anything that
  // opens something brings the window forward.
  if (action.type !== 'answer' && action.type !== 'orgDecide') showMainWindow();
  if (action.type === 'showApp') return;
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) return;
  mainWindow.webContents.send('main:event', { type: 'statusAction', action });
}

/// A second overcli window: the same renderer bundle, told by its query
/// string which one thing to show (see the renderer's main.tsx).
function createPopoutWindow(
  query: Record<string, string>,
  size: { width: number; height: number; minWidth: number; minHeight: number; title: string },
): BrowserWindow {
  const win = new BrowserWindow({
    ...size,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#1c1c21',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  loadRendererInto(win, query);
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.setZoomFactor(Store.load().settings.uiScale);
  });
  return win;
}

/// A conversation in its own overcli window — two chats side by side on two
/// screens, or one kept in view while you work in another. The main window
/// keeps the conversation's place and saves it; this window streams it and
/// can send. One window per conversation; asking again brings it forward.
function popOutConversation(id: UUID): { ok: true } | { ok: false; error: string } {
  const existing = conversationWindows.get(id);
  if (existing && !existing.win.isDestroyed()) {
    existing.win.show();
    existing.win.focus();
    return { ok: true };
  }
  const conversation = findStoredConversation(id);
  if (!conversation) return { ok: false, error: 'Only a saved conversation can have a window of its own.' };
  const win = createPopoutWindow(
    { conversation: id },
    { width: 900, height: 900, minWidth: 480, minHeight: 400, title: conversation.name || 'Conversation' },
  );
  conversationWindows.set(id, { win, lastSent: JSON.stringify(conversation) });
  win.on('closed', () => {
    conversationWindows.delete(id);
    emitToRenderer({ type: 'conversationPoppedOut', id, out: false });
  });
  emitToRenderer({ type: 'conversationPoppedOut', id, out: true });
  return { ok: true };
}

/// Files opened from outside overcli, each in a window of its own, by path.
const fileWindows = new Map<string, BrowserWindow>();

/// One file in its own window: the editor and nothing else, like opening a
/// document in any other app. The file — only it — becomes readable and
/// savable (openedFiles.ts). Opening it again brings its window forward.
function openFileWindow(filePath: string): void {
  const file = noteOpenedFile(filePath);
  if (!file) {
    log('warn', 'main.openFile', `not a file overcli can open: ${filePath}`);
    return;
  }
  const existing = fileWindows.get(file);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return;
  }
  const win = createPopoutWindow({ file }, { width: 1000, height: 760, minWidth: 480, minHeight: 320, title: path.basename(file) });
  fileWindows.set(file, win);
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Discard changes', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'Close with unsaved changes?',
      detail: `Edits to ${path.basename(file)} that have not been saved will be lost.`,
    });
    if (choice === 0) event.preventDefault();
  });
  win.on('closed', () => fileWindows.delete(file));
  app.addRecentDocument(file);
}

/// Explorers moved into windows of their own, by root path. `tabs` starts as
/// what the main window handed over and follows the window's own tabs after,
/// so closing it gives back what was open at the end.
const explorerWindows = new Map<string, { win: BrowserWindow; tabs: PersistedScopeTabs | null }>();

/// A folder's tree and editor in their own overcli window — code on one
/// screen, the conversation on another. One window per root; asking again
/// just brings it forward.
function popOutExplorer(root: string, tabs?: PersistedScopeTabs): { ok: true } | { ok: false; error: string } {
  const existing = explorerWindows.get(root);
  if (existing && !existing.win.isDestroyed()) {
    existing.win.show();
    existing.win.focus();
    return { ok: true };
  }
  if (!isPathUnderRegisteredRoot(root)) return { ok: false, error: 'That folder is not in a project.' };
  const win = createPopoutWindow(
    { explorer: root },
    { width: 1200, height: 800, minWidth: 560, minHeight: 320, title: path.basename(root) },
  );
  explorerWindows.set(root, { win, tabs: tabs ?? null });
  // The window blocks its own unload while a file has unsaved edits; the
  // question belongs here, since a renderer can't ask during unload.
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Discard changes', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'Close with unsaved changes?',
      detail: 'Edits that have not been saved in this window will be lost.',
    });
    if (choice === 0) event.preventDefault();
  });
  win.on('closed', () => {
    const last = explorerWindows.get(root)?.tabs ?? undefined;
    explorerWindows.delete(root);
    emitToAllWindows({ type: 'explorerPoppedOut', root, out: false, tabs: last });
  });
  emitToAllWindows({ type: 'explorerPoppedOut', root, out: true });
  return { ok: true };
}

/// Built on the first terminal opened, not at startup: node-pty is a native
/// module, and one that fails to load should cost the drawer, not the app.
let ptyManager: PtyManager | null = null;
function getPtyManager(): { ok: true; pty: PtyManager } | { ok: false; error: string } {
  if (ptyManager) return { ok: true, pty: ptyManager };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodePty = require('node-pty') as { spawn: PtySpawn };
    // Only the grouping of output by command depends on these files, so a
    // disk that won't take them costs that and not the terminal.
    let integrationDir: string | undefined = path.join(app.getPath('userData'), 'shell-integration');
    try {
      writeShellIntegration(integrationDir);
    } catch (err) {
      log('warn', 'terminal.integration', 'Could not write the shell integration files', err);
      integrationDir = undefined;
    }
    // To every window, not just the main one: a popped-out shell's own
    // window has to hear its output too.
    ptyManager = new PtyManager({ spawn: nodePty.spawn, emit: emitToAllWindows, integrationDir });
    return { ok: true, pty: ptyManager };
  } catch (err) {
    log('error', 'terminal.load', 'Could not load node-pty', err);
    return { ok: false, error: 'The built-in terminal is not available in this build.' };
  }
}

// Logins, installs and preview commands open in the drawer rather than a
// Terminal window, unless the user prefers the system one. Anything that
// can't start here falls back to the system terminal (see terminal.ts).
setEmbeddedTerminal((cwd, command) => {
  if (Store.load().settings.useSystemTerminal) return null;
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const manager = getPtyManager();
  if (!manager.ok) return null;
  try {
    const session = manager.pty.create({ cwd, cols: 100, rows: 24, command: command ?? undefined });
    emitToRenderer({ type: 'terminalOpened', session });
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return { ok: true };
  } catch (err) {
    log('error', 'terminal.create', 'Could not start a shell', err);
    return null;
  }
});

let flushedRuns = false;
// "Try it on this Mac": an org server the app started, which lives only as
// long as the app does.
let localOrgServer: LocalOrgServer | null = null;
app.on('before-quit', (event) => {
  runner?.killAll();
  statusSurface?.dispose();
  statusSurface = null;
  localOrgServer?.stop();
  ptyManager?.closeAll();
  // A service left running after the window closes is a port held by a
  // process the user has no way to find — so stopping them is the default.
  // Turning it off is for the person who deliberately keeps a database up
  // between sessions.
  if (Store.load().settings?.servicesStopOnQuit !== false) void servicesManager?.stopAll();
  symbolLookup?.dispose();
  closeAllTreeWatchers();
  handoffInbox?.dispose();
  connectionsInbox?.dispose();
  apisInbox?.dispose();
  // Drop the pending timers so a quit can't fire a schedule or a worker
  // shift into a runtime that's already tearing its subprocesses down.
  scheduler?.dispose();
  workerEngine?.dispose();
  slackBridge?.stop();
  processService?.stop();
  ollamaServer.stop();
  stopStatsWorker();
  // Store writes are debounced now (see store.save). Take the freshest
  // snapshot synchronously so a quit inside the debounce window can't drop
  // the last mutation.
  flushStoreSync();
  // Team task writes are coalesced the same way (see teamsStore.saveTeamTask).
  flushTeamTasks();
  // Run writes are async now (see runsStore.saveRun). Defer the first quit
  // long enough to flush any in-flight checkpoint to disk, then quit for real.
  // Writes are sub-10ms, so the delay is imperceptible. The same hold gives
  // an update one last look, so one restart is enough to install it.
  if (!flushedRuns) {
    event.preventDefault();
    void Promise.all([flushRuns(), checkBeforeQuit()]).finally(() => {
      flushedRuns = true;
      app.quit();
    });
  }
});

// Silence "uncaught exception" dialogs during dev — errors still land in
// the devtools console. Don't do this in prod where a real crash should
// surface.
if (isDev) {
  process.on('uncaughtException', (err) => {
    log('error', 'main.uncaughtException', 'Uncaught main-process exception', err);
  });
}
