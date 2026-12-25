import { getIterableFromStream, getReadableStreamFromSource } from '@discoveryjs/discovery/lib/core/utils/web-stream.js';
import type { Diagnose } from '../diagnostics.js';
import { HeapSnapshotStringArray, HeapSnapshotStrings, type HeapSnapshotStringTable } from './heap-snapshot-strings.js';
import {
    createSliceBuffer,
    scanApiOf,
    SLICE_SIZE,
    STATE_COUNT,
    STATE_EXCEPTION_COUNT,
    STATE_OUT_OF_RANGE,
    STATE_SIZE,
    STATE_STRING_COUNT,
    type ScanApi,
    type SliceBuffer
} from './heap-snapshot.compute.js';

// A heap snapshot as V8 writes it (HeapSnapshotJSONSerializer): an object of sections. The meta describes the
// records of a section of numbers by their fields; fields and sections differ between V8 versions.
// A snapshot comes in the standard form, V8's sections with the values of a section of numbers in a row
// (an array of numbers or a typed array) and the strings as an array, or in the columns form the parser decodes
// and a converter derives from the standard one (heapSnapshotColumns): a table of columns per section of numbers.
// The parser keeps the strings as the bytes of their section, the standard form as an array
export type V8HeapSnapshotMeta = {
    node_fields: string[];
    node_types: (string | string[])[];
    edge_fields: string[];
    edge_types: (string | string[])[];
    [fields: string]: (string | string[])[];
};
export type V8HeapSnapshot = {
    snapshot: {
        meta: V8HeapSnapshotMeta;
        node_count: number;
        edge_count: number;
        trace_function_count: number;
        extra_native_bytes?: number;
    };
    nodes: HeapSnapshotTable | HeapSnapshotVector;
    edges: HeapSnapshotTable | HeapSnapshotVector;
    strings: string[] | HeapSnapshotStrings | HeapSnapshotStringBytes;
    // The other sections the meta describes (trace_function_infos, samples, locations, scopes, ...),
    // and the parsed JSON of the rest (trace_tree)
    [section: string]: unknown;
};
export type HeapSnapshotColumns = {
    snapshot: V8HeapSnapshot['snapshot'];
    nodes: HeapSnapshotTable;
    edges: HeapSnapshotTable;
    strings: string[] | HeapSnapshotStrings | HeapSnapshotStringBytes;
    [section: string]: unknown;
};
// The values of a section's records in a row, as V8 writes them; a field of the "node" type holds the offset
// of the node's fields in the nodes section
export type HeapSnapshotVector = ArrayLike<number>;
// A column per field of the records of a section. A field of an enumeration type takes a byte; a value out of
// u32 range makes its column Int32Array while its values are integers of i32 range (V8 writes some ids and indices
// negative), Float64Array otherwise. A field of the "node" type holds the index of a node, V8 writes the offset
// of the node's fields in the nodes section
export type HeapSnapshotColumn = Uint8Array | Uint32Array | Int32Array | Float64Array;
export type HeapSnapshotTable = {
    length: number;
    columns: Record<string, HeapSnapshotColumn>;
};

// A heap snapshot of a session: the sections of a decoded snapshot, the decoded object isn't kept
export type UniformHeapSnapshot = {
    snapshot: V8HeapSnapshot['snapshot'];
    nodes: HeapSnapshotTable;
    edges: HeapSnapshotTable;
    strings: HeapSnapshotStringTable;
    sections: Record<string, unknown>; // the other sections, e.g. locations, samples, scopes, trace_tree
    isolate: string | null; // the isolate of the snapshot's thread, as V8 events of a trace name it
    targets: HeapSnapshotTarget[]; // the DevTools targets of the isolate, e.g. a frame or a worker
};

// A heap snapshot of trace metadata still encoded, as a recorder writes it: it takes the thread of its isolate as
// a decoded one does, and is decoded once the trace is processed (decodeHeapSnapshot)
export type EncodedHeapSnapshot = {
    isolate: string;
    targets: HeapSnapshotTarget[];
    encoding: HeapSnapshotEncoding;
    chunks: string[];
};

