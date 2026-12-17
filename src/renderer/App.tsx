import { OrgChangeDialog } from './components/workers/org/OrgChangeDialog';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { installAutoTidy } from './components/sheets/cleanupScan';
import { anyBackendReady, useStore } from './store';
import { useConversation } from './hooks';
import { findConversation } from './conversationLookup';
import { useThemeEffect } from './useThemeEffect';
import { useStatusFeed } from './statusFeed';
import { useShortcuts } from './useShortcuts';
import { useRunningReconcile } from './useRunningReconcile';
import { useFileScope } from './fileScope';
import { installNavHistory, readLocation, useNavHistory } from './navHistory';
import { Sidebar } from './components/Sidebar';
import { ConversationPane } from './components/ConversationPane';
import { ConversationTabStrip } from './components/ConversationTabs';
import { StatsPage } from './components/StatsPage';
import { LocalPane } from './components/LocalPane';
import { ServicesPane } from './components/ServicesPane';
import { WelcomePane } from './components/WelcomePane';
import { ExplorerPane } from './components/ExplorerPane';
import { DocumentsPane } from './components/DocumentsPane';
import { isEverydayProject } from '@shared/everydayProjects';
import type { MenuCommand } from '@shared/types';
import { closeActiveTab } from './closeActiveTab';
import { FlowsLibraryPane } from './components/flows/FlowsLibraryPane';
import { OrchestratorPane } from './components/orchestrator/OrchestratorPane';
import { WorkersPane } from './components/workers/WorkersPane';
import { WorkPane } from './components/work/WorkPane';
import { labOn } from '@shared/labs';
import {
  RAIL_COLLAPSED_WIDTH,
  RAIL_EXPANDED_WIDTH,
  WorkersRail,
} from './components/workers/WorkersRail';
import { focusedFlowConversationId } from './flowFocus';
import { useFlowsStore } from './flowsStore';
import { initHandoffs } from './handoffsStore';
import { SHORTCUTS, formatShortcutDef, startNewConversationHere } from './shortcuts';
import { pickAndOpenFiles } from './openPickedFile';
import { anyRunJustFinished, createUnreviewedRefresher } from './unreviewedRefresh';
import { useOrchestratorStore } from './orchestratorStore';
import { SheetHost } from './components/SheetHost';
import { TitleBar } from './components/TitleBar';
import { PermissionMigrationNotice } from './components/PermissionMigrationNotice';
import { ResizableDivider } from './components/ResizableDivider';
import { SubagentDrawer } from './components/SubagentDrawer';
import { ServiceLogDrawer } from './components/ServiceLogDrawer';
import { TerminalDrawer } from './components/TerminalDrawer';
import { useTerminalStore } from './terminalStore';
import { useExplorerPopoutStore } from './explorerPopout';
import { useServicesStore } from './servicesStore';
import { FileEditorPane } from './components/FileEditorPane';
import { CompareView } from './components/CompareView';
import { useWorkersStore } from './workersStore';
import { UpdateToast } from './components/UpdateToast';
import { AutoTidyPrompt } from './components/AutoTidyPrompt';
import { fileEditorRootFor } from './fileEditorRoot';

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 520;
const RAIL_EXPANDED_KEY = 'workers.railExpanded';
const SUBAGENT_DRAWER_MIN = 320;
const SUBAGENT_DRAWER_MAX = 820;
const SUBAGENT_DRAWER_DEFAULT = 480;
const LOG_DRAWER_MIN = 360;
const LOG_DRAWER_MAX = 900;
const LOG_DRAWER_DEFAULT = 520;
const SIDE_FILE_MIN = 420;
const SIDE_FILE_DEFAULT = 640;
/// The narrowest the main column may be squeezed to when a side pane is
/// dragged wide. The side file pane's ceiling is derived from the window
/// rather than fixed (see `sideFileMax`): a fixed 1000px cap stopped the
/// preview mid-screen on a 27" display, where the whole point of the extra
/// pixels is that a rendered document can have them.
const MAIN_MIN = 480;

