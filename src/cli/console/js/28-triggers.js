// ---- triggers ------------------------------------------------------------

/// A trigger in one plain sentence: what sets it off.
function triggerWhen(t) {
  if (t.kind === 'watch' && t.watch && t.watch.changes) return 'Checks ' + (t.watch.tracked ? plural(t.watch.tracked.length, 'tracked item', 'tracked items') + ' in ' : '') + t.watch.server + ' every ' + t.watch.everyMinutes + ' min for a change to ' + t.watch.changes;
  if (t.kind === 'watch' && t.watch) return 'Checks ' + t.watch.server + ' (' + t.watch.tool + ')' + (t.watch.repos === 'connected' ? ' in each connected repo' : Array.isArray(t.watch.repos) ? ' in ' + plural(t.watch.repos.length, 'repo', 'repos') : '') + ' every ' + t.watch.everyMinutes + ' min for new items';
  if (t.kind === 'webhook') return 'When another system posts to its webhook';
  if (t.kind === 'slack' && t.slack) return (t.slack.on === 'reaction' ? 'When someone reacts :' + t.slack.reaction + ': to a message' : t.slack.on === 'listen' ? 'Listens and answers questions' : t.slack.on === 'mention' ? 'When someone mentions the bot' : 'On each new message') + ' in #' + t.slack.channel + (t.slack.contains ? ' containing “' + t.slack.contains + '”' : '') + (t.rehearse ? ' · test mode' : '');
  return 'On an event';
}

function triggerRow(t, canEdit, onEdit, onCopy) {
  var out = h('div', { 'aria-live': 'polite' });
  var act = function (path, body, ok) { return function () { api('POST', path, body).then(function (x) { if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); } else if (ok) { out.textContent = ''; out.appendChild(msg({}, ok)); setTimeout(render, 1200); } else render(); }); }; };
  var deliver = (t.deliver || []).map(function (d) { return d.kind === 'slack' ? 'posts in #' + d.channel : d.kind === 'thread' ? 'replies in the thread' : d.kind === 'dm' ? 'DMs you' : d.text; });
  // The tickets a change watch follows: add one, or take one off.
  var tracked = t.watch && t.watch.tracked ? (function () {
    var box = h('div', { class: 'row', style: 'gap:6px' });
    var add = h('input', { type: 'text', placeholder: 'ACME-412', 'aria-label': 'Track another', style: 'width:130px;min-height:30px;font-size:13px' });
    var track = function (item, on) {
      api('POST', '/api/workers/' + encodeURIComponent(t.workerId) + '/track', { item: item, on: on }).then(function (x) {
        if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return; }
        render();
      });
    };
    add.onkeydown = function (e) { if (e.key === 'Enter' && add.value.trim()) track(add.value.trim(), true); };
    append(box, [h('span', { class: 'faint', style: 'font-size:12.5px', text: t.watch.tracked.length ? 'Tracking' : 'Tracking nothing yet' })].concat(t.watch.tracked.map(function (k) {
      var f = t.following && t.following[k];
      return h('span', { class: 'tag', title: f ? (f.names ? 'Following: ' + f.names.join(', ') : plural(f.count, 'person follows', 'people follow') + ' it') : null }, k, f ? h('span', { class: 'faint', text: ' · ' + f.count + ' following' }) : null, canEdit ? h('button', { class: 'linkish', style: 'margin-left:4px;color:inherit', 'aria-label': 'Stop tracking ' + k, onclick: function () { track(k, false); } }, icon('x', 11)) : null);
    }), canEdit ? [add, h('button', { class: 'btn small', text: 'Track', onclick: function () { if (add.value.trim()) track(add.value.trim(), true); } })] : []));
    return box;
  })() : null;
  // Editing is what a trigger is mostly for, so the whole row opens it; its
  // own buttons and the tracking box keep their clicks (openCard).
  var row = onEdit ? openCard('panel trig-row', 'Edit ' + t.name, onEdit) : h('article', { class: 'panel trig-row' });
  row.style.cssText = 'padding:16px 18px;display:flex;flex-direction:column;gap:8px' + (t.enabled ? '' : ';opacity:.7');
  append(row, [
    h('div', { class: 'spread', style: 'align-items:center' },
      h('div', { class: 'row', style: 'gap:10px' }, h('span', { style: 'color:var(--go);display:inline-flex' }, icon('bolt', 17)), h('b', { style: 'font-weight:600', text: t.name }), h('span', { class: 'tag' + (t.enabled ? ' go' : ''), text: t.enabled ? 'On' : 'Off' })),
      canEdit ? h('div', { class: 'row', style: 'gap:6px' },
        t.kind === 'watch' && t.enabled ? h('button', { class: 'btn small', text: 'Check now', onclick: act('/api/triggers/' + encodeURIComponent(t.id) + '/check', {}, 'Checked.') }) : null,
        onEdit ? h('button', { class: 'btn small', text: 'Edit', onclick: onEdit }) : null,
        onCopy ? h('button', { class: 'btn small quiet', text: 'Duplicate', title: 'A new trigger filled in from this one', onclick: onCopy }) : null,
        h('button', { class: 'btn small', text: t.enabled ? 'Pause' : 'Turn on', onclick: function (e) {
          // Only this row changes: redrawn where it is, nothing else fetched.
          var restore = busy(e.target, t.enabled ? 'Pausing…' : 'Turning on…');
          api('POST', '/api/triggers/' + encodeURIComponent(t.id), { patch: { enabled: !t.enabled } }).then(function (x) {
            if (x.ok === false) { restore(); out.textContent = ''; out.appendChild(msg(x)); return; }
            // Changed on the same object, so Edit and Duplicate see it too.
            t.enabled = !t.enabled;
            row.replaceWith(triggerRow(t, canEdit, onEdit, onCopy));
          }, restore);
        } }),
        h('button', { class: 'btn small quiet', text: 'Remove', onclick: function () {
          if (!window.confirm('Remove “' + t.name + '”? What it already delivered stays in the Library.')) return;
          api('POST', '/api/triggers/' + encodeURIComponent(t.id) + '/remove', {}).then(function (x) {
            if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return; }
            row.remove();
          });
        } })) : null),
    h('span', { class: 'muted', style: 'font-size:13.5px', text: triggerWhen(t) + ' → ' + (t.notifyOnly ? 'says what changed' : (t.startsOnItsOwn ? 'starts on its own: ' : '') + t.instructions.split('\n')[0].slice(0, 140)) + (deliver.length ? ' → ' + deliver.join(', ') : '') }),
    tracked,
    h('span', { class: 'faint', text: [t.handledTotal + ' handled', t.handledToday + ' today of ' + t.maxPerDay, t.overLimitToday ? t.overLimitToday + ' skipped for the limit' : null, t.lastFiredAt ? 'last ' + ago(t.lastFiredAt) : 'not set off yet', t.kind === 'watch' && t.lastPolledAt ? 'checked ' + ago(t.lastPolledAt) : null, t.kind === 'watch' && t.seeded ? (t.lastFiredAt ? 'has seen ' + plural(t.seenCount || 0, 'item', 'items') : 'watching for new ones — ' + plural(t.seenCount || 0, 'item', 'items') + ' already there skipped') : null].filter(Boolean).join(' · ') }),
    t.lastError ? h('div', { class: 'msg err', text: t.lastError }) : null,
    out]);
  return row;
}

