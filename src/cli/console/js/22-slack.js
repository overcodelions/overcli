// ---- slack -----------------------------------------------------------

/// What people asked overgo in Slack, what came of each, and the thread
/// as it stands in Slack: the list beside the open thread. Looks again
/// every few seconds while open: new questions arrive, and the open
/// thread shows replies as they're posted.
function viewSlack() {
  var admin = !!(state.me && state.me.admin);
  var sub = admin
    ? 'Every question asked of overgo in Slack, who picked it up, and the thread as it stands.'
    : 'What you asked overgo in Slack, who picked it up, and the thread as it stands.';
  // How many are on screen: each look re-reads exactly those, so the
  // newest rise to the top without the page growing on its own.
  var shown = 25;
  var convs = [];
  var picked = null;
  var filter = 'all';
  var query = '';
  var rows = {};
  var thread = slackThread();
  var list = h('ul', { class: 'sl-list', 'aria-label': 'Conversations' });
  var chips = h('div', { class: 'sl-filters', role: 'group', 'aria-label': 'Filter by outcome' });
  var find = h('input', { type: 'search', placeholder: 'Search questions', 'aria-label': 'Search questions' });
  find.oninput = function () { query = find.value.trim().toLowerCase(); draw(); };
  var more = h('button', { class: 'btn quiet', text: 'Show older', hidden: true });
  more.onclick = function () {
    shown += 25;
    var restore = busy(more, 'Loading…');
    put().then(restore);
  };
  var pick = function (c, jump) {
    picked = c.key;
    draw();
    thread.show(c);
    if (jump && window.matchMedia('(max-width: 880px)').matches) thread.node.scrollIntoView({ block: 'start' });
  };
  var row = function (c) {
    var on = c.key === picked;
    var fresh = c.lastAt > Date.now() - 10 * 60000;
    var sig = c.lastAt + '|' + (c.outcome || '') + '|' + on + '|' + fresh + '|' + ago(c.lastAt);
    var r = rows[c.key];
    if (r && r.sig === sig) return r.node;
    var node = h('li', null, h('button', { class: 'sl-row', 'aria-current': on ? 'true' : null, onclick: function () { pick(c, true); } },
      h('span', { class: 'sl-q', text: c.text }),
      h('span', { class: 'sl-ago', text: ago(c.lastAt) }),
      h('span', { class: 'sl-meta' }, slackOutcome(c), h('span', { text: (admin ? c.by + ' · ' : '') + (c.dm ? 'DM' : 'channel') })),
      fresh ? h('span', { class: 'sl-new', title: 'Active in the last 10 minutes' }) : h('span')));
    rows[c.key] = { node: node, sig: sig };
    return node;
  };
  var draw = function () {
    fill(chips, SLACK_FILTERS.map(function (f) {
      var n = f[0] === 'all' ? convs.length : convs.filter(function (c) { return slackTone(c).group === f[0]; }).length;
      if (!n && f[0] !== 'all' && filter !== f[0]) return null;
      return h('button', { class: 'sl-chip', 'aria-pressed': filter === f[0] ? 'true' : 'false', onclick: function () { filter = f[0]; draw(); } },
        f[1], h('span', { class: 'n', text: String(n) }));
    }));
    var day = null;
    var out = [];
    convs.forEach(function (c) {
      if (filter !== 'all' && slackTone(c).group !== filter) return;
      if (query && (c.text + ' ' + c.by + ' ' + (c.outcome || '')).toLowerCase().indexOf(query) < 0) return;
      var d = dayLabel(c.lastAt);
      if (d !== day) out.push(h('li', { class: 'sl-day', text: day = d }));
      out.push(row(c));
    });
    fill(list, out.length ? out : h('li', { class: 'muted sl-none', text: 'Nothing matches.' }));
  };
  var put = function () {
    return api('GET', '/api/slack/conversations?limit=' + shown).then(function (r) {
      if (r.ok === false) { fill(list, h('li', null, msg(r))); more.hidden = true; return; }
      more.hidden = !r.more;
      convs = r.conversations;
      var c = convs.filter(function (x) { return x.key === picked; })[0];
      if (!c && !picked && convs.length) return pick(convs[0]);
      draw();
      if (c) thread.show(c);
    });
  };
  return put().then(function () {
    var usage = h('button', { class: 'btn small', onclick: function () { state.reportView = 'slack'; go('reports'); } }, icon('chart', 16), 'Usage');
    if (!convs.length) return [head('Slack', sub, usage), h('p', { class: 'muted', text: 'Nothing asked in Slack yet. DM overgo, or mention it in a channel.' })];
    var id = setInterval(function () {
      if (!list.isConnected) { clearInterval(id); return; }
      put();
      thread.reload();
    }, 8000);
    return [head('Slack', sub, usage),
      h('div', { class: 'sl-split' },
        h('section', { class: 'sl-side', 'aria-label': 'Questions' },
          h('div', { class: 'sl-tools' }, h('label', { class: 'search sl-find' }, icon('search', 14), find), chips),
          list,
          h('div', { class: 'sl-more' }, more)),
        thread.node)];
  });
}

