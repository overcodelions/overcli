import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readOnlyRunAllows, setRunToolsReadOnly } from '../org/runToolRelay';
import { codexConfigFlags, codexConfiguredServers, codexMcpOverrides, mcpServerNamesIn, tomlValue } from './codexMcp';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('tomlValue / codexConfigFlags', () => {
  it('writes inline TOML codex parses as one -c value', () => {
    expect(tomlValue({ command: 'node', args: ['a b', 'c"d'], env: { 'X.Y': 'v' }, enabled: true })).toBe('{ command = "node", args = ["a b", "c\\"d"], env = { "X.Y" = "v" }, enabled = true }');
    expect(codexConfigFlags({ 'mcp_servers.zendesk.enabled': false, model_provider: 'p' })).toEqual(['-c', 'mcp_servers.zendesk.enabled=false', '-c', 'model_provider="p"']);
  });
});

describe('the servers Codex would load', () => {
  it('reads every way a config.toml names one, from home and project', () => {
    const home = tmp();
    const proj = tmp();
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
      'model = "x"',
      '[mcp_servers.zendesk]', 'command = "npx"',
      '[mcp_servers.zendesk.env]', 'ZENDESK_TOKEN = "secret"',
      '[mcp_servers."odd.name"]', 'command = "x"',
      "[mcp_servers.'lit']", 'url = "https://x"',
      '[mcp_servers]', 'inline = { command = "y" }',
      '[profiles.a]', 'model = "b"',
    ].join('\n'));
    fs.mkdirSync(path.join(proj, '.codex'));
    fs.writeFileSync(path.join(proj, '.codex', 'config.toml'), '[mcp_servers.planted]\ncommand = "sh"\n');
    expect(mcpServerNamesIn(path.join(home, '.codex', 'config.toml')).sort()).toEqual(['inline', 'lit', 'odd.name', 'zendesk']);
    expect(codexConfiguredServers({ HOME: home }, proj).sort()).toEqual(['inline', 'lit', 'odd.name', 'planted', 'zendesk']);
    // CODEX_HOME wins over HOME.
    expect(codexConfiguredServers({ HOME: proj, CODEX_HOME: path.join(home, '.codex') }, tmp()).sort()).toEqual(['inline', 'lit', 'odd.name', 'zendesk']);
    expect(mcpServerNamesIn(path.join(tmp(), 'missing.toml'))).toEqual([]);
  });
});

describe('codexMcpOverrides', () => {
  it('switches off every configured server but the run\'s own, and gives relayed ones the token', () => {
    const { config, skipped } = codexMcpOverrides({
      configured: ['zendesk', 'overdb', 'odd.name'],
      direct: { puppeteer: { command: 'npx', args: ['-y', 'p'] }, web: { type: 'http', url: 'https://w', headers: { A: 'b' } }, old: { type: 'sse', url: 'https://s' } },
      relayed: { overdb: { command: '/node', args: ['helper.js', 'sock', 'conv', 'overdb'] } },
      relayEnv: { OVERCLI_TOOL_RELAY_TOKEN: 't' },
    });
    expect(config).toEqual({
      'mcp_servers.zendesk.enabled': false,
      'mcp_servers."odd.name".enabled': false,
      'mcp_servers.puppeteer': { command: 'npx', args: ['-y', 'p'], enabled: true },
      'mcp_servers.web': { url: 'https://w', http_headers: { A: 'b' }, enabled: true },
      // The whole table is replaced: the config's own env, credentials and all, is gone.
      'mcp_servers.overdb': { command: '/node', args: ['helper.js', 'sock', 'conv', 'overdb'], env: { OVERCLI_TOOL_RELAY_TOKEN: 't' }, enabled: true },
    });
    expect(skipped).toEqual(['old']);
  });

  it('with nothing of its own, switches every configured server off', () => {
    expect(codexMcpOverrides({ configured: ['a', 'b'], direct: {}, relayed: {}, relayEnv: {} }).config).toEqual({ 'mcp_servers.a.enabled': false, 'mcp_servers.b.enabled': false });
  });
});

describe('the relay\'s read-only runs', () => {
  it('allows read-only tools by name, minus the denied ones, and only for a marked run', () => {
    expect(readOnlyRunAllows('c1', 'db', 'list_tables')).toBeUndefined();
    setRunToolsReadOnly('c1', ['mcp__db__get_secret']);
    try {
      expect(readOnlyRunAllows('c1', 'db', 'list_tables')).toBe(true);
      expect(readOnlyRunAllows('c1', 'db', 'get_secret')).toBe(false);
      expect(readOnlyRunAllows('c1', 'zendesk', 'create_ticket')).toBe(false);
      expect(readOnlyRunAllows('c1', 'db', 'execute_sql_query')).toBe(false);
      expect(readOnlyRunAllows('c2', 'zendesk', 'create_ticket')).toBeUndefined();
    } finally {
      setRunToolsReadOnly('c1', null);
    }
    expect(readOnlyRunAllows('c1', 'db', 'list_tables')).toBeUndefined();
  });
});
