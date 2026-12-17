// Who in the org may do what with the workers.
//
// The desktop app never needed this: one person, one roster, every action
// theirs. Once workers live on a shared box and anyone can reach them through
// Slack or MCP, every action needs an answer to "may this person do that?".
// This module is that answer, as pure functions over a policy file the
// operator writes (`<state dir>/org.json`) and the roster as it is.
//
// The default is narrow on purpose. With no policy file, a remote caller can
// see workers that are visible to everyone and manage the ones they manage —
// and nobody can hire. Opening hiring is a decision someone writes down.

import type { OrgTierModels, TierModels } from '../flows/tierModels';
import { ACCESS_LEVELS, commandGrant, commandOf, type AccessLevel, type WorkerAccess } from './access';
import type { UUID } from '../types';
import type { Worker, WorkerVisibility } from '../flows/worker';
import { isSlackUserId } from '../flows/worker';
import { managerFor } from '../flows/org';
import { parseToolScope, type ToolScopes } from '../flows/toolScope';
import { PREMIUM_MODELS, canonicalizePremiumModel, isSupportedPremiumModel, type FlowModelDefaults, type ModelSpeed } from '../modelCatalog';
import { isModelCeiling, type ModelCeiling } from '../flows/modelCeiling';

/// A role the org has approved for hiring: a known job, a known cost, and
/// tools cleared in advance. Hiring from one skips the drafter's interview,
/// and its tools need no approver even when they are not on the org-wide
/// cleared list.
export interface OrgRole {
  name: string;
  /// The job, as it would be typed into the hire box.
  job: string;
  /// MCP servers this role may have without approval.
  tools: string[];
  budgetUSDPerMonth: number;
  /// Hired from this role, a worker pushes fixes onto the team's open pull
  /// requests (WorkerCaps.continueOpenPrs). Only an admin adds a role, so only
  /// an admin grants this.
  teamPullRequests?: boolean;
}

