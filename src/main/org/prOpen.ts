// Opening the pull request for a branch the server pushed, through the git
// host's API, with the title and description the worker's last step wrote.
// A draft by default, so a person still decides it's ready for review; the
// Repos page can say "link only" (the way it was) or "open for review".
//
// Already open for that branch (a fix pushed onto it): that one's link is
// handed back, never a second pull request.

import { authFor, slugOf } from './ciWatch';
import { editsRisk, keepRiskNotes, riskLabel, riskNote, riskOf, riskTagsOf, withoutRiskTags, type PrGate, type RiskRules } from './prGate';
import { OWN_MARK } from './prWatch';
import type { ConnectedRepo } from './repos';

export type PrMode = 'link' | 'draft' | 'open';
export const PR_MODES: readonly PrMode[] = ['link', 'draft', 'open'];
export const DEFAULT_PR_MODE: PrMode = 'draft';

/// `labelError`: opened, but its labels wouldn't go on (GitHub), and why.
export type Opened = { ok: true; url: string; existed?: true; labelError?: string } | { ok: false; error: string };

const BB = 'https://api.bitbucket.org/2.0/repositories';
const GH = 'https://api.github.com/repos';

function scopeHint(host: 'bitbucket' | 'github', status: number): string {
  if (status !== 401 && status !== 403) return '';
  return host === 'bitbucket'
    ? ' The token needs Pull requests: Write (Setup → Secrets, BITBUCKET_TOKEN).'
    : ' The token needs Pull requests: Read and write (Setup → Secrets, GH_TOKEN).';
}

async function said(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: { message?: string }; message?: string; errors?: Array<{ message?: string }> };
    return j.error?.message ?? j.errors?.[0]?.message ?? j.message ?? '';
  } catch {
    return '';
  }
}

