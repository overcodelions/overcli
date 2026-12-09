// The Workers tab's navigator — a rail of faces.
//
// It replaced a sidebar that sorted the roster into attention groups (needs
// you, running, worked today, quiet, bench). That board answered "who needs
// me" well, but it answered it by MOVING people: a worker finishing a run
// jumped from "Running now" to "Worked today", captions came and went, and the
// row you were reaching for was somewhere else by the time you clicked. The
// Today page already lists what needs you, with its buttons, so the navigator
// only has to be a stable place to pick a worker from. Four rules follow:
//
//   1. ORDER IS YOURS. The rail draws the roster in the order you set — drag a
//      face, or Alt+↑/↓ — and status never re-sorts it. Only the bench sits
//      apart, below a rule, because a paused worker is a different kind of
//      thing rather than a different moment.
//   2. STATUS IS A MARK, NOT A POSITION. The group a worker would have been
//      drawn under rides on its face instead (see `railMark`): a violet ring
//      is waiting on your decision, amber is stopped, a pulsing emerald ring is
//      running, a dot is "did something today", and a dimmed face is quiet.
//   3. THIN BY DEFAULT. Collapsed, the rail is faces only and the tooltip
//      carries the name and status line. Expanded, it adds them as text. The
//      width changes only when you toggle it, never because of what you click.
//   4. NOTHING FOLDS BY ITSELF. The old "9 quiet" and "on the bench" folds
//      opened and closed under the cursor as status changed; here every
//      worker keeps its own slot. What does group a big crew is fixed by who
//      a worker IS, never what it is doing: its project (a divider, and on
//      the expanded rail a header you can fold — it stays folded until you
//      open it), and for a hire that only works for a team, that team (it
//      sits under the team's row, not on the crew list).

import { useEffect, useMemo, useRef, useState } from "react";

import { useFlowsStore } from "../../flowsStore";
import { useOrchestratorStore } from "../../orchestratorStore";
import { liveOrchestratorBatches, movingLine, tallyOf } from "../../orchestratorTally";
import { useRunningMap } from "../../runnersStore";
import { useTickingNow } from "../../hooks";
import { isYours, othersLabel, STATE_LABEL, useOrgTab, useOthersOpen, type OrgSelection, type OrgWorker } from "./org/orgTabStore";
import type { OrgServerStatus } from "@shared/types";
import { Face as OrgFace } from "./org/OrgPane";
import { useStore } from "../../store";
import { labOn } from "@shared/labs";
import { newWorkerDraft, useWorkersStore } from "../../workersStore";
import { moveWithinGroup, sortRoster, workerTagline } from "@shared/flows/worker";
import type { TreasuryAllocation } from "@shared/flows/treasury";
import { useWorkerBoard } from "./useWorkerBoard";
import { WorkerAvatar } from "./WorkerAvatar";
import { TRUST_LABEL } from "./WorkerRowParts";
import {
  boardLine,
  boardReasons,
  railDropIndex,
  railMark,
  type BoardEntry,
  type RailMark,
} from "./workerBoard";
import { buildWorkQueue } from "./workQueue";
import { PopMenu, type MenuItemDef } from "../SidebarPlaces";
import { fundingFor } from "@shared/flows/treasury";
import { searchWork } from "./workSearch";
import { awayLine, morningAfter, nextMondayMorning } from "./awayMode";
import { TeamRailSection } from "./teams/TeamRail";
import { useTeamsStore } from "../../teamsStore";
import { foldSummary, groupByProject, teamOnlyIds, type ProjectGroup } from "./workerBoard";
import { projectName, useProjectOptions } from "./teams/ProjectChoice";
import { otherNeedsCount } from "./todayBoard";
import { useTodayProcesses } from "./todayProcesses";

export const RAIL_COLLAPSED_WIDTH = 64;
export const RAIL_EXPANDED_WIDTH = 212;

/// The ring each mark draws around a face. Colour here means STATE, the same
/// hues the rest of the tab uses: violet waiting, amber stopped, emerald
/// running. The gap between face and ring is the rail's own background, so
/// the ring reads as a halo rather than a thicker border on the avatar.
const MARK_RING: Partial<Record<RailMark, string>> = {
  waiting: "rgb(167 139 250)",
  stopped: "rgb(245 158 11)",
  running: "rgb(52 211 153)",
};

