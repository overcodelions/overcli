import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store';
import { raiseComposer, registerComposer } from '../composerTarget';
import { useRunnerEvents, useRunnersStore } from '../runnersStore';
import { Attachment, StreamEvent } from '@shared/types';
import { ATTACHMENT_ACCEPT, intakeAttachments } from '../attachmentIntake';
import { AttachmentChip } from './AttachmentChip';
import {
  formatServiceMention,
  runningServiceMentions,
  runningServiceSignature,
} from '../serviceLogContext';
import { useServicesStore } from '../servicesStore';
import type { StackView } from '@shared/services';

export interface ComposerProps {
  /// Key into the store's drafts + attachments maps. Use the conversation
  /// id for an existing conversation, or a sentinel like "__welcome__"
  /// for the start page before a conversation exists.
  draftKey: string;
  /// Invoked when the user hits send. Receives the trimmed prompt and
  /// the list of attached images. The caller owns routing the send to a
  /// runner (existing conversation) vs. creating a new conversation first.
  onSend: (prompt: string, attachments: Attachment[]) => void;
  /// True while a runner is streaming a response — shows a Stop button
  /// instead of Send, and calling it here triggers stop.
  isRunning?: boolean;
  onStop?: () => void;
  /// Visual variant. `welcome` is large + centered for the start page;
  /// `compact` is the in-conversation input bar.
  variant?: 'welcome' | 'compact';
  /// Keep the resting outline as visible as the normal composer's focused
  /// outline. Used where the composer is the primary affordance on an
  /// otherwise quiet surface, such as a worker desk.
  strongBorder?: boolean;
  /// Bottom pills (project/branch/mode/model/effort). Rendered by the
  /// caller so each variant can show the appropriate set.
  footer?: React.ReactNode;
  placeholder?: string;
  /// Shown instead of `placeholder` while `disabled`. Defaults to the
  /// onboarding hint, which is right for the welcome page (disabled means "no
  /// CLI installed") and wrong everywhere else — a worker desk disables its
  /// composer while the worker is mid-turn, and telling the user to install a
  /// CLI at that moment is nonsense.
  disabledPlaceholder?: string;
  autoFocus?: boolean;
  /// Monotonic value that, when changed, re-runs the autoFocus effect.
  /// Lets a parent re-grab focus on a user action (e.g. "+ new
  /// conversation") even when the Composer is already mounted.
  focusSignal?: number;
  /// Root directory for @-mention file lookup. When set, typing `@` in
  /// the textarea opens a filterable popover of project files; picking
  /// one inserts its path (relative to this root) into the draft. Omit
  /// to disable the feature.
  rootPath?: string;
  /// Workspace stacks whose live services join file results in the @ menu.
  /// Picking one inserts `@service:<name>`; send resolves its newest log tail.
  serviceWorkspaceIds?: string[];
  /// Workers this composer can `@worker:` — those scoped to its projects.
  /// Picking one inserts the mention; the caller decides what sending it does.
  workerMentions?: ReadonlyArray<MentionableWorker>;
  /// Slash commands available to the active backend. When a non-empty
  /// list is provided, typing `/` at the start of the draft opens a
  /// filterable popover. Names are bare (no leading `/`).
  slashCommands?: SlashCommandEntry[];
  disabled?: boolean;
  /// Optional secondary submit, bound to ⌘⏎ / Ctrl+⏎. Receives the trimmed
  /// draft. Used by the flow composer's "Hold for <step>" action so the same
  /// draft has two destinations without a second text box.
  onModEnter?: (prompt: string) => void;
  /// Runner id whose past `localUser` messages feed the ArrowUp prompt
  /// history. Defaults to `draftKey`, which is correct for regular chat
  /// where the draft key IS the conversation id. Flows draw on a separate
  /// draft key (`flow-hijack:…`) while their messages live under the
  /// participant's conversation id, so they pass that id here explicitly.
  historyConvId?: string;
  /// Why files can't be attached right now; set, the + button is off and a
  /// dropped or pasted file is turned away with this reason.
  attachDisabled?: string;
}

export interface SlashCommandEntry {
  name: string;
  description?: string;
  source?: string;
  /// Shown in amber in place of the description — for a command that's
  /// listed but won't work as things are set up.
  warning?: string;
}

