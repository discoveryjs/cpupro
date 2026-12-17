import type { HeapSnapshotStringTable } from './formats/heap-snapshot-strings.js';
import type { HeapSnapshotTable, HeapSnapshotTarget, UniformHeapSnapshot, V8HeapSnapshot } from './formats/heap-snapshot.js';
import type { CpuProScript, CpuProThread } from './types.js';
import type { Dictionary } from './dictionary.js';
import type { WorkHandler } from './misc/work.js';
import type { ProfileScriptsMap } from './preprocessing/scripts.js';
import { exposeGetters } from './computations/misc.js';
import { createSampledTreeSet, type SampledTreeSet } from './computations/sampled-tree-set.js';
import {
    computeShortestPaths,
    computeDominatorTree,
    computeFirstEdges,
    computeRetainers,
    inheritValues,
    KeyPaths,
    NO_PATH,
    type InheritedValues
} from './heap-snapshot-graph.js';
import { classRetainingPaths, createClassTree, type HeapSnapshotClassTree } from './heap-snapshot-class-tree.js';
import { linkHeapSnapshotAllocations, type HeapSnapshotAllocations } from './heap-snapshot-allocations.js';
import type { ProfileMemline } from './lines/types.js';
import {
    FUNCTION_HOLDERS,
    UNKNOWN_HOLDER,
    createHolder,
    createHolderBreakdown,
    createNodeHolders,
    resolveHolderLocations,
    type HeapSnapshotHolder,
    type HeapSnapshotHolderTree
} from './heap-snapshot-holders.js';
import { classObjects, createLazyList, createObjectList, type HeapSnapshotObject } from './heap-snapshot-objects.js';
import {
    DETACHED_TREE_GROUP,
    createNodeGroups,
    detachedObjects,
    duplicateStrings,
    largestObjects,
    objectShapes
} from './heap-snapshot-groups.js';

// The nodes of a type: their number and the sum of their self sizes
export type HeapSnapshotNodeType = {
    name: string;
    count: number;
    selfSize: number;
};

// The nodes of a class: objects and natives of a constructor name, nodes of another type by their type. The indices
// of its nodes are found when read and kept while something holds them, as the retaining paths of its objects
export type HeapSnapshotClass = {
    index: number;
    name: string;
    type: string;
    count: number;
    selfSize: number;
    readonly objects: Uint32Array;
    readonly retainingPaths: ReturnType<typeof classRetainingPaths>;
};

// A snapshot of the heap of a thread: its nodes (objects of the heap) and edges (references between them) by the
// fields of the snapshot's meta, the strings they name, the other sections of the snapshot, and the classes of nodes.
// The graph of the nodes (first edges, retainers, the dominator tree and retained sizes, distances from the root)
// is computed when read and kept with the snapshot. PERF: The graph takes seconds over tens of millions of nodes,
// while the classes, which the views of a snapshot start with, take tens of ms.
// The functions of the snapshot's locations are the holders of objects, in modules of the session's dictionary;
// the holder of every object comes with the dominator tree, and the breakdown of objects by holders when read
export class HeapSnapshot {
    static async create(
        data: UniformHeapSnapshot,
        thread: CpuProThread,
        dictionary: Dictionary,
        threadScripts: ProfileScriptsMap | null,
        work: WorkHandler
    ) {
        const heapSnapshot = await work('create heap snapshot', () =>
            new HeapSnapshot(data, thread, dictionary, threadScripts)
        );

        heapSnapshot.holderTrees = await createSampledTreeSet(dictionary, heapSnapshot.holderTree, work);
        heapSnapshot.allocations = await work('link objects to allocations', () =>
            linkThreadAllocations(heapSnapshot)
        );

        return heapSnapshot;
    }

    thread: CpuProThread;
    isolate: string | null;
    targets: HeapSnapshotTarget[];
    snapshot: V8HeapSnapshot['snapshot'];
    nodes: HeapSnapshotTable;
    edges: HeapSnapshotTable;
    strings: HeapSnapshotStringTable;
    sections: Record<string, unknown>;
    classes: HeapSnapshotClass[];
    nodeClasses: Uint32Array; // per node: the index of its class
    objects: readonly HeapSnapshotObject[]; // by the indices of nodes, made when read
    nodeTypes: HeapSnapshotNodeType[];
    selfSize: number;
    locationHolders: Uint32Array; // per location of the snapshot: the holder of its object
    holderLocations: Uint32Array; // per function holder: its first location
    holderScripts: (CpuProScript | null)[]; // per function holder: its script
    holders: readonly HeapSnapshotHolder[]; // by their indices, made when read
    holderTree: HeapSnapshotHolderTree;
    holderTrees: SampledTreeSet | null = null;
    allocations: HeapSnapshotAllocations | null = null; // the links of objects to allocations of the thread's capture

