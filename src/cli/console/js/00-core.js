var TOKEN_KEY = 'overcli-org-token';
var THEME_KEY = 'overcli-org-theme';
var SVG = 'http://www.w3.org/2000/svg';
var state = { tab: 'today', me: null, counts: { today: 0 }, hire: null, workerId: null, workMine: true };
// Reports opens on the tab last picked there, Workers the first time.
(function () { var v = read('overgo-report-view'); if (['workers', 'spend', 'day', 'slack', 'watching'].indexOf(v) >= 0) state.reportView = v; })();
var app = document.getElementById('app');

// The page you're on lives in the address (#reports, #worker/<id>/triggers,
// #setup/secrets), so a refresh, a bookmark or Back lands where you were.
// A team's and a process's tabs, beyond the one each opens on.
var TEAM_VIEWS = { reach: 1, settings: 1 };
var PROCESS_VIEWS = { how: 1, reach: 1, settings: 1 };
function hashFor() {
  if (state.tab === 'worker' && state.workerId) return 'worker/' + encodeURIComponent(state.workerId) + '/' + (state.workerTab || 'talk');
  if (state.tab === 'team' && state.teamId) return 'team/' + encodeURIComponent(state.teamId) + (TEAM_VIEWS[state.teamTab] ? '/' + state.teamTab : '');
  if (state.tab === 'process' && state.processId) return 'process/' + encodeURIComponent(state.processId) + (state.processItem ? '/' + encodeURIComponent(state.processItem) : PROCESS_VIEWS[state.processView] ? '/' + state.processView : '');
  if (state.tab === 'proclib') return 'proclib' + (state.libId ? '/' + encodeURIComponent(state.libId) : '');
  if (state.tab === 'processedit') return 'processedit' + (state.processId ? '/' + encodeURIComponent(state.processId) : '');
  if ((state.tab === 'teamtask' || state.tab === 'teamfiles') && state.taskId) return state.tab + '/' + encodeURIComponent(state.taskId);
  if (state.tab === 'read' && state.readId) return 'read/' + encodeURIComponent(state.readId);
  if (state.tab === 'run' && state.runId) return 'run/' + encodeURIComponent(state.runId);
  if (state.tab === 'file' && state.fileLink) return 'file/' + state.fileLink + '/' + encodeURIComponent(state.fileName || '');
  if (state.tab === 'setup') return 'setup/' + (state.setupTab || 'ready');
  return state.tab;
}
function fromHash() {
  var raw = location.hash.replace(/^#\/?/, '');
  var qAt = raw.indexOf('?');
  state.hashQuery = qAt >= 0 ? new URLSearchParams(raw.slice(qAt + 1)) : null;
  var parts = (qAt >= 0 ? raw.slice(0, qAt) : raw).split('/');
  if (!parts[0] || !/^[a-z]+$/.test(parts[0])) return;
  state.tab = parts[0];
  if (parts[0] === 'worker') { state.workerId = decodeURIComponent(parts[1] || ''); state.workerTab = parts[2] || 'talk'; if (!state.workerId) state.tab = 'workers'; }
  if (parts[0] === 'read') { state.readId = decodeURIComponent(parts[1] || ''); if (!state.readId) state.tab = 'library'; }
  if (parts[0] === 'run') { state.runId = decodeURIComponent(parts[1] || ''); if (!state.runId) state.tab = 'today'; }
  if (parts[0] === 'file') { state.fileLink = parts[1] || ''; state.fileName = decodeURIComponent(parts[2] || ''); if (!state.fileLink) state.tab = 'library'; }
  if (parts[0] === 'team') { state.teamId = decodeURIComponent(parts[1] || ''); state.teamTab = TEAM_VIEWS[parts[2]] ? parts[2] : null; if (!state.teamId) state.tab = 'teams'; }
  if (parts[0] === 'process') { state.processId = decodeURIComponent(parts[1] || ''); state.processView = PROCESS_VIEWS[parts[2]] ? parts[2] : null; state.processItem = parts[2] && !state.processView ? decodeURIComponent(parts[2]) : null; if (!state.processId) state.tab = 'processes'; }
  if (parts[0] === 'proclib') state.libId = parts[1] ? decodeURIComponent(parts[1]) : null;
  if (parts[0] === 'processedit') state.processId = parts[1] ? decodeURIComponent(parts[1]) : null;
  if (parts[0] === 'teamtask' || parts[0] === 'teamfiles') { state.taskId = decodeURIComponent(parts[1] || ''); if (!state.taskId) state.tab = 'teams'; }
  if (parts[0] === 'setup' && parts[1]) state.setupTab = parts[1];
  // An old #people link.
  if (parts[0] === 'people') { state.tab = 'setup'; state.setupTab = 'people'; }
}
fromHash();
window.addEventListener('popstate', function () { fromHash(); render(); });

function store(key, value) { try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (e) {} }
function read(key) { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } }
function token() { return read(TOKEN_KEY); }
// Per tab: a team being made, so a reload picks it back up.
var TEAM_RUN_KEY = 'overcli-team-run';
function readSession(key) { try { return sessionStorage.getItem(key) || ''; } catch (e) { return ''; } }
function writeSession(key, value) { try { if (value == null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, value); } catch (e) {} }
function applyTheme() {
  var t = read(THEME_KEY);
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
}
applyTheme();