const KONAMI_HINT_TOKENS = ['↑', '↑', '↓', '↓', '←', '→', '←', '→', 'B', 'A', 'Enter'];
const KONAMI_TRIGGER_KEYS = [
  'ArrowUp',
  'ArrowUp',
  'ArrowDown',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowLeft',
  'ArrowRight',
  'b',
  'a',
  'Enter',
];
const EASTER_EGG_CHANCE_PER_FOCUS = 0.005;
const EASTER_EGG_TOKEN_MS = 150;
const EASTER_EGG_COOLDOWN_MS = 15 * 60 * 1000;

const OWEN_LINES = [
  'Hey, Owen here. Nice find. 👋',
  '↑↑↓↓←→←→BA — overcli co-pilot reporting in.',
  'Built by Owen + Dad. This bubble stays between us — no LLM involved.',
  'Achievement unlocked: you found the easter egg. — Owen',
  'Cheat code accepted. Carry on. 🎮',
];

function pickOwenLine(): string {
  return OWEN_LINES[Math.floor(Math.random() * OWEN_LINES.length)];
}


/// Stable empty-array reference used by the attachments selector below.
import { formatWorkerMention, rankWorkerMentions, type MentionableWorker } from '@shared/workerMentions';

/// Returning a fresh `[]` from the selector made Zustand think the value
/// changed on every store tick, which re-triggered the selector, which
/// re-rendered… infinite loop. Module-scoped constant means the selector
/// always returns the same reference when no attachments are queued.
const EMPTY_ATTACHMENTS: ReadonlyArray<Attachment> = Object.freeze([]);

const EMPTY_WORKERS: ReadonlyArray<MentionableWorker> = Object.freeze([]);

type ServiceMentionEntry = ReturnType<typeof runningServiceMentions>[number];
type MentionEntry =
  | { kind: 'worker'; worker: MentionableWorker }
  | { kind: 'service'; service: ServiceMentionEntry }
  | { kind: 'file'; path: string };

