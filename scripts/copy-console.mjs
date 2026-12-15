#!/usr/bin/env node
// Copies the org console's files (src/cli/console) next to the compiled
// loader (dist/cli/console). tsc copies no assets. Run by `npm run build:main`;
// `--watch` keeps copying for `npm run dev:tsc`, so `dev:serve` restarts on an
// edit to a piece as it does for a .ts file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const from = path.join(root, 'src/cli/console');
const to = path.join(root, 'dist/cli/console');

function copy() {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}

copy();
if (process.argv.includes('--watch')) {
  let timer = null;
  fs.watch(from, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        copy();
        console.log('console files copied');
      } catch (err) {
        console.error(`console files not copied: ${err.message}`);
      }
    }, 100);
  });
  console.log(`watching ${path.relative(root, from)}`);
}