function h(tag, attrs) {
  var el = document.createElement(tag);
  if (attrs) for (var k in attrs) {
    var v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'text') el.textContent = v;
    else if (k.slice(0, 2) === 'on') el[k] = v;
    // Through the CSSOM, not the attribute: the page's CSP has no
    // 'unsafe-inline', which blocks style="" but not el.style.
    else if (k === 'style') String(v).split(';').forEach(function (decl) {
      var at = decl.indexOf(':');
      if (at > 0) el.style.setProperty(decl.slice(0, at).trim(), decl.slice(at + 1).trim());
    });
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
  return el;
}
/// Replace an element's children with a list as append takes it: nested
/// arrays flattened, null and false left out. replaceChildren would print
/// both as text.
function fill(el, c) { el.textContent = ''; append(el, c); return el; }
function append(el, c) {
  if (c == null || c === false) return;
  if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
  el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
}

var ICONS = {
  sun: [['circle', 12, 12, 4], ['path', 'M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4']],
  doc: [['path', 'M6 3h9l4 4v14H6z'], ['path', 'M14 3v5h5M9 13h7M9 17h5']],
  help: [['circle', 12, 12, 9], ['path', 'M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7M12 17h.01']],
  people: [['circle', 9, 8, 3.2], ['path', 'M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5'], ['circle', 17, 9, 2.4], ['path', 'M16 14.2c2.4.2 4 1.8 4.5 4.8']],
  team: [['circle', 12, 7, 3], ['circle', 5.5, 10, 2.3], ['circle', 18.5, 10, 2.3], ['path', 'M7 20c.5-3.4 2.4-5.4 5-5.4s4.5 2 5 5.4M2.5 18c.3-2 1.4-3.3 3-3.6M21.5 18c-.3-2-1.4-3.3-3-3.6']],
  chart: [['rect', 9, 3, 6, 5], ['rect', 3, 16, 6, 5], ['rect', 15, 16, 6, 5], ['path', 'M12 8v4M6 16v-4h12v4']],
  plus: [['circle', 12, 12, 9], ['path', 'M12 8v8M8 12h8']],
  x: [['path', 'M6 6l12 12M18 6L6 18']],
  clip: [['path', 'M20.5 11.5l-8.3 8.3a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9']],
  tick: [['path', 'M5 12l5 5 9-10']],
  gear: [['circle', 12, 12, 3], ['path', 'M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1']],
  plug: [['path', 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4']],
  up: [['path', 'M7 11v9H4v-9zM7 11l4-8c1.5 0 2.5 1 2.5 2.5V9h5a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.3 20H7']],
  down: [['path', 'M17 13V4h3v9zM17 13l-4 8c-1.5 0-2.5-1-2.5-2.5V15h-5a2 2 0 0 1-2-2.3l1.2-7A2 2 0 0 1 6.7 4H17']],
  person: [['circle', 12, 8, 3.5], ['path', 'M5 20c.8-4 3.6-6 7-6s6.2 2 7 6']],
  back: [['path', 'M15 5l-7 7 7 7']],
  tool: [['path', 'M14.5 5.5a4 4 0 0 0 4.9 4.9l-8.6 8.6a2.1 2.1 0 0 1-3-3l8.6-8.6a4 4 0 0 0-1.9-1.9z']],
  inbox: [['path', 'M3 13l3-8h12l3 8v6H3z'], ['path', 'M3 13h5l1.5 2.5h5L16 13h5']],
  list: [['path', 'M4 7h16M4 12h16M4 17h10']],
  check: [['circle', 12, 12, 9], ['path', 'M8 12l3 3 5-6']],
  dots: [['circle', 5, 12, 1.2], ['circle', 12, 12, 1.2], ['circle', 19, 12, 1.2]],
  alert: [['circle', 12, 12, 9], ['path', 'M12 7v6M12 16.5v.5']],
  arrow: [['path', 'M4 12h12M12 6l6 6-6 6']],
  library: [['path', 'M5 4h4v16H5zM10 4h4v16h-4z'], ['path', 'M15.5 5.2l3.8-1 3.2 15.6-3.8 1z']],
  bolt: [['path', 'M13 3L5 14h6l-1 7 8-11h-6z']],
  bars: [['path', 'M4 20h16M7 16v-5M12 16V6M17 16v-8']],
  clock: [['circle', 12, 12, 9], ['path', 'M12 7v5l3 2']],
  lock: [['path', 'M6 11h12v9H6z'], ['path', 'M9 11V8a3 3 0 0 1 6 0v3']],
  chevron: [['path', 'M6 9l6 6 6-6']],
  globe: [['circle', 12, 12, 8.5], ['path', 'M3.5 12h17'], ['path', 'M12 3.5c2.4 2.4 3.5 5.3 3.5 8.5s-1.1 6.1-3.5 8.5c-2.4-2.4-3.5-5.3-3.5-8.5s1.1-6.1 3.5-8.5z']],
  search: [['circle', 11, 11, 7], ['path', 'M20 20l-3.5-3.5']],
  bell: [['path', 'M6 9a6 6 0 1 1 12 0c0 6 2.5 8 2.5 8h-17S6 15 6 9'], ['path', 'M10 20.5h4']],
  slack: [['path', 'M4 6h16v10H9l-5 4z']],
  image: [['rect', 3, 5, 18, 14], ['circle', 9, 10, 1.6], ['path', 'M21 16l-5-5-9 8']],
  branch: [['circle', 6, 6, 2.5], ['circle', 6, 18, 2.5], ['circle', 18, 18, 2.5], ['path', 'M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4']],
  minus: [['circle', 12, 12, 9], ['path', 'M8 12h8']]
};
function icon(name, size) {
  var s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size || 18); s.setAttribute('height', size || 18);
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '1.6');
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  (ICONS[name] || []).forEach(function (p) {
    var el = document.createElementNS(SVG, p[0]);
    if (p[0] === 'path') el.setAttribute('d', p[1]);
    if (p[0] === 'circle') { el.setAttribute('cx', p[1]); el.setAttribute('cy', p[2]); el.setAttribute('r', p[3]); }
    if (p[0] === 'rect') { el.setAttribute('x', p[1]); el.setAttribute('y', p[2]); el.setAttribute('width', p[3]); el.setAttribute('height', p[4]); el.setAttribute('rx', '1.5'); }
    s.appendChild(el);
  });
  return s;
}

