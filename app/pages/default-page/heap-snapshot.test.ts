import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import jora from 'jora';
import { Model } from '@discoveryjs/discovery/lib/main/model.js';
import { findView, propertyQuery } from '../../../test/helpers/view-config.js';

const pages = new Map();

vi.stubGlobal('discovery', { page: { define: (name: string, config: object) => pages.set(name, config) } });
try {
    await import('../heap-snapshot.js');
} finally {
    vi.unstubAllGlobals();
}

const { heapSnapshotHoldersExpand } = await import('./heap-snapshot.js');

// The link of a snapshot's holders on an entry page leads to the page of the snapshot of its index in the data,
// a link of the model's pages
test('the heap snapshot link of an entry page leads to the snapshot page', () => {
    const link = findView(heapSnapshotHoldersExpand('module'), { view: 'link' });
    const model = new Model();
    const modelQuery = (query: string) => (data: unknown) => model.query(query, data);
    const href = propertyQuery(modelQuery, link.href)({ index: 1 }) as string;
    const [, page, id] = href.match(/^#([^:]+):(.*)$/)!;
    const heapSnapshots = [{ name: 'first' }, { name: 'second' }];

    assert.equal(page, 'heap-snapshot');
    assert.equal(jora(pages.get(page).data)({ heapSnapshots }, { id }), heapSnapshots[1]);
});
