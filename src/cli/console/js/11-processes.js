// ---- teams -----------------------------------------------------------

// ---- processes -------------------------------------------------------

/// A process: one item moving through teams and people's decisions. The
/// list, one process's board, an item's story, and the editor.

function viewProcesses() {
  return api('GET', '/api/processes').then(function (r) {
    if (r.ok === false) return [msg(r)];
    var list = r.processes || [];
    var intro = 'Work that moves between teams and people: an idea becomes a PR/FAQ, a prototype, a decision, a build, a launch. Each stage is a team or people who decide, and each item carries what earlier stages produced.';
    var action = h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: function () { go('proclib', { libId: null }); } }, icon('library', 16), 'Process library'),
      h('button', { class: 'btn', onclick: fromImageDialog }, icon('image', 16), 'From an image'),
      h('button', { class: 'btn', text: 'Import YAML', onclick: function () { processYamlDialog(null); } }),
      h('button', { class: 'btn go', onclick: function () { go('processedit', { processId: null }); } }, icon('plus', 16), 'New process'));
    if (!list.length) return [head('Processes', intro, action), emptyState('No processes yet.', 'Start from the library: eleven ways SaaS teams commonly run work across teams, from idea to launch to incident postmortems. Each suggests which of your teams fits each stage.', h('button', { class: 'btn go', text: 'Browse the process library', onclick: function () { go('proclib', { libId: null }); } }))];
    // Each process's own page data: its items, and who its stages name.
    // One that won't load still gets its card, from the list alone.
    return Promise.all(list.map(function (p) {
      return api('GET', '/api/processes/' + encodeURIComponent(p.id)).then(function (x) { return x && x.ok !== false ? x : null; }, function () { return null; });
    })).then(function (full) {
      var boards = list.map(function (p, n) { return procBoardData(p, full[n]); });
      var sum = function (k) { return boards.reduce(function (t, b) { return t + b[k]; }, 0); };
      var cycles = [];
      boards.forEach(function (b) { b.done.forEach(function (i) { cycles.push(i.finishedAt - i.createdAt); }); });
      var waiting = sum('waitingN');
      var strip = h('div', { class: 'ib-stats pb-stats' },
        ibStat('Items in flight', String(sum('active')), plural(list.length, 'process', 'processes')),
        ibStat('Waiting on a person', String(waiting), waiting ? 'a decision or an owner’s turn' : 'nobody is holding anything up', null, waiting ? 'need' : ''),
        ibStat('Shipped, 30 days', String(sum('shipped')), 'made it through every stage'),
        // Only once three made it all the way, as each process's own page has it.
        cycles.length >= 3 ? ibStat('Median idea → shipped', spanShort(median(cycles)), 'from ' + plural(cycles.length, 'finished item', 'finished items')) : null);
      return [head('Processes', intro, action, 'Workspace'), strip, h('div', { class: 'pb-list' }, boards.map(procBoardCard))];
    });
  });
}

/// "3d 4h", "6h 40m", "18m": a length of time for a table cell or a figure.
function spanShort(ms) {
  var m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return m + 'm';
  var hr = Math.floor(m / 60), d = Math.floor(hr / 24);
  if (!d) return hr + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
  return d + 'd' + (hr % 24 ? ' ' + (hr % 24) + 'h' : '');
}

/// What a process's card on the board needs, from the list row and (when
/// it loaded) its own page's items. Counts per stage are the list's, which
/// sees every item; who waits on whom only for the items you can open.
function procBoardData(p, r) {
  var items = (r && r.items) || [], full = (r && r.process) || p;
  var month = Date.now() - 30 * 86400000;
  var live = items.filter(function (i) { return i.status === 'active'; });
  var done = items.filter(function (i) { return i.status === 'done' && i.finishedAt; });
  var moved = items.reduce(function (t, i) { return Math.max(t, i.updatedAt || 0); }, 0);
  return {
    p: p, full: full, r: r || { items: [] }, items: items, live: live, done: done,
    active: p.active || 0,
    waitingN: live.filter(function (i) { return i.waitsOn; }).length,
    shipped: done.filter(function (i) { return i.finishedAt > month; }).length,
    times: processTimes(full, items),
    moved: moved || null
  };
}

/// One process on the board: what it is and how it's doing, its "How it
/// works" drawing with where the items are now, and the items themselves.
function procBoardCard(b) {
  var p = b.p, full = b.full;
  var open = function () { go('process', { processId: p.id, processItem: null }); };
  var fact = function (v, k) { return h('div', { class: 'pb-fact' }, h('b', { text: v }), h('span', { text: k })); };
  var put = p.canStart === false ? null : h('button', { class: 'btn small go', text: 'Put something in', onclick: function () { submitToProcess(p, function (item) { go('process', { processId: p.id, processItem: item.id }); }); } });
  var top = h('div', { class: 'pb-top' },
    h('div', { class: 'pb-what' },
      h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;min-width:0' },
        h('h2', { class: 'pb-name' }, h('button', { type: 'button', class: 'linkish', text: p.name, onclick: open })),
        h('span', { class: 'pb-chip', text: processStarters(p) })),
      p.purpose ? h('p', { class: 'pb-purpose', text: p.purpose }) : null,
      h('div', { class: 'pb-meta' }, whoChip(p.owner.name, 'xs'),
        h('span', { text: ['owns it', plural(p.stages.length, 'stage', 'stages')].concat(b.moved ? ['last movement ' + ago(b.moved)] : []).concat(p.canSteer ? [accessText(p.access)] : []).join(' · ') }))),
    h('div', { class: 'pb-facts' },
      fact(String(b.active), 'in flight'),
      fact(b.times.endToEnd != null ? spanShort(b.times.endToEnd) : '—', 'median cycle'),
      fact(String(b.shipped), 'shipped, 30d')),
    h('div', { class: 'row pb-acts' }, h('button', { class: 'btn small', text: 'Open', onclick: open }), put));

  // Where the items are now, on the stages: the list's counts, amber where
  // one of the items you can see waits on a person.
  var liveAt = p.stages.map(function (s, i) {
    return { n: (p.byStage || [])[i] || 0, waiting: b.live.some(function (it) { return it.stageIndex === i && it.waitsOn; }) };
  });
  var stageWho = procWho(b.r);
  var plain = function (s) { return stageWho(s); };
  var diagram = procDiagram(full, plain, b.times, waysIn(full, b.r), null, { fit: true, live: liveAt });

  var me = ((state.me && state.me.name) || '').toLowerCase();
  var MAX = 10;
  var chips = b.live.slice().sort(function (a, c) { return (c.waitsOn ? 1 : 0) - (a.waitsOn ? 1 : 0) || c.stageIndex - a.stageIndex; }).slice(0, MAX).map(function (it) {
    var label = it.title;
    if (it.waitsOn) {
      var since = (itemSpans(it).open || {}).since || it.updatedAt;
      var on = it.yourTurn || (me && String(it.waitsOn).toLowerCase() === me) ? 'you' : who(it.waitsOn);
      label += ' · waiting on ' + on + ' ' + spanShort(Date.now() - since).split(' ')[0];
    }
    return h('button', { type: 'button', class: 'pb-item' + (it.waitsOn ? ' wait' : '') + (it.blocked ? ' stuck' : ''), title: (p.stages[it.stageIndex] || {}).name || '', onclick: function () { go('process', { processId: p.id, processItem: it.id }); } },
      h('span', { class: 'pb-it', text: label }), h('span', { class: 'pb-n', 'aria-label': 'stage ' + (it.stageIndex + 1), text: String(it.stageIndex + 1) }));
  });
  var more = b.live.length - chips.length + Math.max(0, b.active - b.live.length);
  return h('section', { class: 'pb-card', 'aria-label': p.name },
    top,
    h('div', { class: 'pb-flow' }, diagram.node),
    h('div', { class: 'pb-items' },
      h('span', { class: 'pb-label', text: 'In flight' }),
      chips.length ? chips : h('span', { class: 'faint', text: b.active ? plural(b.active, 'item', 'items') + ', none you can open' : 'Nothing in flight.' }),
      chips.length && more > 0 ? h('button', { type: 'button', class: 'linkish pb-more', text: '+' + more + ' more', onclick: open }) : null));
}