/// The open pull request from this branch, if there is one: its link, null
/// when there is none, undefined when the host can't be asked (no token,
/// not Bitbucket or GitHub, or it didn't answer).
export async function findOpenPullRequest(
  repo: ConnectedRepo,
  branch: string,
  deps: { env(name: string): string | undefined; fetchImpl?: typeof fetch },
): Promise<string | null | undefined> {
  const slug = slugOf(repo);
  const auth = authFor(repo, deps.env);
  // A quote in the name would change the query, so it isn't looked up.
  if (!slug || !auth || /["\\]/.test(branch)) return undefined;
  const f = deps.fetchImpl ?? fetch;
  const headers = { ...auth, Accept: 'application/json' };
  if (slug.host === 'bitbucket') {
    const q = encodeURIComponent(`source.branch.name="${branch}" AND state="OPEN"`);
    const found = await f(`${BB}/${slug.owner}/${slug.name}/pullrequests?q=${q}`, { headers })
      .then((r) => (r.ok ? (r.json() as Promise<{ values?: Array<{ links?: { html?: { href?: string } } }> }>) : undefined))
      .catch(() => undefined);
    return found ? found.values?.[0]?.links?.html?.href ?? null : undefined;
  }
  const found = await f(`${GH}/${slug.owner}/${slug.name}/pulls?state=open&head=${encodeURIComponent(`${slug.owner}:${branch}`)}`, { headers: { ...headers, 'X-GitHub-Api-Version': '2022-11-28' } })
    .then((r) => (r.ok ? (r.json() as Promise<Array<{ html_url?: string }>>) : undefined))
    .catch(() => undefined);
  return found ? found[0]?.html_url ?? null : undefined;
}

export async function openPullRequest(
  repo: ConnectedRepo,
  pr: { branch: string; title: string; body: string; draft: boolean; labels?: string[] },
  deps: { env(name: string): string | undefined; fetchImpl?: typeof fetch },
): Promise<Opened> {
  const slug = slugOf(repo);
  const auth = authFor(repo, deps.env);
  if (!slug) return { ok: false, error: 'Only Bitbucket and GitHub repos can have their pull requests opened for them.' };
  if (!auth) return { ok: false, error: 'There is no token for this repo’s host.' };
  const f = deps.fetchImpl ?? fetch;
  const headers = { ...auth, Accept: 'application/json', 'Content-Type': 'application/json' };
  const labels = pr.labels?.filter(Boolean) ?? [];
  // Bitbucket pull requests have no labels, so the title carries them. A
  // risk tag the run wrote into its own title is dropped first: the tier is
  // the server's to say.
  const written = withoutRiskTags(pr.title) || pr.title;
  const title = (slug.host === 'bitbucket' && labels.length ? `${labels.map((l) => `[${l}]`).join(' ')} ${written}` : written).slice(0, 250);
  if (slug.host === 'bitbucket') {
    const base = `${BB}/${slug.owner}/${slug.name}/pullrequests`;
    // One already open from this branch: that's the one, as it is. Asked
    // first, because a second create for the same branch edits the open
    // one, putting this run's title and description over its own. A branch
    // name with a quote in it would change the query, so it isn't looked up.
    const q = encodeURIComponent(`source.branch.name="${pr.branch}" AND state="OPEN"`);
    const found = /["\\]/.test(pr.branch) ? null : await f(`${base}?q=${q}`, { headers }).then((r) => (r.ok ? (r.json() as Promise<{ values?: Array<{ links?: { html?: { href?: string } } }> }>) : null)).catch(() => null);
    const href = found?.values?.[0]?.links?.html?.href;
    if (href) return { ok: true, url: href, existed: true };
    const res = await f(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title, description: pr.body, source: { branch: { name: pr.branch } }, destination: { branch: { name: repo.defaultBranch } }, close_source_branch: true, draft: pr.draft }),
    });
    if (res.ok) {
      const j = (await res.json()) as { links?: { html?: { href?: string } } };
      if (j.links?.html?.href) return { ok: true, url: j.links.html.href };
    }
    const why = res.ok ? '' : await said(res);
    return { ok: false, error: `Bitbucket said ${res.status}${why ? `: ${why}` : ''}.${scopeHint('bitbucket', res.status)}` };
  }
  const gh = { ...headers, 'X-GitHub-Api-Version': '2022-11-28' };
  const res = await f(`${GH}/${slug.owner}/${slug.name}/pulls`, { method: 'POST', headers: gh, body: JSON.stringify({ title, body: pr.body, head: pr.branch, base: repo.defaultBranch, draft: pr.draft }) });
  if (res.ok) {
    const j = (await res.json()) as { html_url?: string; number?: number };
    // A label that won't go on (no Issues permission) leaves the pull request
    // as it is, and is said: rules on the host that go by the label won't
    // see this pull request, and nobody would know why.
    let labelError: string | undefined;
    if (j.number && labels.length) {
      const put = await f(`${GH}/${slug.owner}/${slug.name}/issues/${j.number}/labels`, { method: 'POST', headers: gh, body: JSON.stringify({ labels }) }).catch((err: unknown) => String(err));
      if (typeof put === 'string') labelError = put;
      else if (!put.ok) labelError = `GitHub said ${put.status}${await said(put).then((w) => (w ? `: ${w}` : ''))} (labels need Issues: write on the token)`;
    }
    if (j.html_url) return { ok: true, url: j.html_url, ...(labelError ? { labelError } : {}) };
  }
  const why = res.ok ? '' : await said(res);
  const found = await f(`${GH}/${slug.owner}/${slug.name}/pulls?state=open&head=${encodeURIComponent(`${slug.owner}:${pr.branch}`)}`, { headers: gh })
    .then((r) => (r.ok ? (r.json() as Promise<Array<{ html_url?: string }>>) : null))
    .catch(() => null);
  if (found?.[0]?.html_url) return { ok: true, url: found[0].html_url, existed: true };
  return { ok: false, error: `GitHub said ${res.status}${why ? `: ${why}` : ''}.${scopeHint('github', res.status)}` };
}

