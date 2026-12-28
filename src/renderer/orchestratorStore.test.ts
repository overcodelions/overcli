import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The renderer store calls window.overcli.invoke for IPC. Stub the global
// before importing so the module load doesn't crash in the Node test env.
const mockInvoke = vi.fn();
(globalThis as unknown as Record<string, unknown>).window = {
  overcli: { invoke: mockInvoke },
};

import { useOrchestratorStore } from './orchestratorStore';

/// Flush the fire-and-forget recordRecentPrompt promise chain (it runs after
/// propose resolves, off the awaited path).
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockInvoke.mockReset();
  mockInvoke.mockImplementation((channel: string, args: { text?: string }) => {
    switch (channel) {
      case 'orchestrator:propose':
        return Promise.resolve({ ok: true, reply: 'summary + candidates', candidates: [] });
      case 'orchestrator:recordRecentPrompt':
        return Promise.resolve([{ text: args.text, lastUsedAt: 1 }]);
      case 'orchestrator:deleteRecentPrompt':
        return Promise.resolve([]);
      default:
        return Promise.resolve(undefined);
    }
  });
  useOrchestratorStore.setState({
    projectPath: '/tmp/project',
    turns: [],
    candidates: [],
    itemConfig: {},
    proposing: false,
    producerError: null,
    recentPrompts: [],
    // Fresh store defaults — restore between tests so the restoreDefaults specs
    // don't depend on run order.
    runIn: 'worktree',
    maxConcurrent: 2,
    openPrOnFinish: true,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('orchestratorStore — recent prompts', () => {
  it('records a fresh ask and stores the returned list', async () => {
    await useOrchestratorStore.getState().propose('find the small docs fixes');
    await flush();
    expect(mockInvoke).toHaveBeenCalledWith('orchestrator:recordRecentPrompt', {
      text: 'find the small docs fixes',
    });
    expect(useOrchestratorStore.getState().recentPrompts).toEqual([
      { text: 'find the small docs fixes', lastUsedAt: 1 },
    ]);
  });

  it('does NOT record a refinement (a turn that builds on a prior ask)', async () => {
    await useOrchestratorStore.getState().propose('find the small docs fixes'); // seed
    await flush();
    mockInvoke.mockClear();

    await useOrchestratorStore.getState().propose('only the docs ones'); // refinement
    await flush();

    const channels = mockInvoke.mock.calls.map((c) => c[0]);
    expect(channels).toContain('orchestrator:propose');
    expect(channels).not.toContain('orchestrator:recordRecentPrompt');
  });

  it('does not record when the producer turn fails', async () => {
    mockInvoke.mockImplementation((channel: string) =>
      channel === 'orchestrator:propose'
        ? Promise.resolve({ ok: false, error: 'no backend' })
        : Promise.resolve(undefined),
    );
    await useOrchestratorStore.getState().propose('an ask that errors');
    await flush();
    const channels = mockInvoke.mock.calls.map((c) => c[0]);
    expect(channels).not.toContain('orchestrator:recordRecentPrompt');
  });

  it('removeRecentPrompt deletes by text and stores the updated list', async () => {
    useOrchestratorStore.setState({ recentPrompts: [{ text: 'drop me', lastUsedAt: 1 }] });
    await useOrchestratorStore.getState().removeRecentPrompt('drop me');
    expect(mockInvoke).toHaveBeenCalledWith('orchestrator:deleteRecentPrompt', { text: 'drop me' });
    expect(useOrchestratorStore.getState().recentPrompts).toEqual([]);
  });
});

// The Ask bar clears what was typed only when this says the producer took it.
describe('orchestratorStore — propose reports whether the ask was taken', () => {
  it('is true once the producer answers', async () => {
    expect(await useOrchestratorStore.getState().propose('find the small docs fixes')).toBe(true);
  });

  it('is false when there is no project to ask about', async () => {
    useOrchestratorStore.setState({ projectPath: null });
    expect(await useOrchestratorStore.getState().propose('find the small docs fixes')).toBe(false);
    expect(useOrchestratorStore.getState().producerError).toMatch(/Pick a project/);
  });

  it('is false, and not stuck proposing, when the IPC itself rejects', async () => {
    mockInvoke.mockImplementation(() => Promise.reject(new Error('channel closed')));
    expect(await useOrchestratorStore.getState().propose('an ask that throws')).toBe(false);
    const s = useOrchestratorStore.getState();
    expect(s.proposing).toBe(false);
    expect(s.producerError).toBe('channel closed');
  });
});

describe('orchestratorStore — launch clears a spent draft', () => {
  const seed = (ids: string[]) =>
    useOrchestratorStore.setState({
      turns: [
        { role: 'user', text: 'find the small docs fixes' },
        { role: 'assistant', text: 'here they are' },
      ],
      candidates: ids.map((id) => ({ id, title: id, prompt: `do ${id}` })),
      itemConfig: Object.fromEntries(
        ids.map((id) => [id, { selected: true, flowId: 'fix-it', baseBranch: '' }]),
      ),
      defaultFlowId: 'fix-it',
    });

  beforeEach(() => {
    mockInvoke.mockImplementation((channel: string) =>
      channel === 'orchestrator:startBatch'
        ? Promise.resolve({ ok: true, orchestrationId: 'orch-1' })
        : Promise.resolve(undefined),
    );
  });

  // Launching everything is the end of the conversation: leaving the
  // transcript behind would park a finished producer turn and an empty Map
  // pane on top of the runs the user just started.
  it('drops the transcript when every candidate was launched', async () => {
    seed(['a', 'b']);
    const res = await useOrchestratorStore.getState().startBatch('Batch');
    expect(res.ok).toBe(true);
    expect(useOrchestratorStore.getState().candidates).toHaveLength(0);
    expect(useOrchestratorStore.getState().turns).toHaveLength(0);
  });

  it('keeps the transcript when candidates are still on the table', async () => {
    seed(['a', 'b']);
    useOrchestratorStore.setState((s) => ({
      itemConfig: { ...s.itemConfig, b: { ...s.itemConfig.b, selected: false } },
    }));
    await useOrchestratorStore.getState().startBatch('Batch');
    // 'b' still needs mapping, and refining it needs the producer's context.
    expect(useOrchestratorStore.getState().candidates.map((c) => c.id)).toEqual(['b']);
    expect(useOrchestratorStore.getState().turns).toHaveLength(2);
  });
});

describe('orchestratorStore — restoreDefaults (persisted across reload)', () => {
  it('restores a saved "main tree" (cwd) choice instead of the worktree default', () => {
    // Fresh store default is 'worktree' — the bug was this winning after reload.
    expect(useOrchestratorStore.getState().runIn).toBe('worktree');
    useOrchestratorStore.getState().restoreDefaults({ runIn: 'cwd', maxConcurrent: 5 });
    const s = useOrchestratorStore.getState();
    expect(s.runIn).toBe('cwd');
    // cwd shares one tree — the cap is pinned to 1 regardless of the saved value.
    expect(s.maxConcurrent).toBe(1);
  });

  it('restores a worktree batch with its saved (clamped) concurrency cap', () => {
    useOrchestratorStore.getState().restoreDefaults({ runIn: 'worktree', maxConcurrent: 99 });
    const s = useOrchestratorStore.getState();
    expect(s.runIn).toBe('worktree');
    expect(s.maxConcurrent).toBe(8); // clamped to the 1..8 range
  });

  it('keeps current values for absent fields', () => {
    useOrchestratorStore.setState({ runIn: 'cwd', maxConcurrent: 1, openPrOnFinish: false });
    useOrchestratorStore.getState().restoreDefaults({ openPrOnFinish: true });
    const s = useOrchestratorStore.getState();
    expect(s.runIn).toBe('cwd');
    expect(s.openPrOnFinish).toBe(true);
  });

  it('restores the list or board choice, and ignores anything else', () => {
    const store = useOrchestratorStore.getState();
    store.restoreDefaults({ layout: 'board' });
    store.restoreDefaults({});
    expect(useOrchestratorStore.getState().layout).toBe('board');
    store.restoreDefaults({ layout: 'grid' as never });
    expect(useOrchestratorStore.getState().layout).toBe('board');
    store.setLayout('list');
    expect(useOrchestratorStore.getState().layout).toBe('list');
  });
});