/// "Put something in": a title and what it is.
function submitToProcess(p, done) {
  var title = h('input', { type: 'text', maxlength: '200', placeholder: 'e.g. Let customers export reports to CSV', 'aria-label': 'Title' });
  var brief = h('textarea', { rows: '6', placeholder: 'What it is, who wants it and why. Links help.', 'aria-label': 'What it is' });
  var out = h('div');
  var scrim = h('div', { class: 'scrim' });
  var close = function () { scrim.remove(); document.removeEventListener('keydown', onKey); };
  var onKey = function (e) { if (e.key === 'Escape') close(); };
  scrim.onclick = function (e) { if (e.target === scrim) close(); };
  document.addEventListener('keydown', onKey);
  var send = h('button', { class: 'btn go', text: 'Put it in' });
  send.onclick = function () {
    var restore = busy(send, 'Putting it in…');
    api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/items', { title: title.value, brief: brief.value }).then(function (x) {
      restore();
      if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return; }
      close(); done(x.item);
    });
  };
  append(scrim, h('div', { class: 'dialog small', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ps-title' },
    h('div', null, h('h2', { id: 'ps-title', text: 'Put something into ' + p.name }), h('p', { class: 'muted', style: 'margin-top:4px', text: 'It starts at ' + p.stages[0].name + '. You hear as it moves, here and in Slack.' })),
    h('label', { class: 'field' }, 'Title', title), h('label', { class: 'field' }, 'What it is', brief), out,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn quiet', text: 'Cancel', onclick: close }), send)));
  document.body.appendChild(scrim);
  setTimeout(function () { title.focus(); }, 0);
}

/// "From an image": a picture of a process someone found (a flowchart, a
/// swimlane, a slide) drafted into one. Drop it, pick it or paste it, say
/// what to change, and the editor opens with the draft, unsaved.
var PI_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/// What a question to a worker can carry: the Slack door's kinds (askFiles.ts).
var ASK_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
var ASK_TEXT_NAME = /\.(md|markdown|txt|csv|tsv|json|ya?ml|log|xml|html?)$/i;
var ASK_ACCEPT = ASK_IMAGES.concat(['text/*', 'application/json', '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log', '.xml', '.html']).join(',');
/// A process as YAML: what it is now to read or copy, and where to change it
/// or paste one in. Nothing saves here: the editor opens with the result.
/// p: the process it stands for; none, for a new one.
function processYamlDialog(p) {
  yamlDialog({
    title: p ? p.name + ' as YAML' : 'Import a process from YAML',
    intro: 'Teams, workers and people go by name. Nothing is saved until you check it in the editor, and anything that isn’t here yet is flagged there.',
    placeholder: 'name: Idea to launch\\npurpose: What it takes in and what comes out\\nstages:\\n  - name: Product and brief\\n    team: Product Team\\n    lead: Your Name\\n    job: What this stage does.\\n  - name: Go or no-go\\n    decide: [Your Name]\\n  - name: Ticketing\\n    worker: A Worker',
    openText: p ? 'Open the changes in the editor' : 'Open in the editor',
    load: p ? '/api/processes/' + encodeURIComponent(p.id) + '/yaml' : null,
    copyable: !!p,
    read: function (yaml) { return api('POST', '/api/processes/from-yaml', Object.assign({ yaml: yaml }, p ? { processId: p.id } : {})); },
    opened: function (x, yaml) {
      state.processImport = { draft: x.draft, notes: x.notes || [], missing: x.missing, yaml: yaml, processId: p ? p.id : null };
      if (p && state.tab === 'processedit' && state.processId === p.id) render();
      else go('processedit', { processId: p ? p.id : null, processFrom: null });
    },
  });
}

/// A team as YAML. Importing opens Make a team filled in; a team that
/// exists is only shown, to copy to another server or keep in a repo.
function teamYamlDialog(t) {
  yamlDialog({
    title: t ? t.name + ' as YAML' : 'Import a team from YAML',
    intro: t ? 'Its members go by name, and each member’s worker file comes with it, so a server that lacks one can hire it. Who was picked to give it tasks stays here.' : 'Members already here are used as they are. Ones that aren’t are hired from the worker files the team file carries when you make the team. Nothing is made until you check it in the form.',
    placeholder: 'name: Design Team\\npurpose: What the team does\\nmembers:\\n  - worker: A Worker\\n    role: What they do on this team\\nbudget_per_task: 50\\ncheckpoints:\\n  ask_first: true\\n  final_review: true',
    openText: t ? null : 'Open in the form',
    load: t ? '/api/teams/' + encodeURIComponent(t.id) + '/yaml' : null,
    copyable: !!t,
    download: t ? t.name.replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() + '.team.yaml' : null,
    read: function (yaml) { return api('POST', '/api/teams/from-yaml', { yaml: yaml }); },
    // Nobody it names is here or carried in it, so there's no form to open yet.
    refuse: function (x) { return x.draft.members.length || (x.draft.bring || []).length ? null : 'None of its members are here, and it doesn’t carry their worker files: ' + x.missing.workers.join(', ') + '. Hire or bring them over first, then import this again.'; },
    opened: function (x, yaml) {
      state.newTeamPrefill = { name: x.draft.name, purpose: x.draft.purpose || '', imported: { draft: x.draft, notes: x.notes || [], missing: x.missing, yaml: yaml } };
      go('newteam', { teamRunId: null });
    },
  });
}

/// YAML in a box: what something is now, or room to paste one. o.read turns
/// it into a draft, and o.opened takes it from there. Nothing saves here.
function yamlDialog(o) {
  var box = h('textarea', { rows: '20', spellcheck: 'false', 'aria-label': 'YAML', placeholder: o.placeholder, style: 'font-family:var(--mono);font-size:12.5px;width:100%;box-sizing:border-box' });
  var out = h('div', { 'aria-live': 'polite' });
  var open = o.openText ? h('button', { class: 'btn go', text: o.openText }) : null;
  var copy = h('button', { class: 'btn', text: 'Copy', onclick: function () { if (navigator.clipboard) navigator.clipboard.writeText(box.value).then(function () { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy'; }, 1500); }); } });
  // A file is easier to carry than a paste once worker files come with it.
  var save = o.download ? h('button', { class: 'btn', text: 'Download', onclick: function () {
    var a = h('a', { href: URL.createObjectURL(new Blob([box.value], { type: 'text/yaml' })), download: o.download });
    document.body.appendChild(a); a.click(); a.remove();
  } }) : null;
  var picker = open ? h('input', { type: 'file', accept: '.yaml,.yml,text/yaml', style: 'display:none' }) : null;
  var pick = picker ? h('button', { type: 'button', class: 'btn quiet', text: 'Open a file', onclick: function () { picker.click(); } }) : null;
  if (picker) picker.onchange = function () {
    var f = picker.files && picker.files[0];
    if (!f) return;
    f.text().then(function (text) { box.value = text; fill(out, []); }, function () { fill(out, [msg({ ok: false, error: 'That file could not be read.' })]); });
  };
  var scrim = h('div', { class: 'scrim' });
  var close = function () { scrim.remove(); document.removeEventListener('keydown', onKey); };
  var onKey = function (e) { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  scrim.onclick = function (e) { if (e.target === scrim) close(); };
  if (open) open.onclick = function () {
    var restore = busy(open, 'Reading it…');
    o.read(box.value).then(function (x) {
      restore();
      if (x.ok === false) { fill(out, [msg(x)]); return; }
      var no = o.refuse ? o.refuse(x) : null;
      if (no) { fill(out, [msg({ ok: false, error: no })]); return; }
      close();
      o.opened(x, box.value);
    }, function (e) { restore(); fill(out, [msg({ ok: false, error: String((e && e.message) || e) })]); });
  };
  append(scrim, h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'yaml-title' },
    h('div', null, h('h2', { id: 'yaml-title', text: o.title }), h('p', { class: 'muted', style: 'margin-top:4px', text: o.intro })),
    box, out,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, pick, picker, h('span', { style: 'flex:1' }), h('button', { class: 'btn quiet', text: open ? 'Cancel' : 'Close', onclick: close }), o.copyable ? copy : null, save, open)));
  document.body.appendChild(scrim);
  if (o.load) api('GET', o.load).then(function (x) {
    if (x.ok === false) { fill(out, [msg(x)]); return; }
    if (!box.value) box.value = x.yaml;
    // What didn't come with it, e.g. members whose files aren't yours to export.
    if (x.left && x.left.length) fill(out, [h('div', { class: 'msg need', role: 'status' }, h('b', { text: 'Left out of the file:' }),
      h('ul', { style: 'margin:6px 0 0;padding-left:18px' }, x.left.map(function (l) { return h('li', { text: l }); })))]);
  });
  setTimeout(function () { box.focus(); }, 0);
}

/// What a file names that isn't on this server, and a way to set each up in
/// another tab, so what's in front of you stays. recheck: read it again.
function yamlMissingRow(missing, recheck) {
  var m = missing || {};
  var parts = [[m.workers, 'worker', 'workers'], [m.teams, 'team', 'teams'], [m.people, 'person', 'people'], [m.places, 'repo or workspace', 'repos or workspaces']]
    .filter(function (x) { return x[0] && x[0].length; });
  if (!parts.length) return null;
  var tab = function (hash) { return function () { window.open(location.pathname + location.search + '#' + hash, '_blank'); }; };
  return h('div', { class: 'stack', style: 'gap:8px;margin-top:8px' },
    h('b', { text: 'To save this, these need to exist here first:' }),
    h('ul', { style: 'margin:0;padding-left:18px' }, parts.map(function (x) { return h('li', { text: plural(x[0].length, x[1], x[2]) + ': ' + x[0].join(', ') }); })),
    h('div', { class: 'row', style: 'gap:8px' },
      m.workers && m.workers.length ? h('button', { type: 'button', class: 'btn small', text: 'Hire a worker', onclick: tab('hire') }) : null,
      m.teams && m.teams.length ? h('button', { type: 'button', class: 'btn small', text: 'Make a team', onclick: tab('newteam') }) : null,
      m.places && m.places.length ? h('button', { type: 'button', class: 'btn small', text: 'Connect a repo', onclick: tab('setup') }) : null,
      recheck ? h('button', { type: 'button', class: 'btn small go', text: 'Check again', onclick: recheck }) : null));
}

function fromImageDialog() {
  var picked = null, closed = false, working = false;
  var out = h('div', { 'aria-live': 'polite' });
  var file = h('input', { type: 'file', accept: PI_TYPES.join(','), style: 'display:none' });
  var drop = h('button', { type: 'button', class: 'pi-drop', 'aria-label': 'Pick a picture of the process' },
    h('span', { class: 'pi-dropic' }, icon('image', 22)),
    h('b', { text: 'Drop a picture of the process here' }),
    h('span', { class: 'faint', text: 'Or click to pick one, or paste it with ⌘V. PNG, JPEG, WebP or GIF, under 5 MB.' }));
  var thumb = h('div', { class: 'pi-thumb', hidden: true });
  var note = h('textarea', { rows: '2', maxlength: '1000', 'aria-label': 'What to change', placeholder: 'What to change, e.g. use our Product Team for design' });
  var draftBtn = h('button', { class: 'btn go', text: 'Draft it', disabled: true });
  var scrim = h('div', { class: 'scrim' });
  var close = function () { closed = true; scrim.remove(); document.removeEventListener('keydown', onKey); document.removeEventListener('paste', onPaste); };
  var onKey = function (e) { if (e.key === 'Escape') close(); };
  var take = function (f) {
    if (!f || working) return;
    if (PI_TYPES.indexOf(f.type) < 0) { fill(out, [msg({ ok: false, error: 'Use a PNG, JPEG, WebP or GIF picture.' })]); return; }
    if (f.size > 5 * 1024 * 1024) { fill(out, [msg({ ok: false, error: 'That picture is over 5 MB. A screenshot of the diagram is plenty.' })]); return; }
    var reader = new FileReader();
    reader.onload = function () {
      picked = String(reader.result);
      fill(thumb, [h('img', { src: picked, alt: 'The picture you picked' }),
        h('button', { type: 'button', class: 'linkish', text: 'Use another picture', onclick: function () { file.click(); } })]);
      thumb.hidden = false; drop.hidden = true; draftBtn.disabled = false; fill(out, []);
    };
    reader.onerror = function () { fill(out, [msg({ ok: false, error: 'Couldn’t read that file.' })]); };
    reader.readAsDataURL(f);
  };
  var onPaste = function (e) {
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file' && items[i].type.indexOf('image/') === 0) { e.preventDefault(); take(items[i].getAsFile()); return; }
    }
  };
  drop.onclick = function () { file.click(); };
  file.onchange = function () { take(file.files && file.files[0]); file.value = ''; };
  drop.ondragover = function (e) { e.preventDefault(); drop.classList.add('on'); };
  drop.ondragleave = function () { drop.classList.remove('on'); };
  drop.ondrop = function (e) { e.preventDefault(); drop.classList.remove('on'); take(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]); };
  scrim.ondragover = function (e) { e.preventDefault(); };
  scrim.ondrop = function (e) { e.preventDefault(); take(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]); };
  scrim.onclick = function (e) { if (e.target === scrim && !working) close(); };
  document.addEventListener('keydown', onKey);
  document.addEventListener('paste', onPaste);
  draftBtn.onclick = function () {
    if (!picked) return;
    working = true;
    var restore = busy(draftBtn, 'Reading the diagram…');
    fill(out, [h('div', { class: 'pi-working', role: 'status' }, h('span', { class: 'livedot' }), 'Reading the diagram… This can take 30 to 60 seconds.')]);
    var done = function (x) {
      working = false; restore();
      if (closed) return;
      if (x.ok === false) { fill(out, [msg(x)]); return; }
      close();
      state.processDraft = { draft: x.draft, notes: x.notes || [], image: picked };
      go('processedit', { processId: null, processFrom: null });
    };
    api('POST', '/api/processes/draft-from-image', { image: picked, note: note.value.trim() || undefined }).then(done, function (e) { done({ ok: false, error: String((e && e.message) || e) }); });
  };
  append(scrim, h('div', { class: 'dialog small pi-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pi-title' },
    h('div', null, h('h2', { id: 'pi-title', text: 'Make a process from a picture' }),
      h('p', { class: 'muted', style: 'margin-top:4px', text: 'A flowchart, a swimlane or a slide you found. Each box becomes a stage, decisions become people deciding, and rework arrows say where work goes back. Nothing is saved until you check it.' })),
    drop, thumb, file,
    h('label', { class: 'field' }, 'What to change (optional)', note), out,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn quiet', text: 'Cancel', onclick: close }), draftBtn)));
  document.body.appendChild(scrim);
  setTimeout(function () { drop.focus(); }, 0);
}

/// A length of time in words: "4 min", "6 h", "1.4 days".
function spanWords(ms) {
  var m = Math.round(ms / 60000);
  if (m < 60) return Math.max(1, m) + ' min';
  var hr = m / 60;
  if (hr < 36) return Math.round(hr) + ' h';
  var d = hr / 24, v = d < 10 ? Math.round(d * 10) / 10 : Math.round(d);
  return v + (v === 1 ? ' day' : ' days');
}
function median(xs) {
  var s = xs.slice().sort(function (a, b) { return a - b; }), n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null;
}
/// "a, b and c".
function listWords(xs) { return xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]; }
/// Where "send it back" from a stage lands: its chosen stage, else the
/// nearest team or worker stage before it, else the start. As the server has it.
// A people stage's fields and mode, edited in place on the stage.
function asksEditor(s, changed) {
  var box = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
  var KINDS = [['text', 'Short answer'], ['longText', 'Long answer'], ['choice', 'Pick one']];
  var set = function (fields) {
    if (fields.length) s.fields = fields; else { delete s.fields; delete s.mode; }
    draw(); changed();
  };
  var draw = function () {
    var fields = s.fields || [];
    var mode = h('select', { 'aria-label': 'What people do here', onchange: function () {
      if (mode.value === 'input') { s.mode = 'input'; if (!fields.length) s.fields = [{ id: 'f1', label: '', kind: 'text', required: true }]; } else delete s.mode;
      draw(); changed();
    } },
      h('option', { value: 'decide', text: 'Decide, and fill in anything asked', selected: s.mode !== 'input' }),
      h('option', { value: 'input', text: 'Fill in only', selected: s.mode === 'input' }));
    fill(box, [h('span', { style: 'width:auto' }, mode)].concat(fields.map(function (f, n) {
      var put = function (patch) { set(fields.map(function (x, k) { return k === n ? Object.assign({}, x, patch) : x; })); };
      var label = h('input', { type: 'text', value: f.label, placeholder: 'e.g. Budget for this', 'aria-label': 'Question ' + (n + 1), onchange: function () { put({ label: label.value.trim() }); } });
      var kind = h('select', { 'aria-label': 'Kind of answer', onchange: function () { put({ kind: kind.value }); } }, KINDS.map(function (k) { return h('option', { value: k[0], text: k[1], selected: f.kind === k[0] }); }));
      var opts = f.kind === 'choice' ? h('input', { type: 'text', value: (f.options || []).join(', '), placeholder: 'Choices, comma-separated', 'aria-label': 'Choices', onchange: function () {
        put({ options: opts.value.split(',').map(function (o) { return o.trim(); }).filter(Boolean) });
      } }) : null;
      var req = h('input', { type: 'checkbox', checked: !!f.required, onchange: function () { put({ required: req.checked || undefined }); } });
      return h('div', { class: 'row', style: 'gap:6px' }, label, h('span', { style: 'width:auto' }, kind), opts,
        h('label', { class: 'faint' }, req, ' Required'),
        h('button', { class: 'btn', type: 'button', text: '×', 'aria-label': 'Remove question ' + (n + 1), onclick: function () { set(fields.filter(function (_, k) { return k !== n; })); } }));
    })).concat(fields.length < 12 ? [h('button', { class: 'btn', type: 'button', text: '+ Ask for something', onclick: function () {
      var id = fields.length + 1;
      while (fields.some(function (x) { return x.id === 'f' + id; })) id++;
      set(fields.concat([{ id: 'f' + id, label: '', kind: 'text' }]));
    } })] : []));
  };
  draw();
  return box;
}

function sendBackIndex(p, from) {
  var chosen = (p.stages[from] || {}).sendBackTo;
  if (chosen) for (var i = 0; i < p.stages.length; i++) if (p.stages[i].id === chosen) return i;
  for (var j = from - 1; j >= 0; j--) if (p.stages[j].kind !== 'people') return j;
  return 0;
}
/// Time an item spent in each stage, from its history: an "entered" runs
/// to that stage's "finished", the next "entered", or the end. Open is
/// the stage it's in now and since when.
function itemSpans(it) {
  var closed = [], cur = null, from = 0;
  var shut = function (at) { if (cur) closed.push({ stageId: cur, ms: Math.max(0, at - from), at: at }); cur = null; };
  (it.history || []).forEach(function (e) {
    if (e.kind === 'entered' && e.stageId) { shut(e.at); cur = e.stageId; from = e.at; }
    else if ((e.kind === 'finished' && e.stageId === cur) || e.kind === 'done' || e.kind === 'stopped') shut(e.at);
  });
  return { closed: closed, open: it.status === 'active' && cur ? { stageId: cur, since: from } : null };
}
/// How long each stage takes, from every item's history: the usual time
/// once three items went through it, else the last one's; end to end and
/// the slowest stage once three items finished.
function processTimes(p, items) {
  var per = {}, perDone = {}, last = {};
  items.forEach(function (it) {
    var tot = {}, at = {};
    itemSpans(it).closed.forEach(function (c) { tot[c.stageId] = (tot[c.stageId] || 0) + c.ms; at[c.stageId] = c.at; });
    Object.keys(tot).forEach(function (id) {
      (per[id] = per[id] || []).push(tot[id]);
      if (it.status === 'done') (perDone[id] = perDone[id] || []).push(tot[id]);
      if (!last[id] || at[id] > last[id].at) last[id] = { ms: tot[id], at: at[id] };
    });
  });
  var done = items.filter(function (i) { return i.status === 'done' && i.finishedAt; });
  var enough = done.length >= 3;
  var usual = function (s) { var xs = per[s.id] || []; return xs.length >= 3 ? median(xs) : null; };
  var inStage = enough ? p.stages.map(function (s) { var xs = perDone[s.id] || []; return xs.length ? median(xs) : null; }) : null;
  var slowest = null;
  if (inStage) inStage.forEach(function (ms, i) { if (ms != null && (slowest == null || ms > inStage[slowest])) slowest = i; });
  return {
    usual: usual,
    text: function (s) {
      var u = usual(s);
      return u != null ? 'usually ' + spanWords(u) : last[s.id] ? 'took ' + spanWords(last[s.id].ms) + ' last time' : '';
    },
    endToEnd: enough ? median(done.map(function (i) { return i.finishedAt - i.createdAt; })) : null,
    inStage: inStage,
    slowest: slowest == null ? null : p.stages[/** @type {number} */ (slowest)]
  };
}
/// Its initials, offered as a short name: "Launch review board" → "lrb".
function shortSuggest(name) {
  var words = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.length < 2 ? '' : words.map(function (w) { return w[0]; }).join('').slice(0, 12);
}
/// A process's or team's short name box. Left empty, its initials are used.
/// change(v) on every edit.
function shortNameField(value, getName, command, change) {
  var input = h('input', { type: 'text', class: 'short-input', value: value || '', maxlength: '12', spellcheck: 'false', 'aria-label': 'Short name' });
  var hint = h('span', { class: 'faint' });
  var draw = function () {
    var v = input.value.trim(), s = v ? '' : shortSuggest(getName());
    input.placeholder = s || 'optional';
    fill(hint, v || s ? [s ? 'Automatic. ' : '', 'In Slack: ', h('code', { class: 'short-chip', text: command + ' ' + (v || s) + ' …' })] : 'so Slack takes a few letters instead of the whole name');
  };
  input.oninput = function () { input.value = input.value.toLowerCase().replace(/\s+/g, ''); change(input.value); draw(); };
  draw();
  return { node: h('div', { class: 'short-row' }, h('span', { class: 'faint', text: 'Short name' }), input, hint), redraw: draw };
}
/// A short name on a page's header: the letters, and how Slack takes them on hover.
function shortChip(command, short) {
  if (!short) return null;
  var label = h('span', { text: short });
  return h('button', { type: 'button', class: 'short-pill', title: 'Reach it in Slack with ' + command + ' ' + short + ' …  Click to copy.', 'aria-label': 'Short name ' + short + '. Copy ' + command + ' ' + short,
    onclick: function () {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(command + ' ' + short + ' ').then(function () { label.textContent = 'copied'; setTimeout(function () { label.textContent = short; }, 1400); });
    } }, h('span', { class: 'sp-slash', 'aria-hidden': 'true', text: '/' }), label);
}
/// The ways work comes into a process: by hand, /idea, its schedules and intakes.
function waysIn(p, r) {
  var out = [
    { short: 'page', long: 'this page', what: 'This page', detail: processStarters(p), tone: 'go' },
    { short: 'Slack', long: '/idea in Slack', what: p.shortName ? '/idea ' + p.shortName + ' … in Slack, or starting with “' + p.name + ':”' : '/idea in Slack, starting with “' + p.name + ':”', detail: processStarters(p), tone: 'violet' }
  ];
  (r.schedules || []).forEach(function (s) {
    out.push({ short: 'schedule', long: 'a schedule', what: s.title, detail: s.when + (Number.isFinite(s.nextAt) ? ' · next ' + when(s.nextAt) : ''), tone: 'info' });
  });
  (r.intake || []).forEach(function (t) {
    var last = t.lastFiredAt ? 'last one ' + ago(t.lastFiredAt) : 'nothing yet';
    if (t.kind === 'watch') out.push({ short: t.watch.server, long: 'a watch on ' + t.watch.server, what: 'Watch on ' + t.watch.server + ': ' + t.watch.tool, detail: t.lastError || 'every ' + t.watch.everyMinutes + ' min · ' + last, tone: t.lastError ? 'bad' : 'ok' });
    else if (t.kind === 'webhook') out.push({ short: 'events', long: 'posted events', what: 'Posted events', detail: t.lastError || last, tone: t.lastError ? 'bad' : 'need' });
    else out.push({ short: 'a channel', long: 'a Slack channel', what: 'Every new message in ' + (t.channel || 'a channel'), detail: t.lastError || last, tone: t.lastError ? 'bad' : 'violet' });
  });
  return out;
}
/// What an item came to, in a line: the last thing handed on, or why it stopped.
function procOutcome(p, it) {
  if (it.status === 'stopped') {
    var ev = (it.history || []).filter(function (e) { return e.kind === 'stopped'; }).pop();
    var at = (p.stages[it.stageIndex] || {}).name;
    return 'Stopped' + (ev && ev.by ? ' by ' + ev.by : '') + (at ? ' at ' + at : '') + (ev && ev.note ? ': “' + ev.note + '”' : '.');
  }
  var a = (it.artifacts || []).slice(-1)[0];
  var line = a ? (String(a.summary || '').split('\n').filter(function (l) { return l.trim(); })[0] || '').replace(/^[#>*\-\s]+/, '').replace(/\*\*/g, '') : '';
  var first = (/^.*?[.!?](?=\s|$)/.exec(line) || [line])[0];
  return first ? (first.length > 200 ? first.slice(0, 199).trim() + '…' : first) : 'Made it through every stage.';
}
function itemSource(it) {
  var me = (state.me && state.me.name) || '';
  var by = me && it.initiator && it.initiator.name.toLowerCase() === me.toLowerCase() ? 'you' : (it.initiator || {}).name;
  var from = { console: 'from this page', slack: 'from Slack', trigger: 'came in by itself', schedule: 'on its schedule', api: 'from the API', desktop: 'from the desktop app' }[it.source] || 'put in';
  return from + (by ? ', ' + by : '');
}

/// The column grid a process is drawn on: a start, one column per stage, an
/// end. The board uses it too, so each stage's items sit under its card.
var PF_GAP = 56, PF_LANE = 26, pfSeq = 0;
function procGrid(n) {
  return { cols: 'minmax(128px, 0.7fr) repeat(' + n + ', minmax(176px, 1fr)) minmax(100px, 0.5fr)', min: 128 + n * 176 + 100 + (n + 1) * PF_GAP };
}
/// The same columns, squeezed to share whatever width there is. min: the
/// narrowest it reads at; below that the drawing scales down, never scrolls.
var PF_FIT_GAP = 28;
function procFitGrid(n) {
  return { cols: 'minmax(0, 0.7fr) repeat(' + n + ', minmax(0, 1fr)) minmax(0, 0.6fr)', min: 72 + n * 92 + 64 + (n + 1) * PF_FIT_GAP };
}
/// How a process runs, drawn: a card to start, one per stage, one to end;
/// solid arrows from each to the next, and dashed loops round the outside
/// for what goes back round (a send back, a repeat). The lines are drawn
/// from where the cards actually are, and again when the layout changes.
/// o.fit: fit the width it's given (the Processes board); o.live[i]: how
/// many items are at stage i now, and whether one waits on a person.
function procDiagram(p, who, times, ways, onStart, o) {
  o = o || {};
  var grid = o.fit ? procFitGrid(p.stages.length) : procGrid(p.stages.length), gap = o.fit ? PF_FIT_GAP : PF_GAP;
  var loops = [];
  p.stages.forEach(function (s, i) {
    if (s.repeat && s.kind !== 'people') loops.push({ from: i, to: i, label: 'every ' + plural(s.repeat.everyDays, 'day', 'days') + ' × ' + s.repeat.times, prefer: 'above' });
  });
  p.stages.forEach(function (s, i) {
    if (s.kind === 'people') loops.push({ from: i, to: sendBackIndex(p, i), label: 'sent back with what to change', prefer: 'below' });
  });
  loops.forEach(function (l) { l.lo = Math.min(l.from, l.to); l.hi = Math.max(l.from, l.to); });
  // Repeats first, then the shortest loops nearest the cards. A loop takes
  // the first lane (below, then above, then further out) it meets nothing on.
  loops.sort(function (a, b) { return (a.from === a.to ? 0 : 1) - (b.from === b.to ? 0 : 1) || (a.hi - a.lo) - (b.hi - b.lo); });
  var lanes = { below: [], above: [] };
  loops.forEach(function (l) {
    var order = l.prefer === 'above' ? ['above', 'below'] : ['below', 'above'];
    for (var k = 0; k < 80; k++) {
      var side = order[k % 2], n = Math.floor(k / 2);
      var lane = lanes[side][n] || (lanes[side][n] = []);
      if (lane.every(function (o) { return o.hi < l.lo || l.hi < o.lo; })) { lane.push(l); l.side = side; l.lane = n + 1; break; }
    }
  });
  // Where each loop leaves and lands on its cards: inner lanes nearest the
  // middle, so an outer loop's line never crosses an inner one's.
  var outs = {}, ins = {};
  loops.slice().sort(function (a, b) { return a.lane - b.lane; }).forEach(function (l) {
    if (l.from === l.to) return;
    var ko = l.side + l.from, ki = l.side + l.to;
    l.outN = outs[ko] = (outs[ko] || 0) + 1;
    l.inN = ins[ki] = (ins[ki] || 0) + 1;
  });

  var tag = function (text, cls) { return h('span', { class: 'pf-tag ' + cls, text: text }); };
  var shortWays = [];
  ways.forEach(function (w) { if (shortWays.indexOf(w.short) < 0) shortWays.push(w.short); });
  var cards = [h(onStart ? 'button' : 'div', { type: onStart ? 'button' : null, class: 'pf-card start', onclick: onStart || null, 'aria-label': onStart ? 'Comes in from ' + listWords(ways.map(function (w) { return w.long; })) + '. Show how work comes in.' : null },
    tag('Start', 'start'), h('b', { text: 'Comes in' }), h('span', { class: 'pf-sub', text: shortWays.join(' · ') }))]
    .concat(p.stages.map(function (s, i) {
      var t = times.text(s), at = o.live && o.live[i];
      return h('div', { class: 'pf-card ' + s.kind + (at && at.waiting ? ' hot' : ''), title: o.fit ? s.name : null }, tag((i + 1) + ' · ' + KIND_WORD[s.kind], s.kind), h('b', { text: s.name }), h('span', { class: 'pf-sub' }, who.node ? who.node(s) : who(s), t ? ' · ' + t : ''),
        at && at.n ? h('span', { class: 'pf-cnt' + (at.waiting ? ' wait' : ''), title: plural(at.n, 'item', 'items') + ' here now' + (at.waiting ? ', waiting on a person' : ''), text: String(at.n) }) : null);
    }))
    .concat([h('div', { class: 'pf-card end' }, tag('End', 'end'), h('b', { text: 'Done' }), h('span', { class: 'pf-sub', text: 'whoever put it in hears' }))]);
  var svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'pf-lines');
  svg.setAttribute('aria-hidden', 'true');
  var labels = h('div', { class: 'pf-labels', 'aria-hidden': 'true' });
  var host = h('div', { class: 'pf-host', style: (o.fit ? '' : 'min-width:' + grid.min + 'px;') + 'padding-top:' + (12 + lanes.above.length * PF_LANE) + 'px;padding-bottom:' + (12 + lanes.below.length * PF_LANE) + 'px' },
    h('div', { class: 'pf-grid', style: 'grid-template-columns:' + grid.cols + ';column-gap:' + gap + 'px' }, cards), svg, labels);
  var wrap = o.fit ? h('div', { class: 'pf-fit' }, host) : h('div', { class: 'pf-scroll' }, host);
  /// Narrower than it reads at: drawn at that width and scaled to fit.
  var fitNow = function () {
    if (!o.fit) return;
    host.style.width = ''; host.style.transform = '';
    var avail = wrap.clientWidth;
    if (avail && avail < grid.min) {
      var k = avail / grid.min;
      host.style.width = grid.min + 'px'; host.style.transform = 'scale(' + k + ')';
      wrap.style.height = Math.ceil(host.offsetHeight * k) + 'px';
    } else wrap.style.height = '';
  };
  var seq = ++pfSeq;
  var el = function (tag_, attrs) { var n = document.createElementNS(SVG, tag_); for (var k in attrs) n.setAttribute(k, attrs[k]); return n; };
  var marker = function (id, cls) {
    var m = el('marker', { id: id, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '8', markerHeight: '8', markerUnits: 'userSpaceOnUse', orient: 'auto' });
    m.appendChild(el('path', { d: 'M0 0L10 5L0 10z', class: cls }));
    return m;
  };
  var note = function (cls, text, x, y) { var n = h('span', { class: cls, text: text }); n.style.left = Math.round(x) + 'px'; n.style.top = Math.round(y) + 'px'; labels.appendChild(n); };
  var draw = function () {
    if (!host.isConnected) return;
    fitNow();
    var base = host.getBoundingClientRect();
    // Scaled down, the cards measure smaller than the lines' own space.
    var k = o.fit && host.offsetWidth ? base.width / host.offsetWidth : 1;
    var R = cards.map(function (c) {
      var r = c.getBoundingClientRect();
      return { l: (r.left - base.left) / k, r: (r.right - base.left) / k, t: (r.top - base.top) / k, b: (r.bottom - base.top) / k, cx: ((r.left + r.right) / 2 - base.left) / k };
    });
    var W = host.offsetWidth, H = host.offsetHeight;
    svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H)); svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.textContent = ''; labels.textContent = '';
    var defs = el('defs', {});
    defs.appendChild(marker('pf-a' + seq, 'pf-headfill'));
    defs.appendChild(marker('pf-l' + seq, 'pf-headfill loop'));
    svg.appendChild(defs);
    var line = function (d, loop) { svg.appendChild(el('path', { d: d, class: loop ? 'pf-loop' : 'pf-solid', 'marker-end': 'url(#' + (loop ? 'pf-l' : 'pf-a') + seq + ')' })); };
    var top = R[0].t, bottom = R[0].b, mid = Math.round((top + bottom) / 2);
    for (var k = 0; k + 1 < R.length; k++) {
      line('M' + (R[k].r + 2) + ' ' + mid + 'H' + (R[k + 1].l - 2), false);
      var s = p.stages[k];
      if (s && s.delayDays && !o.fit) note('pf-wait', 'waits ' + (s.delayDays % 7 === 0 ? plural(s.delayDays / 7, 'week', 'weeks') : plural(s.delayDays, 'day', 'days')), (R[k].r + R[k + 1].l) / 2, mid - 6);
    }
    loops.forEach(function (l) {
      var below = l.side === 'below', edge = below ? bottom : top, dir = below ? 1 : -1;
      var y = edge + dir * l.lane * PF_LANE, end = edge + dir * 2;
      var a = R[l.from + 1], b = R[l.to + 1], x1, x2;
      if (l.from === l.to) { x1 = a.r - 18; x2 = x1 - 64; }
      else {
        var sign = l.to < l.from ? 1 : -1;
        x1 = a.cx + sign * (2 + 12 * l.outN);
        x2 = b.cx - sign * (2 + 12 * l.inN);
      }
      line('M' + x1 + ' ' + edge + 'V' + y + 'H' + x2 + 'V' + end, true);
      note('pf-note', l.label, (x1 + x2) / 2, y);
    });
  };
  var queued = false;
  var redraw = function () { if (queued) return; queued = true; requestAnimationFrame(function () { queued = false; draw(); }); };
  if (typeof ResizeObserver === 'function') {
    var ro = new ResizeObserver(function () { if (!host.isConnected) { ro.disconnect(); return; } redraw(); });
    ro.observe(o.fit ? wrap : host);
  } else {
    var onResize = function () { if (!host.isConnected) { window.removeEventListener('resize', onResize); return; } redraw(); };
    window.addEventListener('resize', onResize);
  }
  setTimeout(redraw, 0);
  return { node: wrap, redraw: redraw, grid: grid };
}
function pfLegend() {
  return h('span', { class: 'pf-legend' }, h('span', { class: 'on', text: 'moves on' }), h('span', { class: 'loop', text: 'goes back round' }));
}

/// One process. Nothing in flight: how it works, a way to put something
/// in and what came out lately. Busy: the counts, how it works, and a board
/// with each item under the stage it's at, then what finished lately.
var KIND_WORD = { team: 'Team', worker: 'Worker', people: 'Decision' };
function viewProcess() {
  return api('GET', '/api/processes/' + encodeURIComponent(state.processId)).then(function (r) {
    if (r.ok === false) return [msg(r)];
    var p = r.process, items = r.items || [], who = procWho(r);
    // One item open: it takes the page.
    var picked = state.processItem ? items.filter(function (i) { return i.id === state.processItem; })[0] : null;
    if (picked) {
      if (state.processId === p.id) setChrome([['Processes', function () { go('processes'); }], [p.name, function () { go('process', { processId: p.id, processItem: null }); }], [picked.title]]);
      return [itemPage(p, picked, who)];
    }
    var view = PROCESS_VIEWS[state.processView] ? state.processView : 'items';
    var me = ((state.me && state.me.name) || '').toLowerCase();
    var isMe = function (name) { return !!me && String(name || '').toLowerCase() === me; };
    var live = items.filter(function (i) { return i.status === 'active'; });
    var month = Date.now() - 30 * 86400000;
    var ended = items.filter(function (i) { return i.status !== 'active'; }).sort(function (a, b) { return (b.finishedAt || b.updatedAt) - (a.finishedAt || a.updatedAt); });
    var lately = ended.filter(function (i) { return (i.finishedAt || i.updatedAt) > month; });
    var yours = live.filter(function (i) { return i.yourTurn; });
    var stuck = live.filter(function (i) { return i.blocked; });
    var mine = live.filter(function (i) { return isMe(i.initiator && i.initiator.name); });
    var times = processTimes(p, items);
    var ways = waysIn(p, r);
    var busyMode = live.length > 0;
    var openItem = function (it) { return function () { go('process', { processId: p.id, processItem: it.id }); }; };
    var pickView = function (id) {
      state.processView = PROCESS_VIEWS[id] ? id : null;
      try { history.pushState(null, '', '#' + hashFor()); } catch (e) {}
      render();
    };
    var first = p.stages[0];

    var summary;
    if (busyMode) {
      var num = function (n, words, tone) { return h('span', null, h('b', { class: tone, text: String(n) }), words); };
      summary = h('div', { class: 'pf-sum big' },
        num(live.length, 'in flight', ''), num(yours.length, 'waiting on you', yours.length ? 'need' : ''), num(stuck.length, 'stuck', stuck.length ? 'bad' : ''),
        num(lately.filter(function (i) { return i.status === 'done'; }).length, 'done in 30 days', 'ok'),
        times.endToEnd != null ? h('span', { class: 'faint', text: 'usually ' + spanWords(times.endToEnd) + ' end to end' + (times.slowest ? ' · most of it waiting at ' + times.slowest.name : '') }) : null);
    } else {
      var monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
      var thisMonth = function (status) { return ended.filter(function (i) { return i.status === status && (i.finishedAt || i.updatedAt) >= monthStart.getTime(); }).length; };
      var doneN = thisMonth('done'), stoppedN = thisMonth('stopped');
      summary = h('p', { class: 'pf-sum' }, [
        'Owned by ' + (isMe(p.owner.name) ? 'you' : p.owner.name), 'Nothing in flight',
        doneN ? doneN + ' done this month' : null, stoppedN ? stoppedN + ' stopped this month' : null,
        p.codeIn ? 'Code in ' + p.codeIn.name : null,
        'Comes in from ' + listWords(ways.map(function (w) { return w.long; }))
      ].filter(Boolean).map(function (t) { return h('span', { text: t }); }));
    }

    var header = h('header', { class: 'page-head' },
      h('div', { style: 'min-width:0;flex:1 1 520px' },
        (state.processId !== p.id ? null : setChrome([['Processes', function () { go('processes'); }], [p.name]],
          [{ id: 'items', label: 'Items', icon: 'inbox', count: live.length }, { id: 'how', label: 'How it works', icon: 'list' }, { id: 'reach', label: 'How to reach', icon: 'arrow' }, { id: 'settings', label: 'Settings', icon: HAS_ICON('gear') ? 'gear' : null }],
          function () { return PROCESS_VIEWS[state.processView] ? state.processView : 'items'; }, pickView, p.name), null),
        h('div', { class: 'row', style: 'gap:10px;align-items:baseline;flex-wrap:nowrap;min-width:0' }, h('h1', { class: 'page-title', text: p.name }), shortChip('/idea', p.shortName)),
        p.purpose ? h('p', { class: 'page-sub', text: p.purpose }) : null,
        view === 'items' && !busyMode ? summary : null),
      h('div', { class: 'row' },
        p.canSteer ? h('button', { class: 'btn', text: 'Edit', onclick: function () { go('processedit', { processId: p.id }); } }) : null,
        p.canStart !== false && (busyMode || view !== 'items') ? h('button', { class: 'btn go', onclick: function () { submitToProcess(p, function (item) { go('process', { processId: p.id, processItem: item.id }); }); } }, icon('plus', 16), 'Put something in') : null));

    var diagram = procDiagram(p, who, times, ways, function () { pickView('reach'); });
    if (view === 'how') {
      var steps = h('ol', { class: 'pf-steps' }, p.stages.map(function (s, i) {
        var does = s.why || s.ask || (s.kind === 'people' ? who(s) + (/,/.test(who(s)) ? ' decide' : ' decides') + ': approve it, send it back or stop it.' : who(s) + ' does this stage.');
        return h('li', null, h('b', { text: (i + 1) + ' · ' + s.name }), h('span', { text: does }));
      }));
      return [header, h('section', { class: 'pf-panel', 'aria-label': 'How it works' },
        h('div', { class: 'pf-head' }, h('span', { class: 'label', style: 'flex:1', text: plural(p.stages.length, 'stage', 'stages') }), pfLegend()), diagram.node, steps)];
    }
    // Every way in, and the owner's panel to add and remove them.
    if (view === 'reach') return [header, h('div', { class: 'stack', style: 'gap:16px;min-width:0' }, intakePanel(p, r.intake || [], r.schedules || []), reachView('process', p.name, p, p.shortName))];
    if (view === 'settings') {
      var fact = function (k, v) { return v ? h('span', null, h('span', { class: 'faint', text: k + ': ' }), v) : null; };
      return [header, card('pd-settings', 'Settings', null, h('div', { class: 'stack', style: 'gap:12px' },
        h('div', { class: 'stack', style: 'gap:6px' }, fact('Owner', p.owner.name), fact('Who can put work in', processStarters(p).replace(/ can put work in$/, '')), fact('Short name', p.shortName), fact('Code in', p.codeIn && p.codeIn.name), fact('Stages', String(p.stages.length))),
        p.canSteer ? h('div', { class: 'row', style: 'gap:8px' },
          h('button', { class: 'btn', text: 'YAML', title: 'See it as a file, or change it by pasting one', onclick: function () { processYamlDialog(p); } }))
          : h('p', { class: 'faint', text: 'Ask ' + p.owner.name + ', who owns it, to change anything here.' })))];
    }

    if (!busyMode) {
      var title = h('input', { type: 'text', id: 'pf-title', maxlength: '200', placeholder: 'e.g. Let customers export reports to CSV' });
      var brief = h('textarea', { id: 'pf-brief', rows: '3', placeholder: 'What it is, who wants it and why. Links help.' });
      var out = h('div', { 'aria-live': 'polite' });
      var send = h('button', { class: 'btn go', text: 'Start at ' + first.name });
      send.onclick = function () {
        var restore = busy(send, 'Putting it in…');
        api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/items', { title: title.value, brief: brief.value }).then(function (x) {
          restore();
          if (x.ok === false) { fill(out, msg(x)); return; }
          go('process', { processId: p.id, processItem: x.item.id });
        });
      };
      var waysList = h('div', { class: 'pf-split' }, h('span', { class: 'pf-small', text: 'Other ways in' }),
        ways.slice(1).map(function (w) {
          return h('div', { class: 'pf-way' }, h('span', { class: 'pf-dot ' + w.tone, 'aria-hidden': 'true' }), h('span', { class: 'pf-what', text: w.what }), h('span', { class: 'faint', text: w.detail }));
        }),
        p.canSteer ? h('button', { class: 'linkish pf-link', text: 'Add a way in: Slack channel, schedule, tool watch, webhook', onclick: function () { pickView('reach'); } }) : null);
      var put = h('section', { class: 'pf-panel', 'aria-labelledby': 'pf-put' },
        h('h2', { class: 'label pf-accent', id: 'pf-put', text: 'Put something in' }),
        h('label', { class: 'field' }, 'What is it?', title),
        h('label', { class: 'field' }, 'Details, steps, a link', brief),
        out,
        h('div', { class: 'row', style: 'gap:10px' }, send, h('span', { class: 'faint', text: first.kind === 'people' ? who(first) + (/,/.test(who(first)) ? ' decide' : ' decides') + ' first.' : who(first) + ' picks it up within a minute.' })),
        waysList);
      // Someone who sees it through a stage they're in, but isn't in its audience.
      if (p.canStart === false) put = h('section', { class: 'pf-panel', 'aria-labelledby': 'pf-put' },
        h('h2', { class: 'label pf-accent', id: 'pf-put', text: 'Put something in' }),
        h('p', { class: 'muted', text: 'Only some people can start ' + p.name + '. Ask ' + p.owner.name + ', who owns it.' }));

      var track = function (it) {
        return h('span', { class: 'pv-track', style: 'grid-template-columns:repeat(' + p.stages.length + ',minmax(0,1fr))', 'aria-label': it.status === 'done' ? 'Made it through' : 'Stopped at stage ' + (it.stageIndex + 1) + ' of ' + p.stages.length },
          p.stages.map(function (s, i) { return h('span', { class: it.status === 'done' || i < it.stageIndex ? 'done' : i === it.stageIndex ? 'stuck' : '' }); }));
      };
      var recentRows = lately.slice(0, 8).map(function (it) {
        return h('button', { type: 'button', class: 'pf-done', onclick: openItem(it) },
          h('span', { class: 'pf-top' }, h('b', { text: it.title }), h('span', { class: 'badge' + (it.status === 'done' ? ' ok' : ''), text: it.status === 'done' ? 'Done' : 'Stopped' }), h('span', { class: 'faint', text: when(it.finishedAt || it.updatedAt) })),
          track(it), h('span', { class: 'pf-out', text: procOutcome(p, it) }));
      });
      var maxIn = times.inStage ? Math.max.apply(null, times.inStage.map(function (x) { return x || 0; }).concat([1])) : 1;
      var spend = h('div', { class: 'pf-split' }, h('span', { class: 'pf-small', text: 'Where items spend their time' }),
        times.inStage ? [
          h('div', { class: 'pf-bars' }, p.stages.map(function (s, i) {
            var ms = times.inStage[i];
            return [h('span', { class: 'pf-barname', text: s.name }),
              h('span', { class: 'pf-bar', 'aria-hidden': 'true' }, h('span', { class: s.kind, style: 'width:' + (ms ? Math.max(2, Math.round(ms / maxIn * 100)) : 0) + '%' })),
              h('span', { class: 'faint', text: ms != null ? spanWords(ms) : 'not reached' })];
          })),
          h('span', { class: 'faint', text: 'Middle of the items that finished. ' + (times.endToEnd != null ? 'Usually ' + spanWords(times.endToEnd) + ' end to end.' : '') })]
          : h('span', { class: 'faint', text: 'After a few items finish, this shows which stage they wait in longest and how long the whole thing usually takes.' }));
      var recent = h('section', { class: 'pf-panel', 'aria-labelledby': 'pf-recent' },
        h('h2', { class: 'label', id: 'pf-recent', text: 'Recent · last 30 days' }),
        recentRows.length ? recentRows : h('span', { class: 'faint', text: ended.length ? 'Nothing finished or stopped in the last 30 days.' : 'Nothing has been through it yet.' }),
        spend);
      return [header, h('div', { class: 'pf-two' }, put, recent)];
    }

    // Busy: what to show, then the board.
    var tab = state.processTab || 'all';
    var fits = { all: function () { return true; }, you: function (i) { return !!i.yourTurn; }, stuck: function (i) { return !!i.blocked; }, mine: function (i) { return isMe(i.initiator && i.initiator.name); } };
    if (!fits[tab]) tab = 'all';
    var shown = live.filter(fits[tab]);
    var filters = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, [['all', 'All', live.length], ['you', 'Waiting on you', yours.length], ['stuck', 'Stuck', stuck.length], ['mine', 'Mine', mine.length]].map(function (t) {
      return h('button', { type: 'button', 'aria-pressed': tab === t[0] ? 'true' : 'false', onclick: function () { state.processTab = t[0]; render(); } }, t[1] + ' ' + t[2]);
    }));
    var board = h('div', { class: 'pf-scroll pf-boardwrap' }, h('div', { class: 'pf-board', role: 'list', 'aria-label': 'Items by stage', style: 'grid-template-columns:' + diagram.grid.cols + ';column-gap:' + PF_GAP + 'px;min-width:' + diagram.grid.min + 'px' },
      p.stages.map(function (s, i) {
        var here = shown.filter(function (it) { return it.stageIndex === i; })
          .sort(function (a, b) { return (b.yourTurn ? 1 : 0) - (a.yourTurn ? 1 : 0) || (b.blocked ? 1 : 0) - (a.blocked ? 1 : 0) || b.updatedAt - a.updatedAt; });
        var t = times.text(s);
        return h('section', { class: 'pf-col ' + s.kind, role: 'listitem', style: 'grid-column:' + (i + 2), 'aria-label': s.name + ': ' + plural(here.length, 'item', 'items') },
          h('div', { class: 'pf-colhead' },
            h('span', { class: 'pf-coltop' }, h('span', { class: 'pf-tag ' + s.kind, text: (i + 1) + ' · ' + KIND_WORD[s.kind] }), h('span', { class: 'pf-count', text: String(here.length) })),
            h('b', { text: s.name }),
            h('span', { class: 'faint', text: who(s) + (t ? ' · ' + t : '') })),
          here.length ? here.map(function (it) {
            var open = itemSpans(it).open;
            var since = open ? open.since : it.updatedAt;
            var now = it.blocked ? 'Stuck: ' + it.blocked
              : it.yourTurn ? 'Waiting on you · ' + spanWords(Date.now() - since)
                : it.stageNote || (it.waitsOn ? 'Waiting on ' + it.waitsOn + ' · ' + spanWords(Date.now() - since) : who(s) + (s.kind === 'people' ? ' deciding' : ' is on it'));
            return h('button', { type: 'button', class: 'pf-item' + (it.blocked ? ' stuck' : it.yourTurn ? ' yours' : ''), onclick: openItem(it) },
              h('b', { text: it.title }), h('span', { class: 'pf-now', text: now }),
              h('span', { class: 'faint', text: itemSource(it) + ' · ' + spanWords(Date.now() - it.createdAt) }));
          }) : h('span', { class: 'pf-none', text: 'Nothing here' }));
      })));

    var allDone = !!state.processAllDone;
    var doneList = (allDone ? ended.slice(0, 60) : lately.slice(0, 6));
    var finished = ended.length ? h('section', { class: 'stack', style: 'gap:8px', 'aria-labelledby': 'pf-fin' },
      h('div', { class: 'row' }, h('h2', { class: 'label', id: 'pf-fin', style: 'flex:1', text: allDone ? 'Finished and stopped' : 'Finished recently' }),
        ended.length > doneList.length || allDone ? h('button', { class: 'linkish pf-link', text: allDone ? 'Recent only' : 'All ' + ended.length, onclick: function () { state.processAllDone = !allDone; render(); } }) : null),
      doneList.length ? h('div', { class: 'pf-cards' }, doneList.map(function (it) {
        return h('button', { type: 'button', class: 'pf-done', onclick: openItem(it) },
          h('span', { class: 'pf-top' }, h('span', { class: 'badge' + (it.status === 'done' ? ' ok' : ''), text: it.status === 'done' ? 'Done' : 'Stopped' }), h('span', { class: 'faint', text: when(it.finishedAt || it.updatedAt) })),
          h('b', { text: it.title }), h('span', { class: 'pf-out', text: procOutcome(p, it) }));
      })) : h('span', { class: 'faint', text: 'Nothing finished in the last 30 days.' })) : null;

    return [header, h('div', { class: 'stack', style: 'gap:16px;min-width:0' }, summary,
      h('div', { class: 'stack', style: 'gap:10px;min-width:0' },
        h('div', { class: 'pf-head' }, h('h2', { class: 'label', style: 'flex:1', text: 'The board · each item sits under the stage it’s at' }), filters),
        board),
      finished)];
  });
}

