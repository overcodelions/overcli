// @vitest-environment jsdom
// The picker hands an AI access to a cloud account, so a profile that isn't
// read-only must never be connected without a yes.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../store';
import type { AwsAuthOverview } from '@shared/types';
import { AwsConnectedAs } from './AwsConnectedAs';

const pick = vi.fn();
const onChanged = vi.fn(async () => {});

const overview = (signedIn: boolean): AwsAuthOverview => ({
  cliPath: '/x/aws',
  configPath: '~/.aws/config',
  ssoTargets: [
    { name: 'acme-dev', kind: 'profile', role: 'AWSReadOnlyAccess', signedIn },
    { name: 'acme-viewonly', kind: 'profile', signedIn },
    { name: 'acme-readonly-named', kind: 'profile', role: 'AWSAdministratorAccess', signedIn },
  ],
  staticProfiles: ['keys'],
  servers: [{ name: 'aws', clis: ['claude', 'codex'], profile: 'acme-dev' }],
});

const show = (signedIn = true) => render(<AwsConnectedAs overview={overview(signedIn)} onChanged={onChanged} />);
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox'), { target: { value } });

beforeEach(() => {
  pick.mockReset().mockResolvedValue({ ok: true, output: '' });
  onChanged.mockClear();
  useStore.setState({ awsUseProfile: pick });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AwsConnectedAs', () => {
  it('switches to a read-only profile without asking', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    show();
    choose('acme-viewonly');
    await screen.findByText(/^Ready\./);
    expect(confirm).not.toHaveBeenCalled();
    expect(pick).toHaveBeenCalledWith('aws', 'acme-viewonly');
    expect(onChanged).toHaveBeenCalled();
  });

  it('asks before anything else, going by the role over the name', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    show();
    choose('acme-readonly-named');
    choose('keys');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(pick).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    choose('acme-readonly-named');
    await waitFor(() => expect(pick).toHaveBeenCalledWith('aws', 'acme-readonly-named'));
  });

  it('offers sign-in for the profile in use only when it needs one', async () => {
    show();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    cleanup();
    show(false);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(pick).toHaveBeenCalledWith('aws', 'acme-dev'));
  });

  it('shows why a switch failed', async () => {
    pick.mockResolvedValue({ ok: false, error: 'Error: denied', command: 'aws sso login' });
    show();
    choose('acme-viewonly');
    await screen.findByText('Error: denied');
    expect(screen.queryByText(/^Ready\./)).toBeNull();
  });
});
