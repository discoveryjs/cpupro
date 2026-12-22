import { Dictionary } from './dictionary.js';
import type { Diagnose } from './diagnostics.js';
import { Ownership, UniformCompilationRecord, UniformTraceEvent } from './formats/types.js';
import { Profile } from './profile.mjs';
import type { HeapSnapshot } from './heap-snapshot.js';
import { FunctionRange } from './misc/parse-script-source-ranges.js';
import { ScriptCompilation } from './preprocessing/script-compilation.js';
import { SourceMetrics } from './misc/source-text-metrics.js';

export type TimeDeltaVector = number[] | Int32Array | Uint32Array | Float64Array;
export type SampleIdVector = number[] | Uint32Array;
export type MemorySampleSizeVector = number[] | Int32Array | Uint32Array | Float64Array;
export type LineNumberVector = number[] | Int32Array;
export type ColumnNumberVector = number[] | Int32Array;
export type ScriptOffsetVector = number[] | Int32Array;

export type AllocationIdVector = number[] | Uint32Array | Float64Array;
export type AllocationSizeVector = number[] | Uint32Array;
export type AllocationScriptIdVector = number[] | Uint32Array;
export type AllocationGcVector = number[] | Uint32Array;
// A collection (or the start of a profile) and the allocations it collected: epoch and type are those of GC values
// (epoch << 2 | type), the type 0 for the start, 1 for a minor GC and 2 for a major one, null when not given;
// allocations of IDs above lastAllocationId are born after it, null when the record marks no births
export type AllocationGcEpoch = {
    epoch: number;
    type: number | null;
    lastAllocationId: number | null;
    collectedAllocationIds: Uint32Array | null; // in the recorder's order, empty or null when none was collected
};
// A record of a collection marking the births after it
export type AllocationBirthMarker = AllocationGcEpoch & { lastAllocationId: number };
export type AllocationTypeVector = number[] | Uint32Array;
export type AllocationSpaceVector = number[] | Uint32Array;
export type AllocationCodeTypeVector = number[] | Uint32Array;
export type AllocationContextInfoVector = number[] | Uint32Array;

