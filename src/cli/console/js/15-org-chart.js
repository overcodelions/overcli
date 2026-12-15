// ---- org chart -------------------------------------------------------

function viewChart() {
  return Promise.all([api('GET', '/api/chart'), api('GET', '/api/workers')]).then(function (r) {
    var branches = r[0], byId = {};
    r[1].forEach(function (w) { byId[w.id] = w; });
    if (!branches.length) return [head('Org chart'), emptyState('No workers you can see yet.', null, hireButton())];
    var card = function (w) {
      var full = byId[w.id] || w;
      return h('button', { class: 'panel card' + (full.enabled === false ? ' paused' : ''), onclick: function () { openWorker(w.id); } },
        avatar(w.id, w.name, 'l'),
        h('span', { class: 'card-name', text: w.name }),
        full.tagline ? h('span', { class: 'card-tag', text: full.tagline }) : null,
        h('span', { class: 'row' },
          full.waiting ? h('span', { class: 'tag need', text: full.waiting + ' waiting' }) : null,
          full.enabled === false ? h('span', { class: 'tag', text: 'Paused' }) : h('span', { class: 'tag', text: VIS[full.visibility || 'private'] })));
    };
    var kids = function (nodes) {
      if (!nodes.length) return null;
      return [h('div', { class: 'stem' }), h('div', { class: 'kids' }, nodes.map(function (n, i) {
        var bar = nodes.length > 1 ? h('span', { class: 'bar', style: 'left:' + (i === 0 ? '50%' : '0') + ';right:' + (i === nodes.length - 1 ? '50%' : '0') }) : null;
        return h('div', { class: 'kid' }, bar, card(n.worker), kids(n.reports));
      }))];
    };
    return [head('Org chart', plural(r[1].length, 'worker', 'workers') + ' you can see, under the person each branch answers to. A question climbs this tree before it reaches a person.'),
      h('div', { class: 'chart' }, branches.map(function (b) {
        return h('section', { class: 'branch' },
          h('div', { class: 'person' + (b.manager ? '' : ' none') },
            b.manager ? h('span', { class: 'avatar s person' }, icon('person', 15)) : null,
            h('span', { class: 'person-name', text: b.manager || 'Not managed yet' })),
          kids(b.roots));
      }))];
  });
}