export function Composer({
  draftKey,
  onSend,
  isRunning,
  onStop,
  variant = 'compact',
  strongBorder,
  footer,
  placeholder,
  disabledPlaceholder,
  autoFocus,
  focusSignal,
  rootPath,
  serviceWorkspaceIds = [],
  workerMentions = EMPTY_WORKERS,
  slashCommands,
  disabled,
  historyConvId,
  onModEnter,
  attachDisabled,
}: ComposerProps) {
  const draft = useStore((s) => s.conversationDrafts[draftKey] ?? '');
  const setDraft = useStore((s) => s.setDraft);
  const attachments = useStore(
    (s) => s.conversationAttachments[draftKey] ?? (EMPTY_ATTACHMENTS as Attachment[]),
  );
  const addAttachment = useStore((s) => s.addAttachment);
  const removeAttachment = useStore((s) => s.removeAttachment);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const [dragging, setDragging] = useState(false);
  const [rejection, setRejection] = useState<string | null>(null);
  const [easterPlaceholder, setEasterPlaceholder] = useState<string | null>(null);
  const [konamiGlow, setKonamiGlow] = useState(false);
  const historyIndexRef = useRef(-1);
  const historyDraftRef = useRef('');
  const konamiProgressRef = useRef(0);
  const easterTimersRef = useRef<number[]>([]);
  const easterCooldownUntilRef = useRef(0);
  const flashTimeoutRef = useRef<number | null>(null);

  const clearEasterPlaceholder = useCallback(() => {
    if (easterTimersRef.current.length) {
      for (const id of easterTimersRef.current) window.clearTimeout(id);
      easterTimersRef.current = [];
    }
    setEasterPlaceholder(null);
  }, []);

  useEffect(() => clearEasterPlaceholder, [clearEasterPlaceholder]);

  const historyKey = historyConvId ?? draftKey;
  const runnerEvents = useRunnerEvents(historyKey);
  const promptHistory = useMemo(() => {
    if (!runnerEvents || historyKey.startsWith('__')) return [];
    return runnerEvents
      .flatMap((ev) => (ev.kind.type === 'localUser' ? [ev.kind.text.trim()] : []))
      .filter((text) => text.length > 0);
  }, [historyKey, runnerEvents]);

  useEffect(() => {
    historyIndexRef.current = -1;
    historyDraftRef.current = '';
  }, [draftKey]);

  // Auto-grow the textarea up to the variant's max height. Welcome allows a
  // bigger pane since it dominates the screen; compact stays short so the
  // chat above remains visible. Uses CSS `field-sizing: content` (Chromium
  // 123+) so the browser handles sizing — the old JS path set
  // `height = 'auto'` then read `scrollHeight` on every keystroke, which
  // forced a synchronous reflow of the whole FlowRunPane tree.
  const maxHeight = variant === 'welcome' ? 260 : 200;

  useEffect(() => {
    if (!autoFocus) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    // Caret to the end. A pre-filled draft is a prefix the user continues
    // ("About @BRIEF.md — …"), so focusing at position 0 drops them in front
    // of it and the next keystroke lands in the wrong place.
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [autoFocus, draftKey, focusSignal]);

  // Lets the file pane's "Ask" drop a quote into whichever composer is on
  // screen. See composerTarget.
  useEffect(
    () =>
      registerComposer(draftKey, () => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
        el.scrollTop = el.scrollHeight;
      }),
    [draftKey],
  );

  // @-mention state. `mention` is the active trigger (position of the `@`
  // in the draft + the live query typed after it); null when no popover
  // is showing. `mentionFiles` caches the project's file list, fetched
  // lazily on first `@` and reused thereafter.
  const [mention, setMention] = useState<{ at: number; query: string } | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[] | null>(null);
  const [mentionServices, setMentionServices] = useState<ServiceMentionEntry[] | null>(null);
  const [mentionSelected, setMentionSelected] = useState(0);

  useEffect(() => {
    if (!mention || !rootPath || mentionFiles) return;
    let cancelled = false;
    window.overcli.invoke('fs:listFiles', rootPath).then((list) => {
      if (!cancelled) setMentionFiles(list);
    });
    return () => {
      cancelled = true;
    };
  }, [mention, rootPath, mentionFiles]);

  const serviceScopeKey = serviceWorkspaceIds.join('\0');
  // The menu offers only services that are RUNNING, so the cached list is
  // stale as soon as one starts or stops. Resetting on the workspace list
  // alone left a first `@` typed before anything was up holding an empty list
  // for the rest of the session: `[]` is truthy, so the loader below returned
  // early every time after. Watching what is actually live fixes that at the
  // source, and costs one IPC call the next time the menu opens.
  const liveServiceKey = useServicesStore((s) =>
    runningServiceSignature(s.stacks, serviceWorkspaceIds),
  );
  useEffect(() => setMentionServices(null), [serviceScopeKey, liveServiceKey]);

  // What the services store already knows, drawn the moment `@` is typed.
  // The fetch below is a round trip to the main process, so waiting on it
  // meant the menu opened with no services in it and filled them in a beat
  // later — which reads as "it did not find them" and is why anyone would
  // stop typing and look. Subscribing to the signature rather than to
  // `stacks` matters: the stacks object is replaced several times a second
  // while services are logging, and depending on it would re-render the
  // composer on every batch of output.
  const storeServices = useMemo(
    () =>
      runningServiceMentions(
        serviceWorkspaceIds
          .map((id) => useServicesStore.getState().stacks[id])
          .filter((stack): stack is StackView => !!stack),
      ),
    [serviceScopeKey, liveServiceKey],
  );
  useEffect(() => {
    if (!mention || serviceWorkspaceIds.length === 0 || mentionServices) return;
    let cancelled = false;
    window.overcli.invoke('services:viewAll', serviceWorkspaceIds).then((views) => {
      if (cancelled) return;
      setMentionServices(runningServiceMentions(views));
    });
    return () => { cancelled = true; };
  }, [mention, serviceScopeKey, mentionServices]);

  const mentionMatches = useMemo(() => {
    if (!mention) return [];
    const workers = rankWorkerMentions(workerMentions, mention.query)
      .slice(0, 4)
      .map((worker): MentionEntry => ({ kind: 'worker', worker }));
    // `@worker:` typed out means a worker, not a file named "worker".
    if (/^worker:/i.test(mention.query)) return workers;
    const services = rankServiceMentionMatches(mentionServices ?? storeServices, mention.query)
      .map((service): MentionEntry => ({ kind: 'service', service }));
    const files = rootPath
      ? rankMentionMatches(mentionFiles ?? [], mention.query, rootPath)
          .map((path): MentionEntry => ({ kind: 'file', path }))
      : [];
    return [...workers, ...services, ...files].slice(0, 8);
  }, [mention, mentionFiles, mentionServices, storeServices, rootPath, workerMentions]);

  useEffect(() => {
    setMentionSelected(0);
  }, [mention?.query]);

  const closeMention = () => setMention(null);

  const applyMention = (entry: MentionEntry) => {
    if (!mention) return;
    const before = draft.slice(0, mention.at);
    const afterStart = mention.at + 1 + mention.query.length;
    const after = draft.slice(afterStart);
    const insertion = entry.kind === 'worker'
      ? `${formatWorkerMention(entry.worker.name)} `
      : entry.kind === 'service'
        ? `${formatServiceMention(entry.service.name)} `
        : `@${relativeTo(entry.path, rootPath ?? '')} `;
    const next = before + insertion + after;
    setDraft(draftKey, next);
    setMention(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const caret = before.length + insertion.length;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  // /-command state. Unlike @-mentions, slash commands are only valid at
  // the very start of the message — the CLIs ignore them anywhere else —
  // so the trigger fires only when the draft begins with `/` and the
  // caret is still inside that first word (no whitespace typed yet).
  const [slash, setSlash] = useState<{ query: string } | null>(null);
  const [slashSelected, setSlashSelected] = useState(0);

  const slashMatches = useMemo(() => {
    if (!slash || !slashCommands?.length) return [];
    return rankSlashMatches(slashCommands, slash.query).slice(0, 8);
  }, [slash, slashCommands]);

  useEffect(() => {
    setSlashSelected(0);
  }, [slash?.query]);

  const applySlash = (name: string) => {
    if (!slash) return;
    const firstSpace = draft.indexOf(' ');
    const tail = firstSpace >= 0 ? draft.slice(firstSpace) : '';
    const insertion = `/${name} `;
    const next = insertion + tail.replace(/^\s+/, '');
    setDraft(draftKey, next);
    setSlash(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const caret = insertion.length;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  const updateSlashFromCaret = (value: string, caret: number) => {
    if (!slashCommands?.length) {
      setSlash(null);
      return;
    }
    if (!value.startsWith('/')) {
      setSlash(null);
      return;
    }
    const firstSpace = value.indexOf(' ');
    const wordEnd = firstSpace === -1 ? value.length : firstSpace;
    if (caret > wordEnd) {
      setSlash(null);
      return;
    }
    setSlash({ query: value.slice(1, wordEnd) });
  };

  const updateMentionFromCaret = (value: string, caret: number) => {
    if (!rootPath && serviceWorkspaceIds.length === 0 && workerMentions.length === 0) return;
    // Walk backward from the caret looking for an `@` that's either at
    // start-of-text or preceded by whitespace, with no whitespace between
    // it and the caret. That's our trigger — anything else closes the
    // popover.
    let i = caret - 1;
    while (i >= 0) {
      const ch = value[i];
      if (ch === '@') {
        const prev = i > 0 ? value[i - 1] : '';
        if (i === 0 || /\s/.test(prev)) {
          const query = value.slice(i + 1, caret);
          if (/\s/.test(query)) {
            setMention(null);
            return;
          }
          setMention({ at: i, query });
          return;
        }
        setMention(null);
        return;
      }
      if (/\s/.test(ch)) {
        setMention(null);
        return;
      }
      i -= 1;
    }
    setMention(null);
  };

  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      if (attachDisabled) {
        setRejection(attachDisabled);
        return;
      }
      setRejection(null);
      const { attachments: picked, rejections } = await intakeAttachments(files);
      for (const a of picked) addAttachment(draftKey, a);
      setRejection(rejections.at(-1) ?? null);
    },
    [addAttachment, draftKey, attachDisabled],
  );

  const commit = () => {
    const text = draft.trim();
    if (!text && attachments.length === 0) return;
    historyIndexRef.current = -1;
    historyDraftRef.current = '';
    onSend(text, attachments);
  };

  const recallPrompt = useCallback(
    (dir: 'up' | 'down'): boolean => {
      if (promptHistory.length === 0) return false;
      if (dir === 'up') {
        if (historyIndexRef.current === -1) {
          if (draft.length > 0) return false;
          historyDraftRef.current = draft;
          historyIndexRef.current = promptHistory.length - 1;
        } else if (historyIndexRef.current > 0) {
          historyIndexRef.current -= 1;
        }
        const next = promptHistory[historyIndexRef.current] ?? '';
        setDraft(draftKey, next);
        return true;
      }
      if (historyIndexRef.current === -1) return false;
      if (historyIndexRef.current < promptHistory.length - 1) {
        historyIndexRef.current += 1;
        setDraft(draftKey, promptHistory[historyIndexRef.current] ?? '');
      } else {
        historyIndexRef.current = -1;
        setDraft(draftKey, historyDraftRef.current);
      }
      return true;
    },
    [draft, draftKey, promptHistory, setDraft],
  );

  const maybeFlashEasterPlaceholder = useCallback(() => {
    if (disabled) return;
    if (draft.length > 0) return;
    const now = Date.now();
    if (now < easterCooldownUntilRef.current) return;
    if (Math.random() >= EASTER_EGG_CHANCE_PER_FOCUS) return;
    clearEasterPlaceholder();
    easterCooldownUntilRef.current = now + EASTER_EGG_COOLDOWN_MS;
    KONAMI_HINT_TOKENS.forEach((token, idx) => {
      easterTimersRef.current.push(
        window.setTimeout(() => {
          setEasterPlaceholder(token);
        }, idx * EASTER_EGG_TOKEN_MS),
      );
    });
    easterTimersRef.current.push(
      window.setTimeout(() => {
        setEasterPlaceholder(null);
      }, KONAMI_HINT_TOKENS.length * EASTER_EGG_TOKEN_MS),
    );
  }, [clearEasterPlaceholder, disabled, draft.length]);

  const runKonamiFlash = useCallback(() => {
    const target = sendButtonRef.current ?? textareaRef.current;
    const rect = target?.getBoundingClientRect();
    const x = rect ? rect.left + rect.width / 2 : window.innerWidth * 0.75;
    const y = rect ? rect.top + rect.height / 2 : window.innerHeight * 0.8;
    document.body.style.setProperty('--konami-ripple-x', `${Math.round(x)}px`);
    document.body.style.setProperty('--konami-ripple-y', `${Math.round(y)}px`);
    document.body.classList.remove('konami-screen-ripple');
    // Reflow so rapid repeat retriggers the animation class.
    void document.body.offsetWidth;
    document.body.classList.add('konami-screen-ripple');
    if (flashTimeoutRef.current) window.clearTimeout(flashTimeoutRef.current);
    flashTimeoutRef.current = window.setTimeout(() => {
      document.body.classList.remove('konami-screen-ripple');
      flashTimeoutRef.current = null;
    }, 760);
  }, []);

  useEffect(
    () => () => {
      if (flashTimeoutRef.current) window.clearTimeout(flashTimeoutRef.current);
      document.body.classList.remove('konami-screen-ripple');
    },
    [],
  );

  const dropOwenBubble = useCallback(() => {
    if (draftKey.startsWith('__')) return;
    const event: StreamEvent = {
      id: `egg-${crypto.randomUUID()}`,
      timestamp: Date.now(),
      raw: '',
      kind: {
        type: 'easterEgg',
        from: 'Owen Farr',
        text: pickOwenLine(),
      },
      revision: 0,
    };
    useRunnersStore.getState().patchRunner(draftKey, (runner) => ({
      events: [...runner.events, event],
    }));
  }, [draftKey]);

  const advanceKonami = useCallback((rawKey: string): boolean => {
    const key = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
    const expected = KONAMI_TRIGGER_KEYS[konamiProgressRef.current];
    if (key === expected) {
      konamiProgressRef.current += 1;
      if (konamiProgressRef.current === KONAMI_TRIGGER_KEYS.length) {
        konamiProgressRef.current = 0;
        setKonamiGlow((v) => !v);
        runKonamiFlash();
        dropOwenBubble();
        return true;
      }
      return false;
    }
    konamiProgressRef.current = key === KONAMI_TRIGGER_KEYS[0] ? 1 : 0;
    return false;
  }, [runKonamiFlash, dropOwenBubble]);

  // Auto-fade the persistent text glow after 30s so it doesn't bleed into
  // real typing if the user forgets it's on.
  useEffect(() => {
    if (!konamiGlow) return;
    const t = window.setTimeout(() => setKonamiGlow(false), 30000);
    return () => window.clearTimeout(t);
  }, [konamiGlow]);

  return (
    <div
      className={
        // Theme-aware border so light mode actually shows a line (black
        // alpha) and dark mode stays subtle (white alpha) — same family
        // as the sidebar, which also uses the card border token now.
        'relative flex flex-col rounded-2xl border transition-colors ' +
        (strongBorder ? 'border-card-strong ' : 'border-card ') +
        (variant === 'welcome'
          ? 'bg-card-strong shadow-xl shadow-black/30 '
          : 'bg-card focus-within:border-card-strong ') +
        (dragging ? 'ring-2 ring-accent/50 border-accent/40' : '')
      }
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        // Only clear if leaving to somewhere outside the composer — avoids
        // flicker when moving between child elements.
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (e.dataTransfer.files.length) void handleFiles(e.dataTransfer.files);
      }}
    >
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3">
          {attachments.map((a) => (
            <AttachmentChip
              key={a.id}
              attachment={a}
              onRemove={() => removeAttachment(draftKey, a.id)}
            />
          ))}
        </div>
      )}
      {mention && mentionMatches.length > 0 && (
        <MentionPopover
          variant={variant}
          matches={mentionMatches}
          selected={mentionSelected}
          rootPath={rootPath ?? ''}
          onHover={setMentionSelected}
          onPick={applyMention}
        />
      )}
      {slash && slashMatches.length > 0 && !mention && (
        <SlashPopover
          matches={slashMatches}
          selected={slashSelected}
          onHover={setSlashSelected}
          onPick={(entry) => applySlash(entry.name)}
        />
      )}
      <textarea
        ref={textareaRef}
        value={draft}
        onFocus={() => {
          raiseComposer(draftKey);
          maybeFlashEasterPlaceholder();
        }}
        onChange={(e) => {
          if (easterPlaceholder) clearEasterPlaceholder();
          historyIndexRef.current = -1;
          const value = e.target.value;
          setDraft(draftKey, value);
          const caret = e.target.selectionStart ?? value.length;
          updateMentionFromCaret(value, caret);
          updateSlashFromCaret(value, caret);
        }}
        onKeyUp={(e) => {
          // Caret may move without the value changing (arrow keys, click).
          // Re-evaluate popover state on those too.
          if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') {
            const el = e.currentTarget;
            const caret = el.selectionStart ?? el.value.length;
            updateMentionFromCaret(el.value, caret);
            updateSlashFromCaret(el.value, caret);
          }
        }}
        onClick={(e) => {
          const el = e.currentTarget;
          const caret = el.selectionStart ?? el.value.length;
          updateMentionFromCaret(el.value, caret);
          updateSlashFromCaret(el.value, caret);
        }}
        onBlur={() => {
          clearEasterPlaceholder();
          // Delay so a click inside a popover can fire first.
          setTimeout(() => {
            setMention(null);
            setSlash(null);
          }, 120);
        }}
        onKeyDown={(e) => {
          if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            const matchedKonami = advanceKonami(e.key);
            if (matchedKonami && e.key === 'Enter') {
              e.preventDefault();
              return;
            }
          }
          if (mention && mentionMatches.length > 0) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setMentionSelected((s) => Math.min(mentionMatches.length - 1, s + 1));
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setMentionSelected((s) => Math.max(0, s - 1));
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              const pick = mentionMatches[mentionSelected];
              if (pick) applyMention(pick);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              closeMention();
              return;
            }
          }
          if (slash && slashMatches.length > 0 && !mention) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSlashSelected((s) => Math.min(slashMatches.length - 1, s + 1));
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSlashSelected((s) => Math.max(0, s - 1));
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              const pick = slashMatches[slashSelected];
              if (pick) applySlash(pick.name);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setSlash(null);
              return;
            }
          }
          if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === 'ArrowUp') {
            if (recallPrompt('up')) {
              e.preventDefault();
              return;
            }
          }
          if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === 'ArrowDown') {
            if (recallPrompt('down')) {
              e.preventDefault();
              return;
            }
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && onModEnter) {
            e.preventDefault();
            const text = draft.trim();
            if (text) onModEnter(text);
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape' && isRunning) {
            e.preventDefault();
            onStop?.();
          }
        }}
        onPaste={(e) => {
          // Grab any image payloads off the clipboard (e.g. macOS Cmd+Shift+4
          // then paste). Don't preventDefault — plain text paste should
          // still fill the textarea as normal.
          const items = Array.from(e.clipboardData.items);
          const files = items
            .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
            .map((it) => it.getAsFile())
            .filter((f): f is File => !!f);
          if (files.length) {
            e.preventDefault();
            void handleFiles(files);
          }
        }}
        disabled={disabled}
        spellCheck={false}
        placeholder={
          disabled
            ? (disabledPlaceholder ?? 'Install a CLI above to get started')
            : (easterPlaceholder ?? placeholder ?? 'Message...')
        }
        rows={variant === 'welcome' ? 3 : 2}
        style={{ fieldSizing: 'content', minHeight: 48, maxHeight } as React.CSSProperties}
        className={
          'bg-transparent resize-none outline-none select-text placeholder-ink-faint ' +
          (easterPlaceholder ? 'placeholder-konami ' : '') +
          (konamiGlow ? 'composer-konami-glow ' : '') +
          (disabled ? 'opacity-40 cursor-not-allowed ' : '') +
          (variant === 'welcome' ? 'text-base px-5 pt-4 pb-2' : 'text-sm px-3.5 py-2.5')
        }
      />
      <div
        className={
          'flex items-center gap-2 ' +
          (variant === 'welcome' ? 'px-3 pb-3' : 'px-2 pb-2')
        }
      >
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={!!attachDisabled}
          className="w-8 h-8 flex items-center justify-center text-ink-muted hover:text-ink rounded-full hover:bg-card disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink-muted"
          title={attachDisabled ?? 'Attach image or text file'}
          aria-label={attachDisabled ? `Attach a file — ${attachDisabled}` : 'Attach image or text file'}
        >
          +
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept={ATTACHMENT_ACCEPT}
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void handleFiles(e.target.files);
            // Clear value so re-picking the same file re-triggers onChange.
            e.target.value = '';
          }}
        />
        <div className="flex-1 flex flex-wrap items-center gap-2 min-w-0">
          {footer}
        </div>
        {isRunning ? (
          <button
            onClick={onStop}
            className="px-3 py-1 rounded-full bg-red-500/20 text-red-300 hover:bg-red-500/30 text-xs"
          >
            Stop
          </button>
        ) : (
          <button
            ref={sendButtonRef}
            onClick={commit}
            disabled={disabled || (!draft.trim() && attachments.length === 0)}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-accent/30 text-ink hover:bg-accent/50 disabled:opacity-30 disabled:hover:bg-accent/30"
            title="Send (⏎)"
          >
            ↑
          </button>
        )}
      </div>
      {rejection && (
        <div className="px-3 pb-2 text-[10px] text-amber-400">{rejection}</div>
      )}
    </div>
  );
}


