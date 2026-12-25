import assert from 'node:assert/strict';
import { getHeapSnapshot } from 'node:v8';
import { gzipSync } from 'node:zlib';
import { test } from 'vitest';
import {
    decode,
    decodeHeapSnapshotChunks,
    decodeTraceHeapSnapshots,
    heapSnapshotColumns,
    type HeapSnapshotColumns,
    type HeapSnapshotTable,
    type V8HeapSnapshot
} from './heap-snapshot.js';
import { SLICE_SIZE } from './heap-snapshot.compute.js';
import type { HeapSnapshotStrings } from './heap-snapshot-strings.js';
import { createHeapSnapshot, heapSnapshotEdgeTypes, heapSnapshotNodeTypes } from '../../../test/fixtures/heap-snapshot.js';

type JsonSnapshot = Record<string, unknown> & {
    snapshot: V8HeapSnapshot['snapshot'];
    strings: string[];
};

// The fields of a section in the meta
const sectionFields: Record<string, string> = {
    nodes: 'node_fields',
    edges: 'edge_fields',
    trace_function_infos: 'trace_function_info_fields',
    samples: 'sample_fields',
    locations: 'location_fields',
    scopes: 'scope_fields',
    scope_context_vars: 'scope_context_var_fields',
    scope_uses: 'scope_use_fields'
};

// A snapshot of a root with two objects: the root holds both, the first holds the second by a weak edge
function currentLayout(): JsonSnapshot {
    return {
        snapshot: {
            meta: {
                node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
                node_types: [heapSnapshotNodeTypes, 'string', 'number', 'number', 'number', 'number'],
                edge_fields: ['type', 'name_or_index', 'to_node'],
                edge_types: [heapSnapshotEdgeTypes, 'string_or_number', 'node'],
                location_fields: ['object_index', 'script_id', 'script_object_index', 'line', 'column'],
                scope_fields: [
                    'script_node_index',
                    'scope_id',
                    'depth',
                    'scope_context_vars_count',
                    'scope_uses_count'
                ],
                scope_context_var_fields: ['name'],
                scope_use_fields: ['declaring_scope_id', 'slot_index']
            },
            node_count: 3,
            edge_count: 3,
            trace_function_count: 0,
            extra_native_bytes: 0
        },
        nodes: [
            9, 1, 1, 0, 2, 0,
            3, 2, 3, 32, 1, 0,
            3, 3, 5, 5000000000, 0, 2
        ],
        edges: [
            2, 4, 6,
            1, 0, 12,
            6, 4, 12
        ],
        trace_function_infos: [],
        trace_tree: [],
        samples: [],
        locations: [6, 7, 12, 10, 2],
        scopes: [12, -1, 0, 1, 0, 12, 3, 1, 0, 1],
        scope_context_vars: [5],
        scope_uses: [-2, 0],
        strings: ['<dummy>', '', 'Foo', 'a "quoted" \\ ] string', 'привет\n']
    };
}

// Allocation tracking adds trace node ids, trace function infos, the trace tree and samples; no scopes or script
// object indices yet
function trackingLayout(): JsonSnapshot {
    return {
        snapshot: {
            meta: {
                node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness'],
                node_types: [heapSnapshotNodeTypes, 'string', 'number', 'number', 'number', 'number', 'number'],
                edge_fields: ['type', 'name_or_index', 'to_node'],
                edge_types: [heapSnapshotEdgeTypes, 'string_or_number', 'node'],
                trace_function_info_fields: ['function_id', 'name', 'script_name', 'script_id', 'line', 'column'],
                trace_node_fields: ['id', 'function_info_index', 'count', 'size', 'children'],
                sample_fields: ['timestamp_us', 'last_assigned_id'],
                location_fields: ['object_index', 'script_id', 'line', 'column']
            },
            node_count: 2,
            edge_count: 1,
            trace_function_count: 1
        },
        nodes: [
            9, 1, 1, 0, 1, 0, 0,
            5, 2, 3, 64, 0, 2, 0
        ],
        edges: [
            2, 2, 7
        ],
        trace_function_infos: [0, 1, 2, 3, 4, 5],
        trace_tree: [1, 0, 0, 0, [2, 0, 1, 64, []]],
        samples: [0, 1, 5000000000, 3],
        locations: [7, 3, 0, 0],
        strings: ['<dummy>', '(root)', 'fn']
    };
}

// V8's form: sections in order, each after a new line
function serialize(snapshot: Record<string, unknown>) {
    const sections: string[] = [];

    for (const [name, value] of Object.entries(snapshot)) {
        sections.push(JSON.stringify(name) + ':' + JSON.stringify(value));
    }

    return '{' + sections.join(',\n') + '}';
}

function snapshotBytes(snapshot: Record<string, unknown>) {
    return new TextEncoder().encode(serialize(snapshot));
}

