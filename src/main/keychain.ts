// The OS keychain behind an async API, with reads that stay synchronous.
//
// Electron only offers encryption as promises now, but a secret is read in
// places that can't wait: building a service's environment, masking a log
// line, putting a header on a request. So stored values are unlocked up front
// (`unlock`, at launch and whenever the pane looks) and `decrypt` answers from
// what was unlocked. Writing is async all the way.
//
// No electron import, so a test can hand it a stand-in.

export interface AsyncSafeStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string }>;
}

export class Keychain {
  /// Undefined until asked: "don't know yet" is not "there isn't one".
  private usable: boolean | undefined;
  private readonly opened = new Map<string, string>();
  private readonly refused = new Map<string, string>();

  constructor(private readonly storage: AsyncSafeStorage) {}

  /// Find out whether there is a keychain, and open these. One that won't open
  /// is remembered with its reason, for `decrypt` to throw.
  async unlock(ciphertexts: readonly string[] = []): Promise<void> {
    if (!this.usable) this.usable = await this.storage.isAsyncEncryptionAvailable().catch(() => false);
    if (!this.usable) return;
    await Promise.all(
      ciphertexts.map(async (cipher) => {
        if (this.opened.has(cipher)) return;
        try {
          const { result } = await this.storage.decryptStringAsync(Buffer.from(cipher, 'base64'));
          this.opened.set(cipher, result);
          this.refused.delete(cipher);
        } catch (err) {
          this.refused.set(cipher, err instanceof Error ? err.message : String(err));
        }
      }),
    );
  }

  /// True once a keychain is known to be there.
  available(): boolean {
    return this.usable === true;
  }

  /// Asked, and there is none.
  missing(): boolean {
    return this.usable === false;
  }

  async encrypt(plain: string): Promise<string> {
    await this.unlock();
    const cipher = (await this.storage.encryptStringAsync(plain)).toString('base64');
    this.opened.set(cipher, plain);
    return cipher;
  }

  decrypt(cipher: string): string {
    const plain = this.opened.get(cipher);
    if (plain === undefined) throw new Error(this.refused.get(cipher) ?? 'It has not been unlocked yet.');
    return plain;
  }
}

/// Runs jobs one at a time, in the order asked. Encrypting takes a moment, and
/// a value cleared after it was saved must not be overtaken by the save.
export function inOrder(): <T>(job: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (job) => {
    const next = last.then(job, job);
    last = next.catch(() => {});
    return next;
  };
}
