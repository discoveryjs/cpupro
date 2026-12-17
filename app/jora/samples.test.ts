import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Population, PopulationFiltered } from '../prepare/computations/population.js';
import { methods } from './samples.js';
import { createAllocationBirthEpochs } from '../prepare/lines/memline-attributes.mjs';
import { createLineFixture, createProfileFixture } from '../../test/fixtures/profile.js';
import { allocationAttributes, scopeContext } from '../../test/fixtures/lines.js';
import type { CompilationOwners } from '../prepare/lines/types.js';
import type { CpuProCompilationSubject } from '../prepare/types.js';
import { setEventPass } from '../../test/helpers/event-pass.js';

test('a population event count includes zero-weight events within ranges and accepted by filters', () => {
    // Events at positions 0, 10, 10, 20, 20, 25 (ends at 25)
    const population = new Population(
        new Uint32Array([0, 1, 0, 1, 0, 1]),
        new Uint32Array([10, 0, 10, 0, 5, 0])
    );
    const viewport = new PopulationFiltered(population);
    const count = () => methods.populationEventCount(viewport);

    assert.deepEqual(Array.from(population.zeroEvents), [1, 3, 5]);
    assert.equal(count(), 6);

    viewport.setRanges([{ start: 5, end: 20 }]);
    assert.equal(count(), 3);
    viewport.setRanges([{ start: 0, end: 5 }, { start: 20, end: 26 }]);
    assert.equal(count(), 4);
    viewport.setRanges([]);
    assert.equal(count(), 0);
    viewport.setRanges(null);

    viewport.filter.set({
        key: 'test',
        domain: 'sample',
        size: 2,
        accepts: new Uint8Array([1, 0])
    });
    assert.equal(count(), 3);
    viewport.destroy();
});

test.each([
    {
        name: 'a viewport around the line',
        viewport: { start: 100, end: 200 },
        count: 10,
        intersecting: [0, 0, 1, 2, 2, 0, 0, 0, 0, 0],
        starts: [0, 0, 1, 1, 1, 0, 0, 0, 0, 0]
    },
    {
        name: 'a narrow viewport',
        viewport: { start: 130, end: 140 },
        count: 2,
        intersecting: [1, 1],
        starts: [0, 1]
    }
])('sample counters of $name count intersecting events per bin and visible event starts once', async row => {
    // Events at 125–135, 135–145 and 145–150
    const { breakdown } = await createLineFixture({ origin: 125 });
    const context = scopeContext(breakdown, row.viewport);

    const assertCounts = () => {
        assert.deepEqual(Array.from(methods.countSamples.call({ context }, row.count)), row.intersecting);
        assert.deepEqual(Array.from(methods.countSamplesDiscrete.call({ context }, row.count, undefined)), row.starts);
    };

    // The window counts accepted events of a bin from its records, and from its events in the event pass
    assertCounts();
    setEventPass(breakdown.populationWindow);
    assertCounts();
});

test.each([
    {
        name: 'the line',
        viewport: { start: 125, end: 150 },
        ranges: null,
        accepts: null,
        expected: 3
    },
    {
        name: 'a segment within an event',
        viewport: { start: 127, end: 133 },
        ranges: null,
        accepts: null,
        expected: 1
    },
    {
        name: 'a segment between event edges',
        viewport: { start: 135, end: 145 },
        ranges: null,
        accepts: null,
        expected: 1
    },
    {
        name: 'a segment intersecting less than a unit of an event',
        viewport: { start: 134.5, end: 140 },
        ranges: null,
        accepts: null,
        expected: 2
    },
    {
        name: 'a segment over window ranges',
        viewport: { start: 125, end: 150 },
        ranges: [{ start: 0, end: 12 }],
        accepts: null,
        expected: 2
    },
    {
        name: 'a segment with a sample filter',
        viewport: { start: 125, end: 150 },
        ranges: null,
        accepts: [1, 0],
        expected: 2
    }
])('a single sample bin counts accepted events intersecting $name', async row => {
    // Events at 125–135 (sample 0), 135–145 (sample 1) and 145–150 (sample 0)
    const { breakdown } = await createLineFixture({ origin: 125 });
    const window = breakdown.populationWindow;
    const context = scopeContext(breakdown, row.viewport);

    window.setRanges(row.ranges);
    window.filter.set({
        key: 'samples',
        domain: 'sample',
        size: 2,
        accepts: row.accepts && Uint8Array.from(row.accepts)
    });

    assert.deepEqual(Array.from(methods.countSamples.call({ context }, 1)), [row.expected]);
    setEventPass(window);
    assert.deepEqual(Array.from(methods.countSamples.call({ context }, 1)), [row.expected]);
});

