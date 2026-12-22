// The model name in the chat footer, as a menu: click it, pick another, and
// the next message runs on that one. A turn already going keeps the model it
// started with, so the label shows both until it ends.

import { useEffect, useRef, useState } from 'react';
import type { Backend } from '@shared/types';
import { PREMIUM_MODELS, friendlyModelLabel } from '@shared/modelCatalog';
import { isSameModel } from './conversationHeaderHelpers';
import { useMenuPlacement } from './useMenuPlacement';

export function ModelSwitcher({
  backend,
  model,
  runningModel,
  onPick,
}: {
  backend: Backend;
  /// What the next turn will run on. Empty when no local model is chosen yet.
  model: string;
  /// What the turn in flight is running on; undefined when idle.
  runningModel?: string;
  onPick: (model: string) => void;
}) {
  const [open, setOpen] = useState(false);
  /// Null until the pulled list has been read.
  const [pulled, setPulled] = useState<string[] | null>(null);
  const ref = useRef<HTMLSpanElement>(null);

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

  useEffect(() => {
    if (!open || backend !== 'ollama') return;
    let cancelled = false;
    window.overcli
      .invoke('ollama:detect')
      .then((det) => !cancelled && setPulled(det.models.map((m) => m.name)))
      .catch(() => !cancelled && setPulled([]));
    return () => {
      cancelled = true;
    };
  }, [open, backend]);

  const options = backend === 'ollama' ? pulled ?? [] : PREMIUM_MODELS[backend];
  const menu = useRef<HTMLDivElement>(null);
  const placement = useMenuPlacement(open, ref, menu, options.length);
  const changing = !!runningModel && !!model && !isSameModel(runningModel, model);

  return (
    <span ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          changing
            ? `This turn is on ${runningModel}. Your next message runs on ${model}.`
            : 'Change the model for your next message'
        }
        // A bordered chip, so it reads as a button among the footer's plain stats.
        className={
          'flex items-center gap-1 rounded-full border px-2 py-0.5 whitespace-nowrap hover:border-accent hover:bg-accent/10 hover:text-ink ' +
          (open ? 'border-accent bg-accent/10 text-ink' : 'border-card-strong bg-card text-ink-muted')
        }
      >
        {changing ? `${runningModel} → ${model} next` : model || 'pick a model'}
        <span aria-hidden>▾</span>
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          style={{ maxHeight: placement?.maxHeight }}
          className={
            'absolute left-0 min-w-[200px] max-h-[60vh] overflow-y-auto bg-surface-elevated border border-card-strong rounded-lg shadow-xl z-50 py-1 ' +
            (placement?.side === 'below' ? 'top-full mt-1' : 'bottom-full mb-1')
          }
        >
          {options.map((m) => {
            const current = m === model;
            return (
              <button
                key={m}
                type="button"
                role="menuitemradio"
                aria-checked={current}
                onClick={() => {
                  setOpen(false);
                  if (!current) onPick(m);
                }}
                className={
                  'w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 whitespace-nowrap hover:bg-card-strong hover:text-ink ' +
                  (current ? 'text-ink' : 'text-ink-muted')
                }
              >
                <span className="flex-1">{friendlyModelLabel(backend, m)}</span>
                {current && <span className="text-accent">✓</span>}
              </button>
            );
          })}
          {options.length === 0 && (
            <div className="px-3 py-1.5 text-xs text-ink-faint">
              {pulled ? 'No local models pulled yet.' : 'Loading…'}
            </div>
          )}
        </div>
      )}
    </span>
  );
}
