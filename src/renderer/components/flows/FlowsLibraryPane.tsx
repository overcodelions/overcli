// Top-level flows pane. Library list + (in Phase 3) the editor + (in
// Phase 4) the run pane. For Phase 2 this is a list view with create /
// edit / delete; Run is wired in Phase 4 when the runtime can execute
// the steps.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useFlowsStore } from '../../flowsStore';
import { useStore } from '../../store';
import { useRunTouchedAt } from '../../runTouched';
import { usePinHolds } from '../../usePinHolds';
import {
  flowProjectPath,
  flowRunActivityAt,
  flowRunOwnerPath,
  flowRunTitle as runTitle,
  flowStarKey,
  type Flow,
} from '@shared/flows/schema';
import { deleteFlowRunWithDirtyGuard } from './deleteRun';
import {
  flowTagCounts,
  installedRegistryKeys,
  registryEntryMatchesQuery,
} from './flowGrouping';
import {
  SCOPES, SORTS, filterFlows, flowSortOrDefault, scopeCounts, sortFlows,
  type FlowScope, type FlowSort,
} from './flowLibraryFilters';
import { compactStepModel } from './flowSpine';
import {
  STALL_AFTER_DAYS,
  STALL_AFTER_MS,
  runAttentionBadge,
  runStallClock,
  triageRunCounts,
} from './runTriage';
import { FlowOverviewPanel } from './FlowOverviewPanel';
import { FlowEditor } from './FlowEditor';
import { FlowRunPane } from './FlowRunPane';
import { NewFlowPicker } from './NewFlowPicker';
import type { FlowTemplate } from '@shared/flows/templates';
import { BrowseLibraryModal } from './BrowseLibraryModal';
import {
  LandingColumns,
  LANDING_MARK_W,
  LandingHero,
  LandingPage,
  PrimaryAction,
  QuietAction,
  Specimen,
  SpecimenRow,
  StarterCard,
  StarterGrid,
  Terms,
} from '../onboarding/landing';
import { FlowMonogram } from './FlowMonogram';
import { resolveOwner } from './FlowRunSidebarRow';
import { FlowRunLauncher } from './FlowLaunch';
import { FlowsAboutModal } from './FlowsAbout';
import { ModelUpgradeModal, ModelUpgradeStrip, usePendingModelUpgrades } from './ModelUpgradeReview';
import { SchedulesPane } from './SchedulesPane';
import { useSchedulesStore } from '../../schedulesStore';
import { useWorkersStore } from '../../workersStore';
import { describeTrigger, untilLabel } from '@shared/flows/schedule';
import { useOrchestratorStore } from '../../orchestratorStore';
import { isOrchestrationAwaitingApproval } from '@shared/flows/orchestration';
import type { FlowRun } from '@shared/flows/schema';

