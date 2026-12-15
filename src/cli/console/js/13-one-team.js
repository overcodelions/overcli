// ---- one team --------------------------------------------------------

/// A shared file of a team task, read when opened.
function teamFile(taskId, name, label) {
  var body = h('div', { class: 'wc-out' }, h('span', { class: 'faint', text: 'Loading…' }));
  var said = commentsOn(taskId, name).length;
  var d = h('details', { class: 't-report' }, h('summary', null, label || 'Read ', h('code', { text: name }), said ? h('span', { class: 'faint', text: ' · ' + plural(said, 'comment', 'comments') }) : null), body);
  var loaded = false;
  var key = taskId + '/' + name;
  // Over the text, a way to comment on it; under it, what's been said.
  var show = function (text) {
    fill(body, [fileCommentBar(taskId, name), commentable(taskId, name, /\.(md|markdown|txt)$/i.test(name) ? md(text) : h('pre', { text: text })), fileCommentList(taskId, name)]);
  };
  d.ontoggle = function () {
    if (!d.open || loaded) return;
    loaded = true;
    if (teamFileCache[key] != null) { show(teamFileCache[key]); return; }
    api('GET', '/api/team-tasks/' + encodeURIComponent(taskId) + '/file?name=' + encodeURIComponent(name)).then(function (x) {
      if (x.ok === false) { body.textContent = ''; body.appendChild(msg(x)); return; }
      teamFileCache[key] = x.body;
      show(x.body);
    });
  };
  return d;
}

var PIECE = { pending: ['', 'Next'], running: ['working', 'Working'], paused: ['waiting', 'Paused'], done: ['ok', 'Done'], failed: ['bad', 'Failed'], skipped: ['', 'Skipped'] };

/// One member's piece of a stage: what they were asked, where they are,
/// an approval they wait on, and what they wrote.
function teamPiece(task, p, after) {
  var b = p.waiting ? ['waiting', 'Needs your OK'] : PIECE[p.status] || ['', p.status];
  var current = task.stagesDetail.some(function (s) { return s.current && s.pieces.indexOf(p) >= 0; });
  var slot = h('div', { 'aria-live': 'polite' });
  var retry = p.status === 'failed' && current && (task.status === 'running' || task.status === 'waiting') ? h('button', { class: 'btn go small', text: 'Retry ' + p.workerName + '’s piece' }) : null;
  if (retry) retry.onclick = function () {
    var restore = busy(retry, 'Starting…');
    api('POST', '/api/team-tasks/' + encodeURIComponent(task.id), { kind: 'retryPiece', workerId: p.workerId }).then(function (x) {
      restore(); slot.textContent = ''; slot.appendChild(msg(x, p.workerName + ' is on it again.'));
      if (x.ok !== false && after) after();
    });
  };
  return h('div', { class: 't-piece' },
    avatar(p.workerId, p.workerName, 's'),
    h('div', { class: 'stack', style: 'gap:6px;min-width:0;flex:1' },
      h('div', { class: 't-top' },
        h('span', null, h('button', { class: 'linkish', style: 'color:var(--ink);font-weight:600', text: p.workerName, title: 'Say something to ' + p.workerName, onclick: function (e) { memberBox(task, p, current, e.currentTarget.getBoundingClientRect(), after); } }),
          p.step && p.status === 'running' ? h('span', { class: 'faint', text: ' · step ' + p.step.index + ' of ' + p.step.total + ', ' + p.step.name.replace(/[-_]/g, ' ') }) : null),
        h('span', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' },
          p.runId ? h('button', { class: 'btn small', text: p.status === 'running' ? 'Watch' : 'See what it did', onclick: function () { watchRun(p.runId, p.workerName + ' · ' + task.title); } }) : null,
          p.startedAt && p.status === 'running' ? h('span', { class: 'faint', text: secs(Date.now() - p.startedAt) + ' in' }) : null,
          p.costUSD ? h('span', { class: 'faint', text: money(p.costUSD) }) : null,
          h('span', { class: 'badge ' + b[0], text: b[1] }))),
      h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: p.ask.length > 260 ? p.ask.slice(0, 259) + '…' : p.ask }),
      p.error ? h('div', { class: 'msg err', text: p.error === 'Interrupted by app restart.' ? 'Stopped by a server restart before it got going.' : p.error }) : null,
      retry ? h('div', null, retry) : null, slot,
      p.waiting ? waitingCard(p.waiting) : null,
      p.file ? teamFile(task.id, p.file, 'Read what ' + p.workerName + ' wrote · ') : null));
}

