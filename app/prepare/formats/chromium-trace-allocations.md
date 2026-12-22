# Allocations of Chromium traces: `metadata.allocations`

The recorder writes the allocation data of a capture into its `ProfileChunk` events (`args.data`), a segment per chunk: `allocationSamples` (vectors and dictionaries), `allocationGc` (lists of allocation IDs by GC), `allocationGcEpochs`, and `allocationHeapObjectIds` (a chunk of its own after a heap snapshot). `metadata.allocations` holds the same data as one entry per capture, already concatenated, and leaves the chunks their CPU part only. A trace may store the entries (jsonxl with typed arrays); for a trace in another form, the parser builds them when it reads the trace (see the last section), so the entries are the only form the assembly of profiles reads. `chromium-trace-allocations.ts` defines the entries and the converter of trace events into them, `traceEventsToAllocations()`; it imports nothing, so a tracing recorder can take it as it is.

## Schema

```ts
metadata.allocations: AllocationsEntry[];

// A vector comes as a typed array or as number[]; cpupro stores it as the typed array
type Vector<T extends Uint32Array | Int32Array> = T | number[];

type AllocationsEntry = {
    isolate: string | null;
    pid: number;
    tid: number;
    attributes: {
        ids?: Vector<Uint32Array>;
        sizes?: Vector<Uint32Array>;
        scriptIds?: Vector<Uint32Array>;
        scriptOffsets?: Vector<Int32Array>;
        contextInfo?: Vector<Uint32Array>;
        types?: Vector<Uint32Array>;
        spaces?: Vector<Uint32Array>;
        codeTypes?: Vector<Uint32Array>;
    };
    dictionaries: {
        types?: Record<number, string>;
        spaces?: Record<number, string>;
        codeTypes?: Record<number, string>;
        builtins?: Record<number, string>;
        vmStates?: Record<number, string>;
    };
    gcEpochs: {
        epoch: number;
        lastAllocationId: number | null;
        type: number | null;
        collectedAllocationIds: Vector<Uint32Array> | null;
    }[];
    heapObjectMap?: {
        allocationIds: Vector<Uint32Array>;
        heapObjectIds: Vector<Uint32Array>;
    };
};
```

| Field | Taken from the trace | Meaning |
| --- | --- | --- |
| `isolate`, `pid`, `tid` | the `Profile` event | The capture the data belongs to: the isolate of its `Profile` event and the thread of that event |
| `attributes.ids` | `allocationSamples.ids` | Allocation IDs in ascending order; every other attribute is aligned with it |
| `attributes.sizes` | `allocationSamples.sizes` | Bytes |
| `attributes.scriptIds` | `allocationSamples.scriptIds` | Script of the allocation site |
| `attributes.scriptOffsets` | `allocationSamples.scriptOffsets` | Offset in the script, signed |
| `attributes.contextInfo` | `allocationSamples.contextInfo` | VM state in bits 0-3, builtin ID + 1 in bits 4-31 (0 without a builtin) |
| `attributes.types` | `allocationSamples.types` | Map instance type |
| `attributes.spaces` | `allocationSamples.spaces` | Heap space |
| `attributes.codeTypes` | `allocationSamples.codeTypes` | Code kind of code objects |
| `dictionaries.<name>` | `<name>Dict` | Names by the values of an attribute: `builtins` and `vmStates` by the two fields of `contextInfo` |
| `gcEpochs` | `allocationGcEpochs`, `allocationGc` | A collection (type 1 minor, 2 major) or the start of the profile (type 0), and the allocations it collected |
| `heapObjectMap` | `allocationHeapObjectIds` | Heap object IDs of the allocations alive in heap snapshots |

## Rules

- **One entry per capture.** The entry belongs to the `Profile` event of its isolate, or of its thread (`pid`, `tid`) when the event names no isolate.
  - `pid` and `tid` are those of the `Profile` event, not of the chunks: the allocation chunks of one isolate come from several threads (2 to 6 per isolate on a trace of 515 MB).
  - `isolate` is `null` for a capture of a recorder before the field; such a capture is matched by its thread.
- **A capture's data is either in its entry or in its chunks, never split.** A trace that stores entries moves every part out, dictionaries and GC epochs included, so its chunks have no allocation fields left (no `null` markers).
- **Attributes** have the length of `ids`.
  - An attribute that some chunks of the capture lack can't be aligned, so it is left out of the entry.
  - A left-out attribute is absent from the profile, and so are the names of its values.
  - A capture without `ids` publishes no allocations.
- **Dictionaries** are merged over the chunks in chunk order, a later name for an index replacing an earlier one, as the reader does today.
  - Indices are stable across the chunks of an isolate: there were no conflicting names on a trace of 515 MB with 8 isolates.
  - Dictionaries stay records, not arrays: type indices are sparse (about 130 used of 2,170).
