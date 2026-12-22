// See: https://github.com/v8/v8/blob/master/src/inspector/js_protocol.json

import { getNumericArrayOrder } from './utils.js';
import { isInt32Vector, isNumberVector, isUint32Vector } from '../misc/utils.js';
import { type Diagnose, diagnoseToConsole } from '../diagnostics.js';
import { extractTraceHeapSnapshots } from './heap-snapshot.js';
import {
    type AllocationsEntry,
    type ChunkAllocationData,
    createGcEpochs,
    decodeChunkVector,
    traceEventsToAllocations
} from './chromium-trace-allocations.js';
import type {
    Ownership,
    UniformCompilationRecord,
    UniformProcess,
    UniformProfilingSession,
    UniformThread,
    UniformTraceEvent
} from './types.js';
import type {
    AllocationGcEpoch,
    AllocationIdsByGc,
    AllocationIdVector,
    ColumnNumberVector,
    LineNumberVector,
    SourceMap,
    TimeDeltaVector,
    V8CpuProfile,
    V8CpuProfileScript
} from '../types.js';

export type ChromiumTraceEventsMetadata = {
    startTime?: string;
    source?: string;
    dataOrigin?: string;
    sourceMaps?: ProfileSourceMap[];
    ownership?: Ownership;
    allocations?: AllocationsEntry[];
    allocationVectors?: AllocationVectorEntry[];
};
// TEMPORARY: the superseded jsonxl trace layout moves ProfileChunk allocation vectors into metadata, leaving null
// in the chunks: one vector per producer and name, e.g. "allocationSamples.ids" or "allocationGc.9", holding
// the concatenation over the producer's chunks in trace order. The producer is the isolate of the chunks, which
// several threads may emit, or the pid and tid of the chunk events when chunks name no isolate
type AllocationVectorEntry = {
    isolate?: string;
    pid: number;
    tid: number;
    name: string;
    data: TraceVector;
};
export type ChromiumTraceEventsSource = {
    traceEvents: ChromiumTraceEvent[];
    metadata?: ChromiumTraceEventsMetadata;
};

type EventChannel = {
    thread: UniformThread;
    events: UniformThread['events'];
    userTimings: UniformThread['userTimings'];
    traceEventsBE: Map<string | number, UniformTraceEvent>;
    traceEventsSF: Map<string | number, UniformTraceEvent>;
    scripts: Map<number, V8CpuProfileScript>;
}
type ProfileSourceMap = {
    url: string;
    sourceMapUrl: string;
    sourceMap: SourceMap;
}
type ScriptCatchupEventData = {
    scriptId: number;
    url: string;
    sourceText: string;
    sourceMapUrl: string;
    lineOffset?: number;
    columnOffset?: number;
    splitCount?: number;
    splitIndex?: number;
}
type ScriptSourceChunks = Map<V8CpuProfileScript, {
    splitCount: number;
    chunks: Map<number, string>;
}>;
// A vector of a trace is decoded into the 32-bit integer vector of its values whatever its form: a decoder
// (e.g. jsonxl) chooses a typed array by the range of the values, regardless of whether they are signed
type TraceVector = number[] | Int32Array | Uint32Array | Float64Array;
type CompilationAllocationEventData = {
    isolate?: string;
    scriptId?: number;
    start?: number;
    end?: number;
    line?: number;
    column?: number;
    startAllocationId?: number;
    endAllocationId?: number;
};
type ChromiumTraceProfileChunkEventData = ChunkAllocationData & {
    cpuProfile: V8CpuProfile;
    timeDeltas: TimeDeltaVector;
    lines: LineNumberVector;
    columns: ColumnNumberVector;
    startTime: number;
    endTime: number;
    allocationSampleIds?: AllocationIdVector | Int32Array;
};
type ChromiumTraceProfileData = {
    pid: number;
    tid: number;
    capture: NonNullable<V8CpuProfile['_capture']>;
    eventChannel: EventChannel;
    startTime: number;
    endTime: number;
    chunks: ChromiumTraceProfileChunkEventData[];
    samples: number;
    hasLineColumns: boolean;
    hasAllocationsMapping: boolean;
}

interface ChromiumTraceEvent {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args: { [key: string]: any };
    name: string;
    cat: string;
    pid: number;
    tid: number;
    ts: number;
    ph: string;
    dur?: number;
    tdur?: number;
    tts?: number;
    id?: string | number;
    id2?: { local: string | number };
}

export function isChromiumPerformanceProfile(data: unknown): data is ChromiumTraceEventsSource {
    if (!Array.isArray(data)) {
        // JSON Object Format
        return typeof data === 'object' && data !== null && 'traceEvents' in data
            ? isChromiumPerformanceProfile(data.traceEvents)
            : false;
    }

    if (data.length === 0) {
        return true;
    }

    const first = data[0];

    if (!('pid' in first && 'tid' in first && 'ph' in first && 'cat' in first)) {
        return false;
    }

    return true;
}

