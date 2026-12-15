// ---- reports ---------------------------------------------------------

// The desktop app's crew report (WorkerReportPane), for the workers you can
// see: what they delivered, what it cost, and where the time went. Money
// leads the table because "what did this cost me" is why the page is open.
function workedTime(ms) {
  var mins = Math.round((ms || 0) / 60000);
  if (mins <= 0) return '—';
  return mins < 60 ? mins + 'm' : Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
}
function tokens(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n || 0); }
function cents(n) { return '$' + (n || 0).toFixed(2); }
function perJob(r) { return r.itemsDone > 0 ? r.costUSD / r.itemsDone : null; }
function shortDay(key) {
  var p = key.split('-').map(Number);
  return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// One measure per chart, each on its own axis: jobs, dollars, hours and
// tokens are four units, and no two belong on one scale. One accent for
// all four: the shape is the point, not which chart is which colour.
// up: whether more than last time reads as good (more spend isn't).
var METRICS = [
  { key: 'itemsDone', label: 'Jobs finished', fmt: String, up: true },
  { key: 'costUSD', label: 'Spend', fmt: cents, up: false },
  { key: 'workedMs', label: 'Agent time', fmt: workedTime, up: true },
  { key: 'tokens', label: 'Tokens', fmt: tokens, up: true }
];

/// "▲ 18% vs prior", against the window of equal length before. Nothing
/// when there is no prior window (all time) or nothing in either.
function rpDelta(cur, prev, upIsGood) {
  if (prev == null || (!cur && !prev)) return null;
  if (!prev) return h('span', { class: 'rp-delta ' + (upIsGood ? 'good' : 'warm'), text: '▲ new vs prior' });
  var pct = Math.round(((cur - prev) / prev) * 100);
  if (!pct) return h('span', { class: 'rp-delta', text: 'same as prior' });
  return h('span', { class: 'rp-delta ' + ((pct > 0) === upIsGood ? 'good' : 'warm'), text: (pct > 0 ? '▲ ' : '▼ ') + Math.abs(pct) + '% vs prior' });
}

/// A measure by day: its total, the change on the window before (prev,
/// when known), and its bars under two light gridlines.
function dayChart(m, daily, prev) {
  var total = daily.reduce(function (n, d) { return n + (d[m.key] || 0); }, 0);
  var max = Math.max.apply(null, daily.map(function (d) { return d[m.key] || 0; }).concat([0]));
  var bars = h('div', { class: 'dbars rp-plot', role: 'img', 'aria-label': m.label + ' by day, ' + m.fmt(total) + ' in total' },
    h('span', { class: 'rp-grid', style: 'top:0' }), h('span', { class: 'rp-grid', style: 'top:50%' }));
  daily.forEach(function (d) {
    var v = d[m.key] || 0;
    bars.appendChild(h('i', { class: v ? (v === max ? 'peak' : '') : 'zero', title: shortDay(d.day) + ': ' + m.fmt(v), style: 'height:' + (max ? Math.max(4, (v / max) * 100) : 0).toFixed(1) + '%' }));
  });
  if (!total) bars.appendChild(h('span', { class: 'none', text: 'None in this window' }));
  return h('div', { class: 'mchart rp-chart' },
    h('div', { class: 'k' }, h('span', { text: m.label }), total ? h('span', { class: 'rp-peak', text: 'peak ' + m.fmt(max) + ' a day' }) : null),
    h('div', { class: 'rp-vrow' }, h('span', { class: 'v', text: m.fmt(total) }), prev === undefined ? null : rpDelta(total, prev, m.up !== false)),
    bars,
    daily.length ? h('div', { class: 'axis' }, h('span', { text: shortDay(daily[0].day) }), h('span', { text: shortDay(daily[daily.length - 1].day) })) : null);
}

/// One CSV cell. Text that starts like a formula (=, +, -, @) is opened
/// as one by a spreadsheet: a Slack name of "=HYPERLINK(…)" would be a live
/// link. Such text gets a leading ' so it reads as text.
function csvCell(v) {
  var t = String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}

function reportCsv(rows) {
  var cols = ['Worker', 'Jobs finished', 'Jobs failed', 'Success %', 'Pull requests', 'Shifts', 'Quiet shifts', 'Failed shifts', 'Agent minutes', 'Tokens', 'Spend USD', 'Spend per job USD', 'Spend per pull request USD'];
  return [cols].concat(rows.map(function (r) {
    var pj = perJob(r), prs = r.pullRequests || 0, pp = perPr(r);
    var sr = successRate(r);
    return [r.name, r.itemsDone, r.itemsFailed, sr == null ? '' : Math.round(sr * 100), prs, r.shifts, r.quietShifts, r.failedShifts, Math.round(r.workedMs / 60000), r.inputTokens + r.outputTokens, r.costUSD.toFixed(2), pj == null ? '' : pj.toFixed(2), pp == null ? '' : pp.toFixed(2)];
  })).map(function (row) { return row.map(csvCell).join(','); }).join('\n');
}

/// What a pull request cost: the runs that opened them over how many they
/// opened, not all the spend (a worker mostly doing other jobs would charge
/// all of it to its few PRs). Null when it opened none.
function perPr(r) { return r.pullRequests ? (r.prCostUSD || 0) / r.pullRequests : null; }

/// Of the jobs that ended, the share that finished; null when none ended.
function successRate(r) { var n = r.itemsDone + (r.itemsFailed || 0); return n ? r.itemsDone / n : null; }

/// Workers or Slack: which report the Reports page shows.
function reportSwitch() {
  var on = state.reportView || 'workers';
  return h('div', { class: 'seg', role: 'group', 'aria-label': 'Report' }, [['workers', 'Workers'], ['spend', 'Spend'], ['day', 'Day'], ['slack', 'Slack'], ['watching', 'Watching']].map(function (o) {
    // The tab picked here is the one Reports opens on next time.
    return h('button', { 'aria-pressed': on === o[0] ? 'true' : 'false', text: o[1], onclick: function (e) { state.reportView = o[0]; store('overgo-report-view', o[0]); pressSeg(e.currentTarget); reportsRedraw(); } });
  }));
}
/// 7 days, 30 days or all time, for the Workers and Slack reports.
function reportRange(days) {
  return h('div', { class: 'seg', role: 'group', 'aria-label': 'Window' }, [[7, '7 days'], [30, '30 days'], ['month', 'This month'], [0, 'All time']].map(function (o) {
    return h('button', { 'aria-pressed': days === o[0] ? 'true' : 'false', text: o[1], onclick: function (e) { state.reportDays = o[0]; pressSeg(e.currentTarget); reportsRedraw(); } });
  }));
}

/// The Reports page's body, redrawn in place when its tab or range
/// changes: the page stays up, no Loading flash.
var reportsHost = null;
function reportsRedraw() {
  var host = reportsHost;
  if (!host || !host.isConnected) { render(); return; }
  var seq = host.rpSeq = (host.rpSeq || 0) + 1;
  host.classList.add('rp-busy');
  reportPage().then(function (nodes) {
    if (host.rpSeq !== seq) return;
    host.classList.remove('rp-busy');
    fill(host, nodes);
  }, function (e) {
    if (host.rpSeq !== seq) return;
    host.classList.remove('rp-busy');
    fill(host, [h('div', { class: 'msg err', text: String((e && e.message) || e) })]);
  });
}

/// Every worker's budget times a factor, in whole dollars. Never below what
/// it has already spent this month, which would stop it on the spot.
function scaledBudgets(workers, factor) {
  return workers.map(function (w) {
    return { id: w.id, name: w.name, from: w.capUSD, to: Math.max(1, Math.ceil(w.spentUSD), Math.round(w.capUSD * factor)) };
  }).filter(function (c) { return c.to !== c.from; });
}

/// How Reports value a pull request, for an admin: a multiple of the
/// agent time, with a floor. Read when opened.
function savedSettings() {
  var body = h('div', { class: 'stack', style: 'gap:10px;margin-top:10px' }, thinking('Reading…'));
  var box = h('details', { class: 'rp-saved-how' }, h('summary', { class: 'linkish inl-link', style: 'cursor:pointer', text: 'Change how time saved is counted' }), body);
  var loaded = false;
  box.addEventListener('toggle', function () {
    if (!box.open || loaded) return;
    loaded = true;
    api('GET', '/api/admin/rules').then(function (res) {
      if (res.ok === false) { fill(body, [msg(res)]); return; }
      var R = res.rules;
      var mult = h('input', { type: 'number', min: '1', max: '50', step: '0.5', value: String(R.prSavedMultiplier) });
      var min = h('input', { type: 'number', min: '0.25', max: '24', step: '0.25', value: String(R.prSavedMinHours) });
      var out = h('span', { 'aria-live': 'polite' });
      var save = h('button', { class: 'btn go small', text: 'Save', onclick: function () {
        var restore = busy(save, 'Saving…');
        api('POST', '/api/admin/rules', { patch: { prSavedMultiplier: Number(mult.value) || null, prSavedMinHours: Number(min.value) || null } }).then(function (x) {
          restore();
          if (x.ok === false) { fill(out, [msg(x)]); return; }
          render();
        });
      } });
      fill(body, [
        h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: 'A person’s time saved is 1.5× agent time. A run that opened a pull request counts at the multiple below instead, and never less than the hours. Opened, not merged: a declined one still counts.' }),
        h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Time saved by a pull request (× its agent time)', mult), h('label', { class: 'field' }, 'At least (hours per pull request)', min)),
        h('div', { class: 'row' }, save, out)]);
    });
  });
  return box;
}

/// The org's budgets for an admin: each manager's allowance against what
/// they've committed, and each worker's budget, editable where they stand.
/// Who used the money is on Reports.
function budgetsByManager() {
  var box = h('section', { class: 'panel pad stack' }, h('h2', { class: 'section-title', text: '3. What each worker may spend' }), thinking('Adding it up…'));
  var saving = function (input, note, send) {
    input.onchange = function () {
      note.className = 'faint'; note.textContent = 'Saving…';
      send(input.value.trim()).then(function (x) {
        if (x.ok === false) { note.className = 'msg err'; note.textContent = x.error; return; }
        draw();
      }, function (e) { note.className = 'msg err'; note.textContent = String((e && e.message) || e); });
    };
  };
  var amount = function (value, label, placeholder) {
    return h('input', { type: 'number', min: '0', step: '1', value: value == null ? '' : String(Math.round(value * 100) / 100), placeholder: placeholder || '', 'aria-label': label, style: 'width:90px' });
  };
  var draw = function () {
    return api('GET', '/api/spend?all=1').then(function (s) {
      if (s.ok === false) { fill(box, [h('h2', { class: 'section-title', text: '3. What each worker may spend' }), msg(s)]); return; }
      var byId = {};
      s.workers.forEach(function (w) { byId[w.id] = w; });
      var over = s.budgetUSD && s.capsUSD > s.budgetUSD;
      // Every worker at once: says what would change, then changes it.
      var bulkOut = h('span', { 'aria-live': 'polite', style: 'font-size:13px' });
      var applyAll = function (button, factor, what) {
        var changes = scaledBudgets(s.workers, factor);
        if (!changes.length) { bulkOut.className = 'faint'; bulkOut.textContent = 'Nothing to change.'; return; }
        var after = s.capsUSD + changes.reduce(function (sum, c) { return sum + c.to - c.from; }, 0);
        if (!confirm(what + '\\n\\nThis changes ' + plural(changes.length, 'worker', 'workers') + ', and budgets go from ' + money(s.capsUSD) + ' to ' + money(after) + ' in total. No budget goes below what that worker has already spent.')) return;
        var restore = busy(button, 'Changing…');
        changes.reduce(function (chain, c) {
          return chain.then(function (failed) {
            return api('POST', '/api/workers/' + encodeURIComponent(c.id) + '/update', { patch: { budgetUSDPerMonth: c.to } }).then(function (x) { return x.ok === false ? failed.concat(c.name) : failed; }, function () { return failed.concat(c.name); });
          });
        }, Promise.resolve([])).then(function (failed) {
          restore();
          if (failed.length) { bulkOut.className = 'msg err'; bulkOut.textContent = 'Couldn’t change: ' + failed.join(', ') + '.'; return; }
          draw();
        });
      };
      var percent = h('input', { type: 'number', step: '1', placeholder: '-10', 'aria-label': 'Change every worker’s budget by this percent', style: 'width:80px' });
      var byPercent = h('button', { type: 'button', class: 'btn small', text: 'Change all', onclick: function () {
        var p = Number(percent.value);
        if (!p || p <= -100) { bulkOut.className = 'msg err'; bulkOut.textContent = 'Say a percent, like 10 or -10.'; return; }
        applyAll(byPercent, 1 + p / 100, 'Change every worker’s budget by ' + p + '%?');
      } });
      var toFit = over ? h('button', { type: 'button', class: 'btn small go', text: 'Fit budgets to ' + money(s.budgetUSD), onclick: function () {
        applyAll(toFit, s.budgetUSD / s.capsUSD, 'Scale every worker’s budget down to fit the ' + money(s.budgetUSD) + ' org budget?');
      } }) : null;
      var bulk = s.workers.length ? h('div', { class: 'row', style: 'gap:10px;align-items:center' }, toFit, h('span', { class: 'faint', style: 'font-size:13px' }, 'Every worker’s budget by'), percent, h('span', { class: 'faint', style: 'font-size:13px' }, '%'), byPercent, bulkOut) : null;
      var rows = (s.managers || []).map(function (m) {
        var allow = m.exempt ? null : h('span', { class: 'faint', style: 'font-size:13px' },
          'Allowance ' + money(m.allowanceUSD) + (m.ownAllowance ? ' (their own)' : ' (the default)'),
          inlineAmount({
            label: m.name + '’s allowance: all their workers together', unit: 'a month',
            title: 'Allowance for their own workers', sub: 'For ' + m.name + ' only. A hire or raise past it waits for an approver.',
            value: m.ownAllowance ? m.allowanceUSD : null, placeholder: 'Default', fallback: 'Use the default',
            save: function (v) { return api('POST', '/api/admin/people/allowance', { slackUserId: m.slackUserId, allowanceUSD: v }); }
          }));
        var workers = m.workerIds.map(function (id) { return byId[id]; }).filter(Boolean).map(function (w) {
          var wNote = h('span', { 'aria-live': 'polite', style: 'font-size:13px' });
          var cap = amount(w.capUSD, 'Monthly budget for ' + w.name);
          saving(cap, wNote, function (v) {
            if (!(Number(v) > 0)) return Promise.resolve({ ok: false, error: 'A budget must be above zero.' });
            return api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/update', { patch: { budgetUSDPerMonth: Number(v) } });
          });
          var hot = w.paceUSD != null && w.capUSD > 0 && w.paceUSD > w.capUSD;
          var pct = w.capUSD > 0 ? Math.min(100, (w.spentUSD / w.capUSD) * 100) : 0;
          return h('div', { class: 'wb-row' },
            h('div', { class: 'wb-name' }, avatar(w.id, w.name, 's'),
              h('button', { class: 'linkish', style: 'font-size:13.5px;color:var(--ink)', text: w.name, onclick: function () { go('worker', { workerId: w.id, workerTab: 'settings' }); } })),
            h('span', { class: 'amt' }, h('span', { class: 'unit', text: '$' }), cap),
            h('div', { class: 'wb-use' },
              h('div', { class: 'meter' + (hot || pct >= 100 ? ' high' : '') }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })),
              h('span', { class: hot ? 'pc-stop' : 'faint', style: 'font-size:12.5px;margin:0', text: money(w.spentUSD) + ' spent' + (w.paceUSD != null && w.spentUSD > 0 ? ' · on pace for ' + money(w.paceUSD) : '') + (hot ? ', over budget' : '') + (w.enabled ? '' : ' · paused') }),
              wNote));
        });
        return h('details', { open: true, style: 'border-top:1px solid var(--line);padding:10px 0' },
          h('summary', { style: 'cursor:pointer' }, h('b', { text: m.name }),
            h('span', { class: 'faint', style: 'margin-left:10px;font-size:13px', text: plural(m.workerIds.length, 'worker', 'workers') + ' · budgets ' + money(m.capsUSD) + ' · spent ' + money(m.spentUSD) + (m.paceUSD != null ? ' · on pace for ' + money(m.paceUSD) : '') })),
          h('div', { class: 'stack', style: 'gap:6px;margin-top:8px' },
            allow ? h('div', { class: 'pc', style: 'padding-left:18px;min-width:0' }, allow)
              : h('p', { class: 'faint', style: 'margin:0;padding-left:18px;font-size:13px', text: m.slackUserId ? 'An admin, so no allowance applies.' : 'Not linked to Slack, so no allowance applies and they can’t be reached there. Give these workers a manager on Slack.' }),
            m.over ? h('p', { class: 'msg need', style: 'margin:0 0 0 18px', text: 'Budgets are ' + money(m.capsUSD - m.allowanceUSD) + ' over their ' + money(m.allowanceUSD) + ' allowance. What’s running keeps running, but their next hire or raise needs approval.' }) : null,
            workers));
      });
      fill(box, [h('h2', { class: 'section-title', text: '3. What each worker may spend' }),
        h('p', { class: 'hint', style: 'font-size:13px', text: 'A worker pauses at its budget. Grouped by who manages it, with each manager’s allowance. Who used the money is on Reports, under Spend.' }),
        h('p', { style: 'margin:0', text: 'Worker budgets add up to ' + money(s.capsUSD) + (s.budgetUSD ? ', against an org budget of ' + money(s.budgetUSD) : '') + '. ' + money(s.spentUSD) + ' spent this month.' }),
        over ? h('p', { class: 'msg need', style: 'margin:0', text: 'That’s ' + money(s.capsUSD - s.budgetUSD) + ' more than the org budget.' }) : null,
        bulk,
        rows.length ? h('div', null, rows) : h('p', { class: 'muted', text: 'No workers yet.' })]);
    }, function (e) { fill(box, [msg({ ok: false, error: String((e && e.message) || e) })]); });
  };
  draw();
  return box;
}

function pad2(n) { return (n < 10 ? '0' : '') + n; }
function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function spendDay(s, long) {
  var p = s.split('-');
  return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, long ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });
}
/// The next round number at or above v (1, 2, 2.5 or 5 times a power of ten).
function niceMax(v) {
  if (!(v > 0)) return 1;
  var e = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
  var m = [1, 2, 2.5, 5, 10].filter(function (x) { return x * e >= v - 1e-9; })[0];
  return m * e;
}
/// What the chart's total covers, said beside it.
function spendRangeLabel(r) {
  if (r.preset === 'month') return 'month to date';
  if (r.preset === 'custom') return null;
  if (r.preset === '365') return 'last 12 months';
  return 'last ' + (Number(r.preset) || 30) + ' days';
}
/// The days a range choice covers, in the viewer's calendar.
function spendRange(r) {
  var today = new Date(), to = ymd(today);
  if (r.preset === 'custom') return { from: r.from || to, to: r.to || to };
  if (r.preset === 'month') return { from: ymd(new Date(today.getFullYear(), today.getMonth(), 1)), to: to };
  var n = Number(r.preset) || 30;
  return { from: ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (n - 1))), to: to };
}

