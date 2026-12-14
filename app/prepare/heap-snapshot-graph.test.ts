import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
    NO_NODE,
    computeDominatorTree,
    computeFirstEdges,
    computeRetainers,
    computeShortestPaths,
    edgeOwner,
    inheritValues,
    KeyPaths,
    NO_PATH
} from './heap-snapshot-graph.js';
import { sequence } from '../../test/helpers/values.js';

const WEAK = 6;
const STRONG = 2;
const UNHELD = 0;

// A graph by the targets of every node's edges, each edge strong unless listed as weak by [source, target]
function createGraph(targets: number[][], weak: [number, number][] = []) {
    const weakEdges = new Set<string>();
    const edgeCounts: number[] = [];
    const toNodes: number[] = [];
    const edgeTypes: number[] = [];

    for (let i = 0; i < weak.length; i++) {
        weakEdges.add(weak[i][0] + '-' + weak[i][1]);
    }

    for (let i = 0; i < targets.length; i++) {
        edgeCounts.push(targets[i].length);

        for (let j = 0; j < targets[i].length; j++) {
            const edgeType = weakEdges.has(i + '-' + targets[i][j])
                ? WEAK
                : STRONG;

            toNodes.push(targets[i][j]);
            edgeTypes.push(edgeType);
        }
    }

    return {
        firstEdges: computeFirstEdges(edgeCounts, targets.length),
        toNodes: new Uint32Array(toNodes),
        edgeTypes: new Uint8Array(edgeTypes)
    };
}

// Nodes reached from the root by strong edges, not through the removed node; removing the root reaches none
function reachable(targets: number[][], edgeTypes: Uint8Array, firstEdges: Uint32Array, removed: number) {
    const seen = new Uint8Array(targets.length);
    const stack: number[] = [];

    if (removed !== 0) {
        seen[0] = 1;
        stack.push(0);
    }

    while (stack.length > 0) {
        const node = stack.pop()!;

        for (let i = 0; i < targets[node].length; i++) {
            const target = targets[node][i];
            const strong = edgeTypes[firstEdges[node] + i] !== WEAK;

            if (strong && target !== removed && seen[target] === 0) {
                seen[target] = 1;
                stack.push(target);
            }
        }
    }

    return seen;
}

// The immediate dominator by definition: of the nodes that cut a node off the root when removed, the one every other
// of them dominates, which is the one with the most dominators of its own
function dominatorsByDefinition(targets: number[][], edgeTypes: Uint8Array, firstEdges: Uint32Array) {
    const nodeCount = targets.length;
    const reached = reachable(targets, edgeTypes, firstEdges, -1);
    const dominatorSets: number[][] = [];
    const dominators: number[] = [];

    for (let i = 0; i < nodeCount; i++) {
        dominatorSets.push([]);
    }

    for (let i = 0; i < nodeCount; i++) {
        const reachedWithout = reachable(targets, edgeTypes, firstEdges, i);

        for (let j = 0; j < nodeCount; j++) {
            if (j !== i && reached[j] === 1 && reachedWithout[j] === 0) {
                dominatorSets[j].push(i);
            }
        }
    }

    for (let i = 0; i < nodeCount; i++) {
        const set = dominatorSets[i];
        let immediate = set[0];

        if (i === 0 || reached[i] === 0) {
            dominators.push(NO_NODE);
            continue;
        }

        for (let j = 1; j < set.length; j++) {
            if (dominatorSets[set[j]].length > dominatorSets[immediate].length) {
                immediate = set[j];
            }
        }

        dominators.push(immediate);
    }

    return dominators;
}

// A random graph; an even one starts with a chain of nodes with a single strong successor each, as the root
// of a snapshot often does, which bounds the semidominators of the nodes after it. Nodes have self sizes, holders of
// their own (the root and a third of other nodes), groups of their own (a fifth of nodes of an inherited group 1,
// a fifth of another group 2) and keys of three values, so chains of a key are common
function randomGraph(random: (max: number) => number, graph: number) {
    const nodeCount = 4 + random(40);
    const chainLength = graph % 2 === 0
        ? 1 + random(3)
        : 0;
    const targets: number[][] = [];
    const weak: [number, number][] = [];
    const selfSizes: number[] = [];
    const ownHolders: number[] = [];
    const ownGroups: number[] = [];
    const keys: number[] = [];

    for (let i = 0; i < chainLength; i++) {
        targets.push([i + 1]);

        // a weak edge leaves the chain a chain of strong edges
        if (random(2) === 0) {
            targets[i].push(random(nodeCount));
            weak.push([i, targets[i][1]]);
        }
    }

    for (let i = chainLength; i < nodeCount; i++) {
        const edgeCount = random(4);

        targets.push([]);

        for (let j = 0; j < edgeCount; j++) {
            const target = random(nodeCount);

            targets[i].push(target);

            if (random(5) === 0) {
                weak.push([i, target]);
            }
        }
    }

    for (let i = 0; i < nodeCount; i++) {
        selfSizes.push(1 + random(100));
    }

    for (let i = 0; i < nodeCount; i++) {
        const held = i === 0 || random(3) === 0;
        const holder = held
            ? i + 1
            : UNHELD;

        ownHolders.push(holder);
    }

    for (let i = 0; i < nodeCount; i++) {
        let group = 0;

        if (random(5) === 0) {
            group |= 1;
        }

        if (random(5) === 0) {
            group |= 2;
        }

        ownGroups.push(group);
    }

    for (let i = 0; i < nodeCount; i++) {
        keys.push(random(3));
    }

    return {
        name: `graph ${graph}`,
        ...createGraph(targets, weak),
        targets,
        selfSizes,
        ownHolders,
        ownGroups,
        keys
    };
}

