// Who is changing files in a thread's checkout right now.
//
// While a worker's run writes there, the thread's own agent waits, and no
// other piece of work is started there: two writers in one checkout
// interleave their edits and commits. The composer and each worker card
// read the answer here, as one name (or null), so they re-render when it
// changes and not on every update to any batch or run in the app.

import type { UUID } from '@shared/types';
import { holdingWorker, runHoldingCheckout, type WorkerAsk } from '@shared/workerMentions';
import { findConversation } from './conversationLookup';
import { useFlowsStore } from './flowsStore';
import { useConversationRoot } from './hooks';
import { useOrchestratorStore } from './orchestratorStore';
import { useStore } from './store';
import { useWorkersStore } from './workersStore';

/// The worker holding this thread's checkout, by name: one asked from the
/// thread whose work is running, queued or paused there, or any worker run
/// changing files there however it was started (a desk run, a schedule,
/// Slack). Null when nobody is.
export function useCheckoutHolder(conversationId: UUID): string | null {
  const asks = useStore((s) => findConversation(s, conversationId)?.workerAsks);
  const rootPath = useConversationRoot(conversationId);
  const asked = useOrchestratorStore((s) => holdingWorker(asks, s.orchestrations));
  const running = useFlowsStore((s) => runHoldingCheckout(Object.values(s.runs), rootPath));
  const runningName = useWorkersStore((s) => (running ? s.workers[running]?.name : undefined));
  return asked ?? (running ? runningName ?? 'A worker' : null);
}

/// The same answer outside React, for the moment an ask is sent.
export function checkoutHolderNow(asks: readonly WorkerAsk[] | undefined, rootPath: string | null): string | null {
  const asked = holdingWorker(asks, useOrchestratorStore.getState().orchestrations);
  if (asked) return asked;
  const running = runHoldingCheckout(Object.values(useFlowsStore.getState().runs), rootPath);
  return running ? useWorkersStore.getState().workers[running]?.name ?? 'A worker' : null;
}
