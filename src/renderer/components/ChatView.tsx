import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';
import { useStore } from '../store';
import { useRunner } from '../runnersStore';
import { backendColor, backendName } from '../theme';
import { Backend, Conversation, StreamEvent, TaskProgressInfo, ToolResultBlock, ToolUseBlock, UUID } from '@shared/types';
import { subagentStatus } from './subagentStatus';
import { UserBubble } from './UserBubble';
import { AssistantBubble } from './AssistantBubble';
import { ToolUseCard } from './ToolUseCard';
import { hasAlwaysVisibleTool, shouldFlash } from './toolCardPolicy';
import { ToolResultCard, AGENT_TOOLS } from './ToolResultCard';
import { PermissionCard } from './PermissionCard';
import { CodexApprovalCard } from './CodexApprovalCard';
import { UserInputRequestCard } from './UserInputRequestCard';
import { ReviewCard } from './ReviewCard';
import { PatchApplyCard } from './PatchApplyCard';
import { TurnCaption } from './TurnCaption';
import { SystemNotice } from './SystemNotice';
import { MetaReminder } from './MetaReminder';
import { TaskNotification } from './TaskNotification';
import { EasterEggBubble } from './EasterEggBubble';
import { useConversation, useTranscriptLevel } from '../hooks';
import { openTurnActivity, TurnActivity, turnActivityByResult, type MessageActivity } from './TurnActivity';
import type { TranscriptLevel } from '@shared/transcriptLevel';
import { WorkerAskCard } from './WorkerAskCard';
import { dragMovesUp, fromBottom, onlyGrew, wheelMovesUp } from './chatFollow';

/// The boxes between `target` and the transcript that scroll by themselves.
function scrollBoxesWithin(target: EventTarget | null, transcript: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  let el = target instanceof Element ? target : null;
  for (; el && el !== transcript; el = el.parentElement) {
    if (el instanceof HTMLElement && el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) out.push(el);
  }
  return out;
}

