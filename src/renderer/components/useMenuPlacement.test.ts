import { describe, expect, it } from 'vitest';
import { placeMenu } from './useMenuPlacement';

const pane = { top: 40, bottom: 900 };

describe('placeMenu', () => {
  it('opens above when the menu fits there', () => {
    expect(placeMenu({ top: 700, bottom: 724 }, pane, 300, 900).side).toBe('above');
  });

  it('opens below when it would run off the top and there is more room below', () => {
    const p = placeMenu({ top: 300, bottom: 324 }, pane, 400, 900);
    expect(p).toEqual({ side: 'below', maxHeight: 540 });
  });

  it('stays inside the pane when neither side fits the menu', () => {
    const p = placeMenu({ top: 500, bottom: 524 }, pane, 2000, 900);
    expect(p).toEqual({ side: 'above', maxHeight: 448 });
  });
});