export function WorkersRail({
  expanded,
  onToggleExpanded,
}: {
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const workers = useWorkersStore((s) => s.workers);
  const shiftProgress = useWorkersStore((s) => s.shiftProgress);
  const selectedWorkerId = useWorkersStore((s) => s.selectedWorkerId);
  const showWorkerInbox = useWorkersStore((s) => s.showWorkerInbox);
  const inboxWorkerId = useWorkersStore((s) => s.inboxWorkerId);
  const dropWorker = useWorkersStore((s) => s.dropWorker);
  const view = useWorkersStore((s) => s.view);
  const showToday = useWorkersStore((s) => s.showToday);
  const showQueue = useWorkersStore((s) => s.showQueue);
  const showProcesses = useWorkersStore((s) => s.showProcesses);
  const runs = useFlowsStore((s) => s.runs);
  const runsLoaded = useFlowsStore((s) => s.runsLoaded);
  const runners = useRunningMap();
  const orchestrations = useOrchestratorStore((s) => s.orchestrations);
  // The Orchestrator lives here too, pinned above the crew: it is the general
  // worker — no persona, no schedule, runs whatever batch you hand it. While
  // it is open the rail stays, and nothing below it reads as selected.
  const detailMode = useStore((s) => s.detailMode);
  const onWorkers = detailMode === "workers";
  const labs = useStore((s) => s.settings.labs);
  const showOrchestrator = labOn(labs, "orchestrator") || detailMode === "orchestrator";

  // Search lives in the expanded rail only: a query needs somewhere to show
  // its results, and 64px is not it. Collapsing drops the query so the faces
  // never sit silently filtered.
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);
  useEffect(() => {
    if (!expanded) setSearch("");
    else if (focusSearch.current) {
      focusSearch.current = false;
      searchInput.current?.focus();
    }
  }, [expanded]);
  const query = search.trim().toLowerCase();

  const now = useTickingNow(30_000);
  const board = useWorkerBoard(query, now);
  // Debug's "nobody hired" preview renders the tab as if the roster were
  // empty; the rail follows it so the empty state can be looked at whole.
  const previewEmpty = useWorkersStore((s) => s.previewEmpty);
  const entries = previewEmpty ? [] : board.entries;
  // Hires that only work for a team are reached through it. A search finds
  // everyone, wherever they sit.
  const teams = useTeamsStore((s) => s.teams);
  const teamOnly = useMemo(
    () => (query ? new Set<string>() : teamOnlyIds(Object.values(workers), Object.values(teams))),
    [query, workers, teams],
  );
  const listed = entries.filter((entry) => !teamOnly.has(entry.worker.id));
  const active = listed.filter((entry) => entry.worker.enabled);
  const bench = listed.filter((entry) => !entry.worker.enabled);
  const projectOptions = useProjectOptions();
  const groups = groupByProject(active, (path) => projectName(projectOptions, path) ?? "Elsewhere");
  const [folded, setFolded] = useState<Record<string, boolean>>(readFolded);
  const toggleFold = (key: string) =>
    setFolded((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(FOLD_KEY, JSON.stringify(next));
      } catch {
        // best-effort
      }
      return next;
    });
  // Nobody hired, as opposed to nobody matching a search.
  const noCrew = previewEmpty || Object.keys(workers).length === 0;
  useEffect(() => {
    void useOrgTab.getState().refresh();
  }, []);
  // Team tasks and process items waiting on you are Today's too. Processes
  // are as fresh as Today's last look at them.
  const teamTasks = useTeamsStore((s) => s.tasks);
  const processBoards = useTodayProcesses((s) => s.boards);
  const processesLab = labOn(labs, "processes");
  const otherNeeds = useMemo(
    () => otherNeedsCount(teamTasks, processesLab ? processBoards : []),
    [teamTasks, processBoards, processesLab],
  );
  const needsYou = board.groups.needsYou.length + otherNeeds;

  const queueRunning = useMemo(
    () =>
      buildWorkQueue(orchestrations, runs, workers, shiftProgress, now, runsLoaded, runners)
        .running.length,
    [orchestrations, runs, workers, shiftProgress, now, runsLoaded, runners],
  );

  // Drag state: which face is moving, and where the drop line is drawn.
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  const ordered = () => sortRoster(Object.values(workers));
  const drop = (targetId: string, after: boolean) => {
    const id = dragId;
    setDragId(null);
    setDropAt(null);
    if (!id || id === targetId) return;
    const insertBefore = railDropIndex(ordered(), targetId, after);
    if (insertBefore !== null) void dropWorker(id, insertBefore);
  };
  // Keyboard reorder moves within the section the face is drawn in, resolved
  // against the full roster — see `moveWithinGroup`.
  const nudge = (section: BoardEntry[], id: string, direction: -1 | 1) => {
    const insertBefore = moveWithinGroup(
      ordered(),
      section.map((entry) => entry.worker),
      id,
      direction,
    );
    if (insertBefore !== null) void dropWorker(id, insertBefore);
  };

  // A face opens the worker's INBOX — Today, narrowed to its work — so
  // clicking down the rail swaps the list and the reader and nothing else.
  // The desk (the worker itself) is one click on from the inbox's header, or
  // from the worker's name above anything it filed. A worker that needs you
  // lands on the decision without special-casing: the inbox opens the oldest
  // one first.
  const onScreen = (id: string) =>
    onWorkers &&
    ((view === "today" && inboxWorkerId === id) || (view === "worker" && selectedWorkerId === id));

  // A team holding the worker on screen shows its members, so that worker
  // is never hidden inside a closed team.
  const openTeamsFor = new Set(
    Object.values(teams)
      .filter((team) => team.members.some((m) => teamOnly.has(m.workerId) && onScreen(m.workerId)))
      .map((team) => team.id),
  );

  const face = (entry: BoardEntry, section: BoardEntry[]) => (
    <RailFace
      key={entry.worker.id}
      entry={entry}
      expanded={expanded}
      progress={shiftProgress[entry.worker.id]?.task}
      selected={onScreen(entry.worker.id)}
      onOpen={() => showWorkerInbox(entry.worker.id)}
      onNudge={(direction) => nudge(section, entry.worker.id, direction)}
      dragging={dragId === entry.worker.id}
      dropLine={dropAt?.id === entry.worker.id ? (dropAt.after ? "after" : "before") : null}
      onDragStart={() => setDragId(entry.worker.id)}
      onDragEnd={() => {
        setDragId(null);
        setDropAt(null);
      }}
      onDragOver={(after) => {
        if (dragId && dragId !== entry.worker.id) setDropAt({ id: entry.worker.id, after });
      }}
      onDrop={(after) => drop(entry.worker.id, after)}
    />
  );

  // Processes is a place, like Today and Queue, so it sits with them rather
  // than down among the create actions. A lab, off until asked for.
  const processesButton = processesLab && (
    <RailButton
      label="Processes"
      title="Processes · work that moves through several teams and your decisions, stage by stage"
      expanded={expanded}
      active={onWorkers && view === "processes"}
      onClick={() => showProcesses(null)}
      icon={<ProcessesIcon />}
    />
  );

  const toggle = (
    <RailButton
      label="Collapse"
      title={expanded ? "Collapse the rail" : "Show names"}
      expanded={expanded}
      active={false}
      onClick={onToggleExpanded}
      icon={<RailToggleIcon />}
      quiet
    />
  );

  // Nobody hired: Today, Queue, Shifts and Report all have nothing to show
  // (the pane is the hiring page whichever you pick), and search has nothing
  // to search. So the rail is only the empty chair, in the slot the first
  // face will take — and the navigation arrives with the first hire.
  // Batches you launched yourself never reach the Workers queue, so this row
  // is the only place on the rail that says they are still going — or that
  // one stopped and is waiting on you.
  const orchTally = tallyOf(liveOrchestratorBatches(orchestrations));
  const orchMoving = movingLine(orchTally);
  const orchestratorButton = showOrchestrator && (
    <RailButton
      label="Orchestrator"
      detail={
        !expanded
          ? undefined
          : orchTally.needsYou > 0
            ? `${orchTally.needsYou} need${orchTally.needsYou === 1 ? "s" : ""} you${orchMoving ? ` · ${orchMoving}` : ""}`
            : orchMoving || "Runs any batch you hand it"
      }
      badge={
        orchTally.needsYou > 0 ? (
          <span className="absolute -right-1 -top-1 min-w-[14px] rounded-full bg-amber-400 px-[3px] text-center text-[9px] font-bold leading-[14px] text-black">
            {orchTally.needsYou}
          </span>
        ) : orchTally.running > 0 ? (
          <span
            title={orchMoving}
            className="absolute right-0 top-0 h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
          />
        ) : null
      }
      title="The general worker: hand it a list and a flow, and it runs them side by side"
      expanded={expanded}
      active={detailMode === "orchestrator"}
      onClick={() => useStore.getState().setDetailMode("orchestrator")}
      icon={<OrchestratorIcon />}
    />
  );

  // Every other control on the rail is a Workers view. From the Orchestrator,
  // a click on one of them has to come back to the Workers tab first — the
  // capture phase does that once here instead of in every handler.
  const leaveOrchestrator = (e: React.MouseEvent) => {
    if (detailMode !== "orchestrator") return;
    const target = e.target as HTMLElement;
    if (target.closest("[data-orchestrator-button]")) return;
    if (!target.closest("button, a")) return;
    useStore.getState().setDetailMode("workers");
  };

  // The Org tab: the org servers' workers take the rail's place, whether or
  // not anyone is hired on this Mac.
  if (onWorkers && view === "orgServers") return <OrgRail expanded={expanded} toggle={toggle} />;

  if (noCrew) {
    return (
      <nav
        aria-label="Workers"
        onClickCapture={leaveOrchestrator}
        className="flex h-full flex-col border-r border-card bg-surface-muted py-2"
      >
        <div className="flex flex-col gap-0.5 px-2">
          {orchestratorButton && <div data-orchestrator-button>{orchestratorButton}</div>}
          {/* A team hires its own members, so New offers one with nobody hired. */}
          <NewButton expanded={expanded} first />
          {processesButton}
        </div>
        <div className="flex-1" />
        <div className="flex flex-col gap-0.5 px-2">{toggle}</div>
      </nav>
    );
  }

  return (
    <nav
      aria-label="Workers"
      onClickCapture={leaveOrchestrator}
      className="flex h-full flex-col border-r border-card bg-surface-muted py-2"
    >
      <div className="flex flex-col gap-0.5 px-2">
        {orchestratorButton && (
          <>
            <div data-orchestrator-button>{orchestratorButton}</div>
            <div className="mx-1 my-1 h-px shrink-0 bg-card" />
          </>
        )}
        <RailButton
          label="Today"
          detail={needsYou > 0 ? `${needsYou} need${needsYou === 1 ? "s" : ""} you` : undefined}
          title="Where the crew is right now, and what it has done today"
          expanded={expanded}
          active={onWorkers && view === "today" && !inboxWorkerId}
          onClick={showToday}
          icon={<TodayIcon />}
          badge={
            needsYou > 0 ? (
              <span className="absolute -right-1 -top-1 min-w-[14px] rounded-full bg-violet-400 px-[3px] text-center text-[9px] font-bold leading-[14px] text-black">
                {needsYou}
              </span>
            ) : queueRunning > 0 ? (
              <span
                title={`${queueRunning} job(s) running`}
                className="absolute right-0 top-0 h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
              />
            ) : null
          }
        />
        <RailButton
          label="Queue"
          title="Every job the crew has run — filter it, find it, act on it"
          expanded={expanded}
          active={onWorkers && view === "queue"}
          onClick={showQueue}
          icon={<QueueIcon />}
        />
        {processesButton}
        {expanded ? (
          <input
            ref={searchInput}
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && search) {
                e.stopPropagation();
                setSearch("");
              }
            }}
            placeholder="Search workers and work"
            aria-label="Search workers and their work"
            className="field mt-1 w-full min-w-0 px-2 py-1 text-xs"
          />
        ) : (
          <RailButton
            label="Search"
            title="Search workers and their work"
            expanded={false}
            active={false}
            onClick={() => {
              focusSearch.current = true;
              onToggleExpanded();
            }}
            icon={<SearchIcon />}
          />
        )}
      </div>

      <div className="mx-3 my-2 h-px shrink-0 bg-card" />

      {/* The narrow sidebar scrollbar (6px, thumb only on hover): the
          system's full-width track left a selected face's highlight barely
          wider than the face, its selection line touching the ring. */}
      <div
        className={
          "sidebar-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overflow-x-hidden " +
          (expanded ? "pl-2 pr-0.5" : "pl-1.5 pr-0")
        }
      >
        {entries.length === 0 ? (
          expanded && (
            <div className="px-2 py-1 text-[10px] text-ink-faint">
              No workers match “{search.trim()}”.
            </div>
          )
        ) : (
          <>
            {!query && (
              <TeamRailSection
                expanded={expanded}
                forceOpen={openTeamsFor}
                renderMembers={(team) =>
                  team.members
                    .map((m) => entries.find((e) => e.worker.id === m.workerId))
                    .filter((e): e is BoardEntry => !!e)
                    .map((e) => (
                      <TeamMemberRow
                        key={e.worker.id}
                        entry={e}
                        selected={onScreen(e.worker.id)}
                        onOpen={() => showWorkerInbox(e.worker.id)}
                      />
                    ))
                }
              />
            )}
            {groups.length > 1
              ? groups.map((group, i) => (
                  <ProjectSection
                    key={group.key}
                    group={group}
                    first={i === 0}
                    expanded={expanded}
                    // A folded group still shows the worker you have open.
                    folded={expanded && !!folded[group.key] && !query}
                    onToggle={() => toggleFold(group.key)}
                    face={(entry) => face(entry, group.entries)}
                    pinned={(entry) => onScreen(entry.worker.id)}
                  />
                ))
              : active.map((entry) => face(entry, active))}
            {bench.length > 0 && (
              <>
                <div className="mx-1 my-1.5 h-px shrink-0 bg-card" />
                {expanded && (
                  <div className="px-2 pb-0.5 text-[10px] uppercase tracking-wider text-ink-faint">
                    Bench
                  </div>
                )}
                {bench.map((entry) => face(entry, bench))}
              </>
            )}
          </>
        )}
        {expanded && query && <WorkResults query={query} />}
      </div>

      <div className={"mt-2 flex flex-col gap-0.5 " + (expanded ? "px-2" : "px-1")}>
        <NewButton expanded={expanded} />
        <div className="mx-1 my-1.5 h-px bg-card" />
        <RailFooter expanded={expanded} onToggleExpanded={onToggleExpanded} />
      </div>
    </nav>
  );
}

