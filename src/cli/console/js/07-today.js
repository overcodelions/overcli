// ---- today -----------------------------------------------------------

var WORDS = ['Nothing', 'One thing', 'Two things', 'Three things', 'Four things', 'Five things', 'Six things', 'Seven things', 'Eight things', 'Nine things', 'Ten things'];

/// A tool a worker needs that this server doesn't have: the commonest reason
/// a worker quietly does nothing useful, so it heads the inbox.
function fixCard(m) {
  var who = m.workers.join(', ');
  var name = m.name;
  return h('article', { class: 'panel ask fix' },
    h('span', { class: 'avatar m', style: 'background:var(--bad-soft);color:var(--bad)' }, icon('alert', 18)),
    h('div', { class: 'ask-body' },
      h('div', { class: 'ask-head' }, h('span', { class: 'tag bad', text: 'Fix' }), h('span', { class: 'ask-name', text: who + ' can’t reach ' + name })),
      h('p', { class: 'muted', text: (m.workers.length === 1 ? 'Its job needs ' : 'Their jobs need ') + m.name + ', which isn’t installed on this server, so ' + (m.workers.length === 1 ? 'it works' : 'they work') + ' without it.' +
        (m.template ? ' The setup came along from the desktop it was built on; only the secret is missing.' : '') }),
      state.me.admin
        ? h('div', { class: 'row' }, h('button', { class: 'btn go', text: 'Install ' + name, onclick: function () { go('setup', { setupTab: 'tools' }); } }))
        : h('p', { class: 'faint', text: 'Ask an admin to install it on Setup → Tools.' })));
}

/// How well each worker fits what's being asked, best first: the words of
/// the ask found in its name, role and what it does. Plain word matching,
/// no model and no wait, so it can run on every keystroke. A worker named
/// outright wins. Scores of 0 are left out.
var FIT_SKIP = { the: 1, and: 1, for: 1, with: 1, that: 1, this: 1, from: 1, into: 1, what: 1, when: 1, where: 1, which: 1, who: 1, how: 1, why: 1, can: 1, you: 1, your: 1, our: 1, are: 1, was: 1, were: 1, has: 1, have: 1, does: 1, did: 1, not: 1, but: 1, all: 1, any: 1, out: 1, its: 1, about: 1, please: 1, give: 1, tell: 1, make: 1, take: 1, get: 1, let: 1, need: 1, want: 1, look: 1, check: 1, find: 1 };
function fitWords(s) {
  return String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(function (x) { return x.length >= 3 && !FIT_SKIP[x]; })
    .map(function (x) { return x.length > 4 ? x.replace(/(ings|ing|ies|es|ed|s)$/, '') : x; });
}
function askFit(text, workers) {
  var ask = fitWords(text);
  if (!ask.length) return [];
  var raw = String(text || '').toLowerCase();
  return workers.map(function (w) {
    var named = new RegExp('(^|[^a-z0-9])' + String(w.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '\\W*') + '($|[^a-z0-9])').test(raw);
    var mine = {};
    fitWords([w.tagline, w.role, w.roleJob].join(' ')).forEach(function (x) { mine[x] = 1; });
    var seen = {}, score = named ? 10 : 0;
    ask.forEach(function (x) { if (mine[x] && !seen[x]) { seen[x] = 1; score += 1; } });
    return { id: w.id, score: score };
  }).filter(function (x) { return x.score > 0; }).sort(function (a, b) { return b.score - a.score; });
}
// end askFit

/// Pick a worker by what it does, not only its name: its line, its role,
/// whether it's busy, and the best fit for what's typed so far on top.
function workerPicker(workers, onPick) {
  var chosen = workers[0];
  var fit = {};
  var wrap = h('div', { class: 'wpick' });
  var btn = h('button', { type: 'button', class: 'wpick-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': 'Which worker' });
  var pop = h('div', { class: 'wpick-pop', hidden: true });
  var find = h('input', { type: 'text', class: 'wpick-find', placeholder: 'Find by name, role or what it does…', 'aria-label': 'Find a worker' });
  var list = h('div', { class: 'wpick-list', role: 'listbox' });
  var at = 0, shown = [];
  var drawBtn = function () {
    btn.textContent = '';
    append(btn, [avatar(chosen.id, chosen.name, 'xs'), h('span', { text: chosen.name }), h('span', { class: 'faint', 'aria-hidden': 'true', text: '▾' })]);
    btn.title = chosen.tagline || chosen.name;
  };
  var stateOf = function (w) { return w.state === 'working' ? ['working', 'Working'] : w.waiting ? ['', 'Waiting on you'] : w.state === 'stuck' ? ['', 'Stuck'] : ['', 'Idle']; };
  var drawList = function () {
    var q = fitWords(find.value);
    shown = workers.filter(function (w) {
      if (!q.length) return true;
      var hay = fitWords([w.name, w.tagline, w.role, w.roleJob].join(' ')).join(' ') + ' ' + String(w.name || '').toLowerCase();
      return q.every(function (x) { return hay.indexOf(x) >= 0; });
    }).slice().sort(function (a, b) { return (fit[b.id] || 0) - (fit[a.id] || 0); });
    var best = Object.keys(fit).length ? Math.max.apply(null, Object.keys(fit).map(function (k) { return fit[k]; })) : 0;
    list.textContent = '';
    if (!shown.length) { list.appendChild(h('div', { class: 'wpick-none', text: 'No worker matches that.' })); return; }
    at = Math.min(at, shown.length - 1);
    shown.forEach(function (w, i) {
      var st = stateOf(w);
      var row = h('button', { type: 'button', class: 'wpick-row', role: 'option', 'aria-selected': i === at ? 'true' : 'false' },
        avatar(w.id, w.name, 's'),
        h('span', { class: 'wpick-main' },
          h('span', { class: 'wpick-top' }, h('b', { text: w.name }),
            w.role ? h('span', { class: 'wpick-tag', text: w.role }) : null,
            best >= 2 && fit[w.id] === best ? h('span', { class: 'wpick-tag fit', text: 'Best fit' }) : null,
            w.id === chosen.id ? h('span', { class: 'faint', style: 'font-size:11.5px', text: '✓' }) : null,
            h('span', { class: 'wpick-state ' + st[0], text: st[1] })),
          w.tagline ? h('span', { class: 'wpick-what', text: w.tagline }) : null,
          !w.yours && w.manager ? h('span', { class: 'faint', style: 'font-size:11.5px', text: who(w.manager) + '’s' }) : null));
      row.onclick = function () { pick(w); };
      row.onmouseenter = function () { at = i; mark(); };
      list.appendChild(row);
    });
  };
  var mark = function () { [].forEach.call(list.children, function (r, i) { r.setAttribute && r.setAttribute('aria-selected', i === at ? 'true' : 'false'); }); };
  var close = function () { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', outside); };
  var outside = function (e) { if (!wrap.contains(e.target)) close(); };
  var open = function () {
    find.value = ''; at = 0; drawList();
    pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', outside);
    find.focus();
  };
  var pick = function (w) { chosen = w; drawBtn(); close(); if (onPick) onPick(w); };
  btn.onclick = function () { if (pop.hidden) open(); else close(); };
  find.oninput = function () { at = 0; drawList(); };
  find.onkeydown = function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); at = Math.min(at + 1, shown.length - 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); at = Math.max(at - 1, 0); mark(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (shown[at]) pick(shown[at]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); btn.focus(); }
  };
  append(pop, [find, list]);
  append(wrap, [btn, pop]);
  drawBtn();
  return {
    el: wrap,
    value: function () { return chosen; },
    set: function (w) { chosen = w; drawBtn(); },
    /// The fit scores for what's typed, for "Best fit" in the list.
    fit: function (scores) { fit = {}; scores.forEach(function (s) { fit[s.id] = s.score; }); if (!pop.hidden) drawList(); }
  };
}

