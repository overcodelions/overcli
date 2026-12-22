# For managers

You manage a worker if you hired it, published it, or had it handed to you. Its questions and approvals come to you, and you decide how much it may do on its own.

## Answering and approving

The worker's questions and approvals come to you as Slack DMs, and also wait in the console's **Inbox**.

- **A question:** reply in the DM thread. Your answer goes to the worker and it carries on.
- **An approval** (before it pushes, posts, sends, or writes to another system): press **Approve** or **Reject**. The card says what the step does ("runs git push", "uses jira: add comment"), what it's told to do, and what it read first. Once it's settled, the card still says what it was for. Reading the web doesn't ask, unless your org's rules say it should.
- **Always allow** on an approval card (in Slack and on the console) approves the step and lets that step of that flow run without asking from then on. Take it back on the worker's **Setup** tab, under [How much it does alone](#access).
- **Proposals** from a scheduled run on probation: a list of what it wants to do. Pick which go ahead.

**What doesn't ask.** A step whose tools only read (a search, a ticket lookup, its own files) runs without an approval, even when its instructions mention writing something. So do read-only shell commands on its own folders, such as `git log`, `git show`, `git blame`, `git grep`, `git shortlog`, `rg` and `grep`, also after a `cd` into the repo (`cd api && git log`).

A question climbs the **reports-to** chain before it reaches a person. If the worker reports to another worker, that one tries to answer first, and you're asked only when it can't.

## Trust

The worker's **Setup** tab shows this as the **How much it does alone** step:

| Level | What it does on its own |
|---|---|
| **Asks before work** (probation) | It answers questions it can answer by reading, which doesn't need your OK. Anything more it proposes first, and everything that reaches outside the server waits for you. New workers start here. |
| **Trusted** | It starts its own runs, and still asks before anything that changes something outside the server: a ticket, a message, a push. |
| **On its own** (autonomous) | It starts its own work and acts outside the server without asking. Only an admin can set this. |

- **Moving up:** your call. **Trust it to start its own work** (or, for an admin, **Let it act on its own**). The ladder marks a level **ready** when its record supports it, such as enough approved work and few rejections, but you can move it up before then.
- **Moving down:** **Back to asks before work**, or automatic: three rejections in a row drop it a level; approving anything resets the count.

## Work from others

