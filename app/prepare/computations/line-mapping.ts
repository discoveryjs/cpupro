import type { ProfileLine, ProfileLineMapping } from '../lines/types.js';
import type { AllocationIdVector } from '../types.js';
import { normalizeRanges, type RangeSet } from './coordinates.js';
import { lowerBound, lowerBoundFrom } from './misc.js';

// Positions of a line's events on its own axis: their starts and the end of the last one. Populations of a line
// share them, so the first one gives them, until the structure of lines decides who owns the positions of events
export function lineEventPositions(line: Pick<ProfileLine, 'breakdowns'>) {
    const { cumulative, cumulativeEnd } = line.breakdowns[0].population;

    return {
        starts: cumulative,
        end: cumulativeEnd
    };
}

// An interval of time of an event, [tm, tm + duration)
export type TimeInterval = {
    tm: number;
    duration: number;
};

// Events of a line within intervals of time, an interval of events [starts[i], ends[i]) per interval of time: samples
// of a line of time starting in the interval, allocations mapped to such samples. Null when the line isn't placed
// in time or allocations map to samples out of order, so the allocations of samples aren't an interval
export function timeIntervalEvents(intervals: readonly TimeInterval[], line: ProfileLine) {
    const relation = line.kind === 'time'
        ? null
        : line.mappings.timeline ?? null;
    const time = relation !== null
        ? relation.line
        : line;

    if (time.kind !== 'time' || (relation !== null && !relation.nondecreasing)) {
        return null;
    }

    const positions = lineEventPositions(time).starts;
    const origin = time.axisStart + time.axisStartNoSamples;
    const starts = new Uint32Array(intervals.length);
    const ends = new Uint32Array(intervals.length);
    let previous = -Infinity;
    let previousStart = 0;

    // PERF: Intervals in time order start at or after the start before them, and an interval ends at or after its
    // start, so the searches go from there and read a few positions rather than search all samples
    for (let i = 0; i < intervals.length; i++) {
        const start = intervals[i].tm - origin;
        const from = start >= previous
            ? previousStart
            : 0;

        starts[i] = lowerBoundFrom(positions, start, from);
        ends[i] = lowerBoundFrom(positions, start + intervals[i].duration, starts[i]);
        previous = start;
        previousStart = starts[i];
    }

    if (relation !== null) {
        const mapping = relation.targets;
        let previousSample = 0;
        let previousAllocation = 0;

        // Allocations of samples in order are in order, as the mapping is nondecreasing
        for (let i = 0; i < intervals.length; i++) {
            const from = starts[i] >= previousSample
                ? previousAllocation
                : 0;

            previousSample = starts[i];
            starts[i] = lowerBoundFrom(mapping, starts[i], from);
            ends[i] = lowerBoundFrom(mapping, ends[i], starts[i]);
            previousAllocation = starts[i];
        }
    }

    return {
        starts,
        ends
    };
}

export function mapLineRanges(source: ProfileLine, target: ProfileLine, ranges: RangeSet | null): RangeSet | null | undefined {
    const allocations = source.kind === 'memory' ? source : target;
    const time = source.kind === 'time' ? source : target;
    const relation = allocations.mappings[time.type];

    if (allocations.kind !== 'memory' || time.kind !== 'time' || relation?.line !== time) {
        return undefined;
    }

    if (ranges === null) {
        return null;
    }

    const allocationPositions = lineEventPositions(allocations);
    const timePositions = lineEventPositions(time);
    const allocationStarts = allocationPositions.starts;
    const timeStarts = timePositions.starts;
    const mapping = relation.targets;
    const sourceRanges = source.range.frame.rebase(ranges);
    const result: { start: number; end: number }[] = [];

    for (let i = 0; i < sourceRanges.length; i++) {
        const start = sourceRanges[i].start;
        const end = sourceRanges[i].end;

        if (source === time) {
            const first = lowerBound(mapping, lowerBound(timeStarts, start));
            const last = lowerBound(mapping, lowerBound(timeStarts, end));

            if (first < last) {
                result.push({
                    start: allocationStarts[first],
                    end: allocationStarts[last] ?? allocationPositions.end
                });
            }
        } else if (end > 0 && start < allocationPositions.end) {
            const first = Math.max(0, lowerBound(allocationStarts, start, true) - 1);
            // Allocations without a sample, after the CPU profile ended, have no time
            const last = Math.min(
                lowerBound(allocationStarts, end),
                lowerBound(mapping, timeStarts.length)
            );

            if (first < last) {
                result.push({
                    start: timeStarts[mapping[first]],
                    end: timeStarts[mapping[last - 1] + 1] ?? timePositions.end
                });
            }
        }
    }

    return target.range.frame.resolve(normalizeRanges(result));
}

