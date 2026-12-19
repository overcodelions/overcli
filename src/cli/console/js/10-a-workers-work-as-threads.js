// ---- a worker's work, as threads -----------------------------------------

/// One poller per worker page, shared by the bar above the tabs and the
/// conversation: fast while something is moving, slow otherwise, so an
/// approval given in Slack still shows up here.
var live = { workerId: null, data: null, subs: [], timer: null, seq: 0 };
function liveFor(workerId) {
  if (live.workerId !== workerId) {
    clearTimeout(live.timer);
    live = { workerId: workerId, data: null, subs: [], timer: null, seq: 0 };
  }
  return live;
}
function liveSubscribe(workerId, fn) {
  var l = liveFor(workerId);
  l.subs.push(fn);
  if (l.data) fn(l.data);
  livePoke(workerId, 0);
}
function livePoke(workerId, delay) {
  var l = liveFor(workerId);
  clearTimeout(l.timer);
  // A poll already on its way left before whatever this is about (a task
  // just started): its answer is out of date, and drawn it moved the page
  // back before the fresh one moved it on.
  l.seq = (l.seq || 0) + 1;
  l.timer = setTimeout(function () { liveFetch(workerId); }, delay || 0);
}
function liveFetch(workerId) {
  var l = liveFor(workerId);
  var seq = ++l.seq;
  api('GET', '/api/workers/' + encodeURIComponent(workerId) + '/threads?limit=' + (l.limit || 20)).then(function (x) {
    if (live !== l || seq !== l.seq) return;
    l.subs = l.subs.filter(function (s) { return s.alive ? s.alive() : true; });
    if (!l.subs.length || state.tab !== 'worker' || state.workerId !== workerId) return;
    if (x.ok === false) return;
    l.data = x;
    l.subs.forEach(function (s) { s(x); });
    var live_ = function (t) { return t.stage === 'deciding' || t.stage === 'running' || t.selfStage === 'deciding' || t.selfStage === 'running'; };
    var moving = x.threads.some(function (t) { return live_(t) || (t.followUps || []).some(live_); });
    l.timer = setTimeout(function () { liveFetch(workerId); }, moving ? 3000 : 20000);
  }, function () { if (live === l) l.timer = setTimeout(function () { liveFetch(workerId); }, 10000); });
}

function secs(ms) {
  var s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return s + ' s';
  var m = Math.round(s / 60);
  if (m < 90) return m + ' min';
  var hr = Math.round(m / 60);
  return hr < 48 ? hr + 'h' : Math.round(hr / 24) + ' days';
}
function clock(ms) { return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); }

/// On an ephemeral worker's conversation: that it will be removed, and about
/// when. The purge (src/main/org/ephemeralPurge.ts) takes finished work once
/// it has been quiet for 2 hours, checking every few minutes, so the time is
/// "around". While it is still running, the clock has not started.
var EPHEMERAL_IDLE_MS = 2 * 60 * 60 * 1000;
function ephemeralNote(t, w, running) {
  if (!w.ephemeral) return null;
  var gone = (t.lastAt || t.at) + EPHEMERAL_IDLE_MS;
  var when_ = running ? '2 hours after it ends' : gone <= Date.now() ? 'shortly' : 'around ' + (dayLabel(gone) === 'Today' ? clock(gone) : dayLabel(gone) + ' ' + clock(gone));
  return h('p', { class: 'wl-eph', title: 'It holds ' + w.ephemeral.tools.join(', ') + ', which may return customer data. Set on Setup → Data protection.' },
    h('strong', { text: 'Ephemeral. ' }), 'This conversation will be removed ' + when_ + '. Copy anything you need before then. What ' + w.name + ' did, without the content, stays in the decision log.');
}

/// A lifecycle, left to right: what's done, what's happening, what's next.
function segs(steps) {
  return h('ol', { class: 'segs', 'aria-label': 'Progress' }, steps.map(function (s) {
    var mark = s.state === 'done' ? '✓ ' : s.state === 'failed' ? '✕ ' : '';
    return h('li', { class: s.state }, h('span', { class: 'bar' }), h('span', { class: 'l', text: mark + s.label }),
      h('span', { class: 's', text: s.detail ? (s.at ? clock(s.at) + ' · ' : '') + s.detail : s.at ? clock(s.at) : s.state === 'now' ? 'now' : s.state === 'need' ? 'waiting on you' : '' }));
  }));
}

var STAGE_BADGE = {
  deciding: ['working', 'Deciding'], running: ['working', 'Running'], waiting: ['waiting', 'Needs your OK'], needsYou: ['waiting', 'Needs you'],
  done: ['ok', 'Done'], answered: ['ok', 'Answered'], nothing: ['', 'Nothing to do'], declined: ['', 'Skipped'], failed: ['bad', 'Failed'], stopped: ['bad', 'Stopped']
};

/// What set a thread off, as a label.
function threadSource(t) {
  var me = !!t.by && isMe(t.by);
  if (t.source === 'ask') return me ? 'You asked' : (t.by ? who(t.by) : 'Someone') + ' asked' + (t.via === 'slack' ? ' in Slack' : '');
  if (t.source === 'trigger') return 'A trigger fired';
  if (t.source === 'runNow') return t.by ? (me ? 'You' : who(t.by)) + ' pressed Run now' : 'Run now';
  if (t.source === 'schedule') return 'Scheduled check';
  if (t.source === 'colleague') return (t.by ? who(t.by) : 'A colleague') + ' passed this on';
  if (t.source === 'followUp') return t.followUp === 'ci' ? 'CI failed, so a fix started' : t.followUp === 'replies' ? 'Pull request replies after a push' : 'Ticket update after a push';
  return 'Run';
}

/// The worker's own words in a thread: its answer, or why it chose what it
/// chose. An answer is the point, so it shows; reasoning behind work that
/// has its own result folds away.
function threadReply(t, w) {
  if (!t.reply || !t.reply.text) return null;
  var body = h('div', { class: 't-say' }, avatar(w.id, w.name, 's'),
    h('div', { class: 'stack', style: 'gap:4px;min-width:0' }, linkFiles(md(t.reply.text), w.id, w.name),
      h('div', { class: 'row', style: 'gap:10px;align-items:center' },
        h('span', { class: 'faint', text: w.name + ' · ' + clock(t.reply.at) + (t.reply.tookMs ? ' · took ' + secs(t.reply.tookMs) : '') }),
        answerCopy(t.reply.text))));
  var open = t.stage === 'answered' || (t.source === 'ask' && t.stage !== 'done');
  return open ? body : h('details', { class: 't-why' }, h('summary', { text: t.stage === 'nothing' ? 'Why' : 'Why ' + w.name + ' chose this' }), body);
}

/// What it proposed, to decide right here.
function threadProposal(t, w, ctx) {
  var p = t.proposal;
  if (!p) return null;
  var waiting = p.items.filter(function (i) { return i.status === 'waiting'; });
  if (!waiting.length) return null;
  if (!ctx.youManage) return h('p', { class: 'muted', text: 'Waiting for ' + (w.manager ? who(w.manager) : 'its manager') + ' to say yes.' });
  var out = h('div', { 'aria-live': 'polite' });
  var boxes = waiting.map(function (it) {
    var box = h('input', { type: 'checkbox', checked: true, 'aria-label': it.title });
    return { it: it, box: box, row: h('label', { class: 't-item' }, waiting.length > 1 ? box : null,
      h('span', { class: 'stack', style: 'gap:2px;min-width:0' }, h('b', { text: it.title }), it.detail ? h('span', { class: 'faint', text: it.detail }) : null)) };
  });
  var yes = h('button', { class: 'btn go', text: waiting.length === 1 ? 'Run it' : 'Run the ticked' });
  var no = h('button', { class: 'btn', text: 'Not now' });
  var decide = function (approve, skip, button, label) {
    var restore = busy(button, label);
    no.disabled = yes.disabled = true;
    api('POST', '/api/proposals/' + encodeURIComponent(p.batchId), { approve: approve, skip: skip }).then(function (x) {
      restore();
      out.textContent = '';
      if (x.ok === false) { no.disabled = yes.disabled = false; out.appendChild(msg(x)); return; }
      refreshCounts();
      out.appendChild(msg(x, approve.length || approve === 'all' ? 'Starting it now…' : 'Skipped.'));
      livePoke(w.id, 300);
    }, function () { restore(); no.disabled = yes.disabled = false; });
  };
  yes.onclick = function () {
    var picked = boxes.filter(function (b) { return b.box.checked; }).map(function (b) { return b.it.candidateId; });
    var left = boxes.filter(function (b) { return !b.box.checked; }).map(function (b) { return b.it.candidateId; });
    if (!picked.length) { decide([], left, yes, 'Skipping…'); return; }
    decide(left.length ? picked : 'all', left, yes, 'Starting…');
  };
  no.onclick = function () { decide([], waiting.map(function (i) { return i.candidateId; }), no, 'Skipping…'); };
  return h('div', { class: 't-ok' },
    h('div', { class: 'stack', style: 'gap:8px' }, boxes.map(function (b) { return b.row; })),
    h('p', { class: 'faint', text: w.trust === 'probation' ? w.name + ' asks before work, so nothing starts until you say.' : t.source === 'trigger' ? 'A trigger set this off with details from outside your org, so it waits for your OK. To let this trigger’s work start on its own, turn that on in its settings under Triggers.' : 'This needs your OK before it starts.' }),
    h('div', { class: 'row' }, yes, no), out);
}

/// The thread's lifecycle with its one running run's stages in place of
/// "Running · step 1 of 2": one rail, not two.
function mergedRail(t) {
  var r = t.runs.length === 1 && (t.runs[0].state === 'working' || t.runs[0].state === 'paused' || t.runs[0].state === 'done') ? t.runs[0] : null;
  if (!r || !r.steps || r.steps.length < 2) return t.progress;
  // A finished run shows its steps too, each with how long it took, in
  // place of "Ran in 43 min": what it did is the point of looking.
  var done = r.state === 'done';
  return [].concat.apply([], t.progress.map(function (p) {
    if (done ? !/^Ran in /.test(p.label) : p.state !== 'now') return [p];
    return r.steps.map(function (s) {
      return { id: s.id, label: s.label, state: s.state, detail: s.state === 'done' && s.tookMs ? secs(s.tookMs) : s.state === 'now' ? 'now · ' + secs(Date.now() - r.startedAt) : '' };
    });
  }));
}

/// Keeps an element saying how long since \x60from\x60, every second, while
/// it's on the page.
function ticking(el, from, suffix) {
  var put = function () { el.textContent = secs(Date.now() - from) + (suffix || ''); };
  put();
  var id = setInterval(function () { if (!el.isConnected) clearInterval(id); else put(); }, 1000);
  return el;
}

/// A thread opened in full: its steps as one timeline, top to bottom, with
/// what belongs to each inside it (the worker's plan under its decision,
/// the buttons under the OK it waits for, the live activity under the step
/// running, a failure's reason under the step that failed), and how far
/// along it is above. The rail in one place, not a bar and a feed apart.
function threadTimeline(t, w, ctx) {
  var steps = mergedRail(t);
  // A run that failed or was stopped: its own steps, to the one it stopped
  // on, in place of "Ran in 22 min"; the answer it never gave isn't a failure.
  var broke = t.runs.length === 1 && (t.runs[0].state === 'failed' || t.runs[0].state === 'stopped') ? t.runs[0] : null;
  if (broke && broke.steps && broke.steps.length) {
    var lastRun = -1;
    steps.forEach(function (s, i) { if (s.state === 'failed' && i < steps.length - 1) lastRun = i; });
    if (lastRun >= 0) steps = steps.slice(0, lastRun).concat(broke.steps.map(function (s) {
      return { label: s.label, state: s.state === 'next' ? 'skipped' : s.state, detail: s.state === 'done' && s.tookMs ? secs(s.tookMs) : '' };
    }), steps.slice(lastRun + 1));
  }
  steps = steps.map(function (s, i) { return i === steps.length - 1 && s.state === 'failed' ? { label: s.label, state: 'skipped', detail: '' } : s; });
  var live = t.runs.filter(function (r) { return r.state === 'working' || r.state === 'paused'; })[0];
  var asking = t.runs.filter(function (r) { return r.state === 'question' || r.state === 'approval'; })[0];
  var cur = steps.findIndex(function (s) { return s.state === 'now' || s.state === 'need'; });
  var failedAt = steps.findIndex(function (s) { return s.state === 'failed'; });
  var ended = t.stage === 'done' || t.stage === 'answered' || t.stage === 'declined' || t.stage === 'nothing';
  // Not reached, after a failure, isn't done.
  var doneN = steps.filter(function (s) { return s.state === 'done' || (s.state === 'skipped' && failedAt < 0); }).length;
  // How far along: done steps whole, the one in hand a sliver, nothing invented.
  var bar = h('div', { class: 'vp-bar', role: 'img', 'aria-label': doneN + ' of ' + steps.length + ' steps done' },
    h('span', { style: 'width:' + (100 * doneN / steps.length) + '%;background:var(--ok)' }),
    cur >= 0 ? h('span', { style: 'width:' + (40 / steps.length) + '%;background:' + (steps[cur].state === 'need' ? 'var(--need)' : 'var(--go)') }) : null,
    failedAt >= 0 ? h('span', { style: 'width:' + (100 / steps.length) + '%;background:var(--bad)' }) : null);
  var lastAt = Math.max.apply(null, [t.at].concat(t.runs.map(function (r) { return r.endedAt || 0; }), t.reply ? [t.reply.at] : []));
  var line = h('div', { class: 'vp-line' },
    cur >= 0 ? h('span', null, h('b', { text: 'Step ' + (cur + 1) + ' of ' + steps.length }), ' · ' + steps[cur].label)
      : failedAt >= 0 ? h('span', null, h('b', { text: 'Stopped at step ' + (failedAt + 1) + ' of ' + steps.length }), ' · ' + steps[failedAt].label)
        : h('span', null, h('b', { text: ended ? 'Finished' : steps.length + ' steps' })),
    cur >= 0 ? ticking(h('span'), t.at, ' so far') : h('span', { text: ended && lastAt > t.at ? 'took ' + secs(lastAt - t.at) : '' }));
  var rows = steps.map(function (s, i) {
    var inside = [];
    if (i === 0 && t.reply) inside.push(threadReply(t, w));
    if (i === 0 && t.stage === 'deciding') inside.push(thinking(t.source === 'ask' ? w.name + ' is working out how to answer' : w.name + ' is reading its job, its journal and what changed'));
    if (s.state === 'need') {
      inside.push(threadProposal(t, w, ctx));
      if (asking) {
        var it = (ctx.waiting || []).filter(function (x) { return x.runId === asking.runId; })[0];
        inside.push(it ? waitingCard(it) : h('p', { class: 'muted', style: 'margin:0', text: 'Waiting on ' + (w.manager ? who(w.manager) : 'its manager') + '.' }));
      }
    }
    if (s.state === 'now' && i > 0 && live) inside.push(liveRunView(live.runId, 'step'));
    // A step that's done: what it wrote and what it did, a click away.
    var stepRun = live || t.runs.filter(function (r) { return r.runId; })[0];
    if ((s.state === 'done' || s.state === 'failed') && s.id && stepRun && stepRun.runId) inside.push(stepDetail(stepRun.runId, s.id));
    if (i === failedAt) {
      var why = t.error || (broke && (broke.error || (broke.state === 'stopped' ? 'It was stopped before it finished.' : '')));
      if (why) inside.push(h('div', { class: 'msg err', text: why }));
      // The run's own record says which step failed and why; show it, so
      // "Failed" never stands alone.
      if (broke && broke.runId) inside.push(failedStepWhy(broke.runId, why));
      if (broke && broke.runId) inside.push(runFiles(broke.runId, w.name + ' · ' + broke.title));
    }
    var cls = s.state + (i === steps.length - 1 && s.state === 'next' ? ' last' : '');
    var tag = s.state === 'now' ? (i === 0 ? 'Working it out' : 'Running') : s.state === 'need' ? 'Needs you' : s.state === 'failed' ? (broke && broke.state === 'stopped' ? 'Stopped' : 'Failed') : s.state === 'skipped' && failedAt < 0 ? 'Skipped' : '';
    var sub = s.state === 'next' ? (i === steps.length - 1 ? 'Arrives here when it’s done' + (t.via === 'slack' ? ', and in Slack' : '') : 'Up next')
      : s.state === 'skipped' && failedAt >= 0 ? (i === steps.length - 1 ? 'Not produced' : 'Not reached') : '';
    var time = s.state === 'now' && i > 0 && live ? ticking(h('span'), live.startedAt) : s.state === 'done' ? (s.detail && !/^now/.test(s.detail) ? s.detail : s.at ? clock(s.at) : '') : '';
    return h('li', { class: 'vstep ' + cls },
      h('div', { class: 'vs-rail' }, h('span', { class: 'vs-dot', 'aria-hidden': 'true' }, s.state === 'done' ? icon('check', 12) : s.state === 'failed' ? '×' : null), h('span', { class: 'vs-link' })),
      h('div', { class: 'vs-body' }, h('div', { class: 'vs-name' }, h('b', { text: s.label }), tag ? h('span', { class: 'vs-tag', text: tag }) : null, sub ? h('span', { class: 'vs-sub', text: sub }) : null), inside),
      h('span', { class: 'vs-time' }, time));
  });
  // What it changed, under the steps: there before it pushes, so a
  // Continue is made with the diff in view.
  var coded = live || t.runs.filter(function (r) { return r.runId; })[0];
  return h('div', { class: 'stack', style: 'gap:0' }, h('div', { class: 'vprog' }, line, bar), h('ol', { class: 'vsteps', 'aria-label': 'Steps' }, rows),
    coded && coded.runId ? runChangesBox(coded.runId) : null);
}

/// One finished step, folded: open it to read what it wrote and the
/// tools it used, from /steps (asked once per run, then kept).
var runStepsCache = {};

/// The step a run failed at and its error, from /steps, under the failed
/// row of a thread. Nothing when the run's record has no error, or it's
/// the same words the thread already shows.
function failedStepWhy(runId, shown) {
  var box = h('div');
  var hit = runStepsCache[runId];
  if (!hit || Date.now() - hit.at > 60000) hit = runStepsCache[runId] = { at: Date.now(), p: api('GET', '/api/runs/' + encodeURIComponent(runId) + '/steps') };
  hit.p.then(function (x) {
    if (!x || x.ok === false) return;
    var bad = (x.steps || []).filter(function (s) { return s.error; }).pop();
    if (!bad || bad.error === shown) return;
    append(box, [h('div', { class: 'msg err' }, h('b', { text: bad.id.replace(/[-_]+/g, ' ') + ': ' }), bad.error)]);
  });
  return box;
}
function stepDetail(runId, stepId) {
  var body = h('div', { class: 'stack', style: 'gap:10px;margin-top:6px', hidden: true });
  var toggle = h('button', { class: 'linkish', style: 'font-size:12.5px;color:var(--go)', text: 'What it did', 'aria-expanded': 'false' });
  var loaded = false;
  toggle.onclick = function () {
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
    toggle.textContent = body.hidden ? 'What it did' : 'Hide';
    if (loaded || body.hidden) return;
    loaded = true;
    fill(body, [thinking('Loading…')]);
    var hit = runStepsCache[runId];
    if (!hit || Date.now() - hit.at > 60000) hit = runStepsCache[runId] = { at: Date.now(), p: api('GET', '/api/runs/' + encodeURIComponent(runId) + '/steps') };
    hit.p.then(function (x) {
      var st = x && x.ok !== false ? (x.steps || []).filter(function (y) { return y.id === stepId; })[0] : null;
      if (!st) { fill(body, [h('p', { class: 'faint', text: x && x.ok === false ? x.error : 'Nothing recorded for this step.' })]); return; }
      var facts = [st.startedAt && st.endedAt ? 'took ' + secs(st.endedAt - st.startedAt) : '', st.costUSD ? money(st.costUSD) : '', st.activity.length ? plural(st.activity.length, 'action', 'actions') : ''].filter(Boolean).join(' · ');
      fill(body, [
        facts ? h('span', { class: 'faint', text: facts }) : null,
        st.error ? h('div', { class: 'msg err', text: st.error }) : null,
        st.body ? h('div', { class: 'stack', style: 'gap:4px' }, h('div', { class: 't-answer-head' }, h('span', { class: 't-kind', text: 'What it wrote' + (st.output ? ' · ' + st.output : '') }), answerCopy(st.body)),
          /^diff --git|^--- a\//m.test(st.body) ? diffView(st.body) : h('div', { class: 'wc-out', style: 'margin-top:0' }, md(st.body))) : null,
        // In words, runs of the same kind as one line; the page scrolls, not a box in it.
        st.activity.length ? h('div', { class: 'stack', style: 'gap:4px' }, h('div', { class: 't-answer-head' }, h('span', { class: 't-kind', text: 'What it did' }), answerCopy(activityText(groupActivity(st.activity)))),
          h('ol', { class: 'watch-list' }, groupActivity(st.activity).map(function (g) {
            var item = h('li', { class: 'watch-item ' + g.cls }, h('span', { class: 'faint watch-at', text: clock(g.at) }),
              h('span', { class: 'stack', style: 'gap:4px;min-width:0' }, h('span', { class: g.cls === 'said' ? 'watch-said' : '', text: g.text }),
                !g.cls && (g.raw.length > 1 || g.raw[0] !== g.text) ? h('details', { class: 'watch-cmds' }, h('summary', null, g.raw.length > 1 ? plural(g.raw.length, 'line', 'lines') : 'exact'), h('pre', { class: 'watch-raw', text: g.raw.join('\n') })) : null));
            return item;
          }))) : null,
        !st.body && !st.activity.length && !st.error ? h('p', { class: 'faint', text: 'Nothing recorded for this step.' }) : null,
      ]);
    });
  };
  return h('div', null, toggle, body);
}

/// A step's activity as plain text, the way it reads on the page: one line
/// per group with its time, and the exact lines under it when they differ.
function activityText(groups) {
  return groups.map(function (g) {
    var exact = g.raw.length > 1 || g.raw[0] !== g.text ? g.raw.map(function (l) { return '    ' + l; }).join('\n') : '';
    return clock(g.at) + '  ' + g.text + (exact ? '\n' + exact : '');
  }).join('\n');
}

/// What a run has changed so far, repo by repo, its diff a click away.
/// Asked again at most every 15 s: the timeline redraws as the run moves.
var runChangesCache = {};
function runChangesBox(runId) {
  var box = h('div', { class: 'run-changes' });
  var draw = function (x) {
    if (!x || x.ok === false || !x.repos || !x.repos.length) return;
    var full = h('div', { class: 'stack', style: 'gap:10px' });
    var show = h('button', { class: 'linkish', style: 'font-size:13px;color:var(--go)', text: 'Show the diff' });
    show.onclick = function () {
      if (full.childNodes.length) { full.textContent = ''; show.textContent = 'Show the diff'; return; }
      var restore = busy(show, 'Loading…');
      api('GET', '/api/runs/' + encodeURIComponent(runId) + '/changes?diff=1').then(function (y) {
        restore();
        if (!y || y.ok === false) { full.appendChild(msg(y)); return; }
        show.textContent = 'Hide the diff';
        fill(full, y.repos.map(function (r) { return h('div', { class: 'stack', style: 'gap:4px' }, h('b', { text: r.name }), diffView(r.diff || '')); }));
      });
    };
    append(box, [
      h('div', { class: 'spread', style: 'align-items:center' }, h('span', { class: 't-kind', text: 'Changes so far' }), show),
      x.repos.map(function (r) {
        return h('div', { class: 'stack', style: 'gap:4px' },
          h('div', { class: 'row', style: 'gap:8px' }, h('b', { text: r.name }), r.branch ? h('code', { class: 'tag', text: r.branch }) : null,
            h('span', { class: 'faint' }, plural(r.files.length, 'file', 'files') + ' · ', h('span', { style: 'color:var(--ok)', text: '+' + r.insertions }), ' ', h('span', { style: 'color:var(--bad)', text: '−' + r.deletions }))),
          r.files.slice(0, 25).map(function (f) {
            return h('div', { class: 'cf' }, h('span', { class: 'faint', style: 'min-width:64px', text: '+' + f.additions + ' −' + f.deletions }), h('code', { title: f.path, text: f.path }));
          }),
          r.files.length > 25 ? h('span', { class: 'faint', text: 'and ' + plural(r.files.length - 25, 'more file', 'more files') }) : null);
      }),
      full]);
  };
  // One request, shared by every box drawn while it's out: the timeline
  // redraws as the run moves, and a reply drawn into a box already
  // replaced never showed.
  var hit = runChangesCache[runId];
  if (!hit || Date.now() - hit.at > 15000) {
    hit = runChangesCache[runId] = { at: Date.now(), p: api('GET', '/api/runs/' + encodeURIComponent(runId) + '/changes') };
  }
  hit.p.then(draw);
  return box;
}

/// A unified diff, its added, removed and header lines told apart.
function diffView(text) {
  var pre = h('pre', { class: 'diff' });
  text.split('\n').slice(0, 6000).forEach(function (l) {
    var cls = /^(\+\+\+|---|diff |index |new file|deleted file)/.test(l) ? 'dh' : l[0] === '+' ? 'da' : l[0] === '-' ? 'dd' : /^@@/.test(l) ? 'dc' : null;
    pre.appendChild(h('span', { class: cls, text: l + '\n' }));
  });
  return pre;
}

/// Stop a run that's going, after a yes: what it wrote stays.
function stopRunButton(runId, w) {
  var b = h('button', { class: 'btn small quiet', text: 'Stop' });
  b.onclick = function () {
    if (!window.confirm('Stop ' + w.name + '’s run? What it has written so far stays; nothing it was about to do happens.')) return;
    var restore = busy(b, 'Stopping…');
    api('POST', '/api/runs/' + encodeURIComponent(runId) + '/stop', {}).then(function (x) {
      restore();
      if (x.ok === false) { alert(x.error); return; }
      livePoke(w.id, 0);
    });
  };
  return b;
}

/// One run inside a thread: where it is, or what it found.
function threadRun(r, t, w, ctx) {
  // Named, so its row in the list can scroll to it.
  var head = h('div', { class: 't-top', id: 'wl-run-' + r.runId }, h('b', { text: r.title }),
    h('span', { class: 'faint', text: (r.endedAt ? 'took ' + secs(r.endedAt - r.startedAt) : r.state === 'working' ? secs(Date.now() - r.startedAt) + ' in' : 'started ' + ago(r.startedAt)) + (r.costUSD ? ' · ' + money(r.costUSD) : '') }));
  // Opened on the right with its stages on the rail: the rail and "What
  // it's doing" say it all.
  if ((r.state === 'working' || r.state === 'paused') && ctx.merge && t.runs.length === 1 && r.steps && r.steps.length > 1) return null;
  if (r.state === 'working' || r.state === 'paused') {
    if (ctx.youManage) head.appendChild(stopRunButton(r.runId, w));
    head.appendChild(h('button', { class: 'btn small', text: 'Watch', onclick: function () { watchRun(r.runId, w.name + ' · ' + r.title); } }));
    return h('div', { class: 't-run' }, head, segs(r.steps.map(function (s) { return { label: s.label, state: s.state, detail: s.tookMs && s.state === 'done' ? secs(s.tookMs) : '' }; })));
  }
  if (r.state === 'question' || r.state === 'approval') {
    var it = (ctx.waiting || []).filter(function (x) { return x.runId === r.runId; })[0];
    return h('div', { class: 't-run' }, head, it ? waitingCard(it) : h('p', { class: 'muted', text: 'Waiting on ' + (w.manager ? who(w.manager) : 'its manager') + '.' }));
  }
  if (r.state === 'interrupted') {
    var carry = h('button', { class: 'btn go small', text: 'Carry on now' });
    carry.onclick = function () {
      var restore = busy(carry, 'Starting…');
      api('POST', '/api/runs/' + encodeURIComponent(r.runId) + '/resume', {}).then(function (x) { restore(); if (x.ok === false) carry.after(msg(x)); else livePoke(w.id, 300); });
    };
    return h('div', { class: 't-run' }, head,
      h('p', { class: 'muted', text: 'Stopped at step ' + r.step.index + ' of ' + r.step.total + ' (' + r.step.name.toLowerCase() + ') when the server restarted. Nothing was lost.' }),
      ctx.youManage ? h('div', null, carry) : null);
  }
  var slot = h('div');
  var isMd = r.result && /\.(md|markdown|txt)$/i.test(r.result.name);
  var ok = r.state === 'done';
  // Opened in full, the report it wrote is the answer: shown in place, what
  // landing its branches came to a quiet line under it. The lander's own
  // note, when that's all there is, is a sentence, not a report.
  var reportIsAnswer = ok && ctx.merge && r.result && isMd && r.result.name !== 'pull-requests.md';
  // Copy takes the whole report the summary was drawn from, so what's
  // pasted elsewhere is the answer in full, not its first lines.
  var fullAnswer = r.result && isMd ? r.result.body : r.summary;
  return h('div', { class: 't-run' },
    t.runs.length > 1 ? head : null,
    refusedCard(r, w, ctx),
    ok ? h('div', { class: 't-answer' }, h('div', { class: 't-answer-head' }, h('span', { class: 't-kind', text: 'What it found' }), answerCopy(fullAnswer)),
        reportIsAnswer ? h('div', { class: 'wc-out t-answer-report' }, md(r.result.body))
          : r.summary ? h('p', { style: 'margin:0', text: r.summary }) : h('p', { class: 'muted', style: 'margin:0', text: r.result ? 'It wrote ' + r.result.name + '.' : 'It finished without writing a file.' }),
        reportIsAnswer ? h('span', { class: 'faint', style: 'font-size:12.5px', text: r.result.name + (r.landed && !(r.pullRequests && r.pullRequests.length) ? ' · ' + r.landed.replace(/\.$/, '') : '') }) : null)
      : h('div', { class: 'msg err', text: r.state === 'stopped' ? 'It was stopped before it finished.' : 'It failed' + (r.error ? ': ' + r.error : '.') }),
    ok && r.pullRequests && r.pullRequests.length ? pullRequestCard(r.pullRequests) : null,
    r.runId && r.state !== 'stopped' ? runFiles(r.runId, w.name + ' · ' + r.title) : null,
    h('div', { class: 't-top' },
      r.result && !reportIsAnswer ? h('details', { class: 't-report' }, h('summary', null, 'Read the full report · ', h('code', { text: r.result.name })),
        h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:6px' }, answerCopy(r.result.body)),
        h('div', { class: 'wc-out' }, isMd ? md(r.result.body) : h('pre', { text: r.result.body }))) : h('span'),
      ok && r.entryId ? h('div', { class: 'row', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Was this useful?' }), rateButtons({ entryId: r.entryId, workerName: w.name, rating: r.rating }, slot)) : null),
    slot);
}

/// The tools a run was refused, each with its fix a click away: one it
/// doesn't have, given (or asked of an admin, as "+ Give it a tool" does);
/// one it has but couldn't use in a run nobody approved, "use its tools on
/// its own". Told only in the worker's prose, the fix read as "ask an admin
/// to edit the flow", and its manager went round in circles.
function refusedCard(r, w, ctx) {
  var servers = r.refused || [];
  if (!servers.length) return null;
  var have = (w.tools || []).map(function (t) { return t.name; });
  var out = h('div', { 'aria-live': 'polite', style: 'font-size:13px' });
  var rows = servers.map(function (s) {
    var has = have.indexOf(s) >= 0;
    var fix = null;
    if (ctx.youManage && !has) {
      fix = h('button', { class: 'btn small go', text: 'Give it ' + s });
      fix.onclick = function () {
        var restore = busy(fix, 'Working…');
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/tools/request', { tool: s, why: 'Refused in “' + r.title + '”' }).then(function (x) {
          restore(); out.textContent = '';
          if (x.ok === false) { out.appendChild(msg(x)); return; }
          fix.disabled = true;
          out.appendChild(msg(x, x.given ? w.name + ' has ' + s + ' now. Ask it again and it will use it.' : 'Asked the admins for ' + s + '. You’ll hear in Slack when one decides.'));
          if (x.given) w.tools = (w.tools || []).concat([{ name: s, ok: true }]);
        });
      };
    } else if (ctx.youManage && has && !w.roleToolsAlways) {
      fix = h('button', { class: 'btn small go', text: 'Let it use its tools on its own' });
      fix.onclick = function () {
        var restore = busy(fix, 'Saving…');
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { roleToolsAlways: true } }).then(function (x) {
          restore(); out.textContent = '';
          if (x.ok === false) { out.appendChild(msg(x)); return; }
          fix.disabled = true; w.roleToolsAlways = true;
          out.appendChild(msg(x, 'Done. Its runs use its tools without asking you first. Ask it again.'));
        });
      };
    }
    return h('div', { class: 'row', style: 'gap:10px;align-items:center;justify-content:space-between' },
      h('span', { text: has
        ? w.name + ' has ' + s + ', but this run wasn’t allowed to use it without your OK.'
        : w.name + ' doesn’t have ' + s + ', so its calls were refused. No flow change is needed: give it the tool.' }),
      fix);
  });
  return h('div', { class: 'msg warn stack', style: 'gap:8px' },
    h('b', { text: 'Refused: ' + servers.join(', ') }),
    rows,
    ctx.youManage ? null : h('span', { class: 'faint', text: 'Its manager, ' + (w.manager ? who(w.manager) : 'or an admin') + ', can fix this.' }),
    out);
}