/// A team task as a thread: what you asked, where it stands in a sentence,
/// its stages, what it needs from you, the members' pieces, and the pack.
function teamTaskThread(task, after) {
  noteTaskComments(task, after);
  var b = task.waitingOnYou || task.piecesNeedYou ? ['waiting', 'Needs you'] : { queued: ['', 'Up next'], planning: ['working', 'Planning'], running: ['working', 'Running'], done: ['ok', 'Done'], failed: ['bad', 'Failed'], cancelled: ['', 'Cancelled'], waiting: ['waiting', 'Waiting'], questions: ['waiting', 'Has questions'], proposed: ['waiting', 'Plan ready'] }[task.status] || ['', task.status];
  var cls = task.waitingOnYou || task.piecesNeedYou ? ' need' : task.status === 'running' || task.status === 'planning' ? ' live' : task.status === 'failed' ? ' bad' : '';
  var cur = task.stagesDetail.filter(function (s) { return s.current; })[0];
  var out = h('div', { 'aria-live': 'polite' });
  var me = state.me && state.me.name;
  var stageState = function (s) {
    if (s.status === 'done') return 'done';
    if (s.status === 'failed') return 'failed';
    if (s.status === 'skipped') return 'skipped';
    if (s.current && task.status !== 'proposed' && task.status !== 'questions' && task.status !== 'planning') return s.pieces.some(function (p) { return p.waiting; }) || task.status === 'waiting' ? 'need' : 'now';
    return 'next';
  };
  var done = task.status === 'done';
  return h('article', { class: 'thread' + cls, id: 'task-' + task.id },
    h('div', { class: 't-main' },
      h('div', { class: 't-top', style: 'align-items:flex-start' },
        h('div', { style: 'min-width:0;flex:1 1 320px' },
          h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, cls === ' live' ? h('span', { class: 'livedot' }) : null, h('b', { class: 't-title', text: task.title || task.brief })),
          h('div', { class: 'faint', style: 'margin-top:2px', text: whoOrYou(task.requestedBy) + ' asked' + (task.title && task.title !== task.brief ? ' “' + briefShort(task.brief).text + '”' : '') + ' · ' + when(task.createdAt) })),
        h('span', { class: 'badge ' + b[0], text: b[1] + (cur && !done && (task.status === 'running' || task.status === 'waiting') ? ' · stage ' + (task.stagesDetail.indexOf(cur) + 1) + ' of ' + task.stagesDetail.length : '') })),
      !done && !(cur && cur.pieces.length && task.status !== 'proposed') ? h('p', { class: 't-head', text: task.nowSentence }) : null,
      task.status === 'planning' ? thinking('The coordinator is reading the brief and its members’ jobs, then writing questions or a plan.') : null,
      task.stagesDetail.length ? segs(task.stagesDetail.map(function (s, i) {
        return { label: (i + 1) + ' · ' + (s.title || s.label), state: stageState(s), detail: s.pieces.length ? s.pieces.map(function (p) { return p.workerName; }).join(', ') : 'Coordinator' };
      })) : null,
      task.error ? h('div', { class: 'msg err', text: task.error }) : null,
      teamTaskControls(task, out, after),
      cur && !done && cur.pieces.length && task.status !== 'proposed' ? h('div', { class: 'stack', style: 'gap:10px' },
        cur.pieces.map(function (p) { return teamPiece(task, p, after); })) : null,
      done && task.pack ? h('div', { class: 't-answer' }, h('span', { class: 't-kind', text: 'What the team delivered' }), md(task.pack.summary)) : null,
      done && task.pack ? h('div', { class: 'stack', style: 'gap:6px' }, task.pack.files.map(function (f) { return teamFile(task.id, f, 'Read ') ; })) : null,
      task.code ? teamCode(task) : null,
      h('div', { class: 't-spend' }, h('div', { class: 'meter' + (task.budgetUSD && task.spentUSD / task.budgetUSD >= 0.85 ? ' high' : '') }, h('span', { style: 'width:' + (task.budgetUSD ? Math.min(100, (task.spentUSD / task.budgetUSD) * 100) : 0).toFixed(1) + '%' })),
        h('span', { text: money(task.spentUSD) + ' of ' + money(task.budgetUSD) })),
      task.stagesDetail.some(function (s) { return s.status === 'done' || s.file || s.pieces.some(function (p) { return p.file; }); }) ? h('details', { class: 't-why' },
        h('summary', { text: 'Every stage and what it wrote' }),
        h('div', { class: 'stack', style: 'gap:14px' }, task.stagesDetail.map(function (s, i) {
          return h('div', { class: 'stack', style: 'gap:8px' },
            h('div', { class: 't-top' }, h('b', { text: (i + 1) + '. ' + s.title }), h('span', { class: 'faint', text: s.label + ' · ' + s.status + (s.finishedAt && s.startedAt ? ' · took ' + secs(s.finishedAt - s.startedAt) : '') })),
            s.file ? teamFile(task.id, s.file, 'Read the coordinator’s ') : null,
            s.pieces.map(function (p) { return teamPiece(task, p, after); }));
        }))) : null,
      out));
}

