import type { Dictionary } from './dictionary.js';
import type { HeapSnapshotTable } from './formats/heap-snapshot.js';
import type { HeapSnapshot } from './heap-snapshot.js';
import type { SampledTreeDimension, SampledTreeSet } from './computations/sampled-tree-set.js';
import type { CpuProCallFrame, CpuProCategory, CpuProModule, CpuProPackage, CpuProScript } from './types.js';
import { ProfileScriptsMap } from './preprocessing/scripts.js';
import { SetAttributeFilter, type FilterOption } from './computations/attribute-filter.js';
import { Population, PopulationFiltered } from './computations/population.js';
import { defineEventClassIds } from './computations/population-filter.js';
import { createSampleBreakdown } from './computations/metrics.js';
import { DETACHED_TREE_GROUP, DUPLICATE_STRING_GROUP } from './heap-snapshot-groups.js';

// The holder of an object is the function its memory is attributed to: the function of the object's location
// (a closure's function, the constructor of an object), else the holder of its immediate dominator, the object
// that alone keeps it. Memory held from the roots by no located object is held by the root, objects out of reach
// of the root are of an unknown holder. Holders are numbered: the root, the unknown one, then the functions
// of the snapshot's locations
export const ROOT_HOLDER = 0;
export const UNKNOWN_HOLDER = 1;
const FUNCTION_HOLDERS = 2;

// A holder: a function by its name and its location in a module, or the root or the unknown holder of no location
export type HeapSnapshotHolder = {
    index: number;
    name: string;
    module: CpuProModule;
    line: number;
    column: number;
};

export type HeapSnapshotHolderTree = SampledTreeSet['source'];

// The functions of the locations of a snapshot (V8 gives a location to closures and objects of script constructors):
// per location the holder of its object, per holder its first location, and the holder tree, a flat tree of the call
// frames of the scripts of holders in the session's dictionary, by which holders are broken down by modules
// and packages, and per holder its script, since scripts shared by URL share a call frame. PERF: Functions are holders of the snapshot rather than call frames of the dictionary: hundreds
// of thousands of functions take hundreds of ms and a hundred MiB of the heap as call frames, while their scripts
// take a few ms. A function has many locations (its closures and the objects it constructs), found by their numbers.
// A snapshot of a thread with profiles takes the scripts of the thread by their ids, the ids of the thread's isolate
export function resolveHolderLocations(snapshot: HeapSnapshot, dictionary: Dictionary, threadScripts: ProfileScriptsMap | null) {
    const locations = snapshot.sections.locations as HeapSnapshotTable | undefined;
    const locationCount = locations?.length ?? 0;
    const callFrames = [
        dictionary.callFrames.wellKnownIndex.root,
        dictionary.callFrames.wellKnownIndex.unknown
    ];

    if (locations === undefined) {
        return {
            locationHolders: new Uint32Array(0),
            holderLocations: new Uint32Array(0),
            holderScripts: [],
            tree: createHolderTree(dictionary, callFrames, Int32Array.of(ROOT_HOLDER, UNKNOWN_HOLDER))
        };
    }

    const nodeFieldCount = snapshot.snapshot.meta.node_fields.length;
    const scriptIds = locations.columns.script_id;
    const scriptsMap = threadScripts ?? new ProfileScriptsMap(dictionary, null);
    const scriptUrls = locationScriptUrls(snapshot, locations);
    const distinct = distinctLocations(locations, snapshot.nodes.columns.name, nodeFieldCount);
    const functionCount = distinct.firstLocations.length;
    const locationHolders = new Uint32Array(locationCount);
    const holderScripts: (CpuProScript | null)[] = [];
    const holderNodes = new Int32Array(FUNCTION_HOLDERS + functionCount);
    const callFrameNodes = new Map<number, number>();

    holderNodes[ROOT_HOLDER] = ROOT_HOLDER;
    holderNodes[UNKNOWN_HOLDER] = UNKNOWN_HOLDER;

    // a function's holder is a node of its script's call frame, scripts shared by URL share a node
    for (let i = 0; i < functionCount; i++) {
        const scriptId = scriptIds[distinct.firstLocations[i]];
        const script = scriptsMap.resolveScript(scriptId, scriptUrls.get(scriptId) ?? '', null);
        const callFrame = script !== null
            ? dictionary.resolveScriptCallFrameIndex(script)
            : dictionary.callFrames.wellKnownIndex.unknown;
        let node = callFrameNodes.get(callFrame);

        if (node === undefined) {
            node = callFrames.push(callFrame) - 1;
            callFrameNodes.set(callFrame, node);
        }

        holderNodes[FUNCTION_HOLDERS + i] = node;
        holderScripts.push(script);
    }

    for (let i = 0; i < locationCount; i++) {
        locationHolders[i] = FUNCTION_HOLDERS + distinct.keys[i];
    }

    return {
        locationHolders,
        holderLocations: Uint32Array.from(distinct.firstLocations),
        holderScripts,
        tree: createHolderTree(dictionary, callFrames, holderNodes)
    };
}

