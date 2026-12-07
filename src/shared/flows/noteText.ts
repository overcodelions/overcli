// What a line must not carry to be held as something a worker could remember
// when it came from someone other than its manager, or from a look back over
// its conversations: a link, something that reads as one, or code. Such a
// line ends up in front of a manager with a Keep button under it.

const TLDS = 'com|net|org|io|dev|app|ai|co|example|info|biz|xyz|ru|cn|uk|de|fr|me|ly|gg|cc|link|site|online|top|click|test|invalid';
const SCHEME = /\b[a-z][a-z0-9+.-]{1,9}\s*:\s*\/\//i;
const WWW = /\bwww\s*\./i;
const WITH_PATH = /\b[a-z0-9-]+(?:\[?\.\]?[a-z0-9-]+)+\/\S/i;
const DOMAIN = new RegExp(`\\b[a-z0-9-]+\\[?\\.\\]?(?:${TLDS})\\b`, 'i');

/// Read as a person would see it: characters that don't show are taken out
/// and look-alike forms folded first, so a link can't be spelled past this.
export function carriesLinkOrCode(text: string): boolean {
  const t = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return t.includes('`') || SCHEME.test(t) || WWW.test(t) || WITH_PATH.test(t) || DOMAIN.test(t);
}
