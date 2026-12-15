// ---- the chrome's context ---------------------------------------------
//
// The top row always holds the sections, so the way around never moves.
// Inside one thing (a worker, its run, a team) a second row names it and
// holds its own tabs. A page with a path but no tabs gets the row for the
// path alone, the org's pages get tabs for each other, and any other section
// page has no row.
var chromeCtx = null;
function ctxKey() {
  return state.tab === 'worker' ? 'w:' + state.workerId : state.tab === 'run' ? 'r:' + state.runId : state.tab === 'team' ? 't:' + state.teamId : state.tab === 'process' ? 'p:' + state.processId + '|' + (state.processItem || '') : 'h:' + state.tab + '|' + hashFor();
}
/// A view inside one thing names it: crumbs [[label, onclick], …, [label]]
/// and its tabs [{ id, label, count }], the open one from current().
function setChrome(crumbs, tabs, current, pick, label) {
  // A page still loading when you left finishes anyway: its row isn't the
  // one for where you are now. Its first crumb names the section it's in.
  var active = navFor(state.tab);
  var section = sectionItems().concat(adminItems()).filter(function (t) { return t.label === crumbs[0][0]; })[0];
  if (section && section.id !== active) return;
  chromeCtx = { key: ctxKey(), crumbs: crumbs, tabs: tabs, current: current, pick: pick, label: label };
  syncChromeRow();
}
function liveCtx() { return chromeCtx && chromeCtx.key && chromeCtx.key === ctxKey() ? chromeCtx : null; }
function syncChromeRow() {
  var row = document.querySelector('.chrome .topnav');
  if (row) {
    var next = chromeRow();
    row.replaceWith(next);
    // A new row starts scrolled to its beginning: on a phone that would
    // hide the tab just picked.
    // Its own buttons only: the name before them is marked current too.
    var on = next.querySelector(':scope > button[aria-current="page"]');
    if (on) next.scrollLeft = tabScroll(next.scrollLeft, next.getBoundingClientRect(), on.getBoundingClientRect());
  }
  syncChromeHeight();
}
/// Where to scroll a row to bring a tab to its middle. Unchanged if it's in view.
function tabScroll(left, row, tab) {
  if (tab.left >= row.left && tab.right <= row.right) return left;
  return Math.max(0, left + (tab.left + tab.right) / 2 - (row.left + row.right) / 2);
}
// Pinned things sit under the chrome, whichever rows it has right now.
function syncChromeHeight() {
  var el = /** @type {HTMLElement} */ (document.querySelector('.chrome'));
  if (el && window.getComputedStyle(el).position === 'sticky') document.documentElement.style.setProperty('--chrome-h', el.offsetHeight + 'px');
}
/// The first crumb is the section, which the top row already shows.
function crumbsBelow(crumbs) { return crumbs.length > 1 ? crumbs.slice(1) : crumbs; }
function chromeCrumbs(x) {
  var shown = crumbsBelow(x.crumbs);
  return shown.map(function (c, i) {
    var last = i === shown.length - 1;
    return [i ? h('span', { class: 'brand-slash', 'aria-hidden': 'true', text: '/' }) : null,
      last || !c[1] ? h('span', { class: 'crumb', 'aria-current': last ? 'page' : null, text: c[0] }) : h('button', { class: 'crumb crumb-link', text: c[0], onclick: c[1] })];
  });
}
// Pages that fill the second row once they've loaded: it holds its place
// meanwhile, so the page doesn't jump when the row arrives.
var AWAITS_ROW = { worker: 1, run: 1, team: 1, process: 1, processedit: 1 };
function chromeRow() {
  // The org's own pages: each other's tabs, whatever a page says it's inside.
  var org = adminItems(), active = navFor(state.tab);
  if (org.some(function (t) { return t.id === active; })) {
    return h('nav', { class: 'topnav ctx', 'aria-label': 'Organization' }, org.map(function (t) {
      return h('button', { 'aria-current': active === t.id ? 'page' : null, onclick: function () { go(t.id); } }, icon(t.icon), t.label, navBadges(t));
    }));
  }
  var x = liveCtx();
  if (!x) return h('div', { class: 'topnav ctx', hidden: !AWAITS_ROW[state.tab] });
  var on = x.tabs ? x.current() : null;
  return h('nav', { class: 'topnav ctx', 'aria-label': x.label || 'Where you are' },
    h('div', { class: 'ctx-where' + (x.tabs ? ' has-tabs' : '') }, chromeCrumbs(x)),
    (x.tabs || []).map(function (t, i, all) {
      // A tab that starts a group (a worker's Work, Setup) gets its label,
      // and a rule before it when a group came first.
      var starts = t.group && (!i || all[i - 1].group !== t.group);
      return [starts && i ? h('span', { class: 'tab-rule', 'aria-hidden': 'true' }) : null,
        starts ? h('span', { class: 'tab-group', 'aria-hidden': 'true', text: t.group }) : null,
        h('button', { 'aria-current': on === t.id ? 'page' : null, onclick: function () { x.pick(t.id); } },
          t.icon ? icon(t.icon) : null, t.label, t.count ? h('span', { class: 'total', text: String(t.count) }) : null)];
    }));
}
/// The day's sections, then Admin's: tabs() has them split by a 'sep'.
function sectionItems() { var t = tabs(), at = t.indexOf('sep'); return at < 0 ? t : t.slice(0, at); }
function adminItems() { var t = tabs(), at = t.indexOf('sep'); return at < 0 ? [] : t.slice(at + 2); }
function navBadges(t) {
  return [t.count ? h('span', { class: 'count', 'data-count': t.count, hidden: !state.counts[t.count], text: state.counts[t.count] ? String(state.counts[t.count]) : '' }) : null,
    t.total ? h('span', { class: 'total', 'data-total': t.total, hidden: !(state.totals || {})[t.total], text: String((state.totals || {})[t.total] || '') }) : null,
    t.issue ? h('span', { class: 'issue', 'data-issue': t.issue, hidden: !state.counts[t.issue], text: state.counts[t.issue] ? plural(state.counts[t.issue], 'issue', 'issues') : '' }) : null];
}
/// The top row's sections, marked by what's open even inside a worker.
function sectionNav() {
  var active = navFor(state.tab);
  return h('nav', { class: 'topsec', 'aria-label': 'Sections' }, sectionItems().map(function (t) {
    return h('button', { 'aria-current': active === t.id ? 'page' : null, onclick: function () { go(t.id); } }, t.label, navBadges(t));
  }));
}
/// A button that opens a list of sections, with the same live counts.
function navMenu(btn, items, wrapClass) {
  var active = navFor(state.tab);
  var pop = h('div', { class: 'menu sections-menu', role: 'menu', hidden: true }, h('div', { class: 'menu-sec' }, items.map(function (t) {
    if (t === 'sep') return null;
    if (t.group) return h('div', { class: 'sm-group', text: t.group });
    return h('button', { class: 'menu-item', role: 'menuitem', 'aria-current': active === t.id ? 'page' : null, onclick: function () { close(); go(t.id); } }, icon(t.icon, 16), t.label,
      t.count ? h('span', { class: 'count', 'data-count': t.count, hidden: !state.counts[t.count], text: state.counts[t.count] ? String(state.counts[t.count]) : '' }) : null,
      t.issue ? h('span', { class: 'issue', 'data-issue': t.issue, hidden: !state.counts[t.issue], text: state.counts[t.issue] ? plural(state.counts[t.issue], 'issue', 'issues') : '' }) : null);
  })));
  function outside(e) { if (!wrap.contains(e.target)) close(); }
  function esc(e) { if (e.key === 'Escape') { close(); btn.focus(); } }
  function close() {
    pop.hidden = true; btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', esc);
  }
  btn.onclick = function () {
    if (!pop.hidden) { close(); return; }
    pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', outside); document.addEventListener('keydown', esc);
  };
  var wrap = h('div', { class: 'menu-wrap ' + wrapClass }, btn, pop);
  return wrap;
}
/// ☰: every section, for when the top row is too narrow to hold them.
function sectionsMenu() {
  return navMenu(h('button', { class: 'top-link only-icon', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'All sections', title: 'All sections' }, icon('list', 16)), tabs(), 'sections-wrap');
}
/// The org's name, which opens what belongs to the whole org: Setup, People
/// and Activity, for admins. A dot on it says something in there needs you;
/// the menu says what. Anyone else gets the plain name, back to the Inbox.
function orgMenu(me) {
  var items = adminItems(), active = navFor(state.tab);
  if (!items.length) return h('button', { class: 'org crumb-link', text: me.org, title: 'Inbox', onclick: function () { go('today'); } });
  var on = items.some(function (t) { return t.id === active; });
  return navMenu(h('button', { class: 'org crumb-link org-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-current': on ? 'page' : null, title: 'Setup, People and Activity', 'aria-label': me.org + ': Setup, People and Activity' },
    h('span', { class: 'org-name', text: me.org }), items.map(navBadges), icon('chevron', 14)), items, 'org-wrap');
}
/// In two groups, each tab answering one question. Work: what is it doing,
/// and what does it need from me? Setup: what is it, and what may it do?
/// Job is the one place that changes how it works; Performance only shows
/// how it's doing.
var WORKER_TABS = [['talk', 'Conversation', 'inbox', 'Work'], ['activity', 'Activity', 'clock', 'Work'], ['files', 'Files', 'doc', 'Work'],
  ['job', 'Job', 'list', 'Setup'], ['performance', 'Performance', 'bolt', 'Setup'], ['setup', 'Setup', 'gear', 'Setup']];
