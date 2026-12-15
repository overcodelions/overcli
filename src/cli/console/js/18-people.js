// ---- people ----------------------------------------------------------

var ROLE_LABEL = { member: 'Ask workers', hirer: 'Hire workers', approver: 'Approve hires', admin: 'Admin' };
var ROLE_HELP = {
  member: 'Ask the workers they can see, and rate their work.',
  hirer: 'All of that, plus hire and manage their own workers within an allowance.',
  approver: 'Hire, and decide hires that go over someone’s allowance.',
  admin: 'Everything: people, rules and every worker.'
};
var ROLE_OF = { Admin: 'admin', Approver: 'approver', Hirer: 'hirer', Member: 'member' };

function roleSelect(value, label) {
  var sel = h('select', { class: 'select-sm role-select', 'aria-label': label, title: ROLE_HELP[value] }, ['member', 'hirer', 'approver', 'admin'].map(function (r) {
    return h('option', { value: r, text: ROLE_LABEL[r], title: ROLE_HELP[r], selected: r === value });
  }));
  sel.addEventListener('change', function () { sel.title = ROLE_HELP[sel.value] || ''; });
  return sel;
}

function viewPeople() {
  return Promise.all([api('GET', '/api/admin/people'), api('GET', '/api/admin/invites'), api('GET', '/api/admin/requests'), api('GET', '/api/admin/health')]).then(function (r) {
    var ppl = r[0], inv = r[1], req = r[2], hl = r[3];
    if (ppl.ok === false) return [msg(ppl)];
    var D = ppl.defaults || { otherLimitUSD: null, allowanceUSD: 0 };
    var nodes = [head('People', 'Everyone who has been let in or has used ' + state.me.org + '’s workers. Anyone in your Slack workspace can ask a worker that’s open to them, so they appear here once they do. Each person is their Slack account, so their workers, questions and approvals follow them everywhere.',
      h('button', { class: 'btn go', onclick: function () { inviteDialog(); } }, icon('plus', 16), 'Invite people'))];

    // Signed in before Slack was connected: nothing in Slack can reach
    // you, and workers you manage DM nobody. Slack asks you to confirm.
    if (!state.me.slackUserId) {
      var sid = h('input', { type: 'text', placeholder: 'U012AB3CD', 'aria-label': 'Your Slack member ID', style: 'width:180px' });
      var linked = h('div');
      var send = h('button', { class: 'btn go small', text: 'Send me a DM to confirm' });
      send.onclick = function () {
        var restore = busy(send, 'Sending…');
        api('POST', '/api/me/slack', { slackUserId: sid.value.trim() }).then(function (x) {
          restore(); linked.textContent = '';
          linked.appendChild(msg(x, 'Check your Slack DMs and press “Yes, that’s me”. Then reload this page.'));
        });
      };
      nodes.push(h('section', { class: 'panel pad stack ask need', style: 'display:flex', 'aria-labelledby': 'link-slack' },
        h('h2', { id: 'link-slack', class: 'section-title', text: 'Link your Slack' }),
        h('p', { class: 'muted', style: 'margin:0', text: 'You signed in as “' + state.me.name + '” before Slack was connected, so Slack can’t reach you and the workers you manage message nobody. Link your Slack account: your sign-in becomes you, by your Slack name, and your workers DM you there.' }),
        h('div', { class: 'row', style: 'gap:8px' }, sid, send),
        h('p', { class: 'faint', style: 'margin:0', text: 'Your member ID is in Slack: your profile → ⋮ → Copy member ID. Slack DMs that person a button, and only they can press it.' }),
        linked));
    }

    if (req.ok !== false && req.requests.length) {
      nodes.push(h('section', { class: 'panel pad stack ask need', style: 'display:flex', 'aria-labelledby': 'asking' },
        h('h2', { id: 'asking', class: 'section-title', text: 'Asking to join' }),
        req.requests.map(function (q) {
          var out = h('div');
          var role = roleSelect('member', 'Let ' + q.name + ' in as');
          var decide = function (approve) {
            return function () {
              api('POST', '/api/admin/requests/' + encodeURIComponent(q.id), { approve: approve, role: role.value }).then(function (x) {
                out.textContent = '';
                if (x.ok === false) { out.appendChild(msg(x)); return; }
                if (!approve) { out.appendChild(msg({}, 'Declined.')); return; }
                out.appendChild(x.sentInSlack ? msg({}, 'Let in. Their link is in their Slack DMs.') : linkBox(x.link, 'Let in. Slack isn’t connected, so send them this link:'));
                refreshCounts();
              });
            };
          };
          return h('div', { class: 'stack', style: 'gap:8px;padding-top:12px;border-top:1px solid var(--line)' },
            h('div', { class: 'row', style: 'gap:12px' }, avatar(q.slackUserId, q.name, 'm'),
              h('div', { style: 'flex:1 1 220px;min-width:0' }, h('div', null, h('b', { style: 'font-weight:600', text: q.name + ' ' }), h('span', { class: 'faint', text: q.slackUserId })),
                h('div', { class: 'faint', text: 'Asked with /overgo join, ' + ago(q.at) + '.' })),
              h('div', { class: 'row' }, h('span', { class: 'faint', text: 'as' }), role,
                h('button', { class: 'btn go small', text: 'Let in', onclick: decide(true) }),
                h('button', { class: 'btn danger small', text: 'Decline', onclick: decide(false) }))),
            out);
        })));
    }

    var openState = hl.ok !== false && hl.rules.openJoin;
    var openToggle = h('input', { type: 'checkbox', checked: openState });
    var openNote = h('span', { class: 'faint', 'aria-live': 'polite' });
    openToggle.onchange = function () {
      var want = openToggle.checked;
      openToggle.disabled = true;
      api('POST', '/api/admin/open-join', { on: want }).then(function (x) {
        openToggle.disabled = false;
        if (x.ok === false) { openToggle.checked = !want; openNote.textContent = x.error; return; }
        openNote.textContent = 'Saved.';
      }, function () { openToggle.disabled = false; openToggle.checked = !want; openNote.textContent = 'That didn’t save. Try again.'; });
    };

    // Each person's two rows (theirs and the Manage row under it), with
    // what a search matches: name, Slack ID, role, where they sign in and
    // which workers they've asked.
    var pairs = ppl.people.map(function (p) {
      var rows = personRows(p, ppl.people, D);
      var hay = [p.name, p.slackUserId, p.role, (p.devices || []).map(function (d) { return d.where; }).join(' '), (p.askedOf || []).join(' ')].join(' ').toLowerCase();
      return { rows: rows, hay: hay };
    });
    var none = h('tr', { class: 'ppl-none', hidden: true }, h('td', { colspan: '5', class: 'muted' }));
    var countLabel = h('h2', { id: 'ppl', class: 'label', text: plural(ppl.people.length, 'person', 'people') });
    var find = h('input', { type: 'search', class: 'ppl-find', placeholder: 'Search people', 'aria-label': 'Search people', autocomplete: 'off', value: state.peopleQuery || '' });
    var filter = function () {
      var raw = find.value.trim();
      state.peopleQuery = raw;
      var words = raw.toLowerCase().split(/\s+/).filter(Boolean);
      var n = 0;
      pairs.forEach(function (x) {
        var hit = words.every(function (w) { return x.hay.indexOf(w) !== -1; });
        if (hit) n++;
        x.rows.forEach(function (r) { r.classList.toggle('filtered', !hit); });
      });
      countLabel.textContent = words.length ? n + ' of ' + plural(ppl.people.length, 'person', 'people') : plural(ppl.people.length, 'person', 'people');
      none.hidden = !!n || !words.length;
      none.firstChild.textContent = 'Nobody matches “' + raw + '”.';
    };
    find.oninput = filter;
    find.onkeydown = function (e) { if (e.key === 'Escape' && find.value) { find.value = ''; filter(); } };
    var table = h('div', { class: 'tscroll' }, h('table', { class: 'data ppl-table' },
      h('thead', null, h('tr', null, ['Person', 'Can', 'Own workers', 'Others’ workers', ''].map(function (t) { return h('th', { scope: 'col', text: t }); }))),
      h('tbody', null, pairs.map(function (x) { return x.rows; }), none)));
    filter();
    var orgLimitText = D.otherLimitUSD == null ? 'no limit' : money(D.otherLimitUSD) + ' a worker a month';
    var legend = h('div', { class: 'ppl-legend' },
      h('span', null, h('b', { text: 'Own workers' }), ': what their workers are budgeted, against what they may budget before a hire needs approval (default ' + money(D.allowanceUSD) + ').'),
      h('span', null, h('b', { text: 'Others’ workers' }), ': what they’ve used of workers someone else manages. Org limit: ' + orgLimitText + '. ', h('button', { type: 'button', class: 'linkish inl-link', text: 'Defaults on Spending', onclick: function () { go('setup', { setupTab: 'spending' }); } })));
    var strip = stoppedStrip(ppl.people, D);
    if (strip) nodes.push(strip);

    nodes.push(h('div', { class: 'people-grid' },
      h('section', { class: 'tcard', 'aria-labelledby': 'ppl' }, h('div', { class: 'sec-head' }, countLabel, find), legend, table),
      h('aside', { class: 'stack' },
        h('section', { class: 'panel pad stack', style: 'gap:10px', 'aria-labelledby': 'pend' },
          h('h2', { id: 'pend', class: 'section-title', text: 'Invites not yet used' }),
          inv.ok === false ? msg(inv) : inv.invites.length ? inv.invites.map(inviteRow) : h('p', { class: 'muted', style: 'font-size:13.5px', text: 'None waiting.' })),
        h('section', { class: 'panel pad stack', style: 'gap:10px', 'aria-labelledby': 'ways' },
          h('h2', { id: 'ways', class: 'section-title', text: 'Other ways people get in' }),
          h('p', { class: 'muted', style: 'font-size:13.5px' }, 'Anyone in your Slack can type ', h('code', { text: '/overgo join' }), '. Slack has already said who they are, so they land in Asking to join for you to let in.'),
          h('p', { class: 'muted', style: 'font-size:13.5px', text: 'In the overcli app, Settings, Your org, Sign in pairs the app with this server: the person confirms a code here, and nobody copies a token.' }),
          h('label', { class: 'toggle' }, openToggle, h('span', { text: 'Let anyone in our Slack in without asking. They can ask workers things; make them hirers here.' })), openNote,
          hl.ok !== false && !hl.rules.publicUrl ? h('p', { class: 'faint', text: 'Links sent from Slack use the address you last opened this console at. Set publicUrl in org.json to pin it.' }) : null))));
    return nodes;
  });
}

