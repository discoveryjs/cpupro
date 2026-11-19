import type { HeapSnapshot } from './heap-snapshot.js';
import type { CpuProNode } from './types.js';
import { CallTree } from './computations/call-tree.js';
import {
    buildCallTreeArrays,
    firstNextFromParent,
    nestedFromNodesSubtree,
    nodesParentFromFirstNext,
    subtreeFromParent
} from './computations/build-trees.js';
import { DictionaryMetrics, TreeMetrics } from './computations/metrics.js';
import { computeMetrics, createDimensionMaps } from './computations/metrics.compute.js';
import { NO_PATH, type KeyPaths } from './heap-snapshot-graph.js';

// The dominator tree aggregated by classes: a node is a path of classes in the dominator tree, a chain of objects
// of one class is one step. A node's self metrics are the objects of its path (their count and self sizes), its total
// is the retained size of its objects; the total of a class counts its paths not nested in a path of the class, the
// memory freed with all its objects. Objects out of reach of the root aren't in the tree. The retaining paths of
// a class are the paths to its objects, the tree of their ancestors
// Classes stand for the entries of a dictionary, which the metrics of trees take
export type HeapSnapshotClassTree = {
    tree: CallTree<CpuProNode>;
    metrics: TreeMetrics<CpuProNode>;
    classMetrics: DictionaryMetrics<CpuProNode>;
    pathNodes: Uint32Array; // per path: its node of the tree
};

export function createClassTree(snapshot: HeapSnapshot, paths: KeyPaths, nodePaths: Uint32Array): HeapSnapshotClassTree {
    const classes = snapshot.classes as unknown as CpuProNode[];
    const selfSizes = snapshot.nodes.columns.self_size;
    const pathCount = paths.count;
    const { firstChild, nextSibling } = firstNextFromParent(paths.parents.subarray(0, pathCount));
    const { nodes: nodePathOrder, parent } = nodesParentFromFirstNext(firstChild, nextSibling);
    const pathNodes = new Uint32Array(pathCount);
    const nodes = new Uint32Array(pathCount);

    for (let i = 0; i < pathCount; i++) {
        const path = nodePathOrder[i];

        pathNodes[path] = i;
        nodes[i] = paths.keys[path];
    }

    const subtreeSize = subtreeFromParent(parent);
    const nested = nestedFromNodesSubtree(nodes, subtreeSize, classes.length);
    const tree = new CallTree(classes, nodes, parent, subtreeSize, nested);
    const counts = new Uint32Array(pathCount);
    const sizes = new Float64Array(pathCount);

    for (let i = 0; i < nodePaths.length; i++) {
        const path = nodePaths[i];

        if (path !== NO_PATH) {
            counts[pathNodes[path]]++;
            sizes[pathNodes[path]] += selfSizes[i];
        }
    }

    // a node of the tree is a sample of itself
    const sampleToNode = new Uint32Array(pathCount);

    for (let i = 0; i < pathCount; i++) {
        sampleToNode[i] = i;
    }

    const maps = createDimensionMaps({
        tree,
        sampleToNode
    });

    computeMetrics(counts, sizes, maps.treeMap, maps.dictMap);

    return {
        tree,
        metrics: new TreeMetrics(tree, sampleToNode, () => maps.treeMap),
        classMetrics: new DictionaryMetrics(classes, () => maps.dictMap),
        pathNodes
    };
}

// The retaining paths of a class: the paths of classes to its objects from the class up to the root, a path ending
// at the root or at an outer path of the class. A node takes the objects of the class whose paths pass it: their
// count, self sizes and retained sizes, the retained size of objects in others of the class counted once
export function classRetainingPaths(classTree: HeapSnapshotClassTree, nodeClass: number) {
    const { tree, metrics } = classTree;
    const { parent, nodes } = tree;
    // node 0 is the class, a chain of the ancestors of every path of the class goes under it
    const chainNodes = [nodeClass];
    const chainParents = [0];
    const chainPaths = [-1];

    for (const path of tree.selectNodes(nodeClass, true)) {
        let chainParent = 0;
        let node = path;

        while (node !== 0 && nodes[parent[node]] !== nodeClass) {
            node = parent[node];
            chainParents.push(chainParent);
            chainParent = chainNodes.push(nodes[node]) - 1;
            chainPaths.push(path);
        }
    }

    const rolled = buildCallTreeArrays({
        dictionary: tree.dictionary,
        parent: Uint32Array.from(chainParents),
        nodes: Uint32Array.from(chainNodes)
    });
    const pathsTree = new CallTree(tree.dictionary, rolled.nodes, rolled.parent, rolled.subtreeSize, rolled.nested);
    const counts = new Uint32Array(rolled.nodes.length);
    const selfValues = new Float64Array(rolled.nodes.length);
    const totalValues = new Float64Array(rolled.nodes.length);
    const add = (node: number, path: number) => {
        counts[node] += metrics.samplesCount[path];
        selfValues[node] += metrics.selfValues[path];

        // a path in an outer path of the class is in its retained size
        if (tree.nested[path] === 0) {
            totalValues[node] += metrics.selfValues[path] + metrics.nestedValues[path];
        }
    };

    for (const path of tree.selectNodes(nodeClass, true)) {
        add(0, path);
    }

    // a chain of a path takes the path once in a node, consecutive classes of a chain may make one node
    for (let i = 1; i < chainNodes.length; i++) {
        const node = rolled.sourceNodeMap[i];

        if (chainPaths[i - 1] !== chainPaths[i] || rolled.sourceNodeMap[i - 1] !== node) {
            add(node, chainPaths[i]);
        }
    }

    const nestedValues = new Float64Array(rolled.nodes.length);

    for (let i = 0; i < nestedValues.length; i++) {
        nestedValues[i] = totalValues[i] - selfValues[i];
    }

    const sampleToNode = new Uint32Array(0);
    const treeMap = {
        tree: pathsTree,
        sampleToNode,
        samplesCount: counts,
        selfValues,
        nestedValues
    };

    return {
        tree: pathsTree,
        metrics: new TreeMetrics(pathsTree, sampleToNode, () => treeMap)
    };
}