function getEventThreadId(event: { pid: number; tid: number }): string {
    return `${event.pid}:${event.tid}`;
}

function getOrCreateProcess(event: ChromiumTraceEvent, processes: Map<number, UniformProcess>): UniformProcess {
    let process = processes.get(event.pid);

    if (!process) {
        processes.set(event.pid, process = {
            pid: event.pid,
            name: null
        });
    }

    return process;
};

// Event channels by the pid and tid of their thread, in the order of creation
class EventChannels {
    #channels: EventChannel[] = [];
    #channelsByPid = new Map<number, Map<number, EventChannel>>();
    #lastChannel: EventChannel | null = null;

    values() {
        return this.#channels;
    }

    getOrCreate(event: { pid: number; tid: number }): EventChannel {
        const { pid, tid } = event;
        const lastChannel = this.#lastChannel;

        // PERF: Events of a thread come in runs, so the channel of the previous event is checked before a lookup
        if (lastChannel !== null && lastChannel.thread.tid === tid && lastChannel.thread.pid === pid) {
            return lastChannel;
        }

        let channelsByTid = this.#channelsByPid.get(pid);

        if (channelsByTid === undefined) {
            channelsByTid = new Map();
            this.#channelsByPid.set(pid, channelsByTid);
        }

        let eventChannel = channelsByTid.get(tid);

        if (eventChannel === undefined) {
            const events: UniformTraceEvent[] = [];
            const userTimings: UniformTraceEvent[] = [];

            eventChannel = {
                thread: {
                    pid,
                    tid,
                    name: null,
                    isolate: null,
                    scripts: [],
                    events,
                    userTimings
                },
                events,
                userTimings,
                traceEventsBE: new Map(),
                traceEventsSF: new Map(),
                scripts: new Map()
            };
            channelsByTid.set(tid, eventChannel);
            this.#channels.push(eventChannel);
        }

        this.#lastChannel = eventChannel;

        return eventChannel;
    }
}

function getEventId(event: ChromiumTraceEvent, ph: string): string | number | null {
    if (ph === 'b' || ph === 'e') {
        const id = event.id ?? event.id2?.local ?? null;
        return id !== null ? `${event.name}:${id}` : null;
    }

    if (ph === 's' || ph === 'f') {
        return event.id ?? null;
    }

    return null;
}

// Repeated identical deliveries are normal; differing content is a suspected V8 tracing defect
function isConflictingSource(script: V8CpuProfileScript, source: string) {
    return typeof script.source === 'string' && script.source !== source;
}

function applyScriptSourceText(
    diagnose: Diagnose,
    scriptSourceChunks: ScriptSourceChunks,
    script: V8CpuProfileScript,
    event: ChromiumTraceEvent,
    props: ScriptCatchupEventData
) {
    const { sourceText } = props;
    const origin = { scriptId: script.id, pid: event.pid, tid: event.tid };

    if (typeof sourceText !== 'string') {
        diagnose('warn', 'Ignoring script source of a non-string type', {
            ...origin,
            type: typeof sourceText
        });
        return;
    }

    if (event.name === 'ScriptCatchup') {
        const pending = scriptSourceChunks.get(script);

        if (isConflictingSource(script, sourceText)) {
            diagnose('warn', 'Script source redelivered with different content', origin);
        }

        if (pending) {
            diagnose('warn', 'Script source snapshot discards incomplete chunks', {
                ...origin,
                received: pending.chunks.size,
                splitCount: pending.splitCount
            });
        }

        script.source = sourceText;
        scriptSourceChunks.delete(script);
        return;
    }

    const { splitCount = 0, splitIndex = -1 } = props;

    if (!Number.isInteger(splitCount) || splitCount <= 0 ||
        !Number.isInteger(splitIndex) || splitIndex < 0 || splitIndex >= splitCount) {
        diagnose('warn', 'Ignoring script source chunk with invalid split metadata', {
            ...origin,
            splitCount,
            splitIndex
        });
        return;
    }

    let sourceChunks = scriptSourceChunks.get(script);

    if (sourceChunks && sourceChunks.splitCount !== splitCount) {
        diagnose('warn', 'Script source split count changed, dropping incomplete chunks', {
            ...origin,
            splitCount: sourceChunks.splitCount,
            newSplitCount: splitCount,
            received: sourceChunks.chunks.size
        });
    }

    if (!sourceChunks || sourceChunks.splitCount !== splitCount) {
        scriptSourceChunks.set(script, sourceChunks = { splitCount, chunks: new Map() });
    }

    const previousChunk = sourceChunks.chunks.get(splitIndex);

    if (previousChunk !== undefined && previousChunk !== sourceText) {
        diagnose('warn', 'Script source chunk redelivered with different content', {
            ...origin,
            splitIndex
        });
    }

    sourceChunks.chunks.set(splitIndex, sourceText);

    if (sourceChunks.chunks.size === splitCount) {
        let source = '';

        for (let index = 0; index < splitCount; index++) {
            source += sourceChunks.chunks.get(index)!;
        }

        if (isConflictingSource(script, source)) {
            diagnose('warn', 'Script source redelivered with different content', origin);
        }

        script.source = source;
        scriptSourceChunks.delete(script);
    }
}

