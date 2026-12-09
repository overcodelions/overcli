// Parses events from `claude --output-format stream-json --verbose
// --include-partial-messages`. Wire format is newline-delimited JSON. We
// pick out the subset the UI cares about and emit typed StreamEvent kinds
// for the renderer.
//
// `--include-partial-messages` interleaves per-token `stream_event` lines
// carrying Anthropic's Messages-API streaming shape (message_start,
// content_block_delta, etc) alongside the consolidated `assistant` line
// that arrives once the message is complete. We keep a small parser state
// so deltas accumulate into a single live assistant snapshot with a
// stable id — the renderer updates the row in place. When the final
// `assistant` line arrives we reuse the same id so the complete payload
// replaces the preview without flicker.

import { StreamEvent, StreamEventKind, ToolUseBlock } from '../../shared/types';
import { randomUUID } from 'node:crypto';
import { toolInputFilePath } from '../../shared/claudeArtifacts';
import { bedrockCostFactor } from '../../shared/modelPricing';

type StreamBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; partialJSON: string };

export interface ClaudeParserState {
  /// Stable id for the assistant message currently being streamed.
  /// Assigned on `message_start`; reused by every snapshot emitted from
  /// subsequent deltas; picked up by the final non-stream `assistant`
  /// line so the finished message overwrites the streaming preview.
  inFlightEventId: ReturnType<typeof randomUUID> | null;
  model: string | null;
  blocks: Map<number, StreamBlock>;
  hasOpaqueReasoning: boolean;
  /// Wallclock (ms) of the last snapshot we emitted. Delta snapshots are
  /// throttled against this so a fast stream (hundreds of deltas/sec)
  /// doesn't thrash the renderer. Flush points (block start/stop,
  /// message stop) bypass the throttle so UI moments aren't missed.
  lastSnapshotAt: number;
  /// Per-subagent parser sub-state, keyed by the parent Task tool_use id.
  /// Claude Code's transport interleaves Task/Agent subagent
  /// stream_event / assistant / user lines with `parent_tool_use_id`
  /// set on the outer JSON. Each subagent gets its own independent
  /// snapshot state so its message_start doesn't clobber the main
  /// agent's in-flight id. Events emitted from a sub-state are tagged
  /// with `parentToolUseId` by the dispatcher so the renderer can
  /// route them to the right drawer.
  subagents: Map<string, ClaudeParserState>;
}

/// Max snapshots/sec emitted for streaming text — enough to look live
/// (~20 fps) without forcing ChatView to reindex its full event list
/// hundreds of times per second on long conversations.
const SNAPSHOT_THROTTLE_MS = 50;

export function makeClaudeParserState(): ClaudeParserState {
  return {
    inFlightEventId: null,
    model: null,
    blocks: new Map(),
    hasOpaqueReasoning: false,
    lastSnapshotAt: 0,
    subagents: new Map(),
  };
}

/// Extract the parent Task tool_use id from a raw Claude transport line.
/// Subagent lines carry either `parent_tool_use_id` (CLI stream-json),
/// `parentToolUseId` (camelCase variant) or `isSidechain: true` (the
/// Claude Code stable flag with no id). When only the boolean is set we
/// fall back to a synthetic key so all sidechain output coalesces into
/// one bucket rather than mixing into main-agent state.
function extractParentToolUseId(json: any): string | undefined {
  if (typeof json?.parent_tool_use_id === 'string' && json.parent_tool_use_id) {
    return json.parent_tool_use_id;
  }
  if (typeof json?.parentToolUseId === 'string' && json.parentToolUseId) {
    return json.parentToolUseId;
  }
  if (json?.isSidechain) return '__sidechain__';
  return undefined;
}

export function claudeToolResultText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((item: any) => (typeof item === 'string' ? item : typeof item?.text === 'string' ? item.text : ''))
      .join('\n');
  }
  if (raw && typeof raw === 'object' && typeof (raw as any).text === 'string') {
    return (raw as any).text;
  }
  return '';
}

