// Orchestrator tab. Three panes:
//   ① Ask      — a producer AI turn (with the user's MCPs) → candidate list
//   ② Map      — per-candidate flow + base-branch mapping, with a batch
//                default applied to anything unmapped
//   ③ Runs     — the live batch ledger
//
// …but only two of them are ever doing anything at once, so the tab has two
// modes (see `composing` in OrchestratorPane):
//
//   COMPOSING — a producer turn is streaming, or a candidate list is waiting
//     to be mapped. You are walking ①→②→③, the numbering means something, and
//     the three panes share the screen.
//   IDLE — neither of those is true, which is most of the time. ① and ② have
//     nothing in them; the launched runs are the only thing on screen worth
//     looking at, so ① shrinks to a launcher bar, ② disappears, and the
//     ledger takes the whole stage. No step numbers in this mode: nothing is
//     mid-sequence, so numbering them would be decoration.
//
// The producer is a normal one-shot (orchestrator:propose), NOT the flow
// step machine, so it reaches MCP servers today. Launching hands the mapped
// candidates to orchestrator:startBatch, which fans them out over worktrees
// with a concurrency cap. Launched candidates leave pane ② and appear in the
// ledger with live status.

import type React from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useStore } from '../../store';
import { isWorkerBatch, tallyOf } from '../../orchestratorTally';
import {
  batchHeadline,
  batchTickets,
  boardColumns,
  isOldNews,
  itemDetail,
  sharedFlowId,
  spanLabel,
  splitTicket,
  type BoardColumnKey,
  type BoardEntry,
} from '../../batchStory';
import { useFlowsStore } from '../../flowsStore';
import { useOrchestratorStore, type ProducerTurn } from '../../orchestratorStore';
import { backendColor } from '../../theme';
import { Markdown } from '../Markdown';
import { ResizableDivider } from '../ResizableDivider';
import { relativeTime } from '../workers/workerDeskSelectors';
import {
  LANDING_DISPLAY,
  LandingColumns,
  LANDING_MARK_W,
  LandingHero,
  LandingPage,
  Specimen,
  SpecimenRow,
  StarterCard,
  StarterGrid,
  Terms,
} from '../onboarding/landing';
import { SegmentButton } from '../flows/FlowLaunch';
import type { Flow, FlowRun } from '@shared/flows/schema';
import { isOrchestrationAwaitingApproval, isOrchestrationPausable, ledgerBatches } from '@shared/flows/orchestration';
import type { Orchestration, OrchestrationItem } from '@shared/flows/orchestration';
import { PlacePicker } from '../PlacePicker';

/// A launch target the batch can run against: a single project or a whole
/// workspace. The runtime resolves a workspace `rootPath` to a worktree per
/// member, so both collapse to a single `path` here — the only difference
/// the UI cares about is how to label/group them.
export interface LaunchTarget {
  name: string;
  path: string;
  kind: 'project' | 'workspace';
}

