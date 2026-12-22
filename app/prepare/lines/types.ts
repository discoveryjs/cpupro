import { CallTree } from '../computations/call-tree';
import type { FilterSet } from '../computations/filter-set.js';
import type { LineFilterComputation } from './filters/types.js';
import type { RangeView } from '../computations/range.js';
import type { EventSignatures } from './event-signatures.js';
import type { EventClasses } from '../computations/population-filter.js';
import type { SampledTreeSet } from '../computations/sampled-tree-set.js';
import { DictionaryMetrics, TreeMetrics } from '../computations/metrics';
import { TreeValueBounds } from '../computations/tree-node-bounds';
import { Population, PopulationFiltered } from '../computations/population';
import { Profile } from '../profile.mjs';
import {
    AllocationBirthMarker,
    AllocationHeapObjectMap,
    CpuProCallFrame,
    CpuProCategory,
    CpuProCompilationSubject,
    CpuProLocation,
    CpuProModule,
    CpuProNode,
    CpuProOwner,
    CpuProPackage
} from '../types';

export type ProfileLineType = 'timeline' | 'memline';
export type LineKind = 'time' | 'memory'
export type Metric =
    | 'axis'
    | 'samplingInterval'
    | 'selfValue'
    | 'nestedValue'
    | 'totalValue'
    | 'interval';

export type LineTreeMetricState<T extends CpuProNode> = {
    nodes: TreeMetrics<T>;
    dict: DictionaryMetrics<T>;
};

export type LineTreeDimension<T extends CpuProNode> = {
    tree: CallTree<T>;
    sampleToNode: Uint32Array;
    all: LineTreeMetricState<T>;
    filtered: LineTreeMetricState<T>;
    bounds: TreeValueBounds<T>;
};

export type ProfileLineBreakdown = {
    kind: string;
    line: ProfileLine;
    source: SampledTreeSet['source'];
    population: Population;
    populationViewport: PopulationFiltered;
    // Histogram data: the filters of populationViewport over the line's window
    populationWindow: PopulationFiltered;
    populationFiltered: PopulationFiltered;
    recomputeMetrics: () => void;
    locations: LineTreeDimension<CpuProLocation> | null;
    callFrames: LineTreeDimension<CpuProCallFrame> | null;
    modules: LineTreeDimension<CpuProModule> | null;
    packages: LineTreeDimension<CpuProPackage> | null;
    categories: LineTreeDimension<CpuProCategory> | null;
    owners: LineTreeDimension<CpuProOwner> | null;
};

export type ProfileLineAllocationTypeAttribute = {
    name: 'allocationType';
    keys: Uint8Array | Uint32Array;
    entries: Uint8Array | Uint32Array;
    dict: string[];
};
export type ProfileLineAllocationGcEpochAttribute = {
    name: 'allocationGcEpoch';
    keys: Uint8Array | Uint32Array;
    entries: Uint8Array | Uint32Array;
    dict: GcEpochDictEntry[];
};
export type ProfileLineAllocationLifespanAttribute = {
    name: 'allocationLifespan';
    keys: Uint8Array | Uint32Array;
    entries: Uint8Array | Uint32Array;
    dict: string[];
};
export type ProfileLineAllocationSpaceAttribute = {
    name: 'allocationSpace';
    keys: Uint8Array | Uint32Array;
    entries: Uint8Array | Uint32Array;
    dict: AllocationSpaceDictEntry[];
};
export type ProfileLineAllocationCodeTypeAttribute = {
    name: 'allocationCodeType';
    keys: Uint8Array | Uint32Array;
    entries: Uint8Array | Uint32Array;
    dict: string[];
};
// Owners of allocations: runs of consecutive allocations of one compilation subject, the innermost compilation over
// them; allocations out of the runs have no owner. Owners are few of a memline's allocations, so they're no attribute
// with a value per allocation
export type CompilationOwners = {
    starts: Uint32Array;   // per run: its first allocation
    ends: Uint32Array;     // per run: the allocation after its last one
    subjects: Uint32Array; // per run: the index of its subject in the dictionary
    dict: CpuProCompilationSubject[];
    readonly values: Int32Array; // per allocation: the index of its subject, -1 out of runs, materialized when read
};
// Runs of allocations by their birth epochs, the epochs after collections that markers of the recording give, a run
// per marker, empty for a collection right after another one
export type AllocationBirthEpochs = {
    name: 'birthEpoch';
    starts: Uint32Array; // per marker: the first allocation born after it
    ends: Uint32Array;   // per marker: the start of the next one, the end of the allocations after the last one
    groups: Uint32Array; // per marker: its index
    dict: AllocationBirthMarker[];
    readonly values: Int32Array; // per allocation: the index of its marker, materialized when read
};
export type ProfileLineAllocationCompilationStageAttribute = {
    name: 'allocationCompilationStage';
    keys: Uint8Array | Uint32Array;
    entries: Uint8Array | Uint32Array;
    dict: string[];
};
// Keys of an attribute per event are codes of its values, and entries give the dictionary entry of every key, so
// attributes take the keys of events of another attribute through their own entries (lifespans are kinds of GC
// epochs). A line attribute's `values` are the dictionary indices of its events, materialized when read for queries
// and views over events (see defineAttributeValues)
export type ProfileLineAttributeKeys =
    | ProfileLineAllocationTypeAttribute
    | ProfileLineAllocationGcEpochAttribute
    | ProfileLineAllocationLifespanAttribute
    | ProfileLineAllocationSpaceAttribute
    | ProfileLineAllocationCodeTypeAttribute
    | ProfileLineAllocationCompilationStageAttribute;
