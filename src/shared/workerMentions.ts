// Asking a worker from a chat thread with `@worker:Name`.
//
// A mention is a question first: the worker answers inline, in the thread,
// from the thread's recent turns. If the ask needs real work, the worker
// proposes it the way it would from Slack, and the work runs (or waits for
// approval) under the worker's usual trust rules. Nothing here talks to the
// engine; these are the pure pieces the composer, the store and the tests
// share.

export interface MentionableWorker {
  id: string;
  name: string;
  projectPath: string;
  tagline?: string;
  /// False when the worker is paused. Still offered, so the ask explains
  /// itself, but the menu says so up front.
  enabled?: boolean;
}

/// One ask from a thread, kept on the conversation so the card survives a
/// restart. The reply also goes to the thread's own agent, once, as context
/// on its next turn (see `workerAskContextNote`).
export interface WorkerAsk {
  id: string;
  workerId: string;
  workerName: string;
  question: string;
  askedAt: number;
  status: 'asking' | 'answered' | 'failed';
  reply?: string;
  error?: string;
  orchestrationId?: string;
  /// Work items the worker proposed while answering.
  proposed?: number;
  /// Of those, how many started straight away under its trust cap.
  started?: number;
  choices?: string[];
}

const SIMPLE_NAME = /^[A-Za-z0-9_-]+$/;

export function formatWorkerMention(name: string): string {
  if (SIMPLE_NAME.test(name)) return `@worker:${name}`;
  return `@worker:"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/// The first `@worker:` mention in a message, matched to a worker by name
/// (case-insensitive), and the message with the mention taken out. Null when
/// there is no mention or it names nobody in scope, so the message goes to
/// the thread's agent as normal.
export function parseWorkerMention<W extends Pick<MentionableWorker, 'name'>>(
  text: string,
  workers: readonly W[],
): { worker: W; question: string } | null {
  const m = /@worker:(?:"((?:[^"\\]|\\.)*)"|([A-Za-z0-9_-]+))/.exec(text);
  if (!m) return null;
  const name = m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2];
  const worker = workers.find((w) => w.name.toLowerCase() === name.toLowerCase());
  if (!worker) return null;
  const question = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim();
  return { worker, question };
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\/+$/, '');
  return norm(a) === norm(b);
}

/// Workers a thread can ask: those scoped to one of the thread's projects.
/// A project thread offers that project's workers; a workspace thread offers
/// the workers of every project in the workspace.
export function workersInScope<W extends MentionableWorker>(workers: readonly W[], projectPaths: readonly string[]): W[] {
  const paths = projectPaths.filter(Boolean);
  return workers
    .filter((w) => paths.some((p) => samePath(p, w.projectPath)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/// Workers whose name starts with (then contains) what's typed after `@`.
/// `worker:` typed in full narrows to workers only.
export function rankWorkerMentions<W extends Pick<MentionableWorker, 'name'>>(workers: readonly W[], query: string): W[] {
  const q = query.toLowerCase().replace(/^worker:?/, '').replace(/^"/, '');
  if (!q) return workers.slice();
  const starts = workers.filter((w) => w.name.toLowerCase().startsWith(q));
  const contains = workers.filter((w) => !starts.includes(w) && w.name.toLowerCase().includes(q));
  return [...starts, ...contains];
}

export interface ThreadTurn {
  who: 'user' | 'assistant';
  text: string;
}

const TURN_CHARS = 1500;
const CONTEXT_TURNS = 6;

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/// What the worker is sent: the question, plus the last few turns of the
/// thread it was asked in, so "is this worth doing?" has a "this". Only the
/// tail, and each turn clipped: the worker answers a question, it doesn't
/// take over the thread.
export function buildWorkerAskInstruction(question: string, turns: readonly ThreadTurn[]): string {
  const recent = turns.filter((t) => t.text.trim()).slice(-CONTEXT_TURNS);
  const ask = question.trim() || 'What do you make of this?';
  if (!recent.length) return ask;
  const transcript = recent
    .map((t) => `${t.who === 'user' ? 'User' : 'Assistant'}: ${clip(t.text, TURN_CHARS)}`)
    .join('\n\n');
  return [
    'You were asked this from a chat thread in the desktop app. The last few turns of that thread, for context:',
    '',
    '<thread>',
    transcript,
    '</thread>',
    '',
    `The question for you: ${ask}`,
    '',
    'Answer it directly. If it needs real work, propose that work rather than describing it.',
  ].join('\n');
}

/// The thread's agent sees each worker reply once, on its next turn, so the
/// conversation doesn't split in two.
export function workerAskContextNote(ask: Pick<WorkerAsk, 'workerName' | 'question' | 'reply' | 'proposed' | 'started'>): string {
  const work = ask.proposed
    ? ` They proposed ${ask.proposed} piece${ask.proposed === 1 ? '' : 's'} of work${ask.started ? `, ${ask.started} already started` : ''}.`
    : '';
  return [
    `[The user asked the worker "${ask.workerName}" in this thread: "${clip(ask.question, 300)}". Their reply:${work}]`,
    clip(ask.reply ?? '', 4000),
  ].join('\n');
}

/// Each thread is its own conversation for the worker, so a follow-up `@`
/// in the same thread picks up where the last one left off.
export function workerThreadKey(conversationId: string): string {
  return `overcli-thread:${conversationId}`;
}
