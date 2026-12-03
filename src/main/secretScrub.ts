// Keeping credentials out of anything overcli sends off the machine.
//
// WHY THIS EXISTS. `webhookNotify.ts` POSTs a notification's title and body to
// a URL the user configured — Slack, ntfy, webhook.site, whatever. The callers
// hand it raw text: `scheduler.ts` passes `body: res.error` at its failed-run
// and failed-to-start sites, and a dozen sites in `workerEngine.ts` do the same
// with `res.error`, `built.error`, or a model-authored subject. That text is
// whatever a backend CLI, a git invocation, or a model turn produced. If a
// build printed an AWS key, a `git push` echoed a PAT, or a curl dumped an
// `Authorization` header, it went out over the wire with zero inspection and
// then sat in a third-party channel's retained history.
//
// WHAT THIS IS NOT: a security boundary — the same disclaimer
// `shared/flows/riskScan.ts` opens with, and for the same reason. These are
// plain-text regexes plus an exact-match list. They will MISS real credentials
// (anything encoded, split across lines, or in a format nobody published) and
// they will sometimes redact something harmless. The design bias is deliberate
// and one-directional: over-redacting mangles a notification, under-redacting
// leaks a live credential, so every judgement call here goes the redacting way.
//
// RELATIONSHIP TO `riskScan.ts`: none, and deliberately so. That module scans
// flow *definitions* for references to credential *paths* (`~/.ssh`,
// `.aws/credentials`) and lives in `src/shared`, where it explicitly cannot
// import from `src/main`. This one scans free text for credential *values*.
// Different input, different question, different home.
//
// THE TWO HALVES, and why the second one matters more than it looks.
// (a) Pattern rules catch credentials whose format is public — AKIA…, `ghp_`,
//     `xox…`, a PEM block. That is the mandated floor and it is genuinely
//     useful, but it can only ever recognise formats someone published.
// (b) Known-value rules catch credentials because THIS MACHINE HOLDS THEM,
//     whatever they look like. A database password, a vendor token with no
//     prefix, the webhook's own bearer token echoed back inside an HTTP error
//     body — none of those have a recognisable shape, so no pattern set will
//     ever find them. Exact-matching against values we can enumerate is the
//     only thing that can.

/// Bits of Shannon entropy per character. Used as a SECONDARY signal on the two
/// rules that would otherwise fire constantly (see below) — the same role it
/// plays in gitleaks, where the regex is the primary signal and entropy only
/// decides whether a candidate is random enough to be a real secret.
export function shannonEntropy(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/// Below this, a "high-entropy value" is not high-entropy. `password=aaaaaaaaaaaaaaaaaa`
/// scores 0 and a repeated placeholder scores under 2; a real base64 or hex
/// credential scores well above 3.
const MIN_ENTROPY_BITS = 3.0;

/// Ignore a known value shorter than this. A 4-character "secret" appears
/// inside ordinary words, and redacting every occurrence of it would shred the
/// notification without protecting anything worth protecting.
const MIN_KNOWN_VALUE_LEN = 8;

/// Environment variables whose NAME says the value is a credential. Matched
/// loosely on purpose — the cost of including a non-secret is that we redact a
/// string the user probably did not want in a Slack message anyway.
const CREDENTIAL_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_KEY|PRIVATE_KEY)/i;

/// Values that are obviously not credentials even under a credential-shaped
/// name: paths (`$HOME/.aws`), and anything with whitespace in it.
function looksLikeACredentialValue(raw: string): boolean {
  const v = raw.trim();
  if (v.length < 16) return false;
  if (/\s/.test(v)) return false;
  if (v.startsWith('/') || v.startsWith('~') || v.startsWith('./') || v.startsWith('../')) return false;
  return shannonEntropy(v) >= MIN_ENTROPY_BITS;
}

