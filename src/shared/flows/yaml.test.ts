import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import type { Flow } from './schema';
import { parseFlowYaml, serializeFlow } from './yaml';

function parseInline(yaml: string) {
  return parseFlowYaml({
    yaml,
    id: 'test-flow',
    source: 'user',
    filePath: '/tmp/test-flow.yaml',
  });
}

function minimalFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    id: 'test-flow',
    name: 'Test Flow',
    input: 'user_prompt',
    participants: [
      {
        id: 'primary',
        name: 'Claude Sonnet 4.6',
        backend: 'claude',
        model: 'claude-sonnet-5-6',
        kind: 'primary',
      },
    ],
    steps: [
      {
        id: 'step_1',
        participantId: 'primary',
        role: 'planner',
        inputs: ['user_prompt'],
        tools: [],
        output: 'plan.md',
      },
    ],
    source: 'user',
    filePath: '/tmp/test-flow.yaml',
    ...overrides,
  };
}

describe('parseFlowYaml', () => {
  it('returns null for a non-object YAML body', () => {
    expect(parseInline('hello')).toBeNull();
  });

  it('returns null for empty YAML', () => {
    expect(parseInline('')).toBeNull();
  });

  it('defaults missing step ids by index', () => {
    const flow = parseInline(`
name: Missing ids
steps:
  - model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    output: one.md
  - model: { backend: claude, model: claude-sonnet-5-6 }
    role: reviewer
    output: two.md
`);
    expect(flow?.steps.map(s => s.id)).toEqual(['step_1', 'step_2']);
  });

  it('maps system_prompt to systemPromptOverride', () => {
    const flow = parseInline(`
name: Prompts
steps:
  - id: with_prompt
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: custom
    system_prompt: Custom instructions
    output: custom.md
  - id: missing_prompt
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    output: missing.md
  - id: empty_prompt
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: custom
    system_prompt: "   "
    output: empty.md
`);
    expect(flow?.steps[0].systemPromptOverride).toBe('Custom instructions');
    expect(flow?.steps[1].systemPromptOverride).toBeUndefined();
    expect(flow?.steps[2].systemPromptOverride).toBeUndefined();
  });

  it('maps permission_mode to permissionMode', () => {
    const flow = parseInline(`
name: Permission
steps:
  - id: step
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    permission_mode: bypassPermissions
    output: plan.md
`);
    expect(flow?.steps[0].permissionMode).toBe('bypassPermissions');
  });

  it('maps effect and verdict_gate metadata', () => {
    const flow = parseInline(`
name: Boundaries
steps:
  - id: send
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: custom
    system_prompt: Send the message
    effect: external
    verdict_gate: false
    output: receipt.md
`);
    expect(flow?.steps[0].effect).toBe('external');
    expect(flow?.steps[0].verdictGate).toBe(false);
  });

  it('maps turbo and defaults absent to false', () => {
    const flow = parseInline(`
name: Turbo
steps:
  - id: mechanical
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    turbo: true
    output: a.md
  - id: judged
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: reviewer
    output: b.md
`);
    expect(flow?.steps[0].turbo).toBe(true);
    expect(flow?.steps[1].turbo).toBe(false);
  });

  it('emits turbo only when true, so off stays absent from the file', () => {
    const on = minimalFlow({ steps: [{ ...minimalFlow().steps[0], turbo: true }] });
    expect((parse(serializeFlow(on)) as any).steps[0].turbo).toBe(true);
    const off = minimalFlow({ steps: [{ ...minimalFlow().steps[0], turbo: false }] });
    expect(parse(serializeFlow(off)) as any).not.toHaveProperty('steps.0.turbo');
    expect((parse(serializeFlow(off)) as any).steps[0]).not.toHaveProperty('turbo');
  });

  it('round-trips effort per step, on one shared model', () => {
    const flow = parseInline(`
name: Effort
participants:
  - { id: lead, name: Lead, backend: claude, model: claude-opus-5-6 }
steps:
  - { id: plan, participant: lead, role: planner, effort: high, output: a.md }
  - { id: write, participant: lead, role: custom, effort: low, output: b.md }
  - { id: plain, participant: lead, role: custom, output: c.md }
  - { id: typo, participant: lead, role: custom, effort: enormous, output: d.md }
`);
    expect(flow?.participants).toHaveLength(1);
    expect(flow?.steps.map((s) => s.effort)).toEqual(['high', 'low', undefined, undefined]);
    const out = (parse(serializeFlow(flow!)) as any).steps;
    expect(out[0].effort).toBe('high');
    expect(out[2]).not.toHaveProperty('effort');
  });

  it('maps hands_off to the colleagues a step may hand work to', () => {
    const flow = parseInline(`
name: Hands off
steps:
  - id: listed
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    hands_off: [Triage, " Mender "]
    output: a.md
  - id: single
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    hands_off: Triage
    output: b.md
  - id: none
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    hands_off: []
    output: c.md
`);
    expect(flow?.steps.map((s) => s.handsOff)).toEqual([['Triage', 'Mender'], ['Triage'], undefined]);
  });

  it('round-trips hands_off and leaves it out when a step names nobody', () => {
    const on = minimalFlow({ steps: [{ ...minimalFlow().steps[0], handsOff: ['Triage'] }] });
    expect((parse(serializeFlow(on)) as any).steps[0].hands_off).toEqual(['Triage']);
    expect((parse(serializeFlow(minimalFlow())) as any).steps[0]).not.toHaveProperty('hands_off');
  });

  it('maps pause_before to pauseBefore and defaults absent keys to false', () => {
    const flow = parseInline(`
name: Pause
steps:
  - id: paused
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    pause_before: true
    output: paused.md
  - id: unpaused
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: reviewer
    output: unpaused.md
`);
    expect(flow?.steps[0].pauseBefore).toBe(true);
    expect(flow?.steps[1].pauseBefore).toBe(false);
  });

  it('parses rebound.persona when set', () => {
    const flow = parseInline(`
name: Rebound
steps:
  - id: review
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    rebound:
      critic: { backend: claude, model: claude-opus-4-7 }
      mode: review
      max_iters: 2
      persona: rebound-reviewer
    output: plan.md
  - id: no_persona
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: reviewer
    rebound:
      critic: { backend: claude, model: claude-opus-4-7 }
    output: review.md
`);
    expect(flow?.steps[0].rebound?.persona).toBe('rebound-reviewer');
    expect(flow?.steps[1].rebound?.persona).toBeUndefined();
  });

  it('returns undefined for rebound when no critic.model is provided', () => {
    const flow = parseInline(`
name: Rebound
steps:
  - id: step
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    rebound:
      critic: { backend: claude }
    output: plan.md
`);
    expect(flow?.steps[0].rebound).toBeUndefined();
  });

  it('parses on_fail abort', () => {
    const flow = parseInline(`
name: Abort
steps:
  - id: step
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    on_fail: { action: abort }
    output: plan.md
`);
    expect(flow?.steps[0].onFail).toEqual({ action: 'abort' });
  });

  it('parses on_fail pause', () => {
    const flow = parseInline(`
name: Pause
steps:
  - id: step
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    on_fail: { action: pause }
    output: plan.md
`);
    expect(flow?.steps[0].onFail).toEqual({ action: 'pause' });
  });

  it('returns undefined for on_fail with an unknown action', () => {
    const flow = parseInline(`
name: Unknown
steps:
  - id: step
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    on_fail: { action: retry_forever }
    output: plan.md
`);
    expect(flow?.steps[0].onFail).toBeUndefined();
  });
});