function openTask(id) { go('teamtask', { taskId: id, taskStage: null }); }

var TASK_BADGE = { queued: ['', 'Up next'], planning: ['working', 'Planning'], running: ['working', 'Running'], done: ['ok', 'Done'], failed: ['bad', 'Failed'], cancelled: ['', 'Cancelled'], waiting: ['waiting', 'Waiting'], questions: ['waiting', 'Has questions'], proposed: ['waiting', 'Plan to approve'], review: ['waiting', 'In review'] };
// Finished, but not what was asked for: says so instead of "Done".
function shortBadge(task) {
  if (task.status !== 'done' && task.status !== 'review') return null;
  return task.outcome === 'failed' ? ['bad', 'Couldn’t do it'] : task.outcome === 'partial' ? ['waiting', 'Partly done'] : null;
}
function taskBadge(task) {
  var cur = task.stagesDetail.filter(function (s) { return s.current; })[0];
  var b = task.waitingOnYou || task.piecesNeedYou ? ['waiting', 'Needs you'] : shortBadge(task) || TASK_BADGE[task.status] || ['', task.status];
  var at =cur && (task.status === 'running' || task.status === 'waiting') ? ' · stage ' + (task.stagesDetail.indexOf(cur) + 1) + ' of ' + task.stagesDetail.length : '';
  return h('span', { class: 'badge ' + b[0], text: b[1] + at });
}
function spendBar(task) {
  var pct = task.budgetUSD ? Math.min(100, (task.spentUSD / task.budgetUSD) * 100) : 0;
  return h('div', { class: 't-spend' }, h('div', { class: 'meter' + (pct >= 85 ? ' high' : '') }, h('span', { style: 'width:' + pct.toFixed(1) + '%' })), h('span', { text: money(task.spentUSD) + ' of ' + money(task.budgetUSD) }));
}
function stageMarks(task) {
  return h('ol', { class: 'tsegs', 'aria-label': 'Stages' }, task.stagesDetail.map(function (s, i) {
    return h('li', { class: stageClass(task, s), title: (i + 1) + '. ' + (s.title || s.label) });
  }));
}
/// A team task's stage track: one slot per stage of the approved plan, and
/// the follow-ups handed off from the debate sharing one slot at the end, a
/// small bar each, so the track stays one row however many there are.
function stageTrack(task) {
  var plan = [], follow = [];
  task.stagesDetail.forEach(function (s, i) { (s.fromRoom ? follow : plan).push({ s: s, i: i }); });
  var slot = function (x) {
    return h('li', { class: stageClass(task, x.s), title: (x.i + 1) + '. ' + (x.s.title || x.s.label) + ' · ' + x.s.status }, h('span', { class: 'tt-bar' }), h('span', { class: 'tt-sname', text: x.s.title || x.s.label }));
  };
  var items = plan.map(slot);
  if (follow.length) {
    var cls = follow.map(function (x) { return stageClass(task, x.s); });
    var failed = cls.filter(function (c) { return c === 'failed'; }).length;
    var live = cls.indexOf('need') >= 0 ? 'need' : cls.indexOf('now') >= 0 ? 'now' : '';
    var latest = follow[follow.length - 1].s;
    var name = 'Follow-ups · ' + follow.length + (failed ? ' · ' + failed + ' failed' : '');
    items.push(h('li', { class: live || (cls[cls.length - 1] === 'failed' ? 'failed' : 'done'), title: follow.map(function (x, k) { return (x.i + 1) + '. ' + (x.s.title || x.s.label) + ' · ' + x.s.status; }).join('\n') },
      h('span', { class: 'tt-fbars', 'aria-hidden': 'true' }, cls.map(function (c) { return h('span', { class: 'tt-bar ' + c }); })),
      h('span', { class: 'tt-sname', text: live ? name + ' · ' + (latest.title || latest.label) : name })));
  }
  var cols = 'repeat(' + Math.max(plan.length, 1) + ', minmax(0, 1fr))' + (follow.length ? ' minmax(0, ' + (follow.length > 1 ? 1.6 : 1) + 'fr)' : '');
  return h('ol', { class: 'tt-track', 'aria-label': 'Stages · ' + plan.length + ' in the plan' + (follow.length ? ', ' + follow.length + ' follow-ups' : ''), style: '--cols:' + cols }, items);
}
/// Where work handed off from the debate stands, as the reply's tail.
var HANDOFF_STATE = { proposed: 'waiting for you to start it', queued: 'starts when the work running now reports back', started: 'running as a stage', dismissed: 'not started' };
// Work run in steps reads in order: "Eli, then Zara".
function handoffWho(hf) {
  return hf.steps && hf.steps.length > 1
    ? hf.steps.map(function (st) { return st.join(' & '); }).join(', then ')
    : hf.who.join(' & ');
}
function stageClass(task, s) {
  if (s.status === 'done') return s.pieces.some(function (p) { return p.status === 'failed'; }) ? 'part' : 'done';
  if (s.status === 'failed') return 'failed';
  if (s.status === 'skipped') return 'skipped';
  if (s.current && task.status !== 'proposed' && task.status !== 'questions' && task.status !== 'planning') return s.pieces.some(function (p) { return p.waiting; }) || task.status === 'waiting' ? 'need' : 'now';
  return 'next';
}
/// How long is too long for a piece still running: three times the
/// slowest finished piece of this task, and never under half an hour.
function slowAfter(task) {
  var took = [];
  task.stagesDetail.forEach(function (s) { s.pieces.forEach(function (p) { if (p.status === 'done' && p.startedAt && p.finishedAt) took.push(p.finishedAt - p.startedAt); }); });
  return Math.max(30 * 60000, 3 * Math.max.apply(null, took.concat([0])));
}