/// Every credential value this process can enumerate, longest first.
///
/// `env` defaults to `process.env`, which is the only impure thing in this
/// module — pass an explicit object to keep a caller (or a test) deterministic.
/// `extra` is for credentials that live outside the environment; the webhook's
/// own auth token is passed in this way rather than re-read from the keychain,
/// so this function never touches `host()`.
///
/// Longest-first ordering matters: if two known values overlap, replacing the
/// longer one first stops the shorter replacement from splitting it into two
/// halves, one of which would survive.
export function collectKnownSecretValues(
  env: NodeJS.ProcessEnv = process.env,
  extra: ReadonlyArray<string | null | undefined> = [],
): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (!CREDENTIAL_ENV_NAME.test(name)) continue;
    if (!looksLikeACredentialValue(value)) continue;
    out.add(value.trim());
  }
  for (const value of extra) {
    const v = value?.trim();
    if (v && v.length >= MIN_KNOWN_VALUE_LEN) out.add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/// One pattern rule. `gate` is an optional second opinion on the captured
/// value, for the rules whose regex alone is too broad to act on.
interface Rule {
  kind: string;
  re: RegExp;
  /// Which capture group holds the credential itself. 0 = the whole match.
  /// Anything before it is re-emitted verbatim, so `api_key=` survives and
  /// only the value after it is replaced — the message still reads.
  ///
  /// INVARIANT: the credential group must be a SUFFIX of the whole match —
  /// nothing in the pattern may follow it. The replacement slices the prefix
  /// off by length rather than reassembling the groups, so a rule with a
  /// trailing group would silently drop the tail.
  group: number;
  gate?: (value: string) => boolean;
}

/// A 40-character base64-ish blob is the shape of an AWS secret access key. It
/// is ALSO the shape of a git SHA-1, which appears constantly in the very text
/// this scrubber sees (`res.error` from a failed git command). Requiring mixed
/// case rules out hex digests in either case while leaving real base64 alone —
/// 30 random bytes of base64 essentially always contains both cases.
function looksLikeBase64Secret(value: string): boolean {
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value)) return false;
  return shannonEntropy(value) >= MIN_ENTROPY_BITS;
}

