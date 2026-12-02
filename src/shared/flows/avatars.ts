// Pictures to give a worker, from DiceBear's public avatar service: PNGs at
// a stable https link, which is what Slack needs for a message's icon (it
// fetches the image itself, so a server on someone's laptop can't host one).
// Each is drawn from a random seed, so no worker's name leaves the server.

/// The kinds of drawn picture, each style public domain (CC0 on DiceBear's
/// licence page), so no credit is owed wherever a picture ends up. Styles under
/// CC BY or an artist's own terms stay out, and so do those too faint to read
/// on a dark tile. Black-and-white ones (Notionists, Lorelei) are left out too,
/// by choice: they look wrong beside the colour ones.
export const DRAWN_GROUPS = [
  { id: 'people', label: 'People', styles: ['open-peeps', 'cutouts'], words: ['people', 'person', 'human', 'face', 'colleague', 'woman', 'man'] },
  { id: 'robots', label: 'Robots', styles: ['voxel-bot', 'pixelbot'], words: ['robot', 'robots', 'bot', 'bots', 'ai', 'android', 'machine'] },
  { id: 'pixel', label: 'Pixel & voxel', styles: ['pixel-art', 'voxel-art'], words: ['pixel', 'voxel', 'retro', '8bit', 'game', 'minecraft'] },
  { id: 'playful', label: 'Playful', styles: ['moods', 'marbles', 'critters', 'clay', 'sprouts', 'thumbs', 'gaze', 'cameo'], words: ['playful', 'fun', 'cute', 'monster', 'creature', 'plant', 'mascot', 'character'] },
  { id: 'abstract', label: 'Abstract', styles: ['patchwork', 'planets', 'weave', 'landscape', 'constellation'], words: ['abstract', 'pattern', 'art', 'shape', 'planet', 'space', 'stars', 'nature', 'geometric'] },
] as const;

export const AVATAR_STYLES: readonly string[] = DRAWN_GROUPS.flatMap((g) => g.styles);

/// Initials, and the pictures saved before the styles above moved on.
const AVATAR_BASE = 'https://api.dicebear.com/9.x';
/// Pinned: a newer version could draw the same seed differently. These styles
/// aren't all in 9.x.
const DRAWN_BASE = 'https://api.dicebear.com/11.x';

export function avatarLink(style: string, seed: string): string {
  return `${DRAWN_BASE}/${style}/png?seed=${encodeURIComponent(seed)}&size=256`;
}

// Portraits: stylised 3D faces on see-through backgrounds, from overcli's own
// public repo (github.com/overcodelions/overcli-avatars, CC0), served by
// jsDelivr at a tag so a link never changes. Each is a 512px PNG for Slack
// and the big faces, and a 128px WebP for the small ones. The app draws a
// worker's own colour behind it.
/// New links use the newest tag. Links saved under an older one keep working:
/// a tag never changes, and `portraitOf` and the desktop accept any `@vN`.
const PORTRAIT_BASE = 'https://cdn.jsdelivr.net/gh/overcodelions/overcli-avatars@v5/dist';

export const PORTRAIT_GROUPS = [
  { id: 'people', label: 'People' },
  { id: 'cyberpunk', label: 'Cyberpunk' },
  { id: 'aliens', label: 'Aliens' },
] as const;

export type PortraitGroup = (typeof PORTRAIT_GROUPS)[number]['id'];