/// Build a trigger in plain steps: what sets it off, what to do, where the
/// result goes. A watch can be tried before it is saved. Given a trigger,
/// it opens filled in and saves as a change to it; what sets it off stays.
/// Given one to copy (from), it opens filled in from that and saves as a
/// new trigger, everything still open to change: another channel, say.
/// inPanel: drawn in a side panel, which carries its title.
function triggerBuilder(w, done, t, from, inPanel) {
  var src = t || from;
  var kind = src ? src.kind : 'watch';
  var name = h('input', { type: 'text', placeholder: 'e.g. New bugs in Support Backlog', 'aria-label': 'Name' });
  var kinds = h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'What sets it off' });
  var parts = {};
  // Watch
  var server = h('select', { 'aria-label': 'Tool' }, h('option', { value: '', text: 'Loading tools…' }));
  var call = h('select', { 'aria-label': 'Call' }, h('option', { value: '', text: 'Pick a tool first' }));
  // A search tool's one argument (Jira's jql) gets a field of its own; the
  // raw JSON stays under Advanced for anything else.
  var query = h('textarea', { 'aria-label': 'Search', style: 'min-height:64px;font-family:var(--mono);font-size:12.5px' });
  var queryKey = null;
  var args = h('textarea', { 'aria-label': 'Arguments (JSON)', placeholder: '{ "jql": "project = ACME AND sprint = \\"Support Backlog\\" AND statusCategory != Done" }', style: 'min-height:70px;font-family:var(--mono);font-size:12.5px' });
  var every = h('select', { 'aria-label': 'How often' }, [5, 10, 15, 30, 60].map(function (n) { return h('option', { value: String(n), text: 'every ' + n + ' min', selected: n === 15 }); }));
  var itemsPath = h('input', { type: 'text', placeholder: 'e.g. issues', 'aria-label': 'Where the list is' });
  var idPath = h('input', { type: 'text', placeholder: 'e.g. key', 'aria-label': 'What identifies an item' });
  // New items, or a change to one field of the items it sees.
  var fireOn = h('select', { 'aria-label': 'Set off by' }, h('option', { value: 'new', text: 'a new item, from now on' }), h('option', { value: 'change', text: 'a change to a field' }));
  var field = h('input', { type: 'text', placeholder: 'e.g. fields.status.name', 'aria-label': 'Which field' });
  var onlyTracked = h('input', { type: 'checkbox' });
  var trackList = h('input', { type: 'text', placeholder: 'ACME-412, ACME-415 (add more later from Slack)', 'aria-label': 'Items to track' });
  var plain = h('input', { type: 'checkbox', checked: true });
  // More pushes to one pull request: act on each, wait until they stop
  // (settle), or at most so often (a cooldown that settles too, so the
  // last push of a burst is the one acted on). One question, one choice.
  // Only items told apart by their head (42@9f3c…) ever get more pushes,
  // so it's up front for those and under Advanced for everything else.
  var pushes = h('select', { 'aria-label': 'When a pull request gets more pushes' }, [['each', 'act on each push'], ['settle', 'wait until the pushes stop'], ['30', 'at most once every 30 min'], ['60', 'at most once an hour'], ['240', 'at most once every 4 hours'], ['1440', 'at most once a day']].map(function (c) { return h('option', { value: c[0], text: c[1] }); }));
  // As loaded: a re-save that leaves the choice alone keeps it exactly,
  // a cooldown without settle included.
  var pushesLoaded = null;
  var pushesOf = function () {
    if (pushesLoaded && pushes.value === pushesLoaded.value) return pushesLoaded.watch;
    if (pushes.value === 'each') return {};
    if (pushes.value === 'settle') return { settle: true };
    return { settle: true, cooldownMinutes: Number(pushes.value) };
  };
  // What the choice does, in terms of the checks it actually makes: it
  // can't see pushes stop, only that a check found nothing newer.
  var pushesSay = h('span', { class: 'faint', style: 'font-size:12.5px' });
  var span = function (m) { return m === 60 ? 'an hour' : m === 1440 ? 'a day' : m % 60 === 0 ? (m / 60) + ' hours' : m + ' min'; };
  var sayPushes = function () {
    var n = Number(every.value) || 15;
    pushesSay.textContent = pushes.value === 'each'
      ? 'Each push is acted on at the next check, even while more are coming. Two workers fixing each other’s pull requests can keep setting each other off.'
      : pushes.value === 'settle'
      ? 'It can’t see the pushes stop, so it waits for a quiet check: a push is acted on once the next check, ' + n + ' min later, finds nothing newer. Several pushes in a row are acted on once, at the last. Each push waits ' + n + '–' + (2 * n) + ' min.'
      : 'After it acts on a pull request, newer pushes to it wait ' + span(Number(pushes.value)) + '. Then only the latest is acted on, once a check finds nothing newer than it. Stops two workers looping on each other’s fixes.';
  };
  var pushesBox = h('div', { class: 'stack', style: 'gap:4px' },
    h('label', { class: 'field', style: 'max-width:280px' }, 'When a pull request gets more pushes', pushes),
    pushesSay);
  var pushesUpFront = h('div');
  var pushesAdvanced = h('div', { style: 'margin-top:10px' });
  // The ids the last try or draft listed.
  var lastIds = [];
  // An id with a head after its last @; one with a dot after it is an address.
  var versioned = function (id) { var s = String(id), at = s.lastIndexOf('@'); return at > 0 && s.slice(at + 1).indexOf('.') < 0; };
  var syncPushes = function () {
    var up = pushes.value !== 'each' || lastIds.some(versioned) || /join\(\s*'@'/.test(args.value);
    var host = up ? pushesUpFront : pushesAdvanced;
    if (pushesBox.parentNode !== host) host.appendChild(pushesBox);
    sayPushes();
    // A change watch acts on a field changing, never on a new push.
    pushesUpFront.hidden = pushesAdvanced.hidden = fireOn.value === 'change';
  };
  // Once, or once per repo: one trigger for open pull requests everywhere.
  var reposOn = h('select', { 'aria-label': 'Ask it' }, h('option', { value: 'one', text: 'once' }), h('option', { value: 'connected', text: 'once per connected repo' }), h('option', { value: 'list', text: 'once per repo in a list' }));
  var repoList = h('input', { type: 'text', placeholder: 'web, mobile, acme/api', 'aria-label': 'Which repos' });
  var repoListField = h('label', { class: 'field', style: 'max-width:440px' }, 'Which repos', repoList);
  var reposHint = h('p', { class: 'hint', text: 'Put {{repo}} in the arguments where the repo’s name goes, and {{owner}} for its workspace or org if it varies, e.g. "path": "/repositories/acme/{{repo}}/pullrequests". Each item is told apart by its repo, and a repo connected later starts quiet: what’s already open there is skipped. Connected means the Bitbucket and GitHub repos on Setup → Repos; for others, list them.' });
  var reposOf = function () {
    if (reposOn.value === 'connected') return 'connected';
    if (reposOn.value === 'list') return repoList.value.split(/[\s,]+/).map(function (x) { return x.trim(); }).filter(Boolean);
    return undefined;
  };
  var syncRepos = function () {
    repoListField.hidden = reposOn.value !== 'list';
    reposHint.hidden = reposOn.value === 'one';
  };
  reposOn.onchange = syncRepos;
  syncRepos();
  var changeBox = h('div', { class: 'stack', style: 'gap:10px' },
    h('label', { class: 'field', style: 'max-width:360px' }, 'Which field', field),
    h('label', { class: 'toggle' }, onlyTracked, h('span', null, h('b', { text: 'Only items I track' }), h('span', { class: 'faint', style: 'display:block;font-size:12.5px', text: 'Put {{ids}} in the arguments, e.g. "jql": "key in ({{ids}})". Add or remove items here, or in Slack: “@overgo ' + w.name + ', track ACME-412”.' }))),
    h('label', { class: 'field', style: 'max-width:440px' }, 'Start with', trackList),
    h('label', { class: 'toggle' }, plain, h('span', null, h('b', { text: 'Just tell me what changed' }), h('span', { class: 'faint', style: 'display:block;font-size:12.5px', text: '“ACME-412 moved from In review to Done”, with a link. No worker turn, so nothing to pay while it’s quiet. Off: the worker gets each change to act on.' }))));
  var syncFire = function () {
    changeBox.hidden = fireOn.value !== 'change';
    syncPushes();
    // A draft finds new items; a change watch's search needs {{ids}} too.
    draftBox.hidden = fireOn.value === 'change';
    trackList.closest('label').hidden = !onlyTracked.checked;
    instrStep.hidden = fireOn.value === 'change' && plain.checked;
  };
  fireOn.onchange = syncFire; onlyTracked.onchange = syncFire; plain.onchange = syncFire;
  var testOut = h('div', { 'aria-live': 'polite' });
  var parseArgs = function () { if (!args.value.trim()) return {}; try { return JSON.parse(args.value); } catch (e) { return null; } };
  var test = h('button', { class: 'btn', text: 'Try it now' });
  test.onclick = function () {
    var a = parseArgs();
    if (a === null) { testOut.textContent = ''; testOut.appendChild(h('div', { class: 'msg err', text: 'The arguments aren’t valid JSON.' })); return; }
    var restore = busy(test, 'Asking the tool…');
    api('POST', '/api/triggers/test', { workerId: w.id, watch: Object.assign({ server: server.value, tool: call.value, args: a, everyMinutes: 15, itemsPath: itemsPath.value.trim(), idPath: idPath.value.trim() }, reposOf() ? { repos: reposOf() } : {}) }).then(function (x) {
      restore(); testOut.textContent = '';
      if (x.ok === false) { testOut.appendChild(msg(x)); return; }
      append(testOut, seenNow(x.items));
      lastIds = x.items.map(function (i) { return i.id; }); syncPushes();
      if (x.note) testOut.appendChild(h('p', { class: 'faint', style: 'margin-top:6px', text: x.note }));
    });
  };
  var seenNow = function (items) {
    return [h('p', { class: 'faint', text: 'It sees ' + plural(items.length, 'item', 'items') + ' now. These are skipped when it starts; it acts on new ones after.' }),
      h('ul', { style: 'margin:6px 0 0;padding-left:18px;font-size:13.5px' }, items.slice(0, 8).map(function (i) { return h('li', { text: i.title }); }))];
  };
  // Say what to catch and the worker works out the search: it looks up the
  // real names in the tool and tries it, and the form fills in to check.
  // Nothing saves until the person does. A look-up takes minutes, so it
  // starts here and is asked after.
  var wish = h('textarea', { 'aria-label': 'What to catch', placeholder: 'e.g. New bugs in the Support Backlog that aren’t done yet', style: 'min-height:48px' });
  var draftBtn = h('button', { type: 'button', class: 'btn', text: 'Draft it' });
  var draftOut = h('div', { 'aria-live': 'polite' });
  var fillDraft = function (d) {
    args.value = JSON.stringify(d.args || {}, null, 2);
    itemsPath.value = ''; idPath.value = '';
    if (![].some.call(server.options, function (o) { return o.value === d.server; })) server.appendChild(h('option', { value: d.server, text: d.server }));
    server.value = d.server; wantCall = d.tool; server.onchange();
    if (!name.value.trim() && d.name) name.value = d.name;
    testOut.textContent = ''; draftOut.textContent = '';
    lastIds = (d.items || []).map(function (i) { return i.id; }); syncPushes();
    append(draftOut, [d.means ? h('p', { text: d.means }) : null, h('p', { class: 'faint', text: 'Filled in below. Check it, then save.' })].concat(seenNow(d.items)).concat(
      d.listed ? [] : [h('p', { class: 'msg need', text: 'This answers in one block rather than a list, so it can’t tell new items apart: it would set off whenever anything in the answer changes.' })]));
  };
  var askDraft = function (id, restore) {
    // The form was closed: the draft is left for no one.
    if (!save.isConnected) { restore(); return; }
    api('GET', '/api/trigger-drafts/' + encodeURIComponent(id)).then(function (x) {
      if (x.ok === false) { restore(); draftOut.textContent = ''; draftOut.appendChild(msg(x)); return; }
      if (!x.done) { setTimeout(function () { askDraft(id, restore); }, 4000); return; }
      restore(); fillDraft(x.draft);
    }).catch(function (e) { restore(); draftOut.textContent = ''; draftOut.appendChild(h('div', { class: 'msg err', text: e.message })); });
  };
  draftBtn.onclick = function () {
    var restore = busy(draftBtn, w.name + ' is looking…');
    draftOut.textContent = '';
    api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/trigger-drafts', { description: wish.value }).then(function (x) {
      if (x.ok === false) { restore(); draftOut.appendChild(msg(x)); return; }
      draftOut.appendChild(h('p', { class: 'faint', text: 'This usually takes a minute or two. You can fill in the rest while it works.' }));
      askDraft(x.draftId, restore);
    }).catch(function (e) { restore(); draftOut.appendChild(h('div', { class: 'msg err', text: e.message })); });
  };
  var draftBox = h('div', { class: 'stack', style: 'gap:8px' },
    h('label', { class: 'field' }, 'Describe what to catch', wish),
    h('div', { class: 'row', style: 'align-items:center;gap:12px' }, draftBtn, h('span', { class: 'faint', style: 'font-size:12.5px', text: w.name + ' finds the search in your tools and fills in the fields below for you to check. It counts as a run. Know the search already? Skip this.' })),
    draftOut);
  api('GET', '/api/tools').then(function (r) {
    server.textContent = '';
    var tools = r.ok === false ? [] : r.tools;
    if (!tools.length) { server.appendChild(h('option', { value: '', text: 'No tools installed — add one on Setup → Tools' })); return; }
    server.appendChild(h('option', { value: '', text: 'Pick a tool' }));
    tools.forEach(function (t) { server.appendChild(h('option', { value: t.name, text: t.name })); });
    if (src && src.watch && src.watch.server) {
      if (!tools.some(function (x) { return x.name === src.watch.server; })) server.appendChild(h('option', { value: src.watch.server, text: src.watch.server }));
      server.value = src.watch.server; wantCall = src.watch.tool; server.onchange();
    }
  });
  // Samples: a good starting watch for the calls this tool offers, one
  // click to fill the form in. Generic on purpose: a repo watch names no
  // workspace ({{owner}} is each connected repo's), a Jira one no project.
  // Each says what it needs filled in, if anything; Try it now checks it.
  var preset = h('div', { class: 'stack', style: 'gap:6px', hidden: true });
  var trackedSample = function (c) {
    return { label: 'A tracked ticket changes status', call: c, args: { jql: 'key in ({{ids}})' }, every: 15, changes: 'fields.status.name', tracked: true, name: 'Ticket status changes',
      about: 'Says when a ticket you track moves, with no worker turn. Add tickets below or from Slack.' };
  };
  var SAMPLES = [
    { has: /^bb_get$/, list: function (c) { return [
      { label: 'Open pull requests, every repo', call: c, repos: 'connected', every: 10, idPath: 'uid',
        args: { path: '/repositories/{{owner}}/{{repo}}/pullrequests', queryParams: { q: 'state="OPEN"', sort: '-updated_on', pagelen: '50' },
          jq: "values[*].{uid: join('@', [to_string(id), source.commit.hash]), id: id, title: title, author: author.display_name, branch: source.branch.name, target: destination.branch.name, commit: source.commit.hash, draft: draft, url: links.html.href}", outputFormat: 'json' },
        name: 'Open pull requests', instructions: 'Review the pull request: read the diff, check it against how this repo does things, and comment what should change, most important first. Skip drafts.',
        about: 'Each new pull request, and each new push to one, in every connected repo. To narrow it to one target branch, add AND destination.branch.name="main" to q.' },
      { label: 'Failed pipelines, every repo', call: c, repos: 'connected', every: 10, idPath: 'uid',
        args: { path: '/repositories/{{owner}}/{{repo}}/pipelines', queryParams: { sort: '-created_on', pagelen: '20' },
          jq: "values[?state.result.name=='FAILED'].{uid: uuid, title: join(' ', ['Build', to_string(build_number), 'failed on', target.ref_name || 'a branch']), branch: target.ref_name, commit: target.commit.hash, build: build_number}", outputFormat: 'json' },
        name: 'Failed builds', instructions: 'A build failed. Read its log, find the step and the likely cause, and say what to fix. If it looks flaky, say so.',
        about: 'Each build that fails, in every connected repo.' },
    ]; } },
    { has: /^list_pull_requests$/, list: function (c) { return [
      { label: 'Open pull requests, every repo', call: c, repos: 'connected', every: 10, args: { owner: '{{owner}}', repo: '{{repo}}', state: 'open' },
        name: 'Open pull requests', instructions: 'Review the pull request: read the diff, check it against how this repo does things, and comment what should change, most important first. Skip drafts.',
        about: 'Each new pull request in every connected repo.' },
    ]; } },
    { has: /^list_issues$/, list: function (c) { return [
      { label: 'New issues, every repo', call: c, repos: 'connected', every: 15, args: { owner: '{{owner}}', repo: '{{repo}}', state: 'open' },
        name: 'New issues', instructions: 'Triage the issue: say what it is about, how bad it looks, and which part of the code it touches.',
        about: 'Each new issue in every connected repo.' },
    ]; } },
    { has: /jql|jira.*search|search.*jira/i, list: function (c) { return [
      { label: 'New bugs, any project', call: c, every: 15, args: { jql: 'issuetype = Bug AND created >= -1d ORDER BY created DESC' },
        name: 'New bugs', instructions: 'Triage the bug: reproduce it if you can, say how bad it is and who owns it.',
        about: 'Each new bug. To narrow it, add project = KEY AND to the start of the search.' },
      { label: 'New work assigned to me', call: c, every: 15, args: { jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY created DESC' },
        name: 'New work for me', instructions: 'Read the ticket and say what it needs: the parts of the code it touches and a first step.',
        about: 'Each ticket newly assigned to whoever the tool signs in as.' },
      trackedSample(c),
    ]; } },
    { has: /^get_active_alarms$/, list: function (c) { return [
      { label: 'CloudWatch alarms', call: c, every: 5, args: {}, name: 'CloudWatch alarms',
        instructions: 'An alarm went off. Pull the logs around the time it changed state with a Logs Insights query, find the likely cause, and post a short summary: what broke, since when, how bad, and what to check first.',
        about: 'Each alarm that goes off.' },
    ]; } },
  ];
  var samplesFor = function (calls) {
    return SAMPLES.reduce(function (acc, s) {
      var c = calls.find(function (n) { return s.has.test(n); });
      return c ? acc.concat(s.list(c)) : acc;
    }, []);
  };
  var useSample = function (s) {
    call.value = s.call;
    args.value = JSON.stringify(s.args, null, 2);
    if (![].some.call(every.options, function (o) { return Number(o.value) === s.every; })) every.appendChild(h('option', { value: String(s.every), text: 'every ' + s.every + ' min' }));
    every.value = String(s.every);
    itemsPath.value = s.itemsPath || ''; idPath.value = s.idPath || '';
    reposOn.value = s.repos === 'connected' ? 'connected' : 'one';
    repoList.value = '';
    fireOn.value = s.changes ? 'change' : 'new';
    field.value = s.changes || '';
    onlyTracked.checked = !!s.tracked;
    if (s.changes) plain.checked = true;
    if (!name.value.trim()) name.value = s.name;
    if (!instructions.value.trim() && s.instructions) instructions.value = s.instructions;
    testOut.textContent = '';
    testOut.appendChild(h('p', { class: 'faint', text: s.about + ' Filled in below: press Try it now to see what it finds.' }));
    syncQuery(); syncRepos(); syncFire(); syncSays();
  };
  var showSamples = function (calls) {
    var list = samplesFor(calls);
    preset.textContent = '';
    if (!list.length) return;
    append(preset, [h('span', { class: 'faint', style: 'font-size:12.5px', text: 'Start from a sample for ' + server.value + ':' }),
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, list.map(function (s) { return h('button', { type: 'button', class: 'btn small', text: s.label, onclick: function () { useSample(s); } }); }))]);
    preset.hidden = false;
  };
  var wantCall = null;
  server.onchange = function () {
    call.textContent = ''; call.appendChild(h('option', { value: '', text: 'Loading…' }));
    preset.hidden = true;
    if (!server.value) return;
    api('GET', '/api/tools/' + encodeURIComponent(server.value) + '/calls').then(function (r) {
      call.textContent = '';
      if (r.ok === false) { call.appendChild(h('option', { value: '', text: r.error })); return; }
      r.tools.forEach(function (t) { call.appendChild(h('option', { value: t.name, text: t.name, title: t.description || '' })); });
      if (wantCall) {
        if (!r.tools.some(function (x) { return x.name === wantCall; })) call.appendChild(h('option', { value: wantCall, text: wantCall }));
        call.value = wantCall; wantCall = null;
      }
      syncQuery();
      syncSays();
      showSamples(r.tools.map(function (t) { return t.name; }));
    });
  };
  var queryLabel = h('span', { text: 'Search' });
  var queryField = h('label', { class: 'field' }, queryLabel, query);
  var argsField = h('label', { class: 'field' }, 'With (JSON)', args);
  var argsInline = h('div');
  var argsAdvanced = h('div', { style: 'margin-top:10px' });
  var syncQuery = function () {
    var a = parseArgs();
    var keys = a && typeof a === 'object' && !Array.isArray(a) ? Object.keys(a) : [];
    queryKey = keys.length === 1 && typeof a[keys[0]] === 'string' ? keys[0] : null;
    queryField.hidden = !queryKey;
    if (queryKey) {
      queryLabel.textContent = queryKey === 'jql' ? 'Search (JQL)' : queryKey === 'cql' ? 'Search (CQL)' : 'Search (' + queryKey + ')';
      if (document.activeElement !== query) query.value = a[queryKey];
    }
    (queryKey ? argsAdvanced : argsInline).appendChild(argsField);
  };
  query.oninput = function () { if (queryKey) { var o = {}; o[queryKey] = query.value; args.value = JSON.stringify(o, null, 2); } };
  args.onchange = syncQuery;
  call.onchange = function () {
    if (!args.value.trim() && /jira.*search|search.*jira|jql/i.test(call.value)) args.value = '{ "jql": "" }';
    syncQuery();
  };
  parts.watch = h('div', { class: 'stack' },
    draftBox,
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Tool', server), h('label', { class: 'field' }, 'What to ask it', call)),
    preset,
    queryField, argsInline,
    h('div', { class: 'row', style: 'align-items:flex-end;gap:12px' }, h('label', { class: 'field', style: 'width:240px' }, 'Ask it', reposOn), repoListField),
    reposHint,
    h('div', { class: 'row', style: 'align-items:flex-end;gap:12px' }, h('label', { class: 'field', style: 'width:200px' }, 'How often to check', every), h('label', { class: 'field', style: 'width:200px' }, 'Set off by', fireOn), test),
    h('p', { class: 'hint', text: 'It works going forward: what the search finds when it starts is skipped, and each item that shows up after sets it off.' }),
    changeBox,
    pushesUpFront,
    testOut,
    h('details', null, h('summary', { text: 'Advanced: raw arguments, telling items apart, repeat pushes' }), argsAdvanced, h('div', { class: 'grid2', style: 'margin-top:10px' }, h('label', { class: 'field' }, 'Where the list is', itemsPath), h('label', { class: 'field' }, 'What identifies an item', idPath)), pushesAdvanced));
  syncQuery();
  // A sample, a draft or hand-typed arguments can each make its items
  // pushes: look again after anything in the watch changes.
  ['input', 'change', 'click'].forEach(function (e) { parts.watch.addEventListener(e, syncPushes); });
  syncPushes();
  // Webhook
  var hookId = h('input', { type: 'text', placeholder: 'optional, e.g. issue.key', 'aria-label': 'What identifies an event' });
  parts.webhook = h('div', { class: 'stack' }, h('p', { class: 'muted', text: 'You get a secret address when you save. Paste it into Jira automation, a GitHub webhook, your CRM or Zapier. Each post is one event; repeats of the same event are handled once.' }),
    h('label', { class: 'field', style: 'max-width:360px' }, 'What identifies an event', hookId),
    hookReachNote(function () { kind = 'watch'; drawKinds(); sync(); }));
  // Slack
  var channel = h('input', { type: 'text', placeholder: 'C012AB3CD', 'aria-label': 'Channel ID' });
  // Listening is the usual one, so it comes first: the worker sits in the
  // channel and answers what it can, and the rules for that are built in.
  var on = h('select', { 'aria-label': 'On' }, h('option', { value: 'listen', text: 'listen and answer questions' }), h('option', { value: 'message', text: 'each new message' }), h('option', { value: 'reaction', text: 'an emoji reaction' }));
  var emoji = h('input', { type: 'text', placeholder: 'bug', 'aria-label': 'Emoji' });
  var contains = h('input', { type: 'text', placeholder: 'optional', 'aria-label': 'Only if it contains' });
  var emojiField = h('label', { class: 'field' }, 'Emoji', emoji);
  var listenNote = h('p', { class: 'trig-note-lead', text: 'It reads every new message and stays quiet, answering in the thread only when someone asks something it can answer well from the product, its code and its tools. Chatter, announcements and questions it can’t answer are left alone. Nothing else to write: the box below is only for extras.' });
  on.onchange = function () {
    emojiField.style.display = on.value === 'reaction' ? '' : 'none';
    listenNote.hidden = on.value !== 'listen';
    if (typeof syncListen === 'function') syncListen();
  };
  on.onchange();
  parts.slack = h('div', { class: 'stack' }, h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Channel ID', channel), h('label', { class: 'field' }, 'On', on), emojiField, h('label', { class: 'field' }, 'Only if it contains', contains)),
    h('div', { class: 'trig-note' }, listenNote,
      h('p', null, h('b', { text: 'Finding the channel. ' }), 'The ID is at the bottom of the channel’s About tab and starts with C. Invite the overgo bot first: /invite @overgo.'),
      h('p', null, h('b', { text: 'How it answers. ' }), 'Only when it has something worth saying, and it waits until the person stops typing, so a question sent as a few messages is answered once. Mentions need no trigger: “@overgo” with a question reaches the right worker.')));
  var KINDS = [['watch', 'Something new or changed in a tool', 'A new ticket, deal or row, or one whose status changes, checked every few minutes. Works anywhere, inside a VPC too.'],
    ['webhook', 'Another system tells us', 'Jira, GitHub, a CRM or Zapier posts each event to a secret address.'],
    ['slack', 'Something happens in Slack', 'A new message, a mention, or an emoji reaction in a channel.']];
  var drawKinds = function () {
    kinds.textContent = '';
    KINDS.forEach(function (k) {
      if (t && k[0] !== t.kind) return;
      // What sets a saved trigger off can't change, so it isn't a choice:
      // its row says what it is instead.
      if (t) { kinds.removeAttribute('role'); return; }
      kinds.appendChild(h('button', { type: 'button', role: 'radio', 'aria-checked': kind === k[0] ? 'true' : 'false', class: 'choice', onclick: function () { kind = k[0]; drawKinds(); sync(); } },
        h('b', { text: k[1] }), h('span', { text: k[2] })));
    });
  };
  var kindBody = h('div');
  var thread = h('input', { type: 'checkbox' });
  var threadRow = h('label', { class: 'toggle' }, thread, h('span', { text: 'Reply in the Slack thread it came from' }));
  // Test mode: each answer comes to the manager first, to post or not.
  // Say who that is, since it isn't whoever ticks the box, and say so
  // plainly when no one can be reached.
  // Who test-mode answers go to, in a few words.
  var rehearseWho = function () {
    if (!w.managerOnSlack) return 'no one yet (' + w.name + '’s manager isn’t on Slack)';
    return state.me && state.me.slackUserId && state.me.slackUserId === w.managerSlackUserId ? 'you' : who(w.manager);
  };
  var rehearseTo = function () {
    var settings = h('button', { type: 'button', class: 'linkish', text: w.name + '’s Settings', onclick: function () { go('worker', { workerId: w.id, workerTab: 'settings' }); } });
    if (!w.managerOnSlack) return h('p', { class: 'msg need', style: 'margin:4px 0 0 26px' },
      w.manager ? who(w.manager) + ' isn’t linked to Slack, so test-mode answers have nowhere to go and none will post. Add their Slack member ID in ' : w.name + ' has no manager, so test-mode answers have nowhere to go and none will post. Set one in ', settings, '.');
    var me = state.me && state.me.slackUserId && state.me.slackUserId === w.managerSlackUserId;
    return h('p', { class: 'faint', style: 'margin:4px 0 0 26px;font-size:13px' },
      'Answers go to ', h('b', { text: me ? 'you' : who(w.manager) }), w.managerInherited ? ' (' + w.name + '’s manager, through its boss)' : ' (' + w.name + '’s manager)',
      ' by Slack DM. Only they can post, set aside or change them. To change who, go to ', settings, '.');
  };
  var rehearse = h('input', { type: 'checkbox' });
  var rehearseRow = h('div', { class: 'stack', style: 'gap:2px' },
    h('label', { class: 'toggle' }, rehearse, h('span', { text: 'Test mode: send each answer to ' + (w.managerOnSlack ? rehearseWho() : w.name + '’s manager') + ' first' })),
    h('p', { class: 'faint', style: 'margin:0 0 0 26px;font-size:13px', text: 'Nothing reaches the channel yet. Each answer comes by Slack DM with Post it to the thread and Don’t post, with a note on what it stayed quiet on too. Reply under an answer to change it. Turn it off once you trust it.' }),
    rehearseTo());
  // A listener always answers in the thread, and needs no instructions.
  var syncListen = function () {
    var listening = kind === 'slack' && on.value === 'listen';
    if (listening) thread.checked = true;
    thread.disabled = listening;
    if (instructions) instructions.placeholder = listening ? 'Optional. e.g. For setup questions, link the docs page too.' : instructionsHint;
    // The row reads as a must otherwise: say it's only for extras.
    if (instrStep) {
      var head = instrStep.querySelector('h2'), sub = instrStep.querySelector('p.faint');
      if (!instrTexts) instrTexts = [head.firstChild.textContent, sub ? sub.textContent : ''];
      head.firstChild.textContent = listening ? 'Anything else it should know (optional)' : instrTexts[0];
      if (sub) sub.textContent = listening ? 'Leave it empty and it just listens and answers. Anything here is added to how it answers.' : instrTexts[1];
    }
  };
  var instrTexts = null;
  var sync = function () { kindBody.textContent = ''; kindBody.appendChild(parts[kind]); threadRow.style.display = kind === 'slack' ? '' : 'none'; rehearseRow.style.display = kind === 'slack' ? '' : 'none'; syncListen(); };
  drawKinds(); sync();
  var instructionsHint = 'e.g. Triage the ticket: reproduce it if you can, label it, and say who owns it. If it’s small and clear, fix it and open a PR.';
  var instructions = h('textarea', { 'aria-label': 'What to do with each one', placeholder: instructionsHint, style: 'min-height:90px' });
  syncListen();
  // Only an autonomous worker can be let off the OK: a trigger never gets
  // more say than its manager's own ask would.
  var mayStart = w.trust === 'autonomous';
  var instrStep = settingRow('What it does with each one', mayStart ? 'It gets the event’s details with this, marked as coming from outside your org.' : 'It gets the event’s details with this, and proposes what it would do for you to OK. Set ' + w.name + ' to On its own to let a trigger start work without asking.', [instructions]);
  syncListen();
  var alone = false;
  // The same control as "Who can ask it" on Settings: one question, two answers.
  var decides = h('div', { class: 'seg', role: 'group', 'aria-label': 'Who decides whether the work starts' });
  var decideLine = h('p', { class: 'faint', style: 'margin:0;font-size:13px' });
  var aloneWarn = h('p', { class: 'msg need', style: 'margin:0', text: 'Anyone who can create what this trigger watches can now start ' + (w.coding ? 'coding ' : '') + 'work. Only choose this for a source you trust.' });
  var drawDecides = function () {
    decides.textContent = '';
    [[false, 'Ask me first', 'It proposes the work. Nothing starts until you OK it in Conversation.'],
      [true, 'Start on its own', 'It starts right away, up to ' + w.name + '’s launch cap.']].forEach(function (/** @type {any} */ c) {
      decides.appendChild(h('button', { type: 'button', text: c[1], 'aria-pressed': alone === c[0] ? 'true' : 'false', onclick: function () { alone = c[0]; drawDecides(); syncSays(); } }));
      if (alone === c[0]) decideLine.textContent = c[2];
    });
    aloneWarn.hidden = !alone;
  };
  var decideStep = settingRow('Who decides', 'Whether what it finds waits for your OK.', [h('div', null, decides), decideLine, aloneWarn]);
  decideStep.hidden = !mayStart;
  var syncFireBase = syncFire;
  syncFire = function () { syncFireBase(); decideStep.hidden = !mayStart || instrStep.hidden; };
  fireOn.onchange = syncFire; onlyTracked.onchange = syncFire; plain.onchange = syncFire;
  syncFire();
  var postTo = h('input', { type: 'text', placeholder: 'Channel ID, e.g. C012AB3CD (optional)', 'aria-label': 'Post each result in this Slack channel' });
  var itself = h('input', { type: 'text', placeholder: 'e.g. Comment your triage on the ticket (optional)', 'aria-label': 'The worker delivers it itself' });
  var perDay = h('input', { type: 'number', min: '1', max: '500', value: '50', 'aria-label': 'At most per day' });
  var dmMe = h('input', { type: 'checkbox' });
  if (src) {
    name.value = t ? src.name || '' : 'Copy of ' + (src.name || 'a trigger');
    instructions.value = src.instructions || '';
    rehearse.checked = !!src.rehearse;
    perDay.value = String(src.maxPerDay || 50);
    // Kept as saved even while the worker isn't autonomous: it does nothing
    // then, and an unrelated edit shouldn't quietly clear it.
    alone = !!src.startsOnItsOwn;
    (src.deliver || []).forEach(function (d) {
      if (d.kind === 'slack') postTo.value = d.channel;
      else if (d.kind === 'worker') itself.value = d.text;
      else if (d.kind === 'dm') dmMe.checked = true;
      else if (d.kind === 'thread') thread.checked = true;
    });
    if (src.watch) {
      args.value = JSON.stringify(src.watch.args || {}, null, 2);
      if (![].some.call(every.options, function (o) { return Number(o.value) === src.watch.everyMinutes; })) every.appendChild(h('option', { value: String(src.watch.everyMinutes), text: 'every ' + src.watch.everyMinutes + ' min' }));
      every.value = String(src.watch.everyMinutes);
      itemsPath.value = src.watch.itemsPath || ''; idPath.value = src.watch.idPath || '';
      fireOn.value = src.watch.changes ? 'change' : 'new';
      field.value = src.watch.changes || '';
      onlyTracked.checked = !!src.watch.tracked;
      var cd = Number(src.watch.cooldownMinutes) || 0;
      if (cd && ![].some.call(pushes.options, function (o) { return o.value === String(cd); })) pushes.appendChild(h('option', { value: String(cd), text: 'at most once every ' + cd + ' min' }));
      pushes.value = cd ? String(cd) : src.watch.settle ? 'settle' : 'each';
      pushesLoaded = { value: pushes.value, watch: Object.assign({}, src.watch.settle ? { settle: true } : {}, cd ? { cooldownMinutes: cd } : {}) };
      trackList.value = (src.watch.tracked || []).join(', ');
      plain.checked = !!src.notifyOnly;
      reposOn.value = src.watch.repos === 'connected' ? 'connected' : Array.isArray(src.watch.repos) ? 'list' : 'one';
      repoList.value = Array.isArray(src.watch.repos) ? src.watch.repos.join(', ') : '';
      syncRepos();
      syncFire();
    }
    if (src.slack) {
      // Mention triggers aren't offered any more; one made before still edits.
      if (src.slack.on === 'mention') on.appendChild(h('option', { value: 'mention', text: 'a mention of the bot' }));
      channel.value = src.slack.channel || ''; on.value = src.slack.on || 'message'; emoji.value = src.slack.reaction || ''; contains.value = src.slack.contains || '';
      on.onchange();
    }
    // A copy's webhook gets its own secret address when saved; only an edit keeps the id fixed.
    if (src.webhook) { hookId.value = src.webhook.idPath || ''; hookId.disabled = !!t; }
  }
  drawDecides();
  // The trigger in one sentence, kept up to date as the form changes.
  var says = h('p');
  var syncSays = function () {
    var when = kind === 'watch'
      ? 'Every ' + every.value + ' min, ' + w.name + ' asks ' + (server.value || 'a tool') + (call.value ? ' (' + call.value + ')' : '') + (reposOn.value === 'connected' ? ' about each connected repo' : reposOn.value === 'list' ? ' about each of ' + plural(reposOf().length, 'repo', 'repos') : '') + (fireOn.value === 'change' ? '. When ' + (field.value.trim() || 'a field') + ' changes on ' + (onlyTracked.checked ? 'an item you track' : 'an item') : '. For each new item')
      : kind === 'webhook' ? 'When another system posts an event to its secret address'
      : on.value === 'listen' ? 'Listening in ' + (channel.value.trim() || 'a channel') + (contains.value.trim() ? ', to messages containing “' + contains.value.trim() + '”' : '')
      : 'On ' + (on.value === 'reaction' ? 'a :' + (emoji.value.trim() || 'emoji') + ': reaction' : on.value === 'mention' ? 'a mention of the bot' : 'each new message') + ' in ' + (channel.value.trim() || 'a channel') + (contains.value.trim() ? ' containing “' + contains.value.trim() + '”' : '');
    var notify = kind === 'watch' && fireOn.value === 'change' && plain.checked;
    var first = instructions.value.trim().split('\n')[0];
    var listening = kind === 'slack' && on.value === 'listen';
    var what = notify ? 'it says what changed, with a link. No worker turn.'
      : listening ? 'it answers the questions it can and stays quiet on the rest' + (first ? ' (also: “' + (first.length > 80 ? first.slice(0, 80) + '…' : first) + '”)' : '') + '.'
      : 'it does “' + (first.length > 120 ? first.slice(0, 120) + '…' : first || 'what you write in step 2') + '”, ' + (alone ? 'starting without asking' : 'once you OK it') + '.';
    var to = [itself.value.trim() ? itself.value.trim().replace(/[.]$/, '').toLowerCase() : null, postTo.value.trim() ? 'posts in ' + postTo.value.trim() : null, dmMe.checked ? 'DMs you' : null, kind === 'slack' && thread.checked ? (rehearse.checked ? 'sends each answer to ' + rehearseWho() + ' first, to post in the thread or not' : 'replies in the thread') : null].filter(Boolean);
    says.textContent = (kind === 'slack' && rehearse.checked ? 'Test mode. ' : '') + when + ', ' + what + (to.length ? ' Then: ' + to.join(', ') + '.' : '') + ' At most ' + (Number(perDay.value) || 50) + ' a day.';
  };
  var out = h('div', { 'aria-live': 'polite' });
  var save = h('button', { class: 'btn go', text: t ? 'Save changes' : 'Save trigger' });
  save.onclick = function () {
    var a = kind === 'watch' ? parseArgs() : {};
    if (a === null) { out.textContent = ''; out.appendChild(h('div', { class: 'msg err', text: 'The arguments aren’t valid JSON.' })); return; }
    var deliver = [];
    if (postTo.value.trim()) deliver.push({ kind: 'slack', channel: postTo.value.trim() });
    if (kind === 'slack' && thread.checked) deliver.push({ kind: 'thread' });
    if (itself.value.trim()) deliver.push({ kind: 'worker', text: itself.value.trim() });
    if (dmMe.checked) deliver.push({ kind: 'dm' });
    var changes = kind === 'watch' && fireOn.value === 'change';
    var trigger = { name: name.value.trim(), kind: kind, instructions: instructions.value.trim(), deliver: deliver, maxPerDay: Number(perDay.value) || 50, notifyOnly: changes && plain.checked, startsOnItsOwn: alone, rehearse: kind === 'slack' && rehearse.checked,
      watch: Object.assign({ server: server.value, tool: call.value, args: a, everyMinutes: Number(every.value), itemsPath: itemsPath.value.trim(), idPath: idPath.value.trim() },
        changes ? { changes: field.value.trim() } : {},
        changes && onlyTracked.checked ? { tracked: trackList.value.split(/[\s,]+/).map(function (x) { return x.trim(); }).filter(Boolean) } : {},
        !changes ? pushesOf() : {},
        reposOf() ? { repos: reposOf() } : {}),
      slack: { channel: channel.value.trim(), on: on.value, reaction: emoji.value.trim(), contains: contains.value.trim() },
      webhook: { idPath: hookId.value.trim() } };
    var restore = busy(save, 'Saving…');
    if (t) {
      var patch = { name: trigger.name, instructions: trigger.instructions, deliver: deliver, maxPerDay: trigger.maxPerDay, notifyOnly: trigger.notifyOnly, startsOnItsOwn: trigger.startsOnItsOwn, rehearse: trigger.rehearse };
      if (kind === 'watch') patch.watch = trigger.watch;
      if (kind === 'slack') patch.slack = trigger.slack;
      api('POST', '/api/triggers/' + encodeURIComponent(t.id), { patch: patch }).then(function (x) {
        restore(); out.textContent = '';
        if (x.ok === false) { out.appendChild(msg(x)); return; }
        if (x.notes && x.notes.length) { showNotes(x.notes); return; }
        done();
      });
      return;
    }
    api('POST', '/api/workers/' + encodeURIComponent(w.id) + '/triggers', { trigger: trigger }).then(function (x) {
      restore(); out.textContent = '';
      if (x.ok === false) { out.appendChild(msg(x)); return; }
      if (x.webhookPath) {
        var url = location.origin + x.webhookPath;
        append(out, [msg({}, 'Saved. Here is its secret address — shown once. Anyone with it can set the trigger off, so keep it like a password.'), linkBox(url, 'POST JSON events here:'),
          codeBlock('curl -X POST ' + url + ' -H "Content-Type: application/json" -d \'{"title":"Test event","id":"test-1"}\''),
          h('button', { class: 'btn', text: 'Done', onclick: done })]);
        return;
      }
      if (x.notes && x.notes.length) { showNotes(x.notes); return; }
      done();
    });
  };
  // Saved, but something else listens in the same channel: say so before
  // leaving, so a double reply in a thread isn't a surprise later.
  var showNotes = function (notes) {
    append(out, [msg({}, 'Saved. Worth knowing:')].concat(notes.map(function (n) { return h('div', { class: 'msg warn', text: n }); }), [h('button', { class: 'btn', text: 'Done', onclick: done })]));
  };
  // Laid out like the worker's Settings, one row per question, but in the
  // order a trigger is read: when, what, who decides, where, how many.
  var kindOf = KINDS.filter(function (k) { return k[0] === kind; })[0];
  perDay.style.width = '90px';
  var stopOut = h('div', { 'aria-live': 'polite' });
  var act = function (path, body) { api('POST', path, body).then(function (x) { if (x.ok === false) { stopOut.textContent = ''; stopOut.appendChild(msg(x)); } else done(); }); };
  var form = h('div', { class: 'stack trig-form' },
    h('div', { class: 'spread trig-head', style: 'align-items:center' },
      // In a side panel its title is the panel's, and Close goes back.
      inPanel ? h('span') : h('div', null, h('button', { type: 'button', class: 'linkish', text: '← All triggers', onclick: done }), h('h1', { text: t ? t.name : from ? 'Copy of ' + from.name : 'New trigger for ' + w.name })),
      t ? h('div', { class: 'row', style: 'gap:12px' }, h('button', { type: 'button', class: 'btn small', text: 'Duplicate', title: 'A new trigger filled in from this one', onclick: function () {
        var holder = form.parentNode;
        if (!holder) return;
        holder.replaceChild(triggerBuilder(w, done, undefined, t, inPanel), form);
        window.scrollTo({ top: 0 });
      } }), h('span', { class: 'faint', text: [t.enabled ? 'On' : 'Paused', t.kind === 'watch' && t.lastPolledAt ? 'checked ' + ago(t.lastPolledAt) : null, (t.handledTotal || 0) + ' handled'].filter(Boolean).join(' · ') })) : null),
    h('section', { class: 'trig-says', 'aria-label': 'In plain words' }, h('span', { class: 'label', text: 'In plain words' }), says),
    settingRow('Name', 'How it shows in the list and on what it delivers.', [name]),
    settingRow('What sets it off', t ? kindOf[1] + ': ' + kindOf[2].charAt(0).toLowerCase() + kindOf[2].slice(1) + ' Fixed once saved.' : 'Something new in a tool, another system telling us, or something in Slack.', [kinds, kindBody]),
    instrStep,
    decideStep,
    settingRow('Where the result goes', 'Everything it delivers is also kept in the Library.', [
      h('label', { class: 'field' }, 'The worker delivers it itself', itself),
      h('label', { class: 'field' }, 'Also post in a Slack channel', postTo),
      h('label', { class: 'toggle' }, dmMe, h('span', { text: 'DM me in Slack' })),
      threadRow, rehearseRow]),
    settingRow('Limit', 'Keeps cost in check if a tool floods it.', [h('label', { class: 'row', style: 'gap:10px;align-items:center;font-size:14px' }, 'At most', perDay, 'a day')]),
    t ? settingRow('Pause or remove', 'Pausing keeps it as it is. What it already delivered stays in the Library either way.', [
      h('div', { class: 'row' },
        h('button', { class: 'btn', text: t.enabled ? 'Pause trigger' : 'Turn it back on', onclick: function () { act('/api/triggers/' + encodeURIComponent(t.id), { patch: { enabled: !t.enabled } }); } }),
        h('button', { class: 'btn danger', text: 'Remove trigger', onclick: function () { if (window.confirm('Remove “' + t.name + '”? What it already delivered stays in the Library.')) act('/api/triggers/' + encodeURIComponent(t.id) + '/remove', {}); } })),
      stopOut], { danger: true }) : null,
    h('div', { class: 'form-foot trig-foot' }, save, h('button', { class: 'btn quiet', text: 'Cancel', onclick: done }), from && !t ? h('span', { class: 'faint', style: 'font-size:12.5px', text: 'A copy of ' + from.name + '. Saving adds a new trigger; the original stays as it is.' }) : null, out));
  form.addEventListener('input', syncSays);
  form.addEventListener('change', syncSays);
  form.addEventListener('click', function () { setTimeout(syncSays, 0); });
  syncSays();
  return form;
}