/// Which project groups are folded on the expanded rail, by project path.
const FOLD_KEY = "overcli.railProjectsFolded";

function readFolded(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(FOLD_KEY) ?? "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

const FOLD_TONE = { waiting: "text-violet-600 dark:text-violet-400", stopped: "text-amber-700 dark:text-amber-400", running: "text-emerald-700 dark:text-emerald-400" } as const;

/// One project's workers. Collapsed, a rule between groups (its name in the
/// tooltip). Expanded, a header that folds — by your click only — and, when
/// folded, says what the hidden faces need: "1 needs you · 2 working".
function ProjectSection({
  group,
  first,
  expanded,
  folded,
  onToggle,
  face,
  pinned,
}: {
  group: ProjectGroup;
  first: boolean;
  expanded: boolean;
  folded: boolean;
  onToggle: () => void;
  face: (entry: BoardEntry) => React.ReactNode;
  pinned: (entry: BoardEntry) => boolean;
}) {
  const summary = folded ? foldSummary(group.entries) : [];
  const shown = folded ? group.entries.filter(pinned) : group.entries;
  return (
    <>
      {expanded ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!folded}
          className={
            "flex w-full items-center gap-1.5 rounded px-2 pb-0.5 text-left text-[10px] uppercase tracking-wider text-ink-faint hover:text-ink-muted " +
            (first ? "pt-0.5" : "pt-2")
          }
        >
          <svg width="8" height="8" viewBox="0 0 16 16" aria-hidden className={"shrink-0 transition-transform " + (folded ? "" : "rotate-90")}>
            <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <span className="truncate">{group.label}</span>
          <span className="shrink-0">· {group.entries.length}</span>
          {summary.length > 0 && (
            <span className="ml-auto flex shrink-0 gap-1.5 normal-case tracking-normal">
              {summary.map((s) => (
                <span key={s.tone} className={FOLD_TONE[s.tone]}>
                  {s.text}
                </span>
              ))}
            </span>
          )}
        </button>
      ) : (
        !first && <div title={group.label} className="mx-2 my-1 h-px shrink-0 bg-card" />
      )}
      {shown.map((entry) => face(entry))}
    </>
  );
}