/// One line describing a `model_refusal_fallback`: the API refused the turn on
/// the model we asked for and the CLI retried on a different one. Shared by the
/// live parser and history replay so a reopened conversation shows the same
/// warning it showed live. The refusal category ('bio', 'cyber', …) is the most
/// actionable part — it's usually the subject matter, not the request.
export function modelFallbackText(json: any): string {
  const from = typeof json?.originalModel === 'string' ? json.originalModel : 'the selected model';
  const to = typeof json?.fallbackModel === 'string' ? json.fallbackModel : 'another model';
  const category = typeof json?.apiRefusalCategory === 'string' ? json.apiRefusalCategory : '';
  const why = category ? ` (flagged: ${category})` : '';
  return `Model fallback — ${from} refused this message${why}. Ran on ${to} instead.`;
}

/// One-line summary of a compaction that just landed.
///
/// Deliberately carries NO token counts. `pre_tokens` / `post_tokens` are
/// not window occupancy: `pre_tokens` routinely exceeds the model's window
/// (1,275,004 against a 1M window in the run that prompted this), so no
/// such request was ever sent, and `pre - post` comes out exactly equal to
/// `cumulative_dropped_tokens` — a session-lifetime counter. Rendered as a
/// before/after they credited one compaction with freeing half a million
/// tokens when it had bought almost nothing, directly contradicting the
/// ContextMeter sitting underneath. The meter reads real per-request usage
/// and is the number to trust; it picks up the true drop on the next turn.
///
/// The duration stays. A compaction can stall the run for minutes (158s in
/// that same case) and this notice is the only thing that accounts for it.
///
/// Both key spellings are accepted: the stream-json stdout is snake_case,
/// the JSONL transcript history replays is camelCase.
export function compactBoundaryText(json: any): string {
  const meta = json?.compact_metadata ?? json?.compactMetadata ?? {};
  // Only claim "auto" when the CLI actually said so — an unlabeled
  // boundary gets the neutral wording rather than a guess.
  const how = meta.trigger === 'auto' ? 'Conversation auto-compacted' : 'Conversation compacted';
  const ms =
    typeof meta.duration_ms === 'number'
      ? meta.duration_ms
      : typeof meta.durationMs === 'number'
        ? meta.durationMs
        : null;
  // Sub-second compactions didn't stall anything worth reporting.
  return ms != null && ms >= 1000 ? `${how} · took ${compactDuration(ms)}` : how;
}