// The position of a location in its script, as call frames take theirs. V8 gives positions in the document
// of a script: an inline script's lines start at its line offset, its first line's columns at its column offset;
// the offsets of other scripts (eval, wasm) and of scripts of formats without offsets are 0
function locationScriptPosition(locations: HeapSnapshotTable, location: number, script: CpuProScript | null) {
    const lineOffset = script?.lineOffset ?? 0;
    const columnOffset = script?.columnOffset ?? 0;
    const line = locations.columns.line[location] - lineOffset;
    const column = line === 0
        ? locations.columns.column[location] - columnOffset
        : locations.columns.column[location];

    return { line, column };
}

// A holder by its index: a function takes its name, line and column in its script from its first location, its
// module from the call frame of its script
export function createHolder(snapshot: HeapSnapshot, index: number): HeapSnapshotHolder {
    const { dictionary, nodes, sourceIdToNode } = snapshot.holderTree;
    const callFrame = dictionary[nodes[sourceIdToNode[index]]] as { name: string; module: CpuProModule };

    if (index < FUNCTION_HOLDERS) {
        return {
            index,
            name: callFrame.name,
            module: callFrame.module,
            line: -1,
            column: -1
        };
    }

    const locations = snapshot.sections.locations as HeapSnapshotTable;
    const location = snapshot.holderLocations[index - FUNCTION_HOLDERS];
    const object = locations.columns.object_index[location] / snapshot.snapshot.meta.node_fields.length;
    const { line, column } = locationScriptPosition(locations, location, snapshot.holderScripts[index - FUNCTION_HOLDERS]);

    return {
        index,
        name: snapshot.strings.get(snapshot.nodes.columns.name[object]),
        module: callFrame.module,
        line,
        column
    };
}

// An entry of the session's dictionary whose holders a snapshot gives
export type HeapSnapshotSubject =
    | { kind: 'module'; entry: CpuProModule }
    | { kind: 'package'; entry: CpuProPackage }
    | { kind: 'category'; entry: CpuProCategory }
    | { kind: 'callFrame'; entry: CpuProCallFrame };

// The entries of the holders of a module, a package or a category, or of a call frame, the function at its script,
// line and column; the holders of objects of a size, the largest first. The entries follow the class filter
export function subjectHolderEntries(snapshot: HeapSnapshot, subject: HeapSnapshotSubject) {
    const { dictionary, nodes, sourceIdToNode } = snapshot.holderTree;
    const locations = snapshot.sections.locations as HeapSnapshotTable | undefined;
    const entries = snapshot.breakdown.holders;
    const result: HeapSnapshotHolderEntry[] = [];

    for (let i = FUNCTION_HOLDERS; i < entries.length; i++) {
        if (entries[i].samples === 0) {
            continue;
        }

        const { module } = dictionary[nodes[sourceIdToNode[i]]] as CpuProCallFrame;
        let held = false;

        switch (subject.kind) {
            case 'module':
                held = module === subject.entry;
                break;

            case 'package':
                held = module.package === subject.entry;
                break;

            case 'category':
                held = module.category === subject.entry;
                break;

            case 'callFrame': {
                const script = snapshot.holderScripts[i - FUNCTION_HOLDERS];

                if (script !== null && script === subject.entry.script) {
                    const location = snapshot.holderLocations[i - FUNCTION_HOLDERS];
                    const { line, column } = locationScriptPosition(locations!, location, script);

                    held = line === subject.entry.line && column === subject.entry.column;
                }
                break;
            }
        }

        if (held) {
            result.push(entries[i]);
        }
    }

    return result.sort((left, right) => right.selfValue - left.selfValue);
}

