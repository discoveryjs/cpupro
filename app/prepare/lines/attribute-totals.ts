import { lowerBound, type IntervalRuns } from '../computations/misc.js';
import type { Population, PopulationFiltered } from '../computations/population.js';
import type { ProfileLineAttribute } from './types.js';

// Counts and totals of the tuples of dictionary entries of attributes in a population, a cell per tuple, the entry
// of the first attribute varying fastest. Attributes of a line share its keys (the signatures of its events, see
// keyLineBySignatures), so one aggregation by the keys gives all of them, and the sums of a key add to the cell
// of its entries
export function aggregateAttributes(population: Population | PopulationFiltered, attributes: ProfileLineAttribute[]) {
    const { keys, entries } = attributes[0];
    const byKey = population.aggregateBy(keys, entries.length);
    const { keyCells, cellCount } = attributeKeyCells(attributes);
    const samplesCount = new Uint32Array(cellCount);
    const samplesTotal = new Float64Array(cellCount);

    for (let key = 0; key < keyCells.length; key++) {
        const cell = keyCells[key];

        samplesCount[cell] += byKey.samplesCount[key];
        samplesTotal[cell] += byKey.samplesTotal[key];
    }

    return {
        samplesCount,
        samplesTotal
    };
}

// Counts and totals of the tuples of entries of attributes by the group of runs of events, as runs of owners or of
// the innermost of intervals of time (see intervalRuns): events of the runs of a group add to the cells of the group,
// kept sparse, as a group has few of the tuples. Cells of groups are listed in the order they're met, the group of
// a cell -1 for events of no run: they're the rest of the attribute tuples
export function aggregateRunAttributes(
    population: Population | PopulationFiltered,
    runs: IntervalRuns,
    attributes: ProfileLineAttribute[]
) {
    const { samples, values, sinkId } = population;
    const { starts, ends, groups } = runs;
    const { keys } = attributes[0];
    const { keyCells, cellCount } = attributeKeyCells(attributes);
    const cuts = 'boundaryCuts' in population
        ? population.boundaryCuts
        : [];
    const cells = {
        groups: [] as number[],
        tuples: [] as number[],
        samplesCount: [] as number[],
        samplesTotal: [] as number[]
    };
    const cellIndices = new Map<number, number>(); // cell of a group and a tuple -> its index in the cells
    // The cell of a group and of the tuple of an event, listed when met first
    const cellOf = (group: number, event: number) => {
        const tuple = keyCells[keys[event]];
        const groupCell = group * cellCount + tuple;
        let index = cellIndices.get(groupCell);

        if (index === undefined) {
            index = cells.groups.push(group) - 1;
            cells.tuples.push(tuple);
            cells.samplesCount.push(0);
            cells.samplesTotal.push(0);
            cellIndices.set(groupCell, index);
        }

        return index;
    };

    for (let i = 0; i < starts.length; i++) {
        const group = groups[i];
        const end = ends[i];

        for (let j = starts[i]; j < end; j++) {
            if (values[j] !== 0 && samples[j] !== sinkId) {
                const cell = cellOf(group, j);

                cells.samplesCount[cell]++;
                cells.samplesTotal[cell] += values[j];
            }
        }
    }

    // An edge event of the ranges keeps its whole value, and the part beyond the ranges is cut; a cut of the whole
    // value takes the event out of the count
    for (let i = 0; i < cuts.length; i++) {
        const { index, value } = cuts[i];
        const run = lowerBound(starts, index, true) - 1;

        if (run >= 0 && index < ends[run] && samples[index] !== sinkId) {
            const cell = cellOf(groups[run], index);

            cells.samplesTotal[cell] -= value;

            if (value === values[index]) {
                cells.samplesCount[cell]--;
            }
        }
    }

    // Events of no run take the rest of every tuple
    const rest = aggregateAttributes(population, attributes);

    for (let i = 0; i < cells.tuples.length; i++) {
        const tuple = cells.tuples[i];

        rest.samplesCount[tuple] -= cells.samplesCount[i];
        rest.samplesTotal[tuple] -= cells.samplesTotal[i];
    }

    for (let tuple = 0; tuple < cellCount; tuple++) {
        const count = rest.samplesCount[tuple];
        const size = rest.samplesTotal[tuple];

        if (count !== 0 || size !== 0) {
            cells.groups.push(-1);
            cells.tuples.push(tuple);
            cells.samplesCount.push(count);
            cells.samplesTotal.push(size);
        }
    }

    return cells;
}

// The cell of every key of attributes, the tuple of its entries, and the number of tuples
function attributeKeyCells(attributes: ProfileLineAttribute[]) {
    const keyCells = new Uint32Array(attributes[0].entries.length);
    let cellCount = 1;

    for (let i = 0; i < attributes.length; i++) {
        const { entries, dict } = attributes[i];

        for (let key = 0; key < keyCells.length; key++) {
            keyCells[key] += entries[key] * cellCount;
        }

        cellCount *= dict.length;
    }

    return {
        keyCells,
        cellCount
    };
}