/// Named for what they wear and how their hair is, never for who they look
/// like. `look` is what the hiring drafter reads to give a persona a face
/// that fits the name it chose: who it reads as, an age, the style.
export const PORTRAITS: ReadonlyArray<{ id: string; label: string; group: PortraitGroup; look: string }> = (
  [
    ['black-glasses', 'people', 'man, 20s, short swept black hair, black rectangular glasses, white tee'],
    ['blue-oxford', 'people', 'man, 50s, salt-and-pepper hair, black glasses, light blue shirt'],
    ['burnt-orange-sweater', 'people', 'man, 20s, short twists, small earring, burnt-orange sweater'],
    ['coral-blouse', 'people', 'woman, 30s, big natural curls, hoop earrings, coral blouse'],
    ['denim-jacket', 'people', 'woman, 20s, long dark wavy ponytail, denim jacket'],
    ['forest-green', 'people', 'man, 30s, long dark hair tied back, forest-green tee'],
    ['ginger-beard', 'people', 'man, 30s, ginger hair and full beard, charcoal hoodie'],
    ['grey-quarter-zip', 'people', 'man, 40s, short dark hair, trimmed beard, grey quarter-zip'],
    ['lavender-knit', 'people', 'woman, 30s, dark hair in a loose bun, lavender knit'],
    ['pink-hair', 'people', 'woman, 20s, wavy pink bob, black turtleneck'],
    ['red-glasses', 'people', 'woman, 60s, short white curls, red glasses, plum top'],
    ['rose-headscarf', 'people', 'woman, 30s, dusty-rose headscarf'],
    ['sage-top', 'people', 'woman, 40s, shoulder-length blonde hair, sage top'],
    ['white-moustache', 'people', 'man, 60s, bald, white moustache, tortoiseshell glasses'],
    ['yellow-polo', 'people', 'man, 20s, curly brown hair, freckles, yellow polo'],
    // Added in v2.
    ['silver-streak-bob', 'people', 'woman, 50s, silver-streaked bob, black glasses, mustard cardigan'],
    ['side-braid', 'people', 'woman, 20s, long dark side braid, rust blouse'],
    ['white-beard', 'people', 'man, 60s, bald, white beard, round glasses, grey shirt'],
    ['neat-locs', 'people', 'man, 20s, short locs, beard, navy polo'],
    ['silver-pixie', 'people', 'woman, 40s, curly silver-streaked pixie cut, green blazer'],
    ['curly-grey-beard', 'people', 'man, 50s, curly grey hair, grey beard, green quarter-zip'],
    ['sleek-bob-glasses', 'people', 'woman, 30s, sleek black bob, gold glasses, teal top'],
    ['rust-sweater', 'people', 'man, 30s, side-parted black hair, rust sweater'],
    ['sandy-undercut', 'people', 'androgynous person, 30s, sandy undercut, round glasses, slate shirt; suits a name that could be anyone'],
    ['blue-blazer', 'people', 'woman, 30s, voluminous curls, blue blazer'],
    // Added in v5.
    ['cobalt-top', 'people', 'person, 20s, short curly hair, cobalt top'],
    ['coral-cardigan', 'people', 'woman, 60s, short silver hair, pearl earrings, coral cardigan'],
    ['pine-sweater', 'people', 'woman, 30s, black bob, small hoops, dark green sweater'],
    ['mustard-shirt', 'people', 'man, 50s, salt-and-pepper hair, glasses, grey beard, mustard shirt'],
    ['ginger-hoodie', 'people', 'man, 30s, ginger hair and beard, charcoal hoodie'],
    ['chambray-shirt', 'people', 'man, 20s, dark curly hair, trimmed beard, chambray shirt'],
    ['marigold-blouse', 'people', 'woman, 30s, braided updo, gold earrings, marigold blouse'],
    ['terracotta-tee', 'people', 'man, 30s, long dark hair tied back, terracotta tee'],
    ['lilac-sweatshirt', 'people', 'person, 30s, short platinum hair, round glasses, lilac sweatshirt; suits a name that could be anyone'],
    ['auburn-curls', 'people', 'woman, 30s, big auburn curls, denim shirt'],
    ['olive-shirt-glasses', 'people', 'man, 20s, short black hair, glasses, olive shirt'],
    ['burgundy-sweater', 'people', 'man, 60s, bald, white beard, burgundy sweater'],
    ['teal-crewneck', 'people', 'woman, 40s, shoulder-length dark hair, teal sweater'],
    ['grey-crop', 'people', 'woman, 50s, short grey hair, glasses, green sweater'],
    ['royal-blue-sweater', 'people', 'man, 20s, short fade, trimmed beard, royal-blue sweater'],
    ['plum-shirt', 'people', 'woman, 50s, blonde waves, glasses, plum shirt'],
    ['silver-topknot', 'people', 'man, 60s, grey hair in a topknot, glasses, beard, chambray shirt'],
    ['maroon-blazer', 'people', 'man, 30s, blonde undercut, stubble, maroon blazer'],
    ['blue-streak', 'people', 'woman, 20s, black shaggy hair with a blue streak, leather jacket'],
    ['emerald-blouse', 'people', 'woman, 50s, silver waves, emerald blouse'],
    ['charcoal-overshirt', 'people', 'man, 40s, grey curls, goatee, charcoal overshirt'],
    ['paint-flecked-jacket', 'people', 'woman, 20s, big curly hair, hoop earrings, paint-flecked ochre jacket'],
    ['teal-work-jacket', 'people', 'person, 20s, dark hair with a violet streak, glasses, teal work jacket; suits a name that could be anyone'],
    ['blue-accents', 'cyberpunk', 'man, cyberpunk, messy black hair, earpiece, black jacket with blue trim'],
    ['magenta-streak', 'cyberpunk', 'woman, cyberpunk, dark undercut with a magenta streak'],
    ['silver-violet', 'cyberpunk', 'woman, cyberpunk, silver-violet bob'],
    // Added in v5.
    ['violet-bodysuit', 'cyberpunk', 'woman, cyberpunk, short twists with violet tips, violet suit with teal trim'],
    ['clear-frames', 'cyberpunk', 'man, cyberpunk, silver hair, clear glasses, black jacket with teal trim'],
    ['pink-streak-jacket', 'cyberpunk', 'woman, cyberpunk, dark hair with a pink streak, black tech jacket'],
    ['lavender-alien', 'aliens', 'friendly lavender alien with fin ears, no gender'],
    ['mint-alien', 'aliens', 'friendly mint-green alien with antennae, no gender'],
    // Added in v5.
    ['teal-glow-alien', 'aliens', 'friendly teal alien with glowing tendrils, no gender'],
    ['amber-horned-alien', 'aliens', 'friendly amber alien with small horns, no gender'],
    ['violet-antenna-alien', 'aliens', 'friendly lavender alien with antennae, no gender'],
  ] as const
).map(([id, group, look]) => ({ id, label: id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, ' '), group, look }));

