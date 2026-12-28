import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ dir: '', answer: () => {} }));
vi.mock('electron', () => ({
  app: { getPath: () => electron.dir },
  Notification: class {},
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => Buffer.from(s),
    decryptStringAsync: (b: Buffer) => new Promise((r) => { electron.answer = () => r({ result: b.toString() }); }),
  },
}));

describe('unlocking stored secrets at launch', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    electron.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-host-'));
    const entries = { token: Buffer.from('s').toString('base64') };
    fs.writeFileSync(path.join(electron.dir, 'flows-registry-auth.json'), JSON.stringify({ entries }));
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(electron.dir, { recursive: true, force: true });
  });

  it('says so when the keychain answers after the app stopped waiting', async () => {
    const { unlockStoredSecrets } = await import('./hostElectron');
    const late = vi.fn();
    const opening = unlockStoredSecrets(late);
    await vi.advanceTimersByTimeAsync(15_000);
    await opening;
    expect(late).not.toHaveBeenCalled();
    electron.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(late).toHaveBeenCalledOnce();
  });

  it('stays quiet when it answers in time', async () => {
    const { unlockStoredSecrets } = await import('./hostElectron');
    const late = vi.fn();
    const opening = unlockStoredSecrets(late);
    await vi.advanceTimersByTimeAsync(10);
    electron.answer();
    await opening;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(late).not.toHaveBeenCalled();
  });
});