/// One worker or all of them, for the spend report's header. Redraws the
/// whole report.
function spendWorkerPick(all, workers) {
  var who = h('select', { class: 'select-sm', 'aria-label': 'Whose spend' }, h('option', { value: '', text: all ? 'Every worker' : 'All my workers' }),
    workers.map(function (w) { return h('option', { value: w.id, text: w.name }); }));
  who.value = state.spendWorker || '';
  who.onchange = function () { state.spendWorker = who.value; reportsRedraw(); };
  return who;
}

/// The Reports range (reportRange) as the days the spend report covers.
/// All time is the last year: the longest the chart draws.
function spendRangeOf(days) {
  if (days === 'month') return { preset: 'month' };
  return { preset: String(days || 365) };
}

/// Share of a total, said plainly: "34%", "under 1%".
function shareText(part, total) {
  if (!(total > 0) || !(part > 0)) return '';
  var p = (part / total) * 100;
  return p < 1 ? 'under 1%' : Math.round(p) + '%';
}

/// A ranked list of where the money went, biggest first, each with a bar
/// against the biggest and its share of the whole. Six shown, the rest
/// summed.
function spendRanked(items, total, empty) {
  if (!items.length) return h('p', { class: 'muted', style: 'margin:0', text: empty });
  var max = items[0].costUSD || 1, shown = items.slice(0, 6), rest = items.slice(6);
  var restUSD = rest.reduce(function (n, x) { return n + x.costUSD; }, 0);
  return h('ol', { class: 'sp-rank' }, shown.map(function (x) {
    return h('li', null,
      h('div', { class: 'sp-rank-top' },
        h('span', { class: 'sp-rank-l', title: x.label }, x.color ? h('i', { class: 'sd-key', style: 'background:' + x.color }) : null, h('span', { text: x.label })),
        h('b', { text: money(x.costUSD) })),
      h('div', { class: 'sp-rank-bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + Math.max(1, (x.costUSD / max) * 100).toFixed(1) + '%' + (x.color ? ';background:' + x.color : '') })),
      h('span', { class: 'sp-rank-n', text: [shareText(x.costUSD, total), x.sub].filter(Boolean).join(' · ') }));
  }), rest.length ? h('li', { class: 'sp-rank-more', text: plural(rest.length, 'more', 'more') + ', ' + money(restUSD) }) : null);
}

/// Where spend came from (shared/org/spendView.ts SpendSource): a label and
/// the colour it takes in the chart.
var SPEND_SOURCE = {
  mcp: ['MCP', 'var(--need)'],
  slack: ['Slack', 'var(--ok)'],
  console: ['Console', 'var(--go)'],
  trigger: ['Triggers', 'var(--info)'],
  team: ['Teams', 'var(--violet)'],
  other: ['Schedule or own work', 'var(--faint)'],
};
var SPEND_SOURCE_ORDER = ['mcp', 'slack', 'console', 'trigger', 'team', 'other'];

/// " via MCP" for one source, " (MCP $9 · Slack $1)" for several.
function spendSourcesText(bySource, total) {
  var keys = SPEND_SOURCE_ORDER.filter(function (k) { return (bySource || {})[k] >= 0.005; });
  if (!keys.length) return '';
  if (keys.length === 1) return ' via ' + SPEND_SOURCE[keys[0]][0];
  return ' (' + keys.map(function (k) { return SPEND_SOURCE[k][0] + ' ' + money(bySource[k]); }).join(', ') + ')';
}

/// A thin bar of spend by source, in the chart's colours.
function sourceBar(bySource, total, wide) {
  var keys = SPEND_SOURCE_ORDER.filter(function (k) { return (bySource[k] || 0) >= 0.005; });
  var label = keys.map(function (k) { return SPEND_SOURCE[k][0] + ' ' + money(bySource[k]); }).join(', ');
  return h('span', { class: 'sp-src' + (wide ? ' wide' : ''), role: 'img', title: label, 'aria-label': label || 'Nothing spent' },
    keys.map(function (k) { return h('i', { style: 'width:' + (total ? (bySource[k] / total) * 100 : 0).toFixed(2) + '%;background:' + SPEND_SOURCE[k][1] }); }));
}

/// Who used a worker, a team's tasks for several people as one entry.
function spendUsers(w) {
  var out = [], teams = {};
  w.users.forEach(function (u) {
    if (!u.teamName) { out.push({ label: u.by, spentUSD: u.spentUSD }); return; }
    if (!teams[u.teamName]) { teams[u.teamName] = { label: u.teamName, spentUSD: 0 }; out.push(teams[u.teamName]); }
    teams[u.teamName].spentUSD += u.spentUSD;
  });
  return out.sort(function (a, b) { return b.spentUSD - a.spentUSD; });
}

/// By worker, one line each: what it spent in the range and on how many
/// runs and answers, its month against its budget and its pace, where the
/// spend came from and who it went on. A row opens the full split.
/// Each of the workers joins its month (/api/spend) with the range's breakdown.
function spendWorkerTable(workers, rangeLabel) {
  var SORTS = {
    spent: function (w) { return w.spentUSD; },
    share: function (w) { return w.capUSD > 0 ? w.monthUSD / w.capUSD : 0; },
    pace: function (w) { return w.capUSD > 0 && w.paceUSD != null ? w.paceUSD / w.capUSD : -1; },
  };
  var tbody = h('tbody'), headRow = h('tr');
  var key = function () { return SORTS[state.spendSort] ? state.spendSort : 'spent'; };
  var th = function (k, label, cls) {
    var on = key() === k;
    return h('th', { class: cls || null, 'aria-sort': on ? 'descending' : null },
      k ? h('button', { 'aria-pressed': on ? 'true' : 'false', text: label + (on ? ' ↓' : ''), onclick: function () { state.spendSort = k; draw(); } }) : label);
  };
  var detailOf = function (w) {
    var rows = w.users.map(function (u) {
      return h('tr', null, h('td', { text: u.label }), h('td', { class: 'r', text: money(u.spentUSD) }), h('td', null, sourceBar(u.bySource || {}, u.spentUSD, true)),
        h('td', { class: 'faint', text: SPEND_SOURCE_ORDER.filter(function (k) { return (u.bySource || {})[k] >= 0.005; }).map(function (k) { return SPEND_SOURCE[k][0] + ' ' + money(u.bySource[k]); }).join(' · ') }));
    });
    if (w.otherUSD >= 0.005) rows.push(h('tr', { class: 'faint' }, h('td', { text: 'Untraced' }), h('td', { class: 'r', text: money(w.otherUSD) }), h('td', null, sourceBar({ other: w.otherUSD }, w.otherUSD, true)), h('td', { text: 'Its schedule, its manager’s own work, or runs from before asks were recorded' })));
    return h('div', { class: 'stack', style: 'gap:10px' },
      rows.length ? h('table', { class: 'sp-split' }, h('tbody', null, rows)) : h('span', { class: 'faint', text: 'Nothing spent in this range.' }),
      h('div', null, h('button', { class: 'btn small', text: 'Open ' + w.name, onclick: function (e) { e.stopPropagation(); go('worker', { workerId: w.id, workerTab: 'settings' }); } })));
  };
  var draw = function () {
    fill(headRow, [th(null, 'Worker'), th('spent', 'Spent' + (rangeLabel ? ', ' + rangeLabel : ''), 'r'), th(null, 'Runs · answers', 'r'), th('share', 'This month, of budget'), th('pace', 'On pace for', 'r'), th(null, 'Where it came from'), th(null, 'Who used it')]);
    var by = SORTS[key()];
    var rows = workers.slice().sort(function (a, b) { return by(b) - by(a) || a.name.localeCompare(b.name); });
    fill(tbody, rows.map(function (w) {
      var hot = w.capUSD > 0 && w.paceUSD != null && w.paceUSD > w.capUSD;
      var pct = w.capUSD > 0 ? Math.min(100, (w.monthUSD / w.capUSD) * 100) : 0;
      var users = spendUsers(w), shownUsers = users.slice(0, 2);
      var detail = h('tr', { class: 'run-detail', hidden: true }, h('td', { colspan: '7' }, detailOf(w)));
      var toggle = function () { detail.hidden = !detail.hidden; row.setAttribute('aria-expanded', detail.hidden ? 'false' : 'true'); };
      var row = h('tr', { class: 'link', tabindex: '0', 'aria-expanded': 'false', onclick: toggle, onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } },
        h('td', null, h('div', { class: 'who' }, avatar(w.id, w.name, 's'), h('div', { style: 'min-width:0' }, h('b', { text: w.name }),
          h('span', { class: 'sub', text: [w.manager ? w.manager + (w.managerOnSlack ? '' : ' (not on Slack)') : null, w.enabled ? null : 'Paused'].filter(Boolean).join(' · ') || ' ' })))),
        h('td', { class: 'r', text: money(w.spentUSD) }),
        h('td', { class: 'r faint', text: w.runs || w.turns ? w.runs + ' · ' + w.turns : '–' }),
        h('td', null, h('div', { class: 'sp-of' }, h('div', { class: 'meter' + (w.capUSD > 0 && w.monthUSD >= w.capUSD ? ' high' : '') }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })), h('span', { class: 'faint', text: money(w.monthUSD) + ' of ' + money(w.capUSD) }))),
        h('td', { class: 'r' + (hot ? ' sp-hot' : ''), title: hot ? 'Over its budget at this rate' : null, text: w.paceUSD != null ? (hot ? '▲ ' : '') + money(w.paceUSD) : '–' }),
        h('td', null, sourceBar(w.bySource, w.spentUSD)),
        h('td', { class: 'sp-users' }, users.length ? [shownUsers.map(function (u) { return u.label + ' ' + money(u.spentUSD); }).join(', '), users.length > 2 ? h('span', { class: 'faint', text: ' +' + (users.length - 2) }) : null] : h('span', { class: 'faint', text: w.spentUSD >= 0.005 ? 'Untraced only' : '–' })));
      return [row, detail];
    }));
  };
  draw();
  return h('div', { class: 'tscroll' }, h('table', { class: 'data' }, h('thead', null, headRow), tbody));
}

