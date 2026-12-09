// The Org tab's store: leaving a worker's page forgets its cached trend, so a
// suggestion applied or dismissed there doesn't still count on the home page.

import { beforeEach, describe, expect, it } from 'vitest';
import { useOrgTab, type OrgWorkerTrend } from './orgTabStore';

const trend: OrgWorkerTrend = { runs: ['good'], verdict: 'same', open: 6, at: Date.now() };

beforeEach(() => {
  useOrgTab.setState({ selected: null, page: 'home', trends: { 'primary/ada': trend, 'primary/joe': trend } });
});

describe('leaving a worker page', () => {
  it('forgets that worker’s trend and keeps the others', () => {
    useOrgTab.getState().select({ serverId: 'primary', workerId: 'ada', tab: 'tuning' });
    expect(useOrgTab.getState().trends['primary/ada']).toBeDefined();
    useOrgTab.getState().select(null);
    expect(useOrgTab.getState().trends['primary/ada']).toBeUndefined();
    expect(useOrgTab.getState().trends['primary/joe']).toBeDefined();
  });

  it('forgets it on the way to the report, and on to another worker', () => {
    useOrgTab.getState().select({ serverId: 'primary', workerId: 'ada' });
    useOrgTab.getState().showReport();
    expect(useOrgTab.getState().trends['primary/ada']).toBeUndefined();
    useOrgTab.getState().select({ serverId: 'primary', workerId: 'joe' });
    useOrgTab.getState().select({ serverId: 'primary', workerId: 'ada' });
    expect(useOrgTab.getState().trends['primary/joe']).toBeUndefined();
  });

  it('keeps it when only the tab on the same worker changes', () => {
    useOrgTab.getState().select({ serverId: 'primary', workerId: 'ada' });
    useOrgTab.getState().select({ serverId: 'primary', workerId: 'ada', tab: 'tuning' });
    expect(useOrgTab.getState().trends['primary/ada']).toBeDefined();
  });
});
