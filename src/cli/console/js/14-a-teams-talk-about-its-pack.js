// ---- a team's talk about its pack -------------------------------------
// The coordinator's wrap-up read into its parts, and each reply folded to
// its point: ported from shared/flows/teamWrapUp.ts and the desk's
// landedView.ts, which the console can't import.

var WRAP_LABELS = [['changes', 'worth changing in the pack|changes? (?:to|in|for) the pack|worth changing|pack changes?'], ['open', 'still open|open questions?|unresolved|open'], ['agreed', 'agreed|agreement|consensus'], ['bottom', 'bottom line|in short|tl;?dr|summary']];
var WRAP_ALT = WRAP_LABELS.map(function (l) { return l[1]; }).join('|');
var WRAP_NOTHING = new RegExp('^(?:none|nothing|n\\/?a|no(?:ne)? (?:yet|so far)|—|-|–|…|\\.\\.\\.)\\.?$', 'i');
var LIST_MARK = new RegExp('^\\s*(?:[-*•+]|\\d+[.)])\\s+');
function wrapSection(label) {
  var l = label.toLowerCase();
  for (var i = 0; i < WRAP_LABELS.length; i++) if (new RegExp('^(?:' + WRAP_LABELS[i][1] + ')$', 'i').test(l)) return WRAP_LABELS[i][0];
  return 'bottom';
}
function wrapClean(text) {
  return text.replace(LIST_MARK, '').replace(/\*\*|__/g, '').replace(new RegExp('(^|\\s)[*_](\\S[^*_]*\\S|\\S)[*_](?=\\s|[.,;:!?]|$)', 'g'), '$1$2').replace(/\s+/g, ' ').trim();
}
function wrapItems(body) {
  var out = [], lines = body.split('\n');
  var anyBullet = lines.some(function (l) { return LIST_MARK.test(l); });
  var current = null;
  var flush = function () { if (current === null) return; var c = wrapClean(current); if (c && !WRAP_NOTHING.test(c)) out.push(c); current = null; };
  lines.forEach(function (line) {
    if (!line.trim()) { if (!anyBullet) flush(); return; }
    if (LIST_MARK.test(line)) { flush(); current = line; } else if (current === null) current = line; else current += ' ' + line.trim();
  });
  flush();
  return out;
}
/// { bottomLine, agreed, open, changes }, or null when it has none of the labels.
function parseWrapUp(text) {
  var src = String(text || '').replace(/\r\n?/g, '\n');
  var bold = new RegExp('(?:\\*\\*|__)\\s*(' + WRAP_ALT + ')\\s*(?::\\s*(?:\\*\\*|__)|(?:\\*\\*|__)\\s*:)', 'gi');
  var line = new RegExp('^[ \\t]*(?:#{1,6}[ \\t]*)?(?:[-*•][ \\t]+)?(?:\\*\\*|__)?(' + WRAP_ALT + ')(?:\\*\\*|__)?[ \\t]*(?::|$)', 'gim');
  var marks = [];
  [bold, line].forEach(function (re) {
    re.lastIndex = 0;
    for (var m = re.exec(src); m; m = re.exec(src)) {
      var at = m.index, end = at + m[0].length;
      if (marks.some(function (k) { return at < k.end && end > k.at; })) continue;
      marks.push({ at: at, end: end, section: wrapSection(m[1]) });
    }
  });
  if (!marks.some(function (m) { return m.section !== 'bottom'; })) return null;
  marks.sort(function (a, b) { return a.at - b.at; });
  var out = { bottomLine: '', agreed: [], open: [], changes: [] }, bottom = [];
  var lead = src.slice(0, marks[0].at).trim();
  if (lead) bottom.push(lead);
  marks.forEach(function (mark, i) {
    var body = src.slice(mark.end, marks[i + 1] ? marks[i + 1].at : src.length).replace(/^[ \t]*(?:\*\*|__)?[ \t]*/, '');
    if (mark.section === 'bottom') { if (body.trim()) bottom.push(body.trim()); return; }
    out[mark.section] = out[mark.section].concat(wrapItems(body));
  });
  out.bottomLine = wrapClean(bottom.join(' ').replace(/^#{1,6}\s+.*$/gm, ''));
  if (WRAP_NOTHING.test(out.bottomLine)) out.bottomLine = '';
  return out;
}
/// An open item's question, and who answers it by when: "Q? — finance, by Friday".
function splitOwner(item) {
  var dash = item.match(/^(.*\S)\s+(?:—|–|--|-)\s+(\S.*)$/);
  if (dash && dash[1].length >= 8) return { text: dash[1], who: dash[2] };
  var paren = item.match(/^(.*\S)\s*\(([^()]+)\)\.?$/);
  if (paren && paren[1].length >= 8) return { text: paren[1], who: paren[2] };
  return { text: item };
}
function plainLine(text) {
  return String(text || '').replace(/\x60{3}[\s\S]*?\x60{3}/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_\x60#>]/g, '').replace(/\s+/g, ' ').trim();
}
/// A reply folded to its point: its bold lead, else its first sentence;
/// "more" is how much "Show detail" opens to.
function replyGist(text) {
  var src = String(text || '').trim(), flat = plainLine(src);
  var lm = src.match(/^(?:\*\*|__)([^*_\n]{8,200}?)(?:\*\*|__)/);
  var lead = lm ? lm[1].trim().replace(/[:\s]+$/, '') : '';
  var sm = flat.match(/^.{20,}?[.!?](?=\s|$)/);
  var gist = lead || (sm ? sm[0] : '') || flat;
  if (gist.length > 240) { var cut = gist.slice(0, 240), sp = cut.lastIndexOf(' '); gist = (sp > 160 ? cut.slice(0, sp) : cut).replace(/[,;:.\s]+$/, '') + '…'; }
  if (flat.length - plainLine(gist.replace(/…$/, '')).length <= 8) return { gist: gist, more: 0 };
  var bullets = src.split('\n').filter(function (l) { return LIST_MARK.test(l); }).length;
  if (bullets > 0) return { gist: gist, more: bullets };
  var sentences = (flat.match(/[^.!?]+[.!?]+(?=\s|$)/g) || [flat]).length;
  return { gist: gist, more: Math.max(1, sentences - 1) };
}
/// Who a reply answers: teammates it names who spoke before it in the
/// exchange; you, when it's the first answer; everyone, for a wrap-up.
function repliesTo(messages, index) {
  var m = messages[index];
  if (!m || m.speaker.kind === 'you') return [];
  if (m.wrapUp) return ['everyone'];
  var self = m.speaker.kind === 'member' ? m.speaker.name : 'Coordinator';
  var before = messages.slice(0, index).filter(function (x) { return x.exchange === m.exchange; });
  var earlier = [];
  before.forEach(function (x) { if (x.speaker.kind === 'member' && x.speaker.name !== self && earlier.indexOf(x.speaker.name) < 0) earlier.push(x.speaker.name); });
  var text = m.text.toLowerCase();
  var named = earlier.filter(function (name) {
    var n = name.toLowerCase().replace(/[.*+?^$\x7b}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^a-z0-9_])@?' + n + '(?![a-z0-9_])').test(text);
  });
  if (named.length) return named;
  var asked = before.some(function (x) { return x.speaker.kind === 'you'; });
  var answered = before.some(function (x) { return x.speaker.kind !== 'you' && !x.failed; });
  return asked && !answered ? ['you'] : [];
}
/// The coordinator's latest wrap-up that reads as one, and whether the pack has it.
function latestWrapUp(task) {
  var ms = (task.room && task.room.messages) || [];
  for (var i = ms.length - 1; i >= 0; i--) {
    if (!ms[i].wrapUp || ms[i].failed) continue;
    var wrap = parseWrapUp(ms[i].text);
    if (wrap) return { message: ms[i], index: i, wrap: wrap, folded: i < ((task.room && task.room.foldedThrough) || 0) };
  }
  return null;
}
function teamReplies(ms) { return ms.filter(function (m) { return m.speaker.kind !== 'you' && !m.failed; }).length; }
/// Exchanges since the pack was written, with a reply in them.
function unfoldedExchanges(task) {
  var ms = (task.room && task.room.messages) || [], seen = {};
  ms.slice((task.room && task.room.foldedThrough) || 0).forEach(function (m) { if (m.speaker.kind !== 'you' && !m.failed) seen[m.exchange] = 1; });
  return Object.keys(seen).length;
}
function canKeepDebating(task) {
  var ms = (task.room && task.room.messages) || [];
  if (!ms.length || (task.room && task.room.busy)) return false;
  var last = ms[ms.length - 1].exchange;
  return ms.some(function (m) { return m.exchange === last && m.speaker.kind === 'member' && !m.failed; });
}

/// One team task on its own page, the whole width: its stages across the
/// top, what it needs from you, then where the team landed, its debate,
/// the pack and the brief; what changed and who did what beside them.
function viewTeamTask() {
  var id = state.taskId;
  var load = function () {
    return Promise.all([api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/page'), api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/files').catch(function () { return { ok: false }; })]);
  };
  return load().then(function (r) {
    var x = r[0];
    if (x.ok === false) return [msg(x)];
    var team = x.team;
    var host = h('div', { class: 'pi-page tt-page' });
    var timer = null, fastUntil = 0, lastKey = '';
    var seenBy = state.taskSeen || (state.taskSeen = {});
    var offBy = state.taskOff || (state.taskOff = {});
    var drafts = state.taskDraft || (state.taskDraft = {});
    // The last thing said under the ask box, kept through the redraws that
    // follow it for a little while.
    var askSaid = null;

    var draw = function (task, files) {
      noteTaskComments(task, refresh);
      var me = state.me && state.me.name;
      var room = task.room || { messages: [] };
      var ms = room.messages || [];
      var pack = task.pack;
      var version = pack ? pack.version || 1 : 0;
      var done = task.status === 'done', review = task.status === 'review';
      var active = ['queued', 'planning', 'questions', 'proposed', 'running', 'waiting'].indexOf(task.status) >= 0;
      var talkable = !!pack && (review || done) && task.canSteer;
      var landed = latestWrapUp(task);
      var pending = landed && !landed.folded ? landed.wrap.changes : [];
      var talked = unfoldedExchanges(task);
      var out = h('div', { 'aria-live': 'polite' });
      var post = function (path, body, okText, button, label) {
        var restore = button ? busy(button, label || 'Sending…') : function () {};
        return api('POST', '/api/team-tasks/' + encodeURIComponent(task.id) + path, body || {}).then(function (y) {
          restore();
          // Only a decision on the task itself: the room has a queue of its own.
          var goesNext = path === '' && y.queued;
          fill(out, y.ok === false ? msg(y) : goesNext ? msg(y, 'OK. It goes next, when the team finishes the task it’s on.') : okText ? msg(y, okText) : null);
          if (y.ok !== false) { fastUntil = Date.now() + 120000; setTimeout(refresh, 800); }
          return y;
        });
      };
      var decide = function (body, okText) { return function (e) { post('', body, okText, e && e.target); }; };
      var setTab = function (t) { state.taskTab = t; if (t === 'debate') seenBy[task.id] = ms.length; draw(task, files); };

      // ---- Header: the team, the task, the crew, the spend.
      var bs = briefShort(task.brief);
      var asker = whoOrYou(task.requestedBy);
      var crumbs = [task.code ? 'code on ' + task.code.branch : null, asker + ' asked ' + when(task.createdAt).replace(/^Today /, 'today ')].filter(Boolean).join(' · ');
      var menu = moreMenu([
        review && task.canSteer ? ['Accept the pack', function (e) { post('', { kind: 'accept' }, 'Accepted. The task is done.'); }] : null,
        ['Open the shared folder', function () { go('teamfiles', { taskId: task.id }); }],
        bs.long ? ['Read the whole brief', function () { openReader('The brief', task.title || '', function (put) { put([md(task.brief)]); }); }] : null,
        active && task.canSteer ? ['Stop the task', function () { if (confirm('Stop this task? Work already written stays in its folder.' + (task.queuedBehind ? ' The next queued task starts right after.' : ''))) post('', { kind: 'cancel' }, 'Stopped.'); }, true] : null,
        active && task.canSteer && task.queuedBehind ? ['Stop this and the ' + plural(task.queuedBehind, 'queued task', 'queued tasks'), function () { if (confirm('Stop this task and clear what’s queued behind it? Work already written stays in its folder.')) post('/stop-all', {}, 'Stopped, and the queue is clear.'); }, true] : null,
      ]);
      var cur = task.stagesDetail.filter(function (s) { return s.current; })[0];
      var faces = (team.members || []).slice(0, 6);
      var header = h('header', { class: 'pi-head' },
        h('div', { class: 'pi-top' },
          h('div', { class: 'pi-titles' },
            h('span', { class: 'pi-crumb' }, h('button', { class: 'linkish', text: 'Teams', onclick: function () { go('teams'); } }), ' / ',
              h('button', { class: 'linkish', text: team.name, onclick: function () { go('team', { teamId: team.id }); } }), ' · ' + crumbs),
            h('div', { class: 'row', style: 'gap:10px' }, h('h1', { class: 'pi-title', text: task.title || bs.text }), room.busy ? h('span', { class: 'badge working', text: room.busy.speaker + ' is answering' }) : taskBadge(task)),
            task.title && bs.text !== task.title ? h('span', { class: 'pi-brief', text: bs.text }) : null),
          h('div', { class: 'row', style: 'gap:14px' },
            faces.length ? h('span', { class: 'faces', 'aria-label': 'The team: ' + faces.map(function (m) { return m.name; }).join(', ') }, faces.map(function (m) { var a = avatar(m.workerId, m.name, 's'); a.setAttribute('title', m.name + (m.role ? ' · ' + m.role : '')); return a; })) : null,
            h('div', { class: 'tt-spend' }, spendBar(task)),
            menu)),
        task.stagesDetail.length ? stageTrack(task) : null);

      // ---- Your turn: what it needs from you, plainly, with what answers it.
      var band = null;
      var bandRow = function (tone, ic, title, detail, actions, below) {
        return h('section', { class: 'pi-band ' + tone, 'aria-label': 'Your turn' },
          h('div', { class: 'pi-bandrow' }, h('span', { class: 'pi-bandic' }, icon(ic, 18)),
            h('div', { class: 'pi-bandtext' }, h('b', { text: title }), detail ? h('span', { class: 'pi-bandsub', text: detail }) : null),
            actions && actions.length ? h('div', { class: 'row', style: 'gap:8px' }, actions) : null),
          below || null);
      };
      // In review the band below is the whole of it; the controls are for questions, a plan or a checkpoint.
      var controls = review ? null : teamTaskControls(task, out, refresh);
      var acts = taskWaitsOnCaller(task);
      var waitsOn = task.requestedBy ? who(task.requestedBy) : 'whoever asked';
      var turn = task.waitingOnYou ? 'Your turn: ' : 'Waiting on ' + waitsOn + ': ';
      if (!room.busy && review && task.canSteer) {
        var head = 'Version ' + version + ', ' + plural(pack.files.length, 'file', 'files') + '.';
        var keep = canKeepDebating(task) ? h('button', { class: 'btn', text: 'Keep debating', onclick: function (e) { post('/room/continue', {}, 'Another round: the team is weighing in.', e.target); setTab('debate'); } }) : null;
        if (shortBadge(task)) {
          band = bandRow('need', 'check', task.outcome === 'failed' ? 'Your turn: the team couldn’t do this' : 'Your turn: this is only partly done', task.missing || head, [
            h('button', { class: 'btn go', text: 'Try again', onclick: decide({ kind: 'retry' }, 'Trying again as a new task.') }),
            h('button', { class: 'btn', text: 'Review v' + version, onclick: function () { setTab('pack'); } }),
            pending.length ? h('button', { class: 'btn', text: 'Add the ' + plural(pending.length, 'change', 'changes'), onclick: function (e) { post('/update-pack', { changes: pending }, 'The coordinator is folding them into the pack.', e.target, 'Asking…'); } })
              : talked ? h('button', { class: 'btn', text: 'Update the pack', onclick: function (e) { post('/update-pack', {}, 'The coordinator is folding the talk into the pack.', e.target, 'Asking…'); } }) : null, keep].filter(Boolean));
        } else if (pending.length) {
          band = bandRow('need', 'check', 'Your turn: the pack is ready to review', head + ' The team debated after it was built, and ' + (pending.length === 1 ? '1 change they agreed on isn’t' : pending.length + ' changes they agreed on aren’t') + ' in it yet.', [
            h('button', { class: 'btn go', text: 'Add the ' + plural(pending.length, 'change', 'changes') + ', then review', onclick: function (e) { post('/update-pack', { changes: pending }, 'The coordinator is folding them into the pack.', e.target, 'Asking…'); } }),
            h('button', { class: 'btn', text: 'Review v' + version + ' as it is', onclick: function () { setTab('pack'); } }), keep]);
        } else if (talked) {
          band = bandRow('need', 'check', 'Your turn: the pack is ready to review', head + ' The team talked after it was built: ' + plural(talked, 'exchange isn’t', 'exchanges aren’t') + ' in it.', [
            h('button', { class: 'btn go', text: 'Review v' + version, onclick: function () { setTab('pack'); } }),
            h('button', { class: 'btn', text: 'Update the pack first', onclick: function (e) { post('/update-pack', {}, 'The coordinator is folding the talk into the pack.', e.target, 'Asking…'); } }), keep]);
        } else {
          band = bandRow('need', 'check', 'Your turn: the pack is ready to review', head, [h('button', { class: 'btn go', text: 'Review v' + version, onclick: function () { setTab('pack'); } })]);
        }
      } else if (!room.busy && acts && task.needs === 'answers') {
        var nq = (task.questions || []).length;
        band = bandRow('need', 'check', turn + 'the coordinator has ' + plural(nq, 'question', 'questions'), (task.waitingOnYou ? '' : 'You can answer as an admin. ') + 'Answer what you can before it plans. Leave one blank and the coordinator decides.', null, h('div', { class: 'tt-bandbody' }, controls, aboutRow(task)));
      } else if (!room.busy && acts && task.needs === 'plan') {
        var crew = {};
        task.stagesDetail.forEach(function (s) { s.pieces.forEach(function (p) { crew[p.workerId] = 1; }); });
        band = bandRow('need', 'check', turn + 'approve the plan', plural(task.stagesDetail.length, 'stage', 'stages') + ' with ' + plural(Object.keys(crew).length, 'member', 'members') + '. Nothing runs until you approve.', [
          h('button', { class: 'btn go', text: 'Approve and start', onclick: decide({ kind: 'approve' }, 'Approved. The team is on it.') }),
          h('button', { class: 'btn', text: 'Read the plan first', onclick: function () { setTab('plan'); } })]);
      } else if (!room.busy && acts) {
        band = bandRow('need', 'check', turn + (task.needs === 'budget' ? 'the task reached its budget' : task.needs === 'checkpoint' ? 'a checkpoint' : 'a stage needs you'), '', null, controls ? h('div', { class: 'tt-bandbody' }, controls) : null);
      } else if (!room.busy && task.needs === 'answers' && (task.questions || []).length) {
        // Anyone who can see the task can see what it's waiting to hear.
        band = bandRow('need', 'check', turn + 'the coordinator has ' + plural(task.questions.length, 'question', 'questions'), 'Only they, or an admin, can answer here.', null,
          h('div', { class: 'tt-bandbody' }, h('ol', { style: 'margin:0;padding-left:20px' }, task.questions.map(function (q) { return h('li', { text: q }); }))));
      } else if (!room.busy && task.piecesNeedYou) {
        band = bandRow('need', 'check', 'Your turn: ' + plural(task.piecesNeedYou, 'step waits', 'steps wait') + ' for your OK', cur ? 'At ' + (cur.title || cur.label) + '.' : '', [h('button', { class: 'btn go', text: 'See what they need', onclick: function () { setTab('plan'); } })]);
      }

      // ---- Tabs.
      var replies = teamReplies(ms);
      var landedFresh = landed && teamReplies(ms.slice(landed.index + 1)) === 0;
      var roomWork = (task.status === 'running' || task.status === 'waiting') && cur && cur.fromRoom;
      var TABS = [landed ? ['landed', 'Where it landed', 0] : null, ms.length || talkable ? ['debate', 'Debate', replies] : null, pack ? ['pack', 'Pack', 'v' + version] : null, ['plan', 'Brief & plan', 0]].filter(Boolean);
      if (state.taskTabFor !== task.id) {
        state.taskTabFor = task.id;
        var seen = seenBy[task.id] || 0;
        var fresh = teamReplies(ms.slice(seen)) > 0 || (ms.length && pack && (ms[ms.length - 1].at || 0) > (pack.updatedAt || 0));
        state.taskTab = !pack ? 'plan' : room.busy || roomWork ? 'debate' : landed && landedFresh ? 'landed' : ms.length && fresh ? 'debate' : 'pack';
      }
      var tab = TABS.some(function (t) { return t[0] === state.taskTab; }) ? state.taskTab : TABS[0][0];
      if (tab === 'debate') seenBy[task.id] = ms.length;
      var tabs = h('div', { class: 'pi-tabs', role: 'tablist', 'aria-label': 'Task views' }, TABS.map(function (t) {
        return h('button', { type: 'button', role: 'tab', 'aria-selected': tab === t[0] ? 'true' : 'false', onclick: function () { setTab(t[0]); } }, t[1], t[2] ? h('span', { class: 'pi-count', text: String(t[2]) }) : null);
      }));

      // The box to talk to the team, under every tab once there is a pack.
      var ask = null, askBox = null;
      if (talkable) {
        // What just happened to something sent from here, said here: the
        // page's own status line is out of sight this far down.
        var askNote = h('div', { 'aria-live': 'polite' });
        var noteAsk = function (el) { askSaid = { el: el, at: Date.now() }; fill(askNote, el); };
        if (askSaid && Date.now() - askSaid.at < 20000) fill(askNote, askSaid.el);
        // Sent from the keyboard or the button alike: the button says
        // "Sending…" and the box is held, so a second Enter can't ask
        // twice; once taken, the box empties and says where it went.
        var askCb = composeBox({
          label: 'Ask the team, or one person, to change something', cls: 'tt-askin', out: askNote, value: drafts[task.id] || '',
          placeholder: 'e.g. @' + ((team.members || [])[0] ? team.members[0].name : 'Name') + ' redo this with the new numbers',
          onInput: function (v) { drafts[task.id] = v; },
          onSend: function (text, _files, askSend) {
            askBox.readOnly = true;
            post('/room', { text: text }, null, askSend).then(function (y) {
              askBox.readOnly = false;
              if (y.ok === false) return;
              askCb.clear(); state.taskTab = 'debate';
              noteAsk(msg(y, room.busy ? 'Sent. It waits its turn: ' + (room.busy.speaker || 'someone') + ' is answering.' : 'Sent to the team.'));
            }, function () { askBox.readOnly = false; });
          },
        });
        askBox = askCb.input;
        // Folding takes the coordinator a while after the request returns:
        // the button stays off and says so until the page redraws with the
        // room busy, which keeps it off from then on.
        var foldIn = function (e) {
          var b = e.target;
          if (b.disabled) return;
          b.disabled = true; b.textContent = 'Folding in…';
          api('POST', '/api/team-tasks/' + encodeURIComponent(task.id) + '/update-pack', {}).then(function (y) {
            if (y.ok === false) { b.disabled = false; b.textContent = 'Fold in the debate'; noteAsk(msg(y)); return; }
            noteAsk(msg(y, 'The coordinator is folding the debate into the pack. It becomes Pack v' + (version + 1) + '.'));
            fastUntil = Date.now() + 120000; setTimeout(refresh, 800);
          }, function () { b.disabled = false; b.textContent = 'Fold in the debate'; });
        };
        var tries = [talked ? ['Fold in the debate', foldIn, true] : null]
          .concat((team.members || []).slice(0, 3).map(function (m) { return ['@' + m.name, function () { askCb.set('@' + m.name + ' ' + askBox.value.replace(/^@\S+\s*/, '')); askBox.focus(); }]; })).filter(Boolean);
        ask = h('div', { class: 'tt-ask' },
          h('label', { class: 'faint', text: 'Ask the team, or one person, to change something' }),
          askCb.el,
          tries.length ? h('div', { class: 'row', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Try' }), tries.map(function (t) {
            // Folding waits for the room: someone answering can't be folded mid-sentence.
            var held = t[2] && !!room.busy;
            return h('button', { type: 'button', class: 'tt-try', text: t[0], onclick: t[1], disabled: held, title: held ? 'Once ' + (room.busy.speaker || 'the team') + ' has finished' : null });
          })) : null,
          askNote);
      }
      var replyTo = function (name) {
        if (!askBox) return;
        askCb.set('@' + name + ' ' + askBox.value.replace(/^@\S+\s*/, ''));
        askBox.focus();
        askBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
      };

      var body;
      if (tab === 'landed') {
        var w = landed.wrap;
        var off = offBy[task.id + ':' + landed.message.id] || (offBy[task.id + ':' + landed.message.id] = {});
        var picked = w.changes.filter(function (c, i) { return !off[i]; });
        var sendBtn = h('button', { class: 'btn go', style: 'align-self:flex-start', text: 'Send ' + picked.length + ' to the pack', disabled: !picked.length || !talkable || !!room.busy });
        sendBtn.onclick = function () { post('/update-pack', { changes: w.changes.filter(function (c, i) { return !off[i]; }) }, 'The coordinator is folding them into the pack.', sendBtn, 'Asking…'); };
        var pickCount = h('span', { text: picked.length + ' picked' });
        var cardsL = [];
        if (w.agreed.length) cardsL.push(h('div', { class: 'pi-card pi-mini' }, h('span', { class: 'label tt-ok', text: 'Agreed · ' + w.agreed.length }),
          w.agreed.map(function (a) { return h('div', { class: 'tt-item' }, h('span', { class: 'tt-tick' }, icon('tick', 14)), h('span', { text: a })); })));
        if (w.open.length) cardsL.push(h('div', { class: 'pi-card pi-mini' }, h('span', { class: 'label pi-need', text: 'Still open · ' + w.open.length }),
          w.open.map(function (o) { var s = splitOwner(o); return h('div', { class: 'pi-handed' }, h('span', { text: s.text }), s.who ? h('span', { class: 'faint', text: s.who }) : null); })));
        if (w.changes.length) cardsL.push(h('div', { class: 'pi-card pi-mini' },
          landed.folded ? h('span', { class: 'label pi-go', text: 'In the pack · ' + w.changes.length }) : h('span', { class: 'label pi-go' }, 'Change in the pack · ', pickCount),
          w.changes.map(function (c, i) {
            if (landed.folded) return h('div', { class: 'tt-item' }, h('span', { class: 'tt-tick' }, icon('tick', 14)), h('span', { text: c }));
            var box = h('input', { type: 'checkbox', checked: !off[i] });
            box.onchange = function () { off[i] = !box.checked; var n = w.changes.filter(function (_c, j) { return !off[j]; }).length; pickCount.textContent = n + ' picked'; sendBtn.textContent = 'Send ' + n + ' to the pack'; sendBtn.disabled = !n || !talkable || !!room.busy; };
            return h('label', { class: 'tt-pick' }, box, h('span', { text: c }));
          }),
          landed.folded ? h('span', { class: 'faint', text: 'Already folded into v' + version + '.' }) : talkable ? sendBtn : null));
        body = h('div', { class: 'stack', style: 'gap:14px' },
          h('div', { class: 'pi-card pi-stand' },
            h('div', { class: 'row', style: 'gap:10px' }, h('span', { class: 'pi-badge P tt-c', text: 'C', 'aria-hidden': 'true' }), h('span', { class: 'label', text: 'The bottom line · from the coordinator · ' + when(landed.message.at) })),
            h('p', { class: 'pi-lead', style: 'margin:0', text: w.bottomLine || 'The coordinator went straight to the lists.' })),
          cardsL.length ? h('div', { class: 'pi-cards' }, cardsL) : null);
      } else if (tab === 'debate') {
        var rows = [];
        var openKey = state.taskOpenReply || (state.taskOpenReply = {});
        ms.forEach(function (m, i) {
          if (m.speaker.kind === 'you') { rows.push(h('div', { class: 'tt-asked' }, h('b', { text: 'You asked' }), h('span', { text: plainLine(m.text) }), h('span', { class: 'faint', text: clock(m.at) }))); return; }
          var name = m.speaker.kind === 'member' ? m.speaker.name : 'Coordinator';
          // Work handed off that stopped is not an answer that failed.
          if (m.failed && m.workReport) { rows.push(h('div', { class: 'tt-asked faint' }, h('b', { text: name + ' stopped' }), h('span', { text: m.text.replace(/^Couldn't finish /, '') }), h('span', { class: 'faint', text: clock(m.at) }))); return; }
          if (m.failed) {
            var again = null;
            if (m.retry && talkable && !room.busy && i === ms.length - 1) {
              var asked = ms.filter(function (x) { return x.exchange === m.exchange && x.speaker.kind === 'you'; }).pop();
              again = m.retry === 'pack'
                ? h('button', { type: 'button', class: 'tt-link', text: 'Update the pack again', onclick: function (e) { post('/update-pack', {}, null, e.target, 'Asking…').then(function (y) { if (y.ok !== false) noteAsk(msg(y, 'The coordinator is folding the debate into the pack again.')); }); } })
                : asked ? h('button', { type: 'button', class: 'tt-link', text: 'Ask it again', onclick: function (e) { post('/room', { text: asked.text }, null, e.target, 'Asking…').then(function (y) { if (y.ok !== false) noteAsk(msg(y, 'Asked again.')); }); } }) : null;
            }
            rows.push(h('div', { class: 'tt-asked faint' }, h('span', { text: name + ' couldn’t answer: ' + m.text }), again));
            return;
          }
          var to = repliesTo(ms, i);
          var g = m.wrapUp && landed && landed.message.id === m.id ? { gist: 'Wrote up where this landed: ' + [plural(landed.wrap.agreed.length, 'agreed', 'agreed'), landed.wrap.open.length + ' open', plural(landed.wrap.changes.length, 'change', 'changes') + ' for the pack'].join(', ') + '.', more: 1 }
            : m.handoff ? { gist: 'Handed to ' + handoffWho(m.handoff) + ': ' + m.handoff.title + (HANDOFF_STATE[m.handoff.status] ? ' · ' + HANDOFF_STATE[m.handoff.status] : ''), more: 1 }
            : replyGist(m.text);
          var isOpen = !!openKey[m.id];
          var detail = h('div', { class: 'tt-detail', hidden: !isOpen }, isOpen ? md(m.text) : null);
          var toggle = h('button', { type: 'button', class: 'tt-link', text: isOpen ? 'Hide detail' : 'Show detail (' + g.more + ')' });
          toggle.onclick = function () {
            var now = !openKey[m.id]; openKey[m.id] = now; detail.hidden = !now;
            if (now && !detail.firstChild) append(detail, md(m.text));
            toggle.textContent = now ? 'Hide detail' : 'Show detail (' + g.more + ')';
          };
          rows.push(h('article', { class: 'pi-card tt-reply' + (m.wrapUp ? ' wrap' : '') },
            m.speaker.kind === 'member' ? avatar(m.speaker.workerId || name, name, 's') : h('span', { class: 'pi-badge P tt-c', text: 'C', 'aria-hidden': 'true' }),
            h('div', { class: 'tt-rbody' },
              h('div', { class: 'row', style: 'gap:8px' }, h('b', { text: name }), m.wrapUp ? h('span', { class: 'pi-tag now', text: 'Summed up' }) : null,
                h('span', { class: 'faint', text: (to.length ? 'to ' + to.join(', ') + ' · ' : '') + clock(m.at) })),
              h('p', { class: 'tt-gist', text: g.gist }),
              detail,
              h('div', { class: 'row', style: 'gap:6px' },
                g.more ? toggle : null,
                m.wrapUp ? h('button', { type: 'button', class: 'tt-link', text: 'See where it landed', onclick: function () { setTab('landed'); } }) : null,
                m.speaker.kind === 'member' && askBox ? [g.more || m.wrapUp ? h('span', { class: 'faint', text: '·' }) : null, h('button', { type: 'button', class: 'tt-link', text: 'Reply to ' + name, onclick: function () { replyTo(name); } })] : null))));
        });
        body = h('div', { class: 'stack', style: 'gap:10px' },
          h('div', { class: 'row', style: 'gap:10px' },
            h('span', { class: 'faint', style: 'flex:1', text: ms.length ? plural(replies, 'reply', 'replies') + (talked ? ' · ' + plural(talked, 'exchange', 'exchanges') + ' since the pack was written' : '') + ' · each folded to its point' : 'Nobody has said anything yet. Ask the team about the pack below.' }),
            canKeepDebating(task) && talkable ? h('button', { class: 'btn small', text: 'Keep debating', onclick: function (e) { post('/room/continue', {}, null, e.target); } }) : null),
          rows,
          room.busy ? thinking(room.busy.speaker + ' is answering…') : null,
          room.queued ? h('span', { class: 'faint', text: plural(room.queued, 'question waits', 'questions wait') + ' its turn.' }) : null);
      } else if (tab === 'pack') {
        var changedSet = pack.changed || pack.files;
        body = h('div', { class: 'stack', style: 'gap:14px' },
          h('div', { class: 'pi-card pi-stand' },
            h('div', { class: 'row', style: 'gap:10px' }, h('span', { class: 'label', style: 'flex:1', text: 'Pack v' + version + (pack.updatedAt ? ' · ' + when(pack.updatedAt) : '') }),
              review && task.canSteer ? h('button', { class: 'btn small go', text: 'Accept the pack', title: 'Read it first. Accepting marks the task done.', onclick: function (e) { post('', { kind: 'accept' }, 'Accepted. The task is done.', e.target, 'Accepting…'); } }) : null),
            h('div', { class: 'pi-lead' }, md(pack.summary))),
          pack.files.length ? h('div', { class: 'stack', style: 'gap:6px' }, pack.files.map(function (f) {
            var d = teamFile(task.id, f, 'Read ');
            if (changedSet.indexOf(f) >= 0 && version > 1) d.querySelector('summary').appendChild(h('span', { class: 'pi-tag now', style: 'margin-left:8px', text: 'changed in v' + version }));
            return d;
          })) : null,
          task.code ? card('taskcode', 'Code', null, teamCode(task)) : null);
      } else {
        // The brief, your answers, the plan, and every stage with its members' pieces.
        var limit = slowAfter(task);
        var qa = (task.questions || []).map(function (q, i) { return task.answers && task.answers[i] ? [q, task.answers[i]] : null; }).filter(Boolean);
        var stagesList = task.stagesDetail.length ? h('div', { class: 'stack', style: 'gap:10px' }, task.stagesDetail.map(function (s, i) {
          var c = stageClass(task, s);
          var took = s.finishedAt && s.startedAt ? secs(s.finishedAt - s.startedAt) : s.startedAt && (c === 'now' || c === 'need') ? secs(Date.now() - s.startedAt) + ' so far' : '';
          var d = h('details', { class: 'pi-card tt-stage ' + c, open: s.current || (state.taskStage === i) },
            h('summary', null, h('span', { class: 'pi-num tt-n ' + c, text: c === 'done' ? '✓' : c === 'failed' ? '✕' : String(i + 1) }),
              h('b', { text: s.title || s.label }), h('span', { class: 'faint', text: [s.label, s.pieces.length ? s.pieces.map(function (p) { return p.workerName; }).join(', ') : 'Coordinator', took].filter(Boolean).join(' · ') })),
            h('div', { class: 'tt-stagebody' },
              s.error ? h('div', { class: 'msg err', text: s.error }) : null,
              s.file ? teamFile(task.id, s.file, 'Read the coordinator’s ') : null,
              s.pieces.length ? h('div', { class: 'prows' }, s.pieces.map(function (p) { return pieceRow(task, p, limit, refresh); })) : h('p', { class: 'muted', style: 'margin:0', text: 'The coordinator does this stage itself.' })));
          return d;
        })) : h('p', { class: 'muted', text: task.status === 'planning' ? 'The coordinator is reading the brief and writing questions or a plan.' : 'No stages yet.' });
        body = h('div', { class: 'stack', style: 'gap:14px' },
          task.status === 'planning' ? thinking('The coordinator is planning.') : null,
          !done && task.nowSentence ? h('p', { class: 'muted', style: 'margin:0', text: task.nowSentence }) : null,
          acts && task.needs === 'plan' && controls ? h('div', { class: 'pi-card' }, h('span', { class: 'label pi-need', text: task.waitingOnYou ? 'The plan, waiting on you' : 'The plan, waiting on ' + waitsOn }), controls, aboutRow(task)) : null,
          stagesList,
          h('div', { class: 'pi-card stack', style: 'gap:8px' },
            h('span', { class: 'label', text: 'What ' + (asker === 'You' ? 'you' : asker) + ' asked for · ' + when(task.createdAt) }),
            h('div', { class: 'pi-sum', style: 'color:var(--ink)' }, md(task.brief)),
            qa.length ? h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'label', text: 'Your answers' }), qa.map(function (p) { return h('div', { class: 'pi-handed' }, h('b', { text: p[0] }), h('span', { class: 'muted', text: p[1] })); })) : null),
          task.planNote && !(acts && task.needs === 'plan') ? h('div', { class: 'pi-card stack', style: 'gap:8px' }, h('span', { class: 'label', text: 'The plan' }), md(task.planNote), aboutRow(task)) : null);
      }

      // ---- Beside it: what changed in the pack, and who did what.
      var aside = [];
      var fileRows = files && files.ok !== false ? files.files : [];
      var authorOf = function (name) { var f = (task.files || []).filter(function (x) { return x.name === name; })[0]; return f ? f.author + ' · ' + ago(f.at) : ''; };
      var openFolder = h('button', { class: 'linkish', style: 'color:var(--go)', text: 'Open folder', onclick: function () { go('teamfiles', { taskId: task.id }); } });
      if (pack) {
        var changed = pack.changed || pack.files;
        aside.push(h('div', { class: 'pi-card pi-side' },
          h('div', { class: 'row' }, h('span', { class: 'label', style: 'flex:1', text: (version > 1 ? 'Changed in v' + version : 'In the pack') + (pack.updatedAt ? ' · ' + clock(pack.updatedAt) : '') }), openFolder),
          changed.length ? changed.slice(0, 4).map(function (f) {
            return h('button', { type: 'button', class: 'tt-fileline', onclick: function () { go('teamfiles', { taskId: task.id, teamFilePick: f }); } }, h('b', { text: f }), h('span', { class: 'faint', text: authorOf(f) }));
          }) : h('span', { class: 'muted', text: 'No files changed.' }),
          pack.files.length > Math.min(4, changed.length) ? h('button', { type: 'button', class: 'tt-link', style: 'align-self:flex-start', text: plural(pack.files.length - Math.min(4, changed.length), 'more file', 'more files') + ' in the pack', onclick: function () { setTab('pack'); } }) : null));
      } else if (fileRows.length) {
        aside.push(h('div', { class: 'pi-card pi-side' },
          h('div', { class: 'row' }, h('span', { class: 'label', style: 'flex:1', text: 'Written so far · ' + fileRows.length }), openFolder),
          fileRows.slice(0, 5).map(function (f) { return h('button', { type: 'button', class: 'tt-fileline', onclick: function () { go('teamfiles', { taskId: task.id, teamFilePick: f.name }); } }, h('b', { text: f.name }), h('span', { class: 'faint', text: authorOf(f.name) })); }),
          fileRows.length > 5 ? h('span', { class: 'faint', text: '+ ' + (fileRows.length - 5) + ' more' }) : null));
      }
      var worked = task.stagesDetail.filter(function (s) { return s.status !== 'pending' || s.startedAt; });
      var nPieces = worked.reduce(function (n, s) { return n + Math.max(1, s.pieces.length); }, 0);
      if (worked.length) aside.push(h('div', { class: 'pi-card pi-side' },
        h('span', { class: 'label', text: 'Who did what · ' + plural(nPieces, 'piece', 'pieces') }),
        worked.map(function (s) {
          var i = task.stagesDetail.indexOf(s);
          var span = s.startedAt ? clock(s.startedAt) + (s.finishedAt && clock(s.finishedAt) !== clock(s.startedAt) ? '–' + clock(s.finishedAt) : '') : '';
          var fin = s.pieces.filter(function (p) { return p.status === 'done'; }).length;
          return h('button', { type: 'button', class: 'pi-crew tt-crew', onclick: function () { state.taskStage = i; setTab('plan'); } },
            h('span', { class: 'pi-num tt-n ' + stageClass(task, s), text: String(i + 1) }),
            h('span', { class: 'pi-vname' }, h('span', { class: 'pi-cstage', text: s.title || s.label }), h('span', { class: 'faint', text: ['Stage ' + (i + 1), s.pieces.length > 1 ? fin + ' of ' + s.pieces.length + ' done' : null, span].filter(Boolean).join(' · ') })),
            h('span', { class: 'faces' }, s.pieces.length ? s.pieces.slice(0, 4).map(function (p) { var a = avatar(p.workerId, p.workerName, 's'); a.setAttribute('title', p.workerName); return a; }) : h('span', { class: 'pi-badge P tt-c', text: 'C', title: 'Coordinator' })));
        })));
      if (task.code && tab !== 'pack') aside.push(h('div', { class: 'pi-card pi-side' }, h('span', { class: 'label', text: 'Code' }), teamCode(task)));

      var y = window.scrollY;
      var was = host.firstChild ? host.cloneNode(false) : null;
      var inAsk = !!(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('tt-askin'));
      if (was) while (host.firstChild) was.appendChild(host.firstChild);
      fill(host, [header, band, out, task.error ? h('div', { class: 'msg err', text: task.error }) : null,
        h('div', { class: 'pi-cols' },
          h('div', { class: 'pi-main' }, tabs, body, ask, commentsCard(task)),
          aside.length ? h('aside', { class: 'pi-aside', 'aria-label': 'Files and pieces' }, aside) : null)]);
      if (was) { keepPlace(was, host); requestAnimationFrame(function () { window.scrollTo(0, y); }); }
      if (inAsk && askBox) askBox.focus({ preventScroll: true });
      lastKey = taskKey(task, files);
      clearTimeout(timer);
      if (active || room.busy || Date.now() < fastUntil) timer = setTimeout(refresh, room.busy || Date.now() < fastUntil ? 2500 : 5000);
    };
    // What the page shows, in short: a refresh that changes none of it
    // draws nothing, so the page stays still under the reader.
    var taskKey = function (task, files) {
      var room = task.room || {};
      return JSON.stringify([task.status, task.stageIndex, task.waitingOnYou, task.piecesNeedYou, task.error || '',
        task.stagesDetail.map(function (s) { return [s.status, s.file || '', s.pieces.map(function (p) { return [p.status, !!p.waiting, p.step ? p.step.index : 0, p.file || '']; })]; }),
        files && files.ok !== false ? files.files.length : -1,
        (task.comments || []).map(function (c) { return c.id + (c.outcome || ''); }).join(),
        (room.messages || []).length, room.busy ? room.busy.speaker : '', room.foldedThrough || 0, room.queued || 0,
        task.pack ? [task.pack.version || 1, task.pack.updatedAt || 0] : 0]);
    };
    // Typing in the page holds a redraw back until you're done. An empty
    // box doesn't: after you send, the cursor stays in it, and the replies
    // must still come in.
    var typing = function () { var el = /** @type {HTMLInputElement} */ (document.activeElement); return !!(el && host.contains(el) && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text')) && el.value.trim() !== ''); };
    var refresh = function () {
      clearTimeout(timer);
      if (!host.isConnected || state.tab !== 'teamtask' || state.taskId !== id) return;
      load().then(function (y) {
        if (y[0].ok === false || !host.isConnected) return;
        if (taskKey(y[0].task, y[1]) === lastKey || typing()) { timer = setTimeout(refresh, (y[0].task.room && y[0].task.room.busy) || Date.now() < fastUntil ? 2500 : 5000); return; }
        draw(y[0].task, y[1]);
      }, function () { timer = setTimeout(refresh, 10000); });
    };
    draw(x.task, r[1]);
    return [host];
  });
}

/// A member's piece of a stage, as one row: who, what they were asked (one
/// line, the rest on request), how long and what it cost, and one action.
function pieceRow(task, p, limit, after) {
  var b = p.waiting ? ['waiting', 'Needs your OK'] : PIECE[p.status] || ['', p.status];
  var slow = p.status === 'running' && p.startedAt && Date.now() - p.startedAt > limit;
  if (slow) b = ['waiting', 'Running long'];
  var slot = h('div', { 'aria-live': 'polite' });
  var retry = (p.status === 'failed' || slow) && (task.status === 'running' || task.status === 'waiting') ? h('button', { class: 'btn small', text: 'Retry', onclick: function (e) {
    var restore = busy(e.target, 'Starting…');
    api('POST', '/api/team-tasks/' + encodeURIComponent(task.id), { kind: 'retryPiece', workerId: p.workerId }).then(function (x) { restore(); slot.replaceChildren(msg(x, p.workerName + ' is on it again.')); if (x.ok !== false && after) after(); });
  } }) : null;
  var meta = [p.startedAt && p.status === 'running' ? secs(Date.now() - p.startedAt) + ' in' : p.startedAt && p.finishedAt ? secs(p.finishedAt - p.startedAt) : '', p.costUSD ? money(p.costUSD) : ''].filter(Boolean).join(' · ');
  // The member's name, or the speech mark by their badge, opens a box to
  // say something to them: sent as they work, or their piece done again.
  var current = task.stagesDetail.some(function (s) { return s.current && s.pieces.indexOf(p) >= 0; });
  var talk = function (e) { memberBox(task, p, current, e.currentTarget.getBoundingClientRect(), after); };
  return h('div', { class: 'prow' + (slow ? ' slow' : '') },
    h('div', { class: 'prow-main' },
      avatar(p.workerId, p.workerName, 's'),
      h('div', { style: 'flex:1;min-width:0' },
        h('button', { class: 'linkish', style: 'color:var(--ink);font-weight:600', text: p.workerName, title: 'Say something to ' + p.workerName, onclick: talk }),
        h('details', { class: 'pask' }, h('summary', { text: p.ask.split(/(?<=[.!?])\s/)[0].slice(0, 160) }), h('p', { text: p.ask }))),
      h('div', { class: 'prow-acts' },
        meta ? h('span', { class: 'faint', text: meta }) : null,
        h('span', { class: 'badge ' + b[0], text: b[1] }),
        h('button', { class: 'btn small quiet icon', 'aria-label': 'Say something to ' + p.workerName, title: 'Say something to ' + p.workerName, onclick: talk }, icon('slack', 15)),
        retry,
        p.runId ? h('button', { class: 'btn small', text: p.status === 'running' ? 'Watch' : 'See what it did', onclick: function () { watchRun(p.runId, p.workerName + ' · ' + task.title); } }) : null)),
    p.error ? h('div', { class: 'msg err', text: p.error === 'Interrupted by app restart.' ? 'Stopped by a server restart before it got going.' : p.error }) : null,
    p.waiting ? waitingCard(p.waiting) : null,
    p.file ? teamFile(task.id, p.file, 'Read what ' + p.workerName + ' wrote · ') : null,
    slot);
}

/// A task's shared folder: every file the team wrote, where each has been
/// kept, and the places a file can go from here.
function viewTeamFiles() {
  var id = state.taskId;
  return Promise.all([api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/page'), api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/files')]).then(function (r) {
    var x = r[0], fx = r[1];
    if (x.ok === false) return [msg(x)];
    if (fx.ok === false) return [msg(fx)];
    var task = x.task;
    noteTaskComments(task, null);
    var picked = {};
    var view = state.teamFilePick || null;
    var bar = h('div', { class: 'fbar' }), body = h('tbody'), out = h('div', { 'aria-live': 'polite' });
    var EXT = { md: 'MD', markdown: 'MD', html: 'HTML', htm: 'HTML', csv: 'CSV', json: 'JSON', txt: 'TXT' };
    var ext = function (n) { var m = /\.([a-z0-9]+)$/i.exec(n); return m ? (EXT[m[1].toLowerCase()] || m[1].toUpperCase().slice(0, 4)) : 'FILE'; };
    var names = function () { return Object.keys(picked).filter(function (k) { return picked[k]; }); };
    var act = function (destination, label) {
      return function (e) {
        var list = names(); if (!list.length) return;
        var restore = busy(e.target, 'Saving…');
        var call = destination === 'library'
          ? api('POST', '/api/team-tasks/' + encodeURIComponent(id) + '/files/keep', { names: list })
          : api('POST', '/api/team-tasks/' + encodeURIComponent(id) + '/files/save', { names: list, destination: destination });
        call.then(function (y) {
          restore();
          if (y.ok === false) { out.replaceChildren(msg(y)); return; }
          var failed = y.failed || [];
          fill(out, [msg({}, (destination === 'library' ? 'Added to the Library.' : 'Saved to ' + label + '.') + (failed.length ? ' ' + failed.length + ' didn’t save.' : '')),
            failed.map(function (f) { return h('div', { class: 'msg err', text: f.name + ': ' + f.error }); })]);
          reload();
        });
      };
    };
    var drawBar = function () {
      var n = names().length;
      bar.classList.toggle('on', n > 0);
      bar.replaceChildren.apply(bar, n ? [h('b', { text: n + ' selected' }),
        h('button', { class: 'btn small go', onclick: act('library', 'the Library') }, 'Add to Library')].concat(fx.destinations.filter(function (d) { return d.id !== 'library'; }).map(function (d) {
          return h('button', { class: 'btn small', disabled: !d.ready, title: d.ready ? '' : d.why || '', onclick: act(d.id, d.label) }, 'Save to ' + d.label);
        })).concat([h('button', { class: 'btn small quiet', text: 'Clear', onclick: function () { picked = {}; drawRows(); drawBar(); } })])
        : [h('span', { class: 'muted', style: 'font-size:13px', text: 'Tick files to add them to the Library, or save them somewhere your team works.' })]);
    };
    var KEPT = function (f) {
      var where = (f.kept.library ? ['Library'] : []).concat(f.kept.saved.map(function (s) { return s.label; }));
      return where.length ? h('span', { class: 'badge ok', text: where.join(' · ') }) : h('span', { class: 'badge', text: 'Only here' });
    };
    // Reading a file wants width, so it opens in a panel over the page
    // rather than a column beside the table; the table keeps the room for
    // choosing files.
    var drawer = null;
    var closeDrawer = function () {
      if (!drawer) return;
      drawer.remove(); drawer = null;
      document.removeEventListener('keydown', onKey);
      view = null; state.teamFilePick = null; drawRows();
    };
    var onKey = function (e) {
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (e.key === 'Escape') closeDrawer();
      else if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); step(1); }
      else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); step(-1); }
    };
    var step = function (d) {
      var i = fx.files.map(function (z) { return z.name; }).indexOf(view);
      var next = fx.files[i + d];
      if (next) { view = next.name; state.teamFilePick = view; drawRows(); drawPreview(); }
    };
    var download = function (f) {
      api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/file?name=' + encodeURIComponent(f.name)).then(function (y) {
        if (y.ok === false) return;
        var a = h('a', { href: URL.createObjectURL(new Blob([y.body], { type: 'text/plain' })), download: f.name.split('/').pop() });
        document.body.appendChild(a); a.click(); a.remove();
      });
    };
    var drawPreview = function () {
      var f = fx.files.filter(function (z) { return z.name === view; })[0];
      if (!f) { closeDrawer(); return; }
      var i = fx.files.indexOf(f);
      var html = /\.html?$/i.test(f.name), img = /\.(png|jpe?g|gif|webp)$/i.test(f.name);
      var box = h('div', { class: 'drawer-body' + (html ? ' frame' : '') }, h('span', { class: 'faint', text: 'Loading…' }));
      var said = h('div', { 'aria-live': 'polite' });
      // Wider for a report or a wide table, remembered as the reader is.
      var wide = read('overcli-reader-wide') === '1';
      var grow = h('button', { class: 'btn small', 'aria-pressed': wide ? 'true' : 'false', title: 'Make the panel wider', text: wide ? 'Narrow' : 'Expand', onclick: function () {
        wide = !wide; panel.classList.toggle('wide', wide); grow.textContent = wide ? 'Narrow' : 'Expand'; grow.setAttribute('aria-pressed', wide ? 'true' : 'false');
        store('overcli-reader-wide', wide ? '1' : null);
      } });
      var keepOne = function (destination, label) { return function (e) { picked = {}; picked[f.name] = true; act(destination, label)(e); }; };
      var panel = h('aside', { class: 'drawer' + (wide ? ' wide' : ''), role: 'dialog', 'aria-label': f.name },
        h('div', { class: 'drawer-head' },
          h('div', { style: 'min-width:0;flex:1' },
            h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('span', { class: 'ftype', text: ext(f.name) }), h('code', { class: 'drawer-name', text: f.name })),
            h('div', { class: 'faint', style: 'margin-top:4px', text: 'Written by ' + (f.writtenBy ? f.writtenBy.name : 'the coordinator') + (f.stage ? ' in ' + f.stage.index + '. ' + f.stage.title : '') + ' · ' + ago(f.modifiedAt) })),
          h('div', { class: 'row', style: 'gap:4px;flex-wrap:nowrap' },
            grow,
            h('button', { class: 'btn small icon', 'aria-label': 'Previous file', title: 'Previous (↑)', disabled: i <= 0, onclick: function () { step(-1); } }, '↑'),
            h('button', { class: 'btn small icon', 'aria-label': 'Next file', title: 'Next (↓)', disabled: i >= fx.files.length - 1, onclick: function () { step(1); } }, '↓'),
            h('button', { class: 'btn small icon', 'aria-label': 'Close', title: 'Close (Esc)', onclick: closeDrawer }, '✕'))),
        h('div', { class: 'drawer-acts' },
          h('button', { class: 'btn small go', text: f.kept.library ? 'In the Library' : 'Add to Library', disabled: f.kept.library, onclick: keepOne('library', 'the Library') }),
          fx.destinations.filter(function (d) { return d.id !== 'library'; }).map(function (d) {
            return h('button', { class: 'btn small', disabled: !d.ready, title: d.ready ? '' : d.why || '', onclick: keepOne(d.id, d.label) }, 'Save to ' + d.label);
          }),
          h('button', { class: 'btn small quiet', text: 'Download', onclick: function () { download(f); } }),
          h('button', { class: 'btn small quiet', onclick: function (e) { fileCommentBox(id, f.name, null, e.currentTarget.getBoundingClientRect()); } }, icon('slack', 14), 'Comment on this file'),
          html && f.url ? h('a', { class: 'btn small quiet', href: f.url, target: '_blank', rel: 'noopener', text: 'Open in a new tab ↗' }) : null,
          KEPT(f)),
        said, html || img ? fileCommentList(id, f.name) : null, box);
      if (drawer) drawer.replaceWith(panel); else { document.body.appendChild(panel); document.addEventListener('keydown', onKey); }
      drawer = panel;
      // An HTML report is shown as the page it is, from its own link, in a
      // sandbox: its styles and scripts run, but cannot reach the console.
      if (html && f.url) { box.replaceChildren(h('iframe', { class: 'drawer-frame', src: f.url, sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox', title: f.name })); return; }
      if (img && f.url) { box.replaceChildren(h('img', { src: f.url, alt: f.name, style: 'max-width:100%;border-radius:8px' })); return; }
      api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/file?name=' + encodeURIComponent(f.name)).then(function (y) {
        if (drawer !== panel) return;
        if (y.ok === false) { box.replaceChildren(msg(y)); return; }
        // The text can be commented on a passage at a time; what's been
        // said about the file follows it.
        fill(box, [commentable(id, f.name, /\.(md|markdown|txt)$/i.test(f.name) ? md(y.body) : /\.json$/i.test(f.name) ? h('pre', { text: (function () { try { return JSON.stringify(JSON.parse(y.body), null, 2); } catch (e) { return y.body; } })() }) : h('pre', { text: y.body })),
          fileCommentList(id, f.name)]);
      });
    };
    var drawRows = function () {
      body.replaceChildren.apply(body, fx.files.map(function (f) {
        var cb = h('input', { type: 'checkbox', 'aria-label': 'Select ' + f.name });
        cb.checked = !!picked[f.name];
        cb.onclick = function (e) { e.stopPropagation(); };
        cb.onchange = function () { picked[f.name] = cb.checked; drawBar(); tr.classList.toggle('picked', cb.checked); };
        var tr = h('tr', { class: 'link' + (f.name === view ? ' viewing' : '') + (picked[f.name] ? ' picked' : ''), onclick: function () { view = f.name; state.teamFilePick = f.name; drawRows(); drawPreview(); } },
          h('td', { style: 'width:34px' }, cb),
          h('td', null, h('span', { class: 'ftype', text: ext(f.name) }), ' ', h('code', { class: 'fname', text: f.name })),
          h('td', { class: 'muted', text: f.writtenBy ? f.writtenBy.name : 'Coordinator' }),
          h('td', { class: 'muted', text: f.stage ? f.stage.index + '. ' + f.stage.title : '' }),
          h('td', null, KEPT(f)),
          h('td', { class: 'r muted', text: ago(f.modifiedAt) }));
        return tr;
      }));
    };
    var reload = function () {
      api('GET', '/api/team-tasks/' + encodeURIComponent(id) + '/files').then(function (y) { if (y.ok !== false) { fx = y; drawRows(); drawBar(); drawPreview(); } });
    };
    var zip = h('button', { class: 'btn', onclick: function (e) {
      var restore = busy(e.target, 'Packing…');
      fetch('/api/team-tasks/' + encodeURIComponent(id) + '/files.zip', { headers: { Authorization: 'Bearer ' + token() } }).then(function (res) {
        if (!res.ok) throw new Error('The zip didn’t download.');
        return res.blob();
      }).then(function (blob) {
        restore();
        var a = h('a', { href: URL.createObjectURL(blob), download: (task.title || 'team-task').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.zip' });
        document.body.appendChild(a); a.click(); a.remove();
      }, function (err) { restore(); out.replaceChildren(h('div', { class: 'msg err', text: err.message })); });
    } }, 'Download all (.zip)');
    drawRows(); drawBar(); if (view) drawPreview();
    if (state.hashQuery && state.hashQuery.get('connected') === 'google') out.replaceChildren(msg({}, 'Google Drive is connected. Tick files and Save to Your Google Drive.'));
    var gone = new MutationObserver(function () { if (!body.isConnected) { closeDrawer(); gone.disconnect(); } });
    gone.observe(document.body, { childList: true, subtree: true });
    // A destination that can't take files yet explains itself in a dialog:
    // what connecting does, who has to act, and the one button that helps.
    var explain = function (d) {
      var drive = d.kind === 'drive';
      if (d.id === 'google:me') {
        smallDialog('Connect your Google Drive', 'Files you save go into your own Drive, as you. overgo never sees your password.', [
          h('div', { class: 'msg', style: 'background:var(--need-soft);color:var(--ink)' },
            h('b', { text: 'Google sign-in isn’t turned on for this server yet. ' }),
            state.me.admin ? 'You can turn it on once for everyone: register overgo with Google, then add its two secrets.' : 'An admin turns it on once for everyone. Until then, files stay here and in the Library.'),
          state.me.admin && d.why ? h('p', { class: 'faint', style: 'font-size:12.5px', text: d.why }) : null
        ], state.me.admin ? [h('button', { class: 'btn go', text: 'Show me how', onclick: function () { go('connections'); } })] : []);
        return;
      }
      smallDialog('Connect ' + (drive ? 'your Google Drive' : 'SharePoint or OneDrive'), 'Files would save as you, into your own ' + (drive ? 'Drive' : 'OneDrive or a SharePoint site you can use') + '. You’d connect your ' + (drive ? 'Google' : 'Microsoft') + ' account once, from your menu. That’s coming next.', [
        h('p', { class: 'faint', style: 'font-size:13px', text: 'Today an admin can add a ' + (drive ? 'Google Drive' : 'SharePoint') + ' tool on Setup → Tools instead. Files then save as the server’s own account, into its folders, for everyone.' })
      ], state.me.admin ? [h('button', { class: 'btn go', text: 'Open Setup → Tools', onclick: function () { go('setup', { setupTab: 'tools' }); } })] : []);
    };
    var dests = h('div', { class: 'stack', style: 'gap:8px' }, h('div', { class: 'deststrip' }, h('span', { class: 'label', text: 'Where files can go' }), fx.destinations.map(function (d) {
      return h('span', { class: 'dest' }, h('b', { text: d.label }),
        d.ready ? h('span', { class: 'badge ok', text: d.kind === 'library' ? 'Always on' : 'Ready' })
          : h('button', { class: 'linkish', style: 'color:var(--go);font-size:12.5px', text: 'Connect', onclick: function () {
            if (d.id === 'google:me' && /Connect your Google account/.test(d.why || '')) connectGoogle('#teamfiles/' + encodeURIComponent(id));
            else explain(d);
          } }));
    })));
    return [h('header', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          (setChrome([['Teams', function () { go('teams'); }], [x.team.name, function () { go('team', { teamId: x.team.id }); }], [task.title || task.brief, function () { openTask(task.id); }], ['Shared folder']]), null),
          h('h1', { class: 'page-title', text: 'Shared folder' }),
          h('p', { class: 'page-sub', text: plural(fx.files.length, 'file', 'files') + ' the team wrote for this task. Keep what’s worth keeping.' })),
        h('div', { class: 'page-actions' }, zip)),
      out,
      h('div', { class: 'stack', style: 'gap:12px' },
        h('section', { class: 'tcard', 'aria-label': 'Files' }, bar,
          fx.files.length ? h('div', { class: 'tscroll' }, h('table', { class: 'data files' },
            h('thead', null, h('tr', null, h('th', null, h('span', { class: 'sr', text: 'Select' })), h('th', { text: 'File' }), h('th', { text: 'Written by' }), h('th', { text: 'Stage' }), h('th', { text: 'Kept in' }), h('th', { class: 'r', text: 'Updated' }))), body))
            : h('p', { class: 'muted', style: 'padding:28px 16px;text-align:center', text: 'Nothing written yet.' })),
        dests)];
  });
}

