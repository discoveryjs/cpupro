import type { HeapSnapshot } from '../prepare/heap-snapshot.js';
import { subjectHolderEntries, type HeapSnapshotSubject } from '../prepare/heap-snapshot-holders.js';
import { classAllocationSites } from '../prepare/heap-snapshot-allocations.js';

export const methods = {
    // The holders of an entry of the dictionary in a heap snapshot: kind is "module", "package", "category"
    // or "callFrame"
    heapSnapshotHolders(snapshot: HeapSnapshot, kind: HeapSnapshotSubject['kind'], entry: HeapSnapshotSubject['entry']) {
        return subjectHolderEntries(snapshot, { kind, entry } as HeapSnapshotSubject);
    },
    // The objects of a class of a heap snapshot by the sites of their allocations
    heapSnapshotAllocationSites(snapshot: HeapSnapshot, nodeClass: number) {
        return classAllocationSites(snapshot, nodeClass);
    }
};