/// Raise an open pull request to high risk: the label (GitHub) or the title's
/// tag (Bitbucket) becomes `risk: high`, and a comment says why. Its other
/// risk labels go. Ends with OWN_MARK, so the PR watcher doesn't wake a worker for it.
/// One already at high is left as it is, with no second comment (`already`).
export async function raiseToHighRisk(
  repo: ConnectedRepo,
  prUrl: string,
  why: string,
  deps: { env(name: string): string | undefined; fetchImpl?: typeof fetch },
): Promise<{ ok: true; already?: true } | { ok: false; error: string }> {
  const slug = slugOf(repo);
  const auth = authFor(repo, deps.env);
  if (!slug || !auth) return { ok: false, error: 'There is no token for this repo’s host.' };
  const f = deps.fetchImpl ?? fetch;
  const headers = { ...auth, Accept: 'application/json', 'Content-Type': 'application/json' };
  const comment = `Raised to **risk: high**: ${why}.\n\n${OWN_MARK}`;
  if (slug.host === 'bitbucket') {
    const id = /\/pull-requests\/(\d+)/.exec(prUrl)?.[1];
    if (!id) return { ok: false, error: `${prUrl} isn't a Bitbucket pull request link.` };
    const base = `${BB}/${slug.owner}/${slug.name}/pullrequests/${id}`;
    const got = await f(base, { headers }).then((r) => (r.ok ? (r.json() as Promise<{ title?: string }>) : null)).catch(() => null);
    if (!got?.title) return { ok: false, error: `Bitbucket wouldn't give the pull request ${id}.` };
    if (riskTagsOf(got.title) === '[risk: high] ') return { ok: true, already: true };
    const title = `[risk: high] ${withoutRiskTags(got.title)}`.slice(0, 250);
    const put = await f(base, { method: 'PUT', headers, body: JSON.stringify({ title }) });
    if (!put.ok) return { ok: false, error: `Bitbucket said ${put.status}: ${await said(put)}` };
    await f(`${base}/comments`, { method: 'POST', headers, body: JSON.stringify({ content: { raw: comment } }) }).catch(() => undefined);
    return { ok: true };
  }
  const num = /\/pull\/(\d+)/.exec(prUrl)?.[1];
  if (!num) return { ok: false, error: `${prUrl} isn't a GitHub pull request link.` };
  const gh = { ...headers, 'X-GitHub-Api-Version': '2022-11-28' };
  const issue = `${GH}/${slug.owner}/${slug.name}/issues/${num}`;
  // Asked first, best-effort: when the labels can't be read the raise goes ahead.
  const has = await f(`${issue}/labels`, { headers: gh }).then((r) => (r.ok ? (r.json() as Promise<Array<{ name?: string }>>) : null)).catch(() => null);
  if (Array.isArray(has) && has.some((l) => l.name === 'risk: high')) return { ok: true, already: true };
  for (const old of ['risk: low', 'risk: medium']) await f(`${issue}/labels/${encodeURIComponent(old)}`, { method: 'DELETE', headers: gh }).catch(() => undefined);
  const add = await f(`${issue}/labels`, { method: 'POST', headers: gh, body: JSON.stringify({ labels: ['risk: high'] }) });
  if (!add.ok) return { ok: false, error: `GitHub said ${add.status}: ${await said(add)} (labels need Issues: write on the token)` };
  await f(`${issue}/comments`, { method: 'POST', headers: gh, body: JSON.stringify({ body: comment }) }).catch(() => undefined);
  return { ok: true };
}

/// Raise a pull request to high risk once: marked first, so two verdicts at
/// once can't both raise it, and unmarked again if the host won't take it,
/// so a later build tries again. The host gets a few tries of its own first
/// (a blip shouldn't wait for the next push, which may never come).
export async function raiseOnce(
  repo: ConnectedRepo,
  prUrl: string,
  why: string,
  deps: {
    gate: Pick<PrGate, 'markRaised' | 'unmarkRaised'>;
    env(name: string): string | undefined;
    fetchImpl?: typeof fetch;
    /// How long to wait before each further try. Default: 5 s, then 30 s.
    waits?: number[];
    sleep?(ms: number): Promise<void>;
    log?(level: 'info' | 'warn', message: string): void;
  },
): Promise<'raised' | 'already' | 'failed'> {
  if (!deps.gate.markRaised(prUrl)) return 'already';
  const waits = deps.waits ?? [5_000, 30_000];
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let error = '';
  for (let i = 0; ; i++) {
    const res = await raiseToHighRisk(repo, prUrl, why, deps).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
    if (res.ok) {
      if (!res.already) deps.log?.('info', `Raised ${prUrl} to high risk: ${why}.`);
      return res.already ? 'already' : 'raised';
    }
    error = res.error;
    if (i >= waits.length) break;
    await sleep(waits[i]);
  }
  deps.gate.unmarkRaised(prUrl);
  deps.log?.('warn', `Couldn't raise ${prUrl} to high risk (${error}). It will be tried again when it next builds.`);
  return 'failed';
}

