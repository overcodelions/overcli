// ---- org history -------------------------------------------------------
// Every change to the org as a commit: who, what, the difference, the org
// as it was then as a file, and its rules or handbook put back.

/// A commit's difference, a block per file: what it is in plain words,
/// lines added in green and taken out in red, git's own headers left out.
function historyDiff(diff, files) {
  var KIND = { workers: 'Worker', teams: 'Team', processes: 'Process' };
  var SETUP_NAME = { 'setup/rules.json': 'Rules', 'setup/handbook.md': 'Handbook', 'setup/tools.json': 'Tools', 'setup/repos.json': 'Repos', 'setup/workspaces.json': 'Workspaces', 'setup/databases.json': 'Databases', 'setup/apis.json': 'APIs', 'org.json': 'The org' };
  var title = function (path) {
    if (SETUP_NAME[path]) return SETUP_NAME[path];
    var m = /^(workers|teams|processes)\/(.+)--[A-Za-z0-9_-]+\.(yaml|json)$/.exec(path);
    if (!m) return path;
    return KIND[m[1]] + ' ' + m[2] + (m[1] === 'workers' ? (m[3] === 'json' ? ' · trust, manager and who it reports to' : ' · job, tools and notes') : '');
  };
  var changeOf = {};
  (files || []).forEach(function (f) { changeOf[f.path] = f.change; });
  var parts = (diff || '').split(/^diff --git /m).filter(function (p) { return p.trim(); });
  if (!parts.length) return h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: 'No text changed.' });
  return h('div', { class: 'stack', style: 'gap:8px' }, parts.map(function (part, i) {
    var lines = part.split('\n');
    var path = (/ b\/(.+)$/.exec(lines[0]) || [])[1] || lines[0];
    var add = 0, del = 0;
    var body = [];
    lines.slice(1).forEach(function (l) {
      if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename from|rename to|\\ No newline)/.test(l)) return;
      if (l.indexOf('@@') === 0) { if (body.length) body.push(h('div', { class: 'faint', style: 'padding:2px 10px;font-size:11px', text: '⋯' })); return; }
      var sign = l.charAt(0);
      if (sign === '+') add++; else if (sign === '-') del++;
      body.push(h('div', { style: 'padding:0 10px;white-space:pre-wrap;overflow-wrap:anywhere;' + (sign === '+' ? 'background:rgba(46,160,67,.2)' : sign === '-' ? 'background:rgba(248,81,73,.2)' : 'opacity:.75'), text: (sign === '+' ? '+ ' : sign === '-' ? '− ' : '  ') + l.slice(1) }));
    });
    return h('details', { open: i < 3, style: 'border:1px solid rgba(127,127,127,.25);border-radius:8px;overflow:hidden' },
      h('summary', { style: 'padding:8px 10px;cursor:pointer;font-size:13px' }, h('b', { style: 'font-weight:600', text: title(path) }),
        h('span', { class: 'faint', style: 'font-size:12.5px', text: ' · ' + (changeOf[path] || 'changed') + (add || del ? ' · ' + add + ' added, ' + del + ' removed' : '') })),
      h('div', { style: 'font-family:var(--mono, monospace);font-size:12px;line-height:1.55;max-height:360px;overflow:auto;padding:4px 0' }, body));
  }));
}

