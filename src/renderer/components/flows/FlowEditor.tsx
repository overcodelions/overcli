// Flow builder editor. Vertical list of step cards + a flow-header card +
// a right-side YAML preview pane.
//
// Phase 3 fills out the full editor; Phase 2 ships a working
// name/description editor + a YAML hand-edit textarea so users can save
// flows from day one. The proper card UI comes in the next phase.

import { useEffect, useMemo, useState } from 'react';

import { useFlowsStore } from '../../flowsStore';
import { useStore } from '../../store';
import { serializeFlow } from '@shared/flows/yaml';
import { flowProjectPath, normalizeFlowTag } from '@shared/flows/schema';
import { TAG_AXES } from '@shared/flows/tagTaxonomy';
import { validateFlow } from '@shared/flows/validation';
import { lintFlow, optimizeInstructionFor } from '@shared/flows/lint';
import { FlowAiEdit, type AiEditSeed } from './FlowAiEdit';
import { FlowStepCard } from './FlowStepCard';
import { FlowPipelineDiagram } from './FlowPipelineDiagram';
import { FlowParticipantsCard } from './FlowParticipantsCard';

/// DOM id for a step's card. Used by the pipeline diagram to scroll the
/// clicked step into view.
function stepCardDomId(stepId: string): string {
  return `flow-step-card-${stepId}`;
}

