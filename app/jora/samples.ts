import {
    ProfileLine,
    ProfileLineType,
    type AllocationBirthEpochs,
    type CompilationOwners,
    type LineTreeDimension,
    type ProfileLineAttribute
} from '../prepare/lines/types.js';
import type { CpuProNode } from '../prepare/types.js';
import { resolveScopeProfileLine, resolveScopeProfileLineBreakdown, resolveScopeViewport } from './profile.js';
import { binningRange } from './viewport.js';
import { createUint32Progression } from '../prepare/misc/utils.js';
import type { Population, PopulationFiltered } from '../prepare/computations/population.js';
import { aggregateAttributes, aggregateRunAttributes } from '../prepare/lines/attribute-totals.js';
import { intervalRuns, lowerBound, type IntervalRuns } from '../prepare/computations/misc.js';
import { timeIntervalEvents, type TimeInterval } from '../prepare/computations/line-mapping.js';

export function sampleRange(cumulative: Float64Array, total: number, skip: number, sourceTotal: number) {
    const start = Math.max(0, -skip);
    const end = Math.min(sourceTotal, total - skip);

    if (start >= end) {
        return {
            first: 0,
            last: -1,
            offset: 0,
            startCut: 0,
            endCut: 0
        };
    }

    const first = Math.max(0, lowerBound(cumulative, start, true) - 1);
    const last = lowerBound(cumulative, end) - 1;
    const lastEnd = last + 1 < cumulative.length ? cumulative[last + 1] : sourceTotal;

    return {
        first,
        last,
        offset: start + skip,
        startCut: start - cumulative[first],
        endCut: lastEnd - end
    };
}

// Accepted events per bin of the window's ranges: events intersecting a bin, or starting in it when they don't
// continue across bins. Positions find the events of a bin, the window counts the accepted ones
function countSamples(n: number, viewport: PopulationFiltered, total: number, continues: boolean, skip: number) {
    const bins = new Uint32Array(n);
    const step = total / n;
    const { cumulative, cumulativeEnd } = viewport.population;
    const ranges = viewport.ranges ?? [{ start: 0, end: cumulativeEnd }];

    for (let i = 0; i < n; i++) {
        const events: [number, number][] = [];

        for (let j = 0; j < ranges.length; j++) {
            const start = Math.max(i * step, ranges[j].start + skip);
            const end = Math.min((i + 1) * step, ranges[j].end + skip);

            if (start >= end) {
                continue;
            }

            const { first, last, startCut } = sampleRange(cumulative, end - start, skip - start, cumulativeEnd);
            const firstEvent = continues || startCut === 0 ? first : first + 1;
            const previous = events[events.length - 1];

            // An event at the edges of two ranges in a bin is counted once
            if (previous !== undefined && firstEvent < previous[1]) {
                previous[1] = Math.max(previous[1], last + 1);
            } else if (firstEvent <= last) {
                events.push([firstEvent, last + 1]);
            }
        }

        bins[i] = viewport.countAccepted(events);
    }

    return bins;
}

// Runs of the events of a line within the innermost of events of time, a run by the index of its event in dict
type EventRuns = IntervalRuns & {
    dict: TimeInterval[];
};

// Outer events go first, so an event is met before those inside it starting with it
function compareByTimeThenLongest(first: TimeInterval, second: TimeInterval) {
    return first.tm - second.tm || second.duration - first.duration;
}

// Entries of a tuple of attributes (a cell of aggregateAttributes) by the names of the attributes, the entry of
// the first attribute varying fastest
function tupleEntries(attributes: ProfileLineAttribute[], tuple: number) {
    const entries: Record<string, unknown> = {};
    let rest = tuple;

    for (let i = 0; i < attributes.length; i++) {
        const { name, dict } = attributes[i];
        const entryCount = dict.length;

        entries[name] = dict[rest % entryCount];
        rest = Math.floor(rest / entryCount);
    }

    return entries;
}

