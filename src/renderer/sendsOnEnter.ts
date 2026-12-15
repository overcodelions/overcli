/// Enter sends, as in every chat here; Shift+Enter is a new line. ⌘/Ctrl+Enter
/// too. Never while an input method is still composing a character.
export function sendsOnEnter(e: { key: string; shiftKey: boolean; nativeEvent: { isComposing?: boolean } }): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing;
}
