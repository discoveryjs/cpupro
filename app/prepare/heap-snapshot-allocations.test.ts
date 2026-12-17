import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ProfileMemline } from './lines/types.js';
import { linkHeapSnapshotAllocations } from './heap-snapshot-allocations.js';

// A memline of allocations by their IDs, consecutive or not, with pairs of allocation IDs and object IDs
function memlineOf(allocationIds: number[], pairs: [number, number][], consecutive: boolean) {
    return {
        values: new Uint32Array(allocationIds.length),
        allocationIds: Uint32Array.from(allocationIds),
        firstAllocationId: consecutive
            ? allocationIds[0]
            : null,
        allocationHeapObjectIds: {
            allocationIds: Uint32Array.from(pairs, pair => pair[0]),
            heapObjectIds: Uint32Array.from(pairs, pair => pair[1])
        }
    } as unknown as ProfileMemline;
}

// Nodes of IDs ascending but for a descent; pairs in no order: allocation 13 came again after a reset of IDs and
// links the object of its latest pair, allocations 11 and 15 link one object, allocation 99 isn't of the memline,
// and object 70 is of no node
test.each([
    { consecutive: true, allocationIds: [10, 11, 12, 13, 14, 15] },
    { consecutive: false, allocationIds: [10, 11, 12, 13, 14, 15] }
])('objects link the allocations paired with their IDs, consecutive IDs: $consecutive', ({ consecutive, allocationIds }) => {
    const nodeIds = Uint32Array.of(1, 5, 9, 3, 7, 11);
    const memline = memlineOf(allocationIds, [
        [14, 11],
        [13, 1],
        [11, 9],
        [99, 5],
        [12, 70],
        [15, 9],
        [13, 7],
        [10, 3]
    ], consecutive);
    const links = linkHeapSnapshotAllocations(nodeIds, memline)!;
    const pairs = Array.from(links.nodes, (node, link) => [nodeIds[node], allocationIds[links.allocations[link]]]);

    assert.deepEqual(Array.from(links.nodes), [2, 2, 3, 4, 5]);
    assert.deepEqual(pairs, [[9, 11], [9, 15], [3, 10], [7, 13], [11, 14]]);
});

test('a memline without pairs links no objects', () => {
    const memline = { ...memlineOf([10], [], true), allocationHeapObjectIds: null };

    assert.equal(linkHeapSnapshotAllocations(Uint32Array.of(1), memline), null);
});
