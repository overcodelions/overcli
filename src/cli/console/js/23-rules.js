// ---- rules -----------------------------------------------------------

/// Tick boxes for the people who have access, plus a box for anyone else
/// by Slack member ID. Reads back as a list of IDs.
// Who's picked, as chips, and a search to add anyone: the people the org
// knows, or anyone else in its Slack. Picks are Slack member IDs.
function peoplePicker(people, chosen, label) {
  var ids = (chosen || []).slice();
  var names = {};
  people.forEach(function (p) { if (p.slackUserId) names[p.slackUserId] = p.name; });
  var chips = h('div', { class: 'picked' });
  // Tell the section something changed. Its click listener can't see it:
  // the button clicked (a picker option, a chip's x) is gone from the page
  // by the time the click bubbles up, so Save would stay off.
  var touched = function () { chips.dispatchEvent(new Event('change', { bubbles: true })); };
  var draw = function () {
    fill(chips, ids.length ? ids.map(function (id) {
      return h('span', { class: 'chip small' }, avatar(id, names[id] || id, 's'), h('span', { text: names[id] || id }),
        h('button', { type: 'button', 'aria-label': 'Remove ' + (names[id] || id), onclick: function () { ids = ids.filter(function (x) { return x !== id; }); draw(); touched(); } }, icon('x', 12)));
    }) : [h('span', { class: 'faint', style: 'font-size:13px', text: 'Nobody yet.' })]);
  };
  // Names for IDs the people list doesn't have yet.
  directory().then(function (d) { d.people.forEach(function (p) { if (!names[p.slackUserId]) names[p.slackUserId] = p.name; }); draw(); });
  draw();
  var add = personPicker(label + ': add someone', function (x) {
    var id = x.slackUserId || (/^[UW][A-Z0-9]{6,}$/.test((x.name || '').trim()) ? x.name.trim() : null);
    if (!id || ids.indexOf(id) >= 0) return;
    if (x.slackUserId) names[id] = x.name;
    ids.push(id); draw(); touched();
  });
  return {
    node: h('div', { class: 'stack', style: 'gap:8px', role: 'group', 'aria-label': label }, chips, h('div', { style: 'max-width:420px' }, add)),
    value: function () { return ids.slice(); }
  };
}

// Tick from the tools installed here. One already chosen but no longer
// installed stays, ticked, so saving doesn't quietly drop it.
function toolPicker(installed, chosen, label) {
  var names = installed.slice();
  (chosen || []).forEach(function (n) { if (names.indexOf(n) < 0) names.push(n); });
  names.sort(function (a, b) { return a.localeCompare(b); });
  var boxes = names.map(function (n) {
    var b = h('input', { type: 'checkbox', checked: (chosen || []).indexOf(n) >= 0 });
    var gone = installed.indexOf(n) < 0;
    return { name: n, box: b, el: h('label', { class: 'toggle' }, b, h('span', { text: n + (gone ? ' (not installed)' : '') })) };
  });
  return {
    node: h('div', { role: 'group', 'aria-label': label }, boxes.length ? h('div', { class: 'picks' }, boxes.map(function (b) { return b.el; }))
      : h('p', { class: 'faint', style: 'font-size:13px', text: 'No tools installed yet. Add them under Setup → Tools.' })),
    value: function () { return boxes.filter(function (b) { return b.box.checked; }).map(function (b) { return b.name; }); }
  };
}

function ruleSection(title, sub, fields, collect) {
  var out = h('div', { 'aria-live': 'polite' });
  var save = h('button', { class: 'btn go', text: 'Save', disabled: true });
  var unsaved = h('span', { class: 'unsaved', hidden: true, text: 'Unsaved changes' });
  // Save waits for a change: typing, ticking, or adding or removing a row.
  var changed = function () { save.disabled = false; unsaved.hidden = false; out.textContent = ''; };
  save.onclick = function () {
    var patch = collect();
    if (!patch) return;
    var restore = busy(save, 'Saving…');
    api('POST', '/api/admin/rules', { patch: patch }).then(function (x) {
      restore(); out.textContent = ''; out.appendChild(msg(x, 'Saved. It applies now.'));
      if (x.ok !== false) { save.disabled = true; unsaved.hidden = true; }
    });
  };
  var sec = h('section', { class: 'panel pad stack' },
    h('h2', { class: 'section-title', text: title }), sub ? h('p', { class: 'hint', style: 'font-size:13px', text: sub }) : null,
    fields, h('div', { class: 'foot' }, save, unsaved, out));
  sec.addEventListener('input', changed);
  sec.addEventListener('change', changed);
  sec.addEventListener('click', function (e) { var b = e.target.closest && e.target.closest('button'); if (b && b !== save && sec.contains(b)) changed(); });
  sec._title = title; sec._sub = sub;
  return sec;
}

/// Everyone on the server, with their role and the teams they're in.
/// Inviting and changing roles stay on People.
function rosterPanel(people, teams) {
  var inTeams = {};
  Object.keys(teams || {}).forEach(function (t) { teams[t].forEach(function (id) { (inTeams[id] = inTeams[id] || []).push(t); }); });
  var rows = people.slice().sort(function (a, b) { return a.name.localeCompare(b.name); });
  return h('section', { class: 'panel pad stack', 'aria-labelledby': 'roster' },
    h('div', { class: 'spread', style: 'align-items:center' },
      h('h2', { id: 'roster', class: 'section-title', text: 'People · ' + rows.length }),
      h('button', { class: 'btn small', text: 'Invite or change roles on People', onclick: function () { go('people'); } })),
    rows.length ? h('div', { class: 'listed' }, rows.map(function (p) {
      var ts = p.slackUserId ? inTeams[p.slackUserId] || [] : [];
      return h('div', { class: 'row', style: 'gap:10px;align-items:center' },
        avatar(p.slackUserId || p.name, p.name, 's'),
        h('b', { style: 'font-weight:600;flex:1 1 160px;min-width:0', text: p.name }),
        h('span', { class: 'tag', text: p.role }),
        h('span', { class: 'faint', style: 'flex:2 1 200px;font-size:13px', text: ts.length ? ts.join(', ') : p.slackUserId ? 'No team' : 'Not linked to Slack, so not on a team' }));
    })) : h('p', { class: 'faint', text: 'Nobody yet. Invite people on People.' }));
}

function numOrNull(input) { var v = input.value.trim(); return v === '' ? null : Number(v); }
function list(text) { return text.split(',').map(function (x) { return x.trim(); }).filter(Boolean); }