/// The chart, with its total and average over it unless the page's tiles
/// already say them (bare).
function spendDaysChart(s, rangeLabel, bare) {
  var days = s.days, n = days.length;
  var names = {};
  s.workers.forEach(function (w) { names[w.id] = w.name; });
  var peak = days.reduce(function (b, d) { return !b || d.totalUSD > b.totalUSD ? d : b; }, null);
  var spentDays = days.filter(function (d) { return d.totalUSD >= 0.005; }).length;
  var summary = h('div', { class: 'row', style: 'gap:14px;flex-wrap:wrap;align-items:baseline' },
    h('span', { class: 'row', style: 'gap:8px;align-items:baseline' },
      h('span', { class: 'big', style: 'font-size:20px;font-family:var(--sans);font-weight:700', text: money(s.totalUSD) }),
      rangeLabel ? h('span', { style: 'font-size:14px;font-weight:600', text: rangeLabel }) : null),
    h('span', { class: 'faint', text: [spendDay(s.from) + ' to ' + spendDay(s.to) + ' (' + plural(n, 'day', 'days') + ')', 'about ' + money(s.totalUSD / n) + ' a day', spentDays ? 'most on ' + spendDay(peak.date) + ', ' + money(peak.totalUSD) : null].filter(Boolean).join(' · ') }));
  if (!spentDays) return [bare ? null : summary, h('p', { class: 'muted', style: 'margin:10px 0 0', text: 'Nothing spent in this range.' })];
  // Where the range's spend came from, in the bars' colours.
  var legend = h('div', { class: 'sd-legend' }, SPEND_SOURCE_ORDER.filter(function (k) { return (s.bySource || {})[k] >= 0.005; }).map(function (k) {
    return h('span', null, h('i', { class: 'sd-key', style: 'background:' + SPEND_SOURCE[k][1] }), SPEND_SOURCE[k][0] + ' ' + money(s.bySource[k]));
  }));
  var top = niceMax(peak.totalUSD);
  var plot = h('div', { class: 'sd-plot' + (n > 60 ? ' dense' : ''), tabindex: '0', role: 'img',
    'aria-label': 'Spend by day, ' + spendDay(s.from) + ' to ' + spendDay(s.to) + ': ' + money(s.totalUSD) + ' in all, the most ' + money(peak.totalUSD) + ' on ' + spendDay(peak.date) + '. Use the arrow keys to read each day, or show the table.' });
  [0, 0.5, 1].forEach(function (f) {
    plot.appendChild(h('div', { class: 'sd-grid', style: 'bottom:' + (f * 100) + '%' }));
    plot.appendChild(h('span', { class: 'sd-ylab', style: 'top:' + ((1 - f) * 100) + '%', text: money(top * f) }));
  });
  var tip = h('div', { class: 'sd-tip', hidden: true });
  var cols = days.map(function (d, i) {
    var pct = d.totalUSD >= 0.005 ? Math.max(1.5, (d.totalUSD / top) * 100) : 0;
    var segs = (d.bySource || []).map(function (x) { return h('i', { style: 'height:' + (d.totalUSD ? (x.costUSD / d.totalUSD) * 100 : 0).toFixed(2) + '%;background:' + SPEND_SOURCE[x.source][1] }); });
    var col = h('div', { class: 'sd-col' }, h('span', { class: 'sd-bar', style: 'height:' + pct.toFixed(2) + '%' }, segs));
    col.onmouseenter = function () { show(i); };
    plot.appendChild(col);
    return col;
  });
  plot.appendChild(tip);
  var at = -1;
  var show = function (i) {
    if (at >= 0) cols[at].classList.remove('on');
    at = i;
    var d = days[i], col = cols[i];
    col.classList.add('on');
    plot.classList.add('hovering');
    var rows = (d.bySource || []).map(function (x) { return h('div', { class: 'sd-tip-row' }, h('span', { class: 'row', style: 'gap:6px' }, h('i', { class: 'sd-key', style: 'background:' + SPEND_SOURCE[x.source][1] }), SPEND_SOURCE[x.source][0]), h('span', { text: money(x.costUSD) })); });
    if (rows.length && d.byWorker.length) rows.push(h('div', { style: 'border-top:1px solid var(--line);margin:4px 0' }));
    d.byWorker.slice(0, 4).forEach(function (w) { rows.push(h('div', { class: 'sd-tip-row' }, h('span', { text: names[w.workerId] || 'A worker no longer here' }), h('span', { text: money(w.costUSD) }))); });
    if (d.byWorker.length > 4) rows.push(h('div', { class: 'faint', text: plural(d.byWorker.length - 4, 'more worker', 'more workers') }));
    fill(tip, [h('div', { class: 'sd-tip-row', style: 'margin-bottom:' + (rows.length ? '4px' : '0') }, h('b', { text: spendDay(d.date, true) }), h('b', { text: money(d.totalUSD) })), rows.length ? rows : h('div', { class: 'faint', text: 'Nothing spent.' })]);
    tip.hidden = false;
    // Placed against the window, not the card: the card clips what spills
    // out of it, and a busy day's tip is taller than the room above the
    // bars. Above the plot when it fits, else below it, always on screen.
    var cr = col.getBoundingClientRect(), pr = plot.getBoundingClientRect();
    var tw = tip.offsetWidth, th = tip.offsetHeight, gap = 8;
    var vw = document.documentElement.clientWidth, vh = window.innerHeight;
    var x = Math.min(Math.max(cr.left + cr.width / 2 - tw / 2, gap), vw - tw - gap);
    var y = pr.top - gap - th;
    if (y < gap) y = Math.max(gap, Math.min(pr.bottom + gap, vh - th - gap));
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(y) + 'px';
    window.addEventListener('scroll', hide, true);
  };
  var hide = function () { window.removeEventListener('scroll', hide, true); if (at >= 0) cols[at].classList.remove('on'); at = -1; tip.hidden = true; plot.classList.remove('hovering'); };
  plot.onmouseleave = hide;
  plot.onblur = hide;
  plot.onkeydown = function (e) {
    var next = e.key === 'ArrowRight' ? Math.min(n - 1, at + 1) : e.key === 'ArrowLeft' ? Math.max(0, at < 0 ? n - 1 : at - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : e.key === 'Escape' ? -1 : null;
    if (next === null) return;
    e.preventDefault();
    if (next < 0) hide(); else show(next);
  };
  // A handful of dates under the bars, the first and last always.
  var step = Math.max(1, Math.ceil(n / 7));
  var xs = h('div', { class: 'sd-x', 'aria-hidden': 'true' });
  days.forEach(function (d, i) {
    var last = i === n - 1;
    if (i % step && !last) return;
    if (!last && n - 1 - i < step / 2 && i) return;
    xs.appendChild(h('span', { class: i === 0 ? 'first' : last ? 'last' : '', style: 'left:' + (i === 0 ? 0 : last ? 100 : ((i + 0.5) / n) * 100) + '%', text: spendDay(d.date) }));
  });
  var table = h('details', null, h('summary', { class: 'faint', style: 'cursor:pointer;font-size:13px', text: 'Show as a table' }),
    h('table', { class: 'sd-table' }, h('thead', null, h('tr', null, h('th', { text: 'Day' }), h('th', { class: 'num', text: 'Spend' }), h('th', { text: 'From' }), h('th', { text: 'Most of it' }))),
      h('tbody', null, days.slice().reverse().map(function (d) {
        var w = d.byWorker[0];
        return h('tr', null, h('td', { text: spendDay(d.date, true) }), h('td', { class: 'num', text: money(d.totalUSD) }),
          h('td', { class: 'faint', text: (d.bySource || []).map(function (x) { return SPEND_SOURCE[x.source][0] + ' ' + money(x.costUSD); }).join(' · ') }),
          h('td', { class: 'faint', text: w ? (names[w.workerId] || 'A worker no longer here') + ' ' + money(w.costUSD) : '' }));
      }))));
  return [bare ? null : summary, legend, h('div', { class: 'sd-wrap' }, plot, xs), table];
}

/// Spend this month: how much, whether it fits, where it's heading, and for
/// each worker who used it. Costs land on the worker that ran the work.
/// Spend over a range: the filters at the top, then how much and how it
/// compares, the month against the budget, the days, what it went on
/// (model, process, person, source), the costliest runs, and each worker.
/// Everything below the filters follows them.
function viewSpend(days) {
  var all = !!state.spendAll;
  var picked = spendRangeOf(days);
  var rg = spendRange(picked);
  var rangeLabel = spendRangeLabel(picked);
  var q = '?from=' + rg.from + '&to=' + rg.to + '&tz=' + new Date(rg.to + 'T12:00:00').getTimezoneOffset() + (all ? '&all=1' : '') + (state.spendWorker ? '&worker=' + encodeURIComponent(state.spendWorker) : '');
  return Promise.all([api('GET', '/api/spend' + (all ? '?all=1' : '')), api('GET', '/api/spend/days' + q)]).then(function (got) {
    var s = got[0], d = got[1];
    var isOrg = s.scope === 'all';
    // The header the other reports have: which report, its range, then
    // whose workers and which one.
    var actions = function (workers) {
      return h('div', { class: 'page-actions' }, reportSwitch(), reportRange(days),
        s.canSeeAll ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Whose workers' }, [[false, 'My workers'], [true, 'Everyone’s']].map(function (o) {
          return h('button', { 'aria-pressed': isOrg === o[0] ? 'true' : 'false', text: o[1], onclick: function (e) { state.spendAll = o[0]; state.spendWorker = ''; pressSeg(e.currentTarget); reportsRedraw(); } });
        })) : null,
        workers ? spendWorkerPick(isOrg, workers) : null);
    };
    var sub = 'Where your workers’ money went, what it went on, and where the month is heading.';
    var top = function (workers) { return head('Reports', sub, actions(workers), 'Workspace'); };
    if (s.ok === false) return [top(null), msg(s)];
    // A worker picked under the other scope, or no longer here.
    if (d.ok === false && state.spendWorker) { state.spendWorker = ''; return viewSpend(days); }
    if (d.ok === false) return [top(s.workers), msg(d)];
    var b = d.breakdown, n = d.days.length;
    var one = state.spendWorker ? s.workers.filter(function (w) { return w.id === state.spendWorker; })[0] : null;

    // The tiles: the range, the month, a day, a run.
    var change = d.previous.totalUSD >= 0.005 ? (d.totalUSD - d.previous.totalUSD) / d.previous.totalUSD : null;
    var before = 'the ' + plural(n, 'day', 'days') + ' before';
    var vsText = change != null
      ? (Math.abs(change) < 0.005 ? 'Same as ' + before : (change > 0 ? '▲ ' : '▼ ') + Math.round(Math.abs(change) * 100) + '% on ' + before + ' (' + money(d.previous.totalUSD) + ')')
      : (d.totalUSD >= 0.005 ? 'Nothing spent ' + before : '');
    var month = one ? { spent: one.spentUSD, budget: one.capUSD, pace: one.paceUSD } : { spent: s.spentUSD, budget: s.budgetUSD, pace: s.paceUSD };
    var monthHot = month.budget > 0 && month.pace != null && month.pace > month.budget;
    var peak = d.days.reduce(function (x, y) { return !x || y.totalUSD > x.totalUSD ? y : x; }, null);
    var uses = b.runs + b.turns;
    var kpis = h('div', { class: 'kpis' },
      h('div', { class: 'kpi' }, kpiIcon('bars'), h('span', { class: 'k', text: 'Spent' + (rangeLabel ? ', ' + rangeLabel : '') }), h('span', { class: 'v', text: money(d.totalUSD) }),
        h('span', { class: 'n', text: vsText || spendDay(d.from) + ' to ' + spendDay(d.to) })),
      h('div', { class: 'kpi' }, kpiIcon('up', monthHot ? 'need' : null), h('span', { class: 'k', text: 'This month' + (one ? ', ' + one.name : '') }),
        h('span', { class: 'v' + (monthHot ? ' need' : ''), text: money(month.spent) + (month.budget ? ' of ' + money(month.budget) : '') }),
        h('span', { class: 'n', text: [month.pace != null ? (monthHot ? 'Over budget at this rate: ' : 'On pace for ') + money(month.pace) : 'Pace shows after two days', !one ? 'worker budgets ' + money(s.capsUSD) : null].filter(Boolean).join(' · ') })),
      h('div', { class: 'kpi' }, kpiIcon('clock'), h('span', { class: 'k', text: 'A day, on average' }), h('span', { class: 'v', text: money(d.totalUSD / Math.max(1, n)) }),
        h('span', { class: 'n', text: peak && peak.totalUSD >= 0.005 ? 'Most on ' + spendDay(peak.date) + ', ' + money(peak.totalUSD) : 'Nothing spent yet' })),
      h('div', { class: 'kpi' }, kpiIcon('bolt'), h('span', { class: 'k', text: 'Runs and answers' }), h('span', { class: 'v', text: String(uses) }),
        h('span', { class: 'n', text: [b.runs ? money(b.runsUSD / b.runs) + ' a run' : null, b.turns ? money(b.turnsUSD / b.turns) + ' an answer or plan' : null].filter(Boolean).join(' · ') || 'None in this range' })));
    var over = !one && s.budgetUSD && s.capsUSD > s.budgetUSD;
    var overNote = over ? h('p', { class: 'msg need', style: 'margin:0', text: 'Worker budgets add up to ' + money(s.capsUSD - s.budgetUSD) + ' more than ' + (isOrg ? 'the org budget' : 'your allowance') + '. Lower one on its Settings tab if that isn’t what you want.' }) : null;

    // What it went on.
    var models = b.byModel.map(function (m) { return { label: m.label, costUSD: m.costUSD }; });
    var onlyUnrecorded = b.byModel.length && b.byModel.every(function (m) { return !m.key; });
    var processes = b.byFlow.map(function (f) { return { label: f.key || 'A process no longer here', costUSD: f.costUSD, sub: plural(f.count, 'run', 'runs') }; });
    if (b.turnsUSD >= 0.005) processes.push({ label: 'Answers and planning', costUSD: b.turnsUSD, sub: plural(b.turns, 'turn', 'turns') });
    processes.sort(function (x, y) { return y.costUSD - x.costUSD; });
    var people = b.byPerson.map(function (p) { return { label: p.key || 'No one asked: schedules and own work', costUSD: p.costUSD, sub: plural(p.count, 'run or answer', 'runs and answers') }; });
    var sources = SPEND_SOURCE_ORDER.filter(function (k) { return (d.bySource || {})[k] >= 0.005; }).map(function (k) { return { label: SPEND_SOURCE[k][0], costUSD: d.bySource[k], color: SPEND_SOURCE[k][1] }; })
      .sort(function (x, y) { return y.costUSD - x.costUSD; });
    var nothing = 'Nothing spent in this range.';
    var split = h('div', { class: 'sp-grid' },
      card('spmodel', 'By model', null, h('div', { class: 'stack', style: 'gap:10px' }, spendRanked(models, d.totalUSD, nothing),
        onlyUnrecorded ? h('p', { class: 'faint', style: 'margin:0;font-size:12.5px', text: 'Models are recorded from this version on, so older spend has none.' }) : null)),
      card('spflow', 'By process', null, spendRanked(processes, d.totalUSD, nothing)),
      card('spperson', 'Who asked', null, spendRanked(people, d.totalUSD, nothing)),
      card('spsource', 'Where it came from', null, spendRanked(sources, d.totalUSD, nothing)));

    // The costliest runs.
    var names = {};
    d.workers.forEach(function (w) { names[w.id] = w.name; });
    var topRuns = b.topRuns.length ? h('div', { class: 'tscroll' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, h('th', { text: 'Process' }), h('th', { text: 'Worker' }), h('th', { text: 'Asked by' }), h('th', { text: 'Last spent' }), h('th', { class: 'r', text: 'Cost' }), h('th', { class: 'r', text: 'Share' }))),
      h('tbody', null, b.topRuns.map(function (r) {
        return h('tr', { class: 'link', tabindex: '0', onclick: function () { openRun(r.id); }, onkeydown: function (e) { if (e.key === 'Enter') openRun(r.id); } },
          h('td', null, h('b', { text: r.name || 'A process no longer here' })),
          h('td', null, h('div', { class: 'who' }, avatar(r.workerId, names[r.workerId] || '?', 's'), h('span', { text: names[r.workerId] || 'A worker no longer here' }))),
          h('td', { class: 'faint', text: (r.by || (r.source === 'other' ? 'No one' : 'Someone')) + (r.source !== 'other' ? ' · ' + SPEND_SOURCE[r.source][0] : '') }),
          h('td', { class: 'faint', text: new Date(r.lastAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) }),
          h('td', { class: 'r', text: money(r.costUSD) }),
          h('td', { class: 'r faint', text: shareText(r.costUSD, d.totalUSD) }));
      })))) : h('p', { class: 'muted', style: 'padding:12px 18px;margin:0', text: 'No runs in this range.' });

    // Each worker: the range joined with its month and budget.
    var byId = {};
    b.byWorker.forEach(function (x) { byId[x.workerId] = x; });
    var rows = s.workers.filter(function (w) { return !one || w.id === one.id; }).map(function (w) {
      var x = byId[w.id] || { spentUSD: 0, runs: 0, turns: 0, bySource: {}, users: [], otherUSD: 0 };
      return { id: w.id, name: w.name, manager: w.manager, managerOnSlack: w.managerOnSlack, enabled: w.enabled, capUSD: w.capUSD, paceUSD: w.paceUSD, monthUSD: w.spentUSD,
        spentUSD: x.spentUSD, runs: x.runs, turns: x.turns, bySource: x.bySource, users: x.users, otherUSD: x.otherUSD };
    });
    var limit = s.limitUSD === null ? 'No limit on people using a worker that isn’t theirs.' : 'Someone using a worker that isn’t theirs is warned at ' + s.alertAtPercent + '% of ' + money(s.limitUSD) + ' a month, per worker, and stopped at the limit, unless People gives them a limit of their own.';
    return [top(d.workers), kpis, overNote,
      card('spenddays', 'Spend by day', null, h('div', { class: 'stack', style: 'gap:14px' }, spendDaysChart(d, rangeLabel, true))),
      split,
      card('sptop', 'Costliest runs', null, topRuns, true),
      card('spendlist', 'By worker · ' + rows.length, null, rows.length ? spendWorkerTable(rows, rangeLabel) : h('p', { class: 'muted', style: 'padding:12px 18px', text: 'You don’t manage any workers yet.' }), true),
      h('p', { class: 'faint', text: limit + ' Spend is the model cost of runs and of answers and planning, charged to the worker that did them. Untraced is spend no one asked for: a worker’s schedule, its manager’s own work, or runs from before asks were recorded.' })];
  });
}

function hourSpan(hr) { return pad2(hr) + ':00–' + pad2((hr + 1) % 24) + ':00'; }
function clockOf(ms) { var d = new Date(ms); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function shiftDay(s, n) { var p = s.split('-'); return ymd(new Date(+p[0], +p[1] - 1, +p[2] + n)); }
function weekdayOf(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, { weekday: 'long' }); }

