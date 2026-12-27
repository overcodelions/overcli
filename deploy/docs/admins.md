# For admins

Admins set the server up and keep it healthy. Most of this lives on the console's **Setup** page, with people and the decision log on **People** and **Activity**.

Setup is one page at a time, picked from the list beside it: **Readiness**; **Organization** (General, Groups, Sign-in, Records, Move org); **Workers** (Hiring, Role catalog, Handbook, Spending); and **Connections** (Tools, Secrets, Repos & workspaces, From desktops, Other servers). On a phone the list is a menu above the page. Each page saves on its own, and **Save** waits until something changed.

## Setup → Readiness

A checklist of what the server needs: who the org is, a model, Slack, a place to work, the tools workers list, people. Each missing item says how to fix it.

**Who the org is** comes first, and opens by itself on a new server: the org's name, the console address (where links sent from Slack point) and the time zone schedules run in. Saving writes `org.json`, starting narrow, so only admins hire until you change it under the rules. With Slack connected, saving also pins the org to that Slack workspace, so the bot never answers another one; if Slack is later connected to a different workspace, this item turns red. If you signed in before Slack was connected, **Link your Slack** on People makes you an admin in Slack too.

Below it, **Storage** shows what's using the disk, and **Metrics** says whether the server's Prometheus metrics are on. When they're off, it gives the two lines for `deploy/.env` that turn them on. When they're on, it says when they were last scraped, warns if something was turned away for a wrong token or nothing has scraped for a while, and gives a scrape config for this server to copy. **Show what it sends** shows the real numbers the server would send right now, exactly as Prometheus gets them, even before metrics are turned on. See [Metrics](../README.md#metrics) in the operator guide.

## Setup → From desktops

People publish their setup from the overcli app: **Settings → Your org → Publish my setup**. They choose which workspaces, projects and tools to send; nothing is chosen to start with. Each published setup arrives here as a checklist:

- **Repos:** **Connect** clones the repo from its git remote. A project with no remote can only be connected by a server on the same machine, started with `OVERCLI_ALLOW_LOCAL_REPOS=1`.
- **Workspaces:** **Make it** once all its repos are connected.
- **Tools:** each arrives as a template: where it runs, and the names of the keys it needs, never their values. Type the keys in and **Install**. Use a service account or bot token made for the org: every worker that uses the tool acts with it.

**Keys sent from a desktop.** Someone can choose to send a tool's keys with their setup. The server only accepts them from an admin, and only over https or from the same machine. The tool is installed straight away, so the values are stored only where the model CLI reads them. The activity log records which keys arrived, by name, never their values. A key sent this way acts as the person who sent it, for every worker that uses that tool. Fine for a test server; for a real deployment, prefer org-owned credentials.

## Setup → History

Every change to the org is kept, the way commits are kept in a code repository: who made it, when, what it changed line by line, and the org as it was at that moment. Admins only.

It is a real git repository on the server, in `org-history` inside the data directory (`/data/org-history` in the image). Nothing has to be set up: it starts with the server.

### What is kept

One readable file for each thing, so a change shows as a change to that thing:

| In the history | What it holds |
|---|---|
| A worker (two files) | Its job, tools and how much of each it may use, flows, schedule, triggers, what it knows and its notes; and its trust, manager, who it reports to, who may ask it, and whether it is paused |
| A team, a process | The whole definition |
| Rules | Hiring, budgets, approvers, groups, the role catalog, tool defaults, capacity, retention and model choices |
| Handbook | Its text |
| Tools, repos, workspaces, databases, APIs | How each is set up |

Never in it:

- **A secret value.** A tool is kept as the names of the keys it needs (`Authorization`, `JIRA_API_TOKEN`), never what they hold. No password, token or webhook address is in any file.
- **Who the server is.** Its name, address, sign-in and admins stay in `org.json`.
- **A worker's journal** of the work it did. That is a record of work, not setup, and would make every run a change. Its notes are kept; they are part of how it works.
- **Runs, conversations, files and the decision log itself.**

It holds what an org file holds (see [Move org](#setup--move-org)), laid out as files.

### When a change is saved

- **A few seconds after it is made.** Each line in the decision log is followed, about ten seconds later, by a commit with that person as its author and the log's sentence as its message. Changes made together in those seconds are one commit, with every sentence listed.
- **Only when something differs.** Asking a worker a question goes in the decision log and changes nothing in the org's setup, so it makes no commit.
- **Every ten minutes, anything else.** A change that put no line in the log is committed as *Changed without a line in the decision log*.
- **At each start.** Twenty seconds after the server starts it saves whatever changed while it was off, as *Changed since the server last ran*. The very first entry is *Started keeping history: the org as it is now*.
- **Save a version now** on the page commits at once, if anything changed.

### Reading a change

**Setup → History** lists changes newest first, fifty to a page. Each row is when, who and what. Press **show** on a row for what it changed: a block for each file with a plain title (*Worker ada · job, tools and notes*, *Rules*, *Handbook*), how many lines were added and removed, lines added in green and lines taken out in red.

### Going back

From any change:

- **Download the org as it was** gives an org file of that moment. [Move org](#setup--move-org) on any server brings it in. Like any org file it holds no secret; unlike an export made today it holds no journals.
- **Put the rules back** and **Put the handbook back** first say exactly what would change, then ask, then change it through the same checks as changing it by hand. The change is itself saved in the history, so it can be put back again. Putting rules back can't lock anyone out: who the admins are is not in the history.
- **A worker** goes back from its own **History** tab, which keeps its last 50 versions and restores its job, tools, trust, settings and steps.

There is no button that puts the whole org back at once. Bringing an old org file into the same server leaves the workers already there as they are; it is for a new or emptied server.

### Backup

The repository is a second copy of the org's setup on the same disk. That protects against a mistake. It does not protect against losing the disk. **Backup**, at the top of the page, pushes every change to a repository somewhere else.

To set it up:

1. Make an **empty, private** repository on your git host, with no README or licence file in it. Private matters: it will hold every worker's job and notes, people's Slack ids and your repos' addresses.
2. Make a token that can write to that one repository and nothing else (on GitHub, a fine-grained token with *Contents: read and write* on it).
3. On Setup → History, paste the repository's **https address**, the **token**, and a sign-in name if your host needs one with the token (most don't: leave it blank).
4. Press **Save and push**. It pushes at once, so a wrong address or token shows now and not at the next change.

After that every change is pushed as it is saved. The box says where it is backed up to and when it last pushed.

| The page says | What to do |
|---|---|
| The address refused the sign-in. Check the token can write to that repository. | The token is wrong, expired, or read-only. Paste a new one and press **Change and push**. |
| There is no repository at that address, or the token can't see it. | Check the address, and that the token was made for that repository. |
| That repository already has other history in it. Use an empty one. | It was made with a README, or it is another server's backup. Use an empty one, or see *After losing the server*. |
| The server couldn't reach a repository at that address. | The server needs outbound https to the git host. |
| Nothing has been saved yet to push. | Press **Save a version now**, then **Push now**. |

A push never holds the server up: it runs beside it, one at a time. One that fails is tried again at the next change or within ten minutes. If it keeps failing it is tried less and less often, up to six hours apart, and **Push now** tries at once. The next push that works carries everything that was missed, and the server's log says when pushes start failing and when they work again.

- **Change the token:** paste the new one and press **Change and push**. Leave the token blank to keep the one saved for that host.
- **Change the address:** a token is used only for the host it was saved for. Move to another host and you paste a token for it.
- **Push now** pushes without waiting for a change.
- **Stop backing up** forgets the address and the token. What was already pushed stays where it is.

**Where the token is kept.** In the server's secrets store, with the org's other secrets: the encrypted file on the data volume by default, or the cloud secrets manager the server was started with (`OVERCLI_SECRETS`). It is not listed on Setup → Secrets, no worker can read it, and it is never shown again. It is handed to git only for the push and is never written into the repository, its config or anything pushed. Setting and stopping the backup go in the decision log, without the token.

If the server's secrets are managed outside overgo (`OVERCLI_SECRETS_READONLY=1`), the page can't save a token and says so. Put it in the secrets manager yourself, as a secret named `OVERCLI_HISTORY_BACKUP_LOGIN` (under the same prefix as the others) holding `{"host":"git.example.com","username":"git","token":"…"}`, restart the server, then set the address on the page with the token left blank. It is read when the server starts, so a token changed there needs a restart.

Only an https address is taken. Other kinds of address can make git run a program or read the server's files.

### After losing the server

The backup is a complete git repository, readable with git anywhere. To get the org back on a new server:

1. Before the new server's first start, clone the backup into its data directory as `org-history`, owned by the user the server runs as (`node` in the image):
   `git clone https://git.example.com/acme/org-history.git /data/org-history`
2. Start the server. Setup → History shows every past change. The newest entry is the new, empty server.
3. Open the last change from the old server, press **Download the org as it was**, and bring the file in on [Move org](#setup--move-org), ticking *This is our own org*.
4. Set **Backup** again with a token. It carries on from where the old server stopped.

What comes back is the org's setup: workers, teams, processes, rules, handbook, and each tool, repo, database and API waiting for its key. What does not: secret values, people's sign-ins, journals, runs and conversations. Those are on the data volume only, so back the volume up as well if they matter.

A server that has already started keeps its own new history, and its pushes to the old backup are refused (*already has other history in it*). Stop the server, move its `org-history` folder aside, clone the backup in its place as in step 1, and start it again.

### Size, and turning it off

- **Size:** text only. A few megabytes for a large org, growing by a few kilobytes a change. Check it with `du -sh /data/org-history`.
- **It is kept forever.** Records retention (Setup → Records) does not trim it: a retired worker's job and notes stay in the history, and so does a note someone removed, in every version from before it was removed. Any admin can read them there, and with a backup set they are on the git host too. To clear it, stop the server, delete the `org-history` folder and start again; it begins afresh. A backup is cleared by deleting that repository at its host and setting a new, empty one.
- **If a save fails** (a full disk, a lock left by a crash), the page says the last save didn't go through and it is tried again at the next change. Only a server with no `git` turns history off.
- **It needs `git`** on the server, which the image has. Without it the page says history is off and everything else runs as before.
- **Off:** start the server with `OVERCLI_ORG_HISTORY=off`.
- **From a terminal** it is plain git: `git -C /data/org-history log --stat`.

## Setup → Move org

Takes the whole org to another server, or brings one in. Admins only, on both servers.

**Export this org** downloads one file: every worker with its trust, manager, who it reports to, its triggers, how much of each tool it may use, what it knows, its notes and its journal; every team and process; and the org's setup: its rules (hiring, budgets, approvers, groups, role catalog, tool defaults, capacity, records, models), its handbook, and its tools, repos, workspaces, databases and APIs. Keep the file safe: it holds every worker's journal.

**Import an org file** reads a file exported from another server and shows what would land before anything changes: each worker's trust and manager, whether it lands paused, and which tools need their keys here. **Import** makes it so.

- **Your own org:** tick **This is our own org** after the check (`--keep-trust` from a terminal), and trust, managers and reporting lines come along. The file can say which Slack workspace it came from, but that alone never keeps trust, since anyone can write it into a file: only tick it for a file you exported yourself. A file naming another workspace never keeps trust, ticked or not. **Move everything** in the desktop app vouches on its own, since it sends its own org.
- **Otherwise:** each worker arrives as a hire on probation with you as its manager, with only the tools this org has cleared. Each process's approvers and owners are matched by name to people here, when exactly one person has that name, and the report asks you to check each is the same person. Anyone with no match is replaced by you, and the report names the processes where you now decide in their place; set who decides on each process's page. Nobody is ever kept by another workspace's Slack id. With trust kept, a Slack id this server doesn't know yet is kept and listed to check.
- **Workers land paused**, because the old copies are probably still running. Switch those off, then resume these, or tick **Start them running here now**.
- **Importing the same file again** leaves what already came alone and fills in a reporting line an earlier run couldn't set, or one that points at a worker no longer here, so a move that stopped halfway can be run again. Vouched this time, it also gives a worker that an earlier, unvouched run left on probation under you its trust and manager from the file. A worker you put on probation by hand is left alone, and its row says so.
- **One import at a time.** A second import while one is running is turned away; run it again when the first has finished.
- **Export limits:** an org over 500 workers or 200 teams, a worker over 8 MB, or a file over 56 MB in all is refused, so the file always fits what an import accepts.

What the setup does on import:

- **Rules and the handbook** land when you vouch that the file is your own org. They go through the same checks as saving them here, and a rule this server refuses is reported while the rest still land. A handbook this server already has is kept.
- **Tools, repos and workspaces** wait on **From desktops**, as a desktop's setup does: type each tool's keys and **Install**, **Connect** each repo, then **Make** each workspace.
- **Databases** wait on **Databases**, and **APIs** on **APIs**, for an admin to type their passwords and finish them.
- **Who the server is** stays as it is: its name, address, sign-in and admins. From the overcli app, the desktop's own rules don't come: they'd overwrite the server's.

No key, token or password is ever written to the file. Every tool, database and API arrives set up as it was, minus its values, and its workers can't use it until an admin types them. Webhook triggers get new addresses, listed when they land. `org.json` isn't in the file; copy it across with your deploy files.

From the overcli app there's no file: **Settings → Your org → Move everything** sends the desktop's workers, teams and processes straight to the server it's signed in to. From a terminal: `overcli org export --from URL` and `overcli org import FILE --to URL --dry-run`.

## Setup → Tools

The MCP servers workers use, such as Jira, a CRM or a search API. Installed here, they're available to every worker that lists them.

- **Install from the catalog.** **Install a tool** opens on the common ones: GitHub, Bitbucket, Atlassian Rovo, Linear, Notion, Slack, Salesforce, HubSpot, Attio, Sentry, Stripe, AWS, a headless browser and more. Pick one and the form is filled in; it says what each setting is and links to where you get the key. A worker that lists a catalog tool you haven't installed gets the same filled-in form.
- **Install anything else** with **Something else**: a command (`npx -y @acme/jira-mcp`) or a URL (a remote MCP server), plus its settings.
- **Workers published from the desktop app** bring their tools' setup with the secret values removed. Installing them here is then pre-filled.
- **Connectors from someone's Claude app** ("claude.ai Atlassian") stay on that person's Claude account, so they never come to the server. A worker that used one shows under **Workers are missing these** as the tool to install instead (`atlassian`). Install it once, and those workers switch to it with their scope kept. If it's already installed, **Use the installed atlassian** switches them.
- **Tools that sign in through a browser** are signed in once, by you, for the whole org. See [Remote tools that sign in](#remote-tools-that-sign-in) below.

### Remote tools that sign in

Many remote MCP servers ask you to sign in on their own page instead of pasting a token. Nobody on a server can press "Allow", so you sign in for it:

1. **Install a tool → A remote server, by URL.** Paste the address. The form checks how the server signs in:
   - **No sign-in needed:** install it as it is.
   - **Wants a token:** paste it as a header, such as `Authorization: Bearer …`.
   - **Signs in with** the service's name: the button becomes **Sign in and install**.
2. **Sign in** on the service's page and approve. You come back to Setup → Tools, and the tool is installed.
3. **Give it to workers:** click the tool's row, as with any tool.

> [!IMPORTANT]
> Every worker you give the tool acts as the account you signed in with. Use a service or bot account where the service has one, rather than your own.

**Behind the scenes:**

- overgo registers itself as an app with the service the first time.
- It signs in with PKCE, keeps the refresh token encrypted in `org/tool-signins.json`, and renews the sign-in itself. Every run starts with at least half an hour left on it.
- Workers only ever see a short-lived access token.
- Removing the tool ends the sign-in at the service, where the service allows it.

**On a server inside a private network.** The service never calls the server: it sends *your browser* back to the console, so a console you reach over a VPN still gets the sign-in. What stops it is the address. Services only send people back to `https://` or `localhost`, and most refuse a plain `http://` internal address. The form warns when that's the case. Your options:

- **Use a key instead.** Catalog tools that sign in also have a key way (the **Use a key instead** button): an API token or service-account key, pasted once. Nothing comes back from the service, so it works anywhere the server can reach the service.
- **Give the console an https address** (`publicUrl` in `org.json`), even an internal one with your own certificate, then sign in.
- **Sign in through a tunnel.** `ssh -L 7420:localhost:7420 <server>` and open `http://localhost:7420`, with `publicUrl` unset while you sign in. Services accept `localhost`.

Either way the server needs outbound access to the service; a network with no way out can't use remote tools at all.

**Signing in again.** Open the tool, then **Sign in again**. It replaces the account. Do it when the tool shows **Signed out**: the service ended the sign-in, or the account lost access.

**When the service won't register apps.** Some services only accept apps made by hand. The form says so, and shows the redirect address (the console address followed by `/oauth/tools/callback`). Make an OAuth app on the service with that address, then paste its client ID and secret into the form.

**A tool you already installed with a token.** Open the tool, then **Sign in for everyone**. It switches it to a sign-in. The pasted token is replaced.

> [!NOTE]
> The redirect address uses the server's public address (`publicUrl`) when it's set. Set it before signing tools in, or a service may send you back to an address it can't reach.


**Who can use a tool.** Each tool on Setup → Tools has three levels:

- **Only admins, to workers they pick:** you give it to each worker that needs it (**Give it to a worker**). Use this for anything that changes systems people rely on, or that uses one person's key.
- **Any manager, to their workers:** managers add it to their own workers without asking an admin. Use this for tools that write, but where a mistake is cheap.
- **Every worker has it:** every worker has it, including future hires. Use this for tools that only read. Before you switch it on, the console lists the tool's actions that can change things.

Workers that ask first still ask before any step that changes something, whatever a tool's level.

**What a tool can do.** A tool's panel counts its actions: so many **reads**, so many **changes**, or **Only reads**. **See what it can do** lists them by name.

**Whose keys it uses.** When a tool's keys belong to a person, its panel says **It acts as** that person: anyone who can ask a worker with the tool reads what they can, and what it changes shows as theirs. The box turns red when that person has left the org, because every worker with the tool stops when their account is closed. Replace the key with a service account's. If the keys already are one, press **These are a service account's keys** and the warning goes away (**Not any more** undoes it).

### Tool requests

A manager who wants a tool for a worker asks from the worker's **Setup** tab, under **Where it works** (**+ Give it a tool**) or from Slack (`/worker Ada tools add zendesk: to read tickets`).

- **Given at once** when the tool is one any hire may have (see [Setup → Hiring](#setup--rules-spending-and-sign-in)), or when an admin asks.
- **Otherwise it comes to you.** Every admin gets a Slack DM, and a **Tool** card waits in the Inbox, with what it's for. **Give it** or **Decline**. A tool that isn't installed yet has to be installed on Setup → Tools first.
- **The person who asked hears** in Slack either way, and the DMs to the other admins update to say who decided.

### When a tool stops working

The server watches every tool call. A tool that starts failing reaches you, instead of showing up as workers quietly saying they couldn't read something.

- **Right away** when its calls are refused (401, 403, an expired or revoked key) or when it says what it calls is retired or gone.
- **After five failures in a row** for any other error, so a model calling a tool wrong now and then doesn't count.
- **How you hear:** a Slack DM to every admin, with the last error and the workers it holds up, at most once a day per tool. A **Fix** card waits in the Inbox.
- **On Setup → Tools** the tool shows **Can't sign in since…**, **Its API looks retired** or **Failing since…**. Its panel has the last error and **Mark fixed**.
- **It clears itself** the next time a call to the tool works.

**npx tools are installed ahead of time.** A tool run as `npx -y <package>` used to download itself on its first start, inside a run's short start-up time. Cut off halfway, it left a broken install and every start after failed with "Cannot find module". The server now installs each npx tool in the background at startup, every 30 minutes, and right after you install one, and removes and reinstalls a broken install. Pin a version in the command (`zd-mcp-server@0.6.1`, as the catalog's Zendesk does) so an update can't change the tool under you.
## Setup → Repos

Code repos workers may change. See also [Security model](security.md#code).

1. **Give the server a way to push.** Set the host's token on **Setup → Secrets**: `GH_TOKEN` (GitHub), `BITBUCKET_TOKEN` (Bitbucket Cloud) or `GIT_TOKEN` + `GIT_USER` (any other host). Or connect with a `git@` address and an ssh key on the server.
2. **Connect** the repo: its address, and the test command to run before every push. Repo tests are off until the server's operator turns them on (`OVERCLI_TEST_UID` or `OVERCLI_TEST_AS_SERVER`, see the [deploy README](../README.md)); until then a repo with a test command pushes nothing, and the Repos tab says so on that repo.
3. **Let a worker change it:** pick the worker and press **Let it change this repo**.

Protect the default branch on your git host as well (required reviews, no force pushes). The server refuses pushes to it, but the host is the real guard.

**Workspaces** group repos that change together, like an API and the app that uses it.

- **Making one:** **Make a workspace** at the bottom of the tab. Pick the repos, and add instructions every run reads (which repo owns what, what must stay in step).
- **Using one:** point a worker at it with **Let it change this workspace**, or set a team's **Works in** to it.
- **What a run does:** each run gets its own worktree of every repo. The server pushes one branch per changed repo, each past that repo's tests, and the reply has one pull request link per repo.
- **Changing or removing it:** **Change** edits the repos or instructions, and workers in it use the new setup from their next run. A workspace can't be removed while a worker works there.

- **Pull requests:** what the server does after pushing a worker's branch. **Open as a draft** (the default) opens the pull request on Bitbucket or GitHub with the title and description the worker wrote, as a draft a person marks ready; **open for review** opens it ready; **link only** hands back the link to open one, as before. A fix pushed onto a branch whose pull request is open goes into that pull request. The token needs pull request write access (Bitbucket: Pull requests: Write; GitHub: Pull requests: Read and write); without it the run says why and the link stands.
- **When CI fails:** after the server pushes a worker's branch, it reads the repo's own CI result for that commit through the git host's API, with the same token it pushes with: Bitbucket commit statuses (and, for Pipelines, the failed step's test cases and log), or GitHub check runs and commit statuses (with annotations and the Actions job log). A red build goes back to the same worker with the failing checks, tests and the end of the log, to fix on the same branch, so the open pull request gets the fix and CI runs again. After the number of rounds set in the strip (3 by default; "tell the manager" for none), or a build still running after 3 hours, the worker's manager gets a Slack DM, and a reply there goes to the worker. Each run's result is attached to it as `ci.md`. A repo whose CI reports nothing within 20 minutes isn't watched. A Bitbucket access token needs read access to pipelines for the detail; without it the worker still gets the failing checks and their links.
- **Workers don't fetch or push.** Before each run the server fetches every branch of the repo, and every step of a worker's run is told so: work from `origin/<branch>` (an open pull request's branch included), never `git fetch` or `git push`, and the server pushes when the run ends.
- **What a worker can do to a pull request itself:** two calls of the server's own tool, made with the server's token. `build_status` reads the build of a branch or commit in one of the run's repos. `update_pull_request` rewrites an open pull request's title and description when a fix changed what the branch does; it needs the run's OK to act outside the server, as a message does. It works only on a pull request from a branch the server pushed for that worker (it opened the pull request, pushed a fix onto it, or its run was started to continue it), and never changes the risk tier: the title tag, the label and the risk note stay as the server set them. Every worker has both unless its scope for the server's own tool (`overgo`) says otherwise, set per worker or as the org's default like any tool's scope: read only leaves `build_status`.
- **Risk is looked at again.** A pull request's risk tier is set from the files its branch changes when it is opened, a moved file counting where it was and where it went. New commits pushed onto it are looked at again, and raise it to high risk if they now touch a high-risk path. It is never lowered. A label GitHub won't take (the token needs Issues: write) is said on the run and in the log.
- **Continuing a pull request:** the run's checkout starts from origin's copy of its branch. Before pushing, the server merges in any newer commits on that branch, then checks for conflict markers and runs the tests on the merged tree, and pushes onto the same branch. It never opens a second pull request: a merge that conflicts pushes nothing and names the files.

### Setup and checks

Each repo's **Setup and checks** let a worker install the repo's dependencies and check its own change before it finishes. Admins only; every change is in the decision log.

- **Setup** (`npm ci`, `./gradlew dependencies`): run by the server in a fresh checkout, before the worker changes code there. The worker isn't given it to run. In a workspace it runs only in the repos the work touches: those the request or the run's plan names, and any already changed, before the first step that can edit or run something. When nothing says which, it runs in all of them.
- **Checks** (`npm run lint-changed`, `npm test`), up to 6: commands the worker may run in its checkout. Each becomes a narrowed grant, `Bash(npm test:*)`, and the build step is told to run them and fix what they report. No other shell command is allowed. In a workspace, each repo's checks run from inside it (`cd api && npm test`).
- **What they may be:** one plain command each, at most 80 characters, with no quotes, `;`, `&&`, pipes, redirects or `$`. Blank lines and repeats are dropped. `nvm`, `sdk`, `pyenv` and `asdf` are refused: the server already puts the version the repo asks for on `PATH` (see [Toolchains](#setup--toolchains)).
  - **A command that won't fit** (a long `tsc` line, several flags) goes in the repo as a script, and the check runs that: `"typecheck": "tsc -p src/tsconfig.app.json --noEmit --skipLibCheck"` in `package.json`, then `npm run typecheck`. Developers get the same command locally.
  - **An app in a subfolder** (no `package.json` at the repo's top) is reached with npm's own flag rather than `cd`: `npm ci --prefix web`, `npm run lint --prefix web`.
- **Who it runs as:** the worker's own user (`OVERCLI_WORKER_UID`; the server where that isn't set), with the toolchains on `PATH` and the server's secrets taken out of the environment. Install scripts are the repo's code, and get exactly what the worker's own shell would. Setup runs whether or not repo tests are turned on.
- **Cloud access:** never the server's own role. Like a worker's run, setup and trials start with the server's cloud identity taken out, and get credentials from the server's loopback endpoint for one role: `OVERGO_AWSWORKER_ROLE_CHECKS` when it's set on [Secrets](#setup--secrets) (it may be the same ARN as `OVERGO_AWSWORKER_ROLE`); else, for setup in a worker's checkout, that worker's role; else none, so a trial from this page reaches nothing until the checks role is set. The session is named `checks-<repo>`, so the cloud's audit log says which repo's setup made each call. The token behind it names the repo and runs out after 30 minutes. A check the worker runs itself, during its run, is the worker's own shell, with the worker's role.
- **Limits:** 15 minutes per command, and two checkouts set up at a time, so a workspace run with many repos doesn't install them all at once.
- **When setup fails** the run still starts. Every step is told it failed, with the end of what it printed, and to say so in its reply.
- **Changes apply** from each worker's next run; runs under way keep theirs.

**Try** runs the saved setup and checks the way a worker's checkout would get them: in a throwaway checkout of the default branch as origin has it, in the background. Each command shows passed, failed or skipped, how long it took and the end of what it printed. Checks are skipped after a failed setup. One trial runs per repo at a time, and the checkout is removed when it ends. The repo's row shows how the last trial went.

**Toolchain gaps** show on each repo's row: a kit the repo needs with none installed, or a version it asks for that isn't installed, so runs get the default instead. When the catalog has that version, the row names it; install it on [Toolchains](#setup--toolchains). An admin's pick for the repo is never a gap. Workers are told the same, and to say so in their reply when their change needs it.

### Private package registries

When a repo's dependencies come from a private registry (an npm registry, a Maven repository, a Python index), setup fails until the server can log in to it: `npm ci` with `E401` or `ENOTFOUND`, or Gradle with `Could not get unknown property 'REGISTRY_USER'`. The login goes in a file under the worker's HOME, `/data/home` in the image, which is where package managers look for it. No rebuild or restart is needed: the next setup reads it, and the data volume keeps it across upgrades.

[Secrets](#setup--secrets) won't reach it: the server takes them out of the environment that setup and checks get, so a file is the way in.

| Tool | File under `/data/home` | What goes in it |
|---|---|---|
| npm | `.npmrc` | `//npm.acme.example/repository/npm/:_auth=<base64 of user:password>` and `always-auth=true`, or `:_authToken=<token>` in place of `:_auth=` |
| Gradle | `.gradle/gradle.properties` | the property names the build reads for its credentials, for example `REGISTRY_USER=…` and `REGISTRY_PASSWORD=…` (a plain password, not base64) |
| Maven | `.m2/settings.xml` | a `<server>` whose `<id>` matches the repository's id in `pom.xml` |
| pip | `.config/pip/pip.conf` | `index-url = https://user:password@pypi.acme.example/simple` under `[global]` |

The repo's own `.npmrc`, `settings.gradle` or `pom.xml` still says *which* registry; the file here only adds the login. Write it from the host, as root, readable by the worker user:

```
docker compose -f deploy/docker-compose.yml exec -T -u root overcli sh -c 'mkdir -p /data/home/.gradle && cat > /data/home/.gradle/gradle.properties && chmod 644 /data/home/.gradle/gradle.properties' <<'EOF'
REGISTRY_USER=ci-reader
REGISTRY_PASSWORD=…
EOF
```

Check it before and after as the worker user. For npm, `npm ping` says whether the server can reach the registry at all (a timeout is the network, not the login):

```
docker compose -f deploy/docker-compose.yml exec -u 1001 overcli npm ping --registry https://npm.acme.example/repository/npm/
```

Then **Try** on the repo's row.

- **Use a read-only account.** Every worker can read `/data/home`, so give the server a login that can only download packages, never a person's own.
- **Outside the compose file** (a task definition, Kubernetes) the path is the same, on the data volume: write it from a one-off shell in the running container, or mount the file there read-only.
- **A registry reached through the cloud's own credentials** (a Maven repository in an S3 bucket, say) needs no file, and never uses the server's role (see **Cloud access** above). Give a role read access to it, for example `s3:GetObject` on `acme-artifacts/maven/*`, and set it as `OVERGO_AWSWORKER_ROLE_CHECKS`: a role of its own, or the same ARN as `OVERGO_AWSWORKER_ROLE` if the workers' role already has that access. A worker's own checks during its run use its own role, so give that role the same read access.

## Setup → Databases

Databases people published from [overdb](https://github.com/overcodelions/overdb), for workers to read. In overdb, someone opens a connection's Read-only menu and chooses **Publish to your org's server**; their overcli app sends it here. What arrives is where the database is and which login to use, never a password.

Each one waits under **Waiting** until you finish it:

- **A password connection** asks for the password once. It goes straight into the overdb tool's own settings, under the variable the row names, and nowhere else: not the connections file, not the audit log. Like a tool's keys, it is only accepted over https or on this same machine.
- **An IAM connection** signs in with a token from this server's own AWS role. Give the role `rds-db:connect` for the login the row names; there is nothing to type.
- **DynamoDB** reads with this server's AWS role directly.

Each row also says what it **tells workers**: the tenancy rule (which column every query filters on), the publisher's notes, and overdb's map of the code — what each table is for, the values a status column takes, the links only the code makes. Workers get these before they write SQL, so their queries are right the first time. They come from overdb as they were when published; publish again to update them.

**Set up** writes the connection to `org/overdb-connections.json` and installs the **overdb** tool, which runs overdb's MCP server against that file. Then add `overdb` to the workers that should read these databases, as with any tool. Every session is read-only on the database itself and every statement has a 30-second limit, but a read can still be expensive: use a login made for agents, with only the grants you would give them, especially on prod.

The server needs overdb's built `dist` folder. The Docker image keeps it at `/opt/overdb`; anywhere else, set `OVERDB_HEADLESS` to its `dist/mcp/headless.js`. Until then the tab says so and nothing can be set up.

**Remove** takes a database away from workers, and its password with it.

**Recent queries by workers** lists what each worker asked of which database: the tool, the SQL, how many rows came back, and anything refused — including a worker naming a database it was not given. No rows are kept, and no values bound into a query. The log is `org/overdb-queries.jsonl`, moved aside at 5 MB.

Rows a worker reads go to the model and can end up wherever that worker posts: Slack, a ticket, a pull request. Give the overdb tool to workers whose output stays where the data may go, and point production at a read replica.

## Setup → APIs

APIs people published from overapi, for workers to call. In overapi, someone chooses **Publish to your org's server** for one environment; their overcli app sends it here. What arrives is the API's tools, the environment's base URL and how it signs in, and the names of the variables it needs, never their values.

Each one waits under **Waiting** until you finish it. The row lists its tools by what they do: **read**, **write**, or **destructive** (a destructive call must also be confirmed by the worker).

- **Read-only or writes.** Read-only is the default: workers get only the read tools. **Allow writes** is there only when the publisher allowed writes for that environment; the server never allows more than was published.
- **Secrets.** There is a field for each variable the environment reads (a token, a user and password, a header value). They go straight into the API's tool settings and nowhere else: not the project file, not the audit log. Like a tool's keys, they are only accepted over https or on this same machine.

**Set up** writes the project to `org/overapi/<name>.json` and installs a tool of its own, **overapi-&lt;name&gt;**, which runs overapi's MCP server on that file. Then add that tool to the workers that should call this API, as with any tool.

**Public addresses only.** An API can only be called at a public internet address. Calls to a private address, this machine or a cloud's metadata address are refused, including when a public name or a redirect leads there, and the worker sees "isn't a public address". This is always on, for APIs set up before it too, so an API that is only on your private network can't be served from here. It needs overapi 0.2.0 or later; with an older one, **Set up** is refused.

Published again, an API shows **Update**. Its secrets are kept, unless its base URL or the way it signs in changed: then they must be typed again, so a kept secret is never sent somewhere you didn't send it.

The server needs overapi's built `dist` folder, from 0.2.0 or later. The Docker image has it at `/opt/overapi`; anywhere else, set `OVERAPI_CLI` to its `dist/cli/index.js`. Until then the tab says so and nothing can be set up.

**Remove** takes an API away from workers: its tool, its secrets and its project file.

## Setup → Apps to test

Apps workers can QA in a browser that's already signed in: a worker that checks a feature on its ticket's environment, say, or walks the main journeys after a release. Workers reach them through the **test-systems** tool, which you give them on Setup → Tools like any other.

**Discover** fills most of this in: type the app's address (its sign-in page, or any page that links to it) and the server opens it in a browser. It finds the username and password fields and the sign-in button, presses Next past a username-only screen, picks up a code field and any extra fields, and tries the usual health check paths (`/health`, `/healthz`, `/api/health`, `/status`, `/ping`). If signing in leaves for another site, such as your identity provider, it says so. Nothing is saved, and no password is typed; check what it filled in, add the test account and any extra fields' values, then save.

For each app:

- **Address:** its usual environment, e.g. `https://staging.billing.acme.dev`.
- **Feature environments** (optional): an address with `{env}` in its host, e.g. `https://{env}.feature.billing.acme.dev`. A worker names the ticket key or branch (`BILL-123` becomes `bill-123`), or passes the address the deploy gave. An address that doesn't fit the pattern is refused, so a test account is never sent anywhere else.
- **Health check** (optional): a path such as `/health`, waited on until it answers before anything else, so a feature environment still deploying isn't reported as broken.
- **How to sign in:**
  - **Login page:** the server fills the username and password fields and presses the sign-in button, found by CSS selectors (`#email`, `button[type=submit]`). With an authenticator secret and a code field, it types the six-digit code too, on the same page or the next.
    - **Extra fields,** for anything else the page wants, such as a company code, a region or a "remember me" box: up to six, each with a name, a selector, and whether to type into it, pick an option or tick it. A value is plain (`acme-qa`) or **secret**, kept sealed like the password. They're filled after the username, in the order listed.
    - **Next button,** for a login over two screens (username, then Next, then password): pressed after the username and any extra fields, then the server waits for the password field.
  - **Test login endpoint:** the server POSTs `{ username, password }` to a path such as `/test/login`, with an endpoint key as a bearer token if you set one, and loads the session the endpoint sets: its cookies, or a `token` it returns put in local storage under the key you name. Asking your app team for an endpoint like this in non-production environments is the most reliable way, and works with SSO and MFA.
  - **None,** for an environment that needs no sign-in.
- **What to check:** the journeys to walk, what working looks like, and what never to touch. The worker reads it when it opens the app.
- **Who may open it:** worker names, or every worker with the tool.

**Workers never see the credentials.** The username, password, authenticator secret and endpoint key are kept sealed with the server's tool secrets and never shown again; the page shows only whether each is set. The server signs in, and the worker gets ordinary browsing (open pages, click, type, take screenshots, check text). The browser tools that could read a session back out, such as cookies, local storage, running code in the page and a request's headers, are kept for the server. Anything that looks like a password in what the browser reports is replaced with `[hidden]`.

**Sessions that run out are signed in again.** Every time a worker opens an app it signs in fresh. When a page later lands on the sign-in page (the **signed-out page**, which defaults to the login page), the server signs in again and reopens the page, up to three times per open, then tells the worker the account isn't staying signed in.

Screenshots a worker takes are kept with the run (on its page under Files) in the server's tool folder, `/data/tool-home/run-evidence/<run>/`, and the worker is given that path, so a ticket tool such as `mcp-atlassian` can attach them; it only uploads files from its own folder. Workers can't open or change them there.

**Test video.** A worker can record what it tests for people to watch: `start_video` before the first step (named for the ticket, `BILL-123-checkout`), `browser_video_chapter` to title each part, `stop_video` at the end.

- **What's kept:** a `.webm` at 1280×720 and 15 fps, a few MB a minute, in the same folder as screenshots and played on the run's page. The worker is given its path to attach to a ticket. One over 150 MB isn't kept.
- **Signing in is never recorded.** With a login page, recording stops before the server signs in and carries on afterwards as a next part (`BILL-123-checkout-part2.webm`). A run that ends with a video still recording keeps what was recorded.
- **A pointer** moves to each click, so the video is easy to follow, unless the worker turns it off.
- **It needs Playwright's ffmpeg,** which `playwright install chromium` brings with the browser. Without it, `start_video` says this server can't record video, and the worker takes screenshots instead.

**API calls** (optional, under **More**). With these set, a worker can call the app's API as the test account, through the tool's `api_request`:

- **API paths start with:** the prefix every call must use, such as `/api/`. Calls go only to the open environment, under that prefix.
- **Session in local storage:** the key the app keeps its sign-in under.
- **Headers from the session:** one per line, such as `Authorization: Bearer {token}`. `{token}` is a field of the stored JSON; `{*}` is the whole stored value.

The call runs inside the signed-in page, so the worker never sees the token, and session values are hidden in what comes back. A worker can send GET, POST, PUT, PATCH and DELETE. That means it can change and delete data as the test account, so give the account only the access a test needs. Leave the fields empty to turn API calls off.

Every call is logged to `test-systems-calls.jsonl`, beside `test-systems.json` in the org folder (`/data/org/` in the image): the time, worker, run, app, environment, method, path, and the status or error. Bodies and headers are never logged. Past 5 MB the log keeps its newest half.

**Test** opens the app as a worker would, on the environment you type, and says whether it got in. Use a test account with the least access it needs, on non-production environments only. The Docker image comes with the Chromium this uses (leave it out with `--build-arg INSTALL_BROWSER=0`, about 400 MB); the first use fetches Playwright MCP from the npm registry. Running the server outside the image, install the browser once with `npx playwright install --with-deps chromium`.

## Setup → Secrets

Every secret the server uses, with why it's needed and how to get one. Values go in and are never shown again; changes apply at once and are recorded by name in the decision log. Where they're kept depends on `OVERCLI_SECRETS`:

| Setting | Kept in | Notes |
|---|---|---|
| unset | an encrypted file on the data volume | Key from `OVERCLI_SECRETS_KEY`, the Mac login keychain, or a key file beside it (warned about) |
| `aws:overcli/acme/` | AWS Secrets Manager | Through the instance or task role; see [the policy](../aws.md#secrets-policy) |
| `gcp:<project>/overcli-` | GCP Secret Manager | Through the service account |

- **The environment wins.** A secret set in the server's environment (`deploy/.env` or the task definition) shows as "set by the environment" and is changed there.
- **Read-only mode:** with `OVERCLI_SECRETS_READONLY=1`, for secrets managed in Terraform, the page lists them and changes nothing. The server re-reads them every five minutes either way.
- **Workers' AWS roles:** `OVERGO_AWSWORKER_ROLE` is the IAM role ARN workers use for AWS; until it's set, they have none. Add `OVERGO_AWSWORKER_ROLE_<NAME>` (`_QA`, `_DEVOPS`) for other roles, and pick one per worker on its **Setup** tab, under **Where it works** → **Cloud role**. `OVERGO_AWSWORKER_ROLE_CHECKS` is also what repos' setup and trials run with (see [Setup and checks](#setup-and-checks)). Only an admin changes a worker's role, and it applies on its next AWS call. Each role must trust the server's role, and the server's role must be allowed to assume it. See [Workers' AWS roles](../aws.md#workers-aws-roles).

## Setup → Toolchains

Build tools for workers and repo tests, without rebuilding the image. The server downloads each one for its own OS and CPU into `toolchains/` on the data volume, checks it against the publisher's checksum, runs it once to show its version, and keeps it across restarts and upgrades. A restart during a download marks it failed; install it again.

| Kit | From | Versions | Also sets |
|---|---|---|---|
| Java | Amazon Corretto | 8, 11, 17, 21, 25 | `JAVA_HOME` |
| Node.js | nodejs.org (latest of each major) | 12, and 18 to 26 | |
| Python | python-build-standalone, through `uv` (in the image) | 3.9 to 3.14 | |
| Go | go.dev | 1.22 to 1.26 | `GOROOT` |
| Gradle | services.gradle.org (latest final release of each major) | 7, 8, 9 | `GRADLE_HOME` |
| Custom | any `.tar.gz` or `.tar.xz` you give | | the variables you name |

**Which version a run gets**, per kit, from the next run on:

1. the repo's pick under *Versions each repo uses*;
2. else what the repo asks for itself, if that version is installed:
   - a version file first: `.tool-versions`, `.nvmrc` or `.node-version` (`lts/iron` counts as 20), `.python-version`, `.sdkmanrc` or `.java-version`, or the `go` line in `go.mod`;
   - else its build file or manifest: `engines.node` in `package.json`; `JavaLanguageVersion.of(17)`, or `sourceCompatibility`/`targetCompatibility`, in `build.gradle` or `build.gradle.kts`; `maven.compiler.release`, `java.version`, `maven.compiler.source` or `release` in `pom.xml`; `requires-python` in `pyproject.toml`;
   - a range there (`">=18"`, `"^20.11"`, `"18.x || 20.x"`, `">=3.9,<4"`) is met by any installed version it allows, not only the one it names: with Node 22 installed, `">=18"` gets 22. A version file is always a pin;
3. else the kit's **default** (the first one installed, until you make another the default).

Every worker's shell, every repo's setup and checks, and every repo's test command get that version's `bin` first on `PATH`. A repo whose files already say `java=8.0.422-amzn` or `20` needs no setting at all once that version is installed.

**Gradle** is needed only by a repo with a Gradle build and no `gradlew`: the wrapper fetches its own Gradle and needs only Java. The kit runs on the installed Java, so install a Java first. It unpacks a zip, so a server outside the image needs `unzip`.

**Gaps** are listed per repo, here and on [Repos](#setup--repos): a kit a repo needs (from its files, such as `package.json`, `pom.xml`, a Gradle build, `pyproject.toml` or `go.mod`) with none installed, or a version it asks for that isn't installed. A version the catalog doesn't offer says so; anything else names the version to install.

**Custom kits** are for anything the catalog doesn't carry (Terraform, a Maven, another runtime). Give a name, an https address of the archive built for the server's OS and CPU (the section shows which), the folder inside it to put on `PATH` (`bin` by default, counted from the archive's one top folder if it has one), and any variables, with `{home}` for where it unpacks. Give its **sha256** when the publisher lists one: a download that doesn't match is never installed. A custom kit can't set `PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS` or `OVERCLI_*`. It runs on the server like any other tool workers have, so it's admin-only and recorded in the decision log with its address.

**Remove** deletes it from the volume. A version a repo is set to can't be removed until that repo picks another.

Baked-in toolchains (`--build-arg JDKS=…` or `EXTRA_APT_PACKAGES`, see the [deploy README](../README.md)) still work; whatever is installed here comes first on `PATH`.

## Starter roles

Ready-made roles, so a new org can hire without writing a job first. Each is written for any org: what's particular to yours (your apps, your tracker, your house style) goes in Setup, in the repo's own notes, or in a line added at hire.

- **Developer:** takes a ticket, changes the code, runs the tests and opens a pull request, then fixes CI failures on it. Needs a repo on Setup → Repos & workspaces.
- **QA:** opens a ticket's feature environment signed in, through the `test-systems` tool, walks the journeys the ticket affects and reports each problem with steps and screenshots. Needs an app on Setup → Apps to test.
- **Analyst:** answers questions from your databases through the `overdb` tool, read-only, and shows the query behind every number. Needs a database on Setup → Databases.
- **PR Fixer:** keeps the team's open pull requests mergeable: fixes red builds, resolves conflicts and, for the people you choose, small review comments, each on the pull request's own branch. The server watches the pull requests and hands it the ones that need it (see [The team's pull requests](managers.md#the-teams-pull-requests)). Hiring from it switches on **Team pull requests** for the new worker. Needs a repo or workspace on Setup → Repos & workspaces, and your git host's tool (Bitbucket or GitHub) on Setup → Tools.
- **Test Automation:** turns tickets that are ready for automation into end-to-end tests in the test repo's own framework and style, one pull request per ticket saying which acceptance criteria each test covers. Needs a test repo on Setup → Repos & workspaces, and an app on Setup → Apps to test.

A catalog role can also say its hires work on the team's open pull requests (`teamPullRequests` in `org.json`, set on the PR Fixer). Only an admin adds a role, so only an admin grants that.

They appear on the Hire page until they're in the catalog. **Add to the catalog** (admins) makes one the org's own role, and **Setup → Role catalog** lists them under **Starter roles**, where **Add** does the same and shows the role to change. From then on it's an ordinary catalog role: edit its job, tools and budget like any other, and hires from it follow the same allowances and approvals.

### A worker's role

A worker hired from a catalog role keeps it, and any worker can be given one on its **Setup** tab under **Where it works** → **Role**. The role's tools come with it in every run, including the one-off work it plans when someone asks it something, so no flow step has to list them. On its page, its manager can turn one of them off for that worker, or narrow one under **Tools** like any tool.

Trust still decides when they're used. A call that only reads always goes through. Anything else goes through in a run a person approved (on probation, every run waits for its manager's approval first), in any run when its manager turns on **Always allow its role's tools**, and always for an autonomous worker. Otherwise the call is refused and the worker says what it was about to do. Changing a role's tools in the catalog changes them for every worker with that role; each keeps its own job.

With its role's tools cleared for a run (a person approved it, **Always allow its role's tools** is on, or it's autonomous), a step whose only way outside is its role's tools starts without asking: one that comments on a ticket through the role's Jira tool, say. A step that also lists the shell, or a tool outside its role, still asks, as does a shipping step.

Each step of a worker's run is told which tools its role gives it, and what the common ones are for, so a flow written before the role (or before a tool existed) still uses them.

### Workers telling people

Every worker run has the server's own **overgo** tool, with one call, **notify**: a short Slack message to the worker's manager, a person by name or Slack member ID, or a channel by its ID (the bot must be in it). The server sends it, as the worker; the bot's token never reaches the worker. It's an outside action, so it follows the same rule as role tools: allowed in a run a person approved, in any run with **Always allow its role's tools**, and always for an autonomous worker. At most five messages a run, and each one is written to the decision log. It needs the tool gateway, which the Docker image turns on.

## Setup → Handbook

What every worker should know about your org, written once. Every worker reads it after its own job, before every run and every answer.

- **What to put in it:** what your products are called, where work is tracked, who owns what, how you like things written. For example: "Work is tracked in WEB (the site) and API (the platform). Billing questions go to Ada's team."
- **Keep it short.** It's read on every run, so it costs a little each time. The limit is 12,000 characters.
- **Who changes it:** admins. Everyone else can read it. **Save the handbook** applies from each worker's next run, and the change goes in the decision log.

It's kept in `org/handbook.md` on the data volume. A worker's own job still comes first: put what only one worker needs in its job, not here.

## Google Drive for everyone

People can save a team's files into their own Google Drive, as themselves. There are two steps, done by different people:

- **An admin, once:** register overgo with Google for the whole org. This connects nobody's Drive; it only lets overgo ask Google.
- **Each person, for themselves:** connects their own Google account from their menu (**Your connections**) and approves it on Google's own page. Their files then save into their Drive, in a folder called `overcli`.

> [!NOTE]
> Set the console address first (**Setup → General**, or `publicUrl` in `org.json`). The redirect address Google needs is built from it, and connecting only works from that address. `localhost` is fine for trying it on one machine.

### Turning it on

1. **Pick a Google Cloud project.** In console.cloud.google.com, choose or create one for overgo.
2. **Turn on the Google Drive API.** APIs & Services → Library → *Google Drive API* → Enable.
3. **Set up the consent screen.** APIs & Services → OAuth consent screen (or Google Auth Platform → Branding and Audience).
   - **Internal** if everyone uses your company's Google Workspace: only your accounts can connect, and Google needs no review.
   - **External** only for personal Gmail. While it's in *Testing*, add each person as a test user; their access lasts 7 days at a time.
   - App name *overgo*, your support email, and the scope `…/auth/drive.file`. Nothing broader.
4. **Create the OAuth client.** Credentials → Create credentials → OAuth client ID → *Web application*. Under **Authorized redirect URIs** add the console address followed by `/oauth/google/callback`. **Your connections** shows the exact address with a Copy button. Leave JavaScript origins empty.
5. **Give overgo the client.** On **Setup → Secrets**, add `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`. They apply at once.
6. **Check it.** **Your connections** now shows *Connect Google Drive*. Connect your own account first to try it.

### What overgo can reach

- Only files it creates, in each person's `overcli` folder (the `drive.file` permission). It can't list, open or change anything else in their Drive.
- Each person's Google access is stored on the server, encrypted, under a key kept in the secrets store. It never reaches workers, the console or a URL.
- A connection can only be started by a signed-in person, in their own browser, within ten minutes, so a forwarded Google link can't attach someone else's Drive to your account.
- Disconnecting revokes the access at Google. People can also remove *overgo* from their Google account's third-party access.

### If connecting fails

| What you see | Why |
|---|---|
| `redirect_uri_mismatch` on Google's page | The redirect address in step 4 doesn't exactly match the server's, including `http`/`https` and the port. |
| "Access blocked" or "app not verified" | The consent screen is External and the person isn't a test user, or it should be Internal. |
| "Came back to a different browser or address" | The connection was started from an address other than the console address. |
| "Didn't give lasting access" | The person connected before. They remove *overgo* from their Google account's third-party access, then connect again. |

## Setup → Rules, spending and sign-in

The org's rules, kept in `org.json` on the volume (or set by Claude with `set_org_rules`). Every change is checked and logged. They're spread across Setup's pages: the org's name, address and time zone on **General**; teams on **Groups**; who may hire, approvals, visibility and web pages on **Hiring**; roles on **Role catalog**; the org budget on **Spending**; what workers may do on **Permissions**; credentials kept out of answers, and tools that may return customer data, on **Data protection**; which model each tier means, the model limit, and Bedrock and Vertex model ids on **Models**; how long records are kept on **Records**; company sign-in on **Sign-in**.

- **Who may hire:** anyone in your Slack workspace, or a list of people.
- **Allowances:** what one person's workers may cost a month before a hire needs an approver; per-person overrides; who the approvers are.
- **Org budget:** what all workers together may cost a month. At the cap, scheduled runs stop until the month turns. Warnings go out at `alertAtPercent` (80% by default).
- **Tools any hire may have without approval:** tick them from the installed tools. Managers give these to their workers at once; any other tool, they ask an admin for (see [Tool requests](#tool-requests)).
- **Roles:** the catalog on the Hire page. Each role is a job, its cleared tools, and a budget.
- **Visibility:** whether "everyone may ask it" needs an admin.
- **Opening web pages:** how workers open pages. Searching the web never asks. See [Security model](security.md#reading-the-web).
  - **Safe fetches** (the default): a worker opens a page only when the address came from the request, a search result, or a page it already read. An address it wrote itself is refused, and it's told to search for it first.
  - **Ask before a step that opens pages:** the manager approves first.
  - **Any page, without asking.**
- **Your own sites (always open):** sites workers may always open, such as `acme.atlassian.net, wiki.acme.com`. Subdomains count. List a private address here if workers should read it.
- **Company sign-in:** OpenID Connect (Okta, Entra ID, Google Workspace). Enter the issuer and client ID here; a confidential client's secret goes on Setup → Secrets as `OVERCLI_SSO_CLIENT_SECRET`. "Everyone signs in this way" turns invite links into role grants.

## Setup → Capacity

Whether this server is the right size, and how much it may do at once.

**The verdict.** Once a minute the server notes how many answers and code runs are going and waiting, and how busy the machine is (CPU and memory, against the container's own limits where it has them). From the last week of busy hours it says one of:

- **About right:** work rarely waited, and the machine had room.
- **Work is waiting:** answers waited for a place more than 5% of the busy time, or code runs more than 20% of it, while the machine had room. Raise the limits a little at a time.
- **Needs a bigger box:** the machine itself was nearly full (CPU over 85%, or memory over 90%) in more than a tenth of the busy hours. Raising the limits would only slow everything down.
- **Could use less:** all week nothing came within a third of the limits, and the machine stayed under 50% CPU and 60% memory. About half the machine would do.
- **Learning:** under two days recorded yet, or under two days since the machine was resized or judging started afresh.

**After a resize.** CPU and memory are measured as a share of what the machine has, so a week on the old size says nothing about the new one. The server notes the machine's size (CPUs and memory, the container's limits where it has them) every hour. When it changes, only the hours since count: the page says "Resized: learning how the new size does", and what the old size's verdict was, until it has a couple of days on the new one. A bigger or smaller machine both work this way.

**Judge from now on** does the same by hand, for a change the size doesn't show (or a resize from before sizes were noted). Only what happens after it counts; the chart keeps every day. The decision log records who pressed it and when.

Below it, each of the last seven days' busiest moment, against the limits then. Readiness shows the same verdict, and asks for attention when the server needs more or work is waiting. The record is kept a fortnight in `org/capacity.json`.

**The limits.** How many questions and runs every worker together may have going at once. Each worker's own limits (Slack conversations at once, a shift's items) still apply under these.

- **Answers at once:** a worker answering someone in Slack, the console or Claude. These mostly wait on the model, so memory limits them. Left blank: two per GB after the first 2 GB, between 4 and 64.
- **Code runs at once:** work in a checkout of its own, which builds and tests. CPUs limit it. Left blank: one per CPU.
- **Light runs at once:** a worker's runs with no checkout: reviews, research, ticket updates, replies on a pull request. Each is short, but a burst of pull requests starts one apiece. Left blank: one per two CPUs, at least 2.

Work over a limit waits its turn, oldest first; nothing fails. For code runs that holds however the work was started: a shift, an ask, a team's piece, a schedule, a run resumed after an approval, one re-run from a step or carried on after a restart, a follow-up to a finished run in its checkout, a CI fix, and **Try checks** on a repo. It waits before anything is checked out. Work already begun goes before new work. A run that stops for a person gives its place up and gets back in line when it goes on; its thread says it is in line.

What is queued survives a restart: the server starts it again in order, after the runs the restart cut short. Anything queued for more than a day is cancelled instead.

A change applies within seconds, no restart, and is written to the decision log. Where the server's operator set `OVERCLI_ANSWERS_AT_ONCE`, `OVERCLI_CODE_RUNS_AT_ONCE` or `OVERCLI_LIGHT_RUNS_AT_ONCE`, that wins, and the page shows the value it set. The [metrics](../README.md#metrics) carry the same numbers for your own dashboards.

### Run checkouts

A run that changes code works in a checkout of its own, under `~/.overcli/worktrees/<repo>/` (`/data/home/.overcli/worktrees` in the image). A run in a workspace checks out each of its repos, or only the pull request's when it fixes one that is open, so the server removes them as it goes. The sweep runs a minute after start and then every 10 minutes.

- **A finished run's checkout** goes 2 hours after the run ends when it changed nothing, and after 2 days when its changes were pushed. One with work that isn't pushed is kept, however old.
- **One someone kept working in** after its run ended is kept until it has sat untouched for 2 days. Touched means a file in it changed, or HEAD moved (a commit, a checkout, a reset). A `git status`, or `git gc` rewriting the reflog, doesn't count.
- **A checkout no run knows any more** (its run was deleted or pruned, or a restart left it behind) is removed once `git status` shows nothing, every commit in it is on a remote, and nothing in it changed for 2 days. Files git ignores, such as `node_modules`, build output or an ignored `.env`, don't count as work and go with it. Its local branch is deleted too, unless it's `main`, `master`, `develop`, `development`, `trunk` or `release`. One kept for its work is looked at again after 6 hours; at most 150 are looked at in each pass.

Don't keep anything by hand under that folder. **Readiness** shows how many run checkouts are on disk, and turns red when one has kept work that was never pushed for more than 3 days: push it or delete the run.

## Setup → Tuning

What goes wrong across the org's workers, that no one worker's [Performance](#tune-a-worker) tab can see or fix. It counts the last 30 days of every worker's runs, leaving out test runs, with no model in the loop: the same answer every time. Admins only.

- **Give a tool:** a worker's runs were refused a tool it doesn't have. **Apply** gives it.
- **Let any manager give a tool:** workers of 2 or more managers were refused the same tool, so each manager would have to ask an admin. **Apply** adds it to the tools any manager may give.
- **Let it use its tools on its own:** a worker has the tool, but runs it started on its own were refused it. **Apply** turns on **Always allow its role's tools** for it.
- **Always allow a step:** a step stopped for an OK before an outside action in 3 or more runs, and was approved in at least 80% of them. **Apply** lets it run without asking.

Each suggestion says which workers and how many runs. It's about the org as it is now, so it goes by itself once its fix is in; there is nothing to dismiss. Applying one is recorded in the decision log.

## Setup → Permissions

What workers may do on the server without asking. Pick one level:

- **Read only:** read files and the web, and use tools only to look things up.
- **Standard:** also edit and write files. Shell commands only to read their own files and saved tool results.
- **Shell for listed commands:** also run the commands you list, one per line, by how they start (`npm test`, `jq`). Any other command is refused.
- **Everything:** any tool and any command, without asking.

**More tools by name** adds single tools at any level, such as one connector's write (`mcp__acme-tracker__create_issue`). A tool added here is used without asking, whatever the worker's trust level, so add one only when workers should act with it on their own.

The server caps the level with `--max-access` (the compose file uses `shell`); levels above it are greyed out. Until you save a level, workers get what the server was started with (`--allow-tool`), and the page shows which level that comes to. Repo grants (git and each repo's test command) are added on top while a repo is connected. Changes apply within a few seconds.

**Refused in the last week** lists each worker's refused tools, how often, and an example. Raise the level when a worker keeps running into the same one. The counts start again when the server restarts.

The level and the trust level are separate: trust decides how much work a worker starts without a manager's OK; the level decides which tools any worker may use at all.

## Setup → Data protection

What workers may repeat to people, and what they may keep.

- **Secrets in answers:** on by default. Credentials are replaced with `[REDACTED]` in everything workers say to people: Slack, the console, MCP, attached text files and notifications. See [Security model](security.md#secrets).
- **Tools that may return customer data** (`sensitiveTools` in `org.json`): tick the tools whose output may hold customer data, such as a log reader, a support inbox or a CRM. A worker that has one of them makes it *ephemeral*, whether the tool is its own, its role's or shared with every worker. An ephemeral worker keeps no content after its conversation ends, but the record of what it did stays. Once the conversation has been quiet for 2 hours, or 24 hours after it began, its session transcripts, runs, work log, journal, files and answered asks are deleted. Before each run goes, the decision log gets that run's action record: its id, when it ran, how it ended, its cost, and each tool it called with a count (`acme_logs.search ×3`), never what a tool was given or returned. A line then says what was purged, with counts. Decision-log entries about such a worker (approvals, answers, a stop) name its runs by id rather than by title, and leave out note text, so they line up with the action records and repeat no customer data. All of it is kept like the rest of the log, for as long as **Records** says. Emails, card numbers and phone numbers are removed from what it posts, even with secret redaction off. It never files deliverables into a project, where a checkpoint would commit them. A tool shared with every worker makes every worker ephemeral, and the page warns you when you tick one.

## Setup → Models

### Which model does what

Every model turn on the server has a speed tier. Slack routing, quick answers, workers' planning turns and pull request descriptions are **Fast**; mid-weight steps and reviewing a worker's work are **Standard**; planning, and the reviews that judge it, are **Thinking**; **Frontier** runs only where a step names it. Pick the model each tier means here (`tierModels` in `org.json`), in two rows:

- **Workers that write code.** Also every run no worker started, such as a person running a flow from the library.
- **Everyone else.** Workers that only read: research, answers, digests, triage.

A worker's **Writes code** setting decides which row it takes. Only an admin can change it: a worker that writes code also skips the model ceiling, so managers see it disabled, and a manager's change through the API is refused. Each tier lists only the models this server can run, from any provider signed in on it.

- **A tier set here wins.** Every flow step, critic and worker turn at that tier runs on its model, whatever model the flow names. Each run that moves says what it changed in its log.
- **Auto** leaves each step on the model its flow names.

Per-provider tier models set before this page had rows (`modelDefaults`) still apply to that provider under Auto. The page lists them, with a box to clear them.

Start with Auto. Set a tier only once you know which model you want for it, such as Fast on a cheaper model after routing and pull request descriptions have run well on it for a while.

### Most expensive model for workers that don't write code

A research, digest or triage worker's planning and review steps otherwise run on the Thinking model, which is where most of what it costs goes. Set a model limit (`workerModelCeiling`) and every step and turn above it runs at the ceiling instead: same flow, same provider, cheaper model. The page says how many workers it would move down before you save.

- Workers that write code are never held: planning a code change is where the Thinking model earns its price.
- An admin can exempt one worker: **Can use any model**, on the worker's **Where it works** page.
- Each run it lowers says what it changed in the server log.

### Model ids

On Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`) or Vertex (`CLAUDE_CODE_USE_VERTEX=1`), the id each model goes by there. The page says which provider the server uses and lists every Claude model overcli offers, each with its default in grey: on Bedrock `anthropic.<id>`, on Vertex the id as it is.

- **Every model not set below:** one pattern for all of them, with `{id}` standing for the model's id. Most Bedrock accounts call models through an inference profile: `us.anthropic.{id}` (or `eu.`, `apac.`, `global.`).
- **A row per model:** set one when its id differs, such as an application inference profile's ARN.
- **Other models:** ids overcli doesn't list yet, one per line as `overcli id = provider id`.
- **Reset to defaults** clears them all.

Copy the ids from the Bedrock or Vertex console. The aliases Claude Code resolves itself (`opus`, `sonnet`, `haiku`) are left alone, so the server's `ANTHROPIC_DEFAULT_*_MODEL` settings still apply to them.

## People

- **Who's listed:** anyone let in, anyone who manages a worker, and anyone who has asked a worker or team, including people who only use Slack. Each shows what they've asked and of whom, and you can set their role and allowance there.
- **Invite:** pick someone from Slack. They get a one-time link by DM, or you copy it.
- **Join requests:** `/overgo join` in Slack lands here for you to let in, or lets people straight in with `openJoin`. `/overcli join` still works for Slack apps installed before the rename.
- **Roles:** member, hirer, approver, admin.
- **Offboard:** hand all of someone's workers to another manager and sign them out everywhere, in one step.
- **Keys:** each person's sign-ins (browsers, the desktop app, Claude) are listed and can be signed out one by one.

## Activity

The decision log: hires, approvals, rule changes, secrets set (by name), repos connected, trust changes. It's searchable and exports to CSV. Retention follows the org's rules. The log says what was decided; [Setup → History](#setup--history) shows what each change did to the org, line by line, and keeps the org as it was.

## The Monday digest

Every Monday at 9am in the org's time zone, overgo DMs a short week in review:

- **To each manager:** for each of their workers, what it finished, what failed, how many times it was asked, what it cost, and how people rated it. Then how much is waiting on them.
- **To admins,** as well: the org's totals, the cost per finished item, tools that are failing, and tool requests waiting.

`/overgo digest` sends this week's so far, any time. Someone with nothing to report gets nothing.

## Day to day

- **Back up the data volume.** It's everything: workers, journals, the Library, sign-ins, rules, encrypted secrets.
- **Run one server per Slack app.** A second one on the same tokens takes replies meant for the first.
- **Watch it from your monitoring.** Set `OVERCLI_METRICS=0.0.0.0:9464` and a Prometheus (or an OpenTelemetry collector) inside the network can scrape `/metrics`: runs going and what they're waiting on, approvals left waiting, spend against budgets, queues and failing tools. See [Metrics](../README.md#metrics) in the operator guide.
- **Upgrade** by running the new image on the same volume: set `OVERCLI_VERSION` in `deploy/.env` (a minor version like `0.23` takes fixes as they come), then `docker compose pull && docker compose up -d`. **Setup → Readiness** says what version runs and when a newer one is out. Everything lives on the volume, so nothing is lost:
  - runs cut short carry on by themselves;
  - a question a worker was still answering is asked again;
  - Slack's team cards catch up.

  If the release notes say the Slack manifest changed, update the app from the new manifest and reinstall it.
- **Slack apps made before the Slack Connect check** need four more scopes: `channels:read`, `groups:read`, `im:read` and `mpim:read`. Add them on the app's **OAuth & Permissions** page (or update it from the new manifest), then reinstall the app. They let the server tell a channel shared with another company. Without them it can't, so workers may post in shared channels even when the org's rules say not to (`externalSlackChannels`), and the server log says so once.
- **Logs** go to stdout: startup, Slack, the secrets store, the control plane.

The [operator's guide](../README.md) covers the container itself.

## Tune a worker

Each worker has a **Performance** tab, for its manager or an admin. The number on it is how many answers were marked not useful since its last review. A thumbs-down on an answer asks what was wrong, and that shows here.

**How it's doing** is counted from its runs, with no model turn. It says whether it's getting better, comparing the runs either side of its last change, or recent runs with earlier ones. It needs three runs each side. Each run shows as a bar of time working and time waiting between steps. Long waits usually mean a step is stopping for approval. *Ran clean* means a run finished, no tool was refused and nobody marked it not useful. It doesn't check that the answer was right: ratings do that.

**Review its work** reads its last 10 runs and 12 answers and suggests what to change. Say what's wrong in the box first if you've seen something: that comes first. Each suggestion names the runs that show it, and what it would change: the job, a flow's steps, its notes, an app's guide or a tool. Job, steps and notes open with the change written in, and nothing is saved until you read it and save. Suggestions waiting also show on the **Job** tab, above its instructions. A review is one model turn, only when someone asks for one, and it's kept.

**Watch for trouble.** Every 30 minutes overgo checks each worker's runs since its last review. Runs from before it first started watching don't count, so turning it on doesn't set it off on old history. If 3 runs had tools refused, 2 failed, 3 spent most of their time waiting, or 2 pieces of work were marked not useful, it runs a review, tries the first fix to its steps on a past job as a test run, and tells its manager in Slack. That's at most once a week for a worker, and it spends that worker's budget. It only proposes: nothing changes until a person applies it. It also tells the manager if an applied change looks to have made things worse, and **Undo** on that suggestion puts it back. Turn it off for the org under **Setup → Hiring**, or per worker on its Performance tab. Turning it back on for the org starts counting afresh.

**Look back over its conversations.** A worker learns when someone tells it to remember something. Looking back is how it learns from the conversations where nobody did.

- **When:** the same sweep as the watch for trouble, once a week for each worker, starting a week after the watch began.
- **What is read:** its conversations since the last look in which someone came back to it at least once, the newest eight. That is where it gets corrected. One-off questions, triggers and pull request work are not read. A week with no such conversation is skipped and costs nothing.
- **What it looks for:** a name or fact it was corrected on, something explained to it twice, something it had to ask that it will need again, and how a person wanted the answer.
- **What comes out:** at most three lines, each one sentence. Never one with a link or a command in it, and never one it already has.
- **Nothing is kept by itself.** Each line goes to its manager in Slack with **Keep it** and **Don't keep it**, and waits on the worker's Performance tab under **What it could remember**, where its manager or any admin can answer. Kept, it is a note the worker reads before every answer, shift and run. At most ten wait for a worker at once; more are dropped until some are answered.
- **Look back now**, on that tab, reads the last month at once.
- **Cost:** one model turn for each worker looked at, on the server's helper budget, one worker a sweep.
- **Switches:** its own, per worker, on that card, separate from the watch for trouble. Turning the watch off for the org (Setup → Hiring) turns both off.

A correction from someone who can't approve the worker's work is held the same way, at the moment it is made: see [What it remembers](managers.md#what-it-remembers).

**Try a change before keeping it.** A change to a flow's steps can be tried on a past job, and the results are shown beside that job's. A test run only reads, and uses the app under test. A call that would update a ticket or message someone is refused and shown to you, and a server-opened pull request step is left out. It uses budget like any run. The app under test is not protected: a test can change data there, as the real run could, so point **Apps to test** at test environments. A flow with steps on anything but Claude can't be test-run, because only Claude's calls can be held back.
