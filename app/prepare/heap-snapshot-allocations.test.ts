import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ProfileMemline } from './lines/types.js';
import type { HeapSnapshot } from './heap-snapshot.js';
import type { CpuProLocation } from './types.js';
import { NO_NODE } from './heap-snapshot-graph.js';
import {
    groupHeapSnapshotAllocations,
    linkHeapSnapshotAllocations,
    subjectAllocatedObjects
} from './heap-snapshot-allocations.js';

// A memline of allocations by their IDs, consecutive or not, with pairs of allocation IDs and object IDs
function memlineOf(allocationIds: number[], pairs: [number, number][], consecutive: boolean) {
    return {
        values: new Uint32Array(allocationIds.length),
        allocationIds: Uint32Array.from(allocationIds),
        firstAllocationId: consecutive
            ? allocationIds[0]
            : null,
        allocationHeapObjectMap: {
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

// V8 gives the objects of its heap odd IDs and native nodes even ones; a pair names a node of either kind, an ID
// beyond the nodes or between them names none
test('pairs link nodes of odd and even IDs, and no node for an ID of none', () => {
    const nodeIds = Uint32Array.of(1, 4, 3, 8, 7);
    const memline = memlineOf([10, 11, 12, 13, 14], [[10, 4], [11, 99], [12, 8], [13, 2], [14, 5]], true);
    const links = linkHeapSnapshotAllocations(nodeIds, memline)!;

    assert.deepEqual(Array.from(links.nodes), [1, 3]);
    assert.deepEqual(Array.from(links.allocations), [0, 2]);
});

test('a memline without pairs links no objects', () => {
    const memline = { ...memlineOf([10], [], true), allocationHeapObjectMap: null };

    assert.equal(linkHeapSnapshotAllocations(Uint32Array.of(1), memline), null);
});

// A snapshot of nodes 0-6 under the root 0: 1 keeps 2 alone, 3 keeps 4, 6 is out of reach. Allocations 0-5 are
// of site A but allocation 4 of site B; nodes 1, 2, 4 and 6 are of site A, node 2 of two allocations, node 5 of site B
test('the objects a site allocated: a retained size counted once under another object of the site', () => {
    const siteA = { callFrame: { module: {} } } as CpuProLocation;
    const siteB = { callFrame: { module: {} } } as CpuProLocation;
    const memline = {
        values: Uint32Array.of(8, 8, 8, 8, 8, 8),
        breakdowns: [{
            kind: 'location',
            population: { samples: Uint32Array.of(0, 0, 0, 0, 1, 0) },
            locations: { tree: { dictionary: [siteA, siteB], nodes: [0, 1] }, sampleToNode: Uint32Array.of(0, 1) }
        }]
    };
    const nodeClasses = Uint32Array.of(0, 1, 2, 1, 2, 1, 1);
    const links = {
        memline: memline as unknown as ProfileMemline,
        nodes: Uint32Array.of(1, 2, 2, 4, 5, 6),
        allocations: Uint32Array.of(0, 1, 2, 3, 4, 5)
    };
    const snapshot = {
        allocations: groupHeapSnapshotAllocations(links, nodeClasses, 3),
        nodes: { columns: { self_size: Uint32Array.of(0, 10, 20, 30, 40, 50, 60) } },
        dominators: Uint32Array.of(NO_NODE, 0, 1, 0, 3, 0, NO_NODE),
        retainedSizes: Float64Array.of(210, 30, 20, 70, 40, 50, 60),
        nodeHolders: Uint32Array.of(0, 2, 2, 0, 0, 0, 1),
        nodeClasses,
        holders: ['(root)', '(unknown)', 'f'],
        classes: ['(synthetic)', 'Foo', '(string)']
    } as unknown as HeapSnapshot;
    const allocated = subjectAllocatedObjects(snapshot, { kind: 'location', entry: siteA })!;

    assert.deepEqual(
        [allocated.count, allocated.selfSize, allocated.retainedSize],
        [4, 10 + 20 + 40 + 60, 30 + 40 + 60]
    );
    assert.deepEqual(allocated.holders, [
        { holder: '(unknown)', count: 1, selfSize: 60 },
        { holder: '(root)', count: 1, selfSize: 40 },
        { holder: 'f', count: 2, selfSize: 30 }
    ]);
    assert.deepEqual(allocated.classes, [
        { class: 'Foo', count: 2, selfSize: 70 },
        { class: '(string)', count: 2, selfSize: 60 }
    ]);
});
