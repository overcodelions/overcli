import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listAwsMcpServers, setAwsMcpProfile } from './awsMcpServers';
import { readMcpServer, writeMcpServer } from './mcpConfig';

let tmp: string;
let paths: { claude: string; codex: string; gemini: string };

const proxy = (profile?: string, extra: string[] = []) => ({
  command: 'uvx',
  args: ['mcp-proxy-for-aws-cli@2.0.3', 'https://example.com/mcp', '--metadata', 'AWS_REGION=us-east-1', ...extra],
  ...(profile ? { env: { AWS_PROFILE: profile, OTHER: 'kept' } } : {}),
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-aws-mcp-'));
  paths = {
    claude: path.join(tmp, '.claude.json'),
    codex: path.join(tmp, '.codex', 'config.toml'),
    gemini: path.join(tmp, '.gemini', 'settings.json'),
  };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('listAwsMcpServers', () => {
  it('finds servers by the proxy they run, whatever they are called', () => {
    writeMcpServer('claude', 'aws', proxy('acme-read'), paths);
    writeMcpServer('claude', 'aws-eu', proxy('acme-eu'), paths);
    writeMcpServer('claude', 'slack', { command: 'npx', args: ['slack'] }, paths);
    writeMcpServer('codex', 'aws', proxy('acme-read'), paths);
    expect(listAwsMcpServers(paths)).toEqual([
      { name: 'aws', clis: ['claude', 'codex'], profile: 'acme-read' },
      { name: 'aws-eu', clis: ['claude'], profile: 'acme-eu' },
    ]);
  });

  it('says when the CLIs disagree, and when no profile is set', () => {
    writeMcpServer('claude', 'aws', proxy('acme-read'), paths);
    writeMcpServer('codex', 'aws', proxy(), paths);
    writeMcpServer('claude', 'plain', proxy(), paths);
    expect(listAwsMcpServers(paths)).toEqual([
      { name: 'aws', clis: ['claude', 'codex'], profile: null, mixed: true },
      { name: 'plain', clis: ['claude'], profile: null },
    ]);
  });

  it('survives a config that does not parse', () => {
    fs.writeFileSync(paths.claude, '{ nope');
    writeMcpServer('codex', 'aws', proxy('acme-read'), paths);
    expect(listAwsMcpServers(paths)).toEqual([{ name: 'aws', clis: ['codex'], profile: 'acme-read' }]);
  });
});

describe('setAwsMcpProfile', () => {
  it('switches every CLI that has the server, and only that server', () => {
    writeMcpServer('claude', 'aws', proxy('acme-read'), paths);
    writeMcpServer('claude', 'aws-eu', proxy('acme-eu'), paths);
    writeMcpServer('codex', 'aws', proxy(), paths);
    expect(setAwsMcpProfile({ server: 'aws', profile: 'acme-admin', region: 'eu-north-1' }, paths)).toEqual({ ok: true });

    expect(readMcpServer('claude', 'aws', paths)).toEqual({
      ...proxy(),
      args: ['mcp-proxy-for-aws-cli@2.0.3', 'https://example.com/mcp', '--metadata', 'AWS_REGION=eu-north-1'],
      env: { AWS_PROFILE: 'acme-admin', OTHER: 'kept' },
    });
    expect(listAwsMcpServers(paths).map((s) => [s.name, s.profile])).toEqual([['aws', 'acme-admin'], ['aws-eu', 'acme-eu']]);
    expect(fs.existsSync(paths.gemini)).toBe(false);
  });

  it('drops a --profile flag, which would win over the new one', () => {
    for (const flag of [['--profile', 'old'], ['--profile=old']]) {
      writeMcpServer('claude', 'aws', proxy(undefined, flag), paths);
      expect(listAwsMcpServers(paths)[0].profile).toBe('old');
      setAwsMcpProfile({ server: 'aws', profile: 'new' }, paths);
      expect(listAwsMcpServers(paths)[0].profile).toBe('new');
      expect(readMcpServer('claude', 'aws', paths)!.args).toEqual(proxy().args);
    }
  });

  it('will not touch a server that is not an AWS one', () => {
    writeMcpServer('claude', 'slack', { command: 'npx', args: ['slack'] }, paths);
    expect(setAwsMcpProfile({ server: 'slack', profile: 'x' }, paths).ok).toBe(false);
    expect(readMcpServer('claude', 'slack', paths)).toEqual({ command: 'npx', args: ['slack'] });
  });
});
