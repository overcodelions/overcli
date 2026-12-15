// ---- admin -----------------------------------------------------------

function viewAdmin() {
  return Promise.all([api('GET', '/api/admin/health'), api('GET', '/api/admin/people'), api('GET', '/api/admin/audit'), api('GET', '/api/admin/fleet')]).then(function (r) {
    var hl = r[0], ppl = r[1], au = r[2], fl = r[3];
    if (hl.ok === false) return [msg(hl)];
    var total = hl.spend.spentUSD || 0;
    return [head('Activity', 'Whether everything is running, what the workers cost, and every decision people made.', null, hl.org.name || 'Your org'),
      h('section', { class: 'health', 'aria-label': 'Health' }, hl.items.map(function (it) {
        return h('div', { class: 'panel' }, h('span', { class: 'h' }, h('span', { class: 'light' + (it.ok === true ? ' ok' : it.ok === false ? ' bad' : '') }), it.name), h('span', { class: 'faint', text: it.detail }));
      })),
      card('sp', 'Spend this month', h('span', { class: 'big', style: 'font-size:20px;font-family:var(--sans);font-weight:700', text: money(total) + (hl.spend.orgBudgetUSD ? ' of ' + money(hl.spend.orgBudgetUSD) : '') }), [
        hl.spend.orgBudgetUSD ? h('div', { class: 'meter' + (total / hl.spend.orgBudgetUSD >= 0.85 ? ' high' : ''), role: 'img', 'aria-label': Math.round((total / hl.spend.orgBudgetUSD) * 100) + '% of the org budget' },
          h('span', { style: 'width:' + Math.min(100, (total / hl.spend.orgBudgetUSD) * 100).toFixed(0) + '%' })) : null,
        spendBars('By manager', hl.spend.byManager, total),
        hl.spend.byTeam.length ? spendBars('By team', hl.spend.byTeam, total) : null]),
      fl.ok !== false && fl.servers.length ? fleetPanel(fl.servers) : null,
      card('lg', 'Recent decisions', h('button', { class: 'linkish', text: 'Search and export', onclick: function () { go('log'); } }),
        au.ok === false ? msg(au) : au.entries.length ? h('ol', { class: 'log' }, au.entries.map(function (e) {
          return h('li', null, h('span', { class: 'faint', text: ago(e.at) }), h('span', null, h('b', { style: 'font-weight:600', text: e.by + ' ' }), e.what.charAt(0).toLowerCase() + e.what.slice(1)));
        })) : h('p', { class: 'muted', text: 'Nothing decided yet.' }))];
  });
}


