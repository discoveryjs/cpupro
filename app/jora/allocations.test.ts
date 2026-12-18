import assert from 'node:assert/strict';
import { test } from 'vitest';
import { methods } from './allocations.js';
import { typeColor } from '../prepare/const.js';
import { createLineFixture } from '../../test/fixtures/profile.js';
import { EventSignatures, keyLineBySignatures } from '../prepare/lines/event-signatures.js';
import { createContext, createMappedSource, dictEntries, scopeContext } from '../../test/fixtures/lines.js';

test('birth epoch rows give each run its marker, its range on the memline axis and its sizes by lifespan', async () => {
    const { line, breakdown } = await createLineFixture({
        type: 'memline',
        values: new Uint32Array([16, 32, 48, 64])
    });
    const context = scopeContext(breakdown);
    const lifespans = ['alive', 'short-lived', 'long-lived'];
    const markers = [
        { epoch: 10, type: 0, lastAllocationId: 0 },
        { epoch: 11, type: 1, lastAllocationId: 7 },
        { epoch: 12, type: 2, lastAllocationId: 9 }
    ];
    const rows = () => methods.allocationBirthEpochRows.call({ context }).map(row => ({
        marker: row.marker,
        range: row.range,
        value: row.value,
        lifespans: row.lifespans.map(lifespan => [lifespan.entry, lifespan.value])
    }));

    line.attributes = [{
        name: 'allocationLifespan',
        keys: Uint32Array.of(1, 2, 0, 1),
        entries: dictEntries(lifespans),
        dict: lifespans
    }] as typeof line.attributes;
    // A run per marker, the marker without allocations of its own taking an empty one
    Object.assign(line, { allocationBirthEpochs: {
        name: 'birthEpoch',
        starts: Uint32Array.of(0, 2, 2),
        ends: Uint32Array.of(2, 2, 4),
        groups: Uint32Array.of(0, 1, 2),
        dict: markers
    } });

    assert.deepEqual(rows(), [
        {
            marker: markers[0],
            range: { start: 0, end: 48 },
            value: 48,
            lifespans: [['alive', 0], ['short-lived', 16], ['long-lived', 32]]
        },
        {
            marker: markers[1],
            range: { start: 48, end: 48 },
            value: 0,
            lifespans: [['alive', 0], ['short-lived', 0], ['long-lived', 0]]
        },
        {
            marker: markers[2],
            range: { start: 48, end: 160 },
            value: 112,
            lifespans: [['alive', 48], ['short-lived', 64], ['long-lived', 0]]
        }
    ]);

    // A filter of the memline rejects the long-lived allocation of the first run, a viewport leaves the second run out
    breakdown.populationViewport.filter.set({ key: 'events', domain: 'event', size: 4, accepts: Uint8Array.of(1, 0, 1, 1) });
    assert.deepEqual(rows().map(row => row.value), [16, 0, 112]);
    breakdown.populationViewport.setRanges([{ start: 0, end: 48 }]);
    assert.deepEqual(rows().map(row => row.value), [16, 0, 0]);
});

test('birth epochs are intervals of the scope axis: runs on the memline, the events they map to on a timeline', async () => {
    // A run per marker: the start and the last epochs are empty, and so is the epoch between two collections in a row
    const markers = [10, 11, 12, 13, 14].map((epoch, index) => ({ epoch, type: index === 0 ? 0 : 1, lastAllocationId: 0 }));
    const starts = Uint32Array.of(0, 0, 1, 1, 3, 3);
    const epochs = {
        name: 'birthEpoch',
        starts: starts.subarray(0, 5),
        ends: starts.subarray(1),
        groups: Uint32Array.of(0, 1, 2, 3, 4),
        dict: markers
    };
    const intervals = (context: Awaited<ReturnType<typeof createContext>>) => methods.allocationBirthEpochIntervals.call({ context })
        .map(interval => [interval.marker.epoch, interval.start, interval.end]);

    // A memline of allocations of 3, 4 and 5 bytes
    const { line, breakdown } = await createLineFixture({ type: 'memline', values: new Uint32Array([3, 4, 5]) });
    const memlineContext = scopeContext(breakdown);

    Object.assign(line, { allocationBirthEpochs: epochs });
    assert.deepEqual(intervals(memlineContext), [[10, 0, 0], [11, 0, 3], [12, 3, 3], [13, 3, 12], [14, 12, 12]]);

    // A timeline of samples at 125, 135 and 145 to 150, the last allocations mapped to the second sample: the last
    // epoch is after the last allocation, not at the end of the timeline
    const timelineContext = await createContext();
    const { source } = await createMappedSource(timelineContext.scope.line, undefined, Uint32Array.of(0, 1, 1));

    Object.assign(source, { allocationBirthEpochs: epochs });
    Object.assign(timelineContext.scope.profile, { memline: source });
    assert.deepEqual(intervals(timelineContext), [[10, 125, 125], [11, 125, 135], [12, 135, 135], [13, 135, 145], [14, 145, 145]]);
});

