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
export type HeapSnapshotAllocations = {
    memline: ProfileMemline;
    nodes: Uint32Array; // per link: its node, ascending
    allocations: Uint32Array; // per link: the index of its allocation in the memline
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

// PERF: The IDs of nodes ascend but for a few hundred descents over tens of millions of nodes, so the pairs ordered
// by object IDs are merged with the nodes, a binary search at a descent: ~80 ms over 25M nodes against ~300 ms
// of a hash lookup per node. Pairs are ordered by a radix sort of their IDs
export function linkHeapSnapshotAllocations(
    nodeIds: HeapSnapshotColumn,
    memline: ProfileMemline
): HeapSnapshotAllocations | null {
    const pairs = memline.allocationHeapObjectIds;

    if (pairs === null) {
        return null;
    }

    const pairAllocations = resolvePairAllocations(memline, pairs.allocationIds);
    const latest = latestPairs(pairAllocations);
    const byObjectId = orderByUint32(latest, pairs.heapObjectIds);
    const { nodes, links } = mergeNodes(nodeIds, pairs.heapObjectIds, byObjectId);
    const allocations = new Uint32Array(links.length);

    for (let i = 0; i < links.length; i++) {
        allocations[i] = pairAllocations[links[i]];
    }

    return { memline, nodes, allocations };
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
// when the IDs of objects were reset
function latestPairs(pairAllocations: Uint32Array) {
    const byAllocation = orderByUint32(createUint32Progression(pairAllocations.length), pairAllocations);
    const result = new Uint32Array(byAllocation.length);
    let count = 0;

    for (let i = 0; i < byAllocation.length; i++) {
        const pair = byAllocation[i];
        const allocation = pairAllocations[pair];
        const nextAllocation = i + 1 < byAllocation.length
            ? pairAllocations[byAllocation[i + 1]]
            : NO_ALLOCATION;

        // pairs of an allocation keep their order, the last one is the latest
        if (allocation !== NO_ALLOCATION && allocation !== nextAllocation) {
            result[count] = pair;
            count++;
        }
    }

    return result.subarray(0, count);
}

// Indices in a stable ascending order of their 32-bit values, by a counting sort of 16-bit digits
function orderByUint32(indices: Uint32Array, values: Uint32Array) {
    const keys = new Uint32Array(values.length);

    for (let i = 0; i < values.length; i++) {
        keys[i] = values[i] & 0xffff;
    }

    const lowDigitOrder = countingSort(indices, keys, 0x10000);

    for (let i = 0; i < values.length; i++) {
        keys[i] = values[i] >>> 16;
    }

    return countingSort(lowDigitOrder, keys, 0x10000);
}

// The links of nodes to the pairs of their IDs, in the order of nodes
function mergeNodes(nodeIds: HeapSnapshotColumn, objectIds: Uint32Array, byObjectId: Uint32Array) {
    const pairCount = byObjectId.length;
    const sortedIds = new Float64Array(pairCount);
    const nodes = new Uint32Array(pairCount);
    const links = new Uint32Array(pairCount);
    let count = 0;
    let cursor = 0;

    for (let i = 0; i < pairCount; i++) {
        sortedIds[i] = objectIds[byObjectId[i]];
    }

    for (let node = 0; node < nodeIds.length; node++) {
        const id = nodeIds[node];

        if (node > 0 && id < nodeIds[node - 1]) {
            cursor = lowerBound(sortedIds, id);
        }

        while (cursor < pairCount && sortedIds[cursor] < id) {
            cursor++;
        }

        while (cursor < pairCount && sortedIds[cursor] === id) {
            nodes[count] = node;
            links[count] = byObjectId[cursor];
            count++;
            cursor++;
        }
    }

    return {
        nodes: nodes.slice(0, count),
        links: links.subarray(0, count)
    };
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


// The locations of allocations by the location breakdown of their memline; allocations of a memline of no location
// breakdown are of unknown locations
export function allocationLocations(memline: ProfileMemline): (allocation: number) => CpuProLocation | null {
    const breakdown = memline.breakdowns.find(breakdown => breakdown.kind === 'location');
    const locations = breakdown?.locations;

    if (breakdown === undefined || !locations) {
        return () => null;
    }

    const { tree, sampleToNode } = locations;
    const { samples } = breakdown.population;

    return allocation => tree.dictionary[tree.nodes[sampleToNode[samples[allocation]]]];
}

export function classAllocationSites(snapshot: HeapSnapshot, nodeClass: number): HeapSnapshotAllocationSites {
    const { nodeClasses } = snapshot;
    const objectsOfClass = snapshot.classes[nodeClass];
    const selfSizes = snapshot.nodes.columns.self_size;
    const sites = new Map<CpuProLocation | null, HeapSnapshotAllocationSite>();
    const linked = { count: 0, selfSize: 0 };

    if (snapshot.allocations !== null) {
        const { memline, nodes, allocations } = snapshot.allocations;
        const locationOf = allocationLocations(memline);

        for (let link = 0; link < nodes.length; link++) {
            const node = nodes[link];

            if (nodeClasses[node] !== nodeClass) {
                continue;
            }

            const allocation = allocations[link];
            const location = locationOf(allocation);
            const selfSize = selfSizes[node];
            const firstLink = link === 0 || nodes[link - 1] !== node;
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

    const { memline, nodes, allocations } = snapshot.allocations;
    const locationOf = allocationLocations(memline);
    const selfSizes = snapshot.nodes.columns.self_size;
    const subjectNodes: number[] = [];

    for (let link = 0; link < nodes.length; link++) {
        const node = nodes[link];
        const location = locationOf(allocations[link]);
        const ofSubject = location !== null && locationOfSubject(location, subject);
        const lastNode = subjectNodes[subjectNodes.length - 1];

        // an object of several allocations is of the subject once
        if (ofSubject && node !== lastNode) {
            subjectNodes.push(node);
        }
    }

    const { dominators, retainedSizes, nodeHolders, nodeClasses } = snapshot;
    const nodeStates = new Uint8Array(dominators.length);
    const holders = new Map<number, { holder: HeapSnapshotHolder; count: number; selfSize: number }>();
    const classes = new Map<number, { class: HeapSnapshotClass; count: number; selfSize: number }>();
    let selfSize = 0;
    let retainedSize = 0;

    for (let i = 0; i < subjectNodes.length; i++) {
        nodeStates[subjectNodes[i]] = SUBJECT;
    }

    for (let i = 0; i < subjectNodes.length; i++) {
        const node = subjectNodes[i];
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
        count: subjectNodes.length,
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