    #firstEdges: Uint32Array | null = null;
    #retainers: ReturnType<typeof computeRetainers> | null = null;
    #dominatorTree: {
        dominators: Uint32Array;
        retainedSizes: Float64Array;
        holders: Uint32Array;
        groups: Uint8Array;
        paths: KeyPaths;
        nodePaths: Uint32Array;
    } | null = null;
    #classTree: HeapSnapshotClassTree | null = null;
    #shortestPaths: ReturnType<typeof computeShortestPaths> | null = null;
    #breakdown: ReturnType<typeof createHolderBreakdown> | null = null;
    #groups: {
        largestObjects?: number[];
        duplicateStrings?: ReturnType<typeof duplicateStrings>;
        detached?: ReturnType<typeof detachedObjects>;
        shapes?: ReturnType<typeof objectShapes>;
    } = {};

    private constructor(
        data: UniformHeapSnapshot,
        thread: CpuProThread,
        dictionary: Dictionary,
        threadScripts: ProfileScriptsMap | null
    ) {
        const { snapshot, nodes, edges, strings, sections, isolate, targets } = data;
        const { classes, nodeClasses } = classifyNodes(snapshot, nodes, strings);
        const nodeTypes = summarizeNodeTypes(snapshot, classes);
        let selfSize = 0;

        for (let i = 0; i < nodeTypes.length; i++) {
            selfSize += nodeTypes[i].selfSize;
        }

        this.thread = thread;
        this.isolate = isolate;
        this.targets = targets;
        this.snapshot = snapshot;
        this.nodes = nodes;
        this.edges = edges;
        this.strings = strings;
        this.sections = sections;
        this.classes = classes;
        this.nodeClasses = nodeClasses;
        this.nodeTypes = nodeTypes;
        this.selfSize = selfSize;
        this.objects = createObjectList(this);

        const { locationHolders, holderLocations, holderScripts, tree } = resolveHolderLocations(
            this,
            dictionary,
            threadScripts
        );

        this.locationHolders = locationHolders;
        this.holderLocations = holderLocations;
        this.holderScripts = holderScripts;
        this.holderTree = tree;
        this.holders = createLazyList(tree.sourceIdToNode.length, index => createHolder(this, index));

        for (let i = 0; i < classes.length; i++) {
            defineClassObjects(this, classes[i]);
        }

        exposeGetters(this, HeapSnapshot.prototype, [
            'firstEdges',
            'retainers',
            'dominators',
            'retainedSizes',
            'nodeHolders',
            'distances',
            'viaHolders',
            'breakdown',
            'largestObjects',
            'duplicateStrings',
            'detached',
            'shapes',
            'nodeGroups',
            'nodePaths',
            'classTree'
        ]);
    }

    // Per node: the index of its first edge, then the number of edges
    get firstEdges(): Uint32Array {
        if (this.#firstEdges === null) {
            this.#firstEdges = computeFirstEdges(this.nodes.columns.edge_count, this.nodes.length);
        }

        return this.#firstEdges;
    }

    // The edges to every node: firstRetainers per node, then retainerEdges
    get retainers() {
        if (this.#retainers === null) {
            this.#retainers = computeRetainers(this.edges.columns.to_node as Uint32Array, this.nodes.length);
        }

        return this.#retainers;
    }

    // Per node: its immediate dominator, NO_NODE for the root and nodes out of reach of strong edges
    get dominators(): Uint32Array {
        return this.#getDominatorTree().dominators;
    }

    // Per node: the memory freed with it, its self size and the self sizes of the nodes it dominates
    get retainedSizes(): Float64Array {
        return this.#getDominatorTree().retainedSizes;
    }

    // Per node: the index of its holder
    get nodeHolders(): Uint32Array {
        return this.#getDominatorTree().holders;
    }

    // The objects by their holders: a population of objects and its breakdown by holders and their modules, packages,
    // categories and owners
    get breakdown() {
        if (this.#breakdown === null) {
            this.#breakdown = createHolderBreakdown(this, this.holderTrees!);
        }

        return this.#breakdown;
    }

    // Groups of objects, found when read: the indices of the largest objects by retained size, duplicate strings,
    // detached DOM nodes, objects by their shapes
    get largestObjects() {
        return this.#groups.largestObjects ??= largestObjects(this, 50);
    }

    get duplicateStrings() {
        return this.#groups.duplicateStrings ??= duplicateStrings(this, 500);
    }

    get detached() {
        return this.#groups.detached ??= detachedObjects(this);
    }

    get shapes() {
        return this.#groups.shapes ??= objectShapes(this, 500);
    }

    // Per node: its path of classes in the dominator tree, see KeyPaths; NO_PATH out of reach
    get nodePaths(): Uint32Array {
        return this.#getDominatorTree().nodePaths;
    }

    // The dominator tree aggregated by classes, see heap-snapshot-class-tree
    get classTree(): HeapSnapshotClassTree {
        if (this.#classTree === null) {
            const { paths, nodePaths } = this.#getDominatorTree();

            this.#classTree = createClassTree(this, paths, nodePaths);
        }

        return this.#classTree;
    }

    // Per node: its groups as bits, see heap-snapshot-groups
    get nodeGroups(): Uint8Array {
        return this.#getDominatorTree().groups;
    }

    // Per node: the number of strong edges on a shortest path from the root, NO_NODE out of reach
    get distances(): Uint32Array {
        return this.#getShortestPaths().distances;
    }

    // Per node: the holder of the nearest object held by a function on its shortest path from the root, its own
    // holder when it has one. An object the root holds alone in the dominator tree is still kept via a function
    get viaHolders(): Uint32Array {
        return this.#getShortestPaths().viaHolders;
    }

    #getShortestPaths() {
        if (this.#shortestPaths === null) {
            this.#shortestPaths = computeShortestPaths(
                this.firstEdges,
                this.edges.columns.to_node as Uint32Array,
                this.edges.columns.type as Uint8Array,
                this.#weakEdgeType(),
                this.nodeHolders,
                FUNCTION_HOLDERS
            );
        }

        return this.#shortestPaths;
    }

    // A snapshot may come with its dominator tree, the columns of the immediate dominator of every node (its index,
    // NO_NODE for the root and nodes out of reach) and its retained size
    #getDominatorTree() {
        const { dominator, retained_size: retainedSize } = this.nodes.columns;

        if (this.#dominatorTree === null && dominator !== undefined && retainedSize !== undefined) {
            const inherited = this.#inheritedValues();

            inheritValues(dominator as Uint32Array, inherited);
            this.#dominatorTree = {
                dominators: dominator as Uint32Array,
                retainedSizes: retainedSize instanceof Float64Array
                    ? retainedSize
                    : Float64Array.from(retainedSize),
                holders: inherited.holders,
                groups: inherited.groups,
                paths: inherited.paths,
                nodePaths: inherited.nodePaths
            };
        }

        if (this.#dominatorTree === null) {
            const inherited = this.#inheritedValues();
            const { dominators, retainedSizes } = computeDominatorTree(
                this.firstEdges,
                this.edges.columns.to_node as Uint32Array,
                this.edges.columns.type as Uint8Array,
                this.#weakEdgeType(),
                this.nodes.columns.self_size,
                inherited
            );

            this.#dominatorTree = {
                dominators,
                retainedSizes,
                holders: inherited.holders,
                groups: inherited.groups,
                paths: inherited.paths,
                nodePaths: inherited.nodePaths
            };
        }

        return this.#dominatorTree;
    }

    // Holders, groups and paths of nodes before a node takes those of its dominator
    #inheritedValues(): InheritedValues {
        const { nodeClasses } = this;

        return {
            holders: createNodeHolders(this),
            unheld: UNKNOWN_HOLDER,
            groups: createNodeGroups(this),
            inheritedGroup: DETACHED_TREE_GROUP,
            keys: nodeClasses,
            paths: new KeyPaths(nodeClasses.length > 0 ? nodeClasses[0] : 0),
            nodePaths: new Uint32Array(nodeClasses.length).fill(NO_PATH)
        };
    }

    #weakEdgeType() {
        return edgeTypeNames(this.snapshot).indexOf('weak');
    }
}