/// opts.inline: shown inside a Setup step, so an empty list stays a list
/// with Add, rather than opening the builder over the step.
function triggersView(w, d, opts) {
  var list = d.triggers || [];
  var v = d.value;
  var root = h('div', { class: 'stack', style: 'gap:16px' });
  var close = function () { state.triggerOpen = false; render(); };
  // A form open is the whole tab: the stats, the list and Add are for
  // browsing, and only get in the way of the one trigger being edited.
  // The form takes the tab's place, so it already starts at the top of the
  // tab: no scroll, which would collapse the pinned worker header. Only a
  // long list scrolled past goes back up, to show the form's top.
  var focus = function (form) {
    root.textContent = ''; root.appendChild(form);
    var head = document.querySelector('.wk-sticky');
    if (root.getBoundingClientRect().top < (head ? head.getBoundingClientRect().bottom : 0)) window.scrollTo({ top: 0 });
  };
  // In a Setup step the form opens in a side panel over the step, so the
  // step stays put behind it and the saved trigger shows in its list.
  var inline = !!(opts && opts.inline);
  var inPanel = function (title, make) {
    var shut = null;
    shut = openReader(title, 'Saving adds it to When it works. Esc or Close leaves it unsaved.', function (put) {
      put([make(function () { if (shut) shut(); state.triggerOpen = false; render(); })]);
    }, null);
  };
  var showBuilder = inline
    ? function () { inPanel('New trigger for ' + w.name, function (done) { return triggerBuilder(w, done, undefined, undefined, true); }); }
    : function () { focus(triggerBuilder(w, close)); };
  var editOne = function (t) {
    if (inline) inPanel(t.name, function (done) { return triggerBuilder(w, done, t, undefined, true); });
    else focus(triggerBuilder(w, render, t));
  };
  var copyOne = function (t) {
    if (inline) inPanel('Copy of ' + t.name, function (done) { return triggerBuilder(w, done, undefined, t, true); });
    else focus(triggerBuilder(w, render, undefined, t));
  };
  // Asked for from elsewhere ("Add a trigger"): open it rather than make
  // them click again; on the Triggers page, also when there's none yet.
  if (inline && w.youManage && state.triggerOpen) { state.triggerOpen = false; setTimeout(showBuilder, 0); }
  if (!inline && w.youManage && (state.triggerOpen || !list.length)) {
    state.triggerOpen = false;
    root.appendChild(triggerBuilder(w, close));
    return root;
  }
  append(root, [
    v ? h('div', { class: 'kpis' },
      h('div', { class: 'kpi' }, kpiIcon('bolt', 'ok'), h('span', { class: 'k', text: 'Handled this month' }), h('span', { class: 'v', text: String(v.handled) })),
      h('div', { class: 'kpi' }, kpiIcon('clock', 'info'), h('span', { class: 'k', text: 'Typical time' }), h('span', { class: 'v', text: v.medianMinutes == null ? '—' : v.medianMinutes < 1 ? '<1 min' : Math.round(v.medianMinutes) + ' min' })),
      h('div', { class: 'kpi' }, kpiIcon('bars', 'violet'), h('span', { class: 'k', text: 'Cost per item' }), h('span', { class: 'v', text: v.costPerItemUSD == null ? '—' : money(v.costPerItemUSD) })),
      h('div', { class: 'kpi' }, kpiIcon('up', 'violet'), h('span', { class: 'k', text: 'Rated useful' }), h('span', { class: 'v', text: v.rated ? Math.round((100 * v.useful) / v.rated) + '%' : '—' }))) : null,
    h('div', { class: 'spread', style: 'align-items:center' },
      h('p', { class: 'muted', text: list.length ? 'What sets ' + w.name + ' off on its own' + (/when asked/i.test(w.schedule) ? '.' : ', besides its schedule (' + w.schedule.toLowerCase() + ').') : w.name + ' only works on its schedule (' + w.schedule.toLowerCase() + ') and when asked. Give it a trigger so it acts the moment work shows up.' }),
      w.youManage ? h('button', { class: 'btn go', onclick: showBuilder }, icon('bolt', 15), 'Add a trigger') : null),
    list.map(function (t) { return triggerRow(t, w.youManage, w.youManage ? function () { editOne(t); } : null, w.youManage ? function () { copyOne(t); } : null); })]);
  return root;
}

