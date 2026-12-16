// What a Settings save sends: only what changed, in the shapes the server's
// update takes, with the access choices turned into audience fields.

import { describe, expect, it } from 'vitest';
import { patchOf } from './OrgWorkerSettings';

type Form = Parameters<typeof patchOf>[0];

const base: Form = {
  name: 'Ada', tagline: 'Explains the acme code', slackTag: '', avatarUrl: '', job: 'Explain the acme code.', manager: 'U0ACMEPAT', reportsTo: '',
  ask: 'org', audience: {}, start: 'manager', startAudience: {}, approve: 'manager', approvers: {}, trust: 'trusted',
  when: 'asked', time: '09:00', every: '60', budget: '50', role: '', tools: ['jira'], scopes: { jira: 'full' }, writesCode: 'flows', flow: '',
  answersAtOnce: '1', homeChannels: [], desktopHandOff: false, continueOpenPrs: false, keepOwnPrsMergeable: true, prAuthors: '', prCommentAuthors: '', prQuietDays: '', skipCheckpoints: false, alwaysAllow: ['explore/post'],
  canDelegate: false, delegatesTo: [],
};
const edit = (over: Partial<Form>) => patchOf({ ...base, ...over }, base);

describe('patchOf', () => {
  it('sends a changed Slack tag, trimmed, and an emptied one as empty', () => {
    expect(edit({ slackTag: ' Code explainer ' }).patch).toEqual({ slackTag: 'Code explainer' });
    expect(patchOf(base, { ...base, slackTag: 'Old' }).patch).toEqual({ slackTag: '' });
  });

  it('sends the days before a quiet pull request waits, null when emptied, and refuses nonsense', () => {
    expect(edit({ prQuietDays: ' 5 ' }).patch).toEqual({ prQuietDays: 5 });
    expect(patchOf(base, { ...base, prQuietDays: '5' }).patch).toEqual({ prQuietDays: null });
    expect(edit({ prQuietDays: 'soon' }).error).toContain('1 to 90');
  });

  it('sends nothing when nothing changed', () => {
    expect(patchOf(base, base)).toEqual({ patch: {} });
  });

  it('turns the access choices into audiences, and back', () => {
    expect(edit({ ask: 'picked', audience: { people: ['U0ACMEJO'], groups: ['team:design'] } }).patch).toEqual({ audience: { people: ['U0ACMEJO'], groups: ['team:design'] } });
    expect(edit({ ask: 'private' }).patch).toEqual({ audience: null, visibility: 'private' });
    expect(edit({ start: 'anyone' }).patch).toEqual({ anyoneMayStart: true, startAudience: null });
    expect(edit({ start: 'picked', startAudience: { people: ['U0ACMEJO'] } }).patch).toEqual({ anyoneMayStart: false, startAudience: { people: ['U0ACMEJO'] } });
    expect(edit({ approve: 'picked', approvers: { groups: ['team:design'] } }).patch).toEqual({ approvers: { groups: ['team:design'] } });
  });

  it('refuses a picked audience with nobody in it, and a schedule or budget that makes no sense', () => {
    expect(edit({ ask: 'picked' }).error).toContain('Pick at least one');
    expect(edit({ when: 'every', every: '10' }).error).toContain('30 or more');
    expect(edit({ budget: 'lots' }).error).toContain('above zero');
  });

  it('sends schedules, tools, scopes and the rest in the server’s shapes', () => {
    expect(edit({ when: 'daily', time: '08:30' }).patch).toEqual({ cadence: { kind: 'daily', time: '08:30' } });
    expect(edit({ when: 'every', every: '90' }).patch).toEqual({ cadence: { kind: 'interval', everyMinutes: 90 } });
    expect(edit({ tools: [] }).patch).toEqual({ mcpServers: [] });
    expect(edit({ scopes: { jira: 'read' } }).patch).toEqual({ toolScopes: { jira: { mode: 'read' } } });
    expect(edit({ writesCode: 'no', homeChannels: ['C0ACME1'], prAuthors: 'jo, sam', alwaysAllow: [], role: 'Code explorer' }).patch).toEqual({
      writesCode: false, slackHomeChannels: ['C0ACME1'], prAuthors: ['jo', 'sam'], alwaysAllow: [], role: 'Code explorer',
    });
    expect(edit({ trust: 'probation' })).toEqual({ patch: {}, trust: 'probation' });
    expect(edit({ desktopHandOff: true }).patch).toEqual({ desktopHandOff: true });
  });

  it('sends turning off keeping its pull requests mergeable as false', () => {
    expect(edit({ keepOwnPrsMergeable: false }).patch).toEqual({ keepOwnPrsMergeable: false });
  });

  it('sends handing work on as canDelegate, and an emptied pick as null', () => {
    expect(edit({ canDelegate: true }).patch).toEqual({ canDelegate: true });
    expect(edit({ canDelegate: true, delegatesTo: ['w-joe'] }).patch).toEqual({ canDelegate: true, delegatesTo: ['w-joe'] });
    expect(patchOf(base, { ...base, delegatesTo: ['w-joe'] }).patch).toEqual({ delegatesTo: null });
  });
});