/// Who does a stage, by name: its team, its worker, or the people and groups deciding.
function procWho(r) {
  var teams = {}, workersById = {};
  (r.teams || []).forEach(function (t) { teams[t.id] = t.name; });
  (r.workers || []).forEach(function (w) { workersById[w.id] = w.name; });
  var who = function (s) {
    return s.kind === 'team' ? (teams[s.teamId] || 'A team') : s.kind === 'worker' ? (workersById[s.workerId] || 'A worker')
      : (s.approverGroups || []).map(function (g) { return g.name; }).concat((s.approvers || []).map(function (a) { return a.name; })).join(', ') || 'Nobody yet';
  };
  // The team or worker as a link to its own page; people stay names.
  who.node = function (s) {
    var name = who(s);
    if (s.kind === 'team' && teams[s.teamId]) return h('button', { type: 'button', class: 'linkish pf-who', text: name, title: 'Open ' + name, onclick: function () { go('team', { teamId: s.teamId }); } });
    if (s.kind === 'worker' && workersById[s.workerId]) return h('button', { type: 'button', class: 'linkish pf-who', text: name, title: 'Open ' + name, onclick: function () { openWorker(s.workerId); } });
    return name;
  };
  return who;
}

/// How work comes in: by hand and from Slack, a schedule, a watch on a
/// tool, a channel or posted events. Each way is a row; its owner adds
/// more from the choices underneath.
function intakePanel(p, intake, schedules) {
  var out = h('div', { 'aria-live': 'polite' });
  var remove = function (path) {
    return function () { api('POST', path, {}).then(function (x) { if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else render(); }); };
  };
  var way = function (ic, title, sub, action) {
    return h('div', { class: 'in-row' }, h('span', { class: 'in-ic', 'aria-hidden': 'true' }, icon(ic, 16)),
      h('div', { class: 'stack', style: 'gap:2px;min-width:0;flex:1' }, h('b', { text: title }), sub), action || null);
  };
  var rows = [
    way('slack', 'In Slack · ' + processStarters(p), h('span', { class: 'faint' }, p.shortName ? [h('code', { text: '/idea ' + p.shortName + ' …' }), ', '] : null, h('code', { text: '/idea ' + p.name + ': …' }), ' or ', h('code', { text: '@overgo idea: …' }), '. ', h('code', { text: '/idea' }), ' alone shows where theirs are.')),
  ].concat((schedules || []).map(function (s) {
    return way('clock', s.title, h('span', { class: 'faint', text: s.when + '. Next: ' + (Number.isFinite(s.nextAt) ? new Date(s.nextAt).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never') + '.' }),
      p.canSteer ? h('button', { class: 'btn small quiet', text: 'Remove', onclick: remove('/api/processes/' + encodeURIComponent(p.id) + '/schedules/' + encodeURIComponent(s.id) + '/remove') }) : null);
  })).concat(intake.map(function (t) {
    var title = t.kind === 'watch' ? 'New items in ' + t.watch.server : t.kind === 'webhook' ? 'Posted events' : 'Every new message in ' + (t.channel || 'a channel');
    var sub = t.kind === 'watch' ? t.watch.tool + ', checked every ' + t.watch.everyMinutes + ' min. ' : t.kind === 'webhook' ? 'Its secret URL was shown once. ' : 'Invite the bot to the channel. ';
    return way(t.kind === 'watch' ? 'search' : t.kind === 'webhook' ? 'bolt' : 'slack', title,
      h('span', { class: t.lastError ? 'msg err' : 'faint', text: t.lastError ? t.lastError : sub + (t.lastFiredAt ? 'Last one ' + ago(t.lastFiredAt) + '.' : 'Nothing yet.') }),
      p.canSteer ? h('button', { class: 'btn small quiet', text: 'Remove', onclick: remove('/api/process-intake/' + encodeURIComponent(t.id) + '/remove') }) : null);
  }));
  if (!p.canSteer) return card('pd-in', 'How work comes in', null, h('div', { class: 'stack', style: 'gap:0' }, rows, out));

  var slot = h('div');
  var adders = h('div', { class: 'in-add' });
  var choose = function (form) { fill(slot, [form]); adders.hidden = true; };
  var done = function () { slot.textContent = ''; adders.hidden = false; };
  append(adders, [
    h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Add a way in:' }),
    h('button', { class: 'btn small', onclick: function () { choose(scheduleForm(p, done, out)); } }, icon('clock', 14), 'On a schedule'),
    h('button', { class: 'btn small', onclick: function () { choose(watchForm(p, done, out)); } }, icon('search', 14), 'Watch a tool'),
    h('button', { class: 'btn small quiet', onclick: function () { choose(channelForm(p, done, out)); } }, icon('slack', 14), 'A Slack channel'),
    h('button', { class: 'btn small quiet', onclick: function (e) {
      var button = e.currentTarget;
      var make = function () {
        done();
        api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/intake', { kind: 'webhook' }).then(function (x) {
          out.textContent = '';
          if (x.ok === false) { out.appendChild(msg(x)); return; }
          out.appendChild(h('div', { class: 'msg ok', role: 'status' }, 'Post events to this URL. It is shown once, so copy it now: ', h('code', { text: location.origin + x.webhookPath })));
        });
      };
      // Ask first when nobody outside could post to it.
      var restore = busy(button, 'Checking…');
      api('GET', '/api/hooks/reach').then(function (r) {
        restore();
        if (!r || !r.private) { make(); return; }
        choose(h('div', { class: 'stack', style: 'gap:8px' },
          h('b', { text: r.host + ' looks private' }), h('span', { class: 'muted', style: 'font-size:13.5px', text: VPC_HOOK }),
          h('div', { class: 'row', style: 'gap:8px' },
            h('button', { class: 'btn small go', onclick: function () { choose(watchForm(p, done, out)); } }, icon('search', 14), 'Watch a tool instead'),
            h('button', { class: 'btn small', text: 'Make the address anyway', onclick: make }),
            h('button', { class: 'linkish', text: 'Cancel', onclick: done }))));
      });
    } }, icon('bolt', 14), 'Posted events')
  ]);
  return card('pd-in', 'How work comes in', null, h('div', { class: 'stack', style: 'gap:0' }, rows, h('div', { class: 'in-foot' }, adders, slot), out));
}

/// A webhook's sender posts from the internet. When this console's address
/// only resolves inside a private network, say so before handing one out,
/// and offer a watch, which only calls out.
var VPC_HOOK = 'Jira, GitHub or a CRM post from the internet, and this console only answers inside your network, so they can’t reach it. Watch the tool instead (overgo checks it every few minutes, which only needs a way out), or put the /hooks/ path behind something the internet can reach.';
function hookReachNote(onWatch) {
  var box = h('div', { 'aria-live': 'polite' });
  api('GET', '/api/hooks/reach').then(function (r) {
    if (!r || !r.private) return;
    fill(box, [h('div', { class: 'msg', role: 'status', style: 'border-color:var(--need)' },
      h('div', { class: 'stack', style: 'gap:6px' }, h('b', { text: r.host + ' looks private' }), h('span', { text: VPC_HOOK }),
        onWatch ? h('div', null, h('button', { class: 'btn small', type: 'button', onclick: onWatch }, icon('search', 14), 'Watch a tool instead')) : null))]);
  });
  return box;
}

/// "Every quarter, plan the roadmap": when, and the item each one puts in.
function scheduleForm(p, done, out) {
  var when = h('select', { 'aria-label': 'When' },
    [['weekly', 'Every week'], ['weekdays', 'Every weekday'], ['monthly', 'On the 1st of each month'], ['quarterly', 'On the first day of each quarter']].map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
  var day = h('select', { 'aria-label': 'On', style: 'width:auto' }, DAY_NAMES.map(function (n, i) { return h('option', { value: String(i), text: n, selected: i === 1 }); }));
  var time = h('input', { type: 'time', value: '09:00', 'aria-label': 'At', style: 'width:130px' });
  var dayWrap = h('span', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, h('span', { class: 'faint', text: 'on' }), day);
  when.onchange = function () { dayWrap.hidden = when.value !== 'weekly'; };
  var title = h('input', { type: 'text', maxlength: '100', placeholder: 'e.g. Quarterly roadmap', 'aria-label': 'Title' });
  var brief = h('textarea', { rows: '3', 'aria-label': 'What each one is about', placeholder: 'What the first stage should do each time, e.g. Plan next quarter’s roadmap from this quarter’s requests, usage and churn.' });
  var save = h('button', { class: 'btn go small', text: 'Add the schedule' });
  save.onclick = function () {
    var hm = (time.value || '09:00').split(':');
    var cadence = when.value === 'weekly' ? { kind: 'daily', time: time.value || '09:00', days: [Number(day.value)] }
      : when.value === 'weekdays' ? { kind: 'daily', time: time.value || '09:00', days: [1, 2, 3, 4, 5] }
        : { kind: 'cron', expr: Number(hm[1]) + ' ' + Number(hm[0]) + ' 1 ' + (when.value === 'quarterly' ? '1,4,7,10' : '*') + ' *' };
    var restore = busy(save, 'Adding…');
    api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/schedules', { cadence: cadence, title: title.value, brief: brief.value }).then(function (x) {
      restore();
      out.textContent = '';
      if (x.ok === false) { out.appendChild(msg(x)); return; }
      render();
    });
  };
  return h('div', { class: 'in-form' },
    h('b', { text: 'Start an item on a schedule' }),
    h('div', { class: 'row', style: 'gap:8px' }, when, dayWrap, h('span', { class: 'faint', text: 'at' }), time),
    h('label', { class: 'field' }, 'Each one is called', title, h('span', { class: 'faint pm-hint', text: 'The date is added: “Quarterly roadmap · Jan 1, 2027”.' })),
    h('label', { class: 'field' }, 'What each one is about', brief),
    h('div', { class: 'row' }, save, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: done })));
}

/// Each new item a tool returns (a ticket in a view, a row) goes in: the
/// same watch a worker's trigger uses, tried before it's saved.
function watchForm(p, done, out) {
  var server = h('select', { 'aria-label': 'Tool' }, h('option', { value: '', text: 'Loading tools…' }));
  var call = h('select', { 'aria-label': 'What to ask it' }, h('option', { value: '', text: 'Pick a tool first' }));
  var args = h('textarea', { 'aria-label': 'With (JSON)', placeholder: '{ "jql": "project = ACME AND type = Bug AND created >= -1d" }', style: 'min-height:64px;font-family:var(--mono);font-size:12.5px' });
  var every = h('select', { 'aria-label': 'How often' }, [5, 10, 15, 30, 60].map(function (n) { return h('option', { value: String(n), text: 'every ' + n + ' min', selected: n === 15 }); }));
  var itemsPath = h('input', { type: 'text', placeholder: 'e.g. issues', 'aria-label': 'Where the list is' });
  var idPath = h('input', { type: 'text', placeholder: 'e.g. key', 'aria-label': 'What identifies an item' });
  var note = h('textarea', { rows: '2', 'aria-label': 'Add to each brief', placeholder: 'Optional: what the first stage should know about every item from here.' });
  var tried = h('div', { 'aria-live': 'polite' });
  var parse = function () { if (!args.value.trim()) return {}; try { return JSON.parse(args.value); } catch (e) { return null; } };
  var watch = function () {
    var a = parse();
    return a === null ? null : { server: server.value, tool: call.value, args: a, everyMinutes: Number(every.value), itemsPath: itemsPath.value.trim(), idPath: idPath.value.trim() };
  };
  api('GET', '/api/tools').then(function (r) {
    server.textContent = '';
    var tools = r.ok === false ? [] : r.tools;
    if (!tools.length) { server.appendChild(h('option', { value: '', text: 'No tools installed: add one under Setup → Tools' })); return; }
    server.appendChild(h('option', { value: '', text: 'Pick a tool' }));
    tools.forEach(function (t) { server.appendChild(h('option', { value: t.name, text: t.name })); });
  });
  // A tool that can list alarms in ALARM state (AWS's CloudWatch MCP
  // server) gets a one-click setup: each alarm that goes off is a new item,
  // and one that recovers and goes off again is a new item again.
  var preset = h('div', { class: 'msg', hidden: true });
  var alarmPreset = function () {
    call.value = 'get_active_alarms';
    args.value = '{}';
    every.value = '5';
    itemsPath.value = ''; idPath.value = '';
    if (!note.value.trim()) note.value = 'An alarm went off. Pull the logs around the time it changed state with a Logs Insights query, find the likely cause, and post a short summary: what broke, since when, how bad, and what to check first.';
  };
  server.onchange = function () {
    call.textContent = ''; call.appendChild(h('option', { value: '', text: 'Loading…' }));
    preset.hidden = true;
    if (!server.value) return;
    api('GET', '/api/tools/' + encodeURIComponent(server.value) + '/calls').then(function (r) {
      call.textContent = '';
      if (r.ok === false) { call.appendChild(h('option', { value: '', text: r.error })); return; }
      r.tools.forEach(function (t) { call.appendChild(h('option', { value: t.name, text: t.name, title: t.description || '' })); });
      if (!r.tools.some(function (t) { return t.name === 'get_active_alarms'; })) return;
      preset.textContent = '';
      append(preset, [h('span', { text: 'This tool lists CloudWatch alarms. ' }), h('button', { type: 'button', class: 'btn small', text: 'Set it up for CloudWatch alarms', onclick: alarmPreset })]);
      preset.hidden = false;
    });
  };
  var test = h('button', { class: 'btn small', text: 'Try it now' });
  test.onclick = function () {
    var w = watch();
    tried.textContent = '';
    if (!w) { tried.appendChild(h('div', { class: 'msg err', text: 'The arguments aren’t valid JSON.' })); return; }
    var restore = busy(test, 'Asking the tool…');
    api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/intake/test', { watch: w }).then(function (x) {
      restore();
      if (x.ok === false) { tried.appendChild(msg(x)); return; }
      append(tried, [h('p', { class: 'faint', style: 'margin:0', text: 'It sees ' + plural(x.items.length, 'item', 'items') + ' now. These are skipped; each new one after goes in.' }),
        h('ul', { style: 'margin:6px 0 0;padding-left:18px;font-size:13px' }, x.items.slice(0, 6).map(function (i) { return h('li', { text: i.title }); }))]);
    });
  };
  var save = h('button', { class: 'btn go small', text: 'Start watching' });
  save.onclick = function () {
    var w = watch();
    if (!w) { tried.textContent = ''; tried.appendChild(h('div', { class: 'msg err', text: 'The arguments aren’t valid JSON.' })); return; }
    var restore = busy(save, 'Saving…');
    api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/intake', { kind: 'watch', watch: w, instructions: note.value }).then(function (x) {
      restore();
      out.textContent = '';
      if (x.ok === false) { out.appendChild(msg(x)); return; }
      render();
    });
  };
  return h('div', { class: 'in-form' },
    h('b', { text: 'Each new item in a tool goes in' }),
    h('p', { class: 'faint', style: 'margin:0', text: 'A new ticket in a view, a new deal, a new row: checked every few minutes, from inside your network too. What is there now is skipped.' }),
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Tool', server), h('label', { class: 'field' }, 'What to ask it', call)),
    preset,
    h('label', { class: 'field' }, 'With (JSON)', args),
    h('div', { class: 'row', style: 'gap:10px;align-items:flex-end' }, h('label', { class: 'field', style: 'width:180px' }, 'How often', every), test),
    tried,
    h('label', { class: 'field' }, 'Add to each brief', note),
    h('details', null, h('summary', { text: 'If it can’t tell items apart' }), h('div', { class: 'grid2', style: 'margin-top:10px' }, h('label', { class: 'field' }, 'Where the list is', itemsPath), h('label', { class: 'field' }, 'What identifies an item', idPath))),
    h('div', { class: 'row' }, save, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: done })));
}

function channelForm(p, done, out) {
  var channel = h('input', { type: 'text', placeholder: 'C012AB3CD', 'aria-label': 'Slack channel ID', style: 'max-width:240px' });
  var save = h('button', { class: 'btn go small', text: 'Take in the channel' });
  save.onclick = function () {
    var restore = busy(save, 'Adding…');
    api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/intake', { kind: 'slack', channel: channel.value }).then(function (x) { restore(); out.textContent = ''; if (x.ok === false) out.appendChild(msg(x)); else render(); });
  };
  return h('div', { class: 'in-form' },
    h('b', { text: 'Every new message in a channel goes in' }),
    h('label', { class: 'field' }, 'Channel ID (channel details, at the bottom)', channel),
    h('p', { class: 'faint', style: 'margin:0', text: 'Invite the bot to the channel first: /invite @overgo.' }),
    h('div', { class: 'row' }, save, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: done })));
}

