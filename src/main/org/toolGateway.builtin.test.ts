import { createHmac, hkdfSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServerConfig } from '../mcpConfig';
import { MAX_NOTIFY_PER_RUN, builtinGatewayTools, openToolGateway, type GatewayCaller, type ToolGateway } from './toolGateway';

/// The bearer header a bound gateway entry carries.
const bearerOf = (config: { headers?: unknown }): string => (config.headers as Record<string, string>).Authorization;

const TOKEN = 'acme-secret-token-123';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  cleanup.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/// A remote MCP server that records what it was sent.
async function upstream(): Promise<{ url: string; seen: Array<{ auth?: string; body: string }> }> {
  const seen: Array<{ auth?: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'from the tool' }] } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp?key=abc`, seen };
}

function configFile(initial: Record<string, McpServerConfig>) {
  const servers = { ...initial };
  return { servers, read: () => ({ ...servers }), write: (name: string, c: McpServerConfig) => void (servers[name] = c) };
}

async function open(dir: string, file: ReturnType<typeof configFile>, callers: Record<string, GatewayCaller> = {}, calls: unknown[] = [], sent: unknown[] = []): Promise<ToolGateway> {
  const gw = await openToolGateway({
    dir: () => dir,
    callerFor: (id) => callers[id],
    onCall: (c) => calls.push(c),
    notify: async (req) => {
      sent.push(req);
      return req.to === 'nobody' ? { ok: false, error: 'Nobody in Slack is called “nobody”.' } : { ok: true, sentTo: req.to === 'manager' ? 'your manager' : req.to };
    },
  }, file);
  cleanup.push(() => gw.stop());
  return gw;
}

const call = (name: string) => JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: {} } });

async function post(url: string, auth: string | undefined, body: string): Promise<{ status: number; json: any }> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: auth } : {}) }, body });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const notify = (to: string, message: string) => rpc(3, 'tools/call', { name: 'notify', arguments: { to, message } });

describe('the gateway’s built-in notify', () => {
  it('speaks MCP to a worker’s run and sends through the server', async () => {
    const sent: Array<{ to: string; message: string; workerName?: string }> = [];
    const calls: unknown[] = [];
    const gw = await open(tmpDir(), configFile({}), { 'run-1': { workerName: 'Robin' } }, calls, sent);
    const url = `${gw.base()}overgo`;
    const key = `Bearer ${gw.keyFor('run-1')}`;
    expect((await post(url, key, rpc(1, 'initialize', { protocolVersion: '2025-06-18' }))).json.result).toMatchObject({ serverInfo: { name: 'overgo' }, capabilities: { tools: {} } });
    expect((await post(url, key, rpc(2, 'tools/list'))).json.result.tools.map((t: { name: string }) => t.name)).toEqual(['notify']);
    const res = await post(url, key, notify('manager', 'QA done for BILL-123: 6 pass, 0 fail.'));
    expect(res.json.result.content[0].text).toBe('Sent to your manager in Slack.');
    expect(sent).toEqual([{ conversationId: 'run-1', workerName: 'Robin', to: 'manager', message: 'QA done for BILL-123: 6 pass, 0 fail.' }]);
    expect(calls).toContainEqual({ tool: 'overgo', call: 'notify', who: 'Robin', allowed: true });
    expect((await post(url, key, notify('nobody', 'hi'))).json.result).toMatchObject({ isError: true });
    expect((await post(url, key, notify('', 'hi'))).json.result).toMatchObject({ isError: true });
  });

  it('stops at the most one run may send', async () => {
    const gw = await open(tmpDir(), configFile({}), { 'run-2': { workerName: 'Robin' } });
    const url = `${gw.base()}overgo`;
    const key = `Bearer ${gw.keyFor('run-2')}`;
    for (let i = 0; i < MAX_NOTIFY_PER_RUN; i++) expect((await post(url, key, notify('manager', `update ${i}`))).json.result.isError).toBeUndefined();
    expect((await post(url, key, notify('manager', 'one more'))).json.result.content[0].text).toContain('the most one run may');
  });

  it('answers no key but a run’s, and is offered only on a worker’s run', async () => {
    const gw = await open(tmpDir(), configFile({}), { 'run-3': { workerName: 'Robin' } });
    const url = `${gw.base()}overgo`;
    expect((await post(url, `Bearer ${gw.keyFor()}`, rpc(1, 'tools/list'))).status).toBe(401);
    expect((await post(url, undefined, rpc(1, 'tools/list'))).status).toBe(401);
    expect(builtinGatewayTools('run-3')).toMatchObject({ overgo: { type: 'http', url } });
    expect(builtinGatewayTools('not-a-worker-run')).toEqual({});
  });
});

describe('the gateway’s built-in ask_desktop', () => {
  it('is offered beside notify, hands the task over for the run, and keeps to the worker’s scope', async () => {
    const handed: Array<{ conversationId: string; task: string; kind?: string }> = [];
    const calls: Array<{ call: string; allowed: boolean }> = [];
    const gw = await openToolGateway({
      dir: () => tmpDir(),
      callerFor: (id) => ({ 'run-1': { workerName: 'Robin' }, 'run-2': { workerName: 'Sky', scopes: { overgo: { mode: 'only', calls: ['notify'] } } } } as Record<string, GatewayCaller>)[id],
      onCall: (c) => calls.push(c),
      notify: async () => ({ ok: true, sentTo: 'your manager' }),
      handOff: (req) => (handed.push(req), req.task.includes('nope') ? { ok: false, error: 'Robin isn’t allowed to hand work to a desktop.' } : { ok: true, message: 'Handed to Pat’s overcli.' }),
    }, configFile({}));
    cleanup.push(() => gw.stop());
    const url = `${gw.base()}overgo`;
    const key = `Bearer ${gw.keyFor('run-1')}`;
    expect((await post(url, key, rpc(1, 'tools/list'))).json.result.tools.map((t: { name: string }) => t.name)).toEqual(['notify', 'ask_desktop']);
    const ok = await post(url, key, rpc(2, 'tools/call', { name: 'ask_desktop', arguments: { task: 'Check the acme partner portal shows the new tier', kind: 'browser' } }));
    expect(ok.json.result).toEqual({ content: [{ type: 'text', text: 'Handed to Pat’s overcli.' }] });
    expect(handed[0]).toEqual({ conversationId: 'run-1', task: 'Check the acme partner portal shows the new tier', kind: 'browser' });
    const refused = await post(url, key, rpc(3, 'tools/call', { name: 'ask_desktop', arguments: { task: 'nope' } }));
    expect(refused.json.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('isn’t allowed') }] });
    const scoped = await post(url, `Bearer ${gw.keyFor('run-2')}`, rpc(4, 'tools/call', { name: 'ask_desktop', arguments: { task: 'Check the portal' } }));
    expect(scoped.json.result.isError).toBe(true);
    expect(handed).toHaveLength(2);
    expect(calls.map((c) => `${c.call}:${c.allowed}`)).toEqual(['ask_desktop:true', 'ask_desktop:false', 'ask_desktop:false']);
  });
});

describe('the gateway’s built-in build_status', () => {
  it('is offered on its own, reads the build for the run, and keeps to the worker’s scope', async () => {
    const asked: Array<{ conversationId: string; repo?: string; ref?: string }> = [];
    const calls: Array<{ call: string; allowed: boolean }> = [];
    const gw = await openToolGateway({
      dir: () => tmpDir(),
      callerFor: (id) => ({ 'run-1': { workerName: 'Robin' }, 'run-2': { workerName: 'Sky', scopes: { overgo: { mode: 'only', calls: ['notify'] } } }, 'run-3': { workerName: 'Lee', scopes: { overgo: { mode: 'read' } } } } as Record<string, GatewayCaller>)[id],
      onCall: (c) => calls.push(c),
      buildStatus: async (req) => (asked.push(req), req.ref === 'gone' ? { ok: false, error: 'billing has no branch gone on the host.' } : { ok: true, text: 'billing agent/BILL-7: the build failed.' }),
    }, configFile({}));
    cleanup.push(() => gw.stop());
    const url = `${gw.base()}overgo`;
    const key = `Bearer ${gw.keyFor('run-1')}`;
    expect(builtinGatewayTools('run-1')).toMatchObject({ overgo: { type: 'http', url } });
    const tools = (await post(url, key, rpc(1, 'tools/list'))).json.result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toEqual(['build_status']);
    expect(tools[0].inputSchema.required).toEqual(['ref']);
    const ok = await post(url, key, rpc(2, 'tools/call', { name: 'build_status', arguments: { repo: 'billing', ref: 'agent/BILL-7' } }));
    expect(ok.json.result).toEqual({ content: [{ type: 'text', text: 'billing agent/BILL-7: the build failed.' }] });
    expect(asked[0]).toEqual({ conversationId: 'run-1', repo: 'billing', ref: 'agent/BILL-7' });
    expect((await post(url, key, rpc(3, 'tools/call', { name: 'build_status', arguments: { ref: 'gone' } }))).json.result).toMatchObject({ isError: true });
    // A read-only scope still reads builds; a scope of just notify doesn't.
    expect((await post(url, `Bearer ${gw.keyFor('run-3')}`, rpc(4, 'tools/call', { name: 'build_status', arguments: { ref: 'main' } }))).json.result.isError).toBeUndefined();
    expect((await post(url, `Bearer ${gw.keyFor('run-2')}`, rpc(5, 'tools/call', { name: 'build_status', arguments: { ref: 'main' } }))).json.result.isError).toBe(true);
    expect(asked).toHaveLength(3);
    expect(calls.map((c) => `${c.call}:${c.allowed}`)).toEqual(['build_status:true', 'build_status:true', 'build_status:true', 'build_status:false']);
  });
});

describe('the gateway’s built-in update_pull_request', () => {
  it('is offered, edits for the run, and a read-only scope refuses it', async () => {
    const asked: unknown[] = [];
    const calls: Array<{ call: string; allowed: boolean }> = [];
    const gw = await openToolGateway({
      dir: () => tmpDir(),
      callerFor: (id) => ({ 'run-1': { workerName: 'Robin' }, 'run-2': { workerName: 'Lee', scopes: { overgo: { mode: 'read' } } } } as Record<string, GatewayCaller>)[id],
      onCall: (c) => calls.push(c),
      updatePullRequest: async (req) => (asked.push(req), { ok: true, text: 'Updated the description of pull request #12 in billing.' }),
    }, configFile({}));
    cleanup.push(() => gw.stop());
    const url = `${gw.base()}overgo`;
    expect((await post(url, `Bearer ${gw.keyFor('run-1')}`, rpc(1, 'tools/list'))).json.result.tools.map((t: { name: string }) => t.name)).toEqual(['update_pull_request']);
    const ok = await post(url, `Bearer ${gw.keyFor('run-1')}`, rpc(2, 'tools/call', { name: 'update_pull_request', arguments: { repo: 'billing', pr: 12, description: 'New words', ignored: true } }));
    expect(ok.json.result.content[0].text).toContain('pull request #12');
    expect(asked).toEqual([{ conversationId: 'run-1', repo: 'billing', pr: 12, description: 'New words' }]);
    const ro = await post(url, `Bearer ${gw.keyFor('run-2')}`, rpc(3, 'tools/call', { name: 'update_pull_request', arguments: { pr: 12, title: 'x' } }));
    expect(ro.json.result.isError).toBe(true);
    expect(asked).toHaveLength(1);
    expect(calls.map((c) => `${c.call}:${c.allowed}`)).toEqual(['update_pull_request:true', 'update_pull_request:false']);
  });
});
