import { Observer, exposeGetters } from './misc.js';
import { CpuProNode, CpuProScript } from '../types.js';
import { CallTree, AncestorSubsetCallTree } from './call-tree.js';
import { Population, PopulationFiltered } from './population.js';
import {
    computeMetrics,
    createDimensionMaps,
    type DictionaryMetricsMap,
    type DimensionMaps,
    type TreeMetricsMap
} from './metrics.compute.js';

export type DictDimension<T extends CpuProNode> = {
    all: DictionaryMetrics<T>;
    filtered: DictionaryMetrics<T>;
}

export type TreeDimension<T extends CpuProNode> = {
    all: TreeMetrics<T>;
    filtered: TreeMetrics<T>;
}

export type SampledTree<T> = {
    tree: CallTree<T>;
    sampleToNode: Uint32Array;
};

export class TreeMetrics<T extends CpuProNode> extends Observer {
    tree: CallTree<T>;
    sampleToNode: Uint32Array;
    // Gives the metric arrays brought up to date
    #values: () => TreeMetricsMap<T>;

    constructor(
        tree: CallTree<T>,
        sampleToNode: Uint32Array,
        values: () => TreeMetricsMap<T>
    ) {
        super();

        this.tree = tree;
        this.sampleToNode = sampleToNode;
        this.#values = values;
        exposeGetters(this, TreeMetrics.prototype, ['samplesCount', 'selfValues', 'nestedValues']);
    }

    get samplesCount() {
        return this.#values().samplesCount;
    }

    get selfValues() {
        return this.#values().selfValues;
    }

    get nestedValues() {
        return this.#values().nestedValues;
    }

    getMetrics(index: number) {
        const samples = this.samplesCount[index];
        const selfValue = this.selfValues[index];
        const nestedValue = this.nestedValues[index];

        return {
            node: this.tree.getEntry(index),
            samples,
            selfValue,
            nestedValue,
            totalValue: selfValue + nestedValue
        };
    }

    getValueMetrics(valueIndex: number) {
        const { tree, samplesCount, selfValues, nestedValues } = this;
        const { nested } = tree;
        let samples = 0;
        let selfValue = 0;
        let nestedValue = 0;

        for (const index of tree.selectNodes(valueIndex, true)) {
            samples += samplesCount[index];
            selfValue += selfValues[index];

            if (nested[index] === 0) {
                nestedValue += nestedValues[index];
            }
        }

        return {
            value: tree.dictionary[valueIndex],
            samples,
            selfValue,
            nestedValue,
            totalValue: selfValue + nestedValue
        };
    }
}

function projectSampleToNode<T extends CpuProNode>(tree: CallTree<T>, sourceMetrics: TreeMetrics<T>) {
    if (tree === sourceMetrics.tree) {
        return sourceMetrics.sampleToNode;
    }

    if (tree.sourceTree !== sourceMetrics.tree) {
        throw new Error('Unable to project samples: tree source does not match source metrics tree');
    }

    const sampleToNode = new Uint32Array(sourceMetrics.sampleToNode.length);
    const excludedNode = tree.nodes.length;

    for (let i = 0; i < sampleToNode.length; i++) {
        const nodeIndex = tree.sourceIdToNode[sourceMetrics.sampleToNode[i]];

        sampleToNode[i] = nodeIndex >= 0
            ? nodeIndex
            : excludedNode;
    }

    return sampleToNode;
}

// The SubsetTreeMetrics class is mostly the same as TreeMetrics, but works with subtrees.
// It uses sampleToNode to land samples to existing nodes and the rest
// to a special (last) element in samplesCount/selfValues/nestedValues arrays.
export class SubsetTreeMetrics<T extends CpuProNode> extends TreeMetrics<T> {
    population: Population | PopulationFiltered;

