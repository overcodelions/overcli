import { afterEach, describe, expect, it } from 'vitest';
import { isEphemeralMessage, isEphemeralWorker, sensitiveToolsHeld, setUnlistedWorkerTools, type EphemeralMessageWorker, type EphemeralPolicy } from './ephemeral';

const policy: EphemeralPolicy = { sensitiveTools: ['Acme Logs'], roles: [] };
const roster: EphemeralMessageWorker[] = [
  { name: 'Logan', mcpServers: ['Acme_Logs'], threadSessions: { 'slack:C1:1.1': {} } },
  { name: 'Wiki', mcpServers: ['acme-wiki'], threadSessions: { 'slack:C1:2.2': {} } },
];

describe('whose message is an ephemeral worker’s', () => {
  it('is one posted under its name, signed with it, or in its thread', () => {
    expect(isEphemeralMessage({ username: 'Logan', text: 'hi' }, roster, policy)).toBe(true);
    expect(isEphemeralMessage({ text: '*Logan:* found it' }, roster, policy)).toBe(true);
    expect(isEphemeralMessage({ channel: 'C1', threadTs: '1.1', text: 'hi' }, roster, policy)).toBe(true);
  });

  it('is not another worker’s, in name, signature or thread', () => {
    expect(isEphemeralMessage({ username: 'Wiki' }, roster, policy)).toBe(false);
    expect(isEphemeralMessage({ text: '*Wiki:* done' }, roster, policy)).toBe(false);
    expect(isEphemeralMessage({ channel: 'C1', threadTs: '2.2' }, roster, policy)).toBe(false);
    expect(isEphemeralMessage({ channel: 'C2', threadTs: '1.1' }, roster, policy)).toBe(false);
  });

  it('is nobody’s when the org names no sensitive tools', () => {
    expect(isEphemeralMessage({ username: 'Logan' }, roster, { roles: [] })).toBe(false);
  });
});

// On the server a worker with no tool list runs with every configured tool,
// so it holds the sensitive ones and its messages must be scrubbed.
describe('a worker with no tool list', () => {
  afterEach(() => setUnlistedWorkerTools(null));

  it('holds every configured tool once the server says which those are', () => {
    expect(isEphemeralWorker({}, policy)).toBe(false);
    setUnlistedWorkerTools(() => ['acme-wiki', 'Acme_Logs']);
    expect(isEphemeralWorker({}, policy)).toBe(true);
    expect(sensitiveToolsHeld({}, policy)).toEqual(['Acme_Logs']);
    expect(isEphemeralMessage({ username: 'Nolist' }, [{ name: 'Nolist' }], policy)).toBe(true);
  });

  it('changes nothing for a worker with a list, even an empty one', () => {
    setUnlistedWorkerTools(() => ['Acme_Logs']);
    expect(isEphemeralWorker({ mcpServers: [] }, policy)).toBe(false);
    expect(isEphemeralWorker({ mcpServers: ['acme-wiki'] }, policy)).toBe(false);
    expect(isEphemeralMessage({ username: 'Wiki' }, roster, policy)).toBe(false);
  });

  it('is not ephemeral when the configured tools hold nothing sensitive', () => {
    setUnlistedWorkerTools(() => ['acme-wiki']);
    expect(isEphemeralWorker({}, policy)).toBe(false);
  });
});
