import { describe, expect, it } from 'vitest';
import { isLaunchableFile } from './externalOpen';

describe('isLaunchableFile', () => {
  it('allows plain data and documents', () => {
    expect(isLaunchableFile('/tmp/acme/dataset.sql', 0o644)).toBe(false);
    expect(isLaunchableFile('/tmp/acme/report.PDF', 0o600)).toBe(false);
  });

  it('refuses scripts, apps and installers by extension', () => {
    expect(isLaunchableFile('/tmp/acme/run.command', 0o644)).toBe(true);
    expect(isLaunchableFile('/tmp/acme/setup.PKG', 0o644)).toBe(true);
    expect(isLaunchableFile('/tmp/acme/go.sh', 0o644)).toBe(true);
  });

  it('refuses anything with an execute bit', () => {
    expect(isLaunchableFile('/tmp/acme/notes.txt', 0o755)).toBe(true);
    expect(isLaunchableFile('/tmp/acme/notes', 0o744)).toBe(true);
  });
});
