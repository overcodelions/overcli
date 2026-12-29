// The floating status pill, parked on any screen.
//
//   - Nothing going on: a dot.
//   - Something going on: a strip with a dot per session and the most urgent
//     item in words, with its key (⌥⌘A) when it can be answered.
//   - Something new needs you: it opens on its own for a few seconds with
//     that request and Allow / Deny, then folds back. Hover keeps it open.
//   - Hover: the grouped list, most urgent first, with spend and usage.
//   - Right-click: mute, peeks, chime, hide (a native menu from main).
//   - Drag from anywhere on it to move it; it snaps when you let go.
//
// Loaded by the same renderer bundle with `?statusPill=1` (see main.tsx). It
// holds no app state: main sends it the main window's summary, and every
// click goes back as a `StatusAction` for the main window to carry out. The
// window is exactly the card's size — the card reports its size and main
// fits the window to it, hanging from whichever corner it is snapped to.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CARD_DOT,
  CARD_MAX_HEIGHT,
  CARD_OPEN_WIDTH,
  CARD_STRIP,
  PEEK_MS,
  PILL_SHADOW_MARGIN,
  answerFor,
  isMuted,
  openAction,
  orgDecision,
  requestKey,
  statusHeadline,
  stripSession,
  topState,
  usageLine,
  type StatusAction,
  type StatusSession,
  type StatusSessionState,
  type StatusSummary,
  type StatusSurfacePrefs,
} from '@shared/statusSurface';
import { useStore } from '../store';
import { useThemeEffect } from '../useThemeEffect';

const DOT: Record<StatusSessionState, string> = {
  needsYou: 'bg-amber-500',
  working: 'bg-accent',
  failed: 'bg-red-500',
  done: 'border-[1.5px] border-emerald-500',
};

const SECTION: { state: StatusSessionState; label: string; tone: string }[] = [
  { state: 'needsYou', label: 'Needs you', tone: 'text-amber-700 dark:text-amber-300' },
  { state: 'working', label: 'Working', tone: 'text-accent' },
  { state: 'failed', label: 'Failed', tone: 'text-red-700 dark:text-red-300' },
  { state: 'done', label: 'Finished', tone: 'text-emerald-700 dark:text-emerald-300' },
];

const MAX_DOTS = 6;
const CLOSE_AFTER_MS = 350;
/// Hover opens the list after this, so grabbing the pill to move it doesn't
/// throw the list open under your hand first.
const OPEN_AFTER_MS = 180;
/// Movement before a press becomes a drag rather than a click.
const DRAG_SLOP_PX = 4;
/// How long the card takes to change shape.
const MORPH_MS = 220;
const EASE = 'cubic-bezier(.2,.8,.2,1)';

/// Lifts the card off whatever is behind it, light or dark.
const SHADOW = '0 4px 12px rgba(0,0,0,.35), 0 1px 2px rgba(0,0,0,.3)';
/// A step lighter than overcli's own panels, so the pill never reads as part
/// of the app underneath.
const FILL = 'color-mix(in srgb, var(--c-surface-elevated) 88%, white)';
/// Needing you: an amber ring round the card. It glows a few times when
/// something new comes in, then holds still. The pill floats over every app
/// for as long as anything waits, which can be days, and an endless glow kept
/// the whole screen being redrawn all that time.
const ring = (px: number, alpha: number) => `${SHADOW},0 0 0 ${px}px rgba(245,158,11,${alpha})`;
const GLOW_BEATS = 3;
const GLOW = `{0%,100%{box-shadow:${ring(2, 0.3)}}50%{box-shadow:${ring(5, 0.5)}}}`;
/// Working: the dots breathe. A short fade now and then, not an endless
/// animation, so nothing is drawn in between.
const BREATH_MS = 1600;
const BREATH_FADE_MS = 400;
const KEYFRAMES =
  '@keyframes pill-countdown{from{width:100%}to{width:0%}}' +
  // The same glow under two names: switching between them plays it again.
  `@keyframes pill-glow-a${GLOW}@keyframes pill-glow-b${GLOW}` +
  '@keyframes pill-fade{from{opacity:.35}to{opacity:1}}' +
  // Reduce motion: the border keeps its colour and stands still.
  '@media (prefers-reduced-motion: reduce){.pill-anim{animation:none!important}}';
