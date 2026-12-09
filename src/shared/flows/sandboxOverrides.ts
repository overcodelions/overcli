// Per-flow exceptions to the flow write jail, kept in the user's own
// settings (`AppSettings.flowSandboxOverrides`) and never in the flow file.
//
// Keeping the flag out of the file is not enough on its own: the grant is
// looked up by the file's path, and a project flow's file is committed with
// the code, so a pull or a step could swap in different steps under a path
// that already holds a grant. So each grant is pinned to the file's content
// hash when the user makes it, and lapses the moment the file changes; the
// user re-approves the new content in Settings. Jailed steps also cannot
// write a project's `.overcli/` (seatbeltProfile.ts).

import type { AppSettings, FlowSandboxOverride } from '../types';
import type { Flow } from './schema';

type Settings = Partial<Pick<AppSettings, 'sandboxFlowWrites' | 'flowSandboxOverrides'>>;
type FlowRef = Pick<Flow, 'filePath' | 'source' | 'contentHash'>;

/// The user's exception for `flow`, keyed by the flow's file path. A
/// `generated` flow (worker-drafted machinery) never gets one: a worker must
/// not be able to free itself by drafting a flow at a path that has one.
export function flowSandboxOverride(flow: FlowRef, settings: Settings): FlowSandboxOverride | undefined {
  return overrideState(flow, settings) === 'active' ? settings.flowSandboxOverrides?.[flow.filePath] : undefined;
}

/// Whether the user's exception for `flow` is in force: `none` (there is
/// none, or the flow is generated), `active`, or `lapsed` (the file changed
/// since it was granted, or the flow's content could not be read).
export function overrideState(flow: FlowRef, settings: Settings): 'none' | 'active' | 'lapsed' {
  if (flow.source === 'generated') return 'none';
  const o = settings.flowSandboxOverrides?.[flow.filePath];
  if (!o) return 'none';
  return o.contentHash && flow.contentHash && o.contentHash === flow.contentHash ? 'active' : 'lapsed';
}

/// Whether a run of `flow` goes in the write jail: the app-wide setting
/// (on unless explicitly false), unless the user switched it off for this
/// flow. An exception can only loosen the jail for one flow, never turn it
/// on against the setting.
export function flowSandboxed(flow: FlowRef, settings: Settings): boolean {
  if (settings.sandboxFlowWrites === false) return false;
  return flowSandboxOverride(flow, settings)?.off !== true;
}

/// Extra folders a jailed run of `flow` may write, absolute, `~` expanded
/// against `home`. Relative paths, `/`, the home folder and anything above
/// it are dropped: those would empty the jail rather than widen it. `.` and
/// `..` are resolved first, so `~/.` or `~/..` can't spell home another way.
export function flowWritableDirs(flow: FlowRef, settings: Settings, home: string): string[] {
  return cleanWritableDirs(flowSandboxOverride(flow, settings)?.writableDirs ?? [], home);
}

export function cleanWritableDirs(raw: readonly string[], home: string): string[] {
  const homeClean = resolveDots(home);
  const out: string[] = [];
  for (const entry of raw) {
    const t = entry.trim();
    const abs = t === '~' ? homeClean : t.startsWith('~/') ? `${homeClean}/${t.slice(2)}` : t;
    if (!abs.startsWith('/')) continue;
    const clean = resolveDots(abs);
    if (clean === '/' || clean === homeClean || homeClean.startsWith(clean + '/')) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/// An absolute path with `.`, `..`, doubled and trailing slashes resolved.
/// By text only: this module runs in the renderer too, and the jail resolves
/// symlinks itself when it builds its roots.
function resolveDots(abs: string): string {
  const parts: string[] = [];
  for (const seg of abs.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}
