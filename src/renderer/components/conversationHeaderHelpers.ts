import type { Backend, BackendHealth, Conversation, EffortLevel, PermissionMode } from '@shared/types';
import { premiumModelsForBackend } from '@shared/modelCatalog';

export function modeLabel(mode: PermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'Plan';
    case 'auto':
      return 'Auto';
    case 'acceptEdits':
      return 'Accept edits';
    case 'bypassPermissions':
      return 'Bypass (dangerous)';
    default:
      return 'Default';
  }
}

/// One line on what a permission mode actually DOES. Shown under the mode
/// in every mode menu and again in the Basics sheet — one sentence, one
/// source, so a user who reads it in the composer recognises it in Help.
/// "Ask" here means overcli's own approval prompt, which is the only reason
/// any of these modes is visible in a GUI at all.
export function permissionNote(mode: PermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'Reads and plans only — no edits, no commands.';
    case 'auto':
      return 'Claude judges each call and only asks on the risky ones.';
    case 'acceptEdits':
      return 'File edits apply without asking. Commands still ask.';
    case 'bypassPermissions':
      return 'Nothing asks. Keep it to a worktree you can throw away.';
    default:
      return 'Asks before every edit and every command.';
  }
}

export function permissionTone(mode: PermissionMode): string | undefined {
  if (mode === 'bypassPermissions') return '#f97a5a';
  if (mode === 'acceptEdits') return '#f7b267';
  return undefined;
}

export function turboLabel(turbo: boolean | undefined): string {
  return turbo ? 'Turbo on' : 'Turbo off';
}

/// Coloured only while turbo is in force, so the colour carries exactly one
/// meaning: this conversation is running shallow right now.
export function turboTone(turbo: boolean | undefined): string | undefined {
  return turbo ? '#38bdf8' : undefined;
}

export function effortLabel(effort: EffortLevel): string {
  if (!effort) return 'Auto effort';
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function isBackendEnabled(
  settings: { disabledBackends?: Partial<Record<Backend, boolean>> },
  backend: Backend,
): boolean {
  return settings.disabledBackends?.[backend] !== true;
}

export function enabledBackends(
  settings: { disabledBackends?: Partial<Record<Backend, boolean>> },
): Backend[] {
  const all: Backend[] = ['claude', 'codex', 'gemini', 'copilot', 'ollama'];
  return all.filter((b) => isBackendEnabled(settings, b));
}

/// The backend a new conversation should start on.
///
/// An explicit `preferredBackend` always wins. Failing that we take the
/// first enabled CLI the health probe says is actually *ready*, rather than
/// the first one in list order — which is always Claude, so a machine with
/// only Codex installed used to open every conversation on a CLI that isn't
/// there and fail on the first send.
///
/// Falls back to plain enabled-order when health hasn't been probed yet, or
/// when nothing is ready: a default that might not run beats no default.
/// The mode a new conversation starts in. Auto is Claude's own classifier,
/// so other backends start in Default instead of showing a label for a mode
/// they'd quietly run as Default anyway.
export function startingPermissionMode(
  settings: { defaultPermissionMode: PermissionMode },
  backend: Backend,
): PermissionMode {
  const mode = settings.defaultPermissionMode;
  return mode === 'auto' && backend !== 'claude' ? 'default' : mode;
}

export function pickDefaultBackend(
  settings: {
    disabledBackends?: Partial<Record<Backend, boolean>>;
    preferredBackend?: Backend;
  },
  health?: Record<string, BackendHealth>,
): Backend {
  const preferred = settings.preferredBackend;
  if (preferred && isBackendEnabled(settings, preferred)) return preferred;
  const enabled = enabledBackends(settings);
  const ready = health ? enabled.find((b) => health[b]?.kind === 'ready') : undefined;
  return ready ?? enabled[0] ?? 'claude';
}

/// The model a conversation's next turn is sent with: its own pick, then the
/// configured default, then the catalog's first. The send path uses this too,
/// so what the footer and header show is what runs. Empty only for Ollama,
/// whose tag the send resolves from the pulled list.
export function nextTurnModel(
  conv: Conversation,
  backend: Backend,
  settings: { backendDefaultModels?: Partial<Record<Backend, string>> },
): string {
  const own = {
    claude: conv.claudeModel,
    codex: conv.codexModel,
    gemini: conv.geminiModel,
    copilot: conv.copilotModel,
    ollama: conv.ollamaModel,
  }[backend];
  const picked = own ?? conv.currentModel;
  if (picked || backend === 'ollama') return picked ?? '';
  return defaultModelFor(backend, settings);
}

/// What an unpicked model runs on: the configured default, then the catalog's
/// first. Empty only for Ollama with no default set.
export function defaultModelFor(
  backend: Backend,
  settings: { backendDefaultModels?: Partial<Record<Backend, string>> },
): string {
  return settings.backendDefaultModels?.[backend] || (backend === 'ollama' ? '' : premiumModelsForBackend(backend)[0]) || '';
}

/// Whether a CLI-reported id names the picked model. CLIs decorate it:
/// `claude-opus-5-5[1m]`, a date stamp, a Bedrock region and version.
/// `claude-opus-5` is still not `claude-opus-5-5`.
export function isSameModel(reported: string, picked: string): boolean {
  const at = reported.indexOf(picked);
  if (at < 0) return false;
  return /^($|\[|:|@|-\d{6,}|-v\d)/.test(reported.slice(at + picked.length));
}
