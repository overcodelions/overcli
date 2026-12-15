// ---- tools (MCP servers on this server) --------------------------------

/// "KEY=value" lines, or "Key: value" for headers, into an object.
function kvLines(text, sep) {
  var out = {};
  text.split('\n').forEach(function (line) {
    var i = line.indexOf(sep);
    if (i < 1) return;
    var k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
    if (k) out[k] = v;
  });
  return out;
}

/// Split a command line on spaces, keeping "quoted parts" whole.
function splitArgs(text) {
  var out = [], m, re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  while ((m = re.exec(text))) out.push(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3]);
  return out;
}

/// Off to a remote tool's sign-in page, to sign it in for the whole org.
/// The server comes back to Setup → Tools.
function signInTool(tool, button, out) {
  var restore = busy(button, 'Opening the sign-in…');
  api('POST', '/api/admin/tools/signin', { tool: tool, next: '#setup/tools' }).then(function (r) {
    if (r.ok === false) { restore(); out.textContent = ''; out.appendChild(msg(r)); return; }
    location.href = r.url;
  });
}

var TOOL_SIGNIN_ERR = { denied: 'You said no on the sign-in page, so nothing was installed.', expired: 'That took too long. Start the sign-in again.', browser: 'The sign-in finished in a different browser than the one it started in. Start again from this page.',
  exchange: 'The service didn’t accept the sign-in. Try again, or check the client ID.', install: 'Signed in, but the tool couldn’t be written to the server’s config. See the server log.', server: 'Something went wrong on the server. Try again.' };

/// The install form. prefill is a name, or what a published worker
/// brought: its command or URL and the names of its settings, no values.
/// How to bring a server of your own: by what it is and where it lives.
/// An example command fills the Command box.
function byoGuide(use) {
  var way = function (title, text, example, extra) {
    return h('div', { class: 'stack', style: 'gap:4px;padding:10px 0;border-top:1px solid var(--line)' },
      h('b', { style: 'font-size:13.5px', text: title }),
      h('span', { class: 'faint', style: 'font-size:12.5px', text: text }),
      example ? h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;min-width:0' },
        h('code', { style: 'font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0', text: example }),
        h('button', { type: 'button', class: 'linkish', style: 'font-size:12.5px;color:var(--go);flex:none', text: 'Use this', onclick: function () { use(example); } })) : null,
      extra ? h('pre', { style: 'margin:0;font-size:11.5px;background:var(--panel-2);padding:8px 10px;border-radius:var(--r-sm);overflow:auto', text: extra }) : null);
  };
  return h('details', { class: 'stack', style: 'gap:0' },
    h('summary', { style: 'cursor:pointer;font-size:13px;font-weight:600', text: 'Bringing your own server' }),
    h('div', { class: 'stack', style: 'gap:0;margin-top:8px' },
      way('Published on npm or PyPI', 'Runs from its package; it downloads on first use, so the server needs the internet.', 'npx -y your-mcp-server'),
      way('In a git repo', 'Runs straight from the repo. An npm one needs a bin, and its built files or a prepare script; a private repo needs a key the server can use.', 'npx -y github:your-org/your-mcp-server'),
      way('A folder on the machine running overgo', 'Mount it into the container in docker-compose.yml, run npm ci in it first, then run it by its path. Only for a server on that same machine.', 'node /mcp/your-server/src/index.js',
        'volumes:\n  - ./your-mcp-server:/mcp/your-server:ro'),
      way('Built into your own image', 'Versioned with the image, and nothing depends on one machine.', 'node /opt/mcp/your-server/src/index.js',
        'FROM ghcr.io/overcodelions/overcli-server:branch\nCOPY your-mcp-server /opt/mcp/your-server\nRUN cd /opt/mcp/your-server && npm ci --omit=dev'),
      way('Running somewhere else', 'A server that speaks HTTP: choose a URL above instead, with its address and an Authorization header.', null),
      h('p', { class: 'faint', style: 'margin:8px 0 0;font-size:12px', text: 'Put keys in the box above, never in the command or the image: the server keeps them in its secrets. It runs as the server with those keys, so read a community server’s code first.' })));
}

/// Take a tool off a worker: one its job named that isn't on this server,
/// say, when it has another that does the same job.
// Who can use a worker, a team or an idea: only its own people, everyone,
// or picked people, groups and roles. One control for all three, read
// back as { kind, audience }. The org's people and groups load once.
function audiencePicker(opts) {
  var kind = opts.kind || 'manager';
  var a = opts.audience || {};
  var people = (a.people || []).slice(), groups = (a.groups || []).slice(), roles = (a.roles || []).slice();
  var names = {};
  var ROLES = [['admin', 'Admins'], ['approver', 'Hire approvers'], ['hirer', 'People who can hire']];
  var changed = function () { if (opts.onChange) opts.onChange(); };
  var seg = h('div', { class: 'seg', role: 'group', 'aria-label': opts.label || 'Who can use it' });
  var choices = [['manager', opts.ownLabel || 'Only its manager'], ['everyone', opts.everyoneLabel || 'Everyone in the org'], ['picked', 'Picked people, groups or roles']].filter(function (c) { return !(opts.noEveryone && c[0] === 'everyone'); });
  var buttons = choices.map(function (c) {
    return h('button', { type: 'button', text: c[1], 'aria-pressed': kind === c[0] ? 'true' : 'false', disabled: !!opts.readOnly, onclick: function () { kind = c[0]; draw(); changed(); } });
  });
  append(seg, buttons);
  var summary = h('span', { class: 'faint', style: 'font-size:12.5px' });
  var panel = h('div', { class: 'stack', style: 'gap:10px;margin-top:4px;padding:12px 14px;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--panel-2)' });
  var groupName = function (id) { return id.indexOf('team:') === 0 ? id.slice(5) : id; };
  var describe = function () {
    if (kind === 'manager') return opts.ownHint || 'Only its manager, and admins.';
    if (kind === 'everyone') return 'Anyone in the org.';
    var bits = people.map(function (id) { return names[id] || id; }).concat(groups.map(groupName), roles.map(function (r) { return ROLES.filter(function (x) { return x[0] === r; })[0][1]; }));
    return bits.length ? (opts.ownNote || 'Its manager, and ') + bits.join(', ') + '.' : 'Nobody picked yet, so only ' + (opts.ownShort || 'its manager') + '.';
  };
  var draw = function () {
    buttons.forEach(function (b, i) { b.setAttribute('aria-pressed', choices[i][0] === kind ? 'true' : 'false'); });
    summary.textContent = describe();
    panel.hidden = kind !== 'picked';
    if (kind !== 'picked') return;
    // People and groups in one field, as the idea editor has it.
    var field = h('div', { class: 'acc-field' },
      groups.map(function (g, n) { return groupChip({ id: g, name: groupName(g) }, opts.readOnly ? null : function () { groups.splice(n, 1); draw(); changed(); }); }),
      people.map(function (id, n) { return personChip({ slackUserId: id, name: names[id] || id }, opts.readOnly ? null : function () { people.splice(n, 1); draw(); changed(); }); }),
      opts.readOnly ? null : personPicker('Add a person or a group', function (x) {
        if (x.slackUserId && people.indexOf(x.slackUserId) < 0) { people.push(x.slackUserId); names[x.slackUserId] = x.name; }
        draw(); changed(); var q = panel.querySelector('.acc-field input'); if (q) q.focus();
      }, { quiet: true, onGroup: function (g) {
        // The directory's Admins and Hire approvers are roles here.
        if (g.id === 'admins' || g.id === 'approvers') { var r = g.id === 'admins' ? 'admin' : 'approver'; if (roles.indexOf(r) < 0) roles.push(r); }
        else if (groups.indexOf(g.id) < 0) groups.push(g.id);
        draw(); changed(); var q = panel.querySelector('.acc-field input'); if (q) q.focus();
      } }));
    var pills = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' }, ROLES.map(function (r) {
      var on = roles.indexOf(r[0]) >= 0;
      return h('button', { type: 'button', class: 'pp-chip' + (on ? ' on' : ''), 'aria-pressed': on ? 'true' : 'false', disabled: !!opts.readOnly,
        style: 'cursor:pointer;' + (on ? 'background:var(--go-soft);color:var(--go);border-color:var(--go)' : ''),
        onclick: function () { var i = roles.indexOf(r[0]); if (i < 0) roles.push(r[0]); else roles.splice(i, 1); draw(); changed(); } },
        on ? icon('check', 12) : icon('plus', 12), r[1]);
    }));
    fill(panel, [
      h('span', { class: 'acc-label', text: 'Besides ' + (opts.ownShort || 'its manager') }),
      field,
      h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' }, h('span', { class: 'acc-label', text: 'And anyone who is' }), pills)]);
  };
  // Names for the people already picked.
  (state.dirCache ? Promise.resolve(state.dirCache) : api('GET', '/api/directory')).then(function (d) {
    var dir = d && d.ok !== false ? d : { people: [], groups: [] };
    state.dirCache = dir;
    dir.people.forEach(function (p) { if (p.slackUserId) names[p.slackUserId] = p.name; });
    // The old "people in my groups": the manager's groups, ticked.
    if (opts.managerGroupsOf && kind === 'picked' && !groups.length && !people.length && !roles.length) {
      dir.groups.forEach(function (g) { if (g.id.indexOf('team:') === 0 && g.members.some(function (m) { return m.slackUserId === opts.managerGroupsOf; })) groups.push(g.id); });
    }
    draw();
  });
  draw();
  return {
    node: h('div', { class: 'stack', style: 'gap:8px;max-width:720px' }, seg, summary, panel),
    value: function () { return { kind: kind, audience: kind === 'picked' ? { people: people, groups: groups, roles: roles } : null }; }
  };
}

// Its onboarding: what it found out going through its own tools, read
// before every run. Learn (again), correct it, or stop the weekly refresh.
/// Newer models for its manager to take: its planning model and each flow,
/// each moved only within its own line. Also what runs on another backend
/// here, and who else a flow change would move. Nothing moves unasked.
var BACKEND_NAME = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', copilot: 'Copilot', ollama: 'Ollama' };
function modelsCard(w) {
  var body = h('div', { class: 'stack', style: 'gap:8px;font-size:13px' }, thinking('Checking its models…'));
  var draw = function (p) {
    body.textContent = '';
    if (p.ok === false) { body.appendChild(msg(p)); return; }
    var picks = [];
    var row = function (key, title, change, notes) {
      var box = change ? h('input', { type: 'checkbox', checked: true }) : null;
      if (box) picks.push({ key: key, box: box });
      return h('div', { class: 'stack', style: 'gap:2px' },
        h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, box, h('span', null, h('b', { style: 'font-weight:600', text: title }), change ? h('span', { text: ' · ' + change }) : null)),
        notes.map(function (n) { return h('span', { class: 'faint', style: 'font-size:12.5px;padding-left:' + (box ? '22px' : '0'), text: n }); }));
    };
    var rows = [];
    if (p.planning) rows.push(row('planning', 'Planning', p.planning.change || '', [p.planning.change ? '' : p.planning.model, p.planning.runsHere || ''].filter(Boolean)));
    p.flows.forEach(function (f) {
      var change = f.changes.map(function (c) { return c.change; }).join(', ');
      rows.push(row('flow:' + f.id, f.name, change, [
        f.changes.length ? 'In ' + [].concat.apply([], f.changes.map(function (c) { return c.where; })).join(', ') : 'On the newest models.',
        f.sharedWith.length ? 'Also used by ' + f.sharedWith.join(', ') + ': they move too.' : '',
        f.runsHere.length ? 'On this server, ' + f.runsHere.join('; ') + ': ' + (f.missing || []).map(function (b) { return BACKEND_NAME[b] || b; }).join(' and ') + ' isn’t signed in here. Sign it in on the Admin page to run it as written.' : ''].filter(Boolean)));
    });
    if (!p.healthy.length) rows.push(h('span', { class: 'faint', text: 'No model CLI is signed in on this server.' }));
    var out = h('div', { 'aria-live': 'polite' });
    var go_ = picks.length ? h('button', { class: 'btn small go', text: 'Upgrade the ones ticked' }) : null;
    if (go_) go_.onclick = function () {
      var on = picks.filter(function (x) { return x.box.checked; });
      if (!on.length) return;
      var restore = busy(go_, 'Upgrading…');
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/models', {
        planning: on.some(function (x) { return x.key === 'planning'; }),
        flows: on.filter(function (x) { return x.key.indexOf('flow:') === 0; }).map(function (x) { return x.key.slice(5); })
      }).then(function (r) {
        restore();
        if (r.ok === false) { out.textContent = ''; out.appendChild(msg(r)); return; }
        load(function () {
          append(out, [r.changed.length ? msg({}, 'Moved: ' + r.changed.join('; ') + '. Its next run uses them.') : null].concat(r.errors.map(function (e) { return msg({ ok: false, error: e }); })));
        });
      });
    };
    append(body, [h('p', { class: 'faint', style: 'margin:0', text: picks.length ? 'Newer models in the same line. Nothing moves until you say so.' : 'Everything is on the newest model in its line.' })].concat(rows, [go_, out]));
  };
  var load = function (then) {
    api('GET', '/api/workers/' + encodeURIComponent(w.id) + '/models').then(function (p) { draw(p); if (then) then(); }, function () { draw({ ok: false, error: 'Couldn’t check its models.' }); });
  };
  load();
  return card('models', 'Models', null, [body]);
}

// What a step's tools reach, in a few words: an MCP server by its name, the
// rest by what they do. The exact tool ids are on hover.
var TOOL_WORDS = { Read: 'reads files', Grep: 'reads files', Glob: 'reads files', LS: 'reads files', Edit: 'edits files', Write: 'edits files', MultiEdit: 'edits files', NotebookEdit: 'edits files',
  WebFetch: 'the web', WebSearch: 'the web', Task: 'helpers', Artifact: 'Claude Design', read_file: 'reads files', list_dir: 'reads files', grep: 'reads files' };
