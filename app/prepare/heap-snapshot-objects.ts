import type { HeapSnapshotTable } from './formats/heap-snapshot.js';
import type { HeapSnapshotHolder } from './heap-snapshot-holders.js';
import type { ProfileMemline } from './lines/types.js';
import type { CpuProLocation } from './types.js';
import { edgeTypeNames, nodeTypeNames, type HeapSnapshot, type HeapSnapshotClass } from './heap-snapshot.js';
import { edgeOwner } from './heap-snapshot-graph.js';
import { allocationLocations, lowerBound } from './heap-snapshot-allocations.js';

// A reference of a snapshot's object: its type, its name (a property name, or an index of an element or a hidden
// edge) and the indices of the nodes it is from and to
export type HeapSnapshotReference = {
    type: string;
    name: string | number;
    from: number;
    to: number;
};

// An object of a snapshot: a node with its fields, and taken when read: its references, the references of the object
// (edges) and to it (retainers); the function of its location, if it has one, and its holder. PERF: Retainers
// of an object are found by a scan of the targets of edges, tens of ms over a hundred million edges, while an index
// of all retainers takes hundreds of ms
export type HeapSnapshotObject = {
    snapshot: HeapSnapshot;
    index: number;
    id: number;
    type: string;
    name: string;
    selfSize: number;
    class: HeapSnapshotClass;
    readonly edges: HeapSnapshotReference[];
    readonly retainers: HeapSnapshotReference[];
    readonly location: HeapSnapshotHolder | null;
    readonly holder: HeapSnapshotHolder;
    readonly allocations: HeapSnapshotObjectAllocation[];
};

// An allocation of an object, an event of the memline of its thread's capture: its index and ID, its size, which
// may exceed the object's self size by an allocation memento and by the slack trimmed off the object, and taken
// when read, its location
export type HeapSnapshotObjectAllocation = {
    memline: ProfileMemline;
    index: number;
    id: number;
    size: number;
    readonly location: CpuProLocation | null;
};

// The objects of a snapshot by the indices of their nodes
export function createObjectList(snapshot: HeapSnapshot): readonly HeapSnapshotObject[] {
    return createLazyList(snapshot.nodes.length, index => createObject(snapshot, index));
}

// A list whose items are made when read and kept while something holds them. The list has its length and no other
// keys, so it isn't enumerated
export function createLazyList<T extends object>(length: number, create: (index: number) => T): readonly T[] {
    const refs = new Map<number, WeakRef<T>>();
    const getItem = (index: number) => {
        let item = refs.get(index)?.deref();

        if (item === undefined) {
            item = create(index);
            refs.set(index, new WeakRef(item));
        }

        return item;
    };

    return new Proxy([], {
        get(target, key) {
            if (key === 'length') {
                return length;
            }

            const index = typeof key === 'string'
                ? Number(key)
                : NaN;

            if (Number.isInteger(index) && index >= 0 && index < length) {
                return getItem(index);
            }

            return Reflect.get(target, key);
        }
    });
}

// The indices of the nodes of a class in their order
export function classObjects(snapshot: HeapSnapshot, nodeClass: number) {
    const { nodeClasses } = snapshot;
    const indices = new Uint32Array(snapshot.classes[nodeClass].count);
    let count = 0;

    for (let i = 0; i < nodeClasses.length; i++) {
        if (nodeClasses[i] === nodeClass) {
            indices[count++] = i;
        }
    }

    return indices;
}

function createObject(snapshot: HeapSnapshot, index: number): HeapSnapshotObject {
    const { type, name, id, self_size: selfSize } = snapshot.nodes.columns;
    const object = {
        snapshot,
        index,
        id: id[index],
        type: nodeTypeNames(snapshot.snapshot)[type[index]],
        name: snapshot.strings.get(name[index]),
        selfSize: selfSize[index],
        class: snapshot.classes[snapshot.nodeClasses[index]]
    } as HeapSnapshotObject;
    let edges: HeapSnapshotReference[] | null = null;
    let retainers: HeapSnapshotReference[] | null = null;

    // the references are kept with the object
    Object.defineProperties(object, {
        edges: {
            enumerable: true,
            get: () => edges ??= objectEdges(snapshot, index)
        },
        retainers: {
            enumerable: true,
            get: () => retainers ??= objectRetainers(snapshot, index)
        },
        location: {
            enumerable: true,
            get: () => objectLocation(snapshot, index)
        },
        holder: {
            enumerable: true,
            get: () => snapshot.holders[snapshot.nodeHolders[index]]
        },
        allocations: {
            enumerable: true,
            get: () => objectAllocations(snapshot, index)
        }
    });

    return object;
}

// The allocations an object is linked to, its links found by a binary search of its node
function objectAllocations(snapshot: HeapSnapshot, index: number) {
    const result: HeapSnapshotObjectAllocation[] = [];

    if (snapshot.allocations === null) {
        return result;
    }

    const { memline, nodes, allocations } = snapshot.allocations;
    const { firstAllocationId } = memline;
    const locationOf = allocationLocations(memline);
    let link = lowerBound(nodes, index);

    // the links of a node are side by side, nodes ascend
    while (link < nodes.length && nodes[link] === index) {
        const allocation = allocations[link];
        // consecutive IDs are made whole when read, so an ID of them is computed
        const id = firstAllocationId !== null
            ? firstAllocationId + allocation
            : memline.allocationIds![allocation];

        result.push({
            memline,
            index: allocation,
            id,
            size: memline.values[allocation],
            get location() {
                return locationOf(allocation);
            }
        });
        link++;
    }

    return result;
}

// The function of an object's location, found by a scan of the objects of locations
function objectLocation(snapshot: HeapSnapshot, index: number) {
    const locations = snapshot.sections.locations as HeapSnapshotTable | undefined;
    const objectOffsets = locations?.columns.object_index as Uint32Array | undefined;
    const location = objectOffsets?.indexOf(index * snapshot.snapshot.meta.node_fields.length) ?? -1;

    return location !== -1
        ? snapshot.holders[snapshot.locationHolders[location]]
        : null;
}

// The edges of an object in their order
function objectEdges(snapshot: HeapSnapshot, index: number) {
    const { firstEdges } = snapshot;
    const end = firstEdges[index + 1];
    const references: HeapSnapshotReference[] = [];

    for (let i = firstEdges[index]; i < end; i++) {
        references.push(createReference(snapshot, i, index));
    }

    return references;
}

// The edges to an object in the order of their owners
function objectRetainers(snapshot: HeapSnapshot, index: number) {
    const toNodes = snapshot.edges.columns.to_node as Uint32Array;
    const { firstEdges } = snapshot;
    const references: HeapSnapshotReference[] = [];

    for (let i = toNodes.indexOf(index); i !== -1; i = toNodes.indexOf(index, i + 1)) {
        references.push(createReference(snapshot, i, edgeOwner(firstEdges, i)));
    }

    return references;
}

// An element or a hidden edge is named by an index, other edges by a string
function createReference(snapshot: HeapSnapshot, edge: number, from: number): HeapSnapshotReference {
    const { type, name_or_index: nameOrIndex, to_node: toNodes } = snapshot.edges.columns;
    const typeName = edgeTypeNames(snapshot.snapshot)[type[edge]];
    const name = typeName === 'element' || typeName === 'hidden'
        ? nameOrIndex[edge]
        : snapshot.strings.get(nameOrIndex[edge]);

    return {
        type: typeName,
        name,
        from,
        to: toNodes[edge]
    };
}