// The holder of every node before the dominators give theirs: the root, the holders of located objects, and
// UNKNOWN_HOLDER that the dominator tree replaces with the holder of a dominator; nodes out of reach keep it
export function createNodeHolders(snapshot: HeapSnapshot) {
    const holders = new Uint32Array(snapshot.nodes.length).fill(UNKNOWN_HOLDER);
    const locations = snapshot.sections.locations as HeapSnapshotTable | undefined;
    const { locationHolders } = snapshot;

    if (locations !== undefined) {
        const nodeFieldCount = snapshot.snapshot.meta.node_fields.length;
        const objectOffsets = locations.columns.object_index;

        for (let i = 0; i < locationHolders.length; i++) {
            holders[objectOffsets[i] / nodeFieldCount] = locationHolders[i];
        }
    }

    if (holders.length > 0) {
        holders[0] = ROOT_HOLDER;
    }

    return holders;
}

// The objects of a snapshot as a population of holders: an object is an event of its holder, of the value of its self
// size and of the event class of its node class; and the breakdown of the population by the holders, their modules,
// packages, categories and owners. The class filter selects the objects of classes, the filtered metrics of
// dimensions and the entries of holders follow it. The entries of holders are made when read after a change, they
// may be hundreds of thousands
export function createHolderBreakdown(snapshot: HeapSnapshot, trees: SampledTreeSet) {
    const selfSizes = snapshot.nodes.columns.self_size;
    const values = selfSizes instanceof Uint32Array
        ? selfSizes
        : Uint32Array.from(selfSizes);
    const population = new Population(
        snapshot.nodeHolders,
        values,
        trees.source.sourceIdToNode.length,
        undefined,
        nodeEventClasses(snapshot)
    );
    const populationFiltered = new PopulationFiltered(population);
    const { recomputeMetrics, dimensions } = createSampleBreakdown(populationFiltered, trees.sampledTrees);
    const classFilter = createClassFilter(snapshot, populationFiltered);
    const groupFilter = createGroupFilter(snapshot, populationFiltered);
    const breakdown = {
        population,
        populationFiltered,
        classFilter,
        groupFilter,
        recomputeMetrics
    } as HeapSnapshotHolderBreakdown;

    let holders: WeakRef<HeapSnapshotHolderEntry[]> | null = null;

    for (let i = 0; i < dimensions.length; i++) {
        breakdown[trees.dimensions[i]] = dimensions[i];
    }

    populationFiltered.subscribe(() => {
        holders = null;
    });

    Object.defineProperty(breakdown, 'holders', {
        enumerable: true,
        get() {
            let entries = holders?.deref();

            if (entries === undefined) {
                entries = holderEntries(populationFiltered);
                holders = new WeakRef(entries);
            }

            return entries;
        }
    });

    return breakdown;
}

// A filter of objects by their groups: objects of detached DOM trees, duplicate strings and the other objects.
// An object may be in several groups, then it's accepted by any of them. Objects are events of event classes
// by their groups too, so the population accepts their records by class
function createGroupFilter(snapshot: HeapSnapshot, population: PopulationFiltered) {
    const groupOptions: [key: string, label: string, group: number][] = [
        ['other', 'Other objects', 0],
        ['detached', 'Detached DOM trees', DETACHED_TREE_GROUP],
        ['duplicate-strings', 'Duplicate strings', DUPLICATE_STRING_GROUP]
    ];
    const filter = new SetAttributeFilter('group', 'Group', groupOptions.map(([key, label]) => ({
        key,
        label
    })));
    const groupCount = DETACHED_TREE_GROUP | DUPLICATE_STRING_GROUP;

    filter.subscribe(() => {
        let accepts: Uint8Array | null = null;

        if (filter.active) {
            accepts = new Uint8Array(groupCount + 1);

            for (let value = 0; value <= groupCount; value++) {
                for (const [key, , group] of groupOptions) {
                    const member = group === 0
                        ? value === 0
                        : (value & group) !== 0;

                    if (member && filter.isEnabled(key)) {
                        accepts[value] = 1;
                    }
                }
            }
        }

        population.filter.set({
            key: 'group',
            domain: 'event',
            size: snapshot.nodes.length,
            values: snapshot.nodeGroups,
            accepts
        });
    });

    return filter;
}

