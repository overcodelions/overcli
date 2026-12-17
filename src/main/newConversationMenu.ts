import type { MenuItemConstructorOptions } from 'electron';
import type { MenuCommand, UUID, Workspace } from '../shared/types';

type MenuWorkspace = Pick<Workspace, 'id' | 'name'>;

/// File → New Conversation In. Workspaces are listed by name; projects can run
/// to dozens, so they sit behind the searchable picker instead.
export function newConversationInItems(
  workspaces: readonly MenuWorkspace[],
  run: (command: MenuCommand, workspaceId?: UUID) => void,
): MenuItemConstructorOptions[] {
  const sorted = [...workspaces].sort((a, b) => a.name.localeCompare(b.name));
  return [
    ...sorted.map((w): MenuItemConstructorOptions => ({
      // A single `&` in a menu label marks a shortcut letter and is dropped.
      label: w.name.replace(/&/g, '&&'),
      click: () => run('newConversationInWorkspace', w.id),
    })),
    ...(sorted.length > 0 ? [{ type: 'separator' } as MenuItemConstructorOptions] : []),
    { label: 'Scratch Folder', click: () => run('newConversationInScratch') },
    { label: 'Choose a Project…', click: () => run('newConversationChoosePlace') },
  ];
}

/// What the submenu depends on. Workspaces are saved on every message sent in
/// one, and the menu only needs rebuilding when this changes.
export function newConversationMenuKey(workspaces: readonly MenuWorkspace[]): string {
  return JSON.stringify(workspaces.map((w) => [w.id, w.name]));
}
