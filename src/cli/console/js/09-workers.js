// ---- workers ---------------------------------------------------------

function hireButton() { return state.me && state.me.canHire ? h('button', { class: 'btn go', onclick: function () { go('hire'); } }, icon('plus', 16), 'Hire a worker') : null; }

/// What a worker is up to, in a few words, and how loudly to say it.
function workerStatus(w) {
  var missing = (w.tools || []).filter(function (t) { return !t.ok; }).map(function (t) { return t.name; });
  if (!w.enabled) return { cls: '', text: 'Paused' };
  if (missing.length) return { cls: 'bad', text: 'Can’t reach ' + missing.join(', ') + (w.waiting ? ' · ' + w.waiting + ' waiting on you' : '') };
  if (w.waiting) return { cls: 'waiting', text: 'Waiting on you: ' + plural(w.waiting, 'thing', 'things') };
  if (w.state === 'working') return { cls: 'working', text: 'Working' };
  if (w.state === 'stuck') return { cls: 'stuck', text: 'Stuck: a run stopped on a failed step' + (w.stalled ? ' ' + ago(w.stalled.newest.at) : '') };
  return { cls: '', text: 'Idle · ' + (w.nextRunAt ? 'next run ' + when(w.nextRunAt) : 'works when asked') };
}

var TRUST_RUNG = { probation: 'Asks before work', trusted: 'Trusted', autonomous: 'On its own' };

/// How much a worker does alone, as three bars: one asks before work, all three
/// acts on its own. Neutral, since asking first isn't a warning.
function trustMeter(level) {
  var at = ['probation', 'trusted', 'autonomous'].indexOf(level);
  return h('span', { class: 'trust', title: 'Autonomy: ' + (TRUST_RUNG[level] || level) },
    h('span', { class: 'trust-bars', 'aria-hidden': 'true' }, [0, 1, 2].map(function (i) { return h('b', { class: i <= at ? 'on' : null }); })),
    h('span', { text: TRUST_RUNG[level] || level }));
}

/// The worker page's status chip: what's happening now first; when it's
/// idle and its newest run failed, that, in red.
/// Marked so a live update replaces the whole chip (row and all), not just
/// the first .badge inside it, which used to nest the row one level per
/// update and repeat "1 run needs a look".
function workerHeadBadge(w) {
  var el = workerHeadBadgeEl(w);
  el.setAttribute('data-wk-head-badge', '');
  return el;
}
function workerHeadBadgeEl(w) {
  var lr = w.last30 && w.last30.lastRun;
  var st = w.stalled;
  // The worker's list, filtered to the stalled runs, each with Retry and
  // Stop: opening only the newest left the others where nobody saw them.
  var openStalled = function () {
    state.wlFilter = 'look';
    var o = threadOpener[w.id];
    if (o && o.alive() && o.showLook) o.showLook(); else openWorker(w.id);
  };
  // Stuck: the badge lists the run that stopped, one click from retrying
  // or stopping it.
  if (st && w.state === 'stuck') {
    return h('button', { type: 'button', style: 'padding:0;border:0;background:none;cursor:pointer;font:inherit', title: 'A run stopped on a failed step ' + ago(st.newest.at) + '. Show it, to retry or stop it.', 'aria-label': 'Stuck: show the run that stopped', onclick: openStalled }, workerBadge(w));
  }
  var base = w.enabled && !w.waiting && w.state === 'idle' && workerStatus(w).cls !== 'bad' && lr && lr.outcome === 'failed'
    ? h('span', { class: 'badge bad', title: 'Its last run failed ' + ago(lr.at), text: 'Last run failed' })
    : workerBadge(w);
  if (!st || !st.movedOn) return base;
  // Later runs went fine, so it isn't stuck, but the stalled run still
  // waits for someone to resume or stop it.
  var many = st.count > 1;
  var look = h('button', { type: 'button', class: 'badge waiting', style: 'cursor:pointer;border:0;font:inherit',
    title: (many ? st.count + ' runs' : 'A run') + ' stopped on a failed step (the latest ' + ago(st.newest.at) + ') and ' + (many ? 'are' : 'is') + ' waiting for someone to retry or stop ' + (many ? 'them' : 'it') + '. Later runs went fine. Click to list ' + (many ? 'them' : 'it') + '.',
    onclick: openStalled }, many ? st.count + ' runs need a look' : '1 run needs a look');
  return h('span', { class: 'row', style: 'gap:6px;display:inline-flex;align-items:center' }, base, look);
}