const mac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
/// Where the window's clear area passes clicks through (see main's
/// `setPointerOver`), the window can stay at its largest size and only the
/// card changes shape inside it: no window resize, so nothing to flicker.
/// Elsewhere (Linux) the window follows the card, so its margin never blocks
/// much of what is behind it.
const FIXED_WINDOW = typeof navigator !== 'undefined' && /Mac|Win/i.test(navigator.platform);
const KEY_ALLOW = mac ? '⌥⌘A' : 'Ctrl+Alt+A';
const KEY_DENY = mac ? '⌥⌘D' : 'Ctrl+Alt+D';

function send(action: StatusAction | null): void {
  if (action) void window.overcli.invoke('statusPill:action', action);
}

function elapsed(at: number | null, now: number): string {
  if (!at) return '';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.round(m / 60)}h`;
}

/// A running item's time is how long it has been going ("4m"); a finished
/// or failed one's is when it ended ("5s ago"), which a bare "5s" misreads.
function timeLabel(s: StatusSession, now: number): string {
  const t = elapsed(s.since, now);
  return t && (s.state === 'done' || s.state === 'failed') ? `${t} ago` : t;
}

/// Two soft notes. Made here rather than shipped as a sound file.
function chime(): void {
  try {
    const ctx = new AudioContext();
    [660, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.type = 'sine';
      const t = ctx.currentTime + i * 0.12;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.08, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.4);
    });
    setTimeout(() => void ctx.close(), 1000);
  } catch {
    // No audio device: the peek is enough.
  }
}

function Dot({ state, size = 'h-2 w-2' }: { state: StatusSessionState; size?: string }) {
  return <span className={`block flex-shrink-0 rounded-full ${size} ${DOT[state]}`} />;
}

/// Marks an item that lives on an overgo org server, not on this Mac.
function OrgTag() {
  return (
    <span className="flex-shrink-0 rounded border border-violet-400/40 px-1 text-[9.5px] font-semibold uppercase tracking-wide text-violet-700 dark:text-violet-300">
      overgo
    </span>
  );
}

function Key({ children }: { children: string }) {
  return <span className="font-normal opacity-70">{children}</span>;
}

export function StatusPillWindow() {
  useThemeEffect();
  const [summary, setSummary] = useState<StatusSummary | null>(null);
  const [prefs, setPrefs] = useState<StatusSurfacePrefs | null>(null);
  const [hover, setHover] = useState(false);
  const [peekKey, setPeekKey] = useState<string | null>(null);
  const [showFinished, setShowFinished] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drag = useRef<{ sx: number; sy: number; wx: number; wy: number; moving: boolean } | null>(null);
  const swallowClick = useRef(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /// Requests already seen. Null until the first summary, which only fills it:
  /// what was waiting before the pill opened is not news.
  const seen = useRef<Set<string> | null>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [innerH, setInnerH] = useState(0);
  const [anchor, setAnchor] = useState<{ x: 'left' | 'center' | 'right'; bottom: boolean }>({ x: 'right', bottom: false });
  /// The card size the window is currently big enough for.
  const fits = useRef<{ w: number; h: number } | null>(null);

  useEffect(() => {
    // The window itself is see-through; only the card is painted.
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';
    document.title = 'overcli status';
    void window.overcli.invoke('store:load').then(({ settings }) => {
      useStore.setState((s) => ({ settings: { ...s.settings, theme: settings.theme } }));
    });
    void window.overcli.invoke('statusPill:summary').then(setSummary);
    void window.overcli.invoke('statusSurface:getPrefs').then(setPrefs);
    const unsub = window.overcli.onMainEvent((e) => {
      if (e.type === 'statusSummary') setSummary(e.summary);
      else if (e.type === 'statusPrefs') setPrefs(e.prefs);
      else if (e.type === 'statusAnchor') setAnchor({ x: e.x, bottom: e.bottom });
    });
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    return () => {
      unsub();
      clearInterval(tick);
    };
  }, []);

  const [glow, setGlow] = useState<'a' | 'b'>('a');
  const sessions = useMemo(() => summary?.sessions ?? [], [summary]);
  const waiting = useMemo(() => sessions.filter((s) => s.state === 'needsYou'), [sessions]);

  // A request not seen before opens the pill for a moment (and chimes, if
  // asked), unless muted or peeks are off.
  useEffect(() => {
    if (!summary || !prefs) return;
    const keys = waiting.map(requestKey);
    if (seen.current === null) {
      // Already waiting when the pill started: not news, so no chime, but
      // show the newest once — otherwise something that came in while overcli
      // was closed never gets its moment.
      seen.current = new Set(keys);
      const newest = [...waiting].sort((a, b) => (b.since ?? 0) - (a.since ?? 0))[0];
      if (newest && prefs.peek && !isMuted(prefs, Date.now())) {
        setPeekKey(requestKey(newest));
        if (peekTimer.current) clearTimeout(peekTimer.current);
        peekTimer.current = setTimeout(() => setPeekKey(null), PEEK_MS);
      }
      return;
    }
    const fresh = waiting.find((s) => !seen.current!.has(requestKey(s)));
    for (const k of keys) seen.current.add(k);
    if (!fresh || isMuted(prefs, Date.now())) return;
    setGlow((g) => (g === 'a' ? 'b' : 'a'));
    if (prefs.chime) chime();
    if (!prefs.peek) return;
    setPeekKey(requestKey(fresh));
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeekKey(null), PEEK_MS);
  }, [summary, prefs, waiting]);

  const peeked = peekKey ? waiting.find((s) => requestKey(s) === peekKey) ?? null : null;
  const mode: 'dot' | 'strip' | 'peek' | 'open' = hover
    ? 'open'
    : peeked
      ? 'peek'
      : sessions.length === 0
        ? 'dot'
        : 'strip';

  // The content's own height, measured before paint on a change of shape and
  // followed after (rows arriving and leaving).
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    setInnerH(el.offsetHeight);
    const ro = new ResizeObserver(() => setInnerH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode]);

  // The card's size for this shape. Its border is 1px each side.
  const cardW = mode === 'dot' ? CARD_DOT.width : mode === 'strip' ? CARD_STRIP.width : CARD_OPEN_WIDTH;
  const cardH =
    mode === 'dot'
      ? CARD_DOT.height
      : mode === 'strip'
        ? CARD_STRIP.height
        : Math.min(CARD_MAX_HEIGHT, Math.max(CARD_STRIP.height, innerH + 2));

  // Change shape without a jump. Where the clear area passes clicks through,
  // the window simply stays at its largest. Elsewhere: grow the window first,
  // let the card ease to its new size, then shrink the window to fit. Pinned to its snapped corner, the card never
  // moves while the window does.
  useEffect(() => {
    const frame = 2 * PILL_SHADOW_MARGIN;
    const resize = (w: number, h: number) =>
      void window.overcli.invoke('statusPill:resize', { width: w + frame, height: h + frame });
    if (FIXED_WINDOW) {
      if (!fits.current) resize(CARD_OPEN_WIDTH, CARD_MAX_HEIGHT);
      fits.current = { w: CARD_OPEN_WIDTH, h: CARD_MAX_HEIGHT };
      return;
    }
    const prev = fits.current ?? { w: cardW, h: cardH };
    const roomy = { w: Math.max(prev.w, cardW), h: Math.max(prev.h, cardH) };
    fits.current = roomy;
    resize(roomy.w, roomy.h);
    if (roomy.w === cardW && roomy.h === cardH) return;
    const t = setTimeout(() => {
      fits.current = { w: cardW, h: cardH };
      resize(cardW, cardH);
    }, MORPH_MS + 40);
    return () => clearTimeout(t);
  }, [cardW, cardH]);

  const cancelOpen = () => {
    if (openTimer.current) clearTimeout(openTimer.current);
    openTimer.current = null;
  };
  const enter = () => {
    void window.overcli.invoke('statusPill:mouse', { over: true });
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    if (drag.current) return;
    cancelOpen();
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      setHover(true);
      // Touching a peek counts as seeing it: it won't fold back under you.
      if (peekTimer.current) clearTimeout(peekTimer.current);
      setPeekKey(null);
    }, OPEN_AFTER_MS);
  };
  const leave = () => {
    cancelOpen();
    if (drag.current?.moving) return;
    void window.overcli.invoke('statusPill:mouse', { over: false });
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setHover(false), CLOSE_AFTER_MS);
  };

  // Drag from anywhere on the pill. A press that moves a few px is a drag;
  // one that doesn't stays a click. The pointer is only captured once it is
  // a drag — captured from the start, every click would land on the card
  // instead of the button under it.
  const pointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    cancelOpen();
    drag.current = { sx: e.screenX, sy: e.screenY, wx: window.screenX, wy: window.screenY, moving: false };
  };
  const pointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.screenX - d.sx;
    const dy = e.screenY - d.sy;
    if (!d.moving) {
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
      d.moving = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    void window.overcli.invoke('statusPill:dragTo', { x: d.wx + dx, y: d.wy + dy });
  };
  const pointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moving) return;
    swallowClick.current = true;
    setTimeout(() => {
      swallowClick.current = false;
    }, 0);
    void window.overcli.invoke('statusPill:dragEnd');
  };
  const clickCapture = (e: React.MouseEvent) => {
    if (!swallowClick.current) return;
    e.stopPropagation();
    e.preventDefault();
  };
  const handlers = {
    onMouseEnter: enter,
    onMouseLeave: leave,
    onContextMenu: (e: React.MouseEvent) => menu(e),
    onPointerDown: pointerDown,
    onPointerMove: pointerMove,
    onPointerUp: pointerUp,
    onPointerCancel: pointerUp,
    onClickCapture: clickCapture,
  };
  const menu = (e: React.MouseEvent) => {
    e.preventDefault();
    void window.overcli.invoke('statusPill:menu');
  };

  // The border carries the state, so the pill says "busy" or "needs you"
  // from the corner of your eye, not only through its small dots. Needing
  // you also glows for a few beats, then keeps its ring until you answer.
  const top = topState(summary);
  const calling = top === 'needsYou' && mode !== 'open';
  // Working, and nothing waiting on you: the dots breathe. Needing you has
  // the ring instead, so the two never read alike.
  const busy = top === 'working' && mode !== 'open';
  const [dim, setDim] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setDim((d) => !d), BREATH_MS);
    return () => {
      clearInterval(t);
      setDim(false);
    };
  }, [busy]);
  const tint = calling
    ? 'border-amber-500/80'
    : busy
      ? 'border-accent/80'
      : top === 'needsYou' || top === 'working'
      ? 'border-accent/50'
      : top === 'failed'
        ? 'border-red-500/50'
        : 'border-card-strong';
  const shell = `pill-anim select-none overflow-hidden border text-ink ${tint} `;
  const cardStyle: React.CSSProperties = {
    background: FILL,
    boxShadow: calling ? ring(2, 0.3) : SHADOW,
    ...(calling ? { animation: `pill-glow-${glow} 2.4s ease-in-out ${GLOW_BEATS}` } : {}),
  };
  const usage = usageLine(summary);
  const lead = mode === 'strip' ? stripSession(summary) : null;
  const shown = sessions.slice(0, MAX_DOTS);
  const more = sessions.length - shown.length;

  let content: React.ReactNode;
  if (mode === 'dot') {
    content = (
      <div
        className="flex cursor-grab items-center justify-center active:cursor-grabbing"
        style={{ height: CARD_DOT.height - 2 }}
        title={`${statusHeadline(summary)} — drag to move, right-click for options`}
      >
        <span className={'block h-2 w-2 rounded-full border-[1.5px] ' + (summary ? 'border-ink-faint' : 'border-red-500')} />
      </div>
    );
  } else if (mode === 'strip' && lead) {
    const answerable = !!answerFor(lead, true);
    content = (
      <div className="flex items-center gap-2.5 pl-1 pr-2.5" style={{ height: CARD_STRIP.height - 2 }}>
        <span className="flex h-8 cursor-grab items-center gap-[3px] pl-2.5 pr-0.5" title="Drag to move">
          {shown.map((s) => (
            <span
              key={`${s.kind}:${s.id}`}
              className="flex motion-reduce:!opacity-100"
              style={{
                opacity: dim && s.state === 'working' ? 0.4 : 1,
                transition: `opacity ${BREATH_FADE_MS}ms ease-in-out`,
              }}
            >
              <Dot state={s.state} />
            </span>
          ))}
          {more > 0 && <span className="pl-0.5 text-[10px] text-ink-faint">+{more}</span>}
        </span>
        {/* What it is doing or waiting on never gets cut: the name gives way
            first. Waiting, the command gives way before the ask. */}
        <button
          className="flex min-w-0 flex-1 items-baseline gap-1 whitespace-nowrap text-left text-[12px]"
          title={`${lead.title} — ${lead.line}${lead.approval?.what ? `: ${lead.approval.what}` : ''}`}
          onClick={() => send(openAction(lead))}
        >
          {lead.state === 'needsYou' ? (
            <>
              {lead.kind === 'org' && <OrgTag />}
              <span className="max-w-[40%] flex-shrink-0 truncate font-semibold">
                {lead.kind === 'org' ? lead.title : lead.place}
              </span>
              <span className={(lead.kind === 'org' ? 'min-w-0 truncate' : 'flex-shrink-0') + ' text-ink-muted'}>
                {lead.line.charAt(0).toLowerCase() + lead.line.slice(1)}
              </span>
              {lead.approval?.what && (
                <span className="min-w-0 truncate font-mono text-[11px]">{lead.approval.what}</span>
              )}
            </>
          ) : (
            <>
              <span className="min-w-0 truncate font-semibold">{lead.title}</span>
              <span className="max-w-[55%] flex-shrink-0 truncate text-ink-muted">· {lead.line}</span>
            </>
          )}
        </button>
        {answerable ? (
          <button
            className="flex-shrink-0 rounded-full bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-black hover:bg-amber-400"
            title="Allow once"
            onClick={() => send(answerFor(lead, true))}
          >
            {KEY_ALLOW}
          </button>
        ) : (
          <span className="flex-shrink-0 pl-1 text-[11px] tabular-nums text-ink-faint">{timeLabel(lead, now)}</span>
        )}
      </div>
    );
  } else if (mode === 'peek' && peeked) {
    content = (
      <div>
        <div className="flex flex-col gap-2 px-4 pb-3 pt-3.5">
          <div className="flex items-center gap-2">
            <Dot state="needsYou" />
            <span className="truncate text-[13px] font-semibold">{peeked.title}</span>
            {peeked.kind === 'org' && <OrgTag />}
            <span className="ml-auto flex-shrink-0 text-[11px] text-ink-faint">{peeked.place} · just now</span>
          </div>
          <div className="text-[12px] text-ink-muted">{peeked.line}</div>
          <RequestActions session={peeked} />
        </div>
        <div className="h-[3px] bg-card-strong">
          <div className="h-[3px] bg-amber-500" style={{ animation: `pill-countdown ${PEEK_MS}ms linear forwards` }} />
        </div>
      </div>
    );
  } else {
    // Open: the grouped list. It scrolls inside the card's height limit,
    // leaving room for the footer.
    content = (
      <div className="flex flex-col">
        <div className="overflow-y-auto" style={{ maxHeight: CARD_MAX_HEIGHT - 40 }}>
          {!summary ? (
            <div className="px-4 py-3 text-[12px] text-ink-muted">overcli's window is closed.</div>
          ) : sessions.length === 0 ? (
            <div className="px-4 py-3 text-[12px] text-ink-muted">Nothing running or waiting.</div>
          ) : (
            SECTION.map(({ state, label, tone }) => {
              const rows = sessions.filter((s) => s.state === state);
              if (!rows.length) return null;
              const folded = state === 'done' && !showFinished;
              return (
                <div key={state}>
                  <div className="flex items-center border-b border-card px-4 py-2">
                    <span className={`text-[11px] font-semibold uppercase tracking-[0.08em] ${tone}`}>
                      {label} · {rows.length}
                    </span>
                    {state === 'done' && (
                      <button
                        className="ml-auto text-[11.5px] text-ink-muted hover:text-ink"
                        onClick={() => setShowFinished((v) => !v)}
                      >
                        {showFinished ? 'Hide' : 'Show'}
                      </button>
                    )}
                  </div>
                  {!folded && rows.map((s) => <SessionRow key={`${s.kind}:${s.id}`} session={s} now={now} />)}
                </div>
              );
            })
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-card bg-surface-muted px-4 py-2">
          <span
            className="truncate text-[11px] tabular-nums text-ink-faint"
            title="Spend counts turns finished since midnight while overcli was open"
          >
            {usage}
          </span>
          <button
            className="ml-auto flex-shrink-0 text-[11.5px] text-accent hover:underline"
            onClick={() => send({ type: 'showApp' })}
          >
            Open overcli
          </button>
        </div>
      </div>
    );
  }

  // One card for every shape. Its size eases between them; the content keeps
  // its own width, pinned to the same corner, and fades in as it's revealed.
  const align = (end: boolean) => (end ? 'flex-end' : 'flex-start');
  const alignX = anchor.x === 'right' ? 'flex-end' : anchor.x === 'center' ? 'center' : 'flex-start';
  const round = mode === 'dot' || mode === 'strip' ? 20 : 16;
  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        boxSizing: 'border-box',
        padding: PILL_SHADOW_MARGIN,
        display: 'flex',
        justifyContent: alignX,
        alignItems: align(anchor.bottom),
      }}
    >
      <style>{KEYFRAMES}</style>
      <div
        {...handlers}
        className={shell + 'flex flex-shrink-0'}
        style={{
          ...cardStyle,
          width: cardW,
          height: cardH,
          borderRadius: round,
          justifyContent: alignX,
          alignItems: align(anchor.bottom),
          transition: `width ${MORPH_MS}ms ${EASE}, height ${MORPH_MS}ms ${EASE}, border-radius ${MORPH_MS}ms ${EASE}, border-color ${MORPH_MS}ms`,
        }}
      >
        <div
          key={mode}
          ref={inner}
          className="flex-shrink-0"
          style={{ width: cardW - 2, animation: `pill-fade ${MORPH_MS}ms ease-out` }}
        >
          {content}
        </div>
      </div>
    </div>
  );
}

/// Allow / Deny for a chat's request; Open (Review) for anything that needs
/// reading first — a plan, a question, a flow's gate.
function RequestActions({ session: s }: { session: StatusSession }) {
  const allow = answerFor(s, true);
  const approve = orgDecision(s, true);
  /// Sent, waiting for the row to go: no second click on the same step. If
  /// the row is still here a few seconds on, the server said no — the buttons
  /// come back, and Review shows why.
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => setSent(false), 5000);
    return () => clearTimeout(t);
  }, [sent]);
  return (
    <div className="flex flex-col gap-2">
      {s.approval?.what ? (
        <div className="line-clamp-2 break-all rounded-lg border border-card bg-card-strong px-2.5 py-1.5 font-mono text-[11.5px] text-ink-muted">
          {s.approval.what}
        </div>
      ) : s.detail ? (
        <div className="line-clamp-3 rounded-lg border border-card bg-card-strong px-2.5 py-1.5 text-[11.5px] text-ink-muted">
          {s.detail}
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        {approve ? (
          <>
            <button
              disabled={sent}
              className="h-8 rounded-lg bg-accent px-3 text-[12px] font-semibold text-white hover:bg-accent-600 disabled:opacity-50"
              title="Approve this step only. The rest of the run is decided in overcli."
              onClick={() => {
                setSent(true);
                send(approve);
              }}
            >
              Approve
            </button>
            <button
              disabled={sent}
              className="h-8 rounded-lg border border-card-strong px-3 text-[12px] text-ink hover:bg-card-strong disabled:opacity-50"
              onClick={() => {
                setSent(true);
                send(orgDecision(s, false));
              }}
            >
              Refuse
            </button>
            <button className="ml-auto h-8 px-1.5 text-[12px] text-ink-muted hover:text-ink" onClick={() => send(openAction(s))}>
              Review
            </button>
          </>
        ) : allow ? (
          <>
            <button
              className="h-8 rounded-lg bg-accent px-3 text-[12px] font-semibold text-white hover:bg-accent-600"
              onClick={() => send(allow)}
            >
              Allow once <Key>{KEY_ALLOW}</Key>
            </button>
            <button
              className="h-8 rounded-lg border border-card-strong px-3 text-[12px] text-ink hover:bg-card-strong"
              onClick={() => send(answerFor(s, false))}
            >
              Deny <span className="text-ink-faint">{KEY_DENY}</span>
            </button>
            <button className="ml-auto h-8 px-1.5 text-[12px] text-ink-muted hover:text-ink" onClick={() => send(openAction(s))}>
              Open
            </button>
          </>
        ) : (
          <button
            className="h-8 rounded-lg border border-card-strong px-3 text-[12px] text-ink hover:bg-card-strong"
            onClick={() => send(openAction(s))}
          >
            Review
          </button>
        )}
      </div>
    </div>
  );
}

function SessionRow({ session: s, now }: { session: StatusSession; now: number }) {
  if (s.state === 'needsYou') {
    return (
      <div className="border-b border-card px-4 py-2.5">
        <button className="flex w-full min-w-0 items-center gap-2.5 text-left" onClick={() => send(openAction(s))}>
          <Dot state="needsYou" />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[12.5px] font-semibold">{s.title}</span>
              {s.kind === 'org' && <OrgTag />}
            </span>
            <span className="block truncate text-[11.5px] text-ink-muted">
              {s.kind === 'run' ? 'Flow' : s.place} · {s.line}
            </span>
          </span>
        </button>
        <div className="mt-2 pl-[18px]">
          <RequestActions session={s} />
        </div>
      </div>
    );
  }
  return (
    <button
      className="flex w-full flex-col gap-1.5 border-b border-card px-4 py-2 text-left hover:bg-card"
      title={s.kind === 'run' ? 'Open this flow run' : 'Open this conversation'}
      onClick={() => send(openAction(s))}
    >
      <span className="flex w-full min-w-0 items-baseline gap-2">
        <span className="flex-shrink-0 truncate text-[12.5px] font-semibold" style={{ maxWidth: '55%' }}>
          {s.title}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-muted">{s.line}</span>
        <span className="flex-shrink-0 text-[11px] tabular-nums text-ink-faint">{timeLabel(s, now)}</span>
      </span>
      {s.steps && s.state === 'working' && (
        <span
          className="grid w-full gap-[3px]"
          style={{ gridTemplateColumns: `repeat(${Math.min(s.steps.total, 12)}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: Math.min(s.steps.total, 12) }, (_, i) => (
            <span
              key={i}
              className={
                'h-1 rounded-sm ' +
                (i < s.steps!.position - 1 ? 'bg-accent' : i === s.steps!.position - 1 ? 'bg-accent/50' : 'bg-card-strong')
              }
            />
          ))}
        </span>
      )}
    </button>
  );
}