/// One of the viewer's days, hour by hour (/api/spend/day): what it cost
/// against a usual one, the busiest and costliest hours, a chart of spend
/// by source with agent time over it, what happened in order, the dearest
/// runs and each worker. Picking an hour narrows the strip and the list to
/// it without asking the server again.
function viewDay() {
  var today = ymd(new Date());
  var date = state.dayDate && state.dayDate < today ? state.dayDate : today;
  var all = !!state.spendAll;
  var tz = new Date(date + 'T12:00:00').getTimezoneOffset();
  var q = '?date=' + date + '&tz=' + tz + (all ? '&all=1' : '') + (state.spendWorker ? '&worker=' + encodeURIComponent(state.spendWorker) : '');
  return Promise.all([api('GET', '/api/spend' + (all ? '?all=1' : '')), api('GET', '/api/spend/day' + q)]).then(function (got) {
    var s = got[0], d = got[1];
    var isOrg = s.scope === 'all';
    var isToday = date === today;
    var pick = function (v) { state.dayDate = v; state.dayHour = null; reportsRedraw(); };
    var dateIn = h('input', { type: 'date', value: date, max: today, 'aria-label': 'Day', class: 'dv-date' });
    dateIn.onchange = function () { if (dateIn.value && dateIn.value <= today) pick(dateIn.value); };
    var next = h('button', { class: 'btn small', 'aria-label': 'Next day', text: '→', onclick: function () { pick(shiftDay(date, 1)); } });
    next.disabled = isToday;
    var actions = function (workers) {
      return h('div', { class: 'page-actions' }, reportSwitch(),
        h('div', { class: 'dv-nav' },
          h('button', { class: 'btn small', 'aria-label': 'Previous day', text: '←', onclick: function () { pick(shiftDay(date, -1)); } }),
          dateIn, next,
          isToday ? null : h('button', { class: 'btn small', text: 'Today', onclick: function () { pick(today); } })),
        s.canSeeAll ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Whose workers' }, [[false, 'My workers'], [true, 'Everyone’s']].map(function (o) {
          return h('button', { 'aria-pressed': isOrg === o[0] ? 'true' : 'false', text: o[1], onclick: function (e) { state.spendAll = o[0]; state.spendWorker = ''; pressSeg(e.currentTarget); reportsRedraw(); } });
        })) : null,
        workers ? spendWorkerPick(isOrg, workers) : null);
    };
    var sub = 'One day, hour by hour: what ran, who asked, and where the money went.';
    var top = function (workers) { return head('Reports', sub, actions(workers), 'Workspace'); };
    if (s.ok === false) return [top(null), msg(s)];
    if (d.ok === false && state.spendWorker) { state.spendWorker = ''; return viewDay(); }
    if (d.ok === false) return [top(s.workers), msg(d)];

    var names = {};
    d.workers.forEach(function (w) { names[w.id] = w.name; });
    var nameOf = function (id) { return names[id] || 'A worker no longer here'; };
    var hours = d.hours, n = hours.length;
    var nowHour = isToday ? new Date().getHours() : n;
    var dayWord = isToday ? 'today' : 'on ' + spendDay(date);
    var going = function (x) { return x.runsStarted + x.runsEnded + x.turns + x.asks; };

    // The tiles: the day against a usual one, then its two peaks, then what ran.
    var usual = d.usual ? d.usual.totalUSD : null;
    var vs = usual != null && d.totalUSD < 0.005 ? 'Nothing spent; a usual ' + weekdayOf(date) + ' is ' + money(usual)
      : usual != null
      ? (Math.abs(d.totalUSD - usual) / usual < 0.005 ? 'Same as' : ((d.totalUSD > usual ? '▲ ' : '▼ ') + Math.round(Math.abs(d.totalUSD - usual) / usual * 100) + '% on')) + ' a usual ' + weekdayOf(date) + ' (' + money(usual) + ')'
      : (d.previous.totalUSD >= 0.005 ? money(d.previous.totalUSD) + ' the day before' : 'Nothing to compare it with yet');
    var bz = d.busiest != null ? hours[d.busiest] : null;
    var cz = d.costliest != null ? hours[d.costliest] : null;
    var czTop = cz && cz.byWorker[0];
    var c = d.counts;
    var kpis = h('div', { class: 'kpis' },
      h('div', { class: 'kpi' }, kpiIcon('bars'), h('span', { class: 'k', text: 'Spent ' + (isToday ? 'today' : 'that day') }), h('span', { class: 'v', text: money(d.totalUSD) }), h('span', { class: 'n', text: vs })),
      h('div', { class: 'kpi' }, kpiIcon('clock'), h('span', { class: 'k', text: 'Busiest hour' }), h('span', { class: 'v', text: bz ? hourSpan(bz.hour) : '—' }),
        h('span', { class: 'n', text: bz ? [bz.activeMs ? workedTime(bz.activeMs) + ' of agent time' : null, plural(going(bz), 'thing happened', 'things happened')].filter(Boolean).join(' · ') : 'Nothing has happened ' + dayWord })),
      h('div', { class: 'kpi' }, kpiIcon('up'), h('span', { class: 'k', text: 'Costliest hour' }), h('span', { class: 'v', text: cz ? hourSpan(cz.hour) : '—' }),
        h('span', { class: 'n', text: cz ? money(cz.costUSD) + (czTop && d.workers.length > 1 ? ' · ' + shareText(czTop.costUSD, cz.costUSD) + ' of it ' + nameOf(czTop.workerId) : '') : 'Nothing spent ' + dayWord })),
      h('div', { class: 'kpi' }, kpiIcon('bolt'), h('span', { class: 'k', text: 'Runs, answers and asks' }), h('span', { class: 'v', text: String(c.runs + c.turns + c.asks) }),
        h('span', { class: 'n', text: [plural(c.runs, 'run', 'runs'), plural(c.turns, 'answer', 'answers'), plural(c.asks, 'ask', 'asks'), c.pullRequests ? plural(c.pullRequests, 'PR', 'PRs') : null, c.failed ? c.failed + ' failed' : null].filter(Boolean).join(' · ') })));

    // The chart: a button an hour, its bar split by source, a tick for agent time.
    var sel = state.dayHour != null && state.dayHour < n ? state.dayHour : null;
    var peakUSD = niceMax(Math.max.apply(null, hours.map(function (x) { return x.costUSD; }).concat([0])));
    // Agent time has its own scale, on the right, in round minutes.
    var maxMin = Math.max.apply(null, hours.map(function (x) { return x.activeMs / 60000; }).concat([0]));
    var peakMs = ([5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 960, 1440].filter(function (m) { return m >= maxMin; })[0] || Math.ceil(maxMin / 60) * 60) * 60000;
    var plot = h('div', { class: 'dv-plot', role: 'group', 'aria-label': 'Spend and agent time by hour. Pick an hour to see just that hour.' });
    [0, 0.5, 1].forEach(function (f) {
      plot.appendChild(h('div', { class: 'sd-grid', style: 'bottom:' + (f * 100) + '%' }));
      plot.appendChild(h('span', { class: 'sd-ylab', style: 'top:' + ((1 - f) * 100) + '%', text: money(peakUSD * f) }));
      plot.appendChild(h('span', { class: 'sd-ylab dv-ylab-r', style: 'top:' + ((1 - f) * 100) + '%', text: f ? workedTime(peakMs * f) : '0m' }));
    });
    var cols = hours.map(function (x) {
      var pct = x.costUSD >= 0.005 ? Math.max(1.5, (x.costUSD / peakUSD) * 100) : 0;
      var later = x.hour > nowHour;
      var tag = x.hour === d.busiest && x.hour === d.costliest ? 'Busiest, costliest' : x.hour === d.busiest ? 'Busiest' : x.hour === d.costliest ? 'Costliest' : null;
      var col = h('button', { class: 'dv-col' + (later ? ' later' : ''), 'aria-pressed': 'false',
        'aria-label': hourSpan(x.hour) + ': ' + money(x.costUSD) + ', ' + workedTime(x.activeMs) + ' of agent time' + (tag ? ', ' + tag.toLowerCase() : ''),
        onclick: function () { if (!later) { sel = state.dayHour = sel === x.hour ? null : x.hour; drawSel(); } } },
        h('span', { class: 'dv-bar', style: 'height:' + pct.toFixed(2) + '%' }, x.bySource.map(function (y) {
          return h('i', { style: 'height:' + (x.costUSD ? (y.costUSD / x.costUSD) * 100 : 0).toFixed(2) + '%;background:' + SPEND_SOURCE[y.source][1] });
        })),
        x.activeMs ? h('i', { class: 'dv-act', 'aria-hidden': 'true', style: 'bottom:' + Math.min(99, (x.activeMs / peakMs) * 100).toFixed(2) + '%' }) : null,
        tag ? h('span', { class: 'dv-tag', 'aria-hidden': 'true', style: 'bottom:calc(' + Math.max(pct, x.activeMs ? (x.activeMs / peakMs) * 100 : 0).toFixed(2) + '% + 6px)', text: tag }) : null);
      col.disabled = later;
      plot.appendChild(col);
      return col;
    });
    var xs = h('div', { class: 'dv-x', 'aria-hidden': 'true' }, hours.map(function (x) { return h('span', { text: x.hour % 3 ? '' : pad2(x.hour) }); }));
    var srcKeys = SPEND_SOURCE_ORDER.filter(function (k) { return hours.some(function (x) { return x.bySource.some(function (y) { return y.source === k; }); }); });
    var legend = h('div', { class: 'sd-legend' }, srcKeys.map(function (k) { return h('span', null, h('i', { class: 'sd-key', style: 'background:' + SPEND_SOURCE[k][1] }), SPEND_SOURCE[k][0]); }),
      h('span', null, h('i', { class: 'dv-key-line' }), 'Agent time (right scale)'));
    var table = h('details', null, h('summary', { class: 'faint', style: 'cursor:pointer;font-size:13px;margin-top:12px', text: 'Show as a table' }),
      h('table', { class: 'sd-table' }, h('thead', null, h('tr', null, h('th', { text: 'Hour' }), h('th', { class: 'num', text: 'Spend' }), h('th', { class: 'num', text: 'Agent time' }), h('th', { class: 'num', text: 'Runs started' }), h('th', { class: 'num', text: 'Runs ended' }), h('th', { class: 'num', text: 'Answers' }), h('th', { class: 'num', text: 'Asks' }))),
        h('tbody', null, hours.filter(function (x) { return x.hour <= nowHour; }).map(function (x) {
          return h('tr', null, h('td', { text: hourSpan(x.hour) }), h('td', { class: 'num', text: money(x.costUSD) }), h('td', { class: 'num', text: x.activeMs ? workedTime(x.activeMs) : '–' }),
            h('td', { class: 'num', text: String(x.runsStarted) }), h('td', { class: 'num', text: String(x.runsEnded) }), h('td', { class: 'num', text: String(x.turns) }), h('td', { class: 'num', text: String(x.asks) }));
        }))));
    var strip = h('div', { class: 'dv-sel', 'aria-live': 'polite' });

    // What happened, by hour: all day or the picked hour, filtered by
    // kind. Each hour shows its first rows; "Show more" shows the rest,
    // fetching the hour whole when the server sent only its first rows.
    var evList = h('div', { class: 'dv-groups' });
    var evCount = h('span', { class: 'faint' });
    var hourOfAt = function (at) { return Math.min(n - 1, Math.floor((at - d.fromMs) / 3600000)); };
    var byHour = {}, whole = {}, showN = {}, openHours = {};
    d.events.forEach(function (e) { var k = hourOfAt(e.at); (byHour[k] = byHour[k] || []).push(e); });
    var dayRows = hours.reduce(function (t, x) { return t + x.events.total; }, 0);
    // A busy day opens on its hours' headings; a light one shows everything.
    var crowded = dayRows > 60;
    var FIRST = 20;
    var filter = function () { return state.dayFilter || 'all'; };
    var groupOf = function (e) { return e.kind === 'asked' ? 'asks' : e.kind === 'turns' ? 'answers' : 'runs'; };
    var matches = function (e) { var f = filter(); return f === 'all' || (f === 'failed' ? e.kind === 'failed' || !!e.failed : groupOf(e) === f); };
    var countIn = function (x) { return x.events[filter() === 'all' ? 'total' : filter()]; };
    var span = function (a, b) { var m = Math.round((b - a) / 60000); return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + pad2(m % 60) + 'm'; };
    var evRow = function (e) {
      var who = nameOf(e.workerId), src = SPEND_SOURCE[e.source][0];
      var how = [e.by ? 'asked by ' + e.by : null, e.source !== 'other' ? src : null].filter(Boolean).join(' · ');
      var when = e.startedAt != null ? (e.startedAt < d.fromMs ? 'from the day before' : clockOf(e.startedAt) + '–' + clockOf(e.at)) + ', ' + span(e.startedAt, e.at) : null;
      var title, meta, bad = false;
      if (e.kind === 'started') { title = who + ' started ' + e.title; meta = ['Still going at midnight', how].filter(Boolean).join(' · '); }
      else if (e.kind === 'finished') { title = who + ' finished ' + e.title; meta = [when, e.pullRequests ? 'opened ' + plural(e.pullRequests, 'pull request', 'pull requests') : null, how || 'its schedule or own work'].filter(Boolean).join(' · '); }
      else if (e.kind === 'failed') { title = who + ' stopped: ' + e.title; meta = ['Didn’t finish', when, how].filter(Boolean).join(' · '); bad = true; }
      else if (e.kind === 'asked') { title = e.by + ' asked ' + who; meta = '“' + e.title + '”' + (e.via ? ' · ' + src : '') + (e.failed ? ' · couldn’t answer' : ''); bad = !!e.failed; }
      else { title = who + ' answered or planned ' + plural(e.count, 'time', 'times'); meta = 'Answers and planning, outside a run'; }
      var t = e.runId ? h('button', { class: 'linkish t' + (bad ? ' bad' : ''), text: title, onclick: function () { openRun(e.runId); } }) : h('div', { class: 't' + (bad ? ' bad' : ''), text: title });
      return h('li', null, h('time', { text: clockOf(e.at) }), h('i', { class: 'dv-dot', 'aria-hidden': 'true', style: 'background:' + SPEND_SOURCE[e.source][1] }),
        h('div', { style: 'min-width:0' }, t, h('div', { class: 'm', text: meta })),
        h('span', { class: 'c', text: e.costUSD >= 0.005 ? money(e.costUSD) : '' }));
    };
    var quietText = !d.quiet ? null : d.quiet.from === 0 && d.quiet.to >= n ? 'quiet all day'
      : 'quiet from ' + pad2(d.quiet.from) + ':00 to ' + (d.quiet.to >= n ? 'midnight' : pad2(d.quiet.to) + ':00');
    var drawSel = function () {
      plot.classList.toggle('picked', sel != null);
      cols.forEach(function (col, i) { col.setAttribute('aria-pressed', sel === i ? 'true' : 'false'); });
      if (sel == null) {
        var active = hours.reduce(function (t, x) { return t + x.activeMs; }, 0);
        fill(strip, [h('b', { text: isToday ? 'Today so far' : 'Whole day' }),
          h('span', { class: 'muted', text: [money(d.totalUSD), active ? workedTime(active) + ' of agent time' : null, quietText, 'pick an hour to see just that hour'].filter(Boolean).join(' · ') })]);
      } else {
        var x = hours[sel];
        fill(strip, [h('b', { text: hourSpan(sel) }),
          h('span', { class: 'muted', text: [money(x.costUSD) + spendSourcesText(Object.fromEntries(x.bySource.map(function (y) { return [y.source, y.costUSD]; })), x.costUSD),
            x.activeMs ? workedTime(x.activeMs) + ' of agent time' : null,
            x.byWorker.slice(0, 3).map(function (w) { return nameOf(w.workerId) + ' ' + money(w.costUSD); }).join(', ') || null].filter(Boolean).join(' · ') }),
          h('button', { class: 'btn small', text: isToday ? 'Today so far' : 'Whole day', onclick: function () { sel = state.dayHour = null; drawSel(); } })]);
      }
      drawList();
    };
    var more = function (x, button) {
      showN[x.hour] = Infinity;
      if (whole[x.hour] || (byHour[x.hour] || []).length >= x.events.total) { drawList(); return; }
      var restore = busy(button, 'Loading…');
      api('GET', '/api/spend/day' + q + '&hour=' + x.hour).then(function (r) {
        restore();
        if (r.ok === false) { fill(button.parentNode, [msg(r)]); return; }
        byHour[x.hour] = r.events.filter(function (e) { return hourOfAt(e.at) === x.hour; });
        whole[x.hour] = true;
        drawList();
      }, function (e) { restore(); fill(button.parentNode, [msg({ ok: false, error: String((e && e.message) || e) })]); });
    };
    var hourGroup = function (x) {
      var c = countIn(x);
      var open = sel != null || (x.hour in openHours ? openHours[x.hour] : !crowded);
      var headBtn = h('button', { class: 'dv-hhead', 'aria-expanded': open ? 'true' : 'false', onclick: function () { openHours[x.hour] = !open; drawList(); } },
        h('span', { class: 'dv-chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }),
        h('b', { text: hourSpan(x.hour) }),
        h('span', { class: 'faint', text: [plural(c, 'thing', 'things'), x.costUSD >= 0.005 ? money(x.costUSD) : null, x.hour === d.busiest ? 'busiest' : null, x.hour === d.costliest ? 'costliest' : null].filter(Boolean).join(' · ') }));
      if (sel != null) headBtn.disabled = true;
      if (!open) return h('section', { class: 'dv-hour' }, headBtn);
      var rows = (byHour[x.hour] || []).filter(matches);
      var shown = rows.slice(0, showN[x.hour] || FIRST);
      var left = c - shown.length;
      var moreBtn = left > 0 ? h('button', { class: 'btn small', text: 'Show ' + left + ' more', onclick: function () { more(x, moreBtn); } }) : null;
      return h('section', { class: 'dv-hour' }, headBtn, h('ol', { class: 'dv-ev' }, shown.map(evRow)), moreBtn ? h('div', { class: 'dv-more' }, moreBtn) : null);
    };
    var drawList = function () {
      var hrs = (sel == null ? hours : [hours[sel]]).filter(function (x) { return countIn(x) > 0; });
      var total = hrs.reduce(function (t, x) { return t + countIn(x); }, 0);
      evCount.textContent = plural(total, 'thing', 'things') + (sel == null ? '' : ' in this hour') + (sel == null && crowded ? ' · open an hour to see it' : '');
      fill(evList, hrs.length ? hrs.map(hourGroup) : [h('p', { class: 'muted', style: 'padding:14px 18px;margin:0', text: filter() !== 'all' ? 'Nothing of that kind ' + (sel == null ? dayWord : 'in this hour') + '.' : sel == null ? 'Nothing happened ' + dayWord + '.' : 'A quiet hour: nothing started, finished or was asked.' })]);
    };
    var chips = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, [['all', 'All'], ['runs', 'Runs'], ['asks', 'Asks'], ['answers', 'Answers'], ['failed', 'Failed']].map(function (o) {
      return h('button', { 'aria-pressed': filter() === o[0] ? 'true' : 'false', text: o[1], onclick: function (e) { state.dayFilter = o[0]; pressSeg(e.currentTarget); drawList(); } });
    }));
    drawSel();

    var chart = h('section', { class: 'sec', 'aria-labelledby': 'dvhours' },
      h('div', { class: 'sec-head' }, h('h2', { id: 'dvhours', class: 'label', text: 'By hour' }), legend),
      h('div', { class: 'sec-body' }, h('div', { class: 'dv-scroll' }, h('div', { class: 'sd-wrap dv-wrap' }, plot, xs)), strip, table));

    var runs = d.topRuns.length ? h('ol', { class: 'dv-list' }, d.topRuns.map(function (r) {
      return h('li', null, h('div', { style: 'min-width:0' }, h('button', { class: 'linkish', style: 'font-weight:600', text: r.name || 'A process no longer here', onclick: function () { openRun(r.id); } }),
        h('div', { class: 'faint', style: 'font-size:12.5px', text: [nameOf(r.workerId), clockOf(r.at), r.by || null].filter(Boolean).join(' · ') })), h('span', { text: money(r.costUSD) }));
    })) : h('p', { class: 'muted', style: 'padding:12px 18px;margin:0', text: 'No runs spent anything ' + dayWord + '.' });
    // Each worker, the top eight until asked for the rest.
    var topW = d.byWorker.length ? Math.max(d.byWorker[0].costUSD, 0.0001) : 1;
    var TOP_W = 8;
    var wkRow = function (w) {
      return h('li', { class: 'dv-wk' },
        h('div', { class: 'row', style: 'justify-content:space-between;gap:8px' }, h('div', { class: 'who' }, avatar(w.workerId, nameOf(w.workerId), 's'), h('b', { text: nameOf(w.workerId) })),
          h('span', null, money(w.costUSD), h('span', { class: 'faint', text: ' · ' + (w.activeMs ? workedTime(w.activeMs) : plural(w.runs + w.turns, 'thing', 'things')) }))),
        h('div', { class: 'meter' }, h('span', { style: 'width:' + Math.min(100, (w.costUSD / topW) * 100).toFixed(0) + '%' })));
    };
    var wkList = h('ul', { class: 'dv-list' });
    var drawWk = function (everyone) {
      var rest = d.byWorker.length - TOP_W;
      fill(wkList, (everyone ? d.byWorker : d.byWorker.slice(0, TOP_W)).map(wkRow).concat(rest > 0 ? [h('li', null,
        h('button', { class: 'btn small', text: everyone ? 'Show the top ' + TOP_W : 'Show all ' + d.byWorker.length, onclick: function () { drawWk(!everyone); } }))] : []));
    };
    drawWk(false);
    var people = d.byWorker.length ? wkList : h('p', { class: 'muted', style: 'padding:12px 18px;margin:0', text: 'No worker did anything ' + dayWord + '.' });

    return [top(d.workers), kpis, chart,
      h('div', { class: 'dv-cols' },
        h('section', { class: 'sec dv-main', 'aria-labelledby': 'dvwhat' }, h('div', { class: 'sec-head dv-whathead' }, h('div', { class: 'row', style: 'gap:10px;align-items:baseline;flex-wrap:wrap' }, h('h2', { id: 'dvwhat', class: 'label', text: 'What happened' }), evCount), chips), h('div', { class: 'sec-body flush' }, evList)),
        h('div', { class: 'dv-side' }, card('dvruns', 'Costliest runs ' + (isToday ? 'today' : 'that day'), null, runs, true), card('dvwho', 'By worker', null, people, true))),
      h('p', { class: 'faint', text: 'Spend is each run’s model cost in the hour it was spent, charged to the worker that did it. Agent time adds up every worker’s, so an hour can hold more than an hour of it.' +
        (d.estimatedUSD >= 0.005 ? ' ' + money(d.estimatedUSD) + ' of this day’s spend is from before hours were recorded, so it’s spread over the time each run was working.' : '') })];
  });
}

function viewReports() {
  var host = reportsHost = h('div', { class: 'rp-page' });
  return reportPage().then(function (nodes) { fill(host, nodes); return [host]; });
}

/// Hours saved, said the way a person would: "≈76h", or minutes under one.
function savedShort(min) { return min >= 60 ? '≈' + Math.round(min / 60) + 'h' : '≈' + Math.max(1, Math.round(min)) + 'm'; }
/// What that much of a person's time is, in days or weeks of eight-hour days.
function savedPlain(min) {
  var hrs = min / 60;
  if (hrs < 8) return 'About ' + plural(Math.max(1, Math.round(hrs)), 'hour', 'hours') + ' of a person’s time';
  if (hrs < 40) return 'About ' + plural(Math.round(hrs / 8), 'working day', 'working days') + ' of a person’s time';
  return 'About ' + plural(Math.round(hrs / 40), 'working week', 'working weeks') + ' of a person’s time';
}

