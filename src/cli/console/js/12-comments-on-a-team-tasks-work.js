// ---- comments on a team task's work ----------------------------------

/// Each task's comments as the console last saw them, and what to redraw
/// once one is sent. The task page and the shared folder fill it as they
/// draw, so a file opened anywhere shows what was said about it.
var taskTalk = {};
function noteTaskComments(task, after) {
  taskTalk[task.id] = { task: task, comments: (task.comments || []).slice(), after: after || null };
}
function commentsOn(taskId, file) {
  var t = taskTalk[taskId];
  return t ? t.comments.filter(function (c) { return c.file === file; }) : [];
}
/// What came of a comment, in words.
function commentOutcome(c) {
  return { replanned: 'Re-planned with it', steered: 'Sent to ' + (c.workerName || 'the member') + ' while working', asked: 'In the team conversation', queued: 'Briefs the next stages', redo: (c.workerName || 'The member') + ' is redoing it', waiting: 'Goes to the team when it finishes answering' }[c.outcome] || '';
}
/// What a comment is about, in words.
function commentAbout(c) {
  var on = c.file ? 'On ' + c.file : c.about === 'questions' ? 'On the questions' : c.about === 'plan' ? 'On the plan' : c.about === 'coordinator' ? 'To the coordinator' : '';
  return [c.workerName ? 'To ' + c.workerName : '', on].filter(Boolean).join(' · ') || 'On the task';
}
/// What a comment sent now does, for the line under a box: re-plans a
/// plan that waits on you, goes to the team once the pack is written,
/// reaches a member mid-piece, and otherwise briefs what's still to come.
function commentGoes(task, working, name) {
  if (task.status === 'proposed') return 'The plan is waiting for your OK, so the coordinator re-plans with it.';
  if (task.status === 'review' || task.status === 'done') return 'The pack is written, so it goes to the team conversation.';
  if (working && name) return name + ' reads it at the next step of the piece they are on.';
  if (task.status === 'questions') return 'It goes into the plan, with your answers.';
  return 'It briefs ' + (name ? name + '’s later pieces' : 'every later piece') + ' and the pack.';
}

/// One comment: what it's about, the passage it quotes, what was said,
/// when, and what came of it. Given open, one about a file opens it.
function commentRow(c, open, inFile) {
  var out = commentOutcome(c);
  var about = inFile ? (c.workerName ? 'To ' + c.workerName : '') : commentAbout(c);
  return h('div', { class: 'cm-row' },
    h('div', { class: 'cm-meta' },
      about ? (open && c.file ? h('button', { class: 'linkish cm-link', text: about, onclick: function () { open(c.file); } }) : h('b', { text: about })) : null,
      h('span', { class: 'faint', text: ago(c.at) }),
      out ? h('span', { class: 'badge' + (c.outcome === 'steered' || c.outcome === 'redo' ? ' working' : c.outcome === 'replanned' || c.outcome === 'asked' ? ' ok' : ''), text: out }) : null),
    c.quote ? h('blockquote', { class: 'cm-quote', text: c.quote.length > 300 ? c.quote.slice(0, 299) + '…' : c.quote }) : null,
    h('p', { class: 'cm-text', text: c.text }));
}

/// The comments on one file, under it, kept current as more are sent.
function fileCommentList(taskId, file) {
  var box = h('div', { class: 'cm-file' });
  box.cmTask = taskId; box.cmFile = file;
  drawFileComments(box);
  return box;
}
function drawFileComments(box) {
  var list = commentsOn(box.cmTask, box.cmFile).slice().reverse();
  fill(box, list.length ? [h('div', { class: 'label', text: 'Comments on this file · ' + list.length }), list.map(function (c) { return commentRow(c, null, true); })] : null);
}
function redrawFileComments(taskId) {
  [].forEach.call(document.querySelectorAll('.cm-file'), function (b) { if (b.cmTask === taskId) drawFileComments(b); });
}

/// A file's text, marked so a passage selected in it can be commented on.
function commentable(taskId, file, node) {
  var wrap = h('div', { class: 'cm-host', 'data-cm-file': file }, node);
  wrap.cmTask = taskId; wrap.cmFile = file;
  return wrap;
}
/// The line over a file: comment on the whole of it, or select a passage.
function fileCommentBar(taskId, file) {
  return h('div', { class: 'cm-bar' },
    h('button', { class: 'btn small quiet', onclick: function (e) { fileCommentBox(taskId, file, null, e.currentTarget.getBoundingClientRect()); } }, icon('slack', 14), 'Comment on this file'),
    h('span', { class: 'faint', text: 'or select a passage to comment on it' }));
}
function fileCommentBox(taskId, file, quote, at) {
  var task = taskTalk[taskId] && taskTalk[taskId].task;
  commentBox({ taskId: taskId, file: file, quote: quote, at: at, title: quote ? 'Comment on this passage' : 'Comment on ' + file.split('/').pop(),
    notes: [task ? commentGoes(task, false, null) : 'It briefs the work still to come; while the plan waits for your OK, it re-plans it.'] });
}