export interface OrgPolicy {
  /// The org's name, shown in the console, Slack messages and MCP. Absent:
  /// "your org".
  name?: string;
  /// The Slack workspace this org is. The bridge refuses a bot token from any
  /// other, so a box set up for one org never answers another's people.
  slackTeamId?: string;
  /// The address people reach the console at, e.g.
  /// https://overcli.acme.internal:7420. Links sent from Slack (invites) are
  /// built on it, since a Slack event cannot say where the console lives.
  publicUrl?: string;
  /// IANA zone for "today" and schedules shown to people, e.g.
  /// America/New_York. Absent: the server's own.
  timezone?: string;
  /// The approved role catalog.
  roles: OrgRole[];
  /// Slack member ids that may do anything: hire past allowances, manage any
  /// worker, widen visibility, decide pending hires.
  admins: string[];
  /// Who may hire. `'*'` is everyone who can reach the server.
  hirers: '*' | string[];
  /// What one person's workers may cost each month in total before a new
  /// hire needs an approver. Zero means every hire needs one.
  budgetAllowanceUSD: number;
  /// What one person may spend a month of a worker that isn't theirs, per
  /// worker: their asks stop there, and they're warned at `alertAtPercent`.
  /// Absent: $100 (`otherPeopleLimit`). 0: no limit.
  otherPeopleLimitUSD?: number;
  /// Per-person limits that override `otherPeopleLimitUSD`, by Slack id.
  /// 0: no limit for them.
  otherPeopleLimits?: Record<string, number>;
  /// Extra on top of someone's limit for one month only, by Slack id: the
  /// month (`YYYY-MM`, the server's local time, as spend is counted) and the
  /// dollars per worker. A month that has passed counts for nothing.
  otherPeopleExtras?: Record<string, OtherPeopleExtra>;
  /// Per-person allowances that override `budgetAllowanceUSD`.
  allowances: Record<string, number>;
  /// Who decides hires over an allowance. Empty falls back to the admins.
  approvers: string[];
  /// Named groups of people, for `visibility: 'team'`: a worker is visible
  /// to everyone who shares a team with its manager.
  teams: Record<string, string[]>;
  /// MCP servers a hire may be granted without an admin. Absent: none — a
  /// hire starts with no connectors and someone grants them by hand.
  allowedMcpServers?: string[];
  /// MCP servers every worker gets, without anyone giving them — tools that
  /// read, mostly. Absent: none.
  sharedMcpServers?: string[];
  /// How much of each tool a worker gets unless its own scope says
  /// otherwise, by tool name (toolScope.ts). Absent: the whole tool.
  toolDefaults?: ToolScopes;
  /// Whether making a worker visible to the whole org needs an admin.
  orgVisibilityNeedsAdmin: boolean;
  /// overgo looks for trouble in workers' runs by itself (OrgService.tuningWatchDue).
  tuningWatch: boolean;
  /// Whether a worker on the org's server must ask before it reads the web
  /// (WebSearch, WebFetch). Off by default: research is most of what
  /// workers do, and a manager asked before every page stops reading them.
  /// On for a server whose network can reach things the web must not (see
  /// docs/security.md).
  webNeedsApproval: boolean;
  /// How workers open web pages (WebFetch): `ask` before each step that
  /// does, `safe` without asking when the address came from the ask, a
  /// search result or a page it read (src/main/safeFetch.ts), `any` freely.
  /// From `webNeedsApproval` when unset (true: ask, false: any), else safe.
  webFetch: WebFetchMode;
  /// Tools whose keys belong to a service account rather than a person, as
  /// an admin said: no "acts as a person" warning on them.
  serviceAccounts?: string[];
  /// Tools whose output may hold customer data (a log reader, a support
  /// inbox), by server name. A worker that has one of them is ephemeral:
  /// what it read and said is kept only while the conversation is open,
  /// then purged (src/main/org/ephemeralPurge.ts). Absent: none.
  sensitiveTools?: string[];
  /// The org's own sites (`acme.atlassian.net`, `wiki.acme.com`): a safe
  /// fetch opens them, and the pages under them, whatever the address.
  ownDomains: string[];
  /// Anyone in the org's Slack who asks (`/overgo join`) gets in straight
  /// away, as someone who can ask workers things. Off: an admin lets them in.
  openJoin: boolean;
  /// Scrub credentials (passwords, AWS keys, tokens, the server's stored
  /// secrets) out of everything a worker says to people: Slack, the console's
  /// answers, notifications. On unless an admin turns it off.
  redactSecrets: boolean;
  /// Who may see each connected repo's code, by repo name. A worker that
  /// reads a repo answers only the people allowed on it (and its manager and
  /// the admins): anyone else who may ask it is refused, since a worker
  /// answers with its own access, not the asker's. A repo left out: anyone
  /// who may ask the worker, as before.
  repoAudiences?: Record<string, Audience>;
  /// The org's ground rules, in every worker's prompt above its job: what no
  /// worker here does, whoever asks. Words to a model, not a wall: the
  /// audiences, the Slack limits and the guardrail are what hold.
  groundRules?: string;
  /// The most lines of code one Slack message may carry; past it, the code
  /// is kept out and the reader is pointed at the console. Source files
  /// posted to Slack are held to it too. 0 or absent: no limit.
  slackCodeLines: number;
  /// Whether overgo may post into Slack channels shared with another
  /// organisation (Slack Connect). Off: such a post is refused.
  externalSlackChannels: boolean;
  /// A Bedrock guardrail on workers' Claude calls that go through the
  /// server's Bedrock proxy (bedrockProxy.ts): not the ones Claude makes
  /// straight to Bedrock, see `guardrailSkipped`. Absent: none.
  bedrockGuardrail?: BedrockGuardrail;
  /// What workers may do on the server (Setup → Workers → Permissions).
  /// Absent: what `overcli serve --allow-tool` says, as before.
  workerAccess?: WorkerAccess;
  /// Model ids as the server's provider names them (Bedrock, Vertex), by the
  /// id overcli knows: `{ "claude-opus-5-5": "us.anthropic.claude-opus-5-5" }`.
  /// Absent ones are translated by rule (`providerModelId`).
  providerModels?: Record<string, string>;
  /// Which model each speed tier means on this server, per provider:
  /// `{ "claude": { "fast": "claude-haiku-5-5" } }`. Over the machine's own
  /// settings. A tier left out follows the catalog.
  modelDefaults?: FlowModelDefaults;
  /// The highest tier a worker that doesn't write code may run: a step or turn
  /// above it runs at it instead (shared/flows/modelCeiling.ts). Absent: none.
  workerModelCeiling?: ModelCeiling;
  /// The org's model for each tier, from any provider the server can run
  /// (shared/flows/tierModels.ts): a step or worker turn at a tier set here
  /// runs on it, whatever its flow names. Absent or a tier left out: Auto.
  tierModels?: OrgTierModels;
  /// What every worker together may cost in a month. Past it, scheduled runs
  /// stop until the month turns or someone raises it. Absent: no org cap,
  /// only each worker's own budget.
  orgBudgetUSD?: number;
  /// Tell a worker's manager (and the admins, for the org cap) when spend
  /// passes this share of a budget. 0 turns the warnings off.
  alertAtPercent: number;
  /// Reports' time saved: a run that opened a pull request counts as this
  /// many times its agent time, and at least `prSavedMinHours`. Other work
  /// counts at the report's usual 1.5×.
  prSavedMultiplier: number;
  prSavedMinHours: number;
  /// Keep the decision log and finished runs this many days. Absent: forever.
  retentionDays?: number;
  /// How many answers, and how many runs in a checkout of their own, every
  /// worker together may have going at once (flows/pools.ts). Absent: what
  /// the machine can take. The server's environment, when set, wins.
  answersAtOnce?: number;
  codeRunsAtOnce?: number;
  /// The same for workers' runs with no checkout: reviews, research, ticket updates.
  lightRunsAtOnce?: number;
  /// Sign in with the company's identity provider (OpenID Connect).
  sso?: OrgSso;
  /// Who is who by work email, for SSO: email → Slack member id. People not
  /// listed are looked up in Slack by email when the bot may.
  people: Record<string, string>;
  /// Other overcli servers in the company, shown together on Admin.
  fleet: Array<{ name: string; url: string }>;
}

export interface OrgSso {
  /// The provider's issuer URL, e.g. https://acme.okta.example or
  /// https://login.microsoftonline.com/<tenant>/v2.0.
  issuer: string;
  clientId: string;
  /// Only these email domains may sign in. Empty: any the provider vouches for.
  allowedDomains: string[];
  /// Sign-in links and pasted tokens stop working in the browser; everyone
  /// signs in through the provider. Scripts' tokens still work.
  required: boolean;
}

/// A guardrail made in Bedrock: its id (or ARN) and the version to apply,
/// a number or DRAFT.
export interface BedrockGuardrail {
  id: string;
  version: string;
}

/// Lines of code a Slack message may carry unless the org says otherwise:
/// none set, no limit. An org opts in, so no server's answers change on an
/// upgrade.
export const DEFAULT_SLACK_CODE_LINES = 0;