describe('tags', () => {
  const withTags = (tags: string) => parseInline(`
name: Tagged
input: user_prompt
tags: ${tags}
steps:
  - id: step_1
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    inputs: [user_prompt]
    tools: []
    output: plan.md
`);

  it('reads a top-level tags list, lowercased and de-duped', () => {
    expect(withTags('[Review, review, " prs "]')?.tags).toEqual(['review', 'prs']);
  });

  it('ignores non-string and empty entries rather than failing the parse', () => {
    const flow = withTags('[review, 7, "", null]');
    expect(flow).not.toBeNull();
    expect(flow?.tags).toEqual(['review']);
  });

  it('leaves tags undefined when absent or not a list', () => {
    expect(parseInline(`
name: Untagged
input: user_prompt
steps:
  - id: step_1
    model: { backend: claude, model: claude-sonnet-5-6 }
    role: planner
    inputs: [user_prompt]
    tools: []
    output: plan.md
`)?.tags).toBeUndefined();
    expect(withTags('review')?.tags).toBeUndefined();
  });

  it('leaves an untagged flow byte-identical through a load/save cycle', () => {
    // The compatibility guarantee: opening an old flow in the editor and
    // saving it must not introduce a `tags:` key, an empty list, or any
    // other diff. Anything else would show up as spurious churn in the
    // git history of a project's committed .overcli/flows.
    const original = serializeFlow(minimalFlow());
    const loaded = parseFlowYaml({
      yaml: original,
      id: 'test-flow',
      source: 'user',
      filePath: '/tmp/test-flow.yaml',
    });
    expect(loaded).not.toBeNull();
    expect(serializeFlow(loaded!)).toBe(original);
    expect(original).not.toContain('tags');
  });

  it('omits the key for an empty list rather than writing `tags: []`', () => {
    expect(parse(serializeFlow(minimalFlow({ tags: [] })))).not.toHaveProperty('tags');
  });

  it('round-trips through serialize so a save does not strip them', () => {
    const flow = minimalFlow({ tags: ['review', 'prs'] });
    expect(parse(serializeFlow(flow)).tags).toEqual(['review', 'prs']);
    expect(parseFlowYaml({
      yaml: serializeFlow(flow),
      id: 'test-flow',
      source: 'user',
      filePath: '/tmp/test-flow.yaml',
    })?.tags).toEqual(['review', 'prs']);
  });
});

