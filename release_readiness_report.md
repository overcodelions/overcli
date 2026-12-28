# Release readiness: overcli `master` @ `9b5df5e` (2026-12-27)

## (a) Verdict: GO WITH RISK

**No blockers.** Nothing in `v0.32.1..9b5df5e` has to be fixed before release. The deciding factor is the new repo sync: it is well guarded overall, but in uncommon cases it can lose a person's work, although its own code says "nothing here can lose work". It is not a blocker because plain `git pull` and `git switch` overwrite ignored files the same way, and the trigger is rare.

**Recommended before you cut the release:** three small fixes, all in `src/main/repoSync.ts`.
1. `RRW-reposync-overwrites-ignored-files`: Sync can permanently overwrite a gitignored file, such as a local `.env`.
2. `RRW-reposync-stash-drops-merge-state`: stashing during an unfinished merge discards the merge.
3. `RRW-reposync-poll-runs-planted-fsmonitor`: the background check can run a command planted by a sandboxed flow step.

One finding in already-shipped code, `RRW-watch-test-runs-as-server-role`, also deserves a prompt fix. It does not need a hotfix or change this verdict.

**Checks run on `9b5df5e`**

| Check | Result |
|---|---|
| Typecheck, `tsconfig.main.json` | Passed |
| Typecheck, `tsconfig.json` (renderer) | Passed |
| `npx vitest run` | **Exited 1.** 10,058 tests passed and 13 were skipped. 2 of 696 test files failed and 1 was skipped. |

The two failed files are `src/main/sandbox/seatbeltProfile.live.test.ts` and `src/main/services/portOwners.live.test.ts`. Both stopped on permission errors (`EPERM`) creating a folder in the home directory and running `ps`. That points to this run's own restrictions, not a code fault, but **it means the live macOS sandbox tests did not run here**. Run both files in a normal terminal before release.

**Not run:** the app itself, `npm audit`, and a rollback to 0.32.1. Whether 0.32.1 can still open secrets saved by this version is unknown.

## (b) Lens grades

| Lens | Grade | Summary |
|---|---|---|
| Quality and correctness | B | Sync refuses the obvious dangerous moves and has good tests; effort, critic choices, navigation and tallies had no defects.<br>Two medium work-loss cases and five low issues remain, mostly around stashing. |
| Performance | B− | The four new findings are all low and concern sync with many repos or very large edits.<br>Two older mediums are still open: the scheduler stall and the cost of saving org history. |
| Professionalism | B+ | The changelog is thorough.<br>Sync is missing from the user guide, one changelog line is inaccurate, and one error message can lead someone to pop the wrong stash. |
| Security | B− | No new critical or high issue; the Markdown change and overapi's public-address guard held up.<br>Two new mediums join an older HIGH and three older mediums that are still open. |

## (c) Blockers

None.

## (d) Non-blocking findings in this release

There are 16, all new. "Reproduced" means the git commands were replayed in a throwaway repo; the app was not run.

### Medium: fix before release if you can

1. **`RRW-reposync-overwrites-ignored-files`** (quality). `src/main/repoSync.ts:94`, `:130`, also `:225`. Reproduced.
   - **Failure scenario:** Someone keeps their own values in a gitignored `local.env`, and upstream commits a file at that path. The repo shows as ready. **Sync** or **Switch** replaces their file with no warning, stash or copy.
   - **Suggested fix:** Pass `--no-overwrite-ignore` to both `merge --ff-only` and `switch`, and add an ignored-file test. Both forms were confirmed to refuse and keep the file. Correct the promises at `:6` and `:17-18` if this is not fixed.
2. **`RRW-reposync-stash-drops-merge-state`** (quality). `src/main/repoSync.ts:196-205`; button at `src/renderer/components/RepoSyncFix.tsx:95`. Reproduced.
   - **Failure scenario:** Someone has resolved and staged a merge but not committed it, then clicks **Stash and switch**. **Put back** restores the files but not the merge. The next commit has one parent, and the same conflicts can return later.
   - **Suggested fix:** Refuse when `MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD` exists, and add a test.
