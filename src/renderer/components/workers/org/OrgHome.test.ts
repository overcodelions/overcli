// The home page's grouping of deliveries: a run of the same worker's work,
// close together, reads as one row.

import { describe, expect, it } from 'vitest';
import type { OrgServerStatus } from '@shared/types';
import { groupDelivered } from './OrgHome';
import type { OrgWorkItem } from './orgTabStore';

const acme = { id: 'primary' } as OrgServerStatus;
const labs = { id: 'labs' } as OrgServerStatus;
const at = (min: number) => 1_000_000_000 - min * 60_000;
const d = (server: OrgServerStatus, workerId: string, min: number) => ({ server, item: { entryId: `${workerId}-${min}`, workerId, workerName: workerId, title: 't', at: at(min) } as OrgWorkItem });

describe('groupDelivered', () => {
  it('groups one worker’s deliveries minutes apart, and nothing else', () => {
    const groups = groupDelivered([d(acme, 'greta', 0), d(acme, 'greta', 1), d(acme, 'greta', 2), d(acme, 'mario', 3), d(acme, 'greta', 4), d(labs, 'greta', 5), d(labs, 'greta', 30)]);
    expect(groups.map((g) => g.map((x) => x.item.entryId))).toEqual([['greta-0', 'greta-1', 'greta-2'], ['mario-3'], ['greta-4'], ['greta-5'], ['greta-30']]);
  });
});