describe('serializeFlow', () => {
  it('omits optional keys when their values are not set', () => {
    const obj = parse(serializeFlow(minimalFlow()));
    expect(obj).not.toHaveProperty('description');
    expect(obj).not.toHaveProperty('tags');
    expect(obj.steps[0]).not.toHaveProperty('system_prompt');
    expect(obj.steps[0]).not.toHaveProperty('permission_mode');
    expect(obj.steps[0]).not.toHaveProperty('effect');
    expect(obj.steps[0]).not.toHaveProperty('verdict_gate');
    expect(obj.steps[0]).not.toHaveProperty('rebound');
    expect(obj.steps[0]).not.toHaveProperty('on_fail');
    expect(obj.steps[0]).not.toHaveProperty('pause_before');
  });

  it('emits pause_before when pauseBefore is true', () => {
    const flow = minimalFlow({
      steps: [{ ...minimalFlow().steps[0], pauseBefore: true }],
    });
    const obj = parse(serializeFlow(flow));
    expect(obj.steps[0].pause_before).toBe(true);
  });

  it('emits effect and verdict_gate when set', () => {
    const flow = minimalFlow({
      steps: [
        { ...minimalFlow().steps[0], effect: 'external', verdictGate: true },
      ],
    });
    const obj = parse(serializeFlow(flow));
    expect(obj.steps[0].effect).toBe('external');
    expect(obj.steps[0].verdict_gate).toBe(true);
  });

  it('emits on_fail.action for an abort action', () => {
    const flow = minimalFlow({
      steps: [{ ...minimalFlow().steps[0], onFail: { action: 'abort' } }],
    });
    const obj = parse(serializeFlow(flow));
    expect(obj.steps[0].on_fail.action).toBe('abort');
  });
});