/// Where the tabs it used to have went, so old links and bookmarks land on
/// the same things: [tab, its view or step].
var WORKER_TAB_MOVED = { runs: ['activity', 'table'], journal: ['activity', 'story'], tuning: ['performance'], triggers: ['setup', 'when'], reach: ['setup', 'who'], settings: ['setup'], access: ['setup', 'where'] };
function workerChrome(w, counts, current, pick, last) {
  // Another worker's page, opened while this one was loading.
  if (!last && state.workerId !== w.id) return;
  setChrome([['Workers', function () { go('workers'); }], [w.name, last ? function () { openWorker(w.id); } : null]].concat(last ? [[last]] : []),
    WORKER_TABS.filter(function (t) { return t[0] !== 'performance' || w.youManage; }).map(function (t) { return { id: t[0], label: t[1], icon: HAS_ICON(t[2]) ? t[2] : null, count: (counts || {})[t[0]], group: t[3] }; }),
    current, pick, w.name);
}

/// Which nav item a page belongs under.
function navFor(tab) {
  // Setup → People lights People in the org menu, its shortcut.
  if (tab === 'setup' && state.setupTab === 'people') return 'people';
  return { process: 'processes', processedit: 'processes', proclib: 'processes', worker: 'workers', team: 'teams', newteam: 'teams', teamtask: 'teams', teamfiles: 'teams', read: 'library', run: 'workers', chart: 'workers', work: 'today', tools: 'setup', rules: 'setup', log: 'admin' }[tab] || tab;
}