/// A worker's state as a badge: the class says how loudly, the text what.
/// A solid disc before a title that says the state before anything else.
function HAS_ICON(name) { return Object.prototype.hasOwnProperty.call(ICONS, name); }
/// A list row's state as a small icon; its word is the label.
function rowMark(cls, word) {
  return h('span', { class: 'jl-mark ' + (cls || 'plain'), role: 'img', 'aria-label': word, title: word },
    cls === 'ok' ? icon('check', 13) : cls === 'bad' ? icon('x', 13) : h('i'));
}
function stateDisc(cls, label) {
  var ic = { ok: 'check', bad: 'x', stuck: 'x', waiting: 'clock', working: null }[cls];
  return h('span', { class: 'state-disc ' + (cls || 'idle'), role: 'img', 'aria-label': label, title: label }, ic ? icon(ic, 15) : h('i'));
}

function workerBadge(w) {
  var st = workerStatus(w);
  var cls = st.cls || (w.state === 'working' ? 'working' : w.enabled ? 'ok' : '');
  var short = !w.enabled ? 'Paused' : st.cls === 'bad' ? 'Can’t reach a tool' : w.waiting ? 'Waiting on you' : w.state === 'working' ? 'Working' : w.state === 'stuck' ? 'Stuck' : 'Idle';
  return h('span', { class: 'badge ' + cls, title: st.text, text: short });
}

/// The roster's spend day by day, a column a day; hovering or focusing a
/// day names who spent it. Null when the report isn't there to draw from.
function spendChart(rep) {
  var report = rep && rep.ok !== false ? rep.report : null;
  if (!report || !report.daily || !report.daily.length) return null;
  var days = report.daily, rows = report.byWorker || [];
  var most = days.reduce(function (n, d) { return Math.max(n, d.costUSD || 0); }, 0);
  var total = days.reduce(function (n, d) { return n + (d.costUSD || 0); }, 0);
  var dayName = function (key) { var p = key.split('-'); return new Date(+p[0], p[1] - 1, +p[2]).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); };
  var tip = h('div', { class: 'sc-tip', hidden: true });
  var plot = h('div', { class: 'sc-plot' });
  days.forEach(function (d, i) {
    var usd = d.costUSD || 0;
    var top = rows.map(function (r) { return { name: r.name, usd: ((r.daily || [])[i] || {}).costUSD || 0 }; })
      .filter(function (x) { return x.usd > 0; }).sort(function (a, b) { return b.usd - a.usd; }).slice(0, 3);
    var col;
    var show = function () {
      fill(tip, [h('b', { text: dayName(d.day) + ' · ' + money(usd) }),
        top.length ? top.map(function (x) { return h('span', { class: 'sc-tip-row' }, h('span', { text: x.name }), h('span', { text: money(x.usd) })); }) : h('span', { class: 'faint', text: 'Nothing spent' })]);
      tip.hidden = false;
      var x = col.offsetLeft + col.offsetWidth / 2;
      tip.style.left = Math.max(80, Math.min(plot.clientWidth - 80, x)) + 'px';
    };
    var hide = function () { tip.hidden = true; };
    col = h('button', { type: 'button', class: 'sc-col' + (usd > 0 ? ' some' : ''), 'aria-label': dayName(d.day) + ', ' + money(usd) + (top.length ? ', mostly ' + top.map(function (x) { return x.name; }).join(', ') : ''), onmouseenter: show, onfocus: show, onmouseleave: hide, onblur: hide },
      h('span', { style: 'height:' + (most ? (usd / most) * 100 : 0).toFixed(1) + '%' }));
    plot.appendChild(col);
  });
  plot.appendChild(tip);
  return h('section', { class: 'tcard spendchart', 'aria-label': 'Spend day by day' },
    h('div', { class: 'sc-head' },
      h('span', { class: 'label', text: 'Last ' + days.length + ' days' }),
      h('span', { style: 'font-size:13px' }, h('b', { text: money(total) }), h('span', { class: 'faint', text: ' · busiest day ' + money(most) })),
      h('button', { class: 'linkish', style: 'font-size:12.5px;color:var(--go)', text: 'Reports →', onclick: function () { go('reports'); } })),
    h('div', { class: 'sc-chart' }, plot,
      h('div', { class: 'sc-axis' }, h('span', { text: dayName(days[0].day) }), h('span', { text: 'Today' }))));
}

