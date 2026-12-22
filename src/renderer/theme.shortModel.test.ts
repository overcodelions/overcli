import { describe, expect, it } from 'vitest';
import { shortModel } from './theme';

describe('shortModel', () => {
  it.each([
    ['claude-opus-5-6', 'opus 5.6'],
    ['claude-opus-5', 'opus 5'],
    ['claude-haiku-4-5-20251001', 'haiku 4.5 20251001'],
    ['claude-sonnet-4-20250514', 'sonnet 4 20250514'],
    ['gpt-6.2-sol', 'gpt 6.2 sol'],
    ['llama-3-8b', 'llama 3 8b'],
    ['', ''],
  ])('%s → %s', (id, label) => expect(shortModel(id)).toBe(label));
});
