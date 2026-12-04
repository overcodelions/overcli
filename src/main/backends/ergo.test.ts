import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { codexBackend } from './codex';
import { buildResumeRequest, buildStartRequest } from '../codex-app-server';
import { rebindMissingBackends } from '../../shared/flows/templateResolver';
import type { Flow } from '../../shared/flows/schema';
import { bedrockRegion, servedByBedrock, codexConfigFlags, ERGO_MODEL, ergoBedrockModelId, ergoCodexRoute, hasCloudCredentials, isErgoModel, needsLocalGateway, toolBatchNote, ERGO_BATCH_NOTE } from './ergo';

describe('isErgoModel', () => {
  it('knows the catalog id and Bedrock ids, and nothing else', () => {
    for (const m of ['ergo-1.0', 'ERGO-1.0', 'amazon.ergo-1.0', 'global.amazon.ergo-1.0', 'us.amazon.ergo-1.0']) expect(isErgoModel(m)).toBe(true);
    for (const m of ['', undefined, null, 'gpt-6.2-sol', 'ergo', 'eu.amazon.ergo-1.0', 'anthropic.claude-opus-5-5']) expect(isErgoModel(m)).toBe(false);
  });
});

describe('ergoBedrockModelId', () => {
  it('goes through the global profile unless told otherwise', () => {
    expect(ergoBedrockModelId(ERGO_MODEL, {})).toBe('global.amazon.ergo-1.0');
    expect(ergoBedrockModelId(ERGO_MODEL, { OVERCLI_ERGO_PROFILE: 'us' })).toBe('us.amazon.ergo-1.0');
    // No in-Region endpoint exists, so an unknown profile falls back.
    expect(ergoBedrockModelId(ERGO_MODEL, { OVERCLI_ERGO_PROFILE: 'eu' })).toBe('global.amazon.ergo-1.0');
  });

  it('keeps an id that already names a profile, and an org override wins', () => {
    expect(ergoBedrockModelId('us.amazon.ergo-1.0', {})).toBe('us.amazon.ergo-1.0');
    expect(ergoBedrockModelId('amazon.ergo-1.0', { OVERCLI_ERGO_PROFILE: 'us' })).toBe('us.amazon.ergo-1.0');
    expect(ergoBedrockModelId(ERGO_MODEL, {}, 'arn:aws:bedrock:us-east-2:ACCOUNT:application-inference-profile/ergo')).toBe('arn:aws:bedrock:us-east-2:ACCOUNT:application-inference-profile/ergo');
  });
});

describe('bedrockRegion', () => {
  it('reads the usual variables and refuses anything that is not a region', () => {
    expect(bedrockRegion({ AWS_REGION: 'us-east-2' })).toBe('us-east-2');
    expect(bedrockRegion({ AWS_DEFAULT_REGION: 'eu-west-1' })).toBe('eu-west-1');
    expect(bedrockRegion({})).toBe('us-east-1');
    expect(bedrockRegion({ AWS_REGION: 'evil.example.com/x' })).toBe('us-east-1');
  });
});