/// How a worker's newest run went, in a few words and a colour: "✓ 3h ago",
/// "✗ Failed 9:58 AM", "— Paused". From last30.lastRun on /api/workers.
function lastRunText(w) {
  var lr = w.last30 && w.last30.lastRun;
  if (!w.enabled) return { cls: 'quiet', text: '— Paused' };
  if (!lr) return { cls: 'quiet', text: '— No runs yet' };
  var at = dayLabel(lr.at) === 'Today' ? clock(lr.at) : ago(lr.at);
  if (lr.outcome === 'failed') return { cls: 'bad', text: '✗ Failed ' + at };
  if (lr.outcome === 'stopped') return { cls: 'quiet', text: '■ Stopped ' + ago(lr.at) };
  return { cls: 'ok', text: '✓ ' + ago(lr.at) };
}
/// Its success rate over 30 days, as a whole percent; null with no runs.
function successPct(l) { return l && l.jobs ? Math.round(100 * (l.jobs - l.failed) / l.jobs) : null; }
/// Spend against budget on one scale for every row: the fill is what it
/// spent, the tick its budget, so who spends most and who's near their cap
/// both read at a glance. Amber past 85% of its budget, red past it.
function budgetCell(spent, budget, scale) {
  spent = spent || 0;
  var pct = budget > 0 ? (spent / budget) * 100 : 0;
  var level = budget > 0 && pct >= 100 ? 'over' : budget > 0 && pct > 85 ? 'high' : '';
  var of = function (n) { return scale > 0 ? Math.min(100, (n / scale) * 100).toFixed(1) + '%' : '0%'; };
  return h('div', { class: 'wk-spend', title: budget > 0 ? Math.round(pct) + '% of its ' + money(budget) + ' budget' : 'No budget set' },
    h('span', { class: 'wk-spend-bar ' + level, role: 'img', 'aria-label': money(spent) + (budget > 0 ? ' of ' + money(budget) : '') },
      h('i', { style: 'width:' + of(spent) }), budget > 0 ? h('b', { style: 'left:' + of(budget) }) : null),
    h('span', { class: 'wk-spend-v', text: money(spent) }),
    budget > 0 ? h('span', { class: 'wk-spend-of', text: '/ ' + money(budget) }) : null);
}