function toolWords(tools) {
  var by = {}, order = [];
  tools.forEach(function (t) {
    var m = /^mcp__(.+?)(?:__|$)/.exec(t), b = /^Bash\(([^\s:)]+)/.exec(t);
    var word = m ? m[1] : b ? b[1] : t === 'Bash' ? 'shell' : TOOL_WORDS[t] || t;
    if (!by[word]) { by[word] = []; order.push(word); }
    by[word].push(t);
  });
  return order.map(function (w) { return { word: w, tools: by[w] }; });
}
// The steps that send work back to an earlier one, each given a lane beside
// the list. Lane 0 is nearest the steps, and the shortest loops take it, so
// an inner loop sits inside the one around it. Loops that touch or overlap
// never share a lane. A retry of itself, or a jump forward, isn't drawn.
function flowLoops(steps) {
  var at = {};
  steps.forEach(function (s, i) { at[s.id] = i; });
  var loops = [];
  steps.forEach(function (s, i) {
    var to = s.onFail ? at[s.onFail.to] : undefined;
    if (typeof to === 'number' && to < i) loops.push({ top: to, bottom: i, times: s.onFail.times, from: s.label, to: s.onFail.label });
  });
  loops.sort(function (a, b) { return (a.bottom - a.top) - (b.bottom - b.top) || a.top - b.top; });
  var lanes = [];
  loops.forEach(function (l) {
    var n = 0;
    while ((lanes[n] || []).some(function (o) { return l.top <= o.bottom && o.top <= l.bottom; })) n++;
    (lanes[n] = lanes[n] || []).push(l);
    l.lane = n;
  });
  return { loops: loops, lanes: lanes.length };
}
// A step's model kind, said on hover.
var STEP_TIER = { fast: 'a fast model, for doing what the plan says', standard: 'a standard model', thinking: 'a model that thinks things through, for planning and review', frontier: 'the most capable model, for the hardest thinking', local: 'a model running on this server' };
// What a step does when its work isn't right, in words.
function loopNotes(s, steps) {
  var notes = [];
  if (s.critic) notes.push(s.critic.rounds ? 'Goes back and forth with a second model, up to ' + plural(s.critic.rounds, 'round', 'rounds') : 'A second model checks it');
  if (s.onFail) {
    var to = -1, me = steps.indexOf(s);
    steps.forEach(function (o, i) { if (o.id === s.onFail.to) to = i; });
    var what = s.onFail.to === s.id ? 'Tries again if it fails' : to > me ? 'Jumps to ' + s.onFail.label + ' if it fails' : 'Sends it back to ' + s.onFail.label + ' if it fails';
    notes.push(what + ', up to ' + plural(s.onFail.times, 'time', 'times') + ', then stops for someone');
  }
  return notes;
}
// A flow's steps in plain words: where it stops for someone, what asks,
// where it loops, and what it uses. mark(step) tags a proposal's steps
// against the old ones ('added', 'changed'); gone lists the steps it takes out.
function flowStepList(steps, mark, gone) {
  var shape = flowLoops(steps), lanes = shape.lanes;
  var row = function (s, n, kind, at) {
    var notes = [];
    if (s.checkpoint) notes.push('Stops for someone first');
    if (s.external) notes.push('Asks before acting outside');
    if (s.onlyIfChanged) notes.push('Skipped when nothing changed');
    var tag = kind === 'added' ? h('span', { class: 'tag go', text: 'New' }) : kind === 'changed' ? h('span', { class: 'tag', text: 'Changed' }) : kind === 'gone' ? h('span', { class: 'tag', text: 'Taken out' }) : null;
    var tools = kind === 'gone' || !(s.tools || []).length ? null : h('span', { class: 'ntools' }, toolWords(s.tools).map(function (t) { return h('span', { class: 'tag', title: t.tools.join(', '), text: t.word }); }));
    var loops = kind === 'gone' ? [] : loopNotes(s, steps);
    var attrs = { class: kind || '' };
    if (lanes) attrs.style = 'grid-column:' + (lanes + 1) + ';grid-row:' + at;
    // The model it runs on and what kind it is, first: it decides most of
    // what the step costs and how well it thinks.
    var model = s.model && kind !== 'gone' ? h('span', { class: 'ntmodel', title: s.model.label + ': ' + (STEP_TIER[s.model.tier] || s.model.tier) + '. Change it on Models.' },
      s.model.label, h('span', { class: 'faint', text: ' · ' + s.model.tier })) : null;
    return h('li', attrs, h('span', { class: 'ntnum' + (s.checkpoint ? ' you' : ''), text: kind === 'gone' ? '–' : String(n) }),
      h('span', { class: 'stack', style: 'gap:2px' }, h('span', { class: 'row', style: 'gap:8px' }, h('b', { text: s.label }), tag),
        (model || notes.length) && kind !== 'gone' ? h('span', { class: 'faint' }, model, model && notes.length ? ' · ' : null, notes.join(' · ')) : null,
        loops.map(function (t) { return h('span', { class: 'ntloop-note' }, h('span', { 'aria-hidden': 'true', text: '↺ ' }), t); })), tools);
  };
  var rows = steps.map(function (s, i) { return row(s, i + 1, mark ? mark(s) : '', i + 1); }).concat((gone || []).map(function (s, i) { return row(s, 0, 'gone', steps.length + i + 1); }));
  if (!lanes) return h('ol', { class: 'ntflow cards' }, rows);
  // The return arrows share the list's grid, so each runs from the step that
  // sends work back to the step it lands on, however tall those rows get.
  // They come first so the last step stays the list's last child. The words
  // on the step say the same thing to a screen reader.
  var rails = shape.loops.map(function (l) {
    return h('li', { class: 'ntloop', 'aria-hidden': 'true', title: l.from + ' can send work back to ' + l.to + ', up to ' + plural(l.times, 'time', 'times'), style: 'grid-column:' + (lanes - l.lane) + ' / ' + (lanes + 1) + ';grid-row:' + (l.top + 1) + ' / ' + (l.bottom + 2) },
      h('span', { class: 'ntloop-n', text: '×' + l.times }));
  });
  return h('ol', { class: 'ntflow cards looped', style: 'grid-template-columns:repeat(' + lanes + ',28px) minmax(0,1fr)' }, rails.concat(rows));
}

// How its work goes, step by step; its manager says what should change
// and reads the new steps before they're used.
// The Tuning tab's scoreboard: is it working, and how fast. One verdict in
// words, the numbers behind it, and every run as a bar of working and waiting.
var TUNING_VERDICTS = {
  better: ['↗', 'Getting better', 'ok'],
  same: ['→', 'About the same', 'flat'],
  worse: ['↘', 'Getting worse', 'bad'],
  waiting: ['…', 'Too soon to tell', 'flat'],
  early: ['…', 'Not enough runs yet', 'flat']
};
var TUNING_MARKS = { good: ['✓', 'Ran clean'], rough: ['!', 'Had problems'], failed: ['✕', 'Failed'], running: ['…', 'Still running'] };
function minsText(n) { return n >= 100 ? Math.round(n) + ' min' : n + ' min'; }
function tuningBoard(score, onRun) {
  var v = score.verdict, was = v.before, now = v.after || score.recent;
  var word = TUNING_VERDICTS[v.kind];
  var line = v.kind === 'waiting' ? 'It needs ' + plural(v.needs, 'more run', 'more runs') + ' since its last change to tell if that helped.'
    : v.kind === 'early' ? (v.needs ? 'It needs ' + plural(v.needs, 'more run', 'more runs') + ' to compare.' : 'It needs a few more runs before and after a change to compare.')
    : (v.basis === 'change' ? 'Since its last change: ' : 'Compared with its earlier runs: ') + 'ran clean ' + now.cleanPct + '% (was ' + was.cleanPct + '%), typically ' + minsText(now.medianMinutes) + ' (was ' + minsText(was.medianMinutes) + '). From ' + plural(was.runs + now.runs, 'run', 'runs') + '.';
  var compared = v.kind === 'better' || v.kind === 'same' || v.kind === 'worse';
  var r = compared ? now : score.recent, p = compared ? was : score.previous;
  var tile = function (value, label, then) {
    return h('div', { class: 'tu-signal' }, h('div', { class: 'v', text: value }), h('div', { class: 'muted', style: 'font-size:12.5px', text: label }), then ? h('div', { class: 'faint', style: 'font-size:12px;margin-top:2px', text: then }) : null);
  };
  var head = h('div', { class: 'tu-verdict ' + word[2] }, h('span', { class: 'tu-arrow', 'aria-hidden': 'true', text: word[0] }),
    h('div', { style: 'min-width:0' }, h('div', { class: 'tu-vword', text: word[1] }), h('div', { class: 'muted', style: 'font-size:13.5px', text: line })));
  var slowest = score.steps[0];
  var tiles = h('div', { class: 'tu-signals four' },
    tile(r.runs ? r.cleanPct + '%' : '–', 'of ' + (compared && v.basis === 'change' ? 'the ' + plural(r.runs, 'run', 'runs') + ' since its change' : 'its last ' + plural(r.runs, 'run', 'runs')) + ' ran clean', p ? 'was ' + p.cleanPct + '%' : null),
    tile(r.runs ? minsText(r.medianMinutes) : '–', 'typical time for a run', p ? 'was ' + minsText(p.medianMinutes) : null),
    tile(r.runs ? minsText(r.medianWaiting) : '–', 'typically waiting between steps', p ? 'was ' + minsText(p.medianWaiting) : null),
    tile(slowest ? minsText(slowest.minutes) : '–', slowest ? 'slowest step: ' + slowest.id : 'slowest step'));
  if (!score.runs.length) return h('div', { class: 'stack', style: 'gap:14px' }, head, tiles);

  var top = Math.max.apply(null, score.runs.map(function (x) { return x.minutes; }).concat([1]));
  var PLOT = 148;
  var px = function (m) { return m > 0 ? Math.max(2, Math.round((m / top) * PLOT)) : 0; };
  var cols = [], changes = score.changes.slice().sort(function (a, b) { return a.at - b.at; }), ci = 0;
  var flag = function (list) {
    return h('div', { class: 'tu-change', title: 'Changed: ' + list.map(function (c) { return c.title; }).join('; ') }, h('span', { text: list.length > 1 ? list.length + ' changes' : 'Changed' }));
  };
  score.runs.forEach(function (x) {
    var here = [];
    while (ci < changes.length && changes[ci].at <= x.at) here.push(changes[ci++]);
    if (here.length) cols.push(flag(here));
    var mark = TUNING_MARKS[x.result];
    var said = '#' + x.number + ' · ' + mark[1] + (x.why ? ' (' + x.why + ')' : '') + ' · ' + minsText(x.minutes) + ', ' + minsText(x.waiting) + ' of it waiting';
    cols.push(h('button', { type: 'button', class: 'tu-col', 'aria-label': said + '. Open the run.', onclick: function () { onRun(x.id); } },
      h('span', { class: 'tu-tip' }, h('b', { text: '#' + x.number + ' · ' + mark[1] }), h('span', { text: x.title }), x.why ? h('span', { text: x.why }) : null, h('span', { text: minsText(x.working) + ' working · ' + minsText(x.waiting) + ' waiting' })),
      h('span', { class: 'tu-bars' }, x.waiting > 0 ? h('span', { class: 'tu-bar wait', style: 'height:' + px(x.waiting) + 'px' }) : null, h('span', { class: 'tu-bar work', style: 'height:' + px(x.working) + 'px' })),
      h('span', { class: 'tu-mark ' + x.result, 'aria-hidden': 'true', text: mark[0] })));
  });
  if (ci < changes.length) cols.push(flag(changes.slice(ci)));
  // A flag's words run right from its line; in the right half they run left
  // instead, so a change after the newest run stays inside the chart.
  cols.forEach(function (c, i) { if (c.classList.contains('tu-change') && i >= cols.length / 2) c.classList.add('flip'); });
  var chart = h('div', { class: 'stack', style: 'gap:8px;min-width:0' },
    h('div', { class: 'row tu-subhead', style: 'justify-content:space-between;gap:8px;align-items:baseline' },
      h('span', { text: 'Its last ' + plural(score.runs.length, 'run', 'runs') + ', oldest to newest' }),
      h('span', { class: 'tu-top', text: 'tallest ' + minsText(top) })),
    h('div', { class: 'tu-plot' }, h('div', { class: 'tu-cols' }, cols)),
    h('div', { class: 'tu-legend' },
      h('span', null, h('i', { class: 'tu-key work' }), 'Working'), h('span', null, h('i', { class: 'tu-key wait' }), 'Waiting between steps'),
      ['good', 'rough', 'failed'].map(function (k) { return h('span', null, h('b', { class: 'tu-mark ' + k, 'aria-hidden': 'true', text: TUNING_MARKS[k][0] }), TUNING_MARKS[k][1]); })),
    h('p', { class: 'faint', style: 'margin:0;font-size:12px', text: 'Ran clean means it finished, no tool was refused and nobody marked it not useful. It doesn’t check the answer was right: your ratings do that.' }));

  var waiting = r.medianWaiting;
  var rows = (waiting > 0 ? [{ id: 'Waiting between steps', minutes: waiting, wait: true }] : []).concat(score.steps);
  var widest = Math.max.apply(null, rows.map(function (x) { return x.minutes; }).concat([0.1]));
  var where = h('div', { class: 'stack', style: 'gap:8px;min-width:0' },
    h('div', { class: 'tu-subhead', text: 'Where the time goes' }),
    rows.length ? h('div', { class: 'stack', style: 'gap:9px' }, rows.map(function (x) {
      return h('div', { class: 'tu-steprow' }, h('div', { class: 'row', style: 'justify-content:space-between;gap:8px;flex-wrap:nowrap;font-size:13px' }, h('span', { style: 'overflow-wrap:anywhere', text: x.id }), h('span', { class: 'muted', style: 'flex:none;font-variant-numeric:tabular-nums', text: minsText(x.minutes) })),
        h('div', { class: 'tu-track' }, h('div', { class: 'tu-fill' + (x.wait ? ' wait' : ''), style: 'width:' + Math.max(2, Math.round((x.minutes / widest) * 100)) + '%' })));
    })) : h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: 'No finished steps yet.' }),
    h('p', { class: 'faint', style: 'margin:0;font-size:12px', text: 'Typical minutes over its last runs. Long waits usually mean a step is asking for approval.' }));

  var table = h('details', { class: 'tu-held' }, h('summary', { text: 'See the runs as a table' }),
    h('div', { style: 'overflow-x:auto;margin-top:8px' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, ['Run', 'Result', 'Took', 'Working', 'Waiting', 'Why'].map(function (t) { return h('th', { text: t }); }))),
      h('tbody', null, score.runs.slice().reverse().map(function (x) {
        return h('tr', null, h('td', { text: '#' + x.number + ' ' + x.title }), h('td', { text: TUNING_MARKS[x.result][1] }), h('td', { text: minsText(x.minutes) }), h('td', { text: minsText(x.working) }), h('td', { text: minsText(x.waiting) }), h('td', { text: x.why || '' }));
      })))));
  return h('div', { class: 'stack', style: 'gap:16px' }, head, tiles, h('div', { class: 'tu-charts' }, chart, where), table);
}

