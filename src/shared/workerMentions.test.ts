import { describe, expect, it } from 'vitest';
import {
  buildWorkerAskInstruction,
  formatWorkerMention,
  parseWorkerMention,
  rankWorkerMentions,
  workerAskContextNote,
  workersInScope,
} from './workerMentions';

const founder = { id: 'w1', name: 'Founder', projectPath: '/code/acme-app' };
const release = { id: 'w2', name: 'Release captain', projectPath: '/code/acme-app/' };
const other = { id: 'w3', name: 'Billing', projectPath: '/code/acme-billing' };

describe('formatWorkerMention', () => {
  it('leaves simple names bare and quotes the rest', () => {
    expect(formatWorkerMention('Founder')).toBe('@worker:Founder');
    expect(formatWorkerMention('Release captain')).toBe('@worker:"Release captain"');
    expect(formatWorkerMention('Say "hi"')).toBe('@worker:"Say \\"hi\\""');
  });
});

describe('parseWorkerMention', () => {
  const workers = [founder, release];

  it('finds the worker and strips the mention from the question', () => {
    expect(parseWorkerMention('@worker:Founder is this worth doing?', workers)).toEqual({
      worker: founder,
      question: 'is this worth doing?',
    });
  });

  it('round-trips quoted names, case-insensitively, anywhere in the text', () => {
    const text = `check the tag ${formatWorkerMention('release CAPTAIN')} before Friday`;
    expect(parseWorkerMention(text, workers)).toEqual({ worker: release, question: 'check the tag before Friday' });
  });

  it('returns null for no mention, or a worker not in scope', () => {
    expect(parseWorkerMention('no mention here', workers)).toBeNull();
    expect(parseWorkerMention('@worker:Billing hi', workers)).toBeNull();
    expect(parseWorkerMention('@service:api logs', workers)).toBeNull();
  });
});

describe('workersInScope', () => {
  it('keeps workers on the thread\'s projects, ignoring trailing slashes, sorted by name', () => {
    expect(workersInScope([release, other, founder], ['/code/acme-app']).map((w) => w.id)).toEqual(['w1', 'w2']);
  });

  it('offers every project in a workspace', () => {
    expect(workersInScope([release, other, founder], ['/code/acme-app', '/code/acme-billing'])).toHaveLength(3);
    expect(workersInScope([founder], [])).toEqual([]);
  });
});

describe('rankWorkerMentions', () => {
  it('puts prefix matches before substring matches and accepts a worker: prefix', () => {
    const ws = [{ name: 'Capt' }, { name: 'Release captain' }, { name: 'Founder' }];
    expect(rankWorkerMentions(ws, 'capt').map((w) => w.name)).toEqual(['Capt', 'Release captain']);
    expect(rankWorkerMentions(ws, 'worker:fo').map((w) => w.name)).toEqual(['Founder']);
    expect(rankWorkerMentions(ws, '')).toHaveLength(3);
  });
});

describe('buildWorkerAskInstruction', () => {
  it('sends just the question when the thread is empty', () => {
    expect(buildWorkerAskInstruction('price it?', [])).toBe('price it?');
  });

  it('carries only the last six turns, each clipped', () => {
    const turns = Array.from({ length: 9 }, (_, i) => ({ who: i % 2 ? 'assistant' : 'user', text: `turn ${i}` }) as const);
    const out = buildWorkerAskInstruction('price it?', [...turns, { who: 'user', text: 'x'.repeat(5000) }]);
    expect(out).not.toContain('turn 3');
    expect(out).toContain('turn 4');
    expect(out).toContain('The question for you: price it?');
    expect(out).not.toContain('x'.repeat(1600));
  });
});

describe('workerAskContextNote', () => {
  it('names the worker, the question and any work it proposed', () => {
    const note = workerAskContextNote({ workerName: 'Founder', question: 'price it?', reply: 'Per approver.', proposed: 2, started: 1 });
    expect(note).toContain('"Founder"');
    expect(note).toContain('proposed 2 pieces of work, 1 already started');
    expect(note).toContain('Per approver.');
  });
});