/// A portrait id as the drafter wrote it, if it names one.
export function knownPortrait(raw: unknown): string | undefined {
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return PORTRAITS.some((p) => p.id === id) ? id : undefined;
}

/// The saved link: a PNG, which Slack can use as a message's icon.
export function portraitLink(id: string): string {
  return `${PORTRAIT_BASE}/512/${id}.png`;
}

/// The same face, small, for a grid or a roster row.
export function portraitPreview(id: string): string {
  return `${PORTRAIT_BASE}/128/${id}.webp`;
}

const PORTRAIT_LINK = /^https:\/\/cdn\.jsdelivr\.net\/gh\/overcodelions\/overcli-avatars@v\d+\/dist\/512\/([a-z0-9-]+)\.png$/;

/// The portrait a saved link is, or null for any other picture.
export function portraitOf(url: string | undefined): string | null {
  const id = url ? PORTRAIT_LINK.exec(url)?.[1] : undefined;
  return id && PORTRAITS.some((p) => p.id === id) ? id : null;
}

/// The colour each portrait sits on, everywhere it's shown (the desktop, the
/// console, its picker): generated from the portraits themselves by
/// scripts/portrait-tints.py (`npm run portraits:tints`), so a new portrait
/// gets one by running it. avatars.tints.test fails if one is missing.
export { PORTRAIT_TINTS } from './portraitTints';
import { PORTRAIT_TINTS } from './portraitTints';

