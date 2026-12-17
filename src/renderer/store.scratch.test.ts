import { beforeEach, describe, expect, it, vi } from 'vitest';

let scratch: unknown;
const alert = vi.fn();
(globalThis as unknown as { window: unknown }).window = {
  overcli: {
    invoke: async (channel: string) => {
      if (channel === 'fs:ensureScratchFolder') return scratch;
      if (channel === 'fs:pickDirectory') return ['/Users/x/git/acme'];
      if (channel === 'fs:syncProjectMarkers') return {};
      if (channel === 'git:commitStatus') return { isRepo: false };
      return undefined;
    },
    onMainEvent: () => () => {},
  },
  alert,
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { useStore } = await import('./store');

beforeEach(() => {
  scratch = { ok: true, path: '/Users/x/.overcli/scratch' };
  alert.mockClear();
  useStore.setState({ projects: [], workspaces: [], focusedProjectId: null, focusedWorkspaceId: null });
});

describe('startNewConversationInScratch', () => {
  it('adds the scratch folder once and reuses it', async () => {
    await useStore.getState().startNewConversationInScratch();
    const first = useStore.getState().focusedProjectId;
    useStore.setState({ focusedProjectId: null });
    await useStore.getState().startNewConversationInScratch();
    const { projects, focusedProjectId } = useStore.getState();
    expect(projects.map((p) => p.name)).toEqual(['Scratch']);
    expect(focusedProjectId).toBe(first);
    expect(focusedProjectId).toBe(projects[0]!.id);
  });

  it('says so when the folder cannot be made', async () => {
    scratch = { ok: false, error: 'disk full' };
    await useStore.getState().startNewConversationInScratch();
    expect(useStore.getState().projects).toEqual([]);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  });
});

describe('pickProject', () => {
  it('goes to a folder that is already a project', async () => {
    useStore.setState({ projects: [{ id: 'p1', name: 'acme', path: '/Users/x/git/acme', conversations: [] }] });
    await useStore.getState().pickProject();
    expect(useStore.getState().projects).toHaveLength(1);
    expect(useStore.getState().focusedProjectId).toBe('p1');
  });
});
