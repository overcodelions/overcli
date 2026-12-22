// Where a dropdown opens and how tall it may get. A menu that always opens
// upward loses its first rows off the top of the pane when the button sits
// high up, and the first row of a model menu is the default.

import { useLayoutEffect, useState, type RefObject } from 'react';

const GAP = 12;

export interface MenuPlacement {
  side: 'above' | 'below';
  maxHeight: number;
}

/// Above when the menu fits there, else whichever side has more room, never
/// taller than that room or 60% of the window.
export function placeMenu(
  anchor: { top: number; bottom: number },
  bounds: { top: number; bottom: number },
  menuHeight: number,
  windowHeight: number,
): MenuPlacement {
  const above = anchor.top - bounds.top - GAP;
  const below = bounds.bottom - anchor.bottom - GAP;
  const cap = windowHeight * 0.6;
  const side = above >= Math.min(menuHeight, cap) || above >= below ? 'above' : 'below';
  return { side, maxHeight: Math.max(0, Math.min(cap, side === 'above' ? above : below)) };
}

/// The part of the window `el` can be seen in: every ancestor that clips or
/// scrolls cuts it down.
function visibleBounds(el: HTMLElement): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (!/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) continue;
    const r = p.getBoundingClientRect();
    top = Math.max(top, r.top);
    bottom = Math.min(bottom, r.bottom);
  }
  return { top, bottom };
}

/// `rows` re-measures when a list loads after the menu opened.
export function useMenuPlacement(
  open: boolean,
  anchor: RefObject<HTMLElement | null>,
  menu: RefObject<HTMLElement | null>,
  rows: number,
): MenuPlacement | null {
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      if (!anchor.current || !menu.current) return;
      setPlacement(
        placeMenu(
          anchor.current.getBoundingClientRect(),
          visibleBounds(anchor.current),
          menu.current.scrollHeight,
          window.innerHeight,
        ),
      );
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open, anchor, menu, rows]);
  return placement;
}