3. **`RRW-reposync-poll-runs-planted-fsmonitor`** (security, macOS). `src/main/repoSync.ts:62` and the `repoEdits` diffs; timer at `src/renderer/repoSyncStore.ts:236-260`; sandbox gap at `src/main/sandbox/seatbeltProfile.ts:248-262`. Reproduced.
   - **Failure scenario:** A prompt-injected step working in the main checkout creates a nested repo whose `core.fsmonitor` points to its own script, and adds that repo to the main index. The next background `git status` runs the script as the user, outside the sandbox and with no click. The sandbox gap is older; the unattended trigger is new.
   - **Suggested fix:** Pass `-c core.fsmonitor=false` on every git call in `repoSync.ts`. This was confirmed for `status`. For `diff`, `--ignore-submodules=dirty` was confirmed. Later, block writes to nested repos' `config` and `hooks`.

### Low

4. **`RRW-reposync-stash-label-whitespace`** (quality). `src/main/repoSync.ts:190`, `:202-205`. Reproduced.
   - **Failure scenario:** In a folder whose path has two spaces in a row, the edits are stashed but the app says "Git couldn't stash these edits". No **Put back** row appears, so the edits seem lost.
   - **Suggested fix:** Label the stash with a hash of the path. If the stash succeeds but isn't found, point to `git stash list`.
5. **`RRW-reposync-dirty-submodule-strands-stash`** (quality). `src/main/repoSync.ts:201-211`, `:220`; `RepoSyncFix.tsx:214`. The git behaviour was reproduced; the refusals were confirmed by reading.
   - **Failure scenario:** A repo has an edited file and a modified submodule. The file is stashed, the submodule stays dirty, and both the move and the put-back are refused. The edits stay in the stash until the submodule is cleaned by hand.
   - **Suggested fix:** Refuse before stashing when a changed entry is a submodule.
6. **`RRW-reposync-putback-deleted-branch`** (quality). `src/main/repoSync.ts:221-223`, `:243-251`. The git error was reproduced; the message was confirmed by reading.
   - **Failure scenario:** Edits are stashed from `feat/x`, which is then deleted after its PR merges. **Put back** reports a conflict and says to pop the stash on a branch that no longer exists.
   - **Suggested fix:** Check that the branch exists first, and offer to apply the edits to the current branch.
7. **`RRW-reposync-stash-pop-advice`** (professionalism). `src/main/repoSync.ts:222`. Reproduced.
   - **Failure scenario:** The conflict message says to run `git stash pop`. If a newer, unrelated stash is on top, that one is applied and dropped, and overcli's stash stays behind.
   - **Suggested fix:** Name the exact stash entry in the message.
8. **`RRW-reposync-default-branch-option-injection`** (security). `src/main/repoSync.ts:103-112`, used at `:130`. Reproduced.
   - **Failure scenario:** A hostile remote's default branch is named `--orphan=x`. Clicking **Switch to …** creates an empty branch and removes the tracked files from the folder. They can be recovered from the original branch.
   - **Suggested fix:** Apply the existing `isSafeRefName` check (`src/main/git.ts:177`) in `remoteDefault`.
9. **`RRW-keychain-late-unlock-slack-stays-off`** (quality). `src/main/hostElectron.ts:80`, `src/main/index.ts:998`, `src/main/slack/slackBridge.ts:203-206`. Confirmed by reading.
   - **Failure scenario:** Someone answers the macOS keychain prompt after more than 15 seconds. Slack has already found no tokens and stopped. Slack questions and approvals stay off until they reconnect, toggle Slack or restart, and the message wrongly says the tokens are missing.
   - **Suggested fix:** When the unlock finishes late, start the bridge if Slack is enabled.
10. **`RRW-reposync-ipc-and-keychain-host-untested`** (quality). `src/main/hostElectron.ts:84`; `git:*` handlers in `src/main/index.ts`, from about line 2121.
    - **Failure scenario:** Someone removes the registered-folder check from `git:stashAndMove`, or registers the handlers before the unlock. No targeted test fails.
    - **Suggested fix:** Add one refusal test per write handler, plus tests for the unlock's order and timeout.