/// Send the browser to Google to connect the person's own Drive, coming back
/// to where they were.
/// A short modal: a title, a line under it, a body and its buttons. Closes on
/// Escape, on the scrim, on Close, and when one of its buttons is pressed.
function smallDialog(title, sub, body, actions) {
  var scrim = h('div', { class: 'scrim' });
  var close = function () { scrim.remove(); document.removeEventListener('keydown', onKey); };
  var onKey = function (e) { if (e.key === 'Escape') close(); };
  scrim.onclick = function (e) { if (e.target === scrim) close(); };
  document.addEventListener('keydown', onKey);
  var quit = h('button', { class: 'btn quiet', text: actions.length ? 'Not now' : 'Close', onclick: close });
  actions.forEach(function (b) { var run = b.onclick; b.onclick = function (e) { close(); if (run) run(e); }; });
  append(scrim, h('div', { class: 'dialog small', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sd-title' },
    h('div', null, h('h2', { id: 'sd-title', text: title }), sub ? h('p', { class: 'muted', style: 'margin-top:4px', text: sub }) : null),
    body,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, quit, actions)));
  document.body.appendChild(scrim);
  setTimeout(function () { (actions[0] || quit).focus(); }, 0);
}

function connectGoogle(next) {
  api('POST', '/api/connections/google/start', { next: next || '#connections' }).then(function (r) {
    if (r.ok === false) { alert(r.error); return; }
    location.href = r.url;
  });
}

