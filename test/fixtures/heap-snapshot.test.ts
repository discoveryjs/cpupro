import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createHeapSnapshot, decodeHeapSnapshot } from './heap-snapshot.js';

test('a heap snapshot fixture decodes to its nodes, edges and strings, counted by their fields', async () => {
    // A root holding an object by a property
    const snapshot = createHeapSnapshot([9, 1, 1, 0, 1, 0, 3, 2, 3, 16, 0, 0], [2, 2, 6], ['<dummy>', '', 'Foo']);
    const decoded = await decodeHeapSnapshot(snapshot);

    assert.equal(snapshot.snapshot.node_count, 2);
    assert.equal(snapshot.snapshot.edge_count, 1);
    assert.deepEqual(Array.from(decoded.nodes.columns.self_size), [0, 16]);
    assert.deepEqual(Array.from(decoded.edges.columns.to_node), [1]);
    assert.deepEqual(decoded.strings.values, ['<dummy>', '', 'Foo']);
});
