import type { PopulationRecords } from './population-records.js';
import type { BoundaryCut } from './population.js';

// Acceptance of the events of a population by their samples and event classes
export type SampleClassAcceptance = {
    samples: Uint32Array;      // per event: its sample, or its destination when acceptance isn't by classes
    sampleAccepts: Uint8Array; // per sample (and destination)
    classAccepts: Uint8Array;  // per event class
    // Acceptance is by the samples and classes of the records, so the records of a part sum its accepted events
    byRecords: boolean;
};

// Counts and totals of the accepted events of intervals of events of a population. An interval within a part reads its
// own events, others the events between their ends and the nearer bounds of their parts, the sums of the events before
// every part being kept: whole parts take the sums of their records, parts holding edge events of the ranges and covered pieces of parts
// read their events. Values are of covered events, an edge event less its cut
export class IntervalSums {
    readonly #records: PopulationRecords;
    readonly #acceptance: SampleClassAcceptance;
    readonly #values: Uint32Array;
    readonly #coverage: readonly [number, number][];
    readonly #cuts: readonly BoundaryCut[];
    readonly #partCounts: Uint32Array;  // per part: accepted events with a nonzero value before it, plus after the last
    readonly #partTotals: Float64Array; // per part: values of accepted events before it, plus after the last

    constructor(
        records: PopulationRecords,
        acceptance: SampleClassAcceptance,
        values: Uint32Array,
        coverage: readonly [number, number][],
        cuts: readonly BoundaryCut[]
    ) {
        this.#records = records;
        this.#acceptance = acceptance;
        this.#values = values;
        this.#coverage = coverage;
        this.#cuts = cuts;

        const { partEvents, partCount } = records;
        const { parts, events } = records.cover(coverage);
        const cutParts = new Set(cuts.map(cut => records.partOf(cut.index)));
        const partCounts = new Uint32Array(partCount + 1);
        const partTotals = new Float64Array(partCount + 1);

        // Sums of parts are at the next part, so the sums before every part are their running sums
        for (let i = 0; i < parts.length; i++) {
            for (let part = parts[i][0]; part < parts[i][1]; part++) {
                const sums = acceptance.byRecords && !cutParts.has(part)
                    ? records.sumPart(part, acceptance.sampleAccepts, acceptance.classAccepts)
                    : this.#sumRange(partEvents[part], partEvents[part + 1]);

                partCounts[part + 1] = sums.count;
                partTotals[part + 1] = sums.total;
            }
        }

        // A covered piece may hold the end of a part and the start of the next one
        for (let i = 0; i < events.length; i++) {
            const [start, end] = events[i];

            for (let part = records.partOf(start); part < partCount && partEvents[part] < end; part++) {
                const sums = this.#sumRange(Math.max(start, partEvents[part]), Math.min(end, partEvents[part + 1]));

                partCounts[part + 1] += sums.count;
                partTotals[part + 1] += sums.total;
            }
        }

        for (let part = 0; part < partCount; part++) {
            partCounts[part + 1] += partCounts[part];
            partTotals[part + 1] += partTotals[part];
        }

        this.#partCounts = partCounts;
        this.#partTotals = partTotals;
    }

    // Counts and totals of each of intervals [starts[i], ends[i]) of events, which may overlap
    totals(starts: Uint32Array, ends: Uint32Array) {
        const records = this.#records;
        const samplesCount = new Uint32Array(starts.length);
        const samplesTotal = new Float64Array(starts.length);

        for (let i = 0; i < starts.length; i++) {
            const start = starts[i];
            const end = ends[i];

            // An interval within a part reads its events, others the events between their ends and their parts' bounds
            if (records.partOf(start) === records.partOf(end)) {
                const sums = this.#sumRange(start, end);

                samplesCount[i] = sums.count;
                samplesTotal[i] = sums.total;
            } else {
                const before = this.#sumBefore(start);
                const after = this.#sumBefore(end);

                samplesCount[i] = after.count - before.count;
                samplesTotal[i] = after.total - before.total;
            }
        }

        return {
            samplesCount,
            samplesTotal
        };
    }

    // Count and total of the accepted events before an event, read from the nearer bound of its part
    #sumBefore(event: number) {
        const { partEvents } = this.#records;
        const part = this.#records.partOf(event);
        const partStart = partEvents[part];
        const partEnd = partEvents[part + 1];

        if (event - partStart <= partEnd - event) {
            const sums = this.#sumRange(partStart, event);

            return {
                count: this.#partCounts[part] + sums.count,
                total: this.#partTotals[part] + sums.total
            };
        }

        const sums = this.#sumRange(event, partEnd);

