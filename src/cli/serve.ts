// `overcli serve` — the daemon.
//
// Everything else in this directory is one-shot: parse a file, run it, exit.
// This is the opposite shape, and the difference is the whole point. The
// scheduler and the standing workers you built in the app have only ever
// existed inside `registerIpc` (src/main/index.ts), so closing the Electron
// window stopped them. Here they run on a box you own, with no window.
//
// There is still no second runtime. `buildDaemonEngines` constructs the same
// engines the app constructs, in the same order; this file only starts them,
// keeps the process alive, and takes them down cleanly on a signal.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { host } from '../main/host';
import { buildDaemonEngines, type DaemonEngines } from './engines';
import { configuredSlackToken, slackEnabled } from '../main/slack/slackSettings';
import { listPeople, type SlackPerson } from '../main/slack/slackApi';
import { fileAskStore, fileAuditStore, listTokens, loadOrgPolicy, orgPolicyPath } from '../main/org/orgStores';
import { startHousekeeping } from '../main/org/housekeeping';
import { purgeEphemeral } from '../main/org/ephemeralPurge';
import type { UUID } from '../shared/types';
import { purgeAgentSessions } from '../main/sessionPurge';
import { forgetWorkLogRuns } from '../main/work/workLog';
import { deleteWorkerJournalEntries, loadWorkerJournal } from '../main/flows/workerJournal';
import { deleteWorkerFile, listWorkerFiles } from '../main/flows/workerFiles';
import { isAdmin, type OrgCaller } from '../shared/org/policy';
import { OrgHistory, OrgHistoryRepo, type BackupLogin } from '../main/org/orgHistory';
import { HISTORY_BACKUP_SECRET } from '../main/org/secrets/service';
import { RULE_LABEL, exportOrgBundle } from '../main/org/orgMigrate';
import { createControlPlane, listenControlPlane } from './controlPlane';
import { createMetricsServer, type MetricsStatus } from './metricsServer';
import { ServerMetrics } from '../main/org/metrics';
import { version } from './version';
import { ensureDefaultProject } from '../main/org/defaultProject';
import { parseControlAddress, type ServeOptions } from './args';
import { EXIT } from './run';
import { nodeHost } from '../main/hostNode';
import { activeWorkerUser, enableWorkerUser, reprobeWorkerSecrets, workerWritableRoots } from '../main/org/workerUser';
import { useTrustedGitRemotes } from '../main/org/serverGit';
import { guardChildCaps } from '../main/org/childCaps';
import os from 'node:os';
import { log } from '../main/diagnostics';
import { SECRETS_ENV, SecretsService, createSecretStore, parseSecretsSpec, type SecretStore } from '../main/org/secrets';
import { autonomousWithoutGrant } from '../main/org/orgService';
import { draftProcessFromImage } from '../main/org/processDraft';
import { testModelIds } from '../main/backends/modelIdTest';
import { modelProvider } from '../main/backends/providerModels';
import { buildBackendEnv, resolveBackendPath } from '../main/backendPaths';
import { Store } from '../main/store';
import { drafterDepsFor } from '../main/org/hireDraft';

/// Node's timer ceiling is 2^31-1 ms; stay comfortably under it.
const KEEP_ALIVE_MS = 1 << 30;

export const LOCK_FILE = 'serve.lock';

export interface ServeHandle {
  engines: DaemonEngines;
  /// Resolves once a signal has been handled and both engines are disposed.
  /// `main` returns this, which is what keeps the process alive: nothing else
  /// is holding the event loop open on purpose.
  done: Promise<number>;
  /// The signal handler. Exposed so a test can fire it directly instead of
  /// signalling the test runner's own process, which would kill vitest.
  shutdown: (signal: string) => void;
}

export interface ServeDeps {
  /// Where the startup and shutdown lines go. stdout in production.
  out: (line: string) => void;
  /// Escalation for a second signal. Defaults to a real `process.exit`; a test
  /// passes its own so it can assert the escalation without dying.
  forceExit?: (code: number) => void;
}

