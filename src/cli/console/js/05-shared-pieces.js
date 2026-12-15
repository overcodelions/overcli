// ---- shared pieces ---------------------------------------------------

/// An Inbox card as a box: who and what in a header bar, the body, then
/// its buttons in a footer. Moves the card's own nodes, so every handler
/// and later update (done, messages) still reaches them.
function framed(card) {
  var body = card && card.querySelector && card.querySelector(':scope > .ask-body');
  if (!body || card.classList.contains('framed')) return card;
  var face = body.previousElementSibling, head = body.querySelector(':scope > .ask-head');
  var top = h('header', { class: 'ask-top' });
  if (face) top.appendChild(face);
  if (head) top.appendChild(head);
  card.insertBefore(top, body);
  var kids = Array.prototype.slice.call(body.children);
  for (var i = kids.length - 1; i >= 0; i--) {
    if (kids[i].classList.contains('row') && kids[i].querySelector(':scope > .btn')) { card.appendChild(h('footer', { class: 'ask-foot' }, kids[i])); break; }
  }
  card.classList.add('framed');
  return card;
}

function waitingCard(it) {
  var card = h('article', { class: 'panel ask need' });
  var out = h('div');
  var body;
  function done(text) {
    return function (r) {
      out.textContent = ''; out.appendChild(msg(r, text));
      // Answered elsewhere first (its manager, in Slack): this card is old.
      // Settle it and fetch where the run is, rather than leave an error up.
      var stale = r.ok === false && /isn’t waiting any more/.test(r.error || '');
      if (r.ok !== false || stale) { card.classList.remove('need'); card.classList.add('done'); refreshCounts(); }
      if (stale) { r = { ok: true }; livePoke(it.workerId, 1500); }
      return r;
    };
  }
  if (it.kind === 'question') {
    var input = h('input', { type: 'text', placeholder: (it.options ? 'Or answer' : 'Answer') + ' in your own words', 'aria-label': 'Your answer for ' + it.workerName });
    var send = h('button', { class: 'btn go', text: 'Send' });
    var answer = function (text) {
      if (!text.trim()) { input.focus(); return; }
      var restore = busy(send, 'Sending…');
      api('POST', '/api/answer', { runId: it.runId, answer: text }).then(done('Sent. ' + it.workerName + ' is carrying on.')).then(function (r) { if (r.ok === false) restore(); });
    };
    send.onclick = function () { answer(input.value); };
    input.onkeydown = function (e) { if (e.key === 'Enter') answer(input.value); };
    // No answer worth giving: end it here instead of leaving it waiting.
    var stop = h('button', { class: 'btn quiet', text: 'Stop the run' });
    stop.onclick = function () {
      if (!window.confirm('Stop ' + it.workerName + '’s run? What it has written so far stays; nothing it was about to do happens.')) return;
      var restore = busy(stop, 'Stopping…');
      send.disabled = input.disabled = true;
      api('POST', '/api/runs/' + encodeURIComponent(it.runId) + '/stop', {}).then(done('Stopped. ' + it.workerName + ' won’t carry on with it.')).then(function (r) { if (r.ok === false) { restore(); send.disabled = input.disabled = false; } });
    };
    body = [h('div', { class: 'quote', text: it.question || 'The run needs your input before it can go on.' }),
      it.why ? h('div', { class: 'why', text: it.why }) : null,
      it.options ? h('div', { class: 'row' }, it.options.map(function (o) { return h('button', { class: 'chip', text: o, onclick: function () { answer(o); } }); })) : null,
      h('div', { class: 'inline-form' }, input, send, stop)];
  } else {
    // Later steps needing only the same tools: one OK for all of them.
    var later = it.coversLater || 0;
    var whole = later ? h('button', { class: 'btn go', text: 'Approve for this run' }) : null;
    var approve = h('button', { class: later ? 'btn' : 'btn go', text: later ? 'Just this step' : 'Approve' });
    var reject = h('button', { class: 'btn danger', text: 'Turn down' });
    // A standing yes: this step of this flow runs without asking from now on.
    var always = it.reaches ? h('button', { class: 'btn quiet', text: 'Always allow', title: 'From now on ' + it.workerName + ' runs this step without asking. Undo it in its Settings.' }) : null;
    var decide = function (yes, forRun, alwaysToo) {
      return function () {
        approve.disabled = reject.disabled = true; if (whole) whole.disabled = true; if (always) always.disabled = true;
        api('POST', '/api/approval', { runId: it.runId, approve: yes, forRun: !!forRun, always: !!alwaysToo }).then(done(!yes ? 'Rejected. The run is stopped.' : alwaysToo ? 'Approved, and always allowed from now on.' : forRun ? 'Approved for this run. It won’t ask again unless a step needs something new.' : 'Approved. The step is running.'))
          .then(function (r) { if (r.ok === false) { approve.disabled = reject.disabled = false; if (whole) whole.disabled = false; if (always) always.disabled = false; } });
      };
    };
    approve.onclick = decide(true); reject.onclick = decide(false); if (whole) whole.onclick = decide(true, true); if (always) always.onclick = decide(true, false, true);
    var covers = later ? ' Approving for this run also covers ' + (later === 1 ? 'the 1 later step that uses' : 'the ' + later + ' later steps that use') + ' the same tools; anything new still asks.' : ' Approving covers this one step.';
    body = [h('p', { class: 'muted', text: it.reaches && it.reaches.length
        ? 'Its next step ' + it.reaches.join(', ') + ', so it asks first.' + covers
        : 'Its next step reaches outside overgo: it may push code, send a message, publish, or change a service.' + covers }),
      it.instructions ? h('div', { class: 'stack', style: 'gap:6px' }, h('div', { class: 'faint', text: 'What the step is told to do' }), h('div', { class: 'preview' }, h('pre', { text: it.instructions }))) : null,
      (it.inputs || []).map(function (inp) {
        return h('details', null, h('summary', { text: 'What it will use: ' + inp.name }), h('div', { class: 'preview', style: 'margin-top:8px' }, h('pre', { text: inp.preview })));
      }),
      h('div', { class: 'row' }, whole, approve, always, reject)];
  }
  append(card, [avatar(it.workerId, it.workerName, 'm'), h('div', { class: 'ask-body' },
    h('div', { class: 'ask-head' },
      h('button', { class: 'linkish ask-name', style: 'color:var(--ink);font-size:19px', text: it.workerName, onclick: function () { openWorker(it.workerId); } }),
      h('span', { class: 'tag need', text: it.kind === 'question' ? 'Asks' : 'Wants approval' }),
      h('span', { class: 'faint', text: it.title + (it.since ? ', ' + ago(it.since) : '') })),
    body, out)]);
  return card;
}

