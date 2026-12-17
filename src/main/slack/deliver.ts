// Finished work, posted to Slack: what was done, the answer, and the files
// the work wrote. Shared by the front door (an ask made in a channel, answered
// in its thread) and the DM a manager gets when a scheduled shift finishes,
// so both deliver the same way.

import type { ErrandProgress } from '../org/orgService';
import { escapeMrkdwn } from './slackApi';

export const SLACK_TEXT_MAX = 2800;
/// How long an answer in a Slack thread runs: past this nobody reads it, and
/// the detail belongs in a file or the trace.
export const SLACK_BUDGET = 'Write for Slack: the first sentence is the answer, in bold. Then at most three short bullets, about 90 words in all. Leave out how you found it; the steps are kept for anyone who asks. Longer detail goes in a file. To send someone a file you made, give its full path, or its folder\'s for several: those go up with your answer. Never say a file was shared or attached otherwise.';
/// Past this a reply is summarized in the thread and attached whole; up to
/// it, posted whole (Slack folds a long message behind "Show more").
export const SLACK_LONG_REPLY = 10_000;
const MAX_UPLOAD_BYTES = 10_000_000;
const MAX_UPLOADS = 5;
/// A folder a reply names is a package someone asked for: room for all of it.
const MAX_FOLDER_UPLOADS = 8;
/// What Slack previews or people open: documents, pages, data and images.
/// A document written to be read, rather than data or a page to open.
const WRITTEN = /\.(md|markdown|txt)$/i;
const UPLOADABLE = /\.(md|markdown|txt|csv|json|html?|pdf|png|jpe?g|svg|docx|pptx|xlsx)$/i;

/// Who a message is posted as: a worker's own name and picture, rather than
/// the app's with the name written in front.
export interface PostAs {
  name: string;
  iconUrl?: string;
  /// What it does, shown short beside its name (`postedName`): with many
  /// workers in a channel, "Vantage" alone says nothing.
  tagline?: string;
}

/// How much of a tagline fits beside a name: Slack cuts a display name at 80,
/// and every message carries it, so a hint rather than the whole line.
export const POSTED_TAGLINE_MAX = 30;
/// Words a cut can leave hanging at the end: "Triages tickets and…".
const DANGLING = /\s+(?:and|or|the|a|an|of|for|to|with|in|on|at|by|from|&)$/i;

