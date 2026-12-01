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
import {
  ASK_RESTORE_KEY,
  formatWorkerMention,
  isWritingItem,
  latestRestorePoint,
  sharingRestorePoint,
  snapshotsToDrop,
  worksInThreadCheckout,
  type WorkerAsk,
} from '@shared/workerMentions';
import { checkoutHolderNow, useCheckoutHolder } from '../checkoutHolder';
import { Markdown } from './Markdown';
import { openPathWithHighlight, useOpenFile } from '../openFile';
import { WorkerAvatar } from './workers/WorkerAvatar';

/// How long an ask can sit unanswered before the card stops promising a
/// reply. The engine keeps going; the card just says where to look.
const STALE_ASK_MS = 15 * 60_000;

/// A worker asked from this thread with `@worker:`, as one card: who was
/// asked and where it works, its reply, and each piece of work it took on,
/// followed live, with one row of actions per piece.
export function WorkerAskCard({ conversationId, askId }: { conversationId: string; askId: string }) {
  const ask = useStore((s) => findConversation(s, conversationId)?.workerAsks?.find((a) => a.id === askId));
  const worker = useWorkersStore((s) => (ask ? s.workers[ask.workerId] : undefined));
  const batch = useOrchestratorStore((s) => (ask?.orchestrationId ? s.orchestrations[ask.orchestrationId] : undefined));
  const worktreePath = useStore((s) => findConversation(s, conversationId)?.worktreePath);
  // File names in the reply open in the editor, as in the agent's replies:
  // the worker answered from this thread's checkout, so its paths resolve here.
  const openFile = useOpenFile();
  const [answerNote, setAnswerNote] = useState<string | null>(null);
  const [answerBusy, setAnswerBusy] = useState(false);
  if (!ask) return null;
  // The answer itself changed files: Undo reverses just that change (the
  // difference between the saves either side of the answer), keeping what
  // anyone else changed since. Once only.
  const answerChange = ask.answerChange;
  const canUndoAnswer = !!answerChange && worksInThreadCheckout(ask.place) && !ask.undone?.includes(ASK_RESTORE_KEY);
  const undoAnswer = async () => {
    if (!answerChange || !worksInThreadCheckout(ask.place)) return;
    if (
      !window.confirm(
        `Undo the changes ${ask.workerName} made while answering? Anything changed since, by you or the thread's agent, is kept. ` +
          'If the same lines were changed again, nothing is undone.',
      )
    )
      return;
    setAnswerBusy(true);
    try {
      const res = await window.overcli.invoke('git:revertSnapshotChange', {
        cwd: ask.place.worktreePath,
        before: answerChange.before,
        after: answerChange.after,
      });
      if (res.ok) {
        const cur = findConversation(useStore.getState(), conversationId)?.workerAsks?.find((a) => a.id === ask.id);
        useStore.getState().patchWorkerAsk(conversationId, ask.id, { undone: [...(cur?.undone ?? []), ASK_RESTORE_KEY] });
        setAnswerNote('Put back.');
      } else {
        setAnswerNote(res.error);
      }
    } finally {
      setAnswerBusy(false);
    }
  };
  const stale = ask.status === 'asking' && Date.now() - ask.askedAt > STALE_ASK_MS;
  // Focusing the desk only sets it up inside the Workers pane; the pane has
  // to be shown too. Through navigateToTab so Back returns here.
  // A plain message goes to the thread's agent. Replying to the worker means
  // starting the message with its mention: put that in the box and focus it.
  // A follow-up in the same thread continues the worker's conversation.
  const startReply = () => {
    const mention = `${formatWorkerMention(ask.workerName)} `;
    const s = useStore.getState();
    const draft = s.conversationDrafts[conversationId] ?? '';
    if (!draft.startsWith(mention)) s.setDraft(conversationId, mention + draft);
    requestAnimationFrame(() => {
      const boxes = document.querySelectorAll('textarea');
      const el = boxes[boxes.length - 1];
      if (el instanceof HTMLTextAreaElement) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  };
  // One of the answers the worker offered: send it straight back to it.
  const answerWith = (choice: string) =>
    void useStore
      .getState()
      .askWorker(
        conversationId,
        { id: ask.workerId, name: ask.workerName, projectPath: worker?.projectPath, runsInCheckout: worker?.caps?.runIn === 'cwd' },
        choice,
      );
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
        {ask.status === 'answered' && (
          <Markdown
            source={ask.reply?.trim() || `${ask.workerName} had nothing to add.`}
            onOpenPath={(p) => openPathWithHighlight(p, openFile)}
          />
        )}
        {/* The answers it offered, as whole-width options: they're often a
            sentence each, which reads badly as a row of pills. */}
        {ask.status === 'answered' && !!ask.choices?.length && (
          <div className="mt-3 flex flex-col gap-1.5">
            {ask.choices.map((choice) => (
              <button
                key={choice}
                type="button"
                onClick={() => answerWith(choice)}
                title={`Send this to ${ask.workerName}`}
                className="group flex items-center gap-2.5 w-full text-left rounded-lg border border-card-strong bg-surface px-3 py-1.5 text-[13px] text-ink hover:border-accent hover:bg-accent/5"
              >
                <span className="flex-1 min-w-0">{choice}</span>
                <span aria-hidden className="text-ink-faint group-hover:text-accent">→</span>
              </button>
            ))}
          </div>
        )}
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

      {(ask.status === 'answered' || ask.status === 'failed' || stale) && (
        <div className="flex items-center gap-2 flex-wrap border-t border-card px-3.5 py-2">
          {/* A plain message goes to the thread's agent; this starts one to the worker. */}
          <button
            type="button"
            onClick={startReply}
            className="inline-flex items-center gap-1.5 rounded-md border border-card-strong bg-surface-elevated px-2.5 py-1 text-xs font-medium text-ink hover:border-accent hover:text-accent"
          >
            <span aria-hidden>↩</span>
            Reply to {ask.workerName}
          </button>
          {!items.length && !!ask.proposed && (
            <span className="text-xs text-ink-faint">
              Proposed {ask.proposed} piece{ask.proposed === 1 ? '' : 's'} of work
              {ask.started ? ` · ${ask.started} started` : ''}
            </span>
          )}
          <span className="ml-auto flex items-center gap-3.5">
            {answerChange && !ask.undone?.includes(ASK_RESTORE_KEY) && !answerNote && (
              <span className="text-xs text-ink-faint">Changed files while answering</span>
            )}
            {answerNote && <span className="text-xs text-ink-faint">{answerNote}</span>}
            {canUndoAnswer && (
              <LinkButton onClick={() => void undoAnswer()} disabled={answerBusy}>
                Undo its changes
              </LinkButton>
            )}
            {!items.length && <LinkButton onClick={openDesk}>Open on desk</LinkButton>}
          </span>
        </div>
      )}
    </div>
  );
}

type ActionResult = { ok: true } | { ok: false; error: string };

/// The thread's asks as they are this instant, for work done after an await.
function threadAsksNow(conversationId: string): WorkerAsk[] | undefined {
  return findConversation(useStore.getState(), conversationId)?.workerAsks;
}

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
  // point, and not while a worker is still changing the checkout. Nothing
  // more is started there meanwhile either: Start and Retry wait for it.
  const threadAsks = useStore((s) => findConversation(s, conversationId)?.workerAsks);
  const latest = useMemo(() => latestRestorePoint(threadAsks), [threadAsks]);
  const holder = useCheckoutHolder(conversationId);
  const held = !!holder;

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
  // Working here: save the worktree as it is right now, so Undo puts back
  // what you had when you pressed Start (or Retry, which runs it again in
  // the same files and gets a save of its own). No save, no start: running
  // in your checkout without a way back is the thing Undo exists to avoid.
  // Not while another worker is still changing it either: the save would
  // catch that work half done.
  const saveFirst = async (): Promise<ActionResult> => {
    if (!here || !worksInThreadCheckout(ask.place)) return { ok: true };
    const cwd = ask.place.worktreePath;
    if (checkoutHolderNow(threadAsksNow(conversationId), cwd)) return { ok: false, error: 'Another worker is still changing these files. Not started.' };
    const snap = await window.overcli.invoke('git:snapshotWorktree', { cwd });
    if (!snap.ok) return { ok: false, error: `${snap.error} Not started.` };
    const cur = threadAsksNow(conversationId)?.find((a) => a.id === ask.id);
    const replaced = cur?.restorePoints?.[candidateId]?.commit;
    useStore.getState().patchWorkerAsk(conversationId, ask.id, {
      restorePoints: { ...(cur?.restorePoints ?? {}), [candidateId]: snap.snapshot },
      undone: (cur?.undone ?? []).filter((id) => id !== candidateId),
    });
    // The save this one replaced, if nothing else still needs it.
    const spare = replaced ? snapshotsToDrop(threadAsksNow(conversationId), [replaced]) : [];
    if (spare.length) void window.overcli.invoke('git:dropWorktreeSnapshots', { cwd, commits: spare }).catch(() => undefined);
    return { ok: true };
  };
  const start = () =>
    act(async () => {
      const saved = await saveFirst();
      if (!saved.ok) return saved;
      return window.overcli.invoke('orchestrator:approveBatch', { id: batch.id, approve: [{ candidateId }], keepUnpicked: true });
    });
  const decline = () => act(() => window.overcli.invoke('orchestrator:rejectItem', { id: batch.id, candidateId }));
  // This piece only: the rest of what the worker took on carries on.
  const stop = () => act(() => window.overcli.invoke('orchestrator:abortItem', { id: batch.id, candidateId }));
  const retry = () =>
    act(async () => {
      const saved = await saveFirst();
      if (!saved.ok) return saved;
      return window.overcli.invoke('orchestrator:retry', { id: batch.id, candidateId });
    });
  const undo = () => {
    const snapshot = ask.restorePoints?.[candidateId];
    if (!worksInThreadCheckout(ask.place) || !snapshot) return;
    const cwd = ask.place.worktreePath;
    // Pieces that started on their own with the ask share one save, taken
    // before any of them: putting it back undoes them together.
    const sharing = sharingRestorePoint(threadAsks, snapshot.commit);
    const others = batch.items.filter((i) => i.candidate.id !== candidateId && sharing.some((s) => s.candidateIds.includes(i.candidate.id)));
    if (
      !window.confirm(
        `Put this worktree back the way it was before ${ask.workerName} started "${item.candidate.title}"? ` +
          (others.length ? `That also undoes ${others.map((i) => `"${i.candidate.title}"`).join(', ')}, started at the same time. ` : '') +
          'Everything changed since is discarded, including your own edits and any commits on top. Ignored files are left as they are.',
      )
    )
      return;
    void act(async () => {
      const res = await window.overcli.invoke('git:restoreWorktreeSnapshot', { cwd, snapshot });
      if (res.ok) {
        // Every piece on that save is undone with it: none offers it again.
        for (const { askId, candidateIds } of sharingRestorePoint(threadAsksNow(conversationId), snapshot.commit)) {
          const cur = threadAsksNow(conversationId)?.find((a) => a.id === askId);
          useStore.getState().patchWorkerAsk(conversationId, askId, { undone: [...new Set([...(cur?.undone ?? []), ...candidateIds])] });
        }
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
            {here && held && <span className="text-xs text-ink-faint">Waits until {holder} is done here</span>}
            <ActionButton primary onClick={start} disabled={busy || (here && held)}>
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
            <ActionButton primary onClick={retry} disabled={busy || (here && held)}>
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