/// Text to the clipboard. The clipboard API is only there on https or
/// localhost; on any other http address it falls back to a hidden box and
/// the browser's copy command, and failing that says to press ⌘C.
function copyText(text, button, label) {
  var done = function (ok) {
    button.textContent = ok ? 'Copied' : 'Press ⌘C to copy';
    setTimeout(function () { button.textContent = label; }, 1800);
  };
  var fallback = function () {
    var box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    box.remove();
    done(ok);
  };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { done(true); }, fallback);
  else fallback();
}

function linkBox(link, label) {
  var copy = h('button', { class: 'btn small', text: 'Copy link' });
  copy.onclick = function () { copyText(link, copy, 'Copy link'); };
  return h('div', { class: 'stack', style: 'gap:6px' }, h('p', { class: 'muted', style: 'font-size:13px', text: label }),
    h('div', { class: 'code' }, h('pre', { text: link }), copy));
}

function inviteRow(i) {
  var out = h('div');
  var meta = (i.sentInSlack ? 'Sent in Slack ' : 'Link made ') + ago(i.createdAt) + ' by ' + i.invitedBy + '. ' + ROLE_LABEL[i.role] + '.';
  return h('div', { class: 'stack inv-row', style: 'gap:4px' },
    h('div', { class: 'spread', style: 'align-items:center' },
      h('b', { style: 'font-weight:600', text: i.name }),
      h('div', { class: 'row', style: 'gap:4px' },
        h('button', { class: 'btn quiet small', text: 'Send again', onclick: function () {
          api('POST', '/api/admin/invites', { name: i.name, slackUserId: i.slackUserId, email: i.email, role: i.role }).then(function (x) {
            out.textContent = '';
            out.appendChild(x.ok === false ? msg(x) : x.sentInSlack ? msg({}, 'Sent again in Slack. The old link no longer works.') : linkBox(x.link, 'A new link. The old one no longer works.'));
          });
        } }),
        h('button', { class: 'btn quiet small', text: 'Cancel', onclick: function () {
          api('POST', '/api/admin/invites/' + encodeURIComponent(i.id) + '/cancel').then(function () { render(); });
        } }))),
    h('span', { class: 'faint', text: meta }), out);
}

