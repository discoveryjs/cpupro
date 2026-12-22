// Allocation data of Chromium traces as the entries of metadata.allocations, one per capture
// (see chromium-trace-allocations.md). The module imports nothing and uses erasable TypeScript only,
// so a tracing recorder can take it as it is, e.g. Node runs it by stripping the types.

export type AllocationsVector<T extends Uint32Array | Int32Array> = T | number[];
export type AllocationsGcEpoch = {
    epoch: number;
    lastAllocationId: number | null;
    type: number | null;
    collectedAllocationIds: AllocationsVector<Uint32Array> | null;
};
export type AllocationsAttributes = {
    ids?: AllocationsVector<Uint32Array>;
    sizes?: AllocationsVector<Uint32Array>;
    scriptIds?: AllocationsVector<Uint32Array>;
    scriptOffsets?: AllocationsVector<Int32Array>;
    contextInfo?: AllocationsVector<Uint32Array>;
    types?: AllocationsVector<Uint32Array>;
    spaces?: AllocationsVector<Uint32Array>;
    codeTypes?: AllocationsVector<Uint32Array>;
};
export type AllocationsDictionaries = {
    types?: Record<number, string>;
    spaces?: Record<number, string>;
    codeTypes?: Record<number, string>;
    builtins?: Record<number, string>;
    vmStates?: Record<number, string>;
};
export type AllocationsEntry = {
    isolate: string | null;
    pid: number;
    tid: number;
    attributes: AllocationsAttributes;
    dictionaries: AllocationsDictionaries;
    gcEpochs: AllocationsGcEpoch[];
    heapObjectMap?: {
        allocationIds: AllocationsVector<Uint32Array>;
        heapObjectIds: AllocationsVector<Uint32Array>;
    };
};

// A vector of a chunk: an array of numbers, a typed array (e.g. decoded by jsonxl) or JSON.stringify(numbers);
// null when the vector is stored elsewhere
export type ChunkVector = number[] | Int32Array | Uint32Array | Float64Array | string | null;
export type ChunkAllocationSamples = {
    ids?: ChunkVector;
    sizes?: ChunkVector;
    scriptIds?: ChunkVector;
    scriptOffsets?: ChunkVector;
    contextInfo?: ChunkVector;
    types?: ChunkVector;
    spaces?: ChunkVector;
    codeTypes?: ChunkVector;
    typesDict?: Record<number, string>;
    spacesDict?: Record<number, string>;
    codeTypesDict?: Record<number, string>;
    builtinsDict?: Record<number, string>;
    vmStatesDict?: Record<number, string>;
};
export type ChunkAllocationGcEpoch = {
    epoch: number;
    type: number;
    lastAllocationId: number;
};
export type ChunkAllocationData = {
    isolate?: string;
    allocationSamples?: ChunkAllocationSamples;
    // allocation IDs by the GC value (epoch << 2 | type) of the collection that collected them
    allocationGc?: Record<string, ChunkVector>;
    allocationGcEpochs?: ChunkAllocationGcEpoch[];
    // a chunk of its own after a heap snapshot: the heap object IDs of the allocations alive in the snapshot
    allocationHeapObjectIds?: { allocationIds: ChunkVector; heapObjectIds: ChunkVector };
};
export type TraceProfileEvent = {
    name: string;
    pid: number;
    tid: number;
    id?: string | number;
    ts: number;
    args: { data?: unknown };
};
export type AllocationsDiagnose = (level: 'warn', message: string, details?: Record<string, unknown>) => void;

type DecodedSamples = Partial<Record<AttributeKey, Uint32Array | Int32Array>>;
type AttributeKey = keyof AllocationsAttributes;
type Capture = {
    isolate: string | null;
    pid: number;
    tid: number;
    hasAllocations: boolean;
    segments: DecodedSamples[];
    dictionaries: AllocationsDictionaries;
    gcLists: Map<number, Uint32Array[]>;
    gcMarkers: ChunkAllocationGcEpoch[];
    heapObjectPairs: { allocationIds: Uint32Array; heapObjectIds: Uint32Array }[];
};

