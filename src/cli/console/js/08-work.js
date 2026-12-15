// ---- work ------------------------------------------------------------

function viewWork() {
  return Promise.all([api('GET', '/api/work?days=14' + (state.workMine ? '&mine=1' : '')), api('GET', '/api/team-tasks')]).then(function (r) {
    var items = r[0], tasks = r[1].filter(function (t) { return t.status !== 'done' && t.status !== 'cancelled'; });
    var filters = h('div', { class: 'row', role: 'group', 'aria-label': 'Whose work' },
      h('button', { class: 'chip', 'aria-pressed': state.workMine ? 'true' : 'false', text: 'From my workers', onclick: function () { go('work', { workMine: true }); } }),
      h('button', { class: 'chip', 'aria-pressed': state.workMine ? 'false' : 'true', text: 'Everything I can see', onclick: function () { go('work', { workMine: false }); } }));
    var groups = [], last = null;
    items.forEach(function (d) { var l = dayLabel(d.at); if (l !== last) { groups.push({ label: l, items: [] }); last = l; } groups[groups.length - 1].items.push(d); });
    return [head('Work', 'What workers delivered in the last two weeks, newest first. Read anything, and say whether it was useful.'), filters,
      tasks.length ? h('section', { class: 'stack' }, h('h2', { class: 'section-title', text: 'Team tasks in progress' }), tasks.map(teamTaskCard)) : null,
      groups.length ? groups.map(function (g) {
        return h('section', { class: 'stack', style: 'gap:10px' }, h('h2', { class: 'section-title', text: g.label }),
          h('div', { class: 'panel list' }, g.items.map(function (d) { return workItem(d, { showManager: !state.workMine }); })));
      }) : emptyState('Nothing delivered in the last two weeks.', state.workMine ? 'Try everything you can see.' : null)];
  });
}

