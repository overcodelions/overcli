// Pre-run validation. Static schema validation already runs at save time
// (src/shared/flows/validation.ts), but a flow can pass that and still fail
// at runtime — most commonly because the user picked an Ollama model they
// never pulled, or a premium backend the app doesn't have credentials for.
// This module does the live checks RIGHT BEFORE startRun, so the user gets
// a clear, listed error before any model gets spun up.

import fs from 'node:fs';

import type { AppSettings, Backend, BackendHealth } from '../../shared/types';
import { resolveStepModel, type Flow, type FlowModelRef } from '../../shared/flows/schema';
import { lintFlow } from '../../shared/flows/lint';
import { isSupportedPremiumModel } from '../../shared/modelCatalog';
import { probeBackendHealth } from '../health';
import { codexReachesBedrock, isErgoModel, servedByBedrock } from '../backends/ergo';
import { detectOllama } from '../ollama';

export interface PreflightProblem {
  /// Severity. `error` blocks the run; `warning` is surfaced but allows
  /// the run to start — it flags a flow that will run correctly but waste
  /// a step's worth of tokens doing it.
  severity: 'error' | 'warning';
  /// Where the problem comes from — `flow`, `project`, or `steps[N].field`.
  /// Renderer can highlight the offending step / field in the editor.
  path: string;
  message: string;
  /// Short hint the renderer can render as a "Fix" link (e.g. opens the
  /// Ollama pane to install the missing model).
  hint?: string;
}

export interface PreflightResult {
  ok: boolean;
  problems: PreflightProblem[];
}



export interface PreflightInput {
  flow: Flow;
  projectPath: string;
  settings: AppSettings;
}

