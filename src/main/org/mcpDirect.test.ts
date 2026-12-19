import { describe, expect, it } from 'vitest';
import { forWorker, inTurn, NOT_ASKED, reasonIn, setWatchToolEnv, unwrapResult, type ToolCall } from './mcpDirect';
import { readShape } from './watchSetup';

describe('inTurn', () => {
  const ok: ToolCall = { ok: true, text: 'fine', json: null };
  const silent: ToolCall = { ok: false, error: 'The tool did not answer within a minute.' };
  const args = (n: number) => Array.from({ length: n }, (_, i) => ({ i }));

  it('asks everything when nothing goes wrong', async () => {
    const out = await inTurn(args(4), async () => ok);
    expect(out).toEqual([ok, ok, ok, ok]);
  });

  it('stops after three timeouts in a row, and not after timeouts with answers between', async () => {
    const asked: number[] = [];
    const out = await inTurn(args(6), async (a) => (asked.push(a.i as number), silent));
    expect(asked).toEqual([0, 1, 2]);
    expect(out.slice(3)).toEqual([0, 0, 0].map(() => ({ ok: false, error: NOT_ASKED.silent, skipped: true })));
    const mixed = await inTurn(args(6), async (a) => ((a.i as number) % 3 === 2 ? ok : silent));
    expect(mixed.every((c) => !('skipped' in c))).toBe(true);
  });

  it('stops once the deadline has passed, and gives each call only the time left', async () => {
    let clock = 0;
    const budgets: number[] = [];
    const out = await inTurn(
      args(5),
      async (_a, budget) => {
        budgets.push(budget);
        clock += 40_000;
        return ok;
      },
      { endsAt: 100_000, now: () => clock },
    );
    expect(budgets).toEqual([60_000, 60_000, 20_000]);
    expect(out.slice(3)).toEqual([0, 0].map(() => ({ ok: false, error: NOT_ASKED.outOfTime, skipped: true })));
  });

  it('stops after an answer that says to slow down', async () => {
    const out = await inTurn(args(3), async (a) => (a.i === 0 ? { ok: false, error: 'HTTP 429' } : ok), { stop: (c) => !c.ok });
    expect(out[1]).toEqual({ ok: false, error: NOT_ASKED.slowDown, skipped: true });
  });
});

describe('unwrapResult', () => {
  const answer = { total: 1, issues: [{ id: '1', key: 'ACME-412', status: { name: 'In Progress' } }] };

  it('takes the answer out of a { result: "<json>" } wrapper, so a watch finds the ticket in it', () => {
    const wrapped = { result: JSON.stringify(answer) };
    expect(readShape(wrapped, 'ACME-412')).toBeNull();
    expect(unwrapResult(wrapped)).toEqual(answer);
    expect(readShape(unwrapResult(wrapped), 'ACME-412')).toMatchObject({ itemsPath: 'issues', idPath: 'key', statusPath: 'status.name', status: 'In Progress' });
  });

  it('leaves real structured answers, and wrapped plain text, as they are', () => {
    expect(unwrapResult(answer)).toBe(answer);
    expect(unwrapResult({ result: 'All good' })).toEqual({ result: 'All good' });
    expect(unwrapResult({ a: '{}', b: '{}' })).toEqual({ a: '{}', b: '{}' });
    expect(unwrapResult(null)).toBeNull();
  });
});

describe('reasonIn', () => {
  it('finds the real reason a tool logged behind FastMCP\'s generic error', () => {
    const log = ['INFO starting', 'Traceback (most recent call last):', '  File "server.py", line 9', 'ClientError: An error occurred (AccessDenied) when calling DescribeAlarms', 'INFO request done', ''].join('\n');
    expect(reasonIn(log)).toBe('ClientError: An error occurred (AccessDenied) when calling DescribeAlarms');
    expect(reasonIn('just one line')).toBe('just one line');
    expect(reasonIn('')).toBeUndefined();
  });
});

describe('forWorker', () => {
  it('leaves a config alone without a worker, a hook, or a command', () => {
    const config = { command: 'uvx', env: { REGION: 'x' } };
    expect(forWorker(config, 'cloudwatch', undefined)).toBe(config);
    expect(forWorker(config, 'cloudwatch', 'w1')).toBe(config);
    setWatchToolEnv(() => ({ ONLY: 'this' }));
    try {
      expect(forWorker({ url: 'https://tools.example' }, 'remote', 'w1')).toEqual({ url: 'https://tools.example' });
      const set = forWorker(config, 'cloudwatch', 'w1');
      expect(set).not.toBe(config);
      expect(JSON.stringify(set)).toBe(JSON.stringify(config));
    } finally {
      setWatchToolEnv(null);
    }
  });

  it('hands the hook the tool, the worker, and the tool\'s own settings', () => {
    const seen: unknown[] = [];
    setWatchToolEnv((tool, workerId, env, toolEnv) => (seen.push([tool, workerId, env.REGION, toolEnv]), {}));
    try {
      forWorker({ command: 'uvx', env: { REGION: 'x' } }, 'cloudwatch', 'w1');
      expect(seen).toEqual([['cloudwatch', 'w1', 'x', { REGION: 'x' }]]);
    } finally {
      setWatchToolEnv(null);
    }
  });
});