/// A team task on its team's page: what it is, where it stands, and the
/// way into it. What it needs from you is answered right here.
function taskSummary(task, after) {
  var out = h('div', { 'aria-live': 'polite' });
  var cur = task.stagesDetail.filter(function (s) { return s.current; })[0];
  var live = task.status === 'running' || task.status === 'planning';
  var working = cur ? cur.pieces.filter(function (p) { return p.status === 'running'; }) : [];
  var limit = slowAfter(task);
  var slow = working.filter(function (p) { return p.startedAt && Date.now() - p.startedAt > limit; });
  return h('article', { class: 'tsum' + (task.waitingOnYou || task.piecesNeedYou ? ' need' : live ? ' live' : ''), id: 'task-' + task.id },
    h('div', { class: 't-top', style: 'align-items:flex-start' },
      h('div', { style: 'min-width:0;flex:1 1 320px' },
        h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, live ? h('span', { class: 'livedot' }) : null,
          h('button', { class: 'linkish t-title', style: 'color:var(--ink);text-align:left', text: task.title || task.brief, onclick: function () { openTask(task.id); } })),
        h('div', { class: 'faint', style: 'margin-top:2px', text: whoOrYou(task.requestedBy) + ' asked · ' + when(task.createdAt) })),
      taskBadge(task)),
    task.stagesDetail.length ? stageMarks(task) : null,
    // Answered from what the team knows: the answer is the whole of it.
    task.answered && task.packSummary ? h('div', { class: 't-answer' }, h('span', { class: 't-kind', text: 'Answered from what the team knows' }), md(task.packSummary),
      h('div', null, h('button', { class: 'btn small', text: 'Plan it as a task instead', onclick: function (e) {
        var restore = busy(e.target, 'Asking…');
        api('POST', '/api/team-tasks/' + encodeURIComponent(task.id), { kind: 'plan' }).then(function (y) { restore(); out.textContent = ''; out.appendChild(msg(y, 'Asked again as work. The coordinator is planning.')); if (y.ok !== false) after(); });
      } }))) : null,
    cur && working.length ? h('p', { class: 't-now' }, h('b', { text: working.map(function (p) { return p.workerName; }).join(', ') }), ' ' + (working.length === 1 ? 'is' : 'are') + ' on ' + (task.stagesDetail.indexOf(cur) + 1) + '. ' + (cur.title || cur.label) + '.',
      slow.length ? h('span', { class: 'badge waiting', style: 'margin-left:8px', text: slow.map(function (p) { return p.workerName; }).join(', ') + ' running long' }) : null)
      : task.status === 'planning' ? h('p', { class: 't-now', text: 'The coordinator is planning.' }) : null,
    (function () {
      // One footer: what needs you on the left, spend and Open on the right.
      var tail = [spendBar(task), h('button', { class: 'btn small', text: 'Open the task →', onclick: function () { openTask(task.id); } })];
      var controls = teamTaskControls(task, out, after, tail);
      if (controls) return [controls, out];
      // Nothing waits on you: a task still going can still be stopped.
      var stop = live ? h('button', { class: 'btn small danger', text: 'Stop', onclick: function (e) {
        if (!confirm('Stop this task? Work already written stays in its folder.')) return;
        var restore = busy(e.target, 'Stopping…');
        api('POST', '/api/team-tasks/' + encodeURIComponent(task.id), { kind: 'cancel' }).then(function (y) { restore(); out.textContent = ''; out.appendChild(msg(y, 'Stopped.')); if (y.ok !== false) after(); });
      } }) : null;
      return [out, h('div', { class: 'row', style: 'align-items:center' }, stop, h('span', { class: 'row', style: 'gap:12px;margin-left:auto;flex-wrap:nowrap' }, tail))];
    })());
}

/// A "…" button opening a short menu: items are [label, onclick, danger].
/// Null when there is nothing to put in it.
function moreMenu(items) {
  items = items.filter(Boolean);
  if (!items.length) return null;
  var wrap, btn, pop;
  var outside = function (e) { if (!wrap.contains(e.target)) close(); };
  var esc = function (e) { if (e.key === 'Escape') { close(); btn.focus(); } };
  var close = function () { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', esc); };
  pop = h('div', { class: 'menu pi-menu', role: 'menu', hidden: true }, h('div', { class: 'menu-sec' }, items.map(function (m) {
    return h('button', { class: 'menu-item' + (m[2] ? ' pi-danger' : ''), role: 'menuitem', text: m[0], onclick: function (e) { close(); m[1](e); } });
  })));
  btn = h('button', { class: 'btn icon', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('dots', 16));
  btn.onclick = function () {
    if (!pop.hidden) { close(); return; }
    pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', outside); document.addEventListener('keydown', esc);
  };
  wrap = h('div', { class: 'menu-wrap' }, btn, pop);
  return wrap;
}

