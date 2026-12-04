import { describe, expect, it } from 'vitest';
import { refusedInsideRun } from './insideRun';

describe('refusedInsideRun', () => {
  it('refuses the token and org commands in a run’s shell', () => {
    for (const env of [{ OVERCLI_PERM_CONV: 'c1' }, { OVERCLI_PERM_TOKEN: 't' }]) {
      expect(refusedInsideRun('tokens', env)).toContain('inside a run');
      expect(refusedInsideRun('org', env)).toContain('inside a run');
    }
  });

  it('leaves them to a person’s shell, and every other command to a run', () => {
    expect(refusedInsideRun('tokens', {})).toBeNull();
    expect(refusedInsideRun('org', {})).toBeNull();
    for (const command of ['run', 'serve', 'mcp', 'workers', 'projects', 'help', 'version']) {
      expect(refusedInsideRun(command, { OVERCLI_PERM_CONV: 'c1' })).toBeNull();
    }
  });
});