const unsignedAttributeKeys = ['ids', 'sizes', 'scriptIds', 'contextInfo', 'types', 'spaces', 'codeTypes'] as const;
const signedAttributeKeys = ['scriptOffsets'] as const;
const dictionaryKeys = [
    ['types', 'typesDict'],
    ['spaces', 'spacesDict'],
    ['codeTypes', 'codeTypesDict'],
    ['builtins', 'builtinsDict'],
    ['vmStates', 'vmStatesDict']
] as const;
const noopDiagnose: AllocationsDiagnose = () => {};

// The entries of the captures of a trace from its Profile and ProfileChunk events (other events are skipped).
// The chunks of a capture are concatenated in the order of their timestamps. Vectors of chunks are decoded in place,
// which releases their JSON strings early and keeps the events readable again; a recorder that stores the entries
// in the metadata of a trace can drop the allocation fields of the chunks
export function traceEventsToAllocations(traceEvents: TraceProfileEvent[], diagnose: AllocationsDiagnose = noopDiagnose) {
    const profileEvents: TraceProfileEvent[] = [];
    const captures: Capture[] = [];
    const capturesByIsolate = new Map<string, Capture>();
    const capturesByProfileId = new Map<string, Capture>();
    const entries: AllocationsEntry[] = [];

    for (const event of traceEvents) {
        if (event.name === 'Profile' || event.name === 'ProfileChunk') {
            profileEvents.push(event);
        }
    }

    // the sort is stable, so the events of a timestamp keep the order of the trace
    profileEvents.sort((a, b) => a.ts - b.ts);

    for (const event of profileEvents) {
        if (event.name === 'Profile') {
            const capture = createCapture(event);

            captures.push(capture);
            capturesByProfileId.set(`${event.pid}:${event.id}`, capture);

            if (capture.isolate !== null) {
                capturesByIsolate.set(capture.isolate, capture);
            }
        } else {
            // Allocation chunks may be emitted by another thread or process: the isolate of a chunk identifies
            // the capture, and the pid/id of its event when the chunk names no isolate
            const chunk = event.args.data as ChunkAllocationData;
            const capture = chunk.isolate
                ? capturesByIsolate.get(chunk.isolate)
                : capturesByProfileId.get(`${event.pid}:${event.id}`);

            if (capture !== undefined) {
                addChunkAllocations(capture, chunk);
            }
        }
    }

    for (const capture of captures) {
        if (capture.hasAllocations) {
            entries.push(createEntry(capture, diagnose));
        }
    }

    return entries;
}

// The records of collections in the order of their markers; a GC value of collected allocations without
// a marker takes a record at its place by epoch, with an unknown birth bound
export function createGcEpochs(
    markers: { epoch: number; type: number | null; lastAllocationId: number | null }[],
    collectedByGc: Map<number, Uint32Array>
): AllocationsGcEpoch[] {
    const records: AllocationsGcEpoch[] = [];
    const marked = new Set<number>();
    const unmarked: number[] = [];

    for (const { epoch, type, lastAllocationId } of markers) {
        const gc = type !== null
            ? epoch << 2 | type
            : -1;

        marked.add(gc);
        records.push({
            epoch,
            lastAllocationId,
            type,
            collectedAllocationIds: collectedByGc.get(gc) ?? null
        });
    }

    for (const gc of collectedByGc.keys()) {
        if (!marked.has(gc)) {
            unmarked.push(gc);
        }
    }

    if (unmarked.length === 0) {
        return records;
    }

    unmarked.sort((a, b) => a - b);

    const merged: AllocationsGcEpoch[] = [];
    let next = 0;

    for (const record of records) {
        while (next < unmarked.length && unmarked[next] >>> 2 < record.epoch) {
            merged.push(unmarkedGcEpoch(unmarked[next++], collectedByGc));
        }

        merged.push(record);
    }

    while (next < unmarked.length) {
        merged.push(unmarkedGcEpoch(unmarked[next++], collectedByGc));
    }

    return merged;
}

