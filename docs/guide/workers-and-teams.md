# Workers and teams

A **worker** is a standing agent with a job description. It wakes on its own schedule, proposes work, does what you approve, files what it produces and keeps a journal — inside a budget you set once.

A **team** is several workers on one task, with a coordinator who plans the stages.

> Workers are on by default (**Settings → Labs → Workers**). Workers only run while the app is open — or on the [org server](slack-and-org.md) if you want them always on.

## How a worker's shift works

```mermaid
sequenceDiagram
    autonumber
    participant Clock as Schedule
    participant W as Worker
    actor You
    participant F as Flow run

    Clock->>W: shift starts
    W->>W: plan from job description + journal
    W->>You: proposes N items
    alt on probation
        You->>W: approve / reject each
    else trusted / autonomous
        W->>F: launches its best items itself
    end
    W->>F: each approved item = one run of its flow
    F-->>W: results
    W->>W: files deliverables · writes journal
    W-->>You: shows up in Today
```

## Hire one

You need a project first — a worker is hired onto one. Open the **Workers** tab, then **✨ Hire a worker**.

1. **Describe the job.** For example: *"Every weekday morning, look at yesterday's merged PRs in acme-api and write a changelog entry for anything user-facing."* Pick the project under **Works against**. There are template tabs for **For the codebase** and **Beyond code**.
2. **Start onboarding.** Your CLI asks up to three rounds of questions, then drafts the contract. In a hurry? **Draft it now**.
3. **Review the contract**, then **Hire**.

The contract fields that matter most:

