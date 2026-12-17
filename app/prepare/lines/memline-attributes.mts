import { allocTimespan, typeColor } from '../const.js';
import { intervalRuns, lowerBound, lowerBoundFrom } from '../computations/misc.js';
import { asUint32Array, createUint32Progression } from '../misc/utils.js';
import { allocationCodeTypes, allocationDictIndices } from './memline-attributes.compute.js';
import type {
    AllocationSpaceDictEntry,
    GcEpochDictEntry,
    ProfileLineAllocationCodeTypeAttribute,
    ProfileLineAllocationGcEpochAttribute,
    ProfileLineAllocationLifespanAttribute,
    ProfileLineAllocationSpaceAttribute,
    ProfileLineAllocationTypeAttribute,
    AllocationBirthEpochs,
    CompilationOwners,
    ProfileLineAllocationCompilationStageAttribute,
    ProfileLineAttribute,
    ProfileLineAttributeKeys
} from './types.js';
import type {
    AllocationCodeTypeVector,
    AllocationContextInfoVector,
    AllocationGcEpoch,
    AllocationGcVector,
    AllocationIdsByGc,
    AllocationIdVector,
    AllocationSpaceVector,
    AllocationTypeVector,
    CpuProCompilationRecord,
    CpuProCompilationSubject,
    V8CpuProfileCpuproExtensions
} from '../types.js';

// Values of an attribute are indices of its dictionary; a vector of an allocation-sized length takes a quarter
// of the memory with 1-byte indices, which are enough for most dictionaries
function createDictIndexVector(length: number, dictLength: number): Uint8Array | Uint32Array {
    return dictLength <= 256
        ? new Uint8Array(length)
        : new Uint32Array(length);
}

// Entries of values that are the indices of their dictionary entries
function dictEntries(dictLength: number) {
    const entries = createDictIndexVector(dictLength, dictLength);

    for (let i = 0; i < dictLength; i++) {
        entries[i] = i;
    }

    return entries;
}

// Codes of a dictionary of names in ascending order
function namedCodes(names: Record<number, string>) {
    return Object.keys(names)
        .map(Number)
        .sort((a, b) => a - b);
}

// Table of the indices of codes in ascending order
function namedCodesTable(codes: number[]) {
    const tableLength = codes.length > 0
        ? codes[codes.length - 1] + 1
        : 0;
    const table = new Uint32Array(tableLength);

    for (let i = 0; i < codes.length; i++) {
        table[codes[i]] = i;
    }

    return table;
}

export function createMemlineAllocationTypeAttribute(
    _cpuproAllocationTypes: AllocationTypeVector | null,
    _cpuproAllocationTypeNames: Record<number, string> | null
): ProfileLineAllocationTypeAttribute | null {
    if (!_cpuproAllocationTypes) {
        return null;
    }

    const names = _cpuproAllocationTypeNames || {};
    const codes = namedCodes(names);
    const dict = codes.map(code => names[code].replace(/_TYPE$/, ''));
    const values = allocationDictIndices(
        asUint32Array(_cpuproAllocationTypes),
        namedCodesTable(codes),
        createDictIndexVector(_cpuproAllocationTypes.length, dict.length)
    );

    return {
        name: 'allocationType',
        keys: values,
        entries: dictEntries(dict.length),
        dict
    };
}

export function createMemlineAllocationSpaceAttribute(
    _cpuproAllocationSpaces: AllocationSpaceVector | null,
    _cpuproAllocationSpaceNames: Record<number, string> | null
): ProfileLineAllocationSpaceAttribute | null {
    if (!_cpuproAllocationSpaces) {
        return null;
    }

    const names = _cpuproAllocationSpaceNames || {};
    const codes = namedCodes(names);
    const dict: AllocationSpaceDictEntry[] = codes.map(code => spaceDictEntry(names[code]));
    const values = allocationDictIndices(
        asUint32Array(_cpuproAllocationSpaces),
        namedCodesTable(codes),
        createDictIndexVector(_cpuproAllocationSpaces.length, dict.length)
    );

    return {
        name: 'allocationSpace',
        keys: values,
        entries: dictEntries(dict.length),
        dict
    };
}