function viewOrgHistory() {
  var PAGE = 50, offset = 0;
  var list = h('div', { 'aria-live': 'polite' }, thinking('Loading…'));
  var status = h('p', { class: 'faint', style: 'font-size:13px;margin:0' });
  var out = h('div', { 'aria-live': 'polite' });
  var range = h('span', { class: 'faint', style: 'font-size:12.5px' });
  var prev = h('button', { class: 'btn small', text: 'Newer' });
  var next = h('button', { class: 'btn small', text: 'Older' });
  var detail = function (e, slot) {
    fill(slot, thinking('Loading what changed…'));
    api('GET', '/api/admin/history/' + e.hash).then(function (x) {
      if (x.ok === false) { fill(slot, msg(x)); return; }
      var result = h('div', { 'aria-live': 'polite' });
      var download = h('button', { class: 'btn small', text: 'Download the org as it was' });
      download.onclick = function () {
        var restore = busy(download, 'Preparing…');
        api('GET', '/api/admin/history/' + e.hash + '/export').then(function (r) {
          restore();
          if (r.ok === false) { fill(result, msg(r)); return; }
          var a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(r.bundle, null, 2)], { type: 'application/json' })), download: r.filename });
          document.body.appendChild(a); a.click(); a.remove();
          fill(result, msg(r, 'Downloaded ' + r.filename + '. It is an org file: Setup → Move org on any server brings it in. No keys or journals are in it.'));
        });
      };
      var put = function (part, label, were) {
        var b = h('button', { class: 'btn small quiet', text: 'Put ' + label + ' back…' });
        b.onclick = function () {
          var restore = busy(b, 'Checking…');
          api('POST', '/api/admin/history/' + e.hash + '/restore', { part: part, dryRun: true }).then(function (d) {
            restore();
            if (d.ok === false) { fill(result, msg(d)); return; }
            if (!d.changes.length) { fill(result, msg(d, 'Already the same as then. Nothing to put back.')); return; }
            if (!window.confirm('Put ' + label + ' back to how ' + were + ' on ' + new Date(e.at).toLocaleString() + '? This changes: ' + d.changes.join(', ') + '. How it is today stays in the history.')) return;
            var again = busy(b, 'Putting back…');
            api('POST', '/api/admin/history/' + e.hash + '/restore', { part: part }).then(function (r) {
              again();
              fill(result, msg(r, 'Done. Changed: ' + (r.changes || []).join(', ') + '.'));
            });
          });
        };
        return b;
      };
      fill(slot, h('div', { class: 'stack', style: 'gap:10px' },
        historyDiff(x.diff, x.entry.files),
        x.cut ? h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: 'The difference is long: this is the start of it.' }) : null,
        h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, download, put('rules', 'the rules', 'they were'), put('handbook', 'the handbook', 'it was')),
        h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: 'A worker goes back from its own History tab.' }),
        result));
    });
  };
  // Backup: a copy of every commit in a repository somewhere else.
  var bkState = h('p', { style: 'font-size:13.5px;margin:0' });
  var bkOut = h('div', { 'aria-live': 'polite' });
  var bkUrl = h('input', { type: 'url', placeholder: 'https://host/owner/repository.git', 'aria-label': 'Repository address', autocomplete: 'off', style: 'flex:2 1 320px' });
  var bkUser = h('input', { type: 'text', placeholder: 'Name (optional)', 'aria-label': 'Sign-in name', autocomplete: 'off', style: 'flex:0 1 150px' });
  var bkToken = h('input', { type: 'password', placeholder: 'Token that can write to it', 'aria-label': 'Token', autocomplete: 'off', 'data-1p-ignore': 'true', 'data-lpignore': 'true', style: 'flex:1 1 220px' });
  var bkSave = h('button', { class: 'btn go', text: 'Save and push' });
  var bkPush = h('button', { class: 'btn small', text: 'Push now' });
  var bkStop = h('button', { class: 'btn small quiet', text: 'Stop backing up…' });
  var pushed = function (r, done) { return msg(r, r.pushed ? done : 'Saved, but the push didn’t go through. ' + (r.why || '') + ' It is tried again within ten minutes and at the next change.'); };
  var drawBackup = function (b) {
    bkState.textContent = !b.set ? 'Not backed up. The history is on this server’s disk only: a copy somewhere else is what survives losing it.'
      : 'Backed up to ' + b.url + '.' + (b.at ? (b.ok ? ' Last pushed ' + ago(b.at) + '.' : ' The last push failed ' + ago(b.at) + ': ' + (b.why || '') + ' It is tried again within ten minutes.') : ' Not pushed yet since the server started.');
    bkPush.hidden = !b.set; bkStop.hidden = !b.set;
    bkSave.textContent = b.set ? 'Change and push' : 'Save and push';
    if (b.set && !bkUrl.value) bkUrl.value = b.url;
  };
  bkSave.onclick = function () {
    if (!bkUrl.value.trim()) { bkUrl.focus(); return; }
    var restore = busy(bkSave, 'Pushing…');
    api('POST', '/api/admin/history/backup', { url: bkUrl.value, username: bkUser.value, token: bkToken.value }).then(function (r) {
      restore();
      fill(bkOut, r.ok === false ? msg(r) : pushed(r, 'Saved and pushed. Every change goes there from now on.'));
      if (r.ok !== false) { bkToken.value = ''; load(); }
    });
  };
  bkPush.onclick = function () {
    var restore = busy(bkPush, 'Pushing…');
    api('POST', '/api/admin/history/backup/push', {}).then(function (r) {
      restore();
      fill(bkOut, r.ok === false ? msg(r) : pushed(r, 'Pushed.'));
      if (r.ok !== false) load();
    });
  };
  bkStop.onclick = function () {
    if (!window.confirm('Stop backing up the org’s history? The address and token are forgotten here. What was already pushed stays where it is.')) return;
    var restore = busy(bkStop, 'Stopping…');
    api('POST', '/api/admin/history/backup/remove', {}).then(function (r) {
      restore();
      fill(bkOut, msg(r, 'Stopped. Nothing more is pushed.'));
      if (r.ok !== false) { bkUrl.value = ''; load(); }
    });
  };
  var backupBox = card('ohbackup', 'Backup', null, [h('div', { class: 'stack', style: 'gap:10px' }, bkState,
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, bkUrl, bkUser, bkToken),
    h('p', { class: 'faint', style: 'font-size:12.5px;margin:0', text: 'An empty private repository, by its https address, and a token that can write to that one repository. The token is kept in this server’s secrets store and is never part of what is pushed. Leave the token blank to keep the one already saved for that host. Keep the repository private: it holds every worker’s job and notes.' }),
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' }, bkSave, bkPush, bkStop), bkOut)]);
  var draw = function (x) {
    status.textContent = x.keeping === false ? 'History is off on this server: git couldn’t be run. The server’s log says why.'
      : x.failing ? 'The last save didn’t go through. It is tried again at the next change, and the server’s log says why.'
      : 'Each change is committed to a git repository on this server (org-history, beside its data).';
    drawBackup(x.backup || {});
    if (!x.entries.length) { fill(list, h('p', { class: 'muted', text: 'Nothing kept yet. The first version is saved a moment after the server starts.' })); }
    else fill(list, x.entries.map(function (e) {
      var slot = h('div');
      var shown = false;
      var toggle = h('button', { class: 'linkish', style: 'font-size:13px', text: plural(e.files.length, 'file', 'files') + ' · show' });
      toggle.onclick = function () {
        shown = !shown;
        toggle.textContent = plural(e.files.length, 'file', 'files') + (shown ? ' · hide' : ' · show');
        if (shown) detail(e, slot); else fill(slot, null);
      };
      return h('div', { class: 'stack', style: 'gap:6px;padding:10px 0;border-top:1px solid rgba(127,127,127,.25)' },
        h('div', { class: 'row', style: 'gap:10px;align-items:baseline;flex-wrap:wrap' },
          h('span', { class: 'faint', style: 'font-size:12.5px', text: new Date(e.at).toLocaleString() }),
          h('span', { style: 'flex:1 1 320px' }, h('b', { style: 'font-weight:600', text: e.by }), ' · ' + e.what),
          toggle),
        e.more.length ? h('ul', { style: 'margin:0;padding-left:18px;font-size:12.5px' }, e.more.map(function (m) { return h('li', { class: 'faint', text: m }); })) : null,
        slot);
    }));
    range.textContent = x.total ? (offset + 1) + '–' + (offset + x.entries.length) + ' of ' + x.total : '';
    prev.disabled = offset === 0;
    next.disabled = offset + x.entries.length >= x.total;
  };
  var load = function () {
    api('GET', '/api/admin/history?limit=' + PAGE + '&offset=' + offset).then(function (x) {
      if (x.ok === false) { fill(list, msg(x)); status.textContent = ''; return; }
      draw(x);
    });
  };
  prev.onclick = function () { offset = Math.max(0, offset - PAGE); load(); };
  next.onclick = function () { offset += PAGE; load(); };
  var save = h('button', { class: 'btn', text: 'Save a version now' });
  save.onclick = function () {
    var restore = busy(save, 'Saving…');
    api('POST', '/api/admin/history/save', {}).then(function (r) {
      restore();
      fill(out, msg(r, r.saved ? 'Saved.' : 'Nothing has changed since the last version.'));
      if (r.ok !== false) { offset = 0; load(); }
    });
  };
  load();
  return Promise.resolve([head('History', 'Every change to the org, and the org as it was then.'),
    backupBox,
    h('section', { class: 'panel pad stack' }, status, h('div', { class: 'row', style: 'gap:10px;align-items:center;flex-wrap:wrap' }, save, h('span', { style: 'flex:1' }), prev, next, range), out, list)]);
}

