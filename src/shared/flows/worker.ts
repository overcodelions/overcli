// A Worker is a standing persona hired against a job description, not a saved
// prompt. Where a Schedule replays one frozen prompt, a Worker plans each
// shift freshly from its job description plus its own journal (what it already
// proposed, what the user approved or rejected), under a trust level that
// bounds how much may launch unattended and a monthly budget that stops the
// meter. The engine lives in src/main/flows/workerEngine.ts; this module is
// the shared contract both main and renderer validate against.

import type { ToolScopes } from './toolScope';
import type { Backend, UUID } from '../types';
import type { FlowRun } from './schema';
import type { ScheduleTrigger } from './schedule';
import { SCHEDULE_AUTO_APPROVE_MAX, describeTrigger, parseTimeOfDay } from './schedule';
import { cronError, cronIntervalMinutes, parseCron } from './cron';
import { knownPortrait } from './avatars';

export type WorkerTrustLevel = 'probation' | 'trusted' | 'autonomous';
/// HISTORICAL ONLY. The desk used to make you classify each message as a
/// question ("Ask") or a request for work ("Create work") before you sent it,
/// which meant choosing before the conversation that decides the answer. The
/// worker's own triage already picks between answering and proposing, so the
/// toggle is gone and every desk message runs one contract. Batches written
/// while it existed still carry the field, and the desk still reads it back.
export type WorkerMessageIntent = 'chat' | 'work';

/// How fast a worker answers something you are waiting for.
///
/// `swift` is the same bargain the chat header's Swift mode strikes — the
/// visible answer is compact and independent tool work is batched, while the
/// reasoning behind it is untouched. It costs nothing in judgement and buys
/// back the minutes an errand spent narrating itself. `full` is the older
/// behaviour, for a worker whose answers you read as documents.
///
/// Applies to ERRANDS only, in both intents: an errand has somebody sitting in
/// front of it. A shift runs unattended at 8am, where a shorter answer buys
/// nobody anything, so shifts are always full.
export type WorkerPace = 'swift' | 'full';

/// Absent means swift — including for every worker hired before the field
/// existed. A standing worker answering a question is a conversation, and the
/// conversational default in the rest of the app is the fast one.
export function workerPace(w: Pick<Worker, 'pace'>): WorkerPace {
  return w.pace === 'full' ? 'full' : 'swift';
}

/// People (Slack ids), groups (`team:<name>`) and roles, as the org's Audience.
export interface WorkerAudience {
  people?: string[];
  groups?: string[];
  roles?: Array<'admin' | 'approver' | 'hirer'>;
}

export interface WorkerCaps {
  maxItemsPerShift: number;
  /// How many Slack conversations it answers at once (each its own thread
  /// and session). Absent: ANSWERS_AT_ONCE. Its desk, and a shift, are still
  /// one at a time.
  answersAtOnce?: number;
  /// Run straight through its flows' own checkpoints (a step's
  /// `pauseBefore`), as when its manager isn't there to look. An admin's
  /// call. Absent: it stops at them like anyone running the flow.
  skipCheckpoints?: boolean;
  /// Steps its manager said it may always run without asking, as
  /// `flowId/stepId`: a standing "yes" to the same approval every day.
  alwaysAllow?: string[];
  /// Use its role's tools in runs it starts on its own, as well as in runs a
  /// person approved. Its manager's call. Absent: only in approved runs.
  roleToolsAlways?: boolean;
  /// Don't look for trouble in its work by itself (OrgService.tuningWatchDue).
  tuningWatchOff?: boolean;
  /// Don't read its conversations for what it should have known
  /// (OrgService.lookBackDue). Its own switch: the watch for trouble can stay on.
  lookBackOff?: boolean;
  runIn: 'worktree' | 'cwd';
  /// Let worker-owned runs cross the runtime's push/message/service-update
  /// boundary without a per-step approval. Optional so workers persisted by
  /// older builds remain conservative: absent is always read as false.
  allowExternalActions?: boolean;
  /// Let this worker hand work sideways to a colleague as an errand. Off by
  /// default and off for every worker persisted before delegation existed:
  /// most workers have no business commissioning anyone, and the roster block
  /// this unlocks costs prompt budget in every planning turn that carries it.
  ///
  /// This is the "may commission" half. The "may be commissioned" half is not
  /// a flag at all — any enabled worker on the same project can receive one,
  /// because receiving an errand is a thing the user could already do to it by
  /// hand, and the receiver plans it through its own job description either
  /// way. See `canDelegate` for the trust half of the gate.
  canDelegate?: boolean;
  /// File this worker's finished deliverables into the project folder itself,
  /// not only into its private cabinet.
  ///
  /// Off for repos, and deliberately so: a repo has git, a review ceremony and
  /// a reader who knows where `userData` is, and unreviewed agent files in the
  /// tree are noise. An everyday project has none of that — the folder IS the
  /// app, so a document filed only under `worker-files/<uuid>/` is, to the
  /// person this was built for, output that does not exist.
  ///
  /// This does NOT loosen the run boundary. The run still writes only inside
  /// its disposable root (`buildWorkerRunBoundary`); Overcli copies the
  /// finished deliverable across once, at completion, and checkpoints the
  /// folder so the drop is as undoable as anything else that lands there.
  fileIntoProject?: boolean;
  /// Work on the team's open pull requests, not only its own: a
  /// `[continue-branch: …]` marker naming any branch with an open pull
  /// request in its place counts, so its fixes land on that pull request.
  /// An admin's call: it pushes onto branches other people opened.
  continueOpenPrs?: boolean;
  /// Its own pull requests (on branches its runs pushed) are watched for
  /// conflicts and broken builds, and it's woken to fix them, in every repo it
  /// works in. Off unless `true`: nobody is woken for work they didn't choose. Its manager's call: it
  /// only ever touches branches it pushed itself.
  keepOwnPrsMergeable?: boolean;
  /// May hand a task to its manager's overcli desktop (the server's
  /// ask_desktop): browser work with their sign-ins, design, local files.
  /// The manager's call; each task still waits for them to allow it.
  desktopHandOff?: boolean;
  /// Take work from anyone who may ask it as its manager's own: what they ask
  /// starts as the manager's ask would, under its trust, instead of waiting for
  /// the manager's OK. Who may ask is still its audience. An admin's call.
  anyoneMayStart?: boolean;
  /// Or only these people, groups (`team:<name>`) and roles: what they ask
  /// starts as its manager's would. The org's audience shape. An admin's call.
  startAudience?: WorkerAudience;
  /// Besides its manager, who may approve work others ask it for: anyone of
  /// these. Each is asked in Slack; the first to decide settles it. An admin's call.
  approvers?: WorkerAudience;
  /// Only the team's pull requests by these people (as the git host names
  /// them). Empty or absent: everyone's. Builds and conflicts.
  prAuthors?: string[];
  /// Review comments too, on pull requests by these people. Empty or absent: none.
  prCommentAuthors?: string[];
  /// A conflict on a pull request no person has pushed to or commented on for
  /// this many days waits for its next scheduled shift, instead of waking it.
  /// Absent: every conflict wakes it. Its manager's call.
  prQuietDays?: number;
}

