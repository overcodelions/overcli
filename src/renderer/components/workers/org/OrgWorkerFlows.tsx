// An org worker's "How it works": the flows its work goes through, each with
// its steps, and for whoever may change it, the flow builder on its own copy.
//
// The builder is the one the Flows tab uses, pointed at the server: Save
// sends the flow back as YAML and the server decides what holds (a model
// changes only for the worker's manager or an admin; only the worker's own tools; a flow other
// workers run is copied for this one unless you change it for everyone and
// manage them all). What it said comes back here.

import { useEffect, useState } from 'react';
import type { OrgServerStatus } from '@shared/types';
import { parseFlowYaml } from '@shared/flows/yaml';
import { useFlowsStore } from '../../../flowsStore';
import { FlowEditor } from '../../flows/FlowEditor';
import { enc, orgCall } from './orgTabStore';

interface StepView {
  id: string;
  label: string;
  tools: string[];
  checkpoint: boolean;
  external: boolean;
  model?: { label: string };
}

export interface OrgFlowView {
  id: string;
  name: string;
  description?: string;
  usual: boolean;
  wrapUp: boolean;
  steps: StepView[];
  yaml?: string;
  sharedWith: string[];
  othersNotYours: string[];
}

const card = 'rounded-xl border border-card bg-card';
const btn = 'inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-card-strong bg-surface px-3 py-1 text-xs font-medium text-ink hover:bg-card-strong disabled:opacity-50';

export function OrgWorkerFlows({ server, worker }: { server: OrgServerStatus; worker: { id: string; name: string } }) {
  const [flows, setFlows] = useState<OrgFlowView[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  /// The server predates editing here: it sends no YAML and no canEdit.
  const [oldServer, setOldServer] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editor = useFlowsStore((s) => s.editor);
  const openEditor = useFlowsStore((s) => s.openEditor);
  const closeEditor = useFlowsStore((s) => s.closeEditor);
  const saved = useFlowsStore((s) => s.orgSaved);
  const clearSaved = useFlowsStore((s) => s.clearOrgSaved);
  const editing = editor.kind === 'org' && editor.serverId === server.id && editor.workerId === worker.id;

  const load = () =>
    void orgCall(server.id, 'GET', `/api/workers/${enc(worker.id)}/how-it-works`).then((r) => {
      if (!r.ok) return setError(r.error);
      const d = r.data as { flows?: OrgFlowView[]; canEdit?: boolean };
      setFlows(d.flows ?? []);
      setCanEdit(!!d.canEdit);
      setOldServer(d.canEdit === undefined);
    });

  useEffect(load, [server.id, worker.id]);
  // A save may have copied the flow or changed its steps: read it again.
  useEffect(() => {
    if (saved?.workerId === worker.id) load();
  }, [saved]);
  // Leaving the page puts an unsaved edit of this worker's flow away, so the
  // Flows tab never finds it open.
  useEffect(
    () => () => {
      const e = useFlowsStore.getState().editor;
      if (e.kind === 'org' && e.workerId === worker.id) closeEditor();
    },
    [worker.id],
  );

  if (editing) return <div className="-mx-6 flex min-h-0 flex-col"><FlowEditor /></div>;

  const edit = (f: OrgFlowView) => {
    const flow = f.yaml ? parseFlowYaml({ yaml: f.yaml, id: f.id, source: 'user', filePath: '' }) : null;
    if (!flow) return setError(`${f.name} couldn’t be read to edit here. Change it on the web console.`);
    setError(null);
    clearSaved();
    openEditor({ kind: 'org', serverId: server.id, workerId: worker.id, workerName: worker.name, flowId: f.id, sharedWith: f.sharedWith, othersNotYours: f.othersNotYours }, flow);
  };

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      {saved?.workerId === worker.id && (
        <div role="status" className="flex items-start gap-3 rounded-lg border border-emerald-400/40 bg-emerald-500/5 px-3 py-2 text-xs text-ink">
          <span className="flex-1">{saved.said}</span>
          <button className="text-ink-muted hover:text-ink" onClick={clearSaved} aria-label="Dismiss">×</button>
        </div>
      )}
      {error && <div role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</div>}
      {oldServer && flows && flows.length > 0 && (
        <div className="text-xs text-ink-faint">Update the overgo server to edit these flows here. Until then, change them on the web console.</div>
      )}
      {!flows ? (
        <div className="text-sm text-ink-muted">{error ? '' : 'Reading how it works…'}</div>
      ) : !flows.length ? (
        <div className={card + ' px-4 py-3 text-sm text-ink-muted'}>{worker.name} has no flows of its own: it works from its job alone.</div>
      ) : (
        flows.map((f) => <FlowCard key={f.id} f={f} onEdit={canEdit && f.yaml ? () => edit(f) : undefined} />)
      )}
    </div>
  );
}

