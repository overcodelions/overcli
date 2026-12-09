import { describe, it, expect } from 'vitest';
import { makeClaudeParserState, parseClaudeLine } from './claude';

function kindOf(line: string) {
  const ev = parseClaudeLine(line);
  return ev?.kind;
}

describe('parseClaudeLine', () => {
  it('returns null for blank input', () => {
    expect(parseClaudeLine('')).toBeNull();
    expect(parseClaudeLine('   \n')).toBeNull();
  });

  it('emits a parseError event for malformed JSON', () => {
    const kind = kindOf('not json');
    expect(kind).toEqual({ type: 'parseError', message: 'not json' });
  });

  it('parses system init with full field set', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 'abc',
      model: 'claude-4',
      cwd: '/tmp',
      apiKeySource: 'env',
      tools: ['Read', 'Write'],
      slash_commands: ['/help'],
      mcp_servers: [{ name: 'github', status: 'ok' }],
    });
    expect(kindOf(line)).toEqual({
      type: 'systemInit',
      info: {
        sessionId: 'abc',
        model: 'claude-4',
        cwd: '/tmp',
        apiKeySource: 'env',
        tools: ['Read', 'Write'],
        slashCommands: ['/help'],
        mcpServers: [{ name: 'github', status: 'ok' }],
      },
    });
  });

  it('drops unknown system subtypes (stop_hook_summary, turn_duration, …)', () => {
    const line = JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' });
    expect(parseClaudeLine(line)).toBeNull();
  });

  it('surfaces api_error retries as a systemNotice', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'api_error',
      error: { status: 500 },
      retryInMs: 547.83,
      retryAttempt: 1,
      maxRetries: 10,
    });
    expect(kindOf(line)).toEqual({
      type: 'systemNotice',
      text: 'API error (status 500) · retrying in 548ms · attempt 1/10',
    });
  });

  it('surfaces compact_boundary as a systemNotice', () => {
    const line = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });
    expect(kindOf(line)).toEqual({ type: 'systemNotice', text: 'Conversation compacted' });
  });

  it('reports how a compaction was triggered and how long it stalled the run', () => {
    const manual = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', duration_ms: 12_400 },
    });
    expect(kindOf(manual)).toEqual({
      type: 'systemNotice',
      text: 'Conversation compacted · took 12s',
    });

    const auto = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', duration_ms: 157_716 },
    });
    expect(kindOf(auto)).toEqual({
      type: 'systemNotice',
      text: 'Conversation auto-compacted · took 2m 38s',
    });

    // A sub-second compaction stalled nothing worth reporting.
    const quick = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', duration_ms: 300 },
    });
    expect(kindOf(quick)).toEqual({ type: 'systemNotice', text: 'Conversation auto-compacted' });
  });

  it('never quotes the CLI token counts, which are not window occupancy', () => {
    // Real metadata from a 1M-window run: pre_tokens exceeds the window,
    // and pre - post is exactly cumulative_dropped_tokens (a lifetime
    // counter), so rendering them as a before/after invented a 532k saving
    // for a compaction that bought nothing.
    const line = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: {
        trigger: 'auto',
        pre_tokens: 1_275_004,
        post_tokens: 743_189,
        cumulative_dropped_tokens: 531_815,
      },
    });
    const text = (kindOf(line) as { text: string }).text;
    expect(text).toBe('Conversation auto-compacted');
    expect(text).not.toMatch(/\d/);
  });

  it('reads the camelCase metadata the JSONL transcript uses on replay', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'auto', durationMs: 157_716 },
    });
    expect(kindOf(line)).toEqual({
      type: 'systemNotice',
      text: 'Conversation auto-compacted · took 2m 38s',
    });
  });

  it('surfaces the compaction stall and, crucially, a failed compaction', () => {
    const started = JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' });
    expect(kindOf(started)).toEqual({
      type: 'systemNotice',
      text: 'Compacting conversation…',
    });

    const failed = JSON.stringify({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error: 'Not enough messages to compact.',
    });
    expect(kindOf(failed)).toEqual({
      type: 'systemNotice',
      text: 'Compaction failed — Not enough messages to compact.',
    });
  });

  it('keeps the rest of the status stream out of the transcript', () => {
    // 'requesting' fires on every turn, and the success case is already
    // reported by the compact_boundary that follows it.
    expect(
      kindOf(JSON.stringify({ type: 'system', subtype: 'status', status: 'requesting' })),
    ).toBeUndefined();
    expect(
      kindOf(
        JSON.stringify({
          type: 'system',
          subtype: 'status',
          status: null,
          compact_result: 'success',
        }),
      ),
    ).toBeUndefined();
  });

  it('parses a Workflow task_started into a taskProgress event', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'task_started',
      task_id: 'w41ojn8o8',
      tool_use_id: 'toolu_abc',
      description: 'Fan out one agent per .js file',
      task_type: 'local_workflow',
      workflow_name: 'describe-js-files',
      prompt: 'export const meta = {...}',
    });
    expect(kindOf(line)).toEqual({
      type: 'taskProgress',
      info: {
        taskId: 'w41ojn8o8',
        toolUseId: 'toolu_abc',
        phase: 'started',
        status: undefined,
        taskType: 'local_workflow',
        workflowName: 'describe-js-files',
        description: 'Fan out one agent per .js file',
        totalTokens: undefined,
        toolUses: undefined,
        durationMs: undefined,
        agents: undefined,
      },
    });
  });

  it('extracts per-agent rows from a task_progress workflow_progress array', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'w41ojn8o8',
      tool_use_id: 'toolu_abc',
      description: 'Read & Describe: a.js',
      usage: { total_tokens: 34650, tool_uses: 3, duration_ms: 4526 },
      summary: 'Fan out one agent per .js file',
      workflow_progress: [
        { type: 'workflow_phase', index: 1, title: 'Read & Describe' },
        // queued snapshot for index 1 — superseded by the done entry below
        { type: 'workflow_agent', index: 1, label: 'a.js', state: 'start' },
        {
          type: 'workflow_agent',
          index: 1,
          label: 'a.js',
          phaseTitle: 'Read & Describe',
          state: 'done',
          tokens: 11550,
          toolCalls: 1,
          durationMs: 4515,
          lastToolName: 'Read',
          resultPreview: 'a.js: The add function returns the sum.',
        },
        { type: 'workflow_agent', index: 2, label: 'b.js', state: 'start' },
      ],
    });
    const kind = kindOf(line) as any;
    expect(kind.type).toBe('taskProgress');
    expect(kind.info.phase).toBe('progress');
    expect(kind.info.totalTokens).toBe(34650);
    expect(kind.info.agents).toHaveLength(2);
    // Last entry per index wins: index 1 resolves to 'done', not 'start'.
    expect(kind.info.agents[0]).toMatchObject({
      index: 1,
      label: 'a.js',
      state: 'done',
      resultPreview: 'a.js: The add function returns the sum.',
      tokens: 11550,
    });
    expect(kind.info.agents[1]).toMatchObject({ index: 2, label: 'b.js', state: 'start' });
  });

  it('maps task_notification to a completed phase with summary fallback', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'w41ojn8o8',
      tool_use_id: 'toolu_abc',
      status: 'completed',
      summary: 'Dynamic workflow completed',
      usage: { total_tokens: 34650, tool_uses: 3, duration_ms: 4526 },
    });
    const kind = kindOf(line) as any;
    expect(kind.info).toMatchObject({
      toolUseId: 'toolu_abc',
      phase: 'completed',
      status: 'completed',
      description: 'Dynamic workflow completed',
      totalTokens: 34650,
    });
  });

  it('drops task_updated (no tool_use_id to bucket against)', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'w41ojn8o8',
      patch: { status: 'completed', end_time: 1780330958166 },
    });
    expect(parseClaudeLine(line)).toBeNull();
  });

  it('drops a task event with no tool_use_id', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'w41ojn8o8',
      usage: { total_tokens: 1 },
    });
    expect(parseClaudeLine(line)).toBeNull();
  });

  it('collects assistant text, thinking, and tool_use blocks', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-4',
        content: [
          { type: 'text', text: 'Hello ' },
          { type: 'text', text: 'world' },
          { type: 'thinking', thinking: 'meta' },
          { type: 'redacted_thinking' },
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Edit',
            input: { file_path: '/x.ts', old_string: 'a', new_string: 'b' },
          },
        ],
      },
    });
    const kind = kindOf(line);
    expect(kind?.type).toBe('assistant');
    if (kind?.type !== 'assistant') throw new Error();
    expect(kind.info.model).toBe('claude-4');
    expect(kind.info.text).toBe('Hello world');
    expect(kind.info.thinking).toEqual(['meta']);
    expect(kind.info.hasOpaqueReasoning).toBe(true);
    expect(kind.info.toolUses).toHaveLength(1);
    expect(kind.info.toolUses[0]).toMatchObject({
      id: 'tool-1',
      name: 'Edit',
      filePath: '/x.ts',
      oldString: 'a',
      newString: 'b',
    });
    expect(JSON.parse(kind.info.toolUses[0].inputJSON)).toEqual({
      file_path: '/x.ts',
      old_string: 'a',
      new_string: 'b',
    });
  });

  it('returns null for plain user echoes (no tool_result blocks)', () => {
    const line = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'text', text: 'hi' }] },
    });
    expect(parseClaudeLine(line)).toBeNull();
  });

  it('extracts tool_result blocks, supporting string / array / object content', () => {
    const line = JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'plain' },
          {
            type: 'tool_result',
            tool_use_id: 't2',
            content: [{ text: 'a' }, 'b', { other: 'ignored' }],
            is_error: true,
          },
          { type: 'tool_result', tool_use_id: 't3', content: { text: 'obj' } },
        ],
      },
    });
    const kind = kindOf(line);
    expect(kind).toEqual({
      type: 'toolResult',
      results: [
        { id: 't1', content: 'plain', isError: false },
        { id: 't2', content: 'a\nb\n', isError: true },
        { id: 't3', content: 'obj', isError: false },
      ],
    });
  });

  it('raises the CLI\'s list-price cost for Bedrock regional profiles', () => {
    const result = (model: string) => kindOf(JSON.stringify({
      type: 'result',
      subtype: 'success',
      total_cost_usd: 2,
      modelUsage: { [model]: { inputTokens: 1_000_000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    }));
    const us = result('us.anthropic.claude-sonnet-5-5');
    const global = result('global.anthropic.claude-sonnet-5-5');
    if (us?.type !== 'result' || global?.type !== 'result') throw new Error('expected result');
    expect(us.info.totalCostUSD).toBeCloseTo(2.2);
    expect(global.info.totalCostUSD).toBe(2);
  });

  it('normalizes result event modelUsage', () => {
    const line = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 1234,
      total_cost_usd: 0.02,
      modelUsage: {
        'claude-4': {
          inputTokens: 10,
          outputTokens: 20,
          cacheReadInputTokens: 5,
          cacheCreationInputTokens: 1,
        },
        sparse: {},
      },
    });
    const kind = kindOf(line);
    if (kind?.type !== 'result') throw new Error('expected result');
    expect(kind.info.durationMs).toBe(1234);
    expect(kind.info.totalCostUSD).toBe(0.02);
    expect(kind.info.modelUsage['claude-4']).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadInputTokens: 5,
      cacheCreationInputTokens: 1,
    });
    expect(kind.info.modelUsage.sparse).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
  });

  it('carries contextWindow through as the context meter denominator', () => {
    const line = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      modelUsage: {
        'claude-opus-5[1m]': {
          inputTokens: 2,
          outputTokens: 4,
          cacheReadInputTokens: 15_273,
          cacheCreationInputTokens: 6669,
          contextWindow: 1_000_000,
        },
        // A backend that doesn't report one must not get a bogus default.
        'gemini-2': { inputTokens: 5, contextWindow: 0 },
      },
    });
    const kind = kindOf(line);
    if (kind?.type !== 'result') throw new Error('expected result');
    expect(kind.info.modelUsage['claude-opus-5[1m]'].contextWindow).toBe(1_000_000);
    expect(kind.info.modelUsage['gemini-2'].contextWindow).toBeUndefined();
  });

  it('maps rate_limit_event', () => {
    const line = JSON.stringify({
      type: 'rate_limit_event',
      status: 'warning',
      rate_limit_type: 'tokens',
      remaining: 100,
      resets_at: 9999,
      limit: 1000,
    });
    expect(kindOf(line)).toEqual({
      type: 'rateLimit',
      info: { status: 'warning', rateLimitType: 'tokens', remaining: 100, resetsAt: 9999, limit: 1000 },
    });
  });

  it('maps permission_request and stringifies non-string tool_input', () => {
    const line = JSON.stringify({
      type: 'permission_request',
      request_id: 'req-1',
      tool_name: 'Bash',
      description: 'run ls',
      tool_input: { command: 'ls' },
    });
    const kind = kindOf(line);
    if (kind?.type !== 'permissionRequest') throw new Error();
    expect(kind.info.backend).toBe('claude');
    expect(kind.info.requestId).toBe('req-1');
    expect(JSON.parse(kind.info.toolInput)).toEqual({ command: 'ls' });
  });

  it('falls back to "other" for unknown type', () => {
    expect(kindOf(JSON.stringify({ type: 'whatever' }))).toEqual({
      type: 'other',
      label: 'whatever',
    });
  });

  it('streams partial assistant text from content_block_delta lines', () => {
    const state = makeClaudeParserState();
    // Ignore message_start (no visible snapshot yet).
    expect(
      parseClaudeLine(
        JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'claude-4' } },
        }),
        state,
      ),
    ).toBeNull();

    // content_block_start flushes (so the user sees an empty bubble open
    // instantly when the first token round-trips).
    const started = parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      }),
      state,
    );
    expect(started?.kind.type).toBe('assistant');
    const startedId = started!.id;

    // Force the throttle gate open — real CLI output paces deltas >50ms
    // apart naturally; the test drives them synchronously.
    state.lastSnapshotAt = 0;
    const deltaOne = parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } },
      }),
      state,
    );
    expect(deltaOne?.kind.type).toBe('assistant');
    if (deltaOne?.kind.type !== 'assistant') throw new Error();
    expect(deltaOne.kind.info.text).toBe('Hello ');
    expect(deltaOne.kind.info.isPartial).toBe(true);
    expect(deltaOne.id).toBe(startedId);

    // Second delta within the throttle window is folded into state but
    // not emitted — the renderer would pick it up on the next flush.
    state.lastSnapshotAt = Date.now(); // simulate "just emitted"
    expect(
      parseClaudeLine(
        JSON.stringify({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'world' },
          },
        }),
        state,
      ),
    ).toBeNull();

    // content_block_stop forces a flush, so the suppressed "world" chunk
    // reaches the renderer via the terminal snapshot.
    const stopped = parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 0 },
      }),
      state,
    );
    if (stopped?.kind.type !== 'assistant') throw new Error('expected assistant snapshot');
    expect(stopped.kind.info.text).toBe('Hello world');
    expect(stopped.id).toBe(startedId);

    // Final non-stream assistant line reuses the same id so the renderer
    // replaces the streaming preview in place instead of appending.
    const finalLine = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-4',
          content: [{ type: 'text', text: 'Hello world' }],
        },
      }),
      state,
    );
    expect(finalLine?.id).toBe(startedId);
    if (finalLine?.kind.type !== 'assistant') throw new Error();
    expect(finalLine.kind.info.isPartial).toBeUndefined();
    // State is cleared so a subsequent message gets a fresh id.
    expect(state.inFlightEventId).toBeNull();
  });

  it('handles thinking deltas and redacted_thinking in the stream', () => {
    const state = makeClaudeParserState();
    parseClaudeLine(
      JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: {} } }),
      state,
    );
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        },
      }),
      state,
    );
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'step 1' },
        },
      }),
      state,
    );
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'redacted_thinking' },
        },
      }),
      state,
    );
    const snap = parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 0 },
      }),
      state,
    );
    if (snap?.kind.type !== 'assistant') throw new Error();
    expect(snap.kind.info.thinking).toEqual(['step 1']);
    expect(snap.kind.info.hasOpaqueReasoning).toBe(true);
  });

  it('ignores stream_event lines when no parser state is threaded (history replay)', () => {
    const line = JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
    });
    expect(parseClaudeLine(line)).toBeNull();
  });

  it('routes subagent stream_events into a per-parent sub-state without disturbing main-agent state', () => {
    const state = makeClaudeParserState();
    // Main agent starts a message and opens a text block.
    parseClaudeLine(
      JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: {} } }),
      state,
    );
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
      }),
      state,
    );
    const mainEventId = state.inFlightEventId;
    expect(mainEventId).not.toBeNull();

    // Subagent message_start arrives on the same transport with
    // parent_tool_use_id set. Goes into its own sub-state.
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        parent_tool_use_id: 'toolu_abc',
        event: { type: 'message_start', message: { model: 'claude-haiku' } },
      }),
      state,
    );
    expect(state.inFlightEventId).toBe(mainEventId);
    const sub = state.subagents.get('toolu_abc');
    expect(sub).toBeDefined();
    expect(sub!.inFlightEventId).not.toBeNull();
    expect(sub!.inFlightEventId).not.toBe(mainEventId);

    // Subagent emits a content block — snapshot event should be tagged
    // with parentToolUseId so the renderer knows where to park it.
    const snap = parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        parent_tool_use_id: 'toolu_abc',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'hi' } },
      }),
      state,
    );
    expect(snap?.parentToolUseId).toBe('toolu_abc');
    if (snap?.kind.type !== 'assistant') throw new Error('expected assistant snapshot');
    expect(snap.kind.info.text).toBe('hi');

    // Main agent's state still untouched.
    expect(state.inFlightEventId).toBe(mainEventId);
  });

  it('keeps parallel subagents in separate sub-states', () => {
    const state = makeClaudeParserState();
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        parent_tool_use_id: 'tool_a',
        event: { type: 'message_start', message: {} },
      }),
      state,
    );
    parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        parent_tool_use_id: 'tool_b',
        event: { type: 'message_start', message: {} },
      }),
      state,
    );
    const a = state.subagents.get('tool_a')!;
    const b = state.subagents.get('tool_b')!;
    expect(a.inFlightEventId).not.toBeNull();
    expect(b.inFlightEventId).not.toBeNull();
    expect(a.inFlightEventId).not.toBe(b.inFlightEventId);
  });

  it('tags subagent consolidated assistant lines with parentToolUseId', () => {
    const state = makeClaudeParserState();
    const evt = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: 'tool_a',
        message: {
          model: 'claude-haiku',
          content: [{ type: 'text', text: 'done' }],
        },
      }),
      state,
    );
    expect(evt?.parentToolUseId).toBe('tool_a');
    if (evt?.kind.type !== 'assistant') throw new Error();
    expect(evt.kind.info.text).toBe('done');
  });

  it('buckets isSidechain lines under a synthetic key', () => {
    const state = makeClaudeParserState();
    const evt = parseClaudeLine(
      JSON.stringify({
        type: 'stream_event',
        isSidechain: true,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'x' } },
      }),
      state,
    );
    expect(evt?.parentToolUseId).toBe('__sidechain__');
    expect(state.inFlightEventId).toBeNull();
  });
});
