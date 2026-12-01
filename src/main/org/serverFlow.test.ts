import { describe, expect, it } from 'vitest';
import { FLOW_TEMPLATES } from '../../shared/flows/templates';
import { parseFlowYaml } from '../../shared/flows/yaml';
import { validateFlow } from '../../shared/flows/validation';
import { serverShapedFlow, stepShips, SERVER_PR_STEP, SERVER_PR_WRITER } from './serverFlow';
import { modelSpeed } from '../../shared/modelCatalog';

const template = (id: string) => parseFlowYaml({ yaml: FLOW_TEMPLATES.find((t) => t.id === id)!.yaml, id, source: 'user', filePath: '' })!;

describe('serverShapedFlow', () => {
  it("keeps a ticket flow's thinking and checking steps, and ends it with the server's pull request in place of its own shipping", () => {
    const flow = template('solve-ticket');
    const shaped = serverShapedFlow(flow)!;
    expect(shaped).not.toBeNull();
    expect(validateFlow(shaped).errors).toEqual([]);
    const ids = shaped.steps.map((s) => s.id);
    expect(ids.at(-1)).toBe(SERVER_PR_STEP);
    expect(shaped.steps.filter((s) => s.id !== SERVER_PR_STEP).some((s) => stepShips(s))).toBe(false);
    for (const kept of flow.steps.filter((s) => !stepShips(s) && ids.includes(s.id))) expect(ids).toContain(kept.id);
    expect(shaped.steps.at(-1)).toMatchObject({ effect: 'external', output: 'pull-request.md', tools: ['Read', 'Grep', 'Glob'] });
    // The stored flow is untouched.
    expect(flow.steps.map((s) => s.id)).not.toContain(SERVER_PR_STEP);
  });

  it('leaves alone a flow with nothing that ships, and the server\'s own repo flows', () => {
    const review = template('review-my-branch');
    expect(serverShapedFlow(review)).toBeNull();
    expect(serverShapedFlow({ ...template('solve-ticket'), id: 'org-pr-app' })).toBeNull();
  });

  it('writes the pull request on a fast Claude model, not the planner', () => {
    const flow = template('solve-ticket');
    // Every participant on the flagship: the step used to take the first one.
    const pricey = { ...flow, participants: flow.participants.map((p) => ({ ...p, backend: 'claude' as const, model: 'claude-opus-5-5' })) };
    const shaped = serverShapedFlow(pricey)!;
    const pr = shaped.steps.at(-1)!;
    expect(pr.participantId).toBe(SERVER_PR_WRITER);
    const writer = shaped.participants.find((p) => p.id === pr.participantId)!;
    expect(writer).toMatchObject({ backend: 'claude' });
    expect(modelSpeed(writer.model)).toBe('fast');
    expect(validateFlow(shaped).errors).toEqual([]);
    // The org's fast-tier pin is the one used.
    const pinned = serverShapedFlow(pricey, { modelDefaults: { claude: { fast: 'claude-haiku-5-5' } } })!;
    expect(pinned.participants.find((p) => p.id === SERVER_PR_WRITER)?.model).toBe('claude-haiku-5-5');
  });

  it("reuses the flow's own fast Claude participant when it has one", () => {
    const flow = template('solve-ticket');
    const opus = flow.participants.map((p) => ({ ...p, backend: 'claude' as const, model: 'claude-opus-5-5' }));
    const withFast = { ...flow, participants: [...opus, { id: 'quick', name: 'Quick', backend: 'claude' as const, model: 'claude-sonnet-5-5' }] };
    const shaped = serverShapedFlow(withFast)!;
    expect(shaped.steps.at(-1)!.participantId).toBe('quick');
    expect(shaped.participants).toHaveLength(withFast.participants.length);
  });

  it('reads "do not push" as not shipping', () => {
    expect(stepShips({ id: 'build', role: 'implementer', output: 'diff', tools: ['Edit'], systemPromptOverride: 'Make the change. Do not commit, branch or push: overcli does.' })).toBe(false);
    expect(stepShips({ id: 'push', role: 'custom', output: 'pr_url', tools: ['Bash'], systemPromptOverride: 'Push the branch and open a pull request.' })).toBe(true);
  });
});