/// The one comment box open at a time, and the floating Comment button.
var cmPop = null, cmFloat = null;
function closeCommentBox() {
  if (cmPop) { cmPop.remove(); cmPop = null; }
  document.removeEventListener('mousedown', cmOutside, true);
  document.removeEventListener('keydown', cmEsc);
}
function cmOutside(e) { if (cmPop && !cmPop.contains(e.target)) closeCommentBox(); }
function cmEsc(e) { if (e.key === 'Escape' && cmPop) { e.stopPropagation(); closeCommentBox(); } }
/// Put a floating box by a spot on screen: under it, or over it when
/// there's no room below, and never off the edge.
function placeBy(el, at) {
  var w = el.offsetWidth, ht = el.offsetHeight;
  var left = Math.min(Math.max(12, at.left), window.innerWidth - w - 12);
  var top = at.bottom + 8;
  if (top + ht > window.innerHeight - 12) top = Math.max(12, at.top - ht - 8);
  el.style.setProperty('left', Math.max(12, left) + 'px');
  el.style.setProperty('top', top + 'px');
}

/// A small box to say something about a task's work: what it's about on
/// top (the passage, when one was picked), the text, and Send. With redo,
/// a second button starts that member's piece again with the note. Under
/// it, in plain words, what each button does.
function commentBox(o) {
  closeCommentBox(); hideFloat();
  var ta = h('textarea', { 'aria-label': o.title, placeholder: o.placeholder || 'Say what you think', rows: '3' });
  var said = h('div', { 'aria-live': 'polite' });
  var sendBtn = h('button', { class: 'btn go small', text: 'Send' });
  var redoBtn = o.redo ? h('button', { class: 'btn small', text: 'Redo with this' }) : null;
  var send = function (redo, btn) {
    var text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    var body = { text: text };
    if (o.file) body.file = o.file;
    if (o.quote) body.quote = o.quote;
    if (o.about) body.about = o.about;
    if (o.workerId) body.workerId = o.workerId;
    if (redo) body.redo = true;
    var restore = busy(btn, redo ? 'Starting…' : 'Sending…');
    api('POST', '/api/team-tasks/' + encodeURIComponent(o.taskId) + '/comment', body).then(function (r) {
      restore();
      if (r.ok === false) { said.replaceChildren(msg(r)); return; }
      var t = taskTalk[o.taskId];
      var c = r.comment || (redo ? { id: 'local', at: Date.now(), text: text, workerId: o.workerId, workerName: o.workerName, outcome: 'redo' } : null);
      if (c && t && !t.comments.some(function (x) { return x.id === c.id; })) t.comments.push(c);
      redrawFileComments(o.taskId);
      var okText = redo ? (o.workerName || 'The member') + ' is starting the piece again with your note.' : c && commentOutcome(c) ? commentOutcome(c) + '.' : 'Sent.';
      ta.disabled = true; sendBtn.disabled = true; if (redoBtn) redoBtn.disabled = true;
      said.replaceChildren(msg({}, okText));
      var mine = pop;
      setTimeout(function () { if (cmPop === mine) closeCommentBox(); }, 1800);
      var after = o.after || (t && t.after);
      if (after) after();
    }, function (err) { restore(); said.replaceChildren(h('div', { class: 'msg err', role: 'alert', text: err.message })); });
  };
  sendBtn.onclick = function () { send(false, sendBtn); };
  if (redoBtn) redoBtn.onclick = function () { send(true, redoBtn); };
  ta.onkeydown = function (e) { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(false, sendBtn); } };
  var pop = h('div', { class: 'cm-pop', role: 'dialog', 'aria-label': o.title },
    h('div', { class: 'cm-pop-head' }, h('b', { text: o.title }), h('button', { class: 'btn small quiet icon', 'aria-label': 'Close', title: 'Close (Esc)', onclick: closeCommentBox }, '✕')),
    o.quote ? h('blockquote', { class: 'cm-quote', text: o.quote.length > 400 ? o.quote.slice(0, 399) + '…' : o.quote }) : null,
    ta,
    h('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:nowrap' }, sendBtn, redoBtn, h('span', { class: 'faint', style: 'margin-left:auto;font-size:12px', text: '⌘↵ sends' })),
    o.notes && o.notes.length ? h('ul', { class: 'cm-notes' }, o.notes.map(function (n) { return h('li', { text: n }); })) : null,
    o.extra || null,
    said);
  document.body.appendChild(pop);
  cmPop = pop;
  placeBy(pop, o.at || { left: window.innerWidth / 2 - 180, top: 120, bottom: 120 });
  document.addEventListener('mousedown', cmOutside, true);
  document.addEventListener('keydown', cmEsc);
  setTimeout(function () { ta.focus(); }, 0);
}

