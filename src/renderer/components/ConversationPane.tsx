import { useEffect, useMemo, useRef, useState } from 'react';
import { collectCoordinatorMembers, useStore } from '../store';
import { useRunnerCompletedAt, useRunnerEvents } from '../runnersStore';
import { ConversationHeader } from './ConversationHeader';
import { ChatView } from './ChatView';
import { InputBar } from './InputBar';
import { SiblingRepoCard } from './SiblingRepoCard';
import { StatsFooter } from './StatsFooter';
import { FileEditorPane } from './FileEditorPane';
import { ExplorerPane } from './ExplorerPane';
import { ResizableDivider } from './ResizableDivider';
import { ChangesBar } from './ChangesBar';
import { RunOnBranchButton } from './RunOnBranchButton';
import { serviceWorkspaceIdsForConversation } from '../conversationLookup';
import { splitOwnChanges, touchedPaths } from '../conversationTouchedFiles';
import { isEverydayProject } from '@shared/everydayProjects';
import { RunningIndicator } from './RunningIndicator';
import { ManualCommand } from './ManualCommand';
import { useConversation } from '../hooks';
import type { Backend, UUID } from '@shared/types';
import { backendName } from '../theme';

const EDITOR_MIN = 320;
// Chat must keep at least this many px; editor caps at (container - CHAT_MIN).
const CHAT_MIN = 360;

/// The conversation area: the selected conversation, optionally a second
/// one beside it (the split), and the file editor or explorer on the right.
/// The editor belongs to the selected conversation, so it sits past both.
export function ConversationPane() {
  const convId = useStore((s) => s.selectedConversationId);
  const splitId = useStore((s) => s.splitConversationId);
  const poppedOut = useStore((s) => s.poppedOutConversationIds);
  const splitConv = useConversation(splitId);
  const openFilePath = useStore((s) => s.openFilePath);
  // The file editor sits next to the conversation when the subagent
  // drawer is closed. When the drawer is open, the editor moves to
  // the far right (mounted by App.tsx) so the conversation isn't
  // displaced. We suppress this inline slot in that case regardless
  // of who triggered the open — drawer-side click, main-transcript
  // click, or sheet — so file panes don't fight for the same gap.
  const subagentDrawerOpen = useStore((s) => !!s.subagentDrawerParentId);
  // When `openExplorer` is called (from a project/workspace row or the
  // conversation header's folder icon) it sets `explorerRootPath`
  // without touching `detailMode` — that's our signal to mount the
  // explorer in the right pane instead of the bare FileEditorPane.
  const explorerRootPath = useStore((s) => s.explorerRootPath);
  const settings = useStore((s) => s.settings);
  const saveSettings = useStore((s) => s.saveSettings);
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    if (!containerRef.current) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) setContainerWidth(entry.contentRect.width);
    });
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);
  const showSplit = !!splitId && !!splitConv && splitId !== convId;
  // Each chat column keeps its minimum; the editor gets what's left.
  const editorMax = Math.max(EDITOR_MIN + 40, containerWidth - CHAT_MIN * (showSplit ? 2 : 1));
  const [width, setWidth] = useState(
    () => clamp(settings.editorPaneWidth ?? 540, EDITOR_MIN, editorMax),
  );
  useEffect(() => {
    setWidth((w) => clamp(settings.editorPaneWidth ?? w, EDITOR_MIN, editorMax));
  }, [settings.editorPaneWidth, editorMax]);

  const splitPanel = useRef<HTMLDivElement>(null);
  const explorerOpen = !!explorerRootPath;
  const editorVisible = explorerOpen || (!!openFilePath && !subagentDrawerOpen);
  // The side conversation takes what's left after the main chat's minimum
  // and the editor, if it's open.
  const splitRoom = containerWidth - (editorVisible ? width : 0);
  const splitMax = Math.max(CHAT_MIN, splitRoom - CHAT_MIN);
  const [splitRatio, setSplitRatio] = useState(() => settings.splitPaneRatio ?? 0.5);
  useEffect(() => {
    setSplitRatio(settings.splitPaneRatio ?? 0.5);
  }, [settings.splitPaneRatio]);
  const toRatio = (px: number) => (splitRoom > 0 ? Math.min(1, Math.max(0, px / splitRoom)) : 0.5);

  const sideWidth = clamp(splitRatio * splitRoom, CHAT_MIN, splitMax);

  if (!convId) return null;
  return (
    <div ref={containerRef} className="flex flex-1 min-h-0">
      {poppedOut.includes(convId) ? (
        <PoppedOutPlaceholder conversationId={convId} />
      ) : (
        <ConversationColumn conversationId={convId} />
      )}
      {showSplit && splitId && (
        <ResizableDivider
          panel={splitPanel}
          width={sideWidth}
          onChange={(w) => setSplitRatio(toRatio(w))}
          onCommit={(w) => void saveSettings({ ...settings, splitPaneRatio: toRatio(w) })}
          resetWidth={splitRoom / 2}
          minWidth={CHAT_MIN}
          maxWidth={splitMax}
          side="right"
        />
      )}
      {showSplit && splitId && (
        <div
          ref={splitPanel}
          // Always an explicit width, so a drag (which writes style.width
          // straight onto this panel) moves it from the first frame.
          style={{ width: sideWidth }}
          className="flex flex-col flex-shrink-0 min-w-0 min-h-0 border-l border-card-strong"
        >
          <SplitBar conversationId={splitId} />
          {poppedOut.includes(splitId) ? (
            <PoppedOutPlaceholder conversationId={splitId} />
          ) : (
            <ConversationColumn conversationId={splitId} />
          )}
        </div>
      )}
      {editorVisible && (
        <>
          <ResizableDivider
            width={width}
            onChange={setWidth}
            onCommit={(w) => void saveSettings({ ...settings, editorPaneWidth: w })}
            minWidth={EDITOR_MIN}
            maxWidth={editorMax}
            side="right"
          />
          <div
            style={{ width }}
            className="flex-shrink-0 h-full border-l border-card overflow-hidden"
          >
            {explorerOpen ? <ExplorerPane /> : <FileEditorPane />}
          </div>
        </>
      )}
    </div>
  );
}