export function OrchestratorPane() {
  const projects = useStore((s) => s.projects);
  const workspaces = useStore((s) => s.workspaces);
  const flows = useFlowsStore((s) => s.flows);
  const reloadFlows = useFlowsStore((s) => s.reload);

  const s = useOrchestratorStore();

  // Workspaces first — a batch most often fans out across a whole workspace,
  // so it's the more common pick and the sensible default.
  const targets = useMemo<LaunchTarget[]>(
    () => [
      ...workspaces.map((w) => ({ name: w.name, path: w.rootPath, kind: 'workspace' as const })),
      ...projects.map((p) => ({ name: p.name, path: p.path, kind: 'project' as const })),
    ],
    [projects, workspaces],
  );

  // Hydrate flows + batches when the tab first mounts (it can be the first
  // surface the user opens, before the Flows tab populated the library).
  useEffect(() => {
    if (!useFlowsStore.getState().loaded) {
      void reloadFlows(projects.map((p) => p.path));
    }
    if (!useOrchestratorStore.getState().loaded) {
      void useOrchestratorStore.getState().reload();
    }
    // Default the batch target to the first workspace (or project) if unset.
    if (!useOrchestratorStore.getState().projectPath && targets[0]) {
      useOrchestratorStore.getState().setProjectPath(targets[0].path);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flowById = useMemo(() => {
    const m = new Map<string, Flow>();
    for (const f of flows) m.set(f.id, f);
    return m;
  }, [flows]);

  // Newest first, item-less batches dropped — see `ledgerBatches`. Both rules
  // are there for the same reason: with a roster of workers on it, this page is
  // a feed, and a feed has to be in one order and free of empty rows to be
  // readable at all. Parked batches are found through the runs bar's filter.
  const ledger = useMemo(() => ledgerBatches(s.orchestrations), [s.orchestrations]);

  // Worker shifts run on this engine but belong to the worker's desk and the
  // Today inbox, so they stay out of this list unless asked for. The one
  // exception is the batch someone linked here on purpose (a worker's
  // "Review & pick"): hiding that would leave them staring at nothing.
  const [showWorkerShifts, setShowWorkerShifts] = useState(false);
  const workerBatches = useMemo(() => ledger.filter(isWorkerBatch), [ledger]);
  const batches = useMemo(
    () =>
      showWorkerShifts
        ? ledger
        : ledger.filter((b) => !isWorkerBatch(b) || b.id === s.activeOrchestrationId),
    [ledger, showWorkerShifts, s.activeOrchestrationId],
  );
  const workerShifts = {
    batches: workerBatches,
    shown: showWorkerShifts,
    setShown: setShowWorkerShifts,
  };

  // The composer draft lives here rather than in the Ask pane: the idle
  // stage's empty state offers one-click starters too, and both need to write
  // into the same box.
  const [draft, setDraft] = useState('');
  const [aboutOpen, setAboutOpen] = useState(false);

  // Queue column width — defaults to a third of the bottom section, then the
  // user can drag the divider to resize (double-click resets). Measured once
  // after layout so it scales with the window instead of a fixed pixel guess.
  const bottomRef = useRef<HTMLDivElement>(null);
  const [queueWidth, setQueueWidth] = useState(560);
  const measuredQueueWidth = useRef(false);
  useLayoutEffect(() => {
    if (measuredQueueWidth.current) return;
    const w = bottomRef.current?.clientWidth ?? 0;
    if (w > 0) {
      measuredQueueWidth.current = true;
      setQueueWidth(Math.max(320, Math.min(900, Math.round(w / 3))));
    }
  }, []);

  const targetName = targets.find((t) => t.path === s.projectPath)?.name ?? null;

  /// Is there a batch being put together right now? See the file header for
  /// what each mode looks like.
  const composing = s.proposing || s.turns.length > 0 || s.candidates.length > 0;

  return (
    <div className="flex flex-col h-full min-h-0 bg-surface text-ink">
      {/* With nothing in the ledger the landing below owns both the lead
          line and the ask, so the header keeps only its title and the top bar
          stands down entirely. Two explanations and a composer above an empty
          screen was three things competing to be read first. */}
      <PageHeader targets={targets} onAbout={() => setAboutOpen(true)} />
      {(composing || batches.length > 0) && (
        <ProducerPane
          targets={targets}
          targetName={targetName}
          composing={composing}
          hasBatches={batches.length > 0}
          draft={draft}
          setDraft={setDraft}
        />
      )}
      {/* Same element in both modes, so the measured width below is the same
          either way — only what sits inside it changes. */}
      <div
        ref={bottomRef}
        className="flex-1 flex min-h-0 border-t"
        style={{ borderTopColor: 'var(--c-card-bg)' }}
      >
        {composing ? (
          <>
            {/* Decision surface (Map, left) and live surface (Queue, right)
                sit at eye level: candidates flow left→right as they launch, so
                you can keep triaging while runs progress instead of scrolling
                between them. The divider is a draggable resize handle. */}
            <MapPane flows={flows} flowById={flowById} />
            <ResizableDivider
              width={queueWidth}
              onChange={setQueueWidth}
              minWidth={320}
              maxWidth={900}
              side="right"
            />
            <QueuePane
              flowById={flowById}
              batches={batches}
              workerShifts={workerShifts}
              width={queueWidth}
            />
          </>
        ) : (
          <QueuePane
            flowById={flowById}
            batches={batches}
            workerShifts={workerShifts}
            draft={draft}
            setDraft={setDraft}
          />
        )}
      </div>
      {aboutOpen && (
        <AboutModal
          onClose={() => setAboutOpen(false)}
          onUseExample={(prompt) => {
            setDraft(prompt);
            setAboutOpen(false);
          }}
        />
      )}
    </div>
  );
}

/// What the Orchestrator is and what to ask it for, behind the header's About
/// button. Same shape as the Flows tab's About modal, and for the same reason:
/// the examples are the answer to "what do I even type here", and once you
/// have a few recent prompts of your own they are otherwise unreachable — the
/// quick-pick row under the composer shows your history instead, and the
/// first-run empty state is long gone.
///
/// Every example is a button, not a code sample. The question this panel
/// answers is "what can I ask for", and the shortest honest answer is to put
/// the ask in the box.
function AboutModal({
  onClose,
  onUseExample,
}: {
  onClose: () => void;
  onUseExample: (prompt: string) => void;
}) {
  const setDetailMode = useStore((s) => s.setDetailMode);
  /// Take the user to the thing the sentence is about. Clearing the open run
  /// matters: the Flows tab renders a run detail over the library when one is
  /// selected, so without this you'd land back on whatever you last opened
  /// instead of on the schedules.
  const openSchedules = () => {
    useFlowsStore.getState().setActiveRun(null);
    useFlowsStore.getState().setLibrarySegment('schedules');
    setDetailMode('flows');
    onClose();
  };
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={onClose}
    >
      <div
        className="bg-surface-elevated rounded-lg shadow-2xl border border-card-strong w-full max-w-[680px] max-h-[80vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-5 py-4 border-b border-card">
          <div className="text-lg font-semibold">About Batches</div>
          <button
            onClick={onClose}
            className="ml-auto text-xs text-ink-faint hover:text-ink px-2 py-1 rounded hover:bg-white/5"
          >
            ✕
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          <p className="text-sm text-ink-muted leading-relaxed m-0">
            Ask for a list of small jobs and it goes and finds them. The producer
            investigates with whatever tools and MCP servers you have connected — your
            tracker, your feedback tool, your error reporter — and comes back with asks
            small enough to hand to one agent each. You map them to flows and launch the
            lot; each one gets its own git worktree, so they run side by side without
            treading on each other.
          </p>
          <div>
            <div className="text-[11px] uppercase tracking-wider text-ink-faint font-bold mb-2">
              What to ask for
            </div>
            <div className="grid grid-cols-2 gap-2">
              {PRODUCER_EXAMPLES.map((ex) => (
                <button
                  key={ex.label}
                  onClick={() => onUseExample(ex.prompt)}
                  className="group text-left p-3 rounded-lg bg-card hover:bg-card-strong transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-[13px] text-ink">{ex.label}</span>
                    <span className="ml-auto text-[11px] text-accent opacity-0 group-hover:opacity-100 transition-opacity">
                      use →
                    </span>
                  </div>
                  <div className="text-xs text-ink-faint mt-0.5 leading-snug">{ex.blurb}</div>
                </button>
              ))}
            </div>
            <p className="text-xs text-ink-faint mt-2.5 m-0">
              These are examples, not an integration list — the producer uses whatever
              you have connected.
            </p>
          </div>
          <div>
            <div className="text-[11px] uppercase tracking-wider text-ink-faint font-bold mb-2">
              Worth knowing
            </div>
            <ul className="text-sm text-ink-muted leading-relaxed space-y-1.5 m-0 pl-4 list-disc">
              <li>
                Refine before you launch — “only the docs ones”, “drop anything touching
                auth”. The producer re-answers with the whole list.
              </li>
              <li>
                Nothing runs until you hit Launch, and you can untick individual asks
                first.
              </li>
              <li>
                <button
                  onClick={openSchedules}
                  className="text-accent hover:underline font-medium"
                >
                  A schedule
                </button>{' '}
                can run the producer for you on a timer. By default it parks what it
                finds for your approval; you can let it launch a capped number unattended
                instead.
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

/// Horizontal padding for the idle stage. Edge to edge by request: a centred
/// column left ~270px of dead gutter either side on a wide display, and the
/// window is already the measure the user chose by sizing it. The row grid
/// takes up the slack in its flow column rather than stranding the status
/// chip — see LedgerRow.
const IDLE_PAD = 'px-6';

/// The tab's page header. Present in both modes — it identifies the page, and
/// the page doesn't change when you start composing.
///
/// Deliberately the same idiom as the Flows tab (`text-2xl font-semibold`, one
/// row, actions pushed right): these are sibling tabs, and a page title that
/// changed size between them would read as two different apps. No tagline for
/// the same reason — Flows doesn't carry one, and a description you've read
/// once is decoration on every visit after that.
///
/// The target picker lives here rather than beside the composer because it
/// governs the whole page — the producer turn, the batch, and every run in the
/// ledger — not just the box it used to sit next to.
function PageHeader({
  targets,
  onAbout,
}: {
  targets: LaunchTarget[];
  onAbout: () => void;
}) {
  const projectPath = useOrchestratorStore((s) => s.projectPath);
  const setProjectPath = useOrchestratorStore((s) => s.setProjectPath);
  const resetDraft = useOrchestratorStore((s) => s.resetDraft);
  const unlaunched = useOrchestratorStore((s) => s.candidates.length);
  const hasDraft = useOrchestratorStore((s) => s.turns.length > 0 || s.candidates.length > 0);
  // Launched asks leave the candidate list, so whatever is left in it would
  // be lost.
  const newBatch = () => {
    if (
      unlaunched > 0 &&
      !window.confirm(
        `Start a new batch? ${unlaunched} ask${unlaunched === 1 ? '' : 's'} you haven't launched will be cleared.`,
      )
    ) {
      return;
    }
    resetDraft();
  };
  return (
    <header className={'flex-none flex items-center gap-3 pt-6 pb-6 ' + IDLE_PAD}>
      <div>
        <h1 className="text-2xl font-semibold text-ink m-0">Batches</h1>
        {/* The rung between Flows and Workers on the ladder this app climbs:
            chat → flows → orchestrator → workers. One line, under the title —
            mt-2 to match the 8px the Flows and Workers headers leave here. */}
        <div className="text-xs text-ink-muted mt-2">
          Ask once, pick from the list that comes back, and run the jobs side by side. Nothing
          runs until you launch it.
        </div>
      </div>
      <div className="flex-1" />
      {/* "About", not a "?" glyph: the Flows tab already spends this exact
          button on this exact job, and a second idiom for "explain this page"
          is a thing to learn twice. */}
      <button
        onClick={onAbout}
        className="text-xs text-ink-faint hover:text-ink hover:bg-white/5 px-2 py-1 rounded"
        title="What can I ask the producer for?"
      >
        About
      </button>
      {targets.length === 0 ? (
        <span className="text-xs text-ink-faint">No workspaces or projects</span>
      ) : (
        <PlacePicker
          value={projectPath ?? ''}
          onChange={(path) => setProjectPath(path || null)}
          label="Project or workspace everything on this page runs against"
          size="sm"
        />
      )}
      {/* Only while a batch is being put together. Otherwise the ask box is
          already on screen and focused, and this would do nothing. */}
      {hasDraft && (
        <button
          onClick={newBatch}
          className="rounded-md bg-accent-600 px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
          title="Clear this conversation and its asks to start a fresh batch"
        >
          ＋ New batch
        </button>
      )}
    </header>
  );
}

/// Small numbered step badge — makes ①②③ read as a connected sequence
/// rather than decorative glyphs.
function StepBadge({ n }: { n: number }) {
  return (
    <span className="inline-grid place-items-center w-[18px] h-[18px] rounded-full bg-accent-600/20 text-accent text-[11px] font-bold flex-none">
      {n}
    </span>
  );
}

// ============================ ① Producer =============================

/// Starter prompts spanning the common request sources. Clicking one drops it
/// in the composer to edit + send. Deliberately source-agnostic in spirit:
/// the producer uses whatever MCP/tools are connected, so these are examples,
/// not a fixed integration list.
/// How many recent prompts surface as quick-pick pills. We persist more (the
/// store caps at 30), but only the most-recent ones are worth one-click reach —
/// keeps the empty state from growing into a long scroll.
const RECENT_VISIBLE = 15;

const PRODUCER_EXAMPLES: Array<{ label: string; blurb: string; prompt: string }> = [
  {
    label: 'ProductBoard',
    blurb: 'Recent insights → small, self-contained asks',
    prompt:
      'Pull the recent ProductBoard insights and pick out the small, self-contained asks I could knock out individually.',
  },
  {
    label: 'GitHub issues',
    blurb: 'Open “good first issue” / “papercut” fixes',
    prompt:
      'List the open GitHub issues labeled "good first issue" or "papercut" and surface the ones that are a single, low-ambiguity fix.',
  },
  {
    label: 'Linear / Jira',
    blurb: 'Well-scoped tickets in the current cycle',
    prompt:
      'Look at my open Linear tickets in the current cycle and find the small, well-scoped ones that could each be done in one focused change.',
  },
  {
    label: 'Zendesk tickets',
    blurb: 'Recent bug tickets that map to one fix',
    prompt:
      'Scan recent Zendesk tickets tagged as bugs and pull out the small, reproducible ones that map to a single code fix.',
  },
  {
    label: 'Sentry errors',
    blurb: 'Top recurring errors that look contained',
    prompt:
      'Look at the top recurring Sentry errors from the last week and find the ones that look like a small, contained fix.',
  },
];

function ProducerPane({
  targets,
  targetName,
  composing,
  hasBatches,
  draft,
  setDraft,
}: {
  targets: LaunchTarget[];
  targetName: string | null;
  composing: boolean;
  /// Whether the ledger below has anything in it. When it doesn't, the tab's
  /// empty state lives down there and carries the starters — so this bar drops
  /// its own quick-pick row rather than showing them twice.
  hasBatches: boolean;
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
}) {
  const projectPath = useOrchestratorStore((s) => s.projectPath);
  const setProjectPath = useOrchestratorStore((s) => s.setProjectPath);
  const candidateCount = useOrchestratorStore((s) => s.candidates.length);
  const hasDraft = useOrchestratorStore((s) => s.turns.length > 0 || s.candidates.length > 0);
  const projectTargets = targets.filter((t) => t.kind === 'project');
  const workspaceTargets = targets.filter((t) => t.kind === 'workspace');
  const turns = useOrchestratorStore((s) => s.turns);
  const proposing = useOrchestratorStore((s) => s.proposing);
  const liveText = useOrchestratorStore((s) => s.liveText);
  const liveTools = useOrchestratorStore((s) => s.liveTools);
  const producerError = useOrchestratorStore((s) => s.producerError);
  const propose = useOrchestratorStore((s) => s.propose);

  const [collapsed, setCollapsed] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-collapse once the first candidate list lands — the producer has done
  // its job and the candidates below want the room. Re-expands on demand (to
  // refine) and is force-expanded while a turn streams so you see progress.
  const prevCount = useRef(0);
  useEffect(() => {
    if (prevCount.current === 0 && candidateCount > 0) setCollapsed(true);
    prevCount.current = candidateCount;
  }, [candidateCount]);
  const expanded = !collapsed || proposing;

  // Keep the latest content in view as it streams.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [turns.length, proposing, liveText, liveTools.length, expanded]);

  // The draft is cleared only once the producer has taken the ask. Cleared
  // up front, a refusal (no project picked) or a failed turn threw away what
  // was typed, leaving only the error to say it had ever been there.
  const send = () => {
    const text = draft.trim();
    if (!text || proposing) return;
    void propose(text).then((ok) => {
      if (ok) setDraft((cur) => (cur.trim() === text ? '' : cur));
    });
  };

  const composerInput = (
    <>
      <span className="text-ink-faint">▸</span>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            send();
          }
        }}
        placeholder={
          turns.length === 0
            ? 'Ask for a list of small asks…'
            : 'Refine — “only the docs ones”, “also check Zendesk papercuts”…'
        }
        className="flex-1 bg-transparent outline-none text-sm text-ink placeholder:text-ink-faint"
      />
      <button
        onClick={send}
        disabled={proposing || !draft.trim()}
        className="text-xs font-medium px-3 py-1 rounded-md bg-accent-600 text-white disabled:opacity-40"
      >
        {turns.length === 0 ? 'Send' : 'Refine'}
      </button>
    </>
  );

  // Idle: no transcript, no candidates, nothing to collapse. The Ask is a
  // launcher, not a landing page — one bar, and the room it used to take goes
  // to the ledger below. Typing here and hitting Send flips the tab straight
  // into composing mode, so nothing is more than one keystroke away.
  //
  // The generous `pb` is what separates the compose block from the ledger now
  // that the header below carries no fill of its own — whitespace doing the
  // job a background was doing.
  if (!composing) {
    return (
      <section className={'flex-none pb-8 ' + IDLE_PAD}>
        <h2 className="m-0 mb-3 text-[26px] leading-tight text-ink" style={LANDING_DISPLAY}>
          What needs doing?
        </h2>
        <AskBar draft={draft} setDraft={setDraft} />
        {hasBatches && <QuickPicks setDraft={setDraft} />}
      </section>
    );
  }

  return (
    <section className="flex flex-col flex-none min-h-0">
      {/* Header doubles as the collapse toggle once there's something to
          collapse. The chevron + summary make the collapsed state legible. */}
      <div className="flex items-center gap-2.5 px-4 py-2.5 flex-none">
        <button
          onClick={() => hasDraft && setCollapsed((c) => !c)}
          className={'flex items-center gap-2.5 min-w-0 ' + (hasDraft ? 'cursor-pointer' : 'cursor-default')}
          title={hasDraft ? (expanded ? 'Collapse' : 'Expand to refine') : undefined}
        >
          <StepBadge n={1} />
          <h2 className="text-[11px] uppercase tracking-wider text-ink font-bold m-0">Ask</h2>
          {!expanded && candidateCount > 0 ? (
            <span className="text-xs text-ink-faint truncate">
              {candidateCount} candidates{targetName ? ` · ${targetName}` : ''} — click to refine
            </span>
          ) : (
            <span className="text-xs text-ink-faint hidden sm:inline">
              a producer turn with your MCPs — returns a candidate list
            </span>
          )}
        </button>
      </div>
      {expanded && (
        <ProducerBody
          scrollRef={scrollRef}
          turns={turns}
          proposing={proposing}
          liveText={liveText}
          liveTools={liveTools}
          producerError={producerError}
          composerInput={composerInput}
        />
      )}
    </section>
  );
}

/// One ask on the left, the batch it becomes on the right — the whole tab in
/// eleven strokes.
function OrchestratorMark() {
  const ys = [10, 26, 42, 58];
  return (
    <svg width={LANDING_MARK_W} height={90} viewBox="0 0 226 68" fill="none" aria-hidden>
      <circle
        cx="16"
        cy="34"
        r="11"
        fill="color-mix(in srgb, var(--c-accent) 45%, transparent)"
        stroke="color-mix(in srgb, var(--c-accent) 70%, transparent)"
        strokeWidth="1.5"
      />
      {ys.map((y) => (
        <path
          key={y}
          d={`M30 34C 100 34, 110 ${y}, 178 ${y}`}
          stroke="color-mix(in srgb, var(--c-ink) 14%, transparent)"
          strokeWidth="2"
          strokeLinecap="round"
        />
      ))}
      {ys.map((y, i) => (
        <rect
          key={y}
          x="184"
          y={y - 5}
          width="28"
          height="10"
          rx="5"
          fill={
            i < 2
              ? 'color-mix(in srgb, #34d399 45%, transparent)'
              : 'color-mix(in srgb, #38bdf8 40%, transparent)'
          }
        />
      ))}
    </svg>
  );
}

/// The ask, as a control rather than a section.
///
/// On a tab with batches in it this sits at the top, where a launcher belongs.
/// On an empty tab it sits INSIDE the landing, under the sentence that says
/// what an ask is — because "Ask for a list of small asks…" above an empty
/// screen asks you to type before anything has told you what to type.
function AskBar({
  draft,
  setDraft,
}: {
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
}) {
  const proposing = useOrchestratorStore((s) => s.proposing);
  const propose = useOrchestratorStore((s) => s.propose);
  // The draft is cleared only once the producer has taken the ask. Cleared
  // up front, a refusal (no project picked) or a failed turn threw away what
  // was typed, leaving only the error to say it had ever been there.
  const send = () => {
    const text = draft.trim();
    if (!text || proposing) return;
    void propose(text).then((ok) => {
      if (ok) setDraft((cur) => (cur.trim() === text ? '' : cur));
    });
  };
  // A textarea, because what people paste here is a list: a single-line input
  // drops the line breaks and runs the tickets together. It grows with the
  // text, up to about eight lines.
  const boxRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft]);
  return (
    <div className="rounded-xl border border-card-strong bg-surface-elevated transition-colors focus-within:border-accent/60 flex items-end gap-3 py-2 pl-4 pr-2">
      <textarea
        ref={boxRef}
        autoFocus
        rows={1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          // Enter that picks an IME candidate is not a send.
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        aria-label="What needs doing?"
        placeholder="Paste a list of tickets, or describe what to look for…"
        className="block min-w-0 flex-1 resize-none self-center bg-transparent text-sm leading-relaxed text-ink outline-none placeholder:text-ink-faint"
      />
      <button
        onClick={send}
        disabled={proposing || !draft.trim()}
        className="flex-none rounded-md bg-accent-600 px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
      >
        Make the list
      </button>
    </div>
  );
}

