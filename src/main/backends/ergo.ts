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

import { existsSync, readFileSync } from 'node:fs';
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

/// Ergo takes one small step per tool call, and each is a round trip to
/// Bedrock and through the Codex gate: a code question ran 128 calls in four
/// and a half minutes. Asking it to batch its reads cuts the trips; other
/// models get nothing.
export const ERGO_BATCH_NOTE =
  'Work in few, large tool calls; each call is slow. Search for several things in one command ' +
  '(rg -n -e first -e second -e third), read the code around a match with context (rg -n -C 20) ' +
  'rather than finding a file and then opening it, and read several files or ranges in one command. ' +
  'Plan the searches you need, run them together, and only then look again.';

export function toolBatchNote(backend: string | undefined, model: string | undefined | null): string {
  return backend === 'codex' && isErgoModel(model) ? ERGO_BATCH_NOTE : '';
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
  return ergoReachable(env) || hasCloudCredentials(env);
}

/// Env vars that carry credentials (or a role) on their own: static keys, a
/// container's credentials endpoint, or a web-identity role.
const CREDENTIAL_ENV = [
  'AWS_ACCESS_KEY_ID',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
];

/// Whether this machine holds credentials the desktop's gateway can sign
/// with. The config directory merely existing used to count, so an empty one
/// passed preflight and the Ergo step then failed at its first model call: a
/// credentials or config file has to name at least one profile, or the env
/// has to carry keys or a role. `home` is a parameter for tests.
export function hasCloudCredentials(env: NodeJS.ProcessEnv, home: string = os.homedir()): boolean {
  if (CREDENTIAL_ENV.some((k) => env[k]?.trim())) return true;
  const dir = path.join(home, '.aws');
  const files = [
    env.AWS_SHARED_CREDENTIALS_FILE?.trim() || path.join(dir, 'credentials'),
    env.AWS_CONFIG_FILE?.trim() || path.join(dir, 'config'),
  ];
  return files.some((f) => namesAProfile(f));
}

/// The settings that say where a profile's credentials come from. A profile
/// holding only a region or an output format signs nothing.
const CREDENTIAL_SOURCE = /^\s*(aws_access_key_id|sso_session|sso_start_url|sso_account_id|role_arn|source_profile|credential_source|credential_process|web_identity_token_file|login_session)\s*=\s*\S/m;

/// True when the INI file at `file` has a profile (`[default]`,
/// `[profile acme]`) that names a credential source. `[sso-session acme]`
/// doesn't count on its own, and neither does a profile with only a region:
/// that passed preflight, and the Ergo step failed at its first model call.
function namesAProfile(file: string): boolean {
  try {
    if (!existsSync(file)) return false;
    const text = readFileSync(file, 'utf8');
    // Each section: its header, then its lines up to the next header.
    return text.split(/^(?=\s*\[)/m).some((section) => /^\s*\[\s*(?!sso-session\b|services\b)[^\]\s][^\]]*\]/.test(section) && CREDENTIAL_SOURCE.test(section));
  } catch {
    return false;
  }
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
  /// Taken out of Codex's environment: through the gateway, the server's own
  /// Bedrock API key, which the gateway holds and the run never needs.
  unsetEnv?: string[];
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
  // Codex treats a provider it takes for Bedrock as Bedrock: it then sends
  // AWS_BEARER_TOKEN_BEDROCK, when set, in place of `env_key` (checked with
  // 0.173). Right when talking to Bedrock itself; through the gateway that
  // is the server's key going where the gateway's belongs, which the gateway
  // refuses. So the gateway gets a name of its own, and the key is unset.
  let name = 'Amazon Bedrock';
  const unsetEnv: string[] = [];
  const extraEnv: Record<string, string> = {};
  if (gateway && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway)) {
    baseUrl = `${gateway}/openai/v1`;
    envKey = GATEWAY_KEY_ENV;
    name = 'overcli gateway';
    unsetEnv.push(BEARER_ENV);
    // The gateway's own key, which it handed the run (bedrockProxy.ts).
    const key = env[GATEWAY_KEY_ENV]?.trim();
    if (!key) return { error: 'The Bedrock gateway gave this run no key, so Ergo can’t use it. Restart overcli.' };
    extraEnv[GATEWAY_KEY_ENV] = key;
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
      [`${p}.name`]: name,
      [`${p}.base_url`]: baseUrl,
      [`${p}.env_key`]: envKey,
      [`${p}.wire_api`]: 'responses',
    },
    env: extraEnv,
    ...(unsetEnv.length ? { unsetEnv } : {}),
  };
}

export { codexConfigFlags } from './codexMcp';