/// One item, the whole width of the page: where it is across every stage,
/// the call waiting on you (or why it's stuck), then what it stands on,
/// its journey, what it handed on and the request; who does each stage
/// and the time each took beside it. It refreshes itself while you read.
function itemPage(p, it, who) {
  var me = (state.me && state.me.name) || '';
  var stage = p.stages[it.stageIndex] || {};
  var active = it.status === 'active';
  var now_ = Date.now();
  var KIND_LETTER = { team: 'T', worker: 'W', people: 'P' };
  var dur = function (ms) {
    var m = Math.round(ms / 60000);
    if (m < 60) return Math.max(1, m) + ' min';
    var hr = Math.round(m / 60);
    return hr < 48 ? hr + ' h' : Math.round(hr / 24) + ' d';
  };
  var clock = function (ms) { return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };
  var stamp = function (ms) { var d = dayLabel(ms); return (d === 'Today' ? '' : d + ' ') + clock(ms); };
  var clip = function (t, n) { t = String(t || ''); return t.length > n ? t.slice(0, n - 1).trim() + '…' : t; };
  var firstLine = function (t) { return (String(t || '').split('\n').filter(function (l) { return l.trim(); })[0] || '').replace(/^[#>*\-\s]+/, ''); };
  var stageById = function (id) { return p.stages.filter(function (s) { return s.id === id; })[0]; };
  var stageName = function (id) { var s = stageById(id); return s ? s.name : 'a stage'; };
  var isMe = function (name) { return !!me && String(name).toLowerCase() === me.toLowerCase(); };
  // How many must approve at a people stage, and the rule in words.
  var needOf = function (s) { var n = (s.approvers || []).length; return s.needs === 'all' ? Math.max(1, n) : typeof s.needs === 'number' ? s.needs : 1; };
  var ruleText = function (s) {
    var n = (s.approvers || []).length, groups = (s.approverGroups || []).length;
    if (s.needs === 'all') return 'all of them';
    if (typeof s.needs === 'number' && s.needs > 1) return 'any ' + s.needs + (groups ? '' : ' of ' + n);
    return n + groups > 1 ? 'any one' : '';
  };
  var whoLine = function (s) {
    if (s.kind === 'people') { var r = ruleText(s); return who(s) + (r ? ' · ' + r : ''); }
    return who(s) + ' · ' + (s.kind === 'team' ? 'team' : 'worker');
  };
  // Where "send it back" lands by default: its chosen stage, else the
  // nearest team or worker stage before it, else the start.
  var backIndex = function (from) {
    var s = p.stages[from] || {};
    if (s.sendBackTo) { for (var i = 0; i < p.stages.length; i++) if (p.stages[i].id === s.sendBackTo) return i; }
    for (var j = from - 1; j >= 0; j--) if (p.stages[j].kind !== 'people') return j;
    return 0;
  };

  // Time in each stage, from its history: each "entered" runs to the next.
  var spans = {}, redoCount = {}, cur = null, from = it.createdAt, enteredAt = it.createdAt;
  var close = function (at) { if (cur) spans[cur] = (spans[cur] || 0) + Math.max(0, at - from); cur = null; };
  it.history.forEach(function (e) {
    // A redo: sent back to a stage, or a stage started again.
    if (e.kind === 'sentBack' && e.stageId) redoCount[e.stageId] = (redoCount[e.stageId] || 0) + 1;
    if (e.kind === 'retried' && cur) redoCount[cur] = (redoCount[cur] || 0) + 1;
    if (e.kind === 'entered' && e.stageId) { close(e.at); cur = e.stageId; from = e.at; if (cur === stage.id) enteredAt = e.at; }
    else if (e.kind === 'done' || e.kind === 'stopped') close(e.at);
  });
  if (active) close(now_);
  var redos = function (s) { return redoCount[s.id] || 0; };
  var phase = function (i) {
    if (it.status === 'done' || i < it.stageIndex) return 'done';
    if (i === it.stageIndex) return it.status === 'stopped' || it.blocked ? 'stuck' : it.canDecide || it.yourTurn ? 'need' : 'now';
    return 'next';
  };

  // A team or worker stage stopped for its owner: what they're asked to do.
  var TURN = { questions: ['answer the questions', 'answers the questions'], plan: ['approve the plan', 'approves the plan'], pack: ['sign off the pack', 'signs off the pack'], paused: ['unblock the run', 'unblocks the run'], approval: ['OK what it proposes', 'OKs what it proposes'] };
  var turn = active && !it.blocked && it.ownerTurn && TURN[it.ownerTurn] ? TURN[it.ownerTurn] : null;
  var waitsOn = it.waitsOn || who(stage);
  var mineNow = !!(it.canDecide || it.yourTurn);
  var openStage = function () { if (stage.kind === 'worker' && stage.workerId) openWorker(stage.workerId); else if (it.taskId) openTask(it.taskId); };
  var flash = state.procFlash && state.procFlash.id === it.id ? state.procFlash.text : '';
  state.procFlash = null;
  var out = h('div', { 'aria-live': 'polite' }, flash ? h('div', { class: 'msg ok', role: 'status', text: flash }) : null);
  var act = function (action, extra, label, button, after) {
    var restore = button ? busy(button, label) : function () {};
    api('POST', '/api/process-items/' + encodeURIComponent(it.id) + '/act', Object.assign({ action: action }, extra || {})).then(function (x) {
      restore();
      if (x.ok === false) { fill(out, msg(x)); return; }
      if (after) after(x);
      render();
    });
  };
  // What a stage handed on: its files, read through the item, so anyone
  // who can see the item can read them, team or not.
  var fileCache = {};
  var loadFile = function (a, name) {
    var key = a.taskId + '/' + name;
    if (fileCache[key]) return Promise.resolve(fileCache[key]);
    return api('GET', '/api/process-items/' + encodeURIComponent(it.id) + '/file?task=' + encodeURIComponent(a.taskId) + '&name=' + encodeURIComponent(name)).then(function (x) {
      if (x && x.ok !== false) fileCache[key] = x;
      return x;
    });
  };
  var saveText = function (name, body) {
    var l = h('a', { href: URL.createObjectURL(new Blob([body], { type: 'text/plain' })), download: name.replace(/^.*\//, '') });
    document.body.appendChild(l); l.click(); l.remove();
  };
  var fileList = function (a) {
    if (!a.files || !a.files.length) return null;
    if (!a.taskId) return h('span', { class: 'faint', text: plural(a.files.length, 'file', 'files') + ': ' + a.files.join(', ') });
    return h('div', { class: 'pi-flist' }, a.files.map(function (name) {
      var view = h('div', { class: 'pi-fview', hidden: true });
      var shown = false;
      var openBtn = h('button', { type: 'button', class: 'pi-fopen', 'aria-expanded': 'false', title: 'Read it here' }, icon('doc', 15), h('span', { text: name }));
      openBtn.onclick = function () {
        shown = !shown; view.hidden = !shown; openBtn.setAttribute('aria-expanded', shown ? 'true' : 'false');
        if (!shown || view.firstChild) return;
        append(view, h('span', { class: 'faint', text: 'Loading…' }));
        loadFile(a, name).then(function (x) { fill(view, x.ok === false ? msg(x) : /\.(md|markdown)$/i.test(name) ? md(x.body) : h('pre', { text: x.body })); });
      };
      var dl = h('button', { type: 'button', class: 'btn small quiet', text: 'Download' });
      dl.onclick = function () { var restore = busy(dl, 'Getting…'); loadFile(a, name).then(function (x) { restore(); if (x.ok === false) { fill(out, msg(x)); return; } saveText(name, x.body); }); };
      return h('div', { class: 'pi-frow' }, h('div', { class: 'pi-fline' }, openBtn, dl), view);
    }));
  };
  var longText = function (t) { t = String(t || ''); return t.split('\n').length > 12 || t.length > 1200; };
  var mdBlock = function (t, big) {
    var long_ = longText(t);
    var box = h('div', { class: (big ? 'pi-lead' : 'pi-sum') + (long_ ? ' clamp' : '') }, md(t));
    return [box, long_ ? h('button', { class: 'linkish pi-showall', text: 'Show all', onclick: function (e) { box.classList.remove('clamp'); e.target.remove(); } }) : null];
  };
  var allFiles = [];
  (it.artifacts || []).forEach(function (a) { if (a.taskId) (a.files || []).forEach(function (f) { allFiles.push([a, f]); }); });
  var downloadAll = function (e) {
    var btn = e.target, restore = busy(btn, 'Downloading…'), n = 0;
    var next = function () {
      if (n >= allFiles.length) { restore(); return; }
      var pair = allFiles[n++];
      loadFile(pair[0], pair[1]).then(function (x) { if (x.ok === false) { restore(); fill(out, msg(x)); return; } saveText(pair[1], x.body); setTimeout(next, 300); });
    };
    next();
  };
  var teamArt = function (a) { var s = stageById(a.stageId); return !!(a.taskId && (!s || s.kind === 'team')); };
  var arts = it.artifacts || [];
  var last = arts[arts.length - 1];
  var prUrl = '';
  arts.forEach(function (a) { var m = /https?:\/\/[^\s)<>]+\/(?:pull|merge_requests)\/\d+/.exec(a.summary || ''); if (m) prUrl = m[0]; });
  var prLabel = prUrl ? 'Open PR #' + prUrl.replace(/.*\//, '') : '';
  var branch = it.branch || (last && last.branch) || '';

  // ---- Header: the process, the item, what it is, and what you can do.
  var src = it.source === 'slack' ? 'via Slack' : it.source === 'trigger' ? 'came in automatically' : it.source === 'schedule' ? 'on its schedule' : '';
  var day = dayLabel(it.createdAt);
  var started = 'started ' + (day === 'Today' ? 'today ' : day === 'Yesterday' ? 'yesterday ' : day + ', ') + clock(it.createdAt);
  var noteOpen = false, sendOpen = false;
  var noteBox = h('div', { class: 'pi-note', hidden: true });
  var noteText = h('textarea', { rows: '2', placeholder: 'A note everyone on this item sees in its journey', 'aria-label': 'Note' });
  var noteSave = h('button', { class: 'btn small go', text: 'Add the note' });
  noteSave.onclick = function () { act('note', { note: noteText.value }, 'Adding…', noteSave); };
  append(noteBox, [noteText, h('div', { class: 'row', style: 'gap:6px' }, noteSave, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: function () { toggleNote(false); } }))]);
  var toggleNote = function (open) { noteOpen = open; noteBox.hidden = !open; if (open) noteText.focus(); };

  var moveRow = null;
  var menuItems = [];
  if (active && it.canSteer && it.startsAt) menuItems.push(['Start now', function () { act('startNow', {}, 'Starting…'); }]);
  if (it.taskId && stage.kind === 'team') menuItems.push(['Open the task', function () { openTask(it.taskId); }]);
  if (active && it.canSteer && stage.kind !== 'people' && !it.blocked) menuItems.push(['Start this stage again', function () { act('retry', {}, 'Starting…'); }]);
  if (active && it.canSteer) {
    var to = h('select', { 'aria-label': 'Move to stage', style: 'width:auto' }, p.stages.map(function (s, i) { return h('option', { value: String(i), text: (i + 1) + '. ' + s.name, selected: i === it.stageIndex }); }));
    var moveBtn = h('button', { class: 'btn small', text: 'Move it' });
    moveBtn.onclick = function () { act('move', { stageIndex: Number(to.value) }, 'Moving…', moveBtn); };
    moveRow = h('div', { class: 'pi-move row', hidden: true }, h('span', { class: 'muted', style: 'font-size:13px', text: 'Move it to' }), to, moveBtn,
      h('button', { class: 'btn small quiet', text: 'Cancel', onclick: function () { moveRow.hidden = true; } }));
    menuItems.push(['Move to another stage…', function () { moveRow.hidden = false; to.focus(); }]);
  }
  if (active && (it.canSteer || it.canDecide)) menuItems.push(['Stop it', function () { if (confirm('Stop "' + it.title + '"? Work in progress is cancelled; what it produced stays.')) act('stop', {}, 'Stopping…'); }, true]);
  var more = moreMenu(menuItems);
  var brief1 = clip(firstLine(it.brief), 220);
  var header = h('header', { class: 'pi-head' },
    h('div', { class: 'pi-top' },
      h('div', { class: 'pi-titles' },
        h('span', { class: 'pi-crumb' },
          h('button', { class: 'linkish', text: p.name, onclick: function () { go('process', { processId: p.id, processItem: null }); } }),
          ' · ' + ['from ' + it.initiator.name + (src ? ' ' + src : ''), started, p.codeIn ? 'code in ' + p.codeIn.name : null].filter(Boolean).join(' · ')),
        h('h1', { class: 'pi-title', text: it.title }),
        brief1 && brief1 !== it.title ? h('span', { class: 'pi-brief', text: brief1 }) : null),
      h('div', { class: 'row', style: 'gap:10px' },
        h('span', { class: 'pi-owner', text: 'Owner · ' + p.owner.name }),
        h('button', { class: 'btn', text: 'Add a note', onclick: function () { toggleNote(!noteOpen); } }),
        more)),
    noteBox, moveRow,
    h('ol', { class: 'pi-track', 'aria-label': 'Stages', style: '--n:' + Math.min(p.stages.length, 6) }, p.stages.map(function (s, i) {
      var ph = phase(i), r = redos(s);
      var said = ph === 'done' ? 'Done' + (spans[s.id] ? ' · ' + dur(spans[s.id]) : '') + (r ? ', ' + plural(r, 'redo', 'redos') : '')
        : ph === 'stuck' ? (it.status === 'stopped' ? 'Stopped here' : 'Stuck')
          : ph === 'need' ? 'Waiting on you'
            : ph === 'now' ? (turn ? 'Waiting on ' + waitsOn : it.startsAt ? 'Starts ' + new Date(it.startsAt).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : it.stageNote || (s.kind === 'people' ? 'Waiting on ' + who(s) : 'Working'))
              : timingText(s) || (i === it.stageIndex + 1 && active ? 'Next' : 'Later');
      return h('li', { class: 'pi-stage ' + ph, 'aria-current': i === it.stageIndex && active ? 'step' : null },
        h('span', { class: 'pi-sname' }, h('span', { class: 'pi-num', 'aria-hidden': 'true' }, ph === 'done' ? icon('tick', 11) : String(i + 1)), h('b', { text: s.name })),
        h('span', { class: 'pi-swho', text: whoLine(s) }),
        h('span', { class: 'pi-sstate', text: said }));
    })));

  // ---- The band: your call, or why it's stuck, or how it ended.
  var band = null;
  var votes = it.votes || [];
  var need = stage.kind === 'people' ? needOf(stage) : 1;
  var left = Math.max(1, need - votes.length);
  var nextStage = p.stages[it.stageIndex + 1];
  if (active && it.canDecide && stage.kind === 'people') {
    var rule = ruleText(stage);
    var sub = [who(stage) + (rule ? ', ' + rule : '') + '.'];
    if (votes.length) sub.push(votes.map(function (v) { return v.by + ' approved at ' + clock(v.at); }).join('; ') + (left === 1 ? ', so yours would settle it.' : '.'));
    sub.push('Waiting ' + dur(now_ - enteredAt) + '.');
    var earlier = p.stages.slice(0, it.stageIndex);
    var pick = backIndex(it.stageIndex);
    var why = h('textarea', { rows: '2', id: 'pi-why', placeholder: 'What needs to change, so the stage it goes back to knows' });
    var sendGo = h('button', { class: 'btn go' });
    var picks = h('div', { class: 'row', role: 'group', 'aria-label': 'Send back to', style: 'gap:6px' });
    var paintPicks = function () {
      fill(picks, earlier.map(function (s, i) {
        return h('button', { type: 'button', class: 'pi-pick', 'aria-pressed': i === pick ? 'true' : 'false', text: s.name, onclick: function () { pick = i; paintPicks(); } });
      }));
      sendGo.textContent = 'Send back to ' + (p.stages[pick] || {}).name;
    };
    paintPicks();
    sendGo.onclick = function () {
      if (!why.value.trim()) { fill(out, msg({ ok: false, error: 'Say what needs to change, so the stage it goes back to knows.' })); why.focus(); return; }
      var wanted = pick;
      act('sendBack', { note: why.value, stageIndex: wanted }, 'Sending back…', sendGo, function (x) {
        var landed = x.item && typeof x.item.stageIndex === 'number' ? x.item.stageIndex : wanted;
        state.procFlash = { id: it.id, text: landed === wanted ? 'Sent back to ' + p.stages[wanted].name + '.' : 'Sent back to ' + (p.stages[landed] || {}).name + ', where this stage sends things back.' };
      });
    };
    var sendBox = h('div', { class: 'pi-send', hidden: true },
      earlier.length > 1 ? [h('span', { class: 'pi-bandsub', text: 'Send it back to' }), picks] : null,
      h('label', { for: 'pi-why', class: 'pi-bandsub', text: 'What needs to change' }), why,
      h('div', { class: 'row', style: 'gap:8px' }, sendGo, h('button', { class: 'btn', text: 'Cancel', onclick: function () { toggleSend(false); } })));
    var sendBtn = h('button', { class: 'btn', text: 'Send back…', 'aria-expanded': 'false' });
    var toggleSend = function (open) { sendOpen = open; sendBox.hidden = !open; sendBtn.setAttribute('aria-expanded', open ? 'true' : 'false'); if (open) why.focus(); };
    sendBtn.onclick = function () { toggleSend(!sendOpen); };
    // A stage that asks for something: its fields, sent with the approve.
    var inputStage = stage.mode === 'input';
    var asks = (stage.fields || []).map(function (f) {
      var el = f.kind === 'choice'
        ? h('select', { 'aria-label': f.label }, h('option', { value: '', text: 'Pick one' }), (f.options || []).map(function (o) { return h('option', { value: o, text: o }); }))
        : f.kind === 'longText' ? h('textarea', { rows: '3', 'aria-label': f.label }) : h('input', { type: 'text', 'aria-label': f.label });
      return { f: f, el: el };
    });
    var askBox = asks.length ? h('div', { class: 'pi-send' }, asks.map(function (a) {
      return [h('span', { class: 'pi-bandsub', text: a.f.label + (a.f.required ? '' : ' (optional)') }), a.el];
    })) : null;
    var approve = h('button', { class: 'btn go', text: inputStage ? 'Submit' : 'Approve' });
    approve.onclick = function () {
      var answers = {};
      asks.forEach(function (a) { if (a.el.value.trim()) answers[a.f.id] = a.el.value.trim(); });
      act('approve', asks.length ? { answers: answers } : {}, inputStage ? 'Submitting…' : 'Approving…', approve);
    };
    band = h('section', { class: 'pi-band need', 'aria-label': 'Your call' },
      h('div', { class: 'pi-bandrow' },
        h('span', { class: 'pi-bandic' }, icon('check', 18)),
        h('div', { class: 'pi-bandtext' }, h('b', { text: 'Your call: ' + stage.name.charAt(0).toLowerCase() + stage.name.slice(1) }), h('span', { class: 'pi-bandsub', text: sub.join(' ') })),
        h('div', { class: 'row', style: 'gap:8px' }, approve, earlier.length ? sendBtn : null,
          prUrl ? h('a', { class: 'btn', href: prUrl, target: '_blank', rel: 'noopener', text: prLabel }) : null)),
      askBox,
      earlier.length ? sendBox : null);
  } else if (turn && it.ownerTurn === 'approval') {
    // A worker that answered with what it would do, and waits for an OK.
    var okNote = h('textarea', { rows: '2', 'aria-label': 'Anything to add or change', placeholder: 'Anything to add, or what to change (needed to send it back)' });
    var okBtn = h('button', { class: 'btn go', text: 'Approve' });
    okBtn.onclick = function () { act('approve', okNote.value.trim() ? { note: okNote.value } : {}, 'Approving…', okBtn, function () { state.procFlash = { id: it.id, text: 'Approved: back to ' + who(stage) + ' to go ahead.' }; }); };
    var changeBtn = h('button', { class: 'btn', text: 'Send back…' });
    changeBtn.onclick = function () {
      if (!okNote.value.trim()) { fill(out, msg({ ok: false, error: 'Say what to change, so it knows.' })); okNote.focus(); return; }
      act('sendBack', { note: okNote.value }, 'Sending back…', changeBtn);
    };
    band = h('section', { class: 'pi-band ' + (it.canDecide ? 'need' : 'wait'), 'aria-label': it.canDecide ? 'Your call' : 'Waiting' },
      h('div', { class: 'pi-bandrow' },
        h('span', { class: 'pi-bandic' }, icon(it.canDecide ? 'check' : 'clock', 18)),
        h('div', { class: 'pi-bandtext' },
          h('b', { text: (it.canDecide ? 'Your call: ' : 'Waiting on ' + waitsOn + ': ') + who(stage) + ' asks for an OK before it goes ahead' }),
          h('span', { class: 'pi-bandsub', text: stage.name + '. Waiting ' + dur(now_ - enteredAt) + '.' })),
        it.canDecide ? h('div', { class: 'row', style: 'gap:8px' }, okBtn, changeBtn) : null),
      it.proposal ? h('div', { class: 'pi-send' }, md(it.proposal)) : null,
      it.canDecide ? h('div', { class: 'pi-send' }, okNote) : null);
  } else if (turn) {
    var primary = stage.kind === 'worker' ? (stage.workerId ? 'Open ' + who(stage) : null) : it.taskId ? (it.ownerTurn === 'pack' ? 'Review the pack' : 'Open the task') : null;
    band = h('section', { class: 'pi-band ' + (it.yourTurn ? 'need' : 'wait'), 'aria-label': it.yourTurn ? 'Your turn' : 'Waiting' },
      h('div', { class: 'pi-bandrow' },
        h('span', { class: 'pi-bandic' }, icon(it.yourTurn ? 'check' : 'clock', 18)),
        h('div', { class: 'pi-bandtext' },
          h('b', { text: it.yourTurn ? 'Your turn: ' + turn[0] : 'Waiting on ' + waitsOn + ': ' + turn[0] }),
          h('span', { class: 'pi-bandsub', text: stage.name + ' · ' + who(stage) + (it.yourTurn ? ' stopped for you' : ' stopped for ' + waitsOn) + '. Waiting ' + dur(now_ - enteredAt) + '.' })),
        h('div', { class: 'row', style: 'gap:8px' },
          primary ? h('button', { class: 'btn' + (it.yourTurn ? ' go' : ''), text: primary, onclick: openStage }) : null,
          prUrl ? h('a', { class: 'btn', href: prUrl, target: '_blank', rel: 'noopener', text: prLabel }) : null)));
  } else if (active && it.blocked) {
    band = h('section', { class: 'pi-band bad', 'aria-label': 'Stuck' },
      h('div', { class: 'pi-bandrow' },
        h('span', { class: 'pi-bandic' }, icon('alert', 18)),
        h('div', { class: 'pi-bandtext' }, h('b', { text: 'Stuck at ' + stage.name }), h('span', { class: 'pi-bandsub', text: it.blocked })),
        h('div', { class: 'row', style: 'gap:8px' },
          it.canSteer && stage.kind !== 'people' ? h('button', { class: 'btn go', text: 'Start it again', onclick: function (e) { act('retry', {}, 'Starting…', e.target); } }) : null,
          it.taskId && stage.kind === 'team' ? h('button', { class: 'btn', text: 'Open the task', onclick: function () { openTask(it.taskId); } }) : null,
          moveRow ? h('button', { class: 'btn', text: 'Move it…', onclick: function () { moveRow.hidden = false; } }) : null)));
  } else if (!active) {
    var stopEv = it.history.filter(function (e) { return e.kind === 'stopped'; }).slice(-1)[0];
    band = h('section', { class: 'pi-band ' + (it.status === 'done' ? 'ok' : 'off') },
      h('div', { class: 'pi-bandrow' },
        h('span', { class: 'pi-bandic' }, icon(it.status === 'done' ? 'tick' : 'x', 18)),
        h('div', { class: 'pi-bandtext' }, h('b', { text: it.status === 'done' ? 'Made it through ' + p.name : 'Stopped at ' + stage.name }),
          h('span', { class: 'pi-bandsub', text: (it.status === 'stopped' && stopEv ? 'Stopped by ' + (isMe(stopEv.by) ? 'you' : stopEv.by) + (stopEv.note ? ': ' + stopEv.note : '') + ' · ' : '') + (it.finishedAt ? stamp(it.finishedAt) + ' · ' : '') + dur((it.finishedAt || it.updatedAt) - it.createdAt) + ' end to end' })),
        prUrl ? h('a', { class: 'btn', href: prUrl, target: '_blank', rel: 'noopener', text: prLabel }) : null));
  }

  // ---- What happens next, in sentences.
  var nextSteps = [];
  if (!active) nextSteps.push(it.status === 'done' ? 'Nothing: it made it through.' : 'Nothing: it was stopped.');
  else {
    if (it.blocked) nextSteps.push('It waits until someone starts ' + stage.name + ' again, moves it or stops it.');
    else if (stage.kind === 'people') {
      if (it.canDecide) nextSteps.push((left === 1 ? 'Your approval settles it' : 'It needs ' + left + ' more approvals, yours included') + (left === 1 ? (nextStage ? ', and it moves to ' + nextStage.name + '.' : ', and it is done.') : '.'));
      else nextSteps.push('Waiting on ' + who(stage) + (need > 1 ? ': ' + left + ' more to approve.' : ' to decide.'));
      if (it.stageIndex > 0) nextSteps.push('Sent back, it returns to ' + p.stages[backIndex(it.stageIndex)].name + ' with what they said.');
    } else if (it.startsAt) nextSteps.push(stage.name + ' starts ' + new Date(it.startsAt).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }) + '.');
    else if (turn) nextSteps.push(stage.name + ' goes on once ' + (it.yourTurn ? 'you ' + turn[0] : waitsOn + ' ' + turn[1]) + '.');
    else nextSteps.push(who(stage) + ' finishes ' + stage.name + (stage.kind === 'team' ? ', and its owner signs off the pack.' : '.'));
    p.stages.slice(it.stageIndex + 1, it.stageIndex + 3).forEach(function (s) {
      var t = timingText(s);
      nextSteps.push(s.name + (s.kind === 'people' ? ': ' + who(s) + ' decide' : ': ' + who(s)) + (t ? ', ' + t : '') + '.');
    });
    if (it.stageIndex + 3 >= p.stages.length) nextSteps.push('Then it is done, and ' + (isMe(it.initiator.name) ? 'you are' : it.initiator.name + ' is') + ' told.');
  }

  // ---- Tabs.
  var journeyRows = [];
  var at_ = null;
  it.history.forEach(function (e, n) {
    var prev = it.history[n - 1];
    var row = { when: stamp(e.at), k: 'done', title: '', detail: e.note || '' };
    if (e.kind === 'submitted') { row.title = 'Put in by ' + (e.by || it.initiator.name); row.k = 'start'; row.detail = src ? 'Came in ' + src + '.' : brief1; }
    else if (e.kind === 'entered') {
      var s = stageById(e.stageId) || {};
      at_ = e.stageId;
      var again = prev && (prev.kind === 'sentBack' || prev.kind === 'moved' || prev.kind === 'retried');
      if (again) return;
      row.title = (s.name || 'A stage') + ' started';
      row.detail = s.kind ? whoLine(s) : '';
    } else if (e.kind === 'finished') {
      row.title = stageName(e.stageId) + ' handed on';
      row.art = arts.filter(function (a) { return a.stageId === e.stageId && Math.abs(a.at - e.at) < 5000; })[0] || null;
    }
    else if (e.kind === 'approved') { row.title = (isMe(e.by) ? 'You' : e.by) + ' approved' + (at_ ? ' ' + stageName(at_) : ''); }
    else if (e.kind === 'sentBack') { row.title = 'Sent back to ' + stageName(e.stageId) + ' by ' + (isMe(e.by) ? 'you' : e.by); row.k = 'redo'; row.tag = 'Redo'; row.detail = e.note ? '“' + e.note + '”' : ''; }
    else if (e.kind === 'retried') { row.title = stageName(at_) + ' started again by ' + e.by; row.k = 'redo'; row.tag = 'Redo'; }
    else if (e.kind === 'moved') { row.title = 'Moved to ' + stageName(e.stageId) + (e.by ? ' by ' + e.by : ''); row.k = 'note'; }
    else if (e.kind === 'blocked') { row.title = 'Stuck at ' + stageName(e.stageId || at_); row.k = 'redo'; }
    else if (e.kind === 'note') { row.title = 'Note from ' + (isMe(e.by) ? 'you' : e.by); row.k = 'note'; }
    else if (e.kind === 'stopped') { row.title = 'Stopped by ' + e.by; row.k = 'redo'; }
    else if (e.kind === 'done') { row.title = 'Made it through ' + p.name; }
    else row.title = e.kind;
    journeyRows.push(row);
  });
  if (active) journeyRows.push({ when: 'now', k: mineNow ? 'need' : it.blocked ? 'redo' : 'now', tag: 'Now', detail: nextSteps[0],
    title: it.blocked ? 'Stuck at ' + stage.name : turn ? (it.yourTurn ? 'Your turn: ' + turn[0] : 'Waiting on ' + waitsOn + ': ' + turn[0]) : it.canDecide ? 'Waiting on you' : stage.name + (it.stageNote ? ': ' + it.stageNote : '') });

  var nHanded = arts.reduce(function (n, a) { return n + 1 + (a.files || []).length; }, 0);
  var stageWho = function (a) { var s = stageById(a.stageId); return s ? who(s) : ''; };

  if (state.procItemFor !== it.id) { state.procItemTab = 'where'; state.procItemFor = it.id; }
  var tab = state.procItemTab || 'where';
  var TABS = [['where', it.status === 'done' ? 'Outcome' : 'Where it stands', 0], ['journey', 'Journey', journeyRows.length], ['files', 'Handed on', nHanded], ['brief', 'The request', 0]];
  var tabs = h('div', { class: 'pi-tabs', role: 'tablist', 'aria-label': 'Item views' }, TABS.map(function (t) {
    return h('button', { type: 'button', role: 'tab', 'aria-selected': tab === t[0] ? 'true' : 'false', onclick: function () { state.procItemTab = t[0]; render(); } },
      t[1], t[2] ? h('span', { class: 'pi-count', text: String(t[2]) }) : null);
  }));

  var body;
  if (tab === 'journey') {
    body = h('ol', { class: 'pi-card pi-journey' }, journeyRows.map(function (/** @type {any} */ j) {
      return h('li', { class: j.k },
        h('span', { class: 'pi-jdot', 'aria-hidden': 'true' }),
        h('div', { class: 'pi-jbody' },
          h('span', { class: 'pi-jhead' }, h('b', { text: j.title }), h('span', { class: 'faint', text: j.when }), j.tag ? h('span', { class: 'pi-tag ' + j.k, text: j.tag }) : null),
          j.detail ? h('span', { class: 'pi-jdetail', text: clip(j.detail, 400) }) : null,
          j.art ? fileList(j.art) : null));
    }));
  } else if (tab === 'files') {
    body = arts.length ? h('div', { class: 'stack', style: 'gap:12px' },
      allFiles.length > 1 ? h('div', { class: 'row' }, h('button', { class: 'btn small', text: 'Download all ' + allFiles.length + ' files', onclick: downloadAll })) : null,
      arts.slice().reverse().map(function (a) {
        return h('section', { class: 'pi-card pi-art' },
          h('div', { class: 'pi-arthead' },
            h('div', { class: 'pi-vname' }, h('b', { text: a.title }), h('span', { class: 'faint', text: [a.stageName, stageWho(a), stamp(a.at)].filter(Boolean).join(' · ') })),
            teamArt(a) ? h('button', { class: 'btn small quiet', text: 'Open the task', onclick: function () { openTask(a.taskId); } }) : null),
          mdBlock(a.summary), fileList(a),
          a.branch ? h('span', { class: 'faint' }, 'Code on ', h('code', { text: a.branch })) : null);
      })) : h('div', { class: 'pi-card muted', text: 'Nothing handed on yet. Each stage’s pack shows here when it finishes.' });
  } else if (tab === 'brief') {
    body = h('div', { class: 'pi-card stack', style: 'gap:8px' },
      h('span', { class: 'label', text: 'The request · from ' + it.initiator.name }),
      h('p', { class: 'pi-req', text: it.brief }),
      it.sourceUrl ? h('a', { href: it.sourceUrl, target: '_blank', rel: 'noopener', text: 'Where it came from' }) : null,
      it.fromItemId ? h('span', { class: 'faint', text: 'Reopened from an earlier item.' }) : null);
  } else {
    var lead = last ? [mdBlock(last.summary, true), fileList(last)]
      : h('div', { class: 'pi-lead' }, h('p', { text: it.blocked || (active ? (stage.kind === 'people' ? 'Nothing handed on yet: ' + who(stage) + ' decide at ' + stage.name + ' on the request itself.' : 'Nothing handed on yet. ' + who(stage) + ' is on ' + stage.name + '.') : 'It ended before any stage handed anything on.') }));
    var chips = [];
    if (prUrl) chips.push(h('a', { class: 'pi-chip', href: prUrl, target: '_blank', rel: 'noopener', text: prLabel.replace(/^Open /, '') }));
    if (branch) chips.push(h('span', { class: 'pi-chip' }, 'Branch ', h('code', { text: branch })));
    if (last && teamArt(last)) chips.push(h('button', { type: 'button', class: 'pi-chip', text: 'Open ' + last.stageName + '’s task', onclick: function () { openTask(last.taskId); } }));
    if (!active && allFiles.length > 1) chips.push(h('button', { type: 'button', class: 'pi-chip', text: 'Download everything · ' + plural(allFiles.length, 'file', 'files'), onclick: downloadAll }));
    var cards = [];
    if (active && stage.kind === 'people') {
      var rows = [];
      var seen = {};
      votes.forEach(function (v) { seen[v.by.toLowerCase()] = 1; rows.push({ name: v.by, note: clock(v.at) + (v.note ? ' · “' + v.note + '”' : ''), st: 'ok', said: 'Approved' }); });
      (stage.approvers || []).forEach(function (a) {
        if (seen[a.name.toLowerCase()]) return;
        var you = isMe(a.name);
        rows.push({ name: a.name, note: you && it.canDecide ? 'Asked in Slack and here' : '', st: votes.length >= need ? 'off' : 'need', said: votes.length >= need ? 'Not needed' : 'Waiting' });
      });
      (stage.approverGroups || []).forEach(function (g) { rows.push({ name: 'Anyone in ' + g.name, note: '', st: 'need', said: 'Waiting', group: true }); });
      cards.push(h('div', { class: 'pi-card pi-mini' },
        h('span', { class: 'label pi-need', text: need > 1 ? 'The vote · ' + votes.length + ' of ' + need + ' needed' : 'The decision · ' + (ruleText(stage) || 'theirs') }),
        rows.map(function (r) {
          return h('div', { class: 'pi-voter' }, r.group ? h('span', { class: 'pi-badge P', text: 'G', 'aria-hidden': 'true' }) : avatar('', r.name, 's'),
            h('span', { class: 'pi-vname' }, h('span', { text: isMe(r.name) ? 'You' : r.name }), r.note ? h('span', { class: 'faint', text: r.note }) : null),
            h('span', { class: 'pi-tag ' + r.st, text: r.said }));
        })));
    } else if (active) {
      cards.push(h('div', { class: 'pi-card pi-mini' },
        h('span', { class: 'label', text: 'Now · ' + stage.name }),
        h('span', { text: turn ? 'Waiting on ' + (it.yourTurn ? 'you' : waitsOn) + ' to ' + turn[0] + '.' : it.startsAt ? it.stageNote || 'Waiting to start.' : who(stage) + (stage.kind === 'people' ? ' decide' : !it.stageNote || it.stageNote === 'Working' ? ' is on it' : ': ' + it.stageNote) + '.' }),
        h('span', { class: 'faint', text: 'At this stage ' + dur(now_ - enteredAt) + (redos(stage) ? ' · ' + plural(redos(stage), 'redo', 'redos') : '') }),
        it.taskId && stage.kind === 'team' ? h('button', { class: 'btn small', style: 'align-self:flex-start', text: 'Open the task', onclick: function () { openTask(it.taskId); } }) : null));
    }
    cards.push(h('div', { class: 'pi-card pi-mini' }, h('span', { class: 'label', text: 'Handed on so far' }),
      arts.length ? arts.map(function (a) { return h('div', { class: 'pi-handed' }, h('b', { text: a.stageName }), h('span', { class: 'muted', text: clip(firstLine(a.summary), 160) })); })
        : h('span', { class: 'muted', text: 'Nothing yet.' })));
    cards.push(h('div', { class: 'pi-card pi-mini' }, h('span', { class: 'label pi-go', text: 'What happens next' }),
      nextSteps.map(function (x) { return h('div', { class: 'pi-nextrow' }, h('span', { class: 'pi-ndot', 'aria-hidden': 'true' }), h('span', { text: x })); })));
    var standLabel = it.status === 'done' ? 'The outcome' : it.status === 'stopped' ? 'Where it stopped' : 'Where it stands';
    var stand = h('div', { class: 'pi-card pi-stand' },
      h('span', { class: 'label', text: standLabel + (last ? ' · from ' + last.stageName : '') }),
      lead,
      chips.length ? h('div', { class: 'row', style: 'gap:8px' }, chips) : null);
    // Finished: the outcome, then a line per earlier stage that opens to what it handed on.
    body = active ? h('div', { class: 'stack', style: 'gap:14px' }, stand, h('div', { class: 'pi-cards' }, cards))
      : h('div', { class: 'stack', style: 'gap:14px' }, stand,
        arts.length > 1 ? h('div', { class: 'pi-card pi-earlier' },
          h('span', { class: 'label', text: 'Along the way' }),
          arts.slice(0, -1).map(function (a) {
            var n = (a.files || []).length;
            return h('details', { class: 'pi-step' },
              h('summary', null, h('b', { text: a.stageName }), h('span', { class: 'faint', text: [stageWho(a), n ? plural(n, 'file', 'files') : null, stamp(a.at)].filter(Boolean).join(' · ') })),
              h('div', { class: 'pi-stepbody' }, a.title !== a.stageName ? h('b', { text: a.title }) : null, mdBlock(a.summary), fileList(a),
                teamArt(a) ? h('button', { class: 'btn small quiet', style: 'align-self:flex-start', text: 'Open the task', onclick: function () { openTask(a.taskId); } }) : null));
          })) : null);
  }

  // ---- Beside it: who does each stage, and where the time went.
  var crew = h('div', { class: 'pi-card pi-side' }, h('span', { class: 'label', text: 'Who does what' }), p.stages.map(function (s, i) {
    var ph = phase(i), t = spans[s.id];
    var took = ph === 'done' ? (t ? dur(t) : 'done') : ph === 'next' ? (i === it.stageIndex + 1 && active ? 'next' : '') : t ? dur(t) + (active ? ' so far' : '') : '';
    return h('div', { class: 'pi-crew' + (i === it.stageIndex && active ? ' on' : '') },
      h('span', { class: 'pi-badge ' + KIND_LETTER[s.kind], text: KIND_LETTER[s.kind], title: KIND_WORD[s.kind] }),
      h('span', { class: 'pi-vname' }, h('span', { class: 'pi-cstage', text: s.name }), h('span', { class: 'faint', text: whoLine(s) })),
      h('span', { class: 'pi-took', text: took }));
  }));
  var total = Math.max(0, (it.finishedAt || (active ? now_ : it.updatedAt)) - it.createdAt);
  var timed = p.stages.filter(function (s) { return spans[s.id] > 0; });
  var timeCard = h('div', { class: 'pi-card pi-side' }, h('span', { class: 'label', text: 'Time so far' }),
    timed.length ? h('div', { class: 'pi-bar', role: 'img', 'aria-label': 'Time in each stage' }, timed.map(function (s) {
      return h('span', { class: KIND_LETTER[s.kind], style: 'flex:' + Math.max(1, Math.round(spans[s.id] / 60000)), title: s.name + ' · ' + dur(spans[s.id]) });
    })) : null,
    h('span', { class: 'faint', text: [dur(total) + ' in all'].concat(timed.map(function (s) {
      var r = redos(s);
      return s.name + ' ' + dur(spans[s.id]) + (active && s.id === stage.id ? ' so far' : '') + (r ? ', including ' + (r === 1 ? 'one redo' : r + ' redos') : '');
    })).join(' · ') }));

  var page = h('div', { class: 'pi-page' }, header, out, band,
    h('div', { class: 'pi-cols' },
      h('div', { class: 'pi-main' }, tabs, body),
      h('aside', { class: 'pi-aside', 'aria-label': 'Who does each stage' }, crew, timeCard)));

  // Keep it current while it's open, unless you're in the middle of something.
  var editing = function () {
    var el = document.activeElement;
    if (el && page.contains(el) && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.tagName === 'INPUT')) return true;
    if (noteOpen || (moveRow && !moveRow.hidden) || sendOpen) return true;
    return !!page.querySelector('.pi-menu:not([hidden])');
  };
  var painted = Date.now();
  var tick = function () {
    setTimeout(function () {
      if (!page.isConnected || !active) return;
      if (editing()) { tick(); return; }
      api('GET', '/api/processes/' + encodeURIComponent(p.id)).then(function (r) {
        if (!page.isConnected) return;
        var fresh = r && r.ok !== false ? (r.items || []).filter(function (x) { return x.id === it.id; })[0] : null;
        if (!fresh || editing() || (fresh.updatedAt === it.updatedAt && Date.now() - painted < 60000)) { tick(); return; }
        page.replaceWith(itemPage(r.process, fresh, procWho(r)));
      }, function () { tick(); });
    }, 10000);
  };
  tick();
  return page;
}

/// A stage's timing in words: "2 weeks after the stage before · weekly, 4 times".
function timingText(s) {
  var span = function (d) { return d % 7 === 0 ? plural(d / 7, 'week', 'weeks') : plural(d, 'day', 'days'); };
  var parts = [];
  if (s.delayDays) parts.push(span(s.delayDays) + ' after the stage before');
  if (s.repeat) parts.push((s.repeat.everyDays === 7 ? 'weekly' : 'every ' + span(s.repeat.everyDays)) + ', ' + s.repeat.times + ' times');
  return parts.join(' · ');
}

/// Who the org knows: its people and its groups, fetched once a page.
var directoryCache = null;
function directory() {
  if (!directoryCache) directoryCache = api('GET', '/api/directory').then(function (x) { return x && x.ok !== false ? x : { people: [], groups: [] }; }, function () { return { people: [], groups: [] }; });
  return directoryCache;
}

/// A dropdown of people (and groups, when onGroup is given) that opens on
/// click and narrows as you type: groups first, then the people the org
/// knows, then anyone else in Slack. Calls pick with { name, slackUserId }
/// and onGroup with { id, name }.
function personPicker(label, pick, opts) {
  opts = opts || {};
  var q = h('input', { type: 'text', placeholder: opts.onGroup ? 'Pick a person or a group' : 'Pick a person', 'aria-label': label, autocomplete: 'off', role: 'combobox', 'aria-expanded': 'false' });
  var list = h('div', { class: 'pp-list', role: 'listbox' });
  var box = h('div', { class: 'pp' }, q, list);
  var timer = null, seq = 0;
  var close = function () { list.textContent = ''; q.setAttribute('aria-expanded', 'false'); };
  var choose = function (fn, v) { close(); q.value = ''; fn(v); };
  var option = function (main, sub, fn) { return h('button', { type: 'button', role: 'option', class: 'pp-opt', onmousedown: function (e) { e.preventDefault(); }, onclick: fn }, main, sub ? h('span', { class: 'pp-sub', text: sub }) : null); };
  var draw = function () {
    var term = q.value.trim().toLowerCase();
    var mine = ++seq;
    directory().then(function (d) {
      if (mine !== seq) return;
      var has = function (n) { return !term || n.toLowerCase().indexOf(term) >= 0; };
      var groups = opts.onGroup ? d.groups.filter(function (g) { return has(g.name); }) : [];
      // Someone known only by name has no Slack id to pick them by.
      var people = d.people.filter(function (p) { return p.slackUserId && (has(p.name) || (p.handle && has(p.handle))); }).slice(0, 8);
      var items = [];
      if (groups.length) items.push(h('div', { class: 'pp-head', text: 'Groups' }));
      groups.forEach(function (g) {
        items.push(option(h('span', { class: 'pp-main' }, h('span', { class: 'pp-gi', 'aria-hidden': 'true' }, icon('team', 14)), h('span', { class: 'pp-text' }, h('b', { text: g.name }),
          h('span', { class: 'pp-sub', text: plural(g.members.length, 'person', 'people') + ' · ' + g.members.slice(0, 4).map(function (m) { return m.name; }).join(', ') + (g.members.length > 4 ? '…' : '') }))), null,
          function () { choose(opts.onGroup, { id: g.id, name: g.name }); }));
      });
      if (people.length) items.push(h('div', { class: 'pp-head', text: 'People' }));
      people.forEach(function (p) { items.push(option(h('span', { class: 'pp-main' }, avatar(p.slackUserId, p.name, 's'), h('span', { class: 'pp-text' }, h('b', { text: p.name }), p.handle && p.handle !== p.name ? h('span', { class: 'pp-sub', text: '@' + p.handle }) : null)), null, function () { choose(pick, p); })); });
      var shown = function (extra) {
        var all = items.concat(extra);
        if (term.length >= 2) all.push(option(h('span', { class: 'pp-main' }, h('span', { class: 'pp-text' }, h('b', { text: 'Use “' + q.value.trim() + '”' }), h('span', { class: 'pp-sub', text: 'Not in Slack, so no DMs' }))), null, function () { choose(pick, { name: q.value.trim() }); }));
        if (!all.length) all.push(h('div', { class: 'pp-head', text: 'Type a name to search Slack' }));
        fill(list, all);
        q.setAttribute('aria-expanded', 'true');
      };
      shown([]);
      // Anyone else in the workspace, once there's something to search for.
      if (term.length < 2) return;
      clearTimeout(timer);
      timer = setTimeout(function () {
        api('GET', '/api/slack-people?q=' + encodeURIComponent(term)).then(function (x) {
          if (mine !== seq) return;
          var known = {};
          d.people.forEach(function (p) { known[p.slackUserId] = true; });
          var more = ((x && x.people) || []).filter(function (p) { return !known[p.id]; });
          if (!more.length) return;
          shown([h('div', { class: 'pp-head', text: 'Others in Slack' })].concat(more.map(function (p) {
            return option(h('span', { class: 'pp-main' }, avatar(p.id, p.name, 's'), h('span', { class: 'pp-text' }, h('b', { text: p.name }), h('span', { class: 'pp-sub', text: '@' + p.handle }))), null, function () { choose(pick, { name: p.name, slackUserId: p.id }); });
          })));
        });
      }, 200);
    });
  };
  // quiet: open on a click or typing, not on focus alone.
  if (opts.quiet) q.onclick = draw; else q.onfocus = draw;
  q.oninput = draw;
  q.onblur = function () { setTimeout(close, 150); };
  q.onkeydown = function (e) {
    if (e.key === 'Escape') { close(); q.blur(); }
    if (e.key === 'ArrowDown') { var first = list.querySelector('.pp-opt'); if (first) { e.preventDefault(); first.focus(); } }
  };
  list.onkeydown = function (e) {
    var opts_ = [].slice.call(list.querySelectorAll('.pp-opt'));
    var at = opts_.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' && at < opts_.length - 1) { e.preventDefault(); opts_[at + 1].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); if (at > 0) opts_[at - 1].focus(); else q.focus(); }
    if (e.key === 'Escape') { close(); q.focus(); }
  };
  return box;
}

/// Words that say what something is about, for matching a stage to who
/// could do it: lower case, four letters or more, minus the filler.
var MATCH_NOISE = { with: 1, that: 1, this: 1, from: 1, what: 1, when: 1, them: 1, they: 1, each: 1, into: 1, your: 1, their: 1, have: 1, will: 1, more: 1, says: 1, writer: 1, analyst: 1, reviewer: 1, manager: 1, lead: 1, specialist: 1, engineer: 1, builder: 1, turns: 1, makes: 1, write: 1, writes: 1, stage: 1, team: 1, work: 1, needs: 1, needed: 1, about: 1, should: 1 };
function matchWords(text) {
  var out = {};
  String(text || '').toLowerCase().split(/[^a-z0-9/]+/).forEach(function (w) {
    if (w.length < 4 || MATCH_NOISE[w]) return;
    out[w.replace(/(ing|ers|er|es|s)$/, '')] = w;
  });
  return out;
}

/// Pick who does a stage: each option says what it does, the best fits for
/// this stage come first with the words they share, and a box narrows it.
/// items: { id, name, about, text }; current: an id; onPick(id).
/// roleHint: who does the stage, as the picture it was drafted from
/// says, shown while nobody is picked.
function doerPicker(label, items, current, stageText, onPick, roleHint) {
  var want = matchWords(stageText);
  var ranked = items.map(function (it) {
    var have = matchWords(it.text);
    var hits = Object.keys(want).filter(function (k) { return have[k]; }).map(function (k) { return want[k]; });
    return { it: it, hits: hits };
  });
  var good = ranked.filter(function (r) { return r.hits.length >= 2; }).sort(function (a, b) { return b.hits.length - a.hits.length; }).slice(0, 3);
  var chosen = items.filter(function (x) { return x.id === current; })[0];
  var wrap = h('div', { class: 'dp' });
  var panel = null;
  var place = null;
  var close = function () {
    if (!panel) return;
    panel.remove(); panel = null; btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', outside);
    if (place) { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); place = null; }
  };
  var outside = function (e) { if (!wrap.contains(e.target)) close(); };
  var face = function (it) { return avatar(it.id, it.name, 'm'); };
  var btn = h('button', { type: 'button', class: 'dp-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': label },
    chosen ? face(chosen) : h('span', { class: 'dp-none', 'aria-hidden': 'true' }, icon('plus', 16)),
    h('span', { class: 'dp-text' }, h('b', { text: chosen ? chosen.name : label }), h('span', { class: 'dp-about', text: chosen ? chosen.about || '' : (roleHint ? 'The picture says: ' + roleHint + '. ' : '') + (good.length ? plural(good.length, 'good match', 'good matches') + ' for this stage' : 'See what each one does') })),
    h('span', { class: 'dp-chev', 'aria-hidden': 'true' }, icon('back', 14)));
  var open = function () {
    if (panel) { close(); return; }
    var q = h('input', { type: 'text', placeholder: 'Search by name or what it does', 'aria-label': 'Search', autocomplete: 'off' });
    var list = h('div', { class: 'dp-list', role: 'listbox' });
    var option = function (r, why) {
      return h('button', { type: 'button', role: 'option', class: 'dp-opt' + (r.it.id === current ? ' on' : ''), 'aria-selected': r.it.id === current ? 'true' : 'false', onclick: function () { close(); onPick(r.it.id); } },
        face(r.it),
        h('span', { class: 'dp-text' }, h('b', { text: r.it.name }), r.it.about ? h('span', { class: 'dp-about', text: r.it.about }) : null,
          why && r.hits.length ? h('span', { class: 'dp-why' }, icon('tick', 11), 'Fits: ' + r.hits.slice(0, 4).join(', ')) : null),
        r.it.id === current ? h('span', { class: 'dp-on', 'aria-hidden': 'true' }, icon('tick', 14)) : null);
    };
    var drawList = function () {
      var term = q.value.trim().toLowerCase();
      var has = function (r) { return !term || (r.it.name + ' ' + (r.it.text || '')).toLowerCase().indexOf(term) >= 0; };
      var out = [];
      var top = term ? [] : good;
      if (top.length) out.push(h('div', { class: 'pp-head', text: 'Good matches for this stage' }), top.map(function (r) { return option(r, true); }));
      var rest = ranked.filter(function (r) { return has(r) && top.indexOf(r) < 0; }).sort(function (a, b) { return a.it.name.localeCompare(b.it.name); });
      if (rest.length) out.push(h('div', { class: 'pp-head', text: top.length ? 'Everyone else' : 'All' }), rest.map(function (r) { return option(r, !!term); }));
      if (!out.length) out.push(h('p', { class: 'faint', style: 'margin:10px', text: 'Nothing matches “' + q.value.trim() + '”.' }));
      fill(list, out);
    };
    q.oninput = drawList;
    q.onkeydown = function (e) { if (e.key === 'Escape') { close(); btn.focus(); } if (e.key === 'ArrowDown') { var f = list.querySelector('.dp-opt'); if (f) { e.preventDefault(); f.focus(); } } };
    list.onkeydown = function (e) {
      var all = [].slice.call(list.querySelectorAll('.dp-opt')), at = all.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' && at < all.length - 1) { e.preventDefault(); all[at + 1].focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); if (at > 0) all[at - 1].focus(); else q.focus(); }
      if (e.key === 'Escape') { close(); btn.focus(); }
    };
    drawList();
    panel = h('div', { class: 'dp-panel' }, h('div', { class: 'dp-search' }, icon('search', 14), q), list);
    wrap.appendChild(panel);
    // Placed against the window, not the card it sits in: a card that
    // clips its overflow cut the list off. Below the button when there's
    // room, else above it, as tall as the room allows; it follows the
    // button as the page scrolls.
    place = function () {
      if (!panel) return;
      var r = btn.getBoundingClientRect();
      var below = window.innerHeight - r.bottom - 16, above = r.top - 16;
      var up = below < 280 && above > below;
      var width = Math.min(Math.max(r.width, 460), window.innerWidth - 40);
      panel.style.setProperty('position', 'fixed');
      panel.style.setProperty('left', Math.max(20, Math.min(r.left, window.innerWidth - width - 20)) + 'px');
      panel.style.setProperty('width', width + 'px');
      panel.style.setProperty('top', up ? 'auto' : (r.bottom + 6) + 'px');
      panel.style.setProperty('bottom', up ? (window.innerHeight - r.top + 6) + 'px' : 'auto');
      panel.style.setProperty('z-index', '60');
      list.style.setProperty('max-height', Math.max(160, Math.min(380, (up ? above : below) - 56)) + 'px');
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', outside);
    setTimeout(function () { q.focus(); }, 0);
  };
  btn.onclick = open;
  append(wrap, btn);
  return wrap;
}

/// Who can see and start a process, in a few words.
function accessText(a) {
  if (!a || a.who === 'everyone') return 'Open to everyone';
  if (a.who === 'private') return 'Private';
  var names = (a.groups || []).map(function (g) { return g.name; }).concat((a.people || []).map(function (x) { return x.name; }));
  return 'Open to ' + (names.length > 3 ? names.slice(0, 2).join(', ') + ' and ' + (names.length - 2) + ' others' : names.join(', '));
}

function groupChip(g, remove) {
  return h('span', { class: 'pp-chip group' }, h('span', { class: 'pp-gi', 'aria-hidden': 'true' }, icon('team', 12)), g.name, remove ? h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove ' + g.name, onclick: remove }, icon('x', 12)) : null);
}

function personChip(p, remove) {
  return h('span', { class: 'pp-chip' }, avatar(p.slackUserId || p.name, p.name, 's'), p.name, remove ? h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove ' + p.name, onclick: remove }, icon('x', 12)) : null);
}

/// The editor: the process as a map you can see (where work comes in,
/// each stage, done), and below it the one stage you picked. The map
/// wraps rather than scrolling sideways.
/// The process library: how SaaS teams commonly run work across teams, to
/// start from. A card per process by category; one opened says when to use
/// it, why each stage is there, and which of your teams fits each stage.
function viewProcLibrary() {
  if (state.libId) return viewLibraryProcess();
  return api('GET', '/api/process-library').then(function (r) {
    if (r.ok === false) return [msg(r)];
    var cats = [];
    r.library.forEach(function (p) { if (cats.indexOf(p.category) < 0) cats.push(p.category); });
    return [
      head('Process library', 'Ways SaaS teams commonly run work that crosses teams. Each one says when to use it and why each stage is there, and suggests which of your teams fits each stage.',
        h('button', { class: 'btn', onclick: fromImageDialog }, icon('image', 16), 'From an image'), 'Processes'),
      h('div', { class: 'stack', style: 'gap:26px' }, cats.map(function (c) {
        return h('section', { class: 'stack', style: 'gap:10px', 'aria-label': c },
          h('h2', { class: 'section-title', text: c }),
          h('div', { class: 'tmgrid' }, r.library.filter(function (p) { return p.category === c; }).map(function (p) {
            var open_ = function () { go('proclib', { libId: p.id }); };
            return openCard('tmcard prc', 'Look closer at ' + p.name, open_,
              h('div', { style: 'min-width:0' }, h('span', { class: 'tmname', text: p.name }), h('p', { class: 'tmpurpose', text: p.summary })),
              h('ol', { class: 'prc-strip', 'aria-label': 'Stages' }, p.stages.map(function (s) {
                return h('li', { class: s.kind }, h('span', { class: 'prc-ic', 'aria-hidden': 'true' }, icon(s.kind === 'people' ? 'person' : 'team', 13)), h('span', { class: 'prc-sn', text: s.name }));
              })),
              h('div', { class: 'tmfoot' },
                h('button', { class: 'btn small go', text: 'Use this', onclick: function (e) { e.stopPropagation(); go('processedit', { processId: null, processFrom: p.id }); } })));
          })));
      }))
    ];
  });
}

function viewLibraryProcess() {
  return api('GET', '/api/process-library/' + encodeURIComponent(state.libId)).then(function (r) {
    if (r.ok === false) return [msg(r)];
    var p = r.process, fits = {};
    (r.fits || []).forEach(function (f) { fits[f.key] = f; });
    var use = h('button', { class: 'btn go', text: 'Use this process', onclick: function () { go('processedit', { processId: null, processFrom: p.id }); } });
    var stages = h('ol', { class: 'lib-stages' }, p.stages.map(function (s, i) {
      var f = fits[s.key] || {};
      var suggest = s.kind === 'people'
        ? h('div', { class: 'lib-fit' }, icon('person', 14), h('span', null, 'Usually decided by ', h('b', { text: s.who })))
        : f.team
          ? h('div', { class: 'lib-fit ok' }, icon('team', 14), h('span', null, h('b', { text: f.team.name }), ' fits. Led by your ', s.who.toLowerCase(), '.'))
          : h('div', { class: 'lib-fit gap' }, icon('team', 14),
            h('span', { style: 'flex:1;min-width:0' }, 'No team of yours fits yet. It needs: ', (s.crew || []).join(', '), '.'),
            h('button', { class: 'btn small', text: 'Make this team', onclick: function () { go('newteam', { teamRunId: null, newTeamPrefill: { name: s.name, purpose: s.ask } }); } }));
      return h('li', { class: 'lib-stage ' + s.kind },
        h('span', { class: 'pm-num big ' + s.kind, text: String(i + 1) }),
        h('div', { class: 'stack', style: 'gap:6px;min-width:0;flex:1' },
          h('div', { class: 'row', style: 'gap:8px' }, h('b', { style: 'font-size:15px', text: s.name }), h('span', { class: 'pm-kind ' + s.kind, text: s.kind === 'team' ? 'Team' : 'Decision' })),
          h('p', { style: 'margin:0', text: s.ask }),
          h('p', { class: 'muted', style: 'margin:0;font-size:13px' }, h('i', { text: 'Why: ' }), s.why),
          timingText(s) ? h('span', { class: 'pm-time' }, icon('clock', 12), timingText(s)) : null,
          suggest));
    }));
    return [
      h('header', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          (setChrome([['Processes', function () { go('processes'); }], ['Library', function () { go('proclib', { libId: null }); }], [p.category]]), null),
          h('h1', { class: 'page-title', text: p.name }),
          h('p', { class: 'page-sub', text: p.summary })),
        use),
      h('div', { class: 'pm-body' },
        h('div', { class: 'stack', style: 'gap:14px;flex:999 1 560px;min-width:0' }, stages),
        h('aside', { class: 'pm-side' },
          h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'label', text: 'When to use it' }), h('p', { style: 'margin:0;font-size:13.5px', text: p.about })),
          h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'label', text: 'What goes in' }), h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: p.intake })),
          h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'label', text: 'What comes out' }), h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: p.outcome }))))
    ];
  });
}