function addTraceEventToThread(
    diagnose: Diagnose,
    eventChannels: EventChannels,
    event: ChromiumTraceEvent,
    ph: string, // ph and cat of the event, read once by the caller
    cat: string,
    data: unknown,
    sampleTraceId: number | null = null
) {
    const thread = eventChannels.getOrCreate(event);
    const name = event.name;
    const traceEvent: UniformTraceEvent = {
        name,
        cat,
        tm: event.ts,
        duration: event.dur || 0,
        eventId: null,
        sampleTraceId,
        data
    };
    // traceEvent.event = event;

    // PERF: Most events are complete ones, which pair with no other event, so only the begin and end events
    // take an id to be paired
    if (ph === 'b' || ph === 'e' || ph === 's' || ph === 'f') {
        const eventId = getEventId(event, ph);
        const eventMap = ph === 'b' || ph === 'e'
            ? thread.traceEventsBE
            : thread.traceEventsSF;

        if (ph === 'e' || ph === 'f') {
            if (eventId === null) {
                diagnose('warn', 'Ignoring end event without id', {
                    cat,
                    name,
                    pid: event.pid,
                    tid: event.tid
                });
                return;
            }

            const startEvent = eventMap.get(eventId);

            if (startEvent) {
                startEvent.duration = traceEvent.tm - startEvent.tm;
                eventMap.delete(eventId);
                return;
            } else {
                diagnose('warn', 'Could not find start event for end event', {
                    eventId,
                    cat,
                    name,
                    pid: event.pid,
                    tid: event.tid
                });
                traceEvent.duration = traceEvent.tm;
                traceEvent.tm = -1;
            }
        } else {
            if (eventId === null) {
                diagnose('warn', 'Ignoring begin event without id', {
                    cat,
                    name,
                    pid: event.pid,
                    tid: event.tid
                });
                return;
            }

            eventMap.set(eventId, traceEvent);
            traceEvent.duration = -1;
        }

        traceEvent.eventId = eventId;
    }

    if (cat === 'blink.user_timing') {
        thread.userTimings.push(traceEvent);
    } else {
        thread.events.push(traceEvent);
    }
}