export function FlowsLibraryPane() {
  const projects = useStore((s) => s.projects);
  const flows = useFlowsStore((s) => s.flows);
  const loaded = useFlowsStore((s) => s.loaded);
  const reload = useFlowsStore((s) => s.reload);
  const editor = useFlowsStore((s) => s.editor);
  const openEditor = useFlowsStore((s) => s.openEditor);
  const activeRunId = useFlowsStore((s) => s.activeRunId);
  const justSaved = useFlowsStore((s) => s.justSaved);
  const dismissJustSaved = useFlowsStore((s) => s.dismissJustSaved);
  // The overview drawer is `fixed`, so nothing above it reflows on its own.
  // FlowLibraryList already reserves the width for the rows; the page header
  // lives up here, so it has to be told separately or "+ New flow" and
  // "Browse library" sit underneath the drawer.
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  /// Set when the landing's job board picked a template: the picker opens
  /// straight into it instead of showing its menu.
  const [pickerTemplate, setPickerTemplate] = useState<string | undefined>(undefined);
  const [browseOpen, setBrowseOpen] = useState(false);
  // Seeded from the library's own filter when the user browses out of a
  // failed local search, so they don't retype it in the modal.
  const [browseQuery, setBrowseQuery] = useState('');
  const [aboutOpen, setAboutOpen] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const modelUpgrades = usePendingModelUpgrades(flows);
  // Schedules are a segment here rather than a top-level tab: a schedule is a
  // trigger on a flow, not a separate kind of work, and a fourth tab would
  // have made a third place to launch a run from. The segment lives in the
  // store so the title bar can deep-link into it from any tab.
  const segment = useFlowsStore((s) => s.librarySegment);
  const setSegment = useFlowsStore((s) => s.setLibrarySegment);
  const settings = useStore((s) => s.settings);
  const saveSettings = useStore((s) => s.saveSettings);
  const schedules = useSchedulesStore((s) => s.schedules);
  const orchestrations = useOrchestratorStore((s) => s.orchestrations);
  const allRuns = useFlowsStore((s) => s.runs);
  // The Runs tab's badge mirrors the schedule one: blocked-on-you outranks
  // merely-working. Same helper the title bar's Flows tab uses, so the two
  // badges are the same claim rather than two rules that agree by luck.
  const touchedAt = useRunTouchedAt();
  const runsBadge = useMemo(() => runAttentionBadge(allRuns, Date.now(), touchedAt), [allRuns, touchedAt]);
  // A parked proposal outranks a running run on the tab: one is blocked on the
  // user, the other is just working and will notify when it's done.
  const scheduleBadge = useMemo((): { count: number; tone: 'waiting' | 'running' } | undefined => {
    const waiting = Object.values(orchestrations).filter(
      (o) => o.origin?.kind === 'schedule' && isOrchestrationAwaitingApproval(o),
    ).length;
    if (waiting > 0) return { count: waiting, tone: 'waiting' };
    const running = Object.values(schedules).filter((s) => s.activeRunId).length;
    return running > 0 ? { count: running, tone: 'running' } : undefined;
  }, [schedules, orchestrations]);

  // Arriving on Schedules retires the discovery glow, however the user got
  // here — the segment button, the library strip, or the title bar.
  useEffect(() => {
    if (segment === 'schedules' && !settings.seenSchedules) {
      void saveSettings({ ...settings, seenSchedules: true });
    }
  }, [segment, settings.seenSchedules]);

  function showSchedules(): void {
    setSegment('schedules');
  }

  // Auto-dismiss the "Saved" banner after 3 seconds — unless the save came
  // back with risk findings, in which case it stays until dismissed. A
  // warning about what a flow's prompts do is worth more than three seconds.
  useEffect(() => {
    if (!justSaved || justSaved.risks.length > 0) return;
    const t = setTimeout(dismissJustSaved, 3000);
    return () => clearTimeout(t);
  }, [justSaved?.at]);

  const projectPaths = useMemo(() => projects.map((p) => p.path), [projects]);

  useEffect(() => {
    void reload(projectPaths);
    // re-run when project list changes so newly added projects' .overcli/flows show up
  }, [projectPaths.join('|')]);

  // Seed persisted runs from disk on first mount so the Active + Recent
  // sections light up immediately after an app restart instead of only
  // showing runs started this session.
  useEffect(() => {
    void window.overcli.invoke('flows:listRuns').then(({ runs }) => {
      useFlowsStore.getState().applyRunsBulk(runs);
    });
    // The review dots are a second, much more expensive call (a `git status`
    // per worktree of every finished run) — so the list paints first and the
    // dots arrive on it, rather than the pane waiting on the scan.
    void window.overcli
      .invoke('flows:listUnreviewedRuns')
      .then((ids) => useFlowsStore.getState().applyUnreviewedRuns(ids))
      .catch(() => {});
  }, []);

  // Key on the run id so switching flows mounts a fresh FlowRunPane
  // instead of reusing the instance — otherwise per-run local state
  // (focusStepId / autoFollowedId) carries over. A step manually picked
  // in the previous flow would stay selected, and since that step id
  // doesn't exist in the new flow, nothing highlights and the body
  // falsely reads "no participants".
  if (activeRunId) return <FlowRunPane key={activeRunId} runId={activeRunId} />;
  // An org worker's flow is edited on that worker's page, not here.
  if (editor.kind !== 'idle' && editor.kind !== 'org') return <FlowEditor />;

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div
        className={
          'flex flex-wrap items-center gap-3 mb-2 transition-[padding] duration-150 ' +
          (overviewOpen ? 'pr-[440px]' : '')
        }
      >
        <div className="text-2xl font-semibold">Flows</div>
        {/* A real segmented control, not two bare words. The track is what
            makes the inactive half legible as an option: without an enclosing
            surface, "Schedules" was just grey text next to a heading and read
            as a subtitle rather than something you could click. The filled
            pill then says which one you're on.

            Sits well clear of the title, too — butted against a 2xl heading
            the two read as one crowded lump instead of a title and a control. */}
        <div className="flex items-center gap-0.5 ml-5 p-0.5 rounded-lg bg-card border border-card-strong">
          <SegmentTab
            label="Library"
            active={segment === 'flows'}
            onClick={() => setSegment('flows')}
          />
          <SegmentTab
            label="Runs"
            active={segment === 'runs'}
            onClick={() => setSegment('runs')}
            badge={runsBadge}
          />
          <SegmentTab
            label="Schedules"
            glyph={<ClockGlyph />}
            active={segment === 'schedules'}
            onClick={showSchedules}
            discover={!settings.seenSchedules && segment !== 'schedules'}
            badge={scheduleBadge}
          />
        </div>
        {segment === 'flows' && (
          <>
            {/* `ink-muted` and a glyph, not `ink-faint` on its own: faint is
                this codebase's tone for disabled and for metadata, and sat
                between a segmented control and two filled buttons it read as
                the least pressable thing on the row. It's the answer to "what
                is this page", which is not a footnote. */}
            <button
              onClick={() => setAboutOpen(true)}
              className="text-xs text-ink-muted hover:text-ink ml-auto hover:bg-white/5 px-2 py-1 rounded flex items-center gap-1.5"
              title="What is a flow?"
            >
              <span aria-hidden>?</span>
              What's a flow
            </button>
            <button
              onClick={() => void reload(projectPaths)}
              className="text-xs text-ink-faint hover:text-ink hover:bg-white/5 px-2 py-1 rounded"
            >
              ↻ Refresh
            </button>
            <button
              onClick={() => setPickerOpen(true)}
              className="text-xs px-3 py-1.5 rounded-md bg-accent text-white hover:opacity-90"
            >
              + New flow
            </button>
            <button
              onClick={() => { setBrowseQuery(''); setBrowseOpen(true); }}
              className="text-xs px-3 py-1.5 rounded-md border border-card-strong hover:bg-white/5"
            >
              Browse library
            </button>
          </>
        )}
      </div>
      {/* One line on what this rung of the ladder is (chat → flows →
          orchestrator → workers). Under the title, not beside it — beside a
          2xl heading a sentence reads as misalignment, not a subtitle. */}
      <div className="text-xs text-ink-muted mb-6">
        {segment === 'schedules'
          ? 'Flows on a timer — a saved run, or a batch proposal, firing on a cadence.'
          : segment === 'runs'
            ? 'What the flows have been doing — live, waiting on you, stalled, and finished.'
            : 'Organized threads of work — one ask runs through a repeatable chain of roles, reviews, and artifacts.'}
      </div>

      {justSaved && justSaved.risks.length === 0 && (
        <div
          onClick={dismissJustSaved}
          className="flex items-center gap-2 mb-4 text-sm text-emerald-700 dark:text-emerald-200 bg-emerald-500/15 border border-emerald-400/40 rounded px-3 py-2 cursor-pointer"
        >
          <span>✓</span>
          <span>Saved <span className="font-semibold">{justSaved.name}</span>.</span>
          <span className="ml-auto text-[11px] text-emerald-700 dark:text-emerald-200/70">dismiss</span>
        </div>
      )}

      {/* Saved, but worth a second look. The flow IS on disk — the scan is a
          heuristic and never blocks a save, exactly like the registry path.
          Amber rather than red for that reason: this is "read this again",
          not "something failed". */}
      {justSaved && justSaved.risks.length > 0 && (
        <div className="mb-4 text-sm text-amber-700 dark:text-amber-200 bg-amber-500/15 border border-amber-400/40 rounded px-3 py-2">
          <div className="flex items-center gap-2">
            <span>⚠</span>
            <span>
              Saved <span className="font-semibold">{justSaved.name}</span>, but its instructions are
              worth re-reading:
            </span>
            <button
              onClick={dismissJustSaved}
              className="ml-auto text-[11px] text-amber-700 dark:text-amber-200/70 hover:underline"
            >
              dismiss
            </button>
          </div>
          <div className="mt-1.5 space-y-1 text-xs">
            {justSaved.risks.map((r, i) => (
              <div key={`${r.stepId}-${r.category}-${i}`}>
                ⚠ step {r.stepId}: {r.message}
              </div>
            ))}
          </div>
          <div className="mt-1.5 text-[11px] text-amber-700/70 dark:text-amber-200/60">
            Heuristic check — it can miss real risk and can flag harmless flows.
          </div>
        </div>
      )}

      {segment === 'schedules' ? (
        <SchedulesPane />
      ) : segment === 'runs' ? (
        <RunsOverview standalone />
      ) : (
        <>
          {/* Both strips are about flows you already have. Above an empty
              library they are a non-sequitur, and they pushed this tab's
              landing 60px below every other tab's. */}
          {flows.length > 0 && (
            <>
              <ScheduleStrip onOpen={showSchedules} />
              <RunsStrip onOpen={() => setSegment('runs')} />
              <ModelUpgradeStrip upgrades={modelUpgrades} onOpen={() => setUpgradeOpen(true)} />
            </>
          )}

          {!loaded ? (
            <div className="text-sm text-ink-muted">Loading flows…</div>
          ) : flows.length === 0 ? (
            <EmptyState
              onCreate={() => {
                setPickerTemplate(undefined);
                setPickerOpen(true);
              }}
              onBrowse={() => {
                setBrowseQuery('');
                setBrowseOpen(true);
              }}
              onPickTemplate={(id) => {
                setPickerTemplate(id);
                setPickerOpen(true);
              }}
            />
          ) : (
            <FlowLibraryList
              flows={flows}
              projectPaths={projectPaths}
              onBrowse={(q) => { setBrowseQuery(q); setBrowseOpen(true); }}
              onOverviewOpenChange={setOverviewOpen}
            />
          )}
        </>
      )}

      {pickerOpen && (
        <NewFlowPicker
          autoTemplateId={pickerTemplate}
          onClose={() => {
            setPickerOpen(false);
            setPickerTemplate(undefined);
          }}
        />
      )}
      {browseOpen && (
        <BrowseLibraryModal
          initialQuery={browseQuery}
          onClose={() => {
            setBrowseOpen(false);
            // Pick up anything installed while the modal was open.
            void reload(projectPaths);
          }}
        />
      )}
      {upgradeOpen && modelUpgrades.length > 0 && (
        <ModelUpgradeModal
          upgrades={modelUpgrades}
          projectPaths={projectPaths}
          onClose={() => setUpgradeOpen(false)}
        />
      )}
      {aboutOpen && (
        <FlowsAboutModal
          onClose={() => setAboutOpen(false)}
          onCreate={() => setPickerOpen(true)}
          onBrowse={() => {
            setBrowseQuery('');
            setBrowseOpen(true);
          }}
        />
      )}
    </div>
  );
}