/// 157716 → "2m 38s". Only ever describes a stall the user sat through.
function compactDuration(ms: number): string {
  const secs = Math.round(ms / 1000);
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

/// Distill a `task_started` / `task_progress` / `task_notification`
/// system line into a TaskProgressInfo. Returns null when the line has no
/// tool_use_id to bucket against (nothing the renderer can attach it to).
function taskProgressInfo(json: any): import('../../shared/types').TaskProgressInfo | null {
  const toolUseId = typeof json.tool_use_id === 'string' ? json.tool_use_id : '';
  const taskId = typeof json.task_id === 'string' ? json.task_id : '';
  if (!toolUseId) return null;
  const phase: import('../../shared/types').TaskProgressInfo['phase'] =
    json.subtype === 'task_started'
      ? 'started'
      : json.subtype === 'task_notification'
        ? 'completed'
        : 'progress';
  const usage = json.usage ?? {};
  return {
    taskId,
    toolUseId,
    phase,
    status: typeof json.status === 'string' ? json.status : undefined,
    taskType: typeof json.task_type === 'string' ? json.task_type : undefined,
    workflowName: typeof json.workflow_name === 'string' ? json.workflow_name : undefined,
    description:
      typeof json.description === 'string'
        ? json.description
        : typeof json.summary === 'string'
          ? json.summary
          : undefined,
    totalTokens: numOrZero(usage.total_tokens) || undefined,
    toolUses: numOrZero(usage.tool_uses) || undefined,
    durationMs: numOrZero(usage.duration_ms) || undefined,
    agents: extractWorkflowAgents(json.workflow_progress),
  };
}

/// Pull the per-agent rows out of a `workflow_progress` array. The array
/// mixes `workflow_phase` markers with `workflow_agent` entries, and a
/// single tick can list the same agent index twice (a queued snapshot
/// then a started/done one). We keep the LAST entry per index — later
/// entries are the more-advanced state — and sort by index so the card
/// renders a stable, ordered list.
function extractWorkflowAgents(
  progress: unknown,
): import('../../shared/types').TaskAgentProgress[] | undefined {
  if (!Array.isArray(progress)) return undefined;
  const byIndex = new Map<number, import('../../shared/types').TaskAgentProgress>();
  for (const entry of progress) {
    if (!entry || typeof entry !== 'object' || entry.type !== 'workflow_agent') continue;
    const index = typeof entry.index === 'number' ? entry.index : -1;
    byIndex.set(index, {
      index,
      label: typeof entry.label === 'string' ? entry.label : `agent ${index}`,
      phaseTitle: typeof entry.phaseTitle === 'string' ? entry.phaseTitle : undefined,
      state: typeof entry.state === 'string' ? entry.state : 'start',
      promptPreview: typeof entry.promptPreview === 'string' ? entry.promptPreview : undefined,
      resultPreview: typeof entry.resultPreview === 'string' ? entry.resultPreview : undefined,
      lastToolName: typeof entry.lastToolName === 'string' ? entry.lastToolName : undefined,
      lastToolSummary:
        typeof entry.lastToolSummary === 'string' ? entry.lastToolSummary : undefined,
      tokens: typeof entry.tokens === 'number' ? entry.tokens : undefined,
      toolCalls: typeof entry.toolCalls === 'number' ? entry.toolCalls : undefined,
      durationMs: typeof entry.durationMs === 'number' ? entry.durationMs : undefined,
    });
  }
  if (byIndex.size === 0) return undefined;
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/// Incoming JSON shape varies by `type`. We keep it loose (`any`) at the
/// boundary and narrow as we branch — the real contract is with Anthropic's
/// CLI, not our types. `state` is optional so stateless callers (tests,
/// history replay) keep working — streaming deltas only materialize when
/// the runner threads a persistent state through.
export function parseClaudeLine(line: string, state?: ClaudeParserState): StreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let json: any;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return eventFromKind({ type: 'parseError', message: trimmed.slice(0, 200) }, trimmed);
  }
  const type = json.type;

  // Subagent (Task/Agent) lines carry parent_tool_use_id / isSidechain
  // on the outer JSON. Route them to a per-subagent parser sub-state so
  // their message_start doesn't reset the main agent's inFlightEventId,
  // and tag the emitted event so the renderer can park it in the
  // SubagentDrawer instead of the main transcript.
  const parentId = extractParentToolUseId(json);
  if (parentId && state && (type === 'stream_event' || type === 'assistant' || type === 'user')) {
    let sub = state.subagents.get(parentId);
    if (!sub) {
      sub = makeClaudeParserState();
      state.subagents.set(parentId, sub);
    }
    const evt = parseClaudeLineInto(json, trimmed, sub);
    if (evt) evt.parentToolUseId = parentId;
    return evt;
  }

  return parseClaudeLineInto(json, trimmed, state);
}

