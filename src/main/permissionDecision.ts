export type Decision =
  | { behavior: 'allow'; updatedInput?: unknown }
  | { behavior: 'deny'; message: string };

/// Drop `updatedInput` from an allow when it is just the original input
/// echoed back. Claude treats a missing `updatedInput` as "run with the
/// input as given", and echoing a big input (a whole wiki page body) pushes
/// the permission-prompt reply past Claude's MCP output-token cap. Claude
/// then swaps the reply for a "saved to file" notice and rejects it with
/// "Expected a single text block param", so large writes could never be
/// approved.
export function slimDecision(decision: Decision, originalInput: unknown): Decision {
  if (decision.behavior !== 'allow') return decision;
  try {
    if (JSON.stringify(decision.updatedInput) === JSON.stringify(originalInput)) {
      return { behavior: 'allow' };
    }
  } catch {}
  return decision;
}
