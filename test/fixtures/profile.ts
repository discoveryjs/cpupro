import { SourceMapGenerator } from 'source-map-js';
import { Dictionary } from '../../app/prepare/dictionary.js';
import { ProfileScriptsMap } from '../../app/prepare/preprocessing/scripts.js';
import { SourceMapping } from '../../app/prepare/preprocessing/source-mapping.js';
import { createProfile, type Profile } from '../../app/prepare/profile.mjs';
import { createProfileSession } from '../../app/prepare/profile-session.mjs';
import type { UniformProfilingSession } from '../../app/prepare/formats/types.js';
import type { AllocationIdVector, CpuProCompilationRecord, CpuProSession, CpuProThread, V8CpuProfile } from '../../app/prepare/types.js';
import { noopWorkHandler } from '../../app/prepare/misc/work.js';
import { Population, PopulationFiltered } from '../../app/prepare/computations/population.js';
import { RangeSelection, RangeView } from '../../app/prepare/computations/range.js';
import { FilterSet } from '../../app/prepare/computations/filter-set.js';
import { createSampledTreeSet } from '../../app/prepare/computations/sampled-tree-set.js';
import { createLineBreakdown } from '../../app/prepare/lines/breakdown.js';
import { prepareLineRange } from '../../app/prepare/lines/range.js';
import type { ProfileLineAttribute, ProfileLineType } from '../../app/prepare/lines/types.js';
import { createEventClasses } from '../../app/prepare/lines/event-signatures.js';
import { createAttributeFilter } from '../../app/prepare/lines/filters/attribute.js';
import { processPaths } from '../../app/prepare/preprocessing/short-paths.js';
import { processDisplayNames } from '../../app/prepare/preprocessing/module-names.js';

export type ProfileFixtureOptions = {
    startTime?: number;
    noSourceMap?: boolean;
    compilations?: CpuProCompilationRecord[];
    fallback?: boolean;
    cpuOnly?: boolean;
    locationsOnly?: boolean;
    stackOnly?: boolean;
    mapping?: number[];
    allocationIds?: AllocationIdVector;
    allocationIdsOrder?: V8CpuProfile['_cpuproAllocationIdsOrder'];
    contexts?: number[];
    allocationSizes?: number[];
    allocationGc?: number[];
    allocationSpaces?: number[];
    allocationSpaceNames?: Record<number, string>;
};

export async function createProfileFixture(options: ProfileFixtureOptions = {}) {
    const dictionary = new Dictionary();
    const sourceMapping = new SourceMapping(dictionary);
    const generator = new SourceMapGenerator({ file: 'compiled.js' });
    for (const column of [0, 10, 20]) {
        generator.addMapping({
            generated: { line: 1, column },
            original: { line: column / 10 + 1, column: 0 },
            source: 'original.js'
        });
    }
    const scripts = [{ id: 1, url: '/compiled.js', source: '', sourceMap: options.noSourceMap ? null : JSON.parse(generator.toString()) }];
    const scriptsMap = new ProfileScriptsMap(dictionary, scripts);
    for (const column of [10, 20]) {
        dictionary.resolveLocationIndex(null, scriptsMap.get(1), column, 0, column);
    }
    const data: V8CpuProfile = {
        startTime: options.startTime ?? 0,
        endTime: (options.startTime ?? 0) + 40,
        nodes: [
            { id: 1, callFrame: { scriptId: 0, url: '', functionName: '(root)', lineNumber: -1, columnNumber: -1 }, children: [2, 3] },
            { id: 2, callFrame: { scriptId: 1, url: '/compiled.js', functionName: 'first', lineNumber: 0, columnNumber: 0 } },
            { id: 3, callFrame: { scriptId: 1, url: '/compiled.js', functionName: 'second', lineNumber: 0, columnNumber: 20 } }
        ],
        samples: [2, 3, 2],
        timeDeltas: [10, 10, 10],
        _samplePositions: options.fallback ? undefined : [10, 20, 10],
        _scripts: scripts
    };
    if (!options.cpuOnly) {
        Object.assign(data, {
            _cpuproAllocationMapping: options.locationsOnly ? undefined : options.mapping || [1, 3, 4],
            _cpuproAllocationIds: options.allocationIds || [1, 2, 3, 4],
            _cpuproAllocationIdsOrder: options.allocationIdsOrder,
            _cpuproAllocationSizes: options.allocationSizes || [16, 32, 48, 64],
            _cpuproAllocationGc: options.allocationGc,
            _cpuproAllocationSpaces: options.allocationSpaces,
            _cpuproAllocationSpaceNames: options.allocationSpaceNames
        });
        if (!options.stackOnly) {
            Object.assign(data, {
                _cpuproAllocationScriptIds: [1, 1, 1, 0],
                _cpuproAllocationLocations: [10, 20, 10, -1],
                _cpuproAllocationContextInfo: options.contexts || [0, 0, 0, 0],
                _cpuproAllocationVmStateNames: { 1: 'gc', 2: 'parser' }
            });
        }
    }

    const profile = await createProfile(data, {
        dictionary,
        sourceMapping,
        compilations: options.compilations ?? null,
        work: noopWorkHandler
    });

    // Modules are named once per session, after its profiles are created
    processPaths(dictionary.packages, dictionary.modules);
    processDisplayNames(dictionary.modules);

    return { profile, dictionary, scriptsMap, sourceMapping };
}

