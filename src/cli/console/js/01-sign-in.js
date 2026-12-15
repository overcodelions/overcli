// ---- sign in ---------------------------------------------------------

function renderLogin() {
  // A plain text field drawn as dots: a password field makes the browser
  // offer to save a "login" that is really an API token.
  var input = h('input', { type: 'text', class: 'secret', placeholder: 'ocli_…', autocomplete: 'off', spellcheck: 'false', 'data-1p-ignore': true, 'data-lpignore': 'true', 'aria-label': 'Access token' });
  var err = h('div');
  function submit() {
    var t = input.value.trim(); if (!t) return;
    store(TOKEN_KEY, t);
    api('GET', '/api/whoami').then(function (me) { state.me = me; return Promise.all([api('GET', '/api/workers').then(null, function () {}), loadDirectory()]); }).then(function () { render(); })
      .catch(function () { err.textContent = ''; err.appendChild(h('div', { class: 'msg err', text: 'That token was not accepted. Check it was copied whole, or ask your admin for a new one.' })); });
  }
  input.onkeydown = function (e) { if (e.key === 'Enter') submit(); };
  setTimeout(function () { input.focus(); }, 0);
  var lead = h('p', { class: 'muted', text: 'Open the sign-in link overgo sent you in Slack. Lost it, or in a new browser? Type /overgo join in Slack for a fresh one, or ask your admin to invite you again.' });
  var ssoSlot = h('div');
  var tokenBox = h('details', null, h('summary', { class: 'faint', text: 'Sign in with an access token instead' }),
    h('div', { class: 'stack', style: 'margin-top:10px' }, input, err, h('button', { class: 'btn go', onclick: submit, text: 'Sign in' })));
  // With company sign-in on, that is the way in.
  fetch('/api/sso').then(function (r) { return r.json(); }).then(function (st) {
    if (!st.enabled) return;
    ssoSlot.appendChild(ssoButton(st, '/'));
    lead.textContent = st.required ? 'Sign in with your company account.' : 'Sign in with your company account, or open the sign-in link overgo sent you in Slack.';
  }).catch(function () {});
  return h('div', { class: 'login-wrap' }, h('div', { class: 'login panel stack' },
    brandMark(48, 'mark'),
    h('div', { class: 'row', style: 'gap:10px' }, h('h1', { class: 'page-title', text: 'Your org’s workers' }), h('span', { class: 'alpha', text: 'alpha' })),
    lead, ssoSlot, tokenBox));
}

function ssoButton(st, next) {
  return h('a', { class: 'btn go', style: 'min-height:42px;justify-content:center', href: '/sso/start?next=' + encodeURIComponent(next), text: 'Sign in with ' + st.provider });
}

/// Back from the identity provider with a one-time code: swap it for this
/// browser's sign-in, then go where the person was headed.
function renderSsoDone() {
  var q = new URLSearchParams(location.search);
  var box = h('div', { class: 'login panel stack' }, brandMark(48, 'mark'));
  app.appendChild(h('div', { class: 'login-wrap' }, box));
  if (q.get('error')) {
    append(box, [h('h1', { class: 'page-title', text: 'Sign-in didn’t work' }), h('p', { class: 'muted', text: q.get('error') }),
      h('a', { class: 'btn go', href: '/sso/start?next=%2F', text: 'Try again' })]);
    return;
  }
  box.appendChild(thinking('Signing you in…'));
  fetch('/api/sso/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: q.get('code') || '' }) })
    .then(function (r) { return r.json(); })
    .then(function (x) {
      if (x.ok === false) { box.lastChild.remove(); append(box, [h('p', { class: 'msg err', role: 'alert', text: x.error }), h('a', { class: 'btn go', href: '/sso/start?next=%2F', text: 'Try again' })]); return; }
      store(TOKEN_KEY, x.token);
      state.me = null;
      location.replace(afterSignIn(q.get('next')));
    });
}

/// Where a sign-in goes next: back to pairing a device, or home. Built here
/// from those two, never the address as given: anyone can write a link to
/// this page, and a browser reads "/\evil.example" as another site.
function afterSignIn(next) {
  var pair = /^\/pair\?code=([A-Za-z0-9-]+)$/.exec(next || '');
  return pair ? '/pair?code=' + encodeURIComponent(pair[1]) : '/';
}

