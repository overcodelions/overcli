import { describe, expect, it } from 'vitest';
import { Keychain, inOrder } from './keychain';

const seal = (plain: string) => Buffer.from(`enc:${plain}`).toString('base64');
const storage = (available = true) => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`),
  decryptStringAsync: async (buf: Buffer) => {
    const text = buf.toString();
    if (!text.startsWith('enc:')) throw new Error('different keychain');
    return { result: text.slice(4) };
  },
});

describe('Keychain', () => {
  it('reads synchronously once unlocked, and says why one would not open', async () => {
    const k = new Keychain(storage());
    expect([k.available(), k.missing()]).toEqual([false, false]);
    expect(() => k.decrypt(seal('a'))).toThrow(/not been unlocked/);
    const foreign = Buffer.from('other').toString('base64');
    await k.unlock([seal('a'), foreign]);
    expect(k.available()).toBe(true);
    expect(k.decrypt(seal('a'))).toBe('a');
    expect(() => k.decrypt(foreign)).toThrow('different keychain');
  });

  it('can read back what it just encrypted', async () => {
    const k = new Keychain(storage());
    expect(k.decrypt(await k.encrypt('new'))).toBe('new');
  });

  it('tells no keychain from not asked yet', async () => {
    const k = new Keychain(storage(false));
    await k.unlock([seal('a')]);
    expect([k.available(), k.missing()]).toEqual([false, true]);
  });
});

it('inOrder keeps a slow job ahead of a quick one, and outlives a failure', async () => {
  const run = inOrder();
  const seen: string[] = [];
  const slow = run(async () => { await new Promise((r) => setTimeout(r, 10)); seen.push('save'); });
  const bad = run(async () => { throw new Error('x'); });
  const quick = run(async () => { seen.push('clear'); });
  await expect(bad).rejects.toThrow('x');
  await Promise.all([slow, quick]);
  expect(seen).toEqual(['save', 'clear']);
});