export function extractFromChromiumPerformanceProfile(
    events: ChromiumTraceEventsSource | ChromiumTraceEventsSource['traceEvents'],
    diagnose: Diagnose = diagnoseToConsole
): UniformProfilingSession {
    const profileDataByTid = new Map<string, ChromiumTraceProfileData>();
    const profileDataById = new Map<string, ChromiumTraceProfileData>();
    const profileDataByIsolate = new Map<string, ChromiumTraceProfileData>();
    const profiles: V8CpuProfile[] = [];
    const profileEvents: ChromiumTraceEvent[] = [];

    // Maps pid/tid pairs to thread names
    const processesMap = new Map<number, UniformProcess>();
    const eventChannels = new EventChannels();
    const scriptSourceChunks: ScriptSourceChunks = new Map();

    // Metadata and source maps
    let metadata: ChromiumTraceEventsMetadata = {};
    let sourceMaps: ProfileSourceMap[] = [];
    const sourceMapByUrl = new Map<string, ProfileSourceMap>();
    const sourceMapByUrlDuplicates = new Set<string>();
    const sourceMapBySourceMapUrl = new Map<string, ProfileSourceMap>();

    // Heap snapshots of the trace object's metadata
    const heapSnapshots = extractTraceHeapSnapshots(events, diagnose);

    // JSON Object Format
    if ('traceEvents' in events) {
        metadata = events.metadata || {};
        sourceMaps = metadata.sourceMaps || [];
        events = events.traceEvents;
    }

    // Index source maps by URL for quick lookup
    for (const sourceMap of sourceMaps) {
        if (sourceMap.sourceMapUrl) {
            sourceMapBySourceMapUrl.set(sourceMap.sourceMapUrl, sourceMap);
        }

        if (sourceMap.url && !sourceMapByUrlDuplicates.has(sourceMap.url)) {
            if (sourceMapByUrl.has(sourceMap.url)) {
                // when several source maps have the same URL, we cannot reliably resolve them, so we ignore all of them
                sourceMapByUrlDuplicates.add(sourceMap.url);
                sourceMapByUrl.delete(sourceMap.url);
            } else {
                sourceMapByUrl.set(sourceMap.url, sourceMap);
            }
        }
    }

    // Filter only necessary events and sort them since the events do not have
    // to be in timestamp-sorted order
    events = events
        .slice()
        .sort((a, b) => a.ts - b.ts);

    for (const event of events) {
        switch (event.name) {
            case 'CpuProfile': {
                // a profile of a single CpuProfile event (an earlier trace layout) is not extracted
                break;
            }

            case 'Profile': {
                const data = event.args.data as Partial<V8CpuProfile> & { isolate?: string };
                const profileId = `${event.pid}:${event.id}`;
                const eventChannel = eventChannels.getOrCreate(event);
                const threadId = getEventThreadId(event);
                const profileData: ChromiumTraceProfileData = {
                    eventChannel,
                    pid: event.pid,
                    tid: event.tid,
                    capture: { id: event.id ?? null, isolate: data.isolate ?? null },
                    startTime: data.startTime || 0,
                    endTime: 0,
                    chunks: [],
                    samples: 0,
                    hasLineColumns: false,
                    hasAllocationsMapping: false
                };

                profileEvents.push(event);

                profileDataById.set(profileId, profileData);
                profileDataByTid.set(threadId, profileData);

                if (data.isolate) {
                    eventChannel.thread.isolate = data.isolate;
                    profileDataByIsolate.set(data.isolate, profileData);
                }
                break;
            }

            case 'thread_name': {
                eventChannels.getOrCreate(event).thread.name = event.args.name;
                break;
            }

            case 'process_name': {
                getOrCreateProcess(event, processesMap).name = event.args.name;
                break;
            }

            case 'ScriptCatchup':
            case 'LargeScriptCatchup': {
                const eventChannel = eventChannels.getOrCreate(event);
                const scripts = eventChannel.scripts;
                const props = event.args.data as unknown as ScriptCatchupEventData;
                const scriptId = Number(props.scriptId);
                let script = scripts.get(scriptId);

                if (!script) {
                    scripts.set(scriptId, script = {
                        id: scriptId,
                        url: null as unknown as string,
                        source: null as unknown as string,
                        sourceMapUrl: null,
                        sourceMap: null,
                        lineOffset: 0,
                        columnOffset: 0
                    });
                    eventChannel.thread.scripts.push(script);
                }

                for (const key of Object.keys(props)) {
                    switch (key) {
                        case 'url':
                            script[key] = props[key];
                            break;

                        case 'lineOffset':
                        case 'columnOffset':
                            script[key] = props[key];
                            break;

                        case 'sourceMapUrl':
                            script.sourceMapUrl = props.sourceMapUrl;
                            break;

                        case 'sourceText':
                            applyScriptSourceText(
                                diagnose,
                                scriptSourceChunks,
                                script,
                                event,
                                props
                            );
                            break;
                    }
                }
                break;
            }

            case 'MinorGC':
            case 'MajorGC': {
                eventChannels.getOrCreate(event).events.push({
                    name: event.name,
                    cat: event.cat,
                    tm: event.ts,
                    duration: event.dur ?? 0,
                    eventId: null,
                    sampleTraceId: null,
                    data: event.args
                });

                break;
            }

            case 'ProfileChunk': {
                const chunk: ChromiumTraceProfileChunkEventData = event.args.data;

                profileEvents.push(event);

                // Allocation chunks may be emitted by a different process. Their pid/id
                // identify the producer; isolate identifies the profile receiving the data.
                const profileData = chunk.isolate
                    ? profileDataByIsolate.get(chunk.isolate)
                    : profileDataById.get(`${event.pid}:${event.id}`);

                if (!profileData) {
                    diagnose('warn', 'Ignoring ProfileChunk for undeclared Profile', {
                        pid: event.pid,
                        id: event.id
                    });
                    continue;
                }

                prepareChunkVectors(chunk);
                profileData.chunks.push(chunk);
                profileData.hasLineColumns ||= isInt32Vector(chunk.lines) && isInt32Vector(chunk.columns);
                profileData.hasAllocationsMapping ||= isNumberVector(chunk.allocationSampleIds) && chunk.allocationSampleIds.length > 0;

                const { cpuProfile, endTime } = chunk;

                if (cpuProfile) {
                    profileData.samples += cpuProfile.samples?.length ?? 0;
                }

                if (endTime && endTime > profileData.endTime) {
                    profileData.endTime = endTime;
                }

                break;
            }

            default: {
                // PERF: Events of a trace take many shapes, which makes every read of their fields a megamorphic
                // lookup, so each field is read once, for addTraceEventToThread() as well
                const { ph, cat, args } = event;
                let sampleTraceId: number | null = null;
                let data: unknown = null;

                // flow events (s/f) are not used
                if (ph === 's' || ph === 'f') {
                    continue;
                }

                if (cat === 'disabled-by-default-devtools.timeline' &&
                    event.name === 'UpdateCounters') {
                    addTraceEventToThread(diagnose, eventChannels, event, ph, cat, args.data);
                    break;
                }

                // PERF: Compilation events of V8 take no sample trace id, which the inspector of Blink gives to its
                // events, so their args aren't searched for one; the args of an event take several lookups of many
                // shapes, and compilation events are about half of the events of a trace that records them
                if (cat === 'disabled-by-default-v8.compile' ||
                    cat === 'disabled-by-default-v8.compilation_allocations') {
                    addTraceEventToThread(diagnose, eventChannels, event, ph, cat, args);
                    break;
                }

                if ('sampleTraceId' in args) {
                    sampleTraceId = args.sampleTraceId;
                    data = args;
                } else if (typeof args.data?.sampleTraceId === 'number') {
                    sampleTraceId = args.data.sampleTraceId;
                    data = args.data;
                } else if (typeof args.beginData?.sampleTraceId === 'number') {
                    sampleTraceId = args.beginData.sampleTraceId;
                    data = args.beginData;
                }

                if (sampleTraceId !== null) {
                    addTraceEventToThread(diagnose, eventChannels, event, ph, cat, data, sampleTraceId);
                } else if (cat === 'blink.user_timing') {
                    if (ph === 'b' || ph === 'e') {
                        addTraceEventToThread(
                            diagnose,
                            eventChannels,
                            event,
                            ph,
                            cat,
                            args,
                            args?.traceId || null
                        );
                    }
                } else if (ph === 'X' || ph === 'b' || ph === 'e') {
                    addTraceEventToThread(diagnose, eventChannels, event, ph, cat, args);
                }
            }
        }
    }

    for (const [script, { splitCount, chunks }] of scriptSourceChunks) {
        diagnose('warn', 'Incomplete script source chunks left after extraction', {
            scriptId: script.id,
            url: script.url,
            splitCount,
            received: chunks.size
        });
    }

    for (const { thread } of eventChannels.values()) {
        const compilations = extractCompilations(thread, diagnose);

        if (compilations.length > 0) {
            thread.compilations = compilations;
        }
    }

    // Allocations come stored as entries in metadata, or are taken into entries from the chunks of captures
    const allocations = metadata.allocations ?? traceEventsToAllocations(profileEvents, diagnose);
    const allocationsByCapture = new Map<string, AllocationsEntry>();

    if (metadata.allocationVectors !== undefined) {
        adaptAllocationVectors(allocations, profileEvents, metadata.allocationVectors, diagnose);
    }

    for (const entry of allocations) {
        allocationsByCapture.set(entry.isolate ?? `${entry.pid}:${entry.tid}`, entry);
    }

    for (const profileData of profileDataById.values()) {
        const { pid, tid, eventChannel, startTime, endTime, chunks, samples } = profileData;
        const { thread } = eventChannel;
        const profile: V8CpuProfile = {
            _name: thread.name,
            _pid: pid,
            _tid: tid,
            _capture: profileData.capture,
            startTime,
            endTime,
            nodes: [],
            samples: buildChunkedArray('samples', chunks, samples, Uint32Array),
            timeDeltas: buildChunkedArray('timeDeltas', chunks, samples, Int32Array),
            trace_ids: {},
            lines: undefined,
            columns: undefined
        };

        if (thread.scripts) {
            const scripts = Array.from(thread.scripts.values());

            profile._scripts = scripts;
            attachSourceMapsToScripts(scripts, sourceMapByUrl, sourceMapBySourceMapUrl);
        }

        appendCpuProfileChunks(profile, chunks);

        if (profileData.hasLineColumns) {
            profile.lines = buildChunkedArray('lines', chunks, samples, Int32Array);
            profile.columns = buildChunkedArray('columns', chunks, samples, Int32Array);
        }

        if (profileData.hasAllocationsMapping) {
            profile._cpuproAllocationMapping = buildChunkedArray('allocationSampleIds', chunks, samples, Uint32Array);
        }

        const allocationsEntry = allocationsByCapture.get(profileData.capture.isolate ?? `${pid}:${tid}`);

        if (allocationsEntry !== undefined) {
            readAllocationsEntry(profile, allocationsEntry, diagnose);
        }

        profiles.push(profile);
    }

    return {
        name: null,
        runtime: 'unknown',
        startTime: metadata.startTime ?? null,
        source: metadata.source ?? null,
        dataOrigin: metadata.dataOrigin ?? null,

        buildId: null,
        setupId: null,
        scenarioId: null,

        processes: [...processesMap.values()],
        threads: eventChannels.values()
            .map(({ thread }) => thread)
            .sort((a, b) => a.pid - b.pid || a.tid - b.tid),

        profiles,
        heapSnapshots,

        ownership: metadata.ownership ?? null
    };
}