export function ChatView({
  conversationId,
  renderAfterEvent,
  timelineHeader,
  timelineFooter,
  timelineContentKey,
}: {
  conversationId: UUID;
  /// Optional conversation-owned content that belongs immediately after a
  /// persisted event. Flow runs use this for a standing Worker's reply to a
  /// participant question; keeping the hook generic avoids teaching the chat
  /// renderer about FlowRun storage.
  renderAfterEvent?: (event: StreamEvent) => ReactNode;
  /// Drawn above the first event. For content that belongs BEFORE the
  /// transcript rather than after it — a replayed history is a tail (see
  /// `HISTORY_TAIL_BUDGET_BYTES`), so a caller can hold something that
  /// happened earlier than anything on screen, and the bottom of the pane is
  /// the one place it does not belong.
  timelineHeader?: ReactNode;
  /// Fallback for timeline content whose originating event is unavailable
  /// (for example, an older run whose CLI history has already been pruned).
  timelineFooter?: ReactNode;
  /// Changes when an inline/footer addition changes without the underlying
  /// event array changing, so tail-follow still reveals the new content.
  timelineContentKey?: string;
}) {
  const runner = useRunner(conversationId);
  const level = useTranscriptLevel(conversationId);
  const showToolActivity = level === 'detailed';
  const events = runner?.events ?? [];
  const isRunning = runner?.isRunning ?? false;
  const error = runner?.errorMessage;
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const followingRef = useRef(true);
  // For the "new output below" pill: scrolled up by hand, and whether the
  // transcript has grown since.
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [newBelow, setNewBelow] = useState(false);
  // Timestamp of the last tail-content change. atBottomStateChange flipping
  // to false within ~250ms of a content change is virtuoso reporting that
  // the new content has pushed past the viewport bottom — that's not the
  // user scrolling away, so we ignore it and scroll to catch up. Outside
  // that window, a false signal is treated as a real user gesture.
  const lastTailChangeAtRef = useRef(0);

  const toolUseIndex = useMemo(() => indexToolUses(events), [events]);
  const toolResultIndex = useMemo(() => indexToolResults(events), [events]);
  // Summary's per-turn activity line rides on the turn's closing `result`
  // row. Built only at that level so the other two pay nothing for it.
  const activityByResult = useMemo(
    () => (level === 'summary' ? turnActivityByResult(events, isRunning) : EMPTY_ACTIVITY),
    [events, level, isRunning],
  );
  // The turn in flight, at Summary: what it has done so far and the call
  // running now. Settles onto the result row when the turn closes.
  const live = useMemo(
    () => (level === 'summary' && isRunning ? openTurnActivity(events) : NO_LIVE),
    [events, level, isRunning],
  );
  const liveUses = live.uses;
  // Which messages have their steps shown, by user-message id. Held here,
  // not in the line, so it survives the line moving from the live footer
  // to the message's row; reset per conversation.
  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(EMPTY_OPEN);
  useEffect(() => setOpenSteps(EMPTY_OPEN), [conversationId]);
  const toggleSteps = useCallback((messageId: string) => {
    setOpenSteps((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }, []);
  const liveLabel =
    level === 'summary' && isRunning ? latestPendingToolLabel(events, toolResultIndex) : null;
  const visibleEvents = useMemo(
    () => filterRendered(events, level, toolUseIndex, toolResultIndex, activityByResult),
    [events, level, toolUseIndex, toolResultIndex, activityByResult],
  );
  // Verdict + intermediate sets. The server marks exactly one event
  // per round as `reviewer.verdict: true` at turn/completed — that's
  // the verdict bubble (full chrome + check). Every *other* reviewer
  // assistant-text event is intermediate, which the renderer demotes
  // to a compact `ReviewerStepLine` (no bubble chrome). We don't gate
  // intermediate-ness on completion: while a round is in flight the
  // verdict flag isn't set yet, so all of the streaming "I'm checking
  // …" messages render compact immediately, and at turn/completed the
  // last text-bearing one snaps to a full bubble. Tool / thinking /
  // patch rows in the rebound block always render at full chrome —
  // they're work artifacts, not verdict candidates.
  const { verdictIds, intermediateIds } = useMemo(() => {
    const verdicts = new Set<string>();
    for (const e of visibleEvents) {
      if (e.reviewer?.verdict) verdicts.add(e.id);
    }
    const intermediates = new Set<string>();
    for (const e of visibleEvents) {
      if (
        e.reviewer &&
        e.kind.type === 'assistant' &&
        e.kind.info.text.trim().length > 0 &&
        !verdicts.has(e.id)
      ) {
        intermediates.add(e.id);
      }
    }
    return { verdictIds: verdicts, intermediateIds: intermediates };
  }, [visibleEvents]);
  const currentReveal = useLatestToolReveal(events, toolResultIndex, showToolActivity, conversationId);

  // Streaming tail-follow: virtuoso's `followOutput` only fires when the
  // data array length changes, but during streaming the same event mutates
  // in place — its height grows, length doesn't change. We watch the tail
  // event's revision and imperatively scroll to the bottom when we're
  // still in follow mode. rAF defers the scroll until virtuoso has had a
  // chance to re-measure the grown row, otherwise scrollToIndex aligns to
  // a stale height.
  const tailEvent = visibleEvents[visibleEvents.length - 1];
  const tailRevision = tailEvent?.revision ?? 0;
  const tailId = tailEvent?.id ?? '';
  useEffect(() => {
    lastTailChangeAtRef.current = Date.now();
    if (!followingRef.current) {
      if (userScrolledUpRef.current) setNewBelow(true);
      return;
    }
    const id = requestAnimationFrame(() => {
      if (!followingRef.current) return;
      virtuosoRef.current?.scrollToIndex({
        index: 'LAST',
        align: 'end',
        behavior: 'auto',
      });
    });
    return () => cancelAnimationFrame(id);
  }, [tailId, tailRevision, currentReveal?.id, isRunning, timelineContentKey, liveUses.length, liveLabel]);

  // Land at the absolute bottom on conv switch. `initialTopMostItemIndex`
  // alone is unreliable here: virtuoso renders with estimated row heights
  // first and only re-measures after markdown / syntax highlighting paint,
  // which lands the user a few rows above the real bottom. Re-scroll across
  // a few timing windows so late measurements don't strand us.
  useEffect(() => {
    let cancelled = false;
    const scroll = () => {
      if (cancelled) return;
      virtuosoRef.current?.scrollToIndex({
        index: 'LAST',
        align: 'end',
        behavior: 'auto',
      });
    };
    const raf = requestAnimationFrame(scroll);
    const t1 = setTimeout(scroll, 100);
    const t2 = setTimeout(scroll, 300);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [conversationId]);

  const handleAtBottomChange = (atBottom: boolean) => {
    if (atBottom) {
      // Virtuoso's "at bottom" is generous (atBottomThreshold), so it only
      // resumes following when no deliberate scroll-up is in force; the
      // scroller's own listener below resumes it at the real bottom.
      if (!userScrolledUpRef.current) followingRef.current = true;
      return;
    }
    // Within the post-content-change window, a "no longer at bottom"
    // signal means content grew past the viewport — not a user scroll.
    // Ignore so the rAF effect can catch up.
    if (Date.now() - lastTailChangeAtRef.current < 250) return;
    // A tall message can finish laying out later than that. Nobody touched
    // the transcript, so catch up instead of quietly stopping.
    if (followingRef.current && onlyGrew(Date.now() - touchedAtRef.current)) {
      virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
      return;
    }
    followingRef.current = false;
  };

  // Scrolling up while a turn streams has to stick. The grace window above
  // can't tell a user's scroll from content growth — and a fast stream
  // changes the tail every few ms, so it swallowed every scroll-up and the
  // next token snapped the view back down. So read the user's intent from
  // the input itself: a wheel or trackpad going up, a key that moves up, or
  // a drag on the scrollbar stops following at once; getting back to the
  // real bottom (not virtuoso's generous threshold) starts it again.
  const userScrolledUpRef = useRef(false);
  /// When the reader last pressed, typed, touched or scrolled in here.
  const touchedAtRef = useRef(0);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!scroller) return;
    // The last press on the scrollbar, touch, or move up by wheel or key. A
    // smooth scroll up starts within the bottom's slack, which resumes
    // following; this stops it again once it leaves.
    let handAt = 0;
    let lastTop = scroller.scrollTop;
    const stopFollowing = () => {
      userScrolledUpRef.current = true;
      followingRef.current = false;
      setAwayFromBottom(true);
    };
    const onWheel = (e: WheelEvent) => {
      touchedAtRef.current = Date.now();
      if (e.deltaY < 0 && wheelMovesUp(e, scroller, scrollBoxesWithin(e.target, scroller))) {
        handAt = Date.now();
        stopFollowing();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      touchedAtRef.current = Date.now();
      // Moving the cursor in an answer box isn't moving the transcript.
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if ((e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home') && scroller.scrollTop > 0) {
        handAt = Date.now();
        stopFollowing();
      }
    };
    // A press on the scroller itself (not its content) is the scrollbar.
    const onPointerDown = (e: PointerEvent) => {
      touchedAtRef.current = Date.now();
      if (e.target === scroller) handAt = Date.now();
    };
    const onTouch = () => {
      touchedAtRef.current = handAt = Date.now();
    };
    const onScroll = () => {
      const before = lastTop;
      lastTop = scroller.scrollTop;
      if (fromBottom(scroller) < 24) {
        userScrolledUpRef.current = false;
        followingRef.current = true;
        setAwayFromBottom(false);
        setNewBelow(false);
      } else if (dragMovesUp({ before, now: lastTop, sinceHand: Date.now() - handAt })) {
        stopFollowing();
      }
    };
    scroller.addEventListener('wheel', onWheel, { passive: true });
    scroller.addEventListener('keydown', onKey);
    scroller.addEventListener('pointerdown', onPointerDown);
    scroller.addEventListener('touchmove', onTouch, { passive: true });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('keydown', onKey);
      scroller.removeEventListener('pointerdown', onPointerDown);
      scroller.removeEventListener('touchmove', onTouch);
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [scroller]);
  // A new conversation starts at the bottom, following.
  useEffect(() => {
    userScrolledUpRef.current = false;
    followingRef.current = true;
    setAwayFromBottom(false);
    setNewBelow(false);
  }, [conversationId]);
  const jumpToLatest = () => {
    userScrolledUpRef.current = false;
    followingRef.current = true;
    setAwayFromBottom(false);
    setNewBelow(false);
    virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
  };
  // Sending a message brings you to it, wherever you had scrolled to. Only a
  // new one: switching to a chat you wrote in earlier is handled above.
  const sentAt = runner?.userSentAt;
  const sentRef = useRef({ conversationId, sentAt });
  useEffect(() => {
    const was = sentRef.current;
    sentRef.current = { conversationId, sentAt };
    if (was.conversationId !== conversationId || was.sentAt === sentAt || !sentAt) return;
    const id = requestAnimationFrame(jumpToLatest);
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, sentAt]);

  // Empty / loading states render outside virtuoso — virtuoso with zero
  // items renders nothing, and the intro card uses min-h-full layout that
  // a virtualized list can't provide.
  //
  // Only blank to "Loading history…" when there's nothing to show yet.
  // Running/watching flows already have live events in the runner; clicking
  // into one kicks off a lazy history load (historyLoading flips true) whose
  // merge would otherwise replace the whole transcript with a spinner and
  // snap back — the pinwheel flash on flow switches. With events present we
  // keep rendering them and let history merge in silently.
  if (runner?.historyLoading && visibleEvents.length === 0) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
          {timelineHeader && <div className="mb-3">{timelineHeader}</div>}
          <div className="text-xs text-ink-faint">Loading history…</div>
          {timelineFooter && <div className="mt-3">{timelineFooter}</div>}
        </div>
      </div>
    );
  }

  if (visibleEvents.length === 0 && !isRunning) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
          {timelineHeader && <div className="mb-3">{timelineHeader}</div>}
          <NewAgentIntro conversationId={conversationId} />
          {timelineFooter && <div className="mt-3">{timelineFooter}</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <Virtuoso
        // Re-key on conversationId so virtuoso resets its scroll state
        // (and re-applies initialTopMostItemIndex) when you switch convs,
        // instead of trying to reconcile two unrelated event lists.
        key={conversationId}
        ref={virtuosoRef}
        data={visibleEvents}
        // 'auto' = follow the tail when the user is near bottom; pause
        // when they've scrolled up. Smooth scrolling makes streaming feel
        // jittery on long turns, so we use instant.
        // Ours, not virtuoso's: its own check re-pins anyone within the
        // bottom threshold, which yanked a reader back on every new row.
        followOutput={() => (followingRef.current ? 'auto' : false)}
        scrollerRef={(el) => setScroller(el instanceof HTMLElement ? el : null)}
        atBottomStateChange={handleAtBottomChange}
        // Wider threshold so a single tall code block streaming in
        // doesn't pop the user out of follow mode. The post-content
        // grace window above is the primary defense; this is belt and
        // suspenders.
        atBottomThreshold={400}
        // Land at the *bottom* of the last event on conv switch.
        // Without `align: 'end'` virtuoso puts the *top* of the last
        // item at the top of the viewport — for a long final assistant
        // turn that shows the beginning of the message with the latest
        // content cut off below.
        initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
        // Pre-render a buffer so scrolling doesn't reveal blank space
        // mid-flick on heavy markdown rows.
        increaseViewportBy={{ top: 600, bottom: 600 }}
        // Key by event id — without this, virtuoso reuses index-based
        // slots and a row can show stale content after the list shifts
        // (visible as "two identical turns" when streaming).
        computeItemKey={(_index, event) => event.id}
        className="flex-1 min-h-0"
        itemContent={(index, event) => {
          // First event of a new rebound block gets a "Codex · collab ·
          // round 2" header so a reader scanning the chat can tell who's
          // talking. The verdict (set by the server at turn/completed)
          // gets a check rendered next to its CLI label inside the
          // bubble; other text bubbles in the same completed round
          // dim to intermediate styling. While the round is in flight
          // nothing is marked, so streaming bubbles render plain.
          const prev = index > 0 ? visibleEvents[index - 1] : undefined;
          const next = index < visibleEvents.length - 1 ? visibleEvents[index + 1] : undefined;
          // A reviewer block is a run of consecutive events sharing
          // the same backend + round. Round changes (collab round 2 →
          // round 3) start a new block — same visual grouping rules
          // showHeader uses below.
          const isFirstInBlock =
            !!event.reviewer &&
            (!prev?.reviewer ||
              prev.reviewer.backend !== event.reviewer.backend ||
              prev.reviewer.round !== event.reviewer.round);
          const isLastInBlock =
            !!event.reviewer &&
            (!next?.reviewer ||
              next.reviewer.backend !== event.reviewer.backend ||
              next.reviewer.round !== event.reviewer.round);
          const showHeader = isFirstInBlock;
          const isVerdict = verdictIds.has(event.id);
          const isIntermediate = intermediateIds.has(event.id);
          const reviewerTint = event.reviewer
            ? backendColor(event.reviewer.backend)
            : undefined;
          // Compact step-line rows tighten the wrapper's vertical
          // padding from the row default (py-1.5 = 6px each side) to
          // 0, so a stack of "I'm checking…" lines packs together
          // instead of breathing like full bubbles. ReviewerStepLine's
          // own internal py-0.5 supplies a 2px line gap.
          const rowPad = isIntermediate ? 'px-5 py-0' : 'px-5 py-1.5';
          // Reviewer-tagged events (codex collab/review path) are
          // indented so they read as a reply to the primary turn
          // above — but they carry no wash or card chrome of their
          // own. The verdict already renders as a full AssistantBubble
          // (border + tint strip + copy actions); wrapping that in a
          // second container produced a bubble inside a bubble. The ↩
          // header, the indent and the tint do the grouping instead.
          // Boundary rows add a little breathing room above/below the
          // block. Matches ReviewCard.tsx.
          const reviewerInner = event.reviewer
            ? `ml-6${isFirstInBlock ? ' pt-1' : ''}${isLastInBlock ? ' pb-1' : ''}`
            : '';
          const inner = (
            <>
              {showHeader && event.reviewer && (
                <ReviewerHeader info={event.reviewer} />
              )}
              <EventRow
                event={event}
                conversationId={conversationId}
                toolUseIndex={toolUseIndex}
                toolResultIndex={toolResultIndex}
                endorsed={isVerdict && !!event.reviewer}
                endorsementTint={reviewerTint}
                reviewerCompact={isIntermediate}
                reviewerTint={reviewerTint}
                activity={activityByResult.get(event.id)}
                activityOpen={openSteps.has(activityByResult.get(event.id)?.messageId ?? '\0')}
                onToggleActivity={toggleSteps}
              />
              {renderAfterEvent?.(event)}
            </>
          );
          return (
            <div className={rowPad}>
              {event.reviewer ? <div className={reviewerInner}>{inner}</div> : inner}
            </div>
          );
        }}
        components={{
          Header: timelineHeader
            ? () => <div className="px-5 pt-3 space-y-3">{timelineHeader}</div>
            : undefined,
          Footer: ChatFooter,
        }}
        context={{
          footer: (
            <>
              {level === 'summary' && (liveUses.length > 0 || liveLabel) && (
                <TurnActivity
                  uses={liveUses}
                  toolResultIndex={toolResultIndex}
                  conversationId={conversationId}
                  live={liveLabel}
                  startedAt={live.startedAt}
                  open={openSteps.has(live.messageId)}
                  onToggle={() => toggleSteps(live.messageId)}
                />
              )}
              {/* Summary's live chip already names the call in flight. */}
              {currentReveal && level !== 'summary' && (
                <div key={currentReveal.id} className="transient-slot">
                  <ToolUseCard
                    use={currentReveal}
                    result={toolResultIndex.get(currentReveal.id)}
                    compact
                    conversationId={conversationId}
                  />
                </div>
              )}
              {error && <SystemNotice text={error} />}
              {timelineFooter}
            </>
          ),
        }}
      />
      {/* Scrolled up by hand: say where the rest is, louder once there's
          output you haven't seen. */}
      {awayFromBottom && (
        <button
          onClick={jumpToLatest}
          className={
            'absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border px-3 py-1 text-[11px] shadow-lg transition-colors ' +
            (newBelow
              ? 'border-accent/60 bg-accent text-white hover:brightness-110'
              : 'border-card-strong bg-surface-elevated text-ink-muted hover:text-ink')
          }
          title="Jump to the latest and keep following"
        >
          ↓ {newBelow ? (isRunning ? 'New output below' : 'New messages below') : 'Jump to latest'}
        </button>
      )}
    </div>
  );
}

type EventRowProps = {
  event: StreamEvent;
  conversationId: UUID;
  toolUseIndex: Map<string, ToolUseBlock>;
  toolResultIndex: Map<string, ToolResultBlock>;
  /// True for the one assistant event per rebound round that the
  /// server marked as the verdict. Drives a small check rendered next
  /// to the CLI label inside the bubble.
  endorsed?: boolean;
  endorsementTint?: string;
  /// True for reviewer assistant-text events that aren't (yet) the
  /// verdict — render compact via ReviewerStepLine instead of a full
  /// AssistantBubble. Tool / thinking / patch rows in a rebound block
  /// stay full-chrome regardless of this flag.
  reviewerCompact?: boolean;
  reviewerTint?: string;
  /// Summary level only: the message's tool calls, for its last `result` row.
  activity?: MessageActivity;
  activityOpen?: boolean;
  onToggleActivity?: (messageId: string) => void;
};

/// Only `assistant` and `toolResult` rows look up their props' indices
/// at render time; for every other row type the indices are unused and
/// their reference churn (a fresh Map is materialized on every chunk
/// during streaming) would needlessly invalidate React.memo. Custom
/// equality skips index comparison for index-independent rows so a long
/// conversation's old user / notice / permission / result rows stay
/// memoized through the stream.
const EventRow = memo(function EventRow({
  event,
  conversationId,
  toolUseIndex,
  toolResultIndex,
  endorsed,
  endorsementTint,
  reviewerCompact,
  reviewerTint,
  activity,
  activityOpen,
  onToggleActivity,
}: EventRowProps) {
  switch (event.kind.type) {
    case 'localUser':
      return <UserBubble text={event.kind.text} attachments={event.kind.attachments} />;
    case 'assistant':
      if (reviewerCompact && reviewerTint) {
        return <ReviewerStepLine text={event.kind.info.text} tint={reviewerTint} />;
      }
      return (
        <AssistantBubble
          info={event.kind.info}
          toolResultIndex={toolResultIndex}
          endorsed={endorsed}
          endorsementTint={endorsementTint}
          conversationId={conversationId}
        />
      );
    case 'toolResult':
      return <ToolResultCard results={event.kind.results} toolUseIndex={toolUseIndex} />;
    case 'result':
      return (
        <>
          {activity && (
            <TurnActivity
              uses={activity.uses}
              toolResultIndex={toolResultIndex}
              conversationId={conversationId}
              open={activityOpen}
              onToggle={() => onToggleActivity?.(activity.messageId)}
            />
          )}
          <TurnCaption info={event.kind.info} />
        </>
      );
    case 'permissionRequest':
      // ExitPlanMode is gated through the broker like any other tool, but
      // its plan + Approve/Deny live on the ExitPlanMode tool_use card
      // (which reads this request's id to resolve the gate). Suppress the
      // generic card so the plan isn't shown — and approvable — twice.
      if (event.kind.info.toolName === 'ExitPlanMode') return null;
      return <PermissionCard info={event.kind.info} conversationId={conversationId} />;
    case 'codexApproval':
      return <CodexApprovalCard info={event.kind.info} conversationId={conversationId} />;
    case 'userInputRequest':
      return <UserInputRequestCard info={event.kind.info} conversationId={conversationId} />;
    case 'patchApply':
      return <PatchApplyCard info={event.kind.info} />;
    case 'reviewResult':
      return <ReviewCard info={event.kind.info} />;
    case 'systemNotice':
      return <SystemNotice text={event.kind.text} />;
    case 'metaReminder':
      return <MetaReminder text={event.kind.text} />;
    case 'taskNotification':
      return <TaskNotification summary={event.kind.summary} body={event.kind.body} />;
    case 'workerAsk':
      return <WorkerAskCard conversationId={conversationId} askId={event.kind.askId} />;
    case 'easterEgg':
      return <EasterEggBubble text={event.kind.text} from={event.kind.from} />;
    default:
      return null;
  }
}, areEventRowPropsEqual);

/// Returns true to skip the re-render. `event` is mutated immutably
/// (new ref per change) and conversationId is stable, so reference
/// equality on those is enough. The indices only matter for rows that
/// read them — index-independent rows can ignore index churn entirely.
function areEventRowPropsEqual(prev: EventRowProps, next: EventRowProps): boolean {
  if (prev.event !== next.event) return false;
  if (prev.conversationId !== next.conversationId) return false;
  if (prev.endorsed !== next.endorsed) return false;
  if (prev.endorsementTint !== next.endorsementTint) return false;
  if (prev.reviewerCompact !== next.reviewerCompact) return false;
  if (prev.reviewerTint !== next.reviewerTint) return false;
  // A closed turn's calls are final, so element identity is enough — and it
  // keeps old result rows memoized while a new turn streams.
  if (!sameUses(prev.activity?.uses, next.activity?.uses)) return false;
  if (prev.activityOpen !== next.activityOpen) return false;
  const t = next.event.kind.type;
  if (t === 'assistant' || t === 'toolResult') {
    if (prev.toolUseIndex !== next.toolUseIndex) return false;
    if (prev.toolResultIndex !== next.toolResultIndex) return false;
  }
  return true;
}

function sameUses(a: ToolUseBlock[] | undefined, b: ToolUseBlock[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((u, i) => u === b[i]);
}

const EMPTY_ACTIVITY = new Map<string, MessageActivity>();
const EMPTY_OPEN: ReadonlySet<string> = new Set();

/// The list's footer, at module scope so its identity never changes. Defined
/// inline it was a new component on every render, so React remounted it on
/// each streamed event and threw away whatever was open inside — the live
/// Summary line's steps snapped shut as fast as you could open them. Its
/// content arrives through Virtuoso's `context` instead.
function ChatFooter({ context }: { context?: { footer: ReactNode } }) {
  return <div className="px-5 pb-10 pt-1.5 space-y-3">{context?.footer}</div>;
}
const NO_LIVE: ReturnType<typeof openTurnActivity> = { uses: [], startedAt: null, messageId: '' };

function ReviewerStepLine({ text, tint }: { text: string; tint: string }) {
  // Compact "process step" rendering for non-verdict reviewer assistant
  // text. Strips bubble chrome (no bg, no border, no accent strip),
  // smaller dim type, tinted dot prefix — so a chain of mid-round
  // narration ("I'm checking…", "I found…") reads as work-shown
  // rather than as five equally-loud answers. The verdict (the last
  // text-bearing assistant event of the round) goes through the full
  // AssistantBubble instead.
  const trimmed = text.trim();
  if (!trimmed) return null;
  return (
    <div className="flex items-start gap-2 py-0.5 text-[11.5px] text-ink-muted leading-relaxed">
      <span
        className="mt-1.5 flex-shrink-0 w-1 h-1 rounded-full"
        style={{ background: tint }}
        aria-hidden
      />
      <div className="flex-1 min-w-0 whitespace-pre-wrap break-words select-text">
        {trimmed}
      </div>
    </div>
  );
}

function ReviewerHeader({
  info,
}: {
  info: { backend: Backend; round: number; mode: 'review' | 'collab' };
}) {
  const tint = backendColor(info.backend);
  const parts = [backendName(info.backend), info.mode === 'collab' ? 'collab' : 'review'];
  if (info.mode === 'collab') parts.push(`round ${info.round}`);
  return (
    <div
      className="text-[10px] uppercase tracking-wider font-medium pt-1 pb-1.5 flex items-center gap-1.5"
      style={{ color: tint }}
    >
      {/* "↩" prefix matches the one-shot reviewer cards (ReviewCard.tsx)
          so codex collab/review reads as the same kind of block. */}
      <span className="text-ink-faint">↩</span>
      <span>{parts.join(' · ')}</span>
    </div>
  );
}

function NewAgentIntro({ conversationId }: { conversationId: UUID }) {
  const conv = useConversation(conversationId);
  if (!conv) return null;
  const intro = introCopy(conv);
  return (
    <div className="flex flex-col items-center text-center justify-end min-h-full pb-6 gap-4">
      <AgentSparkIcon />
      <div className="max-w-[520px]">
        <div className="text-base font-semibold text-ink">{intro.heading}</div>
        {intro.sub && (
          <div className="text-sm text-ink-muted mt-1.5">{intro.sub}</div>
        )}
      </div>
      <IntroPills conv={conv} />
      <div className="flex flex-col items-center gap-1.5 mt-1">
        <div className="text-[11px] text-ink-faint">
          ⌘⏎ to send · @ to reference files
        </div>
        <IntroTether />
      </div>
    </div>
  );
}

function IntroTether() {
  return (
    <svg
      width="14"
      height="8"
      viewBox="0 0 14 8"
      fill="none"
      aria-hidden
      className="intro-tether text-ink-muted"
    >
      <path
        d="M1 1.5l6 5 6-5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface IntroCopy {
  heading: string;
  sub?: string;
}

function introCopy(conv: Conversation): IntroCopy {
  const name = conv.name || 'this agent';
  if (conv.reviewAgent) {
    const target = stripOrigin(conv.reviewTargetBranch ?? 'the branch');
    if (conv.reviewAgentKind === 'docs') {
      return {
        heading: `Read-only checkout of ${target} — ready to draft docs.`,
        sub: 'Say "go" and I\'ll start writing, or ask anything about the changes first.',
      };
    }
    return {
      heading: `Read-only checkout of ${target} — standing by for the review.`,
      sub: 'Say "go" for a PR-style review, or point me at what to look at first.',
    };
  }
  if (conv.worktreePath && conv.branchName) {
    return {
      heading: `Fresh worktree on ${conv.branchName}.`,
      sub: `What should ${name} build?`,
    };
  }
  return {
    heading: 'New agent, fresh slate.',
    sub: `What’s on your mind for ${name}?`,
  };
}

function IntroPills({ conv }: { conv: Conversation }) {
  const pills: Array<{ icon: JSX.Element; label: string; title?: string }> = [];
  if (conv.reviewAgent) {
    pills.push({
      icon: <EyeIcon />,
      label: 'read-only',
      title: 'Detached HEAD — this agent won\'t commit or edit files.',
    });
  }
  if (conv.worktreePath) {
    pills.push({
      icon: <WorktreeIcon />,
      label: shortenPath(conv.worktreePath),
      title: conv.worktreePath,
    });
  }
  const branchLabel = conv.reviewAgent
    ? stripOrigin(conv.reviewTargetBranch ?? '')
    : conv.branchName ?? '';
  if (branchLabel) {
    pills.push({
      icon: <BranchIcon />,
      label: branchLabel,
      title: conv.reviewAgent ? 'Branch under review' : 'Working branch',
    });
  }
  if (conv.baseBranch) {
    pills.push({
      icon: <BaseIcon />,
      label: `from ${conv.baseBranch}`,
      title: 'Base branch',
    });
  }
  if (pills.length === 0) return null;
  return (
    <div className="flex flex-wrap justify-center gap-1.5 mt-1">
      {pills.map((p, i) => (
        <span
          key={i}
          title={p.title}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-card border border-card-strong text-[11px] text-ink-muted"
        >
          {p.icon}
          <span className="font-mono truncate max-w-[220px]">{p.label}</span>
        </span>
      ))}
    </div>
  );
}

function AgentSparkIcon() {
  return (
    <svg
      width="28"
      height="28"
      viewBox="0 0 32 32"
      fill="none"
      className="text-accent"
      aria-hidden
    >
      <path
        d="M16 4l2.2 7.1 7.1 2.2-7.1 2.2L16 22.6l-2.2-7.1-7.1-2.2 7.1-2.2L16 4z"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <circle cx="25" cy="25" r="2" fill="currentColor" fillOpacity="0.7" />
      <circle cx="7" cy="26" r="1.3" fill="currentColor" fillOpacity="0.5" />
    </svg>
  );
}

function WorktreeIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2 4.5A1 1 0 013 3.5h3l1 1.3h6A1 1 0 0114 5.8v6A1 1 0 0113 12.8H3A1 1 0 012 11.8V4.5z"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function BranchIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="5" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="5" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="11" cy="7" r="1.6" stroke="currentColor" strokeWidth="1.1" />
      <path
        d="M5 5.1v5.8M6.4 3.9c2.5.3 4.6 1.1 4.6 3.1"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  );
}

function BaseIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M4 3.5v9M4 12.5l-2-2M4 12.5l2-2M11 12.5v-9M11 3.5l-2 2M11 3.5l2 2"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="1.6" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

function stripOrigin(branch: string): string {
  return branch.startsWith('origin/') ? branch.slice('origin/'.length) : branch;
}

function shortenPath(p: string): string {
  const home = p.replace(/^\/Users\/[^/]+\//, '~/');
  if (home.length <= 44) return home;
  const parts = home.split('/');
  if (parts.length <= 3) return home;
  return `${parts[0]}/…/${parts.slice(-2).join('/')}`;
}

// Which tools stay visible when tool activity is hidden, and which the
// transient flash slot may show, both live in toolCardPolicy.ts — the two
// answers are one invariant (a card that renders inline must not also
// flash) and keeping them apart is what let Artifact paint twice.
//
// Everything outside that policy flashes: suppressing unknown tools makes
// long turns (subagents, MCP calls, skills) feel like nothing is happening.

// Floor on how long the slot keeps showing one tool before a newer one is
// allowed to replace it. Protects against bursts where 5 tools fire in
// under a second — you'd only ever see the last one, and the swaps would
// feel like flicker. Swaps are still gated by the 180ms fade animation.
const MIN_HOLD_MS = 400;

/// Watches the event stream for flash-worthy tool uses and returns the
/// single most recent one as a "now doing…" slot. New tools swap in place
/// (no stacking, no fade-out timers) so the transcript doesn't bounce.
/// The slot clears when the assistant emits visible text for this turn, or
/// when the user sends a new prompt. Disabled when tool activity is on
/// (the full card is already rendered in the chat).
///
/// Baseline ids are captured on mount for a given (conversation, toggle)
/// state so opening a conversation with history doesn't surface stale
/// tools from earlier turns.
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

function useLatestToolReveal(
  events: StreamEvent[],
  toolResultIndex: Map<string, ToolResultBlock>,
  showToolActivity: boolean,
  conversationId: UUID,
): ToolUseBlock | null {
  const [current, setCurrent] = useState<ToolUseBlock | null>(null);
  const baselineIdsRef = useRef<Set<string>>(new Set());
  const hasInitializedRef = useRef(false);
  const currentRef = useRef<ToolUseBlock | null>(null);
  const currentStartedAtRef = useRef<number>(0);
  const desiredRef = useRef<ToolUseBlock | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (pendingTimerRef.current) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    setCurrent(null);
    currentRef.current = null;
    currentStartedAtRef.current = 0;
    desiredRef.current = null;
    baselineIdsRef.current = new Set();
    hasInitializedRef.current = false;
  }, [conversationId, showToolActivity]);

  useEffect(() => {
    return () => {
      if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (showToolActivity) return;
    if (!hasInitializedRef.current) {
      baselineIdsRef.current = new Set(events.map((e) => e.id));
      hasInitializedRef.current = true;
      return;
    }
    const baseline = baselineIdsRef.current;
    let latestFlash: ToolUseBlock | null = null;
    for (const ev of events) {
      if (baseline.has(ev.id)) continue;
      // The latest-tool-reveal indicator follows the primary agent only.
      // Rebound (reviewer) tool calls render inline within the rebound
      // block; the conversation-level "Rebounding…" running indicator
      // covers the "reviewer is working" affordance at a higher level.
      if (ev.reviewer) continue;
      if (ev.kind.type === 'localUser') {
        latestFlash = null;
        continue;
      }
      if (ev.kind.type !== 'assistant') continue;
      // Text from the assistant means it has "come back" with a response —
      // clear the slot so the bubble takes over. A later tool in the same
      // walk will override this if the turn is still running.
      if (ev.kind.info.text.trim()) latestFlash = null;
      for (const use of ev.kind.info.toolUses) {
        // A command whose changes landed now has an inline card; leaving it
        // in the slot as well would paint it twice.
        if (shouldFlash(use.name) && !toolResultIndex.get(use.id)?.fileChanges?.length) latestFlash = use;
      }
    }
    // Note: Task/Agent calls used to be pinned in this reveal slot as
    // the "subagent is still working" indicator. The inline
    // SubagentCard now carries its own live state (current tool +
    // elapsed time) per agent, so pinning here only duplicated the
    // card AND collapsed multiple parallel subagents into a single
    // misleading entry. Subagents are intentionally excluded from
    // shouldFlash() so they never reach this slot.
    const next = latestFlash;
    desiredRef.current = next;

    // Prevent noisy churn from repeated Bash tool_use blocks that run the
    // same command text (common on Windows wrappers). Keep the current
    // reveal card if the command signature hasn't changed.
    if (
      currentRef.current &&
      next &&
      toolRevealSignature(currentRef.current) === toolRevealSignature(next)
    ) {
      return;
    }

    if (currentRef.current?.id === next?.id) return;

    const commit = (value: ToolUseBlock | null) => {
      currentRef.current = value;
      currentStartedAtRef.current = Date.now();
      pendingTimerRef.current = null;
      setCurrent(value);
    };

    const age = Date.now() - currentStartedAtRef.current;
    if (currentRef.current && age < MIN_HOLD_MS) {
      if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = setTimeout(() => commit(desiredRef.current), MIN_HOLD_MS - age);
      return;
    }

    if (pendingTimerRef.current) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    commit(next);
  }, [events, toolResultIndex, showToolActivity]);

  return current;
}

// Tool names whose `Result` card is just "I did it" — the tool_use card
// already captured the intent (path, diff, todo list), so the result row
// only clutters the chat. For these we fold the success into the tool_use
// card as a small ✓ and hide the standalone result row. Errors are
// always still rendered separately so they don't get lost.
const CONFIRMATION_TOOLS = new Set([
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'TodoWrite',
  'AskUserQuestion',
  'ExitPlanMode',
  // Bash keeps its output but renders it as an expandable section on the
  // same card, so the standalone result row is redundant noise.
  'Bash',
]);

export function filterRendered(
  events: StreamEvent[],
  level: TranscriptLevel,
  toolUseIndex: Map<string, ToolUseBlock>,
  toolResultIndex: Map<string, ToolResultBlock>,
  activityByResult: Map<string, MessageActivity> = EMPTY_ACTIVITY,
): StreamEvent[] {
  const showToolActivity = level === 'detailed';
  const keep = events.map((e) => {
    const t = e.kind.type;
    if (
      t === 'rateLimit' ||
      t === 'stderr' ||
      t === 'parseError' ||
      t === 'streamDelta' ||
      t === 'other' ||
      t === 'systemInit'
    )
      return false;
    // Drop standalone `Result` rows whose source tool folds the result
    // into its own card. Errors still pass through — the folded success
    // badge isn't enough signal when something went wrong.
    if (t === 'toolResult') {
      const results = e.kind.results;
      const allFolded = results.every((r) => {
        if (r.isError) return false;
        const src = toolUseIndex.get(r.id);
        return src && CONFIRMATION_TOOLS.has(src.name);
      });
      if (allFolded) return false;
    }
    if (!showToolActivity) {
      if (t === 'toolResult') {
        // Subagent reports are narrative content, not tool noise — keep
        // them so the useful part of an Agent/Task call still surfaces
        // when the user has hidden routine tool activity.
        const anyAgent = e.kind.results.some((r) => {
          const src = toolUseIndex.get(r.id);
          return !!src && AGENT_TOOLS.has(src.name);
        });
        if (!anyAgent) return false;
      }
      if (t === 'assistant') {
        const info = e.kind.info;
        // Match AssistantBubble's own render-gate — an assistant event
        // with `thinking: [""]` or whitespace-only thinking passes a naive
        // length check but renders nothing, and that phantom peer kept
        // lonely `result` captions on screen.
        const hasRenderableThinking = info.thinking.some((x) => x.trim().length > 0);
        if (
          !info.text.trim() &&
          !hasRenderableThinking &&
          !info.hasOpaqueReasoning &&
          !hasAlwaysVisibleTool(info.toolUses, toolResultIndex)
        ) {
          return false;
        }
      }
    }
    return true;
  });

  // Hide the per-turn usage caption when its entire turn is hidden.
  // Counts anything produced by the assistant side of the turn
  // (assistant bubbles, tool results, permission prompts, notices, …) —
  // `localUser` is excluded since it belongs to the preceding turn from
  // the caption's perspective. Error results always stay visible so a
  // failure isn't silently dropped.
  if (!showToolActivity) {
    let turnStart = 0;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.kind.type === 'localUser') {
        turnStart = i + 1;
        continue;
      }
      if (ev.kind.type !== 'result') continue;
      if (!keep[i] || ev.kind.info.isError) {
        turnStart = i + 1;
        continue;
      }
      let hasVisiblePeer = false;
      for (let j = turnStart; j < i; j++) {
        const t = events[j].kind.type;
        if (keep[j] && t !== 'localUser' && t !== 'metaReminder') {
          hasVisiblePeer = true;
          break;
        }
      }
      // At Summary a turn that only used tools still has something to say:
      // its activity line lives on this row.
      if (!hasVisiblePeer && !activityByResult.get(ev.id)?.uses.length) keep[i] = false;
      turnStart = i + 1;
    }
  }

  return events.filter((_, i) => keep[i]);
}