// What a tool's error says, then all of it on request.
function troubleText(x, cls, style) {
  var long = x.gist && x.gist !== x.lastError;
  return h('div', { class: 'stack', style: 'gap:4px' },
    h('p', { class: cls, style: 'overflow-wrap:anywhere;margin:0;' + (style || ''), text: x.gist || x.lastError }),
    long ? h('details', null, h('summary', { class: 'faint', style: 'font-size:12.5px', text: 'Full error' }),
      h('pre', { style: 'white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;margin-top:6px;max-height:320px;overflow:auto', text: x.lastError })) : null);
}

// A tool failing now, for an admin to fix.
function troubleCard(x) {
  return h('article', { class: 'panel ask fix' },
    h('span', { class: 'avatar m', style: 'background:var(--bad-soft);color:var(--bad)' }, icon('alert', 18)),
    h('div', { class: 'ask-body' },
      h('div', { class: 'ask-head' }, h('span', { class: 'tag bad', text: 'Fix' }), h('span', { class: 'ask-name', text: x.tool + (x.kind === 'auth' ? ' can’t sign in' : x.kind === 'scope' ? ' is missing a permission' : x.kind === 'gone' ? ' says its API is gone' : ' keeps failing') })),
      troubleText(x, 'muted'),
      h('p', { class: 'faint', text: 'Since ' + ago(x.since) + (x.workers.length ? '. Held up: ' + x.workers.join(', ') : '') + '.' }),
      h('div', { class: 'row' }, h('button', { class: 'btn go', text: 'Open ' + x.tool, onclick: function () { go('setup', { setupTab: 'tools' }); } }))));
}

