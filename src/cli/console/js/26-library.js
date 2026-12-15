// ---- library -----------------------------------------------------------

var SOURCE = { watch: 'Watch', webhook: 'Webhook', slack: 'Slack', ask: 'Asked' };

/// One thing a worker delivered: what set it off, what came of it, where
/// it went, and whether it was useful.
/// A run, live: where it is, then each thing it did — the tools it used,
/// what it said, anything refused or failed — newest at the bottom. Checks
/// every 3 s while it runs and is on screen; stops when it ends.
///
/// Boxed, under a thread that already shows where the run is: no status
/// line, and the list scrolls in a box of its own, following its newest
/// line, so what's above it stays where you left it.
/// What a run did, in plain words: its tool calls grouped by kind, a line
/// each with a count, the exact lines kept for "Show the commands".
var ACT_HOST = /https?:\/\/(?:www\.)?([^\/\s"'|>]+)/;
function activityGroup(a) {
  var t = a.text, host = (ACT_HOST.exec(t) || [])[1];
  var n_ = function (n, one, many) { return n === 1 ? one : many.replace('#', n); };
  if (a.kind === 'said') return { key: 'said:' + a.at, line: '“' + t + '”', cls: 'said' };
  if (a.kind !== 'tool') return { key: a.kind + ':' + a.at, line: t, cls: a.kind === 'error' ? 'bad' : 'quiet' };
  if (/^Read /.test(t)) return { key: 'read', line: function (n) { return n === 1 ? t : 'Read ' + n + ' files'; } };
  if (/^(Looked for|Searched files for) /.test(t)) return { key: 'look', line: function (n) { return n_(n, 'Looked through its files', 'Looked through its files · # searches'); } };
  if (/^(Wrote|Edited) /.test(t)) return { key: 'write', line: function (n) { return n === 1 ? t : 'Wrote or changed ' + n + ' files'; } };
  if (/^Searched the web: /.test(t)) return { key: 'web', line: function (n) { return n === 1 ? t : 'Searched the web · ' + n + ' searches'; } };
  if (/^Opened /.test(t)) return { key: 'open:' + (host || ''), line: function (n) { return 'Read ' + (host || 'a web page') + (n > 1 ? ' · ' + n + ' pages' : ''); } };
  if (/^Ran /.test(t)) {
    var cmd = t.slice(4);
    if (/\b(curl|wget)\b/.test(cmd)) return { key: 'fetch:' + (host || ''), line: function (n) { return 'Fetched pages' + (host ? ' from ' + host : '') + (n > 1 ? ' · ' + n + ' times' : ''); } };
    if (/\bgit\b/.test(cmd)) return { key: 'git', line: function (n) { return n_(n, 'Worked with git', 'Worked with git · # commands'); } };
    if (/\b(npm|pnpm|yarn|npx|pytest|jest|vitest|make|cargo|go test)\b/.test(cmd)) return { key: 'build', line: function (n) { return n_(n, 'Ran a build or tests', 'Ran builds or tests · #'); } };
    return { key: 'cmd', line: function (n) { return n_(n, 'Ran a command in its workspace', 'Ran # commands in its workspace'); } };
  }
  if (/^Updated its to-do list/.test(t)) return { key: 'todo', line: function () { return 'Updated its plan'; } };
  if (t === 'ToolSearch') return { key: 'tools', line: function () { return 'Loaded its tools'; } };
  var tool = /^([^:]{1,40}): /.exec(t);
  if (tool) return { key: 'tool:' + tool[1], line: function (n) { return 'Used ' + tool[1] + (n > 1 ? ' · ' + n + ' calls' : ''); } };
  return { key: 'other:' + a.at, line: t };
}
/// Housekeeping in its workspace: looking, reading, running commands.
/// Back-to-back within a minute it is one line, however it alternates.
var ROUTINE = { look: 1, read: 1, cmd: 1, git: 1, build: 1, todo: 1, write: 1 };
function routineLine(counts) {
  var parts = [];
  var n = function (k, one, many) { return counts[k] + ' ' + (counts[k] === 1 ? one : many); };
  if (counts.read) parts.push('read ' + n('read', 'file', 'files'));
  if (counts.look) parts.push('searched its files');
  if (counts.cmd) parts.push('ran ' + n('cmd', 'command', 'commands'));
  if (counts.write) parts.push('wrote ' + n('write', 'file', 'files'));
  if (counts.git) parts.push('used git');
  if (counts.build) parts.push('ran builds or tests');
  if (counts.todo) parts.push('updated its plan');
  var said = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0];
  return said.charAt(0).toUpperCase() + said.slice(1);
}
function groupActivity(items) {
  var out = [];
  items.forEach(function (a) {
    var g = activityGroup(a), last = out[out.length - 1];
    if (last && last.key === g.key && typeof g.line === 'function') {
      last.items.push(a); last.at = a.at;
      if (last.routine) last.counts[g.key] = (last.counts[g.key] || 0) + 1;
      return;
    }
    // Mixed housekeeping in the same minute joins the line before it.
    if (last && ROUTINE[g.key] && last.routine && a.at - last.from < 60000) {
      last.items.push(a); last.at = a.at; last.counts[g.key] = (last.counts[g.key] || 0) + 1; last.mixed = true;
      return;
    }
    var counts = {}; if (ROUTINE[g.key]) counts[g.key] = 1;
    out.push({ key: g.key, line: g.line, cls: g.cls || '', items: [a], at: a.at, from: a.at, routine: !!ROUTINE[g.key], counts: counts });
  });
  return out.map(function (g) {
    if (g.mixed) {
      return { text: routineLine(g.counts), cls: '', at: g.at, raw: g.items.map(function (a) { return a.text; }) };
    }
    return { text: typeof g.line === 'function' ? g.line(g.items.length) : g.line, cls: g.cls, at: g.at, raw: g.items.map(function (a) { return a.text; }) };
  });
}

/// \x60boxed\x60 'step': inside a timeline's running step, it leads with the
/// last thing the worker said and keeps the list folded behind one line.
function liveRunView(runId, boxed) {
  var compact = boxed === 'step';
  var opened = false;
  var head_ = h('div', { class: 'watch-head' }, thinking('Connecting…'));
  var list = h('ol', { class: 'watch-list' + (boxed ? ' boxed' : '') });
  var lead = h('div', { class: 'vs-live' }, h('span', { class: 'vs-spin', 'aria-hidden': 'true' }), h('span', { text: 'Getting started…' }));
  var count = h('span', { class: 'faint' });
  var fold = h('button', { class: 'linkish', style: 'color:var(--go);font-size:12.5px', text: 'Show activity' });
  var empty = h('p', { class: 'muted', text: 'Nothing yet. Its steps show up here as it takes them.' });
  var raw = h('button', { class: 'linkish', style: 'color:var(--go);font-size:12.5px' });
  var items = [];
  var ended = false;
  // What you can do about it, in the side panel: why it's paused, the OK
  // it's waiting for, carrying on after a restart, Stop and Logs. Drawn
  // again only when its state changes, so a half-typed answer survives
  // the poll.
  var acts = h('div', { class: 'stack', style: 'gap:10px;margin:10px 0' });
  var actsKey = '';
  var PAUSED = {
    externalAction: 'Waiting for your OK: its next step reaches outside overgo.',
    riskyStep: 'Waiting for your OK: its next step’s instructions need a look first.',
    preStep: 'Waiting for your OK before this step, as its flow asks.',
    needsInput: 'Waiting for an answer.',
    failure: 'Stopped: a step failed.',
    interrupted: 'Stopped when the server restarted. Nothing was lost.',
    held: 'Held before its next step, because its batch was paused.'
  };
  var drawActs = function (r) {
    var reason = /^paused: /.test(r.state) ? r.state.slice(8) : '';
    var key = r.state + '|' + r.step.name + '|' + (r.error || '') + '|' + !!r.youManage;
    if (key === actsKey) return;
    actsKey = key;
    var w = { id: r.workerId, name: r.workerName || 'the worker' };
    var parts = [];
    if (reason) parts.push(h('p', { class: 'muted', style: 'margin:0', text: PAUSED[reason] || 'Paused: ' + reason }));
    if (reason === 'failure' && r.error) parts.push(h('div', { class: 'msg err', text: r.error }));
    if (/^(externalAction|riskyStep|preStep|needsInput)$/.test(reason)) {
      var slot = h('div');
      parts.push(slot);
      api('GET', '/api/waiting').then(function (x) {
        var list = Array.isArray(x) ? x : (x && (x.items || x.waiting)) || [];
        var it = list.filter(function (i) { return i.runId === runId; })[0];
        if (it) fill(slot, [waitingCard(it)]);
      });
    }
    var buttons = [];
    if (reason === 'interrupted' && r.youManage) {
      var carry = h('button', { class: 'btn go small', text: 'Carry on now' });
      carry.onclick = function () {
        var restore = busy(carry, 'Starting…');
        api('POST', '/api/runs/' + encodeURIComponent(runId) + '/resume', {}).then(function (x) { restore(); if (x.ok === false) carry.after(msg(x)); else { actsKey = ''; livePoke(w.id, 300); } });
      };
      buttons.push(carry);
    }
    if (r.youManage && !ended) buttons.push(stopRunButton(runId, w));
    if (r.youManage) buttons.push(h('button', { class: 'btn small', text: 'Logs', onclick: function () { runLogs(runId, (r.workerName ? r.workerName + ' · ' : '') + r.title); } }));
    // Out of the panel to the run's own page, or to the worker to talk it
    // over: what someone opening a run from "working now" wants next.
    var leave = function (then) { return function () { var shut = /** @type {HTMLElement} */ (document.querySelector('#reader .reader-head [aria-label="Close"]')); if (shut) shut.click(); then(); }; };
    buttons.push(h('button', { class: 'btn small', text: 'Open the run', onclick: leave(function () { openRun(runId); }) }));
    if (r.workerId) buttons.push(h('button', { class: 'btn small', text: 'Talk to ' + w.name, onclick: leave(function () { openWorker(r.workerId); }) }));
    if (buttons.length) parts.push(h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, buttons));
    fill(acts, parts);
  };
  var draw = function () {
    raw.textContent = state.showCommands ? 'Hide the commands' : 'Show the commands';
    var groups = groupActivity(items);
    var near = boxed ? list.scrollHeight - list.scrollTop - list.clientHeight < 160 : true;
    fill(list, groups.map(function (g, i) {
      var now = !ended && i === groups.length - 1 && !g.cls;
      return h('li', { class: 'watch-item ' + g.cls + (now ? ' now' : '') }, h('span', { class: 'faint watch-at', text: now ? 'now' : clock(g.at) }),
        h('span', { class: 'stack', style: 'gap:4px;min-width:0' },
          h('span', { class: g.cls === 'said' ? 'watch-said' : '', text: g.text }),
          state.showCommands && !g.cls ? h('pre', { class: 'watch-raw', text: g.raw.join('\n') }) : null));
    }));
    empty.hidden = !!items.length;
    raw.hidden = !items.length;
    if (near && boxed) list.scrollTop = list.scrollHeight;
    if (compact) {
      // The worker's own words when it has said any; else what it's doing.
      var said = items.filter(function (a) { return a.kind === 'said'; }).pop();
      var latest = said ? said.text : groups.length ? groups[groups.length - 1].text : '';
      lead.lastChild.textContent = latest ? (latest.length > 220 ? latest.slice(0, 219).trim() + '…' : latest) : 'Getting started…';
      lead.firstChild.hidden = ended;
      count.textContent = plural(items.length, 'action', 'actions') + (ended ? '' : ' so far');
      fold.textContent = opened ? 'Hide activity' : 'Show activity';
      fold.hidden = !items.length;
      list.hidden = empty.hidden = !opened;
      raw.hidden = !opened || !items.length;
    }
  };
  raw.onclick = function () { state.showCommands = !state.showCommands; draw(); };
  fold.onclick = function () { opened = !opened; draw(); };
  var box = compact
    ? h('div', { class: 'stack', style: 'gap:6px' }, lead, h('div', { class: 'row', style: 'gap:12px;font-size:12.5px' }, count, fold, h('span', { style: 'margin-left:auto' }, raw)), list, empty)
    : h('div', null, head_, acts, h('div', { class: 'row', style: 'justify-content:flex-end;margin-bottom:6px' }, raw), list, empty);
  var last = 0;
  var tick = function () {
    if (!box.isConnected && last) return;
    api('GET', '/api/runs/' + encodeURIComponent(runId) + '/live?after=' + last).then(function (x) {
      if (x.ok === false) { head_.hidden = false; head_.replaceChildren(msg(x)); return; }
      var r = x.run;
      ended = /^(done|failed|aborted)/.test(r.state);
      head_.hidden = !!boxed;
      head_.replaceChildren(h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
        h('span', { class: 'badge ' + (ended ? (r.state === 'done' ? 'ok' : 'bad') : /^paused/.test(r.state) ? 'waiting' : 'working'), text: ended ? (r.state === 'done' ? 'Finished' : 'Ended') : /^paused/.test(r.state) ? 'Paused' : 'Running' }),
        h('span', { text: (r.workerName ? r.workerName + ' · ' : '') + 'step ' + r.step.index + ' of ' + r.step.total + ', ' + r.step.name.replace(/[-_]+/g, ' ') }),
        h('span', { class: 'faint', text: secs(Date.now() - r.startedAt) + (r.costUSD ? ' · ' + money(r.costUSD) : '') })));
      if (!boxed) drawActs(r);
      if (!last) last = 1;
      x.activity.forEach(function (a) { last = Math.max(last, a.at); items.push(a); });
      draw();
      if (!boxed && x.activity.length) { var sc = box.closest('.reader-body'); if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 160) sc.scrollTop = sc.scrollHeight; }
      if (!ended) setTimeout(function () { if (box.isConnected) tick(); }, 3000);
    }, function () { setTimeout(function () { if (box.isConnected) tick(); }, 6000); });
  };
  setTimeout(tick, 0);
  return box;
}
function watchRun(runId, title) {
  openReader(title || 'Run', 'Live', function (put) { put([liveRunView(runId)]); });
}

