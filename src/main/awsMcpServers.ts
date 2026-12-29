// Which AWS profile each AWS MCP server runs as, and switching it.
//
// A server is tied to one profile in its config, so signing in to another
// profile changes nothing on its own. Found by the proxy they launch, not by
// name: people keep a second one per region or account.

import type { AwsMcpServer } from '../shared/types';
import { listMcpServerNames, readMcpServer, writeMcpServer, type McpCli, type McpServerConfig, type Paths } from './mcpConfig';

const CLIS: McpCli[] = ['claude', 'codex', 'gemini'];

function argsOf(config: McpServerConfig): string[] {
  return Array.isArray(config.args) ? config.args.map(String) : [];
}

function envOf(config: McpServerConfig): Record<string, string | number | boolean> {
  return config.env && typeof config.env === 'object' && !Array.isArray(config.env) ? config.env : {};
}

function isAwsProxy(config: McpServerConfig | null): config is McpServerConfig {
  return !!config && [String(config.command ?? ''), ...argsOf(config)].some((a) => a.startsWith('mcp-proxy-for-aws'));
}

/// The proxy's own `--profile` wins over the environment.
function profileOf(config: McpServerConfig): string | null {
  const args = argsOf(config);
  const at = args.indexOf('--profile');
  const joined = args.find((a) => a.startsWith('--profile='));
  const named = at >= 0 ? args[at + 1] : joined?.slice('--profile='.length);
  return named || String(envOf(config).AWS_PROFILE ?? '') || null;
}

function read(cli: McpCli, name: string, paths?: Paths): McpServerConfig | null {
  return paths ? readMcpServer(cli, name, paths) : readMcpServer(cli, name);
}

export function listAwsMcpServers(paths?: Paths): AwsMcpServer[] {
  const found = new Map<string, { clis: McpCli[]; profiles: Set<string | null> }>();
  for (const cli of CLIS) {
    try {
      for (const name of listMcpServerNames(cli, paths)) {
        const config = read(cli, name, paths);
        if (!isAwsProxy(config)) continue;
        const entry = found.get(name) ?? { clis: [], profiles: new Set() };
        entry.clis.push(cli);
        entry.profiles.add(profileOf(config));
        found.set(name, entry);
      }
    } catch {
      // A config that doesn't parse hides that CLI's servers, not the panel.
    }
  }
  return [...found].map(([name, { clis, profiles }]) => ({
    name,
    clis,
    profile: profiles.size === 1 ? [...profiles][0] : null,
    ...(profiles.size > 1 ? { mixed: true } : {}),
  }));
}

/// Point one server at a profile in every CLI that has it. The default region
/// follows the profile's, when it has one. Everything else is left as it is.
export function setAwsMcpProfile(
  to: { server: string; profile: string; region?: string },
  paths?: Paths,
): { ok: true } | { ok: false; error: string } {
  let seen = 0;
  const errors: string[] = [];
  for (const cli of CLIS) {
    try {
      const config = read(cli, to.server, paths);
      if (!isAwsProxy(config)) continue;
      seen++;
      const next = withProfile(config, to.profile, to.region);
      if (JSON.stringify(next) === JSON.stringify(config)) continue;
      if (paths) writeMcpServer(cli, to.server, next, paths);
      else writeMcpServer(cli, to.server, next);
    } catch (err) {
      errors.push(`${cli}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length > 0) return { ok: false, error: `Couldn't switch every CLI. ${errors.join('; ')}` };
  return seen > 0 ? { ok: true } : { ok: false, error: `${to.server} is no longer set up as an AWS server.` };
}

function withProfile(config: McpServerConfig, profile: string, region?: string): McpServerConfig {
  const args: string[] = [];
  const old = argsOf(config);
  for (let i = 0; i < old.length; i++) {
    if (old[i] === '--profile') i++;
    else if (!old[i].startsWith('--profile=')) args.push(region && old[i].startsWith('AWS_REGION=') ? `AWS_REGION=${region}` : old[i]);
  }
  return { ...config, args, env: { ...envOf(config), AWS_PROFILE: profile } };
}