const PORTRAIT_ANY_SIZE = /\/overcli-avatars@v\d+\/dist\/(?:128|512)\/([a-z0-9-]+)\.(?:png|webp)$/;

/// The colour a picture sits on when it's one of the portraits (either size),
/// or undefined for any other picture: those sit on their worker's colour.
export function portraitTint(url: string | undefined): string | undefined {
  const id = url ? PORTRAIT_ANY_SIZE.exec(url)?.[1] : undefined;
  return id ? PORTRAIT_TINTS[id] : undefined;
}

/// Every portrait, for the picker: the saved PNG, its small preview, and its
/// group, which the picker labels.
export function portraitChoices(): Array<DrawnChoice & { group: PortraitGroup }> {
  return PORTRAITS.map((p) => ({ style: p.label, url: portraitLink(p.id), preview: portraitPreview(p.id), group: p.group }));
}

/// A new worker's picture until someone picks another: one of the portraits.
/// The seed is random, so hires spread across them and no name leaves the
/// server.
export function defaultWorkerPicture(seed: string): string {
  let x = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    x ^= seed.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return portraitLink(PORTRAITS[(x >>> 0) % PORTRAITS.length].id);
}

/// The dark tile a drawn picture sits on in Slack, close to the console's own.
export const SLACK_ICON_BACKGROUND = '1f2430';

/// Slack's own copy of each portrait: cropped to the face, since Slack shows
/// an icon small, and on its colour, since Slack can't draw one behind a
/// see-through picture. Made by scripts/portrait-tints.py (`--slack`) into the
/// avatars repo's dist/slack, and served from the tag that first has them.
const SLACK_PORTRAIT_BASE = 'https://cdn.jsdelivr.net/gh/overcodelions/overcli-avatars@v5/dist/slack';

/// A picture as Slack should fetch it: Slack shows a see-through picture on
/// white, so a portrait goes as its Slack copy and a DiceBear one is asked
/// for on the dark tile. One that already has a colour (initials), or comes
/// from anywhere else, stays as it is.
/// Done when posting, so what's saved and shown in the console doesn't change.
export function slackIcon(url: string): string {
  const portrait = portraitOf(url);
  if (portrait) return `${SLACK_PORTRAIT_BASE}/${portrait}.png`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.origin !== new URL(AVATAR_BASE).origin || u.searchParams.has('backgroundColor')) return url;
  u.searchParams.set('backgroundColor', SLACK_ICON_BACKGROUND);
  return u.toString();
}

export interface DrawnChoice {
  style: string;
  /// The PNG that gets saved, for Slack.
  url: string;
  /// The same picture as an SVG, to show in the picker: DiceBear limits how
  /// many PNGs it draws at once, and a grid of them comes back partly broken.
  preview: string;
}

function drawn(styles: readonly string[], perStyle: number, randomSeed: () => string): DrawnChoice[] {
  return styles.flatMap((style) =>
    Array.from({ length: perStyle }, () => {
      const seed = randomSeed();
      return { style, url: avatarLink(style, seed), preview: `${DRAWN_BASE}/${style}/svg?seed=${encodeURIComponent(seed)}` };
    }),
  );
}

/// A fresh batch: every style, or about thirty from one kind. An unknown kind
/// is every style.
export function avatarChoices(randomSeed: () => string, group?: string): DrawnChoice[] {
  const g = DRAWN_GROUPS.find((x) => x.id === group);
  return g ? drawn(g.styles, Math.ceil(30 / g.styles.length), randomSeed) : drawn(AVATAR_STYLES, 2, randomSeed);
}

/// Drawn pictures have no names to search, being drawn from a seed. What can
/// be searched is their kind and style: "robot" finds the robots, "cutouts"
/// that style. Nothing that fits: none.
export function drawnForSearch(query: string, randomSeed: () => string): DrawnChoice[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const style = AVATAR_STYLES.find((x) => x === q.replace(/\s+/g, '-'));
  if (style) return drawn([style], 12, randomSeed);
  const words = q.split(/\s+/);
  const g = DRAWN_GROUPS.find((x) => x.id === q || x.label.toLowerCase() === q || words.some((w) => (x.words as readonly string[]).includes(w)));
  return g ? drawn(g.styles, Math.ceil(12 / g.styles.length), randomSeed) : [];
}