// A filter of objects by their classes: an option per class of objects, keyed by the index of the class. Objects
// are events of their classes' event classes, so the population accepts their records by class
function createClassFilter(snapshot: HeapSnapshot, population: PopulationFiltered) {
    const { classes, nodeClasses } = snapshot;
    const options: FilterOption[] = [];

    for (let i = 0; i < classes.length; i++) {
        if (classes[i].count > 0) {
            options.push({
                key: String(i),
                label: classes[i].name
            });
        }
    }

    const filter = new SetAttributeFilter('class', 'Class', options);

    filter.subscribe(() => {
        let accepts: Uint8Array | null = null;

        if (filter.active) {
            accepts = new Uint8Array(classes.length);

            for (let i = 0; i < accepts.length; i++) {
                accepts[i] = filter.isEnabled(String(i)) ? 1 : 0;
            }
        }

        population.filter.set({
            key: 'class',
            domain: 'event',
            size: nodeClasses.length,
            values: nodeClasses,
            accepts
        });
    });

    return filter;
}

export type HeapSnapshotHolderBreakdown = {
    population: Population;
    populationFiltered: PopulationFiltered;
    classFilter: SetAttributeFilter;
    groupFilter: SetAttributeFilter;
    recomputeMetrics: () => void;
    readonly holders: HeapSnapshotHolderEntry[];
} & Partial<Record<SampledTreeDimension, ReturnType<typeof createSampleBreakdown>['dimensions'][number]>>;

// A holder by its index (the holders of a snapshot), with the number of its objects of a self size and the sum
// of their self sizes. PERF: An entry doesn't make its holder, views make the holders they show
export type HeapSnapshotHolderEntry = {
    index: number;
    samples: number;
    selfValue: number;
};

function holderEntries(population: PopulationFiltered) {
    const { samplesCount, samplesTotal } = population;
    const entries: HeapSnapshotHolderEntry[] = new Array(samplesCount.length);

    for (let i = 0; i < entries.length; i++) {
        entries[i] = {
            index: i,
            samples: samplesCount[i],
            selfValue: samplesTotal[i]
        };
    }

    return entries;
}

// Event classes of nodes by their classes and groups, so filters of classes and of groups accept the records
// of event classes rather than every object: an event class per class and groups of a node, numbered in the order
// of their first nodes; the records key events by their event classes
function nodeEventClasses(snapshot: HeapSnapshot) {
    const { nodeClasses, nodeGroups, classes } = snapshot;
    const groupCount = (DETACHED_TREE_GROUP | DUPLICATE_STRING_GROUP) + 1;
    const combinedClasses = new Int32Array(classes.length * groupCount).fill(-1);
    const events: number[] = [];
    let keys: Uint16Array | Uint32Array = new Uint16Array(nodeClasses.length);

    for (let i = 0; i < nodeClasses.length; i++) {
        const combined = nodeClasses[i] * groupCount + nodeGroups[i];
        let eventClass = combinedClasses[combined];

        if (eventClass === -1) {
            eventClass = events.push(i) - 1;
            combinedClasses[combined] = eventClass;

            // PERF: Event classes rarely outgrow 16 bits, then their node-sized vector takes half the memory
            if (eventClass === 0x10000) {
                keys = Uint32Array.from(keys);
            }
        }

        keys[i] = eventClass;
    }

    const keyClasses = new Uint32Array(events.length);

    for (let i = 0; i < keyClasses.length; i++) {
        keyClasses[i] = i;
    }

    return defineEventClassIds({
        keys,
        keyClasses,
        events: Uint32Array.from(events),
        values: new Set([nodeClasses, nodeGroups])
    });
}

