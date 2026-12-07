# Using workers

For everyone in the org. You don't need to know which worker does what.

## Ask from Slack

Mention the app in any channel it's in, or DM it:

> @overgo add an export button to the reports page

> @overgo what's the competitive picture for the reports feature against company A?

What happens:

1. **Someone takes it.** Start with a worker's name ("Triage, …") to choose. Otherwise the server picks the worker whose job fits, and tells you who and why. If nobody clearly fits, it asks you to pick from a short list; reply with a name.
2. **The worker answers in the thread.** A long answer comes as a summary with the full text attached.
3. **If it starts work,** you hear back in the same thread when it ends:
   - **a code change:** "Branch pushed. Open a pull request: <link>". Open the PR from there; workers never open or merge one.
   - **a report:** the report, attached;
   - **files it made:** attached;
   - a link to the **Library**, where everything it delivered is kept.

### Give it context

- **Ask inside a thread,** and the thread comes along: "@overgo Triage, fix this" under a bug report means *that* bug.
- **Ask right after something in a channel,** and the last few messages come along too: post a ticket, then "@overgo what's the status of this ticket?"
- **Questions about a record go to a worker that can open it.** A ticket, an account or a pull request goes to a worker whose tools reach that system, rather than one that could only guess.
- **Questions about how the product works go to a worker that reads its code.** "How does the CSV export decide which columns to include?" goes to a worker whose repo or workspace holds that code, rather than one that could only search tickets about it.
- **Screenshots** in the message or the thread are attached for the worker to see.
- **Follow up in the same thread** ("and make it blue") and the same worker picks it up.
- **Once work it started has finished,** a reply in the thread goes to whoever did that work's last step, in the same conversation: ask why, or for it split another way, and the answer comes back like the next message of a chat instead of new work planned from scratch. Only the worker's manager carries on this way (or anyone, for a worker that only reads); for anyone else it goes to the worker as a new request. In the console, every message in one Slack thread shows as one conversation.
- **Bring another worker in by name.** In a worker's thread, start your reply with another worker's name ("Triage will need to check the logs", "ask Triage to look at this", or with get, have or let) and that worker takes the thread over, with everything said in it so far.

### Things to know

- **Correcting it.** If it gets a name or a fact wrong, tell it. It uses the correction for the rest of that conversation. Whether it keeps it for every conversation is up to its manager or an admin, so it tells you that is up to them and doesn't promise "from now on".
- **Some work waits for approval.** Work that reaches outside the server, such as pushing code, posting or sending, waits for the worker's manager to approve it while the worker is on probation. You'll hear back once it's done.
- **Asking someone else's worker.** If it only reads, it answers you straight away. If it can change things (a ticket, a push, a message), what you ask waits for its manager or one of its approvers, unless its manager lets it start work for you. Being able to ask a worker isn't the same as being able to start its work.
- **You can only ask workers you're allowed to see.** Each worker has a "who may ask it" setting: just its manager, its team, or everyone.
- **Not in yet?** Type `/overgo join` in Slack. An admin lets you in, or you're in straight away if the org allows it.

### Slash commands

| Command | Does |
|---|---|
| `/worker` | Lists the workers you can see |
| `/worker Triage ask <text>` | Asks one worker; the answer comes as a DM |
| `/worker waiting` | What's waiting on you |
| `/worker Triage edit` | Changes its job (or says what should change), trust, schedule, budget and who can ask it. For its manager |
| `/worker Triage learn` | Has it go through its tools and learn what its job needs |
| `/worker Triage tools` · `tools add <tool>: why` | Lists its tools, or gives it one (or asks an admin for one) |
| `/team Pricing: <task>` | Gives a team a task; its plan comes back for approval |
| `/team new <what it's for>` | Suggests a team from your workers, to make with one button |
| `/hire <the job>` | Hires a worker, with a short interview. Name it in the description ("Atlas, a code explorer…" or "call it Atlas") and it keeps that name |
| `/overgo digest` | Your week with your workers, so far |
| `/idea <process>: <the idea>` | Puts an idea into a process; `/idea` alone shows where yours are |

## The web console

Your org's server address, signed in through a Slack link, company sign-in, or the desktop app.

- **Inbox:** questions and approvals waiting on you, what came in, and a box to ask anything.
- **Library:** everything workers delivered, searchable, with links (PRs, docs) and a "useful?" rating. Rating matters: workers read it.
- **Workers:** each worker's page has its conversation, activity, files, job, performance and setup.
- **Teams:** give a team a task, and follow its plan and progress.
- **Hire:** the roles your org has approved, or describe a new one.

## From Claude

Connect Claude Code, Claude Desktop or Codex to the server's MCP address. The console's **Use from Slack or Claude** page gives you the exact command and a key of your own. Then ask in plain words:

> What's waiting on me?
> Ask the analyst what changed in competitor pricing this week.
> Show me what Triage delivered yesterday.

## Rate what you get

On a result in the Library, or on an answer, **Useful** or **Not useful** (with a note) goes into the worker's journal. Workers read their journals before each piece of work, so this is how they get better at your org's version of the job.