Trust is how much a worker does without a check. It applies to what **you** ask, and to anyone it counts as you. Being allowed to ask a worker (**Who can ask it**, under [Setup](#setup)) doesn't make someone's asks start on their own: what they ask is a proposal, and it waits for an approver.

| Who asks | Asks before work | Trusted | On its own |
|---|---|---|---|
| **You, or an admin** | waits for you | starts¹ | starts |
| **Someone it starts work for** | waits for you | starts¹ | starts |
| **Anyone else who can ask it** | waits for an approver | waits for an approver | waits for an approver |
| **Anyone, when it only reads** | starts | starts | starts |

¹ A trusted worker that doesn't write code starts up to two things at a time; one that writes code starts them all, since what it makes is a branch for someone to review. Whether it writes code is its **Writes code** setting, which only an admin can change (it also lifts the model ceiling and picks the coders' tier models), so on your workers it shows disabled; ask an admin to change it.

A worker **only reads** when none of its flows can change anything: no ticket, message or push, and it isn't on its own. Then anyone who can ask it gets an answer straight away, since nothing it does needs your say.

On the worker's **Settings → General**, under **Who can ask it**, two more choices set both halves (admins only). They save as you change them, and the note under them says what the three add up to:

- **Starts work for:** **Only its manager** (the default), **Anyone who can ask it**, or picked people, groups and roles. What they ask starts as yours would, under the worker's trust. Each person's monthly use of the worker still has its limit, and the worker's budget still applies.
- **Approves the rest:** **Its manager**, or picked people, groups and roles besides. Everyone who approves gets the request as a Slack DM with **Approve** and **Skip**, and it waits in their Inbox too. The first to decide settles it, and every DM changes to say who did: "Avery Acme approved it: 2 things started." or "Avery Acme skipped it."

Groups are the org's people teams, read as they are now: someone who joins a group can start or approve with it straight away.

## Access

The worker's **Setup** tab is what it may use and how much it does without asking. It's six steps, each with a one-line summary of what it's set to: what it may use is under **Where it works**, and how much it does without asking under **How much it does alone**.

- **Tools** (Where it works): each tool it has, with its **Scope**: the org's default, everything, read only, or only the calls you tick. Calls outside a tool's scope are refused, even with your OK. A scope wider than the org's default needs an admin. **Take it off** removes a tool.
- **+ Give it a tool:** pick an installed tool, or **Something not listed…**, and say what it's for. A tool your org clears for any hire is given at once. Anything else goes to the admins, and waits under the list as "waiting on an admin" until one decides; you hear in Slack. From Slack: `/worker Ada tools` lists its tools, and `/worker Ada tools add zendesk: to read tickets` gives or asks.
- **How much it does alone:** the trust ladder above.
- **Work from others** (Who it works with): a line saying who it starts work for straight away and who approves the rest, beside **Who can ask it**. See [Work from others](#work-from-others).
- **Pull requests** (How much it does alone; shown for a worker that works in a repo or a workspace): whether it keeps its own pull requests mergeable (its manager), and whether it pushes fixes onto pull requests other people opened, and whose (admins). See [The team's pull requests](#the-teams-pull-requests).
- **Always allowed** (How much it does alone): the steps you said it may always run, from **Always allow** on an approval. **Take off** and it asks again.
- **Checkpoints** (How much it does alone): some flows stop before a step so someone looks first ("Continue to push?"). An admin can switch on **Run straight through its flows' checkpoints**. Anything that acts outside the server still asks, unless its trust says otherwise.

## Watching it work

While it's busy, a bar above the worker's tabs says what it's doing in one sentence ("Marta is on step 2 of 2, compare, of "Acme pricing snapshot" because you asked…"), with the run's steps. **Show me** jumps to the thread it belongs to.

The conversation is one **thread** per piece of work: each question, **Run now**, scheduled check and trigger. A thread shows, left to right:

1. what set it off;
2. what the worker decided (its reasoning is under **Why**);
3. whether it needs your OK, which you can give right there with **Run it** or **Not now**;
4. the run, step by step;
5. the answer.

To answer a worker, use **Reply** on its thread, or tap one of the answers it offers. The reply, and anything it leads to, stays in that thread. The **Ask** box at the top is for new topics.

A finished thread leads with **What it found**, with the full report one click away and **Was this useful?** beside it. Checks that found nothing to do fold into one line. Everything refreshes on its own, every few seconds while something is moving.

A run cut short by a server restart (an upgrade, say) carries on by itself when the server is back. One older than a day waits, with a **Carry on** button.

## What it does on its own

On the worker's page:

- **Schedule:** "weekdays at 9", "every 4 hours". The next run is shown, and **Run now** runs it immediately.
- **Triggers** (Setup → **When it works**): work that starts when something happens. A trigger opens in a side panel.
  - **Watch:** checks a tool every 5–60 minutes, such as a Jira search or a CRM view, and acts once on each new item. The first check only notes what's already there. **Try it now** shows what it sees before you save.
    - **Don't know the query?** Describe what to catch in plain words and press **Draft it**. The worker looks up the real names in the tool, tries a search, and fills in the form with what it would find, usually in a minute or two. It counts as a run, and nothing is saved until you save. The tool has to be installed on Setup → Tools, and the call has to be one that only reads.
    - **Or a change to an item:** set it off by a change to one field, such as a ticket's status, rather than a new item. Turn on **Only items I track**, and put `{{ids}}` in the tool's arguments, for example `"jql": "key in ({{ids}})"`. Add tickets on the trigger, or in Slack with `@overgo Watcher, track ACME-412`, `stop tracking ACME-412`, or `/worker Watcher track ACME-412`. With **Just tell me what changed**, you get "ACME-412 moved from In review to Done" and a link, with no worker turn, so a quiet day costs nothing.
    - **Inside a VPC:** a watch checks outward, so nothing needs to reach the server. It only needs outbound access to the tool's API.
  - **Webhook:** a secret address for GitHub, Jira automation or Zapier to post to.
    The sender posts from the internet, so it can't reach a console that only answers inside your network, even on an https address. When the console's address only resolves to private addresses, the form says so and offers a watch instead, which only calls out.
  - **Slack:** a new message, a mention, or an emoji reaction (🐛) in a channel.
    - **Listen and answer questions:** the worker sits in the channel and stays quiet, answering in the thread only when someone asks something it can answer well. It hears messages with screenshots too, though it only reads their words for now. It follows a thread once it has answered there, and joins one when someone names it in a reply ("Ada, what do you think?"). The rules for that are built in, so there's nothing to write: instructions are only for extras. Invite the bot first (`/invite @overgo`).

    - **Test mode** (Slack triggers): each answer comes to you by DM first, with **Post it to the thread** and **Don't post**, and you hear what it stayed quiet on too. Reply under an answer to change it ("shorter", "link the docs", "leave this one"): the new version comes back with the same buttons. Nothing reaches the channel until you post it. Turn it off once you trust it.

  Each trigger has instructions (what to do with each item), a destination (a channel, a DM to you, the thread it came from, or "comment on the ticket"), and a daily limit. The first time a trigger hits its limit in a day, you get a DM saying what it skipped, with **Try the skipped ones now**. What it skips doesn't count towards the limit, so raising it takes effect at once.
- **The value strip** above the triggers on Setup → **When it works** shows items handled this month, typical time, cost per item, and the share people rated useful.

## Code

To let a worker change a repo your admin has connected: **Setup → Repos → pick the worker → Let it change this repo**. Or ask Claude: "let Triage change the app repo". For a change across several repos, point it at a **workspace** the same way.

The worker then plans the change, makes it, and writes the pull request. On probation you approve that last step, and nothing is pushed without it. The server then commits and pushes a branch called `overcli/<change>` in each repo that changed, after each repo's tests pass. The person who asked gets a link to open each pull request. Workers never run git, never open or merge pull requests, and never push to the main branch.

A team's code works the same way: when a team task in a repo or workspace is done, **Push the branches** on its card pushes each repo's branch past its tests.

**Reading a build, and keeping a description true.** A worker can read what CI says about a branch (`build_status`) instead of guessing from the code, and can rewrite the title and description of a pull request the server pushed for it (`update_pull_request`) when a fix changed what the branch does. The rewrite needs the same OK from you as sending a message, it never reaches another worker's or a person's pull request, and it can't change the risk tier your admin's rules gave it.

**The ticket it was for hears about it.** When a pull request is opened for a ticket (the first ticket key in the work's title), the worker comments the link on the ticket and moves it on to review, or to the status your admin set under **Setup → Repos → Then move the ticket to**. A status the ticket can't reach in one step is reached in as few as it takes. Fields the move requires, such as a root cause or the date a bug came in, are filled from what the run found and from the worker's job description, so write in the job how it should fill them. A field nothing supports is left empty, and the ticket stays where it is with a line saying which field.

### Its own pull requests

A worker can look after the pull requests it opened. It is off until its manager or an admin switches it on: its **Setup** tab, under **How much it does alone** → **Pull requests**, tick **Keep its own pull requests mergeable**. With it on, when the default branch moves and one of them **no longer merges**, or its **build goes red**, the worker is woken to merge the default branch in, resolve the conflicts and fix the build, as a new commit on that pull request. It is found the same way as below: the server checks every five minutes with no model, waits for the pull request to settle, and wakes the worker at most three times a day per pull request.

- **Which pull requests.** Ones the server opened for the worker, and branches its runs pushed that carry the server's branch prefix (a held pull request someone opened by hand counts). A teammate's pull request it once pushed a fix onto is not its own. Only repos it has such a branch in are checked.
- **Review comments** on its own pull requests are left to people, unless it also looks after the team's (below) and the author is in its comments list.
- **With one worker looking after everyone's** (below): a pull request is handed to one worker per check, never two, so its owner and the team's fixer don't both start on the same conflict.
- **Left off,** conflicts and broken builds on its pull requests are left to people, or to a worker that looks after the team's.

### Picking a stopped run up again

A run that stopped on a failed step, was stopped by someone, or was sent back by a check can be picked up where it stopped, keeping its plan and the work before that step (`rerun_run`, or `POST /api/runs/:id/rerun`). It costs far less than asking for the work again.

- **Who.** Its manager, an admin, or whoever asked for the work. Whoever asked picks it up where it stopped; choosing a different step is for its manager or an admin.
- **Approvals still stand.** A step that needs its manager's approval (a push, a message, a ticket update) waits for it again, whoever picked the run up and whatever was approved before. A run that is waiting on an approval or an answer isn't picked up: it is approved or answered where it waits.
- **Not for** a run that finished, a test run, or a worker that is paused. Someone using a worker that isn't theirs stays within their monthly limit.

### The team's pull requests

A worker can look after pull requests other people opened: fix a build that went red, resolve a conflict with the main branch, and fix small review comments, each as a new commit on that same pull request. An admin switches this on per worker, on its **Setup** tab, under **How much it does alone** → **Pull requests**: **Push fixes to the team's open pull requests**. Without it, a worker only adds to pull requests it opened itself. The **PR Fixer** starter role is made for this, and hiring from it switches it on.

**Whose pull requests.** Two lists beside the switch, names as Bitbucket or GitHub shows them, comma separated:

- **Only pull requests by:** whose pull requests it fixes builds and conflicts on. Empty: everyone's.
- **Also fix review comments on pull requests by:** whose pull requests also get review comments fixed, AI reviewers' comments included. Empty: nobody's; review comments are left to people.

The worker is told these lists in every run and shift, so its job description doesn't need anyone's name. Write "the pull requests in your scope", and change who's in scope here.

**How it finds the work.** Every five minutes the server checks the open pull requests in the worker's repo or workspace, with no model involved, so the checks cost nothing. It wakes the worker with a task when a pull request in scope:

- has a build that **went red** (not one the server pushed itself; those go back to whoever pushed them),
- **no longer merges** with the branch it targets, found by a test merge in the server's own copy of the repo,
- got **new review comments** (top-level ones, in scope for comments).

It waits until the pull request **settles**: no build still running and nothing new for ten minutes, so the AI reviewer's comments, a scanner's and the build all arrive together. It hands the worker as many pull requests at a time as it takes per task, longest-waiting first, and waits while the worker is busy, so a backlog is worked through in batches. Comments that were already there when someone came into scope don't count; its scheduled shift or **Run now** picks those up.

**What the run gets.** It starts on the pull request's own branch, and its push adds a commit there, never forced.

- **A conflict:** the server starts the merge of the main branch and tells the run which files have conflict markers. The run resolves them. A marker left in a changed line stops the push.
- **A red build:** the server reads the failing step, the failing tests and the end of the log itself, and puts them in the run's prompt. If the branch is behind the branch it targets, the server merges that in first too, since that's what the build ran on: a test or fixture that only exists there is then in the run's checkout.
- **Tests:** the repo's test command, if your admin set one, runs before the push, as for any change.

**What it says.** After its commit lands, it replies under each review comment it fixed, with the commit, and notes a fixed build or conflict on the pull request. What it posts ends with "— via overgo", and the watcher never counts those as new comments.

**Limits.** Review comments wake it at most three times per pull request while it's open: an AI reviewer that re-reads every push can always find one more thing, and past three the rest of the review is a person's. A conflict or a red build still wakes it then, at most three times a day per pull request. It never approves, merges or declines a pull request, and never pushes to the main branch.

**After a restart.** A run cut off mid-step is paused and waits for **Carry on now** on its thread, on the Conversation tab, and work queued behind it is cancelled. Pull requests the watcher already handed over aren't handed over again, so restart when the worker is idle.

## The job and what it knows

**The job** is on the worker's **Job** tab. It's what the worker plans every run from. **Edit the job** to change it by hand, or say the change in a sentence ("also check the WEB board on Fridays") and press **Rewrite it**: the job is rewritten in the box for you to read. **Undo** puts it back. Nothing is saved until you press **Save the job**.

In Slack, `/worker Ada edit` opens a form with the job, **Or say what should change**, **How much it does alone** (only an admin can pick **On its own**), when it runs, its budget, who can ask it, and **Slack conversations at once**. Admins also see a box to run straight through its flows' checkpoints. A change said in words comes back as a DM with the rewritten job: **Use this** or **Keep the old one**.

**What it knows** (a page on the Job tab) is its onboarding: one read-only run through its own tools, finding the projects, statuses, people and places its job uses. It reads these notes before every run.

- **When it happens:** by itself when it's hired with tools, or when you press **Learn its tools**. In Slack: `/worker Ada learn`. It takes a few minutes.
- **Learn again** goes through its tools again. **Correct it** lets you edit the notes yourself.
- **Refresh weekly** (the default) learns again once its notes are a week old. **Don't refresh** keeps them as they are.

Every worker also reads your org's **handbook**, which an admin keeps on Setup → Handbook, after its own job.

**Models** (a page on the Job tab) moves the worker onto newer models once your server knows them (a newer release of the server image brings newer models). It lists the model it plans with and each of its flows, with the newer model in the same line: Sonnet 5.5 → Sonnet 5.6, never Sonnet → Opus. Tick what to move and press **Upgrade the ones ticked**; its next run uses them. Nothing moves on its own.

- **A flow other workers use** moves for them too, so the card says who. If one of them isn't yours, their manager or an admin moves it.
- **"Here: … runs as …"** means that model's CLI isn't signed in on this server, so the step runs on one that is, at the same tier. Sign that CLI in (Admin page) to run it as written.

### What it remembers

A worker reads its **notes** before every answer, shift and run. That is its memory across conversations: a Slack thread remembers what was said in it, and nothing said there reaches another thread unless it became a note. Getting better over time means the right things becoming notes.

**How something becomes a note**

- **You tell it.** Say "remember…", "from now on…", "always…", "never…" or "next time…" and it notes it and says back what it noted. "Forget that" takes the last one back. If it sounds standing but you didn't say so, it asks **Should I keep doing this from now on?** In a Slack thread it always asks, showing the exact lines, because other people's messages are in there too. An admin is taken at their word the same way.
- **Someone else tells it.** When a person who can't approve its work corrects it in a way meant to last (what to call something, a fact it had wrong), it uses the correction in that conversation and does not keep it yet. It tells them that whether it sticks is up to its manager, and never promises "from now on". If it couldn't hold the correction (ten things already wait, or it carries a link or a command), it says so. **Keep it** and **Don't keep it** buttons appear in the thread where it was said, and on a message to you saying what was said and by whom. You or any admin can press them, one correction at a time, so it never waits on one person. Anyone else who presses is refused.
- **It looks back.** Once a week the conversations where someone came back to it are read for what it should have known: a name it was corrected on, something explained to it twice, how a person wanted the answer. At most three lines come to you in Slack with the same two buttons. A week with no such conversation is skipped.
- **You rate its work**, or add a note by hand on its Job tab.

Nothing someone else said, and nothing a look back found, is kept until you or an admin keeps it. Until then the worker doesn't read it.

**Where to see it**

| Where | What is there |
|---|---|
| Job tab → **Notes it keeps** | Everything it has learned. **Remove** takes one back; a box adds one. |
| Performance tab → **What it could remember** | What is waiting for you, each with **Keep it** and **Don't keep it**. **Look back now** reads the last month. A switch turns looking back off for this worker. |
| Slack | A message for each thing waiting, with the same buttons. Typing `/worker <name> yes, keep doing this` or `/worker <name> no, just this once` lists everything waiting; say the same again within ten minutes to keep or drop all of it. If the worker has just asked you **Should I keep doing this from now on?**, your answer is to that question only, and it tells you how many more wait. |

- **Notes stay until someone takes them back.** They are never trimmed with age. The rest of its journal (what it proposed, what was approved or turned down) keeps the newest 2,000 entries for each worker.
- **At most ten things wait at once** for a worker. More are dropped until some are answered.
- **Every note kept or removed is in the org's history**, with who did it: see [Setup → History](admins.md#setup--history).

## Setup

The rest of the worker's **Setup** tab, step by step: **Basics**, **Where it works**, **Who it works with**, **When it works**, **How much it does alone**, and **Review**. Changes save as you make them.

- **Picture:** its face on the console and on what it posts in Slack.
- **When it runs:** its schedule, or only when someone asks.
- **Who it answers to:** its manager (an admin changes this), and the worker it **reports to**, which tries to answer its questions first.
- **Who can ask it:** just you, your team, or everyone. "Everyone" may need an admin, depending on your org's rules. Anyone who can ask it can learn what its tools can reach.
- **Where it works:** the repo, or workspace of repos, it reads and changes.
- **Answering in Slack:** how many people it answers at once, each in their own thread. Each answer counts against its budget.
- **How it works:** the flow its work goes through, unless you name another of its flows when you ask ("use solve-ticket"). Shown when it has more than one.
- **History:** every change to its job, tools, trust and settings, newest first, with who made it and **The job then**. **Restore** puts it back to that version. Restoring follows the same rules as changing it by hand, so it can't give the worker anything you couldn't, such as a trust level only an admin sets. The last 50 versions of each worker are kept; the page shows the newest 15.
- **Budget:** what it may spend a month. You're warned at 80%, and scheduled runs stop at the limit until the month turns. A raise over your allowance goes to an approver. **Reports → Spend** shows each worker's month, where it's heading and who used it.
- **People using it:** work someone asks for is charged to this worker's budget, not theirs. Each person can spend up to a limit per worker each month, $100 unless an admin changes it in the org's rules (empty for no limit). They're warned in Slack as they near it, and their asks stop at it. The worker's manager, admins, triggers and process stages aren't limited this way.
- **Setup → Spending** (admins) is where the budgets live: the org budget, the default allowance, and every manager and worker, editable in place. An allowance only decides when a new hire or a raise needs approval: raising or lowering it never stops what's already running.
- **Handing work on:** with **Let it hand work to colleagues**, a worker answering in a Slack thread asks a colleague to take what's their job, in the thread under its own name. The colleague's answer and any run it starts follow there, on the colleague's budget. **Who it may hand work to** narrows it to the colleagues you tick; otherwise it's anyone working in the same repo or workspace. A colleague someone else manages needs their manager or an admin to add. Not while it's on probation. When the person asking in the thread doesn't manage the worker, the thread only hears "*Colleague* has it. Their answer goes to whoever manages them, not this thread.", and the answer and any run stay on the colleague's desk. A handoff held while the crew is away, or dated for later, still reports back to its thread when it goes out.
- **Hand a step to your desktop:** with this on, a run it does for something you asked yourself can hand a step it can't do on the server (a browser session, a design) to your overcli desktop app (`ask_desktop`). It goes to you, or the nearest manager up the chain with a Slack account, never to anyone else, and never from a run a trigger, its own schedule or someone else started. **Allow** opens a local chat and nothing runs until you send it; **Send back** gives the worker your result in the run's thread; **Decline** or **Give up** tells it why. A worker has at most 5 open at once. One nobody picks up lapses after 24 hours, one picked up and never finished after 3 days, and finished ones are cleared after 14 days. If the worker can't take your result (it's paused, say), the task stays open with your text still in it, so you can send it again.
- **Pause** stops everything it would start, without losing its journal.

Tools, trust, standing approvals and checkpoints are covered under [Access](#access).

## Your week

Every Monday at 9am (the org's time zone) overgo DMs you a week in review: for each of your workers, what it finished, what failed, how often it was asked, what it cost and how it was rated, and what's waiting on you. `/overgo digest` sends this week's so far, any time.

## Teams

A team is several workers plus a coordinator. Give it a task from the console's Teams page, from Slack (`/team Pricing: …`), or from Claude. The coordinator may ask you questions, then proposes a plan; **nothing runs until you approve it**. Checkpoints can hold the work for you partway through or before it's filed.

You can give a team work if you manage one of its members.

**A team knows what it has made.** Ask "which briefs have you produced?" and its coordinator answers from the team's own task records, its latest 30 at most, with no plan and no stages. It says so when the list is only part of the record.

**A team works on one task at a time.** Give it another while it's busy and the new task waits as **Up next**, starting when the current one ends. Tasks start in the order they were given. A task waiting on a person, for answers, a plan approval or a checkpoint, doesn't hold up the line. When that person clears it and the team is on something else, it goes next, ahead of tasks that haven't started. Take a waiting task out of the line from the team's page.

**A member's check is skipped when there's no code to check.** The check after a member's piece is a step marked `only_if_changed: true`, and any flow step can be. It's skipped, with any approval it would have asked for, when the run has changed nothing in its repo (or in any repo of its workspace) since it started but notes. Notes are Markdown (`.md`, `.markdown`) and `.txt` files, except a `.txt` a build, test or server reads: `requirements*.txt`, anything under a `requirements/` folder, `constraints*.txt`, `CMakeLists.txt`, `runtime.txt`, `apt.txt`, `packages.txt`, `version.txt`, `robots.txt`, `ads.txt`, `app-ads.txt`, `security.txt`, and anything under a `testdata/`, `test_data/`, `fixtures/`, `__snapshots__/`, `snapshots/`, `golden/` or `resources/` folder count as code. Edits, commits and new files count; files your `.gitignore` covers don't. Renames and deletions count by every path they touch, so `auth.ts` renamed to `auth.md`, or deleted, is a code change. When the change can't be measured (the run has no git baseline, or git fails), the step runs.

**Making a team.** There are three ways:

- **On the console:** **Teams → Make a team**. Say what the team does, then pick its members from the workers you manage, or press **Suggest a crew** and let overgo pick them and write what each does. If the team needs a job none of your workers covers, the suggestion adds a new member. That member is hired when you make the team: hired straight away if it fits your allowance, or sent to an approver and added to the team once approved. **Skip** drops it. Choose where it checks in with you:
  - asking questions first
  - approving the plan (always on)
  - reading the draft before it's challenged
  - reviewing the result
  - approving follow-up work
- **Asking a team in a channel:** `@overgo` a team in a channel and it works in that thread, in front of everyone there. Its questions, plan, progress and results post in the thread, and anyone in it can answer the questions. As each member finishes its part, it says what it did in a line or two, under its own name and picture. A reply that starts by naming someone else is treated as people talking, not an answer. Only the person who asked, or an admin, can approve the plan or accept the result. While it works, a reply in the thread is feedback: the work it starts next takes it into account, and a plan waiting for approval is planned again with it. Once the work is delivered, replies go to the team's conversation, and each member answers under its own name and picture. A task asked for outside a channel works the same way through its card in your DMs: reply under the card. Feedback from anyone but the person who asked never starts work or changes the delivered pack. To stop a task, the person who asked can reply just "stop", "cancel" or "nevermind" in its thread. Stopping a task starts the next one queued for that team; to clear the queue too, use **Stop this and the queued tasks** in the task's **…** menu. `/team` and DMs stay private: those tasks talk to you by DM.
- **In Slack:** `/team new writes PR/FAQs for new features`. overgo DMs you a suggested crew, with **Make the team**, **Change it** and **Cancel** buttons. **Change it** opens a form for the name, what the team does, its budget per task, where it checks in with you, and who can ask its new hires.

A `/hire` offer in Slack has **Change it** too. It opens a form for the worker's name, budget, who can ask it, its tools, the repo it works in, and who it reports to.
- **In the desktop app:** build it, then **Publish to your org**.

## Processes

A process moves one piece of work through several teams and people's decisions, in order. For example, an idea becomes a PR/FAQ, then a prototype, then a decision, then a build, a launch and a check on how it's doing. Make one on the console's **Processes** page.

**The process library** (**Processes → Process library**) has eleven ways SaaS teams commonly run work that crosses teams: idea to launch, bug report to fix, customer escalation, security vulnerability response, incident postmortem, launch readiness, quarterly roadmap planning, growth experiments, a content pipeline, customer onboarding and pricing changes. Each one says when to use it, what goes in and what comes out, and why each stage is there. For each team stage it names the team of yours that fits, or the crew a new team would need, with **Make this team**. For each decision it says who usually decides. **Use this process** opens it in the editor with those teams filled in.

**From an image** (on **Processes** and in the library) starts one from a picture: a flowchart, a swimlane or a slide you found online. Drop it in, pick the file or paste it, and add a note if you want something changed ("use our Product Team for design"). Reading it takes a minute or so. Each box becomes a stage, decision diamonds and approvals become people who decide, rework or reject arrows say where work is sent back, and waits or "weekly" steps become waits and repeats. Where one of your teams or workers clearly fits a stage it's filled in; otherwise the stage says who the picture names ("Legal reviewer") so you can pick. The editor opens with the draft, unsaved, with what the reading was unsure of (a parallel branch it put in order, steps it left out past twelve) and the picture to keep open beside it. Nothing is saved until you make the process. Pictures are PNG, JPEG, WebP or GIF, under 5 MB.

**From YAML.** **Import YAML** on **Processes** starts one from a file, and **YAML** on a process shows it as one, to copy or change. Teams, workers and people go by name. It opens in the editor and nothing saves until you do, with anything it couldn't match flagged at the top. A stage keeps its place by its name, so items already in it stay there.

Moving to a new server? Bring things over in this order: workers (**Export** on each, without secrets), then teams (**YAML** on a team, then **Import YAML** on **Teams**), then connect the repos, then processes. Importing lists anything not there yet, with **Check again** once you've set it up. A team's file leaves out who was picked to give it tasks, since those are people on the old server.

Each stage is one of two kinds:

- **A team.** It's briefed with the stage's job, the original request, and what every earlier stage produced, pack files included. The team works as it always does: questions, a plan to approve, its pack to sign off. Those go to the stage's lead: the person you name, or else the team's manager. The item moves on when the lead signs off the pack.
  An item put in with `@overgo` in a channel works in that thread at every team stage: questions, plans, progress and results post there, and anyone in it can weigh in, while the stage's lead still approves and signs off. An item from `/idea` or the console talks to each lead by DM. If the team talked after writing its pack and the pack wasn't updated, that conversation goes on to the next stage too.
- **People who decide.** They get a DM with **Approve**, **Send back…** and **Stop it**, and the same buttons are on the console. Any one of them can decide. **Send back** asks what needs to change and returns the item to the team stage before (or the stage you pick), briefed with that note.

Who owns what:

- **The process owner** sees every item, can move it to any stage, start a team stage again, or stop it, and hears when an item is stuck.
- **Each stage's lead** answers its team's questions, approves its plan and signs off what leaves it.
- **The person who put an item in** hears in Slack each time it moves, and when it finishes or stops.

**Who can see and start it.** Set under **Owner** in the editor:

- **Private**: only its owner, whoever made it, and admins. This is where every new process starts.
- **A team**: the members of the teams you pick (the org’s teams on **Setup → Groups**), as they are at the time. Someone who joins the team can start it; someone who leaves can't.
- **Certain people**: the people you name, and anyone in a group you add.
- **Everyone**: anyone in the org. Processes made before this setting existed start here, as they worked before.

The person who made a process always keeps access, even after it's handed to another owner. People in its stages see the work that reaches them, but can only start items if they're in its audience. Anyone else doesn't see the process at all: it's not on the Processes page, `/idea` doesn't know it, and `@overgo` never routes a request into it. Schedules, watches and posted events keep putting work in whatever the setting, because they were set up by someone who steers the process. Someone who put an item in before the process was narrowed still follows that item.

Work comes in from `/idea` in Slack (`/idea Idea to launch: CSV export for reports`; `/idea` alone shows where yours are), from `@overgo` (`@overgo idea: CSV export`, `@overgo Bug report to fix: the export button is greyed out`, or a request the router judges to be a new item for a process), from **Put something in** on the console, from every new message in a Slack channel, or from events posted to a secret URL. It can also start items **on a schedule** (every week, every weekday, the 1st of each month, the first day of each quarter: "Quarterly roadmap · Jan 1, 2027"), or **watch a tool**: each new ticket, deal or row a tool call returns goes in, checked every few minutes from inside your network. Set these up under **How work comes in** on the process's **How to reach** tab.

A team or worker stage can **wait** (start two weeks after the stage before, when there's adoption to read) and **repeat** (weekly, four times, each run building on the last) before the item moves on. The board says when a waiting stage starts; its owner can **Start now**.

On the board, a card marked **Your call** is waiting on your decision and **Stuck** means a team stage failed or was cancelled. "How are we doing?" to @overgo lists the decisions waiting on you.

In the desktop app you can build a process from your own teams and try it on your own, then **Publish to your org**. Publish its teams first. A process published for the first time is private in the org until its owner opens it up.

## Handing over

Leaving, or changing jobs? An admin hands your workers to someone else from **People**, or you hand over one at a time from the worker's settings. The worker keeps its journal and its record.
