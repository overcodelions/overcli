import { describe, expect, it } from 'vitest';
import { workerSlackTag } from '../../shared/flows/worker';
import { deliverText, folderPicks, postedName, POSTED_TAGLINE_MAX, foldersInReply, MAX_TAGS, tagPeople, type DeliverIo } from './deliver';

const DIR = '/data/worker-files/w1/2026-11-06-errand-pricing-spec';
const FILES: Record<string, string> = { 'prfaq.md': 'P', 'spec.md': 'S', 'research.md': 'R', 'notes.bin': 'x', '.ledger.json': 'l' };

function io(over: Partial<DeliverIo> = {}) {
  const posts: string[] = [];
  const uploads: string[] = [];
  const api: DeliverIo = {
    post: async (_c, t) => void posts.push(t),
    upload: async (_c, _ts, n) => (uploads.push(n), true),
    readFile: () => null,
    workerFile: (_w, p) => (p.startsWith(`${DIR}/`) && FILES[p.slice(DIR.length + 1)] ? Buffer.from(FILES[p.slice(DIR.length + 1)]) : null),
    workerFolder: (_w, p) => (p === DIR ? Object.keys(FILES) : null),
    ...over,
  };
  return { api, posts, uploads };
}
const send = (x: ReturnType<typeof io>, text: string, hold = false) => deliverText(x.api, 'C1', '1.1', 'Hugo', text, 'answer.md', 'w1', { name: 'Hugo' }, hold);

describe('a folder a reply names', () => {
  it('sends what is in it, whatever a single document would do, and drops the path', async () => {
    const x = io();
    const held = await send(x, `Done.\n\nFiles are in ${DIR}/ (start with \`spec.md\`).`, true);
    expect(held).toEqual([]);
    expect(x.uploads).toEqual(['spec.md', 'prfaq.md', 'research.md']);
    expect(x.posts[0]).toContain('Files are attached');
    expect(x.posts[0]).not.toContain('/data/worker-files');
  });

  it('leaves a folder outside its files as text, and sends nothing', async () => {
    const x = io();
    await send(x, 'See /etc/secrets/ for more.');
    expect(x.uploads).toEqual([]);
    expect(x.posts[0]).toContain('/etc/secrets');
  });

  it('never posts a path to a file it could not send', async () => {
    const x = io();
    const other = '/data/worker-files/ed890688-0a59/2026-11-25-1849-errand-raise-insight.md';
    await send(x, `I can't create it. The ready text is in ${other}.\n\n\`\`\`\ncat /data/x/y.md\n\`\`\``);
    expect(x.uploads).toEqual([]);
    expect(x.posts[0]).toContain('The ready text is in _2026-11-25-1849-errand-raise-insight.md_.');
    expect(x.posts[0]).not.toContain('/data/worker-files');
    expect(x.posts[0]).toContain('cat /data/x/y.md');
  });

  it('says when there is more than fits', async () => {
    const many = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`f${n}.md`, 'x']));
    const x = io({ workerFile: () => Buffer.from('x'), workerFolder: () => Object.keys(many) });
    await send(x, `All in ${DIR}/`);
    expect(x.uploads).toHaveLength(8);
    expect(x.posts.at(-1)).toContain('2 more files');
  });

  // A write-up named under an answer went up as a markdown file nobody asked for.
  it('returns one document it names for the button, and doesn’t attach it', async () => {
    const x = io();
    const held = await send(x, `Full write-up: ${DIR}/spec.md`, true);
    expect(held.map((f) => f.name)).toEqual(['spec.md']);
    expect(x.uploads).toEqual([]);
    expect(x.posts).toEqual(['Full write-up: spec.md']);
  });

  it('leaves out a line that only points at a write-up, and nothing is added', async () => {
    const x = io();
    await send(x, `Yes, in batches of 100.\n\nFull write-up: ${DIR}/spec.md (attached)`);
    expect(x.uploads).toEqual([]);
    expect(x.posts).toEqual(['Yes, in batches of 100.']);
  });

  it('names a write-up a sentence talks about, without its path', async () => {
    const x = io();
    await send(x, `Yes. The list sizes and the paging are in ${DIR}/spec.md, under Sending.`);
    expect(x.uploads).toEqual([]);
    expect(x.posts).toEqual(['Yes. The list sizes and the paging are in spec.md, under Sending.']);
  });

  it('attaches the document when the question asks for it', async () => {
    for (const asked of ['send me the write-up', 'can you attach the markdown?', 'share that file please', 'give me the full report']) {
      const x = io();
      await deliverText(x.api, 'C1', '1.1', 'Acme Helper', `Here it is: ${DIR}/spec.md`, 'answer.md', 'w1', { name: 'Acme Helper' }, false, asked);
      expect([asked, x.uploads]).toEqual([asked, ['spec.md']]);
      expect(x.posts[0]).toContain('spec.md (attached)');
    }
    const x = io();
    await deliverText(x.api, 'C1', '1.1', 'Acme Helper', `Yes. Full write-up: ${DIR}/spec.md`, 'answer.md', 'w1', { name: 'Acme Helper' }, false, 'do we send emails in batches');
    expect(x.uploads).toEqual([]);
  });

  it('still sends a file that isn’t a write-up', async () => {
    const x = io({ workerFile: (_w, p) => (p.endsWith('.csv') ? Buffer.from('a,b') : null) });
    await send(x, `The rows: ${DIR}/rows.csv`);
    expect(x.uploads).toEqual(['rows.csv']);
  });

  it('attaches a document the answer talks about where no button opens it, but not a bare pointer', async () => {
    const x = io({ attachNamed: true });
    await send(x, `The same 249 everywhere.\n\u2022 The full list is in \`${DIR}/spec.md\`.\nFull write-up: ${DIR}/research.md`);
    expect(x.uploads).toEqual(['spec.md']);
    expect(x.posts[0]).toContain('The full list is in `spec.md (attached)`.');
    expect(x.posts[0]).not.toContain('research');
  });

  it('finds folders, not files, in a reply', () => {
    expect(foldersInReply(`in ${DIR}/ and ${DIR}/spec.md and /a/b/../c/`)).toEqual([DIR]);
  });

  it('picks what the reply names first, and only what Slack can show', () => {
    expect(folderPicks(Object.keys(FILES), 'start with spec.md')).toEqual(['spec.md', 'prfaq.md', 'research.md']);
  });
});

