// ---- setup (org) -------------------------------------------------------

/// Everything an admin sets up, in one place, one page at a time: how
/// ready the server is, the org, its workers' rules, and what they connect
/// to. A grouped list beside the page picks one.
var SETUP = [
  { group: null, pages: [['ready', 'Readiness', 'What this server needs so workers can do their jobs.']] },
  { group: 'Organization', pages: [
    ['general', 'General', 'Its name, the address people use, and the time zone schedules run in.'],
    ['people', 'People', 'Who can use the workers, their roles, invites and who is asking to join.'],
    ['teams', 'Groups', 'Groups of people. A worker set to "my team may ask it" is open to everyone who shares a team with its manager.'],
    ['signin', 'Sign-in', 'Let people sign in with the company account (Okta, Entra ID, Google — anything that speaks OpenID Connect).'],
    ['records', 'Records', 'How long the decision log, finished runs and each run’s step-by-step activity are kept. Older ones are deleted each night. Left blank, records stay forever and run activity a week.'],
    ['move', 'Move org', 'Take every worker, team and process to another server in one file, or bring them in from one. No keys go.'],
    ['history', 'History', 'Every change to the org’s workers, teams, processes and setup: who made it, what it changed, and the org as it was then.']] },
  { group: 'Workers', pages: [
    ['hiring', 'Hiring', 'Who may hire, what their workers may cost before a hire needs approval, and who approves.'],
    ['roles', 'Role catalog', 'Approved jobs on the Hire page. Hiring one skips the interview, and its tools need no approver.'],
    ['tuning', 'Tuning', 'What keeps going wrong across every worker, and the fix for each: tools their runs are refused, and steps that stop for an OK every time.'],
    ['handbook', 'Handbook', 'What every worker reads after its job: names, project keys, who owns what, house style.'],
    ['spending', 'Spending', 'From the top down: what the whole org may spend, what each person gets unless you say otherwise, and what each worker may spend.'],
    ['capacity', 'Capacity', 'Whether this server is the right size, and how many questions and code runs every worker together may have going at once.'],
    ['permissions', 'Permissions', 'What workers may do on this server without asking: read only, edit files, run listed commands, or everything.'],
    ['redaction', 'Data protection', 'Who may see each repo’s code, ground rules for every worker, what reaches Slack, and secrets and customer data workers must not repeat or keep.'],
    ['models', 'Models', 'Which model each tier means, a model limit for workers that don’t write code, and model ids on Bedrock or Vertex.']] },
  { group: 'Connections', pages: [
    ['tools', 'Tools', 'The MCP servers workers here can use, and which workers have each.'],
    ['secrets', 'Secrets', 'Keys the tools and the server use. Changes apply at once, no restart.'],
    ['toolchains', 'Toolchains', 'Java, Node, Python, Go or any archive, for workers and repo tests. Downloaded onto the server: no rebuild, no restart.'],
    ['repos', 'Repos & workspaces', 'Repos workers can change, and workspaces that group them.'],
    ['databases', 'Databases', 'Databases published from overdb that workers can read through the overdb tool. Read-only, with every query logged.'],
    ['apis', 'APIs', 'APIs published from overapi, each a tool workers can call. Read-only unless you allow writes.'],
    ['systems', 'Apps to test', 'Apps workers can open in a browser that’s already signed in, to QA them on the environment a ticket names.'],
    ['offers', 'From desktops', 'Setups people published from the overcli app, to connect and install.'],
    ['servers', 'Other servers', 'Other overcli servers in the company, to watch from Activity.']] }
];
// The old Rules tab's address opens its first page.
var SETUP_OLD = { rules: 'general' };
var SETUP_RULES = { general: 1, teams: 1, signin: 1, records: 1, hiring: 1, roles: 1, spending: 1, capacity: 1, servers: 1, redaction: 1, models: 1, permissions: 1 };
var SETUP_LEARN = { history: 'setup--history', move: 'setup--move-org',offers: 'setup--from-desktops', ready: 'setup--readiness', tools: 'setup--tools', repos: 'setup--repos', databases: 'setup--databases', apis: 'setup--apis', systems: 'setup--apps-to-test', secrets: 'setup--secrets', toolchains: 'setup--toolchains', handbook: 'setup--handbook', capacity: 'setup--capacity', people: 'people', permissions: 'setup--permissions', redaction: 'setup--data-protection', models: 'setup--models' };
/// Words people search for that a Setup page's own title and blurb don't
/// say, so the finder takes "concurrency" to Capacity.
var SETUP_WORDS = {
  ready: 'health status checklist setup problems missing',
  general: 'org name url address domain timezone time zone',
  teams: 'groups people members departments',
  signin: 'sso okta entra google oidc openid login single sign-on',
  records: 'retention history audit log delete keep days',
  move: 'migrate migration export import transfer backup new server cloud bundle',
  history: 'versions version control git commits changes diff difference audit who changed undo restore rollback roll back revert backup remote repository disaster recovery',
  hiring: 'hire approve approval allowance web pages fetch browsing urls',
  roles: 'roles catalog templates jobs starter',
  tuning: 'tune improve refused blocked approvals approval waiting problems fix patterns health',
  handbook: 'context instructions knowledge style guide prompt',
  spending: 'budget cost money spend dollars usd cap alert limit',
  people: 'users members invite invitations roles admins approvers hirers access join offboard sign out',
  capacity: 'work at once concurrency concurrent parallel parallelism simultaneous limit limits throttle queue slots load cpu memory capacity performance answers code runs',
  permissions: 'access tools shell commands allow list allowlist sandbox',
  redaction: 'redact scrub mask secrets passwords keys tokens security privacy pii personal customer data sensitive tools ephemeral purge gdpr leak leakage exfiltration source code repo access audience ground rules conduct policy slack connect shared channels external guardrail bedrock',
  models: 'bedrock vertex model ids provider aws gcp tier tiers fast thinking ceiling limit cost cheaper expensive opus sonnet haiku fable',
  tools: 'mcp servers integrations connectors',
  secrets: 'keys tokens credentials env environment api key',
  toolchains: 'java node python go jdk runtime build sdk',
  repos: 'git github gitlab bitbucket repositories workspaces branches',
  databases: 'overdb sql postgres mysql data',
  apis: 'overapi http rest endpoints',
  systems: 'qa test browser apps environments staging',
  offers: 'desktop app publish import',
  servers: 'fleet other servers departments'
};
/// The Setup pages a search names: every word somewhere in the page's
/// title, blurb, group or extra words. Best first: a title hit.
function setupMatches(q, setup, words) {
  var terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  var out = [];
  setup.forEach(function (g) {
    g.pages.forEach(function (p) {
      var title = p[1].toLowerCase();
      var hay = [title, p[2], g.group || '', words[p[0]] || ''].join(' ').toLowerCase();
      if (!terms.every(function (t) { return hay.indexOf(t) >= 0; })) return;
      out.push({ id: p[0], title: p[1], sub: (g.group ? g.group + ' · ' : '') + p[2], score: terms.some(function (t) { return title.indexOf(t) >= 0; }) ? 0 : 1 });
    });
  });
  return out.sort(function (a, b) { return a.score - b.score; }).slice(0, 5);
}
// end of setupMatches
function viewSetup() {
  if (SETUP_OLD[state.setupTab]) state.setupTab = SETUP_OLD[state.setupTab];
  var tab = state.setupTab || 'ready', page = null, group = null;
  SETUP.forEach(function (g) { g.pages.forEach(function (p) { if (p[0] === tab) { page = p; group = g.group; } }); });
  if (!page) { tab = 'ready'; page = SETUP[0].pages[0]; }
  var pick = function (id) { state.setupTab = id; state.tsEdit = null; render(); };
  var buttons = setupButtons = {};
  var rail = h('nav', { class: 'nav setup-rail', 'aria-label': 'Setup pages' }, SETUP.map(function (g) {
    return [g.group ? h('div', { class: 'group', text: g.group }) : null].concat(g.pages.map(function (p) {
      return (buttons[p[0]] = h('button', { 'aria-current': p[0] === tab ? 'page' : null, onclick: function () { pick(p[0]); } }, p[1]));
    }));
  }));
  var narrow = h('select', { class: 'setup-pick', 'aria-label': 'Setup page', onchange: function (e) { pick(e.target.value); } }, SETUP.map(function (g) {
    var opts = g.pages.map(function (p) { return h('option', { value: p[0], text: p[1], selected: p[0] === tab }); });
    return g.group ? h('optgroup', { label: g.group }, opts) : opts;
  }));
  // People asking to join, as on the org menu's People.
  if (state.counts && state.counts.people) setupNavNote('people', String(state.counts.people), 'need');
  // What still needs doing, as a light beside its page.
  Promise.all([api('GET', '/api/admin/health').catch(function () { return { ok: false }; }), api('GET', '/api/tools').catch(function () { return { ok: false }; })]).then(function (r) {
    var mark = function (id, cls, why) { var b = buttons[id]; if (b && !b.querySelector('.light, .rd-navm')) b.appendChild(h('span', { class: 'light ' + cls, title: why, 'aria-label': why })); };
    var items = r[0].ok === false ? [] : r[0].items || [];
    var sso = items.filter(function (i) { return i.name === 'Company sign-in'; })[0];
    var missing = r[1].ok === false ? [] : r[1].missing || [];
    var installed = r[1].ok === false || !r[1].tools ? 0 : r[1].tools.length;
    // Tools: how many, or how many are missing, from the list already here.
    if (missing.length) { setupNavNote('tools', missing.length + ' missing', 'bad'); mark('ready', 'need', 'Something needs setting up'); }
    else if (installed) setupNavNote('tools', '✓ ' + installed);
    if (items.some(function (i) { return !i.ok && i.name !== 'Company sign-in'; })) mark('ready', 'need', 'Something needs setting up');
    if (sso && !sso.ok) mark('signin', '', 'Off');
  });
  var learn = SETUP_LEARN[tab] || 'setup--rules-spending-and-sign-in';
  var headNode = head(page[1], page[2],
    h('a', { class: 'btn small', href: '/docs/admins#' + learn, target: '_blank', rel: 'noopener', text: 'Learn more ↗' }), null);
  setChrome([['Setup', function () { go('setup', { setupTab: 'ready' }); }]].concat(group ? [[group]] : [], [[page[1]]]));
  var body = tab === 'people' ? viewPeople() : tab === 'move' ? viewMoveOrg() : tab === 'history' ? viewOrgHistory() : tab === 'tuning' ? viewOrgTuning() : tab === 'capacity' ? viewCapacity() : tab === 'offers' ? viewOffers() : tab === 'tools' ? viewTools() : tab === 'repos' ? viewRepos() : tab === 'databases' ? viewDatabases() : tab === 'apis' ? viewApis() : tab === 'systems' ? viewSystems() : tab === 'secrets' ? viewSecrets() : tab === 'toolchains' ? viewToolchains() : tab === 'handbook' ? viewHandbook() : SETUP_RULES[tab] ? viewRules(tab) : readiness();
  return body.then(function (nodes) {
    // People keeps its own heading, which carries Invite people.
    return [h('div', { class: 'setup' }, rail, h('div', { class: 'setup-body' }, narrow, tab === 'people' ? null : headNode, tab === 'ready' || tab === 'people' ? nodes : nodes.slice(1)))];
  });
}

/// Setup → Tuning: what keeps going wrong across every worker, counted
/// from their runs, each with its org-level fix a click away. A suggestion
/// goes away by itself once its fix is in.
function viewOrgTuning() {
  var top = head('Tuning');
  if (!state.me || !state.me.admin) return Promise.resolve([top, emptyState('Only an admin can tune the org.', 'Each worker’s own Tuning tab is for its manager.')]);
  return api('GET', '/api/admin/tuning').then(function (r) {
    if (r.ok === false) return [top, msg(r)];
    var intro = h('p', { class: 'muted', style: 'margin:0 0 4px;max-width:84ch', text: 'Read from ' + r.runsRead + ' runs over the last ' + r.days + ' days. These are problems no single worker’s page can fix. Each one leaves this list once its fix is in.' });
    if (!r.suggestions.length) return [top, intro, emptyState('Nothing to tune right now.', 'No tool keeps being refused, nobody keeps asking for a worker they can’t use, no step stops for an OK that’s always given, and nothing runs on a pricier model than its work needs.')];
    var cards = r.suggestions.map(function (s) {
      var out = h('div', { 'aria-live': 'polite', style: 'font-size:13px' });
      var go_ = h('button', { class: 'btn go small', text: s.apply });
      var card = h('section', { class: 'panel pad stack', style: 'gap:8px' },
        h('div', { class: 'row', style: 'gap:10px;justify-content:space-between;align-items:baseline' },
          h('b', { style: 'font-size:14.5px', text: s.title }),
          h('span', { class: 'faint', style: 'font-size:12.5px', text: s.runs + (s.unit === 'asks' ? (s.runs === 1 ? ' ask' : ' asks') : s.unit === 'turns' ? (s.runs === 1 ? ' turn' : ' turns') : (s.runs === 1 ? ' run' : ' runs')) + ' · last ' + ago(s.lastAt) })),
        h('p', { style: 'margin:0;font-size:13.5px;line-height:1.55;max-width:84ch', text: s.why }),
        h('div', { class: 'row', style: 'gap:10px;align-items:center' }, go_, out));
      go_.onclick = function () {
        // A flow change: its manager drafts and tries it on the worker's Tuning tab.
        if (s.action && s.action.kind === 'tuneFlow') { state.tuneAsk = { workerId: s.action.workerId, text: s.action.ask, title: s.title, why: s.why }; go('worker', { workerId: s.action.workerId, workerTab: 'tuning' }); return; }
        var restore = busy(go_, 'Applying…');
        api('POST', '/api/admin/tuning/apply', { id: s.id }).then(function (x) {
          restore(); out.textContent = '';
          if (x.ok === false) { out.appendChild(msg(x)); return; }
          go_.disabled = true;
          card.style.opacity = '0.6';
          out.appendChild(msg(x, 'Done. It’s in the decision log.' + (x.undo ? ' ' + x.undo : '')));
        });
      };
      return card;
    });
    return [top, intro].concat(cards);
  });
}

/// Setup → Move org: the whole org out to a file, or a file from another
/// server in, for admins. An import shows its dry run first; nothing lands
/// until Import. No secret is ever in the file (orgBundle.ts).
function viewMoveOrg() {
  var top = head('Move org');
  if (!state.me || !state.me.admin) return Promise.resolve([top, emptyState('Only an admin can move the org.', 'Ask an admin to export it or import a file here.')]);
  var plural = function (n, one, many) { return n + ' ' + (n === 1 ? one : many); };

  // Export: download the file, then say what's in it and what isn't.
  var exOut = h('div', { 'aria-live': 'polite' });
  var exBtn = h('button', { class: 'btn go', text: 'Download the org file' });
  exBtn.onclick = function () {
    var restore = busy(exBtn, 'Exporting…');
    api('GET', '/api/org/export').then(function (r) {
      restore(); exOut.textContent = '';
      if (r.ok === false) { exOut.appendChild(msg(r)); return; }
      var a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(r.bundle, null, 2)], { type: 'application/json' })), download: r.filename });
      document.body.appendChild(a); a.click(); a.remove();
      var b = r.bundle;
      append(exOut, [h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'Downloaded ' + r.filename + ': ' + plural(b.workers.length, 'worker', 'workers') + ', ' + plural(b.teams.length, 'team', 'teams') + ', ' + plural(b.processes.length, 'process', 'processes') + '. On the new server, open Setup → Move org and import it. Keep the file safe: it holds every worker’s journal. Not in it:' }),
        h('ul', { style: 'margin:4px 0 0;padding-left:18px;font-size:13px' }, r.left.map(function (l) { return h('li', { class: 'faint', text: l }); }))]);
    });
  };
  var exportCard = h('section', { class: 'panel pad stack' },
    h('h2', { class: 'section-title', style: 'margin:0', text: 'Export this org' }),
    h('p', { class: 'hint', style: 'font-size:13px;margin:0', text: 'One file with every worker, team and process (each worker’s trust, manager, who it reports to, triggers, tool scopes, what it knows and its journal) and the org’s setup: its rules and budgets, role catalog, handbook, tools, repos, workspaces, databases and APIs. No key, token or password is ever written to it: each tool, database and API goes as its setup with the values removed, and waits on the new server for an admin to type them. Webhook triggers get new addresses there. Who the server is (its name, address, sign-in and admins) stays as it is.' }),
    h('div', null, exBtn), exOut);

  // Import: read the file, show the dry run, then import on a click.
  var bundle = null;
  var file = h('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Org file to import', style: 'font-size:13px' });
  var start = h('input', { type: 'checkbox' });
  // Vouching: the admin says the file is their own org, so trust and
  // managers come along without a matching Slack workspace.
  var vouch = h('input', { type: 'checkbox' });
  var imOut = h('div', { class: 'stack', 'aria-live': 'polite' });
  var verbs = { added: ['go', 'Added'], updated: ['go', 'Updated'], alreadyHere: ['plain', 'Already here'], failed: ['bad', 'Can’t come'] };
  var planned = { added: ['go', 'Will be added'], updated: ['go', 'Will be updated'], alreadyHere: ['plain', 'Already here'], failed: ['bad', 'Can’t come'] };
  var report = function (r) {
    var v = r.dryRun ? planned : verbs;
    var tag = function (s) { return h('span', { class: 'tag ' + v[s][0], text: v[s][1] }); };
    var rows = function (title, list, line) {
      return list.length ? [h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: title + ' (' + list.length + ')' }))].concat(list.map(line)) : [];
    };
    return [h('p', { class: r.dryRun ? 'hint' : 'msg ok', style: 'font-size:13px;margin:0', text: (r.dryRun ? 'Nothing has changed yet. ' : '') + r.trustWhy })]
      .concat(rows('Workers', r.workers, function (w) {
        return h('div', { class: 'srow', style: 'align-items:flex-start' },
          h('div', { class: 'stack', style: 'gap:2px;min-width:0;flex:1' }, h('b', { text: w.name }),
            h('span', { class: 'faint', style: 'font-size:12.5px', text: w.status === 'failed' ? w.error : [w.trust, 'managed by ' + w.manager].concat(w.paused ? ['paused'] : []).join(' · ') }),
            w.notes.length ? h('span', { class: 'faint', style: 'font-size:12.5px', text: w.notes.join(' ') }) : null),
          tag(w.status));
      }))
      .concat(rows('Teams', r.teams, function (t) { return h('div', { class: 'srow' }, h('span', { text: t.name + (t.error ? ' — ' + t.error : '') }), tag(t.status)); }))
      .concat(rows('Processes', r.processes, function (p) { return h('div', { class: 'srow' }, h('span', { text: p.name + (p.error ? ' — ' + p.error : '') }), tag(p.status)); }))
      .concat(rows('Setup', r.setup || [], function (s) {
        var said = r.dryRun
          ? { added: ['go', 'Will be added'], updated: ['go', 'Will be updated'], alreadyHere: ['', 'Already here'], waiting: ['need', 'Will wait for keys'], skipped: ['', 'Left out'], failed: ['bad', 'Can’t come'] }
          : { added: ['go', 'Added'], updated: ['go', 'Updated'], alreadyHere: ['', 'Already here'], waiting: ['need', 'Waiting for keys'], skipped: ['', 'Left out'], failed: ['bad', 'Failed'] };
        var t = said[s.status] || ['', s.status];
        var kinds = { rules: 'Rules', handbook: 'Handbook', tool: 'Tool', repo: 'Repo', workspace: 'Workspace', database: 'Database', api: 'API' };
        return h('div', { class: 'srow', style: 'align-items:flex-start' },
          h('div', { class: 'stack', style: 'gap:2px;min-width:0;flex:1' }, h('span', null, h('span', { class: 'faint', text: (kinds[s.kind] || s.kind) + ' · ' }), h('b', { text: s.name })),
            s.note || s.where ? h('span', { class: 'faint', style: 'font-size:12.5px', text: [s.where ? 'On ' + s.where + '.' : '', s.note || ''].join(' ').trim() }) : null),
          h('span', { class: 'tag ' + t[0], text: t[1] }));
      }))
      .concat(r.needsKeys.length ? [h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'Tools that need their keys here' }))].concat(r.needsKeys.map(function (k) {
        return h('div', { class: 'srow' }, h('span', { class: 'mono', text: k.tool }), h('span', { class: 'faint', style: 'font-size:12.5px', text: 'for ' + k.workers.join(', ') }));
      })) : [])
      .concat(r.notes.map(function (n) { return h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: n }); }));
  };
  var send = function (dryRun, btn) {
    var restore = busy(btn, dryRun ? 'Checking…' : 'Importing…');
    api('POST', '/api/org/import', { bundle: bundle, dryRun: dryRun, start: start.checked, keepTrust: vouch.checked }).then(function (r) {
      restore(); imOut.textContent = '';
      if (r.ok === false) { imOut.appendChild(msg(r)); return; }
      append(imOut, report(r.report));
      if (!dryRun) { bundle = null; file.value = ''; return; }
      var todo = r.report.workers.concat(r.report.teams, r.report.processes, r.report.setup || []).filter(function (x) { return x.status === 'added' || x.status === 'updated' || x.status === 'waiting'; }).length;
      var go_ = h('button', { class: 'btn go', text: todo ? 'Import' : 'Nothing new to import', disabled: !todo });
      go_.onclick = function () { send(false, go_); };
      vouch.onchange = function () { send(true, go_); };
      append(imOut, [h('div', { class: 'stack', style: 'gap:10px;border-top:1px solid var(--line);padding-top:12px' },
        !r.report.keepsTrust || vouch.checked ? h('label', { class: 'row', style: 'gap:8px;font-size:13.5px' }, vouch, 'This is our own org: keep each worker’s trust, manager and reporting line, and its rules. Only for a file you exported yourself.') : null,
        h('label', { class: 'row', style: 'gap:8px;font-size:13.5px' }, start, 'Start them running here now. Leave off while the old copies still run: two copies would do the same work twice.'),
        h('div', { class: 'row', style: 'gap:8px' }, go_, h('button', { class: 'btn quiet', text: 'Cancel', onclick: function () { bundle = null; file.value = ''; imOut.textContent = ''; } })))]);
    });
  };
  file.onchange = function () {
    var f = file.files && file.files[0];
    imOut.textContent = '';
    if (!f) return;
    f.text().then(function (t) {
      try { bundle = JSON.parse(t); } catch (e) { bundle = null; imOut.appendChild(msg({ ok: false, error: 'That isn’t an org file: it isn’t JSON.' })); return; }
      var check = h('button', { class: 'btn', text: 'Check' });
      imOut.appendChild(check);
      send(true, check);
    });
  };
  var importCard = h('section', { class: 'panel pad stack' },
    h('h2', { class: 'section-title', style: 'margin:0', text: 'Import an org file' }),
    h('p', { class: 'hint', style: 'font-size:13px;margin:0', text: 'Choose a file exported from another server. You see what would land first: each worker’s trust and manager, and which tools need their keys here. From the same Slack workspace, trust, managers and reporting lines come along; from another workspace’s org, each worker arrives on probation with you as its manager. Workers land paused unless you start them. Importing the same file again leaves what already came alone.' }),
    h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'Moving from the overcli app? In the app: Settings → Your org → Move everything. No file needed.' }),
    file, imOut);
  return Promise.resolve([top, exportCard, importCard]);
}