/// One line about schedules, sitting in the default view so the feature is
/// findable without clicking anything.
///
/// Escalates rather than nags. With schedules armed it's a status line (what
/// fires next, or what's running now). With none and the segment never opened,
/// it's a one-time invitation. With none and the segment already seen, it
/// renders nothing at all — the user has looked and decided, and a permanent
/// prompt to use a feature is just clutter.
function ScheduleStrip({ onOpen }: { onOpen: () => void }) {
  const schedules = useSchedulesStore((s) => s.schedules);
  const nextFireAt = useSchedulesStore((s) => s.nextFireAt);
  const seen = useStore((s) => s.settings.seenSchedules);

  const rows = useMemo(() => Object.values(schedules), [schedules]);
  const running = rows.filter((s) => s.activeRunId);
  // Soonest enabled schedule. `nextFireAt` comes from main so this never
  // second-guesses the engine's own arithmetic.
  const next = useMemo(() => {
    let best: { name: string; at: number; trigger: string } | null = null;
    for (const s of rows) {
      const at = nextFireAt[s.id];
      if (!s.enabled || !at) continue;
      if (!best || at < best.at) {
        best = { name: s.name, at, trigger: describeTrigger(s.trigger) };
      }
    }
    return best;
  }, [rows, nextFireAt]);

  if (rows.length === 0) {
    if (seen) return null;
    return (
      <button
        onClick={onOpen}
        className="w-full mb-5 flex items-center gap-2.5 text-left rounded-lg border border-accent/40 bg-accent/5 px-3.5 py-2.5 hover:bg-accent/10 transition-colors"
      >
        <span className="text-base leading-none">⏱</span>
        <span className="flex-1 min-w-0">
          <span className="block text-[13px] text-ink">Run flows on a schedule</span>
          <span className="block text-[11px] text-ink-muted">
            Launch a flow on a timer — or have a batch put together overnight, waiting
            for your approval.
          </span>
        </span>
        <span className="text-[11px] text-accent whitespace-nowrap">Set one up →</span>
      </button>
    );
  }

  return (
    <button
      onClick={onOpen}
      className="w-full mb-5 flex items-center gap-2 text-left rounded-md border border-card px-3 py-1.5 hover:bg-card/40 transition-colors"
    >
      <span className="text-ink-faint text-[11px]">⏱</span>
      {running.length > 0 ? (
        <span className="text-[11px] text-sky-700 dark:text-sky-300 flex items-center">
          <RunningDot />
          {running.length === 1
            ? `${running[0].name} is running now`
            : `${running.length} schedules running now`}
        </span>
      ) : next ? (
        <span className="text-[11px] text-ink-muted truncate" title={next.trigger}>
          Next: <span className="text-ink">{next.name}</span> {untilLabel(next.at)}
        </span>
      ) : (
        <span className="text-[11px] text-ink-faint">
          {rows.length} {rows.length === 1 ? 'schedule' : 'schedules'} · all paused
        </span>
      )}
      <span className="ml-auto text-[11px] text-ink-faint">Schedules →</span>
    </button>
  );
}


/// The library's one-line teaser for the Runs tab — activity belongs to Runs
/// now, so the library only says how much of it there is and where it went.
function RunsStrip({ onOpen }: { onOpen: () => void }) {
  const runs = useFlowsStore((s) => s.runs);
  const touchedAt = useRunTouchedAt();
  const t = useMemo(() => triageRunCounts(runs, Date.now(), touchedAt), [runs, touchedAt]);
  if (t.running + t.needsYou + t.stalled === 0) return null;
  return (
    <button
      onClick={onOpen}
      className="w-full mb-5 flex items-center gap-3 text-left rounded-md border border-card px-3 py-1.5 hover:bg-card/40 transition-colors"
    >
      {t.running > 0 && (
        <span className="text-[11px] text-sky-700 dark:text-sky-300 flex items-center">
          <RunningDot />
          {t.running} running
        </span>
      )}
      {t.needsYou > 0 && (
        <span className="flex items-center gap-1 text-[11px] text-violet-700 dark:text-violet-300">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-violet-500 dark:bg-violet-400" />
          {t.needsYou} need{t.needsYou === 1 ? 's' : ''} you
        </span>
      )}
      {t.stalled > 0 && (
        <span className="text-[11px] text-ink-faint">{t.stalled} stalled</span>
      )}
      <span className="ml-auto text-[11px] text-ink-faint whitespace-nowrap">Runs →</span>
    </button>
  );
}