/// A run's logs, for its manager or an admin: every attempt at every step
/// (how it ended, and the error when it failed), what the run did, and the
/// server's own lines for the run and its conversations, secrets taken out.
function runLogs(runId, title) {
  openReader(title || 'Run', 'Logs', function (put) {
    api('GET', '/api/runs/' + encodeURIComponent(runId) + '/logs').then(function (x) {
      if (!x || x.ok === false) { put([msg(x)]); return; }
      var label = function (t) { return h('span', { class: 't-kind', text: t }); };
      var attempts = x.attempts.length ? h('ol', { class: 'watch-list' }, x.attempts.map(function (a) {
        var failed = a.outcome === 'error';
        return h('li', { class: 'watch-item' + (failed ? ' bad' : '') }, h('span', { class: 'faint watch-at', text: clock(a.startedAt) }),
          h('span', { class: 'stack', style: 'gap:4px;min-width:0' },
            h('span', null, h('b', { text: a.stepId.replace(/[-_]+/g, ' ') }),
              ' · ' + (a.outcome || 'running') + (a.endedAt ? ' · took ' + secs(a.endedAt - a.startedAt) : '') + (a.costUSD ? ' · ' + money(a.costUSD) : '')),
            a.error ? h('div', { class: 'msg err', text: a.error }) : null));
      })) : h('p', { class: 'faint', text: 'No step has started.' });
      var activity = x.activity.length ? h('ol', { class: 'watch-list' }, x.activity.map(function (a) {
        var cls = a.kind === 'said' ? 'said' : a.kind === 'error' ? 'bad' : a.kind === 'denied' ? 'quiet' : '';
        return h('li', { class: 'watch-item ' + cls }, h('span', { class: 'faint watch-at', text: clock(a.at) }),
          h('span', { class: a.kind === 'said' ? 'watch-said' : '', text: (a.kind === 'error' ? 'Error: ' : '') + a.text }));
      })) : h('p', { class: 'faint', text: 'Nothing recorded.' });
      var copy = h('button', { class: 'btn small', text: 'Copy' });
      copy.onclick = function () { copyText(x.log.join('\n'), copy, 'Copy'); };
      var server = x.log.length ? h('pre', { class: 'watch-raw', text: x.log.join('\n') }) : h('p', { class: 'faint', text: 'No server lines name this run. Older lines roll off the log.' });
      put([
        h('p', { class: 'faint', style: 'margin:0', text: 'Run ' + x.run.id + ' · ' + x.run.state + ' · started ' + when(x.run.startedAt) }),
        h('div', { class: 'stack', style: 'gap:6px' }, label('Steps'), attempts),
        h('div', { class: 'stack', style: 'gap:6px' }, label('What it did'), activity),
        h('div', { class: 'stack', style: 'gap:6px' }, h('div', { class: 'row', style: 'gap:8px;justify-content:space-between' }, label('Server log'), x.log.length ? copy : null), server),
      ]);
    });
  });
}

/// A side panel that reads one thing in full: a Library item, fetched
/// whole (the list only carries a preview). Esc or the backdrop closes it.
function fileSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
var TEXT_FILE = /\.(md|markdown|txt|csv|tsv|json|ya?ml|xml|svg|tsx?|jsx?|css|py|sql|sh|log)$/i;

/// Every tool a thread's runs called, and any that failed or was refused,
/// with what came back: so "the tool refused" can be checked without the
/// Logs reader. Loaded when opened; a thread with no runs shows nothing.
function runCalls(runs) {
  var ids = (runs || []).map(function (r) { return r.runId; }).filter(Boolean);
  if (!ids.length) return null;
  var list = h('div', { class: 'stack', style: 'gap:4px;margin-top:6px' }, h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'Loading…' }));
  var box = h('details', { class: 'oc-calls' }, h('summary', { class: 'faint', style: 'cursor:pointer;font-size:12.5px;width:max-content', text: 'Tool calls' }), list);
  var loaded = false;
  box.addEventListener('toggle', function () {
    if (!box.open || loaded) return;
    loaded = true;
    Promise.all(ids.map(function (id) { return api('GET', '/api/runs/' + encodeURIComponent(id) + '/steps'); })).then(function (all) {
      var seen = {};
      var rows = [];
      all.forEach(function (x) {
        if (!x || x.ok === false) return;
        x.steps.forEach(function (s) {
          s.activity.forEach(function (a) {
            if (a.kind === 'said') return;
            var key = a.at + '|' + a.kind + '|' + a.text;
            if (seen[key]) return;
            seen[key] = true;
            rows.push(a);
          });
        });
      });
      rows.sort(function (a, b) { return a.at - b.at; });
      var failed = rows.filter(function (a) { return a.kind === 'error' || a.kind === 'denied'; }).length;
      box.firstChild.textContent = 'Tool calls · ' + rows.length + (failed ? ' · ' + failed + ' failed or refused' : '');
      list.replaceChildren.apply(list, rows.length ? rows.map(function (a) {
        var bad = a.kind === 'error' || a.kind === 'denied';
        return h('div', { class: 'row', style: 'gap:8px;align-items:baseline;font-size:12.5px' + (bad ? ';color:var(--bad)' : '') },
          h('span', { class: 'faint', style: 'flex:none', text: clock(a.at) }),
          h('span', { class: a.kind === 'tool' ? 'mono' : '', style: 'min-width:0;overflow-wrap:anywhere', text: (a.kind === 'error' ? 'Error: ' : '') + a.text }));
      }) : [h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'No tool calls recorded for this work.' })]);
    }, function () { loaded = false; });
  });
  return box;
}