export function decodeChunkVector<Vector extends Int32Array | Uint32Array>(
    source: Exclude<ChunkVector, null>,
    VectorType: {
        new(values: number[] | Int32Array | Uint32Array | Float64Array): Vector;
        new(buffer: ArrayBufferLike, byteOffset: number, length: number): Vector;
    }
): Vector {
    if (typeof source === 'string') {
        return new VectorType(JSON.parse(source));
    }

    if (source instanceof VectorType) {
        return source;
    }

    // Converting Int32 values to Uint32 and back is a reinterpretation of their bits,
    // so a typed 32-bit integer vector (e.g. decoded by jsonxl) is viewed instead of copied
    if (source instanceof Int32Array || source instanceof Uint32Array) {
        return new VectorType(source.buffer, source.byteOffset, source.length);
    }

    return new VectorType(source);
}

function createCapture(event: TraceProfileEvent): Capture {
    const data = event.args.data as { isolate?: string } | undefined;

    return {
        isolate: data?.isolate ?? null,
        pid: event.pid,
        tid: event.tid,
        hasAllocations: false,
        segments: [],
        dictionaries: {},
        gcLists: new Map(),
        gcMarkers: [],
        heapObjectPairs: []
    };
}

function unmarkedGcEpoch(gc: number, collectedByGc: Map<number, Uint32Array>): AllocationsGcEpoch {
    return {
        epoch: gc >>> 2,
        lastAllocationId: null,
        type: gc & 3,
        collectedAllocationIds: collectedByGc.get(gc)!
    };
}

// A vector of null is stored outside the chunk (the superseded jsonxl layout): the chunk gives no segment of it
function addChunkAllocations(capture: Capture, chunk: ChunkAllocationData) {
    const { allocationSamples, allocationGc, allocationGcEpochs, allocationHeapObjectIds } = chunk;

    if (allocationSamples !== undefined) {
        capture.hasAllocations = true;

        if (allocationSamples.ids !== null) {
            capture.segments.push(decodeSamples(allocationSamples));
        }

        for (const [name, chunkKey] of dictionaryKeys) {
            const names = allocationSamples[chunkKey];

            if (names !== undefined) {
                capture.dictionaries[name] = Object.assign(capture.dictionaries[name] ?? {}, names);
            }
        }
    }

    if (allocationGc !== undefined) {
        capture.hasAllocations = true;

        for (const key of Object.keys(allocationGc)) {
            const ids = allocationGc[key];

            if (ids !== null) {
                const gc = Number(key);
                const lists = capture.gcLists.get(gc);
                const decoded = decodeChunkVector(ids, Uint32Array);

                // decoding in place releases the JSON string
                allocationGc[key] = decoded;

                if (lists !== undefined) {
                    lists.push(decoded);
                } else {
                    capture.gcLists.set(gc, [decoded]);
                }
            }
        }
    }

    if (allocationGcEpochs !== undefined) {
        capture.hasAllocations = true;
        capture.gcMarkers.push(...allocationGcEpochs);
    }

    if (allocationHeapObjectIds !== undefined) {
        const allocationIds = decodeChunkVector(allocationHeapObjectIds.allocationIds!, Uint32Array);
        const heapObjectIds = decodeChunkVector(allocationHeapObjectIds.heapObjectIds!, Uint32Array);

        capture.hasAllocations = true;
        allocationHeapObjectIds.allocationIds = allocationIds;
        allocationHeapObjectIds.heapObjectIds = heapObjectIds;
        capture.heapObjectPairs.push({ allocationIds, heapObjectIds });
    }
}