/// A team member under its team on the expanded rail: smaller than a crew
/// row, since the team is what you work with and they are who is on it.
function TeamMemberRow({ entry, selected, onOpen }: { entry: BoardEntry; selected: boolean; onOpen: () => void }) {
  const { worker } = entry;
  const mark = railMark(entry);
  const note =
    mark === "waiting" ? "needs you" : mark === "stopped" ? "stopped" : mark === "running" ? "working" : !worker.enabled ? "paused" : "";
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`${worker.name}${note ? ` · ${note}` : ""}`}
      aria-current={selected ? "page" : undefined}
      className={
        "sidebar-row flex w-full items-center gap-2 rounded-md border border-transparent px-1.5 py-1 text-left " +
        (selected ? "sidebar-row-selected text-ink" : "text-ink-muted hover:bg-card-strong hover:text-ink")
      }
    >
      <WorkerAvatar worker={worker} size="xs" live={mark === "running"} untitled />
      <span className="min-w-0 flex-1 truncate text-[11.5px]">{worker.name}</span>
      {note && (
        <span className={"shrink-0 text-[10px] " + (mark in FOLD_TONE ? FOLD_TONE[mark as keyof typeof FOLD_TONE] : "text-ink-faint")}>
          {note}
        </span>
      )}
    </button>
  );
}

/// One worker's slot. The face is the button; its ring, dot and dimming are
/// the status (see `railMark`), and the tooltip says the same in words, since
/// a collapsed rail has nowhere else to put them.
function RailFace({
  entry,
  expanded,
  progress,
  selected,
  onOpen,
  onNudge,
  dragging,
  dropLine,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: {
  entry: BoardEntry;
  expanded: boolean;
  progress: "shift" | "errand" | undefined;
  selected: boolean;
  onOpen: () => void;
  onNudge: (direction: -1 | 1) => void;
  dragging: boolean;
  dropLine: "before" | "after" | null;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: (after: boolean) => void;
  onDrop: (after: boolean) => void;
}) {
  const { worker } = entry;
  const menu = useFaceMenu(worker.id, worker.enabled, progress);
  const mark = railMark(entry);
  const ring = MARK_RING[mark];
  const status = !worker.enabled
    ? "on the bench"
    : progress
      ? progress === "errand"
        ? "on your errand"
        : "working a shift"
      : entry.live
        ? "running"
        : null;
  const tagline = workerTagline(worker);
  const line = boardLine(entry, status, tagline);
  const reasons = boardReasons(entry);
  const tooltip = [
    worker.name,
    line,
    TRUST_LABEL[worker.trust].text,
    entry.home,
    "drag or Alt+↑/↓ to reorder",
  ]
    .filter(Boolean)
    .join(" · ");
  const lineTone =
    mark === "waiting"
      ? "text-violet-600 dark:text-violet-400"
      : mark === "stopped"
        ? "text-amber-700 dark:text-amber-400"
        : mark === "running"
          ? "text-emerald-700 dark:text-emerald-400"
          : "text-ink-faint";
  const isAfter = (e: React.DragEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    return e.clientY > box.top + box.height / 2;
  };

  return (
    <div className="relative">
      {dropLine && (
        <span
          aria-hidden
          className={
            "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-accent " +
            (dropLine === "before" ? "-top-px" : "-bottom-px")
          }
        />
      )}
      <button
        type="button"
        draggable
        ref={menu.anchor}
        onClick={onOpen}
        onContextMenu={menu.open}
        onKeyDown={(e) => {
          if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            onNudge(e.key === "ArrowUp" ? -1 : 1);
          }
        }}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", worker.id);
          onDragStart();
        }}
        onDragEnd={onDragEnd}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          onDragOver(isAfter(e));
        }}
        onDrop={(e) => {
          e.preventDefault();
          onDrop(isAfter(e));
        }}
        title={tooltip}
        aria-label={`${worker.name}${line ? ` — ${line}` : ""}${reasons && !line?.includes(reasons) ? ` · ${reasons}` : ""}`}
        aria-current={selected ? "page" : undefined}
        className={
          "sidebar-row flex min-h-[44px] w-full items-center gap-2.5 rounded-md border border-transparent py-1.5 text-left " +
          (expanded ? "px-2 " : "justify-center px-0 ") +
          "focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 " +
          (selected
            ? "sidebar-row-selected text-ink"
            : "text-ink-muted hover:bg-card-strong hover:text-ink") +
          (dragging ? " opacity-40" : "")
        }
      >
        <span
          className={
            "relative flex shrink-0 rounded-full " +
            (mark === "quiet" ? "opacity-60 " : mark === "bench" ? "opacity-70 " : "")
          }
          style={
            ring
              ? { boxShadow: `0 0 0 2px var(--c-surface-muted), 0 0 0 3.5px ${ring}` }
              : undefined
          }
        >
          <WorkerAvatar worker={worker} size="md" live={mark === "running"} untitled />
          {mark === "today" && (
            <span
              aria-hidden
              className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[color:var(--c-surface-muted)] bg-accent"
            />
          )}
        </span>
        {expanded && (
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              className={
                "truncate text-[12.5px] font-medium " +
                (worker.enabled ? "" : "text-ink-faint")
              }
            >
              {worker.name}
            </span>
            {line && <span className={"truncate text-[10.5px] " + lineTone}>{line}</span>}
          </span>
        )}
      </button>
      {menu.at && (
        <PopMenu
          anchor={menu.anchor}
          at={menu.at}
          heading={worker.name}
          headingDetail={tagline || undefined}
          items={menu.items}
          width={240}
          onClose={menu.close}
        />
      )}
    </div>
  );
}

/// A face's right-click menu: the desk, its settings, and the two things you
/// most often go to settings FOR — a shift now, or a pause — without opening
/// either. Firing and promoting stay on Settings, next to their rules.
function useFaceMenu(
  workerId: string,
  enabled: boolean,
  progress: "shift" | "errand" | undefined,
) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const openWorkerDesk = useWorkersStore((s) => s.openWorkerDesk);
  const openWorkerSettings = useWorkersStore((s) => s.openWorkerSettings);
  const workShiftNow = useWorkersStore((s) => s.workShiftNow);
  const setEnabled = useWorkersStore((s) => s.setEnabled);
  const starting = useWorkersStore((s) => !!s.shiftStarting[workerId]);
  const allocation = useWorkersStore((s) => s.allocation);
  const funding = fundingFor(allocation, workerId);
  // Same gate as the desk's "Run shift now": the engine refuses an unfunded
  // shift after the click, into an error nothing here draws.
  const shiftHint = progress === "shift" || starting
    ? "running"
    : !enabled || funding?.blocked === "paused"
      ? "paused"
      : allocation && funding && !funding.funded
        ? "out of budget"
        : undefined;
  const items: MenuItemDef[] = [
    { label: "Open desk", onSelect: () => openWorkerDesk(workerId) },
    { label: "Settings…", onSelect: () => openWorkerSettings(workerId) },
    { divider: true, label: "", onSelect: () => {} },
    {
      label: "Run shift now",
      hint: shiftHint,
      disabled: !!shiftHint,
      onSelect: () => void workShiftNow(workerId),
    },
    enabled
      ? { label: "Pause", hint: "no shifts, no funding", onSelect: () => void setEnabled(workerId, false) }
      : { label: "Put back on the clock", onSelect: () => void setEnabled(workerId, true) },
  ];
  return {
    anchor,
    at,
    items,
    open: (e: React.MouseEvent) => {
      e.preventDefault();
      setAt({ x: e.clientX, y: e.clientY });
    },
    close: () => setAt(null),
  };
}

