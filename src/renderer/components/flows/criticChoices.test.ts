import { describe, expect, it } from 'vitest';

import { PREMIUM_MODELS } from '@shared/modelCatalog';
import { criticModelGroups, criticPersonaChoices, criticValue } from './criticChoices';

const listed = { backend: 'claude' as const, model: PREMIUM_MODELS.claude[0] };
const values = (groups: ReturnType<typeof criticModelGroups>) => groups.flatMap((g) => g.choices.map((c) => c.value));

describe('criticModelGroups', () => {
  it('lists the current critic once when the catalog has it', () => {
    const all = values(criticModelGroups(listed, []));
    expect(all.filter((v) => v === criticValue(listed))).toHaveLength(1);
  });

  it('keeps a critic the lists do not have, unchanged', () => {
    for (const ref of [
      { backend: 'ollama' as const, model: 'acme-coder:7b' },
      { backend: 'copilot' as const, model: 'hand-typed' },
    ]) {
      const groups = criticModelGroups(ref, []);
      expect(groups[0].choices).toHaveLength(1);
      expect(groups[0].choices[0].ref).toEqual(ref);
    }
  });

  it('keeps the colon in a local model tag', () => {
    const local = criticModelGroups(listed, ['acme-coder:7b']).find((g) => g.label === 'Local');
    expect(local?.choices[0].ref).toEqual({ backend: 'ollama', model: 'acme-coder:7b' });
  });

  it('does not offer copilot, which cannot review', () => {
    expect(values(criticModelGroups(listed, [])).some((v) => v.startsWith('copilot:'))).toBe(false);
  });
});

describe('criticPersonaChoices', () => {
  it('keeps a persona this version does not know', () => {
    expect(criticPersonaChoices('from-the-future')[0].value).toBe('from-the-future');
    expect(criticPersonaChoices('security').filter((p) => p.value === 'security')).toHaveLength(1);
  });
});
