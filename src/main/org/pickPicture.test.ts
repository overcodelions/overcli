import { describe, expect, it } from 'vitest';
import { PORTRAITS, portraitLink } from '../../shared/flows/avatars';
import { pickPicture, type PictureAsk } from './pickPicture';

const lena = { name: 'Lena', tagline: 'answers questions from company data', job: 'Answers questions from company data with the query behind each number.' };

describe('picking a worker’s portrait', () => {
  it('shows the model every portrait by its look, with the name and job, and takes the one it picks', async () => {
    let asked = '';
    const ask: PictureAsk = async (_system, message) => ((asked = message), '{"pick": "coral-blouse"}');
    expect(await pickPicture(ask, lena)).toBe(portraitLink('coral-blouse'));
    expect(asked).toContain('The worker: Lena — answers questions from company data');
    expect(asked).toContain('- coral-blouse: woman, 30s');
    expect(asked.match(/^- /gm)).toHaveLength(PORTRAITS.length);
  });

  it('leaves out the faces already taken, its own included, while others remain', async () => {
    let asked = '';
    const ask: PictureAsk = async (_s, message) => ((asked = message), '{"pick": "sage-top"}');
    const taken = [portraitLink('coral-blouse'), portraitLink('pink-hair')];
    expect(await pickPicture(ask, lena, taken)).toBe(portraitLink('sage-top'));
    expect(asked).not.toContain('coral-blouse');
    expect(asked).not.toContain('pink-hair');
    // A taken face named anyway is not given out.
    expect(await pickPicture(async () => '{"pick": "pink-hair"}', lena, taken)).toBeNull();
  });

  it('offers them all again once every one is taken', async () => {
    const taken = PORTRAITS.map((p) => portraitLink(p.id));
    expect(await pickPicture(async () => '{"pick": "red-glasses"}', lena, taken)).toBe(portraitLink('red-glasses'));
  });

  it('gives nothing when the model names no portrait on the list', async () => {
    expect(await pickPicture(async () => '{"pick": "woman technologist"}', lena)).toBeNull();
    expect(await pickPicture(async () => 'not json', lena)).toBeNull();
    expect(await pickPicture(async () => null, lena)).toBeNull();
  });
});