type RandomGraph = ReturnType<typeof randomGraph>;

function randomGraphs() {
    const random = sequence(7);
    const graphs: RandomGraph[] = [];

    for (let graph = 0; graph < 60; graph++) {
        graphs.push(randomGraph(random, graph));
    }

    return graphs;
}

// The values a graph's nodes inherit along their dominators, before inheriting
function inheritedValuesOf(graph: RandomGraph) {
    return {
        holders: new Uint32Array(graph.ownHolders),
        unheld: UNHELD,
        groups: new Uint8Array(graph.ownGroups),
        inheritedGroup: 1,
        keys: graph.keys,
        paths: new KeyPaths(graph.keys[0]),
        nodePaths: new Uint32Array(graph.targets.length).fill(NO_PATH)
    };
}

// The keys of a node's path from the root, or null for a node without a path
function pathKeys(values: ReturnType<typeof inheritedValuesOf>, node: number) {
    const { paths, nodePaths } = values;
    const keys: number[] = [];

    if (nodePaths[node] === NO_PATH) {
        return null;
    }

    for (let path = nodePaths[node]; path !== 0; path = paths.parents[path]) {
        keys.unshift(paths.keys[path]);
    }

    return [paths.keys[0], ...keys];
}

test('first edges of nodes and retainers of nodes in the order of their owners', () => {
    const { firstEdges, toNodes } = createGraph([[1, 2], [2], [1, 0], []]);
    const { firstRetainers, retainerEdges } = computeRetainers(toNodes, 4);

    assert.deepEqual(firstEdges, new Uint32Array([0, 2, 3, 5, 5]));
    assert.deepEqual(firstRetainers, new Uint32Array([0, 1, 3, 5, 5]));
    assert.deepEqual(retainerEdges, new Uint32Array([4, 0, 3, 1, 2]));
    const owner = (edge: number) => edgeOwner(firstEdges, edge);

    assert.deepEqual([0, 1, 2, 3, 4].map(owner), [0, 0, 1, 2, 2]);
});

// 0 → 1, 2; 1, 2 → 3 (a diamond); 3 → 4; 0 ⇢ 5 weak, 4 → 5; 6 out of reach holds 4
test('the dominator tree takes strong edges, nodes out of reach retain themselves', () => {
    const { firstEdges, toNodes, edgeTypes } = createGraph(
        [[1, 2, 5], [3], [3], [4], [5], [], [4]],
        [[0, 5]]
    );
    const selfSizes = [1, 2, 4, 8, 16, 32, 64];
    const { dominators, retainedSizes } = computeDominatorTree(firstEdges, toNodes, edgeTypes, WEAK, selfSizes);

    assert.deepEqual(dominators, new Uint32Array([NO_NODE, 0, 0, 0, 3, 4, NO_NODE]));
    assert.deepEqual(retainedSizes, new Float64Array([63, 2, 4, 56, 48, 32, 64]));
    assert.deepEqual(
        computeShortestPaths(firstEdges, toNodes, edgeTypes, WEAK, new Uint32Array(7), 1).distances,
        new Uint32Array([0, 1, 1, 2, 3, 4, NO_NODE])
    );
});

test('the dominator tree of random graphs is the one by definition, a node retains the nodes it dominates', () => {
    const graphs = randomGraphs();

    for (let i = 0; i < graphs.length; i++) {
        const { name, targets, firstEdges, toNodes, edgeTypes, selfSizes } = graphs[i];
        const nodeCount = targets.length;
        const { dominators, retainedSizes } = computeDominatorTree(firstEdges, toNodes, edgeTypes, WEAK, selfSizes);
        const expected = dominatorsByDefinition(targets, edgeTypes, firstEdges);
        const expectedRetained = new Float64Array(nodeCount);

        // every node adds its self size to itself and to each of its dominators
        for (let j = 0; j < nodeCount; j++) {
            for (let node = j; node !== NO_NODE; node = expected[node]) {
                expectedRetained[node] += selfSizes[j];
            }
        }

        assert.deepEqual(Array.from(dominators), expected, name);
        assert.deepEqual(retainedSizes, expectedRetained, name);
    }
});

