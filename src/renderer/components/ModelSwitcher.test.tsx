// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@shared/types';
import { ModelSwitcher } from './ModelSwitcher';
import { isSameModel, nextTurnModel } from './conversationHeaderHelpers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const trigger = () => host.querySelector('button')!;
const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')];

describe('ModelSwitcher', () => {
  it('picks another model in two clicks', () => {
    const onPick = vi.fn();
    act(() => root.render(<ModelSwitcher backend="claude" model="claude-opus-5-5" onPick={onPick} />));
    expect(rows()).toHaveLength(0);
    act(() => trigger().click());
    expect(rows().filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent)).toEqual(['Claude Opus 5.5✓']);
    act(() => rows().find((r) => r.textContent === 'Claude Sonnet 5.5')!.click());
    expect(onPick).toHaveBeenCalledWith('claude-sonnet-5-5');
    expect(rows()).toHaveLength(0);
  });

  it('shows both models while a turn finishes on the old one', () => {
    act(() =>
      root.render(
        <ModelSwitcher backend="claude" model="claude-sonnet-5-5" runningModel="claude-opus-5-5" onPick={() => {}} />,
      ),
    );
    expect(trigger().textContent).toContain('claude-opus-5-5 → claude-sonnet-5-5 next');
  });

  it('lists pulled local models', async () => {
    (window as unknown as { overcli: unknown }).overcli = { invoke: async () => ({ models: [{ name: 'qwen3.5:9b' }] }) };
    act(() => root.render(<ModelSwitcher backend="ollama" model="" onPick={() => {}} />));
    expect(trigger().textContent).toContain('pick a model');
    await act(async () => trigger().click());
    expect(rows()).toHaveLength(1);
  });
});

describe('nextTurnModel', () => {
  const conv = (c: Partial<Conversation>) => ({ currentModel: '', ...c }) as Conversation;
  it('prefers the chat, then the default, then the catalog', () => {
    const settings = { backendDefaultModels: { claude: 'claude-sonnet-5-5' } };
    expect(nextTurnModel(conv({ claudeModel: 'claude-haiku-5-5' }), 'claude', settings)).toBe('claude-haiku-5-5');
    expect(nextTurnModel(conv({}), 'claude', settings)).toBe('claude-sonnet-5-5');
    expect(nextTurnModel(conv({}), 'claude', {})).toBe('claude-opus-5-5');
    expect(nextTurnModel(conv({}), 'ollama', {})).toBe('');
  });
});

describe('isSameModel', () => {
  it('sees through CLI decoration but not versions', () => {
    expect(isSameModel('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(true);
    expect(isSameModel('claude-haiku-4-5-20251001', 'claude-haiku-4-5')).toBe(true);
    expect(isSameModel('us.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5')).toBe(true);
    expect(isSameModel('claude-opus-5-5', 'claude-opus-5')).toBe(false);
    expect(isSameModel('gpt-5.4-mini', 'gpt-5.4')).toBe(false);
  });
});
