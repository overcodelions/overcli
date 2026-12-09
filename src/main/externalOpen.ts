// Opening a file that lives outside every registered root. The in-app viewer
// won't read those (reads stay scoped to projects, workspaces, worktrees and
// files the agent wrote), but a user who clicked a path in chat should still
// be able to hand it to the system app or find it in Finder.
//
// Revealing is harmless. Opening runs whatever the system binds to the file,
// so anything that launches code is refused: apps, installers, shell and
// AppleScript files, and any file with an execute bit.

import path from 'node:path';

const LAUNCHABLE_EXTENSIONS = new Set([
  'app', 'command', 'tool', 'terminal', 'sh', 'bash', 'zsh', 'csh', 'ksh', 'fish',
  'pkg', 'mpkg', 'dmg', 'workflow', 'action', 'scpt', 'scptd', 'applescript',
  'jar', 'py', 'pyw', 'rb', 'pl', 'php', 'webloc', 'inetloc', 'fileloc',
  'prefpane', 'kext', 'saver', 'bundle', 'plugin', 'mobileconfig',
]);

/// True when handing `filePath` to the system's default app could run code.
/// `mode` is the file's stat mode; any execute bit counts.
export function isLaunchableFile(filePath: string, mode: number): boolean {
  if ((mode & 0o111) !== 0) return true;
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return LAUNCHABLE_EXTENSIONS.has(ext);
}
