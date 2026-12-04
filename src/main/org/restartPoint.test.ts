import { describe, expect, it } from 'vitest';
import { restartPoint } from './orgService';

const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, participantId: 'p', role: 'custom', inputs: [], tools: [], output: `${id}.md`, ...extra });
const ticketFlow = (evalExtra: Record<string, unknown> = {}) => ({
  steps: [
    step('plan'),
    step('build', { role: 'implementer' }),
    step('review', { role: 'reviewer', onFail: { action: 'goto', target: 'build', maxRetries: 2 } }),
    step('tests', { role: 'test-writer' }),
    step('eval', { verdictGate: true, ...evalExtra }),
    step('push'),
  ],
});
const tried = (...ids: Array<[string, string]>) => ids.map(([stepId, outcome]) => ({ stepId, outcome, startedAt: 0, conversationId: 'c' }));
const said = (id: string, body: string) => ({ [`${id}.md`]: { name: `${id}.md`, kind: 'markdown', body, producedByStepId: id, producedAt: 1 } });
const run = (over: Record<string, unknown>) => ({ flowSnapshot: ticketFlow(), attempts: [], artifacts: {}, state: { kind: 'aborted' }, ...over }) as never;

describe('where a stopped run picks up again', () => {
  const allRan = tried(['plan', 'success'], ['build', 'success'], ['review', 'success'], ['tests', 'success'], ['eval', 'success']);
  const rejected = said('eval', 'CHANGES REQUESTED\n1. Revert the spec file the plan forbids.');

  it('an eval that asked for changes: the step before it, with its findings, never the plan', () => {
    expect(restartPoint(run({ attempts: allRan, artifacts: rejected }))).toEqual({ stepId: 'tests', feedback: { fromStepId: 'eval', reason: expect.stringContaining('"eval" stopped this run') } });
  });

  it('a check that sends its failures back: where it sends them', () => {
    const r = restartPoint(run({ flowSnapshot: ticketFlow({ onFail: { action: 'goto', target: 'build', maxRetries: 1 } }), attempts: allRan, artifacts: rejected }));
    expect(r).toMatchObject({ stepId: 'build', feedback: { fromStepId: 'eval' } });
    const paused = restartPoint(run({
      attempts: tried(['plan', 'success'], ['build', 'success'], ['review', 'success']),
      artifacts: said('review', 'CHANGES REQUESTED\nThe null check is missing.'),
      state: { kind: 'paused', nextStepId: 'review', reason: 'failure' },
    }));
    expect(paused).toMatchObject({ stepId: 'build', feedback: { fromStepId: 'review' } });
  });

  it('an approving eval, then stopped by a person: carries on after it, sends nothing back', () => {
    expect(restartPoint(run({ attempts: allRan, artifacts: said('eval', 'APPROVED\nReady to ship.') }))).toEqual({ stepId: 'push' });
  });

  it('a step that broke or was stopped mid-way: that step again', () => {
    expect(restartPoint(run({ attempts: tried(['plan', 'success'], ['build', 'error']) }))).toEqual({ stepId: 'build' });
    expect(restartPoint(run({ attempts: tried(['plan', 'success'], ['build', 'aborted']) }))).toEqual({ stepId: 'build' });
    expect(restartPoint(run({ attempts: tried(['plan', 'error']) }))).toEqual({ stepId: 'plan' });
  });

  it('nothing to pick up: it finished, or it waits on something other than a failure', () => {
    expect(restartPoint(run({ attempts: allRan, artifacts: rejected, state: { kind: 'done' } }))).toBeNull();
    expect(restartPoint(run({ attempts: allRan, state: { kind: 'paused', nextStepId: 'push', reason: 'preStep' } }))).toBeNull();
    expect(restartPoint(run({ attempts: [] }))).toBeNull();
  });
});
