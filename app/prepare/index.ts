import { isCPUProfile, normalizeCpuProfile } from './formats/cpuprofile.js';
import { extractFromDevToolsEnhancedTraces, isDevToolsEnhancedTraces } from './formats/chromium-devtools-enhanced-traces.js';
import { extractFromChromiumPerformanceProfile, isChromiumPerformanceProfile } from './formats/chromium-performance-profile.js';
import { convertV8LogIntoCpuProfile, isV8LogProfile } from './formats/v8-log-processed.js';
import { extractFromHeapSnapshot, isHeapSnapshot, type UniformHeapSnapshot } from './formats/heap-snapshot.js';
import type { V8CpuProfile, V8CpuProfileCpuproExtensions } from './types.js';
import { type Diagnose, diagnoseToConsole } from './diagnostics.js';
import { FEATURE_MULTI_PROFILES } from './const.js';
import { UniformProfile, UniformProfilingDataset, UniformProfilingSession } from './formats/types.js';
import { V8LogProfile } from './formats/v8-log-processed/types.js';

export const supportedFormats = [
    '* [V8 log](https://v8.dev/docs/profile) (.log)',
    '* [V8 log preprocessed](https://v8.dev/docs/profile#web-ui-for---prof) with --preprocess (.json)',
    '* [V8 CPU profile](https://nodejs.org/docs/latest/api/cli.html#--cpu-prof) (.cpuprofile)',
    '* [Chromium Performance Profile](https://developer.chrome.com/docs/devtools/performance/reference#save) (.json)',
    '* [Edge Enhanced Performance Traces](https://learn.microsoft.com/en-us/microsoft-edge/devtools-guide-chromium/experimental-features/share-traces) (.devtools)',
    '* [V8 heap snapshot](https://developer.chrome.com/docs/devtools/memory-problems/heap-snapshots) (.heapsnapshot)'
];
export const supportedFormatsText = supportedFormats
    .map(line => line.replace(/\[(.+?)\]\(.*?\)/g, '$1'));

// function isCPUProfileMerge(data) {
//     return data && Array.isArray(data.nodes) && Array.isArray(data.profiles);
// }

// type InputProfile =
//     | DevToolsEnchandedTraceEventsProfile
//     | ChromiumTraceEventsProfile
//     | V8LogProfile
//     | V8CpuProfile;
// type Input =
//     | InputProfile
//     | InputProfile[]
//     | {
//         profiles: InputProfile[]
//     };

function createProfilingDataset(sessions: UniformProfilingSession[] = []): UniformProfilingDataset {
    return {
        sessions
    };
}

function createProfilingSession(
    profiles: UniformProfile[] = [],
    heapSnapshots: UniformHeapSnapshot[] = []
): UniformProfilingSession {
    return {
        name: null,
        runtime: null,
        startTime: null,
        source: null,
        dataOrigin: null,
        setupId: null,
        buildId: null,
        scenarioId: null,
        processes: [],
        threads: [],
        profiles,
        heapSnapshots,
        ownership: null
    };
}

function processProfiles(
    inputProfiles: (V8LogProfile | V8CpuProfile)[],
    extensions: V8CpuProfileCpuproExtensions = {},
    rejectData: (reason: string, view?: unknown) => void = () => {},
    diagnose: Diagnose = diagnoseToConsole
): UniformProfile[] {
    const result: V8CpuProfile[] = [];

    for (const profile of inputProfiles) {
        if (isV8LogProfile(profile)) {
            result.push(convertV8LogIntoCpuProfile(profile, diagnose.withScope('v8-log')));
        } else if (isCPUProfile(profile)) {
            const cpuProfile = normalizeCpuProfile(profile, diagnose.withScope('cpuprofile'));

            // The normalized profile is a new object, so extensions don't change the input
            Object.assign(cpuProfile, extensions);
            result.push(cpuProfile);
        } else {
            rejectData('Bad format', {
                view: 'md', source: [
                    'CPUpro supports the following formats:',
                    ...supportedFormats
                ]
            });

            throw new Error('Bad format');
        }

        // return only the first profile until multi-profile mode is fully implemented
        if (!FEATURE_MULTI_PROFILES) {
            break;
        }
    }

    return result;
}

// Heap snapshots beside the trace events of a trace object, in the columns form (e.g. jsonxl with a TypedArray per
// field), each of the thread its _pid and _tid name
function extractHeapSnapshots(data: unknown, diagnose: Diagnose) {
    const { heapSnapshots } = data as { heapSnapshots?: unknown };
    const result: UniformHeapSnapshot[] = [];

    if (!Array.isArray(heapSnapshots)) {
        return result;
    }

    for (const heapSnapshot of heapSnapshots) {
        if (isHeapSnapshot(heapSnapshot)) {
            result.push(extractFromHeapSnapshot(heapSnapshot));
        } else {
            diagnose('warn', 'Ignored a heap snapshot of a trace, not in the columns form');
        }
    }

    return result;
}

export function extractAndValidate(
    data: unknown,
    rejectData: (reason: string, view?: unknown) => void,
    diagnose: Diagnose = diagnoseToConsole
) {
    let extensions: V8CpuProfileCpuproExtensions = {};
    let result: UniformProfilingDataset | null = null;

    data = data || {};

    if (isDevToolsEnhancedTraces(data)) {
        const { traceEvents, runtime, scripts, executionContexts } = extractFromDevToolsEnhancedTraces(data);

        data = traceEvents;
        extensions = {
            _runtime: runtime,
            _scripts: scripts,
            _executionContexts: executionContexts
        };
    }

    // see https://docs.google.com/document/d/1CvAClvFfyA5R-PhYUmn5OOQtYMH4h6I0nSsKchNAySU/preview#heading=h.lc5airzennvk
    if (isChromiumPerformanceProfile(data)) {
        const session = extractFromChromiumPerformanceProfile(
            data,
            diagnose.withScope('chromium-performance-profile')
        );
        session.profiles = processProfiles(session.profiles, extensions, rejectData, diagnose);
        session.heapSnapshots = extractHeapSnapshots(data, diagnose);
        result = createProfilingDataset([session]);
    } else if (Array.isArray(data)) {
        const profiles = data.map(entry =>
            // in case input is array of { profile } object
            'profile' in entry && entry.profile ? entry.profile : entry
        );

        if (isV8LogProfile(profiles[0]) || isCPUProfile(profiles[0])) {
            result = createProfilingDataset([
                createProfilingSession(processProfiles(profiles, extensions, rejectData, diagnose))
            ]);
        }
    } else if (isHeapSnapshot(data)) {
        result = createProfilingDataset([
            createProfilingSession([], [extractFromHeapSnapshot(data)])
        ]);
    } else if (isV8LogProfile(data) || isCPUProfile(data)) {
        result = createProfilingDataset([
            createProfilingSession(processProfiles([data], extensions, rejectData, diagnose))
        ]);
    } else {
        rejectData('Unknown format');
        throw new Error('Unknown format');
    }

    if (!result || result.sessions.length === 0) {
        rejectData('Profile sessions not found');
        throw new Error('Profile sessions not found');
    }

    return result;
}