export const DEFAULT_ORG_POLICY: OrgPolicy = {
  roles: [],
  admins: [],
  hirers: [],
  budgetAllowanceUSD: 0,
  allowances: {},
  approvers: [],
  teams: {},
  orgVisibilityNeedsAdmin: true,
  tuningWatch: true,
  webNeedsApproval: false,
  webFetch: 'safe',
  ownDomains: [],
  openJoin: false,
  redactSecrets: true,
  slackCodeLines: DEFAULT_SLACK_CODE_LINES,
  externalSlackChannels: false,
  alertAtPercent: 80,
  prSavedMultiplier: 6,
  prSavedMinHours: 1,
  people: {},
  fleet: [],
};

/// The person (or program) behind a call.
export interface OrgCaller {
  /// The Slack member id, which is how the org layer knows people. Absent for
  /// a service token that is not anyone in Slack.
  slackUserId?: string;
  name: string;
  /// Granted by a token minted with `--admin`, or by `OrgPolicy.admins`.
  admin: boolean;
  /// Where the request came from, when it says: 'overcli chat' for a chat in
  /// the desktop app reaching the org's MCP server. Recorded in the decision log.
  via?: string;
}

export type WebFetchMode = 'ask' | 'safe' | 'any';

function strings(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : [];
}

/// Read a policy file's JSON into a policy, keeping what is well-formed and
/// reporting the rest. A typo must not silently open hiring to everyone, so a
/// malformed field falls back to its NARROW default, never a wide one.
export function parseOrgPolicy(raw: unknown): { policy: OrgPolicy; warnings: string[] } {
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { policy: { ...DEFAULT_ORG_POLICY }, warnings: ['The org policy is not a JSON object; using the defaults.'] };
  }
  const r = raw as Record<string, unknown>;
  const ids = (key: string): string[] => {
    const list = strings(r[key]);
    for (const id of list) if (!isSlackUserId(id)) warnings.push(`${key}: "${id}" is not a Slack member id.`);
    return list.filter(isSlackUserId);
  };
  const hirers: OrgPolicy['hirers'] = r.hirers === '*' ? '*' : ids('hirers');
  const num = (key: string, fallback: number): number => {
    const v = r[key];
    if (v === undefined) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      warnings.push(`${key} must be a number of dollars, zero or more.`);
      return fallback;
    }
    return v;
  };
  const allowances: Record<string, number> = {};
  if (r.allowances && typeof r.allowances === 'object') {
    for (const [id, v] of Object.entries(r.allowances as Record<string, unknown>)) {
      if (isSlackUserId(id) && typeof v === 'number' && Number.isFinite(v) && v >= 0) allowances[id] = v;
      else warnings.push(`allowances: "${id}" needs a Slack member id and a dollar amount.`);
    }
  }
  const otherPeopleLimits: Record<string, number> = {};
  if (r.otherPeopleLimits && typeof r.otherPeopleLimits === 'object') {
    for (const [id, v] of Object.entries(r.otherPeopleLimits as Record<string, unknown>)) {
      if (isSlackUserId(id) && typeof v === 'number' && Number.isFinite(v) && v >= 0) otherPeopleLimits[id] = v;
      else warnings.push(`otherPeopleLimits: "${id}" needs a Slack member id and a dollar amount.`);
    }
  }
  const otherPeopleExtras: Record<string, OtherPeopleExtra> = {};
  if (r.otherPeopleExtras && typeof r.otherPeopleExtras === 'object') {
    for (const [id, v] of Object.entries(r.otherPeopleExtras as Record<string, unknown>)) {
      const e = v as { month?: unknown; workers?: unknown } | null;
      const workers: Record<string, number> = {};
      if (e && typeof e.workers === 'object' && e.workers) {
        for (const [w, n] of Object.entries(e.workers as Record<string, unknown>)) if (typeof n === 'number' && Number.isFinite(n) && n > 0) workers[w] = n;
      }
      if (isSlackUserId(id) && e && typeof e.month === 'string' && MONTH_KEY.test(e.month)) otherPeopleExtras[id] = { month: e.month, workers };
      else warnings.push(`otherPeopleExtras: "${id}" needs a Slack member id, a month like 2026-12 and dollars per worker.`);
    }
  }
  const teams: Record<string, string[]> = {};
  if (r.teams && typeof r.teams === 'object') {
    for (const [name, members] of Object.entries(r.teams as Record<string, unknown>)) {
      teams[name] = strings(members).filter(isSlackUserId);
    }
  }
  const text = (key: string, max: number): string | undefined => {
    const v = r[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !v.trim() || v.length > max) {
      warnings.push(`${key} must be text of at most ${max} characters.`);
      return undefined;
    }
    return v.trim();
  };
  let slackTeamId = text('slackTeamId', 20);
  if (slackTeamId && !/^[TE][A-Z0-9]{6,}$/.test(slackTeamId)) {
    warnings.push(`slackTeamId "${slackTeamId}" is not a Slack workspace id (T…).`);
    slackTeamId = undefined;
  }
  let publicUrl = text('publicUrl', 200);
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
      publicUrl = `${u.protocol}//${u.host}`;
    } catch {
      warnings.push(`publicUrl "${publicUrl}" is not a web address.`);
      publicUrl = undefined;
    }
  }
  let timezone = text('timezone', 60);
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      warnings.push(`timezone "${timezone}" is not a time zone this server knows.`);
      timezone = undefined;
    }
  }
  const roles: OrgRole[] = [];
  if (r.roles !== undefined) {
    if (!Array.isArray(r.roles)) warnings.push('roles must be a list.');
    else {
      for (const raw of r.roles as unknown[]) {
        const role = raw as Record<string, unknown>;
        const name = typeof role?.name === 'string' ? role.name.trim() : '';
        const job = typeof role?.job === 'string' ? role.job.trim() : '';
        const budget = role?.budgetUSDPerMonth;
        if (!name || job.length < 20 || typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
          warnings.push(`roles: "${name || '(unnamed)'}" needs a name, a job of a sentence or more, and a budgetUSDPerMonth above zero.`);
          continue;
        }
        roles.push({ name, job, tools: strings(role.tools), budgetUSDPerMonth: budget, ...(role.teamPullRequests === true ? { teamPullRequests: true } : {}) });
      }
    }
  }
  const orgBudget = r.orgBudgetUSD === undefined ? undefined : num('orgBudgetUSD', 0) || undefined;
  const alertAt = num('alertAtPercent', 80);
  if (alertAt > 100) warnings.push('alertAtPercent must be between 0 and 100.');
  const between = (key: string, fallback: number, max: number, what: string): number => {
    const v = r[key];
    if (v === undefined) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > max) {
      warnings.push(`${key} must be ${what} above 0 and at most ${max}.`);
      return fallback;
    }
    return v;
  };
  const prSavedMultiplier = between('prSavedMultiplier', 6, 50, 'a multiple');
  const prSavedMinHours = between('prSavedMinHours', 1, 24, 'a number of hours');
  let retentionDays: number | undefined;
  if (r.retentionDays !== undefined) {
    const v = r.retentionDays;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 7) retentionDays = v;
    else warnings.push('retentionDays must be a whole number of days, 7 or more.');
  }
  const atOnce = (key: 'answersAtOnce' | 'codeRunsAtOnce' | 'lightRunsAtOnce'): number | undefined => {
    const v = r[key];
    if (v === undefined) return undefined;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 256) return v;
    warnings.push(`${key} must be a whole number from 1 to 256.`);
    return undefined;
  };
  const answersAtOnce = atOnce('answersAtOnce');
  const codeRunsAtOnce = atOnce('codeRunsAtOnce');
  const lightRunsAtOnce = atOnce('lightRunsAtOnce');
  let sso: OrgSso | undefined;
  if (r.sso !== undefined) {
    const o = (r.sso ?? {}) as Record<string, unknown>;
    let issuer = typeof o.issuer === 'string' ? o.issuer.trim().replace(/\/+$/, '') : '';
    try {
      if (new URL(issuer).protocol !== 'https:') issuer = '';
    } catch {
      issuer = '';
    }
    const clientId = typeof o.clientId === 'string' ? o.clientId.trim() : '';
    if (!issuer || !clientId) warnings.push('sso needs an https issuer and a clientId.');
    else sso = { issuer, clientId, allowedDomains: strings(o.allowedDomains).map((d) => d.toLowerCase().replace(/^@/, '')), required: o.required === true };
  }
  const people: Record<string, string> = {};
  if (r.people && typeof r.people === 'object' && !Array.isArray(r.people)) {
    for (const [email, id] of Object.entries(r.people as Record<string, unknown>)) {
      if (/^[^@\s]+@[^@\s]+$/.test(email) && typeof id === 'string' && isSlackUserId(id)) people[email.toLowerCase()] = id;
      else warnings.push(`people: "${email}" needs a work email and a Slack member id.`);
    }
  }
  const fleet: Array<{ name: string; url: string }> = [];
  if (Array.isArray(r.fleet)) {
    for (const raw of r.fleet as unknown[]) {
      const f = (raw ?? {}) as Record<string, unknown>;
      const name = typeof f.name === 'string' ? f.name.trim() : '';
      try {
        const u = new URL(typeof f.url === 'string' ? f.url : '');
        if (!name || (u.protocol !== 'https:' && u.protocol !== 'http:')) throw new Error('bad');
        fleet.push({ name, url: `${u.protocol}//${u.host}` });
      } catch {
        warnings.push(`fleet: "${name || '(unnamed)'}" needs a name and a web address.`);
      }
    }
  }
  return {
    policy: {
      ...(text('name', 80) ? { name: text('name', 80) } : {}),
      ...(slackTeamId ? { slackTeamId } : {}),
      ...(timezone ? { timezone } : {}),
      ...(publicUrl ? { publicUrl } : {}),
      roles,
      admins: ids('admins'),
      hirers,
      budgetAllowanceUSD: num('budgetAllowanceUSD', 0),
      ...(r.otherPeopleLimitUSD !== undefined ? { otherPeopleLimitUSD: num('otherPeopleLimitUSD', DEFAULT_OTHER_PEOPLE_LIMIT_USD) } : {}),
      ...(Object.keys(otherPeopleLimits).length ? { otherPeopleLimits } : {}),
      ...(Object.keys(otherPeopleExtras).length ? { otherPeopleExtras } : {}),
      allowances,
      approvers: ids('approvers'),
      teams,
      ...(r.allowedMcpServers !== undefined ? { allowedMcpServers: strings(r.allowedMcpServers) } : {}),
      ...(r.sharedMcpServers !== undefined ? { sharedMcpServers: strings(r.sharedMcpServers) } : {}),
      ...(r.serviceAccounts !== undefined ? { serviceAccounts: strings(r.serviceAccounts) } : {}),
      ...(r.sensitiveTools !== undefined ? { sensitiveTools: strings(r.sensitiveTools) } : {}),
      ...(() => {
        const raw = r.toolDefaults && typeof r.toolDefaults === 'object' ? (r.toolDefaults as Record<string, unknown>) : {};
        const out: ToolScopes = {};
        for (const [name, v] of Object.entries(raw)) {
          const scope = parseToolScope(v);
          if (scope && scope.mode !== 'full' && /^[A-Za-z0-9 ._-]{1,80}$/.test(name)) out[name] = scope;
        }
        return Object.keys(out).length ? { toolDefaults: out } : {};
      })(),
      orgVisibilityNeedsAdmin: r.orgVisibilityNeedsAdmin !== false,
      tuningWatch: r.tuningWatch !== false,
      ...(() => {
        const set = r.webFetch === 'ask' || r.webFetch === 'safe' || r.webFetch === 'any' ? r.webFetch : undefined;
        if (r.webFetch !== undefined && !set) warnings.push('webFetch must be "ask", "safe" or "any".');
        const webFetch: WebFetchMode = set ?? (r.webNeedsApproval === true ? 'ask' : r.webNeedsApproval === false ? 'any' : 'safe');
        return { webFetch, webNeedsApproval: webFetch === 'ask' };
      })(),
      ownDomains: strings(r.ownDomains).filter((d) => {
        const ok = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(d);
        if (!ok) warnings.push(`ownDomains: "${d}" is not a site name like acme.atlassian.net.`);
        return ok;
      }),
      openJoin: r.openJoin === true,
      redactSecrets: r.redactSecrets !== false,
      ...parseRepoAudiences(r.repoAudiences, warnings),
      ...(() => {
        if (r.groundRules === undefined) return {};
        if (typeof r.groundRules !== 'string') {
          warnings.push('groundRules must be text.');
          return {};
        }
        const text = r.groundRules.trim();
        if (text.length > MAX_GROUND_RULES) warnings.push(`groundRules must be at most ${MAX_GROUND_RULES} characters.`);
        return text ? { groundRules: text.slice(0, MAX_GROUND_RULES) } : {};
      })(),
      slackCodeLines: (() => {
        const v = r.slackCodeLines;
        if (v === undefined) return DEFAULT_SLACK_CODE_LINES;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
          warnings.push('slackCodeLines must be a whole number of lines, zero or more.');
          return DEFAULT_SLACK_CODE_LINES;
        }
        return v;
      })(),
      externalSlackChannels: r.externalSlackChannels === true,
      ...(() => {
        if (r.bedrockGuardrail === undefined) return {};
        const g = r.bedrockGuardrail && typeof r.bedrockGuardrail === 'object' && !Array.isArray(r.bedrockGuardrail) ? (r.bedrockGuardrail as Record<string, unknown>) : null;
        const id = typeof g?.id === 'string' ? g.id.trim() : '';
        const version = typeof g?.version === 'number' ? String(g.version) : typeof g?.version === 'string' ? g.version.trim() : '';
        if (!GUARDRAIL_ID.test(id) || !GUARDRAIL_VERSION.test(version)) {
          warnings.push('bedrockGuardrail needs an id (or ARN) and a version: a number or DRAFT.');
          return {};
        }
        return { bedrockGuardrail: { id, version } };
      })(),
      ...(() => {
        if (r.workerAccess === undefined) return {};
        const a = r.workerAccess && typeof r.workerAccess === 'object' && !Array.isArray(r.workerAccess) ? (r.workerAccess as Record<string, unknown>) : null;
        if (!a || !ACCESS_LEVELS.includes(a.level as AccessLevel)) {
          warnings.push('workerAccess needs a level: read, standard, shell or everything.');
          return {};
        }
        // Saved as the bare command, so a pasted `Bash(git log:*)` reads back as `git log`.
        const commands = [...new Set(strings(a.commands).map(commandOf).filter(Boolean))];
        for (const c of commands) if (!commandGrant(c)) warnings.push(`workerAccess: "${c}" can't be allowed: list one command by how it starts, like "git log", with no ; | & $ ( ) or redirects.`);
        const tools = strings(a.tools);
        for (const t of tools) if (!/^[\w.-]{1,120}$/.test(t)) warnings.push(`workerAccess: "${t}" is not a tool name.`);
        return { workerAccess: { level: a.level as AccessLevel, commands: commands.filter((c) => commandGrant(c)), tools: tools.filter((t) => /^[\w.-]{1,120}$/.test(t)) } };
      })(),
      ...(() => {
        if (r.providerModels === undefined) return {};
        const out: Record<string, string> = {};
        const raw = r.providerModels && typeof r.providerModels === 'object' && !Array.isArray(r.providerModels) ? (r.providerModels as Record<string, unknown>) : null;
        if (!raw) warnings.push('providerModels must map model ids to the provider\'s ids.');
        for (const [from, to] of Object.entries(raw ?? {})) {
          if (typeof to === 'string' && /^[\w.:@/-]{1,200}$/.test(to.trim()) && /^[\w.:@-]{1,100}$/.test(from)) out[from] = to.trim();
          else warnings.push(`providerModels: "${from}" needs a model id like us.anthropic.claude-opus-5-5.`);
        }
        return Object.keys(out).length ? { providerModels: out } : {};
      })(),
      ...parseModelDefaults(r.modelDefaults, warnings),
      ...parseTierModels(r.tierModels, warnings),
      ...(() => {
        if (r.workerModelCeiling === undefined) return {};
        if (isModelCeiling(r.workerModelCeiling)) return { workerModelCeiling: r.workerModelCeiling };
        warnings.push('workerModelCeiling must be "fast", "standard" or "thinking".');
        return {};
      })(),
      ...(orgBudget ? { orgBudgetUSD: orgBudget } : {}),
      alertAtPercent: Math.min(alertAt, 100),
      prSavedMultiplier,
      prSavedMinHours,
      ...(retentionDays ? { retentionDays } : {}),
      ...(answersAtOnce ? { answersAtOnce } : {}),
      ...(codeRunsAtOnce ? { codeRunsAtOnce } : {}),
      ...(lightRunsAtOnce ? { lightRunsAtOnce } : {}),
      ...(sso ? { sso } : {}),
      people,
      fleet,
    },
    warnings,
  };
}

