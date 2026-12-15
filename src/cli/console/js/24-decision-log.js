// ---- decision log ------------------------------------------------------

function viewLog() {
  var q = h('input', { type: 'search', placeholder: 'A person, a worker, “approved”…', 'aria-label': 'Search the decision log' });
  var from = h('input', { type: 'date', 'aria-label': 'From' });
  var to = h('input', { type: 'date', 'aria-label': 'To' });
  var list = h('div', { 'aria-live': 'polite' });
  var params = function () {
    var p = new URLSearchParams();
    if (q.value.trim()) p.set('q', q.value.trim());
    if (from.value) p.set('from', String(new Date(from.value + 'T00:00:00').getTime()));
    if (to.value) p.set('to', String(new Date(to.value + 'T00:00:00').getTime() + 86400000));
    p.set('limit', '500');
    return p.toString();
  };
  var load = function () {
    list.textContent = ''; list.appendChild(thinking('Searching…'));
    api('GET', '/api/admin/audit?' + params()).then(function (au) {
      list.textContent = '';
      if (au.ok === false) { list.appendChild(msg(au)); return; }
      if (!au.entries.length) { list.appendChild(h('p', { class: 'muted', text: 'No decisions match.' })); return; }
      append(list, [h('p', { class: 'faint', text: au.total > au.entries.length ? 'Showing the newest ' + au.entries.length + ' of ' + au.total + '. Download them all below.' : plural(au.total, 'decision', 'decisions') + '.' }),
        h('ol', { class: 'log' }, au.entries.map(function (e) {
          return h('li', null, h('span', { class: 'faint', text: new Date(e.at).toLocaleString() }), h('span', null, h('b', { style: 'font-weight:600', text: e.by + ' ' }), e.what.charAt(0).toLowerCase() + e.what.slice(1)));
        }))]);
    });
  };
  var timer = null;
  q.oninput = function () { clearTimeout(timer); timer = setTimeout(load, 300); };
  from.onchange = load; to.onchange = load;
  var download = h('button', { class: 'btn', text: 'Download CSV' });
  download.onclick = function () {
    var restore = busy(download, 'Preparing…');
    fetch('/api/admin/audit.csv?' + params(), { headers: { Authorization: 'Bearer ' + token() } }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    }).then(function (blob) {
      var a = h('a', { href: URL.createObjectURL(blob), download: 'decision-log.csv' });
      document.body.appendChild(a); a.click(); a.remove();
      restore();
    }, function () { restore(); list.prepend(msg({ ok: false, error: 'The download did not work. Try again.' })); });
  };
  load();
  return Promise.resolve([head('Decision log', 'Every hire, approval, promotion, rule change and offboarding, and who made it.', h('button', { class: 'btn', text: 'Back to Activity', onclick: function () { go('admin'); } })),
    h('section', { class: 'panel pad stack' }, h('div', { class: 'row' }, h('span', { style: 'flex:1 1 260px' }, q), from, to, download), list)]);
}