/// Someone has left: who takes their workers, then every way in closed.
function offboardBox(p, everyone, out) {
  var others = everyone.filter(function (x) { return x.slackUserId && x.slackUserId !== p.slackUserId; });
  var to = h('select', { 'aria-label': 'Who takes over ' + p.name + '’s workers' },
    h('option', { value: '', text: p.workers ? 'Pick who takes over' : 'Nobody needed' }),
    others.map(function (x) { return h('option', { value: x.slackUserId, text: x.name }); }));
  var go_ = h('button', { class: 'btn danger small', text: p.name + ' has left' });
  var armed = false;
  go_.onclick = function () {
    if (p.workers && !to.value) { out.textContent = ''; out.appendChild(h('div', { class: 'msg err', role: 'alert', text: 'Pick who takes over ' + plural(p.workers, 'worker', 'workers') + ' first.' })); return; }
    if (!armed) {
      armed = true; go_.textContent = 'Yes, offboard ' + p.name;
      out.textContent = ''; out.appendChild(h('div', { class: 'msg err', role: 'alert', text: 'This hands their workers on, drops their hires in progress, signs them out everywhere and removes them from every rule. Press again to confirm.' }));
      return;
    }
    var who = others.filter(function (x) { return x.slackUserId === to.value; })[0];
    api('POST', '/api/admin/people/offboard', { slackUserId: p.slackUserId, to: who ? { name: who.name, slackUserId: who.slackUserId } : null }).then(function (x) {
      out.textContent = '';
      if (x.ok === false) { armed = false; go_.textContent = p.name + ' has left'; out.appendChild(msg(x)); return; }
      out.appendChild(msg({}, p.name + ' is offboarded.' + (x.workers && x.workers.length ? ' ' + x.workers.join(', ') + ' now report' + (x.workers.length === 1 ? 's' : '') + ' to ' + who.name + '.' : '')));
      setTimeout(render, 1800);
    });
  };
  return h('div', { class: 'stack', style: 'gap:6px;border-top:1px solid var(--line);padding-top:12px' },
    h('span', { class: 'faint', text: 'Offboarding' }), h('div', { class: 'row' }, to, go_));
}