// A manager asking for a tool for one of their workers.
function toolRequestCard(x) {
  var out = h('div');
  var card = h('article', { class: 'panel ask need' });
  var yes = h('button', { class: 'btn go', text: 'Give it' });
  var no = h('button', { class: 'btn', text: 'Decline' });
  var decide = function (give) {
    return function () {
      yes.disabled = no.disabled = true;
      api('POST', '/api/tool-requests/' + encodeURIComponent(x.id) + '/decide', { give: give }).then(function (r) {
        out.textContent = '';
        if (r.ok === false) {
          yes.disabled = no.disabled = false;
          append(out, [msg(r), /Setup/.test(r.error || '') ? h('button', { class: 'linkish', style: 'font-size:13px', text: 'Open Setup → Tools', onclick: function () { go('setup', { setupTab: 'tools' }); } }) : null]);
          return;
        }
        out.appendChild(msg(r, give ? x.workerName + ' has ' + x.tool + ' now.' : 'Declined.'));
        card.classList.remove('need'); card.classList.add('done'); refreshCounts();
      });
    };
  };
  yes.onclick = decide(true); no.onclick = decide(false);
  append(card, [avatar('', x.workerName, 'm'), h('div', { class: 'ask-body' },
    h('div', { class: 'ask-head' }, h('span', { class: 'ask-name', text: x.by.name + ' wants ' + x.tool + ' for ' + x.workerName }), h('span', { class: 'tag need', text: 'Tool' })),
    x.why ? h('p', { class: 'muted', text: x.why }) : null,
    h('div', { class: 'row' }, yes, no), out)]);
  return card;
}

function hireApprovalCard(x) {
  var c = x.contract || {};
  var out = h('div');
  var card = h('article', { class: 'panel ask need' });
  var yes = h('button', { class: 'btn go', text: 'Approve hire' });
  var no = h('button', { class: 'btn danger', text: 'Turn down' });
  var decide = function (approve) {
    return function () {
      yes.disabled = no.disabled = true;
      api('POST', '/api/hires/decide', { hireId: x.hireId, approve: approve }).then(function (r) {
        out.textContent = ''; out.appendChild(msg(r, approve ? (c.name || 'The worker') + ' is hired.' : 'Turned down.'));
        if (r.ok === false) yes.disabled = no.disabled = false; else { card.classList.remove('need'); card.classList.add('done'); refreshCounts(); }
      });
    };
  };
  yes.onclick = decide(true); no.onclick = decide(false);
  append(card, [avatar('', c.name || '?', 'm'), h('div', { class: 'ask-body' },
    h('div', { class: 'ask-head' }, h('span', { class: 'ask-name', text: who(x.requestedBy) + ' wants to hire ' + (c.name || 'a worker') }), h('span', { class: 'tag need', text: 'Hire' })),
    c.tagline ? h('p', { class: 'muted', text: c.tagline }) : null,
    c.jobDescription ? h('details', null, h('summary', { text: 'The job' }), h('div', { class: 'quote', style: 'font-size:15px;margin-top:8px', text: c.jobDescription })) : null,
    h('p', { class: 'faint', text: money(c.budgetUSDPerMonth) + ' a month. Tools: ' + ((c.connectors || []).join(', ') || 'none') + '.' }),
    (x.reasons || []).map(function (r) { return h('div', { class: 'reason', text: r }); }),
    h('div', { class: 'row' }, yes, no), out)]);
  return card;
}

