// Bulk archive leaves pinned chats where they are.

import { expect, it, vi } from 'vitest';
import type { Conversation, Project, Workspace } from '@shared/types';

(globalThis as unknown as { window: unknown }).window = {
  overcli: { invoke: vi.fn(async () => undefined), onMainEvent: () => () => {} },
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { useStore } = await import('./store');

const chats = () => ['kept', 'old'].map((id) => ({ id, name: id }) as Conversation);

it('archives everything idle except what is pinned, in a project and a workspace', async () => {
  useStore.setState((s) => ({
    projects: [{ id: 'p', name: 'acme', path: '/acme', conversations: chats() } as Project],
    workspaces: [{ id: 'w', name: 'globex', rootPath: '/globex', conversations: chats() } as unknown as Workspace],
    selectedConversationId: null,
    settings: { ...s.settings, pinnedWork: ['kept'] },
  }));
  expect(await useStore.getState().archiveInactiveInProject('p')).toBe(1);
  expect(await useStore.getState().archiveInactiveInWorkspace('w')).toBe(1);
  const { projects, workspaces } = useStore.getState();
  for (const convs of [projects[0].conversations, workspaces[0].conversations!]) {
    expect(convs.map((c) => !!c.hidden)).toEqual([false, true]);
  }
});