var SLACK_FILTERS = [['all', 'All'], ['worker', 'With a worker'], ['team', 'With a team'], ['answered', 'Answered'], ['needs', 'Needs someone']];

/// How a conversation went, as a colour, the filter it falls under, and
/// the initial on its badge.
function slackTone(c) {
  var initial = c.who ? c.who.charAt(0).toUpperCase() : 'o';
  if (c.kind === 'answered' || c.kind === 'offered') return { tone: 'ok', group: 'answered', initial: 'o' };
  if (c.kind === 'handed') return { tone: c.team ? 'info' : 'violet', group: c.team ? 'team' : 'worker', initial: initial };
  if (c.kind) return { tone: 'need', group: 'needs', initial: c.who ? initial : '?' };
  return { tone: '', group: 'other', initial: initial };
}

function slackOutcome(c, big) {
  var t = slackTone(c);
  return h('span', { class: 'sl-out ' + t.tone + (big ? ' big' : '') },
    h('span', { class: 'sl-badge', 'aria-hidden': 'true', text: t.initial }), h('span', { class: 'sl-out-word', text: c.outcome || 'Answered in the thread' }));
}

function dayLabel(ms) {
  var d = new Date(ms), now = new Date();
  var days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: days < 7 ? 'long' : undefined, month: 'short', day: 'numeric' });
}

/// The open conversation: who asked what, what came of it, and its thread
/// read from Slack.
function slackThread() {
  var top = h('div', { class: 'sl-pane-head' });
  var body = h('div', { class: 'sl-pane-body' });
  var node = h('section', { class: 'sl-pane', 'aria-label': 'Thread' }, top, body,
    h('div', { class: 'sl-pane-foot' }, h('div', { class: 'sl-col sl-live-line' }, h('span', { class: 'sl-live', 'aria-hidden': 'true' }), 'Live: new replies in Slack show up here as they’re posted.')));
  var cur = null;
  var sig = '';
  var reading = false;
  var load = function () {
    if (!cur || reading) return;
    var key = cur.key;
    reading = true;
    api('GET', '/api/slack/conversations/' + encodeURIComponent(key)).then(function (t) {
      reading = false;
      if (!cur || cur.key !== key) return load();
      if (t.ok === false) { fill(body, msg(t)); return; }
      // The whole conversation, the question first, as it reads in Slack:
      // with only the heading, the answer seemed to start from nowhere. A
      // run from one sender reads as one message, named once.
      var ms = t.messages;
      var prev = null;
      fill(body, h('div', { class: 'sl-thread sl-col' }, ms.map(function (m) {
        var after = prev;
        prev = m;
        // overgo's housekeeping, quietly; answers and questions in full.
        if (m.note) return h('div', { class: 'sl-note' }, md(m.text));
        var cls = 'sl-msg' + (m.bot ? ' bot' : '') + (m.bot && m.from === 'overgo' ? ' go' : '');
        if (after && !after.note && after.from === m.from && m.at - after.at < 5 * 60000) return h('div', { class: cls + ' cont' }, h('span'), md(m.text));
        return h('div', { class: cls },
          h('span', { class: 'sl-av', 'aria-hidden': 'true', text: (m.from || '?').charAt(0).toUpperCase() }),
          h('div', { style: 'min-width:0' },
            h('div', { class: 'sl-who' }, h('b', { text: m.from }), h('span', { text: clock(m.at) })),
            md(m.text)));
      })));
    });
  };
  return {
    node: node,
    reload: load,
    show: function (c) {
      var s = c.key + '|' + c.lastAt + '|' + (c.outcome || '') + '|' + ago(c.at) + '|' + ago(c.lastAt);
      if (s === sig) return;
      var moved = !cur || cur.key !== c.key;
      cur = c;
      sig = s;
      fill(top, h('div', { class: 'sl-col' },
        h('div', { class: 'sl-pane-meta' }, h('b', { text: c.by }), ' · asked ' + ago(c.at) + (c.dm ? ' in a DM' : ' in a channel') + (c.lastAt > c.at + 60000 ? ' · last activity ' + ago(c.lastAt) : '')),
        h('h2', { class: 'sl-pane-q', text: c.text, title: c.text }),
        h('div', { class: 'row', style: 'gap:14px;flex-wrap:wrap' }, slackOutcome(c, true),
          c.url ? h('a', { class: 'linkish', href: c.url.indexOf('#') >= 0 ? c.url.slice(c.url.indexOf('#')) : c.url, text: 'Open it' }) : null)));
      if (moved) { fill(body, thinking('Reading the thread from Slack…')); load(); }
    }
  };
}

