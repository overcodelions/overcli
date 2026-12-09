import { describe, expect, it } from 'vitest';
import { flowSandboxed, flowWritableDirs, overrideState } from './sandboxOverrides';

const user = { filePath: '/u/flows/build.yaml', source: 'user' as const, contentHash: 'h1' };

describe('flowSandboxed', () => {
  it('follows the app-wide setting when the flow has no exception', () => {
    expect(flowSandboxed(user, {})).toBe(true);
    expect(flowSandboxed(user, { sandboxFlowWrites: false })).toBe(false);
  });

  it('lets the user switch the jail off for one flow, never on against the setting', () => {
    const overrides = { [user.filePath]: { off: true, contentHash: 'h1' } };
    expect(flowSandboxed(user, { flowSandboxOverrides: overrides })).toBe(false);
    expect(flowSandboxed({ ...user, filePath: '/u/flows/other.yaml' }, { flowSandboxOverrides: overrides })).toBe(true);
    expect(flowSandboxed(user, { sandboxFlowWrites: false, flowSandboxOverrides: { [user.filePath]: { off: false, contentHash: 'h1' } } })).toBe(false);
  });

  it('ignores an exception at a generated flow path', () => {
    const gen = { filePath: user.filePath, source: 'generated' as const, contentHash: 'h1' };
    const settings = { flowSandboxOverrides: { [user.filePath]: { off: true, writableDirs: ['~/.gradle'], contentHash: 'h1' } } };
    expect(flowSandboxed(gen, settings)).toBe(true);
    expect(flowWritableDirs(gen, settings, '/Users/a')).toEqual([]);
  });
});

describe('flowWritableDirs', () => {
  it('expands ~ and drops paths that would empty the jail', () => {
    const settings = {
      flowSandboxOverrides: {
        [user.filePath]: { contentHash: 'h1', writableDirs: ['~/.gradle', '~/.m2/', 'relative', '/', '~', '~/', '/Users/a/', ' /opt/logs ', '~/.gradle'] },
      },
    };
    expect(flowWritableDirs(user, settings, '/Users/a')).toEqual(['/Users/a/.gradle', '/Users/a/.m2', '/opt/logs']);
  });

  it('drops home and anything above it however it is spelled', () => {
    const settings = {
      flowSandboxOverrides: {
        [user.filePath]: { contentHash: 'h1', writableDirs: ['~/.', '~/..', '/Users', '/Users/a/.gradle/..', '/Users//a', '~/x/../.m2', '/Users/ab'] },
      },
    };
    expect(flowWritableDirs(user, settings, '/Users/a')).toEqual(['/Users/a/.m2', '/Users/ab']);
  });
});

describe('content pin', () => {
  const grant = { [user.filePath]: { off: true, writableDirs: ['~/.gradle'], contentHash: 'h1' } };

  it('lapses the moment the flow file changes, jailing it again', () => {
    const rewritten = { ...user, contentHash: 'h2' };
    expect(overrideState(rewritten, { flowSandboxOverrides: grant })).toBe('lapsed');
    expect(flowSandboxed(rewritten, { flowSandboxOverrides: grant })).toBe(true);
    expect(flowWritableDirs(rewritten, { flowSandboxOverrides: grant }, '/Users/a')).toEqual([]);
  });

  it('never holds without a hash on either side', () => {
    expect(flowSandboxed({ ...user, contentHash: undefined }, { flowSandboxOverrides: grant })).toBe(true);
    expect(flowSandboxed(user, { flowSandboxOverrides: { [user.filePath]: { off: true } } })).toBe(true);
    expect(overrideState(user, { flowSandboxOverrides: { [user.filePath]: { off: true } } })).toBe('lapsed');
  });

  it('holds while the content is what was granted', () => {
    expect(overrideState(user, { flowSandboxOverrides: grant })).toBe('active');
  });
});