/// Refuse to run two daemons against one state directory.
///
/// Nothing else in overcli guards this, and the failure is silent and bad:
/// both processes `loadAllSchedules()` from the same directory and both arm
/// timers, so every schedule fires TWICE — two worktrees, two branches, two
/// sets of API spend — while both append to the same worker journal and
/// treasury. A stale lock (the holder crashed) is not an error and is taken
/// over; `process.kill(pid, 0)` is the liveness probe, and it throws ESRCH for
/// a pid that is gone.
export function acquireLock(dataDir: string): { ok: true; release: () => void } | { ok: false; heldBy: number } {
  // Self-contained on purpose: the takeover race test runs this function's
  // source in child processes, so it may reach nothing at module scope but
  // `fs`, `path` and `LOCK_FILE`.
  const file = path.join(dataDir, LOCK_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  const temp = path.join(dataDir, `.${LOCK_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(temp, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
  const claim = (): boolean => {
    try {
      fs.linkSync(temp, file);
      return true;
    } catch {
      return false;
    }
  };
  /// The pid in the lock; `null` when there is no lock file at all. A file
  /// that is there but holds no pid (0 or NaN) is corrupt, never a claim in
  /// progress: a claim is a hard link to a fully written temp file, so it
  /// appears complete or not at all.
  const holder = (): number | null => {
    try {
      return Number(fs.readFileSync(file, 'utf-8').trim());
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : NaN;
    }
  };
  const pidOf = (n: number | null): number => (n !== null && Number.isInteger(n) && n > 0 ? n : 0);
  const acquired = { ok: true as const, release: () => {
    try {
      // Only drop it if it is still ours — never delete a lock another
      // process took over after we went stale.
      if (Number(fs.readFileSync(file, 'utf-8').trim()) === process.pid) fs.unlinkSync(file);
    } catch {
      // Nothing to release.
    }
  } };
  try {
    // A few rounds, because the lock can vanish between our failed claim and
    // our read of it — its holder released it. That is not a stale lock to
    // take over, it is a free one to CLAIM, and another contender may already
    // have: unlinking at that point is how two daemons end up running.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (claim()) return acquired;
      const held = holder();
      if (held === null) continue;
      if (pidOf(held) > 0 && held !== process.pid) {
        try {
          process.kill(held, 0);
          return { ok: false, heldBy: held };
        } catch {
          // ESRCH — stale.
        }
      }
      // Serialize stale takeover itself: otherwise two contenders can both
      // observe the old holder and one can unlink the other's fresh claim.
      const takeover = `${file}.takeover`;
      let ownsTakeover = false;
      try {
        fs.linkSync(temp, takeover);
        ownsTakeover = true;
      } catch {
        const takeoverHolder = (() => {
          try { return Number(fs.readFileSync(takeover, 'utf8').trim()); } catch { return 0; }
        })();
        try {
          if (takeoverHolder > 0) process.kill(takeoverHolder, 0);
        } catch {
          try { fs.unlinkSync(takeover); } catch { /* raced */ }
        }
        try {
          fs.linkSync(temp, takeover);
          ownsTakeover = true;
        } catch { /* live contender owns it */ }
      }
      if (!ownsTakeover) return { ok: false, heldBy: pidOf(holder()) || pidOf(held) };
      try {
        // Only remove the exact stale (or corrupt) lock we inspected. If the
        // file changed or vanished since, a new claimant owns it and wins.
        if (Object.is(holder(), held)) fs.unlinkSync(file);
      } catch { /* raced */ }
      finally {
        try { fs.unlinkSync(takeover); } catch { /* gone */ }
      }
      // Losing this second race means another daemon claimed it in the gap.
      if (claim()) return acquired;
      return { ok: false, heldBy: pidOf(holder()) || pidOf(held) };
    }
    // The lock kept appearing and vanishing under us — someone else is
    // cycling on it. Refuse rather than guess.
    return { ok: false, heldBy: pidOf(holder()) };
  } finally {
    try { fs.unlinkSync(temp); } catch { /* linked or already gone */ }
  }
}

/// Build, start, and hold. Returns without waiting, so the caller decides how
/// signals reach `shutdown`.
export function startDaemon(
  opts: ServeOptions,
  deps: ServeDeps,
  secrets?: SecretsService,
): { ok: true; handle: ServeHandle } | { ok: false; exitCode: number; error: string } {
  const engines = buildDaemonEngines({
    stateDir: opts.stateDir,
    policy: opts.permissions,
    allowTools: opts.allowTools,
    ...(opts.maxAccess ? { maxAccess: opts.maxAccess } : {}),
    ...(secrets ? { secrets } : {}),
  });
  // A new Slack token from Setup → Secrets: reconnect with it.
  secrets?.onChange((names) => {
    if (names.some((n) => n.startsWith('OVERCLI_SLACK_')) && slackEnabled()) void engines.slack.start();
  });
  secrets?.start();

  // Read AFTER the engines exist: `buildDaemonEngines` installs the host, and
  // `dataDir()` is what resolves --state-dir / $OVERCLI_HOME / ~/.overcli.
  const dataDir = host().dataDir();

  const lock = acquireLock(dataDir);
  if (!lock.ok) {
    engines.dispose();
    return {
      ok: false,
      exitCode: EXIT.RUN_FAILED,
      error:
        `Another overcli serve (pid ${lock.heldBy}) is already using ${dataDir}.\n` +
        'Two daemons on one state directory fire every schedule twice. Stop that one first.',
    };
  }

  // Worker runs keep what they change outside the server, for the console's
  // thread cards. Runs from the last 30 days that have no record yet are read
  // back once from their steps' session transcripts, shortly after start.
  engines.flowRuntime.keepRunChanges = true;
  setTimeout(() => {
    void (async () => {
      const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
      const files = new Map<string, string>();
      for (const dir of fs.existsSync(root) ? await fs.promises.readdir(root) : []) {
        let names: string[] = [];
        try { names = await fs.promises.readdir(path.join(root, dir)); } catch { continue; }
        for (const n of names) if (n.endsWith('.jsonl')) files.set(n.slice(0, -6), path.join(root, dir, n));
      }
      const read = async (id: string): Promise<string[] | null> => {
        const f = files.get(id);
        if (!f) return null;
        try { return (await fs.promises.readFile(f, 'utf8')).split('\n'); } catch { return null; }
      };
      const done = await engines.flowRuntime.backfillChanges(read, Date.now() - 30 * 24 * 60 * 60_000);
      if (done.runs) log('info', 'serve', `Read back what ${done.runs} past run(s) changed: ${done.changes} change(s).${done.left ? ` ${done.left} more on the next start.` : ''}`);
    })().catch((e: unknown) => {
      const why = `Couldn't read back past runs' changes: ${e instanceof Error ? e.message : String(e)}`;
      log('warn', 'serve', why);
      process.stderr.write(`[overcli] warning: ${why}\n`);
    });
  }, 10_000).unref?.();

  // Schedules fire in the process's local time. A container runs in UTC, so
  // "weekdays at 09:00" would mean 09:00 UTC; the org's time zone, when
  // org.json names one and TZ is not set, makes it 09:00 where the org is.
  const orgZone = loadOrgPolicy().policy.timezone;
  // Set by the operator: theirs to keep. Otherwise the org's, and it follows
  // org.json while running (housekeeping below).
  const zoneFromOrg = !process.env.TZ;
  if (orgZone && zoneFromOrg) process.env.TZ = orgZone;
  engines.scheduler.start();
  engines.capacity.start();
  engines.workerEngine.start();
  for (const w of autonomousWithoutGrant(engines.workerEngine.roster())) engines.workerEngine.save(w);
  const carried = carryOnInterrupted(engines, opts);
  if (carried) deps.out(`runs: carried on ${carried} that a restart cut short`);
  // After those, which have work half done: they get the first places.
  const queued = engines.orchestrator.carryOnQueued();
  if (queued) deps.out(`runs: kept ${queued} that were queued`);
  const asked = engines.org.resumeAsks();
  if (asked) deps.out(`asks: asked ${asked} again that a restart cut short`);
  engines.teams.start();
  engines.triggers.start();
  void ensureDefaultProject().then((dir) => {
    if (dir) deps.out(`projects: none registered, so workers will work in ${dir}. Add repos with overcli projects add.`);
  });
  // Prometheus metrics, on a port of their own. $OVERCLI_METRICS is the
  // container-friendly spelling of --metrics. Setup → Readiness reads
  // metricsStatus, so it's settled before the control plane starts.
  let metricsServer: http.Server | null = null;
  const metricsToken = process.env.OVERCLI_METRICS_TOKEN?.trim() || undefined;
  let metricsStatus: MetricsStatus = { on: false, token: !!metricsToken };
  const metricsAt = opts.metrics ?? (process.env.OVERCLI_METRICS ? parseControlAddress(process.env.OVERCLI_METRICS, '$OVERCLI_METRICS', 9464) : undefined);
  // Built either way: Setup → Readiness previews what /metrics would send
  // even while the port is off. One instance, so the console and Prometheus
  // count each finished run once between them.
  const metrics = new ServerMetrics({
    workers: () => engines.workerEngine.roster(),
    spentThisMonth: () => engines.workerEngine.spendThisMonth(),
    runs: () => engines.flowRuntime.listRuns(),
    waiting: () => engines.workerEngine.waitingCount(),
    pools: () => ({
      answers: { inUse: engines.answerPool?.inUse ?? 0, waiting: engines.answerPool?.waiting ?? 0, cap: engines.answerPool?.cap ?? null },
      code: { ...engines.orchestrator.codeRunLoad(), waiting: engines.orchestrator.codeRunsWaiting() },
      light: engines.orchestrator.lightRunLoad(),
    }),
    counts: () => engines.org.opsCounts(),
    version,
  });
  if (metricsAt && 'error' in metricsAt) {
    metricsStatus = { ...metricsStatus, error: metricsAt.error };
    deps.out(`metrics: not started — ${metricsAt.error}`);
  } else if (metricsAt) {
    const loopback = ['127.0.0.1', '::1', 'localhost'].includes(metricsAt.host);
    metricsServer = createMetricsServer(metrics, {
      ...(metricsToken ? { token: metricsToken } : {}),
      log: deps.out,
      onScrape: (ok) => {
        metricsStatus = { ...metricsStatus, ...(ok ? { lastScrapeAt: Date.now() } : { lastRefusedAt: Date.now() }) };
      },
    });
    listenControlPlane(metricsServer, metricsAt).then(
      () => {
        metricsStatus = { ...metricsStatus, on: true, port: metricsAt.port, loopback };
        const any = ['0.0.0.0', '::', ''].includes(metricsAt.host);
        const shown = any ? 'localhost' : metricsAt.host.includes(':') ? `[${metricsAt.host}]` : metricsAt.host;
        deps.out(`metrics: http://${shown}:${metricsAt.port}/metrics${metricsToken ? ' (bearer token required)' : ''}`);
      },
      (err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        metricsStatus = { ...metricsStatus, error: `Couldn't listen on ${metricsAt.host}:${metricsAt.port}: ${why}` };
        deps.out(`metrics: could not listen on ${metricsAt.host}:${metricsAt.port} — ${why}`);
      },
    );
  }

  // The org's history: each change to its workers, teams, processes and
  // setup, committed to a git repository beside the live files. Off with
  // $OVERCLI_ORG_HISTORY=off.
  const historian: OrgCaller = { name: 'overgo', admin: true };
  const historyRepo = process.env.OVERCLI_ORG_HISTORY === 'off' ? null : new OrgHistoryRepo(path.join(host().dataDir(), 'org-history'));
  // The history's backup remote is one the server wrote itself, in a folder
  // only the server can write: its push is let through the remote guard
  // (serverGit.ts). Not if that folder ever became one workers share.
  if (historyRepo) {
    useTrustedGitRemotes(() => {
      const url = historyRepo.backupUrl();
      return url && !workerWritableRoots().some((r) => isWithin(historyRepo.dir, r)) ? [{ path: historyRepo.dir, url }] : [];
    }, 'org-history');
  }
  const orgHistory =
    !historyRepo
      ? null
      : new OrgHistory({
          repo: historyRepo,
          snapshot: () => {
            const res = exportOrgBundle(engines.org, engines.processes, historian, 'server', engines.access, { forHistory: true });
            return res.ok ? res.bundle : null;
          },
          isAdmin: (c) => isAdmin(loadOrgPolicy().policy, c),
          setRules: engines.access ? (c, patch) => engines.access!.setRules(c, patch) : undefined,
          setHandbook: (c, text) => engines.org.setHandbook(c, text),
          ruleLabel: (k) => RULE_LABEL[k] ?? k,
          login: secrets
            ? {
                get: async () => {
                  const raw = await secrets.getPrivate(HISTORY_BACKUP_SECRET);
                  const v = raw ? (JSON.parse(raw) as Partial<BackupLogin>) : null;
                  return v && typeof v.host === 'string' && typeof v.username === 'string' && typeof v.token === 'string' ? { host: v.host, username: v.username, token: v.token } : null;
                },
                set: (login) => secrets.setPrivate(HISTORY_BACKUP_SECRET, JSON.stringify(login)),
                remove: () => secrets.removePrivate(HISTORY_BACKUP_SECRET),
              }
            : undefined,
          record: (c, what) => fileAuditStore.append({ at: Date.now(), by: c.name, ...(c.slackUserId ? { slackUserId: c.slackUserId } : {}), what }),
          now: () => Date.now(),
          log: deps.out,
        });
  if (orgHistory) engines.org.setOnRecorded((e) => orgHistory.note(e));
  // The org as it is at start, then a look every ten minutes for anything
  // changed that nothing recorded.
  const historyStart = orgHistory ? setTimeout(() => void orgHistory.start().then(() => orgHistory.save(true)), 20_000) : null;
  historyStart?.unref?.();
  const historySweep = orgHistory ? setInterval(() => orgHistory.save(), 10 * 60_000) : null;
  historySweep?.unref?.();

  // The org control plane: MCP at /mcp, the console at /. $OVERCLI_CONTROL
  // is the container-friendly spelling of --control.
  let control: http.Server | null = null;
  const controlAt = opts.control ?? (process.env.OVERCLI_CONTROL ? parseControlAddress(process.env.OVERCLI_CONTROL) : undefined);
  if (controlAt && 'error' in controlAt) {
    deps.out(`control: not started — $OVERCLI_CONTROL: ${controlAt.error}`);
  } else if (controlAt) {
    const server = createControlPlane({ history: orgHistory ?? undefined, org: engines.org, access: engines.access, sso: engines.sso, connections: engines.connections, triggers: engines.triggers, processes: engines.processes, testSystems: engines.testSystems, slackConversations: engines.slackConversations,
      draftProcess: (input) => draftProcessFromImage(drafterDepsFor(engines.runner), input), slackPeople: slackDirectory(), log: deps.out,
      metrics: () => metricsStatus,
      metricsText: () => metrics.render(),
      capacity: () => engines.capacity.report(),
      // Logged: who told it to ignore the week before, and when.
      capacityStartOver: (c) => {
        engines.capacity.startOver();
        fileAuditStore.append({ at: Date.now(), by: c.name, ...(c.slackUserId ? { slackUserId: c.slackUserId } : {}), what: 'Set Capacity to judge the server’s size only from now on.' });
        return engines.capacity.report();
      },
      testModelIds: (models) => {
        const bin = resolveBackendPath('claude', Store.load().settings.backendPaths.claude);
        return testModelIds(models, { bin, env: buildBackendEnv(process.env, bin), provider: modelProvider() });
      } });
    control = server;
    listenControlPlane(server, controlAt).then(
      () => {
        // Listening on every interface (0.0.0.0, ::) is not an address anyone
        // can open: on this machine it is localhost.
        const any = ['0.0.0.0', '::', ''].includes(controlAt.host);
        const shown = any ? 'localhost' : controlAt.host.includes(':') ? `[${controlAt.host}]` : controlAt.host;
        deps.out(`control: http://${shown}:${controlAt.port}/ (console) and /mcp`);
        if (listTokens().length === 0) {
          // First run: nobody can sign in yet. Rather than send the operator
          // off to mint a token, hand them a one-time link that signs the
          // first admin in — the same invite anyone else gets.
          const policy = loadOrgPolicy().policy;
          const first = policy.admins[0];
          const base = policy.publicUrl ?? `http://${shown}:${controlAt.port}`;
          void engines.access
            .invite({ name: 'overcli', admin: true }, { name: 'Admin', ...(first ? { slackUserId: first } : {}), role: 'admin', setup: true }, base)
            .then((res) => {
              if (res.ok) deps.out(`control: nobody has signed in yet. Open this once to sign in as the first admin: ${res.link}`);
            });
        }
        const policy = loadOrgPolicy();
        if (!policy.fromFile) deps.out(`control: no ${orgPolicyPath()} yet — set it up in the console (Setup → Readiness → Who the org is), or run overcli org init. Until then only admins may hire.`);
      },
      (err: unknown) => deps.out(`control: could not listen on ${controlAt.host}:${controlAt.port} — ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  if (slackEnabled()) {
    void engines.slack.start().then((res) => {
      if (res.ok) deps.out('slack: connected — workers DM their managers');
      else deps.out(`slack: not connected — ${res.error}`);
    });
  }

  const schedules = engines.scheduler.list();
  const enabled = schedules.filter((s) => s.enabled).length;
  const workers = engines.workerEngine.workerIds().length;
  deps.out(
    `overcli serve — ${schedules.length} schedule(s) (${enabled} enabled), ` +
      `${workers} worker(s) from ${dataDir}`,
  );
  deps.out(`permissions: ${opts.permissions}; pid ${process.pid}; Ctrl-C or SIGTERM to stop`);

  // Without this the process exits immediately on an empty state directory.
  // `SchedulerEngine.arm()` returns early with `// nothing enabled — no timer
  // at all` (scheduler.ts:289) when no schedule is due, and the worker engine
  // does the same, so with nothing to run neither engine holds the event loop
  // open and node would fall straight out of `main`. A daemon with no work yet
  // still has to be up — the user may add a schedule from the app.
  const keepAlive = setInterval(() => {}, KEEP_ALIVE_MS);
  // A console ask's handed-off work, back to its worker to finish up once it
  // ends. Slack's front door does its own, to answer in the thread.
  const handBack = setInterval(() => engines.org.handBackDue(), 30_000);
  // Workers whose onboarding notes are a week old learn again.
  const relearn = setInterval(() => engines.org.refreshKnowledgeDue(), 30 * 60_000);
  // Workers in trouble, a change that backfired, a test that finished.
  const tuningWatch = setInterval(() => void engines.org.tuningWatchDue(), 30 * 60_000);
  tuningWatch.unref?.();

  const everyone: OrgCaller = { name: 'overcli', admin: true };
  const housekeeping = startHousekeeping({
    policy: () => loadOrgPolicy().policy,
    workers: () => engines.org.listWorkers(everyone),
    managerSlackId: (id) => engines.org.managerSlackId(id),
    pool: { get: () => engines.workerEngine.treasury().treasury.monthlyUSD, set: (usd) => engines.workerEngine.setTreasury(usd) },
    rearm: () => {
      engines.scheduler.onHostResume();
      engines.workerEngine.onHostResume();
    },
    notify: (to, title, body) => engines.commands.tellPeople(to, title, body),
    audit: fileAuditStore,
    runs: { list: () => engines.flowRuntime.listRuns(), delete: (runId) => engines.flowRuntime.deleteRun({ runId }) },
    stateFile: path.join(dataDir, 'org', 'housekeeping.json'),
    log: deps.out,
    zoneFromOrg,
    purgeEphemeral: () =>
      purgeEphemeral({
        policy: () => loadOrgPolicy().policy,
        workers: () => engines.workerEngine.roster(),
        ledger: engines.ephemeralLedger,
        purgeSessions: (ids) => purgeAgentSessions(ids),
        forgetConversations: (id, ended) => engines.workerEngine.forgetConversations(id as UUID, ended),
        runs: { list: () => engines.flowRuntime.listRuns(), delete: (runId) => engines.flowRuntime.deleteRun({ runId: runId as UUID, force: true }) },
        runActivity: engines.runActivity,
        workLog: { forget: forgetWorkLogRuns },
        orchestrations: { list: () => engines.orchestrator.list(), delete: (id) => engines.orchestrator.delete({ id: id as UUID }) },
        asks: fileAskStore,
        journal: { list: loadWorkerJournal, delete: (workerId, ids) => deleteWorkerJournalEntries(workerId, { ids }) },
        files: { list: listWorkerFiles, delete: deleteWorkerFile },
        audit: fileAuditStore,
        log: deps.out,
      }),
  });

  let resolveDone: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      // The first shutdown is still in flight and the user asked again. They
      // are entitled to an exit now, even if that strands a backend process.
      deps.out(`${signal} again — forcing exit.`);
      (deps.forceExit ?? ((code: number) => process.exit(code)))(EXIT.OK);
      return;
    }
    shuttingDown = true;
    deps.out(`${signal} — stopping schedules and workers.`);
    clearInterval(keepAlive);
    clearInterval(handBack);
    clearInterval(relearn);
    clearInterval(tuningWatch);
    if (historyStart) clearTimeout(historyStart);
    if (historySweep) clearInterval(historySweep);
    housekeeping.stop();
    secrets?.stop();
    engines.triggers.stop();
    control?.close();
    metricsServer?.close();
    try {
      engines.dispose();
    } finally {
      lock.release();
    }
    resolveDone(EXIT.OK);
  };

  return { ok: true, handle: { engines, done, shutdown } };
}

