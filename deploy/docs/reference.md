# Reference

## Environment variables

Set these in `deploy/.env`, the task definition, or the shell. Secrets can also be set on **Setup → Secrets** instead; a value in the environment wins.

### The server

| Variable | Meaning |
|---|---|
| `OVERCLI_HOME` | The data directory (`/data` in the image). Default `~/.overcli`. |
| `OVERCLI_CONTROL` | Where the console and MCP listen, e.g. `0.0.0.0:7420`. Same as `--control`. |
| `OVERCLI_METRICS` | Serve Prometheus metrics at `/metrics` here, e.g. `0.0.0.0:9464`. Off when unset. Same as `--metrics`. See *Metrics* in `deploy/README.md`. |
| `OVERCLI_METRICS_TOKEN` | When set, `/metrics` requires `Authorization: Bearer <this>`. |
| `OVERCLI_TRUST_PROXY` | `1` behind a load balancer or proxy that sets `X-Forwarded-*`. |
| `OVERCLI_PUBLISHED_ON_LOOPBACK` | `1` when the port is published on the host's loopback only, so a browser on that host counts as local and may send passwords over http. The compose file sets it; remove it if you open the port. |
| `OVERCLI_ORG_HISTORY` | `off` stops the server keeping the org's history (Setup → History). On when unset. |
| `TZ` | Time zone for schedules. Unset: the org's `timezone` from `org.json`. |

### The model

| Variable | Meaning |
|---|---|
| `ANTHROPIC_API_KEY` | The Anthropic API. |
| `CLAUDE_CODE_USE_BEDROCK`, `AWS_REGION` | Bedrock, through the server's AWS role. Workers reach it through a signing gateway in the server, never the role itself, so the server's role needs Bedrock access, not the workers' roles. The gateway starts wherever `AWS_REGION` (or `AWS_DEFAULT_REGION`) is set and forwards model calls only: Claude's when `CLAUDE_CODE_USE_BEDROCK=1`, and Codex's on Amazon Ergo. `AWS_REGION` is required: the server won't start on Bedrock without it. |
| `AWS_BEARER_TOKEN_BEDROCK` | A Bedrock API key, for a server without an AWS role. With it set, workers' `claude` calls Bedrock with the key directly, and Codex's Ergo calls go through the gateway carrying the key. Either way it stays in workers' environment, and they can read it. |
| `OVERCLI_ERGO_PROFILE` | The inference profile Amazon Ergo is called through: `global` (the default, and cheaper) or `us` to keep calls in US Regions. An id set on Setup → Models wins. |
| `CLAUDE_CODE_USE_VERTEX`, `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID` | Vertex AI, through the service account. |
| `OPENAI_API_KEY` | Codex, if the image was built with `INSTALL_CODEX=1`. Not needed for Ergo, which runs on Bedrock. |
| `OVERCLI_CODEX_GATE` | `off` stops checking Codex calls one by one, and Codex keeps its own sandbox, which can't start in a container: it then runs no shell command. Unset: on in the server image. See [Codex in the server image](codex-shell.md). |

### Secrets

| Variable | Meaning |
|---|---|
| `OVERCLI_SECRETS` | Where secrets live: unset (an encrypted file), `aws:<prefix>`, or `gcp:<project>[/<prefix>]`. |
| `OVERCLI_SECRETS_KEY` | The encrypted file's key. Keep it apart from the volume. |
| `OVERCLI_SECRETS_READONLY` | `1` when secrets are managed elsewhere (Terraform). |

The store also holds two secrets of the server's own, which are not on Setup → Secrets and are never set in the environment: the key people's connected accounts are sealed with, and `OVERCLI_HISTORY_BACKUP_LOGIN`, the sign-in for where the org's history is backed up (set on Setup → History; see [Backup](admins.md#backup)).

### Workers' AWS access