// A flat tree of the call frames of holders under the root's, by the node of every holder
function createHolderTree(dictionary: Dictionary, callFrames: number[], holderNodes: Int32Array): HeapSnapshotHolderTree {
    return {
        dictionary: dictionary.callFrames,
        parent: new Uint32Array(callFrames.length),
        nodes: Uint32Array.from(callFrames),
        sourceIdToNode: holderNodes
    } as HeapSnapshotHolderTree;
}

// URLs of the scripts of locations: a snapshot gives the script object of a location since 2026, the script's URL
// is the string of its "name" property. Earlier snapshots give script ids only
function locationScriptUrls(snapshot: HeapSnapshot, locations: HeapSnapshotTable) {
    const urls = new Map<number, string>();
    const scriptOffsets = locations.columns.script_object_index;

    if (scriptOffsets === undefined) {
        return urls;
    }

    const nodeFieldCount = snapshot.snapshot.meta.node_fields.length;
    const scriptIds = locations.columns.script_id;
    const { firstEdges } = snapshot;
    const { name_or_index: edgeNames, to_node: toNodes, type: edgeTypes } = snapshot.edges.columns;
    const nodeNames = snapshot.nodes.columns.name;
    const edgeTypeNames = snapshot.snapshot.meta.edge_types[snapshot.snapshot.meta.edge_fields.indexOf('type')] as string[];
    const propertyType = edgeTypeNames.indexOf('property');
    const internalType = edgeTypeNames.indexOf('internal');

    for (let i = 0; i < locations.length; i++) {
        const scriptId = scriptIds[i];

        if (urls.has(scriptId)) {
            continue;
        }

        const script = scriptOffsets[i] / nodeFieldCount;
        const end = firstEdges[script + 1];
        let url = '';

        for (let edge = firstEdges[script]; edge < end; edge++) {
            const type = edgeTypes[edge];
            const named = type === propertyType || type === internalType;

            if (named && snapshot.strings.get(edgeNames[edge]) === 'name') {
                url = snapshot.strings.get(nodeNames[toNodes[edge]]);
                break;
            }
        }

        urls.set(scriptId, url);
    }

    return urls;
}

// Locations of equal script, line, column and object name, numbered in the order of their first locations: per
// location its number, per number its first location
function distinctLocations(locations: HeapSnapshotTable, names: ArrayLike<number>, nodeFieldCount: number) {
    const { object_index: objectOffsets, script_id: scriptIds, line, column } = locations.columns;
    const keys = new Uint32Array(locations.length);
    const firstLocations: number[] = [];
    let capacity = 1;

    while (capacity < 2 * locations.length) {
        capacity *= 2;
    }

    // an open addressing table of the numbers, -1 is an empty slot
    const slots = new Int32Array(capacity).fill(-1);
    const mask = capacity - 1;

    for (let i = 0; i < locations.length; i++) {
        const name = names[objectOffsets[i] / nodeFieldCount];
        const hash =
            Math.imul(scriptIds[i], 0x9E3779B1) ^
            Math.imul(line[i], 0x85EBCA77) ^
            Math.imul(column[i], 0xC2B2AE3D) ^
            Math.imul(name, 0x27D4EB2F);
        let slot = (hash ^ (hash >>> 15)) & mask;

        while (true) {
            const key = slots[slot];

            if (key === -1) {
                slots[slot] = firstLocations.length;
                keys[i] = firstLocations.length;
                firstLocations.push(i);
                break;
            }

            const first = firstLocations[key];
            const equal =
                scriptIds[first] === scriptIds[i] &&
                line[first] === line[i] &&
                column[first] === column[i] &&
                names[objectOffsets[first] / nodeFieldCount] === name;

            if (equal) {
                keys[i] = key;
                break;
            }

            slot = (slot + 1) & mask;
        }
    }

    return {
        keys,
        firstLocations
    };
}
