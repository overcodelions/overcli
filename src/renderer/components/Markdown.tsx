import { useEffect, useMemo, useRef, useState } from 'react';
import { marked, Renderer } from 'marked';
import hljs from 'highlight.js';
import DOMPurify from 'dompurify';
import { mermaidPlaceholderHtml } from '../mermaid';
import { fenceStrayDiffs } from '../diffFencing';

// hljs-produced <span class="hljs-...">, <code class="file-path" data-path="…">,
// and standard markdown tags are the only HTML we generate. Everything else
// (script, iframe, object, on* handlers, javascript: URLs) is stripped so a
// malicious CLAUDE.md, tool result, or model output can't XSS the renderer.
const SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    'a', 'b', 'blockquote', 'br', 'button', 'code', 'del', 'div', 'em', 'h1',
    'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 's',
    'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr',
    'ul',
  ],
  ALLOWED_ATTR: [
    'href', 'title', 'alt', 'src', 'class', 'data-path', 'data-mermaid-key', 'type',
    'aria-label',
  ],
  ALLOWED_URI_REGEXP: /^(?:https?|mailto|tel):/i,
};

// Configure `marked` once per module load. Code fences go through
// highlight.js; the theme stylesheet (github-dark) imported from the
// renderer entry provides the palette.
marked.setOptions({
  breaks: true,
  gfm: true,
});

/// Bare and relative names only link when the extension is one that reads as a
/// file, not as a property access: `queries.sql` is a file, `console.log` and
/// `process.env` are code. So `log`, `env`, `lock` and `properties` stay off
/// this list on purpose.
const FILE_PATH_RE = /^[a-zA-Z0-9_.\-/]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|ipynb|rs|go|swift|kt|kts|java|scala|gradle|rb|php|c|cc|h|cpp|hpp|cs|dart|lua|ex|exs|md|mdx|rst|txt|json|jsonl|ndjson|yaml|yml|toml|ini|cfg|conf|xml|html|css|scss|less|sh|bash|zsh|sql|csv|tsv|proto|graphql|gql|tf|hcl|svg|png|jpe?g|gif|webp|pdf|docx|xlsx|pptx)(?::\d+(?:[-:]\d+)?)?$/i;
/// Absolute or home-relative paths are unambiguous enough to link whatever
/// the extension — `.env.chat`, `Dockerfile.dev`, `.overcli/config`. The last
/// segment still needs a dot so a bare route like `/api/users` stays code.
/// Spaces are allowed for macOS folders like `Application Support`.
const ABS_FILE_PATH_RE = /^(?:\/|~\/)[\w.\-@+/ ]*\/[\w\-@+ ]*\.[\w.\-@+]+(?::\d+(?:[-:]\d+)?)?$/;