/// The longest the ground rules may be: they ride in every worker turn.
export const MAX_GROUND_RULES = 4000;
const GUARDRAIL_ID = /^(?:[a-z0-9]{1,64}|arn:aws[a-z-]*:bedrock:[a-z0-9-]+:\d+:guardrail\/[a-z0-9]{1,64})$/;
const GUARDRAIL_VERSION = /^(?:DRAFT|[1-9]\d{0,7})$/;

/// org.json's `repoAudiences`: repo name → who may see its code.
function parseRepoAudiences(raw: unknown, warnings: string[]): { repoAudiences?: Record<string, Audience> } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('repoAudiences must map repo names to who may see them.');
    return {};
  }
  const out: Record<string, Audience> = {};
  for (const [repo, v] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseAudience(v);
    if (!/^[\w.-]{1,100}$/.test(repo)) warnings.push(`repoAudiences: "${repo}" is not a repo name.`);
    else if (!parsed.ok) warnings.push(`repoAudiences: ${repo}: ${parsed.error}`);
    else if (isEmptyAudience(parsed.audience)) warnings.push(`repoAudiences: ${repo}: pick at least one person, group or role.`);
    else out[repo] = parsed.audience;
  }
  return Object.keys(out).length ? { repoAudiences: out } : {};
}