/// Order is load-bearing. The specific formats run before the generic
/// assignment catch-all, so `api_key=AKIA…` is labelled `aws-access-key-id`
/// rather than the vaguer `generic-assignment`, and is counted exactly once.
const RULES: Rule[] = [
  {
    kind: 'pem-private-key',
    // Non-greedy body so two keys in one message are two matches, not one
    // giant one that swallows the prose between them.
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    group: 0,
  },
  { kind: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, group: 0 },
  { kind: 'github-token', re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, group: 0 },
  { kind: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, group: 0 },
  { kind: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, group: 0 },
  { kind: 'stripe-key', re: /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{16,}/g, group: 0 },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    group: 0,
  },
  {
    kind: 'bearer-token',
    // The word `Bearer` is kept so the reader can tell an auth header from a
    // stray blob; only the credential after it is replaced.
    re: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/g,
    group: 2,
  },
  {
    kind: 'aws-secret-access-key',
    // No lookbehind: the leading boundary is a real capture group that gets
    // re-emitted, which keeps this compiling under every target this repo
    // builds for.
    re: /(^|[^A-Za-z0-9+/=])([A-Za-z0-9+/]{40})(?![A-Za-z0-9+/=])/g,
    group: 2,
    gate: looksLikeBase64Secret,
  },
  {
    kind: 'generic-assignment',
    re: /\b(api[_-]?key|token|secret|password)(\s*[=:]\s*['"]?)([A-Za-z0-9+/_-]{16,})/gi,
    group: 3,
    gate: (v) => shannonEntropy(v) >= MIN_ENTROPY_BITS,
  },
];

function marker(kind: string): string {
  return `[REDACTED:${kind}]`;
}

/// Replace anything that looks like a live credential with a `[REDACTED:<kind>]`
/// marker, and say how many replacements were made.
///
/// Pure: same inputs, same output, no I/O, no clock, no environment. The caller
/// supplies `knownValues` (from `collectKnownSecretValues`) rather than this
/// function going and finding them, so it stays testable as a plain function.
///
/// The raw value is NEVER returned, logged, or embedded in the marker — the
/// count is the only thing that escapes, which is what lets the caller warn the
/// user that scrubbing happened without re-leaking what it scrubbed.
///
/// A marker cannot be re-matched by a later rule: every rule needs at least 16
/// contiguous characters from an alphanumeric-ish class, and the longest such
/// run inside `[REDACTED:aws-access-key-id]` is `REDACTED` (8).
export function redactSecrets(
  text: string,
  knownValues: readonly string[] = [],
): { text: string; redactedCount: number } {
  if (!text) return { text: text ?? '', redactedCount: 0 };
  let out = text;
  let redactedCount = 0;

  // Known values first: highest confidence, so they win the labelling race
  // against any pattern that would also have matched.
  for (const value of knownValues) {
    if (!value || value.length < MIN_KNOWN_VALUE_LEN) continue;
    if (!out.includes(value)) continue;
    // `split`/`join` rather than a regex: a credential can contain any of
    // `. * + ? ( ) [ ] \ $ ^ | { }`, and escaping it to build a pattern is a
    // bug waiting to happen for zero benefit.
    const parts = out.split(value);
    redactedCount += parts.length - 1;
    out = parts.join(marker('known-secret'));
  }

  for (const rule of RULES) {
    // A fresh RegExp per pass: the module-level literals carry `g`, so a shared
    // `lastIndex` would make a second call on the same rule start mid-string.
    const re = new RegExp(rule.re.source, rule.re.flags);
    out = out.replace(re, (match, ...groups) => {
      const captured = rule.group === 0 ? match : (groups[rule.group - 1] as string | undefined);
      if (captured === undefined) return match;
      if (rule.gate && !rule.gate(captured)) return match;
      redactedCount += 1;
      const prefixEnd = match.length - captured.length;
      // Everything the pattern matched BEFORE the credential is re-emitted, so
      // `Bearer ` and `api_key=` survive the replacement.
      return `${match.slice(0, prefixEnd)}${marker(rule.kind)}`;
    });
  }

  return { text: out, redactedCount };
}

/// What leaves the server for people to read — Slack messages, an ask's
/// answer, a file attached to a thread — scrubbed by the org's rule
/// (`OrgPolicy.redactSecrets`). Set once by the host that has the policy and
/// the stored secrets; unset (the desktop, a test) nothing is scrubbed here
/// beyond what each caller does for itself.
export interface OutboundScrub {
  enabled(): boolean;
  /// Values this server holds that must never be repeated, however they look:
  /// the stored secrets and the Slack tokens, on top of the environment's.
  known(): ReadonlyArray<string | null | undefined>;
  /// Whether this message is an ephemeral worker's (one holding a sensitive
  /// tool, shared/org/ephemeral.ts): personal data is scrubbed out of it
  /// too (`redactPersonalData`), whatever `enabled` says.
  personal?(ctx: OutboundContext): boolean;
  /// The most lines of code one message or source file may carry to people
  /// (`OrgPolicy.slackCodeLines`); past it, the code is kept out
  /// (`withholdCode`). 0 or absent: no limit.
  codeLines?(): number;
}

/// Where a message is going and who it is from, as far as its payload says.
export interface OutboundContext {
  channel?: string;
  threadTs?: string;
  /// The name it is posted under, when posted as a worker.
  username?: string;
  text?: string;
}

let outbound: OutboundScrub | null = null;

export function setOutboundScrub(scrub: OutboundScrub | null): void {
  outbound = scrub;
}

/// `text` as it may be shown to people. Unchanged when the rule is off.
export function scrubOutbound(text: string): string {
  if (!outbound || !text || !outbound.enabled()) return text;
  return redactSecrets(text, collectKnownSecretValues(process.env, outbound.known())).text;
}

/// Every `text` field in a Slack payload (blocks nest them), scrubbed. Only
/// `text`: an avatar URL or a button's value is not prose, and a long data
/// URL would read as a credential.
///
/// `method`: the Slack method it's for. An edit (`chat.update`) names the
/// message, not its thread, and carries no name to post under, so an
/// ephemeral worker's message is known by having been posted as one
/// (`notePosted`).
export function scrubOutboundText<T>(value: T, method?: string): T {
  if (!outbound) return value;
  const secrets = outbound.enabled();
  const personal = (method === 'chat.update' && personalPosts.has(postKey(value) ?? '')) || isPersonal(contextOf(value));
  const codeLines = codeLimit();
  if (!secrets && !personal && !codeLines) return value;
  const clean = (t: string) => {
    const once = secrets ? scrubOutbound(t) : t;
    const twice = personal ? redactPersonalData(once).text : once;
    return codeLines ? withholdCode(twice, codeLines).text : twice;
  };
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') return key === 'text' ? clean(v) : v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(value) as T;
}

/// A file about to be attached for people to read: scrubbed when it is text,
/// as it is otherwise. Binary files (images, office documents) pass through.
const TEXT_FILE = /\.(md|markdown|txt|csv|tsv|json|ya?ml|log|html?|xml|sql|sh|env|ini|toml|js|ts|py)$/i;
export function scrubOutboundFile(filename: string, bytes: Buffer, ctx: OutboundContext = {}): Buffer {
  if (!outbound) return bytes;
  // A source file longer than the org lets one message carry: its code stays
  // out of Slack, as a message's would.
  const codeLines = codeLimit();
  if (codeLines && CODE_FILE.test(filename)) {
    const lines = countLines(bytes.toString('utf8'));
    if (lines > codeLines) return Buffer.from(withheldNote(lines), 'utf8');
  }
  if (!TEXT_FILE.test(filename)) return bytes;
  const secrets = outbound.enabled();
  const personal = isPersonal(ctx);
  if (!secrets && !personal) return bytes;
  const text = bytes.toString('utf8');
  const once = secrets ? scrubOutbound(text) : text;
  const clean = personal ? redactPersonalData(once).text : once;
  return clean === text ? bytes : Buffer.from(clean, 'utf8');
}

// ---- code ------------------------------------------------------------------

/// Source files, as their names say. Not `.diff`: a run's changes go to the
/// people who may see them (an approval's thread, its manager's DM).
const CODE_FILE = /\.(js|jsx|mjs|cjs|ts|tsx|py|go|java|kt|kts|rb|rs|c|cc|cpp|h|hpp|cs|php|swift|scala|sql|sh|bash|vue|svelte|tf)$/i;

function codeLimit(): number {
  try {
    const n = outbound?.codeLines?.() ?? 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch {
    return 0;
  }
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

function withheldNote(lines: number): string {
  return `[${lines} lines of code kept out of Slack by the org's rules. The full answer is in the console.]`;
}

/// `text` with its fenced code blocks emptied when, together, they run past
/// `limit` lines: each block keeps its fence and says how much it held.
/// Prose stays. Under the limit, unchanged. Counts only fenced code: code
/// pasted without fences reads as prose here, and the ground rules and
/// audiences are what stand behind this.
export function withholdCode(text: string, limit: number): { text: string; withheld: number } {
  if (!text || limit <= 0 || !text.includes('```')) return { text, withheld: 0 };
  const FENCE = /```([^\n`]*)\n([\s\S]*?)```/g;
  let total = 0;
  for (const m of text.matchAll(FENCE)) total += countLines(m[2]);
  if (total <= limit) return { text, withheld: 0 };
  return { text: text.replace(FENCE, (_m, lang: string, body: string) => `\`\`\`${lang}\n${withheldNote(countLines(body))}\n\`\`\``), withheld: total };
}

