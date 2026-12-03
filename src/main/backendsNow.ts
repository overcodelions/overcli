// Which model CLIs the server last found signed in, for what must answer at
// once (a page's model list). The probe itself is slow (it runs each CLI), so
// org/wire.ts re-runs it every few minutes and notes the answer here.

import type { Backend } from '../shared/types';

let last: Backend[] | undefined;

export function noteHealthyBackends(backends: Backend[]): void {
  last = [...backends];
}

/// Undefined until the first probe lands.
export function healthyBackendsNow(): Backend[] | undefined {
  return last ? [...last] : undefined;
}