export type V8CpuProfile = {
    startTime: number;
    endTime: number;
    nodes: V8CpuProfileNode[] | V8CpuProfileNode<number>[];
    timeDeltas: TimeDeltaVector;
    samples: SampleIdVector;
    trace_ids?: Record<string, number>;
    lines?: LineNumberVector;
    columns?: ColumnNumberVector;
} & V8CpuProfileCpuproExtensions;
// FIXME: cpupro extensions (temporary)
export type V8CpuProfileCpuproExtensions = {
    _name?: string | null; // some profiles has a name
    _pid?: number;
    _tid?: number;
    _capture?: { id: string | number | null; isolate: string | null };
    _type?: 'memory' | 'time';
    _runtime?: RuntimeCode;
    _samplesInterval?: number;
    _samplePositions?: number[];
    _memoryGc?: number[];
    _memoryGcNames?: Record<number, string>;
    _memoryPos?: number[];
    _memoryType?: number[];
    _memoryTypeNames?: Record<number, string>;
    _memorySpace?: number[];
    _memorySpaceNames?: Record<number, string>;
    _callFrames?: V8CpuProfileCallFrame[];
    _callFrameCodes?: V8CpuProfileCallFrameCodes[];
    _scripts?: V8CpuProfileScript[];
    _executionContexts?: V8CpuProfileExecutionContext[];
    _heap?: {
        available: null | number;
        capacity: null | number;
        events: V8HeapEvent[];
    };
    // Combined profile extensions (CPU + memory allocation data)
    _cpuproAllocationMapping?: AllocationIdVector; // maps CPU sample index -> last allocation ID in range
    _cpuproAllocationIds?: AllocationIdVector; // sorted allocation IDs; all allocation vectors share this row order
    _cpuproAllocationIdsOrder?: 'consecutive' | 'ascending';
    _cpuproAllocationSizes?: AllocationSizeVector; // allocation sizes
    _cpuproAllocationScriptIds?: AllocationScriptIdVector; // allocation script ids in profile-local numeric domain
    _cpuproAllocationGc?: AllocationGcVector; // GC state (lower 2 bits) + epoch (upper bits)
    _cpuproAllocationGcEpochs?: AllocationGcEpoch[]; // records of collections by epoch, instead of _cpuproAllocationGc
    _cpuproAllocationTypes?: AllocationTypeVector; // V8 map type IDs
    _cpuproAllocationTypeNames?: Record<number, string>; // human-readable type names
    _cpuproAllocationSpaces?: AllocationSpaceVector; // V8 map space IDs
    _cpuproAllocationSpaceNames?: Record<number, string>; // human-readable space names
    _cpuproAllocationCodeType?: AllocationCodeTypeVector; // V8 map code type IDs
    _cpuproAllocationCodeTypeNames?: Record<number, string>; // human-readable code type names
    _cpuproAllocationLocations?: ScriptOffsetVector; // allocation script offsets
    _cpuproAllocationContextInfo?: AllocationContextInfoVector; // vm state + builtin id
    _cpuproAllocationBuiltinNames?: Record<number, string>; // human-readable builtin names
    _cpuproAllocationVmStateNames?: Record<number, string>; // human-readable vm state names
    _cpuproAllocationHeapObjectMap?: AllocationHeapObjectMap; // allocations alive in heap snapshots of the capture
}
// Pairs of the allocations alive in heap snapshots taken during a capture and the IDs of their objects in the snapshots
// (the IDs of nodes), in the order they came; an allocation comes once, again only if the IDs of objects were reset
export type AllocationHeapObjectMap = {
    allocationIds: Uint32Array;
    heapObjectIds: Uint32Array;
};
export type V8CpuProfileNode<TCallFrame = V8CpuProfileCallFrame> = {
    id: number;
    callFrame: TCallFrame;
    children?: number[];
    parent?: number; // profiles of traces give nodes a parent instead of children
    parentScriptOffset?: number;
    parentLineNumber?: number;
    parentColumnNumber?: number;
}
export type V8CpuProfileCallFrame = {
    scriptId: string | number;
    url: string | null;
    functionName: string | null;
    lineNumber: number;
    columnNumber: number;
    start?: number;
    end?: number;
}
export type V8CpuProfileExecutionContext = {
    origin: string;
    name: string;
}
export type V8CpuProfileScript = {
    id: number;
    url: string;
    source: string;
    sourceMapUrl?: string | null;
    sourceMap?: SourceMap | null;
    lineOffset?: number;
    columnOffset?: number;
}
export type V8CpuProfileFunction = {
    scriptId: number;
    name: string;
    start: number;
    end: number;
    line: number;
    column: number;
}
export type V8CpuProfileCallFrameCodes = {
    callFrame: number;
    codes: V8CpuProfileCallFrameCode[]
}
export type V8CpuProfileCallFrameCode = {
    tm: number;
    tier: V8CallFrameCodeType;
    specialized: boolean | undefined;
    size: number;
    positions: string;
    inlined: string;
    fns: number[];
    disassemble: V8CpuProfileDisassemble | undefined;
    deopt: V8CpuProfileDeopt | undefined;
    ic: V8CpuProfileICEntry[] | undefined;
}
export type V8CpuProfileDisassemble = {
    kind: string;
    compiler: V8CallFrameCodeType | `Unknown(${string})`;
    instructions: string | null;
    sections: { header: string; content: string; }[];
    raw: string;
}
export type V8CpuProfileDeopt = {
    tm: number;
    inliningId: number;
    scriptOffset: number;
    posText: string;
    reason: string;
    bailoutType: string;
}
export type V8CpuProfileICEntry = {
    tm: number;
    type: string;
    inliningId: number;
    scriptOffset: number;
    oldState: string;
    newState: string;
    map: string;
    key: string;
    modifier: string;
    slowReason: string;
}
export type V8HeapEvent = {
    tm: number;
    event: 'new' | 'delete';
    address: string;
    size: number;
}

export type RuntimeCode = // alphabetical order
    | 'chromium'
    | 'cynic'
    | 'deno'
    | 'edge'
    | 'electron'
    | 'firefox'
    | 'nodejs'
    | 'unknown'
    ;
export type V8CallFrameCodeType =
    | 'Ignition'
    | 'Sparkplug'
    | 'Maglev'
    | 'Turboprop'
    | 'Turbofan'
    | 'Unknown'
    ;
export type WellKnownName =
    | '(unknown)'
    | '(root)'
    | '(garbage collector)'
    | '(program)'
    | '(internals)'
    | '(idle)'
    | '(no samples)'
    | '(after profile end)'
    | '(parser)'
    | '(bytecode compiler)'
    | '(compiler)'
    | '(atomics wait)'
    | '(logging)'
    | '(idle external)'
    ;