/// "Ask a worker…" from anywhere on the inbox: pick who, say what. As the
/// ask is typed, a worker that plainly fits it better than the one picked
/// is suggested, never switched to on its own.
function quickAsk(workers) {
  if (!workers.length) return null;
  var text = h('input', { type: 'text', placeholder: 'Ask something, or give it a task…', 'aria-label': 'What to ask', style: 'border:0;background:transparent;box-shadow:none;padding:0;min-width:0;flex:1' });
  var out = h('div', { 'aria-live': 'polite' });
  var hint = h('div', { class: 'wpick-hint', 'aria-live': 'polite', hidden: true });
  var dismissed = {};
  var suggest = function () {
    var scores = askFit(text.value, workers);
    picker.fit(scores);
    hint.hidden = true; hint.textContent = '';
    var top = scores[0];
    var cur = picker.value();
    var mine = (scores.filter(function (s) { return s.id === cur.id; })[0] || { score: 0 }).score;
    if (!top || top.id === cur.id || top.score < 2 || top.score <= mine || dismissed[top.id]) return;
    var w = workers.filter(function (x) { return x.id === top.id; })[0];
    append(hint, [h('span', null, h('b', { style: 'color:var(--ink)', text: w.name }), ' might fit better' + (w.tagline ? ': ' + w.tagline : '') + '.'),
      h('button', { class: 'btn small', text: 'Ask ' + w.name + ' instead', onclick: function () { picker.set(w); suggest(); text.focus(); } }),
      h('button', { class: 'linkish', style: 'font-size:12.5px', text: 'No thanks', onclick: function () { dismissed[w.id] = 1; suggest(); } })]);
    hint.hidden = false;
  };
  var picker = workerPicker(workers, function () { suggest(); text.focus(); });
  var timer = null;
  text.oninput = function () { clearTimeout(timer); timer = setTimeout(suggest, 150); };
  var send = function () {
    if (!text.value.trim()) { text.focus(); return; }
    var w = picker.value();
    api('POST', '/api/ask', { worker: w.id, message: text.value }).then(function (r) {
      out.textContent = '';
      if (r.ok === false) { out.appendChild(msg(r)); return; }
      text.value = ''; dismissed = {}; suggest();
      out.appendChild(h('div', { class: 'msg ok' }, 'Asked ' + w.name + '. ', h('button', { class: 'linkish', style: 'color:inherit;text-decoration:underline;font-size:13px', text: 'Follow it on ' + w.name + '’s page', onclick: function () { openWorker(w.id); } })));
    });
  };
  text.onkeydown = function (e) { if (e.key === 'Enter') send(); };
  return h('div', { class: 'stack', style: 'gap:6px' },
    h('div', { class: 'panel row', style: 'gap:8px;padding:6px 6px 6px 12px;flex-wrap:nowrap;border-color:var(--line-2);min-height:46px' },
      h('span', { class: 'faint', style: 'flex:none;display:flex' }, icon('arrow', 16)), picker.el, text, h('button', { class: 'btn go small', text: 'Ask', onclick: send })),
    hint,
    out);
}

/// One thing that came in, as a line that opens it: a team task's page, a
/// kept file in its folder, or anything else in the reader, in full.
/// When an item's work began: it finished at its time, after its minutes.
/// A trigger's minutes run from when it fired to when its work was done.
function startOf(x) { return x.at - (x.minutes || 0) * 60000; }
function clock(ms) {
  var d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : when(ms);
}
/// A piece of work's steps in the order they started (what set it off
/// first), when it began, and when its last step finished.
function workSteps(items) {
  var steps = items.slice().sort(function (a, b) { return startOf(a) - startOf(b) || a.at - b.at; });
  return { steps: steps, began: startOf(steps[0]), ended: Math.max.apply(null, steps.map(function (x) { return x.at; })) };
}
function took(ms) {
  var m = Math.round(ms / 60000);
  if (m < 1) return 'under a minute';
  return m < 60 ? m + ' min' : Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
}