/// An icon that grows a label when the rail is expanded.
function RailButton({
  label,
  detail,
  title,
  expanded,
  active,
  onClick,
  icon,
  badge,
  quiet = false,
}: {
  label: string;
  detail?: string;
  title: string;
  expanded: boolean;
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  badge?: React.ReactNode;
  quiet?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={expanded ? undefined : label}
      aria-current={active ? "page" : undefined}
      className={
        "flex min-h-[36px] w-full items-center gap-2.5 rounded-md border border-transparent py-1 text-left " +
        (expanded ? "px-2 " : "justify-center px-0 ") +
        "focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 " +
        (active
          ? "sidebar-row-selected text-ink"
          : (quiet ? "text-ink-faint" : "text-ink-muted") + " hover:bg-card-strong hover:text-ink")
      }
    >
      <span className="relative flex h-8 w-8 shrink-0 items-center justify-center">
        {icon}
        {badge}
      </span>
      {expanded && (
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-xs">{label}</span>
          {detail && <span className="truncate text-[10.5px] text-violet-600 dark:text-violet-400">{detail}</span>}
        </span>
      )}
    </button>
  );
}

/// The tab's one create button: hiring and teams behind one menu, so the
/// rail ends in a single quiet control rather than rows that look like more
/// crew. `first` is the empty rail's version: a dashed empty face at the top,
/// the chair the first worker will take, so its menu opens downward.
function NewButton({ expanded, first = false }: { expanded: boolean; first?: boolean }) {
  const openHire = useWorkersStore((s) => s.openHire);
  const openEditor = useWorkersStore((s) => s.openEditor);
  const openTeamEditor = useWorkersStore((s) => s.openTeamEditor);
  const importFromFile = useWorkersStore((s) => s.importFromFile);
  const projects = useStore((s) => s.projects);
  const workspaces = useStore((s) => s.workspaces);
  const hirePath = workspaces[0]?.rootPath ?? projects[0]?.path ?? "";
  const hireEveryday = projects.find((project) => project.path === hirePath)?.everyday;
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menuOpen]);
  // A worker is hired onto a project, so with none there is nothing to hire
  // into. The hiring items stay, greyed, and say why — aria-disabled rather
  // than disabled, because a disabled button shows no tooltip. A team needs
  // no project, so New team is always there.
  const blocked = hirePath === "";
  const blockedTitle = "Add a project or workspace first — a worker is hired onto one";
  const label = first ? "Hire your first worker" : "New";
  const hire = (run: () => void) => () => {
    if (blocked) return;
    setMenuOpen(false);
    run();
  };
  const plus = (
    <svg viewBox="0 0 14 14" aria-hidden className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M7 2.5v9M2.5 7h9" />
    </svg>
  );
  return (
    <div ref={menu} className="relative">
      <button
        type="button"
        onClick={() => setMenuOpen((o) => !o)}
        title={first ? label : "Hire a worker or make a team"}
        aria-label={expanded ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        className={
          "flex w-full items-center gap-2.5 rounded-md text-left " +
          "focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 " +
          (first
            ? "min-h-[44px] py-1.5 text-ink-muted hover:bg-card-strong hover:text-ink "
            : "min-h-[36px] border border-card-strong text-ink hover:bg-card-strong " +
              (menuOpen ? "bg-card-strong " : "bg-card ")) +
          (expanded ? "px-2" : "justify-center px-0")
        }
      >
        {first ? (
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-[1.5px] border-dashed border-card-strong">
            {plus}
          </span>
        ) : (
          <span className="flex h-6 w-6 shrink-0 items-center justify-center">{plus}</span>
        )}
        {expanded && <span className={"text-xs " + (first ? "" : "font-medium")}>{label}</span>}
        {expanded && !first && (
          <svg
            viewBox="0 0 12 12"
            aria-hidden
            className={"ml-auto h-3 w-3 text-ink-faint transition-transform " + (menuOpen ? "rotate-180" : "")}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          >
            <path d="M3 7.5 6 4.5l3 3" />
          </svg>
        )}
      </button>
      {menuOpen && (
        <div
          role="menu"
          className={
            "absolute z-40 flex flex-col overflow-hidden rounded-lg border border-card-strong bg-surface-elevated p-1 shadow-2xl " +
            (first ? "left-full top-0 ml-2 w-60" : expanded ? "bottom-full left-0 mb-1.5 w-60" : "bottom-0 left-full ml-2 w-60")
          }
        >
          <div className="px-2.5 pb-1 pt-1.5 text-[10px] uppercase tracking-wider text-ink-faint">Hire a worker</div>
          <NewMenuItem
            label="Hire with AI"
            hint="Describe the job, get a worker"
            icon={<SparkIcon />}
            blocked={blocked}
            title={blocked ? blockedTitle : undefined}
            onClick={hire(() => openHire(hirePath))}
          />
          <NewMenuItem
            label="Add by hand"
            hint="Fill in the worker yourself"
            icon={<PencilIcon />}
            blocked={blocked}
            title={blocked ? blockedTitle : undefined}
            onClick={hire(() => openEditor(newWorkerDraft(hirePath, hireEveryday)))}
          />
          <NewMenuItem
            label="Import…"
            hint="From a worker file"
            icon={<ImportIcon />}
            blocked={blocked}
            title={blocked ? blockedTitle : undefined}
            onClick={hire(
              () =>
                void importFromFile({
                  projectPath: hirePath,
                  projectPaths: projects.map((project) => project.path),
                }),
            )}
          />
          {/* A team can hire its own members, so it needs nobody hired first. */}
          <div className="mx-1.5 my-1 h-px bg-card" />
          <NewMenuItem
            label="New team…"
            hint="Workers who take on a task together"
            icon={<TeamIcon />}
            title="Make a team — from your crew, new hires, or both — and give it a task to finish together"
            onClick={() => {
              setMenuOpen(false);
              openTeamEditor(null);
            }}
          />
        </div>
      )}
    </div>
  );
}

/// One row of the New menu: an icon, the action, and a line on what it makes.
/// `blocked` greys it but keeps the tooltip that says why.
function NewMenuItem({
  label,
  hint,
  icon,
  title,
  blocked = false,
  onClick,
}: {
  label: string;
  hint: string;
  icon: React.ReactNode;
  title?: string;
  blocked?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      title={title}
      aria-disabled={blocked || undefined}
      className={
        "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left " +
        "focus:outline-none focus-visible:bg-card-strong " +
        (blocked ? "cursor-not-allowed opacity-50" : "hover:bg-card-strong")
      }
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-card text-ink-muted">{icon}</span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-xs text-ink">{label}</span>
        <span className="truncate text-[10.5px] text-ink-faint">{hint}</span>
      </span>
    </button>
  );
}

