import { codexModelPrice, codexUsageCost, type ModelPrice } from '../../shared/modelPricing';
import { randomUUID } from 'node:crypto';
import {
  ModelUsage,
  StreamEvent,
  StreamEventKind,
  ToolUseBlock,
  UserInputQuestion,
  UserInputQuestionOption,
} from '../../shared/types';

interface PartialAssistantState {
  eventId: string;
  text: string;
  revision: number;
}

export interface CodexAppServerParserState {
  assistantByItemId: Record<string, PartialAssistantState>;
  reasoningByItemId: Record<string, PartialAssistantState>;
  /// Last user-facing error notice we emitted, with timestamp. Codex sends
  /// the same usage-limit / failure text via both a standalone `error`
  /// notification AND `turn/completed.turn.error` — without dedupe the user
  /// sees the same banner twice per turn.
  lastErrorNotice?: { text: string; at: number };
  /// Warnings already shown in this conversation: Codex repeats its config
  /// warnings as each thread starts, and once says it.
  shownNotices?: Set<string>;
  /// Previously-seen cumulative token total from `thread/tokenUsage/updated`,
  /// so the next update can be emitted as a delta (see tokenUsageDelta).
  lastTotalTokens?: { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number };
  /// Cache-write tokens in the latest usage delta, for pricing only: the
  /// usage the meters sum keeps its old shape.
  lastCacheWriteDelta?: number;
  /// The price of the model this process runs, when overcli knows it (Ergo,
  /// shared/modelPricing.ts), and what its usage has cost so far. Reported on
  /// each turn's result, cumulative for the conversation like Claude's.
  price?: ModelPrice | null;
  costUSD: number;
}

export function makeCodexAppServerParserState(model?: string): CodexAppServerParserState {
  return {
    assistantByItemId: {},
    reasoningByItemId: {},
    price: codexModelPrice(model),
    costUSD: 0,
  };
}

const ERROR_NOTICE_DEDUPE_MS = 5000;

function shouldEmitErrorNotice(state: CodexAppServerParserState, text: string): boolean {
  const now = Date.now();
  const last = state.lastErrorNotice;
  if (last && last.text === text && now - last.at < ERROR_NOTICE_DEDUPE_MS) return false;
  state.lastErrorNotice = { text, at: now };
  return true;
}

export function parseCodexAppServerNotification(
  method: string,
  params: any,
  state: CodexAppServerParserState,
  raw = '',
): { events: StreamEvent[]; sessionConfigured?: { sessionId: string } } {
  switch (method) {
    case 'thread/started':
      return { events: [], sessionConfigured: sessionFromThread(params?.thread) };
    case 'item/started':
      return parseItemStarted(params?.item, state, raw);
    case 'item/completed':
      return parseItemCompleted(params?.item, state, raw);
    case 'item/agentMessage/delta':
      return parseAgentMessageDelta(params, state, raw);
    case 'item/reasoning/textDelta':
      return parseReasoningDelta(params, state, raw);
    case 'item/reasoning/summaryTextDelta':
      return parseReasoningDelta(params, state, raw);
    case 'thread/tokenUsage/updated': {
      // Codex never puts token counts on the streamed agentMessage items
      // or on turn/completed — usage arrives only here, before the turn
      // completes. Carry it on a text-less assistant event, the same
      // surface the runtime + flow token meter sum usage from for every
      // other backend. With empty text/tools it renders no bubble
      // (ChatView gates those out) but its usage still counts.
      const usage = tokenUsageDelta(params?.tokenUsage?.total, state);
      if (!usage) return { events: [] };
      if (state.price) state.costUSD += codexUsageCost(state.price, { ...usage, cacheWriteInputTokens: state.lastCacheWriteDelta ?? 0 });
      return {
        events: [
          event(
            {
              type: 'assistant',
              info: { model: 'codex', text: '', toolUses: [], thinking: [], usage },
            },
            raw,
          ),
        ],
      };
    }
    case 'turn/completed': {
      const events: StreamEvent[] = [];
      const turnError = extractErrorMessage(params?.turn?.error);
      if (turnError && shouldEmitErrorNotice(state, turnError)) {
        events.push(event({ type: 'systemNotice', text: turnError }, raw));
      }
      events.push(
        event(
          {
            type: 'result',
            info: {
              subtype: params?.turn?.status ?? 'completed',
              isError: params?.turn?.status != null && params.turn.status !== 'completed',
              durationMs: params?.turn?.durationMs ?? 0,
              // Cumulative for the conversation; 0 for a model overcli has no price for.
              totalCostUSD: state.costUSD ?? 0,
              modelUsage: {},
            },
          },
          raw,
        ),
      );
      return { events };
    }
    case 'warning':
    case 'deprecationNotice':
    case 'configWarning': {
      const text = noticeText(params) ?? method;
      const shown = (state.shownNotices ??= new Set());
      if (shown.has(text)) return { events: [] };
      shown.add(text);
      return { events: [event({ type: 'systemNotice', text }, raw)] };
    }
    case 'error': {
      const text = extractErrorMessage(params) ?? 'codex app-server error';
      if (!shouldEmitErrorNotice(state, text)) return { events: [] };
      return {
        events: [event({ type: 'systemNotice', text }, raw)],
      };
    }
    default:
      return { events: [event({ type: 'other', label: `codex:${method}` }, raw)] };
  }
}