/// A row whose title is the button: the whole row clicks through to it,
/// and a worker's chip on the second line opens the worker instead.
/// asked, when given, is the original ask, shown under an outcome title.
function cameRow(k, title, at, line, onclick, chev, asked) {
  var btn = h('button', { type: 'button', class: 'cametitle came-open', text: title, onclick: onclick });
  var row = h('div', { class: 'camerow' + (chev ? ' camegroup' : '') },
    h('span', { class: 'kpi-ic libkind ' + k[1], 'aria-hidden': 'true' }, icon(k[0], 15)),
    h('span', { class: 'stack', style: 'gap:2px;min-width:0;flex:1' },
      h('span', { class: 'came-top' }, btn, h('span', { class: 'faint came-at', text: at })),
      asked ? h('span', { class: 'came-ask', title: asked, text: '“' + asked + '”' }) : null,
      h('span', { class: 'libsrc' }, line)),
    chev ? h('span', { class: 'came-chev', 'aria-hidden': 'true' }, icon('chevron', 16)) : null);
  return { row: row, btn: btn };
}
function setCameOpen(r, open) { r.btn.setAttribute('aria-expanded', open ? 'true' : 'false'); r.row.classList.toggle('open', open); }
/// Who did it, as a chip that opens them.
function workerChip(id, name, find) {
  return h('button', { type: 'button', class: 'wchip', style: '--wh:' + hue((id || '') + name), title: find ? 'Open this in ' + name + '’s conversation' : 'Open ' + name, onclick: function (e) { e.stopPropagation(); openConversation(id, find); } }, avatar(id || '', name, 'xs'), h('span', { text: name }));
}
/// A worker's Conversation tab, opened on one piece of work: found by its
/// run, else by what was asked, else by when it happened.
function openConversation(workerId, find) {
  if (find && (find.runId || find.title || find.at)) state.wlFindRun = Object.assign({ worker: workerId }, find);
  openWorker(workerId);
}
function thoughtFor(threads, want) {
  var byRun = want.runId ? threads.filter(function (t) { return (t.runs || []).some(function (rr) { return rr.runId === want.runId; }); })[0] : null;
  if (byRun) return byRun;
  var said = function (v) { return plainSlack(String(v || '')).replace(/\s+/g, ' ').trim().toLowerCase(); };
  var byAsk = want.title ? threads.filter(function (t) { return t.prompt && said(t.prompt) === said(want.title); })[0] : null;
  if (byAsk) return byAsk;
  if (!want.at) return null;
  var near = threads.filter(function (t) { return Math.abs((t.at || 0) - want.at) < 15 * 60000; })
    .sort(function (a, b) { return Math.abs(a.at - want.at) - Math.abs(b.at - want.at); });
  return near[0] || null;
}

function cameInRow(x, opts) {
  var k = LIB_KIND[x.kind] || ['doc', '', 'Item'];
  var src = libSource(x);
  var o = libOrigin(x);
  var open = function () {
    if (x.kind === 'task') return openTask(o.taskId);
    if (x.kind === 'file') return go('teamfiles', { taskId: o.taskId, teamFilePick: (x.source && x.source.file) || x.title });
    openReader(x.title, src.filter(Boolean).join(' · '), function (put) {
      api('GET', '/api/library/' + encodeURIComponent(x.id)).then(function (y) {
        var it = y.ok === false ? x : y.item;
        put([y.ok === false ? msg(y) : null, x.runId ? runFiles(x.runId, [x.workerName, x.title].join(' · ')) : null, it.body ? md(it.body) : h('p', { class: 'muted', text: 'Nothing written.' })]);
      }, function () { put([x.body ? md(x.body) : null]); });
    }, 'read/' + encodeURIComponent(x.id));
  };
  // The worker as a chip, then what it did: the playbook, the trigger, or
  // who asked. A team's work keeps its line as it was.
  // Someone else's ask names them as a person, not the handle it was kept under.
  var rest = o.kind === 'run' ? o.flowName || '' : o.kind === 'event' ? o.triggerName || '' : o.kind === 'errand' ? 'asked by ' + (isMe(o.askedBy) || !o.askedBy ? 'you' : '') : '';
  var asker = o.kind === 'errand' && o.askedBy && !isMe(o.askedBy) ? whoChip(o.askedBy) : null;
  var line = x.workerName && o.kind !== 'task'
    ? [h('span', { class: 'libtag ' + k[1], text: src[0] }), workerChip(x.workerId, x.workerName, { runId: x.runId, title: x.title, at: x.at }), rest ? h('span', { text: rest }) : null, asker]
    : [h('span', { class: 'libtag ' + k[1], text: src[0] }), h('span', { text: src[1] + (x.kind === 'task' && x.pack ? ' · ' + plural(x.pack.files.length, 'deliverable', 'deliverables') : '') })];
  var r = cameRow(k, nameOf(x), (opts && opts.when) || ago(x.at) + (x.minutes != null ? ' · took ' + took(x.minutes * 60000) : ''), line, open, false, x.outcome ? askedTitle(x) : null);
  var row = r.row;
  if (x.kind === 'answer' && x.workerId) {
    r.btn.onclick = function () { openConversation(x.workerId, { runId: x.runId, title: x.title, at: x.at }); };
    r.btn.title = 'Open in ' + (x.workerName || 'its') + '’s conversation';
    return row;
  }
  if (!x.runId || x.kind === 'task' || x.kind === 'file') return row;
  // Came from a run: open in place on what it found and the steps it took,
  // the whole run a click on.
  var peek = h('div', { class: 'camepeek', hidden: true });
  var filled = false;
  setCameOpen(r, false);
  r.btn.onclick = function () {
    peek.hidden = !peek.hidden;
    setCameOpen(r, !peek.hidden);
    if (filled || peek.hidden) return;
    filled = true;
    var steps = h('div');
    var preview = x.body ? previewOf(x.body) : '';
    append(peek, [
      x.error ? h('div', { class: 'msg err', text: x.error }) : null,
      preview && preview !== x.title ? h('p', { class: 'libsum', text: preview }) : null,
      steps,
      runFiles(x.runId, [x.workerName, x.title].join(' · ')),
      h('div', { class: 'row', style: 'gap:8px' },
        h('button', { class: 'btn small go', text: 'Open the run', onclick: function () { openRun(x.runId); } }),
        x.body ? h('button', { class: 'btn small', text: 'Read it', onclick: open }) : null,
        x.minutes != null ? h('span', { class: 'faint', style: 'font-size:12.5px', text: x.minutes ? 'took ' + x.minutes + ' min' : 'took under a minute' }) : null)]);
    var hit = runStepsCache[x.runId];
    if (!hit || Date.now() - hit.at > 60000) hit = runStepsCache[x.runId] = { at: Date.now(), p: api('GET', '/api/runs/' + encodeURIComponent(x.runId) + '/steps') };
    hit.p.then(function (y) {
      if (!y || y.ok === false || y.steps.length < 2) return;
      steps.appendChild(segs(y.steps.map(function (st) {
        return { label: st.id.charAt(0).toUpperCase() + st.id.slice(1).replace(/[-_]+/g, ' '), state: st.outcome === 'success' ? 'done' : st.outcome === 'question' ? 'need' : st.outcome ? 'failed' : 'next', detail: st.startedAt && st.endedAt ? secs(st.endedAt - st.startedAt) : '' };
      })));
    });
  };
  return h('div', null, row, peek);
}