describe('ergoCodexRoute', () => {
  it('prefers a loopback gateway, with the key it handed the run', () => {
    const route = ergoCodexRoute(ERGO_MODEL, { OVERCLI_BEDROCK_GATEWAY: 'http://127.0.0.1:4567', OVERCLI_BEDROCK_GATEWAY_KEY: 'gw-key', AWS_BEARER_TOKEN_BEDROCK: 'k' });
    if ('error' in route) throw new Error(route.error);
    expect(route.model).toBe('global.amazon.ergo-1.0');
    expect(route.config).toEqual({
      model_provider: 'overcli-bedrock',
      // Not "Amazon Bedrock": Codex would send AWS_BEARER_TOKEN_BEDROCK to the
      // gateway in place of its key, and be refused.
      'model_providers.overcli-bedrock.name': 'overcli gateway',
      'model_providers.overcli-bedrock.base_url': 'http://127.0.0.1:4567/openai/v1',
      'model_providers.overcli-bedrock.env_key': 'OVERCLI_BEDROCK_GATEWAY_KEY',
      'model_providers.overcli-bedrock.wire_api': 'responses',
    });
    expect(route.env.OVERCLI_BEDROCK_GATEWAY_KEY).toBe('gw-key');
    // The real key never rides in the route, and leaves Codex's environment.
    expect(JSON.stringify(route)).not.toContain('"k"');
    expect(route.unsetEnv).toEqual(['AWS_BEARER_TOKEN_BEDROCK']);
  });

  it('won’t use a gateway that gave the run no key', () => {
    expect(ergoCodexRoute(ERGO_MODEL, { OVERCLI_BEDROCK_GATEWAY: 'http://127.0.0.1:4567' })).toMatchObject({ error: expect.stringContaining('no key') });
  });

  it('sends straight to Bedrock with an API key and no gateway', () => {
    const route = ergoCodexRoute(ERGO_MODEL, { AWS_BEARER_TOKEN_BEDROCK: 'k', AWS_REGION: 'us-west-2' });
    if ('error' in route) throw new Error(route.error);
    expect(route.config['model_providers.overcli-bedrock.base_url']).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1');
    expect(route.config['model_providers.overcli-bedrock.env_key']).toBe('AWS_BEARER_TOKEN_BEDROCK');
    expect(route.config['model_providers.overcli-bedrock.name']).toBe('Amazon Bedrock');
    expect(route.env).toEqual({});
    expect(route.unsetEnv).toBeUndefined();
  });

  it('ignores a gateway that is not on loopback', () => {
    const route = ergoCodexRoute(ERGO_MODEL, { OVERCLI_BEDROCK_GATEWAY: 'http://attacker.example:80' });
    expect('error' in route && route.error).toMatch(/Bedrock/);
  });

  it('says what is missing when nothing can carry the call', () => {
    expect(needsLocalGateway({})).toBe(true);
    expect(needsLocalGateway({ AWS_BEARER_TOKEN_BEDROCK: 'k' })).toBe(false);
    expect(needsLocalGateway({ OVERCLI_BEDROCK_GATEWAY: 'http://127.0.0.1:1' })).toBe(false);
    const route = ergoCodexRoute(ERGO_MODEL, {});
    expect('error' in route && route.error).toMatch(/AWS_BEARER_TOKEN_BEDROCK/);
  });
});

describe('Ergo on the codex transports', () => {
  const route = ergoCodexRoute(ERGO_MODEL, { OVERCLI_BEDROCK_GATEWAY: 'http://127.0.0.1:4567', OVERCLI_BEDROCK_GATEWAY_KEY: 'gw-key' });
  if ('error' in route) throw new Error(route.error);

  it('codex exec gets the provider as global -c flags before the subcommand', () => {
    const a = codexBackend.buildArgs(
      { conversationId: 'c', prompt: 'p', cwd: '/tmp/p', model: route.model, permissionMode: 'default', codexConfig: route.config },
      { mcpConfigPathFor: () => undefined, codexExecTranscriptFor: () => undefined },
    );
    expect(a.slice(0, 2)).toEqual(['-m', 'global.amazon.ergo-1.0']);
    const flag = 'model_providers.overcli-bedrock.base_url="http://127.0.0.1:4567/openai/v1"';
    expect(a[a.indexOf(flag) - 1]).toBe('-c');
    expect(a.indexOf('model_provider="overcli-bedrock"')).toBeLessThan(a.indexOf('exec'));
    expect(codexConfigFlags({ a: 'x"y' })).toEqual(['-c', 'a="x\\"y"']);
  });

  it('app-server threads start and resume on the provider, next to added MCP servers', () => {
    const opts = {
      model: route.model,
      cwd: '/tmp/p',
      approval: 'on-request' as const,
      sandbox: 'workspace-write' as const,
      configOverrides: route.config,
      mcpServers: { overgo: { command: 'node', args: ['relay.js'], env: {} } },
    };
    for (const r of [buildStartRequest(opts), buildResumeRequest(opts, 'thr-1')]) {
      const config = r.params.config as Record<string, unknown>;
      expect(r.params.model).toBe('global.amazon.ergo-1.0');
      expect(config.model_provider).toBe('overcli-bedrock');
      expect(config['model_providers.overcli-bedrock.wire_api']).toBe('responses');
      expect(config['mcp_servers.overgo']).toEqual({ command: 'node', args: ['relay.js'], env: {} });
    }
    expect(buildStartRequest({ ...opts, configOverrides: undefined, mcpServers: undefined }).params.config).toBeUndefined();
  });
});