// The mark, drawn inline so the tile follows the theme (CSS variables set
// through the CSSOM: the CSP forbids style attributes, not el.style).
var markSeq = 0;
function brandMark(size, cls) {
  var s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 32 32'); s.setAttribute('width', size); s.setAttribute('height', size); s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', 'mark' + (cls ? ' ' + cls : ''));
  var id = 'markg' + (++markSeq);
  var el = function (tag, attrs) { var n = document.createElementNS(SVG, tag); for (var k in attrs) n.setAttribute(k, attrs[k]); return n; };
  var defs = el('defs', {});
  var grad = el('linearGradient', { id: id, x1: '0', y1: '0', x2: '0', y2: '1' });
  grad.appendChild(el('stop', { offset: '0', 'stop-color': '#ffffff' }));
  grad.appendChild(el('stop', { offset: '1', 'stop-color': '#efefeb' }));
  defs.appendChild(grad);
  s.appendChild(defs);
  s.appendChild(el('rect', { x: '0.5', y: '0.5', width: '31', height: '31', rx: '7', fill: 'url(#' + id + ')', stroke: '#000', 'stroke-opacity': '0.14' }));
  s.appendChild(el('path', { d: 'M10 9.5h12', stroke: '#111113', 'stroke-width': '3', 'stroke-linecap': 'round' }));
  s.appendChild(el('path', { d: 'M10 19h11.5M17 14.5l4.5 4.5-4.5 4.5', fill: 'none', stroke: '#111113', 'stroke-width': '3', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  return s;
}

function api(method, path, body, retried) {
  return fetch(path, {
    method: method,
    headers: Object.assign({ Authorization: 'Bearer ' + token() }, body ? { 'Content-Type': 'application/json' } : {},
      // An admin viewing as someone: every read answered as for them.
      state.viewAs ? { 'X-Overgo-View-As': state.viewAs.id, 'X-Overgo-View-As-Name': encodeURIComponent(state.viewAs.name) } : {}),
    body: body ? JSON.stringify(body) : undefined
  }).then(function (res) {
    if (res.status === 401) { store(TOKEN_KEY, null); state.me = null; render(); throw new Error('Your token was not accepted. Sign in again.'); }
    // A proxy in front (load balancer, restart in progress) answers with
    // its own HTML page. Retry a read once; otherwise say what happened
    // rather than "Unexpected token '<'".
    var type = res.headers.get('Content-Type') || '';
    if (type.indexOf('text/html') >= 0) {
      if (!retried && method === 'GET' && res.status >= 500) {
        return new Promise(function (r) { setTimeout(r, 400); }).then(function () { return api(method, path, body, true); });
      }
      throw new Error('The server could not be reached (' + res.status + '). Try again in a moment.');
    }
    return res.json().then(function (x) { notePictures(path, x); return x; });
  });
}

/// Workers' pictures, by id, from whatever lists them: avatar() draws
/// a picture where there is one, initials where there isn't.
var PICTURES = {};
function notePictures(path, x) {
  var one = function (w) { if (w && typeof w.id === 'string' && typeof w.name === 'string' && 'tagline' in w) { if (w.avatarUrl) PICTURES[w.id] = w.avatarUrl; else delete PICTURES[w.id]; } };
  var team = function (t) {
    if (!t || typeof t.id !== 'string' || !Array.isArray(t.members)) return;
    if (t.avatarUrl) PICTURES[t.id] = t.avatarUrl; else delete PICTURES[t.id];
    // Its members' faces come with it, for the fan.
    t.members.forEach(function (m) { if (m && typeof m.workerId === 'string' && m.avatarUrl) PICTURES[m.workerId] = m.avatarUrl; });
  };
  if (/^\/api\/workers(\?|$)/.test(path) && Array.isArray(x)) x.forEach(one);
  else if (/^\/api\/teams(\?|$)/.test(path) && Array.isArray(x)) x.forEach(team);
  else if (x && x.worker) one(x.worker);
  else if (x && x.team) team(x.team);
}

function money(n) { n = n || 0; return '$' + (n >= 100 ? Math.round(n).toLocaleString() : n.toFixed(2).replace(/\.00$/, '')); }
function initials(name) { var p = String(name || '?').trim().split(/\s+/); return ((p[0] || '?')[0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase(); }
// FNV-1a, so ids that differ in a few characters still land far apart.
function hue(s) { var x = 2166136261; for (var i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } return (x >>> 0) % 360; }
// A portrait sits on its own colour, picked to complement it (the same
// table as the desktop: PORTRAIT_TINTS in src/shared/flows/avatars.ts).
// Any other picture, and initials, sit on a colour from its owner's id
// alone, so renaming a worker doesn't change it.
var PORTRAIT_TINT = /*@PORTRAIT_TINTS*/{};
function portraitTintOf(url) { var m = /\/overcli-avatars@v\d+\/dist\/(?:128|512)\/([a-z0-9-]+)\.(?:png|webp)$/.exec(url || ''); return m ? PORTRAIT_TINT[m[1]] : undefined; }
function picTint(seed, url) { return portraitTintOf(url) || 'hsl(' + hue(seed) + ' 50% 74%)'; }
function avatar(seed, name, size) {
  if (PICTURES[seed]) return h('span', { class: 'avatar pic ' + (size || 'm'), 'data-face': seed, style: 'background:' + picTint(seed, PICTURES[seed]), 'aria-hidden': 'true' }, h('img', { src: PICTURES[seed], alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }));
  return h('span', { class: 'avatar ' + (size || 'm'), 'data-face': seed, style: 'background:hsl(' + hue(seed) + ' 42% 40%)', text: initials(name), 'aria-hidden': 'true' });
}
/// A team's face: its own picture when it has one, else up to four of its
/// members fanned like a hand of cards, the first in the middle and in
/// front. One at work lifts out of the hand. 'm', 'l' or 'xl'.
var FAN_ANGLES = { 1: [0], 2: [-8, 8], 3: [-14, 0, 14], 4: [-18, -6, 6, 18] };
var FAN_SLOTS = { 1: [0], 2: [0, 1], 3: [1, 0, 2], 4: [1, 2, 0, 3] };
function teamFace(t, size) {
  size = size || 'm';
  var all = t.members || [];
  var ms = all.slice(0, 4), n = ms.length;
  if (PICTURES[t.id] || !n) return avatar(t.id, t.name, size);
  var fan = h('span', { class: 'fan ' + size, 'aria-hidden': 'true' });
  ms.forEach(function (m, i) {
    var slot = FAN_SLOTS[n][i], id = m.workerId || m.name, pic = PICTURES[id];
    fan.appendChild(h('span', {
      class: 'fcard' + (m.state === 'working' ? ' working' : ''),
      style: '--r:' + FAN_ANGLES[n][slot] + 'deg;--i:' + (slot - (n - 1) / 2) + ';z-index:' + (10 - i) + ';background:' + (pic ? picTint(id, pic) : 'hsl(' + hue(id) + ' 42% 40%)'),
    }, pic ? h('img', { src: pic, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : initials(m.name)));
  });
  if (all.length > n) fan.appendChild(h('span', { class: 'fmore', text: '+' + (all.length - n) }));
  return fan;
}
/// People as names. Who asked, who manages, who decides arrive as Slack
/// handles, emails or ids; the directory (/api/directory, loaded at sign-in)
/// turns them into the name a person goes by. Anything unknown reads as it came.
function loadDirectory() {
  // With it, where each repo's pull requests live: md() links "acme-web
  // PR 596" in a worker's words. A server without it just links nothing.
  var links = state.repoLinks ? null : api('GET', '/api/repo-links').then(function (r) { state.repoLinks = (r && r.repos) || []; }, function () { state.repoLinks = []; });
  if (state.directory) return Promise.resolve(links);
  return Promise.all([links, api('GET', '/api/directory').then(function (r) {
    var map = {};
    ((r && r.people) || []).forEach(function (p) {
      [p.id, p.handle, p.email, p.name].concat(p.aliases || []).forEach(function (k) { if (k) map[String(k).trim().toLowerCase()] = p; });
    });
    state.directory = map;
  }, function () { state.directory = {}; })]);
}
function personOf(raw) {
  // A Slack mention (<@U0…>) is the id it carries.
  var d = state.directory || {}, k = String(raw || '').trim().toLowerCase().replace(/^<@([a-z0-9]+)(\|[^>]*)?>$/, '$1').replace(/^@/, '');
  return d[k] || (k.indexOf('@') > 0 ? d[k.split('@')[0]] : null) || null;
}
function who(raw) { var p = personOf(raw); return p ? p.name : String(raw || ''); }
/// Whether a recorded name is the signed-in person, under any of their names.
function isMe(raw) {
  if (!raw || !state.me) return false;
  var p = personOf(raw), me = personOf(state.me.slackUserId) || personOf(state.me.name);
  return p && me ? p === me : String(raw).trim().toLowerCase() === String(state.me.name || '').trim().toLowerCase();
}
/// "You" for the signed-in person, their name for anyone else.
function whoOrYou(raw, you) { return !raw || isMe(raw) ? (you || 'You') : who(raw); }
/// A person as an avatar and their name.
function whoChip(raw, size) {
  var name = who(raw), p = personOf(raw);
  return h('span', { class: 'who-chip', title: p && p.handle && p.handle !== name ? name + ' (@' + p.handle + ')' : name }, avatar('person:' + ((p && p.id) || name), name, size || 'xs'), h('span', { text: name }));
}
function ago(ms) {
  if (!ms) return '';
  var m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return m + ' min ago';
  var hrs = Math.round(m / 60); if (hrs < 24) return hrs + 'h ago';
  var d = Math.round(hrs / 24); if (d < 7) return d + 'd ago';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function when(ms) {
  var d = new Date(ms), now = new Date(), t = new Date(now);
  t.setDate(now.getDate() + 1);
  var day = d.toDateString() === now.toDateString() ? 'Today' : d.toDateString() === t.toDateString() ? 'Tomorrow' : d.toLocaleDateString(undefined, { weekday: 'short' });
  return day + ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
function dayLabel(ms) {
  var d = new Date(ms), now = new Date(), y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
var VIS = { 'private': 'Only its manager', team: 'Its team', org: 'Everyone' };
var STATE = { working: 'Working', waiting: 'Waiting on you', stuck: 'Stuck', idle: 'Idle', paused: 'Paused' };
var TRUST = { probation: 'Probation', trusted: 'Trusted', autonomous: 'Autonomous' };

function msg(res, okText) {
  if (res && res.ok === false) return h('div', { class: 'msg err', role: 'alert', text: res.error });
  return h('div', { class: 'msg ok', role: 'status', text: okText });
}
// Markdown a worker writes, drawn as elements: paragraphs, headings, lists,
// quotes, rules, code, bold, italic and links. Built with nodes and text,
// never markup, so nothing a worker writes can run in the page.
/// A link to show: its site and the end of its path, without the query.
function shortUrl(u) {
  var m = /^https?:\/\/([^/?#]+)([^?#]*)/.exec(String(u || ''));
  if (!m) return u;
  var host = m[1].replace(/^www\./, ''), parts = m[2].split('/').filter(Boolean);
  var tail = parts.length > 2 ? '…/' + parts.slice(-2).join('/') : parts.join('/');
  var out = host + (tail ? '/' + tail : '');
  return out.length > 60 ? out.slice(0, 59) + '…' : out;
}
/// A step's report without the <output name="…"> markers it was asked to
/// wrap its deliverable in: the text inside stays, a self-closing pointer
/// to a file goes. Code blocks are left alone, as written.
function noOutputTags(src) {
  var inFence = false;
  var text = String(src || '').replace(/\r/g, '').split('\n').map(function (line) {
    if (/^\s*(\x60{3}|~{3})/.test(line)) { inFence = !inFence; return line; }
    if (inFence) return line;
    return line.replace(/\s*<output\b[^>]*\/>\s*/gi, '').replace(/<output\b[^>]*>[ \t]*/gi, '').replace(/[ \t]*<\/output\s*>/gi, '');
  }).join('\n');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}
/// Pull requests a worker names in passing: "acme-web PR 596", "acme-web
/// #596", "PR 596 in acme-web", and a bare "PR 596" when the text names
/// only one connected repo. list is /api/repo-links: [{ name, pr }], pr
/// the repo's pull request address less the number. Null: nothing to link.
function prContext(src, list) {
  list = (list || []).filter(function (r) { return r && r.name && r.pr; });
  if (!list.length) return null;
  var esc = function (s) { return String(s).replace(/[.*+?^$|{}()[\]\\]/g, '\\$&'); };
  var names = list.slice().sort(function (a, b) { return b.name.length - a.name.length; }).map(function (r) { return esc(r.name); }).join('|');
  var byName = {}, seen = {}, s = String(src || ''), re = new RegExp('(?<![\\w-])(' + names + ')(?![\\w-])', 'gi'), m;
  list.forEach(function (r) { byName[r.name.toLowerCase()] = r; });
  while ((m = re.exec(s))) seen[m[1].toLowerCase()] = true;
  var hits = Object.keys(seen);
  return { names: names, byName: byName, only: hits.length === 1 ? byName[hits[0]] : null };
}
/// Text cut into plain runs and pull request links: [{ text }, { text, href }].
function prSplit(text, ctx) {
  if (!ctx || !text) return text ? [{ text: text }] : [];
  var W = '(?:PR|pull request)', N = ctx.names;
  var re = new RegExp(
    '(?<![\\w-])(' + N + ')(?:\\s+' + W + ':?\\s*#?|\\s*#)(\\d+)(?!\\w)' +
    '|(?<![\\w-])' + W + ':?\\s*#?(\\d+)\\s+(?:in|on|of|for|at)\\s+(' + N + ')(?![\\w-])' +
    (ctx.only ? '|(?<![\\w-])' + W + ':?\\s*#?(\\d+)(?!\\w)' : ''), 'gi');
  var out = [], last = 0, m;
  while ((m = re.exec(text))) {
    var repo = m[1] ? ctx.byName[m[1].toLowerCase()] : m[4] ? ctx.byName[m[4].toLowerCase()] : ctx.only;
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], href: repo.pr + (m[2] || m[3] || m[5]) });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
/// Set while md() draws, for inline(): the pull requests its text can link.
var mdPrs = null;
function md(src) {
  var outer = mdPrs;
  mdPrs = prContext(src, state.repoLinks);
  var root = h('div', { class: 'prose' });
  var lines = noOutputTags(src).split('\n');
  var FENCE = /^\s*(\x60{3}|~{3})/;
  var i = 0, list = null, para = [], m;
  var flush = function () {
    if (!para.length) return;
    var p = h('p');
    para.join(' ').split(/<br\s*\/?>/i).forEach(function (part, n) { if (n) p.appendChild(h('br')); inline(p, part); });
    root.appendChild(p); para = [];
  };
  while (i < lines.length) {
    var ln = lines[i];
    if (FENCE.test(ln)) {
      flush(); list = null; var code = []; i++;
      while (i < lines.length && !FENCE.test(lines[i])) code.push(lines[i++]);
      i++; root.appendChild(h('pre', null, h('code', { text: code.join('\n') }))); continue;
    }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(ln))) { flush(); list = null; root.appendChild(inline(h('h' + Math.min(6, m[1].length + 2)), m[2].replace(/\s+#+\s*$/, ''))); i++; continue; }
    if ((m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(ln))) {
      flush();
      var ordered = /\d/.test(m[1]);
      if (!list || list.tagName !== (ordered ? 'OL' : 'UL')) { list = h(ordered ? 'ol' : 'ul'); root.appendChild(list); }
      list.appendChild(inline(h('li'), m[2])); i++; continue;
    }
    // A table: a row of cells, then a |---| rule. Workers write them often,
    // and merged into a paragraph they read as a wall of pipes.
    if (/^\s*\|/.test(ln) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      flush(); list = null;
      var cells = function (row) { return row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(function (c) { return c.trim().replace(/\\\|/g, '|'); }); };
      var cell = function (tag, text) {
        var el = h(tag);
        String(text).split(/<br\s*\/?>/i).forEach(function (part, n) { if (n) el.appendChild(h('br')); inline(el, part); });
        return el;
      };
      var head_ = cells(ln);
      i += 2;
      var body_ = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) body_.push(cells(lines[i++]));
      root.appendChild(h('div', { class: 'md-table' }, h('table', null,
        h('thead', null, h('tr', null, head_.map(function (c) { return cell('th', c); }))),
        h('tbody', null, body_.map(function (r) { return h('tr', null, r.map(function (c) { return cell('td', c); })); })))));
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(ln)) { flush(); list = null; root.appendChild(h('hr')); i++; continue; }
    if (/^\s*>/.test(ln)) { flush(); list = null; root.appendChild(inline(h('blockquote'), ln.replace(/^\s*>\s?/, ''))); i++; continue; }
    if (!ln.trim()) { flush(); list = null; i++; continue; }
    if (list && /^\s{2,}\S/.test(ln)) { inline(list.lastChild, ' ' + ln.trim()); i++; continue; }
    list = null; para.push(ln.trim()); i++;
  }
  flush();
  mdPrs = outer;
  return root;
}
function inline(el, text) {
  var re = /\*\*([^*]+)\*\*|__([^_]+)__|\x60([^\x60]+)\x60|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|\*([^*\s][^*]*)\*/g;
  var last = 0, m, ctx = mdPrs, lead = false;
  var prLink = function (href, label) { return h('a', { href: href, target: '_blank', rel: 'noopener noreferrer', title: href, text: label }); };
  // Plain text, its pull requests linked. Lead: the bold just before was
  // "PR:", so a number this opens with is that pull request.
  var plain = function (s) {
    var k = lead && ctx && ctx.only ? /^(\s*)(#?(\d+))(?!\w)/.exec(s) : null;
    lead = false;
    if (k) { if (k[1]) el.appendChild(document.createTextNode(k[1])); el.appendChild(prLink(ctx.only.pr + k[3], k[2])); s = s.slice(k[0].length); }
    prSplit(s, ctx).forEach(function (p) { el.appendChild(p.href ? prLink(p.href, p.text) : document.createTextNode(p.text)); });
  };
  while ((m = re.exec(text))) {
    if (m.index > last) plain(text.slice(last, m.index));
    lead = false;
    if (m[1] || m[2]) { el.appendChild(h('strong', { text: m[1] || m[2] })); lead = /^(?:PR|pull request)\s*:?$/i.test((m[1] || m[2]).trim()); }
    else if (m[3]) el.appendChild(h('code', { text: m[3] }));
    // A bare link, or one whose words are its address, reads as its site
    // and page, not a line of query string; the whole address is its title.
    else if (m[4]) el.appendChild(h('a', { href: m[5], target: '_blank', rel: 'noopener noreferrer', title: m[5], text: m[4] === m[5] ? shortUrl(m[5]) : m[4] }));
    else if (m[6]) el.appendChild(h('a', { href: m[6], target: '_blank', rel: 'noopener noreferrer', title: m[6], text: shortUrl(m[6]) }));
    else if (m[7]) el.appendChild(h('em', { text: m[7] }));
    last = re.lastIndex;
  }
  if (last < text.length) plain(text.slice(last));
  return el;
}
function thinking(text) { return h('div', { class: 'thinking', role: 'status' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), text); }
function busy(button, label) {
  // Held at its width, so "Start it" to "Starting…" doesn't nudge the row.
  var minW = button.style.minWidth;
  button.style.minWidth = button.offsetWidth + 'px';
  button.disabled = true; var was = button.textContent; button.textContent = label;
  return function () { button.disabled = false; button.textContent = was; button.style.minWidth = minW; };
}
function head(title, sub, action, eyebrow) {
  return h('header', { class: 'page-head' },
    h('div', null, eyebrow ? h('div', { class: 'eyebrow', text: eyebrow }) : null, h('h1', { class: 'page-title', text: title }), sub ? h('p', { class: 'page-sub', text: sub }) : null),
    action || null);
}
/// A titled section, the title in the card's header bar. Flush drops the
/// padding, for a list whose rows pad themselves.
function card(id, title, action, body, flush) {
  return h('section', { class: 'sec', 'aria-labelledby': id },
    h('div', { class: 'sec-head' }, h('h2', { id: id, class: 'label', text: title }), action || null),
    h('div', { class: 'sec-body' + (flush ? ' flush' : '') }, body));
}
/// One row of a settings-style page: what it is and why on the left, its
/// controls on the right. Worker settings and its triggers share it, so they
/// read alike. opts.note sits beside the title (a "Saved"); opts.danger
/// gives the red edge of the rows that stop or remove something.
function settingRow(title, sub, body, opts) {
  opts = opts || {};
  return h('section', { class: 'panel pad sgroup' + (opts.danger ? ' danger' : '') },
    h('div', null, h('h2', { class: 'section-title', style: 'display:flex;align-items:baseline' }, title, opts.note || null), sub ? h('p', { class: 'faint', style: 'margin-top:4px', text: sub }) : null),
    h('div', { class: 'stack' }, body));
}
/// A card that opens something: a click anywhere on it, or Enter or Space
/// when it has focus. Buttons and links inside keep their own clicks.
function openCard(cls, label, open) {
  var el = h('article', { class: cls + ' clickable', role: 'link', tabindex: '0', 'aria-label': label });
  var inner = 'button, a, input, select, textarea, summary, label';
  el.onclick = function (e) { var hit = e.target && e.target.closest ? e.target.closest(inner) : null; if (hit && hit !== el && el.contains(hit)) return; open(); };
  el.onkeydown = function (e) { if (e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } };
  for (var i = 3; i < arguments.length; i++) append(el, arguments[i]);
  return el;
}
function kpiIcon(name, tone) { return h('span', { class: 'kpi-ic' + (tone ? ' ' + tone : ''), 'aria-hidden': 'true' }, icon(name, 19)); }
function emptyState(title, sub, action) {
  return h('div', { class: 'panel empty' }, h('div', { class: 'quote', text: title }), sub ? h('p', { text: sub }) : null,
    action ? h('div', { style: 'margin-top:18px' }, action) : null);
}
function go(tab, extra) {
  // People lives in Setup; every way to it lands there.
  if (tab === 'people') { tab = 'setup'; extra = Object.assign({}, extra, { setupTab: 'people' }); }
  if (extra && extra.teamId && extra.teamId !== state.teamId) state.teamTab = null;
  if (extra && extra.processId && extra.processId !== state.processId) state.processView = null;
  state.tab = tab; state.hashQuery = null; if (extra) Object.assign(state, extra);
  try { history.pushState(null, '', '#' + hashFor()); } catch (e) {}
  // No scroll here: the page on screen stays put until the next one is
  // up, and render() takes a new page to the top as it swaps in.
  render();
}
// The worker's sticky header changes height (a now bar comes and goes):
// kept in --wk-sticky-h, so a table's header can stick just under it.
(function () {
  if (typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined' || !document.body) return;
  var watched = null;
  var measure = function () { if (watched) document.documentElement.style.setProperty('--wk-sticky-h', Math.round(watched.getBoundingClientRect().height) + 'px'); };
  var ro = new ResizeObserver(measure);
  new MutationObserver(function () {
    var s = document.querySelector('.wk-sticky');
    if (s === watched) return;
    if (watched) ro.unobserve(watched);
    watched = s;
    if (s) { ro.observe(s); measure(); }
  }).observe(document.body, { childList: true, subtree: true });
})();
// A card's sticky head is "stuck" once the card's top has scrolled above it:
// marked .is-stuck, so it draws the top edge the card no longer shows.
(function () {
  var queued = false;
  var mark = function () {
    queued = false;
    document.querySelectorAll('.tcard > .tbar, .sec > .sec-head, .lb-card > .lb-head').forEach(function (head) {
      if (window.getComputedStyle(head).position !== 'sticky') { head.classList.remove('is-stuck'); return; }
      var card = head.parentElement;
      // At rest the head sits just inside the card's top border (clientTop):
      // only further down than that has the card's top scrolled away.
      head.classList.toggle('is-stuck', head.getBoundingClientRect().top - card.getBoundingClientRect().top > card.clientTop + 0.5);
    });
  };
  window.addEventListener('scroll', function () { if (!queued) { queued = true; requestAnimationFrame(mark); } }, { passive: true });
})();
function openWorker(id) { go('worker', { workerId: id, workerTab: 'talk' }); }
function openRun(runId) { go('run', { runId: runId }); }

