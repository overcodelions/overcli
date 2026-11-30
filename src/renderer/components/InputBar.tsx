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
import { parseWorkerMention, workersInScope } from '@shared/workerMentions';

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
      void askWorker(conversationId, hit.worker, hit.question);
      return;
    }
    return design.send(prompt, ...rest);
  };

  return (
    <>
      {chrome.banner}
      {design.banner}
      {conv?.primaryBackend === 'claude' && <ChromeToolFailureNotice conversationId={conversationId} />}
      <Composer
        draftKey={conversationId}
        variant="compact"
        isRunning={isRunning}
        rootPath={rootPath ?? undefined}
        serviceWorkspaceIds={serviceWorkspaceIds}
        workerMentions={mentionableWorkers}
        slashCommands={design.annotate(slashCommands)}
        autoFocus
        onSend={onSend}
        onStop={() => void stop(conversationId)}
        placeholder={hasSlash ? 'Message… (type / for commands)' : 'Message…'}
      />
    </>
  );
}