/// Resolve a markdown link href to a local file path, or null when it's a real
/// web link. Codex links files by absolute path (`[Plan](/Users/me/Library/
/// Application Support/…/plan.md)`), often percent-encoded or `file://`-
/// prefixed, and with spaces FILE_PATH_RE won't accept — DOMPurify then
/// strips the non-http href and the link renders dead. `#L12` / `#L12-L20`
/// anchors become the `:12-20` suffix openPathWithHighlight understands.
export function localPathFromHref(href: string): string | null {
  let target = href.trim();
  if (/^file:\/\//i.test(target)) target = target.replace(/^file:\/\//i, '');
  else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  if (target.startsWith('#')) return null;
  try {
    target = decodeURI(target);
  } catch {
    // Malformed escape — use the href as written.
  }
  const anchor = target.match(/#L(\d+)(?:-L?(\d+))?$/);
  if (anchor) {
    target = target.slice(0, anchor.index) + `:${anchor[1]}${anchor[2] ? `-${anchor[2]}` : ''}`;
  }
  if (FILE_PATH_RE.test(target)) return target;
  if (/^(?:\/|~\/|\.{1,2}\/)/.test(target)) return target;
  return null;
}

/// Codex cites files with a directive the CLI renders itself —
/// `:codex-file-citation{path="/abs/file.md" line_start=3 line_end=9}` — which
/// `marked` passes through as literal text. Rewrite each into a markdown link
/// labelled with the file's basename so it renders as a clickable file chip.
const CODEX_CITATION_RE = /:codex-file-citation\{([^}]*)\}/g;

export function rewriteCodexFileCitations(source: string): string {
  if (!source.includes(':codex-file-citation{')) return source;
  return source.replace(CODEX_CITATION_RE, (whole, attrs: string) => {
    const attr = (name: string) =>
      attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"']+))`));
    const pathMatch = attr('path');
    const path = pathMatch ? (pathMatch[1] ?? pathMatch[2] ?? pathMatch[3]) : '';
    if (!path) return whole;
    const start = attr('line_start');
    const end = attr('line_end');
    const startLine = start ? (start[1] ?? start[2] ?? start[3]) : '';
    const endLine = end ? (end[1] ?? end[2] ?? end[3]) : '';
    const lines = startLine ? `:${startLine}${endLine && endLine !== startLine ? `-${endLine}` : ''}` : '';
    const name = path.split('/').filter(Boolean).pop() ?? path;
    const label = name.replace(/([\\`*_[\]])/g, '\\$1');
    return `[${label}${lines}](<${path}${lines}>)`;
  });
}

/// A tag alone on its line opens a CommonMark HTML block that runs to the next
/// blank line, so in `<output name="pr_url">\n**Branch:** …` the first paragraph
/// is never parsed as markdown. DOMPurify then drops the tag, leaving literal
/// asterisks with no visible cause. Pad tags we'd strip anyway with blank lines
/// so the text around them parses. Tags we render keep their HTML-block meaning,
/// and fenced code is left alone.
const LONE_TAG_RE = /^ {0,3}<\/?([a-z][\w-]*)(?:\s[^<>]*)?\/?>[ \t]*$/i;

export function isolateStrippedTags(source: string): string {
  if (!source.includes('<')) return source;
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of source.split(/\r?\n/)) {
    const marker = line.match(/^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
    } else if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = marker[1];
    } else {
      const tag = line.match(LONE_TAG_RE);
      if (tag && !SANITIZE_CONFIG.ALLOWED_TAGS.includes(tag[1].toLowerCase())) {
        out.push('', line, '');
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

interface RenderMarkdownOptions {
  enableFilePathLinks?: boolean;
  escapeRawHtml?: boolean;
  /// Emit an empty keyed <div> for ```mermaid fences instead of a code block,
  /// for a caller that will splice rendered SVG in afterwards (see
  /// `applyMermaidDiagrams`). Off everywhere else, so a mermaid fence stays a
  /// readable code block and this function stays sync and cacheable.
  mermaidPlaceholders?: boolean;
}

/// Bounded cache of rendered HTML keyed by (options + source). marked +
/// hljs + DOMPurify is ms-scale per bubble, and that work was repeated every
/// time a bubble mounted — opening a flow run, and especially switching steps
/// (ChatView re-keys Virtuoso on conversationId, remounting and re-rendering
/// every visible bubble from scratch). Message text in history is immutable,
/// so the same source always yields the same HTML: cache it. Insertion-order
/// eviction caps memory — streaming bubbles produce a new source every ~80ms
/// (each a distinct key), so without a bound the map would grow unbounded.
const MARKDOWN_HTML_CACHE = new Map<string, string>();
const MARKDOWN_HTML_CACHE_MAX = 400;

export function renderMarkdownHtml(
  source: string,
  options: RenderMarkdownOptions = {},
): string {
  const { enableFilePathLinks = true, escapeRawHtml = false, mermaidPlaceholders = false } = options;
  const cacheKey = `${enableFilePathLinks ? 1 : 0}${escapeRawHtml ? 1 : 0}${mermaidPlaceholders ? 1 : 0}\n${source ?? ''}`;
  const cached = MARKDOWN_HTML_CACHE.get(cacheKey);
  if (cached !== undefined) {
    // Refresh recency: delete + re-set moves it to the end of insertion order
    // so the hottest entries survive eviction.
    MARKDOWN_HTML_CACHE.delete(cacheKey);
    MARKDOWN_HTML_CACHE.set(cacheKey, cached);
    return cached;
  }
  const html = renderMarkdownHtmlUncached(source, enableFilePathLinks, escapeRawHtml, mermaidPlaceholders);
  MARKDOWN_HTML_CACHE.set(cacheKey, html);
  if (MARKDOWN_HTML_CACHE.size > MARKDOWN_HTML_CACHE_MAX) {
    // Evict the oldest (first-inserted) entry.
    const oldest = MARKDOWN_HTML_CACHE.keys().next().value;
    if (oldest !== undefined) MARKDOWN_HTML_CACHE.delete(oldest);
  }
  return html;
}

function renderMarkdownHtmlUncached(
  source: string,
  enableFilePathLinks: boolean,
  escapeRawHtml: boolean,
  mermaidPlaceholders: boolean,
): string {
  const renderer = new Renderer();

  renderer.codespan = ({ text }) => {
    if (enableFilePathLinks && (FILE_PATH_RE.test(text) || ABS_FILE_PATH_RE.test(text))) {
      const escaped = escapeHtml(text);
      return `<code class="file-path" data-path="${escapeAttr(text)}">${escaped}</code>`;
    }
    return `<code>${escapeHtml(text)}</code>`;
  };

  // Markdown links whose href is itself a file path — codex collab loves
  // to emit `[src/foo.ts](src/foo.ts)` — render as the same chip-style
  // <code class="file-path"> as a bare codespan would. Avoids redundant
  // underline+color styling on something that's already obviously a link,
  // and routes clicks through the existing openFile handler. Real http(s)
  // links fall through to the default <a> renderer.
  if (enableFilePathLinks) {
    renderer.link = ({ href, text }) => {
      const target = typeof href === 'string' ? href : '';
      const label = escapeHtml(typeof text === 'string' ? text : target);
      const localPath = target ? localPathFromHref(target) : null;
      if (localPath) {
        return `<code class="file-path" data-path="${escapeAttr(localPath)}">${label}</code>`;
      }
      const safeHref = target ? escapeAttr(target) : '';
      return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    };
  }

  renderer.code = ({ text, lang }) => {
    const language = lang?.match(/\S+/)?.[0];

    if (mermaidPlaceholders && language === 'mermaid' && text.trim()) {
      return mermaidPlaceholderHtml(text);
    }

    const escapedLanguage = language ? ` language-${escapeAttr(language)}` : '';

    const copyButton = `<button type="button" class="code-copy" aria-label="Copy code">copy</button>`;

    if (language && hljs.getLanguage(language)) {
      try {
        const highlighted = hljs.highlight(text, {
          language,
          ignoreIllegals: true,
        }).value;
        return `<div class="code-block">${copyButton}<pre><code class="hljs${escapedLanguage}">${highlighted}</code></pre></div>\n`;
      } catch {
        // Fall through to plain escaped code below.
      }
    }

    return `<div class="code-block">${copyButton}<pre><code class="hljs${escapedLanguage}">${escapeHtml(text)}</code></pre></div>\n`;
  };

  if (escapeRawHtml) {
    renderer.html = ({ text, block }) =>
      block ? `<pre><code>${escapeHtml(text)}</code></pre>` : escapeHtml(text);
  }

  const fenced = fenceStrayDiffs(source ?? '');
  // Escaped tags are shown, not stripped, so they stay with their content.
  const isolated = escapeRawHtml ? fenced : isolateStrippedTags(fenced);
  const prepared = enableFilePathLinks ? rewriteCodexFileCitations(isolated) : isolated;
  const raw = marked.parse(prepared, { async: false, renderer }) as string;
  const clean = DOMPurify.sanitize(raw, SANITIZE_CONFIG) as string;

  // A reply made entirely of HTML we don't allow sanitizes down to nothing,
  // and the bubble renders as silence — the model said something, the UI
  // showed a blank box. The case that hits users is a flow step answering
  // with only its `<output name="…" file="…" />` pointer: `marked` treats a
  // lone unknown tag as a raw HTML block, DOMPurify drops the element, and
  // a self-closing tag has no children to keep. Re-render with raw HTML
  // escaped so the text is visible rather than gone. Guarded on
  // `escapeRawHtml` so this can only recurse once.
  //
  // Empty output is the whole test: anything that renders — text, an <img>,
  // an <hr>, the keyed placeholder div a mermaid diagram is spliced into
  // later — leaves non-whitespace behind here. Inspecting the HTML any more
  // closely than that (stripping tags, or parsing it into a probe element)
  // buys nothing and costs a second parse of every bubble we render.
  if (!escapeRawHtml && (source ?? '').trim().length > 0 && clean.trim().length === 0) {
    return renderMarkdownHtmlUncached(source, enableFilePathLinks, true, mermaidPlaceholders);
  }
  return clean;
}

/// Render a single assistant / review bubble's markdown as HTML. We purposely
/// do this with marked + dangerouslySetInnerHTML instead of react-markdown
/// because the latter's component tree for deeply nested lists is part of
/// what we were fighting in the Swift port — one big memoized HTML string
/// lets the browser's layout engine do its best work.
export function Markdown({ source, onOpenPath }: { source: string; onOpenPath?: (path: string) => void }) {
  // marked + hljs + DOMPurify is ~ms-scale on long bubbles, and the
  // streaming assistant text updates with every token. Re-parsing on
  // each chunk saturates the main thread and stalls the composer.
  // Throttling the input to ~80ms (~12 fps) keeps streaming legible
  // while leaving cycles for typing/scroll. Trailing edge always
  // fires so the final value is fully rendered.
  const throttled = useThrottledValue(source, 80);
  const html = useMemo(() => renderMarkdownHtml(throttled), [throttled]);

  return (
    <div
      className="md select-text"
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.classList.contains('file-path') && onOpenPath) {
          const p = target.getAttribute('data-path');
          if (p) onOpenPath(p);
          return;
        }
        if (target.classList.contains('code-copy')) {
          const code = target.parentElement?.querySelector('code');
          const text = code?.textContent ?? '';
          if (!text) return;
          navigator.clipboard.writeText(text);
          const prev = target.textContent;
          target.textContent = 'copied';
          target.classList.add('is-copied');
          window.setTimeout(() => {
            target.textContent = prev ?? 'copy';
            target.classList.remove('is-copied');
          }, 1200);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function useThrottledValue<T>(value: T, intervalMs: number): T {
  const [shown, setShown] = useState(value);
  const lastEmitRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef(value);
  latestRef.current = value;

  useEffect(() => {
    const now = performance.now();
    const elapsed = now - lastEmitRef.current;
    if (elapsed >= intervalMs) {
      lastEmitRef.current = now;
      setShown(value);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    } else if (timerRef.current == null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        lastEmitRef.current = performance.now();
        setShown(latestRef.current);
      }, intervalMs - elapsed);
    }
  }, [value, intervalMs]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  return shown;
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
