import assert from 'node:assert/strict';
import { test } from 'vitest';
import jora from 'jora';
import { methods, resolveScopeViewport } from './profile.js';
import { methods as scopeMethods } from './scope.js';
import { methods as viewportMethods } from './viewport.js';
import { createLineFixture } from '../../test/fixtures/profile.js';
import { scopeContext } from '../../test/fixtures/lines.js';
import { evaluateModule } from '../../test/helpers/evaluate-module.js';

const query = jora.setup({ methods: { ...methods, ...scopeMethods, ...viewportMethods } });

test('a view takes a range given to it, the scope viewport without one and no range for a malformed one', async () => {
    const { breakdown } = await createLineFixture({ origin: 120, values: new Uint32Array([60]) });
    const requested = { start: 125, end: 150 };
    const context = scopeContext(breakdown, requested) as Parameters<typeof resolveScopeViewport>[1];
    const malformed = [
        {},
        [],
        'time',
        1,
        true,
        { start: '1', end: 2 },
        { start: 2, end: 1 },
        { start: NaN, end: 2 },
        { start: 0, end: Infinity }
    ];
    const explicit = { start: 130, end: 140 };
    const empty = { start: 0, end: 0 };

    for (const viewport of malformed) {
        assert.equal(resolveScopeViewport(viewport, context), null);
    }

    assert.equal(resolveScopeViewport(explicit, context), explicit);
    assert.equal(resolveScopeViewport(empty, context), empty);
    assert.equal(resolveScopeViewport(null, context), requested);
    assert.equal(resolveScopeViewport(undefined, context), requested);
});

test('the samples page keeps its local ruler and bins in one explicit context', async () => {
    let definition: { context: string };
    const register = (_: string, config: typeof definition) => {
        definition = config;
    };
    evaluateModule(new URL('../pages/samples.js', import.meta.url), {
        discovery: { page: { define: register }, view: { define: register } },
        require: () => ({})
    });
    const { breakdown } = await createLineFixture({ origin: 120, values: new Uint32Array([60]) });
    const parent = scopeContext(breakdown, { start: 100, end: 200 });
    const parentViewport = parent.scope.viewport;
    const nested = query(definition!.context)({}, parent);

    assert.deepEqual(query('#.scope.viewport')({}, nested), { start: 120, end: 180 });
    assert.equal(query('#.scope.viewport')({}, parent), parentViewport);
});

test.each([
    ['timeline', '2420275.formatValue()', '2420.3 ms'],
    ['timeline', '2420275.formatValue(33.6)', '2420.28 ms'],
    ['timeline', '2420275.formatValue(5000)', '2420.3 ms'],
    ['memline', '2420275.formatValue()', '2420.3Kb'],
    ['memline', '2420275.formatValue(33.6)', '2420.28Kb'],
    ['memline', '2420275.formatValue(5000)', '2420.3Kb']
] as const)('on a %s %s is %s', async (type, formatQuery, expected) => {
    const { breakdown } = await createLineFixture({ type, values: new Uint32Array([500]) });

    assert.equal(query(formatQuery)(null, scopeContext(breakdown)), expected);
});

test.each([
    ['timeline', 3.36, { value: '0.336', unit: 'ms' }],
    ['timeline', undefined, { value: '0.3', unit: 'ms' }],
    ['memline', 3.36, { value: '0.336', unit: 'Kb' }],
    ['memline', undefined, { value: '0.3', unit: 'Kb' }]
] as const)('on a %s 336 with a resolution of %s is %o', async (type, resolution, expected) => {
    const { line } = await createLineFixture({ type, values: new Uint32Array([500]) });

    assert.deepEqual(line.valueWithUnit(336, resolution), expected);
});
