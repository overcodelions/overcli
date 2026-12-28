// @vitest-environment jsdom
//
// The Batches page in its two layouts: old finished batches fold in the list,
// the board shows every ask without hiding a decision, and a card leads back
// to its batch.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useFlowsStore } from '../../flowsStore';
import { useOrchestratorStore } from '../../orchestratorStore';
import { OrchestratorPane } from './OrchestratorPane';

const DAY = 86_400_000;
const invoke = vi.fn(async (..._args: unknown[]) => [] as unknown);
let host: HTMLDivElement;
let root: Root;

const item = (id: string, status: string) => ({
  candidate: { id, title: `ABC-${id}: Task ${id}`, prompt: 'x' },
  flowId: 'f',
  status,
});
const batch = (id: string, prompt: string, items: unknown[], ago: number, finished = false) => ({
  id,
  title: `Batch · ${items.length} asks`,
  projectPath: '/acme',
  maxConcurrent: 1,
  producer: { prompt, reply: '' },
  createdAt: Date.now() - ago,
  completedAt: finished ? Date.now() - ago : undefined,
  items,
});
const button = (text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;
// "ProductBoard" is a starter chip on the same page.
const exact = (text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === text)!;
const click = (el: HTMLElement) => act(() => el.click());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  invoke.mockClear();
  (window as unknown as { overcli: unknown }).overcli = { invoke, onMainEvent: () => () => {} };
  Element.prototype.scrollIntoView = vi.fn();
  const list = [
    batch('now', 'the live ones', [item('1', 'paused'), item('2', 'done')], 1000),
    batch('old', 'the old ones', [item('3', 'done')], 9 * DAY, true),
    batch('ask', 'the parked ones', [item('4', 'proposed'), item('5', 'done')], 2000),
  ];
  useFlowsStore.setState({ loaded: true, flows: [], runs: {} });
  useOrchestratorStore.setState({
    loaded: true,
    projectPath: '/acme',
    layout: 'list',
    activeOrchestrationId: null,
    orchestrations: Object.fromEntries(list.map((b) => [b.id, b])) as never,
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<OrchestratorPane />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Batches list', () => {
  it('folds an old finished batch until you open it', () => {
    expect(host.textContent).toContain('the old ones');
    expect(host.textContent).not.toContain('Task 3');
    click(button('the old ones'));
    expect(host.textContent).toContain('Task 3');
    click(button('Fold'));
    expect(host.textContent).not.toContain('Task 3');
  });

  it('shows the asks in old batches when you filter to what is done', () => {
    click([...host.querySelectorAll('button')].find((b) => b.title.startsWith('Show only the runs that finished'))!);
    expect(host.textContent).toContain('Task 3');
  });
});

describe('Batches board', () => {
  it('shows every ask once, and keeps proposals approvable', () => {
    click(exact('Board'));
    expect(useOrchestratorStore.getState().layout).toBe('board');
    for (const n of ['1', '2', '3', '4', '5']) {
      expect(host.textContent!.split(`Task ${n}`).length - 1).toBe(1);
    }
    click(button('Launch 1 of 1'));
    expect(invoke).toHaveBeenCalledWith('orchestrator:approveBatch', {
      id: 'ask',
      approve: [{ candidateId: '4' }],
    });
  });

  it('keeps empty columns, and narrows to one when you filter', () => {
    click(exact('Board'));
    expect(host.textContent).toContain('Nothing running');
    expect(host.textContent).toContain('Nothing waiting to start');
    click([...host.querySelectorAll('button')].find((b) => b.title.startsWith('Show only the runs that finished'))!);
    expect(host.textContent).not.toContain('Nothing running');
    expect(host.textContent).toContain('Task 3');
  });

  it('goes from a card to its batch in the list', () => {
    click(exact('Board'));
    click([...host.querySelectorAll('button')].find((b) => b.title.endsWith('the old ones'))!);
    const s = useOrchestratorStore.getState();
    expect([s.layout, s.activeOrchestrationId]).toEqual(['list', 'old']);
    expect(host.textContent).toContain('Task 3');
  });
});