/// Messages posted as an ephemeral worker's, by channel and ts, so an edit
/// of one is scrubbed as the message was. The newest few thousand.
const personalPosts = new Set<string>();
const MAX_PERSONAL_POSTS = 5000;

function postKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  return typeof v.channel === 'string' && typeof v.ts === 'string' ? `${v.channel}:${v.ts}` : null;
}

/// A message Slack took (`chat.postMessage`'s body and the `channel` and
/// `ts` it answered with): remembered when it was an ephemeral worker's.
export function notePosted(body: unknown, posted: { channel?: unknown; ts?: unknown }): void {
  if (!outbound || typeof posted.channel !== 'string' || typeof posted.ts !== 'string') return;
  if (!isPersonal(contextOf(body))) return;
  personalPosts.add(`${posted.channel}:${posted.ts}`);
  if (personalPosts.size > MAX_PERSONAL_POSTS) personalPosts.delete(personalPosts.values().next().value!);
}

function isPersonal(ctx: OutboundContext): boolean {
  try {
    return !!outbound?.personal?.(ctx);
  } catch {
    // Unsure whose message it is: scrub. A redacted email costs a reader
    // little; a customer's leaked into Slack can't be taken back.
    return true;
  }
}

/// The context a Slack payload carries about itself.
function contextOf(value: unknown): OutboundContext {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' ? x : undefined);
  return {
    channel: str(v.channel) ?? str(v.channel_id),
    threadTs: str(v.thread_ts) ?? str(v.ts),
    username: str(v.username),
    text: str(v.text),
  };
}