/// Setup → Capacity: what the last week says about the server's size, each
/// day's busiest against the limits, then the limits themselves.
function viewCapacity() {
  return Promise.all([api('GET', '/api/admin/capacity').catch(function () { return { ok: false }; }), viewRules('capacity')]).then(function (r) {
    var rules = r[1];
    return [rules[0], capacityPanel(r[0]), h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: 'Limits' }))].concat(rules.slice(1));
  });
}

var CAPACITY_TONE = { more: ['bad', 'Needs more'], raise: ['waiting', 'Work is waiting'], learning: ['plain', 'Learning'], right: ['ok', 'About right'], less: ['ok', 'Could use less'] };
function capacityPanel(c) {
  if (!c || c.ok === false) return h('section', { class: 'panel pad' }, msg(c && c.error ? c : { ok: false, error: 'Couldn’t read how busy the server has been.' }));
  var a = c.assessment, tone = CAPACITY_TONE[a.verdict] || CAPACITY_TONE.right;
  // Each day's busiest, from the hours.
  var byDay = {};
  (c.hours || []).forEach(function (x) {
    var d = new Date(x.at), k = d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
    var b = byDay[k] || (byDay[k] = { at: x.at, answers: 0, code: 0, cpu: 0, waited: 0 });
    b.answers = Math.max(b.answers, x.answersPeak); b.code = Math.max(b.code, x.codePeak); b.cpu = Math.max(b.cpu, x.cpuPeak);
    b.answersCap = x.answersCap; b.codeCap = x.codeCap; b.waited += x.answersWaitN + x.codeWaitN;
  });
  var days = Object.keys(byDay).map(function (k) { return byDay[k]; }).sort(function (x, y) { return y.at - x.at; }).slice(0, 7);
  var cell = function (n, cap) {
    var pct = cap ? Math.min(100, (n / cap) * 100) : 0;
    return h('span', { class: 'cap-cell' }, h('div', { class: 'meter' + (cap && n >= cap ? ' over' : '') }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })),
      h('span', { class: 'n', text: cap ? n + ' of ' + cap : n + ' · no limit' }));
  };
  var grid = days.length ? h('div', { class: 'cap-days' },
    [h('span', { class: 'cap-h', text: 'Day' }), h('span', { class: 'cap-h', text: 'Answers at once' }), h('span', { class: 'cap-h', text: 'Code runs at once' }), h('span', { class: 'cap-h cap-cpu', text: 'CPU' })].concat(
      days.map(function (d) {
        return [h('span', null, new Date(d.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), d.waited ? h('span', { class: 'badge waiting', style: 'margin-left:8px', title: 'Something waited for a place this day', text: 'waited' }) : null),
          cell(d.answers, d.answersCap), cell(d.code, d.codeCap), h('span', { class: 'n cap-cpu faint', text: Math.round(d.cpu * 100) + '%' })];
      }).reduce(function (x, y) { return x.concat(y); }, [])))
    : h('p', { class: 'faint', text: 'Nothing recorded yet. It notes how busy the server is once a minute.' });
  // What the verdict is judged on: the week, or only since a resize or a start-over.
  var judgedOn = a.since
    ? 'Judged on busy hours since ' + new Date(a.since.at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + (a.since.why === 'resized' ? ', when the machine was resized.' : ', when it was set to start afresh.')
    : 'Judged on the last week of busy hours.';
  // For a change the machine's size doesn't show (or one from before sizes were noted).
  var startOver = h('button', { class: 'btn small quiet', type: 'button', text: 'Judge from now on', title: 'Ignore what came before: after a resize it can’t see, or any change that makes last week no guide.' });
  startOver.onclick = function () {
    if (!window.confirm('Judge the server’s size only on what happens from now on? Until it has a couple of days to go on, it will say it is learning. The chart keeps every day.')) return;
    var restore = busy(startOver, 'Starting afresh…');
    api('POST', '/api/admin/capacity/start-over', {}).then(function (x) { restore(); if (x.ok === false) { alert(x.error); return; } render(); });
  };
  return h('section', { class: 'panel pad stack' },
    h('div', { class: 'row', style: 'gap:10px;align-items:center;flex-wrap:wrap' }, h('span', { class: 'badge ' + tone[0], text: tone[1] }), h('h2', { class: 'section-title', style: 'margin:0', text: a.title })),
    h('p', { class: 'hint', style: 'font-size:13px', text: a.detail }),
    h('div', { class: 'row', style: 'gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap' },
      h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Each day’s busiest moment, against the limits then. ' + judgedOn }),
      startOver),
    grid);
}

/// The handbook every worker reads after its job: names, project keys, who
/// owns what, house style. Written once, here.
function viewHandbook() {
  return api('GET', '/api/handbook').then(function (r) {
    var top = head('Handbook');
    if (r.ok === false) return [top, msg(r)];
    var ta = h('textarea', { 'aria-label': 'Handbook', style: 'min-height:420px;font-size:14px;line-height:1.6', placeholder: 'Our product is Acme CRM: accounts, contacts, pipelines and quotes.\n\nWhere work is tracked: WEB (the web app), API (the platform), OPS (infrastructure).\nOwners: pipelines, Sam; quotes, Pat.\nHouse style: plain words, no buzzwords, link the ticket.' });
    ta.value = r.text || '';
    var count = h('span', { class: 'faint', style: 'font-size:12.5px' });
    var sync = function () { count.textContent = ta.value.length.toLocaleString() + ' / 12,000 characters'; };
    ta.oninput = sync; sync();
    var out = h('div', { 'aria-live': 'polite' });
    var save = h('button', { class: 'btn go', text: 'Save the handbook' });
    save.onclick = function () {
      var restore = busy(save, 'Saving…');
      api('POST', '/api/handbook', { text: ta.value }).then(function (x) { restore(); out.textContent = ''; out.appendChild(msg(x, 'Saved. Every worker reads it from its next run.')); });
    };
    if (!r.canEdit) ta.readOnly = true;
    return [top, h('section', { class: 'panel pad stack' },
      h('p', { class: 'hint', style: 'font-size:13px', text: 'Every worker reads this after its own job, before every run and every answer. Put what any of them should know: what the products are called, where work is tracked, who owns what, how you like things written. Keep it short; it costs a little on every run.' }),
      ta, h('div', { class: 'foot' }, r.canEdit ? save : h('span', { class: 'faint', text: 'An admin keeps this.' }), count, out))];
  });
}

/// Code repos workers may change by pushing branches: connect one, then let
/// a worker work on it.
/// Setups people published from their desktops: each tool, repo and
/// workspace with what it takes to have it here — keys typed in, a repo
/// connected, a workspace made from repos already connected.
function viewOffers() {
  return api('GET', '/api/setup/offers').then(function (x) {
    var top = head('From desktops');
    if (x.ok === false) return [top, msg(x)];
    if (!x.offers.length) return [top, emptyState('Nothing published yet.', 'In the overcli app: Settings → Your org → Publish my setup. Pick the workspaces, repos and tools this server should have; they land here for you to install. To bring every worker, team and process from the app at once, use Settings → Your org → Move everything there.')];
    var done = function (label) { return h('span', { class: 'tag go', text: '✓ ' + label }); };
    return [top].concat(x.offers.map(function (o) {
      var out = h('div', { 'aria-live': 'polite' });
      var after = function (r, okText) { out.textContent = ''; out.appendChild(msg(r, okText)); if (r.ok !== false) setTimeout(render, 700); };
      var toolRow = function (t) {
        if (t.installed) return h('div', { class: 'srow' }, h('div', { class: 'stack', style: 'gap:2px;min-width:0' }, h('b', { text: t.name }), h('span', { class: 'faint mono', text: t.kind === 'http' ? t.url : [t.command].concat(t.args || []).join(' ') })),
          done(o.installed.indexOf(t.name) >= 0 ? 'Installed with the keys sent' : 'Installed'));
        var inputs = t.envKeys.map(function (k) { return { k: k, where: 'env', el: h('input', { type: 'password', placeholder: 'Paste its value', 'aria-label': k + ' for ' + t.name, autocomplete: 'off' }) }; })
          .concat(t.headerKeys.map(function (k) { return { k: k, where: 'headers', el: h('input', { type: 'password', placeholder: 'Paste its value', 'aria-label': k + ' header for ' + t.name, autocomplete: 'off' }) }; }));
        // A program that lives on that Mac isn't on this server: installed as
        // it is, the tool would never start.
        var macOnly = t.kind !== 'http' && /(^|\s)\/(Users|home)\//.test([t.command].concat(t.args || []).join(' '));
        var install = h('button', { class: 'btn go small', text: 'Install' });
        install.onclick = function () {
          var env = {}, headers = {};
          inputs.forEach(function (i) { if (i.el.value) (i.where === 'env' ? env : headers)[i.k] = i.el.value; });
          var restore = busy(install, 'Installing…');
          api('POST', '/api/admin/tools', { tool: { name: t.name, kind: t.kind, command: t.command || '', args: t.args || [], url: t.url || '', env: env, headers: headers } }).then(function (r) { restore(); after(r, t.name + ' is installed.'); });
        };
        if (macOnly) install = h('button', { class: 'btn small', text: 'Find it in the catalog', onclick: function () { state.setupTab = 'tools'; render(); } });
        return h('div', { class: 'srow', style: 'align-items:flex-start' },
          h('div', { class: 'stack', style: 'gap:8px;min-width:0;flex:1' }, h('b', { text: t.name }), h('span', { class: 'faint mono', style: 'overflow-wrap:anywhere', text: t.kind === 'http' ? t.url : [t.command].concat(t.args || []).join(' ') }),
            macOnly ? h('p', { class: 'msg err', style: 'font-size:13px;margin:0;max-width:640px', text: 'This runs a program from that Mac, which isn’t on this server, so installed as it is it would never start. Add ' + t.name + ' from the tool catalog instead, or with a command the server can run (npx, uvx, docker).' })
              : inputs.length ? h('div', { class: 'stack', style: 'gap:10px;max-width:460px' }, inputs.map(function (i) {
                return h('label', { class: 'field' }, h('span', { class: 'mono', style: 'font-size:12.5px', text: i.k + (i.where === 'headers' ? ' (header)' : '') }), i.el);
              }), h('span', { class: 'faint', style: 'font-size:12px', text: 'Use a service account or bot token made for the org, not a person’s own: every worker that uses this tool acts with it.' })) : null),
          install);
      };
      // How each repo can come over: its remote when the host's token is
      // set, else the copy on that desktop when this server may clone from
      // its own disk. Null: nothing will work yet, and the row says why.
      var sourceOf = function (r) {
        if (r.url && !r.needsToken) return { url: r.url, label: 'Connect' };
        if (x.allowLocalRepos && r.localPath) return { url: 'file://' + r.localPath, label: 'Use my local copy' };
        return null;
      };
      var connectOne = function (r, button, slot) {
        var src = sourceOf(r);
        if (!src) return Promise.resolve({ ok: false });
        var restore = button ? busy(button, 'Cloning…') : function () {};
        if (slot) { slot.textContent = ''; slot.appendChild(h('span', { class: 'faint', style: 'font-size:12px', text: 'Cloning ' + r.name + '… big repos take a minute.' })); }
        return api('POST', '/api/repos', { url: src.url, name: r.name }).then(function (y) {
          restore();
          if (slot) { slot.textContent = ''; slot.appendChild(y.ok === false ? h('div', { class: 'msg err', text: y.error }) : h('span', { class: 'tag go', text: '✓ Connected' })); }
          if (y.ok !== false) { r.connected = true; if (button) button.remove(); }
          return y;
        }, function () { restore(); return { ok: false }; });
      };
      var repoRow = function (r) {
        if (r.connected) return h('div', { class: 'srow' }, h('div', { class: 'stack', style: 'gap:2px' }, h('b', { text: r.name }), h('span', { class: 'faint mono', text: r.url || r.localPath })), done('Connected'));
        var src = sourceOf(r);
        var slot = h('div');
        var button = src ? h('button', { class: 'btn go small', text: src.label }) : null;
        if (button) button.onclick = function () { connectOne(r, button, slot).then(function (y) { if (y.ok !== false) setTimeout(render, 900); }); };
        var why = !src
          ? r.needsToken
            ? h('span', { class: 'faint', style: 'font-size:12px', text: 'Needs ' + r.needsToken + ' on the Secrets tab before it can clone.' })
            : h('span', { class: 'faint', style: 'font-size:12px', text: 'It has no git remote on that desktop. Push it to your git host first, or run this server with OVERCLI_ALLOW_LOCAL_REPOS=1 on the same machine.' })
          : null;
        r._row = { button: button, slot: slot };
        return h('div', { class: 'srow' }, h('div', { class: 'stack', style: 'gap:4px;min-width:0' }, h('b', { text: r.name }), h('span', { class: 'faint mono', text: r.url || r.localPath || '' }), why, slot), button);
      };
      // What's in the way of the repos, said once at the top: the token to
      // set, and — on a laptop — the local copies as the other way in.
      var repoBanner = function () {
        var waiting = o.repos.filter(function (r) { return !r.connected; });
        if (!waiting.length) return null;
        var tokens = waiting.map(function (r) { return r.needsToken; }).filter(function (t, i, a) { return t && a.indexOf(t) === i; });
        var ready = waiting.filter(function (r) { return sourceOf(r); });
        var all = ready.length > 1 ? h('button', { class: 'btn go small', text: 'Connect all ' + ready.length }) : null;
        if (all) all.onclick = function () {
          all.disabled = true;
          var i = 0;
          var next = function () {
            if (i >= ready.length) { all.textContent = 'Done'; setTimeout(render, 900); return; }
            var r = ready[i++];
            all.textContent = 'Connecting ' + i + ' of ' + ready.length + '…';
            connectOne(r, r._row && r._row.button, r._row && r._row.slot).then(next, next);
          };
          next();
        };
        return h('div', { class: 'banner', role: 'status', style: 'flex-wrap:wrap;gap:10px' },
          h('span', { style: 'flex:1 1 320px', text: tokens.length
            ? 'Cloning over https needs ' + tokens.join(' and ') + ' on the Secrets tab' + (x.allowLocalRepos ? '. Until then, repos with a copy on that desktop can come from it instead.' : '. On a laptop test you can use the local copies instead: start the server with OVERCLI_ALLOW_LOCAL_REPOS=1.')
            : plural(ready.length, 'repo is', 'repos are') + ' ready to connect.' }),
          tokens.length ? h('button', { class: 'btn small', text: 'Set ' + tokens[0], onclick: function () { go('setup', { setupTab: 'secrets' }); } }) : null,
          all);
      };
      var spaceRow = function (w) {
        if (w.made) return h('div', { class: 'srow' }, h('div', { class: 'stack', style: 'gap:2px' }, h('b', { text: w.name }), h('span', { class: 'faint', text: w.repos.join(', ') })), done('Made'));
        var missing = w.repos.filter(function (n) { return !o.repos.some(function (r) { return r.name === n && r.connected; }); });
        var make = h('button', { class: 'btn go small', text: 'Make it', disabled: missing.length > 0 });
        make.onclick = function () {
          var restore = busy(make, 'Making…');
          api('POST', '/api/workspaces', { name: w.name, repos: w.repos, instructions: w.instructions || '' }).then(function (y) { restore(); after(y, w.name + ' is ready.'); });
        };
        return h('div', { class: 'srow' }, h('div', { class: 'stack', style: 'gap:2px;min-width:0' }, h('b', { text: w.name }), h('span', { class: 'faint', text: w.repos.join(', ') || 'No repos' }),
          missing.length ? h('span', { class: 'faint', style: 'font-size:12px', text: 'Connect ' + missing.join(', ') + ' first.' }) : null), make);
      };
      var section = function (title, rows) { return rows.length ? h('div', { class: 'stack', style: 'gap:8px' }, h('div', { class: 't-kind', text: title }), rows) : null; };
      var left = o.tools.filter(function (t) { return !t.installed; }).length + o.repos.filter(function (r) { return !r.connected; }).length + o.workspaces.filter(function (w) { return !w.made; }).length;
      return h('section', { class: 'panel pad stack', style: 'gap:16px' },
        h('div', { class: 'spread' },
          h('h2', { class: 'section-title', text: 'From ' + o.by + '’s desktop' }),
          h('span', { class: 'row', style: 'gap:10px' }, h('span', { class: 'faint', text: ago(o.at) + ' · ' + (left ? left + ' to do' : 'all done') }),
            h('button', { class: 'linkish', style: 'font-size:13px', text: 'Dismiss', onclick: function () { api('POST', '/api/setup/offers/' + encodeURIComponent(o.id) + '/remove', {}).then(function (y) { after(y, 'Dismissed.'); }); } }))),
        o.repos.some(function (r) { return !r.connected; }) ? repoBanner() : null,
        section('Repos', o.repos.map(repoRow)),
        section('Workspaces', o.workspaces.map(spaceRow)),
        section('Tools', o.tools.map(toolRow)),
        out);
    }));
  });
}

/// Databases people published from overdb, for workers to read through the
/// overdb tool: each waiting one with what it takes to finish it — its
/// password, or the server's AWS role granted — and the finished ones.
/// Setup → Apps to test: apps workers QA through the test-systems tool.
/// A list (each app's status, details and a test as a worker), a form in
/// four steps beside what a worker gets, and an empty state. Credentials
/// go in and are never shown again: the page only learns whether each is set.
function viewSystems() {
  return api('GET', '/api/admin/test-systems').then(function (x) {
    var top = head('Apps to test');
    if (x.ok === false) return [top, msg(x)];
    if (state.tsEdit) {
      var editing = state.tsEdit === 'new' ? null : x.systems.filter(function (s) { return s.id === state.tsEdit; })[0] || null;
      return [top].concat(systemForm(x, editing));
    }
    if (!x.systems.length) return [top, systemsEmpty()];
    return [top].concat(systemsList(x));
  });
}

function openSystemForm(id) { state.tsEdit = id; render(); window.scrollTo(0, 0); }

function systemIncomplete(s) {
  if (s.signIn.kind === 'form') return !s.has.user || !s.has.password || Object.keys(s.has.extra || {}).some(function (k) { return !s.has.extra[k]; });
  if (s.signIn.kind === 'endpoint') return !s.has.user && !s.has.key;
  return false;
}

function tsSlug(text) {
  var out = '';
  String(text).toLowerCase().split('').forEach(function (c) {
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) out += c;
    else if (out && out.charAt(out.length - 1) !== '-') out += '-';
  });
  while (out.charAt(out.length - 1) === '-') out = out.slice(0, -1);
  return out.slice(0, 63);
}

function tsStep(n, title, desc) {
  return h('li', null, h('span', { class: 'ts-num', 'aria-hidden': 'true', text: String(n) }), h('span', null, h('b', { text: title }), h('span', { class: 'd' }, desc)));
}

function tsResult(s) {
  var t = s.lastTest;
  if (t) {
    var secs = (t.ms / 1000).toFixed(1) + 's';
    return t.ok ? { cls: 'ok', ic: 'check', text: 'Signed in' + (t.environment ? ' on ' + t.environment : '') + ' · ' + secs + ' · ' + ago(t.at) }
      : { cls: 'bad', ic: 'alert', text: t.text };
  }
  return systemIncomplete(s) ? { cls: 'bad', ic: 'alert', text: 'No test account yet: add one to sign in' } : { cls: '', ic: null, text: 'Not tried yet' };
}

function systemsList(x) {
  var needs = x.systems.filter(systemIncomplete).length;
  var toTools = h('a', { href: '#', text: 'Setup → Tools', onclick: function (e) { e.preventDefault(); state.setupTab = 'tools'; render(); } });
  var steps = h('ol', { class: 'ts-steps', 'aria-label': 'How it works' },
    tsStep(1, 'Add the app', 'Where it lives, how to sign in, and what to check.'),
    tsStep(2, 'Give workers the tool', ['Add ', h('code', { text: x.tool }), ' to a worker on ', toTools, '.']),
    tsStep(3, 'They open it signed in', 'The server signs in, and again when a session runs out. Workers never see the password.'));
  var bar = h('div', { class: 'ts-bar' },
    h('div', { class: 'row', style: 'gap:10px;align-items:baseline' }, h('h2', { class: 'ts-eyebrow', text: 'Apps' }),
      h('span', { class: 'faint', text: plural(x.systems.length, 'app', 'apps') + (needs ? ' · ' + needs + ' ' + (needs === 1 ? 'needs' : 'need') + ' a test account' : '') })),
    h('button', { class: 'btn go', onclick: function () { openSystemForm('new'); } }, icon('plus', 15), 'Add an app'));
  var note = h('p', { class: 'ts-note' }, icon('lock', 16), 'Test accounts are sealed with the server’s tool secrets and never shown again. Use accounts with the least access they need, on non-production environments only.');
  return [steps, bar].concat(x.systems.map(systemCard), [note]);
}

function systemCard(s) {
  var si = s.signIn;
  var method = si.kind === 'form' ? 'Login page' : si.kind === 'endpoint' ? 'Test login endpoint' : 'No sign-in';
  var more = si.kind === 'form'
    ? [(si.extra || []).map(function (e) { return e.label; }).join(', '), si.nextButton ? 'two screens' : '', s.has.code ? 'authenticator code' : ''].filter(Boolean).join(' · ')
    : si.kind === 'endpoint' ? si.path + (si.tokenKey ? ' · token in local storage' : '') : '';
  var incomplete = systemIncomplete(s);
  var r = tsResult(s);
  var result = h('span', { class: 'ts-result ' + r.cls, role: 'status' }, r.ic ? icon(r.ic, 15) : null, r.text);
  var envIn = h('input', { type: 'text', id: 'ts-env-' + s.id, placeholder: s.envPattern ? 'Ticket, branch or address' : 'Leave empty for its address' });
  var test = h('button', { class: 'btn', type: 'button' }, 'Test');
  test.onclick = function () {
    var restore = busy(test, 'Opening…');
    api('POST', '/api/admin/test-systems/' + encodeURIComponent(s.id) + '/test', { environment: envIn.value }).then(function (res) {
      restore();
      var next = res.lastTest ? tsResult({ lastTest: res.lastTest, signIn: s.signIn, has: s.has }) : { cls: 'bad', ic: 'alert', text: res.error || 'It didn’t open.' };
      result.className = 'ts-result ' + next.cls; result.textContent = '';
      append(result, [next.ic ? icon(next.ic, 15) : null, next.text]);
    });
  };
  envIn.onkeydown = function (e) { if (e.key === 'Enter') test.click(); };
  var fact = function (term, value, cls, extra) { return h('div', null, h('dt', { text: term }), h('dd', { class: cls || null }, value, extra ? h('span', { class: 'more', text: extra }) : null)); };
  return h('article', { class: 'ts-card', 'aria-label': s.name },
    h('div', { class: 'ts-card-head' },
      h('div', { class: 'row', style: 'gap:10px' }, h('h3', { class: 'ts-name', text: s.name }),
        h('span', { class: 'ts-pill ' + (incomplete ? 'need' : 'ok'), text: incomplete ? 'Needs a test account' : 'Ready' })),
      h('div', { class: 'row', style: 'gap:4px' },
        h('button', { class: 'btn small quiet', 'aria-label': 'Edit ' + s.name, text: 'Edit', onclick: function () { openSystemForm(s.id); } }),
        h('button', { class: 'btn small quiet', 'aria-label': 'Remove ' + s.name, text: 'Remove', onclick: function (e) {
          if (!window.confirm('Remove ' + s.name + '? Workers can no longer open it, and its test account is forgotten.')) return;
          var restore = busy(e.target, 'Removing…');
          api('POST', '/api/admin/test-systems/' + encodeURIComponent(s.id) + '/remove', {}).then(function (res) { restore(); if (res.ok === false) alert(res.error); else render(); });
        } }))),
    h('dl', { class: 'ts-facts' },
      fact('Address', s.url, 'ts-mono'),
      fact('Feature environments', s.envPattern || 'None', s.envPattern ? 'ts-mono' : 'faint'),
      fact('Signs in', method, null, more),
      fact('Who can open it', s.workers.length ? s.workers.join(', ') : 'Every worker with the tool')),
    h('div', { class: 'ts-try' }, h('label', { for: 'ts-env-' + s.id, text: 'Try it as a worker' }), envIn, test, result));
}