// Tuning: say what's wrong, see what its work shows, change how it works,
// and try a change on a past job before keeping it. Its manager or an admin.
var REVIEW_AREA_NAMES = { job: 'Its job', flow: 'How it works', notes: 'What it knows', app: 'An app’s guide', tool: 'A tool' };
/// opts.only 'suggestions': just the latest review's open suggestions, to
/// show on Job beside the text they change. Nothing when there are none.
function tuningView(w, d, onJob, opts) {
  var path = '/api/workers/' + encodeURIComponent(w.id);
  var post = function (p, body) { return api('POST', path + p, body); };
  var data = null, shown = null;
  var complaint = h('textarea', { 'aria-label': 'What’s wrong', placeholder: 'The more you say, the better: “the answers are too technical for a sales rep”, “it marks things BLOCKED when it could have tried”. Leave it blank and it looks for what would help most.', style: 'min-height:112px;font-size:13.5px' });
  // Sent here from Setup → Tuning with what to change already said. Kept
  // until the review starts, so a redraw of the page doesn't lose it, and
  // shown with why, so it's clear what the box was filled in with.
  var asked = !(opts && opts.only) && state.tuneAsk && state.tuneAsk.workerId === w.id ? state.tuneAsk : null;
  if (asked) complaint.value = asked.text;
  var fromOrg = asked ? h('div', { class: 'msg warn', style: 'display:flex;flex-direction:column;gap:4px' },
    h('b', { text: 'From Setup → Tuning: ' + (asked.title || 'a suggested change') }),
    asked.why ? h('span', { style: 'font-size:13px', text: asked.why }) : null,
    h('span', { class: 'faint', style: 'font-size:12.5px', text: 'What to change is filled in below. Review its work to draft the change and try it on a past run.' })) : null;
  var go = h('button', { class: 'btn go', text: 'Review its work' });
  // Enter reviews, as the conversation box sends. Shift or Cmd+Enter is a new line.
  // Only with something written: a blank box's review is the button's to start.
  complaint.onkeydown = function (e) {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      var at = complaint.selectionStart;
      complaint.setRangeText('\n', at, complaint.selectionEnd, 'end');
      return;
    }
    if (e.shiftKey || !complaint.value.trim() || go.disabled) return;
    e.preventDefault();
    go.click();
  };
  var said = h('div');
  var past = h('div');
  var results = h('div', { class: 'stack', style: 'gap:14px', 'aria-live': 'polite' }, thinking('Loading…'));
  var board = h('div', null, thinking('Loading…'));
  var watch = h('input', { type: 'checkbox', checked: true });
  var watchOff = h('p', { class: 'faint', hidden: true, style: 'margin:8px 0 0;font-size:12.5px', text: 'It’s off for the whole org. An admin can turn it on under Setup → Hiring.' });
  watch.onchange = function () { post('/update', { patch: { tuningWatch: watch.checked } }); };
  // Looking back over its conversations: what it could remember, each for
  // its manager or an admin to keep or drop, with its own switch.
  var lookOn = h('input', { type: 'checkbox', checked: true });
  var lookNow = h('button', { class: 'btn', text: 'Look back now' });
  var lookOut = h('div', { 'aria-live': 'polite' });
  var lookList = h('div', { class: 'stack', style: 'gap:0' });
  var lookWhen = h('span', { class: 'faint', style: 'font-size:12.5px' });
  var lookOrgOff = false;
  var drawLook = function (lb) {
    lb = lb || { on: true, can: false, waiting: [] };
    lookOn.checked = lb.on !== false;
    lookNow.hidden = !lb.can;
    lookOrgOff = lb.orgOff === true;
    lookWhen.textContent = (lookOrgOff ? 'Looking back on its own is off for the whole org. An admin can turn it on under Setup → Hiring. ' : '') + (lb.at ? 'Last looked ' + when(lb.at) + '.' : '');
    var waiting = lb.waiting || [];
    lookList.replaceChildren.apply(lookList, waiting.length ? waiting.map(function (n) {
      var decide = function (button, keeping) {
        var restore = busy(button, keeping ? 'Keeping…' : 'Dropping…');
        post('/journal/suggested', { entryId: n.id, keep: keeping }).then(function (r) {
          restore();
          if (r.ok === false) { lookOut.replaceChildren(msg(r)); return; }
          lookOut.replaceChildren(msg(r, keeping ? 'Kept. It reads this from its next turn.' : 'Not kept.'));
          load();
        });
      };
      var keep = h('button', { class: 'btn small', text: 'Keep it', onclick: function () { decide(keep, true); } });
      var drop = h('button', { class: 'btn small quiet', text: 'Don’t keep it', onclick: function () { decide(drop, false); } });
      return h('div', { class: 'stack', style: 'gap:6px;padding:10px 0;border-top:1px solid rgba(127,127,127,.25)' },
        h('span', { style: 'font-size:13.5px', text: n.note }),
        h('div', { class: 'row', style: 'gap:8px;align-items:center' }, keep, drop, h('span', { class: 'faint', style: 'font-size:12.5px', text: when(n.at) })));
    }) : [h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: 'Nothing is waiting.' })]);
  };
  lookOn.onchange = function () {
    lookOn.disabled = true;
    post('/update', { patch: { lookBack: lookOn.checked } }).then(function (x) {
      lookOn.disabled = false;
      if (x.ok === false) { lookOn.checked = !lookOn.checked; lookOut.replaceChildren(msg(x)); return; }
      lookOut.replaceChildren(msg(x, !lookOn.checked ? 'Off. Its conversations aren’t read.' : lookOrgOff ? 'On for this worker, but looking back is off for the whole org, so it won’t run on its own.' : 'On. It looks back once a week.'));
    });
  };
  lookNow.onclick = function () {
    var restore = busy(lookNow, 'Reading its conversations…');
    post('/journal/lookback', {}).then(function (x) {
      restore();
      if (x.ok === false) { lookOut.replaceChildren(msg(x)); return; }
      var found = (x.suggested || []).length;
      lookOut.replaceChildren(msg(x, !x.read ? 'Nobody came back to it in a conversation in the last month, so there was nothing to read.'
        : !found ? 'Read ' + x.read + ' ' + plural(x.read, 'conversation', 'conversations') + '. Nothing worth keeping.'
        : 'Found ' + found + '. Keep or drop each below.'));
      load();
    });
  };

  // Kept on the server, and the scoreboard then marks the change.
  var mark = function (s, st) {
    s.state = st;
    // Changed here, so it stays in view with its Undo.
    s.here = true;
    if (st === 'applied') s.impact = { kind: 'waiting', needs: 3 };
    if (!shown) return;
    post('/reviews/' + encodeURIComponent(shown.id) + '/suggestions/' + encodeURIComponent(s.id), { state: st }).then(function () {
      if (st !== 'applied') return;
      api('GET', path + '/tuning').then(function (y) { if (y.ok !== false) { data = y; fill(board, y.score ? tuningBoard(y.score, openRun) : null); } });
    });
  };
  var done = function (s, text) { s.note = text; mark(s, 'applied'); drawResults(); };

  // Try a version of a flow on a past job, and show how it went.
  var tryBox = function (flowId, yaml) {
    var runs = ((data && data.runs) || []).filter(function (r) { return r.flowId === flowId; });
    if (!runs.length) runs = (data && data.runs) || [];
    var pick = h('select', { 'aria-label': 'A past job to try this on' }, runs.map(function (r) { return h('option', { value: r.id, text: '#' + r.number + ' · ' + r.title + ' · ' + r.outcome }); }));
    var tryIt = h('button', { class: 'btn', text: 'Try it on this job' });
    var trial = h('div', { class: 'stack', style: 'gap:12px', 'aria-live': 'polite' });
    tryIt.onclick = function () {
      if (!pick.value) return;
      var r = busy(tryIt, 'Starting…');
      trial.replaceChildren(thinking('Starting a test run…'));
      post('/tuning/try', { flowId: flowId, yaml: yaml, runId: pick.value }).then(function (t) {
        r();
        if (t.ok === false) { trial.replaceChildren(msg(t)); return; }
        var poll = function () {
          if (!trial.isConnected) return;
          api('GET', path + '/tuning/try/' + encodeURIComponent(t.orchestrationId) + '?before=' + encodeURIComponent(pick.value)).then(function (u) {
            if (!trial.isConnected) return;
            if (u.ok === false) { trial.replaceChildren(msg(u)); return; }
            drawTrial(trial, u);
            if (!u.done) setTimeout(poll, 5000);
          });
        };
        trial.replaceChildren(thinking('The test run has started. It can take as long as the job did.'));
        setTimeout(poll, 4000);
      });
    };
    return {
      trial: trial,
      box: h('div', { class: 'stack', style: 'gap:8px' },
        h('div', { class: 'tu-head', text: 'Try it first' }),
        runs.length
          ? h('div', { class: 'stack', style: 'gap:8px' },
              h('div', { class: 'tu-tryrow' }, pick, tryIt),
              h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'It runs this version on that job. Nothing is posted: a call that would update a ticket or message someone is refused, and shown here for you to read. The app being tested isn’t protected, so a test can change data there, as the real run could. It uses budget like any run.' }))
          : h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: 'It has no past jobs to try this on yet.' }),
        trial)
    };
  };

  // All the open suggestions together: one rewrite per thing they change, in
  // one preview, and one save. App guides and tools are left for a person.
  var allBox = h('div', { class: 'stack', style: 'gap:12px' });
  var openAll = function (b) {
    var open = shown.suggestions.filter(function (s) { return !s.state; });
    var asked = function (list) { return list.map(function (s) { return '- ' + s.change; }).join('\n'); };
    var flows = {};
    open.forEach(function (s) { if (s.area === 'flow') (flows[s.flowId] = flows[s.flowId] || []).push(s); });
    var job = open.filter(function (s) { return s.area === 'job'; });
    var notes = open.filter(function (s) { return s.area === 'notes'; });
    var byHand = open.filter(function (s) { return s.area === 'app' || s.area === 'tool'; });
    var restore = busy(b, 'Writing the changes…');
    allBox.replaceChildren(thinking('Writing all the changes in. This can take a minute.'));
    var saves = [], parts = [], problems = [];
    var chain = Promise.resolve();
    if (job.length) chain = chain.then(function () {
      return post('/suggest-job', { ask: asked(job) }).then(function (x) {
        if (x.ok === false) { problems.push('Its job: ' + x.error); return; }
        var ta = h('textarea', { 'aria-label': w.name + '’s job with these changes', style: 'min-height:280px;font-size:13.5px;line-height:1.55' });
        ta.value = x.job;
        parts.push(h('div', { class: 'tu-head', text: 'Its job' }), ta);
        saves.push({ label: 'its job', list: job, note: 'Changed. It plans from this from its next run.', run: function () {
          return post('/update', { patch: { jobDescription: ta.value } }).then(function (y) { if (y.ok !== false) onJob(ta.value.trim()); return y; });
        } });
      });
    });
    Object.keys(flows).forEach(function (id) {
      chain = chain.then(function () {
        return post('/how-it-works/suggest', { flowId: id, ask: asked(flows[id]) }).then(function (x) {
          if (x.ok === false) { problems.push('How it works: ' + x.error); return; }
          parts.push(h('div', { class: 'tu-head', text: 'How it works' }),
            h('ul', { style: 'margin:0;padding-left:18px;font-size:13.5px' }, (x.changes || []).map(function (c) { return h('li', { text: c }); })),
            flowStepList(x.steps), tryBox(id, x.yaml).box);
          saves.push({ label: 'how it works', list: flows[id], note: 'Changed. It’s in its History.', run: function () { return post('/how-it-works', { flowId: id, yaml: x.yaml, everyone: false }); } });
        });
      });
    });
    chain.then(function () {
      restore();
      if (notes.length) {
        var ta = h('textarea', { 'aria-label': 'What ' + w.name + ' knows', style: 'min-height:200px;font-size:13px' });
        ta.value = (d.knowledge && d.knowledge.body ? d.knowledge.body + '\n\n' : '') + notes.map(function (s) { return s.change; }).join('\n\n');
        // It has to fit: it reads all of it every run, and a save over the
        // limit is refused.
        var room = h('span', { class: 'faint', style: 'font-size:12.5px' });
        var count = function () {
          var n = ta.value.trim().length;
          room.textContent = n.toLocaleString() + ' of 10,000 characters' + (n > 10000 ? ': cut ' + (n - 10000).toLocaleString() + ' before saving' : '');
          room.style.color = n > 10000 ? 'var(--bad)' : '';
        };
        ta.oninput = count;
        count();
        parts.push(h('div', { class: 'tu-head', text: 'What it knows' }), ta, room);
        saves.push({ label: 'what it knows', list: notes, note: 'Changed. It reads this before its next run.', run: function () {
          return post('/knowledge', { body: ta.value }).then(function (y) { if (y.ok !== false && d.knowledge) d.knowledge.body = ta.value; return y; });
        } });
      }
      var out = h('div', { 'aria-live': 'polite', class: 'stack', style: 'gap:6px' });
      var savesCount = function () { return saves.reduce(function (n, x) { return n + x.list.length; }, 0); };
      var save = h('button', { class: 'btn go', text: 'Save all ' + plural(savesCount(), 'change', 'changes') });
      save.disabled = !saves.length;
      save.onclick = function () {
        var r = busy(save, 'Saving…');
        out.replaceChildren();
        var left = saves.slice(), failed = 0, done = [];
        var next = function () {
          var one = left.shift();
          if (!one) {
            r();
            if (!failed) allBox.replaceChildren();
            else {
              // What went through is done: another press only tries the rest.
              if (done.length) out.insertBefore(msg({}, 'Saved ' + done.join(' and ') + '.'), out.firstChild);
              save.textContent = 'Save the remaining ' + plural(savesCount(), 'change', 'changes');
            }
            drawResults();
            return;
          }
          one.run().then(function (y) {
            if (y.ok === false) { failed++; out.appendChild(msg({ ok: false, error: one.label.charAt(0).toUpperCase() + one.label.slice(1) + ': ' + y.error })); }
            else {
              one.list.forEach(function (s) { s.note = one.note; mark(s, 'applied'); });
              done.push(one.label);
              saves.splice(saves.indexOf(one), 1);
            }
            next();
          });
        };
        next();
      };
      var bits = [h('p', { style: 'margin:0;font-size:13.5px', text: 'Everything below is written in, and nothing is saved yet. Read it over, change anything, and save.' })];
      problems.forEach(function (t) { bits.push(h('div', { class: 'msg err', text: t + ' That one is left as it was, so try it on its own.' })); });
      bits = bits.concat(parts);
      if (byHand.length) bits.push(h('div', { class: 'tu-head', text: 'These need you' }), h('ul', { style: 'margin:0;padding-left:18px;font-size:13.5px' }, byHand.map(function (s) { return h('li', { text: s.title + ': use its own button below.' }); })));
      bits.push(h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, save, h('button', { class: 'btn quiet', text: 'Cancel', onclick: function () { allBox.replaceChildren(); } })), out);
      allBox.replaceChildren(h('article', { class: 'wr-item all' }, bits));
    });
  };

  // A change to its steps: what would change, then try it on a past job.
  var openFlow = function (s, b, slot) {
    var restore = busy(b, 'Writing the change…');
    post('/how-it-works/suggest', { flowId: s.flowId, ask: s.change }).then(function (x) {
      restore();
      if (x.ok === false) { slot.replaceChildren(msg(x)); return; }
      b.hidden = true;
      var tester = tryBox(s.flowId, x.yaml);
      var trial = tester.trial;
      var use = h('button', { class: 'btn go', text: 'Use this' });
      var more = h('button', { class: 'btn', text: 'Say what’s still wrong', onclick: function () { complaint.focus(); complaint.scrollIntoView({ behavior: 'smooth', block: 'center' }); } });
      use.onclick = function () {
        var r = busy(use, 'Saving…');
        post('/how-it-works', { flowId: s.flowId, yaml: x.yaml, everyone: false }).then(function (y) {
          r();
          if (y.ok === false) { trial.replaceChildren(msg(y)); return; }
          done(s, y.copied ? 'Changed, as its own copy: other workers run this flow too. It’s in its History.' : 'Changed. It’s in its History.');
        });
      };
      slot.replaceChildren(
        h('div', { class: 'tu-head', text: 'What would change' }),
        h('ul', { style: 'margin:0;padding-left:18px;font-size:13.5px' }, (x.changes || []).map(function (c) { return h('li', { text: c }); })),
        flowStepList(x.steps),
        tester.box,
        h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, use, more));
    });
  };

  var drawTrial = function (box, u) {
    var row = function (r, title, cls) {
      return h('div', { class: 'tu-side ' + cls },
        h('b', { text: title }),
        r ? h('dl', { class: 'tu-facts' },
              h('dt', { text: 'Result' }), h('dd', { text: r.outcome }),
              h('dt', { text: 'Took' }), h('dd', { text: r.minutes + ' min, ' + r.waitedMinutes + ' idle' }),
              h('dt', { text: 'Tools refused' }), h('dd', { text: String(r.refused) }),
              h('dt', { text: 'Other errors' }), h('dd', { text: String(r.errors) }))
          : h('span', { class: 'faint', text: 'Still running…' }));
    };
    var parts = [h('div', { class: 'tu-compare' }, row(u.before, u.before ? 'Before · run #' + u.before.number : 'Before', ''), row(u.done ? u.after : null, 'With this change', 'after'))];
    if (!u.done) parts.push(thinking(u.status || 'Running…'));
    if (u.error) parts.push(h('div', { class: 'msg err', text: u.error }));
    if ((u.held || []).length) parts.push(h('details', { class: 'tu-held', open: true }, h('summary', { text: 'Held back: ' + plural(u.held.length, 'call', 'calls') + ' it would have made' }),
      h('div', { class: 'stack', style: 'gap:8px;margin-top:8px' }, u.held.map(function (x) { return h('div', { class: 'stack', style: 'gap:3px' }, h('code', { text: x.tool }), h('pre', { class: 'tu-pre', text: x.input })); }))));
    if (u.output) parts.push(h('details', { class: 'tu-held' }, h('summary', { text: 'What it said at the end' }), h('p', { style: 'margin:8px 0 0;font-size:13px;white-space:pre-wrap', text: u.output })));
    box.replaceChildren.apply(box, parts);
  };

  var openJob = function (s, b, slot) {
    var restore = busy(b, 'Rewriting…');
    post('/suggest-job', { ask: s.change }).then(function (x) {
      restore();
      if (x.ok === false) { slot.replaceChildren(msg(x)); return; }
      b.hidden = true;
      var ta = h('textarea', { 'aria-label': w.name + '’s job with this change', style: 'min-height:320px;font-size:13.5px;line-height:1.55' });
      ta.value = x.job;
      var save = h('button', { class: 'btn go', text: 'Save the job' });
      save.onclick = function () {
        var r = busy(save, 'Saving…');
        post('/update', { patch: { jobDescription: ta.value } }).then(function (y) {
          r();
          if (y.ok === false) { slot.appendChild(msg(y)); return; }
          onJob(ta.value.trim());
          done(s, 'Changed. It plans from this from its next run.');
        });
      };
      var diff = h('div');
      fill(diff, diffLines(d.jobDescription, ta.value));
      ta.addEventListener('input', function () { fill(diff, diffLines(d.jobDescription, ta.value)); });
      slot.replaceChildren(h('div', { class: 'tu-head', text: 'Its job with this worked in. Read it over, then save.' }),
        h('details', { open: true, class: 'jd-row' }, h('summary', null, h('b', { text: 'What changes in its job' })), diff),
        h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'Only its job changes. How it works and what it knows stay as they are.' }),
        ta, h('div', { class: 'row', style: 'gap:8px' }, save));
    });
  };

  var openNotes = function (s, b, slot) {
    b.hidden = true;
    var ta = h('textarea', { 'aria-label': 'What ' + w.name + ' knows', style: 'min-height:260px;font-size:13px' });
    ta.value = (d.knowledge && d.knowledge.body ? d.knowledge.body + '\n\n' : '') + s.change;
    var save = h('button', { class: 'btn go', text: 'Save the notes' });
    save.onclick = function () {
      var r = busy(save, 'Saving…');
      post('/knowledge', { body: ta.value }).then(function (y) {
        r();
        if (y.ok === false) { slot.appendChild(msg(y)); return; }
        if (d.knowledge) d.knowledge.body = ta.value;
        done(s, 'Changed. It reads this before its next run. A weekly refresh can reword it: set it to Don’t refresh on the Job tab to keep it as written.');
      });
    };
    slot.replaceChildren(h('div', { class: 'tu-head', text: 'Added to the end of its notes. Edit it if you like, then save.' }), ta, h('div', { class: 'row', style: 'gap:8px' }, save));
  };

  // How its runs have gone since a change went in.
  var changeImpact = function (m) {
    if (!m) return null;
    var word = { better: ['↗', 'Looks like it helped', 'ok'], worse: ['↘', 'Looks like it made things worse', 'bad'], same: ['→', 'No clear change', 'flat'] }[m.kind];
    if (!word) return h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: m.kind === 'waiting' ? 'Too soon to tell: it needs ' + plural(m.needs, 'more run', 'more runs') + ' since this change.' : 'Not enough runs before this change to compare.' });
    return h('div', { class: 'tu-impact ' + word[2] }, h('b', { text: word[0] + ' ' + word[1] }),
      h('span', { class: 'muted', style: 'font-size:13px', text: m.line }));
  };

  // The test run beside the job it was tried on. Once real runs since the
  // change have a verdict (settled), that is the better evidence: this
  // folds away beneath it.
  var testedLine = function (t, settled) {
    var res = t.result;
    if (!res) return h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'overgo is trying this on a past job now.' });
    if (res.error || !res.after) return h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'overgo tried this on a past job, but the test didn’t finish: ' + (res.error || 'no result') });
    var stopped = function (o) { return o === 'aborted' || o === 'failed'; };
    var compare = h('div', { class: 'tu-compare' },
      [[res.before, res.before ? 'Before · run #' + res.before.number : 'Before', ''], [res.after, 'With this fix · test run', 'after']].map(function (x) {
        if (!x[0]) return null;
        var facts = [h('dt', { text: 'Result' }), h('dd', { text: x[0].outcome }),
          h('dt', { text: 'Took' }), h('dd', { text: x[0].minutes + ' min' + (stopped(x[0].outcome) ? ', then stopped' : '') }),
          h('dt', { text: 'Tools refused' }), h('dd', { text: String(x[0].refused) })];
        if (x[0].held) facts.push(h('dt', { text: 'Held back' }), h('dd', { text: x[0].held + ' (a test changes nothing outside)' }));
        return h('div', { class: 'tu-side ' + x[2] }, h('b', { text: x[1] }), h('dl', { class: 'tu-facts' }, facts));
      }));
    var longer = res.before && stopped(res.before.outcome) && !stopped(res.after.outcome) && res.after.minutes > res.before.minutes
      ? h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'Run #' + res.before.number + ' was quicker only because it stopped. With the fix it saw the job through.' })
      : null;
    if (!settled) return longer ? h('div', { class: 'stack', style: 'gap:6px' }, compare, longer) : compare;
    return h('details', { class: 'tu-held' }, h('summary', { text: 'The test run, before it went in' }),
      h('div', { class: 'stack', style: 'gap:6px;margin-top:8px' }, compare, longer));
  };

  var drawSuggestion = function (s) {
    var slot = h('div', { class: 'stack', style: 'gap:10px' });
    var actions = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' });
    if (s.state === 'applied') {
      actions.appendChild(h('span', { class: 'tag go', text: s.note || 'Changed.' }));
      if (s.area === 'job' || s.area === 'flow' || s.area === 'notes') {
        var undo = h('button', { class: 'btn small', text: 'Undo' });
        undo.onclick = function () {
          var r = busy(undo, 'Undoing…');
          post('/reviews/' + encodeURIComponent(shown.id) + '/suggestions/' + encodeURIComponent(s.id) + '/undo', {}).then(function (y) {
            r();
            if (y.ok === false) { slot.replaceChildren(msg(y)); return; }
            s.state = 'dismissed';
            load();
          });
        };
        actions.appendChild(undo);
      }
    } else {
      // The fix overgo tried by itself: this very version can be used.
      if (s.tested && s.tested.result && !s.tested.result.error && s.area === 'flow') {
        var useTested = h('button', { class: 'btn go', text: 'Use the tested fix' });
        useTested.onclick = function () {
          var r = busy(useTested, 'Saving…');
          post('/how-it-works', { flowId: s.flowId, yaml: s.tested.yaml, everyone: false }).then(function (y) {
            r();
            if (y.ok === false) { slot.replaceChildren(msg(y)); return; }
            done(s, y.copied ? 'Changed, as its own copy: other workers run this flow too.' : 'Changed. It’s in its History.');
          });
        };
        actions.appendChild(useTested);
      }
      var open = { flow: openFlow, job: openJob, notes: openNotes }[s.area];
      if (open) {
        var b = h('button', { class: 'btn', text: s.area === 'flow' ? 'See the change' : s.area === 'job' ? 'Rewrite the job' : 'Add to its notes' });
        b.onclick = function () { open(s, b, slot); };
        actions.appendChild(b);
      } else if (s.area === 'app' && state.me.admin) {
        actions.appendChild(h('a', { class: 'btn', href: '#setup/systems', text: 'Open Apps to test' }));
      } else if (s.area === 'tool') {
        actions.appendChild(h('button', { class: 'btn', text: 'Open its tools', onclick: function () { state.workerTab = 'settings'; state.settingsSection = 'access'; render(); } }));
      }
      if (s.area === 'app' || s.area === 'tool') actions.appendChild(h('button', { class: 'btn', text: 'Mark done', onclick: function () { done(s, 'Marked done.'); } }));
      actions.appendChild(h('button', { class: 'btn quiet', text: 'Dismiss', onclick: function () { mark(s, 'dismissed'); drawResults(); } }));
    }
    return h('article', { class: 'wr-item' + (s.state === 'applied' ? ' done' : '') },
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' }, h('b', { text: s.title }), h('span', { class: 'tag', text: REVIEW_AREA_NAMES[s.area] }), s.speed ? h('span', { class: 'tag', text: 'Speed' }) : null,
        s.runs.length ? h('span', { class: 'faint', style: 'font-size:12.5px;margin-left:auto', text: 'Seen in run' + (s.runs.length === 1 ? ' ' : 's ') + s.runs.map(function (n) { return '#' + n; }).join(', ') }) : null),
      s.why ? h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: s.why }) : null,
      h('p', { class: 'wr-change', text: s.change }),
      s.tested ? testedLine(s.tested, s.state === 'applied' && s.impact && /^(better|worse|same)$/.test(s.impact.kind)) : null,
      actions, s.state === 'applied' ? changeImpact(s.impact) : null, slot);
  };

  var drawSignals = function () {
    var n = (data && data.signals) || { notUseful: 0, refused: 0, longestIdle: 0, longestMinutes: 0, runs: 0 };
    return h('div', { class: 'tu-signals' }, [
      [String(n.notUseful), n.notUseful === 1 ? 'answer marked not useful' : 'answers marked not useful'],
      [String(n.refused), 'tools refused, in ' + plural(n.runs, 'run', 'runs')],
      [n.longestIdle + ' min', 'idle in its longest run, of ' + n.longestMinutes + ' min']
    ].map(function (x) { return h('div', { class: 'tu-signal' }, h('div', { class: 'v', text: x[0] }), h('div', { class: 'muted', style: 'font-size:12.5px', text: x[1] })); }));
  };

  var drawResults = function () {
    var parts = [];
    if (shown) {
      var left = shown.suggestions.filter(function (s) { return s.state !== 'dismissed'; });
      if (shown.auto) parts.push(h('div', { class: 'msg', text: 'overgo looked into this by itself because ' + shown.auto + '. Nothing changes until you apply it.' }));
      parts.push(h('p', { style: 'margin:0;font-size:15px;line-height:1.55', text: shown.summary || 'Here’s what it found.' }));
      parts.push(h('span', { class: 'faint', style: 'font-size:12.5px', text: when(shown.at) + (shown.complaint ? ' · You said: “' + shown.complaint.slice(0, 160) + '”' : '') + ' · ' + plural(shown.looked.runs, 'run', 'runs') + ' and ' + plural(shown.looked.answers, 'answer', 'answers') + ' read. Nothing changes until you apply it.' }));
      parts.push(drawSignals());
      var applicable = shown.suggestions.filter(function (s) { return !s.state && (s.area === 'job' || s.area === 'flow' || s.area === 'notes'); });
      if (applicable.length > 1) {
        var allBtn = h('button', { class: 'btn go', text: 'Review all ' + applicable.length + ' together' });
        allBtn.onclick = function () { openAll(allBtn); };
        parts.push(h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' }, allBtn, h('span', { class: 'faint', style: 'font-size:12.5px', text: 'See them written in, then save them with one click.' })));
      }
      parts.push(allBox);
      parts = parts.concat(left.length ? left.map(drawSuggestion) : [h('p', { class: 'muted', style: 'margin:0', text: shown.suggestions.length ? 'That’s all of them.' : 'It didn’t find anything worth changing. Say what’s wrong if you’ve seen something.' })]);
    } else {
      parts.push(drawSignals());
      parts.push(h('p', { class: 'muted', style: 'margin:0', text: 'No review yet. Say what’s wrong, or just press Review its work.' }));
    }
    results.replaceChildren.apply(results, parts);
  };

  var drawSide = function () {
    var list = (data && data.said) || [];
    said.replaceChildren.apply(said, list.length
      ? list.map(function (x) { return h('div', { class: 'tu-said' }, h('span', { style: 'font-size:13.5px', text: x.text }), h('span', { class: 'faint', style: 'font-size:12px', text: x.who + ' · ' + when(x.at) })); })
      : [h('p', { class: 'muted', style: 'margin:0;padding:14px 18px;font-size:13.5px', text: 'Nothing yet. A thumbs-down on an answer asks what was wrong, and it shows up here.' })]);
    var rs = (data && data.reviews) || [];
    past.replaceChildren.apply(past, rs.length
      ? rs.map(function (r) {
          var on = shown && shown.id === r.id;
          var kept = r.suggestions.filter(function (s) { return s.state === 'applied'; }).length;
          return h('button', { class: 'tu-past' + (on ? ' on' : ''), 'aria-pressed': on ? 'true' : 'false', onclick: function () { shown = r; allBox.replaceChildren(); drawSide(); drawResults(); } },
            h('span', { text: when(r.at) + (r.auto ? ' · by overgo' : '') }), h('span', { class: 'faint', style: 'font-size:12.5px', text: plural(r.suggestions.length, 'suggestion', 'suggestions') + (kept ? ', ' + kept + ' applied' : '') }));
        })
      : [h('p', { class: 'muted', style: 'margin:0;padding:14px 18px;font-size:13.5px', text: 'None yet.' })]);
  };

  var load = function () {
    api('GET', path + '/tuning').then(function (x) {
      if (x.ok === false) { results.replaceChildren(msg(x)); return; }
      data = x;
      shown = (x.reviews || [])[0] || null;
      fill(board, x.score ? tuningBoard(x.score, openRun) : null);
      watch.checked = x.watching !== false;
      watch.disabled = x.orgWatching === false;
      watchOff.hidden = x.orgWatching !== false;
      drawLook(x.lookBack);
      drawSide(); drawResults();
    });
  };

  go.onclick = function () {
    if (asked && state.tuneAsk === asked) state.tuneAsk = null;
    if (fromOrg) fromOrg.remove();
    var restore = busy(go, 'Reading its work…');
    results.replaceChildren(thinking('Reading its recent runs and answers. This can take a minute or two.'));
    post('/review', { complaint: complaint.value }).then(function (x) {
      restore();
      if (x.ok === false) { results.replaceChildren(msg(x)); return; }
      complaint.value = '';
      api('GET', path + '/tuning').then(function (y) {
        if (y.ok !== false) { data = y; fill(board, y.score ? tuningBoard(y.score, openRun) : null); }
        shown = (data.reviews || []).filter(function (r) { return r.id === x.id; })[0] || x;
        drawSide(); drawResults();
      });
    });
  };
  if (opts && opts.only === 'suggestions') {
    var only = h('div', { class: 'stack', style: 'gap:12px' });
    only.hidden = true;
    drawSide = function () {};
    drawResults = function () {
      var open = shown ? shown.suggestions.filter(function (s) { return !s.state || (s.here && s.state === 'applied'); }) : [];
      only.hidden = !open.length;
      only.replaceChildren.apply(only, open.length ? [h('div', { class: 'stack', style: 'gap:2px' },
        h('h3', { class: 'section-title', style: 'margin:0', text: plural(open.length, 'Suggested change', 'Suggested changes') }),
        h('span', { class: 'faint', style: 'font-size:12.5px', text: 'From a review of its runs, ' + when(shown.at) + '. Nothing changes until you apply one. The runs behind each, and how it’s doing, are on Performance.' }))].concat(open.map(drawSuggestion)) : []);
    };
    load();
    return only;
  }
  load();
  // Arrived with a suggestion: bring the box into view and ready to send.
  if (asked) setTimeout(function () { if (complaint.isConnected) { complaint.scrollIntoView({ block: 'center' }); complaint.focus(); } }, 0);
  return h('div', { class: 'stack', style: 'gap:20px' }, card('tuboard', 'How it’s doing', null, [board]), h('div', { class: 'tu-grid' },
    h('div', { class: 'stack', style: 'gap:18px;min-width:0' },
      card('tuwrong', 'What’s wrong?', null, [h('div', { class: 'stack', style: 'gap:10px' }, fromOrg, complaint, h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' }, go, h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Enter to review · Shift or ⌘+Enter for a new line' })))]),
      card('tusaid', 'What people said', null, [said], true),
      card('tupast', 'Reviews', null, [past], true),
      card('tuwatch', 'Watch for trouble', null, [h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;align-items:flex-start;font-size:13.5px' }, watch, h('span', { text: 'When its runs keep hitting trouble, overgo reviews them, tries a fix on a past job and tells you in Slack. At most once a week, and only runs from after it started watching count. It never applies a change by itself.' })), watchOff]),
      card('tulook', 'What it could remember', null, [h('div', { class: 'stack', style: 'gap:10px' },
        h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;align-items:flex-start;font-size:13.5px' }, lookOn, h('span', { text: 'Once a week, overgo reads the conversations where someone came back to it, for what it should have known: a name it was corrected on, something explained twice. What it finds waits here and goes to you in Slack. Nothing is kept unless you or an admin keeps it.' })),
        h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' }, lookNow, lookWhen),
        lookList, lookOut)])),
    h('div', { style: 'min-width:0' }, card('tufound', 'What its work shows', null, [results]))));
}

