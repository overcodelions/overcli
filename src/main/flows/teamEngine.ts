// The team engine: runs a team task from brief to finished pack.
//
//   brief ─► planning ─► (questions ─► planning) ─► proposed ─► running ─► review ─► done
//                                                    ▲   │ revise        │ ▲
//                                                    └───┘               ▼ │ continue / retry
//                                                                      waiting
//
// Planning, drafting and synthesis are COORDINATOR turns: one-shot, no tools,
// fed the brief and the shared folder. Member stages commission each assigned
// worker through the worker engine, so a piece of team work is an ordinary
// errand of that worker's — its own funding gate, journal, spend and
// questions — tagged with `origin.team`. This engine watches those batches go
// by (observeEvent) and files each finished piece into the task's shared
// folder, which every later stage reads.
//
// Main decides; the renderer only mirrors `teamUpdate` / `teamTaskUpdate`.

import fs from 'node:fs';
import type { TeamComment } from '../../shared/flows/team';
import { memberReach, type MemberTools } from '../../shared/flows/teamTools';
import { randomUUID } from 'node:crypto';
import { log } from '../diagnostics';
import { checkShortName, normalizeShortName, resolveShortNames } from '../../shared/shortName';
import type { Attachment, Backend, MainToRendererEvent, UUID } from '../../shared/types';
import type { Orchestration } from '../../shared/flows/orchestration';
import type { AdoptedWorktrees } from '../../shared/flows/schema';
import type { Worker } from '../../shared/flows/worker';
import {
  DEFAULT_TEAM_CHECKPOINTS,
  TEAM_COORDINATOR_SYSTEM_PROMPT,
  TEAM_GUIDANCE_MAX,
  TEAM_MAX_HIRES_PER_PLAN,
  TEAM_MAX_MEMBERS,
  TEAM_PLAN_SYSTEM_PROMPT,
  TEAM_ROSTER_SYSTEM_PROMPT,
  buildTeamRosterMessage,
  parseTeamRosterReply,
  unhired,
  buildCoordinatorStageMessage,
  buildMemberStagePrompt,
  buildTeamPlanMessage,
  pastWorkOf,
  isMemberStage,
  handoffSteps,
  orderHandoffByPlan,
  asksForPlan,
  holdsRoomWork,
  shortfall,
  isPieceSettled,
  canSkipStage,
  blocksNewTask,
  isTaskActive,
  piecesActFreely,
  learnStages,
  TEAM_KNOWLEDGE_FILE,
  TEAM_KNOWLEDGE_DAILY_AGE_MS,
  TEAM_KNOWLEDGE_MAX_AGE_MS,
  type TeamKnowledgeRefresh,
  TEAM_LEARN_BUDGET_USD,
  TEAM_MAX_QUESTIONS_KNOWING,
  parsePackReply,
  parsePackUpdate,
  resolveTaskFileRef,
  applyPackUpdate,
  madeDeliverables,
  parsePlanReply,
  safeTeamFileName,
  slugify,
  stageFileName,
  validateTeam,
  type FolderFile,
  type FollowUpSteps,
  type Team,
  type TeamHireRequest,
  type TeamMember,
  type TeamPlanHire,
  type TeamRosterDraft,
  type TeamTaskCode,
  type TeamAssignment,
  type TeamRosterLine,
  type TeamStage,
  type TeamTask,
  type TeamWaitReason,
  TEAM_EARLIER_DIR,
  continuationOf,
} from '../../shared/flows/team';
import {
  ROOM_COORDINATOR_SYSTEM,
  buildCoordinatorAnswerMessage,
  buildMemberRoomPrompt,
  buildPackUpdateMessage,
  buildRoomWrapUpMessage,
  buildRouteMessage,
  conversationMarkdown,
  isPass,
  parseMentions,
  parseRouteReply,
  renderConversation,
  type RoomMember,
  type RoomWork,
} from '../../shared/flows/teamRoom';
import type { TeamHandoff, TeamMessage, TeamSpeaker } from '../../shared/flows/team';
import * as teamsStore from './teamsStore';

/// How much of the shared folder a member's prompt carries. Members can open
/// the files themselves for the rest; the coordinator cannot, so it gets more.
const MEMBER_FOLDER_BUDGET = 60_000;
// About 75k tokens: room for several long pieces whole, inside any model the
// coordinator runs on.
const COORDINATOR_FOLDER_BUDGET = 300_000;
/// Cap on what one member's piece files into the folder.
const PIECE_MAX_CHARS = 200_000;
const SUPPORTING_MAX_CHARS = 20_000;
/// How often, and how much of, a streaming coordinator turn the desk sees.
const PROGRESS_EVERY_MS = 400;
const PROGRESS_TAIL_CHARS = 1_500;

const BACKEND_LABEL: Record<Backend, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  ollama: 'Ollama',
  copilot: 'Copilot',
};

export type TeamInput = Omit<Team, 'id' | 'createdAt' | 'updatedAt'> & { id?: UUID };

export interface TeamStoreDeps {
  loadTeams(): Team[];
  saveTeam(team: Team): void;
  deleteTeam(id: UUID): void;
  loadTasks(): TeamTask[];
  saveTask(task: TeamTask): void;
  deleteTask(id: UUID): void;
  taskDir(taskId: UUID): string;
  writeFile(taskId: UUID, name: string, body: string): void;
  readFile(taskId: UUID, name: string): string | null;
  removeTaskDir(taskId: UUID): void;
  copyIn(taskId: UUID, name: string, sourcePath: string): void;
  writeBytes(taskId: UUID, name: string, bytes: Buffer): void;
  readBytes(taskId: UUID, name: string): Buffer | null;
  pathOf(taskId: UUID, name: string): string;
}

export interface TeamEngineDeps {
  emit: (event: MainToRendererEvent) => void;
  notify: (args: { title: string; body: string }) => void;
  workers: () => Worker[];
  /// What a member's pieces can use; undefined when that can't be read.
  memberTools?: (workerId: UUID) => MemberTools | undefined;
  /// Run one member's piece as that worker's errand (WorkerEngine.commission).
  commission: (
    workerId: UUID,
    args: {
      title: string;
      prompt: string;
      team: { teamId: UUID; teamName: string; taskId: UUID; stage: number };
      /// Where the piece runs, when the task works in a project of its own.
      projectPath?: string;
      /// The grant for external actions on this piece's run, over the
      /// member's own setting (see `Team.piecesAskFirst`).
      allowExternalActions?: boolean;
      /// Outside tools you already approved for this piece's run.
      externalActionGrant?: string[];
      /// A piece that only reads (a learning pass): never needs an OK.
      readOnly?: boolean;
      /// The plan it belongs to was approved, which covers the piece.
      planApproved?: boolean;
      /// Fork the piece off the task branch rather than the project as it is.
      baseBranch?: string;
      /// Work in the task branch's own worktrees instead of forking off it.
      adoptWorktrees?: AdoptedWorktrees;
      mode?: 'piece' | 'full';
      check?: boolean;
    },
  ) => Promise<{ ok: true; orchestrationId: UUID } | { ok: false; error: string }>;
  batch: (id: UUID) => Orchestration | null;
  /// One coordinator turn: no tools, text in, text out.
  coordinatorTurn: (args: {
    system: string;
    message: string;
    cancelKey: string;
    /// The text so far, each time the turn streams more.
    onProgress?: (text: string) => void;
    /// Files you attached, handed to the model as attachments (an image or
    /// a PDF is read as one, not as a file name).
    attachments?: Attachment[];
  }) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  cancelTurn?: (cancelKey: string) => void;
  /// Stop a commissioned batch (work you stopped from the room).
  cancelBatch?: (orchestrationId: UUID) => void;
  /// Hand a running member's run a correction, taken at its next step.
  steer?: (runId: UUID, text: string) => { ok: true } | { ok: false; error: string };
  /// What a member's paused run is waiting on you for, said plainly ("wants
  /// your OK to use bash"); null when nobody needs to act (you held it).
  pauseOf?: (runId: UUID) => string | null;
  /// Tools a member's run was refused because its flow doesn't list them,
  /// and that flow's id; null when it was refused nothing.
  refusedOf?: (runId: UUID) => { tools: string[]; flowId: string } | null;
  /// Add tools to a member's own flow, so its next piece may use them.
  allowTools?: (flowId: string, tools: string[]) => { ok: true } | { ok: false; error: string };
  /// Whether the whole crew is away (WorkerEngine.awayState). While it is,
  /// no stage starts on its own; coming back picks the tasks up again.
  crewAway?: () => boolean;
  /// One member's turn in the room, on that worker's own backend and model.
  /// No tools: it answers from the prompt.
  memberTurn: (args: {
    worker: Worker;
    prompt: string;
    cancelKey: string;
    onProgress?: (text: string) => void;
    attachments?: Attachment[];
  }) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  deliverablesFor: (runId: UUID) => Array<{ name: string; body?: string; sourcePath?: string }>;
  /// Member spend so far, summed over these runs.
  spendForRuns: (runIds: UUID[]) => number;
  /// Hire a new worker for a team: drafted from the job, saved on the crew
  /// with no shifts. Absent, teams cannot hire and plans never propose it.
  hire?: (req: TeamHireRequest) => Promise<{ ok: true; worker: Worker } | { ok: false; error: string }>;
  /// Your projects and workspaces, by name: what a team can work in.
  projects?: () => Array<{ name: string; path: string }>;
  /// The task's shared branch (main/flows/teamBranch.ts). Absent: every
  /// piece forks off the project as it is, as before.
  code?: TeamCodeDeps;
  now?: () => number;
  newId?: () => string;
  store?: TeamStoreDeps;
}

/// Why a task picked up as a new run takes no more talk or work: it all
/// goes to the new task, or the two would each build the same thing.
const CONTINUED_ELSEWHERE = 'This task continued in a new run. Ask there.';

/// The task branch's checkouts, as a piece adopts them.
function taskWorktrees(code: TeamTaskCode): AdoptedWorktrees {
  return {
    branch: code.branch,
    repos: code.repos.map((r) => ({ name: r.name, projectPath: r.projectPath, worktreePath: r.worktreePath })),
  };
}

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export interface TeamCodeDeps {
  /// Cut the task branch in every git repo of `projectPath`. Null: no repo.
  open(args: { taskId: UUID; title: string; projectPath: string; from?: string }): Result<{ code: TeamTaskCode | null }>;
  /// Where a piece's run did its work: a worktree and branch per repo.
  pieceRepos(runId: UUID): Array<{ projectPath: string; worktreePath: string; branchName: string; startedAt?: number }>;
  absorb(args: {
    code: TeamTaskCode;
    piece: Array<{ projectPath: string; worktreePath: string; branchName: string; startedAt?: number }>;
    message: string;
  }): Result<{ merged: string[] }>;
  land(code: TeamTaskCode, repo: TeamTaskCode['repos'][number], subject: string): Result<{ message: string }>;
  /// Push the task branch from one repo; `compareUrl` opens a pull request.
  push?(code: TeamTaskCode, repo: TeamTaskCode['repos'][number], subject: string): Result<{ message: string; compareUrl?: string }>;
  /// Commits on the task branch that each repo's base lacks (null: unknown).
  ahead?(code: TeamTaskCode): Array<number | null>;
  /// Check the task branch out again where its checkout went from disk.
  restore?(code: TeamTaskCode): Promise<Result<{ restored: string[] }>>;
  close(code: TeamTaskCode): void;
}

const realStore: TeamStoreDeps = {
  loadTeams: teamsStore.loadAllTeams,
  saveTeam: teamsStore.saveTeam,
  deleteTeam: teamsStore.deleteTeam,
  loadTasks: teamsStore.loadAllTeamTasks,
  saveTask: teamsStore.saveTeamTask,
  deleteTask: teamsStore.deleteTeamTask,
  taskDir: teamsStore.teamTaskDir,
  writeFile: teamsStore.writeTeamTaskFile,
  readFile: teamsStore.readTeamTaskFile,
  copyIn: teamsStore.copyIntoTeamTask,
  writeBytes: teamsStore.writeTeamTaskBytes,
  readBytes: teamsStore.readTeamTaskBytes,
  pathOf: teamsStore.teamTaskFilePath,
  removeTaskDir: (taskId) => {
    try {
      fs.rmSync(teamsStore.teamTaskDir(taskId), { recursive: true, force: true });
    } catch {
      // best-effort
    }
  },
};

