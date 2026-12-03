// The MCP servers a Codex run gets, as config overrides.
//
// Codex reads its MCP servers from its own config.toml: on a server whose
// workers run as their own user that is the shared HOME's, with every org
// tool in it and each tool's credentials in its env. A Claude run on a worker
// allowlist gets only its allowlisted tools, credential-carrying ones through
// the run tool relay (runner.ts `selectedClaudeMcpConfig`). These overrides
// give a Codex run the same set: every server Codex would load from its
// config files is switched off, and the run's own set is added in their
// place. Passed as `-c` flags to `codex exec` and as the thread's `config` on
// app-server.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { McpServerConfig } from '../mcpConfig';

/// A TOML key: bare when it can be, quoted otherwise.
export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/// A TOML value, inline. JSON's string escapes are TOML basic-string escapes
/// for everything this writes.
export function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{ ${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`).join(', ')} }`;
  }
  throw new Error(`Cannot write ${String(value)} as TOML`);
}

/// `config` as `codex exec` flags, one `-c key=value` per entry.
export function codexConfigFlags(config: Record<string, unknown>): string[] {
  return Object.entries(config).flatMap(([k, v]) => ['-c', `${k}=${tomlValue(v)}`]);
}

const SERVER_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/gm;

/// The MCP server names a Codex config file defines. Missing file: none.
export function mcpServerNamesIn(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const m of text.matchAll(SERVER_HEADER)) {
    const name = m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : (m[2] ?? m[3]);
    if (name) names.add(name);
  }
  // `[mcp_servers]` as one table with inline entries: `name = { … }`.
  const table = /^\s*\[\s*mcp_servers\s*\]\s*$([\s\S]*?)(?=^\s*\[)/m.exec(text + '\n[');
  if (table) for (const m of table[1].matchAll(/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=/gm)) names.add(m[1] ?? m[2]);
  return [...names];
}

/// Every MCP server Codex would load for a run: its home config (`CODEX_HOME`,
/// else `~/.codex`) and the project's `.codex/config.toml`.
export function codexConfiguredServers(env: NodeJS.ProcessEnv, cwd: string): string[] {
  const home = env.CODEX_HOME?.trim() || path.join(env.HOME?.trim() || os.homedir(), '.codex');
  return [...new Set([...mcpServerNamesIn(path.join(home, 'config.toml')), ...mcpServerNamesIn(path.join(cwd, '.codex', 'config.toml'))])];
}

/// One server in Codex's shape, or null when Codex can't run it that way
/// (an SSE server: Codex speaks stdio and streamable HTTP).
function codexServer(config: McpServerConfig, extraEnv: Record<string, string> = {}): Record<string, unknown> | null {
  const strings = (v: unknown): Record<string, string> =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'))
      : {};
  if (typeof config.command === 'string') {
    const env = { ...strings(config.env), ...extraEnv };
    return {
      command: config.command,
      args: Array.isArray(config.args) ? config.args.map(String) : [],
      ...(Object.keys(env).length ? { env } : {}),
      ...(typeof config.cwd === 'string' ? { cwd: config.cwd } : {}),
      enabled: true,
    };
  }
  if (typeof config.url === 'string' && config.type !== 'sse') {
    const headers = strings(config.headers);
    return { url: config.url, ...(Object.keys(headers).length ? { http_headers: headers } : {}), enabled: true };
  }
  return null;
}

/// The overrides that give Codex exactly `direct` and `relayed`: each server
/// it would load from its config files off, each of the run's on. Relayed
/// servers carry the run's relay token in their own env, since Codex hands an
/// MCP server only the env its entry names. `skipped` names the servers Codex
/// couldn't be given.
export function codexMcpOverrides(args: {
  configured: string[];
  direct: Record<string, McpServerConfig>;
  relayed: Record<string, McpServerConfig>;
  relayEnv: Record<string, string>;
}): { config: Record<string, unknown>; skipped: string[] } {
  const config: Record<string, unknown> = {};
  const skipped: string[] = [];
  const mine = new Set([...Object.keys(args.direct), ...Object.keys(args.relayed)]);
  for (const name of args.configured) if (!mine.has(name)) config[`mcp_servers.${tomlKey(name)}.enabled`] = false;
  for (const [name, c] of Object.entries(args.direct)) {
    const s = codexServer(c);
    if (s) config[`mcp_servers.${tomlKey(name)}`] = s;
    else {
      skipped.push(name);
      if (args.configured.includes(name)) config[`mcp_servers.${tomlKey(name)}.enabled`] = false;
    }
  }
  for (const [name, c] of Object.entries(args.relayed)) {
    const s = codexServer(c, args.relayEnv);
    if (s) config[`mcp_servers.${tomlKey(name)}`] = s;
    else skipped.push(name);
  }
  return { config, skipped };
}