function howItWorksCard(w) {
  var body = h('div', { class: 'stack', style: 'gap:22px' }, thinking('Reading how it works…'));
  var block = function (f, many, canChange) {
    var box = h('div', { class: 'stack', style: 'gap:10px' });
    var out = h('div', { 'aria-live': 'polite', style: 'font-size:13px' });
    var proposal = h('div', { class: 'stack', style: 'gap:10px' });
    var pending = null;
    var tag = f.wrapUp ? ' · after a team’s work' : many && f.usual ? ' · its usual' : '';
    append(box, [h('div', { class: 'stack', style: 'gap:2px' },
        many ? h('b', { style: 'font-size:14px', text: f.name + tag }) : null,
        f.description ? h('p', { style: 'margin:0;font-size:13.5px;line-height:1.55;max-width:90ch', text: f.description }) : null,
        f.sharedWith.length ? h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Also run by ' + f.sharedWith.join(', ') + '.' }) : null),
      flowStepList(f.steps)]);
    if (!canChange) return box;
    var ask = h('input', { type: 'text', 'aria-label': 'What should change in ' + f.name, placeholder: 'Say what should change, e.g. “run the tests before you push”', style: 'flex:1;min-width:220px' });
    var rewrite = h('button', { class: 'btn', text: 'Rewrite it' });
    var clear = function () { pending = null; proposal.textContent = ''; };
    rewrite.onclick = function () {
      if (!ask.value.trim()) { ask.focus(); return; }
      var restore = busy(rewrite, 'Rewriting…');
      out.textContent = '';
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/how-it-works/suggest', { flowId: f.id, ask: ask.value, yaml: pending ? pending.yaml : undefined }).then(function (x) {
        restore();
        if (x.ok === false) { out.appendChild(msg(x)); return; }
        pending = x; ask.value = '';
        var everyone = null, share = null;
        if (f.sharedWith.length) {
          var mine = !f.othersNotYours.length;
          everyone = h('input', { type: 'checkbox' });
          everyone.disabled = !mine;
          share = h('div', { class: 'stack', style: 'gap:2px' },
            h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;font-size:13px' }, everyone, h('span', { text: 'Change it for ' + f.sharedWith.join(', ') + ' too' })),
            h('span', { class: 'faint', style: 'font-size:12.5px;padding-left:22px', text: mine ? 'Left unticked, ' + w.name + ' gets its own copy and the others keep theirs.' : 'Only their manager or an admin can change it for ' + f.othersNotYours.join(', ') + ', so ' + w.name + ' gets its own copy.' }));
        }
        var use = h('button', { class: 'btn go', text: 'Use this' });
        use.onclick = function () {
          var done = busy(use, 'Saving…');
          api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/how-it-works', { flowId: f.id, yaml: pending.yaml, everyone: !!(everyone && everyone.checked) }).then(function (r) {
            done();
            if (r.ok === false) { out.textContent = ''; out.appendChild(msg(r)); return; }
            load(r.copied ? 'Saved as ' + w.name + '’s own copy. Its next run works this way.' : 'Saved. Its next run works this way.');
          });
        };
        // The proposal against the steps shown above: what's new, what
        // changed, what goes. The full list of changes folds away.
        var was = {};
        f.steps.forEach(function (s) { was[s.id] = s; });
        var kept = {};
        x.steps.forEach(function (s) { if (was[s.id]) kept[s.id] = true; });
        var same = function (a, b) { return a.label === b.label && a.checkpoint === b.checkpoint && a.external === b.external && a.onlyIfChanged === b.onlyIfChanged && (a.tools || []).join() === (b.tools || []).join() && JSON.stringify(a.onFail || null) === JSON.stringify(b.onFail || null) && JSON.stringify(a.critic || null) === JSON.stringify(b.critic || null); };
        var mark = function (s) { var o = was[s.id]; return !o ? 'added' : same(o, s) ? '' : 'changed'; };
        var goneSteps = f.steps.filter(function (s) { return !kept[s.id]; });
        var list = flowStepList(x.steps, mark, goneSteps);
        var added = x.steps.filter(function (s) { return !was[s.id]; }).length, removed = goneSteps.length;
        var sum = [plural(x.steps.length, 'step', 'steps'), added ? added + ' new' : '', removed ? removed + ' taken out' : ''].filter(Boolean).join(' · ');
        fill(proposal, [h('div', { class: 'flow-draft' },
          h('div', { class: 'row', style: 'gap:10px' }, h('span', { class: 'label', text: 'Proposed' }), h('span', { class: 'faint', style: 'font-size:12.5px', text: sum })),
          list,
          x.notChanged ? h('div', { class: 'msg warn', text: 'Not changed: ' + x.notChanged.join(' ') }) : null,
          x.changes.length ? h('details', null, h('summary', { text: 'Every change (' + x.changes.length + ')' }),
            h('ul', { style: 'margin:8px 0 0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:13px' }, x.changes.map(function (c) { return h('li', { text: c }); }))) : null,
          share,
          h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, use, h('button', { class: 'btn quiet', text: 'Keep the old one', onclick: clear }),
            h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Say more above to change it further.' })))]);
      });
    };
    ask.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); rewrite.click(); } };
    append(box, [h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, ask, rewrite), out, proposal]);
    return box;
  };
  var load = function (note) {
    api('GET', '/api/workers/' + encodeURIComponent(w.id) + '/how-it-works').then(function (r) {
      body.textContent = '';
      if (r.ok === false) { body.appendChild(msg(r)); return; }
      if (note) body.appendChild(msg({}, note));
      if (!r.flows.length) { body.appendChild(h('p', { class: 'faint', text: 'It plans each piece of work as it comes.' })); return; }
      r.flows.forEach(function (f) { body.appendChild(block(f, r.flows.length > 1, r.canChange)); });
    }, function () { body.textContent = ''; body.appendChild(msg({ ok: false, error: 'Couldn’t read how it works.' })); });
  };
  load();
  return card('howh', 'How it works', null, [h('p', { class: 'faint', style: 'margin:0 0 16px;font-size:12.5px', text: 'The steps its work goes through. Anything that acts outside the server still asks first.' }), body]);
}

