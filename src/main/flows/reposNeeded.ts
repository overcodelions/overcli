// Which of a workspace run's repos a step needs ready (their setup run:
// `npm ci`, a compile). A workspace can hold dozens of repos and a run
// changes one or two, so readying them all at launch spent far more than the
// work did.

import type { FlowRun, FlowStep } from '../../shared/flows/schema';

/// Commands that only look, so a step limited to them needs nothing installed.
const LOOKING = /^(?:git|rg|grep|ls|cat|head|tail|find|wc)\b/;

/// Whether a step can change code or run something in a checkout. A step that
/// only reads (a plan, writing up the pull request) needs no dependencies.
/// No tools named is every tool.
export function stepNeedsRepos(step: Pick<FlowStep, 'tools'>): boolean {
  if (!step.tools?.length) return true;
  return step.tools.some((t) => {
    if (/^(?:Edit|Write|MultiEdit|NotebookEdit|Bash|\*)$/.test(t)) return true;
    const command = /^Bash\((.*)\)$/.exec(t)?.[1];
    return command !== undefined && !LOOKING.test(command.trim());
  });
}

/// The repos a text names. Whole names only (`shop` isn't in `shop-api`), and
/// not an owner in an address: `host/shop/shop-api` names `shop-api`.
export function reposNamed(text: string, names: readonly string[]): string[] {
  const esc = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const any = names.map(esc).join('|');
  return names.filter((n) => new RegExp(`(?<![\\w-])${esc(n)}(?![\\w-])(?!/(?:${any})(?![\\w-]))`, 'i').test(text));
}

/// What a run has said about which repos it works in: what it was asked, and
/// what its steps wrote (the plan). Not diffs: what changed is measured.
export function runWords(run: Pick<FlowRun, 'userPrompt' | 'artifacts'>): string {
  return [run.userPrompt, ...Object.values(run.artifacts ?? {}).filter((a) => a.kind !== 'diff').map((a) => a.body ?? '')].join('\n');
}