function parseClaudeLineInto(
  json: any,
  trimmed: string,
  state?: ClaudeParserState,
): StreamEvent | null {
  const type = json.type;
  switch (type) {
    case 'system': {
      if (json.subtype === 'init') {
        return eventFromKind(
          {
            type: 'systemInit',
            info: {
              sessionId: json.session_id ?? '',
              model: json.model ?? '',
              cwd: json.cwd ?? '',
              apiKeySource: json.apiKeySource ?? 'unknown',
              tools: json.tools ?? [],
              slashCommands: json.slash_commands ?? [],
              mcpServers: json.mcp_servers ?? [],
            },
          },
          trimmed,
        );
      }
      if (json.subtype === 'api_error') {
        const err = json.error ?? {};
        const status = typeof err.status === 'number' ? err.status : '?';
        const retryIn = typeof json.retryInMs === 'number' ? Math.round(json.retryInMs) : null;
        const attempt = typeof json.retryAttempt === 'number' ? json.retryAttempt : null;
        const max = typeof json.maxRetries === 'number' ? json.maxRetries : null;
        const parts = [`API error (status ${status})`];
        if (retryIn != null) parts.push(`retrying in ${retryIn}ms`);
        if (attempt != null && max != null) parts.push(`attempt ${attempt}/${max}`);
        return eventFromKind({ type: 'systemNotice', text: parts.join(' · ') }, trimmed);
      }
      if (json.subtype === 'compact_boundary') {
        return eventFromKind(
          { type: 'systemNotice', text: compactBoundaryText(json) },
          trimmed,
        );
      }
      // Compaction progress. `status` is otherwise noise ('requesting' on
      // every turn), but the compaction slice of it is the only signal we
      // get for two states the user needs to see: the ~20s stall while a
      // large transcript is summarized, and a compaction that FAILED —
      // which the CLI reports here and nowhere else. Dropping it meant a
      // manual /compact could silently do nothing.
      if (json.subtype === 'status') {
        if (json.status === 'compacting') {
          return eventFromKind({ type: 'systemNotice', text: 'Compacting conversation…' }, trimmed);
        }
        if (json.compact_result === 'failed') {
          const why = typeof json.compact_error === 'string' ? json.compact_error.trim() : '';
          return eventFromKind(
            { type: 'systemNotice', text: why ? `Compaction failed — ${why}` : 'Compaction failed' },
            trimmed,
          );
        }
        // `compact_result: 'success'` is deliberately dropped — the
        // compact_boundary that follows reports the same thing with token
        // counts attached.
        return null;
      }
      // The API refused the turn on the selected model and the CLI silently
      // retried on another one. We pass --model explicitly, so without this the
      // conversation just runs on a different model than the header claims,
      // with nothing anywhere to say so.
      if (json.subtype === 'model_refusal_fallback') {
        return eventFromKind(
          { type: 'systemNotice', text: modelFallbackText(json) },
          trimmed,
        );
      }
      // Background Workflow/Task lifecycle. These carry a task_id +
      // tool_use_id and report progress for the detached `Workflow` (and
      // background `Agent`) tool runs. Without this they'd fall through to
      // `return null` below and the inline Workflow card would never
      // resolve past "launching…".
      // `task_updated` is deliberately omitted: it carries only a task_id
      // (no tool_use_id to bucket against) and its completion status is
      // also delivered by `task_notification`, which does carry one.
      if (
        json.subtype === 'task_started' ||
        json.subtype === 'task_progress' ||
        json.subtype === 'task_notification'
      ) {
        const info = taskProgressInfo(json);
        return info ? eventFromKind({ type: 'taskProgress', info }, trimmed) : null;
      }
      // stop_hook_summary, turn_duration, thinking_summary,
      // task_updated, hook_started/hook_response, etc — noise.
      return null;
    }
    case 'stream_event': {
      if (!state) return null;
      // parseClaudeLine has already redirected subagent lines into a
      // per-parent sub-state, so `state` here is either the main-agent
      // state or a subagent's own state — fold deltas into whichever.
      return handleStreamEvent(json.event ?? {}, state, trimmed);
    }
    case 'assistant': {
      const msg = json.message ?? {};
      const content: any[] = Array.isArray(msg.content) ? msg.content : [];
      const textBlocks: string[] = [];
      const thinking: string[] = [];
      const toolUses: ToolUseBlock[] = [];
      let hasOpaqueReasoning = false;
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const t = block.type;
        if (t === 'text' && typeof block.text === 'string') {
          textBlocks.push(block.text);
        } else if (t === 'thinking' && typeof block.thinking === 'string') {
          thinking.push(block.thinking);
        } else if (t === 'redacted_thinking') {
          hasOpaqueReasoning = true;
        } else if (t === 'tool_use') {
          const input = block.input ?? {};
          const inputJSON = typeof input === 'string' ? input : JSON.stringify(input);
          toolUses.push({
            id: block.id ?? randomUUID(),
            name: block.name ?? 'tool',
            inputJSON,
            filePath: toolInputFilePath(block.name, input),
            oldString: typeof input?.old_string === 'string' ? input.old_string : undefined,
            newString: typeof input?.new_string === 'string' ? input.new_string : undefined,
          });
        }
      }
      // Reuse the streaming snapshot's id (if one is in flight) so the
      // final event replaces the preview in place instead of appending a
      // duplicate bubble.
      let id = randomUUID();
      if (state?.inFlightEventId) {
        id = state.inFlightEventId;
        state.inFlightEventId = null;
        state.blocks.clear();
        state.hasOpaqueReasoning = false;
        state.model = null;
        state.lastSnapshotAt = 0;
      }
      return {
        id,
        timestamp: Date.now(),
        raw: trimmed,
        kind: {
          type: 'assistant',
          info: {
            model: msg.model ?? null,
            text: textBlocks.join(''),
            toolUses,
            thinking,
            hasOpaqueReasoning,
            usage: extractUsage(msg.usage),
          },
        },
        revision: 0,
      };
    }
    case 'user': {
      // Tool results come back as a user message with tool_result blocks.
      const msg = json.message ?? {};
      const content: any[] = Array.isArray(msg.content) ? msg.content : [];
      const results = content
        .filter((b: any) => b?.type === 'tool_result')
        .map((b: any) => ({
          id: b.tool_use_id ?? b.id ?? '',
          content: claudeToolResultText(b.content),
          isError: !!b.is_error,
        }));
      if (results.length === 0) {
        // Plain user message echo — not useful to display again.
        return null;
      }
      return eventFromKind({ type: 'toolResult', results }, trimmed);
    }
    case 'result': {
      const usageByModel: Record<string, any> = json.modelUsage ?? {};
      const modelUsage: Record<string, any> = {};
      for (const [model, u] of Object.entries(usageByModel)) {
        const usage = u as any;
        modelUsage[model] = {
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
          cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? 0,
          // Denominator for the context meter. Only present on the CLI's
          // first-party entries; omitted rather than defaulted so the
          // renderer can tell "1M window" from "window unknown".
          ...(typeof usage?.contextWindow === 'number' && usage.contextWindow > 0
            ? { contextWindow: usage.contextWindow }
            : {}),
        };
      }
      return eventFromKind(
        {
          type: 'result',
          info: {
            subtype: json.subtype ?? '',
            isError: !!json.is_error,
            durationMs: json.duration_ms ?? 0,
            // The CLI prices at list; Bedrock bills regional profiles above it.
            totalCostUSD: (json.total_cost_usd ?? 0) * bedrockCostFactor(modelUsage),
            modelUsage,
          },
        },
        trimmed,
      );
    }
    case 'rate_limit_event': {
      return eventFromKind(
        {
          type: 'rateLimit',
          info: {
            status: json.status ?? '',
            rateLimitType: json.rate_limit_type ?? '',
            remaining: json.remaining,
            resetsAt: json.resets_at,
            limit: json.limit,
          },
        },
        trimmed,
      );
    }
    case 'permission_request': {
      return eventFromKind(
        {
          type: 'permissionRequest',
          info: {
            backend: 'claude',
            requestId: json.request_id ?? '',
            toolName: json.tool_name ?? 'tool',
            description: json.description ?? '',
            toolInput:
              typeof json.tool_input === 'string'
                ? json.tool_input
                : JSON.stringify(json.tool_input ?? {}, null, 2),
          },
        },
        trimmed,
      );
    }
    default:
      return eventFromKind({ type: 'other', label: type ?? 'unknown' }, trimmed);
  }
}