// Allocations of 16, 32, 48 and 64 bytes: 0 and 2 alive, 1 short-lived, 3 long-lived
test('attribute totals are of the dictionary entries of the attribute in a population', async () => {
    const { profile } = await createProfileFixture(allocationAttributes);
    const line = profile.memline!;
    const lifespan = line.attributes.find(attribute => attribute.name === 'allocationLifespan')!;
    const totals = methods.attributeSampleTotals(lifespan, line.breakdowns[0].population);

    assert.deepEqual(totals.filter(entry => entry.count > 0), [
        { entry: 'alive', count: 2, size: 64 },
        { entry: 'short-lived', count: 1, size: 32 },
        { entry: 'long-lived', count: 1, size: 64 }
    ]);
});

// Rows of tuple totals by the names of their entries: a space by its code, other entries as they are
function tupleNames(rows: Record<string, unknown>[]) {
    return rows.map(row => {
        const entries = row.entries as Record<string, unknown>;

        return {
            ...row,
            entries: {
                ...entries,
                allocationSpace: (entries.allocationSpace as { code: string }).code
            }
        };
    });
}

// Allocations of 16, 32, 48 and 64 bytes in new, new, old and old space: 0 and 2 alive, 1 short-lived, 3 long-lived
test('tuple totals are of the tuples of entries of attributes, a row per tuple with allocations', async () => {
    const { profile } = await createProfileFixture(allocationAttributes);
    const line = profile.memline!;
    const space = line.attributes.find(attribute => attribute.name === 'allocationSpace')!;
    const lifespan = line.attributes.find(attribute => attribute.name === 'allocationLifespan')!;
    const rows = methods.allocationTupleTotals([space, lifespan], line.breakdowns[0].population);

    assert.deepEqual(tupleNames(rows), [
        { entries: { allocationSpace: 'new_space', allocationLifespan: 'alive' }, count: 1, size: 16 },
        { entries: { allocationSpace: 'old_space', allocationLifespan: 'alive' }, count: 1, size: 48 },
        { entries: { allocationSpace: 'new_space', allocationLifespan: 'short-lived' }, count: 1, size: 32 },
        { entries: { allocationSpace: 'old_space', allocationLifespan: 'long-lived' }, count: 1, size: 64 }
    ]);
});

// Owners of the allocations: the first and the third are of a function, the second of another one, the last has none;
// a range from byte 8 cuts the first allocation to its last 8 bytes and the last one to its first 4 bytes
test('tuple totals by owner take the events of the runs of owners, their cuts, and the rest without an owner', async () => {
    const { profile } = await createProfileFixture(allocationAttributes);
    const line = profile.memline!;
    const lifespan = line.attributes.find(attribute => attribute.name === 'allocationLifespan')!;
    const population = line.breakdowns[0].populationFiltered;
    const subjects = [{ scriptId: 1, start: 0 }, { scriptId: 1, start: 20 }] as CpuProCompilationSubject[];
    const owners = {
        starts: Uint32Array.of(0, 1, 2),
        ends: Uint32Array.of(1, 2, 3),
        subjects: Uint32Array.of(0, 1, 0),
        dict: subjects
    } as CompilationOwners;

    population.setRanges([{ start: 8, end: 100 }]);

    assert.deepEqual(methods.allocationTupleTotals([lifespan, owners], population), [
        { entries: { allocationLifespan: 'alive' }, owner: subjects[0], count: 2, size: 56 },
        { entries: { allocationLifespan: 'short-lived' }, owner: subjects[1], count: 1, size: 32 },
        { entries: { allocationLifespan: 'long-lived' }, owner: null, count: 1, size: 4 }
    ]);
});