/// An amount changed where it stands: a link, then a small box with Save,
/// Cancel and, when the amount falls back to a default, a button for that.
function inlineAmount(o) {
  var box = h('span', { class: 'inl' });
  var link = h('button', { type: 'button', class: 'linkish inl-link', text: o.linkText || 'Change', title: o.label, 'aria-expanded': 'false' });
  // A popover pinned under the link: the row keeps its height, and a table
  // that scrolls sideways can't clip it. A click outside or Esc closes it.
  // A scroll moves it with the link rather than closing it: focusing the
  // box, the table's sideways scroll or the page settling all fire scroll
  // events, and closing on those shut it the moment it opened. It closes
  // only once the link has scrolled out of sight.
  var away = null, follow = null;
  var shut = function () {
    if (away) { document.removeEventListener('mousedown', away); window.removeEventListener('scroll', follow, true); window.removeEventListener('resize', follow); away = null; follow = null; }
    box.className = 'inl'; link.setAttribute('aria-expanded', 'false');
    fill(box, [link]);
  };
  link.onclick = function () {
    if (away) { shut(); return; }
    var input = h('input', { type: 'number', min: '0', step: '10', value: o.value == null ? '' : String(o.value), placeholder: o.placeholder || '', 'aria-label': o.label });
    var out = h('div', { 'aria-live': 'polite' });
    var save = h('button', { type: 'button', class: 'btn go small', text: o.saveText || 'Save' });
    var send = function (v) {
      var restore = busy(save, 'Saving…');
      o.save(v).then(function (x) {
        restore();
        if (x.ok === false) { fill(out, [msg(x)]); return; }
        render();
      }, function (e) { restore(); fill(out, [msg({ ok: false, error: String((e && e.message) || e) })]); });
    };
    save.onclick = function () {
      var v = input.value.trim();
      if (v === '' && !o.fallback) { input.focus(); return; }
      send(v === '' ? null : Number(v));
    };
    var back = o.fallback ? h('button', { type: 'button', class: 'linkish inl-link always', style: 'margin:0', text: o.fallback, onclick: function () { send(null); } }) : null;
    input.onkeydown = function (e) { if (e.key === 'Enter') save.click(); if (e.key === 'Escape') shut(); };
    var pop = h('span', { class: 'inl-box', role: 'dialog', 'aria-label': o.label },
      h('span', { class: 'inl-head' }, h('span', { class: 'inl-title', text: o.title || o.label }), o.sub ? h('span', { class: 'inl-sub', text: o.sub }) : null),
      h('span', { class: 'amt' }, h('span', { class: 'unit', text: '$' }), input, o.unit ? h('span', { class: 'unit', text: o.unit }) : null),
      o.hint ? h('span', { class: 'inl-sub', text: o.hint }) : null,
      h('span', { class: 'inl-actions' }, back, h('span', { style: 'flex:1' }), h('button', { type: 'button', class: 'btn quiet small', text: 'Cancel', onclick: shut }), save),
      out);
    fill(box, [link, pop]);
    box.className = 'inl open'; link.setAttribute('aria-expanded', 'true');
    var place = function () {
      var r = link.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) { shut(); return; }
      pop.style.top = Math.round(r.bottom + 6) + 'px';
      pop.style.left = Math.round(Math.max(8, Math.min(r.left - 12, window.innerWidth - 308))) + 'px';
      // No room below: open upward instead.
      if (r.bottom + 6 + pop.offsetHeight > window.innerHeight - 8) pop.style.top = Math.round(Math.max(8, r.top - 6 - pop.offsetHeight)) + 'px';
    };
    place();
    away = function (e) { if (!box.contains(e.target)) shut(); };
    follow = function () { if (away) place(); };
    setTimeout(function () { if (away) { document.addEventListener('mousedown', away); window.addEventListener('scroll', follow, true); window.addEventListener('resize', follow); } }, 0);
    try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
    input.select();
  };
  shut();
  return box;
}

/// Their own workers: what those are budgeted, against what they may
/// budget before a hire or raise needs approval. Admins have no allowance.
function ownCell(p, D) {
  var budgeted = p.ownBudgetedUSD || 0;
  var count = plural(p.workers, 'worker', 'workers');
  if (p.role === 'Admin') {
    return h('td', { class: 'pc' }, h('div', { text: p.workers ? count + ' · ' + money(budgeted) + ' budgeted' : 'No workers yet' }),
      h('div', { class: 'faint pc-sub', text: 'Admin, so no allowance applies' }));
  }
  if (!p.slackUserId || p.allowanceUSD == null) return h('td', { class: 'pc' }, h('div', { text: p.workers ? count + ' · ' + money(budgeted) + ' budgeted' : 'No workers' }));
  if (p.role === 'Member' && !p.workers) return h('td', { class: 'pc' }, h('div', { class: 'muted', text: 'Can’t hire' }));
  var A = p.allowanceUSD, over = budgeted > A;
  var pct = A > 0 ? Math.min(100, (budgeted / A) * 100) : (budgeted ? 100 : 0);
  var own = A !== D.allowanceUSD;
  var edit = state.viewAs ? null : inlineAmount({
    label: p.name + '’s allowance: all their workers together', unit: 'a month',
    title: 'Allowance for their own workers', sub: 'For ' + p.name + ' only. The default is ' + money(D.allowanceUSD) + '.',
    value: own ? A : null, placeholder: String(D.allowanceUSD), fallback: 'Use the default',
    save: function (v) { return api('POST', '/api/admin/people/allowance', { slackUserId: p.slackUserId, allowanceUSD: v }); }
  });
  return h('td', { class: 'pc' },
    h('div', { text: p.workers ? count + ' · ' + money(budgeted) + ' budgeted of ' + money(A) : 'No workers yet' }),
    p.workers ? h('div', { class: 'meter' + (over ? ' high' : ''), style: 'margin-top:6px;max-width:200px' }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })) : null,
    h('div', { class: over ? 'pc-stop' : 'faint pc-sub' },
      over ? 'Over: their next hire or raise needs approval' : p.workers ? (own ? 'Their own allowance' : 'Default allowance') : 'May budget ' + money(A) + (own ? ' (their own)' : ''),
      edit));
}

