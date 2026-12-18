import type { HeapSnapshotColumn } from './formats/heap-snapshot.js';
import type { HeapSnapshot, HeapSnapshotClass } from './heap-snapshot.js';
import type { HeapSnapshotHolder } from './heap-snapshot-holders.js';
import type { ProfileMemline } from './lines/types.js';
import type { CpuProCallFrame, CpuProCategory, CpuProLocation, CpuProModule, CpuProPackage } from './types.js';
import { NO_NODE } from './heap-snapshot-graph.js';
import { countingSort, createUint32Progression } from './misc/utils.js';

// The links of a heap snapshot's objects to their allocations: the allocations a capture of the snapshot's thread
// recorded and found alive in the snapshot, paired with the IDs of their objects, the IDs of nodes. An allocation
// links one object; an object may link several allocations, e.g. a string normalized into another. Objects of no
// link were allocated before the capture or out of its sight, e.g. the backing stores of array buffers
export type HeapSnapshotAllocationLinks = {
    memline: ProfileMemline;
    nodes: Uint32Array; // per link: its node, ascending
    allocations: Uint32Array; // per link: the index of its allocation in the memline
};

// The links with their groups by the locations of their allocations and by the classes of their objects, so a view
// of a location or a class reads its links alone. A location key is the index of the location in the locations
// of links, 0 for an unknown one
export type HeapSnapshotAllocations = HeapSnapshotAllocationLinks & {
    locations: (CpuProLocation | null)[];
    linksByLocation: HeapSnapshotLinkGroups;
    linksByClass: HeapSnapshotLinkGroups;
};

// Links grouped by keys: the links of a key are links[starts[key]] to links[starts[key + 1] - 1], in their order
export type HeapSnapshotLinkGroups = {
    starts: Uint32Array;
    links: Uint32Array;
};

// The objects of a class by the sites of their allocations, the most of their self size first; an object of several
// allocations is counted at the site of its first. The objects of no link make the rest of the class
export type HeapSnapshotAllocationSites = {
    sites: HeapSnapshotAllocationSite[];
    linked: { count: number; selfSize: number };
    rest: { count: number; selfSize: number };
};
export type HeapSnapshotAllocationSite = {
    location: CpuProLocation | null;
    count: number; // objects
    selfSize: number;
    allocations: number;
    size: number; // the sizes of the allocations
};

// An entry of the session's dictionary whose allocations are linked to objects of a snapshot
export type HeapSnapshotAllocationSubject =
    | { kind: 'location'; entry: CpuProLocation }
    | { kind: 'callFrame'; entry: CpuProCallFrame }
    | { kind: 'module'; entry: CpuProModule }
    | { kind: 'package'; entry: CpuProPackage }
    | { kind: 'category'; entry: CpuProCategory };

// The objects alive in a snapshot that a subject allocated: their count, self size and retained size, the memory
// freed with them, which counts once an object of the subject another one keeps alone; and them by their holders
// and classes, the most of their self size first
export type HeapSnapshotAllocatedObjects = {
    count: number;
    selfSize: number;
    retainedSize: number;
    holders: { holder: HeapSnapshotHolder; count: number; selfSize: number }[];
    classes: { class: HeapSnapshotClass; count: number; selfSize: number }[];
};

const NO_ALLOCATION = 0xffffffff;

// PERF: A pair names the node of its object ID through a table of nodes by IDs, and the links are ordered by nodes
// by a counting sort: ~0.3 s over 12M pairs and 20M nodes, against ~1.4 s of pairs sorted by IDs and merged with
// the nodes, whose IDs ascend in runs that overlap
export function linkHeapSnapshotAllocations(
    nodeIds: HeapSnapshotColumn,
    memline: ProfileMemline
): HeapSnapshotAllocationLinks | null {
    const pairs = memline.allocationHeapObjectIds;

    if (pairs === null) {
        return null;
    }

    const pairAllocations = resolvePairAllocations(memline, pairs.allocationIds);
    const latest = latestPairs(pairAllocations, memline.values.length);
    const pairNodes = resolvePairNodes(nodeIds, pairs.heapObjectIds, latest);
    const linked = linkedPairs(latest, pairNodes);
    const byNode = countingSort(linked, pairNodes, nodeIds.length);

    return {
        memline,
        nodes: valuesAt(pairNodes, byNode),
        allocations: valuesAt(pairAllocations, byNode)
    };
}