/// A ticket's key at the head of a title, as triggers and the runs they set
/// off write it: "ACME-5405: Sandbox copies…".
var TICKET_KEY = /^([A-Z][A-Z0-9]+-\d+)\b\s*[:·—-]?\s*/;
/// A worker's wrap-up names the work it closes: Finishing up now that "…" is done.
var WRAP_UP = /^Finishing up now that [“"](.+)[”"] is done$/;
/// Any ticket key in a title: "Fix ACME-5595" is about ACME-5595 too.
var ANY_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;

/// What an item is about: a ticket by its key, when its title names just
/// one; anything else by its title; a wrap-up by the title of what it wraps
/// up. Items about the same thing are one piece of work.
function subjectOf(x) {
  var t = askedTitle(x) || '', w = WRAP_UP.exec(t);
  if (w) t = w[1];
  var keys = (t.match(ANY_KEY) || []).filter(function (k, i, all) { return all.indexOf(k) === i; });
  return keys.length === 1 ? { id: 'key:' + keys[0], key: keys[0] } : { id: 't:' + t.trim().toLowerCase(), title: t.trim() };
}

/// Finished items as pieces of work, newest first, in the order the newest
/// of each came in. A ticket's updates are one piece of work whenever they
/// came; items matched by title only while they're close together, so the
/// same scheduled job a day later is new work, not a second step.
var SAME_WORK_MS = 2 * 3600000;
function workGroups(items) {
  var groups = [], open = {};
  items.forEach(function (x) {
    var sub = subjectOf(x), g = open[sub.id];
    // Newest first: the group's last item is its earliest so far.
    var near = g && (sub.key || startOf(g.items[g.items.length - 1]) - x.at <= SAME_WORK_MS);
    if (!near) { g = open[sub.id] = { key: sub.key, title: sub.title, items: [] }; groups.push(g); }
    g.items.push(x);
  });
  return groups;
}

/// One step of a piece of work, in a word or two: the trigger that set it
/// off, the playbook a run followed, or what kind of thing it was.
function stepName(x) {
  var o = libOrigin(x);
  if (o.kind === 'event') return o.triggerName || 'Trigger';
  if (WRAP_UP.test(askedTitle(x) || '')) return 'Wrapped up';
  return o.flowName || libSource(x)[0];
}

/// One piece of work: its key, who worked on it, and its steps in order
/// with the last in green. Opens on the steps, each a row as before.
function cameInGroup(g) {
  if (g.items.length < 2) return cameInRow(g.items[0]);
  var newest = g.items[0];
  var ws = workSteps(g.items), steps = ws.steps, began = ws.began, ended = ws.ended;
  var work = steps.filter(function (x) { return x.kind !== 'event' && !WRAP_UP.test(askedTitle(x) || ''); });
  // A ticket's trigger names the problem, else a step titled by the key;
  // otherwise the work's own title.
  var keyed = g.key ? steps.filter(function (x) { var m = TICKET_KEY.exec(askedTitle(x) || ''); return m && m[1] === g.key; }) : [];
  var lead = g.key ? keyed[0] || steps[0] : work[0] || steps[0];
  // One piece of work by title leads with what it came to, the ask under it.
  var outcome = !g.key && lead.outcome;
  var title = outcome || g.title || askedTitle(lead).replace(TICKET_KEY, '') || askedTitle(lead);
  var k = LIB_KIND[(work[0] || newest).kind] || ['doc', '', 'Item'];
  var who = steps.filter(function (x, i) { return x.workerName && steps.findIndex(function (y) { return y.workerName === x.workerName; }) === i; });
  // The same step twice in a row reads once, with a count.
  var names = [];
  steps.forEach(function (x) {
    var n = stepName(x), last = names[names.length - 1];
    if (last && last.name === n) last.times++; else names.push({ name: n, times: 1 });
  });
  var trail = names.map(function (n, i) {
    return h('span', { class: i === names.length - 1 ? 'came-last' : null, text: n.name + (n.times > 1 ? ' ×' + n.times : '') });
  });
  // Opened, the steps read in the trail's order, each at the time it
  // started and with how long it took; a trigger just says when it fired.
  var list = h('div', { class: 'came-steps', hidden: true },
    steps.map(function (x) {
      return h('div', { class: 'came-step' }, cameInRow(x, { when: clock(startOf(x)) + (x.kind !== 'event' && x.minutes != null ? ' · took ' + took(x.minutes * 60000) : '') }));
    }),
    h('p', { class: 'came-span', text: 'Started ' + clock(began) + ' · finished ' + clock(ended) + ' · ' + took(ended - began) + ' start to finish' }));
  var r = cameRow(k, title, ago(newest.at) + ' · took ' + took(ended - began), [
    g.key ? [h('span', { class: 'came-key', text: g.key }), h('span', { class: 'came-sep', 'aria-hidden': 'true' })] : null,
    who.map(function (x) { return workerChip(x.workerId, x.workerName, { runId: x.runId, title: x.title, at: x.at }); }),
    who.length ? h('span', { class: 'came-sep', 'aria-hidden': 'true' }) : null,
    h('span', { class: 'came-path' }, trail)], function () {
    list.hidden = !list.hidden;
    setCameOpen(r, !list.hidden);
  }, true, outcome ? g.title || askedTitle(lead) : null);
  setCameOpen(r, false);
  var row = r.row;
  return h('div', null, row, list);
}