11. **`RRW-perf-reposync-poll-no-backoff`** (performance). `src/renderer/repoSyncStore.ts:253-258`. Confirmed by reading.
    - **Failure scenario:** With many projects and an unreachable remote, every round retries everything. By calculation, 50 repos timing out at 45 seconds, four at a time, take about 9.4 minutes, longer than the five-minute interval.
    - **Suggested fix:** Back off per repo after a failure, and skip a round while one is still running.
12. **`RRW-perf-reposync-fetch-per-folder`** (performance). `src/renderer/repoSyncStore.ts:72`, `:177`. Confirmed by reading.
    - **Failure scenario:** Folders that share one repo, such as worktrees, each fetch the same remote on every round.
    - **Suggested fix:** Run background fetches once per repo, using the existing `oncePerRepo`.
13. **`RRW-perf-reposync-diff-line-cap-only`** (performance). `src/main/repoSync.ts:166-179`. Confirmed by reading; no freeze was measured.
    - **Failure scenario:** An edited minified file with very long lines passes the 400-line cap and sends a very large string to the window.
    - **Suggested fix:** Add a byte cap and shorten long lines.
14. **`RRW-perf-reposync-edit-list-unbounded`** (performance). `src/main/repoSync.ts:146-162`; `RepoSyncFix.tsx:73-79`. Confirmed by reading; slowness was not measured.
    - **Failure scenario:** A repo with thousands of changed files renders a row for each, with a list search per row.
    - **Suggested fix:** Cap the rows with an "and N more" line, and use a `Set` for clashes.
15. **`RRW-docs-reposync-changelog-default-branch`** (professionalism). `CHANGELOG.md:8`.
    - **Failure scenario:** The entry says repos switch back to "main or master". Someone whose default branch is `develop` is taken to `develop`.
    - **Suggested fix:** Say "their default branch".
16. **`RRW-docs-reposync-missing-from-guide`** (professionalism). `docs/guide/`.
    - **Failure scenario:** Sync moves branches and stashes edits, but no guide page says what it does or where stashed edits go.
    - **Suggested fix:** Add a short section on Sync, held-back repos, and stash and put back.

## (e) Already shipped (Part B)

Neither finding needs a hotfix. Both are non-blocking, new to this audit, and confirmed by reading only. The other Part B commits had no findings: `9dcc077`, `3641831` and `de92c77`. The lockfile matches `package.json` for every direct dependency, but no advisory database was checked.

1. **`RRW-watch-test-runs-as-server-role`** (security, **medium, fix soon**). `src/cli/controlPlane.ts:1862`, `:961`, `:973`; `src/main/org/orgService.ts:4022-4030`; `src/main/org/mcpDirect.ts:45`. Older than `36145f0`, whose fix does not cover these routes.
   - **Failure scenario:** A non-admin who may hire, and who manages a worker with a cloud tool, tests a watch and leaves out `workerId`. The tool runs with the server's cloud identity and can return data the worker's own role cannot read.
   - **Limits:** The call must be read-only and within a managed worker's tools. Per-worker cloud roles must be on, with a server role that can read more.
   - **Suggested fix:** Require a `workerId` from non-admins. For process intake, use a worker on the process, or remove the server's cloud identity.
2. **`RRW-overapi-old-cli-unguarded-existing-apis`** (security, low). `src/main/org/overapi.ts:250`; `src/cli/engines.ts:499-501`.
   - **Failure scenario:** A server uses its own overapi older than 0.2.0. An API approved earlier can be pointed at an internal address, and nothing warns the admin. The Docker image ships 0.2.0 and is not affected.
   - **Suggested fix:** At startup, disable those tools or show a warning when the limit isn't supported.

## (f) What changed since last shift (shift 98, 2026-12-17)