// Links profiles to one session, as profiles of a loaded recording are: their lines of time share its clock
export function joinSession<T extends object>(profiles: T[]) {
    const session = { profiles } as unknown as CpuProSession;

    for (let i = 0; i < profiles.length; i++) {
        const profile = profiles[i] as Partial<Profile>;

        // A thread of a session has events, possibly none
        profile.thread = { events: [], ...profile.thread, process: { session } } as CpuProThread;
    }

    return session;
}

// A session of a renderer process with a main thread of two profiles, one with a time line and a memory line
// and one with a time line only, and a worker thread without profiles; and a process without threads
export async function createSessionFixture() {
    const rawSession = {
        processes: [
            { pid: 1, name: 'renderer' },
            { pid: 2, name: 'gpu' }
        ],
        threads: [
            { pid: 1, tid: 1, name: 'main', scripts: [] },
            { pid: 1, tid: 2, name: 'worker', scripts: [] }
        ],
        profiles: []
    } as unknown as UniformProfilingSession;
    const { session } = createProfileSession(rawSession, new Dictionary());
    const [renderer, gpu] = session.processes;
    const [main, worker] = renderer.threads;
    const first = (await createProfileFixture()).profile;
    const cpuOnly = (await createProfileFixture({ cpuOnly: true })).profile;
    const profiles = [first, cpuOnly];

    for (let i = 0; i < profiles.length; i++) {
        profiles[i].thread = main;
        main.profiles.push(profiles[i]);
        session.profiles.push(profiles[i]);
    }

    session.defaultProcess = renderer;

    return { session, renderer, gpu, main, worker, first, cpuOnly, profiles };
}

// Values of a line of the length with many events per unit, e.g. for zooming that stops at a number of events:
// zero-weight events at the start of each unit followed by an event of the unit
export function denseValues(length: number, eventsPerUnit = 100) {
    return Uint32Array.from({ length: length * eventsPerUnit }, (_, index) => index % eventsPerUnit === eventsPerUnit - 1 ? 1 : 0);
}

// Attributes of the line's events, when given, class its events as a line's attributes with event filters do
export async function createLineFixture({
    type = 'timeline', origin = 0, before = 0, after = 0,
    values = new Uint32Array([10, 10, 5]),
    samples = Uint32Array.from(values, (_, index) => index % 2),
    attributes = []
}: {
    type?: ProfileLineType;
    origin?: number;
    before?: number;
    after?: number;
    values?: Uint32Array;
    samples?: Uint32Array;
    attributes?: ProfileLineAttribute[];
} = {}) {
    const { profile, dictionary } = await createProfileFixture({ cpuOnly: type === 'timeline', noSourceMap: true });
    const line = profile[type]!;
    const hasEventFilter = (attribute: ProfileLineAttribute) => createAttributeFilter(attribute, values.length) !== null;
    const population = attributes.length > 0
        ? new Population(samples, values, undefined, undefined, createEventClasses(values.length, attributes.filter(hasEventFilter)))
        : new Population(samples, values);
    const original = line.breakdowns[0].source;
    const source = {
        ...original,
        sourceIdToNode: Int32Array.from({ length: population.samplesCount.length }, (_, index) =>
            original.sourceIdToNode[index % original.sourceIdToNode.length])
    };
    const trees = await createSampledTreeSet(dictionary, source, noopWorkHandler);
    const populationViewport = new PopulationFiltered(population);
    const populationFiltered = new PopulationFiltered(populationViewport);
    const populationWindow = new PopulationFiltered(population);
    const range = new RangeSelection(line.range.selection.space).view({ start: 0, end: population.cumulativeEnd }, origin);

    line.axisStart = origin - before;
    line.axisStartNoSamples = before;
    line.axisEnd = origin + population.cumulativeEnd + after;
    line.axisEndNoSamples = after;
    line.axisTotal = population.cumulativeEnd;
    line.values = values;
    line.eventClasses = population.records.classes;
    line.sourceInfo = { nodes: source.nodes.length, samples: samples.length, samplesInterval: 10 };
    line.attributes = attributes;
    line.filters = new FilterSet();
    line.range = range;
    line.viewport = new RangeView(new RangeSelection(range.selection.space), range.frame, range.extent);
    line.window = new RangeView(new RangeSelection(range.selection.space), range.frame, range.extent);
    line.mappings = Object.create(null);
    // Signatures of the replaced events
    line.signatures = null;
    const breakdown = await createLineBreakdown('call-stack', line, populationFiltered, populationViewport, populationWindow, trees, noopWorkHandler);
    line.breakdowns = [breakdown];
    profile.lines = [line];
    profile.timeline = line.type === 'timeline' ? line : null;
    profile.memline = line.type === 'memline' ? line : null;
    prepareLineRange(line);

    return { profile, line, breakdown };
}
