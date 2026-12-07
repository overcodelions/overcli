import { describe, expect, it } from 'vitest';
import { slimDecision } from './permissionDecision';

describe('slimDecision', () => {
  it('drops an echoed input so a large write stays under the MCP output cap', () => {
    const input = { pageId: '1', body: 'x'.repeat(500_000) };
    const out = slimDecision({ behavior: 'allow', updatedInput: { ...input } }, input);
    expect(out).toEqual({ behavior: 'allow' });
    expect(JSON.stringify(out).length).toBeLessThan(100);
  });

  it('keeps an input the approver actually changed', () => {
    const d = { behavior: 'allow' as const, updatedInput: { command: 'ls -la' } };
    expect(slimDecision(d, { command: 'ls' })).toBe(d);
  });

  it('passes denials through untouched', () => {
    const d = { behavior: 'deny' as const, message: 'no' };
    expect(slimDecision(d, {})).toBe(d);
  });
});