// `warning` carries `message`; `deprecationNotice` and `configWarning`
// carry `summary` plus optional `details` (and `path` for config).
function noticeText(params: any): string | undefined {
  if (typeof params?.message === 'string' && params.message) return params.message;
  if (typeof params?.summary !== 'string' || !params.summary) return undefined;
  const parts = [params.summary];
  if (typeof params.path === 'string' && params.path) parts.push(`(${params.path})`);
  if (typeof params.details === 'string' && params.details) parts.push(`— ${params.details}`);
  return parts.join(' ');
}

function parseItemStarted(
  item: any,
  state: CodexAppServerParserState,
  raw: string,
): { events: StreamEvent[] } {
  if (!item?.type) return { events: [event({ type: 'other', label: 'codex:item/started' }, raw)] };
  switch (item.type) {
    case 'agentMessage': {
      const next = ensurePartialState(state.assistantByItemId, item.id, item.text);
      if (!next.text) return { events: [] };
      return {
        events: [assistantTextEvent(next, raw, { isPartial: true })],
      };
    }
    case 'reasoning': {
      const next = ensurePartialState(state.reasoningByItemId, item.id, reasoningText(item));
      if (!next.text) return { events: [] };
      return {
        events: [assistantThinkingEvent(next, raw)],
      };
    }
    case 'commandExecution':
      return {
        events: [
          event(
            {
              type: 'assistant',
              info: {
                model: 'codex',
                text: '',
                thinking: [],
                toolUses: [commandToolUse(item)],
              },
            },
            raw,
          ),
        ],
      };
    case 'fileChange':
      return {
        events: [
          event(
            {
              type: 'assistant',
              info: {
                model: 'codex',
                text: '',
                thinking: [],
                toolUses: [fileChangeToolUse(item)],
              },
            },
            raw,
          ),
        ],
      };
    default:
      return { events: [] };
  }
}

function parseItemCompleted(
  item: any,
  state: CodexAppServerParserState,
  raw: string,
): { events: StreamEvent[] } {
  if (!item?.type) return { events: [] };
  switch (item.type) {
    case 'agentMessage': {
      const next = ensurePartialState(state.assistantByItemId, item.id, item.text);
      next.text = typeof item.text === 'string' ? item.text : next.text;
      next.revision += 1;
      delete state.assistantByItemId[item.id];
      return {
        events: [assistantTextEvent(next, raw, { commentary: item.phase === 'commentary' })],
      };
    }
    case 'reasoning': {
      const next = ensurePartialState(state.reasoningByItemId, item.id, reasoningText(item));
      next.text = reasoningText(item) || next.text;
      next.revision += 1;
      delete state.reasoningByItemId[item.id];
      return {
        events: [assistantThinkingEvent(next, raw)],
      };
    }
    case 'commandExecution':
      return {
        events: [
          event(
            {
              type: 'toolResult',
              results: [
                {
                  id: item.id ?? '',
                  content: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '',
                  isError: item.status != null && item.status !== 'completed',
                },
              ],
            },
            raw,
          ),
        ],
      };
    case 'fileChange':
      return {
        events: [
          event(
            {
              type: 'patchApply',
              info: {
                id: item.id ?? randomUUID(),
                files: normalizeFileChanges(item.changes),
                success: item.status === 'completed',
              },
            },
            raw,
          ),
        ],
      };
    default:
      return { events: [] };
  }
}