export type WellKnownType = // alphabetical order
    | 'after-profile-end'
    | 'atomics-wait'
    | 'bytecode-compiler'
    | 'compiler'
    | 'internals'
    | 'gc'
    | 'idle-external'
    | 'idle'
    | 'logging'
    | 'no-samples'
    | 'parser'
    | 'program'
    | 'root'
    | 'unknown'
    ;

export type CpuProNode = CpuProCallFrame | CpuProModule | CpuProPackage | CpuProCategory | CpuProLocation;

export type CpuProSession = {
    name: string | null;
    runtime: RuntimeCode | null;
    startTime: string | null;
    source: string | null;
    dataOrigin: string | null;
    ownership: Ownership | null;
    processes: CpuProProcess[];
    defaultProcess: CpuProProcess | null;
    profiles: Profile[];
    defaultProfile: Profile | null;
    heapSnapshots: HeapSnapshot[];
    shared: {
        scripts: Dictionary['scripts'];
        locations: Dictionary['locations'];
        callFrames: Dictionary['callFrames'];
        modules: Dictionary['modules'];
        packages: Dictionary['packages'];
        categories: Dictionary['categories'];
        owners: Dictionary['owners'];
    };
}
export type CpuProProcess = {
    pid: number | null;
    name: string | null;
    session: CpuProSession;
    threads: CpuProThread[];
}
export type CpuProThread = {
    pid: number | null;
    tid: number | null;
    name: string | null;
    isolate?: string | null;
    process: CpuProProcess | null;
    profiles: Profile[];
    heapSnapshots: HeapSnapshot[];
    scripts: CpuProThreadScript[];
    events: UniformTraceEvent[];
    compilations?: CpuProCompilationRecord[];
    compilationSubjects?: CpuProCompilationSubject[];
    compilationStages?: string[]; // names of the compilation records in the order they are met
    counters: CpuProCounterEntry[];
    userTimings: UniformTraceEvent[]; // subset of user defined events, e.g. cat="blink.user_timing" in Chromium traces
}

// A script of a thread with the fields of its input record but the source map, which source mapping takes
// from the input, linked to the script of a profile having its id
export type CpuProThreadScript = Omit<V8CpuProfileScript, 'id' | 'source' | 'sourceMap'> & {
    id: number | string;
    source: string | null;
    script: CpuProScript | null;
    compilation: ScriptCompilation | null;
};

export type CpuProCompilationRecord = UniformCompilationRecord & {
    event: UniformTraceEvent | null;
    callFrame: CpuProCallFrame | null; // the call frame of the record's subject
    subject: CpuProCompilationSubject | null; // given by prepareCompilationSubjects
    stage: number; // the index of the record's stage in the compilation stages of its thread
};

// A compiled range of a script and the records of its compilations, which its call frame follows from
export type CpuProCompilationSubject = {
    index: number; // among the compilation subjects of the thread
    scriptId: number | null;
    start: number | null;
    end: number | null;
    functionName: string | null;
    callFrame: CpuProCallFrame | null;
    state: string;
    activated: boolean;
    sourceSize: number | null;
    records: CpuProCompilationRecord[];
    events: number;
};

export type CpuProCounterEntry = {
    name: string;
    thread: CpuProThread;
    unit: string | null;
    values: {
        counter: CpuProCounterEntry;
        tm: number;
        value: number;
        event: UniformTraceEvent | null;
    }[];
}

export type SourceMap = {
    version: string;
    mappings: string;
    sources: string[];
    names: string[];
    file: string;
    sourceRoot?: string;
    sourcesContent?: (string | null)[];
}

export type CpuProCallFrameKind = // alphabetical order
    | 'builtin'
    | 'bytecode'
    | 'cpp'
    | 'function'
    | 'ic'
    | 'lib'
    | 'regexp'
    | 'root'
    | 'script'
    | 'vm-state'
    | 'unknown'
    ;
export type CpuProCallFrame = {
    id: number;
    script: CpuProScript | null;
    name: string;
    origName: string;
    kind: CpuProCallFrameKind;
    line: number;
    column: number;
    loc: string | null;
    start: number;
    end: number;
    regexp: string | null;
    location: CpuProLocation; // location based on line and column
    noLocLocation: CpuProLocation | null; // signals of the call frame at an unknown place in its code, e.g. calls
                                          // of nested call frames without call coordinates, unlike its start
                                          // (location); added by the first such signal
    module: CpuProModule;
    package: CpuProPackage;
    category: CpuProCategory;
}

