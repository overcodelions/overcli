import { describe, expect, it } from 'vitest';

import { guardrailSkipped } from './engines';

// The console promised a guardrail on every worker's Claude call, but Claude
// skips the proxy that adds it with a Bedrock API key or in host mode.
describe('a Bedrock guardrail that cannot apply', () => {
  it('says why in host mode or with a Bedrock API key', () => {
    expect(guardrailSkipped({ OVERCLI_WORKER_CLOUD: 'host' }, true)).toContain('OVERCLI_WORKER_CLOUD=host');
    expect(guardrailSkipped({ AWS_BEARER_TOKEN_BEDROCK: 'k' }, true)).toContain('API key');
  });

  // RRW-docs-guardrail-warning-gaps: set over MCP or in org.json on a server
  // whose Claude never calls Bedrock, it applied to nothing and nothing said so.
  it('says so when Claude here does not call Bedrock at all', () => {
    expect(guardrailSkipped({}, true)).toContain('CLAUDE_CODE_USE_BEDROCK');
    expect(guardrailSkipped({ AWS_REGION: 'us-east-1', CLAUDE_CODE_USE_BEDROCK: '0' }, true)).toContain('carry no guardrail');
  });

  it('stays quiet when none is set, or when calls go through the proxy', () => {
    expect(guardrailSkipped({ OVERCLI_WORKER_CLOUD: 'host', AWS_BEARER_TOKEN_BEDROCK: 'k' }, false)).toBeNull();
    expect(guardrailSkipped({ AWS_REGION: 'us-east-1', CLAUDE_CODE_USE_BEDROCK: '1' }, true)).toBeNull();
    expect(guardrailSkipped({}, false)).toBeNull();
  });
});
