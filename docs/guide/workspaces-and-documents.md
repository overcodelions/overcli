# Workspaces and documents

## What happens when you open a folder

Overcli inspects a folder before adding it, so you rarely have to tell it what it is.

```mermaid
flowchart TD
    O["Open a folder…"] --> G{"Has .git?"}
    G -->|Yes| R["Code project<br/>(agents, diffs, worktrees)"]
    G -->|No| M{"2+ child folders<br/>are git repos?"}
    M -->|Yes| WS["Offer: <i>Work on them together?</i><br/>→ a workspace"]
    M -->|No| C{"Code marker at the root?<br/>package.json, go.mod,<br/>Cargo.toml, pyproject.toml…"}
    C -->|Yes| PP["Plain project"]
    C -->|No| D{"60%+ of files<br/>are documents?"}
    D -->|Yes| DOC["Offer: <i>This looks like a<br/>folder of documents</i>"]
    D -->|No| PP
```

Changed your mind? The place's **⋯** menu has **Show as documents…** / **Show as files…**.

## Workspaces: projects of projects

A workspace groups several repos so one conversation — or one agent — can work across all of them. A polyrepo that feels like a monorepo.

```mermaid
flowchart TB
    subgraph WS["Workspace: acme-platform"]
        A["acme-api"]
        B["acme-web"]
        C["acme-shared"]
    end
    Agent(["One agent conversation"]) --> WT1["worktree · acme-api"]
    Agent --> WT2["worktree · acme-web"]
    Agent --> WT3["worktree · acme-shared"]
    WT1 -.-> A
    WT2 -.-> B
    WT3 -.-> C
```

### Creating one

Any of these work:

- **Open a folder of repos** and choose **Work on them together**.
- **Add a place → New workspace…** (once you have two or more projects), or <kbd>⌘K</kbd> → **New workspace…**
- From the composer's project pill on a project: **Work on {project} and… → + {other}**. That creates (or reuses) a workspace with both and starts a chat.

In **New workspace** you can add **Workspace instructions**. They're added to `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` for that workspace, so every CLI gets the same briefing.

### Keeping repos up to date

The sidebar and the workspace's start page show how many commits its repos are behind. **Sync** fast-forwards the ones that can move safely. A single project offers the same when it is behind. Repos are fetched in the background every five minutes while the window is showing.

Sync never merges, rebases or resets. A repo is held back, and says why, when it has uncommitted changes or commits of its own, or an agent is working in it. A repo on another branch can be switched to its default branch; the branch it leaves keeps its commits.

Click a held-back repo to see its edits and choose:

- **Pull, keep edits**, when nothing incoming touches the same files.
- **Stash and pull** (or **Stash and switch**). The edits go into the repo's own git stash and show under **Stashed edits**, where **Put back** returns them to the branch they came from. In a terminal they are in `git stash list`, labelled `overcli sync`.
- **Discard edit…** for one file. This can't be undone.
- **Ask in a chat**.

Untracked and ignored files, such as a local `.env`, are left where they are. If an incoming commit adds a file at the same path, the repo doesn't move until you rename or remove yours. Edits inside a submodule don't hold a repo back, and Sync doesn't update submodules.

### Agents across repos

**Run as agent** on a workspace makes one worktree per member repo. When you review, each repo shows its own state — **Merged**, **Uncommitted changes**, **Committed, not merged**, **No changes** — with a **Merge to {base}** per repo, or **Check out all locally**.

Add or remove repos later with the place's **⋯ → Edit member projects…**

> Review and Document agents work on a single repo, not a workspace.

## Documents projects: Overcli without a repo

Not everything is code. A documents project is for reports, policies, spreadsheets, research — anything you'd keep in a folder.

**Start something new** asks two things — *What should we call it?* and *What do you want to get done?* — and creates:

```
~/Documents/Overcli Projects/
└── Q3 board pack/
    ├── BRIEF.md                 ← what you said you want
    └── (your files)             ← one flat folder — no inbox/ or output/
```

What you get:

- **A real folder** you can open in Finder like any other.
- **Undo history.** A version is saved every time something finishes (it's git underneath, set up for you — you never have to touch it).
- **Somewhere for workers to file** what they produce. See [Workers](workers-and-teams.md#putting-finished-work-in-the-folder).
- **Starter actions for documents**: *Review what's here*, *Summarize the data*, *Build a report*, *Investigate something* — and starter [flows](flows.md) like **Review my documents**, **Draft or update a policy** and **Clean up a spreadsheet**.
