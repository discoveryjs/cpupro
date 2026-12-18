import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { test } from 'vitest';
import prepare from './setup-prepare.mjs';
import { createRootScope, type Scope } from './jora/scope.js';
import { viewportRange } from './jora/viewport.js';
import { subscribeSelectionSync } from './selection-sync.js';
import { evaluateModule } from '../test/helpers/evaluate-module.js';
import { decode as decodeHeapSnapshot, decodeTraceHeapSnapshots } from './prepare/formats/heap-snapshot.js';
import { subjectHolderEntries } from './prepare/heap-snapshot-holders.js';
import { classAllocationSites } from './prepare/heap-snapshot-allocations.js';

type Data = Awaited<ReturnType<typeof prepare>>;
type Profile = Data['profiles'][number];

const cpuNodes = [
    {
        id: 1,
        callFrame: {
            scriptId: '0',
            url: '',
            functionName: '(root)',
            lineNumber: -1,
            columnNumber: -1
        },
        children: [2]
    },
    {
        id: 2,
        callFrame: {
            scriptId: '1',
            url: '/script.js',
            functionName: 'work',
            lineNumber: 0,
            columnNumber: 0
        }
    }
];
const markers = Object.fromEntries([
    'call-frame-codes', 'call-frame-position', 'call-frame', 'module', 'package', 'category', 'owner', 'script'
].map(name => [name, () => {}]));

function prepareData(input: unknown) {
    return prepare(input, {
        rejectData: reason => assert.fail(reason),
        markers,
        setWorkTitle: async () => {}
    } as Parameters<typeof prepare>[1]);
}

// Three CPU profiles of different threads, starting at 100, 120 and 300
function prepareProfiles() {
    return prepareData([100, 120, 300].map((startTime, index) => ({
        startTime,
        endTime: startTime + 40,
        _pid: 1,
        _tid: index + 1,
        nodes: cpuNodes,
        samples: [2, 2, 2],
        timeDeltas: [10, 10, 10]
    })));
}

// Runs the core initialization against a minimal model and loads prepared profiles
async function initCore() {
    const data = await prepareProfiles();
    const actions: Map<string, (profile: Profile) => void> = new Map();
    const events: Map<string, (prevContext?: object, context?: object) => void> = new Map();
    const model = {
        data,
        context: {
            data,
            primaryProfile: data.defaultProfile,
            primaryLineType: 'timeline' as const,
            primaryBreakdownKind: null
        },
        action: {
            define: (name: string, callback: (profile: Profile) => void) => actions.set(name, callback)
        },
        on: (name: string, callback: (prevContext?: object, context?: object) => void) => events.set(name, callback),
        setContext(patch: object) {
            const prevContext = { ...this.context };

            Object.assign(this.context, patch);
            events.get('context')?.(prevContext, this.context);
        }
    };

    evaluateModule(new URL('./init-core.mjs', import.meta.url), {
        discovery: model,
        subscribeSelectionSync,
        createRootScope,
        allConvolutionRule: null,
        moduleConvolutionRule: null,
        topLevelConvolutionRule: null,
        profilePresenceConvolutionRule: null
    });
    events.get('data')!();

    const profileEntries = Reflect.get(model.context, 'profiles') as { bucket: object; disabled: boolean }[];
    // The root scope init-core sets on each change of the primary profile, line or breakdown
    const scope = () => Reflect.get(model.context, 'scope') as Scope;

    return {
        data,
        model,
        actions,
        events,
        profileEntries,
        scope,
        selection: data.profiles[0].timeline!.range.selection
    };
}

