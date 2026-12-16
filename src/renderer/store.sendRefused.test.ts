// A send the main process turns away emits no event, so the chat has to show
// the reason itself and drop the running state it set optimistically.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '@shared/types';

let sendResult: () => unknown = () => ({ ok: true });
(globalThis as unknown as { window: unknown }).window = {
  overcli: {
    invoke: vi.fn(async (channel: string) => (channel === 'runner:send' ? sendResult() : undefined)),
    onMainEvent: () => () => {},
  },
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { useStore } = await import('./store');
const { useRunnersStore } = await import('./runnersStore');

const runner = () => useRunnersStore.getState().runners['conv-1'];

beforeEach(() => {
  useRunnersStore.setState({ runners: {} });
  useStore.setState({
    workspaces: [],
    projects: [
      {
        id: 'proj-1',
        name: 'proj',
        path: '/repo',
        conversations: [
          {
            id: 'conv-1',
            name: 'chat',
            createdAt: 1,
            totalCostUSD: 0,
            turnCount: 0,
            currentModel: 'gpt-6.2-astra',
            codexModel: 'gpt-6.2-astra',
            permissionMode: 'default',
            primaryBackend: 'codex',
          },
        ],
      } as unknown as Project,
    ],
  });
});

describe('send, refused by the main process', () => {
  it('shows the reason and stops the running state', async () => {
    sendResult = () => ({ ok: false, error: 'Its worktree is being tidied away.' });
    await useStore.getState().send('conv-1', 'hello');
    expect(runner()).toMatchObject({ errorMessage: 'Its worktree is being tidied away.', isRunning: false });
    expect(runner().events).toHaveLength(1);
  });

  it('says to restart when only the main process lacks the model', async () => {
    sendResult = () => ({ ok: false, error: 'Model "gpt-6.2-astra" is not supported for backend "codex".' });
    await useStore.getState().send('conv-1', 'hello');
    expect(runner().errorMessage).toContain('Restart Overcli');
  });

  it('reports a send that throws', async () => {
    sendResult = () => {
      throw new Error('disk full');
    };
    await useStore.getState().send('conv-1', 'hello');
    expect(runner()).toMatchObject({ errorMessage: 'disk full', isRunning: false });
  });

  it('leaves a turn already going alone', async () => {
    useRunnersStore.getState().patchRunner('conv-1', { isRunning: true, activityLabel: 'Reading…' });
    sendResult = () => ({ ok: false, error: 'nope' });
    await useStore.getState().send('conv-1', 'and this');
    expect(runner()).toMatchObject({ errorMessage: 'nope', isRunning: true, activityLabel: 'Reading…' });
  });

  it('keeps running when the send is accepted', async () => {
    sendResult = () => ({ ok: true });
    await useStore.getState().send('conv-1', 'hello');
    expect(runner()).toMatchObject({ errorMessage: undefined, isRunning: true });
  });

  const conv = () => useStore.getState().projects[0].conversations[0];
  const forked = () =>
    useStore.setState((s) => ({ projects: s.projects.map((p) => ({ ...p, conversations: p.conversations.map((c) => ({ ...c, forkPreamble: 'EARLIER THREAD' })) })) }));

  it('keeps a fork\'s history when the send is refused', async () => {
    forked();
    sendResult = () => ({ ok: false, error: 'nope' });
    await useStore.getState().send('conv-1', 'hello');
    expect(conv().forkPreamble).toBe('EARLIER THREAD');
  });

  it('drops a fork\'s history once the send is accepted', async () => {
    forked();
    sendResult = () => ({ ok: true });
    await useStore.getState().send('conv-1', 'hello');
    expect(conv().forkPreamble).toBeUndefined();
  });

  it('shows the switched-to model once the next turn starts, and the old one if it is refused', async () => {
    useRunnersStore.getState().patchRunner('conv-1', { currentModel: 'gpt-6.2-astra' });
    await useStore.getState().setBackendModel('conv-1', 'codex', 'gpt-6-luna');
    sendResult = () => ({ ok: false, error: 'nope' });
    await useStore.getState().send('conv-1', 'hello');
    expect(runner().currentModel).toBe('gpt-6.2-astra');
    sendResult = () => ({ ok: true });
    await useStore.getState().send('conv-1', 'hello');
    expect(runner().currentModel).toBe('gpt-6-luna');
  });
});
