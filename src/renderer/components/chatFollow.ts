// When a chat stops following the newest text: only when the reader moves up.
// Kept apart from ChatView so the rules can be tested without a layout.

/// How long after a press, touch or move up a scroll still counts as the reader's.
export const HAND_SCROLL_MS = 200;

export interface ScrollBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export const fromBottom = (b: ScrollBox): number => b.scrollHeight - b.scrollTop - b.clientHeight;

/// Whether a wheel or trackpad move takes the reader up the transcript.
/// `inner`: the boxes between the pointer and the transcript that scroll by
/// themselves (a code block, a tool's output). One that can still go up takes
/// the move, and the transcript stays where it is.
export function wheelMovesUp(
  e: { deltaX: number; deltaY: number; ctrlKey: boolean },
  transcript: ScrollBox,
  inner: readonly ScrollBox[] = [],
): boolean {
  // ctrlKey is a pinch; a mostly sideways swipe drifts up and down a little.
  if (e.ctrlKey || e.deltaY >= 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return false;
  if (transcript.scrollTop <= 0) return false;
  return !inner.some((b) => b.scrollTop > 0);
}

/// Whether a scroll is the reader's hand moving the transcript up. Text
/// arriving also leaves the bottom behind, and so does scrolling down without
/// reaching it: neither moves the transcript up.
export function dragMovesUp(a: { before: number; now: number; sinceHand: number }): boolean {
  return a.sinceHand < HAND_SCROLL_MS && a.now < a.before - 1;
}

/// Whether losing the bottom is only the transcript growing: nobody has
/// touched it lately, so it should catch up rather than stop.
export function onlyGrew(sinceTouched: number): boolean {
  return sinceTouched > 1000;
}
