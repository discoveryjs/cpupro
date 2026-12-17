import assert from 'node:assert/strict';
import { test } from 'vitest';
import { extractFromHeapSnapshot } from './formats/heap-snapshot.js';
import { HeapSnapshot } from './heap-snapshot.js';
import { Dictionary } from './dictionary.js';
import { noopWorkHandler } from './misc/work.js';
import type { CallTree } from './computations/call-tree.js';
import type { TreeMetrics } from './computations/metrics.js';
import type { CpuProNode, CpuProThread } from './types.js';
import { createHeapSnapshot, decodeHeapSnapshot } from '../../test/fixtures/heap-snapshot.js';
import { sum } from '../../test/helpers/values.js';

// A root holding Foo, a string and a detached div; Foo holds Bar, which holds a string of the other string's
// content; Foo and Bar share a shape, their "map" edges go last; the div holds a detached text node.
// Retained sizes: Foo 138 (with Bar 120 and the shape), the div 55, the string of the root 30
const snapshotJson = createHeapSnapshot(
    [
        9, 1, 1, 0, 3, 0,
        3, 2, 3, 10, 2, 0,
        3, 3, 5, 100, 2, 0,
        2, 4, 7, 20, 0, 0,
        2, 4, 9, 30, 0, 0,
        0, 5, 11, 8, 0, 0,
        8, 6, 13, 50, 1, 2,
        8, 7, 15, 5, 0, 2
    ],
    [
        2, 8, 6, 2, 9, 24, 2, 10, 36,
        1, 0, 12, 3, 11, 30,
        1, 0, 18, 3, 11, 30,
        1, 0, 42
    ],
    ['<dummy>', '', 'Foo', 'Bar', 'text', 'system / Map', 'HTMLDivElement', 'Text', 'a', 'b', 'c', 'map']
);

async function createSnapshot() {
    const decoded = await decodeHeapSnapshot(snapshotJson);

    return HeapSnapshot.create(
        extractFromHeapSnapshot(decoded),
        { profiles: [] } as unknown as CpuProThread,
        new Dictionary(() => {}),
        null,
        noopWorkHandler
    );
}

// The name of every node of a tree with its samples, self and total values
function treeRows(tree: CallTree<CpuProNode>, metrics: TreeMetrics<CpuProNode>, nodeName: (index: number) => string) {
    const rows: [string, number, number, number][] = [];

    for (let i = 0; i < tree.nodes.length; i++) {
        const { samples, selfValue, totalValue } = metrics.getMetrics(i);

        rows.push([nodeName(i), samples, selfValue, totalValue]);
    }

    return rows;
}

test('groups of heap snapshot objects', async () => {
    const snapshot = await createSnapshot();

    // Bar and the shape are in Foo's retained size, the text node in the div's
    assert.deepEqual(snapshot.largestObjects, [1, 6, 4]);
    assert.deepEqual(
        { objectCount: snapshot.duplicateStrings.objectCount, wasted: snapshot.duplicateStrings.wasted },
        { objectCount: 2, wasted: 25 }
    );
    assert.deepEqual(snapshot.duplicateStrings.groups, [{ value: 'text', count: 2, selfSize: 50, wasted: 25 }]);
    assert.deepEqual(snapshot.detached, { objectCount: 2, roots: [6] });
    assert.deepEqual(snapshot.shapes.groups, [{ shape: 5, object: 1, count: 2, selfSize: 110 }]);
});

// The div and its text node are a detached tree, the two strings of one content duplicates; a filter of groups
// selects the objects of any of its groups
test('groups of heap snapshot objects filter the holder breakdown', async () => {
    const snapshot = await createSnapshot();
    const { groupFilter, populationFiltered } = snapshot.breakdown;
    const selfSize = () => sum(populationFiltered.samplesTotal);

    assert.deepEqual(snapshot.nodeGroups, new Uint8Array([0, 0, 0, 2, 2, 0, 1, 1]));

    groupFilter.setSelection('include', ['detached']);
    assert.equal(selfSize(), 55);

    groupFilter.setSelection('include', ['detached', 'duplicate-strings']);
    assert.equal(selfSize(), 105);

    groupFilter.setSelection('exclude', ['other']);
    assert.equal(selfSize(), 105);

    groupFilter.allowAll();
    assert.equal(selfSize(), 223);
});

// The dominator tree by classes: Foo dominates Bar, Bar's string and the shape; the root the other string and the div,
// which dominates its text node. The strings are of two paths, the class takes both
test('the dominator tree of a heap snapshot aggregated by classes, and the retaining paths of a class', async () => {
    const snapshot = await createSnapshot();
    const { tree, metrics, classMetrics } = snapshot.classTree;
    const stringClass = snapshot.classes.find(nodeClass => nodeClass.name === '(string)')!;
    const retainingPaths = stringClass.retainingPaths;
    const nameOf = (index: number) => tree.dictionary[tree.nodes[index]].name;
    const pathOf = (index: number): string => {
        if (index === 0) {
            return nameOf(0);
        }

        return pathOf(tree.parent[index]) + ' / ' + nameOf(index);
    };
    const pathNodeName = (index: number) => retainingPaths.tree.dictionary[retainingPaths.tree.nodes[index]].name;

    assert.deepEqual(treeRows(tree, metrics, pathOf), [
        ['(synthetic)', 1, 0, 223],
        ['(synthetic) / Foo', 1, 10, 138],
        ['(synthetic) / Foo / Bar', 1, 100, 120],
        ['(synthetic) / Foo / Bar / (string)', 1, 20, 20],
        ['(synthetic) / Foo / (hidden)', 1, 8, 8],
        ['(synthetic) / (string)', 1, 30, 30],
        ['(synthetic) / HTMLDivElement', 1, 50, 55],
        ['(synthetic) / HTMLDivElement / Text', 1, 5, 5]
    ]);
    assert.equal(classMetrics.totalValues[stringClass.index], 50);
    assert.deepEqual(treeRows(retainingPaths.tree, retainingPaths.metrics, pathNodeName), [
        ['(string)', 2, 50, 50],
        ['Bar', 1, 20, 20],
        ['Foo', 1, 20, 20],
        ['(synthetic)', 1, 20, 20],
        ['(synthetic)', 1, 30, 30]
    ]);
});