/// The files a run wrote besides its report: the HTML it rendered, the
/// data behind it. Asked for once per run, since a thread redraws often,
/// and drawn as buttons that open each in the side panel. A run that wrote
/// none shows nothing.
var runFilesCache = {};
function runFiles(runId, sub) {
  var box = h('div', { class: 'run-files' });
  var draw = function (files) {
    if (!files || !files.length) return;
    append(box, [h('span', { class: 't-kind', text: 'Files it made' }),
      h('div', { class: 'row', style: 'gap:6px' }, files.map(function (f) {
        return h('button', { class: 'btn small', title: f.name, onclick: function () { openRunFile(f, sub); } },
          h('code', { text: f.name.split('/').pop() }), f.bytes ? h('span', { class: 'faint', text: ' · ' + fileSize(f.bytes) }) : null);
      }))]);
  };
  // Links are good for an hour; asked again well before that.
  var hit = runFilesCache[runId];
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) draw(hit.files);
  else api('GET', '/api/runs/' + encodeURIComponent(runId) + '/files').then(function (x) {
    if (x.ok === false) return;
    runFilesCache[runId] = { at: Date.now(), files: x.files };
    draw(x.files);
  });
  return box;
}

/// A worker's role: picked from the catalog, its tools coming with it, each
/// one on or off for this worker, and whether it may use them in runs it
/// starts on its own as well as in runs a person approved.
function roleBox(w, after) {
  var box = h('div', { class: 'wr-role' }, thinking('Reading the catalog…'));
  var list = [];
  var note = null;
  // Saved: take the worker as the server now has it, and redraw this box
  // and the Tools list in place. A whole-page render loses the scroll.
  var save = function (patch, done) {
    return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: patch }).then(function (x) {
      if (x.ok === false) { note = x; draw(); if (done) done(x); return; }
      var fresh = x.worker ? Promise.resolve(x.worker) : api('GET', '/api/workers/' + encodeURIComponent(w.id));
      return fresh.then(function (nw) {
        if (nw && nw.ok !== false) Object.keys(nw).forEach(function (k) { if (k !== 'ok') w[k] = nw[k]; });
        if (!nw || !('roleToolsAlways' in nw)) delete w.roleToolsAlways;
        if (!nw || !('role' in nw)) { delete w.role; delete w.roleTools; }
        note = x; draw(); if (after) after(); if (done) done(x);
      });
    });
  };
  var draw = function () {
    box.textContent = '';
    var said = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
    if (note) said.appendChild(msg(note, 'Saved. It applies from its next run.'));
    var sel = h('select', { 'aria-label': 'Role', style: 'max-width:320px' }, h('option', { value: '', text: 'No role', selected: !w.role }),
      list.map(function (r) { return h('option', { value: r.name, text: r.name, selected: w.role === r.name }); }));
    if (w.role && !list.some(function (r) { return r.name === w.role; })) sel.appendChild(h('option', { value: w.role, text: w.role + ' (no longer in the catalog)', selected: true }));
    sel.disabled = !w.youManage;
    sel.onchange = function () { sel.disabled = true; save({ role: sel.value || null }, function () { sel.disabled = false; }); };
    var parts = [h('div', { class: 'row', style: 'gap:10px' }, sel, said)];
    if (!list.length && !w.role) parts.push(h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'The catalog has no roles yet. An admin adds them on Setup → Role catalog.' }));
    if (w.role && (w.roleTools || []).length) {
      parts.push(h('div', { class: 'stack', style: 'gap:8px' },
        h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Tools from ' + w.role + '. Untick one to turn it off for this worker; narrow one under Tools below.' }),
        h('div', { class: 'wr-tools' }, w.roleTools.map(function (t) {
          var box2 = h('input', { type: 'checkbox', checked: t.on, disabled: !w.youManage, 'aria-label': t.name + ' on for this worker' });
          box2.onchange = function () {
            var off = w.roleTools.filter(function (x) { return x.name === t.name ? !box2.checked : !x.on; }).map(function (x) { return x.name; });
            save({ roleToolsOff: off });
          };
          return h('label', { class: 'wr-tool' }, box2, h('span', { text: t.name }), t.ok ? null : h('span', { class: 'rc2-gone', text: 'not installed' }));
        }))));
      var always = h('input', { type: 'checkbox', checked: !!w.roleToolsAlways, disabled: !w.youManage });
      always.onchange = function () { save({ roleToolsAlways: always.checked }); };
      parts.push(h('label', { class: 'toggle' }, always, h('span', null,
        h('b', { style: 'font-weight:600', text: 'Always allow its role’s tools' }),
        h('span', { class: 'faint', style: 'display:block;font-size:12.5px', text: 'Off: it uses them in runs a person approved. On: also in runs it starts on its own. An autonomous worker always may.' }))));
    } else if (w.role) {
      parts.push(h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: w.role + ' brings no tools.' }));
    }
    append(box, parts);
  };
  api('GET', '/api/roles').then(function (roles) { list = Array.isArray(roles) ? roles : []; draw(); });
  return box;
}

var SCOPE_LABEL = { full: 'Whole tool', read: 'Read only', only: 'Calls I pick' };
function scopeWords(s) { return !s || s.mode === 'full' ? 'whole tool' : s.mode === 'read' ? 'read only' : (s.calls.length === 1 ? '1 call' : s.calls.length + ' calls'); }