/// One conversation's chat column: header, transcript, changes and composer.
/// The selected conversation, the one beside it, and a conversation window
/// each render one.
export function ConversationColumn({ conversationId: convId }: { conversationId: UUID }) {
  const ollamaServerStatus = useStore((s) => s.ollamaServerStatus);
  const setDetailMode = useStore((s) => s.setDetailMode);
  const backendHealth = useStore((s) => s.backendHealth);
  const refreshBackendHealth = useStore((s) => s.refreshBackendHealth);
  const conv = useConversation(convId);
  const events = useRunnerEvents(convId);
  const gitStatus = useStore((s) => (convId ? s.gitStatusByConv[convId] : undefined));
  const refreshGitStatus = useStore((s) => s.refreshGitStatus);
  const projects = useStore((s) => s.projects);
  const workspaces = useStore((s) => s.workspaces);
  const serviceWorkspaceIds = useMemo(
    () => (convId ? serviceWorkspaceIdsForConversation({ projects, workspaces }, convId) : []),
    [projects, workspaces, convId],
  );
  const changedPaths = useMemo(
    () => (gitStatus?.changes ?? []).map((c) => c.path),
    [gitStatus?.changes],
  );
  // Where this conversation's changes live. A workspace agent's coordinator
  // has no worktree of its own — each member does — and its change list names
  // files `<member>/<path>` (see `refreshGitStatus`), so each member worktree
  // is a checkout with that prefix.
  const memberIds = conv?.workspaceAgentMemberIds;
  const adoptedTrees = conv?.adoptedWorkspaceWorktrees;
  const changedCheckouts = useMemo(() => {
    if (adoptedTrees?.length) {
      return adoptedTrees.map((t) => ({ path: t.worktreePath, prefix: t.name }));
    }
    if (memberIds?.length) {
      return collectCoordinatorMembers(projects, memberIds).map((m) => ({
        path: m.worktreePath,
        prefix: m.name,
      }));
    }
    return conv?.worktreePath ? [{ path: conv.worktreePath }] : [];
  }, [projects, memberIds, adoptedTrees, conv?.worktreePath]);
  // Plain conversations share the project's checkout with every other
  // plain conversation in it, so git's list is everyone's edits. Show only
  // the files this one touched; the rest collapse into a count.
  const sharedCheckout = changedCheckouts.length === 0;
  const touched = useMemo(() => touchedPaths(events), [events]);
  const { own: ownChanges, others: otherChanges } = useMemo(
    () =>
      sharedCheckout
        ? splitOwnChanges(gitStatus?.changes ?? [], touched)
        : { own: gitStatus?.changes ?? [], others: 0 },
    [sharedCheckout, gitStatus?.changes, touched],
  );
  // Count of file-modifying tool uses in this conversation. When it
  // changes we re-probe git — that keeps the ChangesBar and the
  // header +/- badge in lockstep with the working tree.
  const editCount = useMemo(() => {
    if (!events) return 0;
    let n = 0;
    for (const e of events) {
      if (e.kind.type === 'assistant') {
        for (const u of e.kind.info.toolUses) {
          if (u.name === 'Edit' || u.name === 'MultiEdit' || u.name === 'Write') n += 1;
        }
      } else if (e.kind.type === 'patchApply') {
        n += 1;
      }
    }
    return n;
  }, [events]);
  // Turn-end trigger: catches git state changes done via Bash (commit,
  // push, stash, …) that don't show up in editCount. One extra refresh
  // per turn — cheap, and avoids per-Bash-call refresh churn.
  const completedAt = useRunnerCompletedAt(convId);
  // Plain-language change labels belong to everyday projects, not to the
  // user. Derived per conversation so a repo never inherits the vocabulary
  // of a documents folder that happens to live in the same sidebar.
  const plainLanguage = useStore((s) =>
    s.projects.some(
      (p) =>
        isEverydayProject(p) &&
        p.conversations.some((c) => c.id === convId),
    ),
  );
  useEffect(() => {
    if (!convId) return;
    void refreshGitStatus(convId);
  }, [convId, editCount, completedAt, refreshGitStatus]);
  const convBackend = conv?.primaryBackend;
  const isOllamaConv = convBackend === 'ollama';
  // Sends start the server on their own, so a stopped server needs no
  // banner — only a failed start does.
  const showOllamaWarning = isOllamaConv && ollamaServerStatus === 'error';
  const showAuthBanner =
    !!convBackend &&
    convBackend !== 'ollama' &&
    backendHealth[convBackend]?.kind === 'unauthenticated';
  return (
      <div className="flex flex-col flex-1 min-w-0 min-h-0">
        <ConversationHeader conversationId={convId} />
        {showOllamaWarning && (
          <OllamaServerDownBanner
            status={ollamaServerStatus}
            onStart={async () => {
              await window.overcli.invoke('ollama:startServer');
            }}
            onOpenLocalTab={() => setDetailMode('local')}
          />
        )}
        {showAuthBanner && convBackend && (
          <BackendAuthBanner
            backend={convBackend}
            onRefresh={() => void refreshBackendHealth(true)}
          />
        )}
        <ChatView conversationId={convId} />
        <div className="px-4 pb-1.5 pt-1 flex flex-col gap-1.5">
          <RunningIndicator conversationId={convId} />
          <ChangesBar
            files={ownChanges}
            otherChanges={otherChanges}
            branch={gitStatus?.currentBranch}
            // Same test as `isAgentConversation`: a worktree of its own
            // (borrowed or minted), or a workspace agent's member worktrees —
            // either way not the project's checkout.
            worktree={changedCheckouts.length > 0}
            plain={plainLanguage}
            action={
              changedCheckouts.length > 0 && !plainLanguage ? (
                <RunOnBranchButton
                  workspaceIds={serviceWorkspaceIds}
                  checkouts={changedCheckouts}
                  files={changedPaths}
                />
              ) : undefined
            }
          />
          <SiblingRepoCard conversationId={convId} />
          <InputBar conversationId={convId} />
          <StatsFooter conversationId={convId} />
        </div>
      </div>
  );
}

