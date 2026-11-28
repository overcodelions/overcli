// "Pick one for me": a portrait for a worker, picked in one short model turn
// from the portraits' descriptions (avatars.ts). The name decides who the face
// reads as, the job its age and style. Nothing here is shown a picture: each
// portrait's `look` says what it is.

import { PORTRAITS, knownPortrait, portraitLink } from '../../shared/flows/avatars';

/// One model turn: system prompt and message in, its text out (null: none).
export type PictureAsk = (system: string, message: string) => Promise<string | null>;

const PICK_SYSTEM = [
  'You choose a face for an AI worker at a company, from a list of 3D cartoon portraits, each with an id and a',
  'short description of who it shows. Match the worker\'s name first: a name people read as a woman gets a woman,',
  'one read as a man gets a man; when the name could be either, pick whichever suits. Then let the job and the',
  'line under its name guide age and style. A playful, robotic or otherworldly persona may take a cyberpunk or alien face.',
  'Answer with JSON only, no prose and no code fence: {"pick": "<portrait id>"}',
].join('\n');

function json(text: string | null): Record<string, unknown> | null {
  const m = text ? /\{[\s\S]*\}/.exec(text) : null;
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/// The portrait's link, or null when the model named none on the list.
/// `taken`: links other workers (and this one, when picking again) already
/// have; those are left off the list while any others remain.
export async function pickPicture(ask: PictureAsk, worker: { name: string; job: string; tagline?: string }, taken: readonly string[] = []): Promise<string | null> {
  const used = new Set(taken);
  const free = PORTRAITS.filter((p) => !used.has(portraitLink(p.id)));
  const pool = free.length ? free : PORTRAITS;
  const about = `The worker: ${worker.name}${worker.tagline ? ` — ${worker.tagline}` : ''}\nIts job: ${worker.job.replace(/\s+/g, ' ').slice(0, 1200)}`;
  const list = pool.map((p) => `- ${p.id}: ${p.look}`).join('\n');
  const id = knownPortrait(json(await ask(PICK_SYSTEM, `${about}\n\nPortraits:\n${list}`))?.pick);
  return id && pool.some((p) => p.id === id) ? portraitLink(id) : null;
}