/// The report the tab and range pick, as the page's nodes.
function reportPage() {
  var days = state.reportDays == null ? 30 : state.reportDays;
  if (state.reportView === 'spend') return viewSpend(days);
  // One day, picked on the page: the range doesn't apply.
  if (state.reportView === 'day') return viewDay();
  // Slack counts whole days back from today: this month is the date's worth.
  if (state.reportView === 'slack') return viewSlackReport(days === 'month' ? new Date().getDate() : days, days);
  // Built at once, its rows filled as they load; handed back like the rest.
  if (state.reportView === 'watching') return Promise.resolve(viewWatching());
  return api('GET', '/api/report?days=' + days).then(function (r) {
    var seg = h('div', { class: 'page-actions' }, reportSwitch(), reportRange(days));
    var sub = 'What your workers delivered, what it cost, and where the time went.';
    if (r.ok === false) return [head('Reports', sub, seg, 'Workspace'), emptyState('No report yet.', r.error)];
    var rep = r.report || r;
    var t = rep.totals;
    var prior = r.prior || null;
    var multiplier = r.savedMultiplier || 1.5;
    if (!rep.byWorker.length) return [head('Reports', sub, seg, 'Workspace'), emptyState('Nobody to report on yet.', 'Hire a worker and this fills in after its first shift.', hireButton())];
    if (!t.shifts && !t.runs) return [head('Reports', sub, seg, 'Workspace'), emptyState('Nothing in this window.', 'No shifts ran. Try a longer range.')];

    var SORT = {
      cost: function (x) { return x.costUSD; },
      perJob: function (x) { var p = perJob(x); return p == null ? -1 : p; },
      done: function (x) { return x.itemsDone; },
      prs: function (x) { return x.pullRequests || 0; },
      perPr: function (x) { var p = perPr(x); return p == null ? -1 : p; },
      success: function (x) { var s = successRate(x); return s == null ? -1 : s; },
      shifts: function (x) { return x.shifts; },
      time: function (x) { return x.workedMs; },
      tokens: function (x) { return x.inputTokens + x.outputTokens; }
    };
    var sorted = function () {
      var key = SORT[state.reportSort] ? state.reportSort : 'cost';
      return rep.byWorker.slice().sort(function (a, b) { return SORT[key](b) - SORT[key](a) || a.name.localeCompare(b.name); });
    };
    // The roster's own median rate flags the expensive worker, not a
    // threshold picked from outside it.
    var rates = rep.byWorker.map(perJob).filter(function (x) { return x != null; }).sort(function (a, b) { return a - b; });
    var median = rates.length ? rates[Math.floor(rates.length / 2)] : 0;
    var dear = median > 0 ? median * 2 : Infinity;

    var sv = r.saved;
    var savedMin = sv ? sv.ms / 60000 : (t.workedMs / 60000) * multiplier;
    var priorMin = prior ? prior.savedMs / 60000 : null;
    var savedHow = 'Estimated at ' + multiplier + '× measured agent time: one active agent hour stands in for about ' + multiplier + ' hours of a person’s.' +
      (sv && sv.prRuns ? ' The ' + plural(sv.prRuns, 'run', 'runs') + ' that opened a pull request count at ' + sv.prMultiplier + '×, and at least ' + plural(sv.prMinHours, 'hour', 'hours') + ' each.' : '');
    var daily = rep.daily || [];
    var span = days && daily.length ? shortDay(daily[0].day) + ' – ' + shortDay(daily[daily.length - 1].day) : 'All time';
    var exportBtn = h('button', { class: 'btn small', onclick: function () {
      var a = h('a', { href: URL.createObjectURL(new Blob([reportCsv(sorted())], { type: 'text/csv' })), download: 'worker-report-' + (days === 'month' ? 'this-month' : (days || 'all') + 'd') + '.csv' });
      document.body.appendChild(a); a.click(); a.remove();
    } }, 'Export CSV');

    // Time saved leads: it is the answer to "was this worth it". The rates
    // beside it say what each unit of it cost.
    var savedDelta = null;
    if (priorMin != null && (savedMin >= 1 || priorMin >= 1)) {
      var diff = savedMin - priorMin;
      savedDelta = h('span', { class: 'rp-hero-delta' },
        Math.abs(diff) < 1 ? h('span', { class: 'rp-delta', text: 'Same as' }) : h('span', { class: 'rp-delta ' + (diff > 0 ? 'good' : 'warm'), text: (diff > 0 ? '▲ ' : '▼ ') + savedShort(Math.abs(diff)).slice(1) }),
        h('span', { class: 'faint', text: days === 'month' ? ' vs last month to date' : ' vs prior ' + plural(days, 'day', 'days') }));
    }
    var kv = function (k, v) { return h('div', { class: 'rp-kv' }, h('span', { text: k }), h('b', { text: v })); };
    var hero = h('section', { class: 'sec rp-hero', 'aria-label': 'Estimated time saved' },
      h('div', { class: 'rp-hero-main' },
        h('div', { class: 'rp-eyebrow', text: 'Estimated time saved · ' + span }),
        h('div', { class: 'rp-hero-row' }, h('span', { class: 'rp-hero-n', text: savedMin >= 1 ? savedShort(savedMin) : 'None yet' }), savedDelta),
        h('p', { class: 'rp-hero-note', text: (savedMin >= 1 ? savedPlain(savedMin) + ', for ' + cents(t.costUSD) + '. ' : '') + savedHow }),
        state.me.admin && !state.viewAs ? savedSettings() : null,
        // What the window held, in a line: the counts the charts don't draw.
        h('p', { class: 'rp-facts', text: [
          plural(t.itemsDone, 'finished job', 'finished jobs'),
          t.pullRequests ? plural(t.pullRequests, 'pull request', 'pull requests') : null,
          plural(t.shifts, 'shift', 'shifts') + (t.quietShifts ? ', ' + t.quietShifts + ' of them quiet checks that found nothing to do (a success, not idle time)' : ''),
          t.rejected ? plural(t.rejected, 'proposal', 'proposals') + ' you turned down' : null,
          t.skippedShifts ? plural(t.skippedShifts, 'shift', 'shifts') + ' that never ran' : null].filter(Boolean).join(' · ') })),
      h('div', { class: 'rp-hero-side' },
        kv('Spend per hour saved', savedMin >= 1 ? cents(t.costUSD / (savedMin / 60)) : '—'),
        t.pullRequests ? kv('Spend per pull request', cents(perPr(t))) : null,
        kv('Spend per finished job', t.itemsDone ? cents(t.costUSD / t.itemsDone) : '—'),
        kv('Spend per agent hour', t.workedMs ? cents(t.costUSD / (t.workedMs / 3600000)) : '—')));

    var prevOf = function (key) { return prior ? prior[key] : undefined; };
    // A worker's last two weeks of agent time, small, beside its numbers.
    var trendDays = Math.min(14, daily.length);
    var spark = function (x) {
      var vals = (x.daily || []).slice(-trendDays).map(function (d) { return d.workedMs || 0; });
      var top = Math.max.apply(null, vals.concat([1]));
      return h('span', { class: 'rp-spark', role: 'img', 'aria-label': 'Agent time, last ' + plural(vals.length, 'day', 'days') + ': ' + workedTime(vals.reduce(function (a, b) { return a + b; }, 0)) },
        vals.map(function (v, i) { return h('i', { class: (v ? '' : 'zero') + (i === vals.length - 1 ? ' now' : ''), style: 'height:' + (v ? Math.max(12, (v / top) * 100) : 0).toFixed(0) + '%' }); }));
    };
    var tbody = h('tbody'), headRow = h('tr');
    var th = function (key, label, right) {
      var on = (SORT[state.reportSort] ? state.reportSort : 'cost') === key;
      return h('th', { class: right ? 'r' : null, 'aria-sort': on ? 'descending' : null },
        key ? h('button', { 'aria-pressed': on ? 'true' : 'false', text: label + (on ? ' ↓' : ''), onclick: function () { state.reportSort = key; drawTable(); } }) : label);
    };
    // Sorting redraws the rows, not the page.
    var drawTable = function () {
      fill(headRow, [th(null, 'Worker'), trendDays > 1 ? th(null, 'Last ' + trendDays + ' days') : null, th('done', 'Jobs', true), th('success', 'Success', true), th('prs', 'PRs', true), th('shifts', 'Shifts', true), th('time', 'Agent time', true), th('tokens', 'Tokens', true), th('cost', 'Spend', true), th('perJob', 'Per job', true), th('perPr', 'Per PR', true), th(null, 'Last shift', true)]);
      fill(tbody, sorted().map(function (x) {
        var pj = perJob(x), sr = successRate(x);
        var split = [x.quietShifts && x.quietShifts + ' quiet', x.workingShifts && x.workingShifts + ' spawned work', x.failedShifts && x.failedShifts + ' failed'].filter(Boolean).join(' · ');
        return h('tr', { class: 'link', tabindex: '0', onclick: function () { openWorker(x.workerId); }, onkeydown: function (e) { if (e.key === 'Enter') openWorker(x.workerId); } },
          h('td', null, h('div', { class: 'who' }, avatar(x.workerId, x.name, 's'), h('div', { style: 'min-width:0' }, h('b', { text: x.name }),
            h('span', { class: 'sub rp-sub' }, x.manager ? whoChip(x.manager) : null, h('span', { text: (x.manager ? ' · ' : '') + (x.enabled ? '' : 'Paused · ') + (split || 'No shifts') }))))),
          trendDays > 1 ? h('td', null, spark(x)) : null,
          h('td', { class: 'r', text: String(x.itemsDone) + (x.itemsFailed ? ' (' + x.itemsFailed + ' failed)' : '') }),
          h('td', { class: 'r' + (sr == null ? ' muted' : sr < 0.8 ? ' rp-low' : ''), text: sr == null ? '—' : Math.round(sr * 100) + '%' }),
          h('td', { class: 'r' + (x.pullRequests ? '' : ' muted'), text: x.pullRequests ? String(x.pullRequests) : '—' }),
          h('td', { class: 'r', text: String(x.shifts) }),
          h('td', { class: 'r', text: workedTime(x.workedMs) }),
          h('td', { class: 'r', text: tokens(x.inputTokens + x.outputTokens) }),
          h('td', { class: 'r', text: cents(x.costUSD) }),
          h('td', { class: 'r' + (pj != null && pj > dear ? ' dear' : ''), title: pj != null && pj > dear ? 'More than twice the roster’s median cost per job' : null, text: pj == null ? '—' : cents(pj) }),
          h('td', { class: 'r' + (x.pullRequests ? '' : ' muted'), text: x.pullRequests ? cents(perPr(x)) : '—' }),
          h('td', { class: 'r muted', text: x.lastShiftAt ? ago(x.lastShiftAt) : '—' }));
      }));
    };
    drawTable();
    var tsr = successRate(t);

    return [head('Reports', sub, h('div', { class: 'page-actions' }, seg, exportBtn), 'Workspace'),
      hero,
      h('div', { class: 'charts rp-charts' }, METRICS.map(function (m) { return dayChart(m, daily, prevOf(m.key)); })),
      h('section', { class: 'tcard', 'aria-label': 'By worker' },
        h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'By worker' }), h('span', { class: 'faint', text: 'Click a column to sort' })),
        h('div', { class: 'tscroll' }, h('table', { class: 'data rp-table' },
          h('thead', null, headRow),
          tbody,
          h('tfoot', null, h('tr', null,
            h('td', { text: 'All workers' }), trendDays > 1 ? h('td') : null, h('td', { class: 'r', text: String(t.itemsDone) }), h('td', { class: 'r', text: tsr == null ? '—' : Math.round(tsr * 100) + '%' }), h('td', { class: 'r', text: t.pullRequests ? String(t.pullRequests) : '—' }), h('td', { class: 'r', text: String(t.shifts) }),
            h('td', { class: 'r', text: workedTime(t.workedMs) }), h('td', { class: 'r', text: tokens(t.inputTokens + t.outputTokens) }), h('td', { class: 'r', text: cents(t.costUSD) }),
            h('td', { class: 'r', text: t.itemsDone ? cents(t.costUSD / t.itemsDone) : '—' }), h('td', { class: 'r', text: t.pullRequests ? cents(perPr(t)) : '—' }), h('td')))))),
      h('p', { class: 'faint', text: 'Spend is each run’s model cost as its backend reports it; backends that don’t report a price count as $0. A worker’s own planning, desk and team turns count from when this version was installed. Only workers you can see are counted.' + (prior ? ' “vs prior” compares with the ' + plural(days, 'day', 'days') + ' before.' : '') })];
  });
}

var SLACK_METRICS = [
  { key: 'messages', label: 'Messages', fmt: String },
  { key: 'started', label: 'Conversations', fmt: String },
  { key: 'askers', label: 'People asking', fmt: String }
];

/// Who asks overgo what in Slack, for an org of any size: the totals and
/// what came of them, by day, then everyone who asked, searched, sorted
/// and paged on the server. An admin sees everyone; anyone else, themself.
function viewSlackReport(days, picked) {
  var admin = !!(state.me && state.me.admin);
  var seg = h('div', { class: 'page-actions' }, reportSwitch(), reportRange(picked == null ? days : picked));
  var sub = admin ? 'Who asks overgo what in Slack, and what came of it.' : 'What you have asked overgo in Slack.';
  return api('GET', '/api/slack/stats?days=' + days + '&limit=0').then(function (r) {
    if (r.ok === false) return [head('Reports', sub, seg, 'Workspace'), emptyState('No Slack report.', r.error)];
    var s = r.stats;
    if (!s.messages) return [head('Reports', sub, seg, 'Workspace'), emptyState('Nothing asked in Slack in this window.', 'Counting started when this version was installed. Try a longer range, or check back once people have asked something.')];
    var o = s.outcomes || {};
    var handled = (o.answered || 0) + (o.offered || 0) + (o.handed || 0);
    var stuck = (o['asked-who'] || 0) + (o.declined || 0);
    var econ = function (k, v) { return h('div', null, h('span', { class: 'muted', text: k }), h('b', { text: v })); };
    return [head('Reports', sub, seg, 'Workspace'),
      h('div', { class: 'kpis' },
        h('div', { class: 'kpi' }, kpiIcon('inbox'), h('span', { class: 'k', text: 'Messages' }), h('span', { class: 'v', text: String(s.messages) }), h('span', { class: 'n', text: plural(s.started, 'conversation', 'conversations') + ' started' })),
        admin ? h('div', { class: 'kpi' }, kpiIcon('people', 'violet'), h('span', { class: 'k', text: 'People asking' }), h('span', { class: 'v', text: String(s.askers) }), h('span', { class: 'n', text: s.askers ? (s.messages / s.askers).toFixed(1) + ' messages each on average' : '' })) : null,
        admin ? h('div', { class: 'kpi' }, kpiIcon('bolt', 'ok'), h('span', { class: 'k', text: 'Answered or handed off' }), h('span', { class: 'v', text: String(handled) }), h('span', { class: 'n', text: (o.answered || 0) + ' answered by overgo or from past work' })) : null,
        admin ? h('div', { class: 'kpi' }, kpiIcon('inbox', 'need'), h('span', { class: 'k', text: 'Had to ask who' }), h('span', { class: 'v' + (stuck ? ' need' : ''), text: String(stuck) }), h('span', { class: 'n', text: (o.declined || 0) + ' turned down by a worker' })) : null),
      h('div', { class: 'charts' }, SLACK_METRICS.filter(function (m) { return admin || m.key !== 'askers'; }).map(function (m) { return dayChart(m, s.daily || []); })),
      admin ? card('so', 'What came of it', null, [h('div', { class: 'econ' },
        econ('Answered by overgo or from past work', String(o.answered || 0)),
        econ('Offered work that already existed', String(o.offered || 0)),
        econ('Handed to a worker, team or process', String(o.handed || 0)),
        econ('Asked who should take it', String(o['asked-who'] || 0)),
        econ('Turned down by a worker', String(o.declined || 0)))]) : null,
      slackPeople(days, admin)];
  });
}

/// Everyone who asked, a page at a time from the server: search, sort by
/// any column, export the lot.
function slackPeople(days, admin) {
  var PAGE = 50;
  var sort = state.slackSort || 'messages';
  var offset = 0;
  var query = h('input', { type: 'search', placeholder: 'Find a person', 'aria-label': 'Find a person', value: state.slackQuery || '', style: 'width:200px;font-size:13px' });
  var tbody = h('tbody');
  var range = h('span', { class: 'faint' });
  var prev = h('button', { class: 'btn small', text: '← Previous' });
  var next = h('button', { class: 'btn small', text: 'Next →' });
  var heads = {};
  var url = function (o, limit) {
    return '/api/slack/stats?days=' + days + '&sort=' + sort + '&offset=' + o + '&limit=' + limit + (query.value.trim() ? '&q=' + encodeURIComponent(query.value.trim()) : '');
  };
  var load = function () {
    return api('GET', url(offset, PAGE)).then(function (r) {
      if (r.ok === false) { tbody.replaceChildren(h('tr', null, h('td', { colspan: '5' }, msg(r)))); return; }
      var s = r.stats;
      if (!s.people.length) tbody.replaceChildren(h('tr', null, h('td', { colspan: '5', class: 'muted', text: query.value.trim() ? 'Nobody by that name asked in this window.' : 'Nobody asked in this window.' })));
      else tbody.replaceChildren.apply(tbody, s.people.map(function (p) {
        return h('tr', null,
          h('td', null, h('b', { text: p.by })),
          h('td', { class: 'r', text: String(p.messages) }),
          h('td', { class: 'r', text: String(p.started) }),
          h('td', { class: 'r', text: String(p.dm) }),
          h('td', { class: 'r muted', text: shortDay(p.lastDay) }));
      }));
      range.textContent = s.peopleTotal ? (offset + 1) + '–' + (offset + s.people.length) + ' of ' + plural(s.peopleTotal, 'person', 'people') : '';
      prev.disabled = offset === 0;
      next.disabled = offset + s.people.length >= s.peopleTotal;
    });
  };
  var th = function (key, label, right) {
    var b = h('button', { 'aria-pressed': sort === key ? 'true' : 'false', text: label + (sort === key ? ' ↓' : '') });
    heads[key] = { b: b, label: label };
    b.onclick = function () {
      sort = state.slackSort = key;
      offset = 0;
      Object.keys(heads).forEach(function (k) { heads[k].b.setAttribute('aria-pressed', k === key ? 'true' : 'false'); heads[k].b.textContent = heads[k].label + (k === key ? ' ↓' : ''); });
      load();
    };
    return h('th', { class: right ? 'r' : null }, b);
  };
  var timer = null;
  query.oninput = function () {
    clearTimeout(timer);
    timer = setTimeout(function () { state.slackQuery = query.value; offset = 0; load(); }, 250);
  };
  prev.onclick = function () { offset = Math.max(0, offset - PAGE); load(); };
  next.onclick = function () { offset += PAGE; load(); };
  var exportBtn = h('button', { class: 'btn small', onclick: function () {
    var restore = busy(exportBtn, 'Exporting…');
    api('GET', url(0, 5000)).then(function (r) {
      restore();
      if (r.ok === false) return;
          var csv = [['Person', 'Slack ID', 'Messages', 'Conversations', 'In DMs', 'Last asked']].concat(r.stats.people.map(function (p) { return [p.by, p.user, p.messages, p.started, p.dm, p.lastDay]; }))
        .map(function (row) { return row.map(csvCell).join(','); }).join('\n');
      var a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'slack-usage-' + (days || 'all') + 'd.csv' });
      document.body.appendChild(a); a.click(); a.remove();
    });
  } }, 'Export CSV');
  load();
  return h('section', { class: 'tcard', 'aria-label': 'By person' },
    h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: admin ? 'By person' : 'You' }), h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, admin ? query : null, exportBtn)),
    h('div', { class: 'tscroll' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, th('name', 'Person'), th('messages', 'Messages', true), th('started', 'Conversations', true), th('dm', 'In DMs', true), th('recent', 'Last asked', true))),
      tbody)),
    admin ? h('div', { class: 'row', style: 'justify-content:space-between;align-items:center;padding:10px 14px;gap:8px;flex-wrap:wrap' }, range, h('div', { class: 'row', style: 'gap:8px' }, prev, next)) : null);
}

