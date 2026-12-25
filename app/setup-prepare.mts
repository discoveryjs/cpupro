import type { PrepareContextApi, PrepareFunction } from '@discoveryjs/discovery';
import { TIMINGS } from './prepare/const.js';
import { extractAndValidate } from './prepare/index.js';
import { createDiagnosticsCollector } from './prepare/diagnostics.js';
import { processPaths } from './prepare/preprocessing/short-paths.js';
import { processDisplayNames } from './prepare/preprocessing/module-names.js';
import { Dictionary } from './prepare/dictionary.js';
import { createProfile, Profile } from './prepare/profile.mjs';
import { HeapSnapshot } from './prepare/heap-snapshot.js';
import { decodeHeapSnapshot, isEncodedHeapSnapshot } from './prepare/formats/heap-snapshot.js';
import { ProfileLineType } from './prepare/lines/types.js';
import { CpuProSession, CpuProThread } from './prepare/types.js';
import { createProfileSession } from './prepare/profile-session.mjs';
import { createWorkHandler } from './prepare/misc/work.js';
import { ProfileScriptsMap } from './prepare/preprocessing/scripts.js';
import { SourceMapping } from './prepare/preprocessing/source-mapping.js';
import { linkThreadScripts } from './prepare/preprocessing/script-compilation.js';
import { terminateParseWorkerPool } from './prepare/misc/script-function-resolution.js';
import { now, perfMeasure } from './prepare/misc/time-utils.js';
import { extractThreadCounters } from './prepare/preprocessing/counters.js';

function createContextFreeWorkHandler(setWorkTitle: (title: string) => Promise<void>) {
    return createWorkHandler(async function<T>({ name, prefix }, fn: () => T): Promise<T> {
        const startTime = now();
        const fullName = prefix ? `${prefix} — ${name}` : name;
        await setWorkTitle(fullName);

        try {
            return await fn();
        } finally {
            TIMINGS && console.info('>', fullName, (now() - startTime).toFixed(1).replace(/\.0$/, '') + 'ms');
            // use end:now() since Chromium's performance.measure() implementation is not accurate enough
            // when end is not specified
            perfMeasure(name, { start: startTime, end: now() });
        }
    });
}

// A quick hack to free memory by breaking the reference to the original input object
function cleanupInput(input: unknown) {
    if (Array.isArray(input)) {
        input.length = 0;
    } else if (input && typeof input === 'object') {
        for (const key of Object.keys(input as Record<string, unknown>)) {
            delete (input as Record<string, unknown>)[key];
        }
    }

    return null;
}

