import { describe, expect, it } from 'vitest';
import { CONSOLE_JS } from '../../cli/consoleAssets';
import { PORTRAITS, PORTRAIT_TINTS, portraitLink, portraitPreview, portraitTint, slackIcon } from './avatars';

describe('portrait colours', () => {
  it('gives every portrait its own valid colour, and no extras', () => {
    const ids = PORTRAITS.map((p) => p.id).sort();
    expect(Object.keys(PORTRAIT_TINTS).sort()).toEqual(ids);
    for (const tint of Object.values(PORTRAIT_TINTS)) expect(tint).toMatch(/^#[0-9a-f]{6}$/);
    expect(new Set(Object.values(PORTRAIT_TINTS)).size).toBe(ids.length);
  });

  it('finds a portrait\'s colour from either size of its link, and nothing for other pictures', () => {
    expect(portraitTint(portraitLink('yellow-polo'))).toBe(PORTRAIT_TINTS['yellow-polo']);
    expect(portraitTint(portraitPreview('yellow-polo'))).toBe(PORTRAIT_TINTS['yellow-polo']);
    expect(portraitTint('https://api.dicebear.com/11.x/bottts/png?seed=x')).toBeUndefined();
    expect(portraitTint(undefined)).toBeUndefined();
  });

  it('sends a portrait to Slack as its face-cropped copy on its colour, and nothing else changes', () => {
    expect(slackIcon(portraitLink('white-beard'))).toBe(
      'https://cdn.jsdelivr.net/gh/overcodelions/overcli-avatars@v4/dist/slack/white-beard.png',
    );
    expect(slackIcon('https://img.acme.example/me.png')).toBe('https://img.acme.example/me.png');
  });

  it('puts the same table in the console, so a face looks the same in both', () => {
    expect(CONSOLE_JS).toContain(JSON.stringify(PORTRAIT_TINTS));
  });
});
