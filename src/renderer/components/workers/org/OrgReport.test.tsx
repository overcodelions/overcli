// @vitest-environment jsdom
//
// overgo's Report: the answer in a sentence, the days, and every worker in a
// row, from the server's own report and the ratings in its work log.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgServerStatus } from '@shared/types';
import { OrgReport, summarize } from './OrgReport';
import { useOrgTab, type OrgWorkItem } from './orgTabStore';

let host: HTMLDivElement;
let root: Root;
let invoke: ReturnType<typeof vi.fn>;

const server = { id: 'primary', url: 'https://overgo.acme.example', name: 'Acme', isDefault: true, tokenConfigured: true, fromEnv: false, chatTool: 'overgo' } as OrgServerStatus;
const row = (workerId: string, name: string, itemsDone: number, costUSD: number, over: Record<string, unknown> = {}) => ({
  workerId, name, itemsDone, itemsFailed: 0, costUSD, pullRequests: 0, budgetUSDPerMonth: 100, youManage: true, ...over,
});
const report = {
  report: {
    byWorker: [row('mario', 'Mario', 10, 20, { pullRequests: 3 }), row('greta', 'Greta', 8, 16), row('sara', 'Sara', 2, 40, { itemsFailed: 1 })],
    totals: { itemsDone: 20, itemsFailed: 1, costUSD: 76, pullRequests: 3 },
    daily: [{ day: '2026-12-07', itemsDone: 12, costUSD: 40 }, { day: '2026-12-08', itemsDone: 8, costUSD: 36 }],
  },
  prior: { itemsDone: 10, costUSD: 80 },
};
const item = (workerId: string, useful: boolean): OrgWorkItem => ({ entryId: `${workerId}-${useful}`, workerId, workerName: workerId, title: 't', at: Date.now(), rating: { useful, by: 'me' } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  invoke = vi.fn(async (_ch: string, args: { path: string }) => {
    if (args.path.startsWith('/api/report')) return { ok: true, data: { ok: true, ...report } };
    if (args.path.startsWith('/api/work')) return { ok: true, data: [item('mario', true), item('mario', true), item('greta', false)] };
    return { ok: false, error: 'no' };
  });
  (window as unknown as { overcli: { invoke: typeof invoke } }).overcli = { invoke };
  useOrgTab.setState({ servers: [server], filter: 'all', selected: null, page: 'report' });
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

describe('OrgReport', () => {
  it('answers in a sentence, against the window before', async () => {
    act(() => root.render(<OrgReport />));
    await settle();
    const text = host.textContent ?? '';
    expect(invoke).toHaveBeenCalledWith('org:call', { serverId: 'primary', method: 'GET', path: '/api/report?days=30' });
    expect(text).toContain('3 workers delivered 20 things for $76.00, about $3.80 each');
    expect(text).toContain('3 of them were rated; 67% were useful');
    expect(text).toContain('opened 3 pull requests');
    expect(text).toContain('▲ 100% more delivered and ▼ 5% less spent');
  });

  it('flags a cost per delivery past twice the median, and opens a worker from its row', async () => {
    act(() => root.render(<OrgReport />));
    await settle();
    const sara = [...host.querySelectorAll('tr')].find((tr) => tr.textContent?.includes('Sara'))!;
    expect(sara.textContent).toContain('$20.00');
    expect(sara.textContent).toContain('more than twice the median');
    const mario = [...host.querySelectorAll('tr')].find((tr) => tr.textContent?.includes('Mario'))!;
    expect(mario.textContent).toContain('100%');
    expect(mario.textContent).not.toContain('more than twice');
    await act(async () => (mario.querySelector('button') as HTMLButtonElement).click());
    expect(useOrgTab.getState().selected).toEqual({ serverId: 'primary', workerId: 'mario' });
  });

  it('asks again for another range', async () => {
    act(() => root.render(<OrgReport />));
    await settle();
    const month = [...host.querySelectorAll('button')].find((b) => b.textContent === 'This month')!;
    await act(async () => month.click());
    await settle();
    expect(invoke).toHaveBeenCalledWith('org:call', { serverId: 'primary', method: 'GET', path: '/api/report?days=month' });
  });

  it('adds several servers up day by day', () => {
    const two = { ...server, id: 'labs', name: 'Labs' };
    const v = summarize([
      { server, work: [], report: { ...report.report, prior: report.prior } },
      { server: two, work: [], report: { ...report.report, prior: report.prior } },
    ]);
    expect(v.delivered).toBe(40);
    expect(v.daily).toEqual([{ day: '2026-12-07', itemsDone: 24, costUSD: 80 }, { day: '2026-12-08', itemsDone: 16, costUSD: 72 }]);
    expect(v.prior).toEqual({ itemsDone: 20, costUSD: 160 });
    expect(v.many).toBe(true);
  });
});
