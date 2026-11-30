// Opening the pull request for a branch the server pushed, through the git
// host's API, with the title and description the worker's last step wrote.
// A draft by default, so a person still decides it's ready for review; the
// Repos page can say "link only" (the way it was) or "open for review".
//
// Already open for that branch (a fix pushed onto it): that one's link is
// handed back, never a second pull request.

import { authFor, slugOf } from './ciWatch';
import { OWN_MARK } from './prWatch';
import type { ConnectedRepo } from './repos';

export type PrMode = 'link' | 'draft' | 'open';
export const PR_MODES: readonly PrMode[] = ['link', 'draft', 'open'];
export const DEFAULT_PR_MODE: PrMode = 'draft';

export type Opened = { ok: true; url: string; existed?: true } | { ok: false; error: string };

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
  // Bitbucket pull requests have no labels, so the title carries them.
  const title = (slug.host === 'bitbucket' && labels.length ? `${labels.map((l) => `[${l}]`).join(' ')} ${pr.title}` : pr.title).slice(0, 250);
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
    // A label that won't go on (no Issues permission) leaves the pull request as it is.
    if (j.number && labels.length) {
      await f(`${GH}/${slug.owner}/${slug.name}/issues/${j.number}/labels`, { method: 'POST', headers: gh, body: JSON.stringify({ labels }) }).catch(() => undefined);
    }
    if (j.html_url) return { ok: true, url: j.html_url };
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
export async function raiseToHighRisk(
  repo: ConnectedRepo,
  prUrl: string,
  why: string,
  deps: { env(name: string): string | undefined; fetchImpl?: typeof fetch },
): Promise<{ ok: true } | { ok: false; error: string }> {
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
    const title = `[risk: high] ${got.title.replace(/^(\[risk: (?:low|medium|high)\]\s*)+/, '')}`.slice(0, 250);
    const put = await f(base, { method: 'PUT', headers, body: JSON.stringify({ title }) });
    if (!put.ok) return { ok: false, error: `Bitbucket said ${put.status}: ${await said(put)}` };
    await f(`${base}/comments`, { method: 'POST', headers, body: JSON.stringify({ content: { raw: comment } }) }).catch(() => undefined);
    return { ok: true };
  }
  const num = /\/pull\/(\d+)/.exec(prUrl)?.[1];
  if (!num) return { ok: false, error: `${prUrl} isn't a GitHub pull request link.` };
  const gh = { ...headers, 'X-GitHub-Api-Version': '2022-11-28' };
  const issue = `${GH}/${slug.owner}/${slug.name}/issues/${num}`;
  for (const old of ['risk: low', 'risk: medium']) await f(`${issue}/labels/${encodeURIComponent(old)}`, { method: 'DELETE', headers: gh }).catch(() => undefined);
  const add = await f(`${issue}/labels`, { method: 'POST', headers: gh, body: JSON.stringify({ labels: ['risk: high'] }) });
  if (!add.ok) return { ok: false, error: `GitHub said ${add.status}: ${await said(add)} (labels need Issues: write on the token)` };
  await f(`${issue}/comments`, { method: 'POST', headers: gh, body: JSON.stringify({ body: comment }) }).catch(() => undefined);
  return { ok: true };
}

/// The longest description a worker may write onto a pull request.
export const PR_DESCRIPTION_MAX = 32_000;

export type Updated = { ok: true; url: string; branch: string; number: number } | { ok: false; error: string };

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
    const put = await f(`${base}/${id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        title: (title ?? pr.title ?? '').slice(0, 250),
        description: description ?? pr.description ?? '',
        ...(pr.destination?.branch?.name ? { destination: { branch: { name: pr.destination.branch.name } } } : {}),
        reviewers: (pr.reviewers ?? []).filter((r) => r.uuid).map((r) => ({ uuid: r.uuid })),
      }),
    });
    if (!put.ok) return { ok: false, error: `Bitbucket said ${put.status}${await said(put).then((w) => (w ? `: ${w}` : ''))}.${scopeHint('bitbucket', put.status)}` };
    return { ok: true, url, branch, number: id };
  }

  type GhPr = { number?: number; state?: string; html_url?: string; head?: { ref?: string; repo?: { full_name?: string } | null } };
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
  const patch = await f(`${base}/${number}`, {
    method: 'PATCH',
    headers: gh,
    body: JSON.stringify({ ...(title ? { title: title.slice(0, 250) } : {}), ...(description !== undefined ? { body: description } : {}) }),
  });
  if (!patch.ok) return { ok: false, error: `GitHub said ${patch.status}${await said(patch).then((w) => (w ? `: ${w}` : ''))}.${scopeHint('github', patch.status)}` };
  return { ok: true, url, branch, number };
}