function FlowCard({ f, onEdit }: { f: OrgFlowView; onEdit?: () => void }) {
  const [more, setMore] = useState(false);
  const long = (f.description?.length ?? 0) > 180;
  return (
    <section className={card + ' p-5'}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-ink">{f.name}</h3>
        {f.usual && <span className="rounded bg-accent/15 px-1.5 py-px text-[10px] text-ink">usual</span>}
        {f.wrapUp && <span className="rounded bg-card-strong px-1.5 py-px text-[10px] text-ink-muted">wrap-up</span>}
        <span className="text-[11px] text-ink-faint">{f.steps.length} {f.steps.length === 1 ? 'step' : 'steps'}{f.sharedWith.length ? ` · also run by ${f.sharedWith.join(', ')}` : ''}</span>
        {onEdit && <button className={btn + ' ml-auto'} onClick={onEdit}>Edit</button>}
      </div>
      {f.description && (
        <p className={'mt-1.5 text-xs leading-relaxed text-ink-muted ' + (long && !more ? 'line-clamp-2' : '')}>
          {f.description}
          {long && (
            <button className="ml-1 text-accent hover:underline" onClick={() => setMore(!more)}>{more ? 'Less' : 'More'}</button>
          )}
        </p>
      )}
      <ol className="mt-4 flex flex-col">
        {f.steps.map((s, i) => (
          <li key={s.id} className="relative flex gap-3 pb-4 last:pb-0">
            {i < f.steps.length - 1 && <span aria-hidden className="absolute left-[11px] top-6 bottom-0 w-px bg-card-strong" />}
            <span className="relative flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-card-strong bg-surface text-[11px] font-medium text-ink-muted">{i + 1}</span>
            <div className="min-w-0 flex-1 pt-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm text-ink">{s.label}</span>
                {s.checkpoint && <span className="rounded bg-amber-500/15 px-1.5 text-[10px] text-amber-700 dark:text-amber-300">stops for someone</span>}
                {s.external && <span className="rounded bg-sky-500/15 px-1.5 text-[10px] text-sky-700 dark:text-sky-300">asks first</span>}
                {s.model && <span className="text-[11px] text-ink-faint">{s.model.label}</span>}
              </div>
              {s.tools.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {groupTools(s.tools).map((g) => (
                    <span key={g.name} title={g.items.join(', ')} className="max-w-full truncate rounded-md bg-card-strong/60 px-2 py-0.5 text-[11px] text-ink-muted">
                      <span className="text-ink">{g.name}</span>
                      {g.items.length > 0 && ` ${g.items.slice(0, 3).join(', ')}${g.items.length > 3 ? ` +${g.items.length - 3}` : ''}`}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

const FILE_TOOLS = new Set(['read', 'write', 'edit', 'multiedit', 'glob', 'grep', 'ls', 'notebookedit']);

/// A step's tools as a person reads them: file tools together, each shell
/// command under its program (git: log, show, blame), and each connected
/// service's actions under its name in plain words (productboard: list
/// features). The raw names stay in each chip's tooltip.
export function groupTools(tools: string[]): Array<{ name: string; items: string[] }> {
  const groups = new Map<string, string[]>();
  const add = (name: string, item?: string) => {
    const list = groups.get(name) ?? [];
    if (item && !list.includes(item)) list.push(item);
    groups.set(name, list);
  };
  for (const t of tools) {
    const mcp = /^mcp__(.+?)__(.+)$/.exec(t);
    const bash = /^Bash\((.+?)(?::\*)?\)$/.exec(t);
    if (mcp) add(mcp[1].replace(/^overapi-/, ''), mcp[2].replace(/_/g, ' '));
    else if (bash) {
      const [prog, ...rest] = bash[1].replace(/:\*$/, '').trim().split(/\s+/);
      if (rest.length) add(prog, rest.join(' '));
      else add('shell', prog);
    } else if (t === 'Bash') add('shell', 'any command');
    else if (FILE_TOOLS.has(t.toLowerCase())) add('files', t.toLowerCase());
    else add(t);
  }
  return [...groups].map(([name, items]) => ({ name, items }));
}