// Samples of the fixture's timeline start at 10, 20 and 30 and last 10; its allocations of 16, 32, 48 and 64 bytes map
// to samples 0, 1, 1 and 2. The last event inside the second one takes its sample, the first one the others
const outer = { tm: 10, duration: 30 };
const inner = { tm: 20, duration: 10 };
const innermost = { tm: 20, duration: 5 };
const instant = { tm: 30, duration: 0 };

test.each([
    { line: 'timeline' as const, runs: [[0, 1, outer], [1, 2, innermost], [2, 3, outer]] },
    { line: 'memline' as const, runs: [[0, 1, outer], [1, 3, innermost], [3, 4, outer]] }
])('event runs of a $line are of the innermost event with a duration over its events', async row => {
    const { profile } = await createProfileFixture();
    const runs = methods.eventRuns([innermost, instant, inner, outer], profile[row.line]!)!;

    assert.deepEqual(runs.dict, [outer, inner, innermost]);
    assert.deepEqual(
        Array.from(runs.starts, (start, i) => [start, runs.ends[i], runs.dict[runs.groups[i]]]),
        row.runs
    );
});

test('there are no event runs of allocations mapped to samples out of order', async () => {
    const { profile } = await createProfileFixture();
    const memline = profile.memline!;

    memline.mappings.timeline.nondecreasing = false;

    assert.equal(methods.eventRuns([outer], memline), null);
});

test('tuple totals by event runs take the event of the runs of allocations', async () => {
    const { profile } = await createProfileFixture(allocationAttributes);
    const line = profile.memline!;
    const lifespan = line.attributes.find(attribute => attribute.name === 'allocationLifespan')!;
    const runs = methods.eventRuns([outer, innermost], line)!;

    assert.deepEqual(methods.allocationTupleTotals([lifespan, runs], line.breakdowns[0].population), [
        { entries: { allocationLifespan: 'alive' }, event: outer, count: 1, size: 16 },
        { entries: { allocationLifespan: 'short-lived' }, event: innermost, count: 1, size: 32 },
        { entries: { allocationLifespan: 'alive' }, event: innermost, count: 1, size: 48 },
        { entries: { allocationLifespan: 'long-lived' }, event: outer, count: 1, size: 64 }
    ]);
});

// The first two allocations of the fixture are born after the start, the others after a minor collection
test('tuple totals by birth epochs take the birth epoch of allocations', async () => {
    const { profile } = await createProfileFixture(allocationAttributes);
    const line = profile.memline!;
    const lifespan = line.attributes.find(attribute => attribute.name === 'allocationLifespan')!;
    const start = { epoch: 1, type: 0, lastAllocationId: 0 };
    const minor = { epoch: 2, type: 1, lastAllocationId: 2 };
    const births = createAllocationBirthEpochs([start, minor], Uint32Array.of(1, 2, 3, 4), 1)!;

    assert.deepEqual(methods.allocationTupleTotals([lifespan, births], line.breakdowns[0].population), [
        { entries: { allocationLifespan: 'alive' }, birthEpoch: start, count: 1, size: 16 },
        { entries: { allocationLifespan: 'short-lived' }, birthEpoch: start, count: 1, size: 32 },
        { entries: { allocationLifespan: 'alive' }, birthEpoch: minor, count: 1, size: 48 },
        { entries: { allocationLifespan: 'long-lived' }, birthEpoch: minor, count: 1, size: 64 }
    ]);
});

test.each([
    { line: 'timeline' as const, totals: [[3, 30], [1, 10], [0, 0]] },
    { line: 'memline' as const, totals: [[4, 160], [2, 80], [0, 0]] }
])('interval totals of a $line are of its events within each event, inner ones included', async row => {
    const { profile } = await createProfileFixture();
    const line = profile[row.line]!;
    const totals = methods.intervalTotals([outer, innermost, instant], line, line.breakdowns[0].population)!;

    assert.deepEqual(totals.map(entry => entry.event), [outer, innermost, instant]);
    assert.deepEqual(totals.map(entry => [entry.count, entry.size]), row.totals);
});