function stageStrip(t) {
  return h('ol', { class: 'stages', 'aria-label': 'Stages' }, t.stages.map(function (s) {
    var cls = s.state === 'now' && t.needs ? 'need' : s.state;
    var k = s.state === 'done' ? 'Done' : s.state === 'now' ? (t.needs ? 'Waiting' : 'Now') : 'Next';
    return h('li', { class: cls }, h('span', { class: 'k', text: k }), h('span', { class: 'l', text: s.label }), h('span', { class: 'faint', text: s.who.join(', ') }));
  }));
}

/// What a team task needs from you, as controls: answers to the
/// coordinator's questions, the plan to approve, or a stop to clear.
/// A tail, when given, sits at the right end of the controls' own button
/// row (the card's spend and Open), so the card has one footer, not three.
/// Whether this person can settle what a task is waiting on: whoever asked,
/// or an admin on the page that says so (canSteer), though it isn't theirs.
function taskWaitsOnCaller(t) {
  return !!t.waitingOnYou || (!!t.canSteer && ['answers', 'plan', 'checkpoint', 'budget', 'failed'].indexOf(t.needs) >= 0);
}
function teamTaskControls(t, out, after, tail) {
  var right = function () { return tail ? h('span', { class: 'row', style: 'gap:12px;margin-left:auto;flex-wrap:nowrap' }, tail) : null; };
  var act = function (body, okText) {
    return function () {
      api('POST', '/api/team-tasks/' + encodeURIComponent(t.id), body).then(function (r) { out.textContent = ''; out.appendChild(msg(r, r.queued ? 'OK. It goes next, when the team finishes the task it’s on.' : okText)); if (r.ok !== false) after(); });
    };
  };
  var controls = null;
  var acts = taskWaitsOnCaller(t);
  if (acts && t.needs === 'answers') {
    var boxes = (t.questions || []).map(function (q) { return { q: q, ta: h('textarea', { 'aria-label': q, placeholder: 'Your answer', style: 'min-height:56px' }) }; });
    controls = h('div', { class: 'stack' }, boxes.map(function (b) { return h('div', { class: 'qa' }, h('div', { class: 'quote', style: 'font-size:15.5px', text: b.q }), b.ta); }),
      h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'Answer what you can. One left blank takes the assumption in brackets.' }),
      h('div', { class: 'row', style: 'align-items:center' }, h('button', { class: 'btn go', text: 'Send answers', title: '⌘↵', onclick: function () {
        act({ kind: 'answer', answers: boxes.map(function (b) { return b.ta.value; }) }, 'Sent. The coordinator is planning.')();
      } }), h('button', { class: 'btn danger', text: 'Cancel the task', onclick: act({ kind: 'cancel' }, 'Cancelled.') }), right()));
  } else if (acts && t.needs === 'plan') {
    var fb =h('input', { type: 'text', placeholder: 'Or say what to change', 'aria-label': 'Changes to the plan' });
    controls = h('div', { class: 'stack' },
      t.planNote ? h('div', { class: 'quote', style: 'font-size:15.5px', text: t.planNote }) : null,
      h('div', { class: 'row', style: 'align-items:center' },
        h('button', { class: 'btn go', text: 'Approve the plan', onclick: act({ kind: 'approve' }, 'Approved. The team is on it.') }),
        h('button', { class: 'btn danger', text: 'Cancel', onclick: act({ kind: 'cancel' }, 'Cancelled.') }), right()),
      h('div', { class: 'inline-form' }, fb, h('button', { class: 'btn', text: 'Ask for changes', onclick: function () { if (fb.value.trim()) act({ kind: 'revise', feedback: fb.value }, 'Sent back to the coordinator.')(); } })));
  } else if (t.status === 'queued') {
    controls = h('div', { class: 'row', style: 'align-items:center' }, h('button', { class: 'btn small', text: 'Take it out of the queue', onclick: act({ kind: 'cancel' }, 'Taken out. The team won’t start it.') }), right());
  } else if (acts) {
    controls = h('div', { class: 'stack' },
      t.waitingMessage ? h('p', { class: 'why', text: t.waitingMessage }) : null,
      h('div', { class: 'row', style: 'align-items:center' },
        h('button', { class: 'btn go', text: 'Carry on', onclick: act({ kind: 'continue' }, 'Carrying on.') }),
        h('button', { class: 'btn danger', text: 'Cancel the task', onclick: act({ kind: 'cancel' }, 'Cancelled.') }), right()));
  }
  return controls;
}