export interface Worker {
  id: UUID;
  name: string;
  /// One line under the name: what this worker IS, in the roster's own words
  /// ("the overcli innovator", "watches CI and files the flakes"). A roster of
  /// six personas is a list of names you have to remember the meaning of, and
  /// the job description is far too long to sit in a sidebar row.
  ///
  /// Optional because every worker hired before this field existed has none —
  /// `workerTagline` derives a stand-in from the job description rather than
  /// leaving those rows blank. Not used for planning: this is a label for the
  /// human, and nothing in a shift prompt reads it.
  /// Names it went by before a rename, newest last. Asking for it by one
  /// still finds it, unless another worker has since taken that name.
  formerNames?: string[];
  tagline?: string;
  /// A few words shown beside its name on what it posts in Slack:
  /// "Vantage (Competitive analyst)". Absent: its tagline, cut short
  /// (`workerSlackTag`). Kept apart so the tagline can stay a full line.
  slackTag?: string;
  /// Two or three example errands, in the user's own voice, offered as
  /// one-click starters at the worker's desk.
  ///
  /// An empty composer is the reason people never learn a worker takes
  /// errands at all: the box asks you to invent the genre before you know
  /// there is one. A pair of concrete examples under the name teaches the
  /// whole feature at a glance, and the ones that read as YOURS ("it needs
  /// to be darker", "what is stuck?") teach it better than a generic prompt.
  ///
  /// Optional, like `tagline`, and for the same reason: every worker hired
  /// before this field existed has none, and `workerErrandStarters` falls
  /// back rather than leaving the desk bare. Never read by a shift prompt —
  /// this is copy for the human.
  errandStarters?: string[];
  /// Slack channels (IDs) where it answers "@overgo …" without being named:
  /// the channel is its, so the request is too. Several workers may share
  /// one; then the request goes to whichever of them fits.
  slackHomeChannels?: string[];
  jobDescription: string;
  projectPath: string;
  /// When the clock wakes this worker — or `null` for a worker with no
  /// clock at all.
  ///
  /// `null` is ON DEMAND: a desk rather than a shift rota. It works only when
  /// you ask it to, through an errand at its desk or an explicit "work a shift
  /// now", and the scheduler never touches it. That is a different fact from
  /// `enabled: false`, which this deliberately does not reuse: a paused worker
  /// is off the roster entirely — it holds no funds and its desk is shut — and
  /// an on-demand worker is a full employee that simply has no rota. Before
  /// this existed the only way to stop the shifts was to pause, which also
  /// took the desk away, so "help me break down an epic" had nowhere to sit.
  ///
  /// Never `undefined`: an absent cadence is a malformed record, not a desk.
  /// See `coerceCadence`, which only reads an EXPLICIT null as on demand.
  cadence: ScheduleTrigger | null;
  trust: WorkerTrustLevel;
  caps: WorkerCaps;
  budgetUSDPerMonth: number;
  /// Set only while a Distribute is in effect for the month it names.
  ///
  /// Distributing rewrites `budgetUSDPerMonth` to `spend-so-far + share`,
  /// because a cap is a lifetime-for-the-month ceiling and `allocateTreasury`
  /// reads headroom as `cap - spent`. That is right for the rest of THAT
  /// month and meaningless afterwards: the spend window resets on the 1st and
  /// the cap does not, so the worker that had spent the MOST would carry the
  /// largest ceiling into the new month — inverting the funding order the
  /// feature exists to express. So the configured budget is parked here and
  /// restored on the first allocation of a later month. Absent on every
  /// worker that has never been distributed to.
  distribution?: {
    /// `monthStart()` of the month the distribution was computed for.
    month: number;
    /// The cap the user configured, to be put back when that month ends.
    budgetUSDPerMonth: number;
  };
  heartbeatModel: string;
  /// How fast this worker answers an errand. Absent means swift — see
  /// `workerPace`.
  pace?: WorkerPace;
  /// The backend `heartbeatModel` was chosen for. Optional because workers
  /// hired before this field existed only stored the bare id — those fall
  /// back to the user's default backend, with the model translated to its
  /// matching tier (`resolveProducerModel`).
  ///
  /// Flows have always stored the pair together (`FlowModelRef`); a worker
  /// storing the model alone meant switching default providers silently
  /// pinned every existing worker to a model its new backend rejects.
  heartbeatBackend?: Backend;
  flowIds: string[];
  /// The flow its work goes through unless the ask names another of its
  /// flows, or plainly can't run through this one. One of `flowIds`; absent,
  /// or no longer among them: the first.
  preferredFlowId?: string;
  /// A flow that runs once after a shift's items have all finished, with
  /// every item's result as its input — for a job whose deliverable is the
  /// COMBINATION (one digest, one report) rather than each piece on its own.
  /// Kept out of `flowIds` on purpose: the planner routes individual items,
  /// and must never send one straight to the step that combines them.
  /// Absent means no wrap-up, which is every worker hired before this existed.
  wrapUpFlowId?: string;
  /// When the wrap-up flow was last set. Only shifts that finished after this get wrapped up.
  wrapUpSince?: number;
  /// Which of the user's MCP servers this worker's turns may load, by name.
  ///
  /// Absent means all of them, which is what every worker hired before this
  /// field existed gets — and what it costs: a planning turn boots every
  /// configured server and carries every one of their tool schemas, on every
  /// shift and every desk message, whether the job touches them or not. A
  /// worker that reads this repository and nothing else should say so with
  /// an empty list; one that lives in Jira should name Jira.
  ///
  /// Names that no longer resolve are dropped rather than failing the turn —
  /// a worker pinned to a server the user has since removed keeps working,
  /// just without it. See `buildClaudeMcpConfigArg`.
  mcpServers?: string[];
  /// How much of each tool it may use, by server name: read only, or only
  /// some calls. A tool with no entry is the whole tool. See toolScope.ts.
  toolScopes?: ToolScopes;
  /// Its role in the org's catalog (OrgRole.name). The role's tools come
  /// with it (shared/org/roleTools.ts), less `roleToolsOff`. Absent: none.
  role?: string;
  /// Tools of its role turned off for this worker.
  roleToolsOff?: string[];
  /// The job needs to read or operate web pages. Its planning turns (desk
  /// errands and shift planning) and every run it launches start with the
  /// browser switch on — Claude in Chrome on
  /// claude, network access inside the sandbox on codex (see the runner's
  /// `chromeFor`/`networkFor`). Absent means off, like a flow run launched by
  /// hand: a worker that only reads its repo should not carry ~22 browser
  /// tools into every run.
  browser?: boolean;
  /// Who can ask it, picked: people, groups and roles. When set, it decides
  /// over `visibility`; its manager and admins always can.
  audience?: import('../org/policy').Audience;
  /// Whether it changes code. On: its own checkout and branch per run, and
  /// what it makes goes out as a pull request. Off: it reads the connected
  /// repos in place and can't change them. Absent: on when it has one of
  /// the server's pull-request flows (`isCodingWorker`).
  writesCode?: boolean;
  /// Above the org's model ceiling (`workerModelCeiling`): its turns and
  /// steps keep the models its flows name. An admin's call. Absent: held to
  /// the ceiling, when it doesn't write code.
  aboveModelCeiling?: boolean;
  /// The cloud role its runs get (org/workerCloud.ts): absent for the
  /// default (OVERGO_AWSWORKER_ROLE), `none` for no cloud access, or a name
  /// like QA for OVERGO_AWSWORKER_ROLE_QA. An admin's call.
  cloudRole?: string;
  /// What it found out by going through its own tools for its job: its
  /// onboarding (`OrgService.learnWorker`), read before every run. Its
  /// manager can correct it; it refreshes weekly unless told not to.
  knowledge?: {
    status: 'learning' | 'ready' | 'failed';
    body?: string;
    updatedAt?: number;
    triedAt?: number;
    error?: string;
    refresh?: 'weekly' | 'off';
    /// A person edited it after the worker wrote it.
    editedBy?: string;
  };
  /// Hired from a team — in its editor, or by its coordinator's plan —
  /// rather than from the hire screen. Such a hire works on demand (no
  /// shifts) until you give it some; this only says where it came from, so
  /// the roster can explain a worker you never hired by hand. The team id is
  /// absent for a hire made while its team was still being created.
  hiredFor?: { teamName: string; teamId?: UUID };
  enabled: boolean;
  createdAt: number;
  /// The desk conversation this worker is currently holding.
  ///
  /// Chat at the desk used to be a sequence of unrelated one-shots stitched
  /// together by replaying the last six exchanges as text — which re-paid for
  /// the persona, the journal and the rules every message, and threw away the
  /// EXPLORATION behind each answer, so the follow-up re-read everything the
  /// first turn had already read. This holds the real CLI session instead:
  /// the first message of the day establishes the worker, and the rest of the
  /// day resumes it.
  ///
  /// Scoped to a day on purpose, matching what the replay always did — a desk
  /// thread that ran for a week would carry Monday's tangent into Friday, and
  /// the day boundary is the natural place to hand off a summary and start
  /// clean (see `priorDayHandoff`).
  /// One conversation per Slack thread, by the thread's key: a thread is a
  /// conversation of its own, so two people talking to the worker in two
  /// threads don't share one session, and a thread picked up days later
  /// resumes where it was. Newest kept; old ones expire (`THREAD_SESSION_*`).
  threadSessions?: Record<string, { conversationId: string; sessionId?: string; at: number }>;
  deskSession?: {
    /// Local midnight of the day this thread belongs to.
    day: number;
    /// Our conversation handle, stable for the day.
    conversationId: string;
    /// The CLI session to resume. Absent until the first turn announces one,
    /// which is why the first message is always sent cold.
    sessionId?: string;
    /// The tools it had when this thread last spoke (`toolsKey`). A resumed
    /// turn re-sends none of the worker, so one given a tool at lunch kept
    /// telling its manager it was blocked, from what it had said that morning.
    tools?: string;
  };
  /// Point the cadence measures from when the worker has never worked a
  /// shift (or was re-enabled / had its cadence edited). Mirrors
  /// `Schedule.anchorAt` — without it, editing "daily 09:00" to "every hour"
  /// against a stale anchor would fire the instant the edit saves.
  anchorAt?: number;
  lastShiftAt?: number;
  shiftCount?: number;
  /// When a SHIFT last actually planned for this worker. Deliberately not
  /// stamped by errands: an errand is a one-off ask that need not have touched
  /// the data a shift pulls, and moving this anchor for one would make the next
  /// shift skip a window nothing ever covered.
  ///
  /// Distinct from `lastShiftAt`, which is cadence bookkeeping the
  /// scheduler clears whenever the trigger is edited or the worker is
  /// re-enabled; clearing THAT must not make a worker forget when it last
  /// looked at the project. This is the anchor a shift prompt states as "your
  /// previous shift ran at", so a worker can pull only what is new since.
  /// Cleared only by an explicit memory reset.
  lastPlannedAt?: number;
  /// When compaction last ran for this worker. Absent means never.
  lastCompactedAt?: number;
  /// When `caps.fileIntoProject` was last switched on. Runs that finished
  /// before this are not retroactively filed into the project on the next
  /// fold — only ones that finish after the cap is granted. Absent means the
  /// cap has never been turned on for this worker.
  fileIntoProjectSince?: number;
  /// Where this worker sits on the roster, low first. Absent means "wherever
  /// hire order puts it" — a roster nobody has arranged still reads newest
  /// first, and arranging one worker must not renumber the rest into an order
  /// the user never chose. See `sortRoster`.
  order?: number;
  /// Narrow who this worker may hand work to, when `caps.canDelegate` is on.
  /// Absent or empty means the whole eligible roster — every enabled worker
  /// on the same project. Picked colleagues may be on any project: choosing
  /// them by hand is what makes that safe (see `delegationTargets`).
  ///
  /// Deliberately opt-in narrowing rather than a required org chart: an
  /// explicit hierarchy is config that has to be drawn up front, before
  /// anyone has seen a misroute, and that silently goes stale on every hire.
  /// A misroute is cheap and self-correcting — the receiver plans the errand
  /// through its own job description and refuses work outside it — so the
  /// default is to let the roster speak for itself and let the user pin it
  /// down only where the model has actually got it wrong.
  delegatesTo?: UUID[];
  /// Which of its own outputs to render when you open this worker.
  ///
  /// A worker whose job is to produce a page — a dashboard, a report — is
  /// one you open to LOOK at something, and making you click down through
  /// Files → the job folder → the file to reach it every morning is three
  /// clicks charged for the thing the worker exists to do. Absent means
  /// `'newest'`. See `WORKER_AUTO_RENDER_*` and `isRenderableOutput`.
  autoRender?: string;
  /// The person this worker answers to: who hired it, who its questions go
  /// to when no worker above it can answer, and who approves its external
  /// actions. With a Slack user id, those questions and approvals arrive as
  /// Slack DMs instead of waiting for someone to open the app.
  ///
  /// Employment, not job: it never travels in a shared worker file.
  manager?: WorkerManager;
  /// The worker this one reports to, for an org chart and for questions. A
  /// question the worker's own supervisor turn cannot answer walks up this
  /// chain before it reaches a person (see `reportsChain`). Absent means the
  /// worker sits at the top of its branch. A human boss is `manager`, not
  /// this: one graph of workers keeps the cycle check simple.
  reportsTo?: UUID;
  /// Who in the org may ask this worker things. Absent means `'private'`:
  /// only its manager. Visibility never widens what the worker can reach,
  /// only who can ask — so a worker holding sensitive tools should stay
  /// narrow.
  visibility?: WorkerVisibility;
  /// An https image for the worker's face where initials won't do — the
  /// Slack messages it posts, chiefly. The app itself still draws initials.
  avatarUrl?: string;
}

