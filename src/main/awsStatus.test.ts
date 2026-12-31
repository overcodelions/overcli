import { describe, expect, it, vi } from 'vitest';
import type { AwsAuthOverview, AwsServerState, AwsSsoTarget } from '../shared/types';
import { awsServerStatus, readProbe } from './awsStatus';

const overview: AwsAuthOverview = {
  cliPath: '/x/aws',
  configPath: '',
  ssoTargets: [
    { name: 'acme-us', kind: 'profile', ssoSession: 'acme' },
    { name: 'acme-eu', kind: 'profile', ssoSession: 'acme' },
    { name: 'globex', kind: 'profile', ssoSession: 'globex', signedIn: true },
    { name: 'default', kind: 'profile', startUrl: 'https://initech.example/start' },
  ],
  staticProfiles: ['keys'],
  servers: [
    { name: 'us', clis: ['claude'], profile: 'acme-us' },
    { name: 'eu', clis: ['claude'], profile: 'acme-eu' },
    { name: 'other', clis: ['claude'], profile: 'globex' },
    { name: 'plain', clis: ['claude'], profile: null },
    { name: 'fixed', clis: ['claude'], profile: 'keys' },
    { name: 'split', clis: ['claude', 'codex'], profile: null, mixed: true },
  ],
};

describe('awsServerStatus', () => {
  it('checks each sign-in once, and only when its token has run out', async () => {
    const probe = vi.fn(
      async (t: AwsSsoTarget): Promise<AwsServerState> => (t.name === 'default' ? 'out' : 'in'),
    );
    const got = await awsServerStatus(overview, probe);
    expect(probe.mock.calls.map(([t]) => t.name)).toEqual(['acme-us', 'default']);
    expect(got.map((s) => `${s.server}:${s.state}`)).toEqual(['us:in', 'eu:in', 'other:in', 'plain:out']);
  });
});

describe('readProbe', () => {
  it('says signed out only when AWS does', () => {
    expect(readProbe(0, '')).toBe('in');
    expect(readProbe(255, 'Error when retrieving token from sso: Token has expired and refresh failed')).toBe('out');
    expect(readProbe(255, 'Error loading SSO Token: Token for acme does not exist')).toBe('out');
    expect(readProbe(255, 'The SSO session associated with this profile has expired or is otherwise invalid.')).toBe('out');
    expect(readProbe(255, 'Could not connect to the endpoint URL: "https://portal.sso.eu-west-1.amazonaws.com/"')).toBe('unknown');
    expect(readProbe(1, 'something else')).toBe('unknown');
  });
});
