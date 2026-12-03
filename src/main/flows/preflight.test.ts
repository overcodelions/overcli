import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── mock heavy deps before importing the module under test ────────────────────
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    default: { ...real, statSync: vi.fn() },
    statSync: vi.fn(),
  };
});
vi.mock('../health', () => ({ probeBackendHealth: vi.fn() }));
vi.mock('../ollama', () => ({ detectOllama: vi.fn() }));
vi.mock('../backends/ergo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../backends/ergo')>()),
  codexReachesBedrock: vi.fn(() => false),
}));

import fs from 'node:fs';
import { codexReachesBedrock, ERGO_MODEL } from '../backends/ergo';
import { probeBackendHealth } from '../health';
import { detectOllama } from '../ollama';
import { formatPreflight, preflightRun } from './preflight';
import type { PreflightResult } from './preflight';
import type { AppSettings } from '../../shared/types';
import type { Flow, FlowParticipant, FlowStep } from '../../shared/flows/schema';

// ─── helpers ──────────────────────────────────────────────────────────────────

const mockStatSync = vi.mocked(fs.statSync);
const mockProbeBackendHealth = vi.mocked(probeBackendHealth);
const mockDetectOllama = vi.mocked(detectOllama);

const SETTINGS: AppSettings = {
  backendPaths: { claude: '', codex: '', gemini: '', copilot: '', ollama: '' },
} as unknown as AppSettings;

function participant(overrides: Partial<FlowParticipant> = {}): FlowParticipant {
  return { id: 'primary', name: 'Primary', backend: 'claude', model: 'claude-sonnet-4-6', ...overrides };
}

function step(overrides: Partial<FlowStep> = {}): FlowStep {
  return {
    id: 'plan',
    participantId: 'primary',
    role: 'planner',
    inputs: ['user_prompt'],
    tools: ['Read'],
    output: 'plan.md',
    ...overrides,
  };
}

function flow(participants: FlowParticipant[], steps: FlowStep[]): Flow {
  return {
    id: 'test-flow',
    name: 'Test Flow',
    input: 'user_prompt',
    participants,
    steps,
    source: 'user',
    filePath: '/tmp/test-flow.yaml',
  };
}

beforeEach(() => {
  // Default: project path exists, backend is ready, no ollama needed.
  mockStatSync.mockReturnValue({ isDirectory: () => true } as ReturnType<typeof fs.statSync>);
  mockProbeBackendHealth.mockResolvedValue({ kind: 'ready' });
  mockDetectOllama.mockResolvedValue({ installed: true, running: true, models: [] });
});

afterEach(() => {
  vi.clearAllMocks();
});

// ─── formatPreflight ──────────────────────────────────────────────────────────

describe('formatPreflight', () => {
  it('returns a simple string when result is ok', () => {
    const result: PreflightResult = { ok: true, problems: [] };
    expect(formatPreflight(result)).toBe('Preflight ok.');
  });

  it('lists bullet points for each problem', () => {
    const result: PreflightResult = {
      ok: false,
      problems: [
        { severity: 'error', path: 'project', message: 'Path does not exist.' },
        { severity: 'error', path: 'steps[0].model', message: 'Backend not ready.', hint: 'Log in.' },
      ],
    };
    const text = formatPreflight(result);
    expect(text).toContain('• Path does not exist.');
    expect(text).toContain('• Backend not ready. (Log in.)');
  });

  it('omits the hint when none is provided', () => {
    const result: PreflightResult = {
      ok: false,
      problems: [{ severity: 'error', path: 'p', message: 'Something wrong.' }],
    };
    expect(formatPreflight(result)).toBe('• Something wrong.');
  });
});

// ─── preflightRun — project path checks ───────────────────────────────────────