/// Friendly short label for the most recently-started tool_use that
/// doesn't have a matching result yet. Rendered in the activity strip
/// when `showToolActivity` is off so the user still sees *something*
/// flicker by as each tool fires.
export function countPendingSubagents(
  events: StreamEvent[],
  toolResultIndex: Map<string, ToolResultBlock>,
  taskProgress: Record<string, TaskProgressInfo> = {},
): number {
  return pendingSubagentIds(events, toolResultIndex, taskProgress).length;
}

/// Tool_use ids of the Task/Agent calls still working, oldest first.
export function pendingSubagentIds(
  events: StreamEvent[],
  toolResultIndex: Map<string, ToolResultBlock>,
  taskProgress: Record<string, TaskProgressInfo> = {},
): string[] {
  const ids: string[] = [];
  for (const ev of events) {
    if (ev.kind.type !== 'assistant') continue;
    for (const use of ev.kind.info.toolUses) {
      if (!SUBAGENT_TOOLS.has(use.name)) continue;
      // Background agents get their tool_result at launch, so only task
      // progress knows whether they're still going. Without any, a
      // launched background agent is assumed finished, not stuck.
      const status = subagentStatus({ result: toolResultIndex.get(use.id), progress: taskProgress[use.id], events: [] });
      if (status === 'running') ids.push(use.id);
    }
  }
  return ids;
}