// A node's holder is the holder of its nearest held dominator, itself included; it's of the inherited group when
// a dominator is, and keeps the other group of its own; its path is the keys of its dominators and its own, a key
// repeated in a row once. Values are inherited as the dominator tree is computed, or by given dominators
test('holders, groups and paths of nodes of random graphs are inherited along their dominators', () => {
    const graphs = randomGraphs();

    for (let i = 0; i < graphs.length; i++) {
        const graph = graphs[i];
        const { name, targets, firstEdges, toNodes, edgeTypes, selfSizes, ownHolders, ownGroups, keys } = graph;
        const inherited = inheritedValuesOf(graph);
        const byGivenDominators = inheritedValuesOf(graph);
        const { dominators } = computeDominatorTree(firstEdges, toNodes, edgeTypes, WEAK, selfSizes, inherited);
        const expected = dominatorsByDefinition(targets, edgeTypes, firstEdges);

        inheritValues(dominators, byGivenDominators);

        for (let node = 0; node < targets.length; node++) {
            const reached = node === 0 || expected[node] !== NO_NODE;
            let holder = node;
            let group = ownGroups[node];
            let path: number[] | null = null;

            while (ownHolders[holder] === UNHELD && expected[holder] !== NO_NODE) {
                holder = expected[holder];
            }

            for (let dominator = expected[node]; dominator !== NO_NODE; dominator = expected[dominator]) {
                group |= ownGroups[dominator] & 1;
            }

            if (reached) {
                path = [];

                for (let pathNode = node; pathNode !== NO_NODE; pathNode = expected[pathNode]) {
                    if (path[0] !== keys[pathNode]) {
                        path.unshift(keys[pathNode]);
                    }
                }
            }

            assert.equal(inherited.holders[node], ownHolders[holder], `${name}, holder of node ${node}`);
            assert.equal(inherited.groups[node], group, `${name}, groups of node ${node}`);
            assert.deepEqual(pathKeys(inherited, node), path, `${name}, path of node ${node}`);
            assert.deepEqual(
                pathKeys(byGivenDominators, node),
                path,
                `${name}, path of node ${node} by given dominators`
            );
        }

        assert.deepEqual(byGivenDominators.holders, inherited.holders, `${name}, holders by given dominators`);
        assert.deepEqual(byGivenDominators.groups, inherited.groups, `${name}, groups by given dominators`);
    }
});

// A node is via the holder of its nearest node held by a function (a holder from 2 on, the root's is 1) on its
// shortest path from the root, the path of the first edges reaching nodes in a breadth-first order; holders via
// shortest paths come with the distances
test('holders via shortest paths of nodes of random graphs come with their distances', () => {
    const graphs = randomGraphs();

    for (let i = 0; i < graphs.length; i++) {
        const graph = graphs[i];
        const { name, targets, firstEdges, toNodes, edgeTypes, selfSizes } = graph;
        const nodeCount = targets.length;
        const inherited = inheritedValuesOf(graph);

        computeDominatorTree(firstEdges, toNodes, edgeTypes, WEAK, selfSizes, inherited);

        const { distances, viaHolders } = computeShortestPaths(firstEdges, toNodes, edgeTypes, WEAK, inherited.holders, 2);
        const parents = new Array(nodeCount).fill(-1);
        const queue = [0];

        parents[0] = 0;

        for (let q = 0; q < queue.length; q++) {
            const node = queue[q];

            for (let j = 0; j < targets[node].length; j++) {
                const target = targets[node][j];

                if (edgeTypes[firstEdges[node] + j] !== WEAK && parents[target] === -1) {
                    parents[target] = node;
                    queue.push(target);
                }
            }
        }

        for (let node = 0; node < nodeCount; node++) {
            const reached = parents[node] !== -1;
            let via = node;
            let distance = 0;

            while (via !== 0 && parents[via] !== -1 && inherited.holders[via] < 2) {
                via = parents[via];
            }

            for (let path = node; path !== 0 && parents[path] !== -1; path = parents[path]) {
                distance++;
            }

            const expectedDistance = reached
                ? distance
                : NO_NODE;

            assert.equal(distances[node], expectedDistance, `${name}, distance of node ${node}`);
            assert.equal(viaHolders[node], inherited.holders[via], `${name}, via holder of node ${node}`);
        }
    }
});