/// The tab's empty state: what a batch IS, the terms of running one, a real
/// batch as a specimen, then the canned starters and the prompts you've run
/// before. It lives on the idle stage rather than under the Ask bar, because
/// it is only ever the right thing to show when there is nothing running to
/// show instead. Built from the shared landing vocabulary — see
/// components/onboarding/landing.
function ProducerEmptyState({
  draft,
  setDraft,
  workerShifts,
}: {
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  /// Hidden worker shifts are the usual reason this page is empty at all, so
  /// the landing says so under its own ask rather than above the whole card.
  workerShifts: WorkerShifts;
}) {
  const recentPrompts = useOrchestratorStore((s) => s.recentPrompts);
  const removeRecentPrompt = useOrchestratorStore((s) => s.removeRecentPrompt);
  return (
    <LandingPage gutter={false}>
      <LandingHero
        mark={<OrchestratorMark />}
        eyebrow="No batch running"
        title={
          <>
            One ask, fanned out
            <br />
            into a morning of work.
          </>
        }
        lead={
          <>
            Ask for something broad — &ldquo;the papercuts in this cycle&rdquo;, &ldquo;the
            errors that spiked this week&rdquo; — and the producer goes and looks, using the
            trackers, issues and MCP servers you have connected. It comes back with a list
            of small, self-contained asks with the evidence behind each one. Strike out
            what you disagree with, map the rest to a flow, and launch them together: a git
            worktree per ask, running in parallel, so an afternoon&apos;s worth of small
            work arrives as a stack of diffs instead of a stack of chats.
          </>
        }
        note={
          workerShifts.batches.length > 0 && <WorkerShiftsLine {...workerShifts} padClass="" />
        }
        actions={
          <div className="w-full max-w-[640px]">
            <AskBar draft={draft} setDraft={setDraft} />
          </div>
        }
      />

      {/* Above the terms, like the boards on Workers and Flows: what you
          would ask for comes before how the asking works. Each one fills the
          box in the hero rather than sending, so the ask is still yours to
          edit. */}
      <StarterGrid
        title="Ask for something like"
        aside="fills the box above — edit it before you send"
      >
        {PRODUCER_EXAMPLES.map((ex) => (
          <StarterCard
            key={ex.label}
            title={ex.label}
            body={ex.blurb}
            onClick={() => setDraft(ex.prompt)}
          />
        ))}
      </StarterGrid>

      {recentPrompts.length > 0 && (
        <div className="mt-5">
          <div className="px-1 text-[10px] uppercase tracking-[0.18em] text-ink-faint">
            Asked before
          </div>
          {/* Compact wrapping pills (not stacked rows) so the list stays a
              couple of rows tall no matter how many are stored — only the
              most-recent handful surface as quick-picks. */}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {recentPrompts.slice(0, RECENT_VISIBLE).map((rp) => (
              <span
                key={rp.text}
                className="group inline-flex max-w-[340px] items-center rounded-full border border-card bg-card/50 transition-colors hover:border-card-strong"
              >
                <button
                  onClick={() => setDraft(rp.text)}
                  className="min-w-0 truncate py-1 pl-3 pr-1.5 text-xs text-ink"
                  title={rp.text}
                >
                  {rp.text}
                </button>
                <button
                  onClick={() => void removeRecentPrompt(rp.text)}
                  className="flex-none py-1 pl-0.5 pr-2.5 text-ink-faint opacity-0 transition-opacity hover:text-ink group-hover:opacity-100"
                  title="Remove from recent"
                  aria-label="Remove from recent"
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      <LandingColumns wide>
        <Terms title="How a batch works" items={PRODUCER_TERMS} />
        <Specimen
          label="Tuesday's batch"
          aside="one ask, six proposals, four launched"
          tint="var(--c-accent)"
          footnote="Each launched item is an ordinary flow run with its own worktree and diff, so a batch you leave running is six branches waiting for review rather than six chats to re-read."
        >
          <div className="px-4 py-2.5 text-[11.5px] text-ink-muted">
            <span className="text-ink-faint">you asked · </span>
            “Pull this cycle's papercut tickets and find the ones that are a single fix.”
          </div>
          {PRODUCER_SPECIMEN.map((item) => (
            <SpecimenRow
              key={item.ask}
              tint={item.tint}
              title={item.ask}
              titleClass="w-44"
              detail={item.state}
            />
          ))}
        </Specimen>
      </LandingColumns>

    </LandingPage>
  );
}

/// The terms of a batch. Deliberately led by the two that answer "what stops
/// this running away from me" — a fan-out is the feature people are most
/// wary of handing a model.
const PRODUCER_TERMS = [
  {
    label: 'The ask',
    value:
      'One sentence in your words. The producer reads your connected tools to answer it — it is an investigation, not a search.',
  },
  {
    label: 'The proposals',
    value:
      'A list of small, self-contained asks, each with the evidence behind it. Edit them, drop the ones you disagree with, keep the rest.',
  },
  {
    label: 'The launch',
    value:
      'Every kept ask becomes a flow run. One git worktree each so they cannot tread on one another, or one at a time in your working tree.',
  },
  {
    label: 'The review',
    value:
      'They come back as diffs on branches. Read them in your own time; nothing merges itself.',
  },
];

/// One real batch, in the states you meet it in — including the one that was
/// thrown away, because a proposal you reject is the feature working.
const PRODUCER_SPECIMEN: { ask: string; state: string; tint: string }[] = [
  { ask: 'Empty state on Reports', state: 'launched · diff ready', tint: '#34d399' },
  { ask: 'Timeout copy is wrong', state: 'launched · diff ready', tint: '#34d399' },
  { ask: 'Retry the failed upload', state: 'running · 4m in', tint: '#38bdf8' },
  { ask: 'Sort order on the grid', state: 'running · 2m in', tint: '#38bdf8' },
  { ask: 'Rewrite the auth module', state: 'you struck this one out', tint: '' },
];

/// Starters under the idle ask box: the canned examples as chips, and what you
/// have asked before in a menu. The history used to be the chips, cut to one
/// line each, and asks that open with the same words were indistinguishable.
function QuickPicks({ setDraft }: { setDraft: (v: string) => void }) {
  const recentPrompts = useOrchestratorStore((s) => s.recentPrompts);
  const removeRecentPrompt = useOrchestratorStore((s) => s.removeRecentPrompt);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      <span className="mr-1 text-xs text-ink-muted">Start from</span>
      {PRODUCER_EXAMPLES.map((ex) => (
        <button
          key={ex.label}
          onClick={() => setDraft(ex.prompt)}
          title={ex.prompt}
          className="flex-none rounded-full border border-card-strong px-3 py-1 text-xs text-ink-muted transition-colors hover:bg-card-strong hover:text-ink"
        >
          {ex.label}
        </button>
      ))}
      {recentPrompts.length > 0 && (
        <div className="relative">
          <button
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="rounded-full px-3 py-1 text-xs text-accent transition-colors hover:bg-card-strong"
          >
            Something you asked before ▾
          </button>
          {open && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
              <div className="absolute right-0 top-full z-40 mt-1.5 max-h-[360px] w-[440px] max-w-[80vw] overflow-y-auto rounded-xl border border-card-strong bg-surface-elevated p-1.5 shadow-2xl">
                {recentPrompts.slice(0, RECENT_VISIBLE).map((rp) => (
                  <div key={rp.text} className="group flex items-start rounded-lg hover:bg-card-strong">
                    <button
                      onClick={() => {
                        setDraft(rp.text);
                        setOpen(false);
                      }}
                      title={rp.text}
                      className="min-w-0 flex-1 px-2.5 py-2 text-left"
                    >
                      <span className="line-clamp-3 text-xs leading-relaxed text-ink">{rp.text}</span>
                      <span className="mt-0.5 block text-[11px] text-ink-muted">
                        {relativeTime(rp.lastUsedAt)}
                      </span>
                    </button>
                    <button
                      onClick={() => void removeRecentPrompt(rp.text)}
                      className="flex-none px-2.5 py-2 text-xs text-ink-faint opacity-0 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
                      title="Remove from recent"
                      aria-label="Remove from recent"
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/// The expandable body of the Ask pane (transcript + composer), split out so
/// the collapsed header stays cheap and the JSX stays readable.
function ProducerBody({
  scrollRef,
  turns,
  proposing,
  liveText,
  liveTools,
  producerError,
  composerInput,
}: {
  scrollRef: React.RefObject<HTMLDivElement>;
  turns: ProducerTurn[];
  proposing: boolean;
  liveText: string;
  liveTools: string[];
  producerError: string | null;
  composerInput: React.ReactNode;
}) {
  return (
    <>
      <div ref={scrollRef} className="overflow-y-auto px-4 pb-2 max-h-[40vh]">
        {turns.map((t, i) => (
          <Turn key={i} role={t.role} text={t.text} />
        ))}
        {proposing && <LiveProducerTurn text={liveText} tools={liveTools} />}
        {producerError && (
          <div className="text-sm text-red-400 my-2 max-w-2xl">{producerError}</div>
        )}
      </div>

      <div className="px-4 pb-3 pt-1">
        <div className="flex items-center gap-2 w-full rounded-lg bg-card-strong px-3 py-2 focus-within:bg-surface-elevated transition-colors">
          {composerInput}
        </div>
      </div>
    </>
  );
}

/// The in-flight producer turn, streamed live like the chat — an assistant
/// avatar + a bubble showing the tools it's invoking and the prose as it
/// arrives, so the user can see the investigation instead of a blank spinner.
function LiveProducerTurn({ text, tools }: { text: string; tools: string[] }) {
  const latestTool = tools[tools.length - 1];
  return (
    <div className="flex gap-2.5 my-2.5">
      <div
        className="w-6 h-6 rounded-md grid place-items-center text-xs font-bold flex-none bg-backend-claude/20"
        style={{ color: 'var(--c-backend-claude)' }}
      >
        ◈
      </div>
      <div className="relative min-w-0 flex-1 rounded-xl bg-card pl-4 pr-3.5 py-2.5 overflow-hidden">
        <span
          className="absolute left-0 top-0 bottom-0 w-[2px]"
          style={{ background: 'var(--c-backend-claude)' }}
        />
        <div className="flex items-center gap-2 text-xs text-ink-muted mb-1.5">
          <Spinner />
          <span className="font-medium">
            {latestTool ? `calling ${prettyTool(latestTool)}…` : 'investigating…'}
          </span>
          {tools.length > 1 && <span className="text-ink-faint">· {tools.length} tool calls</span>}
        </div>
        {tools.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {dedupeTools(tools).map((t, i) => (
              <span
                key={i}
                className="text-[11px] font-mono px-1.5 py-px rounded border"
                style={{
                  color: 'var(--c-backend-gemini)',
                  borderColor: 'var(--c-card-border)',
                  background: 'var(--c-card-bg)',
                }}
              >
                {prettyTool(t.name)}
                {t.count > 1 ? ` ×${t.count}` : ''}
              </span>
            ))}
          </div>
        )}
        {text && <Markdown source={text} />}
      </div>
    </div>
  );
}

/// Collapse an MCP tool id to something readable: `mcp__productboard__list`
/// → `productboard·list`; a bare `Bash` stays `Bash`.
function prettyTool(name: string): string {
  const m = name.match(/^mcp__([^_]+)__(.+)$/);
  if (m) return `${m[1]}·${m[2]}`;
  return name;
}

/// Roll a flat tool-call list into ordered unique entries with counts so the
/// chip strip stays compact when a tool is hit repeatedly (paging a source).
function dedupeTools(tools: string[]): Array<{ name: string; count: number }> {
  const out: Array<{ name: string; count: number }> = [];
  const idx = new Map<string, number>();
  for (const t of tools) {
    const at = idx.get(t);
    if (at === undefined) {
      idx.set(t, out.length);
      out.push({ name: t, count: 1 });
    } else {
      out[at].count++;
    }
  }
  return out;
}

function Turn({ role, text }: { role: 'user' | 'assistant'; text: string }) {
  // Strip the machine-readable <candidates> block from the assistant's
  // shown prose — the parsed candidates render as rows in pane ②, so echoing
  // the raw JSON here would be noise.
  const shown =
    role === 'assistant' ? text.replace(/<candidates>[\s\S]*?<\/candidates>/i, '').trim() : text;
  return (
    <div className="flex gap-2.5 my-2.5">
      <div
        className={
          'w-6 h-6 rounded-md grid place-items-center text-xs font-bold flex-none ' +
          (role === 'user' ? 'bg-surface-elevated text-ink-muted' : 'bg-backend-claude/20')
        }
        style={role === 'assistant' ? { color: 'var(--c-backend-claude)' } : undefined}
      >
        {role === 'user' ? 'You' : '◈'}
      </div>
      {role === 'assistant' ? (
        // Full-width, markdown-rendered like the chat — the producer's
        // summary is real prose (headings, lists, code) and deserves the
        // same treatment as an assistant message in a conversation: a soft
        // card with a left accent rail, no hard border.
        <div className="relative min-w-0 flex-1 rounded-xl bg-card pl-4 pr-3.5 py-2.5 text-ink overflow-hidden">
          <span
            className="absolute left-0 top-0 bottom-0 w-[2px]"
            style={{ background: 'var(--c-backend-claude)' }}
          />
          {shown ? (
            <Markdown source={shown} />
          ) : (
            <span className="text-ink-faint text-sm">(no summary)</span>
          )}
        </div>
      ) : (
        <div className="min-w-0 flex-1 text-sm text-ink pt-0.5 whitespace-pre-wrap">{shown}</div>
      )}
    </div>
  );
}

// ============================ ② Map ==================================

function MapPane({
  flows,
  flowById,
}: {
  flows: Flow[];
  flowById: Map<string, Flow>;
}) {
  const candidates = useOrchestratorStore((s) => s.candidates);
  const itemConfig = useOrchestratorStore((s) => s.itemConfig);
  const defaultFlowId = useOrchestratorStore((s) => s.defaultFlowId);
  const defaultBaseBranch = useOrchestratorStore((s) => s.defaultBaseBranch);
  const runIn = useOrchestratorStore((s) => s.runIn);
  const setRunIn = useOrchestratorStore((s) => s.setRunIn);
  const setDefaultFlow = useOrchestratorStore((s) => s.setDefaultFlow);
  const setDefaultBaseBranch = useOrchestratorStore((s) => s.setDefaultBaseBranch);
  const selectAll = useOrchestratorStore((s) => s.selectAll);
  const setFlowForSelected = useOrchestratorStore((s) => s.setFlowForSelected);

  const selectedCount = candidates.filter((c) => itemConfig[c.id]?.selected).length;

  return (
    <section className="flex flex-col min-h-0 flex-1">
      <PaneHead step={2} title="Map each ask → a flow">
        <div className="flex items-center gap-3 text-xs">
          <span className="text-ink-muted">
            <b className="text-ink">{selectedCount}</b> of {candidates.length} selected
          </span>
          <button className="text-accent font-medium" onClick={() => selectAll(true)}>
            Select all
          </button>
          <button className="text-accent font-medium" onClick={() => selectAll(false)}>
            None
          </button>
        </div>
      </PaneHead>

      <div className="flex-1 overflow-y-auto px-4 pb-3 min-h-0">
        {candidates.length === 0 ? (
          <div className="h-full min-h-[140px] grid place-items-center text-center">
            <div className="text-sm text-ink-faint max-w-xs">
              Candidates you map to flows will appear here.
              <br />
              Ask the producer above to get a list.
            </div>
          </div>
        ) : (
          <>
            {/* batch default — set once, every row inherits unless overridden */}
            <div className="flex items-center gap-3 flex-wrap px-3 py-2.5 my-2 rounded-lg bg-card">
              <span className="font-medium text-sm text-ink-muted">Default flow</span>
              <FlowSelect
                flows={flows}
                value={defaultFlowId}
                onChange={(id) => setDefaultFlow(id)}
                placeholder="Pick a flow…"
              />
              {/* Where the whole batch works. Same idiom as a single flow
                  launch, but batch-wide — mixing the two inside one batch
                  would just be a confusing way to serialize half of it. */}
              <div className="inline-flex p-0.5 rounded-lg bg-card-strong">
                <SegmentButton
                  active={runIn === 'cwd'}
                  onClick={() => setRunIn('cwd')}
                  title="Run every ask in the project's own working tree, one at a time"
                >
                  main tree
                </SegmentButton>
                <SegmentButton
                  active={runIn === 'worktree'}
                  onClick={() => setRunIn('worktree')}
                  title="Give each ask its own fresh worktree so they can run in parallel"
                >
                  worktree each
                </SegmentButton>
                <SegmentButton
                  active={runIn === 'shared'}
                  onClick={() => setRunIn('shared')}
                  title="Fork one worktree for the whole batch and run every ask in it, one at a time — each builds on the last, and you review one branch"
                >
                  one worktree
                </SegmentButton>
              </div>
              {/* Nothing forks from a base branch in the main tree — the runs
                  use whatever it already has checked out. */}
              {runIn !== 'cwd' && (
                <>
                  <span className="font-medium text-sm text-ink-muted ml-1">Base</span>
                  <input
                    value={defaultBaseBranch}
                    onChange={(e) => setDefaultBaseBranch(e.target.value)}
                    placeholder="(repo default)"
                    className="text-xs font-mono bg-card-strong rounded-md px-2 py-1.5 text-ink w-32 border-0 outline-none"
                  />
                </>
              )}
              <div className="flex-1" />
              <button
                className="text-xs text-accent font-medium disabled:opacity-40"
                disabled={!defaultFlowId || selectedCount === 0}
                onClick={() => defaultFlowId && setFlowForSelected(defaultFlowId)}
                title="Reset every selected row to the default flow"
              >
                Apply default to selected
              </button>
            </div>

            {/* Soft separated cards (the app's participant/chat idiom): a
                subtle fill + left accent rail, gaps between — no hard borders. */}
            <div className="space-y-1.5">
              {candidates.map((c) => (
                <CandidateRow key={c.id} candidateId={c.id} flows={flows} flowById={flowById} />
              ))}
            </div>
          </>
        )}
      </div>

      {/* Launch controls live at the foot of the decision column — they act
          on the selection above. */}
      {candidates.length > 0 && <LaunchFooter />}
    </section>
  );
}

/// Concurrency cap + PR toggle + Launch. Footer of the Map column.
function LaunchFooter() {
  const candidates = useOrchestratorStore((s) => s.candidates);
  const itemConfig = useOrchestratorStore((s) => s.itemConfig);
  const maxConcurrent = useOrchestratorStore((s) => s.maxConcurrent);
  const setMaxConcurrent = useOrchestratorStore((s) => s.setMaxConcurrent);
  const runIn = useOrchestratorStore((s) => s.runIn);
  const openPr = useOrchestratorStore((s) => s.openPrOnFinish);
  const setOpenPr = useOrchestratorStore((s) => s.setOpenPrOnFinish);
  const startBatch = useOrchestratorStore((s) => s.startBatch);

  // One working tree can't host two agents editing the same files, so a
  // main-tree or one-worktree batch drains strictly one at a time. Show that
  // as a fact rather than a stepper the user can move but main will overrule.
  const serialized = runIn !== 'worktree';

  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const readyCount = candidates.filter((c) => itemConfig[c.id]?.selected).length;

  const launch = async () => {
    setLaunching(true);
    setLaunchError(null);
    const title = candidates[0]?.title ? `Batch · ${readyCount} asks` : 'Batch';
    const res = await startBatch(title);
    setLaunching(false);
    if (!res.ok) setLaunchError(res.error ?? 'Launch failed.');
  };

  return (
    <div className="flex-none px-4 py-2.5 bg-surface-muted/40 flex items-center gap-3 flex-wrap">
      {serialized ? (
        <span
          className="text-xs text-ink-faint"
          title="Every ask runs in the same working tree, so they can't overlap — the queue runs them one after another."
        >
          Running <b className="text-ink">one at a time</b>{' '}
          {runIn === 'cwd' ? 'in the main tree' : 'in one worktree'}
        </span>
      ) : (
        <div className="flex items-center gap-2">
          <span className="text-xs text-ink-faint">Run at most</span>
          <div className="flex items-center bg-card-strong rounded-md overflow-hidden">
            <button
              className="w-6 h-6 text-ink hover:bg-card-border"
              onClick={() => setMaxConcurrent(maxConcurrent - 1)}
            >
              −
            </button>
            <span className="w-7 text-center text-sm font-semibold">{maxConcurrent}</span>
            <button
              className="w-6 h-6 text-ink hover:bg-card-border"
              onClick={() => setMaxConcurrent(maxConcurrent + 1)}
            >
              +
            </button>
          </div>
          <span className="text-xs text-ink-faint">at a time</span>
        </div>
      )}
      {/* A one-worktree batch is one branch: each ask commits to it, and you
          review and merge (or open a PR for) the lot from any of its runs. */}
      {runIn !== 'shared' && (
        <label className="text-xs text-ink-faint flex items-center gap-1.5">
          <input type="checkbox" checked={openPr} onChange={(e) => setOpenPr(e.target.checked)} />
          open a PR when each finishes
        </label>
      )}
      <div className="flex-1" />
      {launchError && <span className="text-xs text-red-400">{launchError}</span>}
      <button
        onClick={launch}
        disabled={launching || readyCount === 0}
        className="text-sm font-semibold px-4 py-1.5 rounded-lg bg-accent-600 text-white disabled:opacity-40"
      >
        {launching ? 'Launching…' : `Launch ${readyCount} flow${readyCount === 1 ? '' : 's'} ▸`}
      </button>
    </div>
  );
}

function CandidateRow({
  candidateId,
  flows,
  flowById,
}: {
  candidateId: string;
  flows: Flow[];
  flowById: Map<string, Flow>;
}) {
  const candidate = useOrchestratorStore((s) => s.candidates.find((c) => c.id === candidateId))!;
  const cfg = useOrchestratorStore((s) => s.itemConfig[candidateId]);
  const defaultFlowId = useOrchestratorStore((s) => s.defaultFlowId);
  const toggle = useOrchestratorStore((s) => s.toggleCandidate);
  const setCandidateFlow = useOrchestratorStore((s) => s.setCandidateFlow);
  const effectiveFlowId = useOrchestratorStore((s) => s.effectiveFlowId);

  const selected = !!cfg?.selected;
  const resolvedFlowId = effectiveFlowId(candidateId);
  const resolvedFlow = resolvedFlowId ? flowById.get(resolvedFlowId) : undefined;
  // A row is "overriding" when it has an explicit per-item flow that differs
  // from the batch default — that's the row the user deliberately changed.
  const overriding = !!cfg?.flowId && cfg.flowId !== defaultFlowId;

  const railColor = backendColor(resolvedFlow?.participants?.[0]?.backend);

  return (
    <div
      className={
        'relative grid items-center gap-3 rounded-lg px-3.5 py-2.5 transition-colors ' +
        (selected ? 'bg-card hover:bg-card-strong' : 'bg-card/40 opacity-60 hover:opacity-90')
      }
      style={{ gridTemplateColumns: '18px 1fr auto' }}
    >
      {/* left accent rail — the resolved flow's backend tint, like the
          participant cards. Quiet when the row is deselected. */}
      <span
        className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full"
        style={{ background: selected && resolvedFlow ? railColor : 'var(--c-card-border)' }}
      />
      <button
        onClick={() => toggle(candidateId)}
        className={
          'w-[18px] h-[18px] rounded grid place-items-center text-[11px] text-white border ' +
          (selected ? 'bg-accent-600 border-accent-600' : 'border-card-border-strong')
        }
      >
        {selected ? '✓' : ''}
      </button>

      <div className="min-w-0" title={candidate.note || candidate.prompt}>
        <div className="flex items-baseline gap-2">
          <span className="font-medium text-[13px] text-ink truncate">{candidate.title}</span>
          {candidate.size && (
            <span
              className={
                'text-[10px] rounded-full px-1.5 font-semibold flex-none ' +
                (candidate.size === 'small'
                  ? 'text-green-400/90 bg-green-400/10'
                  : 'text-amber-400/90 bg-amber-400/10')
              }
            >
              {candidate.size}
            </span>
          )}
        </div>
        <div className="text-xs text-ink-faint truncate mt-0.5">{candidate.prompt}</div>
      </div>

      <div className="flex items-center gap-2">
        <FlowSelect
          flows={flows}
          value={resolvedFlowId}
          onChange={(id) => setCandidateFlow(candidateId, id)}
          placeholder="— none —"
          dim={!selected}
        />
        {/* Only call out a deliberate override; the common "default" case
            stays quiet rather than tagging every row. */}
        {overriding ? (
          <span className="text-[9.5px] uppercase tracking-wide font-bold px-1.5 py-0.5 rounded text-accent bg-accent/10">
            override
          </span>
        ) : (
          <span className="w-[52px]" />
        )}
      </div>
    </div>
  );
}

function FlowSelect({
  flows,
  value,
  onChange,
  placeholder,
  dim,
}: {
  flows: Flow[];
  value: string | null;
  onChange: (id: string | null) => void;
  placeholder: string;
  dim?: boolean;
}) {
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className={
        'text-xs bg-card-strong rounded-md px-2 py-1.5 text-ink min-w-[170px] border-0 outline-none focus:bg-surface-elevated ' +
        (dim ? 'opacity-60' : '')
      }
    >
      <option value="">{placeholder}</option>
      {flows.map((f) => (
        <option key={f.id} value={f.id}>
          {f.name}
        </option>
      ))}
    </select>
  );
}

// ============================ ③ Queue (live ledger) ==================

function QueuePane({
  flowById,
  batches,
  workerShifts,
  width,
  draft,
  setDraft,
}: {
  flowById: Map<string, Flow>;
  batches: Orchestration[];
  workerShifts: WorkerShifts;
  /// Fixed column width while composing. Omitted on the idle stage, where the
  /// ledger is the whole screen.
  width?: number;
  /// Only passed on the idle stage, where the empty state doubles as the
  /// tab's front door — and, with nothing in the ledger, owns the ask itself.
  setDraft?: React.Dispatch<React.SetStateAction<string>>;
  draft?: string;
}) {
  const full = width === undefined;
  const [filter, setFilter] = useState<RunFilter>(null);
  // The Workers sidebar sets this before switching tabs; without a scroll the
  // user lands on a page of batches and has to hunt for the one they clicked.
  const activeId = useOrchestratorStore((s) => s.activeOrchestrationId);
  // `batches` is empty both before the ledger loads and when there genuinely
  // are none, and the landing below is the answer to only the second. Without
  // this the whole front door paints and is torn away again a frame later.
  const loaded = useOrchestratorStore((s) => s.loaded);
  const layout = useOrchestratorStore((s) => s.layout);
  const board = full && layout === 'board';
  const now = useMinuteNow(batches.some((b) => b.items.some((i) => i.status === 'running')));
  // What you folded or opened yourself; anything else goes by its age.
  const [foldChoice, setFoldChoice] = useState<Record<string, boolean>>({});
  const isFolded = (b: Orchestration) =>
    foldChoice[b.id] ?? (!filter && b.id !== activeId && isOldNews(b, now));
  const activeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [activeId, board]);
  const tally = tallyOf(batches);
  const finished = batches.filter((b) => b.completedAt);
  // The empty ledger's landing carries the worker-shifts line itself.
  const landing = full && !!setDraft && loaded && batches.length === 0;

  // A batch awaiting approval is an obligation, not a list entry — it renders
  // whole, filter or no filter, or a "10 done" view would quietly bury a
  // parked proposal that is waiting on a decision.
  const visible = filter
    ? batches.filter(
        (b) =>
          isOrchestrationAwaitingApproval(b) || b.items.some((i) => matchesFilter(i, filter)),
      )
    : batches;

  const clearFinished = () => {
    for (const b of finished) void window.overcli.invoke('orchestrator:delete', { id: b.id });
  };

  return (
    <section
      style={full ? undefined : { width }}
      className={
        // min-w-0: a folded batch's one long line must truncate, not widen the
        // page and push every row's action off the right edge.
        'flex flex-col min-h-0 ' + (full ? 'flex-1 min-w-0' : 'flex-none bg-surface-muted/40')
      }
    >
      {/* Lives outside the scroll container, so it stays put without
          `sticky`. */}
      {full && batches.length > 0 && (
        <RunsBar
          batches={batches}
          tally={tally}
          filter={filter}
          setFilter={setFilter}
          finishedCount={finished.length}
          onClearFinished={clearFinished}
        />
      )}
      <div className="flex flex-col min-h-0 flex-1">
        {!full && (
          <PaneHead step={3} title="Flow runs">
            <Tally {...tally} />
          </PaneHead>
        )}
        {!landing && (
          <WorkerShiftsLine
            {...workerShifts}
            padClass={(full ? IDLE_PAD : 'px-4') + ' py-2'}
          />
        )}
        <div
          className={
            'flex-1 overflow-y-auto pb-3 min-h-0 ' +
            // No top padding when the landing is what's below: the header
            // above it already left the 24px every tab leaves.
            (full ? `${batches.length === 0 ? '' : 'pt-3 '}${IDLE_PAD}` : 'px-4')
          }
        >
          {batches.length === 0 && !loaded ? null : batches.length === 0 ? (
            full && setDraft ? (
              <ProducerEmptyState
                draft={draft ?? ''}
                setDraft={setDraft}
                workerShifts={workerShifts}
              />
            ) : (
              <div className="text-sm text-ink-faint mt-3">
                Nothing launched yet. Map asks on the left and hit Launch — they'll
                appear here as they run.
              </div>
            )
          ) : (
            <div className="pb-6">
              {/* On the board, a batch waiting for approval still shows its
                  proposals here: they are decided together, not card by card. */}
              {(board ? visible.filter(isOrchestrationAwaitingApproval) : visible).map((b, i, list) => (
                <div
                  key={b.id}
                  // Folded batches sit together as a list; open ones get air.
                  style={{
                    marginTop: i === 0 ? 0 : isFolded(b) && isFolded(list[i - 1]) ? 6 : full ? 36 : 24,
                  }}
                  ref={b.id === activeId ? activeRef : undefined}
                  className={
                    b.id === activeId
                      ? 'rounded-lg ring-1 ring-violet-400/40 ring-offset-4 ring-offset-surface'
                      : undefined
                  }
                >
                  <BatchLedger
                    batch={b}
                    flowById={flowById}
                    roomy={full}
                    folded={isFolded(b)}
                    onFold={(v) => setFoldChoice((c) => ({ ...c, [b.id]: v }))}
                    now={now}
                    filter={isOrchestrationAwaitingApproval(b) ? null : filter}
                    proposalsOnly={board}
                  />
                </div>
              ))}
              {board && (
                <BatchBoard
                  batches={batches}
                  flowById={flowById}
                  filter={filter}
                  now={now}
                  spaced={visible.some(isOrchestrationAwaitingApproval)}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function BatchLedger({
  batch,
  flowById,
  filter,
  roomy,
  folded,
  onFold,
  now,
  proposalsOnly,
}: {
  batch: Orchestration;
  flowById: Map<string, Flow>;
  /// The idle stage: room for the ask beside its items, not above them.
  roomy: boolean;
  /// One line, opened by clicking it.
  folded: boolean;
  onFold: (folded: boolean) => void;
  now: number;
  /// The board shows the rest of the items, so only the parked ones render.
  proposalsOnly?: boolean;
  /// Narrows which rows render. The head's counts stay whole either way —
  /// "2/3 done" has to mean the batch, not the slice you're looking at.
  filter?: RunFilter;
}) {
  const abort = (id: string) => void window.overcli.invoke('orchestrator:abort', { id });
  const del = (id: string) => void window.overcli.invoke('orchestrator:delete', { id });
  const openSheet = useStore((s) => s.openSheet);
  // A one-worktree batch is one branch: review it from the FIRST run in the
  // current worktree. A run's diff starts no earlier than the commit it
  // started on, so only the first one's covers every item's work — a later
  // run's shows just its own. (Its worktree is matched because a batch whose
  // worktree went away mid-way forked a new one for the items after.)
  const sharedBranch = batch.runIn === 'shared' ? batch.adoptWorktrees?.branch : undefined;
  const sharedPath = batch.adoptWorktrees?.repos[0]?.worktreePath;
  const runs = useFlowsStore((s) => s.runs);
  const reviewRunId = sharedBranch
    ? batch.items
        .filter((i) => i.runId && runs[i.runId])
        .map((i) => runs[i.runId!])
        .filter(
          (r) =>
            r.worktreePath === sharedPath ||
            r.workspaceWorktrees?.some((w) => w.worktreePath === sharedPath),
        )
        .sort((a, b) => a.createdAt - b.createdAt)[0]?.id
    : undefined;
  const retryAll = (id: string) => void window.overcli.invoke('orchestrator:retry', { id });

  const headline = batchHeadline(batch);
  const oneFlowId = sharedFlowId(batch);
  const oneFlow = oneFlowId ? flowById.get(oneFlowId) : undefined;
  const done = batch.items.filter((i) => i.status === 'done').length;
  const retryable = batch.items.filter(
    (i) => i.status === 'failed' || i.status === 'cancelled',
  ).length;
  const active = !batch.completedAt;
  const awaiting = isOrchestrationAwaitingApproval(batch);

  // Which parked items the user has kept. Local, not persisted: it's a
  // decision in progress, and it's resolved the moment they hit Approve.
  const [declined, setDeclined] = useState<Set<string>>(() => new Set());
  const [approving, setApproving] = useState(false);
  // Which item's details are open. Index into `batch.items`, so ←/→ in the
  // modal can walk the batch without re-deriving the list.
  const [detailIndex, setDetailIndex] = useState<number | null>(null);
  const detailRequestId = useOrchestratorStore((s) => s.detailRequestId);
  const clearDetailRequest = useOrchestratorStore((s) => s.clearOrchestrationDetailRequest);

  // Someone arrived here already knowing which proposal they meant (a
  // worker's "Review & pick"). Open its first parked ask and consume the
  // request, so a later re-render doesn't reopen what they closed.
  useEffect(() => {
    if (detailRequestId !== batch.id) return;
    const i = batch.items.findIndex((it) => it.status === 'proposed');
    setDetailIndex(i >= 0 ? i : 0);
    clearDetailRequest();
  }, [detailRequestId, batch.id, batch.items, clearDetailRequest]);
  const proposed = batch.items.filter((i) => i.status === 'proposed');
  const keeping = proposed.filter((i) => !declined.has(i.candidate.id));
  // A schedule with `autoApprove` set launches its first N and parks the
  // overflow, so a batch can be half-running and half-waiting. The banner has
  // to say so — "Nothing has run yet" would be a lie, and "Discard all" would
  // read as "drop these proposals" while actually killing live worktrees.
  const alreadyLaunched = batch.items.length - proposed.length;

  async function approve(): Promise<void> {
    if (approving) return;
    setApproving(true);
    try {
      await window.overcli.invoke('orchestrator:approveBatch', {
        id: batch.id,
        approve: keeping.map((i) => ({ candidateId: i.candidate.id })),
      });
    } finally {
      setApproving(false);
    }
  }

  const toggleKeep = (candidateId: string) =>
    setDeclined((prev) => {
      const next = new Set(prev);
      if (next.has(candidateId)) next.delete(candidateId);
      else next.add(candidateId);
      return next;
    });

  /// Decline every parked item without touching the ones already in flight.
  /// An empty approve list cancels exactly the `proposed` items, which is what
  /// `abort` cannot do — it takes the running children down with them.
  async function discardParked(): Promise<void> {
    if (approving) return;
    setApproving(true);
    try {
      await window.overcli.invoke('orchestrator:approveBatch', { id: batch.id, approve: [] });
    } finally {
      setApproving(false);
    }
  }

  const fullAsk = batch.producer && headline !== batch.title ? batch.producer.prompt : headline;
  const progress =
    done === batch.items.length ? `All ${done} done` : `${done} of ${batch.items.length} done`;

  if (folded && detailIndex === null) {
    const tickets = batchTickets(batch);
    return (
      <button
        onClick={() => onFold(false)}
        aria-expanded={false}
        title={fullAsk}
        className="flex w-full items-center gap-3 rounded-lg border border-card-strong bg-card px-4 py-2 text-left text-xs text-ink-muted transition-colors hover:bg-card-strong"
      >
        <span aria-hidden>▸</span>
        {/* Tickets first: typed asks tend to open with the same words. */}
        {tickets && <span className="flex-none text-[13px] text-ink">{tickets}</span>}
        <span className={'min-w-0 flex-1 truncate ' + (tickets ? '' : 'text-[13px] text-ink')}>
          {headline}
        </span>
        <span className="flex-none">{progress}</span>
        <span className="w-16 flex-none text-right">{relativeTime(batch.createdAt, now)}</span>
      </button>
    );
  }

  // The ask on the left, what it became on the right: the shape of a batch.
  // Stacked where there is no room for both.
  return (
    <div
      className={
        'grid gap-x-8 gap-y-3 ' +
        (roomy ? 'xl:grid-cols-[minmax(240px,340px)_minmax(0,1fr)]' : '')
      }
    >
      <div className="min-w-0">
        <h3
          className="m-0 line-clamp-2 break-words text-[15px] font-medium leading-snug text-ink"
          title={fullAsk}
        >
          {headline}
        </h3>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
          <span title={new Date(batch.createdAt).toLocaleString()}>
            {relativeTime(batch.createdAt, now)}
            {batch.completedAt && `, took ${spanLabel(batch.completedAt - batch.createdAt)}`}
          </span>
          {oneFlowId && (
            <span className="flex min-w-0 items-center gap-1.5" title="Every ask here runs this flow">
              {oneFlow && (
                <span
                  className="h-2 w-2 flex-none rounded-full"
                  style={{ background: backendColor(oneFlow.participants?.[0]?.backend) }}
                />
              )}
              <span className="truncate">{oneFlow?.name ?? oneFlowId}</span>
            </span>
          )}
          {sharedBranch && <span className="break-all font-mono text-[11px]">{sharedBranch}</span>}
        </div>
        {/* One piece per ask, in the rows' order and colours. */}
        <div className="mt-3 flex max-w-[340px] gap-0.5" aria-hidden>
          {batch.items.map((it, i) => (
            <span
              key={i}
              className="h-1.5 min-w-[2px] flex-1 rounded-sm"
              style={{ background: statusRail(it.status) }}
            />
          ))}
        </div>
        <div className="mt-1.5 text-xs text-ink-muted">
          {progress}
          {batch.pausedAt && ', batch paused'}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
          {reviewRunId && (
            <button
              className="text-xs text-ink-muted hover:text-accent"
              onClick={() => openSheet({ type: 'flowRunReview', runId: reviewRunId })}
              title="Review and merge the batch's one branch — every ask's work so far"
            >
              Review branch
            </button>
          )}
          {(batch.pausedAt || isOrchestrationPausable(batch)) && (
            <button
              className="text-xs text-ink-muted hover:text-accent"
              onClick={() =>
                void window.overcli.invoke(batch.pausedAt ? 'orchestrator:resume' : 'orchestrator:pause', {
                  id: batch.id,
                })
              }
              title={
                batch.pausedAt
                  ? 'Launch the queued items again and continue the runs this pause stopped'
                  : 'Hold the queue, and stop each running flow after the step it is on'
              }
            >
              {batch.pausedAt ? 'Resume batch' : 'Pause batch'}
            </button>
          )}
          {retryable > 0 && (
            <button
              className="text-xs text-ink-muted hover:text-accent"
              onClick={() => retryAll(batch.id)}
              title="Re-queue every failed or cancelled item in this batch"
            >
              ↻ Retry {retryable} failed
            </button>
          )}
          {awaiting ? null : active ? (
            <button className="text-xs text-ink-muted hover:text-red-500" onClick={() => abort(batch.id)}>
              Abort batch
            </button>
          ) : (
            <button className="text-xs text-ink-muted hover:text-red-500" onClick={() => del(batch.id)}>
              Clear
            </button>
          )}
          {isOldNews(batch, now) && (
            <button className="text-xs text-ink-muted hover:text-ink" onClick={() => onFold(true)}>
              Fold
            </button>
          )}
        </div>
      </div>
      <div className="min-w-0">
        {awaiting && (
          <div className="mb-2 rounded-lg border border-violet-400/40 bg-violet-500/10 px-3 py-2.5">
            <div className="text-[13px] text-ink">
              <span className="font-semibold">{proposed.length}</span>{' '}
              {proposed.length === 1 ? 'ask' : 'asks'} proposed
              {batch.origin?.kind === 'schedule' && (
                <span className="text-ink-muted"> by {batch.origin.scheduleName}</span>
              )}
              {batch.origin?.kind === 'worker' && (
                <span className="text-ink-muted"> by {batch.origin.workerName} (worker)</span>
              )}
              .{' '}
              {alreadyLaunched > 0
                ? `${alreadyLaunched} already launched — these were over the auto-launch cap.`
                : 'Nothing has run yet.'}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <button
                onClick={() => void approve()}
                disabled={approving || keeping.length === 0}
                className="text-[11px] px-2.5 py-1 rounded-md bg-accent text-white hover:opacity-90 disabled:opacity-40"
              >
                {approving
                  ? 'Launching…'
                  : `Launch ${keeping.length} of ${proposed.length}`}
              </button>
              <button
                onClick={() =>
                  void (alreadyLaunched > 0
                    ? discardParked()
                    : window.overcli.invoke('orchestrator:abort', { id: batch.id }))
                }
                className="text-[11px] px-2.5 py-1 rounded-md border border-card-strong text-ink-muted hover:bg-white/5"
              >
                {alreadyLaunched > 0 ? 'Discard the rest' : 'Discard all'}
              </button>
              <span className="text-[11px] text-ink-faint ml-auto">
                Untick anything you don&apos;t want.
              </span>
            </div>
          </div>
        )}
        <div className="divide-y divide-card overflow-hidden rounded-xl border border-card-strong bg-card">
          {batch.items
            .map((it, i) => ({ it, i }))
            .filter(({ it }) =>
              proposalsOnly ? it.status === 'proposed' : matchesFilter(it, filter ?? null),
            )
            .map(({ it, i }) => (
              <LedgerRow
                key={i}
                item={it}
                run={it.runId ? runs[it.runId] : undefined}
                now={now}
                showFlow={!oneFlowId}
                flowById={flowById}
                orchestrationId={batch.id}
                kept={it.status === 'proposed' ? !declined.has(it.candidate.id) : undefined}
                onToggleKeep={
                  it.status === 'proposed' ? () => toggleKeep(it.candidate.id) : undefined
                }
                onOpenDetail={() => setDetailIndex(i)}
              />
            ))}
        </div>
      </div>
      {detailIndex !== null && (
        <ProposalDetailModal
          batch={batch}
          index={detailIndex}
          flowById={flowById}
          declined={declined}
          onToggleKeep={toggleKeep}
          onNavigate={(n) => setDetailIndex(Math.max(0, Math.min(batch.items.length - 1, n)))}
          onClose={() => setDetailIndex(null)}
          onApprove={() => {
            setDetailIndex(null);
            void approve();
          }}
          onDiscard={() => {
            setDetailIndex(null);
            void (alreadyLaunched > 0
              ? discardParked()
              : window.overcli.invoke('orchestrator:abort', { id: batch.id }));
          }}
          discardLabel={alreadyLaunched > 0 ? 'Discard the rest' : 'Discard all'}
          approving={approving}
          keepingCount={keeping.length}
          proposedCount={proposed.length}
        />
      )}
    </div>
  );
}

/// The time, redrawn once a minute while something is running: elapsed times
/// read in minutes.
function useMinuteNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

const BOARD_TITLE: Record<BoardColumnKey, string> = {
  needsYou: 'Needs you',
  running: 'Running',
  queued: 'Queued',
  done: 'Done',
  cancelled: 'Cancelled',
};

/// What an empty column says.
const BOARD_EMPTY: Record<BoardColumnKey, string> = {
  needsYou: 'Nothing needs you',
  running: 'Nothing running',
  queued: 'Nothing waiting to start',
  done: 'Nothing finished yet',
  cancelled: '',
};

/// Finished cards shown before "Show more", so a long Done column doesn't bury
/// the page.
const BOARD_DONE_VISIBLE = 8;

/// Every ask across the batches, in columns by where it stands. What a batch
/// as a whole can do (pause, abort, clear) stays on the list, one click away
/// through the batch each card names.
function BatchBoard({
  batches,
  flowById,
  filter,
  now,
  spaced,
}: {
  batches: Orchestration[];
  flowById: Map<string, Flow>;
  filter: RunFilter;
  now: number;
  /// Something sits above it.
  spaced: boolean;
}) {
  const runs = useFlowsStore((s) => s.runs);
  const activeId = useOrchestratorStore((s) => s.activeOrchestrationId);
  const setActive = useOrchestratorStore((s) => s.setActiveOrchestration);
  const setLayout = useOrchestratorStore((s) => s.setLayout);
  const detailRequestId = useOrchestratorStore((s) => s.detailRequestId);
  const clearDetailRequest = useOrchestratorStore((s) => s.clearOrchestrationDetailRequest);
  const [allDone, setAllDone] = useState(false);
  const [open, setOpen] = useState<{ batchId: string; index: number } | null>(null);

  // A batch still waiting for approval answers this itself, above the board.
  useEffect(() => {
    const b = batches.find((x) => x.id === detailRequestId);
    if (!b || isOrchestrationAwaitingApproval(b)) return;
    setOpen({ batchId: b.id, index: 0 });
    clearDetailRequest();
  }, [detailRequestId, batches, clearDetailRequest]);

  const columns = boardColumns(batches).filter((c) => !filter || c.key === filter);
  const openBatch = open && batches.find((b) => b.id === open.batchId);
  // Proposals are ticked and launched above the board, so ←/→ steps past them.
  const step = (to: number) => {
    if (!open || !openBatch) return;
    const by = to > open.index ? 1 : -1;
    let i = to;
    while (openBatch.items[i]?.status === 'proposed') i += by;
    if (openBatch.items[i]) setOpen({ ...open, index: i });
  };

  return (
    <div className={'flex flex-wrap items-start gap-5 ' + (spaced ? 'mt-9' : '')}>
      {columns.map(({ key, entries }) => {
        const cards =
          key === 'done' && !allDone && !filter ? entries.slice(0, BOARD_DONE_VISIBLE) : entries;
        return (
          <section key={key} className="min-w-0 max-w-[520px] flex-[1_1_180px]">
            <h3 className="m-0 mb-2.5 flex items-center gap-2 text-[13px] font-semibold text-ink">
              <span
                aria-hidden
                className="h-2 w-2 rounded-full"
                style={{ background: statusRail(key === 'needsYou' ? 'paused' : key) }}
              />
              {BOARD_TITLE[key]}
              <span className="font-normal tabular-nums text-ink-muted">{entries.length}</span>
            </h3>
            <div className="flex flex-col gap-2">
              {cards.length === 0 && (
                <div className="rounded-xl border border-dashed border-card-strong px-3.5 py-4 text-xs text-ink-muted">
                  {BOARD_EMPTY[key]}
                </div>
              )}
              {cards.map((e) => (
                <BoardCard
                  key={`${e.batch.id}:${e.index}`}
                  entry={e}
                  run={e.item.runId ? runs[e.item.runId] : undefined}
                  flow={flowById.get(e.item.flowId)}
                  now={now}
                  highlighted={e.batch.id === activeId}
                  onOpen={() => setOpen({ batchId: e.batch.id, index: e.index })}
                  onOpenBatch={() => {
                    setActive(e.batch.id);
                    setLayout('list');
                  }}
                />
              ))}
            </div>
            {cards.length < entries.length && (
              <button
                onClick={() => setAllDone(true)}
                className="mt-2 px-3 py-1.5 text-xs text-ink-muted hover:text-ink"
              >
                Show {entries.length - cards.length} more
              </button>
            )}
          </section>
        );
      })}
      {open && openBatch && (
        <ProposalDetailModal
          batch={openBatch}
          index={open.index}
          flowById={flowById}
          declined={NONE_DECLINED}
          onToggleKeep={() => {}}
          onNavigate={step}
          onClose={() => setOpen(null)}
          onApprove={() => {}}
          onDiscard={() => {}}
          discardLabel=""
          approving={false}
          keepingCount={0}
          proposedCount={0}
        />
      )}
    </div>
  );
}

const NONE_DECLINED: Set<string> = new Set();

function BoardCard({
  entry: { batch, item },
  run,
  flow,
  now,
  highlighted,
  onOpen,
  onOpenBatch,
}: {
  entry: BoardEntry;
  run?: FlowRun;
  flow?: Flow;
  now: number;
  highlighted: boolean;
  onOpen: () => void;
  onOpenBatch: () => void;
}) {
  const { ticket, text } = splitTicket(item.candidate.title);
  const detail = itemDetail(item, run, flow);
  const headline = batchHeadline(batch);
  const n = batch.items.length;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onOpen();
      }}
      title={`Open details. Flow: ${flow?.name ?? item.flowId}`}
      className={
        'cursor-pointer rounded-xl border px-3.5 py-3 transition-colors ' +
        'focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 ' +
        (item.status === 'paused' || item.status === 'failed'
          ? 'border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20'
          : highlighted
            ? 'border-violet-400/40 bg-card hover:bg-card-strong'
            : 'border-card-strong bg-card hover:bg-card-strong')
      }
    >
      {ticket && <div className="text-xs tabular-nums text-ink-muted">{ticket}</div>}
      <div className="line-clamp-2 break-words text-[13px] font-medium leading-snug text-ink">{text}</div>
      {detail && (
        <div
          title={detail.text}
          className={
            'mt-1 line-clamp-2 break-words text-xs ' +
            (detail.tone === 'waiting'
              ? 'text-amber-700 dark:text-amber-400'
              : detail.tone === 'failed'
                ? 'text-red-600 dark:text-red-400'
                : 'text-ink-muted')
          }
        >
          {detail.text}
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        <button
          onClick={(e) => {
            e.stopPropagation();
            onOpenBatch();
          }}
          title={`Show this batch in the list: ${headline}`}
          className="min-w-0 truncate text-left text-xs text-ink-muted hover:text-ink hover:underline"
        >
          {/* A typed ask is a paragraph, and two batches often open with the
              same words, so a card says how big and how old instead. */}
          {headline === batch.title
            ? batch.title
            : `Batch of ${n}, ${relativeTime(batch.createdAt, now)}`}
        </button>
        <span className="ml-auto flex flex-none">
          <ItemAction item={item} orchestrationId={batch.id} now={now} />
        </span>
      </div>
    </div>
  );
}

/// The axis you actually triage a ledger on. Not a search box: with a dozen
/// or two items, "what is stuck" is the question, never "which one said foo".
type RunFilter = 'needsYou' | 'running' | 'queued' | 'done' | null;

function matchesFilter(item: OrchestrationItem, filter: RunFilter): boolean {
  switch (filter) {
    case 'needsYou':
      return item.status === 'proposed' || item.status === 'paused' || item.status === 'failed';
    case 'running':
      return item.status === 'running';
    case 'queued':
      return item.status === 'queued';
    case 'done':
      return item.status === 'done';
    default:
      return true;
  }
}

/// The idle stage's list header: one sentence on where things stand, then the
/// counts, each of which filters the list below it.
function RunsBar({
  batches,
  tally,
  filter,
  setFilter,
  finishedCount,
  onClearFinished,
}: {
  batches: Orchestration[];
  tally: ReturnType<typeof tallyOf>;
  filter: RunFilter;
  setFilter: (f: RunFilter) => void;
  finishedCount: number;
  onClearFinished: () => void;
}) {
  const layout = useOrchestratorStore((s) => s.layout);
  const setLayout = useOrchestratorStore((s) => s.setLayout);
  const shown = filter
    ? batches.reduce(
        (n, b) =>
          n +
          (isOrchestrationAwaitingApproval(b)
            ? b.items.length
            : b.items.filter((i) => matchesFilter(i, filter)).length),
        0,
      )
    : tally.total;

  const chips: Array<{
    key: Exclude<RunFilter, null>;
    n: number;
    label: string;
    cls: string;
    /// 'pulse' borrows the running rail's animation; a class paints a static
    /// dot; absent means no dot at all.
    dot?: 'pulse' | string;
    tip: string;
  }> = [
    {
      key: 'needsYou',
      n: tally.needsYou,
      label: 'Needs you',
      // Paired light/dark tints rather than the bare `text-amber-400` a status
      // word uses: this sits on a filled band, and amber-400 on the light
      // theme's surface-muted is unreadable.
      cls: 'text-amber-600 dark:text-amber-400 font-semibold',
      dot: 'bg-amber-500 dark:bg-amber-400',
      tip: 'Paused, failed, or waiting for your approval — show only these',
    },
    {
      key: 'running',
      n: tally.running,
      label: 'Running',
      cls: 'text-green-600 dark:text-green-400',
      dot: 'pulse',
      tip: 'Show only the runs in flight',
    },
    {
      key: 'queued',
      n: tally.queued,
      label: 'Queued',
      cls: 'text-ink-muted',
      tip: 'Waiting for a free slot — show only these',
    },
    {
      key: 'done',
      n: tally.done,
      label: 'Done',
      // Not the accent `StatusLabel` gives a done row: up here it would
      // compete with amber for the eye, and "done" is the least urgent thing
      // in the bar.
      cls: 'text-ink-muted',
      tip: 'Show only the runs that finished',
    },
  ];

  const asks = (n: number) => `${n} ${n === 1 ? 'ask' : 'asks'}`;
  const standing =
    tally.needsYou > 0
      ? `${asks(tally.needsYou)} ${tally.needsYou === 1 ? 'needs' : 'need'} you`
      : tally.running > 0
        ? `${asks(tally.running)} running, nothing needs you`
        : tally.queued > 0
          ? `${asks(tally.queued)} waiting to start`
          : 'Nothing needs you';

  // No fill. The band was there to separate this header from the composer
  // above it, and space does that better — a filled strip a third of the way
  // down the page reads as a toolbar bolted on, where the title now simply
  // sits above its own list. The hairline is all that's left, and it's there
  // to tie the header to the rows rather than to fence it off from them.
  return (
    <div className={'flex-none border-b border-card ' + IDLE_PAD}>
      <div className="flex items-center gap-3 pb-2.5 pt-3">
        <h2 className="text-[15px] font-semibold text-ink m-0 tracking-tight">{standing}</h2>
        <span className="text-xs text-ink-muted hidden lg:inline">
          {filter
            ? `Showing ${shown} of ${tally.total}`
            : `${tally.total} ${tally.total === 1 ? 'ask' : 'asks'}` +
              (batches.length > 1 ? ` in ${batches.length} batches` : '')}
        </span>
        <div className="flex-1" />
        {/* A count of zero renders nothing rather than "0 queued" — the
            absence says it, and an empty count is a chip you can't press. */}
        {chips
          .filter((c) => c.n > 0)
          .map((c) => (
            <button
              key={c.key}
              title={c.tip}
              aria-pressed={filter === c.key}
              onClick={() => setFilter(filter === c.key ? null : c.key)}
              className={
                'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ' +
                (filter === c.key
                  ? 'palette-chip-active'
                  : 'border-transparent hover:bg-card-strong')
              }
            >
              {c.dot === 'pulse' ? (
                <span
                  className="w-1.5 h-1.5 rounded-full flex-none animate-pulse"
                  style={{ background: 'var(--c-running-pulse)' }}
                />
              ) : c.dot ? (
                <span className={'w-1.5 h-1.5 rounded-full flex-none ' + c.dot} />
              ) : null}
              <span className={c.cls}>
                {c.label} <span className="tabular-nums">{c.n}</span>
              </span>
            </button>
          ))}
        <div
          role="group"
          aria-label="Layout"
          className="order-last ml-1 flex flex-none gap-0.5 rounded-lg border border-card-strong p-0.5"
        >
          {(['list', 'board'] as const).map((l) => (
            <SegmentButton
              key={l}
              active={layout === l}
              onClick={() => setLayout(l)}
              title={l === 'list' ? 'Batch by batch, with what you asked' : 'Every ask, by where it stands'}
            >
              {l === 'list' ? 'List' : 'Board'}
            </SegmentButton>
          ))}
        </div>
        {finishedCount > 0 && (
          <button
            onClick={onClearFinished}
            title="Remove finished batches from this list. Their worktrees and branches stay."
            className="text-[11px] text-ink-faint hover:text-red-400 whitespace-nowrap"
          >
            Clear {finishedCount} finished
          </button>
        )}
      </div>
    </div>
  );
}

interface WorkerShifts {
  batches: Orchestration[];
  shown: boolean;
  setShown: (v: boolean) => void;
}

/// Stands in for the worker shifts the list leaves out: enough to know the
/// engine is busy on someone's behalf, and a way to go where that work is
/// actually read. Absent when no worker has anything on the ledger.
function WorkerShiftsLine({
  batches,
  shown,
  setShown,
  padClass,
}: WorkerShifts & { padClass: string }) {
  const setDetailMode = useStore((s) => s.setDetailMode);
  if (batches.length === 0) return null;

  const running = batches.filter((b) => !b.completedAt);
  const waiting = batches.filter(isOrchestrationAwaitingApproval).length;
  const workerNames = [
    ...new Set((running.length > 0 ? running : batches).map((b) => workerNameOf(b))),
  ];
  const who = workerNames.length === 1 ? workerNames[0] : `${workerNames.length} workers`;
  const shifts = (n: number) => `${n} ${n === 1 ? 'shift' : 'shifts'}`;
  const summary =
    running.length > 0
      ? `${who} ${workerNames.length === 1 ? 'has' : 'have'} ${shifts(running.length)} running`
      : `${shifts(batches.length)} from ${who}, all finished`;

  return (
    <div
      className={'flex-none flex items-center gap-2 text-[12px] text-ink-faint ' + padClass}
    >
      {running.length > 0 && (
        <span
          className="w-1.5 h-1.5 rounded-full flex-none animate-pulse"
          style={{ background: 'var(--c-running-pulse)' }}
        />
      )}
      <span className="truncate">
        {summary}
        {waiting > 0 && (
          <span className="text-amber-600 dark:text-amber-400">
            {' '}
            · {waiting} waiting for review
          </span>
        )}
      </span>
      <span>·</span>
      <button
        onClick={() => setDetailMode('workers')}
        className="text-ink-muted hover:text-ink whitespace-nowrap"
      >
        Open Workers
      </button>
      <span>·</span>
      <button
        onClick={() => setShown(!shown)}
        className="text-ink-muted hover:text-ink whitespace-nowrap"
      >
        {shown ? 'Hide them here' : 'Show them here'}
      </button>
    </div>
  );
}

function workerNameOf(b: Orchestration): string {
  return b.origin?.kind === 'worker' ? b.origin.workerName : '';
}

/// One-line state of everything on the ledger, for the narrow composing
/// column where the bar above has no room to live. Ordered by who it's waiting
/// on: the things blocked on the user first, then the machine's own backlog.
function Tally({ running, queued, needsYou }: ReturnType<typeof tallyOf>) {
  const parts: Array<{ key: string; text: string; cls: string }> = [];
  if (needsYou > 0) {
    parts.push({
      key: 'needs',
      text: `${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you`,
      cls: 'text-amber-400 font-semibold',
    });
  }
  if (running > 0) {
    parts.push({ key: 'running', text: `${running} running`, cls: 'text-green-400' });
  }
  if (queued > 0) parts.push({ key: 'queued', text: `${queued} queued`, cls: 'text-ink-faint' });
  if (parts.length === 0) return null;
  return (
    <span className="flex items-center gap-1.5 text-xs">
      {parts.map((p, i) => (
        <span key={p.key} className="flex items-center gap-1.5">
          {i > 0 && <span className="text-ink-faint">·</span>}
          <span className={p.cls}>{p.text}</span>
        </span>
      ))}
    </span>
  );
}

/// Status → rail tint for ledger cards. Mirrors the candidate cards' left
/// rail, but colored by run status rather than flow backend.
function statusRail(status: OrchestrationItem['status']): string {
  switch (status) {
    case 'running':
      return 'var(--c-running-pulse, #16a34a)';
    case 'paused':
      return '#f0a83d';
    case 'proposed':
      return '#a78bfa';
    case 'done':
      return 'var(--c-accent)';
    case 'failed':
      return '#ef4444';
    default:
      return 'color-mix(in srgb, var(--c-ink-faint) 60%, transparent)';
  }
}

/// The full text of one ask, with the batch's launch controls on it. A ledger
/// row can only fit a title, and a proposal you can't read is one you can't
/// judge — so the prompt gets a surface of its own.
function ProposalDetailModal({
  batch,
  index,
  flowById,
  declined,
  onToggleKeep,
  onNavigate,
  onClose,
  onApprove,
  onDiscard,
  discardLabel,
  approving,
  keepingCount,
  proposedCount,
}: {
  batch: Orchestration;
  index: number;
  flowById: Map<string, Flow>;
  declined: Set<string>;
  onToggleKeep: (candidateId: string) => void;
  onNavigate: (nextIndex: number) => void;
  onClose: () => void;
  onApprove: () => void;
  onDiscard: () => void;
  /// Mirrors the banner: "Discard the rest" when part of the batch is already
  /// in flight, because only the parked items are cancelled.
  discardLabel: string;
  approving: boolean;
  keepingCount: number;
  proposedCount: number;
}) {
  const setActiveRun = useFlowsStore((s) => s.setActiveRun);
  const setDetailMode = useStore((s) => s.setDetailMode);
  const openSheet = useStore((s) => s.openSheet);
  // Read through `batch.items[index]` rather than the `item` const below:
  // that one is declared after an early return, and a hook can't live there.
  // `runId` outlives the run itself — retention evicts finished runs — so
  // this is the difference between a door and a dead pointer.
  const run = useFlowsStore((s) => {
    const runId = batch.items[index]?.runId;
    return runId ? s.runs[runId] : undefined;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && index > 0) onNavigate(index - 1);
      else if (e.key === 'ArrowRight' && index < batch.items.length - 1) onNavigate(index + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [batch.items.length, index, onClose, onNavigate]);

  const item = batch.items[index];
  if (!item) return null;
  const flow = flowById.get(item.flowId);
  const isProposed = item.status === 'proposed';
  const kept = !declined.has(item.candidate.id);

  const openRun = () => {
    if (!item.runId) return;
    setActiveRun(item.runId);
    setDetailMode('flows');
    onClose();
  };

  /// Where the item's code went, for when the run is gone. `branchName` is
  /// shown beside this but is not the pointer — a flow that lands its work on
  /// another branch and deletes its scratch one leaves that string dead.
  const openWork = () => {
    if (!item.headSha) return;
    openSheet({
      type: 'shiftWork',
      projectPath: batch.projectPath,
      headSha: item.headSha,
      title: item.candidate.title,
      baseBranch: item.baseBranch ?? batch.baseBranch,
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-8"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="bg-surface-elevated rounded-lg shadow-2xl border border-card-strong w-full max-w-[760px] max-h-[82vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 py-3 border-b border-card">
          <span className="text-[11px] uppercase tracking-wider text-ink-faint font-bold truncate">
            {batch.title}
            {batch.origin?.kind === 'worker' && ` · ${batch.origin.workerName}`}
            {batch.origin?.kind === 'schedule' && ` · ${batch.origin.scheduleName}`}
          </span>
          <span className="ml-auto text-[11px] text-ink-faint tabular-nums">
            {index + 1} of {batch.items.length}
          </span>
          <button
            onClick={() => onNavigate(index - 1)}
            disabled={index === 0}
            title="Previous ask (←)"
            className="text-xs text-ink-faint hover:text-ink px-1.5 py-1 rounded hover:bg-white/5 disabled:opacity-25"
          >
            ←
          </button>
          <button
            onClick={() => onNavigate(index + 1)}
            disabled={index >= batch.items.length - 1}
            title="Next ask (→)"
            className="text-xs text-ink-faint hover:text-ink px-1.5 py-1 rounded hover:bg-white/5 disabled:opacity-25"
          >
            →
          </button>
          <button
            onClick={onClose}
            className="text-xs text-ink-faint hover:text-ink px-2 py-1 rounded hover:bg-white/5"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          <div className="flex items-start gap-3">
            <span
              className="mt-1.5 w-2 h-2 rounded-full flex-none"
              style={{ background: statusRail(item.status) }}
            />
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold text-ink leading-snug">
                {item.candidate.title}
              </div>
              {item.candidate.note && (
                <div className="text-xs text-ink-faint mt-1">{item.candidate.note}</div>
              )}
            </div>
            <StatusLabel item={item} />
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-muted">
            <span className="flex items-center gap-1.5">
              {flow && (
                <span
                  className="w-2 h-2 rounded-full flex-none"
                  style={{ background: backendColor(flow.participants?.[0]?.backend) }}
                />
              )}
              {flow?.name ?? item.flowId}
            </span>
            {item.candidate.size && <span>size · {item.candidate.size}</span>}
            {item.baseBranch && <span>base · {item.baseBranch}</span>}
            {item.branchName && <span>branch · {item.branchName}</span>}
            {item.note && <span className="text-ink-faint">{item.note}</span>}
          </div>

          <div>
            <div className="text-[11px] uppercase tracking-wider text-ink-faint font-bold mb-1.5">
              The ask
            </div>
            <div className="rounded-lg bg-card px-4 py-3 text-sm">
              <Markdown source={item.candidate.prompt} />
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 px-5 py-3 border-t border-card">
          {isProposed ? (
            <>
              <label className="flex items-center gap-2 text-xs text-ink-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={kept}
                  onChange={() => onToggleKeep(item.candidate.id)}
                />
                Include this ask
              </label>
              <div className="flex-1" />
              <button
                onClick={onDiscard}
                disabled={approving}
                className="text-[11px] px-2.5 py-1 rounded-md border border-card-strong text-ink-muted hover:bg-white/5 disabled:opacity-40"
              >
                {discardLabel}
              </button>
              <button
                onClick={onApprove}
                disabled={approving || keepingCount === 0}
                className="text-[11px] px-2.5 py-1 rounded-md bg-accent text-white hover:opacity-90 disabled:opacity-40"
              >
                {approving ? 'Launching…' : `Launch ${keepingCount} of ${proposedCount}`}
              </button>
            </>
          ) : (
            <>
              <div className="flex-1" />
              {/* The run is the better door — it can be read and resumed —
                but it is the one that expires. Fall through to the commit
                the item landed rather than offering an enabled button that
                resolves to nothing. */}
              <button
                onClick={run ? openRun : openWork}
                disabled={!run && !item.headSha}
                title={
                  run
                    ? undefined
                    : item.headSha
                      ? 'The run has aged out — open the work it committed'
                      : 'Nothing left to open: the run is gone and no commit was recorded'
                }
                className="text-[11px] px-2.5 py-1 rounded-md bg-accent text-white hover:opacity-90 disabled:opacity-40"
              >
                {run ? 'Open run →' : 'Open work →'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function LedgerRow({
  item,
  run,
  now,
  showFlow,
  flowById,
  orchestrationId,
  kept,
  onToggleKeep,
  onOpenDetail,
}: {
  item: OrchestrationItem;
  /// Gone once retention has evicted it; the item still says how it ended.
  run?: FlowRun;
  now: number;
  /// Off when the whole batch runs one flow, which its head already names.
  showFlow: boolean;
  flowById: Map<string, Flow>;
  orchestrationId: string;
  /// Set only for a `proposed` item: whether it's still in the approval set.
  kept?: boolean;
  onToggleKeep?: () => void;
  onOpenDetail: () => void;
}) {
  const flow = flowById.get(item.flowId);

  const { ticket, text } = splitTicket(item.candidate.title);
  const detail = itemDetail(item, run, flow);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpenDetail}
      onKeyDown={(e) => {
        // A key pressed on the row's own checkbox or button is for that.
        if (e.target !== e.currentTarget) return;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onOpenDetail();
      }}
      title="Open details"
      className={
        'flex cursor-pointer items-center gap-3 px-4 py-2.5 transition-colors hover:bg-card-strong ' +
        'focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent/50 ' +
        (item.status === 'paused' ? 'bg-amber-500/10 ' : '') +
        (kept === false ? 'opacity-45' : '')
      }
    >
      {onToggleKeep ? (
        <input
          type="checkbox"
          checked={kept ?? true}
          onChange={onToggleKeep}
          onClick={(e) => e.stopPropagation()}
          title="Include this ask when you launch the batch"
          className="flex-none"
        />
      ) : (
        <span
          aria-hidden
          className={
            'h-2 w-2 flex-none rounded-full ' + (item.status === 'running' ? 'animate-pulse' : '')
          }
          style={{ background: statusRail(item.status) }}
        />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2 text-[13px]">
          {ticket && <span className="flex-none tabular-nums text-ink-muted">{ticket}</span>}
          <span className="truncate font-medium text-ink">{text}</span>
        </div>
        {detail && (
          <div
            title={detail.text}
            className={
              'mt-0.5 truncate text-xs ' +
              (detail.tone === 'waiting'
                ? 'text-amber-700 dark:text-amber-400'
                : detail.tone === 'failed'
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-ink-muted')
            }
          >
            {detail.text}
          </div>
        )}
      </div>
      {showFlow && (
        <span
          className="flex w-[22%] min-w-[96px] flex-none items-center gap-1.5 text-xs text-ink-muted"
          title={item.branchName ? `branch ${item.branchName}` : undefined}
        >
          {flow && (
            <span
              className="h-2 w-2 flex-none rounded-full"
              style={{ background: backendColor(flow.participants?.[0]?.backend) }}
            />
          )}
          <span className="truncate">{flow?.name ?? item.flowId}</span>
        </span>
      )}
      {/* One width for every state, so the flow column lines up. */}
      <div className="flex w-[104px] flex-none justify-end">
        <ItemAction item={item} orchestrationId={orchestrationId} now={now} />
      </div>
    </div>
  );
}

/// What you can do about an item, or how it stands when that is nothing.
/// Shared by the list's rows and the board's cards.
function ItemAction({
  item,
  orchestrationId,
  now,
}: {
  item: OrchestrationItem;
  orchestrationId: string;
  now: number;
}) {
  const setActiveRun = useFlowsStore((s) => s.setActiveRun);
  const setDetailMode = useStore((s) => s.setDetailMode);
  const retryable = item.status === 'failed' || item.status === 'cancelled';
  const openRun = () => {
    if (!item.runId) return;
    setActiveRun(item.runId);
    setDetailMode('flows');
  };
  const retry = () =>
    void window.overcli.invoke('orchestrator:retry', {
      id: orchestrationId,
      candidateId: item.candidate.id,
    });
  const end = item.finishedAt ?? (item.status === 'running' ? now : undefined);
  const span = item.startedAt && end ? spanLabel(end - item.startedAt) : null;
  return retryable ? (
    <button
      onClick={(e) => {
        e.stopPropagation();
        retry();
      }}
      className="svc-btn flex-none"
      title={item.note ? `${item.note} — click to retry` : 'Retry this item'}
    >
      Retry
    </button>
  ) : item.status === 'paused' ? (
    <button
      onClick={(e) => {
        e.stopPropagation();
        openRun();
      }}
      className="flex-none rounded-md bg-amber-400 px-3 py-1 text-xs font-semibold text-black hover:bg-amber-300"
      title="Open this run to see where it stopped and carry it on"
    >
      Open run
    </button>
  ) : (
    <span className="flex-none text-right text-xs">
      <StatusLabel item={item} />
      {span && <span className="ml-1.5 tabular-nums text-ink-muted">{span}</span>}
    </span>
  );
}

function StatusLabel({ item }: { item: OrchestrationItem }) {
  const map: Record<string, { text: string; cls: string }> = {
    running: { text: 'running', cls: 'text-green-600 dark:text-green-400' },
    paused: { text: 'paused', cls: 'text-amber-400' },
    proposed: { text: 'proposed', cls: 'text-violet-400' },
    queued: { text: 'queued', cls: 'text-ink-muted' },
    done: { text: 'done', cls: 'text-accent' },
    failed: { text: 'failed', cls: 'text-red-400' },
    cancelled: { text: 'cancelled', cls: 'text-ink-faint' },
  };
  const v = map[item.status] ?? map.queued;
  return (
    <span
      className={`text-xs font-semibold text-right whitespace-nowrap ${v.cls}`}
      title={item.note ?? undefined}
    >
      {v.text}
    </span>
  );
}

// ============================ shared chrome ==========================

function PaneHead({
  step,
  title,
  hint,
  children,
}: {
  /// Omitted on the idle stage: nothing is mid-sequence there, so a number
  /// would be decoration rather than a position in a process.
  step?: number;
  title: string;
  hint?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-2.5 px-4 py-2.5 flex-none">
      {step !== undefined && <StepBadge n={step} />}
      <h2 className="text-[11px] uppercase tracking-wider text-ink font-bold m-0">{title}</h2>
      {hint && <span className="text-xs text-ink-faint">{hint}</span>}
      <div className="flex-1" />
      {children}
    </div>
  );
}

function Spinner() {
  return (
    <span className="inline-block w-3.5 h-3.5 border-2 border-ink-faint border-t-transparent rounded-full animate-spin" />
  );
}