/// The org’s rules. Given a section id, just that one (a Setup page):
/// its title and sub become the page's head.
function viewRules(only) {
  // The connected repos only for Data protection, which sets who sees each.
  var reposCall = only === 'redaction' ? api('GET', '/api/repos').catch(function () { return { ok: false }; }) : Promise.resolve({ ok: false });
  return Promise.all([api('GET', '/api/admin/rules'), api('GET', '/api/admin/people'), api('GET', '/api/tools').catch(function () { return { ok: false }; }), reposCall]).then(function (r) {
    var res = r[0], ppl = r[1];
    if (res.ok === false) return [msg(res)];
    var R = res.rules, people = ppl.ok === false ? [] : ppl.people;
    // The tools installed here, for picking a role's: names, not typing.
    var installed = r[2] && r[2].ok !== false && r[2].tools ? r[2].tools.map(function (t) { return t.name; }) : [];
    var repoNames = r[3] && r[3].ok !== false && r[3].repos ? r[3].repos.map(function (x) { return x.name; }) : [];

    // Who the org is.
    var name = h('input', { type: 'text', value: R.name, placeholder: 'Acme' });
    var url = h('input', { type: 'text', value: R.publicUrl, placeholder: 'https://overgo.acme.internal' });
    var tz = h('input', { type: 'text', value: R.timezone, placeholder: 'America/New_York' });
    var identity = ruleSection('The org', 'Its name, the address people use, and the time zone schedules run in.',
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Name', name), h('label', { class: 'field' }, 'Console address', url), h('label', { class: 'field' }, 'Time zone', tz)),
      function () { return { name: name.value.trim() || null, publicUrl: url.value.trim() || null, timezone: tz.value.trim() || null }; });

    // Hiring.
    var everyone = h('input', { type: 'checkbox', checked: R.hirers === '*' });
    var hirers = peoplePicker(people, R.hirers === '*' ? [] : R.hirers, 'Who may hire');
    var syncHirers = function () { hirers.node.style.display = everyone.checked ? 'none' : ''; };
    everyone.onchange = syncHirers; syncHirers();
    var approvers = peoplePicker(people, R.approvers, 'Who approves hires over an allowance');
    var visAdmin = h('input', { type: 'checkbox', checked: R.orgVisibilityNeedsAdmin });
    var tuneWatch = h('input', { type: 'checkbox', checked: R.tuningWatch !== false });
    // How workers open web pages: ask, safe (only addresses they were shown,
    // and the org's own sites), or anything.
    var webMode = h('select', { 'aria-label': 'Opening web pages' },
      [['safe', 'Safe fetches: pages from searches, the ask, or your own sites'], ['ask', 'Ask before a step that opens pages'], ['any', 'Any page, without asking']].map(function (o) {
        return h('option', { value: o[0], text: o[1], selected: (R.webFetch || 'safe') === o[0] });
      }));
    var ownSites = h('input', { type: 'text', value: (R.ownDomains || []).join(', '), placeholder: 'acme.atlassian.net, wiki.acme.com' });
    var cleared = toolPicker(installed, R.allowedMcpServers, 'Tools any hire may have without approval');
    var hiring = ruleSection('Hiring', 'Who may hire, what their workers may cost before a hire needs approval, and who approves.',
      h('div', { class: 'stack' },
        h('label', { class: 'toggle' }, everyone, h('span', { text: 'Anyone in your Slack workspace may hire, within their allowance' })),
        hirers.node,
        h('p', { class: 'faint', style: 'margin:0;font-size:13px' }, 'What each person’s workers may cost before a hire needs approval is on ', h('button', { type: 'button', class: 'linkish', text: 'Spending', onclick: function () { go('setup', { setupTab: 'spending' }); } }), '.'),
        h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Tools any hire may have without approval. Any other tool, a manager asks an admin for.' }), cleared.node),
        h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Approves hires over an allowance (none ticked: the admins)' }), approvers.node),
        h('label', { class: 'toggle' }, visAdmin, h('span', { text: 'Making a worker visible to everyone needs an admin' })),
        h('label', { class: 'toggle' }, tuneWatch, h('span', { text: 'Watch workers for trouble: review them, try a fix and tell their manager, at most once a week each. It uses their budget and never applies a change.' })),
        h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Opening web pages', webMode), h('label', { class: 'field' }, 'Your own sites (always open)', ownSites)),
        h('p', { class: 'faint', style: 'font-size:13px', text: 'Safe fetches keep research free while stopping a worker from writing what it knows into an address: it opens a page only when the address came from a search result, the request, or a page it read. The server’s own and private addresses are never opened. Workers set to act on their own fetch freely.' })),
      function () {
        return { hirers: everyone.checked ? '*' : hirers.value(), approvers: approvers.value(), orgVisibilityNeedsAdmin: visAdmin.checked, tuningWatch: tuneWatch.checked, webFetch: webMode.value, webNeedsApproval: null, ownDomains: list(ownSites.value), allowedMcpServers: cleared.value() };
      });

    // Spending, from the top down: the org's cap, what each person gets
    // unless People says otherwise, then each worker (budgetsByManager).
    var cap = h('input', { type: 'number', min: '1', step: '1', value: R.orgBudgetUSD == null ? '' : String(R.orgBudgetUSD), placeholder: 'No cap' });
    var alertAt = h('input', { type: 'number', min: '0', max: '100', step: '5', value: String(R.alertAtPercent) });
    // An amount with its $ and unit on one line, sized to the number.
    var amt = function (pre, input, unit) {
      return h('span', { class: 'amt' }, pre ? h('span', { class: 'unit', text: pre }) : null, input, unit ? h('span', { class: 'unit', text: unit }) : null);
    };
    var amtField = function (label, pre, input, unit) { return h('div', { class: 'amt-field' }, h('span', { class: 'label', text: label }), amt(pre, input, unit)); };
    var capStatus = h('div', { class: 'cap-status' });
    api('GET', '/api/spend?all=1').then(function (s) {
      if (!s || s.ok === false) return;
      var pct = s.budgetUSD ? Math.min(100, (s.spentUSD / s.budgetUSD) * 100) : 0;
      fill(capStatus, [
        h('div', { class: 'spread', style: 'font-size:13.5px' }, h('span', null, h('b', { style: 'font-weight:600', text: money(s.spentUSD) }), ' spent this month' + (s.budgetUSD ? ' of ' + money(s.budgetUSD) : ', with no cap')),
          s.budgetUSD ? h('span', { class: 'faint', text: pct.toFixed(0) + '%' }) : null),
        s.budgetUSD ? h('div', { class: 'meter' + (pct >= (R.alertAtPercent || 101) ? ' high' : '') }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })) : null]);
    }, function () {});
    var spendCap = ruleSection('1. The org’s monthly cap', 'What every worker together may cost in a month, and when people are warned they’re getting close to any limit or budget.',
      h('div', { class: 'stack', style: 'gap:18px' }, capStatus,
        h('div', { class: 'amt-row' }, amtField('Cap', '$', cap, 'a month · empty for none'), amtField('Warn people at', '', alertAt, '% of a limit or budget · 0 for never'))),
      function () { return { orgBudgetUSD: numOrNull(cap), alertAtPercent: Number(alertAt.value || 0) }; });
    // 0 is saved as none, and shown empty; never set means the $100 default.
    var otherLimit = h('input', { type: 'number', min: '0', step: '1', value: R.otherPeopleLimitUSD === 0 ? '' : String(R.otherPeopleLimitUSD == null ? 100 : R.otherPeopleLimitUSD), placeholder: 'No limit', 'aria-label': 'Default limit on each worker that isn’t theirs' });
    var spendAllowance = h('input', { type: 'number', min: '0', step: '1', value: String(R.budgetAllowanceUSD), 'aria-label': 'Default allowance' });
    var ownLimits = people.filter(function (p) { return p.ownOtherLimit; }).length;
    var stoppedNow = people.filter(function (p) { return (p.usedOnOthers || []).some(function (u) { return u.stopped; }); }).length;
    var toPeople = h('button', { type: 'button', class: 'linkish inl-link', text: 'See them on People', onclick: function () { go('people'); } });
    var defCard = function (title, input, unit, example, foot) {
      return h('div', { class: 'def-card' }, h('span', { class: 'label', text: title }),
        amt('$', input, unit),
        h('p', { class: 'faint', style: 'margin:0;font-size:13px;line-height:1.5', text: example }), foot);
    };
    var spendPeople = ruleSection('2. What each person gets by default', 'Change either one for a single person on People. Admins have no allowance.',
      h('div', { class: 'def-cards' },
        defCard('For their own workers', spendAllowance, 'a month, all their workers together', 'Someone can hire workers whose budgets add up to this much. A hire or raise past it waits for an approver.', null),
        defCard('On workers that aren’t theirs', otherLimit, 'a month, on each worker',
          'Asking a worker someone else manages spends that worker’s budget. Past this in a month, the worker turns that person down until the 1st. Empty: no limit.',
          ownLimits || stoppedNow ? h('span', { style: 'font-size:13px' }, [ownLimits ? plural(ownLimits, 'person has', 'people have') + ' their own' : '', stoppedNow ? plural(stoppedNow, 'person', 'people') + ' stopped now' : ''].filter(Boolean).join(' · ') + ' · ', toPeople) : null)),
      function () { return { otherPeopleLimitUSD: Number(otherLimit.value || 0), budgetAllowanceUSD: Number(spendAllowance.value || 0) }; });

    // Records.
    var keep = h('input', { type: 'number', min: '7', step: '1', value: R.retentionDays == null ? '' : String(R.retentionDays), placeholder: 'Forever' });
    var records = ruleSection('Records', 'How long the decision log, finished runs and each run’s step-by-step activity are kept. Older ones are deleted each night. Left blank, records stay forever and run activity a week.',
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Keep for (days, 7 or more)', keep)),
      function () { return { retentionDays: numOrNull(keep) }; });

    // Work at once: answers and code runs every worker together may have going.
    var W = R.workAtOnce;
    var atOnceField = function (label, rule, limit, envName) {
      var input = h('input', { type: 'number', min: '1', max: '256', step: '1', value: rule == null ? '' : String(rule), placeholder: limit ? String(limit.machine) + ' (what this machine can take)' : '' });
      var set = limit && limit.env !== undefined;
      if (set) input.disabled = true;
      return { input: input, node: h('div', { class: 'stack', style: 'gap:6px' }, h('label', { class: 'field' }, label, input),
        set ? h('p', { class: 'faint', style: 'margin:0;font-size:13px', text: (limit.env === null ? 'No limit' : String(limit.env)) + ', set by ' + envName + ' on the server, which wins over this.' }) : null) };
    };
    var answersAt = atOnceField('Answers at once', R.answersAtOnce, W && W.answers, 'OVERCLI_ANSWERS_AT_ONCE');
    var codeAt = atOnceField('Code runs at once', R.codeRunsAtOnce, W && W.code, 'OVERCLI_CODE_RUNS_AT_ONCE');
    var lightAt = atOnceField('Light runs at once', R.lightRunsAtOnce, W && W.light, 'OVERCLI_LIGHT_RUNS_AT_ONCE');
    var capacity = ruleSection('Work at once', 'How many questions and runs every worker together may have going at once. Work over a limit waits its turn. Each worker’s own limits still apply under these.',
      h('div', { class: 'stack', style: 'gap:14px' },
        h('div', { class: 'grid2' }, answersAt.node, codeAt.node, lightAt.node),
        h('p', { class: 'faint', style: 'font-size:13px', text: W
          ? 'Answers mostly wait on the model, so memory limits them: two per GB after the first 2 GB. Code runs build and test in a checkout of their own, so CPUs limit them: one per CPU. Light runs have no checkout (reviews, research, ticket updates): one per two CPUs. Raise them if the box stays comfortable; left blank, the machine decides. Watch overcli_answers_waiting in the metrics to see work waiting.'
          : 'These apply on an org server only.' })),
      function () { return { answersAtOnce: numOrNull(answersAt.input), codeRunsAtOnce: numOrNull(codeAt.input), lightRunsAtOnce: numOrNull(lightAt.input) }; });

    // Teams.
    var teamRows = h('div', { class: 'listed' });
    var addTeam = function (tname, members) {
      var n = h('input', { type: 'text', value: tname || '', placeholder: 'Product', 'aria-label': 'Team name' });
      var pick = peoplePicker(people, members || [], 'Team members');
      var row = h('div', { class: 'panel stack' }, h('div', { class: 'spread' }, h('label', { class: 'field', style: 'flex:1' }, 'Team', n),
        h('button', { class: 'btn quiet small', text: 'Remove', onclick: function () { row.remove(); teamRows.dispatchEvent(new Event('change', { bubbles: true })); } })), pick.node);
      row._read = function () { return { name: n.value.trim(), members: pick.value() }; };
      teamRows.appendChild(row);
    };
    Object.keys(R.teams).forEach(function (k) { addTeam(k, R.teams[k]); });
    var teams = ruleSection('Teams', 'Groups of people. A worker set to "my team may ask it" is open to everyone who shares a team with its manager.',
      h('div', { class: 'stack' }, teamRows, h('div', null, h('button', { class: 'btn small', text: 'Add a team', onclick: function () { addTeam('', []); } }))),
      function () {
        var out = {};
        [].slice.call(teamRows.children).forEach(function (row) { var t = row._read(); if (t.name) out[t.name] = t.members; });
        return { teams: out };
      });

    // Roles: a list to scan, one opened in place to edit, each saved on its
    // own. Starter roles go into the catalog in one click.
    var roles = (function () {
      var catalog = (R.roles || []).map(function (r) { return { name: r.name, job: r.job, tools: (r.tools || []).slice(), budgetUSDPerMonth: r.budgetUSDPerMonth }; });
      var counts = {}, starters = [], openAt = null;
      var body = h('div', { class: 'rc2' });
      var said = h('div', { 'aria-live': 'polite' });
      var title = 'Role catalog', sub = 'Approved jobs on the Hire page. Hiring one skips the interview, and its tools need no approver.';
      var saveAll = function (next, button) {
        var restore = busy(button, 'Saving…');
        api('POST', '/api/admin/rules', { patch: { roles: next } }).then(function (x) {
          restore(); said.textContent = '';
          if (x.ok === false) { said.appendChild(msg(x)); return; }
          catalog = next; openAt = null; draw();
          said.appendChild(msg(x, 'Saved. It applies now.'));
        });
      };
      var chips = function (tools) {
        if (!tools.length) return h('span', { class: 'faint', style: 'font-size:12.5px', text: 'None' });
        return h('span', { class: 'rc2-chips' }, tools.slice(0, 3).map(function (t) { return h('span', { class: 'rc2-chip', text: t }); }), tools.length > 3 ? h('span', { class: 'faint', style: 'font-size:12px', text: '+' + (tools.length - 3) }) : null);
      };
      var workersOf = function (name) { return counts[name.toLowerCase()] || 0; };
      var row = function (r, i) {
        var n = workersOf(r.name);
        return h('div', { class: 'rc2-row' },
          h('span', { class: 'rc2-who' }, h('b', { text: r.name }), h('span', { class: 'rc2-ex', text: r.job.split('\n')[0] })),
          chips(r.tools),
          h('span', { class: 'rc2-num', text: money(r.budgetUSDPerMonth) + ' /mo' }),
          h('span', { class: 'rc2-num muted', text: n ? plural(n, 'worker', 'workers') : 'None yet' }),
          h('button', { class: 'btn small quiet', type: 'button', 'aria-label': 'Edit ' + r.name, onclick: function () { openAt = i; draw(); } }, 'Edit', icon('chevron', 14)));
      };
      var editor = function (r, i) {
        var isNew = i === 'new';
        var dirty = false;
        var n = h('input', { type: 'text', class: 'rc2-name', value: r.name, placeholder: 'Product analyst' });
        var b = h('input', { type: 'number', min: '1', step: '1', value: String(r.budgetUSDPerMonth) });
        var job = h('textarea', { rows: '8', placeholder: 'Reads the product board and usage data, and writes a weekly summary for the product team.' });
        job.value = r.job;
        var names = installed.concat(r.tools.filter(function (x) { return installed.indexOf(x) < 0; }));
        var count = h('span', { class: 'faint', style: 'font-weight:400' });
        var unsaved = h('span', { class: 'rc2-unsaved', text: 'Unsaved changes' });
        var save = h('button', { class: 'btn go', type: 'button', text: isNew ? 'Add the role' : 'Save' });
        var boxes = names.map(function (name) {
          var box = h('input', { type: 'checkbox' });
          box.checked = r.tools.indexOf(name) >= 0;
          var gone = installed.indexOf(name) < 0;
          return { name: name, box: box, el: h('label', { class: 'rc2-tool' }, box, h('span', { class: 'mono', text: name }), gone ? h('span', { class: 'rc2-gone', text: 'not installed' }) : null) };
        });
        var sync = function () {
          count.textContent = boxes.filter(function (x) { return x.box.checked; }).length + ' cleared';
          save.disabled = !isNew && !dirty;
          unsaved.style.display = dirty ? '' : 'none';
        };
        var touch = function () { dirty = true; sync(); };
        n.oninput = touch; b.oninput = touch; job.oninput = touch;
        boxes.forEach(function (x) { x.box.onchange = touch; });
        var read = function () { return { name: n.value.trim(), job: job.value.trim(), tools: boxes.filter(function (x) { return x.box.checked; }).map(function (x) { return x.name; }), budgetUSDPerMonth: Number(b.value || 0) }; };
        save.onclick = function () {
          var next = read();
          said.textContent = '';
          if (!next.name) { said.appendChild(msg({ ok: false, error: 'Give the role a name.' })); n.focus(); return; }
          var list = catalog.slice();
          if (isNew) list.push(next); else list[i] = next;
          saveAll(list, save);
        };
        var cancel = h('button', { class: 'btn quiet', type: 'button', text: 'Cancel', onclick: function () { openAt = null; said.textContent = ''; draw(); } });
        var remove = isNew ? null : h('button', { class: 'btn quiet rc2-danger', type: 'button', text: 'Remove role', onclick: function (e) {
          if (!window.confirm('Remove ' + r.name + ' from the catalog? Workers with this role keep their job but lose its tools.')) return;
          saveAll(catalog.filter(function (_, k) { return k !== i; }), e.target);
        } });
        var nWorkers = isNew ? 0 : workersOf(r.name);
        var note = isNew ? 'New. Add it to put it on the Hire page.' : nWorkers ? 'Tool changes apply to the ' + plural(nWorkers, 'worker', 'workers') + ' with this role. Each keeps its own job.' : 'No worker has this role yet.';
        sync();
        var form = h('form', { class: 'rc2-edit', 'aria-label': isNew ? 'New role' : 'Edit ' + r.name },
          h('div', { class: 'rc2-line' },
            h('label', { class: 'field' }, 'Role', n),
            h('label', { class: 'field rc2-budget' }, 'Budget per hire', h('span', { class: 'rc2-money' }, h('span', { class: 'pre', 'aria-hidden': 'true', text: '$' }), b, h('span', { class: 'post', 'aria-hidden': 'true', text: 'a month' })))),
          h('label', { class: 'field' }, 'The job', job, h('span', { class: 'faint', style: 'font-weight:400;font-size:12.5px', text: 'As you’d brief a new colleague. Every hire from this role starts from it.' })),
          h('fieldset', { class: 'rc2-tools' }, h('legend', null, h('span', { text: 'Tools' }), count),
            boxes.length ? h('div', { class: 'rc2-toolgrid' }, boxes.map(function (x) { return x.el; })) : h('p', { class: 'faint', style: 'margin:0', text: 'No tools are installed yet: add them under Setup → Tools.' }),
            h('span', { class: 'faint', style: 'font-size:12px', text: 'How much of each it may use follows the tool’s default on Setup → Tools.' })),
          h('div', { class: 'rc2-foot' },
            h('span', { class: 'row', style: 'gap:14px' }, remove, h('span', { class: 'faint', style: 'font-size:12.5px', text: note })),
            h('span', { class: 'row', style: 'gap:8px' }, unsaved, cancel, save)));
        form.onsubmit = function (e) { e.preventDefault(); };
        setTimeout(function () { if (isNew) n.focus(); }, 0);
        return form;
      };
      var addStarter = function (st, button) {
        var restore = busy(button, 'Adding…');
        api('POST', '/api/roles/starters/add', { name: st.name }).then(function (x) {
          restore(); said.textContent = '';
          if (x.ok === false) { said.appendChild(msg(x)); return; }
          catalog = catalog.concat([{ name: st.name, job: st.job, tools: st.tools.slice(), budgetUSDPerMonth: st.budgetUSDPerMonth }]);
          draw();
          said.appendChild(msg(x, st.name + ' is in the catalog. Edit it to change its job, tools or budget.'));
        });
      };
      var starterStrip = function (left) {
        return h('div', { class: 'rc2-starters' },
          h('div', { class: 'row', style: 'gap:10px;align-items:baseline' }, h('span', { class: 'rc2-label', text: 'Starter roles' }), h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Ready-made jobs. Adding one saves it to the catalog now; change it after.' })),
          h('div', { class: 'rc2-startgrid' }, left.map(function (st) {
            var add = h('button', { class: 'btn small', type: 'button', text: 'Add' });
            add.onclick = function () { addStarter(st, add); };
            return h('div', { class: 'rc2-start' }, h('span', { class: 'rc2-who' }, h('b', { text: st.name }), h('span', { class: 'rc2-ex', style: 'white-space:normal', text: st.pitch })), add);
          })));
      };
      var emptyView = function () {
        return h('div', { class: 'rc2-empty' },
          h('div', null, h('h3', { text: 'No roles yet' }), h('p', { class: 'muted', text: 'Start from a ready-made one, or write your own. A role is a job, the tools it’s cleared for and a budget; people who may hire pick it from the Hire page.' })),
          h('div', { class: 'rc2-emptygrid' }, starters.map(function (st) {
            var add = h('button', { class: 'btn go', type: 'button', text: 'Add ' + st.name });
            add.onclick = function () { addStarter(st, add); };
            return h('article', { class: 'rc2-card' },
              h('div', { class: 'spread' }, h('h4', { text: st.name }), h('span', { class: 'faint', text: money(st.budgetUSDPerMonth) + ' /mo' })),
              h('p', { text: st.pitch }),
              st.tools.length ? h('span', { class: 'rc2-chips' }, st.tools.map(function (t) { return h('span', { class: 'rc2-chip', text: t }); })) : h('span', { class: 'faint', style: 'font-size:12.5px', text: 'No extra tools: it works in your repos' }),
              st.needs ? h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Needs: ' + st.needs }) : null,
              add);
          })),
          h('div', { class: 'row', style: 'gap:14px;padding-top:16px;border-top:1px solid var(--line)' },
            h('button', { class: 'btn', type: 'button', onclick: function () { openAt = 'new'; draw(); } }, icon('plus', 14), 'Write your own role'),
            h('span', { class: 'faint', style: 'font-size:13px', text: 'Adding a starter saves it straight away. You can change its job, tools and budget after.' })));
      };
      var draw = function () {
        body.textContent = '';
        if (!catalog.length && openAt !== 'new') { append(body, [emptyView(), said]); return; }
        var table = h('div', { class: 'rc2-table' },
          h('div', { class: 'rc2-row rc2-headrow', 'aria-hidden': 'true' }, h('span', { text: 'Role' }), h('span', { text: 'Tools' }), h('span', { text: 'Budget' }), h('span', { text: 'Workers' }), h('span')));
        if (openAt === 'new') table.appendChild(editor({ name: '', job: '', tools: [], budgetUSDPerMonth: 30 }, 'new'));
        catalog.forEach(function (r, i) { table.appendChild(openAt === i ? editor(r, i) : row(r, i)); });
        var left = starters.filter(function (st) { return !catalog.some(function (c) { return c.name.toLowerCase() === st.name.toLowerCase(); }); });
        if (left.length) table.appendChild(starterStrip(left));
        append(body, [
          h('div', { class: 'rc2-top' }, h('button', { class: 'btn small', type: 'button', onclick: function () { openAt = 'new'; draw(); } }, icon('plus', 14), 'Add a role')),
          table, said]);
      };
      Promise.all([api('GET', '/api/roles').catch(function () { return []; }), api('GET', '/api/roles/starters').catch(function () { return { ok: false }; })]).then(function (got) {
        (Array.isArray(got[0]) ? got[0] : []).forEach(function (r) { counts[r.name.toLowerCase()] = r.hiredCount || 0; });
        starters = got[1] && got[1].ok !== false ? got[1].roles : [];
        draw();
      });
      draw();
      var sec = h('section', { class: 'panel pad stack' }, h('h2', { class: 'section-title', text: title }), h('p', { class: 'hint', style: 'font-size:13px', text: sub }), body);
      sec._title = title; sec._sub = sub;
      return sec;
    })();

    // Data protection: credentials scrubbed out of what workers say, and
    // the tools whose output may hold customer data, which make a worker
    // ephemeral (nothing kept past its conversation).
    var redact = h('input', { type: 'checkbox', checked: R.redactSecrets !== false });
    var sensitive = toolPicker(installed, R.sensitiveTools, 'Tools that may return customer data');
    var sharedAll = R.sharedMcpServers || [];
    var sharedWarn = h('p', { class: 'faint', style: 'font-size:13px;color:var(--need);margin:0', hidden: true });
    var syncShared = function () {
      var hit = sensitive.value().filter(function (n) { return sharedAll.indexOf(n) >= 0; });
      sharedWarn.hidden = !hit.length;
      sharedWarn.textContent = hit.length ? hit.join(', ') + (hit.length > 1 ? ' are' : ' is') + ' shared with every worker, so every worker becomes ephemeral.' : '';
    };
    sensitive.node.addEventListener('change', syncShared); syncShared();
    var dpHead = function (text) { return h('h3', { style: 'margin:0;font-size:15px;font-weight:650', text: text }); };
    var dpNote = function (text, cls) { return h('p', { class: cls || 'faint', style: 'font-size:13px;margin:0', text: text }); };
    // Who may see each repo's code. "Only its workers' managers" is the
    // admins role alone: managers and admins always may.
    var repoAud = R.repoAudiences || {};
    var managersOnly = function (a) { return !!a && !(a.people || []).length && !(a.groups || []).length && (a.roles || []).length === 1 && a.roles[0] === 'admin'; };
    var repoPicks = repoNames.slice().sort(function (a, b) { return a.localeCompare(b); }).map(function (name) {
      var a = repoAud[name];
      var pick = audiencePicker({
        label: 'Who may see ' + name,
        kind: !a ? 'everyone' : managersOnly(a) ? 'manager' : 'picked',
        audience: a && !managersOnly(a) ? a : null,
        ownLabel: 'Only its workers’ managers',
        ownShort: 'its workers’ managers',
        ownNote: 'Its workers’ managers, admins, and ',
        ownHint: 'Only the managers of workers that read it, and admins.',
        everyoneLabel: 'Anyone who may ask its workers',
      });
      return { name: name, pick: pick, node: h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'acc-label', text: name }), pick.node) };
    });
    var groundRules = h('textarea', { rows: '5', maxlength: '4000', placeholder: 'Never paste whole files or credentials into Slack: summarise and link to the console.\nNothing about one customer in another customer’s channel.', 'aria-label': 'Ground rules' });
    groundRules.value = R.groundRules || '';
    var codeLines = h('input', { type: 'number', min: '0', step: '1', value: R.slackCodeLines ? String(R.slackCodeLines) : '', placeholder: 'No limit' });
    var external = h('input', { type: 'checkbox', checked: R.externalSlackChannels === true });
    var gr = R.bedrockGuardrail || {};
    var grId = h('input', { type: 'text', value: gr.id || '', placeholder: 'abc123def456', spellcheck: false });
    var grVersion = h('input', { type: 'text', value: gr.version || '', placeholder: '1 or DRAFT', spellcheck: false });
    var grError = h('p', { class: 'faint', style: 'font-size:13px;color:var(--need);margin:0', hidden: true });
    var onBedrock = R.modelProvider === 'bedrock' || !!R.bedrockGuardrail;
    var redaction = ruleSection('Data protection', 'What workers may repeat to people, and what they may keep once a conversation is over.',
      h('div', { class: 'stack', style: 'gap:22px' },
        h('div', { class: 'stack', style: 'gap:8px' },
          dpHead('Secrets in answers'),
          h('label', { class: 'toggle' }, redact, h('span', { text: 'Redact credentials from Slack messages, answers, attached files and notifications' })),
          h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'Passwords, AWS keys, tokens and every secret stored on Setup → Secrets become [REDACTED]. Known formats (AWS access keys, GitHub, Slack and Stripe tokens, private keys, bearer tokens, password= lines) and the exact values this server holds are caught. Anything encoded or split across lines can still get through, so keep secrets out of the work itself too. Run logs on this server are not changed.' })),
        h('div', { class: 'stack', style: 'gap:8px;padding-top:18px;border-top:1px solid var(--line)' },
          dpHead('Tools that may return customer data'),
          h('p', { class: 'hint', style: 'font-size:13px;margin:0', text: 'A log reader, a support inbox, a CRM. A worker that has one of these, on its own, through its role or shared with everyone, is ephemeral: it keeps no content past its conversation, though the record of what it did stays.' }),
          sensitive.node,
          sharedWarn,
          h('p', { class: 'faint', style: 'font-size:13px;margin:0', text: 'Once its conversation has been quiet for 2 hours, or 24 hours after it began, its transcripts, runs, work log, journal, files and answered asks are deleted. Before each run goes, the decision log gets a record of what it did: when, how it ended, its cost, and each tool it called with a count, never what a tool was given or returned. Those records are kept like the rest of the log (Setup → Records). Emails, card numbers and phone numbers are taken out of what it posts, even with redaction above off, and it never files what it makes into a project.' })),
        h('div', { class: 'stack', style: 'gap:12px;padding-top:18px;border-top:1px solid var(--line)' },
          dpHead('Who may see each repo'),
          dpNote('A worker answers with its own access, not the asker’s. Anyone who may ask a worker can get the code it reads, unless the repo says who may see it here. Others who ask are refused, and the refusal goes in the decision log. They still see that a run or a shift happened, its title (which the worker may have proposed), when, how it ended and what it cost, but none of the text the worker wrote on its own pages: not its diffs, step output, activity, results, errors, report, threads, notes, questions or files, and not the body of its Library items. Teams work differently: whoever may give a team tasks (an admin, whoever manages one of its members, and whoever the team’s own setting names) reads what it wrote, so a team with a code-reading member can answer people who may not see the code itself. Someone who can only see a member sees the team’s tasks without that text. Someone named as an approver on a worker still reads the proposals they decide. A Slack listen trigger asks for whoever wrote the message it heard, so someone outside the audience is refused there too.', 'hint'),
          repoPicks.length ? h('div', { class: 'stack', style: 'gap:16px' }, repoPicks.map(function (x) { return x.node; }))
            : dpNote('No repos connected yet. Connect them under Repos.')),
        h('div', { class: 'stack', style: 'gap:8px;padding-top:18px;border-top:1px solid var(--line)' },
          dpHead('Ground rules'),
          dpNote('Every worker reads these above its job, and they hold over any ask and anything it reads. They are instructions to the model, not a hard limit. They stop the casual ask; who may see each repo is what holds.', 'hint'),
          h('label', { class: 'field' }, 'What no worker here does, whoever asks (up to 4,000 characters)', groundRules)),
        h('div', { class: 'stack', style: 'gap:8px;padding-top:18px;border-top:1px solid var(--line)' },
          dpHead('Code and channels in Slack'),
          h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Most lines of code in one Slack message (blank for no limit; 40 is a good start)', codeLines)),
          dpNote('Past it, the message’s code blocks are emptied and the reader is pointed at the console. Source files posted to Slack are held to it too. Diffs aren’t: they go only to people who may see the run.'),
          h('label', { class: 'toggle' }, external, h('span', { text: 'Let overgo post in channels shared with other organisations (Slack Connect)' })),
          dpNote('Off, such posts are refused. Telling those channels apart needs the Slack app to have channels:read, groups:read, im:read and mpim:read.')),
        onBedrock ? h('div', { class: 'stack', style: 'gap:8px;padding-top:18px;border-top:1px solid var(--line)' },
          dpHead('Bedrock guardrail'),
          dpNote('A guardrail made in Bedrock, put on workers’ Claude calls that go through the server: PII masking, prompt-attack checks, denied topics. It can’t tell who is asking, so it doesn’t replace who may see each repo. Codex and Gemini calls don’t carry it, and neither does Claude when the server has a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK) or runs with OVERCLI_WORKER_CLOUD=host: those calls go straight to Bedrock. Nor when Claude here doesn’t call Bedrock at all. When a guardrail set here applies to nothing, this page says so below, and so does the server log at startup. The server’s role needs leave to apply it (BedrockGuardrailId on the stack).', 'hint'),
          h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Guardrail id or ARN', grId), h('label', { class: 'field' }, 'Version', grVersion)),
          R.bedrockGuardrailSkipped ? h('p', { class: 'faint', style: 'font-size:13px;color:var(--need);margin:0', text: R.bedrockGuardrailSkipped }) : null,
          grError) : null),
      function () {
        var s = sensitive.value();
        var id = grId.value.trim(), version = grVersion.value.trim();
        grError.hidden = true;
        if (!!id !== !!version) { grError.textContent = 'Give the guardrail both an id and a version, or neither.'; grError.hidden = false; return null; }
        // Repos no longer connected keep their rule: reconnecting one
        // shouldn't open it up.
        var aud = {};
        Object.keys(repoAud).forEach(function (k) { aud[k] = repoAud[k]; });
        repoPicks.forEach(function (x) {
          var v = x.pick.value();
          var picked = v.audience && (v.audience.people.length || v.audience.groups.length || v.audience.roles.length);
          if (v.kind === 'everyone') delete aud[x.name];
          else if (v.kind === 'manager' || !picked) aud[x.name] = { roles: ['admin'] };
          else aud[x.name] = v.audience;
        });
        var lines = codeLines.value.trim();
        return {
          redactSecrets: redact.checked,
          sensitiveTools: s.length ? s : null,
          repoAudiences: Object.keys(aud).length ? aud : null,
          groundRules: groundRules.value.trim() || null,
          slackCodeLines: lines === '' ? null : Number(lines),
          externalSlackChannels: external.checked,
          bedrockGuardrail: id ? { id: id, version: version } : null,
        };
      });

    // Model ids as the server's provider (Bedrock, Vertex) names them: a
    // row per model overcli offers, its default shown until one is typed.
    var pm = R.providerModels || {}, prov = R.modelProvider || 'anthropic';
    var catalog = R.claudeModels || [];
    var pattern = h('input', { type: 'text', value: pm['*'] || '', placeholder: prov === 'bedrock' ? 'anthropic.{id}' : '{id}', 'aria-label': 'Every other model' });
    var fallback = function (id) {
      var p = pattern.value.trim();
      if (p) return p.indexOf('{id}') >= 0 ? p.replace('{id}', id) : p + id;
      return prov === 'bedrock' ? 'anthropic.' + id : id;
    };
    // Test: one tiny prompt per id on the server's provider, so a wrong id
    // shows up here rather than in a worker's failed run. Nothing to test
    // on the Anthropic API, where these ids don't apply.
    var testable = prov !== 'anthropic';
    var showTest = function (slot, r) {
      slot.textContent = '';
      if (!r) return;
      slot.className = 'model-test' + (r.pending ? '' : r.ok ? ' ok' : ' bad');
      append(slot, [h('span', { text: r.pending ? 'Testing ' + r.model + '…' : (r.ok ? '✓ ' : '✗ ') + r.message + (r.ok && r.ms ? ' (' + (r.ms / 1000).toFixed(1) + 's)' : '') }),
        r.detail ? h('span', { class: 'faint', text: r.detail }) : null]);
    };
    // [{ model, slot }]: every slot gets its id's result, or the refusal.
    var runTests = function (items) {
      if (!items.length) return;
      items.forEach(function (t) { showTest(t.slot, { pending: true, model: t.model }); });
      api('POST', '/api/admin/models/test', { models: items.map(function (t) { return t.model; }) }).then(function (x) {
        var by = {};
        (x.results || []).forEach(function (r) { by[r.model] = r; });
        items.forEach(function (t) { showTest(t.slot, x.ok === false ? { ok: false, message: x.error } : by[t.model] || { ok: false, message: 'No result came back.' }); });
      }).catch(function (e) {
        items.forEach(function (t) { showTest(t.slot, { ok: false, message: e.message }); });
      });
    };
    var modelRows = catalog.map(function (id) {
      var input = h('input', { type: 'text', value: pm[id] || '', 'aria-label': id });
      var slot = h('div', { class: 'model-test', role: 'status' });
      var m = { id: id, input: input, slot: slot };
      input.addEventListener('input', function () { showTest(slot, null); });
      m.row = h('div', { class: 'model-row' }, h('code', { text: id }), input,
        testable ? h('button', { type: 'button', class: 'btn quiet small', text: 'Test', 'aria-label': 'Test ' + id, onclick: function () { runTests([{ model: idOf(m), slot: slot }]); } }) : null,
        slot);
      return m;
    });
    var idOf = function (m) { return m.input.value.trim() || fallback(m.id); };
    // Models overcli doesn't list (a new one, an ARN for one of your own
    // profiles): one per line, typed as overcli will be asked for it.
    var others = h('textarea', { rows: '3', placeholder: 'claude-opus-5-6 = us.anthropic.claude-opus-5-6', 'aria-label': 'Other models' });
    others.value = Object.keys(pm).filter(function (k) { return k !== '*' && catalog.indexOf(k) < 0; }).map(function (k) { return k + ' = ' + pm[k]; }).join('\n');
    var othersTest = h('div', { class: 'stack', style: 'gap:6px' });
    // Each "overcli id = provider id" line's provider id, with a slot of its own.
    var testAll = h('button', { type: 'button', class: 'btn small', text: 'Test all', onclick: function () {
      othersTest.textContent = '';
      var extra = others.value.split('\n').map(function (line) { var i = line.indexOf('='); return i > 0 ? line.slice(i + 1).trim() : ''; }).filter(Boolean).map(function (model) {
        var slot = h('div', { class: 'model-test', role: 'status' });
        othersTest.appendChild(slot);
        return { model: model, slot: slot };
      });
      runTests(modelRows.map(function (m) { return { model: idOf(m), slot: m.slot }; }).concat(extra));
    } });
    var clearTests = function () { modelRows.forEach(function (m) { showTest(m.slot, null); }); othersTest.textContent = ''; };
    pattern.addEventListener('input', clearTests);
    others.addEventListener('input', function () { othersTest.textContent = ''; });
    var reset = h('button', { class: 'btn quiet small', text: 'Reset to defaults', onclick: function () {
      pattern.value = ''; others.value = '';
      modelRows.forEach(function (m) { m.input.value = ''; });
      placeholders(); clearTests();
    } });
    var placeholders = function () { modelRows.forEach(function (m) { m.input.setAttribute('placeholder', fallback(m.id)); }); };
    pattern.addEventListener('input', placeholders); placeholders();
    var where = prov === 'bedrock' ? 'This server sends models to Amazon Bedrock (CLAUDE_CODE_USE_BEDROCK).' : prov === 'vertex' ? 'This server sends models to Google Vertex AI (CLAUDE_CODE_USE_VERTEX).' : 'This server uses the Anthropic API, which takes these ids as they are: nothing here applies until it runs on Bedrock or Vertex.';
    var models = ruleSection('Model ids', 'The id each model goes by on Bedrock or Vertex. Leave a row empty to use the grey default.',
      h('div', { class: 'stack' },
        h('p', { class: prov === 'anthropic' ? 'faint' : '', style: 'font-size:13px', text: where }),
        h('label', { class: 'field' }, 'Every model not set below ({id} stands for its id, e.g. us.anthropic.{id})', pattern),
        h('div', { class: 'model-rows' }, modelRows.map(function (m) { return m.row; })),
        h('label', { class: 'field' }, 'Other models, one per line: overcli id = provider id', others),
        othersTest,
        h('div', { class: 'row', style: 'gap:8px' }, testable ? testAll : null, reset),
        testable ? h('p', { class: 'faint', style: 'font-size:13px', text: 'Test sends each id a one-line prompt from this server, the way workers reach the model, and says what went wrong. It tests what is typed, saved or not, and costs well under a cent an id.' }) : null,
        h('p', { class: 'faint', style: 'font-size:13px', text: 'Use your Bedrock inference profile ids (us., eu., apac. or global.) when the account calls models through one, as they appear in the Bedrock console. The server’s own ANTHROPIC_DEFAULT_*_MODEL settings still apply to the opus, sonnet and haiku aliases.' })),
      function () {
        var out = {};
        if (pattern.value.trim()) out['*'] = pattern.value.trim();
        modelRows.forEach(function (m) { var v = m.input.value.trim(); if (v) out[m.id] = v; });
        others.value.split('\n').forEach(function (line) { var i = line.indexOf('='); if (i > 0) { var k = line.slice(0, i).trim(), v = line.slice(i + 1).trim(); if (k && v && k !== '*') out[k] = v; } });
        return { providerModels: Object.keys(out).length ? out : null };
      });

    // What workers may do on this server: one level, capped by the server.
    var AX = [
      ['read', 'Read only', 'Read files and the web, and use tools only to look things up. Nothing is changed.'],
      ['standard', 'Standard', 'Also edit and write files in their own folders and the repos they work in. Shell commands only to read their own files and saved tool results.'],
      ['shell', 'Shell for listed commands', 'Also run the commands listed below, such as npm test or jq. Any other command is refused.'],
      ['everything', 'Everything', 'Any tool and any shell command, without asking. Only for a server whose network and keys you would hand a person.']];
    var AXI = function (l) { for (var i = 0; i < AX.length; i++) if (AX[i][0] === l) return i; return -1; };
    var srv = R.accessServer || { managed: false, ceiling: 'read' };
    var cur = R.workerAccess || null;
    // Not set yet: show the level the startup flags already give, so the
    // page says what's true rather than nothing.
    var picked = cur ? cur.level : srv.managed ? (srv.current || null) : null;
    var levelBoxes = AX.map(function (a) {
      var over = AXI(a[0]) > AXI(srv.ceiling);
      var radio = h('input', { type: 'radio', name: 'worker-access', value: a[0], checked: picked === a[0], disabled: !srv.managed || over });
      radio.onchange = function () { picked = a[0]; cmdField.hidden = picked !== 'shell'; };
      return h('label', { class: 'access-opt' + (over || !srv.managed ? ' off' : '') }, radio,
        h('span', { class: 'stack', style: 'gap:2px' }, h('strong', { text: a[1] + (over ? ' · above this server’s limit' : '') }), h('span', { class: 'faint', style: 'font-size:13px', text: a[2] })));
    });
    var cmds = h('textarea', { rows: '4', placeholder: 'npm test\njq\npython scripts/report.py', 'aria-label': 'Allowed commands' });
    cmds.value = ((cur && cur.commands) || []).join('\n');
    var cmdField = h('label', { class: 'field', hidden: picked !== 'shell' }, 'Commands workers may run, one per line, by how they start', cmds);
    var extraTools = h('input', { type: 'text', value: ((cur && cur.tools) || []).join(', '), placeholder: 'mcp__zendesk__create_ticket' });
    var refused = (R.accessRefusals || []).slice(0, 12);
    var permissions = ruleSection('Permissions', 'What workers may do on this server without asking. Changes apply within a few seconds.',
      h('div', { class: 'stack' },
        !srv.managed ? h('p', { class: 'banner', text: 'This server was started without an allow-list (--permissions ' + (srv.ceiling === 'everything' ? 'auto-approve' : 'deny') + '), so it decides on its own and nothing here applies. Start it with --permissions allow-list to manage workers’ permissions from this page.' }) : null,
        srv.managed && !cur ? h('p', { class: 'faint', style: 'font-size:13px', text: 'Workers have ' + (AXI(srv.current) >= 0 ? AX[AXI(srv.current)][1] : 'what the server was started with') + ' now, from how the server was started (--allow-tool). Pick a level and save to manage it here instead.' }) : null,
        h('div', { class: 'stack', style: 'gap:8px', role: 'radiogroup', 'aria-label': 'Worker access' }, levelBoxes),
        srv.managed && srv.ceiling !== 'everything' ? h('p', { class: 'faint', style: 'font-size:13px', text: 'This server allows up to ' + AX[AXI(srv.ceiling)][1] + '. Whoever runs it can raise that with --max-access when starting it.' }) : null,
        cmdField,
        h('label', { class: 'field' }, 'More tools by name, at any level (comma-separated)', extraTools),
        h('div', { class: 'stack', style: 'gap:6px' }, h('strong', { style: 'font-size:13.5px', text: 'Refused in the last week' }),
          refused.length ? h('div', { class: 'listed' }, refused.map(function (r) {
            return h('div', { class: 'row', style: 'gap:12px;padding:6px 0' }, h('span', { style: 'flex:0 0 120px', text: r.worker }), h('code', { text: r.tool }),
              h('span', { class: 'faint', style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px', text: (r.example || '') }),
              h('span', { class: 'faint', style: 'font-size:13px', text: plural(r.count, 'time', 'times') + ' · ' + ago(r.lastAt) }));
          })) : h('p', { class: 'faint', style: 'font-size:13px', text: 'Nothing refused since the server started.' }))),
      function () {
        if (!picked) return { workerAccess: null };
        return { workerAccess: { level: picked, commands: picked === 'shell' ? cmds.value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean) : [], tools: list(extraTools.value) } };
      });

    // Which model each tier means here, and the most a worker that doesn't
    // write code may run. Over each machine's own Settings → Flows.
    // One model per tier, from any provider this server can run. A tier set
    // here moves every step and worker turn at it onto its model; Auto
    // leaves each step on the model its flow names.
    var md = R.modelDefaults || {}, tm = R.tierModels || {}, tierChoices = R.tierChoices || [];
    var PROVIDER = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', copilot: 'Copilot' };
    var TIER_ROWS = [
      ['fast', 'Fast', 'Routing, quick answers, workers’ planning turns, pull request descriptions.'],
      ['standard', 'Standard', 'Mid-weight steps, and reviewing a worker’s work.'],
      ['thinking', 'Thinking', 'Planning, and the reviews that judge it.'],
      ['frontier', 'Frontier', 'Only a step that names it. The most expensive models.']];
    // Two rows: workers that write code (and runs no worker started), and
    // everyone else. A worker's Writes code decides which it takes.
    var tierSelects = [];
    var tierRowFor = function (kind) {
      var row = tm[kind] || {};
      return h('div', { class: 'grid2' }, TIER_ROWS.map(function (t) {
        var mine = row[t[0]];
        var current = mine ? mine.backend + '|' + mine.model : '';
        var sel = h('select', { 'aria-label': (kind === 'code' ? 'Coders ' : 'Everyone else ') + t[1] + ' model' }, [h('option', { value: '', text: 'Auto: as each flow names it', selected: !current })].concat(tierChoices.map(function (c) {
          return h('optgroup', { label: PROVIDER[c.backend] || c.backend }, c.models.map(function (m) {
            var v = c.backend + '|' + m.id;
            return h('option', { value: v, text: (m.label || m.id) + (m.tier !== t[0] ? ' (' + m.tier + ')' : ''), selected: v === current });
          }));
        })));
        tierSelects.push({ kind: kind, tier: t[0], sel: sel });
        return h('label', { class: 'field' }, h('span', null, t[1], h('span', { class: 'faint', style: 'font-size:12.5px;font-weight:400', text: ' · ' + t[2] })), sel);
      }));
    };
    var tierRow = h('div', { class: 'stack', style: 'gap:16px' },
      h('div', { class: 'stack', style: 'gap:8px' },
        h('h3', { style: 'margin:0;font-size:15px;font-weight:650', text: 'Workers that write code' }),
        h('p', { class: 'hint', style: 'font-size:13px;margin:0', text: 'Also every run no worker started, such as a person running a flow from the library.' }),
        tierRowFor('code')),
      h('div', { class: 'stack', style: 'gap:8px' },
        h('h3', { style: 'margin:0;font-size:15px;font-weight:650', text: 'Everyone else' }),
        h('p', { class: 'hint', style: 'font-size:13px;margin:0', text: 'Workers that only read: research, answers, digests, triage. A worker’s Writes code setting decides which row it takes.' }),
        tierRowFor('other')));
    // Per-provider tier models set before this page had one row: still in
    // force for those providers' Auto, shown so they aren't invisible.
    var legacy = Object.keys(md).filter(function (b) { return md[b] && Object.keys(md[b]).length; });
    var clearLegacy = legacy.length ? h('input', { type: 'checkbox' }) : null;
    var legacyNote = legacy.length ? h('label', { class: 'row', style: 'gap:8px;font-size:13px' }, clearLegacy, h('span', { class: 'faint', text: 'Clear the per-provider tier models set before: ' + legacy.map(function (b) { return (PROVIDER[b] || b) + ' ' + Object.keys(md[b]).map(function (t) { return t + ' ' + md[b][t]; }).join(', '); }).join('; ') + '.' })) : null;
    var preview = R.ceilingPreview;
    var ceil = h('select', { 'aria-label': 'Model limit', style: 'max-width:520px' },
      [['', 'No limit: each step runs the model its flow names'], ['thinking', 'Up to Thinking (no Frontier)'], ['standard', 'Up to Standard'], ['fast', 'Fast only: every step and turn on the fast model']].map(function (o) {
        return h('option', { value: o[0], text: o[1], selected: (R.workerModelCeiling || '') === o[0] });
      }));
    var ceilNote = h('p', { class: 'faint', style: 'font-size:13px;margin:0', 'aria-live': 'polite' });
    var syncCeil = function () {
      var v = ceil.value;
      ceilNote.textContent = !v ? 'Nothing is held back.' : !preview ? '' : preview[v] ? plural(preview[v], 'worker', 'workers') + ' that don’t write code would run a cheaper model somewhere under this limit.' : 'No worker that doesn’t write code runs anything above it now.';
    };
    ceil.onchange = syncCeil; syncCeil();
    var tiers = ruleSection('Which model does what', 'Each tier’s model on this server, from the models it can run. Every step and worker turn at a tier set here runs on its model, whatever its flow names. Auto leaves each step on the model its flow names.',
      h('div', { class: 'stack', style: 'gap:18px' },
        tierChoices.length ? tierRow : h('p', { class: 'faint', style: 'margin:0', text: 'No model CLI is signed in on this server yet.' }),
        legacyNote,
        h('div', { class: 'stack', style: 'gap:8px;padding-top:18px;border-top:1px solid var(--line)' },
          h('h3', { style: 'margin:0;font-size:15px;font-weight:650', text: 'Most expensive model for workers that don’t write code' }),
          h('p', { class: 'hint', style: 'font-size:13px;margin:0', text: 'A research, digest or triage worker’s planning and review steps otherwise run on the Thinking model. Under a limit, a step or turn above it runs at the limit instead. Workers that write code are never limited, and an admin can tick Can use any model on one worker’s Where it works page.' }),
          ceil, ceilNote)),
      function () {
        var out = {};
        tierSelects.forEach(function (t) {
          if (!t.sel.value) return;
          var cut = t.sel.value.indexOf('|');
          (out[t.kind] = out[t.kind] || {})[t.tier] = { backend: t.sel.value.slice(0, cut), model: t.sel.value.slice(cut + 1) };
        });
        var patch = { tierModels: Object.keys(out).length ? out : null, workerModelCeiling: ceil.value || null };
        if (clearLegacy && clearLegacy.checked) patch.modelDefaults = null;
        return patch;
      });

    var signin = ssoSection(R)[0], servers = fleetSection(R)[0];
    var parts = { general: identity, hiring: hiring, spending: spendCap, teams: teams, roles: roles, records: records, capacity: capacity, signin: signin, servers: servers, redaction: redaction, models: models, permissions: permissions };
    // Models is two sections, each keeping its own title.
    if (only === 'spending') return [head('Spending', 'Three things, from the top down: what the whole org may spend, what each person gets unless you say otherwise, and what each worker may spend.'), spendCap, spendPeople, budgetsByManager()];
    if (only === 'models') return [head('Models', 'Which model each tier means, the most a worker that doesn’t write code may run, and the id each model goes by on Bedrock or Vertex.'), tiers, models];
    if (typeof only === 'string' && parts[only]) {
      var sec = parts[only];
      [].slice.call(sec.children, 0, sec._sub ? 2 : 1).forEach(function (el) { el.remove(); });
      // Under the spending rules, who has what: every manager and their workers.
      return [head(sec._title, sec._sub)].concat(only === 'teams' ? [rosterPanel(people, R.teams)] : []).concat([sec]);
    }
    return [head('Rules', 'What people may do with the workers. Changes apply at once, and each is written to the decision log.', null),
      identity, hiring, spendCap, spendPeople, capacity, teams, roles, records, permissions, redaction, tiers, models, signin, servers];
  });
}

function spendBars(title, rows, total) {
  if (!rows.length) return h('p', { class: 'muted', text: 'No workers yet.' });
  return h('div', { class: 'stack', style: 'gap:8px' }, h('span', { class: 'faint', text: title }), h('div', { class: 'bars' }, rows.map(function (m) {
    var pct = total ? (m.spentUSD / total) * 100 : 0;
    return h('div', null, h('span', { text: m.name }), h('div', { class: 'meter' }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })), h('span', { text: money(m.spentUSD) }));
  })));
}