var CONNECT_ERR = { denied: 'You said no on Google’s page, so nothing was connected.', expired: 'That took too long. Try again.', browser: 'Google sent you back to a different browser or address than the one you started in. Start again from this page.',
  'not-configured': 'Google sign-in isn’t set up on this server yet.', exchange: 'Google didn’t accept the connection. Try again.', 'no-email': 'Google didn’t say which account this is.',
  'no-refresh-token': 'Google didn’t give lasting access. Remove overgo from your Google account’s third-party access, then connect again.', scope: 'Drive access was unticked on Google’s page, so files can’t be saved. Connect again and leave it ticked.', server: 'Something went wrong on the server. Try again.' };

/// The accounts a person has connected for overgo to act as them: today
/// their Google Drive, so team files save into it.
/// What an admin needs to know to turn on Google Drive for everyone: who does
/// what, the steps in Google Cloud in order, what overgo can and can't
/// reach, and what each failure means.
/// Connect → Slack, for admins: whether Slack is connected and, until it
/// is, the four steps to make and install the app, with its manifest.
function slackSetup() {
  var box = h('section', { class: 'stack', style: 'gap:10px' }, thinking('Checking Slack…'));
  Promise.all([api('GET', '/api/admin/health'), api('GET', '/api/admin/slack-manifest')]).then(function (r) {
    var hl = r[0], mf = r[1];
    var slack = hl.ok === false ? null : hl.items.filter(function (i) { return i.name === 'Slack'; })[0];
    var connected = !!(slack && slack.ok);
    var step = function (n, title, body) { return h('li', { class: 'gstep' }, h('span', { class: 'gnum', text: String(n) }), h('div', { class: 'stack', style: 'gap:6px;min-width:0' }, h('b', { text: title }), body)); };
    var p = function (t) { return h('p', { class: 'muted', text: t }); };
    var manifest = mf.ok === false ? msg(mf) : h('details', { class: 'gmore' }, h('summary', { text: 'Or paste the manifest yourself' }),
      p('api.slack.com/apps → Create New App → From a manifest → pick your workspace → paste this.'), codeBlock(mf.yaml));
    var guide = h('ol', { class: 'gsteps' },
      step(1, 'Make the app', [p('This opens Slack with overgo’s manifest filled in. Pick your workspace and press Create.'),
        mf.ok === false ? null : h('div', null, h('a', { class: 'btn go', href: mf.createUrl, target: '_blank', rel: 'noopener', text: 'Create the app in Slack ↗' })), manifest]),
      step(2, 'Install it', [p('In the app: OAuth & Permissions → Install to Workspace. Copy the Bot User OAuth Token (xoxb-…).')]),
      step(3, 'Let it connect', [p('Basic Information → App-Level Tokens → Generate Token and Scopes, with the connections:write scope. Copy it (xapp-…). Slack then reaches this server over a connection the server opens, so no inbound port is needed.')]),
      step(4, 'Give overgo both tokens', [p('Paste them on Setup → Secrets. Slack connects within a few seconds; no restart. The server also needs OVERCLI_SLACK_ENABLED=1, which the Docker compose file sets.'),
        h('div', null, h('button', { class: 'btn small', text: 'Open Setup → Secrets', onclick: function () { go('setup', { setupTab: 'secrets' }); } }))]));
    box.textContent = '';
    append(box, connected
      ? [h('div', { class: 'msg ok', text: 'Slack is connected. ' + (slack.detail || '') }), h('details', { class: 'gmore' }, h('summary', { text: 'Make the Slack app again' }), guide)]
      : [h('h3', { style: 'margin:0', text: 'Connect Slack for your org' }), p(slack && slack.detail ? slack.detail : 'Not connected yet. Only an admin does this, once.'), guide,
         h('h3', { style: 'margin:12px 0 0', text: 'Once it’s connected, everyone can' })]);
  });
  return box;
}

