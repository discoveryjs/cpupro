import type { V8CpuProfileNode, V8CpuProfileCallFrame, IProfileScriptsMap } from '../types';
import type { Dictionary } from '../dictionary';
import { findMaxId } from '../misc/utils';
import { getScriptOffsetFromLineColumn } from '../misc/script-function-resolution';

export class GeneratedNodes {
    dict: Dictionary;
    nodeIndexSeed: number;
    noSamplesNodeId: number;
    callFrames: number[];
    nodeParentId: number[];
    parentScriptOffsets: number[];

    constructor(dict: Dictionary, nodeIndexSeedStart: number = 0) {
        this.dict = dict;
        this.nodeIndexSeed = nodeIndexSeedStart;
        this.noSamplesNodeId = -1;
        this.callFrames = [];
        this.nodeParentId = [];
        this.parentScriptOffsets = [];
    }

    addNode(callFrameIndex: number, parentId: number, parentScriptOffset: number) {
        const index = this.nodeIndexSeed++;

        this.callFrames.push(callFrameIndex);
        this.nodeParentId.push(parentId);
        this.parentScriptOffsets.push(parentScriptOffset);

        return index;
    }

    get count() {
        return this.nodeParentId.length;
    }
}

export function createNodesCallFrameIndex(
    dict: Dictionary,
    nodes: V8CpuProfileNode<V8CpuProfileCallFrame | number>[],
    callFrameByIndex: Uint32Array,
    scriptsMap: IProfileScriptsMap,
    generatedNodes: GeneratedNodes | null = null
) {
    const generatedNodesCallFrames = generatedNodes?.callFrames || [];
    const callFrameByNodeIndex = new Uint32Array(nodes.length + generatedNodesCallFrames.length);

    // nodes
    for (let i = 0; i < nodes.length; i++) {
        const { callFrame } = nodes[i];
        const callFrameIndex = typeof callFrame === 'number'
            ? callFrameByIndex[callFrame]
            : dict.resolveCallFrameIndex(callFrame, scriptsMap, true);

        callFrameByNodeIndex[i] = callFrameIndex;
    }

    // generatedNodes
    callFrameByNodeIndex.set(generatedNodesCallFrames, nodes.length);

    return callFrameByNodeIndex;
}

export function createNodeIndexById(
    nodes: V8CpuProfileNode<V8CpuProfileCallFrame | number>[],
    generatedNodes: GeneratedNodes | null = null
) {
    const maxNodeId: number = findMaxId(nodes);
    const generatedNodesCount: number = generatedNodes?.count || 0;
    const nodeIndexById = new Int32Array(maxNodeId + 1 + generatedNodesCount).fill(-1);

    // nodes
    for (let i = 0; i < nodes.length; i++) {
        nodeIndexById[nodes[i].id] = i;
    }

    // generatedNodes
    for (let i = nodes.length, id = maxNodeId + 1; i < nodeIndexById.length; i++, id++) {
        nodeIndexById[id] = i;
    }

    return nodeIndexById;
}

export function createNodeParent(
    nodes: V8CpuProfileNode[] | V8CpuProfileNode<number>[],
    nodeIndexById: Int32Array,
    generatedNodes: GeneratedNodes | null = null
) {
    const generatedNodesParentId = generatedNodes?.nodeParentId || [];
    const nodeParent = new Uint32Array(nodes.length + generatedNodesParentId.length);

    // nodes give their children or their parent
    for (let i = 0; i < nodes.length; i++) {
        const { children } = nodes[i];

        if (Array.isArray(children) && children.length > 0) {
            for (const childId of children) {
                nodeParent[nodeIndexById[childId]] = i;
            }
        }
    }

    // A node's own parent takes precedence over the children of other nodes, so parents are set after children
    for (let i = 0; i < nodes.length; i++) {
        const { parent } = nodes[i];

        if (typeof parent === 'number' && nodeIndexById[parent] >= 0) {
            nodeParent[i] = nodeIndexById[parent];
        }
    }

    // generatedNodes.nodeParentId already resolved into node indices, just set them in place
    nodeParent.set(generatedNodesParentId, nodes.length);

    return nodeParent;
}

export function createNodeScriptOffsets(
    nodes: V8CpuProfileNode<V8CpuProfileCallFrame | number>[],
    nodeParent: Uint32Array,
    generatedNodes: GeneratedNodes | null = null,
    callFrameByNodeIndex: Uint32Array,
    dict: Dictionary
) {
    const generatedNodeScriptOffsets: number[] = generatedNodes?.parentScriptOffsets || [];
    const nodeScriptOffsets = new Int32Array(nodes.length + generatedNodeScriptOffsets.length).fill(-1);

    // nodes
    for (let i = 0; i < nodes.length; i++) {
        const {
            parentScriptOffset,
            parentLineNumber = -1,
            parentColumnNumber = -1
        } = nodes[i];

        if (typeof parentScriptOffset === 'number') {
            nodeScriptOffsets[i] = parentScriptOffset;
        } else if (parentLineNumber !== -1 && parentColumnNumber !== -1 && nodeParent[i] > 0) {
            const callFrame = dict.callFrames[callFrameByNodeIndex[nodeParent[i]]];
            const script = callFrame.script;
            let positionOffset = -1;

            if (script !== null) {
                // a call position is in the document of the script, its first line starts at the column offset
                const line = parentLineNumber - script.lineOffset;
                const column = line === 0
                    ? parentColumnNumber - script.columnOffset
                    : parentColumnNumber;

                positionOffset = getScriptOffsetFromLineColumn(script, line, column);
            }

            // V8 gives some calls without a position the start of their script. A position before the start
            // of the call frame is no position of it, and its location would give the call frame to every reader
            // of the position; the location of a call is resolved here, so profiles without sample positions
            // have their call sites located too
            const beforeCallFrame = positionOffset !== -1 && positionOffset < callFrame.start;

            if (!beforeCallFrame) {
                nodeScriptOffsets[i] = dict.resolveLocation(
                    callFrame,
                    null,
                    -1,
                    parentLineNumber,
                    parentColumnNumber,
                    true
                ).scriptOffset;
            }
        }
    }

    // generated nodes already have script offsets, just set them in place
    nodeScriptOffsets.set(generatedNodeScriptOffsets, nodes.length);

    return nodeScriptOffsets;
}
