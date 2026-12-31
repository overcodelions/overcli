// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AwsServerState, AwsServerStatus } from '@shared/types';
import { useAwsStatus } from '../awsStatusStore';
import { useStore } from '../store';
import { AwsChip } from './AwsChip';

const login = vi.fn();
const invoke = vi.fn();
let status: AwsServerStatus[] = [];
const server = (name: string, session: string, state: AwsServerState): AwsServerStatus => ({
  server: name,
  profile: `${name}-profile`,
  session,
  state,
});

beforeEach(() => {
  login.mockReset().mockResolvedValue({ ok: true, output: '' });
  invoke.mockReset().mockImplementation(async () => status);
  (window as unknown as { overcli: unknown }).overcli = { invoke };
  useStore.setState({ awsSsoLogin: login, activeSheet: null });
  useAwsStatus.setState({ servers: [], signingIn: false, error: null });
});
afterEach(cleanup);

describe('AwsChip', () => {
  it('stays hidden with no AWS server to sign in to', async () => {
    status = [];
    const { container } = render(<AwsChip />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('aws:status'));
    expect(container.innerHTML).toBe('');
  });

  it('signs in once per sign-in, not per server', async () => {
    status = [server('us', 'acme', 'out'), server('eu', 'acme', 'out'), server('other', 'globex', 'in')];
    render(<AwsChip />);
    fireEvent.click(await screen.findByRole('button', { name: 'AWS · Sign in' }));
    await screen.findByRole('button', { name: 'AWS' });
    expect(login.mock.calls).toEqual([['us-profile', 'profile']]);
  });

  it('shows why a sign-in failed', async () => {
    status = [server('us', 'acme', 'out')];
    login.mockResolvedValue({ ok: false, error: 'Error: denied' });
    render(<AwsChip />);
    fireEvent.click(await screen.findByRole('button', { name: 'AWS · Sign in' }));
    await screen.findByText('Error: denied');
  });

  it("doesn't ask for a sign-in when it couldn't check", async () => {
    status = [server('us', 'acme', 'unknown')];
    render(<AwsChip />);
    fireEvent.click(await screen.findByRole('button', { name: 'AWS' }));
    expect(login).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Manage…' }));
    expect(useStore.getState().activeSheet).toEqual({ type: 'capabilities', manage: 'aws' });
  });

  it('checks again when the window comes back', async () => {
    status = [server('us', 'acme', 'in')];
    render(<AwsChip />);
    await screen.findByRole('button', { name: 'AWS' });
    status = [server('us', 'acme', 'out')];
    fireEvent.focus(window);
    await screen.findByRole('button', { name: 'AWS · Sign in' });
  });
});