// Microsoft's Fluent Emoji, in 3D: about 1,600 polished pictures (people by
// role, animals, things) as 256px PNGs, MIT licensed, served from the repo
// at a fixed commit so a link never moves. Searched by name.
const FLUENT_BASE = 'https://raw.githubusercontent.com/microsoft/fluentui-emoji/1ffb34c752ecf5d402f04cfb4b392c77f57c54bc/assets';

export function fluentLink(name: string, rest: string): string {
  return `${FLUENT_BASE}/${encodeURIComponent(name)}/${rest.split('/').map(encodeURIComponent).join('/')}`;
}

/// What the picker shows before anyone searches: faces that read as a
/// colleague, the tools of a technical job, then a mascot.
export const PICKS = [
  'Woman technologist', 'Man technologist', 'Technologist', 'Detective', 'Scientist', 'Woman scientist', 'Office worker', 'Woman office worker',
  'Teacher', 'Judge', 'Artist', 'Ninja', 'Astronaut', 'Mechanic', 'Cook', 'Health worker', 'Student', 'Pilot', 'Construction worker', 'Guard',
  // Technical work: code, data, testing, security, ops.
  'Robot', 'Laptop', 'Desktop computer', 'Keyboard', 'Gear', 'Mechanical arm', 'Satellite antenna', 'Satellite', 'Electric plug', 'Battery',
  'Magnifying glass tilted right', 'Bug', 'Test tube', 'Microscope', 'Telescope', 'Shield', 'Locked with key', 'Bar chart', 'Chart increasing', 'Puzzle piece',
  'Owl', 'Fox', 'Cat face', 'Lion', 'Unicorn', 'Bear', 'Panda', 'Koala', 'Tiger face', 'Penguin', 'Octopus', 'Dog face', 'Rabbit face',
  'Frog', 'Monkey face', 'Wolf', 'Alien', 'Ghost', 'Rocket', 'Crystal ball', 'Light bulb', 'Brain',
];

/// The skin tones Fluent draws its people in, besides the default yellow.
export const PICTURE_TONES = ['Light', 'Medium-Light', 'Medium', 'Medium-Dark', 'Dark'] as const;
export type PictureTone = (typeof PICTURE_TONES)[number];

type FluentIndex = ReadonlyArray<readonly [string, string, 1?]>;

/// A picture's path in a tone, for one that comes in tones.
function inTone(rest: string, toned: boolean, tone?: PictureTone): string {
  return toned && tone ? rest.replace('Default/', `${tone}/`).replace(/_default\.png$/, `_${tone.toLowerCase()}.png`) : rest;
}