function teamTaskCard(t) {
  var out = h('div');
  var card = h('article', { class: 'panel pad stack' + (t.waitingOnYou ? ' ask need' : '') });
  if (t.waitingOnYou) card.style.setProperty('display', 'flex');
  var controls = teamTaskControls(t, out, function () { setTimeout(render, 900); });
  var status = t.waitingOnYou ? 'Waiting on you' : t.status === 'running' ? 'Working' : t.status[0].toUpperCase() + t.status.slice(1);
  append(card, h('div', { class: 'stack', style: 'width:100%' },
    h('div', { class: 'spread' },
      h('div', null,
        h('h3', { class: 'serif', style: 'font-size:19px' }, h('button', { class: 'linkish', style: 'color:var(--ink);font:inherit', text: t.title, onclick: function () { go('team', { teamId: t.teamId }); } })),
        h('p', { class: 'faint', text: t.teamName + (t.requestedBy ? ', for ' + who(t.requestedBy) : '') + '. ' + money(t.spentUSD) + ' spent of a ' + money(t.budgetUSD) + ' cap.' })),
      h('span', { class: 'tag' + (t.waitingOnYou ? ' need' : t.status === 'done' ? ' go' : ''), text: status })),
    t.stages.length ? stageStrip(t) : null,
    t.packSummary ? h('details', null, h('summary', { text: 'What the team delivered' }), h('div', { style: 'font-size:14px;margin-top:8px' }, md(t.packSummary))) : null,
    t.code ? teamCode(t) : null,
    controls, out));
  return card;
}

/// A team task's code: its branch in each repo, and — once it's done —
/// pushing them, with one link per repo to open the pull request.
function teamCode(t) {
  var said = h('div');
  var changed = t.code.repos.filter(function (r) { return r.ahead !== 0; });
  var waiting = changed.filter(function (r) { return !r.pushed; });
  var push = t.status === 'done' && waiting.length ? h('button', { class: 'btn go small', text: 'Push the branches', onclick: function (e) {
    var restore = busy(e.target, 'Pushing…');
    api('POST', '/api/team-tasks/' + encodeURIComponent(t.id) + '/push', {}).then(function (r) {
      restore(); said.textContent = '';
      if (r.ok === false) { said.appendChild(msg(r)); return; }
      r.failed.forEach(function (f) { said.appendChild(h('div', { class: 'msg err', text: f.repo + ': ' + f.error })); });
      if (r.pushed.length) setTimeout(render, 900);
    });
  } }) : null;
  return h('div', { class: 'stack', style: 'gap:6px' },
    h('div', { class: 'faint', text: 'Code on ' + t.code.branch }),
    t.code.repos.map(function (r) {
      return h('div', { class: 'row', style: 'gap:8px;align-items:center' },
        h('code', { text: r.name }),
        h('span', { class: 'faint', text: r.ahead === 0 ? 'no changes' : r.ahead ? plural(r.ahead, 'commit', 'commits') : '' }),
        r.pushed ? (r.pushed.url ? h('a', { href: r.pushed.url, target: '_blank', rel: 'noopener', text: 'Open a pull request ↗' }) : h('span', { class: 'tag go', text: 'Pushed' })) : null);
    }),
    push, said);
}

