import assert from 'node:assert/strict';
import { test } from 'vitest';
import jora from 'jora';
import { methods } from '../../jora/index.mjs';
import { createLineFixture } from '../../../test/fixtures/profile.js';
import { scopeContext } from '../../../test/fixtures/lines.js';
import { contentQuery, findColumn, findView } from '../../../test/helpers/view-config.js';
import { allocationEpochs } from './allocation-epochs.js';

const query = jora.setup({ methods });
const table = findView(allocationEpochs, { view: 'table' });

test('an epoch is named by the collection its allocations were born after', () => {
    const label = contentQuery(query, findColumn(table, 'Born after').content);
    const markers = [
        { type: 0, epoch: 10 },
        { type: 1, epoch: 11 },
        { type: 2, epoch: 12 }
    ];
    const markerLabel = marker => label({ marker });

    assert.deepEqual(markers.map(markerLabel), ['start', 'minor #11', 'major #12']);
});

test('selecting an epoch selects its range of the memline', async () => {
    const { line, breakdown } = await createLineFixture({ type: 'memline', values: new Uint32Array([16, 32, 48, 64]) });
    const select = findView(findColumn(table, '').content, { view: 'button' });

    select.onClick(null, { range: { start: 48, end: 160 } }, scopeContext(breakdown));
    assert.deepEqual(line.range.selection.ranges, [{ start: 48, end: 160 }]);
});

test('clicking the mark of an epoch selects its interval of the scope line', async () => {
    const { line, breakdown } = await createLineFixture({ type: 'memline', values: new Uint32Array([16, 32, 48, 64]) });
    const marks = findView(allocationEpochs, { view: 'line-intervals' });
    const listeners = {};
    const el = { addEventListener: (type, listener) => listeners[type] = listener };

    marks.itemConfig.postRender(el, null, { start: 16, end: 96 }, scopeContext(breakdown));
    listeners.click();
    assert.deepEqual(line.range.selection.ranges, [{ start: 16, end: 96 }]);
});