/// A tool's scope on the Manage panel: its default for every worker that
/// has it (with what that allows and refuses, call by call), then each
/// worker with its own scope and the last week's use.
/// A tool's panel, its two working parts: the workers who have it (each
/// with how much of it they may use, and a way to take it back) and one
/// box to give it to a worker or a whole team; and its rules (who can give
/// it, and its default scope, saved as it's picked). After any change the
/// panel opens again from the server, so what it shows is what's saved.
function toolPanelParts(t, workers, ctx) {
  var holders = h('div', { class: 'tp-sec' });
  var rules = h('div', { class: 'tp-sec' });
  var out = h('div', { 'aria-live': 'polite' });
  var holding = function () { return workers.filter(function (w) { return (w.tools || []).some(function (x) { return x.name === t.name; }); }); };
  var canGive = ctx.canEdit || t.access === 'managers';
  var draw = function (p) {
    var def = (p && p.default) || { mode: 'full' };
    var calls = (p && p.calls) || [];
    var rows = p ? p.workers : holding().map(function (w) { return { id: w.id, name: w.name, manager: w.manager }; });
    var byId = {};
    workers.forEach(function (w) { byId[w.id] = w; });
    // ---- workers who have it
    var list = h('div', { class: 'tp-card' }, rows.length ? rows.map(function (w) {
      var full = byId[w.id] || w;
      var wide = p && w.own && def.mode !== 'full' && (w.own.mode === 'full' || (def.mode === 'read' && w.own.mode === 'only' && w.own.calls.some(function (c) { var hit = calls.filter(function (x) { return x.name === c; })[0]; return hit && !hit.read; })));
      var pick = p ? h('select', { class: 'tp-ctl', 'aria-label': 'How much of ' + t.name + ' ' + w.name + ' may use' },
        h('option', { value: 'default', text: 'Default · ' + scopeWords(def), selected: !w.own }),
        ['full', 'read', 'only'].map(function (m) { return h('option', { value: m, text: SCOPE_LABEL[m] + (m === 'only' && w.own && w.own.mode === 'only' ? ' · ' + w.own.calls.length : ''), selected: !!w.own && w.own.mode === m }); })) : null;
      if (pick) pick.onchange = function () {
        var v = pick.value === 'default' ? null : pick.value === 'full' ? { mode: 'full' } : pick.value === 'read' ? { mode: 'read' } : { mode: 'only', calls: (w.own && w.own.calls) || calls.filter(function (c) { return c.read; }).map(function (c) { return c.name; }) };
        var patch = {}; patch[t.name] = v;
        pick.disabled = true;
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { toolScopes: patch } }).then(function (x) {
          pick.disabled = false;
          if (x.ok === false) { fill(out, [msg(x)]); return; }
          ctx.reopen();
        });
      };
      var take = canGive ? h('button', { class: 'btn small quiet tp-x', 'aria-label': 'Take ' + t.name + ' from ' + w.name, title: 'Take it from ' + w.name }, icon('x', 13)) : null;
      if (take) take.onclick = function () {
        take.disabled = true;
        ctx.give(full, false).then(function (x) { if (x && x.ok === false) { take.disabled = false; return; } ctx.reopen(); });
      };
      return h('div', { class: 'tp-row' + (wide ? ' wide' : '') },
        avatar(w.id, w.name, 's'),
        h('span', { class: 'stack', style: 'gap:2px;min-width:0' }, h('b', { style: 'font-weight:600', text: w.name }),
          h('span', { class: 'faint tp-sub', text: wide ? 'Wider than the default: only an admin can set this.' : [full.tagline, w.manager && who(w.manager)].filter(Boolean).join(' · ') })),
        pick || h('span'),
        h('span', { class: 'faint', style: 'font-size:12px;text-align:right;white-space:nowrap', text: p ? (w.calls ? plural(w.calls, 'call', 'calls') : 'Not used') + (w.refused ? ' · ' + w.refused + ' refused' : '') : '' }),
        take || h('span'));
    }) : h('p', { class: 'muted', style: 'margin:0;padding:14px', text: t.access === 'everyone' ? 'Every worker has it.' : 'No worker has it yet.' }));
    // One box: a worker by name, or a whole team.
    var adder = null;
    if (canGive && t.access !== 'everyone') {
      var q = h('input', { type: 'search', class: 'tp-ctl', placeholder: 'Give it to a worker or team…', 'aria-label': 'Give ' + t.name + ' to a worker or team' });
      var sug = h('div', { class: 'tp-suggest', hidden: true });
      var has = function (w) { return (w.tools || []).some(function (x) { return x.name === t.name; }); };
      var drawSug = function () {
        var words = q.value.trim().toLowerCase();
        var match = function (txt) { return !words || txt.toLowerCase().indexOf(words) >= 0; };
        var ws = workers.filter(function (w) { return !has(w) && match(w.name + ' ' + (w.tagline || '') + ' ' + (w.manager || '')); }).slice(0, 8);
        var ts = (ctx.teams || []).filter(function (tm) { return match(tm.name); }).slice(0, 4);
        fill(sug, (ts.length ? [h('div', { class: 'tl-group', text: 'Teams' })].concat(ts.map(function (tm) {
          var missing = workers.filter(function (w) { return !has(w) && tm.members.some(function (m) { return m.name === w.name; }); });
          return h('button', { type: 'button', class: 'tp-opt', disabled: !missing.length, onclick: function () {
            fill(sug, [thinking('Giving it to ' + tm.name + '…')]);
            missing.reduce(function (pr, w) { return pr.then(function () { return ctx.give(w, true); }); }, Promise.resolve()).then(ctx.reopen);
          } }, h('b', { text: tm.name }), h('span', { class: 'faint', text: missing.length ? ' · gives it to ' + plural(missing.length, 'worker', 'workers') : ' · everyone has it' }));
        })) : []).concat(ws.length ? [h('div', { class: 'tl-group', text: 'Workers' })].concat(ws.map(function (w) {
          return h('button', { type: 'button', class: 'tp-opt', onclick: function () {
            fill(sug, [thinking('Giving it to ' + w.name + '…')]);
            ctx.give(w, true).then(function (x) { if (x && x.ok === false) { sug.hidden = true; return; } ctx.reopen(); });
          } }, h('b', { text: w.name }), h('span', { class: 'faint', text: [w.tagline, w.manager && who(w.manager)].filter(Boolean).map(function (x) { return ' · ' + x; }).join('') }));
        })) : []).concat(!ts.length && !ws.length ? [h('p', { class: 'muted', style: 'margin:0;padding:12px', text: words ? 'Nobody matches.' : 'Every worker you can give it to has it.' })] : []));
        sug.hidden = false;
      };
      q.oninput = drawSug;
      q.onfocus = drawSug;
      adder = h('div', { class: 'stack', style: 'gap:6px' }, q, sug,
        h('span', { class: 'faint', style: 'font-size:12px', text: 'A worker you add shows here at once, and uses it from its next run.' }));
    }
    fill(holders, [h('div', { class: 'tp-head' }, h('h3', { class: 't-kind', text: 'Workers who have it · ' + rows.length }), p ? h('span', { class: 'faint', style: 'font-size:12px', text: 'Last 7 days' }) : null),
      list, adder, out]);
    // ---- rules
    if (!ctx.canEdit) { rules.hidden = true; return; }
    var mode = def.mode, picked = def.mode === 'only' ? def.calls.slice() : [];
    var seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Default scope for ' + t.name });
    var picks = h('div', { class: 'stack', style: 'gap:6px' });
    var said = h('span', { class: 'faint', style: 'font-size:12px' });
    var saveDef = function (value) {
      said.textContent = 'Saving…';
      return api('POST', '/api/admin/tools/' + encodeURIComponent(t.name) + '/scope', { default: value }).then(function (x) {
        if (x.ok === false) { said.textContent = ''; fill(out, [msg(x)]); return; }
        said.textContent = 'Saved';
        ctx.reopen();
      });
    };
    var drawSeg = function () {
      fill(seg, ['full', 'read', 'only'].map(function (m) {
        return h('button', { type: 'button', role: 'radio', 'aria-checked': mode === m ? 'true' : 'false', class: 'seg-b' + (mode === m ? ' on' : ''), text: SCOPE_LABEL[m], onclick: function () {
          mode = m; drawSeg();
          // Whole tool and read only save as they're picked; the calls to
          // pick need picking first.
          if (m !== 'only') return void saveDef(m === 'full' ? null : { mode: 'read' });
          if (!calls.length) { fill(picks, [h('span', { class: 'faint', text: 'Its calls show once it connects.' })]); return; }
          fill(picks, [h('div', { class: 'tp-card', style: 'max-height:220px;overflow:auto;padding:6px 10px' }, calls.map(function (c) {
            var box = h('input', { type: 'checkbox', checked: picked.indexOf(c.name) >= 0 });
            box.onchange = function () { if (box.checked) picked.push(c.name); else picked = picked.filter(function (x) { return x !== c.name; }); };
            return h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;font-size:13px;padding:4px 0' }, box, h('code', { text: c.name }), h('span', { class: 'faint', text: c.read ? 'reads' : 'changes' }));
          })), h('div', null, h('button', { class: 'btn small go', text: 'Save these calls', onclick: function () { saveDef({ mode: 'only', calls: picked }); } }))]);
        } });
      }));
    };
    drawSeg();
    fill(rules, [h('h3', { class: 't-kind', text: 'Rules' }),
      h('div', { class: 'tp-rules' },
        h('span', { class: 'tp-rl', text: 'Who can give it' }), ctx.level,
        h('span', { class: 'tp-rl', text: 'Default scope' }), h('div', { class: 'row', style: 'gap:10px' }, seg, said)),
      picks]);
  };
  if (ctx.canEdit) {
    fill(holders, [thinking('Reading who has it…')]);
    api('GET', '/api/admin/tools/' + encodeURIComponent(t.name) + '/scope').then(function (p) { draw(p && p.ok !== false ? p : null); }, function () { draw(null); });
  } else draw(null);
  return { holders: holders, rules: rules };
}

/// A worker as a file to take to another server: its job, flows, triggers
/// and tool scopes, and, if ticked, what it learned and its journal. The
/// other server's Hire page takes it. Opens under the page head.
function exportPanel(w, btn) {
  var note = document.getElementById('run-note');
  if (!note) return;
  var close = function () { note.textContent = ''; btn.setAttribute('aria-expanded', 'false'); };
  if (btn.getAttribute('aria-expanded') === 'true') return close();
  btn.setAttribute('aria-expanded', 'true');
  var learned = h('input', { type: 'checkbox', checked: true });
  var journal = h('input', { type: 'checkbox', checked: true });
  var out = h('div', { 'aria-live': 'polite' });
  var go_ = h('button', { class: 'btn go small', text: 'Download' });
  go_.onclick = function () {
    var restore = busy(go_, 'Exporting…');
    api('GET', '/api/workers/' + encodeURIComponent(w.id) + '/export?learned=' + (learned.checked ? 1 : 0) + '&journal=' + (journal.checked ? 1 : 0)).then(function (r) {
      restore(); out.textContent = '';
      if (r.ok === false) { out.appendChild(msg(r)); return; }
      var a = h('a', { href: URL.createObjectURL(new Blob([r.yaml], { type: 'text/yaml' })), download: r.filename });
      document.body.appendChild(a); a.click(); a.remove();
      append(out, [h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'Downloaded ' + r.filename + '. On the other server, open Hire → Bring a worker you built yourself. What stays behind:' }),
        h('ul', { style: 'margin:4px 0 0;padding-left:18px;font-size:13px' }, r.left.map(function (l) { return h('li', { class: 'faint', text: l }); }))]);
    });
  };
  note.replaceChildren(h('div', { class: 'panel pad stack', style: 'gap:8px;margin:8px 0' },
    h('b', { text: 'Export ' + w.name }),
    h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'A file that brings it to another server: its job, flows, triggers, how much of each tool it may use, and its tools’ setup without the keys.' }),
    h('label', { class: 'row', style: 'gap:8px;font-size:13.5px' }, learned, 'What it knows and has learned'),
    h('label', { class: 'row', style: 'gap:8px;font-size:13.5px' }, journal, 'Its journal, so it skips work it already did'),
    h('div', { class: 'row', style: 'gap:8px' }, go_, h('button', { class: 'btn quiet small', text: 'Cancel', onclick: close })),
    out));
}

