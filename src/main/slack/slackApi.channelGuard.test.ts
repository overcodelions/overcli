import { afterEach, describe, expect, it, vi } from 'vitest';
import { setChannelGuard, slackCall, slackConnectCheck, type FetchLike } from './slackApi';

function slack(info: Record<string, unknown> | { error: string }) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    const method = url.split('/').pop()!;
    calls.push(method);
    const body = method === 'conversations.info' ? ('error' in info ? { ok: false, error: info.error } : { ok: true, channel: info }) : { ok: true, ts: '1.1', channel: 'C1' };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchImpl, calls };
}

describe('posts into Slack Connect channels', () => {
  afterEach(() => setChannelGuard(null));

  it('are refused unless the org allows them', async () => {
    const { fetchImpl, calls } = slack({ is_ext_shared: true });
    let allow = false;
    setChannelGuard({ allowExternal: () => allow, isExternal: slackConnectCheck(() => {}) });
    const res = await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'the code' }, fetchImpl);
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('shared with another organisation') });
    expect(calls).toEqual(['conversations.info']);
    allow = true;
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'the code' }, fetchImpl)).toMatchObject({ ok: true });
  });

  it('go through to the org’s own channels, looking each up once', async () => {
    const { fetchImpl, calls } = slack({ is_ext_shared: false });
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}) });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'hi' }, fetchImpl)).toMatchObject({ ok: true });
    expect(await slackCall('files.completeUploadExternal', 'xoxb', { channel_id: 'C1', files: [] }, fetchImpl)).toMatchObject({ ok: true });
    expect(calls).toEqual(['conversations.info', 'chat.postMessage', 'files.completeUploadExternal']);
  });

  it('are let through, with one warning, when the app can’t look channels up', async () => {
    const { fetchImpl } = slack({ error: 'missing_scope' });
    const log = vi.fn();
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(log) });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'a' }, fetchImpl)).toMatchObject({ ok: true });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C2', text: 'b' }, fetchImpl)).toMatchObject({ ok: true });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('don’t look a channel up again while the app is known to lack the scope', async () => {
    const { fetchImpl, calls } = slack({ error: 'missing_scope' });
    let at = 0;
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}, 1000, () => at) });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'a' }, fetchImpl)).toMatchObject({ ok: true });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'b' }, fetchImpl)).toMatchObject({ ok: true });
    expect(calls.filter((c) => c === 'conversations.info')).toHaveLength(1);
    at = 2000;
    await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'c' }, fetchImpl);
    expect(calls.filter((c) => c === 'conversations.info')).toHaveLength(2);
  });

  it('cover edits too: an answer written into a card in a shared channel is refused', async () => {
    const { fetchImpl, calls } = slack({ is_ext_shared: true });
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}) });
    const res = await slackCall('chat.update', 'xoxb', { channel: 'C1', ts: '1.1', text: 'the answer' }, fetchImpl);
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('shared with another organisation') });
    expect(calls).toEqual(['conversations.info']);
    expect(await slackCall('chat.delete', 'xoxb', { channel: 'C1', ts: '1.1' }, fetchImpl)).toMatchObject({ ok: true });
  });

  it('are refused only for a channel never looked up, after a second try', async () => {
    const { fetchImpl, calls } = slack({ error: 'ratelimited' });
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}) });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'a' }, fetchImpl)).toMatchObject({ ok: false });
    expect(calls).toEqual(['conversations.info', 'conversations.info']);
  });

  it('get through on a second try when Slack blips once', async () => {
    let n = 0;
    const fetchImpl: FetchLike = async (url) => {
      const method = url.split('/').pop()!;
      const body = method === 'conversations.info' ? (n++ === 0 ? { ok: false, error: 'ratelimited' } : { ok: true, channel: { is_ext_shared: false } }) : { ok: true, ts: '1.1', channel: 'C1' };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}) });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'a' }, fetchImpl)).toMatchObject({ ok: true });
  });

  it('fall back on the last answer, however old, when Slack is busy', async () => {
    let busy = false;
    let at = 0;
    const fetchImpl: FetchLike = async (url) => {
      const method = url.split('/').pop()!;
      const body = method === 'conversations.info' ? (busy ? { ok: false, error: 'ratelimited' } : { ok: true, channel: { is_ext_shared: false } }) : { ok: true, ts: '1.1', channel: 'C1' };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}, 1000, () => at) });
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'a' }, fetchImpl)).toMatchObject({ ok: true });
    busy = true;
    at = 60_000;
    expect(await slackCall('chat.postMessage', 'xoxb', { channel: 'C1', text: 'b' }, fetchImpl)).toMatchObject({ ok: true });
  });

  it('leave everything else alone', async () => {
    const { fetchImpl, calls } = slack({ is_ext_shared: true });
    setChannelGuard({ allowExternal: () => false, isExternal: slackConnectCheck(() => {}) });
    expect(await slackCall('reactions.add', 'xoxb', { channel: 'C1', name: 'eyes' }, fetchImpl)).toMatchObject({ ok: true });
    expect(calls).toEqual(['reactions.add']);
  });
});
