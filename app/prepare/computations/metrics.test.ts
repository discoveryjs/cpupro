import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createLineFixture, createProfileFixture } from '../../../test/fixtures/profile.js';
import { findBreakdown } from '../../../test/fixtures/lines.js';
import { sum } from '../../../test/helpers/values.js';
import { CallTree } from './call-tree.js';
import { nestedFromNodesSubtree, subtreeFromParent } from './build-trees.js';
import { createGroupDictionaryMetrics, createSampleBreakdown } from './metrics.js';

afterEach(() => {
    vi.restoreAllMocks();
});

test('filtered metrics of every breakdown of a population follow its changes when they are read', async () => {
    const { profile } = await createProfileFixture();
    // A source-mapped breakdown shares the population of its original, the location breakdown has its own
    const original = findBreakdown(profile.memline!, 'call-stack');
    const mapped = findBreakdown(profile.memline!, 'call-stack-sm');
    const other = findBreakdown(profile.memline!, 'location');
    const population = original.populationFiltered;
    const notifications = { mapped: 0, other: 0 };
    const sampleCount = population.samplesMask.length;
    const accepts = new Uint8Array(sampleCount).fill(1);

    mapped.callFrames!.filtered.dict.subscribe(() => notifications.mapped++);
    other.callFrames!.filtered.dict.subscribe(() => notifications.other++);
    accepts[0] = 0;
    population.filter.set({
        key: 'samples',
        domain: 'sample',
        size: sampleCount,
        accepts
    });

    assert.deepEqual(notifications, { mapped: 1, other: 0 });
    for (const breakdown of [original, mapped]) {
        const { dict, nodes } = breakdown.callFrames!.filtered;

        assert.equal(sum(dict.entries.map(entry => entry.selfValue)), sum(population.samplesTotal));
        assert.equal(sum(nodes.selfValues), sum(population.samplesTotal));
        assert.equal(dict.totalValues.length, dict.dictionary.length);
    }

    population.filter.remove('samples');

    const { all, filtered } = original.callFrames!;

    assert.deepEqual([...filtered.dict.selfValues], [...all.dict.selfValues]);
});

// Metrics of a dimension as read: of its tree nodes and of its dictionary entries
function dimensionMetrics(dimension: ReturnType<typeof createSampleBreakdown>['dimensions'][number], part: 'all' | 'filtered') {
    const tree = dimension.tree[part];
    const dict = dimension.dict[part];

    return [tree.samplesCount, tree.selfValues, tree.nestedValues, dict.samplesCount, dict.selfValues, dict.totalValues]
        .map(values => [...values]);
}

test('metrics of a breakdown first read after a change of its population are those of one read before it', async () => {
    const { profile } = await createProfileFixture();
    const breakdown = findBreakdown(profile.memline!, 'call-stack');
    const population = breakdown.populationFiltered;
    const { nodes } = breakdown.callFrames!.filtered;
    const sampledTrees = [{ tree: nodes.tree, sampleToNode: nodes.sampleToNode }];
    const early = createSampleBreakdown(population, sampledTrees).dimensions[0];
    const late = createSampleBreakdown(population, sampledTrees).dimensions[0];
    const allEvents = dimensionMetrics(early, 'all');
    const accepts = new Uint8Array(population.samplesMask.length).fill(1);

    assert.deepEqual(dimensionMetrics(early, 'filtered'), allEvents);

    accepts[0] = 0;
    population.filter.set({
        key: 'samples',
        domain: 'sample',
        size: accepts.length,
        accepts
    });

    assert.deepEqual(dimensionMetrics(late, 'all'), allEvents);
    assert.deepEqual(dimensionMetrics(late, 'filtered'), dimensionMetrics(early, 'filtered'));
    assert.notDeepEqual(dimensionMetrics(late, 'filtered'), allEvents);
});

test('a kept dictionary entry is current after a change without reading the entries again', async () => {
    const { profile } = await createProfileFixture();
    const breakdown = findBreakdown(profile.memline!, 'call-stack');
    const population = breakdown.populationFiltered;
    const { dict } = breakdown.callFrames!.filtered;
    const entries = dict.entries;
    const kept = entries.map(entry => entry.selfValue);
    const sampleCount = population.samplesMask.length;

    population.filter.set({
        key: 'samples',
        domain: 'sample',
        size: sampleCount,
        accepts: new Uint8Array(sampleCount)
    });

    // The kept entries are read before anything reads the dictionary
    for (let i = 0; i < entries.length; i++) {
        assert.equal(entries[i].selfValue, 0);
        assert.equal(entries[i].totalValue, 0);
        assert.equal(entries[i].samples, 0);
    }

    assert.ok(kept.some(value => value > 0));
    assert.equal(dict.entries, entries);
    // Jora reads own properties: the fields of an entry are its own enumerable properties, in any order
    assert.deepEqual(Object.keys(entries[0]).sort(), [
        'entry',
        'entryIndex',
        'nestedValue',
        'samples',
        'selfValue',
        'totalValue'
    ]);

    population.filter.remove('samples');

    assert.deepEqual(entries.map(entry => entry.selfValue), kept);
});

test('the entry of an entity is the one its dictionary\'s entries have, whichever is read first', async () => {
    const { profile } = await createProfileFixture();
    const breakdown = findBreakdown(profile.memline!, 'call-stack');
    const { all, filtered } = breakdown.callFrames!;
    const position = all.dict.dictionary.length - 1;
    const callFrame = all.dict.dictionary[position];
    const module = breakdown.modules!.all.dict.dictionary[0];
    const looked = filtered.dict.getEntry(callFrame)!;

    assert.equal(looked.entry, callFrame);
    assert.equal(looked.entryIndex, position);
    assert.equal(looked.selfValue, filtered.dict.selfValues[position]);
    assert.equal(filtered.dict.entries[position], looked);
    assert.equal(all.dict.getEntry(callFrame), all.dict.entries[position]);
    assert.equal(all.dict.getEntry(module as never), null);
});

