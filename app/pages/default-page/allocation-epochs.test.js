import assert from 'node:assert/strict';
import { test } from 'vitest';
import jora from 'jora';
import { methods } from '../../jora/index.mjs';
import { createLineFixture } from '../../../test/fixtures/profile.js';
import { scopeContext } from '../../../test/fixtures/lines.js';
import { findColumn, findView } from '../../../test/helpers/view-config.js';
import { allocationEpochs } from './allocation-epochs.js';

const query = jora.setup({ methods });
const table = findView(allocationEpochs, { view: 'table' });

test('an epoch is named by the collection its allocations were born after', () => {
    const label = query(findColumn(table, 'Born after').content.slice('text:'.length));

    assert.deepEqual([
        { type: 0, epoch: 10 },
        { type: 1, epoch: 11 },
        { type: 2, epoch: 12 }
    ].map(marker => label({ marker })), ['start', 'minor #11', 'major #12']);
});

test('selecting an epoch selects its range of the memline', async () => {
    const { line, breakdown } = await createLineFixture({ type: 'memline', values: new Uint32Array([16, 32, 48, 64]) });
    const select = findView(findColumn(table, '').content, { view: 'button' });

    select.onClick(null, { range: { start: 48, end: 160 } }, scopeContext(breakdown));
    assert.deepEqual(line.range.selection.ranges, [{ start: 48, end: 160 }]);
});