function spaceDictEntry(code: string): AllocationSpaceDictEntry {
    return {
        code,
        color: typeColor[code.replace(/large_object_/, 'lo_')],
        name: code
            .replace(/_space$/, '')
            .replace(/_/g, ' ')
            .replace(/^(?=large object)/, 'old ')
            .replace(/^./, str => str.toUpperCase())
    };
}

// Indices of lifespans in allocTimespan
const SHORT_LIVED = 1;
const LONG_LIVED = 2;

// A GC value is the number of the collection a dead allocation died in, then the lifespan bits; 0 is an allocation
// alive at the end of the recording. Collection numbers of a recording are a narrow range wherever it starts in
// a process, so the table takes their range after an entry for 0
function gcAttributesFromValues(
    gc: AllocationGcVector,
    ids: AllocationIdVector | null,
    births: AllocationGcEpoch[] | null
): [ProfileLineAllocationLifespanAttribute, ProfileLineAllocationGcEpochAttribute] {
    const dict: GcEpochDictEntry[] = [];
    // Entry 0 is for 0, entries from 1 are for collections from the smallest one, so the offset is the value before it
    let offset = 0xffffffff;
    let maxEpoch = 0;

    // PERF: Math.min and Math.max take the range faster than comparisons, in V8 of both Node and Chrome.
    // 0 - 1 wraps to the largest value, so allocations of no collection don't lower the offset, without a branch
    for (let i = 0; i < gc.length; i++) {
        offset = Math.min(offset, (gc[i] - 1) >>> 0);
        maxEpoch = Math.max(maxEpoch, gc[i]);
    }

    const tableLength = maxEpoch > offset
        ? maxEpoch - offset + 1
        : 1;
    const present = new Uint8Array(tableLength);

    // 0 is at or below the offset and takes entry 0, no value is beyond the largest one
    for (let i = 0; i < gc.length; i++) {
        present[Math.max(gc[i] - offset, 0)] = 1;
    }

    if (present[0] === 1) {
        dict.push(gcEpochEntry(0));
    }

    // Births need the IDs of allocations to place them between the markers
    const markers = ids !== null
        ? births
        : null;
    const epochs = presentTableEpochs(present, offset);
    const entries = addGcEpochEntries(dict, epochs, markers);
    const bounds = survivalBounds(epochs, markers);
    const keyTable = new Uint32Array(tableLength);
    const boundTable = new Float64Array(tableLength).fill(-1);

    for (let i = 0; i < epochs.length; i++) {
        keyTable[epochs[i] - offset] = gcKey(entries[i], markers);
        boundTable[epochs[i] - offset] = bounds[i];
    }

    const keys = createDictIndexVector(gc.length, gcKeyCount(dict, markers));

    if (markers === null) {
        for (let i = 0; i < gc.length; i++) {
            keys[i] = keyTable[Math.max(gc[i] - offset, 0)];
        }
    } else {
        for (let i = 0; i < gc.length; i++) {
            const index = Math.max(gc[i] - offset, 0);

            keys[i] = ids![i] <= boundTable[index]
                ? keyTable[index] | 1
                : keyTable[index];
        }
    }

    return gcAttributes(keys, dict, markers);
}

// GC values present in a table of values from the one after the offset, in ascending order
function presentTableEpochs(present: Uint8Array, offset: number) {
    const epochs: number[] = [];

    for (let i = 1; i < present.length; i++) {
        if (present[i] === 1) {
            epochs.push(offset + i);
        }
    }

    return epochs;
}

// Lifespan and GC epoch attributes of allocations from their GC, which comes either as lists of allocation IDs
// by GC value or as a GC value per allocation, and from their births when markers of birth epochs are given
export function createMemlineGcAttributes(
    _cpuproAllocationGc: AllocationGcVector | null,
    _cpuproAllocationGcIds: AllocationIdsByGc[] | null,
    _cpuproAllocationIds: AllocationIdVector | null,
    _cpuproAllocationIdsOrder: V8CpuProfileCpuproExtensions['_cpuproAllocationIdsOrder'] | null,
    _cpuproAllocationGcEpochs: AllocationGcEpoch[] | null = null
) {
    if (_cpuproAllocationGcIds !== null && _cpuproAllocationIds !== null) {
        return gcAttributesFromIds(
            _cpuproAllocationGcIds,
            _cpuproAllocationIds,
            _cpuproAllocationIdsOrder,
            _cpuproAllocationGcEpochs
        );
    }

    return _cpuproAllocationGc !== null
        ? gcAttributesFromValues(_cpuproAllocationGc, _cpuproAllocationIds, _cpuproAllocationGcEpochs)
        : [];
}