/// Words people search for that no Fluent picture is named after: the
/// pictures that stand for them, shown first.
export const ALSO = new Map<string, string[]>([
  ['server', ['Desktop computer', 'Satellite antenna', 'Card file box', 'Electric plug']],
  ['servers', ['Desktop computer', 'Satellite antenna', 'Card file box', 'Electric plug']],
  ['database', ['Card file box', 'Floppy disk', 'Computer disk', 'File cabinet']],
  ['db', ['Card file box', 'Floppy disk', 'Computer disk', 'File cabinet']],
  ['data', ['Bar chart', 'Chart increasing', 'Card file box', 'Abacus']],
  ['analyst', ['Bar chart', 'Chart increasing', 'Abacus', 'Magnifying glass tilted right']],
  ['analytics', ['Bar chart', 'Chart increasing', 'Abacus']],
  ['code', ['Technologist', 'Laptop', 'Keyboard', 'Desktop computer']],
  ['coder', ['Technologist', 'Laptop', 'Keyboard']],
  ['developer', ['Technologist', 'Laptop', 'Keyboard', 'Hammer and wrench']],
  ['dev', ['Technologist', 'Laptop', 'Keyboard']],
  ['engineer', ['Technologist', 'Mechanic', 'Gear', 'Hammer and wrench']],
  ['computer', ['Laptop', 'Desktop computer', 'Keyboard']],
  ['ai', ['Robot', 'Brain', 'Mechanical arm', 'Crystal ball']],
  ['bot', ['Robot', 'Mechanical arm']],
  ['qa', ['Bug', 'Test tube', 'Magnifying glass tilted right', 'Microscope']],
  ['test', ['Test tube', 'Bug', 'Microscope']],
  ['tester', ['Test tube', 'Bug', 'Magnifying glass tilted right']],
  ['security', ['Shield', 'Locked with key', 'Key', 'Guard']],
  ['ops', ['Gear', 'Satellite antenna', 'Hammer and wrench', 'Electric plug']],
  ['devops', ['Gear', 'Satellite antenna', 'Hammer and wrench']],
  ['infra', ['Satellite antenna', 'Gear', 'Electric plug', 'Desktop computer']],
  ['cloud', ['Cloud', 'Satellite', 'Satellite antenna']],
  ['network', ['Satellite antenna', 'Antenna bars', 'Globe with meridians']],
  ['support', ['Office worker', 'Telephone receiver', 'Speech balloon']],
  ['research', ['Microscope', 'Telescope', 'Magnifying glass tilted right', 'Scientist']],
  ['docs', ['Spiral notepad', 'Clipboard', 'Books']],
  ['writer', ['Spiral notepad', 'Writing hand', 'Fountain pen']],
]);

/// Fluent pictures whose name has every word searched for: the whole name
/// first, then names starting with it, then a word starting with it, and
/// shorter names before longer. No search: the picks. People in `tone`.
export function searchPictures(index: FluentIndex, query: string, limit = 48, tone?: PictureTone): Array<{ name: string; url: string }> {
  const q = query.trim().toLowerCase();
  const byName = new Map(index.map(([n, rest, toned]) => [n, inTone(rest, !!toned, tone)]));
  if (!q) return PICKS.flatMap((n) => (byName.has(n) ? [{ name: n, url: fluentLink(n, byName.get(n)!) }] : []));
  const words = q.split(/\s+/).filter(Boolean);
  const rank = (name: string): number => {
    const n = name.toLowerCase();
    if (n === q) return 0;
    if (n.startsWith(q)) return 1;
    return n.split(/[\s:-]+/).some((w) => w.startsWith(words[0])) ? 2 : 3;
  };
  const also = (ALSO.get(q) ?? []).filter((n) => byName.has(n));
  const found = index
    .filter(([n]) => !also.includes(n) && words.every((w) => n.toLowerCase().includes(w)))
    .map(([n, rest, toned]) => ({ n, rest: inTone(rest, !!toned, tone), r: rank(n) }))
    .sort((a, b) => a.r - b.r || a.n.length - b.n.length || a.n.localeCompare(b.n))
    .map(({ n, rest }) => ({ name: n, url: fluentLink(n, rest) }));
  return [...also.map((n) => ({ name: n, url: fluentLink(n, byName.get(n)!) })), ...found].slice(0, limit);
}

/// What a worker or team posts under in Slack when nobody picked a picture:
/// its initials on the colour the console draws them on, so each is told
/// apart at a glance. Only the initials leave the server.
export function initialsPicture(id: string, name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  return `${AVATAR_BASE}/initials/png?seed=${encodeURIComponent(letters)}&backgroundColor=${hslHex(hue(id + name), 0.42, 0.4)}&textColor=ffffff&size=256`;
}

// The console's colour for an id and name (FNV-1a, so ids a few characters
// apart still land far apart), as hex.
function hue(s: string): number {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) {
    x ^= s.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return (x >>> 0) % 360;
}

function hslHex(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
  };
  return `${f(0)}${f(8)}${f(4)}`;
}
