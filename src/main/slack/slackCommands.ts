// `/worker` and `/hire` in Slack, over the same Socket Mode connection the
// bridge holds — so they work from inside a VPC with no inbound route.
//
//   /worker                    the workers you can see
//   /worker waiting            what is waiting on you
//   /worker <name>             one worker: job, manager, spend, recent work
//   /worker <name> ask <text>  an errand; the reply comes back in a DM
//   /worker <name> pause|resume
//   /hire <job description>    a hire, interviewed in a DM thread, confirmed
//                              with a button, routed to an approver when it
//                              is over the asker's allowance
//
// Every command runs as the Slack user who typed it, through `OrgService`,
// so Slack can do exactly what that person could do in the console or over
// MCP — and no more.

import { NOTE_DROP_ACTION, NOTE_KEEP_ACTION, readNoteDecisionValue } from './noteActions';
import type { OrgService, HireSummary, PendingHire, TriggerDraft, WaitingItem, WantedTool, WorkerSummary } from '../org/orgService';
import type { AskRecord, ToolRequest } from '../org/orgStores';
import type { ToolTrouble } from '../org/toolHealth';
import { ROLE_TEXT, type AccessService, type Invite, type JoinRequest } from '../org/accessService';
import { slackCall } from './slackApi';
import { scrubOutboundText } from '../secretScrub';
import { changesAsDiff, changesSummary } from '../org/runChanges';
import { isAdmin, type OrgCaller, type OrgPolicy } from '../../shared/org/policy';
import type { Worker } from '../../shared/flows/worker';
import type { TeamTask } from '../../shared/flows/team';
import type { Orchestration } from '../../shared/flows/orchestration';
import type { MainToRendererEvent } from '../../shared/types';
import { downloadFile, escapeMrkdwn, fetchMessage, isMissingScope, openIm, openView, postMessage, slackAttachments, updateMessage, uploadFile, userName, type FetchLike, type SlackFile } from './slackApi';
import type { Attachment } from '../../shared/types';
import { HIRE_EDIT_VIEW, TEAM_EDIT_VIEW, WORKER_EDIT_VIEW, hireEditView, readHireEdit, readWorkerEdit, workerEditView, readTeamEdit, teamEditView, type EditMeta, type TeamDraftForm } from './editForms';
import { DEFAULT_TEAM_CHECKPOINTS } from '../../shared/flows/team';
import type { ProcessPerson } from '../../shared/org/process';
import type { ProcessService } from '../org/processes';
import { usedShortName } from '../../shared/shortName';
import {
  PROC_ACTIONS,
  PROC_APPROVE_ACTION,
  PROC_FILL_ACTION,
  PROC_FILL_VIEW,
  PROC_SENDBACK_ACTION,
  PROC_SENDBACK_VIEW,
  PROC_STOP_ACTION,
  decisionBlocks,
  fillView,
  ideaExample,
  parseIdea,
  readDecisionValue,
  readFill,
  readSendBack,
  sendBackView,
  type SendBackMeta,
} from './processSlack';
import { deliverResults, finishedText, slackMarkup, type PostAs } from './deliver';
import { aboutTarget, looseName, processCard, teamCard as aboutTeamCard, workerCard, type AboutCard } from './aboutCards';
import { shortfall } from '../../shared/flows/team';
import { TEAM_ACCEPT_ACTION, TEAM_CONTINUE_ACTION, TEAM_PIECE_APPROVE_ACTION, TEAM_PIECE_RETRY_ACTION, TEAM_RETRY_ACTION, debatePoints, pieceSummary, stageNote, stagesDone, teamCard, type PieceLook } from './teamCard';

export const HIRE_CONFIRM_ACTION = 'overcli_hire_confirm';
export const HIRE_CANCEL_ACTION = 'overcli_hire_cancel';
export const HIRE_APPROVE_ACTION = 'overcli_hire_approve';
export const HIRE_REJECT_ACTION = 'overcli_hire_reject';
export const ABOUT_SHARE_ACTION = 'overcli_about_share';
type AboutKind = 'worker' | 'team' | 'process';
export const TEAM_APPROVE_ACTION = 'overcli_team_approve';
export { TEAM_CONTINUE_ACTION };
export const TEAM_CANCEL_ACTION = 'overcli_team_cancel';
export const TEAM_MAKE_ACTION = 'overcli_team_make';
export const TEAM_DROP_ACTION = 'overcli_team_drop';
export const HIRE_EDIT_ACTION = 'overcli_hire_edit';
export const HIRE_ASK_TOOLS_ACTION = 'overcli_hire_ask_tools';
export const TEAM_EDIT_ACTION = 'overcli_team_edit';
/// What a new team starts with per task, until someone changes it in the console.
const NEW_TEAM_BUDGET_USD = 50;
export const JOIN_LETIN_ACTION = 'overcli_join_letin';
export const JOIN_DECLINE_ACTION = 'overcli_join_decline';
export const LINK_CONFIRM_ACTION = 'overcli_link_confirm';
export const LINK_DECLINE_ACTION = 'overcli_link_decline';
/// A link button: Slack opens the URL and still sends the click here.
export const OPEN_LINK_ACTION = 'overcli_open_link';
export const PROPOSALS_APPROVE_ACTION = 'overcli_proposals_approve';
export const PROPOSALS_SKIP_ACTION = 'overcli_proposals_skip';
export const BUDGET_RAISE_ACTION = 'overcli_budget_raise';
export const JOB_USE_ACTION = 'overcli_job_use';
export const TOOLREQ_GIVE_ACTION = 'overcli_toolreq_give';
export const TOOLREQ_DECLINE_ACTION = 'overcli_toolreq_decline';
export const JOB_KEEP_ACTION = 'overcli_job_keep';
export const WATCH_DM_ACTION = 'overcli_watch_dm';
export const WATCH_CHANNEL_ACTION = 'overcli_watch_channel';
export const WATCH_DROP_ACTION = 'overcli_watch_drop';

/// A console question answered later than this gets its answer DMed too.
export const ASK_DM_AFTER_MS = 30_000;

export interface SlackCommandsDeps {
  org: OrgService;
  /// Hands replies in a thread this posted a worker's work into to that
  /// worker (FrontDoor.adopt).
  adoptThread?(channel: string, threadTs: string, worker: { id: string; name: string }): void;
  /// `/worker Ada ask` answered in the DM thread it opens, by the front door
  /// (FrontDoor.askIn): the work it starts is followed there to the end.
  /// False, or absent: answered here, without that.
  askInThread?(channel: string, threadTs: string, user: string, workerId: string, text: string): Promise<boolean>;
  /// Invites and `/overgo join`. Absent: the access commands are not offered.
  access?: AccessService;
  policy(): OrgPolicy;
  botToken(): string | null;
  /// The workspace the bot is installed in; anything from another is ignored.
  teamId(): string | null;
  log(level: 'info' | 'warn', message: string): void;
  fetchImpl?: FetchLike;
  /// A finished run's file, for attaching to a shift's DM. Absent: the DM
  /// carries the answer but no files.
  readFile?(path: string, maxBytes: number): Buffer | null;
  /// The console's Library, linked from a finished shift's DM.
  libraryUrl?(): string | null;
  now?(): number;
  /// A team's pack summary said plainly for the person who asked: what it
  /// found, its internal labels named. Null, or absent: the summary as written.
  plainPack?(task: TeamTask): Promise<string | null>;
  /// Where each team task's live card is, so it is edited rather than
  /// posted again, across restarts. Absent: kept in memory.
  teamCards?: { load(): Record<string, TeamCardRef>; save(all: Record<string, TeamCardRef>): void };
  /// A file in a team task's folder, by name, for attaching the final pack.
  teamFile?(taskId: string, name: string, maxBytes: number): Buffer | null;
  /// A member's run as the card shows it: its latest step, and what a step
  /// waiting for approval would do.
  pieceLook?(runId: string): PieceLook | null;
  /// DM threads that asked a team's questions, by `channel:ts`, so an answer
  /// still lands after a restart. Absent: kept in memory only.
  teamThreads?: { load(): Record<string, string>; save(all: Record<string, string>): void };
  /// Where a new hire may work: the server's repos and workspaces.
  places?(): Array<{ name: string; path: string }>;
  /// Processes: `/idea`, and the decisions their people stages ask for.
  processes?(): ProcessService | null;
  /// The decision DMs sent for each item's stage (`itemId:stageId`), so they
  /// all say how it was decided. Absent: kept in memory.
  processDms?: { load(): Record<string, Array<{ channel: string; ts: string }>>; save(all: Record<string, Array<{ channel: string; ts: string }>>): void };
}

/// A team task's card in Slack, and what the thread under it was last told.
/// A reply that is only a word to call it off, not an answer or feedback.
const STOP_WORDS = /^(never\s?mind|nvm|cancel|stop|forget it|scrap it)(\s+(it|this|that|the task))?[\s.!]*$/i;

/// One reply answers every question: numbered lines go to their questions;
/// anything else answers them all at once.
function answersFrom(text: string): string[] {
  const numbered = text.split(/\n+/).map((l) => /^\s*(\d+)[.)]\s*(.+)$/.exec(l)).filter((m): m is RegExpExecArray => !!m);
  return numbered.length ? numbered.sort((a, b) => Number(a[1]) - Number(b[1])).map((m) => m[2]) : [text];
}

export interface TeamCardRef {
  channel: string;
  ts: string;
  /// The thread the card sits in, when it's a reply in a channel thread. Its
  /// own notes and files go there too: Slack threads hang off the first
  /// message. Absent: the card starts its own thread.
  threadTs?: string;
  /// Stages the thread has heard finish.
  told: number;
  at: number;
  done?: boolean;
  /// The pack's files went up to the thread.
  attached?: boolean;
}

/// Edits to one card are at least this far apart: a stage can send a burst
/// of updates, and Slack limits how often one message may change.
const CARD_EVERY_MS = 4000;
/// As much of a member's piece as is read for its opening line.
const PIECE_FILE_BYTES = 200_000;

/// A shift's last update replayed after a restart is older than this, and its
/// manager was told when it happened.
const SHIFT_DM_WINDOW_MS = 30 * 60_000;

interface SlashPayload {
  command?: string;
  text?: string;
  user_id?: string;
  user_name?: string;
  team_id?: string;
  response_url?: string;
  trigger_id?: string;
  channel_id?: string;
}

const MAX_LINES = 25;

/// A watch made from Slack: how often it checks, how many a day it takes on,
/// and how long the worker gets to work out its search.
const WATCH_EVERY_MINUTES = 15;
const WATCH_MAX_PER_DAY = 20;
const WATCH_DRAFT_WAIT_MS = 15 * 60 * 1000;
/// What a watch made from Slack does with each item: say it, and no more.
/// Its manager widens that on the Triggers tab.
const WATCH_ALERT_INSTRUCTIONS = 'Tell whoever this goes to about it in two or three lines: what it is, why it matters to your job, and its link. Do nothing else with it.';

