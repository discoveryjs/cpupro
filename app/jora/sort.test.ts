import assert from 'node:assert/strict';
import { test } from 'vitest';
import jora from 'jora';
import { methods } from './sort.js';

const query = jora.setup({ methods });

// Rows of few distinct values, so keys tie often, in an order that isn't sorted. Values are negative, fractional,
// zeros of both signs and beyond 2^32, and some differ only in low bits, so they differ in every word of their bits
const rows = Array.from({ length: 200 }, (_, index) => ({
    index,
    metrics: {
        self: ((index * 7) % 5 - 2) / 3 + ((index * 11) % 3) * 2 ** -40,
        total: (index < 100 ? -1 : 1) * ((index * 3) % 4) * 2 ** 40
    }
}));

test.each([
    ['ascending', '=>metrics.self, =>metrics.total', 'metrics.self asc, metrics.total asc'],
    ['descending', '=>-metrics.self, =>-metrics.total', 'metrics.self desc, metrics.total desc'],
    ['of both directions', '=>-metrics.self, =>metrics.total', 'metrics.self desc, metrics.total asc']
])('rows are in the order of Jora\'s sort by the keys %s, ties of all keys in their order', (_, keys, sorting) => {
    const sorted = query(`numericSort(${keys})`)(rows);
    const expected = query(`sort(${sorting})`)(rows);

    assert.deepEqual(sorted.map(row => row.index), expected.map(row => row.index));
    assert.notEqual(sorted, rows);
    assert.deepEqual(rows.map(row => row.index), Array.from(rows.keys()));
});