// Per pair: the node of its object, NO_NODE for a pair not taken or of an object out of the snapshot
function resolvePairNodes(nodeIds: HeapSnapshotColumn, objectIds: Uint32Array, pairs: Uint32Array) {
    const nodeOf = nodesById(nodeIds);
    const result = new Uint32Array(objectIds.length).fill(NO_NODE);

    for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];

        result[pair] = nodeOf(objectIds[pair]);
    }

    return result;
}

// The pairs of objects in the snapshot, in their order
function linkedPairs(pairs: Uint32Array, pairNodes: Uint32Array) {
    const result = new Uint32Array(pairs.length);
    let count = 0;

    for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];

        if (pairNodes[pair] !== NO_NODE) {
            result[count] = pair;
            count++;
        }
    }

    return result.subarray(0, count);
}

// The values at the indices, in their order
function valuesAt(values: Uint32Array, indices: Uint32Array) {
    const result = new Uint32Array(indices.length);

    for (let i = 0; i < indices.length; i++) {
        result[i] = values[indices[i]];
    }

    return result;
}

// The node of an object ID, NO_NODE for an ID of no node. V8 numbers the objects of its heap with odd IDs, which
// the pairs name, and native and synthetic nodes with even ones (HeapObjectsMap): odd IDs are found in a table
// by their offset from the least of them, even ones in a map, so an ID of either kind is found
function nodesById(nodeIds: HeapSnapshotColumn) {
    let minOddId = Infinity;
    let maxOddId = -1;

    for (let node = 0; node < nodeIds.length; node++) {
        const id = nodeIds[node];

        if (id % 2 === 1) {
            minOddId = Math.min(minOddId, id);
            maxOddId = Math.max(maxOddId, id);
        }
    }

    const tableSize = maxOddId < 0
        ? 0
        : (maxOddId - minOddId) / 2 + 1;
    const oddNodes = new Uint32Array(tableSize).fill(NO_NODE);
    const evenNodes = new Map<number, number>();

    for (let node = 0; node < nodeIds.length; node++) {
        const id = nodeIds[node];

        if (id % 2 === 1) {
            oddNodes[(id - minOddId) / 2] = node;
        } else {
            evenNodes.set(id, node);
        }
    }

    return (id: number) => {
        if (id % 2 === 0) {
            return evenNodes.get(id) ?? NO_NODE;
        }

        const slot = (id - minOddId) / 2;

        return slot >= 0 && slot < tableSize
            ? oddNodes[slot]
            : NO_NODE;
    };
}

// Per pair: the index of its allocation in the memline, NO_ALLOCATION for an allocation the memline lacks
function resolvePairAllocations(memline: ProfileMemline, allocationIds: Uint32Array) {
    const { firstAllocationId } = memline;
    const count = memline.values.length;
    const result = new Uint32Array(allocationIds.length).fill(NO_ALLOCATION);

    if (firstAllocationId !== null) {
        for (let i = 0; i < allocationIds.length; i++) {
            const index = allocationIds[i] - firstAllocationId;

            if (index >= 0 && index < count) {
                result[i] = index;
            }
        }
    } else if (memline.allocationIds !== null) {
        const ids = memline.allocationIds;

        for (let i = 0; i < allocationIds.length; i++) {
            const id = allocationIds[i];
            const index = lowerBound(ids, id);

            if (index < count && ids[index] === id) {
                result[i] = index;
            }
        }
    }

    return result;
}

// The pairs of allocations the memline has, an allocation by its latest pair, since an allocation comes again only
// when the IDs of objects were reset: the pairs are scanned from the last one, an allocation taken once, and keep
// their order
function latestPairs(pairAllocations: Uint32Array, allocationCount: number) {
    const taken = new Uint8Array(allocationCount);
    const result = new Uint32Array(pairAllocations.length);
    let count = 0;

    for (let pair = pairAllocations.length - 1; pair >= 0; pair--) {
        const allocation = pairAllocations[pair];

        if (allocation !== NO_ALLOCATION && taken[allocation] === 0) {
            taken[allocation] = 1;
            result[count] = pair;
            count++;
        }
    }

    return result.subarray(0, count).reverse();
}

