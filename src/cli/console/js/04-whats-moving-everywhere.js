// ---- what's moving, everywhere --------------------------------------------

/// One poller for "work is being done", shared by the bar on every page
/// and the Inbox: every 5 s while something moves, every 20 s otherwise.
/// While the tab is hidden it slows to 15 s / 60 s rather than stopping,
/// so the tab's icon still flips when work starts or finishes.
// procs: process items in flight and finished in the last day, beside it.
var nowWork = { items: [], procs: { active: [], finished: [] }, subs: [], timer: null, started: false };
/// The tab's icon says what the bar's pill says, so it reads from another
/// tab: the mark on indigo while anything moves, an amber dot when it's
/// only waiting on someone, the plain mark when nothing is going on.
var FAVICON_MARK = '<path d="M10 9.5h12" stroke="INK" stroke-width="3" stroke-linecap="round"/><path d="M10 19h11.5M17 14.5l4.5 4.5-4.5 4.5" fill="none" stroke="INK" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>';
function faviconData(bg, ink, dot) {
  return 'data:image/svg+xml,' + encodeURIComponent('<svg width="64" height="64" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg">' +
    '<rect x="0.5" y="0.5" width="31" height="31" rx="7" fill="' + bg + '" stroke="#000" stroke-opacity="0.14"/>' +
    FAVICON_MARK.replace(/INK/g, ink) +
    (dot ? '<circle cx="25.5" cy="6.5" r="6" fill="' + dot + '" stroke="#fff" stroke-width="1.5"/>' : '') + '</svg>');
}
var FAVICONS = { idle: '/icon.svg', working: faviconData('#5b6af0', '#ffffff', null), waiting: faviconData('#ffffff', '#111113', '#e0952f') };
var faviconShown = 'idle';
function setFavicon(items, procs) {
  var waiting = items.filter(function (x) { return x.kind === 'waiting'; }).length;
  var kind = items.length - waiting || procs.active.length ? 'working' : waiting ? 'waiting' : 'idle';
  if (kind === faviconShown) return;
  faviconShown = kind;
  var link = /** @type {HTMLLinkElement} */ (document.querySelector('link[rel="icon"]'));
  if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link); }
  link.type = 'image/svg+xml';
  link.href = FAVICONS[kind];
}
function nowPoll() {
  clearTimeout(nowWork.timer);
  if (!state.me) { setFavicon([], { active: [] }); nowWork.timer = setTimeout(nowPoll, 5000); return; }
  var procs = api('GET', '/api/processes/now').then(function (x) { return x && x.ok !== false ? { active: x.active || [], finished: x.finished || [] } : nowWork.procs; }, function () { return nowWork.procs; });
  Promise.all([api('GET', '/api/now'), procs]).then(function (got) {
    var items = got[0];
    if (Array.isArray(items)) {
      nowWork.items = items;
      nowWork.procs = got[1];
      nowWork.subs = nowWork.subs.filter(function (s) { return s.el.isConnected; });
      nowWork.subs.forEach(function (s) { s.fn(items, nowWork.procs); });
      setFavicon(items, nowWork.procs);
    }
    var moving = nowWork.items.length || nowWork.procs.active.length;
    nowWork.timer = setTimeout(nowPoll, document.hidden ? (moving ? 15000 : 60000) : moving ? 5000 : 20000);
  }, function () { nowWork.timer = setTimeout(nowPoll, document.hidden ? 60000 : 20000); });
}
function onNow(el, fn) {
  nowWork.subs.push({ el: el, fn: fn });
  fn(nowWork.items, nowWork.procs);
  if (!nowWork.started) { nowWork.started = true; document.addEventListener('visibilitychange', function () { if (!document.hidden) nowPoll(); }); nowPoll(); }
}
function openWorking(x) {
  if ((x.kind === 'run' || x.kind === 'waiting') && x.id.indexOf('run:') === 0) { watchRun(x.id.slice(4), x.workerName + ' · ' + x.title); return; }
  if (x.teamId && x.kind === 'team') go('team', { teamId: x.teamId });
  else if (x.workerId) {
    // Land on the work that's moving, not whatever was open there last.
    if (x.kind === 'deciding' || x.kind === 'run') { state.wlLive = x.workerId; if (state.wlSel) delete state.wlSel[x.workerId]; }
    openWorker(x.workerId);
  }
}
var NOW_KIND = { run: ['working', 'Running'], deciding: ['working', 'Deciding'], waiting: ['waiting', 'Waiting'], team: ['working', 'Team'] };
function workingRow(x) {
  var b = NOW_KIND[x.kind] || ['', x.kind];
  return h('button', { class: 'work-row', onclick: function () { openWorking(x); } },
    x.kind === 'team' ? h('span', { class: 'avatar s', style: 'background:var(--go)', 'aria-hidden': 'true' }, icon('team', 14)) : avatar(x.workerId || '', x.workerName || '?', 's'),
    h('span', { class: 'stack', style: 'gap:2px;min-width:0;flex:1;text-align:left' },
      h('span', { class: 'row', style: 'gap:8px;flex-wrap:nowrap;min-width:0' },
        h('b', { style: 'font-weight:600;white-space:nowrap', text: x.kind === 'team' ? x.teamName : x.workerName }),
        h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0', text: x.title })),
      h('span', { class: 'faint', style: 'font-size:12.5px', text: x.detail + (x.teamName && x.kind !== 'team' ? ' · for ' + x.teamName : '') + ' · ' + secs(Date.now() - x.at) + (x.costUSD ? ' · ' + money(x.costUSD) : '') })),
    h('span', { class: 'badge ' + b[0], text: b[1] }));
}
/// The bar's pill: how many things are moving, and a list on click.
function workingPill() {
  var count = h('span', { class: 'lbl' });
  var dot = h('span', { class: 'livedot' });
  var pop = h('div', { class: 'work-pop', hidden: true, role: 'dialog', 'aria-label': 'Working now' });
  var btn = h('button', { class: 'top-link working-pill', 'aria-expanded': 'false', hidden: true }, dot, count);
  var wrap = h('div', { class: 'working-wrap' }, btn, pop);
  var close = function (e) { if (!wrap.contains(e.target)) { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', close); } };
  btn.onclick = function () {
    pop.hidden = !pop.hidden; btn.setAttribute('aria-expanded', pop.hidden ? 'false' : 'true');
    if (!pop.hidden) setTimeout(function () { document.addEventListener('click', close); }, 0);
  };
  var openItem = function (x) { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); go('process', { processId: x.processId, processItem: x.id }); };
  // A process item: which process, where it is, and how it stands.
  var procRow = function (x, done) {
    var badge = done ? (x.status === 'done' ? ['ok', 'Done'] : ['', 'Stopped']) : x.stuck ? ['bad', 'Stuck'] : x.needsYou ? ['waiting', 'Your turn'] : ['working', 'Stage ' + (x.stageIndex + 1) + ' of ' + x.stages];
    var sub = done ? x.process + (x.status === 'stopped' && x.stageName ? ' · stopped at ' + x.stageName : '') + ' · ' + secs(Date.now() - x.finishedAt) + ' ago' : x.process + ' · ' + x.stage + (x.note ? ' · ' + x.note : '');
    return h('button', { class: 'work-row', onclick: function () { openItem(x); } },
      h('span', { class: 'avatar s', style: 'background:var(--panel-2);color:var(--muted)', 'aria-hidden': 'true' }, icon(done ? 'tick' : 'arrow', 14)),
      h('span', { class: 'stack', style: 'gap:2px;min-width:0;flex:1;text-align:left' },
        h('span', { style: 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0', text: x.title }),
        h('span', { class: 'faint', style: 'font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', text: sub })),
      h('span', { class: 'badge ' + badge[0], text: badge[1] }));
  };
  var head = function (title, note) { return h('div', { class: 'work-pop-head' }, h('b', { text: title }), note ? h('span', { class: 'faint', text: note }) : null); };
  onNow(wrap, function (items, procs) {
    procs = procs || { active: [], finished: [] };
    var waiting = items.filter(function (x) { return x.kind === 'waiting'; }).length;
    var moving = items.length - waiting;
    var inProc = procs.active.length;
    btn.hidden = !items.length && !inProc;
    dot.className = 'livedot' + (moving || inProc ? '' : ' need');
    count.textContent = moving ? moving + ' working' + (waiting ? ' · ' + waiting + ' waiting' : '') : waiting ? waiting + ' waiting' : inProc + ' in ' + (inProc === 1 ? 'a process' : 'processes');
    // fill, not replaceChildren: the DOM's own prints a null or an array
    // as text.
    var parts = [head('Working now', 'refreshes on its own'),
      items.length ? h('div', null, items.map(workingRow)) : h('p', { class: 'muted', style: 'padding:12px 14px', text: 'Nothing running.' })];
    if (inProc) parts.push(head('In processes', inProc + ' in flight'), h('div', null, procs.active.map(function (x) { return procRow(x, false); })));
    if (procs.finished.length) parts.push(head('Finished recently', 'last 24 hours'), h('div', null, procs.finished.map(function (x) { return procRow(x, true); })));
    fill(pop, parts);
  });
  return wrap;
}

/// Who you are, your allowance, appearance and sign-out, behind your avatar.
function userMenu(me) {
  var pct = me.allowanceUSD ? Math.min(100, (me.committedUSD / me.allowanceUSD) * 100) : 0;
  var pop = h('div', { class: 'menu', role: 'menu', hidden: true },
    h('div', { class: 'menu-who' }, avatar('', me.name, 'm'),
      h('div', { style: 'min-width:0' }, h('div', { class: 'me-name', text: me.name }), h('div', { class: 'me-role', text: (me.admin ? 'Admin' : me.canHire ? 'Can hire' : 'Member') + ' · ' + me.org }))),
    me.allowanceUSD != null ? h('div', { class: 'menu-sec stack', style: 'gap:6px' },
      h('div', { class: 'allow-label' }, h('span', { text: 'Your workers’ budgets' }), h('span', { text: money(me.committedUSD) + ' of ' + money(me.allowanceUSD) })),
      h('div', { class: 'meter' + (pct >= 85 ? ' high' : '') }, h('span', { style: 'width:' + pct.toFixed(0) + '%' }))) : null,
    h('div', { class: 'menu-sec stack', style: 'gap:6px' }, h('span', { class: 'allow-label', text: 'Appearance' }), themeSwitch()),
    h('div', { class: 'menu-sec' },
      me.admin ? h('button', { class: 'menu-item', role: 'menuitem', onclick: function () { close(); go('setup', { setupTab: 'general' }); } }, icon('gear', 16), 'Org settings') : null,
      me.admin ? h('button', { class: 'menu-item', role: 'menuitem', onclick: function () { close(); go('people'); } }, icon('person', 16), 'People') : null,
      h('button', { class: 'menu-item', role: 'menuitem', onclick: function () { close(); go('connections'); } }, icon('plug', 16), 'Your connections'),
      h('button', { class: 'menu-item', role: 'menuitem', onclick: function () { close(); go('connect'); } }, icon('slack', 16), 'Use from Slack or Claude'),
      h('button', { class: 'menu-item', role: 'menuitem', onclick: function () { close(); window.open('/docs', '_blank', 'noopener'); } }, icon('help', 16), 'Help & docs'),
      h('button', { class: 'menu-item', role: 'menuitem', onclick: function () { var done = function () { store(TOKEN_KEY, null); state.me = null; render(); }; api('POST', '/api/signout').then(done, done); } }, icon('back', 16), 'Sign out')),
    h('div', { class: 'side-by menu-sec' },
      h('span', { class: 'side-by-name' }, h('b', { text: 'overgo' }), h('span', { class: 'alpha', title: 'Org workers are an early alpha: expect rough edges and changes.', text: 'alpha' })),
      h('a', { href: 'https://github.com/overcodelions/overcli', target: '_blank', rel: 'noopener' }, 'powered by ', h('code', { text: 'overcli' })),
      me.version ? h('span', { class: 'side-by-ver' }, 'v' + me.version,
        me.newer ? h('a', { href: me.newer.url, target: '_blank', rel: 'noopener', title: 'A newer release is out. Setup → Readiness says how to upgrade.', text: ' · ' + me.newer.version + ' is out' }) : null) : null));
  var btn = h('button', { class: 'top-link me' + (me.newer ? ' has-new' : ''), 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Your account: ' + me.name + (me.newer ? ', ' + me.newer.version + ' is out' : ''), title: me.name + (me.newer ? ' · ' + me.newer.version + ' is out' : '') }, avatar('', me.name, 's'), h('span', { class: 'lbl', text: me.name }), icon('chevron', 12));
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
  var wrap = h('div', { class: 'menu-wrap' }, btn, pop);
  return wrap;
}

// ⌘K or / from anywhere puts you in the finder.
document.addEventListener('keydown', function (e) {
  var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && /** @type {HTMLElement} */ (e.target).tagName) || '');
  if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing)) {
    var box = /** @type {HTMLInputElement} */ (document.getElementById('top-search'));
    if (box) { e.preventDefault(); box.focus(); box.select(); }
  }
});

// ⌘↵ (Ctrl+Enter) in a text box sends it: the box's own main button, the
// nearest one around it. A box that handles its own keys is left to them.
document.addEventListener('keydown', function (e) {
  var t = /** @type {HTMLTextAreaElement} */ (e.target);
  if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.defaultPrevented || !t || t.tagName !== 'TEXTAREA' || t.onkeydown) return;
  // No further than the box's own card: a box with no button of its own
  // must not press one somewhere else on the page.
  for (var el = t.parentElement; el && el !== document.body; el = el.parentElement) {
    var b = /** @type {HTMLElement} */ (el.querySelector('button.go:not([disabled])'));
    if (b) { e.preventDefault(); b.click(); return; }
    if (el.matches('section, article, aside, form, .panel, .reader, [role="dialog"]')) return;
  }
});

function themeSwitch() {
  var cur = read(THEME_KEY) || 'system';
  function pick(v) { return function () { store(THEME_KEY, v === 'system' ? null : v); applyTheme(); render(); }; }
  return h('div', { class: 'theme', role: 'group', 'aria-label': 'Appearance' },
    ['system', 'light', 'dark'].map(function (v) {
      return h('button', { 'aria-pressed': cur === v ? 'true' : 'false', onclick: pick(v), text: v === 'system' ? 'Auto' : v[0].toUpperCase() + v.slice(1) });
    }));
}

// Each render's number: only the newest one may put its page up.
var renderSeq = 0, shownRoute = null;
function render() {
  // Signed in, the page on screen stays up until the next one is ready,
  // so a filter or a tab redraws in place rather than flashing to Loading.
  var signedIn = !!(token() && state.me) && !/^\/(join|pair|sso)\b/.test(location.pathname);
  if (!signedIn) app.textContent = '';
  // The picture a draft came from, open beside the editor, closes with it.
  document.body.classList.remove('pi-open');
  // The invite and pairing pages are reached by link and stand alone.
  var joinMatch = /^\/join\/([A-Za-z0-9_-]{10,100})$/.exec(location.pathname);
  if (joinMatch) { renderJoin(joinMatch[1]); return; }
  if (location.pathname === '/pair') { renderPair(new URLSearchParams(location.search).get('code') || ''); return; }
  if (location.pathname === '/sso/done') { renderSsoDone(); return; }
  if (!token()) { app.appendChild(renderLogin()); return; }
  var wanted = read('overcli-org-open');
  if (wanted) { store('overcli-org-open', null); state.tab = wanted; }
  if (!state.me) {
    app.appendChild(h('div', { class: 'login-wrap' }, thinking('Signing in…')));
    api('GET', '/api/whoami').then(function (me) { state.me = me; return Promise.all([api('GET', '/api/workers').then(null, function () {}), loadDirectory()]); }).then(function () { render(); }).catch(function (e) {
      // 401 already sent us back to sign in; anything else, say so.
      if (!token()) return;
      app.textContent = '';
      app.appendChild(h('div', { class: 'login-wrap' }, h('div', { class: 'login panel stack' },
        h('h1', { class: 'page-title', text: 'Can’t reach the server' }),
        h('p', { class: 'muted', text: (e && e.message) || 'The server didn’t answer.' }),
        h('button', { class: 'btn go', text: 'Try again', onclick: function () { render(); } }))));
    });
    return;
  }
  var me = state.me;
  // Tabs inside a page (a worker's, Setup's) change state and re-render
  // without going through go(): keep the address in step either way.
  try { if (location.hash !== '#' + hashFor()) history.replaceState(null, '', '#' + hashFor()); } catch (e) {}
  document.title = me.org + ' — overgo';
  // Hiring is narrow once it's questions or an offer; the brief has the
  // ideas beside it.
  var mine = ++renderSeq, route = hashFor(), sameRoute = route === shownRoute, y = window.scrollY;
  // The same page again, after a save or a pause: draw it off screen and
  // swap only what's inside <main>. The top bar and nav stay, nothing
  // flashes to Loading, the scroll stays put, and what was opened (a run's
  // tool calls, a section) stays open.
  var onScreen = /** @type {HTMLElement} */ (app.querySelector('.frame > main.main'));
  if (sameRoute && onScreen && onScreen.dataset.viewAs === String(state.viewAs || '')) {
    var view0 = viewFor();
    var swap = function (nodes) {
      if (mine !== renderSeq || !onScreen.isConnected) return;
      var opened = {};
      onScreen.querySelectorAll('details[open] > summary').forEach(function (s) { opened[s.textContent] = true; });
      var page = h('div', { class: 'page' + (state.tab === 'connect' || (state.tab === 'hire' && state.hire) ? ' narrow' : '') });
      append(page, nodes);
      page.querySelectorAll('details > summary').forEach(function (s) { if (opened[s.textContent]) s.parentNode.open = true; });
      onScreen.replaceChildren.apply(onScreen, [state.viewAs ? viewAsBar() : null, page].filter(Boolean));
      window.scrollTo(0, y);
      syncChromeRow();
      refreshCounts();
    };
    view0().then(swap).catch(function (e) { swap([h('div', { class: 'msg err', text: String(e.message || e) })]); });
    return;
  }
  var main = h('div', { class: 'page' + (state.tab === 'connect' || (state.tab === 'hire' && state.hire) ? ' narrow' : '') }, thinking('Loading…'));
  var mainBox = h('main', { class: 'main' }, state.viewAs ? viewAsBar() : null, main);
  mainBox.dataset.viewAs = String(state.viewAs || '');
  var frame = h('div', { class: 'frame' },
    h('div', { class: 'chrome' }, topBar(me), chromeRow()),
    mainBox);
  var up = false;
  var putUp = function () {
    if (up || mine !== renderSeq) return;
    up = true;
    shownRoute = route;
    app.textContent = '';
    app.appendChild(frame);
    syncChromeHeight();
    refreshCounts();
    window.scrollTo(0, sameRoute ? y : 0);
  };
  // Nothing on screen yet: up at once, Loading and all. Otherwise only
  // if the next page is slow, so the wait still shows.
  if (!app.querySelector('.frame')) putUp(); else setTimeout(putUp, 400);
  var view = viewFor();
  view().then(function (node) { if (mine !== renderSeq) return; main.textContent = ''; append(main, node); putUp(); syncChromeRow(); })
    .catch(function (e) { if (mine !== renderSeq) return; main.textContent = ''; main.appendChild(h('div', { class: 'msg err', text: String(e.message || e) })); putUp(); syncChromeRow(); });
}

/// The page for the current tab.
function viewFor() {
  if (state.tab === 'tools' || state.tab === 'rules') { state.setupTab = state.tab; state.tab = 'setup'; }
  return { today: viewToday, work: viewWork, workers: viewWorkers, worker: viewWorker, teams: viewTeams, processes: viewProcesses, proclib: viewProcLibrary, process: viewProcess, processedit: viewProcessEdit, newteam: viewNewTeam, team: viewTeam, teamtask: viewTeamTask, teamfiles: viewTeamFiles, connections: viewConnections, read: viewRead, run: viewRun, file: viewFile, chart: viewChart, hire: viewHire, people: viewPeople, admin: viewAdmin, connect: viewConnect, rules: viewRules, log: viewLog, tools: viewTools, setup: viewSetup, library: viewLibrary, reports: viewReports, slack: viewSlack }[state.tab] || viewToday;
}