/// The occasional whole-crew views, as one row of icons (a 2-up grid on the
/// collapsed rail) rather than a labelled row each: they are places you
/// check, not the crew, and five full rows of them pushed the crew off the
/// rail. Funds is also a meter across the top, so spend is visible without
/// a number on screen; Away is a strip of its own only while you are away,
/// the one time it matters.
function RailFooter({ expanded, onToggleExpanded }: { expanded: boolean; onToggleExpanded: () => void }) {
  const onWorkers = useStore((s) => s.detailMode === "workers");
  const storeView = useWorkersStore((s) => s.view);
  const view = onWorkers ? storeView : null;
  const showCalendar = useWorkersStore((s) => s.showCalendar);
  const showFunds = useWorkersStore((s) => s.showFunds);
  const showReport = useWorkersStore((s) => s.showReport);
  const showOrg = useWorkersStore((s) => s.showOrg);
  const allocation = useWorkersStore((s) => s.allocation);
  const away = useWorkersStore((s) => s.away);
  const starved = allocation ? starvedCount(allocation) : 0;
  const fundsTitle = allocation
    ? `Funds · $${allocation.spentUSD.toFixed(2)} of $${allocation.poolUSD.toFixed(0)} spent this month${
        starved > 0 ? ` · ${starved} worker(s) unfunded` : ""
      }`
    : "";
  return (
    <div className="flex flex-col gap-1.5">
      {allocation && (
        <FundsMeter
          spent={allocation.spentUSD}
          pool={allocation.poolUSD}
          expanded={expanded}
          title={fundsTitle}
          onClick={showFunds}
        />
      )}
      {away && <AwayButton expanded={expanded} variant="strip" />}
      <div className={expanded ? "flex items-center gap-0.5" : "grid grid-cols-2 justify-items-center gap-0.5"}>
        {!away && <AwayButton expanded={expanded} variant="icon" />}
        <FooterIcon
          label="Shifts"
          title="Shifts · when every worker's shifts fall, this week"
          active={view === "calendar"}
          onClick={showCalendar}
          icon={<CalendarIcon />}
        />
        {allocation && (
          <FooterIcon
            label="Funds"
            title={fundsTitle}
            active={view === "funds"}
            onClick={showFunds}
            icon={<PotIcon />}
            badge={starved > 0 ? <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-400" /> : null}
          />
        )}
        <FooterIcon
          label="Report"
          title="Report · shifts, outcomes, tokens and time across the roster"
          active={view === "report"}
          onClick={showReport}
          icon={<ReportIcon />}
        />
        <FooterIcon
          label="Org"
          title="Org chart · who reports to whom, and who each branch answers to"
          active={view === "org"}
          onClick={showOrg}
          icon={<OrgIcon />}
        />
        <FooterIcon
          label={expanded ? "Collapse the rail" : "Show names"}
          title={expanded ? "Collapse the rail" : "Show names"}
          active={false}
          onClick={onToggleExpanded}
          icon={<RailToggleIcon />}
          className={expanded ? "ml-auto" : ""}
        />
      </div>
    </div>
  );
}

/// The rail in the Org tab: each org server's workers, the ones that need you
/// first. A face opens the worker's page; the heading opens the front page.
function OrgRail({ expanded, toggle }: { expanded: boolean; toggle: React.ReactNode }) {
  const { servers, workers, selected, select, waiting, page, showReport } = useOrgTab();
  const many = servers.length > 1;
  const proposals = useOrgTab((s) => s.proposals);
  const desktop = useOrgTab((s) => s.desktop);
  const total = [waiting, proposals, desktop].reduce((n, m) => n + Object.values(m).reduce((k, list) => k + list.length, 0), 0);
  return (
    <nav aria-label="Org workers" className="flex h-full flex-col border-r border-card bg-surface-muted py-2">
      <div className="flex flex-col gap-0.5 px-2">
        <OrgRailHeader
          name={servers.length === 1 ? servers[0].me?.org || servers[0].name || "overgo" : `${servers.length} orgs`}
          workerCount={Object.values(workers).reduce((n, list) => n + list.length, 0)}
          needs={total}
          expanded={expanded}
          active={!selected && page === "home"}
          onClick={() => select(null)}
        />
        <RailButton
          label="Report"
          title="Was the crew worth it: what they delivered, what it cost, worker by worker"
          expanded={expanded}
          active={!selected && page === "report"}
          onClick={showReport}
          icon={<ReportIcon />}
        />
      </div>
      <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-2">
        {servers.map((s) => (
          <OrgRailServer key={s.id} server={s} list={workers[s.id] ?? []} many={many} expanded={expanded} selected={selected} select={select} />
        ))}
      </div>
      <div className="px-2">{toggle}</div>
    </nav>
  );
}

/// The top of the overgo rail: the org it shows, and the way home to
/// everything waiting on you there. It replaced a Local | overgo switch now
/// that overgo is a title-bar tab of its own.
function OrgRailHeader({
  name,
  workerCount,
  needs,
  expanded,
  active,
  onClick,
}: {
  name: string;
  workerCount: number;
  needs: number;
  expanded: boolean;
  active: boolean;
  onClick: () => void;
}) {
  const detail = needs > 0 ? `${needs} need${needs === 1 ? "s" : ""} you` : `overgo · ${workerCount} worker${workerCount === 1 ? "" : "s"}`;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={`${name}: everything waiting on you, and every org worker`}
      className={
        "relative mb-1 flex items-center gap-2 rounded-lg border p-1.5 text-left " +
        (active ? "border-card-strong bg-surface text-ink shadow-sm" : "border-card bg-card text-ink hover:border-card-strong")
      }
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-violet-500/20 text-[11px] font-bold text-violet-700 dark:text-violet-200">
        {name.charAt(0).toUpperCase()}
      </span>
      {expanded && (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-xs font-semibold">{name}</span>
          <span className={"truncate text-[10px] " + (needs > 0 ? "text-amber-600 dark:text-amber-300" : "text-ink-muted")}>{detail}</span>
        </span>
      )}
      {needs > 0 && !expanded && (
        <span className="absolute -right-1 -top-1 min-w-[14px] rounded-full bg-amber-400 px-[3px] text-center text-[9px] font-bold leading-[14px] text-black">{needs}</span>
      )}
    </button>
  );
}

