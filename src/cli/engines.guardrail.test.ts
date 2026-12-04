import { describe, expect, it } from 'vitest';

import { guardrailSkipped } from './engines';

// The console promised a guardrail on every worker's Claude call, but Claude
// skips the proxy that adds it with a Bedrock API key or in host mode.
describe('a Bedrock guardrail that cannot apply', () => {
  it('says why in host mode or with a Bedrock API key', () => {
    expect(guardrailSkipped({ OVERCLI_WORKER_CLOUD: 'host' }, true)).toContain('OVERCLI_WORKER_CLOUD=host');
    expect(guardrailSkipped({ AWS_BEARER_TOKEN_BEDROCK: 'k' }, true)).toContain('API key');
  });

  it('stays quiet when none is set, or when calls go through the proxy', () => {
    expect(guardrailSkipped({ OVERCLI_WORKER_CLOUD: 'host', AWS_BEARER_TOKEN_BEDROCK: 'k' }, false)).toBeNull();
    expect(guardrailSkipped({ AWS_REGION: 'us-east-1' }, true)).toBeNull();
  });
});
