import { afterEach, describe, expect, it } from 'vitest';
import { clearDiskBaselines, diskMovedUnder, readDiskBaseline, setDiskBaseline } from './fileBuffers';

afterEach(() => clearDiskBaselines());

describe('disk baselines', () => {
  it('flags a disk version that differs from the one the edits started from', () => {
    setDiskBaseline('acme/query.sql', 'SELECT CONCAT(a, b);');
    expect(diskMovedUnder(readDiskBaseline('acme/query.sql'), 'SELECT CONVERT(a USING utf8mb4);')).toBe(true);
  });

  it('stays quiet when disk still matches the baseline', () => {
    setDiskBaseline('acme/query.sql', 'SELECT 1;');
    expect(diskMovedUnder(readDiskBaseline('acme/query.sql'), 'SELECT 1;')).toBe(false);
  });

  it('stays quiet with no baseline to compare against', () => {
    expect(diskMovedUnder(readDiskBaseline('acme/never-loaded.sql'), 'anything')).toBe(false);
  });

  it('moves the baseline when the user keeps their version', () => {
    setDiskBaseline('acme/query.sql', 'v1');
    setDiskBaseline('acme/query.sql', 'v2');
    expect(diskMovedUnder(readDiskBaseline('acme/query.sql'), 'v2')).toBe(false);
  });
});
