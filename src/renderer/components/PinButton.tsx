import { useStore } from '../store';

/// Holds a chat or flow run at the top of Working on. Sits beside the row's
/// own button, so it must be rendered as a sibling, never inside it. Always
/// visible once pinned, since that is what says why the row is staying put.
/// `pinKey` is a tab key: a conversation id, or `runTabKey(run.id)`.
export function PinButton({ pinKey }: { pinKey: string }) {
  const pinned = useStore((s) => s.settings.pinnedWork?.includes(pinKey) ?? false);
  const label = pinned ? 'Unpin from Working on' : 'Pin to Working on';
  return (
    <button
      onClick={() => void useStore.getState().togglePinnedWork(pinKey)}
      title={label}
      aria-label={label}
      aria-pressed={pinned}
      className={
        'flex h-4 w-4 flex-shrink-0 items-center justify-center rounded hover:text-ink focus-visible:opacity-100 ' +
        (pinned ? 'text-accent' : 'text-ink-faint opacity-0 group-hover:opacity-100')
      }
    >
      <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
        <path
          d="M5.5 2h5M6.5 2v4.5L4.5 9v1h7V9l-2-2.5V2M8 10v4"
          fill={pinned ? 'currentColor' : 'none'}
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}