function extractCompilations(
    thread: UniformThread,
    diagnose: Diagnose
): UniformCompilationRecord[] {
    const source = 'disabled-by-default-v8.compilation_allocations';
    const records: UniformCompilationRecord[] = [];
    const { events } = thread;
    let isolate = thread.isolate ?? null;
    let conflictingIsolates = false;

    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
        const event = events[eventIndex];

        if (event.cat !== source) {
            if (!event.cat.includes(source)) {
                continue;
            }

            const categories = event.cat.split(',');
            if (!categories.includes(source)) {
                continue;
            }
        }

        const data = (event.data as { data?: CompilationAllocationEventData } | null)?.data;

        if (data?.isolate) {
            if (isolate !== null && isolate !== data.isolate) {
                conflictingIsolates = true;
            }

            isolate ??= data.isolate;
        }

        // The source event has one owner. Persist its index, not a second object path;
        // the model links its records to the events.
        records.push({
            name: event.name,
            tm: event.tm >= 0 ? event.tm : null,
            duration: event.duration >= 0 ? event.duration : null,
            scriptId: data?.scriptId ?? null,
            start: data?.start ?? null,
            end: data?.end ?? null,
            line: data?.line ?? null,
            column: data?.column ?? null,
            functionName: null,
            allocationStart: data?.startAllocationId ?? null,
            allocationEnd: data?.endAllocationId ?? null,
            eventIndex
        });
    }

    // Do not invent a combined identity for inconsistent input. Source isolate values
    // remain recoverable through eventIndex, but automatic binding must remain unresolved.
    if (conflictingIsolates) {
        diagnose('warn', 'Conflicting compilation isolates for thread', {
            pid: thread.pid,
            tid: thread.tid
        });
    }

    thread.isolate = conflictingIsolates ? null : isolate;

    return records;
}

