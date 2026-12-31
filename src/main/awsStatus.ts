// Whether each AWS MCP server can reach AWS right now, for the footer chip.
//
// A saved token lasts about an hour, but the CLI renews it by itself until the
// whole sign-in ends. So an expired token says nothing yet: ask the CLI to
// make a harmless call, which renews it when it can, and go by the answer.

import { spawn } from 'node:child_process';
import type { AwsAuthOverview, AwsServerState, AwsServerStatus, AwsSsoTarget } from '../shared/types';

/// The endpoint the CLI couldn't reach can have "sso" in its name, so rule out
/// the network first.
const OFFLINE = /could not connect|connect timeout|read timeout|connection was closed|name resolution|proxy/i;
const SIGNED_OUT = /sso (?:session|token)|token from sso|token .*(?:expired|does not exist)|aws sso login/i;

export function readProbe(code: number | null, stderr: string): AwsServerState {
  if (code === 0) return 'in';
  if (OFFLINE.test(stderr)) return 'unknown';
  return SIGNED_OUT.test(stderr) ? 'out' : 'unknown';
}

/// The reply is thrown away: only whether it worked matters.
export function probeAwsProfile(opts: {
  binary: string;
  target: AwsSsoTarget;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<AwsServerState> {
  const { binary, target, env, timeoutMs = 20_000 } = opts;
  const region = target.region ?? target.ssoRegion ?? 'us-east-1';
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn(binary, ['sts', 'get-caller-identity', '--profile', target.name, '--region', region], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    // Only the first call counts: a promise ignores later resolves.
    const finish = (state: AwsServerState) => {
      clearTimeout(timer);
      resolve(state);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish('unknown');
    }, timeoutMs);
    child.stderr?.on('data', (b: Buffer) => {
      stderr += b.toString();
    });
    child.on('error', () => finish('unknown'));
    child.on('close', (code) => finish(readProbe(code, stderr)));
  });
}

/// Servers on an SSO profile only: static keys never need a sign-in. Servers
/// that share a sign-in are checked once.
export async function awsServerStatus(
  overview: AwsAuthOverview,
  probe: (target: AwsSsoTarget) => Promise<AwsServerState>,
): Promise<AwsServerStatus[]> {
  const checks = new Map<string, Promise<AwsServerState>>();
  const found = overview.servers.flatMap((server) => {
    if (server.mixed) return [];
    const name = server.profile ?? 'default';
    const target = overview.ssoTargets.find((t) => t.kind === 'profile' && t.name === name);
    if (!target) return [];
    const session = target.ssoSession ?? target.startUrl ?? target.name;
    const check = checks.get(session) ?? (target.signedIn ? Promise.resolve<AwsServerState>('in') : probe(target));
    checks.set(session, check);
    return [{ server: server.name, profile: target.name, session, check }];
  });
  return Promise.all(found.map(async ({ check, ...rest }) => ({ ...rest, state: await check })));
}
