import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudePermissionBroker } from './claudePermissionBroker';
import { askAboutHookCall } from './codexHookAsk';
import type { UUID } from '../shared/types';

// RRW-codex-gate-untested: the hook's helper against a broker, and the
// wrapper's refusals when the helper gives no clear answer.
describe('the Codex gate hook', () => {
  const handler = vi.fn();
  const broker = new ClaudePermissionBroker((req) => handler(req));
  afterEach(() => {
    broker.shutdown();
    handler.mockReset();
  });

  it('prints the broker’s answer as Codex’s decision', async () => {
    const { launchEnv } = await broker.registerHookSession('hooked' as UUID);
    handler.mockImplementation((req: { requestId: string; toolInput: { command: string } }) =>
      broker.resolve('hooked' as UUID, req.requestId, req.toolInput.command === 'rg a' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Not on this run.' }),
    );
    const allowed = JSON.parse(await askAboutHookCall(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rg a' } }), launchEnv));
    expect(allowed.hookSpecificOutput).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'allow' });
    const denied = JSON.parse(await askAboutHookCall(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }), launchEnv));
    expect(denied.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: 'Not on this run.' });
  });

  it('gives no answer it wasn’t given: no broker, a wrong token, a call it can’t read', async () => {
    const { launchEnv } = await broker.registerHookSession('hooked' as UUID);
    const call = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    await expect(askAboutHookCall(call, {})).rejects.toThrow(/no overcli broker/);
    await expect(askAboutHookCall(call, { ...launchEnv, OVERCLI_PERM_TOKEN: 'forged' })).rejects.toThrow(/closed without a decision/);
    await expect(askAboutHookCall('not json', launchEnv)).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });

  describe('its wrapper', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-codex-hook-'));
    const wrapper = path.join(dir, 'codex-hook.sh');
    const stub = path.join(dir, 'helper.sh');
    // The shipped wrapper, with the helper it runs and its limit swapped for a stub's.
    const shipped = fs.readFileSync(path.join(__dirname, '../../deploy/codex/codex-hook.sh'), 'utf-8');
    fs.writeFileSync(wrapper, shipped.replace('timeout 540 /usr/local/bin/node /app/dist/main/codexHookHelper.js', `timeout 2 sh ${stub}`));
    const run = (helper: string, env: Record<string, string> = { OVERCLI_CODEX_GATE: '1' }) => {
      fs.writeFileSync(stub, helper);
      return spawnSync('sh', [wrapper], { input: '{}', env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf-8' });
    };
    const hasTimeout = (() => {
      try {
        execFileSync('sh', ['-c', 'command -v timeout'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();

    it.skipIf(!hasTimeout)('passes a clear answer through, and refuses on anything else', () => {
      const allow = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}';
      expect(run(`echo '${allow}'`)).toMatchObject({ status: 0, stdout: allow + '\n' });
      expect(run('exit 1').status).toBe(2);
      expect(run('echo not-an-answer').status).toBe(2);
      // An answer too late is no answer.
      expect(run(`sleep 4; echo '${allow}'`).status).toBe(2);
    });

    it.skipIf(!hasTimeout)('leaves runs overcli didn’t gate to Codex’s own sandbox', () => {
      expect(run('exit 1', {})).toMatchObject({ status: 0, stdout: '' });
    });
  });
});