/// Money as people write it: $8, $47.44. Budgets split from a pool carry
/// long fractions ($47.43996) that mean nothing to anyone reading.
function dollars(n: number): string {
  const cents = Math.round(n * 100) / 100;
  return `$${Number.isInteger(cents) ? cents : cents.toFixed(2)}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export class SlackCommands {
  /// DM thread → the hire it is interviewing for. In memory: a draft expires
  /// in a day, and after a restart `/hire` simply starts again.
  private hireThreads = new Map<string, string>();
  /// Crews suggested by `/team new`, waiting on Make the team. In memory: a
  /// restart means asking again.
  /// Rewritten jobs waiting for their asker to read and accept, by id.
  /// The admins' DMs about each tool request, to settle when one decides.
  private toolRequestCards = new Map<string, Array<{ channel: string; ts: string }>>();
  private jobDrafts = new Map<string, { workerId: string; name: string; job: string; by: string }>();
  private teamDrafts = new Map<string, TeamDraftForm & { by: string; note: string; members: Array<{ workerId: string; name: string; role: string }>; hires: Array<{ job: string; role: string }> }>();
  /// Display names seen on commands, so an approval DM can say who asked.
  private names = new Map<string, string>();
  /// DM thread → the team task whose questions it asked.
  private threadsKept: Map<string, string> | null = null;
  /// DM thread → the team task whose questions it asked.
  private get teamThreads(): Map<string, string> {
    if (!this.threadsKept) this.threadsKept = new Map(Object.entries(this.deps.teamThreads?.load() ?? {}));
    return this.threadsKept;
  }
  private keepTeamThreads(): void {
    // The newest few hundred: a thread answered long ago needs no keeping.
    this.deps.teamThreads?.save(Object.fromEntries([...this.teamThreads].slice(-300)));
  }
  /// The last state of each team task the requester was told about, so a
  /// stream of progress updates turns into one DM per thing that needs them.
  private toldTeam = new Map<string, string>();
  /// A team's messages already posted to its thread, and the posts in flight.
  private toldRoom = new Map<string, Set<string>>();
  private toldPieces = new Map<string, Set<string>>();
  private roomLine = new Map<string, Promise<void>>();
  private readonly startedAt = Date.now();

  constructor(private readonly deps: SlackCommandsDeps) {}

  private caller(slackUserId: string, name?: string): OrgCaller {
    if (name) this.names.set(slackUserId, name);
    const display = name ?? this.names.get(slackUserId) ?? `<@${slackUserId}>`;
    return { slackUserId, name: display, admin: isAdmin(this.deps.policy(), { slackUserId, name: display, admin: false }) };
  }

  private fromOurTeam(teamId: unknown): boolean {
    const ours = this.deps.teamId();
    return !!ours && teamId === ours;
  }

  // ---- REPLIES ----------------------------------------------------------

  /// An ephemeral reply to a slash command. Only Slack's own hook host is
  /// accepted: the URL arrives in a payload, and a forged one must not turn
  /// this box into a proxy.
  private async respond(responseUrl: string | undefined, text: string, blocks?: unknown[]): Promise<void> {
    if (!responseUrl) return;
    let url: URL;
    try {
      url = new URL(responseUrl);
    } catch {
      return;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') return;
    try {
      await (this.deps.fetchImpl ?? fetch)(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(scrubOutboundText({ response_type: 'ephemeral', text, ...(blocks ? { blocks } : {}) })),
      });
    } catch (err) {
      this.deps.log('warn', `Could not answer a slash command: ${String(err)}`);
    }
  }

  /// `as`: posted under a worker's or team's own name and picture.
  /// `inThread`: in that thread instead, where the request it's about was made.
  private async dm(userId: string, text: string, opts: { blocks?: unknown[]; threadTs?: string; broadcast?: boolean; as?: PostAs; inThread?: { channel: string; threadTs: string } } = {}): Promise<{ channel: string; ts: string } | null> {
    const bot = this.deps.botToken();
    if (!bot) return null;
    let channel = opts.inThread?.channel;
    if (!channel) {
      const im = await openIm(bot, userId, this.deps.fetchImpl);
      if (!im.ok) {
        this.deps.log('warn', `Could not open a DM: ${im.error}`);
        return null;
      }
      channel = im.data;
    }
    const post = { channel, text, blocks: opts.blocks, threadTs: opts.inThread?.threadTs ?? opts.threadTs, broadcast: opts.broadcast };
    const who = opts.as ? { username: opts.as.name, ...(opts.as.iconUrl ? { iconUrl: opts.as.iconUrl } : {}) } : {};
    let posted = await postMessage(bot, { ...post, ...who }, this.deps.fetchImpl);
    // An app installed before it could post under another name: as itself.
    if (!posted.ok && opts.as && isMissingScope(posted.error)) posted = await postMessage(bot, post, this.deps.fetchImpl);
    if (!posted.ok) {
      this.deps.log('warn', `Could not send a DM: ${posted.error}`);
      return null;
    }
    return posted.data;
  }

  /// A team task's message: in the channel thread it was asked in, or to the
  /// person who asked. A thread that can't be posted to (the bot was removed,
  /// say) falls back to the DM, so the task isn't left waiting on nobody.
  private async teamPost(task: TeamTask, to: string, text: string, opts: { blocks?: unknown[]; threadTs?: string; broadcast?: boolean; as?: PostAs }): Promise<{ channel: string; ts: string } | null> {
    if (!task.slackThread) return this.dm(to, text, opts);
    const { threadTs: _card, broadcast: _broadcast, ...rest } = opts;
    return (await this.dm(to, text, { ...rest, inThread: task.slackThread })) ?? this.dm(to, text, rest);
  }

  /// A worker or team, as Slack messages are posted under: its name, and its
  /// picture when it has one.
  private asOf(id: string, name: string): PostAs {
    const pic = this.deps.org.pictureOf?.(id);
    return { name, ...(pic ? { iconUrl: pic } : {}) };
  }

  private async reply(channel: string, threadTs: string, text: string, blocks?: unknown[]): Promise<{ channel: string; ts: string } | null> {
    const bot = this.deps.botToken();
    if (!bot) return null;
    const posted = await postMessage(bot, { channel, threadTs, text, blocks }, this.deps.fetchImpl);
    return posted.ok ? posted.data : null;
  }

  // ---- SLASH ------------------------------------------------------------

  async onSlash(payload: unknown): Promise<void> {
    const p = payload as SlashPayload;
    if (!p?.user_id || !this.fromOurTeam(p.team_id)) return;
    const caller = this.caller(p.user_id, p.user_name);
    const text = (p.text ?? '').trim();
    if (p.command === '/hire') return this.hire(caller, text, p.response_url);
    if (p.command === '/worker') return this.worker(caller, text, p.response_url, p.trigger_id, p.channel_id);
    if (p.command === '/team') return this.team(caller, text, p.response_url);
    // `/overcli` is the command Slack apps installed before the rename have.
    if (p.command === '/overgo' || p.command === '/overcli') return this.join(caller, text, p.response_url);
    if (p.command === '/idea') return this.idea(caller, text, p.response_url);
  }

  /// `/idea [process:] what it is` puts it into a process; bare `/idea` says
  /// where yours are.
  private async idea(caller: OrgCaller, text: string, responseUrl?: string): Promise<void> {
    const procs = this.deps.processes?.();
    if (!procs) return this.respond(responseUrl, 'Processes are not running on this server.');
    const me: ProcessPerson = { name: caller.name, ...(caller.slackUserId ? { slackUserId: caller.slackUserId } : {}) };
    const listed = procs.list(caller);
    // Only when it names a process: "/idea a page this is all about" is an idea.
    const aboutProc = aboutTarget(text);
    const namedProc = aboutProc ? this.findProcess(caller, aboutProc) : null;
    if (namedProc) return this.respondAbout(caller, 'process', namedProc.id, responseUrl);
    const parsed = parseIdea(text, listed);
    if (!parsed) {
      const mine = procs.mine(me);
      // How to put one in, by short name where there is one: how people learn them.
      const open = listed.filter((p) => p.stages.length && p.canStart);
      const ways = open.length ? `Put one in: ${open.slice(0, 6).map(ideaExample).join(', ')}` : '';
      if (!mine.length) return this.respond(responseUrl, `You haven’t put any ideas in yet. ${ways ? `${ways}.` : '`/idea what it is` starts one.'}`);
      return this.respond(responseUrl, 'Your ideas', [
        section(mine.map((m) => `• *${escapeMrkdwn(clip(m.item.title, 80))}* — ${escapeMrkdwn(m.process)} · ${m.item.status === 'active' ? `at *${escapeMrkdwn(m.stage)}*${m.item.stageNote ? ` (${escapeMrkdwn(m.item.stageNote)})` : ''}` : m.stage}`).join('\n')),
        ...(ways ? [context(ways)] : []),
      ]);
    }
    if ('error' in parsed) return this.respond(responseUrl, parsed.error);
    const res = procs.submit(me, parsed.processId, { brief: parsed.brief, source: 'slack' });
    if (!res.ok) return this.respond(responseUrl, res.error);
    const short = res.process.shortName;
    const tip = short && !usedShortName(text, short) ? ` Next time, \`/idea ${short} …\` goes straight there.` : '';
    return this.respond(responseUrl, `In: _${escapeMrkdwn(res.item.title)}_ starts at *${escapeMrkdwn(res.process.stages[0].name)}* in ${escapeMrkdwn(res.process.name)}. I’ll tell you as it moves. \`/idea\` shows where it is.${tip}`);
  }

  // ---- ABOUT --------------------------------------------------------------

  private findProcess(caller: OrgCaller, nameOrId: string) {
    const listed = this.deps.processes?.()?.list(caller) ?? [];
    const want = nameOrId.trim().toLowerCase();
    return listed.find((p) => p.id === nameOrId || p.name.toLowerCase() === want || p.shortName === want) ?? listed.find((p) => looseName(p.name) === looseName(nameOrId)) ?? null;
  }

  /// A card, as this person may see it. Null when it's no one they can see.
  private aboutCard(caller: OrgCaller, kind: AboutKind, id: string): AboutCard | null {
    const { org } = this.deps;
    if (kind === 'worker') {
      const got = org.getWorker(caller, id);
      if (!got.ok) return null;
      const w = got.worker;
      const picture = org.pictureOf?.(w.id);
      return workerCard({
        name: w.name,
        ...(w.tagline ? { tagline: w.tagline } : {}),
        job: got.jobDescription,
        ...(w.manager ? { manager: w.manager } : {}),
        tools: w.tools.filter((t) => t.ok).map((t) => t.name),
        paused: !w.enabled,
        ...(picture ? { picture } : {}),
        recent: got.recent.map((e) => e.title || e.kind),
      });
    }
    if (kind === 'team') {
      const t = org.teamAbout(caller, id);
      return t ? aboutTeamCard(t) : null;
    }
    const p = this.findProcess(caller, id);
    if (!p) return null;
    // A process hides who does each stage from people outside it, so these
    // are only filled in where the listing kept them.
    const teams = new Map(org.teams(caller).map((t) => [t.id, t.name]));
    const workers = new Map(org.listWorkers(caller).map((w) => [w.id, w.name]));
    return processCard({
      name: p.name,
      ...(p.shortName ? { shortName: p.shortName } : {}),
      ...(p.purpose ? { purpose: p.purpose } : {}),
      owner: p.owner.name,
      active: p.active,
      canStart: p.canStart,
      stages: p.stages.map((s, i) => {
        const deciders = (s.approvers ?? []).map((a) => a.name).concat((s.approverGroups ?? []).map((g) => g.name));
        const who = s.kind === 'team' ? (s.teamId ? teams.get(s.teamId) : undefined) : s.kind === 'worker' ? (s.workerId ? workers.get(s.workerId) : undefined) : deciders.join(', ') || undefined;
        return { name: s.name, kind: s.kind, ...(s.mode === 'input' ? { input: true } : {}), ...(who ? { who } : {}), ...(s.owner?.name ? { lead: s.owner.name } : {}), here: p.byStage[i] ?? 0 };
      }),
    });
  }

  /// "What is Launch Team?" asked of the front door: its card, when the name is
  /// a process, a team or a worker this person can see. Null otherwise, and
  /// the question is routed like any other.
  aboutFor(caller: OrgCaller, name: string): AboutCard | null {
    const proc = this.findProcess(caller, name);
    if (proc) return this.aboutCard(caller, 'process', proc.id);
    const team = this.deps.org.teamAbout(caller, name);
    if (team) return aboutTeamCard(team);
    const worker = this.deps.org.resolve(caller, name);
    return worker ? this.aboutCard(caller, 'worker', worker.id) : null;
  }

  /// A card only the person asking sees, with a way to show it to the channel.
  private async respondAbout(caller: OrgCaller, kind: AboutKind, id: string, responseUrl?: string): Promise<void> {
    const card = this.aboutCard(caller, kind, id);
    if (!card) return this.respond(responseUrl, 'I can’t find that one.');
    return this.respond(responseUrl, card.text, [...card.blocks, { type: 'actions', elements: [button('Share in channel', ABOUT_SHARE_ACTION, `${kind}:${id}`)] }]);
  }

  /// The card, into the channel the person pressed the button in, drawn again
  /// as they see it now.
  private async shareAbout(caller: OrgCaller, value: string, channel: string | undefined, responseUrl?: string): Promise<void> {
    const at = value.indexOf(':');
    const kind = value.slice(0, at);
    const bot = this.deps.botToken();
    if ((kind !== 'worker' && kind !== 'team' && kind !== 'process') || !bot || !channel) return;
    const card = this.aboutCard(caller, kind, value.slice(at + 1));
    if (!card) return this.respond(responseUrl, 'I can’t find that one any more.');
    const posted = await postMessage(bot, { channel, text: card.text, blocks: [...card.blocks, context(`Shared by ${escapeMrkdwn(caller.name)}`)] }, this.deps.fetchImpl);
    if (!posted.ok) return this.respond(responseUrl, /not_in_channel|channel_not_found/.test(posted.error) ? 'I’m not in this channel. Invite me with `/invite @overgo`, then share it again.' : `I couldn’t share it: ${posted.error}`);
    return this.respond(responseUrl, 'Shared.');
  }

  /// `/worker list here`: the workers anyone in the org may ask, posted into
  /// the channel for everyone in it to see. Read as a caller who is no one in
  /// particular, so a worker shared with some people, a team or the poster
  /// alone never shows; nor do spend or what's waiting on its manager.
  private async listHere(caller: OrgCaller, channel: string | undefined, responseUrl?: string): Promise<void> {
    const bot = this.deps.botToken();
    if (!bot || !channel) return this.respond(responseUrl, 'I can’t post here. Try `/worker list here` in a channel.');
    const open = this.deps.org.listWorkers(ANYONE).filter((w) => w.enabled);
    if (!open.length) return this.respond(responseUrl, 'No workers are open to everyone in the org yet, so there’s nothing to post. `/worker` shows the ones you can use.');
    const shown = open.slice(0, MAX_LINES);
    const more = open.length - shown.length;
    const text = `${open.length} ${open.length === 1 ? 'worker' : 'workers'} anyone here can ask`;
    const posted = await postMessage(
      bot,
      {
        channel,
        text,
        blocks: [
          section(`*${text}*`),
          ...sections([...shown.map(publicWorkerLine), ...(more > 0 ? [`…and ${more} more`] : [])]),
          context(`Ask one: mention @overgo with what you need and it picks the worker, or \`/worker <name> <what you need>\`. \`/worker <name> about\` says more about one. Shared by ${escapeMrkdwn(caller.name)}.`),
        ],
      },
      this.deps.fetchImpl,
    );
    if (!posted.ok) return this.respond(responseUrl, /not_in_channel|channel_not_found/.test(posted.error) ? 'I’m not in this channel. Invite me with `/invite @overgo`, then try again.' : `I couldn’t post the list: ${posted.error}`);
    return this.respond(responseUrl, 'Posted. Workers shared with only some people aren’t in it; `/worker` shows everything you can use.');
  }

  /// A process telling someone something, with the decision buttons when a
  /// people stage is waiting on them.
  /// `thread`: the item's own Slack thread, posted in rather than a DM; a
  /// thread that can't be posted to falls back to the DM.
  async processNotify(to: ProcessPerson, text: string, decide?: { itemId: string; stageId: string }, thread?: { channel: string; threadTs: string }): Promise<void> {
    if (!to.slackUserId) return;
    const stage = decide ? this.deps.processes?.()?.stageOf(decide.itemId, decide.stageId) : undefined;
    const opts = decide ? { blocks: decisionBlocks(text, decide.itemId, decide.stageId, stage) } : {};
    const posted = (thread ? await this.dm(to.slackUserId, text, { ...opts, inThread: thread }) : null) ?? (await this.dm(to.slackUserId, text, opts));
    if (!posted || !decide) return;
    const all = this.decisionDms();
    const key = `${decide.itemId}:${decide.stageId}`;
    all[key] = [...(all[key] ?? []), { channel: posted.channel, ts: posted.ts }].slice(-50);
    // Only the newest few hundred decisions are kept.
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete all[k];
    this.saveDecisionDms(all);
  }

  private dmMemory: Record<string, Array<{ channel: string; ts: string }>> = {};
  private decisionDms(): Record<string, Array<{ channel: string; ts: string }>> {
    return this.deps.processDms?.load() ?? this.dmMemory;
  }
  private saveDecisionDms(all: Record<string, Array<{ channel: string; ts: string }>>): void {
    if (this.deps.processDms) this.deps.processDms.save(all);
    else this.dmMemory = all;
  }

  /// A decision made: every DM that asked for it says how, without buttons.
  async processDecided(itemId: string, stageId: string, text: string, final: boolean): Promise<void> {
    if (!final) return;
    const bot = this.deps.botToken();
    const all = this.decisionDms();
    const key = `${itemId}:${stageId}`;
    const sent = all[key] ?? [];
    if (!bot || !sent.length) return;
    delete all[key];
    this.saveDecisionDms(all);
    const title = this.processItemTitle(itemId);
    for (const m of sent) await updateMessage(bot, { channel: m.channel, ts: m.ts, text, blocks: [section(`${escapeMrkdwn(text)}\n_${escapeMrkdwn(title)}_`)] }, this.deps.fetchImpl);
  }

  /// A person's real name, for invites and requests. Falls back to the handle.
  private async realName(slackUserId: string, fallback: string): Promise<string> {
    const bot = this.deps.botToken();
    if (!bot) return fallback;
    const res = await slackCall<{ user?: { real_name?: string; profile?: { real_name?: string } } }>('users.info', bot, { user: slackUserId }, this.deps.fetchImpl);
    return (res.ok && (res.data.user?.profile?.real_name || res.data.user?.real_name)) || fallback;
  }

  /// `/overgo join`: ask to use the org's workers. Slack has already said
  /// who is asking.
  private async join(caller: OrgCaller, text: string, responseUrl?: string): Promise<void> {
    if (text.trim().toLowerCase() === 'digest') {
      const sent = await this.sendDigest(caller.slackUserId!);
      return this.respond(responseUrl, sent ? 'Your week so far is in your DMs.' : 'Nothing to report yet: you don’t manage any workers, and nothing waits on you.');
    }
    const access = this.deps.access;
    if (text.toLowerCase() !== 'join' || !access) {
      return this.respond(responseUrl, '`/overgo join` asks to use this org’s AI workers. Once you’re in: `/worker`, `/team`, `/hire`.');
    }
    const name = await this.realName(caller.slackUserId!, caller.name);
    const base = access.baseUrl();
    const res = await access.requestJoin({ slackUserId: caller.slackUserId!, name }, base ?? '');
    if (!res.ok) return this.respond(responseUrl, res.error);
    return this.respond(
      responseUrl,
      res.outcome === 'invited'
        ? 'I’ve sent you a sign-in link in a DM.'
        : res.outcome === 'already'
          ? 'You’ve already asked. An admin will let you in soon.'
          : 'Asked. An admin will let you in, and I’ll DM you a link when they do.',
    );
  }

  /// `/team` lists teams; `/team <name>: <task>` gives one a task. The
  /// coordinator's questions and plan come back as DMs (`onTeamTask`).
  private async team(caller: OrgCaller, text: string, responseUrl?: string): Promise<void> {
    const { org } = this.deps;
    if (!text) {
      const teams = org.teams(caller);
      if (!teams.length) return this.respond(responseUrl, 'You cannot see any teams yet.');
      // What each is on now, newest first, and whether it waits on you.
      const live = org.teamTasks(caller).filter((t) => !['done', 'failed', 'cancelled'].includes(t.status)).sort((a, b) => b.updatedAt - a.updatedAt);
      const now = (teamId: string) => {
        const t = live.find((x) => x.teamId === teamId);
        if (!t) return 'free';
        const stage = t.stages.find((s) => s.state === 'now');
        return `${t.waitingOnYou ? '*waiting on you* · ' : ''}on “${escapeMrkdwn(clip(t.title, 60))}”${stage ? ` · ${escapeMrkdwn(stage.label)}` : ''}`;
      };
      return this.respond(responseUrl, `${teams.length} teams`, [
        section(
          teams
            .map((t) => `• *${escapeMrkdwn(t.name)}*${t.shortName ? ` \`${t.shortName}\`` : ''}${t.purpose ? ` — ${escapeMrkdwn(clip(t.purpose, 80))}` : ''}\n   ${escapeMrkdwn(t.members.map((m) => m.name).join(', '))} · ${now(t.id)}`)
            .join('\n'),
        ),
        context(teams.some((t) => t.shortName) ? 'Give one a task: `/team <name>: what you want back`, or by its short name: `/team pd what you want back`' : 'Give one a task: `/team <name>: what you want back`'),
      ]);
    }
    const made = /^new\b[:\s]*(.*)$/is.exec(text);
    if (made) return this.newTeam(caller, made[1].trim(), responseUrl);
    // Only when it names a team: "/team lt what is this about" is a task.
    const aboutTeam = aboutTarget(text);
    const namedTeam = aboutTeam ? org.teamAbout(caller, aboutTeam) : null;
    if (namedTeam) return this.respondAbout(caller, 'team', namedTeam.id, responseUrl);
    // `/team pd what you want back`: a short name needs no colon.
    const first = /^(\S+)\s+([\s\S]+)$/.exec(text);
    const short = first ? org.teams(caller).find((t) => t.shortName === first[1].toLowerCase()) : undefined;
    const at = text.indexOf(':');
    if (!short && at <= 0) return this.respond(responseUrl, 'Name the team, then the task: `/team Pricing: review Q4 pricing against the three main competitors`. Or make one: `/team new writes PR/FAQs for new features`');
    const res = short ? org.briefTeam(caller, short.id, first![2].trim()) : org.briefTeam(caller, text.slice(0, at).trim(), text.slice(at + 1).trim());
    if (!res.ok) return this.respond(responseUrl, res.error);
    const tipFor = org.teams(caller).find((t) => t.id === res.task.teamId)?.shortName;
    const tip = tipFor && !usedShortName(text, tipFor) ? ` Next time, \`/team ${tipFor} …\` goes straight there.` : '';
    return this.respond(
      responseUrl,
      (res.task.status === 'queued'
        ? `${res.task.teamName} is busy on another task, so this one is next in line. Its coordinator will DM you when it starts.`
        : `${res.task.teamName} is on it. Its coordinator will DM you with questions or a plan to approve.`) + tip + ` Have files for it? A slash command can't carry them: DM me \`${res.task.teamName}: …\` with them attached, or reply with them under the task's card.`,
    );
  }

  /// `/team new <what it's for>`: a crew from the workers this person
  /// manages, sent by DM to make or drop.
  private async newTeam(caller: OrgCaller, purpose: string, responseUrl?: string): Promise<void> {
    if (!purpose) return this.respond(responseUrl, 'Say what the team is for: `/team new writes PR/FAQs for new features`');
    await this.respond(responseUrl, 'Putting a crew together from your workers. I’ll DM you who and why.');
    const head = await this.dm(caller.slackUserId!, `A team for: ${clip(purpose, 200)}`, { blocks: [section(`*A team for*\n${quote(purpose)}`)] });
    if (!head) return;
    const put = await this.working(head.channel, head.ts, 'Picking the crew from your workers and writing what each does… about half a minute.');
    const res = await this.deps.org.suggestTeam(caller, purpose);
    if (!res.ok) {
      await put(res.error);
      return;
    }
    if (res.members.length + res.gaps.length < 2) {
      await put(`Only ${res.members.length === 1 ? `${res.members[0].name} fits` : 'none of your workers fit'} what the team is for. A team needs two or more: hire another, or describe the team differently.`);
      return;
    }
    const id = `${caller.slackUserId}:${Date.now().toString(36)}`;
    const draft = {
      by: caller.slackUserId!,
      name: res.name,
      purpose: res.purpose,
      note: res.note,
      members: res.members,
      hires: res.gaps,
      budgetUSDPerTask: NEW_TEAM_BUDGET_USD,
      checkpoints: { ...DEFAULT_TEAM_CHECKPOINTS },
      hireVisibility: 'private' as const,
      hasHires: res.gaps.length > 0,
    };
    this.teamDrafts.set(id, draft);
    const drawn = this.teamDraftMessage(id);
    await put(drawn.text, drawn.blocks);
  }

  /// A suggested team as its DM shows it, with what it would be made with.
  private teamDraftMessage(id: string): { text: string; blocks: unknown[] } {
    const d = this.teamDrafts.get(id)!;
    const lines = d.members.map((m) => `• *${escapeMrkdwn(m.name)}* — ${escapeMrkdwn(m.role)}`).join('\n');
    const gaps = d.hires.map((g) => `\n• _New hire_ — ${escapeMrkdwn(g.role || g.job)}`).join('');
    const checks = [d.checkpoints.askFirst && 'asks what it needs to know first', d.checkpoints.approvePlan === false ? 'plans start on their own' : 'you approve each plan', d.checkpoints.reviewBeforeChallenge && 'you read the draft before it’s challenged', d.checkpoints.finalReview && 'you review the result'].filter(Boolean).join(', ');
    const who = { private: 'just you', team: 'people in your groups', org: 'everyone in the org' }[d.hireVisibility];
    return {
      text: `${d.name}: ${d.members.map((m) => m.name).join(', ')}`,
      blocks: [
        section(`*${escapeMrkdwn(d.name)}* — ${escapeMrkdwn(d.purpose)}\n${lines}${gaps}`),
        ...(d.note ? [context(escapeMrkdwn(clip(d.note, 300)))] : []),
        context(`$${d.budgetUSDPerTask} a task. ${checks[0].toUpperCase()}${checks.slice(1)}.${d.hires.length ? ` ${d.hires.length === 1 ? 'The new hire is' : 'New hires are'} hired when you make the team, and ${who} can ask ${d.hires.length === 1 ? 'it' : 'them'}.` : ''}`),
        { type: 'actions', elements: [button('Make the team', TEAM_MAKE_ACTION, id, 'primary'), button('Change it', TEAM_EDIT_ACTION, id), button('Cancel', TEAM_DROP_ACTION, id)] },
      ],
    };
  }

  /// Watches worked out and waiting for a yes, by id.
  private watchDrafts = new Map<string, { by: string; workerId: string; workerName: string; wish: string; channel?: string; draft: TriggerDraft }>();
  /// How often the DM checks whether the search is worked out yet.
  watchPollMs = 5000;

  /// `/worker <name> watch <what to catch>`: the worker finds the search that
  /// catches it, tries it, and the card in the DM makes it a trigger. Only its
  /// manager can; startTriggerDraft says so.
  private async newWatch(caller: OrgCaller, worker: Worker, wish: string, responseUrl?: string, channelId?: string): Promise<void> {
    const { org } = this.deps;
    if (!wish) return this.respond(responseUrl, `Say what ${worker.name} should watch for: \`/worker ${worker.name} watch new P1 bugs in the support backlog\``);
    const started = org.startTriggerDraft(caller, worker.id, wish);
    if (!started.ok) return this.respond(responseUrl, started.error);
    await this.respond(responseUrl, `${worker.name} is working out the search. I'll DM you what it finds, to make it a trigger or drop it.`);
    const head = await this.dm(caller.slackUserId!, `A watch for ${worker.name}: ${clip(wish, 200)}`, { blocks: [section(`*A watch for ${escapeMrkdwn(worker.name)}*\n${quote(wish)}`)] });
    if (!head) return;
    const put = await this.working(head.channel, head.ts, `${worker.name} is finding the search with its tools and trying it… a minute or two.`);
    const now = () => this.deps.now?.() ?? Date.now();
    const deadline = now() + WATCH_DRAFT_WAIT_MS;
    let draft: TriggerDraft | null = null;
    while (!draft) {
      const got = org.triggerDraft(caller, started.draftId);
      if (!got.ok) return put(got.error);
      if (got.done) {
        draft = got.draft;
        break;
      }
      if (now() > deadline) return put(`${worker.name} is taking longer than it should. Set this one up on its Triggers tab in the console.`);
      await new Promise((r) => setTimeout(r, this.watchPollMs));
    }
    if (!draft.listed) {
      return put(`${worker.name} found a search, but it answers in one block rather than a list, so it can't tell new items apart. Set this one up on its Triggers tab in the console.`);
    }
    const id = `${caller.slackUserId}:${Date.now().toString(36)}`;
    // A channel the command came from, not a DM: offered as where to post.
    const channel = channelId && /^[CG][A-Z0-9]{6,}$/.test(channelId) ? channelId : undefined;
    this.watchDrafts.set(id, { by: caller.slackUserId!, workerId: worker.id, workerName: worker.name, wish, ...(channel ? { channel } : {}), draft });
    const drawn = this.watchDraftMessage(id);
    await put(drawn.text, drawn.blocks);
  }

  /// A worked-out watch as its DM shows it: what it searches, what it finds
  /// today, and where each new one would go.
  private watchDraftMessage(id: string): { text: string; blocks: unknown[] } {
    const d = this.watchDrafts.get(id)!;
    const name = d.draft.name || clip(d.wish, 80);
    const found = d.draft.items.slice(0, 5).map((i) => `• ${i.url ? `<${i.url}|${escapeMrkdwn(clip(i.id, 40))}>` : escapeMrkdwn(clip(i.id, 40))} ${escapeMrkdwn(clip(i.title, 100))}`).join('\n');
    const count = d.draft.items.length;
    return {
      text: `${d.workerName} can watch for: ${name}`,
      blocks: [
        section(`*${escapeMrkdwn(name)}*${d.draft.means ? ` — ${escapeMrkdwn(d.draft.means)}` : ''}`),
        context(`Every ${WATCH_EVERY_MINUTES} minutes, ${escapeMrkdwn(d.workerName)} calls \`${escapeMrkdwn(d.draft.tool)}\` on ${escapeMrkdwn(d.draft.server)}. ${count ? `It finds ${count === 25 ? '25 or more' : count} today; those count as seen, so only new ones set it off.` : 'It finds nothing today, so the first new one sets it off.'}`),
        ...(found ? [section(`*Today*\n${found}`)] : []),
        context(`Each new one, ${escapeMrkdwn(d.workerName)} says what it is in a few lines, at most ${WATCH_MAX_PER_DAY} a day. Unless its triggers may start on their own, each waits for your OK first. Change what it does with them on its Triggers tab.`),
        {
          type: 'actions',
          elements: [
            button('DM me each one', WATCH_DM_ACTION, id, 'primary'),
            ...(d.channel ? [button('Post each in that channel', WATCH_CHANNEL_ACTION, id)] : []),
            button('Cancel', WATCH_DROP_ACTION, id),
          ],
        },
      ],
    };
  }

  private async worker(caller: OrgCaller, text: string, responseUrl?: string, triggerId?: string, channelId?: string): Promise<void> {
    const { org } = this.deps;
    if (text === 'list here' || text === 'here') return this.listHere(caller, channelId, responseUrl);
    if (!text || text === 'list') {
      const list = org.listWorkers(caller);
      if (!list.length) return this.respond(responseUrl, 'No workers you can see yet. Hire one with `/hire <what the job is>`, or ask a teammate to share theirs.');
      // Yours first, then the rest you can see: shared with you, or every
      // worker in the org when you're an admin.
      const yours = list.filter((w) => !!caller.slackUserId && w.managerSlackUserId === caller.slackUserId);
      const others = list.filter((w) => !yours.includes(w));
      if (!yours.length || !others.length) return this.respond(responseUrl, `${list.length} workers`, [section(list.slice(0, MAX_LINES).map(workerLine).join('\n'))]);
      const admin = isAdmin(this.deps.policy(), caller);
      return this.respond(responseUrl, `${list.length} workers`, [
        section(`*Yours*\n${yours.slice(0, MAX_LINES).map(workerLine).join('\n')}`),
        section(`*${admin ? 'Everyone else’s' : 'Shared with you'}*\n${others.slice(0, Math.max(1, MAX_LINES - yours.length)).map(workerLine).join('\n')}`),
        ...(admin ? [context('You see every worker because you’re an admin.')] : []),
      ]);
    }
    if (text === 'waiting') {
      const items = org.listWaiting(caller);
      const proposed = org.proposals(caller);
      const total = items.length + proposed.length;
      if (!total) return this.respond(responseUrl, 'Nothing is waiting on you.');
      const lines = [
        ...proposed.map((b) => `• *${escapeMrkdwn(b.workerName)}* proposes ${b.items.length === 1 ? 'one thing' : `${b.items.length} things`} to do`),
        ...items.map(waitingLine),
      ];
      return this.respond(responseUrl, `${total} waiting on you`, [
        section(lines.slice(0, MAX_LINES).join('\n')),
        context('Answer a question in the DM thread it came in, or use the buttons on its DM. Pick proposed work item by item on Today in the console.'),
      ]);
    }
    if (text === 'help') return this.respond(responseUrl, HELP);
    // `<name> [verb] [rest]`, where the name may be several words: try the
    // longest prefix that names a worker.
    const words = text.split(/\s+/);
    let worker: Worker | null = null;
    let used = 0;
    // "@Vantage," and "vantage:" name Vantage too.
    for (let n = words.length; n > 0 && !worker; n--) {
      worker = org.resolve(caller, words.slice(0, n).join(' ').replace(/^@/, '').replace(/[,:;.!?]+$/, ''));
      if (worker) used = n;
    }
    if (!worker) {
      return this.respond(
        responseUrl,
        `No worker called "${clip(words[0], 40)}" that you can see. Try \`/worker\` for the list, or DM me what you need and I'll pick the worker.`,
      );
    }
    let verb = words[used]?.toLowerCase();
    let rest = words.slice(used + 1).join(' ');
    // "/worker Watcher track ACME-412": onto its change watch's list, no model.
    if ((verb === 'track' || verb === 'untrack') && rest.trim()) {
      const res = org.trackItem(caller, worker.id, rest.trim().split(/\s+/)[0], verb === 'track');
      return this.respond(responseUrl, res.ok ? `${verb === 'track' ? 'Tracking' : 'Stopped tracking'} ${rest.trim().split(/\s+/)[0]}. ${res.worker} tracks ${res.tracked} on “${res.trigger}”.` : res.error);
    }
    if (verb === 'about' && !rest.trim()) return this.respondAbout(caller, 'worker', worker.id, responseUrl);
    // "/worker Sam watch new P1 bugs in the support backlog": Sam works out
    // the search with its tools, and whoever asked makes it a trigger from a DM.
    if (verb === 'watch') return this.newWatch(caller, worker, rest.trim(), responseUrl, channelId);
    // "/worker Vantage what do you know about …" is an ask without the word.
    if (verb && verb !== 'pause' && verb !== 'resume' && verb !== 'ask' && verb !== 'changes' && !(verb === 'edit' && !rest.trim())) {
      verb = 'ask';
      rest = words.slice(used).join(' ');
    }
    if (!verb) {
      const got = org.getWorker(caller, worker.id);
      if (!got.ok) return this.respond(responseUrl, got.error);
      const w = got.worker;
      const recent = got.recent.slice(0, 5).map((e) => `• ${escapeMrkdwn(clip(e.title || e.kind, 120))}`).join('\n');
      return this.respond(responseUrl, w.name, [
        section(`*${escapeMrkdwn(w.name)}* — ${escapeMrkdwn(w.tagline)}\n${workerFacts(w)}`),
        section(escapeMrkdwn(clip(got.jobDescription, 1200))),
        ...(recent ? [section(`*Recently*\n${recent}`)] : []),
      ]);
    }
    // "/worker Ada changes ACME-412": what that run changed, the diff in a DM.
    if (verb === 'changes') {
      const found = org.latestCodeRun(caller, worker.id, rest);
      if (!found.ok) return this.respond(responseUrl, found.error);
      const ch = await org.runChanges(caller, found.runId, true);
      if (!ch.ok) return this.respond(responseUrl, ch.error);
      if (!ch.repos.length) return this.respond(responseUrl, ch.gone ? `"${found.title}" is finished and its checkout is gone; the changes are on its branch.` : `"${found.title}" hasn't changed anything yet.`);
      await this.respond(responseUrl, `${found.title}: ${changesSummary(ch)}. The diff is in your DMs.`);
      const dm = await this.dm(caller.slackUserId!, `Changes in "${found.title}": ${changesSummary(ch)}`);
      const bot = this.deps.botToken();
      if (dm && bot) {
        const up = await uploadFile(bot, { channel: dm.channel, threadTs: dm.ts, filename: `${worker.name.replace(/[^\w.-]+/g, '-')}-changes.diff`, bytes: Buffer.from(changesAsDiff(ch)), as: this.asOf(worker.id, worker.name) }, this.deps.fetchImpl);
        if (!up.ok) this.deps.log('warn', `Could not attach the diff: ${up.error}`);
      }
      return;
    }
    // "/worker Ada learn": its onboarding, again or for the first time.
    if (verb === 'learn') {
      const res = org.learnWorker(caller, worker.id);
      return this.respond(responseUrl, res.ok ? `${res.name} is going through its tools to learn what its job needs. Its notes show on its Job tab in the console in a few minutes.` : res.error);
    }
    // "/worker Ada tools": what it has. "/worker Ada tools add zendesk: to
    // read tickets": given at once if the org clears it, else asked of an admin.
    if (verb === 'tools') {
      const add = /^(?:add|give|request)\s+([^:]+?)(?:\s*:\s*([\s\S]*))?$/i.exec(rest.trim());
      if (add) {
        const res = org.requestTool(caller, worker.id, add[1], add[2]);
        if (!res.ok) return this.respond(responseUrl, res.error);
        return this.respond(responseUrl, res.given
          ? `Gave ${res.tool} to ${res.name}. It can use it from its next run.`
          : `Asked the admins for ${res.tool} for ${res.name}. I'll tell you when one decides.`);
      }
      const got = org.getWorker(caller, worker.id);
      if (!got.ok) return this.respond(responseUrl, got.error);
      const tools = (got.worker.tools ?? []).map((t) => `${t.name}${t.ok ? '' : ' (not on this server)'}`);
      return this.respond(responseUrl, `${worker.name} has ${tools.length ? tools.join(', ') : 'no tools'}. Give it one with \`/worker ${worker.name} tools add <tool>: what it's for\`.`);
    }
    // "/worker Ada edit": its job, schedule, budget, who can ask it and how
    // many it answers at once, in a form. Its manager or an admin.
    if (verb === 'edit') {
      const got = org.getWorker(caller, worker.id);
      if (!got.ok) return this.respond(responseUrl, got.error);
      if (!got.worker.youManage) return this.respond(responseUrl, `Only ${worker.name}'s manager or an admin can change it.`);
      const bot = this.deps.botToken();
      if (!bot || !triggerId) return this.respond(responseUrl, `Change ${worker.name} on its Settings tab in the console.`);
      const w = got.worker;
      const form = workerEditView(
        { name: w.name, jobDescription: got.jobDescription, budgetUSDPerMonth: w.budgetUSDPerMonth, visibility: w.visibility, schedule: w.schedule, answersAtOnce: w.answersAtOnce, trust: w.trust, ...(w.skipCheckpoints ? { skipCheckpoints: true } : {}) },
        { id: w.id, channel: '', ts: '' },
        { admin: org.whoami(caller).admin },
      );
      const opened = await openView(bot, triggerId, form, this.deps.fetchImpl);
      if (!opened.ok) return this.respond(responseUrl, `Couldn't open the form (${opened.error}). Change ${worker.name} on its Settings tab in the console.`);
      return;
    }
    if (verb === 'pause' || verb === 'resume') {
      const res = org.setPaused(caller, worker.id, verb === 'pause');
      return this.respond(responseUrl, res.ok ? `${res.name} is ${verb === 'pause' ? 'paused' : 'back at work'}.` : res.error);
    }
    if (verb === 'ask') {
      if (!rest.trim()) return this.respond(responseUrl, `What should I ask ${worker.name}? \`/worker ${worker.name} ask …\``);
      await this.respond(responseUrl, `Asked ${worker.name}. It's working on it in your DMs.`);
      // Said in the DM at once, so the wait shows somewhere: working out an
      // answer can take minutes, and a DM that stays empty until then reads
      // as nobody being there. The answer lands in its thread.
      const asked = escapeMrkdwn(clip(rest, 200));
      const door = !!this.deps.askInThread;
      const onIt = await this.dm(caller.slackUserId!, `${worker.name} is on it: ${clip(rest, 200)}`, {
        blocks: [
          section(`:hourglass_flowing_sand: *${escapeMrkdwn(worker.name)}* is working on _${asked}_`),
          context(door ? 'The answer comes in this thread, and if it starts work, how that is going and what it delivers.' : 'The answer comes in this thread.'),
        ],
      });
      if (onIt && door && (await this.deps.askInThread!(onIt.channel, onIt.ts, caller.slackUserId!, worker.id, rest))) return;
      if (onIt) this.deps.adoptThread?.(onIt.channel, onIt.ts, { id: worker.id, name: worker.name });
      const res = await org.ask(caller, worker.id, rest, 'slack');
      await this.dm(
        caller.slackUserId!,
        res.ok ? `${worker.name}: ${clip(res.reply, 2800)}` : `${worker.name} could not take that: ${res.error}`,
        {
          ...(res.ok
            ? {
                blocks: [
                  section(`*${escapeMrkdwn(worker.name)}* answered _${escapeMrkdwn(clip(rest, 120))}_`),
                  section(slackMarkup(clip(res.reply, 2800))),
                  ...(res.launched ? [context(`Started ${res.launched} piece(s) of work.`)] : []),
                ],
              }
            : {}),
          // In the thread, and in the DM too, so it notifies like any message.
          ...(onIt ? { inThread: { channel: onIt.channel, threadTs: onIt.ts }, broadcast: true } : {}),
        },
      );
      const bot = this.deps.botToken();
      if (onIt && bot) {
        const done = res.ok ? `:white_check_mark: *${escapeMrkdwn(worker.name)}* answered _${asked}_` : `:x: *${escapeMrkdwn(worker.name)}* couldn't take _${asked}_`;
        const updated = await updateMessage(bot, { channel: onIt.channel, ts: onIt.ts, text: done, blocks: [section(done)] }, this.deps.fetchImpl);
        if (!updated.ok) this.deps.log('warn', `Could not mark the ask answered: ${updated.error}`);
      }
      return;
    }
    return this.respond(responseUrl, HELP);
  }

  private async hire(caller: OrgCaller, text: string, responseUrl?: string): Promise<void> {
    if (!text) return this.respond(responseUrl, 'Describe the job: `/hire watch our usage dashboards and send me a weekly summary of what changed`');
    await this.respond(responseUrl, 'Drafting a hire — I will DM you the questions or the contract.');
    const head = await this.dm(caller.slackUserId!, `Drafting a hire: ${clip(text, 200)}`, {
      blocks: [section(`*Drafting a hire*\n${quote(text)}`)],
    });
    if (!head) return;
    const put = await this.working(head.channel, head.ts, 'Reading the job and working out what to ask or offer… about half a minute.');
    const res = await this.deps.org.draftHire(caller, { jobDescription: text });
    if (!res.ok) {
      await put(res.error);
      return;
    }
    this.hireThreads.set(`${head.channel}:${head.ts}`, res.hire.hireId);
    await this.showDraft(put, res.hire);
  }

  /// Say at once that something slow is under way (a model turn takes half
  /// a minute), in the thread; what it returns puts the result in that same
  /// message when it's ready, or posts it if the message can't be changed.
  private async working(channel: string, threadTs: string, what: string): Promise<(text: string, blocks?: unknown[]) => Promise<void>> {
    const posted = await this.reply(channel, threadTs, what, [context(`_${escapeMrkdwn(what)}_`)]);
    return async (text, blocks) => {
      const bot = this.deps.botToken();
      if (posted && bot) {
        const done = await updateMessage(bot, { channel: posted.channel, ts: posted.ts, text, blocks: blocks ?? [section(escapeMrkdwn(text))] }, this.deps.fetchImpl);
        if (done.ok) return;
      }
      await this.reply(channel, threadTs, text, blocks);
    };
  }

  private async showDraft(put: (text: string, blocks?: unknown[]) => Promise<void>, hire: HireSummary): Promise<void> {
    if (hire.questions) {
      await put('A few questions first', [
        ...this.alreadyDoes(hire),
        section(`*A few questions first*\n${hire.questions.map((q) => quote(q)).join('\n')}`),
        context('Reply in this thread. Say "just draft it" to skip the rest.'),
      ]);
      return;
    }
    await put(`Ready to hire ${hire.contract!.name}`, [...this.alreadyDoes(hire), ...this.offerBlocks(hire)]);
  }

  /// Someone already does this job: said first, with how to ask them.
  private alreadyDoes(hire: HireSummary): unknown[] {
    const a = hire.alreadyDoes;
    if (!a) return [];
    return [
      section(`*${escapeMrkdwn(a.name)}* may already do this${a.why ? `: ${escapeMrkdwn(a.why)}` : a.tagline ? ` (${escapeMrkdwn(a.tagline)})` : ''}. Ask ${escapeMrkdwn(a.name)} instead with \`@overgo ${escapeMrkdwn(a.name)}, …\`, or carry on to hire.`),
      { type: 'divider' },
    ];
  }

  /// An offer as its message shows it: who, the job, what it gets, and the buttons.
  private offerBlocks(hire: HireSummary): unknown[] {
    const c = hire.contract!;
    const where = c.projectPath ? this.deps.places?.().find((p) => p.path === c.projectPath)?.name ?? c.projectPath.split('/').pop() : null;
    const who = { private: 'just you', team: 'people in your groups', org: 'everyone in the org' }[c.visibility ?? 'private'];
    return [
      section(`*${escapeMrkdwn(c.name)}*${c.tagline ? ` — ${escapeMrkdwn(c.tagline)}` : ''}\n${quote(clip(c.jobDescription, 1500))}`),
      context(
        `${dollars(c.budgetUSDPerMonth)}/month · ${escapeMrkdwn(c.schedule)} · tools: ${escapeMrkdwn(c.connectors.join(', ') || 'none')}${where ? ` · works in ${escapeMrkdwn(where)}` : ''}`,
      ),
      context(`Who can ask it: ${who}.${c.reportsTo ? ` Reports to ${escapeMrkdwn(c.reportsTo)}.` : ''} You become its manager. It starts on probation${c.cadence ? ', so you approve what it proposes at each run' : ''}.`),
      ...this.wantedBlocks(c.wantedTools, c.toolsAsked),
      {
        type: 'actions',
        elements: [
          button(`Hire ${c.name}`, HIRE_CONFIRM_ACTION, hire.hireId, 'primary'),
          button('Change it', HIRE_EDIT_ACTION, hire.hireId),
          ...(c.wantedTools?.length && !c.toolsAsked ? [button('Ask an admin to add them', HIRE_ASK_TOOLS_ACTION, hire.hireId)] : []),
          button('Cancel', HIRE_CANCEL_ACTION, hire.hireId),
        ],
      },
    ];
  }

  /// The tools the job needs that this server doesn't have: said on the
  /// offer, so the hirer knows it will work without them until an admin adds them.
  private wantedBlocks(wanted: WantedTool[] | undefined, asked: boolean | undefined): unknown[] {
    if (!wanted?.length) return [];
    const list = wanted.map((t) => `• *${escapeMrkdwn(t.name)}*${t.why ? ` — ${escapeMrkdwn(t.why)}` : ''}`).join('\n');
    return [
      section(`*Would also use*, but this server doesn’t have yet:\n${list}`),
      context(asked ? 'You asked an admin to set these up. You can hire now; it works without them until then.' : 'Only an admin can add tools. Ask one, and hire now if you like: it works without them until then.'),
    ];
  }

  /// Which hire, and what its offer is now, for the Change it form.
  handlesView(callbackId: string | undefined): boolean {
    return callbackId === HIRE_EDIT_VIEW || callbackId === TEAM_EDIT_VIEW || callbackId === WORKER_EDIT_VIEW || callbackId === PROC_SENDBACK_VIEW || callbackId === PROC_FILL_VIEW;
  }

  private processItemTitle(itemId: string): string {
    return this.deps.processes?.()?.item(itemId)?.title ?? 'This item';
  }

  /// "Send back…" answered: send it back with the note, settle the DM.
  private async onSendBack(caller: OrgCaller, meta: SendBackMeta, note: string): Promise<void> {
    const procs = this.deps.processes?.();
    if (!procs) return;
    const res = procs.act(caller, meta.itemId, 'sendBack', { note, stageId: meta.stageId ?? '' });
    const bot = this.deps.botToken();
    if (!res.ok) {
      await this.reply(meta.channel, meta.ts, res.error);
      return;
    }
    if (bot) await updateMessage(bot, { channel: meta.channel, ts: meta.ts, text: `Sent back by ${caller.name}`, blocks: [section(`Sent back by ${escapeMrkdwn(caller.name)}: “${escapeMrkdwn(res.item.title)}”\n> ${escapeMrkdwn(clip(note, 500))}`)] }, this.deps.fetchImpl);
  }

  /// A stage's form filled in: approve with the answers, settle the DM.
  private async onFill(caller: OrgCaller, meta: SendBackMeta, filled: { answers: Record<string, string>; note: string }): Promise<void> {
    const procs = this.deps.processes?.();
    if (!procs) return;
    const res = procs.act(caller, meta.itemId, 'approve', { stageId: meta.stageId ?? '', answers: filled.answers, ...(filled.note ? { note: filled.note } : {}) });
    if (!res.ok) {
      await this.reply(meta.channel, meta.ts, res.error);
      return;
    }
    const bot = this.deps.botToken();
    const waiting = res.item.status === 'active' && res.item.votes?.some((v) => v.slackUserId === caller.slackUserId) ? res.item.stageNote : undefined;
    const text = waiting ? `You filled in “${res.item.title}”: ${waiting}.` : `Filled in by ${caller.name}: “${res.item.title}” moves on.`;
    if (bot) await updateMessage(bot, { channel: meta.channel, ts: meta.ts, text, blocks: [section(escapeMrkdwn(text))] }, this.deps.fetchImpl);
  }

  /// A Change it form was saved: apply it and redraw the message it came from.
  async onViewSubmit(payload: unknown): Promise<void> {
    const p = payload as { user?: { id?: string; name?: string; username?: string }; team?: { id?: string }; view?: { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, never> } } };
    if (!p.user?.id || !this.fromOurTeam(p.team?.id) || !p.view) return;
    let meta: EditMeta;
    try {
      meta = JSON.parse(p.view.private_metadata ?? '') as EditMeta;
    } catch {
      return;
    }
    const caller = this.caller(p.user.id, p.user.name ?? p.user.username);
    const values = p.view.state?.values ?? {};
    if (p.view.callback_id === PROC_SENDBACK_VIEW) {
      await this.onSendBack(caller, meta as unknown as SendBackMeta, readSendBack(values as Record<string, Record<string, { value?: string }>>));
      return;
    }
    // "/worker <name> edit", saved: the same rules as its Settings tab.
    if (p.view.callback_id === WORKER_EDIT_VIEW) {
      await this.onWorkerEdit(caller, meta.id, values);
      return;
    }
    if (p.view.callback_id === PROC_FILL_VIEW) {
      await this.onFill(caller, meta as unknown as SendBackMeta, readFill(values));
      return;
    }
    const bot = this.deps.botToken();
    if (!bot) return;
    if (p.view.callback_id === HIRE_EDIT_VIEW) {
      const res = this.deps.org.editHire(caller, meta.id, readHireEdit(values));
      if (!res.ok) {
        await this.reply(meta.channel, meta.ts, `That change didn’t go through: ${res.error}`);
        return;
      }
      await updateMessage(bot, { channel: meta.channel, ts: meta.ts, text: `Ready to hire ${res.hire.contract!.name}`, blocks: this.offerBlocks(res.hire) }, this.deps.fetchImpl);
      return;
    }
    const draft = this.teamDrafts.get(meta.id);
    if (!draft || draft.by !== p.user.id) return;
    Object.assign(draft, readTeamEdit(values, draft));
    const drawn = this.teamDraftMessage(meta.id);
    await updateMessage(bot, { channel: meta.channel, ts: meta.ts, text: drawn.text, blocks: drawn.blocks }, this.deps.fetchImpl);
  }

  /// "/worker <name> edit", saved. Only what moved is saved and named; a
  /// change said in words comes back as a rewritten job to accept.
  private async onWorkerEdit(caller: OrgCaller, workerId: string, values: Parameters<typeof readWorkerEdit>[0]): Promise<void> {
    const { org } = this.deps;
    const got = org.getWorker(caller, workerId);
    if (!got.ok) {
      if (caller.slackUserId) await this.dm(caller.slackUserId, `That change didn't go through: ${got.error}`);
      return;
    }
    const w = got.worker;
    const { patch, ask, trust } = readWorkerEdit(values);
    // The job as the form left it: the base for a rewrite, never saved
    // alongside one.
    const base = patch.jobDescription ?? got.jobDescription;
    if (ask || patch.jobDescription === got.jobDescription.trim()) delete patch.jobDescription;
    if (patch.budgetUSDPerMonth === w.budgetUSDPerMonth) delete patch.budgetUSDPerMonth;
    if (patch.visibility === w.visibility) delete patch.visibility;
    if (patch.answersAtOnce === w.answersAtOnce) delete patch.answersAtOnce;
    if (patch.skipCheckpoints === (w.skipCheckpoints === true)) delete patch.skipCheckpoints;
    const said: string[] = [];
    const failed: string[] = [];
    if (Object.keys(patch).length) {
      const res = org.update(caller, workerId, patch);
      if (res.ok) said.push(...Object.keys(patch).map((k) => ({ jobDescription: 'its job', cadence: 'when it runs', budgetUSDPerMonth: 'its budget', visibility: 'who can ask it', answersAtOnce: 'how many it answers at once', skipCheckpoints: patch.skipCheckpoints ? 'runs through its checkpoints' : 'stops at its checkpoints' })[k as 'jobDescription'] ?? k));
      else failed.push(res.error);
    }
    if (trust && trust !== w.trust) {
      const res = org.setTrust(caller, workerId, trust);
      if (res.ok) said.push(`how much it does alone (${({ probation: 'asks before work', trusted: 'trusted', autonomous: 'on its own' } as const)[trust]})`);
      else failed.push(res.error);
    }
    if (!caller.slackUserId) return;
    const lines = [
      said.length ? `Saved ${w.name}: ${said.join(', ')}. It applies from its next run.` : '',
      ...failed.map((e) => `That change didn't go through: ${e}`),
    ].filter(Boolean);
    if (lines.length) await this.dm(caller.slackUserId, lines.join('\n'));
    else if (!ask) await this.dm(caller.slackUserId, `Nothing changed on ${w.name}.`);
    if (ask) await this.rewriteJobInDm(caller, w.id, w.name, base, ask);
  }

  /// A job rewritten from a change said in words, shown in a DM to accept.
  private async rewriteJobInDm(caller: OrgCaller, workerId: string, name: string, job: string, ask: string): Promise<void> {
    const user = caller.slackUserId!;
    const bot = this.deps.botToken();
    const asked = escapeMrkdwn(clip(ask, 300));
    const card = await this.dm(user, `Rewriting ${name}'s job…`, { blocks: [section(`:pencil2: Rewriting *${escapeMrkdwn(name)}*'s job: _${asked}_`), context('The new version comes here for you to read before it is saved.')] });
    const res = await this.deps.org.suggestJob(caller, workerId, ask, job);
    if (!res.ok) {
      if (bot && card) await updateMessage(bot, { channel: card.channel, ts: card.ts, text: res.error, blocks: [section(`Couldn't rewrite *${escapeMrkdwn(name)}*'s job: ${escapeMrkdwn(res.error)}`)] }, this.deps.fetchImpl);
      else await this.dm(user, res.error);
      return;
    }
    const id = `${user}:${Date.now().toString(36)}`;
    this.jobDrafts.set(id, { workerId, name: res.name, job: res.job, by: user });
    // A job too long for a message goes along as a file: nobody accepts a
    // job they couldn't read.
    const fits = res.job.length <= 2800;
    const blocks = [
      section(`*${escapeMrkdwn(res.name)}'s job, rewritten* for _${asked}_`),
      ...(fits ? [section(quote(res.job))] : [context('It is long, so the new version is attached in this thread.')]),
      { type: 'actions', elements: [button('Use this', JOB_USE_ACTION, id, 'primary'), button('Keep the old one', JOB_KEEP_ACTION, id)] },
    ];
    const text = `${res.name}'s job, rewritten`;
    let at = card;
    if (bot && card) await updateMessage(bot, { channel: card.channel, ts: card.ts, text, blocks }, this.deps.fetchImpl);
    else at = await this.dm(user, text, { blocks });
    if (!fits && bot && at) {
      const up = await uploadFile(bot, { channel: at.channel, threadTs: at.ts, filename: `${res.name.replace(/[^\w.-]+/g, '-')}-job.txt`, bytes: Buffer.from(res.job) }, this.deps.fetchImpl);
      if (!up.ok) this.deps.log('warn', `Could not attach the rewritten job: ${up.error}`);
    }
  }

  // ---- THREADS ----------------------------------------------------------

  /// A DM sent beside a team's questions rather than in their thread: taken
  /// as the answer when they're the only team questions waiting in this DM.
  /// False when there are none, or several, so the bridge routes it as usual.
  async answerLoneTeamQuestion(event: { channel?: string; user?: string; text?: string; ts?: string; files?: SlackFile[] }, teamId: unknown): Promise<boolean> {
    if (!event.channel || !event.user) return false;
    // Only questions still waiting: a task that moved on (answered in the
    // console, cancelled, planned without them) leaves its thread behind,
    // and that thread took a new message as answers nobody was asking for.
    const caller = this.caller(event.user);
    const asking = new Set(this.deps.org.teamTasks(caller).filter((t) => t.needs === 'answers').map((t) => t.id));
    const keys = [...this.teamThreads.keys()].filter((k) => k.startsWith(`${event.channel}:`));
    for (const k of keys) {
      if (!asking.has(this.teamThreads.get(k)!)) this.teamThreads.delete(k);
    }
    if (keys.some((k) => !this.teamThreads.has(k))) this.keepTeamThreads();
    const open = keys.filter((k) => this.teamThreads.has(k));
    if (open.length !== 1) return false;
    const threadTs = open[0].slice(event.channel.length + 1);
    return this.onThreadReply({ ...event, thread_ts: threadTs }, teamId);
  }

  /// What a team's coordinator says in a thread, under the team's name and
  /// picture. `task`: the team, when it's known.
  private async teamReply(channel: string, threadTs: string, text: string, task: { teamId: string; teamName: string } | undefined): Promise<void> {
    if (!task) {
      await this.reply(channel, threadTs, text);
      return;
    }
    await this.dm('', text, { as: this.asOf(task.teamId, task.teamName), inThread: { channel, threadTs } });
  }

  /// "Nevermind" in a task's thread stops it, for whoever may. Anyone else
  /// is told who can.
  private async stopFromThread(event: { channel?: string; thread_ts?: string; user?: string }, taskId: string, task: { teamId: string; teamName: string } | undefined): Promise<boolean> {
    const res = this.deps.org.decideTeamTask(this.caller(event.user!), taskId, { kind: 'cancel' });
    await this.teamReply(event.channel!, event.thread_ts!, res.ok ? 'Stopped. Work already written stays in its folder.' : res.error, task);
    return res.ok;
  }

  /// A team task as Slack knows it, for its name and picture.
  private teamOfTask(caller: OrgCaller, taskId: string): { teamId: string; teamName: string } | undefined {
    return typeof this.deps.org.teamTasks === 'function' ? this.deps.org.teamTasks(caller).find((t) => t.id === taskId) : undefined;
  }

  /// A reply in the channel thread of a team's task: feedback while it works,
  /// and once it's delivered, a message to its room, whose answers come back
  /// here. A reply naming someone else first is people talking, and is left
  /// alone. False when there's no task here or it can't take it, so the
  /// bridge routes it as usual.
  async talkInThread(event: { channel?: string; thread_ts?: string; user?: string; text?: string; files?: SlackFile[] }, teamId: unknown): Promise<boolean> {
    if (!event.channel || !event.thread_ts || !event.user || !this.fromOurTeam(teamId)) return false;
    const thread = { channel: event.channel, threadTs: event.thread_ts };
    const task = this.deps.org.teamTaskInThread(thread);
    if (!task) return false;
    const text = (event.text ?? '').trim();
    const shared = event.files ?? [];
    if ((!text && !shared.length) || text.startsWith('<@')) return true;
    if (STOP_WORDS.test(text) && task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled' && task.status !== 'review') {
      await this.stopFromThread(event, task.id, task);
      return true;
    }
    const attachments = await this.sharedFiles(event.channel, event.thread_ts, shared, task);
    if (!text && !attachments.length) return true;
    const res = this.deps.org.talkInTeamThread(this.caller(event.user), thread, text || 'Here are some files for this.', attachments as Attachment[]);
    if (!res.ok) {
      await this.teamReply(event.channel, event.thread_ts, res.error, task);
      return true;
    }
    if (res.heard && res.queued) await this.teamReply(event.channel, event.thread_ts, 'They’re finishing a reply. Yours is next.', task);
    if (res.heard && res.noted) await this.teamReply(event.channel, event.thread_ts, res.replanned ? 'Thanks, the coordinator is changing the plan with that.' : 'Thanks, the team will take that into account in the work it starts next.', task);
    return res.heard;
  }

  /// A reply under a team task's card in someone's DM goes to the team, for a
  /// task asked for without a channel thread: that's the only place they could
  /// say anything in Slack. The card's thread becomes the task's, so the answers
  /// come back under it. False when it isn't under a card.
  async talkUnderCard(event: { channel?: string; thread_ts?: string; user?: string; text?: string; files?: SlackFile[] }, teamId: unknown): Promise<boolean> {
    if (!event.channel || !event.thread_ts || !event.user || !this.fromOurTeam(teamId)) return false;
    this.cardOf('');
    const card = Object.entries(this.cards ?? {}).find(([, c]) => c.channel === event.channel && c.ts === event.thread_ts && !c.threadTs);
    if (!card) return false;
    const thread = { channel: event.channel, threadTs: event.thread_ts };
    if (!this.deps.org.teamTaskInThread(thread) && !this.deps.org.linkTeamThread(card[0], thread).ok) return false;
    return this.talkInThread(event, teamId);
  }

  /// Files shared in Slack, as attachments. Says in the thread which couldn't
  /// come through rather than losing them quietly.
  private async sharedFiles(channel: string, threadTs: string, files: SlackFile[], task: { teamId: string; teamName: string } | undefined): Promise<Attachment[]> {
    if (!files.length) return [];
    const bot = this.deps.botToken();
    const { attachments, failed } = await slackAttachments(files, async (url, max) => {
      if (!bot) return null;
      const got = await downloadFile(bot, url, max, this.deps.fetchImpl);
      return got.ok ? got.data : null;
    });
    if (failed.length) await this.teamReply(channel, threadTs, `I couldn't pass on ${failed.join(', ')}. Add ${failed.length === 1 ? 'it' : 'them'} on the task's page, or paste what matters here.`, task);
    return attachments as Attachment[];
  }

  /// An answer to a team's questions, with any files sent along it put in the
  /// task's folder and named, so the coordinator plans knowing they're there.
  private async answerWithFiles(event: { channel?: string; thread_ts?: string; text?: string; files?: SlackFile[] }, taskId: string, task: { teamId: string; teamName: string } | undefined): Promise<string> {
    const text = (event.text ?? '').trim();
    const attachments = await this.sharedFiles(event.channel!, event.thread_ts!, event.files ?? [], task);
    if (!attachments.length) return text;
    const saved = this.deps.org.addTeamFiles(taskId, attachments);
    if (!saved.ok || !saved.names.length) return text;
    return `${text}${text ? '\n\n' : ''}Attached, in the task's shared folder: ${saved.names.join(', ')}`;
  }

  /// A team's conversation, into the channel thread its task was asked in:
  /// each message under its speaker's own name and picture, in order. Only
  /// what's said since this app started, so a restart doesn't post it again,
  /// and not what people said, which Slack already shows.
  private roomToThread(task: TeamTask, to: string): void {
    const thread = task.slackThread;
    if (!thread || !task.room?.messages.length) return;
    const told = this.toldRoom.get(task.id) ?? new Set<string>();
    this.toldRoom.set(task.id, told);
    const fresh = task.room.messages.filter((m) => !told.has(m.id) && m.speaker.kind !== 'you' && !m.failed && !!m.text.trim() && m.at >= this.startedAt);
    if (!fresh.length) return;
    for (const m of fresh) told.add(m.id);
    this.inLine(task, async () => {
      for (const m of fresh) {
        const as = m.speaker.kind === 'member' ? this.asOf(m.speaker.workerId, m.speaker.name) : this.asOf(task.teamId, task.teamName);
        const said = slackMarkup(clip(m.text, 2800));
        await this.dm(to, said, { as, inThread: thread, blocks: [section(said)] });
      }
    });
  }

  /// Each member's piece as it ends, into the channel thread: a line or two
  /// under its own name and picture, so the thread shows who did what while
  /// the work runs. Once per run of a piece, so a retry speaks again. Pieces
  /// already over when this app first sees a task (after a restart) were told.
  private piecesToThread(task: TeamTask, to: string): void {
    // In a DM the thread under the card gets the debate alone: what the
    // challenger said and how it was answered, which is how far to trust it.
    const card = task.slackThread ? undefined : this.cardOf(task.id);
    const thread = task.slackThread ?? (card ? { channel: card.channel, threadTs: card.threadTs ?? card.ts } : undefined);
    if (!thread) return;
    const settled = task.stages.flatMap((stage, index) =>
      (task.slackThread || stage.kind === 'challenge' || stage.kind === 'respond' ? stage.assignments : []).filter((a) => a.status === 'done' || a.status === 'failed').map((a) => ({ stage, index, a, key: `${index}:${a.workerId}:${a.runId ?? ''}:${a.status}` })),
    );
    const told = this.toldPieces.get(task.id);
    if (!told) {
      this.toldPieces.set(task.id, new Set(settled.map((p) => p.key)));
      return;
    }
    const fresh = settled.filter((p) => !told.has(p.key));
    if (!fresh.length) return;
    for (const p of fresh) told.add(p.key);
    this.inLine(task, async () => {
      for (const { stage, index, a } of fresh) {
        const said = a.status === 'failed' ? `:x: I couldn't finish this${a.error ? `: ${clip(a.error, 300)}` : '.'}` : (debatePoints(stage.kind, this.pieceFileText(task.id, a.file)) ?? pieceSummary(a.runId ? this.deps.pieceLook?.(a.runId)?.said : undefined, this.pieceFileText(task.id, a.file)) ?? 'My part is done.');
        const line = slackMarkup(said);
        await this.dm(to, line, { as: this.asOf(a.workerId, a.workerName), inThread: thread, blocks: [section(line), context(`Stage ${index + 1} · ${escapeMrkdwn(clip(stage.title, 120))}`)] });
      }
    });
  }

  /// The text of a member's piece, when it's a kind that has any.
  private pieceFileText(taskId: string, name: string | undefined): string | undefined {
    if (!name || !/\.(md|markdown|txt)$/i.test(name)) return undefined;
    return this.deps.teamFile?.(taskId, name, PIECE_FILE_BYTES)?.toString('utf8');
  }

  /// Posts for one task's thread, one after another, so they read in order.
  private inLine(task: TeamTask, post: () => Promise<void>): void {
    const line = (this.roomLine.get(task.id) ?? Promise.resolve()).then(post);
    this.roomLine.set(task.id, line.catch((err: unknown) => this.deps.log('warn', `Could not post to ${task.teamName}'s thread: ${String(err)}`)));
  }

  /// A reply in a channel thread where a team asked its questions: anyone
  /// there can answer. Replying to another person (it starts with their name)
  /// is talking it over, and is left alone. False when no questions wait here,
  /// so the bridge routes it as usual.
  async answerInThread(event: { channel?: string; thread_ts?: string; user?: string; text?: string; files?: SlackFile[] }, teamId: unknown): Promise<boolean> {
    if (!event.channel || !event.thread_ts || !event.user || !this.fromOurTeam(teamId)) return false;
    const key = `${event.channel}:${event.thread_ts}`;
    const taskId = this.teamThreads.get(key);
    if (!taskId) return false;
    const text = (event.text ?? '').trim();
    if ((!text && !event.files?.length) || text.startsWith('<@')) return true;
    const team = typeof this.deps.org.teamTaskInThread === 'function' ? this.deps.org.teamTaskInThread({ channel: event.channel, threadTs: event.thread_ts }) : undefined;
    if (STOP_WORDS.test(text)) {
      if (await this.stopFromThread(event, taskId, team)) {
        this.teamThreads.delete(key);
        this.keepTeamThreads();
      }
      return true;
    }
    const res = this.deps.org.answerTeamFromThread(this.caller(event.user), taskId, { channel: event.channel, threadTs: event.thread_ts }, answersFrom(await this.answerWithFiles(event, taskId, team)));
    if (res.ok && !res.answered) {
      this.teamThreads.delete(key);
      this.keepTeamThreads();
      return false;
    }
    await this.teamReply(event.channel, event.thread_ts, res.ok ? 'Thanks, the coordinator is planning with that.' : res.error, team);
    if (res.ok) {
      this.teamThreads.delete(key);
      this.keepTeamThreads();
    }
    return true;
  }

  /// A reply in a hire interview thread. Returns false when the thread is not
  /// one of ours, so the bridge can ignore it.
  async onThreadReply(event: { channel?: string; thread_ts?: string; user?: string; text?: string; files?: SlackFile[] }, teamId: unknown): Promise<boolean> {
    const key = `${event.channel}:${event.thread_ts}`;
    const taskId = this.teamThreads.get(key) ?? (event.user ? await this.teamQuestionThread(event, this.caller(event.user)) : undefined);
    if (taskId && event.user && this.fromOurTeam(teamId)) {
      const text = (event.text ?? '').trim();
      if (!text && !event.files?.length) return true;
      const team = this.teamOfTask(this.caller(event.user), taskId);
      if (STOP_WORDS.test(text)) {
        if (await this.stopFromThread(event, taskId, team)) {
          this.teamThreads.delete(key);
          this.keepTeamThreads();
        }
        return true;
      }
      const res = this.deps.org.decideTeamTask(this.caller(event.user), taskId, { kind: 'answer', answers: answersFrom(await this.answerWithFiles(event, taskId, team)) });
      await this.teamReply(event.channel!, event.thread_ts!, res.ok ? 'Thanks — the coordinator is planning with that.' : res.error, team);
      if (res.ok) {
        this.teamThreads.delete(key);
        this.keepTeamThreads();
      }
      return true;
    }
    if (await this.talkUnderCard(event, teamId)) return true;
    const hireId = this.hireThreads.get(key);
    if (!hireId || !event.user || !this.fromOurTeam(teamId)) return false;
    const caller = this.caller(event.user);
    const text = (event.text ?? '').trim();
    if (!text) return true;
    const skip = /^just draft it\b/i.test(text);
    const put = await this.working(event.channel!, event.thread_ts!, skip ? 'Writing the offer… about half a minute.' : 'Got it. Writing the offer from your answers… about half a minute.');
    const res = await this.deps.org.draftHire(caller, { hireId, answer: skip ? '' : text, skipQuestions: skip });
    if (!res.ok) {
      await put(res.error);
      return true;
    }
    await this.showDraft(put, res.hire);
    return true;
  }

  /// A thread nobody kept track of (it was asked before a restart, say):
  /// whether it is a team's questions waiting on this person, from what the
  /// message it replies to says.
  private async teamQuestionThread(event: { channel?: string; thread_ts?: string }, caller: OrgCaller): Promise<string | undefined> {
    const bot = this.deps.botToken();
    if (!bot || !event.channel || !event.thread_ts) return undefined;
    const waiting = (typeof this.deps.org.teamTasks === 'function' ? this.deps.org.teamTasks(caller) : []).filter((t) => t.status === 'questions' && t.waitingOnYou);
    if (!waiting.length) return undefined;
    const parent = await fetchMessage(bot, event.channel, event.thread_ts, this.deps.fetchImpl);
    if (!parent.ok || parent.data.user && parent.data.user === caller.slackUserId) return undefined;
    const task = waiting.find((t) => parent.data.text.startsWith(`${t.teamName} has questions about`));
    return task?.id;
  }

  // ---- BUTTONS ----------------------------------------------------------

  handlesAction(actionId: string | undefined): boolean {
    return (
      actionId === HIRE_CONFIRM_ACTION ||
      actionId === HIRE_CANCEL_ACTION ||
      actionId === HIRE_APPROVE_ACTION ||
      actionId === HIRE_REJECT_ACTION ||
      actionId === ABOUT_SHARE_ACTION ||
      actionId === TEAM_APPROVE_ACTION ||
      actionId === TEAM_CONTINUE_ACTION ||
      actionId === TEAM_CANCEL_ACTION ||
      actionId === TEAM_MAKE_ACTION ||
      actionId === HIRE_EDIT_ACTION ||
      actionId === HIRE_ASK_TOOLS_ACTION ||
      actionId === TEAM_EDIT_ACTION ||
      actionId === TEAM_DROP_ACTION ||
      actionId === JOIN_LETIN_ACTION ||
      actionId === JOIN_DECLINE_ACTION ||
      actionId === LINK_CONFIRM_ACTION ||
      actionId === LINK_DECLINE_ACTION ||
      actionId === OPEN_LINK_ACTION ||
      actionId === BUDGET_RAISE_ACTION ||
      actionId === JOB_USE_ACTION ||
      actionId === TOOLREQ_GIVE_ACTION ||
      actionId === TOOLREQ_DECLINE_ACTION ||
      actionId === JOB_KEEP_ACTION ||
      actionId === TEAM_PIECE_APPROVE_ACTION ||
      actionId === TEAM_ACCEPT_ACTION ||
      actionId === TEAM_RETRY_ACTION ||
      actionId === TEAM_PIECE_RETRY_ACTION ||
      actionId === PROPOSALS_APPROVE_ACTION ||
      actionId === PROPOSALS_SKIP_ACTION ||
      PROC_ACTIONS.has(actionId ?? '')
    );
  }

  async onAction(payload: unknown): Promise<void> {
    const p = payload as {
      user?: { id?: string; name?: string; username?: string };
      team?: { id?: string };
      actions?: Array<{ action_id?: string; value?: string }>;
      container?: { channel_id?: string; message_ts?: string; thread_ts?: string };
      trigger_id?: string;
      channel?: { id?: string };
      message?: { ts?: string; thread_ts?: string };
      response_url?: string;
    };
    const action = p.actions?.[0];
    if (!p.user?.id || !action?.value || !this.fromOurTeam(p.team?.id)) return;
    const caller = this.caller(p.user.id, p.user.name ?? p.user.username);
    const channel = p.channel?.id ?? p.container?.channel_id;
    const ts = p.message?.ts ?? p.container?.message_ts;
    const threadTs = p.message?.thread_ts ?? p.container?.thread_ts ?? ts;
    const settle = async (text: string) => {
      const bot = this.deps.botToken();
      if (bot && channel && ts) await updateMessage(bot, { channel, ts, text, blocks: [section(escapeMrkdwn(text))] }, this.deps.fetchImpl);
    };
    const { org } = this.deps;
    switch (action.action_id) {
      case OPEN_LINK_ACTION:
        return;
      // What someone else told a worker to do from now on: its manager keeps
      // it (a note every later conversation reads) or drops it.
      case NOTE_KEEP_ACTION:
      case NOTE_DROP_ACTION: {
        // Anyone who may approve its work: its manager or an admin (the org
        // checks). Pressed where it was said or on the manager's own message.
        const which = readNoteDecisionValue(action.value);
        if (!which) return;
        const keep = action.action_id === NOTE_KEEP_ACTION;
        const res = org.decideWorkerSuggestion(caller, which.workerId, which.entryId, keep);
        if (!res.ok) {
          // Answered already (from another message, or by typing it): say so
          // and take the buttons away, not an error under a live-looking card.
          if (/waiting/i.test(res.error)) return settle('That one was already answered.');
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        const line = res.notes[0] ?? '';
        return settle(keep ? `Kept. ${res.worker} follows this from now on: \u201c${line}\u201d. Take it back any time on its page, under its notes.` : `Not kept: \u201c${line}\u201d. ${res.worker} won\u2019t carry it into other conversations.`);
      }
      case ABOUT_SHARE_ACTION:
        return this.shareAbout(caller, action.value, channel, p.response_url);
      case PROC_APPROVE_ACTION:
      case PROC_STOP_ACTION: {
        const procs = this.deps.processes?.();
        if (!procs) return;
        const approve = action.action_id === PROC_APPROVE_ACTION;
        const { itemId, stageId } = readDecisionValue(action.value);
        const res = procs.act(caller, itemId, approve ? 'approve' : 'stop', { stageId: stageId ?? '' });
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        // A vote short of what's needed: say where it stands, and keep the
        // others' buttons; a decision updates every DM (processDecided).
        if (approve && res.item.votes?.length && res.item.status === 'active') {
          const still = res.item.votes.some((v) => v.slackUserId === p.user?.id) && res.item.stageNote;
          if (still) await settle(`You approved “${res.item.title}”: ${res.item.stageNote}.`);
          return;
        }
        // A worker stage's OK sends it back to the worker; nothing entered after it.
        const backToWorker = approve && res.item.history.at(-1)?.kind === 'approved';
        await settle(approve ? (backToWorker ? `Approved by ${caller.name}: “${res.item.title}” goes back to the worker to go ahead.` : `Approved by ${caller.name}: “${res.item.title}” moves on.`) : `Stopped by ${caller.name}: “${res.item.title}”.`);
        return;
      }
      case PROC_FILL_ACTION: {
        const procs = this.deps.processes?.();
        const bot = this.deps.botToken();
        if (!procs || !bot || !p.trigger_id || !channel || !ts) return;
        const { itemId, stageId } = readDecisionValue(action.value);
        const stage = stageId ? procs.stageOf(itemId, stageId) : undefined;
        if (!stage) {
          await settle('It has moved on since.');
          return;
        }
        await openView(bot, p.trigger_id, fillView(this.processItemTitle(itemId), stage, { itemId, stageId: stage.id, channel, ts }), this.deps.fetchImpl);
        return;
      }
      case PROC_SENDBACK_ACTION: {
        const procs = this.deps.processes?.();
        const bot = this.deps.botToken();
        if (!procs || !bot || !p.trigger_id || !channel || !ts) return;
        const { itemId, stageId } = readDecisionValue(action.value);
        const meta: SendBackMeta = { itemId, ...(stageId ? { stageId } : {}), channel, ts };
        await openView(bot, p.trigger_id, sendBackView(this.processItemTitle(itemId), meta), this.deps.fetchImpl);
        return;
      }
      case TOOLREQ_GIVE_ACTION:
      case TOOLREQ_DECLINE_ACTION: {
        // Its DMs are settled by notifyToolRequestDecided, every admin's.
        const res = org.decideToolRequest(caller, action.value, action.action_id === TOOLREQ_GIVE_ACTION);
        if (!res.ok && channel && threadTs) await this.reply(channel, threadTs, res.error);
        return;
      }
      case JOB_USE_ACTION:
      case JOB_KEEP_ACTION: {
        const draft = this.jobDrafts.get(action.value);
        if (!draft) return settle('That rewrite has gone (the server restarted). Ask again with /worker <name> edit.');
        if (draft.by !== p.user.id) return;
        this.jobDrafts.delete(action.value);
        if (action.action_id === JOB_KEEP_ACTION) return settle(`Kept ${draft.name}'s job as it was.`);
        const res = org.update(caller, draft.workerId, { jobDescription: draft.job });
        if (!res.ok) {
          this.jobDrafts.set(action.value, draft);
          if (channel && threadTs) await this.reply(channel, threadTs, `That didn't save: ${res.error}`);
          return;
        }
        return settle(`Saved ${draft.name}'s new job. It applies from its next run.`);
      }
      case BUDGET_RAISE_ACTION: {
        const [workerId, amount] = action.value.split(':');
        const res = org.update(caller, workerId, { budgetUSDPerMonth: Number(amount) });
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle(`${caller.name} raised ${res.worker.name}'s budget to $${Number(amount)} a month.`);
        return;
      }
      case PROPOSALS_APPROVE_ACTION:
      case PROPOSALS_SKIP_ACTION: {
        const approve = action.action_id === PROPOSALS_APPROVE_ACTION;
        const batch = org.proposals(caller).find((b) => b.batchId === action.value);
        if (!batch) {
          await settle('Already decided.');
          return;
        }
        const res = await org.decideProposal(caller, action.value, approve ? { approve: 'all' } : { approve: [], skip: batch.items.map((i) => i.candidateId) });
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        if (!approve) this.skippedBy.set(action.value, caller.name);
        await settle(approve ? `${caller.name} approved it: ${res.queued} started.` : `${caller.name} skipped it.`);
        return;
      }
      case LINK_CONFIRM_ACTION:
      case LINK_DECLINE_ACTION: {
        const access = this.deps.access;
        if (!access) return;
        if (action.action_id === LINK_DECLINE_ACTION) {
          access.linkSlackDecline(p.user.id, action.value);
          await settle('Not linked. Nothing changed.');
          return;
        }
        const bot = this.deps.botToken();
        const slackName = bot ? await userName(bot, p.user.id, this.deps.fetchImpl) : null;
        const res = access.linkSlackConfirm(p.user.id, action.value, slackName ?? undefined);
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle(
          `Linked. The console sign-in "${res.was}" is you now${res.workers ? `, and the ${res.workers === 1 ? 'worker' : `${res.workers} workers`} it manages will message you here` : ''}. Reload the console to see it.`,
        );
        return;
      }
      case JOIN_LETIN_ACTION:
      case JOIN_DECLINE_ACTION: {
        const access = this.deps.access;
        if (!access) return;
        const approve = action.action_id === JOIN_LETIN_ACTION;
        const base = access.baseUrl();
        if (approve && !base) {
          if (channel && threadTs) await this.reply(channel, threadTs, 'I don’t know this org’s address to build their link. Set publicUrl in org.json, or let them in from the console’s People page.');
          return;
        }
        const res = await access.decideRequest(caller, action.value, approve, base ?? '');
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle(approve ? `Let in by ${caller.name}. They have their link.` : `Turned down by ${caller.name}.`);
        return;
      }
      case HIRE_CANCEL_ACTION: {
        const res = org.cancelHire(caller, action.value);
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle('Hire cancelled.');
        return;
      }
      case HIRE_CONFIRM_ACTION: {
        const res = org.confirmHire(caller, action.value);
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle(
          res.hired
            ? `Hired ${res.hired.name}. You are its manager; it starts on probation.`
            : `Sent for approval — ${(res.hire.reasons ?? []).join(' ')}`,
        );
        return;
      }
      case HIRE_ASK_TOOLS_ACTION: {
        const res = org.askForTools(caller, action.value);
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        const bot = this.deps.botToken();
        if (bot && channel && ts) await updateMessage(bot, { channel, ts, text: `Ready to hire ${res.hire.contract!.name}`, blocks: [...this.alreadyDoes(res.hire), ...this.offerBlocks(res.hire)] }, this.deps.fetchImpl);
        if (channel && threadTs) {
          const names = (res.hire.contract?.wantedTools ?? []).map((t) => t.name).join(', ');
          await this.reply(channel, threadTs, `Asked ${res.asked.map((a) => `<@${a}>`).join(', ')} to set up ${escapeMrkdwn(names)}.`);
        }
        return;
      }
      case TEAM_ACCEPT_ACTION: {
        const res = org.decideTeamTask(caller, action.value, { kind: 'accept' });
        // The button goes once it has done its job, or once there's nothing
        // left for it to do (accepted already, here or in the console): the
        // message is the same one in the thread and in the conversation, so
        // both lose it.
        const settledAlready = !res.ok && /no pack waiting/i.test(res.error);
        const bot = this.deps.botToken();
        if ((res.ok || settledAlready) && bot && channel && ts) {
          const was = ((payload as { message?: { blocks?: Array<{ type?: string }> } }).message?.blocks ?? []).filter((x) => x.type !== 'actions');
          const note = res.ok ? `:white_check_mark: Accepted by <@${p.user!.id}>.` : 'Already accepted.';
          await updateMessage(bot, { channel, ts, text: note, blocks: [...was, context(note)] }, this.deps.fetchImpl);
        }
        if (!res.ok && !settledAlready && channel && threadTs) await this.reply(channel, threadTs, res.error);
        return;
      }
      case TEAM_RETRY_ACTION: {
        const res = org.decideTeamTask(caller, action.value, { kind: 'retry' });
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle('Trying again, as a new task that knows what went wrong.');
        return;
      }
      case TEAM_PIECE_APPROVE_ACTION:
      case TEAM_PIECE_RETRY_ACTION: {
        const [taskId, id] = action.value.split(':');
        const res = action.action_id === TEAM_PIECE_APPROVE_ACTION ? org.decideRun(caller, id, true) : org.decideTeamTask(caller, taskId, { kind: 'retryPiece', workerId: id });
        if (!res.ok && channel && threadTs) await this.reply(channel, threadTs, res.error);
        // The card redraws itself from the task's next update.
        return;
      }
      case HIRE_EDIT_ACTION: {
        const hire = org.listHires(caller).find((x) => x.hireId === action.value);
        const bot = this.deps.botToken();
        if (!hire?.contract || !bot || !p.trigger_id || !channel || !ts) return;
        const tools = org.tools(caller);
        const bosses = org.listWorkers(caller).filter((w) => w.youManage).map((w) => ({ id: w.id, name: w.name }));
        const opened = await openView(bot, p.trigger_id, hireEditView(hire, { id: hire.hireId, channel, ts }, {
          tools: tools.ok ? tools.tools.map((t) => t.name) : [],
          places: this.deps.places?.() ?? [],
          bosses,
        }), this.deps.fetchImpl);
        if (!opened.ok && threadTs) await this.reply(channel, threadTs, 'The form didn’t open. Try again, or change it on the worker’s page in the console once it’s hired.');
        return;
      }
      case TEAM_EDIT_ACTION: {
        const draft = this.teamDrafts.get(action.value);
        const bot = this.deps.botToken();
        if (!bot || !p.trigger_id || !channel || !ts) return;
        if (!draft || draft.by !== p.user.id) {
          await settle(draft ? 'Only whoever asked for this team can change it.' : 'This suggestion has expired. Ask again with `/team new …`.');
          return;
        }
        await openView(bot, p.trigger_id, teamEditView(draft, { id: action.value, channel, ts }), this.deps.fetchImpl);
        return;
      }
      case WATCH_DM_ACTION:
      case WATCH_CHANNEL_ACTION:
      case WATCH_DROP_ACTION: {
        const d = this.watchDrafts.get(action.value);
        // Only whoever asked for it makes it.
        if (!d || d.by !== p.user.id) {
          await settle(d ? 'Only whoever asked for this watch can make it.' : 'This watch has expired. Ask again with `/worker <name> watch …`.');
          return;
        }
        if (action.action_id === WATCH_DROP_ACTION) {
          this.watchDrafts.delete(action.value);
          await settle('Dropped. No trigger was made.');
          return;
        }
        const toChannel = action.action_id === WATCH_CHANNEL_ACTION && !!d.channel;
        const name = clip(d.draft.name || d.wish, 120);
        const res = org.createTrigger(caller, d.workerId, {
          name,
          kind: 'watch',
          instructions: WATCH_ALERT_INSTRUCTIONS,
          deliver: toChannel ? [{ kind: 'slack', channel: d.channel! }] : [{ kind: 'dm', slackUserId: p.user.id }],
          maxPerDay: WATCH_MAX_PER_DAY,
          watch: { server: d.draft.server, tool: d.draft.tool, args: d.draft.args, everyMinutes: WATCH_EVERY_MINUTES },
        });
        if (!res.ok) {
          await settle(`Couldn't make it: ${res.error}`);
          return;
        }
        this.watchDrafts.delete(action.value);
        await settle(`Made it. ${d.workerName} checks for “${name}” every ${WATCH_EVERY_MINUTES} minutes and ${toChannel ? 'posts each new one in that channel (invite overgo there if it isn’t in it yet)' : 'DMs you each new one'}. Pause or change it on its Triggers tab.`);
        return;
      }
      case TEAM_MAKE_ACTION:
      case TEAM_DROP_ACTION: {
        const draft = this.teamDrafts.get(action.value);
        // Only whoever asked for it decides it.
        if (!draft || draft.by !== p.user.id) {
          await settle(draft ? 'Only whoever asked for this team can make it.' : 'This suggestion has expired. Ask again with `/team new …`.');
          return;
        }
        if (action.action_id === TEAM_DROP_ACTION) {
          this.teamDrafts.delete(action.value);
          await settle('Dropped. Nothing was made.');
          return;
        }
        if (draft.hires.length) await settle(`Hiring ${draft.hires.length === 1 ? 'the new member' : `${draft.hires.length} new members`}, then making ${draft.name}…`);
        const res = await org.makeTeamWithHires(caller, {
          name: draft.name,
          purpose: draft.purpose,
          budgetUSDPerTask: draft.budgetUSDPerTask,
          checkpoints: draft.checkpoints,
          members: draft.members.map((m) => ({ workerId: m.workerId, role: m.role })),
          hires: draft.hires,
          ...(draft.hires.length ? { hireVisibility: draft.hireVisibility } : {}),
        });
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        this.teamDrafts.delete(action.value);
        const on = [...draft.members.map((m) => m.name), ...res.hired.map((m) => `${m.name} (new)`)];
        const after = [
          ...res.waiting.map((m) => `${m.name} is waiting on an approver and joins once approved.`),
          ...res.failed.map((f) => `Couldn't hire for "${f.role}": ${f.error}`),
        ].join(' ');
        await settle(`${res.team.name} is made: ${on.join(', ')}.${after ? ` ${after}` : ''} Give it work with \`/team ${res.team.name}: …\` or \`@overgo ${res.team.name}, …\`.`);
        return;
      }
      case TEAM_APPROVE_ACTION:
      case TEAM_CONTINUE_ACTION:
      case TEAM_CANCEL_ACTION: {
        const kind = action.action_id === TEAM_APPROVE_ACTION ? 'approve' : action.action_id === TEAM_CONTINUE_ACTION ? 'continue' : 'cancel';
        const res = org.decideTeamTask(caller, action.value, { kind });
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        const next = (res as { queued?: boolean }).queued;
        await settle(kind === 'approve' ? (next ? 'Plan approved. It goes next, when the team finishes the task it’s on.' : 'Plan approved — the team is on it.') : kind === 'continue' ? (next ? 'OK. It carries on when the team finishes the task it’s on.' : 'Carrying on.') : 'Task cancelled.');
        return;
      }
      case HIRE_APPROVE_ACTION:
      case HIRE_REJECT_ACTION: {
        const approve = action.action_id === HIRE_APPROVE_ACTION;
        const res = org.decideHire(caller, action.value, approve);
        if (!res.ok) {
          if (channel && threadTs) await this.reply(channel, threadTs, res.error);
          return;
        }
        await settle(approve ? `Approved by ${caller.name}${res.hired ? ` — ${res.hired.name} is hired.` : '.'}` : `Turned down by ${caller.name}.`);
        return;
      }
    }
  }

  // ---- TEAM TASKS -------------------------------------------------------

  /// Fed every engine event; acts on team task changes. The person who asked
  /// for a task hears about it when it needs them, and when it is done.
  onEvent(event: MainToRendererEvent): void {
    if (event.type === 'teamTaskUpdate') void this.onTeamTask(event.task);
    else if (event.type === 'orchestrationUpdate') void this.onBatch(event.orchestration);
  }

  /// Batches already put in front of a manager, so progress updates on the
  /// same batch do not DM again.
  private toldBatches = new Set<string>();
  /// The card each batch was proposed on, to say so when it's decided
  /// somewhere else (the console, another tap) and not leave stale buttons.
  /// Every approver's card for a batch, so whoever decides, all of them say so.
  private batchCards = new Map<string, Array<{ channel: string; ts: string }>>();
  /// Who skipped a batch from Slack: the batch itself only keeps who approved.
  private skippedBy = new Map<string, string>();
  /// How long to wait for an errand's ask to be linked to its batch, so the
  /// card goes to the thread it was asked in.
  threadWaitMs = 1500;

  /// Finished shifts whose manager has been told.
  private toldFinished = new Set<string>();

  /// A scheduled shift finished: what it did goes to its manager, with the
  /// answer and the files it wrote, the way an ask made in Slack is answered
  /// in its thread. Only shifts: an errand asked in Slack is answered where
  /// it was asked, one asked in the console follows its asker
  /// (`askAnswered`), and a team piece reports to its team.
  private async onShiftDone(o: Orchestration): Promise<void> {
    if (o.origin?.kind !== 'worker' || this.toldFinished.has(o.id)) return;
    const p = this.deps.org.errandProgress?.(o.id);
    // Still going, or nothing ran: proposals turned down, or none made.
    if (!p?.done || !p.items.some((i) => i.status === 'done' || i.status === 'failed')) return;
    const ended = Math.max(0, ...o.items.map((i) => i.finishedAt ?? 0));
    if (ended && (this.deps.now ?? Date.now)() - ended > SHIFT_DM_WINDOW_MS) return;
    const to = this.deps.org.managerSlackId(o.origin.workerId);
    const bot = this.deps.botToken();
    if (!to || !bot) return;
    this.toldFinished.add(o.id);
    const name = o.origin.workerName;
    const sharedAs = this.asOf(o.origin.workerId, name);
    const head = await this.dm(to, finishedText(name, p, this.deps.libraryUrl?.() ?? null).replace(/\*/g, ''), {
      blocks: [section(clip(finishedText(escapeMrkdwn(name), { ...p, items: p.items.map((i) => ({ ...i, title: escapeMrkdwn(i.title) })) }, this.deps.libraryUrl?.() ?? null), 2900)), context('From its scheduled run.')],
      as: this.asOf(o.origin.workerId, name),
    });
    if (!head) return;
    this.deps.adoptThread?.(head.channel, head.ts, { id: o.origin.workerId, name });
    await deliverResults(
      {
        post: (channel, text, threadTs) => postMessage(bot, { channel, text, threadTs }, this.deps.fetchImpl),
        upload: async (channel, threadTs, filename, bytes) => {
          const res = await uploadFile(bot, { channel, threadTs, filename, bytes, as: sharedAs }, this.deps.fetchImpl);
          if (!res.ok) this.deps.log('warn', `Could not attach ${filename} to ${name}'s shift DM: ${res.error}`);
          return res.ok;
        },
        readFile: (path, max) => this.deps.readFile?.(path, max) ?? null,
      },
      head.channel,
      head.ts,
      name,
      p,
    );
  }

  /// A worker on probation proposed work at a scheduled run: ask its manager.
  private async onBatch(o: Orchestration): Promise<void> {
    if (o.origin?.kind === 'worker' && o.origin.task === 'shift') void this.onShiftDone(o);
    if (o.origin?.kind !== 'worker') return;
    const items = o.items.filter((i) => i.status === 'proposed');
    // Decided somewhere else: the card says so, rather than waiting for a tap
    // to find out.
    const asked = this.batchCards.get(o.id);
    if (asked && !items.length) {
      this.batchCards.delete(o.id);
      const started = o.items.filter((i) => i.status !== 'cancelled' && i.status !== 'proposed').length;
      const bot = this.deps.botToken();
      const skipper = this.skippedBy.get(o.id);
      this.skippedBy.delete(o.id);
      const text = started
        ? `${o.approvedBy ? `${o.approvedBy} approved it` : 'Approved'}: ${started === 1 ? 'one thing' : `${started} things`} started.`
        : skipper ? `${skipper} skipped it.` : 'Skipped.';
      if (bot) for (const card of asked) await updateMessage(bot, { channel: card.channel, ts: card.ts, text, blocks: [section(escapeMrkdwn(text))] }, this.deps.fetchImpl);
      return;
    }
    if (this.toldBatches.has(o.id) || !items.length) return;
    // Its manager, and everyone else it lets approve: the first to decide settles it.
    const manager = this.deps.org.managerSlackId(o.origin.workerId);
    const askees = this.deps.org.approverSlackIds?.(o.origin.workerId) ?? (manager ? [manager] : []);
    if (!askees.length || !this.deps.botToken()) return;
    this.toldBatches.add(o.id);
    const name = o.origin.workerName;
    const lines = items.slice(0, 8).map((i) => `• ${escapeMrkdwn(clip(i.candidate.title, 140))}`).join('\n');
    // Asked for in a Slack thread by the person who approves it: asked there.
    // An errand's batch can be announced before its ask is linked to it, so
    // look again after a moment.
    let thread = this.deps.org.slackThreadFor?.({ orchestrationId: o.id }) ?? null;
    if (!thread && o.origin.task === 'errand' && this.deps.org.slackThreadFor && this.threadWaitMs > 0) {
      await new Promise((r) => setTimeout(r, this.threadWaitMs));
      thread = this.deps.org.slackThreadFor({ orchestrationId: o.id });
    }
    const others = askees.length > 1;
    const cards: Array<{ channel: string; ts: string }> = [];
    for (const to of askees) {
    const posted = await this.dm(to, `${name} proposes ${items.length} thing${items.length === 1 ? '' : 's'} to do`, {
      as: this.asOf(o.origin.workerId, name),
      ...(thread && thread.slackUserId === to ? { inThread: { channel: thread.channel, threadTs: thread.threadTs } } : {}),
      blocks: [
        section(`*${escapeMrkdwn(name)}* proposes ${items.length === 1 ? 'one thing' : `${items.length} things`} from its ${o.origin.task === 'errand' ? 'errand' : 'scheduled run'}:\n${lines}${items.length > 8 ? `\n…and ${items.length - 8} more` : ''}`),
        {
          type: 'actions',
          elements: [
            button(items.length === 1 ? 'Approve' : 'Approve all', PROPOSALS_APPROVE_ACTION, o.id, 'primary'),
            button('Skip', PROPOSALS_SKIP_ACTION, o.id),
          ],
        },
        context(`${others ? `You're one of ${askees.length} who can approve this; the first to decide settles it. ` : ''}Pick item by item on the console’s Today page. Trusted workers start their own runs without asking.`),
      ],
    });
    if (posted) cards.push(posted);
    }
    if (!cards.length) this.toldBatches.delete(o.id);
    else this.batchCards.set(o.id, cards);
  }

  private async onTeamTask(task: TeamTask): Promise<void> {
    // Whoever asked; an admin when they aren't in Slack, as for approvals.
    const to = task.requestedBy?.slackUserId ?? this.deps.policy().admins[0];
    if (!to || !this.deps.botToken()) return;
    void this.teamCardFor(task, to);
    this.piecesToThread(task, to);
    this.roomToThread(task, to);
    const state =
      task.status === 'waiting' ? `waiting:${task.waiting?.reason}:${task.stageIndex}` : `${task.status}:${task.stageIndex}`;
    const previous = this.toldTeam.get(task.id);
    if (previous === state) return;
    // Claimed before the post, which awaits: a burst of updates for one
    // state must not each send the DM.
    this.toldTeam.set(task.id, state);
    // What was said is remembered only while the app runs: after a restart, a
    // task that finished long ago and changed since (a question in its room)
    // is not news, and its "finished" DM is not sent again.
    if (previous === undefined && task.status === 'done' && task.finishedAt && (this.deps.now ?? Date.now)() - task.finishedAt > SHIFT_DM_WINDOW_MS) return;
    const summary =
      task.pack && (task.status === 'review' || task.status === 'done')
        ? ((await this.deps.plainPack?.(task).catch((err: unknown) => {
            this.deps.log('warn', `Could not say ${task.teamName}'s pack plainly: ${String(err)}`);
            return null;
          })) ?? task.pack.summary)
        : '';
    const title = escapeMrkdwn(task.title ?? clip(task.brief, 80));
    const team = escapeMrkdwn(task.teamName);
    const short = shortfall(task);
    const shortLine = short ? `\n*${short.label}.* ${escapeMrkdwn(short.why)}` : '';
    // In a channel, nothing tells them it's their turn but their name.
    const you = task.slackThread ? `<@${to}> ` : '';
    let posted: { channel: string; ts: string } | null = null;
    if (task.status === 'questions' && task.questions?.length) {
      posted = await this.teamPost(task, to, `${task.teamName} has questions about "${task.title ?? task.brief}"`, {
        as: this.asOf(task.teamId, task.teamName),
        blocks: [
          section(`*${team}* has a few questions before it plans _${title}_`),
          section(task.questions.map((q, i) => `${i + 1}. ${escapeMrkdwn(q)}`).join('\n')),
          context(`${task.slackThread ? 'Anyone here can answer: reply' : 'Reply'} in this thread. Number your answers to match, or write one answer for all of them.`),
        ],
      });
      if (posted) {
        // In a channel thread, replies carry the thread's first message.
        const root = posted.channel === task.slackThread?.channel ? task.slackThread.threadTs : posted.ts;
        this.teamThreads.set(`${posted.channel}:${root}`, task.id);
        this.keepTeamThreads();
      }
    } else if (task.status === 'proposed') {
      const stages = task.stages.map((s, i) => `${i + 1}. ${escapeMrkdwn(s.title)}`).join('\n');
      posted = await this.teamPost(task, to, `${task.teamName}'s plan for "${task.title ?? task.brief}" is ready`, {
        as: this.asOf(task.teamId, task.teamName),
        blocks: [
          section(`${you}*${team}* has a plan for _${title}_${task.planNote ? `\n${quote(clip(task.planNote, 1200))}` : ''}`),
          ...(stages ? [section(stages)] : []),
          context(`Budget: up to $${task.budgetUSD} for this task.${task.slackThread ? ' Only the person who asked, or an admin, can approve it.' : ''}`),
          {
            type: 'actions',
            elements: [button('Approve the plan', TEAM_APPROVE_ACTION, task.id, 'primary'), button('Cancel', TEAM_CANCEL_ACTION, task.id)],
          },
        ],
      });
    } else if (task.selfStarted && previous === 'planning:0' && (task.status === 'running' || task.status === 'queued')) {
      // Nobody was asked, so say what it's about to do, once, as it starts.
      const stages = task.stages.map((s, i) => `${i + 1}. ${escapeMrkdwn(s.title)}`).join('\n');
      const verb = task.status === 'queued' ? 'has planned' : 'is starting';
      posted = await this.teamPost(task, to, `${task.teamName} ${verb} "${task.title ?? task.brief}"`, {
        as: this.asOf(task.teamId, task.teamName),
        blocks: [
          section(`*${team}* ${verb} _${title}_${task.planNote ? `\n${quote(clip(task.planNote, 1200))}` : ''}`),
          ...(stages ? [section(stages)] : []),
          context(`${task.status === 'queued' ? 'Starts when the team finishes the task it’s on. ' : ''}Budget: up to $${task.budgetUSD} for this task. This team starts without plan approval.`),
          { type: 'actions', elements: [button('Cancel the task', TEAM_CANCEL_ACTION, task.id, 'danger')] },
        ],
      });
    } else if (task.status === 'waiting' && task.waiting && task.waiting.reason !== 'away') {
      posted = await this.teamPost(task, to, `${task.teamName} is waiting on you`, {
        as: this.asOf(task.teamId, task.teamName),
        ...(this.cardOf(task.id) ? { threadTs: this.cardOf(task.id)!.ts } : {}),
        blocks: [
          section(`${you}*${team}* stopped on _${title}_\n${escapeMrkdwn(clip(task.waiting.message, 1200))}`),
          {
            type: 'actions',
            elements: [button('Carry on', TEAM_CONTINUE_ACTION, task.id, 'primary'), button('Cancel the task', TEAM_CANCEL_ACTION, task.id, 'danger')],
          },
        ],
      });
    } else if (task.status === 'review' && task.pack) {
      // An edited card notifies nobody: the moment it needs you is a message
      // of its own, in the card's thread and shown in the conversation too.
      const card = this.cardOf(task.id);
      posted = await this.teamPost(task, to, `${task.teamName}'s pack for "${task.title ?? task.brief}" ${short ? 'fell short' : 'is ready for your review'}`, {
        as: this.asOf(task.teamId, task.teamName),
        ...(card ? { threadTs: card.ts, broadcast: true } : {}),
        blocks: [
          section(`${you}*${team}* ${short ? `didn’t get all the way with _${title}_.${shortLine}` : `finished _${title}_ and is holding it for your review.`}\n${slackMarkup(clip(summary, 1500))}`),
          { type: 'actions', elements: short ? [button('Try again', TEAM_RETRY_ACTION, task.id, 'primary'), button('Accept anyway', TEAM_ACCEPT_ACTION, task.id)] : [button('Accept', TEAM_ACCEPT_ACTION, task.id, 'primary')] },
          context(`The report is attached in this thread${task.pack.files.length ? ` (${escapeMrkdwn(task.pack.files.map((f) => f.split('/').pop()).join(', '))})` : ''}. To ask for changes, open the task in the console.`),
        ],
      });
    } else if (task.status === 'done' && task.pack) {
      posted = await this.teamPost(task, to, `${task.teamName} ${short ? 'fell short on' : 'finished'} "${task.title ?? task.brief}"`, {
        as: this.asOf(task.teamId, task.teamName),
        ...(this.cardOf(task.id) ? { threadTs: this.cardOf(task.id)!.ts } : {}),
        blocks: [
          section(`*${team}* ${short ? `didn’t get all the way with _${title}_.${shortLine}` : `finished _${title}_`}`),
          section(slackMarkup(clip(summary, 2500))),
          ...(short && !task.continuedAs ? [{ type: 'actions', elements: [button('Try again', TEAM_RETRY_ACTION, task.id, 'primary')] }] : []),
          context(`Spent $${task.spentUSD.toFixed(2)}. Files: ${escapeMrkdwn(task.pack.files.join(', ') || 'none')}.`),
        ],
      });
    } else {
      // Progress the requester does not need to act on: remembered, unsaid.
      return;
    }
    if (!posted) {
      if (previous === undefined) this.toldTeam.delete(task.id);
      else this.toldTeam.set(task.id, previous);
    }
  }

  // ---- TEAM CARDS ---------------------------------------------------------

  private cards: Record<string, TeamCardRef> | null = null;
  private cardTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cardLatest = new Map<string, TeamTask>();
  private cardBusy = new Set<string>();

  private cardOf(taskId: string): TeamCardRef | undefined {
    if (!this.cards) this.cards = this.deps.teamCards?.load() ?? {};
    return this.cards[taskId];
  }

  private saveCards(): void {
    if (!this.cards) return;
    // A month of cards is plenty; older tasks are not coming back.
    const cutoff = (this.deps.now ?? Date.now)() - 30 * 24 * 3_600_000;
    for (const [id, c] of Object.entries(this.cards)) if (c.at < cutoff) delete this.cards[id];
    this.deps.teamCards?.save(this.cards);
  }

  /// The live card for a team task once it is under way: posted the first
  /// time, edited after (no more often than CARD_EVERY_MS), and a line in its
  /// thread for each stage that ends. Planning and the plan itself are DMs of
  /// their own (`onTeamTask`); the card starts when there is work to show.
  private async teamCardFor(task: TeamTask, to: string): Promise<void> {
    if (!['running', 'waiting', 'review', 'done', 'failed', 'cancelled'].includes(task.status) || !task.stages.length) return;
    if (!this.deps.botToken()) return;
    this.cardLatest.set(task.id, task);
    const card = this.cardOf(task.id);
    if (card?.done) return;
    const now = (this.deps.now ?? Date.now)();
    if (card && now - card.at < CARD_EVERY_MS && !['done', 'failed', 'review'].includes(task.status)) {
      if (!this.cardTimers.has(task.id)) {
        this.cardTimers.set(task.id, setTimeout(() => {
          this.cardTimers.delete(task.id);
          const latest = this.cardLatest.get(task.id);
          if (latest) void this.teamCardFor(latest, to);
        }, CARD_EVERY_MS - (now - card.at)));
      }
      return;
    }
    if (this.cardBusy.has(task.id)) {
      // Drawn again when the edit in flight finishes.
      return;
    }
    this.cardBusy.add(task.id);
    try {
      const bot = this.deps.botToken();
      if (!bot) return;
      // In a channel, a run's raw last step (a command, a ticket) isn't for
      // everyone there: the members say what they did as each piece ends.
      const look = (id: string): PieceLook | null => {
        const seen = this.deps.pieceLook!(id);
        return seen && task.slackThread ? (seen.reaches ? { reaches: seen.reaches } : {}) : seen;
      };
      const drawn = teamCard(task, { now, consoleUrl: this.deps.libraryUrl?.() ?? null, ...(this.deps.pieceLook ? { look } : {}) });
      const ended = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled';
      if (!card) {
        const posted = await this.teamPost(task, to, drawn.text, { blocks: drawn.blocks, as: this.asOf(task.teamId, task.teamName) });
        if (!posted) return;
        this.cards![task.id] = { channel: posted.channel, ts: posted.ts, ...(posted.channel === task.slackThread?.channel ? { threadTs: task.slackThread.threadTs } : {}), told: stagesDone(task), at: now, ...(ended ? { done: true } : {}) };
        this.saveCards();
        if ((task.status === 'done' || task.status === 'review') && task.pack) await this.attachPack(bot, this.cards![task.id], task);
        return;
      }
      await updateMessage(bot, { channel: card.channel, ts: card.ts, text: drawn.text, blocks: drawn.blocks }, this.deps.fetchImpl);
      // Each stage that has ended since, said in the thread.
      const finished = task.stages.map((s, i) => ({ s, i })).filter(({ s }) => s.status === 'done' || s.status === 'skipped' || s.status === 'failed');
      for (const { i } of finished.slice(card.told)) {
        await this.dm(to, stageNote(task, i), { as: this.asOf(task.teamId, task.teamName), inThread: { channel: card.channel, threadTs: card.threadTs ?? card.ts } });
      }
      Object.assign(card, { told: Math.max(card.told, finished.length), at: now, ...(ended ? { done: true } : {}) });
      this.saveCards();
      if ((task.status === 'done' || task.status === 'review') && task.pack) await this.attachPack(bot, card, task);
    } finally {
      this.cardBusy.delete(task.id);
      // An update that came in while this one was being drawn.
      const latest = this.cardLatest.get(task.id);
      if (latest && latest !== task && latest.updatedAt > task.updatedAt) void this.teamCardFor(latest, to);
    }
  }

  /// The finished pack's files, into the card's thread: the report itself
  /// rather than a list of names. Up to five, the kinds Slack shows.
  private async attachPack(bot: string, card: TeamCardRef, task: TeamTask): Promise<void> {
    // Once: held for review, then accepted, is the same pack.
    if (card.attached) return;
    card.attached = true;
    this.saveCards();
    let sent = 0;
    for (const name of task.pack?.files ?? []) {
      if (sent >= 5 || !/\.(md|markdown|txt|csv|json|html?|pdf|png|jpe?g|docx|pptx|xlsx)$/i.test(name)) continue;
      const bytes = this.deps.teamFile?.(task.id, name, 10_000_000);
      if (!bytes) continue;
      const res = await uploadFile(bot, { channel: card.channel, threadTs: card.threadTs ?? card.ts, filename: name.split('/').pop() ?? name, bytes, as: this.asOf(task.teamId, task.teamName) }, this.deps.fetchImpl);
      if (res.ok) sent++;
      else this.deps.log('warn', `Could not attach ${name} to ${task.teamName}'s card: ${res.error}`);
    }
  }

  /// After a start: each card still in motion drawn again from its task
  /// as it is now, so a restart while a task moved on doesn't leave a card
  /// stuck where it was.
  refreshTeamCards(tasks: TeamTask[]): void {
    for (const task of tasks) {
      const card = this.cardOf(task.id);
      if (!card || card.done) continue;
      const to = task.requestedBy?.slackUserId ?? this.deps.policy().admins[0];
      if (to) void this.teamCardFor({ ...task }, to);
    }
  }

  // ---- ACCESS -------------------------------------------------------------

  /// The invite DM: who asked, what they can do, and the one-time link.
  async dmInvite(invite: Invite, link: string, org: string): Promise<boolean> {
    if (!invite.slackUserId) return false;
    const can = ROLE_TEXT[invite.role];
    const posted = await this.dm(invite.slackUserId, `${invite.invitedBy.name} invited you to ${org}’s AI workers`, {
      blocks: [
        section(`*${escapeMrkdwn(invite.invitedBy.name)}* invited you to *${escapeMrkdwn(org)}*’s AI workers. You’ll be able to ${escapeMrkdwn(can)}${invite.allowanceUSD ? `, up to $${invite.allowanceUSD} a month` : ''}.`),
        {
          type: 'actions',
          elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Sign in' }, url: link, action_id: OPEN_LINK_ACTION, value: invite.id }],
        },
        context('The link signs you in once and works for a week. Already, here in Slack: `/worker`, `/team` and `/hire`.'),
      ],
    });
    return !!posted;
  }

  /// "Is this you?" for a console sign-in someone wants linked to this
  /// Slack account. Only this person's press links it.
  async dmLinkSlack(slackUserId: string, linkId: string, signedInAs: string, org: string): Promise<boolean> {
    const posted = await this.dm(slackUserId, `Is the console sign-in "${signedInAs}" you?`, {
      blocks: [
        section(`Someone signed in to *${escapeMrkdwn(org)}*’s console as *${escapeMrkdwn(signedInAs)}* says that’s you. If it is, link them: that sign-in becomes you, and the workers it manages will message you here.`),
        { type: 'actions', elements: [button('Yes, that’s me', LINK_CONFIRM_ACTION, linkId, 'primary'), button('No', LINK_DECLINE_ACTION, linkId)] },
        context('If you didn’t ask for this, press No. The request ends in 15 minutes either way.'),
      ],
    });
    return !!posted;
  }

  askAdmins(request: JoinRequest, admins: string[], org: string): void {
    for (const admin of admins) {
      void this.dm(admin, `${request.name} asked to join ${org}’s workers`, {
        blocks: [
          section(`<@${request.slackUserId}> (${escapeMrkdwn(request.name)}) asked to use *${escapeMrkdwn(org)}*’s workers.`),
          {
            type: 'actions',
            elements: [
              button('Let them in', JOIN_LETIN_ACTION, request.id, 'primary'),
              button('Decline', JOIN_DECLINE_ACTION, request.id),
            ],
          },
          context('They’ll be able to ask workers things. Make them a hirer from People in the console.'),
        ],
      });
    }
  }

  /// An engine notice an org should hear: a worker out of budget goes to its
  /// manager, the shared pool running dry to the admins. The rest stays in
  /// the log, where it always went.
  onNotice(notice: { title: string; body: string; workerId?: string; forAdmins?: boolean }): void {
    if (!this.deps.botToken()) return;
    const to = notice.workerId
      ? [this.deps.org.managerSlackId(notice.workerId)].filter((id): id is string => !!id)
      : notice.forAdmins
        ? this.deps.policy().admins
        : [];
    // Out of budget: offer a raise of half again, which the allowance rules
    // still check when it is pressed.
    const worker = notice.workerId ? this.deps.org.listWorkers({ name: 'overcli', admin: true }).find((w) => w.id === notice.workerId) : undefined;
    const raiseTo = worker ? Math.max(worker.budgetUSDPerMonth + 5, Math.ceil((worker.budgetUSDPerMonth * 1.5) / 5) * 5) : 0;
    for (const id of to) {
      void this.dm(id, notice.title, {
        blocks: [
          section(`*${escapeMrkdwn(notice.title)}*\n${escapeMrkdwn(clip(notice.body, 1500))}`),
          ...(worker ? [{ type: 'actions', elements: [button(`Raise to $${raiseTo} a month`, BUDGET_RAISE_ACTION, `${worker.id}:${raiseTo}`, 'primary')] }] : []),
          context(notice.workerId ? 'Or change its budget on its page in the console.' : 'Raise budgets or pause some workers from the console.'),
        ],
      });
    }
  }

  /// A question asked in the console came back after the asker had likely
  /// moved on: the answer follows them to Slack.
  /// So does one asked anywhere that a restart cut short and the server
  /// asked again: the thread or page that was waiting has gone.
  askAnswered(ask: AskRecord): void {
    if (!ask.slackUserId || !this.deps.botToken()) return;
    if (!ask.resumed && (ask.via !== 'console' || (ask.doneAt ?? 0) - ask.at < ASK_DM_AFTER_MS)) return;
    const head = ask.status === 'answered' ? `*${escapeMrkdwn(ask.workerName)}* answered _${escapeMrkdwn(clip(ask.text, 120))}_` : `*${escapeMrkdwn(ask.workerName)}* could not answer _${escapeMrkdwn(clip(ask.text, 120))}_`;
    void this.dm(ask.slackUserId, `${ask.workerName}: ${clip(ask.reply ?? ask.error ?? '', 2800)}`, {
      blocks: [section(head), section(slackMarkup(clip(ask.reply ?? ask.error ?? '', 2800))), ...(ask.launched ? [context(`Started ${ask.launched} piece(s) of work.`)] : [])],
    });
  }

  /// A plain notice to some people, e.g. a spend warning.
  tellPeople(ids: string[], title: string, body: string): void {
    if (!this.deps.botToken()) return;
    for (const id of ids) void this.dm(id, title, { blocks: [section(`*${escapeMrkdwn(title)}*\n${escapeMrkdwn(clip(body, 1500))}`)] });
  }

  tellRequester(slackUserId: string, text: string): void {
    void this.dm(slackUserId, text);
  }

  // ---- NOTIFICATIONS FROM THE SERVICE -----------------------------------

  /// Ask each approver about a hire over someone's allowance.
  notifyApprovers(hire: PendingHire, approvers: string[]): void {
    // From the summary, not the draft: a worker published from someone's
    // app has no draft, and the approver must still see what it costs.
    const c = this.deps.org.summarize(hire).contract;
    const who = hire.requestedBy.slackUserId ? `<@${hire.requestedBy.slackUserId}>` : escapeMrkdwn(hire.requestedBy.name);
    for (const approver of approvers) {
      void this.dm(approver, `${hire.requestedBy.name} wants to hire ${c?.name ?? 'a worker'}`, {
        blocks: [
          section(`*Hire approval* — ${who} wants to hire *${escapeMrkdwn(c?.name ?? 'a worker')}*`),
          ...(c ? [section(quote(clip(c.jobDescription, 1200)))] : []),
          context(`${dollars(c?.budgetUSDPerMonth ?? 0)}/month · ${escapeMrkdwn(c?.schedule ?? 'When asked')} · tools: ${escapeMrkdwn((c?.connectors ?? []).join(', ') || 'none')}`),
          section((hire.reasons ?? []).map((r) => `• ${escapeMrkdwn(r)}`).join('\n') || 'Needs an approver.'),
          {
            type: 'actions',
            elements: [
              button('Approve hire', HIRE_APPROVE_ACTION, hire.id, 'primary'),
              button('Turn down', HIRE_REJECT_ACTION, hire.id, 'danger'),
            ],
          },
        ],
      });
    }
  }

  /// Ask each admin to set up the tools a hire wants.
  notifyToolsWanted(hire: PendingHire, tools: WantedTool[], admins: string[]): void {
    const c = this.deps.org.summarize(hire).contract;
    const name = c?.name ?? 'a worker';
    const who = hire.requestedBy.slackUserId ? `<@${hire.requestedBy.slackUserId}>` : escapeMrkdwn(hire.requestedBy.name);
    const list = tools.map((t) => `• *${escapeMrkdwn(t.name)}*${t.why ? ` — ${escapeMrkdwn(t.why)}` : ''}${t.inCatalog ? ' _(in the tool catalog)_' : ''}`).join('\n');
    for (const admin of admins) {
      void this.dm(admin, `${hire.requestedBy.name} needs tools set up for ${name}`, {
        blocks: [
          section(`*Tool request* — ${who} is hiring *${escapeMrkdwn(name)}*, and the job needs tools this server doesn’t have:\n${list}`),
          ...(c ? [section(quote(clip(c.jobDescription, 800)))] : []),
          context(`Add them on Setup → Tools in the console, then give them to ${escapeMrkdwn(name)} (or clear them for every hire). Until then it works without them.`),
        ],
      });
    }
  }

  /// A manager asked for a tool: each admin gets it to give or decline.
  notifyToolRequest(r: ToolRequest, admins: string[]): void {
    const who = r.by.slackUserId ? `<@${r.by.slackUserId}>` : escapeMrkdwn(r.by.name);
    const installed = this.deps.org.toolInstalled?.(r.tool) ?? true;
    const blocks = [
      section(`*Tool request* — ${who} wants *${escapeMrkdwn(r.tool)}* for *${escapeMrkdwn(r.workerName)}*`),
      ...(r.why ? [section(quote(clip(r.why, 600)))] : []),
      ...(installed ? [] : [context(`${escapeMrkdwn(r.tool)} isn’t on this server yet. Add it under Setup → Tools in the console, then give it here.`)]),
      { type: 'actions', elements: [button('Give it', TOOLREQ_GIVE_ACTION, r.id, 'primary'), button('Decline', TOOLREQ_DECLINE_ACTION, r.id)] },
    ];
    for (const admin of admins) {
      void this.dm(admin, `${r.by.name} wants ${r.tool} for ${r.workerName}`, { blocks }).then((at) => {
        if (at) this.toolRequestCards.set(r.id, [...(this.toolRequestCards.get(r.id) ?? []), at]);
      });
    }
  }

  /// The Monday digest, or one on demand (`/overgo digest`). False: nothing
  /// to tell this person.
  async sendDigest(slackUserId: string): Promise<boolean> {
    const res = this.deps.org.weeklyDigest(this.caller(slackUserId));
    if (!res.ok || !res.digest) return false;
    const d = res.digest;
    const money = (n: number) => `$${n < 10 ? n.toFixed(2) : Math.round(n)}`;
    const lines = d.mine.map((w) => {
      const bits = [`${w.done} done`, w.failed ? `${w.failed} failed` : '', w.errands ? `${w.errands} asked` : '', money(w.costUSD), w.useful || w.notUseful ? `rated useful ${w.useful} of ${w.useful + w.notUseful}` : ''].filter(Boolean);
      return `• *${escapeMrkdwn(w.name)}*: ${bits.join(' · ')}`;
    });
    const blocks: unknown[] = [section(`*Your week with ${escapeMrkdwn(d.org)}’s workers*`)];
    if (lines.length) blocks.push(section(lines.join('\n')));
    if (d.waiting) blocks.push(section(`:hourglass_flowing_sand: *${d.waiting} waiting on you*${d.oldestWaitingAt ? `, the oldest since ${new Date(d.oldestWaitingAt).toLocaleDateString('en-US', { weekday: 'long' })}` : ''}. They're in your Inbox.`));
    const o = d.orgTotals;
    if (o) {
      blocks.push(section([
        `*The org this week*: ${o.workers} workers finished ${o.done} things${o.failed ? `, ${o.failed} failed` : ''}, for ${money(o.costUSD)}${o.costPerDone != null ? ` (${money(o.costPerDone)} each)` : ''}.`,
        o.useful || o.notUseful ? `Rated useful ${o.useful} of ${o.useful + o.notUseful} times.` : '',
        o.troubled.length ? `:warning: Failing tools: ${escapeMrkdwn(o.troubled.join(', '))}.` : '',
        o.toolRequests ? `${o.toolRequests} tool request${o.toolRequests === 1 ? '' : 's'} waiting.` : '',
      ].filter(Boolean).join('\n')));
    }
    blocks.push(context('Every Monday at 9. `/overgo digest` for this week so far, any time.'));
    return !!(await this.dm(slackUserId, `Your week with ${d.org}'s workers`, { blocks }));
  }

  /// A tool started failing: what, since when, who it holds up, what to do.
  notifyToolTrouble(t: ToolTrouble, admins: string[]): void {
    const what = t.kind === 'auth' ? 'can’t sign in' : t.kind === 'scope' ? `signs in, but its key is missing a permission (${t.count} calls refused)` : t.kind === 'gone' ? 'says its API is gone or retired' : `has failed ${t.count} times in a row`;
    const fix = t.kind === 'auth'
      ? 'Its key has likely expired or lost access. Replace it under Setup → Tools in the console.'
      : t.kind === 'scope'
        ? `Calls that need it are refused; the rest still work. ${t.missing?.length ? `Give the key ${t.missing.join(', ')}` : 'Give the key the permission named above'}, then save it under Setup → Tools.`
        : t.kind === 'gone'
        ? 'The vendor may have retired what it calls. Check for a newer version of the tool under Setup → Tools.'
        : 'Check it under Setup → Tools; Check now shows whether it connects.';
    const text = `${t.tool} ${what}`;
    for (const admin of admins) {
      void this.dm(admin, text, {
        blocks: [
          section(`:warning: *${escapeMrkdwn(t.tool)}* ${what}${t.workers.length ? `. Workers held up: ${escapeMrkdwn(t.workers.join(', '))}` : ''}.`),
          section(quote(clip(t.gist ?? t.lastError, 300))),
          context(`${fix} I'll stay quiet about it for a day, and clear it the moment a call works.`),
        ],
      });
    }
  }

  /// Decided: every admin's DM says so, and whoever asked hears.
  notifyToolRequestDecided(r: ToolRequest): void {
    const bot = this.deps.botToken();
    const outcome = r.status === 'given' ? `${r.decidedBy} gave ${r.tool} to ${r.workerName}.` : `${r.decidedBy} declined ${r.tool} for ${r.workerName}${r.note ? `: ${r.note}` : '.'}`;
    if (bot) {
      for (const at of this.toolRequestCards.get(r.id) ?? []) {
        void updateMessage(bot, { channel: at.channel, ts: at.ts, text: outcome, blocks: [section(`*Tool request* from ${escapeMrkdwn(r.by.name)}: ${escapeMrkdwn(outcome)}`)] }, this.deps.fetchImpl);
      }
    }
    this.toolRequestCards.delete(r.id);
    if (r.by.slackUserId) void this.dm(r.by.slackUserId, r.status === 'given' ? `${outcome} It can use it from its next run.` : outcome);
  }

  notifyDecided(hire: PendingHire, outcome: { approved: boolean; by: string; worker?: Worker; error?: string }): void {
    const to = hire.requestedBy.slackUserId;
    if (!to) return;
    const name = this.deps.org.summarize(hire).contract?.name ?? 'your hire';
    const text = outcome.error
      ? `${outcome.by} approved ${name}, but hiring failed: ${outcome.error}`
      : outcome.approved
        ? `${outcome.by} approved ${name} — hired. You are its manager.`
        : `${outcome.by} turned down ${name}.`;
    void this.dm(to, text);
  }
}

const HELP = [
  '`/worker` — the workers you can see',
  '`/worker list here` — post the workers anyone can ask into this channel, for everyone in it to see',
  '`/worker waiting` — questions, approvals and proposed work waiting on you',
  '`/worker <name>` — one worker',
  '`/worker <name> about`, `/team <name> about`, `/idea <name> about` — a card on what it is and how to use it, to share in a channel',
  '`/worker <name> <text>` — ask it to do something',
  '`/worker <name> pause` / `resume`',
  '`/worker <name> learn` — have it go through its tools and learn what its job needs',
  '`/overgo digest` — your week with your workers, so far',
  '`/worker <name> tools add <tool>: why` — give it a tool, or ask an admin for one',
  '`/worker <name> edit` — change its job (or say what should change), trust, schedule, budget, who can ask it',
  '`/worker <name> changes [ticket or words]` — what its run changed, with the diff',
  '`/worker <name> watch <what to catch>` — have it watch for new items (new P1 bugs, new leads) and tell you',
  '`/worker <name> track <ticket>` / `untrack <ticket>` — what its change watch follows',
  '`/hire <job description>` — hire a worker',
  '`/team` — the teams you can see, and what each is on',
  '`/team <name>: <task>` — give a team a task',
  '`/team new <what it’s for>` — make a team from your workers',
  '`/overgo join` — ask to join, or get a new sign-in link',
].join('\n');

function section(text: string) {
  return { type: 'section', text: { type: 'mrkdwn', text: clip(text, 2900) } };
}

/// Lines in as many sections as they take: one section holds 2,900
/// characters, and a list clipped there loses its last names without a word.
function sections(lines: string[], max = 2900) {
  const out: string[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (last !== undefined && last.length + 1 + line.length <= max) out[out.length - 1] = `${last}\n${line}`;
    else out.push(line);
  }
  return out.map(section);
}

function context(text: string) {
  return { type: 'context', elements: [{ type: 'mrkdwn', text: clip(text, 2900) }] };
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${escapeMrkdwn(line)}`)
    .join('\n');
}

function button(text: string, actionId: string, value: string, style?: 'primary' | 'danger') {
  return { type: 'button', text: { type: 'plain_text', text: clip(text, 70) }, action_id: actionId, value, ...(style ? { style } : {}) };
}

function workerFacts(w: WorkerSummary): string {
  return [
    w.manager ? `manager ${escapeMrkdwn(w.manager)}` : 'no manager',
    w.reportsTo ? `reports to ${escapeMrkdwn(w.reportsTo.name)}` : null,
    `${dollars(w.spentThisMonthUSD)} of ${dollars(w.budgetUSDPerMonth)}/mo`,
    w.waiting ? `*${w.waiting} waiting*` : null,
    w.enabled ? null : 'paused',
  ]
    .filter(Boolean)
    .join(' · ');
}

/// No one in particular: sees only what is open to the whole org.
const ANYONE: OrgCaller = { name: 'anyone', admin: false };

/// A worker as the channel sees it: what it does and who manages it.
function publicWorkerLine(w: WorkerSummary): string {
  return `• *${escapeMrkdwn(w.name)}* — ${escapeMrkdwn(clip(w.tagline, 120))}${w.manager ? ` _(managed by ${escapeMrkdwn(w.manager)})_` : ''}`;
}

function workerLine(w: WorkerSummary): string {
  return `• *${escapeMrkdwn(w.name)}* — ${escapeMrkdwn(clip(w.tagline, 80))}\n   ${workerFacts(w)}`;
}

function waitingLine(it: WaitingItem): string {
  const what = it.kind === 'question' ? escapeMrkdwn(clip(it.question ?? 'a question', 160)) : 'wants your approval for a step that reaches outside overgo';
  return `• *${escapeMrkdwn(it.workerName)}* (${escapeMrkdwn(clip(it.title, 60))}): ${what}`;
}