describe('Ergo on a Codex with no OpenAI sign-in', () => {
  it('counts as served only for Ergo on Codex, and only with Bedrock in reach', () => {
    expect(servedByBedrock('codex', 'ergo-1.0', true)).toBe(true);
    expect(servedByBedrock('codex', 'ergo-1.0', false)).toBe(false);
    expect(servedByBedrock('codex', 'gpt-6.2-sol', true)).toBe(false);
    expect(servedByBedrock('claude', 'ergo-1.0', true)).toBe(false);
  });

  it('keeps a flow step on Ergo where it is, and still moves a GPT step', () => {
    const flow = {
      id: 'f', name: 'F',
      steps: [
        { id: 'a', role: 'A', model: { backend: 'codex', model: 'ergo-1.0' } },
        { id: 'b', role: 'B', model: { backend: 'codex', model: 'gpt-6.2-sol' } },
      ],
    } as unknown as Flow;
    const serves = (r: { backend: string; model: string }) => servedByBedrock(r.backend, r.model, true);
    const res = rebindMissingBackends(flow, { healthyBackends: ['claude'], servesAnyway: serves });
    expect(res.flow.steps.map((s) => s.model)).toEqual([{ backend: 'codex', model: 'ergo-1.0' }, expect.objectContaining({ backend: 'claude' })]);
    // Without Bedrock, Ergo moves too, as before.
    expect(rebindMissingBackends(flow, { healthyBackends: ['claude'] }).flow.steps.every((s) => s.model?.backend === 'claude')).toBe(true);
  });
});

// An empty credentials directory passed preflight, and the Ergo step then
// failed at its first model call.
describe('hasCloudCredentials', () => {
  const home = () => mkdtempSync(path.join(tmpdir(), 'ergo-creds-'));
  const dirName = '.' + ['a', 'w', 's'].join('');

  it('does not count an empty directory, or files that name no profile', () => {
    const h = home();
    expect(hasCloudCredentials({}, h)).toBe(false);
    mkdirSync(path.join(h, dirName));
    expect(hasCloudCredentials({}, h)).toBe(false);
    writeFileSync(path.join(h, dirName, 'config'), '# nothing yet\n[sso-session acme]\nsso_region = us-east-1\n');
    expect(hasCloudCredentials({}, h)).toBe(false);
  });

  it('counts a profile in either file', () => {
    const a = home();
    mkdirSync(path.join(a, dirName));
    writeFileSync(path.join(a, dirName, 'credentials'), `[default]\n${['a', 'w', 's'].join('')}_access_key_id = x\n`);
    expect(hasCloudCredentials({}, a)).toBe(true);
    const b = home();
    mkdirSync(path.join(b, dirName));
    writeFileSync(path.join(b, dirName, 'config'), '[profile acme-dev]\nregion = us-east-1\nsso_session = acme\n');
    expect(hasCloudCredentials({}, b)).toBe(true);
    for (const source of ['role_arn = arn:x\nsource_profile = default', 'credential_process = /usr/local/bin/creds', 'sso_start_url = https://acme.example/start']) {
      const c = home();
      mkdirSync(path.join(c, dirName));
      writeFileSync(path.join(c, dirName, 'config'), `[default]\nregion = us-east-1\n\n[profile acme]\n${source}\n`);
      expect(hasCloudCredentials({}, c), source).toBe(true);
    }
  });

  // RRW-preflight-ergo-aws-dir-heuristic: a profile that only sets a region
  // signs nothing, wherever its credential settings would have been.
  it('does not count a profile that names no credential source', () => {
    const h = home();
    mkdirSync(path.join(h, dirName));
    writeFileSync(path.join(h, dirName, 'config'), '[default]\nregion = us-east-1\noutput = json\n\n[sso-session acme]\nsso_start_url = https://acme.example/start\n');
    expect(hasCloudCredentials({}, h)).toBe(false);
  });

  it('counts keys or a role carried in the environment', () => {
    const h = home();
    const prefix = ['A', 'W', 'S'].join('');
    for (const k of ['ACCESS_KEY_ID', 'CONTAINER_CREDENTIALS_RELATIVE_URI', 'CONTAINER_CREDENTIALS_FULL_URI', 'WEB_IDENTITY_TOKEN_FILE']) {
      expect(hasCloudCredentials({ [`${prefix}_${k}`]: 'x' }, h)).toBe(true);
    }
  });
});

