import type { FocusEvent } from 'react';

/// Focus handler for inline rename inputs: caret at the end of the current
/// name, nothing selected, so typing edits the name rather than replacing it.
export function caretToEnd(e: FocusEvent<HTMLInputElement>): void {
  const el = e.currentTarget;
  el.setSelectionRange(el.value.length, el.value.length);
  el.scrollLeft = el.scrollWidth;
}
