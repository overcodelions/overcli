// ---- hire ------------------------------------------------------------

function steps(on) {
  var names = ['Describe the job', 'Answer a few questions', 'Review the offer'];
  return h('ol', { class: 'steps', 'aria-label': 'Hiring steps' }, names.map(function (n, i) {
    return h('li', { class: i === on ? 'on' : i < on ? 'past' : '', 'aria-current': i === on ? 'step' : null }, h('span', { class: 'n', text: String(i + 1) }), n);
  }));
}

function viewHire() {
  if (!state.me.canHire) return Promise.resolve([head('Hire a worker'), emptyState('You can’t hire yet.', 'Your admin decides who may hire in the org policy. Ask them to add you.')]);
  return Promise.all([api('GET', '/api/workers'), api('GET', '/api/roles'), api('GET', '/api/projects'), api('GET', '/api/roles/starters').catch(function () { return { ok: false }; })]).then(function (r) {
    var roles = r[1];
    var starters = r[3] && r[3].ok !== false ? r[3].roles.filter(function (s) { return !s.inCatalog; }) : [];
    var wrap = h('div', { class: 'stack' });
    var ctx = { workers: r[0], projects: r[2], wrap: wrap };
    if (state.hire && state.hire.contract) { wrap.appendChild(offer(state.hire, ctx)); return [head('Hire a worker'), wrap]; }
    if (state.hire && state.hire.questions) { wrap.appendChild(questions(state.hire, ctx)); return [head('Hire a worker'), wrap]; }
    wrap.appendChild(describe(ctx));
    var crew = (r[0] || []).filter(function (w) { return w.youManage; });
    var faces = crew.length ? h('div', { class: 'row hire-crew', style: 'gap:10px' },
      h('span', { class: 'faces' }, crew.slice(0, 5).map(function (w) { return avatar(w.id, w.name, 's'); })),
      h('span', { class: 'faint', text: 'Joins ' + (crew.length <= 2 ? crew.map(function (w) { return w.name; }).join(' and ') : crew.slice(0, 2).map(function (w) { return w.name; }).join(', ') + ' and ' + plural(crew.length - 2, 'other', 'others')) + ' you manage.' })) : null;
    var main = [head('What do you need done?', 'Describe the job the way you’d brief a new colleague. You review the worker before anything runs.'),
      faces,
      wrap,
      h('ol', { class: 'hiresteps', 'aria-label': 'How hiring works' },
        h('li', { class: 'on' }, h('span', { class: 'faint', text: '1' }), h('b', { style: 'font-weight:600', text: 'You describe the job' }), h('span', { class: 'muted', style: 'font-size:13px', text: 'It may ask a question or two, and says if someone already does it.' })),
        h('li', null, h('span', { class: 'faint', text: '2' }), h('b', { style: 'font-weight:600', text: 'You read its offer' }), h('span', { class: 'muted', style: 'font-size:13px', text: 'Its routine, schedule, tools and budget, in plain words. Change anything.' })),
        h('li', null, h('span', { class: 'faint', text: '3' }), h('b', { style: 'font-weight:600', text: 'It starts carefully' }), h('span', { class: 'muted', style: 'font-size:13px', text: 'It asks you before each run and before anything leaves the server, until it earns more trust.' })))];
    var nodes = main;
    if (roles.length) {
      nodes.push(h('section', { class: 'stack' }, h('h2', { class: 'label', text: 'Or start from a role ' + state.me.org + ' has approved' }),
        h('div', { class: 'roles' }, roles.map(function (role) {
          var btn = h('button', { class: 'btn' + (role.fit === 'fits' ? ' go' : ''), text: 'Hire one', disabled: role.fit === 'notAllowed' });
          btn.onclick = function () {
            busy(btn, 'Drafting…');
            wrap.textContent = ''; wrap.appendChild(thinking('Drafting the offer for a ' + role.name.toLowerCase() + '…'));
            wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
            api('POST', '/api/roles/hire', { role: role.name }).then(function (x) { show(ctx, x); });
          };
          return h('article', { class: 'panel role' },
            h('div', { class: 'spread' }, h('h3', { text: role.name }), h('span', { class: 'faint', text: role.hiredCount ? role.hiredCount + ' in the org' : 'New' })),
            h('p', { class: 'muted', style: 'font-size:13.5px', text: role.job }),
            h('dl', null, h('dt', { text: 'Tools' }), h('dd', { text: role.tools.join(', ') || 'None beyond its folder' }), h('dt', { text: 'Budget' }), h('dd', { text: money(role.budgetUSDPerMonth) + ' a month' })),
            h('div', { class: 'spread', style: 'align-items:center;margin-top:auto' },
              h('span', { class: 'fit-' + role.fit, text: role.fit === 'fits' ? 'Fits your allowance' : role.fit === 'needsApproval' ? 'Needs an approver' : (role.why || 'Not open to you') }), btn));
        }))));
    }
    if (starters.length) {
      nodes.push(h('section', { class: 'stack' },
        h('div', { class: 'stack', style: 'gap:4px' }, h('h2', { class: 'label', text: 'Starter roles' }),
          h('p', { class: 'muted', style: 'margin:0;font-size:13.5px', text: state.me.admin ? 'Ready-made jobs. Add one to the catalog and anyone who may hire can take it on; edit it on Setup → Role catalog.' : 'Ready-made jobs an admin can add to the catalog.' })),
        h('div', { class: 'roles' }, starters.map(function (s) {
          var out = h('div', { 'aria-live': 'polite' });
          var action = state.me.admin
            ? h('button', { class: 'btn', text: 'Add to the catalog', onclick: function (e) {
                var restore = busy(e.target, 'Adding…');
                api('POST', '/api/roles/starters/add', { name: s.name }).then(function (x) { restore(); if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else render(); });
              } })
            : h('span', { class: 'faint', text: 'Ask an admin to add it' });
          return h('article', { class: 'panel role starter' },
            h('div', { class: 'spread' }, h('h3', { text: s.name }), h('span', { class: 'tag', text: 'Starter' })),
            h('p', { style: 'margin:0;font-weight:550', text: s.pitch }),
            h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: s.job }),
            h('dl', null, h('dt', { text: 'Tools' }), h('dd', { text: s.tools.join(', ') || 'None beyond its repos' }), h('dt', { text: 'Budget' }), h('dd', { text: money(s.budgetUSDPerMonth) + ' a month' }),
              s.needs ? h('dt', { text: 'Needs' }) : null, s.needs ? h('dd', { text: s.needs }) : null),
            h('div', { class: 'spread', style: 'align-items:center;margin-top:auto' }, h('span'), action), out);
        }))));
    }
    nodes.push(publishPanel());
    return [h('div', { class: 'hirelay' }, h('div', { class: 'hire-main' }, nodes), hireIdeas(ctx))];
  });
}