test('allocation attribute rows take dictionary order, entry colors and whole-line totals', async () => {
    const { line, breakdown } = await createLineFixture({
        type: 'memline',
        values: new Uint32Array([16, 32, 48, 64])
    });
    const context = scopeContext(breakdown);
    const spaces = [
        { code: 'new', name: 'new_space', color: '#101010' },
        { code: 'old', name: 'old_space', color: '#202020' }
    ];
    const owner = { scriptId: 1, start: 0 };
    const rows = () => line.attributes.map(attribute => methods.allocationAttributeRows.call(
        { context },
        attribute.name
    ));
    const expected = [
        [
            { index: 0, entry: 'array', color: typeColor.array, value: 80 },
            { index: 1, entry: 'string', color: typeColor.string, value: 80 }
        ],
        [
            { index: 0, entry: spaces[0], color: '#101010', value: 48 },
            { index: 1, entry: spaces[1], color: '#202020', value: 112 }
        ],
        [
            { index: 0, entry: null, color: 'green', value: 16 },
            { index: 1, entry: owner, color: 'green', value: 144 }
        ]
    ];

    line.attributes = [
        {
            name: 'allocationType',
            keys: Uint32Array.of(0, 1, 1, 0),
            entries: dictEntries(['array', 'string']),
            dict: ['array', 'string']
        },
        {
            name: 'allocationSpace',
            keys: Uint32Array.of(1, 1, 0, 1),
            entries: dictEntries(spaces),
            dict: spaces
        },
        {
            name: 'allocationOwner',
            keys: Uint32Array.of(0, 1, 1, 1),
            entries: dictEntries([null, owner]),
            dict: [null, owner]
        }
    ];
    assert.deepEqual(rows(), expected);

    // Rows don't follow the viewport or filters
    breakdown.populationViewport.setRanges([{ start: 0, end: 20 }]);
    breakdown.populationWindow.setRanges([{ start: 0, end: 20 }]);
    breakdown.populationWindow.filter.set({
        key: 'test',
        domain: 'event',
        size: 4,
        accepts: Uint8Array.of(0, 0, 0, 0)
    });
    assert.deepEqual(rows(), expected);
});

test.each([
    'binAllocationAttribute',
    'allocationAttributeRows',
    'viewportAllocationAttribute'
] as const)('%s gives no rows without a memline or for an unknown attribute', async method => {
    const timeline = await createContext();
    const memline = await createContext({ type: 'memline' });

    memline.scope.line.attributes = [{ name: 'allocationType', keys: new Uint32Array(3), entries: dictEntries(['array']), dict: ['array'] }];
    assert.deepEqual(methods[method].call({ context: timeline }, 'allocationType'), []);
    assert.deepEqual(methods[method].call({ context: memline }, 'allocationSpace'), []);
});

test('allocationAttributeRows gives no rows for a memline without populations', async () => {
    const context = await createContext({ type: 'memline' });

    context.scope.line.attributes = [{ name: 'allocationType', keys: new Uint32Array(3), entries: dictEntries(['array']), dict: ['array'] }];
    context.scope.line.breakdowns = [];
    assert.deepEqual(methods.allocationAttributeRows.call({ context }, 'allocationType'), []);
});

// Allocations of 3 and 4 bytes have no mapping to CPU samples: byte offsets are no positions on the timeline
test.each([
    { method: 'binAllocationAttribute', expected: [] },
    { method: 'viewportAllocationAttribute', expected: [] },
    { method: 'allocationAttributeColumnMax', expected: null }
] as const)('$method gives nothing on a timeline the memline has no mapping to', async row => {
    const context = await createContext();
    const { line: memline } = await createLineFixture({
        type: 'memline',
        values: new Uint32Array([3, 4])
    });

    memline.attributes = [{ name: 'allocationType', keys: new Uint32Array(2), entries: dictEntries(['array']), dict: ['array'] }];
    Object.assign(context.scope.profile, { memline });

    assert.deepEqual(methods[row.method].call({ context }, 'allocationType'), row.expected);
});

test('column maximums of an attribute are of the line viewport at a column duration, not of a window', async () => {
    const { line, breakdown } = await createLineFixture({
        type: 'memline',
        values: new Uint32Array([16, 32, 48, 64]),
        attributes: [{
            name: 'allocationType',
            keys: Uint32Array.of(0, 1, 1, 0),
            entries: dictEntries(['array', 'string']),
            dict: ['array', 'string']
        }]
    });
    const context = scopeContext(breakdown);
    const windowContext = scopeContext(context.scope.breakdown, { start: 0, end: 20 });
    const columnMax = (columnContext: typeof context) => methods.allocationAttributeColumnMax.call(
        { context: columnContext },
        'allocationType'
    );
    const read = (max: ReturnType<typeof columnMax>, duration: number, origin = 0) => [
        max!.total(duration, origin),
        [max!.track(0)(duration, origin), max!.track(1)(duration, origin)]
    ];

    line.signatures = new EventSignatures(line);
    keyLineBySignatures(line);

    const initial = columnMax(context);

    // Columns of [0, 80) and [80, 160) hold 16 + 64 bytes of each type
    assert.deepEqual(read(initial, 80), [80, [64, 64]]);
    assert.deepEqual(read(initial, 20), [20, [20, 20]]);
    // Columns from 40 hold 16, 24 and 40 bytes of one type and 24, 56 and 0 of the other one
    assert.deepEqual(read(initial, 80, 40), [80, [40, 56]]);

    // Neither the window population nor a window as the scope viewport change them
    breakdown.populationWindow.setRanges([{ start: 0, end: 20 }]);
    assert.deepEqual(read(columnMax(windowContext), 80), [80, [64, 64]]);

    // A new viewport gives new maximums, also to the functions taken before it
    line.viewport.setRange(0, 48);
    breakdown.populationViewport.setRanges([{ start: 0, end: 48 }]);
    assert.deepEqual(read(columnMax(context), 80), [48, [16, 32]]);
    assert.deepEqual(read(initial, 80, 40), [40, [16, 24]]);
    assert.equal(methods.allocationAttributeColumnMax.call({ context }, 'allocationSpace'), null);
});