// The CPU sample of every allocation: the first sample whose last allocation ID is at or after the allocation's ID,
// and the end of the allocations of every sample: the allocations of a sample are those from the end of the sample
// before it. Only the first `recordedSampleCount` IDs are of samples; an allocation after the last of them maps to
// the next index, and the samples from it end with all allocations. Allocation IDs ascend, so a sample takes the run
// of allocations up to the largest last allocation ID of the samples so far, beyond the runs of the samples before it
// PERF: The runs are found by searching the allocation IDs for every sample and filled, rather than by a pass over
// the tens of millions of allocations comparing each with a sample
export function mapAllocationsToSamples(
    allocationIds: AllocationIdVector,
    sampleAllocationIds: Uint32Array,
    recordedSampleCount: number,
    sampleCount: number
) {
    const allocationSamples = new Uint32Array(allocationIds.length);
    const sampleAllocationEnds = new Uint32Array(sampleCount).fill(allocationIds.length);
    const recordedSamples = Math.min(sampleAllocationIds.length, recordedSampleCount);
    let lastId = -1;
    let start = 0;

    for (let sample = 0; sample < recordedSamples && start < allocationIds.length; sample++) {
        lastId = Math.max(lastId, sampleAllocationIds[sample]);

        const end = lowerBound(allocationIds, lastId, true);

        if (end > start) {
            allocationSamples.fill(sample, start, end);
            start = end;
        }

        sampleAllocationEnds[sample] = start;
    }

    allocationSamples.fill(recordedSamples, start);

    return {
        allocationSamples,
        sampleAllocationEnds
    };
}

// Whether allocations were recorded after every sample: every sample records an ID and the last allocation's ID is
// after all of them. Allocation IDs ascend, so the last allocation is after every sample another allocation passed,
// and mapAllocationsToSamples() maps it to the sample after the recorded ones exactly then
export function hasAllocationsAfterSamples(
    allocationIds: AllocationIdVector,
    sampleAllocationIds: Uint32Array,
    sampleCount: number
) {
    if (allocationIds.length === 0 || sampleCount === 0 || sampleAllocationIds.length < sampleCount) {
        return false;
    }

    const lastId = allocationIds[allocationIds.length - 1];

    for (let i = 0; i < sampleCount; i++) {
        if (sampleAllocationIds[i] >= lastId) {
            return false;
        }
    }

    return true;
}

// Mappings between the memline and the timeline in their events: the CPU sample of every allocation, and the end
// of the allocations of every CPU sample. Both never decrease, the runs of allocations follow the samples
export function createLineMapping(
    memline: ProfileLine,
    allocationSamples: Uint32Array,
    timeline: ProfileLine,
    sampleAllocationEnds: Uint32Array
): {
    memlineToTimeline: ProfileLineMapping,
    timelineToMemline: ProfileLineMapping
} {
    const memlineToTimeline = {
        line: timeline,
        inverse: null as unknown as ProfileLineMapping,
        targets: allocationSamples,
        nondecreasing: true
    };
    const timelineToMemline = {
        line: memline,
        inverse: null as unknown as ProfileLineMapping,
        targets: sampleAllocationEnds,
        nondecreasing: true
    };

    memlineToTimeline.inverse = timelineToMemline;
    timelineToMemline.inverse = memlineToTimeline;

    return {
        memlineToTimeline,
        timelineToMemline
    };
}
