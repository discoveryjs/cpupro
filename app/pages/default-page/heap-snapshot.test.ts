import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import jora from 'jora';
import { Model } from '@discoveryjs/discovery/lib/main/model.js';
import { findView, propertyQuery } from '../../../test/helpers/view-config.js';

const pages = new Map();

vi.stubGlobal('discovery', { page: { define: (name: string, config: object) => pages.set(name, config) } });
try {
    await import('../heap-snapshot.js');
    await import('../heap-object.js');
} finally {
    vi.unstubAllGlobals();
}

const { heapObjectLink, heapSnapshotHoldersExpand } = await import('./heap-snapshot.js');
const model = new Model();
const modelQuery = (query: string) => (data: unknown) => model.query(query, data);

// The link of a snapshot's holders on an entry page leads to the page of the snapshot of its index in the data,
// a link of the model's pages
test('the heap snapshot link of an entry page leads to the snapshot page', () => {
    const link = findView(heapSnapshotHoldersExpand('module'), { view: 'link' });
    const href = propertyQuery(modelQuery, link.href)({ index: 1 }) as string;
    const [, page, id] = href.match(/^#([^:]+):(.*)$/)!;
    const heapSnapshots = [{ name: 'first' }, { name: 'second' }];

    assert.equal(page, 'heap-snapshot');
    assert.equal(jora(pages.get(page).data)({ heapSnapshots }, { id }), heapSnapshots[1]);
});

// The link of an object leads to the page of the object of its id in the snapshot's heap
test('the link of a heap object leads to the object page', () => {
    const href = propertyQuery(modelQuery, heapObjectLink.href)({ id: 7 }) as string;
    const [, page, id] = href.match(/^#([^:]+):(.*)$/)!;
    const objects = [{ name: 'first' }, { name: 'second' }];
    const heapSnapshots = [{ nodes: { columns: { id: Float64Array.of(3, 7) } }, objects }];

    assert.equal(page, 'heap-object');
    assert.equal(jora(pages.get(page).data)({ heapSnapshots }, { id }), objects[1]);
});