    constructor(tree: CallTree<T>, population: Population | PopulationFiltered, sourceMetrics: TreeMetrics<T>) {
        const size = tree.nodes.length + 1; // add extra element for excluded metrics
        const sampleToNode = projectSampleToNode(tree, sourceMetrics);
        const treeMap = {
            tree,
            sampleToNode,
            samplesCount: new Uint32Array(size),
            selfValues: new Float64Array(size),
            nestedValues: new Float64Array(size)
        };

        super(tree, sampleToNode, () => treeMap);

        this.population = population;
        this.subscribe = this.population.subscribe.bind(this.population);
        this.recompute();
    }

    get excludedMetrics() {
        const { samplesCount, selfValues, nestedValues } = this;
        const lastIndex = samplesCount.length - 1;

        return {
            samples: samplesCount[lastIndex],
            selfValue: selfValues[lastIndex],
            nestedValue: nestedValues[lastIndex],
            totalValue: selfValues[lastIndex] + nestedValues[lastIndex]
        };
    }

    recompute() {
        const treeMap = {
            tree: this.tree,
            sampleToNode: this.sampleToNode,
            samplesCount: this.samplesCount,
            selfValues: this.selfValues,
            nestedValues: this.nestedValues
        };

        computeMetrics(this.population.samplesCount, this.population.samplesTotal, treeMap, null);
    }
}

// AncestorSubsetTreeMetrics computes metrics for an AncestorSubsetCallTree by
// reading values from the original tree's filtered metrics. Each node in the
// ancestor tree maps to one or more original tree nodes (via nodeOriginals).
// Values are summed across all originals, giving each ancestor the total time
// that flows through it toward the focused call frame.
export class AncestorSubsetTreeMetrics<T extends CpuProNode> extends TreeMetrics<T> {
    originalMetrics: TreeMetrics<T>;

    constructor(tree: AncestorSubsetCallTree<T>, originalMetrics: TreeMetrics<T>) {
        const size = tree.nodes.length + 1; // +1 for excluded slot (compatibility)
        const sampleToNode = projectSampleToNode(tree, originalMetrics);
        const treeMap = {
            tree,
            sampleToNode,
            samplesCount: new Uint32Array(size),
            selfValues: new Float64Array(size),
            nestedValues: new Float64Array(size)
        };

        super(tree, sampleToNode, () => treeMap);

        this.originalMetrics = originalMetrics;
        this.subscribe = originalMetrics.subscribe.bind(originalMetrics);
        this.recompute();
    }

    recompute() {
        const { selfValues, nestedValues, samplesCount } = this;
        const origSelf = this.originalMetrics.selfValues;
        const origNested = this.originalMetrics.nestedValues;
        const origSamples = this.originalMetrics.samplesCount;
        const ancestorTree = this.tree as AncestorSubsetCallTree<T>;
        const { nodeOriginals, nodeOriginalsOffset, nodeOriginalsCount } = ancestorTree;
        const origNestedFlag = this.originalMetrics.tree.nested;

        selfValues.fill(0);
        nestedValues.fill(0);
        samplesCount.fill(0);

        for (let i = 0; i < nodeOriginalsCount.length; i++) {
            const start = nodeOriginalsOffset[i];
            const end = start + nodeOriginalsCount[i];

            for (let j = start; j < end; j++) {
                const origIdx = nodeOriginals[j];

                selfValues[i] += origSelf[origIdx];
                samplesCount[i] += origSamples[origIdx];

                // For nodes that are occurrences of the focused value (mapped to root),
                // skip nestedValues for recursive occurrences to avoid double-counting
                // (same logic as getValueMetrics)
                if (origNestedFlag[origIdx] === 0) {
                    nestedValues[i] += origNested[origIdx];
                }
            }
        }
    }
}

export type DictionaryMetric<T> = {
    entryIndex: number;
    entry: T;
    samples: number;
    selfValue: number;
    nestedValue: number;
    totalValue: number;
};

// An entry's link to the metric arrays of its dictionary, which its fields read
const dictionaryMetricValues = Symbol('values');

type DictionaryMetricWithValues<T> = DictionaryMetric<T> & {
    [dictionaryMetricValues]: () => DictionaryMetricsMap<T>;
};