function googleSetupGuide(c) {
  var uri = c.redirectUri || '';
  var local = /^http:\/\/(localhost|127\.0\.0\.1)/.test(uri);
  var step = function (n, title, body) { return h('li', { class: 'gstep' }, h('span', { class: 'gnum', text: String(n) }), h('div', { class: 'stack', style: 'gap:6px;min-width:0' }, h('b', { text: title }), body)); };
  var p = function (t) { return h('p', { text: t }); };
  return h('div', { class: 'gsetup' },
    h('div', { class: 'gwho' },
      h('div', null, h('span', { class: 'label', text: 'You, once' }), p('Register overgo with Google for the whole org. This connects nobody’s Drive: it only lets overgo ask Google.')),
      h('div', null, h('span', { class: 'label', text: 'Each person, for themselves' }), p('Connects their own Google account from Your connections, and approves it on Google’s own page. Their files save into their Drive, as them.'))),
    local ? h('div', { class: 'msg', style: 'background:var(--need-soft);color:var(--ink)' },
      h('b', { text: 'This server’s address is localhost. ' }), 'That works for trying it on this machine. For your team, set the console address first (Setup → General, “Console address”, or publicUrl in org.json), then come back: the address below changes to match, and that is the one to give Google.') : null,
    h('ol', { class: 'gsteps' },
      step(1, 'Pick a Google Cloud project', [p('In console.cloud.google.com, choose or create a project for overgo. Any project in your company’s Google Workspace is fine.')]),
      step(2, 'Turn on the Google Drive API', [p('APIs & Services → Library → search “Google Drive API” → Enable.')]),
      step(3, 'Set up the consent screen', [
        p('APIs & Services → OAuth consent screen (in newer consoles: Google Auth Platform → Branding and Audience).'),
        h('ul', { class: 'gbul' },
          h('li', null, h('b', { text: 'Audience: Internal' }), ' if everyone uses your company’s Google Workspace. Only your company’s accounts can connect, and Google needs no review.'),
          h('li', null, h('b', { text: 'External' }), ' only if people use personal Gmail. While it’s in “Testing”, add each person as a test user; their access then lasts 7 days at a time.'),
          h('li', null, 'App name “overgo”, your support email, and under Data access add the scope ', h('code', { text: '…/auth/drive.file' }), '. Nothing broader is needed.'))]),
      step(4, 'Create the OAuth client', [
        p('APIs & Services → Credentials → Create credentials → OAuth client ID → Application type “Web application”.'),
        p('Under Authorized redirect URIs, add exactly this address:'),
        codeBlock(uri),
        h('p', { class: 'faint', text: 'Leave Authorized JavaScript origins empty. Google shows the client ID and secret once you save.' })]),
      step(5, 'Give overgo the client ID and secret', [
        p('On Setup → Secrets, add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET with the values Google showed. They apply at once, with no restart.'),
        h('div', { class: 'row' }, h('button', { class: 'btn small', text: 'Open Setup → Secrets', onclick: function () { go('setup', { setupTab: 'secrets' }); } }))]),
      step(6, 'Check it', [p('Come back to this page: Google Drive shows “Not connected” with a Connect button. Connect your own account first to try it, then tell your team it’s on.')])),
    h('details', { class: 'gmore' }, h('summary', { text: 'What overgo can reach, and where it’s kept' }),
      h('ul', { class: 'gbul' },
        h('li', { text: 'Only files overgo creates, in a folder called “overcli” in each person’s Drive (the drive.file permission). It can’t list, open or change anything else in their Drive.' }),
        h('li', { text: 'Each person’s Google access is stored on this server, encrypted, under a key kept in the secrets store. It never goes to workers, and never appears in the console or a URL.' }),
        h('li', { text: 'A connection can only be started by a signed-in person, in their own browser, and lasts ten minutes; a link to Google’s page sent to someone else won’t attach their Drive to your account.' }),
        h('li', { text: 'Disconnecting on Your connections revokes the access at Google. People can also remove “overgo” from their Google account’s third-party access at any time.' }),
        h('li', { text: 'Removing the client secret from Setup → Secrets turns saving off for everyone; existing connections stop working until it’s back.' }))),
    h('details', { class: 'gmore' }, h('summary', { text: 'If connecting fails' }),
      h('ul', { class: 'gbul' },
        h('li', null, h('b', { text: 'redirect_uri_mismatch on Google’s page: ' }), 'the address in step 4 doesn’t match this server’s exactly. Copy it again from here, including http or https and the port.'),
        h('li', null, h('b', { text: '“access blocked” or “app not verified”: ' }), 'the consent screen is External and the person isn’t a test user, or it needs Internal for your Workspace.'),
        h('li', null, h('b', { text: '“came back to a different browser or address”: ' }), 'start from the same address as the console address. Using localhost while the console address is something else fails on purpose.'),
        h('li', null, h('b', { text: '“didn’t give lasting access”: ' }), 'the person had connected before. They remove overgo from their Google account’s third-party access, then connect again.'))),
    h('a', { class: 'faint', href: '/docs/admins#google-drive-for-everyone', target: '_blank', rel: 'noopener', text: 'The same steps in the admin docs ↗' }));
}