// TEMPORARY: the superseded jsonxl layout stores the allocation vectors of chunks in metadata by producer, leaving null
// in the chunks: the isolate of the chunks, or the pid/tid of their events when the chunks or the stored vectors name
// none. The vectors of a producer are taken into the entry of the capture of its chunks
function adaptAllocationVectors(
    entries: AllocationsEntry[],
    profileEvents: ChromiumTraceEvent[],
    vectorEntries: AllocationVectorEntry[],
    diagnose: Diagnose
) {
    const entriesByCapture = new Map<string, AllocationsEntry>();
    const captureByProfileId = new Map<string, string>();
    const producersByEntry = new Map<AllocationsEntry, Set<string>>();
    const vectorsByProducer = new Map<string, { samples: Record<string, TraceVector>; gc: Map<number, Uint32Array> }>();

    for (const entry of entries) {
        entriesByCapture.set(entry.isolate ?? `${entry.pid}:${entry.tid}`, entry);
    }

    for (const { isolate, pid, tid, name, data } of vectorEntries) {
        const producer = isolate ?? `${pid}:${tid}`;
        let vectors = vectorsByProducer.get(producer);

        if (vectors === undefined) {
            vectorsByProducer.set(producer, vectors = { samples: {}, gc: new Map() });
        }

        if (name.startsWith('allocationSamples.')) {
            vectors.samples[name.slice('allocationSamples.'.length)] = data;
        } else if (name.startsWith('allocationGc.')) {
            vectors.gc.set(Number(name.slice('allocationGc.'.length)), decodeChunkVector(data, Uint32Array));
        }
    }

    for (const event of profileEvents) {
        const data = event.args.data;

        if (event.name === 'Profile') {
            captureByProfileId.set(`${event.pid}:${event.id}`, data.isolate ?? `${event.pid}:${event.tid}`);
            continue;
        }

        const { isolate, allocationSamples, allocationGc } = data as ChromiumTraceProfileChunkEventData;

        if (allocationSamples?.ids === null || (allocationGc && Object.values(allocationGc).includes(null))) {
            const entry = entriesByCapture.get(isolate ?? captureByProfileId.get(`${event.pid}:${event.id}`) ?? '');

            if (entry !== undefined) {
                const producers = producersByEntry.get(entry) ?? new Set<string>();
                const threadProducer = `${event.pid}:${event.tid}`;
                let producer = isolate ?? threadProducer;

                // vectors stored before they named the isolate are keyed by the pid and tid of the chunk events,
                // even when the chunks name their isolate
                if (!vectorsByProducer.has(producer) && vectorsByProducer.has(threadProducer)) {
                    producer = threadProducer;
                }

                producers.add(producer);
                producersByEntry.set(entry, producers);
            }
        }
    }

    for (const [entry, producers] of producersByEntry) {
        const { pid, tid } = entry;
        const stored = vectorsByProducer.get([...producers][0]);

        // a capture whose vectors can't be taken publishes no allocations
        entry.attributes = {};

        if (producers.size > 1) {
            // the order of concatenation across producers is unknown
            diagnose('warn', 'Ignoring allocation data with metadata vectors of several producers', { pid, tid, producers: [...producers] });
        } else if (stored === undefined) {
            diagnose('warn', 'Ignoring allocation data with vectors missing in metadata', { pid, tid, producers: [...producers] });
        } else {
            const { samples, gc } = stored;

            for (const key of ['ids', 'sizes', 'scriptIds', 'contextInfo', 'types', 'spaces', 'codeTypes'] as const) {
                if (samples[key] !== undefined) {
                    entry.attributes[key] = decodeChunkVector(samples[key], Uint32Array);
                }
            }

            if (samples.scriptOffsets !== undefined) {
                entry.attributes.scriptOffsets = decodeChunkVector(samples.scriptOffsets, Int32Array);
            }

            entry.gcEpochs = createGcEpochs(entry.gcEpochs, gc);
        }
    }
}