function show(ctx, r) {
  ctx.wrap.textContent = '';
  if (r.ok === false) { state.hire = null; ctx.wrap.appendChild(describe(ctx, r.error)); return; }
  // Questions and the offer are their own narrow page, without the ideas.
  state.hire = r.hire;
  render();
  window.scrollTo(0, 0);
}

/// What workers are good at, by how they run, each with a brief written
/// the way the drafter likes, when it would run, and a taste of what lands.
var HIRE_KINDS = [
  { id: 'schedule', label: 'On a schedule', icon: 'clock', help: 'It checks something on a cadence and tells you what changed.', ex: [
    { title: 'Competitor watch', when: 'Mondays 8:00', lands: '3 changes worth a look: one competitor cut its Pro price 10%…', text: 'Every Monday morning, check our competitors’ pricing pages and changelogs, and tell me what changed and which changes matter for us, with links.' },
    { title: 'Site audit', when: 'Weekly', lands: '12 fixes ranked by payoff; 4 new since last week…', text: 'Every week, crawl our website, rank the SEO fixes worth making by payoff against effort, and compare with last week’s audit.' },
    { title: 'Metrics digest', when: 'Fridays 4:00', lands: 'Sign-ups up 8%, driven by the new onboarding flow…', text: 'Every Friday afternoon, pull the week’s product usage numbers and explain what moved, and why it might matter, in a short summary.' }] },
  { id: 'slack', label: 'Asked in Slack', icon: 'slack', help: 'People mention @overgo in any channel or DM it, and it answers in the thread.', ex: [
    { title: 'Ticket status', when: 'When asked', lands: 'In review since Tuesday, owned by Sam, blocked on the API change…', text: 'When someone asks about a ticket in Slack, look it up in our tracker and answer with its status, owner, blockers and what happens next.' },
    { title: 'Account briefing', when: 'When asked', lands: 'Renewal in 6 weeks, 2 open tickets, usage down 15%…', text: 'When someone asks about a customer, gather our notes, open tickets and product usage into a short briefing with what to watch.' },
    { title: 'Bug triage', when: 'When asked', lands: 'Reproduced; the cause is a null date. Pull request with a fix and a test…', text: 'When someone asks you to look at a bug, reproduce it, find the cause, and open a pull request with a fix and a test.' }] },
  { id: 'event', label: 'When something happens', icon: 'bolt', help: 'A webhook, a Slack message or a change in a tool starts it.', ex: [
    { title: 'New support ticket', when: 'On each ticket', lands: 'Billing question; draft reply ready; 2 similar tickets linked…', text: 'When a support ticket arrives, classify it, draft a reply, and link similar past tickets for the agent who picks it up.' },
    { title: 'Ready for QA', when: 'On a status change', lands: '14 test cases written; smoke suite passed…', text: 'When a ticket moves to Ready for QA, write the test cases for it and run the smoke suite, then post the results on the ticket.' },
    { title: 'New lead', when: 'On each form', lands: 'Mid-size company, 3 seats today, likely fit…', text: 'When the sign-up form sends a new lead, research the company and post a short summary to the lead’s owner.' }] },
  { id: 'team', label: 'As a team', icon: 'team', help: 'Several workers on one deliverable, with a coordinator and your review.', team: true, ex: [
    { title: 'PR/FAQ', when: 'Per idea', lands: 'Press release, customer FAQ and internal FAQ, challenged before it’s final', text: '' },
    { title: 'Quarterly review', when: 'Each quarter', lands: 'One reviewed pack from many sources', text: '' },
    { title: 'Design critique', when: 'Per design', lands: 'A UX review, a challenge, and the changes to make', text: '' }] }
];

