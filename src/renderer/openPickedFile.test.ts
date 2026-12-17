import { beforeEach, describe, expect, it, vi } from 'vitest';

const confirm = vi.fn(() => false);
(globalThis as unknown as Record<string, unknown>).window = {
  overcli: { invoke: vi.fn(() => Promise.resolve(undefined)) },
  confirm,
  addEventListener: () => {},
};

const { openPickedFiles } = await import('./openPickedFile');
const { useStore } = await import('./store');

const FILE = '/Users/x/git/acme/README.md';

beforeEach(() => {
  useStore.setState({
    projects: [],
    detailMode: 'conversation',
    selectedConversationId: null,
    explorerRootPath: null,
    compareDirty: false,
    tabs: [],
    openFilePath: null,
    fileScopeKey: null,
    fileTabsByScope: {},
  });
});

describe('openPickedFiles', () => {
  it('opens every file picked, the last one in front', () => {
    openPickedFiles(['/Users/x/a.md', FILE]);
    expect(useStore.getState().tabs.map((t) => t.path)).toEqual(['/Users/x/a.md', FILE]);
    expect(useStore.getState().openFilePath).toBe(FILE);
  });

  it('leaves a view with no editor for the chat, and the file survives the scope change', () => {
    useStore.setState({ detailMode: 'stats', selectedConversationId: 'c1' });
    openPickedFiles([FILE]);
    const s = useStore.getState();
    expect(s.detailMode).toBe('conversation');
    expect(s.fileScopeKey).toBe('conv:c1');
    s.switchFileScope('conv:c1');
    expect(useStore.getState().openFilePath).toBe(FILE);
  });

  it('leaves the documents grid for the start page', () => {
    const path = '/Users/x/Documents/plans';
    useStore.setState({
      projects: [{ id: 'p', name: 'plans', path, conversations: [], everyday: true }],
      detailMode: 'explorer',
      explorerRootPath: path,
      fileScopeKey: `explorer:${path}`,
    });
    openPickedFiles([FILE]);
    const s = useStore.getState();
    expect([s.detailMode, s.explorerRootPath, s.fileScopeKey, s.openFilePath]).toEqual(['conversation', null, null, FILE]);
  });

  it('stays in a view that shows files itself', () => {
    useStore.setState({ detailMode: 'flows' });
    openPickedFiles([FILE]);
    expect(useStore.getState().detailMode).toBe('flows');
  });

  it('keeps an unsaved comparison unless told to drop it', () => {
    useStore.setState({ compareDirty: true });
    openPickedFiles([FILE]);
    expect(confirm).toHaveBeenCalled();
    expect(useStore.getState().openFilePath).toBeNull();
  });
});