/// The repos among `repos` whose code `caller` may not see: the ones the org
/// has given an audience that leaves them out. Admins see every repo.
export function reposHiddenFrom(policy: OrgPolicy, caller: OrgCaller, repos: readonly string[]): string[] {
  if (isAdmin(policy, caller)) return [];
  const audiences = policy.repoAudiences ?? {};
  return repos.filter((r) => audiences[r] && !inAudience(policy, caller, audiences[r]));
}

const MODEL_TIERS: readonly ModelSpeed[] = ['fast', 'standard', 'thinking', 'frontier'];

/// org.json's `modelDefaults`: only providers, tiers and models overcli knows,
/// so a typo is said rather than quietly sending every turn to the catalog.
function parseModelDefaults(raw: unknown, warnings: string[]): { modelDefaults?: FlowModelDefaults } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('modelDefaults must map a provider to its tiers, like { "claude": { "fast": "claude-sonnet-5-5" } }.');
    return {};
  }
  const out: FlowModelDefaults = {};
  for (const [backend, tiers] of Object.entries(raw as Record<string, unknown>)) {
    if (!(backend in PREMIUM_MODELS)) {
      warnings.push(`modelDefaults: "${backend}" is not a provider (claude, codex, gemini or copilot).`);
      continue;
    }
    const b = backend as keyof typeof PREMIUM_MODELS;
    if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers)) {
      warnings.push(`modelDefaults: ${backend} needs its tiers, like { "fast": "${PREMIUM_MODELS[b].at(-1)}" }.`);
      continue;
    }
    for (const [tier, model] of Object.entries(tiers as Record<string, unknown>)) {
      const id = typeof model === 'string' ? canonicalizePremiumModel(b, model.trim()) : '';
      if (!MODEL_TIERS.includes(tier as ModelSpeed)) warnings.push(`modelDefaults: ${backend} has no "${tier}" tier (fast, standard, thinking or frontier).`);
      else if (!isSupportedPremiumModel(b, id)) warnings.push(`modelDefaults: ${backend} ${tier} "${String(model)}" is not a model overcli offers.`);
      else (out[b] ??= {})[tier as ModelSpeed] = id;
    }
  }
  return Object.keys(out).length ? { modelDefaults: out } : {};
}

