// @vitest-environment jsdom
//
// An org worker's "How it works": its flows and steps, and editing one in the
// flow builder, saved back to its server.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgServerStatus } from '@shared/types';
import { serializeFlow } from '@shared/flows/yaml';
import type { Flow } from '@shared/flows/schema';
import { useFlowsStore } from '../../../flowsStore';
import { groupTools, OrgWorkerFlows } from './OrgWorkerFlows';

let host: HTMLDivElement;
let root: Root;
let invoke: ReturnType<typeof vi.fn>;

const server = { id: 'primary', url: 'https://overgo.acme.example', name: 'Acme', isDefault: true, tokenConfigured: true, fromEnv: false, chatTool: 'overgo' } as OrgServerStatus;
const flow = {
  id: 'qa', name: 'QA pass', description: 'Checks a change', source: 'user', filePath: '',
  participants: [{ id: 'p1', name: 'Tester', backend: 'claude' }],
  steps: [{ id: 's1', name: 'Test it', participantId: 'p1', prompt: 'Test the change.' }],
} as unknown as Flow;
const view = (over: Record<string, unknown> = {}) => ({
  id: 'qa', name: 'QA pass', usual: true, wrapUp: false, sharedWith: ['Mek'], othersNotYours: [],
  steps: [{ id: 's1', label: 'Test it', tools: ['tracker'], checkpoint: true, external: false }],
  yaml: serializeFlow(flow), ...over,
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The builder's pipeline diagram measures itself; jsdom has no observer.
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  invoke = vi.fn(async (_ch: string, args: { method: string; path: string }) => {
    if (args.method === 'GET') return { ok: true, data: { flows: [view()], canEdit: true } };
    return { ok: true, data: { said: 'Saved a copy of QA pass for Mario.' } };
  });
  (window as unknown as { overcli: { invoke: typeof invoke } }).overcli = { invoke };
  useFlowsStore.setState({ editor: { kind: 'idle' }, editorDraft: null, editorSaveError: null, orgSaved: null });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

describe('OrgWorkerFlows', () => {
  it('lists its flows with their steps, and who else runs them', async () => {
    act(() => root.render(<OrgWorkerFlows server={server} worker={{ id: 'mario', name: 'Mario' }} />));
    await settle();
    const text = host.textContent ?? '';
    expect(text).toContain('QA pass');
    expect(text).toContain('Test it');
    expect(text).toContain('stops for someone');
    expect(text).toContain('also run by Mek');
  });

  it('opens the server’s copy in the flow builder', async () => {
    act(() => root.render(<OrgWorkerFlows server={server} worker={{ id: 'mario', name: 'Mario' }} />));
    await settle();
    const edit = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Edit')!;
    act(() => edit.click());
    const s = useFlowsStore.getState();
    expect(s.editor).toMatchObject({ kind: 'org', serverId: 'primary', workerId: 'mario', flowId: 'qa', sharedWith: ['Mek'] });
    expect(s.editorDraft?.name).toBe('QA pass');
  });

  it('Save in the builder goes to the server, never to a local flow', async () => {
    // A flow that passes validation, so Save is live.
    const yaml = [
      'name: QA pass',
      'input: user_prompt',
      'participants:',
      '  - { id: p1, name: Tester, backend: claude, model: claude-sonnet-5 }',
      'steps:',
      '  - { id: s1, participant: p1, role: implementer, inputs: [user_prompt], tools: [Read], output: notes.md }',
    ].join('\n');
    invoke.mockImplementation(async (_ch: string, args: { method: string }) =>
      args.method === 'GET' ? { ok: true, data: { flows: [view({ yaml })], canEdit: true } } : { ok: true, data: { said: 'Changed QA pass for everyone.' } },
    );
    act(() => root.render(<OrgWorkerFlows server={server} worker={{ id: 'mario', name: 'Mario' }} />));
    await settle();
    act(() => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Edit')!.click());
    await settle();
    // Shared with Mek: the builder offers everyone, not a user/project target.
    expect(host.textContent).toContain('Also change it for Mek');
    expect(host.querySelector('option[value="project"]')).toBeNull();
    const everyone = [...host.querySelectorAll('label')].find((l) => l.textContent?.includes('Also change it for Mek'))!.querySelector('input')!;
    act(() => everyone.click());
    const save = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
    expect(save.disabled).toBe(false);
    act(() => save.click());
    await settle();
    expect(invoke.mock.calls.some((c) => c[0] === 'flows:save')).toBe(false);
    const post = invoke.mock.calls.find((c) => c[0] === 'org:call' && c[1].method === 'POST')![1];
    expect(post).toMatchObject({ serverId: 'primary', path: '/api/workers/mario/how-it-works', body: { flowId: 'qa', everyone: true } });
    expect(useFlowsStore.getState().orgSaved).toMatchObject({ workerId: 'mario', flowId: 'qa' });
  });

  it('hides Edit from someone who can’t change it', async () => {
    invoke.mockImplementation(async () => ({ ok: true, data: { flows: [view({ yaml: undefined })], canEdit: false } }));
    act(() => root.render(<OrgWorkerFlows server={server} worker={{ id: 'mario', name: 'Mario' }} />));
    await settle();
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Edit')).toBe(false);
  });
});

describe('groupTools', () => {
  it('reads raw tool names as a person would', () => {
    expect(groupTools(['Read', 'Grep', 'Bash(git log:*)', 'Bash(git blame:*)', 'Bash(rg:*)', 'mcp__overapi-tracker__list_items', 'mcp__overapi-tracker__get_item', 'tracker'])).toEqual([
      { name: 'files', items: ['read', 'grep'] },
      { name: 'git', items: ['log', 'blame'] },
      { name: 'shell', items: ['rg'] },
      { name: 'tracker', items: ['list items', 'get item'] },
    ]);
  });
});

it('says an older server is why there is no Edit', async () => {
  invoke.mockImplementation(async () => ({ ok: true, data: { flows: [view({ yaml: undefined })] } }));
  act(() => root.render(<OrgWorkerFlows server={server} worker={{ id: 'mario', name: 'Mario' }} />));
  await settle();
  expect(host.textContent).toContain('Update the overgo server');
});

describe('saveOrgDraft', () => {
  const open = () => useFlowsStore.getState().openEditor({ kind: 'org', serverId: 'primary', workerId: 'mario', workerName: 'Mario', flowId: 'qa', sharedWith: [], othersNotYours: [] }, flow);

  it('sends the draft to the worker’s server as YAML, then closes and says what it did', async () => {
    open();
    const r = await useFlowsStore.getState().saveOrgDraft(true);
    expect(r).toEqual({ ok: true, said: 'Saved a copy of QA pass for Mario.' });
    const call = invoke.mock.calls.find((c) => c[1].method === 'POST')![1];
    expect(call).toMatchObject({ serverId: 'primary', path: '/api/workers/mario/how-it-works', body: { flowId: 'qa', everyone: true } });
    expect(call.body.yaml).toContain('QA pass');
    expect(useFlowsStore.getState()).toMatchObject({ editor: { kind: 'idle' }, orgSaved: { workerId: 'mario', flowId: 'qa' } });
  });

  it('saveDraft refuses an org flow instead of writing a local one', async () => {
    open();
    expect(await useFlowsStore.getState().saveDraft('user')).toMatchObject({ ok: false });
    expect(invoke.mock.calls.some((c) => c[0] === 'flows:save')).toBe(false);
  });

  it('keeps the editor open with the server’s reason when it refuses', async () => {
    invoke.mockImplementation(async () => ({ ok: false, error: 'Nothing changed.' }));
    open();
    expect(await useFlowsStore.getState().saveOrgDraft(false)).toEqual({ ok: false, error: 'Nothing changed.' });
    expect(useFlowsStore.getState()).toMatchObject({ editor: { kind: 'org' }, editorSaveError: 'Nothing changed.' });
  });
});