/// A Copy button for a run's answer, a step's output or what a step did,
/// as plain text or the markdown it was written in. Nothing to copy, no
/// button.
function answerCopy(text) {
  if (!text) return null;
  var b = h('button', { class: 'btn small', text: 'Copy' });
  b.onclick = function () { copyText(noOutputTags(text), b, 'Copy'); };
  return b;
}

/// The pull requests a run's landing opened or updated, each a link out,
/// with where it stands: opened, a draft, updated, already open, or only a
/// link for you to open it.
var PR_STATE = { open: ['ok', 'Opened'], draft: ['plain', 'Draft'], updated: ['working', 'Updated'], existing: ['plain', 'Already open'], unopened: ['waiting', 'Not opened yet'], linked: ['', 'Open ↗'] };
/// Every pull request a thread came to, its replies' runs too, once each
/// (the last word on one wins: a later run that updated it says Updated).
/// The ones it was about come first, so work that pushed nothing (a reply,
/// a conflict looked at) still links its pull request.
function prsOf(t) {
  var byUrl = {}, order = [];
  [t].concat(t.followUps || []).forEach(function (x) {
    (x.pullRequests || []).forEach(function (p) { if (!byUrl[p.url]) { order.push(p.url); byUrl[p.url] = p; } });
    (x.runs || []).forEach(function (r) {
      (r.pullRequests || []).forEach(function (p) { if (!byUrl[p.url]) order.push(p.url); byUrl[p.url] = p; });
    });
  });
  return order.map(function (u) { return byUrl[u]; });
}
function prLabel(p) {
  var num = /\/(?:pull-requests|pull)\/(\d+)/.exec(p.url);
  return p.repo + (num ? ' #' + num[1] : '');
}
/// The thread's pull requests as pills at the top of the open thread, so
/// they're seen before the reasoning; the full card stays under the answer.
function prPills(t, scope) {
  var prs = prsOf(t);
  if (!prs.length) return null;
  var shown = prs.length > 3 ? prs.slice(0, 2) : prs;
  return h('div', { class: 'wl-pr-pills', role: 'group', 'aria-label': plural(prs.length, 'pull request', 'pull requests') },
    shown.map(function (p) {
      var st = PR_STATE[p.state] || ['plain', p.state];
      return h('a', { class: 'wl-pr-pill ' + st[0], href: p.url, target: '_blank', rel: 'noopener', title: st[1] + ' · ' + (p.branch || '') },
        icon('branch', 13), h('span', { text: prLabel(p) }), h('span', { class: 'wl-pr-st', text: st[1] }));
    }),
    prs.length > shown.length ? h('button', { class: 'wl-pr-pill plain', type: 'button', text: '+' + (prs.length - shown.length) + ' more', onclick: function () {
      var card = scope.querySelector('.t-prs');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } }) : null);
}
function pullRequestCard(prs) {
  return h('div', { class: 't-prs' }, h('span', { class: 't-kind', text: prs.length === 1 ? 'Pull request' : prs.length + ' pull requests' }),
    prs.map(function (p) {
      var st = PR_STATE[p.state] || ['plain', p.state];
      return h('a', { class: 't-pr', href: p.url, target: '_blank', rel: 'noopener' },
        icon('branch', 15),
        h('span', { class: 't-pr-name' }, h('b', { text: prLabel(p) }), p.branch ? h('code', { text: p.branch }) : null),
        h('span', { class: 'badge ' + st[0], text: st[1] }),
        h('span', { class: 't-pr-go', text: p.state === 'unopened' ? 'Open one ↗' : 'Open ↗' }));
    }));
}

/// What a thread (or one reply in it) came to: where it stands, its
/// lifecycle, the worker's words, what it proposed and its runs.
function threadBody(t, w, ctx, isReply) {
  var asked = t.source === 'ask' || t.source === 'trigger' || t.source === 'colleague' || t.source === 'followUp';
  var ended = t.stage === 'done' || t.stage === 'answered';
  var hasWork = (t.proposal && t.proposal.items.length) || t.runs.length;
  // Opened in full: one timeline holds the steps and what belongs to each;
  // what finished runs found follows it.
  if (ctx.merge && t.progress && t.progress.length > 1 && (!isReply || hasWork)) {
    // A broken run's reason and files are in its step already.
    var found = t.runs.filter(function (r) { return r.state === 'done' || r.state === 'interrupted' || ((r.state === 'failed' || r.state === 'stopped') && t.runs.length > 1); }).map(function (r) { return threadRun(r, t, w, ctx); });
    var note = t.stage === 'nothing' && t.note && t.note !== t.headline ? h('p', { class: 'muted', text: t.note }) : null;
    // Once it has an answer and nothing is still moving, the answer leads
    // and how it got there follows; while it works, the steps lead.
    var settled = t.runs.some(function (r) { return r.state === 'done'; }) && !t.runs.some(function (r) { return r.state === 'working' || r.state === 'paused' || r.state === 'question' || r.state === 'approval'; });
    // The path in brief is at the thread's top; this is every step, with
    // what each did, folded for whoever wants it.
    if (settled) return [found, note, h('details', { class: 't-how' }, h('summary', { class: 't-kind', style: 'cursor:pointer', text: 'Every step, in detail' }), threadTimeline(t, w, ctx))];
    return [threadTimeline(t, w, ctx), found, note];
  }
  return [
    asked && !ended && t.stage !== 'deciding' && !(isReply && t.stage === 'nothing') && !(ctx.merge && mergedRail(t) !== t.progress) ? h('p', { class: 't-head', text: t.headline }) : null,
    t.progress && t.progress.length > 1 && (!isReply || hasWork) ? segs(ctx.merge ? mergedRail(t) : t.progress) : null,
    t.stage === 'deciding' ? h('div', { class: 'stack', style: 'gap:4px' },
      thinking(t.source === 'ask' ? w.name + ' is working out how to answer (' + secs(Date.now() - t.at) + ' so far)' : w.name + ' is reading its job, its journal and what changed (' + secs(Date.now() - t.at) + ' so far)'),
      h('span', { class: 'faint', text: 'Usually under a minute. You can leave this page; it carries on.' })) : null,
    t.stage === 'failed' && t.error ? h('div', { class: 'msg err', text: t.error }) : null,
    threadReply(t, w),
    threadProposal(t, w, ctx),
    t.runs.map(function (r) { return threadRun(r, t, w, ctx); }),
    t.stage === 'nothing' && t.note && t.note !== t.headline ? h('p', { class: 'muted', text: t.note }) : null
  ];
}

/// Replies being typed, by thread, so a refresh doesn't eat them.
var drafts = {};

/// Reply in the thread: the worker's one-tap answers, and a box for your own.
/// While the worker is still answering, a reply waits behind that answer
/// (the worker takes its asks in order), as it does on the desktop.
function threadComposer(t, w, last, ctx) {
  if (!w.enabled) return null;
  var deciding = last.stage === 'deciding';
  var out = h('div', { 'aria-live': 'polite' });
  var send = function (text, button, files) {
    text = (text || '').trim();
    if (!text && !(files && files.length)) return;
    var restore = busy(button, 'Sending…');
    var body = { worker: w.id, message: text, replyTo: t.id };
    if (files && files.length) body.files = files;
    api('POST', '/api/ask', body).then(function (r) {
      restore();
      if (r.ok === false) { out.textContent = ''; out.appendChild(msg(r)); return; }
      delete drafts[t.id];
      cb.clear(); form.hidden = true; open.hidden = false;
      out.textContent = ''; out.appendChild(msg(r, deciding ? 'Queued: ' + w.name + ' takes it once this answer is in.' : 'Sent.'));
      livePoke(w.id, 150);
    }, function () { restore(); });
  };
  var cb = composeBox({
    label: 'Reply in this thread', files: true, out: out, value: drafts[t.id] || '',
    placeholder: deciding ? 'Add to it — ' + w.name + ' takes this once it has answered…' : 'Reply to ' + w.name + '…',
    onInput: function (v) { if (v) drafts[t.id] = v; else delete drafts[t.id]; },
    onSend: function (text, files, button) { send(text, button, files); },
  });
  var form = h('div', { class: 't-compose', hidden: !drafts[t.id] }, cb.el);
  var open = h('button', { class: 'linkish', style: 'color:var(--go);font-size:13.5px', text: 'Reply', onclick: function () { form.hidden = false; open.hidden = true; cb.input.focus(); } });
  if (drafts[t.id]) open.hidden = true;
  // One-tap answers about what to start go stale once it has started.
  var acted = (t.runs || []).some(function (r) { return r.startedAt && last.at && r.startedAt >= last.at; });
  var choices = (deciding || acted ? [] : last.choices || []).map(function (c) {
    var b = h('button', { class: 'chip', style: 'min-height:34px;font-size:13px', text: c });
    b.onclick = function () { send(c, b); };
    return b;
  });
  if (ctx && ctx.merge && !ctx.reply) return choices.length ? h('div', { class: 't-replybar' }, h('div', { class: 'row', style: 'gap:8px' }, choices), out) : null;
  return h('div', { class: 't-replybar' },
    h('div', { class: 'row', style: 'gap:8px' }, choices, open), form, out);
}

/// A message no person typed: what a trigger, a schedule or the server
/// itself sent (a ticket's fenced data, "Finishing up now that…").
function byMachine(x) {
  return x.source === 'trigger' || x.source === 'schedule' || x.source === 'runNow' || x.via === 'trigger' || /<untrusted-data>/.test(x.prompt || '');
}
/// The ticket a trigger brought, from its fenced data: key, title and
/// description, or null when it carries no ticket.
function fencedTicket(prompt) {
  var p = String(prompt || '');
  var m = /<untrusted-data>\s*Title:\s*(?:([A-Z][A-Z0-9]+-\d+):\s*)?([^\n]+)/.exec(p);
  if (!m) return null;
  var d = /"description":\s*"((?:[^"\\]|\\.)*)"/.exec(p.slice(m.index));
  var description = '';
  if (d) { try { description = JSON.parse('"' + d[1] + '"'); } catch (e) { description = d[1]; } }
  return { key: m[1] || '', title: m[2].trim(), description: description.trim() };
}
/// What set a trigger's thread off, as the conversation's first message:
/// the ticket, not the flow's instructions around it.
function triggerAsk(x) {
  var tk = fencedTicket(x.prompt);
  var tp = triggerParts(x.prompt);
  var said = tk ? tk.description : stripPreface(x.prompt || '').replace(/\s+/g, ' ').trim();
  if (said.length > 600) said = said.slice(0, 599).trim() + '…';
  return h('div', { class: 'wl-chat-req' },
    h('span', { class: 'k', text: 'What set it off' + (tp && tp.trigger ? ' · ' + tp.trigger : x.by ? ' · ' + x.by : '') + ' · ' + clock(x.at) }),
    tk ? h('b', { text: (tk.key ? tk.key + ' · ' : '') + tk.title }) : null,
    said ? h('p', { text: said }) : null);
}
/// Such a message, as one quiet line in the conversation.
function sysLine(x) {
  var said = stripPreface(x.prompt || '').replace(/\s+/g, ' ').trim();
  if (said.length > 140) said = said.slice(0, 139).trim() + '…';
  return h('div', { class: 't-sysline' }, h('span', { text: (x.by || 'The server') + ' picked it up again' + (said ? ': ' + said : '') }), h('span', { text: ' · ' + clock(x.at) }));
}
function threadCard(t, w, ctx) {
  var badge = STAGE_BADGE[t.stage] || ['', t.stage];
  var cls = t.stage === 'deciding' || t.stage === 'running' ? ' live' : t.stage === 'waiting' || t.stage === 'needsYou' ? ' need' : t.stage === 'failed' || t.stage === 'stopped' ? ' bad' : '';
  var own = t.followUps ? Object.assign({}, t, { stage: t.selfStage, headline: t.selfHeadline }) : t;
  var asked = t.source === 'ask' || t.source === 'trigger' || t.source === 'colleague' || t.source === 'followUp';
  // A finished thread's result says what it found; its title says what it was.
  var ended = own.stage === 'done' || own.stage === 'answered';
  var title = asked ? t.prompt : ended && t.runs.length ? t.runs[0].title + (t.runs.length > 1 ? ' and ' + plural(t.runs.length - 1, 'more', 'more') : '') : own.headline;
  var follow = t.followUps || [];
  var me = state.me && state.me.name;
  return h('article', { class: 'thread' + cls, id: 'thread-' + t.id, 'data-at': String(t.at) },
    h('div', { class: 't-main' },
      h('div', { class: 't-top' },
        h('div', { class: 't-src' }, h('span', { class: 't-kind', text: threadSource(t) }), h('span', { class: 't-prompt', text: title })),
        h('span', { class: 'row', style: 'gap:10px;flex-wrap:nowrap' }, h('span', { class: 'badge ' + badge[0], text: badge[1] }), h('span', { class: 'faint', text: clock(t.at) + (t.costUSD ? ' · ' + money(t.costUSD) : '') }))),
      threadBody(own, w, ctx, false),
      (function () {
        // The worker answers one at a time: only the first message still
        // waiting is being worked out; any after it are queued behind it.
        var ahead = own.stage === 'deciding';
        return follow.map(function (f) {
          var queued = f.stage === 'deciding' && ahead;
          if (f.stage === 'deciding') ahead = true;
          return h('div', { class: 't-turn', id: 'thread-' + f.id },
            // The server picking it up again (a trigger, a run that ended) is
            // a line, not a bubble: a bubble reads as someone talking.
            byMachine(f) ? sysLine(f) : h('div', { class: 'stack', style: 'gap:4px;align-items:flex-end' },
              h('div', { class: 'bubble-me' + (queued ? ' queued' : ''), text: f.prompt }),
              h('span', { class: 'faint', text: (f.by && f.by !== me ? f.by : 'You') + ' · ' + clock(f.at) + (queued ? ' · Queued · after the answer above' : '') })),
            queued ? null : threadBody(f, w, ctx, true));
        });
      })(),
      threadComposer(t, w, follow.length ? follow[follow.length - 1] : own, ctx)));
}

/// A brief, short enough for a line under a title. A process stage's brief
/// carries everything earlier stages produced: its original request and
/// which stage it is are what a person wants there.
function briefShort(brief) {
  var b = String(brief || '');
  var m = /\nThe original request, from [^:\n]+:\n([\s\S]*?)(?=\n\nIt was sent back|\n\nThe code so far|\n\nThis is run|\n\nWhat earlier stages produced|$)/.exec(b);
  var text = (m ? m[1] : b).replace(/\s+/g, ' ').trim();
  var st = /^This is stage[ ](\d+)[ ]of[ ](\d+),[ ]"([^"]+)",[ ]in[ ]the[ ](.+?)[ ]process/.exec(b);
  return { text: text.length > 220 ? text.slice(0, 219).trim() + '…' : text, stage: st ? 'Stage ' + st[1] + ' of ' + st[2] + ' (' + st[3] + ') of ' + st[4] : '', long: b.length > 260 };
}

/// Slack's link markup, as text: older requests were kept with it.
/// A worker's place, as a person would say it.
function placeText(p) {
  if (!p) return 'No repo: it can’t change code';
  if (p.kind === 'workspace') return p.name + (p.repos && p.repos.length ? ' (' + p.repos.join(', ') + ')' : '');
  return (p.kind === 'repo' ? 'Repo ' : 'Folder ') + p.name;
}
/// Two versions of a text, line by line: the changed lines with one line
/// around each, the rest folded to "…". Added in green, removed struck out
/// in red, each said in words for a screen reader.
function diffLines(before, after) {
  var ops = lineDiff(before, after);
  if (!ops.some(function (o) { return o.op !== '='; })) return h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'No change.' });
  var near = function (i) { return [i - 1, i, i + 1].some(function (j) { return ops[j] && ops[j].op !== '='; }); };
  var out = h('div', { class: 'jd-diff', role: 'group', 'aria-label': 'Changed lines' });
  var gap = false;
  ops.forEach(function (o, i) {
    if (!near(i)) { if (!gap) out.appendChild(h('div', { class: 'jd-gap', 'aria-hidden': 'true', text: '…' })); gap = true; return; }
    gap = false;
    out.appendChild(h('div', { class: 'jd-l' + (o.op === '+' ? ' add' : o.op === '-' ? ' del' : ''), 'aria-label': (o.op === '+' ? 'Added: ' : o.op === '-' ? 'Removed: ' : '') + o.text },
      h('span', { class: 'jd-op', 'aria-hidden': 'true', text: o.op === '=' ? '' : o.op === '+' ? '+' : '−' }), h('span', { text: o.text || ' ' })));
  });
  return out;
}
/// A worker's place in a few words: a workspace by its name and how many
/// repos it holds, not every repo in it.
function placeShort(p) {
  if (!p) return 'No repo';
  if (p.kind === 'workspace') return 'Workspace ' + p.name + (p.repos && p.repos.length ? ' · ' + p.repos.length + (p.repos.length === 1 ? ' repo' : ' repos') : '');
  return (p.kind === 'repo' ? 'Repo ' : 'Folder ') + p.name;
}
/// A request a trigger set off, taken apart: the instructions, what set it
/// off and the item, so a title names the item rather than the plumbing
/// (the preface, the untrusted-data fence). Null when it isn't one.
function triggerParts(prompt) {
  var p = stripPreface(prompt);
  var m = /This was set off by ([^\n]*?) \("([^"\n]*)"\):\n/.exec(p);
  if (!m) return null;
  var rest = p.slice(m.index);
  var title = ((/\nTitle \(untrusted\): ([^\n]*)/.exec(rest) || [])[1] || '').trim();
  var key = /^([A-Z][A-Z0-9]+-\d+)\b[:\s\u2013-]*/.exec(title);
  return { instructions: p.slice(0, m.index).trim(), via: m[1], trigger: m[2],
    key: key ? key[1] : '', title: key ? title.slice(key[0].length).trim() : title, link: (/\nLink: (\S+)/.exec(rest) || [])[1] || '' };
}
/// The note overcli puts in front of a trigger's ask, which no one typed.
function stripPreface(prompt) { return plainSlack(prompt).replace(/^\(Set off by a trigger[^)]*\)\s*/, ''); }
function plainSlack(s) { return String(s || '').replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, '$2').replace(/<((?:https?|mailto):[^>]+)>/g, '$1'); }
/// The ticket or issue some text names, as a short key: a Jira or Linear
/// key (ACME-7311, ENG-412), or a GitHub issue or pull request as repo#123.
/// '' when it names none. Words shaped like a key (UTF-8) are not one.
var NOT_KEYS = /^(UTF|ISO|SHA|RFC|HTTP|HTTPS|TLS|SSL|UTC|GMT|MD|AES|RSA|CVE|PEP|COVID)$/;
function keyIn(text) {
  var s = String(text || ''), m, re = /\b([A-Z][A-Z0-9]{1,9})-(\d+)\b/g;
  while ((m = re.exec(s))) if (!NOT_KEYS.test(m[1])) return m[0];
  m = /github\.com\/[\w.-]+\/([\w.-]+)\/(?:issues|pull)\/(\d+)/.exec(s);
  if (m) return m[1] + '#' + m[2];
  m = /(?:^|[\s(])(?:[A-Za-z][\w.-]*\/)?([A-Za-z][\w.-]*)#(\d+)\b/.exec(s);
  return m ? m[1] + '#' + m[2] : '';
}
/// Whether a thread's runs are separate pieces of work (a scheduled check
/// that scored five tickets) rather than several on one ticket: then no one
/// run's title or ticket speaks for the thread.
function mixedRuns(runs) {
  if (!runs || runs.length < 2) return false;
  var first = keyIn(runs[0].title);
  return !first || runs.some(function (r) { return keyIn(r.title) !== first; });
}
/// A title with its key taken off the front, since the key shows beside it.
function keyless(title, key) {
  if (!key || title.indexOf(key) !== 0) return title;
  var rest = title.slice(key.length).replace(/^[\s:\u2013\u2014·-]+/, '');
  return rest || title;
}
/// An ask with the "From Priya Shah in #support:" someone put in front of
/// it: who asked is on the line under the title already.
function unFrom(text) { return String(text || '').replace(/^From [^:\n.,!?]{1,80}:\s*/, ''); }
/// What changed between two texts, line by line, as kept (=), added (+)
/// and removed (-) lines in order: the longest run of lines both share is
/// kept, the rest is what changed. Past a size where that gets slow, every
/// line is said as removed and then added.
function lineDiff(a, b) {
  var x = String(a || '').split('\n'), y = String(b || '').split('\n');
  var n = x.length, m = y.length, i, j, out = [];
  if (n * m > 400000) return x.map(function (t) { return { op: '-', text: t }; }).concat(y.map(function (t) { return { op: '+', text: t }; }));
  var L = /** @type {number[][]} */ ([]);
  for (i = n; i >= 0; i--) { L[i] = []; for (j = m; j >= 0; j--) L[i][j] = i === n || j === m ? 0 : x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]); }
  i = 0; j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ op: '=', text: x[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) { out.push({ op: '-', text: x[i] }); i++; }
    else { out.push({ op: '+', text: y[j] }); j++; }
  }
  while (i < n) out.push({ op: '-', text: x[i++] });
  while (j < m) out.push({ op: '+', text: y[j++] });
  return out;
}
/// The server waking a worker about pull requests it saw change: the first
/// one and what changed, as a title ("acme-web#596: conflicts with master
/// (and 2 more)"). '' when the text isn't such a wake. Started on its
/// manager's behalf, it would otherwise read "You asked" and be titled with
/// the server's own preamble.
function wakeTitle(prompt) {
  var p = String(prompt || '').replace(/^\(Set off by a trigger[^)]*\)\s*/, '');
  if (p.indexOf('Open pull requests changed since you last looked.') !== 0) return '';
  var re = /- ([\w.-]+) PR #(\d+) "[^\n]*?" \([^)\n]*\)[^:\n]*: ([^\n]+)/g, m, all = [];
  while ((m = re.exec(p))) all.push(m);
  if (!all.length) return 'Pull requests the server saw change';
  return all[0][1] + '#' + all[0][2] + ': ' + all[0][3].trim() + (all.length > 1 ? ' (and ' + (all.length - 1) + ' more)' : '');
}

/// Set by the bar above the tabs: hides it while the thread it tells of is
/// the one open on the right, which says the same.
var nowBarSync = null;

