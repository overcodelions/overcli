// @vitest-environment jsdom
// Signing out covers every SSO profile on the computer, so it must ask first,
// and must not leave a row still claiming to be signed in.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../store';
import { CapabilitiesSheet } from './CapabilitiesSheet';

const invoke = vi.fn();

async function openPanel() {
  render(<CapabilitiesSheet />);
  fireEvent.click(screen.getByRole('button', { name: /MCP servers/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
  return screen.findByRole('button', { name: 'Sign out of all' });
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'aws:listSsoTargets') {
      return {
        cliPath: '/opt/homebrew/bin/aws',
        configPath: '~/.aws/config',
        ssoTargets: [{ name: 'acme-prod', kind: 'profile', region: 'us-east-1' }],
        staticProfiles: [],
        servers: [],
      };
    }
    return { ok: true, output: '' };
  });
  (window as unknown as { overcli: unknown }).overcli = { invoke, on: () => () => {} };
  useStore.setState({
    capabilities: { entries: [], warnings: [] } as never,
    mcpCatalog: [
      {
        id: 'aws',
        name: 'AWS',
        description: 'Query AWS.',
        category: 'Cloud',
        transport: 'stdio',
        targets: ['claude'],
        secrets: [],
        installed: { claude: true },
        legacy: {},
      },
    ],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AWS SSO sign-out', () => {
  it('does nothing when the confirm is declined', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(await openPanel());
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith('aws:ssoLogout');
  });

  it('signs out and clears the rows that said they were signed in', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const signOut = await openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByText('Signed in ✓');

    fireEvent.click(signOut);
    await screen.findByText(/^Signed out\./);
    expect(invoke).toHaveBeenCalledWith('aws:ssoLogout');
    expect(screen.queryByText('Signed in ✓')).toBeNull();
  });

  it('shows why it failed, with the command to run by hand', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const signOut = await openPanel();
    invoke.mockResolvedValue({ ok: false, error: 'Error: no', command: 'aws sso logout' });
    fireEvent.click(signOut);
    await screen.findByText('Error: no');
    expect(screen.getByText('aws sso logout')).toBeTruthy();
  });
});