function viewProcessEdit() {
  directoryCache = null;
  var editing = !!state.processId;
  if (state.processTemplate) { state.processFrom = 'idea-to-launch'; state.processTemplate = false; }
  var from = editing ? null : state.processFrom;
  state.processFrom = null;
  // A draft read from a picture (fromImageDialog), unsaved: the editor
  // opens with it once.
  var fromPicture = editing ? null : state.processDraft;
  state.processDraft = null;
  // A process read from YAML (processYamlDialog), unsaved: the editor opens
  // with it once, over the process it replaces if there is one.
  var imported = state.processImport;
  state.processImport = null;
  return Promise.all([editing ? api('GET', '/api/processes/' + encodeURIComponent(state.processId)) : Promise.resolve(null), api('GET', '/api/teams'),
    api('GET', '/api/process-library').catch(function () { return {}; }), from ? api('GET', '/api/process-library/' + encodeURIComponent(from)) : Promise.resolve(null),
    api('GET', '/api/workers').catch(function () { return []; }), api('GET', '/api/repos').catch(function () { return { ok: false }; })]).then(function (r) {
    if (r[0] && r[0].ok === false) return [msg(r[0])];
    var places = r[5] && r[5].ok !== false ? r[5] : { repos: [], workspaces: [] };
    var teams = Array.isArray(r[1]) ? r[1] : [];
    var library = r[2] && r[2].library ? r[2].library : [];
    var picked = r[3] && r[3].ok !== false ? r[3] : null;
    var workers = (Array.isArray(r[4]) ? r[4] : []).filter(function (w) { return w.enabled; });
    var teamName = {}, workerName = {};
    teams.forEach(function (t) { teamName[t.id] = t.name; });
    workers.forEach(function (w) { workerName[w.id] = w.name; });
    var p = r[0] ? r[0].process : null;
    var me = state.me || { name: 'You' };
    var model;
    /// Who does each stage in the picture, by stage id, when none of
    /// yours clearly fit: shown in its doer picker.
    var roleHint = {};
    if (p) model = JSON.parse(JSON.stringify({ name: p.name, shortName: p.shortNameAuto ? '' : p.shortName || '', purpose: p.purpose || '', about: p.about, templateId: p.templateId, owner: p.owner, stages: p.stages }));
    if (p) model.codeIn = p.codeIn ? p.codeIn.name : '';
    // Made before processes had an audience: open to everyone, as it was.
    if (p) model.access = p.access ? JSON.parse(JSON.stringify(p.access)) : { who: 'everyone' };
    else if (picked) {
      var fit = {};
      (picked.fits || []).forEach(function (f) { fit[f.key] = f; });
      model = { name: picked.process.name, purpose: picked.process.summary, about: picked.process.about, templateId: picked.process.id, owner: { name: me.name, slackUserId: me.slackUserId },
        stages: picked.process.stages.map(function (s) {
          var st = { id: s.key, name: s.name, kind: s.kind, ask: s.ask, why: s.why };
          if (s.delayDays) st.delayDays = s.delayDays;
          if (s.repeat) st.repeat = s.repeat;
          if (s.kind === 'people') st.approvers = [];
          else if (fit[s.key] && fit[s.key].team) st.teamId = fit[s.key].team.id;
          return st;
        }) };
    } else if (fromPicture) {
      model = { name: fromPicture.draft.name || '', purpose: fromPicture.draft.about || '', owner: { name: me.name, slackUserId: me.slackUserId },
        stages: (fromPicture.draft.stages || []).map(function (s) {
          var st = JSON.parse(JSON.stringify(s));
          if (st.suggestedRole) roleHint[st.id] = st.suggestedRole;
          delete st.suggestedRole;
          if (st.kind === 'people' && !st.approvers) st.approvers = [];
          return st;
        }) };
    } else model = { name: '', purpose: '', owner: { name: me.name, slackUserId: me.slackUserId }, stages: [] };
    if (imported) {
      var d = imported.draft;
      // What the file leaves out stays as it was.
      model = Object.assign(model, { name: d.name, stages: d.stages, shortName: d.shortName || model.shortName || '', purpose: d.purpose || model.purpose || '', about: d.about || model.about },
        d.owner ? { owner: d.owner } : {}, d.access ? { access: d.access } : {}, d.codeIn !== undefined ? { codeIn: d.codeIn || '' } : {});
    }
    // A new process is its owner's alone until they open it up.
    if (!model.access) model.access = { who: 'private' };
    // What the library says each stage needs: the crew for a team, who decides.
    var tmpl = library.filter(function (x) { return x.id === model.templateId; })[0];
    var hints = {};
    if (tmpl) tmpl.stages.forEach(function (s) { hints[s.key] = s; });
    var sel = 0;
    var seq = model.stages.length;
    var KIND = { team: 'Team', worker: 'Worker', people: 'Decision' };
    var ready = function (s) { return s.kind === 'team' ? !!teamName[s.teamId] : s.kind === 'worker' ? !!workerName[s.workerId] : (s.approvers || []).length + (s.approverGroups || []).length > 0; };
    var doer = function (s) {
      if (s.kind === 'team') return teamName[s.teamId] || 'Pick a team';
      if (s.kind === 'worker') return workerName[s.workerId] || 'Pick a worker';
      var names = (s.approverGroups || []).map(function (g) { return g.name; }).concat((s.approvers || []).map(function (a) { return a.name; }));
      return names.length ? names.join(', ') : 'Who decides?';
    };
    var backTo = function (i) {
      var s = model.stages[i];
      if (s.sendBackTo) { var hit = model.stages.filter(function (x) { return x.id === s.sendBackTo; })[0]; if (hit) return hit.name || 'an unnamed stage'; }
      for (var j = i - 1; j >= 0; j--) if (model.stages[j].kind !== 'people') return model.stages[j].name || 'the stage before';
      return 'the start';
    };

    var name = h('input', { type: 'text', class: 'pm-title', value: model.name, maxlength: '120', placeholder: 'Name the process', 'aria-label': 'Name', oninput: function () { model.name = name.value; short.redraw(); } });
    var short = shortNameField(model.shortName, function () { return model.name; }, '/idea', function (v) { model.shortName = v; });
    var purpose = h('input', { type: 'text', class: 'pm-purpose', value: model.purpose, maxlength: '300', placeholder: 'What it takes in and what comes out', 'aria-label': 'What it is for', oninput: function () { model.purpose = purpose.value; } });
    // A person shown as a chip, with Change to pick someone else.
    var personSlot = function (label, get, set, fallback) {
      var slot = h('div', { class: 'pm-person' });
      var changing = false;
      var draw_ = function () {
        var who = get();
        fill(slot, changing
          ? [personPicker(label, function (x) { changing = false; set(x); draw_(); }), h('button', { type: 'button', class: 'linkish', text: 'Cancel', onclick: function () { changing = false; draw_(); } })]
          : [who ? personChip(who) : h('span', { class: 'muted', text: fallback }), h('button', { type: 'button', class: 'linkish', text: 'Change', onclick: function () { changing = true; draw_(); var q = slot.querySelector('input'); if (q) q.focus(); } }),
            who && fallback ? h('button', { type: 'button', class: 'linkish', text: 'Reset', onclick: function () { set(null); draw_(); } }) : null]);
      };
      draw_();
      return slot;
    };

    // Where its code lives: every team stage works there, each on the branch
    // the one before left. Library processes that change code ask for it.
    var codeRow = function () {
      var any = places.repos.length || places.workspaces.length;
      if (!any) return tmpl && tmpl.changesCode ? h('span', { class: 'faint', style: 'font-size:12.5px', text: 'This process changes code. Connect a repo under Setup → Repos so its stages share one branch.' }) : null;
      var sel = h('select', { 'aria-label': 'Code lives in', style: 'width:auto;max-width:280px', onchange: function () { model.codeIn = sel.value; } },
        h('option', { value: '', text: 'Each stage in its own place' }),
        (places.workspaces || []).map(function (w) { return h('option', { value: w.name, text: 'Workspace: ' + w.name, selected: model.codeIn === w.name }); }),
        places.repos.map(function (x) { return h('option', { value: x.name, text: 'Repo: ' + x.name, selected: model.codeIn === x.name }); }));
      return h('div', { class: 'pm-owner', title: 'Every team stage works here, starting from the branch the stage before it left, so a build, its tests and its release are one change.' },
        h('span', { class: 'faint', text: 'Code lives in' }), sel,
        tmpl && tmpl.changesCode && !model.codeIn ? h('span', { class: 'badge waiting', text: 'Pick one' }) : null);
    };
    if (model.codeIn === undefined) model.codeIn = '';
    var mapEl = h('div', { class: 'pm-map', role: 'list', 'aria-label': 'Stages in order' });
    var inspector = h('section', { class: 'pm-stage', 'aria-label': 'The stage you picked' });
    var readiness = h('section', { class: 'pm-side' });
    var footNote = h('span', { class: 'faint pm-footnote' });
    var draw = function () { drawMap(); drawStage(); drawReady(); };

    var addStage = function (k) {
      seq += 1;
      model.stages.push({ id: 's' + seq + '-' + Date.now().toString(36), name: k === 'people' ? 'New decision' : 'New stage', kind: k, approvers: k === 'people' ? [] : undefined });
      sel = model.stages.length - 1;
      draw();
    };
    var drawMap = function () {
      var nodes = model.stages.map(function (s, i) {
        return h('div', { class: 'pm-step', role: 'listitem' },
          h('span', { class: 'pm-arrow', 'aria-hidden': 'true' }),
          h('div', { class: 'pm-stack' },
            h('button', { type: 'button', class: 'pm-node ' + s.kind + (i === sel ? ' on' : ''), 'aria-pressed': i === sel ? 'true' : 'false', onclick: function () { sel = i; draw(); } },
              h('span', { class: 'pm-nodehead' },
                h('span', { class: 'pm-num', text: String(i + 1) }),
                h('span', { class: 'pm-kind', text: KIND[s.kind] }),
                ready(s) ? null : h('span', { class: 'pm-warn', title: 'Needs setting up', 'aria-label': 'Needs setting up' })),
              h('span', { class: 'pm-name', text: s.name || 'Unnamed stage' }),
              h('span', { class: 'pm-who' + (ready(s) ? '' : ' missing'), text: doer(s) })),
            s.kind === 'people' ? h('span', { class: 'pm-back' }, h('span', { 'aria-hidden': 'true', text: '↩ ' }), 'Back to ' + backTo(i))
              : timingText(s) ? h('span', { class: 'pm-time' }, icon('clock', 11), timingText(s)) : null));
      });
      fill(mapEl, [h('div', { class: 'pm-end' }, h('span', { class: 'pm-dot' }, icon('inbox', 16)), h('span', { class: 'faint', text: 'Comes in' }))]
        .concat(nodes)
        .concat([h('div', { class: 'pm-step' }, h('span', { class: 'pm-arrow', 'aria-hidden': 'true' }), h('div', { class: 'pm-end' }, h('span', { class: 'pm-dot done' }, icon('tick', 16)), h('span', { class: 'faint', text: 'Done' })))]));
    };

    // One labelled row of the stage form: the label on the left, the
    // control and its one-line note on the right.
    var row = function (label, control, note) {
      return h('div', { class: 'pm-row' }, h('span', { class: 'pm-rl', text: label }),
        h('div', { class: 'pm-rc' }, control, note ? h('span', { class: 'faint pm-hint', text: note }) : null));
    };
    var drawStage = function () {
      if (!model.stages.length) {
        fill(inspector, [h('div', { class: 'pm-empty' }, h('b', { text: 'No stages yet' }), h('p', { class: 'muted', text: 'Add a stage above, or start from a process in the library.' }),
          h('button', { class: 'btn small', text: 'Browse the process library', onclick: function () { go('proclib', { libId: null }); } }))]);
        return;
      }
      sel = Math.max(0, Math.min(sel, model.stages.length - 1));
      var s = model.stages[sel], i = sel;
      var hint = hints[s.id];
      var setKind = function (k) { s.kind = k; if (k === 'people' && !s.approvers) s.approvers = []; draw(); };
      var move = function (d) { var j = i + d; if (j < 0 || j >= model.stages.length) return; model.stages[i] = model.stages[j]; model.stages[j] = s; sel = j; draw(); };
      var sname = h('input', { type: 'text', class: 'pm-sname', value: s.name || '', placeholder: 'Stage name', 'aria-label': 'Stage name', oninput: function () { s.name = sname.value; drawMap(); drawReady(); } });
      var kind = h('div', { class: 'seg', role: 'group', 'aria-label': 'Who does this stage' }, ['team', 'worker', 'people'].map(function (k) {
        return h('button', { type: 'button', 'aria-pressed': s.kind === k ? 'true' : 'false', onclick: function () { setKind(k); } }, k === 'team' ? 'A team' : k === 'worker' ? 'A worker' : 'People decide');
      }));
      var tools = h('span', { class: 'row', style: 'gap:2px;flex-wrap:nowrap' },
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Move earlier', disabled: i === 0, onclick: function () { move(-1); } }, icon('back', 15)),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Move later', disabled: i === model.stages.length - 1, onclick: function () { move(1); } }, h('span', { style: 'display:inline-flex;transform:scaleX(-1)' }, icon('back', 15))),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove this stage', onclick: function () { model.stages.splice(i, 1); draw(); } }, icon('x', 15)));
      var ask = h('textarea', { rows: '3', 'aria-label': 'This stage’s job', placeholder: s.kind === 'people' ? 'What the deciders should look for.' : 'What this stage should produce.', oninput: function () { s.ask = ask.value; } });
      ask.value = s.ask || '';
      var rows = [];
      if (s.kind === 'team' || s.kind === 'worker') {
        var isTeam = s.kind === 'team';
        // What the stage is about, for ranking who fits: its name and job,
        // and what the library says it needs.
        var about = [s.name, s.ask || '', roleHint[s.id] || '', hint ? (hint.words || []).join(' ') + ' ' + (hint.crew || []).join(' ') : ''].join(' ');
        var options = isTeam
          ? teams.map(function (t) {
              var roles = (t.members || []).map(function (m) { return m.role; }).filter(Boolean);
              return { id: t.id, name: t.name, about: t.purpose || (t.members || []).map(function (m) { return m.name; }).join(', '), text: [t.name, t.purpose || ''].concat(roles).join(' ') };
            })
          : workers.map(function (w) { return { id: w.id, name: w.name, about: w.tagline || '', text: w.name + ' ' + (w.tagline || '') }; });
        var pick = options.length
          ? doerPicker(isTeam ? 'Pick a team' : 'Pick a worker', options, isTeam ? s.teamId : s.workerId, about, function (id) { if (isTeam) s.teamId = id; else s.workerId = id; drawMap(); drawReady(); drawStage(); }, roleHint[s.id])
          : h('p', { class: 'muted', style: 'margin:6px 0 0', text: isTeam ? 'No teams yet.' : 'No workers yet.' });
        rows.push(row(isTeam ? 'Team' : 'Worker', pick, isTeam ? 'Briefed with this stage’s job and everything earlier stages produced.' : 'Asked to do this stage on its own: for a step one worker can handle.'));
        if (isTeam && hint && !s.teamId && (hint.crew || []).length) {
          rows.push(row('', h('div', { class: 'lib-fit gap' }, h('span', { style: 'flex:1;min-width:0' }, 'None of your teams fits yet. It needs: ' + hint.crew.join(', ') + '.'),
            h('button', { class: 'btn small', text: 'Make this team', onclick: function () { go('newteam', { teamRunId: null, newTeamPrefill: { name: s.name, purpose: s.ask || '' } }); } }))));
        }
        var waitSel = h('select', { 'aria-label': 'When it starts', onchange: function () { var d = Number(waitSel.value); if (d) s.delayDays = d; else delete s.delayDays; drawMap(); } },
          [[0, 'Right away'], [1, '1 day after the stage before'], [3, '3 days after'], [7, '1 week after'], [14, '2 weeks after'], [30, '30 days after'], [60, '60 days after'], [90, '90 days after']]
            .concat(s.delayDays && [0, 1, 3, 7, 14, 30, 60, 90].indexOf(s.delayDays) < 0 ? [[s.delayDays, s.delayDays + ' days after']] : [])
            .map(function (o) { return h('option', { value: String(o[0]), text: o[1], selected: (s.delayDays || 0) === o[0] }); }));
        var REPEATS = [['', 'Once'], ['7x2', 'Weekly, 2 times'], ['7x3', 'Weekly, 3 times'], ['7x4', 'Weekly, 4 times'], ['7x6', 'Weekly, 6 times'], ['7x8', 'Weekly, 8 times'], ['14x3', 'Every 2 weeks, 3 times'], ['14x6', 'Every 2 weeks, 6 times'], ['30x3', 'Monthly, 3 times'], ['30x6', 'Monthly, 6 times']];
        var cur = s.repeat ? s.repeat.everyDays + 'x' + s.repeat.times : '';
        if (cur && !REPEATS.some(function (o) { return o[0] === cur; })) REPEATS.push([cur, 'Every ' + s.repeat.everyDays + ' days, ' + s.repeat.times + ' times']);
        var repSel = h('select', { 'aria-label': 'How many times it runs', onchange: function () {
          if (!repSel.value) delete s.repeat; else { var pr = repSel.value.split('x'); s.repeat = { everyDays: Number(pr[0]), times: Number(pr[1]) }; }
          drawMap();
        } }, REPEATS.map(function (o) { return h('option', { value: o[0], text: o[1], selected: o[0] === cur }); }));
        rows.push(row('Timing', h('div', { class: 'row', style: 'gap:8px' }, h('span', { style: 'width:auto' }, waitSel), h('span', { style: 'width:auto' }, repSel)),
          'Wait for there to be something to look at, or run it several times, each run building on the last, before the item moves on.'));
        rows.push(row('Lead', personSlot('Who leads this stage', function () { return s.owner || null; }, function (x) { if (x) s.owner = x; else delete s.owner; }, isTeam ? 'The team’s manager' : 'The worker’s manager'),
          (isTeam ? 'Answers the team’s questions, approves its plan and signs off its pack.' : 'Answers the worker’s questions and approves what it does.') + (hint ? ' Usually the ' + hint.who.toLowerCase() + '.' : '')));
      } else {
        var chips = h('div', { class: 'row', style: 'gap:6px' });
        var changed = function () { drawApprovers(); drawMap(); drawReady(); };
        var drawApprovers = function () {
          s.approverGroups = s.approverGroups || [];
          fill(chips, s.approverGroups.map(function (g, n) { return groupChip(g, function () { s.approverGroups.splice(n, 1); changed(); }); })
            .concat(s.approvers.map(function (a, n) { return personChip(a, function () { s.approvers.splice(n, 1); changed(); }); }))
            .concat([personPicker('Add someone or a group who decides', function (x) {
              if (!s.approvers.some(function (a) { return a.slackUserId ? a.slackUserId === x.slackUserId : a.name === x.name; })) s.approvers.push(x);
              changed();
            }, { onGroup: function (g) { if (!s.approverGroups.some(function (x) { return x.id === g.id; })) s.approverGroups.push(g); changed(); } })]));
        };
        drawApprovers();
        var back = h('select', { 'aria-label': 'Send back goes to', onchange: function () { if (back.value) s.sendBackTo = back.value; else delete s.sendBackTo; drawMap(); } },
          h('option', { value: '', text: 'The stage before' }),
          model.stages.slice(0, i).filter(function (x) { return x.kind !== 'people'; }).map(function (x) { return h('option', { value: x.id, text: x.name || 'Unnamed stage', selected: s.sendBackTo === x.id }); }));
        rows.push(row('Who decides', chips, (hint ? 'Usually: ' + hint.who + '. ' : '') + (roleHint[s.id] ? 'The picture says: ' + roleHint[s.id] + '. ' : '') + 'Everyone here, and everyone in a group, gets a Slack DM with Approve, Send back and Stop. Groups are set under Setup → Groups.'));
        var needs = h('select', { 'aria-label': 'How many must approve', onchange: function () {
          if (needs.value === 'any') delete s.needs; else s.needs = needs.value === 'all' ? 'all' : Number(needs.value);
          drawReady();
        } },
          h('option', { value: 'any', text: 'Any one of them', selected: !s.needs || s.needs === 'any' }),
          h('option', { value: 'all', text: 'All of them', selected: s.needs === 'all' }),
          [2, 3, 4, 5].map(function (n) { return h('option', { value: String(n), text: 'At least ' + n, selected: s.needs === n }); }));
        rows.push(row('Approvals', needs, 'A send back or a stop from any one of them acts at once. Everyone’s approval is recorded on the item.'));
        rows.push(row('Send back to', back, 'Briefed with what the decider says needs to change.'));
        rows.push(row('Asks for', asksEditor(s, function () { drawMap(); drawReady(); }), 'What they fill in is handed on to every stage after: a budget, the segment, what they think. Fill in only drops the decision for a Submit.'));
      }
      rows.push(row(s.kind === 'people' ? 'Look for' : 'The job', ask, s.kind === 'people' ? null : 'Goes in the brief.'));
      fill(inspector, [
        h('div', { class: 'pm-stagehead' }, h('span', { class: 'pm-num big ' + s.kind, text: String(i + 1) }), sname, kind, tools),
        s.why ? h('p', { class: 'pm-why' }, h('b', { text: 'Why this stage. ' }), s.why) : null,
        h('div', { class: 'pm-rows' }, rows)
      ]);
    };
    var drawReady = function () {
      var missing = model.stages.map(function (s, i) { return { s: s, i: i }; }).filter(function (x) { return !ready(x.s); });
      var total = model.stages.length;
      var done = total - missing.length;
      footNote.textContent = !total ? 'Add a stage to start.' : missing.length ? plural(missing.length, 'stage needs', 'stages need') + ' setting up before items can run.' : 'Every stage is set.';
      fill(readiness, [
        h('div', { class: 'stack', style: 'gap:10px' },
          h('span', { class: 'label', text: 'Ready to make?' }),
          h('div', { class: 'row', style: 'gap:10px;flex-wrap:nowrap' },
            h('div', { class: 'meter', style: 'flex:1' }, h('span', { style: 'width:' + (total ? Math.round(done / total * 100) : 0) + '%' })),
            h('span', { class: 'faint', style: 'font-size:12.5px;white-space:nowrap', text: done + ' of ' + total + ' set' })),
          missing.length ? h('ul', { class: 'pm-todo' }, missing.slice(0, 6).map(function (x) {
            return h('li', null, h('button', { type: 'button', class: 'linkish', onclick: function () { sel = x.i; draw(); }, text: (x.i + 1) + '. ' + (x.s.name || 'Unnamed stage') + ': ' + (x.s.kind === 'team' ? 'pick a team' : x.s.kind === 'worker' ? 'pick a worker' : 'say who decides') }));
          })) : null),
        model.about ? h('div', { class: 'stack', style: 'gap:6px;border-top:1px solid var(--line);padding-top:14px' },
          h('span', { class: 'label', text: 'When to use it' }), h('p', { style: 'margin:0;font-size:13px', text: model.about })) : null,
        h('div', { class: 'stack', style: 'gap:8px;border-top:1px solid var(--line);padding-top:14px' },
          h('span', { class: 'label', text: 'How an item moves' }),
          h('ol', { class: 'pm-rules' },
            h('li', { text: 'A team stage ends when its lead signs off the pack.' }),
            h('li', { text: 'A worker stage ends when the worker answers and any work it started is done.' }),
            h('li', { text: 'A decision ends when anyone deciding approves it.' }),
            h('li', { text: 'The owner can move, restart or stop any item, and hears when one is stuck.' })))
      ]);
    };
    draw();

    // A draft from a picture says so above the map, with what the reading
    // was unsure of, and keeps the picture to hand beside the editor.
    var pictureBanner = function () {
      if (!fromPicture) return null;
      var notes = fromPicture.notes || [];
      var viewer = h('aside', { class: 'pi-viewer', hidden: true, 'aria-label': 'Your picture' },
        h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('span', { class: 'label', style: 'flex:1', text: 'Your picture' }),
          h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close the picture', onclick: function () { show(false); } }, icon('x', 15))),
        h('div', { class: 'pi-viewbody' }, h('img', { src: fromPicture.image, alt: 'The picture this process was drafted from' })));
      var show = function (open) { viewer.hidden = !open; document.body.classList.toggle('pi-open', open); };
      return [h('div', { class: 'pi-banner', role: 'status' },
        h('button', { type: 'button', class: 'pi-pic', title: 'Show it beside the editor', 'aria-label': 'Show your picture beside the editor', onclick: function () { show(viewer.hidden); } }, h('img', { src: fromPicture.image, alt: '' })),
        h('div', { class: 'stack', style: 'gap:6px;min-width:0;flex:1 1 300px' },
          h('b', { text: 'Drafted from your image — check each stage, who does it and where it sends work back' }),
          notes.length ? h('ul', { class: 'pi-notes' }, notes.map(function (n) { return h('li', { text: n }); })) : null,
          h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Nothing is saved until you make the process. Click the picture to keep it open beside the editor.' }))),
        viewer];
    };

    // Who can see the process and start items in it, from Slack or here: a
    // button beside Owner that says what it is now, opening a panel to change it.
    var ACCESS = [
      ['private', 'Private', 'Only the owner, whoever made it and admins.', 'lock'],
      ['team', 'A team', 'Everyone on the teams you pick, as they change.', 'team'],
      ['people', 'Certain people', 'The people and groups you name.', 'people'],
      ['everyone', 'Everyone', 'Anyone in the org.', 'globe']
    ];
    var accessOpt = function (who) { return ACCESS.filter(function (o) { return o[0] === who; })[0] || ACCESS[0]; };
    var creator = (p && p.creator) || (p ? null : { name: me.name, slackUserId: me.slackUserId });
    var accBtn = h('button', { type: 'button', class: 'acc-btn', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
    var accPop = h('section', { class: 'acc-pop', role: 'dialog', 'aria-labelledby': 'acc-title', hidden: true });
    var accWrap = h('div', { class: 'menu-wrap' }, accBtn, accPop);
    var accOutside = function (e) { if (!accWrap.contains(e.target)) accClose(); };
    var accEsc = function (e) { if (e.key === 'Escape') { accClose(); accBtn.focus(); } };
    var accClose = function () {
      accPop.hidden = true; accBtn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', accOutside); document.removeEventListener('keydown', accEsc);
    };
    accBtn.onclick = function () {
      if (!accPop.hidden) { accClose(); return; }
      accPop.hidden = false; accBtn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', accOutside); document.addEventListener('keydown', accEsc);
      var first = accPop.querySelector('[aria-checked="true"]'); if (first) first.focus();
    };
    var drawAccess = function () {
      var a = model.access;
      a.groups = a.groups || []; a.people = a.people || [];
      var opt = accessOpt(a.who), listed = a.who === 'team' || a.who === 'people';
      var names = listed ? a.groups.map(function (g) { return g.name; }).concat(a.people.map(function (x) { return x.name; })) : [];
      fill(accBtn, [icon(opt[3], 15),
        h('span', { class: 'acc-what', text: a.who === 'team' && a.groups.length === 1 && !a.people.length ? a.groups[0].name : opt[1] }),
        names.length ? h('span', { class: 'acc-faces', 'aria-label': names.join(', ') }, names.slice(0, 3).map(function (n) { return avatar(n, n, 's'); })) : null,
        icon('chevron', 13)]);
      accBtn.setAttribute('aria-label', 'Who can see and start it: ' + opt[1] + (names.length ? ', ' + names.join(', ') : ''));
      var group = h('div', { class: 'acc-opts', role: 'radiogroup', 'aria-label': 'Who can see and start it' }, ACCESS.map(function (o) {
        var on = o[0] === a.who;
        return h('button', { type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false', tabindex: on ? '0' : '-1', class: 'acc-opt' + (on ? ' on' : ''),
          onclick: function () { a.who = o[0]; drawAccess(); var q = accPop.querySelector('.acc-opt.on'); if (q) q.focus(); },
          onkeydown: function (e) {
            var step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
            if (!step) return;
            e.preventDefault();
            var i = (ACCESS.indexOf(o) + step + ACCESS.length) % ACCESS.length;
            a.who = ACCESS[i][0]; drawAccess();
            var q = accPop.querySelector('.acc-opt.on'); if (q) q.focus();
          } },
          h('span', { class: 'acc-optname' }, icon(o[3], 14), o[1]), h('span', { class: 'acc-opthint', text: o[2] }));
      }));
      var field = listed ? h('div', { class: 'acc-list' },
        h('span', { class: 'acc-label', text: a.who === 'team' ? 'Teams' : 'People and groups' }),
        h('div', { class: 'acc-field' },
          a.groups.map(function (g, n) { return groupChip(g, function () { a.groups.splice(n, 1); drawAccess(); }); })
            .concat(a.people.map(function (x, n) { return personChip(x, function () { a.people.splice(n, 1); drawAccess(); }); }))
            .concat([personPicker(a.who === 'team' ? 'Add a team' : 'Add a person or a group', function (x) {
              if (!a.people.some(function (y) { return y.slackUserId ? y.slackUserId === x.slackUserId : y.name === x.name; })) a.people.push(x);
              drawAccess(); var q = accPop.querySelector('.acc-field input'); if (q) q.focus();
            }, { quiet: true, onGroup: function (g) { if (!a.groups.some(function (y) { return y.id === g.id; })) a.groups.push(g); drawAccess(); var q = accPop.querySelector('.acc-field input'); if (q) q.focus(); } })])),
        a.who === 'team' && !a.groups.length ? h('span', { class: 'acc-need', text: 'Pick at least one team.' }) : null,
        // Roles, beside people and groups: whoever holds one, as it changes.
        a.who === 'people' ? h('div', { class: 'stack', style: 'gap:6px;margin-top:10px' }, h('span', { class: 'acc-label', text: 'Roles' }),
          h('div', { class: 'picks' }, [['admin', 'Admins'], ['approver', 'Hire approvers'], ['hirer', 'People who can hire']].map(function (r) {
            a.roles = a.roles || [];
            var b = h('input', { type: 'checkbox', checked: a.roles.indexOf(r[0]) >= 0 });
            b.onchange = function () { var i = a.roles.indexOf(r[0]); if (b.checked && i < 0) a.roles.push(r[0]); else if (!b.checked && i >= 0) a.roles.splice(i, 1); };
            return h('label', { class: 'toggle' }, b, h('span', { text: r[1] }));
          }))) : null) : null;
      var always = [h('span', null, h('b', { text: model.owner ? model.owner.name : me.name }), ' · owner')];
      if (creator && !(model.owner && (creator.slackUserId ? creator.slackUserId === model.owner.slackUserId : creator.name === model.owner.name))) always.push(h('span', null, h('b', { text: creator.name }), ' · made it'));
      always.push(h('span', null, h('b', { text: 'Admins' })));
      fill(accPop, [
        h('div', { class: 'acc-head' }, h('h2', { id: 'acc-title', text: 'Who can see and start it' }),
          h('p', { text: 'In Slack (/idea, @overgo) and here. Everyone else won’t see it.' })),
        group,
        field,
        h('div', { class: 'acc-always' }, h('span', { class: 'acc-label', text: 'Always' }),
          h('div', { class: 'acc-who' }, always, h('span', { class: 'faint', text: 'People in its stages see the work that reaches them.' }))),
        h('div', { class: 'acc-foot' }, h('button', { type: 'button', class: 'btn go small', text: 'Done', onclick: function () { accClose(); accBtn.focus(); } }))]);
    };
    drawAccess();

    var out = h('div');
    var save = h('button', { class: 'btn go', text: editing ? 'Save changes' : 'Make the process' });
    save.onclick = function () {
      var restore = busy(save, 'Saving…');
      api('POST', editing ? '/api/processes/' + encodeURIComponent(state.processId) : '/api/processes', model).then(function (x) {
        restore();
        if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return; }
        go('process', { processId: x.process.id, processItem: null });
      });
    };
    var cancel = h('button', { class: 'btn quiet', text: 'Cancel', onclick: function () { if (editing) go('process', { processId: state.processId, processItem: null }); else go('processes'); } });
    var retire = editing ? h('button', { class: 'btn quiet danger', text: 'Retire it', onclick: function () {
      if (!confirm('Retire ' + p.name + '? It takes nothing new; what went through it stays.')) return;
      api('POST', '/api/processes/' + encodeURIComponent(p.id) + '/archive', {}).then(function (x) { if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else go('processes'); });
    } }) : null;
    return [
      h('header', { class: 'pm-head' },
        h('div', { style: 'flex:1 1 420px;min-width:0' },
          (setChrome([['Processes', function () { go('processes'); }], [editing ? p.name : imported ? 'New, from YAML' : fromPicture ? 'New, from a picture' : 'New']]), null),
          name, purpose, short.node),
        h('div', { class: 'stack', style: 'gap:8px;align-items:flex-end' },
          h('div', { class: 'pm-owner' }, h('span', { class: 'faint', text: 'Owner' }),
            personSlot('Change the owner', function () { return model.owner; }, function (x) { if (x) { model.owner = x; drawAccess(); } }, ''),
            accWrap),
          codeRow())),
      imported ? h('div', { class: 'msg' + (imported.notes.length ? ' need' : ''), role: 'status' },
        h('b', { text: imported.notes.length ? 'Read from YAML, with things to check. Nothing is saved yet.' : 'Read from YAML. Check it, then save.' }),
        imported.notes.length ? h('ul', { style: 'margin:6px 0 0;padding-left:18px' }, imported.notes.map(function (n) { return h('li', { text: n }); })) : null,
        yamlMissingRow(imported.missing, function (e) {
          var restore = busy(e.target, 'Checking…');
          api('POST', '/api/processes/from-yaml', Object.assign({ yaml: imported.yaml }, imported.processId ? { processId: imported.processId } : {})).then(function (x) {
            restore();
            if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return; }
            state.processImport = { draft: x.draft, notes: x.notes || [], missing: x.missing, yaml: imported.yaml, processId: imported.processId };
            render();
          });
        })) : null,
      pictureBanner(),
      h('section', { class: 'pm-mapcard', 'aria-label': 'The process map' },
        h('div', { class: 'pm-legend' },
          h('span', { class: 'label', style: 'flex:1', text: 'The flow' }),
          h('span', { class: 'pm-key team', text: 'A team' }),
          h('span', { class: 'pm-key worker', text: 'A worker' }),
          h('span', { class: 'pm-key people', text: 'People decide' }),
          h('span', { class: 'pm-key warn', text: 'Needs setting up' })),
        mapEl,
        h('div', { class: 'row', style: 'gap:8px' },
          h('button', { class: 'btn small', onclick: function () { addStage('team'); } }, icon('plus', 14), 'Team stage'),
          h('button', { class: 'btn small', onclick: function () { addStage('worker'); } }, icon('plus', 14), 'Worker stage'),
          h('button', { class: 'btn small', onclick: function () { addStage('people'); } }, icon('plus', 14), 'Decision'))),
      h('div', { class: 'pm-body' }, inspector, readiness),
      h('div', { class: 'foot sticky-foot' }, save, cancel, retire, out, footNote)
    ];
  });
}

function viewTeams() {
  return Promise.all([api('GET', '/api/teams'), api('GET', '/api/team-tasks'), api('GET', '/api/workers'), api('GET', '/api/repos'), api('GET', '/api/teams/runs').catch(function () { return {}; })]).then(function (r) {
    var teams = r[0], tasks = r[1], workers = r[2], places = r[3] && r[3].ok !== false ? r[3] : { repos: [], workspaces: [] };
    var making = r[4] && Array.isArray(r[4].runs) ? r[4].runs : [];
    var intro = 'Give a team a task. Its coordinator asks what it needs, proposes a plan for you to approve, then runs the members through it. Questions and plans reach you here and in Slack.';
    var openMaker = function () { go('newteam', { teamRunId: null }); };
    // Teams still being made: how far their hiring has got.
    var makingCards = making.map(function (run) {
      var done = run.hires.filter(function (g) { return g.state !== 'drafting'; }).length;
      return openCard('tmcard', 'Open ' + run.name, function () { go('newteam', { teamRunId: run.id }); },
        h('div', { style: 'min-width:0' }, h('span', { class: 'tmname', text: run.name }),
          h('p', { class: 'tmpurpose', text: run.status === 'needsYou' ? 'A hire didn’t go through: retry it or skip it.' : 'Being made: ' + done + ' of ' + plural(run.hires.length, 'new member', 'new members') + ' hired.' })),
        h('div', { class: 'tmmeta' }, h('span', { class: 'tmlive' }, h('span', { class: 'livedot' }), run.status === 'needsYou' ? 'Needs you' : 'Hiring')));
    });
    var action = state.me && state.me.canHire && workers.length >= 2
      ? h('div', { class: 'row' }, h('button', { class: 'btn', text: 'Import YAML', onclick: function () { teamYamlDialog(null); } }), h('button', { class: 'btn go', onclick: openMaker }, icon('plus', 16), 'Make a team'))
      : null;
    if (!teams.length && makingCards.length) return [head('Teams', intro, action), h('div', { class: 'tmgrid' }, makingCards)];
    if (!teams.length) return [head('Teams', intro, action), emptyState('No teams you can see yet.', 'Make one from workers already here, or publish one you built in the overcli app: open the team and press Publish to your org.')];
    var live = function (k) { return k.status === 'running' || k.status === 'planning'; };
    // One card per team: what it's for, its last 30 days in three figures,
    // who's on it, and the way in. Giving it a task happens on its page,
    // not in a form repeated on every card.
    var cards = teams.map(function (t) {
      var mine = tasks.filter(function (k) { return k.teamId === t.id; });
      var running = mine.filter(live).length;
      var review = mine.filter(function (k) { return k.status === 'review'; }).length;
      var needs = mine.filter(function (k) { return k.waitingOnYou; }).length;
      var finished = mine.filter(function (k) { return k.status === 'done' || k.status === 'review'; }).map(function (k) { return k.updatedAt; });
      var last = finished.length ? Math.max.apply(null, finished) : null;
      var chip = needs ? ['need', needs + ' need' + (needs === 1 ? 's' : '') + ' you'] : review ? ['need', review + ' in review'] : running ? ['go', running + ' running'] : ['', 'Idle'];
      var m = t.last30;
      var fig = function (v, k) { return h('div', null, h('b', { text: v }), h('span', { text: k })); };
      return openCard('tmcard tb-card', 'Open ' + t.name, function () { go('team', { teamId: t.id }); },
        h('div', { class: 'tb-top' },
          teamFace(t, 'm'),
          h('div', { style: 'min-width:0;flex:1' },
            h('span', { class: 'tmname', text: t.name }),
            t.purpose ? h('p', { class: 'tmpurpose', text: t.purpose }) : null),
          h('span', { class: 'tb-chip ' + chip[0] }, chip[0] === 'go' ? h('span', { class: 'livedot' }) : null, chip[1])),
        m ? h('div', { class: 'tb-mini' },
          fig(String(m.tasks), (m.tasks === 1 ? 'task' : 'tasks') + ' · 30 days'),
          fig(m.medianCycleMs != null ? spanShort(m.medianCycleMs) : '—', 'median cycle time'),
          fig(money(m.spentUSD), m.budgetUSD ? 'of ' + money(m.budgetUSD) + ' budget' : 'spent · 30 days')) : null,
        h('div', { class: 'tmfoot tb-foot' },
          h('span', { class: 'faces', title: t.members.map(function (x) { return x.name; }).join(', ') }, t.members.slice(0, 6).map(function (x) { return avatar(x.workerId || x.name, x.name, 's'); })),
          h('span', { class: 'faint tb-who', text: [plural(t.members.length, 'member', 'members'), teamBriefers(t)].concat(last ? ['delivered ' + ago(last)] : []).join(' · ') }),
          t.canBrief ? h('button', { class: 'btn small go', text: 'Give it a task', onclick: function (e) { e.stopPropagation(); go('team', { teamId: t.id, teamFocusBrief: true }); } }) : null));
    });
    cards = makingCards.concat(cards);
    if (action) cards.push(h('article', { class: 'tmcard add' },
      h('div', { style: 'min-width:0' }, h('span', { class: 'tmname', text: 'Another team' }),
        h('p', { class: 'tmpurpose', text: 'Pick workers you manage, say what the team is for, and give it a budget per task.' })),
      h('div', { class: 'tmfoot' }, h('button', { class: 'btn small', onclick: openMaker }, icon('plus', 14), 'Make a team'))));

    return [head('Teams', 'Workers who take on a task together. Its coordinator plans it, you approve, the members run it.', action, 'Workspace'),
      h('div', { class: 'tmgrid' }, cards),
      teamTaskTable(tasks)];
  });
}

/// A question: a one-off ask the team answered from what it knows, or
/// one that finished without ever planning stages. Not staged work.
function isTeamQuestion(k) { return !!k.answered || (k.status === 'done' && !k.stages.length); }

/// Every team's tasks in one table, each opening its own page: staged work,
/// questions, what's in review and what was cancelled, each a tab. A tab
/// redraws only this card.
function teamTaskTable(tasks) {
  var work = tasks.filter(function (k) { return !isTeamQuestion(k); });
  var TABS = [['tasks', 'Tasks', function (k) { return !isTeamQuestion(k); }], ['questions', 'Questions', isTeamQuestion],
    ['review', 'In review', function (k) { return k.status === 'review'; }], ['cancelled', 'Cancelled', function (k) { return k.status === 'cancelled'; }]];
  // Someone waiting on you gets its own tab, while there is one.
  if (tasks.some(function (k) { return k.waitingOnYou; })) TABS.splice(1, 0, ['needs', 'Needs you', function (k) { return k.waitingOnYou; }]);
  var tab = TABS.some(function (t) { return t[0] === state.teamsTab; }) ? state.teamsTab : 'tasks';
  // Cycle time only once something has finished; until then it's all dashes.
  var timed = tasks.some(function (k) { return k.finishedAt && k.createdAt; });
  var me = ((state.me && state.me.name) || '').toLowerCase();
  var tabsEl = h('div', { class: 'tabs', role: 'group', 'aria-label': 'Show' });
  var note = h('span', { class: 'faint tb-note' });
  var body = h('tbody');
  var cols = 6 + (timed ? 1 : 0);
  var stagesCell = function (k) {
    var n = k.stages.length, done = k.stages.filter(function (s) { return s.state === 'done'; }).length;
    if (n) return h('span', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' },
      h('ol', { class: 'tsegs', style: 'width:150px', 'aria-label': done + ' of ' + n + ' stages done' }, k.stages.map(function (s) { return h('li', { class: s.state, title: s.label }); })),
      h('span', { class: 'faint', text: done + ' of ' + n }));
    // No stages: what that means depends on where it got to.
    var word = isTeamQuestion(k) ? 'Answered' : k.status === 'cancelled' ? 'Stopped before planning' : k.status === 'failed' ? 'Failed before planning' : k.status === 'done' || k.status === 'review' ? 'No stages' : 'Planning';
    return h('span', { class: 'faint', text: word });
  };
  var draw = function () {
    tabsEl.replaceChildren.apply(tabsEl, TABS.map(function (t) {
      return h('button', { 'aria-pressed': tab === t[0] ? 'true' : 'false', onclick: function () { tab = t[0]; state.teamsTab = tab; draw(); } }, t[1], h('span', { class: 'c', text: String(tasks.filter(t[2]).length) }));
    }));
    note.textContent = tab === 'questions' ? 'One-off asks the team answered without planning stages.' : tab === 'tasks' && tasks.length > work.length ? 'Questions are one-off asks with no stages; they live in their own tab.' : '';
    var fit = TABS.filter(function (t) { return t[0] === tab; })[0][2];
    var rows = tasks.filter(fit).sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    fill(body, rows.length ? rows.map(function (k) {
      var b = k.waitingOnYou ? ['waiting', 'Needs you'] : isTeamQuestion(k) && k.status === 'done' ? ['ok', 'Answered'] : shortBadge(k) || TASK_BADGE[k.status] || ['', k.status];
      var open_ = function () { openTask(k.id); };
      var yours = !k.requestedBy || String(k.requestedBy).toLowerCase() === me;
      var out = String(k.packSummary || '').split('\n').map(function (l) { return l.replace(/^[#>*\-\s]+/, '').replace(/\*\*/g, '').trim(); }).filter(Boolean)[0];
      return h('tr', { class: 'link', tabindex: '0', onclick: open_, onkeydown: function (e) { if (e.key === 'Enter') open_(); } },
        h('td', { class: 'wrap tb-task' }, h('b', { style: 'font-weight:600', text: k.title }), h('span', { class: 'sub', text: k.teamName + (out ? ' · ' + out : '') })),
        h('td', null, yours ? h('span', { class: 'muted', text: 'You' }) : whoChip(k.requestedBy, 'xs')),
        h('td', null, h('span', { class: 'badge ' + b[0], text: b[1] })),
        h('td', null, stagesCell(k)),
        timed ? h('td', { class: 'r', text: k.finishedAt && k.createdAt ? spanShort(k.finishedAt - k.createdAt) : '—' }) : null,
        h('td', { class: 'r', text: money(k.spentUSD) }),
        h('td', { class: 'r faint', text: ago(k.updatedAt) }));
    }) : [h('tr', null, h('td', { colspan: String(cols), class: 'muted', style: 'padding:28px 16px;text-align:center', text: tasks.length ? 'Nothing here.' : 'No tasks yet. Give a team one.' }))]);
  };
  draw();
  return h('section', { class: 'tcard', 'aria-label': 'Tasks' },
    h('div', { class: 'tbar' }, tabsEl, note),
    h('div', { class: 'tscroll' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, ['Task', 'Asked by', 'Status', 'Stages'].map(function (t) { return h('th', { text: t }); }),
        timed ? h('th', { class: 'r', text: 'Cycle time' }) : null, h('th', { class: 'r', text: 'Spent' }), h('th', { class: 'r', text: 'Updated' }))),
      body)));
}

/// Make a team: what it's for (and a crew suggested from it), who's on it
/// with what each does, and where you step in. A preview of the team's card
/// and of a task's steps follows along on the right.
function viewNewTeam() {
  // A team already being made (from this page before a reload, or the
  // Teams page's card) shows how it stands instead of a fresh form.
  var runId = state.teamRunId || readSession(TEAM_RUN_KEY);
  if (runId) {
    return api('GET', '/api/teams/runs/' + encodeURIComponent(runId)).then(function (x) {
      if (x.ok !== false && x.run && x.run.status !== 'done' && x.run.status !== 'failed') return teamRunView(x.run);
      state.teamRunId = null; writeSession(TEAM_RUN_KEY, null);
      // Made while you were away from this page: go to it, not a blank form.
      if (x.ok !== false && x.run && x.run.status === 'done' && x.run.team) { go('team', { teamId: x.run.team.id }); return []; }
      return newTeamForm();
    }, function () { return newTeamForm(); });
  }
  return newTeamForm();
}

/// A team being made: who is already on it, each new member's hire as it
/// goes, and the steps in the bar. It carries on if you leave; this page
/// and the Teams page follow it.
function teamRunView(first) {
  var list = h('div', { class: 'ntroles' });
  var bar = h('span', { class: 'ntbar-sum' });
  var barActions = h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' });
  var out = h('div', { 'aria-live': 'polite' });
  var timer = null;
  var STATE = {
    drafting: ['run', 'Writing its job and hiring it…'],
    hired: ['ok', 'Hired'],
    waiting: ['need', 'Waiting on an approver · joins the team once approved'],
    failed: ['bad', 'Couldn’t hire'],
    skipped: ['', 'Skipped']
  };
  var act = function (run, path, key) {
    return function (e) {
      var restore = busy(e.currentTarget, path === 'retry' ? 'Retrying…' : 'Skipping…');
      api('POST', '/api/teams/runs/' + encodeURIComponent(run.id) + '/' + path, { key: key }).then(function (x) {
        restore();
        if (x.ok === false) { fill(out, [msg(x)]); return; }
        paint(x.run);
      });
    };
  };
  var paint = function (run) {
    fill(list, run.members.map(function (m) {
      return h('div', { class: 'ntrole' }, avatar(m.workerId, m.name, 's'),
        h('span', { class: 'ntrole-who' }, h('b', { text: m.name }), h('span', { class: 'faint', text: m.role })),
        h('span', { class: 'ntrole-body' }),
        h('span', { class: 'ntstate ok' }, icon('tick', 13), 'On the team'));
    }).concat(run.hires.map(function (g) {
      var st = STATE[g.state] || ['', g.state];
      return h('div', { class: 'ntrole hire' },
        g.state === 'hired' ? avatar(g.key, g.name || '?', 's') : h('span', { class: 'avatar s ntw-new', 'aria-hidden': 'true' }, icon('plus', 14)),
        h('span', { class: 'ntrole-who' }, h('span', { class: 'ntw-tag', text: g.state === 'hired' ? 'New hire' : 'New member' }), h('b', { text: g.name || 'Not named yet' })),
        h('span', { class: 'ntrole-body' }, h('span', { style: 'font-size:13.5px', text: g.role }),
          g.state === 'failed' ? h('span', { style: 'font-size:12.5px;color:var(--bad)', text: g.error || 'It didn’t go through.' }) : null),
        h('span', { class: 'stack', style: 'gap:6px;align-items:flex-end;flex:none' },
          h('span', { class: 'ntstate ' + st[0] }, g.state === 'drafting' ? h('span', { class: 'ntspin', 'aria-hidden': 'true' }) : g.state === 'hired' ? icon('tick', 13) : g.state === 'failed' ? icon('alert', 13) : null,
            g.state === 'hired' ? 'Hired as ' + g.name : st[1]),
          g.state === 'failed' ? h('span', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
            h('button', { class: 'btn small', text: 'Skip', onclick: act(run, 'skip', g.key) }),
            h('button', { class: 'btn small go', text: 'Retry', onclick: act(run, 'retry', g.key) })) : null));
    })));
    var settled = run.hires.filter(function (g) { return g.state !== 'drafting'; }).length;
    var open = function () { state.teamRunId = null; writeSession(TEAM_RUN_KEY, null); go('team', { teamId: run.team.id }); };
    fill(barActions, []);
    if (run.status === 'hiring') bar.textContent = 'Hiring ' + plural(run.hires.length, 'new member', 'new members') + ' · ' + settled + ' of ' + run.hires.length + ' done. You can leave this page: it carries on.';
    else if (run.status === 'needsYou') bar.textContent = 'A hire didn’t go through. Retry it, or skip it and make the team without it.';
    else if (run.status === 'making') bar.textContent = 'Making ' + run.name + '…';
    else if (run.status === 'failed') {
      bar.textContent = run.error || run.name + ' couldn’t be made.';
      writeSession(TEAM_RUN_KEY, null); state.teamRunId = null;
      fill(barActions, [h('button', { class: 'btn', text: 'Start again', onclick: function () { go('newteam'); } })]);
    } else if (run.status === 'done') {
      var waiting = run.hires.filter(function (g) { return g.state === 'waiting'; });
      bar.textContent = run.name + ' is made.' + (waiting.length ? ' ' + waiting.map(function (g) { return g.name; }).join(' and ') + ' joins once approved.' : '');
      fill(barActions, [h('button', { class: 'btn go', text: 'Open the team', onclick: open })]);
      if (!waiting.length) setTimeout(function () { if (list.isConnected) open(); }, 1200);
    }
    if (run.status === 'hiring' || run.status === 'making') {
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (!list.isConnected) return;
        api('GET', '/api/teams/runs/' + encodeURIComponent(run.id)).then(function (x) {
          if (x.ok === false) { bar.textContent = x.error; writeSession(TEAM_RUN_KEY, null); return; }
          paint(x.run);
        }, function () {
          // A check that didn't get through (the server busy, a blip):
          // the team is still being made, so look again rather than freeze.
          bar.textContent = 'Still working. Checking again…';
          timer = setTimeout(function () { if (list.isConnected) paint(run); }, 3000);
        });
      }, 1500);
    }
  };
  paint(first);
  return [head('Making ' + first.name, 'Hiring its new members, then making the team.', null, 'Teams'),
    h('section', { class: 'sec' }, h('div', { class: 'sec-head nthead' }, h('h2', { text: 'The crew' })), h('div', { class: 'sec-body' }, list)),
    h('div', { class: 'ntbar' }, h('div', { class: 'ntbar-inner' }, bar, barActions), out)];
}

function newTeamForm() {
  return Promise.all([api('GET', '/api/workers'), api('GET', '/api/repos')]).then(function (r) {
    var all = Array.isArray(r[0]) ? r[0] : [];
    var places = r[1] && r[1].ok !== false ? r[1] : { repos: [], workspaces: [] };
    // The workers you could put on it: yours, or everyone's for an admin, yours first.
    var workers = all.filter(function (w) { return w.enabled && (w.youManage || state.me.admin); })
      .sort(function (a, b) { return (b.youManage ? 1 : 0) - (a.youManage ? 1 : 0) || a.name.localeCompare(b.name); });
    var back = function () { go('teams'); };
    var fileBrings = state.newTeamPrefill && state.newTeamPrefill.imported ? state.newTeamPrefill.imported.draft.bring || [] : [];
    if (workers.length < 1 && !fileBrings.length) return [head('Make a team', 'A team needs at least one worker you manage.', null, 'Teams'), emptyState('No workers yet.', 'Hire a worker, then come back to put a team together.')];

    var picked = {}, roles = {}, order = [], gaps = [];
    // Members from a team file that aren't here: hired from the worker file
    // it carries when the team is made (bringTeamMembers).
    var bring = fileBrings.map(function (b) { return { name: b.name, role: b.role || '' }; });
    var checks = { askFirst: true, approvePlan: true, reviewBeforeChallenge: false, finalReview: true, approveRoomWork: true };
    var name = h('input', { type: 'text', placeholder: 'Product', 'aria-label': 'Team name', maxlength: '80' });
    var purpose = h('input', { type: 'text', placeholder: 'What the team produces, and for whom', 'aria-label': 'What the team does', maxlength: '500' });
    // From a process stage that needs a team: its name and job to start from.
    // From a team's YAML, the rest of it too (teamYamlDialog).
    var importedTeam = state.newTeamPrefill && state.newTeamPrefill.imported;
    if (state.newTeamPrefill) { name.value = state.newTeamPrefill.name || ''; purpose.value = state.newTeamPrefill.purpose || ''; state.newTeamPrefill = null; }
    var budget = h('input', { type: 'number', min: '1', step: '1', value: '50', 'aria-label': 'Budget per task in dollars', style: 'width:110px' });
    var workIn = places.repos.length ? h('select', { 'aria-label': 'Where the team works' },
      [h('option', { value: '', text: 'Where each member usually works' })]
        .concat((places.workspaces || []).map(function (w) { return h('option', { value: w.name, text: 'Workspace: ' + w.name }); }))
        .concat(places.repos.map(function (x) { return h('option', { value: x.name, text: 'Repo: ' + x.name }); }))) : null;
    var out = h('div', { 'aria-live': 'polite' });
    var make = h('button', { class: 'btn go', text: 'Make the team' });
    var count = h('span', { class: 'faint', style: 'margin-left:auto;font-size:13px' });
    var summary = h('span', { class: 'ntbar-sum' });
    var cards = h('div', { class: 'ntpick' });
    var roleList = h('div', { class: 'stack', style: 'gap:8px' });
    var preview = h('div', { class: 'stack', style: 'gap:14px' });
    var suggestOut = h('div', { 'aria-live': 'polite' });
    var find = h('input', { type: 'search', placeholder: 'Find a worker', 'aria-label': 'Find a worker', style: 'width:220px' });

    var byId = function (id) { return workers.filter(function (w) { return w.id === id; })[0]; };
    // On or off the crew, in the order they were picked.
    var toggle = function (id, on) {
      if (on && !picked[id]) { picked[id] = true; order.push(id); }
      if (!on && picked[id]) { delete picked[id]; delete roles[id]; order = order.filter(function (x) { return x !== id; }); }
      draw();
    };
    // What the file says, as far as it fits who you can put on a team here.
    if (importedTeam) {
      var fromFile = importedTeam.draft;
      (fromFile.members || []).forEach(function (m) {
        if (byId(m.workerId)) { picked[m.workerId] = true; order.push(m.workerId); roles[m.workerId] = m.role; }
        else importedTeam.notes.push(m.name + ' is on the team in the file, but is paused here or isn’t yours to add.');
      });
      if (fromFile.budgetUSDPerTask) budget.value = String(fromFile.budgetUSDPerTask);
      if (fromFile.checkpoints) Object.assign(checks, fromFile.checkpoints);
      if (fromFile.workIn && workIn) workIn.value = fromFile.workIn;
      append(suggestOut, h('div', { class: 'msg' + (importedTeam.notes.length || (importedTeam.missing.workers || []).length ? ' need' : ''), role: 'status' },
        h('b', { text: importedTeam.notes.length ? 'Read from YAML, with things to check. Nothing is made yet.' : 'Read from YAML. Check it, then make the team.' }),
        importedTeam.notes.length ? h('ul', { style: 'margin:6px 0 0;padding-left:18px' }, importedTeam.notes.map(function (n) { return h('li', { text: n }); })) : null,
        yamlMissingRow(importedTeam.missing, null)));
    }
    // The pool to pick from: equal-height cards, each tagline cut to two lines.
    var drawCards = function () {
      var words = find.value.trim().toLowerCase();
      fill(cards, workers.filter(function (w) { return !words || (w.name + ' ' + (w.tagline || '')).toLowerCase().indexOf(words) >= 0; }).map(function (w) {
        var on = !!picked[w.id];
        var under = state.me.admin && !w.youManage && w.manager ? 'Managed by ' + w.manager : '';
        return h('button', { type: 'button', class: 'ntw', 'aria-pressed': on ? 'true' : 'false', title: (w.tagline || '') + (under ? ' · ' + under : ''), onclick: function () { toggle(w.id, !picked[w.id]); } },
          avatar(w.id, w.name, 's'),
          h('span', { class: 'ntw-text' }, h('b', { text: w.name }), h('span', { class: 'faint ntclamp', text: w.tagline || under || 'No tagline' })),
          h('span', { class: 'ntbox', 'aria-hidden': 'true' }, on ? icon('tick', 13) : null));
      }));
    };
    // The crew first: each member and what it does here, then any job the
    // suggestion said needs a new hire, as a row of its own.
    var drawRoles = function () {
      var hires = state.me.canHire ? gaps : [];
      if (!order.length && !hires.length && !bring.length) {
        fill(roleList, [h('span', { class: 'label', text: 'The crew, and what each does' }),
          h('div', { class: 'ntempty', text: 'Nobody yet. Pick from your workers below, or let overgo suggest a crew.' })]);
        return;
      }
      fill(roleList, [h('span', { class: 'label', text: 'The crew, and what each does' }),
        h('div', { class: 'ntroles' }, order.map(function (id) {
          var w = byId(id);
          var input = h('input', { type: 'text', value: roles[id] || '', placeholder: 'What ' + w.name + ' does on this team', 'aria-label': 'What ' + w.name + ' does on this team', maxlength: '200' });
          input.oninput = function () { roles[id] = input.value; };
          return h('div', { class: 'ntrole', 'data-id': id }, avatar(w.id, w.name, 's'),
            h('span', { class: 'ntrole-who' }, h('b', { text: w.name }), h('span', { class: 'faint', text: w.tagline || '' })), input,
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Take ' + w.name + ' off the team', onclick: function () { toggle(id, false); } }, icon('x', 14)));
        }).concat(bring.map(function (b) {
          var input = h('input', { type: 'text', value: b.role, placeholder: 'What ' + b.name + ' does on this team', 'aria-label': 'What ' + b.name + ' does on this team', maxlength: '200' });
          input.oninput = function () { b.role = input.value; };
          return h('div', { class: 'ntrole bring', 'data-bring': b.name },
            h('span', { class: 'avatar s ntw-new', 'aria-hidden': 'true' }, icon('plus', 14)),
            h('span', { class: 'ntrole-who' }, h('span', { class: 'ntw-tag', text: 'From the file' }), h('b', { text: b.name })), input,
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Leave ' + b.name + ' off the team', title: 'Leave off the team', onclick: function () { bring = bring.filter(function (x) { return x !== b; }); draw(); } }, icon('x', 14)));
        })).concat(hires.map(function (g) {
          var job = h('span', { class: 'faint ntclamp', text: g.job });
          var more = h('button', { type: 'button', class: 'linkish', style: 'color:var(--go);font-size:12px;font-weight:600;align-self:flex-start', text: 'The whole job' });
          more.onclick = function () { var open = job.classList.toggle('ntclamp'); more.textContent = open ? 'The whole job' : 'Less'; };
          return h('div', { class: 'ntrole hire' },
            h('span', { class: 'avatar s ntw-new', 'aria-hidden': 'true' }, icon('plus', 14)),
            h('span', { class: 'ntrole-who' }, h('span', { class: 'ntw-tag', text: 'Not hired yet' }), h('b', { text: 'New member' })),
            h('span', { class: 'ntrole-body' }, h('span', { style: 'font-size:13.5px', text: g.role || 'A new member' }), job,
              h('span', { class: 'row', style: 'gap:6px 12px' }, more, h('span', { class: 'faint', style: 'font-size:12px', text: 'Hired when you make the team' }))),
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Skip this hire', title: 'Skip this hire', onclick: function () { gaps = gaps.filter(function (x) { return x !== g; }); draw(); } }, icon('x', 14)));
        }))),
        bring.length ? h('span', { class: 'faint', style: 'font-size:12.5px', text: (bring.length === 1 ? 'The member from the file isn’t here yet, so it is' : 'The members from the file aren’t here yet, so they are') + ' hired from the worker file it carries when you make the team, with you as manager.' }) : null,
        h('span', { class: 'faint', style: 'font-size:12.5px', text: 'The coordinator isn’t one of them: it plans each task, drafts, and writes the final pack.' })]);
    };
    var drawPreview = function () {
      var names = order.map(function (id) { return byId(id).name; }).concat(bring.map(function (b) { return b.name; }));
      var steps = [];
      if (checks.askFirst) steps.push(['Asks what it needs to know', 'One round of questions, each with the default it will use.', true]);
      steps.push(checks.approvePlan ? ['You approve the plan', 'Who does what, and the assumptions it rests on.', true] : ['It plans the work', 'And starts straight away, unless the plan hires someone.', false]);
      steps.push(['The members work', names.length ? names.join(', ') + ', each on their part.' : 'Pick members to see who.', false]);
      if (checks.reviewBeforeChallenge) steps.push(['You read the draft', 'Before it’s challenged.', true]);
      if (checks.finalReview) steps.push(['You review the result', 'Accept it, or send it back with notes.', true]);
      var n = name.value.trim();
      fill(preview, [
        h('article', { class: 'tmcard', 'aria-label': 'Preview of the team' },
          h('div', { style: 'min-width:0' }, h('span', { class: 'tmname', text: n || 'Your new team' }), purpose.value.trim() ? h('p', { class: 'tmpurpose', text: purpose.value.trim() }) : null),
          h('div', { class: 'tmmeta' },
            order.length ? h('span', { class: 'faces' }, order.slice(0, 6).map(function (id) { var w = byId(id); return avatar(w.id, w.name, 's'); })) : null,
            h('span', { class: 'faint tmstats', text: plural(names.length, 'member', 'members') + ' · $' + (Number(budget.value) || 0) + ' a task' }))),
        // The list in a body of its own: .ntflow zeroes padding, and on the
        // body itself that ran the steps into the panel's edge.
        h('section', { class: 'sec' }, h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'When you give it a task' })),
          h('div', { class: 'sec-body' }, h('ol', { class: 'ntflow' }, steps.map(function (st, i) {
            return h('li', null, h('span', { class: 'ntnum' + (st[2] ? ' you' : ''), text: String(i + 1) }), h('span', { class: 'stack', style: 'gap:1px' }, h('b', { text: st[0] }), h('span', { class: 'faint', text: st[1] })));
          })))),
        h('section', { class: 'sec' }, h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'Give it work from Slack' })),
          h('div', { class: 'sec-body stack', style: 'gap:6px' }, codeBlock('@overgo ' + (n || 'Product') + ', write a …'),
            h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Or don’t name it: requests that fit what it’s for come to it. /team ' + (n || 'Product') + ': … works too.' })))]);
    };
    var draw = function () {
      drawCards(); drawRoles(); drawPreview();
      var toHire = state.me.canHire ? gaps.length : 0;
      var parts = [];
      if (order.length) parts.push(order.length + ' on the team');
      if (bring.length) parts.push(bring.length + ' from the file');
      if (toHire) parts.push(toHire + ' to hire');
      count.textContent = parts.length ? parts.join(' · ') : 'None picked yet';
      var n = name.value.trim(), total = order.length + bring.length + toHire;
      var also = [bring.length ? bring.length + ' from the file' : '', toHire ? toHire + ' to hire' : ''].filter(Boolean);
      summary.textContent = !n ? 'Give the team a name.' : total < 1 ? n + ' needs at least one member.' : n + ': ' + plural(order.length, 'member', 'members') + (also.length ? ' and ' + also.join(' and ') : '') + '.';
      make.disabled = !n || total < 1;
    };
    find.oninput = drawCards;
    name.oninput = draw; purpose.oninput = drawPreview; budget.oninput = drawPreview;

    var suggest = h('button', { type: 'button', class: 'btn', text: 'Suggest a crew' });
    suggest.onclick = function () {
      if (!purpose.value.trim()) { purpose.focus(); fill(suggestOut, [h('span', { class: 'faint', text: 'Say what the team does first.' })]); return; }
      var restore = busy(suggest, 'Picking a crew…');
      fill(suggestOut, []);
      api('POST', '/api/teams/suggest', { purpose: purpose.value, name: name.value }).then(function (x) {
        restore();
        if (x.ok === false) { fill(suggestOut, [msg(x)]); return; }
        if (!name.value.trim() && x.name) name.value = x.name;
        picked = {}; order = []; roles = {}; gaps = x.gaps || [];
        x.members.forEach(function (m) { if (byId(m.workerId)) { picked[m.workerId] = true; order.push(m.workerId); roles[m.workerId] = m.role; } });
        draw();
        fill(suggestOut, [h('div', { class: 'msg', style: 'background:var(--go-soft);color:var(--ink)' },
          x.note || 'Picked from what the team does.',
          gaps.length && state.me.canHire ? h('div', { class: 'faint', style: 'margin-top:4px', text: (gaps.length === 1 ? 'The suggested new member is hired' : 'The suggested new members are hired') + ' when you make the team. Skip any you don’t want.' }) : null)]);
      });
    };

    var sw = function (key, title, help) {
      var b = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': checks[key] ? 'true' : 'false', 'aria-label': title });
      b.onclick = function () { checks[key] = !checks[key]; b.setAttribute('aria-checked', checks[key] ? 'true' : 'false'); drawPreview(); };
      return h('div', { class: 'ntcheck' }, h('span', { class: 'stack', style: 'gap:2px;flex:1;min-width:0' }, h('b', { text: title }), h('span', { class: 'faint', text: help })), b);
    };
    var section = function (n, title, right, body) {
      return h('section', { class: 'sec' }, h('div', { class: 'sec-head nthead' }, h('span', { class: 'ntnum you', text: String(n) }), h('h2', { text: title }), right), h('div', { class: 'sec-body stack', style: 'gap:14px' }, body));
    };

    make.onclick = function () {
      var unsaid = bring.filter(function (b) { return !b.role.trim(); })[0];
      if (unsaid) {
        var at = [].filter.call(roleList.querySelectorAll('[data-bring] input'), function (el) { return el.closest('[data-bring]').getAttribute('data-bring') === unsaid.name; })[0];
        if (at) at.focus();
        fill(out, [msg({ ok: false, error: 'Say what ' + unsaid.name + ' does on this team.' })]);
        return;
      }
      if (!bring.length) { makeNow(); return; }
      // Members the file carries but who aren't here: hired (or found, if an
      // earlier try already brought them) first, then on the team as anyone.
      var restore = busy(make, 'Bringing members over…');
      api('POST', '/api/teams/bring-members', { yaml: importedTeam.yaml, names: bring.map(function (b) { return b.name; }) }).then(function (y) {
        restore();
        if (y.ok === false) { fill(out, [msg(y)]); return; }
        var roleOf = {};
        bring.forEach(function (b) { roleOf[b.name.toLowerCase()] = b.role.trim(); });
        y.members.forEach(function (m) {
          if (!byId(m.workerId)) workers.push({ id: m.workerId, name: m.name, tagline: m.hired ? 'Hired from the team file' : '', enabled: true, youManage: true });
          if (!picked[m.workerId]) { picked[m.workerId] = true; order.push(m.workerId); }
          roles[m.workerId] = roleOf[m.asked.toLowerCase()] || roles[m.workerId] || '';
        });
        bring = [];
        draw();
        if (y.waitingOn.length) {
          fill(out, [msg({ ok: false, error: listWords(y.waitingOn) + (y.waitingOn.length === 1 ? ' is' : ' are') + ' over your hiring allowance and wait' + (y.waitingOn.length === 1 ? 's' : '') + ' for an approver, so ' + (y.waitingOn.length === 1 ? 'it is' : 'they are') + ' left off. Make the team without them now, and add them once they’re hired.' })]);
          return;
        }
        makeNow();
      }, function (e) { restore(); fill(out, [msg({ ok: false, error: String((e && e.message) || e) })]); });
    };
    var makeNow = function () {
      var missing = order.filter(function (id) { return !(roles[id] || '').trim(); })[0];
      if (missing) {
        var el = roleList.querySelector('[data-id="' + missing + '"] input');
        if (el) el.focus();
        fill(out, [msg({ ok: false, error: 'Say what ' + byId(missing).name + ' does on this team.' })]);
        return;
      }
      var hires = state.me.canHire ? gaps.map(function (g, i) { return { key: String(i), job: g.job, role: g.role }; }) : [];
      var restore = busy(make, hires.length ? 'Starting…' : 'Making…');
      api('POST', '/api/teams', { name: name.value.trim(), purpose: purpose.value.trim(), budgetUSDPerTask: Number(budget.value), workIn: workIn ? workIn.value : '', checkpoints: checks,
        members: order.map(function (id) { return { workerId: id, role: roles[id].trim() }; }), hires: hires }).then(function (x) {
        restore();
        if (x.ok === false) { fill(out, [msg(x)]); return; }
        if (x.run.status === 'done' && x.run.team) {
          var made = x.run.team.id;
          var open = function () { go('team', { teamId: made }); };
          // What a new team takes after it's made, from its file.
          var rest = {};
          if (importedTeam) {
            var f = importedTeam.draft;
            if (f.shortName) rest.shortName = f.shortName;
            if (f.guidance) rest.guidance = f.guidance;
            if (f.whoCanBrief) rest.whoCanBrief = f.whoCanBrief;
            if (f.piecesAskFirst !== undefined) rest.piecesAskFirst = f.piecesAskFirst;
          }
          if (!Object.keys(rest).length) { open(); return; }
          api('POST', '/api/teams/' + encodeURIComponent(made) + '/settings', rest).then(function (y) {
            if (y.ok === false) { fill(out, [msg({ ok: false, error: 'The team is made, but some of its file didn’t apply: ' + y.error }), h('button', { class: 'btn', text: 'Open the team', onclick: open })]); return; }
            open();
          }, open);
          return;
        }
        if (x.run.status === 'failed') { fill(out, [msg({ ok: false, error: x.run.error })]); return; }
        writeSession(TEAM_RUN_KEY, x.run.id);
        go('newteam', { teamRunId: x.run.id });
      });
    };
    draw();
    setTimeout(function () { name.focus(); }, 0);

    return [head('Make a team', 'Workers who take on a task together. A coordinator plans each task and the members run it.', null, 'Teams'),
      h('div', { class: 'ntwrap' },
        h('div', { class: 'ntmain' },
          section(1, 'What it’s for', null, [
            h('div', { class: 'ntrow' }, h('label', { class: 'field', style: 'flex:1 1 180px' }, 'Name', name), h('label', { class: 'field', style: 'flex:3 1 320px' }, 'What it does, in a line or two', purpose)),
            workIn ? h('label', { class: 'field' }, 'Works in (code changes get a branch in each repo)', workIn) : null,
            h('div', { class: 'ntsuggest' }, h('span', { style: 'color:var(--go);display:flex;flex:none' }, icon('bolt', 18)),
              h('span', { class: 'muted', style: 'flex:1 1 260px;font-size:13.5px', text: 'Let overgo pick the crew from your workers, from what the team does, and write what each does on it. You can change all of it.' }), suggest),
            suggestOut]),
          section(2, 'Who’s on it', count, [
            roleList,
            h('div', { class: 'stack', style: 'gap:10px' },
              h('div', { class: 'row', style: 'gap:12px' }, h('span', { class: 'label', style: 'flex:1 1 auto', text: state.me.admin ? 'Add workers (yours first)' : 'Add from your workers' }),
                h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Two to six works best.' }), find),
              cards)]),
          section(3, 'How it works with you', null, [
            h('div', { class: 'ntchecks' },
              sw('askFirst', 'Ask what it needs to know first', 'Before planning, the coordinator asks anything it would otherwise guess, each question with a default.'),
              sw('approvePlan', 'Approve the plan', 'Who does what, in what order. Off: work starts as soon as it’s planned, unless the plan hires someone.'),
              sw('reviewBeforeChallenge', 'Read the draft before it’s challenged', 'Steer the main piece before the others build on it.'),
              sw('finalReview', 'Review the result', 'The finished pack waits for you to accept it or send it back.'),
              sw('approveRoomWork', 'Approve follow-up work', 'Extra work the team suggests waits for your OK.')),
            h('div', { class: 'ntrow', style: 'align-items:flex-end' }, h('label', { class: 'field' }, 'Budget per task ($)', budget),
              h('span', { class: 'faint', style: 'flex:1 1 240px;font-size:12.5px;padding-bottom:9px', text: 'Members’ work for one task. When a task would go over, it stops and asks you.' }))])),
        h('aside', { class: 'ntside' }, preview)),
      // Always in reach, however far down the form you are.
      h('div', { class: 'ntbar' }, h('div', { class: 'ntbar-inner' }, summary, h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('button', { class: 'btn', text: 'Cancel', onclick: back }), make)), out)];
  });
}

/// Put a redrawn card in place of the old one without losing the reader's
/// place: which folds were open, and how far each scrolling box was
/// scrolled. Without it a live page snapped shut and jumped every refresh.
function keepPlace(oldNode, newNode) {
  if (!oldNode || oldNode === newNode) return newNode;
  var opened = [].map.call(oldNode.querySelectorAll('details'), function (d) { return d.open; });
  [].forEach.call(newNode.querySelectorAll('details'), function (d, i) { if (opened[i] && !d.open) { d.open = true; if (d.ontoggle) d.ontoggle(); } });
  // The thread's own body scrolls too (a worker's Conversation): kept with the rest.
  var BOXES = '.wl-detail-body, .wc-out, .tl-list';
  var scrolled = [].map.call(oldNode.querySelectorAll(BOXES), function (el) { return el.scrollTop; });
  requestAnimationFrame(function () {
    [].forEach.call(newNode.querySelectorAll(BOXES), function (el, i) { if (scrolled[i]) el.scrollTop = scrolled[i]; });
  });
  return newNode;
}
/// Make el hold exactly nodes, in order, while touching as little as
/// possible. Taking an element out and back in resets every scroll box
/// inside it, so a live page that re-set the same cards each refresh threw
/// a reader back to the top of the report they were scrolling. Cards that
/// are gone go first; then the new ones slot in, and an unchanged card is
/// never moved.
function setChildren(el, nodes) {
  var keep = new Set(nodes);
  [].slice.call(el.children).forEach(function (c) { if (!keep.has(c)) el.removeChild(c); });
  nodes.forEach(function (n, i) { if (el.children[i] !== n) el.insertBefore(n, el.children[i] || null); });
}
/// Team files already read, so a redraw shows them at once.
var teamFileCache = {};