function parseAgentMessageDelta(
  params: any,
  state: CodexAppServerParserState,
  raw: string,
): { events: StreamEvent[] } {
  const next = ensurePartialState(state.assistantByItemId, params?.itemId, '');
  if (typeof params?.delta === 'string') next.text += params.delta;
  next.revision += 1;
  return { events: [assistantTextEvent(next, raw, { isPartial: true })] };
}

function parseReasoningDelta(
  params: any,
  state: CodexAppServerParserState,
  raw: string,
): { events: StreamEvent[] } {
  const next = ensurePartialState(state.reasoningByItemId, params?.itemId, '');
  if (typeof params?.delta === 'string') next.text += params.delta;
  next.revision += 1;
  return { events: [] };
}

function assistantTextEvent(
  state: PartialAssistantState,
  raw: string,
  opts: { isPartial?: boolean; commentary?: boolean } = {},
): StreamEvent {
  return {
    id: state.eventId,
    timestamp: Date.now(),
    raw,
    kind: {
      type: 'assistant',
      info: {
        model: 'codex',
        text: state.text,
        toolUses: [],
        thinking: [],
        ...(opts.isPartial ? { isPartial: true } : {}),
        ...(opts.commentary ? { commentary: true } : {}),
      },
    },
    revision: state.revision,
  };
}

function assistantThinkingEvent(state: PartialAssistantState, raw: string): StreamEvent {
  return {
    id: state.eventId,
    timestamp: Date.now(),
    raw,
    kind: {
      type: 'assistant',
      info: {
        model: 'codex',
        text: '',
        toolUses: [],
        thinking: state.text ? [state.text] : [],
      },
    },
    revision: state.revision,
  };
}

function event(kind: StreamEventKind, raw: string): StreamEvent {
  return {
    id: randomUUID(),
    timestamp: Date.now(),
    raw,
    kind,
    revision: 0,
  };
}

function ensurePartialState(
  target: Record<string, PartialAssistantState>,
  itemId: string | undefined,
  initialText: string | undefined,
): PartialAssistantState {
  const id = itemId || randomUUID();
  const existing = target[id];
  if (existing) return existing;
  const created: PartialAssistantState = {
    eventId: randomUUID(),
    text: typeof initialText === 'string' ? initialText : '',
    revision: 0,
  };
  target[id] = created;
  return created;
}

/// Walk the common shapes codex uses for error payloads and return the most
/// human-readable message we can find, or null if nothing usable is present.
/// Covers `{message}`, `{error: {message}}` (turn/completed.turn.error), and
/// JSON-RPC-style `{error: {code, message}}` notifications.
function extractErrorMessage(payload: any): string | null {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message;
  if (payload.error && typeof payload.error === 'object') {
    if (typeof payload.error.message === 'string' && payload.error.message.trim()) {
      return payload.error.message;
    }
  }
  return null;
}

/// Turn a `thread/tokenUsage/updated` cumulative `total` breakdown into a
/// per-update ModelUsage delta, so summing every emission across a step
/// yields that step's true token spend. Codex reports `total` as a running
/// thread cumulative (and may emit it several times per turn), so we
/// subtract the previously-seen total held in parser state. Field names
/// are read defensively in both camelCase (the app-server v2 wire form)
/// and snake_case. `cachedInputTokens` is a subset of `inputTokens` for
/// OpenAI models, so it's surfaced as cache-read rather than re-added to
/// the input total. Returns undefined when nothing new was consumed.
function tokenUsageDelta(total: any, state: CodexAppServerParserState): ModelUsage | undefined {
  if (!total || typeof total !== 'object') return undefined;
  const inputTokens = numOrZero(total.inputTokens ?? total.input_tokens);
  const outputTokens = numOrZero(total.outputTokens ?? total.output_tokens);
  const cachedInputTokens = numOrZero(total.cachedInputTokens ?? total.cached_input_tokens);
  const cacheWriteInputTokens = numOrZero(total.cacheWriteInputTokens ?? total.cache_write_input_tokens);
  const prev = state.lastTotalTokens ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  state.lastCacheWriteDelta = Math.max(0, cacheWriteInputTokens - (prev.cacheWriteInputTokens ?? 0));
  const delta: ModelUsage = {
    // Clamp to >= 0: a thread can be compacted, which lowers the running
    // total; a negative delta would corrupt the step's sum.
    inputTokens: Math.max(0, inputTokens - prev.inputTokens),
    outputTokens: Math.max(0, outputTokens - prev.outputTokens),
    cacheReadInputTokens: Math.max(0, cachedInputTokens - prev.cachedInputTokens),
    cacheCreationInputTokens: 0,
  };
  state.lastTotalTokens = { inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens };
  if (delta.inputTokens === 0 && delta.outputTokens === 0 && delta.cacheReadInputTokens === 0) {
    return undefined;
  }
  return delta;
}

