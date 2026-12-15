<p align="center">
  <img src="build/icon.png" alt="Overcli" width="128" />
</p>

<h1 align="center">Overcli</h1>

<p align="center">
  <sub><code>over·CLI</code> — a GUI that sits <em>over</em> your CLIs. Yes, that's the name.</sub>
</p>

<p align="center">
  <strong>Five coding agents. One honest window.</strong><br />
  A cross-platform desktop app that wraps <code>claude</code>, <code>codex</code>, <code>gemini</code>, <code>ollama</code>, and <code>copilot</code> —
  conversations, diffs, git worktrees, and usage stats in the same place.
</p>

<p align="center">
  <a href="https://github.com/overcodelions/overcli/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/overcodelions/overcli/actions/workflows/ci.yml/badge.svg?branch=master" /></a>
  <a href="https://github.com/overcodelions/overcli/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/overcodelions/overcli/actions/workflows/codeql.yml/badge.svg?branch=master" /></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/overcodelions/overcli"><img alt="OpenSSF Scorecard" src="https://api.securityscorecards.dev/projects/github.com/overcodelions/overcli/badge" /></a>
  <img alt="status" src="https://img.shields.io/badge/status-beta-orange" />
  <a href="https://github.com/overcodelions/overcli/releases/latest"><img alt="version" src="https://img.shields.io/github/v/release/overcodelions/overcli?sort=semver" /></a>
  <img alt="platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-blue" />
  <img alt="electron" src="https://img.shields.io/badge/electron-45-47848F" />
  <img alt="license" src="https://img.shields.io/badge/license-Apache%202.0-green" />
</p>

<p align="center">
  <a href="https://overcli.app"><strong>overcli.app →</strong></a>
</p>

<p align="center">
  <a href="#why-overcli">Why Overcli</a> ·
  <a href="#a-quick-tour">Tour</a> ·
  <a href="#download">Download</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#overgo-the-org-server">overgo</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/guide/README.md"><strong>Guide</strong></a> ·
  <a href="#security">Security</a> ·
  <a href="#a-fatherson-project">About</a>
</p>

<p align="center">
  <img alt="Overcli — an agent's turn: thinking, edits as diffs, a markdown report, and the changes bar" src="docs/screenshots/chat.png" width="100%" />
</p>

---

> Overcli is a fan-built desktop client. It is **not** affiliated with Anthropic, OpenAI, Google, or GitHub. It runs on top of the official `claude`, `codex`, `gemini`, and `copilot` CLIs and the open-source `ollama` runtime — whatever auth those already have is the auth Overcli uses. No API keys required.

## Why Overcli

Coding agents are powerful, but working with them usually means half a dozen terminals, dashboards and tabs. Overcli pulls them into one window:

