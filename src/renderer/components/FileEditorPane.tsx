import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent as ReactUIEvent,
} from 'react';
import { useStore } from '../store';
import type { FileTab } from '../uiSlice';
import { useFlowsStore } from '../flowsStore';
import { useWorkersStore } from '../workersStore';
import {
  workerFileOrigin,
  workerFileTitle,
} from './workers/workerDeskSelectors';
import { useConversation, useConversationRoot } from '../hooks';
import { workspaceSymlinkNames } from '@shared/workspaceNames';
import type { ArtifactPreviewResult, FileInfoResult, SymbolCandidate } from '@shared/types';
import hljs from 'highlight.js';
import {
  canPreviewFile,
  detectFilePreviewKind,
  isBinaryPreviewKind,
  isUnsupportedBinaryFile,
} from '../filePreview';
import {
  diskMovedUnder,
  dropBuffer,
  readBuffer,
  readDiskBaseline,
  setDiskBaseline,
  stashBuffer,
} from '../fileBuffers';
import { dirName, fileName, tabLabels } from '../tabLabels';
import { FileActionItems, FileMenuItem, useMenuDismiss } from './FileActionsMenu';
import { FilePreview } from './FilePreview';
import { UnifiedDiffBody } from './sheets/WorktreeDiffSheet';
import { CodeMirrorEditor, type ChangeClick } from './CodeMirrorEditor';
import { diffExcerptForLines, parseChangedLines } from '../changedLines';
import { Diff } from './DiffView';
import { SelectionMenu } from './SelectionMenu';
import { quoteForQuestion, seedActiveComposer } from '../composerTarget';
import { isEverydayProject, isProseDocumentPath } from '@shared/everydayProjects';
import { isPathAtOrUnder, isPathUnder } from '@shared/pathScope';
import { flowRunPaneIsOnScreen } from '../fileEditorRoot';
import { useExplorerPopoutStore } from '../explorerPopout';
import { isPopoutWindow } from '../popoutWindow';

// Feature flag: route the editable file view through CodeMirror 6.
// The old layered textarea+pre `Editor` lower in this file has a known
// click-alignment bug (caret drifts off rendered text the further down
// you scroll) that two prior fixes haven't put to bed. Flip back to
// `false` to fall through to the legacy editor if the CM6 version
// regresses something.
const USE_CODEMIRROR_EDITOR = true;

/// Idle gap before an everyday project's document saves itself. Long enough
/// that it never fires mid-sentence, short enough that walking away from the
/// laptop does not lose the paragraph you just wrote.
const AUTO_SAVE_IDLE_MS = 5000;

/// Idle gap before a spell of editing is captured as a version. Much longer
/// than the save timer on purpose: saving protects the keystroke, a version
/// marks "you stopped working on this", and one per keystroke-burst would be
/// a history nobody can read.
const CHECKPOINT_IDLE_MS = 120_000;

type FileInfoState = FileInfoResult & { requestedPath: string };
/// Cmd-click go-to-definition state. `loading` shows a inline chip (a
/// model-tier lookup takes a second or two); `choose` shows the candidate
/// picker when the lookup came back ambiguous.
type SymbolNavState =
  | { status: 'loading'; symbol: string }
  | { status: 'error'; symbol: string; error: string }
  | {
      status: 'choose';
      symbol: string;
      /// The clicked line, carried so a later "Refine" can re-send the same
      /// context the first lookup used.
      line: number;
      candidates: SymbolCandidate[];
      /// The grep tier produced this list and a model could narrow it down.
      /// Offered as a button rather than done automatically: grep answers in
      /// milliseconds, the model tier costs seconds, and most of the time the
      /// right candidate is already visible.
      refinable?: boolean;
      /// A refine pass is running for the list currently on screen.
      refining?: boolean;
    };
type LargeTextPreview = {
  content: string;
  truncated: boolean;
  totalBytes: number;
  previewBytes: number;
};