/// The Runs segment: every run triaged by what it wants from the user —
/// Running (nothing — just visibility), Needs you (a decision), Stalled
/// (collapsed, sweepable), Recent (collapsed history). Renders as rows (not
/// grid cards) so timestamps + project + actions fit cleanly on each line
/// and the layout reads top-to-bottom like a log. `standalone` renders the
/// empty state instead of vanishing — as its own tab it can't just be blank.
function RunsOverview({ standalone }: { standalone?: boolean } = {}) {
  const runs = useFlowsStore((s) => s.runs);
  const projects = useStore((s) => s.projects);
  const workspaces = useStore((s) => s.workspaces);
  const touchedAt = useRunTouchedAt();
  const holds = usePinHolds();
  const sorted = useMemo(
    () => Object.values(runs).sort((a, b) => b.createdAt - a.createdAt),
    [runs],
  );
  // "Active" used to be one undifferentiated pile, and with standing workers
  // and schedules feeding it, it became an untriaged inbox — the one live run
  // buried under sixteen paused ones from three weeks ago. Split by what each
  // run wants from the user: nothing (running), a decision (paused recently),
  // or an admission that it's been abandoned (paused and quiet for days).
  const now = Date.now();
  const running = sorted.filter(
    (r) =>
      r.state.kind === 'running' ||
      // A watching run is an ongoing commitment (it's polling), so it belongs
      // with the live set, not buried in recent.
      r.state.kind === 'watching',
  );
  const paused = sorted.filter((r) => r.state.kind === 'paused');
  // "Quiet" counts your side too — a run you were talking to today is not
  // abandoned however long ago it started (see runTouched.ts).
  const needsYou = paused.filter((r) => now - runStallClock(r, touchedAt) <= STALL_AFTER_MS);
  const stalled = paused.filter((r) => now - runStallClock(r, touchedAt) > STALL_AFTER_MS);
  const recent = sorted.filter(
    (r) =>
      r.state.kind === 'done' || r.state.kind === 'aborted' || r.state.kind === 'archived',
  );
  const sweepable = stalled.filter((r) => !holds.runIds.has(r.id));
  const [showRecent, setShowRecent] = useState(false);
  const [showStalled, setShowStalled] = useState(false);
  const [sweeping, setSweeping] = useState(false);

  // The sweep: archive the stalled tail in one act, minus anything pinned. Archiving never
  // touches worktrees (only explicit delete does), so there is nothing to
  // guard — an archived run stays in Recent and can still be reopened.
  async function archiveStalled(): Promise<void> {
    if (sweeping) return;
    setSweeping(true);
    try {
      for (const run of sweepable) {
        await window.overcli.invoke('flows:archiveRun', { runId: run.id });
      }
    } finally {
      setSweeping(false);
    }
  }

  // Project / workspace display name for a run row. Shares `resolveOwner`
  // with the sidebar rather than keeping a Map keyed by path: Map lookups are
  // strict string compares, so a run whose stored owner path is spelled
  // differently from the store's missed every key and printed a bare
  // directory basename where the sidebar, one pane over, printed the
  // workspace's name.
  const ownerLabel = useCallback(
    (run: FlowRun) => resolveOwner(flowRunOwnerPath(run), projects, workspaces).name,
    [projects, workspaces],
  );

  if (running.length === 0 && paused.length === 0 && recent.length === 0) {
    if (!standalone) return null;
    return (
      <div className="rounded-xl bg-card p-6 text-sm text-ink-muted">
        Nothing has run yet. Launch a flow from the Library, let a schedule fire, or work a
        worker&apos;s shift — every run lands here, sorted by what it needs from you.
      </div>
    );
  }

  return (
    <div className="mb-6">
      {running.length > 0 && (
        <>
          <SectionHeading title="Running" count={running.length} accent />
          <div className="space-y-1.5 mb-4">
            {running.map((run) => (
              <RunRow key={run.id} run={run} projectLabel={ownerLabel(run)} />
            ))}
          </div>
        </>
      )}
      {needsYou.length > 0 && (
        <>
          <SectionHeading title="Needs you" count={needsYou.length} waiting />
          <div className="space-y-1.5 mb-4">
            {needsYou.map((run) => (
              <RunRow key={run.id} run={run} projectLabel={ownerLabel(run)} />
            ))}
          </div>
        </>
      )}
      {stalled.length > 0 && (
        <>
          <div className="flex items-center gap-2 mb-2">
            <button
              onClick={() => setShowStalled((v) => !v)}
              className="flex items-center gap-2 text-[11px] uppercase tracking-wider text-ink-faint hover:text-ink"
            >
              <span>{showStalled ? '▼' : '▶'}</span>
              <span>Stalled</span>
              <span className="text-ink-faint normal-case tracking-normal">
                · {stalled.length} paused, quiet for {STALL_AFTER_DAYS}+ days
              </span>
            </button>
            <button
              onClick={() => void archiveStalled()}
              disabled={sweeping || sweepable.length === 0}
              title="Archive every stalled run that isn't pinned. They stay under Recent and can be reopened — worktrees are untouched."
              className="text-[11px] px-2 py-0.5 rounded border border-card-strong text-ink-faint hover:text-ink hover:bg-white/5 disabled:opacity-40"
            >
              {sweeping ? 'Archiving…' : 'Archive all'}
            </button>
          </div>
          {showStalled && (
            <div className="space-y-1.5 mb-4">
              {stalled.map((run) => (
                <RunRow key={run.id} run={run} projectLabel={ownerLabel(run)} />
              ))}
            </div>
          )}
        </>
      )}
      {recent.length > 0 && (
        <>
          <button
            onClick={() => setShowRecent((v) => !v)}
            className="flex items-center gap-2 text-[11px] uppercase tracking-wider text-ink-faint hover:text-ink mb-2"
          >
            <span>{showRecent ? '▼' : '▶'}</span>
            <span>Recent</span>
            <span className="text-ink-faint normal-case tracking-normal">
              · {recent.length}
            </span>
          </button>
          {showRecent && (
            <div className="space-y-1.5 mb-4">
              {recent.slice(0, 15).map((run) => (
                <RunRow key={run.id} run={run} projectLabel={ownerLabel(run)} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function RunRow({ run, projectLabel }: { run: FlowRun; projectLabel?: string }) {
  const setActiveRun = useFlowsStore((s) => s.setActiveRun);
  const removeRun = useFlowsStore((s) => s.removeRun);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const stateLabel =
    run.state.kind === 'running'
      ? 'running…'
      : run.state.kind === 'paused'
        ? 'paused'
        : run.state.kind === 'watching'
          ? 'watching'
          : run.state.kind === 'done'
            ? 'done'
            : run.state.kind === 'archived'
              ? 'archived'
              : 'aborted';
  const stateColor =
    run.state.kind === 'running'
      ? 'text-sky-700 dark:text-sky-300'
      : run.state.kind === 'paused'
        ? 'text-amber-700 dark:text-amber-300'
        : run.state.kind === 'watching'
          ? 'text-sky-700 dark:text-sky-300'
          : run.state.kind === 'done'
            ? 'text-emerald-700 dark:text-emerald-300/80'
            : run.state.kind === 'archived'
              ? 'text-ink-muted'
              : 'text-red-700 dark:text-red-300';
  const isActive =
    run.state.kind === 'running' ||
    run.state.kind === 'paused' ||
    run.state.kind === 'watching';
  // Latest attempt end-time → "completed at". Falls back to the run's
  // createdAt for runs with no completed attempts yet.
  const lastEnd = run.attempts
    .map((a) => a.endedAt)
    .filter((n): n is number => typeof n === 'number')
    .sort((a, b) => b - a)[0];
  const completedAt =
    run.state.kind === 'done' || run.state.kind === 'aborted' || run.state.kind === 'archived'
      ? lastEnd ?? run.createdAt
      : null;

  async function handleDelete(e: React.MouseEvent) {
    e.stopPropagation();
    const res = await deleteFlowRunWithDirtyGuard(run.id);
    if (res.error) {
      // Server failed but the optimistic remove already happened — re-add isn't
      // worth the complexity; the next listRuns refresh would restore it. Just
      // surface the error.
      alert(`Couldn't delete: ${res.error}`);
      return;
    }
    if (res.deleted) removeRun(run.id);
  }

  return (
    <div
      className={
        // Shading, not an outline. The previous version was `border` plus
        // `bg-card/40` — and an opacity modifier on a CSS-var colour compiles
        // to nothing (see the palette note in styles.css), so every one of
        // these rows rendered as a bare rectangle with no fill at all. The
        // named blends in `.run-row` do what those classes were meant to.
        'group flex items-center gap-3 rounded-md px-3 py-2 cursor-pointer transition-colors ' +
        (isActive ? 'run-row run-row-active' : 'run-row')
      }
      onClick={() => setActiveRun(run.id)}
    >
      <FlowMonogram name={run.flowSnapshot.name} size="sm" />
      <div className="flex-1 min-w-0 flex items-baseline gap-2">
        <span className="text-sm font-semibold truncate" title={run.userPrompt}>{runTitle(run)}</span>
        {/* A run nobody remembers starting is alarming; say who did. */}
        {run.scheduleName && (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-700 dark:text-violet-300 whitespace-nowrap"
            title={`Launched by the "${run.scheduleName}" schedule`}
          >
            ⏱ {run.scheduleName}
          </span>
        )}
        <span className="text-[11px] text-ink-faint truncate">
          {run.flowSnapshot.name}
          <span className="mx-1">·</span>
          {projectLabel ?? pathBasenameSafe(flowRunOwnerPath(run))}
          {run.worktreePath && <span className="ml-1">· worktree</span>}
        </span>
      </div>
      <span className={'text-[11px] font-medium ' + stateColor + ' flex items-center gap-1.5'}>
        {run.state.kind === 'running' && <RunningDot />}
        {stateLabel}
      </span>
      <span
        className="text-[11px] text-ink-faint w-28 text-right"
        title={new Date(completedAt ?? run.createdAt).toLocaleString()}
      >
        {completedAt
          ? `done ${relativeTime(completedAt)}`
          : `started ${relativeTime(run.createdAt)}`}
      </span>
      {confirmingDelete ? (
        <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
          <button
            onClick={handleDelete}
            className="text-[11px] px-2 py-0.5 rounded bg-red-500/80 text-white"
          >
            Confirm
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              setConfirmingDelete(false);
            }}
            className="text-[11px] px-2 py-0.5 rounded bg-card"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          onClick={(e) => {
            e.stopPropagation();
            setConfirmingDelete(true);
          }}
          className="text-[11px] text-ink-faint hover:text-red-400 opacity-0 group-hover:opacity-100 transition-opacity px-2 py-0.5 rounded hover:bg-card-strong"
          title="Delete this run"
        >
          ✕
        </button>
      )}
    </div>
  );
}

/// Short "5m ago" / "2h ago" / "3d ago" relative timestamp. Beyond a
/// week we fall back to a date string so the user gets a real anchor.
function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.round(diff / 86_400_000)}d ago`;
  return new Date(ts).toLocaleDateString();
}

function RunningDot() {
  return (
    <span
      aria-hidden
      className="inline-block w-1.5 h-1.5 rounded-full bg-sky-500 dark:bg-sky-400 animate-pulse mr-1.5 align-middle"
    />
  );
}

function pathBasenameSafe(p: string): string {
  if (!p) return '';
  const segs = p.split(/[\\/]/).filter(Boolean);
  return segs[segs.length - 1] ?? p;
}

/// Drawn rather than typed. "⏱" is an emoji: the platform picks the shape, it
/// renders a size smaller than the label beside it, and on the inactive half of
/// the track it was simply hard to see. A stroked path takes `currentColor`,
/// so it inherits the violet and the bloom.
function ClockGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.1" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 4.6 V8.2 L10.3 9.7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SegmentTab({
  label,
  active,
  onClick,
  glyph,
  discover,
  badge,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  /// Small mark before the label. "Library" and "Schedules" as two bare words
  /// on one track read as the same kind of thing seen twice; a clock says one
  /// of them is about time before you've read it.
  glyph?: ReactNode;
  /// Draw the one-time discovery glow. Retires the moment the user opens it.
  discover?: boolean;
  /// Live count. Earned attention, so unlike the glow it stays for as long as
  /// it's true. `waiting` outranks `running` at the call site: one is blocked
  /// on the user, the other is just working.
  badge?: { count: number; tone: 'waiting' | 'running' };
}) {
  return (
    <button
      onClick={onClick}
      className={
        'relative px-3.5 py-1.5 rounded-md text-xs font-medium flex items-center gap-2 transition-colors ' +
        // The inactive half is `ink-muted`, not `ink-faint`: faint is the tone
        // this codebase uses for disabled and for metadata, and a tab you can
        // click shouldn't wear it.
        // `surface-elevated`, not `card-strong`: card-strong is 4% white in
        // dark and the track behind it is 2%, so the pill would barely lift
        // off it. A segmented control only works if the track reads recessed
        // and the selection reads raised.
        (active
          ? 'bg-surface-elevated text-ink shadow-sm'
          : 'text-ink-muted hover:text-ink hover:bg-white/5') +
        (discover ? ' nav-segment-discover text-ink' : '')
      }
    >
      {/* Violet, not a dimmed grey. This app already speaks violet for
          everything a schedule touches — the badge on a scheduled run, a
          parked proposal, the origin banner on its batch — so the tab wearing
          it is the same word, not decoration. It also gives the inactive half
          of the track something other than muted text, which was the whole
          reason "Schedules" read as unclickable. */}
      {glyph && (
        <span
          aria-hidden
          className="flex-none text-violet-600 dark:text-violet-400 glyph-bloom"
        >
          {glyph}
        </span>
      )}
      {label}
      {badge ? (
        badge.tone === 'waiting' ? (
          <span className="flex items-center gap-1 text-[10px] text-violet-700 dark:text-violet-300">
            <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-violet-500 dark:bg-violet-400" />
            {badge.count}
          </span>
        ) : (
          <span className="flex items-center gap-1 text-[10px] text-sky-700 dark:text-sky-300">
            <RunningDot />
            {badge.count}
          </span>
        )
      ) : (
        discover && (
          <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-accent text-white leading-none">
            new
          </span>
        )
      )}
    </button>
  );
}

/// The library list proper: a filter box, tag chips, then flows grouped by
/// where they came from. Flat-and-alphabetical worked at five flows; past
/// twenty (most of them installed from a registry) the ones you wrote
/// yourself become the hardest to find, which is exactly backwards.
function FlowLibraryList({
  flows,
  projectPaths,
  onBrowse,
  onOverviewOpenChange,
}: {
  flows: Flow[];
  projectPaths: string[];
  onBrowse: (query: string) => void;
  onOverviewOpenChange: (open: boolean) => void;
}) {
  const starredFlows = useStore((s) => s.settings.starredFlows ?? []);
  const installedFlows = useStore((s) => s.settings.installedRegistryFlows);
  // For the deploy card in the overview drawer: it has to name the project the
  // pipeline files land in, and `projectPaths` above carries no display names.
  const deployProjects = useStore((s) => s.projects);
  // Workspaces are offered alongside projects: a flow that reads across every
  // repo in one is exactly what a CI runner is good at.
  const deployWorkspaces = useStore((s) => s.workspaces);
  const registryEntries = useFlowsStore((s) => s.registryEntries);
  const registryLoaded = useFlowsStore((s) => s.registryLoaded);
  const browseRegistries = useFlowsStore((s) => s.browseRegistries);
  const installFromRegistry = useFlowsStore((s) => s.installFromRegistry);
  const reload = useFlowsStore((s) => s.reload);
  const [query, setQuery] = useState('');
  const [tags, setTags] = useState<Set<string>>(new Set());
  const [installingKey, setInstallingKey] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [drafting, setDrafting] = useState(false);
  const openEditor = useFlowsStore((s) => s.openEditor);

  const [scope, setScope] = useState<FlowScope>('all');
  // Remembered in settings, so the list comes back the way you left it.
  const sort = useStore((s) => flowSortOrDefault(s.settings.flowLibrarySort));
  const setSort = (next: FlowSort) => {
    const { settings, saveSettings } = useStore.getState();
    void saveSettings({ ...settings, flowLibrarySort: next });
  };
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // All-time run tallies, so most-used flows float and dusty ones sink.
  const [runCounts, setRunCounts] = useState<Record<string, { count: number; lastAt: number }>>(
    {},
  );
  useEffect(() => {
    void window.overcli.invoke('flows:runCounts').then(setRunCounts);
  }, []);

  const tagCounts = useMemo(() => flowTagCounts(flows), [flows]);
  const scopeOpts = { starred: starredFlows, installed: installedFlows, query, tags };
  const counts = useMemo(
    () => scopeCounts(flows, scopeOpts),
    [flows, starredFlows, installedFlows, query, tags],
  );
  const rows = useMemo(
    () => sortFlows(filterFlows(flows, { ...scopeOpts, scope }), sort, runCounts),
    [flows, starredFlows, installedFlows, query, tags, scope, sort, runCounts],
  );
  const matchCount = rows.length;
  // Keyed on `flowStarKey` (source:id), not the bare id — a user flow and a
  // project flow can share an id, and selecting one shouldn't also select
  // (or edit) the other.
  const selected = rows.find((f) => flowStarKey(f) === selectedId) ?? null;
  // Tell the page header the drawer is up. Cleared on unmount too, or
  // switching to Runs/Schedules would leave the header indented.
  const overviewOpen = !!selected;
  useEffect(() => {
    onOverviewOpenChange(overviewOpen);
    return () => onOverviewOpenChange(false);
  }, [overviewOpen, onOverviewOpenChange]);
  const filtering = query.trim().length > 0 || tags.size > 0;
  const searching = query.trim().length > 0;

  // Fetch the registry index lazily on first search — same policy as the
  // welcome gallery, so neither view pays for a network call nobody asked
  // for and both read from the store's cached copy afterwards.
  useEffect(() => {
    if (query.trim().length >= 2 && !registryLoaded) void browseRegistries(false);
  }, [query, registryLoaded]);

  const registryMatches = useMemo(() => {
    if (!searching) return [];
    const have = installedRegistryKeys(flows, installedFlows);
    return registryEntries
      .filter((e) => !have.has(`${e.registryId}:${e.id}`))
      .filter((e) => registryEntryMatchesQuery(e, query))
      .slice(0, 8);
  }, [searching, registryEntries, flows, installedFlows, query]);

  /// Same third rail as the welcome gallery: search text becomes the
  /// drafter's brief, and the draft opens in the editor for review rather
  /// than running unseen.
  async function draft() {
    const description = query.trim();
    if (!description || drafting) return;
    setDrafting(true);
    setInstallError(null);
    try {
      const result = await window.overcli.invoke('flows:draftFromPrompt', { description });
      if (!result.ok) setInstallError(result.error);
      else openEditor({ kind: 'new' }, result.flow);
    } finally {
      setDrafting(false);
    }
  }

  async function install(entry: { registryId: string; id: string; version: string }) {
    const key = `${entry.registryId}:${entry.id}`;
    setInstallingKey(key);
    setInstallError(null);
    try {
      const res = await installFromRegistry(entry);
      if (!res.ok) setInstallError(res.error || 'Install failed.');
      else await reload(projectPaths);
    } finally {
      setInstallingKey(null);
    }
  }

  // Most-used tags first, capped — the chip row is a shortcut, not a
  // complete index of every label anyone ever typed.
  const chips = useMemo(
    () => [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12),
    [tagCounts],
  );

  return (
    // Reserve the drawer's width on the right while it's open — the drawer
    // itself is `fixed`, so without this the row action column (Run / ⋯)
    // and the registry results sit underneath it and become unreachable.
    <div className={selected ? 'pr-[440px]' : undefined}>
      <div className="flex items-center gap-2 mb-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search your flows and the registry…"
          className="field flex-1 text-sm px-3 py-1.5"
        />
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as FlowSort)}
          aria-label="Sort flows"
          className="field text-xs px-2 py-1.5"
        >
          {SORTS.map((s) => (
            <option key={s.key} value={s.key}>{s.label}</option>
          ))}
        </select>
        {filtering && (
          <button
            onClick={() => { setQuery(''); setTags(new Set()); }}
            className="text-xs text-ink-faint hover:text-ink px-2 py-1"
          >
            Clear
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1 mb-3">
        {SCOPES.filter((s) => counts[s.key] > 0 || s.key === scope || s.key === 'all').map((s) => (
          <button
            key={s.key}
            onClick={() => { setScope(s.key); setSelectedId(null); }}
            className={
              'text-[11px] px-2.5 py-1 rounded-md border transition-colors ' +
              (scope === s.key
                ? 'border-accent/60 bg-accent/15 text-accent'
                : 'border-transparent text-ink-faint hover:text-ink hover:border-card')
            }
          >
            {s.label} <span className="opacity-60 tabular-nums">{counts[s.key]}</span>
          </button>
        ))}
      </div>
      {scope === 'generated' && (
        <div className="text-[11px] text-ink-faint/60 mb-3">
          Drafted by a worker to answer an errand — edit one to adopt it as your own.
        </div>
      )}

      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {chips.map(([tag, count]) => (
            <button
              key={tag}
              onClick={() => setTags((prev) => {
                const n = new Set(prev);
                if (n.has(tag)) n.delete(tag); else n.add(tag);
                return n;
              })}
              className={
                'text-[11px] px-2 py-0.5 rounded-full border transition-colors ' +
                (tags.has(tag)
                  ? 'border-accent/60 bg-accent/20 text-accent'
                  : 'border-card text-ink-faint hover:text-ink hover:border-card-strong')
              }
            >
              {tag} <span className="opacity-60">{count}</span>
            </button>
          ))}
        </div>
      )}

      {matchCount === 0 ? (
        <div className="text-sm text-ink-muted py-6 text-center">
          Nothing here. Try another scope or clear the search.
        </div>
      ) : (
        <div className="border-t border-card mb-6">
          {rows.map((flow) => (
            <FlowTableRow
              key={`${flow.source}:${flow.id}`}
              flow={flow}
              projectPaths={projectPaths}
              usage={runCounts[flow.id]}
              selected={selectedId === flowStarKey(flow)}
              onSelect={() => setSelectedId(flowStarKey(flow))}
            />
          ))}
        </div>
      )}
      {selected && (
        <FlowOverviewPanel
          flow={selected}
          usage={runCounts[selected.id]}
          onClose={() => setSelectedId(null)}
          onEdit={() => openEditor({ kind: 'editing', flowId: selected.id })}
          projects={[
            ...deployProjects.map((p) => ({ name: p.name, path: p.path, kind: 'project' as const })),
            ...deployWorkspaces
              .filter((w) => w.rootPath)
              .map((w) => ({
                name: w.name,
                path: w.rootPath,
                kind: 'workspace' as const,
                members: w.projectIds?.length ?? 0,
              })),
          ]}
          onTagClick={(tag) => setTags((prev) => {
            const n = new Set(prev);
            if (n.has(tag)) n.delete(tag); else n.add(tag);
            return n;
          })}
        />
      )}

      {/* Registry results for the same query, inline. Only while searching:
          unfiltered, this would be a second full library competing with
          the user's own. */}
      {searching && (
        <div className="mb-6">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-[11px] uppercase tracking-wider text-ink-faint">
              From the registry
            </span>
            {registryMatches.length > 0 && (
              <span className="text-[11px] text-ink-faint">· {registryMatches.length}</span>
            )}
            <span className="text-[11px] text-ink-faint/60">not installed yet</span>
          </div>
          {!registryLoaded ? (
            <div className="text-xs text-ink-faint py-2">Searching the registry…</div>
          ) : registryMatches.length === 0 ? (
            <div className="text-xs text-ink-faint py-2">
              Nothing new in the registry for that.
              {matchCount === 0 && (
                <button
                  onClick={() => void draft()}
                  disabled={drafting}
                  className="ml-2 text-accent hover:underline disabled:opacity-60"
                >
                  {drafting ? 'Drafting…' : `Build one for “${query.trim()}” with AI →`}
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {registryMatches.map((entry) => (
                <div
                  key={`${entry.registryId}:${entry.id}`}
                  className="flex items-center gap-3 rounded-lg border border-dashed border-card-strong px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold truncate">{entry.name}</div>
                    {entry.description && (
                      <div className="text-xs text-ink-faint line-clamp-1 mt-0.5">
                        {entry.description}
                      </div>
                    )}
                  </div>
                  <span className="text-[10px] text-ink-faint flex-shrink-0">
                    {entry.registryId} · {entry.version}
                  </span>
                  <button
                    onClick={() => void install(entry)}
                    disabled={installingKey === `${entry.registryId}:${entry.id}`}
                    className="text-xs px-2.5 py-1 rounded-md border border-card-strong hover:bg-white/5 disabled:opacity-50 flex-shrink-0"
                  >
                    {installingKey === `${entry.registryId}:${entry.id}` ? 'Installing…' : 'Install'}
                  </button>
                </div>
              ))}
            </div>
          )}
          {installError && <div className="mt-2 text-xs text-red-400">{installError}</div>}
        </div>
      )}

      {/* Always reachable from the bottom of the list — the modal is where
          you browse by tag axis rather than by a term you already have. */}
      <button
        onClick={() => onBrowse(query)}
        className="w-full rounded-lg border border-dashed border-card-strong px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
      >
        <div className="text-[13px] text-ink">Browse the full flow registry →</div>
        <div className="text-[11px] text-ink-faint mt-0.5">
          Filter published flows by activity, surface, or domain.
        </div>
      </button>
    </div>
  );
}

function SectionHeading({
  title,
  count,
  accent,
  waiting,
}: {
  title: string;
  count?: number;
  accent?: boolean;
  /// Violet — the app-wide tone for "blocked on the user".
  waiting?: boolean;
}) {
  return (
    <div className="flex items-center gap-2 mb-2">
      <span
        className={
          'text-[11px] uppercase tracking-wider ' +
          (accent
            ? 'text-accent'
            : waiting
              ? 'text-violet-600 dark:text-violet-400'
              : 'text-ink-faint')
        }
      >
        {title}
      </span>
      {typeof count === 'number' && (
        <span className="text-[11px] text-ink-faint">· {count}</span>
      )}
    </div>
  );
}

/// The pipeline drawn as it runs: four stations, three handoffs, the last one
/// open because a flow ends at a branch you still have to read.
function FlowsMark() {
  const stops = [
    { x: 14, tint: 'var(--c-backend-claude)' },
    { x: 80, tint: '#34d399' },
    { x: 146, tint: 'var(--c-backend-codex)' },
    { x: 212, tint: 'var(--c-accent)' },
  ];
  return (
    <svg width={LANDING_MARK_W} height={85} viewBox="0 0 226 64" fill="none" aria-hidden>
      <path
        d="M14 32h198"
        stroke="color-mix(in srgb, var(--c-ink) 14%, transparent)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray="4 7"
      />
      {stops.map((s, i) => (
        <circle
          key={s.x}
          cx={s.x}
          cy="32"
          r={i === stops.length - 1 ? 9 : 11}
          fill={i === stops.length - 1 ? 'none' : `color-mix(in srgb, ${s.tint} 45%, transparent)`}
          stroke={`color-mix(in srgb, ${s.tint} 70%, transparent)`}
          strokeWidth="2"
        />
      ))}
    </svg>
  );
}

/// Flows with an empty library.
///
/// The library page of the document set (components/onboarding/landing): what
/// a flow IS, the terms of running one, and a pipeline mid-run beside it.
/// The specimen is the whole argument here — "four steps, four models, three
/// artifacts" is a sentence nobody believes until they see the handoff drawn.
function EmptyState({
  onCreate,
  onBrowse,
  onPickTemplate,
}: {
  onCreate: () => void;
  onBrowse: () => void;
  onPickTemplate: (templateId: string) => void;
}) {
  return (
    <LandingPage gutter={false}>
      <LandingHero
        mark={<FlowsMark />}
        eyebrow="No flows yet"
        title={
          <>
            A flow is a chain of models,
            <br />
            each with one job.
          </>
        }
        lead={
          <>
            One ask runs through a sequence of steps instead of one long chat, and each
            step picks its own model. The frontier model reads the ask and writes the
            plan; a fast or local model does the typing, which is the expensive part by
            volume; the frontier model comes back to review the diff. You pay top rates
            on the two steps that decide things and nothing on the hours of work in
            between — and because each step is handed exactly one artifact, none of them
            carries a chat transcript that grew all afternoon.
          </>
        }
        actions={
          <>
            <PrimaryAction label="Create your first flow" onClick={onCreate} />
            <QuietAction label="or browse the published library" onClick={onBrowse} />
          </>
        }
        note="Start from a template below, or describe the pipeline you want and let a CLI draft the YAML."
      />

      {/* Templates before terms, for the same reason the Workers tab puts its
          job board first: "what would I run one for" comes before "how does
          one work", and every card here opens a real editable pipeline. */}
      <FlowPostings onPick={onPickTemplate} />

      <LandingColumns wide>
        <Terms title="How a flow runs" items={FLOW_TERMS} />
        <Specimen
          label="Solve a ticket"
          aside="four steps, three artifacts"
          tint="var(--c-accent)"
          footnote="Each step sees only what it needs: the builder gets the plan, the reviewer gets the diff. Nothing is copy-pasted between models, and you pay premium rates only on the two steps that earn them."
        >
          {FLOW_SPECIMEN.map((step, i) => (
            <SpecimenRow
              key={step.role}
              lead={`0${i + 1}`}
              leadClass="w-6"
              tint={step.tint}
              title={step.role}
              titleClass="w-20"
              detail={step.model}
              trailing={
                <code className="shrink-0 rounded bg-card px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
                  {step.artifact}
                </code>
              }
            />
          ))}
        </Specimen>
      </LandingColumns>
    </LandingPage>
  );
}

/// Six shipped templates as a board. Clicking one opens the editor on that
/// pipeline, already rebound to the models this machine actually has — the
/// picker does the resolving, so nothing here has to know about Ollama.
function FlowPostings({ onPick }: { onPick: (templateId: string) => void }) {
  const [templates, setTemplates] = useState<FlowTemplate[]>([]);
  useEffect(() => {
    void window.overcli
      .invoke('flows:listTemplates')
      .then(setTemplates)
      .catch(() => setTemplates([]));
  }, []);
  if (templates.length === 0) return null;
  return (
    <StarterGrid
      title="Start from one of these"
      aside="each opens in the editor, already bound to the models on this machine"
    >
      {templates.slice(0, 6).map((t) => (
        <StarterCard
          key={t.id}
          title={t.name}
          body={t.description}
          tint="var(--c-accent)"
          onClick={() => onPick(t.id)}
        />
      ))}
    </StarterGrid>
  );
}

/// The terms of a pipeline: the four things that make it different from
/// sending the same prompt four times yourself.
const FLOW_TERMS = [
  {
    label: 'The economics',
    value:
      'A frontier model is worth its price for judgement — what to change, and whether the change is right. It is poor value for typing. A flow is how you buy only the first, while a fast or local model absorbs the volume.',
  },
  {
    label: 'The steps',
    value:
      'A sequence you write once. Each step names a model, a role and the tools it may use; one participant can own several steps and remember across them.',
  },
  {
    label: 'The artifacts',
    value:
      'Output flows forward as files — plan.md, the diff, review.md. The handoff is the point: no copy-paste, and every step is judged on what the last one actually produced.',
  },
  {
    label: 'The worktree',
    value:
      'Optionally run the whole pipeline in a fresh git worktree off your base branch. Fire it, close the laptop, come back to a diff.',
  },
  {
    label: 'The checkpoints',
    value:
      'Pause before any step to read what came before it, or hijack a participant mid-flight from its own tab without advancing the flow.',
  },
];

/// A real template, not an illustration — this is the shape of "Solve a
/// ticket", down to which model does which job.
const FLOW_SPECIMEN: { role: string; model: string; artifact: string; tint: string }[] = [
  { role: 'Plan', model: 'Claude Opus', artifact: 'plan.md', tint: 'var(--c-backend-claude)' },
  { role: 'Build', model: 'qwen2.5-coder, local', artifact: 'diff', tint: '#34d399' },
  { role: 'Review', model: 'GPT-5.5', artifact: 'review.md', tint: 'var(--c-backend-codex)' },
  { role: 'Ship', model: 'you, at a checkpoint', artifact: 'branch', tint: 'var(--c-accent)' },
];

function FlowTableRow({
  flow,
  projectPaths,
  usage,
  selected,
  onSelect,
}: {
  flow: Flow;
  projectPaths: string[];
  usage?: { count: number; lastAt: number };
  selected: boolean;
  onSelect: () => void;
}) {
  const openEditor = useFlowsStore((s) => s.openEditor);
  const reload = useFlowsStore((s) => s.reload);
  const renameFlow = useFlowsStore((s) => s.renameFlow);
  const [running, setRunning] = useState(false);
  // Non-null while the row's title is an editable input. Renaming happens
  // in place so the common "I picked a bad name" fix doesn't require a
  // trip through the full editor.
  const [renameValue, setRenameValue] = useState<string | null>(null);
  // Was the rename input open when the current click started? Clicking the
  // card to dismiss the input blurs it (which commits and closes it) before
  // the click lands, so by the time onClick runs `renameValue` is already
  // null and the card would open the editor. Sampling at mousedown records
  // the state the user actually clicked in.
  const renamingAtMouseDown = useRef(false);
  const starred = useStore(
    (s) => (s.settings.starredFlows ?? []).includes(flowStarKey(flow)),
  );
  const toggleFlowStar = useStore((s) => s.toggleFlowStar);

  // Picking "Run" swaps the row's contents for the shared run panel
  // (Composer + target/worktree controls) in place — no cramped popover,
  // no vertical jump. Mirrors the start page's flow launcher.
  if (running) {
    return <FlowRunLauncher flow={flow} onClose={() => setRunning(false)} />;
  }

  async function handleDelete() {
    const result = await window.overcli.invoke('flows:delete', {
      flowId: flow.id,
      source: flow.source,
      projectPath: flowProjectPath(flow),
    });
    if (result.ok) {
      await reload(projectPaths);
    } else {
      alert(result.error);
    }
  }

  /// Shelve/unshelve. Persisted in the flow's own YAML (an `archived: true`
  /// key), so it survives restarts and syncs with the file like every other
  /// property.
  async function handleArchiveToggle() {
    const result = await window.overcli.invoke('flows:save', {
      flow: { ...flow, archived: !flow.archived ? true : undefined },
      target: flow.source,
      projectPath: flowProjectPath(flow) ?? undefined,
    });
    if (result.ok) {
      await reload(projectPaths);
    } else {
      alert(result.error);
    }
  }

  async function commitRename() {
    const next = renameValue ?? '';
    setRenameValue(null);
    const result = await renameFlow(flow, next, projectPaths);
    if (!result.ok && result.error) alert(result.error);
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onMouseDownCapture={() => {
        renamingAtMouseDown.current = renameValue !== null;
      }}
      onClick={() => {
        // Mid-rename the row is a form, not a link — clicking around the
        // input shouldn't yank the user into the overview.
        if (renameValue === null && !renamingAtMouseDown.current) {
          onSelect();
        }
      }}
      onKeyDown={(e) => {
        // Only the row itself opens the overview on Enter/Space — a keypress
        // while an inner button (Run / ⋯) is focused must not also select.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      title="Click to see the overview"
      className={
        'group grid grid-cols-[auto_minmax(0,1.6fr)_minmax(0,2fr)_auto_auto] items-center gap-3 px-3 py-2 border-b border-card cursor-pointer transition-colors ' +
        (selected ? 'bg-accent/[0.10]' : 'hover:bg-white/[0.04]')
      }
    >
      <button
        onClick={(e) => {
          e.stopPropagation();
          void toggleFlowStar({ source: flow.source, id: flow.id });
        }}
        className={
          'text-sm leading-none px-1 ' +
          (starred ? 'text-amber-400' : 'text-ink-faint hover:text-amber-400')
        }
        title={starred ? 'Unstar' : 'Star to pin to the welcome pane'}
        aria-label={starred ? 'Unstar flow' : 'Star flow'}
      >
        {starred ? '★' : '☆'}
      </button>
      {renameValue !== null ? (
        <input
          autoFocus
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={() => void commitRename()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitRename();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setRenameValue(null);
            }
          }}
          aria-label="Flow name"
          className="flex-1 min-w-0 bg-transparent border border-accent rounded px-1.5 py-0.5 text-sm font-semibold outline-none"
        />
      ) : (
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-sm font-medium truncate">{flow.name}</span>
          <SourceBadge source={flow.source} />
          <WorkerUsageBadge flowId={flow.id} />
        </div>
      )}
      <div className="flex items-center gap-1 min-w-0 overflow-hidden">
        {flow.steps.slice(0, 5).flatMap((step, i) => [
          i > 0 && (
            <span key={`sep-${step.id}`} className="text-[10px] text-ink-faint/50">
              ▸
            </span>
          ),
          <span
            key={step.id}
            title={compactStepModel(flow, step)}
            className="text-[11px] text-ink-faint whitespace-nowrap"
          >
            {step.id}
          </span>,
        ])}
        {flow.steps.length > 5 && (
          <span className="text-[11px] text-ink-faint">+{flow.steps.length - 5}</span>
        )}
      </div>
      <span className="text-[11px] text-ink-faint tabular-nums whitespace-nowrap">
        {usage?.count ? `${usage.count}×` : '—'}
      </span>
      <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        <button
          onClick={() => setRunning(true)}
          className="text-[11px] px-2 py-0.5 rounded-md bg-accent text-white hover:opacity-90"
        >
          Run
        </button>
        <RowActionsMenu
          onEdit={() => openEditor({ kind: 'editing', flowId: flow.id })}
          onRename={() => setRenameValue(flow.name)}
          archived={!!flow.archived}
          onArchive={handleArchiveToggle}
          onDelete={handleDelete}
        />
      </div>
    </div>
  );
}

/// Overflow menu for a flow row — holds the secondary Edit/Rename/Delete
/// actions so they don't each claim a permanent button. Delete confirms
/// inline inside the menu rather than firing a modal.
function RowActionsMenu({
  onEdit,
  onRename,
  archived,
  onArchive,
  onDelete,
}: {
  onEdit: () => void;
  onRename: () => void;
  archived?: boolean;
  onArchive?: () => void | Promise<void>;
  onDelete: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setOpen(false);
        setConfirming(false);
      }
    };
    window.addEventListener('mousedown', handler);
    return () => window.removeEventListener('mousedown', handler);
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        className="text-xs px-2.5 py-1 rounded-md bg-card hover:bg-card-strong text-ink-muted leading-none"
        title="More actions"
        aria-label="More actions"
      >
        ⋯
      </button>
      {open && (
        <div className="absolute right-0 mt-1 z-10 min-w-[130px] bg-surface border border-card-strong rounded-md shadow-lg py-1">
          <button
            onClick={() => {
              setOpen(false);
              onEdit();
            }}
            className="w-full text-left text-xs px-3 py-1.5 text-ink-muted hover:bg-card-strong hover:text-ink"
          >
            Edit
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onRename();
            }}
            className="w-full text-left text-xs px-3 py-1.5 text-ink-muted hover:bg-card-strong hover:text-ink"
          >
            Rename
          </button>
          {onArchive && (
            <button
              onClick={() => {
                setOpen(false);
                void onArchive();
              }}
              title={
                archived
                  ? 'Bring it back into the library and the pickers'
                  : 'Shelve it: hidden from the library and every launch picker, file kept'
              }
              className="w-full text-left text-xs px-3 py-1.5 text-ink-muted hover:bg-card-strong hover:text-ink"
            >
              {archived ? 'Unarchive' : 'Archive'}
            </button>
          )}
          {!confirming ? (
            <button
              onClick={() => setConfirming(true)}
              className="w-full text-left text-xs px-3 py-1.5 text-ink-muted hover:bg-card-strong hover:text-red-400"
            >
              Delete
            </button>
          ) : (
            <div className="flex items-center gap-1 px-3 py-1.5">
              <button
                onClick={() => {
                  void onDelete();
                  setOpen(false);
                  setConfirming(false);
                }}
                className="text-[11px] px-2 py-0.5 rounded bg-red-500/80 text-white"
              >
                Delete
              </button>
              <button
                onClick={() => setConfirming(false)}
                className="text-[11px] px-2 py-0.5 rounded bg-card"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/// Marks a flow that's on a worker's contract. The link matters here for two
/// reasons: it explains why Delete will refuse (main guards referenced flows),
/// and it says who is quietly running this flow while nobody watches.
function WorkerUsageBadge({ flowId }: { flowId: string }) {
  const workers = useWorkersStore((s) => s.workers);
  const names = Object.values(workers)
    .filter((w) => w.flowIds.includes(flowId))
    .map((w) => w.name);
  if (names.length === 0) return null;
  return (
    <span
      title={`On ${names.join(', ')}'${names.length === 1 && !names[0].endsWith('s') ? 's' : ''} contract — the flow can't be deleted while a worker runs it.`}
      className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wider bg-violet-500/20 text-violet-700 dark:text-violet-300 whitespace-nowrap"
    >
      worker · {names.length === 1 ? names[0] : `${names[0]} +${names.length - 1}`}
    </span>
  );
}

function SourceBadge({ source }: { source: Flow['source'] }) {
  const cls =
    source === 'project'
      ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
      : source === 'generated'
        ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
        : 'bg-sky-500/20 text-sky-700 dark:text-sky-300';
  return (
    <span className={`text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wider ${cls}`}>
      {source}
    </span>
  );
}
