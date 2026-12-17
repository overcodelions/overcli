import { describe, expect, it } from 'vitest';
import { reposNamed, runWords, stepNeedsRepos } from './reposNeeded';

describe('reposNamed', () => {
  const names = ['shop', 'shop-api', 'shop-api-docs', 'web'];
  it('takes whole names, whatever their case, and not one inside another', () => {
    expect(reposNamed('Change shop-api/src/a.ts and `Web`.', names)).toEqual(['shop-api', 'web']);
    expect(reposNamed('shop-api-docs only', names)).toEqual(['shop-api-docs']);
    expect(reposNamed('the webhook', names)).toEqual([]);
  });
  it('does not take the owner in an address for a repo, but takes a path inside one', () => {
    expect(reposNamed('https://host.example/shop/shop-api/pull-requests/4', names)).toEqual(['shop-api']);
    expect(reposNamed('shop/src/main.ts', names)).toEqual(['shop']);
  });
});

describe('stepNeedsRepos', () => {
  it('is for steps that can edit or run something', () => {
    expect(stepNeedsRepos({ tools: ['Read', 'Grep', 'Bash(git -C web log:*)', 'Bash(rg:*)'] })).toBe(false);
    expect(stepNeedsRepos({ tools: ['Read', 'Edit'] })).toBe(true);
    expect(stepNeedsRepos({ tools: ['Read', 'Bash(npm test:*)'] })).toBe(true);
    expect(stepNeedsRepos({ tools: ['Bash'] })).toBe(true);
    expect(stepNeedsRepos({ tools: [] })).toBe(true);
  });
});

it('reads the request and what steps wrote, not diffs', () => {
  const words = runWords({ userPrompt: 'ask', artifacts: { 'plan.md': { kind: 'markdown', body: 'plan' }, diff: { kind: 'diff', body: 'changed' } } as never });
  expect(words).toBe('ask\nplan');
});
