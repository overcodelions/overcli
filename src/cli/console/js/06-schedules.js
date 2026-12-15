// ---- schedules ---------------------------------------------------------

var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/// A schedule picker in plain choices. Returns the node and a reader for the
/// trigger it describes (null is "when asked"). A cron schedule set by hand
/// in the app is kept as it is unless someone picks something else.
function scheduleEditor(cadence) {
  var mode = 'asked', time = '09:00', day = 1, hours = 4, start = '08:00', end = '18:00', hourDays = 'all';
  var keep = null;
  if (cadence && cadence.kind === 'daily') {
    time = cadence.time;
    var d = cadence.days || [];
    mode = !d.length || d.length === 7 ? 'daily' : d.length === 5 && d.join() === '1,2,3,4,5' ? 'weekdays' : d.length === 1 ? 'weekly' : 'daily';
    if (d.length === 1) day = d[0];
  } else if (cadence && cadence.kind === 'interval') {
    var hd = cadence.days || [];
    // Days this editor can't show (Mon, Wed, Fri) stay as the app set them.
    if (hd.length && hd.length !== 7 && hd.join() !== '1,2,3,4,5') { mode = 'keep'; keep = cadence; }
    else {
      mode = 'hours'; hours = Math.max(1, Math.round(cadence.everyMinutes / 60));
      if (hd.length === 5) hourDays = 'weekdays';
      if (cadence.window) { start = cadence.window.start; end = cadence.window.end; }
    }
  } else if (cadence) { mode = 'keep'; keep = cadence; }
  var modeSel = h('select', { 'aria-label': 'How often' },
    keep ? h('option', { value: 'keep', text: 'As set in the app', selected: true }) : null,
    [['asked', 'When asked'], ['daily', 'Every day'], ['weekdays', 'Weekdays'], ['weekly', 'Once a week'], ['hours', 'Every few hours']].map(function (o) {
      return h('option', { value: o[0], text: o[1], selected: mode === o[0] });
    }));
  var timeIn = h('input', { type: 'time', value: time, 'aria-label': 'At', style: 'width:130px' });
  var daySel = h('select', { 'aria-label': 'On', style: 'width:auto' }, DAY_NAMES.map(function (n, i) { return h('option', { value: String(i), text: n, selected: i === day }); }));
  var hoursSel = h('select', { 'aria-label': 'Every', style: 'width:auto' }, [1, 2, 3, 4, 6, 12].map(function (n) { return h('option', { value: String(n), text: plural(n, 'hour', 'hours'), selected: n === hours }); }));
  var hourDaysSel = h('select', { 'aria-label': 'Which days', style: 'width:auto' }, [['all', 'every day'], ['weekdays', 'weekdays']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: o[0] === hourDays }); }));
  var startIn = h('input', { type: 'time', value: start, 'aria-label': 'From', style: 'width:120px' });
  var endIn = h('input', { type: 'time', value: end, 'aria-label': 'Until', style: 'width:120px' });
  var at = h('span', { class: 'row' }, h('span', { class: 'faint', text: 'at' }), timeIn);
  var on = h('span', { class: 'row' }, h('span', { class: 'faint', text: 'on' }), daySel);
  var every = h('span', { class: 'row' }, h('span', { class: 'faint', text: 'every' }), hoursSel, h('span', { class: 'faint', text: 'from' }), startIn, h('span', { class: 'faint', text: 'to' }), endIn, hourDaysSel);
  var hint = h('span', { class: 'faint' });
  var sync = function () {
    var m = modeSel.value;
    var show = function (el, yes) { el.style.display = yes ? '' : 'none'; };
    show(at, m === 'daily' || m === 'weekdays' || m === 'weekly');
    show(on, m === 'weekly');
    show(every, m === 'hours');
    hint.textContent = m === 'asked' ? 'It works only when someone asks it.' : m === 'keep' ? 'A custom schedule set in the overcli app.' : 'In ' + (state.me && state.me.timezone ? state.me.timezone : 'the server’s time zone') + '.';
  };
  modeSel.onchange = sync;
  sync();
  return {
    node: h('div', { class: 'row', style: 'gap:10px' }, h('span', { style: 'width:auto' }, modeSel), at, on, every, hint),
    value: function () {
      var m = modeSel.value;
      if (m === 'keep') return keep;
      if (m === 'asked') return null;
      if (m === 'daily') return { kind: 'daily', time: timeIn.value || '09:00' };
      if (m === 'weekdays') return { kind: 'daily', time: timeIn.value || '09:00', days: [1, 2, 3, 4, 5] };
      if (m === 'weekly') return { kind: 'daily', time: timeIn.value || '09:00', days: [Number(daySel.value)] };
      var iv = { kind: 'interval', everyMinutes: Number(hoursSel.value) * 60, window: { start: startIn.value || '08:00', end: endIn.value || '18:00' } };
      if (hourDaysSel.value === 'weekdays') iv.days = [1, 2, 3, 4, 5];
      return iv;
    }
  };
}