/// One tool on a worker's card: whether the server has it, how much of it
/// the worker may use, and for its manager a way to narrow that: the whole
/// tool, only calls that read, or calls picked by name.
function toolScopeRow(w, t) {
  var scope = t.scope;
  var label = !scope ? null : scopeWords(scope) + (t.scopeFrom === 'default' ? ' · default' : '');
  var editor = h('div', { class: 'stack', style: 'gap:8px;padding:6px 0 4px 18px' });
  editor.hidden = true;
  var save = function (value, btn) {
    var restore = busy(btn, 'Saving…');
    var patch = {}; patch[t.name] = value;
    api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { toolScopes: patch } }).then(function (x) {
      restore();
      if (x.ok === false) { editor.appendChild(msg(x)); return; }
      render();
    });
  };
  var open = function () {
    editor.hidden = !editor.hidden;
    if (editor.hidden || editor.childNodes.length) return;
    var mode = !scope || t.scopeFrom === 'default' ? 'default' : scope.mode;
    var pick = h('select', { 'aria-label': 'How much of ' + t.name + ' ' + w.name + ' may use', style: 'width:auto' },
      [['default', 'The org’s default' + (t.scopeFrom === 'default' ? ' (' + scopeWords(scope) + ')' : ' (whole tool)')], ['full', 'The whole tool'], ['read', 'Read only: refuse anything that changes something'], ['only', 'Only the calls I pick']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: o[0] === mode }); }));
    var calls = h('div', { class: 'stack', style: 'gap:4px;max-height:220px;overflow:auto' });
    var go_ = h('button', { class: 'btn go small', text: 'Save' });
    var drawCalls = function () {
      calls.textContent = '';
      if (pick.value !== 'only') return;
      calls.appendChild(h('span', { class: 'faint', text: 'Loading its calls…' }));
      api('GET', '/api/tools/' + encodeURIComponent(t.name) + '/calls').then(function (r) {
        calls.textContent = '';
        if (r.ok === false || !r.tools.length) { calls.appendChild(h('span', { class: 'faint', text: r.ok === false ? r.error : 'It reports no calls.' })); return; }
        var on = scope && scope.mode === 'only' ? scope.calls : [];
        // Only own picks: a default list is the org's, not this worker's.
        r.tools.forEach(function (c) {
          var id = 'call-' + t.name + '-' + c.name;
          calls.appendChild(h('label', { for: id, class: 'row', style: 'gap:8px;flex-wrap:nowrap;font-size:13px' },
            h('input', { type: 'checkbox', id: id, value: c.name, checked: on.indexOf(c.name) >= 0 }), h('code', { text: c.name })));
        });
      });
    };
    pick.onchange = drawCalls;
    go_.onclick = function () {
      if (pick.value === 'default') return save(null, go_);
      if (pick.value === 'full') return save({ mode: 'full' }, go_);
      if (pick.value === 'read') return save({ mode: 'read' }, go_);
      var picked = [].slice.call(calls.querySelectorAll('input:checked')).map(function (i) { return i.value; });
      save({ mode: 'only', calls: picked }, go_);
    };
    append(editor, [pick, calls, h('div', { class: 'row', style: 'gap:8px' }, go_,
      h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Calls outside it are refused, even with your OK. Wider than the org’s default needs an admin.' }))]);
    drawCalls();
  };
  return h('div', { class: 'stack', style: 'gap:0' },
    h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('span', { class: 'sdot ' + (t.ok ? 'ok' : 'bad') }), h('span', { style: 'flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', title: t.name, text: t.name }),
      label ? h('span', { class: 'badge', text: label }) : null,
      t.ok ? h('span', { class: 'faint', text: t.shared ? 'Every worker has it' : 'Installed' }) : state.me.admin ? h('button', { class: 'linkish', style: 'color:var(--bad);font-size:13px', text: 'Not on this server — install', onclick: function () { go('setup', { setupTab: 'tools' }); } }) : h('span', { class: 'faint', style: 'color:var(--bad)', text: 'Not on this server' }),
      !t.shared && w.youManage ? h('button', { class: 'linkish', style: 'font-size:13px', text: 'Take it off', 'aria-label': 'Take ' + t.name + ' off ' + w.name, onclick: function (e) { takeToolOff(w, t.name, e.target); } }) : null,
      w.youManage && t.ok ? h('button', { class: 'linkish', style: 'font-size:13px', 'aria-expanded': 'false', text: 'Scope', onclick: function (e) { open(); e.target.setAttribute('aria-expanded', editor.hidden ? 'false' : 'true'); } }) : null),
    editor);
}

/// A worker's own files, asked for once a minute at most: the Files tab
/// and the links in its replies share the list.
var workerFilesCache = {};
function workerFiles(workerId) {
  var hit = workerFilesCache[workerId];
  if (hit && Date.now() - hit.at < 60 * 1000) return Promise.resolve(hit.files);
  return api('GET', '/api/workers/' + encodeURIComponent(workerId) + '/files').then(function (x) {
    if (x.ok === false) return [];
    workerFilesCache[workerId] = { at: Date.now(), files: x.files };
    return x.files;
  }, function () { return []; });
}

/// A path in a reply to a file in the worker's own folder (a report it
/// built while answering) becomes a button that opens it. The rest of the
/// reply is left as it was.
function linkFiles(node, workerId, workerName) {
  var marker = '/worker-files/' + workerId + '/';
  if ((node.textContent || '').indexOf(marker) < 0) return node;
  workerFiles(workerId).then(function (files) {
    var byName = {};
    files.forEach(function (f) { byName[f.name] = f; });
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    var hits = [];
    while (walker.nextNode()) if (walker.currentNode.nodeValue.indexOf(marker) >= 0) hits.push(walker.currentNode);
    hits.forEach(function (text) {
      var parts = text.nodeValue.split(/(\S*\/worker-files\/[\w-]+\/\S+)/);
      var frag = document.createDocumentFragment();
      parts.forEach(function (part) {
        var at = part.indexOf(marker);
        var f = at >= 0 ? byName[part.slice(at + marker.length).replace(/[).,;:]+$/, '')] : null;
        if (!f) { frag.appendChild(document.createTextNode(part)); return; }
        frag.appendChild(h('button', { class: 'btn small', title: f.name, onclick: function () { openRunFile(f, workerName + ' · its files'); } }, icon('doc', 14), ' ' + f.name.split('/').pop()));
      });
      // A path shown as code becomes the button itself, not a button in code.
      var host = /** @type {Element} */ (text.parentNode);
      if (host && host.tagName === 'CODE' && host.childNodes.length === 1) host.replaceWith(frag);
      else /** @type {ChildNode} */ (text).replaceWith(frag);
    });
  });
  return node;
}

/// Everything a worker has made, newest first, by day: reports it filed
/// from runs and files it wrote while answering. Each opens in the panel.
function filesView(w) {
  var box = h('div', { class: 'stack', style: 'gap:14px' }, thinking('Loading its files…'));
  var q = h('input', { type: 'search', placeholder: 'Search its files', 'aria-label': 'Search ' + w.name + '’s files', style: 'max-width:280px' });
  var list = h('div', { class: 'stack', style: 'gap:14px' });
  var all = [];
  var draw = function () {
    var words = q.value.trim().toLowerCase();
    var shown = all.filter(function (f) { return !words || f.name.toLowerCase().indexOf(words) >= 0; });
    list.textContent = '';
    if (!shown.length) { list.appendChild(h('p', { class: 'muted', text: all.length ? 'Nothing matches.' : w.name + ' hasn’t made any files yet. Reports from its runs, and files it writes while answering, land here.' })); return; }
    var days = [];
    shown.forEach(function (f) {
      var day = dayLabel(f.at);
      var last = days[days.length - 1];
      if (!last || last.day !== day) days.push(last = { day: day, files: [] });
      last.files.push(f);
    });
    // A run leaves several files in one folder (its plan, its diff, the
    // pull request's text): one entry per piece of work, its files on it,
    // rather than plan.md, diff and pull-request.md over and over.
    var workOf = function (f) {
      if (f.name.indexOf('/') <= 0) return '';
      var label = f.name.slice(0, f.name.lastIndexOf('/')).split('/').pop()
        .replace(/^\d{4}-\d{2}-\d{2}-\d{4}-/, '').replace(/^(errand|shift-\d+)-/, '').replace(/[-_]+/g, ' ').trim();
      return label ? label.charAt(0).toUpperCase() + label.slice(1) : '';
    };
    var fileBtn = function (f, sub) {
      var base = f.name.split('/').pop();
      return h('button', { type: 'button', class: 'fl-file', title: base + ' · ' + fileSize(f.bytes), onclick: function () { openRunFile(f, w.name + ' · ' + sub); } }, icon('doc', 13), h('span', { text: base }));
    };
    days.forEach(function (d) {
      var works = [], byWork = {};
      d.files.forEach(function (f) {
        var k = f.name.slice(0, Math.max(0, f.name.lastIndexOf('/'))) || f.name;
        if (!byWork[k]) works.push(byWork[k] = { label: workOf(f), files: [], at: f.at });
        byWork[k].files.push(f);
      });
      list.appendChild(h('section', { class: 'panel', 'aria-label': d.day },
        h('div', { class: 'wl-day', text: d.day }),
        works.map(function (g) {
          if (!g.label) {
            // A report on its own ("2026-11-23-1251-errand-pr-26596-….md"),
            // named for the work it reports on.
            var f = g.files[0], base = f.name.split('/').pop();
            var named = /^\d{4}-\d{2}-\d{2}-\d{4}-/.test(base) ? base.replace(/\.md$/i, '').replace(/^\d{4}-\d{2}-\d{2}-\d{4}-/, '').replace(/^(errand|shift-\d+)-/, '').replace(/[-_]+/g, ' ').trim() : '';
            named = named ? named.charAt(0).toUpperCase() + named.slice(1) : '';
            return h('button', { class: 'wl-row', style: 'grid-template-columns:auto 1fr auto;width:100%;text-align:left', onclick: function () { openRunFile(f, w.name + ' · its files'); } },
              icon('doc', 16),
              h('span', { class: 'stack', style: 'gap:2px;min-width:0' }, h('span', { class: 'wl-title', text: named || base }), named ? h('span', { class: 'wl-sub', text: 'Its report · ' + base }) : null),
              h('span', { class: 'wl-meta', text: clock(f.at) + ' · ' + fileSize(f.bytes) }));
          }
          return h('div', { class: 'wl-row fl-work', style: 'grid-template-columns:auto 1fr auto' },
            icon('library', 16),
            h('span', { class: 'stack', style: 'gap:6px;min-width:0' }, h('span', { class: 'wl-title', text: g.label }),
              h('span', { class: 'fl-files' }, g.files.map(function (f) { return fileBtn(f, g.label); }))),
            h('span', { class: 'wl-meta', text: clock(g.at) + ' · ' + plural(g.files.length, 'file', 'files') }));
        })));
    });
  };
  q.oninput = draw;
  workerFiles(w.id).then(function (files) {
    all = files;
    box.textContent = '';
    append(box, [h('div', { class: 'row', style: 'justify-content:space-between' }, h('p', { class: 'muted', style: 'margin:0', text: 'What ' + w.name + ' has made, newest first. Open one to read it, or download it.' }), q), list]);
    draw();
  });
  return box;
}