function numOrZero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function sessionFromThread(thread: any): { sessionId: string } | undefined {
  const sessionId = typeof thread?.id === 'string' ? thread.id : '';
  if (!sessionId) return undefined;
  return { sessionId };
}

function reasoningText(item: any): string {
  const summary = Array.isArray(item?.summary) ? item.summary.filter((v: unknown) => typeof v === 'string') : [];
  const content = Array.isArray(item?.content) ? item.content.filter((v: unknown) => typeof v === 'string') : [];
  return [...summary, ...content].join('\n').trim();
}

function commandToolUse(item: any): ToolUseBlock {
  return {
    id: item?.id ?? randomUUID(),
    name: 'Bash',
    inputJSON: JSON.stringify({ command: String(item?.command ?? '') }),
  };
}

function fileChangeToolUse(item: any): ToolUseBlock {
  return {
    id: item?.id ?? randomUUID(),
    name: 'Patch',
    inputJSON: JSON.stringify({
      changes: Array.isArray(item?.changes)
        ? item.changes.map((change: any) => ({ path: change?.path ?? '', kind: patchKind(change?.kind) }))
        : [],
    }),
  };
}

function normalizeFileChanges(changes: any): Array<{
  id: string;
  path: string;
  kind: 'add' | 'modify' | 'delete' | 'move';
  movedFrom?: string;
  additions: number;
  deletions: number;
  diff?: string;
}> {
  if (!Array.isArray(changes)) return [];
  return changes.map((change: any) => {
    const diff = typeof change?.diff === 'string' ? change.diff : '';
    const kind = patchKind(change?.kind);
    const counts = countDiffChanges(diff);
    return {
      id: change?.path ?? randomUUID(),
      path: change?.path ?? '',
      kind,
      movedFrom:
        kind === 'move' && typeof change?.kind?.move_path === 'string' ? change.kind.move_path : undefined,
      additions: counts.additions,
      deletions: counts.deletions,
      diff: diff || undefined,
    };
  });
}