function knowsCard(w, d) {
  var k = d.knowledge || null;
  var out = h('div', { 'aria-live': 'polite', style: 'font-size:13px' });
  var learn = function (label) {
    return w.youManage ? h('button', { class: 'btn small' + (k ? '' : ' go'), text: label, onclick: function (e) {
      var restore = busy(e.target, 'Starting…');
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/learn', {}).then(function (x) { restore(); if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else render(); });
    } }) : null;
  };
  // Its buttons go in the card's header bar, where they're seen whatever
  // the notes' length; under them nobody found them.
  var body, actions = null;
  var bar = function (xs) { return h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;justify-content:flex-end' }, xs); };
  if (k && k.status === 'learning') {
    body = [h('p', { class: 'row', style: 'margin:0;gap:8px;font-size:13.5px' }, h('span', { class: 'livedot' }), 'Going through its tools, read only. A few minutes.')];
  } else if (!k || !k.body) {
    body = [h('p', { class: 'faint', style: 'font-size:13.5px;margin:0', text: (k && k.error ? 'Its last try didn’t finish: ' + k.error + ' ' : '') + 'It hasn’t been through its tools yet. Learning takes one read-only run: it finds the projects, statuses, people and places its job uses, and reads its notes before every run after.' })];
    actions = w.youManage ? bar([learn('Learn its tools')]) : null;
  } else {
    // Its notes are Markdown: drawn as such (md never inserts markup), at
    // full height, since they are this page's whole content.
    var text = h('div', { class: 'knows-body', style: 'font-size:13.5px;line-height:1.6;max-width:110ch;overflow-wrap:anywhere' }, md(k.body));
    var refresh = w.youManage ? h('select', { 'aria-label': 'Refresh', style: 'width:auto;font-size:12.5px' },
      h('option', { value: 'weekly', text: 'Refresh weekly', selected: k.refresh !== 'off' }), h('option', { value: 'off', text: 'Don’t refresh', selected: k.refresh === 'off' })) : null;
    if (refresh) refresh.onchange = function () { api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/knowledge', { refresh: refresh.value }); };
    var edit = w.youManage ? h('button', { class: 'btn small', text: 'Edit', onclick: function () {
      var ta = h('textarea', { style: 'min-height:260px;font-size:13px' }); ta.value = k.body;
      var save = h('button', { class: 'btn small go', text: 'Save' });
      save.onclick = function () {
        var restore = busy(save, 'Saving…');
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/knowledge', { body: ta.value }).then(function (x) { restore(); if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else render(); });
      };
      text.replaceWith(h('div', { class: 'stack', style: 'gap:6px' }, ta, h('div', { class: 'row', style: 'gap:8px' }, save, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: function () { render(); } }))));
      ta.focus();
    } }) : null;
    body = [h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: 'From its tools ' + when(k.updatedAt) + (k.editedBy ? ', edited by ' + k.editedBy : '') + '. It reads this before every run.' + (k.error ? ' Its last refresh didn’t finish: ' + k.error : '') }), text];
    actions = w.youManage ? bar([edit, learn('Learn again'), refresh]) : null;
  }
  return card('knows', 'What it knows', actions, h('div', { class: 'stack', style: 'gap:12px;align-items:stretch' }, body.concat([out])));
}

// A worker's setup over time, newest first, with Restore.
function workerHistory(w) {
  var box = h('div', { class: 'stack wk-history', style: 'gap:6px' }, h('p', { class: 'faint', text: 'Loading…' }));
  // Read again each time its page opens: a change made on another step of
  // Setup since it was drawn belongs on it.
  var loadedAt = 0;
  var load = function () {
  loadedAt = Date.now();
  api('GET', '/api/workers/' + encodeURIComponent(w.id) + '/history').then(function (r) {
    box.textContent = '';
    var vs = r && r.ok !== false ? r.versions || [] : [];
    if (!vs.length) { box.appendChild(h('p', { class: 'faint', text: 'No changes yet. The first change keeps how it was, too.' })); return; }
    vs.slice(0, 15).forEach(function (v, i) {
      var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      append(box, h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:baseline' },
        h('span', { style: 'font-size:13px;min-width:120px', text: when(v.at) }),
        h('span', { style: 'font-size:13px;flex:1;min-width:180px', text: (v.changed || []).join(', ') + ' · ' + v.by }),
        v.flow ? h('details', null, h('summary', { class: 'linkish', style: 'font-size:12.5px', text: 'How it worked then' }), h('div', { style: 'margin-top:6px' }, h('span', { class: 'faint', style: 'font-size:12.5px', text: v.flow.name }), flowStepList(v.flow.steps)))
          : h('details', null, h('summary', { class: 'linkish', style: 'font-size:12.5px', text: 'The job then' }),
            v.tagline ? h('div', { class: 'faint', style: 'font-size:12.5px;margin-top:6px', text: 'Tagline: ' + v.tagline }) : null,
            h('div', { class: 'quote', style: 'font-size:13px;margin-top:6px;white-space:pre-wrap;max-height:260px;overflow:auto', text: v.job })),
        i === 0 ? h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Now' }) : w.youManage ? h('button', { class: 'linkish', style: 'font-size:13px', text: 'Restore', onclick: function (e) {
          if (!window.confirm('Put ' + w.name + ' back to how it was ' + when(v.at) + '? Its job, tools, trust and settings go back' + (v.flow ? ', and how it works' : '') + '; its history keeps today’s too.')) return;
          var restore = busy(e.target, 'Restoring…');
          api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/restore', { versionId: v.id }).then(function (x) { restore(); if (x.ok === false) { out.textContent = x.error; } else render(); });
        } }) : null, out));
    });
  });
  };
  load();
  box._reload = function () { if (Date.now() - loadedAt > 1000) load(); };
  return box;
}

// Give a worker a tool: one the org clears for any hire (or any, for an
// admin) is given at once; anything else, or one not on this server yet,
// goes to the admins as a request. Its open requests show underneath.
function giveToolPanel(w) {
  var box = h('div', { class: 'stack', style: 'gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid var(--line)' });
  var pending = h('div', { class: 'stack', style: 'gap:4px' });
  var open = h('button', { class: 'linkish', style: 'font-size:13px;align-self:flex-start', text: '+ Give it a tool' });
  api('GET', '/api/tool-requests').then(function (rs) {
    (Array.isArray(rs) ? rs : []).filter(function (r) { return r.workerId === w.id && r.status === 'open'; }).forEach(function (r) {
      pending.appendChild(h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: r.tool + ': asked by ' + r.by.name + ', waiting on an admin.' }));
    });
  });
  open.onclick = function () {
    open.hidden = true;
    var have = (w.tools || []).map(function (t) { return t.name; });
    var pick = h('select', { 'aria-label': 'Tool' }, h('option', { value: '', text: 'Loading tools…' }));
    var other = h('input', { type: 'text', placeholder: 'Its name, e.g. Productboard notes', 'aria-label': 'A tool not listed', hidden: true });
    var why = h('input', { type: 'text', placeholder: 'What it’s for (helps an admin decide)', 'aria-label': 'What it’s for' });
    var go_ = h('button', { class: 'btn small go', text: 'Give it' });
    var out = h('div', { 'aria-live': 'polite', style: 'font-size:13px' });
    api('GET', '/api/tools').then(function (r) {
      pick.textContent = '';
      var tools = r && r.ok !== false && r.tools ? r.tools.filter(function (t) { return have.indexOf(t.name) < 0; }) : [];
      pick.appendChild(h('option', { value: '', text: tools.length ? 'Pick a tool…' : 'Nothing else installed' }));
      tools.forEach(function (t) { pick.appendChild(h('option', { value: t.name, text: t.name })); });
      pick.appendChild(h('option', { value: '__other', text: 'Something not listed…' }));
    });
    pick.onchange = function () { other.hidden = pick.value !== '__other'; if (!other.hidden) other.focus(); };
    go_.onclick = function () {
      var tool = pick.value === '__other' ? other.value.trim() : pick.value;
      if (!tool) { pick.focus(); return; }
      var restore = busy(go_, 'Working…');
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/tools/request', { tool: tool, why: why.value }).then(function (x) {
        restore(); out.textContent = '';
        if (x.ok === false) { out.appendChild(msg(x)); return; }
        if (x.given) { render(); return; }
        out.appendChild(msg(x, 'Asked the admins for ' + x.tool + '. You’ll hear in Slack when one decides.'));
        pending.appendChild(h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: x.tool + ': asked by you, waiting on an admin.' }));
        why.value = ''; other.value = ''; pick.value = '';
      });
    };
    append(box, [pick, other, why, h('div', { class: 'row', style: 'gap:8px' }, go_, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: function () { box.textContent = ''; open.hidden = false; append(box, [pending, open]); } })), out]);
    pick.focus();
  };
  append(box, [pending, open]);
  return box;
}

