import { currentTabKey, useStore } from './store';
import { fileName } from './tabLabels';

/// What ⌘W (File › Close Tab) closes in the main window. Main sends it here
/// instead of closing the window, so it has to pick "the tab you are on":
///
/// 1. an open sheet, which sits on top of everything;
/// 2. the file tab, when focus is inside the file editor;
/// 3. the conversation or run tab you are looking at;
/// 4. failing that, the open file tab.
///
/// With nothing to close it does nothing — never the window.
export function closeActiveTab(): void {
  const s = useStore.getState();
  if (s.activeSheet) {
    s.openSheet(null);
    return;
  }
  const active = document.activeElement;
  const inEditor = active instanceof HTMLElement && !!active.closest('[data-file-editor]');
  if (inEditor && closeFileTab()) return;
  const key = currentTabKey();
  if (key && s.conversationTabs.includes(key)) {
    s.closeConversationTab(key);
    return;
  }
  closeFileTab();
}

/// Closes the open file tab, asking first if it has unsaved edits — the
/// same prompt as the tab's own × button. False when no file is open.
function closeFileTab(): boolean {
  const s = useStore.getState();
  const path = s.openFilePath;
  if (!path) return false;
  if (s.dirtyFiles[path] && !window.confirm(`Discard unsaved changes to ${fileName(path)}?`)) return true;
  s.closeTab(path);
  return true;
}