/// Translates an app-server server-initiated request into a codexApproval
/// StreamEvent (matching the existing approval surface) plus the metadata
/// the runner needs to route the user's decision back. Returns null for
/// unrecognized request methods so the runner can auto-decline them.
export function translateApprovalRequest(
  method: string,
  params: any,
): {
  callId: string;
  kind: 'exec' | 'patch';
  /// Builds the JSON-RPC `result` payload to send back when the user
  /// decides. Different request methods expect different decision shapes.
  buildResult: (approved: boolean) => any;
  event: StreamEvent;
} | null {
  switch (method) {
    case 'execCommandApproval': {
      const callId = String(params?.callId ?? params?.approvalId ?? randomUUID());
      const command = Array.isArray(params?.command) ? params.command.join(' ') : params?.command;
      return {
        callId,
        kind: 'exec',
        buildResult: (approved) => ({ decision: approved ? 'approved' : 'denied' }),
        event: event(
          {
            type: 'codexApproval',
            info: {
              callId,
              kind: 'exec',
              command: typeof command === 'string' ? command : undefined,
              reason: typeof params?.reason === 'string' ? params.reason : undefined,
            },
          },
          '',
        ),
      };
    }
    case 'item/commandExecution/requestApproval': {
      const callId = String(params?.approvalId ?? params?.itemId ?? randomUUID());
      return {
        callId,
        kind: 'exec',
        buildResult: (approved) => ({ decision: approved ? 'accept' : 'decline' }),
        event: event(
          {
            type: 'codexApproval',
            info: {
              callId,
              kind: 'exec',
              command: typeof params?.command === 'string' ? params.command : undefined,
              reason: typeof params?.reason === 'string' ? params.reason : undefined,
            },
          },
          '',
        ),
      };
    }
    case 'applyPatchApproval': {
      const callId = String(params?.callId ?? randomUUID());
      return {
        callId,
        kind: 'patch',
        buildResult: (approved) => ({ decision: approved ? 'approved' : 'denied' }),
        event: event(
          {
            type: 'codexApproval',
            info: {
              callId,
              kind: 'patch',
              changesSummary: summarizeApprovalChanges(params?.fileChanges),
              reason: typeof params?.reason === 'string' ? params.reason : undefined,
            },
          },
          '',
        ),
      };
    }
    case 'item/fileChange/requestApproval': {
      const callId = String(params?.itemId ?? randomUUID());
      return {
        callId,
        kind: 'patch',
        buildResult: (approved) => ({ decision: approved ? 'accept' : 'decline' }),
        event: event(
          {
            type: 'codexApproval',
            info: {
              callId,
              kind: 'patch',
              reason: typeof params?.reason === 'string' ? params.reason : undefined,
            },
          },
          '',
        ),
      };
    }
    default:
      return null;
  }
}

export function translateUserInputRequest(
  method: string,
  params: any,
  requestIdOverride?: string | number | null,
): {
  requestId: string;
  buildResult: (answers: Record<string, { answers: string[] }>) => any;
  event: StreamEvent;
} | null {
  if (method !== 'item/tool/requestUserInput') return null;
  const requestId = String(requestIdOverride ?? params?.itemId ?? params?.turnId ?? randomUUID());
  const turnId = typeof params?.turnId === 'string' ? params.turnId : requestId;
  const itemId = typeof params?.itemId === 'string' ? params.itemId : requestId;
  return {
    requestId,
    buildResult: (answers) => ({ answers }),
    event: event(
      {
        type: 'userInputRequest',
        info: {
          backend: 'codex',
          requestId,
          threadId: typeof params?.threadId === 'string' ? params.threadId : undefined,
          turnId,
          itemId,
          questions: normalizeUserInputQuestions(params?.questions),
        },
      },
      '',
    ),
  };
}

function summarizeApprovalChanges(fileChanges: any): string | undefined {
  if (!fileChanges || typeof fileChanges !== 'object') return undefined;
  const lines: string[] = [];
  for (const [path, change] of Object.entries(fileChanges as Record<string, any>)) {
    if (!change || typeof change !== 'object') continue;
    if ((change as any).add) lines.push(`add ${path}`);
    else if ((change as any).delete) lines.push(`delete ${path}`);
    else if ((change as any).update) lines.push(`modify ${path}`);
    else lines.push(path);
  }
  return lines.length ? lines.join('\n') : undefined;
}

function patchKind(kind: any): 'add' | 'modify' | 'delete' | 'move' {
  if (kind?.type === 'add') return 'add';
  if (kind?.type === 'delete') return 'delete';
  if (kind?.type === 'update' && typeof kind?.move_path === 'string' && kind.move_path) return 'move';
  return 'modify';
}

function countDiffChanges(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function normalizeUserInputQuestions(input: any): UserInputQuestion[] {
  if (!Array.isArray(input)) return [];
  return input.map((question: any, idx: number) => ({
    id: typeof question?.id === 'string' && question.id.trim() ? question.id : `question-${idx + 1}`,
    header: typeof question?.header === 'string' ? question.header : '',
    question: typeof question?.question === 'string' ? question.question : '',
    isOther: !!question?.isOther,
    isSecret: !!question?.isSecret,
    options: normalizeUserInputOptions(question?.options),
  }));
}

function normalizeUserInputOptions(input: any): UserInputQuestionOption[] | null {
  if (!Array.isArray(input)) return null;
  return input.map((option: any): UserInputQuestionOption => ({
    label: typeof option?.label === 'string' ? option.label : '',
    description: typeof option?.description === 'string' ? option.description : '',
  }));
}