/// Memoized for the same reason FileTree is: both of its parents
/// (ConversationPane, ExplorerPane) re-render on every pointermove while a
/// divider is dragged, and none of that changes what the editor shows. Its
/// own store subscriptions still re-render it when the file, tab, mode or
/// buffer actually changes.
export const FileEditorPane = memo(function FileEditorPane({
  rootPathOverride,
}: { rootPathOverride?: string | null } = {}) {
  const convId = useStore((s) => s.selectedConversationId);
  const convRoot = useConversationRoot(convId);
  const rootPath = rootPathOverride ?? convRoot;
  const conv = useConversation(rootPathOverride ? null : convId);
  // Pull the raw store slices (stable references when unchanged) rather
  // than a derived array, so the useMemo below doesn't rebuild every
  // render — if `workspaceMembers` churned, the diff useEffect would
  // re-fire each render and pin the CPU.
  const workspaces = useStore((s) => s.workspaces);
  const projects = useStore((s) => s.projects);
  // The flow run currently being viewed, if any. Flow worktree runs live
  // outside the workspace tree, so their member→repo mapping can't be
  // derived from workspaces/projects alone — we read it off the run.
  const detailMode = useStore((s) => s.detailMode);
  const activeRunId = useFlowsStore((s) => s.activeRunId);
  const flowRuns = useFlowsStore((s) => s.runs);
  // A run opened from a worker renders that same run pane in the Workers
  // tab, and its files need the same member/base mapping — gating on
  // 'flows' alone left them diffing against whichever conversation
  // happened to be selected underneath, in that project's repo.
  const flowRun =
    flowRunPaneIsOnScreen(detailMode) && activeRunId ? flowRuns[activeRunId] : undefined;

  // Workspace-member resolution: when the convId belongs to a workspace
  // conversation, the lookup runs by convId. For flow runs whose
  // projectPath is a workspace symlink root, convId doesn't match any
  // workspace, so we fall back to matching by rootPath — without this
  // the diff view runs `git diff` in the symlink dir (not a git repo)
  // and errors with `Could not access 'HEAD'`.
  //
  // Worktree workspace runs are a further special case: their root is a
  // coordinator symlink dir (not the workspace rootPath, so the fallback
  // misses) AND each member's changes live in a MINTED worktree, not the
  // project's main checkout. Build the member list straight from the run
  // so the ChangesBar's `<member>/…` paths peel to the right worktree,
  // and diff against the per-member fork commit (matches the Review sheet).
  const flowMembers = useMemo(() => {
    if (!flowRun?.workspaceWorktrees?.length) return null;
    return flowRun.workspaceWorktrees.map((w) => ({
      name: w.name,
      path: w.worktreePath,
      projectPath: w.projectPath,
      // Branch and fork point stay in separate slots — main resolves the
      // live divergence point from the branch and uses the fork point only
      // as a floor. Collapsing them made every upstream commit the branch
      // had taken in show up as this run's work.
      baseBranch: flowRun.baseBranch ?? null,
      baselineCommit: flowRun.baselineCommitsByMember?.[w.name]?.commit ?? null,
    }));
  }, [flowRun]);
  const workspaceMembers = useMemo(
    () => flowMembers ?? resolveWorkspaceMembers(convId, workspaces, projects, rootPath),
    [flowMembers, convId, workspaces, projects, rootPath],
  );
  // For single-project worktree runs there's no member prefix; diff
  // against the captured fork commit (else the base branch) so a flow
  // that hasn't committed still shows its work instead of an empty/HEAD
  // diff.
  const flowSingle = flowRun && !flowRun.workspaceWorktrees?.length ? flowRun : null;
  const flowSingleBase = flowSingle?.baseBranch ?? null;
  const flowSingleBaseline = flowSingle?.baselineCommit ?? null;
  const path = useStore((s) => s.openFilePath);
  // Whose document this is, when it is a worker's. The pane outlives the
  // screen it was opened from — you can be reading a briefing on the Queue
  // tab, with nothing else on screen relating to it — so the header names it
  // rather than showing the absolute path it lives at. The path is still one
  // hover away, and Copy still copies the real thing.
  const workersById = useWorkersStore((s) => s.workers);
  const workerFilesRoot = useWorkersStore((s) => s.filesRoot);
  const workerFileHeading = useMemo(() => {
    if (!path) return null;
    const origin = workerFileOrigin(workerFilesRoot, path);
    const owner = origin && workersById[origin.workerId];
    if (!origin || !owner) return null;
    return `${owner.name} · ${workerFileTitle(origin.name)}`;
  }, [path, workerFilesRoot, workersById]);
  // The header shows the basename; the full path moves to its tooltip and to
  // the menu's Copy path. At 320px a path renders as an ellipsis and three
  // characters, which identifies nothing.
  const headerFileName = path ? path.slice(path.lastIndexOf('/') + 1) : '';
  const highlight = useStore((s) => s.openFileHighlight);
  const mode = useStore((s) => s.openFileMode);
  const setMode = useStore((s) => s.setOpenFileMode);
  const closeFile = useStore((s) => s.closeFile);
  const [content, setContent] = useState<string>('');

  const [diffText, setDiffText] = useState<string>('');
  const [artifactPreview, setArtifactPreview] = useState<ArtifactPreviewResult | null>(null);
  const [fileInfo, setFileInfo] = useState<FileInfoState | null>(null);
  const [largeTextPreview, setLargeTextPreview] = useState<LargeTextPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Unsaved-edit tracking is split: the text lives in ../fileBuffers (a
  // plain module Map, so keystrokes never touch the store) and the flag
  // lives in the store, keyed by path, so a tab switch preserves both and
  // the tab strip can show a dot on files that aren't in view.
  const markFileDirty = useStore((s) => s.markFileDirty);
  const clearFileDirty = useStore((s) => s.clearFileDirty);
  const dirty = useStore((s) => (path ? !!s.dirtyFiles[path] : false));
  const [reverting, setReverting] = useState(false);
  // The newer text on disk, when the file changed underneath unsaved edits.
  // Drives the "changed on disk" bar; null when there's nothing to decide.
  const [diskChange, setDiskChange] = useState<string | null>(null);
  // The header's file menu — Copy/Open/Download/Revert live in here rather
  // than as four chips in the bar. See the header's own comment for why.
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const fileMenuRef = useRef<HTMLDivElement>(null);
  // True when the diff is a brand-new untracked file — it has no HEAD
  // version to revert to, so we hide the Revert action for it.
  const [diffUntracked, setDiffUntracked] = useState(false);
  // Whether this file has uncommitted changes — the precise question Revert
  // answers, since it is a `git checkout HEAD -- <file>`. Starts true: when
  // the diff is already measured from HEAD, a non-empty diff IS the proof.
  const [revertable, setRevertable] = useState(true);
  // Bumped to force a re-read of the file + diff after a revert, so the
  // view reflects the restored-to-HEAD content.
  const [refreshToken, setRefreshToken] = useState(0);
  // Bumped when only the DIFF needs re-reading — after a save, so the
  // change gutter catches up without re-reading the file underneath the
  // user's caret and scroll position.
  const [diffToken, setDiffToken] = useState(0);
  /// The path the load effect last ran for, so it can tell "the user opened a
  /// different file" from "this file changed underneath us".
  const lastLoadedPath = useRef<string | null>(null);
  const versionRestoreToken = useStore((s) => s.versionRestoreToken);
  const previewKind = detectFilePreviewKind(path);
  const binaryPreview = isBinaryPreviewKind(previewKind);
  const unsupportedBinary = isUnsupportedBinaryFile(path);
  // The file isn't on disk — almost always because the agent deleted it.
  // There's nothing to read, edit or preview, so the only view that means
  // anything is the diff (which renders the deletion hunk).
  const missingFile =
    fileInfo?.requestedPath === path && !fileInfo.ok && !!fileInfo.missing;
  const previewable = canPreviewFile(path) && !missingFile;
  const blockedFile =
    (fileInfo?.requestedPath === path &&
      fileInfo.ok &&
      (fileInfo.tooLarge || fileInfo.unsupportedBinary)) ||
    (unsupportedBinary && !!error);
  // The file exists but outside every root the viewer reads from (a file
  // the agent named in another checkout, say). Offer the default app and
  // Finder rather than a bare error.
  const outsideFile =
    fileInfo?.requestedPath === path && !fileInfo.ok && fileInfo.outside ? (fileInfo.resolvedPath ?? path) : null;

  const openFile = useStore((s) => s.openFile);
  const tabs = useStore((s) => s.tabs);
  const retargetTab = useStore((s) => s.retargetTab);
  const selectTab = useStore((s) => s.selectTab);
  const selectAdjacentTab = useStore((s) => s.selectAdjacentTab);
  const closeTab = useStore((s) => s.closeTab);
  const dirtyFiles = useStore((s) => s.dirtyFiles);
  /// Closing a tab throws its unsaved buffer away, so ask first. Matches
  /// the ExplorerPane compare-view prompt.
  const requestCloseTab = useCallback(
    (target: string) => {
      if (
        useStore.getState().dirtyFiles[target] &&
        !window.confirm(`Discard unsaved changes to ${fileName(target)}?`)
      ) {
        return;
      }
      closeTab(target);
    },
    [closeTab],
  );

  const [symbolNav, setSymbolNav] = useState<SymbolNavState | null>(null);
  // Monotonic token so a slow lookup can't land after the user has clicked
  // a different symbol (or closed the file) and clobber the newer state.
  const symbolNavSeq = useRef(0);
  const jumpToCandidate = useCallback(
    (candidate: SymbolCandidate) => {
      setSymbolNav(null);
      openFile(candidate.absolutePath, {
        startLine: candidate.line,
        endLine: candidate.line,
        requestId: crypto.randomUUID(),
      });
    },
    [openFile],
  );
  const handleSymbolNavigate = useCallback(
    async ({ symbol, line }: { symbol: string; line: number }) => {
      if (!path || !rootPath) return;
      const seq = ++symbolNavSeq.current;
      setSymbolNav({ status: 'loading', symbol });
      // NOTE: the lookup reads the file from disk, so with unsaved edits in
      // the buffer the line we pass as context can be off by however much
      // the user has typed. The symbol itself is still right, which is what
      // actually drives the search.
      const result = await window.overcli.invoke('symbols:findDefinition', {
        cwd: rootPath,
        filePath: path,
        symbol,
        line,
      });
      if (seq !== symbolNavSeq.current) return;
      if (!result.ok) {
        setSymbolNav({ status: 'error', symbol, error: result.error });
        return;
      }
      if (result.candidates.length === 1) {
        jumpToCandidate(result.candidates[0]);
        return;
      }
      setSymbolNav({
        status: 'choose',
        symbol,
        line,
        candidates: result.candidates,
        refinable: result.refinable,
      });
    },
    [path, rootPath, jumpToCandidate],
  );
  /// Ask a fast model to pick between grep's candidates. Same seq guard as
  /// the initial lookup: a refine that lands after the user has clicked
  /// elsewhere is dropped rather than replacing the newer state.
  const refineSymbolNav = useCallback(
    async (symbol: string, line: number) => {
      if (!path || !rootPath) return;
      const seq = symbolNavSeq.current;
      setSymbolNav((cur) =>
        cur?.status === 'choose' ? { ...cur, refining: true } : cur,
      );
      const result = await window.overcli.invoke('symbols:refineDefinition', {
        cwd: rootPath,
        filePath: path,
        symbol,
        line,
      });
      if (seq !== symbolNavSeq.current) return;
      if (!result.ok) {
        // Keep the grep candidates on screen — they're still the best thing
        // we have — and just say the refine didn't land.
        setSymbolNav((cur) =>
          cur?.status === 'choose'
            ? { ...cur, refining: false, refinable: false }
            : { status: 'error', symbol, error: result.error },
        );
        return;
      }
      if (result.candidates.length === 1) {
        jumpToCandidate(result.candidates[0]);
        return;
      }
      setSymbolNav({ status: 'choose', symbol, line, candidates: result.candidates });
    },
    [path, rootPath, jumpToCandidate],
  );
  // Drop any open picker when the file changes — its candidates were
  // resolved against the file we just navigated away from.
  useEffect(() => {
    symbolNavSeq.current++;
    setSymbolNav(null);
  }, [path]);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    if (unsupportedBinary) {
      setLoading(false);
      setError('This file cannot be previewed in Overcli. Open it with the system app or reveal it in Finder.');
      setArtifactPreview(null);
      setLargeTextPreview(null);
      setContent('');
      return () => {
        cancelled = true;
      };
    }
    // A re-read of the file already on screen is QUIET: no spinner, no
    // blanked preview. This effect re-runs for a mode flip and for every
    // external write (see the watcher below), and flashing an empty pane
    // each time an agent touches the document you are reading makes a
    // live preview read as a glitch rather than as the document updating.
    const quiet = lastLoadedPath.current === path;
    lastLoadedPath.current = path;
    setError(null);
    if (!quiet) {
      setLoading(true);
      setArtifactPreview(null);
      setLargeTextPreview(null);
      setFileInfo(null);
    }
    // Unsaved edits beat disk. This effect also runs when the user comes
    // back to a tab (or reopens a file they closed with edits pending), and
    // re-reading from disk there would silently throw their work away.
    // Read imperatively so `dirtyFiles` isn't a dependency — it changes on
    // the first keystroke, which must not re-trigger the load.
    const buffered = useStore.getState().dirtyFiles[path] ? readBuffer(path) : undefined;
    const isWorkspaceMemberPath =
      !!workspaceMembers &&
      workspaceMembers.some((m) => path.startsWith(`${m.name}/`));
    (async () => {
      const info = await window.overcli.invoke('fs:fileInfo', { path, rootPath: rootPath ?? undefined });
      if (cancelled) return;
      // Not gated on `!quiet`: a watcher-driven re-read of a file that shrank
      // below the large-text threshold must drop the old preview, or the pane
      // keeps rendering a stale 25MB excerpt until the tab is reopened.
      if (!(info.ok && info.largeText)) setLargeTextPreview(null);
      setFileInfo({ ...info, requestedPath: path });
      if (!info.ok) {
        // A deleted file isn't an error to surface — the diff effect picks
        // it up and renders the deletion. Anything else (unreadable, outside
        // a project) still gets the raw message.
        if (!info.missing) setError(info.error);
        setContent('');
        return;
      }
      if (!isWorkspaceMemberPath && info.resolvedPath && info.resolvedPath !== path) {
        // Same file, better path. Retarget rather than re-open: a second
        // openFile would leave two tabs on one file, and it would also
        // yank the editor back to the inline slot mid-load when a subagent
        // opened the file into the side pane.
        retargetTab(path, info.resolvedPath);
        return;
      }
      if (info.tooLarge || info.unsupportedBinary) {
        setError(info.error ?? 'File is not safe to open.');
        return;
      }
      if (buffered != null) {
        setContent(buffered);
        return;
      }
      if (binaryPreview) {
        const res = await window.overcli.invoke('fs:readArtifactPreview', { path, rootPath: rootPath ?? undefined });
        if (cancelled) return;
        if (res.ok) setArtifactPreview(res);
        else setError(res.error);
      } else {
        if (info.largeText) {
          const res = await window.overcli.invoke('fs:readLargeTextPreview', { path, rootPath: rootPath ?? undefined });
          if (cancelled) return;
          if (res.ok) {
            setLargeTextPreview({
              content: res.content,
              truncated: res.truncated,
              totalBytes: res.totalBytes,
              previewBytes: res.previewBytes,
            });
            setContent(res.content);
          } else {
            setError(res.error);
          }
          return;
        }
        const res = await window.overcli.invoke('fs:readFile', { path, rootPath: rootPath ?? undefined });
        if (cancelled) return;
        if (res.ok) {
          setDiskBaseline(path, res.content);
          setContent(res.content);
        } else setError(res.error);
      }
    })()
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [binaryPreview, highlight, mode, retargetTab, path, rootPath, unsupportedBinary, workspaceMembers, refreshToken]);

  // For workspace conversations the display root is a symlink dir and
  // not a git repo, so paths in the ChangesBar come in as
  // "<member>/…path". Peel that prefix to run git in the real project.
  const diffTarget = useMemo(
    () =>
      resolveDiffTarget(
        path,
        rootPath,
        workspaceMembers,
        conv?.baseBranch ?? flowSingleBase ?? null,
        flowSingleBaseline,
      ),
    [path, rootPath, workspaceMembers, conv?.baseBranch, flowSingleBase, flowSingleBaseline],
  );
  // The edit views want the same diff the Diff tab shows, to paint their
  // change gutter — but only as decoration. `quiet` keeps that fetch out of
  // the loading spinner and the error panel: a folder that isn't a git repo
  // must not replace the file you asked for with a git error.
  // Whether this file has a diff at all — known synchronously, from the path
  // alone (see resolveDiffTarget). The Diff tab is hidden when it doesn't, so
  // the tab is never a click that leads to a git error.
  // A folder that isn't a git work tree has nothing to diff against. Worse,
  // outside a repo `git diff HEAD -- f` silently becomes a plain two-path
  // diff and fails with "Could not access 'HEAD'" — so a link that asked for
  // the diff of, say, a flow's coordinator file showed only that error.
  // Remembered per folder; such files open in their normal view instead.
  const [noRepoCwd, setNoRepoCwd] = useState<string | null>(null);
  const diffable = !!diffTarget && noRepoCwd !== diffTarget.cwd;
  const quiet = mode !== 'diff' && !missingFile;
  useEffect(() => {
    // A missing file has no readable content, so we fetch its diff whatever
    // the mode says — the deletion is the only thing left to show.
    if (!path || !diffTarget) return;
    if (!fileInfo || fileInfo.requestedPath !== path) return;
    // A file that's gone from disk still has a diff — the deletion itself.
    // Only bail on failures that aren't "it isn't there".
    const deleted = !fileInfo.ok && !!fileInfo.missing;
    if (!fileInfo.ok && !deleted) {
      setDiffText('');
      if (!quiet) setError(fileInfo.error);
      return;
    }
    if (fileInfo.ok) {
      if (fileInfo.tooLarge || fileInfo.unsupportedBinary || fileInfo.largeText) {
        setDiffText('');
        if (!quiet) setError(fileInfo.error ?? 'Large files are not diffed inside Overcli.');
        return;
      }
      if (unsupportedBinary) {
        setDiffText('');
        return;
      }
    }
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    setDiffUntracked(false);
    (async () => {
      const repo = await window.overcli.invoke('git:run', {
        args: ['rev-parse', '--is-inside-work-tree'],
        cwd: diffTarget.cwd,
      });
      if (repo.exitCode !== 0 || repo.stdout?.trim() !== 'true') {
        setNoRepoCwd(diffTarget.cwd);
        setDiffText('');
        // Asked for the diff: show the file the way it reads best instead.
        if (!quiet && !missingFile) setMode(previewable ? 'preview' : 'edit');
        return;
      }
      // Agents commit as they go, so `HEAD` already includes their
      // edits — diffing HEAD returns empty and the no-index fallback
      // then shows the whole file as added (all green). When we know
      // the agent's base branch, diff against it to roll committed and
      // uncommitted changes into one view. Falls back to HEAD for
      // non-agent file views (explorer, project root).
      //
      // Resolve through main so this file's diff is measured from the same
      // live divergence point the ChangesBar and review sheet use — against
      // a frozen fork point, a file that upstream also touched renders
      // other people's commits as if the run had made them.
      let baseRef = 'HEAD';
      if (diffTarget.baseBranch || diffTarget.baselineCommit) {
        const resolved = await window.overcli.invoke('git:resolveDiffBase', {
          cwd: diffTarget.cwd,
          preferredBranch: diffTarget.baseBranch,
          fallbackCommit: diffTarget.baselineCommit,
        });
        baseRef = resolved.commit;
      }
      // Does this file have uncommitted changes? That — not "was a base
      // branch recorded" — is what Revert needs to know, because Revert is a
      // checkout of HEAD and uncommitted changes are exactly what a checkout
      // discards. The old test keyed off the base branch and so hid Revert
      // for every conversation started "from master", including ones sitting
      // on master with nothing but working-tree edits.
      //
      // Asking git directly also survives the case comparing commits would
      // not: with local commits not yet pushed, the base resolves to
      // origin's tip rather than HEAD, and a base-vs-HEAD comparison would
      // still wrongly hide Revert even though the file has uncommitted work.
      //
      // Free in the common case: when the diff is already measured from
      // HEAD, `diffText` proves it and there is nothing more to ask.
      let canRevertThis = true;
      if (baseRef !== 'HEAD') {
        // `--quiet` exits 1 when the file differs from HEAD, 0 when clean.
        // Anything else is an error, and leaves Revert hidden — the safe way
        // to be wrong about a destructive action.
        const vsHead = await window.overcli.invoke('git:run', {
          args: ['diff', '--quiet', 'HEAD', '--', diffTarget.path],
          cwd: diffTarget.cwd,
        });
        canRevertThis = vsHead.exitCode === 1;
      }
      setRevertable(canRevertThis);
      const tracked = await window.overcli.invoke('git:run', {
        args: ['diff', baseRef, '--', diffTarget.path],
        cwd: diffTarget.cwd,
      });
      let text = tracked.stdout ?? '';
      // Only fall through to `--no-index` when the tracked diff is empty
      // *and* the file isn't tracked — otherwise a clean tracked file
      // (matches base, already committed) would render as a brand-new
      // add. `git ls-files` exits 0 with the path on stdout iff git
      // knows about the file. Untracked files print nothing, so the
      // fallback fires only for genuine adds.
      if (deleted) {
        // No `--no-index` fallback for a file that isn't on disk — it would
        // just fail. An empty diff here means the deletion is already part
        // of `baseRef`, or the path never existed; the missing-file panel
        // covers both.
        setDiffText(text);
        return;
      }
      if (tracked.exitCode === 0 && !text.trim()) {
        const ls = await window.overcli.invoke('git:run', {
          args: ['ls-files', '--', diffTarget.path],
          cwd: diffTarget.cwd,
        });
        const isTracked = ls.exitCode === 0 && !!ls.stdout?.trim();
        setDiffUntracked(!isTracked);
        if (!isTracked) {
          const untracked = await window.overcli.invoke('git:run', {
            args: ['diff', '--no-index', '--', '/dev/null', diffTarget.path],
            cwd: diffTarget.cwd,
          });
          // `--no-index` exits 1 when there's a diff; stdout still holds it.
          text = untracked.stdout ?? '';
        }
      } else if (tracked.exitCode !== 0) {
        const stderr = tracked.stderr?.trim() || `exited ${tracked.exitCode}`;
        throw new Error(
          `git diff ${baseRef} -- ${diffTarget.path}\ncwd: ${diffTarget.cwd}\n${stderr}`,
        );
      }
      setDiffText(text);
    })()
      .catch((e: unknown) => {
        // In the edit views a failed diff costs the gutter its marks and
        // nothing else — the file is still perfectly readable.
        if (quiet) setDiffText('');
        else setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!quiet) setLoading(false);
      });
  }, [path, mode, quiet, diffTarget, unsupportedBinary, fileInfo, missingFile, refreshToken, diffToken, previewable, setMode]);

  /// Lines the run touched, in the open document's numbering. The gutter
  /// marks are advisory — a stale or empty diff simply means no bars.
  const changedLines = useMemo(() => parseChangedLines(diffText), [diffText]);

  const save = useCallback(async () => {
    if (!path || !dirty) return;
    // Save to the file we actually read. `path` stays member-prefixed and
    // relative for workspace/flow tabs (see the retarget skip in the load
    // effect), and re-resolving it at write time is a second chance to
    // land somewhere else — the project's main checkout rather than the
    // run's worktree. `resolvedPath` is the file whose bytes are in the
    // editor, so writing there can't disagree with what's on screen.
    // Falls back to the hint (main anchors it on `rootPath`) when there's
    // no fresh info — e.g. saving a file that was deleted from disk.
    const target =
      fileInfo?.requestedPath === path && fileInfo.ok && fileInfo.resolvedPath
        ? fileInfo.resolvedPath
        : path;
    const res = await window.overcli.invoke('fs:writeFile', {
      path: target,
      content,
      rootPath: rootPath ?? undefined,
    });
    if (res.ok) {
      clearFileDirty(path);
      dropBuffer(path);
      // Saving over a newer disk version is the "keep mine" answer.
      setDiskBaseline(path, content);
      setDiskChange(null);
      // What's on disk moved, so the marks the gutter is showing are now
      // one edit out of date.
      setDiffToken((t) => t + 1);
    } else setError(res.error);
  }, [path, dirty, content, clearFileDirty, rootPath, fileInfo]);

  // Auto-save, everyday projects only.
  //
  // A business user does not think about saving, and Drive/Dropbox/Notion
  // have made that the expected behaviour. It is safe *here specifically*
  // because we put a git history in these folders: auto-save plus real undo
  // is the Drive model, and without the history this would be the wrong
  // call. A code project stays manual — auto-saving source every few seconds
  // would surprise its owner and wake file watchers, dev servers and agent
  // watch loops that are all listening for a human's deliberate save.
  //
  // `content` in the dependencies is what makes this "idle" rather than
  // "every five seconds": each keystroke re-runs the effect and restarts the
  // timer, so the write lands only once typing actually stops.
  // Resolved from the owning PROJECT, not from the path alone. A project
  // moved out of `~/Documents/Overcli Projects/` keeps its `everyday` flag,
  // and used to keep the documents grid while silently losing auto-save.
  const autoSaves = useStore((s) => {
    const target = rootPath ?? path ?? '';
    if (!target) return false;
    const owner = s.projects.find((p) => isPathAtOrUnder(target, p.path));
    return owner ? isEverydayProject(owner) : false;
  });
  const checkpointProject = useStore((s) => s.checkpointProject);
  const [selection, setSelection] = useState<
    { from: number; to: number; text: string; lineCount: number } | null
  >(null);
  // A rewrite awaiting the user's decision is, by definition, undecided.
  // Auto-save exists to protect what they already chose; letting it commit a
  // pending proposal would remove the decision by timeout, which is the one
  // thing the review step exists to prevent.
  const [reviewPending, setReviewPending] = useState(false);
  /// Whether a HUMAN has typed in this file since it was opened. The idle
  /// checkpoint is a "you stopped working" marker; without this it fires for
  /// a file that was only ever looked at, and claims the agent's writes as
  /// the user's edit.
  const editedRef = useRef(false);
  // Offsets belong to one document. Preview mode never mounts CodeMirror, so
  // nothing would clear a selection made in the previous file — and the Ask
  // bar would splice a reply into the new one at the old one's offsets.
  useEffect(() => {
    setSelection(null);
    setDiskChange(null);
    editedRef.current = false;
  }, [path]);

  // "Ask" on a selection in the diff or the editor: quote it into whichever
  // composer is on screen, with the path and lines, and let the user type the
  // question. `readSelection` runs first and leaves where the text came from
  // here for `askAboutSelection` to use.
  const bodyRef = useRef<HTMLDivElement>(null);
  const askSourceRef = useRef<{ lines?: { from: number; to: number }; diff: boolean }>({ diff: false });
  const readSelection = (range: Range, fallback: string): string => {
    const elementOf = (n: Node) => (n instanceof Element ? n : n.parentElement);
    const diffLine = (n: Node) => elementOf(n)?.closest<HTMLElement>('[data-diff-line]') ?? null;
    const first = diffLine(range.startContainer);
    const last = diffLine(range.endContainer);
    if (first && last) {
      // Whole diff lines, markers and all: a +/- is half of what was asked.
      const from = Number(first.dataset.diffLine);
      const to = Number(last.dataset.diffLine);
      askSourceRef.current = { diff: true };
      return diffText.split('\n').slice(from, to + 1).join('\n');
    }
    // The editor draws only what's on screen, so the DOM holds part of a long
    // selection. CodeMirror's own report has all of it.
    if (selection && elementOf(range.commonAncestorContainer)?.closest('.cm-editor')) {
      const fromLine = content.slice(0, selection.from).split('\n').length;
      askSourceRef.current = {
        diff: false,
        lines: { from: fromLine, to: fromLine + selection.text.split('\n').length - 1 },
      };
      return selection.text;
    }
    askSourceRef.current = { diff: false };
    return fallback;
  };
  const askAboutSelection = (text: string) => {
    if (!path) return;
    const shown =
      rootPath && path.startsWith(`${rootPath.replace(/\/+$/, '')}/`)
        ? path.slice(rootPath.replace(/\/+$/, '').length + 1)
        : path;
    const { diff, lines } = askSourceRef.current;
    const name = fileName(path);
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
    seedActiveComposer(
      quoteForQuestion({ path: shown, text, lines, language: diff ? 'diff' : ext }),
    );
  };
  // A click on a change bar in the editor gutter: the same menu, holding
  // the diff for that change — what the lines were as well as what they are.
  const [changeRequest, setChangeRequest] = useState<{ text: string; rect: DOMRect } | null>(null);
  const onChangeClick = ({ fromLine, toLine, rect }: ChangeClick) => {
    const excerpt = diffExcerptForLines(diffText, fromLine, toLine);
    if (!excerpt) return;
    askSourceRef.current = { diff: true, lines: { from: fromLine, to: toLine } };
    setChangeRequest({ text: excerpt, rect });
  };

  // A restore rewrote the file on disk. Throw away the in-memory buffer and
  // force a re-read, exactly as the Revert button does. Gated on an actual
  // BUMP of the token, not merely its presence — `versionRestoreToken` never
  // resets, so keying off `path` too would re-fire this on every later tab
  // switch and wipe an unrelated file's unsaved buffer.
  const lastRestoreToken = useRef(versionRestoreToken);
  useEffect(() => {
    if (lastRestoreToken.current === versionRestoreToken) return;
    lastRestoreToken.current = versionRestoreToken;
    if (!path) return;
    clearFileDirty(path);
    dropBuffer(path);
    setRefreshToken((t) => t + 1);
  }, [versionRestoreToken, path, clearFileDirty]);

  const pathRef = useRef(path);
  useEffect(() => {
    pathRef.current = path;
  }, [path]);

  // Someone else wrote the file. Almost always the agent you just asked to
  // change it — which is exactly when a stale preview is worst, because the
  // whole point of having it open was to watch the document change.
  //
  // Rides the tree watcher the explorer already uses: it is refcounted per
  // root and debounced in main (see fileTreeWatch.ts), so taking a second
  // reference costs one ref and no extra fs watch. It reports only THAT the
  // root changed, not which file, so this re-reads on any change under the
  // root — cheap for one file, and the read is quiet.
  useEffect(() => {
    if (!rootPath) return;
    let watchedKey: string | null = null;
    let disposed = false;
    void window.overcli.invoke('fs:watchTree', rootPath).then((res) => {
      if (!res.ok) return; // no recursive watch here — the file stays as read
      if (disposed) {
        void window.overcli.invoke('fs:unwatchTree', rootPath);
        return;
      }
      watchedKey = res.key;
    });
    const unsub = window.overcli.onMainEvent((e) => {
      if (e.type === 'fileTreeChanged' && watchedKey && e.root === watchedKey) {
        // Unsaved edits beat disk, always: never reload over them. But don't
        // stay silent either. A pane quietly showing an old version is how
        // you end up debugging text the agent already replaced, so read disk
        // and, if it moved since the edits began, ask what to do.
        const current = pathRef.current;
        if (current && useStore.getState().dirtyFiles[current]) {
          void window.overcli
            .invoke('fs:readFile', { path: current, rootPath: rootPath ?? undefined })
            .then((res) => {
              if (disposed || pathRef.current !== current || !res.ok) return;
              if (diskMovedUnder(readDiskBaseline(current), res.content)) setDiskChange(res.content);
            });
          return;
        }
        setRefreshToken((t) => t + 1);
      }
    });
    return () => {
      disposed = true;
      unsub();
      if (watchedKey) void window.overcli.invoke('fs:unwatchTree', rootPath);
    };
  }, [rootPath]);

  useEffect(() => {
    if (!autoSaves || !dirty || !path || reviewPending) return;
    const timer = setTimeout(() => void save(), AUTO_SAVE_IDLE_MS);
    return () => clearTimeout(timer);
  }, [autoSaves, dirty, path, content, save, reviewPending]);

  // Capture a version once editing has genuinely stopped. Guarded on `dirty`
  // being false — i.e. the auto-save above already landed — so a checkpoint
  // never races the write it is meant to record.
  useEffect(() => {
    if (!autoSaves || dirty || reviewPending || !path || !rootPath) return;
    if (!editedRef.current) return;
    const timer = setTimeout(() => {
      void checkpointProject(rootPath, `Edited ${path.slice(path.lastIndexOf('/') + 1)}`);
    }, CHECKPOINT_IDLE_MS);
    return () => clearTimeout(timer);
  }, [autoSaves, dirty, reviewPending, path, rootPath, content, checkpointProject]);

  // Discard all uncommitted changes to the current file, back to HEAD.
  // Only offered on HEAD-based diffs (see `canRevert`) where "revert" is
  // unambiguous — destructive, so we confirm first. For a deleted file the
  // same checkout brings it back, so it's offered as "Restore" instead.
  const revertFile = useCallback(async () => {
    if (!diffTarget || reverting) return;
    const name = diffTarget.path.split('/').pop() || diffTarget.path;
    const prompt = missingFile
      ? `Restore ${name}?\n\nThis brings the deleted file back from HEAD.`
      : `Revert ${name}?\n\nThis discards all uncommitted changes to it and cannot be undone.`;
    if (!window.confirm(prompt)) {
      return;
    }
    setReverting(true);
    setError(null);
    try {
      const res = await window.overcli.invoke('git:restoreFile', {
        cwd: diffTarget.cwd,
        path: diffTarget.path,
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (path) {
        clearFileDirty(path);
        dropBuffer(path);
      }
      setRefreshToken((t) => t + 1);
    } finally {
      setReverting(false);
    }
  }, [diffTarget, reverting, missingFile, path, clearFileDirty]);

  /// Every edit in either editor. Stashes the text where a tab switch can
  /// find it again and flags the path dirty — the flag only on the first
  /// keystroke, since a store write per character would notify every
  /// subscriber in the app for nothing.
  const onEdit = useCallback(
    (v: string) => {
      editedRef.current = true;
      setContent(v);
      if (!path) return;
      for (const evicted of stashBuffer(path, v)) clearFileDirty(evicted);
      if (!dirty) markFileDirty(path);
    },
    [path, dirty, markFileDirty, clearFileDirty],
  );

  // Keyboard: Cmd/Ctrl+S or Cmd/Ctrl+Enter saves; Cmd/Ctrl+Shift+D
  // toggles between Diff and File modes (Preview is button-only).
  useEffect(() => {
    if (!path) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if ((e.key === 's' || e.key === 'S') && !e.shiftKey) {
        e.preventDefault();
        void save();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void save();
        return;
      }
      if ((e.key === 'd' || e.key === 'D') && e.shiftKey) {
        e.preventDefault();
        if (missingFile) return; // nothing to toggle to — the file is gone
        if (!diffable) return; // this file has no diff to toggle to
        setMode(mode === 'diff' ? 'edit' : 'diff');
        return;
      }
      // Tab navigation. ⌥⌘←/→ cycles (⌃Tab is CodeMirror's indent-with-tab
      // territory; ⌘W comes through the File menu as Close Tab), ⌘1-9 jumps by position.
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        selectAdjacentTab(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (!e.shiftKey && !e.altKey && e.key >= '1' && e.key <= '9') {
        const target = tabs[Number(e.key) - 1];
        if (!target) return;
        e.preventDefault();
        selectTab(target.path);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [path, mode, save, setMode, missingFile, diffable, tabs, selectTab, selectAdjacentTab]);

  // Dismiss the file menu on an outside click or Escape, matching the tab
  // strip's overflow menu below.
  const closeFileMenu = useCallback(() => setFileMenuOpen(false), []);
  // Beside a conversation (no override), the editor can move into a window
  // of its own as an explorer on the conversation's folder. The explorer and
  // the flow/worker panes pass an override and have their own way out.
  const popOutExplorer = useExplorerPopoutStore((s) => s.popOut);
  const fileScopeKey = useStore((s) => s.fileScopeKey);
  const canPopOut = !rootPathOverride && !!rootPath && !isPopoutWindow;
  useMenuDismiss(fileMenuOpen, closeFileMenu, fileMenuRef);

  // A new file closes the menu: it names the file it was opened on.
  useEffect(() => {
    setFileMenuOpen(false);
  }, [path]);

  // The folder icon (conversation header) and the project/workspace
  // Explore buttons now route through ExplorerPane, which owns its
  // own side-by-side tree+editor layout. FileEditorPane is the bare
  // editor view: it never embeds the tree itself.
  if (!path) {
    return (
      <div className="h-full flex items-center justify-center text-xs text-ink-faint">
        No file open. Click a path in a message to open it here.
      </div>
    );
  }
  // Offer Revert whenever the file has uncommitted changes to a tracked path
  // — `revertable`, asked of git directly. It used to be gated on the
  // conversation having no base branch, which hid the action for anything
  // started "from master" even while sitting on master with nothing but
  // working-tree edits. An agent run whose file is fully committed still
  // resolves to false and keeps the action away, which is the case the old
  // gate was reaching for.
  const canRevert =
    (mode === 'diff' || missingFile) &&
    !loading &&
    !error &&
    !!diffText.trim() &&
    !diffUntracked &&
    !!diffTarget &&
    revertable;
  return (
    <div className="flex flex-col h-full" data-file-editor>
      <div className="flex flex-col flex-1 min-h-0">
        {tabs.length > 1 && (
          <FileTabStrip
            tabs={tabs}
            activePath={path}
            dirtyFiles={dirtyFiles}
            onSelect={selectTab}
            onClose={requestCloseTab}
          />
        )}
        {/* The bar lives in a pane that is 320-540px wide (EDITOR_MIN and the
            default in ConversationPane) — never more. Two rules follow from
            that, and they are the whole design:

            1. NOTHING OPTIONAL SITS ON THE RIGHT. The right run is the mode
               group and the close button, forever, so the control you aim at
               most (and the only one with a shortcut) is at a constant x. It
               used to share that run with Revert and Save, which appear
               exactly when you switch to Diff — so the group moved out from
               under the cursor at the moment you were reaching for it.
            2. THE FILENAME IS THE MENU. Copy, Open, Download and Revert were
               four chips competing with the path for a left run that had no
               room for any of them. As a menu hung off the title they cost
               zero width, because the bar was already spending that space
               printing the path. A chevron after a name reads as "menu" in a
               way a lone ⋯ does not. */}
        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-card">
          <div className="min-w-0 flex items-center gap-2">
            <div ref={fileMenuRef} className="relative min-w-0">
              <button
                onClick={() => setFileMenuOpen((o) => !o)}
                title={path}
                aria-haspopup="menu"
                aria-expanded={fileMenuOpen}
                // Tinted with `ink`, not with a surface or card token. The
                // card tints (2-6% white) and even `surface-elevated`
                // (#2a2a33) stay dark on a #1c1c21 bar — the affordance has
                // to be visible before the pointer arrives, and those were
                // not. `ink` is the theme's contrast color, so `bg-ink/10` is
                // a pale wash in dark and a gray one in light: it reads as a
                // raised control in both without hardcoding a white tint that
                // would vanish on the light surface.
                // `max-w-full`: a button sizes to its content, and a no-wrap
                // title's content is the whole title — without the cap a long
                // worker heading ran out from under its ellipsis and beneath
                // the mode group instead of truncating.
                className={
                  'flex items-center gap-1.5 min-w-0 max-w-full -ml-1.5 px-1.5 py-0.5 rounded border shadow-sm text-xs text-ink ' +
                  (fileMenuOpen
                    ? 'bg-ink/[0.16] border-ink-faint'
                    : 'bg-ink/10 border-card-strong hover:bg-ink/[0.16] hover:border-ink-faint')
                }
              >
                <span className="truncate">{workerFileHeading ?? headerFileName}</span>
                <svg
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  className={
                    'shrink-0 w-3.5 h-3.5 text-ink-muted transition-transform ' +
                    (fileMenuOpen ? 'rotate-180' : '')
                  }
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M4.5 6.5 8 10l3.5-3.5" />
                </svg>
              </button>
              {fileMenuOpen && (
                <div
                  role="menu"
                  className="absolute left-0 top-full mt-1 min-w-[190px] bg-surface-elevated border border-card-strong rounded-lg shadow-xl z-50 py-1 text-xs"
                >
                  <FileActionItems
                    path={path}
                    missing={missingFile}
                    close={closeFileMenu}
                    beforeDownload={async () => {
                      if (dirty) await save();
                    }}
                    onError={setError}
                  />
                  {canPopOut && (
                    <FileMenuItem
                      label="Open in its own window"
                      hint="these tabs, with the folder's tree"
                      onClick={() => {
                        setFileMenuOpen(false);
                        if (rootPath) void popOutExplorer(rootPath, fileScopeKey);
                      }}
                    />
                  )}
                  {canRevert && (
                    <>
                      <div className="h-px bg-card my-1 mx-1.5" />
                      <FileMenuItem
                        danger
                        disabled={reverting}
                        label={
                          missingFile
                            ? reverting
                              ? 'Restoring…'
                              : 'Restore from HEAD'
                            : reverting
                              ? 'Reverting…'
                              : 'Revert to HEAD'
                        }
                        hint={
                          missingFile
                            ? 'bring this deleted file back'
                            : 'discard uncommitted changes'
                        }
                        onClick={() => {
                          // Closed before the confirm: the dialog is modal and
                          // an open menu behind it just sits there stale.
                          setFileMenuOpen(false);
                          void revertFile();
                        }}
                      />
                    </>
                  )}
                </div>
              )}
            </div>
            {missingFile && (
              <span
                title="This file is no longer on disk"
                className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-red-500/15 text-red-700 dark:text-red-200"
              >
                deleted
              </span>
            )}
            {dirty && (
              // Save is transient, so it belongs on the left, where new items
              // append rightward and the title absorbs the change by
              // truncating. On the right it would shove the mode group.
              <button
                onClick={() => void save()}
                title="Save (⌘S or ⌘↵)"
                className="shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded bg-accent text-surface hover:bg-accent-600"
              >
                Save
              </button>
            )}
            {autoSaves && !missingFile && (
              // Wording, not decoration: "Saved" alone would read as the
              // menu's "Saved to Downloads". Persistent rather than a flash —
              // the reassurance a non-engineer needs is "I don't have to save
              // this", which is true all the time, not only after a write.
              <span className="shrink-0 text-[10px] text-ink-faint">
                {reviewPending ? 'Waiting for you' : dirty ? 'Saving…' : 'All changes saved'}
              </span>
            )}
          </div>
          {/* `shrink-0`: without it both halves shrink together and the mode
              buttons ride up over the title. The left half is the side that
              can afford to give — its filename truncates. */}
          <div className="flex items-center gap-2 shrink-0">
            {/* Sentence case at 11.5px, not `text-xs uppercase tracking-wider`:
                the letter-spacing alone cost ~70px of a 540px bar, which is
                more than the four chips this header just retired. */}
            <div className="flex items-center text-[11.5px] font-medium rounded border border-card-strong overflow-hidden">
              {diffable && (
                <button
                  onClick={() => setMode('diff')}
                  title="Toggle Diff/File (⌘⇧D)"
                  className={
                    'px-2 py-1 ' +
                    (mode === 'diff' ? 'bg-accent text-surface' : 'text-ink hover:bg-card-strong')
                  }
                >
                  Diff
                </button>
              )}
              {previewable && !missingFile && !binaryPreview && (
                <button
                  onClick={() => setMode('split')}
                  title="Write on the left, see it rendered on the right"
                  className={
                    'px-2 py-1 ' +
                    (mode === 'split' ? 'bg-accent text-surface' : 'text-ink hover:bg-card-strong')
                  }
                >
                  Split
                </button>
              )}
              {previewable && (
                <button
                  onClick={() => setMode('preview')}
                  className={
                    'px-2 py-1 ' +
                    (mode === 'preview'
                      ? 'bg-accent text-surface'
                      : 'text-ink hover:bg-card-strong')
                  }
                >
                  Preview
                </button>
              )}
              <button
                onClick={() => setMode('edit')}
                disabled={missingFile}
                title={
                  missingFile
                    ? 'This file is no longer on disk — only the diff is available'
                    : 'Toggle Diff/File (⌘⇧D)'
                }
                className={
                  'px-2 py-1 disabled:opacity-40 disabled:cursor-not-allowed ' +
                  // A tab remembered as 'diff' on a file with no diff renders
                  // its source, so File is what's actually on screen.
                  ((mode === 'edit' || (mode === 'diff' && !diffable)) && !missingFile
                    ? 'bg-accent text-surface'
                    : 'text-ink hover:bg-card-strong')
                }
              >
                File
              </button>
            </div>
            <button
              onClick={closeFile}
              title={tabs.length > 1 ? 'Close the editor (all tabs)' : 'Close the editor'}
              className="text-xs px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-card-strong"
            >
              ✕
            </button>
          </div>
        </div>
        {diskChange !== null && (
          <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-card bg-amber-500/10 text-xs">
            <span className="text-amber-700 dark:text-amber-300 font-medium">Changed on disk.</span>
            <span className="text-ink-muted truncate">
              Something else saved this file while you had unsaved edits.
            </span>
            <button
              onClick={() => {
                if (!path) return;
                clearFileDirty(path);
                dropBuffer(path);
                setDiskChange(null);
                setRefreshToken((t) => t + 1);
              }}
              title="Discard your unsaved edits and load the version on disk"
              className="ml-auto shrink-0 text-[11px] font-medium px-2 py-0.5 rounded bg-accent text-surface hover:bg-accent-600"
            >
              Reload
            </button>
            <button
              onClick={() => {
                if (path) setDiskBaseline(path, diskChange);
                setDiskChange(null);
              }}
              title="Keep your edits. Saving will overwrite the version on disk."
              className="shrink-0 text-[11px] px-2 py-0.5 rounded border border-card-strong text-ink-muted hover:text-ink hover:bg-card-strong"
            >
              Keep mine
            </button>
          </div>
        )}
        <div ref={bodyRef} className="relative flex-1 min-h-0 overflow-auto">
          <SelectionMenu
            container={bodyRef}
            readText={readSelection}
            onAsk={askAboutSelection}
            request={changeRequest}
            askLabel="Ask about this"
          />
          {symbolNav && (
            <SymbolNavOverlay
              state={symbolNav}
              onPick={jumpToCandidate}
              onRefine={(symbol, line) => void refineSymbolNav(symbol, line)}
              onDismiss={() => {
                symbolNavSeq.current++;
                setSymbolNav(null);
              }}
            />
          )}
          {loading ? (
            <div className="p-4 text-xs text-ink-faint">Loading…</div>
          ) : blockedFile ? (
            <BlockedFilePanel path={path} message={error ?? 'This file cannot be previewed in Overcli.'} />
          ) : outsideFile ? (
            <BlockedFilePanel
              path={outsideFile}
              title="Outside this workspace"
              message="Overcli only shows files inside your projects, workspaces and worktrees. You can still open it in its default app or find it in Finder."
              showPath
            />
          ) : error ? (
            <div className="p-4 text-xs text-red-300">{error}</div>
          ) : missingFile ? (
            diffText.trim() ? (
              <>
                <div className="px-4 py-2 text-xs text-ink-muted border-b border-card">
                  This file was deleted. Showing the diff of what it contained.
                </div>
                <UnifiedDiffBody text={diffText} />
              </>
            ) : (
              <MissingFilePanel path={path} />
            )
          ) : mode === 'diff' && diffable ? (
            diffText.trim() ? (
              <UnifiedDiffBody text={diffText} />
            ) : (
              <div className="p-4 text-xs text-ink-faint">No changes against HEAD.</div>
            )
          ) : mode === 'split' && previewable && !missingFile ? (
            // One buffer, two views. `FilePreview` renders the in-memory
            // `content` rather than re-reading the file, so the right half
            // tracks typing on the left with no wiring between them.
            <div className="flex h-full min-h-0">
              <div className="flex-1 min-w-0 h-full overflow-hidden border-r border-card">
                <CodeMirrorEditor
                  content={content}
                  onChange={onEdit}
                  highlightRange={null}
                  language={detectLanguage(path)}
                  changedLines={changedLines}
                  revealKey={path}
                  onSymbolNavigate={(args) => void handleSymbolNavigate(args)}
                  onSelectionChange={setSelection}
                  onChangeClick={onChangeClick}
                />
              </div>
              <div className="flex-1 min-w-0 h-full overflow-auto">
                <FilePreview
                  path={path}
                  content={content}
                  artifact={artifactPreview}
                  rootPath={rootPath ?? undefined}
                />
              </div>
            </div>
          ) : mode === 'preview' && previewable ? (
            <FilePreview
              path={path}
              content={content}
              artifact={artifactPreview}
              rootPath={rootPath ?? undefined}
            />
          ) : binaryPreview ? (
            <div className="p-4 text-xs text-ink-faint">
              This artifact is not editable as text. Use Preview to inspect it, or Diff to review
              repository changes.
            </div>
          ) : largeTextPreview ? (
            <LargeTextViewer
              preview={largeTextPreview}
              path={path}
              onOpenExternal={() => window.overcli.invoke('fs:openPath', path)}
            />
          ) : USE_CODEMIRROR_EDITOR ? (
            <CodeMirrorEditor
              content={content}
              onChange={onEdit}
              highlightRange={highlight ? [highlight.startLine, highlight.endLine] : null}
              language={detectLanguage(path)}
              changedLines={changedLines}
              revealKey={path}
              onSymbolNavigate={(args) => void handleSymbolNavigate(args)}
              onSelectionChange={setSelection}
              onChangeClick={onChangeClick}
            />
          ) : (
            <Editor
              content={content}
              onChange={onEdit}
              highlightRange={highlight ? [highlight.startLine, highlight.endLine] : null}
              language={detectLanguage(path)}
            />
          )}
        </div>
        {/* Everyday projects, plus markdown anywhere. An engineer opening
            `runtime.ts` did not ask for a "rewrite this file" box under their
            source — whole-file LLM rewrites of code are what flows and agents
            are for — but a README is prose and the same ask applies. */}
        {(autoSaves || (path && isProseDocumentPath(path))) &&
          path &&
          !missingFile &&
          !binaryPreview &&
          (mode !== 'diff' || reviewPending) && (
          <AskToEditBar
            key={path}
            path={path}
            content={content}
            rootPath={rootPath ?? undefined}
            selection={selection}
            onPendingChange={setReviewPending}
            onKept={(instruction) => {
              // Checkpointing is an everyday-project mechanism. Never run
              // `git add -A && git commit` on a repo the user manages.
              if (!autoSaves || !rootPath) return;
              // Deferred past the auto-save timer so the version records the
              // rewrite rather than the state just before it.
              setTimeout(
                () => void checkpointProject(rootPath, `Rewrote ${path?.slice((path?.lastIndexOf('/') ?? -1) + 1)} — “${instruction}”`),
                AUTO_SAVE_IDLE_MS + 1500,
              );
            }}
            onRevised={onEdit}
          />
        )}
      </div>
    </div>
  );
});

/// "Make this shorter." A one-line ask at the foot of the document, on the
/// fast model, for the person who can read markdown but would rather not
/// write it.
///
/// The rewrite goes into the EDITOR BUFFER, never straight to disk. It then
/// behaves like any other unsaved edit: visible immediately, ⌘S to keep,
/// Diff to see what moved, and recoverable from the project's history if it
/// was saved and regretted. Writing the file behind the user's back would
/// make a bad rewrite indistinguishable from their own work.
function AskToEditBar({
  path,
  content,
  rootPath,
  selection,
  onPendingChange,
  onKept,
  onRevised,
}: {
  path: string;
  content: string;
  /// Project root, so the rewrite can be given the project's OTHER documents
  /// as context. The one-shot transport runs with tools disabled, so without
  /// this "add the course material to the brief" has nothing to work from.
  rootPath?: string;
  /// Live editor selection. When set, only this passage is sent for rewriting
  /// and the reply is spliced back by offset — the rest of the document is
  /// untouchable by construction rather than by asking the model nicely.
  ///
  /// Source pane only. Markdown and HTML previews render inside a sandboxed
  /// `srcDoc` iframe (`FilePreview.tsx`), and `window.getSelection()` in this
  /// document cannot see a selection made across that boundary — so scoping
  /// from the rendered half would need the frame to post its selection out,
  /// which means adding script to a document that is deliberately inert.
  selection?: { from: number; to: number; text: string; lineCount: number } | null;
  /// Lets the editor suppress auto-save while a proposal awaits a decision.
  onPendingChange?: (pending: boolean) => void;
  /// Fired when the user keeps a rewrite — the clearest "something finished"
  /// boundary there is, and the one a version most needs to mark.
  onKept?: (instruction: string) => void;
  onRevised: (next: string) => void;
}) {
  const [instruction, setInstruction] = useState('');
  const [lastInstruction, setLastInstruction] = useState('');
  const [status, setStatus] = useState<'idle' | 'running' | 'review'>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  /// The proposal, and the text it was computed against. Kept apart from the
  /// document: until the user keeps it, the editor buffer is untouched.
  const [proposal, setProposal] = useState<{ before: string; after: string } | null>(null);
  const [scoped, setScoped] = useState<{ from: number; to: number } | null>(null);
  /// Requests the user stopped. A turn already in flight may still resolve —
  /// the SDK transport has no cancel path at all — so the reply is dropped on
  /// arrival rather than trusted to never come.
  const abandoned = useRef(new Set<string>());
  const streamed = useStore((s) => (requestId ? s.documentRevisions[requestId] : undefined));
  const askAboutDocument = useStore((s) => s.askAboutDocument);
  // With no project at all there is no chat to open, so the door is hidden
  // rather than offered and ignored. Nor is there one in a popped-out window.
  const canAskAbout = useStore((s) => s.projects.length > 0) && !isPopoutWindow;
  const clearRevision = useStore((s) => s.clearDocumentRevision);

  useEffect(() => {
    onPendingChange?.(status !== 'idle');
  }, [status, onPendingChange]);

  const fileName = path.slice(path.lastIndexOf('/') + 1);
  const scopeLines = selection?.lineCount ?? 0;
  const useSelection = !!selection && selection.text.trim().length > 0;

  // Takes the id explicitly: reading it back off state here saw a stale
  // value on the success path, so the streamed text — a full copy of the
  // document — was never released.
  const reset = (next: 'idle' | 'review', id: string | null) => {
    setStatus(next);
    if (id) clearRevision(id);
    setRequestId(null);
  };

  const run = async () => {
    if (!canRun) return;
    const id = crypto.randomUUID();
    const before = content;
    const payload = useSelection ? selection!.text : before;
    const span = useSelection ? { from: selection!.from, to: selection!.to } : null;
    setScoped(span);
    setLastInstruction(instruction);
    setRequestId(id);
    setStatus('running');
    setProblem(null);
    const res = await window.overcli.invoke('fs:reviseDocument', {
      path,
      content: payload,
      instruction,
      rootPath,
      requestId: id,
      ...(useSelection ? { fullDocument: before } : {}),
    });
    // Stopped while it was in flight: the answer is no longer wanted, and
    // showing it would undo the user's decision to stop.
    if (abandoned.current.has(id)) {
      abandoned.current.delete(id);
      return;
    }
    if (!res.ok) {
      reset('idle', id);
      setProblem(res.error);
      return;
    }
    const after = span
      ? before.slice(0, span.from) + res.content + before.slice(span.to)
      : res.content;
    setProposal({ before, after });
    reset('review', id);
    setInstruction('');
  };

  const stop = () => {
    const id = requestId;
    setScoped(null);
    reset('idle', id);
    setInstruction(lastInstruction);
    if (!id) return;
    abandoned.current.add(id);
    void window.overcli.invoke('fs:cancelRevise', { requestId: id });
  };

  const keep = () => {
    if (proposal) onRevised(proposal.after);
    if (proposal) onKept?.(lastInstruction);
    setProposal(null);
    setScoped(null);
    setStatus('idle');
  };

  const undo = () => {
    setProposal(null);
    setScoped(null);
    setStatus('idle');
  };

  const tryAgain = () => {
    setProposal(null);
    setScoped(null);
    setStatus('idle');
    setInstruction(lastInstruction);
  };

  const unchanged = !!proposal && proposal.before === proposal.after;
  /// Also false during `review`: pressing Enter with a proposal on screen
  /// used to replace it with a fresh request, throwing away a suggestion the
  /// user had not decided on.
  const canRun = !!instruction.trim() && status === 'idle';
  /// The document moved under the proposal while the turn was running. We
  /// cannot merge the two — the model rewrote the text it was given — so the
  /// only honest options are to say so before replacing, or to walk away.
  const staleBase = !!proposal && proposal.before !== content;

  return (
    <div
      className="shrink-0 border-t border-card bg-surface-muted"
      onKeyDown={(e) => {
        if (status !== 'review') return;
        // ⌘Z is the reflex a panicking user reaches for. Claim it here or it
        // hits CodeMirror's history and unwinds the document itself.
        if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key === 'z')) {
          e.preventDefault();
          e.stopPropagation();
          undo();
        }
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          keep();
        }
      }}
    >
      {status === 'running' && (
        <div className="ml-3 mt-2 max-w-[680px] rounded-xl border border-card bg-surface-elevated overflow-hidden">
          <div className="px-3 py-2 text-xs font-medium text-ink">
            Writing a new version of {fileName}…
          </div>
          <div className="relative max-h-[96px] overflow-hidden border-t border-card px-3 py-2">
            {streamed ? (
              <pre className="font-mono text-[10.5px] text-ink-faint whitespace-pre-wrap">
                {streamed.slice(-1200)}
              </pre>
            ) : (
              <div className="font-mono text-[10.5px] text-ink-faint">Thinking…</div>
            )}
            <div className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-surface-elevated to-transparent" />
          </div>
          <div className="flex items-center gap-2 border-t border-card px-3 py-1.5">
            <span className="text-[10px] text-ink-faint flex-1">
              Your document hasn’t changed yet.
            </span>
            <button
              onClick={stop}
              className="rounded border border-card px-2 py-0.5 text-[10px] text-ink-muted hover:text-ink hover:bg-card-strong"
            >
              Stop
            </button>
          </div>
        </div>
      )}

      {status === 'review' && proposal && (
        <div className="ml-3 mt-2 max-w-[980px] rounded-xl border border-card bg-surface-elevated overflow-hidden">
          <div className="flex items-center gap-2 px-3 py-2">
            <span className="text-xs font-medium text-ink">Suggested edit</span>
            {scoped && (
              <span className="accent-soft rounded border px-1.5 py-0.5 text-[10px] text-accent">
                selected text only
              </span>
            )}
            <span className="text-[11px] text-ink-faint italic truncate ml-auto max-w-[45%]">
              “{lastInstruction}”
            </span>
          </div>
          {staleBase && !unchanged && (
            <div className="border-t border-card px-3 py-2 text-[11px] text-amber-300/90">
              You’ve edited this document since asking. Keeping the suggestion will replace what
              you typed — <span className="text-ink">Try again</span> to redo it against your
              current text instead.
            </div>
          )}
          {unchanged ? (
            <div className="border-t border-card px-3 py-2 text-[11px] text-ink-faint">
              Nothing changed. The document already reads that way.
            </div>
          ) : (
            <div className="border-t border-card max-h-[38vh] overflow-y-auto">
              <Diff oldText={proposal.before} newText={proposal.after} compact />
            </div>
          )}
          <div className="flex items-center gap-2 border-t border-card px-3 py-2">
            {unchanged ? (
              <button
                onClick={undo}
                className="rounded bg-accent px-2.5 py-1 text-[11px] font-medium text-surface hover:bg-accent-600"
              >
                OK
              </button>
            ) : (
              <>
                <button
                  onClick={keep}
                  className="rounded bg-accent px-2.5 py-1 text-[11px] font-medium text-surface hover:bg-accent-600"
                >
                  {staleBase ? 'Keep anyway' : 'Keep changes'}
                </button>
                <button
                  onClick={undo}
                  className="rounded border border-card px-2.5 py-1 text-[11px] text-ink-muted hover:text-ink hover:bg-card-strong"
                >
                  Undo it
                </button>
                <button
                  onClick={tryAgain}
                  className="px-1.5 py-1 text-[11px] text-ink-faint hover:text-ink"
                >
                  Try again
                </button>
                <span className="ml-auto text-[10px] text-ink-faint">⌘↵ keep · esc undo</span>
              </>
            )}
          </div>
        </div>
      )}

      {problem && (
        <div className="px-3 pt-2">
          <div className="text-[11px] text-red-400">
            Couldn’t finish that edit. Your document hasn’t changed.
          </div>
          <div className="text-[10px] text-ink-faint">{problem}</div>
        </div>
      )}

      {/* Full width of the pane, in every mode. An earlier version capped
          this in preview to match the rendered document's measure, which made
          the same file's bar change width depending on which tab you were on
          — a rule nobody asked for and everybody noticed. */}
      <div className="px-3 py-2">
        <div
          className={
            'flex items-center gap-2 rounded-xl border bg-surface pl-3 pr-1.5 py-2 transition-colors ' +
            (status === 'running'
              ? 'border-card-strong opacity-60'
              : 'border-card-strong hover:border-accent focus-within:border-accent')
          }
        >
          {useSelection && (
            <span className="accent-soft shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] text-accent">
              {scopeLines} selected line{scopeLines === 1 ? '' : 's'}
            </span>
          )}
          <input
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void run();
            }}
            disabled={status === 'running'}
            placeholder={
              useSelection
                ? 'Change just the selected text — “tighten this”'
                : 'Ask for a change — “make this shorter”'
            }
            // No `field` class: it is declared after @tailwind utilities and
            // outside a layer, so it outranks anything stacked on it — and its
            // border is the same colour as this bar. The wrapper owns the box.
            className="flex-1 min-w-0 bg-transparent outline-none text-[13px] text-ink placeholder-ink-muted disabled:opacity-60"
          />
          <button
            onClick={() => void run()}
            disabled={!canRun}
            // A fill change, not an opacity change. This button is disabled
            // most of the time, and a half-faded accent lozenge is the worst
            // of both; instead it is a quiet filled key that LIGHTS UP the
            // moment there is something to send.
            className={
              'shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ' +
              (canRun
                ? 'bg-accent text-surface hover:bg-accent-600'
                : 'bg-card-strong text-ink-muted cursor-not-allowed')
            }
          >
            Suggest edit <span className="opacity-60">↵</span>
          </button>
        </div>
        <div className="mt-1.5 flex items-center gap-2 px-1">
          <span className="text-[11px] text-ink-muted min-w-0 truncate flex-1">
            {useSelection ? 'Only the selected text changes.' : 'Changes the whole document.'}{' '}
            Nothing changes until you keep it.
          </span>
          {canAskAbout && (
            <button
              onClick={() => askAboutDocument(path)}
              className="shrink-0 rounded-lg border border-card-strong px-2.5 py-1 text-[11px] text-ink-muted hover:text-ink hover:bg-card-strong transition-colors"
            >
              Ask a question about this
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/// Tab strip above the editor header. Rendered only with more than one
/// file open, so a single-file view looks exactly as it did before tabs
/// existed and the narrow editor pane doesn't lose a row to a strip of one.
///
/// The header below still shows the full path of the active file, so tabs
/// stay short: name only, with one directory level when names collide.
///
/// Once the tabs outrun the pane the strip scrolls, and a scrolled-away tab
/// is unreachable by mouse (the scrollbar is hidden). Two things keep every
/// file in reach: the active tab is scrolled back into view whenever it
/// changes, and the count button on the right opens the full list.
function FileTabStrip({
  tabs,
  activePath,
  dirtyFiles,
  onSelect,
  onClose,
}: {
  tabs: FileTab[];
  activePath: string | null;
  dirtyFiles: Record<string, true>;
  onSelect: (path: string) => void;
  onClose: (path: string) => void;
}) {
  const labels = useMemo(() => tabLabels(tabs.map((t) => t.path)), [tabs]);
  const stripRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // ⌘1-9, ⌥⌘←/→ and clicks in the file tree all move the selection without
  // touching the strip's scroll offset, which would otherwise leave the tab
  // you just selected off screen.
  useEffect(() => {
    stripRef.current
      ?.querySelector<HTMLElement>('[data-active-tab="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activePath, tabs.length]);

  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', handler);
    return () => window.removeEventListener('mousedown', handler);
  }, [menuOpen]);

  return (
    <div className="flex items-stretch border-b border-card bg-surface-muted">
      <div ref={stripRef} className="flex items-stretch flex-1 min-w-0 overflow-x-auto no-scrollbar">
        {tabs.map((tab, i) => {
          const active = tab.path === activePath;
          const dirty = !!dirtyFiles[tab.path];
          return (
            <div
              key={tab.path}
              role="tab"
              aria-selected={active}
              data-active-tab={active ? 'true' : undefined}
              title={`${tab.path}${i < 9 ? `  (⌘${i + 1})` : ''}`}
              onMouseDown={(e) => {
                // Middle-click closes, matching every other tabbed editor.
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.path);
                  return;
                }
                if (e.button === 0 && !active) onSelect(tab.path);
              }}
              className={
                'group flex items-center gap-1.5 pl-2.5 pr-1.5 py-1.5 shrink-0 max-w-[200px] cursor-default border-r border-card text-xs ' +
                (active
                  ? 'bg-surface text-ink border-b-2 border-b-accent'
                  : 'text-ink-muted hover:bg-card-strong hover:text-ink')
              }
            >
              <span className="truncate">{labels[i]}</span>
              {dirty && (
                <span
                  title="Unsaved changes"
                  className="shrink-0 w-1.5 h-1.5 rounded-full bg-accent"
                />
              )}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.path);
                }}
                title="Close tab"
                className={
                  'shrink-0 w-4 h-4 leading-none rounded text-ink-faint hover:text-ink hover:bg-card-strong ' +
                  (active ? '' : 'opacity-0 group-hover:opacity-100')
                }
              >
                ✕
              </button>
            </div>
          );
        })}
      </div>
      <div ref={menuRef} className="relative shrink-0 flex items-stretch border-l border-card">
        <button
          onClick={() => setMenuOpen((o) => !o)}
          title={`${tabs.length} open files`}
          className="flex items-center gap-1 px-2 text-xs text-ink-muted hover:bg-card-strong hover:text-ink"
        >
          <span>{tabs.length}</span>
          <span className="text-[9px] opacity-70">▾</span>
        </button>
        {menuOpen && (
          <div className="absolute right-0 top-full mt-1 min-w-[260px] max-w-[460px] max-h-[60vh] overflow-y-auto bg-surface-elevated border border-card-strong rounded-lg shadow-xl z-50 py-1 text-xs">
            {tabs.map((tab, i) => {
              const active = tab.path === activePath;
              return (
                <div
                  key={tab.path}
                  className={
                    'group flex items-center gap-2 px-2.5 py-1.5 cursor-default ' +
                    (active ? 'bg-card-strong text-ink' : 'text-ink-muted hover:bg-card-strong')
                  }
                  onMouseDown={(e) => {
                    if (e.button !== 0) return;
                    onSelect(tab.path);
                    setMenuOpen(false);
                  }}
                >
                  <span className="flex-1 min-w-0 truncate" title={tab.path}>
                    <span className="text-ink">{fileName(tab.path)}</span>
                    <span className="text-ink-faint"> {dirName(tab.path)}</span>
                  </span>
                  {i < 9 && <span className="shrink-0 text-ink-faint">⌘{i + 1}</span>}
                  {!!dirtyFiles[tab.path] && (
                    <span
                      title="Unsaved changes"
                      className="shrink-0 w-1.5 h-1.5 rounded-full bg-accent"
                    />
                  )}
                  <button
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClose(tab.path);
                    }}
                    title="Close tab"
                    className="shrink-0 w-4 h-4 leading-none rounded text-ink-faint hover:text-ink hover:bg-card opacity-0 group-hover:opacity-100"
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/// Floating status/picker for a Cmd-click go-to-definition lookup.
///
/// Rendered as the scroller's first child inside a zero-height `sticky`
/// wrapper, so it stays pinned to the top-right of the *visible* editor
/// area instead of scrolling away with the document — and contributes no
/// layout height, so the code underneath doesn't shift when it appears.
function SymbolNavOverlay({
  state,
  onPick,
  onRefine,
  onDismiss,
}: {
  state: SymbolNavState;
  onPick: (candidate: SymbolCandidate) => void;
  onRefine: (symbol: string, line: number) => void;
  onDismiss: () => void;
}) {
  return (
    <div className="sticky top-0 z-20 h-0">
      <div className="absolute right-3 top-3 w-80 rounded-lg border border-card-strong bg-surface shadow-lg">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-card">
          <span className="font-mono text-xs text-ink truncate">{state.symbol}</span>
          <span className="ml-auto shrink-0">
            <button
              onClick={onDismiss}
              className="text-xs px-1.5 rounded text-ink-faint hover:text-ink hover:bg-card-strong"
            >
              ✕
            </button>
          </span>
        </div>
        {state.status === 'loading' && (
          <div className="px-3 py-2 text-xs text-ink-faint">Finding definition…</div>
        )}
        {state.status === 'error' && (
          <div className="px-3 py-2 text-xs text-ink-muted">{state.error}</div>
        )}
        {state.status === 'choose' && (
          <>
            <div className="flex items-baseline gap-2 px-3 pt-2">
              <span className="text-[11px] uppercase tracking-wider text-ink-faint">
                {state.candidates.length} candidates
              </span>
              {state.refinable && (
                <button
                  onClick={() => onRefine(state.symbol, state.line)}
                  disabled={state.refining}
                  title="Ask a fast model to pick the definition (takes a few seconds)"
                  className="ml-auto text-[11px] px-1.5 py-0.5 rounded border border-card text-ink-faint hover:text-ink hover:bg-card-strong disabled:opacity-50"
                >
                  {state.refining ? 'Refining…' : 'Refine'}
                </button>
              )}
            </div>
            <div className="max-h-64 overflow-auto py-1">
              {state.candidates.map((candidate) => (
                <button
                  key={`${candidate.absolutePath}:${candidate.line}`}
                  onClick={() => onPick(candidate)}
                  className="block w-full text-left px-3 py-1.5 hover:bg-card-strong"
                >
                  <div className="text-xs text-ink truncate">
                    {candidate.path}
                    <span className="text-ink-faint">:{candidate.line}</span>
                  </div>
                  <div className="font-mono text-[11px] text-ink-muted truncate">
                    {candidate.snippet}
                  </div>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/// Shown when the open path isn't on disk *and* git has no deletion diff for
/// it — the file was deleted in an earlier commit, the path is stale, or a
/// bare name from chat matched nothing in scope. Don't claim "deleted": the
/// agent may simply have named a file that never existed here.
function MissingFilePanel({ path }: { path: string }) {
  return (
    <div className="h-full min-h-0 bg-surface-muted p-4">
      <div className="max-w-xl border border-card-strong bg-surface rounded-lg p-4">
        <div className="text-[11px] uppercase tracking-wider text-ink-faint">File not on disk</div>
        <div className="mt-1 text-sm font-semibold text-ink truncate">
          {path.split(/[/\\]/).pop() ?? path}
        </div>
        <div className="mt-3 text-xs text-ink-muted leading-relaxed">
          Overcli couldn't find this file. It may have been deleted, or it lives somewhere this
          conversation's projects don't cover. If it was committed, its contents are still in git
          history.
        </div>
        <div className="mt-3 text-[11px] text-ink-faint font-mono break-all">{path}</div>
      </div>
    </div>
  );
}

function BlockedFilePanel({
  path,
  message,
  title = 'Preview unavailable',
  showPath = false,
}: {
  path: string;
  message: string;
  title?: string;
  showPath?: boolean;
}) {
  const [openError, setOpenError] = useState<string | null>(null);
  return (
    <div className="h-full min-h-0 bg-surface-muted p-4">
      <div className="max-w-xl border border-card-strong bg-surface rounded-lg p-4">
        <div className="text-[11px] uppercase tracking-wider text-ink-faint">{title}</div>
        <div className="mt-1 text-sm font-semibold text-ink truncate">{path.split(/[/\\]/).pop() ?? path}</div>
        <div className="mt-3 text-xs text-ink-muted leading-relaxed">{message}</div>
        {showPath && <div className="mt-3 text-[11px] text-ink-faint font-mono break-all">{path}</div>}
        <div className="mt-4 flex items-center gap-2">
          <button
            onClick={async () => {
              setOpenError(null);
              const res = await window.overcli.invoke('fs:openPath', path);
              if (!res.ok) setOpenError(res.error);
            }}
            className="text-xs font-medium px-3 py-1.5 rounded bg-accent text-surface hover:bg-accent-600"
          >
            Open
          </button>
          <button
            onClick={() => window.overcli.invoke('fs:openInFinder', path)}
            className="text-xs px-3 py-1.5 rounded border border-card-strong text-ink-muted hover:text-ink hover:bg-card-strong"
          >
            Reveal in Finder
          </button>
        </div>
        {openError && <div className="mt-3 text-xs text-red-300">{openError}</div>}
      </div>
    </div>
  );
}

function LargeTextViewer({
  preview,
  path,
  onOpenExternal,
}: {
  preview: LargeTextPreview;
  path: string;
  onOpenExternal: () => void;
}) {
  const safeContent = useMemo(() => clampLongLines(preview.content, 2000), [preview.content]);
  return (
    <div className="h-full min-h-0 flex flex-col bg-surface-muted">
      <div className="px-3 py-2 border-b border-card text-xs text-ink-muted flex items-center justify-between gap-3">
        <span className="truncate">
          Previewing first {formatBytes(preview.previewBytes)} of {formatBytes(preview.totalBytes)}
          {preview.truncated ? ' · truncated' : ''}
        </span>
        <button
          onClick={onOpenExternal}
          className="shrink-0 px-2 py-1 rounded border border-card-strong hover:bg-card-strong text-ink-muted hover:text-ink"
        >
          Open
        </button>
      </div>
      <pre
        className="m-0 flex-1 overflow-auto p-3 text-[12px] leading-relaxed font-mono text-ink-muted whitespace-pre"
        title={path}
      >
        {safeContent}
      </pre>
    </div>
  );
}

function clampLongLines(content: string, maxChars: number): string {
  return content
    .split('\n')
    .map((line) => (line.length > maxChars ? `${line.slice(0, maxChars)} … [line truncated]` : line))
    .join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function Editor({
  content,
  onChange,
  highlightRange,
  language,
}: {
  content: string;
  onChange: (v: string) => void;
  highlightRange: [number, number] | null;
  language: string | null;
}) {
  const lines = content.split('\n');
  // Pull range endpoints out so the memo key below stays primitive —
  // the parent recreates the `highlightRange` tuple on every render,
  // which would otherwise bust the highlight cache on every keystroke.
  const rangeStart = highlightRange?.[0] ?? null;
  const rangeEnd = highlightRange?.[1] ?? null;

  // hljs.highlightAuto on a multi-KB file is ~50–150ms of synchronous
  // work — running it on every keystroke is what makes typing feel
  // laggy. Instead, debounce a "settled" content snapshot that the
  // expensive highlighter consumes, and render plain (escaped) text
  // in the overlay between keystrokes. The textarea text is
  // transparent, so the overlay is what the user actually sees; the
  // escaped fallback is cheap and renders instantly with each
  // keystroke, then the colored version swaps in once typing pauses.
  const [settledContent, setSettledContent] = useState(content);
  useEffect(() => {
    const t = setTimeout(() => setSettledContent(content), 60);
    return () => clearTimeout(t);
  }, [content]);

  const highlightedHtml = useMemo(
    () =>
      highlightContent(
        settledContent,
        language,
        rangeStart != null && rangeEnd != null ? [rangeStart, rangeEnd] : null,
      ),
    [settledContent, language, rangeStart, rangeEnd],
  );

  // While the user is mid-keystroke (content has changed but the
  // debounced settledContent hasn't caught up yet), show a
  // plain-escaped version of the live content so the visible text
  // matches the textarea exactly. Once typing pauses, swap to the
  // syntax-highlighted version.
  const displayHtml =
    content === settledContent
      ? highlightedHtml
      : plainEscapedContent(
          content,
          rangeStart != null && rangeEnd != null ? [rangeStart, rangeEnd] : null,
        );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);

  // The textarea and the highlight `<pre>` are independent layers, so
  // horizontal scrolling inside the textarea (long lines, no wrap)
  // would otherwise leave the overlay frozen and the caret would drift
  // off the rendered tokens. Mirror scrollLeft into the pre — which is
  // overflow-hidden — so the two scroll as one. Vertical scrolling
  // lives on the outer container (textarea grows to content height),
  // so we don't need to sync scrollTop.
  const handleScroll = (e: ReactUIEvent<HTMLTextAreaElement>) => {
    const pre = preRef.current;
    if (!pre) return;
    pre.scrollLeft = e.currentTarget.scrollLeft;
  };

  // Tab in a plain textarea moves focus to the next focusable element,
  // which is unusable for code editing. Insert a literal tab at the
  // selection and keep the caret one position to the right of it.
  // We deliberately don't handle Shift+Tab (would need to find and
  // remove indentation) — that's a worthwhile follow-up but more code
  // than fits the scope here.
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Tab' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const next = content.slice(0, start) + '\t' + content.slice(end);
    onChange(next);
    // React hasn't re-rendered yet, so the textarea's value is still
    // the old string. Restore the caret after the value prop flushes —
    // setting selectionStart/End on the stale value would land in the
    // wrong place.
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.selectionStart = node.selectionEnd = start + 1;
    });
  };

  // leading-[18px] is load-bearing and must match the pixel line-height
  // pinned on `.editor-overlay` and `.editor-pane-textarea` in
  // styles.css. We use a px value (not unitless 1.5) because Chromium
  // rounds subpixel line-heights differently for <pre> vs <textarea>,
  // which makes selections drift further off the rendered text the
  // lower in the file you scroll. The wrapper value here drives the
  // line-numbers column; the overlay/textarea pull theirs from CSS.
  return (
    <div className="flex text-[12px] font-mono leading-[18px]">
      <div className="select-none text-right pr-2 pt-2 text-ink-faint sticky left-0 bg-surface-muted min-w-[3.5em]">
        {lines.map((_, i) => {
          const ln = i + 1;
          const inRange = highlightRange && ln >= highlightRange[0] && ln <= highlightRange[1];
          return (
            <div key={ln} className={inRange ? 'text-accent' : ''}>
              {ln}
            </div>
          );
        })}
      </div>
      <div className="flex-1 relative">
        <pre
          ref={preRef}
          aria-hidden
          className="editor-overlay absolute inset-0 pt-2 px-2 m-0 pointer-events-none whitespace-pre overflow-hidden"
          dangerouslySetInnerHTML={{ __html: displayHtml }}
        />
        <textarea
          ref={textareaRef}
          value={content}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onScroll={handleScroll}
          spellCheck={false}
          className="editor-pane-textarea relative w-full min-h-full bg-transparent text-transparent caret-ink select-text outline-none whitespace-pre resize-none"
          style={{ minHeight: `${lines.length * 18}px` }}
        />
      </div>
    </div>
  );
}

/// Cheap mid-typing fallback for the overlay. The textarea text is
/// transparent so the user only sees what the overlay renders —
/// while the (expensive) hljs pass is being debounced, this provides
/// a per-keystroke render of the live content with no tokenization.
/// `<` is the only thing we need to escape for `<pre>` to display
/// raw source faithfully; `&` etc. would only matter if our own
/// row wrapper introduced entities, and it doesn't.
function plainEscapedContent(content: string, highlightRange: [number, number] | null): string {
  const escaped = content.replace(/</g, '&lt;');
  if (!highlightRange) return escaped;
  const [start, end] = highlightRange;
  return escaped
    .split('\n')
    .map((line, i) => {
      const ln = i + 1;
      if (ln >= start && ln <= end) {
        return `<span style="display:inline-block;width:100%;background:rgba(124,139,255,0.1)">${line}</span>`;
      }
      return line;
    })
    .join('\n');
}

function highlightContent(content: string, language: string | null, highlightRange: [number, number] | null): string {
  let html: string;
  try {
    if (language && hljs.getLanguage(language)) {
      html = hljs.highlight(content, { language, ignoreIllegals: true }).value;
    } else {
      html = hljs.highlightAuto(content).value;
    }
  } catch {
    html = content.replace(/</g, '&lt;');
  }
  if (!highlightRange) return html;
  const lines = html.split('\n');
  const [start, end] = highlightRange;
  return lines
    .map((line, i) => {
      const ln = i + 1;
      if (ln >= start && ln <= end) {
        return `<span style="display:inline-block;width:100%;background:rgba(124,139,255,0.1)">${line}</span>`;
      }
      return line;
    })
    .join('\n');
}

/// Extension → hljs language id map. Lives here so bookkeeping stays next
/// to where we consume it; any extension not in the map falls back to
/// `hljs.highlightAuto()` which guesses from content.
const LANGUAGE_BY_EXT: Record<string, string> = {
  // JS / TS family
  ts: 'typescript', tsx: 'typescript', cts: 'typescript', mts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  // Systems
  rs: 'rust', go: 'go', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', hh: 'cpp',
  cs: 'csharp', m: 'objectivec', mm: 'objectivec',
  swift: 'swift', kt: 'kotlin', kts: 'kotlin', scala: 'scala',
  java: 'java', groovy: 'groovy',
  // Scripting
  py: 'python', rb: 'ruby', php: 'php', pl: 'perl', lua: 'lua',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
  ps1: 'powershell', psm1: 'powershell',
  // Config / data — properties/ini/toml all key=value and the legacy
  // `properties` stream mode tokenizes any of them well enough.
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini',
  properties: 'ini', conf: 'ini', cfg: 'ini',
  xml: 'xml', svg: 'xml', plist: 'xml',
  env: 'ini', 'env.local': 'ini',
  // Web
  html: 'html', htm: 'html', css: 'css', scss: 'scss', sass: 'scss', less: 'less',
  vue: 'xml', svelte: 'xml',
  // Docs
  md: 'markdown', mdx: 'markdown', markdown: 'markdown',
  // DB / data query
  sql: 'sql', graphql: 'graphql', gql: 'graphql',
  // Build / infra
  dockerfile: 'dockerfile', tf: 'terraform', hcl: 'hcl',
  makefile: 'makefile', mk: 'makefile', cmake: 'cmake',
  // Misc
  r: 'r', dart: 'dart', ex: 'elixir', exs: 'elixir', erl: 'erlang',
  hs: 'haskell', clj: 'clojure', cljs: 'clojure',
  proto: 'protobuf',
};

function detectLanguage(path: string): string | null {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  // Special-case extensionless filenames the lookup wouldn't catch.
  if (name === 'dockerfile') return 'dockerfile';
  if (name === 'makefile') return 'makefile';
  if (name === 'cmakelists.txt') return 'cmake';
  const ext = name.includes('.') ? name.split('.').pop()! : '';
  return LANGUAGE_BY_EXT[ext] ?? null;
}

/// Workspace conversations show paths like "<member>/src/foo.ts" — the
/// ChangesBar prefix matches the symlink name under the workspace root.
/// Strip it to get a cwd that's a real git repo; the remaining path is
/// what `git diff` wants. `baseBranch` is the ref the caller should
/// diff against — each workspace member carries its own base, so we
/// attach it when we match a member prefix.
export function resolveDiffTarget(
  path: string | null,
  rootPath: string | null,
  members: Array<{
    name: string;
    path: string;
    projectPath?: string | null;
    baseBranch?: string | null;
    baselineCommit?: string | null;
  }> | null,
  convBaseBranch: string | null,
  convBaselineCommit?: string | null,
): {
  cwd: string;
  path: string;
  baseBranch: string | null;
  baselineCommit: string | null;
} | null {
  if (!path || !rootPath) return null;
  if (members && members.length > 0) {
    for (const m of members) {
      const namePrefix = `${m.name}/`;
      if (path.startsWith(namePrefix)) {
        return {
          cwd: m.path,
          path: path.slice(namePrefix.length),
          baseBranch: m.baseBranch ?? null,
          baselineCommit: m.baselineCommit ?? null,
        };
      }
      // Tool output often emits absolute paths; reverse-map them onto
      // the owning member so the diff runs in the real repo (and against
      // the member's base branch) instead of the workspace symlink root.
      // Three forms have to be matched:
      //   - `<root>/<member>/…` — the path AS THE USER SEES IT, threaded
      //     through the workspace/coordinator symlink. This is what the
      //     ChangesBar hands us when a row is clicked, and without it we
      //     fell through to the `rootPath` branch below and ran git in
      //     the symlink dir (not a repo) — `Could not access 'HEAD'`.
      //   - the member's worktree path.
      //   - the original project path — agents sometimes emit the
      //     upstream-repo path even when they edit through a worktree.
      const candidates = [`${rootPath}/${m.name}`, m.path, m.projectPath ?? null].filter(
        (p): p is string => !!p,
      );
      for (const root of candidates) {
        if (isPathAtOrUnder(path, root)) {
          return {
            cwd: m.path,
            path: path === root ? '.' : path.slice(root.length + 1),
            baseBranch: m.baseBranch ?? null,
            baselineCommit: m.baselineCommit ?? null,
          };
        }
      }
    }
  }
  // An ABSOLUTE path that matched no member and doesn't live under the root
  // has no diff to show: git would be run in `rootPath` against a file
  // outside it and answer `fatal: … is outside repository`, which we then
  // rendered as if it were the diff. Scratchpad artifacts, /tmp files and
  // anything opened from another project all land here. Returning null is
  // what hides the Diff tab — and it costs nothing, because this is a string
  // comparison on data we already have, not a git call.
  //
  // Only absolute paths can be judged this way. A RELATIVE path is already
  // repo-relative (that's the form git wants) and stays on the happy path.
  if (path.startsWith('/') && !isPathAtOrUnder(path, rootPath)) return null;
  const rel =
    path === rootPath ? '.' : isPathUnder(path, rootPath) ? path.slice(rootPath.length + 1) : path;
  return {
    cwd: rootPath,
    path: rel,
    baseBranch: convBaseBranch,
    baselineCommit: convBaselineCommit ?? null,
  };
}

function resolveWorkspaceMembers(
  convId: string | null,
  workspaces: Array<{
    projectIds: string[];
    rootPath?: string;
    conversations?: Array<{
      id: string;
      worktreePath?: string;
      workspaceAgentMemberIds?: string[];
    }>;
  }>,
  projects: Array<{
    id: string;
    name: string;
    path: string;
    conversations: Array<{
      id: string;
      worktreePath?: string;
      baseBranch?: string | null;
      checkedOutLocally?: boolean;
    }>;
  }>,
  rootPathFallback: string | null,
): Array<{
  name: string;
  path: string;
  projectPath?: string | null;
  baseBranch?: string | null;
  baselineCommit?: string | null;
}> | null {
  for (const w of workspaces) {
    const c = convId ? (w.conversations ?? []).find((x) => x.id === convId) : null;
    // Match by convId first (regular workspace convs), then fall back to
    // rootPath (flow runs whose projectPath is the workspace symlink dir
    // but whose convId isn't part of the workspace's conversation list).
    if (!c && (!rootPathFallback || w.rootPath !== rootPathFallback)) continue;
    if (c?.worktreePath) return null;
    // Coordinator: map symlinks to member WORKTREES so the diff view
    // runs git from the right repo. Use the same project-name + numeric
    // suffix dedup that `ensureCoordinatorSymlinkRoot` uses on disk.
    if (c?.workspaceAgentMemberIds?.length) {
      const out: Array<{
        name: string;
        path: string;
        projectPath?: string | null;
        baseBranch?: string | null;
      }> = [];
      const used = new Set<string>();
      for (const memberId of c.workspaceAgentMemberIds) {
        for (const proj of projects) {
          const member = proj.conversations.find((x) => x.id === memberId);
          if (!member) continue;
          // Live members route through the worktree; once checked out
          // locally, the worktree is gone but the project repo is on the
          // agent's branch — diff against the project path instead so we
          // run git from a real repo, not the removed worktree dir.
          const memberPath =
            member.worktreePath ?? (member.checkedOutLocally ? proj.path : null);
          if (!memberPath) continue;
          let name = proj.name;
          let i = 2;
          while (used.has(name)) {
            name = `${proj.name}-${i}`;
            i += 1;
          }
          used.add(name);
          out.push({
            name,
            path: memberPath,
            projectPath: proj.path ?? null,
            baseBranch: member.baseBranch ?? null,
          });
          break;
        }
      }
      return out;
    }
    const projs = w.projectIds
      .map((pid) => projects.find((p) => p.id === pid))
      .filter((p): p is NonNullable<typeof p> => !!p && !!p.path)
      .map((p) => ({ name: p.name, path: p.path }));
    return workspaceSymlinkNames(projs);
  }
  return null;
}
