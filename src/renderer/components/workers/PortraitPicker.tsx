// The portraits, as a grid to pick a worker's face from. Each is fetched in
// main (orgPictures.ts) and shown as a data: URL, since the window takes no
// remote images. Picking saves the 512px PNG link, which Slack can show too.

import { PORTRAITS, PORTRAIT_GROUPS, PORTRAIT_TINTS, portraitLink, portraitOf, portraitPreview } from '@shared/flows/avatars';
import { usePicture } from './org/orgTabStore';

export function PortraitPicker({
  value,
  onPick,
  tint = 'var(--c-accent)',
  disabled = false,
}: {
  /// The saved picture link, to mark which portrait is picked.
  value: string | undefined;
  onPick(url: string): void;
  /// What shows through the see-through background.
  tint?: string;
  disabled?: boolean;
}) {
  const picked = portraitOf(value);
  return (
    <div className="flex flex-col gap-3">
      {PORTRAIT_GROUPS.map((g) => (
        <div key={g.id} role="group" aria-label={g.label}>
          <div className="mb-1.5 text-[11px] font-semibold text-ink-faint">{g.label}</div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(52px,1fr))] gap-2">
            {PORTRAITS.filter((p) => p.group === g.id).map((p) => (
              <PortraitButton
                key={p.id}
                id={p.id}
                label={p.label}
                tint={tint}
                pressed={picked === p.id}
                disabled={disabled}
                onClick={() => onPick(portraitLink(p.id))}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function PortraitButton({ id, label, tint, pressed, disabled, onClick }: { id: string; label: string; tint: string; pressed: boolean; disabled: boolean; onClick(): void }) {
  const src = usePicture(portraitPreview(id));
  return (
    <button
      type="button"
      title={label}
      aria-label={`Use ${label.toLowerCase()}`}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={
        'relative aspect-square overflow-hidden rounded-full transition-transform hover:scale-105 disabled:opacity-50 ' +
        (pressed ? 'ring-2 ring-accent ring-offset-2 ring-offset-[var(--c-card-bg)]' : '')
      }
      // Each face on its own colour, as it will look once picked.
      style={{ background: PORTRAIT_TINTS[id] ?? `color-mix(in srgb, ${tint} 28%, var(--c-card-bg))` }}
    >
      {src && <img src={src} alt="" className="h-full w-full object-cover" draggable={false} />}
    </button>
  );
}