/// The command as `main` calls it: start, wire real signals, wait forever.
export async function serveCommand(opts: ServeOptions, deps: ServeDeps): Promise<number> {
  // Before anything is spawned: the capabilities the entrypoint hands the
  // server stay with the server (childCaps.ts).
  const caps = guardChildCaps();
  if (!caps.ok) {
    process.stderr.write(`${caps.error}\n`);
    return EXIT.BAD_INPUT;
  }
  if (caps.dropping) deps.out('the server\'s capabilities are dropped from every process it starts');
  // Secrets first: the engines, Slack and git read them from the environment.
  const secrets = await loadSecrets(opts, deps);
  if (!secrets.ok) {
    process.stderr.write(`${secrets.error}\n`);
    return EXIT.BAD_INPUT;
  }
  // Before anything spawns a worker: as a user of their own, when the
  // operator asked for that and the check passes; otherwise not at all.
  const workerUser = await enableWorkerUser({
    env: process.env,
    dataDir: nodeHost({ dataDir: opts.stateDir }).dataDir(),
    home: os.homedir(),
    cli: resolveBackendPath('claude') ?? undefined,
  });
  if (!workerUser.ok) {
    for (const line of workerUser.lines) process.stderr.write(`${line}\n`);
    return EXIT.BAD_INPUT;
  }
  for (const line of workerUser.lines) deps.out(line);
  const started = startDaemon(opts, deps, secrets.service);
  if (!started.ok) {
    process.stderr.write(`${started.error}\n`);
    return started.exitCode;
  }
  // systemd sends SIGTERM on `systemctl stop`; Ctrl-C sends SIGINT. Both mean
  // the same thing here. Exit 0 rather than the 128+n convention because a
  // clean, intentional stop is a success, and systemd would otherwise need
  // SuccessExitStatus configured to agree.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => started.handle.shutdown(signal));
  }
  watchWorkerSecrets(nodeHost({ dataDir: opts.stateDir }).dataDir(), () => started.handle.shutdown('SIGTERM'));
  return started.handle.done;
}

