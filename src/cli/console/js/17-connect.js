// ---- connect ---------------------------------------------------------

function codeBlock(text) {
  var b = h('button', { class: 'btn small', text: 'Copy' });
  b.onclick = function () { copyText(text, b, 'Copy'); };
  return h('div', { class: 'code' }, h('pre', { text: text }), b);
}

function viewConnect() {
  var base = location.origin.replace('//0.0.0.0', '//localhost');
  var mcp = base + '/mcp';
  // Each tool gets a key of its own, made here and shown once, so signing
  // out this browser (or one tool) leaves the others working.
  var keys = {};
  var tok = '';
  var buildClients = function () { return [
    { id: 'claude-code', label: 'Claude Code', steps: [
      'Run this once on your machine. It adds your org as an MCP server for every project:',
      'claude mcp add --transport http --scope user overgo ' + mcp + ' \\\n  --header "Authorization: Bearer ' + tok + '"',
      'Then ask Claude Code: “what’s waiting on me in overgo?”, “hire me a competitive analyst” or “what did Luke deliver this week?”'] },
    { id: 'claude-desktop', label: 'Claude Desktop', steps: [
      'Add this to claude_desktop_config.json (Settings, Developer, Edit Config), then restart Claude:',
      JSON.stringify({ mcpServers: { overgo: { command: 'npx', args: ['-y', 'mcp-remote', mcp, '--header', 'Authorization:Bearer ' + tok] } } }, null, 2),
      'mcp-remote connects Claude Desktop to this server and needs Node.js on your machine.'] },
    { id: 'codex', label: 'Codex', steps: [
      'Put your token in your shell profile:',
      'export OVERCLI_ORG_TOKEN=' + tok,
      'Then add this to ~/.codex/config.toml:',
      '[mcp_servers.overgo]\nurl = "' + mcp + '"\nbearer_token_env_var = "OVERCLI_ORG_TOKEN"'] },
    { id: 'app', label: 'overcli app', steps: [
      'In the overcli app, open Settings, Your org, paste this address and press Sign in. Your browser opens here to confirm it\u2019s you; there is nothing to copy.',
      base,
      'Then any worker you built can join the org: open it, and on its Share card choose Publish to your org. From a terminal:',
      'export OVERCLI_ORG_URL=' + base + '\nexport OVERCLI_ORG_TOKEN=' + tok + '\novercli workers push "Worker name"'] },
    { id: 'slack', label: 'Slack', steps: [
      'Nothing to set up: if your admin connected Slack, these work in any channel or DM:',
      // Kept in step with the Slack help (slackCommands.ts HELP).
      [
        '/worker                          your workers',
        '/worker waiting                  what’s waiting on you',
        '/worker <name>                   one worker',
        '/worker <name> <text>            ask it to do something',
        '/worker <name> pause | resume    stop it, or start it again',
        '/worker <name> edit              change its job, trust, schedule, budget…',
        '/worker <name> changes [ticket]  what its run changed, with the diff',
        '/worker <name> track <ticket>    add a ticket to its change watch',
        '/team                            the teams you can see',
        '/team <name>: <task>             give a team a task',
        '/team new <what it’s for>        make a team from your workers',
        '/hire <job>                      hire a worker',
        '/overgo join                     ask to join, or get a new sign-in link'
      ].join('\n'),
      'Or just DM overgo: it finds the worker for what you ask. To follow a ticket, say “let me know when ACME-412 changes” (or “remind me when…”); “what am I following?” lists your tickets and threads.',
      'Questions, approvals and the work your workers propose arrive as DMs. Reply in the thread to answer, or press a button. Mentioning @overgo in a thread works too.'] }
  ]; };
  var CLIENTS = buildClients();
  var current = state.connectTab || CLIENTS[0].id;
  state.connectTab = null;
  var NEEDS_KEY = { 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop', codex: 'Codex', app: 'Terminal' };
  var body = h('div', { class: 'stack' });
  var tablist = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Where to connect' });
  var draw = function () {
    tablist.textContent = '';
    CLIENTS.forEach(function (c) { tablist.appendChild(h('button', { role: 'tab', 'aria-selected': c.id === current ? 'true' : 'false', text: c.label, onclick: function () { current = c.id; draw(); } })); });
    body.textContent = '';
    var device = NEEDS_KEY[current];
    if (device && !keys[current]) {
      var make = h('button', { class: 'btn go', text: 'Make a key for ' + device });
      var out = h('div');
      make.onclick = function () {
        var restore = busy(make, 'Making…');
        api('POST', '/api/devices', { device: device }).then(function (x) {
          restore();
          if (x.ok === false) { out.textContent = ''; out.appendChild(msg(x)); return; }
          keys[current] = x.token; draw();
        });
      };
      append(body, [h('p', { class: 'muted', text: device + ' needs a key of its own. It shows once, and you can sign it out from People without touching anything else.' }), h('div', null, make), out]);
      return;
    }
    tok = keys[current] || '';
    buildClients().filter(function (c) { return c.id === current; })[0].steps.forEach(function (s, i) {
      body.appendChild(i % 2 === 1 ? codeBlock(s) : h('p', { class: 'muted', text: s }));
    });
    if (device) body.appendChild(h('p', { class: 'faint', text: 'This key is shown once. Treat it like a password.' }));
    if (current === 'slack' && state.me.admin) body.insertBefore(slackSetup(), body.firstChild);
  };
  draw();
  return Promise.resolve([head('Connect', 'Use your org’s workers from Claude, Codex, the overcli app or Slack.'),
    h('section', { class: 'panel pad stack' },
      h('div', { class: 'spread', style: 'align-items:center' }, h('h2', { class: 'section-title', text: 'This server' }), h('span', { class: 'faint', text: state.me.org })),
      h('div', { class: 'ofacts', style: 'margin:0' }, fact('MCP address', mcp), fact('Console', base))),
    h('section', { class: 'panel pad stack' }, tablist, body),
    h('p', { class: 'faint', text: 'claude.ai connectors call from Anthropic’s cloud, so they can only reach this server if your admin has given it a public HTTPS address.' })]);
}