// PERF: The fields of entries are accessors shared by every dictionary, so all entries have one shape. Accessors
// made per dictionary turn the entries of every dictionary but the first into dictionary mode objects, which take
// ten times more memory and read several times slower
const dictionaryMetricFields = {
    samples: {
        enumerable: true,
        get(this: DictionaryMetricWithValues<unknown>) {
            return this[dictionaryMetricValues]().samplesCount[this.entryIndex];
        }
    },
    selfValue: {
        enumerable: true,
        get(this: DictionaryMetricWithValues<unknown>) {
            return this[dictionaryMetricValues]().selfValues[this.entryIndex];
        }
    },
    nestedValue: {
        enumerable: true,
        get(this: DictionaryMetricWithValues<unknown>) {
            const { selfValues, totalValues } = this[dictionaryMetricValues]();

            return totalValues[this.entryIndex] - selfValues[this.entryIndex];
        }
    },
    totalValue: {
        enumerable: true,
        get(this: DictionaryMetricWithValues<unknown>) {
            return this[dictionaryMetricValues]().totalValues[this.entryIndex];
        }
    }
};

// Positions of entities in the dictionaries of trees. A page reads the metrics of one entity of a dictionary of up
// to hundreds of thousands, so the index is built on the first lookup and kept with the dictionary, which the metrics
// of all events and of the filtered ones share
const dictionaryEntityPositions = new WeakMap<readonly unknown[], Map<unknown, number>>();

function getDictionaryEntityPositions(dictionary: readonly unknown[]) {
    let positions = dictionaryEntityPositions.get(dictionary);

    if (positions === undefined) {
        positions = new Map();

        for (let i = 0; i < dictionary.length; i++) {
            positions.set(dictionary[i], i);
        }

        dictionaryEntityPositions.set(dictionary, positions);
    }

    return positions;
}

// Positions of the entities of the dictionaries of trees by their scripts: a source view reads the metrics of the
// locations within a function, of a dictionary of up to hundreds of thousands of locations, tens of thousands of
// a script. Entities without a script (packages, categories) have none
const dictionaryScriptEntityPositions = new WeakMap<readonly unknown[], Map<CpuProScript, number[]>>();

function getDictionaryScriptEntityPositions(dictionary: readonly CpuProNode[]) {
    let positions = dictionaryScriptEntityPositions.get(dictionary);

    if (positions === undefined) {
        positions = new Map();

        for (let i = 0; i < dictionary.length; i++) {
            const entity = dictionary[i];
            const script = 'script' in entity
                ? entity.script
                : null;

            if (script !== null) {
                let scriptPositions = positions.get(script);

                if (scriptPositions === undefined) {
                    scriptPositions = [];
                    positions.set(script, scriptPositions);
                }

                scriptPositions.push(i);
            }
        }

        dictionaryScriptEntityPositions.set(dictionary, positions);
    }

    return positions;
}

function createDictionaryMetric<T>(entryIndex: number, entry: T, values: () => DictionaryMetricsMap<T>) {
    const metric = {
        entryIndex,
        entry,
        [dictionaryMetricValues]: values
    };

    // PERF: Fields defined one by one take about half the time of Object.defineProperties()
    Object.defineProperty(metric, 'samples', dictionaryMetricFields.samples);
    Object.defineProperty(metric, 'selfValue', dictionaryMetricFields.selfValue);
    Object.defineProperty(metric, 'nestedValue', dictionaryMetricFields.nestedValue);
    Object.defineProperty(metric, 'totalValue', dictionaryMetricFields.totalValue);

    return metric as DictionaryMetricWithValues<T>;
}

export class DictionaryMetrics<T extends CpuProNode> extends Observer {
    dictionary: T[];
    #entries: DictionaryMetric<T>[] | null = null; // the entries created so far, by their positions
    #entriesComplete = false;
    #values: () => DictionaryMetricsMap<T>; // gives the metric arrays brought up to date

