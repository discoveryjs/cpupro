import type { HeapSnapshot } from './heap-snapshot.js';
import { NO_NODE } from './heap-snapshot-graph.js';
import { nodeTypeNames } from './heap-snapshot.js';

// Groups of a snapshot's objects that hint at waste or leaks, found when read: the largest objects, duplicate strings,
// detached DOM nodes and objects by their shapes. A group list is of the largest groups; columns give all of them

// V8's detachedness of a DOM node: unknown, attached or detached
const DETACHED = 2;

// The largest objects by retained size: an object dominated by a larger listed one is in its retained size, so it
// isn't listed. PERF: Candidates are the objects of the largest retained sizes, a selection over the nodes rather
// than a sort
export function largestObjects(snapshot: HeapSnapshot, limit: number) {
    const { retainedSizes, dominators } = snapshot;
    const types = snapshot.nodes.columns.type;
    const syntheticType = nodeTypeNames(snapshot.snapshot).indexOf('synthetic');
    const candidates = largestIndices(retainedSizes, 10 * limit, index => types[index] !== syntheticType);
    // a candidate dominated by one seen before is in a listed one, as the one seen is listed or in a listed one
    const seen = new Set<number>();
    const objects: number[] = [];

    for (let i = 0; i < candidates.length && objects.length < limit; i++) {
        let node = dominators[candidates[i]];

        while (node !== NO_NODE && !seen.has(node)) {
            node = dominators[node];
        }

        seen.add(candidates[i]);

        if (node === NO_NODE) {
            objects.push(candidates[i]);
        }
    }

    return objects;
}

// Strings of one content: string objects of a snapshot share the index of their content in its strings. Per group
// its string, the number of its objects and the sum of their self sizes; the memory of all objects of a group but
// one is wasted. V8 cuts strings of the snapshot to 1024 characters, so longer strings of a prefix are a group
export function duplicateStrings(snapshot: HeapSnapshot, limit: number) {
    const { type: types, name: names, self_size: selfSizes } = snapshot.nodes.columns;
    const stringType = nodeTypeNames(snapshot.snapshot).indexOf('string');
    const stringCounts = new Uint32Array(snapshot.strings.length);
    const stringSizes = new Float64Array(snapshot.strings.length);
    let groupCount = 0;

    for (let i = 0; i < types.length; i++) {
        if (types[i] === stringType) {
            stringCounts[names[i]]++;
            stringSizes[names[i]] += selfSizes[i];
        }
    }

    for (let i = 0; i < stringCounts.length; i++) {
        if (stringCounts[i] > 1) {
            groupCount++;
        }
    }

    const strings = new Uint32Array(groupCount);
    const counts = new Uint32Array(groupCount);
    const sizes = new Float64Array(groupCount);
    const wastedSizes = new Float64Array(groupCount);
    let objectCount = 0;
    let wasted = 0;

    for (let i = 0, group = 0; i < stringCounts.length; i++) {
        if (stringCounts[i] < 2) {
            continue;
        }

        strings[group] = i;
        counts[group] = stringCounts[i];
        sizes[group] = stringSizes[i];
        wastedSizes[group] = stringSizes[i] - stringSizes[i] / stringCounts[i];
        objectCount += stringCounts[i];
        wasted += wastedSizes[group];
        group++;
    }

    const largest = largestIndices(wastedSizes, limit, () => true);
    const groups = new Array(largest.length);

    for (let i = 0; i < largest.length; i++) {
        const group = largest[i];

        groups[i] = {
            value: snapshot.strings.get(strings[group]),
            count: counts[group],
            selfSize: sizes[group],
            wasted: wastedSizes[group]
        };
    }

    return {
        objectCount,
        wasted,
        strings,
        counts,
        selfSizes: sizes,
        groups
    };
}

// Detached DOM nodes by the nodes that keep the others: a detached node whose dominator isn't detached, with its
// retained size. A snapshot written without detachedness has none
export function detachedObjects(snapshot: HeapSnapshot) {
    const { detachedness } = snapshot.nodes.columns;
    const roots: number[] = [];
    let objectCount = 0;

    if (detachedness === undefined) {
        return {
            objectCount,
            roots
        };
    }

    const { dominators } = snapshot;

    for (let i = 0; i < detachedness.length; i++) {
        if (detachedness[i] !== DETACHED) {
            continue;
        }

        const dominator = dominators[i];

        objectCount++;

        if (dominator === NO_NODE || detachedness[dominator] !== DETACHED) {
            roots.push(i);
        }
    }

    return {
        objectCount,
        roots
    };
}

