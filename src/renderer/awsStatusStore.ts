// One AWS status for every chat's footer, so switching chats doesn't flicker
// and two on screen don't both ask.

import { create } from 'zustand';
import type { AwsServerStatus } from '@shared/types';
import { useStore } from './store';

interface AwsStatusState {
  servers: AwsServerStatus[];
  signingIn: boolean;
  error: string | null;
  refresh(): Promise<void>;
  /// Sign in wherever it's needed, one browser approval per sign-in.
  signIn(): Promise<void>;
}

let checking: Promise<void> | null = null;

export const useAwsStatus = create<AwsStatusState>((set, get) => ({
  servers: [],
  signingIn: false,
  error: null,
  refresh() {
    // Approving in the browser refocuses the window mid sign-in; a check
    // begun then could land late and undo the result.
    if (get().signingIn) return Promise.resolve();
    checking ??= window.overcli
      .invoke('aws:status')
      .then((servers) => {
        if (get().signingIn) return;
        set((s) => ({ servers, error: servers.some((x) => x.state === 'out') ? s.error : null }));
      })
      .catch(() => {
        // Keep showing what we had.
      })
      .finally(() => {
        checking = null;
      });
    return checking;
  },
  async signIn() {
    if (get().signingIn) return;
    set({ signingIn: true, error: null });
    try {
      const out = get().servers.filter((s) => s.state === 'out');
      const once = out.filter((s, i) => out.findIndex((o) => o.session === s.session) === i);
      for (const s of once) {
        const res = await useStore.getState().awsSsoLogin(s.profile, 'profile');
        if (!res.ok) {
          set({ error: res.error });
          break;
        }
        set((st) => ({
          servers: st.servers.map((x) => (x.session === s.session ? { ...x, state: 'in' as const } : x)),
        }));
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ signingIn: false });
    }
  },
}));
