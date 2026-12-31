import { useStore } from '../store';
import { SettingsSheet } from './sheets/SettingsSheet';
import { DebugSheet } from './sheets/DebugSheet';
import { AboutSheet } from './sheets/AboutSheet';
import { CapabilitiesSheet } from './sheets/CapabilitiesSheet';
import { NewAgentSheet } from './sheets/NewAgentSheet';
import { NewWorkspaceSheet } from './sheets/NewWorkspaceSheet';
import { FolderOfReposSheet } from './sheets/FolderOfReposSheet';
import { NewEverydayProjectSheet } from './sheets/NewEverydayProjectSheet';
import { EverydayConversionSheet } from './sheets/EverydayConversionSheet';
import { NewDocumentSheet } from './sheets/NewDocumentSheet';
import { VersionsSheet } from './sheets/VersionsSheet';
import { EditWorkspaceSheet } from './sheets/EditWorkspaceSheet';
import { NewWorkspaceAgentSheet } from './sheets/NewWorkspaceAgentSheet';
import { NewColosseumSheet } from './sheets/NewColosseumSheet';
import { ColosseumCompareSheet } from './sheets/ColosseumCompareSheet';
import { FileFinderSheet } from './sheets/FileFinderSheet';
import { QuickSwitcherSheet } from './sheets/QuickSwitcherSheet';
import { FlowLaunchSheet } from './sheets/FlowLaunchSheet';
import { ShortcutsHelpSheet } from './sheets/ShortcutsHelpSheet';
import { SetupSheet } from './sheets/SetupSheet';
import { BasicsSheet } from './sheets/BasicsSheet';
import { GuideSheet } from './sheets/GuideSheet';
import { WhatsNewSheet } from './sheets/WhatsNewSheet';
import { WorktreeDiffSheet } from './sheets/WorktreeDiffSheet';
import { ProjectDiffSheet } from './sheets/ProjectDiffSheet';
import { WorkspaceDiffSheet } from './sheets/WorkspaceDiffSheet';
import { WorkspaceAgentReviewSheet } from './sheets/WorkspaceAgentReviewSheet';
import { FlowRunReviewSheet } from './sheets/FlowRunReviewSheet';
import { ArchiveConversationSheet } from './sheets/ArchiveConversationSheet';
import { ArchiveAllSheet } from './sheets/ArchiveAllSheet';
import { CleanupSheet } from './sheets/CleanupSheet';
import { ShiftReaderSheet } from './workers/ShiftReaderSheet';
import { ShiftWorkSheet } from './sheets/ShiftWorkSheet';

/// The diff sheets need much more horizontal room than everything else
/// (sidebar + full-width diff body), so we widen the container frame
/// based on sheet type. Anything else keeps the default 680px shell.
const WIDE_SHEETS = new Set<string>([
  // Debug is wide for the Timing tab: a turn row carries a prompt, a
  // model/tool bar and a run of token counters on one line, which the
  // default 680px shell truncates into uselessness.
  'debug',
  'worktreeDiff',
  'projectDiff',
  'workspaceDiff',
  'workspaceAgentReview',
  'flowRunReview',
  'colosseumCompare',
  // Cleanup lists grouped worktrees with branch, path, age and size on one
  // line; the default 680px shell truncates the path into uselessness.
  'cleanup',
  'capabilities',
  // A planning turn is a document. The whole point of opening it here is the
  // room the desk could not give it.
  'shiftReader',
  // A diff surface like the rest of them — same two-pane layout, same need
  // for room.
  'shiftWork',
  // Version diffs need the same room the other diff surfaces get.
  'versions',
]);

/// Sheets that already render as their own floating card. They get the
/// backdrop and the centring, but no surface/border/shadow of ours —
/// otherwise the result is a panel inside a panel, with the host's fixed
/// frame stranding dead space around a short piece of content.
const BARE_SHEETS = new Set<string>(['flowLaunch']);

