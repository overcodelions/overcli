// AWS sign-in at the end of the chat footer: quiet while it works, one click
// to sign in when it doesn't. Hidden without an AWS server on an SSO profile.

import { useEffect, useRef, useState } from 'react';
import type { AwsServerState } from '@shared/types';
import { useAwsStatus } from '../awsStatusStore';
import { useStore } from '../store';
import { useMenuPlacement } from './useMenuPlacement';

const RECHECK_MS = 5 * 60_000;

const DOT: Record<AwsServerState, string> = {
  in: 'bg-emerald-500',
  out: 'bg-amber-500',
  unknown: 'bg-ink-faint',
};
const SAYS: Record<AwsServerState, string> = {
  in: 'Signed in',
  out: 'Needs sign-in',
  unknown: "Couldn't check",
};

export function AwsChip() {
  const { servers, signingIn, error, refresh, signIn } = useAwsStatus();
  const openSheet = useStore((s) => s.openSheet);
  // The Manage panel can change any of this, so look again when it closes.
  const managing = useStore((s) => s.activeSheet?.type === 'capabilities');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const placement = useMenuPlacement(open, ref, menu, servers.length + (error ? 1 : 0));

  useEffect(() => {
    if (managing) return;
    const check = () => {
      if (!document.hidden) void refresh();
    };
    check();
    window.addEventListener('focus', check);
    const timer = setInterval(check, RECHECK_MS);
    return () => {
      window.removeEventListener('focus', check);
      clearInterval(timer);
    };
  }, [refresh, managing]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (servers.length === 0) return null;

  const needsSignIn = servers.some((s) => s.state === 'out');
  const state: AwsServerState = needsSignIn
    ? 'out'
    : servers.some((s) => s.state === 'unknown')
      ? 'unknown'
      : 'in';

  const start = async () => {
    setOpen(false);
    await signIn();
    // Say why it failed where they clicked.
    if (useAwsStatus.getState().error) setOpen(true);
  };

  return (
    <span ref={ref} className="relative ml-auto shrink-0">
      <button
        type="button"
        disabled={signingIn}
        onClick={() => (needsSignIn && !open ? void start() : setOpen((o) => !o))}
        aria-haspopup={needsSignIn ? undefined : 'menu'}
        aria-expanded={open}
        title={servers.map((s) => `${s.server}: ${s.profile} (${SAYS[s.state].toLowerCase()})`).join('\n')}
        className={
          'flex items-center gap-1.5 rounded-full border px-2 py-0.5 whitespace-nowrap ' +
          (needsSignIn
            ? 'border-amber-500/50 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20'
            : 'border-transparent text-ink-muted hover:border-card-strong hover:bg-card hover:text-ink')
        }
      >
        <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${DOT[state]}`} />
        {signingIn ? 'AWS · Approve in browser…' : needsSignIn ? 'AWS · Sign in' : 'AWS'}
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          style={{ maxHeight: placement?.maxHeight }}
          className={
            'absolute right-0 min-w-[240px] max-w-[360px] max-h-[60vh] overflow-y-auto bg-surface-elevated border border-card-strong rounded-lg shadow-xl z-50 py-1 text-xs ' +
            (placement?.side === 'below' ? 'top-full mt-1' : 'bottom-full mb-1')
          }
        >
          {servers.map((s) => (
            <div key={s.server} className="flex items-center gap-2 px-3 py-1.5">
              <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[s.state]}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ink">{s.server}</span>
                <span className="block truncate text-[10.5px] text-ink-muted">{s.profile}</span>
              </span>
              <span className="shrink-0 text-[10.5px] text-ink-muted">{SAYS[s.state]}</span>
            </div>
          ))}
          {error && <div className="px-3 py-1.5 text-[10.5px] text-red-400 break-words">{error}</div>}
          <div className="mt-1 border-t border-card pt-1">
            {needsSignIn && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void start()}
                className="w-full px-3 py-1.5 text-left text-ink hover:bg-card-strong"
              >
                Sign in
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                openSheet({ type: 'capabilities', manage: 'aws' });
              }}
              className="w-full px-3 py-1.5 text-left text-ink-muted hover:bg-card-strong hover:text-ink"
            >
              Manage…
            </button>
          </div>
        </div>
      )}
    </span>
  );
}