function viewWorkers() {
  return Promise.all([api('GET', '/api/workers'), api('GET', '/api/report?days=30').catch(function () { return null; }), api('GET', '/api/teams').catch(function () { return []; }),
    api('GET', '/api/workers/retired').catch(function () { return null; })]).then(function (res) {
    var list = res[0], chart = spendChart(res[1]);
    var gone = letGoSection(res[3] && res[3].ok !== false ? res[3].workers : []);
    // Which teams each worker sits on, by name, as the teams list them.
    var teamsOf = {};
    (Array.isArray(res[2]) ? res[2] : []).forEach(function (t) {
      (t.members || []).forEach(function (m) { (teamsOf[m.name] = teamsOf[m.name] || []).push(t.shortName || t.name); });
    });
    var inTeam = function (w) { return !!teamsOf[w.name]; };
    if (!list.length) return [head('Workers', null, hireButton(), 'Workspace'), emptyState('No workers you can see yet.', 'Hire one, or ask your admin to make a team’s workers visible to you.', hireButton()), gone];
    var filter = state.workersFilter || 'all';
    var attention = function (w) { return workerStatus(w).cls === 'bad' || w.waiting > 0 || w.state === 'stuck' || !!(w.enabled && w.last30 && w.last30.lastRun && w.last30.lastRun.outcome === 'failed'); };
    var counts = { all: list.length, mine: list.filter(function (w) { return w.youManage; }).length, teams: list.filter(inTeam).length, solo: list.filter(function (w) { return !inTeam(w); }).length, attention: list.filter(attention).length };
    var body = h('tbody');
    var shown = h('span');
    var query = h('input', { type: 'search', placeholder: 'Filter by name', 'aria-label': 'Filter workers', value: state.workersQuery || '' });
    var trust = h('select', { 'aria-label': 'Trust level' }, h('option', { value: '', text: 'Any trust level' }),
      Object.keys(TRUST_RUNG).map(function (k) { return h('option', { value: k, text: TRUST_RUNG[k] }); }));
    // One scale for every row's spend bar: the most anyone spent or may.
    var scale = list.reduce(function (n, w) { return Math.max(n, w.spentThisMonthUSD || 0, w.budgetUSDPerMonth || 0); }, 0);
    var COLS = 8;
    var draw = function () {
      var q = query.value.trim().toLowerCase();
      state.workersQuery = query.value.trim();
      body.textContent = '';
      var rows = list.filter(function (w) {
        if (filter === 'mine' && !w.youManage) return false;
        if (filter === 'attention' && !attention(w)) return false;
        if (filter === 'teams' && !inTeam(w)) return false;
        if (filter === 'solo' && inTeam(w)) return false;
        if (trust.value && w.trust !== trust.value) return false;
        return !q || (w.name + ' ' + w.tagline + ' ' + (w.manager ? w.manager + ' ' + who(w.manager) : '')).toLowerCase().indexOf(q) >= 0;
      }).sort(function (a, b) { return (b.spentThisMonthUSD || 0) - (a.spentThisMonthUSD || 0); });
      rows.forEach(function (w) {
        var l = w.last30 || { jobs: 0, failed: 0 };
        var lr = lastRunText(w), st = workerStatus(w), ok = successPct(l);
        // What's live beats how the last run went, so it's said under it:
        // working, waiting on you, a tool it can't reach.
        var now = w.enabled && (st.cls === 'bad' || st.cls === 'waiting' || st.cls === 'working') ? st : null;
        var tr = h('tr', { class: 'link', tabindex: '0', onclick: function () { openWorker(w.id); }, onkeydown: function (e) { if (e.key === 'Enter') openWorker(w.id); } },
          h('td', null, h('div', { class: 'who' }, avatar(w.id, w.name, 's'), h('div', { style: 'min-width:0' },
            h('span', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, h('b', { text: w.name }), (teamsOf[w.name] || []).map(function (t) { return h('span', { class: 'teamtag', title: 'On the ' + t + ' team' }, icon('team', 12), t); })),
            h('span', { class: 'sub wk-tag', title: w.tagline, text: w.tagline })))),
          h('td', null, h('span', { class: 'wk-last ' + lr.cls, text: lr.text }), now ? h('span', { class: 'sub wk-now ' + now.cls, text: now.text }) : null),
          h('td', null, ok == null ? h('span', { class: 'faint', text: '—' }) : h('span', { class: 'wk-ok' },
            h('span', { class: 'wk-okbar' + (ok < 90 ? ' low' : ''), role: 'img', 'aria-label': ok + '% succeeded' }, h('i', { style: 'width:' + ok + '%' })),
            h('span', { class: 'wk-num', text: ok + '%' }))),
          h('td', { class: 'r', title: l.failed ? l.failed + ' failed' : null, text: String(l.jobs) }),
          h('td', null, h('span', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, trustMeter(w.trust), w.coding ? codingTag() : null)),
          h('td', null, w.manager ? whoChip(w.manager) : h('span', { class: 'faint', text: '—' }), h('span', { class: 'sub', text: askers(w) + ' can ask' })),
          h('td', { class: 'muted' }, w.schedule, w.enabled && w.nextRunAt ? h('span', { class: 'sub', text: 'Next ' + when(w.nextRunAt) }) : null),
          h('td', null, budgetCell(w.spentThisMonthUSD, w.budgetUSDPerMonth, scale)));
        body.appendChild(tr);
      });
      if (!rows.length) body.appendChild(h('tr', null, h('td', { colspan: String(COLS), class: 'muted', style: 'padding:28px 16px;text-align:center', text: 'No workers match.' })));
      shown.textContent = 'Showing ' + rows.length + ' of ' + list.length;
    };
    query.oninput = draw;
    trust.onchange = draw;
    draw();
    var waitingN = list.filter(function (w) { return w.waiting > 0; }).reduce(function (n, w) { return n + w.waiting; }, 0);
    var working = list.filter(function (w) { return w.state === 'working'; });
    var broken = list.filter(function (w) { return workerStatus(w).cls === 'bad'; }).length;
    var spent = list.reduce(function (n, w) { return n + (w.spentThisMonthUSD || 0); }, 0);
    var budget = list.reduce(function (n, w) { return n + (w.enabled ? w.budgetUSDPerMonth || 0 : 0); }, 0);
    var jobs = list.reduce(function (n, w) { return n + ((w.last30 || {}).jobs || 0); }, 0);
    var failed = list.reduce(function (n, w) { return n + ((w.last30 || {}).failed || 0); }, 0);
    var prior = list.reduce(function (n, w) { return n + ((w.last30 || {}).prior || 0); }, 0);
    var change = prior ? Math.round(100 * (jobs - prior) / prior) : null;
    var next = list.filter(function (w) { return w.enabled && w.nextRunAt; }).sort(function (a, b) { return a.nextRunAt - b.nextRunAt; })[0];
    var paused = list.filter(function (w) { return !w.enabled; }).length;
    var budgetPct = budget > 0 ? Math.min(100, (spent / budget) * 100) : 0;
    // A tab or filter redraws the table's rows, not the page.
    var tabsBox = h('div', { class: 'tabs', role: 'group', 'aria-label': 'Show' });
    var tab = function (id, label) {
      return h('button', { 'aria-pressed': filter === id ? 'true' : 'false', onclick: function (e) { filter = state.workersFilter = id; pressSeg(e.currentTarget); draw(); } }, label, h('span', { class: 'c', text: String(counts[id]) }));
    };
    append(tabsBox, [tab('all', 'All'), tab('mine', 'Managed by me'), counts.teams ? [tab('teams', 'In a team'), tab('solo', 'Solo')] : null, tab('attention', 'Needs attention')]);
    var link = function (text, onclick) { return h('button', { class: 'linkish ib-n', style: 'color:var(--go);text-align:left', text: text, onclick: onclick }); };
    return [head('Workers', plural(list.length, 'worker', 'workers') + (paused ? ', ' + paused + ' paused' : '') + '. How each is doing, who it answers to, and what it costs.',
        h('div', { class: 'page-actions' }, h('button', { class: 'btn', onclick: function () { go('chart'); } }, icon('chart', 16), 'Org chart'), hireButton()), 'Workspace'),
      h('div', { class: 'ib-stats wk-stats' },
        ibStat('Jobs, last 30 days', String(jobs), null, h('span', { class: 'ib-n' },
          change == null ? (jobs ? 'None in the 30 days before' : 'No runs yet')
            : [h('span', { class: change >= 0 ? 'wk-up' : 'wk-down', text: (change >= 0 ? '▲ ' : '▼ ') + Math.abs(change) + '%' }), ' vs prior 30 days'])),
        ibStat('Success rate', jobs ? successPct({ jobs: jobs, failed: failed }) + '%' : '—', jobs ? failed + ' failed of ' + jobs : 'Nothing has run yet'),
        ibStat('Waiting on you', String(waitingN), null, waitingN ? link('Open inbox →', function () { go('today'); }) : h('span', { class: 'ib-n', text: 'All clear' }), waitingN ? 'need' : null),
        ibStat('Working now', String(working.length), next ? 'Next: ' + next.name + ' ' + when(next.nextRunAt) : 'Nothing scheduled',
          broken ? h('span', { class: 'ib-n wk-down', text: plural(broken, 'can’t reach a tool', 'can’t reach a tool') }) : null),
        ibStat('Spend this month', money(spent), null, [link('of ' + money(budget) + ' budgeted · Reports →', function () { go('reports'); }),
          h('span', { class: 'wk-statbar' + (budgetPct > 85 ? ' high' : ''), role: 'img', 'aria-label': Math.round(budgetPct) + '% of the budget spent' }, h('i', { style: 'width:' + budgetPct.toFixed(1) + '%' }))])),
      chart,
      h('section', { class: 'tcard', 'aria-label': 'Workers' },
        h('div', { class: 'tbar' }, tabsBox, h('div', { class: 'tools' }, query, trust)),
        h('div', { class: 'tscroll' }, h('table', { class: 'data wk-table' },
          h('thead', null, h('tr', null, [['Worker'], ['Last run'], ['Success, 30d'], ['Jobs, 30d', 'r'], ['Trust'], ['Manager'], ['Schedule'], ['Spend vs budget']].map(function (t) { return h('th', { class: t[1] || null, text: t[0] }); }))),
          body)),
        h('div', { class: 'tfoot' }, shown, h('button', { class: 'linkish', style: 'color:var(--go)', text: 'View as org chart →', onclick: function () { go('chart'); } }))),
      gone];
  });
}