export const methods = {
    // Counts and totals of the dictionary entries of an attribute in a population
    attributeSampleTotals(attribute: ProfileLineAttribute, population: Population | PopulationFiltered) {
        const { dict } = attribute;
        const { samplesCount, samplesTotal } = aggregateAttributes(population, [attribute]);

        return dict.map((entry, index) => ({ entry, count: samplesCount[index], size: samplesTotal[index] }));
    },
    // Counts and totals of the allocations of every compilation subject in a population, by the runs of its owners
    compilationOwnerTotals(owners: CompilationOwners, population: Population | PopulationFiltered) {
        const { starts, ends, subjects, dict } = owners;
        const { samplesCount, samplesTotal } = population.aggregateIntervals(starts, ends, subjects, dict.length);

        return dict.map((entry, index) => ({ entry, count: samplesCount[index], size: samplesTotal[index] }));
    },
    // Counts and totals of the allocations of a population by tuples of the entries of attributes, and by runs too
    // when runs are among the keys: the compilation owners of the line (rows take the owner), the birth epochs of its
    // allocations (rows take the birthEpoch) or runs of events (see eventRuns; rows take the event), null for
    // allocations of no run. A row per tuple with allocations, its
    // entries by the names of the attributes apart from the fields of the row; keys take one attribute at least,
    // totals of owners alone are compilationOwnerTotals
    allocationTupleTotals(
        keys: (ProfileLineAttribute | CompilationOwners | AllocationBirthEpochs | EventRuns)[],
        population: Population | PopulationFiltered
    ) {
        const attributes = keys.filter(key => 'keys' in key);
        const runKey = keys.find(key => 'starts' in key) ?? null;
        const rows: Record<string, unknown>[] = [];

        if (runKey === null) {
            const { samplesCount, samplesTotal } = aggregateAttributes(population, attributes);

            for (let tuple = 0; tuple < samplesCount.length; tuple++) {
                const count = samplesCount[tuple];
                const size = samplesTotal[tuple];

                if (count !== 0 || size !== 0) {
                    rows.push({
                        entries: tupleEntries(attributes, tuple),
                        count,
                        size
                    });
                }
            }

            return rows;
        }

        // Owners are runs of compilation subjects, which rows take as owners; birth epochs take their name, other runs
        // are runs of events
        let runs: IntervalRuns;
        let runName: string;

        if ('subjects' in runKey) {
            runs = {
                starts: runKey.starts,
                ends: runKey.ends,
                groups: runKey.subjects
            };
            runName = 'owner';
        } else if ('name' in runKey) {
            runs = runKey;
            runName = runKey.name;
        } else {
            runs = runKey;
            runName = 'event';
        }

        const cells = aggregateRunAttributes(population, runs, attributes);

        for (let i = 0; i < cells.tuples.length; i++) {
            const count = cells.samplesCount[i];
            const size = cells.samplesTotal[i];
            const group = cells.groups[i];

            // An event of a run wholly beyond the ranges leaves its cell empty
            if (count === 0 && size === 0) {
                continue;
            }

            rows.push({
                entries: tupleEntries(attributes, cells.tuples[i]),
                [runName]: group !== -1
                    ? runKey.dict[group]
                    : null,
                count,
                size
            });
        }

        return rows;
    },
    // Runs of the events of a line within the innermost of events of time (user timings, tasks, GC, …): events with
    // a duration by their starts, the longer first, so an event inside another one starting with it is innermost;
    // a run takes the index of its event in dict. A key of allocationTupleTotals; null when the line's events
    // aren't intervals in time
    eventRuns(events: TimeInterval[], line: ProfileLine): EventRuns | null {
        const hasDuration = (event: TimeInterval) => event.duration > 0;
        const timed = events.filter(hasDuration).sort(compareByTimeThenLongest);
        const intervals = timeIntervalEvents(timed, line);

        if (intervals === null) {
            return null;
        }

        return {
            ...intervalRuns(intervals.starts, intervals.ends, createUint32Progression(timed.length)),
            dict: timed
        };
    },
    // Counts and totals of a population of a line within each of events of time (user timings, tasks, GC, …),
    // an event including the events inside it: a row per event. Null when the line's events aren't intervals in time
    intervalTotals(events: TimeInterval[], line: ProfileLine, population: Population | PopulationFiltered) {
        const intervals = timeIntervalEvents(events, line);

        if (intervals === null) {
            return null;
        }

        const { samplesCount, samplesTotal } = population.intervalTotals(intervals.starts, intervals.ends);

        return events.map((event, index) => ({
            event,
            count: samplesCount[index],
            size: samplesTotal[index]
        }));
    },
    // Events of a population accepted within its ranges, including zero-weight events at positions in the ranges
    populationEventCount(population: PopulationFiltered) {
        const { samplesCount, ranges, sinkId } = population;
        const { zeroEvents, cumulative, cumulativeEnd } = population.population;
        // Ranges are half-open, but events at the end of the axis are within a range reaching it
        const endOf = (range: { end: number }) => range.end >= cumulativeEnd ? Infinity : range.end;
        let count = 0;

        for (let sample = 0; sample < samplesCount.length; sample++) {
            count += samplesCount[sample];
        }

        if (zeroEvents.length > 0) {
            const { destination } = population.eventReader();
            let rangeIndex = 0;

            for (const event of zeroEvents) {
                const position = cumulative[event];

                while (ranges !== null && rangeIndex < ranges.length && endOf(ranges[rangeIndex]) <= position) {
                    rangeIndex++;
                }

                const inRanges = ranges === null || (rangeIndex < ranges.length && ranges[rangeIndex].start <= position);

                if (inRanges && destination(event) !== sinkId) {
                    count++;
                }
            }
        }

        return count;
    },
    // Self values of a breakdown's entries (e.g. categories) in a population, by the samples of their nodes
    dimensionSampleTotals(dimension: LineTreeDimension<CpuProNode>, population: PopulationFiltered) {
        const { tree, sampleToNode } = dimension;
        const { samplesCount, samplesTotal } = population;
        const counts = new Uint32Array(tree.dictionary.length);
        const totals = new Float64Array(tree.dictionary.length);

        for (let sample = 0; sample < samplesCount.length; sample++) {
            if (samplesCount[sample] > 0) {
                const entry = tree.nodes[sampleToNode[sample]];

                counts[entry] += samplesCount[sample];
                totals[entry] += samplesTotal[sample];
            }
        }

        return tree.dictionary.map((entry, index) => ({ entry, count: counts[index], value: totals[index] }));
    },
    // Numbers of a breakdown's tree nodes and entries with samples in a population: the nodes of the samples
    // and their ancestors
    dimensionPresence(dimension: LineTreeDimension<CpuProNode>, population: PopulationFiltered) {
        const { tree, sampleToNode } = dimension;
        const { nodes, parent } = tree;
        const { samplesCount } = population;
        const presentNodes = new Uint8Array(nodes.length);
        const presentEntries = new Uint8Array(tree.dictionary.length);
        let nodeCount = 0;
        let entryCount = 0;

        for (let sample = 0; sample < samplesCount.length; sample++) {
            if (samplesCount[sample] > 0) {
                presentNodes[sampleToNode[sample]] = 1;
            }
        }

        // Parents precede their children, so a node is marked by its descendants before it's visited
        for (let node = nodes.length - 1; node >= 0; node--) {
            if (presentNodes[node] === 1) {
                const entry = nodes[node];

                nodeCount++;
                presentNodes[parent[node]] = 1;

                if (presentEntries[entry] === 0) {
                    presentEntries[entry] = 1;
                    entryCount++;
                }
            }
        }

        return { nodes: nodeCount, entries: entryCount };
    },
    countSamples(n = 500, line?: ProfileLine | ProfileLineType) {
        const resolvedLine = resolveScopeProfileLine(line, this.context) as ProfileLine;
        const { total, skip } = binningRange(resolvedLine, resolveScopeViewport(null, this.context), n);
        const breakdown = resolveScopeProfileLineBreakdown(null, resolvedLine, this.context)!;

        return countSamples(n, breakdown.populationWindow, total, true, skip);
    },

    countSamplesDiscrete(n = 500, line: unknown) {
        const resolvedLine = resolveScopeProfileLine(line, this.context) as ProfileLine;
        const { total, skip } = binningRange(resolvedLine, resolveScopeViewport(null, this.context), n);
        const breakdown = resolveScopeProfileLineBreakdown(null, resolvedLine, this.context)!;

        return countSamples(n, breakdown.populationWindow, total, false, skip);
    },

    sampleXBins(n = 500, line?: ProfileLine | ProfileLineType) {
        const { values } = resolveScopeProfileLine(line, this.context) as ProfileLine;
        const max = 1500; // Math.min(timeDeltas.reduce((m, i) => i > m ? i : m, 0), 2000);
        const step = max / n;
        const bins = new Uint32Array(n);

        for (const d of values) {
            const x = Math.min(Math.floor(d / step), n - 1);
            bins[x]++;
        }

        return {
            max,
            bins
        };
    }
};