/// New commits went onto a pull request that was already open. Its risk was
/// set from the files the branch changed when it was opened; if what it
/// changes now is high risk, it is raised (never lowered, and once).
export async function raiseIfNowHighRisk(
  repo: ConnectedRepo,
  branch: string,
  files: readonly string[],
  deps: Parameters<typeof raiseOnce>[3] & { riskRules(): RiskRules | undefined },
): Promise<void> {
  const risk = riskOf(files, deps.riskRules());
  if (risk?.tier !== 'high') return;
  const url = await findOpenPullRequest(repo, branch, deps);
  if (!url) return;
  const shown = risk.files.slice(0, 5).map((f) => `\`${f}\``).join(', ');
  await raiseOnce(repo, url, `it now changes high-risk paths: ${shown}${risk.files.length > 5 ? ` and ${risk.files.length - 5} more` : ''}`, deps);
}

/// One at a time, in the order asked. Opening a pull request counts the open
/// ones, opens it, then records it: two runs landing together would both
/// count before either opened, and both get past a limit with room for one.
/// The next in line waits `patienceMs` at most: a host that never answers
/// one must not hold every pull request behind it.
export function serial(patienceMs = 120_000): <T>(fn: () => Promise<T>) => Promise<T> {
  let turn: Promise<unknown> = Promise.resolve();
  return (fn) => {
    const mine = turn.then(fn, fn);
    turn = new Promise<void>((next) => {
      const tired = setTimeout(next, patienceMs);
      tired.unref?.();
      const done = () => {
        clearTimeout(tired);
        next();
      };
      mine.then(done, done);
    });
    return mine;
  };
}

export interface GatedPrDeps {
  mode(): PrMode;
  riskRules(): RiskRules | undefined;
  gate: Pick<PrGate, 'held' | 'record' | 'markRaised'>;
  env(name: string): string | undefined;
  fetchImpl?: typeof fetch;
  warn?(message: string): void;
}

/// The pull request for a branch the server pushed, as the Repos page says:
/// not at all (links only), a draft, or open for review. Held back when the
/// worker or the repo is at its open pull request limit, unless this
/// branch's is already open. Labelled with its risk tier when risk paths are
/// set, the reason added to its description. Call it through `serial()`.
export async function openGatedPullRequest(
  repo: ConnectedRepo,
  pr: { branch: string; title: string; body: string; workerId?: string; files?: string[] },
  deps: GatedPrDeps,
): Promise<{ url: string; draft: boolean; existed?: true; note?: string } | { error: string } | { held: string } | null> {
  const mode = deps.mode();
  if (mode === 'link') return null;
  const host = { env: deps.env, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) };
  const held = await deps.gate.held(repo, pr.workerId);
  if (held) {
    const already = await findOpenPullRequest(repo, pr.branch, host);
    if (already) return { url: already, draft: mode === 'draft', existed: true };
    return { held };
  }
  const risk = riskOf(pr.files, deps.riskRules());
  // A line in the run's own text signed as the server's risk note is dropped: only this writes one.
  const written = keepRiskNotes(pr.body, '');
  const opened = await openPullRequest(
    repo,
    { branch: pr.branch, title: pr.title, body: risk ? `${written}${written ? '\n\n' : ''}${riskNote(risk)}` : written, draft: mode === 'draft', ...(risk ? { labels: [riskLabel(risk.tier)] } : {}) },
    host,
  );
  if (!opened.ok) return { error: opened.error };
  if (!opened.existed) {
    deps.gate.record(repo, pr.branch, pr.workerId);
    // Opened at high: there is nothing left to raise it to.
    if (risk?.tier === 'high') deps.gate.markRaised(opened.url);
    // Said on the run's own note as well as the log: whoever reads the run
    // is who can fix the token, or review the pull request by hand.
    if (risk && opened.labelError) {
      deps.warn?.(`Opened ${opened.url} but couldn't label it "${riskLabel(risk.tier)}": ${opened.labelError}. Rules on the host that go by the label won't see it; its description still says the risk.`);
      return { url: opened.url, draft: mode === 'draft', note: `Its "${riskLabel(risk.tier)}" label wouldn't go on, so rules on the host that go by the label won't see it (${opened.labelError})` };
    }
  }
  return { url: opened.url, draft: mode === 'draft', ...(opened.existed ? { existed: true as const } : {}) };
}