function systemsEmpty() {
  var need = function (n, title, desc) { return h('li', null, h('span', { class: 'n', 'aria-hidden': 'true', text: n }), h('span', null, h('b', { text: title }), h('span', { class: 'd', text: desc }))); };
  return h('section', { class: 'ts-empty', 'aria-labelledby': 'ts-empty' },
    h('div', null,
      h('span', { class: 'ts-empty-icon', 'aria-hidden': 'true' }, icon('tool', 24)),
      h('h2', { id: 'ts-empty', text: 'Let workers QA your apps, signed in' }),
      h('p', { text: 'Add an app and a test account. Workers then open it in a browser that’s already signed in, on the environment a ticket names, and check what you ask. They never see the password.' }),
      h('div', { class: 'row', style: 'gap:10px;margin-top:8px' },
        h('button', { class: 'btn go', onclick: function () { openSystemForm('new'); } }, icon('plus', 15), 'Add your first app'),
        h('a', { class: 'btn', href: '/docs/admins#setup--apps-to-test', target: '_blank', rel: 'noopener', text: 'How sign-in works ↗' }))),
    h('div', null,
      h('h3', { class: 'ts-eyebrow', text: 'What you’ll need' }),
      h('ul', { class: 'ts-need' },
        need('01', 'The app’s address', 'And, if tickets get their own, the pattern of their feature environments.'),
        need('02', 'A test account', 'With the least access it needs, on non-production environments.'),
        need('03', 'A way to sign in', 'The login page’s fields, or better, a test login endpoint, which works with SSO and MFA.'))));
}

function systemForm(x, s) {
  var editing = !!s;
  s = s || { name: '', url: '', envPattern: '', healthPath: '', readyTimeoutSec: 300, signIn: { kind: 'form' }, guide: '', workers: [], has: { extra: {} } };
  var si = s.signIn || { kind: 'none' };
  var has = s.has || { extra: {} };
  var kind = si.kind;
  var inp = function (v, ph, mono) { return h('input', { type: 'text', value: v || '', placeholder: ph || '', class: mono ? 'ts-mono' : null }); };
  var secretIn = function (set, ph) { return h('input', { type: 'password', autocomplete: 'new-password', 'data-1p-ignore': 'true', 'data-lpignore': 'true', placeholder: set ? 'Kept · type to replace' : (ph || '') }); };
  var fld = function (label, el, help, optional, kept) {
    return h('label', { class: 'field' },
      h('span', { class: 'spread', style: 'gap:8px' }, h('span', null, label, optional ? h('span', { class: 'ts-opt', text: ' Optional' }) : null), kept ? h('span', { class: 'ts-kept', text: 'Kept' }) : null),
      el, help ? h('span', { class: 'ts-help', text: help }) : null);
  };
  var secHead = function (n, title, help, aside) {
    return h('div', { class: 'ts-sec-head' }, h('div', null, h('span', { class: 'n', 'aria-hidden': 'true', text: n }), h('div', null, h('h3', { text: title }), h('span', { class: 'ts-help', text: help }))), aside || null);
  };

  // 1. Where it lives.
  var name = inp(s.name, 'Billing'), url = inp(s.url, 'https://staging.billing.acme.dev', true);
  var pattern = inp(s.envPattern, 'https://{env}.feature.billing.acme.dev', true), health = inp(s.healthPath, '/health', true);
  var wait = h('select', null, [[60, '1 minute'], [300, '5 minutes'], [900, '15 minutes'], [1800, '30 minutes']].map(function (o) { return h('option', { value: String(o[0]), text: o[1], selected: (s.readyTimeoutSec || 300) === o[0] }); }));
  var exampleTo = h('span', { class: 'to' });
  var example = h('div', { class: 'ts-example' }, h('span', { class: 'faint', text: 'A worker asking for' }), h('span', { class: 'ts-chip', text: 'BILL-123' }), icon('arrow', 14), exampleTo);
  var envFor = function () { var p = pattern.value.trim(); return p.split('{env}').length === 2 ? p.replace('{env}', tsSlug('BILL-123')) : ''; };
  var sec1 = h('section', { class: 'ts-sec', 'aria-label': 'Where it lives' },
    secHead('01', 'Where it lives', 'Credentials are only ever sent to this address or its feature environments.'),
    h('div', { class: 'grid2' }, fld('Name', name), fld('Address', url, 'Its usual environment, such as staging.')),
    fld('Feature environments', pattern, 'Put {env} where the ticket or branch goes in the host.', true),
    example,
    h('div', { class: 'grid2' }, fld('Health check', health, 'Waited on, so a deploy still going isn’t reported as a bug.', true), fld('Wait up to', wait)));

  // 2. How the server signs in.
  var loginPath = inp(si.loginPath, '/login', true), userField = inp(si.userField, '#email', true), passwordField = inp(si.passwordField, '#password', true);
  var submit = inp(si.submit, 'button[type=submit]', true), nextButton = inp(si.nextButton, '#next', true), codeField = inp(si.codeField, '#otp', true);
  var endpointPath = inp(si.path, '/test/login', true), tokenKey = inp(si.tokenKey, 'authToken', true);
  var signedOut = inp(si.signedOutPath, '/login', true);
  var sapi = s.api || {};
  var apiPrefix = inp(sapi.pathPrefix, '/api/', true), apiKey = inp(sapi.storageKey, 'authentication', true);
  var apiHeaders = h('textarea', { rows: '3', class: 'ts-mono', placeholder: 'Authorization: Bearer {token}\nX-XSRF-TOKEN: {xsrfToken}' });
  apiHeaders.value = (sapi.headers || []).map(function (x) { return x.name + ': ' + x.value; }).join('\n');
  var extraRows = [];
  var rowsBox = h('div');
  var emptyRows = h('div', { class: 'ts-empty-rows', text: 'None. Add one if the login page wants more than a username and password.' });
  var syncEmpty = function () { emptyRows.style.display = extraRows.length ? 'none' : ''; };
  var addExtra = function (e) {
    e = e || { label: '', selector: '', action: 'fill', value: '', secret: false };
    var row = {};
    row.lab = h('input', { type: 'text', value: e.label || '', placeholder: 'Company code', 'aria-label': 'Name' });
    row.sel = h('input', { type: 'text', value: e.selector || '', placeholder: '#tenant', 'aria-label': 'Find it by', class: 'ts-mono' });
    row.act = h('select', { 'aria-label': 'Do' }, [['fill', 'Type'], ['select', 'Pick an option'], ['check', 'Tick it']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: (e.action || 'fill') === o[0] }); }));
    row.secret = h('input', { type: 'checkbox', checked: !!e.secret });
    var kept = e.secret && has.extra && has.extra[e.key];
    row.val = h('input', { type: e.secret ? 'password' : 'text', value: e.secret ? '' : (e.value || ''), placeholder: kept ? 'Kept · type to replace' : 'Value', 'aria-label': 'Value', autocomplete: 'new-password' });
    var secretLab = h('label', { class: 'sec' }, row.secret, 'Secret');
    var sync = function () { var tick = row.act.value === 'check'; row.val.style.visibility = tick ? 'hidden' : ''; secretLab.style.visibility = tick ? 'hidden' : ''; row.val.type = row.secret.checked ? 'password' : 'text'; };
    row.act.onchange = sync; row.secret.onchange = sync;
    var rm = h('button', { class: 'btn small quiet', type: 'button', 'aria-label': 'Remove this field', style: 'padding:0;width:40px' }, icon('x', 16));
    rm.onclick = function () { row.el.remove(); extraRows = extraRows.filter(function (r) { return r !== row; }); syncEmpty(); };
    row.el = h('div', { class: 'ts-trow', role: 'row' }, row.lab, row.sel, row.act, row.val, secretLab, rm);
    sync();
    extraRows.push(row); rowsBox.appendChild(row.el); syncEmpty();
  };
  (si.extra || []).forEach(addExtra);
  syncEmpty();
  var extrasTable = h('div', { class: 'ts-table', role: 'table', 'aria-label': 'Extra fields' },
    h('div', { class: 'ts-trow head', role: 'row' }, ['Name', 'Find it by', 'Do', 'Value', 'Secret', ''].map(function (t) { return h('span', { role: 'columnheader', text: t }); })),
    rowsBox, emptyRows,
    h('div', { class: 'ts-table-foot' }, h('button', { class: 'btn small quiet', type: 'button', onclick: function () { addExtra(null); } }, icon('plus', 14), 'Add a field')));
  var formBox = h('div', { class: 'stack', style: 'gap:18px' },
    h('div', { style: 'max-width:360px' }, fld('Sign-in page', loginPath)),
    h('div', { class: 'stack', style: 'gap:10px' },
      h('span', { class: 'ts-sub' }, 'Find the fields ', h('span', { class: 'ts-help', style: 'display:inline', text: 'CSS selectors, as in your browser’s inspector.' })),
      h('div', { class: 'ts-grid3' }, fld('Username', userField), fld('Password', passwordField), fld('Sign-in button', submit),
        fld('Next button', nextButton, 'For a login over two screens.', true), fld('Code field', codeField, 'For an authenticator code.', true))),
    h('div', { class: 'stack', style: 'gap:10px' },
      h('div', null, h('span', { class: 'ts-sub', text: 'Extra fields' }), h('span', { class: 'ts-help', text: 'Anything else the page wants, filled after the username, in this order.' })),
      extrasTable));
  var endpointBox = h('div', { class: 'stack', style: 'gap:14px' },
    h('div', { class: 'grid2' }, fld('Endpoint', endpointPath, 'POSTed the username and password, with the key as a bearer token.'), fld('Local storage key', tokenKey, 'If it answers with a token, it’s stored under this key.', true)),
    h('p', { class: 'ts-callout', text: 'Ask the app’s team for an endpoint like this in non-production environments. It signs in instantly and works with SSO and MFA.' }));
  var noneBox = h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: 'Workers open the address as it is. Nothing is sent to sign in.' });
  var signedOutBox = h('details', { style: 'border-top:1px solid var(--line);padding-top:12px' },
    h('summary', { class: 'muted', style: 'cursor:pointer;font-size:13px;font-weight:550;width:max-content', text: 'More' }),
    h('div', { style: 'max-width:360px;margin-top:12px' }, fld('Signed-out page', signedOut, 'Where a page lands when the session runs out. Defaults to the sign-in page.', true)),
    h('div', { class: 'stack', style: 'gap:10px;margin-top:16px' },
      h('div', null, h('span', { class: 'ts-sub', text: 'API calls' }), h('span', { class: 'ts-help', text: 'Lets workers call the app’s API as the signed-in user (api_request). The call runs inside the page, so the token never reaches the worker. Leave empty to turn it off.' })),
      h('div', { class: 'grid2' }, fld('API paths start with', apiPrefix, null, true), fld('Session in local storage', apiKey, 'The key the app keeps its sign-in under.', true)),
      fld('Headers from the session', apiHeaders, 'One per line. A field of the stored JSON in braces, like {token}; {*} is the whole stored value.', true)));
  var methodBox = h('div');
  var methods = [['form', 'Login page', 'Fills the form and presses sign in.'], ['endpoint', 'Test login endpoint', 'Best with SSO or MFA.'], ['none', 'No sign-in', 'The environment is open.']].map(function (m) {
    var radio = h('input', { type: 'radio', name: 'ts-method', value: m[0], checked: kind === m[0] });
    var lab = h('label', { class: 'ts-method' + (kind === m[0] ? ' on' : '') }, radio, h('span', null, h('b', { text: m[1] }), h('span', { class: 'ts-help', text: m[2] })));
    radio.onchange = function () { kind = m[0]; showKind(); };
    return lab;
  });

  // 3. The test account.
  var user = h('input', { type: 'text', autocomplete: 'off', 'data-1p-ignore': 'true', 'data-lpignore': 'true', placeholder: has.user ? 'Kept · type to replace' : 'qa-bot@acme.dev' });
  var password = secretIn(has.password), code = secretIn(has.code, 'Base32, as an authenticator app gets'), key = secretIn(has.key, 'Sent as a bearer token');
  var codeFld = fld('Authenticator secret', code, 'The server types the six-digit code. Test accounts only.', true, has.code);
  var keyFld = fld('Endpoint key', key, null, true, has.key);
  var sec3 = h('section', { class: 'ts-sec', 'aria-label': 'Test account' },
    secHead('03', 'Test account', 'Use one with the least access it needs, on non-production environments.', h('span', { class: 'ts-sealed' }, icon('lock', 13), 'Sealed · never shown again')),
    h('div', { class: 'grid2' }, fld('Username', user, null, false, has.user), fld('Password', password, null, false, has.password), codeFld, keyFld),
    h('p', { class: 'ts-help', style: 'margin:0', text: 'Secret extra fields’ values are kept sealed the same way.' }));
  var lastNum = h('span', { class: 'n', 'aria-hidden': 'true', text: '04' });

  // 4. What workers are told.
  var guide = h('textarea', { rows: '5', placeholder: 'The journeys to walk, what working looks like, and what never to touch (billing settings, emails to real customers).' });
  guide.value = s.guide || '';
  var workers = (s.workers || []).slice();
  var everyone = h('input', { type: 'radio', name: 'ts-who', checked: !workers.length });
  var only = h('input', { type: 'radio', name: 'ts-who', checked: !!workers.length });
  var chips = h('div', { class: 'ts-who' });
  var addWorker = h('input', { type: 'text', placeholder: 'Add a worker, then Enter', 'aria-label': 'Add a worker' });
  var drawChips = function () {
    chips.textContent = '';
    workers.forEach(function (w, i) {
      var rmw = h('button', { type: 'button', 'aria-label': 'Remove ' + w }, icon('x', 12));
      rmw.onclick = function () { workers.splice(i, 1); drawChips(); };
      chips.appendChild(h('span', { class: 'ts-wchip' }, w, rmw));
    });
    chips.appendChild(addWorker);
    chips.style.display = only.checked ? '' : 'none';
  };
  addWorker.onkeydown = function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    var v = addWorker.value.trim();
    if (v && workers.indexOf(v) < 0) workers.push(v);
    addWorker.value = ''; drawChips(); addWorker.focus();
  };
  everyone.onchange = drawChips; only.onchange = drawChips;
  drawChips();
  var sec4 = h('section', { class: 'ts-sec', 'aria-label': 'What workers are told' },
    h('div', { class: 'ts-sec-head' }, h('div', null, lastNum, h('div', null, h('h3', { text: 'What workers are told' }), h('span', { class: 'ts-help', text: 'Given to the worker each time it opens the app.' })))),
    fld('What to check', guide),
    h('fieldset', { style: 'margin:0;padding:0;border:0', class: 'stack' },
      h('legend', { class: 'ts-sub', style: 'margin-bottom:10px', text: 'Who may open it' }),
      h('label', { class: 'ts-who-opt' }, everyone, 'Every worker with the ', h('code', { text: x.tool }), ' tool'),
      h('label', { class: 'ts-who-opt' }, only, 'Only these workers'),
      chips));

  // What a worker gets, as the inputs change.
  var preview = h('pre', { class: 'ts-mono' });
  var drawPreview = function () {
    var n = name.value.trim() || 'The app';
    var env = envFor();
    var where = env ? 'on the bill-123 environment at ' + env : 'at ' + (url.value.trim() || 'its address');
    var all = guide.value.trim().split('\n');
    var lines = all.slice(0, 3).join('\n');
    preview.textContent = n + ' is open ' + where + (kind === 'none' ? '.' : ', signed in.') + (lines ? '\n\nWhat to check:\n' + lines + (all.length > 3 ? '\n…' : '') : '');
  };
  var drawExample = function () { var e = envFor(); exampleTo.textContent = e; example.style.display = e ? '' : 'none'; };
  [name, url, pattern, guide].forEach(function (el) { el.addEventListener('input', function () { drawExample(); drawPreview(); }); });
  var promise = function (title, text) { return h('li', null, icon('check', 16), h('span', null, h('b', { text: title }), ' ' + text)); };
  var rail = h('aside', { class: 'ts-rail', 'aria-label': 'What a worker gets' },
    h('div', { class: 'ts-preview' },
      h('div', { class: 'ts-preview-head' }, h('h3', { class: 'ts-eyebrow', text: 'What a worker gets' }), h('span', { class: 'ts-help', text: 'When it opens the app on BILL-123' })),
      preview),
    h('ul', { class: 'ts-promises' },
      promise('Never sees the password.', 'The server signs in; cookies and page scripts stay out of reach.'),
      promise('Stays signed in.', 'A page that lands on sign-in is signed in again and reopened.'),
      promise('Only this app.', 'Nothing is sent to an address outside it or its feature environments.')));

  var sec2 = h('section', { class: 'ts-sec', 'aria-label': 'How the server signs in' },
    secHead('02', 'How the server signs in', 'The server signs in, never the worker, and signs in again when a session runs out.'),
    h('fieldset', { class: 'ts-methods' }, h('legend', { text: 'How to sign in' }), methods),
    methodBox);
  var showKind = function () {
    methods.forEach(function (lab) { lab.classList.toggle('on', lab.querySelector('input').value === kind); });
    methodBox.textContent = '';
    if (kind === 'form') append(methodBox, [formBox, signedOutBox]);
    else if (kind === 'endpoint') append(methodBox, [endpointBox, signedOutBox]);
    else methodBox.appendChild(noneBox);
    sec3.style.display = kind === 'none' ? 'none' : '';
    codeFld.style.display = kind === 'form' ? '' : 'none';
    keyFld.style.display = kind === 'endpoint' ? '' : 'none';
    lastNum.textContent = kind === 'none' ? '03' : '04';
    drawPreview();
  };
  showKind(); drawExample();

  // Discover: from the app's address, what the rest of the form asks for.
  var startAt = h('input', { type: 'text', class: 'ts-mono', value: s.url || '', placeholder: 'https://staging.billing.acme.dev/login', 'aria-label': 'The app’s address' });
  var findings = h('div', { 'aria-live': 'polite' });
  var discoverBtn = h('button', { class: editing ? 'btn' : 'btn go', type: 'button' }, icon('search', 15), editing ? 'Discover again' : 'Discover');
  var applyFound = function (f) {
    if (!name.value.trim()) name.value = f.name;
    url.value = f.url;
    if (f.healthPath) health.value = f.healthPath;
    var si2 = f.signIn;
    kind = si2.kind;
    methods.forEach(function (lab) { var r = lab.querySelector('input'); r.checked = r.value === kind; });
    if (si2.kind === 'form') {
      loginPath.value = si2.loginPath || ''; userField.value = si2.userField || ''; passwordField.value = si2.passwordField || '';
      submit.value = si2.submit || ''; nextButton.value = si2.nextButton || ''; codeField.value = si2.codeField || ''; signedOut.value = '';
      extraRows.forEach(function (r) { r.el.remove(); }); extraRows = [];
      (si2.extra || []).forEach(function (e) {
        addExtra({ label: e.label, selector: e.selector, action: e.action, value: '', secret: !!e.secret });
        var row = extraRows[extraRows.length - 1];
        if (e.options && e.options.length) row.val.placeholder = 'One of: ' + e.options.slice(0, 4).join(', ');
      });
      syncEmpty();
    }
    showKind(); drawExample(); drawPreview();
    var line = function (ic, cls, text) { return h('li', { class: cls }, icon(ic, 15), h('span', { text: text })); };
    fill(findings, h('div', { class: 'ts-found' },
      h('b', { text: 'Filled in from ' + f.url + '. Check each before saving.' }),
      h('ul', null, f.found.map(function (t) { return line('check', 'ok', t); }), f.warnings.map(function (t) { return line('alert', 'need', t); }))));
  };
  discoverBtn.onclick = function () {
    var restore = busy(discoverBtn, 'Opening it…');
    findings.textContent = '';
    api('POST', '/api/admin/test-systems/discover', { url: startAt.value, username: user.value }).then(function (r) {
      restore();
      if (r.ok === false) { findings.appendChild(msg(r)); return; }
      applyFound(r.found);
    });
  };
  startAt.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); discoverBtn.click(); } };
  var sec0 = h('section', { class: 'ts-sec ts-discover', 'aria-label': 'Start from its address' },
    h('div', null, h('h3', { class: 'ts-sub', style: 'font-size:15px', text: editing ? 'Read the sign-in again' : 'Start from its address' }),
      h('span', { class: 'ts-help', text: 'The server opens it in a browser and fills in the rest: the login fields, a second screen, extra fields, a health check. Nothing is saved until you do.' })),
    h('div', { class: 'row', style: 'gap:10px;flex-wrap:nowrap' }, startAt, discoverBtn),
    findings);

  // Save, and maybe test.
  var said = h('div', { 'aria-live': 'polite' });
  var payload = function () {
    var signIn = kind === 'form' ? { kind: 'form', loginPath: loginPath.value, userField: userField.value, passwordField: passwordField.value, submit: submit.value, codeField: codeField.value, nextButton: nextButton.value, signedOutPath: signedOut.value,
      extra: extraRows.map(function (r) { return { label: r.lab.value, selector: r.sel.value, action: r.act.value, secret: r.secret.checked, value: r.secret.checked ? '' : r.val.value }; }) }
      : kind === 'endpoint' ? { kind: 'endpoint', path: endpointPath.value, tokenKey: tokenKey.value, signedOutPath: signedOut.value } : { kind: 'none' };
    var credentials = {};
    if (user.value.trim()) credentials.user = user.value;
    if (password.value) credentials.password = password.value;
    if (code.value.trim()) credentials.code = code.value;
    if (key.value) credentials.key = key.value;
    extraRows.forEach(function (r) { if (r.secret.checked && r.act.value !== 'check' && r.val.value) { credentials.extra = credentials.extra || {}; credentials.extra[r.lab.value] = r.val.value; } });
    return {
      previousId: editing ? s.id : '',
      system: { name: name.value, url: url.value, envPattern: pattern.value, healthPath: health.value, readyTimeoutSec: Number(wait.value), signIn: signIn, guide: guide.value, workers: only.checked ? workers : [],
        api: kind === 'none' ? null : { pathPrefix: apiPrefix.value, storageKey: apiKey.value, headers: apiHeaders.value } },
      credentials: credentials
    };
  };
  var save = function (button, andTest) {
    var restore = busy(button, andTest ? 'Saving and opening…' : 'Saving…');
    api('POST', '/api/admin/test-systems', payload()).then(function (r) {
      if (r.ok === false) { restore(); said.textContent = ''; said.appendChild(msg(r)); return; }
      var done = function () { restore(); state.tsEdit = null; render(); };
      if (andTest) api('POST', '/api/admin/test-systems/' + encodeURIComponent(r.system.id) + '/test', {}).then(done, done);
      else done();
    });
  };
  var saveBtn = h('button', { class: 'btn go', type: 'button', text: editing ? 'Save' : 'Add the app' });
  var testBtn = h('button', { class: 'btn', type: 'button', text: editing ? 'Save and test it' : 'Add and test it' });
  saveBtn.onclick = function () { save(saveBtn, false); };
  testBtn.onclick = function () { save(testBtn, true); };
  var cancel = function (e) { if (e) e.preventDefault(); state.tsEdit = null; render(); };

  return [
    h('div', { class: 'stack', style: 'gap:6px' },
      h('a', { class: 'ts-back', href: '#', onclick: cancel }, icon('back', 14), 'Apps to test'),
      h('h2', { class: 'ts-title', text: editing ? 'Change ' + s.name : 'Add an app to test' })),
    h('div', { class: 'ts-layout' },
      h('div', { class: 'ts-form' }, sec0, sec1, sec2, sec3, sec4,
        h('div', { class: 'row', style: 'gap:10px;padding-top:4px' }, saveBtn, testBtn, h('button', { class: 'btn quiet', type: 'button', text: 'Cancel', onclick: cancel })), said),
      rail)
  ];
}