/// One row of org.json's `tierModels`: tiers overcli knows, each on a model
/// its provider offers.
function parseTierRow(raw: unknown, where: string, warnings: string[]): TierModels {
  const out: TierModels = {};
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${where} must map a tier to a model, like { "fast": { "backend": "claude", "model": "claude-sonnet-5-5" } }.`);
    return out;
  }
  for (const [tier, ref] of Object.entries(raw as Record<string, unknown>)) {
    if (!MODEL_TIERS.includes(tier as ModelSpeed)) {
      warnings.push(`${where}: there is no "${tier}" tier (fast, standard, thinking or frontier).`);
      continue;
    }
    if (ref === null) continue;
    const r = ref as { backend?: unknown; model?: unknown };
    const backend = typeof r?.backend === 'string' ? r.backend : '';
    if (!(backend in PREMIUM_MODELS)) {
      warnings.push(`${where}: ${tier} needs a provider (claude, codex, gemini or copilot).`);
      continue;
    }
    const b = backend as keyof typeof PREMIUM_MODELS;
    const id = typeof r.model === 'string' ? canonicalizePremiumModel(b, r.model.trim()) : '';
    if (!isSupportedPremiumModel(b, id)) warnings.push(`${where}: ${tier} "${String(r.model)}" is not a ${backend} model overcli offers.`);
    else out[tier as ModelSpeed] = { backend: b, model: id };
  }
  return out;
}

/// org.json's `tierModels`: `{ code, other }`, a row each. A single row (the
/// shape before there were two) applies to both.
function parseTierModels(raw: unknown, warnings: string[]): { tierModels?: OrgTierModels } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('tierModels must be { "code": { tier: model }, "other": { tier: model } }.');
    return {};
  }
  const keys = Object.keys(raw as Record<string, unknown>);
  if (keys.some((k) => MODEL_TIERS.includes(k as ModelSpeed))) {
    const row = parseTierRow(raw, 'tierModels', warnings);
    return Object.keys(row).length ? { tierModels: { code: row, other: row } } : {};
  }
  const out: OrgTierModels = {};
  for (const k of keys) {
    if (k !== 'code' && k !== 'other') {
      warnings.push(`tierModels: "${k}" is not a row (code or other).`);
      continue;
    }
    const row = parseTierRow((raw as Record<string, unknown>)[k], `tierModels.${k}`, warnings);
    if (Object.keys(row).length) out[k] = row;
  }
  return Object.keys(out).length ? { tierModels: out } : {};
}

export function isAdmin(policy: OrgPolicy, caller: OrgCaller): boolean {
  return caller.admin || (!!caller.slackUserId && policy.admins.includes(caller.slackUserId));
}

type RosterWorker = Pick<Worker, 'id' | 'reportsTo' | 'enabled' | 'manager' | 'visibility'> & Partial<Pick<Worker, 'audience'>>;

/// The person a worker answers to — its own manager, or the nearest one up
/// the chain. Managing a worker means being that person.
export function managesWorker(roster: readonly RosterWorker[], workerId: UUID, caller: OrgCaller): boolean {
  if (!caller.slackUserId) return false;
  return managerFor(roster, workerId)?.slackUserId === caller.slackUserId;
}

export function canManage(policy: OrgPolicy, roster: readonly RosterWorker[], workerId: UUID, caller: OrgCaller): boolean {
  return isAdmin(policy, caller) || managesWorker(roster, workerId, caller);
}

export function sharesTeam(policy: OrgPolicy, a: string, b: string): boolean {
  return Object.values(policy.teams).some((members) => members.includes(a) && members.includes(b));
}

// ---- AUDIENCES ------------------------------------------------------------

/// Roles a worker, team or idea can be opened to, beside people and groups.
export type AudienceRole = 'admin' | 'approver' | 'hirer';
export const AUDIENCE_ROLES: Array<[AudienceRole, string]> = [
  ['admin', 'Admins'],
  ['approver', 'Hire approvers'],
  ['hirer', 'People who can hire'],
];

/// Who a worker, team or idea is open to when it's picked rather than "only
/// its manager" or "everyone": any of these people (Slack ids), anyone in
/// these groups (`team:<name>`, the org's people teams) or with these roles.
/// Read live, so joining a group or gaining a role gains access with it.
export interface Audience {
  people?: string[];
  groups?: string[];
  roles?: AudienceRole[];
}

export function inAudience(policy: OrgPolicy, caller: OrgCaller, a: Audience): boolean {
  const roles = a.roles ?? [];
  if (roles.includes('admin') && isAdmin(policy, caller)) return true;
  const id = caller.slackUserId;
  if (!id) return false;
  if ((a.people ?? []).includes(id)) return true;
  if ((a.groups ?? []).some((g) => g.startsWith('team:') && (policy.teams[g.slice(5)] ?? []).includes(id))) return true;
  if (roles.includes('approver') && approversFor(policy).includes(id)) return true;
  if (roles.includes('hirer') && (policy.hirers === '*' || policy.hirers.includes(id))) return true;
  return false;
}

/// Nobody picked: no people, groups or roles.
export function isEmptyAudience(a: Audience): boolean {
  return !a.people?.length && !a.groups?.length && !a.roles?.length;
}

/// An audience from a request, or an error saying what's wrong with it.
export function parseAudience(raw: unknown): { ok: true; audience: Audience } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Pick who can use it.' };
  const r = raw as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))] : []);
  const people = list(r.people);
  const groups = list(r.groups);
  const roles = list(r.roles);
  if (people.some((p) => !isSlackUserId(p))) return { ok: false, error: 'People are picked by their Slack member id.' };
  if (groups.some((g) => !/^team:.{1,80}$/.test(g))) return { ok: false, error: 'That isn’t one of the org’s groups.' };
  if (roles.some((x) => !AUDIENCE_ROLES.some(([k]) => k === x))) return { ok: false, error: 'Roles are admins, hire approvers or people who can hire.' };
  if (people.length + groups.length + roles.length > 200) return { ok: false, error: 'That’s too many to pick one by one: pick a group instead.' };
  return { ok: true, audience: { ...(people.length ? { people } : {}), ...(groups.length ? { groups } : {}), ...(roles.length ? { roles: roles as AudienceRole[] } : {}) } };
}

/// Who may see a worker and ask it things.
export function canSee(policy: OrgPolicy, roster: readonly RosterWorker[], workerId: UUID, caller: OrgCaller): boolean {
  if (canManage(policy, roster, workerId, caller)) return true;
  const worker = roster.find((w) => w.id === workerId);
  if (!worker) return false;
  // Picked people, groups or roles, when set, say it all. An empty pick is
  // no pick: it would shut out everyone but managers and admins, which no
  // setting means (the settings form refuses one), so the visibility stands.
  if (worker.audience && !isEmptyAudience(worker.audience)) return inAudience(policy, caller, worker.audience);
  const visibility: WorkerVisibility = worker.visibility ?? 'private';
  if (visibility === 'org') return true;
  if (visibility === 'team') {
    const boss = managerFor(roster, workerId)?.slackUserId;
    return !!boss && !!caller.slackUserId && sharesTeam(policy, boss, caller.slackUserId);
  }
  return false;
}

export function canHire(policy: OrgPolicy, caller: OrgCaller): boolean {
  if (isAdmin(policy, caller)) return true;
  if (!caller.slackUserId) return false;
  return policy.hirers === '*' || policy.hirers.includes(caller.slackUserId);
}

/// What a person's workers already cost a month: every worker whose OWN
/// manager is them. A worker that only inherits them through a boss counts
/// against whoever manages that boss's branch directly — the person who
/// hired it.
/// What a person's workers may spend a month: every worker they answer for,
/// directly or up the reporting chain. Paused ones count too — pausing one to
/// fit another hire, then resuming it, must not slip past the allowance.
export function committedBudget(roster: readonly Pick<Worker, 'id' | 'manager' | 'reportsTo' | 'budgetUSDPerMonth' | 'enabled'>[], slackUserId: string): number {
  return roster
    .filter((w) => managerFor(roster, w.id)?.slackUserId === slackUserId)
    .reduce((sum, w) => sum + (Number.isFinite(w.budgetUSDPerMonth) ? w.budgetUSDPerMonth : 0), 0);
}

const DEFAULT_OTHER_PEOPLE_LIMIT_USD = 100;

/// The limit on someone using a worker that isn't theirs. Null: none.
export function otherPeopleLimit(policy: Pick<OrgPolicy, 'otherPeopleLimitUSD'>): number | null {
  const v = policy.otherPeopleLimitUSD ?? DEFAULT_OTHER_PEOPLE_LIMIT_USD;
  return v > 0 ? v : null;
}

/// The limit on one person using a worker that isn't theirs: their own, else
/// the org's. Null: none.
export function otherPeopleLimitFor(policy: Pick<OrgPolicy, 'otherPeopleLimitUSD' | 'otherPeopleLimits'>, slackUserId?: string): number | null {
  const own = slackUserId ? policy.otherPeopleLimits?.[slackUserId] : undefined;
  if (own !== undefined) return own > 0 ? own : null;
  return otherPeopleLimit(policy);
}

export interface OtherPeopleExtra {
  month: string;
  workers: Record<string, number>;
}

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/// The month spend is counted in, as `YYYY-MM`: the server's local time,
/// like the month a worker's spend starts over in.
export function monthKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/// What someone was given on top of their limit on one worker, this month.
export function otherPeopleExtraFor(policy: Pick<OrgPolicy, 'otherPeopleExtras'>, slackUserId: string | undefined, workerId: string, month: string): number {
  const e = slackUserId ? policy.otherPeopleExtras?.[slackUserId] : undefined;
  return e && e.month === month ? (e.workers[workerId] ?? 0) : 0;
}

export function allowanceFor(policy: OrgPolicy, slackUserId: string): number {
  return policy.allowances[slackUserId] ?? policy.budgetAllowanceUSD;
}

/// Whether a hire may go ahead now or needs an approver, and why.
export function hireDecision(
  policy: OrgPolicy,
  roster: readonly Pick<Worker, 'id' | 'manager' | 'reportsTo' | 'budgetUSDPerMonth' | 'enabled'>[],
  caller: OrgCaller,
  hire: { budgetUSDPerMonth: number; visibility?: WorkerVisibility; mcpServers?: string[]; role?: OrgRole },
): { kind: 'allowed' } | { kind: 'needsApproval'; reasons: string[] } | { kind: 'refused'; reason: string } {
  if (!canHire(policy, caller)) {
    return { kind: 'refused', reason: 'You are not on the list of people who may hire workers. Ask an admin to add you to the org policy.' };
  }
  if (isAdmin(policy, caller)) return { kind: 'allowed' };
  const reasons: string[] = [];
  const allowance = allowanceFor(policy, caller.slackUserId!);
  const after = committedBudget(roster, caller.slackUserId!) + hire.budgetUSDPerMonth;
  if (after > allowance) {
    reasons.push(`The requester's workers would cost $${after.toFixed(0)}/month, over their $${allowance.toFixed(0)} allowance.`);
  }
  if (hire.visibility === 'org' && policy.orgVisibilityNeedsAdmin) {
    reasons.push('Making a worker visible to the whole org needs an admin.');
  }
  const allowed = [...(policy.allowedMcpServers ?? []), ...(policy.sharedMcpServers ?? []), ...(hire.role?.tools ?? [])];
  const extra = (hire.mcpServers ?? []).filter((s) => !allowed.includes(s));
  if (extra.length) reasons.push(`It asks for connectors not cleared for workers: ${extra.join(', ')}.`);
  return reasons.length ? { kind: 'needsApproval', reasons } : { kind: 'allowed' };
}