async function decodeBytes(bytes: Uint8Array, chunkSize: number) {
    async function* chunks() {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            yield bytes.slice(offset, offset + chunkSize);
        }
    }

    return decode(chunks());
}

// Every section of numbers described by the meta has the values of the JSON in columns by field, a node field
// the index of the node; the strings and other sections are as in the JSON. Columns are compared by values: their
// types are the decoder's choice
function assertDecoded(decoded: HeapSnapshotColumns, json: JsonSnapshot) {
    const meta = json.snapshot.meta;
    const fieldTypes: Record<string, (string | string[])[]> = {
        nodes: meta.node_types,
        edges: meta.edge_types
    };
    const { strings } = decoded;

    assert.deepEqual(decoded.snapshot, json.snapshot);

    // the strings of the standard form are taken as they are
    if (Array.isArray(strings)) {
        assert.deepEqual(strings, json.strings);
    } else {
        const table = strings as HeapSnapshotStrings;
        const decodedString = (_: unknown, index: number) => table.get(index);

        assert.deepEqual(table.values, json.strings);
        assert.deepEqual(Array.from({ length: table.length }, decodedString), json.strings);
    }

    for (const name of Object.keys(json)) {
        if (name === 'snapshot' || name === 'strings') {
            continue;
        }

        const fields = meta[sectionFields[name]] as string[] | undefined;

        if (fields === undefined) {
            assert.deepEqual(decoded[name], json[name], name);
            continue;
        }

        const types = fieldTypes[name] ?? [];
        const table = decoded[name] as HeapSnapshotTable;
        const values = json[name] as number[];
        const rowCount = values.length / fields.length;

        assert.equal(table.length, rowCount, name);

        for (let i = 0; i < fields.length; i++) {
            const divisor = types[i] === 'node' ? meta.node_fields.length : 1;
            const expected = new Float64Array(rowCount);

            for (let j = 0; j < rowCount; j++) {
                expected[j] = values[j * fields.length + i] / divisor;
            }

            assert.deepEqual(Float64Array.from(table.columns[fields[i]]), expected, `${name}.${fields[i]}`);
        }
    }
}

// The standard form of a snapshot with its sections of numbers as typed arrays: Int32Array for values in i32 range,
// Float64Array for others
function typedSections(json: JsonSnapshot) {
    const typed: Record<string, unknown> = { ...json };

    for (const name of Object.keys(sectionFields)) {
        const values = json[name] as number[] | undefined;
        const fields = json.snapshot.meta[sectionFields[name]];

        if (values === undefined || fields === undefined) {
            continue;
        }

        const inInt32Range = values.every(value => value >= -0x80000000 && value <= 0x7FFFFFFF);

        typed[name] = inInt32Range
            ? Int32Array.from(values)
            : Float64Array.from(values);
    }

    return typed as V8HeapSnapshot;
}

// The types of the columns of every section in the columns form, by section
function columnTypes(snapshot: HeapSnapshotColumns) {
    const types: Record<string, string[]> = {};
    const typeName = (column: ArrayLike<number>) => column.constructor.name;

    for (const name of Object.keys(sectionFields)) {
        const table = snapshot[name] as Partial<HeapSnapshotTable> | undefined;

        if (table?.columns !== undefined) {
            types[name] = Object.values(table.columns).map(typeName);
        }
    }

    return types;
}

test.each([
    { name: 'the current layout', layout: currentLayout },
    { name: 'the layout of allocation tracking', layout: trackingLayout }
])('sections of $name decode in chunks of any size', async row => {
    const json = row.layout();
    const bytes = snapshotBytes(json);
    const chunkSizes = [1, 2, 3, 5, 8, 13, bytes.length];

    for (let i = 0; i < chunkSizes.length; i++) {
        assertDecoded(await decodeBytes(bytes, chunkSizes[i]), json);
    }
});

// A column of negative integers in i32 range is Int32Array, as V8 writes scope ids and element indices
test('column types: bytes of enumerations, Int32Array of negatives in i32 range, Float64Array beyond', async () => {
    const json = currentLayout();

    json.scope_uses = [-2, 0, -3, 3000000000];

    const decoded = await decodeBytes(snapshotBytes(json), 7);
    const tracking = await decodeBytes(snapshotBytes(trackingLayout()), 7);
    const scopes = decoded.scopes as HeapSnapshotTable;
    const scopeUses = decoded.scope_uses as HeapSnapshotTable;
    const samples = tracking.samples as HeapSnapshotTable;

    assert.deepEqual(decoded.nodes.columns.self_size, new Float64Array([0, 32, 5000000000]));
    assert.deepEqual(decoded.nodes.columns.type, new Uint8Array([9, 3, 3]));
    assert.deepEqual(decoded.edges.columns.to_node, new Uint32Array([1, 2, 2]));
    assert.deepEqual(scopes.columns.scope_id, new Int32Array([-1, 3]));
    assert.deepEqual(scopeUses.columns.declaring_scope_id, new Int32Array([-2, -3]));
    assert.deepEqual(scopeUses.columns.slot_index, new Uint32Array([0, 3000000000]));
    assert.deepEqual(samples.columns.timestamp_us, new Float64Array([0, 5000000000]));
});