function proposalCard(b, after) {
  var card = h('article', { class: 'panel ask need' });
  var out = h('div');
  var boxes = b.items.map(function (it) {
    var box = h('input', { type: 'checkbox', checked: true, 'aria-label': it.title });
    return { it: it, box: box, row: h('label', { class: 'toggle', style: 'padding:8px 0;border-top:1px solid var(--line)' }, box,
      h('span', null, h('span', { class: 'serif', style: 'font-size:16px', text: it.title }), it.detail ? h('span', { class: 'faint', style: 'display:block', text: it.detail }) : null)) };
  });
  var go_ = h('button', { class: 'btn go', text: b.items.length === 1 ? 'Start it' : 'Start the ticked' });
  var skip = h('button', { class: 'btn', text: 'Skip today' });
  var decide = function (body, okText) {
    go_.disabled = skip.disabled = true;
    api('POST', '/api/proposals/' + encodeURIComponent(b.batchId), body).then(function (x) {
      out.textContent = '';
      out.appendChild(msg(x, okText(x)));
      if (x.ok === false) { go_.disabled = skip.disabled = false; return; }
      card.classList.remove('need'); card.classList.add('done'); refreshCounts();
      if (typeof after === 'function') after(x);
    });
  };
  go_.onclick = function () {
    var yes = boxes.filter(function (x) { return x.box.checked; }).map(function (x) { return x.it.candidateId; });
    var no = boxes.filter(function (x) { return !x.box.checked; }).map(function (x) { return x.it.candidateId; });
    if (!yes.length) { decide({ approve: [], skip: no }, function () { return 'Skipped.'; }); return; }
    decide({ approve: no.length ? yes : 'all', skip: no }, function (x) { return 'Approved. ' + plural(x.queued || 0, 'piece of work', 'pieces of work') + ' started' + (x.skipped ? ', ' + x.skipped + ' skipped' : '') + '.'; });
  };
  skip.onclick = function () { decide({ approve: [], skip: b.items.map(function (i) { return i.candidateId; }) }, function () { return 'Skipped.'; }); };
  append(card, [avatar(b.workerId, b.workerName, 'm'), h('div', { class: 'ask-body' },
    h('div', { class: 'ask-head' },
      h('button', { class: 'linkish ask-name', style: 'color:var(--ink);font-size:19px', text: b.workerName, onclick: function () { openWorker(b.workerId); } }),
      h('span', { class: 'tag need', text: 'Proposes ' + plural(b.items.length, 'thing', 'things') }),
      h('span', { class: 'faint', text: (b.task === 'errand' ? 'From an errand, ' : 'From its scheduled run, ') + ago(b.at) })),
    h('p', { class: 'muted', style: 'font-size:13.5px', text: 'It is on probation, so nothing starts until you say. Untick what you don’t want.' }),
    h('div', null, boxes.map(function (x) { return x.row; })),
    h('div', { class: 'row' }, go_, skip), out)]);
  return card;
}