/// Live preflight. Synchronous health/model probes can take a beat
/// (subprocess execs); wrap in async so callers can await without
/// blocking the event loop on the renderer thread.
export async function preflightRun(input: PreflightInput): Promise<PreflightResult> {
  const problems: PreflightProblem[] = [];
  const { flow, projectPath, settings } = input;

  // 1. Project path must exist + be a directory.
  if (!projectPath?.trim()) {
    problems.push({
      severity: 'error',
      path: 'project',
      message: 'No project or workspace selected to run in.',
    });
  } else {
    try {
      const stat = fs.statSync(projectPath);
      if (!stat.isDirectory()) {
        problems.push({
          severity: 'error',
          path: 'project',
          message: `${projectPath} is not a directory.`,
        });
      }
    } catch {
      problems.push({
        severity: 'error',
        path: 'project',
        message: `${projectPath} does not exist on disk.`,
      });
    }
  }

  // 2. Collect every backend + model referenced by the flow. Probe each
  // backend once even when many steps reference it — saves redundant
  // health checks.
  const backendsToProbe = new Set<Backend>();
  const ollamaModelsRequired = new Set<string>();
  for (const step of flow.steps) {
    const stepModel = resolveStepModel(flow, step);
    backendsToProbe.add(stepModel.backend);
    if (stepModel.backend === 'ollama') ollamaModelsRequired.add(stepModel.model);
    if (step.rebound) {
      backendsToProbe.add(step.rebound.critic.backend);
      if (step.rebound.critic.backend === 'ollama') {
        ollamaModelsRequired.add(step.rebound.critic.model);
      }
    }
  }

  // 3. Probe each backend's health. Note we don't gate on `kind` ===
  // 'ready' alone — some backends report 'unknown' before first use and
  // still work. We DO gate on 'unauthenticated' / 'missing' / 'error',
  // which mean the user must take action before any step will succeed.
  const backendHealth = new Map<Backend, BackendHealth>();
  await Promise.all(
    Array.from(backendsToProbe).map(async (b) => {
      try {
        const health = await probeBackendHealth(b, settings.backendPaths[b]);
        backendHealth.set(b, health);
      } catch (err) {
        backendHealth.set(b, {
          kind: 'error',
          message: `Health probe threw: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }),
  );

  // 4. For each step + critic, check backend health + model availability.
  // Ergo is Codex on Bedrock: it needs the Codex CLI and Bedrock in reach,
  // not an OpenAI sign-in, which is all the health probe knows about.
  const bedrock = settings.disabledBackends?.codex !== true && codexReachesBedrock(settings.backendPaths?.codex);
  const servesAnyway = (ref: FlowModelRef) => servedByBedrock(ref.backend, ref.model, bedrock);
  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i];
    const stepModel = resolveStepModel(flow, step);
    checkModelRef({
      ref: stepModel,
      path: `steps[${i}].model`,
      role: 'step',
      backendHealth,
      problems,
      servesAnyway,
    });
    if (step.rebound) {
      checkModelRef({
        ref: step.rebound.critic,
        path: `steps[${i}].rebound.critic`,
        role: 'critic',
        backendHealth,
        problems,
        servesAnyway,
      });
    }
    // The `tools` allowlist is only meaningful for Ollama — overcli
    // dispatches those tool calls itself, so an empty list really does
    // mean the step can't do anything. Claude/Codex/Gemini/Copilot own
    // their own tool surface (gated by permission mode, not this list),
    // so the UI never populates `tools` for them; flagging an empty list
    // there is a false positive. Only check the Ollama case.
    if (
      stepModel.backend === 'ollama' &&
      step.tools.length === 0 &&
      step.role !== 'researcher' &&
      step.role !== 'custom'
    ) {
      // Researchers can do text-only outputs; everyone else without
      // tools is suspicious but not fatal. Surface as a warning-flavored
      // error so the user knows they may have forgotten to enable them.
      problems.push({
        severity: 'error',
        path: `steps[${i}].tools`,
        message: `Step "${step.id}" has no tools selected — it can't read or modify anything.`,
        hint: 'Open the step and check at least one Allowed action.',
      });
    }
  }

  // 5. If any Ollama models are required, ask the daemon whether they're
  // actually pulled. Cheaper to do this once than probe per model.
  if (ollamaModelsRequired.size > 0) {
    try {
      const report = await detectOllama();
      if (!report.installed) {
        problems.push({
          severity: 'error',
          path: 'flow',
          message: 'Ollama is not installed — flows that reference local models can\'t run.',
          hint: 'Install via Local → Ollama.',
        });
      } else if (!report.running) {
        problems.push({
          severity: 'error',
          path: 'flow',
          message: 'Ollama is installed but not running.',
          hint: 'Start the Ollama server from Local → Ollama.',
        });
      } else {
        const pulled = new Set(report.models.map((m) => m.name));
        for (const required of ollamaModelsRequired) {
          if (!required.trim()) continue;
          if (!pulled.has(required)) {
            problems.push({
              severity: 'error',
              path: 'flow',
              message: `Local model "${required}" is not pulled.`,
              hint: `Pull it via Local → Ollama, or pick a different model.`,
            });
          }
        }
      }
    } catch (err) {
      problems.push({
        severity: 'error',
        path: 'flow',
        message: `Failed to probe Ollama: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 4. Static cost lint. Shared with the editor (shared/flows/lint.ts), which
  // runs the same rules as the user types. These never block a run — the flow
  // is valid and will produce its deliverable — but they cost money on every
  // run, so a user who launches without opening the editor still sees them.
  for (const w of lintFlow(flow)) {
    problems.push({ severity: 'warning', path: w.path, message: w.message, hint: w.hint });
  }

  return { ok: !problems.some((p) => p.severity === 'error'), problems };
}

function checkModelRef(args: {
  ref: FlowModelRef;
  path: string;
  role: 'step' | 'critic';
  backendHealth: Map<Backend, BackendHealth>;
  problems: PreflightProblem[];
  /// A model its backend serves without the sign-in the probe checks (Ergo).
  servesAnyway?: (ref: FlowModelRef) => boolean;
}) {
  const { ref, path, role, backendHealth, problems, servesAnyway } = args;
  if (!ref.model?.trim()) {
    problems.push({
      severity: 'error',
      path,
      message: `${role === 'critic' ? 'Critic' : 'Step'} model is empty.`,
    });
    return;
  }
  const health = backendHealth.get(ref.backend);
  if (health?.kind === 'unauthenticated' && servesAnyway?.(ref)) return;
  if (health && (health.kind === 'unauthenticated' || health.kind === 'missing' || health.kind === 'error')) {
    problems.push({
      severity: 'error',
      path,
      message:
        `Backend "${ref.backend}" is not ready: ${health.kind}${
          health.message ? ' — ' + health.message : ''
        }.`,
      hint:
        health.kind === 'missing'
          ? `Install the ${ref.backend} CLI.`
          : health.kind === 'unauthenticated'
            ? ref.backend === 'codex' && isErgoModel(ref.model)
              ? 'Ergo runs on Bedrock, not an OpenAI sign-in: give the server AWS_REGION with a role that can call Bedrock, or a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK).'
              : `Log in to ${ref.backend}.`
            : undefined,
    });
  }
  if (ref.backend !== 'ollama') {
    if (!isSupportedPremiumModel(ref.backend, ref.model)) {
      problems.push({
        severity: 'error',
        path,
        message: `Model "${ref.model}" is not supported for backend "${ref.backend}".`,
      });
    }
  }
}

/// Friendly multi-line summary of preflight problems for renderer banners.
export function formatPreflight(result: PreflightResult): string {
  // Keyed off `problems`, not `ok`: a result can pass (no errors) and still
  // carry warnings worth showing. Reporting "Preflight ok." over a warning
  // would hide the very thing the warning exists to surface.
  if (result.problems.length === 0) return 'Preflight ok.';
  return result.problems
    .map((p) => {
      const prefix = p.severity === 'warning' ? '• Warning: ' : '• ';
      return `${prefix}${p.message}${p.hint ? ` (${p.hint})` : ''}`;
    })
    .join('\n');
}