// The first index of a value not less than the given one in ascending values
export function lowerBound(values: ArrayLike<number>, value: number) {
    let low = 0;
    let high = values.length;

    while (low < high) {
        const middle = (low + high) >>> 1;

        if (values[middle] < value) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return low;
}


// The location keys of allocations by the location breakdown of their memline: the key of a location is its index
// in the dictionary of the breakdown's tree plus 1, 0 is an unknown location, the key of every allocation of a memline
// of no location breakdown
function allocationLocationKeys(memline: ProfileMemline) {
    const breakdown = memline.breakdowns.find(breakdown => breakdown.kind === 'location');
    const locations = breakdown?.locations;

    if (breakdown === undefined || !locations) {
        return {
            locations: [null],
            keyOf: () => 0
        };
    }

    const { tree, sampleToNode } = locations;
    const { samples } = breakdown.population;

    return {
        locations: [null, ...tree.dictionary],
        keyOf: (allocation: number) => tree.nodes[sampleToNode[samples[allocation]]] + 1
    };
}

// The locations of allocations by the location breakdown of their memline
export function allocationLocations(memline: ProfileMemline): (allocation: number) => CpuProLocation | null {
    const { locations, keyOf } = allocationLocationKeys(memline);

    return allocation => locations[keyOf(allocation)];
}

// PERF: Views of a location (and its function, module, package, category) and of a class read the links of their
// groups, rather than a pass over every link per view, hundreds of ms over 12M links
export function groupHeapSnapshotAllocations(
    links: HeapSnapshotAllocationLinks,
    nodeClasses: Uint32Array,
    classCount: number
): HeapSnapshotAllocations {
    const { memline, nodes, allocations } = links;
    const { locations, keyOf } = allocationLocationKeys(memline);
    const linkCount = nodes.length;
    const locationKeys = new Uint32Array(linkCount);
    const classKeys = new Uint32Array(linkCount);
    const allLinks = createUint32Progression(linkCount);

    for (let link = 0; link < linkCount; link++) {
        locationKeys[link] = keyOf(allocations[link]);
        classKeys[link] = nodeClasses[nodes[link]];
    }

    return {
        ...links,
        locations,
        linksByLocation: groupLinks(allLinks, locationKeys, locations.length),
        linksByClass: groupLinks(allLinks, classKeys, classCount)
    };
}

function groupLinks(links: Uint32Array, keys: Uint32Array, keyCount: number): HeapSnapshotLinkGroups {
    const starts = new Uint32Array(keyCount + 1);

    for (let i = 0; i < keys.length; i++) {
        starts[keys[i] + 1]++;
    }

    for (let key = 0; key < keyCount; key++) {
        starts[key + 1] += starts[key];
    }

    return {
        starts,
        links: countingSort(links, keys, keyCount)
    };
}

export function classAllocationSites(snapshot: HeapSnapshot, nodeClass: number): HeapSnapshotAllocationSites {
    const objectsOfClass = snapshot.classes[nodeClass];
    const selfSizes = snapshot.nodes.columns.self_size;
    const sites = new Map<CpuProLocation | null, HeapSnapshotAllocationSite>();
    const linked = { count: 0, selfSize: 0 };

    if (snapshot.allocations !== null) {
        const { memline, nodes, allocations, linksByClass } = snapshot.allocations;
        const locationOf = allocationLocations(memline);
        const start = linksByClass.starts[nodeClass];
        const end = linksByClass.starts[nodeClass + 1];

        // the links of a class keep the order of nodes, so the links of an object are side by side
        for (let i = start; i < end; i++) {
            const link = linksByClass.links[i];
            const node = nodes[link];
            const allocation = allocations[link];
            const location = locationOf(allocation);
            const selfSize = selfSizes[node];
            const firstLink = i === start || nodes[linksByClass.links[i - 1]] !== node;
            let site = sites.get(location);

            if (site === undefined) {
                site = { location, count: 0, selfSize: 0, allocations: 0, size: 0 };
                sites.set(location, site);
            }

            site.allocations++;
            site.size += memline.values[allocation];

            // an object of several allocations is counted at its first
            if (firstLink) {
                site.count++;
                site.selfSize += selfSize;
                linked.count++;
                linked.selfSize += selfSize;
            }
        }
    }

    return {
        sites: [...sites.values()].sort((a, b) => b.selfSize - a.selfSize),
        linked,
        rest: {
            count: objectsOfClass.count - linked.count,
            selfSize: objectsOfClass.selfSize - linked.selfSize
        }
    };
}

// PERF: An object of the subject counts in the retained size unless a dominator of it is of the subject. Whether
// a node has a dominator of the subject is found once per node on the dominator chains walked, so the walks take
// at most a pass over the nodes, rather than the depth of the dominator tree per object
export function subjectAllocatedObjects(
    snapshot: HeapSnapshot,
    subject: HeapSnapshotAllocationSubject
): HeapSnapshotAllocatedObjects | null {
    if (snapshot.allocations === null) {
        return null;
    }

    const { nodes, locations, linksByLocation } = snapshot.allocations;
    const selfSizes = snapshot.nodes.columns.self_size;
    const subjectNodes = new Set<number>();

    // the links of the locations of the subject, an unknown location (key 0) is of no subject; an object
    // of several allocations is of the subject once
    for (let key = 1; key < locations.length; key++) {
        if (!locationOfSubject(locations[key]!, subject)) {
            continue;
        }

        const end = linksByLocation.starts[key + 1];

        for (let i = linksByLocation.starts[key]; i < end; i++) {
            subjectNodes.add(nodes[linksByLocation.links[i]]);
        }
    }

    const { dominators, retainedSizes, nodeHolders, nodeClasses } = snapshot;
    const nodeStates = new Uint8Array(dominators.length);
    const holders = new Map<number, { holder: HeapSnapshotHolder; count: number; selfSize: number }>();
    const classes = new Map<number, { class: HeapSnapshotClass; count: number; selfSize: number }>();
    let selfSize = 0;
    let retainedSize = 0;

    for (const node of subjectNodes) {
        nodeStates[node] = SUBJECT;
    }

    for (const node of subjectNodes) {
        const holder = nodeHolders[node];
        const nodeClass = nodeClasses[node];
        const nodeSelfSize = selfSizes[node];
        let holderRow = holders.get(holder);
        let classRow = classes.get(nodeClass);

        if (holderRow === undefined) {
            holderRow = { holder: snapshot.holders[holder], count: 0, selfSize: 0 };
            holders.set(holder, holderRow);
        }

        if (classRow === undefined) {
            classRow = { class: snapshot.classes[nodeClass], count: 0, selfSize: 0 };
            classes.set(nodeClass, classRow);
        }

        holderRow.count++;
        holderRow.selfSize += nodeSelfSize;
        classRow.count++;
        classRow.selfSize += nodeSelfSize;
        selfSize += nodeSelfSize;

        if (!hasSubjectDominator(dominators, nodeStates, node)) {
            retainedSize += retainedSizes[node];
        }
    }

    return {
        count: subjectNodes.size,
        selfSize,
        retainedSize,
        holders: [...holders.values()].sort((a, b) => b.selfSize - a.selfSize),
        classes: [...classes.values()].sort((a, b) => b.selfSize - a.selfSize)
    };
}

// The states of nodes for the walks of dominator chains (0 is unknown), a node of the subject is SUBJECT before
// the walks
const SUBJECT = 1;
const UNDER_SUBJECT = 2;
const NOT_UNDER_SUBJECT = 4;

function locationOfSubject(location: CpuProLocation, subject: HeapSnapshotAllocationSubject) {
    const { callFrame } = location;

    switch (subject.kind) {
        case 'location':
            return location === subject.entry;

        case 'callFrame':
            return callFrame === subject.entry;

        case 'module':
            return callFrame.module === subject.entry;

        case 'package':
            return callFrame.module.package === subject.entry;

        case 'category':
            return callFrame.module.category === subject.entry;
    }
}

// Whether a dominator of a node is of the subject: the chain is walked up to a node of a known state, then the nodes
// walked take the answer
function hasSubjectDominator(dominators: Uint32Array, states: Uint8Array, node: number) {
    const walked: number[] = [];
    let dominator = dominators[node];
    let under = false;

    while (dominator !== NO_NODE) {
        const state = states[dominator];

        if (state & (SUBJECT | UNDER_SUBJECT)) {
            under = true;
            break;
        }

        if (state & NOT_UNDER_SUBJECT) {
            break;
        }

        walked.push(dominator);
        dominator = dominators[dominator];
    }

    // a node of the subject keeps its SUBJECT bit and takes the state of its dominators beside it
    const known = under
        ? UNDER_SUBJECT
        : NOT_UNDER_SUBJECT;

    for (let i = 0; i < walked.length; i++) {
        states[walked[i]] |= known;
    }

    return under;
}