function defineClassObjects(snapshot: HeapSnapshot, nodeClass: HeapSnapshotClass) {
    let objects: WeakRef<Uint32Array> | null = null;
    let retainingPaths: WeakRef<ReturnType<typeof classRetainingPaths>> | null = null;

    Object.defineProperty(nodeClass, 'retainingPaths', {
        enumerable: true,
        get() {
            let value = retainingPaths?.deref();

            if (value === undefined) {
                value = classRetainingPaths(snapshot.classTree, nodeClass.index);
                retainingPaths = new WeakRef(value);
            }

            return value;
        }
    });

    Object.defineProperty(nodeClass, 'objects', {
        enumerable: true,
        get() {
            let indices = objects?.deref();

            if (indices === undefined) {
                indices = classObjects(snapshot, nodeClass.index);
                objects = new WeakRef(indices);
            }

            return indices;
        }
    });
}

// Classes of nodes: an object or a native takes the class of its name, of its type apart, another node the class of
// its type. Classes of types go first, by their indices; classes of names follow in the order of their first nodes
function classifyNodes(snapshot: V8HeapSnapshot['snapshot'], nodes: HeapSnapshotTable, strings: HeapSnapshotStringTable) {
    const typeNames = nodeTypeNames(snapshot);
    const objectType = typeNames.indexOf('object');
    const nativeType = typeNames.indexOf('native');
    const types = nodes.columns.type;
    const names = nodes.columns.name;
    const selfSizes = nodes.columns.self_size;
    const nodeClasses = new Uint32Array(nodes.length);
    // PERF: Classes of names are found by the index of the name, objects and natives apart, rather than a Map
    const nameClasses = new Int32Array(2 * strings.length).fill(-1);
    const classNames: number[] = [];
    let classCount = typeNames.length;

    for (let i = 0; i < nodes.length; i++) {
        const type = types[i];

        if (type !== objectType && type !== nativeType) {
            nodeClasses[i] = type;
            continue;
        }

        const key = type === nativeType
            ? 2 * names[i] + 1
            : 2 * names[i];
        let nodeClass = nameClasses[key];

        if (nodeClass === -1) {
            nodeClass = classCount++;
            nameClasses[key] = nodeClass;
            classNames.push(key);
        }

        nodeClasses[i] = nodeClass;
    }

    const counts = new Uint32Array(classCount);
    const sizes = new Float64Array(classCount);
    const classes: Omit<HeapSnapshotClass, 'objects' | 'retainingPaths'>[] = [];

    for (let i = 0; i < nodes.length; i++) {
        const nodeClass = nodeClasses[i];

        counts[nodeClass]++;
        sizes[nodeClass] += selfSizes[i];
    }

    for (let i = 0; i < typeNames.length; i++) {
        classes.push({
            index: i,
            name: `(${typeNames[i]})`,
            type: typeNames[i],
            count: counts[i],
            selfSize: sizes[i]
        });
    }

    for (let i = typeNames.length; i < classCount; i++) {
        const key = classNames[i - typeNames.length];
        const type = key & 1
            ? nativeType
            : objectType;

        classes.push({
            index: i,
            name: strings.get(key >> 1),
            type: typeNames[type],
            count: counts[i],
            selfSize: sizes[i]
        });
    }

    // the objects of classes are defined by the snapshot
    return {
        classes: classes as HeapSnapshotClass[],
        nodeClasses
    };
}

