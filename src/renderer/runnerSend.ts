// Hand a turn to the main process and report a refusal instead of losing it.
//
// `runner:send` answers `{ ok: false, error }` when it turns a message away
// before anything starts, and rejects when the handler throws. Neither emits
// an event, so a caller that ignores the answer leaves the message on screen
// with nothing behind it.

import { isSupportedPremiumModel } from '@shared/modelCatalog';
import type { IPCInvokeMap } from '@shared/types';

type SendArgs = Parameters<IPCInvokeMap['runner:send']>[0];

/// Why the turn was refused, or null when it was accepted. Never rejects.
export async function sendToRunner(args: SendArgs): Promise<string | null> {
  try {
    const res = await window.overcli.invoke('runner:send', args);
    if (!res || res.ok) return null;
    return explainRefusal(res.error, args);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/// A model this window lists but the main process doesn't means the main
/// process is running an older build (a dev reload updates only the window).
function explainRefusal(error: string, args: SendArgs): string {
  if (
    args.backend !== 'ollama' &&
    error.includes('is not supported for backend') &&
    isSupportedPremiumModel(args.backend, args.model)
  ) {
    return `${error} Restart Overcli to pick it up: part of the app is still running an older build.`;
  }
  return error || 'The message could not be sent.';
}
