// The few Slack Web API calls the bridge makes, over plain `fetch`.
//
// No SDK: five methods, all JSON in and JSON out, and the bridge has to load
// under `overcli serve` with nothing Electron-shaped on its import graph. Every
// call returns a result rather than throwing — the bridge sits on the run
// observer path, and a Slack outage must never take a worker's run down.

import { notePosted, scrubOutboundFile, scrubOutboundText } from '../secretScrub';
import { slackIcon } from '../../shared/flows/avatars';

export const SLACK_API_BASE = 'https://slack.com/api';

/// Long enough for Slack on a slow day, short enough that a hung request
/// cannot hold the observer's promise chain open.
export const SLACK_TIMEOUT_MS = 10_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type SlackResult<T> = { ok: true; data: T } | { ok: false; error: string };

/// Whether a call failed because the app lacks a permission. `slackCall` says
/// which method failed in its error, so compare with this rather than `===`.
export function isMissingScope(error: string): boolean {
  return /\bmissing_scope\b/.test(error);
}

/// Methods that put something in front of people in a channel. An edit counts:
/// a worker's answer is written into the card it posted earlier (chat.update),
/// and the channel may have been shared since that card went up.
const POSTS = new Set(['chat.postMessage', 'chat.postEphemeral', 'chat.scheduleMessage', 'chat.meMessage', 'chat.update', 'files.completeUploadExternal']);

/// Whether a channel is shared with another organisation (Slack Connect),
/// and whether overgo may post there anyway (`OrgPolicy.externalSlackChannels`).
/// Set by the org server; unset (the desktop, a test): no check.
export interface ChannelGuard {
  allowExternal(): boolean;
  isExternal(channel: string, token: string, fetchImpl: FetchLike): Promise<boolean>;
}

let channelGuard: ChannelGuard | null = null;

export function setChannelGuard(guard: ChannelGuard | null): void {
  channelGuard = guard;
}

/// The refusal for a post into a channel the org keeps overgo out of, or null.
async function refusedPost(method: string, token: string, body: Record<string, unknown>, fetchImpl: FetchLike): Promise<string | null> {
  if (!channelGuard || !POSTS.has(method) || channelGuard.allowExternal()) return null;
  const channel = typeof body.channel === 'string' ? body.channel : typeof body.channel_id === 'string' ? body.channel_id : '';
  if (!channel) return null;
  try {
    if (!(await channelGuard.isExternal(channel, token, fetchImpl))) return null;
  } catch {
    // Can't tell: refuse. A post that waits costs a reply; one that went to
    // another company can't be taken back.
  }
  return `Slack ${method}: this channel is shared with another organisation, and the org's rules keep overgo out of those (externalSlackChannels).`;
}

/// A cached Slack Connect check over `conversations.info`, for `setChannelGuard`.
/// Answers are kept a while: a channel is rarely shared or unshared, and a
/// lookup on every post would double the calls. Without the scope to look
/// (channels:read and its kin) it can't tell, and says so once rather than
/// stopping every post; that answer is kept like any other, so a post doesn't
/// pay for a lookup bound to fail. A lookup that fails another way (a rate limit, a
/// blip) is tried once more, then falls back on the last answer for that
/// channel however old: a worker's reply isn't dropped because Slack was
/// busy. Only a channel never looked up, with Slack failing twice, is refused.
export function slackConnectCheck(log: (message: string) => void, ttlMs = 10 * 60_000, now: () => number = Date.now): ChannelGuard['isExternal'] {
  const known = new Map<string, { external: boolean; at: number }>();
  let warned = false;
  return async (channel, token, fetchImpl) => {
    const hit = known.get(channel);
    if (hit && now() - hit.at < ttlMs) return hit.external;
    type Info = { channel?: { is_ext_shared?: boolean; is_pending_ext_shared?: boolean } };
    let res = await slackRead<Info>('conversations.info', token, { channel }, fetchImpl);
    if (!res.ok && !isMissingScope(res.error)) res = await slackRead<Info>('conversations.info', token, { channel }, fetchImpl);
    if (!res.ok) {
      if (isMissingScope(res.error)) {
        if (!warned) log('Slack Connect channels can\'t be told apart: the app needs channels:read, groups:read, im:read and mpim:read. Workers may post in shared channels until it has them.');
        warned = true;
        /// Kept for the TTL like a real answer: a scope is added by reinstalling
        /// the app, so asking again before then would only fail again.
        known.set(channel, { external: false, at: now() });
        if (known.size > 2000) known.delete(known.keys().next().value!);
        return false;
      }
      if (hit) return hit.external;
      throw new Error(res.error);
    }
    const external = res.data.channel?.is_ext_shared === true || res.data.channel?.is_pending_ext_shared === true;
    known.set(channel, { external, at: now() });
    if (known.size > 2000) known.delete(known.keys().next().value!);
    return external;
  };
}

