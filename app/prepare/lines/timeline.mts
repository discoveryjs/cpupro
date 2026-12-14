import type { Profile } from '../profile.mjs';
import type { Axis, Metric, ProfileLineMethods, TimelineLine } from './types.js';
import type { V8CpuProfile } from '../types.js';
import type { SampledTreeSet } from '../computations/sampled-tree-set.js';
import { createLineBreakdown } from './breakdown.js';
import { PopulationFiltered, type Population } from '../computations/population.js';
import { FilterSet } from '../computations/filter-set.js';
import { RangeSelection, RangeView } from '../computations/range.js';
import { noopWorkHandler, WorkHandler } from '../misc/work.js';
import { fractionDigits } from '../misc/utils.js';
import { formatMicrosecondsTime } from '../misc/time-utils.js';

export type CreateTimelineOptions = {
    work: WorkHandler;
};

const metricName: Record<Metric, string> = {
    axis: 'Profiling time',
    samplingInterval: 'Sampling interval',
    selfValue: 'Self time',
    nestedValue: 'Nested time',
    totalValue: 'Total time',
    interval: 'Duration'
};
const metricDefinitions: Record<Metric, string> = {
    axis: [
        'The time of the profiling session, excluding the time before the first sample and after the last sample, which are periods with no samples. The total profiling time is calculated by summing the durations of all captured samples and is used as the basis for computing time percentages.',
        'The time before the first sample represents the start-up overhead of the profiling session, which is minimal if profiling begins at program start but may be longer if initiated during program execution.',
        'The time after the last sample is typically zero unless it includes overhead from concluding the profiling session or adjustments from excluding idle samples at the end.',
        '- Profiling session time: `{{primaryLine.axisEnd - primaryLine.axisStart | ms()}}`',
        '- Time before first sample: `{{primaryLine.axisStartNoSamples | ms()}}`',
        '- Time after last sample: `{{primaryLine.axisEndNoSamples | ms()}}`',
        '- Profiling time:<br>`{{primaryLine.axisEnd - primaryLine.axisStart | ms()}}` – `{{primaryLine.axisStartNoSamples | ms()}}` – `{{primaryLine.axisEndNoSamples | ms()}}` = `{{primaryLine.axisTotal | ms()}}`'
    ].join('\n'),
    samplingInterval: '',
    selfValue: 'The time spent executing a function\'s own code, excluding any time used by other functions it calls.',
    nestedValue: 'The time accounted for the execution of functions that are called by a given function, excluding the time taken to execute the original function\'s own code itself.',
    totalValue: 'The complete time taken to execute a function. It includes both \'self time\', which is the time the function spends executing its own code, and \'nested time\', which is the time spent executing all other functions that are called from within this function.',
    interval: 'The time duration of a specific range.'
};
const timelineMethods: ProfileLineMethods = {
    formatValue(value: number, resolution = 100) {
        return `${(value / 1000).toFixed(fractionDigits(resolution, 1000))} ms`;
    },
    valueWithUnit(value: number, resolution = 100) {
        return {
            value: (value / 1000).toFixed(fractionDigits(resolution, 1000)),
            unit: 'ms'
        };
    },
    formatScaleValue(value: number, scaleLength: number, step?: number) {
        return formatMicrosecondsTime(value, scaleLength, false, step);
    },
    metricName(metric: Metric): string {
        return metricName[metric];
    },
    metricDefinition(metric: Metric): string {
        return metricDefinitions[metric];
    }
};

/**
 * Create timeline (CPU time profiling line) from processed profile data.
 * This is the primary line for CPU profiles, showing time-based metrics.
 */
export async function createTimeline(
    data: V8CpuProfile,
    axis: Axis,
    population: Population,
    sampledTreeSet: SampledTreeSet,
    sampleAllocationIds: Uint32Array | null, // the last allocation ID every sample recorded
    options: CreateTimelineOptions
): Promise<TimelineLine | null> {
    const {
        work = noopWorkHandler
    } = options || {};
    const sourceInfo = {
        nodes: data.nodes.length,
        samples: data.samples.length,
        samplesInterval: data._samplesInterval || axis.samplesInterval
    };

    const range = new RangeSelection({ name: 'profile-time', unit: 'us' })
        .view({ start: 0, end: axis.total }, axis.start + axis.startNoSamples);
    const line: TimelineLine = {
        type: 'timeline',
        kind: 'time' as const,
        profile: null as unknown as Profile, // to be set by caller
        sourceInfo,

        axisStart: axis.start,
        axisStartNoSamples: axis.startNoSamples,
        axisEnd: axis.end,
        axisEndNoSamples: axis.endNoSamples,
        axisTotal: axis.total,

        values: population.values,
        attributes: [],
        eventClasses: population.records.classes,
        filters: new FilterSet(),
        filterComputations: [],
        viewport: new RangeView(new RangeSelection(range.selection.space), range.frame, range.extent),
        zoom: new RangeView(new RangeSelection(range.selection.space), range.frame, range.extent),
        window: new RangeView(new RangeSelection(range.selection.space), range.frame, range.extent),
        range,
        breakdowns: [],
        mappings: Object.create(null),
        signatures: null,
        sampleAllocationIds,

        // Important: The methods MUST be defined outside of the function to avoid retaining
        // the context of this function, which would prevent garbage collection of the temporary data
        // used to create the line.
        ...timelineMethods
    };

    const populationViewport = new PopulationFiltered(population);
    const populationFiltered = new PopulationFiltered(populationViewport);
    const populationWindow = new PopulationFiltered(population);
    const callStackBreakdown = await createLineBreakdown(
        'call-stack',
        line,
        populationFiltered,
        populationViewport,
        populationWindow,
        sampledTreeSet,
        work
    );
    line.breakdowns.push(callStackBreakdown);

    return line;
}