// Objects by their shapes, the targets of their "map" edges (V8's hidden classes), the most shared first: per shape
// the number of its objects and the sum of their self sizes. PERF: V8 writes the map of an object after its other
// references, so the scan of an object's edges goes from its last one; shapes are numbered through a vector by node
// rather than a Map, a Map takes several times as long over millions of objects
export function objectShapes(snapshot: HeapSnapshot, limit: number) {
    const { type: types, self_size: selfSizes } = snapshot.nodes.columns;
    const { type: edgeTypes, name_or_index: edgeNames, to_node: toNodes } = snapshot.edges.columns;
    const { firstEdges } = snapshot;
    const objectType = nodeTypeNames(snapshot.snapshot).indexOf('object');
    const internalType = (snapshot.snapshot.meta.edge_types[snapshot.snapshot.meta.edge_fields.indexOf('type')] as string[])
        .indexOf('internal');
    const mapName = stringIndex(snapshot, 'map');
    const shapeNumbers = new Int32Array(types.length).fill(-1);
    const shapes: number[] = [];
    const counts: number[] = [];
    const sizes: number[] = [];
    const firstObjects: number[] = [];

    for (let i = 0; i < types.length && mapName !== -1; i++) {
        if (types[i] !== objectType) {
            continue;
        }

        const first = firstEdges[i];

        for (let edge = firstEdges[i + 1] - 1; edge >= first; edge--) {
            if (edgeTypes[edge] !== internalType || edgeNames[edge] !== mapName) {
                continue;
            }

            const shape = toNodes[edge];
            let number = shapeNumbers[shape];

            if (number === -1) {
                number = shapes.push(shape) - 1;
                shapeNumbers[shape] = number;
                counts.push(0);
                sizes.push(0);
                firstObjects.push(i);
            }

            counts[number]++;
            sizes[number] += selfSizes[i];
            break;
        }
    }

    const largest = largestIndices(counts, limit, () => true);
    const groups = new Array(largest.length);

    for (let i = 0; i < largest.length; i++) {
        const number = largest[i];

        groups[i] = {
            shape: shapes[number],
            object: firstObjects[number],
            count: counts[number],
            selfSize: sizes[number]
        };
    }

    return {
        shapes: Uint32Array.from(shapes),
        counts: Uint32Array.from(counts),
        selfSizes: Float64Array.from(sizes),
        groups
    };
}

// Groups of every node as bits, a node may be in several: objects of detached DOM trees, the detached nodes and
// the nodes they dominate (the memory freed with detached trees), and duplicate strings. The groups of nodes come
// with the dominator tree, a node takes a detached tree of its dominator; this is the groups of nodes before
export const DETACHED_TREE_GROUP = 1;
export const DUPLICATE_STRING_GROUP = 2;

export function createNodeGroups(snapshot: HeapSnapshot) {
    const { type: types, name: names, detachedness } = snapshot.nodes.columns;
    const groups = new Uint8Array(types.length);
    const { strings } = snapshot.duplicateStrings;
    const stringType = nodeTypeNames(snapshot.snapshot).indexOf('string');
    const duplicates = new Uint8Array(snapshot.strings.length);

    for (let i = 0; i < strings.length; i++) {
        duplicates[strings[i]] = 1;
    }

    for (let i = 0; i < types.length; i++) {
        if (types[i] === stringType && duplicates[names[i]] === 1) {
            groups[i] = DUPLICATE_STRING_GROUP;
        }
    }

    for (let i = 0; detachedness !== undefined && i < detachedness.length; i++) {
        if (detachedness[i] === DETACHED) {
            groups[i] |= DETACHED_TREE_GROUP;
        }
    }

    return groups;
}

// The indices of the largest values, accepted by a filter, the largest first. Values over the least of the kept
// ones are collected, and cut to the limit when they are twice as many
function largestIndices(values: ArrayLike<number>, limit: number, accept: (index: number) => boolean) {
    const byValue = (left: number, right: number) => values[right] - values[left];
    let indices: number[] = [];
    let least = 0;

    for (let i = 0; i < values.length; i++) {
        if (values[i] <= least || !accept(i)) {
            continue;
        }

        indices.push(i);

        if (indices.length === 2 * limit) {
            indices = indices.sort(byValue).slice(0, limit);
            least = values[indices[limit - 1]];
        }
    }

    return indices.sort(byValue).slice(0, limit);
}

function stringIndex(snapshot: HeapSnapshot, value: string) {
    for (let i = 0; i < snapshot.strings.length; i++) {
        if (snapshot.strings.get(i) === value) {
            return i;
        }
    }

    return -1;
}