describe('tagging people a reply names', () => {
  const people = [
    { name: 'Priya Shah', slackUserId: 'U0PRIYA', handle: 'pshah' },
    { name: 'Jane Doe', slackUserId: 'U0JANE' },
    { name: 'Sam Lee', slackUserId: 'U0SAM1' },
    { name: 'Sam Lee', slackUserId: 'U0SAM2' },
  ];

  it('turns @Full Name and @handle into Slack mentions, whatever the case', () => {
    expect(tagPeople('Over to @Priya Shah and @jane doe.', people)).toBe('Over to <@U0PRIYA> and <@U0JANE>.');
    expect(tagPeople('cc @pshah', people)).toBe('cc <@U0PRIYA>');
  });

  it('leaves names it can not be sure of, code and email addresses alone', () => {
    expect(tagPeople('Ask @Sam Lee', people)).toBe('Ask @Sam Lee');
    expect(tagPeople('Ask @Someone Else', people)).toBe('Ask @Someone Else');
    expect(tagPeople('Run `@Priya Shah` or write to priya@acme.example', people)).toBe('Run `@Priya Shah` or write to priya@acme.example');
    expect(tagPeople('Priya Shah should look', people)).toBe('Priya Shah should look');
    expect(tagPeople('@Priyax', people)).toBe('@Priyax');
  });

  it('tags a first name alone when only one person has it', () => {
    expect(tagPeople('Over to @Priya, she decides.', people)).toBe('Over to <@U0PRIYA>, she decides.');
    expect(tagPeople('@jane?', people)).toBe('<@U0JANE>?');
    // Two Sams: a guess either way.
    expect(tagPeople('Ask @Sam', people)).toBe('Ask @Sam');
    // A first name that is someone else's handle stays theirs.
    const clash = [...people, { name: 'Pat Kim', slackUserId: 'U0PAT', handle: 'jane' }];
    expect(tagPeople('@jane', clash)).toBe('<@U0PAT>');
  });

  it('tags at most a handful of people in one message', () => {
    const many = Array.from({ length: 8 }, (_, n) => ({ name: `Person${n}`, slackUserId: `U0P${n}` }));
    const out = tagPeople(many.map((p) => `@${p.name}`).join(' '), many);
    expect(out.match(/<@U0P\d>/g)).toHaveLength(MAX_TAGS);
  });

  it('tags in the posted reply when the reader knows the people', async () => {
    const x = io({ people: () => people });
    await send(x, '**Over to @Priya Shah.** She decides.');
    expect(x.posts[0]).toContain('<@U0PRIYA>');
  });
});

describe('postedName', () => {
  it('puts a short tagline in brackets beside the name', () => {
    expect(postedName('Vantage', 'Competitive analyst')).toBe('Vantage (Competitive analyst)');
    expect(postedName('Triage', 'Fixes product bugs.')).toBe('Triage (Fixes product bugs)');
  });

  it('is just the name with no tagline', () => {
    expect(postedName('Vantage')).toBe('Vantage');
    expect(postedName('Vantage', '   ')).toBe('Vantage');
  });

  it('cuts a long tagline at a word, without a dangling "and"', () => {
    const name = postedName('Desk', 'Answers questions about our work and the roadmap');
    expect(name).toBe('Desk (Answers questions about our…)');
    expect(postedName('Hugo', 'Triages incoming support tickets and routes them')).toBe('Hugo (Triages incoming support…)');
    expect(name.length).toBeLessThanOrEqual('Desk'.length + POSTED_TAGLINE_MAX + 4);
  });

  it('keeps brackets in the tagline from nesting', () => {
    expect(postedName('Ana', 'QA (web)')).toBe('Ana (QA web)');
  });
});

describe('workerSlackTag', () => {
  it('is its own Slack tag, else its tagline', () => {
    expect(workerSlackTag({ slackTag: 'Log watcher', tagline: 'Watches the acme logs', jobDescription: '' })).toBe('Log watcher');
    expect(workerSlackTag({ slackTag: ' ', tagline: 'Watches the acme logs', jobDescription: '' })).toBe('Watches the acme logs');
  });
});