| Field | What it controls |
|---|---|
| **Job description** | The worker plans every shift from *only* this plus its journal. Be specific. |
| **Shift cadence** | **At a time of day**, **Every N minutes** (15 minimum), **Cron**, or **On demand** (never wakes itself, but you can message it). |
| **Flow for launched items** | Each approved proposal becomes one run of this [flow](flows.md). |
| **Items per shift** | Up to 10. |
| **Budget / month** | Shifts stop when it's spent. |
| **Heartbeat model** | The model that *plans* shifts — keep it cheap. |
| **Runs in** | A fresh worktree (safe) or the working copy (only once it's autonomous). |
| **Tools it may reach for** | Which MCP tools it may use. |

You can also **Add by hand** (write the contract yourself) or **Import…** a `.worker.yaml` someone shared.

## Trust: probation → trusted → autonomous

Every hire starts on probation. You promote it when it's earned it.

```mermaid
stateDiagram-v2
    direction LR
    Probation: Probation<br/>Everything waits for you.
    Trusted: Trusted<br/>Its best work starts on its own.<br/>(up to 2 items per shift)
    Autonomous: Autonomous<br/>It runs a full shift unattended.
    [*] --> Probation: hired / imported
    Probation --> Trusted: you promote
    Trusted --> Autonomous: you promote
    Autonomous --> Trusted: 3 rejections in a row
    Trusted --> Probation: 3 rejections in a row
```

Promote from the worker's **Settings** tab → **Trust**. Pauses written into its flow (`pause_before`) still stop at any trust level, and anything that leaves your machine (push, publish, send) waits for approval unless you tick **Allow external actions without approval**.

## Your daily loop: Today

The **Today** view collects everything:

- **Needs you** — proposals, questions and paused runs. **Approve all** or open each one (**Launch** / **Reject**). Rejected titles are never proposed again.
- **Working** — what's running now.
- **Ask the crew** — type a request (or `@Name …`) and Overcli routes it to the right worker. If nobody fits, it offers **Hire someone for this**.

On a worker's page:

| Tab | |
|---|---|
| **Chat** | Its desk. Every message is an errand: it answers or proposes work. Start with `/run <the work>` to skip straight to its flow. |
| **Shifts** / **Tasks** | What it planned and ran. |
| **Files** | Its filing cabinet — deliverables per run. |
| **Journal** | Shifts, proposals, approvals, rejections, your notes. |
| **Stats** | Spend, priority, rejection streak. |
| **Settings** | Trust, pause/resume, **Share**, **Start fresh**, **Fire**. |

**Run shift now** works a shift out of schedule. The **Shifts** calendar in the rail footer shows the week; **Go away** pauses the whole crew until you're back.

## Budget: one pot, paid down a priority list

```mermaid
flowchart TB
    Pot["Monthly team budget<br/>(Funds)"] --> W1["1 · Changelog writer<br/>cap $20"]
    W1 --> W2["2 · Test gardener<br/>cap $15"]
    W2 --> W3["3 · Docs checker<br/>cap $15"]
    W3 --> X["…whatever's left"]
```

Each worker has its own cap, and **Funds** (rail footer) holds one shared monthly pot. A worker may spend only what's left after everyone above it is funded to its cap — so the total crew spend is one number you approve once. Drag to reorder **Funding priority**; **Distribute by priority** sets the caps for you. Pausing a worker releases its share.

## Putting finished work in the folder

On a [documents project](workspaces-and-documents.md#documents-projects-overcli-without-a-repo), turn on **Put finished work in the project folder**. Finished documents are copied to:

```
<project>/<Worker name>/<YYYY-MM-DD> <job title>/
```

Files are added, never overwritten, and a version is saved so you can undo.

## Ask a worker from a chat

In any thread, type `@worker:Name` (or `@` and pick from the menu) to ask one of the project's workers. It answers in the thread, reading the last few turns for context, and the thread's agent sees the reply on its next turn.

If the answer needs real work, the worker proposes it on its card. It's you asking, so its work starts as it would if you'd asked at its desk, up to its trust; the rest waits for **Start**. The thread's text can quote files, issues and web pages, so none of it goes into the worker's memory, and nobody else's ask can start work in your own checkout.

On a worktree you choose where the work happens:

- **This worktree**: on the thread's own branch. The worktree is saved before any work starts, the worker's pieces of work run one at a time, and the thread's agent waits while it edits. If the worktree can't be saved, or another worker is still changing it, nothing starts on its own: each piece waits for **Start**, which saves first.
- **Its own branch**: forked from the thread's branch, so pieces can run side by side. When one is done, **Apply to this worktree** merges it in, but only onto that branch and only on a clean tree.

Each piece of work on the card has its own actions:

- **Stop** stops that piece. The rest carry on.
- **Retry** runs a failed piece again. In this worktree it saves the worktree again first, so the new attempt has its own Undo.
- **Undo** (this worktree only) puts the whole worktree back as it was when that piece started. Everything changed since is discarded, your own edits and commits on top included, so it asks first. It's offered on the newest save only, and not while a worker is still changing files. Pieces that started on their own with your ask share one save, taken before the ask: Undo puts all of them back together. It refuses if a different branch is checked out or the branch was rewritten, and it leaves ignored files alone.

**Undo its changes**, at the bottom of the card, is a different Undo. It appears when the worker changed files while answering, and reverses only that change. Whatever you or the thread's agent changed since is kept; if the same lines were changed again, it changes nothing.

A save is kept in the repo under `refs/overcli/snapshots/`, never pushed, until it's used, nothing can use it any more, or it is two weeks old.

In a thread without a worktree, a worker set to work in the project's checkout (only autonomous workers can be) works in the thread's own files, so it's saved first and has **Undo** the same way. And whenever any worker's run is changing the files a thread works in, however it was started, that thread's agent waits and says which worker it's waiting for.

A worker whose work only reads never makes a thread wait, and never takes a turn in the worktree: a reviewer can read the code for an hour while you and the thread's agent carry on. The app takes a worker for one of these when none of its flows has a step whose job is changing code (an implementer, test-writer or debugger step). That is read from the flows, not enforced: a step with a shell can still write a file, so give a flow that edits code one of those roles.

## Built-in tools on the org server

On the [org server](slack-and-org.md#the-org-server), every worker's runs have a few tools of the server's own, beside the ones on its Setup tab. They go through the server, so the worker never holds a token.

| Tool | What it does | Changes anything? |
|---|---|---|
| `notify` | Sends a person a short Slack message. A few per run. | Yes: needs the run's OK to act outside the server. |
| `ask_desktop` | Hands a step it can't do on the server to your desktop app, when that's switched on for it. | It asks; nothing runs until you allow it. |
| `build_status` | Reads what CI says about a branch or commit in one of its repos, with the failing tests and the end of the log on a red build. | No. |
| `update_pull_request` | Rewrites the title and description of an open pull request, when a fix changed what the branch does. | Yes: needs the same OK as `notify`. |

`update_pull_request` works only on a pull request from a branch the server pushed for that worker (it opened the pull request, pushed a fix onto it, or its run was started to continue it), in a repo the run can reach. It can't change the pull request's risk tier: the title tag, the label and the risk note stay as the server set them.

Every worker has these unless its scope says otherwise. To take one away, narrow the worker's scope for the server's own tool (`overgo`), as for any other tool: **read only** leaves `build_status`, and a list of calls names the ones it keeps. An admin can set the same as the org's default, for every worker at once.

## Sharing a worker


**Settings → Share → Save file…** exports `<name>.worker.yaml`: the job, cadence, caps, budget and its full flows. It does *not* carry trust (imports always start on probation), history, or your project path.

## Teams

A team puts workers together on one task. A coordinator plans the stages; you approve the plan.

```mermaid
flowchart LR
    Brief(["You brief the team"]) --> Plan["Coordinator plans<br/>stages · asks questions"]
    Plan --> Approve{"You approve<br/>the plan"}
    Approve -->|Ask for changes| Plan
    Approve -->|Approve and start| Stages["Members work in stages<br/>contribute · challenge · respond"]
    Stages --> Pack["Coordinator writes<br/>the final pack"]
    Pack --> Review{"Final review"}
    Review -->|Approve and file| Done(["Filed"])
    Done -.-> Room["Follow-ups in the team room"]
```

- **Make one:** Workers → **New team…**. Answer *What should this team produce?*, then **Suggest a team** (the coordinator picks from your crew and proposes hires) or **Add from crew** yourself. Up to 8 members.
- **Brief a task** in the team's desk: what you want, what it's for, what you want back. Attach specs, screenshots or PDFs.
- **One shared branch** per task (`team/<task>`) in every repo; one **shared folder** for files. From the code card you can **Push**, **Open pull request** or **Merge**.
- **Plan approval** is on by default. Turn off *Approve the plan* in the team's settings and work starts as soon as it's planned. A plan that hires someone still waits for you, and turning off *ask before acting outside* has no effect on a plan nobody approved.
- **A budget per task** is checked before every stage. If it runs out, the task waits for you.
- **Afterwards**, ask the team follow-up questions in its room, or `@Name redo …` to hand work back to one member.
