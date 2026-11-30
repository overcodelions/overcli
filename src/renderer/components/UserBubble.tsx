import { Attachment } from '@shared/types';
import { FlowStepCards } from './flows/FlowStepCards';
import { isFlowStepTurn, isFlowNoteTurn, parseFlowNote } from './flows/flowStepSections';
import { agentContextLabels, visibleUserPrompt } from '../visibleUserPrompt';

export function UserBubble({ text, attachments }: { text: string; attachments?: Attachment[] }) {
  const hasAttachments = attachments && attachments.length > 0;

  // Flow step turns render as a centered "system" card rather than a user
  // bubble — the flow driver is speaking, not the human. This covers both
  // the live form (a marker-prefixed display text) and the reloaded form
  // (the raw model prompt, restored from the CLI transcript after a
  // restart). Launch attachments ride along with the first step that
  // consumes the user prompt; FlowStepCards renders them so the images the
  // user dropped in are visible on the step card, not just sent to the model.
  if (isFlowStepTurn(text)) {
    return <FlowStepCards text={text} attachments={attachments} />;
  }

  // Short turns the runtime sends between steps — same reasoning as above,
  // the flow driver is speaking. They carry no attachments and no structure,
  // so they render as a single quiet line rather than a card.
  if (isFlowNoteTurn(text)) {
    const note = parseFlowNote(text);
    if (note) return <FlowNote text={note} />;
  }

  const visibleText = visibleUserPrompt(text, !!hasAttachments);
  const hasText = visibleText.trim().length > 0;
  const sentWith = agentContextLabels(text);
  return (
    <div className="flex flex-col items-end gap-1">
    {sentWith.length > 0 && (
      <div className="text-[11px] text-ink-faint" title="Passed to the agent with this message">
        ↳ Sent with {sentWith.join(' · ')}
      </div>
    )}
    <div className="flex justify-end w-full">
      <div
        className="max-w-[75%] rounded-2xl overflow-hidden select-text"
        style={{
          background: 'rgba(124, 139, 255, 0.18)',
          border: '1px solid rgba(124, 139, 255, 0.28)',
        }}
      >
        {hasAttachments && (
          <div className="flex flex-wrap gap-1 p-1.5">
            {attachments!.map((a) =>
              a.mimeType.startsWith('image/') ? (
                <img
                  key={a.id}
                  src={`data:${a.mimeType};base64,${a.dataBase64}`}
                  alt={a.label ?? 'attached image'}
                  className="rounded-lg max-h-[220px] max-w-[320px] object-contain bg-black/30"
                />
              ) : (
                <div
                  key={a.id}
                  className="rounded-lg bg-black/30 px-2.5 py-1.5 text-xs text-ink-muted font-mono flex items-center gap-2"
                  title={a.label ?? ''}
                >
                  <span className="text-[10px] uppercase tracking-wider text-ink-faint">
                    {fileExtLabel(a)}
                  </span>
                  <span className="truncate max-w-[260px]">{a.label ?? 'file'}</span>
                </div>
              ),
            )}
          </div>
        )}
        {hasText && (
          <div className="px-3.5 py-2 text-sm whitespace-pre-wrap">{visibleText}</div>
        )}
      </div>
    </div>
    </div>
  );
}

/// One centered line for a runtime-authored note. Deliberately quieter than
/// FlowStepCards: these are housekeeping turns between steps, not work.
function FlowNote({ text }: { text: string }) {
  return (
    <div className="flex justify-center my-0.5">
      <div className="max-w-[820px] flex items-baseline gap-1.5 px-3 py-1 text-xs text-ink-muted select-text">
        <span className="text-[10px] uppercase tracking-wider text-ink-faint shrink-0">⚙ flow</span>
        <span>{text}</span>
      </div>
    </div>
  );
}

function fileExtLabel(a: Attachment): string {
  if (a.label) {
    const dot = a.label.lastIndexOf('.');
    if (dot > 0 && dot < a.label.length - 1) return a.label.slice(dot + 1).toLowerCase();
  }
  const slash = a.mimeType.indexOf('/');
  if (slash > 0) return a.mimeType.slice(slash + 1).toLowerCase();
  return 'file';
}