/// A picture for a worker or a team: search about 1,600 of Microsoft's
/// Fluent pictures by name (people by role, animals, things), or draw
/// avatars, or link an image of your own. Saves as it's picked. Slack needs
/// a public https image, which is why it's a link, not an upload.
/// \x60who\x60: { id, name, avatarUrl }; \x60put(url|null)\x60 saves and returns the reply;
/// \x60pick()\x60, when given, has one picked for it from its job.
/// Who may ask a worker things, in a word or two: the same rule the
/// server uses, people who can see it.
function askers(w) {
  var a = w.audience;
  var picked = a && ((a.people || []).length + (a.groups || []).length + (a.roles || []).length);
  return picked ? 'Picked people' : w.visibility === 'org' ? 'Anyone' : w.visibility === 'team' ? 'Its team' : 'Only ' + (w.youManage ? 'you' : w.manager ? who(w.manager) : 'its manager');
}
/// The same, as a line, with where it answers on its own.
function whoCanAsk(w) {
  var ch = (w.slackHomeChannels || []).length;
  return askers(w) + ' can ask' + (ch ? ' · ' + plural(ch, 'home channel', 'home channels') : '');
}
/// Who may give a team tasks.
function teamBriefers(t) {
  if (t.picked) return 'Picked people can give it tasks';
  return t.whoCanBrief === 'org' ? 'Anyone can give it tasks' : t.whoCanBrief === 'team' ? 'Its members’ teams can give it tasks' : 'Its members’ managers can give it tasks';
}
/// Who may put work into a process. One made before processes had a
/// say in this is open to everyone, as it was.
function processStarters(p) {
  var a = p.whoStarts || { who: 'everyone', groups: [] };
  if (a.who === 'everyone') return 'Anyone can put work in';
  if (a.who === 'private') return 'Only its owner can put work in';
  if (a.who === 'team' && a.groups.length) return a.groups.join(', ') + ' can put work in';
  return 'Picked people can put work in';
}