/// Fold one `stream_event` payload into parser state and (sometimes)
/// return an assistant snapshot. Flush points — `content_block_start`,
/// `content_block_stop`, `message_stop` — always emit so the user sees
/// block transitions instantly. `content_block_delta` throttles to
/// ~20 fps so a long response doesn't flood the IPC bus.
function handleStreamEvent(ev: any, state: ClaudeParserState, raw: string): StreamEvent | null {
  const evType = ev?.type;
  switch (evType) {
    case 'message_start': {
      state.inFlightEventId = randomUUID();
      state.model = ev.message?.model ?? null;
      state.blocks.clear();
      state.hasOpaqueReasoning = false;
      state.lastSnapshotAt = 0;
      return null;
    }
    case 'content_block_start': {
      if (!state.inFlightEventId) state.inFlightEventId = randomUUID();
      const idx = typeof ev.index === 'number' ? ev.index : -1;
      const block = ev.content_block ?? {};
      const bt = block.type;
      if (bt === 'text') {
        state.blocks.set(idx, { type: 'text', text: typeof block.text === 'string' ? block.text : '' });
      } else if (bt === 'thinking') {
        state.blocks.set(idx, {
          type: 'thinking',
          thinking: typeof block.thinking === 'string' ? block.thinking : '',
        });
      } else if (bt === 'redacted_thinking') {
        state.hasOpaqueReasoning = true;
      } else if (bt === 'tool_use') {
        state.blocks.set(idx, {
          type: 'tool_use',
          id: typeof block.id === 'string' ? block.id : randomUUID(),
          name: typeof block.name === 'string' ? block.name : 'tool',
          partialJSON: '',
        });
      }
      return snapshotAssistantEvent(state, raw, /*force*/ true);
    }
    case 'content_block_delta': {
      const idx = typeof ev.index === 'number' ? ev.index : -1;
      const delta = ev.delta ?? {};
      const block = state.blocks.get(idx);
      if (!block) return null;
      if (delta.type === 'text_delta' && block.type === 'text' && typeof delta.text === 'string') {
        block.text += delta.text;
      } else if (
        delta.type === 'thinking_delta' &&
        block.type === 'thinking' &&
        typeof delta.thinking === 'string'
      ) {
        block.thinking += delta.thinking;
      } else if (
        delta.type === 'input_json_delta' &&
        block.type === 'tool_use' &&
        typeof delta.partial_json === 'string'
      ) {
        block.partialJSON += delta.partial_json;
      } else {
        // signature_delta, citations_delta, etc — ignored.
        return null;
      }
      return snapshotAssistantEvent(state, raw, /*force*/ false);
    }
    case 'content_block_stop':
    case 'message_stop':
      return snapshotAssistantEvent(state, raw, /*force*/ true);
    case 'message_delta':
    default:
      return null;
  }
}

