import { describe, expect, it } from 'vitest';
import { memberReach } from './teamTools';

describe('memberReach', () => {
  it('names what the job needs and the member has no tool for', () => {
    const job = 'Check claims against feature requests in Productboard. Find what competitors offer.';
    expect(memberReach({ tools: ['Read'], servers: [] }, job)).toEqual({ can: ['files'], lacks: ['Productboard', 'web search'] });
  });

  it('counts tools from grants and from the flow alike', () => {
    const job = 'Read Jira tickets and Productboard notes. Scan competitors.';
    const has = { tools: ['WebFetch', 'mcp__claude_ai_Atlassian__getJiraIssue'], servers: ['overapi-productboard'] };
    expect(memberReach(has, job).lacks).toEqual([]);
  });

  it('does not take a ban for a need', () => {
    expect(memberReach({ tools: [], servers: [] }, 'Read only: you never change Productboard. Do not do market research.').lacks).toEqual([]);
  });
});
