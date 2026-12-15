// ---- join (an invite link) ---------------------------------------------

function renderJoin(code) {
  var left = h('section', { class: 'solo-left' }, h('div', { class: 'row', style: 'gap:12px' }, brandMark(44), h('span', { class: 'serif', style: 'font-size:20px', text: 'overgo' })), thinking('Opening your invite…'));
  var right = h('section', { class: 'solo-right', 'aria-label': 'Where you’ll use it' });
  app.appendChild(h('div', { class: 'solo' }, left, right));
  fetch('/api/join/' + encodeURIComponent(code)).then(function (r) { return r.json(); }).then(function (info) {
    left.lastChild.remove();
    if (info.ok === false) {
      append(left, [h('h1', { text: 'This invite can’t be used' }), h('p', { class: 'lead', text: info.error }),
        token() ? h('div', null, h('a', { class: 'btn go', href: '/', text: 'Go to the console' })) : null]);
      right.appendChild(h('p', { class: 'muted', text: 'Invites work once and for a week. Whoever invited you can send a new one from People, or you can type /overgo join in Slack.' }));
      return;
    }
    document.title = 'Join ' + info.org + ' — overgo';
    var out = h('div');
    if (info.ssoRequired && !info.setup) {
      append(left, [h('h1', { text: info.invitedBy + ' invited you to ' + info.org + '\u2019s workers' }),
        h('p', { class: 'lead', text: info.org + ' signs in with its company account. Sign in, and your invite applies.' }),
        h('div', { style: 'max-width:360px' }, ssoButton({ provider: info.ssoProvider || 'your company account' }, '/'))]);
      return;
    }
    var join = h('button', { class: 'btn go', style: 'min-height:42px;font-size:14px', text: info.setup ? 'Sign in as the first admin' : 'Join ' + info.org + ' as ' + info.name });
    join.onclick = function () {
      var restore = busy(join, 'Joining…');
      fetch('/api/join/' + encodeURIComponent(code), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'Browser' }) })
        .then(function (r) { return r.json(); })
        .then(function (x) {
          if (x.ok === false) { restore(); out.textContent = ''; out.appendChild(msg(x)); return; }
          store(TOKEN_KEY, x.token);
          history.replaceState(null, '', '/');
          state.me = null;
          joined(right, info.org);
          join.remove();
          out.textContent = ''; out.appendChild(msg({}, 'You’re in. Pick where you’ll use it.'));
        });
    };
    append(left, [
      h('h1', { text: info.setup ? 'You\u2019re setting up ' + info.org + '\u2019s workers' : info.invitedBy + ' invited you to ' + info.org + '\u2019s workers' }),
      h('p', { class: 'lead', text: info.setup
        ? 'This link makes you the first admin. Next, invite your team from People: overgo sends each person a link like this one in Slack.'
        : 'AI workers that research, write and keep an eye on things for the team. You\u2019ll be able to ' + info.roleText + (info.allowanceUSD ? ', up to $' + info.allowanceUSD + ' a month' : '') + '.' }),
      h('div', { class: 'stack', style: 'max-width:440px;gap:10px' }, join,
        h('span', { class: 'faint', text: (info.setup ? 'This link' : 'This invite is for ' + info.name + ' and') + ' works once, until ' + new Date(info.expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long' }) + '.' })),
      out]);
    right.appendChild(h('h2', { class: 'faint', style: 'font-size:13px', text: 'After you join, you choose where to use it' }));
    right.appendChild(placesGrid(info.org, false));
  });
}

function placesGrid(org, live) {
  var base = location.origin.replace('//0.0.0.0', '//localhost');
  var place = function (title, text, cta, onclick) {
    return h('button', { type: 'button', class: 'place', onclick: live ? onclick : null, disabled: !live }, h('b', { text: title }), h('span', { class: 'muted', style: 'font-size:13.5px', text: text }), h('span', { class: 'cta', text: cta }));
  };
  var appText = h('div');
  return h('div', { class: 'stack' }, h('div', { class: 'places' },
    place('This browser', 'The console: what needs you, what came in, your workers.', 'Open the console', function () { location.href = '/'; }),
    place('The overcli app', 'Sign the app in, then publish workers you build there to ' + org + '.', 'Show me how', function () {
      appText.textContent = '';
      appText.appendChild(linkBox(base, 'In the overcli app: Settings, Your org. Paste this address and press Sign in, then confirm the code it shows.'));
    }),
    place('Claude or Codex', 'Add ' + org + '’s workers as tools: “what’s waiting on me?”', 'Show me how', function () { state.tab = 'connect'; location.href = '/'; store('overcli-org-open', 'connect'); }),
    place('Just Slack', 'Nothing to install. Questions arrive as DMs; /worker and /hire work anywhere.', 'Done', function () { appText.textContent = ''; appText.appendChild(msg({}, 'All set. You can close this tab.')); })),
    appText);
}

function joined(right, org) {
  right.textContent = '';
  right.appendChild(h('h2', { class: 'faint', style: 'font-size:13px', text: 'Where will you use it?' }));
  right.appendChild(placesGrid(org, true));
}