export type WorkerVisibility = 'private' | 'team' | 'org';

export const WORKER_VISIBILITIES: readonly WorkerVisibility[] = ['private', 'team', 'org'];

export const WORKER_VISIBILITY_LABEL: Record<WorkerVisibility, string> = {
  private: 'Only its manager',
  team: 'Its team',
  org: 'Everyone in the org',
};

export interface WorkerManager {
  name: string;
  /// The manager's Slack member id (`U…`/`W…`), from their Slack profile's
  /// "Copy member ID". Absent: questions wait in the app as they always have.
  slackUserId?: string;
}

/// Slack member ids: `U` for a workspace member, `W` for an Enterprise Grid one.
const SLACK_USER_ID = /^[UW][A-Z0-9]{6,}$/;

export function isSlackUserId(raw: string): boolean {
  return SLACK_USER_ID.test(raw);
}

/// Shape checks for the org fields. Whether `reportsTo` would form a loop
/// needs the whole roster, so that check lives with the roster (`wouldCycle`).
export function validateOrgFields(
  w: Pick<Partial<Worker>, 'id' | 'manager' | 'reportsTo' | 'visibility' | 'avatarUrl'>,
): string | null {
  if (w.manager) {
    const name = w.manager.name?.trim() ?? '';
    if (!name) return 'Give the manager a name, or clear the manager.';
    if (name.length > 80) return 'Keep the manager\'s name under 80 characters.';
    const slack = w.manager.slackUserId?.trim();
    if (slack && !isSlackUserId(slack))
      return 'A Slack member ID looks like U012AB3CD — copy it from their Slack profile.';
  }
  if (w.reportsTo && w.id && w.reportsTo === w.id) return 'A worker cannot report to itself.';
  if (w.visibility !== undefined && !WORKER_VISIBILITIES.includes(w.visibility))
    return 'Pick who may ask this worker things.';
  if (w.avatarUrl) {
    let url: URL | null = null;
    try {
      url = new URL(w.avatarUrl);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== 'https:') return 'The avatar must be an https:// image link.';
  }
  return null;
}

/// Show the most recent renderable file this worker has filed. The default,
/// because it needs no setup and is right for the case that prompted this:
/// a daily report whose filename is the same every day and whose job folder
/// is a different one every day.
export const WORKER_AUTO_RENDER_NEWEST = 'newest';
/// Open nothing. For a worker whose output is prose you read in the desk.
export const WORKER_AUTO_RENDER_OFF = 'off';

/// Files worth opening as a PAGE rather than as text.
///
/// Deliberately not markdown: every job a worker files has several .md
/// artifacts (the brief, the review, the receipts), so treating those as
/// renderable would mean picking one arbitrarily and rendering it in front
/// of you every time you clicked the worker. An .html or a component is
/// unambiguous — nothing writes one by accident.
const RENDERABLE_OUTPUT = /\.(?:html?|tsx|jsx)$/i;

export function isRenderableOutput(name: string): boolean {
  return RENDERABLE_OUTPUT.test(name);
}

/// The roster, in the order it should be read: whatever the user arranged
/// first, then the unarranged by hire date, newest first.
///
/// Seniority is not the same question as recency. "Who did I hire last" is
/// what the list answered before, and it is the wrong answer for a roster you
/// look at every morning — the worker that runs your day belongs at the top,
/// whenever you hired it.
export function sortRoster<T extends Pick<Worker, 'order' | 'createdAt'>>(workers: T[]): T[] {
  return workers.slice().sort((a, b) => {
    const ao = a.order ?? Number.MAX_SAFE_INTEGER;
    const bo = b.order ?? Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return b.createdAt - a.createdAt;
  });
}

/// The roster split into the workers that run and the ones on the bench.
///
/// A paused worker is still yours — you want to see it, rename it, re-enable
/// it — but it does nothing today, and interleaving it with the ones actually
/// working makes the list read as "here are your workers" when half of them
/// aren't. Below a divider it reads as what it is: a bench.
///
/// Order WITHIN each group is `sortRoster`'s, untouched, so the arrangement
/// you set survives a worker being paused and un-paused.
export function benchRoster<T extends Pick<Worker, 'order' | 'createdAt' | 'enabled'>>(
  workers: T[],
): { active: T[]; benched: T[] } {
  const ordered = sortRoster(workers);
  return {
    active: ordered.filter((w) => w.enabled),
    benched: ordered.filter((w) => !w.enabled),
  };
}

/// Where a worker lands when nudged one place WITHIN its displayed group.
///
/// The roster is one ordered list, but the sidebar draws it as two (active,
/// then bench). A plain one-step move walks the flat order, so nudging a
/// benched worker swaps it with whatever sits next to it there — often an
/// active worker, which moves nothing visible and reads as a dead button.
/// This resolves the move against the group the user can actually see, and
/// returns the gap index `placeInRoster` consumes. Null when there is no
/// neighbour in that group to trade with.
export function moveWithinGroup<T extends Pick<Worker, 'id'>>(
  flatOrder: readonly T[],
  group: readonly T[],
  id: string,
  direction: -1 | 1,
): number | null {
  const from = group.findIndex((w) => w.id === id);
  if (from === -1) return null;
  const target = group[from + direction];
  if (!target) return null;
  const targetIndex = flatOrder.findIndex((w) => w.id === target.id);
  if (targetIndex === -1) return null;
  return direction === -1 ? targetIndex : targetIndex + 1;
}

/// The roster with one worker moved one place. Returns the ids in their new
/// order, which is what `workers:reorder` persists — every worker gets an
/// explicit position, so a later hire lands at the bottom instead of silently
/// jumping the queue.
export function moveInRoster<T extends Pick<Worker, 'id' | 'order' | 'createdAt'>>(
  workers: T[],
  id: string,
  direction: -1 | 1,
): string[] {
  const ordered = sortRoster(workers);
  const from = ordered.findIndex((w) => w.id === id);
  const to = from + direction;
  if (from === -1 || to < 0 || to >= ordered.length) return ordered.map((w) => w.id);
  const next = ordered.slice();
  [next[from], next[to]] = [next[to], next[from]];
  return next.map((w) => w.id);
}

/// The roster with one worker dropped at an arbitrary slot. `insertBefore` is
/// a GAP index into the current order — 0 is above everyone, `length` is below
/// everyone — which is what a drop indicator drawn between two rows actually
/// means. Returns ids in their new order, like `moveInRoster`.
///
/// The gap is resolved against the list BEFORE the drag is removed from it,
/// because that is the list the user was looking at when they aimed. Pulling
/// the row out first would shift every gap below it up by one and land the
/// drop a row short of where it was dropped.
export function placeInRoster<T extends Pick<Worker, 'id' | 'order' | 'createdAt'>>(
  workers: T[],
  id: string,
  insertBefore: number,
): string[] {
  const ordered = sortRoster(workers);
  const from = ordered.findIndex((w) => w.id === id);
  if (from === -1) return ordered.map((w) => w.id);
  const next = ordered.slice();
  const [moved] = next.splice(from, 1);
  const target = insertBefore > from ? insertBefore - 1 : insertBefore;
  next.splice(Math.max(0, Math.min(target, next.length)), 0, moved);
  return next.map((w) => w.id);
}

// ---- Journal ------------------------------------------------------------