// The types of the meta with their nodes, summed over classes
function summarizeNodeTypes(snapshot: V8HeapSnapshot['snapshot'], classes: HeapSnapshotClass[]): HeapSnapshotNodeType[] {
    const nodeTypes = nodeTypeNames(snapshot).map(name => ({
        name,
        count: 0,
        selfSize: 0
    }));
    const typeByName = new Map(nodeTypes.map(nodeType => [nodeType.name, nodeType]));

    for (let i = 0; i < classes.length; i++) {
        const nodeType = typeByName.get(classes[i].type)!;

        nodeType.count += classes[i].count;
        nodeType.selfSize += classes[i].selfSize;
    }

    return nodeTypes;
}

export function nodeTypeNames(snapshot: V8HeapSnapshot['snapshot']) {
    return snapshot.meta.node_types[snapshot.meta.node_fields.indexOf('type')] as string[];
}

export function edgeTypeNames(snapshot: V8HeapSnapshot['snapshot']) {
    return snapshot.meta.edge_types[snapshot.meta.edge_fields.indexOf('type')] as string[];
}

// The links of a snapshot's objects to the allocations of the capture of its thread that paired them with objects
function linkThreadAllocations(heapSnapshot: HeapSnapshot) {
    for (const profile of heapSnapshot.thread.profiles) {
        for (const line of profile.lines) {
            const memline = line.type === 'memline'
                ? line as ProfileMemline
                : null;

            if (memline !== null && memline.allocationHeapObjectIds !== null) {
                return linkHeapSnapshotAllocations(heapSnapshot.nodes.columns.id, memline);
            }
        }
    }

    return null;
}