- **See what the agent actually did.** Every edit is a real diff, every command a real terminal block. No guessing from a transcript.
- **Use whichever model is best for the job.** Five backends, one UI, and the CLIs' own sign-in. No API keys.
- **Keep your checkout clean.** Agents work in isolated git worktrees until you like what you read.
- **Get a second opinion.** Loop a reviewer, on another backend if you like, onto every turn.
- **Go beyond chat.** Chain models into flows, and hire workers that run on their own schedule.
- **Share them with your org.** [overgo](#overgo-the-org-server) hosts the same workers on a server, so anyone can ask them from Slack, the web console or Claude.

## A quick tour

### Every change, out in the open

Prompts, thinking, file writes and edits stream in as they happen. Edits render as real diffs, and the changes bar above the composer keeps a running `+/−` count for the turn.

<p align="center">
  <img alt="Chat in the light theme: the prompt, a thinking block, file writes and an inline edit diff" src="docs/screenshots/tools-light.png" width="100%" />
</p>

### Review before you merge

Open the whole working-tree diff without leaving the conversation, then commit, merge the worktree, or throw it away.

<p align="center">
  <img alt="Working-tree diff sheet over the conversation" src="docs/screenshots/diff.png" width="100%" />
</p>

### A second opinion on every turn

**Rebound** sends each finished turn to a reviewer: a cheap check for half-finished work, a security pass, or a skeptical user asking *"did it do what I asked?"* In collab mode the two agents go back and forth until the reviewer has nothing left to flag.

<p align="center">
  <img alt="Rebound preset menu: half-finished work check, security review, skeptical user, design review and more" src="docs/screenshots/rebound.png" width="100%" />
</p>

### Flows: a chain of models, each with one job

A premium model plans, a fast or local model builds, a premium model reviews, and if the review fails, the build step gets another try. Artifacts (`plan.md` → `diff` → `review.md`) pass from step to step. Edit flows visually or as YAML, start from a template, or describe what you want and let a model draft it.

<p align="center">
  <img alt="Flow builder: plan, build, review, tests and push steps with a retry edge, beside the YAML" src="docs/screenshots/flow.png" width="100%" />
</p>

### Workers: a job description with a clock

Hire a persona that wakes on its own schedule, proposes work, and files what it produces. Every worker starts on probation and earns its autonomy. Put several on one brief as a **team** and get back a single finished pack.

<p align="center">
  <img alt="Workers view: hire a worker from a template, or start a team" src="docs/screenshots/workers.png" width="100%" />
</p>

### The same workers, for the whole org

**overgo** runs your workers on a server. People ask them from Slack, the web console or Claude; managers approve what reaches outside. [More below](#overgo-the-org-server).

<p align="center">
  <img alt="overgo console Inbox: an approval waiting on its manager, what was delivered since yesterday, and spend" src="docs/screenshots/overgo-inbox.png" width="100%" />
</p>

### Know what it costs

Usage is counted straight from your CLIs' transcripts: limits, tokens, estimated cost over time, and which conversations it went to.

<p align="center">
  <img alt="Usage dashboard: sessions, tokens, limit windows, and estimated cost per 15 minutes by session" src="docs/screenshots/usage.png" width="100%" />
</p>

### Skills, MCP servers and backends in one place

<table>
  <tr>
    <td width="50%"><img alt="Extensions browser with the curated skill catalog" src="docs/screenshots/extensions.png" /></td>
    <td width="50%"><img alt="Settings → Backends with a health badge per CLI" src="docs/screenshots/backends.png" /></td>
  </tr>
  <tr>
    <td><sub><b>Extensions.</b> Skills, sub-agents, slash commands, plugins and MCP servers across every backend. Install with one click.</sub></td>
    <td><sub><b>Backends.</b> Turn CLIs on or off, override their paths, and see at a glance which ones are ready.</sub></td>
  </tr>
</table>

## Download

See **[overcli.app](https://overcli.app)** for an overview of what Overcli does.

These links always resolve to the newest stable release.

| Platform | Download |
|---|---|
| **macOS** · Apple Silicon | [`Overcli-mac-arm64.dmg`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-mac-arm64.dmg) |
| **macOS** · Intel | [`Overcli-mac-x64.dmg`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-mac-x64.dmg) |
| **Windows** · x64 | [`Overcli-win-x64.exe`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-win-x64.exe) |
| **Windows** · ARM64 | [`Overcli-win-arm64.exe`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-win-arm64.exe) |
| **Linux** · x64 | [`.AppImage`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-linux-x64.AppImage) · [`.deb`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-linux-x64.deb) |
| **Linux** · ARM64 | [`.AppImage`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-linux-arm64.AppImage) · [`.deb`](https://github.com/overcodelions/overcli/releases/latest/download/Overcli-linux-arm64.deb) |

Every build, with checksums, SBOM and provenance attestation, is on the
[releases page](https://github.com/overcodelions/overcli/releases).

> **First-run notes per platform:**
> - **macOS** — builds are **signed & notarized**, so they open normally (no "unidentified developer" workaround needed). On first launch macOS asks to allow **"Overcli Safe Storage"** keychain access — that's just the app encrypting its own local session data, the standard Electron mechanism Chrome, Slack, and VS Code all use. It can't read anything else in your keychain. Click **Always Allow**.
> - **Windows** — builds are currently **unsigned**, so SmartScreen may warn on first run: click **More info → Run anyway**.
> - **Linux** — for the AppImage, `chmod +x` then run.
>
> Prefer to build it yourself? See [Build & package](#build--package) below.

## Quick Start

> New to Overcli? The **[Getting started guide](docs/guide/getting-started.md)** walks you from install to your first merged agent branch, with diagrams. The full **[guide](docs/guide/README.md)** covers flows, workers, workspaces and more.

### 1. Install the backends you want to use

Overcli is a thin GUI over CLIs you install separately. You don't need all five — health badges show you what it can reach, and the app works fine with just one installed.

| Backend | CLI | Install |
|---|---|---|
| Claude | `claude` | `npm i -g @anthropic-ai/claude-code` |
| Codex | `codex` | `npm i -g @openai/codex` |
| Gemini | `gemini` | `npm i -g @google/gemini-cli` |
| Ollama | `ollama` | [ollama.com](https://ollama.com) |
| Copilot | `copilot` | `npm i -g @github/copilot` |

### 2. Run Overcli in development

```bash
git clone https://github.com/overcodelions/overcli
cd overcli
npm install
npm run dev
```

`npm run dev` runs three watchers concurrently:

- **vite** — renderer dev server at http://localhost:5173
- **tsc** — main-process incremental compile into `dist/main/`
- **electron** — waits for both, then launches Electron pointed at the Vite dev URL

### 3. Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Full development loop (vite + tsc + electron). |
| `npm run dev:serve` | Run the overgo server locally on port 7420, rebuilding as you save. |
| `npm run build` | Compile main process + build renderer bundle. |
| `npm start` | Build and launch the packaged output unpackaged. |
| `npm test` | Run the Vitest suite. |
| `npm run test:watch` | Vitest in watch mode. |
| `npm run test:coverage` | Vitest with v8 coverage. |

## overgo, the org server

> **Alpha.** It works end to end and changes quickly between versions. Back up its data volume.

overgo is Overcli for a whole org: one container running `overcli serve`. It hosts the same workers and teams you build in the app, so anyone can ask them for things, and each worker's manager stays in charge of what it does.

- **Ask from where you already are.** Mention `@overgo` in Slack and the answer comes back in the thread, team work included. Or use the web console, or connect Claude Code, Claude Desktop or Codex over MCP and ask *"what's waiting on me?"*
- **Managers approve.** Anything that reaches outside the server (a push, a message, a ticket update) waits for the worker's manager, in Slack or the console. Workers start on probation and earn more room.
- **A Setup tab on every worker.** Six steps: its role, its tools and how far each reaches, who it works with, when it works, how much it does alone, and its standing approvals.
- **One handbook.** Admins keep a page every worker reads after its own job.
- **A Performance tab.** Says whether a worker is getting better, and suggests changes from its own runs. Nothing changes until its manager applies one.
- **A record of everything.** The Library keeps every result with its time, cost and rating; Reports shows time saved and spend by day. Each manager gets a Monday digest in Slack.
- **Easy to watch.** Prometheus metrics on a port of their own (`OVERCLI_METRICS`), and admins are told when a key expires or a tool's API goes away.

<table>
  <tr>
    <td width="50%"><img alt="overgo Workers page: jobs, success rate, manager and spend against budget for each worker" src="docs/screenshots/overgo-workers.png" /></td>
    <td width="50%"><img alt="overgo Reports page: time saved, jobs, spend, agent time and tokens over 30 days" src="docs/screenshots/overgo-reports.png" /></td>
  </tr>
  <tr>
    <td><sub><b>Workers.</b> How each is doing, who it answers to, and what it costs against its budget.</sub></td>
    <td><sub><b>Reports.</b> What workers delivered, what it cost, and where the time went.</sub></td>
  </tr>
</table>

### Run it

```sh
cp deploy/.env.example deploy/.env       # the model: an API key, or Bedrock or Vertex
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml logs -f   # open the first-admin link it prints
```

The image, `ghcr.io/overcodelions/overcli-server`, is **private while overgo is in alpha**: ask for read access to the package and `docker login ghcr.io` with a `read:packages` token, or build it yourself with `docker build -f deploy/Dockerfile -t overcli-server .`. To try it on your laptop first, `npm run dev:serve`. In the desktop app, turn on **Settings → Labs → Org workers** to publish your workers to it.

- **[Running overgo](deploy/README.md)** — the operator's guide: the image, the volume, Slack, tools, metrics. Cloud guides for [AWS](deploy/aws.md) and [Google Cloud](deploy/gcp.md).
- **[overgo docs](deploy/docs/README.md)** — for people asking workers, managers and admins. Every server also serves them at `/docs`.

## Features

Everything in the box:

| # | Feature | What it does |
|---|---|---|
| 01 | **Multi-backend chat** | Claude, Codex, Gemini, Ollama, and Copilot — five stream parsers, one consistent UI. Markdown, syntax highlight, streaming tokens. Cloud or local, same window. |
| 02 | **No API keys required** | Sits on top of the CLIs you already use. Whatever auth `claude` / `codex` / `gemini` / `ollama` / `copilot` have is the auth you get. No new billing. No new secrets on disk. |
| 03 | **Workspaces** | Projects of projects. Group related repos and talk to them as one — the agent edits across repos, runs every test suite, shows one review. Polyrepo that feels like monorepo. Open a folder that holds several repos and Overcli offers to join them, or add another repo from the composer's project menu. |
| 04 | **Silent agents** | Long-running background agents: a *doc-writer* that keeps `/docs` in sync, a *PR-reviewer* that comments the moment a PR opens. No Slack pings, no dashboards. |
| 05 | **Rebound reviews** | After every turn, fire a second agent — on a different backend if you like — to review what just landed. Thinking blocks visible, round counter included. Collaboration mode loops until the reviewer is quiet. |
| 06 | **Tool cards** | File edits render as diffs. Bash lives in a terminal block. Reads, writes, todos each get their own card — so you can actually see what the agent did. |
| 07 | **Permission & approval** | Claude permission prompts and Codex approval cards (exec + apply_patch) are proper UI elements, not modal interruptions. |
| 08 | **History from disk** | Reads prior transcripts straight out of `~/.claude/projects`, `~/.codex/sessions`, and `~/.gemini/tmp`. Nothing re-invented. |
| 09 | **File editor** | Tabs, per-file view modes, syntax highlighting, line-range highlighting, HTML & Markdown preview with local CSS and images resolved, and live rendering of `.tsx`/`.jsx` components (Tailwind included, compiled with the project's own Tailwind). <kbd>⌘</kbd>-click a symbol to jump to its definition. Open files are remembered per conversation, flow run and explorer root — leave and come back and they're still there. No context-switch to VS Code. |
| 10 | **Extensions browser** | Unified pane for slash commands, sub-agents, skills, plugins, MCP servers — across every backend. Copy an MCP server from one CLI to the others in a click. Rescan on demand. |
| 11 | **Keyboard first** | <kbd>⌘P</kbd> file finder, <kbd>⌘\</kbd> sidebar, <kbd>⌘,</kbd> settings, <kbd>⌘K</kbd> quick switcher, <kbd>⌘1</kbd>–<kbd>⌘9</kbd> and <kbd>⌥⌘←/→</kbd> for editor tabs. |
| 12 | **Agent worktrees** | Create, update, rebase, merge, push, or remove a git worktree from inside the conversation. Agents work in isolation; you merge when you like what you read. **Clean up** (<kbd>⌘K</kbd>) frees old worktrees that hold no work and treats squash-merged branches as merged. |
| 13 | **Changes bar** | Live `+/−` rollup above the composer counting everything touched this turn. Click to expand, click a file to jump to it, click commit. |
| 14 | **Local model dashboard** | A real UI for Ollama: catalog, filter by maker or country, pull & delete with one click, live server logs, GPU readout. Switched on in **Settings → Labs**. |
| 15 | **Usage dashboard** | Rolling 5h / 24h / 7d stats, broken down by backend, model, and project. |
| 16 | **Smart downgrades** | When a Codex model is unavailable, Overcli respawns on the next model down and retries the turn, so it still ships. On by default — **Settings → Advanced → Resilience**. |
| 17 | **Health badges** | Per-backend status pills: *ready*, *unauthenticated*, *missing*, *error*. Know what's broken before you try to use it. |
| 18 | **Colosseum** | Fire one prompt at Claude, Codex and Gemini in parallel. Compare the diffs side by side. Keep the winner, discard the rest. Switched on in **Settings → Labs** as *Compare models*. |
| 19 | **Flows** | Chain LLM steps into a pipeline — each step its own model, tools, and role. A premium model plans and reviews, a local Ollama model executes, and artifacts (`plan.md`, `diff`, `review.md`) hand off step to step. Run in a worktree, pause before any step, or hijack a participant mid-flight. Start from a template or describe what you want and your signed-in backend drafts the YAML. |
| 20 | **Standing Workers** | Hire a persona that wakes on its own clock, proposes work, and files what it produces. Describe the job and whichever backend you're signed into — Claude, Codex, Gemini or Copilot — drafts the contract and its flow. Every worker starts on probation — nothing launches until you approve the batch — and promotion is an explicit act. A shared monthly pot is paid down the roster in priority order, so the crew's total spend is a number you approve once. Each worker keeps a desk, a calendar, a filing cabinet, and a journal, and the whole job exports as a `.worker.yaml` you can hand to another team. On an everyday project a worker can put finished documents into the folder itself — added, never overwritten, with a version saved so you can undo them. Switched on in **Settings → Labs**. |
| 21 | **Teams** | Put workers together on one task. Write a brief and a coordinator plans the stages — who contributes, who challenges — for you to approve, hiring any member the plan is missing. Members work in the team's project on one shared branch per task, files land in a shared folder, and the coordinator writes the final pack. Afterwards, ask the team follow-up questions in its room and hand work back to a member. Members keep their own permissions unless you say otherwise, and a budget per task caps the spend. Lives in the Workers view. |
| 22 | **Documents projects** | Overcli without a repo. **Open a folder** of documents and Overcli offers the documents view, or **Start something new**: describe what you want and get a prepared folder in `~/Documents/Overcli Projects/` — one flat folder, deliberately no `inbox/` or `output/` — with an undo history it sets up for you, and starter flows for documents rather than code. |
| 23 | **Headless CLI** | The same flows and workers, run from a command line instead of the app — one shot in CI or on a box you own, driving the same runtime the GUI does. Deploy a flow or a worker cadence straight to GitHub Actions or Jenkins as a generated pipeline. |
| 24 | **overgo, the org server** *(alpha)* | The same workers, hosted for a whole org: asked from Slack (teams work in the thread), the web console or Claude over MCP, with managers approving what they do. Each worker has a role, a Setup tab and a Performance tab; admins keep one handbook every worker reads, offer APIs published from overapi, and watch the server through Prometheus metrics. A Monday digest tells managers how the week went. See [overgo](#overgo-the-org-server). |

## Build & package

Unpackaged smoke test (just `electron .` against the compiled output):

```bash
npm run build
npm start
```

Distributable installers:

```bash
npm run dist        # every target the host supports
npm run dist:mac    # macOS .dmg + .zip (arm64 + x64)
npm run dist:win    # Windows NSIS (x64 + arm64)
npm run dist:linux  # AppImage + .deb (x64 + arm64)
```

Output lands in `release/`:

- `release/mac-arm64/Overcli.app` — double-clickable .app
- `release/Overcli-<version>.dmg` — drag-to-Applications installer
- `release/Overcli-<version>-mac.zip` — zipped .app for auto-updater flows

> Forking and want signed builds for your own distribution? See [electron-builder's code-signing docs](https://www.electron.build/code-signing) — the release workflow honours the standard `CSC_LINK` / `APPLE_ID` env vars.

## Architecture

```
src/
  shared/        types shared by main + renderer (the IPC wire contract)
  main/          Electron main process
    index.ts             app lifecycle, IPC handlers, window
    runner.ts            subprocess manager per conversation
    codex-app-server.ts  Codex app-server transport (replaces stdio for codex)
    backends/            per-backend adapters (claude / codex / gemini / copilot / ollama)
    parsers/             stream-event parsers, one per backend
    geminiAcp.ts         Gemini's ACP session transport
    history.ts           load prior transcripts from disk
    store.ts             on-disk persistence (single overcli.json)
    git.ts               worktree ops for agent conversations
    stats.ts             usage aggregation
    health.ts            backend ready / unauth / missing probes
    workspace.ts         workspace model (projects-of-projects)
    reviewer.ts          rebound-review orchestration
    ollama.ts            Ollama model catalog + server control
    mcpConfig.ts         cross-CLI MCP server config sync
    flows/               flows, workers, teams and their stores
    org/                 the org server's services (overgo)
    slack/               the Slack bridge
  preload/       contextBridge exposing `window.overcli`
  renderer/      React app
    App.tsx, components/, store.ts (Zustand), theme.ts, hooks.ts
  cli/           the headless `overcli` command and `overcli serve`
    serve.ts             the org server: engines, Slack, control plane
    controlPlane.ts      the console's /api, MCP at /mcp
    consoleAssets.ts     the web console's loader (one dependency-free page)
    console/             its script (js/, in run order) and styles (css/)
deploy/          overgo's Dockerfile, compose file and docs
```

**Tech** — Electron 45, React 18, TypeScript, Vite, Tailwind, Zustand.

### How a turn flows

1. User types in the composer; the renderer IPCs the message to main.
2. The matching backend adapter in `backends/` opens (or reuses) a session — a CLI subprocess for claude and copilot, an ACP session for gemini (or `gemini -p` on older CLIs), the app-server channel for codex, and Ollama's HTTP API.
3. Stream events hit `parsers/<backend>.ts`, which normalise them into a backend-agnostic `TurnEvent` stream.
4. Those events flow back to the renderer and become tool cards, message bubbles, approval cards, and diffs in `ChatView.tsx`.
5. On completion, `stats.ts` records the turn; `reviewer.ts` optionally kicks off a rebound review on a second backend.

## Not included (by choice)

- **Time Travel** — forking a conversation at a specific turn
- **Replay bundles** — exporting a conversation as a self-contained replay

Anything else missing that you'd expect? It's a bug — please file it.

## Security

Overcli can read your code, run commands, and use the credentials your CLIs
already hold — so we take being trustworthy seriously:

- **No API keys, no telemetry, no tracking.** It uses your CLIs' existing auth
  and sends no usage data anywhere.
- **Signed & notarized** macOS builds, with a **cryptographic build provenance
  attestation** and `SHA256SUMS.txt` on every release — [verify your download](docs/SECURITY.md#verify-your-download).
- **Watched supply chain** — CodeQL, Dependabot, an SBOM per release, and a
  public [OpenSSF Scorecard](https://securityscorecards.dev/viewer/?uri=github.com/overcodelions/overcli).

Full details: **[Security & Privacy](docs/SECURITY.md)**. Reporting a
vulnerability: **[SECURITY.md](SECURITY.md)**.

## A father–son project

Overcli is a collaboration between **[Lionel Farr](https://github.com/lionelfarr)** and his son **[Owen Farr](https://github.com/owenlfarr)**. It started as a way to spend time building something real together — Owen learning how a production app actually comes together (IPC, state, streaming, diffs, packaging), Lionel getting to teach by doing instead of explaining in the abstract. Every feature above is an excuse for a conversation about *why* it's designed the way it is.

> If you're reading the code and wondering why some decisions look the way they do — it's because they were chosen to be *explainable*, not just clever.

## Contributing

Issues, bug reports, and PRs welcome — please open an issue first for anything non-trivial so we can talk about the shape of it.

- [Open an issue](https://github.com/overcodelions/overcli/issues/new)
- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for dev setup and PR expectations
- See [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before participating
- Found a security bug? Don't file a public issue — see [`SECURITY.md`](SECURITY.md)

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See the [`NOTICE`](NOTICE) file for third-party attributions.

The **Overcli** name and logo are trademarks and are not covered by that license — forks are welcome under their own name. See [`TRADEMARKS.md`](TRADEMARKS.md).

Copyright © 2026 Lionel Farr and Owen Farr.
