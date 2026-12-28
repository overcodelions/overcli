// The desktop app's host. The only file in the headless seam that imports
// electron, so `src/cli/*` can be proven free of it by never importing this.
//
// The secret store used to live in `flows/registryAuth.ts`. It moved here
// because "encrypt with safeStorage, fall back to base64 when the platform has
// no keychain" is a statement about THIS host, not about registry tokens —
// the headless host answers the same question with an environment variable.

import fs from 'node:fs';
import path from 'node:path';
import { app, Notification, safeStorage } from 'electron';

import { log } from './diagnostics';
import { setHost, type HostEnv, type HostSecrets } from './host';
import { withWebhookNotify } from './webhookNotify';
import { Keychain, inOrder } from './keychain';
import { loadSecretCiphertext, type SecretCipher } from './services/machineSecrets';

function authFilePath(): string {
  return path.join(app.getPath('userData'), 'flows-registry-auth.json');
}

interface Stored {
  entries: Record<string, string>; // registryId -> base64(encrypted)
}

function readStore(): Stored {
  try {
    const parsed = JSON.parse(fs.readFileSync(authFilePath(), 'utf-8'));
    return { entries: parsed.entries ?? {} };
  } catch {
    return { entries: {} };
  }
}

function writeStore(s: Stored): void {
  const p = authFilePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf-8');
  fs.renameSync(tmp, p);
}

const keychain = new Keychain(safeStorage);
const secretWrites = inOrder();

const electronSecrets: HostSecrets = {
  get(key) {
    const enc = readStore().entries[key];
    if (!enc) return null;
    try {
      return keychain.missing() ? Buffer.from(enc, 'base64').toString('utf-8') : keychain.decrypt(enc);
    } catch {
      return null;
    }
  },
  set(key, value) {
    return secretWrites(async () => {
      let entry: string | undefined;
      if (value) {
        await keychain.unlock();
        entry = keychain.available() ? await keychain.encrypt(value) : Buffer.from(value, 'utf-8').toString('base64');
      }
      const s = readStore();
      if (entry) s.entries[key] = entry;
      else delete s.entries[key];
      writeStore(s);
      return true;
    });
  },
};

/// The keychain, for callers that must NOT fall back to plain text when it is
/// unavailable — the services pane's secret machine values. `electronSecrets`
/// above degrades to base64 on purpose; this does not.
export const electronSecretCipher: SecretCipher = keychain;

/// Long enough to answer a keychain prompt, short enough that ignoring one
/// doesn't keep the app from opening. The unlock carries on regardless.
const UNLOCK_WAIT_MS = 15_000;

/// Open everything stored, before anything can ask for it. Leaves the keychain
/// alone when nothing is. `onLate` runs if the prompt is answered after the
/// app stopped waiting, for whatever started without its secrets.
export async function unlockStoredSecrets(onLate?: () => void): Promise<void> {
  const stored = [
    ...Object.values(readStore().entries),
    ...Object.values(loadSecretCiphertext(app.getPath('userData'))),
  ];
  if (stored.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  let gaveUp = false;
  await Promise.race([
    keychain.unlock(stored).then(() => {
      if (gaveUp) onLate?.();
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        gaveUp = true;
        log('warn', 'host.secrets', 'The keychain has not answered; opening without the stored secrets for now.');
        resolve();
      }, UNLOCK_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/// Build the Electron host. `onNotifyClick` is how index.ts brings its window
/// forward when the user clicks the notification — the host cannot know about
/// `mainWindow`, and a notification the user clicks that does nothing is worse
/// than no notification.
export function electronHost(onNotifyClick?: () => void): HostEnv {
  return {
    dataDir: () => app.getPath('userData'),
    secrets: electronSecrets,
    // Wrapped, not inlined into `showDesktopNotification` (index.ts): this is
    // the seam the watch loop reaches too, and it is the only one that also
    // has a headless twin. See the header of webhookNotify.ts.
    notify: withWebhookNotify((args) => {
      try {
        if (!Notification.isSupported()) return;
        const n = new Notification({ title: args.title, body: args.body });
        if (onNotifyClick) n.on('click', onNotifyClick);
        n.show();
      } catch (err) {
        log('warn', 'host.notify', `Notification failed: ${String(err)}`);
      }
    }),
  };
}

export function installElectronHost(onNotifyClick?: () => void): void {
  setHost(electronHost(onNotifyClick));
}