function viewDatabases() {
  return Promise.all([api('GET', '/api/overdb'), api('GET', '/api/overdb/queries')]).then(function (both) {
    var x = both[0], q = both[1];
    var top = head('Databases');
    if (x.ok === false) return [top, msg(x)];
    var out = h('div', { 'aria-live': 'polite' });
    var after = function (r, okText) { out.textContent = ''; out.appendChild(msg(r, okText)); if (r.ok !== false) setTimeout(render, 700); };
    var where = function (c) { return c.engine === 'dynamodb' ? 'DynamoDB · ' + (c.region || '') : c.engine + ' · ' + (c.user ? c.user + '@' : '') + c.host + (c.port ? ':' + c.port : '') + (c.database ? '/' + c.database : ''); };
    var how = function (c) {
      var s = c.credential.source;
      if (s === 'aws-iam') return 'Signs in as ' + (c.user || 'its user') + ' with an IAM token from this server’s AWS role, which needs rds-db:connect for that user.';
      if (s === 'secret') return 'Password kept in ' + c.credential.env + ', for the overdb tool only.';
      return c.engine === 'dynamodb' ? 'Reads with this server’s AWS role.' : 'No password.';
    };
    // What a database tells workers besides its tables: the tenancy rule, notes, the map.
    var told = function (c) {
      var ctx = c.context || {};
      var parts = [];
      if (ctx.tenant) parts.push('one tenant per query, by ' + (ctx.tenant.via && ctx.tenant.via.length ? ctx.tenant.via.join(' / ') : ctx.tenant.table + '.' + ctx.tenant.column));
      else if (ctx.noTenant) parts.push('not multi-tenant');
      if (ctx.notes) parts.push('notes');
      if (ctx.map) parts.push('a map of ' + plural(Object.keys(ctx.map.tables).length, 'table', 'tables') + ' from the code');
      return parts.length ? h('span', { class: 'faint', style: 'font-size:12px', text: 'Tells workers: ' + parts.join(' · ') + '.' }) : null;
    };
    var queryRow = function (e) {
      return h('div', { class: 'srow', style: 'align-items:flex-start' },
        h('div', { class: 'stack', style: 'gap:2px;min-width:0;flex:1' },
          h('span', { class: 'row', style: 'gap:8px' }, e.worker ? h('b', { text: e.worker }) : h('span', { class: 'muted', text: 'No worker recorded' }), h('span', { class: 'faint', text: e.tool + ' on ' + e.connection + ' · ' + ago(Date.parse(e.at)) })),
          e.sql ? h('span', { class: 'faint mono', style: 'font-size:12px;white-space:pre-wrap;word-break:break-word', text: e.sql.length > 300 ? e.sql.slice(0, 300) + '…' : e.sql }) : null,
          e.ok ? null : h('span', { class: 'faint', style: 'font-size:12px', text: e.error || 'Failed.' })),
        h('span', { class: 'tag' + (e.ok ? '' : ' bad'), text: e.ok ? (typeof e.rowCount === 'number' ? plural(e.rowCount, 'row', 'rows') + (e.truncated ? '+' : '') : 'ok') : 'refused' }));
    };
    var envTag = function (c) { return h('span', { class: 'tag' + (c.env === 'prod' ? ' need' : ''), text: c.env }); };
    var offerRow = function (o) {
      var c = o.connection;
      var pass = c.credential.source === 'secret' ? h('input', { type: 'password', autocomplete: 'off', placeholder: o.hasPassword && !o.moved.length ? 'Password (kept: leave empty)' : o.moved.length ? 'Changed ' + o.moved.join(', ') + ': password again' : 'Password for ' + (c.user || c.name), 'aria-label': 'Password for ' + c.name }) : null;
      var approve = h('button', { class: 'btn go small', text: o.replaces ? 'Update' : 'Set up', disabled: !x.headless });
      approve.onclick = function () {
        var restore = busy(approve, 'Setting up…');
        api('POST', '/api/overdb/offers/' + encodeURIComponent(o.id) + '/approve', pass && pass.value ? { password: pass.value } : {}).then(function (r) { restore(); after(r, c.name + ' is ready for workers.'); });
      };
      var dismiss = h('button', { class: 'linkish', style: 'font-size:13px', text: 'Dismiss', onclick: function () { api('POST', '/api/overdb/offers/' + encodeURIComponent(o.id) + '/remove', {}).then(function (y) { after(y, 'Dismissed.'); }); } });
      return h('div', { class: 'srow', style: 'align-items:flex-start' },
        h('div', { class: 'stack', style: 'gap:6px;min-width:0;flex:1' },
          h('span', { class: 'row', style: 'gap:8px' }, h('b', { text: c.name }), envTag(c), h('span', { class: 'faint', text: 'from ' + o.by + ' · ' + ago(o.at) })),
          h('span', { class: 'faint mono', text: where(c) }),
          h('span', { class: 'faint', style: 'font-size:12px', text: how(c) + (c.env === 'prod' ? ' Workers can read production: use a login that can only read.' : '') }),
          told(c),
          pass ? h('div', { style: 'max-width:420px' }, pass) : null),
        h('span', { class: 'row', style: 'gap:10px' }, dismiss, approve));
    };
    var liveRow = function (c) {
      var remove = h('button', { class: 'linkish', style: 'font-size:13px', text: 'Remove' });
      remove.onclick = function () { api('POST', '/api/overdb/connections/' + encodeURIComponent(c.id) + '/remove', {}).then(function (y) { after(y, c.name + ' is removed.'); }); };
      return h('div', { class: 'srow' },
        h('div', { class: 'stack', style: 'gap:2px;min-width:0' }, h('span', { class: 'row', style: 'gap:8px' }, h('b', { text: c.name }), envTag(c)), h('span', { class: 'faint mono', text: where(c) }), told(c),
          c.hasPassword ? null : h('span', { class: 'faint', style: 'font-size:12px', text: 'Its password is missing: publish it again from overdb, then set it up with the password.' })),
        remove);
    };
    // A heading bar, then the rows in their own box so the first one drops its top line.
    var section = function (title, rows) { return rows.length ? h('section', { class: 'panel' }, h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: title })), h('div', null, rows)) : null; };
    if (!x.offers.length && !x.connections.length) {
      return [top, emptyState('No databases yet.', 'In overdb, open a connection’s Read-only menu and choose Publish to your org’s server. It lands here for you to finish, and workers with the overdb tool can then read it. Read-only, always.')];
    }
    return [top,
      x.headless ? null : h('div', { class: 'banner', role: 'status', text: 'overdb isn’t installed on this server, so nothing here can be set up yet. Put overdb’s dist folder on the server and set OVERDB_HEADLESS to its dist/mcp/headless.js.' }),
      section('Waiting', x.offers.map(offerRow)),
      section('Set up · workers reach these through the overdb tool', x.connections.map(liveRow)),
      q && q.ok !== false && q.queries.length ? section('Recent queries by workers · no rows are kept', q.queries.slice(0, 50).map(queryRow)) : null,
      out].filter(Boolean);
  });
}

/// Setup → APIs: APIs people published from overapi, each served to
/// workers as a tool of its own (overapi-<name>). A waiting one shows what
/// it would let workers do — its tools by safety — with the choice of
/// read-only (the default) or writes, and a field per secret its
/// environment reads. Secrets go in and are never shown again: the page
/// only learns which are kept.
function viewApis() {
  return api('GET', '/api/overapi').then(function (x) {
    var top = head('APIs');
    if (x.ok === false) return [top, msg(x)];
    var out = h('div', { 'aria-live': 'polite' });
    var after = function (r, okText) { out.textContent = ''; out.appendChild(msg(r, okText)); if (r.ok !== false) setTimeout(render, 700); };
    var SAFETY = { read: 'read', write: 'write', destructive: 'destructive' };
    var counts = function (tools) {
      var reads = tools.filter(function (t) { return t.safety === 'read'; }).length;
      return plural(reads, 'read', 'reads') + ' · ' + plural(tools.length - reads, 'write or destructive tool', 'write or destructive tools');
    };
    var toolList = function (tools, writes) {
      return h('details', null,
        h('summary', { class: 'faint', style: 'cursor:pointer;font-size:12px;width:max-content', text: counts(tools) }),
        h('div', { class: 'stack', style: 'gap:2px;margin-top:6px' }, tools.map(function (t) {
          var hidden = t.safety !== 'read' && !writes;
          return h('span', { class: 'row', style: 'gap:8px;font-size:12px' + (hidden ? ';opacity:.55' : '') },
            h('span', { class: 'tag' + (t.safety === 'destructive' ? ' bad' : t.safety === 'write' ? ' need' : ''), text: SAFETY[t.safety] || t.safety }),
            h('span', { class: 'mono', text: t.name }),
            h('span', { class: 'faint mono', text: t.method + ' ' + t.path }));
        })));
    };
    var offerRow = function (o) {
      var p = o.push.project;
      var writesOk = o.allowWrites && o.tools.some(function (t) { return t.safety !== 'read'; });
      // Read-only unless the admin picks writes; the server never allows more than was published.
      var ro = h('input', { type: 'radio', name: 'overapi-writes-' + o.id, checked: true });
      var rw = h('input', { type: 'radio', name: 'overapi-writes-' + o.id, disabled: !writesOk });
      var choice = h('div', { class: 'row', role: 'radiogroup', 'aria-label': 'What workers may do with ' + p.name, style: 'gap:16px;font-size:13px' },
        h('label', { class: 'row', style: 'gap:6px' }, ro, 'Read-only'),
        h('label', { class: 'row', style: 'gap:6px' + (writesOk ? '' : ';opacity:.55'), title: writesOk ? null : 'Published read-only, or it has no write tools' }, rw, 'Allow writes'));
      var kept = o.kept || [];
      var fields = o.push.secrets.map(function (name) {
        var input = h('input', { type: 'password', autocomplete: 'off', placeholder: kept.indexOf(name) >= 0 ? name + ' (kept: leave empty)' : o.moved.length ? 'Changed ' + o.moved.join(', ') + ': ' + name + ' again' : name, 'aria-label': name + ' for ' + p.name });
        input.dataset.name = name;
        return input;
      });
      var approve = h('button', { class: 'btn go small', text: o.replaces ? 'Update' : 'Set up', disabled: !x.cli });
      approve.onclick = function () {
        var secrets = {};
        fields.forEach(function (f) { if (f.value) secrets[f.dataset.name] = f.value; });
        var restore = busy(approve, 'Setting up…');
        api('POST', '/api/overapi/offers/' + encodeURIComponent(o.id) + '/approve', { allowWrites: rw.checked, secrets: secrets }).then(function (r) { restore(); after(r, (p.title || p.name) + ' is ready for workers, as the overapi-' + p.name + ' tool.'); });
      };
      var dismiss = h('button', { class: 'linkish', style: 'font-size:13px', text: 'Dismiss', onclick: function () { api('POST', '/api/overapi/offers/' + encodeURIComponent(o.id) + '/remove', {}).then(function (y) { after(y, 'Dismissed.'); }); } });
      return h('div', { class: 'srow', style: 'align-items:flex-start' },
        h('div', { class: 'stack', style: 'gap:6px;min-width:0;flex:1' },
          h('span', { class: 'row', style: 'gap:8px' }, h('b', { text: p.title || p.name }), h('span', { class: 'tag', text: o.push.env }), h('span', { class: 'faint', text: 'from ' + o.by + ' · ' + ago(o.at) })),
          h('span', { class: 'faint mono', text: o.baseUrl }),
          toolList(o.tools, true),
          o.moved.length ? h('span', { class: 'faint', style: 'font-size:12px', text: 'Its ' + o.moved.join(' and ') + ' changed since it was set up, so its secrets must be typed again.' }) : null,
          choice,
          fields.length ? h('div', { class: 'stack', style: 'gap:6px;max-width:420px' }, fields) : null),
        h('span', { class: 'row', style: 'gap:10px' }, dismiss, approve));
    };
    var liveRow = function (a) {
      var remove = h('button', { class: 'linkish', style: 'font-size:13px', text: 'Remove' });
      remove.onclick = function () { api('POST', '/api/overapi/apis/' + encodeURIComponent(a.name) + '/remove', {}).then(function (y) { after(y, a.title + ' is removed.'); }); };
      return h('div', { class: 'srow', style: 'align-items:flex-start' },
        h('div', { class: 'stack', style: 'gap:2px;min-width:0' },
          h('span', { class: 'row', style: 'gap:8px' }, h('b', { text: a.title }), h('span', { class: 'tag', text: a.env }), h('span', { class: 'tag' + (a.allowWrites ? ' need' : ''), text: a.allowWrites ? 'writes allowed' : 'read-only' }), h('span', { class: 'faint mono', text: 'overapi-' + a.name })),
          h('span', { class: 'faint mono', text: a.baseUrl }),
          toolList(a.tools, a.allowWrites),
          a.missing.length ? h('span', { class: 'faint', style: 'font-size:12px', text: 'Missing ' + a.missing.join(', ') + ': publish it again from overapi, then set it up with them.' }) : null),
        remove);
    };
    // A heading bar, then the rows in their own box so the first one drops its top line.
    var section = function (title, rows) { return rows.length ? h('section', { class: 'panel' }, h('div', { class: 'sec-head' }, h('h2', { class: 'label', text: title })), h('div', null, rows)) : null; };
    if (!x.offers.length && !x.apis.length) {
      return [top, emptyState('No APIs yet.', 'In overapi, choose Publish to your org’s server. It lands here for you to finish, and workers given its overapi- tool can then call it. Read-only unless you allow writes.')];
    }
    return [top,
      x.cli ? null : h('div', { class: 'banner', role: 'status', text: 'overapi isn’t installed on this server, so nothing here can be set up yet. Put overapi’s dist folder on the server and set OVERAPI_CLI to its dist/cli/index.js.' }),
      section('Waiting', x.offers.map(offerRow)),
      section('Set up · each is a tool of its own, overapi-<name>', x.apis.map(liveRow)),
      out].filter(Boolean);
  });
}

