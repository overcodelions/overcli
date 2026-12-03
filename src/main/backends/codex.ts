// Codex CLI backend spec. Owns the CLI args and stdin envelope shape
// for `codex exec` (the fallback path used when the proto / app-server
// transport isn't available), plus the stdout parser for that mode.
//
// The proto/app-server transports route through their own clients in
// runner.ts and never touch buildEnvelope or parseChunk; the spec is
// transport-aware via makeParserState's opts so its parseChunk can
// short-circuit when the runner is using a richer transport.

import { randomUUID } from 'node:crypto';
import { codexTransportPermissions } from '../permissionRules';
import { withBatchingDirective } from './turbo';
import { codexConfigFlags } from './ergo';
import { extractCodexExecSnapshot } from '../streamSnapshot';
import { resolveSymlinkWritableRoots } from '../workspace';
import type { StreamEvent } from '../../shared/types';
import type {
  BackendCtx,
  BackendSendArgs,
  BackendSpec,
  MakeParserStateOpts,
  ParseChunkResult,
} from './types';

interface CodexStreamState {
  /// Transport mode this subprocess is running. Only `exec` produces
  /// stdout that parseChunk should consume; the others are handled by
  /// dedicated transports and parseChunk returns nothing.
  mode: 'proto' | 'exec' | 'app-server';
  /// The full accumulated text. Codex exec emits a free-form text
  /// stream rather than line-delimited events, so we keep growing it
  /// and re-snapshot on every chunk.
  accumulator: string;
  /// Stable id for the assistant snapshot we keep painting. Assigned
  /// on the first chunk, reused for every subsequent paint.
  eventId?: string;
  /// Monotonic revision so the renderer knows which snapshot is freshest.
  revision: number;
  /// Whether we've already shown the "compatibility mode" notice.
  noticeEmitted: boolean;
  /// Session id once the codex banner reveals it. We surface it via
  /// sessionConfigured the first time we see it.
  sessionEmitted: boolean;
}

const COMPAT_NOTICE =
  'Codex is running in compatibility mode (exec). Tool cards/approvals are limited on this CLI build. Install a proto-capable Codex build for full overcli tooling.';

