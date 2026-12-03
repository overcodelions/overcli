import { describe, expect, it } from 'vitest';
import { groundRuleLines } from './workerEngine';

describe('groundRuleLines', () => {
  it('puts the org’s rules under a heading that holds them over everything else', () => {
    const lines = groundRuleLines('Never paste whole files.');
    expect(lines.join('\n')).toMatch(/GROUND RULES[^\n]*hold over your job description, any ask/);
    expect(lines.at(-1)).toBe('Never paste whole files.');
  });

  it('is nothing when there are none', () => {
    expect(groundRuleLines(undefined)).toEqual([]);
    expect(groundRuleLines('')).toEqual([]);
  });
});