/// Connected repos as one list, then the workspaces grouping them. Tick two
/// or more repos to group them into a workspace.
function viewRepos() {
  return Promise.all([api('GET', '/api/repos'), api('GET', '/api/workers')]).then(function (r) {
    var data = r[0], workers = r[1] || [];
    var top = head('Repos');
    if (data.ok === false) return [top, msg(data)];
    var admin = state.me && state.me.admin;
    var repos = data.repos || [], spaces = data.workspaces || [];
    // Repos and workspaces on tabs of their own: a 30-repo table above
    // the workspaces left them a scroll away and cramped.
    var tab = state.reposTab === 'workspaces' ? 'workspaces' : 'repos';
    var toWorkspaces = function () { state.reposTab = 'workspaces'; render(); };
    var tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Repos and workspaces' },
      [['repos', 'Repos', repos.length], ['workspaces', 'Workspaces', spaces.length]].map(function (t) {
        return h('button', { role: 'tab', 'aria-selected': tab === t[0] ? 'true' : 'false', onclick: function () { state.reposTab = t[0]; render(); } }, t[1], h('span', { class: 'c', text: String(t[2]) }));
      }));
    var connect = admin ? connectRepoPanel(data, !repos.length) : null;
    var openConnect = function () { connect.hidden = false; connect.scrollIntoView({ block: 'nearest' }); connect.querySelector('input').focus(); };
    var connectBtn = admin ? h('button', { class: 'btn go', onclick: openConnect }, icon('plus', 16), repos.length ? 'Connect a repo' : 'Connect your first repo') : null;
    var q = repos.length > 5 ? h('input', { type: 'search', placeholder: 'Filter repos', 'aria-label': 'Filter repos', style: 'width:200px' }) : null;
    var listHead = h('div', { class: 'spread', style: 'align-items:flex-end' },
      h('p', { class: 'faint', style: 'margin:0', text: 'Code workers may change. They push a branch and a person opens the pull request; never the default branch.' }),
      h('div', { class: 'page-actions' }, q, connectBtn));

    var picked = {};
    var selBar = h('div', { class: 'sel-bar', hidden: true, 'aria-live': 'polite' });
    var drawSel = function () {
      var names = repos.filter(function (x) { return picked[x.name]; }).map(function (x) { return x.name; });
      selBar.hidden = !names.length;
      fill(selBar, [
        h('span', null, h('b', { text: plural(names.length, 'repo', 'repos') + ' ticked' }), ' · ' + names.join(', ')),
        h('div', { class: 'row', style: 'gap:10px' },
          h('button', { class: 'btn go small', text: 'Group into a workspace', disabled: names.length < 2, title: names.length < 2 ? 'Tick at least two' : null, onclick: function () { state.reposTab = 'workspaces'; state.wsNew = names; render(); } }),
          h('button', { class: 'linkish', style: 'font-size:13px', text: 'Clear', onclick: function () { picked = {}; draw(); } }))]);
    };

    var spacesOf = function (name) { return spaces.filter(function (w) { return w.repos.indexOf(name) >= 0; }); };
    var body = h('tbody');
    var row = function (repo) {
      // One row under the repo for whatever it opened: the worker picker
      // or the token field. Opening the same one again closes it.
      var detail = h('tr', { class: 'run-detail', hidden: true });
      var cell = h('td', { colspan: admin ? '6' : '4' });
      detail.appendChild(cell);
      var toggle = function (kind, build) {
        if (!detail.hidden && detail.getAttribute('data-kind') === kind) { detail.hidden = true; return; }
        detail.setAttribute('data-kind', kind); fill(cell, build()); detail.hidden = false;
      };
      var push = repo.canPush ? h('span', { class: 'badge ok', text: 'Can push' })
        : repo.tokenEnv && admin ? h('button', { class: 'tag need', style: 'cursor:pointer', text: 'Can’t push · add ' + repo.tokenEnv, onclick: function () {
            toggle('token', function () { return h('div', { class: 'stack', style: 'gap:8px;max-width:640px' }, h('p', { class: 'faint', text: 'Paste ' + repo.tokenEnv + '. It’s kept in the server’s secrets and never shown again.' }), secretField(repo.tokenEnv)); });
          } })
        : h('span', { class: 'tag need', text: 'Can’t push', title: 'An admin adds ' + (repo.tokenEnv || 'the host’s token') + ' on Setup → Secrets, or reconnects it with its git@ address.' });
      var tests = !repo.testCommand ? null
        : data.testsOff ? h('span', { class: 'tag bad', text: 'Tests off on server', title: 'Nothing is pushed from here until repo tests are on. ' + data.testsOff })
        : h('code', { class: 'tag', text: repo.testCommand });
      // What runs in a worker's checkout: setup by the server, checks by
      // the worker. Admins open the form from the tag.
      var checkCount = (repo.checks || []).length;
      var checksLabel = repo.setup || checkCount ? [repo.setup, checkCount ? plural(checkCount, 'check', 'checks') : null].filter(Boolean).join(' · ') : 'No checks';
      var checksUrl = '/api/repos/' + encodeURIComponent(repo.name) + '/checks';
      var checksForm = function () {
        var setup = h('input', { type: 'text', value: repo.setup || '', placeholder: 'npm ci, or ./gradlew --version', 'aria-label': 'Setup for ' + repo.name, style: 'width:260px' });
        var checks = h('textarea', { rows: '3', placeholder: 'npm run lint\nnpm test', 'aria-label': 'Checks for ' + repo.name, style: 'width:360px' });
        checks.value = (repo.checks || []).join('\n');
        var said = h('div', { 'aria-live': 'polite' });
        // The last trial, drawn again every few seconds while it runs.
        var trialBox = h('div', { class: 'stack', style: 'gap:8px', 'aria-live': 'polite' });
        var stateTag = { waiting: ['', 'Waiting'], running: ['need', 'Running…'], passed: ['go', 'Passed'], failed: ['bad', 'Failed'], skipped: ['', 'Skipped'] };
        var drawTrial = function (t) {
          if (!t) { fill(trialBox, []); return; }
          var parts = [h('div', { class: 'section-title', style: 'font-size:13px', text: 'Last try' })];
          if (t.error) parts.push(msg({ ok: false, error: t.error }));
          t.steps.forEach(function (s) {
            var st = stateTag[s.state] || ['', s.state];
            parts.push(h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
              h('span', { class: 'tag ' + st[0], text: st[1] }),
              h('code', { text: s.command }),
              h('span', { class: 'faint', text: (s.kind === 'setup' ? 'setup' : 'check') + (s.secs !== undefined ? ' · ' + s.secs + 's' : '') })));
            if (s.state === 'failed' && s.tail) parts.push(h('pre', { class: 'trial-log', text: s.tail }));
          });
          parts.push(h('div', { class: 'faint', style: 'font-size:12.5px', text: t.finishedAt
            ? (t.ok ? 'All passed' : 'Something failed') + ', ' + ago(t.finishedAt) + '. It ran in a fresh checkout of ' + repo.defaultBranch + ', as the worker’s user with its environment.'
            : 'Running in a fresh checkout of ' + repo.defaultBranch + ', as the worker would. A first install can take a few minutes.' }));
          fill(trialBox, parts);
        };
        var poll = function () {
          api('GET', checksUrl + '/try').then(function (x) {
            if (!document.body.contains(trialBox)) return;
            if (x.ok === false) { fill(trialBox, msg(x)); return; }
            drawTrial(x.trial);
            if (x.trial && !x.trial.finishedAt) setTimeout(poll, 2500);
          });
        };
        setTimeout(poll, 0);
        var save = function (andTry) {
          return function (e) {
            var restore = busy(e.target, andTry ? 'Starting…' : 'Saving…');
            api('POST', checksUrl, { setup: setup.value, checks: checks.value.split('\n') }).then(function (x) {
              said.textContent = '';
              // Saved, but workers aren't a user of their own: say what that
              // risks, and leave it on screen rather than redraw over it.
              if (x.ok !== false && x.warning) said.appendChild(h('div', { class: 'msg warn', role: 'alert', text: x.warning }));
              if (x.ok === false || !andTry) {
                restore(); said.appendChild(msg(x, 'Saved. The next run uses it.'));
                if (x.ok !== false && !x.warning) setTimeout(render, 900);
                return;
              }
              api('POST', checksUrl + '/try', {}).then(function (y) {
                restore();
                if (y.ok === false) { said.appendChild(msg(y)); return; }
                drawTrial(y.trial); setTimeout(poll, 2500);
              });
            });
          };
        };
        return h('div', { class: 'stack', style: 'gap:10px;max-width:720px' },
          h('label', { class: 'field' }, 'Setup, run by the server in every new checkout before the worker starts', setup),
          h('label', { class: 'field' }, 'Checks the worker may run on its change, one per line', checks),
          h('p', { class: 'faint', text: 'One plain command each, no && or pipes. Both run as the worker, with the toolchain the repo asks for (.nvmrc, build.gradle and the like) on PATH, so no nvm. The worker can run nothing else. Save & try runs them now in a fresh checkout of ' + repo.defaultBranch + ', to see they work before a worker relies on them.' }),
          h('div', { class: 'row', style: 'gap:8px' },
            h('button', { class: 'btn go small', text: 'Save & try', onclick: save(true) }),
            h('button', { class: 'btn small', text: 'Save', onclick: save(false) })),
          said, trialBox);
      };
      var checksTag = admin ? h('button', { class: 'tag edit', title: 'Set what runs in a worker’s checkout, and try it', 'aria-label': 'Setup and checks for ' + repo.name + ': ' + checksLabel, onclick: function () { toggle('checks', checksForm); } },
          icon('gear', 12), repo.setup || checkCount ? checksLabel : 'Add checks')
        : repo.setup || checkCount ? h('span', { class: 'tag', text: checksLabel, title: [repo.setup, (repo.checks || []).join(', ')].filter(Boolean).join(' · ') }) : null;
      // How the last try of them went: open the form to see it.
      var trialTag = repo.checkTrial ? h(admin ? 'button' : 'span', { class: 'tag ' + (repo.checkTrial.ok ? 'go' : 'bad'), style: admin ? 'cursor:pointer' : null, title: 'Tried ' + ago(repo.checkTrial.finishedAt), text: repo.checkTrial.ok ? 'Checks pass' : 'Checks fail', onclick: admin ? function () { toggle('checks', checksForm); } : null }) : null;
      // A kit the repo builds with that its runs don't get: Java it asks
      // for but isn't installed, Gradle with no wrapper. Admins install
      // the version it asks for from here.
      var gapTags = (repo.toolchainGaps || []).map(function (g) {
        var label = (g.got ? 'Asks ' : 'Needs ') + g.label + (g.range || g.asked ? ' ' + (g.range || g.asked) : '');
        if (!admin || !g.install) return h('span', { class: 'tag bad', text: label, title: g.gap + '.' + (admin ? '' : ' An admin installs it on Setup → Toolchains.') });
        return h('button', { class: 'tag bad', style: 'cursor:pointer', text: label + ' · Install', title: g.gap + '.', onclick: function (e) {
          var restore = busy(e.target, 'Starting…');
          api('POST', '/api/toolchains', { kit: g.kit, version: g.install }).then(function (x) {
            restore();
            toggle('toolchain', function () { return msg(x, g.label + ' ' + g.install + ' is downloading. Setup → Toolchains shows how it’s going; runs use it once it’s ready.'); });
          });
        } });
      });
      var addWorker = h('button', { class: 'linkish', style: 'font-size:13px;color:var(--go)', text: repo.workers.length ? '+' : '+ Add', 'aria-label': 'Add a worker to ' + repo.name, onclick: function () {
        toggle('worker', function () { return placeWorker(repo.name, workers, false); });
      } });
      var ws = spacesOf(repo.name);
      var tick = h('input', { type: 'checkbox', 'aria-label': 'Tick ' + repo.name });
      tick.checked = !!picked[repo.name];
      tick.onchange = function () { picked[repo.name] = tick.checked; tr.classList.toggle('picked', tick.checked); drawSel(); };
      var tr = h('tr', { class: picked[repo.name] ? 'picked' : null },
        admin ? h('td', { class: 'tick' }, tick) : null,
        h('td', null, h('div', { class: 'stack', style: 'gap:2px' }, h('b', { text: repo.name }),
          h('span', { class: 'sub', text: repo.url.replace(/^https?:\/\//, '').replace(/\.git$/, '') + ' · branches off ' + repo.defaultBranch }))),
        h('td', null, h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' }, push, tests, checksTag, trialTag, gapTags)),
        h('td', { class: 'wrap' }, h('div', { class: 'row', style: 'gap:6px' }, workerTags(repo.workers, workers), addWorker)),
        h('td', { class: 'wrap' }, ws.length ? h('div', { class: 'row', style: 'gap:6px' }, ws.map(function (w) { return h('button', { class: 'tag go', style: 'cursor:pointer', title: 'Open the Workspaces tab', text: w.name, onclick: toWorkspaces }); })) : h('span', { class: 'faint', text: '—' })),
        admin ? h('td', { class: 'r' }, h('button', { class: 'linkish', text: 'Disconnect', onclick: function (e) {
          var restore = busy(e.target, 'Disconnecting…');
          api('POST', '/api/repos/' + encodeURIComponent(repo.name) + '/remove', {}).then(function (x) {
            restore(); if (x.ok === false) { toggle('error', function () { return msg(x); }); return; }
            render();
          });
        } })) : null);
      return [tr, detail];
    };
    var tickAll = admin ? h('input', { type: 'checkbox', 'aria-label': 'Tick every repo shown' }) : null;
    var shown = function () {
      var words = q ? q.value.trim().toLowerCase() : '';
      return repos.filter(function (x) { return !words || x.name.toLowerCase().indexOf(words) >= 0 || x.url.toLowerCase().indexOf(words) >= 0; });
    };
    var draw = function () {
      var list = shown();
      fill(body, list.length ? list.map(row) : h('tr', null, h('td', { colspan: admin ? '6' : '4', class: 'faint', text: 'No repo matches.' })));
      if (tickAll) tickAll.checked = list.length > 0 && list.every(function (x) { return picked[x.name]; });
      drawSel();
    };
    if (tickAll) tickAll.onchange = function () { shown().forEach(function (x) { picked[x.name] = tickAll.checked; }); draw(); };
    if (q) q.oninput = draw;
    var table = repos.length ? h('div', { class: 'panel', style: 'overflow-x:auto' },
      h('table', { class: 'data repo-table' },
        h('thead', null, h('tr', null, admin ? h('th', { class: 'tick' }, tickAll) : null, h('th', { text: 'Repo' }), h('th', { text: 'Status' }), h('th', { text: 'Workers' }), h('th', { text: 'Workspaces' }), admin ? h('th') : null)),
        body))
      : emptyState('No repos connected yet.', admin ? 'Connect one and point a worker at it.' : 'Ask an admin to connect one.');
    draw();

    // How workers' code leaves the server, admins only: one line saying how
    // it's set, and a panel to change it, one setting per row. Each saves
    // on its own and draws the page again, the panel staying open.
    var shipPanel = admin && repos.length ? (function () {
      var said = h('div', { 'aria-live': 'polite', style: 'font-size:12.5px' });
      var saved = function (x, text) { said.textContent = ''; said.appendChild(msg(x, text)); if (x.ok !== false) setTimeout(render, 700); };
      var prLabel = { draft: 'opened as drafts', open: 'opened for review', link: 'link only' }[data.prMode] || '';
      // Who looks after the team's pull requests: CI failures on them are
      // left to that worker, while pull requests are opened for review (the
      // pull request watcher skips drafts).
      var keepers = data.prKeepers || [];
      var keptRepos = keepers.reduce(function (acc, k) { return acc.concat(k.repos); }, []);
      var keepWho = keepers.map(function (k) { return k.name; }).join(' and ');
      var keepLive = !!keepers.length && data.prMode === 'open';
      var allKept = !!keepers.length && repos.every(function (r) { return keptRepos.indexOf(r.name) >= 0; });
      var ciLabel = data.ciRounds === undefined ? '' : keepLive && allKept ? 'left to ' + keepWho : data.ciRounds ? 'worker fixes, up to ' + data.ciRounds : 'manager told';
      var originLabel = 'origin followed hourly' + (data.lastRefreshedAt ? ', last ' + ago(data.lastRefreshedAt) : '');
      var bit = function (label, value) { return value ? h('span', null, h('span', { class: 'faint', text: label + ' ' }), h('b', { style: 'font-weight:600', text: value })) : null; };
      var dot = function () { return h('span', { class: 'faint', 'aria-hidden': 'true', text: '·' }); };
      var lim = data.prLimits || {};
      var limLabel = data.prLimits === undefined ? '' : [lim.perWorker ? lim.perWorker + ' per worker' : '', lim.perRepo ? lim.perRepo + ' per repo' : ''].filter(Boolean).join(', ') || 'no limit';
      var risk = data.riskRules || { high: [], low: [] };
      var riskLabel = data.riskRules === undefined ? '' : risk.high.length || risk.low.length ? 'labelled' : 'off';
      var parts = [
        data.branchPrefix ? bit('Branches', data.branchPrefix + '…') : null,
        prLabel ? bit('Pull requests', prLabel) : null,
        limLabel ? bit('Open PR limit', limLabel) : null,
        riskLabel ? bit('Risk labels', riskLabel) : null,
        data.coverageRule ? bit('High risk below', data.coverageRule.minPercent + '% coverage') : null,
        data.ticketStatus ? bit('Tickets move to', data.ticketStatus) : null,
        ciLabel ? bit('CI failures', ciLabel) : null,
      ].filter(Boolean);
      var summary = h('div', { class: 'row', style: 'gap:8px 10px;font-size:13px;flex-wrap:wrap;min-width:0' }, parts.reduce(function (acc, p, i) { return i ? acc.concat([dot(), p]) : [p]; }, []));
      var refresh = h('button', { class: 'btn small quiet', text: 'Refresh now', title: 'Bring every repo up to date with origin now', onclick: function (e) {
        var restore = busy(e.target, 'Refreshing…');
        api('POST', '/api/repos/refresh', {}).then(function (x) {
          restore();
          if (x.ok === false) { saved(x); return; }
          said.textContent = '';
          said.appendChild(msg({ ok: !(x.problems && x.problems.length) }, x.problems && x.problems.length ? x.problems.join(' ') : 'All ' + x.repos + ' up to date.'));
        });
      } });
      var open = !!state.shipOpen;
      var toggle = h('button', { class: 'btn small', text: open ? 'Done' : 'Change', 'aria-expanded': open ? 'true' : 'false', onclick: function () { state.shipOpen = !state.shipOpen; render(); } });

      var rows = [];
      var row = function (label, control, hint) { rows.push(h('dt', { text: label }), h('dd', null, control, hint ? h('div', { class: 'faint', style: 'font-size:12.5px;margin-top:4px', text: hint }) : null)); };
      if (open) {
        if (data.branchPrefix) {
          var prefix = h('input', { type: 'text', value: data.branchPrefix, 'aria-label': 'Branch prefix', style: 'width:160px' });
          var savePrefix = function (e) { var restore = busy(e.target, 'Saving…'); api('POST', '/api/repos/branch-prefix', { prefix: prefix.value }).then(function (x) { restore(); saved(x, 'Saved. New runs use it.'); }); };
          prefix.addEventListener('keydown', function (e) { if (e.key === 'Enter') savePrefix({ target: e.target.nextSibling }); });
          row('Branch names', h('div', { class: 'inline-form', style: 'max-width:280px' }, prefix, h('button', { class: 'btn small', text: 'Save', onclick: savePrefix })), 'Every branch a worker pushes starts with this. Never the default branch.');
        }
        if (data.prMode) {
          var pr = h('select', { 'aria-label': 'Pull requests', onchange: function () { pr.disabled = true; api('POST', '/api/repos/pr-mode', { mode: pr.value }).then(function (x) { pr.disabled = false; saved(x, 'Saved. The next push uses it.'); }); } },
            [['draft', 'Open as a draft'], ['open', 'Open for review'], ['link', 'Link only']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: data.prMode === o[0] }); }));
          row('Pull requests', pr, 'After pushing, open the pull request on Bitbucket or GitHub with the worker’s title and description. A draft waits for a person to mark it ready. Needs pull request write access on the token.');
        }
        if (data.prLimits !== undefined) {
          var limNum = function (v, label) { return h('input', { type: 'number', min: '1', max: '500', step: '1', value: v ? String(v) : '', placeholder: 'No limit', 'aria-label': label, style: 'width:110px' }); };
          var perWorker = limNum(lim.perWorker, 'Most open pull requests per worker');
          var perRepo = limNum(lim.perRepo, 'Most open pull requests per repo');
          var saveLimits = function (e) { var restore = busy(e.target, 'Saving…'); api('POST', '/api/repos/pr-limits', { perWorker: perWorker.value, perRepo: perRepo.value }).then(function (x) { restore(); saved(x, 'Saved. The next push uses it.'); }); };
          row('Open pull request limit',
            h('div', { class: 'row', style: 'gap:8px 14px;flex-wrap:wrap;align-items:center' },
              h('label', { class: 'row', style: 'gap:6px' }, h('span', { text: 'Per worker' }), perWorker),
              h('label', { class: 'row', style: 'gap:6px' }, h('span', { text: 'Per repo' }), perRepo),
              h('button', { class: 'btn small', text: 'Save', onclick: saveLimits })),
            'Caps how many pull requests workers can have open at once, so they don’t outrun review and QA. “Per worker” counts one worker’s open pull requests across every repo; “per repo” counts all workers’ together in one repo. At the limit, the worker still pushes its branch — nothing is lost — but no pull request is opened: its run says so and leaves the link to open one by hand. Room comes back as open ones merge or close. Leave blank for no limit. Pull requests opened before a limit was set count towards “per repo” but not “per worker”.');
        }
        if (data.riskRules !== undefined) {
          var patterns = function (list, label, eg) { return h('textarea', { rows: '4', 'aria-label': label, placeholder: eg, spellcheck: 'false', style: 'width:100%;max-width:420px;font-family:var(--mono, monospace);font-size:12.5px', text: list.join('\n') }); };
          var high = patterns(risk.high, 'High-risk paths', 'src/billing/**\nsrc/auth/**\nmigrations/**');
          var low = patterns(risk.low, 'Low-risk paths', 'docs/**\n**/*.md\n**/*.test.ts');
          var saveRisk = function (e) { var restore = busy(e.target, 'Saving…'); api('POST', '/api/repos/risk-rules', { high: high.value, low: low.value }).then(function (x) { restore(); saved(x, 'Saved. The next pull request is labelled with it.'); }); };
          row('Risk labels',
            h('div', { style: 'display:grid;gap:8px' },
              h('label', { style: 'display:grid;gap:4px' }, h('span', { text: 'High risk — any changed file matching one of these makes the pull request high risk' }), high),
              h('label', { style: 'display:grid;gap:4px' }, h('span', { text: 'Low risk — only low if every changed file matches one of these' }), low),
              h('div', null, h('button', { class: 'btn small', text: 'Save', onclick: saveRisk }))),
            'Labels each new pull request risk: high, risk: medium or risk: low from the files it changes, and says why in its description. Anything neither high nor all-low is medium. One file pattern per line, from the repo root (** for any folders, * for any name); the same lists apply to every repo. GitHub gets a label; Bitbucket has no labels, so the title starts with [risk: high] instead. Use the label in your host’s rules — e.g. auto-merge low, require QA on high. Leave both empty to turn labels off.');
        }
        if (data.coverageRule !== undefined) {
          var cov = data.coverageRule || {};
          var covMin = h('input', { type: 'number', min: '1', max: '100', step: '1', value: cov.minPercent ? String(cov.minPercent) : '', placeholder: 'Off', 'aria-label': 'Coverage threshold, percent of changed lines', style: 'width:90px' });
          var covCheck = h('input', { type: 'text', value: cov.check || '', placeholder: 'Find it (e.g. codecov/patch)', 'aria-label': 'Coverage check name', style: 'width:220px' });
          var saveCov = function (e) { var restore = busy(e.target, 'Saving…'); api('POST', '/api/repos/coverage-rule', { minPercent: covMin.value, check: covCheck.value }).then(function (x) { restore(); saved(x, 'Saved. Applies when CI next finishes on a pull request.'); }); };
          row('Low coverage raises risk',
            h('div', { class: 'row', style: 'gap:8px 14px;flex-wrap:wrap;align-items:center' },
              h('label', { class: 'row', style: 'gap:6px' }, h('span', { text: 'Below' }), covMin, h('span', { text: '% of changed lines covered' })),
              h('label', { class: 'row', style: 'gap:6px' }, h('span', { text: 'from check' }), covCheck),
              h('button', { class: 'btn small', text: 'Save', onclick: saveCov })),
            'When CI finishes on a pull request a worker opened, overgo reads the coverage your CI reports for the lines that pull request changes. Below this number, the pull request becomes risk: high (GitHub label, or [risk: high] in a Bitbucket title) and gets one comment saying why. It only ever raises risk — good coverage never lowers it, since workers write their own tests — and once raised it stays high. Needs a CI check that reports coverage on changed lines, such as Codecov’s codecov/patch; leave the check name blank to find one by its name. No such check: nothing happens. Works with or without the risk paths above. Leave the number blank to turn it off.');
        }
        if (data.ticketStatus !== undefined) {
          var tstatus = h('input', { type: 'text', value: data.ticketStatus, placeholder: 'In review', 'aria-label': 'Move tickets to', style: 'width:200px' });
          var saveStatus = function (e) { var restore = busy(e.target, 'Saving…'); api('POST', '/api/repos/ticket-status', { status: tstatus.value }).then(function (x) { restore(); saved(x, 'Saved. The next pull request uses it.'); }); };
          row('Then move the ticket to', h('div', { class: 'inline-form', style: 'max-width:320px' }, tstatus, h('button', { class: 'btn small', text: 'Save', onclick: saveStatus })),
            'The status, as Jira names it (“Ready for QA”), that a ticket moves to once its pull request is pushed. Left empty, whichever status means it is in review.');
        }
        if (data.ciRounds !== undefined) {
          var ci = h('select', { 'aria-label': 'When CI fails', onchange: function () { ci.disabled = true; api('POST', '/api/repos/ci-rounds', { rounds: Number(ci.value) }).then(function (x) { ci.disabled = false; saved(x, 'Saved.'); }); } },
            [3, 1, 2, 5, 0].map(function (n) { return h('option', { value: String(n), text: n ? 'The worker fixes it, up to ' + n + (n === 1 ? ' time' : ' times') : 'Tell the manager straight away', selected: data.ciRounds === n }); }));
          var ciHelp = 'overcli reads the repo’s own CI result for each pushed commit. A failure goes back to the same worker with the failing tests and log, to fix on the same branch; after that, its manager hears in Slack.';
          var keptOne = keepers.length === 1;
          if (keepLive && allKept) {
            ci.style.width = '320px';
            row('When CI fails',
              h('div', { style: 'display:grid;gap:10px' },
                h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
                  h('span', { text: 'Left to' }),
                  keepers.map(function (k) { return workerChip(k.id, k.name); }),
                  h('span', { class: 'faint', text: '· ' + (keptOne ? 'looks' : 'look') + ' after the team’s pull requests' })),
                h('label', { class: 'row', style: 'gap:10px;align-items:center' }, h('span', { class: 'faint', text: 'Otherwise' }), ci)),
              'A failed build on a pull request goes to ' + keepWho + ', not the worker that pushed, and no manager is told. “Otherwise” covers ' + keepWho + '’s own pushes and any push that got no pull request.');
          } else {
            var keepNote = !keepers.length ? null
              : keepLive ? h('div', { class: 'msg warn', text: keepWho + ' ' + (keptOne ? 'looks' : 'look') + ' after the pull requests in ' + keptRepos.join(', ') + ', so a failed build there is left to ' + (keptOne ? keepWho : 'them') + ', not the worker that pushed. This covers the other repos.' })
              : h('div', { class: 'msg warn', text: keepWho + ' ' + (keptOne ? 'looks' : 'look') + ' after pull requests, but not ' + (data.prMode === 'draft' ? 'drafts' : 'branches with no pull request') + ', so for now the worker that pushed fixes its own failures too. Set Pull requests to “Open for review” to leave them to ' + (keptOne ? keepWho : 'them') + '.' });
            row('When CI fails', keepNote ? h('div', { style: 'display:grid;gap:8px' }, keepNote, h('div', null, ci)) : ci, ciHelp);
          }
        }
        row('Origin', h('div', { class: 'row', style: 'gap:10px' }, h('span', { text: originLabel.charAt(0).toUpperCase() + originLabel.slice(1) }), refresh), 'Every branch is fetched before each run, so workers start from origin as it is.');
      }
      return h('section', { class: 'panel', style: 'padding:12px 16px' },
        h('div', { class: 'spread', style: 'gap:12px;align-items:center' }, summary, h('div', { class: 'row', style: 'gap:8px;flex:none' }, open ? null : refresh, toggle)),
        open ? h('dl', { class: 'ship-grid' }, rows) : null,
        said);
    })() : null;
    if (tab === 'workspaces') return [top, tabs].concat(workspacesSection(repos, spaces, workers, admin, function () { state.reposTab = 'repos'; render(); }));
    return [top, tabs, listHead, shipPanel, connect, data.testsOff && repos.some(function (x) { return x.testCommand; }) ? h('div', { class: 'msg err', text: 'Repos with a test command push nothing yet: repo tests are turned off on this server. ' + data.testsOff }) : null,
      data.checksWarning ? h('div', { class: 'msg warn', role: 'alert', text: data.checksWarning }) : null,
      selBar, table];
  });
}