/// Workers let go that you could bring back: as they were, paused, under
/// the same id, so their journal and any team still listing them pick them
/// up again. Nothing at all when there are none.
function letGoSection(gone) {
  if (!gone || !gone.length) return null;
  return h('section', { class: 'sec', style: 'margin-top:16px', 'aria-label': 'Let go' },
    h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'Let go · ' + gone.length }),
      h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Brought back as they were, paused.' })),
    h('div', { class: 'sec-body flush' }, gone.map(function (w) {
      var out = h('span', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      var back = h('button', { class: 'btn small', text: 'Bring back' });
      back.onclick = function () {
        var restore = busy(back, 'Bringing back…');
        api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/bring-back').then(function (x) {
          restore();
          if (x.ok === false) { fill(out, [msg(x)]); return; }
          openWorker(x.worker.id);
        }, function (e) { restore(); fill(out, [msg({ ok: false, error: String((e && e.message) || e) })]); });
      };
      var meta = ['Let go ' + when(w.retiredAt)];
      if (w.manager) meta.push('managed by ' + w.manager);
      if (w.teams.length) meta.push('rejoins ' + listWords(w.teams));
      return h('div', { class: 'row', style: 'gap:12px;padding:12px 18px;align-items:center' },
        avatar(w.id, w.name, 's'),
        h('span', { class: 'stack', style: 'gap:2px;flex:1;min-width:0' }, h('b', { text: w.name }),
          h('span', { class: 'faint', style: 'font-size:12.5px', text: (w.tagline ? w.tagline + ' · ' : '') + meta.join(' · ') })),
        out, back);
    })));
}

