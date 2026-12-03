// Amazon Ergo through Codex, served by Bedrock.
//
// Ergo is an open-weights model Amazon hosts on Bedrock. Bedrock serves it on
// an OpenAI-compatible Responses API (`bedrock-runtime.<region>.amazonaws.com
// /openai/v1`), which is the wire Codex already speaks, so Ergo runs as a
// Codex model with a custom provider rather than as a backend of its own:
// Codex's tools, sandbox and approvals all carry over.
//
// How the call reaches Bedrock, first match wins:
//   1. a signing gateway on loopback (`OVERCLI_BEDROCK_GATEWAY`). overgo starts
//      one for its workers so they never hold the server's credentials, and
//      the desktop starts one on demand to sign with the user's own profile;
//   2. a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`), sent straight to
//      Bedrock by Codex itself.
// The desktop's on-demand gateway is the caller's job (`needsLocalGateway`):
// this module only reads the environment it is given.

import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveBackendPath } from '../backendPaths';

/// The catalog id overcli shows and stores. Bedrock's own id is
/// `amazon.ergo-1.0`, called through an inference profile.
export const ERGO_MODEL = 'ergo-1.0';
const BEDROCK_ID = 'amazon.ergo-1.0';

/// The env var a gateway's URL travels in, and the placeholder key Codex
/// sends it. The gateway drops whatever key a client sends and signs the call
/// itself, but Codex refuses to start a provider whose `env_key` is unset.
export const GATEWAY_ENV = 'OVERCLI_BEDROCK_GATEWAY';
export const GATEWAY_KEY_ENV = 'OVERCLI_BEDROCK_GATEWAY_KEY';
const BEARER_ENV = 'AWS_BEARER_TOKEN_BEDROCK';

/// Codex's provider id. Its own name, so it can't collide with a provider the
/// user configured in `~/.codex/config.toml`.
const PROVIDER = 'overcli-bedrock';

/// Inference profiles Ergo is served through: it has no in-Region endpoint.
const PROFILES = new Set(['global', 'us']);

export function isErgoModel(model: string | undefined | null): boolean {
  const m = (model ?? '').trim().toLowerCase();
  return m === ERGO_MODEL || /^((global|us)\.)?amazon\.ergo-/.test(m);
}

/// Bedrock's id for `model`. An id that already names a profile passes
/// through, as does an org's override for it (Setup → Model ids). Otherwise
/// `OVERCLI_ERGO_PROFILE` picks the profile: `global` (the default, and the
/// cheaper of the two) or `us` to keep the call in US Regions.
export function ergoBedrockModelId(model: string, env: NodeJS.ProcessEnv, override?: string): string {
  if (override?.trim()) return override.trim();
  const m = model.trim();
  if (/^(global|us)\.amazon\.ergo-/i.test(m)) return m;
  const base = /^amazon\.ergo-/i.test(m) ? m : BEDROCK_ID;
  const wanted = env.OVERCLI_ERGO_PROFILE?.trim().toLowerCase() || 'global';
  return `${PROFILES.has(wanted) ? wanted : 'global'}.${base}`;
}

export function bedrockRegion(env: NodeJS.ProcessEnv): string {
  const r = env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || 'us-east-1';
  return /^[a-z0-9-]{1,30}$/.test(r) ? r : 'us-east-1';
}

/// True when nothing in `env` can carry an Ergo call: the desktop then has to
/// start a gateway that signs with the user's own credentials.
export function needsLocalGateway(env: NodeJS.ProcessEnv): boolean {
  return !env[GATEWAY_ENV]?.trim() && !env[BEARER_ENV]?.trim();
}

/// Whether a server can reach Bedrock for Ergo at all: a region for its
/// gateway, or a Bedrock API key. What it may call there is Bedrock's answer.
export function ergoReachable(env: NodeJS.ProcessEnv): boolean {
  return !!(env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || env[BEARER_ENV]?.trim() || env[GATEWAY_ENV]?.trim());
}

/// Whether Codex here can run Ergo even with no OpenAI sign-in: the CLI is
/// installed and Bedrock is in reach (a region, a key, a gateway, or on a
/// desktop an AWS profile). The health badge only knows OpenAI's sign-in, so
/// without this a Codex step on Ergo moved to another backend.
export function codexReachesBedrock(override?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!resolveBackendPath('codex', override)) return false;
  return ergoReachable(env) || existsSync(path.join(os.homedir(), '.aws'));
}

/// Whether `backend` serves `model` through Bedrock rather than its own sign-in.
export function servedByBedrock(backend: string | undefined, model: string | undefined, reach: boolean): boolean {
  return reach && backend === 'codex' && isErgoModel(model);
}

export interface ErgoCodexRoute {
  /// What Codex gets as `--model` / the thread's model.
  model: string;
  /// Config overrides as dotted keys: `-c key=value` on `codex exec`, the
  /// thread's `config` on app-server.
  config: Record<string, string>;
  /// Added to Codex's environment.
  env: Record<string, string>;
}

/// The Codex provider that sends `model` to Bedrock, or an error that says
/// what's missing.
export function ergoCodexRoute(
  model: string,
  env: NodeJS.ProcessEnv,
  override?: string,
): ErgoCodexRoute | { error: string } {
  const gateway = env[GATEWAY_ENV]?.trim();
  let baseUrl: string;
  let envKey: string;
  const extraEnv: Record<string, string> = {};
  if (gateway && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway)) {
    baseUrl = `${gateway}/openai/v1`;
    envKey = GATEWAY_KEY_ENV;
    extraEnv[GATEWAY_KEY_ENV] = 'signed-by-gateway';
  } else if (env[BEARER_ENV]?.trim()) {
    baseUrl = `https://bedrock-runtime.${bedrockRegion(env)}.amazonaws.com/openai/v1`;
    envKey = BEARER_ENV;
  } else {
    return {
      error:
        'Ergo runs on Amazon Bedrock and this machine has no way to reach it. Set AWS_BEARER_TOKEN_BEDROCK to a Bedrock API key, or sign in to an AWS profile that can call Bedrock.',
    };
  }
  const p = `model_providers.${PROVIDER}`;
  return {
    model: ergoBedrockModelId(model, env, override),
    config: {
      model_provider: PROVIDER,
      [`${p}.name`]: 'Amazon Bedrock',
      [`${p}.base_url`]: baseUrl,
      [`${p}.env_key`]: envKey,
      [`${p}.wire_api`]: 'responses',
    },
    env: extraEnv,
  };
}

export { codexConfigFlags } from './codexMcp';