// A tool failing now: the last error, who it holds up, and "fixed".
function toolTroubleBox(t, canEdit, reopen) {
  var x = t.trouble;
  if (!x) return null;
  var out = h('div', { 'aria-live': 'polite' });
  return h('section', { class: 'panel pad stack', style: 'gap:6px;border-color:var(--bad-line);background:var(--bad-soft)' },
    h('b', { style: 'font-size:13.5px', text: x.kind === 'auth' ? 'Its calls are being refused: the key has likely expired or lost access.' : x.kind === 'scope' ? 'It signs in, but its key lacks a permission some calls need' + (x.missing && x.missing.length ? ': ' + x.missing.join(', ') : '') + '. Other calls still work.' : x.kind === 'gone' ? 'It says what it calls is retired or gone.' : 'Its last ' + x.count + ' calls failed.' }),
    troubleText(x, 'quote', 'font-size:12.5px'),
    h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Since ' + ago(x.since) + (x.workers.length ? '. Held up: ' + x.workers.join(', ') : '') + '. It clears itself the next time a call works.' }),
    canEdit ? h('div', { class: 'row', style: 'gap:8px' }, h('button', { class: 'btn small', text: 'Mark fixed', onclick: function (e) {
      var restore = busy(e.target, 'Saving…');
      api('POST', '/api/tools/' + encodeURIComponent(t.name) + '/trouble/clear', {}).then(function (r) { restore(); if (r.ok === false) { out.textContent = ''; out.appendChild(msg(r)); } else reopen(); });
    } }), out) : null);
}

// A tool whose keys are a person's: everyone who asks its workers acts as
// them. Use a service account's key; an admin says when it is one.
function actsAsBox(t, canEdit, reopen) {
  var mark = function (on) {
    return function (e) {
      var restore = busy(e.target, 'Saving…');
      api('GET', '/api/admin/rules').then(function (R) {
        var list = (R.rules && R.rules.serviceAccounts || []).filter(function (n) { return n !== t.name; });
        if (on) list.push(t.name);
        return api('POST', '/api/admin/rules', { patch: { serviceAccounts: list } });
      }).then(function () { restore(); reopen(); });
    };
  };
  if (t.serviceAccount) return canEdit ? h('p', { class: 'faint', style: 'font-size:12.5px;margin:0' }, 'Its keys are a service account’s. ', h('button', { class: 'linkish', style: 'font-size:12.5px', text: 'Not any more', onclick: mark(false) })) : null;
  if (!t.actsAs) return null;
  return h('section', { class: 'panel pad stack', style: 'gap:6px;border-color:' + (t.actsAsGone ? 'var(--bad-line)' : 'var(--warn-line, var(--line))') },
    h('b', { style: 'font-size:13.5px', text: t.actsAsGone ? 'It signs in as ' + t.actsAs + ', who isn’t in the org any more.' : 'It acts as ' + t.actsAs + '.' }),
    h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Anyone who can ask a worker with ' + t.name + ' reads what ' + t.actsAs + ' can, and what it changes shows as theirs. ' + (t.actsAsGone ? 'When their account is closed, every worker with it stops. ' : 'If they leave, every worker with it stops. ') + 'Use a service account’s key instead.' }),
    canEdit ? h('div', { class: 'row', style: 'gap:8px' }, h('button', { class: 'btn small', text: 'These are a service account’s keys', onclick: mark(true) })) : null);
}

function takeToolOff(w, name, btn) {
  if (!window.confirm('Take ' + name + ' off ' + w.name + '? It stops looking for it; its other tools stay.')) return;
  var keep = (w.tools || []).filter(function (x) { return !x.shared && x.name !== name; }).map(function (x) { return x.name; });
  var restore = btn ? busy(btn, 'Taking it off…') : null;
  api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { mcpServers: keep } }).then(function (x) {
    if (restore) restore();
    if (x.ok === false) { alert(x.error); return; }
    render();
  });
}

function toolForm(prefill, onDone) {
  var tpl = prefill && typeof prefill === 'object' ? prefill : null;
  var name = h('input', { type: 'text', value: tpl ? tpl.name : prefill || '', placeholder: 'jira', 'aria-label': 'Name' });
  var kind = h('select', { 'aria-label': 'How it runs' }, h('option', { value: 'command', text: 'A command on the server (npx, uvx, docker…)' }), h('option', { value: 'http', text: 'A remote server, by URL' }));
  var cmd = h('input', { type: 'text', placeholder: 'npx -y @acme/jira-mcp', 'aria-label': 'Command' });
  var env = h('textarea', { placeholder: 'JIRA_URL=https://acme.atlassian.example\nJIRA_API_TOKEN=…', 'aria-label': 'Environment', style: 'min-height:70px;font-family:var(--mono, monospace)' });
  var url = h('input', { type: 'text', placeholder: 'https://mcp.acme.example/mcp', 'aria-label': 'URL' });
  var headers = h('textarea', { placeholder: 'Authorization: Bearer …', 'aria-label': 'Headers', style: 'min-height:56px;font-family:var(--mono, monospace)' });
  var cmdPart = h('div', { class: 'stack', style: 'gap:10px' }, h('label', { class: 'field' }, 'Command', cmd), h('label', { class: 'field' }, 'Settings and secrets (one KEY=value a line)', env),
    tpl ? null : byoGuide(function (example) { cmd.value = example; cmd.focus(); }));
  // A remote server says how it signs in: nothing, a token, or a sign-in
  // page. With a sign-in page the token box goes and the button signs in.
  var how = null;
  var signBox = h('div', { class: 'signbox', hidden: true, 'aria-live': 'polite' });
  var clientId = h('input', { type: 'text', placeholder: 'Client ID', 'aria-label': 'Client ID', spellcheck: 'false' });
  var clientSecret = h('input', { type: 'password', placeholder: 'Client secret (if it has one)', 'aria-label': 'Client secret', autocomplete: 'off' });
  var headersField = h('label', { class: 'field' }, 'Headers (one "Name: value" a line)', headers);
  var httpPart = h('div', { class: 'stack', style: 'gap:10px' }, h('label', { class: 'field' }, 'URL', url), signBox, headersField);
  var drawHow = function () {
    var oauth = how && how.signIn === 'oauth';
    headersField.hidden = !!oauth;
    save.textContent = oauth && kind.value === 'http' ? 'Sign in and install' : 'Install';
    if (!how) { signBox.hidden = true; return; }
    signBox.hidden = false;
    if (how.checking) { fill(signBox, [h('span', { class: 'faint', text: 'Checking how it signs in…' })]); return; }
    if (how.ok === false) { fill(signBox, [h('span', { class: 'faint', text: how.error })]); return; }
    if (how.signIn === 'none') { fill(signBox, [h('span', { class: 'faint', text: 'It answers without a sign-in. Install it as it is.' })]); return; }
    if (how.signIn === 'token') { fill(signBox, [h('span', { class: 'faint', text: 'It wants a token, not a sign-in page. Paste it as a header below, e.g. Authorization: Bearer …' })]); return; }
    // The service sends your browser back to this address. Services refuse
    // plain http unless it's localhost — the usual case for a console
    // inside a private network, so the key way comes first there.
    var back = (function () { try { return new URL(how.redirectUri); } catch (e) { return null; } })();
    var refused = back && back.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(back.hostname);
    var keyWay = tpl && tpl.withToken ? h('button', { class: 'btn small', type: 'button', text: 'Use a key instead', onclick: useToken }) : null;
    var keyNote = tpl && tpl.withToken && tpl.withToken.keyNote ? h('span', { class: 'faint', style: 'font-size:12.5px', text: tpl.withToken.keyNote }) : null;
    fill(signBox, [
      refused ? h('div', { class: 'stack', style: 'gap:6px;margin-bottom:10px' },
        h('b', { style: 'color:var(--need)', text: 'This sign-in will likely be refused' }),
        h('span', { class: 'muted', style: 'font-size:13px', text: 'The service sends your browser back to ' + back.origin + ', and services only accept https:// or localhost. ' +
          (keyWay ? 'Install it with a key instead, or give the console an https address (publicUrl in org.json) and come back.' : 'Give the console an https address (publicUrl in org.json), or reach it through a tunnel on localhost while you sign in, or install the service’s command version with an API key.') }),
        keyWay, keyNote) : null,
      h('div', { class: 'row', style: 'gap:8px;align-items:flex-start;flex-wrap:nowrap' }, h('span', { style: 'color:var(--go);flex:none;display:flex;margin-top:2px' }, icon('lock', 16)),
        h('div', { class: 'stack', style: 'gap:4px' },
          h('b', { text: 'Signs in with ' + how.issuer }),
          h('span', { class: 'muted', style: 'font-size:13px', text: 'You approve it once on their page, for the whole org. Every worker you give this tool acts as the account you sign in with, so a service or bot account is best. overgo renews the sign-in itself.' }))),
      how.registers ? h('details', { style: 'margin-top:8px;font-size:13px' }, h('summary', { class: 'faint', text: 'Use an OAuth app you made' }),
        h('div', { class: 'stack', style: 'gap:8px;margin-top:8px' },
          h('span', { class: 'muted', text: 'Only if it won’t register overgo by itself. Make an OAuth app on ' + how.issuer + ' with this return address, then paste its client ID and secret:' }),
          codeBlock(how.redirectUri),
          h('div', { class: 'grid2' }, clientId, clientSecret))) : h('div', { class: 'stack', style: 'gap:8px' },
        h('span', { class: 'muted', style: 'font-size:13px', text: how.issuer + ' doesn’t let apps register themselves. Make an OAuth app there with this redirect address, then paste its client ID and secret:' }),
        codeBlock(how.redirectUri),
        h('div', { class: 'grid2' }, clientId, clientSecret)),
      !refused && keyWay ? h('div', { class: 'row', style: 'gap:8px;margin-top:8px;flex-wrap:wrap' }, h('span', { class: 'faint', text: 'No browser sign-in from this server?' }), keyWay, keyNote) : null
    ]);
  };
  var probeTimer = null, probed = '';
  var probe = function () {
    var u = url.value.trim();
    if (kind.value !== 'http' || !/^https?:\/\/[^\s/]+\.[^\s]+/.test(u)) { how = null; probed = ''; drawHow(); return; }
    if (u === probed) return;
    probed = u; how = { checking: true }; drawHow();
    api('POST', '/api/admin/tools/discover', { url: u }).then(function (r) { if (probed === u) { how = r; drawHow(); } });
  };
  url.addEventListener('input', function () { clearTimeout(probeTimer); probeTimer = setTimeout(probe, 700); });
  url.addEventListener('blur', probe);
  var sync = function () { cmdPart.style.display = kind.value === 'command' ? '' : 'none'; httpPart.style.display = kind.value === 'http' ? '' : 'none'; probe(); };
  if (tpl) {
    kind.value = tpl.kind;
    if (tpl.kind === 'http') { url.value = tpl.url || ''; headers.value = tpl.headerKeys.map(function (k) { return k + ': '; }).join('\n'); }
    else { cmd.value = [tpl.command || ''].concat(tpl.args || []).map(function (a) { return /\s/.test(a) ? '"' + a + '"' : a; }).join(' '); env.value = tpl.envKeys.map(function (k) { return k + '='; }).join('\n'); }
  }
  var out = h('div', { 'aria-live': 'polite' });
  var save = h('button', { class: 'btn go', text: 'Install' });
  kind.onchange = sync; sync();
  save.onclick = function () {
    if (kind.value === 'http' && how && how.signIn === 'oauth') {
      if (!name.value.trim()) { name.focus(); return; }
      signInTool({ name: name.value.trim(), url: url.value.trim(), clientId: clientId.value.trim(), clientSecret: clientSecret.value }, save, out);
      return;
    }
    var parts = splitArgs(cmd.value.trim());
    var tool = kind.value === 'http'
      ? { name: name.value.trim(), kind: 'http', url: url.value.trim(), headers: kvLines(headers.value, ':') }
      : { name: name.value.trim(), kind: 'command', command: parts[0] || '', args: parts.slice(1), env: kvLines(env.value, '=') };
    var restore = busy(save, 'Installing…');
    api('POST', '/api/admin/tools', { tool: tool }).then(function (x) {
      restore(); out.textContent = '';
      if (x.ok === false) { out.appendChild(msg(x)); return; }
      out.appendChild(msg({}, 'Installed. Workers that list ' + tool.name + ' use it from their next run. Press “Check them” to see that it starts.'));
      if (onDone) setTimeout(onDone, 1200);
    });
  };
  // The same tool with a key in place of a browser sign-in.
  var useToken = function () {
    var alt = Object.assign({}, tpl, tpl.withToken, { name: name.value.trim() || tpl.name, withToken: null, viaToken: true });
    root.replaceWith(toolForm(alt, onDone));
  };
  // A catalog entry says what each setting is and where to get it.
  var hints = tpl && tpl.settings ? Object.keys(tpl.settings) : [];
  var intro = !tpl ? null
    : tpl.title ? h('div', { class: 'stack', style: 'gap:6px;font-size:13.5px' },
        h('p', { class: 'muted', style: 'margin:0' }, tpl.blurb + ' ', h('a', { href: tpl.docs, target: '_blank', rel: 'noopener noreferrer', text: 'How it’s set up ↗' })),
        hints.length ? h('ul', { class: 'muted', style: 'margin:0;padding-left:18px' }, hints.map(function (k) { return h('li', null, h('code', { text: k }), ' — ' + tpl.settings[k]); })) : null,
        tpl.viaToken && tpl.keyNote ? h('p', { style: 'margin:0;color:var(--need)', text: tpl.keyNote }) : null,
        tpl.viaToken ? h('p', { class: 'faint', style: 'margin:0', text: 'With a key: nothing comes back to this server from the service, so it works from inside a private network. Use a service or bot account’s key where you can.' })
          : tpl.kind === 'http' && !tpl.headerKeys.length && !tpl.open ? h('p', { class: 'faint', style: 'margin:0', text: 'It signs in on its own page: the form checks the address and turns the button into Sign in and install.' }) : null)
    : h('p', { class: 'muted', style: 'font-size:13.5px', text: 'Filled in from how it was set up where the worker was built. Add the values for each setting: secrets never travel with a published worker.' });
  var root = h('div', { class: 'stack' },
    intro,
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Name (what workers list)', name), h('label', { class: 'field' }, 'How it runs', kind)),
    cmdPart, httpPart,
    h('p', { class: 'faint', text: 'Secrets are written to the server’s own config on its volume and never shown again. A remote server that signs in through a browser is signed in once by you, for everyone; overgo keeps the sign-in encrypted and renews it.' }),
    h('div', { class: 'foot' }, save, out));
  return root;
}

