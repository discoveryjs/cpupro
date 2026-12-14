import { CallTree } from '../prepare/computations/call-tree.js';
import { TreeMetrics, createGroupDictionaryMetrics } from '../prepare/computations/metrics.js';
import { timeIntervalEvents } from '../prepare/computations/line-mapping.js';
import { getProfileOrScopeProfile, resolveScopeProfileLineBreakdown } from './profile.js';
import { methods as samplesMethods } from './samples.js';

export function makeDictMask(tree, test) {
    const { dictionary } = tree;
    const accept = typeof test === 'function' ? test : (entry) => entry === test;
    const mask = new Uint8Array(dictionary.length);

    for (let i = 0; i < mask.length; i++) {
        if (accept(dictionary[i])) {
            mask[i] = 1;
        }
    }

    return mask;
}

export function makeSamplesMask(treeMetrics, test, extraSize = 0) {
    const { tree, sampleToNode } = treeMetrics;
    const { dictionary, nodes } = tree;
    const accept = typeof test === 'function' ? test : (entry) => entry === test;
    const mask = new Uint8Array(sampleToNode.length + extraSize);

    for (let i = 0; i < sampleToNode.length; i++) {
        const nodeIndex = sampleToNode[i];

        if (accept(dictionary[nodes[nodeIndex]], i)) {
            mask[i] = 1;
        }
    }

    return mask;
}

// The line of time whose CPU samples are the positions of a breakdown's events: the line itself when it's of time, or
// the line of time its line maps to when its samples are those of another source by CPU sample (allocations of
// call stacks); null otherwise, e.g. for allocations by their own locations
function timeLineOfBreakdown(breakdown) {
    const { line, source } = breakdown;

    if (line.kind === 'time') {
        return line;
    }

    if (source.origin === undefined) {
        return null;
    }

    return line.mappings.timeline?.line ?? null;
}

// The node of a tree dimension, the count and the total of the events of the breakdown's filtered population at
// every CPU sample: the events of a line of time are its samples, the allocations of a sample are summed by the
// population as the samples of its source
function timePositions(breakdown, dimension) {
    const population = breakdown.populationFiltered;
    const { sampleToNode } = breakdown[dimension];

    if (breakdown.line.kind !== 'time') {
        return {
            nodes: sampleToNode,
            counts: population.samplesCount,
            totals: population.samplesTotal
        };
    }

    const { samples, values, sinkId } = population;
    const nodes = new Uint32Array(samples.length);
    const counts = new Uint8Array(samples.length);

    for (let i = 0; i < samples.length; i++) {
        if (values[i] !== 0 && samples[i] !== sinkId) {
            nodes[i] = sampleToNode[samples[i]];
            counts[i] = 1;
        }
    }

    return {
        nodes,
        counts,
        totals: values
    };
}

// Metrics of the events within events of time, made when first read from the population at the first read: those of
// the interval of an event, and those of the innermost runs of all events at once. A row keeps typed metrics only,
// its entries are made on every read
function createEventMetrics(breakdown, dimension, runs, intervals) {
    const { tree } = breakdown[dimension];
    const groupMetrics = createGroupDictionaryMetrics(tree);
    const runsOfEvents = runs.dict.map(() => []);
    const inclusive = [];
    let positions = null;
    let innermost = null;
    const readPositions = () => positions ??= timePositions(breakdown, dimension);

    for (let i = 0; i < runs.groups.length; i++) {
        runsOfEvents[runs.groups[i]].push(i);
    }

    return {
        dictionary: tree.dictionary,
        inclusive: index =>
            inclusive[index] ??= groupMetrics(readPositions(), intervals.starts, intervals.ends, [[index]]),
        innermost: () =>
            innermost ??= groupMetrics(readPositions(), runs.starts, runs.ends, runsOfEvents)
    };
}