function appendCpuProfileChunks(profile: V8CpuProfile, chunks: ChromiumTraceProfileChunkEventData[]) {
    for (const { cpuProfile } of chunks) {
        if (cpuProfile?.nodes) {
            (profile.nodes as unknown[]).push(...cpuProfile.nodes);
        }

        if (cpuProfile?.trace_ids) {
            Object.assign(profile.trace_ids!, cpuProfile.trace_ids);
        }
    }
}

function attachSourceMapsToScripts(
    scripts: V8CpuProfileScript[],
    sourceMapByUrl: Map<string, ProfileSourceMap>,
    sourceMapBySourceMapUrl: Map<string, ProfileSourceMap>
) {
    for (const script of scripts) {
        const { sourceMapUrl, url: scriptUrl } = script;
        let sourceMap: ProfileSourceMap | null = sourceMapUrl
            ? sourceMapBySourceMapUrl.get(sourceMapUrl) ?? null
            : null;

        if (sourceMap === null && sourceMapUrl) {
            const absoluteSourceMapUrl = URL.parse(sourceMapUrl, scriptUrl || undefined);

            if (absoluteSourceMapUrl) {
                sourceMap = sourceMapBySourceMapUrl.get(absoluteSourceMapUrl.toString()) ?? null;
            }
        }

        if (sourceMap === null && scriptUrl) {
            sourceMap = sourceMapByUrl.get(scriptUrl) ?? null;
        }

        if (sourceMap) {
            script.sourceMap = sourceMap.sourceMap;
        }
    }
}

function prepareChunkVectors(chunk: ChromiumTraceProfileChunkEventData) {
    if (chunk.cpuProfile && isUint32Vector(chunk.cpuProfile.samples)) {
        chunk.cpuProfile.samples = decodeChunkVector(chunk.cpuProfile.samples, Uint32Array);
    }

    if (isNumberVector(chunk.timeDeltas) || isInt32Vector(chunk.timeDeltas)) {
        chunk.timeDeltas = decodeChunkVector(chunk.timeDeltas, Int32Array);
    }

    if (isNumberVector(chunk.allocationSampleIds) || chunk.allocationSampleIds instanceof Int32Array) {
        chunk.allocationSampleIds = decodeChunkVector(chunk.allocationSampleIds, Uint32Array);
    }

    for (const key of ['lines', 'columns'] as const) {
        const value = chunk[key];

        if (isInt32Vector(value)) {
            chunk[key] = decodeChunkVector(value, Int32Array);
        }
    }
}

function buildChunkedArray<Vector extends Int32Array | Uint32Array | Float64Array>(
    key: 'samples' | 'timeDeltas' | 'lines' | 'columns' | 'allocationSampleIds',
    chunks: ChromiumTraceProfileChunkEventData[],
    totalLength: number,
    VectorType: { new(length: number): Vector }
): Vector {
    const result = new VectorType(totalLength);
    let offset = 0;

    for (const chunk of chunks) {
        const array = key === 'samples'
            ? chunk.cpuProfile?.[key]
            : chunk[key];

        if (isNumberVector(array) || array instanceof Int32Array) {
            result.set(array, offset);
            offset += array.length;
        } else if (chunk.timeDeltas) {
            offset += chunk.timeDeltas.length;
        }
    }

    return result;
}

