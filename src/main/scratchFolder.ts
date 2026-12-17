import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/// The one folder for chats that belong to no project. Beside the app's other
/// working folders rather than in Documents, which macOS asks permission for.
export function scratchFolderPath(): string {
  return path.join(os.homedir(), '.overcli', 'scratch');
}

/// Make the scratch folder if it isn't there yet. Anything already in it is
/// left alone: it is reused, not reset.
export function ensureScratchFolder(
  dir: string = scratchFolderPath(),
): { ok: true; path: string } | { ok: false; error: string } {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