| Variable | Meaning |
|---|---|
| `OVERGO_AWSWORKER_ROLE` | The IAM role ARN every worker uses for AWS, its shell and its tools. Unset: workers have no AWS access. Never the role the server runs as. Set it here or on Setup → Secrets. See [Workers' AWS access](security.md#workers-aws-access). |
| `OVERGO_AWSWORKER_ROLE_<NAME>` | More roles, such as `_QA` or `_DEVOPS`, for workers set to `<NAME>` on their Setup tab (Where it works → Cloud role). |
| `OVERCLI_WORKER_CLOUD` | `host` gives workers the server's own AWS role, as before worker roles. Unsafe outside a laptop trial; the server warns at every start. |

### Slack and sign-in

| Variable | Meaning |
|---|---|
| `OVERCLI_SLACK_ENABLED` | `1` to connect to Slack. |
| `OVERCLI_SLACK_BOT_TOKEN` | xoxb-… (or set it on Setup → Secrets). |
| `OVERCLI_SLACK_APP_TOKEN` | xapp-…, with `connections:write` (or set it on Setup → Secrets). |
| `OVERCLI_SSO_CLIENT_SECRET` | A confidential OIDC client's secret. |

### Git hosts

| Variable | Meaning |
|---|---|
| `GH_TOKEN` | GitHub. |
| `BITBUCKET_TOKEN`, `BITBUCKET_USER` | Bitbucket Cloud. The user defaults to `x-token-auth`, as access tokens use. |
| `GIT_TOKEN`, `GIT_USER` | Any other host over https. The user defaults to `oauth2`. |
| `LINEAR_API_KEY` | Lets the server read and answer comments on Linear issues its workers worked on. Jira uses the Jira tool's own `JIRA_URL`, `JIRA_USERNAME` and `JIRA_API_TOKEN`, and GitHub issues use `GH_TOKEN`. |
| `OVERCLI_ALLOW_LOCAL_REPOS` | `1` to connect `file://` repos on the server's own disk. For trying Repos on a laptop; leave it off on a real server. |

### Publishing from a laptop

| Variable | Meaning |
|---|---|
| `OVERCLI_ORG_URL`, `OVERCLI_ORG_TOKEN` | Where `overcli workers push` and `overcli teams push` publish, and as whom. |

## `org.json`

The org's identity and rules, on the data volume. Write it with `overcli org init`, then change it on **Setup** (General, Hiring, Spending and the other pages) (or by hand: changes apply without a restart). `deploy/org.example.json` has every field.

| Field | Meaning |
|---|---|
| `name`, `slackTeamId`, `timezone`, `publicUrl` | Who the org is, and the address people use |
| `admins`, `hirers`, `approvers` | Slack member IDs for each role (`hirers` may be `"*"`) |
| `openJoin` | Let anyone in the Slack workspace in with `/overgo join` |
| `budgetAllowanceUSD`, `allowances` | Per-person monthly allowance, and overrides |
| `orgBudgetUSD`, `alertAtPercent` | The org's monthly cap, and when to warn |
| `allowedMcpServers` | Tools any manager may give their workers without an admin |
| `sharedMcpServers` | Tools every worker has, without anyone giving them |
| `roles` | The Hire page's catalog |
| `teams` | Groups of people, for "its team may ask it" |
| `orgVisibilityNeedsAdmin` | Whether "everyone may ask it" needs an admin |
| `webFetch` | How workers open web pages: `"safe"` (the default), `"ask"` or `"any"`. An older `webNeedsApproval: true` reads as `"ask"`, `false` as `"any"` |
| `ownDomains` | Sites workers may always open, such as `acme.atlassian.net` |
| `workerAccess` | What workers may do: `{ "level": "read" \| "standard" \| "shell" \| "everything", "commands": [...], "tools": [...] }`. Absent: what `--allow-tool` lists |
| `redactSecrets` | Replace credentials in what workers say to people. On unless `false` |
| `providerModels` | Model ids on Bedrock or Vertex, by overcli's id; `"*"` with `{id}` for the rest |
| `tierModels` | The model each tier runs on, in two rows: `code` (workers that write code, and runs no worker started) and `other`. `{ "code": { "thinking": { "backend": "codex", "model": "ergo-1.0" } } }`. A tier set here moves every step, critic and worker turn at it onto its model, whatever its flow names; one left out stays as its flow names it |
| `modelDefaults` | Older per-provider tier models: `{ "claude": { "fast": "claude-haiku-5-5" } }`. Still apply to that provider for a tier `tierModels` leaves on Auto. Applies over the machine's own Settings → Flows |
| `workerModelCeiling` | The highest tier a worker that doesn't write code may run: `"fast"`, `"standard"` or `"thinking"`. A step or turn above it runs at it instead. Absent: no limit. An admin can exempt one worker (Can use any model) |
| `serviceAccounts` | Tools whose keys an admin marked as a service account's |
| `sso` | Company sign-in: issuer, client ID, whether it's required |
| `people` | Email → Slack member ID, for company sign-in |

## CLI

| Command | Does |
|---|---|
| `overcli serve [--control ADDR] [--permissions P] [--allow-tool T] [--max-access L]` | Runs the server. `--max-access` (`read`, `standard`, `shell`, `everything`) is the most Setup → Permissions may allow; without it, what `--allow-tool` allows |
| `overcli org init --name N [--admin U…] [--slack-team T…] [--url URL] [--timezone Z]` | Writes `org.json` |
| `overcli org show` | Prints the org and its rules |
| `overcli tokens create --name N [--slack U…] [--admin]` | A token for a script; printed once |
| `overcli tokens list` / `revoke <id\|name>` | Lists or revokes tokens |
| `overcli projects add <dir> [--name N]` / `list` | Folders workers may work in |
| `overcli workers push <name\|file.yaml> --to URL [--token T]` | Publishes a worker from a laptop |
| `overcli teams push <name> --to URL [--token T]` | Publishes a team, members and all |

## MCP tools

Connect Claude Code, Claude Desktop or Codex to `<server>/mcp` with your key. What you can do depends on your role.

| Area | Tools |
|---|---|
| Asking | `ask_worker`, `check_question`, `list_workers`, `get_worker`, `org_chart`, `whoami` |
| What's waiting | `today`, `list_waiting`, `answer_question`, `decide_approval`, `list_proposals`, `decide_proposal` |
| Results | `library`, `list_work`, `rate_work` |
| Hiring | `list_roles`, `hire_role`, `draft_hire`, `confirm_hire`, `list_hires`, `cancel_hire`, `decide_hire`, `publish_worker` |
| Managing | `update_worker`, `set_worker_paused`, `set_worker_trust`, `set_worker_schedule`, `run_worker_now`, `rerun_run` (pick a stopped run up where it stopped), `retire_worker`, `worker_spend` (read only: what a worker's spend this month is made of, for its manager or an admin) |
| Triggers | `list_triggers`, `create_trigger`, `set_trigger_enabled` |
| Teams | `list_teams`, `list_team_tasks`, `brief_team`, `decide_team_task` |
| Code | `list_repos`, `connect_repo`, `create_workspace`, `let_worker_change_repo` (a repo or a workspace), `push_team_code` |
| Admin | `org_people`, `org_health`, `org_rules`, `set_org_rules`, `offboard_person`, `decision_log`, `list_tools`, `list_secrets` |

## Slack

| You type | Does |
|---|---|
| `@overgo <request>` or a DM | Whoever fits takes it; answers in the thread |
| `@<worker's name> <request>` in a channel the app is in | That worker takes it, without mentioning the app. Only for a worker you may ask, and only a request or a question: thanks, or talk about the worker, is left alone with no reply |
| `/worker`, `/worker <name> ask <text>`, `/worker waiting` | List, ask, what's waiting on you |
| `/worker list here` | Posts the workers anyone in the org can ask into the channel, for everyone in it to see. Paused workers and ones shared with only some people are left out |
| `/worker <name> edit` | A form to change its job, trust, schedule, budget, who can ask it |
| `/worker <name> learn` | Its onboarding: it goes through its tools, read only |
| `/worker <name> tools`, `/worker <name> tools add <tool>: why` | Its tools; give it one, or ask an admin for one |
| `/team <name>: <task>` | Give a team a task (it waits as Up next if the team is busy) |
| `/team new <what it's for>` | Make a team from your workers: a suggested crew comes by DM |
| `/hire <the job>` | Hire a worker |
| `/idea [process:] <the idea>` | Put an idea into a process, or see where yours are |
| `/worker <name> about`, `/team <name> about`, `/idea <name> about` | A card on what it is, who is in it and how to use it, shown only to you, with **Share in channel**. Asking `@overgo what is Launch Team?` shows it in the thread |
| `/overgo digest` | Your week with your workers so far (it also comes every Monday at 9) |
| `/overgo join` | Ask to be let in |

The app's scopes and events are in `src/main/slack/slack-app-manifest.yml`. Reinstall the app when the manifest changes.

## The data volume

| Path | Holds |
|---|---|
| `org.json` | The org's rules |
| `org/` | Sign-ins (hashed), invites, the decision log, ratings, asks, triggers, the Library's event deliverables, repos |
| `org/handbook.md` | The handbook every worker reads |
| `org/worker-versions.json` | Each worker's history, for Restore |
| `org-history/` | The org's history: a git repository with a commit for each change to its workers, teams, processes and setup. No secret is in it. See [Setup → History](admins.md#setup--history) |
| `org/look-back.json` | When each worker's conversations were last looked back over |
| `org/tool-requests.json`, `org/tool-health.json` | Tool requests, and tools that are failing |
| `secrets.enc` | Encrypted secrets (file store) |
| `workers/`, `flows/`, `teams/` | Workers, their flows, teams |
| `repos/` | Connected repos' clones |
| `home/` | The model CLI's config, including installed tools |
