import { TIMINGS } from '../const.js';
import { createSampleBreakdown, type DictDimension, type TreeDimension } from '../computations/metrics.js';
import type { WorkHandler } from '../misc/work.js';
import type { CpuProCallFrame, CpuProCategory, CpuProLocation, CpuProModule, CpuProNode, CpuProOwner, CpuProPackage } from '../types.js';
import type { LineTreeDimension, ProfileLine, ProfileLineBreakdown } from './types.js';
import type { SampledTreeDimension, SampledTreeSet } from '../computations/sampled-tree-set.js';
import { PopulationFiltered, type Population } from '../computations/population.js';
import type { PreparedAttributeFilter } from '../computations/attribute-filter.js';
import type { Range } from '../computations/coordinates.js';
import { TreeValueBounds } from '../computations/tree-node-bounds.js';

export async function createLineBreakdown(
    kind: string,
    line: ProfileLine,
    populationFiltered: PopulationFiltered,
    populationViewport: PopulationFiltered,
    populationWindow: PopulationFiltered,
    { source, sampledTrees, dimensions: dimensionNames }: SampledTreeSet,
    work: WorkHandler
): Promise<ProfileLineBreakdown> {
    const population = populationFiltered.population;
    const { recomputeMetrics, dimensions } = await work('create breakdown dimensions', () => {
        const computeStart = Date.now();
        const { recomputeMetrics, dimensions } = createSampleBreakdown(populationFiltered, sampledTrees);
        const lineDimensions = dimensions.map(dimension =>
            createBreakdownDimension(dimension, population)
        );

        TIMINGS && console.log('Compute timings:', Date.now() - computeStart);

        return { recomputeMetrics, dimensions: lineDimensions };
    });
    const dimensionByName: Partial<Record<SampledTreeDimension, LineTreeDimension<CpuProNode>>> = {};

    for (let i = 0; i < dimensionNames.length; i++) {
        dimensionByName[dimensionNames[i]] = dimensions[i];
    }

    return {
        kind,
        line,
        source,
        population,
        populationViewport,
        populationWindow,
        populationFiltered,
        recomputeMetrics,
        locations: (dimensionByName.locations ?? null) as LineTreeDimension<CpuProLocation> | null,
        callFrames: dimensionByName.callFrames as LineTreeDimension<CpuProCallFrame>,
        modules: dimensionByName.modules as LineTreeDimension<CpuProModule>,
        packages: dimensionByName.packages as LineTreeDimension<CpuProPackage>,
        categories: dimensionByName.categories as LineTreeDimension<CpuProCategory>,
        owners: dimensionByName.owners as LineTreeDimension<CpuProOwner>
    };
}

function createBreakdownDimension<T extends CpuProNode>(
    { dict, tree }: { dict: DictDimension<T>; tree: TreeDimension<T> },
    population: Population
): LineTreeDimension<T> {
    return {
        tree: tree.all.tree,
        sampleToNode: tree.all.sampleToNode,
        all: {
            nodes: tree.all,
            dict: dict.all
        },
        filtered: {
            nodes: tree.filtered,
            dict: dict.filtered
        },
        bounds: new TreeValueBounds(
            tree.all.tree,
            tree.all.sampleToNode,
            population.cumulative,
            population.samples
        )
    };
}

const breakdownDimensions: SampledTreeDimension[] = [
    'locations',
    'callFrames',
    'modules',
    'packages',
    'categories',
    'owners'
];

// The events of a breakdown that filters accept, within intervals of events [starts[i], ends[i]) when they are given:
// a population of the Base with the filters set and the positions of the intervals as its ranges, and the filtered
// metrics of the dimensions over it. Whole-line metrics and bounds of the dimensions are the breakdown's; the
// viewport, window and selection of the breakdown are that population
export function restrictBreakdown(
    breakdown: ProfileLineBreakdown,
    filters: PreparedAttributeFilter[],
    events: { starts: Uint32Array; ends: Uint32Array } | null
): ProfileLineBreakdown {
    const populationFiltered = new PopulationFiltered(breakdown.population);
    const names = breakdownDimensions.filter(name => breakdown[name] !== null);
    const trees = names.map(name => breakdown[name]!);

    const { recomputeMetrics, dimensions } = createSampleBreakdown(populationFiltered, trees);

    // Set after the metrics subscribe, which take the population for the Base until it changes
    populationFiltered.filter.batch(() => {
        for (let i = 0; i < filters.length; i++) {
            populationFiltered.filter.set(filters[i]);
        }
    });

    if (events !== null) {
        const { cumulative, cumulativeEnd } = breakdown.population;
        const { starts, ends } = events;
        const ranges: Range[] = new Array(starts.length);

        // Positions of events are their starts, the end of the last event is the end of the axis
        for (let i = 0; i < starts.length; i++) {
            ranges[i] = {
                start: cumulative[starts[i]],
                end: ends[i] < cumulative.length
                    ? cumulative[ends[i]]
                    : cumulativeEnd
            };
        }

        populationFiltered.setRanges(ranges);
    }
    const restrictedDimensions: Partial<Record<SampledTreeDimension, LineTreeDimension<CpuProNode>>> = {};

    for (let i = 0; i < names.length; i++) {
        const { tree, dict } = dimensions[i];

        restrictedDimensions[names[i]] = {
            ...breakdown[names[i]]!,
            filtered: {
                nodes: tree.filtered,
                dict: dict.filtered
            }
        };
    }

    return Object.assign(
        {
            ...breakdown,
            populationViewport: populationFiltered,
            populationWindow: populationFiltered,
            populationFiltered,
            recomputeMetrics
        },
        restrictedDimensions
    );
}
