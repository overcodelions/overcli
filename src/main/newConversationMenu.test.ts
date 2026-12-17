import { describe, expect, it, vi } from 'vitest';
import { newConversationInItems, newConversationMenuKey } from './newConversationMenu';

const click = (item: { click?: unknown }) => (item.click as () => void)();

describe('newConversationInItems', () => {
  it('lists workspaces by name, then scratch and the project picker', () => {
    const run = vi.fn();
    const items = newConversationInItems(
      [
        { id: 'w2', name: 'Globex' },
        { id: 'w1', name: 'acme R&D' },
      ],
      run,
    );
    expect(items.map((i) => i.label ?? i.type)).toEqual([
      'acme R&&D',
      'Globex',
      'separator',
      'Scratch Folder',
      'Choose a Project…',
    ]);
    click(items[0]!);
    expect(run).toHaveBeenLastCalledWith('newConversationInWorkspace', 'w1');
    click(items[3]!);
    expect(run).toHaveBeenLastCalledWith('newConversationInScratch');
  });

  it('opens on scratch when there are no workspaces', () => {
    expect(newConversationInItems([], vi.fn())[0]!.label).toBe('Scratch Folder');
  });
});

describe('newConversationMenuKey', () => {
  it('changes on a rename and not on anything else', () => {
    const ws = { id: 'w1', name: 'acme' };
    expect(newConversationMenuKey([{ ...ws, conversations: [] } as never])).toBe(newConversationMenuKey([ws]));
    expect(newConversationMenuKey([{ ...ws, name: 'Initech' }])).not.toBe(newConversationMenuKey([ws]));
  });
});
