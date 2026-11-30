// A worker editing a pull request's title and description: the built-in
// `update_pull_request` call (toolGateway.ts).
//
// The lander opens a pull request with what the run's last step wrote, and
// leaves one already open as it is. When a description went stale (a fix
// changed what the branch does), the worker could only paste a new one into
// its reply for a person to copy over by hand. This writes it, with the
// server's token, and only where the server could have written it in the
// first place: a repo the run can reach, and a branch the server pushed.
// It's a write, so the run's approval for outside actions covers it, as it
// does notify (runtime.ts); a read-only scope refuses it.

import { pickRepo } from './buildStatus';
import { updatePullRequest } from './prOpen';
import type { ConnectedRepo } from './repos';

export interface PrEditArgs {
  repo?: string;
  /// The pull request's number (`42`, `#42`) or its link.
  pr?: string | number;
  /// Its source branch, when no number is given.
  branch?: string;
  title?: string;
  description?: string;
}

export interface PrEditDeps {
  env(name: string): string | undefined;
  fetchImpl?: typeof fetch;
  /// Whether the server pushed this branch in this repo (prGate.ts `pushed`).
  pushed(repo: ConnectedRepo, branch: string): boolean;
}

/// A pull request's number from what a worker passed: a number, `#42`, or its link.
export function prNumberOf(pr: string | number | undefined): number | undefined | null {
  if (pr === undefined || pr === '') return undefined;
  if (typeof pr === 'number') return Number.isInteger(pr) && pr > 0 ? pr : null;
  const s = pr.trim();
  const m = /^#?(\d+)$/.exec(s) ?? /\/(?:pull-requests|pull)\/(\d+)(?:[/?#]|$)/.exec(s);
  return m ? Number(m[1]) : null;
}

export async function editPullRequest(repos: ConnectedRepo[], args: PrEditArgs, deps: PrEditDeps): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const picked = pickRepo(repos, args.repo);
  if (!picked.ok) return picked;
  const repo = picked.repo;
  const number = prNumberOf(args.pr);
  if (number === null) return { ok: false, error: `${String(args.pr)} isn't a pull request number or link.` };
  const res = await updatePullRequest(
    repo,
    { ...(number ? { number } : {}), ...(args.branch ? { branch: args.branch } : {}) },
    { ...(args.title !== undefined ? { title: args.title } : {}), ...(args.description !== undefined ? { description: args.description } : {}) },
    (branch) =>
      deps.pushed(repo, branch)
        ? null
        : `${branch || 'That branch'} isn't one this server pushed, so its pull request is left to the people who opened it.`,
    deps,
  );
  if (!res.ok) return { ok: false, error: `${repo.name}: ${res.error}` };
  const what = [args.title?.trim() ? 'title' : '', args.description !== undefined ? 'description' : ''].filter(Boolean).join(' and ');
  return { ok: true, text: `Updated the ${what} of pull request #${res.number} in ${repo.name} (branch ${res.branch})${res.url ? `: ${res.url}` : '.'}` };
}
