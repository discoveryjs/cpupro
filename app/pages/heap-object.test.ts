import assert from 'node:assert/strict';
import { test } from 'vitest';
import jora from 'jora';
import prepare from '../setup-prepare.mjs';
import { allocationSiteContent, heapHolderLocation, heapObjectLink } from './default-page/heap-snapshot.js';
import { evaluateModule } from '../../test/helpers/evaluate-module.js';
import { createHeapSnapshot, decodeHeapSnapshot } from '../../test/fixtures/heap-snapshot.js';

let page: { data: string };

evaluateModule(new URL('./heap-object.js', import.meta.url), {
    allocationSiteContent,
    heapHolderLocation,
    heapObjectLink,
    discovery: {
        page: {
            define(name: string, config: typeof page) {
                assert.equal(name, 'heap-object');
                page = config;
            }
        }
    }
});

// A root holding Foo of id 7
const snapshot = createHeapSnapshot([9, 1, 1, 0, 1, 0, 3, 2, 7, 16, 0, 0], [2, 2, 6], ['<dummy>', '', 'Foo']);
const prepareOptions = {
    rejectData: (reason: string) => assert.fail(reason),
    markers: new Proxy({}, { get: () => () => {} }),
    setWorkTitle: async () => {}
} as unknown as Parameters<typeof prepare>[1];

// The page takes the object of a snapshot by the id in its reference
test('the heap object page finds an object by its id', async () => {
    const data = await prepare(await decodeHeapSnapshot(snapshot), prepareOptions);
    const query = jora(page!.data);

    assert.equal(query(data, { id: '7' }), data.heapSnapshots[0].objects[1]);
    assert.equal(query(data, { id: '3' }), undefined);
});