/// The longest description a worker may write onto a pull request.
export const PR_DESCRIPTION_MAX = 32_000;

/// `keptRisk`: the edit would have dropped or changed the risk tag or note
/// the server set, and they were kept as they were.
export type Updated = { ok: true; url: string; branch: string; number: number; keptRisk?: true } | { ok: false; error: string };

/// The title an edit writes: the worker's, behind the risk tags the title
/// already carries (Bitbucket's only risk marker). Null when nothing but
/// tags is left of what the worker wrote.
function editedTitle(written: string, current: string): string | null {
  const own = withoutRiskTags(written);
  return own ? `${riskTagsOf(current)}${own}`.slice(0, 250) : null;
}

/// A pull request the server pushed, as the host has it: what an edit checks
/// before it writes.
interface HostPr {
  number: number;
  url: string;
  branch: string;
  open: boolean;
  /// Its source branch is in this repo, not a fork's of the same name.
  sameRepo: boolean;
}

/// Edit an open pull request's title and description, found by its number or
/// its source branch, for a worker (the built-in `update_pull_request`).
/// `mayEdit` says whether the server pushed that branch: anything else is
/// refused before a write, with its reason. Bitbucket's PUT takes the whole
/// pull request, so its destination and reviewers are sent back as they are.
///
/// The risk tier isn't the worker's to change: the title keeps the risk tags
/// it has, and the description keeps the risk note the server signed,
/// whatever the new text says or leaves out.
export async function updatePullRequest(
  repo: ConnectedRepo,
  which: { number?: number; branch?: string },
  edit: { title?: string; description?: string },
  mayEdit: (branch: string) => string | null,
  deps: { env(name: string): string | undefined; fetchImpl?: typeof fetch },
): Promise<Updated> {
  const slug = slugOf(repo);
  const auth = authFor(repo, deps.env);
  if (!slug) return { ok: false, error: 'Only Bitbucket and GitHub pull requests can be edited here.' };
  if (!auth) return { ok: false, error: 'There is no token for this repo’s host.' };
  const title = edit.title?.trim();
  const description = edit.description;
  if (!title && description === undefined) return { ok: false, error: 'Say what to change: a title, a description, or both.' };
  if (edit.title !== undefined && !title) return { ok: false, error: 'A pull request’s title can’t be empty.' };
  if (description !== undefined && description.length > PR_DESCRIPTION_MAX) return { ok: false, error: `Keep the description under ${PR_DESCRIPTION_MAX} characters.` };
  if (!which.number && !which.branch?.trim()) return { ok: false, error: 'Say which pull request: its number, or its branch.' };
  const branchAsked = which.branch?.trim();
  // A quote in the name would change the query, so it isn't looked up.
  if (!which.number && branchAsked && /["\\]/.test(branchAsked)) return { ok: false, error: `${branchAsked} isn't a branch name that can be looked up.` };
  const f = deps.fetchImpl ?? fetch;
  const headers = { ...auth, Accept: 'application/json', 'Content-Type': 'application/json' };
  const full = `${slug.owner}/${slug.name}`.toLowerCase();
  const refuse = (pr: HostPr): string | null => {
    if (!pr.open) return `Pull request #${pr.number} isn't open, so it wasn't changed.`;
    if (!pr.sameRepo) return `Pull request #${pr.number} comes from another repository, so it wasn't changed.`;
    return mayEdit(pr.branch);
  };

  if (slug.host === 'bitbucket') {
    type BbPr = {
      id?: number;
      state?: string;
      title?: string;
      description?: string;
      source?: { branch?: { name?: string }; repository?: { full_name?: string } };
      destination?: { branch?: { name?: string } };
      reviewers?: Array<{ uuid?: string }>;
      links?: { html?: { href?: string } };
    };
    const base = `${BB}/${slug.owner}/${slug.name}/pullrequests`;
    let id = which.number;
    if (!id) {
      const q = encodeURIComponent(`source.branch.name="${branchAsked}" AND state="OPEN"`);
      const found = await f(`${base}?q=${q}`, { headers }).then((r) => (r.ok ? (r.json() as Promise<{ values?: BbPr[] }>) : null)).catch(() => null);
      id = found?.values?.[0]?.id;
      if (!id) return { ok: false, error: `There's no open pull request from ${branchAsked} in ${repo.name}.` };
    }
    const got = await f(`${base}/${id}`, { headers });
    if (!got.ok) return { ok: false, error: `Bitbucket wouldn't give pull request #${id} (${got.status}).${scopeHint('bitbucket', got.status)}` };
    const pr = (await got.json()) as BbPr;
    const branch = pr.source?.branch?.name ?? '';
    const url = pr.links?.html?.href ?? '';
    const why = refuse({ number: id, url, branch, open: pr.state === 'OPEN', sameRepo: (pr.source?.repository?.full_name ?? full).toLowerCase() === full });
    if (why) return { ok: false, error: why };
    const newTitle = title ? editedTitle(title, pr.title ?? '') : (pr.title ?? '').slice(0, 250);
    if (!newTitle) return { ok: false, error: 'A pull request’s title can’t be only a risk tag.' };
    const newDescription = description !== undefined ? keepRiskNotes(description, pr.description ?? '') : pr.description ?? '';
    const keptRisk = editsRisk({ ...(title ? { title } : {}), ...(description !== undefined ? { description } : {}) }, { title: pr.title ?? '', description: pr.description ?? '' });
    const put = await f(`${base}/${id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        title: newTitle,
        description: newDescription,
        ...(pr.destination?.branch?.name ? { destination: { branch: { name: pr.destination.branch.name } } } : {}),
        reviewers: (pr.reviewers ?? []).filter((r) => r.uuid).map((r) => ({ uuid: r.uuid })),
      }),
    });
    if (!put.ok) return { ok: false, error: `Bitbucket said ${put.status}${await said(put).then((w) => (w ? `: ${w}` : ''))}.${scopeHint('bitbucket', put.status)}` };
    return { ok: true, url, branch, number: id, ...(keptRisk ? { keptRisk: true as const } : {}) };
  }

  type GhPr = { number?: number; state?: string; title?: string; body?: string | null; html_url?: string; head?: { ref?: string; repo?: { full_name?: string } | null } };
  const gh = { ...headers, 'X-GitHub-Api-Version': '2022-11-28' };
  const base = `${GH}/${slug.owner}/${slug.name}/pulls`;
  let pr: GhPr | null = null;
  if (which.number) {
    const got = await f(`${base}/${which.number}`, { headers: gh });
    if (!got.ok) return { ok: false, error: `GitHub wouldn't give pull request #${which.number} (${got.status}).${scopeHint('github', got.status)}` };
    pr = (await got.json()) as GhPr;
  } else {
    const found = await f(`${base}?state=open&head=${encodeURIComponent(`${slug.owner}:${branchAsked}`)}`, { headers: gh })
      .then((r) => (r.ok ? (r.json() as Promise<GhPr[]>) : null))
      .catch(() => null);
    pr = found?.[0] ?? null;
    if (!pr) return { ok: false, error: `There's no open pull request from ${branchAsked} in ${repo.name}.` };
  }
  const number = pr.number ?? which.number ?? 0;
  const branch = pr.head?.ref ?? '';
  const url = pr.html_url ?? '';
  const why = refuse({ number, url, branch, open: pr.state === 'open', sameRepo: (pr.head?.repo?.full_name ?? '').toLowerCase() === full });
  if (why) return { ok: false, error: why };
  // GitHub's tier is a label, which this never touches; its title carries a
  // tag only if someone put one there, and it stays too.
  const newTitle = title ? editedTitle(title, pr.title ?? '') : undefined;
  if (title && !newTitle) return { ok: false, error: 'A pull request’s title can’t be only a risk tag.' };
  const newBody = description !== undefined ? keepRiskNotes(description, pr.body ?? '') : undefined;
  const keptRisk = editsRisk({ ...(title ? { title } : {}), ...(description !== undefined ? { description } : {}) }, { title: pr.title ?? '', description: pr.body ?? '' });
  const patch = await f(`${base}/${number}`, {
    method: 'PATCH',
    headers: gh,
    body: JSON.stringify({ ...(newTitle ? { title: newTitle } : {}), ...(newBody !== undefined ? { body: newBody } : {}) }),
  });
  if (!patch.ok) return { ok: false, error: `GitHub said ${patch.status}${await said(patch).then((w) => (w ? `: ${w}` : ''))}.${scopeHint('github', patch.status)}` };
  return { ok: true, url, branch, number, ...(keptRisk ? { keptRisk: true as const } : {}) };
}