test('a selection request follows profile switches and recomputes only overlapping profiles', async () => {
    const { data, actions, scope, selection } = await initCore();
    const request = [{ start: 105, end: 115 }, { start: 135, end: 155 }];
    const viewport = scope().viewport!;
    const updates = data.profiles.map(() => 0);
    const selections = data.profiles.map(profile => profile.timeline!.range.selection);

    assert.equal(data.sessions.length, 1);
    assert.equal(new Set(data.profiles.map(profile => profile.thread)).size, 3);
    assert.equal(new Set(selections).size, 3);
    assert.deepEqual(viewport, { start: 100, end: 340 });

    selection.setRanges(request);
    for (let i = 0; i < data.profiles.length; i++) {
        data.profiles[i].timeline!.breakdowns[0].populationFiltered.subscribe(() => updates[i]++);
    }

    for (const index of [1, 2, 0, 2, 1]) {
        actions.get('selectProfile')!(data.profiles[index]);
        const line = scope().line!;

        assert.equal(line, data.profiles[index].timeline);
        assert.deepEqual(line.range.selection.ranges, request);
        assert.deepEqual(scope().viewport, viewport);
        assert.deepEqual(viewportRange(viewport, line).ranges, [{ start: 5, end: 15 }, { start: 35, end: 55 }]);
    }
    assert.deepEqual(selection.ranges, request);
    assert.deepEqual(updates, [0, 0, 0]);

    // The third profile starts at 300 and does not overlap the new request
    viewportRange(viewport, scope().line!).setRange(30, 40);
    assert.deepEqual(selection.ranges, [{ start: 130, end: 140 }]);
    assert.deepEqual(updates, [1, 1, 0]);
});

test('a selection request reaches only enabled profiles of the same bucket', async () => {
    const { data, profileEntries, selection } = await initCore();
    const second = data.profiles[1].timeline!.range.selection;
    const third = data.profiles[2].timeline!.range.selection;
    const bucket = profileEntries[0].bucket;

    profileEntries[1].bucket = {};
    selection.setRange(105, 115);
    assert.equal(second.ranges, null);
    assert.deepEqual(third.ranges, [{ start: 105, end: 115 }]);

    // A repeated request synchronizes a profile that rejoined the bucket
    profileEntries[1].bucket = bucket;
    selection.setRange(105, 115);
    assert.deepEqual(second.ranges, [{ start: 105, end: 115 }]);

    profileEntries[1].disabled = true;
    selection.setRange(130, 140);
    assert.deepEqual(second.ranges, [{ start: 105, end: 115 }]);
    second.setRange(150, 160);
    assert.deepEqual(selection.ranges, [{ start: 130, end: 140 }]);
});

test('unloading detaches synchronization and new data starts unrestricted', async () => {
    const { data, events, selection } = await initCore();
    const second = data.profiles[1].timeline!.range.selection;

    selection.setRange(105, 115);
    events.get('unloadData')!();
    selection.setRange(100, 110);
    assert.deepEqual(second.ranges, [{ start: 105, end: 115 }]);

    const next = await prepareProfiles();
    assert.ok(next.profiles.every(profile => profile.timeline!.range.ranges === null));
});

test.each([
    { isolate: undefined, ids: ['first'] },
    { isolate: 'shared', ids: ['first', 'second'] }
])('setup passes thread compilations without a capture gate and links them once per thread: $isolate', async row => {
    const { isolate, ids } = row;
    const base = {
        pid: 1,
        tid: 2,
        ts: 100,
        ph: 'P',
        cat: 'profile'
    };
    const profileEvents = (id: string, i: number) => [
        {
            ...base,
            id,
            name: 'Profile',
            args: { data: { startTime: 100 + i * 100, isolate } }
        },
        {
            ...base,
            id,
            name: 'ProfileChunk',
            args: {
                data: {
                    endTime: 140 + i * 100,
                    cpuProfile: { nodes: cpuNodes, samples: [2, 2, 2] },
                    timeDeltas: [10, 10, 10]
                }
            }
        }
    ];
    const compile = {
        ...base,
        name: 'Compile',
        cat: 'disabled-by-default-v8.compilation_allocations',
        ph: 'X',
        ts: 110,
        dur: 5,
        args: { data: { isolate, scriptId: 1, start: 0, end: 10 } }
    };
    const titles: string[] = [];
    const data = await prepare({ traceEvents: [...ids.flatMap(profileEvents), compile] }, {
        rejectData: reason => assert.fail(reason),
        markers,
        setWorkTitle: async (title: string) => {
            titles.push(title);
        }
    } as Parameters<typeof prepare>[1]);
    const thread = data.profiles[0].thread;

    // the captures of a thread share its compilations, whose call frames are resolved once
    assert.equal(titles.filter(title => title.endsWith('link compilation events')).length, 1);
    assert.equal(data.profiles.length, ids.length);
    assert.equal(thread.compilations!.length, 1);
    assert.equal(thread.compilations![0].event, thread.events[0]);
    assert.equal(thread.compilationSubjects![0].callFrame!.script!.url, '/script.js');

    for (let i = 0; i < data.profiles.length; i++) {
        const profile = data.profiles[i];

        assert.equal(profile.thread, thread);
        assert.equal('compilation' in profile, false);
        assert.equal(profile.memline?.compilationOwners ?? null, null);
    }
});