function viewConnections() {
  return api('GET', '/api/connections').then(function (r) {
    var nodes = [head('Your connections', 'Accounts overgo may use as you. Each is yours alone: nobody else’s files go through it, and you can disconnect any time.', null, 'You')];
    var hq = state.hashQuery;
    var err = location.hash.indexOf('google-error') >= 0 ? (hq && hq.get('reason')) || 'server' : null;
    if (hq && hq.get('connected') === 'google') nodes.push(msg({}, 'Google Drive is connected.'));
    if (err) nodes.push(h('div', { class: 'msg err', text: CONNECT_ERR[err] || CONNECT_ERR.server }));
    if (r.ok === false) return nodes.concat([msg(r)]);
    return nodes.concat(r.connections.map(function (c) {
      var out = h('div', { 'aria-live': 'polite' });
      var status = c.connected ? h('span', { class: 'badge ok', text: 'Connected' }) : c.ready ? h('span', { class: 'badge', text: 'Not connected' }) : h('span', { class: 'badge waiting', text: 'Not set up' });
      var body = [
        h('p', { class: 'muted', text: c.provider === 'google' ? 'Save a team’s files into your own Drive, into a folder called “overcli”. overgo can only see files it made there, never the rest of your Drive.' : '' }),
        c.connected ? h('p', { text: 'Connected as ' + (c.account || 'your account') + (c.connectedAt ? ' · ' + ago(c.connectedAt) : '') + '.' }) : null,
        !c.connected && c.account && c.why ? h('div', { class: 'msg err', text: c.why }) : null,
        h('div', { class: 'row' },
          c.connected ? h('button', { class: 'btn', text: 'Disconnect', onclick: function (e) {
            if (!confirm('Disconnect ' + c.label + '? Files already saved stay in your Drive.')) return;
            var restore = busy(e.target, 'Disconnecting…');
            api('POST', '/api/connections/' + c.provider + '/disconnect', {}).then(function (y) { restore(); if (y.ok === false) fill(out, msg(y)); else render(); });
          } }) : c.ready ? h('button', { class: 'btn go', text: (c.account ? 'Connect again' : 'Connect ' + c.label), onclick: function () { connectGoogle('#connections'); } }) : null),
        !c.ready ? h('div', { class: 'stack', style: 'gap:8px' },
          h('p', { class: 'faint', text: c.why || '' }),
          state.me.admin ? googleSetupGuide(c) : h('p', { class: 'faint', text: 'Ask an admin to set it up.' })) : null,
        c.ready && state.me.admin ? h('details', { class: 'gsetup-done' }, h('summary', { text: 'How this is set up (for admins)' }), googleSetupGuide(c)) : null,
        out];
      return card('conn-' + c.provider, c.label, status, body);
    }));
  });
}