export function App() {
  // Keeps the file editor's open tabs pointed at the right scope
  // (conversation / flow run / explorer root). See ./fileScope.ts.
  useFileScope();
  const init = useStore((s) => s.init);
  const ingest = useStore((s) => s.ingestMainEvent);
  const sidebarVisible = useStore((s) => s.sidebarVisible);
  const servicesListHidden = useStore((s) => s.servicesListHidden);
  const backendHealth = useStore((s) => s.backendHealth);
  const detailMode = useStore((s) => s.detailMode);
  const explorerRootPath = useStore((s) => s.explorerRootPath);
  const allProjects = useStore((s) => s.projects);
  // The explorer root is a path, not a project id, so match it back to the
  // project that owns it to decide which browser to render.
  const everydayExplorerProject = explorerRootPath
    ? allProjects.find(
        (p) =>
          p.path === explorerRootPath &&
          isEverydayProject(p),
      )
    : undefined;
  const subagentDrawerParentId = useStore((s) => s.subagentDrawerParentId);
  const subagentDrawerConversationId = useStore((s) => s.subagentDrawerConversationId);
  const [subagentDrawerWidth, setSubagentDrawerWidth] = useState(SUBAGENT_DRAWER_DEFAULT);
  // Side-file pane: when the SubagentDrawer is open, ANY open file
  // renders here (right of the drawer) instead of inline next to the
  // conversation. The conversation should never be displaced once
  // you've committed to the drawer view, so we ignore the trigger
  // (drawer click, main-transcript click, sheet open — same slot).
  const openFilePath = useStore((s) => s.openFilePath);
  // Show the side-file editor pane when:
  //   - the subagent drawer is open (original behavior), OR
  //   - we're in the Flows view (FlowsLibraryPane has no built-in file
  //     editor mount, so file-link clicks would otherwise fall on the
  //     floor — wire them to this side pane instead), OR
  //   - the start page is up, for File → Open File…. Its tabs have no scope
  //     key; waiting for that keeps the last chat's file from flashing here.
  const comparePair = useStore((s) => s.comparePair);
  const closeCompare = useStore((s) => s.closeCompare);
  const setCompareDirty = useStore((s) => s.setCompareDirty);
  // A comparison holds the pane open on its own: it is picked from the tree
  // without opening a file, so gating on `openFilePath` would pick two files
  // and show nothing.
  const startPageFile = useStore(
    (s) => s.detailMode === 'conversation' && !s.selectedConversationId && s.fileScopeKey === null,
  );
  const sideFileVisible =
    (!!openFilePath || !!comparePair) &&
    (!!subagentDrawerParentId || detailMode === 'flows' || detailMode === 'workers' || startPageFile);
  const workerFilesRoot = useWorkersStore(
    (s) => (s.selectedWorkerId ? (s.filesRoot[s.selectedWorkerId] ?? null) : null),
  );
  const [sideFileWidth, setSideFileWidth] = useState(SIDE_FILE_DEFAULT);
  // Whether the user has sized this pane themselves this session. An explicit
  // drag outranks any default, so the next report opening must not undo it.
  const sideFileDragged = useRef(false);
  const windowWidth = useWindowWidth();
  // The three resizable panels, handed to their dividers so a drag can move
  // them directly. A width is pure layout: making it React state mid-gesture
  // re-renders the whole tab (roster, transcript, rendered markdown) once per
  // pointer event, which is what made dragging the preview edge stutter on the
  // Workers tab and not on Chat. State is set once, on release.
  const sidebarPanel = useRef<HTMLDivElement>(null);
  const drawerPanel = useRef<HTMLDivElement>(null);
  // A service's output, opened from wherever the user is (the changes bar's
  // "run on this branch" popover, today). Its own slot: it must not displace
  // the conversation the user is reading it from.
  // Not in the Services pane: that pane already shows a service's output, and
  // two log views side by side showing two different services is a puzzle. The
  // drawer keeps its service and comes back when the user leaves the pane.
  const logDrawerTarget = useServicesStore((s) => s.logDrawer);
  const logDrawerOpen = !!logDrawerTarget && detailMode !== 'services';
  const logDrawerPanel = useRef<HTMLDivElement>(null);
  const [logDrawerWidth, setLogDrawerWidth] = useState(LOG_DRAWER_DEFAULT);
  useEffect(() => {
    const el = logDrawerPanel.current;
    if (el) el.style.width = `${logDrawerWidth}px`;
  }, [logDrawerWidth, logDrawerOpen]);
  const sideFilePanel = useRef<HTMLDivElement>(null);
  const selectedConversationId = useStore((s) => s.selectedConversationId);
  const selectConversation = useStore((s) => s.selectConversation);
  const selectedConv = useConversation(selectedConversationId);
  // When the user is inside a flow run, derive a "drawer conv id" from
  // the active run's currently-focused participant so subagent cards
  // inside a flow step (e.g. the Task tool spawning an Explore agent)
  // can open the SubagentDrawer — without this fallback the drawer
  // gating on `selectedConversationId` no-ops in the flows detail mode.
  const activeFlowRun = useFlowsStore((s) =>
    s.activeRunId ? s.runs[s.activeRunId] : undefined,
  );
  const flowDrawerConvId =
    detailMode === 'flows' && activeFlowRun ? focusedFlowConversationId(activeFlowRun) : null;
  // The drawer renders when EITHER a regular conversation is selected
  // OR we're inside a flow run with a known conv. Prefer the conv id
  // recorded by the inline SubagentCard at click time — the card knows
  // its own conversation, even when that conversation isn't the one
  // selected in the sidebar (flow step transcripts, history search).
  const drawerConvId =
    subagentDrawerConversationId ?? selectedConversationId ?? flowDrawerConvId;
  const projects = useStore((s) => s.projects);
  const settings = useStore((s) => s.settings);
  const saveSettings = useStore((s) => s.saveSettings);
  // Mirror the persisted width into transient state so drag updates are
  // snappy (store writes hit disk via saveSettings which goes through
  // IPC); we commit back to settings on pointer-up.
  const [sidebarWidth, setSidebarWidth] = useState(
    () => clampWidth(settings.sidebarWidth ?? 260, SIDEBAR_MIN, SIDEBAR_MAX),
  );
  useEffect(() => {
    setSidebarWidth(clampWidth(settings.sidebarWidth ?? 260, SIDEBAR_MIN, SIDEBAR_MAX));
  }, [settings.sidebarWidth]);

  useEffect(() => {
    // Reset the back/forward history once the startup view restore has
    // settled — the store writes init() makes are the app arriving at the
    // last-used screen, not the user navigating to it, and leaving them in
    // the stack would make the first Back press jump somewhere they never
    // visited this session.
    //
    // A failed init still resets it: whatever part of the restore did land
    // is where the user now is. The failure is logged rather than left as an
    // unhandled rejection that says nothing about which step broke.
    void init()
      .catch((err: unknown) => console.error('[overcli] startup init failed', err))
      .then(() => useNavHistory.getState().reset(readLocation()));
  }, [init]);

  // Back/forward across views (⌘←/⌘→, and the title-bar arrows).
  useEffect(() => installNavHistory(), []);

  // Work other tools handed over — see handoffsStore.
  useEffect(() => initHandoffs(), []);

  // Shells left running in the terminal drawer, picked back up after a reload.
  useEffect(() => useTerminalStore.getState().init(), []);

  // Explorers in windows of their own, and their tabs coming back on close.
  useEffect(() => useExplorerPopoutStore.getState().init(), []);

  // Finished worktrees retire on the auto-tidy rules — see cleanupScan.
  useEffect(() => installAutoTidy(), []);

  // Re-check which finished runs still have unreviewed work when the window
  // regains focus — reviewing means leaving this app, so coming back is when
  // the answer most likely changed — and when a run finishes, so a shift that
  // ends while you watch nags straight away. Throttling and the trailing
  // retry live in `createUnreviewedRefresher`.
  useEffect(() => {
    const refresher = createUnreviewedRefresher({
      scan: () => window.overcli.invoke('flows:listUnreviewedRuns'),
      apply: (ids) => useFlowsStore.getState().applyUnreviewedRuns(ids),
      gapMs: 5_000,
    });
    const onFocus = () => void refresher.refresh();
    window.addEventListener('focus', onFocus);
    const unsubscribe = useFlowsStore.subscribe((s, prev) => {
      if (anyRunJustFinished(s.runs, prev.runs)) refresher.refreshSoon();
    });
    return () => {
      window.removeEventListener('focus', onFocus);
      unsubscribe();
      refresher.dispose();
    };
  }, []);

  // Hydrate flow runs on app startup so the sidebar's per-project
  // "Flows" sections populate immediately. Without this, runs only
  // appeared after the user visited the Flows tab (which is where
  // the original IPC call lived).
  //
  // ORDER MATTERS, and it is the whole point of the shape below. Main is one
  // process with one event loop, so anything expensive dispatched alongside
  // this holds the sidebar's own data behind it. Two things used to:
  //
  //   - the unreviewed-run scan, which `flows:listRuns` awaited inline. It
  //     costs a `git status` per worktree per finished run, and a workspace
  //     run forks one worktree per member — on a real install that was ~900
  //     worktrees and tens of seconds before the runs themselves came back.
  //     It is a DECORATION (a dot on reviewed-vs-not), so it now rides its
  //     own call, fired after the roster lands.
  //   - the transcript warm, which reads up to sixty whole transcripts and
  //     clones them back across the boundary. Also deferred, below.
  //
  // What is left here is what the sidebar needs to DRAW, all of it already in
  // main's memory. Everything else waits its turn.
  useEffect(() => {
    const startedAt = performance.now();
    const roster = Promise.all([
      window.overcli.invoke('flows:listRuns').then(({ runs }) => {
        useFlowsStore.getState().applyRunsBulk(runs);
      }),
      // Orchestrations, so an in-progress batch's ledger survives a window
      // refresh even if the user lands on a different tab — the batch and its
      // runs live in main and keep going regardless. This is also what draws
      // the work UNDER each worker in the sidebar, so it is roster data, not
      // Flows-tab data.
      import('./orchestratorStore').then(({ useOrchestratorStore }) =>
        useOrchestratorStore.getState().reload(),
      ),
      // Schedules hydrate at startup rather than with the Flows pane, because
      // the title bar's indicator has to be right from the first paint — the
      // whole point of it is telling you something is running before you've
      // thought to go looking.
      import('./schedulesStore').then(({ useSchedulesStore }) =>
        useSchedulesStore.getState().reload(),
      ),
      // Workers for the same reason: a shift can fire (and a scorecard
      // change) before the user ever opens the Workers tab.
      import('./workersStore').then(({ useWorkersStore }) =>
        useWorkersStore.getState().reload(),
      ),
      // Teams with them: a team task can be mid-stage when the window opens.
      import('./teamsStore').then(({ useTeamsStore }) => useTeamsStore.getState().reload()),
    ]);
    // The review dots, then the transcript warm — both after the sidebar can
    // draw itself, and in that order: the dots are one bounded scan, the warm
    // is an open-ended crawl.
    void roster
      .catch(() => {})
      .then(() => {
        void window.overcli
          .invoke('flows:listUnreviewedRuns')
          .then((ids) => useFlowsStore.getState().applyUnreviewedRuns(ids))
          .catch(() => {});
      })
      .then(() => {
        // Logged, not just measured: how long the sidebar spends empty is the
        // symptom users report ("I thought it was broken"), and it depends
        // entirely on how much history this install has accumulated — so it
        // has to be answerable from a session log rather than from a profile
        // on a developer's machine.
        void window.overcli
          .invoke('diagnostics:log', {
            level: 'info',
            scope: 'startup.hydrate',
            message: `roster hydrated in ${Math.round(performance.now() - startedAt)}ms; warming transcripts`,
          })
          .catch(() => {});
        return useStore.getState().prefetchFlowRunHistories();
      });
  }, []);

  // Surface release notes on the first launch after an update. The install is
  // deferred to quit (see updater.ts), so UpdateToast fires while the user is
  // still on the old build — this is the first moment they actually have the
  // features being described. Anything already on screen wins: an auto-opened
  // panel that stomps a restored sheet is worse than one the user opens from
  // About a minute later.
  useEffect(() => {
    void window.overcli.invoke('app:whatsNew').then((report) => {
      if (!report.unseen) return;
      const { activeSheet, openSheet, setWhatsNewUnseen } = useStore.getState();
      setWhatsNewUnseen(true);
      if (!activeSheet) openSheet({ type: 'whatsNew' });
    });
  }, []);

  // Persist the current "where am I" view (detail mode, focused project/
  // workspace, active flow run, active orchestration) whenever it changes, so
  // a full renderer reload — e.g. macOS discarding the render process during a
  // long sleep — restores the same screen on relaunch instead of dropping back
  // to the default conversation view. selectedConversationId is persisted
  // separately by selectConversation; this covers everything else. init()
  // reads these back on launch.
  useEffect(() => {
    let last = '';
    const persist = () => {
      const s = useStore.getState();
      const orch = useOrchestratorStore.getState();
      const view = {
        detailMode: s.detailMode,
        focusedProjectId: s.focusedProjectId,
        focusedWorkspaceId: s.focusedWorkspaceId,
        activeRunId: useFlowsStore.getState().activeRunId,
        activeOrchestrationId: orch.activeOrchestrationId,
        // Sticky batch-launch defaults — so "main tree" (runIn: 'cwd') and its
        // coupled concurrency / PR-on-finish choices survive a reload instead
        // of snapping back to the worktree default.
        orchestrator: {
          runIn: orch.runIn,
          maxConcurrent: orch.maxConcurrent,
          openPrOnFinish: orch.openPrOnFinish,
        },
      };
      // The main store fires on every stream delta; skip the IPC write unless
      // the view identity actually changed.
      const key = JSON.stringify(view);
      if (key === last) return;
      last = key;
      void window.overcli.invoke('store:saveView', view);
    };
    const unsubs = [
      useStore.subscribe(persist),
      useFlowsStore.subscribe(persist),
      useOrchestratorStore.subscribe(persist),
    ];
    return () => unsubs.forEach((u) => u());
  }, []);

  // Self-heal: if the selected conversation has been deleted (e.g. the
  // user hits Delete from ArchiveConversationSheet), fall back to the
  // welcome pane instead of leaving a dead conversation selected.
  // Debounced so transient store/index timing doesn't cause a visible
  // one-frame drop back to Welcome while the conversation still exists.
  useEffect(() => {
    if (!selectedConversationId || selectedConv) return;
    const timer = setTimeout(() => {
      const state = useStore.getState();
      if (state.selectedConversationId !== selectedConversationId) return;
      if (!findConversation(state, selectedConversationId)) {
        state.selectConversation(null);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [selectedConversationId, selectedConv, selectConversation]);

  // Apply light/dark preference to <html>. Must run before first paint so
  // the page doesn't flash the wrong theme on load.
  useThemeEffect();

  // The native menu can't open a sheet or start a conversation — both live
  // in renderer state — so every Help/File item that isn't a plain Electron
  // `role` arrives as a `menuCommand` event and is carried out here.
  const runMenuCommand = useCallback(
    (command: MenuCommand, workspaceId?: string) => {
      const state = useStore.getState();
      const { openSheet } = state;
      switch (command) {
        case 'newConversation':
          // With no projects the welcome screen is already the
          // add-a-project screen, so there is nothing to do.
          if (state.projects.length > 0) startNewConversationHere();
          return;
        case 'newConversationInWorkspace':
          if (workspaceId) state.startNewConversationInWorkspace(workspaceId);
          return;
        case 'newConversationInScratch':
          void state.startNewConversationInScratch();
          return;
        case 'newConversationChoosePlace':
          openSheet({ type: 'quickSwitcher', scope: 'places' });
          return;
        case 'openFile':
          void pickAndOpenFiles();
          return;
        case 'openFolder':
          void state.pickProject();
          return;
        case 'setup':
          openSheet({ type: 'setup' });
          return;
        case 'basics':
          openSheet({ type: 'basics' });
          return;
        case 'guide':
          openSheet({ type: 'guide' });
          return;
        case 'shortcuts':
          openSheet({ type: 'shortcutsHelp' });
          return;
        case 'whatsNew':
          openSheet({ type: 'whatsNew' });
          return;
        case 'about':
          openSheet({ type: 'about' });
          return;
        case 'settings':
          openSheet({ type: 'settings' });
          return;
        case 'closeTab':
          closeActiveTab();
          return;
      }
    },
    [],
  );

  // Coalesce incoming main events over a one-frame window. Each streamed
  // delta arrives as its own IPC message in a separate task, so React can't
  // batch them: a single background watch tick that streams many deltas would
  // otherwise fire one FULL global re-render per delta (every broad
  // useAllRunners() subscriber — sidebar activity sort, headers, flow rows)
  // AND one O(n) event-merge per delta. That storm is what beachballs the UI
  // when a watch wakes up. Buffering collapses a burst into a single render
  // pass, and concatenating consecutive same-conversation stream batches
  // collapses the per-delta merges into one merge per conversation per flush.
  useEffect(() => {
    type MainEvent = Parameters<typeof ingest>[0];
    let buffer: MainEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const batch = buffer;
      buffer = [];
      const coalesced: MainEvent[] = [];
      for (const e of batch) {
        const last = coalesced[coalesced.length - 1];
        if (
          e.type === 'stream' &&
          last &&
          last.type === 'stream' &&
          last.conversationId === e.conversationId
        ) {
          // Still streaming the same conversation — concatenate so the store
          // merges once instead of once per IPC message. `last` is a private
          // copy (made below), so mutating it here is safe.
          last.events = last.events.concat(e.events);
        } else {
          coalesced.push(e.type === 'stream' ? { ...e, events: [...e.events] } : e);
        }
      }
      for (const e of coalesced) ingest(e);
    };
    const unsub = window.overcli.onMainEvent((e) => {
      if (e.type === 'menuCommand') {
        // Routed immediately — a menu click is a one-off, never part of a
        // stream burst, and waiting 16ms behind a flush makes the app feel
        // like it missed the click.
        runMenuCommand(e.command, e.workspaceId);
        return;
      }
      buffer.push(e);
      if (timer == null) timer = setTimeout(flush, 16);
    });
    return () => {
      if (timer != null) clearTimeout(timer);
      if (buffer.length) flush();
      unsub();
    };
  }, [ingest, runMenuCommand]);

  useShortcuts();

  // The menu-bar item and the floating pill read this window's state.
  useStatusFeed();

  // Retract per-conversation running flags main no longer stands behind —
  // otherwise one lost `running: false` spins a conversation (and any flow
  // run that owns it) until the window reloads.
  useRunningReconcile();

  // First-run onboarding: with no projects and no usable CLI the sidebar is
  // empty (its add buttons are disabled anyway), so hide it and give the
  // welcome/setup screen the full width. Settings stays reachable via the
  // title-bar gear.
  //
  // Deliberately `!anyBackendReady` and not `noBackendReady`: the latter is
  // false until the first health probe returns, so a fresh install painted
  // an empty sidebar and then tore it away mid-glance. Treating "not probed
  // yet" as onboarding costs nothing (with zero projects there's nothing in
  // the sidebar to miss) and keeps the first frame stable.
  const onboarding = projects.length === 0 && !anyBackendReady(backendHealth);
  // Services brings its own navigation — the service list IS what you move
  // between there — so it never shows the conversations sidebar; the sidebar
  // toggle folds the list instead (`servicesListHidden`). Computed here rather
  // than written into state, so no path out of the tab can leave the sidebar
  // hidden behind it.
  //
  // With no projects there is no service list either, so that reasoning stops
  // holding: the tab was dropping the window's only rail and the page slid
  // left, which read as a rendering fault rather than a choice. Until there
  // is something to navigate, Services keeps the sidebar like every other tab.
  const servicesHasNavigation = projects.length > 0;
  const sidebarShortcut = useMemo(() => {
    const def = SHORTCUTS.find((d) => d.id === 'sidebar.toggle');
    return def ? formatShortcutDef(def) : '';
  }, []);
  const sidebarWanted =
    (detailMode === 'services' ? !servicesHasNavigation && sidebarVisible : sidebarVisible) &&
    !onboarding;
  // On Services the edge tab brings back the folded service list, not the
  // conversations sidebar.
  const servicesListFolded = detailMode === 'services' && servicesHasNavigation && servicesListHidden;
  // The Workers tab swaps the sidebar for its rail of faces. It used to fold
  // the sidebar away whenever a run was on screen, to give the run its width;
  // the rail is thin enough to stay put, and a navigator that vanished every
  // time you opened a run was part of what made clicking around the tab jumpy.
  // The Orchestrator is the general worker and shares the rail — but only
  // when Workers is on; alone it keeps the ordinary sidebar.
  const workersLab = useStore((s) => labOn(s.settings.labs, 'workers'));
  const workersRail =
    (detailMode === 'workers' || (detailMode === 'orchestrator' && workersLab)) && sidebarWanted;
  const [railExpanded, setRailExpanded] = useState(() => {
    try {
      return localStorage.getItem(RAIL_EXPANDED_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const toggleRail = useCallback(() => {
    setRailExpanded((open) => {
      try {
        localStorage.setItem(RAIL_EXPANDED_KEY, String(!open));
      } catch {
        // A rail that forgets its width on the next launch is fine.
      }
      return !open;
    });
  }, []);
  const railWidth = railExpanded ? RAIL_EXPANDED_WIDTH : RAIL_COLLAPSED_WIDTH;
  const showSidebar = !workersRail && sidebarWanted;
  const leftWidth = workersRail ? railWidth : showSidebar ? sidebarWidth : 0;
  // Slide rather than snap when the sidebar comes or goes on its own. Only
  // for that moment: a transition left on would make dragging its edge lag.
  // Not when the tab itself changed: switching tabs already swaps the whole
  // page, and a sidebar animating on top of that swap is what made going from
  // Chat to Workers feel choppy. Within a tab — opening a run's Run tab and
  // leaving it — the slide is the one thing moving, and reads as intended.
  const [sidebarSliding, setSidebarSliding] = useState(false);
  const shownSidebar = useRef(showSidebar);
  const shownMode = useRef(detailMode);
  const modeChangedAt = useRef(0);
  useLayoutEffect(() => {
    if (shownMode.current !== detailMode) {
      shownMode.current = detailMode;
      modeChangedAt.current = performance.now();
    }
    if (shownSidebar.current === showSidebar) return;
    shownSidebar.current = showSidebar;
    // "Just switched tabs" is a short window, not the same render: arriving
    // on Workers switches the tab first and opens the run a render later.
    if (performance.now() - modeChangedAt.current < 400) {
      setSidebarSliding(false);
      return;
    }
    setSidebarSliding(true);
    const t = window.setTimeout(() => setSidebarSliding(false), 240);
    return () => window.clearTimeout(t);
  }, [showSidebar]);

  // What's left for the preview once everything it shares the row with has
  // taken its share. Recomputed on window resize so a maximised window can
  // give the pane the space it just gained.
  const sideFileMax = Math.max(
    SIDE_FILE_MIN,
    windowWidth -
      leftWidth -
      (subagentDrawerParentId && drawerConvId ? subagentDrawerWidth : 0) -
      (logDrawerOpen ? logDrawerWidth : 0) -
      MAIN_MIN,
  );
  // Shrinking the window can strand the pane above its new ceiling; the
  // divider only clamps mid-drag, so pull it back in here.
  useEffect(() => {
    setSideFileWidth((w) => Math.min(w, sideFileMax));
  }, [sideFileMax]);

  // A worker's report opens at half the content width, not at the 640px
  // default that suits a file peeked at beside a chat. Selecting a worker
  // renders its report automatically — the page IS what you came to look at,
  // and at 640px on a wide screen that's a quarter of the window, so every
  // arrival started with the same drag. Split the space with the desk instead.
  // Only until the user drags it: their width then holds for the session.
  useEffect(() => {
    if (!sideFileVisible || detailMode !== 'workers' || sideFileDragged.current) return;
    const content = windowWidth - leftWidth;
    setSideFileWidth(
      Math.max(SIDE_FILE_MIN, Math.min(Math.round(content / 2), sideFileMax)),
    );
  }, [sideFileVisible, detailMode, windowWidth, leftWidth, sideFileMax]);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden">
      <TitleBar />
      <PermissionMigrationNotice />
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {/* The way back to a hidden sidebar, where it went: a slim tab on the
            left edge that glows on hover. Without it a folded sidebar only
            came back through a shortcut you had to already know. */}
        {!showSidebar &&
          !workersRail &&
          !sidebarSliding &&
          !onboarding &&
          (detailMode !== 'services' || !servicesHasNavigation || servicesListFolded) && (
          <button
            onClick={() => useStore.getState().toggleSidebar()}
            title={`Show the ${servicesListFolded ? 'service list' : 'sidebar'}${sidebarShortcut ? ` (${sidebarShortcut})` : ''}`}
            aria-label={servicesListFolded ? 'Show the service list' : 'Show the sidebar'}
            className="sidebar-edge-tab"
          >
            <svg width="10" height="10" viewBox="0 0 16 16" aria-hidden>
              <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {workersRail && (
          <div style={{ width: railWidth }} className="relative z-30 h-full flex-shrink-0">
            <WorkersRail expanded={railExpanded} onToggleExpanded={toggleRail} />
          </div>
        )}
        {(showSidebar || sidebarSliding) && !workersRail && (
          <>
            <div
              ref={sidebarPanel}
              style={{
                width: showSidebar ? sidebarWidth : 0,
                transition: sidebarSliding ? 'width 220ms cubic-bezier(0.2, 0.8, 0.2, 1)' : undefined,
              }}
              className="flex-shrink-0 h-full overflow-hidden"
            >
              <div style={{ width: sidebarWidth }} className="h-full">
                <Sidebar />
              </div>
            </div>
            <ResizableDivider
              panel={sidebarPanel}
              width={sidebarWidth}
              onChange={setSidebarWidth}
              onCommit={(w) => void saveSettings({ ...settings, sidebarWidth: w })}
              minWidth={SIDEBAR_MIN}
              maxWidth={SIDEBAR_MAX}
              side="left"
            />
          </>
        )}
        <main className="flex-1 min-w-0 flex flex-col bg-surface">
          <div className="flex-1 min-h-0 flex flex-col">
            {detailMode === 'stats' ? (
              <StatsPage />
            ) : detailMode === 'local' ? (
              <LocalPane />
            ) : detailMode === 'explorer' ? (
              // Everyday projects get the documents grid; a code project keeps
              // the tree. Same entry point, two renderers — the file browser a
              // repo needs and the one a folder of documents needs are not the
              // same browser.
              everydayExplorerProject ? (
                <DocumentsPane
                  rootPath={everydayExplorerProject.path}
                  projectName={everydayExplorerProject.name}
                  onClose={() => useStore.getState().closeExplorer()}
                />
              ) : (
                <ExplorerPane />
              )
            ) : detailMode === 'flows' ? (
              <>
                <ConversationTabStrip />
                <FlowsLibraryPane />
              </>
            ) : detailMode === 'orchestrator' ? (
              <OrchestratorPane />
            ) : detailMode === 'workers' ? (
              <WorkersPane />
            ) : detailMode === 'work' ? (
              <WorkPane />
            ) : detailMode === 'services' ? (
              <ServicesPane />
            ) : selectedConversationId ? (
              <>
                <ConversationTabStrip />
                <ConversationPane />
              </>
            ) : (
              <>
                <ConversationTabStrip />
                <WelcomePane />
              </>
            )}
          </div>
          <TerminalDrawer />
        </main>
        {subagentDrawerParentId && drawerConvId && (
          <>
            <ResizableDivider
              panel={drawerPanel}
              width={subagentDrawerWidth}
              onChange={setSubagentDrawerWidth}
              minWidth={SUBAGENT_DRAWER_MIN}
              maxWidth={SUBAGENT_DRAWER_MAX}
              side="right"
            />
            <div
              ref={drawerPanel}
              style={{ width: subagentDrawerWidth }}
              className="flex-shrink-0 h-full overflow-hidden"
            >
              <SubagentDrawer conversationId={drawerConvId} />
            </div>
          </>
        )}
        {logDrawerOpen && (
          <>
            <ResizableDivider
              panel={logDrawerPanel}
              width={logDrawerWidth}
              onChange={setLogDrawerWidth}
              minWidth={LOG_DRAWER_MIN}
              maxWidth={LOG_DRAWER_MAX}
              side="right"
            />
            {/* Width is written by the effect above, never by an inline
                style: App re-renders on every ingested main event, and a log
                streaming lines mid-drag would re-apply the pre-drag width
                between pointer moves — the drag fighting the render loop is
                exactly what reads as jumpy. */}
            <div
              ref={logDrawerPanel}
              className="flex-shrink-0 h-full overflow-hidden border-l border-card"
            >
              <ServiceLogDrawer />
            </div>
          </>
        )}
        {sideFileVisible && (
          <>
            <ResizableDivider
              panel={sideFilePanel}
              width={sideFileWidth}
              onChange={(w) => {
                sideFileDragged.current = true;
                setSideFileWidth(w);
              }}
              minWidth={SIDE_FILE_MIN}
              maxWidth={sideFileMax}
              side="right"
            />
            <div
              ref={sideFilePanel}
              style={{ width: sideFileWidth }}
              className="flex-shrink-0 h-full overflow-hidden border-l border-card"
            >
              {/* Flow runs aren't in the main Conversation index, so the
                  editor's default `useConversationRoot(convId)` lookup
                  returns null and relative paths fail to resolve. Pass
                  the active run's projectPath as an explicit root when
                  we're viewing a flow. */}
              {/* Scope the editor to the thing being browsed. A worker's
                  files live under userData beside every other worker's, so
                  without an explicit root the pane resolves nothing and the
                  user can see their way out of the directory they opened. */}
              {/* A run opened from a worker is the same run pane, so it
                  takes the same root — without this its files resolved
                  against the selected conversation and git ran in that
                  project instead of the run's. */}
              {/* A two-file comparison picked from the tree takes this slot
                  ahead of the editor — both answer "what am I looking at",
                  and the comparison is the newer answer. Opening a file
                  clears it (uiSlice.openFile), so the editor gets it back. */}
              {comparePair ? (
                <CompareView
                  pathA={comparePair.a}
                  pathB={comparePair.b}
                  rootPath={
                    fileEditorRootFor({
                      detailMode,
                      runProjectPath: activeFlowRun?.projectPath ?? null,
                      workerFilesRoot,
                    }) ?? ''
                  }
                  onClose={closeCompare}
                  onDirtyChange={setCompareDirty}
                />
              ) : (
                <FileEditorPane
                  rootPathOverride={fileEditorRootFor({
                    detailMode,
                    runProjectPath: activeFlowRun?.projectPath ?? null,
                    workerFilesRoot,
                  })}
                />
              )}
            </div>
          </>
        )}
      </div>
      <SheetHost />
      <UpdateToast />
      <OrgChangeDialog />
      <AutoTidyPrompt />
    </div>
  );
}

/// Window width as state, so panel ceilings derived from it re-derive when
/// the user resizes or maximises rather than being frozen at mount width.
function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return width;
}

function clampWidth(w: number, min: number, max: number): number {
  if (!Number.isFinite(w)) return min;
  return Math.max(min, Math.min(max, w));
}