/// The form that connects a repo, shut until asked for unless there are
/// no repos yet.
function connectRepoPanel(data, open) {
  var url = h('input', { type: 'text', placeholder: 'https://github.com/acme/app', 'aria-label': 'Repo address' });
  var test = h('input', { type: 'text', placeholder: 'npm test', 'aria-label': 'Test command' });
  var out = h('div');
  var panel = h('section', { class: 'panel pad stack', hidden: !open },
    h('div', { class: 'spread' }, h('h2', { class: 'section-title', text: 'Connect a repo' }),
      open ? null : h('button', { class: 'linkish', text: 'Cancel', onclick: function () { panel.hidden = true; } })),
    h('p', { class: 'faint', text: 'GitHub, Bitbucket or any git host. Over https the server needs the host’s token, set on the Secrets tab (GH_TOKEN, BITBUCKET_TOKEN or GIT_TOKEN); a git@ address uses the server’s ssh key. A worker on probation waits for its manager’s yes before each push. Protect the default branch on your git host too.' }),
    h('label', { class: 'field' }, 'Address', url),
    h('label', { class: 'field' }, 'Test command (optional, run before every push)', test),
    data.testsOff ? h('p', { class: 'faint', text: 'Repo tests are turned off on this server, so a repo with a test command pushes nothing until they’re on. ' + data.testsOff }) : null,
    h('div', null, h('button', { class: 'btn go', text: 'Connect', onclick: function (e) {
      var restore = busy(e.target, 'Cloning…');
      api('POST', '/api/repos', { url: url.value, testCommand: test.value }).then(function (x) {
        restore(); out.textContent = ''; out.appendChild(msg(x, (x.repo ? x.repo.name : 'The repo') + ' is connected. Point a worker at it below.'));
        if (x.warning) out.appendChild(h('div', { class: 'msg err', role: 'alert', text: x.warning }));
        if (x.ok !== false) setTimeout(render, 1200);
      });
    } })), out);
  return panel;
}

/// Workers' names as tags that open the worker.
function workerTags(names, workers) {
  return names.map(function (n) {
    var w = workers.filter(function (x) { return x.name === n; })[0];
    return w ? h('button', { class: 'tag', style: 'cursor:pointer', text: n, onclick: function () { openWorker(w.id); } }) : h('span', { class: 'tag', text: n });
  });
}

/// Point a worker at a repo or workspace. A worker works in one place, so
/// each choice says where it works now.
function placeWorker(place, workers, isSpace) {
  var at = function (w) { return w.place && w.place.kind !== 'folder' ? w.place.name : ''; };
  var pick = h('select', { 'aria-label': 'Worker for ' + place }, h('option', { value: '', text: 'Pick a worker…' }),
    workers.map(function (w) {
      var where = at(w);
      return h('option', { value: w.id, disabled: where === place, text: w.name + (where === place ? ' · works here' : where ? ' · moves from ' + where : ' · not in a repo yet') });
    }));
  var said = h('div');
  return h('div', { class: 'stack', style: 'gap:8px;max-width:640px' },
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, pick, h('button', { class: 'btn go small', text: 'Add', onclick: function (e) {
      if (!pick.value) { pick.focus(); return; }
      var restore = busy(e.target, 'Saving…');
      api('POST', '/api/repos/' + encodeURIComponent(place) + '/workers', { worker: pick.value }).then(function (x) {
        restore(); said.textContent = '';
        said.appendChild(msg(x, (x.worker || 'It') + ' works in ' + place + ' now. ' + (isSpace ? 'A change comes back as a branch in each repo it touched, with a link for each.' : 'Ask it for a change and it comes back as a branch, with the link to open a pull request.')));
        if (x.ok !== false) setTimeout(render, 1500);
      });
    } })),
    h('p', { class: 'faint', text: 'A worker works in one repo or workspace at a time; adding it here moves it.' }),
    said);
}

/// The repos a workspace takes, picked from a grid: filterable, with select
/// all / none and a running count, so thirty repos stay manageable.
function repoPicker(repos, chosen) {
  var picks = repos.map(function (r) {
    var box = h('input', { type: 'checkbox', 'aria-label': 'Include ' + r.name });
    box.checked = chosen.indexOf(r.name) >= 0;
    return { name: r.name, box: box, label: h('label', { class: 'toggle ws-pick-item' }, box, h('code', { text: r.name })) };
  });
  var count = h('span', { class: 'faint', style: 'font-size:13px' });
  var q = h('input', { type: 'search', placeholder: 'Filter repos', 'aria-label': 'Filter repos', style: 'width:200px' });
  var shown = function () { var s = q.value.trim().toLowerCase(); return picks.filter(function (p) { return !s || p.name.toLowerCase().indexOf(s) >= 0; }); };
  var update = function () {
    var vis = shown();
    picks.forEach(function (p) { p.label.hidden = vis.indexOf(p) < 0; });
    count.textContent = picks.filter(function (p) { return p.box.checked; }).length + ' of ' + picks.length + ' chosen';
  };
  picks.forEach(function (p) { p.box.onchange = update; });
  q.oninput = update;
  // On what the filter shows, so "svc" then Select all takes just those.
  var all = function (on) { return function () { shown().forEach(function (p) { p.box.checked = on; }); update(); }; };
  update();
  return {
    el: h('div', { class: 'stack', style: 'gap:8px' },
      h('div', { class: 'row', style: 'gap:14px;align-items:center' }, q,
        h('button', { class: 'linkish', style: 'font-size:13px', text: 'Select all', onclick: all(true) }),
        h('button', { class: 'linkish', style: 'font-size:13px', text: 'None', onclick: all(false) }), count),
      h('div', { class: 'ws-pick' }, picks.map(function (p) { return p.label; }))),
    chosen: function () { return picks.filter(function (p) { return p.box.checked; }).map(function (p) { return p.name; }); },
    set: function (names) { picks.forEach(function (p) { p.box.checked = names.indexOf(p.name) >= 0; }); q.value = ''; update(); }
  };
}

/// A new workspace, or an existing one's repos and instructions: one
/// full-width form for both.
function workspaceEditor(repos, ws, onCancel) {
  var name = ws ? null : h('input', { type: 'text', placeholder: 'Storefront', 'aria-label': 'Workspace name' });
  var notes = h('textarea', { placeholder: 'What every run should know: which repo owns what, what must stay in step (the API is the source of truth for prices…)', 'aria-label': 'Workspace instructions', style: 'min-height:90px' });
  notes.value = ws ? ws.instructions || '' : '';
  var picker = repoPicker(repos, ws ? ws.repos : []);
  var said = h('div');
  var save = h('button', { class: 'btn go', text: ws ? 'Save' : 'Make the workspace', onclick: function (e) {
    var restore = busy(e.target, ws ? 'Saving…' : 'Making…');
    var call = ws ? api('POST', '/api/workspaces/' + encodeURIComponent(ws.id), { repos: picker.chosen(), instructions: notes.value })
      : api('POST', '/api/workspaces', { name: name.value, repos: picker.chosen(), instructions: notes.value });
    call.then(function (x) {
      restore();
      fill(said, msg(x, ws ? 'Saved. Workers in it use the new setup from their next run.' : (x.workspace ? x.workspace.name : 'The workspace') + ' is ready. Point a worker at it below.'));
      if (x.ok !== false) setTimeout(render, 1200);
    });
  } });
  var el = h('section', { class: 'panel pad stack', style: 'gap:14px' },
    h('div', { class: 'spread' }, h('h2', { class: 'section-title', text: ws ? 'Edit ' + ws.name : 'New workspace' }), h('button', { class: 'linkish', text: 'Cancel', onclick: onCancel })),
    name ? h('label', { class: 'field', style: 'max-width:360px' }, 'Name', name) : null,
    h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Repos (two or more)' }), picker.el),
    h('label', { class: 'field' }, ws ? 'Instructions every run reads' : 'Instructions (optional)', notes),
    h('div', null, save), said);
  return { el: el, set: picker.set, focus: function () { (name || notes).focus(); } };
}

/// Repos grouped so one worker or team changes them together. Each run
/// gets its own worktree of every repo, side by side, and pushes a branch in
/// each repo it changed. One row per workspace; one editor open at a time.
function workspacesSection(repos, spaces, workers, admin, toRepos) {
  var slot = h('div');
  var openEditor = function (ws, names) {
    var ed = workspaceEditor(repos, ws, function () { slot.textContent = ''; });
    if (names) ed.set(names);
    fill(slot, ed.el);
    setTimeout(function () { ed.el.scrollIntoView({ block: 'nearest' }); ed.focus(); }, 0);
  };
  var intro = h('div', { class: 'spread', style: 'align-items:flex-end' },
    h('p', { class: 'faint', style: 'max-width:720px;margin:0', text: 'Group repos that change together, like an API and the app that uses it. A worker or team in a workspace plans across all of them; each run gets its own worktree of every repo, runs each repo’s tests, and pushes a branch in each repo it changed, with one pull request link per repo.' }),
    admin && repos.length >= 2 ? h('button', { class: 'btn go', onclick: function () { openEditor(null, []); } }, icon('plus', 16), 'New workspace') : null);
  if (repos.length < 2 && !spaces.length) {
    return [intro, h('div', { class: 'panel pad dashed stack', style: 'gap:8px' },
      h('b', { text: 'A workspace needs at least two repos' }),
      h('p', { class: 'faint', text: repos.length ? 'You have one connected. Connect another and you can group them here.' : 'Connect two repos and you can group them here.' }),
      admin ? h('div', null, h('button', { class: 'btn', text: repos.length ? 'Connect another repo' : 'Connect a repo', onclick: toRepos })) : null)];
  }
  // Ticked on the Repos tab and sent here to be grouped.
  if (state.wsNew) { openEditor(null, state.wsNew); delete state.wsNew; }
  var SHOW = 8;
  var tag = function (r) { return h('code', { class: 'tag', text: r }); };
  var rows = spaces.map(function (ws) {
    var said = h('div');
    var adding = h('div', { hidden: true });
    var more = ws.repos.length - SHOW;
    var repoTags = h('div', { class: 'row', style: 'gap:6px' }, ws.repos.slice(0, SHOW).map(tag),
      more > 0 ? h('button', { class: 'linkish', style: 'font-size:13px', text: '+' + more + ' more', onclick: function () { fill(repoTags, ws.repos.map(tag)); } }) : null);
    return h('div', { class: 'ws-row stack', style: 'gap:10px' },
      h('div', { class: 'spread', style: 'align-items:center' },
        h('div', { class: 'stack', style: 'gap:2px' }, h('b', { text: ws.name }),
          h('span', { class: 'faint', style: 'font-size:13px', text: plural(ws.repos.length, 'repo', 'repos') + (ws.instructions ? ' · has instructions' : '') })),
        h('div', { class: 'row', style: 'gap:14px;align-items:center' },
          ws.workers.length ? h('div', { class: 'row', style: 'gap:6px' }, workerTags(ws.workers, workers)) : h('span', { class: 'faint', style: 'font-size:13px', text: 'No worker yet' }),
          h('button', { class: 'linkish', style: 'font-size:13px;color:var(--go)', text: '+ Add worker', onclick: function () {
            if (adding.hidden) fill(adding, placeWorker(ws.name, workers, true));
            adding.hidden = !adding.hidden;
          } }),
          admin ? h('button', { class: 'linkish', text: 'Edit', onclick: function () { openEditor(ws); } }) : null,
          admin ? h('button', { class: 'linkish', text: 'Remove', onclick: function () {
            if (!window.confirm('Remove the workspace ' + ws.name + '? Its repos stay connected; workers in it go back to having no place to work.')) return;
            api('POST', '/api/workspaces/' + encodeURIComponent(ws.id) + '/remove', {}).then(function (x) { fill(said, msg(x, 'Removed.')); if (x.ok !== false) setTimeout(render, 800); });
          } }) : null)),
      repoTags,
      ws.instructions ? h('details', null, h('summary', { class: 'faint', style: 'font-size:13px', text: 'Instructions every run reads' }), h('div', { style: 'white-space:pre-wrap;margin-top:6px;font-size:13.5px', text: ws.instructions })) : null,
      adding, said);
  });
  var list = rows.length ? h('section', { class: 'panel ws-list' }, rows)
    : h('div', { class: 'panel pad dashed faint', text: 'No workspaces yet. Start one here, or tick two or more repos on the Repos tab and group them.' });
  return [intro, slot, list];
}

/// One secret's value, pasted and saved; never read back. A text field
/// drawn as dots (.secret), so the password manager leaves it alone.
function secretField(name, onDone) {
  var input = h('input', { type: 'text', class: 'secret', placeholder: 'Paste the value', 'aria-label': 'Value for ' + name, autocomplete: 'off', spellcheck: 'false' });
  var out = h('div');
  var save = h('button', { class: 'btn go', text: 'Save', onclick: function (e) {
    if (!input.value.trim()) { input.focus(); return; }
    var restore = busy(e.target, 'Saving…');
    api('POST', '/api/secrets', { name: name, value: input.value }).then(function (x) {
      restore(); input.value = ''; out.textContent = ''; out.appendChild(msg(x, name + ' is saved and in use.'));
      if (x.ok !== false) setTimeout(onDone || render, 900);
    });
  } });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') save.click(); });
  return h('div', { class: 'stack', style: 'gap:8px' }, h('div', { class: 'inline-form' }, input, save), out);
}

/// What the server keeps secret: where, which are set, what needs a missing
/// one. One row each; values go in and never come back out.
/// A tool's settings by name, values never shown; an admin can set new
/// values for some and keep the rest, and who has the tool stays as it is.
/// A command tool's command and settings, edited in place. A setting's
/// value never comes back to the browser: each shows as KEY= and a blank
/// keeps it, a line taken out drops it, a new line adds one.
function toolEdit(t, reopen) {
  var out = h('div', { 'aria-live': 'polite' });
  // Padded as the Keys card's rows are, so the command doesn't sit on the border.
  var box = h('div', { class: 'stack', style: 'gap:10px;padding:12px 14px' });
  var quote = function (a) { return /\s/.test(a) ? '"' + a + '"' : a; };
  var shut = function () {
    fill(box, [h('div', { class: 'row', style: 'gap:12px;flex-wrap:nowrap;align-items:flex-start' },
      h('code', { style: 'font-size:12.5px;line-height:1.5;overflow-wrap:anywhere;flex:1 1 auto;min-width:0;padding-top:3px', text: t.target }),
      h('button', { class: 'btn small', style: 'flex:none', text: 'Edit', onclick: open_ })), out]);
  };
  var open_ = function () {
    var cmd = h('input', { type: 'text', class: 'tp-ctl', value: [t.command || ''].concat(t.args || []).map(quote).join(' '), 'aria-label': 'Command', spellcheck: 'false' });
    var env = h('textarea', { class: 'tp-ctl', 'aria-label': 'Settings', spellcheck: 'false', style: 'min-height:70px;font-family:var(--mono, monospace)' });
    env.value = t.secrets.map(function (k) { return k + '='; }).join('\n');
    var save = h('button', { class: 'btn small go', text: 'Save and check' });
    save.onclick = function () {
      var parts = splitArgs(cmd.value.trim());
      if (!parts[0]) { cmd.focus(); return; }
      var restore = busy(save, 'Saving…');
      api('POST', '/api/admin/tools/' + encodeURIComponent(t.name) + '/edit', { command: parts[0], args: parts.slice(1), env: kvLines(env.value, '=') }).then(function (x) {
        restore();
        if (x.ok === false) { fill(out, [msg(x)]); return; }
        fill(out, [msg(x, 'Saved ' + x.changed.join(', ') + '. Workers use it from their next run.')]);
        if (reopen) setTimeout(reopen, 900); else shut();
      });
    };
    fill(box, [h('label', { class: 'field' }, 'Command', cmd),
      h('label', { class: 'field' }, 'Settings (one KEY=value a line)', env),
      h('span', { class: 'faint', style: 'font-size:12px', text: 'Values are never shown. Leave one blank to keep it, take its line out to drop it, add a line for a new one.' }),
      h('div', { class: 'row', style: 'gap:8px' }, save, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: shut })), out]);
    cmd.focus();
  };
  shut();
  return h('section', { class: 'tp-sec' }, h('div', { class: 'tp-head' }, h('h3', { class: 't-kind', text: 'How it starts' })), h('div', { class: 'tp-card' }, box));
}

function toolKeys(t, canEdit, reopen) {
  var command = t.kind !== 'http';
  var out = h('div', { 'aria-live': 'polite' });
  var rows = t.secrets.map(function (k) {
    var secret = /TOKEN|SECRET|PASSWORD|KEY/i.test(k);
    var hint = (t.settings && t.settings[k]) || '';
    var row = h('div', { class: 'tp-key' });
    var drawRow = function (editing) {
      if (!editing) {
        fill(row, [h('span', { class: 'stack', style: 'gap:2px;min-width:0' }, h('code', { class: 'tp-kn', text: k }), hint ? h('span', { class: 'faint', style: 'font-size:12px', text: hint }) : null),
          h('span', { class: 'tp-set', text: 'Set' }),
          canEdit && command ? h('button', { class: 'btn small', text: 'Replace', onclick: function () { drawRow(true); } }) : h('span')]);
        row.classList.remove('editing');
        return;
      }
      row.classList.add('editing');
      var input = h('input', { type: secret ? 'password' : 'text', class: 'tp-ctl', placeholder: 'Paste the new value', autocomplete: 'off', 'aria-label': 'New value for ' + k });
      var save = h('button', { class: 'btn small go', text: 'Save and check' });
      save.onclick = function () {
        if (!input.value.trim()) { input.focus(); return; }
        var values = {}; values[k] = input.value;
        var restore = busy(save, 'Saving…');
        api('POST', '/api/admin/tools/' + encodeURIComponent(t.name) + '/settings', { values: values }).then(function (x) {
          restore();
          if (x.ok === false) { fill(out, [msg(x)]); return; }
          var line = 'Saved ' + k + (x.fixed && x.fixed.length ? ' (added https://)' : '') + '.';
          if (x.login && x.login.state === 'rejected') { fill(out, [msg({ ok: false, error: line + ' But the sign-in is still refused: ' + x.login.reason })]); drawRow(false); return; }
          fill(out, [msg(x, line + (x.login && x.login.state === 'ok' ? ' It signs in' + (x.login.as ? ' as ' + x.login.as : '') + '.' : '') + ' Workers use it from their next run.')]);
          if (reopen) reopen(); else drawRow(false);
        });
      };
      fill(row, [h('span', { class: 'stack', style: 'gap:2px;min-width:0' }, h('code', { class: 'tp-kn', text: k }), hint ? h('span', { class: 'faint', style: 'font-size:12px', text: hint }) : null),
        h('span', { class: 'tp-set', text: 'Set' }), h('span'),
        h('div', { class: 'stack', style: 'gap:8px;grid-column:1 / -1' }, input,
          h('div', { class: 'row', style: 'gap:8px' }, save, h('button', { class: 'btn small quiet', text: 'Cancel', onclick: function () { drawRow(false); } })))]);
      input.focus();
    };
    drawRow(false);
    return row;
  });
  return h('section', { class: 'tp-sec' },
    h('div', { class: 'tp-head' }, h('h3', { class: 't-kind', text: 'Keys' }), h('span', { class: 'faint', style: 'font-size:12px', text: 'Kept in the server’s secrets, never shown' })),
    h('div', { class: 'tp-card' }, rows), out);
}

function viewSecrets() {
  return api('GET', '/api/secrets').then(function (data) {
    var top = head('Secrets');
    if (data.ok === false) return [top, msg(data)];
    var ro = data.store.readOnly;
    var using = data.model ? { anthropic: 'the Anthropic API', bedrock: 'Bedrock', vertex: 'Vertex AI' }[data.model.provider] : '';
    var about = h('section', { class: 'panel pad stack', style: 'gap:10px' },
      h('dl', { class: 'rules' },
        data.model ? [h('dt', { text: 'Model' }), h('dd', { text: data.model.detail })] : null,
        h('dt', { text: 'Kept in' }), h('dd', { text: data.store.where + (ro ? ' (managed there)' : '') })),
      data.store.warning ? h('div', { class: 'msg err', text: data.store.warning }) : null,
      data.error ? h('div', { class: 'msg err', text: 'Could not read them just now: ' + data.error }) : null,
      h('p', { class: 'faint', text: 'Changes apply at once, no restart. A secret set in the server’s environment (its task definition or deploy/.env) wins, and is changed there.' }));
    var when = function (s) { return s.updatedAt ? 'Set ' + new Date(s.updatedAt).toLocaleDateString() + (s.updatedBy ? ' by ' + s.updatedBy : '') : 'Set'; };
    // Grouped by what they're for, in the server's order; pairs that go
    // together (a token and its user name) stay side by side.
    var GROUPS = [
      ['model', 'Model', 'Only the one for the model this server uses matters.'],
      ['git', 'Git hosts', 'For pushing workers’ branches to the connected repos.'],
      ['slack', 'Slack', 'Workers asking and answering in Slack.'],
      ['signin', 'Sign-in', 'Company sign-in to this console.'],
      ['google', 'Google Drive', 'Saving team tasks to people’s own Drive.'],
      ['cloud', 'Workers’ AWS access', 'The roles workers, and repos’ setup and Save & try, use for AWS, never this server’s own. Pick one per worker on its Access tab.'],
      ['tools', 'Tool credentials', 'Credentials you added for tools.']];
    var rowFor = function (s) {
      var chip = s.state === 'environment' ? h('span', { class: 'tag go', text: 'Set by the environment' })
        : s.state === 'stored' ? h('span', { class: 'tag go', text: when(s) })
        : s.state === 'notNeeded' ? h('span', { class: 'tag', text: 'Not needed · using ' + using })
        : s.neededBy.length ? h('span', { class: 'tag need', text: 'Needed for ' + s.neededBy.join(', ') })
        : h('span', { class: 'tag', text: 'Not set' });
      var editor = h('div', { class: 'srow-edit stack', style: 'gap:10px', hidden: true });
      var help = h('div', { class: 'stack', style: 'gap:6px;font-size:13px' },
        h('p', null, h('strong', { text: 'Why: ' }), s.why),
        s.how ? h('p', null, h('strong', { text: 'How to get one: ' }), s.how) : null,
        s.link ? h('a', { href: s.link, target: '_blank', rel: 'noopener', text: 'Open that page ↗' }) : null);
      var open = function () { editor.hidden = !editor.hidden; if (!editor.hidden && !editor.firstChild) { editor.appendChild(help); editor.appendChild(secretField(s.name)); } if (!editor.hidden) { var f = editor.querySelector('input'); if (f) f.focus(); } };
      var actions = ro || s.state === 'environment' ? h('button', { class: 'linkish', text: 'Why?', onclick: function () { editor.hidden = !editor.hidden; if (!editor.firstChild) editor.appendChild(help); } }) : h('div', { class: 'row', style: 'gap:10px;justify-content:flex-end' },
        s.state === 'stored' ? h('button', { class: 'linkish', text: 'Remove', onclick: function () {
          api('POST', '/api/secrets/' + encodeURIComponent(s.name) + '/remove', {}).then(function (x) { if (x.ok === false) { editor.hidden = false; editor.textContent = ''; editor.appendChild(msg(x)); } else render(); });
        } }) : null,
        h('button', { class: 'btn small', text: s.state === 'stored' ? 'Replace' : 'Set', onclick: open }));
      return h('div', { class: 'srow' + (s.state === 'notNeeded' ? ' quiet' : '') },
        h('div', { class: 'srow-name' }, h('code', { text: s.name }), s.label ? h('span', { class: 'faint', text: s.label }) : null),
        chip, actions, editor);
    };
    var known = GROUPS.map(function (g) { return g[0]; });
    var groupOf = function (s) { return known.indexOf(s.group) >= 0 ? s.group : 'tools'; };
    var groups = GROUPS.map(function (g) {
      var members = data.secrets.filter(function (s) { return groupOf(s) === g[0]; });
      if (!members.length) return null;
      // A group with something it needs unset says so in its heading.
      var needs = members.some(function (s) { return s.state === 'missing' && s.neededBy.length; });
      return h('section', { class: 'panel srows' },
        h('div', { class: 'stack', style: 'gap:2px;padding:14px 16px 6px' },
          h('div', { class: 'row', style: 'gap:8px' }, h('h2', { class: 'section-title', text: g[1] }), needs ? h('span', { class: 'tag need', text: 'Needs one' }) : null),
          h('span', { class: 'faint', style: 'font-size:12.5px', text: g[2] })),
        members.map(rowFor));
    });
    var custom = ro ? null : (function () {
      var name = h('input', { type: 'text', placeholder: 'JIRA_API_TOKEN', 'aria-label': 'Secret name', spellcheck: 'false' });
      var slot = h('div');
      var next = h('button', { class: 'btn', text: 'Next', onclick: function () { slot.textContent = ''; var n = name.value.trim().toUpperCase(); if (n) { slot.appendChild(secretField(n)); slot.querySelector('input').focus(); } } });
      name.addEventListener('keydown', function (e) { if (e.key === 'Enter') next.click(); });
      return h('section', { class: 'panel pad stack', style: 'gap:10px' },
        h('h2', { class: 'section-title', text: 'Add a tool credential' }),
        h('p', { class: 'faint', text: 'Capitals, ending _TOKEN, _API_KEY, _KEY, _SECRET or _PASSWORD.' }),
        h('div', { class: 'inline-form' }, name, next), slot);
    })();
    return [top, about].concat(groups.filter(Boolean), [custom]);
  });
}

