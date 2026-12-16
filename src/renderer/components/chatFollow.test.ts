import { describe, expect, it } from 'vitest';

import { dragMovesUp, fromBottom, onlyGrew, wheelMovesUp } from './chatFollow';

const box = (scrollTop: number) => ({ scrollTop, scrollHeight: 2000, clientHeight: 500 });
const wheel = (deltaY: number, deltaX = 0, ctrlKey = false) => ({ deltaX, deltaY, ctrlKey });

describe('wheelMovesUp', () => {
  it('is true going up, and false going down', () => {
    expect(wheelMovesUp(wheel(-10), box(1500))).toBe(true);
    expect(wheelMovesUp(wheel(10), box(1500))).toBe(false);
  });

  it('ignores a sideways swipe, a pinch, and a transcript already at its top', () => {
    expect(wheelMovesUp(wheel(-2, 30), box(1500))).toBe(false);
    expect(wheelMovesUp(wheel(-10, 0, true), box(1500))).toBe(false);
    expect(wheelMovesUp(wheel(-10), box(0))).toBe(false);
  });

  it('leaves the move to a code block that can still scroll up', () => {
    expect(wheelMovesUp(wheel(-10), box(1500), [box(40)])).toBe(false);
    expect(wheelMovesUp(wheel(-10), box(1500), [box(0)])).toBe(true);
  });
});

describe('dragMovesUp', () => {
  it('counts the hand moving up, not down, and not text arriving', () => {
    expect(dragMovesUp({ before: 1500, now: 1400, sinceHand: 50 })).toBe(true);
    expect(dragMovesUp({ before: 1200, now: 1300, sinceHand: 50 })).toBe(false);
    expect(dragMovesUp({ before: 1500, now: 1500, sinceHand: 50 })).toBe(false);
    expect(dragMovesUp({ before: 1500, now: 1400, sinceHand: 5000 })).toBe(false);
  });
});

it('measures the distance to the bottom', () => {
  expect(fromBottom(box(1400))).toBe(100);
});

it('takes a lost bottom as growth only when nobody touched the transcript', () => {
  expect(onlyGrew(5000)).toBe(true);
  expect(onlyGrew(100)).toBe(false);
});