/// The common tools, to install in a click: a card fills in the install
/// form, and "Something else" opens it empty.
function toolCatalog(catalog, installed, onDone) {
  var box = h('div', { class: 'stack' });
  var cat = 'All';
  var q = h('input', { type: 'search', placeholder: 'Find a tool', 'aria-label': 'Find a tool in the catalog', style: 'width:220px' });
  var cats = ['All'].concat(catalog.map(function (t) { return t.category; }).filter(function (c, i, a) { return a.indexOf(c) === i; }));
  var chips = h('div', { class: 'row', role: 'group', 'aria-label': 'Kind of tool', style: 'gap:6px' });
  var grid = h('div', { class: 'cat-grid' });
  var open_ = function (tpl) {
    fill(box, [h('div', null, h('button', { class: 'btn small', onclick: show }, '← All tools')),
      tpl ? h('h3', { style: 'margin:0', text: tpl.title }) : null,
      toolForm(tpl || '', onDone)]);
  };
  var draw = function () {
    fill(chips, cats.map(function (c) { return h('button', { class: 'chip', 'aria-pressed': cat === c ? 'true' : 'false', text: c, onclick: function () { cat = c; draw(); } }); }));
    var words = q.value.trim().toLowerCase();
    var shown = catalog.filter(function (t) {
      if (cat !== 'All' && t.category !== cat) return false;
      return !words || (t.title + ' ' + t.name + ' ' + t.blurb).toLowerCase().indexOf(words) >= 0;
    });
    // Anything not listed is always first, whatever the filter.
    fill(grid, [h('button', { class: 'cat-card other', onclick: function () { open_(null); } },
      h('b', null, icon('plus', 14), 'Something else'),
      h('span', { class: 'cat-blurb', text: 'Any MCP server, by its command or its URL.' }))].concat(shown.map(function (t) {
      var done = installed.indexOf(t.name) >= 0;
      var setup = t.kind === 'http' ? (t.open ? 'Remote · no sign-in' : t.headerKeys.length ? 'Remote · a token' : t.withToken ? 'Remote · sign in, or a key' : 'Remote · sign in only') : 'Command' + (t.envKeys.length ? ' · ' + plural(t.envKeys.length, 'setting', 'settings') : '');
      return h('button', { class: 'cat-card' + (done ? ' done' : ''), onclick: function () { open_(t); } },
        h('div', { class: 'spread', style: 'align-items:center' }, h('b', { text: t.title }), done ? h('span', { class: 'cat-done' }, h('span', { class: 'tick', 'aria-hidden': 'true' }, icon('check', 12)), 'Installed') : null),
        h('span', { class: 'cat-blurb', text: t.blurb }),
        h('span', { class: 'cat-meta', text: setup + ' · lists as ' + t.name }));
    })));
  };
  var show = function () {
    fill(box, [h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'Connectors in your Claude app (claude.ai Atlassian, Slack, Drive…) stay on your own account and don’t carry over to this server. Install a tool here once and every worker you give it uses it.' }),
      h('div', { class: 'spread', style: 'flex-wrap:wrap;gap:10px' }, chips,
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, q, h('button', { class: 'btn small', onclick: function () { open_(null); } }, icon('plus', 14), 'Something else'))), grid]);
    draw();
  };
  q.addEventListener('input', draw);
  show();
  return box;
}

/// Setup → Tools: what needs you first, then one row per tool with who has
/// it. A row opens a side panel to give or take it, worker by worker or a
/// whole team at once — built to stay readable with many workers.
function viewTools() {
  return Promise.all([api('GET', '/api/tools'), api('GET', '/api/workers').catch(function () { return []; }), api('GET', '/api/teams').catch(function () { return []; })]).then(function (rr) {
    var r = rr[0], workers = Array.isArray(rr[1]) ? rr[1] : [], teams = Array.isArray(rr[2]) ? rr[2] : [];
    if (r.ok === false) return [msg(r)];
    var onThisMac = function (t) { return /(^|\s)\/(Users|home)\//.test(t.target); };
    var stateOf = function (t) {
      if (t.trouble) return { tone: 'bad', text: t.trouble.kind === 'auth' ? 'Can’t sign in since ' + ago(t.trouble.since) : t.trouble.kind === 'scope' ? 'Missing a permission since ' + ago(t.trouble.since) : t.trouble.kind === 'gone' ? 'Its API looks retired' : 'Failing since ' + ago(t.trouble.since) };
      if (t.signIn && t.signIn.ended) return { tone: 'need', text: 'Sign in again' };
      if (t.login && t.login.state === 'rejected') return { tone: 'bad', text: 'Login rejected' };
      if (t.status === 'connected') return { tone: 'ok', text: (onThisMac(t) ? 'Connects · Mac only' : 'Connects') + (t.login && t.login.state === 'ok' && t.login.as ? ' as ' + t.login.as : '') };
      if (t.status === 'needs-auth') return { tone: 'need', text: 'Needs a sign-in' };
      if (t.status === 'failed') return { tone: 'bad', text: 'Won’t start' };
      if (t.status) return { tone: 'bad', text: t.status };
      return { tone: '', text: onThisMac(t) ? 'Not checked · Mac only' : 'Not checked' };
    };
    var nextStep = function (t) {
      if (t.signIn && t.signIn.ended) return (t.signIn.why || 'The sign-in ended.') + ' Until then workers that have it run without it.';
      if (t.login && t.login.state === 'rejected') return t.login.reason + ' Until then, workers that have it get empty answers from it. Fix it with Change keys below.';
      if (t.login && t.login.state === 'unreachable') return t.login.reason || '';
      if (t.status === 'needs-auth' && t.kind === 'http' && r.signIn) return 'It signs in through a browser. Sign it in below, once, for every worker that has it.';
      if (t.status === 'needs-auth') return 'On this Mac, run “claude mcp” in a terminal (or /mcp in Claude Code), pick ' + t.name + ' and sign in. This server uses the same login. A server elsewhere can’t open a browser: install it with an API token instead.';
      if (t.status === 'failed') return onThisMac(t) ? 'It runs a file from someone’s Mac, which a server elsewhere won’t have. Reinstall it from its package (npx -y <package>).' : 'Check the command, and that its keys are set.';
      if (onThisMac(t)) return 'It runs a file from a Mac, so it only works on a server on that Mac. For a real server, reinstall it from its package.';
      if (!t.status) return 'Check all starts each tool once to see whether it connects.';
      return '';
    };
    var holders = function (t) { return workers.filter(function (w) { return (w.tools || []).some(function (x) { return x.name === t.name && !x.shared; }); }); };
    var LEVEL = { picked: 'Picked', managers: 'Any manager', everyone: 'Every worker' };
    var filter = state.toolsFilter || 'all';
    var q = h('input', { type: 'search', placeholder: 'Find a tool or worker', 'aria-label': 'Find a tool, or a worker to see its tools', style: 'width:220px' });
    var needYou = function (t) { return (t.signIn && t.signIn.ended) || (t.login && t.login.state === 'rejected') || t.status === 'needs-auth' || t.status === 'failed' || (t.access !== 'everyone' && !holders(t).length); };
    var counts = { all: r.tools.length, need: r.tools.filter(needYou).length, everyone: r.tools.filter(function (t) { return t.access === 'everyone'; }).length, nobody: r.tools.filter(function (t) { return t.access !== 'everyone' && !holders(t).length; }).length };
    var chips = h('div', { class: 'row', role: 'group', 'aria-label': 'Show', style: 'gap:6px' });
    var body = h('tbody');
    var check = h('button', { class: 'btn small', text: r.checkedAt ? 'Check again' : 'Check all' });
    var checkOut = h('div', { 'aria-live': 'polite' });
    check.onclick = function () {
      var restore = busy(check, 'Checking… up to a minute');
      api('POST', '/api/admin/tools/check').then(function (x) { restore(); if (x.ok === false) { checkOut.textContent = ''; checkOut.appendChild(msg(x)); return; } render(); });
    };
    var addPanel = h('section', { class: 'panel pad stack', hidden: true }, h('h2', { class: 'section-title', text: 'Install a tool' }),
      r.catalog && r.catalog.length ? toolCatalog(r.catalog, r.tools.map(function (t) { return t.name; }), render) : toolForm('', render));
    var row = function (t) {
      var st = stateOf(t);
      var has = holders(t);
      var who = t.access === 'everyone' ? h('span', { style: 'color:var(--go);font-size:13px', text: 'All ' + plural(workers.length, 'worker', 'workers') })
        : has.length ? h('div', { class: 'row', style: 'gap:6px' }, has.slice(0, 3).map(function (w) { return h('span', { class: 'tag', text: w.name }); }),
            has.length > 3 ? h('span', { class: 'faint', style: 'font-size:13px', text: '+' + (has.length - 3) + ' more' }) : null,
            h('span', { class: 'faint', style: 'font-size:12px', text: '· ' + has.length + ' of ' + workers.length }))
        : h('span', { class: 'faint', style: 'font-size:13px', text: 'Nobody yet' });
      var open_ = function () { manage(t); };
      return h('tr', { class: 'link' + (has.length || t.access === 'everyone' ? '' : ' dim'), tabindex: '0', 'aria-label': 'Manage ' + t.name, onclick: open_, onkeydown: function (e) { if (e.key === 'Enter') open_(); } },
        h('td', null, h('div', { class: 'stack', style: 'gap:2px' }, h('b', { text: t.name }), h('span', { class: 'faint', style: 'font-size:12px', text: (t.kind === 'http' ? 'Remote' : 'Command') + (t.signIn ? ' · signed in by ' + t.signIn.by : '') + (onThisMac(t) ? ' · runs a file on a Mac' : '') }))),
        h('td', null, h('span', { class: 'tstate ' + st.tone }, h('span', { class: 'light' + (st.tone === 'ok' ? ' ok' : st.tone ? ' bad' : '') }), st.text)),
        h('td', null, h('span', { class: 'tag' + (t.access === 'everyone' ? ' go' : ''), text: LEVEL[t.access] || t.access })),
        h('td', null, who));
    };
    var draw = function () {
      chips.textContent = '';
      [['all', 'All'], ['need', 'Need you'], ['everyone', 'Every worker'], ['nobody', 'Nobody has it']].forEach(function (c) {
        if (c[0] !== 'all' && !counts[c[0]]) return;
        chips.appendChild(h('button', { class: 'chip', 'aria-pressed': filter === c[0] ? 'true' : 'false', text: c[1] + ' · ' + counts[c[0]], onclick: function () { filter = c[0]; state.toolsFilter = c[0]; draw(); } }));
      });
      var words = q.value.trim().toLowerCase();
      // A worker's name narrows to that worker's tools.
      var worker = words ? workers.filter(function (w) { return w.name.toLowerCase() === words || w.name.toLowerCase().indexOf(words) === 0; })[0] : null;
      var shown = r.tools.filter(function (t) {
        if (filter === 'need' && !needYou(t)) return false;
        if (filter === 'everyone' && t.access !== 'everyone') return false;
        if (filter === 'nobody' && (t.access === 'everyone' || holders(t).length)) return false;
        if (!words) return true;
        if (t.name.toLowerCase().indexOf(words) >= 0) return true;
        return !!worker && (t.access === 'everyone' || (worker.tools || []).some(function (x) { return x.name === t.name; }));
      });
      body.replaceChildren.apply(body, shown.length ? shown.map(row) : [h('tr', null, h('td', { colspan: '5', class: 'muted', style: 'padding:24px 18px;text-align:center', text: r.tools.length ? 'No tools match.' : 'Nothing installed yet. Workers here use only their built-in tools: files, the shell (as allowed) and the web.' }))]);
    };
    q.oninput = draw;
    draw();

    // One tool, opened: its state, what it can do, who can use it, and
    // every worker with a box — searchable, grouped by team.
    var manage = function (t) {
      openReader(t.name, t.target, function (put) {
        var out = h('div', { 'aria-live': 'polite' });
        var st = stateOf(t), step = nextStep(t);
        var actions = h('div', { class: 'faint', text: 'Reading what it can do…' });
        api('GET', '/api/tools/' + encodeURIComponent(t.name) + '/calls').then(function (c) {
          actions.textContent = '';
          if (!c || c.ok === false || !Array.isArray(c.tools)) { actions.appendChild(h('span', { class: 'faint', text: 'Its actions show once it connects (Check all).' })); return; }
          var WRITE = /(^|_)(send|create|update|delete|remove|post|reply|add|edit|set|write|move|archive|invite|transition|assign|comment|upsert|insert|patch|put|merge|publish|close|execute|run|submit|approve|upload|share|schedule)(_|$)/i;
          var names = c.tools.map(function (x) { return x.name; });
          var writes = names.filter(function (n) { return WRITE.test(n.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[-\s]/g, '_')); });
          var reads = names.filter(function (n) { return writes.indexOf(n) < 0; });
          // Counts at a glance; the names, wrapped, when asked for.
          var names_ = function (list) {
            return h('div', { style: 'display:flex;flex-wrap:wrap;gap:4px 10px;font-family:var(--mono, monospace);font-size:12px;color:var(--muted);min-width:0' },
              list.map(function (n) { return h('span', { style: 'overflow-wrap:anywhere', text: n }); }));
          };
          var more = h('details', { style: 'min-width:0' }, h('summary', { class: 'linkish', style: 'font-size:12.5px;cursor:pointer', text: 'See what it can do' }),
            h('div', { class: 'stack', style: 'gap:10px;margin-top:8px' },
              writes.length ? h('div', { class: 'stack', style: 'gap:4px' }, h('span', { class: 'label', text: 'Changes things · ' + writes.length }), names_(writes)) : null,
              reads.length ? h('div', { class: 'stack', style: 'gap:4px' }, h('span', { class: 'label', text: 'Reads · ' + reads.length }), names_(reads)) : null));
          append(actions, [h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            reads.length ? h('span', { class: 'tag', text: plural(reads.length, 'read', 'reads') }) : null,
            writes.length ? h('span', { class: 'tag need', text: plural(writes.length, 'change', 'changes') }) : h('span', { class: 'tag go', text: 'Only reads' })),
            names.length ? more : null]);
        });
        var level = h('select', { class: 'tp-ctl', 'aria-label': 'Who can give ' + t.name },
          [['picked', 'Only admins, to workers they pick'], ['managers', 'Any manager, to their workers'], ['everyone', 'Every worker has it']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: t.access === o[0] }); }));
        level.onchange = function () {
          var to = level.value;
          if (to === 'everyone' && !window.confirm('Every worker, including future hires, gets ' + t.name + '.' + (t.secrets.length ? '\n\nIt uses ' + t.secrets.join(', ') + ': every worker acts with that key.' : '') + '\n\nWorkers that ask first still ask before a step that changes something.')) { level.value = t.access; return; }
          api('GET', '/api/admin/rules').then(function (R) {
            if (R.ok === false) { out.textContent = ''; out.appendChild(msg(R)); return; }
            var allowed = (R.rules.allowedMcpServers || []).filter(function (n) { return n !== t.name; });
            var shared = (R.rules.sharedMcpServers || []).filter(function (n) { return n !== t.name; });
            if (to === 'managers') allowed.push(t.name);
            if (to === 'everyone') shared.push(t.name);
            return api('POST', '/api/admin/rules', { patch: { allowedMcpServers: allowed, sharedMcpServers: shared } }).then(function (x) {
              out.textContent = ''; out.appendChild(msg(x, 'Saved.'));
              if (x.ok !== false) { t.access = to; draw(); reopen(); }
            });
          });
        };
        // Give or take, one worker at a time.
        var give = function (w, on) {
          var list = (w.tools || []).filter(function (x) { return !x.shared; }).map(function (x) { return x.name; }).filter(function (n) { return n !== t.name; });
          if (on) list.push(t.name);
          return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { mcpServers: list } }).then(function (x) {
            if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return x; }
            w.tools = (w.tools || []).filter(function (y) { return y.name !== t.name || y.shared; });
            if (on) w.tools.push({ name: t.name, ok: true });
            return x;
          });
        };
        // After a change, the panel again from what the server now says:
        // a worker just given it shows at once, with its scope.
        var reopen = function () {
          Promise.all([api('GET', '/api/tools'), api('GET', '/api/workers').catch(function () { return null; })]).then(function (rr) {
            var nt = rr[0] && rr[0].tools ? rr[0].tools.filter(function (x) { return x.name === t.name; })[0] : null;
            if (Array.isArray(rr[1])) { workers.length = 0; rr[1].forEach(function (w) { workers.push(w); }); }
            // Replace, not merge: a field the server now leaves out (trouble
            // once marked fixed, a sign-in, a service-account mark) goes too.
            if (nt) { Object.keys(t).forEach(function (k) { delete t[k]; }); Object.assign(t, nt); draw(); manage(t); } else { var rd = document.getElementById('reader'); if (rd) rd.remove(); render(); }
          });
        };
        var parts = toolPanelParts(t, workers, { canEdit: r.canEdit, give: give, reopen: reopen, level: level, teams: teams });
        // A remote tool: who signed it in, and signing it in (again).
        var signed = t.kind === 'http' && r.canEdit && r.signIn ? (function () {
          var b = h('button', { class: 'btn small' + (t.signIn && !t.signIn.ended ? '' : ' go'), text: t.signIn ? 'Sign in again' : 'Sign in for everyone' });
          b.onclick = function () { signInTool({ name: t.name, url: t.target }, b, out); };
          var line = t.signIn
            ? (t.signIn.ended ? 'Signed out. ' : 'Signed in by ' + t.signIn.by + ' ' + ago(t.signIn.at) + ', at ' + t.signIn.issuer + '. Renews itself.')
            : t.secrets.length ? 'Uses a pasted key. If it signs in through a browser instead, sign it in here and the key is replaced.' : 'Not signed in. If it asks for a sign-in, do it here, once, for every worker that has it.';
          return h('section', { class: 'stack', style: 'gap:6px' }, h('div', { class: 't-kind', text: 'Sign-in' }),
            h('span', { style: 'font-size:13.5px', text: line }), h('div', null, b));
        })() : null;
        var removeBtn = h('button', { class: 'btn small danger', text: 'Remove tool', onclick: function () {
          if (!window.confirm('Remove ' + t.name + '? Workers that use it carry on without it.')) return;
          api('POST', '/api/admin/tools/' + encodeURIComponent(t.name) + '/remove').then(function (x) { if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else { document.getElementById('reader').remove(); render(); } });
        } });
        var check = r.canEdit ? h('button', { class: 'btn small', text: 'Check now' }) : null;
        if (check) check.onclick = function () {
          var restore = busy(check, 'Checking…');
          api('POST', '/api/admin/tools/check').then(function () { restore(); reopen(); });
        };
        var ok = st.tone === 'ok';
        put([h('div', { class: 'tp' },
          h('section', { class: 'tp-status' + (ok ? ' ok' : st.tone ? ' bad' : '') },
            h('div', { class: 'stack', style: 'gap:3px;flex:1 1 260px;min-width:0' },
              h('b', { style: 'font-size:13.5px', text: st.text }),
              h('span', { class: 'faint', style: 'font-size:12.5px', text: step || (r.checkedAt ? 'Checked ' + ago(r.checkedAt) + '.' : 'Not checked yet.') }),
              ok ? actions : null),
            check),
          toolTroubleBox(t, r.canEdit, reopen),
          actsAsBox(t, r.canEdit, reopen),
          signed,
          parts.holders,
          parts.rules,
          t.secrets.length && !t.signIn ? toolKeys(t, r.canEdit, reopen) : null,
          r.canEdit && t.kind !== 'http' ? toolEdit(t, reopen) : null,
          r.canEdit ? h('section', { class: 'tp-foot' }, h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Removing it takes it from every worker that has it.' }), removeBtn) : null,
          out)]);
      });
    };

    var mac = r.tools.filter(onThisMac), auth = r.tools.filter(function (t) { return t.status === 'needs-auth'; }), nobody = r.tools.filter(function (t) { return t.access !== 'everyone' && !holders(t).length; });
    var needCard = function (tone, title, items, text) {
      return items.length ? h('div', { class: 'need-card ' + tone }, h('span', { class: 't-kind', text: title + ' · ' + items.length }), h('span', { style: 'font-size:13.5px' }, h('b', { text: items.map(function (t) { return t.name; }).join(', ') }), ' ' + text)) : null;
    };
    var ended = r.tools.filter(function (t) { return t.signIn && t.signIn.ended; });
    var cards = [needCard('need', 'Signed out', ended, '— open it and sign in again.'),
      needCard('need', 'Needs a sign-in', auth, r.signIn ? '— open it and sign it in for everyone.' : '— run “claude mcp” on this Mac and sign in.'),
      needCard('need', 'Only works on this Mac', mac, '— fine here; reinstall from a package for a real server.'),
      needCard('', 'Nobody has it', nobody, '— open it to give it to a worker, or remove it.')].filter(Boolean);
    var missing = r.missing.length ? h('section', { class: 'panel pad stack', 'aria-labelledby': 'miss' },
      h('h2', { id: 'miss', class: 'section-title', text: 'Workers are missing these' }),
      h('p', { class: 'muted', style: 'font-size:13.5px', text: 'A worker brought from someone’s desktop names the tools it had there. Until one is installed here under the same name, the worker runs without it.' }),
      h('div', { class: 'listed' }, r.missing.map(function (m) {
        var slot = h('div');
        var c = m.connector;
        // A connector on someone's Claude account: the server installs its
        // own, and the workers are pointed at it.
        var action = !r.canEdit ? null
          : c && c.installed ? h('button', { class: 'btn small go', text: 'Use the installed ' + c.tool, onclick: function (e) {
              var restore = busy(e.target, 'Switching…');
              api('POST', '/api/admin/tools/adopt', { name: c.tool }).then(function (x) { restore(); if (x.ok === false) { slot.textContent = ''; slot.appendChild(msg(x)); return; } render(); });
            } })
          : h('button', { class: 'btn small', text: 'Install ' + (c ? c.tool : m.name), onclick: function (e) { e.target.remove(); slot.appendChild(toolForm(m.template || m.name, render)); } });
        return h('div', { class: 'panel stack', style: 'gap:8px' },
          h('div', { class: 'spread', style: 'align-items:center' },
            h('div', null, h('b', { text: m.name }), h('span', { class: 'faint', text: '  needed by ' + m.workers.join(', ') })),
            action),
          c ? h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: 'On the desktop this came from a Claude account (the ' + c.title + ' connector), which stays with that person. ' +
            (c.installed ? c.tool + ' is installed here: switch the workers over to it.' : 'The server needs its own: install ' + c.tool + ' once and these workers switch to it.') }) : null,
          slot);
      }))) : null;
    var hq = state.hashQuery;
    var flash = hq && hq.get('signedin') ? msg({}, 'Signed in. ' + hq.get('signedin') + ' is installed; open it below to give it to workers.')
      : hq && hq.get('signin-error') ? msg({ ok: false, error: (hq.get('tool') ? hq.get('tool') + ': ' : '') + (TOOL_SIGNIN_ERR[hq.get('signin-error')] || 'The sign-in didn’t finish.') }) : null;
    return [head('Tools', 'The MCP servers workers here can use, and which workers have each.'),
      flash,
      cards.length ? h('div', { class: 'need-cards' }, cards) : null,
      missing,
      h('section', { class: 'panel', style: 'padding:0;overflow:hidden' },
        h('div', { class: 'spread', style: 'padding:12px 18px;border-bottom:1px solid var(--line);flex-wrap:wrap;gap:10px' }, chips,
          h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, q, r.canEdit ? check : null, r.canEdit ? h('button', { class: 'btn go small', onclick: function () { addPanel.hidden = false; addPanel.scrollIntoView({ behavior: 'smooth' }); } }, icon('plus', 14), 'Install a tool') : null)),
        checkOut,
        h('div', { style: 'overflow-x:auto' }, h('table', { class: 'data tools-table' },
          h('thead', null, h('tr', null, h('th', { text: 'Tool' }), h('th', { text: 'State' }), h('th', { text: 'Who can use it' }), h('th', { text: 'Who has it' }))),
          body)),
        h('p', { class: 'faint', style: 'margin:0;padding:12px 18px;border-top:1px solid var(--line);font-size:13px', text: 'Click a tool to give or take it worker by worker, or a whole team at once. Type a worker’s name above to see just its tools. A worker on Asks first still asks before any step that changes something.' })),
      addPanel];
  });
}