/// A team's check-ins and whether its members ask before acting outside
/// their sandbox: switches that save as they change.
function teamSettings(t) {
  var out = h('div', { 'aria-live': 'polite' });
  var save = function (body, b, undo) {
    api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/settings', body).then(function (x) {
      fill(out, x.ok === false ? [msg(x)] : []);
      if (x.ok === false) undo();
    });
  };
  var sw = function (title, help, on, change) {
    var b = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': title });
    b.onclick = function () {
      var next = b.getAttribute('aria-checked') !== 'true';
      b.setAttribute('aria-checked', next ? 'true' : 'false');
      change(next, function () { b.setAttribute('aria-checked', next ? 'false' : 'true'); });
    };
    return h('div', { class: 'ntcheck' }, h('span', { class: 'stack', style: 'gap:2px;flex:1;min-width:0' }, h('b', { text: title }), h('span', { class: 'faint', text: help })), b);
  };
  var check = function (key, title, help) {
    return sw(title, help, t.checkpoints[key], function (next, undo) { var cp = {}; cp[key] = next; save({ checkpoints: cp }, null, undo); });
  };
  return h('div', { class: 'stack', style: 'gap:4px' },
    h('div', { class: 'ntchecks' },
      check('askFirst', 'Asks what it needs to know first', 'One round of questions before it plans.'),
      check('approvePlan', 'You approve the plan', 'Off: work starts as soon as it’s planned, within the budget. A plan that hires someone still waits for you, and members still ask before acting outside.'),
      check('reviewBeforeChallenge', 'You read the draft before it’s challenged', 'Steer the main piece first.'),
      check('finalReview', 'You review the result', 'The pack waits for you to accept it.'),
      check('approveRoomWork', 'You approve follow-up work', 'Extra work it suggests waits for your OK.'),
      sw('Members ask before acting outside', 'Off: on this team’s tasks, members push, send or update services without asking each time. Their managers still see everything they do.', t.piecesAskFirst, function (next, undo) {
        if (!next && !window.confirm('Members of ' + t.name + ' will act outside their sandbox on its tasks without asking first: pushing code, sending messages, updating a tracker, a CRM or a wiki.\n\nTurn it off?')) { undo(); return; }
        save({ piecesAskFirst: next }, null, undo);
      })),
    h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Changes apply to work that starts after them.' }),
    out);
}

// A team's short name: what /team and a message to the app take for its name.
function teamShort(t) {
  var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
  var value = t.shortNameAuto ? '' : t.shortName || '';
  var field = shortNameField(value, function () { return t.name; }, '/team', function (v) { value = v; });
  var save = h('button', { class: 'btn small go', text: 'Save', onclick: function (e) {
    var restore = busy(e.target, 'Saving…');
    api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/settings', { shortName: value }).then(function (x) {
      restore(); out.textContent = '';
      out.appendChild(msg(x, value ? 'Saved. In Slack, /team ' + value + ' … reaches it.' : 'Saved. It goes by its initials.'));
      if (x.ok !== false) { t.shortName = value || shortSuggest(t.name); t.shortNameAuto = !value; }
    });
  } });
  return h('div', { class: 'stack', style: 'gap:10px' },
    h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'A few letters people can type in Slack instead of its whole name: the first word of /team, or of a message to the app.' }),
    field.node, h('div', { class: 'row', style: 'gap:8px' }, save, out));
}

// Who may give a team tasks: its members' managers always can; beyond
// them, everyone, or picked people, groups and roles.
function teamWho(t) {
  var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
  var pick = audiencePicker({
    label: 'Who can give it tasks',
    kind: t.audience ? 'picked' : t.whoCanBrief === 'org' ? 'everyone' : 'manager',
    audience: t.audience,
    ownLabel: 'Its members’ managers',
    ownShort: 'its members’ managers',
    ownNote: 'Its members’ managers, and ',
    ownHint: 'Only its members’ managers, and admins.',
    readOnly: !t.canChange,
  });
  var save = h('button', { class: 'btn small go', text: 'Save', onclick: function (e) {
    var v = pick.value();
    var body = v.kind === 'picked' ? { audience: v.audience } : { audience: null, whoCanBrief: v.kind === 'everyone' ? 'org' : 'managers' };
    var restore = busy(e.target, 'Saving…');
    api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/settings', body).then(function (x) { restore(); out.textContent = ''; out.appendChild(msg(x, 'Saved. It applies to tasks given from now on.')); });
  } });
  return h('div', { class: 'stack', style: 'gap:10px' },
    h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'Here, in Slack with /team, and when a request is routed to it. Admins always can.' + (!t.audience && t.whoCanBrief === 'team' ? ' Now: anyone on a team with its members’ managers.' : '') }),
    pick.node, t.canChange ? h('div', { class: 'row', style: 'gap:8px' }, save, out) : null);
}

// A team's settings in one tab, as a worker's are: a short list jumps
// to each section.
function teamSettingsView(t) {
  var parts = [
    t.canChange ? ['team', 'Team', teamBasics(t)] : null,
    ['members', 'Members · ' + t.members.length, teamMembersEdit(t)],
    ['who', 'Who can give it tasks', teamWho(t)],
    t.canChange ? ['how', 'How it works with you', teamSettings(t)] : null,
    // Its own box carries its title, so no second one above it.
    t.canChange || t.guidance ? ['guide', 'How it should work', teamGuide(t), true, true] : null,
    t.canChange ? ['short', 'Short name', teamShort(t)] : null,
    t.canChange ? ['picture', 'Picture', picturePicker(t, function (url) { return api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/settings', { avatarUrl: url }); })] : null,
    t.canChange ? ['end', 'Disband', teamEnd(t), true] : null,
  ].filter(Boolean);
  // The same rail as Setup's and a worker's: the section in view is marked.
  var railBtns = {};
  var mark = function (id) { Object.keys(railBtns).forEach(function (k) { railBtns[k].setAttribute('aria-current', k === id ? 'page' : 'false'); }); };
  var jump = function (id) { mark(id); var el = document.getElementById('ts-' + id); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  var nav = h('nav', { class: 'nav setup-rail', 'aria-label': 'Team settings sections' },
    parts.map(function (p, i) { return (railBtns[p[0]] = h('button', { 'aria-current': i === 0 ? 'page' : 'false', text: p[1].replace(/ · \d+$/, ''), onclick: function () { jump(p[0]); } })); }));
  if (window.IntersectionObserver) setTimeout(function () {
    var seen = new window.IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting && nav.isConnected) mark(e.target.id.replace(/^ts-/, '')); });
    }, { rootMargin: '-30% 0px -60% 0px' });
    parts.forEach(function (p) { var el = document.getElementById('ts-' + p[0]); if (el) seen.observe(el); });
  }, 0);
  var body = h('div', { class: 'stack', style: 'gap:28px;flex:1;min-width:0' }, parts.map(function (p) {
    return h('div', { id: 'ts-' + p[0], class: 'stack', style: 'gap:10px;scroll-margin-top:calc(var(--chrome-h) + 16px)' }, p[4] ? null : h('h2', { class: 'label', text: p[1] }), p[3] ? p[2] : h('section', { class: 'panel pad stack' }, p[2]));
  }));
  return h('div', { style: 'display:flex;gap:32px;align-items:flex-start;flex-wrap:wrap' }, nav, body);
}