/// Build tools the server downloads for workers and repo tests (Java, Node,
/// Python, Go, and custom archives), and which version each repo uses.
/// Drawn again every few seconds while one downloads.
function viewToolchains() {
  return api('GET', '/api/toolchains').then(function (data) {
    var top = head('Toolchains');
    if (data.ok === false) return [top, msg(data)];
    var problem = h('div', { hidden: true });
    var post = function (btn, label, url, body) {
      var restore = busy(btn, label);
      api('POST', url, body || {}).then(function (x) { restore(); if (x.ok === false) { problem.hidden = false; fill(problem, msg(x)); problem.scrollIntoView({ block: 'nearest' }); } else render(); });
    };
    var find = function (kit, v) { return data.toolchains.filter(function (t) { return t.kit === kit && t.version === v; })[0]; };
    var readyOf = function (kit) { return data.toolchains.filter(function (t) { return t.kit === kit && t.status === 'ready'; }).map(function (t) { return t.version; }); };
    var chipOf = function (t) {
      return !t ? h('span', { class: 'faint', text: 'Not installed' })
        : t.status === 'installing' ? h('span', { class: 'tag need', text: 'Downloading…' })
        : t.status === 'failed' ? h('span', { class: 'tag bad', text: 'Failed', title: t.error || '' })
        : h('span', { class: 'tag go', text: t.detail || 'Installed' });
    };
    var failure = function (t) { return t && t.status === 'failed' && t.error ? h('div', { class: 'msg err', style: 'grid-column:1/-1', text: t.error }) : null; };
    var removeBtn = function (t) { return t && t.status !== 'installing' ? h('button', { class: 'linkish', text: 'Remove', onclick: function (e) { post(e.target, 'Removing…', '/api/toolchains/' + encodeURIComponent(t.id) + '/remove'); } }) : null; };

    var kitSections = data.kits.map(function (k) {
      var rows = k.versions.map(function (v) {
        var t = find(k.id, v);
        var isDefault = t && t.status === 'ready' && data.defaults[k.id] === v;
        return h('div', { class: 'srow' + (t ? '' : ' quiet') },
          h('div', { class: 'srow-name' }, h('b', { text: k.label + ' ' + v })),
          chipOf(t),
          h('div', { class: 'row', style: 'gap:10px;justify-content:flex-end' },
            isDefault ? h('span', { class: 'tag go', text: 'Default' }) : null,
            t && t.status === 'ready' && !isDefault ? h('button', { class: 'linkish', text: 'Make default', onclick: function (e) { post(e.target, 'Saving…', '/api/toolchains/default', { kit: k.id, version: v }); } }) : null,
            removeBtn(t),
            !t || t.status === 'failed' ? h('button', { class: 'btn small', text: t ? 'Try again' : 'Install', onclick: function (e) { post(e.target, 'Starting…', '/api/toolchains', { kit: k.id, version: v }); } }) : null),
          failure(t));
      });
      return h('section', { class: 'panel stack', style: 'gap:0' },
        h('div', { class: 'pad', style: 'padding-bottom:4px' }, h('h2', { class: 'section-title', text: k.label }),
          h('span', { class: 'faint', style: 'font-size:13px', text: 'From ' + k.source + (k.homeVar ? '. Sets ' + k.homeVar + '.' : '.') })),
        h('div', { class: 'srows' }, rows));
    });

    var customs = data.toolchains.filter(function (t) { return t.kit === 'custom'; });
    var customRows = customs.map(function (t) {
      return h('div', { class: 'srow' },
        h('div', { class: 'srow-name' }, h('b', { text: t.version }), h('span', { class: 'faint', style: 'word-break:break-all', text: t.custom ? t.custom.url : '' })),
        chipOf(t),
        h('div', { class: 'row', style: 'gap:10px;justify-content:flex-end' },
          removeBtn(t),
          t.status === 'failed' && t.custom ? h('button', { class: 'btn small', text: 'Try again', onclick: function (e) {
            post(e.target, 'Starting…', '/api/toolchains', { kit: 'custom', version: t.version, url: t.custom.url, sha256: t.custom.sha256 || '', bin: t.custom.bin, env: t.custom.env });
          } }) : null),
        failure(t));
    });
    var cName = h('input', { type: 'text', placeholder: 'terraform', 'aria-label': 'Name', spellcheck: 'false' });
    var cUrl = h('input', { type: 'url', placeholder: 'https://…/tool-linux-arm64.tar.gz', 'aria-label': 'Archive address', spellcheck: 'false' });
    var cSum = h('input', { type: 'text', placeholder: 'sha256 (recommended)', 'aria-label': 'sha256', spellcheck: 'false' });
    var cBin = h('input', { type: 'text', value: 'bin', 'aria-label': 'Folder to put on PATH', spellcheck: 'false' });
    var cEnv = h('textarea', { rows: '2', placeholder: 'NAME=value, one per line. {home} is where it unpacks.', 'aria-label': 'Variables', spellcheck: 'false' });
    var customForm = h('div', { class: 'stack', style: 'gap:8px;max-width:640px' },
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, cName, cBin),
      cUrl, cSum, cEnv,
      h('div', null, h('button', { class: 'btn small', text: 'Install', onclick: function (e) {
        var env = {};
        cEnv.value.split('\n').forEach(function (l) { var i = l.indexOf('='); if (i > 0) env[l.slice(0, i).trim()] = l.slice(i + 1).trim(); });
        post(e.target, 'Starting…', '/api/toolchains', { kit: 'custom', version: cName.value.trim(), url: cUrl.value.trim(), sha256: cSum.value.trim(), bin: cBin.value.trim() || 'bin', env: env });
      } })));
    var customSection = h('section', { class: 'panel stack', style: 'gap:0' },
      h('div', { class: 'pad stack', style: 'gap:6px' }, h('h2', { class: 'section-title', text: 'Custom' }),
        h('p', { class: 'faint', style: 'font-size:13px', text: 'Anything else a build needs, from a .tar.gz or .tar.xz: Terraform, a Maven, another runtime. Pick the build for this server’s OS and CPU (' + (data.platform || 'see Readiness') + '). It runs on the server like any other tool here, so give its sha256 when the publisher lists one; a download that doesn’t match is never installed. Every custom kit is on every run’s PATH.' })),
      customRows.length ? h('div', { class: 'srows' }, customRows) : null,
      h('div', { class: 'pad' }, customForm));

    // A repo's gap for a kit: what it needs that its runs don't get.
    var gapOf = function (r, kit) { return (r.gaps || []).filter(function (g) { return g.kit === kit; })[0]; };
    var installGap = function (g) { return g && g.install ? h('button', { class: 'btn small', text: 'Install ' + g.label + ' ' + g.install, onclick: function (e) { post(e.target, 'Starting…', '/api/toolchains', { kit: g.kit, version: g.install }); } }) : null; };
    // Kits something is installed for, and kits a repo needs with none.
    var usedKits = data.kits.filter(function (k) { return readyOf(k.id).length || data.repos.some(function (r) { return gapOf(r, k.id); }); });
    var repoTable = !data.repos.length ? h('p', { class: 'faint', text: 'No repos connected yet. Each one you connect can pick its versions here.' })
      : !usedKits.length ? h('p', { class: 'faint', text: 'Install something above, then pick versions per repo here.' })
      : h('div', { class: 'tscroll' }, h('table', { class: 'data' },
          h('thead', null, h('tr', null, h('th', { text: 'Repo' }), usedKits.map(function (k) { return h('th', { text: k.label }); }))),
          h('tbody', null, data.repos.map(function (r) {
            return h('tr', null, h('td', null, h('b', { text: r.name })), usedKits.map(function (k) {
              var ready = readyOf(k.id), asks = r.asks[k.id], gap = gapOf(r, k.id);
              if (!ready.length) {
                return h('td', null, gap ? h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, h('span', { class: 'tag bad', text: 'Needs ' + k.label + (gap.range || gap.asked ? ' ' + (gap.range || gap.asked) : ''), title: gap.gap + '.' }), installGap(gap)) : h('span', { class: 'faint', text: '—' }));
              }
              var auto = asks && ready.indexOf(asks) >= 0 ? 'As the repo asks (' + k.label + ' ' + asks + ')'
                : 'Default (' + k.label + ' ' + data.defaults[k.id] + ')' + (asks ? ' · repo asks ' + asks + ', not installed' : '');
              return h('td', null, h('select', { 'aria-label': k.label + ' for ' + r.name, onchange: function (e) { post(e.target, 'Saving…', '/api/repos/' + encodeURIComponent(r.name) + '/toolchain', { kit: k.id, version: e.target.value }); } },
                h('option', { value: '', text: auto, selected: !r.picks[k.id] }),
                ready.map(function (v) { return h('option', { value: v, text: k.label + ' ' + v, selected: r.picks[k.id] === v }); })), installGap(gap));
            }));
          }))));

    var installing = data.toolchains.some(function (t) { return t.status === 'installing'; });
    var page = h('div', { class: 'stack', 'data-toolchains': '1' },
      h('section', { class: 'panel pad stack', style: 'gap:10px' },
        h('p', { class: 'faint', text: 'Downloaded onto the server’s data volume and checked against their published checksums, so they survive restarts and upgrades. Every worker’s shell and every repo’s test command gets one version of each kit on PATH: the repo’s pick below, else what the repo asks for when that’s installed, else the default. What a repo asks for is read from .nvmrc, .node-version, package.json engines, .python-version, pyproject.toml, .sdkmanrc, .java-version, build.gradle, pom.xml, go.mod or .tool-versions. A Gradle repo with gradlew fetches its own Gradle and needs only Java; one without needs Gradle here. A repo that needs something missing is flagged below and on Repos. From the next run on, no restart.' }),
        problem),
      kitSections, customSection,
      h('section', { class: 'panel pad stack', style: 'gap:10px' }, h('h2', { class: 'section-title', text: 'Versions each repo uses' }), repoTable));
    // Still on this page a few seconds on: see how the download is going.
    if (installing) setTimeout(function () { if (document.querySelector('[data-toolchains]')) render(); }, 4000);
    return [top, page];
  });
}

/// Rechecked: drawn again by Check again, so the header says it just ran.
/// Who the org is: org.json's name, address and time zone, from the
/// console instead of overcli org init. Saving also pins the Slack
/// workspace the bot is connected to, and makes you an admin in Slack.
function orgSetupForm(os) {
  var guessTz = '';
  try { guessTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* older browsers */ }
  var name = h('input', { type: 'text', value: os.name, placeholder: 'Acme', 'aria-label': 'Org name' });
  var url = h('input', { type: 'text', value: os.publicUrl || location.origin, placeholder: 'https://overgo.acme.internal' });
  var tz = h('input', { type: 'text', value: os.timezone || guessTz, placeholder: 'America/New_York' });
  var out = h('div', { 'aria-live': 'polite' });
  var note = function (text, bad) { return h('p', { class: 'faint', style: 'font-size:13px;margin:0' + (bad ? ';color:var(--bad)' : ''), text: text }); };
  var slackNote = os.slackMismatch
    ? note('overgo is connected to a different Slack workspace (' + os.slackConnectedTo + ') than the one this org is pinned to (' + os.slackTeamId + '), so Slack is refused. Use the right workspace’s tokens on Setup → Secrets.', true)
    : os.slackTeamId ? note('Pinned to Slack workspace ' + os.slackTeamId + ': the bot never answers another workspace.')
    : os.slackConnectedTo ? note('Saving pins the org to the Slack workspace overgo is connected to (' + os.slackConnectedTo + '), so the bot never answers another workspace.')
    : note('Slack isn’t connected yet. Once it is, come back and save again to pin this org to its workspace.');
  var meNote = os.meInSlack ? null : h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
    note(os.slackConnectedTo ? 'You signed in without Slack, so Slack doesn’t know you’re an admin. Link your Slack on People.' : 'Once Slack is connected, link your Slack on People so Slack knows you’re an admin.'),
    os.slackConnectedTo ? h('button', { class: 'btn small', text: 'Link your Slack', onclick: function () { go('people'); } }) : null);
  var save = h('button', { class: 'btn go small', text: os.exists ? 'Save' : 'Set up ' + (os.name || 'the org') });
  save.onclick = function () {
    var restore = busy(save, 'Saving…');
    api('POST', '/api/admin/org-setup', { name: name.value, publicUrl: url.value, timezone: tz.value }).then(function (r) {
      restore();
      if (r.ok === false) { out.textContent = ''; out.appendChild(msg(r)); return; }
      state.setupTab = 'ready'; render();
    });
  };
  name.oninput = function () { if (!os.exists) save.textContent = 'Set up ' + (name.value.trim() || 'the org'); };
  return h('div', { class: 'stack', style: 'gap:10px;padding:14px 16px;border:1px solid var(--line);border-radius:10px' },
    h('b', { text: os.exists ? 'Who the org is' : 'Say who the org is' }),
    os.exists ? null : note('It names the org in the console, Slack and Claude, and sets the time zone schedules run in. Until it’s set, only admins can hire.'),
    h('div', { class: 'grid2' },
      h('label', { class: 'field' }, 'Name', name),
      h('label', { class: 'field' }, 'Console address', url),
      h('label', { class: 'field' }, 'Time zone', tz)),
    note('The console address is where links sent from Slack point. Use the address people reach this server at, not localhost, unless you’re trying it on this machine.'),
    slackNote, meNote,
    h('div', { class: 'row', style: 'gap:10px' }, save), out);
}

/// A quiet note beside a Setup page in the left nav: a count, or what's
/// wrong. Pages fill it from data they already loaded.
/// Set Setup's nav buttons by page, so a page can mark them before they're on screen.
var setupButtons = {};
function setupNavNote(id, text, cls) {
  var b = setupButtons[id];
  if (!b) return;
  // A note says what the light would: one or the other.
  var light = b.querySelector('.light');
  if (light && text) light.remove();
  var m = b.querySelector('.rd-navm');
  if (!text) { if (m) m.remove(); return; }
  if (!m) b.appendChild(m = h('span', { class: 'rd-navm' }));
  m.className = 'rd-navm' + (cls ? ' ' + cls : '');
  m.textContent = text;
}

/// How many of how many, as a ring.
function rdRing(done, total) {
  var C = 2 * Math.PI * 34;
  var svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 84 84'); svg.setAttribute('width', '84'); svg.setAttribute('height', '84');
  svg.setAttribute('class', 'rd-ring' + (done === total ? ' all' : ''));
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', done + ' of ' + total + ' required items ready');
  var circle = function (cls, dash) {
    var c = document.createElementNS(SVG, 'circle');
    c.setAttribute('cx', '42'); c.setAttribute('cy', '42'); c.setAttribute('r', '34'); c.setAttribute('class', cls);
    if (dash != null) { c.setAttribute('stroke-dasharray', dash.toFixed(1) + ' ' + C.toFixed(1)); c.setAttribute('transform', 'rotate(-90 42 42)'); }
    return c;
  };
  svg.appendChild(circle('track'));
  if (done) svg.appendChild(circle('fill', total ? (done / total) * C : 0));
  var t = document.createElementNS(SVG, 'text');
  t.setAttribute('x', '42'); t.setAttribute('y', '49'); t.setAttribute('text-anchor', 'middle');
  t.textContent = done + '/' + total;
  svg.appendChild(t);
  return svg;
}

/// Readiness: what still needs someone first, then what's ready, small;
/// the disk and anything kept for unpushed work; and, on the right, this
/// server and the latest changes to it.
function readiness() {
  return readyCard(false).then(function (cardNode) {
    return [h('div', { class: 'rd-layout' },
      h('div', { class: 'rd-main' }, cardNode, storagePanel(), metricsPanel()),
      h('aside', { class: 'rd-rail', 'aria-label': 'This server' }, serverCard(), recentChanges()))];
  });
}

function readyCard(rechecked) {
  return Promise.all([api('GET', '/api/admin/health'), api('GET', '/api/tools'), api('GET', '/api/projects'), api('GET', '/api/admin/people'), api('GET', '/api/admin/requests'), api('GET', '/api/admin/org-setup')]).then(function (r) {
    var hl = r[0], tl = r[1], places = r[2] || [], ppl = r[3], req = r[4];
    var os = r[5] && r[5].ok !== false ? r[5].org : null;
    var orgBox = h('div', { class: 'rd-orgbox' });
    if (os && !os.exists) orgBox.appendChild(orgSetupForm(os));
    if (hl.ok === false) return msg(hl);
    var item = function (name) { return hl.items.filter(function (i) { return i.name === name; })[0]; };
    var model = item('Models'), slack = item('Slack'), sso = item('Company sign-in'), capacity = item('Capacity');
    var missing = tl.ok === false ? [] : tl.missing;
    var toolCount = tl.ok === false || !tl.tools ? null : tl.tools.length;
    var people = ppl.ok === false ? [] : ppl.people;
    var asking = req.ok === false ? 0 : req.requests.length;
    var spaces = places.filter(function (p) { return p.kind === 'workspace'; }).length;
    // The server's own Workers folder is somewhere to work, but not a repo.
    var repos = places.filter(function (p) { return p.kind !== 'workspace' && !p.everyday; }).length;
    var hasFolder = places.some(function (p) { return p.everyday; });
    var orgOk = !!(os && os.exists && os.name && !os.slackMismatch && !(os.slackConnectedTo && !os.slackTeamId));
    var unpinned = !!(os && os.exists && os.slackConnectedTo && !os.slackTeamId);
    var toggleOrg = function () {
      if (orgBox.firstChild) { orgBox.textContent = ''; return; }
      orgBox.appendChild(orgSetupForm(os)); var first = orgBox.querySelector('input'); if (first) first.focus();
    };
    var trim = function (s) { return String(s || '').replace(/\.$/, ''); };
    // Each check: a short line when ready, the whole story when not, and
    // the one thing to do about it.
    var checks = [
      { ok: orgOk, title: 'Who the org is', bad: !!(os && os.slackMismatch),
        detail: os ? [os.name, os.timezone || 'Server time zone', os.slackTeamId ? 'Slack pinned' : null].filter(Boolean).join(' · ') : '',
        problem: !os ? 'Checking…'
          : !os.exists ? 'Not set yet. Until it is, only admins can hire, and Slack doesn’t know who the admins are.'
          : os.slackMismatch ? 'Slack is connected to a different workspace than this org is pinned to, so Slack is refused.'
          : unpinned ? 'The Slack workspace isn’t pinned, so the bot would answer in any workspace its tokens reach.'
          : 'The org has no name yet.',
        chips: os && os.exists ? [[!!os.name, 'Name: ' + (os.name || 'not set')], [true, 'Time zone: ' + (os.timezone || 'server default')], os.slackConnectedTo || os.slackTeamId ? [!!os.slackTeamId && !os.slackMismatch, 'Slack workspace: ' + (os.slackMismatch ? 'wrong one' : os.slackTeamId ? 'pinned' : 'not pinned')] : null].filter(Boolean) : null,
        action: os ? [!os.exists ? 'Set it up' : unpinned ? 'Pin workspace' : 'Fix it', toggleOrg] : null,
        link: os ? ['Change', toggleOrg] : null },
      { ok: !!(model && model.ok), title: 'A model to think with', detail: model ? trim(model.detail) : 'Checking…', problem: model ? model.detail : 'Checking which models are signed in…' },
      { ok: !!(slack && slack.ok), title: 'Slack, for questions and approvals', detail: slack ? trim(slack.detail) : '', problem: slack ? slack.detail : 'Not connected.',
        action: ['How to connect it', function () { go('connect', { connectTab: 'slack' }); }],
        link: ['Open', function () { go('connect', { connectTab: 'slack' }); }] },
      { ok: places.length > 0, title: 'A place to work', detail: repos || spaces ? [repos ? plural(repos, 'repo', 'repos') : null, spaces ? plural(spaces, 'workspace', 'workspaces') : null].filter(Boolean).join(' · ') : hasFolder ? 'The Workers folder only. Connect a repo for code work.' : '',
        problem: 'No repo or folder yet. Connect a repo on the Repos tab, or an operator adds a folder with: overcli projects add <folder>',
        action: ['Connect a repo', function () { state.setupTab = 'repos'; render(); }],
        link: ['View all', function () { state.setupTab = 'repos'; render(); }] },
      { ok: !missing.length, title: 'The tools workers need', bad: missing.length > 0,
        detail: toolCount ? 'All ' + plural(toolCount, 'listed tool', 'listed tools') + ' installed' : 'Every tool a worker lists is installed',
        problem: missing.map(function (m) { return m.name + ' is missing — ' + m.workers.join(', ') + (m.workers.length === 1 ? ' needs' : ' need') + ' it'; }).join('; '),
        action: missing.length ? ['Install ' + missing[0].name, function () { state.setupTab = 'tools'; render(); }] : null,
        link: ['Tools', function () { state.setupTab = 'tools'; render(); }] },
      { ok: people.length > 1 && !asking, title: 'People', detail: plural(people.length, 'person', 'people') + ' with access',
        problem: plural(people.length, 'person', 'people') + ' in' + (asking ? ', ' + asking + ' asking to join.' : '. Invite the people who will manage workers.'),
        action: asking ? ['Let them in', function () { go('people'); }] : ['Invite people', function () { go('people'); }],
        link: ['People', function () { go('people'); }] }
    ].concat(capacity ? [
      // Learning (no verdict yet) counts as fine; only "needs more" or "work is waiting" asks for attention.
      { ok: capacity.ok !== false, title: 'Capacity', detail: trim(capacity.detail.split('. ')[0]), problem: capacity.detail,
        action: ['Open Capacity', function () { state.setupTab = 'capacity'; render(); }],
        link: ['Capacity', function () { state.setupTab = 'capacity'; render(); }] }] : []);
    var optional = [
      { ok: !!(sso && sso.ok), title: 'Company sign-in', detail: sso && sso.ok ? trim(sso.detail) : sso ? sso.detail : 'People sign in through Slack links until you set it up.',
        action: ['Set up sign-in', function () { state.setupTab = 'signin'; render(); }] }
    ];
    var todo = checks.filter(function (c) { return !c.ok; });
    var ready = checks.filter(function (c) { return c.ok; });
    var optOff = optional.filter(function (c) { return !c.ok; }).length;
    var done = ready.length, total = checks.length;
    setupNavNote('ready', done + '/' + total, done === total ? '' : 'need');
    if (repos + spaces) setupNavNote('repos', String(repos + spaces));

    var checkedAt = h('span', { class: 'faint rd-checked' + (rechecked ? ' rechecked' : '') }, rechecked ? icon('check', 14) : null, rechecked ? 'Checked just now' : 'Checked at ' + clock(Date.now()));
    var again = h('button', { class: 'btn small', text: 'Check again', onclick: function (e) {
      // Check in place, and long enough to see: a re-render alone is a flash.
      var b = e.currentTarget, sec = b.closest('section'), restore = busy(b, 'Checking…'), t0 = Date.now();
      sec.classList.add('checking');
      readyCard(true).then(function (next) {
        setTimeout(function () { if (sec.isConnected && next) sec.replaceWith(next); else { restore(); sec.classList.remove('checking'); } }, Math.max(0, 700 - (Date.now() - t0)));
      }, function () { restore(); sec.classList.remove('checking'); });
    } });
    var okIcon = function () { return h('span', { class: 'rd-ok', 'aria-hidden': 'true' }, icon('tick', 12)); };
    return h('section', { class: 'sec rd-card', 'aria-labelledby': 'ready' },
      h('div', { class: 'rd-hero' },
        rdRing(done, total),
        h('div', { class: 'rd-hero-text' },
          h('h2', { id: 'ready', class: 'rd-hero-title', text: done === total ? 'Ready' : 'Almost ready — ' + plural(total - done, 'item needs', 'items need') + ' you' }),
          h('p', { class: 'faint', text: done + ' of ' + total + ' required items are ready.' + (optOff ? ' ' + plural(optOff, 'optional item isn’t', 'optional items aren’t') + ' set up yet.' : '') })),
        h('div', { class: 'rd-hero-act' }, checkedAt, again)),
      todo.length ? h('div', { class: 'rd-label need', text: 'Needs attention' }) : null,
      todo.map(function (c) {
        return h('div', { class: 'rd-attn' + (c.bad ? ' bad' : '') },
          h('span', { class: 'rd-bang', 'aria-hidden': 'true', text: '!' }),
          h('div', { class: 'rd-attn-text' },
            h('div', { class: 'rd-attn-title', text: c.title }),
            h('p', { class: 'faint', text: c.problem }),
            c.chips ? h('div', { class: 'rd-chips' }, c.chips.map(function (x) { return h('span', { class: 'rd-chip' + (x[0] ? '' : ' off'), text: (x[0] ? '✓ ' : '') + x[1] }); })) : null),
          c.action ? h('button', { class: 'btn small ' + (c.bad ? 'bad' : 'go'), text: c.action[0], onclick: c.action[1] }) : null);
      }),
      ready.length ? h('div', { class: 'rd-label', text: todo.length ? 'Ready' : 'Everything required' }) : null,
      ready.length ? h('div', { class: 'rd-grid' }, ready.map(function (c) {
        return h('div', { class: 'rd-cell' }, okIcon(),
          h('div', { class: 'rd-cell-text' }, h('div', { class: 'rd-cell-title', text: c.title }), h('div', { class: 'faint rd-cell-detail', text: c.detail, title: c.detail })),
          c.link ? h('button', { class: 'linkish rd-link', text: c.link[0], onclick: c.link[1] }) : null);
      })) : null,
      optional.map(function (c) {
        return h('div', { class: 'rd-opt' },
          h('span', { class: 'rd-chip', text: 'Optional' }),
          c.ok ? okIcon() : null,
          h('div', { class: 'rd-opt-text' }, h('b', { text: c.title }), h('span', { class: 'faint', text: ' · ' + c.detail })),
          c.ok ? null : h('button', { class: 'btn small', text: c.action[0], onclick: c.action[1] }));
      }),
      orgBox);
  });
}