/// One line of a worker's episodic memory. Lives in shared (not main) because
/// the renderer renders the journal and the scorecard is computed from it.
/// Persistence is src/main/flows/workerJournal.ts.
export type WorkerJournalKind =
  | 'shift'
  | 'proposed'
  | 'launched'
  | 'approved'
  | 'rejected'
  | 'completed'
  | 'failed'
  /// A one-off instruction the user handed this worker (an "errand"), planned
  /// through its standing job description. It does not advance cadence or the
  /// shift number; its note records both the ask and the worker's response.
  | 'errand'
  /// This worker judged something outside its own remit and handed it to a
  /// colleague as an errand. Recorded on the SENDER — the receiver records
  /// its own `errand` entry, stamped with who sent it, so the referral reads
  /// from both desks. Carries no cost of its own: the work is charged to the
  /// worker that actually does it.
  | 'delegated'
  /// A trust demotion landed. Its own kind (not a 'shift' note) because the
  /// rejection streak must treat it as a terminator — the rejections that
  /// caused a demotion are spent, and must not count toward the next one.
  | 'demoted'
  /// A note the USER wrote against a turn — the one journal kind nothing
  /// automatic ever writes. It is memory, not decoration: the digest fed
  /// into every planning turn carries it, so "the Globex ticket is
  /// blocked on their side, stop re-proposing it" reaches the worker the
  /// same way its own history does. Carries the orchestrationId of the turn
  /// it was written against, so the desk can show it where it was left.
  | 'note'
  /// A standing change someone OTHER than its manager told it (a correction
  /// in a Slack thread: "don't call it the legacy portal"). Not memory yet:
  /// no planning turn reads it. It waits for the manager, who keeps it (it
  /// becomes a `note`) or drops it. The worker told whoever said it as much.
  | 'suggested'
  /// A weekly compaction pass ran and archived some of this worker's older
  /// filed work. Journal entries themselves are never folded — see
  /// `WorkerEngine.compactIfDue`.
  | 'compacted';

export interface WorkerJournalEntry {
  id: string; // unique per entry, caller-supplied
  workerId: string;
  kind: WorkerJournalKind;
  at: number; // ms epoch
  title: string; // candidate/shift title, '' for shift entries
  note?: string;
  runId?: string;
  orchestrationId?: string;
  costUSD?: number;
  /// On a shift: started by hand (Run now) rather than by its schedule.
  manual?: boolean;
  /// Came with it from another server (an export). It reads as history, so
  /// it doesn't redo old work, but trust is earned here: never counted.
  imported?: boolean;
}

// ---- Caps and trust -----------------------------------------------------

/// How far back a worker reaches on its FIRST pass at something, when it has
/// no cursor of its own to resume from. Stated in the prompt rather than
/// enforced in code — only the worker's own flow knows what "pull" means for
/// its data source. Long enough that a first report has a trend in it, short
/// enough that shift #1 doesn't cost more than the next fifty combined.
export const WORKER_FIRST_RUN_WINDOW_DAYS = 90;

/// A note is a line to a worker, not a brief. It rides in every planning
/// digest from here on, so an essay pasted here costs prompt budget on every
/// shift forever — and the thing you wanted to say is nearly always one
/// sentence.
export const WORKER_NOTE_MAX = 600;

export const WORKER_MAX_ITEMS_PER_SHIFT = 10;
export const WORKER_MIN_JOB_DESCRIPTION = 20;
export const WORKER_MIN_INTERVAL_MINUTES = 15;
/// This many consecutive rejections demote the worker one trust level. The
/// streak counts only explicit verdicts (approved/rejected) — completed runs
/// and shift notes don't interrupt it, and one approval resets it.
export const WORKER_DEMOTE_REJECTION_STREAK = 3;

/// Probation means nothing runs unattended — the cap is literally zero.
/// SCHEDULE_AUTO_APPROVE_MAX is dominated by WORKER_MAX_ITEMS_PER_SHIFT today;
/// it stays in the Math.min so raising the worker cap can never silently
/// exceed the app-wide unattended-launch ceiling.
/// A worker pointed at a repo or a workspace: its work lands as pushed
/// branches, a person opens the pull request, and the server keeps it off the
/// default branch and runs the repo's tests before each push.
///
/// `flows`: the steps of the worker's flows, when the caller can load them.
/// The `org-pr-` prefix only names the server's own PR flows; a worker on any
/// other flow that edits code (solve-ticket's build and tests steps) read as
/// one that only reads, and its runs edited the user's checked-out branch in
/// place instead of a worktree.
export function isCodingWorker(
  w: Pick<Worker, 'flowIds'> & Partial<Pick<Worker, 'writesCode'>>,
  flows?: Array<{ stepTools?: Array<{ role?: string }> }>,
): boolean {
  if (w.writesCode !== undefined) return w.writesCode;
  return w.flowIds.some((id) => id.startsWith('org-pr-')) || (flows ?? []).some((f) => flowWritesCode(f.stepTools ?? []));
}

/// Roles whose job is changing code. A writer's or editor's step also gets
/// Write and Edit, for a document, so the tools alone don't say it.
const CODE_WRITING_ROLES = new Set(['implementer', 'test-writer', 'debugger']);

/// Whether a flow has a step that changes code.
export function flowWritesCode(steps: Array<{ role?: string }>): boolean {
  return steps.some((s) => !!s.role && CODE_WRITING_ROLES.has(s.role));
}

export function workerAutoApproveCap(w: Pick<Worker, 'trust' | 'caps'> & Partial<Pick<Worker, 'flowIds' | 'writesCode'>>): number {
  if (w.trust === 'probation') return 0;
  // A trusted coding worker gets on with it: what it makes is a branch for a
  // person to review, never a change anyone already has.
  if (w.trust === 'trusted' && !isCodingWorker({ flowIds: w.flowIds ?? [], ...(w.writesCode !== undefined ? { writesCode: w.writesCode } : {}) })) return Math.min(2, w.caps.maxItemsPerShift);
  return Math.min(w.caps.maxItemsPerShift, WORKER_MAX_ITEMS_PER_SHIFT, SCHEDULE_AUTO_APPROVE_MAX);
}

/// One step down the ladder. Probation is the floor — there is nothing below
/// "everything parks for approval".
export function demotedTrust(level: WorkerTrustLevel): WorkerTrustLevel {
  if (level === 'autonomous') return 'trusted';
  return 'probation';
}

/// Leading run of 'rejected' among the explicit verdicts, newest first.
/// This is the number the auto-demotion rule watches. An approval OR a
/// prior demotion ends the streak — rejections that already cost a trust
/// level are spent, or a worker would fall two rungs off one bad patch.
export function rejectionStreak(entries: Array<Pick<WorkerJournalEntry, 'kind' | 'imported'>>): number {
  let streak = 0;
  for (const e of entries) {
    // Where it came from, its verdicts were on another server's record.
    if (e.imported) return streak;
    if (e.kind === 'approved' || e.kind === 'demoted') return streak;
    if (e.kind === 'rejected') streak++;
  }
  return streak;
}

export function describeWorker(w: Worker): string {
  return `${w.name} — ${w.trust}, ${w.caps.maxItemsPerShift} items/shift`;
}

// ---- Scorecard ----------------------------------------------------------

/// The performance review: everything the promote/demote/fire decision needs,
/// derived entirely from the journal plus the run-summary cost rollup. Never
/// stored — recomputed so it can't drift from the journal it summarizes.
export interface WorkerScorecard {
  proposed: number;
  approved: number;
  rejected: number;
  completed: number;
  failed: number;
  spentThisMonthUSD: number;
  /// Spend divided by completed items; null until something completed.
  costPerCompletedUSD: number | null;
  rejectionStreak: number;
}

/// What one errand turn produced. Returned to the renderer so a desk can show
/// the outcome inline, including the case where the worker launched nothing.
export interface WorkerErrandResult {
  orchestrationId: string;
  /// Candidates recorded after the orchestrator's exclusion and item caps.
  count: number;
  /// Candidates which launched immediately under the worker's trust cap.
  queued: number;
  /// Zero candidates may mean a refusal, an answered question, or simply
  /// nothing useful to do. `reply` contains the worker's own explanation.
  launchedNothing: boolean;
  /// Planning prose with the machine candidate payload removed and bounded.
  reply: string;
  /// One-tap answers the worker offered its manager, when it asked them to decide.
  choices?: string[];
  /// Standing changes someone other than its manager told it in this ask,
  /// now waiting for the manager to keep or drop (journal kind `suggested`).
  suggested?: string[];
}

export function computeWorkerScorecard(
  entries: Array<Pick<WorkerJournalEntry, 'kind'>>,
  spentThisMonthUSD: number,
): WorkerScorecard {
  const count = (kind: WorkerJournalKind) => entries.filter((e) => e.kind === kind).length;
  const completed = count('completed');
  return {
    proposed: count('proposed'),
    approved: count('approved'),
    rejected: count('rejected'),
    completed,
    failed: count('failed'),
    spentThisMonthUSD,
    costPerCompletedUSD: completed > 0 ? spentThisMonthUSD / completed : null,
    rejectionStreak: rejectionStreak(entries),
  };
}

// ---- Validation ---------------------------------------------------------

/// `parseTimeOfDay` (shared with the scheduler) accepts what the scheduler
/// can execute — including a single-digit hour like "9:30" — so the worker
/// editor can never reject a time the engine would happily fire on.
function validTimeOfDay(time: string): boolean {
  return parseTimeOfDay(time) !== null;
}