/// What a team is: its name, what it does, its budget and where it works.
function teamBasics(t) {
  var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
  var field = function (label, input, hint) {
    return h('label', { class: 'stack', style: 'gap:6px;min-width:0' }, h('span', { style: 'font-weight:600;font-size:13px', text: label }), input, hint ? h('span', { class: 'faint', style: 'font-size:12.5px', text: hint }) : null);
  };
  var name = h('input', { type: 'text', maxlength: '80', value: t.name });
  var purpose = h('textarea', { maxlength: '1000', rows: '3', placeholder: 'What this team does, and for whom, in a sentence or two.', style: 'min-height:76px' });
  purpose.value = t.purpose || '';
  var budget = h('input', { type: 'number', min: '1', step: '1', value: String(t.budgetUSDPerTask), style: 'max-width:140px' });
  var where = h('select', null, h('option', { value: '', text: 'Where each member usually works' }));
  if (t.workIn) where.appendChild(h('option', { value: t.workIn, text: t.workInLabel || t.workIn }));
  where.value = t.workIn || '';
  api('GET', '/api/repos').then(function (r) {
    if (!r || r.ok === false) return;
    (r.repos || []).forEach(function (x) { if (x.name !== t.workIn) where.appendChild(h('option', { value: x.name, text: 'Repo: ' + x.name })); });
    (r.workspaces || []).forEach(function (x) { if (x.id !== t.workIn) where.appendChild(h('option', { value: x.id, text: 'Workspace: ' + x.name })); });
    where.value = t.workIn || '';
  }).catch(function () {});
  var save = h('button', { class: 'btn go', text: 'Save', onclick: function (e) {
    var restore = busy(e.target, 'Saving…');
    var b = Number(budget.value);
    var edits = { name: name.value, purpose: purpose.value, workIn: where.value || null };
    api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/edit', edits).then(function (x) {
      if (x.ok === false || b === t.budgetUSDPerTask) return x;
      return api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/settings', { budgetUSDPerTask: b });
    }).then(function (x) {
      restore(); out.replaceChildren(msg(x, 'Saved. Tasks that start from now on use it.'));
      if (x.ok !== false) setTimeout(render, 700);
    });
  } });
  return h('div', { class: 'stack', style: 'gap:14px' },
    h('div', { style: 'display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px' },
      field('Name', name), field('Budget per task ($)', budget, 'Its coordinator plans each task to stay under this.')),
    field('What it does', purpose, 'Its mandate. The coordinator reads it when it plans, and people see it under the team’s name.'),
    field('Where it works', where, 'A repo or workspace gives its code changes a branch in each repo.'),
    h('div', { class: 'row', style: 'gap:10px' }, save, out));
}

/// Who is on a team and what each does on it: change a role, take someone
/// off, add a worker. Saved together; a team keeps at least one.
function teamMembersEdit(t) {
  var rows = t.members.map(function (m) { return { workerId: m.workerId, name: m.name, role: m.role || '' }; });
  var list = h('div', { class: 'jl-notelist' });
  var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
  var dirty = h('span', { class: 'unsaved', hidden: true, text: 'Unsaved changes' });
  var pick = h('select', { 'aria-label': 'Worker to add' }, h('option', { value: '', text: 'Add a worker…' }));
  var newRole = h('input', { type: 'text', maxlength: '200', placeholder: 'What it does on this team', 'aria-label': 'Its role on the team' });
  var crew = [];
  var fillPick = function () {
    var on = {}; rows.forEach(function (r) { on[r.workerId] = 1; });
    pick.replaceChildren(h('option', { value: '', text: 'Add a worker…' }));
    crew.filter(function (w) { return !on[w.id]; }).forEach(function (w) { pick.appendChild(h('option', { value: w.id, text: w.name })); });
  };
  var draw = function () {
    list.replaceChildren.apply(list, rows.map(function (r, i) {
      var role = h('input', { type: 'text', maxlength: '200', value: r.role, 'aria-label': r.name + '’s role on the team', disabled: !t.canChange });
      role.oninput = function () { r.role = role.value; dirty.hidden = false; };
      var off = t.canChange ? h('button', { class: 'btn small', text: 'Remove', disabled: rows.length <= 1, title: rows.length <= 1 ? 'A team needs at least one member.' : null, onclick: function () { rows.splice(i, 1); dirty.hidden = false; draw(); fillPick(); } }) : null;
      return h('div', { class: 'tm-edit' },
        h('button', { class: 'tm-who', type: 'button', onclick: function () { openWorker(r.workerId); } }, avatar(r.workerId, r.name, 's'), h('b', { text: r.name })),
        role, off);
    }));
  };
  draw();
  if (!t.canChange) return list;
  api('GET', '/api/workers').then(function (ws) { if (Array.isArray(ws)) { crew = ws; fillPick(); } }).catch(function () {});
  var add = h('button', { class: 'btn small', text: 'Add', onclick: function () {
    var w = crew.filter(function (x) { return x.id === pick.value; })[0];
    if (!w) { pick.focus(); return; }
    if (!newRole.value.trim()) { newRole.focus(); return; }
    rows.push({ workerId: w.id, name: w.name, role: newRole.value.trim() });
    newRole.value = ''; dirty.hidden = false; draw(); fillPick();
  } });
  var save = h('button', { class: 'btn go', text: 'Save members', onclick: function (e) {
    var restore = busy(e.target, 'Saving…');
    api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/edit', { members: rows.map(function (r) { return { workerId: r.workerId, role: r.role }; }) }).then(function (x) {
      restore(); out.replaceChildren(msg(x, 'Saved. Tasks that start from now on use this team.'));
      if (x.ok !== false) { dirty.hidden = true; setTimeout(render, 700); }
    });
  } });
  return h('div', { class: 'stack', style: 'gap:12px' }, list,
    h('div', { class: 'tm-add' }, pick, newRole, add),
    h('div', { class: 'row', style: 'gap:10px' }, save, dirty, out));
}

/// Retiring a team: disband it (its work stays in the Library, its members
/// stay hired), or, for an admin, delete it with everything it delivered.
/// Press twice, as letting a worker go is.
function teamEnd(t) {
  var out = h('div', { 'aria-live': 'polite' });
  var twice = function (label, sure, warn, path) {
    var b = h('button', { class: 'btn danger small', text: label });
    var armed = null;
    b.onclick = function () {
      if (!armed) {
        b.textContent = sure;
        out.replaceChildren(h('div', { class: 'msg err', role: 'alert', text: warn + ' Press again to confirm.' }));
        armed = setTimeout(function () { armed = null; b.textContent = label; out.replaceChildren(); }, 6000);
        return;
      }
      clearTimeout(armed); armed = null;
      var restore = busy(b, 'Working…');
      api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/' + path, {}).then(function (x) {
        restore();
        if (x.ok === false) { out.replaceChildren(msg(x)); return; }
        go('teams');
      });
    };
    return b;
  };
  return card('teamend', 'Disband ' + t.name, null, h('div', { class: 'stack', style: 'gap:10px' },
    h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: 'It stops taking work and leaves every list. What it delivered stays in the Library, and its members stay hired.' }),
    h('div', { class: 'row', style: 'gap:8px' },
      twice('Disband the team', 'Yes, disband ' + t.name, 'Any task it has open is cancelled. Its finished work stays in the Library, and ' + (t.members.length > 3 ? t.members.slice(0, 2).map(function (m) { return m.name; }).join(', ') + ' and the rest' : t.members.map(function (m) { return m.name; }).join(' and ')) + ' stay on as workers.', 'disband'),
      state.me && state.me.admin ? twice('Delete it and its work', 'Yes, delete everything', 'This deletes ' + t.name + ' and every task it ran, with their files. It leaves the Library too, and can’t be undone.', 'delete') : null),
    out));
}

/// How the team should go about its work, in the words of the people who
/// run it. Its coordinator plans by it, above its own habits.
function teamGuide(t) {
  var box = h('div', { class: 'stack', style: 'gap:10px' });
  var out = h('div', { 'aria-live': 'polite' });
  var show = function () {
    var edit = t.canChange ? h('button', { class: 'btn small', text: t.guidance ? 'Edit' : 'Add guidance', onclick: write }) : null;
    box.replaceChildren(
      t.guidance ? h('div', { class: 'guide-body' }, md(t.guidance))
        : h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: 'Tell it how you want work done: the process for a kind of ask, who goes first, what a good result looks like. Write it, or upload a process doc you already have. Its coordinator plans by it.' }),
      edit ? h('div', null, edit) : null, out);
  };
  var write = function () {
    var area = h('textarea', { 'aria-label': 'How ' + t.name + ' should work', style: 'min-height:200px;font-size:13.5px', maxlength: '20000',
      placeholder: 'When the ask is a PRFAQ: Hugo pulls the roadmap and what customers asked for first, Priya drafts, Nadia challenges it, Iris reviews anything with UX.\n\nWhen it is a quick question about the roadmap: answer from what the team knows, no plan.\n\nAlways cite the ticket or feature each claim comes from.' });
    area.value = t.guidance || '';
    // A process already written down: its text goes into the box, to read
    // and trim before saving. Text and Markdown only; the browser reads it.
    var pick = h('input', { type: 'file', accept: '.md,.markdown,.txt,text/plain,text/markdown', style: 'display:none' });
    pick.onchange = function () {
      var f = pick.files && pick.files[0];
      pick.value = '';
      if (!f) return;
      if (!/\.(md|markdown|txt)$/i.test(f.name) && !/^text\//.test(f.type)) { out.replaceChildren(h('div', { class: 'msg err', text: 'Upload a .md or .txt file. From Word or a PDF, save it as text first, or paste it in.' })); return; }
      if (f.size > 200000) { out.replaceChildren(h('div', { class: 'msg err', text: f.name + ' is too big. Keep the guidance under 20,000 characters.' })); return; }
      f.text().then(function (text) {
        area.value = area.value.trim() ? area.value.trim() + '\n\n' + text.trim() : text.trim();
        out.replaceChildren(area.value.length > 20000
          ? h('div', { class: 'msg err', text: 'That makes ' + area.value.length.toLocaleString() + ' characters. Trim it under 20,000 to save.' })
          : h('div', { class: 'msg ok', text: 'Added ' + f.name + '. Read it over, then save.' }));
        area.focus();
      });
    };
    var upload = h('button', { class: 'btn small', type: 'button', onclick: function () { pick.click(); } }, icon('doc', 14), ' Upload a file');
    var save = h('button', { class: 'btn go small', text: 'Save' });
    save.onclick = function () {
      var restore = busy(save, 'Saving…');
      api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/settings', { guidance: area.value }).then(function (x) {
        restore();
        if (x.ok === false) { out.replaceChildren(msg(x)); return; }
        t.guidance = area.value.trim();
        show();
        out.replaceChildren(msg(x, 'Saved. Tasks planned from now on follow it.'));
      });
    };
    box.replaceChildren(area,
      h('div', { class: 'row', style: 'gap:8px' }, save, h('button', { class: 'btn small', text: 'Cancel', onclick: function () { out.replaceChildren(); show(); } }), upload, pick), out);
    area.focus();
  };
  show();
  return card('teamguide', 'How it should work', null, box);
}

/// What the team knows: learned by its members from their own tools, read
/// at the start of every task so simple questions are answered straight
/// away. Learn it, read it, refresh it.
function teamKnows(t, after) {
  var k = t.knowledge;
  var out = h('div', { 'aria-live': 'polite' });
  var learn = function (label) {
    var b = h('button', { class: 'btn small' + (k && k.status === 'ready' ? '' : ' go'), text: label });
    b.onclick = function () {
      var restore = busy(b, 'Starting…');
      api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/learn', {}).then(function (x) {
        restore(); out.textContent = ''; out.appendChild(msg(x, 'Learning. Each member is looking through its own tools.'));
        if (x.ok !== false) setTimeout(after, 800);
      });
    };
    return t.canBrief ? b : null;
  };
  var read = function () {
    openReader('What ' + t.name + ' knows', k.updatedAt ? 'Updated ' + ago(k.updatedAt) : '', function (put) {
      api('GET', '/api/teams/' + encodeURIComponent(t.id) + '/knowledge').then(function (x) { put([x.ok === false ? msg(x) : md(x.body)]); });
    });
  };
  var body;
  if (!k || (k.status === 'failed' && !k.words)) {
    body = [h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: k && k.error ? 'The last try didn’t finish: ' + k.error : 'It doesn’t know your world yet, so it asks before it plans.' }),
      h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'Each member spends a few minutes with its own tools and writes down what it finds: what’s planned, what’s decided, who owns what. Then the team answers simple questions straight away and asks less. Up to ' + money(Math.min(t.budgetUSDPerTask, 10)) + '.' }),
      h('div', null, learn('Learn now'))];
  } else if (k.status === 'learning') {
    body = [h('p', { class: 'row', style: 'margin:0;gap:8px;font-size:13.5px' }, h('span', { class: 'livedot' }), 'Learning: each member is looking through its tools.'),
      k.taskId ? h('div', null, h('button', { class: 'linkish', text: 'Watch it →', onclick: function () { openTask(k.taskId); } })) : null];
  } else {
    // Weekly unless someone said daily or only when asked; up to its learning cap each time.
    var mode = k.refresh === 'daily' || k.refresh === 'off' ? k.refresh : 'weekly';
    var every = t.canChange ? h('select', { 'aria-label': 'When ' + t.name + ' refreshes what it knows', style: 'width:auto;font-size:13px' },
      h('option', { value: 'daily', text: 'Refreshes daily', selected: mode === 'daily' }), h('option', { value: 'weekly', text: 'Refreshes weekly', selected: mode === 'weekly' }), h('option', { value: 'off', text: 'Only when I ask', selected: mode === 'off' })) : null;
    if (every) every.onchange = function () {
      var cap = ' Up to ' + money(Math.min(t.budgetUSDPerTask, 10)) + ' each time.';
      var said = every.value === 'off' ? 'It refreshes only when you press Refresh.' : 'It refreshes when what it knows is a ' + (every.value === 'daily' ? 'day' : 'week') + ' old, once the team is free.' + cap;
      api('POST', '/api/teams/' + encodeURIComponent(t.id) + '/refresh', { mode: every.value }).then(function (x) { out.textContent = ''; out.appendChild(msg(x, said)); });
    };
    body = [h('p', { style: 'margin:0;font-size:13.5px', text: 'Updated ' + (k.updatedAt ? ago(k.updatedAt) : 'recently') + (k.words ? ' · ' + k.words.toLocaleString() + ' words' : '') + '. Every task starts from it.' }),
      k.error ? h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: k.error }) : null,
      h('div', { class: 'row', style: 'gap:8px' }, h('button', { class: 'btn small', text: 'Read it', onclick: read }), learn('Refresh'), every)];
  }
  return card('teamknows', 'What the team knows', null, h('div', { class: 'stack', style: 'gap:10px' }, body, out));
}