export function latestPendingToolLabel(
  events: StreamEvent[],
  toolResultIndex: Map<string, ToolResultBlock>,
): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind.type !== 'assistant') continue;
    const uses = ev.kind.info.toolUses;
    for (let j = uses.length - 1; j >= 0; j--) {
      const use = uses[j];
      if (toolResultIndex.has(use.id)) continue;
      // Subagents are surfaced separately (sticky card + count suffix),
      // so don't let a pending Task/Agent also claim the activity label.
      if (SUBAGENT_TOOLS.has(use.name)) continue;
      return shortToolLabel(use);
    }
  }
  return null;
}

function shortToolLabel(use: ToolUseBlock): string {
  const args = safeParse(use.inputJSON);
  const file = use.filePath ?? args.file_path ?? args.path;
  const base = file ? basename(String(file)) : '';
  switch (use.name) {
    case 'Read':
      return base ? `Reading ${base}…` : 'Reading…';
    case 'Edit':
    case 'MultiEdit':
      return base ? `Editing ${base}…` : 'Editing…';
    case 'Write':
      return base ? `Writing ${base}…` : 'Writing…';
    case 'Bash': {
      const firstLine = String(args.command ?? '').split('\n')[0].trim();
      const cmd = simplifyShellCommandLabel(firstLine).slice(0, 50);
      return cmd ? `Running ${cmd}…` : 'Running command…';
    }
    case 'Grep': {
      const pat = String(args.pattern ?? '').slice(0, 40);
      return pat ? `Searching ${pat}…` : 'Searching…';
    }
    case 'Glob':
      return args.pattern ? `Listing ${String(args.pattern).slice(0, 40)}…` : 'Listing files…';
    case 'WebFetch':
      return args.url ? `Fetching ${String(args.url).slice(0, 50)}…` : 'Fetching…';
    case 'WebSearch':
      return args.query ? `Searching web ${String(args.query).slice(0, 40)}…` : 'Searching web…';
    case 'TodoWrite':
      return 'Updating todos…';
    case 'Agent':
    case 'Task': {
      const desc = String(args.description ?? '').slice(0, 50);
      return desc ? `Agent: ${desc}…` : 'Running subagent…';
    }
    default:
      return `${use.name}…`;
  }
}