    constructor(
        dictionary: T[],
        values: () => DictionaryMetricsMap<T>
    ) {
        super();

        this.dictionary = dictionary;
        this.#values = values;
        exposeGetters(this, DictionaryMetrics.prototype, ['samplesCount', 'selfValues', 'totalValues', 'entries']);
    }

    get samplesCount() {
        return this.#values().samplesCount;
    }

    get selfValues() {
        return this.#values().selfValues;
    }

    get totalValues() {
        return this.#values().totalValues;
    }

    // Entries are created when read, since views read the entries of a few dictionaries, and a page the entry of one
    // entity, which is created alone. Their fields read the dictionary's values, so an entry kept by a consumer is
    // current after a change; the fields are own accessors since Jora reads own properties
    get entries() {
        const entries = this.#entries ??= new Array(this.dictionary.length);

        if (!this.#entriesComplete) {
            const { dictionary } = this;
            const values = this.#values;

            for (let i = 0; i < dictionary.length; i++) {
                entries[i] ??= createDictionaryMetric(i, dictionary[i], values);
            }

            this.#entriesComplete = true;
        }

        return entries;
    }

    // The entry of an entity, null when the dictionary has no such entity
    getEntry(sourceEntry: T): DictionaryMetric<T> | null {
        const position = getDictionaryEntityPositions(this.dictionary).get(sourceEntry);

        if (position === undefined) {
            return null;
        }

        return this.#entryAt(position);
    }