test('the entries of a script are those of its entities the filter accepts, in the order of the dictionary', async () => {
    const { profile } = await createProfileFixture();
    const { dict } = findBreakdown(profile.memline!, 'location').locations!.filtered;
    const script = dict.dictionary.find(location => location.script !== null)!.script!;
    const accept = (location: (typeof dict.dictionary)[number]) => location.scriptOffset > 0;
    const entries = dict.getScriptEntries(script, accept);
    const expected = dict.entries.filter(({ entry }) => entry.script === script && accept(entry));

    assert.ok(entries.length > 0);
    assert.equal(entries.length, expected.length);
    for (let i = 0; i < entries.length; i++) {
        assert.equal(entries[i], expected[i]);
    }
});

test('cumulative values, totals and tree metrics stay exact beyond 2^32', async () => {
    const { breakdown } = await createLineFixture({
        type: 'memline',
        values: Uint32Array.of(0xffffffff, 0xffffffff, 0xffffffff, 5),
        samples: Uint32Array.of(0, 1, 0, 1)
    });
    const { population, populationFiltered } = breakdown;
    const total = 3 * 0xffffffff + 5;
    const rootTotal = (nodes: { selfValues: Float64Array; nestedValues: Float64Array }) =>
        nodes.selfValues[0] + nodes.nestedValues[0];

    assert.deepEqual([...population.cumulative], [0, 0xffffffff, 2 * 0xffffffff, 3 * 0xffffffff]);
    assert.equal(population.cumulativeEnd, total);
    assert.deepEqual([...population.samplesTotal], [2 * 0xffffffff, 0xffffffff + 5]);
    assert.equal(rootTotal(breakdown.callFrames!.all.nodes), total);
    assert.equal(sum(breakdown.callFrames!.all.dict.selfValues), total);

    // A range from the middle of the second event to the end of the line
    populationFiltered.setRange(0xffffffff + 10, total);
    assert.deepEqual([...populationFiltered.samplesTotal], [0xffffffff, 0xffffffff - 10 + 5]);
    assert.equal(rootTotal(breakdown.callFrames!.filtered.nodes), total - 0xffffffff - 10);
    assert.equal(sum(breakdown.callFrames!.filtered.dict.selfValues), total - 0xffffffff - 10);

    const aggregated = populationFiltered.aggregateBy(Uint8Array.of(0, 0, 1, 1), 2);

    assert.deepEqual(aggregated.samplesTotal, Float64Array.of(0xffffffff - 10, 0xffffffff + 5));
});

// A browser keeps about a hundred WASM memories alive at once, while a trace has a breakdown or more per profile
test('metrics of any number of breakdowns are computed through one WASM memory', async () => {
    const { profile } = await createProfileFixture();
    const breakdown = findBreakdown(profile.memline!, 'call-stack');
    const population = breakdown.populationFiltered;
    const { nodes } = breakdown.callFrames!.filtered;
    const sampledTree = {
        tree: nodes.tree,
        sampleToNode: nodes.sampleToNode
    };
    const memories = vi.spyOn(WebAssembly, 'Memory');
    const accepts = new Uint8Array(population.samplesMask.length).fill(1);
    const breakdowns = [];

    for (let i = 0; i < 200; i++) {
        breakdowns.push(createSampleBreakdown(population, [sampledTree]));
    }

    accepts[0] = 0;
    population.filter.set({
        key: 'samples',
        domain: 'sample',
        size: accepts.length,
        accepts
    });

    for (let i = 0; i < breakdowns.length; i++) {
        assert.equal(sum(breakdowns[i].dimensions[0].tree.filtered.selfValues), sum(population.samplesTotal));
    }

    assert.ok(memories.mock.calls.length <= 1);
});

// Nodes: 0 root, 1 a, 2 b (in a), 3 a (in b, recursive), 4 c. The first group's first node is a, so the chain of a
// and the root is taken before the chains of the descendants of a, which pass their subtrees to a before a passes
// its own to the root. The second group touches the root itself, after the chains of c and of b with a
test('group dictionary metrics sum the subtrees of the nodes of a group from its descendants first', () => {
    const dictionary = ['root', 'a', 'b', 'c'];
    const nodes = new Uint32Array([0, 1, 2, 1, 3]);
    const parent = new Uint32Array([0, 0, 1, 2, 0]);
    const subtree = subtreeFromParent(parent);
    const nested = nestedFromNodesSubtree(nodes, subtree, dictionary.length);
    const groupMetrics = createGroupDictionaryMetrics(new CallTree(dictionary, nodes, parent, subtree, nested));
    const positions = {
        nodes: new Uint32Array([1, 2, 3, 4, 2, 0]),
        counts: new Uint8Array([1, 1, 1, 1, 1, 1]),
        totals: new Float64Array([10, 20, 30, 40, 50, 5])
    };
    const metrics = groupMetrics(positions, new Uint32Array([0, 3]), new Uint32Array([5, 6]), [[0], [1]]);

    assert.deepEqual([...metrics.offsets], [0, 4, 8]);
    assert.deepEqual([...metrics.entries], [0, 1, 2, 3, 0, 1, 2, 3]);
    assert.deepEqual([...metrics.samplesCount], [0, 2, 2, 1, 1, 0, 1, 1]);
    assert.deepEqual([...metrics.selfValues], [0, 40, 70, 40, 5, 0, 50, 40]);
    assert.deepEqual([...metrics.totalValues], [150, 110, 100, 40, 95, 50, 50, 40]);
});