export const codexBackend: BackendSpec = {
  name: 'codex',

  buildArgs(args: BackendSendArgs): string[] {
    // Held by overcli's gate hook (codexGate.ts): no sandbox of Codex's own;
    // the hook asks overcli about each call instead.
    const { sandbox, approval } = args.codexGated ? { sandbox: 'danger-full-access', approval: 'never' } : codexTransportPermissions(args.permissionMode);
    const a: string[] = [];
    if (args.model) a.push('-m', args.model);
    // The app-server transport has a first-class `effort` turn field. Keep
    // compatibility-mode `codex exec` aligned via the equivalent config
    // override. An empty effort is Overcli's Auto mode: omit the override so
    // Codex can use the selected model's default (or the user's config).
    if (args.effortLevel) {
      const effort = args.effortLevel === 'max' ? 'xhigh' : args.effortLevel;
      a.push('-c', `model_reasoning_effort="${effort}"`);
    }
    // --skip-git-repo-check lets codex run when cwd is a synthetic
    // workspace/coordinator root (a dir of symlinks that isn't itself a
    // git repo) or a worktree codex declines to treat as trusted.
    // Without it codex exits with "Not inside a trusted directory and
    // --skip-git-repo-check was not specified" (mirrors the reviewer).
    // Offline is codex's workspace-write default. Read-only (plan) stays
    // offline, and danger-full-access already has the network.
    if (args.networkAccess && sandbox === 'workspace-write') {
      a.push('-c', 'sandbox_workspace_write.network_access=true');
    }
    if (args.codexConfig) a.push(...codexConfigFlags(args.codexConfig));
    a.push('-s', sandbox, '-a', approval, 'exec', '--skip-git-repo-check');
    // Coordinator-style cwds (folders of symlinks pointing into each
    // member worktree) need their symlink targets explicitly granted as
    // writable roots; otherwise codex's workspace-write sandbox refuses
    // edits whose path resolves outside the cwd subtree.
    if (sandbox === 'workspace-write') {
      for (const root of resolveSymlinkWritableRoots(args.cwd)) {
        a.push('--add-dir', root);
      }
    }
    a.push('-');
    return a;
  },

  buildEnvelope(args: BackendSendArgs, ctx: BackendCtx): string {
    // Codex has no `--append-system-prompt`, so the batching directive rides
    // in the prompt envelope instead — unconditionally, matching the flag
    // claude passes on every spawn. Turbo's *effort* half is handled
    // upstream: `toBackendArgs` pins it to low, which `buildArgs` turns into
    // `model_reasoning_effort`. Turbo does NOT touch codex MCP servers:
    // `-c mcp_servers={}` does not clear them, and no verified override
    // exists, so claiming it here would be a lie in the UI.
    const transcript = ctx.codexExecTranscriptFor(args.conversationId);
    if (!transcript || transcript.length === 0) return withBatchingDirective(args.prompt);
    const history = transcript
      .map((t) => `User: ${t.user}\n\nAssistant: ${t.assistant}`)
      .join('\n\n---\n\n');
    return withBatchingDirective(`Prior turns in this conversation (for context only — do not repeat them):\n\n${history}\n\n---\n\nNew user message:\n\n${args.prompt}`);
  },

  makeParserState(opts?: MakeParserStateOpts): CodexStreamState {
    return {
      mode: opts?.codexMode ?? 'exec',
      accumulator: '',
      eventId: undefined,
      revision: 0,
      noticeEmitted: false,
      sessionEmitted: false,
    };
  },

  resetForNewTurn(state: unknown): void {
    if (!state) return;
    const s = state as CodexStreamState;
    // Drop the previous turn's accumulator + snapshot id so the new
    // turn paints into a fresh bubble. Subprocess-lifetime flags (mode,
    // sessionEmitted, noticeEmitted) survive — the compat notice and
    // session id should appear once per subprocess, not once per turn.
    s.accumulator = '';
    s.eventId = undefined;
    s.revision = 0;
  },

  parseChunk(chunk: string, state: unknown): ParseChunkResult {
    const s = state as CodexStreamState;
    // Non-exec transports route stdout through their own clients (the
    // CodexAppServerClient, the proto adapter); no parseChunk work to do.
    if (s.mode !== 'exec') return { events: [] };

    const events: StreamEvent[] = [];
    const now = Date.now();
    if (!s.noticeEmitted) {
      s.noticeEmitted = true;
      events.push({
        id: randomUUID(),
        timestamp: now,
        raw: '',
        kind: { type: 'systemNotice', text: COMPAT_NOTICE },
        revision: 0,
      });
    }

    s.accumulator += chunk;

    let sessionConfigured: ParseChunkResult['sessionConfigured'];
    if (!s.sessionEmitted) {
      const m = s.accumulator.match(/session id:\s*([0-9a-f-]{8,})/i);
      if (m?.[1]) {
        s.sessionEmitted = true;
        sessionConfigured = { sessionId: m[1] };
      }
    }

    const snap = extractCodexExecSnapshot(s.accumulator);
    if (!s.eventId) s.eventId = randomUUID();
    s.revision += 1;
    events.push({
      id: s.eventId,
      timestamp: now,
      raw: chunk,
      kind: {
        type: 'assistant',
        info: {
          model: 'codex',
          text: snap.text,
          toolUses: [],
          thinking: snap.thinking ? [snap.thinking] : [],
        },
      },
      revision: s.revision,
    } as StreamEvent);

    return {
      events,
      sessionConfigured,
      liveActivity: 'Writing…',
    };
  },
};

/// Exported for the runner: expose the latest snapshot text so the
/// turn-end transcript-replay path can stash it without reaching into
/// state internals.
export function codexExecSnapshotText(state: unknown): string {
  const s = state as CodexStreamState;
  return extractCodexExecSnapshot(s.accumulator).text;
}