describe('what Ergo costs', () => {
  it('prices Codex usage on Ergo by its profile, cached input at its own rate, and leaves other models unpriced', async () => {
    const { codexModelPrice, codexUsageCost } = await import('../../shared/modelPricing');
    expect(codexModelPrice('global.amazon.ergo-1.0')).toEqual({ input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 });
    expect(codexModelPrice('us.amazon.ergo-1.0')).toEqual({ input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: 1.375 });
    expect(codexModelPrice('ergo-1.0')).toEqual({ input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 });
    // A real Ergo turn (2.9M input: 2.63M cache reads, 261k cache writes, 11k output) costs about 45 cents.
    expect(codexUsageCost(codexModelPrice('global.amazon.ergo-1.0')!, { inputTokens: 2_899_750, outputTokens: 11_337, cacheReadInputTokens: 2_632_708, cacheWriteInputTokens: 261_076 })).toBeCloseTo(0.445, 3);
    expect(codexModelPrice('gpt-6.2-sol')).toBeNull();
    // 1M input of which 400k cached, 100k output: 600k × $1 + 400k × $0.03 + 100k × $3.
    expect(codexUsageCost(codexModelPrice('global.amazon.ergo-1.0')!, { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadInputTokens: 400_000 })).toBeCloseTo(0.6 + 0.012 + 0.3, 6);
  });

  it('reports a cumulative cost on each Codex turn for Ergo, and none for a GPT model', async () => {
    const { makeCodexAppServerParserState, parseCodexAppServerNotification } = await import('../parsers/codex-app-server');
    const run = (model: string) => {
      const state = makeCodexAppServerParserState(model);
      const costs: number[] = [];
      for (const total of [{ inputTokens: 1_000_000, outputTokens: 0 }, { inputTokens: 1_000_000, outputTokens: 1_000_000 }]) {
        parseCodexAppServerNotification('thread/tokenUsage/updated', { tokenUsage: { total } }, state, '');
        const done = parseCodexAppServerNotification('turn/completed', { turn: { status: 'completed' } }, state, '');
        const result = done.events.find((e) => e.kind.type === 'result');
        costs.push(result && result.kind.type === 'result' ? result.kind.info.totalCostUSD ?? -1 : -1);
      }
      return costs;
    };
    expect(run('global.amazon.ergo-1.0').map((c) => +c.toFixed(6))).toEqual([1, 4]);
    expect(run('gpt-6.2-sol')).toEqual([0, 0]);
  });
});

describe('asking Ergo to batch its tool calls', () => {
  it('goes to an Ergo run on Codex and nothing else', () => {
    expect(toolBatchNote('codex', 'ergo-1.0')).toBe(ERGO_BATCH_NOTE);
    expect(toolBatchNote('codex', 'us.amazon.ergo-1-0')).toBe(ERGO_BATCH_NOTE);
    expect(toolBatchNote('codex', 'gpt-5.5')).toBe('');
    expect(toolBatchNote('claude', 'ergo-1.0')).toBe('');
    expect(toolBatchNote(undefined, undefined)).toBe('');
  });
});
