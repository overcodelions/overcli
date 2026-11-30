import { describe, expect, it } from 'vitest';
import { clipForReport } from './orgService';

describe('run report clipping', () => {
  it('shows a pull request description whole up to 20000 characters, and others up to 4000', () => {
    const long = 'x'.repeat(15_000);
    expect(clipForReport('pull-request.md', long)).toEqual({ text: long });
    expect(clipForReport('plan.md', long)).toEqual({ text: `${'x'.repeat(4000)}\n…`, clipped: true, chars: 15_000 });
    expect(clipForReport('pull-request.md', 'y'.repeat(20_001))).toMatchObject({ clipped: true, chars: 20_001 });
    expect(clipForReport('review.md', 'short')).toEqual({ text: 'short' });
  });
});
