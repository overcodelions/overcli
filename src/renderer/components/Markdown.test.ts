// @vitest-environment jsdom
//
// renderMarkdownHtml runs marked + DOMPurify, so it needs a DOM.

import { describe, expect, it } from 'vitest';
import { isolateStrippedTags, localPathFromHref, renderMarkdownHtml } from './Markdown';

describe('renderMarkdownHtml', () => {
  it('keeps a reply that is only disallowed raw HTML visible', () => {
    // A flow step's bare pointer: `marked` emits it as a raw HTML block,
    // DOMPurify drops the element, and a self-closing tag leaves no children
    // — so without the fallback the bubble renders empty.
    const html = renderMarkdownHtml(
      '<output name="release_readiness_report.md" file="draft.md" />',
    );
    expect(html).toContain('release_readiness_report.md');
    expect(html).toContain('draft.md');
    // Escaped, not live markup.
    expect(html).not.toMatch(/<output\b/);
  });

  it('renders ordinary markdown unchanged by the fallback', () => {
    const html = renderMarkdownHtml('# Heading\n\nSome **bold** text.');
    expect(html).toContain('<h1');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('# Heading</code>');
  });

  it('does not fall back for an image-only reply', () => {
    const html = renderMarkdownHtml('![alt](https://example.com/a.png)');
    expect(html).toContain('<img');
  });

  it('leaves an empty source empty', () => {
    expect(renderMarkdownHtml('   ').trim()).toBe('');
  });

  it('still strips genuinely dangerous HTML', () => {
    const html = renderMarkdownHtml('<script>alert(1)</script>');
    expect(html).not.toMatch(/<script/);
  });
});

describe('tags wrapped around markdown', () => {
  it('parses the paragraph directly under an <output> tag', () => {
    const html = renderMarkdownHtml(
      'Done.\n\n<output name="pr_url">\n**Branch:** https://example.com/b\n**Into:** `master`\n\n- one\n</output>\nAfter **that**.',
    );
    expect(html).toContain('<strong>Branch:</strong>');
    expect(html).toContain('href="https://example.com/b"');
    expect(html).toContain('<br>');
    expect(html).toContain('<code>master</code>');
    expect(html).toContain('<strong>that</strong>');
    expect(html).not.toContain('**');
    expect(html).not.toContain('output');
  });

  it('leaves tags inside a code fence untouched', () => {
    const source = '```\n<output name="x">\nbody\n</output>\n```';
    expect(isolateStrippedTags(source)).toBe(source);
  });

  it('leaves tags we render as HTML blocks', () => {
    const source = '<div>\n**raw**\n</div>';
    expect(isolateStrippedTags(source)).toBe(source);
  });
});

describe('inline code file paths', () => {
  it('links an absolute path to a dotfile with an unlisted extension', () => {
    const html = renderMarkdownHtml('put them in `/Users/me/.overcli/worktrees/acme/WOW-1/.env.chat`:');
    expect(html).toContain('data-path="/Users/me/.overcli/worktrees/acme/WOW-1/.env.chat"');
  });

  it('links an absolute path with spaces', () => {
    const html = renderMarkdownHtml('in `/Users/me/Library/Application Support/Overcli/coordinators/abc-1/WOW-1-steps.md`.');
    expect(html).toContain('data-path="/Users/me/Library/Application Support/Overcli/coordinators/abc-1/WOW-1-steps.md"');
  });

  it('links a home-relative path with a line suffix', () => {
    expect(renderMarkdownHtml('`~/acme/Dockerfile.dev:12`')).toContain('class="file-path"');
  });

  it('leaves routes and bare names as plain code', () => {
    expect(renderMarkdownHtml('`/api/users`')).not.toContain('file-path');
    expect(renderMarkdownHtml('`.env.chat`')).not.toContain('file-path');
  });

  it('links bare names with data and document extensions', () => {
    expect(renderMarkdownHtml('wrote `acme-test-dataset.sql` here')).toContain('data-path="acme-test-dataset.sql"');
    expect(renderMarkdownHtml('`out/rows.ndjson`')).toContain('class="file-path"');
    expect(renderMarkdownHtml('`report.csv`')).toContain('class="file-path"');
  });

  it('leaves property accesses that look like filenames as plain code', () => {
    expect(renderMarkdownHtml('`console.log`')).not.toContain('file-path');
    expect(renderMarkdownHtml('`process.env`')).not.toContain('file-path');
    expect(renderMarkdownHtml('`field_definition.field_type`')).not.toContain('file-path');
  });
});

describe('local file links from codex', () => {
  it('turns an absolute path link with spaces into a file chip', () => {
    const html = renderMarkdownHtml('[Open the plan](</Users/me/Library/Application Support/x/plan.md>)');
    expect(html).toContain('class="file-path"');
    expect(html).toContain('data-path="/Users/me/Library/Application Support/x/plan.md"');
  });

  it('decodes percent-encoded and file:// hrefs, keeping line anchors', () => {
    expect(localPathFromHref('file:///Users/me/App%20Support/a.pdf#L3-L9')).toBe('/Users/me/App Support/a.pdf:3-9');
    expect(localPathFromHref('https://example.com/a.md')).toBeNull();
  });

  it('rewrites codex-file-citation directives into clickable chips', () => {
    const html = renderMarkdownHtml(
      '- :codex-file-citation{path="/Users/me/Application Support/w/guide.pdf" line_start=2 line_end=4}',
    );
    expect(html).not.toContain('codex-file-citation');
    expect(html).toContain('data-path="/Users/me/Application Support/w/guide.pdf:2-4"');
    expect(html).toContain('guide.pdf:2-4');
  });
});