describe('preflightRun — project path', () => {
  it('errors on empty projectPath', async () => {
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.path === 'project')).toBe(true);
  });

  it('errors when projectPath does not exist', async () => {
    mockStatSync.mockImplementation(() => { throw new Error('ENOENT'); });
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/nonexistent/path',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.path === 'project' && p.message.includes('does not exist'))).toBe(true);
  });

  it('errors when projectPath is a file not a directory', async () => {
    mockStatSync.mockReturnValue({ isDirectory: () => false } as ReturnType<typeof fs.statSync>);
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/some/file.txt',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.path === 'project' && p.message.includes('not a directory'))).toBe(true);
  });
});

// ─── preflightRun — tool check ────────────────────────────────────────────────

describe('preflightRun — tool check', () => {
  // The tools allowlist is only meaningful for Ollama, so the empty-tools
  // check only fires for Ollama-backed steps. Use a pulled model so the
  // only problem under test is the tools one.
  const ollama = participant({ backend: 'ollama', model: 'llama3.2' });
  beforeEach(() => {
    mockDetectOllama.mockResolvedValue({
      installed: true,
      running: true,
      models: [{ name: 'llama3.2', sizeBytes: 0 }],
    });
  });

  it('flags an Ollama non-researcher step with no tools', async () => {
    const result = await preflightRun({
      flow: flow([ollama], [step({ tools: [], role: 'implementer' })]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.path === 'steps[0].tools')).toBe(true);
  });

  it('does NOT flag an Ollama researcher step with no tools', async () => {
    const result = await preflightRun({
      flow: flow([ollama], [step({ tools: [], role: 'researcher' })]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    const toolProblems = result.problems.filter(p => p.path === 'steps[0].tools');
    expect(toolProblems).toHaveLength(0);
  });

  it('does NOT flag an Ollama custom role step with no tools', async () => {
    const result = await preflightRun({
      flow: flow([ollama], [step({ tools: [], role: 'custom', systemPromptOverride: 'Do things.' })]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    const toolProblems = result.problems.filter(p => p.path === 'steps[0].tools');
    expect(toolProblems).toHaveLength(0);
  });

  it('does NOT flag a premium-backend step with no tools (CLI owns its tool surface)', async () => {
    // Claude/Codex/Gemini/Copilot manage their own tools, gated by
    // permission mode — the UI never populates `tools` for them, so an
    // empty list is expected, not an error.
    const result = await preflightRun({
      flow: flow([participant()], [step({ tools: [], role: 'implementer' })]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    const toolProblems = result.problems.filter(p => p.path === 'steps[0].tools');
    expect(toolProblems).toHaveLength(0);
  });
});

// ─── preflightRun — backend health ───────────────────────────────────────────

describe('preflightRun — backend health', () => {
  it('errors when the backend is unauthenticated', async () => {
    mockProbeBackendHealth.mockResolvedValue({ kind: 'unauthenticated' });
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    const p = result.problems.find(p => p.path.includes('steps[0]'));
    expect(p?.message).toContain('unauthenticated');
  });

  // A new server with Codex installed and no OpenAI sign-in refused every
  // step its tier rows put on Ergo, which runs on Bedrock.
  it('runs an Ergo step with no OpenAI sign-in when Bedrock is in reach', async () => {
    mockProbeBackendHealth.mockResolvedValue({ kind: 'unauthenticated' });
    const ergo = flow([participant({ backend: 'codex', model: ERGO_MODEL })], [step()]);
    vi.mocked(codexReachesBedrock).mockReturnValue(true);
    const reached = await preflightRun({ flow: ergo, projectPath: '/tmp', settings: SETTINGS });
    expect(reached.problems.filter((p) => p.message.includes('not ready'))).toEqual([]);
    // Codex turned off still stops it.
    const off = await preflightRun({ flow: ergo, projectPath: '/tmp', settings: { ...SETTINGS, disabledBackends: { codex: true } } as AppSettings });
    expect(off.problems.some((p) => p.message.includes('not ready'))).toBe(true);
    // Out of reach, it says what Ergo needs, not an OpenAI sign-in.
    vi.mocked(codexReachesBedrock).mockReturnValue(false);
    const unreached = await preflightRun({ flow: ergo, projectPath: '/tmp', settings: SETTINGS });
    expect(unreached.problems.find((p) => p.message.includes('not ready'))?.hint).toContain('Bedrock');
    // Another Codex model still needs the sign-in.
    vi.mocked(codexReachesBedrock).mockReturnValue(true);
    const gpt = await preflightRun({ flow: flow([participant({ backend: 'codex', model: 'gpt-5.5' })], [step()]), projectPath: '/tmp', settings: SETTINGS });
    expect(gpt.problems.find((p) => p.message.includes('not ready'))?.hint).toBe('Log in to codex.');
  });

  it('errors when the backend is missing (CLI not installed)', async () => {
    mockProbeBackendHealth.mockResolvedValue({ kind: 'missing' });
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    const p = result.problems.find(p => p.message.includes('missing'));
    expect(p?.hint).toContain('Install');
  });

  it('passes when the backend reports "unknown" (not yet probed)', async () => {
    mockProbeBackendHealth.mockResolvedValue({ kind: 'unknown' });
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    const backendProblems = result.problems.filter(p => p.message.includes('not ready'));
    expect(backendProblems).toHaveLength(0);
  });
});

// ─── preflightRun — unsupported model id ─────────────────────────────────────

describe('preflightRun — unsupported model id', () => {
  it('flags a premium model id that is not supported', async () => {
    const result = await preflightRun({
      flow: flow(
        [participant({ model: 'claude-fantasy-99' })],
        [step()],
      ),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.message.includes('is not supported'))).toBe(true);
  });

  it('passes for a well-known claude model', async () => {
    const result = await preflightRun({
      flow: flow([participant({ model: 'claude-sonnet-4-6' })], [step()]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    const modelProblems = result.problems.filter(p => p.message.includes('is not supported'));
    expect(modelProblems).toHaveLength(0);
  });

  it('does not flag unknown ollama model ids (dynamic catalog)', async () => {
    mockDetectOllama.mockResolvedValue({
      installed: true,
      running: true,
      models: [{ name: 'my-custom-model' }],
    } as Awaited<ReturnType<typeof detectOllama>>);
    const result = await preflightRun({
      flow: flow(
        [participant({ backend: 'ollama', model: 'my-custom-model' })],
        [step()],
      ),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    const modelListProblems = result.problems.filter(p =>
      p.message.includes('is not supported'),
    );
    expect(modelListProblems).toHaveLength(0);
  });
});

// ─── preflightRun — ollama checks ─────────────────────────────────────────────

describe('preflightRun — ollama', () => {
  it('errors when Ollama is not installed', async () => {
    mockDetectOllama.mockResolvedValue({ installed: false, running: false, models: [] } as Awaited<ReturnType<typeof detectOllama>>);
    const result = await preflightRun({
      flow: flow(
        [participant({ backend: 'ollama', model: 'llama3.2' })],
        [step()],
      ),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.message.includes('not installed'))).toBe(true);
  });

  it('errors when Ollama is installed but not running', async () => {
    mockDetectOllama.mockResolvedValue({ installed: true, running: false, models: [] } as Awaited<ReturnType<typeof detectOllama>>);
    const result = await preflightRun({
      flow: flow(
        [participant({ backend: 'ollama', model: 'llama3.2' })],
        [step()],
      ),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.message.includes('not running'))).toBe(true);
  });

  it('errors when a required Ollama model is not pulled', async () => {
    mockDetectOllama.mockResolvedValue({
      installed: true,
      running: true,
      models: [{ name: 'llama3.2', sizeBytes: 0 }],
    } as Awaited<ReturnType<typeof detectOllama>>);
    const result = await preflightRun({
      flow: flow(
        [participant({ backend: 'ollama', model: 'qwen2.5-coder:7b' })],
        [step()],
      ),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.some(p => p.message.includes('"qwen2.5-coder:7b"'))).toBe(true);
  });

  it('passes when the required Ollama model is pulled', async () => {
    mockDetectOllama.mockResolvedValue({
      installed: true,
      running: true,
      models: [{ name: 'qwen2.5-coder:7b' }],
    } as Awaited<ReturnType<typeof detectOllama>>);
    const result = await preflightRun({
      flow: flow(
        [participant({ backend: 'ollama', model: 'qwen2.5-coder:7b' })],
        [step()],
      ),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(true);
  });

  it('does not probe Ollama when no step references an ollama model', async () => {
    await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(mockDetectOllama).not.toHaveBeenCalled();
  });
});

// ─── preflightRun — happy path ────────────────────────────────────────────────

describe('preflightRun — happy path', () => {
  it('returns ok:true for a fully valid claude flow', async () => {
    const result = await preflightRun({
      flow: flow([participant()], [step()]),
      projectPath: '/tmp',
      settings: SETTINGS,
    });
    expect(result.ok).toBe(true);
    expect(result.problems).toHaveLength(0);
  });
});

// ─── discarded outputs ────────────────────────────────────────────────────────

describe('discarded output warnings', () => {
  const PROJECT = '/tmp/project';

  async function run(steps: FlowStep[]) {
    return preflightRun({ flow: flow([participant()], steps), projectPath: PROJECT, settings: SETTINGS });
  }

  it('warns when a later step overwrites an artifact it never reads', async () => {
    const result = await run([
      step({ id: 'report', role: 'technical-writer', inputs: ['user_prompt'], output: 'report.md' }),
      step({ id: 'report-brief', role: 'technical-writer', inputs: ['user_prompt'], output: 'report.md' }),
    ]);
    const warnings = result.problems.filter((p) => p.severity === 'warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].path).toBe('steps[1].output');
    expect(warnings[0].message).toContain('"report-brief" overwrites "report.md" from step "report"');
  });

  it('does not block the run — the flow is wasteful, not broken', async () => {
    const result = await run([
      step({ id: 'report', inputs: ['user_prompt'], output: 'report.md' }),
      step({ id: 'report-brief', inputs: ['user_prompt'], output: 'report.md' }),
    ]);
    expect(result.ok).toBe(true);
  });

  it('stays silent when the later step extends the artifact it rewrites', async () => {
    // The deliberate pattern: `tests` reads `diff` and writes it back.
    const result = await run([
      step({ id: 'build', inputs: ['user_prompt'], output: 'diff' }),
      step({ id: 'tests', inputs: ['user_prompt', 'diff'], output: 'diff' }),
    ]);
    expect(result.problems.filter((p) => p.severity === 'warning')).toEqual([]);
  });

  it('stays silent when every step writes a distinct artifact', async () => {
    const result = await run([
      step({ id: 'plan', inputs: ['user_prompt'], output: 'plan.md' }),
      step({ id: 'build', inputs: ['user_prompt', 'plan.md'], output: 'diff' }),
    ]);
    expect(result.problems.filter((p) => p.severity === 'warning')).toEqual([]);
  });

  it('flags each discarding step when an artifact is rewritten repeatedly', async () => {
    const result = await run([
      step({ id: 'a', inputs: ['user_prompt'], output: 'report.md' }),
      step({ id: 'b', inputs: ['user_prompt'], output: 'report.md' }),
      step({ id: 'c', inputs: ['user_prompt'], output: 'report.md' }),
    ]);
    const warnings = result.problems.filter((p) => p.severity === 'warning');
    // `b` discards `a`; `c` discards `b`. The blame names the immediate predecessor.
    expect(warnings).toHaveLength(2);
    expect(warnings[0].message).toContain('from step "a"');
    expect(warnings[1].message).toContain('from step "b"');
  });
});

describe('formatPreflight with warnings', () => {
  it('shows warnings even though the result passed', () => {
    const result: PreflightResult = {
      ok: true,
      problems: [{ severity: 'warning', path: 'steps[1].output', message: 'Work is discarded.', hint: 'Delete it.' }],
    };
    expect(formatPreflight(result)).toBe('• Warning: Work is discarded. (Delete it.)');
  });
});