export type ProfileLineAttribute = ProfileLineAttributeKeys & {
    readonly values: Uint8Array | Uint32Array; // per event: the dictionary index of its value
};

export type Axis = {
    start: number;
    startNoSamples: number;
    end: number;
    endNoSamples: number;
    total: number;
    samplesInterval: number;
}

export type ProfileLineMethods = {
    // A resolution is the smallest difference of values to tell apart, by default a tenth of a unit
    formatValue(value: number, resolution?: number): string;
    valueWithUnit(value: number, resolution?: number): { value: string; unit: string };
    // A value on a scale of a length, e.g. a ruler label: the unit follows the scale length rather than the value,
    // a step of the scale gives the fraction digits that tell steps apart
    formatScaleValue(value: number, scaleLength: number, step?: number): string;
    metricName(metric: Metric): string;
    metricDefinition(metric: Metric): string;
}

export type ProfileLineMapping = {
    line: ProfileLine;
    inverse: ProfileLineMapping;
    // The target event of every event; an event after the recorded targets maps to their count, e.g. an allocation
    // recorded after the last CPU sample maps to the sample of no time a profile ends with
    targets: Uint32Array;
    // Targets never decrease along the events, so events with targets in a range are one interval
    nondecreasing: boolean;
};

export type ProfileLine = {
    type: ProfileLineType;
    kind: LineKind;
    profile: Profile;

    sourceInfo: {
        nodes: number;
        samples: number;
        samplesInterval: number;
    };

    // Axis metadata
    axisStart: number;
    axisStartNoSamples: number;
    axisEnd: number;
    axisEndNoSamples: number;
    axisTotal: number;

    // Stream of signals (e.g. time deltas, memory allocations) for this line in its primary axis
    values: Uint32Array;
    attributes: ProfileLineAttribute[];
    // Classes of the events by the values of attributes with event filters; populations of the line group their
    // events by them, and signatures combine them with other columns
    eventClasses: EventClasses;
    filters: FilterSet;
    // Computations of the filters, which prepare the acceptance of the shared settings and of selections of scopes
    filterComputations: LineFilterComputation[];
    // The scope of populations: tables, totals, indicators and filters follow it
    viewport: RangeView;
    // A range displayed within the viewport: zooming changes what timelines show, not populations
    zoom: RangeView;
    // Window of histogram data: the zoom quantized to aligned levels of the viewport, so zooming and panning
    // inside it changes how histograms are displayed, not their data
    window: RangeView;
    range: RangeView;

    // Line-owned tree breakdowns. Several lines may reuse the same tree structure,
    // while keeping independent sample-to-node mappings and metrics.
    breakdowns: ProfileLineBreakdown[];

    // Mappings to other lines (key = target line kind)
    mappings: Record<ProfileLineType, ProfileLineMapping>;

    // Signatures of the line events for repeated aggregation, once breakdowns and filters are prepared
    signatures: EventSignatures | null;
} & ProfileLineMethods;

export type TimelineLine = ProfileLine & {
    type: 'timeline';
    kind: 'time';
    sampleAllocationIds: Uint32Array | null; // the last allocation ID every sample recorded, of the samples recording one
};

export type ProfileMemline = ProfileLine & {
    type: 'memline';
    kind: 'memory';
    allocationIds: Uint32Array | Float64Array | null; // the ID of every allocation, ascending
    firstAllocationId: number | null; // the first of consecutive allocation IDs, null when they aren't consecutive
    allocationHeapObjectMap: AllocationHeapObjectMap | null; // allocations alive in heap snapshots, by their objects
    compilationOwners: CompilationOwners | null;
    allocationBirthEpochs: AllocationBirthEpochs | null;
};

export type GcEpochDictEntry = {
    type: 'minor' | 'major' | 'none' | 'unknown'; // 'none' for allocations not collected by GC, 'unknown' for missed epochs
    epoch: number;
    color: string;
};
export type AllocationSpaceDictEntry = {
    code: string;
    name: string;
    color: string;
};