function refreshCounts() {
  // How many workers, teams and processes there are: at most once a minute,
  // not on every render.
  if (state.me && (!state.totalsAt || Date.now() - state.totalsAt > 60000)) {
    state.totalsAt = Date.now(); state.totals = state.totals || {};
    Promise.all([api('GET', '/api/workers').catch(function () { return null; }), api('GET', '/api/teams').catch(function () { return null; }), api('GET', '/api/processes').catch(function () { return null; })]).then(function (r) {
      if (Array.isArray(r[0])) state.totals.workers = r[0].length;
      if (Array.isArray(r[1])) state.totals.teams = r[1].length;
      if (r[2] && Array.isArray(r[2].processes)) state.totals.processes = r[2].processes.length;
      document.querySelectorAll('[data-total]').forEach(function (/** @type {HTMLElement} */ el) { var n = state.totals[el.getAttribute('data-total')]; el.textContent = n ? String(n) : ''; el.hidden = !n; });
    });
  }
  if (state.me && state.me.admin) {
    api('GET', '/api/admin/requests').then(function (r) {
      state.counts.people = r.ok === false ? 0 : r.requests.length;
      document.querySelectorAll('[data-count="people"]').forEach(function (/** @type {HTMLElement} */ el) { el.textContent = state.counts.people ? String(state.counts.people) : ''; el.hidden = !state.counts.people; });
    }).catch(function () {});
  }
  if (state.me && state.me.admin) {
    api('GET', '/api/tools').then(function (r) {
      state.counts.setup = r.ok === false ? 0 : r.missing.length;
      document.querySelectorAll('[data-issue="setup"]').forEach(function (/** @type {HTMLElement} */ el) { el.textContent = state.counts.setup ? plural(state.counts.setup, 'issue', 'issues') : ''; el.hidden = !state.counts.setup; });
    }).catch(function () {});
  }
  return Promise.all([api('GET', '/api/today'), api('GET', '/api/tools').catch(function () { return { ok: false }; })]).then(function (r) {
    state.counts.today = todayCount(r[0], r[1]);
    paintCounts();
  }).catch(function () {});
}
/// What the bell counts: everything in /api/today that waits on you, and
/// the tools that need fixing.
function todayCount(t, tl) {
  var fixes = tl && tl.ok !== false ? tl.missing.length : 0;
  return fixes + t.waiting.length + t.hireApprovals.length + (t.toolRequests || []).length + (t.toolTrouble || []).length + t.proposals.length + t.teamTasks.filter(function (x) { return x.waitingOnYou; }).length;
}
function paintCounts() {
  document.querySelectorAll('[data-count]').forEach(function (/** @type {HTMLElement} */ el) {
    var n = state.counts[el.getAttribute('data-count')];
    el.textContent = n ? String(n) : ''; el.hidden = !n;
  });
}

