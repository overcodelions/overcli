import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useStore } from '../store';
import { useRunnersStore } from '../runnersStore';
import { navigateToTab } from '../navHistory';
import { findConversation } from '../conversationLookup';
import { useWorkersStore } from '../workersStore';
import { useOrchestratorStore } from '../orchestratorStore';
import { useFlowsStore } from '../flowsStore';
import type { Orchestration, OrchestrationItem } from '@shared/flows/orchestration';
import type { FlowRun } from '@shared/flows/schema';
import { holdingWorker, isWritingItem, latestRestorePoint, worksInThreadCheckout, type WorkerAsk } from '@shared/workerMentions';
import { Markdown } from './Markdown';
import { WorkerAvatar } from './workers/WorkerAvatar';

/// How long an ask can sit unanswered before the card stops promising a
/// reply. The engine keeps going; the card just says where to look.
const STALE_ASK_MS = 15 * 60_000;

/// Replies longer than this fold to a few lines, so the work below stays in
/// view. "Show all" opens them.
const LONG_REPLY_CHARS = 320;

/// A worker asked from this thread with `@worker:`, as one card: who was
/// asked and where it works, its reply, and each piece of work it took on,
/// followed live, with one row of actions per piece.
export function WorkerAskCard({ conversationId, askId }: { conversationId: string; askId: string }) {
  const ask = useStore((s) => findConversation(s, conversationId)?.workerAsks?.find((a) => a.id === askId));
  const worker = useWorkersStore((s) => (ask ? s.workers[ask.workerId] : undefined));
  const batch = useOrchestratorStore((s) => (ask?.orchestrationId ? s.orchestrations[ask.orchestrationId] : undefined));
  const worktreePath = useStore((s) => findConversation(s, conversationId)?.worktreePath);
  if (!ask) return null;
  const stale = ask.status === 'asking' && Date.now() - ask.askedAt > STALE_ASK_MS;
  // Focusing the desk only sets it up inside the Workers pane; the pane has
  // to be shown too. Through navigateToTab so Back returns here.
  const openDesk = () =>
    navigateToTab(
      () => {
        const workers = useWorkersStore.getState();
        if (ask.orchestrationId) workers.openWorkerActivity(ask.workerId, ask.orchestrationId, ask.askedAt);
        else workers.openWorkerDesk(ask.workerId);
        useStore.getState().setDetailMode('workers');
      },
      { rememberForChat: true },
    );
  const items = batch?.items ?? [];

  return (
    <div className="my-3 w-full min-w-0 rounded-xl border border-card-strong bg-surface-elevated overflow-hidden">
      <div className="flex items-center gap-2 px-3.5 pt-2.5 text-xs text-ink-faint min-w-0">
        {worker ? (
          <WorkerAvatar worker={worker} size="xs" live={ask.status === 'asking' && !stale} />
        ) : (
          <span className="w-5 h-5 rounded-full bg-accent/20 text-accent grid place-items-center font-semibold text-[10px] shrink-0">
            {ask.workerName.slice(0, 1).toUpperCase()}
          </span>
        )}
        <span className="text-[13px] font-semibold text-ink shrink-0">{ask.workerName}</span>
        <span className="rounded px-1.5 bg-card-strong text-[10px] shrink-0">asked with @</span>
        {ask.question && <span className="truncate min-w-0">“{ask.question}”</span>}
        {ask.place && (
          <span className="ml-auto pl-3 shrink-0 whitespace-nowrap">
            {ask.place.kind === 'checkout' ? (
              'in this checkout'
            ) : (
              <>
                {ask.place.kind === 'here' ? 'in this worktree · ' : 'on its own branch off '}
                <code className="font-mono text-[11px] bg-card-strong rounded px-1">
                  {ask.place.kind === 'here' ? ask.place.branch : ask.place.baseBranch}
                </code>
              </>
            )}
          </span>
        )}
      </div>

      <div className="px-3.5 pt-1.5 pb-3 text-sm">
        {ask.status === 'asking' && !stale && <span className="text-ink-faint">{ask.workerName} is thinking…</span>}
        {stale && (
          <span className="text-ink-faint">
            No reply yet. {ask.workerName} may still be working on it; its desk has the latest.
          </span>
        )}
        {ask.status === 'failed' && (
          <span className="text-ink-muted">
            {ask.workerName} couldn't answer: {ask.error ?? 'something went wrong.'}
          </span>
        )}
        {ask.status === 'answered' && <FoldingReply text={ask.reply?.trim() || `${ask.workerName} had nothing to add.`} />}
      </div>

      {batch &&
        items.map((item) => (
          <ErrandSection
            key={item.candidate.id}
            batch={batch}
            item={item}
            ask={ask}
            conversationId={conversationId}
            worktreePath={worktreePath}
            openDesk={openDesk}
          />
        ))}

      {!items.length && (ask.status === 'answered' || stale) && (
        <div className="flex items-center justify-end gap-3.5 border-t border-card px-3.5 py-2 text-xs">
          {!!ask.proposed && (
            <span className="mr-auto text-ink-faint">
              Proposed {ask.proposed} piece{ask.proposed === 1 ? '' : 's'} of work
              {ask.started ? ` · ${ask.started} started` : ''}
            </span>
          )}
          <LinkButton onClick={openDesk}>Open on desk</LinkButton>
        </div>
      )}
    </div>
  );
}