/// What someone has cost workers they don't answer for this month. The
/// limit is per worker, so the meter is the worker they're nearest it on;
/// the limit is shown when it's their own or has stopped them.
function othersCell(p, D) {
  var lim = p.otherLimitUSD, used = p.usedOnOthers || [];
  var most = used.filter(function (u) { return u.limitUSD; }).sort(function (a, b) { return b.spentUSD / b.limitUSD - a.spentUSD / a.limitUSD; })[0];
  var nodes = [h('div', { text: used.length ? money(p.usedOnOthersUSD) + ' on ' + plural(used.length, 'worker', 'workers') + spendSourcesText(sumSources(used), p.usedOnOthersUSD) : money(0) })];
  if (most) {
    var pct = Math.min(100, (most.spentUSD / most.limitUSD) * 100);
    nodes.push(h('div', { class: 'meter' + (pct >= 100 ? ' high' : ''), style: 'margin-top:6px;max-width:200px', title: most.name + ': ' + money(most.spentUSD) + ' of ' + money(most.limitUSD) }, h('span', { style: 'width:' + pct.toFixed(0) + '%' })));
  }
  var editable = p.slackUserId && !state.viewAs;
  used.forEach(function (u) {
    if (u.stopped) {
      nodes.push(h('div', { class: 'pc-stop' }, 'Stopped on ' + u.name + ': ' + money(u.spentUSD) + ' of ' + money(u.limitUSD),
        editable ? h('button', { type: 'button', class: 'linkish inl-link always', text: 'Raise', onclick: function () { raiseDialog(p, u, D); } }) : null));
    } else if (u.extraUSD > 0) {
      nodes.push(h('div', { class: 'faint pc-sub', text: '+' + money(u.extraUSD) + ' extra on ' + u.name + ' this month' }));
    }
  });
  var limText = p.ownOtherLimit ? (lim == null ? 'Their own: no limit' : 'Their own limit: ' + money(lim) + ' a worker') : 'Org limit';
  var orgText = D.otherLimitUSD == null ? 'no limit' : money(D.otherLimitUSD);
  // Nothing used and the org's limit: the line says nothing, so it shows
  // only on the row under the pointer, for its Change link.
  var quiet = !used.length && !p.ownOtherLimit;
  var editor = editable ? inlineAmount({
    label: p.name + '’s limit on each worker that isn’t theirs', unit: 'a month',
    title: 'Limit on others’ workers', sub: 'For ' + p.name + ' only, on each worker that isn’t theirs. Everyone else: ' + orgText + '.', hint: '0 means no limit.',
    value: p.ownOtherLimit ? (lim == null ? 0 : lim) : null, placeholder: D.otherLimitUSD == null ? 'No limit' : String(D.otherLimitUSD), fallback: 'Use the org’s',
    save: function (v) { return api('POST', '/api/admin/people/other-limit', { slackUserId: p.slackUserId, limitUSD: v }); }
  }) : null;
  // Nothing used on the org's limit: just $0, with Change beside it on hover,
  // so the cell lines up with the rest of the row.
  if (quiet) return h('td', { class: 'pc' }, h('div', { class: 'muted' }, money(0), editor));
  nodes.push(h('div', { class: 'faint pc-sub' }, h('span', { style: p.ownOtherLimit ? 'color:var(--ink);font-weight:500' : '', text: limText }), editor));
  return h('td', { class: 'pc' }, nodes);
}
function sumSources(rows) {
  var out = {};
  rows.forEach(function (r) { Object.keys(r.bySource || {}).forEach(function (k) { out[k] = (out[k] || 0) + r.bySource[k]; }); });
  return out;
}