- **New: 18.** 16 in this release and 2 already shipped. Four are medium and 14 low.
- **Resolved: none.** The last shift had no blockers to clear.
- **Withdrawn: 1.** `RRW-queue-restart-untested` was wrong when raised. `src/main/flows/orchestrator.test.ts:376-404` already covered the restart hold, oldest-first order and `stopLaunching()`. Whether the one-day expiry and the call at `src/cli/serve.ts:262` are tested was not checked.
- **Still open: 60.** Each gains one shift. The older reports did not record an exact count for most of them, so those are shown as "+1" here and `null` in the journal.

**Still open, high and medium**

| ID | Severity | Lens | Shifts open |
|---|---|---|---|
| `RRW-sandbox-granted-dir-symlink-escape` (macOS) | **High** | Security | +1 |
| `RRW-slack-attach-filename-collision` | Medium | Security | 2 |
| `RRW-checks-token-harvest-escalation` | Medium | Security | +1 |
| `RRW-sandbox-home-build-caches-writable` | Medium | Security | +1 |
| `RRW-perf-scheduler-tick-blocks-on-queue` | Medium | Performance | 2 |
| `RRW-perf-history-snapshot-cost` | Medium | Performance | +1 |
| `RRW-process-short-pack-no-signoff` | Medium | Quality | 3 |

**Still open, low, with a known count**
- 3 shifts: `Perf-1`
- 2 shifts: `RRW-lazy-setup-runs-worker-scripts`, `RRW-picked-file-skips-launch-check`, `RRW-gh-last-person-commit-cap`, `RRW-perf-ready-checkout-repo-rereads`, `RRW-perf-quiet-pr-double-comment-read`, `RRW-docs-quiet-pr-setting`

**Still open, low, +1 (exact count unknown)**
- **Quality:** `RRW-process-continue-leaves-old-task`, `RRW-pill-list-key-hints`, `RRW-process-cancel-misses-retry`, `RRW-retry-signoff-untested`, `RRW-bitbucket-ask-display-name`, `RRW-pr-ask-dropped`, `RRW-pr-ask-name-matching`, `RRW-pr-comment-missed-after-upgrade`, `RRW-ci-left-unowned`, `RRW-settings-autosave-untested`, `RRW-pill-org-approval-untested`, `RRW-enter-pin-ui-untested`, `RRW-history-forced-push-joins-old-push`, `RRW-history-backoff-survives-new-address`, `RRW-history-enoent-overbroad`, `RRW-disk-baseline-evicted-while-dirty`, `RRW-prcost-unknown-zero`, `RRW-trigger-cooldown-key-and-log`, `RRW-own-prs-includes-team-branches`, `RRW-note-filter-gaps`, `RRW-runtime-html-detector-narrow`, `RRW-ci-handoff-wiring-untested`, `RRW-dayview-dst-window`, `RRW-fixes-untested`
- **Quality, security:** `RRW-pasted-exact-rule-widened`
- **Security:** `RRW-open-outside-symlink-ext`, `RRW-codex-gate-orgadmin-runner-bypass`
- **Security, professionalism:** `RRW-docs-build-config-list-short`
- **Performance:** `RRW-perf-pr-comment-reads-for-named-watchers`, `RRW-perf-bb-mention-lookups-sequential`, `RRW-perf-static-asset-rejection-cached`, `RRW-perf-audience-repo-reloads`, `RRW-perf-trigger-view-double-read`, `RRW-perf-keeper-lookup-repolist`, `RRW-perf-day-view-log-reread`, `RRW-perf-run-summary-line-growth`, `RRW-perf-ambient-address-full-lookup`, `RRW-perf-aged-run-page-rereads-run-log`, `RRW-perf-pinned-work-never-pruned`
- **Professionalism:** `RRW-docs-trigger-settle-cooldown`, `RRW-copy-finder-on-all-platforms`, `RRW-copy-folder-says-it-can-run-code`, `RRW-copy-org-watch-toggle-omits-lookback`, `RRW-copy-extra-audit-raw-worker-id`, `RRW-copy-server-log-says-why-nothing-logged`, `RRW-comment-orphaned-doc-lines`

**How far these were re-checked:** 22 carried findings, including every high and medium one, were checked against current code. The rest are carried because their file is unchanged or the change does not touch them, so their line numbers may have moved.

