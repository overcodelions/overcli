import { useStore } from './store';
import { useFlowsStore } from './flowsStore';
import { useWorkersStore } from './workersStore';
import { fileFinderRootFor } from './fileEditorRoot';
import { isMac } from './platform';
import { findContainerPath } from './conversationLookup';
import { resolveNewConversationTarget } from './newConversationTarget';
import { navigateBack, navigateForward } from './navHistory';
import { useTerminalStore } from './terminalStore';

export type ShortcutGroup = 'Navigation' | 'View' | 'Conversation' | 'App' | 'Editor';

export interface ShortcutKey {
  key: string;
  mod?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export interface ShortcutDef {
  id: string;
  keys: ShortcutKey[];
  label: string;
  group: ShortcutGroup;
  skipInInput?: boolean;
  run: () => void;
  hidden?: boolean;
  // Documented in the help sheet but dispatched locally by the
  // owning component (e.g. file editor save needs local content).
  displayOnly?: boolean;
}

export function matches(e: KeyboardEvent, def: ShortcutDef): boolean {
  for (const k of def.keys) {
    const modPressed = e.metaKey || e.ctrlKey;
    if ((k.mod ?? false) !== modPressed) continue;
    if ((k.shift ?? false) !== e.shiftKey) continue;
    if ((k.alt ?? false) !== e.altKey) continue;
    if (e.key.toLowerCase() === k.key.toLowerCase()) return true;
  }
  return false;
}

export function formatShortcut(k: ShortcutKey): string {
  const mac = isMac();
  const parts: string[] = [];
  if (k.mod) parts.push(mac ? '⌘' : 'Ctrl');
  if (k.alt) parts.push(mac ? '⌥' : 'Alt');
  if (k.shift) parts.push(mac ? '⇧' : 'Shift');
  parts.push(displayKey(k.key, mac));
  return mac ? parts.join('') : parts.join('+');
}

export function formatShortcutDef(def: ShortcutDef): string {
  return formatShortcut(def.keys[0]!);
}

function displayKey(key: string, mac: boolean): string {
  switch (key) {
    case 'Backspace':
      return mac ? '⌫' : 'Backspace';
    case 'Enter':
      return mac ? '↵' : 'Enter';
    case 'Escape':
      return 'Esc';
    case 'ArrowUp':
      return '↑';
    case 'ArrowDown':
      return '↓';
    case 'ArrowLeft':
      return '←';
    case 'ArrowRight':
      return '→';
    case ' ':
      return 'Space';
  }
  return key.length === 1 ? key.toUpperCase() : key;
}

/// The folder the user is looking at: the explorer's root, the run or
/// worker on screen, else the selected conversation's project. Shared by ⌘P
/// and the terminal drawer so both open in the same place.
export function resolveHereRoot(): string | null {
  const state = useStore.getState();
  const flows = useFlowsStore.getState();
  const workers = useWorkersStore.getState();
  const activeRun = flows.activeRunId ? flows.runs[flows.activeRunId] : undefined;
  const convId = state.selectedConversationId;
  return fileFinderRootFor({
    detailMode: state.detailMode,
    explorerRootPath: state.explorerRootPath,
    runProjectPath: activeRun?.projectPath ?? null,
    workerFilesRoot: workers.selectedWorkerId
      ? (workers.filesRoot[workers.selectedWorkerId] ?? null)
      : null,
    // Flow participants aren't in the plain conversation index; without the
    // runs they resolve to nothing and ⌘P silently does nothing.
    conversationRoot: convId ? findContainerPath({ ...state, flowRuns: flows.runs }, convId) : null,
  });
}

/// Start a chat in the place the user is plainly in, and ask when there is no
/// such place. Shared by ⌘N and the sidebar's compose button so the two can
/// never land in different projects from the same standing state.
export function startNewConversationHere(): void {
  const state = useStore.getState();
  const target = resolveNewConversationTarget(state);
  if (!target) {
    // Places scope, not All: the question on screen is "which project", and a
    // palette opening on yesterday's chats makes the user retype the answer.
    state.openSheet({ type: 'quickSwitcher', scope: 'places' });
    return;
  }
  if (target.kind === 'workspace') state.startNewConversationInWorkspace(target.id);
  else state.startNewConversation(target.id);
}

// ⌘K belongs to the app shell (palette); the terminal drawer has ⌘J instead
// of taking it over.
export const SHORTCUTS: ShortcutDef[] = [
  {
    id: 'palette.open',
    keys: [{ key: 'k', mod: true }],
    label: 'Open command palette',
    group: 'Navigation',
    run: () => useStore.getState().openSheet({ type: 'quickSwitcher' }),
  },
  {
    id: 'file.finder',
    keys: [{ key: 'p', mod: true }],
    label: 'Find file in project',
    group: 'Navigation',
    run: () => {
      const root = resolveHereRoot();
      if (root) useStore.getState().openSheet({ type: 'fileFinder', rootPath: root });
    },
  },
  // Back/forward through the views you've visited. `mod` covers both Cmd
  // and Ctrl, so the arrow bindings are Ctrl+←/→ as well as ⌘←/→.
  //
  // The arrows yield inside text fields, where ⌘←/Ctrl+← already means
  // "jump to the start of the line" — the composer is where the cursor
  // almost always is, and stealing that would break typing. Browsers make
  // the same trade. The bracket bindings exist precisely to cover that
  // case: they mean nothing to a text field, so they work everywhere.
  {
    id: 'nav.back',
    keys: [{ key: 'ArrowLeft', mod: true }],
    label: 'Back to the previous view (or ⌘[ / Ctrl+[ while typing)',
    group: 'Navigation',
    skipInInput: true,
    run: () => navigateBack(),
  },
  {
    id: 'nav.forward',
    keys: [{ key: 'ArrowRight', mod: true }],
    label: 'Forward to the next view (or ⌘] / Ctrl+] while typing)',
    group: 'Navigation',
    skipInInput: true,
    run: () => navigateForward(),
  },
  {
    id: 'nav.backAlt',
    keys: [{ key: '[', mod: true }],
    label: 'Back to the previous view',
    group: 'Navigation',
    skipInInput: false,
    hidden: true,
    run: () => navigateBack(),
  },
  {
    id: 'nav.forwardAlt',
    keys: [{ key: ']', mod: true }],
    label: 'Forward to the next view',
    group: 'Navigation',
    skipInInput: false,
    hidden: true,
    run: () => navigateForward(),
  },
  {
    id: 'sidebar.toggle',
    keys: [{ key: '\\', mod: true }],
    label: 'Toggle sidebar',
    group: 'View',
    run: () => useStore.getState().toggleSidebar(),
  },
  {
    id: 'terminal.toggle',
    keys: [{ key: 'j', mod: true }],
    label: 'Show or hide the terminal',
    group: 'View',
    skipInInput: false,
    run: () => void useTerminalStore.getState().toggle(resolveHereRoot()),
  },
  {
    id: 'conversation.nextTab',
    keys: [{ key: 'Tab', mod: true }],
    label: 'Next conversation tab',
    group: 'Conversation',
    skipInInput: false,
    run: () => useStore.getState().cycleConversationTab(1),
  },
  {
    id: 'conversation.prevTab',
    keys: [{ key: 'Tab', mod: true, shift: true }],
    label: 'Previous conversation tab',
    group: 'Conversation',
    skipInInput: false,
    run: () => useStore.getState().cycleConversationTab(-1),
  },
  {
    // Registered as the File menu's Close Tab accelerator; main hands it to
    // closeActiveTab. Listed here so the help sheet shows it.
    id: 'tab.close',
    keys: [{ key: 'w', mod: true }],
    label: 'Close the tab you are on (⇧⌘W closes the window)',
    group: 'App',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'conversation.new',
    keys: [{ key: 'n', mod: true }],
    label: 'New conversation in the current project or workspace',
    group: 'Conversation',
    run: () => startNewConversationHere(),
  },
  {
    id: 'settings.open',
    keys: [{ key: ',', mod: true }],
    label: 'Open settings',
    group: 'App',
    run: () => useStore.getState().openSheet({ type: 'settings' }),
  },
  {
    id: 'shortcuts.help',
    keys: [
      { key: '?', shift: true },
      { key: '/', shift: true },
      // Also the Help menu's accelerator. The menu item deliberately does
      // NOT register it (see buildMenu) so the keystroke arrives here and
      // `skipInInput` can let CodeMirror keep Mod-/ for toggling comments.
      { key: '/', mod: true },
    ],
    label: 'Show keyboard shortcuts',
    group: 'App',
    skipInInput: true,
    run: () => useStore.getState().openSheet({ type: 'shortcutsHelp' }),
  },
  {
    id: 'sheet.close',
    keys: [{ key: 'Escape' }],
    label: 'Close sheet / overlay',
    group: 'App',
    skipInInput: false,
    run: () => {
      const state = useStore.getState();
      if (state.activeSheet) state.openSheet(null);
    },
  },
  {
    id: 'editor.save',
    keys: [{ key: 's', mod: true }],
    label: 'Save file',
    group: 'Editor',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'editor.saveAlt',
    keys: [{ key: 'Enter', mod: true }],
    label: 'Save file (alternate)',
    group: 'Editor',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'editor.toggleDiff',
    keys: [{ key: 'd', mod: true, shift: true }],
    label: 'Toggle Diff / File view',
    group: 'Editor',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'editor.goToDefinition',
    keys: [{ key: 'Click', mod: true }],
    label: 'Go to definition of the symbol under the cursor',
    group: 'Editor',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'editor.nextTab',
    keys: [{ key: 'ArrowRight', mod: true, alt: true }],
    label: 'Next / previous file tab (⌥⌘←)',
    group: 'Editor',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'editor.selectTab',
    keys: [{ key: '1', mod: true }],
    label: 'Jump to file tab 1-9',
    group: 'Editor',
    displayOnly: true,
    run: () => {},
  },
  {
    id: 'commit.submit',
    keys: [{ key: 'Enter', mod: true }],
    label: 'Commit (in commit dropdown)',
    group: 'Conversation',
    displayOnly: true,
    run: () => {},
  },
];
