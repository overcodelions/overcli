// Feeds the menu-bar item and the floating status pill (see
// shared/statusSurface.ts) from the main window's state, and carries out what
// they ask for.
//
// The summary is built here (statusSummary.ts), not in main, because this is
// where a conversation's running state and pending requests live, and where
// flow runs are kept. Answers
// from the pill come back through `runStatusAction`, which re-checks the
// request is still waiting and then calls the same store actions the chat's
// cards call — so an approval from another screen is the same approval,
// never a shortcut.

import { useEffect } from 'react';
import type { UUID } from '@shared/types';
import type { StatusAction } from '@shared/statusSurface';
import { buildStatusSummary, isOrgStepWaiting, isStillPending } from './statusSummary';
import { useFlowsStore } from './flowsStore';
import { openOvergo } from './components/workers/org/OvergoPill';
import { orgCall, useOrgTab, type OrgWaiting } from './components/workers/org/orgTabStore';
import { navigateToTab } from './navHistory';
import { runTouchedAtFrom } from './runTouched';
import { useRunnersStore } from './runnersStore';
import { useStore } from './store';

export async function runStatusAction(action: StatusAction): Promise<void> {
  const store = useStore.getState();
  if (action.type === 'open') {
    store.selectConversation(action.conversationId);
    return;
  }
  if (action.type === 'orgDecide') {
    // Only the step that was shown: the lists here can be a refresh behind,
    // and the run may have moved on to another approval. Asked afresh, and
    // the server checks the step again (older ones only know the run).
    const org = useOrgTab.getState();
    const { serverId, runId, stepId, since, approve } = action;
    const now = await orgCall(serverId, 'GET', '/api/waiting');
    if (!now.ok || !Array.isArray(now.data) || !isOrgStepWaiting(now.data as OrgWaiting[], action)) {
      void org.refreshNeeds();
      return;
    }
    const res = await orgCall(serverId, 'POST', '/api/approval', { runId, stepId, since, approve });
    // Refused by the server (not yours to decide, signed out): the row stays,
    // and Review opens the run, where the reason shows.
    if (!res.ok) console.warn('overgo approval from the status pill failed:', res.error);
    void org.refreshNeeds();
    return;
  }
  if (action.type === 'openOrg') {
    openOvergo({ serverId: action.serverId, workerId: action.workerId, runId: action.runId });
    return;
  }
  if (action.type === 'openRun') {
    // The run pane, as the title bar's alert opens it: Continue lives there.
    const flows = useFlowsStore.getState();
    if (!flows.runs[action.runId]) return;
    navigateToTab(() => {
      flows.closeEditor();
      flows.setActiveRun(action.runId);
      store.setDetailMode('flows');
    });
    return;
  }
  if (action.type !== 'answer') return;
  const runner = useRunnersStore.getState().runners[action.conversationId];
  if (!runner?.isRunning || !isStillPending(runner.events, action.approval)) return;
  if (action.approval.kind === 'permission') {
    await store.respondPermission(action.conversationId, action.approval.requestId, action.allow);
  } else {
    await store.respondCodexApproval(
      action.conversationId,
      action.approval.callId,
      action.approval.codexKind,
      action.allow,
    );
  }
}

const PUBLISH_EVERY_MS = 300;

/// Publish the summary while the main window is up, and carry out the pill's
/// and the tray's actions. Mounted once, by App.
export function useStatusFeed(): void {
  useEffect(() => {
    const errorSeenAt: Record<UUID, number> = {};
    let last = '';
    let timer: ReturnType<typeof setTimeout> | null = null;

    const publish = () => {
      timer = null;
      const s = useStore.getState();
      const runners = useRunnersStore.getState().runners;
      const flows = useFlowsStore.getState();
      const org = useOrgTab.getState();
      const now = Date.now();
      for (const [id, r] of Object.entries(runners)) {
        if (r.errorMessage && !r.isRunning) errorSeenAt[id] ??= now;
        else delete errorSeenAt[id];
      }
      const summary = buildStatusSummary({
        projects: s.projects,
        workspaces: s.workspaces,
        runners,
        lastSelectedAt: s.lastSelectedAt,
        errorSeenAt,
        runs: flows.runs,
        runOpenedAt: flows.lastOpenedAtByRun,
        touchedAt: runTouchedAtFrom(s.projects, s.workspaces, flows.lastOpenedAtByRun),
        org: { servers: org.servers, waiting: org.waiting, proposals: org.proposals, desktop: org.desktop },
        now,
      });
      const json = JSON.stringify(summary);
      if (json === last) return;
      last = json;
      void window.overcli.invoke('status:publish', summary);
    };
    const schedule = () => {
      if (timer == null) timer = setTimeout(publish, PUBLISH_EVERY_MS);
    };

    const unsubStore = useStore.subscribe(schedule);
    const unsubRunners = useRunnersStore.subscribe(schedule);
    const unsubFlows = useFlowsStore.subscribe(schedule);
    const unsubOrg = useOrgTab.subscribe(schedule);
    // The title bar refreshes overgo's needs-you lists only while this window
    // is showing. Covered by other apps is exactly when the pill matters, so
    // while hidden the feed keeps them fresh on the same two-minute beat.
    const orgBeat = setInterval(() => {
      if (document.hidden && useOrgTab.getState().servers.length > 0) void useOrgTab.getState().refreshNeeds();
    }, 2 * 60_000);
    // Failed and finished rows age out on their own; nothing else would
    // re-run the feed.
    const tick = setInterval(schedule, 60_000);
    const unsubMain = window.overcli.onMainEvent((e) => {
      if (e.type === 'statusAction') void runStatusAction(e.action);
    });
    schedule();
    return () => {
      unsubStore();
      unsubRunners();
      unsubFlows();
      unsubOrg();
      clearInterval(orgBeat);
      unsubMain();
      clearInterval(tick);
      if (timer != null) clearTimeout(timer);
    };
  }, []);
}
