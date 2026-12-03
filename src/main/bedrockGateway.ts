// The desktop's way to Bedrock-hosted open models (backends/ergo.ts) without
// a Bedrock API key: the same loopback signing proxy overgo gives its workers
// (org/bedrockProxy.ts), signing here with the user's own credentials (the
// default chain: env keys, `AWS_PROFILE`, SSO, `~/.aws`). Started the first
// time a turn needs it, and only then.

import { addRunEnv } from './runEnv';
import { BedrockProxy, type BedrockSigner } from './org/bedrockProxy';
import { log } from './diagnostics';

let proxy: BedrockProxy | null = null;
let starting: Promise<void> | null = null;
let unhook: (() => void) | null = null;

export function localGatewayRunning(): boolean {
  return !!proxy && !starting;
}

/// Start the gateway for `region`, once. Resolves when runs see its URL.
export function startLocalGateway(region: string): Promise<void> {
  if (starting) return starting;
  if (proxy) return Promise.resolve();
  let signer: Promise<BedrockSigner> | null = null;
  const p = new BedrockProxy({
    region,
    signer: {
      sign: async (r) => (await (signer ??= import('./org/workerCloudSdk').then((m) => m.bedrockSigner(region)))).sign(r),
    },
    bearerToken: () => process.env.AWS_BEARER_TOKEN_BEDROCK?.trim() || undefined,
    log: (m) => log('warn', 'bedrock.gateway', m),
  });
  starting = p.start().then(
    () => {
      proxy = p;
      starting = null;
      unhook = addRunEnv((env) => ({ ...env, ...p.gatewayEnv() }));
      log('info', 'bedrock.gateway', `signing Bedrock calls for Codex in ${region}`);
    },
    (err) => {
      starting = null;
      throw err;
    },
  );
  return starting;
}

export function stopLocalGateway(): void {
  unhook?.();
  unhook = null;
  proxy?.stop();
  proxy = null;
}