function picturePicker(who, put, pick) {
  var out = h('div', { 'aria-live': 'polite' });
  var now = h('div', { class: 'row', style: 'gap:12px' });
  var grid = h('div', { class: 'picgrid' });
  // Opens on the portraits; a search goes to Fluent.
  var kind = 'portraits';
  var save = function (url, b) {
    var restore = b ? busy(b, '…') : function () {};
    return put(url).then(function (x) {
      restore();
      if (x.ok === false) { out.replaceChildren(msg(x)); return; }
      who.avatarUrl = url || undefined;
      if (url) PICTURES[who.id] = url; else delete PICTURES[who.id];
      drawNow();
      [].forEach.call(grid.children, function (c) { if (c._url) c.setAttribute('aria-pressed', c._url === url ? 'true' : 'false'); });
      out.replaceChildren(msg(x, url ? 'Saved. Its Slack messages use it from now on.' : 'Back to initials.'));
    });
  };
  var drawNow = function () {
    // setChildren, not replaceChildren: that writes a null out as "null".
    setChildren(now, [avatar(who.id, who.name, 'xxl'), toggle,
      who.avatarUrl ? h('button', { class: 'linkish', style: 'font-size:13px', text: 'Use initials', title: 'Its initials here, and on an initials tile in Slack', onclick: function (e) { save(null, e.target); } })
        : h('span', { class: 'faint', style: 'font-size:13px', text: 'Its initials, here and on its Slack messages.' })].filter(Boolean));
    // Every other place on the page it's drawn: the header, its rows.
    [].forEach.call(document.querySelectorAll('[data-face="' + who.id + '"]'), function (el) {
      if (now.contains(el)) return;
      var size = (el.className.match(/\b(xs|s|m|l|xl)\b/) || [])[1] || 'm';
      el.replaceWith(avatar(who.id, who.name, size));
    });
  };
  var q = h('input', { type: 'search', placeholder: 'Search pictures: owl, detective, robot, pixel…', 'aria-label': 'Search pictures', style: 'flex:1;min-width:200px' });
  // Shut until asked for; the pictures load the first time it opens.
  var panel = null, loaded = false;
  var toggle = h('button', { type: 'button', class: 'btn small', 'aria-expanded': 'false', text: 'Change picture' });
  var setOpen = function (open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.textContent = open ? 'Done' : 'Change picture';
    if (open && !loaded) { loaded = true; drawTones(); load(); }
    if (open) q.focus();
  };
  toggle.onclick = function () { setOpen(panel.hidden); };
  var timer = null, asked = 0;
  // Fluent's people come in five skin tones besides the default yellow.
  var tone = '';
  var TONES = [['', '#f5c33b', 'Default'], ['Light', '#f7d7c4', 'Light'], ['Medium-Light', '#e2b590', 'Medium light'], ['Medium', '#c68e62', 'Medium'], ['Medium-Dark', '#8f5e3c', 'Medium dark'], ['Dark', '#5b3a29', 'Dark']];
  var tones = h('span', { class: 'row tones', role: 'group', 'aria-label': 'Skin tone for people' });
  var drawTones = function () {
    tones.replaceChildren.apply(tones, TONES.map(function (t) {
      return h('button', { type: 'button', class: 'tone', title: t[2], 'aria-label': t[2] + ' skin tone', 'aria-pressed': tone === t[0] ? 'true' : 'false', style: 'background:' + t[1], onclick: function () { tone = t[0]; kind = 'fluent'; drawTones(); load(); } });
    }));
  };
  // Drawn pictures by kind: All, People, Robots…
  var group = '';
  var kinds = h('div', { class: 'row', role: 'group', 'aria-label': 'Kind of drawn picture', style: 'gap:6px;flex-wrap:wrap' });
  kinds.style.display = 'none';
  var drawKinds = function (groups) {
    kinds.replaceChildren.apply(kinds, [{ id: '', label: 'All' }].concat(groups).map(function (g) {
      return h('button', { type: 'button', class: 'btn small' + (group === g.id ? '' : ' quiet'), 'aria-pressed': group === g.id ? 'true' : 'false', text: g.label, onclick: function () { group = g.id; load(); } });
    }));
  };
  // more: Draw more, added under what's there. Anything else starts over.
  var load = function (more) {
    more = more === true;
    var mine = ++asked;
    drawn.textContent = kind === 'drawn' ? 'Draw more' : 'Drawn pictures';
    kinds.style.display = kind === 'drawn' ? 'flex' : 'none';
    portraits.className = 'btn small' + (kind === 'portraits' ? '' : ' quiet');
    // Skin tones are Fluent's; the portraits and drawn pictures have their own.
    tones.style.display = kind === 'fluent' ? '' : 'none';
    grid.className = 'picgrid' + (kind === 'portraits' ? ' portraits' : '');
    // Each choice shows on its own colour (below), not all on this worker's.
    grid.style.removeProperty('--tint');
    if (!more) grid.replaceChildren(thinking(kind === 'drawn' ? 'Drawing some…' : 'Looking…'));
    api('GET', '/api/avatars?' + (kind === 'portraits' ? 'kind=portraits' : kind === 'drawn' ?'kind=drawn' + (group ? '&group=' + encodeURIComponent(group) : '') : 'q=' + encodeURIComponent(q.value.trim()) + (tone ? '&tone=' + tone : ''))).then(function (x) {
      if (mine !== asked) return;
      if (x.ok === false) { if (more) out.replaceChildren(msg(x)); else grid.replaceChildren(msg(x)); return; }
      if (x.groups && kind === 'drawn') drawKinds(x.groups);
      if (!x.choices.length) { grid.replaceChildren(h('p', { class: 'muted', style: 'margin:0;grid-column:1/-1', text: 'Nothing called that. Try one word: owl, robot, chart, judge.' })); return; }
      var pics = x.choices.map(function (c) {
        var b = h('button', { type: 'button', title: c.style, 'aria-pressed': c.url === who.avatarUrl ? 'true' : 'false', 'aria-label': 'Use ' + c.style.replace(/-/g, ' '), onclick: function () { save(c.url); } },
          h('img', { src: c.preview || c.url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', style: '--tint:' + picTint(who.id, c.url) }));
        b._url = c.url;
        return b;
      });
      // Portraits come grouped: a label over each group.
      if (kind === 'portraits' && x.groups) {
        var labels = {}, last = null, headed = [];
        x.groups.forEach(function (g) { labels[g.id] = g.label; });
        x.choices.forEach(function (c, i) {
          if (c.group && c.group !== last) { last = c.group; headed.push(h('div', { class: 'picgroup', text: labels[c.group] || c.group })); }
          headed.push(pics[i]);
        });
        pics = headed;
      }
      if (more) { grid.append.apply(grid, pics); grid.scrollTop = grid.scrollHeight; }
      else grid.replaceChildren.apply(grid, pics);
    });
  };
  q.oninput = function () { kind = 'fluent'; clearTimeout(timer); timer = setTimeout(load, 250); };
  var drawn = h('button', { class: 'btn small', text: 'Drawn pictures', onclick: function () { var more = kind === 'drawn'; kind = 'drawn'; q.value = ''; load(more); } });
  var portraits = h('button', { class: 'btn small', text: 'Portraits', onclick: function () { kind = 'portraits'; q.value = ''; load(); } });
  var auto = pick ? h('button', { class: 'btn small', text: 'Pick one for me', title: 'Picks a picture that suits its job' }) : null;
  if (auto) auto.onclick = function () {
    var restore = busy(auto, 'Picking…');
    pick().then(function (x) {
      restore();
      if (x.ok === false) { out.replaceChildren(msg(x)); return; }
      who.avatarUrl = x.avatarUrl; PICTURES[who.id] = x.avatarUrl;
      drawNow();
      out.replaceChildren(msg(x, 'Picked one that suits its job. Not right? Press again, or search.'));
    });
  };
  var link = h('input', { type: 'url', placeholder: 'https://… a square PNG or JPG', 'aria-label': 'Link to a picture for ' + who.name, style: 'max-width:300px' });
  var useLink = h('button', { class: 'btn small', text: 'Use this link' });
  useLink.onclick = function () {
    var url = link.value.trim();
    if (!/^https:\/\/\S+$/.test(url)) { out.replaceChildren(h('div', { class: 'msg err', text: 'Use an https:// link to an image Slack can reach.' })); return; }
    save(url, useLink).then(function () { link.value = ''; });
  };
  panel = h('div', { class: 'picpanel', hidden: true },
    h('div', { class: 'row', style: 'gap:8px' }, q, tones),
    h('div', { class: 'row', style: 'gap:8px' }, portraits, auto, drawn),
    kinds,
    grid,
    h('details', null, h('summary', null, 'Use your own image…'),
      h('div', { class: 'stack', style: 'gap:8px' },
        h('div', { class: 'row', style: 'gap:8px' }, link, useLink),
        h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Portraits: overcli’s own, public domain (CC0). Pictures: Fluent Emoji, © Microsoft, MIT licence. Drawn pictures: DiceBear’s public-domain styles (CC0), from random seeds. No names are sent.' }))));
  drawNow();
  // Its face in a page's header opens straight onto the picker.
  if (state.openPicker === who.id) { state.openPicker = null; setOpen(true); }
  return h('div', { class: 'stack', style: 'gap:12px' }, now, panel, out);
}

/// Its journal: the notes it keeps (standing instructions, from people and
/// from itself, read by every turn it plans), then what it did, newest
/// first. Managers add a note or take one back.
var JOURNAL_KIND = { shift: 'Checked in', proposed: 'Proposed', launched: 'Started', approved: 'You approved', rejected: 'Turned down', completed: 'Finished', failed: 'Failed', errand: 'Asked', delegated: 'Handed on', demoted: 'Trust lowered', compacted: 'Tidied up' };
/// The steps one piece of work goes through, in order, and how its line
/// names them.
var JOURNAL_STEP = { proposed: 0, approved: 1, rejected: 1, launched: 2, completed: 3, failed: 3 };
var JOURNAL_STEP_WORD = { proposed: 'Proposed', approved: 'you OK’d', rejected: 'turned down', launched: 'started', completed: 'finished', failed: 'failed' };
/// Its journal: the notes it keeps (on Job), and what it did (on Activity).
/// part is 'notes' or 'history' for just one; both when left out.
function journalView(w, part) {
  var box = h('div', { class: 'stack', style: 'gap:16px' }, thinking(part === 'notes' ? 'Loading its notes…' : 'Loading what it did…'));
  var built = false;
  var notesBox = h('div', { class: 'jl-notelist' });
  var notesCount = h('span', { class: 'sec-count' });
  var list = h('div', { class: 'jl-list' });
  var more = h('div');
  var out = h('div', { 'aria-live': 'polite' });
  var entries = [];
  var drawNotes = function (x) {
    notesBox.replaceChildren.apply(notesBox, x.notes.length ? x.notes.map(function (n) {
      var forget = x.canChange ? h('button', { class: 'btn small', text: 'Remove', onclick: function () {
        var restore = busy(forget, 'Removing…');
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/journal/forget', { entryId: n.id }).then(function (r) { restore(); if (r.ok === false) { out.replaceChildren(msg(r)); return; } load(); });
      } }) : null;
      return h('div', { class: 'jl-note' },
        h('span', { class: 'jl-note-text', text: n.note }), h('span', { class: 'jl-mono', text: when(n.at) }), forget);
    }) : [h('p', { class: 'muted', style: 'margin:0;padding:14px 18px', text: 'No notes yet.' })]);
    notesCount.textContent = x.notes.length ? String(x.notes.length) : '';
  };
  // A piece of work leaves up to four entries (proposed, approved, started,
  // finished); they read as one row with its steps on a line, in the order
  // they happen, whatever order they were written in within a minute.
  var drawEntries = function () {
    list.textContent = '';
    if (!entries.length) { list.appendChild(h('p', { class: 'muted', style: 'margin:0;padding:16px 18px', text: 'Nothing yet. Its check-ins, questions and runs land here.' })); return; }
    var rows = [];
    var groups = {};
    entries.forEach(function (e) {
      if (!(e.kind in JOURNAL_STEP)) { rows.push({ at: e.at, one: e }); return; }
      var key = e.orchestrationId ? e.orchestrationId + '|' + e.title : e.id.replace(/:(proposed|approved|launched|completed|failed|rejected)$/, '');
      var g = groups[key];
      if (!g) rows.push(g = groups[key] = { at: e.at, steps: [] });
      g.steps.push(e);
      g.at = Math.max(g.at, e.at);
    });
    rows.sort(function (a, b) { return b.at - a.at; });
    var show = state.jlFilter || 'all';
    rows = rows.filter(function (r) { return show === 'all' || (show === 'work' ? !!r.steps : r.one && r.one.kind === 'errand'); });
    if (!rows.length) { list.appendChild(h('p', { class: 'muted', style: 'margin:0;padding:16px 18px', text: show === 'work' ? 'No work in what’s loaded.' : 'No answers in what’s loaded.' })); return; }
    var days = [];
    rows.forEach(function (r) {
      var day = dayLabel(r.at);
      var last = days[days.length - 1];
      if (!last || last.day !== day) days.push(last = { day: day, items: [] });
      last.items.push(r);
    });
    days.forEach(function (d) {
      list.appendChild(h('section', { class: 'jl-day', 'aria-label': d.day }, h('div', { class: 'wl-day', text: d.day }),
        d.items.map(function (r) { return r.one ? journalOne(r.one) : journalWork(r.steps); })));
    });
  };
  // Where a row leads: its thread on Conversation, found there by the run
  // or batch it holds (a trigger's or an ask's thread takes in its batch).
  // All of it, just the work (one row per piece), or just its answers.
  var filterSeg = function () {
    var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' });
    var draw = function () {
      seg.textContent = '';
      [['all', 'All'], ['work', 'Work'], ['answers', 'Answers']].forEach(function (c) {
        seg.appendChild(h('button', { type: 'button', text: c[1], 'aria-pressed': (state.jlFilter || 'all') === c[0] ? 'true' : 'false', onclick: function () { state.jlFilter = c[0]; draw(); drawEntries(); } }));
      });
    };
    draw();
    return seg;
  };
  var openThread = function (hint) {
    return function () { state.wlSel = state.wlSel || {}; state.wlSel[w.id] = hint; state.workerTab = 'talk'; render(); };
  };
  var row = function (hint, label, cells) {
    return hint ? openCard('wl-row jl-row', label, openThread(hint), cells) : h('div', { class: 'wl-row jl-row' }, cells);
  };
  var journalWork = function (steps) {
    steps.sort(function (a, b) { return JOURNAL_STEP[a.kind] - JOURNAL_STEP[b.kind] || a.at - b.at; });
    var last = steps[steps.length - 1];
    var bad = last.kind === 'failed' || last.kind === 'rejected';
    var started = steps.filter(function (e) { return e.kind === 'launched'; })[0];
    var took = started && (last.kind === 'completed' || last.kind === 'failed') ? last.at - started.at : 0;
    var prev = '';
    var track = steps.map(function (e) {
      var t = clock(e.at);
      var line = JOURNAL_STEP_WORD[e.kind] + (t !== prev ? ' ' + t : '');
      prev = t;
      return line;
    }).join(' → ') + (took >= 60000 ? ' · took ' + secs(took) : '');
    var note = steps.filter(function (e) { return e.note; }).pop();
    var cost = steps.reduce(function (n, e) { return n + (e.costUSD || 0); }, 0);
    var run = steps.filter(function (e) { return e.runId; })[0];
    var hint = run ? 'run:' + run.runId : last.orchestrationId ? 'batch:' + last.orchestrationId : null;
    return row(hint, last.title, [
      jlMark(bad ? 'bad' : last.kind === 'completed' ? 'ok' : last.kind === 'launched' ? 'working' : '', JOURNAL_KIND[last.kind]),
      h('span', { class: 'jl-main' },
        h('span', { class: 'wl-title', text: last.title }),
        h('span', { class: 'wl-sub', text: (last.kind === 'completed' ? '' : JOURNAL_KIND[last.kind] + ' · ') + track }),
        note ? h('span', { class: 'wl-sub', text: note.note }) : null),
      h('span', { class: 'jl-mono', text: cost ? money(cost) : '' }),
      h('span', { class: 'jl-mono', text: clock(last.at) })]);
  };
  // One entry of its own: a check-in, an answer, a handoff. An answer is
  // the worker's own words, so it renders as it does in Conversation, two
  // lines at first.
  var journalOne = function (e) {
    var bad = e.kind === 'demoted';
    var reply = null;
    // An ask it answered in words is noted "Nothing launched — <answer>";
    // one that became work is noted with what it proposed.
    var said = e.kind === 'errand' && /^Nothing launched — /.test(e.note || '') ? e.note.replace(/^Nothing launched — /, '') : '';
    if (said) {
      // Closed, it's two whole lines of plain text (a clamp can't stop
      // cleanly inside rendered paragraphs); open, it renders as it does in
      // Conversation.
      var short = h('p', { class: 'jl-reply clamp', text: said.replace(/[\x60*_#>]/g, '').replace(/\s+/g, ' ').trim() });
      var full = h('div', { class: 'jl-reply', hidden: true }, md(said));
      var toggle = said.length > 110 ? h('button', { class: 'linkish', style: 'font-size:12.5px;color:var(--go);justify-self:start', text: 'Show more', onclick: function () {
        var open = full.hidden;
        full.hidden = !open; short.hidden = open;
        toggle.textContent = open ? 'Show less' : 'Show more';
      } }) : null;
      reply = [short, full, toggle];
    }
    var hint = e.kind === 'shift' ? 'shift:' + e.id : e.runId ? 'run:' + e.runId : e.orchestrationId ? 'batch:' + e.orchestrationId : null;
    var word = said ? 'Answered' : JOURNAL_KIND[e.kind] || e.kind;
    return row(hint, e.title || word, [
      jlMark(bad ? 'bad' : said ? 'ok' : '', word),
      h('span', { class: 'jl-main' },
        h('span', { class: 'wl-title', text: e.title || word }),
        reply || (e.note ? h('span', { class: 'wl-sub', text: (said || !e.title ? '' : word + ' · ') + e.note }) : !said && e.title ? h('span', { class: 'wl-sub', text: word }) : null)),
      h('span', { class: 'jl-mono', text: e.costUSD ? money(e.costUSD) : '' }),
      h('span', { class: 'jl-mono', text: clock(e.at) })]);
  };
  // A row's state as an icon; its word is its label, and shows in the row
  // only when it isn't the usual ending.
  var jlMark = function (cls, word) {
    return h('span', { class: 'jl-mark ' + (cls || 'plain'), role: 'img', 'aria-label': word, title: word },
      cls === 'ok' ? icon('check', 13) : cls === 'bad' ? icon('x', 13) : h('i'));
  };
  var page = function (before) {
    return api('GET', '/api/workers/' + encodeURIComponent(w.id) + '/journal' + (before ? '?before=' + before : ''));
  };
  var showMore = function (x) {
    fill(more, x.nextBefore ? h('div', { class: 'jl-more' }, h('button', { class: 'btn small', text: 'Show older', onclick: function (ev) {
      var restore = busy(ev.target, 'Loading…');
      page(x.nextBefore).then(function (y) { restore(); if (y.ok === false) return; entries = entries.concat(y.entries); drawEntries(); showMore(y); });
    } })) : null);
  };
  var load = function () {
    page().then(function (x) {
      if (x.ok === false) { box.replaceChildren(msg(x)); return; }
      entries = x.entries;
      drawNotes(x); drawEntries(); showMore(x);
      if (built) return;
      built = true;
      var input = h('textarea', { placeholder: 'e.g. Always link the pull request on the ticket', 'aria-label': 'Note for ' + w.name, maxlength: '600', style: 'min-height:64px' });
      var add = h('button', { class: 'btn', text: 'Add note' });
      add.onclick = function () {
        if (!input.value.trim()) { input.focus(); return; }
        var restore = busy(add, 'Adding…');
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/journal', { note: input.value }).then(function (r) { restore(); out.replaceChildren(msg(r, 'Noted. Its next turn reads it.')); if (r.ok !== false) { input.value = ''; load(); } });
      };
      input.onkeydown = function (e) { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) add.click(); };
      box.replaceChildren.apply(box, [
        // Notes: a box of its own, each note a row, a box for another under them.
        part === 'history' ? null : h('section', { class: 'sec journal-notes', 'aria-label': 'Notes it keeps' },
          h('div', { class: 'sec-head' }, h('span', { class: 'row', style: 'gap:8px' }, h('h2', { class: 'label', text: 'Notes it keeps' }), notesCount),
            h('span', { class: 'faint', style: 'font-size:12.5px;text-align:right', text: 'Every turn it plans reads these. Tell ' + w.name + ' how to work differently, here or in a conversation.' })),
          notesBox,
          x.canChange ? h('div', { class: 'jl-add' }, input, h('div', { class: 'row', style: 'gap:10px' }, add, h('span', { class: 'faint', style: 'font-size:12.5px', text: '⌘ Enter adds it' }))) : null,
          out),
        part === 'notes' ? null : h('section', { class: 'sec', 'aria-label': 'What it did' },
          h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'What it did' }), filterSeg()),
          list, more)].filter(Boolean));
    });
  };
  load();
  return box;
}

function openRunFile(f, sub) {
  openReader(f.name.split('/').pop(), sub, function (put) { fileView(f).then(put); },
    'file/' + f.url.split('/')[2] + '/' + encodeURIComponent(f.name));
}

/// A run file, shown as what it is: an HTML report in a sandboxed frame
/// (served on its own origin, so its scripts never see this page), an
/// image as itself, a test's video played, Markdown rendered, other text as text.
function fileView(f, tall) {
  var base = f.name.split('/').pop();
  var html = /\.html?$/i.test(base);
  var actions = h('div', { class: 'row', style: 'gap:6px;margin-bottom:12px' },
    h('a', { class: 'btn small', href: f.url + '?download=1', download: base, text: 'Download' }),
    html ? h('a', { class: 'btn small', href: f.url, target: '_blank', rel: 'noopener', text: 'Open in a new tab ↗' }) : null,
    f.bytes ? h('span', { class: 'faint', text: fileSize(f.bytes) }) : null);
  if (html) return Promise.resolve([actions, h('iframe', { class: 'file-frame' + (tall ? ' tall' : ''), src: f.url, sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox', title: base })]);
  if (/\.(png|jpe?g|gif|webp)$/i.test(base)) return Promise.resolve([actions, h('img', { src: f.url, alt: base, style: 'max-width:100%;border-radius:8px' })]);
  if (/\.webm$/i.test(base)) return Promise.resolve([actions, h('video', { src: f.url, controls: true, preload: 'metadata', 'aria-label': base, style: 'width:100%;border-radius:8px;background:#000' })]);
  if (!TEXT_FILE.test(base)) return Promise.resolve([actions, h('p', { class: 'muted', text: 'This kind of file opens on your computer. Download it to see it.' })]);
  return fetch(f.url).then(function (res) {
    return res.text().then(function (text) {
      if (!res.ok) return [h('div', { class: 'msg err', text: text })];
      return [actions, /\.(md|markdown)$/i.test(base) ? md(text) : h('pre', { class: 'wc-out', text: text })];
    });
  }, function () { return [h('div', { class: 'msg err', text: 'Could not load the file.' })]; });
}

function openReader(title, sub, load, popHash) {
  var prev = document.getElementById('reader');
  if (prev) prev.remove();
  var body = h('div', { class: 'reader-body' }, thinking('Loading…'));
  var close = function () { wrap.remove(); document.removeEventListener('keydown', onKey); };
  var onKey = function (e) { if (e.key === 'Escape') close(); };
  var shut = h('button', { class: 'btn small', 'aria-label': 'Close', text: 'Close', onclick: close });
  // Wider, for a long report or a wide table; remembered for next time.
  var wide = read('overcli-reader-wide') === '1';
  var panel = h('aside', { class: 'reader' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
  var grow = h('button', { class: 'btn small', 'aria-pressed': wide ? 'true' : 'false', text: wide ? 'Narrow' : 'Expand' });
  grow.onclick = function () {
    wide = !wide; panel.classList.toggle('wide', wide);
    grow.textContent = wide ? 'Narrow' : 'Expand'; grow.setAttribute('aria-pressed', wide ? 'true' : 'false');
    store('overcli-reader-wide', wide ? '1' : null);
  };
  // Its own page, in a new tab: to read side by side, or keep open.
  var pop = popHash ? h('a', { class: 'btn small', href: '#' + popHash, target: '_blank', rel: 'noopener', text: 'Pop out ↗' }) : null;
  append(panel, [h('div', { class: 'reader-head' }, h('div', { class: 'stack', style: 'gap:2px;min-width:0' }, h('b', { style: 'font-size:16px', text: title }), sub ? h('span', { class: 'faint', text: sub }) : null),
      h('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, grow, pop, shut)),
    body]);
  var wrap = h('div', { id: 'reader', class: 'reader-wrap' }, h('div', { class: 'reader-back', onclick: close }), panel);
  document.body.appendChild(wrap);
  document.addEventListener('keydown', onKey);
  shut.focus();
  load(function (nodes) { body.textContent = ''; append(body, nodes); });
  return close;
}

/// The first thing a report says, for the card: past headings and rules.
function previewOf(text) {
  var line = String(text || '').split('\n').map(function (l) { return l.trim(); }).filter(function (l) { return l && !/^(#|\||-{3,}|\*{3,})/.test(l) && !/:\**$/.test(l); })[0] || '';
  line = line.replace(/\*\*|__|\x60/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/^[-*+]\s+/, '');
  return line.length > 240 ? line.slice(0, 239) + '…' : line;
}