export default (async function(input: unknown, { rejectData, markers, setWorkTitle }: PrepareContextApi) {
    // Create work handler in a separate function to avoid capturing the context
    // of this function and its arguments
    const work = createContextFreeWorkHandler(setWorkTitle);
    const { diagnostics, diagnose } = createDiagnosticsCollector();

    //
    // Extract & validate profile data
    //

    const profilingDataset = await work('extract profiling data', () =>
        extractAndValidate(input, rejectData, diagnose)
    );

    // FIXME: breaks the reference to the original input object, allowing it to be garbage collected;
    // that's a temporary workaround to avoid keeping the entire input in memory while processing the dataset.
    // Setting input to null is not effective because Discovery.js keeps a reference to the input object in upper contexts.
    input = cleanupInput(input);

    //
    // Process profiles
    //
    const sessions: CpuProSession[] = [];
    const profiles: Profile[] = [];
    const heapSnapshots: HeapSnapshot[] = [];
    const availableLineTypes: Set<ProfileLineType> = new Set([]);

    for (let sessionIndex = 0; sessionIndex < profilingDataset.sessions.length; sessionIndex++) {
        const rawSession = profilingDataset.sessions[sessionIndex];
        const sessionDiagnose = profilingDataset.sessions.length > 1
            ? diagnose.withScope(`Session ${sessionIndex + 1}/${profilingDataset.sessions.length}`)
            : diagnose;
        const dict = new Dictionary(sessionDiagnose);
        const sourceMapping = new SourceMapping(dict, rawSession.ownership ?? null, sessionDiagnose);

        // Seed owners from session ownership metadata (if any) so the dictionary
        // contains real area names before modules are resolved. Real per-module
        // attribution is applied to original scripts by source mapping.
        if (rawSession.ownership) {
            for (const area of rawSession.ownership.areas) {
                dict.resolveOwner(area);
            }
        }

        // the scripts of a thread by the ids of its isolate, which a heap snapshot of the thread shares
        const threadScripts = new Map<CpuProThread, ProfileScriptsMap>();
        const runSessionTask = profilingDataset.sessions.length > 1
            ? work.withPrefix(`Session ${sessionIndex + 1}/${profilingDataset.sessions.length}`)
            : work;

        // create session
        const {
            session,
            profiles: sessionProfiles,
            heapSnapshots: sessionHeapSnapshots
        } = createProfileSession(rawSession, dict);
        sessions.push(session);

        // process session profiles if any
        for (let i = 0; i < sessionProfiles.length; i++) {
            const { thread, profile: profileData } = sessionProfiles[i];

            // execution context goes first sice it affects package name
            // FIXME: following profiles could affect previously loaded profiles,
            // it should perform together with path/name processing
            for (const { origin, name } of profileData._executionContexts || []) {
                dict.setPackageNameForOrigin(new URL(origin).host, name);
            }

            const profileDiagnose = sessionDiagnose.withScope(`Thread ${thread.pid}:${thread.tid}`);
            const scriptsMap = new ProfileScriptsMap(
                dict,
                profileData._scripts,
                profileDiagnose
            );
            // The compilation records of a thread take their call frames once, by its first profile: the profiles
            // of a thread share its scripts through the dictionary of the session
            const compilationSubjects = thread.profiles.length === 0
                ? thread.compilationSubjects ?? null
                : null;
            const profile = await work.measure('create profile', () => createProfile(profileData, {
                dictionary: dict,
                sourceMapping,
                scriptsMap,
                diagnose: profileDiagnose,
                runtime: null,
                compilations: thread.compilations,
                compilationSubjects,
                work: sessionProfiles.length > 1
                    ? runSessionTask.withPrefix(`Profile ${i + 1}/${sessionProfiles.length}`)
                    : runSessionTask
            }));

            if (profile.lines.length === 0) {
                sessionDiagnose('warn', 'Ignored a profile with no CPU samples or allocations', {
                    pid: thread.pid,
                    tid: thread.tid
                });
                continue;
            }

            if (profile.name === undefined) {
                profile.name = 'Profile #' + (i + 1);
            }

            // FIXME: locations should be shared
            profile.codesByCallFrame.forEach(markers['call-frame-codes']);

            for (const line of profile.lines) {
                availableLineTypes.add(line.type);
            }

            // assign thread to profile
            profile.thread = thread;
            thread.profiles.push(profile);

            if (thread.profiles.length === 1) {
                linkThreadScripts(thread, scriptsMap);
                threadScripts.set(thread, scriptsMap);
            }

            // profiles accross all the dataset
            profiles.push(profile);
            session.profiles.push(profile);

            if (thread.name === 'CrRendererMain') {
                if (session.defaultProfile === null ||
                    measureWorkTime(profile) > measureWorkTime(session.defaultProfile)) {
                    session.defaultProfile = profile;
                }
            }
        }

        // process session heap snapshots if any
        for (let i = 0; i < sessionHeapSnapshots.length; i++) {
            const { thread, heapSnapshot: entry } = sessionHeapSnapshots[i];
            // A snapshot of a trace's metadata still encoded is decoded once the trace is processed
            const heapSnapshotData = isEncodedHeapSnapshot(entry)
                ? await runSessionTask('decode heap snapshot', () => decodeHeapSnapshot(entry, sessionDiagnose))
                : entry;

            if (heapSnapshotData === null) {
                continue;
            }

            const heapSnapshot = await HeapSnapshot.create(
                heapSnapshotData,
                thread,
                dict,
                threadScripts.get(thread) ?? null,
                runSessionTask
            );

            // Views of a snapshot and of the entries of its session (modules, packages, call frames) show retained
            // sizes and holders, which come with the dominator tree: seconds over tens of millions of objects, paid
            // at load rather than by whichever view is opened first
            await runSessionTask('compute retained sizes', () => heapSnapshot.retainedSizes);
            await runSessionTask('break down objects by holders', () => heapSnapshot.breakdown);
            await runSessionTask('aggregate dominators by classes', () => heapSnapshot.classTree);

            // The objects the root holds alone are split by the holders they are kept via, on shortest paths: a view
            // of a snapshot opened as the main data of its session, read on request beside profiles
            if (sessionProfiles.length === 0) {
                await runSessionTask('find holders via shortest paths', () => heapSnapshot.breakdown.rootVia);
            }

            thread.heapSnapshots.push(heapSnapshot);
            session.heapSnapshots.push(heapSnapshot);
            heapSnapshots.push(heapSnapshot);
        }

        sourceMapping.completeSession();

        // choose defaults
        if (session.defaultProfile === null && session.profiles.length > 0) {
            session.defaultProfile = session.profiles[0];
            // session.profiles.reduce(
            //     (res, profile) => res.nodes.length < profile.nodes.length ? profile : res,
            //     session.profiles[0]
            // );
        }

        session.defaultProcess =
            session.defaultProfile?.thread?.process ??
            session.processes[0] ??
            null;

        // process paths
        await runSessionTask('process module paths', () =>
            processPaths(dict.packages, dict.modules)
        );

        // process display names
        await runSessionTask('process display names', () =>
            processDisplayNames(dict.modules)
        );

        await runSessionTask('collect counters', () => {
            for (const process of session.processes) {
                for (const thread of process.threads) {
                    extractThreadCounters(thread);
                }
            }
        });

        // apply object marker
        await runSessionTask('mark objects', () => {
            dict.locations.forEach(markers['call-frame-position']);
            dict.callFrames.forEach(markers['call-frame']);
            dict.modules.forEach(markers.module);
            dict.packages.forEach(markers.package);
            dict.categories.forEach(markers.category);
            dict.owners.forEach(markers.owner);
            dict.scripts.forEach(markers.script);
        });
    }

    // terminate parse worker pool to free memory
    terminateParseWorkerPool();

    // finalize result
    const defaultSession = sessions[0] ?? null;
    const defaultProfile = defaultSession?.defaultProfile ?? null;
    const result = {
        sessions,
        defaultSession,
        profiles,
        defaultProfile,
        heapSnapshots,
        diagnostics
    };

    return result;
} satisfies PrepareFunction);

function measureWorkTime(profile: Profile) {
    const callStack = profile.timeline?.breakdowns.find(tree => tree.kind === 'call-stack') ?? null;
    const categories = callStack?.categories?.all.dict.entries ?? [];

    return categories.reduce((res, category) => {
        if (!['idle', 'root', 'logging'].includes(category.entry.name)) {
            return res + category.selfValue;
        }

        return res;
    }, 0);
}
