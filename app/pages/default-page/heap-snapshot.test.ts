import assert from 'node:assert/strict';
import { test } from 'vitest';
import jora from 'jora';
import { Model } from '@discoveryjs/discovery/lib/main/model.js';
import { findView, propertyQuery } from '../../../test/helpers/view-config.js';
import { importDefinitions } from '../../../test/helpers/discovery-definitions.js';

const pages = await importDefinitions('page', async () => {
    await import('../heap-snapshot.js');
    await import('../heap-object.js');
}) as Map<string, { data: string }>;

const { heapObjectLink, heapSnapshotHoldersExpand } = await import('./heap-snapshot.js');
const model = new Model();
const modelQuery = (query: string) => (data: unknown) => model.query(query, data);

// The page an href of a page link leads to, and the data of the page for the id of the href in the data of the model
function followLink(href: string, data: unknown) {
    const [, page, id] = href.match(/^#([^:]+):(.*)$/)!;
    const pageData = jora(pages.get(page)!.data);

    return {
        page,
        data: pageData(data, { id })
    };
}

// The link of a snapshot's holders on an entry page leads to the page of the snapshot of its index in the data,
// a link of the model's pages
test('the heap snapshot link of an entry page leads to the snapshot page', () => {
    const link = findView(heapSnapshotHoldersExpand('module'), { view: 'link' });
    const href = propertyQuery(modelQuery, link.href)({ index: 1 }) as string;
    const heapSnapshots = [{ name: 'first' }, { name: 'second' }];
    const target = followLink(href, { heapSnapshots });

    assert.equal(target.page, 'heap-snapshot');
    assert.equal(target.data, heapSnapshots[1]);
});

// The link of an object leads to the page of the object of its id in the snapshot's heap
test('the link of a heap object leads to the object page', () => {
    const href = propertyQuery(modelQuery, heapObjectLink.href)({ id: 7 }) as string;
    const objects = [{ name: 'first' }, { name: 'second' }];
    const heapSnapshots = [{ nodes: { columns: { id: Float64Array.of(3, 7) } }, objects }];
    const target = followLink(href, { heapSnapshots });

    assert.equal(target.page, 'heap-object');
    assert.equal(target.data, objects[1]);
});