## (g) Scope and findings journal

| | |
|---|---|
| Branch | `master`, no newer commits than the one requested |
| HEAD | `9b5df5ec6c4584af0064e246a13f128088160bae` |
| Baseline | `v0.32.1` (`82bbf8c14a0f25aa5e3858bcee2560395ec54238`) |
| Latest release tag | `v0.32.1` |
| Part A | 1 commit (#1676), 61 files, +2951 / −366 |
| Part B | 5 commits: `36145f0`, `de92c77`, `3641831`, `9dcc077`, `ecc51a5` |
| Last shift covered | `9eaad73`, the same tree as `72673c0` on `master` |

Five journal paths from the last shift are corrected below. `status` is `new`, `still_open` or `refuted`.


```json
[
  {"id":"RRW-reposync-overwrites-ignored-files","lens":"quality","file":"src/main/repoSync.ts","line":94,"severity":"medium","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Sync and switch overwrite gitignored files"},
  {"id":"RRW-reposync-stash-drops-merge-state","lens":"quality","file":"src/main/repoSync.ts","line":196,"severity":"medium","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Stashing during an unfinished merge discards the merge"},
  {"id":"RRW-reposync-poll-runs-planted-fsmonitor","lens":"security","file":"src/main/repoSync.ts","line":62,"severity":"medium","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Background repo check runs a command planted by a sandboxed step"},
  {"id":"RRW-watch-test-runs-as-server-role","lens":"security","file":"src/cli/controlPlane.ts","line":1862,"severity":"medium","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Watch tests without a worker use the server's cloud role (already shipped)"},
  {"id":"RRW-reposync-stash-label-whitespace","lens":"quality","file":"src/main/repoSync.ts","line":190,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Consecutive spaces in a folder path make a good stash look failed"},
  {"id":"RRW-reposync-dirty-submodule-strands-stash","lens":"quality","file":"src/main/repoSync.ts","line":201,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"An edited submodule leaves stashed edits stuck"},
  {"id":"RRW-reposync-putback-deleted-branch","lens":"quality","file":"src/main/repoSync.ts","line":221,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Put back reports a conflict when the branch was deleted"},
  {"id":"RRW-reposync-stash-pop-advice","lens":"professionalism","file":"src/main/repoSync.ts","line":222,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Conflict message can lead to popping an unrelated stash"},
  {"id":"RRW-reposync-default-branch-option-injection","lens":"security","file":"src/main/repoSync.ts","line":103,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Remote default branch name can be read as a git option"},
  {"id":"RRW-keychain-late-unlock-slack-stays-off","lens":"quality","file":"src/main/hostElectron.ts","line":80,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Slack stays off after a late keychain unlock"},
  {"id":"RRW-reposync-ipc-and-keychain-host-untested","lens":"quality","file":"src/main/hostElectron.ts","line":84,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Startup unlock and new git handlers have no direct tests"},
  {"id":"RRW-perf-reposync-poll-no-backoff","lens":"performance","file":"src/renderer/repoSyncStore.ts","line":253,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Repo poll covers every project and never backs off"},
  {"id":"RRW-perf-reposync-fetch-per-folder","lens":"performance","file":"src/renderer/repoSyncStore.ts","line":177,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Background fetches deduplicated by folder, not repo"},
  {"id":"RRW-perf-reposync-diff-line-cap-only","lens":"performance","file":"src/main/repoSync.ts","line":166,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Edit diff capped by lines, not bytes"},
  {"id":"RRW-perf-reposync-edit-list-unbounded","lens":"performance","file":"src/main/repoSync.ts","line":146,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Edited-file list has no limit"},
  {"id":"RRW-docs-reposync-changelog-default-branch","lens":"professionalism","file":"CHANGELOG.md","line":8,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Changelog says main or master, but switch uses the default branch"},
  {"id":"RRW-docs-reposync-missing-from-guide","lens":"professionalism","file":"docs/guide/","line":null,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Repo sync missing from the user guide"},
  {"id":"RRW-overapi-old-cli-unguarded-existing-apis","lens":"security","file":"src/main/org/overapi.ts","line":250,"severity":"low","blocking":false,"status":"new","first_seen":"2026-12-27","shifts_open":1,"title":"Older overapi leaves existing APIs without the public-address limit (already shipped)"},
  {"id":"RRW-slack-attach-filename-collision","lens":"security","file":"src/main/flows/workerFiles.ts","line":183,"severity":"medium","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"Channel reply attaches another job's same-named file via filedCopyOf"},
  {"id":"RRW-perf-scheduler-tick-blocks-on-queue","lens":"performance","file":"src/main/flows/scheduler.ts","line":340,"severity":"medium","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"A queued scheduled run holds the scheduler tick and stalls all schedules"},
  {"id":"RRW-lazy-setup-runs-worker-scripts","lens":"security","file":"src/main/flows/runtime.ts","line":5701,"severity":"low","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"Deferred repo setup runs worker-edited install scripts with the checks role"},
  {"id":"RRW-picked-file-skips-launch-check","lens":"security","file":"src/main/index.ts","line":1685,"severity":"low","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"File picked via Open File bypasses the can-run-code refusal in fs:openPath"},
  {"id":"RRW-gh-last-person-commit-cap","lens":"quality","file":"src/main/org/prWatch.ts","line":1042,"severity":"low","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"GitHub lastPersonAt misses commits past 250, wrongly holding conflicts"},
  {"id":"RRW-perf-ready-checkout-repo-rereads","lens":"performance","file":"src/main/flows/runtime.ts","line":5755,"severity":"low","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"readyCheckout re-reads the repo list per unreadied member of every run"},
  {"id":"RRW-perf-quiet-pr-double-comment-read","lens":"performance","file":"src/main/org/prWatch.ts","line":345,"severity":"low","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"Quiet-PR check reads comments twice per poll and retries failures every poll"},
  {"id":"RRW-docs-quiet-pr-setting","lens":"professionalism","file":"deploy/docs/managers.md","line":115,"severity":"low","blocking":false,"status":"still_open","first_seen":"2026-12-17","shifts_open":2,"title":"prQuietDays setting undocumented in the manager guide"},
  {"id":"RRW-sandbox-granted-dir-symlink-escape","lens":"security","file":"src/main/sandbox/seatbeltProfile.ts","line":241,"severity":"high","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Symlink in working folder makes home writable for the next jailed step"},
  {"id":"RRW-process-short-pack-no-signoff","lens":"quality","file":"src/main/slack/wire.ts","line":430,"severity":"medium","blocking":false,"status":"still_open","first_seen":"shift 97","shifts_open":3,"title":"Finished short pack can't be accepted; process blocks"},
  {"id":"RRW-checks-token-harvest-escalation","lens":"security","file":"src/main/org/workerCloud.ts","line":344,"severity":"medium","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Check script can harvest the checks-role token for 30 minutes"},
  {"id":"RRW-sandbox-home-build-caches-writable","lens":"security","file":"src/main/sandbox/seatbeltProfile.ts","line":191,"severity":"medium","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Granted build caches let a jailed step alter cached executables"},
  {"id":"RRW-perf-history-snapshot-cost","lens":"performance","file":"src/main/org/orgHistory.ts","line":496,"severity":"medium","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"History save exports everything and runs git synchronously"},
  {"id":"RRW-process-continue-leaves-old-task","lens":"quality","file":"src/main/flows/teamEngine.ts","line":666,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Continuing a short pack leaves the process on the old task"},
  {"id":"RRW-pill-list-key-hints","lens":"quality","file":"src/renderer/components/StatusPillWindow.tsx","line":636,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Answer-key hint shown on every waiting row"},
  {"id":"RRW-process-cancel-misses-retry","lens":"quality","file":"src/main/slack/wire.ts","line":452,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Cancel shortly after a retry leaves the retry running"},
  {"id":"RRW-retry-signoff-untested","lens":"quality","file":"src/main/slack/wire.ts","line":430,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Retry sign-off mapping and refused-send context untested"},
  {"id":"RRW-bitbucket-ask-display-name","lens":"quality","file":"src/main/org/prWatch.ts","line":385,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"mayAsk matches non-unique display names"},
  {"id":"RRW-pr-ask-dropped","lens":"quality","file":"src/main/org/prWatch.ts","line":430,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Failed comment read still advances updatedAt; ask missed"},
  {"id":"RRW-pr-ask-name-matching","lens":"quality","file":"src/main/org/prWatch.ts","line":372,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"ASCII word boundary misses accented names"},
  {"id":"RRW-pr-comment-missed-after-upgrade","lens":"quality","file":"src/main/org/prWatch.ts","line":430,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Comment counts not ids can miss a new comment"},
  {"id":"RRW-ci-left-unowned","lens":"quality","file":"src/main/org/ciWatch.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Drafted PR after CI handoff goes unowned"},
  {"id":"RRW-settings-autosave-untested","lens":"quality","file":"src/renderer/components/sheets/SettingsSheet.tsx","line":77,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Settings flush-on-close untested"},
  {"id":"RRW-pill-org-approval-untested","lens":"quality","file":"src/renderer/statusFeed.ts","line":31,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"runStatusAction for a moved-on step untested"},
  {"id":"RRW-enter-pin-ui-untested","lens":"quality","file":"src/renderer/store.ts","line":1941,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Enter-key steps and pin toggle untested"},
  {"id":"RRW-history-forced-push-joins-old-push","lens":"quality","file":"src/main/org/orgHistory.ts","line":545,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"New address during a push joins the old push"},
  {"id":"RRW-history-backoff-survives-new-address","lens":"quality","file":"src/main/org/orgHistory.ts","line":615,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Backoff count carries to a new address"},
  {"id":"RRW-history-enoent-overbroad","lens":"quality","file":"src/main/org/orgHistory.ts","line":526,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Any ENOENT disables history until restart"},
  {"id":"RRW-pasted-exact-rule-widened","lens":"quality, security","file":"src/shared/org/access.ts","line":41,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Exact Bash rule widened to prefix rule"},
  {"id":"RRW-disk-baseline-evicted-while-dirty","lens":"quality","file":"src/renderer/fileBuffers.ts","line":66,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Dirty file's disk baseline can be evicted"},
  {"id":"RRW-prcost-unknown-zero","lens":"quality","file":"src/main/org/orgService.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Unknown cost counted as $0 in cost-per-PR"},
  {"id":"RRW-trigger-cooldown-key-and-log","lens":"quality","file":"src/main/org/triggers.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Versioned items share a cooldown key"},
  {"id":"RRW-own-prs-includes-team-branches","lens":"quality","file":"src/main/org/prGate.ts","line":381,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Teammate's prefixed branch counted as the worker's own"},
  {"id":"RRW-note-filter-gaps","lens":"quality","file":"src/shared/flows/noteText.ts","line":6,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"javascript: links and unlisted TLDs pass the note filter"},
  {"id":"RRW-runtime-html-detector-narrow","lens":"quality","file":"src/main/flows/runtime.ts","line":6643,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"HTML of only svg/img/pre/a not recognized"},
  {"id":"RRW-ci-handoff-wiring-untested","lens":"quality","file":"src/cli/engines.ts","line":1008,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"keeperOf server wiring untested"},
  {"id":"RRW-dayview-dst-window","lens":"quality","file":"src/shared/org/spendView.ts","line":231,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Day view off by an hour across a clock change"},
  {"id":"RRW-fixes-untested","lens":"quality","file":"src/main/flows/workerJournal.ts","line":226,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Cap-exemption path untested"},
  {"id":"RRW-open-outside-symlink-ext","lens":"security","file":"src/main/index.ts","line":1874,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Launchable check sees the symlink's name, not its target"},
  {"id":"RRW-codex-gate-orgadmin-runner-bypass","lens":"security","file":"src/main/codexGate.ts","line":622,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Variable-built command name bypasses the org-admin runner check"},
  {"id":"RRW-docs-build-config-list-short","lens":"security, professionalism","file":"docs/SECURITY.md","line":94,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Protected build-config list in docs is incomplete"},
  {"id":"RRW-perf-pr-comment-reads-for-named-watchers","lens":"performance","file":"src/main/org/prWatch.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Comments re-read on every changed PR for named watchers"},
  {"id":"RRW-perf-bb-mention-lookups-sequential","lens":"performance","file":"src/main/org/prWatch.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Bitbucket mention lookups run one at a time"},
  {"id":"RRW-perf-static-asset-rejection-cached","lens":"performance","file":"src/cli/staticAsset.ts","line":54,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Failed compression cached until restart"},
  {"id":"RRW-perf-audience-repo-reloads","lens":"performance","file":"src/main/org/orgService.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Repos and roster reloaded on each audience call"},
  {"id":"RRW-perf-trigger-view-double-read","lens":"performance","file":"src/main/org/orgService.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Deliverables re-read per trigger"},
  {"id":"RRW-perf-keeper-lookup-repolist","lens":"performance","file":"src/cli/engines.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Keeper lookup lists repos per keeper"},
  {"id":"RRW-perf-day-view-log-reread","lens":"performance","file":"src/main/flows/runSummaryLog.ts","line":299,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Day view parses the whole log"},
  {"id":"RRW-perf-run-summary-line-growth","lens":"performance","file":"src/main/flows/runSummaryLog.ts","line":158,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Rewritten summary lines repeat full hourly costs"},
  {"id":"RRW-perf-ambient-address-full-lookup","lens":"performance","file":"src/main/slack/frontDoor.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Worker list built twice for a naming message"},
  {"id":"RRW-perf-aged-run-page-rereads-run-log","lens":"performance","file":"src/main/org/orgService.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Old run page loads the whole run log"},
  {"id":"RRW-perf-pinned-work-never-pruned","lens":"performance","file":"src/renderer/store.ts","line":1941,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Pins for deleted chats never pruned"},
  {"id":"Perf-1","lens":"performance","file":"src/main/slack/wire.ts","line":null,"severity":"low","blocking":false,"status":"still_open","first_seen":"shift 97","shifts_open":3,"title":"Task lookup re-sorts all tasks each 20s poll"},
  {"id":"RRW-docs-trigger-settle-cooldown","lens":"professionalism","file":"deploy/docs/managers.md","line":89,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Trigger settle and cooldown undocumented"},
  {"id":"RRW-copy-finder-on-all-platforms","lens":"professionalism","file":"src/renderer/components/FileEditorPane.tsx","line":2050,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"'Reveal in Finder' shown on Windows and Linux"},
  {"id":"RRW-copy-folder-says-it-can-run-code","lens":"professionalism","file":"src/main/index.ts","line":1876,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Folder refusal says 'This file can run code'"},
  {"id":"RRW-copy-org-watch-toggle-omits-lookback","lens":"professionalism","file":"src/cli/console/js/23-rules.js","line":148,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Watch toggle label omits that look-back also stops"},
  {"id":"RRW-copy-extra-audit-raw-worker-id","lens":"professionalism","file":"src/main/org/accessService.ts","line":727,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Audit line shows raw ids instead of names"},
  {"id":"RRW-copy-server-log-says-why-nothing-logged","lens":"professionalism","file":"src/main/org/orgHistory.ts","line":151,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"Only the git command line is logged, not the reason"},
  {"id":"RRW-comment-orphaned-doc-lines","lens":"professionalism","file":"src/main/org/orgService.ts","line":780,"severity":"low","blocking":false,"status":"still_open","first_seen":null,"shifts_open":null,"title":"TrialSide comment sits above AGED_OUT_RUN"},
  {"id":"RRW-queue-restart-untested","lens":"quality","file":"src/main/flows/orchestrator.ts","line":1263,"severity":"medium","blocking":false,"status":"refuted","first_seen":"2026-12-17","shifts_open":null,"title":"carryOnQueued, restored gate and stopLaunching have no tests"}
]
```