// Lifespan and GC epoch attributes from the marking of allocations by collections, as traces give it: lists
// of allocation IDs by GC value, a list per collection, each ID in one list only; allocations of no list are alive.
// The values are known from the lists, so the dictionary comes before the attribute values
function gcAttributesFromIds(
    gcIds: AllocationIdsByGc[],
    ids: AllocationIdVector,
    idsOrder: V8CpuProfileCpuproExtensions['_cpuproAllocationIdsOrder'] | null,
    markers: AllocationGcEpoch[] | null
): [ProfileLineAllocationLifespanAttribute, ProfileLineAllocationGcEpochAttribute] {
    const dict: GcEpochDictEntry[] = [];
    const epochs = listedEpochs(gcIds);
    let listedIds = 0;

    for (let i = 0; i < gcIds.length; i++) {
        const keys = Object.keys(gcIds[i]);

        for (let j = 0; j < keys.length; j++) {
            listedIds += gcIds[i][keys[j]].length;
        }
    }

    // Alive allocations take entry 0, and key 0 as well, which the keys start with
    if (listedIds < ids.length) {
        dict.push(gcEpochEntry(0));
    }

    const entries = addGcEpochEntries(dict, epochs, markers);
    const bounds = survivalBounds(epochs, markers);
    const keys = createDictIndexVector(ids.length, gcKeyCount(dict, markers));
    const firstId = consecutiveFirstId(ids, idsOrder);

    for (let i = 0; i < gcIds.length; i++) {
        const lists = Object.keys(gcIds[i]);

        for (let j = 0; j < lists.length; j++) {
            const epoch = lowerBound(epochs, parseInt(lists[j]));
            const key = gcKey(entries[epoch], markers);

            fillAllocationGc(keys, ids, firstId, gcIds[i][lists[j]], key, bounds[epoch]);
        }
    }

    return gcAttributes(keys, dict, markers);
}

// GC values of lists of allocation IDs in ascending order; a list of a collection may be split between chunks
function listedEpochs(gcIds: AllocationIdsByGc[]) {
    const gcValues = new Set<number>();

    for (let i = 0; i < gcIds.length; i++) {
        const keys = Object.keys(gcIds[i]);

        for (let j = 0; j < keys.length; j++) {
            gcValues.add(parseInt(keys[j]));
        }
    }

    return [...gcValues].sort((a, b) => a - b);
}

// Allocations of the IDs of a list take the key of its GC value, with the bit of survival when their IDs are up to
// the bound of survivors; when IDs are consecutive, an ID gives its allocation without a search
function fillAllocationGc(
    keys: Uint8Array | Uint32Array,
    ids: AllocationIdVector,
    firstId: number | undefined,
    listIds: Uint32Array,
    key: number,
    survivedUpTo: number
) {
    if (firstId !== undefined) {
        for (let i = 0; i < listIds.length; i++) {
            const id = listIds[i];

            keys[id - firstId] = id <= survivedUpTo
                ? key | 1
                : key;
        }
    } else {
        let position = 0;
        let previousId = -1;

        // PERF: A list ascends, so the search of an ID goes on from the position of the ID before it and reads
        // a few IDs, rather than searching tens of millions of IDs for every allocation of the list
        for (let i = 0; i < listIds.length; i++) {
            const id = listIds[i];

            position = id > previousId
                ? lowerBoundFrom(ids, id, position)
                : lowerBound(ids, id);
            keys[position] = id <= survivedUpTo
                ? key | 1
                : key;
            previousId = id;
        }
    }
}

// Per GC value, the last allocation ID of those born before the collection preceding it: those survived a collection
// before dying in it. Allocations above the bound of the last marker before a collection were born after the
// collection before it. Without markers births are unknown and no ID is a survivor, the bound being -1
function survivalBounds(gcValues: number[], markers: AllocationGcEpoch[] | null) {
    const bounds = new Float64Array(gcValues.length).fill(-1);

    if (markers === null) {
        return bounds;
    }

    let marker = 0;

    for (let i = 0; i < gcValues.length; i++) {
        const epoch = gcValues[i] >>> 2;

        while (marker < markers.length && markers[marker].epoch < epoch) {
            marker++;
        }

        if (marker > 0) {
            bounds[i] = markers[marker - 1].lastAllocationId;
        }
    }

    return bounds;
}