function safeParse(json: string): Record<string, any> {
  try {
    const v = JSON.parse(json);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p;
}

function simplifyShellCommandLabel(cmd: string): string {
  const lower = cmd.toLowerCase();
  if (lower.includes('powershell.exe') || lower.includes('windowspowershell') || lower.includes('pwsh.exe')) {
    return 'PowerShell command';
  }
  return cmd;
}

function toolRevealSignature(use: ToolUseBlock): string {
  const args = safeParse(use.inputJSON);
  if (use.name === 'Bash') {
    const firstLine = String(args.command ?? '').split('\n')[0].trim();
    return `Bash:${simplifyShellCommandLabel(firstLine)}`;
  }
  return `${use.name}:${use.id}`;
}

function indexToolUses(events: StreamEvent[]): Map<string, ToolUseBlock> {
  const idx = new Map<string, ToolUseBlock>();
  for (const e of events) {
    if (e.kind.type === 'assistant') {
      for (const u of e.kind.info.toolUses) idx.set(u.id, u);
    }
  }
  return idx;
}

export function indexToolResults(events: StreamEvent[]): Map<string, ToolResultBlock> {
  const idx = new Map<string, ToolResultBlock>();
  for (const e of events) {
    if (e.kind.type === 'toolResult') {
      for (const r of e.kind.results) idx.set(r.id, r);
    }
  }
  return idx;
}
