import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureScratchFolder } from './scratchFolder';

describe('ensureScratchFolder', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-scratch-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('creates the folder, and keeps what is in it the next time', () => {
    const dir = path.join(root, 'nested', 'scratch');
    expect(ensureScratchFolder(dir)).toEqual({ ok: true, path: dir });
    fs.writeFileSync(path.join(dir, 'notes.md'), 'keep me');
    expect(ensureScratchFolder(dir)).toEqual({ ok: true, path: dir });
    expect(fs.readFileSync(path.join(dir, 'notes.md'), 'utf-8')).toBe('keep me');
  });

  it('reports a folder it cannot make', () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    expect(ensureScratchFolder(path.join(file, 'scratch')).ok).toBe(false);
  });
});
