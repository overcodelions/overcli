// The message a worker's manager gets when someone else told the worker
// something to do from now on, with a button to keep it and one to drop it.
// Its own file: the org service builds the message and the Slack commands
// answer its buttons, and neither should import the other for it.

export const NOTE_KEEP_ACTION = 'overcli_note_keep';
export const NOTE_DROP_ACTION = 'overcli_note_drop';

/// Which worker and which waiting line a button answers.
export function noteDecisionValue(workerId: string, entryId: string): string {
  return `${workerId}|${entryId}`;
}

export function readNoteDecisionValue(value: string): { workerId: string; entryId: string } | null {
  const cut = value.indexOf('|');
  if (cut <= 0 || cut === value.length - 1) return null;
  return { workerId: value.slice(0, cut), entryId: value.slice(cut + 1) };
}

/// `text` is mrkdwn, already escaped by the caller.
export function suggestionBlocks(text: string, value: string): unknown[] {
  const button = (label: string, actionId: string, style?: 'primary') => ({ type: 'button', text: { type: 'plain_text', text: label }, action_id: actionId, value, ...(style ? { style } : {}) });
  return [
    { type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2900) } },
    { type: 'actions', elements: [button('Keep it', NOTE_KEEP_ACTION, 'primary'), button('Don\u2019t keep it', NOTE_DROP_ACTION)] },
  ];
}