/// The name a worker posts under: "Vantage (Competitive analyst)", the tagline
/// cut at a word to `POSTED_TAGLINE_MAX`. No tagline, just the name.
export function postedName(name: string, tagline?: string): string {
  const t = (tagline ?? '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim().replace(/[.;:,]+$/, '');
  if (!t) return name;
  if (t.length <= POSTED_TAGLINE_MAX) return `${name} (${t})`;
  const head = t.slice(0, POSTED_TAGLINE_MAX + 1);
  const space = head.lastIndexOf(' ');
  let short = (space >= 12 ? head.slice(0, space) : t.slice(0, POSTED_TAGLINE_MAX)).replace(/[\s.;:,\-–—]+$/, '');
  while (DANGLING.test(short)) short = short.replace(DANGLING, '');
  return `${name} (${short}…)`;
}

export interface DeliverIo {
  post(channel: string, text: string, threadTs: string, as?: PostAs): Promise<unknown>;
  upload(channel: string, threadTs: string, filename: string, bytes: Buffer, as?: PostAs): Promise<boolean>;
  readFile(path: string, maxBytes: number): Buffer | null;
  /// A file a worker's reply names, if it is inside that worker's own files
  /// (symlinks resolved): a reply is model text, and must not be able to send
  /// Slack whatever it names on the server. Absent: named files stay text.
  workerFile?(workerId: string, path: string, maxBytes: number): Buffer | null;
  /// The names of the files directly in a folder a worker's reply names, if
  /// it is a folder inside that worker's own files. Each is still read through
  /// `workerFile`. Absent: a named folder stays text.
  workerFolder?(workerId: string, path: string): string[] | null;
  /// People a reply may tag by writing "@Their Name". Absent: names stay text.
  people?(): readonly Taggable[];
  /// Show each link's address beside its words: for an answer written from
  /// text anyone could have posted.
  showUrls?: boolean;
  /// Attach a document the reply talks about, asked for or not: where there is
  /// no button to open it, a name alone is something nobody can read. A line
  /// that only points at a write-up is still left out.
  attachNamed?: boolean;
}

/// Someone a worker's reply can tag: a person the org knows by Slack id.
export interface Taggable {
  name: string;
  slackUserId: string;
  handle?: string;
}

/// The most people one message tags: a reply is model text, and must not be
/// able to ping a whole channel's worth of people.
export const MAX_TAGS = 5;

const SLACK_MEMBER = /^[UW][A-Z0-9]{2,}$/;
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/// "@Priya Shah" (or "@handle") in Slack markup, as a mention of that
/// person, so someone outside the thread hears about it. Only full names and
/// handles the org knows, only where one person has that name, and never
/// inside code or an email address. A worker has no other way to reach
/// someone from a thread reply.
export function tagPeople(markup: string, people: readonly Taggable[]): string {
  const byKey = new Map<string, string | null>();
  for (const p of people) {
    if (!SLACK_MEMBER.test(p.slackUserId)) continue;
    for (const raw of [p.name, p.handle]) {
      const key = raw?.trim().replace(/^@/, '').toLowerCase();
      if (!key || key.length < 2 || SLACK_MEMBER.test(raw!.trim())) continue;
      const had = byKey.get(key);
      // Two people under one name: tagging either would be a guess.
      byKey.set(key, had === undefined || had === p.slackUserId ? p.slackUserId : null);
    }
  }
  // A first name alone ("@Priya"), when only one person has it and no one's
  // full name or handle is that word: what someone typing in a thread writes.
  const firsts = new Map<string, Set<string>>();
  for (const p of people) {
    const words = p.name.trim().split(/\s+/);
    if (!SLACK_MEMBER.test(p.slackUserId) || words.length < 2 || words[0].length < 2) continue;
    const first = words[0].toLowerCase();
    firsts.set(first, (firsts.get(first) ?? new Set()).add(p.slackUserId));
  }
  for (const [first, ids] of firsts) {
    const [only] = ids;
    if (ids.size === 1 && (!byKey.has(first) || byKey.get(first) === only)) byKey.set(first, only);
  }
  const keys = [...byKey].filter(([, id]) => id).map(([k]) => k).sort((a, b) => b.length - a.length);
  if (!keys.length) return markup;
  const re = new RegExp(`(?<![\\w@<.])@(${keys.map(reEscape).join('|')})(?![\\w@])`, 'gi');
  const tagged = new Set<string>();
  return markup
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(re, (whole, name: string) => {
            const id = byKey.get(name.toLowerCase());
            if (!id || (!tagged.has(id) && tagged.size >= MAX_TAGS)) return whole;
            tagged.add(id);
            return `<@${id}>`;
          }),
    )
    .join('');
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/// Markdown as the model writes it, in Slack's own markup: **bold** is
/// *bold* there, # headings have no equivalent, and links are <url|text>.
/// Code spans and fences pass through; Slack reads those the same.
/// `showUrls`: a link whose text isn't its own address reads "text (<url>)",
/// so words from untrusted input can't pass off one address as another.
export function toSlack(text: string, opts: { showUrls?: boolean } = {}): string {
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((part) =>
      part.startsWith('```')
        ? part
        : tables(part)
            .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
            .replace(/\*\*(.+?)\*\*/g, '*$1*')
            .replace(/__(.+?)__/g, '*$1*')
            .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label: string, url: string) => (opts.showUrls && !namesUrl(label, url) ? `${label} (<${url}>)` : `<${url}|${label}>`))
            .replace(/^(\s*)[-*]\s+/gm, '$1• '),
    )
    .join('');
}