test('values may be separated by white space, as older V8 versions wrote nodes by lines', async () => {
    const json = currentLayout();
    const text = serialize(json).replace('"nodes":[9,1,1,0,2,0,', '"nodes":[9,1,1,0,2,0\n,');

    assertDecoded(await decodeBytes(new TextEncoder().encode(text), 4), json);
});

test('a section longer than a slice of the scan', async () => {
    const json = trackingLayout();
    const nodeCount = Math.ceil(SLICE_SIZE / 10);
    const nodes: number[] = [];

    for (let i = 0; i < nodeCount; i++) {
        nodes.push(3, 2, 2 * i + 1, i, 0, 0, i % 2);
    }

    json.snapshot.node_count = nodeCount;
    json.nodes = nodes;
    json.edges = [];
    json.snapshot.edge_count = 0;

    const bytes = snapshotBytes(json);

    assertDecoded(await decodeBytes(bytes, bytes.length), json);
    assertDecoded(await decodeBytes(bytes, 100003), json);
});

test('a snapshot of the running V8 matches its JSON, in both forms', async () => {
    const chunks: Uint8Array[] = [];

    for await (const chunk of getHeapSnapshot()) {
        chunks.push(chunk);
    }

    const bytes = Buffer.concat(chunks);
    const text = bytes.toString();
    const json = JSON.parse(text) as JsonSnapshot;

    assertDecoded(await decodeBytes(bytes, 65536), json);
    // a parse of its own, as the expected values are read from the JSON
    assertDecoded(heapSnapshotColumns(JSON.parse(text)), json);
});

// The standard form, sections of numbers in a row as arrays or typed arrays and the strings as an array, takes
// the columns the parser decodes, of the same types
test.each([
    { name: 'the current layout', layout: currentLayout },
    { name: 'the layout of allocation tracking', layout: trackingLayout }
])('sections of $name in the standard form take the columns form', async row => {
    const json = row.layout();
    const decodedTypes = columnTypes(await decodeBytes(snapshotBytes(json), 64));
    const standardForms = [
        row.layout() as V8HeapSnapshot,
        typedSections(row.layout())
    ];

    for (let i = 0; i < standardForms.length; i++) {
        const columns = heapSnapshotColumns(standardForms[i]);

        assertDecoded(columns, json);
        assert.deepEqual(columnTypes(columns), decodedTypes);
    }
});

// A converter writes a snapshot of trace metadata in the standard form in the columns form, with its strings
test('a heap snapshot of trace metadata in the standard form is converted to the columns form', async () => {
    const json = currentLayout();
    const entry: Record<string, unknown> = { isolate: 'main', heapSnapshot: currentLayout() };
    const errors = await decodeTraceHeapSnapshots({ metadata: { heapSnapshots: [entry] } });
    const converted = entry.heapSnapshot as HeapSnapshotColumns;
    const decoded = await decodeBytes(snapshotBytes(json), 64);

    assert.deepEqual(errors, []);
    assert.deepEqual(converted.nodes, decoded.nodes);
    assert.deepEqual(converted.strings, json.strings);
});

test('an incomplete snapshot is rejected', async () => {
    const bytes = snapshotBytes(currentLayout());

    await assert.rejects(decodeBytes(bytes.subarray(0, bytes.length - 1), 16), /incomplete/);
    await assert.rejects(
        decodeBytes(snapshotBytes({ ...currentLayout(), edges: [2, 4, 6] }), 16),
        /"edges" has 3 values/
    );
});

// Chunks of an encoded snapshot are whole base64 texts of parts of one gzip stream; the snapshot is the one of
// the stream's JSON
test('a heap snapshot decoded from base64 chunks of one gzip stream', async () => {
    const snapshot = createHeapSnapshot([9, 1, 1, 0, 1, 0, 3, 2, 7, 16, 0, 0], [2, 2, 6], ['<dummy>', '', 'Foo']);
    const compressed = gzipSync(JSON.stringify(snapshot));
    const third = Math.ceil(compressed.length / 3);
    const chunkOf = (i: number) => compressed.subarray(i * third, (i + 1) * third).toString('base64');
    const decoded = await decodeHeapSnapshotChunks([0, 1, 2].map(chunkOf), 'gzip+base64');
    const fooString = decoded.nodes.columns.name[1] as number;

    assert.deepEqual(Array.from(decoded.nodes.columns.id), [1, 7]);
    assert.equal(decoded.strings.get(fooString), 'Foo');
});