/// Who gets asked about a hire that needs approval.
export function approversFor(policy: OrgPolicy): string[] {
  return policy.approvers.length ? policy.approvers : policy.admins;
}

/// Why an org's Bedrock guardrail can't apply to workers' Claude calls on
/// this server, or null when it can (or none is set). The guardrail is added
/// by the server's signing proxy. Claude skips that proxy with a Bedrock API
/// key or with OVERCLI_WORKER_CLOUD=host, and never reaches it when it
/// doesn't call Bedrock at all, so a guardrail set there would be silently
/// idle: the server log says so at startup, and the rules say so whenever
/// they are read or saved.
export function guardrailSkipped(env: NodeJS.ProcessEnv, guardrailSet: boolean): string | null {
  if (!guardrailSet) return null;
  if (env.OVERCLI_WORKER_CLOUD?.trim().toLowerCase() === 'host') {
    return 'A Bedrock guardrail is set, but OVERCLI_WORKER_CLOUD=host sends workers\' Claude calls straight to Bedrock: they carry no guardrail. Unset it to apply the guardrail.';
  }
  if (env.AWS_BEARER_TOKEN_BEDROCK?.trim()) {
    return 'A Bedrock guardrail is set, but with a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK) workers\' Claude calls go straight to Bedrock: they carry no guardrail. Use the server\'s role instead of the key to apply it.';
  }
  if (!/^(1|true|yes)$/i.test(env.CLAUDE_CODE_USE_BEDROCK?.trim() ?? '')) {
    return 'A Bedrock guardrail is set, but Claude on this server doesn\'t call Bedrock (CLAUDE_CODE_USE_BEDROCK is off): workers\' Claude calls carry no guardrail.';
  }
  return null;
}