export function validateWorker(w: Partial<Worker>, now: number = Date.now()): string | null {
  if (!w.name?.trim()) return 'Give the worker a name.';
  if ((w.jobDescription ?? '').trim().length < WORKER_MIN_JOB_DESCRIPTION)
    return 'A job description needs at least 20 characters — the worker plans its own shifts from it.';
  if (!w.projectPath?.trim()) return 'Pick a project for this worker.';
  if (!w.flowIds || w.flowIds.length === 0) return 'A worker needs at least one flow to run.';
  if (w.wrapUpFlowId && w.flowIds.includes(w.wrapUpFlowId)) {
    return 'The wrap-up flow combines a shift\'s results, so it cannot also be one the planner routes items to.';
  }
  if (!w.heartbeatModel?.trim()) return 'Pick a heartbeat model.';
  if (!Number.isFinite(w.budgetUSDPerMonth) || (w.budgetUSDPerMonth ?? 0) <= 0)
    return 'Set a monthly budget above zero.';

  const caps = w.caps;
  if (!caps) return 'Set the worker caps.';
  if (!Number.isInteger(caps.maxItemsPerShift) || caps.maxItemsPerShift < 1)
    return 'A shift must allow at least one item.';
  if (caps.maxItemsPerShift > WORKER_MAX_ITEMS_PER_SHIFT)
    return `A shift is capped at ${WORKER_MAX_ITEMS_PER_SHIFT} items.`;
  if (w.trust !== 'autonomous' && caps.runIn === 'cwd')
    return 'Only an autonomous worker may run in the working copy.';
  // An allowlist is checked for shape, never for whether the servers exist:
  // a worker must stay saveable on a machine that hasn't configured them yet
  // (an imported one, say), and an unresolvable name is dropped at spawn.
  if (w.mcpServers && !Array.isArray(w.mcpServers)) return 'MCP servers must be a list of names.';
  if (w.mcpServers?.some((n) => typeof n !== 'string' || !n.trim()))
    return 'Every MCP server needs a name.';
  const orgError = validateOrgFields(w);
  if (orgError) return orgError;

  const cadence = w.cadence;
  // Explicit null is a deliberate answer to "when does this work" — on
  // demand — and there is nothing left to check. Undefined is the absent
  // answer, and still an error.
  if (cadence === undefined) return 'Pick when this worker works.';
  if (cadence === null) return null;
  // A worker is staff with a shift pattern: `nextShiftAt`, the shift calendar
  // and `projectOccurrences` all assume a time axis. `onFlowComplete` has no
  // occurrence to project, so a worker carrying one would simply never wake
  // and the calendar would silently draw nothing. Refuse it here rather than
  // let it be saved — flow chaining belongs on a Schedule.
  if (cadence.kind === 'onFlowComplete')
    return 'Workers run on a clock. To chain off another flow, use a Schedule.';
  // Cron carries its own day and hour fields, so none of the day-set or
  // time-of-day checks below apply to it — the expression is the whole
  // answer. What still applies is the shift floor: a worker is staff, and one
  // waking every minute is a runaway, not a rota.
  if (cadence.kind === 'cron') {
    const err = cronError(cadence.expr, now);
    if (err) return err;
    const parsed = parseCron(cadence.expr);
    if (parsed.ok && cronIntervalMinutes(parsed.fields, now) < WORKER_MIN_INTERVAL_MINUTES)
      return `A worker shift can be no more often than every ${WORKER_MIN_INTERVAL_MINUTES} minutes.`;
    return null;
  }
  if (cadence.days && cadence.days.length === 0)
    return 'Pick at least one day, or leave every day selected.';
  if (cadence.kind === 'interval') {
    if (!Number.isFinite(cadence.everyMinutes) || cadence.everyMinutes < WORKER_MIN_INTERVAL_MINUTES)
      return `A worker shift can be no more often than every ${WORKER_MIN_INTERVAL_MINUTES} minutes.`;
    const win = cadence.window;
    if (win) {
      if (!validTimeOfDay(win.start) || !validTimeOfDay(win.end) || win.start === win.end)
        return 'Active hours must look like 08:00 and 17:00.';
      // Same rule validateSchedule enforces: an interval longer than the
      // window silently means "once a day", which is never what was typed.
      const start = parseTimeOfDay(win.start)!;
      const end = parseTimeOfDay(win.end)!;
      const startMinutes = start.hours * 60 + start.minutes;
      const endMinutes = end.hours * 60 + end.minutes;
      if (startMinutes < endMinutes && cadence.everyMinutes > endMinutes - startMinutes)
        return `That interval is longer than the ${endMinutes - startMinutes}-minute window, so it would only fire once a day.`;
    }
  } else if (!validTimeOfDay(cadence.time)) {
    return 'Time must look like 09:30.';
  }
  return null;
}

/// How long a tagline may be. A sidebar row truncates anything longer, so a
/// paragraph pasted here would read as a name that trails off — clamp at the
/// point where it still fits the column it was written for.
export const WORKER_TAGLINE_MAX = 72;