/// Whether a link's text is its address, or that address's host.
function namesUrl(label: string, url: string): boolean {
  const bare = (s: string) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  const host = bare(url).split(/[/?#]/)[0];
  return bare(label) === bare(url) || bare(label) === host;
}

/// Slack has no tables: the header row in bold, each row after it a bullet
/// with its cells joined, and the |---| rule dropped. Empty and dash-only
/// cells are left out of a row.
function tables(text: string): string {
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const isRow = (line: string) => /^\s*\|.*\|\s*$/.test(line);
  const isRule = (line: string) => /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-*:?\s*\|?\s*$/.test(line);
  const lines = text.split('\n');
  return lines
    .map((line, i) => {
      if (!isRow(line)) return line;
      if (isRule(line)) return null;
      const kept = cells(line).filter((c) => c && !/^[-–—]+$/.test(c));
      return isRule(lines[i + 1] ?? '') ? `**${kept.join(' · ')}**` : `- ${kept.join(' — ')}`;
    })
    .filter((l): l is string => l !== null)
    .join('\n');
}

/// A worker's words for a Slack message: escaped (a stray `<` or `&` would
/// otherwise be read as Slack markup), then its Markdown in Slack's.
export function slackMarkup(text: string, opts: { showUrls?: boolean } = {}): string {
  return toSlack(escapeMrkdwn(text), opts);
}

/// A path on the server, which nobody in Slack can open: "~/.overcli/…/plan.html",
/// "/data/worker-files/<id>/note.md", "Workers/Hugo/2026-10-19 report/".
/// Web addresses are left alone.
const SERVER_ROOT = /^(?:~\/|\/(?:Users|home|private|tmp|var|data|srv|opt|root|mnt|app|workspace|Volumes)\/|(?:Workers|team-files|worker-files|coordinators|pack|files)\/)/;
const BARE_PATH = /(?<![\w:/`])(?:~\/|\/(?:Users|home|private|tmp|var|data|srv|opt|root|mnt|app|workspace|Volumes)\/)[^\s`)]+?(?=[.,;]?(?:\s|$|\)))/g;

/// A path said as the document's own name, or nothing when it is a folder.
function saidAs(p: string): string {
  const name = p.trim().replace(/\/+$/, '').split('/').pop() ?? '';
  return /\.[a-z0-9]{1,5}$/i.test(name) ? `_${name}_` : '';
}

/// Each server path said as the document's name, or dropped when it is a
/// folder. Code blocks are left as written.
export function withoutPaths(text: string): string {
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((part) =>
      part.startsWith('```')
        ? part
        : part
            .replace(/`([^`\n]+)`/g, (m, inner: string) => (SERVER_ROOT.test(inner.trim()) ? saidAs(inner) : m))
            .replace(BARE_PATH, saidAs)
            .replace(/\(\s*\)/g, '')
            .replace(/[ \t]+([.,;])/g, '$1')
            .replace(/ {2,}/g, ' '),
    )
    .join('');
}

/// Files a reply names by absolute path, in the order named. Whether each
/// may be sent is the reader's call (`DeliverIo.workerFile`).
export function pathsInReply(text: string): string[] {
  const found = text.match(/\/(?:[\w.@%+~-]+\/)+[\w.@%+~-]+\.[A-Za-z0-9]{1,8}/g) ?? [];
  return [...new Set(found)].filter((p) => UPLOADABLE.test(p) && !p.split('/').includes('..'));
}

/// Folders a reply names by absolute path, without the trailing slash.
export function foldersInReply(text: string): string[] {
  const found = text.match(/\/(?:[\w.@%+~-]+\/)+[\w.@%+~-]*/g) ?? [];
  return [...new Set(found.map((p) => p.replace(/\/$/, '')))].filter((p) => !/\.[A-Za-z0-9]{1,8}$/.test(p) && !p.split('/').includes('..'));
}

/// The files to send from a named folder: the ones the reply names first, then
/// the rest by name. What Slack can show, nothing hidden.
export function folderPicks(names: string[], text: string): string[] {
  const usable = names.filter((n) => UPLOADABLE.test(n) && !n.startsWith('.')).sort();
  return [...usable.filter((n) => text.includes(n)), ...usable.filter((n) => !text.includes(n))];
}

/// "Files are in /data/…/x/" once they're attached: no path nobody can open.
function folderAttached(body: string, folder: string): string {
  const at = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return body
    .replace(new RegExp(`\\b(files?|they|it|everything)\\s+(are|is)\\s+(?:in|at|under)\\s+\`?${at}/?\`?`, 'gi'), '$1 $2 attached')
    .replace(new RegExp(`\`?${at}/?\`?`, 'g'), 'the attached files');
}

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'answer';
}