export function SheetHost() {
  const sheet = useStore((s) => s.activeSheet);
  const close = useStore((s) => s.openSheet);
  if (!sheet) return null;
  if (BARE_SHEETS.has(sheet.type)) {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
        onClick={() => close(null)}
      >
        <div className="w-full max-w-[720px]" onClick={(e) => e.stopPropagation()}>
          {sheet.type === 'flowLaunch' && <FlowLaunchSheet flowId={sheet.flowId} target={sheet.target} />}
        </div>
      </div>
    );
  }
  const wide = WIDE_SHEETS.has(sheet.type);
  const isDebug = sheet.type === 'debug';
  // About sits between the two tiers: wider than the default shell so the
  // feature grids and flows showcase have room to breathe, but height stays
  // content-driven (max-h) rather than locked to the viewport.
  const isAbout = sheet.type === 'about';
  // The palette sits a tier below About: it needs room for a title, an
  // owner subtitle, a type tag and a status pill on one line, which 680px
  // truncates into uselessness. Height is fixed so the frame doesn't jump
  // as results narrow while typing.
  const isPalette = sheet.type === 'quickSwitcher';
  // Settings outgrew the default 680px shell: a 160px nav rail plus a label
  // column left the controls around 360px, which wrapped every help line and
  // truncated URL and path fields into uselessness. Height is fixed rather
  // than max-h so the frame doesn't jump between a two-row pane and a long
  // one as you move down the rail.
  const isSettings = sheet.type === 'settings';
  // The two help sheets are About's smaller siblings: a hero band, cards and
  // a specimen panel all need more than the default 680px, which squeezed the
  // concept grid into one column and wrapped every term onto four lines.
  const isHelp = sheet.type === 'basics' || sheet.type === 'setup';
  // The guide has a nav rail beside long pages; a fixed height keeps the
  // frame still as you move between a short page and a long one.
  const isGuide = sheet.type === 'guide';
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={() => close(null)}
    >
      <div
        className={
          'bg-surface-elevated rounded-lg shadow-2xl border border-card-strong w-full overflow-hidden flex flex-col ' +
          // Wide sheets (diff viewers, colosseum compare, bulk actions)
          // get a fixed height/width so the frame doesn't snap between
          // tall and short whenever the diff under-fills it. Narrow
          // sheets keep `max-h` since their content varies more
          // legitimately (a short About vs. a long Settings).
          (wide
            ? isDebug
              ? 'max-w-[1240px] max-h-[88vh]'
              : 'max-w-[1240px] h-[88vh]'
            : isAbout
              ? 'max-w-[1040px] max-h-[90vh]'
              : isGuide
                ? 'max-w-[1080px] h-[86vh]'
              : isHelp
                ? 'max-w-[900px] max-h-[86vh]'
                : isSettings
                ? 'max-w-[940px] max-h-[88vh]'
                : isPalette
                  ? 'max-w-[760px] h-[560px] max-h-[78vh]'
                  : 'max-w-[680px] max-h-[80vh]')
        }
        onClick={(e) => e.stopPropagation()}
      >
        {sheet.type === 'settings' && <SettingsSheet initialSection={sheet.section} />}
        {sheet.type === 'debug' && <DebugSheet />}
        {sheet.type === 'about' && <AboutSheet />}
        {sheet.type === 'capabilities' && <CapabilitiesSheet manage={sheet.manage} />}
        {sheet.type === 'newAgent' && <NewAgentSheet projectId={sheet.projectId} />}
        {sheet.type === 'newWorkspace' && <NewWorkspaceSheet />}
        {sheet.type === 'folderOfRepos' && (
          <FolderOfReposSheet parentPath={sheet.parentPath} repoPaths={sheet.repoPaths} />
        )}
        {sheet.type === 'newEverydayProject' && <NewEverydayProjectSheet />}
        {sheet.type === 'everydayConversion' && (
          <EverydayConversionSheet projectId={sheet.projectId} suggested={sheet.suggested} />
        )}
        {sheet.type === 'newDocument' && <NewDocumentSheet dirPath={sheet.dirPath} />}
        {sheet.type === 'versions' && <VersionsSheet projectPath={sheet.projectPath} />}
        {sheet.type === 'editWorkspace' && <EditWorkspaceSheet workspaceId={sheet.workspaceId} />}
        {sheet.type === 'newWorkspaceAgent' && (
          <NewWorkspaceAgentSheet workspaceId={sheet.workspaceId} />
        )}
        {sheet.type === 'newColosseum' && <NewColosseumSheet projectId={sheet.projectId} />}
        {sheet.type === 'colosseumCompare' && <ColosseumCompareSheet colosseumId={sheet.colosseumId} />}
        {sheet.type === 'worktreeDiff' && <WorktreeDiffSheet convId={sheet.convId} />}
        {sheet.type === 'projectDiff' && <ProjectDiffSheet convId={sheet.convId} />}
        {sheet.type === 'workspaceDiff' && <WorkspaceDiffSheet convId={sheet.convId} />}
        {sheet.type === 'workspaceAgentReview' && (
          <WorkspaceAgentReviewSheet coordinatorId={sheet.coordinatorId} />
        )}
        {sheet.type === 'flowRunReview' && <FlowRunReviewSheet runId={sheet.runId} />}
        {sheet.type === 'shiftReader' && (
          <ShiftReaderSheet
            workerId={sheet.workerId}
            orchestrationId={sheet.orchestrationId}
          />
        )}
        {sheet.type === 'shiftWork' && (
          <ShiftWorkSheet
            projectPath={sheet.projectPath}
            headSha={sheet.headSha}
            title={sheet.title}
            baseBranch={sheet.baseBranch}
          />
        )}
        {sheet.type === 'archiveConversation' && (
          <ArchiveConversationSheet convId={sheet.convId} />
        )}
        {sheet.type === 'archiveAllInProject' && (
          <ArchiveAllSheet projectId={sheet.projectId} />
        )}
        {sheet.type === 'archiveAllInWorkspace' && (
          <ArchiveAllSheet workspaceId={sheet.workspaceId} />
        )}
        {sheet.type === 'cleanup' && <CleanupSheet />}
        {sheet.type === 'fileFinder' && <FileFinderSheet rootPath={sheet.rootPath} />}
        {sheet.type === 'quickSwitcher' && <QuickSwitcherSheet initialScope={sheet.scope} />}
        {sheet.type === 'shortcutsHelp' && <ShortcutsHelpSheet />}
        {sheet.type === 'setup' && <SetupSheet />}
        {sheet.type === 'basics' && <BasicsSheet />}
        {sheet.type === 'guide' && <GuideSheet initialPage={sheet.page} />}
        {sheet.type === 'whatsNew' && <WhatsNewSheet />}
      </div>
    </div>
  );
}