/// A long reply folds to a few lines with a fade, so the errand below it
/// stays on screen. Short replies show whole.
function FoldingReply({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG_REPLY_CHARS || text.split('\n').length > 4;
  if (!long) return <Markdown source={text} />;
  return (
    <div>
      <div
        className={open ? '' : 'max-h-[5.25rem] overflow-hidden'}
        style={open ? undefined : { maskImage: 'linear-gradient(to bottom, black 55%, transparent)', WebkitMaskImage: 'linear-gradient(to bottom, black 55%, transparent)' }}
      >
        <Markdown source={text} />
      </div>
      <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-xs text-accent hover:underline">
        {open ? 'Show less' : 'Show all'}
      </button>
    </div>
  );
}

type ActionResult = { ok: true } | { ok: false; error: string };

/// Why a run stopped to wait, in words, when it didn't leave its own.
const PAUSE_REASONS: Record<string, string> = {
  preStep: 'Waiting for your go-ahead before the next step.',
  externalAction: 'Wants to do something outside this machine, and needs your OK.',
  riskyStep: 'The next step looks risky, and needs your OK.',
  needsInput: 'Has a question for you.',
  failure: 'A step failed and needs a decision.',
  interrupted: 'Was interrupted when the app restarted mid-step.',
  held: 'Is on hold.',
};

/// What the run came back with: its digest when it wrote one, otherwise the
/// last thing it produced.
function resultText(run: FlowRun | undefined): string | null {
  if (!run) return null;
  if (run.digest?.headline) return [run.digest.headline, run.digest.summary].filter(Boolean).join(' — ');
  const artifacts = Object.values(run.artifacts ?? {});
  if (!artifacts.length) return null;
  const last = artifacts.reduce((a, b) => (b.producedAt > a.producedAt ? b : a));
  const flat = last.body.replace(/\s+/g, ' ').trim();
  return flat.length > 360 ? `${flat.slice(0, 359)}…` : flat || null;
}

/// One piece of work the worker took on: a status mark, its title with the
/// step it's on beside it, what it's doing or what it came back with, and one
/// row of actions with a single main one.
function ErrandSection({
  batch,
  item,
  ask,
  conversationId,
  worktreePath,
  openDesk,
}: {
  batch: Orchestration;
  item: OrchestrationItem;
  ask: WorkerAsk;
  conversationId: string;
  worktreePath?: string;
  openDesk: () => void;
}) {
  const run = useFlowsStore((s) => (item.runId ? s.runs[item.runId] : undefined));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Undo is offered on one item in the whole thread, the newest restore
  // point, and not while another worker is still changing the worktree.
  const threadAsks = useStore((s) => findConversation(s, conversationId)?.workerAsks);
  const batches = useOrchestratorStore((s) => s.orchestrations);
  const latest = useMemo(() => latestRestorePoint(threadAsks), [threadAsks]);
  const held = useMemo(() => !!holdingWorker(threadAsks, batches), [threadAsks, batches]);

  const steps = run?.flowSnapshot.steps ?? [];
  const stepId = run?.state.kind === 'running' ? run.state.currentStepId : run?.state.kind === 'paused' ? run.state.nextStepId : null;
  const at = stepId ? steps.findIndex((st) => st.id === stepId) : -1;
  const participantId = at >= 0 ? steps[at].participantId : undefined;
  const stepConversation = participantId ? run?.conversationIds[participantId] : undefined;
  const doing = useRunnersStore((s) => (stepConversation ? s.runners[stepConversation]?.activityLabel : undefined));
  const now = useNow(item.status === 'running' || item.status === 'queued' || item.status === 'paused');
  const took = item.startedAt ? formatSpan((item.finishedAt ?? now) - item.startedAt) : null;

  const act = async (call: () => Promise<ActionResult>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await call();
      if (!res.ok) setError(res.error);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const candidateId = item.candidate.id;
  const writes = isWritingItem(item);
  const here = worksInThreadCheckout(ask.place) && writes;
  const start = () =>
    act(async () => {
      // Working here: save the worktree as it is right now, so Undo puts back
      // what you had when you pressed Start. No save, no start: running in
      // your checkout without a way back is the thing Undo exists to avoid.
      if (here && worksInThreadCheckout(ask.place)) {
        const snap = await window.overcli.invoke('git:snapshotWorktree', { cwd: ask.place.worktreePath });
        if (!snap.ok) return { ok: false as const, error: `${snap.error} Not started.` };
        const cur = findConversation(useStore.getState(), conversationId)?.workerAsks?.find((a) => a.id === ask.id);
        useStore.getState().patchWorkerAsk(conversationId, ask.id, {
          restorePoints: { ...(cur?.restorePoints ?? {}), [candidateId]: snap.snapshot },
        });
      }
      return window.overcli.invoke('orchestrator:approveBatch', { id: batch.id, approve: [{ candidateId }], keepUnpicked: true });
    });
  const decline = () => act(() => window.overcli.invoke('orchestrator:rejectItem', { id: batch.id, candidateId }));
  const stop = () => act(() => window.overcli.invoke('orchestrator:abort', { id: batch.id }));
  const retry = () => act(() => window.overcli.invoke('orchestrator:retry', { id: batch.id, candidateId }));
  const undo = () => {
    const snapshot = ask.restorePoints?.[candidateId];
    if (!worksInThreadCheckout(ask.place) || !snapshot) return;
    const cwd = ask.place.worktreePath;
    if (
      !window.confirm(
        `Put this worktree back the way it was before ${ask.workerName} started "${item.candidate.title}"? ` +
          'Everything changed since is discarded, including your own edits and any commits on top. Ignored files are left as they are.',
      )
    )
      return;
    void act(async () => {
      const res = await window.overcli.invoke('git:restoreWorktreeSnapshot', { cwd, snapshot });
      if (res.ok) {
        const cur = findConversation(useStore.getState(), conversationId)?.workerAsks?.find((a) => a.id === ask.id);
        useStore.getState().patchWorkerAsk(conversationId, ask.id, { undone: [...(cur?.undone ?? []), candidateId] });
        setNotice('Put back.');
      }
      return res;
    });
  };
  const apply = () => {
    if (ask.place?.kind !== 'branch' || !item.branchName) return;
    // Into the checkout and branch the work was forked from, not wherever
    // the thread happens to be now.
    const cwd = ask.place.worktreePath ?? worktreePath;
    if (!cwd) return;
    const branch = item.branchName;
    const expectBranch = ask.place.baseBranch;
    void act(async () => {
      const res = await window.overcli.invoke('git:mergeBranchInto', { cwd, branch, expectBranch });
      if (res.ok) setNotice('Applied to this worktree.');
      return res;
    });
  };
  const openRun = () => {
    const runId = item.runId;
    if (!runId) return;
    navigateToTab(
      () => {
        useFlowsStore.getState().setActiveRun(runId);
        useStore.getState().setDetailMode('flows');
      },
      { rememberForChat: true },
    );
  };

  const stepLabel = steps.length && at >= 0 ? `Step ${at + 1} of ${steps.length}` : null;
  const canApply = item.status === 'done' && ask.place?.kind === 'branch' && !!item.branchName && !!(ask.place.worktreePath ?? worktreePath) && writes;
  const canUndo =
    here &&
    !held &&
    latest?.askId === ask.id &&
    latest.candidateId === candidateId &&
    !!item.startedAt &&
    ['done', 'failed', 'cancelled'].includes(item.status);
  const result = item.status === 'done' ? resultText(run) : null;
  const pausedWhy =
    run?.state.kind === 'paused'
      ? PAUSE_REASONS[run.pausedSteps?.[run.pausedSteps.length - 1]?.reason ?? run.state.reason] ??
        PAUSE_REASONS[run.state.reason] ??
        item.note
      : item.note;

  return (
    <div className="border-t border-card bg-surface-muted/50 px-3.5 pt-2.5 pb-2 flex flex-col gap-1.5 min-w-0">
      <div className="flex items-center gap-2.5 min-w-0">
        <StatusMark status={item.status} />
        <span className="text-sm font-semibold text-ink truncate min-w-0">{item.candidate.title}</span>
        <span className="ml-2 flex items-center gap-2 text-xs text-ink-faint whitespace-nowrap shrink-0 tabular-nums">
          {item.status === 'proposed' && <span className="font-semibold text-amber-500">Waiting for your OK</span>}
          {item.status === 'queued' && <span>Queued{took ? ` · ${took}` : ''}</span>}
          {item.status === 'paused' && <span className="font-semibold text-amber-500">Needs you</span>}
          {item.status === 'done' && <span className="font-semibold text-emerald-500">Done</span>}
          {item.status === 'failed' && <span className="font-semibold text-red-400">Failed</span>}
          {item.status === 'cancelled' && <span>{item.startedAt ? 'Stopped' : 'Not started'}</span>}
          {(item.status === 'running' || item.status === 'paused') && (
            <>
              <span>{[stepLabel ?? 'Starting', took].filter(Boolean).join(' · ')}</span>
              {steps.length > 0 && <StepDots count={steps.length} at={at} />}
            </>
          )}
          {(item.status === 'done' || item.status === 'failed') && (
            <span>
              {steps.length ? `${steps.length} steps` : ''}
              {took ? `${steps.length ? ' in ' : ''}${took}` : ''}
            </span>
          )}
          {item.status === 'done' && item.branchName && !worksInThreadCheckout(ask.place) && (
            <span>
              on <code className="font-mono">{item.branchName}</code>
            </span>
          )}
        </span>
      </div>

      {item.status === 'proposed' && (
        <Indent className="text-xs text-ink-muted">
          {[
            item.candidate.note,
            here ? 'Works in this worktree, saved first so you can undo it' : ask.place?.kind === 'branch' && writes ? 'Works on its own branch; apply it when it’s done' : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </Indent>
      )}
      {item.status === 'running' && (
        <Indent className="font-mono text-[11.5px] text-ink-faint truncate">{doing ?? 'Working…'}</Indent>
      )}
      {item.status === 'paused' && pausedWhy && (
        <Indent>
          <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-1.5 text-xs text-ink-muted">{pausedWhy}</div>
        </Indent>
      )}
      {(result || (item.status === 'failed' && item.note)) && (
        <Indent>
          <div className="border-l-2 border-card-strong pl-2.5 text-xs text-ink-muted line-clamp-3">{result ?? item.note}</div>
        </Indent>
      )}

      <div className="flex items-center justify-end gap-3.5 flex-wrap pt-0.5">
        {(error || notice) && (
          <span className={`mr-auto text-xs ${error ? 'text-red-400' : 'text-ink-faint'}`}>{error ?? notice}</span>
        )}
        <LinkButton onClick={openDesk}>Open on desk</LinkButton>
        {item.status === 'proposed' && (
          <>
            <LinkButton onClick={decline} disabled={busy}>
              Not now
            </LinkButton>
            <ActionButton primary onClick={start} disabled={busy}>
              Start
            </ActionButton>
          </>
        )}
        {(item.status === 'running' || item.status === 'queued') && (
          <>
            {item.runId && <LinkButton onClick={openRun}>Watch the run</LinkButton>}
            <ActionButton onClick={stop} disabled={busy}>
              Stop
            </ActionButton>
          </>
        )}
        {item.status === 'paused' && (
          <>
            <LinkButton onClick={stop} disabled={busy}>
              Stop
            </LinkButton>
            <ActionButton primary onClick={openRun} disabled={!item.runId}>
              Answer it
            </ActionButton>
          </>
        )}
        {item.status === 'done' && (
          <>
            {canUndo && (
              <LinkButton onClick={undo} disabled={busy}>
                Undo
              </LinkButton>
            )}
            {canApply ? (
              <>
                {item.runId && <LinkButton onClick={openRun}>Review the changes</LinkButton>}
                <ActionButton primary onClick={apply} disabled={busy}>
                  Apply to this worktree
                </ActionButton>
              </>
            ) : (
              item.runId && (
                <ActionButton primary onClick={openRun}>
                  {writes ? 'Review the changes' : 'Read the answer'}
                </ActionButton>
              )
            )}
          </>
        )}
        {item.status === 'failed' && (
          <>
            {canUndo && (
              <LinkButton onClick={undo} disabled={busy}>
                Undo
              </LinkButton>
            )}
            {item.runId && <LinkButton onClick={openRun}>See what happened</LinkButton>}
            <ActionButton primary onClick={retry} disabled={busy}>
              Retry
            </ActionButton>
          </>
        )}
        {item.status === 'cancelled' && canUndo && (
          <ActionButton onClick={undo} disabled={busy}>
            Undo
          </ActionButton>
        )}
      </div>
    </div>
  );
}

/// Lines under the title start where the title does, past the status mark.
function Indent({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`pl-[26px] min-w-0 ${className}`}>{children}</div>;
}

function StatusMark({ status }: { status: OrchestrationItem['status'] }) {
  const base = 'w-4 h-4 rounded-full shrink-0 grid place-items-center text-[10px] font-bold leading-none';
  switch (status) {
    case 'running':
      return <span className={`${base} border-2 border-accent/30 border-t-accent animate-spin motion-reduce:animate-none`} aria-label="Running" />;
    case 'queued':
      return <span className={`${base} border-2 border-card-strong border-t-ink-faint animate-spin motion-reduce:animate-none`} aria-label="Queued" />;
    case 'proposed':
      return <span className={`${base} border-2 border-dashed border-amber-500`} aria-label="Waiting for your OK" />;
    case 'paused':
      return <span className={`${base} bg-amber-500 text-black`} aria-label="Needs you">!</span>;
    case 'done':
      return <span className={`${base} bg-emerald-500 text-black`} aria-label="Done">✓</span>;
    case 'failed':
      return <span className={`${base} bg-red-500 text-black`} aria-label="Failed">✕</span>;
    default:
      return <span className={`${base} bg-card-strong text-ink-faint`} aria-label="Stopped">–</span>;
  }
}

/// One dot per step: done, current (pulsing), still to come.
function StepDots({ count, at }: { count: number; at: number }) {
  return (
    <span className="inline-flex gap-[3px]" aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <span
          key={i}
          className={
            'w-1.5 h-1.5 rounded-full ' +
            (i < at ? 'bg-accent' : i === at ? 'bg-accent animate-pulse motion-reduce:animate-none' : 'bg-card-strong')
          }
        />
      ))}
    </span>
  );
}

function LinkButton({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="text-xs text-ink-muted hover:text-ink hover:underline disabled:opacity-50">
      {children}
    </button>
  );
}

function ActionButton({
  onClick,
  disabled,
  primary,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={
        'rounded-md px-3 py-1 text-xs font-medium border disabled:opacity-50 ' +
        (primary ? 'bg-accent border-accent text-white hover:bg-accent-600' : 'border-card-strong text-ink hover:border-ink-faint')
      }
    >
      {children}
    </button>
  );
}

/// The current time, ticking every 15s while `active`, for elapsed labels.
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function formatSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