/// Openers a job description almost always starts with, which say nothing
/// once the text is sitting under the worker's own name.
const TAGLINE_PREAMBLE = /^(?:you(?:'re| are)\s+)?(?:the|a|an)\s+/i;

/// The line to show under a worker's name. Explicit tagline when it has one;
/// otherwise the opening of its job description, which is where a hired
/// worker's "what it is" already lives. Returns '' when there is nothing to
/// say — callers render no second line at all rather than an empty one.
export function workerTagline(worker: Pick<Worker, 'tagline' | 'jobDescription'>): string {
  const explicit = worker.tagline?.trim();
  if (explicit) return clampTagline(explicit);
  return clampTagline(deriveTagline(worker.jobDescription ?? ''));
}

/// How long a Slack tag may be: it sits beside the name on every message.
export const SLACK_TAG_MAX = 30;

/// What goes beside its name in Slack: its own Slack tag, else its tagline
/// (cut to fit where it's posted).
export function workerSlackTag(worker: Pick<Worker, 'slackTag' | 'tagline' | 'jobDescription'>): string {
  return worker.slackTag?.trim() || workerTagline(worker);
}

function deriveTagline(job: string): string {
  const first = job
    .trim()
    // Only the first line matters: job descriptions are written as briefs, and
    // a bulleted one whose opening line is "Your job:" says more in that line
    // than in the paragraph it introduces.
    .split(/\n/)[0]
    // The first sentence, or the first clause when the opening sentence is a
    // colon-introduced list ("You're the Support Triage Worker: read new
    // tickets…" — the half before the colon is the persona).
    .split(/(?<=[.!?])\s|:\s/)[0]
    .trim();
  return first.replace(TAGLINE_PREAMBLE, '').replace(/[.,;:]+$/, '');
}

/// How many starters a desk will draw. Three is the most that fits on one
/// line beside a Send button; past that they stop being examples and start
/// being a menu, which is the thing the errand box is NOT.
export const ERRAND_STARTERS_MAX = 3;

/// The generic pair, for a worker that carries none of its own.
///
/// Deliberately the two questions that are true of every standing worker
/// whatever its job — what did you just do, and what is in your way. They are
/// weaker than a worker-specific starter and they are not meant to compete
/// with one: they exist so that a roster hired before starters existed still
/// says "you can talk to this" on every row.
const FALLBACK_STARTERS = ['What did you do today?', 'What is blocking you?'];

/// The starters this worker's desk should offer.
export function workerErrandStarters(
  worker: Pick<Worker, 'errandStarters'>,
): string[] {
  const own = (worker.errandStarters ?? [])
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (own.length > 0) return own.slice(0, ERRAND_STARTERS_MAX);
  return FALLBACK_STARTERS;
}

function clampTagline(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= WORKER_TAGLINE_MAX) return one;
  // Cut on a word so the ellipsis reads as "there is more" rather than as a
  // typo in the middle of a word.
  const cut = one.slice(0, WORKER_TAGLINE_MAX);
  const space = cut.lastIndexOf(' ');
  return `${(space > WORKER_TAGLINE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
}

// ---- Hire contract ------------------------------------------------------

/// What the hire drafter proposes and the user reviews before clicking Hire.
/// Everything a `Worker` needs except identity and bookkeeping — plus an
/// optional request to draft a new flow when none of the existing ones fit.
export interface WorkerContract {
  name: string;
  /// The one-line "what this is" shown under the name on the roster.
  tagline?: string;
  /// Two or three example errands for the worker's desk — see
  /// `Worker.errandStarters`. The drafter is the right place to write these:
  /// it has just read the job description closely enough to rewrite it, so
  /// naming two things you would plausibly ask this worker costs nothing
  /// extra, and a starter written from the real job beats anything the
  /// roster could derive later.
  errandStarters?: string[];
  /// The portrait the drafter gave the persona it named (avatars.ts). The
  /// drafter, not a list of names, because it knows who it imagined: "Dana"
  /// or "Sam" could be anyone.
  portrait?: string;
  jobDescription: string;
  /// `null` when the job is one you drive yourself — see `Worker.cadence`.
  cadence: ScheduleTrigger | null;
  maxItemsPerShift: number;
  budgetUSDPerMonth: number;
  heartbeatModel: string;
  /// The backend the hire drafter picked `heartbeatModel` from. Not something
  /// the model emits — the caller stamps it, since it knows which CLI it just
  /// ran.
  heartbeatBackend?: Backend;
  /// The flows this worker routes its work to, primary first. Each is an
  /// existing flow or a request for a new one. Empty when the drafter named
  /// none, and the caller falls back to drafting one from the job itself.
  flows: WorkerContractFlow[];
  /// The flow that combines a shift's results, when the job's deliverable is
  /// the combination — see `Worker.wrapUpFlowId`. Absent: no wrap-up.
  wrapUp?: WorkerContractFlow;
  /// Which of the user's MCP servers the job needs — see `Worker.mcpServers`.
  /// Absent when the drafter did not say, which keeps the load-everything
  /// default; only names the drafter was shown survive the parse.
  mcpServers?: string[];
  /// Systems the job needs that this install has no server for, as the
  /// drafter names them ("Jira"). The worker is hired without them; the
  /// hirer can ask an admin to set them up. Only read when the drafter was
  /// shown the server list, and never a name on it.
  wantedTools?: Array<{ name: string; why?: string }>;
  /// The job has to visit web pages — see `Worker.browser`.
  browser?: boolean;
  /// One of the project/workspace paths the drafter was shown — set only
  /// when the job description clearly concerns one of them. The hire screen
  /// uses it as a suggestion, never over an explicit user choice.
  projectPath?: string;
}

/// One message in a hire conversation. The user's first message is the job
/// description; after that the drafter asks and the user answers until the
/// drafter has enough to write the contract.
export interface HireMessage {
  role: 'user' | 'assistant';
  text: string;
  /// The drafter's questions, when it asked in the structured shape. `text`
  /// is then only the lead-in; the questions render as their own cards.
  questions?: HireQuestion[];
}

/// One thing the hire drafter wants to know, with the answers it expects
/// most often — so the common case is a click, not a paragraph.
export interface HireQuestion {
  question: string;
  options?: string[];
}

const HIRE_MAX_QUESTIONS = 3;
const HIRE_MAX_OPTIONS = 4;

/// Pull the `<questions>…</questions>` block out of an interview reply. The
/// prose before it is the lead-in. Null when there is no usable block — the
/// caller then shows the reply as plain text, which still works, just with
/// one answer box instead of one per question.
export function parseHireQuestions(
  text: string,
): { intro: string; questions: HireQuestion[] } | null {
  const match = text.match(/<questions>([\s\S]*?)<\/questions>/i);
  if (!match) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[1].trim());
  } catch {
    return null;
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { questions?: unknown }).questions)
      ? (raw as { questions: unknown[] }).questions
      : [];
  const questions: HireQuestion[] = [];
  for (const item of list) {
    const q = typeof item === 'string' ? { question: item } : (item as Partial<HireQuestion> | null);
    const question = typeof q?.question === 'string' ? q.question.trim() : '';
    if (!question) continue;
    const options = Array.isArray(q?.options)
      ? q.options
          .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
          .map((o) => o.trim())
          .slice(0, HIRE_MAX_OPTIONS)
      : [];
    questions.push(options.length > 0 ? { question, options } : { question });
    if (questions.length === HIRE_MAX_QUESTIONS) break;
  }
  if (questions.length === 0) return null;
  const intro = text.slice(0, match.index).trim();
  return { intro, questions };
}

/// A drafter message as the drafter should see it replayed: the lead-in and
/// the questions it asked, numbered, so the answers line up with them.
export function hireMessageText(message: HireMessage): string {
  if (!message.questions?.length) return message.text;
  return [
    message.text,
    ...message.questions.map(
      (q, i) => `${i + 1}. ${q.question}${q.options?.length ? ` (${q.options.join(' / ')})` : ''}`,
    ),
  ]
    .filter(Boolean)
    .join('\n');
}

/// The user's answers to one round, as the message that goes back. Skipped
/// questions are said out loud — silence would read as "forgot", and the
/// drafter should know to pick a default rather than ask again. Empty when
/// nothing at all was answered.
export function hireAnswerText(questions: HireQuestion[], answers: string[], extra: string): string {
  const given = questions.map((_, i) => (answers[i] ?? '').trim());
  const more = extra.trim();
  if (!more && given.every((a) => !a)) return '';
  return [
    ...questions.map((q, i) => `${q.question}\n→ ${given[i] || '(skipped — pick a sensible default)'}`),
    ...(more ? [`Also: ${more}`] : []),
  ].join('\n\n');
}

/// How many times the hire drafter may come back with questions before it has
/// to draft. A conversation that never converges is worse than a contract with
/// a sensible default the user can fix on the review form.
export const HIRE_INTERVIEW_MAX_ROUNDS = 3;

/// One flow on a drafted contract: an existing flow by id, or a request for
/// the flow designer — plus the kind of work the worker should send to it.
export interface WorkerContractFlow {
  flowId?: string;
  flowRequest?: string;
  /// When to route work here, in a line. Only matters for a worker with more
  /// than one flow; it becomes the new flow's description, which is what the
  /// planner reads when it picks.
  when?: string;
}

/// A worker with more flows than this is several workers.
export const WORKER_CONTRACT_MAX_FLOWS = 3;

/// The contract's flows, from either shape: the `flows` list, or the single
/// `flowId`/`flowRequest` pair every drafter reply used before there could be
/// more than one. Unknown ids and duplicates are dropped, not guessed at.
function coerceContractFlows(e: Record<string, unknown>, knownFlowIds: string[]): WorkerContractFlow[] {
  const raw: unknown[] = Array.isArray(e.flows) ? e.flows : [{ flowId: e.flowId, flowRequest: e.flowRequest }];
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const out: WorkerContractFlow[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const id = str(f.flowId);
    const flowId = id && knownFlowIds.includes(id) && !seen.has(id) ? id : undefined;
    const flowRequest = flowId ? undefined : str(f.flowRequest);
    if (!flowId && !flowRequest) continue;
    if (flowId) seen.add(flowId);
    const when = str(f.when);
    out.push({ ...(flowId ? { flowId } : { flowRequest }), ...(when ? { when } : {}) });
    if (out.length === WORKER_CONTRACT_MAX_FLOWS) break;
  }
  return out;
}

/// Pull the `<worker>…</worker>` JSON block out of a hire-drafter reply and
/// coerce it into a WorkerContract. Tolerant like `parseCandidates` — the
/// model is told to emit clean JSON, but a near-miss is clamped into range
/// rather than thrown away. Returns null only when nothing parseable exists.
/// Trust is NOT part of the contract: every worker is hired on probation.
export function parseWorkerContract(
  reply: string,
  opts: {
    knownFlowIds: string[];
    defaultHeartbeatModel: string;
    /// Backend `defaultHeartbeatModel` came from, stamped onto the contract so
    /// the pair travels together from the moment of hire.
    defaultHeartbeatBackend?: Backend;
    knownProjectPaths?: string[];
    /// The MCP servers the drafter was shown. Without it, any `mcpServers`
    /// in the reply is ignored rather than trusted.
    knownMcpServers?: string[];
  },
): WorkerContract | null {
  const block =
    reply.match(/<worker>([\s\S]*?)<\/worker>/i)?.[1] ??
    reply.match(/\{[\s\S]*\}/)?.[0];
  if (!block) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const e = parsed as Record<string, unknown>;

  const name = typeof e.name === 'string' ? e.name.trim() : '';
  const tagline =
    typeof e.tagline === 'string' && e.tagline.trim() ? clampTagline(e.tagline) : undefined;
  const jobDescription = typeof e.jobDescription === 'string' ? e.jobDescription.trim() : '';
  if (!name && !jobDescription) return null;

  const flows = coerceContractFlows(e, opts.knownFlowIds);
  // Same shape as one flows entry. An existing flow already routing items
  // cannot also be the wrap-up (validateWorker says why), so it is dropped.
  const wrapUp =
    e.wrapUp && typeof e.wrapUp === 'object'
      ? coerceContractFlows({ flows: [e.wrapUp] }, opts.knownFlowIds).find(
          (f) => !f.flowId || !flows.some((r) => r.flowId === f.flowId),
        )
      : undefined;
  // Matched case-insensitively back to the name as configured: the server
  // list is keyed by exact name, and a near-miss would silently load nothing.
  const mcpServers =
    Array.isArray(e.mcpServers) && opts.knownMcpServers
      ? Array.from(
          new Set(
            e.mcpServers.flatMap((n) => {
              if (typeof n !== 'string') return [];
              const hit = opts.knownMcpServers!.find((k) => k.toLowerCase() === n.trim().toLowerCase());
              return hit ? [hit] : [];
            }),
          ),
        )
      : undefined;
  const wantedTools = opts.knownMcpServers ? coerceWantedTools(e.wantedTools, opts.knownMcpServers) : [];
  const projectPath =
    typeof e.projectPath === 'string' && opts.knownProjectPaths?.includes(e.projectPath.trim())
      ? e.projectPath.trim()
      : undefined;

  const rawItems = Number(e.maxItemsPerShift);
  const maxItemsPerShift = Number.isFinite(rawItems)
    ? Math.max(1, Math.min(WORKER_MAX_ITEMS_PER_SHIFT, Math.floor(rawItems)))
    : 3;
  const rawBudget = Number(e.budgetUSDPerMonth);
  const budgetUSDPerMonth = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : 10;
  const heartbeatModel =
    typeof e.heartbeatModel === 'string' && e.heartbeatModel.trim()
      ? e.heartbeatModel.trim()
      : opts.defaultHeartbeatModel;
  // Same cleanup the desk applies when it reads them back, done here so what
  // the review screen shows is what gets saved. Non-strings and blanks are
  // dropped; nothing left means no starters, not an empty list.
  // A wrap-up combines a shift's items; over a one-item shift it is an extra
  // run that changes nothing. Raise the cap rather than drop the wrap-up —
  // the user asked for a combined result, and the review form shows both.
  const cappedItems = wrapUp ? Math.max(2, maxItemsPerShift) : maxItemsPerShift;
  const errandStarters = Array.isArray(e.errandStarters)
    ? e.errandStarters
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, ERRAND_STARTERS_MAX)
    : [];

  return {
    name: name || 'Worker',
    tagline,
    errandStarters: errandStarters.length > 0 ? errandStarters : undefined,
    ...(knownPortrait(e.portrait) ? { portrait: knownPortrait(e.portrait) } : {}),
    jobDescription,
    cadence: coerceCadence(e.cadence),
    maxItemsPerShift: cappedItems,
    budgetUSDPerMonth,
    heartbeatModel,
    heartbeatBackend: opts.defaultHeartbeatBackend,
    flows,
    ...(wrapUp ? { wrapUp } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(wantedTools.length ? { wantedTools } : {}),
    ...(e.browser === true ? { browser: true } : {}),
    projectPath,
  };
}

const WANTED_TOOLS_MAX = 5;

/// The drafter's `wantedTools`: a name and why, or a bare name. A name that
/// IS configured belongs in `mcpServers`, so it is dropped here.
function coerceWantedTools(raw: unknown, known: string[]): Array<{ name: string; why?: string }> {
  if (!Array.isArray(raw)) return [];
  const have = new Set(known.map((k) => k.toLowerCase()));
  const out: Array<{ name: string; why?: string }> = [];
  for (const t of raw) {
    const o = (typeof t === 'string' ? { name: t } : t && typeof t === 'object' ? t : {}) as { name?: unknown; why?: unknown };
    const name = typeof o.name === 'string' ? o.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (!name || have.has(name.toLowerCase()) || out.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
    const why = typeof o.why === 'string' ? o.why.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    out.push({ name, ...(why ? { why } : {}) });
    if (out.length === WANTED_TOOLS_MAX) break;
  }
  return out;
}

/// What an on-demand cadence is called on the wire — in a hire-drafter reply,
/// in a share file, in the YAML a worker is edited as. The stored value is
/// `null`; this is the word that survives a format with no null.
export const ON_DEMAND = 'onDemand';

/// The cadence in words, including the one that has no trigger to describe.
export function describeCadence(cadence: ScheduleTrigger | null): string {
  return cadence === null ? 'On demand' : describeTrigger(cadence);
}

/// Weekday-mornings is the fallback cadence: frequent enough to feel alive,
/// bounded enough to never surprise anyone with a 2am shift.
const DEFAULT_CADENCE: ScheduleTrigger = { kind: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] };

/// Coerce a loosely-typed cadence into one the scheduler can fire. Shared
/// with the worker share format, which reads cadences written by hand or by
/// another install rather than by the editor.
export function coerceCadence(raw: unknown): ScheduleTrigger | null {
  // On demand has to be said, never inferred. A missing or mangled cadence
  // falls through to the default below, because "the drafter forgot to emit
  // one" and "this worker is a desk" are opposite intentions and reading the
  // first as the second would silently un-schedule a worker somebody hired to
  // run every morning.
  if (raw === null || raw === ON_DEMAND || (typeof raw === 'object' && (raw as { kind?: unknown }).kind === ON_DEMAND))
    return null;
  if (!raw || typeof raw !== 'object') return DEFAULT_CADENCE;
  const c = raw as Record<string, unknown>;
  const days = Array.isArray(c.days)
    ? c.days.filter((d): d is number => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)
    : undefined;
  if (c.kind === 'interval') {
    const every = Number(c.everyMinutes);
    if (!Number.isFinite(every)) return DEFAULT_CADENCE;
    const win = c.window as { start?: unknown; end?: unknown } | undefined;
    const window =
      win &&
      typeof win.start === 'string' &&
      typeof win.end === 'string' &&
      parseTimeOfDay(win.start) &&
      parseTimeOfDay(win.end) &&
      win.start !== win.end
        ? { start: win.start, end: win.end }
        : undefined;
    return {
      kind: 'interval',
      everyMinutes: Math.max(WORKER_MIN_INTERVAL_MINUTES, Math.floor(every)),
      days: days && days.length > 0 ? days : undefined,
      window,
    };
  }
  if (c.kind === 'cron') {
    // An expression that doesn't parse is not silently corrected into a
    // neighbouring one — the read side has no way to know which field was
    // meant. Fall back to the default cadence, which the editor shows and the
    // user can fix, rather than firing on a guess.
    const expr = typeof c.expr === 'string' ? c.expr.trim() : '';
    return cronError(expr) === null ? { kind: 'cron', expr } : DEFAULT_CADENCE;
  }
  if (c.kind === 'daily') {
    const time = typeof c.time === 'string' && parseTimeOfDay(c.time) ? c.time : '09:00';
    return { kind: 'daily', time, days: days && days.length > 0 ? days : undefined };
  }
  return DEFAULT_CADENCE;
}

// ---- What the worker calls an errand ------------------------------------

/// The worker's own name for the errand it was just handed.
///
/// An errand arrives as whatever you typed — "can you give me a report of the
/// test coverage in the parser" — which is the right thing to show in the
/// message you sent, and the wrong thing to use as a label everywhere else: it
/// is long, it leads with politeness rather than subject, and three related
/// errands read as three near-identical rows. The worker has just understood
/// the ask well enough to plan against it, so it is the one that should name
/// it. Lives in shared because main writes it into the journal and the
/// renderer reads it off the reply for the desk and sidebar.
export function parseWorkerSubject(reply: string): string | null {
  const match = /<subject>([\s\S]*?)<\/subject>/i.exec(reply);
  const line = match?.[1]?.trim().split('\n')[0]?.trim();
  if (!line) return null;
  const cleaned = line.replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!cleaned) return null;
  return cleaned.length > WORKER_SUBJECT_MAX
    ? `${cleaned.slice(0, WORKER_SUBJECT_MAX - 1)}…`
    : cleaned;
}

/// A title, not a sentence — long enough for a verb and an object, short
/// enough for a 200px sidebar row.
export const WORKER_SUBJECT_MAX = 60;

export function stripWorkerSubject(reply: string): string {
  return reply.replace(/<subject>[\s\S]*?<\/subject>/gi, '').trim();
}

// ---- Delegation ---------------------------------------------------------

/// May this worker hand work to a colleague?
///
/// Two conditions, and the trust one is the load-bearing half. Handing work
/// sideways is an unattended act: the sender decides alone, and something
/// starts moving on another desk before anyone has read it. That is exactly
/// the question the trust ladder already answers, so it answers this one too
/// — probation means nothing acts unattended, delegation included.
///
/// It is also what closes the laundering hole. Without the trust condition, a
/// worker whose own proposals all park for approval could get work running
/// anyway by handing it to an autonomous colleague, borrowing a cap it was
/// deliberately denied. With it, the two gates sit in series and each is owned
/// by the right worker: the sender's trust decides whether the referral leaves,
/// the receiver's decides what the referral is allowed to launch.
export function canDelegate(w: Pick<Worker, 'trust' | 'caps'>): boolean {
  return w.caps.canDelegate === true && w.trust !== 'probation';
}

/// Most handoffs a turn can make. A worker that has noticed one thing outside
/// its remit has probably noticed one; a turn emitting six is a turn that has
/// decided its whole job belongs to someone else.
export const WORKER_MAX_HANDOFFS_PER_TURN = 2;

/// How much of a colleague's job description rides in the roster block.
export const WORKER_ROSTER_LINE_MAX = 180;

/// One roster row: a colleague's name and enough of their job description to
/// route against.
///
/// Taken from the START of the job description rather than a separate `role`
/// field the user would have to write and maintain, because the opening of a
/// job description is already a role statement in every one anyone writes —
/// "You are the Ticket Triage Worker. Every weekday morning, find and solve
/// the sprint's open tickets end to end." A description too vague to route
/// against is a description that also plans vague shifts, so the fix belongs
/// in the description, not in a second field that can disagree with it.
///
/// Sentences, not a hard slice, and more than one when the first is short: a
/// lot of job descriptions open with a bare "You are the Test Warden.", which
/// names the worker without saying what it does.
export function rosterLine(w: Pick<Worker, 'name' | 'jobDescription'>): string {
  const flat = w.jobDescription.replace(/\s+/g, ' ').trim();
  let out = '';
  for (const sentence of splitSentences(flat)) {
    if (out && out.length + 1 + sentence.length > WORKER_ROSTER_LINE_MAX) break;
    out = out ? `${out} ${sentence}` : sentence;
    if (out.length >= WORKER_ROSTER_LINE_MAX) break;
  }
  if (!out) out = flat;
  const clipped =
    out.length > WORKER_ROSTER_LINE_MAX ? `${out.slice(0, WORKER_ROSTER_LINE_MAX - 1)}…` : out;
  return `${w.name} — ${clipped}`;
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;
    const next = text[i + 1];
    if (next !== undefined && next !== ' ') continue;
    out.push(text.slice(start, i + 1).trim());
    start = i + 1;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out.filter(Boolean);
}

/// Who this worker is allowed to hand work to.
///
/// By default, the enabled colleagues on the sender's own project. A roster
/// is a list of names, and two installs of the same job on two workspaces
/// produce two workers called "Triage" that a name cannot tell apart — so an
/// off-project colleague never reaches the roster block on its own, because
/// once it is nameable it is reachable.
///
/// Picking colleagues by hand (`delegatesTo`) is the exception, and it reaches
/// across projects. A team is who you put on it, not which folder each member
/// happens to sit in — the assistant filing your trips and the one keeping
/// your calendar are one team whatever their folders say. The pick is by id,
/// so the name clash that makes the default project-scoped cannot arise:
/// only the colleagues you chose are nameable, and a name two of THEM share
/// still resolves to nobody (see `resolveHandoffTarget`).
///
/// Disabled workers are excluded either way: a paused worker is one the user
/// switched off, and a colleague must not be able to switch it back on by
/// sending it work.
export function delegationTargets<
  T extends Pick<Worker, 'id' | 'order' | 'createdAt' | 'enabled' | 'projectPath' | 'caps'>,
>(sender: Worker, roster: T[]): T[] {
  if (!canDelegate(sender)) return [];
  const picked =
    sender.delegatesTo && sender.delegatesTo.length > 0 ? new Set(sender.delegatesTo) : null;
  return sortRoster(
    roster.filter(
      (t) =>
        t.id !== sender.id &&
        t.enabled &&
        (picked ? picked.has(t.id) : t.projectPath === sender.projectPath) &&
        (sender.caps.allowExternalActions || !t.caps.allowExternalActions),
    ),
  );
}

/// One referral a planning turn asked for: who it wants, and the errand to
/// hand them. `to` is whatever the worker wrote — resolving it to an actual
/// colleague is the engine's job, and may fail. `on` is the day it should
/// arrive, as written (`2026-10-13`, optionally with a time); absent means now.
export interface WorkerHandoff {
  to: string;
  instruction: string;
  on?: string;
}

const HANDOFF_RE = /<handoff\b([^>]*)>([\s\S]*?)<\/handoff\s*>/gi;
/// One attribute. An unquoted value may hold spaces (`to=Ticket Triage`, which
/// workers do write) and runs until the next `name=` or the end of the tag.
const HANDOFF_ATTR_RE = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^"'\s][^"'\n]*?)(?=\s+\w+\s*=|\s*$))/g;

export function parseHandoffs(reply: string): WorkerHandoff[] {
  const out: WorkerHandoff[] = [];
  for (const m of reply.matchAll(HANDOFF_RE)) {
    const attrs: Record<string, string> = {};
    for (const a of (m[1] ?? '').matchAll(HANDOFF_ATTR_RE)) {
      attrs[a[1].toLowerCase()] = (a[2] ?? a[3] ?? a[4] ?? '').trim();
    }
    const to = attrs.to;
    const instruction = m[2]?.trim();
    if (!to || !instruction) continue;
    out.push({ to, instruction, ...(attrs.on ? { on: attrs.on } : {}) });
  }
  return out;
}

/// The recorded output of each step in `run` that declared `hands_off`, with
/// the colleagues it named — the only text a run's handoffs are read from.
export function runHandoffOutputs(run: Pick<FlowRun, 'flowSnapshot' | 'artifacts'>): Array<{ body: string; handsOff: string[] }> {
  return (run.flowSnapshot?.steps ?? []).flatMap((step) => {
    const body = step.handsOff?.length ? run.artifacts?.[step.output]?.body : undefined;
    return body ? [{ body, handsOff: step.handsOff! }] : [];
  });
}

/// A handoff waiting for its day. Held by the engine rather than sent early,
/// because "remind them a week before" sent today is a note the receiver has
/// to carry for a fortnight — which is exactly the failure it was asked to
/// avoid.
export interface HeldHandoff {
  id: string;
  fromId: UUID;
  fromName: string;
  toId: UUID;
  toName: string;
  instruction: string;
  title: string;
  /// When it goes out, epoch ms.
  notBefore: number;
  createdAt: number;
  /// The sender's batch that asked for it, for the journal.
  orchestrationId?: string;
  /// The run that wrote it, when a flow step handed it on.
  runId?: string;
  /// The conversation (a Slack thread) the sender was answering, still told
  /// how it ends once it goes out. `withheld`: the asker there does not manage
  /// the sender, so only that it was taken is told, never the answer.
  /// `announced`: the thread already heard it was sent.
  conversation?: string;
  withheld?: boolean;
  announced?: boolean;
}

/// The whole crew is off: you are on holiday, or simply offline, and nothing
/// should start while nobody is watching. Global rather than a pause on each
/// worker so coming back restores exactly the roster you left — who was on
/// the bench stays there, and nobody you had paused wakes up with the rest.
///
/// While away no scheduled shift starts and no handoff is delivered; they are
/// held, not dropped. Runs already in flight finish. Anything you start by
/// hand still works — you are evidently not away if you are typing.
export interface WorkersAway {
  /// When you went away, epoch ms.
  since: number;
  /// When the crew comes back on its own, epoch ms. Absent means "until I
  /// say so".
  until?: number;
}

/// A return date is a promise to wake the crew, so one in the past (or so
/// far ahead it is surely a typo) is refused rather than silently kept.
export function validateAwayUntil(until: number | undefined, now: number): string | null {
  if (until === undefined) return null;
  if (!Number.isFinite(until)) return 'That return date is not a date.';
  if (until <= now) return 'Pick a return date in the future.';
  if (until - now > WORKER_HANDOFF_MAX_AHEAD_MS) return 'Pick a return date within the next year.';
  return null;
}

/// Furthest ahead a handoff may be held. A date past this is almost always a
/// mis-typed year, and holding it silently would lose it for good.
export const WORKER_HANDOFF_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

/// When a handoff's `on` should arrive: `null` for "now" (absent, or a moment
/// already past), a timestamp to hold it until, or `'invalid'`. A bare date
/// lands at 09:00 local — the start of the day it names, not midnight, when
/// nobody is there to read it.
export function handoffNotBefore(on: string | undefined, now: number): number | null | 'invalid' {
  if (!on) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?$/.exec(on.trim());
  if (!m) return 'invalid';
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const hour = m[4] !== undefined ? Number(m[4]) : 9;
  const minute = m[5] !== undefined ? Number(m[5]) : 0;
  const at = new Date(year, month - 1, day, hour, minute);
  // Date rolls 2026-02-31 over into March; a date that did not survive the
  // round trip was never a real day.
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day || hour > 23) return 'invalid';
  const t = at.getTime();
  if (t <= now) return null;
  if (t - now > WORKER_HANDOFF_MAX_AHEAD_MS) return 'invalid';
  return t;
}

export function stripHandoffs(reply: string): string {
  return reply.replace(HANDOFF_RE, '').trim();
}

/// Resolve what a worker wrote in `to=` against the colleagues it may actually
/// reach. Case- and space-insensitive, because the worker is copying a name
/// out of a prompt block, not quoting an id.
///
/// An ambiguous name resolves to nothing rather than to a guess: two enabled
/// colleagues sharing a name on one project is rare, and picking one of them
/// silently would send real work to a coin flip. Failing loudly puts the
/// clash on the sender's desk where it can be fixed by renaming.
export function resolveHandoffTarget<T extends Pick<Worker, 'id' | 'name'>>(
  to: string,
  targets: T[],
): T | null {
  const wanted = to.trim().toLowerCase();
  if (!wanted) return null;
  const hits = targets.filter((t) => t.name.trim().toLowerCase() === wanted);
  return hits.length === 1 ? hits[0] : null;
}

/// The provenance stamp a worker-owned batch carries.
///
/// One function rather than a literal at each site because the stamp is
/// authority, not decoration: `allowExternalActions` is what waives the
/// runtime's external-effect gate for the batch's child runs, and a call site
/// that forgets it silently re-gates a worker the user already authorized.
/// That is exactly the shape of the bug this replaced — the drafted-flow
/// errand path built its own literal and dropped the capability.
///
/// Absent rather than `false` when the worker has no such authority, matching
/// how the field is persisted: older batches have no key at all, and both read
/// as "ask first".
/// `from` marks an errand a COLLEAGUE sent rather than the user. The receiver
/// plans it identically either way — the stamp exists so the desk can say
/// where it came from, and so the engine can tell a delegated errand apart
/// from a typed one when deciding whether it may delegate onward (it may not).
export function workerOrigin(
  w: Pick<Worker, 'id' | 'name' | 'caps' | 'browser'> & Partial<Pick<Worker, 'trust' | 'flowIds' | 'writesCode'>>,
  task: 'shift' | 'errand',
  errand?: string,
  from?: { workerId: UUID; workerName: string; orchestrationId?: UUID },
): {
  kind: 'worker';
  workerId: UUID;
  workerName: string;
  task: 'shift' | 'errand';
  errand?: string;
  allowExternalActions?: boolean;
  externalActionGrant?: string[];
  browser?: boolean;
  from?: { workerId: UUID; workerName: string; orchestrationId?: UUID };
} {
  return {
    kind: 'worker',
    workerId: w.id,
    workerName: w.name,
    task,
    ...(errand !== undefined ? { errand } : {}),
    ...(w.caps.allowExternalActions ? { allowExternalActions: true } : {}),
    // Trusted with code: writing the pull request (the server then pushes
    // the branch, tested, never to the default) needs no click. On
    // probation it still waits for its manager.
    ...(!w.caps.allowExternalActions && w.trust === 'trusted' && isCodingWorker({ flowIds: w.flowIds ?? [], ...(w.writesCode !== undefined ? { writesCode: w.writesCode } : {}) }) ? { externalActionGrant: [CODING_STEP_GRANT, TICKET_STEP_GRANT, ...(w.caps.continueOpenPrs ? [REPLIES_STEP_GRANT] : [])] } : {}),
    ...(w.browser ? { browser: true } : {}),
    ...(from ? { from } : {}),
  };
}

/// The grant that lets a trusted coding worker's pull-request step through.
export const CODING_STEP_GRANT = 'step:pull-request';
/// And the one that lets it update the ticket once its branch is pushed.
export const TICKET_STEP_GRANT = 'step:ticket-update';
/// And the one that lets it reply on the pull request's comments once its fixes are pushed.
export const REPLIES_STEP_GRANT = 'step:pr-replies';

/// The desk prefix that means "skip the thinking, run the flow on this".
export const DIRECT_RUN_PREFIX = '/run';

/// Split a desk message into a direct-run instruction, or `null` when it is
/// an ordinary errand.
///
/// A worker's planning turn is a judgment call — answer this, or propose it as
/// work — and a manager who has already made that call needs a way to say so.
/// Prompt wording could not carry it: a worker whose job description describes
/// the work reads "answer it" as covering the ask and does the research in the
/// planning turn, skipping the flow that was the point. This prefix is the
/// unambiguous form, which is why it is a literal and not a heuristic.
export function parseDirectRun(message: string): string | null {
  const trimmed = message.trim();
  const head = trimmed.slice(0, DIRECT_RUN_PREFIX.length).toLowerCase();
  if (head !== DIRECT_RUN_PREFIX) return null;
  const rest = trimmed.slice(DIRECT_RUN_PREFIX.length);
  // A bare "/run" is not a direct run, and neither is "/runner": the prefix
  // must be a whole word or the manager typed something else entirely.
  if (rest && !/^\s/.test(rest)) return null;
  const work = rest.trim();
  return work ? work : null;
}

/// How many conversations a worker answers at once unless told otherwise,
/// and the most it may.
export const ANSWERS_AT_ONCE = 3;
export const ANSWERS_AT_ONCE_MAX = 6;