/// One org server's workers in the rail: yours first, then those shared with
/// you (or, for an admin, everyone else's) under their own heading, which
/// folds away and starts folded when it's long.
export function OrgRailServer({
  server: s,
  list,
  many,
  expanded,
  selected,
  select,
}: {
  server: OrgServerStatus;
  list: OrgWorker[];
  many: boolean;
  expanded: boolean;
  selected: OrgSelection | null;
  select: (sel: OrgSelection | null) => void;
}) {
  const sorted = [...list].sort((a, b) => Number(b.waiting > 0) - Number(a.waiting > 0) || a.name.localeCompare(b.name));
  const yours = sorted.filter(isYours);
  const others = sorted.filter((w) => !isYours(w));
  const [open, flip] = useOthersOpen(`rail.${s.id}`, others.length, yours.length > 0);
  const heading = "flex w-full items-center gap-1 px-1 pb-1 pt-1.5 text-[10px] uppercase tracking-wide text-ink-faint";
  const row = (w: OrgWorker) => {
    const on = selected?.serverId === s.id && selected.workerId === w.id;
    return (
      <button
        key={w.id}
        type="button"
        onClick={() => select({ serverId: s.id, workerId: w.id })}
        title={`${w.name} · ${STATE_LABEL[w.state]}${isYours(w) ? "" : ` · ${othersLabel(others).toLowerCase()}`}${many ? ` · ${s.name ?? s.url}` : ""}`}
        aria-current={on ? "page" : undefined}
        className={"flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left " + (on ? "bg-card text-ink" : "text-ink-muted hover:bg-card hover:text-ink")}
      >
        <span className="relative h-6 w-6 flex-shrink-0">
          <OrgFace worker={w} size={24} />
          {w.waiting > 0 && <span className="absolute -right-1.5 -top-1.5 min-w-[12px] rounded-full bg-amber-400 px-[2px] text-center text-[8px] font-bold leading-[12px] text-black">{w.waiting}</span>}
        </span>
        {expanded && <span className="min-w-0 flex-1 truncate text-xs">{w.name}</span>}
      </button>
    );
  };
  const othersWaiting = others.reduce((n, w) => n + w.waiting, 0);
  return (
    <div className="mb-3">
      {many && expanded && <div className="truncate px-1 pb-1 text-[10px] uppercase tracking-wide text-ink-faint">{s.name ?? s.url}</div>}
      {many && !expanded && <div className="mx-2 mb-1 h-px bg-card" title={s.name ?? s.url} />}
      {expanded && yours.length > 0 && others.length > 0 && <div className={heading}>Yours</div>}
      {yours.map(row)}
      {others.length > 0 &&
        (expanded ? (
          <>
            <button type="button" onClick={flip} aria-expanded={open} className={heading + " hover:text-ink"}>
              <span aria-hidden className={"inline-block transition-transform " + (open ? "rotate-90" : "")}>›</span>
              <span className="truncate">{othersLabel(others)}</span>
              <span className="ml-auto normal-case tracking-normal">{othersWaiting > 0 && !open ? `${othersWaiting} waiting · ` : ""}{others.length}</span>
            </button>
            {open && others.map(row)}
          </>
        ) : (
          <>
            {yours.length > 0 && <div className="mx-2 my-1 h-px bg-card" title={othersLabel(others)} />}
            {others.map(row)}
          </>
        ))}
    </div>
  );
}

function FooterIcon({
  label,
  title,
  active,
  onClick,
  icon,
  badge,
  className = "",
}: {
  label: string;
  title: string;
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  badge?: React.ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className={
        "relative flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md border border-transparent " +
        "focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 " +
        (active ? "sidebar-row-selected text-ink " : "text-ink-faint hover:bg-card-strong hover:text-ink ") +
        className
      }
    >
      {icon}
      {badge}
    </button>
  );
}

/// This month's spend against the pool, as a bar: quiet while there is room,
/// amber near the end, red past it. The figure is in the tooltip, and the
/// expanded rail adds it as text.
function FundsMeter({
  spent,
  pool,
  expanded,
  title,
  onClick,
}: {
  spent: number;
  pool: number;
  expanded: boolean;
  title: string;
  onClick: () => void;
}) {
  const share = pool > 0 ? spent / pool : spent > 0 ? 1 : 0;
  const fill = share >= 1 ? "bg-red-500" : share >= 0.8 ? "bg-amber-400" : "bg-emerald-500/70";
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      className="group flex w-full items-center gap-2 rounded px-1.5 py-1 hover:bg-card-strong"
    >
      <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-card-strong">
        <span className={"block h-full rounded-full " + fill} style={{ width: `${Math.min(100, Math.max(share > 0 ? 3 : 0, share * 100))}%` }} />
      </span>
      {expanded && (
        <span className="shrink-0 text-[10px] tabular-nums text-ink-faint group-hover:text-ink-muted">
          ${spent.toFixed(0)} / ${pool.toFixed(0)}
        </span>
      )}
    </button>
  );
}

/// Away mode: the whole crew off duty while you are. One switch rather than
/// pausing each worker, so coming back restores the roster exactly as you
/// left it. The menu offers the returns people actually mean; any other date
/// is picked on the banner the Workers pane shows while you are away.
function AwayButton({ expanded, variant }: { expanded: boolean; variant: "icon" | "strip" }) {
  const away = useWorkersStore((s) => s.away);
  const goAway = useWorkersStore((s) => s.goAway);
  const comeBack = useWorkersStore((s) => s.comeBack);
  const now = useTickingNow(60_000);
  const anchor = useRef<HTMLDivElement>(null);
  // Opened beside the rail rather than below it — the rail is too narrow to
  // hold a menu, and the footer is too near the bottom to open downward.
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const returns: MenuItemDef[] = [
    { label: "Until I'm back", hint: "Come back by hand", onSelect: () => void goAway() },
    { label: "Back tomorrow morning", onSelect: () => void goAway(morningAfter(Date.now(), 1)) },
    { label: "Back Monday morning", onSelect: () => void goAway(nextMondayMorning(Date.now())) },
    { label: "Back in a week", onSelect: () => void goAway(morningAfter(Date.now(), 7)) },
  ];
  const items: MenuItemDef[] = away
    ? [
        { label: "I'm back", hint: "Shifts restart from now", onSelect: () => void comeBack() },
        { label: "Change return", divider: true, onSelect: () => {} },
        ...returns,
      ]
    : returns;
  const openMenu = () => {
    if (at) return setAt(null);
    const r = anchor.current?.getBoundingClientRect();
    if (r) setAt({ x: r.right + 6, y: r.top });
  };
  return (
    <div ref={anchor} className={variant === "strip" ? "w-full" : ""}>
      {variant === "strip" && away ? (
        // While you are away it says so, with the way back one click on.
        <button
          type="button"
          onClick={openMenu}
          title={`${awayLine(away, now)} — no shifts start and handoffs wait`}
          aria-label={awayLine(away, now)}
          className={
            "flex w-full items-center gap-2 rounded-md border border-amber-400/40 bg-amber-400/10 py-1.5 text-left text-amber-500 hover:bg-amber-400/15 " +
            (expanded ? "px-2" : "justify-center px-0")
          }
        >
          <MoonIcon />
          {expanded && (
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[11.5px] font-medium">{awayLine(away, now)}</span>
              <span className="text-[10px] text-ink-faint">Click to come back</span>
            </span>
          )}
        </button>
      ) : (
        <FooterIcon
          label="Go away"
          title="Go away · take the whole crew off duty — no shifts start while you're offline"
          active={false}
          onClick={openMenu}
          icon={<MoonIcon />}
        />
      )}
      {at && (
        <PopMenu
          anchor={anchor}
          at={at}
          heading={away ? awayLine(away, now) : "Go away"}
          headingDetail={
            away
              ? "No shifts start and handoffs wait until you're back."
              : "No shifts start and handoffs wait. Running work finishes; anything you start by hand still runs."
          }
          items={items}
          width={260}
          onClose={() => setAt(null)}
        />
      )}
    </div>
  );
}