/// Every run a worker has finished, newest first, 50 at a time. A row
/// "Push again" under a run's push result when a repo couldn't be pushed:
/// once the token or the tests are put right, the server tries again.
function pushAgain(r, w) {
  if (!w.youManage || !r.result || r.result.name !== 'pull-requests.md' || !/could not push|not pushed — (?!no changes)/.test(r.result.body)) return null;
  var out = h('div');
  var b = h('button', { class: 'btn small', text: 'Push again' });
  b.onclick = function (e) {
    e.stopPropagation();
    var restore = busy(b, 'Pushing…');
    api('POST', '/api/runs/' + encodeURIComponent(r.runId) + '/push', {}).then(function (x) {
      restore();
      fill(out, x.ok === false ? [msg(x)] : [h('div', { class: 'wc-out', style: 'margin-top:0' }, md(x.result))]);
    });
  };
  return h('div', { class: 'stack', style: 'gap:8px' }, h('div', null, b), out);
}

/// opens to show what the run produced.
function runsView(w) {
  var outcome = state.runsOutcome || '';
  var body = h('tbody');
  var foot = h('div', { class: 'tfoot' });
  var count = h('span', { class: 'faint' });
  var before = null;
  var MARK = { done: ['Finished', 'ok'], failed: ['Failed', 'bad'], stopped: ['Stopped', ''] };
  var row = function (r) {
    var isMd = r.result && /\.(md|markdown|txt)$/i.test(r.result.name);
    // Its whole story is on its own page: every step, its activity, what
    // it changed.
    var openIt = h('button', { class: 'linkish', style: 'font-size:13px;color:var(--go);margin-bottom:8px', text: 'Open the run →', onclick: function (e) {
      e.stopPropagation(); openRun(r.runId);
    } });
    var detail = h('tr', { class: 'run-detail', hidden: true }, h('td', { colspan: '6' },
      h('div', null, openIt),
      r.error ? h('div', { class: 'msg err', style: 'margin-bottom:10px', text: r.error }) : null,
      r.result ? h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint' }, 'What it produced: ', h('code', { text: r.result.name })),
        h('div', { class: 'wc-out', style: 'margin-top:0' }, isMd ? md(r.result.body) : h('pre', { text: r.result.body })),
        pushAgain(r, w))
        : !r.error ? h('span', { class: 'faint', text: 'It produced no file.' }) : null));
    var open = true;
    var tr = h('tr', { class: open ? 'link' : null, tabindex: open ? '0' : null, 'aria-expanded': open ? 'false' : null },
      h('td', { class: 'run-mark' }, rowMark(MARK[r.outcome][1], MARK[r.outcome][0])),
      h('td', { class: 'wrap' }, r.runNumber ? h('span', { class: 'run-no', text: '#' + r.runNumber }) : null, h('b', { style: 'font-weight:600', text: r.title }),
        r.outcome !== 'done' ? h('span', { class: 'run-word ' + MARK[r.outcome][1], text: MARK[r.outcome][0] }) : null,
        r.result ? h('span', { class: 'sub', text: r.result.name }) : null,
        // Its pull requests, to open straight from the list.
        (r.pullRequests || []).length ? h('div', { class: 'wl-pr-pills', role: 'group', 'aria-label': plural(r.pullRequests.length, 'pull request', 'pull requests') },
          r.pullRequests.map(function (p) {
            var st = PR_STATE[p.state] || ['plain', p.state];
            return h('a', { class: 'wl-pr-pill ' + st[0], href: p.url, target: '_blank', rel: 'noopener', title: st[1] + (p.branch ? ' · ' + p.branch : ''), onclick: function (e) { e.stopPropagation(); } },
              icon('branch', 12), h('span', { text: prLabel(p) }), h('span', { class: 'wl-pr-st', text: st[1] }));
          })) : null),
      h('td', { class: 'r', text: String(r.steps) }),
      h('td', { class: 'r', text: r.minutes ? r.minutes + ' min' : '<1 min' }),
      h('td', { class: 'r', text: r.costUSD ? money(r.costUSD) : '—' }),
      h('td', { class: 'r', text: when(r.at) }));
    if (open) {
      var toggle = function () { detail.hidden = !detail.hidden; tr.setAttribute('aria-expanded', detail.hidden ? 'false' : 'true'); };
      tr.onclick = toggle; tr.onkeydown = function (e) { if (e.key === 'Enter') toggle(); };
    }
    return [tr, detail];
  };
  var more = h('button', { class: 'btn small', text: 'Load 50 more' });
  var load = function () {
    var q = '/api/workers/' + encodeURIComponent(w.id) + '/runs?limit=50' + (outcome ? '&outcome=' + outcome : '') + (before ? '&before=' + before : '');
    var restore = before ? busy(more, 'Loading…') : function () {};
    return api('GET', q).then(function (x) {
      restore();
      if (x.ok === false) { body.replaceChildren(h('tr', null, h('td', { colspan: '6' }, msg(x)))); return; }
      if (!before && !x.runs.length) body.appendChild(h('tr', null, h('td', { colspan: '6', class: 'muted', style: 'padding:28px 16px;text-align:center', text: outcome ? 'No runs like that.' : w.name + ' hasn’t finished a run yet.' })));
      x.runs.forEach(function (r) { append(body, row(r)); });
      before = x.nextBefore;
      var shown = body.querySelectorAll('tr:not(.run-detail)').length;
      count.textContent = x.total ? 'Showing ' + Math.min(shown, x.total) + ' of ' + plural(x.total, 'run', 'runs') : '';
      more.hidden = !before;
    });
  };
  more.onclick = load;
  var tab = function (id, label) { return h('button', { 'aria-pressed': outcome === id ? 'true' : 'false', text: label, onclick: function () { state.runsOutcome = id; render(); } }); };
  var node = h('section', { class: 'tcard', 'aria-label': 'Runs' },
    h('div', { class: 'tbar' }, h('div', { class: 'tabs', role: 'group', 'aria-label': 'Show' }, tab('', 'All'), tab('done', 'Finished'), tab('failed', 'Failed'), tab('stopped', 'Stopped'))),
    h('div', { class: 'tscroll' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, h('th', { class: 'run-mark' }, h('span', { class: 'sr-only', text: 'Outcome' })), h('th', { text: 'Run' }), h('th', { class: 'r', text: 'Steps' }), h('th', { class: 'r', text: 'Took' }), h('th', { class: 'r', text: 'Cost' }), h('th', { class: 'r', text: 'Started' }))),
      body)),
    foot);
  append(foot, [count, more]);
  load();
  return node;
}