/// The chrome every page shares: whose org this is, a way to jump to any
/// worker, and the two things that pull you back in (the inbox, Slack).
function topBar(me) {
  return h('header', { class: 'topbar' },
    // The org is the name here; overgo is the mark beside it and the foot
    // of the menu.
    sectionsMenu(),
    h('div', { class: 'brand' }, h('button', { class: 'brand-home', 'aria-label': 'Inbox', title: 'Inbox', onclick: function () { go('today'); } }, brandMark(28)), orgMenu(me)),
    sectionNav(),
    finder(),
    h('div', { class: 'top-right' },
      workingPill(),
      me.canHire ? h('button', { class: 'btn go top-hire', 'aria-label': 'Hire a worker', 'aria-current': state.tab === 'hire' ? 'page' : null, onclick: function () { go('hire'); } }, icon('plus', 15), h('span', { class: 'lbl', text: 'Hire a worker' })) : null,
      h('a', { class: 'top-link only-icon', href: '/docs', target: '_blank', rel: 'noopener', 'aria-label': 'Docs', title: 'Docs' }, icon('help', 16), h('span', { class: 'lbl', text: 'Docs' })),
      h('button', { class: 'top-link', title: 'Slack & Claude', 'aria-label': 'Slack & Claude', onclick: function () { go('connect'); } }, icon('slack', 16), h('span', { class: 'lbl', text: 'Slack & Claude' })),
      h('button', { class: 'top-link top-bell', 'aria-label': 'Inbox', onclick: function () { go('today'); } }, icon('bell', 17),
        h('span', { class: 'count', 'data-count': 'today', hidden: !state.counts.today, text: state.counts.today ? String(state.counts.today) : '' })),
      userMenu(me)));
}