function rateButtons(d, slot) {
  var up = h('button', { class: 'btn small icon', 'aria-label': 'Useful', title: 'Useful', 'aria-pressed': d.rating && d.rating.useful ? 'true' : 'false' }, icon('up', 16));
  var down = h('button', { class: 'btn small icon', 'aria-label': 'Not useful', title: 'Not useful', 'aria-pressed': d.rating && !d.rating.useful ? 'true' : 'false' }, icon('down', 16));
  var rate = function (useful) {
    return function () {
      api('POST', '/api/rate', { entryId: d.entryId, useful: useful }).then(function (r) {
        slot.textContent = '';
        if (r.ok === false) { slot.appendChild(msg(r)); return; }
        up.setAttribute('aria-pressed', useful ? 'true' : 'false'); down.setAttribute('aria-pressed', useful ? 'false' : 'true');
        if (useful) return;
        // Not useful: ask why, inline, so the worker learns more than a thumb.
        var why = h('input', { type: 'text', placeholder: 'What would have made it useful? (optional)', 'aria-label': 'What would have made it useful' });
        var send = function () {
          if (!why.value.trim()) return;
          api('POST', '/api/rate', { entryId: d.entryId, useful: false, note: why.value.trim() }).then(function (x) {
            slot.textContent = ''; slot.appendChild(msg(x, 'Thanks. ' + d.workerName + ' reads that before its next run.'));
          });
        };
        why.onkeydown = function (e) { if (e.key === 'Enter') send(); };
        append(slot, [h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { style: 'flex:1 1 260px' }, why), h('button', { class: 'btn small', text: 'Send', onclick: send }))]);
        why.focus();
      });
    };
  };
  up.onclick = rate(true); down.onclick = rate(false);
  return [up, down];
}

/// A delivered piece of work in a narrow column: title, who and when, and
/// the same read and rate controls underneath rather than beside.
function compactItem(d) {
  var detail = h('div', { hidden: true, style: 'font-size:13.5px' }, md(d.summary));
  var slot = h('div');
  return h('div', { class: 'stack', style: 'gap:6px;padding:14px 16px' },
    h('span', { style: 'font-weight:550', text: d.title }),
    h('span', { class: 'faint', text: [d.workerName, ago(d.at), d.costUSD != null ? money(d.costUSD) : null].filter(Boolean).join(' · ') }),
    h('div', { class: 'row', style: 'gap:6px' },
      d.summary ? h('button', { class: 'btn small', text: 'Read', onclick: function (e) { detail.hidden = !detail.hidden; e.target.textContent = detail.hidden ? 'Read' : 'Hide'; } }) : null,
      d.event ? h('button', { class: 'btn small quiet', text: 'In the Library', onclick: function () { go('library'); } }) : rateButtons(d, slot)),
    slot, d.summary ? detail : null);
}

function workItem(d, opts) {
  var detail = h('div', { hidden: true, style: 'grid-column:2 / -1' }, h('div', { class: 'quote', style: 'font-size:15px', text: d.summary || '' }));
  var meta = [d.workerName, d.forManager && opts && opts.showManager ? 'for ' + who(d.forManager) : null, ago(d.at), d.costUSD != null ? money(d.costUSD) : null,
    d.rating ? (d.rating.useful ? 'useful to ' : 'not useful to ') + who(d.rating.by) : null].filter(Boolean).join(', ');
  var rateSlot = h('div', { style: 'grid-column:2 / -1' });
  return h('div', { class: 'item' },
    h('span', { style: 'grid-row: span 2' }, avatar(d.workerId, d.workerName, 's')),
    h('div', { class: 't', text: d.title }),
    h('div', { class: 'acts' },
      d.summary ? h('button', { class: 'btn small', text: 'Read', onclick: function (e) { detail.hidden = !detail.hidden; e.target.textContent = detail.hidden ? 'Read' : 'Hide'; } }) : null,
      rateButtons(d, rateSlot)),
    h('div', { class: 'faint', text: meta }),
    rateSlot,
    d.summary ? detail : null);
}