export async function slackCall<T extends object>(
  method: string,
  token: string,
  body: Record<string, unknown>,
  fetchImpl: FetchLike = fetch,
): Promise<SlackResult<T>> {
  const refused = await refusedPost(method, token, body, fetchImpl);
  if (refused) return { ok: false, error: refused };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SLACK_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${SLACK_API_BASE}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      // Every message, update and form goes through here: credentials are
      // scrubbed out of its text by the org's rule (secretScrub.ts).
      body: JSON.stringify(scrubOutboundText(body, method)),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `Slack ${method} returned HTTP ${res.status}.` };
    const json = (await res.json()) as { ok?: boolean; error?: string } & T;
    if (!json.ok) return { ok: false, error: `Slack ${method}: ${json.error ?? 'unknown error'}` };
    if (method === 'chat.postMessage') notePosted(body, json as { channel?: unknown; ts?: unknown });
    return { ok: true, data: json };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { ok: false, error: aborted ? `Slack ${method} timed out.` : `Slack ${method}: ${String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

export interface SlackIdentity {
  teamId: string;
  team: string;
  botUserId: string;
}

export async function authTest(botToken: string, fetchImpl?: FetchLike): Promise<SlackResult<SlackIdentity>> {
  const res = await slackCall<{ team_id: string; team: string; user_id: string }>('auth.test', botToken, {}, fetchImpl);
  if (!res.ok) return res;
  return { ok: true, data: { teamId: res.data.team_id, team: res.data.team, botUserId: res.data.user_id } };
}

/// A fresh Socket Mode URL. Each is single-use: reconnecting asks again.
export async function openConnection(appToken: string, fetchImpl?: FetchLike): Promise<SlackResult<string>> {
  const res = await slackCall<{ url: string }>('apps.connections.open', appToken, {}, fetchImpl);
  return res.ok ? { ok: true, data: res.data.url } : res;
}

export interface SlackPerson {
  id: string;
  name: string;
  handle: string;
  title?: string;
}

/// Everyone in the workspace who could be invited: real people, not bots,
/// not deactivated. Needs the `users:read` scope. Paged through to the end.
export async function listPeople(botToken: string, fetchImpl?: FetchLike): Promise<SlackResult<SlackPerson[]>> {
  const out: SlackPerson[] = [];
  let cursor = '';
  for (let page = 0; page < 50; page++) {
    const res = await slackCall<{
      members: Array<{ id: string; name: string; deleted?: boolean; is_bot?: boolean; real_name?: string; profile?: { real_name?: string; display_name?: string; title?: string } }>;
      response_metadata?: { next_cursor?: string };
    }>('users.list', botToken, { limit: 200, ...(cursor ? { cursor } : {}) }, fetchImpl);
    if (!res.ok) return res;
    for (const m of res.data.members) {
      if (m.deleted || m.is_bot || m.id === 'USLACKBOT') continue;
      out.push({
        id: m.id,
        name: m.profile?.real_name || m.real_name || m.name,
        handle: m.profile?.display_name || m.name,
        ...(m.profile?.title ? { title: m.profile.title } : {}),
      });
    }
    cursor = res.data.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return { ok: true, data: out };
}

/// A person's name as Slack shows it. Needs the `users:read` scope.
export async function userName(botToken: string, userId: string, fetchImpl?: FetchLike): Promise<string | null> {
  const res = await slackRead<{ user?: { name?: string; real_name?: string; profile?: { real_name?: string; display_name?: string } } }>('users.info', botToken, { user: userId }, fetchImpl);
  if (!res.ok || !res.data.user) return null;
  const u = res.data.user;
  return (u.profile?.real_name || u.real_name || u.profile?.display_name || u.name || '').trim() || null;
}

/// The Slack member with this email, for company sign-in. Needs the
/// `users:read.email` scope.
export async function lookupByEmail(botToken: string, email: string, fetchImpl?: FetchLike): Promise<SlackResult<{ id: string; name: string }>> {
  // users.lookupByEmail takes form parameters, not JSON.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SLACK_TIMEOUT_MS);
  try {
    const res = await (fetchImpl ?? fetch)(`${SLACK_API_BASE}/users.lookupByEmail?email=${encodeURIComponent(email)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${botToken}` },
      signal: controller.signal,
    });
    const json = (await res.json()) as { ok?: boolean; error?: string; user?: { id: string; deleted?: boolean; real_name?: string; profile?: { real_name?: string } } };
    if (!json.ok || !json.user || json.user.deleted) return { ok: false, error: `Slack users.lookupByEmail: ${json.error ?? 'not found'}` };
    return { ok: true, data: { id: json.user.id, name: json.user.profile?.real_name || json.user.real_name || email } };
  } catch (err) {
    return { ok: false, error: `Slack users.lookupByEmail: ${String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

/// One message, by channel and timestamp — what a reaction was left on.
/// Needs channels:history (groups:history for private channels).
/// A read method, form-encoded: Slack's read methods take their arguments as
/// form fields or a query string, and ignore a JSON body.
export async function slackRead<T extends object>(
  method: string,
  token: string,
  params: Record<string, string | number | boolean>,
  fetchImpl: FetchLike = fetch,
): Promise<SlackResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SLACK_TIMEOUT_MS);
  try {
    const form = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const res = await fetchImpl(`${SLACK_API_BASE}/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `Slack ${method} returned HTTP ${res.status}.` };
    const json = (await res.json()) as { ok?: boolean; error?: string } & T;
    if (!json.ok) return { ok: false, error: `Slack ${method}: ${json.error ?? 'unknown error'}` };
    return { ok: true, data: json };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { ok: false, error: aborted ? `Slack ${method} timed out.` : `Slack ${method}: ${String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

/// A file someone shared in Slack, as the bot sees it.
export interface SlackFile {
  id: string;
  name: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  permalink?: string;
}

const MAX_SLACK_ATTACHMENTS = 10;
const MAX_SLACK_ATTACHMENT_BYTES = 25_000_000;
/// All of one message's files together. Each is held as base64 until it's
/// handed on, so without this ten big files would be a third of a gigabyte
/// at once, per message, and a few threads at a time could exhaust a small
/// server.
export const MAX_SLACK_MESSAGE_BYTES = 50_000_000;

/// Files someone shared in Slack, as attachments work can read. `failed`: the
/// names that didn't come through (too many, too big, over what one message
/// can carry, no access), to say so rather than losing them quietly.
export async function slackAttachments(
  files: SlackFile[],
  download: (url: string, maxBytes: number) => Promise<Buffer | null>,
): Promise<{ attachments: Array<{ id: string; mimeType: string; dataBase64: string; label?: string; size?: number }>; failed: string[] }> {
  const attachments: Array<{ id: string; mimeType: string; dataBase64: string; label?: string; size?: number }> = [];
  const failed: string[] = [];
  let left = MAX_SLACK_MESSAGE_BYTES;
  for (const f of files) {
    const cap = Math.min(MAX_SLACK_ATTACHMENT_BYTES, left);
    const fits = attachments.length < MAX_SLACK_ATTACHMENTS && f.url_private && cap > 0 && (f.size ?? 0) <= cap;
    const bytes = fits && f.url_private ? await download(f.url_private, cap).catch(() => null) : null;
    // Slack's size is only what it says; the download's own cap is the check.
    if (bytes && bytes.length <= cap) {
      left -= bytes.length;
      attachments.push({ id: f.id, mimeType: f.mimetype || 'application/octet-stream', dataBase64: bytes.toString('base64'), label: f.name, size: bytes.length });
    } else failed.push(f.name || 'a file');
  }
  return { attachments, failed };
}

export interface SlackMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  /// The name a bot message was posted as (a worker's or a team's).
  username?: string;
  text: string;
  files?: SlackFile[];
}

/// A thread, oldest first. Needs the history scope for the conversation type.
export async function fetchThread(botToken: string, channel: string, threadTs: string, fetchImpl?: FetchLike): Promise<SlackResult<SlackMessage[]>> {
  const res = await slackRead<{ messages?: Array<Partial<SlackMessage>> }>('conversations.replies', botToken, { channel, ts: threadTs, limit: 50 }, fetchImpl);
  if (!res.ok) return res;
  return { ok: true, data: (res.data.messages ?? []).filter((m): m is Partial<SlackMessage> & { ts: string } => typeof m.ts === 'string').map((m) => ({ ...m, ts: m.ts, text: m.text ?? '' })) };
}

/// The last few messages in a channel before `beforeTs`, oldest first: what
/// "this ticket" in a top-level mention may point at.
export async function fetchRecent(botToken: string, channel: string, beforeTs: string, limit: number, fetchImpl?: FetchLike): Promise<SlackResult<SlackMessage[]>> {
  const res = await slackRead<{ messages?: Array<Partial<SlackMessage>> }>('conversations.history', botToken, { channel, latest: beforeTs, inclusive: false, limit }, fetchImpl);
  if (!res.ok) return res;
  return { ok: true, data: (res.data.messages ?? []).filter((m): m is Partial<SlackMessage> & { ts: string } => typeof m.ts === 'string').map((m) => ({ ...m, ts: m.ts, text: m.text ?? '' })).reverse() };
}

/// A shared file's bytes. Needs `files:read`; capped so a video can't fill memory.
export async function downloadFile(botToken: string, url: string, maxBytes: number, fetchImpl: FetchLike = fetch): Promise<SlackResult<Buffer>> {
  try {
    if (!/^https:\/\/files\.slack\.com\//.test(url)) return { ok: false, error: 'Not a Slack file address.' };
    const res = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${botToken}` } });
    if (!res.ok) return { ok: false, error: `Slack file returned HTTP ${res.status}.` };
    const tooLarge = { ok: false as const, error: 'That file is too large to pass on.' };
    if (Number(res.headers?.get('content-length')) > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return tooLarge;
    }
    // Read it in pieces and stop at the cap, so a file bigger than it says
    // is never held whole.
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return tooLarge;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return { ok: true, data: Buffer.concat(chunks, total) };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > maxBytes) return tooLarge;
    return { ok: true, data: bytes };
  } catch (err) {
    return { ok: false, error: `Slack file: ${String(err)}` };
  }
}

/// Post a file into a conversation, in a thread when given. Needs
/// `files:write`. Slack's three-step upload: ask for an address, send the
/// bytes there, then share the file.
export async function uploadFile(
  botToken: string,
  /// `as`: shared under this name and face instead of the app's, as a post can
  /// be. Needs `chat:write.customize`; an app installed before it had that
  /// shares as itself, so the file still arrives.
  args: { channel: string; threadTs?: string; filename: string; bytes: Buffer; title?: string; as?: { name: string; iconUrl?: string } },
  fetchImpl: FetchLike = fetch,
): Promise<SlackResult<{ fileId: string }>> {
  const bytes = scrubOutboundFile(args.filename, args.bytes, { channel: args.channel, threadTs: args.threadTs, username: args.as?.name });
  const slot = await slackRead<{ upload_url: string; file_id: string }>('files.getUploadURLExternal', botToken, { filename: args.filename, length: bytes.length }, fetchImpl);
  if (!slot.ok) return slot;
  try {
    const put = await fetchImpl(slot.data.upload_url, { method: 'POST', body: new Uint8Array(bytes) });
    if (!put.ok) return { ok: false, error: `Slack upload returned HTTP ${put.status}.` };
  } catch (err) {
    return { ok: false, error: `Slack upload: ${String(err)}` };
  }
  const share = { files: [{ id: slot.data.file_id, title: args.title ?? args.filename }], channel_id: args.channel, ...(args.threadTs ? { thread_ts: args.threadTs } : {}) };
  const who = args.as ? { username: args.as.name, ...(args.as.iconUrl ? { icon_url: slackIcon(args.as.iconUrl) } : {}) } : {};
  let done = await slackCall<{ files?: unknown[] }>('files.completeUploadExternal', botToken, { ...share, ...who }, fetchImpl);
  if (!done.ok && args.as && isMissingScope(done.error)) done = await slackCall<{ files?: unknown[] }>('files.completeUploadExternal', botToken, share, fetchImpl);
  return done.ok ? { ok: true, data: { fileId: slot.data.file_id } } : done;
}

export async function fetchMessage(botToken: string, channel: string, ts: string, fetchImpl?: FetchLike): Promise<SlackResult<{ text: string; user?: string }>> {
  const res = await slackRead<{ messages?: Array<{ text?: string; user?: string }> }>('conversations.history', botToken, { channel, latest: ts, inclusive: true, limit: 1 }, fetchImpl);
  if (!res.ok) return res;
  const m = res.data.messages?.[0];
  return m ? { ok: true, data: { text: m.text ?? '', ...(m.user ? { user: m.user } : {}) } } : { ok: false, error: 'No such message.' };
}

/// The bot's DM channel with a person. Idempotent on Slack's side.
export async function openIm(botToken: string, userId: string, fetchImpl?: FetchLike): Promise<SlackResult<string>> {
  const res = await slackCall<{ channel: { id: string } }>('conversations.open', botToken, { users: userId }, fetchImpl);
  return res.ok ? { ok: true, data: res.data.channel.id } : res;
}

/// A link to one message, for pointing back at a thread from a DM.
export async function permalink(botToken: string, channel: string, ts: string, fetchImpl?: FetchLike): Promise<SlackResult<string>> {
  const res = await slackRead<{ permalink: string }>('chat.getPermalink', botToken, { channel, message_ts: ts }, fetchImpl);
  return res.ok ? { ok: true, data: res.data.permalink } : res;
}

export interface SlackPost {
  channel: string;
  text: string;
  blocks?: unknown[];
  threadTs?: string;
  /// Post under this name and face instead of the app's — how one bot
  /// speaks as each worker. Needs the `chat:write.customize` scope.
  username?: string;
  iconUrl?: string;
  /// A thread reply that also shows in the conversation, so it notifies
  /// like a new message rather than waiting in the thread.
  broadcast?: boolean;
}

export async function postMessage(
  botToken: string,
  post: SlackPost,
  fetchImpl?: FetchLike,
): Promise<SlackResult<{ channel: string; ts: string }>> {
  const res = await slackCall<{ channel: string; ts: string }>(
    'chat.postMessage',
    botToken,
    {
      channel: post.channel,
      text: post.text,
      ...(post.blocks ? { blocks: post.blocks } : {}),
      ...(post.threadTs ? { thread_ts: post.threadTs } : {}),
      ...(post.username ? { username: post.username } : {}),
      ...(post.iconUrl ? { icon_url: slackIcon(post.iconUrl) } : {}),
      ...(post.threadTs && post.broadcast ? { reply_broadcast: true } : {}),
      // A worker's question must read as the question, not as a preview card
      // of whatever link it happened to quote.
      unfurl_links: false,
      unfurl_media: false,
    },
    fetchImpl,
  );
  return res.ok ? { ok: true, data: { channel: res.data.channel, ts: res.data.ts } } : res;
}

export async function updateMessage(
  botToken: string,
  args: { channel: string; ts: string; text: string; blocks?: unknown[] },
  fetchImpl?: FetchLike,
): Promise<SlackResult<object>> {
  return slackCall<object>(
    'chat.update',
    botToken,
    { channel: args.channel, ts: args.ts, text: args.text, blocks: args.blocks ?? [] },
    fetchImpl,
  );
}

/// Take down a message the app posted.
export async function deleteMessage(botToken: string, args: { channel: string; ts: string }, fetchImpl?: FetchLike): Promise<SlackResult<object>> {
  return slackCall<object>('chat.delete', botToken, { channel: args.channel, ts: args.ts }, fetchImpl);
}

/// An emoji on a message, as a person would leave one: `name` without colons.
/// Already there counts as done.
export async function addReaction(botToken: string, args: { channel: string; ts: string; name: string }, fetchImpl?: FetchLike): Promise<SlackResult<object>> {
  const res = await slackCall<object>('reactions.add', botToken, { channel: args.channel, timestamp: args.ts, name: args.name }, fetchImpl);
  return !res.ok && res.error.endsWith('already_reacted') ? { ok: true, data: {} } : res;
}

/// Open a pop-up form (a modal) in answer to a button press, within the
/// three seconds its trigger lasts.
export async function openView(botToken: string, triggerId: string, view: unknown, fetchImpl?: FetchLike): Promise<SlackResult<object>> {
  return slackCall<object>('views.open', botToken, { trigger_id: triggerId, view }, fetchImpl);
}

/// Slack's mrkdwn treats `&`, `<` and `>` as control characters: `<@U…>` is
/// a mention and `<!channel>` pings everyone. Text from a model or a run must
/// never be able to do either.
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/// What a person typed in Slack, as they typed it: Slack sends `&`, `<` and
/// `>` as entities. Only for showing it (an ask's title): a worker's prompt
/// keeps them escaped, so pasted text can't pass for markup there.
export function unescapeSlack(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