const prLinks = (p: ErrandProgress) => p.links.filter((l) => /\/pull\/\d+/.test(l));

/// The message that says it finished: each piece with a mark, pull requests,
/// branches to open one from, other links, and where the Library is.
export function finishedText(workerName: string, p: ErrandProgress, library: string | null): string {
  const mark = (s: string) => (s === 'done' ? '✓' : s === 'failed' ? '✗' : '–');
  const lines = p.items.map((i) => `${mark(i.status)} ${i.title}${i.status === 'failed' && i.note ? ` — ${clip(i.note, 200)}` : ''}`);
  const prs = prLinks(p);
  const toOpen = p.links.filter((l) => /\/compare\/|\/pull-requests\/new|\/pull-requests\?create/.test(l));
  const docs = p.links.filter((l) => !prs.includes(l) && !toOpen.includes(l));
  const ok = p.items.some((i) => i.status === 'done');
  return [
    `*${workerName}* ${ok ? 'finished' : 'could not finish'}:`,
    ...lines,
    ...prs.map((l) => `Pull request: ${l}`),
    ...toOpen.map((l) => `Branch pushed. Open a pull request: ${l}`),
    ...docs.map((l) => `Link: ${l}`),
    library ? `Everything it delivered is in the Library: ${library}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/// A reply in the thread: posted whole, unless it is very long, then the
/// start of it with the whole attached.
///
/// A file the reply names in the worker's own files (a report it built while
/// answering, with no run to collect it) goes up too, and the reply names it
/// rather than a path on the server nobody in Slack can open. With a file of
/// its own the reply isn't attached as well: that file is the full version,
/// and a copy of the reply beside it is the same thing twice.
///
/// `as`: post it as the worker itself, under its name and picture.
///
/// A written document (Markdown, text) the reply names isn't attached: the
/// reply is the answer, and the write-up behind it is there when someone asks
/// for it. `asked`: what the person asked; when it asks for the document, it
/// goes up. Other files (data, images, a folder) are what was asked for, and
/// go up as before.
///
/// `hold`: those documents are returned, for a button that opens one in a
/// pop-up.
export async function deliverText(io: DeliverIo, channel: string, threadTs: string, workerName: string, text: string, filename: string, workerId?: string, as?: PostAs, hold = false, asked?: string): Promise<Array<{ path: string; name: string }>> {
  const found = workerId && io.workerFile
    ? pathsInReply(text).slice(0, MAX_UPLOADS).flatMap((p) => {
        const bytes = io.workerFile!(workerId, p, MAX_UPLOAD_BYTES);
        return bytes ? [{ path: p, name: p.split('/').pop() ?? 'file', bytes }] : [];
      })
    : [];
  const written = found.filter((f) => WRITTEN.test(f.name));
  const held = hold ? written : [];
  // Named, not sent: the documents nobody asked for.
  const kept = asked && ASKED_FOR_DOCUMENT.test(asked) ? [] : io.attachNamed ? written.filter((f) => text.split('\n').every((line) => !line.includes(f.path) || onlyPoints(line, [f.path]))) : written;
  const files = found.filter((f) => !kept.includes(f));
  let body = text.trim() || 'Done.';
  // A folder is a package, not a write-up of the answer: it goes up whole,
  // whatever `hold` says about a single document.
  let leftOut = 0;
  if (workerId && io.workerFile && io.workerFolder) {
    for (const folder of foldersInReply(text)) {
      const names = io.workerFolder(workerId, folder);
      if (!names) continue;
      const picks = folderPicks(names, text);
      const sendable = picks.flatMap((name) => {
        if (files.length >= MAX_FOLDER_UPLOADS || files.some((f) => f.name === name)) return [];
        const bytes = io.workerFile!(workerId, `${folder}/${name}`, MAX_UPLOAD_BYTES);
        if (!bytes) return [];
        const file = { path: `${folder}/${name}`, name, bytes };
        files.push(file);
        return [file];
      });
      leftOut += picks.length - sendable.length;
      if (sendable.length) body = folderAttached(body, folder);
    }
  }
  for (const f of files) body = body.split(f.path).join(`${f.name} (attached)`);
  // A line that only points at a write-up nobody asked for ("Full write-up:
  // …md") is left out, as if the reply hadn't named it; one that says more
  // keeps the document's name. A reply that is nothing but the pointer keeps it.
  if (kept.length) {
    const without = body.split('\n').filter((line) => !onlyPoints(line, kept.map((f) => f.path))).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (without) body = without;
  }
  for (const f of kept) body = body.split(f.path).join(f.name);
  // Whatever it names that couldn't go up (another worker's file, one since
  // moved, a folder outside its own) is a path nobody in Slack can open.
  body = withoutPaths(body);
  const lead = as ? '' : `*${workerName}:* `;
  const people = io.people?.() ?? [];
  const mark = (s: string) => tagPeople(slackMarkup(s, { showUrls: io.showUrls }), people);
  if (body.length <= SLACK_LONG_REPLY) await io.post(channel, `${lead}${mark(body)}`, threadTs, as);
  else if (files.length) await io.post(channel, `${lead}${mark(clip(body, SLACK_LONG_REPLY))}\n\n_More in ${files.map((f) => f.name).join(', ')}._`, threadTs, as);
  else {
    await io.post(channel, `${lead}${mark(clip(body, 1200))}\n\n_The full answer is attached._`, threadTs, as);
    await io.upload(channel, threadTs, filename, Buffer.from(body, 'utf8'), as);
  }
  for (const f of files) await io.upload(channel, threadTs, f.name, f.bytes, as);
  if (leftOut > 0) await io.post(channel, `_${leftOut === 1 ? '1 more file' : `${leftOut} more files`} on ${workerName}'s Files tab._`, threadTs, as);
  return held.map((f) => ({ path: f.path, name: f.name }));
}

/// Only thanks: where the last word may have been a question ("shall we
/// start?"), "yes" and "ok" are answers, not the end of it.
export const THANKS_ONLY = /^(?:(?:great|perfect|awesome|ok(?:ay)?|got it)[,!\s]+)?(?:thanks?(?: you)?(?: so much)?|thx|ty|cheers|much appreciated)[.!]*$/i;

/// Whether a line says nothing but where one of these files is ("Full write-up: …md").
function onlyPoints(line: string, paths: string[]): boolean {
  return paths.some((p) => line.includes(p) && line.split(p).join('').replace(/[^\p{L}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean).length <= 4);
}

/// A question that asks for the document itself: the write-up, the file, the
/// markdown, an attachment.
const ASKED_FOR_DOCUMENT = /\bwrite-?ups?\b|\bmarkdown\b|\.md\b|\battach(ment|ed)?\b|\bdownload\b|\b(send|share|upload|post|give)\b[^.?!\n]{0,40}\b(file|doc|document|report|write-?up|it|that|them)\b|\b(full|whole) (answer|report|version|document|doc)\b/i;

/// Into the thread under the finished message: the answer itself (the last
/// artifact), then the files the work wrote — a rendered report, its data.
/// A change's answer is its summary and test results; a merged PR speaks for
/// itself. Returns how many files went up. `as`: who the files go up as.
export async function deliverResults(io: DeliverIo, channel: string, threadTs: string, workerName: string, p: ErrandProgress, as?: PostAs): Promise<number> {
  const answer = [...p.files].reverse().find((x) => x.body && !x.sourcePath);
  if (answer?.body && !prLinks(p).length) await deliverText(io, channel, threadTs, workerName, answer.body, `${slug(answer.name)}.md`);
  let sent = 0;
  for (const file of p.files) {
    if (sent >= MAX_UPLOADS || !file.sourcePath || !UPLOADABLE.test(file.sourcePath)) continue;
    const bytes = io.readFile(file.sourcePath, MAX_UPLOAD_BYTES);
    if (!bytes) continue;
    if (await io.upload(channel, threadTs, file.name.split('/').pop() ?? file.name, bytes, as)) sent++;
  }
  return sent;
}
