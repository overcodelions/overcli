import { describe, expect, it } from 'vitest';
import { splitAgentContext, wrapAgentContext } from '@shared/contextNotices';
import { workerAskContextNote } from '@shared/workerMentions';
import { agentContextLabels, visibleUserPrompt } from './visibleUserPrompt';

const reply = workerAskContextNote({ workerName: 'Mender', question: 'add a line?', reply: 'Not mine.\n\nAsk the thread.' });
const settled = '[Work the worker "Release Warden" took on from this thread has settled:]\n- Done: "Review"';
const workspace = '[Workspace context update]\nMembers changed.';

describe('context sent ahead of a message', () => {
  it('wraps the notes and splits them back off, naming each one', () => {
    const sent = wrapAgentContext(`${reply}\n\n${settled}\n\n${workspace}`, 'do it');
    expect(splitAgentContext(sent)).toEqual({
      labels: ["Mender's reply", "Release Warden's finished work", 'Workspace context update'],
      message: 'do it',
    });
    expect(splitAgentContext('just a message')).toBeNull();
  });

  it('shows only the message in the bubble, after the other scaffolding is gone', () => {
    const sent = `The previous turn used Edit in 3 separate model rounds (3 calls). Consolidate independent Edit work this turn.\n\n${wrapAgentContext(reply, 'do it')}`;
    expect(visibleUserPrompt(sent)).toBe('do it');
    expect(agentContextLabels(sent)).toEqual(["Mender's reply"]);
    expect(agentContextLabels('do it')).toEqual([]);
  });
});
