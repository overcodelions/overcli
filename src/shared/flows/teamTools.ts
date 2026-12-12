// What a team member can reach, and what its job needs that it can't: told to
// the coordinator, so it doesn't plan work nobody can do, and shown on the
// team page. Read off the member's flow and grants, and its job's own words.

import { parseMcpToolName } from './mcpTools';

export interface MemberTools {
  /// Its flow's tools, every step's together.
  tools: string[];
  /// MCP servers given to it: by its role, its manager or the org.
  servers: string[];
  /// Tools of its that the server found won't sign in.
  problems?: string[];
}

export interface MemberReach {
  can: string[];
  lacks: string[];
}

const SERVICES: Array<{ name: string; job: RegExp; server: RegExp }> = [
  { name: 'Productboard', job: /\bproductboard\b/i, server: /productboard/i },
  { name: 'Jira and Confluence', job: /\b(jira|confluence|atlassian)\b/i, server: /jira|confluence|atlassian/i },
  { name: 'Zendesk', job: /\bzendesk\b/i, server: /zendesk/i },
  { name: 'Bitbucket', job: /\bbitbucket\b/i, server: /bitbucket/i },
];
const WEB_JOB = /\b(competitors?|market research|web search|search the web|review[- ]sites?)\b/i;
/// "Never change Productboard" isn't a need for Productboard.
const NEGATED = /\b(never|not|don['’]t|without|can['’]t|cannot)\b/i;

export function memberReach(has: MemberTools, job: string): MemberReach {
  const named = has.tools.flatMap((t) => parseMcpToolName(t)?.server ?? []);
  const servers = [...new Set([...has.servers, ...named].map((s) => s.replace(/^claude_ai_/, '')))];
  const web = has.tools.some((t) => /^Web(Search|Fetch)\b/.test(t));
  const can = [
    ...(has.tools.some((t) => /^(Read|Grep|Glob)\b/.test(t)) ? ['files'] : []),
    ...(has.tools.some((t) => /^bash\b/i.test(t)) ? ['shell commands'] : []),
    ...(web ? ['web'] : []),
    ...servers,
  ];
  const needs = job.split(/(?<=[.!?;:])\s+|\n+/).filter((s) => !NEGATED.test(s)).join('\n');
  const lacks = SERVICES.filter((s) => s.job.test(needs) && !servers.some((x) => s.server.test(x))).map((s) => s.name);
  if (WEB_JOB.test(needs) && !web) lacks.push('web search');
  return { can, lacks };
}
