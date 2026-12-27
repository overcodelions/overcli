// The sync popover: a place's repos, how far behind each is, and one button
// that fast-forwards the ones that can safely move. The rest say why not.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Project } from '@shared/types';
import { useRepoSyncStore } from '../repoSyncStore';
import { RefreshIcon, RepoSyncChart, useRepoSync } from './RepoSyncRows';

const WIDTH = 420;

export function RepoSyncPopover({
  anchor,
  name,
  projects,
  onClose,
}: {
  /// The place's row in the sidebar; the popover opens beside it.
  anchor: React.RefObject<HTMLElement | null>;
  name: string;
  projects: readonly Project[];
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const { rows, ready, heldBack, checking, syncing, fetchedLabel } = useRepoSync(projects);
  const { refresh, sync } = useRepoSyncStore.getState();

  const paths = projects.map((p) => p.path);
  useEffect(() => {
    void refresh(paths);
    box.current?.focus({ preventScroll: true });
    // Once per opening.
  }, []);

  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      if (!a) return;
      const h = box.current?.offsetHeight ?? 0;
      const edge = anchor.current?.closest('aside')?.getBoundingClientRect().right ?? a.right;
      setPos({
        left: Math.max(8, Math.min(edge + 6, window.innerWidth - WIDTH - 8)),
        top: Math.max(8, Math.min(a.top - 8, window.innerHeight - h - 8)),
      });
    };
    place();
    window.addEventListener('resize', place);
    // A row opening makes it taller, maybe past the bottom of the window.
    const grown = new ResizeObserver(place);
    if (box.current) grown.observe(box.current);
    return () => {
      window.removeEventListener('resize', place);
      grown.disconnect();
    };
  }, [anchor, rows.length]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      // The count that opened this toggles it itself.
      if (box.current?.contains(t) || (anchor.current?.contains(t) && t.closest('[data-sync-toggle]'))) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    // Only the list the row is in: a chat streaming next door scrolls too.
    const onScroll = (e: Event) => {
      if (anchor.current && (e.target as Node).contains(anchor.current)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={`Sync ${name}`}
      tabIndex={-1}
      style={{ position: 'fixed', top: pos?.top ?? -9999, left: pos?.left ?? -9999, width: WIDTH }}
      className="z-50 flex max-h-[70vh] flex-col rounded-lg border border-card-strong bg-surface-elevated text-xs shadow-2xl focus:outline-none"
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{name}</span>
        <span className="flex-shrink-0 text-[11px] text-ink-faint">
          {checking ? 'Fetching…' : fetchedLabel}
        </span>
        <button
          onClick={() => void refresh(paths)}
          disabled={checking || syncing}
          className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-ink-muted hover:bg-card-strong hover:text-ink disabled:opacity-40"
          title="Fetch again"
          aria-label="Fetch again"
        >
          <RefreshIcon spinning={checking} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-1">
        <RepoSyncChart rows={rows} compact onLeave={onClose} />
        {rows.length === 0 && <div className="text-ink-faint">No git repos here.</div>}
      </div>
      <div className="flex items-center gap-2 border-t border-card px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">
          {ready.length > 0 ? `${ready.length} can sync` : checking ? '' : 'Nothing to sync'}
          {heldBack > 0 ? `${ready.length > 0 || !checking ? ', ' : ''}${heldBack} held back` : ''}
        </span>
        <button
          onClick={() => void sync(ready)}
          disabled={ready.length === 0 || syncing}
          className="rounded-full bg-accent px-3 py-1 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-40 dark:text-[#14141a]"
        >
          {syncing ? 'Syncing…' : ready.length > 0 ? `Sync ${ready.length}` : 'Sync'}
        </button>
      </div>
    </div>,
    document.body,
  );
}
