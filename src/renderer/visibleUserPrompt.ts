import { BATCHING_DIRECTIVE } from '@shared/turbo';
import { splitAgentContext } from '@shared/contextNotices';

/// The consolidation nudge buildResponseModePrompt puts in front of a Full
/// mode prompt. Replayed transcripts carry it, so it's stripped like the
/// batching directive.
const LEADING_CONSOLIDATION_NUDGE =
  /^The previous turn used [A-Za-z0-9_.-]+ in \d+ separate model rounds \(\d+ calls\)\. (Consolidate independent [A-Za-z0-9_.-]+ work this turn|Send independent [A-Za-z0-9_.-]+ calls together in one message this turn, each kept simple)\.\s*/;

const LEADING_IMAGE_TAG = /^\s*<image\s+name=\[([^\]]+)\]\s+path="[^"]*"\s*>\s*<\/image>/i;

/// Remove transport-only scaffolding from a normal user bubble. The raw event
/// remains untouched for model input and Debug → Stream; this is display-only.
export function visibleUserPrompt(text: string, attachmentsRendered = false): string {
  let rest = text;
  const imageLabels: string[] = [];
  while (true) {
    const match = rest.match(LEADING_IMAGE_TAG);
    if (!match) break;
    imageLabels.push(match[1]);
    rest = rest.slice(match[0].length);
  }
  rest = rest.trimStart();
  // The directive is appended now, but conversations recorded before that
  // change carry it in front, so both ends stay strippable. The trailing form
  // arrives behind a `---` rule; drop that too, or every codex bubble ends in
  // a stray horizontal line.
  rest = rest.replace(LEADING_CONSOLIDATION_NUDGE, '');
  // Notes sent ahead for the agent (worker replies, workspace updates). The
  // bubble says what went with it (agentContextLabels), not the notes.
  rest = splitAgentContext(rest)?.message ?? rest;
  if (rest.startsWith(BATCHING_DIRECTIVE)) {
    rest = rest.slice(BATCHING_DIRECTIVE.length).trimStart();
  }
  if (rest.endsWith(BATCHING_DIRECTIVE)) {
    rest = rest.slice(0, -BATCHING_DIRECTIVE.length).trimEnd();
    if (rest.endsWith('---')) rest = rest.slice(0, -3).trimEnd();
  }
  const attachmentSummary = attachmentsRendered
    ? ''
    : imageLabels.map((label) => `Attached: ${label}`).join('\n');
  return [attachmentSummary, rest].filter(Boolean).join('\n');
}

/// What was sent ahead of this message for the agent, one short label each
/// ("Mender's reply"), for a quiet line under the bubble.
export function agentContextLabels(text: string): string[] {
  const rest = text.trimStart().replace(LEADING_CONSOLIDATION_NUDGE, '');
  return splitAgentContext(rest)?.labels ?? [];
}