/// Above the conversation shown beside the selected one: what it is, and
/// the ways out — swap it to the main side, give it a window, or close it.
function SplitBar({ conversationId }: { conversationId: UUID }) {
  const swapSplit = useStore((s) => s.swapSplit);
  const closeSplit = useStore((s) => s.closeSplit);
  const popOut = useStore((s) => s.popOutConversation);
  return (
    <div className="flex h-7 flex-shrink-0 items-center gap-1 border-b border-card bg-surface-muted px-2 text-[11px] text-ink-faint">
      <span className="flex-1 truncate">Beside</span>
      <button
        onClick={swapSplit}
        title="Make this the main conversation"
        className="rounded px-1.5 py-0.5 hover:bg-card-strong hover:text-ink"
      >
        ⇄ Swap
      </button>
      <button
        onClick={() => void popOut(conversationId)}
        title="Open in a window of its own"
        className="rounded px-1.5 py-0.5 hover:bg-card-strong hover:text-ink"
      >
        ↗ Window
      </button>
      <button
        onClick={closeSplit}
        aria-label="Close the side view"
        title="Close the side view (the tab stays open)"
        className="flex h-5 w-5 items-center justify-center rounded hover:bg-card-strong hover:text-ink"
      >
        ×
      </button>
    </div>
  );
}

