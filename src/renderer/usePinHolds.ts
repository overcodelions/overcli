import { useMemo } from 'react';
import { useFlowsStore } from './flowsStore';
import { pinHolds, type PinHolds } from './pinnedWork';
import { useStore } from './store';

/// What pins hold right now, for code outside React.
export function currentPinHolds(): PinHolds {
  const { settings, projects, workspaces } = useStore.getState();
  return pinHolds({
    pinned: settings.pinnedWork,
    owners: [...projects, ...workspaces],
    runs: Object.values(useFlowsStore.getState().runs),
  });
}

export function usePinHolds(): PinHolds {
  const pinned = useStore((s) => s.settings.pinnedWork);
  const projects = useStore((s) => s.projects);
  const workspaces = useStore((s) => s.workspaces);
  const runs = useFlowsStore((s) => s.runs);
  return useMemo(
    () => pinHolds({ pinned, owners: [...projects, ...workspaces], runs: Object.values(runs) }),
    [pinned, projects, workspaces, runs],
  );
}