/// Every ticket a change watch tracks, across the workers you can see:
/// yours to follow or drop at the top, then the lot, searched and paged on
/// the server.
function viewWatching() {
  var sub = 'Tickets your workers watch for changes, and who gets a DM when one moves.';
  var head0 = head('Reports', sub, h('div', { class: 'page-actions' }, reportSwitch()), 'Workspace');
  var out = h('div', { 'aria-live': 'polite' });
  var follow = function (item, on, button) {
    // Following a ticket nothing watches yet sets a watch up first: a
    // worker looks the ticket up, about a minute. Said, and the button held.
    var restore = button ? busy(button, on ? 'Setting up…' : 'Stopping…') : null;
    if (on) fill(out, [h('p', { class: 'faint', style: 'margin:0', text: 'Following ' + item + '. If nothing watches it yet, a worker looks it up once to learn how; about a minute.' })]);
    return api('POST', '/api/watching/follow', { item: item, on: on }).then(function (x) {
      if (restore) restore();
      out.textContent = '';
      if (x.ok === false) { out.appendChild(msg(x)); return; }
      render();
    });
  };
  var PAGE = 50;
  var offset = 0;
  var query = h('input', { type: 'search', placeholder: 'Find a ticket, worker or status', 'aria-label': 'Find a ticket', value: state.watchQuery || '', style: 'width:240px;font-size:13px' });
  var tbody = h('tbody');
  var range = h('span', { class: 'faint' });
  var prev = h('button', { class: 'btn small', text: '← Previous' });
  var next = h('button', { class: 'btn small', text: 'Next →' });
  var load = function () {
    return api('GET', '/api/watching?offset=' + offset + '&limit=' + PAGE + (query.value.trim() ? '&q=' + encodeURIComponent(query.value.trim()) : '')).then(function (r) {
      if (r.ok === false) { tbody.replaceChildren(h('tr', null, h('td', { colspan: '5' }, msg(r)))); return; }
      if (!r.rows.length) tbody.replaceChildren(h('tr', null, h('td', { colspan: '5', class: 'muted', text: query.value.trim() ? 'Nothing tracked matches that.' : 'Nothing is tracked yet. Give a worker a change watch with “Only items I track” on its Triggers tab, or follow a ticket above.' })));
      else tbody.replaceChildren.apply(tbody, r.rows.map(function (w) {
        var who = w.followerNames ? w.followerNames.join(', ') : w.followers ? plural(w.followers, 'person', 'people') : '—';
        return h('tr', null,
          h('td', null, h('b', { text: w.item })),
          h('td', { text: w.status || '—' }),
          h('td', null, h('div', { class: 'who' }, h('div', { style: 'min-width:0' }, h('a', { class: 'linkish', href: '#', text: w.worker, onclick: function (e) { e.preventDefault(); state.workerTab = 'triggers'; openWorker(w.workerId); } }), h('span', { class: 'sub', text: w.trigger + ' · every ' + w.everyMinutes + ' min' + (w.lastPolledAt ? ' · checked ' + ago(w.lastPolledAt) : '') })))),
          h('td', null, w.youFollow ? h('span', { class: 'tag go', text: 'You' }) : null, ' ', h('span', { class: 'muted', text: who })),
          h('td', { class: 'r' }, h('button', { class: 'btn small' + (w.youFollow ? ' quiet' : ''), text: w.youFollow ? 'Unfollow' : 'Follow', onclick: function () { follow(w.item, !w.youFollow); } })));
      }));
      range.textContent = r.total ? (offset + 1) + '–' + (offset + r.rows.length) + ' of ' + plural(r.total, 'ticket', 'tickets') : '';
      prev.disabled = offset === 0;
      next.disabled = offset + r.rows.length >= r.total;
      mineBox.replaceChildren.apply(mineBox, r.mine.length
        ? r.mine.map(function (m) {
            return h('span', { class: 'tag', title: m.worker + ' · ' + m.trigger }, h('b', { text: m.item }), m.status ? ' — ' + m.status : '', h('button', { class: 'linkish', style: 'margin-left:4px;color:inherit', 'aria-label': 'Unfollow ' + m.item, onclick: function () { follow(m.item, false); } }, icon('x', 11)));
          })
        : [h('span', { class: 'muted', text: 'You aren’t following any tickets.' })]);
    });
  };
  var timer = null;
  query.oninput = function () {
    clearTimeout(timer);
    timer = setTimeout(function () { state.watchQuery = query.value; offset = 0; load(); }, 250);
  };
  prev.onclick = function () { offset = Math.max(0, offset - PAGE); load(); };
  next.onclick = function () { offset += PAGE; load(); };
  var mineBox = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' });
  // The box and its button one height, side by side.
  var add = h('input', { type: 'text', placeholder: 'ACME-412', 'aria-label': 'Follow a ticket', style: 'width:150px;height:34px;min-height:34px;padding:0 10px;font-size:13px;box-sizing:border-box' });
  var addBtn = h('button', { class: 'btn small', text: 'Follow', style: 'height:34px;min-height:34px;box-sizing:border-box' });
  var addIt = function () { if (add.value.trim() && !addBtn.disabled) follow(add.value.trim(), true, addBtn); };
  addBtn.onclick = addIt;
  // The Slack threads you follow ("Notify me", or "keep me posted" in one).
  var threadsBox = h('div', { class: 'stack', style: 'gap:6px;margin-top:10px' });
  api('GET', '/api/slack/following').then(function (x) {
    if (!x || x.ok === false || !x.threads) return;
    fill(threadsBox, [h('span', { class: 't-kind', text: 'Slack threads you follow' }),
      x.threads.length ? x.threads.map(function (t) {
        return h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;min-width:0' },
          h('a', { href: t.url, target: '_blank', rel: 'noopener', style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', text: t.text }),
          h('span', { class: 'faint', style: 'flex:none', text: ago(t.at) }),
          h('button', { class: 'linkish', style: 'flex:none;font-size:13px', text: 'Unfollow', onclick: function () {
            api('POST', '/api/slack/following/stop', { key: t.key }).then(function (y) { if (y.ok === false) { out.textContent = ''; out.appendChild(msg(y)); } else render(); });
          } }));
      }) : h('span', { class: 'muted', text: 'None. Press “Notify me” under a reply in Slack, or say “keep me posted” in a thread.' })]);
  });
  add.onkeydown = function (e) { if (e.key === 'Enter') addIt(); };
  load();
  return [head0,
    card('yf', 'You’re following', null, [
      h('p', { class: 'muted', style: 'font-size:13px', text: 'overgo DMs you in Slack when one of these changes. In Slack, say “let me know when ACME-412 changes” or “what am I following?”.' }),
      mineBox,
      h('div', { class: 'row', style: 'gap:6px;margin-top:6px;align-items:center' }, add, addBtn),
      out,
      threadsBox]),
    h('section', { class: 'tcard', 'aria-label': 'Everything tracked' },
      h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'Everything tracked' }), query),
      h('div', { class: 'tscroll' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, h('th', { text: 'Ticket' }), h('th', { text: 'Status' }), h('th', { text: 'Watched by' }), h('th', { text: 'Following' }), h('th'))),
        tbody)),
      h('div', { class: 'row', style: 'justify-content:space-between;align-items:center;padding:10px 14px;gap:8px;flex-wrap:wrap' }, range, h('div', { class: 'row', style: 'gap:8px' }, prev, next)))];
}

/// One Library item on a page of its own: what Pop out opens.
function viewRead() {
  var id = state.readId;
  return api('GET', '/api/library/' + encodeURIComponent(id)).then(function (r) {
    if (r.ok === false) return [msg(r)];
    var x = r.item;
    return [h('header', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          (setChrome([['Library', function () { go('library'); }], [x.workerName]]), null),
          h('h1', { class: 'page-title', style: 'font-size:26px', text: x.title }),
          h('p', { class: 'page-sub', text: [x.workerName, ago(x.at)].join(' · ') })),
        x.runId ? h('button', { class: 'btn small', text: 'See the run', onclick: function () { openRun(x.runId); } }) : null),
      h('article', { class: 'panel pad read-page' }, x.runId ? runFiles(x.runId, [x.workerName, x.title].join(' · ')) : null, x.body ? md(x.body) : h('p', { class: 'muted', text: 'Nothing written.' }))];
  });
}

/// One run on a page of its own: what it found, every step it took (each
/// opens on what it wrote and the tools it used), what it changed, and the
/// thread around it. What a link from the Inbox, the Library, a worker's
/// runs or Slack opens. Polled while it's going, so it can be watched here.
var RUN_BADGE = { running: ['working', 'Running'], paused: ['waiting', 'Paused'], done: ['ok', 'Done'], failed: ['bad', 'Failed'], stopped: ['bad', 'Stopped'], ended: ['', 'Ended'] };
function viewRun() {
  var id = state.runId;
  var page = h('div', { class: 'stack', style: 'gap:20px' });
  var drawn = '';
  var draw = function (x) {
    var w = x.worker, r = x.run, t = x.thread;
    var key = JSON.stringify([r, t, x.waiting.length]);
    if (key === drawn) return;
    drawn = key;
    var badge = (t && STAGE_BADGE[t.stage]) || RUN_BADGE[r.state] || ['', r.state];
    var going = r.state === 'running' || r.state === 'paused';
    // What was asked, when it says more than the run's title does.
    var ask = t && (t.source === 'ask' || t.source === 'trigger' || t.source === 'colleague' || t.source === 'followUp') && plainSlack(t.prompt) !== r.title ? plainSlack(t.prompt) : '';
    var took = r.endedAt ? 'took ' + secs(r.endedAt - r.startedAt) : going ? secs(Date.now() - r.startedAt) + ' so far' : '';
    var link = h('button', { class: 'btn small', text: 'Copy link' });
    link.onclick = function () {
      var url = location.origin + location.pathname + '#run/' + encodeURIComponent(r.id);
      (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(function () { link.textContent = 'Copied'; setTimeout(function () { link.textContent = 'Copy link'; }, 1500); }, function () { window.prompt('Link to this run', url); });
    };
    // Merged like the conversation, but this page has no composer of its
    // own at the bottom, so the thread keeps its Reply box.
    var ctx = { waiting: x.waiting, youManage: x.youManage, merge: true, reply: true };
    // A run old enough that the server only kept a line for it in its run
    // log: what it was and when, but its steps, what it wrote and its
    // thread are gone. Said plainly instead of an error.
    var main = r.archived
      ? h('div', { class: 'panel pad stack', style: 'gap:6px' },
          h('b', { text: 'This run is too old to show in full' }),
          h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: 'overgo keeps the step-by-step record of only ' + w.name + '’s most recent runs. What this one was, when it ran and what it cost are kept; its steps, what it wrote and its conversation aren’t.' }))
      : t ? h('div', { class: 'run-thread' }, threadCard(t, w, ctx)) : runStepsList(r, w);
    var facts = [
      ['Worker', h('button', { class: 'linkish', style: 'color:var(--go)', text: w.name, onclick: function () { openWorker(w.id); } })],
      t ? ['Why it ran', threadSource(t)] : null,
      t && t.team ? ['For', h('button', { class: 'linkish', style: 'color:var(--go)', text: t.team.name, onclick: function () { openTask(t.team.taskId); } })] : null,
      ['Started', when(r.startedAt) + ', ' + clock(r.startedAt)],
      took ? ['Took', took.replace(/^took /, '')] : null,
      r.archived ? null : ['Steps', String(r.steps)],
      ['Cost', r.costUSD ? money(r.costUSD) : '—'],
      w.manager ? ['Manager', who(w.manager)] : null
    ].filter(Boolean);
    var longest = Math.max.apply(null, [1].concat(x.recent.map(function (y) { return y.minutes; })));
    var spark = x.recent.slice().reverse().map(function (y) {
      var tone = y.outcome === 'done' ? 'ok' : y.outcome === 'failed' ? 'bad' : '';
      return h('button', { class: 'rs-bar ' + tone + (y.runId === r.id ? ' on' : ''), style: 'height:' + Math.max(18, Math.round(100 * Math.max(1, y.minutes) / longest)) + '%',
        title: y.title + ' · ' + when(y.at) + ' · ' + (y.minutes ? y.minutes + ' min' : '<1 min') + ' · ' + y.outcome,
        'aria-label': y.title + ', ' + y.outcome + ', ' + when(y.at), 'aria-current': y.runId === r.id ? 'page' : null,
        onclick: function () { if (y.runId !== r.id) openRun(y.runId); } });
    });
    var done = x.recent.filter(function (y) { return y.outcome === 'done'; }).length;
    workerChrome(w, null, function () { return 'runs'; }, function (tabId) { go('worker', { workerId: w.id, workerTab: tabId }); }, r.number ? 'Run #' + r.number : 'Run');
    page.replaceChildren(
      h('header', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          h('div', { class: 'row', style: 'gap:12px;flex-wrap:nowrap;align-items:center' }, stateDisc(badge[0], badge[1]), h('h1', { class: 'page-title', style: 'font-size:28px', text: r.title }), r.number ? h('span', { class: 'run-no big', text: '#' + r.number }) : null),
          h('p', { class: 'page-sub row', style: 'gap:10px' }, h('span', { class: 'badge ' + badge[0], text: badge[1] }),
            h('span', { text: [t ? threadSource(t) : '', when(r.startedAt), took, plural(r.steps, 'step', 'steps'), r.costUSD ? money(r.costUSD) : ''].filter(Boolean).join(' · ') })),
          ask ? h('p', { class: 'wl-detail-ask', style: 'margin-top:6px', text: '“' + (ask.length > 300 ? ask.slice(0, 299).trim() + '…' : ask) + '”' }) : null),
        h('div', { class: 'row', style: 'gap:8px' },
          going && x.youManage ? stopRunButton(r.id, w) : null,
          link)),
      h('div', { class: 'run-page' },
        h('div', { class: 'run-main' }, r.error && !t ? h('div', { class: 'msg err', text: r.error }) : null, main),
        h('aside', { class: 'run-side', 'aria-label': 'About this run' },
          h('dl', { class: 'panel run-facts' }, facts.map(function (f) { return [h('dt', { text: f[0] }), h('dd', null, f[1])]; })),
          r.archived ? null : h('div', { class: 'row', style: 'gap:8px' },
            h('button', { class: 'btn small', text: 'Open in ' + w.name + '’s conversation', onclick: function () { state.wlFindRun = { worker: w.id, runId: r.id }; openWorker(w.id); } })),
          x.recent.length > 1 ? h('section', { class: 'stack', style: 'gap:8px' },
            h('h2', { class: 'label', text: w.name + '’s last runs' }),
            h('div', { class: 'run-spark' }, spark),
            h('span', { class: 'faint', style: 'font-size:12.5px' }, done + ' of ' + x.recent.length + ' finished · ',
              h('button', { class: 'linkish', style: 'color:var(--go);font-size:12.5px', text: 'All runs', onclick: function () { go('worker', { workerId: w.id, workerTab: 'runs' }); } }))) : null)));
    var moving = function (y) { return y.stage === 'deciding' || y.stage === 'running'; };
    return going || (t && (moving(t) || (t.followUps || []).some(moving)));
  };
  var poll = function () {
    if (!page.isConnected || state.tab !== 'run' || state.runId !== id) return;
    api('GET', '/api/runs/' + encodeURIComponent(id)).then(function (x) {
      if (!page.isConnected || x.ok === false) return;
      setTimeout(poll, draw(x) ? 3000 : 30000);
    }, function () { setTimeout(poll, 10000); });
  };
  return api('GET', '/api/runs/' + encodeURIComponent(id)).then(function (x) {
    if (x.ok === false) return [msg(x)];
    var moving = draw(x);
    setTimeout(poll, moving ? 3000 : 30000);
    return page;
  });
}

/// A run with no thread to show it in (one a team task started): its steps,
/// each a click from what it wrote and did, then what it made and changed.
function runStepsList(r, w) {
  var box = h('div', { class: 'panel pad stack', style: 'gap:12px' }, thinking('Loading its steps…'));
  api('GET', '/api/runs/' + encodeURIComponent(r.id) + '/steps').then(function (x) {
    if (x.ok === false) { box.replaceChildren(msg(x)); return; }
    box.replaceChildren(
      h('ol', { class: 'stack', style: 'gap:12px;margin:0;padding-left:20px' }, x.steps.map(function (s) {
        return h('li', null, h('div', { class: 'row', style: 'gap:8px' }, h('b', { text: s.id }),
          s.outcome ? h('span', { class: 'faint', text: s.outcome + (s.startedAt && s.endedAt ? ' · ' + secs(s.endedAt - s.startedAt) : '') }) : h('span', { class: 'faint', text: 'Not reached' })),
          s.startedAt ? stepDetail(r.id, s.id) : null);
      })),
      runFiles(r.id, w.name + ' · ' + r.title),
      runChangesBox(r.id));
  });
  return box;
}

/// One run file on a page of its own: what Pop out opens.
function viewFile() {
  var base = state.fileName.split('/').pop() || 'file';
  var f = { url: '/files/' + state.fileLink + '/' + encodeURIComponent(base), name: state.fileName || base };
  return fileView(f, true).then(function (nodes) {
    return [h('header', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          (setChrome([['Library', function () { go('library'); }], ['A file a worker made']]), null),
          h('h1', { class: 'page-title', style: 'font-size:26px', text: base }))),
      h('article', { class: 'panel pad read-page' }, nodes)];
  });
}