// Entries of a group of metrics in the shape of the entries of a dictionary
function groupEntries(metrics, group, dictionary) {
    const { offsets, entries, samplesCount, selfValues, totalValues } = metrics;
    const end = offsets[group + 1];
    const result = [];

    for (let i = offsets[group]; i < end; i++) {
        const entryIndex = entries[i];

        result.push({
            entryIndex,
            entry: dictionary[entryIndex],
            samples: samplesCount[i],
            selfValue: selfValues[i],
            nestedValue: totalValues[i] - selfValues[i],
            totalValue: totalValues[i]
        });
    }

    return result;
}

// A row of an event with own getters, as Jora reads own properties
function eventMetricsRow(event, index, eventMetrics) {
    const { dictionary } = eventMetrics;

    return Object.defineProperties({ event }, {
        entries: {
            enumerable: true,
            get: () => groupEntries(eventMetrics.inclusive(index), 0, dictionary)
        },
        ownEntries: {
            enumerable: true,
            get: () => groupEntries(eventMetrics.innermost(), index, dictionary)
        }
    });
}

export const methods = {
    tree(value, getParentIndex, buildValue = node => node) {
        const leafs = value.map(value => ({ parent: null, value, children: [] }));
        const root = { value: null, children: [] };

        for (const leaf of leafs) {
            const parentIndex = getParentIndex(leaf.value);
            const parent = Number.isInteger(parentIndex) && parentIndex >= 0 && parentIndex < leafs.length
                ? leafs[parentIndex]
                : root;

            parent.children.push(leaf);
            leaf.parent = parent !== root ? parent : null;
            leaf.value = buildValue(leaf.value);
        }

        return root.children;
    },

    select(tree, type, ...args) {
        let treeTimings = null;

        if (tree instanceof TreeMetrics) {
            treeTimings = tree;
            tree = tree.tree;
        }

        if (tree instanceof CallTree) {
            let iterator;

            switch (type) {
                case 'nodes':
                    iterator = typeof args[0] === 'function'
                        ? tree.selectBy(...args)
                        : tree.selectNodes(...args);
                    break;
                case 'children':
                    iterator = tree.children(...args);
                    break;
                case 'subtree':
                    iterator = tree.subtree(...args);
                    break;
                case 'parent':
                    iterator = tree.ancestors(args[0], 1);
                    break;
                case 'ancestors':
                    iterator = tree.ancestors(...args);
                    break;
            }

            if (iterator !== undefined) {
                if (treeTimings) {
                    const result = [];

                    for (const node of tree.map(iterator)) {
                        const selfValue = treeTimings.selfValues[node.nodeIndex];
                        const nestedValue = treeTimings.nestedValues[node.nodeIndex];

                        result.push({
                            node,
                            selfValue,
                            nestedValue,
                            totalValue: selfValue + nestedValue
                        });
                    }

                    return result;
                }

                return [...tree.map(iterator)];
            }
        }
    },
    // TODO: optimize
    subtreeSamples(treeMetrics, subject, includeSelf = false) {
        const { tree, sampleToNode } = treeMetrics;
        const sampleIds = new Set(sampleToNode);
        const selected = new Set();
        const selectedEntries = new Set();
        const selectedSamples = new Set();
        const mask = new Uint8Array(sampleToNode.length);
        const selfId = typeof subject === 'number' ? subject : tree.dictionary.indexOf(subject);

        for (const nodeIndex of tree.selectNodes(subject)) {
            if (includeSelf && sampleIds.has(nodeIndex)) {
                selected.add(nodeIndex);
            }

            for (const subtreeNodeIndex of tree.subtree(nodeIndex)) {
                if (sampleIds.has(subtreeNodeIndex) && (includeSelf || tree.nodes[subtreeNodeIndex] !== selfId)) {
                    selected.add(subtreeNodeIndex);
                    selectedEntries.add(tree.dictionary[tree.nodes[subtreeNodeIndex]]);
                }
            }
        }

        for (let i = 0; i < mask.length; i++) {
            if (selected.has(sampleToNode[i])) {
                mask[i] = 1;
                selectedSamples.add(i);
            }
        }

        return {
            entries: [...selectedEntries],
            selectedSamples,
            mask,
            sampleSelector: (_, sampleIndex) => selectedSamples.has(sampleIndex)
        };
    },

    getMetrics(treeTimings, subject) {
        if (typeof subject !== 'number') {
            subject = treeTimings.tree.dictionary.indexOf(subject);
        }

        return treeTimings.getMetrics(subject);
    },

    getValueMetrics(treeTimings, value) {
        return treeTimings.getValueMetrics(value);
    },

    nestedValues(treeMetrics, subject, structureTree) {
        const tree = structureTree || treeMetrics.tree;
        const selfId = typeof subject === 'number' ? subject : tree.dictionary.indexOf(subject);
        const dictMetrics = new Float64Array(tree.dictionary.length);
        const nodes = tree.nodes;
        const sampleToNode = treeMetrics.sampleToNode;
        const nodesMask = new Uint32Array(tree.nodes.length);
        const visited = new Set();
        const result = [];

        for (const nodeIndex of tree.selectNodes(selfId)) {
            for (const subtreeNodeIndex of tree.subtree(nodeIndex)) {
                if (nodes[subtreeNodeIndex] !== selfId) {
                    nodesMask[subtreeNodeIndex] = 1;
                }
            }
        }

        for (let i = 0; i < sampleToNode.length; i++) {
            if (nodesMask[sampleToNode[i]]) {
                const nodeIndex = sampleToNode[i];

                if (!visited.has(nodeIndex)) {
                    dictMetrics[tree.nodes[nodeIndex]] += treeMetrics.selfValues[nodeIndex];
                    visited.add(nodeIndex);
                }
            }
        }

        for (let i = 0; i < dictMetrics.length; i++) {
            if (dictMetrics[i] > 0) {
                result.push({
                    entry: tree.dictionary[i],
                    selfValue: dictMetrics[i]
                });
            }
        }

        return result;
    },

    // Samples of a tree whose entries are an entry or pass a test (of an entry and a sample index), as a mask
    samplesMask(treeMetrics, test) {
        return makeSamplesMask(treeMetrics, test);
    },

    selectBy(tree, test) {
        const { nodes } = tree;
        const mask = makeDictMask(tree, test);
        const result = [];

        for (let i = 0; i < nodes.length; i++) {
            if (mask[nodes[i]]) {
                result.push(tree.getEntry(i));
            }
        }

        return result;
    },

    // The first and last positions of an entry on the timeline of a profile, in the breakdown of the scope
    bounds(entry, type, profile) {
        const line = getProfileOrScopeProfile(profile, this.context)?.timeline;
        const breakdown = resolveScopeProfileLineBreakdown(null, line, this.context);
        let dimension = null;

        switch (type) {
            case 'call-frame': dimension = breakdown?.callFrames; break;
            case 'module':     dimension = breakdown?.modules; break;
            case 'package':    dimension = breakdown?.packages; break;
            case 'category':   dimension = breakdown?.categories; break;
        }

        return dimension?.bounds.entriesMap.get(entry);
    },

    // Metrics of the dictionary of a tree dimension (callFrames, modules, …) of a breakdown within events of time with
    // a duration (user timings, tasks, …): a row per event, in the order of eventRuns. The entries of a row are of
    // the CPU samples within its event, or of their allocations; its own entries are of those whose innermost event
    // it is, so the own entries of all rows partition the samples within events. Entries take the shape of
    // the entries of a dictionary and the values of the breakdown's filtered population when first read. Null for
    // a breakdown whose events are neither CPU samples nor allocations of them
    eventDictionaryMetrics(events, breakdown, dimension) {
        const time = timeLineOfBreakdown(breakdown);

        if (time === null) {
            return null;
        }

        const runs = samplesMethods.eventRuns(events, time);

        if (runs === null) {
            return null;
        }

        const intervals = timeIntervalEvents(runs.dict, time);
        const eventMetrics = createEventMetrics(breakdown, dimension, runs, intervals);
        const row = (event, index) => eventMetricsRow(event, index, eventMetrics);

        return runs.dict.map(row);
    }
};