// The key of the GC attributes of an epoch entry: the entry itself, or the entry and a bit of survival of
// a collection when births are known
function gcKey(entry: number, markers: AllocationGcEpoch[] | null) {
    return markers !== null
        ? entry << 1
        : entry;
}

function gcKeyCount(dict: GcEpochDictEntry[], markers: AllocationGcEpoch[] | null) {
    return markers !== null
        ? dict.length << 1
        : dict.length;
}

// Lifespan and GC epoch attributes sharing the keys of allocations. Allocations of no collection are alive; with
// births known, those dying in the first collection after their birth are short-lived and those surviving
// a collection long-lived; without, the type of the collection stands for it, minor or major
function gcAttributes(
    keys: Uint8Array | Uint32Array,
    dict: GcEpochDictEntry[],
    markers: AllocationGcEpoch[] | null
): [ProfileLineAllocationLifespanAttribute, ProfileLineAllocationGcEpochAttribute] {
    const keyCount = gcKeyCount(dict, markers);
    const epochEntries = createDictIndexVector(keyCount, dict.length);
    const lifespanEntries = new Uint8Array(keyCount);

    for (let key = 0; key < keyCount; key++) {
        const entry = markers !== null
            ? key >>> 1
            : key;
        const { type } = dict[entry];

        epochEntries[key] = entry;

        if (markers !== null && type !== 'none') {
            lifespanEntries[key] = key & 1
                ? LONG_LIVED
                : SHORT_LIVED;
        } else if (type === 'minor') {
            lifespanEntries[key] = SHORT_LIVED;
        } else if (type === 'major') {
            lifespanEntries[key] = LONG_LIVED;
        }
    }

    return [
        {
            name: 'allocationLifespan',
            keys,
            entries: lifespanEntries,
            dict: [...allocTimespan]
        },
        {
            name: 'allocationGcEpoch',
            keys,
            entries: epochEntries,
            dict
        }
    ];
}

// Entries of GC values in ascending order added to the dictionary, and their indices; collections without allocations
// of their own between the values take the type of their markers, "unknown" entries without them
function addGcEpochEntries(dict: GcEpochDictEntry[], epochs: number[], markers: AllocationGcEpoch[] | null) {
    const markerTypes = new Map<number, number>();
    const entries = new Uint32Array(epochs.length);
    let prevEpochId = -1;

    for (let i = 0; markers !== null && i < markers.length; i++) {
        markerTypes.set(markers[i].epoch, markers[i].type);
    }

    for (let i = 0; i < epochs.length; i++) {
        const epochId = epochs[i] >>> 2;

        if (prevEpochId !== -1) {
            for (let j = prevEpochId + 1; j < epochId; j++) {
                const type = markerTypes.get(j);

                dict.push(type !== undefined
                    ? gcEpochEntry(j << 2 | type)
                    : unknownGcEpochEntry(j));
            }
        }

        entries[i] = dict.length;
        dict.push(gcEpochEntry(epochs[i]));
        prevEpochId = epochId;
    }

    return entries;
}

function unknownGcEpochEntry(epochId: number): GcEpochDictEntry {
    return {
        type: 'unknown',
        epoch: epochId,
        color: typeColor.unknown
    };
}

// The lifespan bits of a GC value: 0 is no collection, 1 a minor one, 2 a major one
function gcEpochEntry(epoch: number): GcEpochDictEntry {
    const epochId = epoch >>> 2;

    if (epoch === 0) {
        return {
            type: 'none',
            epoch: epochId,
            color: typeColor.alive
        };
    }

    return epoch & 1
        ? {
            type: 'minor',
            epoch: epochId,
            color: typeColor['short-lived']
        }
        : {
            type: 'major',
            epoch: epochId,
            color: typeColor['long-lived']
        };
}

const normCodeTypeNames = {
    'unknown': 'Unknown',
    'ignition': 'Ignition',
    'baseline': 'Sparkplug',
    'maglev': 'Maglev',
    'turbofan': 'Turbofan'
};