function viewTeam() {
  var id = state.teamId;
  // Finished work folds into a table; what is still moving stays a card.
  var FINISHED = { done: 1, failed: 1, cancelled: 1, review: 1 };
  return api('GET', '/api/teams/' + encodeURIComponent(id) + '/page').then(function (x) {
    if (x.ok === false) return [msg(x)];
    var t = x.team;
    var nowSlot = h('div', { class: 'nowslot' });
    var kpiSlot = h('div', { class: 'kpis' });
    // The team's fan beside its name; redrawn so whoever is working lifts.
    var fanSlot = h('span', { style: 'display:inline-flex;flex:none' }, teamFace(t, 'l'));
    var list = h('div', { class: 'stack', style: 'gap:14px' });
    var earlier = h('div');
    var membersBox = h('div', { class: 'members' });
    var drawn = {};
    var opened = {};
    var timer = null;
    var draw = function (x) {
      var working = x.team.members.filter(function (m) { return m.state === 'working'; });
      fanSlot.replaceChildren(teamFace(x.team, 'l'));
      membersBox.replaceChildren.apply(membersBox, x.team.members.map(function (m) {
        return h('button', { class: 'member', onclick: function () { openWorker(m.workerId); } },
          avatar(m.workerId, m.name, 's'),
          h('span', { class: 'stack', style: 'gap:1px;min-width:0;text-align:left;flex:1' },
            h('span', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('b', { text: m.name }), h('span', { class: 'badge ' + (m.state === 'working' ? 'working' : m.state === 'waiting' ? 'waiting' : m.state === 'stuck' ? 'bad' : ''), text: STATE[m.state] || m.state })),
            h('span', { class: 'm-role' + (m.state === 'working' ? ' doing' : ''), title: m.doing || m.role || '', text: m.doing || m.role || '' }),
            (m.lacks || []).length ? h('span', { class: 'm-role', style: 'color:var(--need);white-space:normal', text: 'Its job needs ' + m.lacks.join(', ') + ', which it can’t use' }) : null));
      }));
      var running = x.tasks.filter(function (k) { return k.status === 'running' || k.status === 'planning'; }).length;
      var needs = x.tasks.filter(function (k) { return k.waitingOnYou || k.piecesNeedYou; }).length;
      var spent = x.tasks.reduce(function (n, k) { return n + (k.spentUSD || 0); }, 0);
      var kpi = function (ic, tone, k, v, n, vcls) { return h('div', { class: 'kpi' }, kpiIcon(ic, tone), h('span', { class: 'k', text: k }), h('span', { class: 'v' + (vcls ? ' ' + vcls : ''), text: v }), h('span', { class: 'n', text: n })); };
      kpiSlot.replaceChildren(
        kpi('list', '', 'Tasks', String(x.tasks.length), x.tasks.filter(function (k) { return k.status === 'done'; }).length + ' done'),
        kpi('bolt', 'ok', 'Running now', String(running), working.length ? working.map(function (m) { return m.name; }).join(', ') + (working.length === 1 ? ' is working' : ' are working') : 'Nobody working'),
        kpi('inbox', 'need', 'Needs you', String(needs), needs ? 'Answer below' : 'All clear', needs ? 'need' : ''),
        kpi('bars', 'violet', 'Spent', money(spent), money(t.budgetUSDPerTask) + ' cap per task'));
      // The banner is for the one thing worth interrupting you with: the
      // team waiting on you. Progress is already on the task's own card.
      nowSlot.textContent = '';
      if (x.now && x.now.waitingOnYou) {
        append(nowSlot, h('section', { class: 'nowbar need' },
          h('div', { class: 'line' },
            h('div', { class: 'say' }, h('span', { class: 'livedot need' }), h('span', { text: x.now.sentence })),
            h('button', { class: 'linkish', style: 'color:var(--go);font-size:13px', text: 'Show me', onclick: function () {
              var el = document.getElementById('task-' + x.now.taskId); if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('flash'); setTimeout(function () { el.classList.remove('flash'); }, 1600); }
            } }))));
      }
      var keep = {};
      var thread = function (task) {
        var key = JSON.stringify([task.status, task.waitingOnYou, task.piecesNeedYou, task.nowSentence, task.spentUSD, task.stagesDetail.map(function (s) { return [s.status, s.file, s.pieces.map(function (p) { return [p.status, p.file, p.error, p.step && p.step.index, !!p.waiting]; })]; }), task.pack, task.questions, task.code]);
        var node = drawn[task.id] && drawn[task.id].key === key ? drawn[task.id].node : keepPlace(drawn[task.id] && drawn[task.id].node, teamTaskThread(task, refresh));
        keep[task.id] = { key: key, node: node };
        return node;
      };
      var live = x.tasks.filter(function (k) { return !FINISHED[k.status] || k.waitingOnYou || k.piecesNeedYou; });
      var past = x.tasks.filter(function (k) { return live.indexOf(k) < 0; });
      setChildren(list, live.map(function (task) { return taskSummary(task, refresh); }));
      var BADGE = { done: ['ok', 'Done'], failed: ['bad', 'Failed'], cancelled: ['', 'Cancelled'], review: ['waiting', 'In review'] };
      earlier.replaceChildren(past.length ? h('section', { class: 'tcard', 'aria-labelledby': 'earlier' },
        h('div', { class: 'sec-head' }, h('h2', { id: 'earlier', class: 'label', text: 'Earlier tasks' }), h('span', { class: 'faint', text: String(past.length) })),
        h('div', { class: 'tscroll' }, h('table', { class: 'data' }, h('tbody', null, past.map(function (task) {
          var ok = task.stagesDetail.filter(function (s) { return s.status === 'done'; }).length;
          var b = shortBadge(task) || BADGE[task.status] || ['', task.status];
          var row =h('tr', { class: 'link', tabindex: '0' },
            h('td', { class: 'wrap' }, h('b', { style: 'font-weight:600', text: task.title || task.brief }), h('span', { class: 'sub', text: (task.requestedBy && task.requestedBy !== (state.me && state.me.name) ? task.requestedBy : 'You') + ' asked · ' + when(task.createdAt) })),
            h('td', null, h('span', { class: 'badge ' + b[0], text: b[1] })),
            h('td', { class: 'muted', text: task.stagesDetail.length ? ok + ' of ' + task.stagesDetail.length + ' stages' : '' }),
            h('td', { class: 'r muted', text: money(task.spentUSD) }),
            h('td', { class: 'r' }, h('span', { style: 'color:var(--go);font-size:13px', text: 'Open →' })));
          var open_ = function () { openTask(task.id); };
          row.onclick = open_; row.onkeydown = function (e) { if (e.key === 'Enter') open_(); };
          return row;
        })))) ) : '');
      drawn = keep;
      if (!x.tasks.length) setChildren(list, [h('div', { class: 'panel empty' }, h('div', { class: 'quote', text: 'No tasks yet.' }), h('p', { text: 'Give ' + t.name + ' a task. Its coordinator asks what it needs, proposes a plan for you to approve, then runs the members through it.' }))]);
      var moving = x.tasks.some(function (k) { return k.status === 'running' || k.status === 'planning'; });
      clearTimeout(timer);
      timer = setTimeout(refresh, moving ? 4000 : 20000);
    };
    var refresh = function () {
      clearTimeout(timer);
      if (!list.isConnected || state.tab !== 'team' || state.teamId !== id) return;
      api('GET', '/api/teams/' + encodeURIComponent(id) + '/page').then(function (y) { if (y.ok !== false && list.isConnected) draw(y); }, function () { timer = setTimeout(refresh, 10000); });
    };
    draw(x);
    var out = h('div', { 'aria-live': 'polite' });
    var briefCb = composeBox({
      label: 'Task for ' + t.name, out: out, sendText: 'Give it the task', files: true, anyFile: true,
      placeholder: 'What do you want back from ' + t.name + '?',
      onSend: function (text, files, give) {
        if (text.length < 10) { out.textContent = ''; out.appendChild(h('div', { class: 'msg err', text: 'Say a little more about the task.' })); input.focus(); return; }
        var restore = busy(give, 'Sending…');
        api('POST', '/api/teams/brief', { team: t.id, text: text, files: files }).then(function (r) {
          restore(); out.textContent = ''; out.appendChild(msg(r, 'The coordinator is planning. Its questions or plan appear above and in Slack.'));
          if (r.ok !== false) { briefCb.clear(); setTimeout(refresh, 800); }
        });
      },
    });
    var input = briefCb.input;
    var composer = t.canBrief ? card('teambrief', 'Give ' + t.name + ' a task', null, h('div', { class: 'stack', style: 'gap:10px' }, briefCb.el,
        h('span', { class: 'faint', text: 'The coordinator asks what it needs, then proposes a plan for you to approve. ' + money(t.budgetUSDPerTask) + ' cap.' }), out))
      : h('p', { class: 'faint', text: 'Only people who manage someone on this team can give it work.' });
    var toComposer = function () { composer.scrollIntoView({ behavior: 'smooth', block: 'center' }); setTimeout(function () { input.focus(); }, 300); };
    if (state.teamFocusBrief && t.canBrief) { state.teamFocusBrief = false; setTimeout(toComposer, 150); }
    var teamTab = TEAM_VIEWS[state.teamTab] ? state.teamTab : 'tasks';
    return [h('header', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          h('div', { class: 'row', style: 'gap:14px;flex-wrap:nowrap' }, fanSlot, h('h1', { class: 'page-title', text: t.name }), shortChip('/team', t.shortName)),
          t.purpose ? h('p', { class: 'page-sub', text: t.purpose }) : null),
        h('div', { class: 'page-actions' }, t.canBrief ? h('button', { class: 'btn go', onclick: teamTab === 'tasks' ? toComposer : function () { state.teamTab = null; render(); } }, icon('plus', 16), 'Give it a task') : null)),
      nowSlot,
      kpiSlot,
      (state.teamId !== t.id ? null : setChrome([['Teams', function () { go('teams'); }], [t.name]], [{ id: 'tasks', label: 'Tasks', icon: 'list', count: x.tasks.length }, { id: 'reach', label: 'How to reach', icon: 'arrow' }, { id: 'settings', label: 'Settings', icon: HAS_ICON('gear') ? 'gear' : null }],
        function () { return TEAM_VIEWS[state.teamTab] ? state.teamTab : 'tasks'; }, function (id) { state.teamTab = TEAM_VIEWS[id] ? id : null; try { history.pushState(null, '', '#' + hashFor()); } catch (e) {} render(); }, t.name), null),
      teamTab === 'reach' ? reachView('team', t.name, teamBriefers({ picked: !!t.audience, whoCanBrief: t.whoCanBrief }), t.shortName)
        : teamTab === 'settings' ? teamSettingsView(t)
        : h('div', { class: 'split quarters' },
          h('div', { class: 'wide stack', style: 'gap:16px' }, t.canBrief ? [composer, list, earlier] : [list, earlier, composer]),
          h('aside', { class: 'narrow stack', style: 'gap:16px' },
            teamKnows(t, refresh),
            card('teammembers', 'Members · ' + t.members.length, null, membersBox, true),
            card('teamsetup', 'Setup', h('span', { class: 'row', style: 'gap:12px;flex-wrap:nowrap' }, t.canChange ? h('button', { class: 'linkish', text: 'YAML', title: 'See it as a file, to copy to another server', onclick: function () { teamYamlDialog(t); } }) : null, h('button', { class: 'linkish', text: 'Settings', onclick: function () { state.teamTab = 'settings'; render(); } })), h('div', { class: 'stack', style: 'gap:6px;padding:12px 18px;font-size:13.5px' },
              h('span', null, h('span', { class: 'faint', text: 'Who can give it tasks: ' }), t.audience ? 'picked people, groups or roles' : t.whoCanBrief === 'org' ? 'everyone' : t.whoCanBrief === 'team' ? 'its managers’ teams' : 'its members’ managers'),
              h('span', null, h('span', { class: 'faint', text: 'Checks in with you: ' }), String(['askFirst', 'approvePlan', 'reviewBeforeChallenge', 'finalReview', 'approveRoomWork'].filter(function (k) { return t.checkpoints[k]; }).length) + ' of 5 points'),
              h('span', null, h('span', { class: 'faint', text: 'Budget: ' }), money(t.budgetUSDPerTask) + ' a task'),
              t.guidance ? h('span', { class: 'faint', text: 'Has guidance on how to work.' }) : null))))];
  });
}

