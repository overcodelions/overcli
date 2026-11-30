import { useStore } from '../store';
import { useRunnerIsRunning } from '../runnersStore';
import { UUID } from '@shared/types';
import { Composer } from './Composer';
import { useChromeCommandGuard } from './ChromeCommandGuard';
import { useDesignCommandGuard } from './DesignCommandGuard';
import { ChromeToolFailureNotice } from './BrowserSetupHint';
import { useConversation, useConversationRoot, useSlashCommands } from '../hooks';
import { projectPathsForConversation, serviceWorkspaceIdsForConversation } from '../conversationLookup';
import { useEffect, useMemo } from 'react';
import { useWorkersStore } from '../workersStore';
import { useOrchestratorStore } from '../orchestratorStore';
import { holdingWorker, parseWorkerMention, runHoldingCheckout, workersInScope } from '@shared/workerMentions';
import { useFlowsStore } from '../flowsStore';

export function InputBar({ conversationId }: { conversationId: UUID }) {
  const send = useStore((s) => s.send);
  const stop = useStore((s) => s.stop);
  const askWorker = useStore((s) => s.askWorker);
  const setChrome = useStore((s) => s.setChrome);
  const globalChrome = useStore((s) => s.settings.claudeChrome ?? false);
  const isRunning = useRunnerIsRunning(conversationId);
  const rootPath = useConversationRoot(conversationId);
  const conv = useConversation(conversationId);
  const projects = useStore((s) => s.projects);
  const workspaces = useStore((s) => s.workspaces);
  const serviceWorkspaceIds = useMemo(
    () => serviceWorkspaceIdsForConversation({ projects, workspaces }, conversationId),
    [projects, workspaces, conversationId],
  );
  // Workers scoped to one of this thread's projects can be asked with
  // `@worker:Name`. The roster loads lazily the first time a thread opens.
  const workers = useWorkersStore((s) => s.workers);
  const workersLoaded = useWorkersStore((s) => s.loaded);
  useEffect(() => {
    if (!workersLoaded) void useWorkersStore.getState().reload();
  }, [workersLoaded]);
  const mentionableWorkers = useMemo(
    () => workersInScope(Object.values(workers), projectPathsForConversation({ projects, workspaces }, conversationId)),
    [workers, projects, workspaces, conversationId],
  );
  // On a worktree, a draft that mentions a worker shows where it'll work.
  const setWorkerPlace = useStore((s) => s.setWorkerPlace);
  const draft = useStore((s) => s.conversationDrafts[conversationId] ?? '');
  const onWorktree = !!conv?.worktreePath && !!conv?.branchName;
  const showPlace = onWorktree && draft.includes('@worker:');
  const place = conv?.workerPlace ?? 'here';
  // A worker changing this worktree holds the thread's agent until it's done.
  const batches = useOrchestratorStore((s) => s.orchestrations);
  // …and so does any worker run changing files in this thread's checkout,
  // however it was started: a desk run, a schedule, Slack.
  const flowRuns = useFlowsStore((s) => s.runs);
  const holder = useMemo(() => {
    const asked = holdingWorker(conv?.workerAsks, batches);
    if (asked) return asked;
    const workerId = runHoldingCheckout(Object.values(flowRuns), rootPath);
    return workerId ? workers[workerId]?.name ?? 'A worker' : null;
  }, [conv?.workerAsks, batches, flowRuns, rootPath, workers]);
  const slashCommands = useSlashCommands(conv?.primaryBackend, conversationId);
  const hasSlash = slashCommands.length > 0;
  // `/chrome <prose>` never reaches the model — rewrite it, or offer the
  // switch when the browser tools aren't attached.
  const chrome = useChromeCommandGuard({
    backend: conv?.primaryBackend,
    chromeOn: conv?.chrome ?? globalChrome,
    enableChrome: () => setChrome(conversationId, true),
    send: (prompt) => void send(conversationId, prompt),
  });
  // `/design` with artifacts off only reaches the consent stub; offer the
  // setting before sending instead of after a confusing reply.
  const design = useDesignCommandGuard({
    backend: conv?.primaryBackend,
    send: chrome.send,
  });
  // A message that `@worker:`s someone in scope goes to that worker, not the
  // thread's agent. Its reply comes back inline and reaches the agent as
  // context on the next turn.
  const onSend: typeof design.send = (prompt, ...rest) => {
    const hit = parseWorkerMention(prompt, mentionableWorkers);
    if (hit) {
      const w = hit.worker;
      void askWorker(
        conversationId,
        { id: w.id, name: w.name, projectPath: w.projectPath, runsInCheckout: w.caps?.runIn === 'cwd' },
        hit.question,
      );
      return;
    }
    return design.send(prompt, ...rest);
  };

  return (
    <>
      {chrome.banner}
      {design.banner}
      {conv?.primaryBackend === 'claude' && <ChromeToolFailureNotice conversationId={conversationId} />}
      {holder && (
        <div className="mx-3 mb-1.5 rounded-md bg-amber-500/10 text-amber-500 text-xs px-3 py-1.5">
          {holder} is changing files in this checkout. This thread's agent waits until it's done, so the two don't edit the same files. Stop it from its card or its desk to carry on now.
        </div>
      )}
      {showPlace && !holder && (
        <div className="mx-3 mb-1.5 flex items-center gap-1.5 text-xs text-ink-faint min-w-0">
          <span className="shrink-0">The worker works</span>
          {(['here', 'branch'] as const).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setWorkerPlace(conversationId, p)}
              className={
                'rounded-full px-2 py-0.5 border shrink-0 ' +
                (place === p ? 'border-accent text-ink bg-accent/10' : 'border-card-strong hover:text-ink-muted')
              }
            >
              {p === 'here' ? 'in this worktree' : 'on its own branch'}
            </button>
          ))}
          <span className="font-mono truncate">{conv?.branchName}</span>
        </div>
      )}
      <Composer
        draftKey={conversationId}
        variant="compact"
        isRunning={isRunning}
        rootPath={rootPath ?? undefined}
        serviceWorkspaceIds={serviceWorkspaceIds}
        workerMentions={mentionableWorkers}
        disabled={!!holder}
        disabledPlaceholder={holder ? `${holder} is changing files in this checkout…` : undefined}
        slashCommands={design.annotate(slashCommands)}
        autoFocus
        onSend={onSend}
        onStop={() => void stop(conversationId)}
        placeholder={hasSlash ? 'Message… (type / for commands)' : 'Message…'}
      />
    </>
  );
}