// Allocation IDs of a recording are consecutive; a gap tells of allocations missing from it, such as a chunk lost
// from a trace. Readers take such IDs by searching them, so only the first gap is told
function diagnoseAllocationIdGap(
    diagnose: Diagnose,
    allocationIds: Float64Array | Uint32Array,
    index: number,
    pid: number,
    tid: number
) {
    diagnose('warn', 'Allocation ids are not consecutive', {
        pid,
        tid,
        index,
        id: allocationIds[index - 1],
        nextId: allocationIds[index],
        nextIndex: allocationIds.indexOf(allocationIds[index - 1] + 1, index),
        length: allocationIds.length,
        lastId: allocationIds[allocationIds.length - 1]
    });
}

// The allocations of a capture from its entry, vectors of numbers taken into typed arrays
function readAllocationsEntry(profile: V8CpuProfile, entry: AllocationsEntry, diagnose: Diagnose) {
    const { attributes, dictionaries, gcEpochs, heapObjectMap } = entry;
    const pid = profile._pid!;
    const tid = profile._tid!;

    if (attributes.ids === undefined) {
        return;
    }

    const ids = decodeChunkVector(attributes.ids, Uint32Array);
    const { order: idsOrder, gapIndex } = getNumericArrayOrder(ids);

    if (idsOrder === 'unordered') {
        diagnose('warn', 'Ignoring allocation data with unsorted IDs', { pid, tid });
        return;
    }

    if (gapIndex !== -1) {
        diagnoseAllocationIdGap(diagnose, ids, gapIndex, pid, tid);
    }

    const contextInfo = typedVector(attributes.contextInfo, Uint32Array);
    const types = typedVector(attributes.types, Uint32Array);
    const spaces = typedVector(attributes.spaces, Uint32Array);
    const codeTypes = typedVector(attributes.codeTypes, Uint32Array);

    profile._cpuproAllocationIds = ids;
    profile._cpuproAllocationIdsOrder = idsOrder;
    profile._cpuproAllocationSizes = typedVector(attributes.sizes, Uint32Array);
    profile._cpuproAllocationScriptIds = typedVector(attributes.scriptIds, Uint32Array);
    profile._cpuproAllocationLocations = typedVector(attributes.scriptOffsets, Int32Array);
    profile._cpuproAllocationContextInfo = contextInfo;
    profile._cpuproAllocationBuiltinNames = namesOf(contextInfo, dictionaries.builtins);
    profile._cpuproAllocationVmStateNames = namesOf(contextInfo, dictionaries.vmStates);
    profile._cpuproAllocationTypes = types;
    profile._cpuproAllocationTypeNames = namesOf(types, dictionaries.types);
    profile._cpuproAllocationSpaces = spaces;
    profile._cpuproAllocationSpaceNames = namesOf(spaces, dictionaries.spaces);
    profile._cpuproAllocationCodeType = codeTypes;
    profile._cpuproAllocationCodeTypeNames = namesOf(codeTypes, dictionaries.codeTypes);

    // GC attributes take the records of collections as lists of collected allocations by GC value and markers
    // of births; a record of an unknown type has no GC value
    const collectedByGc: AllocationIdsByGc = {};
    const markers: AllocationGcEpoch[] = [];
    let collected = false;

    for (const { epoch, type, lastAllocationId, collectedAllocationIds } of gcEpochs) {
        if (type === null) {
            continue;
        }

        if (collectedAllocationIds !== null && collectedAllocationIds.length > 0) {
            collectedByGc[epoch << 2 | type] = decodeChunkVector(collectedAllocationIds, Uint32Array);
            collected = true;
        }

        if (lastAllocationId !== null) {
            markers.push({ epoch, type, lastAllocationId });
        }
    }

    if (collected) {
        profile._cpuproAllocationGcIds = [collectedByGc];
    }

    if (markers.length > 0) {
        profile._cpuproAllocationGcEpochs = markers;
    }

    if (heapObjectMap !== undefined) {
        profile._cpuproAllocationHeapObjectMap = {
            allocationIds: decodeChunkVector(heapObjectMap.allocationIds, Uint32Array),
            heapObjectIds: decodeChunkVector(heapObjectMap.heapObjectIds, Uint32Array)
        };
    }
}

function typedVector<Vector extends Int32Array | Uint32Array>(
    vector: Vector | number[] | undefined,
    VectorType: Parameters<typeof decodeChunkVector<Vector>>[1]
) {
    return vector !== undefined
        ? decodeChunkVector(vector, VectorType)
        : undefined;
}

// Names of the values of an attribute, given when the capture has values of it
function namesOf(vector: Uint32Array | undefined, names: Record<number, string> | undefined) {
    return vector !== undefined && vector.length > 0
        ? names ?? {}
        : undefined;
}
