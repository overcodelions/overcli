// ---- shell -----------------------------------------------------------

/// The day's work up top; the org's setup in its own group, for admins.
function tabs() {
  /** @type {any[]} */
  var t = [
    { id: 'today', label: 'Inbox', icon: 'inbox', count: 'today' },
    { id: 'library', label: 'Library', icon: 'library' },
    { id: 'workers', label: 'Workers', icon: 'people', total: 'workers' },
    { id: 'teams', label: 'Teams', icon: 'team', total: 'teams' },
    { id: 'processes', label: 'Processes', icon: 'arrow', total: 'processes' },
    { id: 'reports', label: 'Reports', icon: 'bars' },
    { id: 'slack', label: 'Slack', icon: 'slack' }
  ];
  if (state.me && state.me.admin) {
    t.push('sep', { group: 'Organization' });
    t.push({ id: 'setup', label: 'Setup', icon: 'list', issue: 'setup' });
    t.push({ id: 'people', label: 'People', icon: 'person', count: 'people' });
    t.push({ id: 'admin', label: 'Activity', icon: 'doc' });
  }
  return t;
}

