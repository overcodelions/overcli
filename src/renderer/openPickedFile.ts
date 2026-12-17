// File → Open File…: put a file picked from disk in front of the user,
// whatever view they picked it from.

import { isEverydayProject } from '@shared/everydayProjects';
import { fileScopeKeyFor } from './fileScope';
import { useFlowsStore } from './flowsStore';
import { useStore } from './store';

/// Views that already show an open file beside them. The documents grid does
/// not: it only shows a file opened from the grid itself.
function showsOpenFiles(): boolean {
  const { detailMode, explorerRootPath, projects } = useStore.getState();
  if (detailMode === 'explorer') {
    return !projects.some((p) => p.path === explorerRootPath && isEverydayProject(p));
  }
  return detailMode === 'conversation' || detailMode === 'flows' || detailMode === 'workers';
}

export function openPickedFiles(paths: readonly string[]): void {
  if (paths.length === 0) return;
  if (useStore.getState().compareDirty && !window.confirm('Discard the unsaved changes in this comparison?')) return;
  if (!showsOpenFiles()) {
    // Stats, Services and the rest have nowhere to put a file, so go to the
    // chat, or the start page when none is selected.
    useStore.setState((s) => ({
      detailMode: 'conversation' as const,
      explorerRootPath: s.selectedConversationId ? s.explorerRootPath : null,
    }));
    const s = useStore.getState();
    // `useFileScope` would do this after the next render, and swap out the
    // file opened below.
    s.switchFileScope(
      fileScopeKeyFor({
        detailMode: s.detailMode,
        selectedConversationId: s.selectedConversationId,
        explorerRootPath: s.explorerRootPath,
        activeRunId: useFlowsStore.getState().activeRunId ?? null,
        selectedWorkerId: null,
      }),
    );
  }
  for (const path of paths) useStore.getState().openFile(path);
}

export async function pickAndOpenFiles(): Promise<void> {
  openPickedFiles((await window.overcli.invoke('fs:pickFiles')) ?? []);
}