function MentionPopover({
  variant,
  matches,
  selected,
  rootPath,
  onHover,
  onPick,
}: {
  variant: 'welcome' | 'compact';
  matches: MentionEntry[];
  selected: number;
  rootPath: string;
  onHover: (i: number) => void;
  onPick: (entry: MentionEntry) => void;
}) {
  return (
    <div
      className={
        'absolute left-3 right-3 bottom-full mb-2 z-40 bg-surface-elevated border border-card-strong rounded-lg shadow-xl overflow-hidden ' +
        (variant === 'welcome' ? 'max-w-[640px]' : '')
      }
    >
      <div className="px-3 py-1.5 text-[10px] uppercase tracking-wide text-ink-faint border-b border-card">
        {matches.some((m) => m.kind === 'worker') ? 'Ask a worker, or reference a service or file' : 'Reference a running service or file'}
      </div>
      <div className="max-h-[260px] overflow-y-auto py-1">
        {matches.map((entry, i) => {
          const rel = entry.kind === 'file' ? relativeTo(entry.path, rootPath) : '';
          const slash = rel.lastIndexOf('/');
          const name = entry.kind === 'worker'
            ? entry.worker.name
            : entry.kind === 'service'
              ? entry.service.name
              : slash >= 0 ? rel.slice(slash + 1) : rel;
          const detail = entry.kind === 'worker'
            ? `worker · ${entry.worker.enabled === false ? 'paused' : entry.worker.tagline?.trim() || 'answers here'}`
            : entry.kind === 'service'
              ? `${formatServiceMention(entry.service.name)} · ${entry.service.status}`
              : slash >= 0 ? rel.slice(0, slash) : '';
          const key = entry.kind === 'worker'
            ? `worker:${entry.worker.id}`
            : entry.kind === 'service'
              ? `service:${entry.service.workspaceId}:${entry.service.serviceId}`
              : `file:${entry.path}`;
          return (
            <button
              key={key}
              // Use mousedown so the textarea's onBlur doesn't fire first
              // and tear down the popover before the click registers.
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(entry);
              }}
              onMouseEnter={() => onHover(i)}
              className={
                'w-full text-left px-3 py-1 text-xs font-mono flex items-baseline gap-2 ' +
                (i === selected ? 'bg-accent/20 text-ink' : 'text-ink-muted hover:bg-card-strong')
              }
            >
              <span className="truncate">{name}</span>
              {detail && <span className="text-[10px] text-ink-faint truncate">{detail}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SlashPopover({
  matches,
  selected,
  onHover,
  onPick,
}: {
  matches: SlashCommandEntry[];
  selected: number;
  onHover: (i: number) => void;
  onPick: (entry: SlashCommandEntry) => void;
}) {
  return (
    <div className="absolute left-3 right-3 bottom-full mb-2 z-40 bg-surface-elevated border border-card-strong rounded-lg shadow-xl overflow-hidden">
      <div className="px-3 py-1.5 text-[10px] uppercase tracking-wide text-ink-faint border-b border-card">
        Slash command
      </div>
      <div className="max-h-[260px] overflow-y-auto py-1">
        {matches.map((entry, i) => (
          <button
            key={entry.name}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(entry);
            }}
            onMouseEnter={() => onHover(i)}
            className={
              'w-full text-left px-3 py-1 text-xs flex items-baseline gap-2 ' +
              (i === selected ? 'bg-accent/20 text-ink' : 'text-ink-muted hover:bg-card-strong')
            }
          >
            <span className="font-mono">/{entry.name}</span>
            {entry.warning ? (
              <span className="text-[10px] text-amber-700 dark:text-amber-300 truncate">
                {entry.warning}
              </span>
            ) : entry.description && (
              <span className="text-[10px] text-ink-faint truncate">{entry.description}</span>
            )}
            {entry.source && (
              <span className="ml-auto text-[9px] uppercase tracking-wide text-ink-faint">
                {entry.source}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

function rankSlashMatches(entries: SlashCommandEntry[], query: string): SlashCommandEntry[] {
  if (!query) {
    return [...entries].sort((a, b) => a.name.localeCompare(b.name));
  }
  const q = query.toLowerCase();
  const scored: Array<[SlashCommandEntry, number]> = [];
  for (const e of entries) {
    const n = e.name.toLowerCase();
    let score = 0;
    if (n === q) score = 1000;
    else if (n.startsWith(q)) score = 500 - n.length;
    else if (n.includes(q)) score = 300 - n.length;
    else if ((e.description ?? '').toLowerCase().includes(q)) score = 100;
    else continue;
    scored.push([e, score]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.map((x) => x[0]);
}

function relativeTo(full: string, root: string): string {
  if (!root) return full;
  if (full.startsWith(root + '/')) return full.slice(root.length + 1);
  if (full === root) return '';
  if (full.startsWith(root)) return full.slice(root.length);
  return full;
}

function rankMentionMatches(files: string[], query: string, root: string): string[] {
  if (!query.trim()) {
    return files.slice(0, 50);
  }
  const q = query.toLowerCase();
  const scored: Array<[string, number]> = [];
  for (const f of files) {
    const rel = relativeTo(f, root).toLowerCase();
    const name = rel.split('/').pop() ?? '';
    let score = 0;
    if (name === q) score = 1000;
    else if (name.startsWith(q)) score = 500 - name.length;
    else if (name.includes(q)) score = 300 - name.length;
    else if (rel.includes(q)) score = 100 - rel.length;
    else continue;
    scored.push([f, score]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.map((x) => x[0]);
}

function rankServiceMentionMatches(
  services: ServiceMentionEntry[],
  query: string,
): ServiceMentionEntry[] {
  const q = query.toLowerCase().replace(/^service:/, '');
  if (!q) return [...services].sort((a, b) => a.name.localeCompare(b.name));
  return services
    .map((service): [ServiceMentionEntry, number] => {
      const id = service.serviceId.toLowerCase();
      const name = service.name.toLowerCase();
      if (id === q || name === q) return [service, 1_000];
      if (id.startsWith(q) || name.startsWith(q)) return [service, 500 - name.length];
      if (id.includes(q) || name.includes(q)) return [service, 300 - name.length];
      return [service, -1];
    })
    .filter((entry) => entry[1] >= 0)
    .sort((a, b) => b[1] - a[1])
    .map(([service]) => service);
}