/// Where a conversation would be when it's out in a window of its own: one
/// composer per conversation, so this side shows where it went instead.
function PoppedOutPlaceholder({ conversationId }: { conversationId: UUID }) {
  const conv = useConversation(conversationId);
  const popOut = useStore((s) => s.popOutConversation);
  const popIn = useStore((s) => s.popInConversation);
  return (
    <div className="flex flex-1 min-w-0 flex-col items-center justify-center gap-3 p-6 text-center">
      <div className="text-sm text-ink">{conv?.name ?? 'This conversation'} is open in its own window.</div>
      <div className="flex gap-2 text-xs">
        <button
          onClick={() => void popOut(conversationId)}
          className="rounded border border-card-strong px-2.5 py-1 text-ink-muted hover:bg-card-strong hover:text-ink"
        >
          Show its window
        </button>
        <button
          onClick={() => popIn(conversationId)}
          className="rounded border border-card-strong px-2.5 py-1 text-ink-muted hover:bg-card-strong hover:text-ink"
        >
          Put it back here
        </button>
      </div>
    </div>
  );
}

function OllamaServerDownBanner({
  status,
  onStart,
  onOpenLocalTab,
}: {
  status: string;
  onStart: () => Promise<void>;
  onOpenLocalTab: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const label =
    status === 'error'
      ? 'Ollama server couldn\'t start — check Local models for details.'
      : 'Ollama server isn\'t running. Start it to send messages.';
  return (
    <div className="mx-4 mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-200 flex items-center gap-3">
      <span className="flex-1">{label}</span>
      <button
        onClick={async () => {
          setStarting(true);
          try {
            await onStart();
          } finally {
            setStarting(false);
          }
        }}
        disabled={starting}
        className="px-2 py-1 rounded border border-amber-400/50 text-amber-800 dark:text-amber-100 hover:bg-amber-500/20 disabled:opacity-50"
      >
        {starting ? 'Starting…' : 'Try again'}
      </button>
      <button
        onClick={onOpenLocalTab}
        className="px-2 py-1 rounded text-amber-700/70 dark:text-amber-200/70 hover:text-amber-900 dark:hover:text-amber-100"
      >
        Open Local models
      </button>
    </div>
  );
}

/// Shown above the chat when the selected backend's CLI is installed but
/// not authenticated. Clicking "Sign in" opens a terminal with the
/// backend's login command pre-typed so the user completes the flow
/// (usually a browser OAuth round-trip) outside Electron. While the banner
/// is visible we poll health every few seconds so it disappears on its
/// own the moment auth succeeds.
function BackendAuthBanner({
  backend,
  onRefresh,
}: {
  backend: Backend;
  onRefresh: () => void;
}) {
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<{ text: string; command?: string } | null>(null);
  const [launched, setLaunched] = useState(false);

  useEffect(() => {
    if (!launched) return;
    const id = setInterval(onRefresh, 3000);
    return () => clearInterval(id);
  }, [launched, onRefresh]);

  const label = launched
    ? `Finish signing into ${backendName(backend)} in the terminal, then come back.`
    : `You're signed out of ${backendName(backend)}. Sign in to send messages.`;

  return (
    <div className="mx-4 mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-200">
      <div className="flex items-center gap-3">
      <span className="flex-1">{label}</span>
      <button
        onClick={async () => {
          setLaunching(true);
          setLaunchError(null);
          try {
            const res = await window.overcli.invoke('auth:openCliLogin', backend);
            if (res.ok) setLaunched(true);
            else setLaunchError({ text: res.error, command: res.command });
          } finally {
            setLaunching(false);
          }
        }}
        disabled={launching}
        className="px-2 py-1 rounded border border-amber-400/50 text-amber-800 dark:text-amber-100 hover:bg-amber-500/20 disabled:opacity-50"
      >
        {launching ? 'Opening terminal…' : launched ? 'Reopen terminal' : 'Sign in'}
      </button>
      <button
        onClick={onRefresh}
        className="px-2 py-1 rounded text-amber-700/70 dark:text-amber-200/70 hover:text-amber-900 dark:hover:text-amber-100"
      >
        Refresh
      </button>
      </div>
      {launchError && (
        <div className="mt-2">
          <div className="text-amber-700/80 dark:text-amber-300/80">{launchError.text}</div>
          {launchError.command && <ManualCommand command={launchError.command} />}
        </div>
      )}
    </div>
  );
}

function clamp(w: number, min: number, max: number): number {
  if (!Number.isFinite(w)) return min;
  return Math.max(min, Math.min(max, w));
}
