import { useStore } from '../store';
import { findConversation } from '../conversationLookup';
import { useWorkersStore } from '../workersStore';
import { Markdown } from './Markdown';
import { WorkerAvatar } from './workers/WorkerAvatar';

/// How long an ask can sit unanswered before the card stops promising a
/// reply. The engine keeps going; the card just says where to look.
const STALE_ASK_MS = 15 * 60_000;

/// A worker asked from this thread with `@worker:`: the question, the
/// worker's inline reply, and any work it proposed while answering.
export function WorkerAskCard({ conversationId, askId }: { conversationId: string; askId: string }) {
  const ask = useStore((s) => findConversation(s, conversationId)?.workerAsks?.find((a) => a.id === askId));
  const worker = useWorkersStore((s) => (ask ? s.workers[ask.workerId] : undefined));
  if (!ask) return null;
  const openDesk = () => useWorkersStore.getState().openWorkerDesk(ask.workerId);
  const stale = ask.status === 'asking' && Date.now() - ask.askedAt > STALE_ASK_MS;

  return (
    <div className="my-3 flex flex-col gap-1.5 w-full min-w-0">
      <div className="flex items-center gap-2 text-xs text-ink-faint">
        {worker ? (
          <WorkerAvatar worker={worker} size="xs" live={ask.status === 'asking' && !stale} />
        ) : (
          <span className="w-5 h-5 rounded-full bg-accent/20 text-accent grid place-items-center font-semibold text-[10px]">
            {ask.workerName.slice(0, 1).toUpperCase()}
          </span>
        )}
        <span className="font-medium text-ink">{ask.workerName}</span>
        <span className="rounded px-1.5 bg-card-strong text-[10px]">asked with @</span>
        {ask.question && <span className="truncate">“{ask.question}”</span>}
      </div>
      <div className="rounded-lg border border-card-strong bg-surface-elevated px-3 py-2 text-sm">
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
        {ask.status === 'answered' && <Markdown source={ask.reply?.trim() || `${ask.workerName} had nothing to add.`} />}
      </div>
      {(ask.status === 'answered' || stale) && (
        <div className="flex items-center gap-3 text-xs text-ink-faint">
          {!!ask.proposed && (
            <span>
              Proposed {ask.proposed} piece{ask.proposed === 1 ? '' : 's'} of work
              {ask.started ? ` · ${ask.started} started` : ' · waiting for your OK'}
            </span>
          )}
          <button type="button" onClick={openDesk} className="text-accent hover:underline">
            Open {ask.workerName}'s desk
          </button>
        </div>
      )}
    </div>
  );
}
