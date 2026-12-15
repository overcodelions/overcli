// The web console `overcli serve --control` serves at /.
//
// Its script and styles are plain files in ./console, joined here once at
// startup: js/ in the order of JS_PIECES, css/console.css with the two themes
// filled in. No framework and no build step: the page is a handful of views
// over the /api routes, and a dependency-free page is one less thing to audit
// on a box that holds the org's workers. `npm run build:main` copies
// ./console next to the compiled file (scripts/copy-console.mjs).
//
// The pieces run as ONE script inside one function, top to bottom: they share
// a scope, a `var` runs where it stands, and a function named twice is the
// last one. Never reorder JS_PIECES. Each piece is written one indent level
// out; the IIFE's indent is put back here, so the page is byte for byte what
// it was as one file.
//
// Every value from the server is set as text (`textContent` through `h`),
// never parsed as HTML: worker names, job descriptions and questions are
// written by models and by other people.
//
// The look: workers are staff, so names are set in a book serif, like a
// directory; amber means "a person is needed" and is used for nothing else;
// teal is the action that sends work forward. Light and dark follow the OS
// unless the person picks one. No web fonts — the CSP allows nothing off the
// box — so the serif is whichever good one the OS has.

import fs from 'node:fs';
import path from 'node:path';
import { PORTRAIT_TINTS } from '../shared/flows/avatars';

/// In run order. A new piece goes where its code has to run.
export const JS_PIECES = [
  '00-core',
  '01-sign-in',
  '02-shell',
  '03-the-chromes-context',
  '04-whats-moving-everywhere',
  '05-shared-pieces',
  '06-schedules',
  '07-today',
  '08-work',
  '09-workers',
  '10-a-workers-work-as-threads',
  '11-processes',
  '12-comments-on-a-team-tasks-work',
  '13-one-team',
  '14-a-teams-talk-about-its-pack',
  '15-org-chart',
  '16-hire',
  '17-connect',
  '18-people',
  '19-join',
  '20-pair',
  '21-admin',
  '22-slack',
  '23-rules',
  '24-decision-log',
  '25-org-history',
  '26-library',
  '27-reports',
  '28-triggers',
  '29-setup',
  '30-tools',
] as const;

/// Beside the compiled file; the source tree's copy when run from a build
/// that skipped the copy step (a stale dist/ in development).
function consoleDir(): string {
  const candidates = [path.join(__dirname, 'console'), path.join(__dirname, '../../src/cli/console')];
  const found = candidates.find((d) => fs.existsSync(path.join(d, 'js', `${JS_PIECES[0]}.js`)));
  if (!found) throw new Error(`The console's files are missing (looked in ${candidates.join(', ')}). Run npm run build:main.`);
  return found;
}
const DIR = consoleDir();
const read = (rel: string): string => fs.readFileSync(path.join(DIR, rel), 'utf8');

/// A piece back at the IIFE's indent: two spaces on every line with text.
const indent = (code: string): string => code.replace(/^(?=.)/gm, '  ');

export function joinConsoleJs(piece: (name: string) => string): string {
  const body = JS_PIECES.map((n) => indent(piece(n))).join('');
  return `\n(function () {\n  'use strict';\n${body}  render();\n})();\n`;
}

export function joinConsoleCss(file: (name: string) => string): string {
  const theme = (name: string): string => file(`theme-${name}.css`).replace(/\n$/, '');
  return `\n${file('console.css')}`.replace(/\/\*@theme (dark|light)\*\//g, (_, name: string) => theme(name));
}

/// overgo's mark for small places — the tab, the sidebar — served at
/// /icon.svg: overcli's overline with an arrow under it in place of the
/// chevron, so the org product reads as one family with the app. The sidebar
/// draws the same shape inline.
export const CONSOLE_ICON = `<svg width="64" height="64" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#efefeb"/></linearGradient></defs>
<rect x="0.5" y="0.5" width="31" height="31" rx="7" fill="url(#g)" stroke="#000" stroke-opacity="0.14"/>
<path d="M10 9.5h12" stroke="#111113" stroke-width="3" stroke-linecap="round"/>
<path d="M10 19h11.5M17 14.5l4.5 4.5-4.5 4.5" fill="none" stroke="#111113" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

export const CONSOLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>overgo</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/console.css">
</head>
<body>
<div id="app"></div>
<script src="/console.js"></script>
</body>
</html>
`;

export const CONSOLE_CSS = joinConsoleCss((name) => read(`css/${name}`));

export const CONSOLE_JS = joinConsoleJs((name) => read(`js/${name}.js`)).replace('/*@PORTRAIT_TINTS*/{}', () => JSON.stringify(PORTRAIT_TINTS));