export type CpuProLocation = {
    id: number;
    callFrame: CpuProCallFrame;
    script: CpuProScript | null;
    scriptOffset: number; // -1 if not available
    line: number;          // -1 if not available
    column: number;        // -1 if not available
}

export type ModuleType = // alphabetical order
    | 'blocking'
    | 'bundle'
    | 'chrome-extension'
    | 'compilation'
    | 'deno'
    | 'electron'
    | 'gc'
    | 'idle'
    | 'internals'
    | 'logging'
    | 'node'
    | 'program'
    | `protocol-${string}`
    | 'regexp'
    | 'root'
    | 'script'
    | 'unknown'
    | 'v8'
    | 'wasm'
    | 'webpack/runtime'
    ;
export type CpuProModule = {
    id: number; // starts with 1
    type: ModuleType;
    name: string | null;
    path: string | null;
    script: CpuProScript | null;
    category: CpuProCategory;
    package: CpuProPackage;
    packageRelPath: string | null;
    owner: CpuProOwner;
}

export type PackageType = // alphabetical order
    | 'blocking'
    | 'chrome-extension'
    | 'compilation'
    | 'deno'
    | 'devtools'
    | 'electron'
    | 'gc'
    | 'idle'
    | 'internals'
    | 'logging'
    | 'node'
    | 'program'
    | 'regexp'
    | 'root'
    | 'script'
    | 'unknown'
    | 'wasm'
    | 'webpack/runtime'
    ;
export type PackageRegistry = // alphabetical order
    | 'denoland'
    | 'github'
    | 'jsr'
    | 'npm'
    ;
export type CDN = // alphabetical order
    | 'denoland'
    | 'esmsh'
    | 'github'
    | 'jsdelivr'
    | 'jspm'
    | 'jsr'
    | 'npm'
    | 'skypack'
    | 'unpkg'
    ;
export type PackageProviderEndpoint = {
    registry: PackageRegistry;
    pattern: RegExp;
}
export type PackageProvider = {
    cdn: CDN;
    endpoints: PackageProviderEndpoint[];
}
export type CpuProPackage = {
    id: number; // starts with 1
    type: PackageType;
    name: string;
    shortName: string;
    version: string | null;
    registry: PackageRegistry | null;
    cdn: CDN | null;
    path: string | null;
    category: CpuProCategory;
}

export type CpuProCategory = {
    id: number;
    name: string;
}

export type CpuProOwner = {
    id: number; // starts with 1
    name: string;
}

export type CpuProScript = {
    id: number;
    url: string;
    source: string | null;
    lineOffset: number;
    columnOffset: number;
    sourceMapUrl: string | null;
    sourceMap: SourceMap | null;
    originals: readonly CpuProScript[]; // of the sources of the source map, by their index in the sources
    module: CpuProModule;
    callFrames: CpuProCallFrame[];
    functionRanges: FunctionRange[] | null;
    sourceMetrics: SourceMetrics | null;
    originalFor: CpuProScript | null;
}
export interface IProfileScriptsMap {
    diagnose: Diagnose;
    inputScripts: Set<CpuProScript>; // the scripts given with the profile
    get(scriptId: number | string): CpuProScript | undefined;
    has(scriptId: number | string): boolean;
    set(scriptId: number | string, script: CpuProScript): void;
    resolveScript(scriptId: number, url?: string | null, source?: string | null): CpuProScript | null;
    normalizeScriptId(scriptId: string | number): number;
}

export type CpuProCallFrameCodes = {
    callFrame: CpuProCallFrame;
    topTierWeight: number;
    topTier: V8CallFrameCodeType;
    hotness: 'cold' | 'warm' | 'hot';
    codes: CpuProCallFrameCode[];
}
export type CpuProCallFrameCode = {
    tm: number;
    callFrame: CpuProCallFrame;
    callFrameCodes: CpuProCallFrameCodes;
    tier: V8CallFrameCodeType;
    duration: number;
    segments: { tm: number; duration: number }[] | null;
    positions: string;
    inlined: string;
    fns: CpuProCallFrame[];
    disassemble?: V8CpuProfileDisassemble;
}