- **`gcEpochs`**: a record per collection, plus the start of the profile, in chunk order.
  - The records ascend by `epoch`, and `lastAllocationId` doesn't decrease. Equal values in a row are allowed: an epoch without allocations. Chunk order gives that, so entries keep it, with no sorting or deduplication.
  - Allocations of IDs above `lastAllocationId` are born after the record. `null` means the bound is unknown: the record is no birth marker.
    - Births are known only where records carry a number. After a `null` record among numbered ones, deaths take their survival bound from an earlier marker, so some survivors count as short-lived.
    - Records of type 0 (start) and records with nothing collected are kept: both are birth markers and epochs of their own.
  - `collectedAllocationIds` holds the allocation IDs the collection of `epoch << 2 | type` collected:
    - the lists of that GC value from several chunks are joined in chunk order;
    - IDs keep chunk order, which is not necessarily ascending;
    - a record that collected nothing has an empty vector or `null`, either is fine (34 of 189 records on the 515 MB trace, the 8 starts included).
  - An allocation ID is in one record at most; an unlisted allocation is alive at the end of the profile.
  - A listed ID may be missing from `attributes.ids`, when a chunk of allocations was lost, so readers skip IDs they don't have.
  - `type` is `null` when the input doesn't give it. Processing of the profile resolves it, from the field or from other events when it's `null`.
    - Today memline's GC attributes (`addGcEpochEntries`) take the type from the GC value of a list, or from the record for an epoch with no deaths, and mark an epoch without either `unknown`. MinorGC/MajorGC trace events carry no epoch and only feed heap counters.
  - A GC value with deaths but no record gets a record at its place by epoch, with `epoch` and `type` taken from the value and `lastAllocationId: null`.
    - This covers recorders before `allocationGcEpochs`, whose captures get all their records this way and have no birth markers. Their GC values carry the type: 137 minor and 29 major ones on a trace of 34M allocations.
    - A GC value without a record in a capture that has records wasn't seen: every GC value had its record on all 8 isolates of the 515 MB trace.
- **`heapObjectMap`** holds pairs (`allocationIds[i]`, `heapObjectIds[i]`) in chunk order; it is absent without heap snapshots.
  - The same allocation may come in several pairs: after a reset of heap object IDs, the latest pair wins (consumers scan from the end), so the order must be kept.
  - Heap object IDs are V8's u32 `SnapshotObjectId`, which `Uint32Array` holds without loss.
  - The pairs carry no bounds per snapshot. Bounds would matter only for several snapshots of one isolate with a reset of IDs between them. They would also need the snapshot of each pair chunk, which neither the chunks nor the snapshot entries record. As the order is kept, bounds can be added later without changing the pairs.

The reader takes `Uint32Array` and `Int32Array` vectors as they are and copies `number[]` into these types. A trace stores typed arrays, which jsonxl decodes off the V8 heap; as `number[]`, the collected IDs of a trace of 515 MB (about 23M) would decode into JS arrays on the V8 heap.

## Derived on read, not stored

- The order of `ids` (consecutive or ascending), the index of a gap, and the first allocation ID. Storing `ids` costs nothing when they are consecutive: jsonxl encodes 34.5M consecutive IDs into 3.3 KB.
- A GC value per allocation (`_cpuproAllocationGc`). Traces give lists of collected IDs, which memline reads directly (`gcAttributesFromIds`); the vector form belongs to cpuprofile-based formats. Only the lists are stored. On 34.5M allocations, 65.7% of them collected:
  - jsonxl: lists 1.32 MB, the vector 0.99 MB (both under 1% of the file);
  - decoded: lists 91 MB, the vector 138 MB.
  The `gc` vector of `allocationSamples` is absent from the recorder's traces at hand and isn't part of the schema. The reader keeps the vector form for the cpuprofile format.

## Outside of `allocations`

- **The CPU part of chunks**, `allocationSampleIds` included (sample → the last allocation ID by then): it is aligned with CPU samples, not allocations, and stays with them.
- **Compilation trace events** with `startAllocationId`/`endAllocationId`: these are events of a thread, positioned in time; their ranges refer to allocation IDs.
- **`metadata.heapSnapshots`**: these are already per isolate, and a trace may have snapshots without allocation sampling. `heapObjectMap` links the two and stays with the allocations.

## Reading other forms

The parser turns every other form into entries while it reads the trace, and the processing of a profile reads entries only:
- **Raw chunks:** `traceEventsToAllocations()` concatenates the segments of a capture's chunks into its entry and joins the GC lists of one value into the record of that value. It decodes the vectors of chunks in place, which keeps the events readable again; a trace that stores entries may keep or drop the allocation fields of its chunks, as the parser doesn't read them then.
- **The superseded layout, `metadata.allocationVectors`:** a temporary adapter of the trace reading, removed later.
  - Entries `{ isolate?, pid, tid, name, data }`, one per vector and producer. `name` is `"allocationSamples.<key>"` or `"allocationGc.<gc value>"`.
  - The chunks keep their dictionaries, epochs and heap object pairs, with `null` in place of the vectors moved out.
  - Entries made before `isolate` was added key the producer by the `pid:tid` of a chunk. The chunks of such traces name their isolates, so the producer maps to an isolate through the chunks that hold `null` vectors.
  - Such traces have no `allocationGcEpochs`, so their records are made from GC values, with `lastAllocationId: null`.