function ssoSection(R) {
  var sso = R.sso || { issuer: '', clientId: '', allowedDomains: [], required: false };
  var issuer = h('input', { type: 'text', value: sso.issuer, placeholder: 'https://acme.okta.example' });
  var clientId = h('input', { type: 'text', value: sso.clientId, placeholder: '0oa1b2c3d4' });
  var domains = h('input', { type: 'text', value: sso.allowedDomains.join(', '), placeholder: 'acme.com' });
  var required = h('input', { type: 'checkbox', checked: sso.required });
  var callback = (R.publicUrl || location.origin) + '/sso/callback';
  var peopleRows = h('div', { class: 'stack', style: 'gap:8px' });
  var addPerson = function (email, id) {
    var e = h('input', { type: 'text', value: email || '', placeholder: 'pat@acme.com', 'aria-label': 'Work email' });
    var i = h('input', { type: 'text', value: id || '', placeholder: 'U012AB3CD', 'aria-label': 'Slack member ID' });
    var row = h('div', { class: 'row' }, h('span', { style: 'flex:1 1 200px' }, e), h('span', { style: 'flex:1 1 140px' }, i), h('button', { class: 'btn quiet small', text: 'Remove', onclick: function () { row.remove(); } }));
    row._read = function () { return [e.value.trim().toLowerCase(), i.value.trim()]; };
    peopleRows.appendChild(row);
  };
  Object.keys(R.people).forEach(function (k) { addPerson(k, R.people[k]); });
  return [ruleSection('Sign-in', 'Let people sign in with the company account (Okta, Entra ID, Google — anything that speaks OpenID Connect).',
    h('div', { class: 'stack' },
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Issuer', issuer), h('label', { class: 'field' }, 'Client ID', clientId), h('label', { class: 'field' }, 'Only these email domains (optional)', domains)),
      h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint', text: 'In the provider, register this as the redirect (sign-in callback) address. A confidential client’s secret goes in OVERCLI_SSO_CLIENT_SECRET on the server, never here.' }), codeBlock(callback)),
      h('label', { class: 'toggle' }, required, h('span', { text: 'Everyone signs in this way. Invite links still give people their role, but no longer sign them in.' })),
      h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Who is who. overgo asks Slack for each email (the bot needs users:read.email); list anyone Slack can’t match here.' }),
        peopleRows, h('div', null, h('button', { class: 'btn small', text: 'Add a person', onclick: function () { addPerson('', ''); } })))),
    function () {
      var people = {};
      [].slice.call(peopleRows.children).forEach(function (row) { var v = row._read(); if (v[0] && v[1]) people[v[0]] = v[1]; });
      var on = issuer.value.trim() && clientId.value.trim();
      return { sso: on ? { issuer: issuer.value.trim(), clientId: clientId.value.trim(), allowedDomains: list(domains.value), required: required.checked } : null, people: people };
    })];
}
function fleetPanel(servers) {
  return h('section', { class: 'panel pad stack', 'aria-labelledby': 'fleet' },
    h('div', null, h('h2', { id: 'fleet', class: 'section-title', text: 'Your other servers' }),
      h('p', { class: 'muted', style: 'font-size:13.5px', text: 'Each department’s overcli, read with an admin token from that server. Open one to manage it.' })),
    h('div', { class: 'listed' }, servers.map(function (sv) {
      var out = h('div');
      var body = [h('div', { class: 'spread', style: 'align-items:center' },
        h('div', { class: 'row', style: 'gap:10px' }, h('span', { class: 'light' + (sv.ok ? ' ok' : ' bad') }),
          h('b', { text: sv.name }), sv.org && sv.org !== sv.name ? h('span', { class: 'faint', text: sv.org }) : null),
        h('div', { class: 'row' },
          sv.connected && sv.spentUSD != null ? h('span', { text: money(sv.spentUSD) + (sv.orgBudgetUSD ? ' of ' + money(sv.orgBudgetUSD) : '') + ' this month' }) : null,
          h('a', { class: 'btn small', href: sv.url, target: '_blank', rel: 'noopener', text: 'Open' })))];
      if (sv.workers) body.push(h('div', { class: 'faint', text: sv.workers }));
      if (sv.error) body.push(h('div', { class: 'faint', text: sv.error }));
      (sv.problems || []).forEach(function (p) { body.push(h('div', { class: 'faint', text: p })); });
      if (!sv.connected || /token/.test(sv.error || '')) {
        var t = h('input', { type: 'text', class: 'secret', placeholder: 'ocli_… (overcli tokens create --name "Fleet" --admin, on that server)', 'aria-label': 'Admin token for ' + sv.name, autocomplete: 'off', 'data-1p-ignore': true });
        var save = h('button', { class: 'btn small', text: 'Connect', onclick: function () {
          api('POST', '/api/admin/fleet/token', { url: sv.url, token: t.value }).then(function (x) { out.textContent = ''; if (x.ok === false) out.appendChild(msg(x)); else render(); });
        } });
        body.push(h('div', { class: 'row' }, h('span', { style: 'flex:1 1 280px' }, t), save));
      }
      body.push(out);
      return h('div', { class: 'panel stack', style: 'gap:6px' }, body);
    })));
}

function fleetSection(R) {
  var rows = h('div', { class: 'stack', style: 'gap:8px' });
  var add = function (name, url) {
    var n = h('input', { type: 'text', value: name || '', placeholder: 'Sales', 'aria-label': 'Server name' });
    var u = h('input', { type: 'text', value: url || '', placeholder: 'https://overcli-sales.acme.internal', 'aria-label': 'Server address' });
    var row = h('div', { class: 'row' }, h('span', { style: 'flex:1 1 140px' }, n), h('span', { style: 'flex:2 1 260px' }, u), h('button', { class: 'btn quiet small', text: 'Remove', onclick: function () { row.remove(); } }));
    row._read = function () { return { name: n.value.trim(), url: u.value.trim() }; };
    rows.appendChild(row);
  };
  R.fleet.forEach(function (f) { add(f.name, f.url); });
  return [ruleSection('Other servers', 'Other overcli servers in the company — one per department or Slack app — to watch from Admin. Connect each with an admin token there. Retiring one? Open its own Setup → Move org to export it, then import the file here.',
    h('div', { class: 'stack' }, rows, h('div', null, h('button', { class: 'btn small', text: 'Add a server', onclick: function () { add('', ''); } }))),
    function () { return { fleet: [].slice.call(rows.children).map(function (r) { return r._read(); }).filter(function (f) { return f.name && f.url; }) }; })];
}