/// The top bar's finder. As you type: the workers, teams and processes
/// that match, and recent work that mentions it anywhere (its request, its
/// summary, its branch, what it produced). ↑↓ to move, ↵ to open.
var FIND_STATUS = { running: ['working', 'Running'], waiting: ['waiting', 'Waiting'], done: ['ok', 'Done'], failed: ['bad', 'Failed'], stopped: ['plain', 'Stopped'] };
function finder() {
  var mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  var find = h('input', { type: 'search', id: 'top-search', placeholder: state.me && state.me.admin ? 'Search workers, work and settings' : 'Search workers, teams, processes and work', 'aria-label': 'Search', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'top-search-pop', value: state.findQuery || '' });
  var pop = h('div', { class: 'find-pop', id: 'top-search-pop', role: 'listbox', hidden: true });
  var rows = [], sel = -1, timer = null, seq = 0, shown = null;
  function close() { pop.hidden = true; find.setAttribute('aria-expanded', 'false'); }
  function open() { if (pop.firstChild) { pop.hidden = false; find.setAttribute('aria-expanded', 'true'); } }
  function mark(i) {
    sel = i;
    rows.forEach(function (r, j) { r.el.classList.toggle('on', j === i); r.el.setAttribute('aria-selected', j === i ? 'true' : 'false'); });
    if (rows[i]) rows[i].el.scrollIntoView({ block: 'nearest' });
  }
  function pick(r) { close(); find.blur(); r.open(); }
  function row(lead, title, sub, snip, badge, openIt) {
    var r = { open: openIt };
    r.el = h('button', { type: 'button', class: 'find-row', role: 'option', 'aria-selected': 'false', onmousedown: function (e) { e.preventDefault(); }, onclick: function () { pick(r); }, onmouseenter: function () { mark(rows.indexOf(r)); } },
      lead,
      h('span', { class: 'find-text' },
        h('span', { class: 'find-title', text: title }),
        sub ? h('span', { class: 'find-sub', text: sub }) : null,
        snip ? h('span', { class: 'find-snip', text: snip }) : null),
      badge ? h('span', { class: 'badge ' + badge[0], text: badge[1] }) : null);
    rows.push(r);
    return r.el;
  }
  function section(label, items, build) {
    return items.length ? [h('div', { class: 'find-sec', text: label })].concat(items.map(build)) : [];
  }
  function lead(name) { return h('span', { class: 'avatar s find-icon', 'aria-hidden': 'true' }, icon(name, 14)); }
  function show(q, r) {
    shown = q; rows = []; sel = -1;
    if (!r || r.ok === false) { pop.replaceChildren(h('p', { class: 'muted find-note', text: (r && r.error) || "Couldn't search just now." })); return; }
    var parts = [].concat(
      section('Settings', state.me && state.me.admin ? setupMatches(q, SETUP, SETUP_WORDS) : [], function (p) { return row(lead('gear'), p.title, p.sub, null, null, function () { go('setup', { setupTab: p.id }); }); }),
      section('Workers', r.workers, function (w) { return row(avatar(w.id, w.name, 's'), w.name, w.tagline, null, null, function () { openWorker(w.id); }); }),
      section('Teams', r.teams, function (t) { return row(lead('team'), t.name, t.purpose, null, null, function () { go('team', { teamId: t.id }); }); }),
      section('Processes', r.processes, function (p) { return row(lead('arrow'), p.name, p.purpose, null, null, function () { go('process', { processId: p.id }); }); }),
      section('Recent work', r.work, function (x) {
        var live = x.status === 'running' || x.status === 'waiting';
        return row(avatar(x.workerId, x.workerName, 's'), x.title, x.workerName + (x.runNumber ? ' · #' + x.runNumber : '') + ' · ' + ago(x.at), x.snippet, FIND_STATUS[x.status],
          function () { if (live) watchRun(x.runId, x.workerName + ' · ' + x.title); else openRun(x.runId); });
      }));
    if (!parts.length) parts.push(h('p', { class: 'muted find-note', text: 'Nothing matches “' + q + '” in the last 90 days.' }));
    parts.push(h('div', { class: 'find-foot' }, row(lead('people'), 'Filter the Workers list by “' + q + '”', null, null, null, function () { go('workers', { workersQuery: q }); })));
    pop.replaceChildren.apply(pop, parts);
    mark(0);
  }
  function search() {
    clearTimeout(timer); timer = null;
    var q = find.value.trim(); state.findQuery = q;
    if (q.length < 2) { seq++; shown = null; rows = []; pop.replaceChildren(); close(); return Promise.resolve(); }
    var mine = ++seq;
    if (shown == null) { pop.replaceChildren(h('p', { class: 'muted find-note', text: 'Searching…' })); open(); }
    return api('GET', '/api/search?q=' + encodeURIComponent(q)).then(function (r) { if (mine === seq) { show(q, r); if (document.activeElement === find) open(); } },
      function (err) { if (mine === seq) show(q, { ok: false, error: err && err.message }); });
  }
  find.oninput = function () { clearTimeout(timer); timer = setTimeout(search, 180); };
  find.onfocus = function () { if (find.value.trim().length >= 2) { if (shown === find.value.trim()) open(); else search(); } };
  find.onkeydown = function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); open(); mark(Math.min(rows.length - 1, sel + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); mark(Math.max(0, sel - 1)); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      // Typed faster than the search: wait for it, then take the top hit.
      if (shown !== find.value.trim()) search().then(function () { if (rows[0]) pick(rows[0]); });
      else if (rows[sel] || rows[0]) pick(rows[sel] || rows[0]);
    } else if (e.key === 'Escape') { if (!pop.hidden) close(); else find.blur(); }
  };
  var wrap = h('div', { class: 'search-wrap' }, h('label', { class: 'search', title: 'Search (' + (mac ? '⌘K' : 'Ctrl K') + ')' }, icon('search', 15), find, h('kbd', { text: mac ? '⌘K' : 'Ctrl K' })), pop);
  function outside(e) {
    if (!wrap.isConnected) { document.removeEventListener('mousedown', outside); return; }
    if (!wrap.contains(e.target)) close();
  }
  document.addEventListener('mousedown', outside);
  return wrap;
}