/// The startup check skips secret files that don't exist yet, which on a new
/// volume is most of them. Once the server has made them, and every few
/// hours after, check again that a worker can read none; stop when it can.
function watchWorkerSecrets(dataDir: string, stop: () => void): void {
  if (!activeWorkerUser()) return;
  const check = () => void reprobeWorkerSecrets({ dataDir, home: os.homedir() }).then((res) => {
    if (res.ok) return;
    for (const line of res.lines) process.stderr.write(`worker user: ${line}\n`);
    process.stderr.write('A worker can read a secret file, so the server is stopping. See deploy/docs/security.md.\n');
    stop();
  });
  setTimeout(check, 60_000).unref();
  setInterval(check, 6 * 3_600_000).unref();
}

/// Worker runs a restart cut short (a deploy, an upgrade, a crash) pick up
/// where they stopped, at the start of the step they were in. A step that
/// acts outside the server was already turned back into an approval when
/// the run was restored (runtime.ts), so nothing is pushed or sent twice
/// without a person saying so. A day old or more, they wait for someone.
/// They run under the allow-list the server has now, not the one they
/// started with.
function carryOnInterrupted(engines: DaemonEngines, opts: ServeOptions): number {
  let count = 0;
  for (const run of engines.flowRuntime.listRuns()) {
    if (!run.workerId || run.state.kind !== 'paused' || run.state.reason !== 'interrupted') continue;
    if (Date.now() - run.createdAt > 24 * 3_600_000) continue;
    if (run.unattended && opts.permissions === 'allow-list') run.unattendedAllowedTools = opts.allowTools;
    if (engines.flowRuntime.resumeRun({ runId: run.id }).ok) count++;
  }
  return count;
}

