import type { HeapSnapshot } from '../prepare/heap-snapshot.js';
import { subjectHolderEntries, type HeapSnapshotSubject } from '../prepare/heap-snapshot-holders.js';

export const methods = {
    // The holders of an entry of the dictionary in a heap snapshot: kind is "module", "package", "category"
    // or "callFrame"
    heapSnapshotHolders(snapshot: HeapSnapshot, kind: HeapSnapshotSubject['kind'], entry: HeapSnapshotSubject['entry']) {
        return subjectHolderEntries(snapshot, { kind, entry } as HeapSnapshotSubject);
    }
};
