// Making a block's own tag inert inside the text quoted in that block.
//
// A worker is sent a thread's last turns inside <thread>, and a thread's
// agent is sent workers' replies inside <context-for-agent>. Both carry text
// nobody here wrote (files, issues, web pages, another model's reply), and a
// closing tag planted in it would end the block early, leaving whatever
// follows to read as an instruction, or as the person speaking.

/// Characters that take no space: a tag split by one still reads as the tag
/// to a model.
const INVISIBLE = '\\u00AD\\u200B-\\u200F\\u2060-\\u2064\\uFEFF';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/// `text` with every opening or closing `name` tag made inert: its `<`
/// becomes `‹`, and its `>` becomes `›`. A tag left unterminated, padded with
/// spaces, or split by zero-width characters is caught too, and those
/// characters are taken out of it. The rest of the text is left as it is.
export function neutralizeTag(text: string, name: string): string {
  const hidden = `[${INVISIBLE}]*`;
  const gap = `[\\s${INVISIBLE}]*`;
  const spelled = [...name].map(escapeRegExp).join(hidden);
  const tag = new RegExp(`<(${gap}/?${gap}${spelled}(?![\\w-])[^>\\n]*)(>?)`, 'gi');
  const invisible = new RegExp(`[${INVISIBLE}]`, 'g');
  return text.replace(tag, (_all, body: string, close: string) => `‹${body.replace(invisible, '')}${close ? '›' : ''}`);
}
