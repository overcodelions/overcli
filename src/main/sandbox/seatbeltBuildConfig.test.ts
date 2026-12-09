import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOME_BUILD_CONFIG, buildSeatbeltProfile, sandboxRootsFor } from './seatbeltProfile';

describe('build-tool config under home', () => {
  it('stays denied when the user grants its folder to a flow', () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-home-')));
    const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-wt-')));
    const roots = sandboxRootsFor({
      backend: 'claude',
      cwd: wt,
      home,
      extraWritable: [path.join(home, '.gradle'), path.join(home, '.m2')],
      gitCommonDirFor: () => null,
    });
    expect(roots.writable).toContain(path.join(home, '.gradle'));
    for (const rel of HOME_BUILD_CONFIG) expect(roots.denied).toContain(path.join(home, rel));
    // Denials come after the grants, so they win.
    const sb = buildSeatbeltProfile(roots);
    expect(sb.lastIndexOf(path.join(home, '.gradle/init.d'))).toBeGreaterThan(sb.indexOf(`"${path.join(home, '.gradle')}"`));
  });
});