/// Someone stopped on a worker that isn't theirs: extra for this month
/// only, their own limit for good, or the org's limit for everyone. And
/// the worker's own budget, when it would pause before the extra is used.
function raiseDialog(p, u, D) {
  var scrim = h('div', { class: 'scrim' });
  var close = function () { scrim.remove(); };
  scrim.onclick = function (e) { if (e.target === scrim) close(); };
  scrim.onkeydown = function (e) { if (e.key === 'Escape') close(); };
  var first = p.name.split(' ')[0];
  var base = Math.max(0, (u.limitUSD || 0) - (u.extraUSD || 0));
  var step = Math.max(10, Math.round(base) || 50);
  var num = function (v, label) { return h('input', { type: 'number', min: '1', step: '10', value: String(v), 'aria-label': label, style: 'width:100px' }); };
  var extra = num(step, 'Extra on ' + u.name + ' this month');
  var mine = num(Math.round(base + step), first + '’s new limit on each worker that isn’t theirs');
  var all = num(Math.round((D.otherLimitUSD || base) + step), 'The org’s new limit on each worker');
  var pick = 'month';
  var go_ = h('button', { class: 'btn go' });
  var left = u.workerBudgetUSD != null ? Math.max(0, u.workerBudgetUSD - (u.workerSpentUSD || 0)) : null;
  var alsoBudget = h('input', { type: 'checkbox' });
  var budgetText = h('span');
  var budgetBox = h('label', { class: 'toggle', hidden: true }, alsoBudget, budgetText);
  // What the chosen way adds to their room on this worker.
  var adds = function () {
    if (pick === 'month') return Number(extra.value) || 0;
    if (pick === 'mine') return Math.max(0, (Number(mine.value) || 0) - base);
    return Math.max(0, (Number(all.value) || 0) - base);
  };
  var sync = function () {
    go_.textContent = pick === 'month' ? 'Give ' + money(Number(extra.value) || 0) + ' more' : pick === 'mine' ? 'Save ' + first + '’s limit' : 'Raise it for everyone';
    var add = adds();
    var short = left != null && add > left;
    budgetBox.hidden = !short;
    if (short) budgetText.textContent = u.name + ' has ' + money(left) + ' of its ' + money(u.workerBudgetUSD) + ' budget left, so it pauses before ' + first + ' uses all of this. Also raise ' + u.name + '’s budget by ' + money(add - left) + '.';
  };
  var opt = function (key, title, desc, field) {
    var r = h('input', { type: 'radio', name: 'raise-how', value: key, checked: key === pick });
    r.onchange = function () { pick = key; sync(); };
    return h('label', { class: 'pick-opt' }, r, h('span', { class: 'stack', style: 'gap:4px;flex:1;min-width:0' },
      h('b', { style: 'font-weight:600', text: title }), h('span', { class: 'faint', style: 'font-size:13px', text: desc }), field));
  };
  [extra, mine, all].forEach(function (i) { i.oninput = sync; });
  var out = h('div', { 'aria-live': 'polite' });
  go_.onclick = function () {
    var restore = busy(go_, 'Saving…');
    var add = adds();
    var first_ = pick === 'month'
      ? api('POST', '/api/admin/people/other-extra', { slackUserId: p.slackUserId, workerId: u.workerId, amountUSD: Number(extra.value) })
      : pick === 'mine'
        ? api('POST', '/api/admin/people/other-limit', { slackUserId: p.slackUserId, limitUSD: Number(mine.value) })
        : api('POST', '/api/admin/rules', { patch: { otherPeopleLimitUSD: Number(all.value) } });
    first_.then(function (x) {
      if (x.ok === false || budgetBox.hidden || !alsoBudget.checked) return x;
      return api('POST', '/api/workers/' + encodeURIComponent(u.workerId) + '/update', { patch: { budgetUSDPerMonth: Math.ceil(u.workerBudgetUSD + add - left) } });
    }).then(function (x) {
      restore();
      if (x.ok === false) { fill(out, [msg(x)]); return; }
      close(); render();
    }, function (e) { restore(); fill(out, [msg({ ok: false, error: String((e && e.message) || e) })]); });
  };
  append(scrim, h('div', { class: 'dialog small', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'raise-title' },
    h('h2', { id: 'raise-title', text: 'Let ' + first + ' keep using ' + u.name + '?' }),
    h('p', { class: 'muted', style: 'font-size:13.5px', text: p.name + ' has used ' + money(u.spentUSD) + ' of a ' + money(u.limitUSD) + ' limit on ' + u.name + ' this month. It comes out of ' + u.name + '’s budget' + (left != null ? ', which has ' + money(left) + ' left.' : '.') }),
    h('div', { class: 'stack', role: 'radiogroup', 'aria-label': 'How', style: 'gap:8px' },
      opt('month', 'Extra for this month only', 'On ' + u.name + ' alone. It ends on the 1st.', h('span', { class: 'row', style: 'gap:6px;align-items:center' }, h('span', { class: 'faint', text: '+ $' }), extra)),
      opt('mine', 'Raise ' + first + '’s limit for good', 'On every worker that isn’t theirs. Everyone else stays on ' + (D.otherLimitUSD == null ? 'no limit' : money(D.otherLimitUSD)) + '.', h('span', { class: 'row', style: 'gap:6px;align-items:center' }, h('span', { class: 'faint', text: '$' }), mine, h('span', { class: 'faint', style: 'font-size:13px', text: 'a month, each worker' }))),
      opt('all', 'Raise the org’s limit', 'For everyone who doesn’t have their own.', h('span', { class: 'row', style: 'gap:6px;align-items:center' }, h('span', { class: 'faint', text: '$' }), all, h('span', { class: 'faint', style: 'font-size:13px', text: 'a month, each worker' })))),
    budgetBox, out,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn quiet', text: 'Cancel', onclick: close }), go_)));
  sync();
  document.body.appendChild(scrim);
  setTimeout(function () { extra.focus(); }, 0);
}

/// Everyone a limit has stopped this month, with the quick way through.
function stoppedStrip(people, D) {
  var hits = [];
  people.forEach(function (p) { (p.usedOnOthers || []).forEach(function (u) { if (u.stopped && p.slackUserId) hits.push({ p: p, u: u }); }); });
  if (!hits.length || state.viewAs) return null;
  return h('section', { class: 'stopped-strip', 'aria-labelledby': 'stopped' },
    h('h2', { id: 'stopped', class: 'section-title', text: hits.length === 1 ? 'Stopped by a limit' : plural(hits.length, 'stop', 'stops') + ' by a limit' }),
    hits.map(function (s) {
      var give = Math.max(10, Math.round((s.u.limitUSD || 0) - (s.u.extraUSD || 0)) || 50);
      var out = h('span', { 'aria-live': 'polite' });
      var quick = h('button', { class: 'btn go small', text: 'Give ' + money(give) + ' more this month' });
      quick.onclick = function () {
        var restore = busy(quick, 'Giving…');
        api('POST', '/api/admin/people/other-extra', { slackUserId: s.p.slackUserId, workerId: s.u.workerId, amountUSD: give }).then(function (x) {
          restore();
          if (x.ok === false) { fill(out, [msg(x)]); return; }
          render();
        });
      };
      return h('div', { class: 'stop-row' }, icon('alert', 18),
        h('div', { style: 'flex:1 1 320px;min-width:0' },
          h('div', { style: 'font-weight:600', text: s.p.name + ' is stopped on ' + s.u.name }),
          h('div', { style: 'font-size:13px', text: money(s.u.spentUSD) + ' used of the ' + money(s.u.limitUSD) + ' limit on a worker that isn’t theirs. ' + s.u.name + ' turns down their asks until the 1st.' })),
        h('div', { class: 'row', style: 'gap:8px' }, quick, h('button', { class: 'btn small', text: 'More choices', onclick: function () { raiseDialog(s.p, s.u, D); } })), out);
    }));
}

function personRows(p, everyone, D) {
  var manage = h('tr', { class: 'manage', hidden: true });
  var role = p.slackUserId ? roleSelect(ROLE_OF[p.role] || 'member', 'What ' + p.name + ' can do') : h('span', { class: 'role-static', title: ROLE_HELP[ROLE_OF[p.role]] || '', text: p.role });
  var out = h('div');
  if (p.slackUserId) {
    role.onchange = function () {
      api('POST', '/api/admin/people/role', { slackUserId: p.slackUserId, role: role.value }).then(function (x) {
        out.textContent = ''; out.appendChild(x.ok === false ? msg(x) : x.note ? msg({ ok: false, error: x.note }) : msg({}, p.name + ' can now: ' + ROLE_LABEL[x.role].toLowerCase() + '.'));
        if (x.ok !== false) manage.hidden = false;
      });
    };
  }
  var usedOthers = (p.usedOnOthers || []).map(function (u) { return u.name + ' ' + money(u.spentUSD) + spendSourcesText(u.bySource, u.spentUSD); });
  append(manage, h('td', { colspan: '5' }, h('div', { class: 'stack' },
    usedOthers.length ? h('span', { class: 'faint', style: 'font-size:13px', text: 'On others’ workers this month: ' + usedOthers.join(' · ') }) : null,
    h('div', { class: 'stack', style: 'gap:6px' }, h('span', { class: 'faint', text: 'Signed in on' }),
      p.devices.length ? h('ul', { class: 'devices' }, p.devices.map(function (d) {
        var li = h('li', null, h('span', { text: d.where }), h('span', { class: 'faint', text: d.lastUsedAt ? 'used ' + ago(d.lastUsedAt) : 'not used yet' }),
          h('button', { class: 'btn quiet small', text: 'Sign out', onclick: function () {
            api('POST', '/api/devices/' + encodeURIComponent(d.id) + '/signout').then(function (x) { if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else li.remove(); });
          } }));
        return li;
      })) : h('span', { class: 'muted', style: 'font-size:13px', text: 'Nowhere yet. They use Slack, or haven’t opened their invite.' })),
    p.slackUserId && p.slackUserId !== state.me.slackUserId ? h('div', null, h('button', { class: 'btn danger small', text: 'Sign ' + p.name + ' out everywhere', onclick: function () {
      if (!window.confirm('Sign ' + p.name + ' out of every device? Their workers keep running.')) return;
      api('POST', '/api/admin/people/signout', { slackUserId: p.slackUserId }).then(function (x) { out.textContent = ''; out.appendChild(msg(x, 'Signed out of ' + plural(x.count || 0, 'place', 'places') + '.')); });
    } })) : null,
    p.slackUserId && p.slackUserId !== state.me.slackUserId ? offboardBox(p, everyone, out) : null,
    out)));
  var where = p.devices.length ? p.devices.map(function (d) { return d.where.replace(/^overcli app: /, 'App: '); }).slice(0, 2).join(', ') + (p.devices.length > 2 ? ' +' + (p.devices.length - 2) : '') : 'Slack only';
  var stopped = (p.usedOnOthers || []).some(function (u) { return u.stopped; });
  var row = h('tr', stopped ? { class: 'row-stopped' } : null,
    h('td', null, h('div', { class: 'person-cell' }, avatar(p.slackUserId || '', p.name, 's'),
      h('div', { style: 'min-width:0' }, h('div', { style: 'font-weight:600', text: p.name }), h('div', { class: 'faint', style: 'font-size:12.5px', text: (p.slackUserId || 'No Slack account') + ' · ' + where }),
        p.asked ? h('div', { class: 'faint', style: 'font-size:12.5px', text: 'Asked ' + plural(p.asked, 'time', 'times') + ': ' + p.askedOf.slice(0, 3).join(', ') + (p.askedOf.length > 3 ? ' +' + (p.askedOf.length - 3) : '') + (p.lastSeen ? ' · ' + ago(p.lastSeen) : '') }) : null))),
    h('td', null, role),
    ownCell(p, D),
    othersCell(p, D),
    h('td', { style: 'text-align:right;white-space:nowrap' },
      p.slackUserId && p.slackUserId !== state.me.slackUserId ? h('button', { class: 'btn small quiet', text: 'View as', title: 'See the console as ' + p.name + ' does, read only', onclick: function () { viewAs({ id: p.slackUserId, name: p.name }); } }) : null,
      ' ', h('button', { class: 'btn small', text: 'Manage', onclick: function () { manage.hidden = !manage.hidden; } })));
  return [row, manage];
}

/// See the console as one person does: what they can see, read only.
/// Kept for this tab only; a reload is back to yourself.
function viewAs(who) {
  state.viewAs = who;
  api('GET', '/api/whoami').then(function (me) { state.me = me; go('today'); }, function () { state.viewAs = null; render(); });
}
function stopViewAs() {
  state.viewAs = null;
  api('GET', '/api/whoami').then(function (me) { state.me = me; go('people'); });
}
function viewAsBar() {
  return h('div', { class: 'viewas-bar', role: 'status' },
    icon('person', 16),
    h('span', { style: 'flex:1;min-width:0' }, 'Viewing as ', h('b', { text: state.viewAs.name }), ': what they see. Read only, so nothing can be changed.'),
    h('button', { class: 'btn small', text: 'Stop', onclick: stopViewAs }));
}

function inviteDialog() {
  var picked = null;
  var scrim = h('div', { class: 'scrim' });
  var close = function () { scrim.remove(); };
  scrim.onclick = function (e) { if (e.target === scrim) close(); };
  scrim.onkeydown = function (e) { if (e.key === 'Escape') close(); };
  var who = h('input', { type: 'text', placeholder: 'Find someone in Slack, or type their name', 'aria-label': 'Who', autocomplete: 'off' });
  var slackId = h('input', { type: 'text', placeholder: 'Slack member ID, e.g. U012AB3CD (optional)', 'aria-label': 'Slack member ID' });
  var email = h('input', { type: 'text', placeholder: 'Email, for someone not in Slack yet (optional)', 'aria-label': 'Email' });
  var manual = h('div', { class: 'stack', style: 'gap:8px' }, slackId, email);
  var results = h('div', { class: 'picker', hidden: true, role: 'listbox', 'aria-label': 'People in Slack' });
  var chosen = h('div', { class: 'faint', hidden: true });
  var timer = null;
  var search = function () {
    api('GET', '/api/admin/slack-people?q=' + encodeURIComponent(who.value)).then(function (x) {
      results.textContent = '';
      if (x.ok === false || !x.slack) { results.hidden = true; return; }
      manual.hidden = true;
      results.hidden = !x.people.length;
      x.people.forEach(function (sp) {
        results.appendChild(h('button', { type: 'button', role: 'option', onclick: function () {
          picked = sp; who.value = sp.name; results.hidden = true;
          chosen.textContent = 'Slack: @' + sp.handle + ' (' + sp.id + '). The invite goes to their DMs.'; chosen.hidden = false;
        } }, avatar(sp.id, sp.name, 's'), h('span', null, h('b', { style: 'font-weight:600', text: sp.name + ' ' }), h('span', { class: 'faint', text: '@' + sp.handle + (sp.title ? ', ' + sp.title : '') }))));
      });
    });
  };
  who.oninput = function () { picked = null; chosen.textContent = ''; chosen.hidden = true; clearTimeout(timer); timer = setTimeout(search, 200); };
  search();
  var role = 'hirer';
  var allowance = h('input', { type: 'number', min: '0', step: '10', placeholder: 'Org default', style: 'width:130px', 'aria-label': 'Monthly allowance' });
  var roles = h('div', { class: 'roles-pick', role: 'radiogroup', 'aria-label': 'What they can do' }, ['member', 'hirer', 'approver', 'admin'].map(function (r) {
    var input = h('input', { type: 'radio', name: 'invite-role', value: r, checked: r === role });
    input.onchange = function () { role = r; };
    return h('label', null, input, h('span', null, h('b', { style: 'font-weight:600', text: ROLE_LABEL[r] }), h('span', { class: 'faint', style: 'display:block;font-size:13px', text: ROLE_HELP[r] })));
  }));
  var out = h('div');
  var send = h('button', { class: 'btn go', text: 'Send invite' });
  send.onclick = function () {
    var name = who.value.trim();
    if (!name) { who.focus(); return; }
    var body = { name: name, role: role };
    if (picked) body.slackUserId = picked.id;
    else { if (slackId.value.trim()) body.slackUserId = slackId.value.trim(); if (email.value.trim()) body.email = email.value.trim(); }
    if (allowance.value !== '') body.allowanceUSD = Number(allowance.value);
    var restore = busy(send, 'Sending…');
    api('POST', '/api/admin/invites', body).then(function (x) {
      restore(); out.textContent = '';
      if (x.ok === false) { out.appendChild(msg(x)); return; }
      out.appendChild(x.sentInSlack ? msg({}, 'Sent. ' + name + ' has a link in their Slack DMs.') : linkBox(x.link, 'Send ' + name + ' this link. It signs them in once and works for a week.'));
      who.value = ''; slackId.value = ''; email.value = ''; picked = null; chosen.textContent = ''; chosen.hidden = true;
    });
  };
  append(scrim, h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'inv-title' },
    h('div', null, h('h2', { id: 'inv-title', text: 'Invite someone to ' + state.me.org }),
      h('p', { class: 'muted', text: 'They get a one-time link that signs them in. It works for a week.' })),
    h('label', { class: 'field' }, 'Who', who), results, chosen, manual,
    h('div', { class: 'stack', style: 'gap:8px' }, h('span', { class: 'faint', text: 'What they can do' }), roles),
    h('div', { class: 'row' }, h('span', { class: 'faint', text: 'Monthly allowance (USD)' }), allowance),
    out,
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn quiet', text: 'Close', onclick: close }), send)));
  document.body.appendChild(scrim);
  setTimeout(function () { who.focus(); }, 0);
}