function snapshotAssistantEvent(
  state: ClaudeParserState,
  raw: string,
  force: boolean,
): StreamEvent | null {
  if (!state.inFlightEventId) return null;
  const now = Date.now();
  if (!force && now - state.lastSnapshotAt < SNAPSHOT_THROTTLE_MS) return null;
  state.lastSnapshotAt = now;

  const indices = [...state.blocks.keys()].sort((a, b) => a - b);
  const textParts: string[] = [];
  const thinking: string[] = [];
  const toolUses: ToolUseBlock[] = [];
  for (const idx of indices) {
    const b = state.blocks.get(idx)!;
    if (b.type === 'text') {
      if (b.text) textParts.push(b.text);
    } else if (b.type === 'thinking') {
      if (b.thinking) thinking.push(b.thinking);
    } else {
      // tool_use: only surface the block once its input JSON is fully
      // accumulated and parses cleanly. Mid-stream fragments like
      // `{"file_pa` can't yield a file path, and the "current reveal"
      // slot (ChatView.tsx) caches a ToolUseBlock by id — if we hand it
      // an empty-path copy first it sticks forever, even after the
      // final `assistant` event arrives with the real input.
      if (!b.partialJSON) continue;
      let input: any;
      try {
        input = JSON.parse(b.partialJSON);
      } catch {
        continue;
      }
      toolUses.push({
        id: b.id,
        name: b.name,
        inputJSON: b.partialJSON,
        filePath: toolInputFilePath(b.name, input),
        oldString: typeof input?.old_string === 'string' ? input.old_string : undefined,
        newString: typeof input?.new_string === 'string' ? input.new_string : undefined,
      });
    }
  }

  return {
    id: state.inFlightEventId,
    timestamp: now,
    raw,
    kind: {
      type: 'assistant',
      info: {
        model: state.model,
        text: textParts.join(''),
        toolUses,
        thinking,
        hasOpaqueReasoning: state.hasOpaqueReasoning,
        isPartial: true,
      },
    },
    revision: 0,
  };
}

function eventFromKind(kind: StreamEventKind, raw: string): StreamEvent {
  return {
    id: randomUUID(),
    timestamp: Date.now(),
    raw,
    kind,
    revision: 0,
  };
}

/// Normalize Anthropic's snake-case `usage` block into the camelCase
/// ModelUsage shape the rest of the app uses. Returns undefined when
/// the source is missing or has no token counts at all — so consumers
/// can short-circuit instead of summing a bunch of zeros.
function extractUsage(usage: any): import('../../shared/types').ModelUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const inputTokens = numOrZero(usage.input_tokens);
  const outputTokens = numOrZero(usage.output_tokens);
  const cacheReadInputTokens = numOrZero(usage.cache_read_input_tokens);
  const cacheCreationInputTokens = numOrZero(usage.cache_creation_input_tokens);
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadInputTokens === 0 &&
    cacheCreationInputTokens === 0
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens };
}

function numOrZero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