// Search words, shown where they were found: a piece of text with each
// word wrapped in <mark>, built as nodes so nothing found can run.
function marked(text, words, el) {
  el = el || h('span');
  if (!words.length) { el.textContent = text; return el; }
  var re = new RegExp('(' + words.map(function (w) { return w.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&'); }).join('|') + ')', 'ig');
  var last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
    el.appendChild(h('mark', { text: m[0] }));
    last = re.lastIndex;
    if (!m[0].length) re.lastIndex++;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
  return el;
}
/// The stretch of a long text around its first match, cut at word edges.
function snippetOf(text, words, span) {
  var flat = String(text || '').replace(/[#*_\x60>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  var low = flat.toLowerCase(), at = -1;
  words.forEach(function (w) { var i = low.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; });
  if (at < 0) return null;
  var start = Math.max(0, at - (span || 70)), end = Math.min(flat.length, at + (span || 70) * 2);
  while (start > 0 && flat[start] !== ' ') start--;
  while (end < flat.length && flat[end] !== ' ') end++;
  return (start > 0 ? '…' : '') + flat.slice(start, end).trim() + (end < flat.length ? '…' : '');
}
/// Mark every match inside a rendered page, and say how many there were.
function markIn(root, words) {
  if (!words.length) return [];
  var re = new RegExp(words.map(function (w) { return w.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&'); }).join('|'), 'ig');
  var walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: function (n) { return n.parentNode && /^(SCRIPT|STYLE|MARK)$/.test(n.parentNode.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; } });
  var hits = [], nodes = [];
  while (walk.nextNode()) nodes.push(walk.currentNode);
  nodes.forEach(function (n) {
    re.lastIndex = 0;
    if (!re.test(n.nodeValue)) return;
    var frag = marked(n.nodeValue, words, document.createDocumentFragment());
    [].slice.call(frag.querySelectorAll ? frag.querySelectorAll('mark') : []).forEach(function (m) { hits.push(m); });
    n.parentNode.replaceChild(frag, n);
  });
  return hits;
}

// An HTML file kept in the Library is a page, not text: read its title and
// the words a person would see, never its markup. DOMParser builds an inert
// document (no scripts run, nothing loads), so this is safe for any file.
var pageCache = {};
function isPage(x) { return /^\s*(<!doctype html|<html[\s>])/i.test(x.body || '') || /\.html?$/i.test((x.source && x.source.file) || x.title || ''); }
function pageOf(x) {
  if (!isPage(x) || !x.body) return null;
  if (pageCache[x.id]) return pageCache[x.id];
  var doc = new DOMParser().parseFromString(x.body, 'text/html');
  [].slice.call(doc.querySelectorAll('script,style,noscript,template,svg')).forEach(function (n) { n.remove(); });
  // Blocks end in a space, so a heading and the paragraph after it don't run together.
  [].slice.call(doc.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,dt,dd,div,section,article,header,footer,td,th,tr,br,blockquote,pre')).forEach(function (n) { n.appendChild(doc.createTextNode(' ')); });
  var heading = doc.querySelector('h1');
  var title = ((doc.title || (heading && heading.textContent) || '') + '').replace(/\s+/g, ' ').trim();
  var text = ((doc.body && doc.body.textContent) || '').replace(/\s+/g, ' ').trim();
  return (pageCache[x.id] = { title: title, text: text });
}
/// The words of an item to show and search: a page's visible text, else its body.
function wordsOf(x) { var pg = pageOf(x); return pg ? pg.text : x.body || ''; }
/// What to call an item: a kept page by its own title, not its file name.
/// What to call an item: what it came to when the server could tell
/// ("Explained how to seed test data"), else its own title.
function nameOf(x) { return x.outcome || askedTitle(x); }
/// Its own title, as asked or kept: a kept page by its title, not its file name.
function askedTitle(x) { var pg = x.kind === 'file' ? pageOf(x) : null; return pg && pg.title ? pg.title : x.title; }

// What kind of thing a Library item is, and where it came from, worked out
// from the server's origin when it sends one and from older fields if not.
function libOrigin(x) {
  if (x.origin) return x.origin;
  var src = x.source || {};
  if (x.kind === 'file' && src.kind === 'team') return { kind: 'task', teamId: src.teamId, teamName: src.teamName, taskId: src.taskId, taskTitle: src.teamName };
  if (x.kind === 'event') return { kind: 'event', triggerName: src.triggerName || SOURCE[src.kind] || 'An event', workerName: x.workerName };
  return { kind: 'run', runId: x.runId, workerName: x.workerName, how: 'other' };
}
// Each kind as an icon in its own colour; its name is in the row's label.
var LIB_KIND = { document: ['doc', 'info', 'Document'], task: ['team', 'go', 'Team task'], work: ['doc', 'info', 'Report'], event: ['bolt', 'violet', 'Trigger'], file: ['library', 'need', 'Kept file'], answer: ['slack', 'ok', 'Answer'] };
var RUN_HOW = { schedule: 'On its schedule', runNow: 'Run now', trigger: 'Set off by a trigger', asked: 'Started by a question', other: 'A run' };
// Private is the default, so it reads quietly; wider sharing gets colour.
var LIB_VIS = { 'private': ['Only its manager', ''], team: ['Its team', 'working'], org: ['Everyone', 'ok'] };
function libSource(x) {
  var o = libOrigin(x);
  if (o.kind === 'task') return ['Team task', o.teamName + (o.taskTitle && o.taskTitle !== o.teamName && x.kind !== 'task' ? ' · ' + o.taskTitle : ''), x.kind === 'file' ? ((x.source && x.source.file) || x.title).split('/').pop() + (o.stage ? ' · stage ' + o.stage.index + ', ' + o.stage.title : '') : o.stage ? '› ' + o.stage.index + '. ' + o.stage.title : x.kind === 'task' ? (x.pack ? plural(x.pack.files.length, 'deliverable', 'deliverables') : '') : ''];
  if (o.kind === 'errand') return ['Errand', whoOrYou(o.askedBy) + ' asked ' + o.workerName, o.via ? 'in ' + ({ console: 'the console', slack: 'Slack', mcp: 'Claude', app: 'the app' }[o.via] || o.via) : ''];
  if (o.kind === 'event') return ['Trigger', o.triggerName || 'An event', o.workerName ? 'for ' + o.workerName : ''];
  return ['Run', o.workerName + (o.flowName ? ' · ' + o.flowName : ''), o.how === 'trigger' && o.triggerName ? 'set off by “' + o.triggerName + '”' : RUN_HOW[o.how] || ''];
}

/// The Library's sidebar: what kind of work a row is, and the choices on
/// the card. Documents are a team task's files over again, so they're off
/// unless you tick them or search.
var LB_KINDS = [['ticket', 'Tickets'], ['task', 'Team tasks'], ['report', 'Reports'], ['document', 'Documents'], ['answer', 'Quick answers']];
var LB_RANGE = [['7', '7 days'], ['30', '30 days'], ['all', 'All time']];
var LB_SORT = [['new', 'Newest first'], ['old', 'Oldest first'], ['long', 'Took longest']];
var LB_RATE = [['useful', 'Rated useful'], ['notuseful', 'Rated not useful'], ['none', 'Not rated yet']];
var LB_VIS_RANK = { 'private': 0, team: 1, org: 2 };
/// A title with its bare links turned into what they point at: a ticket by
/// its key, a pull request by its number. A company's hostname says nothing.
function lbClean(t) {
  return String(t || '').replace(/<?https?:\/\/[^\s>|]+(\|([^>]*))?>?/g, function (u, _, label) {
    if (label) return label;
    var k = u.match(ANY_KEY);
    if (k) return k[0];
    var pr = /\/pull\/(\d+)/.exec(u);
    return pr ? 'PR #' + pr[1] : 'a link';
  }).replace(/\s{2,}/g, ' ').trim();
}
/// Who or what asked for an item: a person, its schedule, or a trigger.
function lbAsker(x) {
  var o = libOrigin(x);
  if (o.kind === 'errand' && o.askedBy) return { text: who(o.askedBy), el: whoChip(o.askedBy, 'xs') };
  var tag = function (ic, text) { return { text: text, el: h('span', { class: 'who-chip lb-by' }, icon(ic, 14), h('span', { text: text })) }; };
  if (o.kind === 'event' || (o.kind === 'run' && o.how === 'trigger')) return o.triggerName ? tag('bolt', o.triggerName) : null;
  if (o.kind === 'run' && o.how === 'schedule') return tag('clock', 'Schedule');
  if (o.kind === 'run' && o.how === 'runNow') return tag('person', 'Run now');
  return null;
}
/// One piece of work, worked out once: its kind for the sidebar, its key,
/// title, workers, who asked, how long it took, who can see it, its rating.
function lbUnit(g) {
  var newest = g.items[0], ws = workSteps(g.items), steps = ws.steps;
  var work = steps.filter(function (x) { return x.kind !== 'event' && !WRAP_UP.test(nameOf(x) || ''); });
  var lead = g.items.length < 2 ? newest : g.key ? steps.filter(function (x) { var m = TICKET_KEY.exec(nameOf(x) || ''); return m && m[1] === g.key; })[0] || steps[0] : work[0] || steps[0];
  var raw = g.items.length < 2 ? nameOf(newest) : g.title || nameOf(lead).replace(TICKET_KEY, '') || nameOf(lead);
  var clean = lbClean(raw);
  var key = g.key || null;
  if (!key) g.items.some(function (x) { var m = lbClean(nameOf(x)).match(ANY_KEY); if (m) key = m[0]; return !!m; });
  var title = (key ? clean.replace(TICKET_KEY, '') : clean) || clean || key || 'Untitled';
  var main = work[0] || newest;
  var kind = main.kind === 'document' || main.kind === 'file' ? 'document' : isQuick(g) || main.kind === 'answer' || main.answered ? 'answer' : key ? 'ticket' : main.kind === 'task' ? 'task' : 'report';
  var workers = [], wkeys = [];
  g.items.forEach(function (x) {
    var o = libOrigin(x);
    if (x.workerId && wkeys.indexOf('w:' + x.workerId) < 0) { wkeys.push('w:' + x.workerId); workers.push({ id: x.workerId, name: x.kind === 'task' || x.kind === 'file' || x.kind === 'document' ? o.teamName || x.workerName : x.workerName }); }
    if (o.teamId && wkeys.indexOf('t:' + o.teamId) < 0) wkeys.push('t:' + o.teamId);
  });
  var asker = null;
  steps.some(function (x) { asker = lbAsker(x); return !!asker; });
  var ask = null;
  steps.some(function (x) { var o = libOrigin(x); if (o.kind === 'errand' && o.question) ask = lbClean(o.question); return !!ask; });
  var vis = 'private';
  g.items.forEach(function (x) { var v = x.visibility || 'private'; if ((LB_VIS_RANK[v] || 0) > LB_VIS_RANK[vis]) vis = v; });
  var rated = g.items.filter(function (x) { return x.rating; })[0];
  var tookMs = g.items.length > 1 ? ws.ended - ws.began : newest.minutes != null ? newest.minutes * 60000 : null;
  return { id: newest.id, g: g, items: g.items, steps: steps, newest: newest, at: newest.at, began: ws.began, ended: ws.ended, kind: kind, key: key, title: title, ask: ask && ask !== title && ask !== clean ? ask : null,
    icon: LIB_KIND[main.kind] || ['doc', '', 'Item'], workers: workers, wkeys: wkeys, asker: asker, vis: vis, rated: rated ? rated.rating : null, rate: rated ? rated.rating.useful ? 'useful' : 'notuseful' : 'none', took: tookMs };
}

/// The Library: finished work as pieces of work, a ticket's updates and
/// wrap-ups in one row, by day, newest first; a day's quick answers fold
/// into one row. The sidebar narrows it, with counts; a row opens in place
/// on what it delivered, a piece of work on its steps.
function viewLibrary() {
  // The newest LIB_MAX come down at once and are filtered here. Past that,
  // a search asks the server, which looks through everything.
  var LIB_MAX = 500, LIB_PAGE = 50;
  return Promise.all([api('GET', '/api/library?documents=1&limit=' + LIB_MAX), api('GET', '/api/workers'), api('GET', '/api/teams').catch(function () { return []; })]).then(function (r) {
    var newest = Array.isArray(r[0]) ? r[0] : r[0].items || [], workers = r[1], teams = Array.isArray(r[2]) ? r[2] : [];
    var all = newest, more = newest.length >= LIB_MAX, asked = '', askTimer = null;
    var opened = {};
    var showing = LIB_PAGE;
    var shownUnits = [];
    // Choices live in state, so coming back to the Library finds them as left.
    var lb = state.lib = state.lib || { range: '7', sort: 'new', kinds: null, workers: [], vis: [], rate: [], q: '' };
    var q = h('input', { type: 'search', placeholder: 'Search everything delivered', 'aria-label': 'Search the Library', value: lb.q || '' });
    var facets = h('aside', { class: 'lb-facets', 'aria-label': 'Filters' });
    var body = h('div', { class: 'librows' });
    var foot = h('div', { class: 'tfoot' });
    var count = h('span', { class: 'lb-count' });
    var cols = h('div', { class: 'lb-cols', 'aria-hidden': 'true' });
    var card = h('section', { class: 'tcard lb-card', 'aria-label': 'Library' });
    var searchWords = function () { return q.value.trim().toLowerCase().split(/\s+/).filter(function (w) { return w.length > 1; }); };
    var nameFor = {};
    workers.forEach(function (w) { nameFor['w:' + w.id] = w.name; });
    teams.forEach(function (t) { nameFor['t:' + t.id] = t.name + ' (team)'; });
    // Grouping is the costly part; it's redone only when the items change.
    var unitsOf = null, units = [];
    var hay = {};
    var hayOf = function (x) { return hay[x.id] || (hay[x.id] = (nameOf(x) + ' ' + x.title + ' ' + x.workerName + ' ' + wordsOf(x) + ' ' + libSource(x).join(' ')).toLowerCase()); };
    var kindsNow = function (words) { return lb.kinds || ['ticket', 'task', 'report', 'answer'].concat(words.length ? ['document'] : []); };
    var pass = function (u, skip, words) {
      if (skip !== 'kind' && kindsNow(words).indexOf(u.kind) < 0) return false;
      if (skip !== 'worker' && lb.workers.length && !u.wkeys.some(function (k) { return lb.workers.indexOf(k) >= 0; })) return false;
      if (skip !== 'vis' && lb.vis.length && lb.vis.indexOf(u.vis) < 0) return false;
      if (skip !== 'rate' && lb.rate.length && lb.rate.indexOf(u.rate) < 0) return false;
      return true;
    };
    var toggle = function (list, v) { var i = list.indexOf(v); if (i >= 0) list.splice(i, 1); else list.push(v); };
    // Each choice redraws the sidebar and the card, never the page; the box
    // just ticked keeps the focus.
    var refilter = function (focusKey) {
      showing = LIB_PAGE;
      draw();
      if (focusKey) { var el = facets.querySelector('[data-f="' + focusKey + '"]'); if (el) el.focus(); }
    };
    var facetGroup = function (title, entries) {
      if (!entries.length) return null;
      return h('div', { class: 'lb-fgroup', role: 'group', 'aria-label': title }, h('h3', { text: title }), entries.map(function (e) {
        var box = h('input', { type: 'checkbox', checked: e.on, 'data-f': e.f, onchange: function () { e.flip(); refilter(e.f); } });
        return h('label', { class: 'lb-facet' + (e.n ? '' : ' zero') }, box, h('span', { text: e.label }), h('span', { class: 'n', text: String(e.n) }));
      }));
    };
    var draw = function () {
      var words = searchWords();
      if (more) {
        var text = words.join(' ');
        if (text !== asked) {
          asked = text;
          clearTimeout(askTimer);
          if (!text) all = newest;
          else askTimer = setTimeout(function () {
            api('GET', '/api/library?documents=1&limit=' + LIB_MAX + '&q=' + encodeURIComponent(text)).then(function (y) { if (asked === text && Array.isArray(y)) { all = y; draw(); } });
          }, 300);
        }
      }
      if (unitsOf !== all) {
        unitsOf = all;
        units = workGroups(all.slice().sort(function (a, b) { return b.at - a.at; })).map(lbUnit);
      }
      var since = lb.range === 'all' ? 0 : Date.now() - Number(lb.range) * 86400000;
      var base = units.filter(function (u) {
        return u.at >= since && (!words.length || u.items.some(function (x) { return words.every(function (w) { return hayOf(x).indexOf(w) >= 0; }); }));
      });
      var countBy = function (skip, of) { var n = {}; base.forEach(function (u) { if (pass(u, skip, words)) [].concat(of(u)).forEach(function (k) { n[k] = (n[k] || 0) + 1; }); }); return n; };
      var nk = countBy('kind', function (u) { return u.kind; }), nw = countBy('worker', function (u) { return u.wkeys; }), nv = countBy('vis', function (u) { return u.vis; }), nr = countBy('rate', function (u) { return u.rate; });
      var kinds = kindsNow(words);
      var wkeys = Object.keys(nw).concat(lb.workers.filter(function (k) { return !nw[k]; })).filter(function (k) { return nameFor[k]; })
        .sort(function (a, b) { return (nw[b] || 0) - (nw[a] || 0) || nameFor[a].localeCompare(nameFor[b]); });
      var anyRated = units.some(function (u) { return u.rated; });
      var picked = lb.kinds || lb.workers.length || lb.vis.length || lb.rate.length;
      fill(facets, [
        picked ? h('button', { type: 'button', class: 'linkish lb-clear', text: 'Clear filters', onclick: function () { lb.kinds = null; lb.workers = []; lb.vis = []; lb.rate = []; refilter(); } }) : null,
        facetGroup('Kind', LB_KINDS.map(function (k) {
          return { f: 'k:' + k[0], label: k[1], n: nk[k[0]] || 0, on: kinds.indexOf(k[0]) >= 0, flip: function () { lb.kinds = kindsNow(searchWords()).slice(); toggle(lb.kinds, k[0]); } };
        })),
        facetGroup('Worker', wkeys.map(function (k) {
          return { f: k, label: nameFor[k], n: nw[k] || 0, on: lb.workers.indexOf(k) >= 0, flip: function () { toggle(lb.workers, k); } };
        })),
        facetGroup('Shared with', ['org', 'team', 'private'].map(function (v) {
          return { f: 'v:' + v, label: LIB_VIS[v][0], n: nv[v] || 0, on: lb.vis.indexOf(v) >= 0, flip: function () { toggle(lb.vis, v); } };
        })),
        anyRated ? facetGroup('Rating', LB_RATE.map(function (v) {
          return { f: 'r:' + v[0], label: v[1], n: nr[v[0]] || 0, on: lb.rate.indexOf(v[0]) >= 0, flip: function () { toggle(lb.rate, v[0]); } };
        })) : null]);
      var list = base.filter(function (u) { return pass(u, null, words); });
      list.sort(lb.sort === 'old' ? function (a, b) { return a.at - b.at; } : lb.sort === 'long' ? function (a, b) { return (b.took || 0) - (a.took || 0) || b.at - a.at; } : function (a, b) { return b.at - a.at; });
      shownUnits = list;
      // The Rated column only when something in view has been rated.
      var showRated = list.some(function (u) { return u.rated; });
      card.classList.toggle('rated', showRated);
      fill(cols, [h('span', { text: 'Work' }), h('span', { text: 'Ticket' }), h('span', { text: 'Worker' }), h('span', { text: 'Asked by' }), h('span', { class: 'r', text: 'When' }), showRated ? h('span', { class: 'r', text: 'Rated' }) : null]);
      var quickOff = kinds.indexOf('answer') < 0 && nk.answer;
      count.textContent = plural(list.length, 'piece of work', 'pieces of work') + (quickOff ? ' · quick answers hidden' : '');
      var rows = [], budget = showing, placed = 0;
      var put = function (u) { if (budget <= 0) return null; budget--; placed++; return lbRow(u, words, showRated); };
      if (lb.sort === 'long') rows = list.map(put).filter(Boolean);
      else {
        var days = [];
        list.forEach(function (u) {
          var label = dayLabel(u.at), d = days[days.length - 1];
          if (!d || d.label !== label) days.push(d = { label: label, work: [], quick: [] });
          (isQuick(u.g) ? d.quick : d.work).push(u);
        });
        days.forEach(function (d) {
          // One quick answer is just a row; two or more fold into one.
          if (d.quick.length === 1) { d.work.push(d.quick[0]); d.quick = []; d.work.sort(lb.sort === 'old' ? function (a, b) { return a.at - b.at; } : function (a, b) { return b.at - a.at; }); }
          var here = d.work.map(put).filter(Boolean);
          if (d.quick.length && budget > 0) { budget--; placed += d.quick.length; here.push(h('div', { class: 'lb-quick' }, quickAnswersRow('lib ' + d.label, d.quick.map(function (u) { return u.g; })))); }
          if (here.length) rows.push(h('div', { class: 'ib-day lb-day', text: d.label + ' · ' + (d.work.length ? plural(d.work.length, 'piece of work', 'pieces of work') : '') + (d.work.length && d.quick.length ? ', ' : '') + (d.quick.length ? plural(d.quick.length, 'quick answer', 'quick answers') : '') }), here);
        });
      }
      var left = list.length - placed;
      if (!list.length) rows = [h('div', { class: 'empty' }, h('div', { class: 'quote', text: all.length ? 'Nothing matches.' : 'Nothing delivered yet.' }),
        h('p', { text: all.length ? 'Try other words, untick a filter, or look further back.' : 'What workers and teams finish lands here, with where it came from and who can see it.' }),
        all.length && lb.range !== 'all' ? h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn small', text: 'Look at all time', onclick: function () { lb.range = 'all'; fill(rangeSeg, rangeButtons()); refilter(); } })) : null)];
      else if (left > 0) rows.push(h('div', { class: 'libmore' }, h('button', { class: 'btn small', text: 'Show ' + Math.min(LIB_PAGE, left) + ' more', onclick: function () { showing += LIB_PAGE; draw(); } })));
      fill(body, rows);
      fill(foot, [h('span', { text: 'Showing ' + Math.min(placed, list.length) + ' of ' + list.length + (more && !words.length ? ' · the newest ' + LIB_MAX + ' items; search to find older work' : '') }), h('span', { text: 'A team task’s working files stay in its folder.' })]);
    };
    /// A piece of work as one row: what it was and what came of it, its
    /// ticket, who did it, who asked, and when. It opens in place.
    var lbRow = function (u, words, showRated) {
      var x = u.newest, k = u.icon;
      var detail = h('div', { class: 'libopen', hidden: !opened[u.id] });
      var fillDetail = function () { if (!detail.firstChild) detail.appendChild(u.items.length > 1 ? lbSteps(u) : libDetail(x)); };
      var hit = words.length ? u.items.filter(function (y) { return snippetOf(wordsOf(y), words); })[0] : null;
      var snip = hit ? snippetOf(wordsOf(hit), words) : null;
      // What came of it, from what the items carry; nothing made up.
      var out = [];
      if (u.items.some(function (y) { return y.status === 'failed'; })) out.push(h('span', { class: 'tag bad', text: 'Failed' }));
      if (u.items.some(function (y) { return y.status === 'held'; })) out.push(h('span', { class: 'tag need', text: 'Waiting for you' }));
      var prs = [];
      u.items.forEach(function (y) { (y.links || []).forEach(function (l) { var m = /\/pull\/(\d+)/.exec(l); if (m && prs.indexOf(m[1]) < 0) prs.push(m[1]); }); });
      prs.slice(0, 3).forEach(function (n) { out.push(h('span', { class: 'tag go', text: 'PR #' + n })); });
      if (x.kind === 'task' && x.pack && x.pack.files.length) out.push(h('span', { class: 'tag', text: plural(x.pack.files.length, 'deliverable', 'deliverables') }));
      var to = [];
      u.items.forEach(function (y) { (y.deliveredTo || []).forEach(function (d) { if (to.indexOf(d) < 0) to.push(d); }); });
      if (to.length) out.push(h('span', { class: 'tag', text: 'Delivered to ' + to[0] + (to.length > 1 ? ' +' + (to.length - 1) : '') }));
      if (u.vis !== 'private') out.push(h('span', { class: 'badge ' + LIB_VIS[u.vis][1], title: x.visibleTo || '', text: LIB_VIS[u.vis][0] }));
      var trail = null;
      if (u.items.length > 1) {
        var names = [];
        u.steps.forEach(function (y) { var n = stepName(y), last = names[names.length - 1]; if (last && last.name === n) last.times++; else names.push({ name: n, times: 1 }); });
        trail = h('span', { class: 'came-path lb-trail' }, names.map(function (n, i) { return h('span', { class: i === names.length - 1 ? 'came-last' : null, text: n.name + (n.times > 1 ? ' ×' + n.times : '') }); }));
      } else if (!u.ask) {
        // The worker has its own column, so a run says its playbook and how
        // it started, a trigger just its name.
        var src = libSource(x), o = libOrigin(x);
        var rest = o.kind === 'run' ? [o.flowName, src[2]] : o.kind === 'event' ? [src[1]] : [src[1], src[2]];
        trail = h('span', { class: 'lb-trail' }, h('span', { class: 'libtag ' + k[1], text: src[0] }), ' ', rest.filter(Boolean).join(' · '));
      }
      var w0 = u.workers[0];
      var row = h('button', { type: 'button', class: 'lb-row', 'aria-expanded': opened[u.id] ? 'true' : 'false', onclick: function () {
        opened[u.id] = !opened[u.id];
        detail.hidden = !opened[u.id];
        row.setAttribute('aria-expanded', opened[u.id] ? 'true' : 'false');
        if (opened[u.id]) fillDetail();
      } },
        h('span', { class: 'lb-work' },
          h('span', { class: 'kpi-ic libkind ' + k[1], title: k[2], 'aria-label': k[2] }, icon(k[0], 15)),
          h('span', { class: 'lb-main' },
            marked(u.title, words, h('span', { class: 'lb-title' })),
            u.ask ? marked('“' + u.ask + '”', words, h('span', { class: 'lb-ask' })) : null,
            snip ? h('span', { class: 'libsnip' }, h('span', { class: 'libwhere', text: 'In what it delivered' }), marked(snip, words, h('span'))) : null,
            out.length || trail || u.key ? h('span', { class: 'lb-out' + (out.length || trail ? '' : ' lb-mobonly') }, u.key ? h('span', { class: 'lb-kmob', text: u.key }) : null, out, trail) : null)),
        h('span', { class: 'lb-key' + (u.key ? '' : ' none'), text: u.key || '—' }),
        w0 ? h('span', { class: 'lb-who' }, avatar(w0.id, w0.name, 'xs'), h('span', { text: w0.name + (u.workers.length > 1 ? ' +' + (u.workers.length - 1) : ''), title: u.workers.map(function (w) { return w.name; }).join(', ') })) : h('span', { class: 'lb-who faint', text: '—' }),
        h('span', { class: 'lb-who lb-asker' }, u.asker ? u.asker.el : h('span', { class: 'faint', text: '—' })),
        h('span', { class: 'lb-when' }, ago(u.at), u.took != null ? h('span', { class: 'faint', text: 'took ' + took(u.took) }) : null),
        showRated ? h('span', { class: 'librate lb-rate' + (u.rated ? u.rated.useful ? ' yes' : ' no' : ''), text: u.rated ? (u.rated.useful ? 'Useful' : 'Not useful') : '' }) : null);
      if (opened[u.id]) fillDetail();
      return h('div', null, row, detail);
    };
    /// A piece of work opened: its steps in the order they started, each
    /// opening on what it delivered, rating and all.
    var lbSteps = function (u) {
      return h('div', { class: 'lb-steps' }, u.steps.map(function (x) {
        var d = h('div', { class: 'lb-stepopen', hidden: !opened[x.id] });
        if (opened[x.id]) d.appendChild(libDetail(x));
        var b = h('button', { type: 'button', class: 'lb-step', 'aria-expanded': opened[x.id] ? 'true' : 'false', onclick: function () {
          opened[x.id] = !opened[x.id];
          d.hidden = !opened[x.id];
          b.setAttribute('aria-expanded', opened[x.id] ? 'true' : 'false');
          if (opened[x.id] && !d.firstChild) d.appendChild(libDetail(x));
        } },
          h('span', { class: 'lb-stepat', text: clock(startOf(x)) }),
          h('span', { class: 'libtag ' + (LIB_KIND[x.kind] || ['', ''])[1], text: stepName(x) }),
          h('span', { class: 'lb-steptitle', text: lbClean(nameOf(x)) }),
          h('span', { class: 'faint', text: x.kind !== 'event' && x.minutes != null ? 'took ' + took(x.minutes * 60000) : '' }));
        return h('div', null, b, d);
      }), h('p', { class: 'lb-span faint', text: 'Started ' + clock(u.began) + ' · finished ' + clock(u.ended) + ' · ' + took(u.ended - u.began) + ' start to finish' }));
    };
    var libDetail = function (x) {
      var o = libOrigin(x);
      var out = h('div', { 'aria-live': 'polite' });
      var reader = function () {
        var words = searchWords();
        openReader(x.title, libSource(x).filter(Boolean).join(' · '), function (put) {
          var show = function (text, extra) {
            var doc = text ? md(text) : h('p', { class: 'muted', text: 'Nothing written.' });
            var hits = markIn(doc, words), at = 0;
            var go_ = function (d) {
              if (!hits.length) return;
              hits[at].classList.remove('on'); at = (at + d + hits.length) % hits.length; hits[at].classList.add('on');
              hits[at].scrollIntoView({ behavior: 'smooth', block: 'center' }); count.textContent = (at + 1) + ' of ' + hits.length;
            };
            var count = h('span', { text: hits.length ? '1 of ' + hits.length : '' });
            var bar = words.length ? h('div', { class: 'findbar' }, icon('search', 14), h('span', { text: '“' + words.join(' ') + '”' }),
              hits.length ? [count, h('button', { class: 'btn small icon', 'aria-label': 'Previous match', onclick: function () { go_(-1); } }, '↑'), h('button', { class: 'btn small icon', 'aria-label': 'Next match', onclick: function () { go_(1); } }, '↓')]
                : h('span', { class: 'faint', text: 'Not in this text; it matched ' + (x.title.toLowerCase().indexOf(words[0]) >= 0 ? 'the title' : 'where it came from') + '.' })) : null;
            put([bar].concat(extra || [], [doc]));
            if (hits.length) setTimeout(function () { hits[0].classList.add('on'); hits[0].scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
          };
          api('GET', '/api/library/' + encodeURIComponent(x.id)).then(function (y) {
            var it = y.ok === false ? x : y.item;
            show(it.body, [y.ok === false ? msg(y) : null, x.runId ? runFiles(x.runId, [x.workerName, x.title].join(' · ')) : null]);
          }, function () { show(x.body); });
        }, 'read/' + encodeURIComponent(x.id));
      };
      var rate = x.kind === 'answer' || x.kind === 'task' || x.kind === 'document' || x.status !== 'delivered' ? null : h('span', { class: 'row', style: 'gap:6px;margin-left:auto' }, h('span', { class: 'faint', text: 'Useful?' }),
        [true, false].map(function (useful) {
          return h('button', { class: 'btn small icon', 'aria-label': useful ? 'Useful' : 'Not useful', 'aria-pressed': x.rating && x.rating.useful === useful ? 'true' : 'false', onclick: function () {
            var path = x.kind === 'event' ? '/api/library/' + encodeURIComponent(x.id) + '/rate' : '/api/rate';
            api('POST', path, x.kind === 'event' ? { useful: useful } : { entryId: x.id, useful: useful }).then(function (y) {
              out.replaceChildren(msg(y, useful ? 'Marked useful. It leans that way next time.' : 'Noted.'));
              if (y.ok !== false) { x.rating = { useful: useful, by: state.me.name }; draw(); }
              if (y.ok === false || useful) return;
              // Not useful: ask why. Its next run, and Review its work, read this.
              var why = h('input', { type: 'text', placeholder: 'What was wrong with it? (optional)', 'aria-label': 'What was wrong with it', style: 'flex:1;min-width:220px' });
              var send = function () {
                if (!why.value.trim()) return;
                api('POST', path, x.kind === 'event' ? { useful: false, note: why.value.trim() } : { entryId: x.id, useful: false, note: why.value.trim() }).then(function (z) {
                  out.replaceChildren(msg(z, 'Thanks. It’s on its Tuning tab, and its next review reads it.'));
                });
              };
              why.onkeydown = function (e) { if (e.key === 'Enter') send(); };
              out.replaceChildren(h('div', { class: 'row', style: 'gap:8px;margin-top:8px' }, why, h('button', { class: 'btn small', text: 'Send', onclick: send })));
              why.focus();
            });
          } }, icon(useful ? 'up' : 'down', 15));
        }));
      var preview = isPage(x) ? (pageOf(x) || { text: '' }).text.slice(0, 280) + ((pageOf(x) || { text: '' }).text.length > 280 ? '…' : '') : x.body ? previewOf(x.body) : '';
      var parts = [];
      if (x.error) parts.push(h('div', { class: 'msg err', text: x.error }));
      if (preview && preview !== x.title) parts.push(h('p', { class: 'libsum', text: preview }));
      if (x.kind === 'task') {
        var files = (x.pack && x.pack.files) || [];
        parts.push(h('div', { class: 'label', text: 'What the team delivered' }),
          files.length ? h('div', { class: 'libfiles' }, files.map(function (f) {
            var name = typeof f === 'string' ? f : f.name;
            return h('button', { class: 'libfile', onclick: function () { go('teamfiles', { taskId: o.taskId, teamFilePick: name }); } },
              h('span', { class: 'ftype', text: (/\.([a-z0-9]+)$/i.exec(name) || [0, 'file'])[1].toUpperCase().slice(0, 4) }), h('code', { text: name }),
              f.writtenBy ? h('span', { class: 'faint', text: f.writtenBy }) : null, h('span', { class: 'go-link', text: 'Read' }));
          })) : h('p', { class: 'muted', text: 'Its summary is the delivery.' }),
          h('div', { class: 'row' },
            h('button', { class: 'btn small go', text: 'Open the task', onclick: function () { openTask(o.taskId); } }),
            x.workingFiles ? h('button', { class: 'btn small', text: 'Open its folder · ' + plural(x.workingFiles, 'working file', 'working files'), onclick: function () { go('teamfiles', { taskId: o.taskId }); } }) : null,
            x.body ? h('button', { class: 'btn small quiet', text: 'Read the summary', onclick: reader }) : null));
      } else if (x.kind === 'file' || x.kind === 'document') {
        var fname = (x.source && x.source.file) || x.title;
        parts.push(h('div', { class: 'row' },
          h('button', { class: 'btn small go', text: 'Read it', onclick: function () { go('teamfiles', { taskId: o.taskId, teamFilePick: fname }); } }),
          o.taskId ? h('button', { class: 'btn small', text: 'Open the task it came from', onclick: function () { openTask(o.taskId); } }) : null, rate));
      } else if (x.kind === 'answer') {
        parts.push(h('div', { class: 'row' },
          h('button', { class: 'btn small go', text: 'Read the answer', onclick: reader }),
          h('button', { class: 'btn small', text: 'Open the conversation', onclick: function () { openWorker(x.workerId); } })));
      } else {
        parts.push(h('div', { class: 'row' },
          x.body ? h('button', { class: 'btn small go', text: 'Read', onclick: reader }) : null,
          x.runId ? h('button', { class: 'btn small', text: 'See the run', onclick: function () { openRun(x.runId); } }) : null,
          x.source && x.source.url ? h('a', { class: 'btn small quiet', href: x.source.url, target: '_blank', rel: 'noopener', text: 'What set it off ↗' }) : null,
          (x.links || []).slice(0, 4).map(function (l) {
            var label = /\/pull\/\d+/.test(l) ? 'PR #' + l.split('/pull/')[1].split(/[/?#]/)[0] : /docs\.google|notion\.so|confluence/.test(l) ? 'Doc' : l.replace(/^https?:\/\//, '').split('/')[0];
            return h('a', { class: 'btn small quiet', href: l, target: '_blank', rel: 'noopener', text: label + ' ↗' });
          }), rate));
        if (x.deliveredTo && x.deliveredTo.length) parts.push(h('span', { class: 'faint', text: 'Delivered to ' + x.deliveredTo.join(', ') }));
      }
      parts.push(h('span', { class: 'faint', text: 'Who can see it: ' + (x.visibleTo || LIB_VIS[x.visibility || 'private'][0]) }), out);
      return h('div', { class: 'stack', style: 'gap:10px' }, parts);
    };
    var rangeButtons = function () {
      return LB_RANGE.map(function (o) {
        return h('button', { type: 'button', 'aria-pressed': lb.range === o[0] ? 'true' : 'false', onclick: function () { lb.range = o[0]; pressSeg(this); refilter(); } }, o[1]);
      });
    };
    var rangeSeg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Range' }, rangeButtons());
    var sortSel = h('select', { 'aria-label': 'Sort', onchange: function () { lb.sort = sortSel.value; refilter(); } },
      LB_SORT.map(function (o) { return h('option', { value: o[0], text: o[1], selected: lb.sort === o[0] }); }));
    var typing = null;
    q.oninput = function () { lb.q = q.value; clearTimeout(typing); typing = setTimeout(function () { refilter(); }, 120); };
    // What's in view, a row per piece of work, for a spreadsheet.
    var exportCsv = function () {
      var rows = [['When', 'Work', 'Ticket', 'Kind', 'Worker', 'Asked by', 'Took (min)', 'Shared with', 'Rated', 'Updates']].concat(shownUnits.map(function (u) {
        return [new Date(u.at).toISOString(), u.title, u.key || '', (LB_KINDS.filter(function (k) { return k[0] === u.kind; })[0] || ['', ''])[1], u.workers.map(function (w) { return w.name; }).join('; '),
          u.asker ? u.asker.text : '', u.took != null ? Math.round(u.took / 60000) : '', LIB_VIS[u.vis][0], u.rated ? (u.rated.useful ? 'Useful' : 'Not useful') : '', u.items.length];
      })).map(function (row) { return row.map(csvCell).join(','); }).join('\n');
      var a = h('a', { href: URL.createObjectURL(new Blob([rows], { type: 'text/csv' })), download: 'library-' + (lb.range === 'all' ? 'all' : lb.range + 'd') + '.csv' });
      document.body.appendChild(a); a.click(); a.remove();
    };
    draw();
    append(card, [h('div', { class: 'lb-head' }, rangeSeg, count, sortSel), cols, body, foot]);
    return [h('header', { class: 'page-head' },
        h('div', null, h('div', { class: 'eyebrow', text: 'Workspace' }), h('h1', { class: 'page-title', text: 'Library' }),
          h('p', { class: 'page-sub', text: 'Everything your workers and teams delivered that you’re allowed to see, grouped by the piece of work it belongs to.' })),
        h('div', { class: 'lb-tools' }, h('label', { class: 'search lib-search' }, icon('search', 15), q), h('button', { type: 'button', class: 'btn', text: 'Export CSV', onclick: exportCsv }))),
      h('div', { class: 'lb' }, facets, card)];
  });
}