/// The work a search matched, newest first — each row the job's result (the
/// worker's headline when it gave one), who did it and when. Opens the run.
function WorkResults({ query }: { query: string }) {
  const orchestrations = useOrchestratorStore((s) => s.orchestrations);
  const runs = useFlowsStore((s) => s.runs);
  const selectWorker = useWorkersStore((s) => s.selectWorker);
  const openWorkerActivity = useWorkersStore((s) => s.openWorkerActivity);
  const setActiveRun = useFlowsStore((s) => s.setActiveRun);
  const matches = useMemo(() => searchWork(orchestrations, runs, query), [orchestrations, runs, query]);
  const today = new Date().toDateString();
  const when = (at: number) =>
    new Date(at).toDateString() === today
      ? new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return (
    <>
      <div className="mt-2 px-2 text-[10px] uppercase tracking-wider text-ink-faint">
        Work · {matches.length}
      </div>
      {matches.length === 0 ? (
        <div className="px-2 py-1 text-[10px] text-ink-faint">No work matches “{query}”.</div>
      ) : (
        matches.map((m) => (
          <button
            key={m.key}
            onClick={() => {
              selectWorker(m.workerId);
              if (m.runId && runs[m.runId]) setActiveRun(m.runId);
              else openWorkerActivity(m.workerId, m.orchestrationId, m.at);
            }}
            className="mt-0.5 flex w-full flex-col gap-0.5 rounded px-2 py-1.5 text-left hover:bg-card-strong focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
          >
            <span className="line-clamp-2 text-[12px] leading-snug text-ink">{m.headline ?? m.title}</span>
            <span className="truncate text-[10.5px] text-ink-faint">
              {m.workerName} · {when(m.at)}
              {m.status === "failed" ? " · failed" : m.status === "cancelled" ? " · not run" : ""}
            </span>
          </button>
        ))
      )}
    </>
  );
}

function starvedCount(allocation: TreasuryAllocation): number {
  return allocation.byWorker.filter((f) => f.blocked === "pool").length;
}

const ICON = "h-4 w-4 shrink-0";

/// A pot, drawn as a pot: a rim wider than the body, and a level inside it.
/// The obvious glyph here was a dollar sign, which reads as "billing" — this
/// is a container with an amount in it, which is the actual idea.
function PotIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.4 4.3h9.2l-1 6.4a1.4 1.4 0 0 1-1.4 1.2H4.8a1.4 1.4 0 0 1-1.4-1.2z" />
      <path d="M1.6 4.3h10.8" />
      <path d="M4 8.4h6" opacity="0.55" />
    </svg>
  );
}

/// One node fanning out to three — a batch run side by side.
function OrchestratorIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <circle cx="7" cy="2.6" r="1.3" />
      <circle cx="2.4" cy="11.4" r="1.3" />
      <circle cx="7" cy="11.4" r="1.3" />
      <circle cx="11.6" cy="11.4" r="1.3" />
      <path d="M7 3.9v6.2M7 6.6H2.4v3.5M7 6.6h4.6v3.5" />
    </svg>
  );
}

/// A clock face with one hand. Deliberately not a calendar page — the
/// calendar icon means "which days", and this screen means "this day, by the
/// hour".
function TodayIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <circle cx="7" cy="7" r="5.2" />
      <path d="M7 4.1V7l2 1.5" />
    </svg>
  );
}

/// A four-point spark: the AI-assisted hire.
function SparkIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
      <path d="M7 1.8 8.2 5.8 12.2 7 8.2 8.2 7 12.2 5.8 8.2 1.8 7 5.8 5.8Z" />
    </svg>
  );
}

/// A pencil: a worker written by hand.
function PencilIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.6 2.4 11.6 4.4 5 11 2.4 11.6 3 9Z" />
    </svg>
  );
}

/// A tray with an arrow dropping in: a worker from a file.
function ImportIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 1.8v6.6M4.4 5.8 7 8.4l2.6-2.6M2 9.2v1.6c0 .7.5 1.2 1.2 1.2h7.6c.7 0 1.2-.5 1.2-1.2V9.2" />
    </svg>
  );
}

/// Two people side by side.
function TeamIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
      <circle cx="5.5" cy="6" r="2" />
      <circle cx="10.5" cy="6" r="2" />
      <path d="M2 12.5c.6-1.8 2-2.6 3.5-2.6s2.9.8 3.5 2.6M8.5 10.3c.5-.3 1.2-.4 2-.4 1.5 0 2.9.8 3.5 2.6" />
    </svg>
  );
}

/// A pipeline: one stage feeding the next, then forking to two.
function ProcessesIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="3" cy="8" r="1.75" />
      <circle cx="13" cy="3.75" r="1.75" />
      <circle cx="13" cy="12.25" r="1.75" />
      <path d="M4.75 8H7c1.6 0 2-4.25 4.25-4.25M7 8c1.6 0 2 4.25 4.25 4.25" />
    </svg>
  );
}

/// Three jobs stacked, the top one live.
function QueueIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <circle cx="2.6" cy="3.4" r="1.4" fill="currentColor" stroke="none" />
      <path d="M6 3.4h6.4M6 7h6.4M6 10.6h6.4M2.6 7h.01M2.6 10.6h.01" />
    </svg>
  );
}

/// A calendar leaf — two hangers, a head rule, one marked day.
function CalendarIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <rect x="1.6" y="2.8" width="10.8" height="9.6" rx="1.6" />
      <path d="M1.6 5.6h10.8M4.6 1.6v2.2M9.4 1.6v2.2" />
      <rect x="4" y="7.6" width="2.4" height="2.2" rx="0.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

/// A crescent — the crew is off for the night, or the fortnight.
function MoonIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
      <path d="M11.8 8.6A5 5 0 0 1 5.4 2.2a5 5 0 1 0 6.4 6.4Z" />
    </svg>
  );
}

/// Bars on a baseline — outcomes measured, which is what the report is.
function ReportIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <path d="M1.8 12.2h10.4" />
      <path d="M3.6 12.2V6.4M7 12.2V2.6M10.4 12.2V8.6" />
    </svg>
  );
}

function OrgIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <rect x="5" y="1.6" width="4" height="3" rx="0.6" />
      <rect x="1.4" y="9.4" width="4" height="3" rx="0.6" />
      <rect x="8.6" y="9.4" width="4" height="3" rx="0.6" />
      <path d="M7 4.6v2.4M3.4 9.4V7h7.2v2.4" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <circle cx="6.2" cy="6.2" r="4" />
      <path d="M9.2 9.2l3 3" />
    </svg>
  );
}

/// A panel with its left column marked — the rail itself.
function RailToggleIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <rect x="1.4" y="2.2" width="11.2" height="9.6" rx="1.6" />
      <path d="M5 2.2v9.6" />
    </svg>
  );
}