/// Select a passage of a file the team wrote and a small Comment button
/// appears by it; it opens the box with the passage quoted.
function selectionInFile() {
  var sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  var text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!text) return null;
  var range = sel.getRangeAt(0);
  var node = range.commonAncestorContainer;
  var el = node.nodeType === 1 ? node : node.parentElement;
  var host = /** @type {any} */ (el && /** @type {Element} */ (el).closest('[data-cm-file]'));
  if (!host || !host.cmTask) return null;
  var rects = range.getClientRects();
  var r = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  return { taskId: host.cmTask, file: host.cmFile, quote: text.slice(0, 1000), rect: r };
}
function hideFloat() { if (cmFloat) { cmFloat.remove(); cmFloat = null; } }
function showFloat() {
  var s = selectionInFile();
  hideFloat();
  if (!s || cmPop) return;
  cmFloat = h('button', { class: 'cm-float', type: 'button' }, icon('slack', 14), 'Comment');
  // Pressing it must not clear the selection it is about.
  cmFloat.onmousedown = function (e) { e.preventDefault(); };
  cmFloat.onclick = function () {
    var at = s.rect;
    hideFloat();
    try { window.getSelection().removeAllRanges(); } catch (e) {}
    fileCommentBox(s.taskId, s.file, s.quote, at);
  };
  document.body.appendChild(cmFloat);
  placeBy(cmFloat, { left: s.rect.right - cmFloat.offsetWidth / 2, top: s.rect.top, bottom: s.rect.bottom });
}
document.addEventListener('mouseup', function (e) {
  if ((cmFloat && cmFloat.contains(e.target)) || (cmPop && cmPop.contains(e.target))) return;
  setTimeout(showFloat, 0);
});
document.addEventListener('keyup', function (e) { if (e.shiftKey || e.key === 'Shift') setTimeout(showFloat, 0); });
window.addEventListener('scroll', hideFloat, true);

/// Say something to one member of a task's team: Send, and for the stage
/// running now, Redo with this, each explained under the box.
function memberBox(task, p, current, at, after) {
  var working = p.status === 'running' || p.status === 'paused';
  var redo = current && (task.status === 'running' || task.status === 'waiting') && p.status !== 'pending';
  commentBox({ taskId: task.id, workerId: p.workerId, workerName: p.workerName, at: at, after: after, redo: redo,
    title: 'Say something to ' + p.workerName, placeholder: 'What should ' + p.workerName + ' know or change?',
    notes: ['Send: ' + commentGoes(task, working, p.workerName)].concat(redo ? ['Redo with this: ' + p.workerName + '’s piece of this stage starts again, with your note.'] : []),
    extra: h('button', { class: 'linkish', style: 'font-size:12.5px', text: 'Open ' + p.workerName + '’s page →', onclick: function () { closeCommentBox(); openWorker(p.workerId); } }) });
}

/// Comment on the coordinator's questions or its plan, with what that does.
function aboutRow(task) {
  var plan = task.status === 'proposed' || !!task.planNote;
  var asks = task.status === 'questions';
  if (!plan && !asks) return null;
  var open = function (about, title) {
    return function (e) { commentBox({ taskId: task.id, about: about, at: e.currentTarget.getBoundingClientRect(), title: title, notes: [commentGoes(task, false, null)] }); };
  };
  return h('div', { class: 'cm-about' },
    asks ? h('button', { class: 'btn small quiet', onclick: open('questions', 'Comment on the questions') }, icon('slack', 14), 'Comment on the questions') : null,
    plan ? h('button', { class: 'btn small quiet', onclick: open('plan', 'Comment on the plan') }, icon('slack', 14), 'Comment on the plan') : null,
    h('span', { class: 'faint', text: task.status === 'proposed' ? 'Commenting while the plan waits for your OK re-plans it.' : asks ? 'A comment goes into the plan, with your answers.' : 'A comment on the plan now briefs the stages still to come.' }));
}

/// Every comment on a task, newest first; one on a file opens it.
function commentsCard(task) {
  var list = (task.comments || []).slice().reverse();
  var open = function (file) { go('teamfiles', { taskId: task.id, teamFilePick: file }); };
  var add = h('span', { class: 'row', style: 'gap:14px' },
    h('button', { class: 'linkish', text: 'Tell the coordinator', title: 'A note it reads at its next stage, e.g. a member redid a piece and the new version should be used', onclick: function (e) {
      commentBox({ taskId: task.id, at: e.currentTarget.getBoundingClientRect(), title: 'Say something to the coordinator', about: 'coordinator',
        notes: [task.status === 'proposed' ? 'The coordinator re-plans with it.' : 'The coordinator reads it at its next stage, and every member after it does too.'] });
    } }),
    h('button', { class: 'linkish', text: 'Comment on the task', onclick: function (e) {
      commentBox({ taskId: task.id, at: e.currentTarget.getBoundingClientRect(), title: 'Comment on the task', notes: [commentGoes(task, false, null)] });
    } }));
  return card('taskcomments', 'Comments · ' + list.length, add,
    list.length ? h('div', { class: 'cm-list' }, list.map(function (c) { return commentRow(c, open, false); }))
      : h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: 'Nothing said yet. Select a passage in a file to comment on it, or pick a member to say something to them.' }));
}