// ---- personal data -----------------------------------------------------------

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/// Same shape and invariant as `RULES` (the value is a suffix of the match).
/// Order matters: a card number would otherwise read as a phone number.
const PERSONAL_RULES: Rule[] = [
  // Starts only where a run of address characters starts, and the part
  // before the @ is at most 64 long (RFC 5321): a long run with no @ in it
  // (a minified line, a hash) is read once, not once per character.
  { kind: 'email', re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, group: 0 },
  {
    kind: 'card-number',
    re: /(^|[^\d])(\d(?:[ -]?\d){12,18})(?!\d)/g,
    group: 2,
    gate: (v) => luhn(v.replace(/[ -]/g, '')),
  },
  {
    kind: 'phone',
    // 10–15 digits with the separators people write them with. Needs a
    // separator or a leading +, so an id or a timestamp is left alone.
    re: /(^|[^\w+])(\+?\(?\d[\d\s().-]{8,20}\d)(?![\w])/g,
    group: 2,
    gate: (v) => {
      const n = v.replace(/\D/g, '').length;
      return n >= 10 && n <= 15 && (/^\+/.test(v) || /[\s().-]/.test(v)) && !/^\d{4}-\d{2}-\d{2}/.test(v);
    },
  },
];

/// Personal data (email addresses, card numbers, phone numbers) replaced
/// with `[REDACTED:<kind>]`. For what an ephemeral worker says: it may have
/// read a customer's details, and its message must not repeat them. Matches
/// shapes, not meaning — a free-text answer is not caught here, which is why
/// such a worker's conversation is also purged (org/ephemeralPurge.ts).
export function redactPersonalData(text: string): { text: string; redactedCount: number } {
  if (!text) return { text: text ?? '', redactedCount: 0 };
  return applyRules(text, PERSONAL_RULES);
}

function applyRules(text: string, rules: readonly Rule[]): { text: string; redactedCount: number } {
  let out = text;
  let redactedCount = 0;
  for (const rule of rules) {
    const re = new RegExp(rule.re.source, rule.re.flags);
    out = out.replace(re, (match, ...groups) => {
      const captured = rule.group === 0 ? match : (groups[rule.group - 1] as string | undefined);
      if (captured === undefined) return match;
      if (rule.gate && !rule.gate(captured)) return match;
      redactedCount += 1;
      return `${match.slice(0, match.length - captured.length)}${marker(rule.kind)}`;
    });
  }
  return { text: out, redactedCount };
}