// A DevTools target of a snapshot's isolate
export type HeapSnapshotTarget = {
    id?: string;
    type?: string;
    name?: string;
    url?: string;
};

// The encodings of heap snapshots of trace metadata: the JSON of a snapshot compressed by gzip, in base64 chunks
// of one gzip stream
export type HeapSnapshotEncoding = 'gzip+base64';

// A heap snapshot of a trace's metadata, of the isolate its V8 events name, with the DevTools targets of the isolate:
// encoded as a recorder writes it, or the snapshot itself in either form, as a trace converted to typed arrays
// (jsonxl) gives it; a trace is converted by decodeTraceHeapSnapshots()
export type MetadataHeapSnapshot = {
    isolate: string;
    targets?: HeapSnapshotTarget[];
    heapSnapshot?: V8HeapSnapshot;
    encoding?: HeapSnapshotEncoding;
    chunks?: string[];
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

const textDecoder = new TextDecoder();

// A snapshot in the standard form or in the columns form
export function isHeapSnapshot(data: unknown): data is V8HeapSnapshot {
    const maybe = data as Partial<V8HeapSnapshot> | null;

    return (
        maybe?.snapshot?.meta !== undefined &&
        isSection(maybe.nodes) &&
        isSection(maybe.edges)
    );
}

function isSection(section: unknown) {
    return (
        isVector(section) ||
        (section as Partial<HeapSnapshotTable> | undefined)?.columns !== undefined
    );
}

function isVector(section: unknown): section is HeapSnapshotVector {
    return Array.isArray(section) || (ArrayBuffer.isView(section) && !(section instanceof DataView));
}

// The columns form of a snapshot: a section of numbers in a row is split into columns by its fields, as the parser
// splits it. Sections in the columns form and the strings are taken as they are.
// PERF: A snapshot of tens of millions of objects takes about a second to split, a converted trace in the columns
// form takes none
export function heapSnapshotColumns(data: V8HeapSnapshot): HeapSnapshotColumns {
    const { meta } = data.snapshot;
    const result: Record<string, unknown> = { ...data };

    for (const name of Object.keys(sectionFields)) {
        const section = data[name];
        const fields = meta[sectionFields[name]] as string[] | undefined;

        if (fields !== undefined && isVector(section)) {
            result[name] = tableOfVector(name, section, fields, sectionTypes(meta, name), meta.node_fields.length);
        }
    }

    return result as HeapSnapshotColumns;
}

// Nodes and edges have the types of their fields in the meta
function sectionTypes(meta: V8HeapSnapshotMeta, name: string) {
    const types: Record<string, (string | string[])[]> = {
        nodes: meta.node_types,
        edges: meta.edge_types
    };

    return types[name] ?? null;
}

function tableOfVector(
    name: string,
    values: HeapSnapshotVector,
    fields: string[],
    types: (string | string[])[] | null,
    nodeFieldCount: number
): HeapSnapshotTable {
    const fieldCount = fields.length;
    const length = values.length / fieldCount;
    const columns: Record<string, HeapSnapshotColumn> = {};

    if (!Number.isInteger(length)) {
        throw new Error(`Heap snapshot section "${name}" has ${values.length} values for ${fieldCount} fields`);
    }

    for (let i = 0; i < fieldCount; i++) {
        const type = types?.[i] ?? null;
        const divisor = type === 'node'
            ? nodeFieldCount
            : 1;

        columns[fields[i]] = columnOfVector(values, i, fieldCount, length, type, divisor);
    }

    return {
        length,
        columns
    };
}

// A field's values of a section in a row; a value its column can't hold widens the column
function columnOfVector(
    values: HeapSnapshotVector,
    field: number,
    fieldCount: number,
    length: number,
    type: string | string[] | null,
    divisor: number
): HeapSnapshotColumn {
    let column: HeapSnapshotColumn = createColumn(length, type);
    let row = copyField(values, field, fieldCount, divisor, column, 0);

    while (row < length) {
        column = widenColumn(column, row, [values[row * fieldCount + field] / divisor]);
        row = copyField(values, field, fieldCount, divisor, column, row);
    }

    return column;
}

// The values of a field from a row on, up to the first value out of the column's range: returns its row. A field
// of the "node" type takes the index of a node, its offset divided by the divisor
function copyField(
    values: HeapSnapshotVector,
    field: number,
    fieldCount: number,
    divisor: number,
    column: HeapSnapshotColumn,
    row: number
) {
    const length = column.length;
    const [min, max] = columnRange(column);

    for (let i = row, j = row * fieldCount + field; i < length; i++, j += fieldCount) {
        const value = values[j] / divisor;

        if (value < min || value > max || Math.floor(value) !== value) {
            return i;
        }

        column[i] = value;
    }

    return length;
}

// The integers a column holds; Float64Array holds any value
function columnRange(column: HeapSnapshotColumn) {
    if (column instanceof Uint8Array) {
        return [0, 0xFF];
    }

    if (column instanceof Uint32Array) {
        return [0, 0xFFFFFFFF];
    }

    if (column instanceof Int32Array) {
        return [-0x80000000, 0x7FFFFFFF];
    }

    return [-Infinity, Infinity];
}

// A column for values out of its range, which takes its first count values: Int32Array while they and the values
// are integers of i32 range, Float64Array otherwise
function widenColumn(column: HeapSnapshotColumn, count: number, values: ArrayLike<number>) {
    const taken = column.subarray(0, count);
    const signed = !(column instanceof Float64Array) && isInt32Range(taken) && isInt32Range(values);
    const wide = signed
        ? new Int32Array(column.length)
        : new Float64Array(column.length);

    wide.set(taken);

    return wide;
}

function isInt32Range(values: ArrayLike<number>) {
    for (let i = 0; i < values.length; i++) {
        if ((values[i] | 0) !== values[i]) {
            return false;
        }
    }

    return true;
}

// The strings of a snapshot written with typed arrays (jsonxl): the bytes of the strings section and the offsets
// of the strings, the fields of HeapSnapshotStrings, which decodes a string when it's taken
export type HeapSnapshotStringBytes = {
    bytes: Uint8Array;
    starts: Uint32Array;
};

function heapSnapshotStringTable(strings: HeapSnapshotColumns['strings']): HeapSnapshotStringTable {
    if (Array.isArray(strings)) {
        return new HeapSnapshotStringArray(strings);
    }

    if (strings instanceof HeapSnapshotStrings) {
        return strings;
    }

    return new HeapSnapshotStrings(strings.bytes, strings.starts);
}

export function extractFromHeapSnapshot(data: V8HeapSnapshot): UniformHeapSnapshot {
    const { snapshot, nodes, edges, strings, ...sections } = heapSnapshotColumns(data);

    return {
        snapshot,
        nodes,
        edges,
        strings: heapSnapshotStringTable(strings),
        sections,
        isolate: null,
        targets: []
    };
}

// The heap snapshots of a trace object's metadata, each of an isolate: a snapshot given decoded is normalized,
// a snapshot still encoded, of a trace not converted, is decoded once the trace is processed
export function extractTraceHeapSnapshots(data: unknown, diagnose: Diagnose) {
    const { metadata } = data as { metadata?: { heapSnapshots?: unknown } };
    const metadataSnapshots: Partial<MetadataHeapSnapshot>[] = Array.isArray(metadata?.heapSnapshots)
        ? metadata.heapSnapshots
        : [];
    const result: (UniformHeapSnapshot | EncodedHeapSnapshot)[] = [];

    for (const entry of metadataSnapshots) {
        const { isolate, heapSnapshot, encoding, chunks } = entry;
        const targets = entry.targets ?? [];

        if (typeof isolate !== 'string') {
            diagnose('warn', 'Ignored a heap snapshot of trace metadata of no isolate');
        } else if (isHeapSnapshot(heapSnapshot)) {
            result.push({
                ...extractFromHeapSnapshot(heapSnapshot),
                isolate,
                targets
            });
        } else if (encoding !== undefined && Array.isArray(chunks)) {
            result.push({ isolate, targets, encoding, chunks });
        } else {
            diagnose('warn', 'Ignored a heap snapshot of trace metadata of no snapshot or chunks', { isolate });
        }
    }

    return result;
}

export function isEncodedHeapSnapshot(heapSnapshot: UniformHeapSnapshot | EncodedHeapSnapshot): heapSnapshot is EncodedHeapSnapshot {
    return 'chunks' in heapSnapshot;
}

// An encoded snapshot of a session decoded and normalized. A snapshot whose chunks fail to decode is null,
// with a diagnostic
export async function decodeHeapSnapshot(heapSnapshot: EncodedHeapSnapshot, diagnose: Diagnose) {
    const { isolate, targets, encoding, chunks } = heapSnapshot;

    try {
        const decoded = await decodeHeapSnapshotChunks(chunks, encoding);

        return {
            ...extractFromHeapSnapshot(decoded),
            isolate,
            targets
        };
    } catch (error) {
        diagnose('warn', 'Ignored a heap snapshot of trace metadata that failed to decode', { isolate, error: String(error) });

        return null;
    }
}

// The chunks of an encoded snapshot, each whole, as base64 strings. They are decoded one at a time into one gzip
// stream, and the snapshot is decoded from the stream as it's inflated, so neither the compressed nor the JSON form
// of the snapshot is held whole
export function decodeHeapSnapshotChunks(chunks: string[], encoding: HeapSnapshotEncoding): Promise<HeapSnapshotColumns> {
    if (encoding !== 'gzip+base64') {
        return Promise.reject(new Error(`Unknown encoding of a heap snapshot: ${encoding}`));
    }

    const json = (getReadableStreamFromSource(chunks) as unknown as ReadableStream<string>)
        .pipeThrough(new TransformStream<string, Uint8Array>({
            transform(chunk, controller) {
                controller.enqueue(bytesOfBase64(chunk));
            }
        }))
        .pipeThrough(new DecompressionStream('gzip'));

    return decode(getIterableFromStream(json as ReadableStream<Uint8Array>));
}

function bytesOfBase64(base64: string) {
    return (Uint8Array as unknown as { fromBase64(base64: string): Uint8Array }).fromBase64(base64);
}

// Converts the heap snapshots of a trace object's metadata into the columns form, as a trace written with typed arrays
// (jsonxl) gives them: an encoded entry takes its decoded snapshot in place of its encoding and chunks, the strings
// as their bytes and offsets; a snapshot in the standard form takes its columns form, with its strings. Snapshots are
// converted one at a time; an entry whose chunks fail to decode keeps them, and its error is given
export async function decodeTraceHeapSnapshots(data: unknown) {
    const { metadata } = data as { metadata?: { heapSnapshots?: unknown } };
    const entries: Partial<MetadataHeapSnapshot>[] = Array.isArray(metadata?.heapSnapshots)
        ? metadata.heapSnapshots
        : [];
    const errors: { isolate: unknown; error: string }[] = [];

    for (const entry of entries) {
        const { encoding, chunks, heapSnapshot } = entry;

        if (isHeapSnapshot(heapSnapshot)) {
            entry.heapSnapshot = heapSnapshotColumns(heapSnapshot);
            continue;
        }

        if (encoding === undefined || !Array.isArray(chunks)) {
            continue;
        }

        try {
            entry.heapSnapshot = withStringBytes(await decodeHeapSnapshotChunks(chunks, encoding));
            delete entry.encoding;
            delete entry.chunks;
        } catch (error) {
            errors.push({ isolate: entry.isolate, error: String(error) });
        }
    }

    return errors;
}

function withStringBytes(heapSnapshot: HeapSnapshotColumns): HeapSnapshotColumns {
    const { bytes, starts } = heapSnapshot.strings as HeapSnapshotStrings;

    return {
        ...heapSnapshot,
        strings: { bytes, starts }
    };
}

// Decoding of a stream of a heap snapshot (an encoding, see app/encodings.js)
export async function decode(iterator: AsyncIterable<Uint8Array>) {
    const parser = new HeapSnapshotParser();

    for await (const chunk of iterator) {
        parser.push(chunk);
    }

    return parser.finish();
}

// The snapshot is read section by section: the name of a section, then its value. Sections of numbers and the
// strings are scanned in slices (heap-snapshot.compute.ts); the snapshot's meta and other sections are JSON
class HeapSnapshotParser {
    #phase: 'property' | 'json' | 'numbers' | 'strings' | 'end' = 'property';
    #result: Record<string, unknown> = {};
    #meta: V8HeapSnapshotMeta | null = null;
    #slice: SliceBuffer = createSliceBuffer();
    #api = scanApiOf(this.#slice);
    #sliceState = new Uint32Array(STATE_SIZE); // the state before a slice, to scan it again

    // a section's name and the bytes read of it
    #name: string | null = null;
    #bytes: Uint8Array[] = [];
    #byteCount = 0;

    // JSON: depth of brackets, inside a string, after "\"
    #depth = 0;
    #inString = false;
    #escaped = false;

    #table: TableBuilder | null = null;
    #stringStarts: Uint32Array[] = [];

    push(chunk: Uint8Array) {
        let offset = 0;

        while (offset < chunk.length) {
            switch (this.#phase) {
                case 'property': offset = this.#readProperty(chunk, offset); break;
                case 'json': offset = this.#readJson(chunk, offset); break;
                case 'numbers': offset = this.#readNumbers(chunk, offset); break;
                case 'strings': offset = this.#readStrings(chunk, offset); break;
                case 'end': offset = chunk.length; break;
            }
        }
    }

    finish() {
        if (this.#phase !== 'end') {
            throw new Error('Heap snapshot is incomplete');
        }

        return this.#result as HeapSnapshotColumns;
    }

    // A quoted name, then the start of its value after ":"; the brace of the snapshot has no name before it,
    // and its closing brace ends the snapshot
    #readProperty(chunk: Uint8Array, offset: number) {
        for (; offset < chunk.length; offset++) {
            const byte = chunk[offset];

            if (this.#inString) {
                if (byte === 34 /* " */) {
                    this.#inString = false;
                } else {
                    this.#name += String.fromCharCode(byte);
                }
            } else if (byte === 34 /* " */) {
                this.#name = '';
                this.#inString = true;
            } else if (this.#name !== null && (byte === 123 /* { */ || byte === 91 /* [ */)) {
                this.#startValue(byte);

                return offset + 1;
            } else if (byte === 125 /* } */) {
                this.#phase = 'end';

                return offset + 1;
            }
        }

        return offset;
    }

    // The meta comes first and describes the sections of numbers
    #startValue(byte: number) {
        const name = this.#name!;
        const fieldsKey = sectionFields[name];
        const fields = fieldsKey !== undefined
            ? this.#meta?.[fieldsKey] as string[] | undefined
            : undefined;

        if (byte === 91 /* [ */ && name === 'strings') {
            this.#phase = 'strings';
            this.#slice.state.fill(0);
        } else if (byte === 91 /* [ */ && fields !== undefined) {
            this.#phase = 'numbers';
            this.#slice.state.fill(0);
            this.#table = this.#createTable(name, fields);
            this.#slice.divisors.set(this.#table.divisors);
        } else {
            this.#phase = 'json';
            this.#depth = 1;
            this.#bytes.push(Uint8Array.of(byte));
        }
    }

    // Nodes, edges and trace function infos have their counts in the snapshot, nodes and edges the types of their
    // fields in the meta
    #createTable(name: string, fields: string[]) {
        const meta = this.#meta!;
        const snapshot = this.#result.snapshot as V8HeapSnapshot['snapshot'];
        const lengths: Record<string, number> = {
            nodes: snapshot.node_count,
            edges: snapshot.edge_count,
            trace_function_infos: snapshot.trace_function_count
        };

        return new TableBuilder(fields, sectionTypes(meta, name), lengths[name] ?? null, meta.node_fields.length);
    }

    // A JSON value up to the bracket closing its first one
    #readJson(chunk: Uint8Array, offset: number) {
        const start = offset;

        for (; offset < chunk.length; offset++) {
            const byte = chunk[offset];

            if (this.#inString) {
                if (this.#escaped) {
                    this.#escaped = false;
                } else if (byte === 92 /* \ */) {
                    this.#escaped = true;
                } else if (byte === 34 /* " */) {
                    this.#inString = false;
                }
            } else if (byte === 34 /* " */) {
                this.#inString = true;
            } else if (byte === 123 /* { */ || byte === 91 /* [ */) {
                this.#depth++;
            } else if ((byte === 125 /* } */ || byte === 93 /* ] */) && --this.#depth === 0) {
                this.#bytes.push(chunk.subarray(start, offset + 1));
                this.#finishJson();

                return offset + 1;
            }
        }

        this.#bytes.push(chunk.subarray(start));

        return offset;
    }

    #finishJson() {
        const name = this.#name!;
        const value = JSON.parse(textDecoder.decode(joinChunks(this.#bytes, Uint8Array)));

        this.#result[name] = value;
        this.#bytes = [];
        this.#name = null;
        this.#phase = 'property';

        if (name === 'snapshot') {
            this.#meta = value.meta;
        }
    }

    #readNumbers(chunk: Uint8Array, offset: number) {
        const slice = this.#slice;
        const size = Math.min(SLICE_SIZE, chunk.length - offset);

        slice.bytes.set(chunk.subarray(offset, offset + size));
        this.#sliceState.set(slice.state);

        let closed = this.#api.scanNumbers(slice, size);

        if (slice.state[STATE_OUT_OF_RANGE]) {
            slice.state.set(this.#sliceState);
            closed = this.#api.scanExceptions(slice, size);
        }

        const table = this.#table!;

        table.append(slice, this.#api, slice.state[STATE_COUNT], slice.state[STATE_EXCEPTION_COUNT]);

        if (closed === -1) {
            return offset + size;
        }

        this.#result[this.#name!] = table.finish(this.#name!);
        this.#table = null;
        this.#name = null;
        this.#phase = 'property';

        return offset + closed;
    }

    // The bytes of the section are kept with the offsets of its strings
    #readStrings(chunk: Uint8Array, offset: number) {
        const slice = this.#slice;
        const size = Math.min(SLICE_SIZE, chunk.length - offset);

        slice.bytes.set(chunk.subarray(offset, offset + size));

        const closed = this.#api.scanStrings(slice, size, this.#byteCount);
        const sectionSize = closed === -1
            ? size
            : closed - 1;

        this.#bytes.push(chunk.subarray(offset, offset + sectionSize));
        this.#byteCount += sectionSize;
        this.#stringStarts.push(slice.values.slice(0, slice.state[STATE_STRING_COUNT]));

        if (closed === -1) {
            return offset + size;
        }

        this.#result.strings = new HeapSnapshotStrings(
            joinChunks(this.#bytes, Uint8Array),
            joinChunks(this.#stringStarts, Uint32Array)
        );
        this.#bytes = [];
        this.#byteCount = 0;
        this.#stringStarts = [];
        this.#name = null;
        this.#phase = 'property';

        return offset + closed;
    }
}

// The columns of a section's records filled by the values of slices split by field. A section of an unknown length
// collects the values of each field in chunks joined when it's closed. A value out of u32 range makes its column
// Float64Array when the section is closed
class TableBuilder {
    fields: string[];
    length: number | null;
    divisors: Uint32Array; // a node field holds a node index, its value is the offset of the node's fields
    columns: (Uint8Array | Uint32Array)[];
    chunks: Uint32Array[][];
    exceptionRows: number[][];
    exceptionValues: number[][];
    valueCount = 0;

    constructor(
        fields: string[],
        types: (string | string[])[] | null,
        length: number | null,
        nodeFieldCount: number
    ) {
        this.fields = fields;
        this.length = length;
        this.divisors = new Uint32Array(fields.length);
        this.columns = [];
        this.chunks = [];
        this.exceptionRows = [];
        this.exceptionValues = [];

        for (let i = 0; i < fields.length; i++) {
            const type = types?.[i] ?? null;

            this.divisors[i] = type === 'node' ? nodeFieldCount : 1;
            this.chunks.push([]);
            this.exceptionRows.push([]);
            this.exceptionValues.push([]);

            if (length !== null) {
                this.columns.push(createColumn(length, type));
            }
        }
    }

    // The values of a field go to rows of its column from its first row in the slice
    append(slice: SliceBuffer, api: ScanApi, count: number, exceptionCount: number) {
        const fieldCount = this.fields.length;
        const firstField = this.valueCount % fieldCount;
        const firstRow = (this.valueCount - firstField) / fieldCount;
        let offset = 0;

        api.splitFields(slice, count, fieldCount, firstField);

        for (let i = 0; i < fieldCount; i++) {
            const first = (i + fieldCount - firstField) % fieldCount;
            const rows = Math.ceil(Math.max(count - first, 0) / fieldCount);
            const values = slice.fields.subarray(offset, offset + rows);
            const row = i < firstField
                ? firstRow + 1
                : firstRow;

            if (this.length === null) {
                this.chunks[i].push(values.slice());
            } else {
                this.columns[i].set(values, row);
            }

            offset += rows;
        }

        for (let i = 0; i < exceptionCount; i++) {
            const index = this.valueCount + slice.exceptionIndices[i];
            const field = index % fieldCount;

            this.exceptionRows[field].push((index - field) / fieldCount);
            this.exceptionValues[field].push(slice.exceptionValues[i] / this.divisors[field]);
        }

        this.valueCount += count;
    }

    finish(name: string): HeapSnapshotTable {
        const fieldCount = this.fields.length;
        const length = this.valueCount / fieldCount;
        const columns: Record<string, HeapSnapshotColumn> = {};

        if (this.valueCount % fieldCount !== 0 || (this.length !== null && length !== this.length)) {
            throw new Error(`Heap snapshot section "${name}" has ${this.valueCount} values for ${fieldCount} fields`);
        }

        for (let i = 0; i < fieldCount; i++) {
            const column = this.length === null
                ? joinChunks(this.chunks[i], Uint32Array)
                : this.columns[i];

            columns[this.fields[i]] = this.exceptionRows[i].length > 0
                ? withExceptions(column, this.exceptionRows[i], this.exceptionValues[i])
                : column;
        }

        return {
            length,
            columns
        };
    }
}

// A field of an enumeration type takes a byte, other fields take u32
function createColumn(length: number, type: string | string[] | null) {
    if (Array.isArray(type) && type.length <= 256) {
        return new Uint8Array(length);
    }

    return new Uint32Array(length);
}

// The scan leaves the low bits of an exception in its row, which the exception's value replaces
function withExceptions(column: Uint8Array | Uint32Array, rows: number[], values: number[]) {
    for (let i = 0; i < rows.length; i++) {
        column[rows[i]] = 0;
    }

    const wide = widenColumn(column, column.length, values);

    for (let i = 0; i < rows.length; i++) {
        wide[rows[i]] = values[i];
    }

    return wide;
}

// The chunks copied into one array, which keeps none of their buffers
function joinChunks<T extends Uint8Array | Uint32Array>(chunks: T[], Type: { new (length: number): T }) {
    let length = 0;

    for (let i = 0; i < chunks.length; i++) {
        length += chunks[i].length;
    }

    const joined = new Type(length);

    for (let i = 0, offset = 0; i < chunks.length; i++) {
        joined.set(chunks[i], offset);
        offset += chunks[i].length;
    }

    return joined;
}