// Decodes the vectors of a chunk's allocation samples in place and returns them
function decodeSamples(allocationSamples: ChunkAllocationSamples) {
    const segment: DecodedSamples = {};

    for (const key of unsignedAttributeKeys) {
        const value = allocationSamples[key];

        if (value !== undefined && value !== null) {
            segment[key] = allocationSamples[key] = decodeChunkVector(value, Uint32Array);
        }
    }

    for (const key of signedAttributeKeys) {
        const value = allocationSamples[key];

        if (value !== undefined && value !== null) {
            segment[key] = allocationSamples[key] = decodeChunkVector(value, Int32Array);
        }
    }

    return segment;
}

function createEntry(capture: Capture, diagnose: AllocationsDiagnose): AllocationsEntry {
    const { isolate, pid, tid, segments, gcLists, heapObjectPairs } = capture;
    const attributes: AllocationsAttributes = {};
    const collectedByGc = new Map<number, Uint32Array>();

    for (const key of unsignedAttributeKeys) {
        const vector = concatSegments(segments, key, Uint32Array, diagnose);

        if (vector !== undefined) {
            attributes[key] = vector;
        }
    }

    for (const key of signedAttributeKeys) {
        const vector = concatSegments(segments, key, Int32Array, diagnose);

        if (vector !== undefined) {
            attributes[key] = vector;
        }
    }

    for (const [gc, lists] of gcLists) {
        const collected = concatLists(lists);

        if (collected.length > 0) {
            collectedByGc.set(gc, collected);
        }
    }

    const entry: AllocationsEntry = {
        isolate,
        pid,
        tid,
        attributes,
        dictionaries: capture.dictionaries,
        gcEpochs: createGcEpochs(capture.gcMarkers, collectedByGc)
    };

    if (heapObjectPairs.length > 0) {
        entry.heapObjectMap = {
            allocationIds: concatSegments(heapObjectPairs, 'allocationIds', Uint32Array, diagnose) ?? new Uint32Array(0),
            heapObjectIds: concatSegments(heapObjectPairs, 'heapObjectIds', Uint32Array, diagnose) ?? new Uint32Array(0)
        };
    }

    return entry;
}

// A vector is taken when every chunk has its segment: a vector absent in all chunks isn't recorded,
// and a vector absent in some of them can't be aligned with the rows of the other vectors
function concatSegments<Key extends string, Vector extends Int32Array | Uint32Array>(
    segments: Partial<Record<Key, ArrayLike<number>>>[],
    key: Key,
    VectorType: { new(length: number): Vector },
    diagnose: AllocationsDiagnose
): Vector | undefined {
    let missingSegments = 0;
    let length = 0;

    for (let i = 0; i < segments.length; i++) {
        const values = segments[i][key];

        if (values === undefined) {
            missingSegments++;
        } else {
            length += values.length;
        }
    }

    if (missingSegments > 0 && missingSegments < segments.length) {
        diagnose('warn', 'Ignoring an allocation vector missing in some ProfileChunk events', {
            vector: key,
            missingChunks: missingSegments,
            chunks: segments.length
        });

        return undefined;
    }

    if (length === 0) {
        return undefined;
    }

    const vector = new VectorType(length);
    let offset = 0;

    for (const segment of segments) {
        const values = segment[key]!;

        vector.set(values, offset);
        offset += values.length;
    }

    return vector;
}

// The lists of a collection from several chunks are joined in chunk order
function concatLists(lists: Uint32Array[]) {
    if (lists.length === 1) {
        return lists[0];
    }

    let length = 0;

    for (let i = 0; i < lists.length; i++) {
        length += lists[i].length;
    }

    const collected = new Uint32Array(length);
    let offset = 0;

    for (let i = 0; i < lists.length; i++) {
        collected.set(lists[i], offset);
        offset += lists[i].length;
    }

    return collected;
}
