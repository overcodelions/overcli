// Which AWS profile the AI's AWS tools run as, one picker per MCP server.
// Picking a profile signs in when it has to and switches the server, so
// nobody edits a config or guesses which profile an error was about.

import { useState } from 'react';
import { useStore } from '../../store';
import type { AwsAuthOverview, AwsMcpServer } from '@shared/types';

const CLI_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

/// By name, which is all the config says; anything unclear counts as able to
/// change things.
function looksReadOnly(profile: string, role?: string): boolean {
  return /(read|view)[-_ ]?only/i.test(role ?? profile);
}

export function AwsConnectedAs({
  overview,
  disabled,
  onChanged,
}: {
  overview: AwsAuthOverview;
  disabled?: boolean;
  onChanged: () => Promise<void>;
}) {
  const pickProfile = useStore((s) => s.awsUseProfile);
  const [busy, setBusy] = useState<{ server: string; signingIn: boolean } | null>(null);
  const [note, setNote] = useState<{ server: string; msg?: string; error?: string; command?: string } | null>(null);

  const sso = overview.ssoTargets.filter((t) => t.kind === 'profile');
  const fixed = overview.staticProfiles.filter((p) => !sso.some((t) => t.name === p));
  if (overview.servers.length === 0 || sso.length + fixed.length === 0) return null;

  const use = async (server: AwsMcpServer, profile: string) => {
    const target = sso.find((t) => t.name === profile);
    const who = server.clis.map((c) => CLI_NAME[c]).join(' and ');
    if (
      profile !== server.profile &&
      !looksReadOnly(profile, target?.role) &&
      !window.confirm(
        `Connect ${server.name} as ${profile}?\n\nIt doesn't look read-only, so ${who} may be able to change or delete things in AWS. Switch back when you're done.`,
      )
    ) {
      return;
    }
    setNote(null);
    setBusy({ server: server.name, signingIn: !!target && !target.signedIn });
    const res = await pickProfile(server.name, profile);
    await onChanged();
    setBusy(null);
    setNote(
      res.ok
        ? { server: server.name, msg: 'Ready. Your chats here use it from their next message. Restart any Claude Code or Codex running in a terminal.' }
        : { server: server.name, error: res.error, command: res.command },
    );
  };

  return (
    <div className="mt-2 overflow-hidden rounded-md border border-ink/10 bg-surface/40 divide-y divide-ink/[0.07]">
      {overview.servers.map((s) => {
        const current = sso.find((t) => t.name === s.profile);
        const known = !s.profile || !!current || fixed.includes(s.profile);
        const mine = note?.server === s.name ? note : null;
        const locked = disabled || !!busy;
        return (
          <div key={s.name} className="px-2.5 py-2.5">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor={`aws-as-${s.name}`} className="text-[11.5px] text-ink">
                <span className="font-mono font-medium">{s.name}</span> connects as
              </label>
              <span className="text-[10px] text-ink-faint">{s.clis.map((c) => CLI_NAME[c]).join(', ')}</span>
            </div>
            <div className="mt-1.5 flex items-center gap-1.5">
              <select
                id={`aws-as-${s.name}`}
                value={s.profile ?? ''}
                disabled={locked}
                onChange={(e) => void use(s, e.target.value)}
                className="field min-w-0 flex-1 px-2 py-1.5 text-[11.5px] font-mono disabled:opacity-50"
              >
                {!s.profile && (
                  <option value="" disabled>
                    {s.mixed ? 'Different in each CLI. Pick one' : 'Default credentials'}
                  </option>
                )}
                {!known && <option value={s.profile!}>{s.profile}</option>}
                {sso.length > 0 && (
                  <optgroup label="SSO profiles">
                    {sso.map((t) => (
                      <option key={t.name} value={t.name}>{t.name}</option>
                    ))}
                  </optgroup>
                )}
                {fixed.length > 0 && (
                  <optgroup label="Static keys">
                    {fixed.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </optgroup>
                )}
              </select>
              {current && !current.signedIn && (
                <button
                  disabled={locked}
                  onClick={() => void use(s, current.name)}
                  className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  Sign in
                </button>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-ink-muted">
              {busy?.server === s.name ? (
                <span>{busy.signingIn ? 'Approve the sign-in in your browser…' : 'Switching…'}</span>
              ) : (
                <>
                  {current && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 rounded-full ${current.signedIn ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                      {current.signedIn ? 'Signed in' : 'Needs sign-in'}
                    </span>
                  )}
                  {s.profile && (
                    <span className={looksReadOnly(s.profile, current?.role) ? '' : 'text-amber-500'}>
                      {looksReadOnly(s.profile, current?.role) ? 'Read-only' : 'May make changes'}
                    </span>
                  )}
                </>
              )}
            </div>
            {mine?.msg && <div className="mt-1 text-[10.5px] text-ink-muted leading-snug">{mine.msg}</div>}
            {mine?.error && (
              <div className="mt-1.5 rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[10.5px] text-red-300 font-mono break-words">
                {mine.error}
                {mine.command && <div className="mt-1 text-ink-faint">{mine.command}</div>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
