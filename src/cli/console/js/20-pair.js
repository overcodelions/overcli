// ---- pair (the overcli app asks to sign in) ---------------------------

function renderPair(code) {
  var left = h('section', { class: 'solo-left' }, h('div', { class: 'row', style: 'gap:12px' }, brandMark(44), h('span', { class: 'serif', style: 'font-size:20px', text: 'overgo' })));
  var right = h('section', { class: 'solo-right' });
  app.appendChild(h('div', { class: 'solo' }, left, right));
  if (!token()) {
    append(left, [h('h1', { text: 'Sign in here first' }), h('p', { class: 'lead', text: 'The overcli app asked to sign in as you. Open your invite link in this browser first (or sign in with a token), then come back to this page.' })]);
    fetch('/api/sso').then(function (r) { return r.json(); }).then(function (st) {
      if (st.enabled) left.appendChild(h('div', { style: 'max-width:360px' }, ssoButton(st, '/pair?code=' + encodeURIComponent(code))));
    }).catch(function () {});
    var t = h('input', { type: 'text', class: 'secret', placeholder: 'ocli_…', 'aria-label': 'Access token', autocomplete: 'off', 'data-1p-ignore': true });
    right.appendChild(h('div', { class: 'stack' }, h('label', { class: 'field' }, 'Already have a token?', t),
      h('button', { class: 'btn go', text: 'Sign in', onclick: function () { if (t.value.trim()) { store(TOKEN_KEY, t.value.trim()); location.reload(); } } })));
    return;
  }
  api('GET', '/api/pair/' + encodeURIComponent(code)).then(function (info) {
    if (info.ok === false) {
      append(left, [h('h1', { text: 'That code didn’t work' }), h('p', { class: 'lead', text: info.error + ' Start again from the overcli app.' })]);
      return;
    }
    return api('GET', '/api/whoami').then(function (me) {
      var out = h('div');
      var allow = h('button', { class: 'btn go', style: 'min-height:42px;font-size:14px', text: 'Allow' });
      var deny = h('button', { class: 'btn', style: 'min-height:42px', text: 'Don’t allow' });
      var decide = function (yes) {
        return function () {
          allow.disabled = deny.disabled = true;
          api('POST', '/api/pair/' + encodeURIComponent(code), { allow: yes }).then(function (x) {
            out.textContent = '';
            out.appendChild(x.ok === false ? msg(x) : msg({}, yes ? 'Done. The overcli app is signed in as you. You can close this tab.' : 'Refused. The app was not signed in.'));
          });
        };
      };
      allow.onclick = decide(true); deny.onclick = decide(false);
      append(left, [
        h('h1', { text: 'Sign the overcli app in to ' + info.org + '?' }),
        h('p', { class: 'lead', text: info.device + ' asked to sign in as ' + me.name + '. Allow it only if you just pressed Sign in there and it shows this code.' }),
        h('div', { class: 'bigcode', 'aria-label': 'Code ' + code }, code.split('').map(function (ch) { return h('span', { class: ch === '-' ? 'dash' : '', text: ch }); })),
        h('div', { class: 'row' }, allow, deny), out]);
      right.appendChild(h('div', { class: 'stack' },
        h('h2', { class: 'faint', style: 'font-size:13px', text: 'What it can do' }),
        h('p', { class: 'muted', text: 'Everything you can do here, from the app: see your workers and their work, and publish workers you build there to ' + info.org + '. It gets its own sign-in, listed under your name on People, so it can be signed out on its own.' })));
    });
  });
}