export class TeamEngine {
  private readonly teams = new Map<UUID, Team>();
  private readonly tasks = new Map<UUID, TeamTask>();
  /// Coordinator turns in flight, keyed `<taskId>:<plan|stageIndex>`, so a
  /// re-entrant advance can't start the same turn twice.
  private readonly turning = new Set<string>();
  /// Tasks whose member stage is mid-launch.
  private readonly launching = new Set<UUID>();
  /// Room exchanges you stopped, and the turn each room is waiting on.
  private readonly roomStopped = new Set<UUID>();
  private readonly roomTurnKey = new Map<UUID, string>();
  private readonly store: TeamStoreDeps;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: TeamEngineDeps) {
    this.store = deps.store ?? realStore;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  /// Load from disk and pick up whatever a restart interrupted.
  start(): void {
    for (const team of this.store.loadTeams()) this.teams.set(team.id, team);
    for (const task of this.store.loadTasks()) this.tasks.set(task.id, task);
    for (const task of this.tasks.values()) {
      try {
        this.recover(task);
      } catch (err) {
        log('warn', 'teams', `Could not resume task ${task.id}`, err);
      }
    }
    // A task that ended while the app was closed lets the next one in.
    for (const id of this.teams.keys()) this.startNextTask(id);
    // What teams know, kept a week fresh: checked hourly, and never keeps
    // the process alive by itself.
    const refresh = setInterval(() => this.refreshDue(), 60 * 60 * 1000);
    refresh.unref?.();
  }

  /// Teams whose knowledge is due learn again: a week old for those set to
  /// weekly (the default), a day old for daily; idle (no task going or
  /// queued), and not tried in the last day. Returns the teams it started.
  refreshDue(now = this.now()): UUID[] {
    const started: UUID[] = [];
    for (const team of this.teams.values()) {
      const k = team.knowledge;
      if (!k || k.status !== 'ready' || team.knowledgeRefresh === 'off' || team.disbanded) continue;
      const maxAge = team.knowledgeRefresh === 'daily' ? TEAM_KNOWLEDGE_DAILY_AGE_MS : TEAM_KNOWLEDGE_MAX_AGE_MS;
      if (now - (k.updatedAt ?? 0) < maxAge) continue;
      if (k.triedAt && now - k.triedAt < 24 * 60 * 60 * 1000) continue;
      if ([...this.tasks.values()].some((t) => t.teamId === team.id && (isTaskActive(t.status) || t.status === 'queued'))) continue;
      if (!this.learn(team.id).ok) continue;
      // Tried at this check's time, which is the clock the next check reads.
      const fresh = this.teams.get(team.id);
      if (fresh?.knowledge) this.saveKnowledge(fresh, { ...fresh.knowledge, triedAt: now });
      started.push(team.id);
    }
    return started;
  }

  /// Daily, weekly, or only when someone asks.
  setKnowledgeRefresh(teamId: UUID, mode: TeamKnowledgeRefresh): Result {
    const team = this.teams.get(teamId);
    if (!team) return { ok: false, error: 'That team no longer exists.' };
    const next: Team = { ...team, knowledgeRefresh: mode, updatedAt: this.now() };
    this.teams.set(next.id, next);
    this.store.saveTeam(next);
    this.deps.emit({ type: 'teamUpdate', team: next });
    return { ok: true };
  }

  private recover(task: TeamTask): void {
    this.catchUpRunFiles(task);
    // Tasks from before the counts existed list every repo as changed.
    if (task.code?.repos.some((r) => r.ahead === undefined)) {
      this.countCode(task);
      this.persist(task);
    }
    this.catchUpPackVersions(task);
    if (task.room?.busy) {
      // The turn died with the app. Say so in the room rather than leave a
      // speaker "answering" forever.
      const pack = task.room.busy.doing === 'pack';
      task.room.busy = null;
      const cut = this.pushMessage(
        task,
        { kind: 'coordinator' },
        pack ? 'Updating the pack was interrupted when Overcli closed.' : 'Interrupted when Overcli closed — ask again.',
        { failed: true },
      );
      cut.retry = pack ? 'pack' : 'ask';
      this.persist(task);
    }
    if (task.status === 'planning') {
      void this.plan(task.id);
      return;
    }
    if (task.status !== 'running') return;
    if (unhired(task).length > 0) {
      // A hire that died with the app never reached the crew: start it again.
      for (const h of task.hires ?? []) if (h.status === 'hiring') h.status = 'proposed';
      this.persist(task);
      void this.hireForPlan(task.id);
      return;
    }
    const stage = task.stages[task.stageIndex];
    if (!stage) {
      this.finish(task);
      return;
    }
    if (stage.status !== 'running') {
      this.advance(task.id);
      return;
    }
    if (!isMemberStage(stage.kind)) {
      // The turn died with the app; run it again.
      stage.status = 'pending';
      this.advance(task.id);
      return;
    }
    for (const a of stage.assignments) {
      if (isPieceSettled(a.status)) continue;
      const batch = a.orchestrationId ? this.deps.batch(a.orchestrationId) : null;
      if (batch) this.applyBatch(task, batch);
      else if (a.orchestrationId) {
        a.status = 'failed';
        a.error = 'The run was lost when Overcli closed.';
      }
    }
    if (stage.assignments.some((a) => a.status === 'pending')) {
      void this.launchMemberStage(task.id, task.stageIndex);
      return;
    }
    this.persist(task);
    this.checkStage(task);
  }

  list(): { teams: Team[]; tasks: TeamTask[] } {
    return {
      teams: [...this.teams.values()].sort((a, b) => a.createdAt - b.createdAt),
      tasks: [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt),
    };
  }

  // -------------------------------------------------------------------------
  // Teams
  // -------------------------------------------------------------------------

  save(input: TeamInput): Result<{ team: Team }> {
    const workers = this.deps.workers();
    const members = (input.members ?? []).map((m) => ({ workerId: m.workerId, role: (m.role ?? '').trim() }));
    const draft: Partial<Team> = {
      ...input,
      name: input.name?.trim(),
      purpose: input.purpose?.trim() || undefined,
      members,
      checkpoints: { ...DEFAULT_TEAM_CHECKPOINTS, ...(input.checkpoints ?? {}) },
    };
    const error = validateTeam(draft, workers);
    if (error) return { ok: false, error };
    const prior = input.id ? this.teams.get(input.id) : undefined;
    if (input.id && !prior) return { ok: false, error: 'That team no longer exists.' };
    const now = this.now();
    // Absent from the input: kept. An edit of its members doesn't change who
    // may give it tasks; `audience: undefined` clears the picked ones.
    const whoCanBrief = input.whoCanBrief ?? prior?.whoCanBrief;
    const audience = 'audience' in input ? input.audience : prior?.audience;
    const projectPath = input.projectPath?.trim() || undefined;
    if (projectPath && this.deps.projects && !this.deps.projects().some((p) => p.path === projectPath)) {
      return { ok: false, error: 'That project is no longer in Overcli. Pick another, or let members work in their own.' };
    }
    // Absent from the input: kept; empty: cleared.
    const shortName = input.shortName === undefined ? prior?.shortName : normalizeShortName(input.shortName);
    if (shortName) {
      const bad = checkShortName(shortName);
      if (bad) return { ok: false, error: bad };
      // What each live team goes by today, its own or its initials: a new
      // name never takes over one people already type (`/team pd …`).
      const live = [...this.teams.values()].filter((t) => !t.disbanded).sort((a, b) => a.createdAt - b.createdAt);
      const resolved = resolveShortNames(live);
      const taken = live.find((t) => t.id !== prior?.id && (t.shortName === shortName || resolved.get(t.id) === shortName || t.name.trim().toLowerCase() === shortName));
      if (taken) return { ok: false, error: `${taken.name} already goes by "${shortName}". Pick another short name.` };
    }
    const team: Team = {
      id: prior?.id ?? this.newId(),
      name: draft.name!,
      ...(shortName ? { shortName } : {}),
      purpose: draft.purpose,
      // Absent from the input: an edit that didn't touch it keeps it.
      ...((input.guidance ?? prior?.guidance)?.trim() ? { guidance: (input.guidance ?? prior!.guidance)!.trim().slice(0, TEAM_GUIDANCE_MAX) } : {}),
      ...((input.avatarUrl ?? prior?.avatarUrl) ? { avatarUrl: input.avatarUrl ?? prior!.avatarUrl } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(projectPath && input.ownProjectOnly ? { ownProjectOnly: true } : {}),
      ...(input.piecesAskFirst === false ? { piecesAskFirst: false } : {}),
      ...(whoCanBrief && whoCanBrief !== 'managers' ? { whoCanBrief } : {}),
      ...(audience ? { audience } : {}),
      members,
      budgetUSDPerTask: Math.round(input.budgetUSDPerTask * 100) / 100,
      checkpoints: draft.checkpoints!,
      createdAt: prior?.createdAt ?? now,
      ...(prior ? { updatedAt: now } : {}),
      // What it learned is the team's, not the form's: an edit keeps it.
      ...(prior?.knowledge ? { knowledge: prior.knowledge } : {}),
      ...(prior?.knowledgeRefresh ? { knowledgeRefresh: prior.knowledgeRefresh } : {}),
      ...(prior?.disbanded ? { disbanded: prior.disbanded } : {}),
    };
    this.teams.set(team.id, team);
    this.store.saveTeam(team);
    this.deps.emit({ type: 'teamUpdate', team });
    // Raising the team's budget raises it for the task in flight too: you
    // changed the number because you want this work to go further.
    for (const task of this.tasks.values()) {
      if (task.teamId === team.id && isTaskActive(task.status) && this.liftBudget(task, team)) this.persist(task);
    }
    return { ok: true, team };
  }

  /// Retire a team: its open tasks cancelled, and it takes no more work.
  /// Unlike `remove`, it's kept, and so is every task it ran: what it
  /// delivered stays where people find it. Its members aren't touched.
  disband(id: UUID, by: string): Result<{ cancelled: number }> {
    const team = this.teams.get(id);
    if (!team) return { ok: false, error: 'That team no longer exists.' };
    if (team.disbanded) return { ok: false, error: `${team.name} is already disbanded.` };
    let cancelled = 0;
    for (const task of [...this.tasks.values()]) {
      if (task.teamId === id && isTaskActive(task.status) && this.cancel(task.id).ok) cancelled++;
    }
    const next: Team = { ...this.teams.get(id)!, disbanded: { at: this.now(), by }, updatedAt: this.now() };
    this.teams.set(id, next);
    this.store.saveTeam(next);
    this.deps.emit({ type: 'teamUpdate', team: next });
    return { ok: true, cancelled };
  }

  remove(id: UUID): Result {
    const team = this.teams.get(id);
    if (!team) return { ok: false, error: 'That team no longer exists.' };
    const busy = [...this.tasks.values()].find((t) => t.teamId === id && (t.status === 'running' || t.status === 'planning'));
    if (busy) return { ok: false, error: 'This team is working on a task. Cancel it first.' };
    for (const task of [...this.tasks.values()]) {
      if (task.teamId === id) this.dropTask(task.id);
    }
    this.teams.delete(id);
    this.store.deleteTeam(id);
    this.deps.emit({ type: 'teamDeleted', id });
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Tasks: brief → plan
  // -------------------------------------------------------------------------

  brief(
    teamId: UUID,
    text: string,
    attachments: Attachment[] = [],
    /// Where this task works, over the team's own project. `null`: each
    /// member in their own, whatever the team says.
    projectPath?: string | null,
    opts: {
      requestedBy?: TeamTask['requestedBy'];
      slackThread?: TeamTask['slackThread'];
      forcePlan?: boolean;
      startFrom?: string;
      /// An earlier task this one picks up from: its files come along.
      continueFrom?: { task: TeamTask; conversation: boolean };
    } = {},
  ): Result<{ task: TeamTask }> {
    const team = this.teams.get(teamId);
    if (!team) return { ok: false, error: 'That team no longer exists.' };
    if (team.disbanded) return { ok: false, error: `${team.name} was disbanded.` };
    const brief = text.trim();
    if (!brief) return { ok: false, error: 'Say what you want the team to produce.' };
    // A team busy on another task takes this one next, in the order asked.
    const active = [...this.tasks.values()].find((t) => t.teamId === teamId && blocksNewTask(t));
    const workers = this.deps.workers();
    const invalid = validateTeam(team, workers);
    if (invalid) return { ok: false, error: invalid };
    const benched = this.benched(team, 'start', workers);
    if (benched) return { ok: false, error: benched };

    const workIn = projectPath === undefined ? team.projectPath : projectPath || undefined;
    if (workIn && this.deps.projects && !this.deps.projects().some((p) => p.path === workIn)) {
      return { ok: false, error: 'That project is no longer in Overcli. Pick another for this task.' };
    }
    const now = this.now();
    const id = this.newId();
    const task: TeamTask = {
      id,
      teamId,
      teamName: team.name,
      brief,
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
      ...(opts.slackThread ? { slackThread: opts.slackThread } : {}),
      ...(opts.forcePlan ? { forcePlan: true } : {}),
      ...(workIn ? { projectPath: workIn } : {}),
      ...(opts.startFrom ? { startFrom: opts.startFrom } : {}),
      status: active ? 'queued' : 'planning',
      createdAt: now,
      updatedAt: now,
      stages: [],
      stageIndex: 0,
      spentUSD: 0,
      budgetUSD: team.budgetUSDPerTask,
      folder: this.store.taskDir(id),
      files: [],
    };
    this.tasks.set(id, task);
    const saved = this.saveAttachments(task, attachments);
    if (saved.length > 0) task.attachments = saved;
    if (opts.continueFrom) this.carryOver(task, opts.continueFrom.task, opts.continueFrom.conversation);
    this.writeBrief(task);
    this.shareKnowledge(task, team);
    this.persist(task);
    if (!active) void this.plan(id);
    return { ok: true, task };
  }

  /// What the team knows, in the task's folder, so every member's piece and
  /// every coordinator turn starts from it.
  private shareKnowledge(task: TeamTask, team: Team): void {
    const body = team.knowledge?.body?.trim();
    if (!body) return;
    this.store.writeFile(task.id, 'team-knowledge.md', `# What ${team.name} knows\n\n${body}\n`);
    this.recordFile(task, { name: 'team-knowledge.md', author: 'Team', at: this.now() });
  }

  /// Learn what the team needs to know (`Team.knowledge`): each member, from
  /// its own tools, then the coordinator writes it up. A fixed plan with
  /// nothing to approve; a busy team does it next. Refreshing is the same.
  learn(teamId: UUID, opts: { requestedBy?: TeamTask['requestedBy'] } = {}): Result<{ task: TeamTask }> {
    const team = this.teams.get(teamId);
    if (!team) return { ok: false, error: 'That team no longer exists.' };
    if (team.disbanded) return { ok: false, error: `${team.name} was disbanded.` };
    const workers = this.deps.workers();
    const invalid = validateTeam(team, workers);
    if (invalid) return { ok: false, error: invalid };
    // Every member learns its part: one paused would fail its piece and
    // leave the task waiting on a retry that can't work either.
    const benched = this.benched(team, 'start', workers);
    if (benched) return { ok: false, error: benched };
    const going = [...this.tasks.values()].find((t) => t.teamId === teamId && t.kind === 'learn' && isTaskActive(t.status));
    if (going) return { ok: false, error: `${team.name} is already learning.` };
    const active = [...this.tasks.values()].find((t) => t.teamId === teamId && blocksNewTask(t));
    const now = this.now();
    const id = this.newId();
    const names = new Map(workers.map((w) => [w.id, w.name]));
    const task: TeamTask = {
      id,
      teamId,
      teamName: team.name,
      kind: 'learn',
      brief: `Learn what ${team.name} needs to know.`,
      title: `What ${team.name} knows`,
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
      status: active ? 'queued' : 'running',
      createdAt: now,
      updatedAt: now,
      deliverables: [TEAM_KNOWLEDGE_FILE],
      stages: learnStages(team, names),
      stageIndex: 0,
      spentUSD: 0,
      budgetUSD: Math.min(team.budgetUSDPerTask, TEAM_LEARN_BUDGET_USD),
      folder: this.store.taskDir(id),
      files: [],
    };
    this.tasks.set(id, task);
    this.writeBrief(task);
    this.saveKnowledge(team, { ...(team.knowledge ?? {}), status: 'learning', taskId: id, error: undefined, triedAt: now });
    this.persist(task);
    if (!active) this.advance(id);
    return { ok: true, task };
  }

  /// A task whose follow-ups have sprawled, picked up as a fresh run: the
  /// pack and the shared folder come along under `earlier/`, failed stages
  /// become the new plan's first ask, and the two tasks link to each other.
  continueAsNew(taskId: UUID, text: string, opts: { conversation?: boolean } = {}): Result<{ task: TeamTask }> {
    const from = this.tasks.get(taskId);
    if (!from) return { ok: false, error: 'That task no longer exists.' };
    if (from.continuedAs) return { ok: false, error: 'This task was already continued in a new run.' };
    if (!from.pack) return { ok: false, error: 'Only a task with a pack can be continued.' };
    if (from.status !== 'review' && from.status !== 'done') return { ok: false, error: 'Wait for the running work to finish first.' };
    if (from.room?.busy || from.stages.some((s) => s.status === 'running')) {
      return { ok: false, error: 'Wait for the running work to finish first.' };
    }
    const ask = text.trim() || `Carry on from Pack v${from.pack.version ?? 1}.`;
    const res = this.brief(from.teamId, ask, [], from.projectPath ?? null, {
      ...(from.requestedBy ? { requestedBy: from.requestedBy } : {}),
      ...(from.slackThread ? { slackThread: from.slackThread } : {}),
      ...(from.code?.branch ? { startFrom: from.code.branch } : {}),
      forcePlan: true,
      continueFrom: { task: from, conversation: !!opts.conversation },
    });
    if (!res.ok) return res;
    from.continuedAs = { taskId: res.task.id, ...(from.title ? { title: from.title } : {}), at: this.now() };
    this.persist(from);
    return res;
  }

  /// Copy an earlier task's files into this one under `earlier/`, and note
  /// what it carries.
  private carryOver(task: TeamTask, from: TeamTask, conversation: boolean): void {
    const at = this.now();
    for (const f of from.files) {
      if (f.name === 'team-knowledge.md' || f.name.startsWith(`${TEAM_EARLIER_DIR}/`)) continue;
      const bytes = this.store.readBytes(from.id, f.name);
      if (!bytes) continue;
      const name = `${TEAM_EARLIER_DIR}/${f.name}`;
      try {
        this.store.writeBytes(task.id, name, bytes);
        this.recordFile(task, { name, author: f.author, at });
      } catch (err) {
        log('warn', 'teams', `Could not carry ${f.name} over from ${from.id}`, err);
      }
    }
    const talk = conversation && (from.room?.messages.length ?? 0) > 0;
    if (talk) {
      const name = `${TEAM_EARLIER_DIR}/conversation.md`;
      this.store.writeFile(task.id, name, conversationMarkdown(from.title ?? from.brief, from.room!.messages));
      this.recordFile(task, { name, author: 'Team', at });
    }
    task.continuesFrom = continuationOf(from, talk);
  }

  /// Another go at a task whose result fell short, as a fresh run that knows
  /// what went wrong. That settles the first one.
  tryAgain(taskId: UUID): Result<{ task: TeamTask }> {
    const from = this.tasks.get(taskId);
    if (!from) return { ok: false, error: 'That task no longer exists.' };
    const short = shortfall(from);
    if (!short) return { ok: false, error: 'Only work that fell short can be tried again.' };
    const marker = '\n\nTHE LAST TRY FELL SHORT';
    const ask = `${from.brief.split(marker)[0]}${marker}${short.why ? `: ${short.why}` : '.'} Do it another way: don't repeat what didn't work.`;
    const res = this.continueAsNew(taskId, ask, { conversation: true });
    if (res.ok) {
      from.retriedAs = res.task.id;
      if (from.status === 'review') from.status = 'done';
      this.persist(from);
    }
    return res;
  }

  /// A request the coordinator answered straight away, asked again as work.
  planAsTask(taskId: UUID): Result<{ task: TeamTask }> {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (!task.answered) return { ok: false, error: 'Only an answered question can be planned again.' };
    return this.brief(task.teamId, task.brief, [], task.projectPath ?? null, { ...(task.requestedBy ? { requestedBy: task.requestedBy } : {}), ...(task.slackThread ? { slackThread: task.slackThread } : {}), forcePlan: true });
  }

  private saveKnowledge(team: Team, knowledge: Team['knowledge']): void {
    const next: Team = { ...team, ...(knowledge ? { knowledge } : {}) };
    if (!knowledge) delete next.knowledge;
    if (next.knowledge?.error === undefined) delete next.knowledge?.error;
    this.teams.set(next.id, next);
    this.store.saveTeam(next);
    this.deps.emit({ type: 'teamUpdate', team: next });
  }

  /// A learning pass that ended: done keeps what it wrote; stopped or failed
  /// keeps what the team knew before, and says why.
  private settleLearning(task: TeamTask): void {
    if (task.kind !== 'learn') return;
    const team = this.teams.get(task.teamId);
    if (!team) return;
    const prior = team.knowledge;
    if (task.status === 'done') {
      const file = task.pack?.files.find((f) => f.endsWith(TEAM_KNOWLEDGE_FILE)) ?? task.pack?.files[0];
      const body = file ? this.store.readFile(task.id, file) : null;
      if (body?.trim()) {
        this.saveKnowledge(team, { status: 'ready', body: body.trim(), updatedAt: this.now(), taskId: task.id, ...(prior?.triedAt ? { triedAt: prior.triedAt } : {}) });
        return;
      }
    }
    const why = task.status === 'cancelled' ? 'You stopped it.' : task.error ?? 'It wrote nothing.';
    this.saveKnowledge(team, prior?.body ? { ...prior, status: 'ready', error: `The last refresh didn't finish: ${why}` } : { status: 'failed', taskId: task.id, error: why });
  }

  /// A team with a paused member is on the bench: nothing it's asked starts
  /// or carries on until that member is back, rather than starting and
  /// failing the paused member's piece. Null when every member can work.
  /// `only`: the members whose pieces would run; a paused member with
  /// nothing left to do doesn't hold the rest back.
  private benched(team: Team | undefined, what: 'start' | 'carry on', workers: Worker[] = this.deps.workers(), only?: ReadonlySet<string>): string | null {
    if (!team) return null;
    const paused = team.members
      .filter((m) => !only || only.has(m.workerId))
      .map((m) => workers.find((w) => w.id === m.workerId))
      .filter((w): w is Worker => !!w && !w.enabled);
    if (!paused.length) return null;
    const one = paused.length === 1;
    const names = paused.map((w) => w.name);
    const list = names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return `${team.name} is on the bench: ${list} ${one ? 'is' : 'are'} paused, so this can't ${what}. Resume ${one ? names[0] : 'them'} or take ${one ? names[0] : 'them'} off the team, then try again.`;
  }

  /// The members with a piece still to run in a task's stages from `from`
  /// on; with `failedToo`, the failed pieces a retry would run again.
  private stillToRun(task: TeamTask, from: number, failedToo = false): Set<string> {
    const ids = new Set<string>();
    for (const stage of task.stages.slice(from)) {
      for (const a of stage.assignments) if (!isPieceSettled(a.status) || (failedToo && a.status === 'failed')) ids.add(a.workerId);
    }
    return ids;
  }

  /// The team's next queued task, started once nothing else holds the team.
  /// Members are checked again: one may have been paused since it queued.
  private startNextTask(teamId: UUID): void {
    const tasks = [...this.tasks.values()].filter((t) => t.teamId === teamId);
    if (tasks.some((t) => blocksNewTask(t))) return;
    // Someone already cleared these, so they go first.
    const next = tasks.filter((t) => t.status === 'queued').sort((a, b) => Number(!!b.resumes) - Number(!!a.resumes) || a.createdAt - b.createdAt)[0];
    if (!next) return;
    const team = this.teams.get(teamId);
    const workers = this.deps.workers();
    const invalid = team ? validateTeam(team, workers) : 'That team no longer exists.';
    const paused = team?.members.map((m) => workers.find((w) => w.id === m.workerId)).filter((w): w is Worker => !!w && !w.enabled) ?? [];
    if (invalid || paused.length > 0) {
      // Not started, and said why: it stays first in line until it can start.
      log('info', 'teams', `Queued task ${next.id} can't start yet: ${invalid ?? `${paused.map((w) => w.name).join(', ')} paused`}`);
      return;
    }
    if (next.resumes) {
      const how = next.resumes;
      next.resumes = undefined;
      if (how === 'approved') {
        this.startApproved(next);
        return;
      }
      next.status = 'running';
      this.persist(next);
      this.advance(next.id);
      return;
    }
    if (next.kind === 'learn') {
      next.status = 'running';
      this.persist(next);
      this.advance(next.id);
      return;
    }
    next.status = 'planning';
    this.persist(next);
    void this.plan(next.id);
  }

  answer(taskId: UUID, answers: string[]): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.status !== 'questions') return { ok: false, error: 'There are no questions waiting.' };
    task.answers = (task.questions ?? []).map((_, i) => (answers[i] ?? '').trim());
    task.status = 'planning';
    this.writeBrief(task);
    this.persist(task);
    void this.plan(taskId);
    return { ok: true };
  }

  revise(taskId: UUID, feedback: string): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.status !== 'proposed') return { ok: false, error: 'There is no plan waiting to change.' };
    const note = feedback.trim();
    if (!note) return { ok: false, error: 'Say what to change.' };
    task.revisions = [...(task.revisions ?? []), note];
    task.status = 'planning';
    this.persist(task);
    void this.plan(taskId);
    return { ok: true };
  }

  private async plan(taskId: UUID): Promise<void> {
    const key = `${taskId}:plan`;
    if (this.turning.has(key)) return;
    this.turning.add(key);
    try {
      let repair: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const task = this.tasks.get(taskId);
        const team = task ? this.teams.get(task.teamId) : undefined;
        if (!task || task.status !== 'planning') return;
        if (!team) {
          this.fail(task, 'The team was deleted.');
          return;
        }
        const roster = this.roster(team);
        const allowQuestions = team.checkpoints.askFirst && !task.answers && !(task.revisions?.length);
        const allowAnswer = !task.forcePlan && task.kind !== 'learn' && !(task.revisions?.length);
        const knowledge = team.knowledge?.body?.trim() ? { body: team.knowledge.body, updatedAt: team.knowledge.updatedAt } : undefined;
        const maxHires = this.deps.hire ? Math.max(0, Math.min(TEAM_MAX_HIRES_PER_PLAN, TEAM_MAX_MEMBERS - roster.length)) : 0;
        const message = buildTeamPlanMessage({
          teamName: team.name,
          purpose: team.purpose,
          guidance: team.guidance,
          roster,
          brief: task.brief,
          allowQuestions,
          questions: task.questions,
          answers: task.answers,
          revisions: task.revisions,
          previousPlan: task.stages.length > 0 ? task : undefined,
          budgetUSD: task.budgetUSD,
          maxHires,
          project: task.projectPath ? this.projectName(task.projectPath) : undefined,
          repair,
          ...(knowledge ? { knowledge } : {}),
          pastWork: pastWorkOf([...this.tasks.values()].filter((t) => t.teamId === task.teamId), task.id),
          allowAnswer,
          ...(task.continuesFrom ? { continuesFrom: task.continuesFrom } : {}),
        });
        const res = await this.deps.coordinatorTurn({
          system: TEAM_PLAN_SYSTEM_PROMPT,
          message,
          cancelKey: `team:${taskId}:plan`,
          onProgress: this.progressFor(taskId, null),
          attachments: this.loadAttachments(task, task.attachments),
        });
        const fresh = this.tasks.get(taskId);
        if (!fresh || fresh.status !== 'planning') return;
        if (!res.ok) {
          this.fail(fresh, `The coordinator could not plan: ${res.error}`);
          return;
        }
        const reply = parsePlanReply(res.text, roster, { allowQuestions, maxHires, allowAnswer, maxQuestions: knowledge ? TEAM_MAX_QUESTIONS_KNOWING : undefined });
        if (reply.kind === 'answer') {
          this.answerDirectly(fresh, reply.answer);
          return;
        }
        if (reply.kind === 'error') {
          repair = reply.error;
          log('warn', 'teams', `Plan for ${taskId} unusable (attempt ${attempt + 1}): ${reply.error}`);
          continue;
        }
        if (reply.kind === 'questions') {
          fresh.status = 'questions';
          fresh.questions = reply.questions;
          fresh.planNote = reply.note || undefined;
          this.persist(fresh);
          this.deps.notify({ title: `${fresh.teamName} has questions`, body: reply.questions[0] });
          return;
        }
        fresh.title = reply.title;
        fresh.planNote = reply.note || undefined;
        fresh.deliverables = reply.deliverables;
        fresh.stages = reply.stages;
        fresh.hires = reply.hires.length > 0 ? reply.hires : undefined;
        fresh.stageIndex = 0;
        fresh.error = undefined;
        fresh.selfStarted = undefined;
        // Read again: the setting may have changed while it was planning.
        // Hiring is always someone's call, so a plan that hires waits.
        const current = this.teams.get(fresh.teamId);
        if (current && !asksForPlan(current.checkpoints) && !fresh.hires && !this.benched(current, 'start')) {
          fresh.selfStarted = true;
          this.deps.notify({ title: `${fresh.teamName} started`, body: `${reply.title} · ${reply.stages.length} stages` });
          this.startOrQueue(fresh);
          return;
        }
        fresh.status = 'proposed';
        this.persist(fresh);
        this.deps.notify({
          title: `${fresh.teamName} has a plan`,
          body: `${reply.title} · ${reply.stages.length} stages${reply.hires.length > 0 ? ` · hires ${joinNames(reply.hires.map((h) => h.name))}` : ''}`,
        });
        return;
      }
      const task = this.tasks.get(taskId);
      if (task && task.status === 'planning') this.fail(task, `The coordinator's plan could not be used: ${repair}`);
    } catch (err) {
      const task = this.tasks.get(taskId);
      if (task && task.status === 'planning') this.fail(task, `Planning failed: ${String(err)}`);
    } finally {
      this.turning.delete(key);
    }
  }

  /// The coordinator answered from what the team knows: the answer is the
  /// whole of it, filed as the pack, and the task is done. Nothing ran.
  private answerDirectly(task: TeamTask, answer: string): void {
    const at = this.now();
    this.store.writeFile(task.id, 'pack/answer.md', `${answer.trim()}\n`);
    this.recordFile(task, { name: 'pack/answer.md', author: 'Coordinator', at });
    task.title = task.title ?? (task.brief.length > 80 ? `${task.brief.slice(0, 79)}…` : task.brief);
    task.answered = true;
    task.pack = { summary: answer.trim(), files: ['pack/answer.md'] };
    task.status = 'done';
    task.finishedAt = at;
    this.persist(task);
    this.deps.notify({ title: `${task.teamName} answered`, body: answer.trim().slice(0, 180) });
  }

  private roster(team: Team): TeamRosterLine[] {
    const workers = this.deps.workers();
    return team.members.flatMap((m) => {
      const w = workers.find((x) => x.id === m.workerId);
      if (!w) return [];
      const has = this.deps.memberTools?.(w.id);
      return [{
        ...(has ? { reach: memberReach(has, w.jobDescription), ...(has.problems?.length ? { problems: has.problems } : {}) } : {}),
        workerId: w.id,
        name: w.name,
        role: m.role,
        jobDescription: w.jobDescription,
        backend: w.heartbeatBackend ? BACKEND_LABEL[w.heartbeatBackend] : undefined,
      }];
    });
  }

  // -------------------------------------------------------------------------
  // Tasks: run
  // -------------------------------------------------------------------------

  /// `queued`: the team is on another task now, so this one goes next.
  approve(taskId: UUID): Result<{ queued?: boolean }> {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.status !== 'proposed') return { ok: false, error: 'There is no plan waiting for approval.' };
    const benched = this.benched(this.teams.get(task.teamId), 'start');
    if (benched) return { ok: false, error: benched };
    return this.startOrQueue(task) ? { ok: true } : { ok: true, queued: true };
  }

  /// Start a plan that's cleared to run, or put it next in line when the
  /// team is on another task. True when it started.
  private startOrQueue(task: TeamTask): boolean {
    if (this.teamAtWork(task)) {
      task.resumes = 'approved';
      task.status = 'queued';
      this.persist(task);
      return false;
    }
    this.startApproved(task);
    return true;
  }

  /// Whether another of the team's tasks is doing work now. One thinking
  /// about a plan doesn't count: that's a short turn, and nothing it does
  /// gets in this one's way.
  private teamAtWork(task: TeamTask): boolean {
    return [...this.tasks.values()].some((t) => t.id !== task.id && t.teamId === task.teamId && t.status !== 'planning' && blocksNewTask(t));
  }

  private startApproved(task: TeamTask): void {
    task.status = 'running';
    task.stageIndex = 0;
    this.openCode(task);
    this.persist(task);
    // Approving a plan that hires approves the hires: they join the crew,
    // then the first stage runs.
    if (unhired(task).length > 0) void this.hireForPlan(task.id);
    else this.advance(task.id);
  }

  /// Hire the members the approved plan needs, then start it. A hire that
  /// fails holds the task until you retry it or carry on without them.
  private async hireForPlan(taskId: UUID): Promise<void> {
    const key = `${taskId}:hire`;
    if (this.turning.has(key)) return;
    this.turning.add(key);
    try {
      const task = this.tasks.get(taskId);
      if (!task || task.status !== 'running') return;
      const team = this.teams.get(task.teamId);
      if (!team) {
        this.fail(task, 'The team was deleted.');
        return;
      }
      const hire = this.deps.hire;
      const todo = unhired(task);
      if (!hire) {
        this.wait(task, 'failed', `Could not hire ${joinNames(todo.map((h) => h.name))}: hiring is not available.`);
        return;
      }
      for (const h of todo) {
        h.status = 'hiring';
        h.error = undefined;
      }
      this.persist(task);
      await Promise.all(
        todo.map(async (h) => {
          let res: Awaited<ReturnType<typeof hire>>;
          try {
            const projectPath = task.projectPath ?? team.projectPath;
            res = await hire({
              job: h.job,
              role: h.role,
              teamName: team.name,
              teamId: team.id,
              purpose: team.purpose,
              ...(projectPath ? { projectPath, projectName: this.projectName(projectPath) } : {}),
            });
          } catch (err) {
            res = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          const fresh = this.tasks.get(taskId);
          const entry = fresh?.hires?.find((x) => x.key === h.key);
          if (!fresh || !entry) return;
          if (!res.ok) {
            entry.status = 'failed';
            entry.error = res.error;
          } else {
            entry.status = 'hired';
            entry.workerId = res.worker.id;
            this.placeHire(fresh, entry, res.worker);
          }
          this.persist(fresh);
        }),
      );
      const fresh = this.tasks.get(taskId);
      if (!fresh || fresh.status !== 'running') return;
      const failed = (fresh.hires ?? []).filter((h) => h.status === 'failed');
      if (failed.length > 0) {
        this.wait(fresh, 'failed', `Could not hire ${joinNames(failed.map((h) => h.name))}: ${failed[0].error ?? 'unknown error'}`);
        return;
      }
      this.advance(taskId);
    } finally {
      this.turning.delete(key);
    }
  }

  /// A plan hire is on the crew now: put them on the team, and give their
  /// assignments their real id and name.
  private placeHire(task: TeamTask, hire: TeamPlanHire, worker: Worker): void {
    for (const stage of task.stages) {
      for (const a of stage.assignments) {
        if (a.workerId !== hire.key) continue;
        a.workerId = worker.id;
        a.workerName = worker.name;
      }
    }
    const team = this.teams.get(task.teamId);
    if (!team || team.members.some((m) => m.workerId === worker.id) || team.members.length >= TEAM_MAX_MEMBERS) return;
    const next: Team = { ...team, members: [...team.members, { workerId: worker.id, role: hire.role }], updatedAt: this.now() };
    this.teams.set(next.id, next);
    this.store.saveTeam(next);
    this.deps.emit({ type: 'teamUpdate', team: next });
  }

  /// Carry on from a `waiting` task: past a checkpoint, past the budget with
  /// more money, or past a stage that failed (keeping what did finish).
  continueTask(taskId: UUID, opts: { extraBudgetUSD?: number } = {}): Result<{ queued?: boolean }> {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.status !== 'waiting' || !task.waiting) return { ok: false, error: 'This task is not waiting on you.' };
    // Past a failure the stage that failed is left behind, its failed
    // members' pieces with it: only the pieces after it have to run.
    const from = task.waiting.reason === 'failed' ? task.stageIndex + 1 : task.stageIndex;
    const benched = this.benched(this.teams.get(task.teamId), 'carry on', undefined, this.stillToRun(task, from));
    if (benched) return { ok: false, error: benched };
    const stage = task.stages[task.stageIndex];
    switch (task.waiting.reason) {
      case 'checkpoint':
        task.checkpointCleared = task.stageIndex;
        break;
      case 'away':
        // You started it yourself: this stage goes, the next one holds again.
        task.awayCleared = task.stageIndex;
        break;
      case 'budget': {
        const extra = opts.extraBudgetUSD ?? 0;
        if (!(extra > 0)) return { ok: false, error: 'Add to the budget to continue.' };
        task.budgetUSD = Math.round((task.budgetUSD + extra) * 100) / 100;
        break;
      }
      case 'failed':
        if (stage?.assignments.some((a) => a.mergeConflict)) {
          // Carry on without the changes that would not merge: the pieces'
          // write-ups stay in the shared folder; their code stays on their
          // own branches.
          for (const a of stage.assignments) a.mergeConflict = undefined;
          stage.status = 'done';
          stage.finishedAt = this.now();
          task.stageIndex += 1;
          break;
        }
        if (unhired(task).length > 0) {
          const dropped = this.dropHires(task);
          if (dropped) return { ok: false, error: dropped };
          break;
        }
        if (!stage) break;
        if (stage.kind === 'synthesize') return { ok: false, error: 'The final pack has to be written — retry it instead.' };
        // Keep whatever finished and move on without the rest.
        stage.status = stage.assignments.some((a) => a.status === 'done') || stage.file ? 'done' : 'failed';
        stage.finishedAt = this.now();
        task.stageIndex += 1;
        break;
    }
    task.waiting = undefined;
    // The team moved on to another task while this one waited: it goes next.
    if (!task.stages[task.stageIndex]?.fromRoom && this.teamAtWork(task)) {
      task.resumes = 'carryOn';
      task.status = 'queued';
      this.persist(task);
      return { ok: true, queued: true };
    }
    task.status = 'running';
    this.persist(task);
    this.advance(taskId);
    return { ok: true };
  }

  /// Run a failed stage's failed pieces again, or a failed plan again.
  retry(taskId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    // A plan made again is for the whole team; a stage run again, for the
    // members whose pieces run again and the ones after.
    const replan = task.status === 'failed' && task.stages.length === 0;
    const benched = this.benched(this.teams.get(task.teamId), 'carry on', undefined, replan ? undefined : this.stillToRun(task, task.stageIndex, true));
    if (benched) return { ok: false, error: benched };
    if (replan) {
      task.status = 'planning';
      task.error = undefined;
      this.persist(task);
      void this.plan(taskId);
      return { ok: true };
    }
    if (task.status !== 'waiting' || task.waiting?.reason !== 'failed') {
      return { ok: false, error: 'Nothing here has failed.' };
    }
    const clashing = task.stages[task.stageIndex]?.assignments.filter((a) => a.mergeConflict) ?? [];
    if (clashing.length > 0) {
      // You resolved it by hand (or want another go): merge again. A merge
      // you finished yourself leaves nothing new to merge, which clears it.
      const stage = task.stages[task.stageIndex];
      for (const a of clashing) {
        a.mergeConflict = undefined;
        this.absorbPiece(task, stage, a);
      }
      task.waiting = undefined;
      task.status = 'running';
      this.persist(task);
      this.checkStage(task);
      return { ok: true };
    }
    if (unhired(task).length > 0) {
      for (const h of task.hires ?? []) if (h.status === 'failed') h.status = 'proposed';
      task.waiting = undefined;
      task.status = 'running';
      this.persist(task);
      void this.hireForPlan(taskId);
      return { ok: true };
    }
    const stage = task.stages[task.stageIndex];
    if (!stage) return { ok: false, error: 'Nothing here has failed.' };
    stage.error = undefined;
    for (const a of stage.assignments) {
      if (a.status !== 'failed') continue;
      a.status = 'pending';
      a.error = undefined;
      a.orchestrationId = undefined;
      a.runId = undefined;
    }
    stage.status = 'pending';
    task.waiting = undefined;
    task.status = 'running';
    this.persist(task);
    this.advance(taskId);
    return { ok: true };
  }

  /// Run one member's failed piece of the current stage again, now — while
  /// the rest of the stage is still working, or after it stopped to ask.
  retryPiece(taskId: UUID, workerId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    const stage = task.stages[task.stageIndex];
    const a = stage?.assignments.find((x) => x.workerId === workerId);
    if (!stage || !a || !isMemberStage(stage.kind)) return { ok: false, error: 'That member has no piece in the current stage.' };
    if (a.status !== 'failed') return { ok: false, error: `${a.workerName}'s piece hasn't failed.` };
    const benched = this.benched(this.teams.get(task.teamId), 'carry on', undefined, new Set([workerId]));
    if (benched) return { ok: false, error: benched };
    if (task.status !== 'running' && !(task.status === 'waiting' && task.waiting?.reason === 'failed')) return { ok: false, error: 'This task isn’t running.' };
    a.status = 'pending';
    a.error = undefined;
    a.orchestrationId = undefined;
    a.runId = undefined;
    stage.error = undefined;
    if (task.status === 'waiting') {
      task.waiting = undefined;
      task.status = 'running';
    }
    this.persist(task);
    void this.launchMemberStage(taskId, task.stageIndex);
    return { ok: true };
  }

  /// You said something about the work: on a passage of a file, on the
  /// questions or plan, or to one member. It's kept, so every later piece
  /// and the pack are briefed with it, and acted on now where it can be:
  /// a plan waiting on you is re-planned, a running member is told, and
  /// once the pack is written it goes to the team conversation.
  comment(taskId: UUID, input: { text: string; file?: string; quote?: string; about?: 'questions' | 'plan' | 'coordinator'; workerId?: UUID }): Result<{ comment: TeamComment }> {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    const text = input.text?.trim() ?? '';
    if (!text) return { ok: false, error: 'Write the comment.' };
    const team = this.teams.get(task.teamId);
    const member = input.workerId ? this.roster(team!).find((m) => m.workerId === input.workerId) : undefined;
    if (input.workerId && !member) return { ok: false, error: 'That worker isn’t on this team.' };
    const comment: TeamComment = {
      id: this.newId(),
      at: this.now(),
      text: text.slice(0, 4000),
      ...(input.file ? { file: input.file.slice(0, 300) } : {}),
      ...(input.quote?.trim() ? { quote: input.quote.trim().slice(0, 1000) } : {}),
      ...(input.about ? { about: input.about } : {}),
      ...(member ? { workerId: member.workerId, workerName: member.name } : {}),
      outcome: 'queued',
    };
    task.comments = [...(task.comments ?? []), comment].slice(-100);
    const where = comment.file ? `On ${comment.file}${comment.quote ? ` (“${comment.quote.slice(0, 160)}”)` : ''}: ` : comment.about ? `On the ${comment.about}: ` : '';
    const said = `${where}${member ? `For ${member.name}: ` : ''}${text}`;
    if (task.status === 'proposed') {
      this.persist(task);
      const res = this.revise(taskId, said);
      if (!res.ok) return res;
      comment.outcome = 'replanned';
    } else if (task.status === 'review' || task.status === 'done') {
      this.persist(task);
      const res = this.roomAsk(taskId, said);
      if (!res.ok) return res;
      comment.outcome = res.queued ? 'waiting' : 'asked';
    } else if (member && (task.status === 'running' || task.status === 'waiting')) {
      const a = task.stages[task.stageIndex]?.assignments.find((x) => x.workerId === member.workerId);
      if (a?.runId && a.status === 'running' && this.deps.steer?.(a.runId, `From the person who asked for this task: ${said}`).ok) comment.outcome = 'steered';
    }
    this.persist(task);
    return { ok: true, comment };
  }

  /// Start one member's piece of the current stage again, with what you
  /// said to it: a finished piece is replaced, a running one stopped first.
  redoPiece(taskId: UUID, workerId: UUID, note?: string): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    const stage = task.stages[task.stageIndex];
    const a = stage?.assignments.find((x) => x.workerId === workerId);
    if (!stage || !a || !isMemberStage(stage.kind)) return { ok: false, error: 'That member has no piece in the current stage.' };
    if (task.status !== 'running' && !(task.status === 'waiting' && (task.waiting?.reason === 'failed' || task.waiting?.reason === 'checkpoint'))) {
      return { ok: false, error: 'Only a piece of the stage that’s running can be done again.' };
    }
    // Always on the record, so the coordinator and later stages know the
    // piece changed, and why when you said.
    const said = note?.trim() ? note.trim() : `Redo your piece of "${stage.title}".`;
    const res = this.comment(taskId, { text: said, workerId });
    if (!res.ok) return res;
    res.comment.outcome = 'redo';
    res.comment.text = `${a.workerName}'s piece of "${stage.title}" was done again, so use the new version${note?.trim() ? `. What was asked: ${note.trim()}` : '.'}`;
    if (a.status === 'running' && a.orchestrationId) this.deps.cancelBatch?.(a.orchestrationId);
    a.status = 'pending';
    a.error = undefined;
    a.orchestrationId = undefined;
    a.runId = undefined;
    stage.error = undefined;
    stage.status = 'running';
    if (task.status === 'waiting') {
      task.waiting = undefined;
      task.status = 'running';
    }
    this.persist(task);
    void this.launchMemberStage(taskId, task.stageIndex);
    return { ok: true };
  }

  /// Drop one member's piece of a stage that has not finished — before it
  /// starts, or by stopping its run — and carry on without it. For when a
  /// piece turns out to repeat work the team already has.
  skipPiece(taskId: UUID, stageIndex: number, workerId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (!canSkipStage(task, stageIndex)) return { ok: false, error: 'That stage can no longer be skipped.' };
    const stage = task.stages[stageIndex];
    const a = stage.assignments.find((x) => x.workerId === workerId);
    if (!a) return { ok: false, error: 'That member has no piece in this stage.' };
    if (isPieceSettled(a.status)) return { ok: false, error: `${a.workerName}'s piece has already ended.` };
    this.dropPiece(a);
    if (stageIndex === task.stageIndex && stage.status === 'running') {
      this.persist(task);
      this.checkStage(task);
      return { ok: true };
    }
    // A stage that has not started: with nobody left on it, it will not.
    if (stage.assignments.every((x) => x.status === 'skipped')) return this.skipStage(taskId, stageIndex);
    this.persist(task);
    return { ok: true };
  }

  /// Drop a whole stage that has not finished. Pieces already in are kept;
  /// anything still running is stopped. The final pack cannot be skipped.
  skipStage(taskId: UUID, stageIndex: number): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (!canSkipStage(task, stageIndex)) return { ok: false, error: 'That stage can no longer be skipped.' };
    const stage = task.stages[stageIndex];
    if (!isMemberStage(stage.kind)) this.deps.cancelTurn?.(`team:${taskId}:${stageIndex}`);
    for (const a of stage.assignments) {
      if (!isPieceSettled(a.status)) this.dropPiece(a);
    }
    stage.status = stage.assignments.some((a) => a.status === 'done') ? 'done' : 'skipped';
    stage.finishedAt = this.now();
    if (stageIndex === task.stageIndex) {
      // Waiting at this stage's checkpoint or budget gate is waiting on a
      // stage that is no longer happening; the next one gates itself.
      task.waiting = undefined;
      task.status = 'running';
      task.stageIndex += 1;
      this.persist(task);
      this.advance(taskId);
      return { ok: true };
    }
    this.persist(task);
    return { ok: true };
  }

  private dropPiece(a: TeamAssignment): void {
    if (a.orchestrationId) this.deps.cancelBatch?.(a.orchestrationId);
    a.status = 'skipped';
    a.error = undefined;
  }

  cancel(taskId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (!isTaskActive(task.status)) return { ok: false, error: 'This task has already ended.' };
    this.deps.cancelTurn?.(`team:${taskId}:plan`);
    this.deps.cancelTurn?.(`team:${taskId}:${task.stageIndex}`);
    const stage = task.stages[task.stageIndex];
    if (stage?.fromRoom && task.pack) {
      // Stopping work handed off from the room stops that work, not the
      // task: the pack and the room are still there.
      for (const a of stage.assignments) {
        if (isPieceSettled(a.status)) continue;
        a.status = 'failed';
        a.error = 'You stopped it.';
        if (a.orchestrationId) this.deps.cancelBatch?.(a.orchestrationId);
      }
      stage.status = stage.assignments.some((a) => a.status === 'done') ? 'done' : 'failed';
      stage.finishedAt = this.now();
      this.reportRoomWork(task, stage);
      // Stop stops the whole hand-off, not just the step running now.
      this.skipLaterSteps(task, stage, 'you stopped the work');
      // You stopped the work: what was queued behind it waits for you.
      for (const m of task.room?.messages ?? []) {
        if (m.handoff?.status === 'queued') m.handoff.status = 'proposed';
      }
      task.stageIndex += 1;
      task.waiting = undefined;
      task.status = 'review';
      this.persist(task);
      return { ok: true };
    }
    // Stopping the task stops its pieces: a run left going would keep
    // spending, and its work would still land on the task branch.
    for (const s of task.stages) {
      for (const a of s.assignments) {
        if (isPieceSettled(a.status)) continue;
        a.status = 'failed';
        a.error = 'You cancelled the task.';
        if (a.orchestrationId) this.deps.cancelBatch?.(a.orchestrationId);
      }
      if (s.status === 'running' || s.status === 'pending') {
        s.status = s.assignments.some((a) => a.status === 'done') ? 'done' : 'failed';
        s.finishedAt = s.finishedAt ?? this.now();
      }
    }
    task.status = 'cancelled';
    task.waiting = undefined;
    task.finishedAt = this.now();
    this.persist(task);
    this.settleLearning(task);
    return { ok: true };
  }

  /// You read the pack and are happy with it.
  accept(taskId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.status !== 'review') return { ok: false, error: 'There is no pack waiting for review.' };
    task.status = 'done';
    task.packAccepted = true;
    task.finishedAt = task.finishedAt ?? this.now();
    this.persist(task);
    return { ok: true };
  }

  deleteTask(taskId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.status === 'running' || task.status === 'planning') {
      return { ok: false, error: 'Cancel the task before deleting it.' };
    }
    this.dropTask(taskId);
    return { ok: true };
  }

  /// A task file's absolute path, for the host to open — only for files the
  /// task actually recorded.
  filePath(taskId: UUID, name: string): string | null {
    const task = this.tasks.get(taskId);
    if (!task?.files.some((f) => f.name === name)) return null;
    return this.store.pathOf(taskId, name);
  }

  /// The task's shared folder, for the host to reveal.
  folderOf(taskId: UUID): string | null {
    const task = this.tasks.get(taskId);
    return task ? this.store.taskDir(taskId) : null;
  }

  readFile(taskId: UUID, name: string): Result<{ body: string }> {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (!task.files.some((f) => f.name === name)) return { ok: false, error: 'No such file in this task.' };
    const body = this.store.readFile(taskId, name);
    if (body === null) return { ok: false, error: 'The file could not be read.' };
    return { ok: true, body };
  }

  private dropTask(taskId: UUID): void {
    const code = this.tasks.get(taskId)?.code;
    if (code) {
      try {
        this.deps.code?.close(code);
      } catch (err) {
        log('warn', 'teams', `Could not take down task ${taskId}'s worktrees`, err);
      }
    }
    this.tasks.delete(taskId);
    this.store.deleteTask(taskId);
    this.store.removeTaskDir(taskId);
    this.deps.emit({ type: 'teamTaskDeleted', id: taskId });
  }

  /// Move a running task forward as far as it can go without waiting.
  private advance(taskId: UUID): void {
    for (;;) {
      const task = this.tasks.get(taskId);
      if (!task || task.status !== 'running') return;
      // Nothing runs before the plan's hires are on the crew.
      if (unhired(task).length > 0) return;
      const stage = task.stages[task.stageIndex];
      if (!stage) {
        this.finish(task);
        return;
      }
      if (stage.status === 'done' || stage.status === 'failed' || stage.status === 'skipped') {
        task.stageIndex += 1;
        continue;
      }
      if (stage.status === 'running') return;

      // pending: the gates first.
      const team = this.teams.get(task.teamId);
      if (!team) {
        this.fail(task, 'The team was deleted.');
        return;
      }
      if (
        stage.kind === 'challenge' &&
        team.checkpoints.reviewBeforeChallenge &&
        task.checkpointCleared !== task.stageIndex &&
        task.stageIndex > 0
      ) {
        this.wait(task, 'checkpoint', `Look over the work so far before ${stage.assignments.map((a) => a.workerName).join(' and ')} challenges it.`);
        return;
      }
      this.liftBudget(task, team);
      task.spentUSD = this.spent(task);
      if (task.spentUSD >= task.budgetUSD) {
        this.wait(task, 'budget', `Spent $${task.spentUSD.toFixed(2)} of the $${task.budgetUSD.toFixed(2)} budget. Add more to continue.`);
        return;
      }

      // Crew away: nothing starts with nobody watching. Held without a
      // notification — you are away — and picked up by `crewBack`.
      if (this.deps.crewAway?.() && task.awayCleared !== task.stageIndex) {
        task.status = 'waiting';
        task.waiting = { reason: 'away', message: `The crew is away. "${stage.title}" starts when you're back, or start it now.` };
        this.persist(task);
        return;
      }

      if (isMemberStage(stage.kind)) void this.launchMemberStage(taskId, task.stageIndex);
      else void this.runCoordinatorStage(taskId, task.stageIndex);
      return;
    }
  }

  private async launchMemberStage(taskId: UUID, index: number): Promise<void> {
    const task = this.tasks.get(taskId);
    const team = task ? this.teams.get(task.teamId) : undefined;
    const stage = task?.stages[index];
    if (!task || !team || !stage || this.launching.has(taskId)) return;
    this.launching.add(taskId);
    try {
      stage.status = 'running';
      stage.startedAt = stage.startedAt ?? this.now();
      this.persist(task);
      // Work handed off from the room reads the pack too: it is what the
      // conversation was about.
      const files = stage.fromRoom ? [...this.packFiles(task), ...this.folderFiles(task)] : this.folderFiles(task);
      const steps = this.followUpSteps(task, index);
      const followUp = stage.fromRoom
        ? {
            conversation: renderConversation(task.room?.messages ?? [], 20_000),
            madeFiles: task.files.filter((f) => f.name.startsWith('files/')).map((f) => f.name),
            ...(steps ? { steps } : {}),
          }
        : undefined;
      const workers = this.deps.workers();
      const project = task.projectPath ? { name: this.projectName(task.projectPath), path: task.projectPath } : undefined;
      // A piece with the stage to itself works in the task's own checkout,
      // which may have gone from disk since the last stage: check it out
      // again from the task branch rather than fail the piece at launch.
      if (task.code && stage.assignments.length === 1 && this.deps.code?.restore) {
        const back = await this.deps.code.restore(task.code);
        if (!back.ok) log('warn', 'teams', `${task.title ?? taskId}: ${back.error}`);
        else if (back.restored.length) log('info', 'teams', `${task.title ?? taskId}: checked ${task.code.branch} out again in ${back.restored.join(', ')}.`);
      }
      for (const a of stage.assignments) {
        // Cancelled mid-launch: nothing more is commissioned.
        if (this.tasks.get(taskId) !== task || task.status !== 'running') break;
        if (a.status !== 'pending') continue;
        const member = team.members.find((m) => m.workerId === a.workerId);
        const prompt = buildMemberStagePrompt({
          workerId: a.workerId,
          ...(followUp ? { followUp: { ...followUp, ownFilesDir: `files/${slugify(a.workerName, 20)}/` } } : {}),
          teamName: team.name,
          task,
          stageNumber: index + 1,
          stageCount: task.stages.length,
          stage,
          role: member?.role ?? '',
          ask: a.ask,
          teammates: this.roster(team)
            .filter((m) => m.workerId !== a.workerId)
            .map((m) => ({ name: m.name, role: m.role })),
          folder: task.folder,
          files,
          budget: MEMBER_FOLDER_BUDGET,
          ...(task.code ? { code: { branch: task.code.branch } } : {}),
          ...(project && project.path !== workers.find((w) => w.id === a.workerId)?.projectPath
            ? {
                project: {
                  ...project,
                  usual: this.projectName(workers.find((w) => w.id === a.workerId)?.projectPath ?? '') || undefined,
                },
              }
            : {}),
        });
        // Marked running before the call: the batch's first update can
        // arrive while it is still in flight.
        a.status = 'running';
        const res = await this.deps.commission(a.workerId, {
          title: stage.title,
          prompt,
          team: { teamId: team.id, teamName: team.name, taskId, stage: index },
          ...(task.projectPath ? { projectPath: task.projectPath } : {}),
          // The grant only when you turned "ask first" off, and never for work
          // the room handed off or a plan nobody approved: those started on
          // the model's say-so.
          ...(piecesActFreely(team) && !stage.fromRoom && !task.selfStarted ? { allowExternalActions: true } : {}),
          ...(a.grant?.length ? { externalActionGrant: a.grant } : {}),
          // Learning what each member knows only reads: nothing to approve.
          // Any other piece is part of a plan someone approved, which covers
          // what the piece needs. Work the room handed off started on the model's say-so.
          ...(task.kind === 'learn' ? { readOnly: true } : !stage.fromRoom && !task.selfStarted ? { planApproved: true } : {}),
          // Code that merges into the task branch is checked first, by the
          // member's own check step, when its flow has one. A piece with the
          // stage to itself works on the task branch directly: nobody else is
          // writing there, so a fork of its own would only cost a checkout per
          // repo and a merge back. Pieces that share a stage still fork, or
          // they would edit one checkout underneath each other.
          ...(task.code
            ? {
                ...(stage.assignments.length === 1
                  ? { adoptWorktrees: taskWorktrees(task.code) }
                  : { baseBranch: task.code.branch }),
                check: true,
              }
            : {}),
          ...(a.full ? { mode: 'full' as const } : {}),
        });
        // Skipped, or the task cancelled, while the commission was in flight:
        // the batch exists now, so stop it rather than let a run nobody wants
        // spend.
        if ((a.status as TeamAssignment['status']) === 'skipped' || !isTaskActive(task.status)) {
          if (res.ok) this.deps.cancelBatch?.(res.orchestrationId);
          continue;
        }
        if (res.ok) {
          a.orchestrationId = a.orchestrationId ?? res.orchestrationId;
          const batch = this.deps.batch(res.orchestrationId);
          if (batch) this.applyBatch(task, batch, { check: false });
        } else {
          a.status = 'failed';
          a.error = res.error;
        }
        this.persist(task);
      }
    } finally {
      this.launching.delete(taskId);
    }
    // Skipping the whole stage mid-launch already moved the task on, but
    // `advance` could not start the next stage while this one held the slot.
    if (task.stageIndex !== index) this.advance(taskId);
    else this.checkStage(task);
  }

  /// Fold a commissioned batch's state into its assignment.
  private applyBatch(task: TeamTask, o: Orchestration, opts: { check?: boolean } = {}): void {
    const origin = o.origin?.kind === 'worker' ? o.origin : undefined;
    if (!origin?.team) return;
    const stage = task.stages[origin.team.stage];
    const a = stage?.assignments.find((x) => x.workerId === origin.workerId);
    if (!stage || !a) return;
    // A retried piece gets a new batch; updates from the old one are history.
    if (a.orchestrationId && a.orchestrationId !== o.id) return;
    if (isPieceSettled(a.status)) return;
    // A cancelled or finished task takes nothing more: a piece that lands
    // after it ended must not copy files in or merge into the task branch.
    if (!isTaskActive(task.status)) return;
    a.orchestrationId = o.id;
    const item = o.items[0];
    if (!item) return;
    if (item.runId) a.runId = item.runId;
    if (item.status !== 'paused') a.waitingFor = undefined;
    switch (item.status) {
      case 'proposed':
      case 'queued':
      case 'running':
        a.status = 'running';
        break;
      case 'paused': {
        const was = a.status;
        const why = a.runId ? (this.deps.pauseOf?.(a.runId) ?? null) : null;
        a.status = 'paused';
        a.waitingFor = why ?? undefined;
        // The run is stopped for you, but the task still reads as running:
        // say so, or a stage sits behind an approval nobody saw.
        if (was !== 'paused' && why) this.deps.notify({ title: `${task.teamName} needs you`, body: `${a.workerName} ${why}.` });
        break;
      }
      case 'done':
        this.collectPiece(task, origin.team.stage, a);
        this.absorbPiece(task, stage, a);
        a.status = 'done';
        break;
      case 'failed':
        a.status = 'failed';
        a.error = item.note || 'The run failed.';
        break;
      case 'cancelled':
        a.status = 'failed';
        a.error = 'The run was cancelled.';
        break;
    }
    this.persist(task);
    if (opts.check !== false && origin.team.stage === task.stageIndex) this.checkStage(task);
  }

  observeEvent(event: MainToRendererEvent): void {
    if (event.type === 'workersAway') {
      if (!event.away) this.crewBack();
      return;
    }
    if (event.type === 'orchestrationUpdate') {
      const o = event.orchestration;
      const team = o.origin?.kind === 'worker' ? o.origin.team : undefined;
      if (!team) return;
      const task = this.tasks.get(team.taskId);
      if (task) this.applyBatch(task, o);
      return;
    }
    if (event.type === 'orchestrationDeleted') {
      for (const task of this.tasks.values()) {
        const stage = task.stages[task.stageIndex];
        const a = stage?.assignments.find((x) => x.orchestrationId === event.id);
        if (!a || isPieceSettled(a.status)) continue;
        a.status = 'failed';
        a.error = 'The run was deleted.';
        this.persist(task);
        this.checkStage(task);
      }
    }
  }

  /// The crew is back: every task held while it was away carries on.
  crewBack(): void {
    for (const task of this.tasks.values()) {
      if (task.status !== 'waiting' || task.waiting?.reason !== 'away') continue;
      task.waiting = undefined;
      task.status = 'running';
      this.persist(task);
      this.advance(task.id);
    }
  }

  /// A member stage is over once every piece has landed or failed.
  private checkStage(task: TeamTask): void {
    if (task.status !== 'running' || this.launching.has(task.id)) return;
    const stage = task.stages[task.stageIndex];
    if (!stage || !isMemberStage(stage.kind) || stage.status !== 'running') return;
    if (stage.assignments.some((a) => !isPieceSettled(a.status))) return;
    const failed = stage.assignments.filter((a) => a.status === 'failed');
    if (stage.fromRoom) {
      // Work from the room has no later stage to protect: report what came
      // of it where it was asked for, and go back to the room.
      stage.status = failed.length === stage.assignments.length ? 'failed' : 'done';
      if (failed.length > 0) stage.error = failed.map((a) => `${a.workerName}: ${a.error ?? 'failed'}`).join('\n');
      stage.finishedAt = this.now();
      this.reportRoomWork(task, stage);
      // Nothing came of this step: the steps that build on it have nothing
      // to build on.
      if (stage.status === 'failed') this.skipLaterSteps(task, stage, 'nothing came of the step before');
      task.stageIndex += 1;
      this.persist(task);
      this.advance(task.id);
      return;
    }
    if (failed.length === stage.assignments.length) {
      stage.status = 'failed';
      stage.error = failed.map((a) => `${a.workerName}: ${a.error ?? 'failed'}`).join('\n');
      this.wait(task, 'failed', `Nobody in "${stage.title}" finished. Retry, skip it, or cancel.`);
      return;
    }
    if (failed.length > 0) {
      // Some pieces are in. Stop and ask rather than quietly carrying on
      // with a hole the coordinator would have to paper over.
      stage.error = failed.map((a) => `${a.workerName}: ${a.error ?? 'failed'}`).join('\n');
      this.wait(task, 'failed', `${failed.map((a) => a.workerName).join(' and ')} did not finish "${stage.title}". Retry, continue without, or cancel.`);
      return;
    }
    const clashed = stage.assignments.filter((a) => a.mergeConflict);
    if (clashed.length > 0) {
      // The work is done; it just will not merge. Stop before the next stage
      // builds on a task branch that is missing it.
      stage.error = clashed.map((a) => `${a.workerName}: ${a.mergeConflict}`).join('\n');
      this.wait(
        task,
        'failed',
        `${clashed.map((a) => a.workerName).join(' and ')}'s changes did not make it into the task branch. ${clashed[0].mergeConflict}`,
      );
      return;
    }
    // Every piece skipped is a stage that did not happen, not one that did.
    stage.status = stage.assignments.some((a) => a.status === 'done') ? 'done' : 'skipped';
    stage.finishedAt = this.now();
    task.stageIndex += 1;
    this.persist(task);
    this.advance(task.id);
  }

  private async runCoordinatorStage(taskId: UUID, index: number): Promise<void> {
    const key = `${taskId}:${index}`;
    const task = this.tasks.get(taskId);
    const stage = task?.stages[index];
    if (!task || !stage || this.turning.has(key)) return;
    this.turning.add(key);
    try {
      stage.status = 'running';
      stage.startedAt = this.now();
      this.persist(task);
      const message = buildCoordinatorStageMessage({
        teamName: task.teamName,
        task,
        stage,
        stageNumber: index + 1,
        stageCount: task.stages.length,
        folder: task.folder,
        files: this.folderFiles(task),
        budget: COORDINATOR_FOLDER_BUDGET,
        made: madeDeliverables(task.deliverables, task.files),
      });
      const res = await this.deps.coordinatorTurn({
        system: TEAM_COORDINATOR_SYSTEM_PROMPT,
        message,
        cancelKey: `team:${taskId}:${index}`,
        onProgress: this.progressFor(taskId, index),
      });
      if (this.tasks.get(taskId) !== task || task.status !== 'running' || task.stageIndex !== index) return;
      if (!res.ok) {
        stage.status = 'failed';
        stage.error = res.error;
        this.wait(task, 'failed', `The coordinator could not finish "${stage.title}": ${res.error}`);
        return;
      }
      const at = this.now();
      if (stage.kind === 'synthesize') {
        const pack = parsePackReply(res.text);
        const names: string[] = [];
        // A deliverable the plan gave a member to make is theirs: it goes in
        // as they made it, whatever the coordinator typed under that name.
        const made = madeDeliverables(task.deliverables, task.files);
        const taken = new Set<string>();
        for (const m of made) {
          const bytes = this.store.readBytes(taskId, m.from);
          if (!bytes) continue;
          const name = `pack/${m.deliverable}`;
          this.store.writeBytes(taskId, name, bytes);
          this.recordFile(task, { name, author: m.author, stage: index, at });
          names.push(name);
          taken.add(m.deliverable.toLowerCase());
        }
        pack.includes = pack.includes.filter((x) => !taken.has(x.name.toLowerCase()));
        pack.files = pack.files.filter((f) => !taken.has(f.name.toLowerCase()));
        // A member's own document, copied as it is. Only a file the folder
        // lists: `from` is the model's word, and the folder is what we know.
        for (const inc of pack.includes) {
          const listed = task.files.find((f) => f.name === inc.from);
          const bytes = listed ? this.store.readBytes(taskId, listed.name) : null;
          if (!listed || !bytes) continue;
          const name = `pack/${inc.name}`;
          this.store.writeBytes(taskId, name, bytes);
          this.recordFile(task, { name, author: listed.author, stage: index, at });
          names.push(name);
        }
        for (const f of pack.files) {
          const name = `pack/${safeTeamFileName(f.name)}`;
          this.store.writeFile(taskId, name, f.body);
          this.recordFile(task, { name, author: 'Coordinator', stage: index, at });
          names.push(name);
        }
        task.pack = { summary: pack.summary, files: names, ...(pack.outcome ? { outcome: pack.outcome } : {}), ...(pack.missing ? { missing: pack.missing } : {}) };
        stage.file = names[0];
      } else {
        const name = stageFileName(index, stage.title, 'coordinator');
        this.store.writeFile(taskId, name, `${res.text.trim()}\n`);
        this.recordFile(task, { name, author: 'Coordinator', stage: index, at });
        stage.file = name;
      }
      stage.status = 'done';
      stage.finishedAt = at;
      task.stageIndex += 1;
      this.persist(task);
      this.advance(taskId);
    } catch (err) {
      if (stage.status === 'running') {
        stage.status = 'failed';
        stage.error = String(err);
        this.wait(task, 'failed', `"${stage.title}" failed: ${String(err)}`);
      }
    } finally {
      this.turning.delete(key);
    }
  }

  private finish(task: TeamTask): void {
    // Work queued in the room runs next; the task is not finished yet.
    if (task.stages.at(-1)?.fromRoom && this.startQueued(task)) return;
    const team = this.teams.get(task.teamId);
    task.spentUSD = this.spent(task);
    task.waiting = undefined;
    // Learning is the team's own: there is no one to review it for.
    const review = task.kind !== 'learn' && (team?.checkpoints.finalReview ?? true);
    task.status = review ? 'review' : 'done';
    task.finishedAt = this.now();
    this.persist(task);
    this.settleLearning(task);
    const last = task.stages.at(-1);
    if (last?.fromRoom) {
      const who = last.assignments.filter((a) => a.status === 'done').map((a) => a.workerName);
      this.deps.notify({
        title: who.length ? `${task.teamName}: ${joinNames(who)} finished` : `${task.teamName}: work did not finish`,
        body: last.title,
      });
      return;
    }
    this.deps.notify({
      title: shortfall(task) ? `${task.teamName}: ${shortfall(task)!.label.toLowerCase()}` : review ? `${task.teamName}: pack ready to review` : `${task.teamName} finished`,
      body: task.pack?.summary?.slice(0, 180) || task.title || task.brief.slice(0, 120),
    });
  }

  /// Carry on without the hires that could not be made: their pieces come
  /// out of the plan. Returns why that is not possible, if it is not.
  private dropHires(task: TeamTask): string | null {
    const gone = new Set(unhired(task).map((h) => h.key));
    const stages = task.stages.map((s) => ({ ...s, assignments: s.assignments.filter((a) => !gone.has(a.workerId)) }));
    const left = stages.filter((s) => !isMemberStage(s.kind) || s.assignments.length > 0);
    if (!left.some((s) => isMemberStage(s.kind))) {
      return `Without ${joinNames(unhired(task).map((h) => h.name))} this plan has no member work left. Retry the hire, or cancel and brief the team again.`;
    }
    task.stages = left;
    task.hires = (task.hires ?? []).filter((h) => h.status === 'hired');
    if (task.hires.length === 0) task.hires = undefined;
    return null;
  }

  // -------------------------------------------------------------------------
  // Putting a team together
  // -------------------------------------------------------------------------

  /// Suggest a team for what you describe: crew workers who fit, and jobs to
  /// hire for where nobody does. Nothing is saved or hired — you review it.
  async draftRoster(args: {
    brief: string;
    current?: { name?: string; purpose?: string; members: TeamMember[]; projectPath?: string; ownProjectOnly?: boolean };
    /// Pick only from these workers (the org server: the ones the person manages).
    onlyWorkerIds?: UUID[];
  }): Promise<Result<{ draft: TeamRosterDraft }>> {
    const brief = args.brief.trim();
    if (!brief) return { ok: false, error: 'Say what the team is for.' };
    const only = args.onlyWorkerIds ? new Set(args.onlyWorkerIds) : null;
    const workers = this.deps.workers().filter((w) => !only || only.has(w.id));
    const onlyIn = args.current?.ownProjectOnly ? args.current.projectPath : undefined;
    const crew = workers
      .filter((w) => w.enabled && (!onlyIn || w.projectPath === onlyIn))
      .map((w) => ({
        workerId: w.id,
        name: w.name,
        summary: w.tagline?.trim() || w.jobDescription,
        project: this.projectName(w.projectPath) || undefined,
      }));
    const projects = this.deps.projects?.() ?? [];
    const chosen = args.current?.projectPath;
    const current = args.current && {
      name: args.current.name,
      purpose: args.current.purpose,
      members: args.current.members.flatMap((m) => {
        const w = workers.find((x) => x.id === m.workerId);
        return w ? [{ name: w.name, role: m.role }] : [];
      }),
    };
    const cancelKey = `team-roster:${this.newId()}`;
    let repair: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.deps.coordinatorTurn({
        system: TEAM_ROSTER_SYSTEM_PROMPT,
        message: buildTeamRosterMessage({
          brief,
          crew,
          current,
          repair,
          ...(chosen ? { project: this.projectName(chosen) } : { projects: projects.map((p) => p.name) }),
          ...(onlyIn ? { ownProjectOnly: true } : {}),
        }),
        cancelKey,
      });
      if (!res.ok) return res;
      const parsed = parseTeamRosterReply(res.text, crew, chosen ? [] : projects);
      if (parsed.ok) return { ok: true, draft: parsed.draft };
      repair = parsed.error;
      log('warn', 'teams', `Roster draft unusable (attempt ${attempt + 1}): ${parsed.error}`);
    }
    return { ok: false, error: `The suggestion could not be used: ${repair}` };
  }

  /// Hire one worker for a team you are putting together. They join the
  /// crew with no shifts; putting them on the team is the editor's save.
  async hireMember(req: TeamHireRequest): Promise<Result<{ worker: Worker }>> {
    if (!req.job.trim()) return { ok: false, error: 'Say what they should do.' };
    if (!this.deps.hire) return { ok: false, error: 'Hiring is not available.' };
    try {
      return await this.deps.hire(
        req.projectPath && !req.projectName ? { ...req, projectName: this.projectName(req.projectPath) } : req,
      );
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /// Give the task its shared branch, once, when its plan is approved — only
  /// for a task that works in a project, since that is the code the pieces
  /// change. A branch that cannot be cut is said, not fatal: the pieces then
  /// fork off the project as it is, each on its own.
  private openCode(task: TeamTask): void {
    if (task.code || !task.projectPath || !this.deps.code) return;
    try {
      const res = this.deps.code.open({ taskId: task.id, title: task.title ?? task.brief, projectPath: task.projectPath, ...(task.startFrom ? { from: task.startFrom } : {}) });
      if (!res.ok) task.codeError = res.error;
      else if (res.code) task.code = res.code;
    } catch (err) {
      task.codeError = err instanceof Error ? err.message : String(err);
    }
  }

  /// Merge a finished piece into the task branch. A conflict is held on the
  /// piece, and the stage stops on it (see checkStage).
  private absorbPiece(task: TeamTask, stage: TeamStage, a: TeamAssignment): void {
    if (!task.code || !a.runId || !this.deps.code) return;
    try {
      const piece = this.deps.code.pieceRepos(a.runId);
      if (piece.length === 0) return;
      const res = this.deps.code.absorb({ code: task.code, piece, message: `${a.workerName}: ${stage.title}` });
      if (!res.ok) a.mergeConflict = res.error;
    } catch (err) {
      a.mergeConflict = err instanceof Error ? err.message : String(err);
    }
    this.countCode(task);
  }

  /// Recount which repos the task branch changed, so the desk can show those
  /// and not every member of a large workspace.
  private countCode(task: TeamTask): void {
    if (!task.code || !this.deps.code?.ahead) return;
    try {
      const counts = this.deps.code.ahead(task.code);
      task.code.repos.forEach((r, i) => {
        const n = counts[i];
        if (typeof n === 'number') r.ahead = n;
      });
    } catch (err) {
      log('warn', 'teams', `Could not count task ${task.id}'s commits`, err);
    }
  }

  /// Push the task branch from one repo, for a pull request you open.
  pushCode(taskId: UUID, projectPath: string): Result<{ message: string; url?: string }> {
    const task = this.tasks.get(taskId);
    if (!task?.code) return { ok: false, error: 'This task has no branch to push.' };
    const repo = task.code.repos.find((r) => r.projectPath === projectPath);
    if (!repo) return { ok: false, error: 'That repo is not part of this task.' };
    if (!this.deps.code?.push) return { ok: false, error: 'Pushing is not available.' };
    const res = this.deps.code.push(task.code, repo, task.title ?? firstWords(task.brief, 60));
    if (!res.ok) return res;
    repo.pushed = { at: this.now(), ...(res.compareUrl ? { url: res.compareUrl } : {}) };
    this.countCode(task);
    this.persist(task);
    return { ok: true, message: res.message, ...(res.compareUrl ? { url: res.compareUrl } : {}) };
  }

  /// Merge the task branch into one repo's base, in your checkout.
  landCode(taskId: UUID, projectPath: string): Result<{ message: string }> {
    const task = this.tasks.get(taskId);
    if (!task?.code) return { ok: false, error: 'This task has no branch to merge.' };
    const repo = task.code.repos.find((r) => r.projectPath === projectPath);
    if (!repo) return { ok: false, error: 'That repo is not part of this task.' };
    if (!this.deps.code) return { ok: false, error: 'Merging is not available.' };
    const res = this.deps.code.land(task.code, repo, task.title ?? firstWords(task.brief, 60));
    if (!res.ok) return res;
    repo.landed = true;
    this.countCode(task);
    this.persist(task);
    return res;
  }

  /// A project's name as you know it, else its folder's.
  private projectName(path: string): string {
    if (!path) return '';
    return this.deps.projects?.().find((p) => p.path === path)?.name ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  }

  private wait(task: TeamTask, reason: TeamWaitReason, message: string): void {
    task.status = 'waiting';
    task.waiting = { reason, message };
    this.persist(task);
    this.deps.notify({ title: `${task.teamName} needs you`, body: message });
  }

  private fail(task: TeamTask, error: string): void {
    task.status = 'failed';
    task.error = error;
    task.finishedAt = this.now();
    this.persist(task);
    this.settleLearning(task);
    this.deps.notify({ title: `${task.teamName}: task failed`, body: error });
  }

  // -------------------------------------------------------------------------
  // The shared folder
  // -------------------------------------------------------------------------

  /// File one member's finished piece. Idempotent: the fold sees `done` on
  /// every later update of the batch too.
  private collectPiece(task: TeamTask, stageIndex: number, a: TeamAssignment): void {
    if (a.file) return;
    const stage: TeamStage | undefined = task.stages[stageIndex];
    if (!stage) return;
    const artifacts = a.runId ? this.deps.deliverablesFor(a.runId) : [];
    const copied = this.copyRunFiles(task, stageIndex, a, artifacts);
    a.filesCopied = true;
    const body = pieceText(artifacts, copied);
    const name = stageFileName(stageIndex, stage.title, a.workerName);
    const header = `# ${stage.title} — ${a.workerName}\n\n`;
    try {
      this.store.writeFile(task.id, name, `${header}${body || '_Finished, but left no written output._'}\n`);
      this.recordFile(task, { name, author: a.workerName, stage: stageIndex, at: this.now() });
      a.file = name;
    } catch (err) {
      log('warn', 'teams', `Could not file ${a.workerName}'s piece for ${task.id}`, err);
    }
  }

  /// Copy what a run WROTE (designs, pages, data) into the shared folder
  /// under `files/<member>/`, keeping its subfolders so pages that link to
  /// each other still do. A run's working folder dies with the run; the
  /// shared folder is what the team, the pack and you keep.
  private copyRunFiles(
    task: TeamTask,
    stageIndex: number,
    a: TeamAssignment,
    artifacts: Array<{ name: string; sourcePath?: string }>,
  ): CopiedFile[] {
    const out: CopiedFile[] = [];
    const at = this.now();
    for (const art of artifacts) {
      if (!art.sourcePath) continue;
      const rel = art.name
        .split(/[\\/]/)
        .filter((seg) => seg && seg !== '.' && seg !== '..')
        .join('/');
      if (!rel) continue;
      const shared = `files/${slugify(a.workerName, 20)}/${rel}`;
      try {
        this.store.copyIn(task.id, shared, art.sourcePath);
        this.recordFile(task, { name: shared, author: a.workerName, stage: stageIndex, at });
        out.push({ rel, shared, sourcePath: art.sourcePath });
      } catch (err) {
        log('warn', 'teams', `Could not copy ${rel} from ${a.workerName}'s run`, err);
      }
    }
    return out;
  }

  /// Tasks that finished before run files were copied: copy them now, while
  /// the runs are still around, and add the list to each piece.
  private catchUpRunFiles(task: TeamTask): void {
    let changed = false;
    task.stages.forEach((stage, i) => {
      for (const a of stage.assignments) {
        if (a.status !== 'done' || !a.runId || a.filesCopied) continue;
        const copied = this.copyRunFiles(task, i, a, this.deps.deliverablesFor(a.runId));
        a.filesCopied = true;
        changed = true;
        if (copied.length === 0 || !a.file) continue;
        const piece = this.store.readFile(task.id, a.file);
        if (piece !== null) this.store.writeFile(task.id, a.file, `${piece.trimEnd()}\n\n${filesSection(copied)}\n`);
      }
    });
    if (changed) this.persist(task);
  }

  /// Packs updated before earlier versions were listed: the old copies are
  /// on disk under `pack-vN/`, so list the ones that are there.
  private catchUpPackVersions(task: TeamTask): void {
    const version = task.pack?.version ?? 1;
    let changed = false;
    for (let v = 1; v < version; v++) {
      for (const name of task.pack?.files ?? []) {
        const kept = name.replace(/^pack\//, `pack-v${v}/`);
        if (task.files.some((f) => f.name === kept) || this.store.readFile(task.id, kept) === null) continue;
        this.recordFile(task, { name: kept, author: 'Coordinator', at: task.finishedAt ?? task.createdAt });
        changed = true;
      }
    }
    if (changed) this.persist(task);
  }

  private folderFiles(task: TeamTask): FolderFile[] {
    // Pieces and drafts only: the pack is not written yet, and the files runs
    // made are named in each piece rather than pasted in whole.
    return task.files
      .filter((f) => !f.name.startsWith('pack/') && !f.name.startsWith('files/') && !f.name.startsWith('pack-v'))
      .map((f) => ({
        name: f.name,
        author: f.author,
        // An image or a PDF you attached is named, not pasted as bytes.
        body:
          f.name.startsWith('attachments/') && !TEXT_ATTACHMENT.test(f.name)
            ? `(a ${mimeFor(f.name)} file you attached — open it from the shared folder)`
            : (this.store.readFile(task.id, f.name) ?? ''),
      }));
  }

  private recordFile(task: TeamTask, file: TeamTask['files'][number]): void {
    task.files = [...task.files.filter((f) => f.name !== file.name), file];
  }

  private writeBrief(task: TeamTask): void {
    const lines = ['# Brief', '', task.brief];
    if (task.attachments?.length) {
      lines.push('', '## Attached', '', ...task.attachments.map((a) => `- \`${a}\``));
    }
    const c = task.continuesFrom;
    if (c) {
      lines.push('', '## Continues', '', `${c.title ? `"${c.title}"` : 'An earlier task'}: ${c.stages} stages, pack v${c.packVersion}, in \`${TEAM_EARLIER_DIR}/\`.`);
      if (c.open.length > 0) lines.push('', 'Left open:', '', ...c.open.map((t) => `- ${t}`));
    }
    const qa = (task.questions ?? []).map((q, i) => ({ q, a: task.answers?.[i] ?? '' }));
    if (qa.length > 0 && task.answers) {
      lines.push('', '## Questions and answers', '');
      for (const { q, a } of qa) lines.push(`**${q}**`, '', a || '_No answer: the default in the question stands._', '');
    }
    try {
      this.store.writeFile(task.id, 'brief.md', `${lines.join('\n').trim()}\n`);
      this.recordFile(task, { name: 'brief.md', author: 'You', at: this.now() });
    } catch (err) {
      log('warn', 'teams', `Could not write the brief for ${task.id}`, err);
    }
  }

  /// A task's budget never sits below its team's. It can sit above it — you
  /// added to it to get past the cap — and lowering the team's budget does
  /// not cut a plan you already approved.
  private liftBudget(task: TeamTask, team: Team): boolean {
    // A learning pass keeps its own, smaller cap (TEAM_LEARN_BUDGET_USD).
    if (task.kind === 'learn') return false;
    if (team.budgetUSDPerTask <= task.budgetUSD) return false;
    task.budgetUSD = team.budgetUSDPerTask;
    return true;
  }

  /// A throttled reporter for one coordinator turn. A long draft streams
  /// thousands of chunks; the desk needs a few updates a second, not each one.
  private progressFor(taskId: UUID, stage: number | null | 'room'): (text: string) => void {
    let last = 0;
    let pending: ReturnType<typeof setTimeout> | null = null;
    let latest = '';
    const send = () => {
      pending = null;
      last = this.now();
      this.deps.emit({
        type: 'teamTaskProgress',
        taskId,
        stage,
        tail: latest.slice(-PROGRESS_TAIL_CHARS),
        chars: latest.length,
      });
    };
    return (text: string) => {
      latest = text;
      if (pending) return;
      const wait = PROGRESS_EVERY_MS - (this.now() - last);
      if (wait <= 0) send();
      else pending = setTimeout(send, wait);
    };
  }

  // -------------------------------------------------------------------------
  // The room: talking with the team once the pack is written
  // -------------------------------------------------------------------------

  /// Ask the team something. `@Name` picks who answers; otherwise the
  /// coordinator routes the question.
  /// `feedback`: from someone other than the person who asked. The team talks
  /// it over, but it never starts work or changes the pack: that stays theirs.
  roomAsk(taskId: UUID, text: string, attachments: Attachment[] = [], opts: { feedback?: boolean } = {}): Result<{ queued?: boolean }> {
    const task = this.tasks.get(taskId);
    const question = text.trim();
    if (!question) return { ok: false, error: 'Ask the team something.' };
    // Before the queue: a continued task's room takes nothing more.
    if (task?.continuedAs) return { ok: false, error: CONTINUED_ELSEWHERE };
    // Someone is answering: it waits its turn rather than being refused.
    // Files can't wait, so a question with files still has to.
    if (task && this.roomTalking(task) && !attachments.length) {
      const room = (task.room ??= { messages: [] });
      room.queue = [...(room.queue ?? []), { text: question, at: this.now(), ...(opts.feedback ? { feedback: true } : {}) }].slice(-20);
      this.persist(task);
      return { ok: true, queued: true };
    }
    const ready = this.roomReady(task, { duringRoomWork: true });
    if (ready) return { ok: false, error: ready };
    const members = this.roomMembers(task!);
    const mentions = parseMentions(question, members);
    const exchange = (task!.room?.messages.at(-1)?.exchange ?? -1) + 1;
    const saved = this.saveAttachments(task!, attachments);
    this.pushMessage(task!, { kind: 'you' }, question, { exchange, attachments: saved });
    this.persist(task!);
    void this.runExchange(taskId, {
      question,
      exchange,
      attachments: saved,
      responders: mentions.everyone ? members.map((m) => m.workerId) : mentions.workerIds.length ? mentions.workerIds : null,
      rounds: ['answer', 'respond'],
      // Even a question to someone by name is routed: "@Lena redo the
      // designs" is work to hand off, not something to answer.
      route: true,
      ...(opts.feedback ? { feedback: true } : {}),
    });
    return { ok: true };
  }

  /// Start work the coordinator proposed in the room: it runs as one more
  /// stage of the task, so its runs, spend and files are the task's, and its
  /// output lands in the shared folder.
  roomStartWork(taskId: UUID, messageId: string): Result {
    const task = this.tasks.get(taskId);
    const ready = this.roomReady(task);
    if (ready) return { ok: false, error: ready };
    const message = task!.room?.messages.find((m) => m.id === messageId);
    if (!message?.handoff) return { ok: false, error: 'That proposal is gone.' };
    if (message.handoff.status !== 'proposed') return { ok: false, error: 'That work was already started or set aside.' };
    return this.startHandoff(task!, message);
  }

  private startHandoff(task: TeamTask, message: TeamMessage): Result {
    const handoff = message.handoff!;
    const workers = this.deps.workers();
    const assignments = handoff.assignments.filter((a) => workers.some((w) => w.id === a.workerId));
    if (assignments.length === 0) {
      handoff.status = 'dismissed';
      this.persist(task);
      return { ok: false, error: 'Nobody on that proposal is still on the team.' };
    }
    // One stage per step: the stage machine runs them in order, so a step
    // starts only once the one before has reported back.
    const index = task.stages.length;
    const steps = handoffSteps(assignments);
    steps.forEach((step, i) => {
      task.stages.push({
        kind: 'contribute',
        title: steps.length > 1 ? `${handoff.title} (${i + 1}/${steps.length})` : handoff.title,
        assignments: step.map((a) => ({
          workerId: a.workerId,
          workerName: a.workerName,
          ask: a.ask,
          status: 'pending',
          ...(a.grant?.length ? { grant: a.grant } : {}),
        })),
        status: 'pending',
        fromRoom: {
          messageId: message.id,
          exchange: message.exchange,
          ...(steps.length > 1 ? { step: { index: i, of: steps.length } } : {}),
        },
      });
    });
    handoff.status = 'started';
    handoff.stage = index;
    if (steps.length > 1) handoff.stages = steps.map((_, i) => index + i);
    task.stageIndex = index;
    task.status = 'running';
    task.waiting = undefined;
    this.persist(task);
    this.advance(task.id);
    return { ok: true };
  }

  /// Work just handed off: held for you when the team approves follow-up
  /// work first, else queued behind work already running, else started.
  private placeHandoff(task: TeamTask, message: TeamMessage): void {
    if (holdsRoomWork(this.teams.get(task.teamId)?.checkpoints)) return;
    if (this.roomWorkUnderway(task)) {
      message.handoff!.status = 'queued';
      return;
    }
    this.startHandoff(task, message);
  }

  /// Start the oldest queued hand-off, if there is one.
  private startQueued(task: TeamTask): boolean {
    for (const m of task.room?.messages ?? []) {
      if (m.handoff?.status === 'queued' && this.startHandoff(task, m).ok) return true;
    }
    return false;
  }

  roomDismissWork(taskId: UUID, messageId: string): Result {
    const task = this.tasks.get(taskId);
    const handoff = task?.room?.messages.find((m) => m.id === messageId)?.handoff;
    if (!task || !handoff) return { ok: false, error: 'That proposal is gone.' };
    if (handoff.status !== 'proposed' && handoff.status !== 'queued') {
      return { ok: false, error: 'That work was already started or set aside.' };
    }
    handoff.status = 'dismissed';
    this.persist(task);
    return { ok: true };
  }

  /// Turn what a member said in the room into work for them: for when the
  /// coordinator took a request to do something as a question.
  roomHandOff(taskId: UUID, messageId: string): Result {
    const task = this.tasks.get(taskId);
    const ready = this.roomReady(task);
    if (ready) return { ok: false, error: ready };
    const messages = task!.room!.messages;
    const at = messages.findIndex((m) => m.id === messageId);
    const said = messages[at];
    if (!said || said.speaker.kind !== 'member' || said.failed) return { ok: false, error: 'Pick something a member said.' };
    if (messages.some((m) => m.handoff?.status === 'proposed')) {
      return { ok: false, error: 'There is already work waiting to start. Start it or set it aside first.' };
    }
    const question = messages.slice(0, at).reverse().find((m) => m.speaker.kind === 'you');
    const title = question ? firstWords(question.text, 60) : 'Follow-up work';
    const held = holdsRoomWork(this.teams.get(task!.teamId)?.checkpoints);
    const message = this.pushMessage(
      task!,
      { kind: 'coordinator' },
      held
        ? `${said.speaker.name} can do this as a real run, with their tools and the shared folder.`
        : `Handing this to ${said.speaker.name} as a real run, with their tools and the shared folder.`,
      {
        exchange: said.exchange,
        handoff: {
          title,
          status: 'proposed',
          assignments: [
            {
              workerId: said.speaker.workerId,
              workerName: said.speaker.name,
              ask: [
                question ? `The user asked: ${question.text.trim()}` : '',
                `You answered, in the conversation:\n${said.text.trim()}`,
                'Now do it: carry out what you described.',
              ]
                .filter(Boolean)
                .join('\n\n'),
            },
          ],
        },
      },
    );
    this.placeHandoff(task!, message);
    this.fileConversation(task!);
    this.persist(task!);
    return { ok: true };
  }

  /// Another round on the last question: every member may weigh in on what
  /// was said, or pass.
  roomContinue(taskId: UUID): Result {
    const task = this.tasks.get(taskId);
    const ready = this.roomReady(task, { duringRoomWork: true });
    if (ready) return { ok: false, error: ready };
    const messages = task!.room?.messages ?? [];
    const lastQuestion = [...messages].reverse().find((m) => m.speaker.kind === 'you');
    if (!lastQuestion) return { ok: false, error: 'Ask the team something first.' };
    void this.runExchange(taskId, {
      question: lastQuestion.text,
      exchange: lastQuestion.exchange,
      attachments: lastQuestion.attachments,
      responders: this.roomMembers(task!).map((m) => m.workerId),
      rounds: ['respond'],
      route: false,
    });
    return { ok: true };
  }

  /// Files for a task, into its shared folder, when they can't come with a
  /// message right now: the team is mid-answer, or still working.
  addFiles(taskId: UUID, attachments: Attachment[]): Result<{ names: string[] }> {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    const names = this.saveAttachments(task, attachments);
    this.persist(task);
    return { ok: true, names };
  }

  /// Give a task with no thread one: its card in a DM, once someone replies
  /// under it. From then on it talks there. One it already has stays.
  linkSlackThread(taskId: UUID, thread: { channel: string; threadTs: string }): Result {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'That task no longer exists.' };
    if (task.slackThread) return { ok: false, error: 'That task already has a thread.' };
    task.slackThread = thread;
    this.persist(task);
    return { ok: true };
  }

  roomStop(taskId: UUID): Result {
    const task = this.tasks.get(taskId);
    if (!task?.room?.busy) return { ok: false, error: 'Nobody is speaking.' };
    this.roomStopped.add(taskId);
    const key = this.roomTurnKey.get(taskId);
    if (key) this.deps.cancelTurn?.(key);
    return { ok: true };
  }

  /// Fold what the room settled back into the pack, keeping the old version.
  /// `changes`: the wrap-up's pack changes you picked — made, and the
  /// wrap-up's others left out. Sanitised here: it comes over IPC.
  updatePack(taskId: UUID, opts: { changes?: unknown } = {}): Result {
    const task = this.tasks.get(taskId);
    const ready = this.roomReady(task);
    if (ready) return { ok: false, error: ready };
    const changes = Array.isArray(opts.changes)
      ? opts.changes
          .filter((c): c is string => typeof c === 'string')
          .map((c) => c.trim().slice(0, 600))
          .filter(Boolean)
          .slice(0, 20)
      : [];
    const room = task!.room;
    const fresh = (room?.messages ?? []).slice(room?.foldedThrough ?? 0).filter((m) => !m.failed);
    if (!fresh.some((m) => m.speaker.kind !== 'you') && changes.length === 0) {
      return { ok: false, error: 'Nothing new has been said since the pack was written.' };
    }
    void this.rewritePack(taskId, fresh, changes);
    return { ok: true };
  }

  /// Why the room can't take a turn now, or null if it can. Talking is
  /// allowed while work handed off from the room runs (`duringRoomWork`);
  /// starting more work, or rewriting the pack, waits for it to land.
  /// Someone in the room is answering, on a task whose room is open.
  private roomTalking(task: TeamTask): boolean {
    if (!task.pack || (task.status !== 'review' && task.status !== 'done' && !this.roomWorkUnderway(task))) return false;
    return !!task.room?.busy || this.turning.has(`room:${task.id}`);
  }

  /// The next thing you said while the room was busy, now that it isn't.
  private drainRoomQueue(taskId: UUID): void {
    const task = this.tasks.get(taskId);
    const next = task?.room?.queue?.[0];
    if (!task || !next || this.roomReady(task, { duringRoomWork: true })) return;
    task.room!.queue = task.room!.queue!.slice(1);
    for (const c of task.comments ?? []) if (c.outcome === 'waiting' && next.text.endsWith(c.text)) c.outcome = 'asked';
    this.persist(task);
    this.roomAsk(taskId, next.text, [], next.feedback ? { feedback: true } : {});
  }

  private roomReady(task: TeamTask | undefined, opts: { duringRoomWork?: boolean } = {}): string | null {
    if (!task) return 'That task no longer exists.';
    if (task.continuedAs) return CONTINUED_ELSEWHERE;
    const talking = opts.duringRoomWork && !!this.roomWorkUnderway(task);
    if (task.status !== 'review' && task.status !== 'done' && !talking) return 'The team is still working on this task.';
    if (!task.pack) return 'There is no pack to talk about yet.';
    if (task.room?.busy || this.turning.has(`room:${task.id}`)) return 'The team is still answering.';
    if (!this.teams.get(task.teamId)) return 'The team was deleted.';
    return null;
  }

  /// The room-handed-off stage running now, if that's what the task is doing.
  private roomWorkUnderway(task: TeamTask): { title: string; who: string[] } | null {
    if (task.status !== 'running' && task.status !== 'waiting') return null;
    const stage = task.stages[task.stageIndex];
    if (!stage?.fromRoom || !task.pack) return null;
    return { title: stage.title, who: stage.assignments.map((a) => a.workerName) };
  }

  private roomMembers(task: TeamTask): RoomMember[] {
    const team = this.teams.get(task.teamId);
    if (!team) return [];
    return this.roster(team).map((m) => ({
      workerId: m.workerId,
      name: m.name,
      role: m.role,
      jobDescription: m.jobDescription,
      backend: m.backend,
    }));
  }

  private async runExchange(
    taskId: UUID,
    args: {
      question: string;
      exchange: number;
      responders: string[] | null;
      rounds: Array<'answer' | 'respond'>;
      attachments?: string[];
      route: boolean;
      /// Someone else's feedback: anything that would start work stops here.
      feedback?: boolean;
    },
  ): Promise<void> {
    const key = `room:${taskId}`;
    const task = this.tasks.get(taskId);
    if (!task || this.turning.has(key)) return;
    this.turning.add(key);
    this.roomStopped.delete(taskId);
    const members = this.roomMembers(task);
    const byId = new Map(members.map((m) => [m.workerId, m]));
    const spoke = new Set<string>();
    const files = this.loadAttachments(task, args.attachments);
    let packAsk: string | null = null;
    try {
      let responders = args.responders;
      if (args.route) {
        const routed = await this.coordinatorSays(task, 'Coordinator', {
          system: ROOM_COORDINATOR_SYSTEM,
          message: buildRouteMessage({
            teamName: task.teamName,
            members: members.map((m) => ({ ...m, pieces: this.ownPieces(task, m.name).map((f) => f.name) })),
            // The question is the last message; it is shown on its own.
            conversation: (task.room?.messages ?? []).slice(0, -1),
            question: args.question,
            addressed: responders?.map((id) => byId.get(id)?.name).filter((n): n is string => !!n),
            underway: this.roomWorkUnderway(task),
          }),
        });
        if (this.stopped(taskId)) return;
        const reply = routed.ok ? parseRouteReply(routed.text, members) : { kind: 'route' as const, workerIds: [] };
        // It stays in the conversation, so it counts when the pack is next
        // updated or the person who asked picks it up.
        if (args.feedback && (reply.kind === 'work' || reply.kind === 'pack')) {
          const who = task.requestedBy?.name ?? 'Whoever asked for this task';
          this.pushMessage(task, { kind: 'coordinator' }, `Noted as feedback, so nothing has started. ${who} can ask for it here if they want it done.`, { exchange: args.exchange });
          return;
        }
        if (reply.kind === 'work') {
          this.proposeWork(task, args.exchange, reply.work);
          return;
        }
        if (reply.kind === 'pack') {
          const underway = this.roomWorkUnderway(task);
          if (underway) {
            this.pushMessage(task, { kind: 'coordinator' }, `I'll update the pack once "${underway.title}" reports back: ask again then.`, {
              exchange: args.exchange,
            });
          } else {
            // Started once this turn lets go of the room.
            packAsk = reply.ask;
          }
          return;
        }
        responders = responders ?? reply.workerIds;
        if (responders.length === 0) {
          if (this.stopped(taskId)) return;
          const answer = await this.coordinatorSays(task, 'Coordinator', {
            attachments: files,
            system: ROOM_COORDINATOR_SYSTEM,
            message: buildCoordinatorAnswerMessage({
              teamName: task.teamName,
              taskTitle: task.title ?? task.brief,
              pack: this.packFiles(task),
              conversation: task.room?.messages ?? [],
              question: args.question,
              underway: this.roomWorkUnderway(task),
            }),
          });
          this.pushMessage(task, { kind: 'coordinator' }, answer.ok ? answer.text.trim() : answer.error, {
            exchange: args.exchange,
            failed: !answer.ok,
          });
          return;
        }
      }

      const pool = (responders ?? []).map((id) => byId.get(id)).filter((m): m is RoomMember => !!m);
      for (const round of args.rounds) {
        // A respond round only means something once two voices are in it.
        if (round === 'respond' && args.rounds.includes('answer') && spoke.size < 2) break;
        const speakers = round === 'respond' && args.rounds.includes('answer') ? pool.filter((m) => spoke.has(m.workerId)) : pool;
        for (const m of speakers) {
          if (this.stopped(taskId)) return;
          const worker = this.deps.workers().find((w) => w.id === m.workerId);
          if (!worker) continue;
          const res = await this.memberSays(task, worker, buildMemberRoomPrompt({
            teamName: task.teamName,
            taskTitle: task.title ?? task.brief,
            brief: task.brief,
            member: m,
            teammates: members.filter((x) => x.workerId !== m.workerId),
            ownPieces: this.ownPieces(task, m.name),
            pack: this.packFiles(task),
            conversation: task.room?.messages ?? [],
            question: args.question,
            round,
          }), files);
          if (this.stopped(taskId)) return;
          if (res.ok && round === 'respond' && isPass(res.text)) continue;
          this.pushMessage(task, { kind: 'member', workerId: m.workerId, name: m.name }, res.ok ? res.text.trim() : res.error, {
            exchange: args.exchange,
            failed: !res.ok,
          });
          if (res.ok) spoke.add(m.workerId);
          this.persist(task);
        }
      }

      if (spoke.size >= 2 && !this.stopped(taskId)) {
        const exchange = (task.room?.messages ?? []).filter((m) => m.exchange === args.exchange);
        const wrap = await this.coordinatorSays(task, 'Coordinator', {
          system: ROOM_COORDINATOR_SYSTEM,
          message: buildRoomWrapUpMessage({ exchange }),
        });
        if (wrap.ok && !this.stopped(taskId)) {
          this.pushMessage(task, { kind: 'coordinator' }, wrap.text.trim(), { exchange: args.exchange, wrapUp: true });
        }
      }
    } catch (err) {
      this.pushMessage(task, { kind: 'coordinator' }, `The room hit an error: ${String(err)}`, {
        exchange: args.exchange,
        failed: true,
      });
    } finally {
      this.turning.delete(key);
      this.roomTurnKey.delete(taskId);
      this.roomStopped.delete(taskId);
      if (task.room) task.room.busy = null;
      this.fileConversation(task);
      this.persist(task);
      if (packAsk) {
        const room = task.room;
        const fresh = (room?.messages ?? []).slice(room?.foldedThrough ?? 0).filter((m) => !m.failed);
        void this.rewritePack(taskId, fresh, [], packAsk);
      }
      queueMicrotask(() => this.drainRoomQueue(taskId));
    }
  }

  private proposeWork(task: TeamTask, exchange: number, work: RoomWork): void {
    // A newer proposal replaces one you never acted on. Queued work stays:
    // you asked for it.
    for (const m of task.room?.messages ?? []) {
      if (m.handoff?.status === 'proposed') m.handoff.status = 'dismissed';
    }
    // Nothing said about order: the plan's order for the same people holds,
    // so the one who compiled what others found does so again.
    const assign = orderHandoffByPlan(task.stages, work.assign);
    const handoff: TeamHandoff = {
      title: work.title,
      status: 'proposed',
      assignments: assign.map((a) => ({
        workerId: a.workerId,
        workerName: a.name,
        ask: a.ask,
        ...(a.after?.length ? { after: a.after } : {}),
      })),
    };
    const steps = handoffSteps(handoff.assignments).map((step) => joinNames(step.map((a) => a.workerName)));
    const who = steps.length > 1 ? steps.join(', then ') : steps[0];
    const many = handoff.assignments.length > 1;
    const held = holdsRoomWork(this.teams.get(task.teamId)?.checkpoints);
    const underway = this.roomWorkUnderway(task);
    const text = held
      ? `That's work, not a question. ${who} can do it as a real run, with their tools and the shared folder; what they make lands back in the folder and they'll report here.`
      : underway
        ? `That's work, not a question. ${who} will pick it up as a real run once "${underway.title}" reports back; what they make lands in the folder and they'll report here.`
        : steps.length > 1
          ? `That's work, not a question. ${who}: each step starts when the one before reports back, with their tools and the shared folder; what they make lands back in the folder and they'll report here.`
          : `That's work, not a question. ${who} ${many ? 'are' : 'is'} on it as a real run, with their tools and the shared folder; what they make lands back in the folder and they'll report here.`;
    const message = this.pushMessage(task, { kind: 'coordinator' }, text, { exchange, handoff });
    this.placeHandoff(task, message);
  }

  /// For a step of work handed off in steps: what the steps before it made
  /// in this run, and who builds on it next.
  private followUpSteps(task: TeamTask, index: number): FollowUpSteps | undefined {
    const from = task.stages[index]?.fromRoom;
    if (!from?.step) return undefined;
    const sameWork = task.stages
      .map((st, i) => ({ st, i }))
      .filter(({ st }) => st.fromRoom?.messageId === from.messageId && st.fromRoom.step);
    const before = sameWork
      .filter(({ i }) => i < index)
      .flatMap(({ st }) =>
        st.assignments
          .filter((a) => a.status === 'done')
          .map((a) => {
            const dir = `files/${slugify(a.workerName, 20)}/`;
            const since = st.startedAt ?? 0;
            const made = task.files.filter((f) => f.name.startsWith(dir) && f.at >= since).map((f) => f.name);
            return { name: a.workerName, files: a.file ? [...made, a.file] : made };
          }),
      );
    const next = sameWork.filter(({ i }) => i > index).flatMap(({ st }) => st.assignments.map((a) => a.workerName));
    return { index: from.step.index, of: from.step.of, before, next };
  }

  /// The steps of a hand-off after this one will not run: say so where the
  /// work was asked for.
  private skipLaterSteps(task: TeamTask, stage: TeamStage, why: string): void {
    const from = stage.fromRoom;
    if (!from?.step) return;
    const at = task.stages.indexOf(stage);
    const later = task.stages.filter(
      (st, i) => i > at && st.fromRoom?.messageId === from.messageId && st.status === 'pending',
    );
    if (later.length === 0) return;
    for (const st of later) {
      st.status = 'skipped';
      st.finishedAt = this.now();
      for (const a of st.assignments) a.status = 'skipped';
    }
    const who = joinNames(later.flatMap((st) => st.assignments.map((a) => a.workerName)));
    this.pushMessage(task, { kind: 'coordinator' }, `${who} did not start their part: ${why}.`, { exchange: from.exchange });
  }

  /// A member's report on work handed off from the room, posted where it
  /// was asked for.
  private reportRoomWork(task: TeamTask, stage: TeamStage): void {
    if (!stage.fromRoom) return;
    const index = task.stages.indexOf(stage);
    for (const a of stage.assignments) {
      const speaker: TeamSpeaker = { kind: 'member', workerId: a.workerId, name: a.workerName };
      const refused = a.runId ? (this.deps.refusedOf?.(a.runId) ?? null) : null;
      // Said in the text too: the coordinator reads the room as text, and
      // without it took a refused tool for files nobody could open.
      const refusedLine = refused
        ? `_Refused ${joinNames(refused.tools)}: not in ${a.workerName}'s tools, so this was not a file-access problem._`
        : '';
      if (a.status !== 'done') {
        const failed = this.pushMessage(
          task,
          speaker,
          [`Couldn't finish "${stage.title}": ${a.error ?? 'the run failed.'}`, refusedLine].filter(Boolean).join(' '),
          { exchange: stage.fromRoom.exchange, failed: true },
        );
        failed.workReport = { stage: index };
        if (refused) failed.refused = refused;
        continue;
      }
      const piece = a.file ? (this.store.readFile(task.id, a.file) ?? '') : '';
      const report = piece
        .replace(/^# .*\n+/, '')
        .split(/\n---\n|\n## Files it made\n/)[0]
        .trim();
      const dir = `files/${slugify(a.workerName, 20)}/`;
      const since = stage.startedAt ?? 0;
      const made = task.files.filter((f) => f.name.startsWith(dir) && f.at >= since).map((f) => f.name);
      const parts = [clip(report || `Finished "${stage.title}".`, 2_500)];
      if (refusedLine) parts.push('', refusedLine);
      if (made.length > 0) parts.push('', '**Files I made or changed:**', ...made.map((n) => `- \`${n}\``));
      if (a.file) parts.push('', `Full report: \`${a.file}\``);
      task.room = task.room ?? { messages: [] };
      task.room.messages.push({
        id: this.newId(),
        speaker,
        text: parts.join('\n'),
        at: this.now(),
        exchange: stage.fromRoom.exchange,
        workReport: { stage: index },
        ...(refused ? { refused } : {}),
      });
    }
    this.fileConversation(task);
  }

  /// Give a member the tools its report says it was refused, in its own
  /// flow, and propose running its part of that work again. Each member you
  /// allow joins the same proposal, so allowing two starts one stage.
  roomAllowTools(taskId: UUID, messageId: string): Result {
    const task = this.tasks.get(taskId);
    const message = task?.room?.messages.find((m) => m.id === messageId);
    const refused = message?.refused;
    if (!task || !message || !refused || message.speaker.kind !== 'member') return { ok: false, error: 'That report is gone.' };
    if (refused.allowed) return { ok: true };
    if (!this.deps.allowTools) return { ok: false, error: 'Tools can’t be changed from here.' };
    const saved = this.deps.allowTools(refused.flowId, refused.tools);
    if (!saved.ok) return saved;
    refused.allowed = true;
    const { workerId, name } = message.speaker;
    const stageIndex = message.workReport?.stage ?? task.stages.findIndex((st) => st.fromRoom?.exchange === message.exchange && st.assignments.some((a) => a.workerId === workerId));
    const stage = task.stages[stageIndex];
    const ask = stage?.assignments.find((a) => a.workerId === workerId)?.ask;
    const tools = joinNames(refused.tools);
    // Giving it the tool is the OK to use it: the re-run starts with that
    // approved, rather than stopping to ask you for what you just allowed.
    const grant = refused.tools.map((t) => t.toLowerCase().trim());
    // A continued task keeps the tool allowed but offers no re-run here.
    if (stage && ask && !task.continuedAs) {
      // A re-run of this stage you already started is joined while it runs,
      // rather than proposed again behind it: a proposal can't start while
      // work runs, so the second member you allowed waited on the first.
      const rerun = task.room!.messages.find((m) => {
        const h = m.handoff;
        if (h?.rerunOf !== stageIndex) return false;
        if (h.status === 'proposed' || h.status === 'queued') return true;
        const running = h.stage !== undefined ? task.stages[h.stage] : undefined;
        return h.status === 'started' && h.stage === task.stageIndex && running?.status === 'running' && isTaskActive(task.status);
      });
      const waiting = task.room!.messages.find((m) => m.handoff?.status === 'proposed');
      if (rerun) {
        const h = rerun.handoff!;
        if (!h.assignments.some((a) => a.workerId === workerId)) {
          h.assignments.push({ workerId, workerName: name, ask, grant });
          rerun.text = `${joinNames(h.assignments.map((a) => a.workerName))} can now use what they were refused. Run "${stage.title}" again for them?`;
          const running = h.status === 'started' && h.stage !== undefined ? task.stages[h.stage] : undefined;
          if (running && !running.assignments.some((a) => a.workerId === workerId)) {
            // The launch loop walks the live list, so a launch still in
            // flight picks this up too; otherwise start it here.
            running.assignments.push({ workerId, workerName: name, ask, status: 'pending', grant });
            void this.launchMemberStage(taskId, h.stage!);
          }
        }
      } else if (!waiting) {
        this.pushMessage(task, { kind: 'coordinator' }, `${name} can now use ${tools}. Run "${stage.title}" again for them?`, {
          exchange: message.exchange,
          handoff: { title: stage.title, status: 'proposed', rerunOf: stageIndex, assignments: [{ workerId, workerName: name, ask, grant }] },
        });
      }
    }
    this.fileConversation(task);
    this.persist(task);
    return { ok: true };
  }

  private async rewritePack(taskId: UUID, fresh: TeamMessage[], changes: string[] = [], asked?: string): Promise<void> {
    const key = `room:${taskId}`;
    const task = this.tasks.get(taskId);
    if (!task?.pack || this.turning.has(key)) return;
    this.turning.add(key);
    try {
      const res = await this.coordinatorSays(task, 'Coordinator', {
        doing: 'pack',
        system: TEAM_COORDINATOR_SYSTEM_PROMPT,
        message: buildPackUpdateMessage({
          teamName: task.teamName,
          taskTitle: task.title ?? task.brief,
          brief: task.brief,
          pack: this.packFiles(task),
          conversation: fresh,
          newWork: this.roomWorkSincePack(task),
          version: (task.pack.version ?? 1) + 1,
          ...(changes.length ? { changes } : {}),
          ...(asked ? { asked } : {}),
          madeFiles: task.files
            .filter((f) => f.name.startsWith('files/'))
            .sort((a, b) => b.at - a.at)
            .map((f) => ({ name: f.name, author: f.author })),
        }),
      });
      if (this.stopped(taskId)) return;
      const exchange = task.room?.messages.at(-1)?.exchange ?? 0;
      if (!res.ok) {
        this.pushMessage(task, { kind: 'coordinator' }, `Could not update the pack: ${res.error}`, { exchange, failed: true });
        return;
      }
      const update = parsePackUpdate(res.text);
      const version = (task.pack.version ?? 1) + 1;
      const current: Array<{ name: string; body: string }> = [];
      // Keep the version being replaced, beside the pack, so nothing the
      // conversation changed is lost.
      for (const name of task.pack.files) {
        const body = this.store.readFile(taskId, name);
        if (body === null) continue;
        current.push({ name: name.replace(/^pack\//, ''), body });
        const kept = name.replace(/^pack\//, `pack-v${version - 1}/`);
        this.store.writeFile(taskId, kept, body);
        const was = task.files.find((f) => f.name === name);
        this.recordFile(task, { name: kept, author: 'Coordinator', at: was?.at ?? task.pack.updatedAt ?? this.now() });
      }
      // Only what changed comes back; the rest carries over as it was.
      const next = applyPackUpdate(current, update);
      const at = this.now();
      const changed = new Set(next.changed.map((n) => `pack/${safeTeamFileName(n)}`));
      const names: string[] = [];
      // A member's file goes in as they made it; whatever was typed under
      // that name gives way to it.
      const included = new Set(update.includes.map((i) => `pack/${i.name}`.toLowerCase()));
      for (const f of next.files) {
        const name = `pack/${safeTeamFileName(f.name)}`;
        if (changed.has(name) && !included.has(name.toLowerCase())) {
          this.store.writeFile(taskId, name, f.body);
          this.recordFile(task, { name, author: 'Coordinator', at });
        }
        names.push(name);
      }
      const failed = [...next.failed];
      const folder = task.files.map((f) => f.name).filter((n) => !n.startsWith('pack'));
      for (const inc of update.includes) {
        // Only a file the folder lists: `from` is the model's word.
        const from = resolveTaskFileRef(folder, inc.from);
        const listed = from ? task.files.find((f) => f.name === from) : undefined;
        const bytes = listed ? this.store.readBytes(taskId, listed.name) : null;
        if (!listed || !bytes) {
          failed.push({ name: inc.name, why: `no file ${inc.from} in the shared folder` });
          continue;
        }
        const name = names.find((n) => n.toLowerCase() === `pack/${inc.name}`.toLowerCase()) ?? `pack/${inc.name}`;
        const was = this.store.readBytes(taskId, name);
        this.store.writeBytes(taskId, name, bytes);
        if (!was || !was.equals(bytes)) {
          this.recordFile(task, { name, author: listed.author, at });
          changed.add(name);
        } else {
          changed.delete(name);
        }
        if (!names.includes(name)) names.push(name);
      }
      task.pack = {
        summary: update.summary || task.pack.summary,
        files: names,
        version,
        updatedAt: at,
        changed: names.filter((n) => changed.has(n)),
        // Judged again with the update; as it was when the reply didn't say.
        ...(update.outcome
          ? { outcome: update.outcome, ...(update.missing ? { missing: update.missing } : {}) }
          : { ...(task.pack.outcome ? { outcome: task.pack.outcome } : {}), ...(task.pack.missing ? { missing: task.pack.missing } : {}) }),
      };
      if (task.room) task.room.foldedThrough = task.room.messages.length + 1;
      const missed = failed.length
        ? ` Couldn't make ${failed.length === 1 ? 'one change' : `${failed.length} changes`}: ${failed
            .map((f) => `${f.name} (${f.why})`)
            .join('; ')}. Ask again to retry ${failed.length === 1 ? 'it' : 'them'}.`
        : '';
      this.pushMessage(task, { kind: 'coordinator' }, `Updated the pack (version ${version}). ${update.summary}${missed}`, { exchange });
      // A changed pack is a pack to read again.
      if (task.status === 'done') task.status = 'review';
    } catch (err) {
      this.pushMessage(task, { kind: 'coordinator' }, `Could not update the pack: ${String(err)}`, {
        exchange: task.room?.messages.at(-1)?.exchange ?? 0,
        failed: true,
      });
    } finally {
      this.turning.delete(key);
      this.roomTurnKey.delete(taskId);
      this.roomStopped.delete(taskId);
      if (task.room) task.room.busy = null;
      this.fileConversation(task);
      this.persist(task);
      queueMicrotask(() => this.drainRoomQueue(taskId));
    }
  }

  private async coordinatorSays(
    task: TeamTask,
    label: string,
    args: { system: string; message: string; attachments?: Attachment[]; doing?: 'pack' },
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const cancelKey = `team:${task.id}:room:${this.newId()}`;
    const { doing, ...turn } = args;
    this.setSpeaking(task, label, cancelKey, doing);
    return this.deps.coordinatorTurn({ ...turn, cancelKey, onProgress: this.progressFor(task.id, 'room') });
  }

  private async memberSays(
    task: TeamTask,
    worker: Worker,
    prompt: string,
    attachments: Attachment[] = [],
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const cancelKey = `team:${task.id}:room:${this.newId()}`;
    this.setSpeaking(task, worker.name, cancelKey);
    return this.deps.memberTurn({
      worker,
      prompt,
      cancelKey,
      onProgress: this.progressFor(task.id, 'room'),
      ...(attachments.length ? { attachments } : {}),
    });
  }

  private setSpeaking(task: TeamTask, speaker: string, cancelKey: string, doing?: 'pack'): void {
    task.room = task.room ?? { messages: [] };
    task.room.busy = { speaker, since: this.now(), ...(doing ? { doing } : {}) };
    this.roomTurnKey.set(task.id, cancelKey);
    this.deps.emit({ type: 'teamTaskProgress', taskId: task.id, stage: 'room', tail: '', chars: 0 });
    this.persist(task);
  }

  private stopped(taskId: UUID): boolean {
    return this.roomStopped.has(taskId) || !this.tasks.has(taskId);
  }

  private pushMessage(
    task: TeamTask,
    speaker: TeamSpeaker,
    text: string,
    opts: { exchange?: number; wrapUp?: boolean; failed?: boolean; attachments?: string[]; handoff?: TeamHandoff } = {},
  ): TeamMessage {
    task.room = task.room ?? { messages: [] };
    const message: TeamMessage = {
      id: this.newId(),
      speaker,
      text,
      at: this.now(),
      exchange: opts.exchange ?? task.room.messages.at(-1)?.exchange ?? 0,
      ...(opts.wrapUp ? { wrapUp: true } : {}),
      ...(opts.failed ? { failed: true } : {}),
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      ...(opts.handoff ? { handoff: opts.handoff } : {}),
    };
    task.room.messages.push(message);
    return message;
  }

  /// Save what you attached into the shared folder, under `attachments/`, so
  /// it outlives the message and later stages can read it. Returns the
  /// task-folder names.
  private saveAttachments(task: TeamTask, attachments: Attachment[]): string[] {
    const names: string[] = [];
    const at = this.now();
    for (const a of attachments) {
      const base = safeTeamFileName(a.label?.trim() || `attachment${extensionFor(a.mimeType)}`);
      let name = `attachments/${base}`;
      for (let n = 2; task.files.some((f) => f.name === name) || names.includes(name); n++) {
        name = `attachments/${base.replace(/(\.[^.]+)?$/, (ext) => `-${n}${ext}`)}`;
      }
      try {
        this.store.writeBytes(task.id, name, Buffer.from(a.dataBase64, 'base64'));
        this.recordFile(task, { name, author: 'You', at });
        names.push(name);
      } catch (err) {
        log('warn', 'teams', `Could not save attachment ${base} for ${task.id}`, err);
      }
    }
    return names;
  }

  /// Rebuild attachments from the shared folder — after a restart, a re-plan
  /// or "keep debating", the files are what remains of them.
  private loadAttachments(task: TeamTask, names: string[] | undefined): Attachment[] {
    const out: Attachment[] = [];
    for (const name of names ?? []) {
      const bytes = this.store.readBytes(task.id, name);
      if (!bytes) continue;
      const label = name.split('/').pop() ?? name;
      out.push({ id: name, label, mimeType: mimeFor(label), dataBase64: bytes.toString('base64'), size: bytes.length });
    }
    return out;
  }

  private ownPieces(task: TeamTask, name: string): FolderFile[] {
    return task.files
      .filter((f) => f.author === name && !f.name.startsWith('pack') && !f.name.startsWith('files/'))
      .map((f) => ({ name: f.name, author: f.author, body: this.store.readFile(task.id, f.name) ?? '' }));
  }

  /// Reports from work handed off since the pack was last written.
  private roomWorkSincePack(task: TeamTask): FolderFile[] {
    const since = task.pack?.updatedAt ?? 0;
    return task.stages
      .filter((s) => s.fromRoom && (s.finishedAt ?? 0) > since)
      .flatMap((s) => s.assignments)
      .filter((a): a is TeamAssignment & { file: string } => a.status === 'done' && !!a.file)
      .map((a) => ({ name: a.file, author: a.workerName, body: this.store.readFile(task.id, a.file) ?? '' }));
  }

  private packFiles(task: TeamTask): FolderFile[] {
    return (task.pack?.files ?? []).map((name) => ({
      name,
      author: 'Coordinator',
      body: this.store.readFile(task.id, name) ?? '',
    }));
  }

  private fileConversation(task: TeamTask): void {
    if (!task.room?.messages.length) return;
    try {
      this.store.writeFile(task.id, 'conversation.md', conversationMarkdown(task.title ?? task.brief, task.room.messages));
      this.recordFile(task, { name: 'conversation.md', author: 'You and the team', at: this.now() });
    } catch (err) {
      log('warn', 'teams', `Could not file the conversation for ${task.id}`, err);
    }
  }

  private spent(task: TeamTask): number {
    const runIds = task.stages.flatMap((s) => s.assignments.map((a) => a.runId)).filter((id): id is UUID => !!id);
    return Math.round(this.deps.spendForRuns(runIds) * 100) / 100;
  }

  private persist(task: TeamTask): void {
    task.updatedAt = this.now();
    this.store.saveTask(task);
    this.deps.emit({ type: 'teamTaskUpdate', task: structuredClone(task) });
    // A task that no longer holds its team lets the next one in line start.
    if (!blocksNewTask(task) && task.status !== 'queued') queueMicrotask(() => this.startNextTask(task.teamId));
  }
}

/// Attachments readable as text; anything else is named, not pasted.
const TEXT_ATTACHMENT = /\.(md|markdown|txt|csv|tsv|json|ya?ml|html?|xml)$/i;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
};

function mimeFor(name: string): string {
  return MIME_BY_EXT[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

function extensionFor(mimeType: string): string {
  const hit = Object.entries(MIME_BY_EXT).find(([, m]) => m === mimeType);
  return hit ? `.${hit[0]}` : '';
}

interface CopiedFile {
  /// Where it sat in the run's folder (`designs/00-index.html`).
  rel: string;
  /// Where it now sits in the task folder (`files/lena/designs/00-index.html`).
  shared: string;
  sourcePath: string;
}

/// Kinds of file read into a piece as text; anything else is linked.
const INLINE_FILE = /\.(md|markdown|txt)$/i;

/// A finished run's deliverables as one document: the answer (the run's last
/// STEP output) first, then earlier steps, then the notes it wrote, then the
/// files it made — linked, not pasted, so a page of HTML is a page you open.
function pieceText(
  artifacts: Array<{ name: string; body?: string; sourcePath?: string }>,
  copied: CopiedFile[],
): string {
  const steps = artifacts.filter((a) => !a.sourcePath && a.body?.trim());
  const notes = artifacts
    .filter((a) => a.sourcePath && INLINE_FILE.test(a.name))
    .map((a) => ({ name: a.name, text: readText(a.sourcePath) }))
    .filter((n) => n.text?.trim());
  const parts: string[] = [];
  if (steps.length > 0) {
    parts.push(clip(steps[steps.length - 1].body!, PIECE_MAX_CHARS));
    const earlier = steps.slice(0, -1);
    if (earlier.length > 0) {
      parts.push('', '---', '', '## Supporting material');
      for (const s of earlier) parts.push('', `### ${s.name}`, '', clip(s.body!, SUPPORTING_MAX_CHARS));
    }
  }
  if (notes.length > 0) {
    parts.push('', '## Notes it wrote');
    for (const n of notes) parts.push('', `### ${n.name}`, '', clip(n.text!, SUPPORTING_MAX_CHARS));
  }
  if (copied.length > 0) parts.push('', filesSection(copied));
  return parts.join('\n').trim();
}

function filesSection(copied: CopiedFile[]): string {
  return ['## Files it made', '', 'In the shared folder:', '', ...copied.map((c) => `- \`${c.shared}\``)].join('\n');
}

function readText(sourcePath: string | undefined): string | undefined {
  if (!sourcePath) return undefined;
  try {
    const buf = fs.readFileSync(sourcePath);
    if (buf.subarray(0, 8192).includes(0)) return undefined;
    return buf.toString('utf-8');
  } catch {
    return undefined;
  }
}

function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function firstWords(text: string, max: number): string {
  const line = text.trim().split('\n')[0].replace(/@\S+\s*/g, '').trim();
  const t = line.charAt(0).toUpperCase() + line.slice(1);
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '')}…` : t || 'Follow-up work';
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[… cut; ${text.length - max} more characters]` : text;
}