// A worker and a page thread of a session share its dictionary
test('a profile has the collections its breakdowns use, the session has all of them', async () => {
    const workerNodes = cpuNodes.map(node => ({
        ...node,
        callFrame: node.callFrame.scriptId === '1'
            ? { ...node.callFrame, url: '/worker.js', functionName: 'task' }
            : node.callFrame
    }));
    const data = await prepareData([cpuNodes, workerNodes].map((nodes, index) => ({
        startTime: 100,
        endTime: 140,
        _pid: 1,
        _tid: index + 1,
        nodes,
        samples: [2, 2, 2],
        timeDeltas: [10, 10, 10]
    })));
    const scriptUrls = (scripts: { url: string }[]) => scripts.map(script => script.url);
    const session = data.sessions[0];

    assert.deepEqual(scriptUrls(data.profiles[0].scripts), ['/script.js']);
    assert.deepEqual(scriptUrls(data.profiles[1].scripts), ['/worker.js']);
    assert.deepEqual(data.profiles[1].callFrames.map(callFrame => callFrame.name), ['(root)', 'task']);
    assert.deepEqual(scriptUrls(session.shared.scripts), ['/script.js', '/worker.js']);
    assert.ok(session.shared.owners.length > 0);
});

// A root holding an object and a string, the object holding the string by an element, as V8 writes a snapshot
const heapSnapshotText = JSON.stringify({
    snapshot: {
        meta: {
            node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
            node_types: [['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native', 'synthetic'], 'string', 'number', 'number', 'number', 'number'],
            edge_fields: ['type', 'name_or_index', 'to_node'],
            edge_types: [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'], 'string_or_number', 'node']
        },
        node_count: 3,
        edge_count: 3,
        trace_function_count: 0
    },
    nodes: [9, 1, 1, 0, 2, 0, 3, 2, 3, 32, 1, 0, 2, 3, 5, 24, 0, 0],
    edges: [2, 2, 6, 2, 3, 12, 1, 0, 12],
    strings: ['<dummy>', '', 'Foo', 'text']
});

async function* bytesOf(text: string) {
    yield new TextEncoder().encode(text);
}

test('a heap snapshot is a session of a thread with the snapshot and no profiles', async () => {
    const data = await prepareData(await decodeHeapSnapshot(bytesOf(heapSnapshotText)));
    const session = data.sessions[0];
    const heapSnapshot = data.heapSnapshots[0];

    assert.equal(data.profiles.length, 0);
    assert.equal(data.defaultProfile, null);
    assert.deepEqual(session.heapSnapshots, [heapSnapshot]);
    assert.deepEqual(heapSnapshot.thread.heapSnapshots, [heapSnapshot]);
    assert.equal(heapSnapshot.thread.process!.session, session);
    assert.equal(heapSnapshot.selfSize, 56);
    assert.deepEqual(
        heapSnapshot.nodeTypes.filter(type => type.count > 0),
        [
            { name: 'string', count: 1, selfSize: 24 },
            { name: 'object', count: 1, selfSize: 32 },
            { name: 'synthetic', count: 1, selfSize: 0 }
        ]
    );
    assert.equal(heapSnapshot.strings.get(heapSnapshot.nodes.columns.name[1]), 'Foo');
    assert.deepEqual(
        heapSnapshot.classes
            .filter(nodeClass => nodeClass.count > 0)
            .map(({ name, type, count, selfSize, objects }) => ({ name, type, count, selfSize, objects })),
        [
            { name: '(string)', type: 'string', count: 1, selfSize: 24, objects: new Uint32Array([2]) },
            { name: '(synthetic)', type: 'synthetic', count: 1, selfSize: 0, objects: new Uint32Array([0]) },
            { name: 'Foo', type: 'object', count: 1, selfSize: 32, objects: new Uint32Array([1]) }
        ]
    );
    assert.deepEqual(heapSnapshot.nodeClasses, new Uint32Array([9, 10, 2]));
    assert.deepEqual(heapSnapshot.retainedSizes, new Float64Array([56, 32, 24]));
    assert.deepEqual(heapSnapshot.retainers.retainerEdges, new Uint32Array([0, 1, 2]));
});

// A snapshot with its dominator tree takes it rather than computing one
test('a heap snapshot with columns of dominators and retained sizes takes them', async () => {
    const decoded = await decodeHeapSnapshot(bytesOf(heapSnapshotText));
    const retainedSizes = new Float64Array([100, 50, 24]);

    decoded.nodes.columns.dominator = new Uint32Array([0xFFFFFFFF, 0, 1]);
    decoded.nodes.columns.retained_size = retainedSizes;

    const heapSnapshot = (await prepareData(decoded)).heapSnapshots[0];

    assert.equal(heapSnapshot.retainedSizes, retainedSizes);
    assert.deepEqual(heapSnapshot.dominators, new Uint32Array([0xFFFFFFFF, 0, 1]));
});

// An object is made when read, with its references by their names, an element's or a hidden edge's by its index
test('objects of a heap snapshot and their references', async () => {
    const heapSnapshot = (await prepareData(await decodeHeapSnapshot(bytesOf(heapSnapshotText)))).heapSnapshots[0];
    const { objects } = heapSnapshot;
    const object = objects[1];

    assert.equal(objects.length, 3);
    assert.equal(objects[3], undefined);
    assert.equal(objects[1], object);
    assert.deepEqual(
        { id: object.id, type: object.type, name: object.name, selfSize: object.selfSize, class: object.class.name },
        { id: 3, type: 'object', name: 'Foo', selfSize: 32, class: 'Foo' }
    );
    assert.deepEqual(objects[0].edges, [
        { type: 'property', name: 'Foo', from: 0, to: 1 },
        { type: 'property', name: 'text', from: 0, to: 2 }
    ]);
    assert.deepEqual(object.edges, [{ type: 'element', name: 0, from: 1, to: 2 }]);
    assert.deepEqual(object.retainers, [{ type: 'property', name: 'Foo', from: 0, to: 1 }]);
    assert.deepEqual(objects[2].retainers, [
        { type: 'property', name: 'text', from: 0, to: 2 },
        { type: 'element', name: 0, from: 1, to: 2 }
    ]);
    assert.deepEqual(objects[0].retainers, []);
});

// A snapshot written with a TypedArray per field and decoded with strings as an array (e.g. jsonxl) is taken as is
test('a heap snapshot decoded with columns and an array of strings', async () => {
    const decoded = await decodeHeapSnapshot(bytesOf(heapSnapshotText));
    const strings = decoded.strings.values;
    const heapSnapshot = (await prepareData({ ...decoded, strings })).heapSnapshots[0];

    assert.equal(heapSnapshot.nodes.columns.self_size, decoded.nodes.columns.self_size);
    assert.equal(heapSnapshot.edges.columns.to_node, decoded.edges.columns.to_node);
    assert.equal(heapSnapshot.strings.get(3), 'text');
    assert.equal(heapSnapshot.strings.values, strings);
});

// A root holding an object of a script constructor, which holds a string, and holding the script, its URL and
// an array: the object is held by its constructor, the string by the object, the others by the root. Objects
// of no self size (the root) are of no count, as events of no value
const locatedHeapSnapshotText = JSON.stringify({
    snapshot: {
        meta: {
            node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
            node_types: [['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native', 'synthetic'], 'string', 'number', 'number', 'number', 'number'],
            edge_fields: ['type', 'name_or_index', 'to_node'],
            edge_types: [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'], 'string_or_number', 'node'],
            location_fields: ['object_index', 'script_id', 'script_object_index', 'line', 'column']
        },
        node_count: 6,
        edge_count: 5,
        trace_function_count: 0
    },
    nodes: [
        9, 1, 1, 0, 3, 0,
        3, 2, 3, 32, 1, 0,
        2, 3, 5, 24, 0, 0,
        4, 6, 7, 10, 1, 0,
        2, 5, 9, 40, 0, 0,
        1, 1, 11, 16, 0, 0
    ],
    edges: [2, 2, 6, 4, 0, 18, 1, 0, 30, 1, 0, 12, 3, 4, 24],
    locations: [6, 7, 18, 2, 10],
    strings: ['<dummy>', '', 'Foo', 'text', 'name', 'https://example.com/app.js', 'system / Script']
});

test('objects of a heap snapshot by their holders', async () => {
    const heapSnapshot = (await prepareData(await decodeHeapSnapshot(bytesOf(locatedHeapSnapshotText)))).heapSnapshots[0];
    const { objects, breakdown } = heapSnapshot;
    const location = objects[1].location!;

    assert.deepEqual(
        { name: location.name, url: location.module.script!.url, line: location.line, column: location.column },
        { name: 'Foo', url: 'https://example.com/app.js', line: 2, column: 10 }
    );
    assert.equal(objects[1].holder, location);
    assert.equal(objects[2].location, null);
    assert.equal(objects[2].holder, location);
    assert.deepEqual([0, 3, 4, 5].map(index => objects[index].holder.name), ['(root)', '(root)', '(root)', '(root)']);
    assert.deepEqual(breakdown.holders.filter(entry => entry.samples > 0).map(({ index, samples, selfValue }) => ({
        name: heapSnapshot.holders[index].name,
        samples,
        selfValue
    })), [
        { name: '(root)', samples: 3, selfValue: 66 },
        { name: 'Foo', samples: 2, selfValue: 56 }
    ]);
    assert.deepEqual(
        (breakdown.modules as { dict: { all: { entries: { entry: { script: { url: string } | null }; selfValue: number }[] } } })
            .dict.all.entries
            .filter(entry => entry.entry.script !== null)
            .map(entry => [entry.entry.script!.url, entry.selfValue]),
        [['https://example.com/app.js', 56]]
    );
});

// The array holds Foo's string too, so the root holds it alone, while its shortest path from the root passes Foo:
// it's held by the root via Foo
test('objects a heap snapshot\'s root holds, by the holders they are kept via', async () => {
    const snapshot = JSON.parse(locatedHeapSnapshotText);

    snapshot.snapshot.edge_count++;
    snapshot.nodes[34] = 1;
    snapshot.edges.push(1, 0, 12);

    const heapSnapshot = (await prepareData(await decodeHeapSnapshot(bytesOf(JSON.stringify(snapshot))))).heapSnapshots[0];
    const { objects, breakdown } = heapSnapshot;
    const rootVia = () => breakdown.rootVia
        .filter(entry => entry.samples > 0)
        .map(({ index, samples, selfValue }) => [heapSnapshot.holders[index].name, samples, selfValue]);

    assert.equal(objects[2].holder.name, '(root)');
    assert.equal(heapSnapshot.holders[heapSnapshot.viaHolders[2]], objects[1].holder);
    assert.deepEqual(rootVia(), [['Foo', 1, 24]]);

    breakdown.groupFilter.setSelection('include', ['other']);
    assert.deepEqual(rootVia(), [['Foo', 1, 24]]);

    breakdown.classFilter.setSelection('include', [String(heapSnapshot.classes.find(nodeClass => nodeClass.name === '(array)')!.index)]);
    assert.deepEqual(rootVia(), []);
});

// The class filter selects the objects of classes: the strings of the snapshot are held by Foo and by the root
test('objects of a heap snapshot by their holders, of a class', async () => {
    const heapSnapshot = (await prepareData(await decodeHeapSnapshot(bytesOf(locatedHeapSnapshotText)))).heapSnapshots[0];
    const { breakdown } = heapSnapshot;
    const stringClass = heapSnapshot.classes.find(nodeClass => nodeClass.name === '(string)')!;
    const holders = () => breakdown.holders
        .filter(entry => entry.samples > 0)
        .map(({ index, samples, selfValue }) => [heapSnapshot.holders[index].name, samples, selfValue]);

    breakdown.classFilter.setSelection('include', [String(stringClass.index)]);
    assert.deepEqual(holders(), [['(root)', 1, 40], ['Foo', 1, 24]]);
    assert.deepEqual(
        (breakdown.modules as { dict: { filtered: { entries: { entry: { script: { url: string } | null }; selfValue: number }[] } } })
            .dict.filtered.entries
            .filter(entry => entry.entry.script !== null)
            .map(entry => [entry.entry.script!.url, entry.selfValue]),
        [['https://example.com/app.js', 24]]
    );

    breakdown.classFilter.allowAll();
    assert.deepEqual(holders(), [['(root)', 3, 66], ['Foo', 2, 56]]);
});

// A snapshot of the thread of a profile, written without the script objects of locations: Foo's location takes
// the profile's script by its id, and the call frame of the profile at its line and column holds Foo and its string
test('a heap snapshot beside a trace takes the thread and the scripts of its profile', async () => {
    const snapshot = JSON.parse(locatedHeapSnapshotText);

    snapshot.snapshot.meta.location_fields = ['object_index', 'script_id', 'line', 'column'];
    snapshot.locations = [6, 1, 0, 0];

    const base = { pid: 1, tid: 2, ts: 100, ph: 'P', cat: 'profile', id: 'first' };
    const heapSnapshot = await decodeHeapSnapshot(bytesOf(JSON.stringify(snapshot)));
    const data = await prepareData({
        traceEvents: [
            { ...base, name: 'Profile', args: { data: { startTime: 100 } } },
            {
                ...base,
                name: 'ProfileChunk',
                args: { data: { endTime: 140, cpuProfile: { nodes: cpuNodes, samples: [2, 2, 2] }, timeDeltas: [10, 10, 10] } }
            }
        ],
        heapSnapshots: [{ ...heapSnapshot, _pid: 1, _tid: 2 }]
    });
    const [profile] = data.profiles;
    const work = profile.callFrames.find(callFrame => callFrame.name === 'work')!;
    const located = data.heapSnapshots[0];
    const holderNames = (entries: { index: number; samples: number; selfValue: number }[]) =>
        entries.map(({ index, samples, selfValue }) => [located.holders[index].name, samples, selfValue]);

    assert.equal(located.thread, profile.thread);
    assert.equal(located.objects[1].location!.module, work.module);
    assert.deepEqual(holderNames(subjectHolderEntries(located, { kind: 'callFrame', entry: work })), [['Foo', 2, 56]]);
    assert.deepEqual(holderNames(subjectHolderEntries(located, { kind: 'module', entry: work.module })), [['Foo', 2, 56]]);
});

// A heap snapshot of a trace's metadata, of the isolate of its thread, as a trace converted to typed arrays gives it
async function metadataHeapSnapshot(text: string, isolate: string) {
    return {
        isolate,
        targets: [{ type: 'worker', url: isolate + '.js' }],
        heapSnapshot: await decodeHeapSnapshot(bytesOf(text))
    };
}

// A heap snapshot of a trace's metadata as a recorder writes it: gzip of its JSON in two base64 chunks of one gzip
// stream
function encodedHeapSnapshot(text: string, isolate: string) {
    const compressed = gzipSync(text);
    const half = compressed.length >> 1;

    return {
        isolate,
        targets: [{ type: 'worker', url: isolate + '.js' }],
        encoding: 'gzip+base64',
        chunks: [compressed.subarray(0, half), compressed.subarray(half)].map(bytes => bytes.toString('base64'))
    };
}

// Heap snapshots in a trace's metadata, each of the isolate of its thread, are given decoded: a snapshot takes
// the thread of its isolate whatever their order; a snapshot still encoded, of a trace not converted, is ignored
// with a diagnostic
test('heap snapshots of trace metadata take the threads of their isolates', async () => {
    const profileEvents = (tid: number, isolate: string) => {
        const base = { pid: 1, tid, ts: 100, ph: 'P', cat: 'profile', id: isolate };

        return [
            { ...base, name: 'Profile', args: { data: { startTime: 100, isolate } } },
            {
                ...base,
                name: 'ProfileChunk',
                args: { data: { endTime: 140, cpuProfile: { nodes: cpuNodes, samples: [2, 2, 2] }, timeDeltas: [10, 10, 10] } }
            }
        ];
    };
    const data = await prepareData({
        traceEvents: [...profileEvents(2, 'main'), ...profileEvents(3, 'worker')],
        metadata: {
            heapSnapshots: [
                await metadataHeapSnapshot(heapSnapshotText, 'worker'),
                await metadataHeapSnapshot(locatedHeapSnapshotText, 'main'),
                { isolate: 'main', encoding: 'gzip+base64', chunks: ['H4sI'] }
            ]
        }
    });
    const threadOf = (isolate: string) => data.profiles.find(profile => profile.thread.isolate === isolate)!.thread;
    const [worker, main] = data.heapSnapshots;
    const ignored = data.diagnostics
        .filter(diagnostic => diagnostic.message.startsWith('Ignored a heap snapshot of trace metadata'))
        .map(diagnostic => diagnostic.details);

    assert.equal(data.heapSnapshots.length, 2);
    assert.equal(worker.thread, threadOf('worker'));
    assert.equal(main.thread, threadOf('main'));
    assert.deepEqual([worker.isolate, worker.targets], ['worker', [{ type: 'worker', url: 'worker.js' }]]);
    assert.deepEqual(
        [worker.nodes.length, main.nodes.length],
        [JSON.parse(heapSnapshotText).snapshot.node_count, JSON.parse(locatedHeapSnapshotText).snapshot.node_count]
    );
    assert.deepEqual(ignored, [{ isolate: 'main', encoding: 'gzip+base64' }]);
});

// A trace is converted to typed arrays before it's written so: an encoded snapshot of its metadata takes its decoded
// snapshot in place of its chunks, the strings as their bytes and offsets, and is taken as given; chunks that fail
// to decode are kept, with their error
test('heap snapshots of trace metadata converted to typed arrays', async () => {
    const base = { pid: 1, tid: 2, ts: 100, ph: 'P', cat: 'profile', id: 'capture', name: 'Profile' };
    const trace = {
        traceEvents: [{ ...base, args: { data: { startTime: 100, isolate: 'main' } } }],
        metadata: {
            heapSnapshots: [
                encodedHeapSnapshot(heapSnapshotText, 'main'),
                { isolate: 'worker', encoding: 'gzip+base64', chunks: ['bm90IGd6aXA='] }
            ]
        }
    };
    const errors = await decodeTraceHeapSnapshots(trace);
    const [converted, failed] = trace.metadata.heapSnapshots as Record<string, unknown>[];
    const { strings } = converted.heapSnapshot as { strings: { bytes: unknown; starts: unknown } };

    assert.deepEqual(Object.keys(converted).sort(), ['heapSnapshot', 'isolate', 'targets']);
    assert.ok(strings.bytes instanceof Uint8Array && strings.starts instanceof Uint32Array);
    assert.deepEqual(errors.map(error => error.isolate), ['worker']);
    assert.deepEqual(failed.chunks, ['bm90IGd6aXA=']);

    const data = await prepareData(trace);
    const [heapSnapshot] = data.heapSnapshots;

    assert.equal(data.heapSnapshots.length, 1);
    assert.equal(heapSnapshot.thread.isolate, 'main');
    assert.equal(heapSnapshot.objects[1].name, 'Foo');
});

// Allocations of a capture alive in a heap snapshot of its isolate are paired with the IDs of their objects: the string
// of ID 5 links allocation 2, the root of ID 1 links none; the string class is all of the site of allocation 2, of no
// location without the locations of allocations
test('objects of a heap snapshot of trace metadata link their allocations', async () => {
    const base = { pid: 1, tid: 2, ph: 'P', cat: 'profile', id: 'capture' };
    const data = await prepareData({
        traceEvents: [
            { ...base, ts: 100, name: 'Profile', args: { data: { startTime: 100, isolate: 'main' } } },
            {
                ...base,
                ts: 110,
                name: 'ProfileChunk',
                args: { data: { isolate: 'main', allocationSamples: { ids: [1, 2, 3], sizes: [16, 40, 32] } } }
            },
            {
                ...base,
                ts: 120,
                name: 'ProfileChunk',
                args: { data: { isolate: 'main', allocationHeapObjectIds: { allocationIds: '[2]', heapObjectIds: '[5]' } } }
            }
        ],
        metadata: { heapSnapshots: [await metadataHeapSnapshot(heapSnapshotText, 'main')] }
    });
    const [heapSnapshot] = data.heapSnapshots;
    const allocationsOf = (index: number) =>
        heapSnapshot.objects[index].allocations.map(({ index, id, size }) => ({ index, id, size }));

    const stringClass = heapSnapshot.classes.find(nodeClass => nodeClass.name === '(string)')!;

    assert.equal(heapSnapshot.allocations!.memline, data.profiles[0].lines.find(line => line.type === 'memline'));
    assert.deepEqual(allocationsOf(2), [{ index: 1, id: 2, size: 40 }]);
    assert.deepEqual(allocationsOf(0), []);
    assert.deepEqual(classAllocationSites(heapSnapshot, stringClass.index), {
        sites: [{ location: null, count: 1, selfSize: 24, allocations: 1, size: 40 }],
        linked: { count: 1, selfSize: 24 },
        rest: { count: 0, selfSize: 0 }
    });
});

// An inline script starts at line 3, column 4 of its document: the profile and the snapshot give Foo's position
// in the document, 3:6, while the call frame and the holder take it in the script, 0:2, so the call frame holds Foo
test('a heap snapshot beside a trace takes the positions of holders in the scripts of the profile', async () => {
    const snapshot = JSON.parse(locatedHeapSnapshotText);

    snapshot.snapshot.meta.location_fields = ['object_index', 'script_id', 'line', 'column'];
    snapshot.locations = [6, 1, 3, 6];

    const base = { pid: 1, tid: 2, ts: 100, ph: 'P', cat: 'profile', id: 'first' };
    const nodes = cpuNodes.map(node => node.id === 2
        ? { ...node, callFrame: { ...node.callFrame, lineNumber: 3, columnNumber: 6 } }
        : node
    );
    const heapSnapshot = await decodeHeapSnapshot(bytesOf(JSON.stringify(snapshot)));
    const data = await prepareData({
        traceEvents: [
            {
                ph: 'X',
                cat: 'disabled-by-default-v8.source',
                name: 'ScriptCatchup',
                pid: 1,
                tid: 2,
                ts: 50,
                args: { data: { scriptId: 1, url: '/script.js', lineOffset: 3, columnOffset: 4 } }
            },
            { ...base, name: 'Profile', args: { data: { startTime: 100 } } },
            {
                ...base,
                name: 'ProfileChunk',
                args: { data: { endTime: 140, cpuProfile: { nodes, samples: [2, 2, 2] }, timeDeltas: [10, 10, 10] } }
            }
        ],
        heapSnapshots: [{ ...heapSnapshot, _pid: 1, _tid: 2 }]
    });
    const [profile] = data.profiles;
    const work = profile.callFrames.find(callFrame => callFrame.name === 'work')!;
    const located = data.heapSnapshots[0];
    const foo = located.objects[1].location!;

    assert.deepEqual([work.line, work.column], [0, 2]);
    assert.deepEqual([foo.name, foo.line, foo.column], ['Foo', 0, 2]);
    assert.deepEqual(subjectHolderEntries(located, { kind: 'callFrame', entry: work }).map(entry => entry.index), [foo.index]);
});