export function createMemlineAllocationCodeTypeAttribute(
    _cpuproAllocationCodeType: AllocationCodeTypeVector | null,
    _cpuproAllocationCodeTypeNames: Record<number, string> | null,
    _cpuproAllocationContextInfo: AllocationContextInfoVector | null
): ProfileLineAllocationCodeTypeAttribute | null {
    if (!_cpuproAllocationCodeType) {
        return null;
    }

    const contextInfo = _cpuproAllocationContextInfo;
    const dict = Object.values(_cpuproAllocationCodeTypeNames || {})
        .map(name => normCodeTypeNames[name] || name);
    // Code types are indices of their names, which a byte keeps
    let values: Uint8Array;

    // Allocations of builtins and of VM states other than JS take their own code types, a VM state taking precedence
    // over a builtin it runs under (see contextInfoKind)
    if (contextInfo) {
        const builtinType = dict.push('Builtin') - 1;
        const otherType = dict.push('Other') - 1;

        values = allocationCodeTypes(
            asUint32Array(_cpuproAllocationCodeType),
            asUint32Array(contextInfo),
            builtinType,
            otherType
        );
    } else {
        values = new Uint8Array(_cpuproAllocationCodeType);
    }

    return {
        name: 'allocationCodeType',
        keys: values,
        entries: dictEntries(dict.length),
        dict
    };
}

// Owners and compilation stages of allocations: an allocation takes the compilation subject and the stage of the record
// it is allocated within. Records come by their allocation ranges, an enclosing one before those it encloses
// (see compareCompilationRecords), so ranges of nested records overwrite the enclosing one and an allocation takes
// the innermost record. Stages are an attribute; owners are runs of the allocations of records, which are few
export function createMemlineCompilationAttributes(
    compilations: CpuProCompilationRecord[] | null,
    _cpuproAllocationIds: AllocationIdVector | null,
    _cpuproAllocationIdsOrder: V8CpuProfileCpuproExtensions['_cpuproAllocationIdsOrder'] | null = null
): { owners: CompilationOwners | null; stage: ProfileLineAllocationCompilationStageAttribute | null } {
    if (!compilations?.length || !_cpuproAllocationIds) {
        return {
            owners: null,
            stage: null
        };
    }

    // Subjects and stages by their indices, the stages after the absent stage; every subject and stage has records,
    // so the dictionaries are dense
    const ownerDict: CpuProCompilationSubject[] = [];
    const stageDict = ['none'];

    for (let i = 0; i < compilations.length; i++) {
        const record = compilations[i];

        ownerDict[record.subject!.index] = record.subject!;
        stageDict[record.stage + 1] = record.name;
    }

    const ids = _cpuproAllocationIds;
    const firstId = consecutiveFirstId(ids, _cpuproAllocationIdsOrder);
    const stages = createDictIndexVector(ids.length, stageDict.length);
    const starts = new Uint32Array(compilations.length);
    const ends = new Uint32Array(compilations.length);

    // Allocations from the start to the end of a record; when IDs are consecutive, the range of IDs gives the range
    // of allocations without a search
    for (let i = 0; i < compilations.length; i++) {
        const record = compilations[i];

        if (record.allocationStart === null ||
            record.allocationEnd === null ||
            record.allocationEnd <= record.allocationStart
        ) {
            continue;
        }

        starts[i] = firstId !== undefined
            ? Math.min(Math.max(record.allocationStart - firstId + 1, 0), ids.length)
            : lowerBound(ids, record.allocationStart, true);
        ends[i] = firstId !== undefined
            ? Math.min(Math.max(record.allocationEnd - firstId + 1, 0), ids.length)
            : lowerBound(ids, record.allocationEnd, true);
        // PERF: A loop rather than fill, as records hold a few allocations and a call of fill costs more than its
        // writes: about 4 of 13 ms on 770K records in Node
        for (let j = starts[i]; j < ends[i]; j++) {
            stages[j] = record.stage + 1;
        }
    }

    // Owners per allocation, the index of the subject of the run of an allocation, for queries and views over allocations
    const owners = compilationOwners(compilations, starts, ends, ownerDict);

    return {
        owners: defineRunValues(owners, owners.subjects, ids.length),
        stage: {
            name: 'allocationCompilationStage',
            keys: stages,
            entries: dictEntries(stageDict.length),
            dict: stageDict
        }
    };
}