/// This server at a glance, from what health already reports: the build,
/// the models, the workers, and whether anything is unwell.
function serverCard() {
  var body = h('div', null, h('p', { class: 'faint rd-pad', text: 'Checking…' }));
  var status = h('span', { class: 'faint' }), dot = h('span', { class: 'light' });
  var sec = h('section', { class: 'sec rd-side', 'aria-labelledby': 'rd-server' },
    h('div', { class: 'sec-head' }, h('span', { class: 'row', style: 'gap:8px' }, dot, h('h2', { id: 'rd-server', class: 'label', text: 'This server' })), status), body);
  api('GET', '/api/admin/health').then(function (hl) {
    if (hl.ok === false) { fill(body, msg(hl)); return; }
    var item = function (name) { return hl.items.filter(function (i) { return i.name === name; })[0]; };
    var model = item('Models'), wk = item('Workers'), slack = item('Slack');
    var unwell = hl.items.filter(function (i) { return i.ok === false; });
    dot.className = 'light ' + (unwell.length ? 'bad' : 'ok');
    status.textContent = unwell.length ? plural(unwell.length, 'problem', 'problems') : 'Healthy';
    // The server's own words for its workers: "2 working, 0 waiting …".
    var m = wk && /^(\d+) working.*?(\d+) stuck/.exec(wk.detail);
    var n = state.totals && state.totals.workers;
    var row = function (k, v, title) { return v ? h('div', { class: 'rd-kv' }, h('span', { text: k }), h('span', { text: v, title: title || v })) : null; };
    // A newer release only shows for admins (whoami). It links to what's
    // new and says how to upgrade: the server never replaces itself.
    var newer = state.me && state.me.newer;
    var version = state.me && state.me.version ? 'v' + state.me.version : '';
    fill(body, [
      newer && version
        ? h('div', { class: 'rd-kv' }, h('span', { text: 'Version' }),
            h('span', null, version + ' · ', h('a', { href: newer.url, target: '_blank', rel: 'noopener', title: 'What’s new in ' + newer.version, text: newer.version + ' is out' })))
        : row('Version', version),
      newer && version
        ? h('p', { class: 'faint rd-pad', style: 'font-size:12.5px', text: 'To upgrade, set OVERCLI_VERSION in deploy/.env if it pins an older one, then docker compose pull && docker compose up -d. Everything is on the volume, so nothing is lost.' })
        : null,
      row('Organization', hl.org && hl.org.name),
      row('Models', model ? String(model.detail).replace(/^Signed in: /, '').replace(/\.$/, '') : '', model && model.detail),
      row('Workers', m ? (n ? n + ' · ' : '') + m[1] + ' working' + (+m[2] ? ', ' + m[2] + ' stuck' : '') : wk ? wk.detail : '', wk && wk.detail),
      row('Slack', slack ? (slack.ok ? 'Connected' : slack.ok === false ? 'Not connected' : 'Off') : '', slack && slack.detail),
      row('Spend this month', money(hl.spend.spentUSD || 0) + (hl.spend.orgBudgetUSD ? ' of ' + money(hl.spend.orgBudgetUSD) : '')),
      unwell.length ? h('div', { class: 'rd-pad' }, unwell.map(function (i) { return h('p', { class: 'faint', style: 'color:var(--bad);font-size:12.5px', text: i.name + ': ' + i.detail }); })) : null,
      h('div', { class: 'rd-pad' }, h('button', { class: 'btn small quiet', text: 'Health details →', onclick: function () { go('admin'); } }))]);
  }, function () { fill(body, h('p', { class: 'faint rd-pad', text: 'Couldn’t reach the server.' })); });
  return sec;
}

/// The latest few entries of the decision log, who and what.
function recentChanges() {
  var body = h('div', null, h('p', { class: 'faint rd-pad', text: 'Loading…' }));
  var sec = h('section', { class: 'sec rd-side', 'aria-labelledby': 'rd-changes' },
    h('div', { class: 'sec-head' }, h('h2', { id: 'rd-changes', class: 'label', text: 'Recent changes' }), h('button', { class: 'linkish', text: 'Audit log →', onclick: function () { go('log'); } })), body);
  api('GET', '/api/admin/audit?limit=5').then(function (au) {
    if (au.ok === false) { fill(body, h('div', { class: 'rd-pad' }, msg(au))); return; }
    if (!au.entries.length) { fill(body, h('p', { class: 'faint rd-pad', text: 'Nothing changed yet.' })); return; }
    fill(body, au.entries.slice(0, 5).map(function (e) {
      return h('div', { class: 'rd-change' },
        whoChip(e.slackUserId || e.by),
        h('div', { class: 'rd-change-text' }, h('span', { text: e.what }), h('span', { class: 'faint rd-when', text: ago(e.at) })));
    }));
  }, function () { fill(body, h('p', { class: 'faint rd-pad', text: 'Couldn’t load the log.' })); });
  return sec;
}

/// Whether /metrics is on, and whether anything scrapes it: with the two
/// lines that turn it on, or a scrape config for this server. Turning it on
/// is the operator's (.env and a restart): the port opens at start.
function metricsPanel() {
  var body = h('div', { class: 'stack', style: 'gap:10px' }, h('p', { class: 'faint', text: 'Checking…' }));
  var sec = h('section', { class: 'panel pad stack', 'aria-labelledby': 'metrics' },
    h('div', { class: 'spread' }, h('h2', { id: 'metrics', class: 'section-title', style: 'font-size:18px', text: 'Metrics' }),
      h('a', { class: 'btn small quiet', href: '/docs/operator#metrics', target: '_blank', rel: 'noopener', text: 'What’s in them ↗' })), body);
  var note = function (text, bad) { return h('p', { class: 'faint', style: 'font-size:13px;margin:0' + (bad ? ';color:var(--bad)' : ''), text: text }); };
  var status = function (ok, text) {
    return h('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' },
      h('span', { class: ok ? 'ck-ok' : 'ck-off', style: 'flex:none;display:inline-flex' }, icon(ok ? 'check' : 'alert', 18)),
      h('span', { style: 'font-weight:550', text: text }));
  };
  // What /metrics would send right now: real numbers, read through the
  // console, so it works before the port is open.
  var preview = function () {
    var out = h('div', { class: 'stack', style: 'gap:6px' });
    var b = h('button', { class: 'btn small quiet', text: 'Show what it sends' });
    b.onclick = function () {
      if (out.firstChild) { out.textContent = ''; b.textContent = 'Show what it sends'; return; }
      var restore = busy(b, 'Reading…');
      api('GET', '/api/admin/metrics/preview').then(function (r) {
        restore();
        out.textContent = '';
        if (r.ok === false) { out.appendChild(msg(r)); return; }
        b.textContent = 'Hide';
        append(out, [
          h('div', { class: 'code' }, h('pre', { style: 'max-height:320px;overflow:auto;font-size:12px', text: r.text })),
          note('The server’s numbers right now, exactly as Prometheus gets them. Read ' + clock(Date.now()) + '.')]);
      });
    };
    return h('div', { class: 'stack', style: 'gap:8px' }, h('div', null, b), out);
  };
  api('GET', '/api/admin/metrics').then(function (m) {
    body.textContent = '';
    if (m.ok === false) { body.appendChild(msg(m)); return; }
    if (!m.on) {
      append(body, [
        status(false, m.error ? 'Metrics didn’t start' : 'Off'),
        m.error ? note(m.error, true) : null,
        note('Let your monitoring watch the server: runs and what they’re waiting on, approvals left waiting, each worker’s queue and spend against its budget, and failing tools. A Prometheus inside your network scrapes it, or an OpenTelemetry collector does. Nothing is sent out.'),
        note('To turn it on, add these to deploy/.env. The token is optional; use it unless only your team can reach the network.'),
        codeBlock('OVERCLI_METRICS=0.0.0.0:9464\nOVERCLI_METRICS_TOKEN=<a long random string>'),
        note('Then publish port 9464 in the compose file, reachable only from your monitoring, and restart the server: docker compose up -d --force-recreate.'),
        preview()]);
      return;
    }
    var fresh = m.lastScrapeAt && Date.now() - m.lastScrapeAt < 10 * 60000;
    var refused = m.lastRefusedAt && (!m.lastScrapeAt || m.lastRefusedAt > m.lastScrapeAt);
    var target = location.hostname + ':' + m.port;
    append(body, [
      status(!!fresh, 'On, at :' + m.port + '/metrics' + (m.lastScrapeAt ? ' · last scraped ' + ago(m.lastScrapeAt) : ' · not scraped yet')),
      refused ? note('Something tried ' + ago(m.lastRefusedAt) + ' without the right token and was turned away. Check the token in your scrape config.', true) : null,
      m.lastScrapeAt && !fresh ? note('Nothing has scraped it for a while. Is your Prometheus still pointed here?', true) : null,
      m.loopback ? note('It listens on loopback only, so nothing outside the server can reach it. Use 0.0.0.0:' + m.port + ' in OVERCLI_METRICS to let your monitoring in.', true) : null,
      note(m.token ? 'A bearer token is required (OVERCLI_METRICS_TOKEN).' : 'No token: anyone who can reach the port can read worker names and spend. Keep it on the private network, or set OVERCLI_METRICS_TOKEN.', !m.token),
      m.lastScrapeAt ? null : note('Point your Prometheus at it:'),
      codeBlock('scrape_configs:\n  - job_name: overgo\n    static_configs:\n      - targets: ["' + target + '"]' + (m.token ? '\n    authorization:\n      credentials: <OVERCLI_METRICS_TOKEN>' : '')),
      preview()]);
  });
  return sec;
}

/// What's using the server's disk, by what it holds, against what's free;
/// and anything kept for work that was never pushed, to open or let go.
/// Two cards from one measurement.
function storagePanel() {
  var body = h('div', null, h('p', { class: 'faint rd-pad', text: 'Measuring…' }));
  var total = h('span', { class: 'rd-total' });
  var sec = h('section', { class: 'sec rd-storage', 'aria-labelledby': 'storage' },
    h('div', { class: 'sec-head' }, h('h2', { id: 'storage', class: 'label', text: 'Storage' }), total), body);
  var keptBody = h('div'), keptCount = h('span', { class: 'rd-count' }), picked = h('span', { class: 'faint', style: 'font-size:12.5px' }), out = h('div', { 'aria-live': 'polite' });
  var delBtn = h('button', { class: 'btn small rd-danger', text: 'Delete selected…', disabled: true });
  var kept = h('section', { class: 'sec', 'aria-labelledby': 'kept', hidden: true },
    h('div', { class: 'sec-head' }, h('span', { class: 'row', style: 'gap:8px' }, h('h2', { id: 'kept', class: 'label', text: 'Kept for work that was never pushed' }), keptCount),
      h('span', { class: 'row', style: 'gap:10px' }, picked, delBtn)), keptBody, out);
  var parts = function (b) {
    if (b == null) return ['–', ''];
    return b >= 1e9 ? [(b / 1e9).toFixed(1), 'GB'] : b >= 1e6 ? [String(Math.round(b / 1e6)), 'MB'] : [String(Math.round(b / 1e3)), 'KB'];
  };
  var size = function (b) { var p = parts(b); return p[0] + (p[1] ? ' ' + p[1] : ''); };
  var sizeCell = function (b) { var p = parts(b); return h('td', { class: 'r rd-size' }, p[0], p[1] ? h('span', { class: 'rd-unit', text: ' ' + p[1] }) : null); };
  var clearBtn = function (ask, path) {
    return h('button', { class: 'btn small quiet', text: 'Clear…', onclick: function (e) {
      if (!window.confirm(ask)) return;
      var restore = busy(e.currentTarget, 'Clearing…');
      api('POST', path, {}).then(function (x) { restore(); if (x && x.ok === false) alert(x.error); draw(); });
    } });
  };
  var draw = function () {
    api('GET', '/api/admin/storage').then(function (r) {
      if (r.ok === false) { fill(body, h('div', { class: 'rd-pad' }, msg(r))); return; }
      var s = r.report, v = s.volume;
      var used = v ? v.totalBytes - v.freeBytes : null;
      total.textContent = v ? size(used) + ' of ' + size(v.totalBytes) + ' · ' + size(v.freeBytes) + ' free' : '';
      // By what it holds, the biggest first; the rest of what's used on
      // the volume is everything else (the system, logs, other data).
      var cats = [
        s.buildCache !== undefined ? { key: 'build', name: 'Build caches', what: 'What builds downloaded: Gradle, Maven, npm, pip, uv and Go, shared by every run so each build doesn’t fetch it all again. Clear it if a build keeps failing on a corrupt download.', bytes: s.buildCache,
          clear: clearBtn('Empty the build caches? The next build of each repo downloads its dependencies again, which can take a while.', '/api/admin/storage/clear-build-cache') } : null,
        { key: 'runs', name: 'Run checkouts', what: plural(s.checkouts.count, 'checkout', 'checkouts') + '. Removed by themselves once nothing in them can be lost.', bytes: s.checkouts.bytes },
        { key: 'repos', name: 'Connected repos', what: 'The server’s own copy of each repo, kept up to date hourly.', bytes: s.repos },
        { key: 'tools', name: 'Tools’ package cache', what: 'What npx-run tools downloaded. Clear it if a tool won’t start with “Cannot find module”.', bytes: s.toolCache,
          clear: clearBtn('Empty the tools’ package cache? They download again in the background, and a tool may take a minute to start meanwhile.', '/api/admin/storage/clear-cache') }
      ].filter(Boolean);
      var known = cats.reduce(function (n, c) { return n + (c.bytes || 0); }, 0);
      if (used != null && used > known) cats.push({ key: 'other', name: 'Everything else', what: 'The operating system, logs and other data on the volume.', bytes: used - known });
      var whole = v && v.totalBytes ? v.totalBytes : known;
      fill(body, [
        h('div', { class: 'rd-pad' }, h('div', { class: 'rd-bar', role: 'img', 'aria-label': 'Storage use by category' + (v ? ', ' + size(v.freeBytes) + ' free' : '') },
          cats.map(function (c) { return whole && c.bytes ? h('span', { class: 'rd-sw-' + c.key, title: c.name + ': ' + size(c.bytes), style: 'width:' + Math.max(0.4, (c.bytes / whole) * 100).toFixed(1) + '%' }) : null; }))),
        h('div', { class: 'tscroll' }, h('table', { class: 'data rd-table' },
          h('thead', null, h('tr', null, h('th', { text: 'Category' }), h('th', { text: 'What it holds' }), h('th', { class: 'r', text: 'Size' }), h('th', null, h('span', { class: 'sr', text: 'Actions' })))),
          h('tbody', null, cats.map(function (c) {
            return h('tr', null,
              h('td', null, h('span', { class: 'rd-cat' }, h('span', { class: 'rd-sw rd-sw-' + c.key }), c.name)),
              h('td', { class: 'wrap faint rd-what', text: c.what }),
              sizeCell(c.bytes),
              h('td', { class: 'r' }, c.clear || null));
          })))),
        h('p', { class: 'faint rd-pad', style: 'font-size:12px', text: 'Measured ' + ago(s.measuredAt) + '.' })]);
      drawKept(s.kept);
    });
  };
  // A ticked box per run, one delete for the lot: their changes were never
  // pushed, so each delete loses work for good. Sizes aren't measured per run.
  var sel = {};
  var drawKept = function (list) {
    kept.hidden = !list.length;
    keptCount.textContent = list.length ? String(list.length) : '';
    sel = {};
    var sync = function () {
      var n = Object.keys(sel).length;
      picked.textContent = n ? n + ' selected' : '';
      delBtn.disabled = !n;
      all.checked = n > 0 && n === list.length;
      all.indeterminate = n > 0 && n < list.length;
    };
    var boxes = [];
    var all = h('input', { type: 'checkbox', 'aria-label': 'Select all', onchange: function () {
      boxes.forEach(function (b) { b.box.checked = all.checked; if (all.checked) sel[b.id] = b.k; else delete sel[b.id]; });
      sync();
    } });
    var rows = list.map(function (k) {
      var box = h('input', { type: 'checkbox', 'aria-label': 'Select ' + k.title, onchange: function () { if (box.checked) sel[k.runId] = k; else delete sel[k.runId]; sync(); } });
      boxes.push({ box: box, id: k.runId, k: k });
      return h('tr', null,
        h('td', { class: 'rd-tick' }, box),
        h('td', { class: 'wrap' }, h('b', { style: 'font-weight:600', text: k.title })),
        h('td', null, k.worker ? h('span', { class: 'who-chip' }, avatar(k.workerId || k.worker, k.worker, 'xs'), h('span', { text: k.worker })) : h('span', { class: 'faint', text: '—' })),
        h('td', { class: 'faint', text: when(k.since) }),
        h('td', { class: 'r' }, k.workerId ? h('button', { class: 'btn small quiet', text: 'Open run', onclick: function () { openRun(k.runId); } }) : null));
    });
    fill(keptBody, list.length ? h('div', { class: 'tscroll' }, h('table', { class: 'data rd-table' },
      h('thead', null, h('tr', null, h('th', { class: 'rd-tick' }, all), h('th', { text: 'Run' }), h('th', { text: 'Worker' }), h('th', { text: 'Kept since' }), h('th', null, h('span', { class: 'sr', text: 'Actions' })))),
      h('tbody', null, rows))) : null);
    sync();
  };
  delBtn.onclick = function (e) {
    var list = Object.keys(sel).map(function (id) { return sel[id]; });
    if (!list.length) return;
    if (!window.confirm(list.length === 1 ? 'Delete the checkouts of “' + list[0].title + '”? Its changes were never pushed, so they’re lost for good.' : 'Delete the checkouts of ' + list.length + ' runs? Their changes were never pushed, so they’re lost for good.')) return;
    var restore = busy(e.currentTarget, 'Deleting…'), failed = [];
    out.textContent = '';
    // One at a time: each delete walks the disk.
    list.reduce(function (p, k) {
      return p.then(function () { return api('POST', '/api/admin/storage/discard', { runId: k.runId }).then(function (x) { if (x && x.ok === false) failed.push(k.title + ': ' + x.error); }, function (err) { failed.push(k.title + ': ' + String((err && err.message) || err)); }); });
    }, Promise.resolve()).then(function () {
      restore();
      if (failed.length) out.appendChild(h('p', { class: 'msg err rd-pad', text: failed.join(' · ') }));
      draw();
    });
  };
  draw();
  return [sec, kept];
}