function viewToday() {
  // The last day's items in full, and only the times for the week's trend:
  // a plain Library page is the newest 200, which one busy day fills.
  var dayAgo = Date.now() - 86400000;
  var weekStart = new Date(); weekStart.setHours(0, 0, 0, 0); weekStart.setDate(weekStart.getDate() - 6);
  return Promise.all([api('GET', '/api/today'), api('GET', '/api/tools').catch(function () { return { ok: false }; }), api('GET', '/api/workers'), api('GET', '/api/library?since=' + dayAgo).catch(function () { return []; }), api('GET', '/api/inflight').catch(function () { return { ok: false }; }), api('GET', '/api/library/delivered-at?since=' + weekStart.getTime()).catch(function () { return { ok: false }; })]).then(function (r) {
    var t = r[0], tl = r[1], workers = r[2].filter(function (w) { return w.enabled; });
    // Came in: what triggers delivered in the last day, then finished work.
    // The Library's items, not raw work: each says where it came from, and a
    // team task is one entry rather than one per stage.
    var cameIn = (Array.isArray(r[3]) ? r[3] : []).filter(function (x) { return x.status === 'delivered' && x.at >= dayAgo; });
    t.delivered = cameIn;
    var fixes = tl && tl.ok !== false ? tl.missing : [];
    var mineTasks = t.teamTasks.filter(function (x) { return x.waitingOnYou; });
    var needs = fixes.length + (t.toolTrouble || []).length + t.waiting.length + t.hireApprovals.length + (t.toolRequests || []).length + mineTasks.length + t.proposals.length;
    var title = (WORDS[needs] || plural(needs, 'thing', 'things')) + (needs === 1 ? ' needs you' : needs === 0 ? ' needs you' : ' need you');
    var byWorker = {};
    t.delivered.forEach(function (d) { byWorker[d.workerName] = (byWorker[d.workerName] || 0) + 1; });
    var names = Object.keys(byWorker);
    var sub = names.length
      ? 'Since yesterday, ' + (names.length === 1 ? names[0] + ' delivered ' + plural(byWorker[names[0]], 'thing', 'things') : names.length === 2 ? names[0] + ' and ' + names[1] + ' delivered work' : names[0] + ', ' + names[1] + ' and ' + plural(names.length - 2, 'other', 'others') + ' delivered work') + '.'
      : needs ? 'Nothing new came in since yesterday.' : 'All quiet. Ask a worker for something, or check back after its next run.';
    var date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    // The day's numbers, spend included, are in the row of figures below.
    // The day hour by hour is a report; open it on today from here.
    var dayLink = h('button', { class: 'btn small', onclick: function () { state.reportView = 'day'; state.dayDate = null; state.dayHour = null; go('reports'); } }, icon('chart', 16), 'Today hour by hour');
    var nodes = [h('header', { class: 'page-head' },
      h('div', null, h('div', { class: 'eyebrow', text: date }), h('h1', { class: 'page-title', text: title }), h('p', { class: 'page-sub', text: sub })), dayLink)];
    var ask = quickAsk(workers);
    var upcoming = t.crew.filter(function (w) { return w.nextShiftAt; }).sort(function (a, b) { return a.nextShiftAt - b.nextShiftAt; }).slice(0, 4);
    // Everything in flight, from workers, teams and processes, in one list;
    // what waits on you is in Needs you instead.
    var flight = r[4] && r[4].ok !== false ? r[4].items || [] : [];
    var decisions = flight.filter(function (x) { return x.kind === 'process' && x.needsYou; });
    var movingOf = function (list) { return list.filter(function (x) { return !x.needsYou; }).sort(function (a, b) { return (b.stuck ? 1 : 0) - (a.stuck ? 1 : 0) || b.since - a.since; }); };
    var moving = movingOf(flight);
    needs += decisions.length;
    var KIND = { worker: ['W', 'Worker'], team: ['T', 'Team'], process: ['P', 'Process'] };
    var openFlight = function (x) {
      if (x.kind === 'worker') {
        // Land on the work that's moving, as the bar's list does.
        state.wlLive = x.workerId; if (state.wlSel) delete state.wlSel[x.workerId];
        return go('worker', { workerId: x.workerId, workerTab: 'talk' });
      }
      if (x.kind === 'team') return openTask(x.id);
      go('process', { processId: x.processId, processItem: x.id });
    };
    var flightTab = state.flightTab || 'all';
    var flightBody = h('div', { class: 'if-rows' });
    var drawFlight = function () {
      var shown = moving.filter(function (x) { return flightTab === 'all' || x.kind === flightTab; });
      fill(flightBody, shown.length ? shown.map(function (x) {
        return h('button', { type: 'button', class: 'if-row' + (x.stuck ? ' stuck' : ''), onclick: function () { openFlight(x); } },
          h('span', { class: 'if-mark ' + x.kind, 'aria-hidden': 'true', text: KIND[x.kind][0] }),
          h('span', { class: 'if-main' },
            h('span', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;min-width:0' }, h('span', { class: 'if-kind ' + x.kind, text: KIND[x.kind][1] }), h('b', { class: 'if-title', text: x.title })),
            h('span', { class: 'faint', text: x.who })),
          h('span', { class: 'if-where' },
            h('span', { class: 'pv-track', style: 'grid-template-columns:repeat(' + Math.max(1, x.total) + ',minmax(0,1fr))' }, Array.apply(null, Array(Math.max(1, x.total))).map(function (_, i) {
              return h('span', { class: i < x.at ? 'done' : i === x.at ? (x.stuck ? 'stuck' : 'now') : '' });
            })),
            h('span', { class: 'if-now' + (x.stuck ? ' bad' : ''), text: x.now })),
          h('span', { class: 'faint if-age', text: ago(x.since) }));
      }) : [h('p', { class: 'if-none', text: moving.length ? 'Nothing of this kind in flight.' : 'Nothing running' })]);
    };
    drawFlight();
    var flightLabel = h('span', { class: 'label if-flight-label', text: moving.length ? 'In flight · ' + moving.length : 'In flight' });
    var flightSec = null;
    // The bar's live list polls; when what's moving there changes, fetch
    // in flight again so the two agree without a reload.
    var seenNow = null;
    onNow(flightBody, function (items) {
      var sig = items.map(function (x) { return x.id; }).sort().join('|');
      if (seenNow === null || sig === seenNow) { seenNow = sig; return; }
      seenNow = sig;
      api('GET', '/api/inflight').then(function (y) {
        if (!y || y.ok === false) return;
        moving = movingOf(y.items || []);
        flightLabel.textContent = moving.length ? 'In flight · ' + moving.length : 'In flight';
        if (flightSec) flightSec.classList.toggle('quiet', !moving.length);
        drawFlight();
      });
    });
    var flightTabs = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, [['all', 'All'], ['worker', 'Workers'], ['team', 'Teams'], ['process', 'Processes']].map(function (o) {
      return h('button', { type: 'button', 'aria-pressed': flightTab === o[0] ? 'true' : 'false', onclick: function () { state.flightTab = flightTab = o[0]; pressSeg(this); drawFlight(); } }, o[1]);
    }));
    var decisionCard = function (x) {
      return h('div', { class: 'if-need' },
        h('span', { class: 'if-kind need', text: 'Decision' }),
        h('div', { class: 'stack', style: 'gap:2px;min-width:0;flex:1 1 300px' }, h('b', { text: x.title }), h('span', { class: 'faint', text: x.who + ' · ' + x.now })),
        h('button', { class: 'btn small go', text: 'Decide', onclick: function () { openFlight(x); } }));
    };
    var finished = cameIn.slice().sort(function (a, b) { return b.at - a.at; });
    // The title's count now includes process decisions.
    var titleEl = nodes[0].querySelector('.page-title');
    titleEl.textContent = (WORDS[needs] || plural(needs, 'thing', 'things')) + (needs === 1 || needs === 0 ? ' needs you' : ' need you');
    // Needs you keeps itself current while the page is open: a new ask
    // slots in where it belongs, a card already shown is never rebuilt (so
    // a half-typed answer survives), and one you've just decided stays put
    // with its answer until you leave, rather than vanishing under you.
    var needLabel = h('span', { class: 'label if-needlabel' });
    var needList = h('div', { class: 'stack', style: 'gap:12px' });
    var needSec = h('section', { class: 'stack', style: 'gap:8px', 'aria-label': 'Needs you' }, needLabel, needList);
    var needStat = ibStat('Needs you', String(needs), needs ? 'Waiting on a decision' : 'All clear', null, needs ? 'need' : '');
    var needNodes = {};
    var isDecision = function (x) { return x.kind === 'process' && x.needsYou; };
    var drawNeeds = function (t, fixes, decisions) {
      var items = [].concat(
        fixes.map(function (x) { return ['fix:' + x.name, fixCard, x]; }),
        (t.toolTrouble || []).map(function (x) { return ['trouble:' + x.tool + ':' + x.kind, troubleCard, x]; }),
        t.waiting.map(function (x) { return ['wait:' + x.runId + ':' + x.question, waitingCard, x]; }),
        decisions.map(function (x) { return ['decide:' + x.id, decisionCard, x]; }),
        t.proposals.map(function (x) { return ['propose:' + x.batchId, proposalCard, x]; }),
        t.hireApprovals.map(function (x) { return ['hire:' + (x.hireId || x.id), hireApprovalCard, x]; }),
        (t.toolRequests || []).map(function (x) { return ['tool:' + x.id, toolRequestCard, x]; }),
        t.teamTasks.filter(function (x) { return x.waitingOnYou; }).map(function (x) { return ['task:' + x.id, teamTaskCard, x]; }));
      var live = {};
      var list = items.map(function (x) {
        live[x[0]] = true;
        return needNodes[x[0]] || (needNodes[x[0]] = framed(x[1](x[2])));
      });
      // Decided cards the server has let go of keep their place.
      [].forEach.call(needList.children, function (c, i) {
        if (list.indexOf(c) < 0 && c.classList.contains('done')) list.splice(Math.min(i, list.length), 0, c);
      });
      Object.keys(needNodes).forEach(function (k) { if (!live[k] && !needNodes[k].classList.contains('done')) delete needNodes[k]; });
      setChildren(needList, list);
      var n = list.filter(function (c) { return !c.classList.contains('done'); }).length;
      needSec.hidden = !list.length;
      needLabel.textContent = 'Needs you · ' + n;
      titleEl.textContent = (WORDS[n] || plural(n, 'thing', 'things')) + (n === 1 || n === 0 ? ' needs you' : ' need you');
      needStat.querySelector('.ib-v').textContent = String(n);
      needStat.querySelector('.ib-v').classList.toggle('need', !!n);
      needStat.querySelector('.ib-n').textContent = n ? 'Waiting on a decision' : 'All clear';
      return n;
    };
    drawNeeds(t, fixes, decisions);
    // Every 15 s while the tab is shown (a minute while it's hidden), at
    // once when the bar sees a run start or stop waiting, and shortly
    // after you act on a card. Stops when you leave the page.
    var needTimer = null;
    var pollNeeds = function (wait) {
      clearTimeout(needTimer);
      needTimer = setTimeout(function () {
        if (!needSec.isConnected) return;
        Promise.all([api('GET', '/api/today'), api('GET', '/api/tools').catch(function () { return { ok: false }; }), api('GET', '/api/inflight').catch(function () { return { ok: false }; })]).then(function (y) {
          if (!needSec.isConnected) return;
          if (y[0] && y[0].ok !== false && Array.isArray(y[0].waiting)) {
            drawNeeds(y[0], y[1] && y[1].ok !== false ? y[1].missing : [], y[2] && y[2].ok !== false ? (y[2].items || []).filter(isDecision) : []);
            state.counts.today = todayCount(y[0], y[1]);
            paintCounts();
          }
          pollNeeds(document.hidden ? 60000 : 15000);
        }, function () { pollNeeds(30000); });
      }, wait);
    };
    pollNeeds(15000);
    needList.addEventListener('click', function (e) { if (e.target.closest('button')) pollNeeds(2000); });
    var seenWaiting = null;
    onNow(needSec, function (items) {
      var sig = items.filter(function (x) { return x.kind === 'waiting'; }).map(function (x) { return x.id; }).sort().join('|');
      if (seenWaiting !== null && sig !== seenWaiting) pollNeeds(300);
      seenWaiting = sig;
    });
    // Updates about the same thing as one row, unless asked for every update.
    var groups = workGroups(finished);
    var flat;
    // Enough rows to fill the window below the header (a row is about
    // 54px), never fewer than 8; the rest a click on.
    var fits = Math.max(8, Math.ceil((window.innerHeight - 300) / 54));
    var finishedTabs = groups.length < finished.length ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, [[false, 'Grouped'], [true, 'Every update']].map(function (o) {
      return h('button', { type: 'button', 'aria-pressed': !!state.inboxFlat === o[0] ? 'true' : 'false', onclick: function () { state.inboxFlat = o[0]; pressSeg(this); drawFinished(); } }, o[1]);
    })) : null;
    // In flight as a card with a header; what's scheduled next is in the
    // rail's Coming up, so the header only carries the filter.
    flightSec = h('section', { class: 'sec ib-flight', 'aria-label': 'In flight' },
      h('div', { class: 'sec-head', style: 'justify-content:flex-start' }, flightLabel, moving.length ? flightTabs : null),
      flightBody);
    // Finished work by day, real work first and the quick answers folded
    // into one row per day, so a minute's reply doesn't bury a ticket.
    // The view switches and Show more redraw this card alone, in place.
    var doneBox = h('div', { class: 'if-done' });
    var drawFinished = function () {
    flat = !!state.inboxFlat || groups.length === finished.length;
    var units = flat ? finished.map(function (x) { return { items: [x] }; }) : groups;
    var days = [];
    units.forEach(function (g) {
      var label = dayLabel(g.items[0].at), d = days[days.length - 1];
      if (!d || d.label !== label) days.push(d = { label: label, work: [], quick: [] });
      (!state.inboxFlat && isQuick(g) ? d.quick : d.work).push(g);
    });
    var budget = state.inboxAll ? Infinity : fits, hiddenCount = 0;
    var finishedBody = [];
    days.forEach(function (d) {
      if (d.quick.length === 1) { d.work.push(d.quick[0]); d.quick = []; d.work.sort(function (a, b) { return b.items[0].at - a.items[0].at; }); }
      var rowsHere = [];
      d.work.forEach(function (g) {
        if (budget <= 0) { hiddenCount++; return; }
        budget--;
        rowsHere.push(flat ? cameInRow(g.items[0]) : cameInGroup(g));
      });
      if (d.quick.length && budget > 0) { budget--; rowsHere.push(quickAnswersRow(d.label, d.quick)); }
      else if (d.quick.length) hiddenCount += d.quick.length;
      if (rowsHere.length) finishedBody.push(h('div', { class: 'ib-day', text: d.label }), rowsHere);
    });
    fill(doneBox, [finishedBody, hiddenCount ? h('button', { class: 'linkish camemore', text: 'Show ' + hiddenCount + ' more', onclick: function () { state.inboxAll = true; drawFinished(); } }) : null]);
    };
    drawFinished();
    // The day's numbers as a row of figures, each with its trend.
    var deliveredAt = r[5] && r[5].ok !== false && Array.isArray(r[5].at) ? r[5].at : [];
    var perDay = [6, 5, 4, 3, 2, 1, 0].map(function (back) {
      var d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back);
      var start = d.getTime(), end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      return deliveredAt.filter(function (at) { return at >= start && at < end; }).length;
    });
    var spans = groups.map(function (g) { var ws = workSteps(g.items); return ws.ended - ws.began; }).sort(function (a, b) { return a - b; });
    var median = spans.length ? spans[Math.floor(spans.length / 2)] : null;
    var allowance = t.spend.allowanceUSD;
    var spendPct = allowance ? Math.min(100, (t.spend.spentUSD / allowance) * 100) : 0;
    var stats = h('div', { class: 'ib-stats', role: 'group', 'aria-label': 'Since yesterday' },
      ibStat('Delivered', String(groups.length), plural(finished.length, 'update', 'updates') + ' since yesterday', ibSpark(perDay, 'Delivered each day, last 7 days: ' + perDay.join(', '))),
      ibStat('In flight', String(moving.length), upcoming.length ? 'Next: ' + upcoming[0].name + ' ' + when(upcoming[0].nextShiftAt) : 'Nothing scheduled'),
      ibStat('Median time to done', median == null ? '—' : median < 60000 ? '<1 min' : took(median), spans.length ? 'Across ' + plural(spans.length, 'piece', 'pieces') + ' of work' : 'Nothing finished yet'),
      needStat,
      ibStat('Spend this month', money(t.spend.spentUSD), allowance ? 'of ' + money(allowance) + ' allowed' : 'Heading for ' + money(t.spend.projectedUSD),
        allowance ? h('span', { class: 'ib-meter', role: 'img', 'aria-label': Math.round(spendPct) + '% of the allowance' }, h('i', { class: spendPct >= 90 ? 'high' : null, style: 'width:' + spendPct.toFixed(1) + '%' })) : null));
    var mainCol = [];
    if (ask) mainCol.push(ask);
    nodes.push(stats);
    mainCol.push(
      // Needs you shows only when something does: the title already says
      // when nothing does. A crew of nobody gets the way to hire one.
      needSec,
      !needs && !t.crew.length ? h('div', { class: 'empty' }, h('div', { class: 'quote', text: 'Nobody to hear from yet.' }),
            h('p', { text: 'Hire a worker and what it needs from you lands here.' }),
            state.me.canHire ? h('div', { style: 'margin-top:14px' }, h('button', { class: 'btn go', text: 'Hire your first worker', onclick: function () { go('hire'); } })) : null) : null,
      flightSec,
      h('section', { class: 'sec', 'aria-label': 'Finished since yesterday' },
        h('div', { class: 'sec-head', style: 'justify-content:flex-start;flex-wrap:wrap' },
          h('span', { class: 'label', text: 'Finished since yesterday' }),
          h('span', { class: 'faint', style: 'flex:1;font-size:13px', text: !finished.length ? '' : groups.length < finished.length ? plural(finished.length, 'update', 'updates') + ' on ' + plural(groups.length, 'piece', 'pieces') + ' of work' : String(finished.length) }),
          finishedTabs,
          h('button', { class: 'linkish', style: 'font-size:13px;color:var(--go)', text: 'Library →', onclick: function () { go('library'); } })),
        finished.length ? doneBox
          : h('p', { class: 'muted', style: 'margin:0;padding:16px 18px', text: 'Nothing finished since yesterday.' })));
    nodes.push(h('div', { class: 'ib-cols' },
      h('div', { class: 'ib-main' }, mainCol),
      h('aside', { class: 'ib-rail', 'aria-label': 'At a glance' }, inboxRail(t, upcoming))));
    return [h('div', { class: 'ib stack', style: 'gap:22px' }, nodes)];
  });
}