    // The entries of the entities of a script the filter accepts, in the order of the dictionary
    getScriptEntries(script: CpuProScript, accept: (entity: T) => unknown) {
        const { dictionary } = this;
        const positions = getDictionaryScriptEntityPositions(dictionary).get(script) ?? [];
        const entries: DictionaryMetric<T>[] = [];

        for (let i = 0; i < positions.length; i++) {
            const position = positions[i];

            if (accept(dictionary[position])) {
                entries.push(this.#entryAt(position));
            }
        }

        return entries;
    }

    #entryAt(position: number) {
        const entries = this.#entries ??= new Array(this.dictionary.length);

        entries[position] ??= createDictionaryMetric(position, this.dictionary[position], this.#values);

        return entries[position];
    }
}

// Metrics of the entries of a dictionary by groups: the entries of group g are at [offsets[g], offsets[g + 1]) in
// dictionary order, with their samples, self and total values
export type GroupDictionaryMetrics = {
    offsets: Uint32Array;
    entries: Uint32Array;
    samplesCount: Uint32Array;
    selfValues: Float64Array;
    totalValues: Float64Array;
};

// Positions of a line of time, its CPU samples: the node of a tree, and the count and the total of the events
// of every position; a position of no events counts zero
export type TreePositions = {
    nodes: Uint32Array;
    counts: ArrayLike<number>;
    totals: ArrayLike<number>;
};

// Metrics of the dictionary of a tree by groups of intervals of positions [starts[i], ends[i]), a group taking
// the indices of its intervals: an entry takes the self values of the nodes of its positions, and its total from
// the subtrees of its nodes not nested in another of its nodes, as the metrics of all events do. A group sums the
// nodes of its positions first, then takes every ancestor of those nodes once and sums the subtree of each from its
// children. The sums take arrays of the size of the tree, allocated once and cleared by every group, as groups may
// be read one by one
export function createGroupDictionaryMetrics(tree: CallTree<unknown>) {
    const { nodes, parent, nested, dictionary } = tree;
    const nodeCounts = new Uint32Array(nodes.length);
    const nodeSelfValues = new Float64Array(nodes.length);
    const nodeNestedValues = new Float64Array(nodes.length);
    const nodeTaken = new Uint8Array(nodes.length);
    const chainNodes = new Uint32Array(nodes.length);
    const chainStarts = new Uint32Array(nodes.length + 1);
    const entryCounts = new Uint32Array(dictionary.length);
    const entrySelfValues = new Float64Array(dictionary.length);
    const entryTotalValues = new Float64Array(dictionary.length);
    const entryMet = new Uint8Array(dictionary.length);
    const metEntries = new Uint32Array(dictionary.length);
    const touchedNodes: number[] = [];

    return (
        positions: TreePositions,
        starts: Uint32Array,
        ends: Uint32Array,
        groupIntervals: number[][]
    ): GroupDictionaryMetrics => {
        const { counts, totals } = positions;
        const positionNodes = positions.nodes;
        const offsets = new Uint32Array(groupIntervals.length + 1);
        const cells = {
            entries: [] as number[],
            samplesCount: [] as number[],
            selfValues: [] as number[],
            totalValues: [] as number[]
        };

        for (let group = 0; group < groupIntervals.length; group++) {
            const intervals = groupIntervals[group];
            let takenCount = 0;
            let metCount = 0;

            for (let i = 0; i < intervals.length; i++) {
                const end = ends[intervals[i]];

                for (let j = starts[intervals[i]]; j < end; j++) {
                    const count = counts[j];

                    if (count !== 0) {
                        const node = positionNodes[j];

                        if (nodeCounts[node] === 0) {
                            touchedNodes.push(node);
                        }

                        nodeCounts[node] += count;
                        nodeSelfValues[node] += totals[j];
                    }
                }
            }

            // A touched node and its ancestors up to a node taken before make a chain, the root ending the first
            // one as its own parent: a node precedes its ancestors in its chain, and its taken parent is in an
            // earlier chain
            for (let i = 0; i < touchedNodes.length; i++) {
                chainStarts[i] = takenCount;

                for (let node = touchedNodes[i]; nodeTaken[node] === 0; node = parent[node]) {
                    nodeTaken[node] = 1;
                    chainNodes[takenCount++] = node;
                }
            }

            chainStarts[touchedNodes.length] = takenCount;

            // Chains from the last one take a node after all of its descendants, so its subtree is summed when
            // the node passes it to its parent
            for (let chain = touchedNodes.length - 1; chain >= 0; chain--) {
                const chainEnd = chainStarts[chain + 1];

                for (let i = chainStarts[chain]; i < chainEnd; i++) {
                    const node = chainNodes[i];
                    const entry = nodes[node];
                    const subtreeValue = nodeSelfValues[node] + nodeNestedValues[node];

                    if (entryMet[entry] === 0) {
                        entryMet[entry] = 1;
                        metEntries[metCount++] = entry;
                    }

                    entryCounts[entry] += nodeCounts[node];
                    entrySelfValues[entry] += nodeSelfValues[node];

                    if (nested[node] === 0) {
                        entryTotalValues[entry] += subtreeValue;
                    }

                    if (node !== 0) {
                        nodeNestedValues[parent[node]] += subtreeValue;
                    }

                    nodeCounts[node] = 0;
                    nodeSelfValues[node] = 0;
                    nodeNestedValues[node] = 0;
                    nodeTaken[node] = 0;
                }
            }

            const groupEntries = metEntries.subarray(0, metCount).sort();

            for (let i = 0; i < groupEntries.length; i++) {
                const entry = groupEntries[i];

                cells.entries.push(entry);
                cells.samplesCount.push(entryCounts[entry]);
                cells.selfValues.push(entrySelfValues[entry]);
                cells.totalValues.push(entryTotalValues[entry]);
                entryMet[entry] = 0;
                entryCounts[entry] = 0;
                entrySelfValues[entry] = 0;
                entryTotalValues[entry] = 0;
            }

            offsets[group + 1] = cells.entries.length;
            touchedNodes.length = 0;
        }

        return {
            offsets,
            entries: Uint32Array.from(cells.entries),
            samplesCount: Uint32Array.from(cells.samplesCount),
            selfValues: Float64Array.from(cells.selfValues),
            totalValues: Float64Array.from(cells.totalValues)
        };
    };
}

function copyMetrics<T>(source: DimensionMaps<T>, target: DimensionMaps<T>) {
    const { treeMap: sourceTreeMap, dictMap: sourceDictMap } = source;
    const { treeMap: targetTreeMap, dictMap: targetDictMap } = target;

    targetTreeMap.samplesCount.set(sourceTreeMap.samplesCount);
    targetTreeMap.selfValues.set(sourceTreeMap.selfValues);
    targetTreeMap.nestedValues.set(sourceTreeMap.nestedValues);
    targetDictMap.samplesCount.set(sourceDictMap.samplesCount);
    targetDictMap.selfValues.set(sourceDictMap.selfValues);
    targetDictMap.totalValues.set(sourceDictMap.totalValues);
}

function createDimension<T extends CpuProNode>(
    sampledTree: SampledTree<T>,
    allValues: () => DimensionMaps<T>,
    filteredValues: () => DimensionMaps<T>
): { dict: DictDimension<T>; tree: TreeDimension<T> } {
    const { tree, sampleToNode } = sampledTree;

    return {
        dict: {
            all: new DictionaryMetrics(tree.dictionary, () => allValues().dictMap),
            filtered: new DictionaryMetrics(tree.dictionary, () => filteredValues().dictMap)
        },
        tree: {
            all: new TreeMetrics(tree, sampleToNode, () => allValues().treeMap),
            filtered: new TreeMetrics(tree, sampleToNode, () => filteredValues().treeMap)
        }
    };
}

// Metrics of a breakdown are computed, and their arrays allocated, when a dimension is first read, since views read
// the metrics of the displayed breakdown only and the other breakdowns of a line may never be read. The metrics of
// all events are of the base population, the filtered ones of the filtered population and follow its changes when
// they are read; while the population is unchanged since the breakdown was created, the two are the same, and the
// one read second copies the other. The filtered metrics have arrays of their own even then, since a view keeps the
// arrays of the metrics it shows and reads them again when notified of a change
export function createSampleBreakdown<T extends readonly SampledTree<CpuProNode>[]>(
    population: PopulationFiltered,
    trees: [...T]
) {
    const base = population.population;
    const allDimensions: (DimensionMaps<CpuProNode> | null)[] = new Array(trees.length).fill(null);
    const filteredDimensions: (DimensionMaps<CpuProNode> | null)[] = new Array(trees.length).fill(null);
    const staleDimensions = new Uint8Array(trees.length);
    let populationChanged = false;
    const allValues = (index: number) => {
        let maps = allDimensions[index];

        if (maps === null) {
            const filtered = filteredDimensions[index];

            maps = allDimensions[index] = createDimensionMaps(trees[index]);

            if (!populationChanged && filtered !== null) {
                copyMetrics(filtered, maps);
            } else {
                computeMetrics(base.samplesCount, base.samplesTotal, maps.treeMap, maps.dictMap);
            }
        }

        return maps;
    };
    const filteredValues = (index: number) => {
        let maps = filteredDimensions[index];

        if (maps === null) {
            const all = allDimensions[index];

            maps = filteredDimensions[index] = createDimensionMaps(trees[index]);

            if (!populationChanged && all !== null) {
                copyMetrics(all, maps);
                return maps;
            }
        } else if (staleDimensions[index] === 0) {
            return maps;
        }

        staleDimensions[index] = 0;
        computeMetrics(population.samplesCount, population.samplesTotal, maps.treeMap, maps.dictMap);

        return maps;
    };

    // Build dimensions with dict/tree separation
    const dimensionsWithStructure = trees.map((sampledTree, index) =>
        createDimension(sampledTree, () => allValues(index), () => filteredValues(index))
    );

    const recomputeMetrics = () => {
        populationChanged = true;
        staleDimensions.fill(1);

        for (let i = 0; i < dimensionsWithStructure.length; i++) {
            dimensionsWithStructure[i].tree.filtered.notify();
            dimensionsWithStructure[i].dict.filtered.notify();
        }
    };

    // Recompute metrics on samples filter change
    population.subscribe(recomputeMetrics);

    return {
        recomputeMetrics,
        dimensions: dimensionsWithStructure
    };
}