/// The bar above the tabs: what it's doing this moment, in one sentence,
/// with the run's steps when there is one. Hidden when it's doing nothing.
function nowBar(w) {
  var box = h('div', { class: 'nowslot' });
  var shown = '';
  var current = null;
  // Tell it something, from a tab with no reply box: kept across redraws
  // so what's typed survives the bar refreshing as the run moves.
  var tellOpen = false, moreOpen = false, tellRun = null;
  var tellIn = h('input', { type: 'text', 'aria-label': 'Tell ' + w.name + ' something about this run', placeholder: 'e.g. Their contract is the 2024 one, use those terms', style: 'flex:1;min-width:0' });
  var tellSaid = h('div', { 'aria-live': 'polite', style: 'font-size:12.5px' });
  var tellSend = h('button', { class: 'btn small', text: 'Send to the run' });
  var sendTell = function () {
    var text = tellIn.value.trim();
    if (!text || !tellRun) return;
    var undo = busy(tellSend, 'Sending…');
    api('POST', '/api/runs/' + encodeURIComponent(tellRun) + '/tell', { text: text }).then(function (r) {
      undo(); tellSaid.textContent = '';
      if (r.ok === false) { tellSaid.appendChild(msg(r)); return; }
      tellIn.value = ''; tellOpen = false; shown = '';
      tellSaid.appendChild(msg(r, 'Sent. ' + w.name + ' reads it before its next step, and the thread shows it.'));
      livePoke(w.id, 0);
    }, function () { undo(); });
  };
  tellSend.onclick = sendTell;
  tellIn.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); sendTell(); } };
  var tellRow = h('div', { class: 'stack', style: 'gap:6px;padding-top:10px;border-top:1px solid var(--line);margin-top:10px' },
    h('span', { class: 'faint', style: 'font-size:12.5px', text: 'It reads this before its next step. The thread shows it as said by you.' }),
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, tellIn, tellSend));
  var sync = function () {
    var open = (state.workerTab || 'talk') === 'talk' && state.wlSel && state.wlSel[w.id];
    box.hidden = !!(current && open && open === current.threadId);
  };
  nowBarSync = sync;
  // The last delivery, so its buttons can redraw the bar between polls.
  var lastX = null;
  var redraw = function () { if (lastX) paint(lastX); };
  var paint = function (x) {
    var n = x.now;
    current = n;
    sync();
    var key = n ? JSON.stringify(n) : '';
    if (key === shown) return;
    shown = key;
    box.textContent = '';
    // Keep the header's badge in step with what's happening.
    var need = x.threads.filter(function (t) { return t.stage === 'waiting' || t.stage === 'needsYou'; }).length;
    var moving = x.threads.some(function (t) { return t.stage === 'running' || t.stage === 'deciding'; });
    var badge = document.querySelector('.page-head [data-wk-head-badge]');
    if (badge) badge.replaceWith(workerHeadBadge(Object.assign({}, w, { waiting: need, state: moving ? 'working' : w.state === 'working' ? 'idle' : w.state })));
    if (!n) return;
    var waitingOnYou = /waiting/.test(n.sentence) && !moving;
    var go_ = h('button', { class: 'linkish', style: 'color:var(--go);font-size:13px', text: state.workerTab && state.workerTab !== 'talk' ? 'Open it in Conversation' : 'Show me', onclick: function () {
      // The conversation shows one thread at a time: pick it there, so it
      // opens on the right. Scrolling to it found nothing when another was open.
      state.wlSel = state.wlSel || {};
      state.wlSel[w.id] = n.threadId;
      var opener = threadOpener[w.id];
      if ((state.workerTab || 'talk') !== 'talk' || !opener || !opener.alive()) { state.workerTab = 'talk'; render(); }
      else opener.open(n.threadId);
    } });
    // A run going that this person may move: tell it something, or stop it.
    // Stop until it ends; telling only while a step is left to read it.
    var movable = n.run && n.run.state === 'working' && (x.mayStop || []).indexOf(n.run.runId) >= 0 ? n.run : null;
    var tellable = movable && (x.mayTell || []).indexOf(movable.runId) >= 0;
    if (!movable) moreOpen = false;
    if (!tellable) tellOpen = false;
    tellRun = tellable ? movable.runId : null;
    var tellBtn = tellable ? h('button', { class: 'btn small', text: 'Tell it something', 'aria-expanded': tellOpen ? 'true' : 'false', onclick: function () {
      // On the Conversation tab the thread's own reply box does it.
      var opener = threadOpener[w.id];
      if ((state.workerTab || 'talk') === 'talk' && opener && opener.alive() && opener.tell) { state.wlSel = state.wlSel || {}; state.wlSel[w.id] = n.threadId; opener.tell(n.threadId); return; }
      tellOpen = !tellOpen; moreOpen = false; shown = ''; tellSaid.textContent = ''; redraw();
      if (tellOpen) tellIn.focus();
    } }) : null;
    var moreBtn = movable ? h('button', { class: 'btn small quiet', 'aria-label': 'More for this run', 'aria-expanded': moreOpen ? 'true' : 'false', text: '⋯', onclick: function () { moreOpen = !moreOpen; tellOpen = false; shown = ''; redraw(); } }) : null;
    var moreRow = movable && moreOpen ? h('div', { class: 'row', style: 'gap:8px;padding-top:10px;border-top:1px solid var(--line);margin-top:10px;align-items:center' },
      stopRunButton(movable.runId, w),
      h('button', { class: 'btn small quiet', text: 'Step logs', onclick: function () { runLogs(movable.runId, w.name + ' · ' + movable.title); } }),
      h('span', { class: 'faint', style: 'font-size:12px', text: 'Its manager, an admin and whoever asked for it can stop it. What it wrote so far stays.' })) : null;
    append(box, h('section', { class: 'nowbar' + (waitingOnYou ? ' need' : ''), 'aria-live': 'polite', 'aria-label': 'What ' + w.name + ' is doing now' },
      h('div', { class: 'line' },
        h('div', { class: 'say' }, h('span', { class: 'livedot' + (waitingOnYou ? ' need' : '') }), h('span', { text: n.sentence })),
        h('span', { class: 'row', style: 'gap:12px;flex-wrap:nowrap' },
          h('span', { class: 'faint', text: [n.since ? (n.run && n.run.state !== 'working' ? 'started ' + ago(n.since) : secs(Date.now() - n.since) + ' in') : '', n.costUSD ? money(n.costUSD) + ' so far' : ''].filter(Boolean).join(' · ') }), go_, tellBtn, moreBtn)),
      n.run && n.run.steps.length > 1 ? segs(n.run.steps.map(function (s) { return { label: s.label, state: s.state, detail: s.tookMs && s.state === 'done' ? secs(s.tookMs) : '' }; })) : null,
      tellOpen && tellable ? tellRow : null, moreRow, tellSaid.childNodes.length ? tellSaid : null));
  };
  liveSubscribe(w.id, Object.assign(function (x) { lastX = x; paint(x); }, { alive: function () { return box.isConnected; } }));
  return box;
}

/// The conversation's threads, newest first under a heading per day. A
/// thread is redrawn only when it changes, so an open report or a half-typed
/// answer survives the refresh. Runs of "nothing to do" fold into one line.
function threadsFeed(w) {
  var list = h('div', { class: 'stack', style: 'gap:14px' });
  var foot = h('div', { class: 'more-row' });
  var drawn = {};
  var keyOne = function (t) { return [t.stage, t.selfStage, t.headline, t.progress, t.reply && t.reply.text.length, t.choices, t.proposal, t.runs.map(function (r) { return [r.state, r.step.index, r.steps, r.summary, r.rating, r.costUSD && Math.round(r.costUSD * 100)]; })]; };
  var keyOf = function (t) { return JSON.stringify([keyOne(t), (t.followUps || []).map(keyOne), t.stage === 'deciding' || (t.followUps || []).some(function (f) { return f.stage === 'deciding'; }) ? Math.floor(Date.now() / 10000) : 0]); };
  var openQuiet = {};
  var draw = function (x) {
    var ctx = { waiting: x.waiting, youManage: x.youManage };
    var keep = {};
    var nodes = [];
    var lastDay = null;
    var quiet = [];
    var flushQuiet = function () {
      if (!quiet.length) return;
      var group = quiet; quiet = [];
      if (group.length === 1) { nodes.push(group[0].node); return; }
      var id = group[0].t.id;
      var inner = h('div', { class: 'stack', style: 'gap:14px', hidden: !openQuiet[id] }, group.map(function (g) { return g.node; }));
      var toggle = h('button', { class: 'quietrow', 'aria-expanded': openQuiet[id] ? 'true' : 'false' },
        plural(group.length, 'check', 'checks') + ' found nothing to do · latest ' + ago(group[0].t.at) + ' · ', h('span', { style: 'color:var(--go)', text: openQuiet[id] ? 'hide' : 'show' }));
      toggle.onclick = function () { openQuiet[id] = !openQuiet[id]; inner.hidden = !openQuiet[id]; toggle.setAttribute('aria-expanded', openQuiet[id] ? 'true' : 'false'); toggle.lastChild.textContent = openQuiet[id] ? 'hide' : 'show'; };
      nodes.push(h('div', { class: 'stack', style: 'gap:14px' }, toggle, inner));
    };
    x.threads.forEach(function (t) {
      var day = dayLabel(t.lastAt || t.at);
      if (day !== lastDay) { flushQuiet(); nodes.push(h('div', { class: 'dayhead', text: day })); lastDay = day; }
      var k = keyOf(t);
      var node = drawn[t.id] && drawn[t.id].key === k ? drawn[t.id].node : keepPlace(drawn[t.id] && drawn[t.id].node, threadCard(t, w, ctx));
      keep[t.id] = { key: k, node: node };
      if (t.stage === 'nothing' && t.source === 'schedule') quiet.push({ t: t, node: node });
      else { flushQuiet(); nodes.push(node); }
    });
    flushQuiet();
    drawn = keep;
    setChildren(list, nodes.length ? nodes : [h('div', { class: 'panel empty' }, h('div', { class: 'quote', text: 'Nothing between you yet.' }),
      h('p', { text: 'Ask ' + w.name + ' something above, or press Run now. Each question and each check shows up here with what it decided, what it ran and what it found.' }))]);
    foot.textContent = '';
    if (x.nextBefore) {
      var more = h('button', { class: 'btn small', text: 'Show older' });
      more.onclick = function () { var l = liveFor(w.id); l.limit = (l.limit || 20) + 20; busy(more, 'Loading…'); livePoke(w.id, 0); };
      foot.appendChild(more);
    }
  };
  liveSubscribe(w.id, Object.assign(draw, { alive: function () { return list.isConnected; } }));
  return h('div', { class: 'stack', style: 'gap:14px' }, list, foot);
}

/// The conversation with a worker: a box to ask it something, then
/// everything between you, newest first — answers, delivered work and the
/// questions it asked.
/// A worker's page, list and detail: everything it has done down the left,
/// one line each and filterable; the one you pick on the right in full —
/// what it found, its report, its run live while it works, and replies.
/// The thread a selection names: by its id, or, from the Journal, the one
/// holding that run ("run:<id>") or batch ("batch:<id>").
function threadFor(threads, sel) {
  if (!sel) return null;
  var exact = threads.filter(function (x) { return x.id === sel; })[0];
  if (exact) return exact;
  var kind = sel.slice(0, sel.indexOf(':')), id = sel.slice(sel.indexOf(':') + 1);
  return threads.filter(function (x) {
    if (kind === 'run') return x.runs.some(function (r) { return r.runId === id; });
    if (kind === 'batch') return !!(x.proposal && x.proposal.batchId === id);
    return false;
  })[0] || null;
}
/// The one box for writing to a worker or a team, the same everywhere: it
/// grows as you type, Enter (or ⌘Enter) sends, Shift+Enter starts a new
/// line. With o.files, pictures and text files ride along too (paperclip,
/// paste or drop), as the Slack door takes them: only where the route
/// reads them (/api/ask, see askFiles.ts).
/// o: { label, placeholder, sendText, value, files, cls, out, onInput(text), onSend(text, files, button) }
/// New-task dialogs closed unsent, by worker: opened again, they're still there.
var newTaskDrafts = {};
function composeBox(o) {
  var out = o.out;
  var input = h('textarea', { rows: '1', class: o.cls || null, 'aria-label': o.label, placeholder: o.placeholder || '' });
  input.value = o.value || '';
  var send = h('button', { class: 'btn go', text: o.sendText || 'Send' });
  var files = [];
  var fileList = h('div', { class: 'cbox-files', hidden: true });
  var grow = function () { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight + 2, 220) + 'px'; };
  var drawFiles = function () {
    fileList.hidden = !files.length;
    fileList.replaceChildren.apply(fileList, files.map(function (f, i) {
      return h('span', { class: 'cbox-file', title: f.name },
        f.data && /^image\//.test(f.type || '') ? h('img', { src: f.data, alt: '' }) : icon('doc', 15),
        h('span', { text: f.name }),
        h('button', { type: 'button', 'aria-label': 'Remove ' + f.name, onclick: function () { files.splice(i, 1); drawFiles(); input.focus(); } }, icon('x', 13)));
    }));
  };
  var addFiles = function (list) {
    Array.prototype.forEach.call(list || [], function (f) {
      // Documents for work to read (a PDF, a brief), kept whole: not read in here.
      if (o.anyFile) {
        var oops = function (e) { fill(out, [msg({ ok: false, error: e })]); };
        if (files.length >= 10) return oops('Attach at most 10 files.');
        if (files.reduce(function (n, x) { return n + (x.size || 0); }, 0) + f.size > 25000000) return oops('Keep the files under 25 MB together.');
        var whole = new FileReader();
        whole.onload = function () { files.push({ name: f.name || 'file', type: f.type, data: String(whole.result), size: f.size }); fill(out, []); drawFiles(); };
        whole.onerror = function () { oops('Couldn’t read ' + (f.name || 'that file') + '.'); };
        whole.readAsDataURL(f);
        return;
      }
      var isImage = ASK_IMAGES.indexOf(f.type) >= 0;
      var isText = !isImage && (/^text\//.test(f.type) || f.type === 'application/json' || ASK_TEXT_NAME.test(f.name || ''));
      var say = function (e) { fill(out, [msg({ ok: false, error: e })]); };
      if (!isImage && !isText) return say((f.name || 'That file') + ': attach a PNG, JPEG, GIF or WebP picture, or a text file.');
      var count = files.filter(function (x) { return isImage ? !!x.data : x.text !== undefined; }).length;
      if (isImage && count >= 4) return say('Attach at most 4 pictures.');
      if (isText && count >= 3) return say('Attach at most 3 text files.');
      if (isImage && f.size > 5000000) return say(f.name + ' is over 5 MB.');
      if (isImage && files.reduce(function (n, x) { return n + (x.size || 0); }, 0) + f.size > 10000000) return say('Keep the pictures under 10 MB together.');
      if (isText && f.size > 60000) return say(f.name + ' is too long to read in: keep text files under 60 KB.');
      var reader = new FileReader();
      reader.onload = function () {
        var name = f.name || (isImage ? 'pasted picture' : 'file');
        files.push(isImage ? { name: name, type: f.type, data: String(reader.result), size: f.size } : { name: name, text: String(reader.result) });
        fill(out, []); drawFiles();
      };
      reader.onerror = function () { say('Couldn’t read ' + (f.name || 'that file') + '.'); };
      if (isImage) reader.readAsDataURL(f); else reader.readAsText(f);
    });
  };
  var attach = null, fileIn = null;
  if (o.files) {
    fileIn = h('input', { type: 'file', multiple: true, accept: o.anyFile ? null : ASK_ACCEPT, style: 'display:none', 'aria-hidden': 'true', tabindex: '-1' });
    attach = h('button', { type: 'button', class: 'cbox-attach', 'aria-label': 'Attach files', title: o.anyFile ? 'Attach files (or drop them here)' : 'Attach pictures or text files (or paste or drop them here)' }, icon('clip', 17));
    attach.onclick = function () { fileIn.click(); };
    fileIn.onchange = function () { addFiles(fileIn.files); fileIn.value = ''; };
    input.onpaste = function (e) {
      var items = (e.clipboardData && e.clipboardData.files) || [];
      if (items.length) { e.preventDefault(); addFiles(items); }
    };
  }
  input.oninput = function () { grow(); if (o.onInput) o.onInput(input.value); };
  var box = h('div', { class: 'cbox' }, fileList, input,
    h('div', { class: 'cbox-bar' }, attach, fileIn, h('span', { class: 'faint cbox-hint', text: 'Enter to send · Shift+Enter for a new line' }), send));
  box.onclick = function (e) { if (e.target === box) input.focus(); };
  if (o.files) {
    box.ondragover = function (e) { e.preventDefault(); box.classList.add('drop'); };
    box.ondragleave = function (e) { if (!box.contains(e.relatedTarget)) box.classList.remove('drop'); };
    box.ondrop = function (e) { e.preventDefault(); box.classList.remove('drop'); addFiles(e.dataTransfer && e.dataTransfer.files); };
  }
  var submit = function () {
    if (send.disabled) return;
    var text = input.value.trim();
    if (!text && !files.length) { input.focus(); return; }
    o.onSend(text, files.map(function (f) { return f.data ? { name: f.name, type: f.type, data: f.data } : { name: f.name, text: f.text }; }), send);
  };
  send.onclick = submit;
  input.onkeydown = function (e) { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } };
  setTimeout(grow, 0);
  return {
    el: box, input: input, send: send,
    clear: function () { input.value = ''; files = []; drawFiles(); grow(); if (o.onInput) o.onInput(''); },
    set: function (text) { input.value = text; grow(); if (o.onInput) o.onInput(text); },
  };
}