/// A segmented control's buttons: this one pressed, the rest not.
function pressSeg(btn) {
  Array.prototype.forEach.call(btn.parentNode.children, function (b) { b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'); });
}

/// A one-off reply that took under a minute: worth having, not worth a row
/// of its own beside a ticket that took two hours.
function isQuick(g) {
  if (g.items.length > 1) return false;
  var x = g.items[0], o = libOrigin(x);
  return x.kind === 'answer' || (o.kind === 'errand' && !(x.minutes >= 1));
}

/// A day's quick answers as one row that opens on all of them.
function quickAnswersRow(label, list) {
  var open = !!(state.ibQuickOpen && state.ibQuickOpen[label]);
  var who = [];
  list.forEach(function (g) { var n = g.items[0].workerName; if (n && who.indexOf(n) < 0) who.push(n); });
  var titles = list.slice(0, 3).map(function (g) { return nameOf(g.items[0]); });
  var body = h('div', { class: 'came-steps' }, list.map(function (g) { return h('div', { class: 'came-step' }, cameInRow(g.items[0])); }));
  body.hidden = !open;
  var r = cameRow(['slack', 'ok'], plural(list.length, 'quick answer', 'quick answers'), who.slice(0, 3).join(', ') + (who.length > 3 ? ' +' + (who.length - 3) : ''),
    [h('span', { text: titles.join(' · ') + (list.length > 3 ? ' · +' + (list.length - 3) + ' more' : '') })], function () {
      body.hidden = !body.hidden;
      state.ibQuickOpen = state.ibQuickOpen || {};
      state.ibQuickOpen[label] = !body.hidden;
      setCameOpen(r, !body.hidden);
    }, true);
  r.row.classList.add('ib-quick');
  setCameOpen(r, open);
  return h('div', null, r.row, body);
}

function ibStat(label, value, note, extra, cls) {
  return h('div', { class: 'ib-stat' },
    h('span', { class: 'ib-k', text: label }),
    h('span', { class: 'ib-v' + (cls ? ' ' + cls : ''), text: value }),
    note ? h('span', { class: 'ib-n', text: note, title: note }) : null,
    extra || null);
}
function ibSpark(vals, label) {
  var top = Math.max.apply(null, vals.concat([1]));
  return h('span', { class: 'ib-spark', role: 'img', 'aria-label': label }, vals.map(function (v, i) {
    return h('i', { class: i === vals.length - 1 ? 'now' : null, style: 'height:' + (v ? Math.max(12, (v / top) * 100) : 6).toFixed(1) + '%' });
  }));
}

/// The inbox's right-hand rail: who's working, what's next, and what it cost.
function inboxRail(t, upcoming) {
  var ST = { working: ['go', 'Working'], waiting: ['need', 'Waiting on you'], stuck: ['bad', 'Stuck'], idle: ['ok', 'Idle'], paused: ['', 'Paused'] };
  var ORDER = { working: 0, waiting: 1, stuck: 2, idle: 3, paused: 4 };
  var crew = t.crew.slice().sort(function (a, b) { return (ORDER[a.state] || 0) - (ORDER[b.state] || 0) || a.name.localeCompare(b.name); });
  var busy = crew.filter(function (w) { return w.state === 'working'; }).length;
  var idle = crew.filter(function (w) { return w.state === 'idle'; }).length;
  var head = function (label, note) { return h('div', { class: 'sec-head' }, h('span', { class: 'label', text: label }), note ? h('span', { class: 'faint ib-headnote', text: note }) : null); };
  var out = [];
  if (crew.length) out.push(h('section', { class: 'sec', 'aria-label': 'Workers now' },
    head('Workers now', busy + ' busy · ' + idle + ' idle'),
    h('div', null, crew.slice(0, 6).map(function (w) {
      var st = ST[w.state] || ['', w.state];
      return h('button', { type: 'button', class: 'ib-li', onclick: function () { openWorker(w.id); } },
        avatar(w.id, w.name, 's'),
        h('span', { class: 'ib-li-main' }, h('b', { text: w.name }), h('span', { text: w.nextShiftAt ? 'Next run ' + when(w.nextShiftAt) : 'Works when asked' })),
        h('span', { class: 'ib-state' }, h('span', { class: 'ib-dot ' + st[0], 'aria-hidden': 'true' }), st[1]));
    })),
    h('div', { class: 'ib-foot' }, h('button', { class: 'linkish', text: (crew.length > 6 ? 'All ' + crew.length + ' workers' : 'Workers') + ' →', onclick: function () { go('workers'); } }))));
  out.push(h('section', { class: 'sec', 'aria-label': 'Coming up' },
    head('Coming up'),
    upcoming.length ? h('div', null, upcoming.map(function (w) {
      var at = when(w.nextShiftAt), sp = at.indexOf(' ');
      return h('button', { type: 'button', class: 'ib-li', onclick: function () { openWorker(w.id); } },
        h('span', { class: 'ib-when' }, at.slice(0, sp), h('br'), at.slice(sp + 1)),
        h('span', { class: 'ib-li-main' }, h('b', { text: w.name }), h('span', { text: 'Scheduled run' })));
    })) : h('p', { class: 'ib-empty', text: 'Nothing scheduled. Workers still work when asked.' })));
  var spendBody = h('div', null, h('p', { class: 'ib-empty', text: 'Loading…' }));
  var total = h('span', { class: 'faint ib-headnote' });
  out.push(h('section', { class: 'sec', 'aria-label': 'Spend, last 7 days' },
    h('div', { class: 'sec-head' }, h('span', { class: 'label', text: 'Spend, last 7 days' }), total),
    spendBody,
    state.me.admin ? h('div', { class: 'ib-foot' }, h('button', { class: 'linkish', text: 'Spending →', onclick: function () { go('setup', { setupTab: 'spending' }); } })) : null));
  var now = new Date(), from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  api('GET', '/api/spend/days?from=' + ymd(from) + '&to=' + ymd(now) + '&tz=' + now.getTimezoneOffset()).then(function (s) {
    if (!s || s.ok === false || !s.days) { fill(spendBody, [h('p', { class: 'ib-empty', text: 'Spend isn’t available.' })]); return; }
    total.textContent = money(s.totalUSD);
    var top = Math.max.apply(null, s.days.map(function (d) { return d.totalUSD; }).concat([0.01]));
    var last = s.days.length - 1;
    var dayName = function (d) { return new Date(d.date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short' }); };
    fill(spendBody, [
      h('div', { class: 'ib-bars', role: 'img', 'aria-label': 'Spend by day: ' + s.days.map(function (d) { return dayName(d) + ' ' + money(d.totalUSD); }).join(', ') },
        s.days.map(function (d, i) { return h('i', { class: i === last ? 'now' : null, title: dayName(d) + ' · ' + money(d.totalUSD), style: 'height:' + ((d.totalUSD / top) * 100).toFixed(1) + '%' }); })),
      h('div', { class: 'ib-barx', 'aria-hidden': 'true' }, s.days.map(function (d) { return h('span', { text: dayName(d).slice(0, 2) }); }))]);
  }, function () { fill(spendBody, [h('p', { class: 'ib-empty', text: 'Spend isn’t available.' })]); });
  return out;
}