// Runs of the owners of allocations: records come by their starts, so the owner at an allocation is the subject of
// the innermost record over it
function compilationOwners(
    compilations: CpuProCompilationRecord[],
    starts: Uint32Array, // per record: the range of its allocations
    ends: Uint32Array,
    dict: CpuProCompilationSubject[]
): Omit<CompilationOwners, 'values'> {
    const subjects = new Uint32Array(compilations.length);

    for (let i = 0; i < compilations.length; i++) {
        subjects[i] = compilations[i].subject!.index;
    }

    const runs = intervalRuns(starts, ends, subjects);

    return {
        starts: runs.starts,
        ends: runs.ends,
        subjects: runs.groups,
        dict
    };
}

// Runs of allocations by their birth epochs, a run per marker: allocations of IDs above the last allocation ID of
// a marker, up to that of the next one, are born after its collection, so the run of a marker starts at the first of
// them and ends where the run of the next marker starts. An epoch of a collection right after another one, without
// allocations between them, is an empty run, and its marker stays as the place of the collection
export function createAllocationBirthEpochs(
    markers: AllocationGcEpoch[] | null,
    ids: AllocationIdVector | null,
    firstId: number | null // the first of consecutive allocation IDs, null when they aren't consecutive
): AllocationBirthEpochs | null {
    if (markers === null || ids === null) {
        return null;
    }

    const allocationCount = ids.length;
    // Per marker, the first allocation born after it, plus the end of the allocations
    const bounds = new Uint32Array(markers.length + 1);
    let start = 0;

    for (let i = 0; i < markers.length; i++) {
        const firstBornId = markers[i].lastAllocationId + 1;

        // Consecutive IDs give allocations by their IDs; other IDs are searched on from the epoch before, as markers
        // ascend
        if (firstId !== null) {
            start = Math.min(Math.max(firstBornId - firstId, 0), allocationCount);
        } else {
            start = lowerBoundFrom(ids, firstBornId, start);
        }

        bounds[i] = start;
    }

    bounds[markers.length] = allocationCount;

    const runs = {
        name: 'birthEpoch' as const,
        starts: bounds.subarray(0, markers.length),
        ends: bounds.subarray(1),
        groups: createUint32Progression(markers.length),
        dict: markers
    };

    return defineRunValues(runs, runs.groups, allocationCount);
}

// The values of runs of allocations, the group of the run of every allocation, -1 out of runs: materialized when
// read and released once no reader holds them
function defineRunValues<T extends { starts: Uint32Array; ends: Uint32Array }>(
    runs: T,
    groups: Uint32Array,
    allocationCount: number
) {
    let values: WeakRef<Int32Array> | null = null;

    Object.defineProperty(runs, 'values', {
        enumerable: true,
        get() {
            let vector = values?.deref();

            if (vector === undefined) {
                const { starts, ends } = runs;

                vector = new Int32Array(allocationCount).fill(-1);

                for (let i = 0; i < starts.length; i++) {
                    vector.fill(groups[i], starts[i], ends[i]);
                }

                values = new WeakRef(vector);
            }

            return vector;
        }
    });

    return runs as T & { readonly values: Int32Array };
}

// The first allocation ID when IDs are consecutive, so a range of IDs is a range of allocations
function consecutiveFirstId(
    ids: AllocationIdVector,
    order: V8CpuProfileCpuproExtensions['_cpuproAllocationIdsOrder'] | null
) {
    return order === 'consecutive'
        ? ids[0]
        : undefined;
}

// Values of an attribute per event, the dictionary indices of the entries of its keys, for queries and views over
// events: materialized when read and released once no reader holds them; keys a line takes later give them again
export function defineAttributeValues(attribute: ProfileLineAttributeKeys) {
    let keys: ProfileLineAttributeKeys['keys'] | null = null;
    let values: WeakRef<Uint8Array | Uint32Array> | null = null;

    Object.defineProperty(attribute, 'values', {
        enumerable: true,
        get() {
            let vector = keys === attribute.keys
                ? values?.deref()
                : undefined;

            if (vector === undefined) {
                const { entries } = attribute;

                keys = attribute.keys;
                vector = createDictIndexVector(keys.length, attribute.dict.length);

                for (let i = 0; i < keys.length; i++) {
                    vector[i] = entries[keys[i]];
                }

                values = new WeakRef(vector);
            }

            return vector;
        }
    });

    return attribute as ProfileLineAttribute;
}
