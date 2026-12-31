import { describe, expect, it } from 'vitest';
import { blockAt } from './TerminalBlocks';

describe('blockAt', () => {
  const placed = [
    { id: 4, top: 15, height: 100 },
    { id: 5, top: 115, height: 40 },
  ];

  it('counts the whole pinned command, not only the row it covers', () => {
    const at = { pinned: { id: 4, top: 0, height: 34 }, atTop: null };
    expect([0, 14, 15, 33, 34, 114, 115].map((y) => blockAt(y, placed, at))).toEqual([4, 4, 4, 4, 4, 4, 5]);
  });

  it('counts the edge above the very first block', () => {
    expect(blockAt(3, placed, { pinned: null, atTop: 4 })).toBe(4);
    expect(blockAt(120, placed, { pinned: null, atTop: 4 })).toBe(5);
  });

  it('is nothing above a block that starts lower down, or below the last', () => {
    expect(blockAt(3, placed, { pinned: null, atTop: null })).toBeNull();
    expect(blockAt(155, placed, { pinned: null, atTop: null })).toBeNull();
  });
});