export function FlowEditor() {
  const projects = useStore((s) => s.projects);
  const editor = useFlowsStore((s) => s.editor);
  const draft = useFlowsStore((s) => s.editorDraft);
  const closeEditor = useFlowsStore((s) => s.closeEditor);
  const updateDraft = useFlowsStore((s) => s.updateDraft);
  const saveDraft = useFlowsStore((s) => s.saveDraft);
  const saveOrgDraft = useFlowsStore((s) => s.saveOrgDraft);
  const addStep = useFlowsStore((s) => s.addStep);
  const saveError = useFlowsStore((s) => s.editorSaveError);

  // Editing an existing flow defaults to saving back to the layer it came
  // from. Defaulting to 'user' meant Save on a project flow quietly forked a
  // user copy — and made an id rename leave the original file behind under
  // its old name instead of moving it.
  // Opening a worker-drafted flow in the builder is adoption: it saves as a
  // normal user flow, which also lifts it out of the generated bucket the
  // library hides. There is no "save it back as generated" — the point of that
  // bucket is that nobody hand-maintains what's in it.
  const [target, setTarget] = useState<'user' | 'project'>(
    editor.kind === 'editing' && draft?.source === 'project' ? 'project' : 'user',
  );
  const [selectedProject, setSelectedProject] = useState<string>(
    (draft ? flowProjectPath(draft) : undefined) ?? projects[0]?.path ?? '',
  );
  // An org worker's flow lives on its server, not on this machine: Save goes
  // there, never to a local flows dir (where it would overwrite a local flow
  // of the same id). `everyone` changes it for every worker that runs it; off,
  // the server copies it for this worker alone.
  const org = editor.kind === 'org' ? editor : null;
  const [everyone, setEveryone] = useState(false);
  const [yamlMode, setYamlMode] = useState(false);
  const [yamlText, setYamlText] = useState('');
  const [saving, setSaving] = useState(false);
  const [showYaml, setShowYaml] = useState(false);
  // Set by the cost panel's "Fix with AI"; fills the AI box without sending.
  const [aiSeed, setAiSeed] = useState<AiEditSeed | null>(null);

  const yaml = useMemo(() => (draft ? serializeFlow(draft) : ''), [draft]);
  const validation = useMemo(() => (draft ? validateFlow(draft) : null), [draft]);
  // Cost lint, not correctness: these never gate saving. Same rules the
  // runtime applies at launch (main/flows/preflight.ts), run here so the
  // user sees them while they can still cheaply act on them.
  const lint = useMemo(() => (draft ? lintFlow(draft) : []), [draft]);

  // Sync the YAML textarea to the draft when not in yaml-mode (so switching
  // out of structured mode reflects current edits) — when in yaml mode we
  // let the user own the text.
  useEffect(() => {
    if (!yamlMode) setYamlText(yaml);
  }, [yaml, yamlMode]);

  if (!draft) {
    return (
      <div className="p-6 text-sm text-ink-muted">
        No draft. Pick a flow from the library or create a new one.
      </div>
    );
  }

  async function handleSave() {
    setSaving(true);
    try {
      if (org) await saveOrgDraft(everyone);
      else await saveDraft(target, target === 'project' ? selectedProject : undefined);
      // On success the store closes the editor + sets justSaved, so this
      // component unmounts and the library shows the confirmation banner.
      // On failure the store keeps the editor open and sets editorSaveError.
    } finally {
      setSaving(false);
    }
  }

  function scrollToStep(stepId: string) {
    const el = document.getElementById(stepCardDomId(stepId));
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function applyYaml() {
    if (!draft) return;
    let result;
    try {
      result = await window.overcli.invoke('flows:validate', {
        yaml: yamlText,
        id: draft.id,
      });
    } catch (err) {
      alert('Could not validate YAML: ' + (err instanceof Error ? err.message : String(err)));
      return;
    }
    if (!result.ok) {
      alert('YAML errors:\n' + result.errors.map((e) => `  ${e.path}: ${e.message}`).join('\n'));
      return;
    }
    // Everything the YAML authors comes across; only where the flow lives
    // (id, source, filePath) stays with the draft. Copying steps without
    // participants left every step pointing at an id the draft didn't have.
    updateDraft({
      name: result.flow.name,
      description: result.flow.description,
      input: result.flow.input,
      defaultPrompt: result.flow.defaultPrompt,
      participants: result.flow.participants,
      steps: result.flow.steps,
      tags: result.flow.tags,
    });
    setYamlMode(false);
  }

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="flex items-center gap-3 mb-4">
        <button
          onClick={closeEditor}
          className="text-xs text-ink-faint hover:text-ink px-2 py-1 rounded hover:bg-white/5"
        >
          ← Library
        </button>
        <div className="text-2xl font-semibold">
          {org ? `${org.workerName}'s flow` : editor.kind === 'new' ? 'New flow' : 'Edit flow'}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {org ? (
            <OrgSaveScope org={org} everyone={everyone} onEveryone={setEveryone} />
          ) : (
          <>
          <select
            value={target}
            onChange={(e) => setTarget(e.target.value as 'user' | 'project')}
            className="text-xs bg-card-strong rounded px-2 py-1"
          >
            <option value="user">User (available everywhere)</option>
            <option value="project">Project (.overcli/flows/)</option>
          </select>
          {target === 'project' && (
            <select
              value={selectedProject}
              onChange={(e) => setSelectedProject(e.target.value)}
              className="text-xs bg-card-strong rounded px-2 py-1"
            >
              <option value="">Pick a project…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.path}>{p.name}</option>
              ))}
            </select>
          )}
          </>
          )}
          <button
            onClick={handleSave}
            disabled={saving || (!org && target === 'project' && !selectedProject) || !validation?.ok}
            className="text-xs px-3 py-1.5 rounded-md bg-accent text-white hover:opacity-90 disabled:opacity-50"
            title={!validation?.ok ? 'Fix validation errors before saving.' : undefined}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      {saveError && (
        <div className="text-xs text-red-700 dark:text-red-300 bg-red-500/10 border border-red-500/20 rounded p-3 mb-4">
          {saveError}
        </div>
      )}

      {/* AI editing sits above the two-column body and spans it: the same
          CLI that drafts a flow from scratch, pointed at this draft. It
          patches the in-memory draft only, so the Save button below stays
          the single point where anything reaches disk. */}
      <FlowAiEdit draft={draft} seed={aiSeed} />

      {/* Cost warnings sit with the AI editor, above the two-column body,
          not at the foot of the step list: a flow is long, and a warning
          you only meet after scrolling past every step card arrives too
          late to change what you were about to do. Never gates Save —
          the flow is valid, just pricier than it needs to be. */}
      {lint.length > 0 && (
        <div className="mb-4 text-xs text-sky-700 dark:text-sky-300 bg-sky-500/10 border border-sky-500/20 rounded-lg p-3">
          <div className="flex items-start gap-3 mb-1">
            <div className="font-semibold flex-1">This flow will run — but it costs more than it needs to</div>
            <button
              onClick={() => setAiSeed({ text: optimizeInstructionFor(lint), key: Date.now() })}
              className="shrink-0 text-[11px] px-2 py-0.5 rounded border border-sky-500/30 hover:bg-sky-500/10 transition-colors"
            >
              ✨ Fix with AI
            </button>
          </div>
          <ul className="space-y-1">
            {lint.map((w, i) => (
              <li key={i}>
                <span className="text-sky-700 dark:text-sky-200">{w.path}</span>: {w.message}
                {w.hint && <span className="text-ink-faint"> {w.hint}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Two-column layout: left = flow body (pipeline, header card,
          participants, step cards, validation). Right = sticky YAML
          pane that's always visible alongside the structured editor.
          Left column is narrower-than-default on the YAML side
          (`minmax(280px,360px)`) so the pipeline + step cards get the
          horizontal room they need without a separate full-width row. */}
      <div className="grid grid-cols-[1fr_minmax(280px,360px)] gap-6 items-start">
        {/* LEFT */}
        <div className="min-w-0 space-y-4">
          {/* Pipeline diagram at the top of the editable area. */}
          <FlowPipelineDiagram flow={draft} onStepClick={scrollToStep} />

          {/* Header card — name + description front-and-center, id tucked
              underneath as the slug it really is. Borderless surface
              that reads as elevation against the page bg; same pattern
              as ChangesBar / the composer at the bottom of chat. */}
          <div className="rounded-xl bg-card p-5 shadow-sm">
            <div className="text-[10px] uppercase tracking-[0.18em] text-ink-faint mb-2">
              Flow
            </div>
            <input
              value={draft.name}
              onChange={(e) => updateDraft({ name: e.target.value })}
              placeholder="Untitled flow"
              className="w-full bg-transparent text-2xl font-semibold text-ink placeholder:text-ink-faint focus:outline-none mb-1.5"
            />
            <textarea
              value={draft.description ?? ''}
              onChange={(e) => updateDraft({ description: e.target.value })}
              rows={2}
              placeholder="What does this flow do? (1–2 sentences)"
              className="w-full bg-transparent text-sm text-ink-muted placeholder:text-ink-faint focus:outline-none resize-none mb-3"
            />
            <TagsField
              tags={draft.tags ?? []}
              onChange={(tags) =>
                // Empty list writes `undefined`, not `[]` — serializeFlow
                // skips the key entirely then, so a flow that never had
                // tags round-trips byte-identical to its old file.
                updateDraft({ tags: tags.length > 0 ? tags : undefined })
              }
            />

            <div className="rounded-lg bg-card-strong/40 px-3 py-2 mt-1">
              <div className="text-[10px] uppercase tracking-wider text-ink-faint mb-1">
                Default prompt
              </div>
              <textarea
                value={draft.defaultPrompt ?? ''}
                onChange={(e) => updateDraft({ defaultPrompt: e.target.value })}
                rows={2}
                placeholder="Prefilled in the launch box. Users can edit before running."
                className="w-full bg-transparent text-sm text-ink placeholder:text-ink-faint focus:outline-none resize-none"
              />
            </div>
            <div className="flex items-center gap-2 mt-3">
              <span className="text-[10px] uppercase tracking-wider text-ink-faint">id</span>
              <input
                value={draft.id}
                disabled={!!org}
                onChange={(e) => updateDraft({ id: e.target.value })}
                className="bg-card-strong rounded px-2 py-1 text-xs font-mono min-w-[180px] focus:outline-none"
              />
              <span className="text-[10px] text-ink-faint">
                filename on disk — changing it renames the file
              </span>
            </div>
          </div>

          {/* Participants — the cast of the flow */}
          <FlowParticipantsCard />

          {/* Steps section */}
          <div>
            <div className="flex items-center mb-3">
              <div className="text-sm font-semibold">Steps</div>
              <span className="ml-2 text-[11px] text-ink-faint">
                {draft.steps.length} {draft.steps.length === 1 ? 'step' : 'steps'}
              </span>
              <button
                onClick={addStep}
                className="ml-auto text-xs px-2.5 py-1 rounded bg-card hover:bg-card-strong border border-card-strong"
              >
                + Add step
              </button>
            </div>
            <div className="space-y-4">
              {draft.steps.map((step, i) => (
                <div
                  key={i}
                  id={stepCardDomId(step.id)}
                  className="relative"
                >
                  {/* Numbered badge that sits over the card's top-left
                      corner — easier to scan than a number-in-header. */}
                  <div className="absolute -left-3 -top-3 z-10 w-7 h-7 rounded-full bg-accent text-white text-xs font-bold flex items-center justify-center shadow-md">
                    {i + 1}
                  </div>
                  <div className="rounded-xl bg-card shadow-sm">
                    <FlowStepCard index={i} step={step} />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {validation && !validation.ok && (
            <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg p-3">
              <div className="font-semibold mb-1">Fix before saving</div>
              <ul className="space-y-0.5">
                {validation.errors.map((e, i) => (
                  <li key={i}>
                    <span className="text-amber-700 dark:text-amber-200">{e.path}</span>: {e.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

        </div>

        {/* RIGHT — sticky YAML pane */}
        <aside className="sticky top-2 self-start">
          <div className="rounded-xl bg-card overflow-hidden shadow-sm">
            <div className="flex items-center gap-2 px-3 py-2 bg-card-strong">
              <div className="text-xs font-semibold text-ink">YAML</div>
              <span className="text-[10px] text-ink-faint">canonical form</span>
              <div className="ml-auto flex items-center gap-1">
                <button
                  onClick={() => setYamlMode((m) => !m)}
                  className="text-[11px] text-ink-faint hover:text-ink px-2 py-0.5 rounded hover:bg-white/5"
                >
                  {yamlMode ? 'View only' : 'Edit'}
                </button>
                {yamlMode && (
                  <button
                    onClick={applyYaml}
                    className="text-[11px] text-emerald-700 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200 px-2 py-0.5 rounded hover:bg-white/5"
                  >
                    Apply →
                  </button>
                )}
              </div>
            </div>
            <textarea
              value={yamlMode ? yamlText : yaml}
              onChange={(e) => yamlMode && setYamlText(e.target.value)}
              readOnly={!yamlMode}
              rows={28}
              spellCheck={false}
              className="w-full bg-transparent p-3 text-[11px] font-mono leading-relaxed text-ink focus:outline-none resize-none"
            />
          </div>
        </aside>
      </div>
    </div>
  );
}

/// Tag chips + an add box. Tags group and filter the library, and the
/// registry publishes them, so the input suggests the shared taxonomy
/// (`TAG_AXES`) via a datalist — free text is still allowed, but a flow
/// tagged from the vocabulary sits under the same filter as a published
/// one, which is the entire value of the field.
/// Where an org flow's Save lands: this worker's copy, or (when others run
/// it too) everyone's. The server still decides what holds, and says so.
function OrgSaveScope({
  org,
  everyone,
  onEveryone,
}: {
  org: Extract<ReturnType<typeof useFlowsStore.getState>['editor'], { kind: 'org' }>;
  everyone: boolean;
  onEveryone: (v: boolean) => void;
}) {
  if (org.sharedWith.length === 0) {
    return <span className="text-[11px] text-ink-faint">Saves to {org.workerName}'s server</span>;
  }
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-ink-muted" title={org.othersNotYours.length > 0 ? `You don't manage ${org.othersNotYours.join(', ')}; the server will say what it did.` : undefined}>
      <input type="checkbox" checked={everyone} onChange={(e) => onEveryone(e.target.checked)} />
      Also change it for {org.sharedWith.join(', ')}
    </label>
  );
}

function TagsField({
  tags,
  onChange,
}: {
  tags: string[];
  onChange: (tags: string[]) => void;
}) {
  const [entry, setEntry] = useState('');
  const suggestions = useMemo(() => {
    const chosen = new Set(tags);
    return TAG_AXES.flatMap((a) => a.tags).filter((t) => !chosen.has(t));
  }, [tags]);

  function commit(raw: string) {
    const tag = normalizeFlowTag(raw);
    setEntry('');
    if (!tag || tags.includes(tag)) return;
    onChange([...tags, tag]);
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 mb-3">
      <span className="text-[10px] uppercase tracking-wider text-ink-faint">tags</span>
      {tags.map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full border border-card text-ink-muted"
        >
          {tag}
          <button
            onClick={() => onChange(tags.filter((t) => t !== tag))}
            className="text-ink-faint hover:text-ink leading-none"
            aria-label={`Remove tag ${tag}`}
          >
            ×
          </button>
        </span>
      ))}
      <input
        list="flow-tag-suggestions"
        value={entry}
        onChange={(e) => {
          // Picking from the datalist fires change, not keydown — commit
          // on an exact vocabulary hit so a click on a suggestion lands
          // the tag without also needing Enter.
          const v = e.target.value;
          if (suggestions.includes(v)) commit(v);
          else setEntry(v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            commit(entry);
          } else if (e.key === 'Backspace' && entry === '' && tags.length > 0) {
            onChange(tags.slice(0, -1));
          }
        }}
        onBlur={() => commit(entry)}
        placeholder={tags.length === 0 ? 'add a tag…' : '+'}
        className="bg-transparent text-[11px] text-ink placeholder:text-ink-faint focus:outline-none min-w-[90px] flex-1 py-0.5"
      />
      <datalist id="flow-tag-suggestions">
        {suggestions.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="text-[11px] uppercase tracking-wider text-ink-faint mb-1">{label}</div>
      {children}
    </label>
  );
}