        return {
            count: this.#partCounts[part + 1] - sums.count,
            total: this.#partTotals[part + 1] - sums.total
        };
    }

    // Count and total of the accepted events of a range of events: covered events less the cuts of edge events
    #sumRange(first: number, end: number) {
        const { samples, sampleAccepts, classAccepts } = this.#acceptance;
        const { keys, keyClasses } = this.#records.classes;
        const values = this.#values;
        const coverage = this.#coverage;
        const cuts = this.#cuts;
        const accepts = (event: number) =>
            (sampleAccepts[samples[event]] & classAccepts[keyClasses[keys[event]]]) === 1;
        let count = 0;
        let total = 0;

        for (let piece = 0; piece < coverage.length; piece++) {
            const pieceStart = Math.max(first, coverage[piece][0]);
            const pieceEnd = Math.min(end, coverage[piece][1]);

            for (let i = pieceStart; i < pieceEnd; i++) {
                if (values[i] !== 0 && accepts(i)) {
                    count++;
                    total += values[i];
                }
            }
        }

        for (let i = 0; i < cuts.length; i++) {
            const { index, value } = cuts[i];

            if (index >= first && index < end && accepts(index)) {
                total -= value;

                if (value === values[index]) {
                    count--;
                }
            }
        }

        return {
            count,
            total
        };
    }
}

// Counts and totals of the accepted events of masks of samples within consecutive intervals of events
// [bounds[i], bounds[i + 1]), of whole values, all masks in one read: a whole part takes the records of the part, a piece of a part its events
// or, when fewer, the records of the part less the events out of the piece. Masks go 32 at a time as bits of samples
export function maskIntervalTotals(
    records: PopulationRecords,
    acceptance: SampleClassAcceptance,
    values: Uint32Array,
    bounds: Uint32Array,
    masks: Uint8Array[]
) {
    const binCount = Math.max(bounds.length - 1, 0);
    const counts = masks.map(() => new Uint32Array(binCount));
    const totals = masks.map(() => new Float64Array(binCount));

    for (let first = 0; first < masks.length; first += 32) {
        const last = first + 32;
        const bits = maskBits(acceptance.sampleAccepts, masks.slice(first, last));

        addMaskTotals(records, acceptance, values, bounds, bits, counts.slice(first, last), totals.slice(first, last));
    }

    return {
        counts,
        totals
    };
}

// Per sample, a bit of every mask that takes it when the sample is accepted
function maskBits(sampleAccepts: Uint8Array, masks: Uint8Array[]) {
    const bits = new Uint32Array(sampleAccepts.length);

    for (let j = 0; j < masks.length; j++) {
        const mask = masks[j];
        const bit = 1 << j;

        for (let sample = 0; sample < bits.length; sample++) {
            if (sampleAccepts[sample] === 1 && mask[sample] === 1) {
                bits[sample] |= bit;
            }
        }
    }

    return bits;
}

function addMaskTotals(
    records: PopulationRecords,
    acceptance: SampleClassAcceptance,
    values: Uint32Array,
    bounds: Uint32Array,
    bits: Uint32Array,
    counts: Uint32Array[],
    totals: Float64Array[]
) {
    const { partEvents, partRecords, blocks, blockSize } = records;
    const { keys, keyClasses } = records.classes;
    const { samples, classAccepts, byRecords } = acceptance;
    // Adds a count and a weight of a sample to the bin of every mask taking the sample
    const add = (sample: number, count: number, weight: number, bin: number) => {
        let sampleBits = bits[sample];

        while (sampleBits !== 0) {
            const lowest = sampleBits & -sampleBits;
            const mask = 31 - Math.clz32(lowest);

            counts[mask][bin] += count;
            totals[mask][bin] += weight;
            sampleBits ^= lowest;
        }
    };
    // Adds the accepted events of a range, or takes them away
    const addEvents = (start: number, end: number, bin: number, sign: number) => {
        for (let i = start; i < end; i++) {
            if (values[i] !== 0 && classAccepts[keyClasses[keys[i]]] === 1) {
                add(samples[i], sign, sign * values[i], bin);
            }
        }
    };
    // Adds the accepted records of a part; a part's records are in one block
    const addPart = (part: number, bin: number) => {
        const first = partRecords[part];
        const blockStart = Math.floor(first / blockSize) * blockSize;
        const block = blocks[blockStart / blockSize];
        const end = partRecords[part + 1] - blockStart;

        for (let i = first - blockStart; i < end; i++) {
            if (classAccepts[block.classes[i]] === 1) {
                add(block.samples[i], block.counts[i], block.weights[i], bin);
            }
        }
    };
    let part = 0;

    for (let bin = 0; bin < bounds.length - 1; bin++) {
        const end = bounds[bin + 1];
        let start = bounds[bin];

        while (partEvents[part + 1] <= start && part < partEvents.length - 2) {
            part++;
        }

        while (start < end) {
            const partStart = partEvents[part];
            const partEnd = partEvents[part + 1];
            const pieceEnd = Math.min(end, partEnd);
            const outside = start - partStart + partEnd - pieceEnd;

            if (byRecords && outside < pieceEnd - start) {
                addPart(part, bin);
                addEvents(partStart, start, bin, -1);
                addEvents(pieceEnd, partEnd, bin, -1);
            } else {
                addEvents(start, pieceEnd, bin, 1);
            }

            start = pieceEnd;

            if (start === partEnd) {
                part++;
            }
        }
    }
}
