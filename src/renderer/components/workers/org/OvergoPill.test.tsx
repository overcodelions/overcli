// @vitest-environment jsdom
//
// The overgo pill on the title bar: an invite until you have connected to an
// org (put away for good by "Not now"), then the org's name and what waits on
// you there.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgServerStatus } from '@shared/types';
import { OvergoPill } from './OvergoPill';
import { useOrgTab, type OrgWaiting } from './orgTabStore';

let host: HTMLDivElement;
let root: Root;

const server = { id: 'primary', url: 'https://overgo.acme.example', name: 'Acme', isDefault: true, tokenConfigured: true, fromEnv: false, chatTool: 'overgo' } as OrgServerStatus;
const question = (n: number): OrgWaiting => ({
  runId: `r${n}`, workerId: 'w1', workerName: 'Greta', kind: 'question', title: `Question ${n}`, stepId: 's1', since: Date.now() - 60_000,
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { overcli: { invoke: () => Promise<null> } }).overcli = { invoke: vi.fn(async () => null) };
  try {
    localStorage.clear();
  } catch {
    /* none */
  }
  useOrgTab.setState({ servers: [], loaded: true, waiting: {}, proposals: {}, desktop: {}, errors: {}, refresh: async () => {} });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = () => act(() => root.render(<OvergoPill />));
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;

describe('OvergoPill', () => {
  it('invites someone who has never connected, and "Not now" puts it away for good', () => {
    render();
    expect(button('Try overgo')).toBeTruthy();
    act(() => button('Try overgo')!.click());
    expect(host.textContent).toContain('Connect to an org');
    expect(host.querySelector('a[href="https://getovergo.com"]')).toBeTruthy();
    act(() => button('Not now')!.click());
    expect(host.textContent).toBe('');
    act(() => root.unmount());
    root = createRoot(host);
    render();
    expect(host.textContent).toBe('');
  });

  it('shows nothing before the first look at the org servers', () => {
    useOrgTab.setState({ loaded: false });
    render();
    expect(host.textContent).toBe('');
  });

  it('names the org and counts what waits on you once connected', () => {
    useOrgTab.setState({ servers: [server], waiting: { primary: [question(1), question(2)] } });
    render();
    expect(host.textContent).toContain('overgo · Acme');
    expect(host.textContent).toContain('2 need you');
    act(() => button('overgo · Acme')!.click());
    expect(host.textContent).toContain('Question 1');
    expect(host.textContent).toContain('Open overgo');
  });

  it('asks a signed-out user to sign in rather than hiding their org', () => {
    useOrgTab.setState({ servers: [{ ...server, tokenConfigured: false }] });
    render();
    expect(host.textContent).toContain('sign in');
  });
});