/// The right side of the Hire page: what workers are good at, by how they
/// run, each example one tap from a brief in the box.
function hireIdeas(ctx) {
  var pick = state.hireKind || 'schedule';
  var tabs = h('div', { class: 'hk-tabs', role: 'tablist', 'aria-label': 'How it runs' });
  var body = h('div', { class: 'stack', style: 'gap:10px' });
  var draw = function () {
    var k = HIRE_KINDS.filter(function (x) { return x.id === pick; })[0];
    fill(tabs, HIRE_KINDS.map(function (x) {
      return h('button', { type: 'button', role: 'tab', class: 'hk-tab hk-' + x.id, 'aria-selected': x.id === pick ? 'true' : 'false', onclick: function () { pick = x.id; state.hireKind = pick; draw(); } },
        h('span', { class: 'hk-ic', 'aria-hidden': 'true' }, icon(x.icon, 17)), h('span', { text: x.label }));
    }));
    fill(body, [h('p', { class: 'muted', style: 'margin:0;font-size:13px', text: k.help })].concat(k.ex.map(function (e) {
      var use = h('button', { type: 'button', class: 'btn small', text: k.team ? 'Make a team' : 'Use this' });
      use.onclick = function () {
        if (k.team) { go('newteam', { teamRunId: null }); return; }
        ctx.job.value = e.text;
        ctx.job.dispatchEvent(new Event('input'));
        ctx.job.focus();
        ctx.job.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
      return h('article', { class: 'hk-card hk-' + k.id },
        h('div', { class: 'hk-card-top' },
          h('span', { class: 'stack', style: 'gap:4px;flex:1;min-width:0' }, h('b', { text: e.title }), h('span', { class: 'hk-when', text: e.when })),
          use),
        h('div', { class: 'hk-lands' }, h('span', { class: 'hk-lands-k', text: 'What lands' }), h('span', { text: e.lands })));
    })));
  };
  draw();
  return h('aside', { class: 'hire-ideas', 'aria-label': 'What workers are good at' },
    h('span', { class: 'label', text: 'What workers are good at' }), tabs, body,
    h('section', { class: 'hk-fit' },
      h('b', { text: 'Works best when it’s' }),
      h('ul', null,
        h('li', null, h('span', { class: 'hk-tick', 'aria-hidden': 'true' }, icon('tick', 12)), h('span', null, h('b', { text: 'Recurring or triggered: ' }), 'a schedule or an event starts it.')),
        h('li', null, h('span', { class: 'hk-tick', 'aria-hidden': 'true' }, icon('tick', 12)), h('span', null, h('b', { text: 'Something you read: ' }), 'a report, a summary, a pull request.')),
        h('li', null, h('span', { class: 'hk-tick', 'aria-hidden': 'true' }, icon('tick', 12)), h('span', null, h('b', { text: 'Cheap to approve: ' }), 'a quick yes before it changes anything.'))),
      h('p', { class: 'faint', text: 'Not a fit: decisions with no review step, or hours of live back-and-forth. Several angles on one document? Make a team instead.' })));
}

function describe(ctx, error) {
  var job = h('textarea', { placeholder: 'e.g. Every weekday morning, find the open bugs in our sprint, fix the small well-specified ones, and open a pull request for each.', 'aria-label': 'Describe the job', style: 'min-height:120px;border:0;background:transparent;box-shadow:none;padding:0;font-size:17px' });
  var out = h('div');
  if (error) out.appendChild(h('div', { class: 'msg err', text: error }));
  var draft = h('button', { class: 'btn go', text: 'Draft this worker' });
  draft.onclick = function () {
    if (job.value.trim().length < 20) { out.textContent = ''; out.appendChild(h('div', { class: 'msg err', text: 'Say a little more: what it does, for whom, from which sources.' })); job.focus(); return; }
    busy(draft, 'Drafting…');
    out.textContent = ''; out.appendChild(thinking('Reading the job and writing an offer. This takes a minute.'));
    api('POST', '/api/hires/draft', { jobDescription: job.value }).then(function (r) { show(ctx, r); });
  };
  var left = state.me.allowanceUSD != null ? state.me.allowanceUSD - (state.me.committedUSD || 0) : null;
  ctx.job = job;
  // What a good brief covers, ticked off as it's typed: word checks, no model.
  var hints = h('div', { class: 'brief-hints', 'aria-live': 'polite' });
  var HINTS = [['what it does', function (t) { return t.length > 24; }],
    ['for whom', function (t) { return /\b(for|me|us|our|team|customers?|owner|someone|manager)\b/.test(t); }],
    ['how often', function (t) { return /\b(every|each|weekly|daily|monthly|morning|monday|tuesday|wednesday|thursday|friday|when|whenever)\b/.test(t); }],
    ['where the information lives', function (t) { return /\b(tracker|site|website|pages?|notes|tickets?|usage|form|changelog|slack|repo|docs?|crm|sheet|dashboard|inbox|calendar)\b/.test(t); }]];
  var drawHints = function () {
    var t = job.value.toLowerCase();
    fill(hints, [h('span', { class: 'faint', text: 'A good brief says' })].concat(HINTS.map(function (/** @type {any} */ x) {
      var on = x[1](t);
      return h('span', { class: 'bh' + (on ? ' on' : '') }, on ? icon('tick', 11) : null, x[0]);
    })));
  };
  job.addEventListener('input', drawHints);
  drawHints();
  return h('div', { class: 'stack' }, h('div', { class: 'panel pad stack hire-brief' },
    job, hints,
    h('div', { class: 'spread', style: 'align-items:center;border-top:1px solid var(--line);padding-top:12px' },
      h('span', { class: 'status' }, h('span', { class: 'sdot ok' }), left != null ? (left > 0 ? 'Within your allowance: ' + money(left) + ' left this month' : 'Over your allowance: an approver will be asked') : 'You’ll be its manager. Its questions come to you.'),
      draft),
    out));
}

function questions(hire, ctx) {
  var boxes = hire.questions.map(function (q) { return { q: q, ta: h('textarea', { placeholder: 'Your answer', 'aria-label': q, style: 'min-height:60px' }) }; });
  var out = h('div');
  var cont = h('button', { class: 'btn go', text: 'Continue' });
  var skipBtn = h('button', { class: 'btn quiet', text: 'Skip, just draft it' });
  var submit = function (skip) {
    var answer = boxes.filter(function (b) { return b.ta.value.trim(); }).map(function (b) { return b.q + '\n' + b.ta.value.trim(); }).join('\n\n');
    if (!skip && !answer) { boxes[0].ta.focus(); return; }
    cont.disabled = skipBtn.disabled = true;
    out.textContent = ''; out.appendChild(thinking('Writing the offer…'));
    api('POST', '/api/hires/draft', { hireId: hire.hireId, answer: answer, skipQuestions: skip }).then(function (r) { show(ctx, r); });
  };
  cont.onclick = function () { submit(false); };
  skipBtn.onclick = function () { submit(true); };
  setTimeout(function () { if (boxes[0]) boxes[0].ta.focus(); }, 0);
  return h('div', { class: 'stack' }, steps(1), alreadyDoes(hire), h('div', { class: 'panel pad stack', style: 'gap:18px' },
    h('p', { class: 'muted', text: 'The drafter wants a little more before it writes the offer. Answer what you can.' }),
    boxes.map(function (b) { return h('div', { class: 'qa' }, h('div', { class: 'quote', style: 'font-size:16px', text: b.q }), b.ta); }),
    h('div', { class: 'row' }, cont, skipBtn), out));
}

/// Someone you have already does this job: say so before you hire again.
function alreadyDoes(hire) {
  var a = hire.alreadyDoes;
  if (!a) return null;
  return h('div', { class: 'msg', style: 'background:var(--need-soft);color:var(--ink);display:flex;gap:12px;align-items:center;flex-wrap:wrap' },
    h('span', { style: 'flex:1 1 320px' }, h('b', { text: a.name + ' may already do this. ' }), a.why || a.tagline || '', ' Ask ' + a.name + ' instead, or carry on to hire.'),
    h('button', { class: 'btn small', text: 'Open ' + a.name, onclick: function () { openWorker(a.workerId); } }));
}

function fact(k, v) { return h('div', null, h('div', { class: 'fact-k', text: k }), h('div', { class: 'fact-v', text: v })); }

function offer(hire, ctx) {
  var c = hire.contract;
  // The face it will have, shown on the offer.
  if (c.avatarUrl) PICTURES[hire.hireId] = c.avatarUrl;
  var reports = h('select', null, h('option', { value: '', text: 'Nobody, it’s at the top' }), ctx.workers.map(function (w) { return h('option', { value: w.id, text: w.name }); }));
  var vis = h('select', null, h('option', { value: 'private', text: 'Only me' }), h('option', { value: 'team', text: 'My team' }), h('option', { value: 'org', text: 'Everyone in the org' }));
  var budget = h('input', { type: 'number', min: '1', step: '1', value: String(c.budgetUSDPerMonth) });
  var offerSched = scheduleEditor(c.cadence || null);
  var where = ctx.projects.length
    ? h('select', null, ctx.projects.map(function (p) { return h('option', { value: p.path, text: p.name, selected: c.projectPath === p.path }); }))
    : h('p', { class: 'msg err', text: 'No place to work yet. An operator can add one with: overcli projects add <folder>' });
  var out = h('div');
  var hireBtn = h('button', { class: 'btn go', text: 'Hire ' + c.name, disabled: !ctx.projects.length });
  hireBtn.onclick = function () {
    var restore = busy(hireBtn, 'Hiring…');
    var options = { visibility: vis.value, budgetUSDPerMonth: Number(budget.value), cadence: offerSched.value() };
    if (reports.value) options.reportsTo = reports.value;
    if (where.value) options.projectPath = where.value;
    api('POST', '/api/hires/confirm', { hireId: hire.hireId, options: options }).then(function (r) {
      out.textContent = '';
      if (r.ok === false) { out.appendChild(msg(r)); restore(); return; }
      state.hire = null;
      ctx.wrap.textContent = '';
      ctx.wrap.appendChild(r.hired
        ? emptyState(r.hired.name + ' is hired.', 'You’re its manager. ' + (r.hired.cadence ? 'It runs ' + r.hired.schedule.toLowerCase() + ' and starts on probation, so you approve what it proposes. ' : 'It starts on probation and works when it’s asked. ') + 'Its questions come to you.',
            h('div', { class: 'row', style: 'justify-content:center' },
              h('button', { class: 'btn go', onclick: function () { openWorker(r.hired.id); }, text: 'Open ' + r.hired.name }),
              h('button', { class: 'btn', onclick: function () { render(); }, text: 'Hire another' })))
        : emptyState('Sent for approval.', (r.hire.reasons || []).join(' ') + ' An approver has been asked; you’ll hear back in Slack.'));
      refreshCounts();
    });
  };
  return h('div', { class: 'stack' }, steps(2), alreadyDoes(hire), h('article', { class: 'panel offer' },
    h('div', { class: 'row', style: 'gap:16px;align-items:center' }, c.avatarUrl ? avatar(hire.hireId, c.name, 'xl') : avatar('', c.name, 'l'),
      h('div', null, h('h2', { class: 'offer-name', text: c.name }), c.tagline ? h('div', { class: 'offer-tag', text: c.tagline }) : null)),
    h('div', { class: 'offer-job quote', text: c.jobDescription }),
    h('div', { class: 'ofacts' },
      fact('How it works', c.flows.length ? plural(c.flows.length, 'routine', 'routines') + ' it follows each run' : 'A routine written for this job'),
      fact('Tools', c.connectors.length ? c.connectors.join(', ') : 'None to start'),
      fact('Starts', 'On probation: you approve what it proposes')),
    h('div', { class: 'terms' },
      h('div', { class: 'field', style: 'grid-column:1/-1' }, h('span', { text: 'When it runs on its own' }), offerSched.node),
      h('label', { class: 'field' }, 'Works in', where),
      h('label', { class: 'field' }, 'Reports to', reports),
      h('label', { class: 'field' }, 'Who may ask it', vis),
      h('label', { class: 'field' }, 'Monthly budget (USD)', budget)),
    h('div', { class: 'offer-foot' }, hireBtn, h('button', { class: 'btn quiet', text: 'Start over', onclick: function () { api('POST', '/api/hires/cancel', { hireId: hire.hireId }).catch(function () {}); state.hire = null; render(); } })),
    out));
}

function publishPanel() {
  var ta = h('textarea', { placeholder: 'Paste a worker file here (in the overcli app: the worker’s Share card, Copy YAML)', 'aria-label': 'Worker file', style: 'min-height:90px;font-family:var(--mono);font-size:12.5px' });
  var out = h('div');
  var btn = h('button', { class: 'btn', text: 'Bring it to the org' });
  // An exported worker arrives as a file: read it into the box.
  var file = h('input', { type: 'file', accept: '.yaml,.yml,text/yaml', 'aria-label': 'Worker file to upload', style: 'font-size:13px' });
  file.onchange = function () {
    var f = file.files && file.files[0];
    if (!f) return;
    f.text().then(function (t) { ta.value = t; });
  };
  btn.onclick = function () {
    if (!ta.value.trim()) { ta.focus(); return; }
    var restore = busy(btn, 'Checking…');
    api('POST', '/api/publish', { yaml: ta.value }).then(function (r) {
      restore(); out.textContent = '';
      out.appendChild(r.ok === false ? msg(r) : msg({}, r.hired ? r.hired.name + ' is on the roster. You’re its manager.' : 'Sent for approval: ' + (r.hire.reasons || []).join(' ')));
      if (r.ok !== false && r.brought && r.brought.length) out.appendChild(h('div', { style: 'margin-top:8px;font-size:13px' }, h('span', { class: 'faint', text: 'It brought:' }),
        h('ul', { style: 'margin:4px 0 0;padding-left:18px' }, r.brought.map(function (l) { return h('li', { text: l }); }))));
      if (r.ok !== false) { ta.value = ''; file.value = ''; }
    });
  };
  return h('details', { class: 'panel pad' }, h('summary', { text: 'Bring a worker you built yourself' }),
    h('div', { class: 'stack', style: 'margin-top:12px' },
      h('p', { class: 'muted', style: 'font-size:13.5px', text: 'A worker you built in the overcli app, or exported from another overgo server, can join the org. It arrives on probation with you as its manager. In the app, use Publish to your org on its Share card. On another server, use Export on the worker’s page, then choose the file here or paste it.' }),
      file, ta, h('div', null, btn), out));
}

