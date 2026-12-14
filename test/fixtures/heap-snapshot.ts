import { decode } from '../../app/prepare/formats/heap-snapshot.js';

// Node and edge types of V8 by their indices
export const heapSnapshotNodeTypes = [
    'hidden',
    'array',
    'string',
    'object',
    'code',
    'closure',
    'regexp',
    'number',
    'native',
    'synthetic',
    'concatenated string',
    'sliced string',
    'symbol',
    'bigint',
    'object shape'
];
export const heapSnapshotEdgeTypes = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];

// A heap snapshot as V8 writes it without allocation tracking: a node of 6 values (type, name, id, self size, edge
// count, detachedness), an edge of 3 (type, name or index, the offset of its target in the nodes), names are indices
// of the strings
export function createHeapSnapshot(nodes: number[], edges: number[], strings: string[]) {
    return {
        snapshot: {
            meta: {
                node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
                node_types: [heapSnapshotNodeTypes, 'string', 'number', 'number', 'number', 'number'],
                edge_fields: ['type', 'name_or_index', 'to_node'],
                edge_types: [heapSnapshotEdgeTypes, 'string_or_number', 'node']
            },
            node_count: nodes.length / 6,
            edge_count: edges.length / 3,
            trace_function_count: 0
        },
        nodes,
        edges,
        strings
    };
}

// A heap snapshot decoded from the bytes of its JSON in one chunk, as a loaded file is
export function decodeHeapSnapshot(snapshot: object) {
    async function* bytes() {
        yield new TextEncoder().encode(JSON.stringify(snapshot));
    }

    return decode(bytes());
}