/// A failed or stopped piece of work, said plainly at the top of it: the
/// step it stopped on, the error in the run's own words, and what to do
/// next (Retry, Open the log). Under it, what it did step by step up to
/// where it stopped, timed from /steps. Nothing is guessed at.
function failedPanel(t, w, youManage) {
  if (t.stage !== 'failed' && t.stage !== 'stopped') return null;
  var broke = (t.runs || []).filter(function (r) { return r.state === 'failed' || r.state === 'stopped'; }).pop() || null;
  var stopped = t.stage === 'stopped' || (broke && broke.state === 'stopped');
  var steps = broke && broke.steps ? broke.steps.map(function (s) { return { id: s.id, label: s.label, state: s.state }; }) : [];
  var at = steps.findIndex(function (s) { return s.state === 'failed'; });
  if (at < 0) at = steps.findIndex(function (s) { return s.state !== 'done'; });
  var said = t.error || (broke && broke.error) || (stopped ? 'It was stopped before it finished.' : '');
  var why = h('div', { class: 'wk-fail-why' }, said ? h('p', { text: said }) : h('p', { class: 'faint', text: 'The run didn’t say why. Its log has every step’s output.' }));
  var out = h('div', { 'aria-live': 'polite' });
  // Again, the way it started: a scheduled check or Run now runs again;
  // anything asked or set off is asked again in its own thread, with what
  // went before in view.
  var scheduled = t.source === 'schedule' || t.source === 'runNow';
  var retry = w.enabled && (scheduled ? youManage : true) ? h('button', { class: 'btn go small', text: 'Retry', title: scheduled ? 'Start a new run' : 'Ask ' + w.name + ' to try again, in this thread' }) : null;
  if (retry) retry.onclick = function () {
    var restore = busy(retry, 'Starting…');
    var p = scheduled ? api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/run')
      : api('POST', '/api/ask', { worker: w.id, message: 'That didn’t work. Please try it again.', replyTo: t.id });
    p.then(function (x) { restore(); fill(out, [msg(x, scheduled ? 'Started again.' : 'Asked again.')]); if (x.ok !== false) livePoke(w.id, 300); }, function () { restore(); });
  };
  var list = h('ol', { class: 'wk-tl', 'aria-label': 'What it did' });
  var draw = function (timing) {
    var byId = {};
    (timing || []).forEach(function (s) { byId[s.id] = s; });
    // No steps from the thread: the run's own record still has them.
    var rows = steps.length ? steps : (timing || []).map(function (s) { return { id: s.id, label: s.id.replace(/[-_]+/g, ' '), state: s.error ? 'failed' : s.endedAt ? 'done' : 'next' }; });
    var stopAt = steps.length ? at : rows.findIndex(function (s) { return s.state === 'failed'; });
    fill(list, rows.map(function (s, i) {
      var x = s.id && byId[s.id];
      var took = x && x.startedAt ? (x.endedAt || x.startedAt) - x.startedAt : 0;
      var here = i === stopAt;
      var reached = here || s.state === 'done' || (stopAt < 0 ? s.state !== 'next' : i < stopAt);
      var time = x && x.startedAt ? new Date(x.startedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '';
      var how = !reached ? 'Not reached' : here ? (took ? (stopped ? 'stopped after ' : 'failed after ') + secs(took) : stopped ? 'stopped here' : 'failed here') : took ? secs(took) : '';
      return h('li', { class: 'wk-tl-i ' + (here ? 'bad' : reached ? 'ok' : 'off') },
        h('b', { text: s.label }),
        h('span', { class: 'wk-tl-t', text: [time, how].filter(Boolean).join(' · ') }),
        here && x && x.error && x.error !== said ? h('div', { class: 'msg err', text: x.error }) : null);
    }));
    if (!rows.length) fill(list, [h('li', { class: 'faint', style: 'list-style:none', text: 'No steps recorded.' })]);
  };
  draw(null);
  if (broke && broke.runId) {
    var hit = runStepsCache[broke.runId];
    if (!hit || Date.now() - hit.at > 60000) hit = runStepsCache[broke.runId] = { at: Date.now(), p: api('GET', '/api/runs/' + encodeURIComponent(broke.runId) + '/steps') };
    hit.p.then(function (x) { if (x && x.ok !== false) draw(x.steps || []); });
  }
  var where = at >= 0 && steps[at] ? (stopped ? 'Stopped' : 'Failed') + ' at step ' + (at + 1) + ' of ' + steps.length + ': ' + steps[at].label : stopped ? 'It was stopped before it finished' : 'It failed';
  return h('section', { class: 'wk-fail', 'aria-label': 'What went wrong' },
    h('div', { class: 'wk-fail-box' },
      h('b', { class: 'wk-fail-h', text: where }), why,
      h('div', { class: 'row', style: 'gap:8px' }, retry,
        broke && broke.runId ? h('button', { class: 'btn small', text: 'Open the log', onclick: function () { openRun(broke.runId); } }) : null),
      out),
    steps.length || (broke && broke.runId) ? h('div', { class: 'wk-fail-steps' }, h('span', { class: 't-kind', text: 'What it did' }), list) : null);
}

/// New task: a dialog of its own, from the worker's header, beside Run
/// now. What's typed is kept if it's closed unsent. Started, the new
/// thread is the one shown on the Conversation tab.
var taskStarted = {};
/// A task just started, by worker, until the server's list has it: drawn
/// at once as the deciding thread it will be (same id), so the list and
/// the right-hand side switch to it as the dialog closes, rather than
/// waiting a poll, or falling back to another thread meanwhile.
var pendingTask = {};
function withPendingTask(workerId, x) {
  var p = pendingTask[workerId];
  if (!p || !x || !x.threads) return x;
  if (Date.now() > p.until || x.threads.some(function (t) { return t.id === p.thread.id; })) { delete pendingTask[workerId]; return x; }
  return Object.assign({}, x, { threads: [p.thread].concat(x.threads) });
}
/// Per worker, set by its open conversation: opens a thread on the right,
/// for the bar above the tabs' "Show me".
var threadOpener = {};
function newTaskDialog(w) {
  if (!w.enabled) return;
  var said = h('div', { 'aria-live': 'polite' });
  var scrim = h('div', { class: 'scrim' });
  var close = function () { scrim.remove(); document.removeEventListener('keydown', onKey); };
  var onKey = function (e) { if (e.key === 'Escape') close(); };
  scrim.onclick = function (e) { if (e.target === scrim) close(); };
  document.addEventListener('keydown', onKey);
  var box = composeBox({
    label: 'New task for ' + w.name, files: true, out: said, value: newTaskDrafts[w.id] || '', sendText: 'Start it',
    placeholder: 'What should ' + w.name + ' do? A ticket, a question, a link — say what done looks like.',
    onInput: function (v) { if (v) newTaskDrafts[w.id] = v; else delete newTaskDrafts[w.id]; },
    onSend: function (text, files, button) {
      var restore = busy(button, 'Starting…');
      var body = { worker: w.id, message: text };
      if (files.length) body.files = files;
      api('POST', '/api/ask', body).then(function (r) {
        // Started, the dialog goes as it is: putting "Start it" back first
        // flashed the button for a frame before it closed.
        if (r.ok === false) { restore(); said.textContent = ''; said.appendChild(msg(r)); return; }
        delete newTaskDrafts[w.id];
        var now = Date.now();
        pendingTask[w.id] = { until: now + 60000, thread: {
          id: 'ask:' + r.askId, at: now, updatedAt: now, lastAt: now, source: 'ask', prompt: text, by: state.me && state.me.name,
          stage: 'deciding', headline: w.name + ' is working out how to answer this.',
          progress: [{ label: w.name + ' decides', state: 'now' }], runs: [], followUps: [], costUSD: 0,
        } };
        close();
        var here = taskStarted[w.id];
        if (here && here.alive()) { here.pick(r.askId); return; }
        state.wlSel = state.wlSel || {}; state.wlSel[w.id] = 'ask:' + r.askId;
        state.workerTab = 'talk'; render();
      }, function () { restore(); });
    },
  });
  append(scrim, h('div', { class: 'dialog nt-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'nt-title' },
    h('div', { class: 'row', style: 'align-items:flex-start;gap:12px;flex-wrap:nowrap' },
      h('div', { style: 'flex:1;min-width:0' },
        h('h2', { id: 'nt-title', text: 'New task for ' + w.name }),
        h('p', { class: 'muted', style: 'margin:4px 0 0', text: 'It starts a thread of its own, at the top of its conversation.' })),
      h('button', { type: 'button', class: 'btn quiet', 'aria-label': 'Close', style: 'min-height:32px;padding:0 8px', onclick: close }, icon('x', 16))),
    box.el, said,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn quiet', text: 'Cancel', onclick: close }))));
  document.body.appendChild(scrim);
  setTimeout(function () { box.input.focus(); }, 0);
}

function conversation(w) {
  // The box under the open thread only ever replies to it, and says so.
  // A new task is its own thing, in a dialog from New task at the top of
  // the list: one box doing both, told apart by a toggle or a line above
  // it, kept leaving people unsure where a message went. Built once and
  // moved into each redraw, so what's typed survives the thread changing.
  var cur = null;
  var out = h('div', { 'aria-live': 'polite' });
  // While the open thread's run is still going, a reply goes to that run
  // (POST /api/runs/:id/tell): "use the 2024 contract" meant for the work
  // under way, not a second ask beside it. asNew is the way out, per thread.
  var asNew = false, asNewFor = null;
  var tellTarget = function () {
    if (!cur || !data || asNew) return null;
    var runs = cur.runs.concat.apply(cur.runs, (cur.followUps || []).map(function (f) { return f.runs; }));
    var may = data.mayTell || [];
    return runs.filter(function (r) { return r.state === 'working' && may.indexOf(r.runId) >= 0; })[0] || null;
  };
  var submit = function (text, files, send) {
    if (!cur) return;
    var target = tellTarget();
    if (target) {
      out.textContent = '';
      if (files.length) { out.appendChild(msg({ ok: false, error: 'Files go with a new ask: pick “Start a new ask instead” to send them.' })); return; }
      var undo = busy(send, 'Sending…');
      api('POST', '/api/runs/' + encodeURIComponent(target.runId) + '/tell', { text: text }).then(function (r) {
        undo(); out.textContent = '';
        if (r.ok === false) { out.appendChild(msg(r)); return; }
        cb.clear();
        stickUntil = Date.now() + 20000;
        out.appendChild(msg(r, 'Sent. ' + w.name + ' reads it before its next step.'));
        livePoke(w.id, 150);
      }, function () { undo(); });
      return;
    }
    var queued = cur.stage === 'deciding';
    var restore = busy(send, 'Sending…');
    var body = { worker: w.id, message: text, replyTo: cur.id };
    if (files.length) body.files = files;
    api('POST', '/api/ask', body).then(function (r) {
      restore(); out.textContent = '';
      if (r.ok === false) { out.appendChild(msg(r)); return; }
      cb.clear();
      // What was just said, and the answer to it, are at the bottom: go there.
      stickUntil = Date.now() + 20000;
      if (queued) out.appendChild(msg(r, 'Queued: ' + w.name + ' takes it once this answer is in.'));
      livePoke(w.id, 150);
    }, function () { restore(); });
  };
  // New task (beside Run now in the header) starts one; shown here when it does.
  taskStarted[w.id] = { alive: function () { return list.isConnected; }, pick: function (askId) {
    sel = 'ask:' + askId; state.wlSel = state.wlSel || {}; state.wlSel[w.id] = sel;
    // Shown now, as it will be; the poll fills in the rest in place.
    if (data) { data = withPendingTask(w.id, data); drawList(); drawDetail(true); }
    livePoke(w.id, 0);
  } };
  var cb = composeBox({ label: 'Message for ' + w.name, files: true, out: out, onSend: submit });
  var input = cb.input;
  var to = h('div', { class: 'wl-to', 'aria-live': 'polite' });
  var drawComposer = function () {
    if (composer) composer.hidden = !cur;
    if (!cur) return;
    if (asNewFor !== cur.id) { asNew = false; asNewFor = cur.id; }
    var target = tellTarget();
    if (target) {
      to.replaceChildren(h('span', { class: 'wl-to-what', style: 'color:var(--go)' }, w.name + ' is still on this. What you send reaches it before its next step. '),
        h('button', { type: 'button', class: 'linkish', style: 'font-size:12.5px', text: 'Start a new ask instead', onclick: function () { asNew = true; drawComposer(); input.focus(); } }));
      input.placeholder = 'Tell ' + w.name + ' something about this run…';
      return;
    }
    // replaceChildren writes a null as the text "null": only real nodes.
    var toParts = [h('span', { class: 'wl-to-what' }, 'Replying to ', h('b', { text: titleOf(cur) }))];
    if (asNew) toParts.push(h('button', { type: 'button', class: 'linkish', style: 'font-size:12.5px;margin-left:8px', text: 'Tell the running run instead', onclick: function () { asNew = false; drawComposer(); input.focus(); } }));
    to.replaceChildren.apply(to, toParts);
    var deciding = cur.stage === 'deciding' || (cur.followUps || []).some(function (f) { return f.stage === 'deciding'; });
    input.placeholder = deciding ? 'Add to it — ' + w.name + ' takes this once it has answered…' : 'Reply about this, or ask a follow-up…';
  };
  // Slack, Claude and a script reach it too: said where you're asking, not
  // on a tab of its own.
  var ways = h('button', { type: 'button', class: 'linkish wl-ways', text: 'Other ways to ask ' + w.name, onclick: function () {
    openReader('Other ways to ask ' + w.name, 'Its answers land here whichever way you ask.', function (put) { put([reachView('worker', w.name, VIS[w.visibility || 'private'])]); }, null);
  } });
  var composer = w.enabled
    ? h('div', { class: 'wl-compose' }, to, cb.el, out, ways)
    : h('div', { class: 'wl-compose' }, h('p', { class: 'muted', style: 'margin:0', text: w.name + ' is paused. Resume it to ask it things.' }));
  drawComposer();

  state.wlSel = state.wlSel || {};
  var sel = state.wlSel[w.id] || null;
  var filter = state.wlFilter || 'all';
  var me = state.me && state.me.name;
  var data = null;
  var list = h('div', { class: 'wl-list', role: 'listbox', 'aria-label': w.name + '’s work' });
  var detail = h('div', { class: 'wl-detail' });
  var chips = h('div', { class: 'row', role: 'group', 'aria-label': 'Show', style: 'gap:4px;flex-wrap:wrap' });
  var q = h('input', { type: 'search', placeholder: 'Search its work', 'aria-label': 'Search its work', style: 'width:170px;font-size:13px' });
  var more = h('button', { class: 'wl-more', text: 'Show older' });
  // Put back by the next delivery: the button is kept across redraws, so
  // left as it was it stayed "Loading…" and disabled after the first page.
  var moreDone = null;
  more.onclick = function () { var l = liveFor(w.id); l.limit = (l.limit || 20) + 30; moreDone = busy(more, 'Loading…'); livePoke(w.id, 0); };

  var titleOf = function (t) {
    var wake = t.source === 'ask' ? wakeTitle(t.prompt) : '';
    if (wake) return wake;
    // A title, not the whole request: the rest is in the thread.
    if (t.source === 'ask' || t.source === 'trigger' || t.source === 'colleague' || t.source === 'followUp') {
      var tp = triggerParts(t.prompt);
      if (tp && (tp.key || tp.title)) return (tp.key ? tp.key + ' · ' : '') + (tp.title || tp.trigger);
      if (t.runs.length === 1 && t.source !== 'ask') return t.runs[0].title.replace(/^\[[^\]]+\]\s*/, '');
      // A trigger's ticket, from the fenced data it brought ("Title: ACME-12: …"),
      // rather than the flow's instructions in front of it.
      var fenced = /<untrusted-data>\s*Title:\s*(?:([A-Z][A-Z0-9]+-\d+):\s*)?([^\n]+)/.exec(t.prompt || '');
      if (fenced) return (fenced[1] ? fenced[1] + ' · ' : '') + fenced[2].trim();
      var p = unFrom(stripPreface(t.prompt)); return p.length > 200 ? p.slice(0, 199).trim() + '…' : p;
    }
    if (t.runs.length && !mixedRuns(t.runs)) return t.runs[0].title;
    var kind = t.source === 'runNow' ? 'Run now' : 'Scheduled check';
    return t.runs.length ? kind + ' · ' + plural(t.runs.length, 'run', 'runs') : kind;
  };
  /// The ticket a thread is about (ACME-7311, ENG-412, web#123), from what
  /// set it off, its link, its title, or what was asked; '' when it names none.
  var ticketKey = function (t) {
    var tp = t.prompt ? triggerParts(t.prompt) : null;
    if (tp && tp.key) return tp.key;
    var asked = !tp && (t.source === 'ask' || t.source === 'colleague' || t.source === 'followUp');
    return keyIn(tp && tp.link) || keyIn(titleOf(t)) || (asked ? keyIn(stripPreface(t.prompt)) : '') || keyIn(t.runs.length && !mixedRuns(t.runs) ? t.runs[0].title : '');
  };
  /// A key as a pill, one colour per project or repo.
  var keyPill = function (k, link) {
    var attrs = { class: 'wl-key', style: '--wh:' + hue(k.replace(/[-#]\d+$/, '')), text: k };
    return link ? h('a', Object.assign(attrs, { href: link, target: '_blank', rel: 'noopener', title: 'Open ' + k })) : h('span', attrs);
  };
  var whoFor = function (t) {
    if (t.team) return 'For ' + t.team.name;
    if (t.source === 'ask' && wakeTitle(t.prompt)) return 'The server saw a change';
    if (t.source === 'ask') return t.by && t.by !== me ? t.by + ' asked' : 'You asked';
    if (t.source === 'trigger') return 'A trigger';
    if (t.source === 'runNow') return 'Run now';
    if (t.source === 'schedule') return 'Scheduled';
    if (t.source === 'colleague') return 'From ' + (t.by || 'a colleague');
    if (t.source === 'followUp') return t.followUp === 'ci' ? 'CI fix' : t.followUp === 'replies' ? 'PR replies' : 'Ticket update';
    return 'Run';
  };
  /// What a thread came to, as a mark: a pull request, a comment, a report,
  /// nothing changed. The stage alone was a green dot on nearly every row.
  var threadPrs = prsOf;
  /// The top of an open thread, readable without knowing how workers run:
  /// what happened in a sentence, what it changed outside the server, whose
  /// turn it is with the buttons for it, and the path it took, a stop at a
  /// time. The changes are the calls its runs made that came back without
  /// an error (runChanges.ts), and what landing its branches did.
  var outcomeStop = {};
  var KIND_WORD = { comment: 'Comment', status: 'Status', fields: 'Fields', created: 'Created', removed: 'Removed', message: 'Message', pullRequest: 'Pull request', other: 'Change', pr: 'Pull request' };
  var PR_SAID = { open: 'opened', draft: 'opened as a draft', updated: 'new commits pushed', existing: 'already open, left alone', unopened: 'branch pushed, not opened yet', linked: 'what this is about, not changed' };
  var andJoin = function (xs) { return xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]; };
  /// Whose turn it is comes from its newest message, as the reply box's
  /// one-tap answers do: an early answer's choices, already replied to,
  /// asked nothing of you once a later answer said there was nothing to do.
  /// Its choices stand until a run starts after its reply: the work an ask
  /// hands off starts before the reply comes back, and isn't acting on it.
  var turnOf = function (t, runs) {
    var follow = t.followUps || [];
    var newest = follow.length ? follow[follow.length - 1] : t;
    var since = (newest.reply && newest.reply.at) || newest.at;
    var acted = runs.some(function (r) { return r.startedAt && since && r.startedAt > since; });
    var choices = acted || newest.stage === 'deciding' ? [] : newest.choices || [];
    return {
      choices: choices,
      asksYou: newest.stage === 'needsYou' || choices.length > 0 || runs.some(function (r) { return r.state === 'question'; }),
      deciding: t.stage === 'deciding' || newest.stage === 'deciding',
    };
  };
  var outcome = function (t, parts) {
    var runs = [];
    [t].concat(t.followUps || []).forEach(function (x) { runs = runs.concat(x.runs || []); });
    var live = runs.filter(function (r) { return r.state === 'working'; })[0];
    var prs = threadPrs(t);
    var bad = t.stage === 'failed' || t.stage === 'stopped';
    var waiting = t.proposal && t.proposal.waiting ? t.proposal.items.filter(function (i) { return i.status === 'waiting'; }) : [];
    var waitingOk = t.stage === 'waiting' || waiting.length > 0;
    var turnNow = turnOf(t, runs);
    var choices = turnNow.choices;
    var asksYou = turnNow.asksYou;
    var deciding = turnNow.deciding;
    // What the repo's CI said about what it pushed, from its newest watched run:
    // failed and handed back is the manager's to fix; failing and sent back
    // to the worker is still in its hands.
    var ciRun = runs.filter(function (r) { return r.ci; }).slice(-1)[0];
    var ci = ciRun ? ciRun.ci : null;
    var ciBad = !!ci && ci.state === 'failed' && !live;
    var ciFixing = !!ci && ci.state === 'fixing' && !live;
    var pushedPr = prs.filter(function (p) { return p.state === 'open' || p.state === 'draft' || p.state === 'updated'; })[0];
    var tone = live || deciding || ciFixing ? 'now' : waitingOk || asksYou || ciBad ? 'need' : bad ? 'bad' : 'ok';
    var badge = tone === 'now' ? (live ? 'Working' : ciFixing ? 'Fixing the build' : 'Deciding') : tone === 'need' ? (waitingOk ? 'Needs your OK' : 'Needs you') : tone === 'bad' ? (t.stage === 'stopped' ? 'Stopped' : 'Failed') : t.stage === 'answered' ? 'Answered' : t.stage === 'nothing' ? 'Nothing to do' : 'Done';

    // What changed: its calls, one card per kind and thing, then its PRs.
    var groups = [], byKey = {};
    runs.forEach(function (r) {
      (r.changes || []).forEach(function (c) {
        var k = c.kind + '|' + (c.target || c.server);
        var g = byKey[k];
        if (!g) groups.push(g = byKey[k] = { kind: c.kind, target: c.target, server: c.server, details: [], n: 0 });
        g.n++;
        if (c.detail && g.details.indexOf(c.detail) < 0) g.details.push(c.detail);
      });
    });
    // A pull request it opened or pushed to is a change; one the ticket or
    // the ask only names (linked), or that was open already, is what the
    // work is about: said apart, and never "your turn".
    var about = [];
    prs.forEach(function (p) { (p.state === 'linked' || p.state === 'existing' ? about : groups).push({ kind: 'pr', target: prLabel(p), url: p.url, state: p.state, details: [], n: 1 }); });
    // A pull request it commented on is already a card: that card links to
    // it, rather than the same PR twice.
    var flat = function (s) { return String(s || '').replace(/\s+/g, '').toLowerCase(); };
    about = about.filter(function (a) {
      var same = groups.filter(function (g) { return g.kind !== 'pr' && flat(g.target) === flat(a.target); });
      same.forEach(function (g) { g.url = g.url || a.url; });
      return !same.length;
    });
    var lastDetail = function (g) { return g.details[g.details.length - 1] || ''; };
    var phrase = function (g, prev) {
      var it = g.target && prev && prev.target === g.target ? 'it' : (g.target || 'it');
      var to = lastDetail(g);
      if (g.kind === 'comment') return (g.n > 1 ? 'left ' + g.n + ' comments on ' : 'commented on ') + it;
      if (g.kind === 'status') return to && !/^transition \d+$/.test(to) ? 'moved ' + it + ' to ' + to : it === 'it' ? 'changed its status' : 'changed the status of ' + it;
      if (g.kind === 'fields') { var n = /^(\d+) field/.exec(to); return 'set ' + (n ? plural(Number(n[1]), 'field', 'fields') : 'fields') + ' on ' + it; }
      if (g.kind === 'created') return 'created ' + (g.target || (to ? '“' + to + '”' : 'something new'));
      if (g.kind === 'removed') return 'removed something' + (g.target ? ' on ' + it : '');
      if (g.kind === 'message') return 'posted a message' + (g.target ? ' in ' + g.target : '');
      if (g.kind === 'pullRequest') return (to || 'acted on') + ' ' + it;
      if (g.kind === 'pr') return g.state === 'open' || g.state === 'draft' ? 'opened ' + g.target : g.state === 'updated' ? 'pushed to ' + g.target : null;
      return 'made a change' + (g.target ? ' on ' + g.target : ' in ' + g.server);
    };
    var phrases = [];
    groups.forEach(function (g, i) { var p = phrase(g, groups[i - 1]); if (p) phrases.push(p); });
    var cap1 = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };
    var headline = live ? 'Working on it' + (live.step && live.step.total ? ': step ' + live.step.index + ' of ' + live.step.total + (live.step.name ? ', ' + live.step.name.toLowerCase().replace(/[-_]+/g, ' ') : '') : '')
      : deciding ? 'Working out what to do'
      : waitingOk ? (waiting.length ? 'Wants to ' + waiting[0].title.charAt(0).toLowerCase() + waiting[0].title.slice(1) + (waiting.length > 1 ? ', and ' + (waiting.length - 1) + ' more' : '') : 'Waiting for an OK to start')
      : ciBad ? 'The build is failing on ' + (pushedPr ? prLabel(pushedPr) : 'its branch')
      : ciFixing ? 'Fixing the failing build on ' + (pushedPr ? prLabel(pushedPr) : 'its branch')
      : !bad && phrases.length ? cap1(andJoin(phrases.slice(0, 3))) + (phrases.length > 3 ? ', and more' : '')
      // Its own first line, without the tags and labels a report starts with.
      : String(t.headline || '').replace(/<\/?[a-z][\w-]*>/gi, ' ').replace(/^\s*(Result|Summary|Answer)\s*:\s*/i, '').replace(/\s+/g, ' ').trim() || badge;
    var started = runs.length ? Math.min.apply(null, runs.map(function (r) { return r.startedAt; })) : 0;
    var ended = runs.length && !live ? Math.max.apply(null, runs.map(function (r) { return r.endedAt || r.startedAt; })) : 0;
    var pushed = prs.some(function (p) { return p.state === 'open' || p.state === 'draft' || p.state === 'updated'; });
    var sub = [
      ended && ended > started ? (bad ? 'stopped after ' : 'took ') + secs(ended - started) : live ? 'started ' + when(started) : '',
      t.costUSD ? money(t.costUSD) + (live ? ' so far' : '') : '',
      runs.length ? plural(runs.length, 'run', 'runs') : '',
      runs.length && !live && !pushed && runs.some(function (r) { return /nothing to push|no repo changed/i.test(r.landed || ''); }) ? 'no code changed' : '',
    ].filter(Boolean).join(' · ');

    var chipsLabel = waitingOk ? 'It wants to' : live ? 'Changed so far' : bad ? 'Changed before it stopped' : 'What changed';
    var chips = waitingOk ? waiting.map(function (i) { return h('div', { class: 'oc-chip' }, h('span', { class: 'oc-kind', text: 'Proposed' }), h('b', { text: i.title }), i.detail ? h('span', { class: 'oc-cd', text: i.detail }) : null); })
      : groups.map(function (g) {
        var text = g.kind === 'comment' ? (g.n > 1 ? g.n + ' comments on ' : 'On ') + (g.target || g.server)
          : g.kind === 'status' ? (g.target || g.server) + (lastDetail(g) && !/^transition \d+$/.test(lastDetail(g)) ? ' → ' + lastDetail(g) : '')
          : g.target || g.server;
        // A tracker that only gives a transition number names no status: say what happened.
        var detail = g.kind === 'pr' ? PR_SAID[g.state] || '' : g.kind === 'comment' ? (lastDetail(g) ? '“' + lastDetail(g) + '”' : '')
          : g.kind === 'status' ? (lastDetail(g) && !/^transition \d+$/.test(lastDetail(g)) ? '' : 'status changed')
          : g.details.slice(0, 2).join(' · ') || (g.kind === 'fields' ? 'fields updated' : '');
        var inner = [h('span', { class: 'oc-kind', text: KIND_WORD[g.kind] || 'Change' }), h('b', { class: 'oc-ct', text: text }), detail ? h('span', { class: 'oc-cd', text: detail }) : null];
        return g.url ? h('a', { class: 'oc-chip', href: g.url, target: '_blank', rel: 'noopener', title: 'Open ' + text }, inner) : h('div', { class: 'oc-chip' }, inner);
      });
    // The build, beside what it changed: passed, being fixed, or handed back.
    var failUrl = ci && (ci.failing || []).map(function (c) { return c.url; }).filter(Boolean)[0];
    if (ci && !waitingOk && ci.state !== 'unknown') {
      var ciIn = [h('span', { class: 'oc-kind', text: 'Build' }),
        h('b', { class: 'oc-ct', text: ci.state === 'passed' ? (ci.checks ? (ci.checks === 1 ? 'Its check passed' : 'All ' + ci.checks + ' checks passed') : 'Checks passed') : (ci.failing && ci.failing[0] ? ci.failing[0].name : 'A check failed') }),
        h('span', { class: 'oc-cd', text: (ci.state === 'passed' ? 'on ' : ci.state === 'failed' ? 'failing, handed to you · ' : 'failing, ' + w.name + ' is fixing it · ') + (pushedPr ? prLabel(pushedPr) : 'its branch') })];
      chips.push(failUrl ? h('a', { class: 'oc-chip oc-ci ' + ci.state, href: failUrl, target: '_blank', rel: 'noopener', title: 'Open the build' }, ciIn) : h('div', { class: 'oc-chip oc-ci ' + ci.state }, ciIn));
    }
    var changesBlock = chips.length ? h('div', { class: 'oc-changes' }, h('span', { class: 'label', text: chipsLabel }), h('div', { class: 'oc-chips' }, chips))
      // Only when every run was watched: one from before changes were kept says nothing either way.
      : null;
    // Said with "nothing needed" in one line when there's nothing else to say.
    var nothingChanged = !chips.length && runs.length && !live && !waitingOk && runs.every(function (r) { return r.changes; });
    var aboutBlock = about.length ? h('div', { class: 'oc-changes' }, h('span', { class: 'label', text: 'What it’s about' }),
      h('div', { class: 'oc-chips' }, about.map(function (g) {
        return h('a', { class: 'oc-chip oc-chip-about', href: g.url, target: '_blank', rel: 'noopener', title: 'Open ' + g.target },
          h('span', { class: 'oc-kind', text: 'Pull request' }), h('b', { class: 'oc-ct', text: g.target }), h('span', { class: 'oc-cd', text: g.state === 'existing' ? 'already open, left alone' : 'mentioned, not changed by it' }));
      }))) : null;

    // Whose turn, and the buttons for it.
    var focusReply = function () { if (input && input.isConnected) { input.focus(); input.scrollIntoView({ block: 'nearest' }); } };
    var followUp = w.enabled ? h('button', { type: 'button', class: 'btn', text: 'Ask a follow-up', onclick: focusReply }) : null;
    var said = h('div', { 'aria-live': 'polite' });
    var turn = function (cls, label, title, text, buttons) {
      return h('aside', { class: 'oc-turn ' + cls, 'aria-label': label }, h('span', { class: 'oc-turn-l', text: label }), h('b', { class: 'oc-turn-t', text: title }), text ? h('p', { text: text }) : null,
        h('div', { class: 'oc-turn-b' }, buttons.filter(Boolean)), said);
    };
    var decide = function (approve, button, label) {
      var ids = waiting.map(function (i) { return i.candidateId; });
      var restore = busy(button, label);
      api('POST', '/api/proposals/' + encodeURIComponent(t.proposal.batchId), { approve: approve ? ids : [], skip: approve ? [] : ids }).then(function (x) {
        restore(); said.textContent = '';
        if (x.ok === false) { said.appendChild(msg(x)); return; }
        refreshCounts(); livePoke(w.id, 300);
      }, function () { restore(); });
    };
    var reply = function (text, button) {
      var restore = busy(button, 'Sending…');
      api('POST', '/api/ask', { worker: w.id, message: text, replyTo: t.id }).then(function (x) {
        restore(); said.textContent = '';
        if (x.ok === false) { said.appendChild(msg(x)); return; }
        livePoke(w.id, 150);
      }, function () { restore(); });
    };
    // Only a pull request it opened waits on a review because of it. New
    // commits on one already open (often a teammate's it keeps moving) are a
    // change, said above; its author and reviewers see them on their PR.
    var review = prs.filter(function (p) { return p.state === 'open' || p.state === 'draft'; });
    var panel = waitingOk && waiting.length && data.youManage ? turn('need', 'Your turn', 'OK the work?', w.trust === 'probation' ? w.name + ' asks before any work. Nothing has changed yet.' : 'It asks first because this acts outside the server. Nothing has changed yet.', [
        (function () { var b = h('button', { type: 'button', class: 'btn go', text: waiting.length === 1 ? 'OK, run it' : 'OK, run all ' + waiting.length }); b.onclick = function () { decide(true, b, 'Starting…'); }; return b; })(),
        (function () { var b = h('button', { type: 'button', class: 'btn', text: 'Not now' }); b.onclick = function () { decide(false, b, 'Skipping…'); }; return b; })()])
      : waitingOk ? turn('need', 'Waiting', 'Waiting for an OK', 'Its manager says yes or no. Nothing has changed yet.', [])
      : asksYou && choices.length ? turn('need', 'Your turn', 'Pick what it does next', null, choices.map(function (c) { var b = h('button', { type: 'button', class: 'btn', text: c }); b.onclick = function () { reply(c, b); }; return b; }).concat([w.enabled ? h('button', { type: 'button', class: 'linkish', style: 'font-size:12.5px;align-self:flex-start', text: 'Or say something else', onclick: focusReply }) : null]))
      : asksYou ? turn('need', 'Your turn', 'It asked you something', 'Its question is below. Answer in the box at the bottom.', [w.enabled ? h('button', { type: 'button', class: 'btn go', text: 'Reply', onclick: focusReply }) : null])
      : ciBad ? turn('need', 'Your turn', 'Fix the failing build', ci.note, [
        failUrl ? h('a', { class: 'btn go', href: failUrl, target: '_blank', rel: 'noopener', text: 'Open the failing build ↗' }) : null,
        w.enabled ? h('button', { type: 'button', class: 'btn', text: 'Ask ' + w.name + ' to try again', onclick: function () {
          if (input) input.value = 'CI is still failing on ' + (pushedPr ? prLabel(pushedPr) : 'the branch') + (ci.failing && ci.failing[0] ? ' (' + ci.failing[0].name + ')' : '') + '. Read the failing build and fix it on the same branch.';
          focusReply();
        } }) : null,
        pushedPr ? h('a', { class: 'btn', href: pushedPr.url, target: '_blank', rel: 'noopener', text: 'Open ' + prLabel(pushedPr) + ' ↗' }) : null])
      : ciFixing ? turn('now', 'Nothing needed yet', w.name + ' is fixing the build', ci.note, [])
      : live ? turn('now', 'Nothing needed yet', w.name + ' is on it', 'You’ll hear here, and in Slack, if it gets stuck or needs a decision.', [
        h('button', { type: 'button', class: 'btn', text: 'Watch it live', onclick: function () { watchRun(live.runId, w.name + ' · ' + live.title); } }),
        data.youManage ? stopRunButton(live.runId, w) : null])
      : deciding ? turn('now', 'Nothing needed yet', 'It’s working out what to do', 'It answers, or proposes work, in a moment.', [])
      : bad ? turn('bad', 'Your turn', document.getElementById('wl-fail-' + t.id) || runs.some(function (r) { return r.state === 'failed' || r.state === 'interrupted'; }) ? 'Pick how to carry on' : 'It didn’t finish', t.error || runs.map(function (r) { return r.error; }).filter(Boolean)[0] || 'What went wrong is below.', [
        h('button', { type: 'button', class: 'btn go', text: 'See the options', onclick: function () { var el = document.getElementById('wl-fail-' + t.id); if (el && el.firstChild) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); else focusReply(); } }), followUp])
      : review.length ? turn('info', 'Your turn', review.length === 1 ? 'Review the pull request' : 'Review the ' + review.length + ' pull requests', null,
        review.slice(0, 2).map(function (p) { return h('a', { class: 'btn go', href: p.url, target: '_blank', rel: 'noopener', text: 'Open ' + prLabel(p) + ' ↗' }); }).concat([followUp]))
      : null;
    // Done, and nothing asked of you: a line, not a panel with nothing to press.
    var doneLine = panel ? (nothingChanged ? h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'Nothing changed outside the server.' }) : null)
      : h('p', { class: 'oc-done' }, icon('check', 14), h('span', { text: (nothingChanged ? 'Nothing changed outside the server · ' : '') + 'Nothing needed from you.' }),
      w.enabled ? h('button', { type: 'button', class: 'linkish', style: 'font-size:13px;color:var(--go)', text: 'Ask a follow-up', onclick: focusReply }) : null);

    // The path it took: the thread's own stops, then whose turn it is, said
    // as what's asked of them. Amber only when the work is held up on you;
    // a pull request waiting for review is calm blue.
    var you = waitingOk ? { label: 'Your turn', sub: 'OK the work', state: 'need', detail: 'Nothing happens until you OK it, or say not now.' }
      : asksYou ? { label: 'Your turn', sub: choices.length ? 'pick what’s next' : 'answer its question', state: 'need', detail: 'It’s waiting on your answer.' }
      : ciBad ? { label: 'Your turn', sub: 'fix the build', state: 'need', detail: ci.note }
      : bad ? { label: 'Your turn', sub: 'carry on or retry', state: 'need', detail: 'The work stopped. Carry on, retry or leave it.' }
      : tone === 'now' ? { label: 'You', sub: 'only if needed', state: 'next', detail: 'Nothing needed yet. You’ll hear if it gets stuck.' }
      : review.length ? { label: 'Your turn', sub: review.length === 1 ? 'review the PR' : 'review ' + review.length + ' PRs', state: 'info', detail: 'The work is done. The pull request it opened waits for a person to review it.' } : null;
    // The server's step names, in the words the rest of the card uses.
    var path = (t.progress && t.progress.length ? t.progress : [{ label: whoFor(t), state: 'done', at: t.at }]).map(function (p) {
      return p.label === 'Answer' ? Object.assign({}, p, { label: 'Reported back', detail: p.detail || 'It wrote up what it found, below.' }) : p;
    }).concat(you ? [you] : []);
    var CLS = { done: 'ok', now: 'now', need: 'need', failed: 'bad', next: 'todo', skipped: 'todo', info: 'info' };
    var firstOpen = -1;
    path.forEach(function (p, i) { if (firstOpen < 0 && (p.state === 'now' || p.state === 'need' || p.state === 'failed')) firstOpen = i; });
    // Open on the stop that's moving or held up; with nothing held up, on
    // none: a finished path is a row of ticks, a click away from detail.
    var at = outcomeStop[t.id] != null && outcomeStop[t.id] < path.length ? outcomeStop[t.id] : firstOpen;
    var aboutStop = h('div', { class: 'oc-about', 'aria-live': 'polite' });
    var stops = h('ol', { class: 'oc-path', 'aria-label': 'How it got there' });
    var drawPath = function () {
      stops.replaceChildren.apply(stops, path.map(function (p, i) {
        var cls = CLS[p.state] || 'todo';
        var next = path[i + 1];
        return h('li', { class: 'oc-stop ' + cls + (next ? ' to-' + (CLS[next.state] || 'todo') : '') },
          h('button', { type: 'button', 'aria-pressed': i === at ? 'true' : 'false', onclick: function () { at = i; outcomeStop[t.id] = i; drawPath(); } },
            h('span', { class: 'oc-mark', 'aria-hidden': 'true' }, cls === 'ok' ? icon('check', 12) : cls === 'bad' ? icon('x', 12) : cls === 'need' ? '!' : ''),
            h('span', { class: 'oc-st' }, h('b', { text: p.label }), p.sub ? h('span', { text: p.sub }) : p.at ? h('span', { text: clock(p.at) }) : null)));
      }));
      aboutStop.hidden = at < 0;
      if (at < 0) return;
      var p = path[at];
      aboutStop.replaceChildren(h('b', { text: p.label }), h('span', { text: p.detail || (p.at ? when(p.at) : (CLS[p.state] === 'todo' ? 'Not yet.' : '')) }));
    };
    drawPath();

    var iconFor = tone === 'ok' ? icon('check', 20) : tone === 'bad' ? icon('x', 20) : tone === 'need' ? h('b', { text: '!' }) : h('span', { class: 'wl-dot live' });
    // A finished work thread lays these out itself (drawDetail): its pieces.
    if (parts) return {
      tone: tone, sub: sub, panel: panel, changes: changesBlock, about: aboutBlock,
      head: h('div', { class: 'oc-head' }, h('span', { class: 'oc-icon', role: 'img', 'aria-label': badge }, iconFor),
        h('div', { class: 'oc-words' }, h('p', { class: 'oc-headline', text: headline }), sub ? h('span', { class: 'oc-sub', text: sub }) : null)),
      way: path.length > 1 ? h('section', { class: 'oc-way', 'aria-label': 'How it got there' }, stops, aboutStop, runCalls(t.runs)) : null,
    };
    // Its stage is already the badge above the title: the icon says it here.
    return [h('div', { class: 'oc oc-' + tone, role: 'region', 'aria-label': 'What happened' },
        h('div', { class: 'oc-main' },
          h('div', { class: 'oc-head' }, h('span', { class: 'oc-icon', role: 'img', 'aria-label': badge }, iconFor),
            h('div', { class: 'oc-words' }, h('p', { class: 'oc-headline', text: headline }), sub ? h('span', { class: 'oc-sub', text: sub }) : null)),
          changesBlock, aboutBlock, doneLine),
        panel),
      path.length > 1 ? h('section', { class: 'oc-way', 'aria-label': 'How it got there' }, h('span', { class: 'label', text: 'How it got there' }), stops, aboutStop, runCalls(t.runs)) : null];
  };
  var outcomeMark = function (t) {
    var said = [t.headline].concat(t.runs.map(function (r) { return (r.summary || '') + ' ' + (r.landed || ''); })).join(' ');
    var wrote = t.runs.some(function (r) { return r.result && r.result.name !== 'pull-requests.md'; });
    var k = t.stage === 'deciding' || t.stage === 'running' ? null
      : t.stage === 'waiting' || t.stage === 'needsYou' ? ['alert', 'need', 'Needs you']
      : t.stage === 'failed' || t.stage === 'stopped' ? ['x', 'bad', t.stage === 'failed' ? 'Failed' : 'Stopped']
      : t.stage === 'nothing' || t.stage === 'declined' ? ['dots', '', 'Nothing to do']
      : threadPrs(t).length ? ['branch', 'go', plural(threadPrs(t).length, 'pull request', 'pull requests')]
      : /comment/i.test(said) ? ['slack', '', 'Commented']
      : wrote ? ['doc', 'ok', 'Wrote a report']
      : /nothing to push|no repo changed|no changes/i.test(said) ? ['minus', '', 'No changes']
      : ['tick', 'ok', 'Done'];
    if (!k) return h('span', { class: 'wl-oc' }, h('span', { class: 'wl-dot live', role: 'img', 'aria-label': 'Working' }));
    return h('span', { class: 'wl-oc ' + k[1], role: 'img', 'aria-label': k[2], title: k[2] }, icon(k[0], 14));
  };
  var inFilter = function (t) {
    if (filter === 'mine') return t.source === 'ask' && !t.team && (!t.by || t.by === me);
    if (filter === 'team') return !!t.team;
    if (filter === 'scheduled') return t.source === 'schedule' || t.source === 'runNow';
    if (filter === 'prs') return threadPrs(t).length > 0;
    if (filter === 'triggers') return t.source === 'trigger' && !t.team;
    if (filter === 'followUps') return t.source === 'followUp' && !t.team;
    if (filter === 'needs') return t.stage === 'waiting' || t.stage === 'needsYou';
    if (filter === 'look') return !!t.stalled;
    return true;
  };
  /// Every thread loaded: the page, and the stalled ones from further back
  /// that the first page carries for "Needs a look".
  var allLoaded = function () { return data ? data.threads.concat(data.stalledThreads || []) : []; };
  /// A thread's stalled run, in it or in one of its replies.
  var stalledRunOf = function (t) {
    var runs = t.runs.concat.apply(t.runs, (t.followUps || []).map(function (f) { return f.runs; }));
    return runs.filter(function (r) { return r.stalled; })[0] || null;
  };
  var matches = function (t) {
    var words = q.value.trim().toLowerCase();
    return !words || (ticketKey(t) + ' ' + titleOf(t) + ' ' + t.headline + ' ' + (t.by || '') + ' ' + (t.team ? t.team.name : '') + ' ' + t.runs.map(function (r) { return r.title; }).join(' ')).toLowerCase().indexOf(words) >= 0;
  };
  var row = function (t) {
    var on = t.id === sel;
    var sr = t.stalled ? stalledRunOf(t) : null;
    var meta = sr ? 'Needs a look' : t.stage === 'running' || t.stage === 'deciding' ? secs(Date.now() - t.at) : t.stage === 'failed' || t.stage === 'stopped' ? (t.stage === 'failed' ? 'Failed' : 'Stopped') : t.stage === 'waiting' || t.stage === 'needsYou' ? 'Needs you' : t.costUSD ? money(t.costUSD) : '';
    // Why it stopped, where the list says what each thing came to.
    var sub = whoFor(t) + ' · ' + (sr ? 'stopped at ' + sr.stalled.step + (sr.stalled.error ? ': ' + sr.stalled.error : '') : t.stage === 'running' ? 'running' : t.stage === 'deciding' ? 'deciding' : t.stage === 'done' && mixedRuns(t.runs) ? runsSaid(t.runs) : t.headline);
    return h('button', { class: 'wl-row' + (on ? ' on' : '') + (t.stage === 'nothing' || t.stage === 'declined' ? ' quiet' : ''), role: 'option', 'aria-selected': on ? 'true' : 'false', onclick: function () { sel = t.id; pickedRun = null; state.wlSel[w.id] = sel; drawList(); drawDetail(true); } },
      outcomeMark(t),
      (function () { var k = ticketKey(t); return h('span', { class: 'wl-title', title: titleOf(t) }, k ? keyPill(k) : null, keyless(titleOf(t), k)); })(),
      h('span', { class: 'wl-meta' + (sr || t.stage === 'waiting' || t.stage === 'needsYou' ? ' need' : t.stage === 'failed' || t.stage === 'stopped' ? ' bad' : ''), text: meta }),
      h('span', { class: 'wl-sub', text: sub }),
      h('span', { class: 'wl-meta', text: dayLabel(t.lastAt || t.at) === 'Today' ? clock(t.lastAt || t.at) : new Date(t.lastAt || t.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }));
  };
  /// How a thread's separate runs came out, its headline being only one's.
  var runsSaid = function (runs) {
    var done = runs.filter(function (r) { return r.state === 'done'; }).length;
    return done === runs.length ? 'all done' : done + ' of ' + runs.length + ' done';
  };
  /// The run picked in the list, of a thread with several.
  var pickedRun = null;
  var showRun = function (runId) {
    var el = document.getElementById('wl-run-' + runId);
    if (el) el.scrollIntoView({ block: 'start' });
  };
  /// One run of a thread with several, under it: named only by the thread's
  /// first, the others couldn't be found in the list at all.
  var RUN_STAGE = { working: 'running', question: 'needsYou', approval: 'needsYou', done: 'done', failed: 'failed' };
  var RUN_SAYS = { running: 'Running', needsYou: 'Needs you', failed: 'Failed', stopped: 'Stopped' };
  var runRow = function (t, r) {
    var on = t.id === sel && pickedRun === r.runId;
    var stage = RUN_STAGE[r.state] || 'stopped';
    var k = keyIn(r.title), at = r.endedAt || r.startedAt;
    return h('button', { class: 'wl-row wl-child' + (on ? ' on' : ''), role: 'option', 'aria-selected': on ? 'true' : 'false', onclick: function () { sel = t.id; pickedRun = r.runId; state.wlSel[w.id] = sel; drawList(); drawDetail(true); showRun(r.runId); } },
      outcomeMark({ stage: stage, headline: r.summary || '', runs: [r] }),
      h('span', { class: 'wl-title', title: r.title }, k ? keyPill(k) : null, keyless(r.title, k)),
      h('span', { class: 'wl-meta' + (stage === 'needsYou' ? ' need' : stage === 'failed' || stage === 'stopped' ? ' bad' : ''), text: RUN_SAYS[stage] || (r.costUSD ? money(r.costUSD) : '') }),
      h('span', { class: 'wl-sub', text: r.summary || (r.step ? r.step.name : '') }),
      h('span', { class: 'wl-meta', text: dayLabel(at) === 'Today' ? clock(at) : new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }));
  };
  var drawList = function () {
    if (!data) return;
    var counts = { all: data.threads.length, needs: 0, look: (data.stalledThreads || []).length, prs: 0, triggers: 0, followUps: 0, mine: 0, team: 0, scheduled: 0 };
    data.threads.forEach(function (t) {
      if (t.stage === 'waiting' || t.stage === 'needsYou') counts.needs++;
      if (t.stalled) counts.look++;
      if (threadPrs(t).length) counts.prs++;
      if (t.source === 'trigger' && !t.team) counts.triggers++;
      if (t.source === 'followUp' && !t.team) counts.followUps++;
      if (t.source === 'ask' && !t.team && (!t.by || t.by === me)) counts.mine++;
      if (t.team) counts.team++;
      if (t.source === 'schedule' || t.source === 'runNow') counts.scheduled++;
    });
    // Only the kinds it has; a filter left on one that has emptied goes back to All.
    if (filter !== 'all' && !counts[filter]) { filter = 'all'; state.wlFilter = 'all'; }
    // What each filter keeps, on hover: "Follow-ups" says nothing on its own.
    var CHIP_SAYS = {
      all: 'Everything ' + w.name + ' has worked on, newest first.',
      needs: 'Waiting on a person: an OK, an answer, or a failed build handed back.',
      look: 'Runs that stopped on a failed step and wait for someone to retry, skip or stop them, however long ago.',
      prs: 'Work that opened a pull request, pushed to one, or is about one.',
      triggers: 'Set off by a trigger: something new in a tool, Slack, or another system.',
      followUps: 'Work the server started after a push: fixing a failing build, answering review comments, updating the ticket.',
      mine: 'What you asked ' + w.name + ' yourself.',
      team: 'Pieces of a team’s task.',
      scheduled: 'Its own rounds, on its schedule or from Run now.',
    };
    var shownChips = [['all', 'All'], ['needs', 'Needs you'], ['look', 'Needs a look'], ['prs', 'Pull requests'], ['triggers', 'Triggers'], ['followUps', 'Follow-ups'], ['mine', 'Asked by me'], ['team', 'Team work'], ['scheduled', 'Scheduled']].filter(function (c) { return c[0] === 'all' || counts[c[0]]; });
    // All on its own filters nothing.
    chips.hidden = shownChips.length < 2;
    chips.replaceChildren.apply(chips, shownChips.map(function (c) {
      return h('button', { class: 'chip small' + (c[0] === 'needs' || c[0] === 'look' ? ' need' : ''), 'aria-pressed': filter === c[0] ? 'true' : 'false', title: CHIP_SAYS[c[0]] || null, text: c[1] + ' · ' + counts[c[0]], onclick: function () { filter = c[0]; state.wlFilter = c[0]; drawList(); } });
    }));
    var shown = (filter === 'look' ? allLoaded() : data.threads).filter(function (t) { return inFilter(t) && matches(t); });
    var keepScroll = list.scrollTop;
    var nodes = [], lastDay = null;
    // Work on the same ticket, again and again (a check, a retest, a
    // wrap-up), is one entry where the newest is: "N runs", the rest under it.
    var byKey = {};
    shown.forEach(function (t) { var k = ticketKey(t); if (k) (byKey[k] = byKey[k] || []).push(t); });
    shown.forEach(function (t) {
      var k = ticketKey(t), same = k && byKey[k].length > 1 ? byKey[k] : null;
      if (same && same[0] !== t) return;
      var day = dayLabel(t.lastAt || t.at);
      if (day !== lastDay) { nodes.push(h('div', { class: 'wl-day', text: day })); lastDay = day; }
      var addRuns = function (x) { if (x.runs.length > 1) x.runs.forEach(function (r) { nodes.push(runRow(x, r)); }); };
      if (!same) { nodes.push(row(t)); addRuns(t); return; }
      // Open while one of them is the one picked; picking the entry opens it.
      var open = same.some(function (x) { return x.id === sel; });
      var first = row(t);
      // Separate pieces of work on the same ticket, not runs: said as how many more.
      first.children[2].prepend(h('span', { class: 'wl-runs', text: '+' + (same.length - 1) + ' more', title: plural(same.length - 1, 'more piece', 'more pieces') + ' of work on ' + k + '. Open this one to see ' + (same.length === 2 ? 'it' : 'them') + ' under it.' }));
      first.classList.add('wl-grouped');
      nodes.push(first);
      addRuns(t);
      if (open) same.slice(1).forEach(function (x) { var r = row(x); r.classList.add('wl-child'); r.title = 'More work on ' + k + ', ' + (x.source === 'followUp' ? 'started by the server after a push' : 'started separately') + '.'; nodes.push(r); addRuns(x); });
    });
    if (!nodes.length) nodes.push(h('p', { class: 'muted', style: 'padding:24px 16px;text-align:center', text: data.threads.length ? 'Nothing matches.' : 'Nothing yet. Ask ' + w.name + ' something, or press Run now.' }));
    if (data.nextBefore) nodes.push(more);
    // Ephemeral work is purged 2 hours after it goes quiet (ephemeralPurge.ts),
    // so a worker that runs hourly shows only its last couple of runs. Said
    // here, or the list reads as if the rest went missing.
    if (w.ephemeral) nodes.push(h('p', { class: 'faint', style: 'padding:12px 16px;font-size:12px', text: 'Only recent work shows here. ' + w.name + ' is ephemeral, so its work is removed 2 hours after it ends. What it did, without the content, stays in the decision log.' }));
    list.replaceChildren.apply(list, nodes);
    list.scrollTop = keepScroll;
  };
  /// A stalled run in this thread: where it stopped, why, and Retry, Skip
  /// and Stop for whoever may move it on (POST /api/runs/:id/resume is
  /// OrgService.carryOn). Nothing else moves it, and it counts toward
  /// "runs need a look" until someone does.
  var stalledPanel = function (t) {
    var r = stalledRunOf(t);
    if (!r) return null;
    var move = function (how, b, doing) {
      var restore = busy(b, doing);
      api('POST', '/api/runs/' + encodeURIComponent(r.runId) + '/resume', { how: how }).then(function (x) {
        restore();
        if (x.ok === false) { alert(x.error); return; }
        livePoke(w.id, 0);
      });
    };
    var retry = h('button', { class: 'btn small', text: 'Retry the step', title: 'Run "' + r.stalled.step + '" again from where it stopped.' });
    retry.onclick = function () { move('retry', retry, 'Retrying…'); };
    var skip = h('button', { class: 'btn small quiet', text: 'Skip it', title: 'Carry on past "' + r.stalled.step + '" as if it had worked.' });
    skip.onclick = function () {
      if (!window.confirm('Skip "' + r.stalled.step + '" and carry on as if it had worked?')) return;
      move('skip', skip, 'Skipping…');
    };
    return h('section', { class: 'panel stack', style: 'gap:8px;margin:12px 14px;padding:14px 16px;box-shadow:inset 0 3px 0 var(--need);border-color:color-mix(in srgb, var(--need) 45%, transparent)' },
      h('div', { class: 't-kind', text: 'Needs a look' }),
      h('p', { style: 'margin:0' }, '“' + r.title + '” stopped at its ', h('b', { text: r.step.name || r.stalled.step }), ' step ', ago(r.endedAt || r.startedAt), ', after its retries, and waits until someone moves it on.'),
      r.stalled.error ? h('p', { class: 'msg err', style: 'margin:0', text: r.stalled.error }) : null,
      data.youManage
        ? h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' }, retry, skip, stopRunButton(r.runId, w), h('button', { class: 'btn small quiet', text: 'Step logs', onclick: function () { runLogs(r.runId, w.name + ' · ' + r.title); } }))
        : h('p', { class: 'muted', style: 'margin:0;font-size:12.5px', text: 'Only ' + w.name + '’s manager or an admin can retry or stop it.' }));
  };
  /// What people told its runs while they ran, oldest first: why a run
  /// changed course, in the thread for anyone reading it later.
  var toldPanel = function (t) {
    var runs = t.runs.concat.apply(t.runs, (t.followUps || []).map(function (f) { return f.runs; }));
    var said = [];
    runs.forEach(function (r) { (r.told || []).forEach(function (x) { said.push(x); }); });
    if (!said.length) return null;
    said.sort(function (a, b) { return a.at - b.at; });
    return h('section', { class: 'stack', style: 'gap:8px;margin:14px 0' },
      h('div', { class: 't-kind', text: 'Told while it ran' }),
      said.map(function (x) {
        return h('div', { class: 'panel stack', style: 'gap:4px;padding:10px 12px;box-shadow:none;border-color:var(--need)' },
          h('span', { style: 'font-size:12.5px' }, h('b', { text: x.by + ' told it' }), h('span', { class: 'faint', text: (x.step ? ' while it was on ' + x.step : '') + ' · ' + clock(x.at) })),
          h('span', { text: '“' + x.text + '”' }));
      }));
  };
  var detailKey = '', detailId = null;
  // Like a chat: after you send, the thread follows the bottom for a while,
  // so your message and its answer are on screen; it follows new messages
  // whenever you're already at the bottom; and a thread with replies opens
  // on the latest of them.
  var stickUntil = 0;
  var detailScroller = function () { return detail.querySelector('.wl-detail-body'); };
  var drawDetail = function (force) {
    if (!data) return;
    var t = threadFor(allLoaded(), sel) || data.threads[0];
    if (t && sel && t.id !== sel) { sel = t.id; state.wlSel[w.id] = sel; drawList(); }
    if (!t) {
      cur = null; drawComposer();
      detail.replaceChildren(h('div', { class: 'wl-detail-in' }, h('div', { class: 'wl-empty muted' }, data.threads.length ? 'Pick something on the left to see it in full.' : ['Nothing between you yet. ', w.enabled ? h('button', { class: 'linkish', style: 'color:var(--go);font-size:inherit', text: 'Give ' + w.name + ' a task', onclick: function () { newTaskDialog(w); } }) : null, w.enabled ? (w.cadence ? ', or press Run now.' : '.') : '']), composer));
      return;
    }
    if (!sel) { sel = t.id; state.wlSel[w.id] = sel; }
    var key = JSON.stringify([t.id, t.stage, t.selfStage, t.headline, t.progress, t.reply && t.reply.text.length, t.choices, t.proposal, (t.followUps || []).length, prsOf(t), (data.mayTell || []).length, t.runs.map(function (r) { return [r.state, r.step.index, r.summary, r.rating, (r.changes || []).length, (r.told || []).length]; })]);
    if (!force && key === detailKey) return;
    detailKey = key;
    var ctx = { waiting: data.waiting, youManage: data.youManage, merge: true };
    var liveRun = t.runs.filter(function (r) { return r.state === 'working' || r.state === 'paused'; })[0];
    // One run: its title says what the work is; what was asked sits under it.
    var one = t.runs.length === 1 ? t.runs[0] : null;
    var asked = t.source === 'ask' || t.source === 'trigger' || t.source === 'colleague' || t.source === 'followUp';
    // A kind in brackets ("[Errand] …") is a tag, not part of the title.
    var heading = one ? one.title : titleOf(t);
    var kindTag = /^\[([^\]]{1,20})\]\s*/.exec(heading);
    if (kindTag) heading = heading.slice(kindTag[0].length);
    // What a trigger brought, in a line; the request as sent (the preface,
    // the fenced data) a click away rather than under the title.
    var tp = asked ? triggerParts(t.prompt) : null;
    var plain = asked ? stripPreface(t.prompt) : '';
    var ask = asked && one && !tp && plain !== heading ? plain : '';
    var source = tp ? h('div', { class: 'row', style: 'gap:8px;font-size:12.5px' },
      // Its key sits in the title, linked.
      h('span', { class: 'faint', text: 'Set off by ' + tp.via + ' · “' + tp.trigger + '”' })) : null;
    var hk = ticketKey(t);
    heading = keyless(heading, hk);
    var original = tp ? h('details', { class: 't-report wl-original' }, h('summary', null, 'Original request'), h('pre', { class: 'watch-raw', text: plain })) : null;
    cur = t; drawComposer();
    var hadFocus = document.activeElement === input, caret = [input.selectionStart, input.selectionEnd];
    var pills = h('span', { style: 'display:contents' });
    // Three ways to show it. While anything is moving, or a run is paused
    // mid-way, the card, its steps and what it's doing now, as before. A
    // thread with no run at all reads as a chat: what was asked, what it
    // said. Finished work leads with what needs you and what it found;
    // what changed and how it got there follow, the path folded.
    var turns = [t].concat(t.followUps || []);
    var worked = turns.some(function (x) { return x.runs.length || (x.proposal && x.proposal.items.length); });
    var moving = !!liveRun || turns.some(function (x) { return x.stage === 'running' || x.stage === 'deciding'; });
    // A question that failed before any run (out of budget, say) is a chat
    // too: the question, then why it failed once, with Retry.
    var chatStage = function (x) { return x.stage === 'answered' || x.stage === 'nothing' || x.stage === 'done' || x.stage === 'failed' || x.stage === 'stopped'; };
    var chat = !worked && !moving && turns.every(chatStage)
      && turns.some(function (x) { return x.reply || x.stage === 'failed' || x.stage === 'stopped'; });
    var failBox = h('div', { id: 'wl-fail-' + t.id }, failedPanel(t, w, data.youManage));
    var detailBody;
    if (chat) {
      detailBody = [];
      turns.forEach(function (x, i) {
        // What a trigger brought is the header's "Original request", not a
        // bubble; the server picking it up again later is a quiet line.
        if (byMachine(x)) detailBody.push(i === 0 ? triggerAsk(x) : sysLine(x));
        else detailBody.push(h('div', { class: 'wl-chat-me' },
          h('div', { class: 'bubble-me', text: stripPreface(x.prompt) }),
          h('span', { class: 'faint', style: 'font-size:12px', text: (x.by && x.by !== me ? x.by : 'You') + ' · ' + clock(x.at) })));
        if (x.reply) detailBody.push(threadReply(x, w));
        else if (x.stage === 'failed' || x.stage === 'stopped') {
          // The thread's own failure has the panel with Retry; a reply's is a line.
          detailBody.push(i === 0 ? failBox : h('p', { class: 'wl-chat-err', text: x.error || x.headline || 'It didn’t finish.' }));
        }
      });
    } else if (worked && !moving) {
      var o = /** @type {any} */ (outcome(t, true));
      // Failed: the failure, with Retry, is what needs you. A bar above it
      // pointing down at it ("See the options") said the same thing twice.
      var failedHere = t.stage === 'failed' || t.stage === 'stopped';
      detailBody = [stalledPanel(t),
        failedHere ? failBox : o.panel ? h('div', { class: 'oc-bar' }, o.panel) : h('div', { class: 'oc-calm oc-' + o.tone }, o.head),
        // What it changed, a line of pills under what needs you: above the
        // report, which can run long enough to bury it.
        o.changes || o.about ? h('div', { class: 'oc-chipsrow oc-' + o.tone }, o.changes, o.about) : null,
        toldPanel(t), failedHere ? null : failBox];
      // One fold for how it went: the path and its tool calls go into the
      // card's own "every step" section, rather than a second fold beside it.
      var card = threadCard(t, w, ctx);
      var howFold = card.querySelector('details.t-how');
      var howSays = 'How it got there' + (o.sub ? ' · ' + o.sub : '');
      if (howFold) {
        var howSum = howFold.querySelector('summary');
        if (howSum) howSum.textContent = howSays;
        if (o.way) howFold.insertBefore(o.way, howSum ? howSum.nextSibling : howFold.firstChild);
        detailBody.push(card);
      } else {
        detailBody.push(card, o.way ? h('details', { class: 'oc-fold' }, h('summary', null, howSays), o.way) : null);
      }
    } else {
      detailBody = [stalledPanel(t), outcome(t), toldPanel(t), failBox, threadCard(t, w, ctx),
        liveRun && !(t.progress && t.progress.length > 1) ? h('section', { class: 'stack', style: 'gap:8px;margin-top:14px' }, h('div', { class: 't-kind', text: 'What it’s doing' }), liveRunView(liveRun.runId, true)) : null];
    }
    var fresh = h('div', { class: 'wl-detail-in' + (chat ? ' wl-chat' : worked && !moving ? ' wl-work' : '') },
      h('div', { class: 'wl-detail-head' },
        h('div', { class: 'row', style: 'gap:10px;flex-wrap:nowrap' },
          h('span', { class: 'row', style: 'gap:8px;flex:1;min-width:0;font-size:12.5px' },
            // Where it stands, and its pull requests, are the card's below.
            h('span', { class: 'faint' }, t.team ? ['For ', h('button', { class: 'linkish', style: 'color:var(--go);font-size:12.5px', text: t.team.name, onclick: function () { go('team', { teamId: t.team.id }); } })] : whoFor(t), ' · ' + when(t.at) + (t.costUSD ? ' · ' + money(t.costUSD) : ''))),
          liveRun && (data.youManage || (data.mayStop || []).indexOf(liveRun.runId) >= 0) ? stopRunButton(liveRun.runId, w) : null,
          liveRun ? h('button', { class: 'btn small', text: 'Watch live', onclick: function () { watchRun(liveRun.runId, w.name + ' · ' + liveRun.title); } }) : null,
          // Its logs, for whoever may stop it: how each step ended and why.
          one && one.runId && data.youManage ? h('button', { class: 'btn small quiet', text: 'Step logs', title: 'How each step of its run went, and why it ended as it did: for when something looks wrong.', onclick: function () { runLogs(one.runId, w.name + ' · ' + one.title); } }) : null),
        h('h2', { class: 'wl-detail-title' }, hk ? keyPill(hk, tp && /^https?:\/\//.test(tp.link) ? tp.link : null) : null, kindTag ? h('span', { class: 'wl-kind', text: kindTag[1] }) : null, heading),
        source,
        ask ? h('p', { class: 'wl-detail-ask', text: '“' + (ask.length > 300 ? ask.slice(0, 299).trim() + '…' : ask) + '”' }) : null,
        original,
        ephemeralNote(t, w, liveRun)),
      // The live activity sits inside the timeline's running step.
      h('div', { class: 'wl-detail-body' }, detailBody),
      h('div', { class: 'wl-detail-foot' },
        t.team ? h('button', { class: 'linkish', style: 'color:var(--go);font-size:13px', text: 'Open the team task', onclick: function () { go('team', { teamId: t.team.id }); } }) : null),
      composer);
    var pp = prPills(t, fresh);
    if (pp) pills.replaceWith(pp); else pills.remove();
    // The same thread redrawn keeps the reader's place; another one starts at its top.
    var was = detailScroller();
    var atBottom = !!was && was.scrollHeight - was.scrollTop - was.clientHeight < 80;
    var opened = t.id !== detailId;
    detail.replaceChildren(t.id === detailId ? keepPlace(detail.firstChild, fresh) : fresh);
    detailId = t.id;
    var now_ = detailScroller();
    if (now_ && (Date.now() < stickUntil || (opened ? (t.followUps || []).length > 0 : atBottom))) now_.scrollTop = now_.scrollHeight;
    if (hadFocus) { input.focus(); input.setSelectionRange(caret[0], caret[1]); }
    if (nowBarSync) nowBarSync();
  };
  q.oninput = drawList;
  threadOpener[w.id] = { alive: function () { return list.isConnected; }, open: function (id) {
    sel = id; state.wlSel[w.id] = id;
    // A filter or search that hides it would leave nothing marked on the left.
    var t = data && threadFor(allLoaded(), id);
    if (t && !(inFilter(t) && matches(t))) { filter = 'all'; state.wlFilter = 'all'; q.value = ''; }
    drawList(); drawDetail(true);
    detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, tell: function (id) {
    // The bar's "Tell it something" on this tab: the thread, and its reply
    // box ready to send to the run, rather than a second box in the bar.
    this.open(id);
    asNew = false; drawComposer(); input.focus();
  }, showLook: function () {
    // The head badge: the list, down to the runs that stopped, the newest picked.
    filter = 'look'; state.wlFilter = 'look'; q.value = '';
    var first = allLoaded().filter(function (t) { return t.stalled; })[0];
    if (first) { sel = first.id; state.wlSel[w.id] = sel; }
    drawList(); drawDetail(true);
    list.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } };
  // Until the first load, say so in both panes, so the page doesn't jump
  // from empty to full.
  if (!liveFor(w.id).data) {
    list.replaceChildren(h('p', { class: 'muted', style: 'padding:24px 16px;text-align:center', text: 'Loading…' }));
    detail.replaceChildren(h('div', { class: 'wl-empty muted', text: 'Loading ' + w.name + '’s work…' }));
  }
  liveSubscribe(w.id, Object.assign(function (x) {
    data = withPendingTask(w.id, x);
    var found = null;
    if (moreDone) { moreDone(); moreDone = null; }
    // Opened from a row on the Runs tab: the thread that run belongs to.
    if (state.wlFindRun && state.wlFindRun.worker === w.id) {
      var hit = thoughtFor(x.threads, state.wlFindRun);
      if (hit) { found = state.wlFindRun.runId; sel = hit.id; pickedRun = found && hit.runs.length > 1 ? found : null; state.wlSel[w.id] = sel; state.wlFindRun = null; }
    }
    // Opened from "working now": the live thread, once it's in the list.
    if (state.wlLive === w.id) {
      var moving = x.threads.filter(function (t) { return t.stage === 'deciding' || t.stage === 'running'; })[0];
      if (moving) { sel = moving.id; state.wlSel[w.id] = sel; }
      state.wlLive = null;
    }
    drawList(); drawDetail(false);
    if (found && pickedRun === found) showRun(found);
  }, { alive: function () { return list.isConnected; } }));
  // How a worker goes about things, once, for whoever is new to them: the
  // list only makes sense knowing asks become proposals become runs.
  var intro = read('overgo-wl-intro') === '1' ? null : h('div', { class: 'wl-intro', role: 'note' },
    h('b', { text: 'How ' + w.name + ' works' }),
    h('ol', null,
      h('li', { text: 'Someone asks, a trigger fires, or the server spots a change' }),
      h('li', { text: w.name + ' works out what to do' + (w.trust === 'probation' ? ' and proposes it' : '') }),
      h('li', { text: w.trust === 'probation' ? 'You OK it' : 'It starts, asking first before anything outside the server' }),
      h('li', { text: 'It reports back here, and where it was asked' })),
    h('button', { type: 'button', class: 'btn small', text: 'Got it', onclick: function () {
      store('overgo-wl-intro', '1'); intro.remove();
      // The panes size to the window from where they start: they moved up.
      window.dispatchEvent(new Event('resize'));
    } }));
  // The list is as wide as you drag it, remembered; double-click its edge
  // to put it back.
  var listPane = h('div', { class: 'wl-left' }, h('div', { class: 'wl-tools' }, chips, q), list);
  var panes = h('div', { class: 'wl' }, listPane, detail);
  var keptW = Number(read('overgo-wl-w'));
  if (keptW > 0) panes.style.setProperty('--wl-w', keptW + 'px');
  var setW = function (px, keep) {
    var most = Math.max(320, panes.getBoundingClientRect().width * 0.6);
    px = Math.round(Math.max(260, Math.min(px, most)));
    panes.style.setProperty('--wl-w', px + 'px');
    if (keep) store('overgo-wl-w', String(px));
  };
  var grip = h('div', { class: 'wl-grip', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize the list', tabindex: '0', title: 'Drag to resize · double-click to reset' });
  grip.onpointerdown = function (e) {
    e.preventDefault();
    var x0 = e.clientX, w0 = listPane.getBoundingClientRect().width;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('on');
    grip.onpointermove = function (m) { setW(w0 + m.clientX - x0, false); };
    grip.onpointerup = function () { grip.onpointermove = null; grip.classList.remove('on'); setW(listPane.getBoundingClientRect().width, true); };
  };
  grip.onkeydown = function (e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setW(listPane.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 24 : -24), true);
  };
  grip.ondblclick = function () { store('overgo-wl-w', null); panes.style.removeProperty('--wl-w'); };
  listPane.appendChild(grip);
  return h('section', { class: 'stack', style: 'gap:12px', 'aria-label': w.name + '’s work' },
    intro,
    fitToWindow(panes));
}

/// This month in a line: runs, pull requests, failures, cost per PR. PRs
/// only for a worker that opens them; nothing before its first run.
function monthLine(w) {
  var m = w.month;
  if (!m || !m.runs) return null;
  var n = function (v, one, many) { return h('span', null, h('b', { style: 'font-weight:600;color:var(--ink)', text: String(v) }), ' ' + (v === 1 ? one : many)); };
  return h('div', { class: 'row faint', style: 'gap:14px;font-size:13px' },
    h('span', { text: 'This month' }), n(m.runs, 'run', 'runs'),
    m.pullRequests ? n(m.pullRequests, 'pull request', 'pull requests') : null,
    n(m.failed, 'failed', 'failed'),
    m.pullRequests ? h('span', null, h('b', { style: 'font-weight:600;color:var(--ink)', text: money(perPr(m)) }), ' per PR') : null,
    h('button', { class: 'linkish', style: 'font-size:13px', text: 'Reports →', onclick: function () { go('reports'); } }));
}

/// The list and the thread end at the window's bottom edge, however tall
/// the page above them is: their height is the window's less where they
/// start on the page, so what's scrolled inside them is never cut off.
/// Measured once they're on the page, and again when the window resizes.
function fitToWindow(el) {
  var measure = function () {
    if (!el.isConnected) { window.removeEventListener('resize', measure); return; }
    el.style.setProperty('--wl-top', Math.round(el.getBoundingClientRect().top + window.scrollY) + 'px');
  };
  // The worker's pinned head grows when the now bar or a banner shows up
  // after the page is drawn, pushing the panes down: measure again then.
  var grows = window.ResizeObserver ? new ResizeObserver(function () { if (el.isConnected) measure(); else grows.disconnect(); }) : null;
  requestAnimationFrame(function () { requestAnimationFrame(function () {
    measure();
    var head = /** @type {HTMLElement} */ (document.querySelector('.wk-sticky'));
    if (grows && head) grows.observe(head);
  }); });
  window.addEventListener('resize', measure);
  return el;
}

/// Every way to reach a worker or a team, with its own name filled in and
/// a copy button on each: here, Slack, Claude (MCP) and a script.
function reachView(kind, name, who, short) {
  var base = location.origin.replace('//0.0.0.0', '//localhost');
  var copyBlock = function (text) {
    var b = h('button', { class: 'btn small', text: 'Copy' });
    b.onclick = function () { copyText(text, b, 'Copy'); };
    return h('div', { class: 'reach-code' }, h('pre', { text: text }), b);
  };
  var lower = name.toLowerCase();
  var way = function (title, sub, blocks, extra) {
    return h('section', { class: 'panel pad stack', style: 'gap:10px' }, h('h2', { class: 'section-title', text: title }), sub ? h('p', { class: 'faint', text: sub }) : null, blocks.map(copyBlock), extra || null);
  };
  if (kind === 'process') return h('div', { class: 'stack', style: 'gap:16px' },
    h('p', { class: 'muted', text: processStarters(who) + ' these ways. Whoever puts something in hears when it’s done.' }),
    way('In Slack', 'If your admin connected Slack. /idea on its own shows where yours are.',
      (short ? ['/idea ' + short + ' let customers export reports to CSV'] : []).concat(['/idea ' + name + ': let customers export reports to CSV', '@overgo ' + name + ': let customers export reports to CSV'])),
    way('From a script', 'With a key from the Slack & Claude page. It answers with the new item.',
      ['curl -s ' + base + '/api/processes/' + encodeURIComponent(who.id) + '/items \\\n  -H "Authorization: Bearer $OVERCLI_ORG_TOKEN" -H "Content-Type: application/json" \\\n  -d \'' + JSON.stringify({ title: 'CSV export', brief: 'Let customers export reports to CSV.' }) + '\'']));
  var isWorker = kind === 'worker';
  return h('div', { class: 'stack', style: 'gap:16px' },
    h('p', { class: 'muted', text: isWorker
      ? (who ? who + ' can ask ' + name + ' things.' : 'Anyone who can see ' + name + ' can ask it things.') + ' However you ask, the answer and any work it starts land on its Conversation tab too.'
      : who + '. Its questions and its plan come back to whoever asked, here and in Slack.' }),
    way('In Slack', 'If your admin connected Slack. Mention the app anywhere, DM it, or use the slash command.', isWorker
      ? ['@overgo ' + name + ', what changed on the competitor’s pricing page this week?', '/worker ' + lower + ' ask what changed on the competitor’s pricing page this week?']
      : (short ? ['/team ' + short + ' what is the best thing on our roadmap?'] : []).concat(['/team ' + name + ': what is the best thing on our roadmap?']),
      h('p', { class: 'faint', style: 'font-size:13px', text: isWorker ? 'Name it and it takes the request; screenshots and the thread come along. Without a name, whoever fits best picks it up.' : 'The coordinator answers in the thread with its questions, then its plan for you to approve.' })),
    way('From Claude', 'Claude Code, Claude Desktop or Codex, once connected to your org on the Slack & Claude page. Then just say it:', [isWorker ? 'Ask ' + name + ' what changed on the competitor’s pricing page this week.' : 'Give ' + name + ' the task: what is the best thing on our roadmap?'],
      h('button', { class: 'linkish', style: 'color:var(--go);font-size:13.5px;align-self:flex-start', text: 'Connect Claude →', onclick: function () { go('connect'); } })),
    way('From a script', 'With a key from the Slack & Claude page. It answers at once with an id; the answer lands when it’s ready.', isWorker
      ? ['curl -s ' + base + '/api/ask \\\n  -H "Authorization: Bearer $OVERCLI_ORG_TOKEN" -H "Content-Type: application/json" \\\n  -d \'' + JSON.stringify({ worker: name, message: 'What changed this week?' }) + '\'', 'curl -s ' + base + '/api/asks/<id> -H "Authorization: Bearer $OVERCLI_ORG_TOKEN"']
      : ['curl -s ' + base + '/api/teams/brief \\\n  -H "Authorization: Bearer $OVERCLI_ORG_TOKEN" -H "Content-Type: application/json" \\\n  -d \'' + JSON.stringify({ team: name, text: 'What is the best thing on our roadmap?' }) + '\'']));
}

/// Slack channels where it answers "@overgo …" without being named. IDs or
/// channel links; the IDs are picked out of whatever is pasted.
function homeChannelsPanel(w) {
  var ids = w.slackHomeChannels || [];
  var sub = 'In these channels, "@overgo …" goes to ' + w.name + ' without naming it. A channel several workers share goes to whichever fits.';
  var body;
  if (w.youManage) {
    var input = h('input', { type: 'text', placeholder: 'C012AB3CD, C034EF5GH or channel links', 'aria-label': 'Home channels', style: 'flex:1;min-width:220px' });
    input.value = ids.join(', ');
    var note = h('span', { 'aria-live': 'polite' });
    var save = h('button', { class: 'btn small', text: 'Save' });
    save.onclick = function () {
      var next = (input.value.toUpperCase().match(/\b[CG][A-Z0-9]{6,}\b/g) || []).filter(function (c, i, all) { return all.indexOf(c) === i; });
      var restore = busy(save, 'Saving…');
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { slackHomeChannels: next.length ? next : null } }).then(function (x) {
        restore(); note.textContent = ''; note.className = '';
        if (x.ok === false) { note.appendChild(msg(x)); return; }
        w.slackHomeChannels = next; input.value = next.join(', ');
        note.className = 'msg ok'; note.textContent = 'Saved';
      });
    };
    body = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, input, save, note);
  } else {
    body = h('p', { text: ids.length ? ids.join(', ') : 'None yet.' });
  }
  return h('section', { class: 'panel pad stack', style: 'gap:10px' }, h('h2', { class: 'section-title', text: 'Home channels' }), h('p', { class: 'faint', text: sub }), body,
    h('p', { class: 'faint', style: 'font-size:13px', text: 'Channel ID: in Slack, channel details → bottom. Invite the overgo bot there too (/invite @overgo).' }));
}

/// Pages beside a rail that lists them, each with a line on what it holds,
/// so the rail alone says what's there. pages: [{ id, title, intro, sum,
/// body }]. opts.key: the state field that remembers the open page.
/// opts.numbered: steps taken in order (Setup), with Step n of N, Back and
/// Next, and opts.foot said beside them.
function railPages(pages, opts) {
  var ids = pages.map(function (p) { return p.id; });
  var rail = h('nav', { class: 'wz-rail', 'aria-label': opts.label });
  var main = h('div', { class: 'wz-main stack' });
  var show = function (i, scroll) {
    state[opts.key] = pages[i].id;
    rail.replaceChildren.apply(rail, pages.map(function (p, n) {
      return h('button', { type: 'button', class: 'wz-step', 'aria-current': n === i ? (opts.numbered ? 'step' : 'page') : 'false', onclick: function () { show(n, true); } },
        opts.numbered ? h('span', { class: 'wz-n', text: String(n + 1) }) : h('span', { class: 'wz-n wz-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'wz-t' }, h('b', { text: p.title }), p.sum ? h('span', { class: 'wz-sum', text: p.sum }) : null));
    }));
    var p = pages[i];
    var foot = opts.numbered ? h('div', { class: 'wz-foot' },
      i > 0 ? h('button', { type: 'button', class: 'btn', text: 'Back', onclick: function () { show(i - 1, true); } }) : null,
      h('span', { style: 'flex:1' }),
      opts.foot ? h('span', { class: 'faint', style: 'font-size:12.5px', text: opts.foot }) : null,
      i < pages.length - 1 ? h('button', { type: 'button', class: 'btn go', text: 'Next: ' + pages[i + 1].title, onclick: function () { show(i + 1, true); } }) : null) : null;
    main.replaceChildren.apply(main, [
      h('div', { class: 'stack', style: 'gap:4px' }, opts.numbered ? h('span', { class: 'label', text: 'Step ' + (i + 1) + ' of ' + pages.length }) : null,
        h('h2', { class: 'wz-title', text: p.title }), p.intro ? h('p', { class: 'faint', style: 'margin:0', text: p.intro }) : null)]
      .concat(p.body.filter(Boolean), foot ? [foot] : []));
    // Anything on the page that reads live (its History) reads again.
    [].forEach.call(main.querySelectorAll('.wk-history'), function (el) { if (el._reload) el._reload(); });
    // A page starts at its top, under the pinned head.
    if (scroll) {
      var head = /** @type {HTMLElement} */ (document.querySelector('.wk-sticky'));
      var top = main.getBoundingClientRect().top + window.scrollY - (head ? head.getBoundingClientRect().bottom : 0) - 16;
      if (window.scrollY > top) window.scrollTo({ top: Math.max(0, top) });
    }
  };
  show(Math.max(0, ids.indexOf(state[opts.key])), false);
  // How tall the pinned head is, so the rail sticks below it.
  setTimeout(function () { var head = /** @type {HTMLElement} */ (document.querySelector('.wk-sticky')); if (head) document.documentElement.style.setProperty('--wk-head', head.offsetHeight + 'px'); }, 0);
  return h('div', { class: 'wz' }, rail, main);
}

/// A coding worker: pointed at a repo or workspace, so its work lands as
/// branches. Trusted, it goes ahead; on probation it still asks.
function codingTag() {
  return h('span', { class: 'tag go', title: 'Works in a repo or workspace: its changes arrive as branches for a person to review. Trusted, it goes ahead without asking.', text: 'Coding' });
}

function viewWorker() {
  return Promise.all([api('GET', '/api/workers/' + encodeURIComponent(state.workerId) + '/detail'), api('GET', '/api/workers'),
    state.me.admin ? api('GET', '/api/admin/people') : Promise.resolve({ ok: false }), api('GET', '/api/repos').catch(function () { return { ok: false }; }),
    api('GET', '/api/teams').catch(function () { return []; })]).then(function (r) {
    var d = r[0], all = r[1], ppl = r[2], places = r[3] && r[3].ok !== false ? r[3] : { repos: [], workspaces: [] }, teams = r[4];
    if (d.ok === false) return [msg(d)];
    var w = d.worker;
    var out = h('div');
    var setTrust = function (level) {
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/trust', { trust: level }).then(function (x) { if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else render(); });
    };
    var rd = d.readiness;
    var RUNG = { probation: 'Asks before work', trusted: 'Trusted', autonomous: 'On its own' };
    var explain = rd.level === 'probation' ? 'It proposes each run’s work and asks before anything leaves the server. ' : rd.level === 'trusted' ? 'It starts its own runs, and still asks before anything that changes something outside the server: a ticket, a message, a push. ' : 'It starts its own work and acts outside the server without asking. ';
    var trustCard = card('trust', 'Trust level', null, [
      h('ol', { class: 'rungs', 'aria-label': 'Trust levels' }, ['probation', 'trusted', 'autonomous'].map(function (lvl) {
        var at = ['probation', 'trusted', 'autonomous'];
        return h('li', { 'data-l': lvl, class: lvl === rd.level ? 'on' : at.indexOf(lvl) < at.indexOf(rd.level) ? 'past' : lvl === rd.readyFor ? 'next' : '', 'aria-current': lvl === rd.level ? 'step' : null },
          RUNG[lvl], lvl === rd.readyFor ? h('span', { class: 'faint', text: ' · ready' }) : null);
      })),
      h('p', { style: 'font-size:13.5px', text: explain }, h('span', { class: 'muted', text: rd.reason })),
      // Its manager's call, whatever its record says: the record only
      // says when it's earned it. Autonomy stays an admin's call.
      (function () {
        if (!w.youManage) return null;
        var up = rd.level === 'probation' ? 'trusted' : rd.level === 'trusted' && state.me.admin ? 'autonomous' : null;
        var earned = up && rd.readyFor === up;
        return h('div', { class: 'stack', style: 'gap:6px' },
          h('div', { class: 'row' },
            up ? h('button', { class: 'btn ' + (earned ? 'go' : '') + ' small', text: up === 'trusted' ? 'Trust it to start its own work' : 'Let it act on its own', onclick: function () { setTrust(up); } }) : null,
            rd.level !== 'probation' ? h('button', { class: 'btn quiet small', text: 'Back to asks before work', onclick: function () { setTrust('probation'); } }) : null),
          up && !earned ? h('span', { class: 'faint', style: 'font-size:12.5px', text: up === 'trusted'
            ? 'Its record doesn’t show it yet, but it’s your call. Trusted, it starts its own runs and still asks before anything that changes something outside the server.'
            : 'On its own, it acts outside the server without asking. Only for work you’d never want to check first.' }) : null);
      })(),
      out]);

    var settings = null;
    if (w.youManage) {
      var reports = h('select', { 'aria-label': 'Reports to' }, h('option', { value: '', text: 'Nobody, it’s at the top' }),
        all.filter(function (x) { return x.id !== w.id; }).map(function (x) { return h('option', { value: x.id, text: x.name, selected: !!(w.reportsTo && w.reportsTo.id === x.id) }); }));
      // An empty pick is no pick: the server reads it as the visibility.
      var picked = w.audience && ((w.audience.people || []).length || (w.audience.groups || []).length || (w.audience.roles || []).length) ? w.audience : null;
      var whoAsks = audiencePicker({
        label: 'Who can ask it',
        kind: picked || w.visibility === 'team' ? 'picked' : w.visibility === 'org' ? 'everyone' : 'manager',
        audience: picked,
        managerGroupsOf: !picked && w.visibility === 'team' ? w.managerSlackUserId : null,
        onChange: function () { drawOthers(); later('who', function () { var v = whoAsks.value(); return { visibility: v.kind === 'everyone' ? 'org' : 'private', audience: v.audience }; }); },
      });
      // Then what happens when they do: whose asks start straight away, and
      // who approves the rest. An admin's; one card with who may ask.
      var starts = audiencePicker({
        label: 'Starts work for', readOnly: !state.me.admin,
        kind: w.anyoneMayStart ? 'everyone' : w.startAudience ? 'picked' : 'manager', audience: w.startAudience,
        ownLabel: 'Only its manager', everyoneLabel: 'Anyone who can ask it', ownNote: 'Its manager, and ',
        onChange: function () { drawOthers(); later('starts', function () { var s = starts.value(); return { anyoneMayStart: s.kind === 'everyone', startAudience: s.kind === 'picked' ? s.audience : null }; }); },
      });
      var approvesPick = audiencePicker({
        label: 'Approves the rest', readOnly: !state.me.admin, noEveryone: true,
        kind: w.approvers ? 'picked' : 'manager', audience: w.approvers,
        ownLabel: 'Its manager', ownHint: 'Its manager decides, and admins.', ownNote: 'Its manager, and ',
        onChange: function () { drawOthers(); later('approves', function () { var a = approvesPick.value(); return { approvers: a.kind === 'picked' ? a.audience : null }; }); },
      });
      // What the three add up to, in a sentence or two, as they're picked.
      var othersNote = h('p', { class: 'faint', style: 'font-size:13px;margin-top:8px' });
      var drawOthers = function () {
        if (!starts || !approvesPick) return;
        var a = whoAsks.value(), s = starts.value(), p = approvesPick.value();
        var reads = !!d.changes && !d.changes.length;
        var who = a.kind === 'manager' ? 'Only its manager can ask it.' : a.kind === 'everyone' ? 'Anyone in the org can ask it.' : 'The people picked can ask it.';
        var why = d.changes && d.changes.length ? ', because ' + d.changes.slice(0, 3).join('; ') + (d.changes.length > 3 ? '; and more' : '') : '';
        var go = reads ? 'It only reads, so anyone who can ask it gets answers straight away.'
          : s.kind === 'everyone' ? 'What anyone who can ask it asks for starts straight away, as its manager’s would.'
          : s.kind === 'picked' ? 'What the people picked ask for starts straight away; anyone else’s waits for an OK' + why + '.'
          : 'What anyone else asks for waits for an OK' + why + '.';
        var ok = reads || s.kind === 'everyone' ? '' : p.kind === 'picked' ? ' Its manager or anyone picked under “Approves the rest” gives it, and each is asked in Slack.' : ' Its manager gives it.';
        othersNote.className = reads ? 'msg ok' : 'faint';
        othersNote.textContent = who + ' ' + go + ok;
      };
      drawOthers();
      var budget = h('input', { type: 'number', min: '1', step: '1', value: String(Math.round(w.budgetUSDPerMonth * 100) / 100), 'aria-label': 'Monthly budget' });
      var nameBox = h('input', { type: 'text', value: w.name, maxlength: '40', 'aria-label': 'Name', style: 'max-width:280px' });
      var tagline = h('input', { type: 'text', value: w.tagline || '', maxlength: '160', placeholder: 'What it does, in a line', 'aria-label': 'Tagline', style: 'max-width:480px' });
      var sched = scheduleEditor(w.cadence);
      var saved = h('div');
      // Where it works: one repo or one workspace of repos. Moving it swaps
      // the flow that ends in pushed branches for the new place's.
      var here = w.place && w.place.kind !== 'folder' ? w.place.name : '';
      var where = places.repos.length || places.workspaces.length ? h('select', { 'aria-label': 'Where it works' },
        !here ? h('option', { value: '', text: w.place ? 'Folder: ' + w.place.name : 'Nowhere yet: it can’t change code', selected: true }) : null,
        places.workspaces.map(function (x) { return h('option', { value: x.name, text: 'Workspace: ' + x.name + ' (' + x.repos.join(', ') + ')', selected: x.name === here }); }),
        places.repos.map(function (x) { return h('option', { value: x.name, text: 'Repo: ' + x.name, selected: x.name === here }); })) : null;
      // Handing a worker to someone else is an admin's call.
      var mgr = null;
      if (state.me.admin && ppl.ok !== false) {
        var candidates = ppl.people.filter(function (p) { return p.slackUserId; });
        mgr = h('select', { 'aria-label': 'Manager' },
          h('option', { value: '', text: w.managerSlackUserId ? 'No manager of its own' : !w.manager ? 'No manager' : w.managerInherited ? w.manager + ' (through its boss)' : w.manager + ' (not linked to Slack)', selected: !w.managerSlackUserId }),
          candidates.map(function (p) { return h('option', { value: p.slackUserId, text: p.name, selected: p.slackUserId === w.managerSlackUserId }); }));
        mgr._people = candidates;
      }
      var letGo = h('button', { class: 'btn danger', text: 'Let ' + w.name + ' go' });
      var armed = null;
      letGo.onclick = function () {
        if (!armed) {
          letGo.textContent = 'Yes, let ' + w.name + ' go';
          saved.textContent = ''; saved.appendChild(h('div', { class: 'msg err', role: 'alert', text: 'This takes ' + w.name + ' off the roster. Its finished work and journal stay, and its reports move up to its boss. You can bring it back from Workers. Press again to confirm.' }));
          armed = setTimeout(function () { armed = null; letGo.textContent = 'Let ' + w.name + ' go'; saved.textContent = ''; }, 6000);
          return;
        }
        clearTimeout(armed);
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/retire').then(function (x) {
          if (x.ok === false) { saved.textContent = ''; saved.appendChild(msg(x)); return; }
          go('workers');
        });
      };
      // One section per question a manager asks: when, who, how much, and
      // the irreversible ones apart at the bottom.
      // Each section saves as it's changed, like Access does, and says so
      // in its own header: no Save button to forget.
      var notes = {};
      var group = function (title, sub, body, key) {
        var note = key ? (notes[key] = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px;margin-left:8px' })) : null;
        return settingRow(title, sub, body, { note: note });
      };
      var saveNow = function (key, patch) {
        var note = notes[key] || (key === 'starts' || key === 'approves' ? notes.who : null);
        if (note) { note.className = 'faint'; note.textContent = 'Saving…'; }
        return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: patch }).then(function (x) {
          if (!note) return x;
          note.textContent = ''; note.className = '';
          if (x.ok === false) { note.appendChild(msg(x)); return x; }
          note.className = 'msg ok'; note.textContent = 'Saved';
          setTimeout(function () { if (note.isConnected && note.textContent === 'Saved') { note.textContent = ''; note.className = ''; } }, 2500);
          return x;
        });
      };
      // Typing and ticking settle first, so a burst of clicks is one save.
      var timers = {};
      var later = function (key, make) { clearTimeout(timers[key]); timers[key] = setTimeout(function () { saveNow(key, make()); }, 600); };
      // Its preferred flow: what its work goes through unless the ask names
      // another. Only worth asking with more than one.
      var flows = d.flows || [];
      var usual = flows.length > 1 ? h('select', { 'aria-label': 'Preferred flow' },
        h('option', { value: '', text: 'Let it choose (first: ' + flows[0].name + ')', selected: !d.preferredFlowId }),
        flows.map(function (f) { return h('option', { value: f.id, text: f.name, selected: f.id === d.preferredFlowId }); })) : null;
      // How many people it answers at once in Slack, each in their own thread.
      var atOnce = h('select', { 'aria-label': 'Conversations at once', style: 'max-width:200px' }, [1, 2, 3, 4, 5, 6].map(function (n) {
        return h('option', { value: String(n), text: n === 1 ? 'One at a time' : n + ' at once', selected: n === (w.answersAtOnce || 3) });
      }));
      // Changes save as they're made.
      sched.node.addEventListener('change', function () { later('when', function () { return { cadence: sched.value() }; }); });
      sched.node.addEventListener('input', function () { later('when', function () { return { cadence: sched.value() }; }); });
      reports.onchange = function () { saveNow('boss', { reportsTo: reports.value || null }); };
      if (mgr) mgr.onchange = function () {
        var who = mgr._people.filter(function (p) { return p.slackUserId === mgr.value; })[0];
        saveNow('boss', { manager: who ? { name: who.name, slackUserId: who.slackUserId } : null });
      };
      atOnce.onchange = function () { saveNow('slack', { answersAtOnce: Number(atOnce.value) }); };
      if (usual) usual.onchange = function () { saveNow('flow', { preferredFlowId: usual.value || null }); };
      tagline.onchange = function () { saveNow('tagline', { tagline: tagline.value }); };
      // A new name shows everywhere at once, so the page is drawn again.
      nameBox.onchange = function () {
        var to = nameBox.value.trim();
        if (!to || to === w.name) { nameBox.value = w.name; return; }
        saveNow('name', { name: to }).then(function (x) { if (x && x.ok !== false) setTimeout(render, 700); else nameBox.value = w.name; });
      };
      budget.onchange = function () {
        var n = Number(budget.value);
        if (!(n > 0)) { budget.value = String(Math.round(w.budgetUSDPerMonth * 100) / 100); return; }
        saveNow('budget', { budgetUSDPerMonth: n });
      };
      if (where) where.onchange = function () {
        if (!where.value || where.value === here) return;
        var note = notes.where;
        if (note) { note.className = 'faint'; note.textContent = 'Moving…'; }
        api('POST', '/api/repos/' + encodeURIComponent(where.value) + '/workers', { worker: w.id }).then(function (m) {
          if (note) { note.textContent = ''; note.className = ''; note.appendChild(msg(m, 'Moved')); }
          if (m.ok !== false) setTimeout(render, 800);
        });
      };
      // Each piece on its own, for the Setup step it belongs to.
      settings = {
        picture: group('Picture', 'Its face here and on what it posts in Slack. Pick one, or use a link to your own image.', [picturePicker(w, function (url) { return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { avatarUrl: url } }); },
          function () { return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/picture/pick', {}); })]),
        name: group('Name', 'What people call it, in Slack and here. Its old name keeps working.' + (w.formerNames && w.formerNames.length ? ' Also answers to ' + w.formerNames.join(', ') + '.' : ''), [nameBox], 'name'),
        tagline: group('Tagline', 'The line under its name, here and wherever it is listed.', [tagline], 'tagline'),
        when: group('On a schedule', 'On its own schedule, or only when someone asks.', [sched.node], 'when'),
        boss: group('Who it answers to', 'Its questions and approvals go here, climbing the chain if its boss can’t answer.', [
          h('div', { class: 'grid2' }, mgr ? h('label', { class: 'field' }, 'Manager', mgr) : h('div', { class: 'field' }, h('span', { text: 'Manager' }), h('span', { style: 'color:var(--ink)', text: w.manager || 'Nobody yet' })),
            h('label', { class: 'field' }, 'Reports to (another worker)', reports))], 'boss'),
        who: group('Who can ask it', 'Who may ask it, whose asks it starts on straight away, and who approves the rest. Anyone who can ask it can learn what its tools can reach.', [whoAsks.node,
          h('b', { style: 'font-size:13px;margin-top:10px', text: 'Starts work for' }), starts.node,
          h('b', { style: 'font-size:13px;margin-top:10px', text: 'Approves the rest' }), approvesPick.node,
          !state.me.admin ? h('p', { class: 'faint', style: 'font-size:12.5px', text: 'Only an admin changes whose asks start straight away and who approves.' }) : null,
          othersNote], 'who'),
        where: group('Where it works', 'The repo, or workspace of repos, it reads and changes. Its changes arrive as branches to open pull requests from.', [
          where ? h('div', { style: 'max-width:480px' }, where) : null,
          // A worker whose job only reads shouldn't hold a flow that pushes.
          where && flows.some(function (f) { return f.id.indexOf('org-pr-') === 0; }) ? h('div', { class: 'row', style: 'gap:10px;align-items:center' },
            h('button', { class: 'btn small', text: 'Stop it changing code', onclick: function (e) {
              if (!confirm(w.name + ' will no longer change code or push branches here. It keeps its other flows and still reads here.')) return;
              var restore = busy(e.target, 'Saving…');
              var note = notes.where;
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/stop-changing-code', {}).then(function (m) {
                restore();
                if (note) { note.textContent = ''; note.className = ''; note.appendChild(msg(m, 'It reads here and changes nothing')); }
                if (m.ok !== false) setTimeout(render, 800);
              });
            } }),
            h('span', { class: 'faint', style: 'font-size:12.5px', text: 'For a worker whose job only reads.' })) : null,
          where ? null
            : h('p', { class: 'faint', text: (w.place ? placeText(w.place) + '. ' : '') + (state.me.admin ? 'Connect a repo under Setup → Repos to let it change code there.' : 'An admin connects repos under Setup → Repos.') })], 'where'),
        slack: group('Answering in Slack', 'How many people it answers at once, each in their own thread. Its desk here, and its shifts, still take one thing at a time; each answer counts against its budget.', [atOnce], 'slack'),
        flow: usual ? group('How it works', 'The flow its work goes through, unless you name another of its flows when you ask (“use solve-ticket”).', [h('div', { style: 'max-width:480px' }, usual)], 'flow') : null,
        budget: group('Budget', 'At its budget it stops until the month turns. Its schedule and its triggers both count.', [h('label', { class: 'field', style: 'max-width:240px' }, 'Monthly budget (USD)', budget),
          h('span', { class: 'faint', text: money(w.spentThisMonthUSD) + ' spent so far this month.' })], 'budget'),
        letGo: settingRow('Pause or let go', 'Pausing keeps everything; letting go retires it for good.', [
          h('div', { class: 'row' },
            h('button', { class: 'btn', text: w.enabled ? 'Pause ' + w.name : 'Resume ' + w.name, onclick: function () {
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/paused', { paused: w.enabled }).then(function (x) { if (x.ok === false) { saved.textContent = ''; saved.appendChild(msg(x)); } else render(); });
            } }),
            letGo), saved], { danger: true }),
      };
    }

    // The job, readable at full width; its manager can rewrite it.
    var jobView = function () {
      var text = h('div', { style: 'white-space:pre-wrap;font-size:15px;line-height:1.65;max-width:84ch', text: d.jobDescription });
      var box = h('div', { class: 'sec-body', style: 'gap:16px' });
      var out = h('div', { 'aria-live': 'polite' });
      var edit = w.youManage ? h('button', { class: 'btn', text: 'Edit the job' }) : null;
      // Back to reading, in place: a whole re-render swaps the page and the
      // tall editor collapses under the reader, so the page flashes and jumps.
      var showJob = function (said) {
        var sec = box.closest('section');
        var bar = document.querySelector('.chrome');
        text.textContent = d.jobDescription;
        box.textContent = '';
        append(box, [said ? h('div', { class: 'msg ok', text: said }) : null, text]);
        if (edit) edit.hidden = false;
        // The editor was taller than the text: keep the job's top on screen.
        if (sec) {
          var floor = bar ? bar.getBoundingClientRect().bottom : 0;
          var top = sec.getBoundingClientRect().top;
          if (top < floor) window.scrollBy(0, top - floor - 12);
        }
      };
      if (edit) edit.onclick = function () {
        edit.hidden = true;
        var ta = h('textarea', { 'aria-label': w.name + '’s job', style: 'min-height:420px;font-size:14.5px;line-height:1.6' });
        ta.value = d.jobDescription;
        var save = h('button', { class: 'btn go', text: 'Save the job' });
        // A change to how it works, from the same ask: saved with the job.
        var pendingFlow = null, everyone = null;
        var flowBox = h('div', { class: 'stack', style: 'gap:10px' });
        // What saving changes, all three ways it shapes the worker, said
        // before the button: its job as a diff, how it works, what it knows.
        var before = d.jobDescription || '';
        var jobSum = h('span', { class: 'faint', style: 'font-size:12.5px' });
        var jobDiff = h('div');
        var drawJobDiff = function () {
          var ops = lineDiff(before, ta.value);
          var add = ops.filter(function (o) { return o.op === '+'; }).length, del = ops.filter(function (o) { return o.op === '-'; }).length;
          jobSum.textContent = add || del ? plural(add, 'line', 'lines') + ' added, ' + del + ' removed' : 'not changed yet';
          fill(jobDiff, diffLines(before, ta.value));
        };
        var typing = null;
        ta.addEventListener('input', function () { clearTimeout(typing); typing = setTimeout(drawJobDiff, 400); });
        var jobDetails = h('details', { class: 'jd-row' }, h('summary', null, h('b', { text: 'Its job' }), ' · ', jobSum), jobDiff);
        var whatChanges = h('section', { class: 'jd-changes', 'aria-label': 'What saving changes' },
          h('div', { class: 'tu-head', text: 'What saving changes' }),
          jobDetails,
          h('div', { class: 'jd-row' }, h('b', { text: 'How it works' }), flowBox),
          h('div', { class: 'jd-row' }, h('b', { text: 'What it knows' }),
            h('span', { class: 'faint', style: 'font-size:12.5px' }, 'Not changed by this. ',
              h('button', { class: 'linkish', style: 'font-size:12.5px;color:var(--go)', text: 'Change it on What it knows →', onclick: function () { state.jobPage = 'knows'; render(); } }))));
        save.onclick = function () {
          var restore = busy(save, 'Saving…');
          var base = '/api/workers/' + encodeURIComponent(w.id);
          var jobChanged = ta.value.trim() !== (d.jobDescription || '').trim();
          var saveJob = jobChanged || !pendingFlow ? api('POST', base + '/update', { patch: { jobDescription: ta.value } }) : Promise.resolve({ ok: true });
          saveJob.then(function (x) {
            if (x.ok === false) return x;
            if (jobChanged || !pendingFlow) d.jobDescription = ta.value.trim();
            return pendingFlow ? api('POST', base + '/how-it-works', { flowId: pendingFlow.flowId, yaml: pendingFlow.yaml, everyone: !!(everyone && everyone.checked) }) : x;
          }).then(function (x) {
            out.textContent = '';
            if (x.ok === false) { restore(); out.appendChild(msg(x)); return; }
            // A flow change redraws how it works too, so that one re-renders;
            // the button stays on Saving… until the new page is up.
            if (pendingFlow) { state.jobFlash = 'Saved ' + (jobChanged ? 'its job and ' : '') + 'how it works (' + pendingFlow.name + '). It works this way from its next run.'; render(); }
            else showJob(jobChanged ? 'Saved its job. It plans from this from its next run. How it works and what it knows didn’t change.' : 'Nothing changed.');
          });
        };
        // Say the change once: it's routed to its job, how it works, or
        // both, as the desktop's worker editor does, and written in for you
        // to read before saving.
        var ask = h('input', { type: 'text', 'aria-label': 'What should change', placeholder: 'Say what should change, e.g. “take screenshots of the pages you check”', style: 'flex:1;min-width:220px' });
        var rewrite = h('button', { class: 'btn', text: 'Rewrite it' });
        var note = h('div', { 'aria-live': 'polite', class: 'faint', style: 'font-size:13px' });
        var drawFlow = function (x) {
          flowBox.textContent = '';
          pendingFlow = x.flow || null; everyone = null;
          save.textContent = pendingFlow ? 'Save the job and how it works' : 'Save the job';
          var needs = (x.needsTools || []).map(function (s) {
            var give = h('button', { class: 'btn small go', text: 'Give it ' + s });
            var said = h('span', { class: 'faint', style: 'font-size:12.5px' });
            give.onclick = function () {
              var r = busy(give, 'Working…');
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/tools/request', { tool: s, why: 'For: ' + (x.ask || 'a change to how it works') }).then(function (y) {
                r(); said.textContent = '';
                if (y.ok === false) { said.appendChild(msg(y)); return; }
                give.disabled = true;
                said.textContent = y.given ? 'Given. Rewrite it again to change how it works too.' : 'Asked the admins. Rewrite it again once it’s given.';
              });
            };
            return h('div', { class: 'row', style: 'gap:8px;align-items:center' }, give, said);
          });
          if (!pendingFlow && !x.flowProblem) { flowBox.appendChild(h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Not changed. Rewrite it changes this too when what you ask is about how it carries the work out.' })); return; }
          var share = null;
          if (pendingFlow && pendingFlow.sharedWith.length) {
            var mine = !pendingFlow.othersNotYours.length;
            everyone = h('input', { type: 'checkbox' });
            everyone.disabled = !mine;
            share = h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;font-size:13px' }, everyone,
              h('span', { text: 'Change it for ' + pendingFlow.sharedWith.join(', ') + ' too' + (mine ? '' : ' (only their manager or an admin can)') + '. Left unticked, ' + w.name + ' gets its own copy.' }));
          }
          append(flowBox, [pendingFlow ? h('span', { class: 'faint', style: 'font-size:12.5px', text: plural(pendingFlow.changes.length, 'change', 'changes') + ' to ' + pendingFlow.name + ', the flow it runs:' }) : null,
            x.flowProblem ? h('div', { class: 'msg warn', text: x.flowProblem }) : null,
            needs,
            pendingFlow ? h('ul', { style: 'margin:0;padding-left:18px;font-size:13.5px' }, pendingFlow.changes.map(function (c) { return h('li', { text: c }); })) : null,
            pendingFlow && pendingFlow.notChanged ? h('div', { class: 'msg warn', text: 'Not changed: ' + pendingFlow.notChanged.join(' ') }) : null,
            pendingFlow ? h('details', null, h('summary', { text: 'Its steps after the change' }), flowStepList(pendingFlow.steps)) : null,
            share,
            pendingFlow ? h('button', { class: 'linkish', style: 'align-self:flex-start;font-size:12.5px', text: 'Keep how it works as it is', onclick: function () { drawFlow({}); } }) : null]);
        };
        rewrite.onclick = function () {
          if (!ask.value.trim()) { ask.focus(); return; }
          var restore = busy(rewrite, 'Working it out…');
          note.textContent = '';
          var said = ask.value;
          api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/revise', { ask: said, job: ta.value }).then(function (x) {
            restore();
            if (x.ok === false) { note.appendChild(msg(x)); return; }
            var before = ta.value;
            if (x.job) ta.value = x.job;
            ask.value = '';
            x.ask = said;
            drawFlow(x);
            drawJobDiff();
            jobDetails.open = true;
            append(note, [x.note ? h('p', { style: 'margin:0 0 4px', text: x.note }) : null,
              (x.job ? 'Its job is rewritten below' : 'Its job stays as it is') + (x.flow ? ', and how it works changes too (underneath)' : '') + '. Read it over, then save. ',
              h('button', { class: 'linkish', text: 'Undo', onclick: function () { ta.value = before; note.textContent = ''; drawFlow({}); } })]);
          });
        };
        ask.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); rewrite.click(); } };
        box.textContent = '';
        drawFlow({}); drawJobDiff();
        append(box, [h('p', { class: 'muted', text: 'This is what ' + w.name + ' plans every run from. Edit it below, or say what should change and press Rewrite it: that rewrites its job, and how it works when the change is about its steps. Nothing is saved until you look it over below and press Save.' }),
          h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, ask, rewrite), note, ta, whatChanges,
          h('div', { class: 'foot' }, save, h('button', { class: 'btn quiet', text: 'Cancel', onclick: function () { showJob(); } }), out)]);
        ask.focus();
      };
      // Said once after a save that redrew the page (how it works changed too).
      append(box, [state.jobFlash ? h('div', { class: 'msg ok', text: state.jobFlash }) : null, text]);
      state.jobFlash = null;
      // Suggestions from reviews of its runs, where the text they change is:
      // the same ones as on Performance, which also shows the runs behind them.
      var suggested = w.youManage ? tuningView(w, d, function (job) { d.jobDescription = job; showJob('Saved. It plans from this from its next run.'); }, { only: 'suggestions' }) : null;
      var first = (d.jobDescription || '').split('\n').filter(function (l) { return l.trim(); })[0] || '';
      // Everything that shapes how it works, a page at a time, as Setup is.
      return railPages([
        { id: 'instructions', title: 'Instructions', intro: 'What ' + w.name + ' plans every run from: what to do, what to skip, and where things live.',
          sum: d.tuningCount ? plural(d.tuningCount, 'suggested change', 'suggested changes') + ' waiting' : first.slice(0, 90),
          body: [suggested, h('section', { class: 'sec', 'aria-labelledby': 'jobh' }, h('div', { class: 'sec-head' }, h('h2', { id: 'jobh', class: 'label', text: 'The job it was hired for' }), edit), box)] },
        { id: 'notes', title: 'Notes it keeps', intro: 'What people told it. Every turn it plans reads these, alongside its instructions.', sum: 'What people told it to do differently', body: [journalView(w, 'notes')] },
        { id: 'how', title: 'How it works', intro: 'The steps its work goes through, and where it stops to ask.', sum: (d.flows || []).length ? (d.flows || []).map(function (f) { return f.name; }).join(', ') : 'Its steps', body: [howItWorksCard(w)] },
        { id: 'knows', title: 'What it knows', intro: 'Notes and files it reads before it works.', sum: 'What it reads before it works', body: [knowsCard(w, d)] },
        w.youManage ? { id: 'models', title: 'Models', intro: 'Which model each part of its work uses.', sum: 'Which model each step uses', body: [modelsCard(w)] } : null,
        { id: 'learned', title: 'What it has learned', intro: 'From your ratings and notes. It reads these alongside its job before every run.', sum: d.learned.length ? plural(d.learned.length, 'lesson', 'lessons') : 'Nothing yet',
          body: [h('section', { class: 'panel pad' }, d.learned.length ? h('ul', { style: 'margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;font-size:13.5px' }, d.learned.map(function (l) { return h('li', { text: l.note }); }))
            : h('p', { class: 'muted', style: 'font-size:13.5px;margin:0', text: 'Nothing yet. Answer “Was this useful?” under a result and it learns from that.' }))] },
        // Anyone else sees how it's set up here, since Setup is its manager's.
        w.youManage ? null : { id: 'glance', title: 'At a glance', intro: 'How it’s set up.', sum: 'Its schedule, tools and who it answers to', body: [aside] },
      ].filter(Boolean), { key: 'jobPage', label: 'Job sections' });
    };

    var st = workerStatus(w);
    var missing = (w.tools || []).filter(function (t) { return !t.ok; }).map(function (t) { return t.name; });
    // A tab it no longer has (an old link, or a button that still names
    // one) lands where that tab's content went. Settings sections map to
    // their Setup step.
    var moved = WORKER_TAB_MOVED[state.workerTab];
    if (moved) {
      if (moved[0] === 'activity') state.activityView = moved[1];
      if (moved[0] === 'setup') state.setupStep = moved[1] || { general: 'basics', access: 'where', history: 'review' }[state.settingsSection] || state.setupStep;
      state.settingsSection = null;
      state.workerTab = moved[0];
    }
    var tab = state.workerTab || 'talk';
    var change = w.youManage ? function () { state.workerTab = 'settings'; render(); } : null;
    var row = function (k, v, extra) {
      return h('div', { class: 'setup-row' }, h('span', { style: 'flex:1;min-width:0' }, h('span', { class: 'k', text: k }), h('span', { class: 'v', text: v }), extra || null),
        change ? h('button', { class: 'linkish', style: 'color:var(--go);font-size:13px', text: 'Change', onclick: change }) : null);
    };
    var pct = w.budgetUSDPerMonth > 0 ? Math.min(100, (w.spentThisMonthUSD / w.budgetUSDPerMonth) * 100) : 0;
    var job = h('div', { class: 'setup-row', style: 'align-items:flex-start' }, h('span', { style: 'flex:1;min-width:0' }, h('span', { class: 'k', text: 'Its job' }),
      h('span', { class: 'v', style: 'display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;font-size:13.5px', text: d.jobDescription })),
      h('button', { class: 'linkish', style: 'color:var(--go);font-size:13px;flex:none', text: w.youManage ? 'Read or edit' : 'Read', onclick: function () { state.workerTab = 'job'; render(); } }));
    var onItsOwn = card('own', 'On its own',
      (d.triggers || []).length || w.youManage ? h('button', { class: 'linkish', text: (d.triggers || []).length ? 'Triggers' : 'Add a trigger', onclick: function () { state.workerTab = 'triggers'; state.triggerOpen = !(d.triggers || []).length; render(); } }) : null, [
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('span', { class: 'faint', style: 'display:inline-flex' }, icon('sun', 15)), h('span', { style: 'font-size:13.5px', text: w.cadence ? w.schedule : 'No schedule: works when asked' })),
      (d.triggers || []).map(function (t) {
        return h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('span', { style: 'display:inline-flex;color:' + (t.enabled ? 'var(--go)' : 'var(--faint)') }, icon('bolt', 15)), h('span', { style: 'font-size:13.5px', text: t.name + (t.enabled ? '' : ' (off)') }));
      }),
      d.value && d.value.handled ? h('p', { class: 'faint', text: plural(d.value.handled, 'event', 'events') + ' handled this month' + (d.value.medianMinutes != null ? ', typically in ' + (d.value.medianMinutes < 1 ? 'under a minute' : Math.round(d.value.medianMinutes) + ' min') : '') + '.' }) : null]);
    var toAccess = function () { state.workerTab = 'settings'; state.settingsSection = 'access'; render(); };
    var accessBits = h('div', { class: 'stack', style: 'gap:8px;padding:12px 18px 6px' }, [
      h('div', { class: 'row', style: 'gap:8px' }, trustMeter(rd.level),
        rd.readyFor && rd.readyFor !== rd.level ? h('span', { class: 'faint', style: 'font-size:12.5px', text: 'ready for ' + RUNG[rd.readyFor].toLowerCase() }) : null),
      (w.tools || []).length ? h('div', { class: 'stack', style: 'gap:4px' }, w.tools.map(function (t) {
        return h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;font-size:13.5px' }, h('span', { class: 'sdot ' + (t.ok ? 'ok' : 'bad') }),
          h('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: t.name, text: t.name }),
          h('span', { class: 'faint', style: 'font-size:12px;flex:none', text: !t.ok ? 'not on server' : t.shared ? 'every worker' : t.scope && t.scope.mode === 'read' ? 'read only' : t.scope && t.scope.mode === 'only' ? 'some calls' : '' }));
      })) : h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'No tools yet.' }),
      (w.alwaysAllow || []).length || w.skipCheckpoints ? h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: [(w.alwaysAllow || []).length ? plural(w.alwaysAllow.length, 'step', 'steps') + ' always allowed' : '', w.skipCheckpoints ? 'runs through checkpoints' : ''].filter(Boolean).join(' · ') + '.' }) : null]);
    var aside = h('aside', { class: 'narrow', 'aria-label': 'Setup' },
      onItsOwn,
      card('setup', 'Setup', change ? h('button', { class: 'linkish', text: 'Settings', onclick: change }) : null, [accessBits, w.youManage ? h('div', { style: 'padding:0 18px' }, h('button', { class: 'linkish', style: 'font-size:13px', text: 'Tools and trust →', onclick: toAccess })) : null, h('div', { style: 'padding:2px 18px' },
        row('Runs', w.schedule + (w.nextRunAt ? ' · next ' + when(w.nextRunAt) : '')),
        row('Answers to', (w.manager || 'Nobody yet') + (w.managerInherited ? ' (through its boss)' : '')),
        w.reportsTo ? row('Reports to', w.reportsTo.name) : null,
        row('Who can ask it', VIS[w.visibility]),
        row('Works in', placeText(w.place)),
        h('div', { class: 'setup-row', style: 'flex-direction:column;align-items:stretch;gap:8px' },
          h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('span', { style: 'flex:1' }, h('span', { class: 'k', text: 'Budget' }), h('span', { class: 'v', text: money(w.spentThisMonthUSD) + ' of ' + money(w.budgetUSDPerMonth) + ' this month' })),
            change ? h('button', { class: 'linkish', style: 'color:var(--go);font-size:13px', text: 'Change', onclick: change }) : null),
          h('div', { class: 'meter' + (pct >= 85 ? ' high' : '') }, h('span', { style: 'width:' + pct.toFixed(0) + '%' }))),
        job)], true),
      card('learn', 'What it remembers', null, [
        d.learned.length ? h('ul', { style: 'margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;font-size:13.5px' }, d.learned.map(function (l) { return h('li', { text: l.note }); }))
          : h('p', { class: 'muted', style: 'font-size:13.5px', text: 'Nothing from you yet. Answer “Was this useful?” under a result and it reads that before every run.' }),
        h('p', { class: 'faint', text: 'In the last 30 days: ' + plural(d.stats.runs, 'run', 'runs') + (d.stats.failed ? ', ' + d.stats.failed + ' failed' : '') + (d.stats.usefulPct != null ? ', ' + d.stats.usefulPct + '% rated useful' : ', none rated yet') + '.' })]));

    // A list of people for a team-pull-request setting, saved as typed.
    var prPeople = function (w, key, label, none, hint) {
      var input = h('input', { type: 'text', value: (w[key] || []).join(', '), placeholder: none, 'aria-label': label, style: 'width:320px' });
      var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      var save = function (e) {
        var restore = busy(e.target, 'Saving…');
        var people = input.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        var patch = {}; patch[key] = people;
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: patch }).then(function (x) { restore(); out.textContent = ''; if (x.ok !== false) w[key] = people; out.appendChild(msg(x, 'Saved. The next check uses it.')); });
      };
      input.disabled = !state.me.admin;
      return h('div', { class: 'stack', style: 'gap:4px;margin-top:10px' }, h('b', { style: 'font-size:13px', text: label }),
        h('div', { class: 'inline-form', style: 'max-width:440px' }, input, state.me.admin ? h('button', { class: 'btn small', text: 'Save', onclick: save }) : null), out,
        h('span', { class: 'faint', style: 'font-size:12.5px', text: hint }));
    };

    // Days without a person before a conflict waits for its scheduled run.
    // Its manager's to set, as keeping its own pull requests is.
    var prQuiet = function (w) {
      var may = w.youManage || state.me.admin;
      var input = h('input', { type: 'number', min: '1', max: '90', step: '1', value: w.prQuietDays ? String(w.prQuietDays) : '', placeholder: 'Never', 'aria-label': 'Days before conflicts wait for its scheduled run', style: 'width:110px' });
      var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      var save = function (e) {
        var restore = busy(e.target, 'Saving…');
        var days = input.value.trim() ? Number(input.value) : null;
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { prQuietDays: days } }).then(function (x) {
          restore(); out.textContent = '';
          if (x.ok !== false) { if (days) w.prQuietDays = days; else delete w.prQuietDays; }
          out.appendChild(msg(x, 'Saved. The next check uses it.'));
        });
      };
      input.disabled = !may;
      return h('div', { class: 'stack', style: 'gap:4px;margin-top:10px' }, h('b', { style: 'font-size:13px', text: 'Leave conflicts for its scheduled run after this many days' }),
        h('div', { class: 'inline-form', style: 'max-width:440px' }, input, may ? h('button', { class: 'btn small', text: 'Save', onclick: save }) : null), out,
        h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Days since a person last pushed or commented. Broken builds, review comments and anything asked directly don’t wait. Empty: every conflict wakes it.' }));
    };

    // Access: what it may use and how much it does without asking.
    var accessView = function () {
      var section = function (title, sub, body) {
        return h('section', { class: 'panel pad stack', style: 'gap:12px' }, h('div', null, h('h2', { class: 'section-title', text: title }), sub ? h('p', { class: 'faint', style: 'margin-top:4px;font-size:13px', text: sub }) : null), body);
      };
      var skip = state.me.admin ? h('input', { type: 'checkbox', checked: !!w.skipCheckpoints }) : null;
      var skipOut = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      if (skip) skip.onchange = function () {
        skip.disabled = true;
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { skipCheckpoints: skip.checked } }).then(function (x) {
          skip.disabled = false; skipOut.textContent = '';
          if (x.ok === false) { skip.checked = !skip.checked; skipOut.appendChild(msg(x)); } else { w.skipCheckpoints = skip.checked; skipOut.appendChild(msg(x, 'Saved. It applies from its next run.')); }
        });
      };
      // Its own pull requests: kept mergeable when its manager turns that on.
      var own = w.youManage || state.me.admin ? h('input', { type: 'checkbox', checked: w.keepOwnPrsMergeable === true }) : null;
      var ownOut = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      if (own) own.onchange = function () {
        own.disabled = true;
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { keepOwnPrsMergeable: own.checked } }).then(function (x) {
          own.disabled = false; ownOut.textContent = '';
          if (x.ok === false) { own.checked = !own.checked; ownOut.appendChild(msg(x)); } else { if (own.checked) w.keepOwnPrsMergeable = true; else delete w.keepOwnPrsMergeable; ownOut.appendChild(msg(x, 'Saved. The next check uses it.')); drawPrLists(); }
        });
      };
      var prs = state.me.admin ? h('input', { type: 'checkbox', checked: !!w.continueOpenPrs }) : null;
      var prsOut = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      if (prs) prs.onchange = function () {
        prs.disabled = true;
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { continueOpenPrs: prs.checked } }).then(function (x) {
          prs.disabled = false; prsOut.textContent = '';
          if (x.ok === false) { prs.checked = !prs.checked; prsOut.appendChild(msg(x)); } else { w.continueOpenPrs = prs.checked; prsOut.appendChild(msg(x, 'Saved. It applies from its next run.')); drawPrLists(); }
        });
      };
      // Whose pull requests, and whose review comments: shown while it looks
      // after the team's, and drawn again when that is switched on or off.
      var prLists = h('div', { class: 'stack', style: 'gap:0' });
      var drawPrLists = function () {
        prLists.textContent = '';
        if (w.continueOpenPrs || w.keepOwnPrsMergeable) prLists.appendChild(prQuiet(w));
        if (!w.continueOpenPrs) return;
        prLists.appendChild(prPeople(w, 'prAuthors', 'Only pull requests by', 'Everyone’s', 'Whose pull requests it fixes broken builds and conflicts on, as Bitbucket or GitHub names them, comma separated. Empty: everyone’s.'));
        prLists.appendChild(prPeople(w, 'prCommentAuthors', 'Also fix review comments on pull requests by', 'Nobody’s', 'Whose pull requests it also fixes valid, quick review comments on, AI reviewers’ included. Empty: none; it leaves review comments to people.'));
      };
      drawPrLists();
      // Handing work on: colleagues it may ask to take what it finds. In Slack
      // the thread it was asked in sees the ask and their answer. The same
      // setting as the desktop's Org tab; the server says who may change it.
      var handOn = (function () {
        var names = function () { return (w.delegatesTo || []).map(function (x) { return x.name; }).join(', '); };
        if (!w.youManage) return h('p', { class: 'faint', style: 'font-size:13px', text: !w.canDelegate ? 'It doesn’t hand work on. Its manager can change that.' : (w.delegatesTo || []).length ? 'It may hand work to ' + names() + '.' : 'It may hand work to anyone working in the same place.' });
        var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
        var on = h('input', { type: 'checkbox', checked: !!w.canDelegate });
        var picked = (w.delegatesTo || []).map(function (x) { return x.id; });
        var others = all.filter(function (x) { return x.id !== w.id; });
        var picks = h('div', { class: 'stack', style: 'gap:6px' });
        var drawPicks = function () {
          picks.textContent = '';
          if (!on.checked) return;
          if (w.trust === 'probation') picks.appendChild(h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Not while it asks before work: trust it first, under How much it does alone.' }));
          picks.appendChild(h('b', { style: 'font-size:13px', text: 'Who it may hand work to' }));
          picks.appendChild(h('span', { class: 'faint', style: 'font-size:12.5px', text: picked.length ? 'Exactly the ticked colleagues. Untick them all to go back to anyone working in the same place.' : 'Anyone working in the same place (its repo or workspace); it picks by their jobs. Tick names to choose exactly who. A colleague someone else manages needs their OK.' }));
          picks.appendChild(h('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' }, others.map(function (x) {
            var box = h('input', { type: 'checkbox', checked: picked.indexOf(x.id) >= 0 });
            box.onchange = function () {
              var before = picked.slice();
              picked = box.checked ? picked.concat([x.id]) : picked.filter(function (id) { return id !== x.id; });
              save({ delegatesTo: picked.length ? picked : null }, function () { picked = before; }, function () {
                w.delegatesTo = others.filter(function (o) { return picked.indexOf(o.id) >= 0; }).map(function (o) { return { id: o.id, name: o.name }; });
              });
            };
            return h('label', { class: 'toggle' }, box, h('span', { text: x.name }));
          })));
        };
        var save = function (patch, undo, done) {
          out.textContent = '';
          return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: patch }).then(function (x) {
            if (x.ok === false) { undo(); out.appendChild(msg(x)); } else { done(); out.appendChild(msg(x, 'Saved. It applies from its next answer.')); }
            drawPicks();
          });
        };
        on.onchange = function () {
          on.disabled = true;
          save({ canDelegate: on.checked }, function () { on.checked = !on.checked; }, function () { w.canDelegate = on.checked; }).then(function () { on.disabled = false; });
        };
        drawPicks();
        return [h('div', { class: 'row', style: 'gap:10px' }, h('label', { class: 'toggle' }, on, h('span', { text: 'Let it hand work to colleagues' })), out), picks];
      })();
      // Changed on General, beside who may ask it; said here so Access tells the whole story.
      var othersLine = (w.anyoneMayStart ? 'Starts work for anyone who can ask it.' : w.startAudience ? 'Starts work for the people picked, and its manager.' : 'Starts work only for its manager.') +
        ' ' + (w.anyoneMayStart ? '' : w.approvers ? 'Its manager and the people picked approve the rest.' : 'Its manager approves the rest.');
      var toolsList = h('div');
      var drawTools = function () {
        fill(toolsList, (w.tools || []).length ? h('div', { class: 'stack access-tools', style: 'gap:0' }, w.tools.map(function (t) {
          return h('div', { style: 'padding:10px 0;border-bottom:1px solid var(--line)' }, toolScopeRow(w, t), t.fromRole ? h('span', { class: 'wr-from', text: 'from ' + t.fromRole }) : null);
        })) : h('p', { class: 'faint', text: 'No tools yet.' }));
      };
      drawTools();
      // Each section on its own, for the Setup step it belongs to.
      return {
        role: section('Role', 'Its job in the role catalog. The role’s tools come with it, in every run, under its trust.', roleBox(w, function () { drawTools(); })),
        tools: section('Tools', 'What it can reach, and how much of each. Calls outside a tool’s scope are refused, even with your OK.',
          [toolsList,
          w.youManage ? giveToolPanel(w) : null]),
        writes: section('Writes code', 'A worker that writes code gets its own copy of each repo for every run, and what it makes goes out as a pull request. One that doesn’t reads the repos where they are, kept up to date hourly, and can’t change them.',
          (function () {
            var sel = h('select', { 'aria-label': 'Writes code', style: 'max-width:420px' },
              h('option', { value: '', text: 'From its flows (now: ' + (w.coding && w.writesCode === undefined ? 'writes code' : w.writesCode === undefined ? 'only reads' : 'from its flows') + ')', selected: w.writesCode === undefined }),
              h('option', { value: 'yes', text: 'Writes code: its own checkout and a pull request per run', selected: w.writesCode === true }),
              h('option', { value: 'no', text: 'Only reads code: works in the repos as they are', selected: w.writesCode === false }));
            var said = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
            // A coder skips the model ceiling and takes the coders' tier row: an admin's call.
            sel.disabled = !state.me.admin;
            if (!state.me.admin) said.textContent = 'An admin sets this.';
            var was = sel.value;
            sel.onchange = function () {
              sel.disabled = true;
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { writesCode: sel.value === '' ? null : sel.value === 'yes' } }).then(function (x) {
                sel.disabled = false; said.textContent = ''; said.appendChild(msg(x, 'Saved. It applies from its next run.'));
                if (x.ok !== false) was = sel.value; else sel.value = was;
              });
            };
            return h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' }, sel, said);
          })()),
        planning: w.planning ? section('Conversation model', 'How it talks and decides what to do: answers, replies, and picking which flow to run. The work itself runs in its flows’ steps, each on its own model (below). Fast suits most workers; every change is on its History, to Restore.',
          (function () {
            var p = w.planning;
            // Its choices come with this worker's own view, not the list.
            var choices = p.choices || [];
            var TIER = { fast: 'Fast', standard: 'Standard', thinking: 'Thinking', frontier: 'Frontier' };
            var said = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
            if (!choices.length) return h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: p.model + ' on ' + p.backend + '.' });
            // Grouped by backend, valued backend|model: picking a model on
            // another backend (Codex, for Ergo on Bedrock) moves it there.
            var keyOf = function (b, id) { return b + '|' + id; };
            var current = keyOf(p.backend, p.model);
            var known = choices.some(function (c) { return keyOf(c.backend || p.backend, c.id) === current; });
            var groups = [];
            choices.forEach(function (c) {
              var b = c.backend || p.backend;
              var g = groups.filter(function (x) { return x.b === b; })[0];
              if (!g) { g = { b: b, opts: [] }; groups.push(g); }
              g.opts.push(h('option', { value: keyOf(b, c.id), text: (c.label || c.id) + ' · ' + (TIER[c.tier] || c.tier), selected: keyOf(b, c.id) === current }));
            });
            var sel = h('select', { 'aria-label': 'Conversation model', style: 'max-width:420px', disabled: !w.youManage },
              (known ? [] : [h('option', { value: current, text: p.model + ' (no longer offered)', selected: true })]).concat(groups.map(function (g) {
                return h('optgroup', { label: ({ claude: 'Claude', codex: 'Codex', gemini: 'Gemini', copilot: 'Copilot' })[g.b] || g.b }, g.opts);
              })));
            sel.onchange = function () {
              var was = current;
              var cut = sel.value.indexOf('|');
              var nb = sel.value.slice(0, cut), nm = sel.value.slice(cut + 1);
              sel.disabled = true;
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: nb === p.backend ? { heartbeatModel: nm } : { heartbeatBackend: nb, heartbeatModel: nm } }).then(function (x) {
                sel.disabled = false; said.textContent = ''; said.appendChild(msg(x, 'Saved. Its next turn uses it.'));
                if (x.ok !== false) { p.model = nm; p.backend = nb; current = sel.value; } else sel.value = was;
              });
            };
            // Its flows' steps and their models, read only: where the work runs.
            var steps = h('div', { class: 'stack', style: 'gap:4px;margin-top:10px' });
            api('GET', '/api/workers/' + encodeURIComponent(w.id) + '/models').then(function (m) {
              if (!m || m.ok === false || !(m.flows || []).length) return;
              append(steps, (m.flows || []).map(function (f) {
                return h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: 'Its flow “' + f.name + '”: ' + (f.steps || []).map(function (s) { return s.label + ' on ' + (s.model || 'no model set'); }).join(', ') + '.' });
              }));
            });
            return h('div', null, h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' }, sel, w.youManage ? said : h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Its manager can change it.' })), steps);
          })()) : null,
        ceiling: section('Model limit', 'Setup → Models can limit workers that don’t write code to cheaper models. Ticked, it ignores that limit and every step keeps the model its flow names.',
          (function () {
            if (w.coding) return h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'It writes code, so the org’s model limit never applies to it.' });
            var admin = !!(state.me && state.me.admin);
            var LIMIT = { fast: 'Fast only', standard: 'Up to Standard', thinking: 'Up to Thinking' };
            var box = h('input', { type: 'checkbox', checked: !!w.aboveModelCeiling, disabled: !admin || !w.modelLimit });
            var now = h('p', { class: 'faint', style: 'font-size:12.5px;margin:6px 0 0', text: w.modelLimit ? 'The org’s limit now: ' + (LIMIT[w.modelLimit] || w.modelLimit) + '.' : 'No limit is set on Setup → Models, so there’s nothing to ignore now.' });
            var said = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
            box.onchange = function () {
              box.disabled = true;
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { aboveModelCeiling: box.checked ? true : null } }).then(function (x) {
                box.disabled = !w.modelLimit; said.textContent = ''; said.appendChild(msg(x, 'Saved. It applies from its next run.'));
                if (x.ok !== false) w.aboveModelCeiling = box.checked || undefined;
                else box.checked = !box.checked;
              });
            };
            return h('div', null, h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' }, h('label', { class: 'toggle' }, box, h('span', { text: 'Can use any model' })), admin ? said : h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Only an admin can change it.' })), now);
          })()),
        cloud: section('Cloud role','The AWS role its shell and its tools use: one set up on Setup → Secrets as OVERGO_AWSWORKER_ROLE (the default) or OVERGO_AWSWORKER_ROLE_<NAME>. Never the role this server runs with. CloudTrail names the worker on every call.',
          (function () {
            var roles = w.cloudRoles || [];
            var current = w.cloudRole || 'default';
            var hasDefault = roles.indexOf('default') >= 0;
            var opts = [h('option', { value: '', text: hasDefault ? 'Default (OVERGO_AWSWORKER_ROLE)' : 'Default: none set, so no AWS access', selected: !w.cloudRole })];
            roles.filter(function (r) { return r !== 'default'; }).forEach(function (r) {
              opts.push(h('option', { value: r, text: r + ' (OVERGO_AWSWORKER_ROLE_' + r + ')', selected: current === r }));
            });
            if (w.cloudRole && w.cloudRole !== 'none' && roles.indexOf(w.cloudRole) < 0) {
              opts.push(h('option', { value: w.cloudRole, text: w.cloudRole + ' (not set up: no AWS access)', selected: true }));
            }
            opts.push(h('option', { value: 'none', text: 'No AWS access', selected: current === 'none' }));
            var sel = h('select', { 'aria-label': 'Cloud role', style: 'max-width:420px' }, opts);
            var said = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
            var admin = !!(state.me && state.me.admin);
            sel.disabled = !admin;
            sel.onchange = function () {
              sel.disabled = true;
              api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { cloudRole: sel.value === '' ? null : sel.value } }).then(function (x) {
                sel.disabled = false; said.textContent = ''; said.appendChild(msg(x, 'Saved. Its next AWS call uses it.'));
                if (x.ok !== false) w.cloudRole = sel.value || undefined;
              });
            };
            return h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' }, sel, admin ? said : h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Only an admin can change it.' }));
          })()),
        trust: trustCard,
        handOn: section('Handing work on', 'When something it finds is another worker’s job, it asks them to take it. The work runs on the colleague’s budget.', handOn),
        // Its manager changes this beside who may ask it; anyone else reads it here.
        others: section('Work from others', 'When someone other than its manager asks.',
          h('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' }, h('span', { style: 'font-size:13px', text: othersLine }))),
        // Its own and the team's. Only for a worker pointed at a repo or a
        // workspace: one that works nowhere in particular has no pull requests.
        teamPrs: !(w.place && (w.place.kind === 'repo' || w.place.kind === 'workspace'))
          ? section('Pull requests', 'Looking after pull requests: its own, and the team’s.',
            h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'It doesn’t work in a repo or a workspace, so it has no pull requests to look after. Point it at one under Where it works.' }))
          : section('Pull requests', 'Whether it looks after pull requests: the ones it opened, and the ones other people opened. It only adds commits to a branch with an open pull request; never forced, and a conflict it leaves unresolved is never pushed.',
          [own ? h('div', { class: 'row', style: 'gap:10px' }, h('label', { class: 'toggle' }, own, h('span', { text: 'Keep its own pull requests mergeable (it merges the default branch in, resolves conflicts and fixes broken builds, in every repo it works in)' })), ownOut)
            : h('p', { class: 'faint', style: 'font-size:13px', text: w.keepOwnPrsMergeable === true ? 'It keeps its own pull requests mergeable, resolving conflicts when the default branch moves and fixing builds that break.' : 'It leaves conflicts and broken builds on its own pull requests to people. Its manager can change that.' }),
          prs ? h('div', { class: 'row', style: 'gap:10px' }, h('label', { class: 'toggle' }, prs, h('span', { text: 'Push fixes to the team’s open pull requests' })), prsOut)
            : h('p', { class: 'faint', style: 'font-size:13px', text: w.continueOpenPrs ? 'It pushes fixes to the team’s open pull requests. An admin set this.' : 'It only adds to pull requests it opened. Only an admin can change that.' }),
          prLists]),
        always: section('Always allowed', 'Steps you said it may always run without asking, from “Always allow” on an approval. Take one off and it asks again.',
          (w.alwaysAllow || []).length ? h('div', { class: 'stack', style: 'gap:6px' }, w.alwaysAllow.map(function (k) {
            return h('div', { class: 'row', style: 'gap:10px' }, h('code', { style: 'font-size:12.5px', text: k.replace('/', ' → ') }),
              w.youManage ? h('button', { class: 'linkish', style: 'font-size:13px', text: 'Take off', onclick: function (e) {
                var restore = busy(e.target, 'Saving…');
                api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { alwaysAllow: w.alwaysAllow.filter(function (x) { return x !== k; }) } }).then(function (x) { restore(); if (x.ok === false) alert(x.error); else render(); });
              } }) : null);
          })) : h('p', { class: 'faint', style: 'font-size:13px', text: 'Nothing yet. Every step that reaches outside asks, as its trust says.' })),
        checkpoints: section('Checkpoints', 'Where its flows stop so someone looks before a step, like “Continue to push?”. Anything that acts outside the server still asks unless its trust says otherwise.',
          skip ? h('div', { class: 'row', style: 'gap:10px' }, h('label', { class: 'toggle' }, skip, h('span', { text: 'Run straight through its flows’ checkpoints' })), skipOut)
            : h('p', { class: 'faint', style: 'font-size:13px', text: w.skipCheckpoints ? 'It runs straight through its flows’ checkpoints. An admin set this.' : 'It stops at its flows’ checkpoints. Only an admin can change that.' })),
      };
    };

    // Whose asks start straight away and who approves the rest, in a line.
    var startsLine = function () {
      return (w.anyoneMayStart ? 'Starts work for anyone who can ask it.' : w.startAudience ? 'Starts work for the people picked, and its manager.' : 'Starts work only for its manager.') +
        (w.anyoneMayStart ? '' : w.approvers ? ' Its manager and the people picked OK the rest.' : ' Its manager OKs the rest.');
    };
    // Its whole setup in plain words: what a new teammate would want to know.
    var setupSummary = function () {
      var line = function (k, v) { return h('div', { class: 'wz-fact' }, h('dt', { text: k }), h('dd', { text: v })); };
      var n = (d.triggers || []).length;
      return h('section', { class: 'panel pad stack', style: 'gap:12px' },
        h('h2', { class: 'section-title', text: 'In plain words' }),
        h('dl', { class: 'wz-facts' },
          line('What it does', w.tagline || 'No tagline yet.'),
          line('Where it works', placeShort(w.place) + ' · ' + plural((w.tools || []).length, 'tool', 'tools') + (w.writesCode === false ? ' · only reads code' : '')),
          line('Answers to', (w.manager || 'Nobody yet') + (w.reportsTo ? ', and reports to ' + w.reportsTo.name : '')),
          line('Who can ask it', askers(w) + ' can ask. ' + startsLine()),
          (w.slackHomeChannels || []).length ? line('Listens in Slack', plural(w.slackHomeChannels.length, 'home channel', 'home channels') + ', where “@overgo …” reaches it without its name') : null,
          line('When it works', (w.cadence ? w.schedule : 'When asked') + (n ? ', and when ' + plural(n, 'trigger fires', 'triggers fire') : '')),
          line('Budget', money(w.budgetUSDPerMonth) + ' a month (' + money(w.spentThisMonthUSD) + ' spent)'),
          line('On its own', RUNG[rd.level] + '. ' + explain.trim())));
    };
    // Everything about how it's set up, as six steps in the order you'd
    // think it through: what it is, where it works, who it works with, when
    // it works, how much it does alone, and a last look. Each step says in
    // a line what it's set to, so the rail alone is the summary.
    var setupView = function () {
      var g = settings || {};
      var a = accessView();
      var trig = h('section', { class: 'panel pad stack', style: 'gap:12px' },
        h('div', null, h('h2', { class: 'section-title', text: 'When something happens' }), h('p', { class: 'faint', style: 'margin-top:4px', text: 'Triggers set it off: something new in a tool, another system telling us, or something in Slack.' })),
        triggersView(w, d, { inline: true }));
      var changes = w.youManage ? settingRow('History', 'Every change to its job, tools, trust and settings. Restore one to go back to it.', [workerHistory(w)]) : null;
      var nTrig = (d.triggers || []).length;
      var steps = [
        ['basics', 'Basics', 'Its name, its face, and the line people see under its name.', w.name + (w.tagline ? ' · ' + w.tagline : ''), [g.picture, g.name, g.tagline]],
        ['where', 'Where it works', 'What it can read and change, how its work runs, and the tools it uses.', placeShort(w.place) + ' · ' + plural((w.tools || []).length, 'tool', 'tools'), [g.where, g.flow, a.writes, a.planning, a.ceiling, a.role, a.tools, a.cloud]],
        ['who', 'Who it works with', 'Who it answers to, who may ask it, whose asks start straight away, and where it listens in Slack.', 'Answers to ' + (w.manager || 'nobody yet') + ' · ' + askers(w) + ' can ask' + ((w.slackHomeChannels || []).length ? ' · ' + plural(w.slackHomeChannels.length, 'Slack channel', 'Slack channels') : ''),
          [g.boss, g.who, settings ? null : a.others, homeChannelsPanel(w), g.slack, a.handOn]],
        ['when', 'When it works', 'Its schedule and the things that set it off, in one place, with a budget that caps both.', (w.cadence ? w.schedule : 'When asked') + ' · ' + plural(nTrig, 'trigger', 'triggers') + ' · ' + money(w.budgetUSDPerMonth) + ' a month', [g.when, trig, g.budget]],
        ['alone', 'How much it does alone', 'Whether it waits for an OK, where it stops to let someone look, and what it may always do.', RUNG[rd.level] + (w.skipCheckpoints ? ' · runs through checkpoints' : ''), [a.trust, a.checkpoints, a.always, a.teamPrs]],
        ['review', 'Review', 'Its whole setup in plain words, every change made to it, and pausing or letting it go.', 'Its setup in plain words' + (changes ? ' · history' : ''), [setupSummary(), changes, g.letGo]],
      ].map(function (s) { return { id: s[0], title: s[1], intro: s[2], sum: s[3], body: /** @type {any[]} */ (s[4]).filter(Boolean) }; }).filter(function (p) { return p.body.length; });
      return railPages(steps, { key: 'setupStep', label: 'Setup steps', numbered: true, foot: w.youManage ? 'Changes save as you make them.' : 'Only its manager can change these.' });
    };

    // What it did: each piece of work as one entry (Story), or every run in
    // a table (Table). Its last 30 days at a glance on top.
    var activityView = function () {
      var view = state.activityView === 'table' ? 'table' : 'story';
      var body = h('div');
      var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'View' });
      var said = h('p', { class: 'faint', style: 'margin:0;flex:1;min-width:240px;font-size:13px' });
      var draw = function () {
        seg.textContent = '';
        [['story', 'Story'], ['table', 'Table']].forEach(function (c) {
          seg.appendChild(h('button', { type: 'button', text: c[1], 'aria-pressed': view === c[0] ? 'true' : 'false', onclick: function () { if (view === c[0]) return; view = c[0]; state.activityView = view; draw(); } }));
        });
        said.textContent = view === 'table' ? 'Every run, one row each: how long it took, what it cost, and what it changed.' : 'Each piece of work on one line, from who asked to how it ended. Open one to see its thread.';
        fill(body, view === 'table' ? runsView(w) : journalView(w, 'history'));
      };
      draw();
      var l = w.last30 || { jobs: 0, failed: 0 };
      var pct = successPct(l);
      var spend = w.budgetUSDPerMonth > 0 ? (w.spentThisMonthUSD / w.budgetUSDPerMonth) * 100 : 0;
      var gone = (w.tools || []).filter(function (t) { return !t.ok; }).length;
      var stat = function (v, k, cls, title) { return h('div', { class: 'wk-stat' + (cls ? ' ' + cls : ''), title: title || null }, h('b', { text: v }), h('span', { text: k })); };
      return h('div', { class: 'stack', style: 'gap:14px' },
        h('div', { class: 'wk-stats-row', role: 'group', 'aria-label': 'Its last 30 days' },
          stat(String(l.jobs), 'jobs, 30 days', null, l.failed ? l.failed + ' failed' : null),
          stat(pct == null ? '—' : pct + '%', 'succeeded', pct != null && pct < 90 ? 'need' : null),
          stat(money(w.spentThisMonthUSD), w.budgetUSDPerMonth > 0 ? 'of ' + money(w.budgetUSDPerMonth) + ' this month' : 'this month', spend >= 100 ? 'bad' : spend > 85 ? 'need' : null),
          stat(String((w.tools || []).length), (w.tools || []).length ? (gone ? 'tools · ' + gone + ' can’t be reached' : 'tools · all reachable') : 'tools', gone ? 'bad' : null)),
        monthLine(w),
        h('div', { class: 'row', style: 'gap:12px;align-items:center;flex-wrap:wrap' }, said, seg),
        body);
    };

    var pause = function (e) {
      busy(e.target, w.enabled ? 'Pausing…' : 'Resuming…');
      api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/paused', { paused: w.enabled }).then(function (x) {
        if (x.ok === false) { var note = document.getElementById('run-note'); if (note) { note.textContent = ''; note.appendChild(msg(x)); } } else render();
      });
    };
    // A tab switch swaps only what's under the header: the worker isn't
    // fetched again and its header isn't redrawn. Each tab loads its own.
    var bodyFor = function (t) {
      return t === 'activity' ? activityView()
        : t === 'files' ? filesView(w)
        : t === 'job' ? jobView()
        : t === 'performance' && w.youManage ? tuningView(w, d, function (job) { d.jobDescription = job; })
        : t === 'setup' ? setupView()
        : conversation(w);
    };
    var tabBody = h('div', { class: 'wk-body' }, bodyFor(tab));
    var pickTab = function (id) {
      if (id === tab && tabBody.isConnected) return;
      tab = id; state.workerTab = id;
      try { history.pushState(null, '', '#' + hashFor()); } catch (e) {}
      tabBody.textContent = ''; append(tabBody, bodyFor(id));
      var row = document.querySelector('.chrome .topnav');
      if (row) row.replaceWith(chromeRow());
    };
    var teamNames = (Array.isArray(teams) ? teams : []).filter(function (t) { return (t.members || []).some(function (m) { return m.name === w.name; }); }).map(function (t) { return t.shortName || t.name; });
    return [h('div', { class: 'wk-sticky' }, h('header', { class: 'page-head wk-head wk-head2' },
        w.youManage ? h('button', { type: 'button', class: 'face-btn', title: 'Change picture', 'aria-label': 'Change ' + w.name + '’s picture', onclick: function () { state.openPicker = w.id; state.workerTab = 'settings'; state.settingsSection = 'general'; render(); } }, avatar(w.id, w.name, 'xl')) : avatar(w.id, w.name, 'xl'),
        h('div', { class: 'wk-id-main' },
          h('div', { class: 'wk-name-row' }, h('h1', { class: 'page-title', text: w.name }), workerHeadBadge(w), trustMeter(w.trust),
            w.ephemeral ? h('span', { class: 'teamtag', style: 'color:var(--need);border-color:var(--need)', title: 'Ephemeral: it holds ' + w.ephemeral.tools.join(', ') + ', which may return customer data. It keeps no content past a conversation; the record of what it did stays in the decision log. Set on Setup → Data protection.', text: 'Ephemeral' }) : null,
            teamNames.map(function (t) { return h('span', { class: 'teamtag', title: 'On the ' + t + ' team' }, icon('team', 12), t); }), w.coding ? codingTag() : null),
          w.tagline ? h('p', { class: 'wk-tagline', text: w.tagline }) : null,
          // How it starts, who it answers to and who can ask, in a line.
          h('div', { class: 'wk-meta' },
            w.manager ? h('span', { class: 'wk-meta-i' }, h('span', { class: 'faint', text: 'Managed by' }), whoChip(w.manager), w.managerInherited ? h('span', { class: 'faint', text: '(through its boss)' }) : null) : h('span', { class: 'wk-meta-i faint', text: 'No manager yet' }),
            h('span', { class: 'wk-meta-i' }, h('span', { class: 'faint', text: 'Runs' }), h('span', { text: w.cadence ? w.schedule + (w.nextRunAt ? ' · next ' + when(w.nextRunAt) : '') : 'When asked' })),
            h('button', { class: 'linkish wk-meta-i', style: 'color:var(--go)', title: 'Who can ask it, and where it listens', text: whoCanAsk(w), onclick: function () { state.workerTab = 'setup'; state.setupStep = 'who'; render(); } }),
            h('span', { class: 'wk-meta-i' }, h('span', { class: 'faint', text: money(w.spentThisMonthUSD) + (w.budgetUSDPerMonth > 0 ? ' of ' + money(w.budgetUSDPerMonth) : '') + ' this month' })),
            w.ephemeral ? h('span', { class: 'wk-meta-i' }, h('span', { class: 'faint', text: 'Ephemeral' }), h('span', { text: 'keeps no content past a conversation, because it holds ' + w.ephemeral.tools.join(', ') })) : null)),
        // Its numbers are on Activity; the head stays one short block.
        h('div', { class: 'page-actions' },
          w.youManage ? h('button', { class: 'btn quiet', text: 'Export', 'aria-expanded': 'false', onclick: function (e) { exportPanel(w, e.target); } }) : null,
          w.youManage ? h('button', { class: 'btn', text: w.enabled ? 'Pause' : 'Resume', onclick: pause }) : null,
          // The everyday action: give it something to do. Run now is for
          // a worker on a schedule, to do its round early; one that only
          // works when asked has no round, so no Run now.
          w.enabled ? h('button', { class: 'btn go', onclick: function () { newTaskDialog(w); } }, icon('plus', 14), 'New task') : null,
          w.youManage && w.enabled && w.cadence ? h('button', { class: 'btn', text: 'Run now', onclick: function (e) {
            // Starting a run takes a few seconds; say so at once rather
            // than leave the button looking unpressed.
            var restore = busy(e.target, 'Starting…');
            var note = document.getElementById('run-note');
            var badge = document.querySelector('.page-head .badge');
            var was = badge && { cls: badge.className, text: badge.textContent };
            if (badge) { badge.className = 'badge working'; badge.textContent = 'Starting'; }
            if (note) note.replaceChildren(h('div', { class: 'msg ok', role: 'status' }, thinking('Starting ' + w.name + '’s run…')));
            api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/run').then(function (x) {
              restore();
              if (x.ok === false && badge) { badge.className = was.cls; badge.textContent = was.text; }
              else if (badge) badge.textContent = 'Working';
              if (x.ok === false) { if (note) note.replaceChildren(msg(x)); return; }
              if (note) note.textContent = '';
              livePoke(w.id, 0);
            }, function () { restore(); if (badge) { badge.className = was.cls; badge.textContent = was.text; } });
            // Deciding what to do takes up to a minute and the reply waits
            // for it. The server reports it meanwhile, so draw the page
            // from that — and it survives switching tabs.
            setTimeout(function () { if (note) note.textContent = ''; livePoke(w.id, 0); }, 1200);
          } }) : null,
          null)),
      h('div', { id: 'run-note' }),
      nowBar(w),
      (d.toolProblems || []).length ? h('div', { class: 'banner', role: 'status' },
        h('span', { style: 'color:var(--bad);flex:none' }, icon('alert', 20)),
        h('span', { text: w.name + '’s tool sign-in is refused, so what it reads comes back empty. ' + d.toolProblems[0] }),
        state.me.admin ? h('button', { class: 'btn bad', text: 'Fix its keys', onclick: function () { go('setup', { setupTab: 'tools' }); } }) : h('span', { class: 'faint', style: 'flex:none', text: 'Ask an admin to fix its keys.' })) : null,
      missing.length ? (function () {
        // One it has under another name (productboard-api for productboard)
        // does the job: said, so taking the missing one off is the fix.
        var stand = (w.tools || []).filter(function (x) { return x.ok && x.name !== missing[0] && x.name.indexOf(missing[0] + '-') === 0; })[0];
        return h('div', { class: 'banner', role: 'status' },
          h('span', { style: 'color:var(--bad);flex:none' }, icon('alert', 20)),
          h('span', { text: w.name + '’s job needs ' + missing.join(', ') + ', which ' + (missing.length === 1 ? 'isn’t' : 'aren’t') + ' installed on this server — so it works without ' + (missing.length === 1 ? 'it' : 'them') + '.' + (stand ? ' It has ' + stand.name + ', which does the same job: take ' + missing[0] + ' off.' : '') }),
          h('div', { class: 'row', style: 'gap:8px;flex:none' },
            w.youManage ? h('button', { class: 'btn' + (stand ? ' bad' : ''), text: 'Take ' + missing[0] + ' off', onclick: function (e) { takeToolOff(w, missing[0], e.target); } }) : null,
            state.me.admin && !stand ? h('button', { class: 'btn bad', text: 'Install ' + missing[0], onclick: function () { go('setup', { setupTab: 'tools' }); } }) : null,
            !w.youManage && !state.me.admin ? h('span', { class: 'faint', text: 'Ask an admin to install it.' }) : null));
      })() : null,
      (workerChrome(w, { performance: d.tuningCount || 0 }, function () { return tab; }, pickTab), null)),
      tabBody];
  });
}