/// The secrets store $OVERCLI_SECRETS names (an encrypted file by default),
/// read once before anything starts.
async function loadSecrets(opts: ServeOptions, deps: ServeDeps): Promise<{ ok: true; service: SecretsService } | { ok: false; error: string }> {
  const spec = parseSecretsSpec(process.env[SECRETS_ENV]);
  if (!spec.ok) return spec;
  let store: SecretStore;
  try {
    store = await createSecretStore(spec.spec, nodeHost({ dataDir: opts.stateDir }).dataDir());
  } catch (err) {
    return { ok: false, error: `secrets: could not open the store: ${err instanceof Error ? err.message : String(err)}` };
  }
  const service = new SecretsService({ store, log: deps.out });
  const loaded = await service.load();
  deps.out(loaded.ok ? `secrets: ${store.where}${store.readOnly ? ' (read-only)' : ''}` : `secrets: ${loaded.error} — starting with the environment only`);
  if (store.warning) deps.out(`secrets: ${store.warning}`);
  return { ok: true, service };
}

/// People in the org's Slack, for the invite picker: listed once and kept
/// ten minutes, since a directory read pages through the whole workspace.
function slackDirectory(): () => Promise<SlackPerson[]> {
  let cache: { at: number; people: SlackPerson[] } | null = null;
  return async () => {
    if (cache && Date.now() - cache.at < 10 * 60_000) return cache.people;
    const bot = configuredSlackToken('bot');
    if (!bot) return [];
    const res = await listPeople(bot);
    if (!res.ok) return cache?.people ?? [];
    cache = { at: Date.now(), people: res.data };
    return res.data;
  };
}

/// Whether `dir` is `root` or inside it.
function isWithin(dir: string, root: string): boolean {
  const d = path.resolve(dir);
  const r = path.resolve(root);
  return d === r || d.startsWith(r + path.sep);
}
