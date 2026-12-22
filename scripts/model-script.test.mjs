import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { model, raw } from '../build/cpupro-model-script.js';
import aliveAllocations from './model-scripts/alive-allocations.mjs';
import analyzeSignals from './model-scripts/analyze-signals.mjs';
import auditScripts from './model-scripts/audit-scripts.mjs';
import dumpScriptSources from './model-scripts/dump-script-sources.mjs';

test('the built model renders struct through the native query chain', async () => {
    const data = { nested: { value: 42 } };
    const result = await model.queryChain(() => data).render({ view: 'struct', expanded: 2 });

    assert.equal(result.text, '{\n    nested: {\n        value: 42\n    }\n}');
});

test('consoleLog forwards values to the console without changing the query receiver', context => {
    const log = context.mock.method(console, 'log', () => {});
    const data = { value: 42 };

    data.self = data;
    const result = model.query('consoleLog("label", 7)', data);
    const projected = model.query('consoleLog().value', data);

    assert.equal(result, data);
    assert.equal(projected, 42);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [
        [data, 'label', 7],
        [data]
    ]);
});

test('consoleLog is not installed on the raw model', () => {
    assert.throws(() => raw.query('consoleLog()', {}), /consoleLog/);
});

test('renderToConsole uses the text view without Node inspection', async context => {
    const log = context.mock.method(console, 'log', () => {});

    await model.queryChain(() => ({ value: 42 })).renderToConsole('struct');

    assert.equal(log.mock.calls.length, 1);
    assert.deepEqual(log.mock.calls[0].arguments, ['{ value: 42 }']);
});

test('the built model loads and queries a local profile in Node', async () => {
    const filename = fileURLToPath(new URL('../app/demo/chromium.jsonxl', import.meta.url));

    try {
        await model.loadDataFromFile(filename);

        const entries = await model.queryChain('#.scope.breakdown.callFrames.all.dict.entries[:2]');

        assert.equal(entries.length, 2);
        assert.ok(entries[0].entry);
        const result = await model.queryChain(() => entries).render({ view: 'struct', expanded: 2 });

        assert.ok(result.text.includes('[call-frame]'));
        assert.ok(result.text.includes('entryIndex:'));
    } finally {
        model.unloadData();
    }
});

const thread = {
    pid: 1,
    tid: 2
};
const profileEvent = {
    ...thread,
    cat: 'disabled-by-default-v8.cpu_profiler',
    ph: 'P',
    id: '0x1'
};
const scriptSource = 'function fn() {\n    return [1, 2];\n}\nfn();\n';

// A trace of a thread of 3 CPU samples in a function of a script with its source, and of 4 allocations in the script:
// allocation 2 is within a compilation event (its allocation IDs are a half-open range), allocation 3 is collected
// by GC 1 (a GC value is the collection number << 2 | lifespan), the others are alive
const trace = {
    traceEvents: [
        {
            ...thread,
            name: 'thread_name',
            ts: 0,
            ph: 'M',
            cat: '__metadata',
            args: { name: 'CrRendererMain' }
        },
        {
            ...thread,
            name: 'ScriptCatchup',
            ts: 101,
            ph: 'X',
            dur: 0,
            cat: 'disabled-by-default-devtools.v8-source-rundown-sources',
            args: { data: { scriptId: 1, url: 'a.js', sourceText: scriptSource } }
        },
        {
            ...thread,
            name: 'Compile',
            ts: 105,
            ph: 'X',
            dur: 5,
            cat: 'disabled-by-default-v8.compilation_allocations',
            args: {
                data: {
                    isolate: 'i',
                    scriptId: 1,
                    start: 0,
                    end: 20,
                    startAllocationId: 1,
                    endAllocationId: 2
                }
            }
        },
        {
            ...profileEvent,
            name: 'Profile',
            ts: 100,
            args: { data: { startTime: 100, isolate: 'i' } }
        },
        {
            ...profileEvent,
            name: 'ProfileChunk',
            ts: 130,
            args: {
                data: {
                    cpuProfile: {
                        nodes: [
                            {
                                id: 1,
                                callFrame: {
                                    functionName: '(root)',
                                    scriptId: 0,
                                    url: '',
                                    lineNumber: -1,
                                    columnNumber: -1
                                }
                            },
                            {
                                id: 2,
                                parent: 1,
                                callFrame: {
                                    functionName: 'fn',
                                    scriptId: 1,
                                    url: 'a.js',
                                    lineNumber: 0,
                                    columnNumber: 0
                                }
                            }
                        ],
                        samples: [2, 2, 2]
                    },
                    timeDeltas: [10, 10, 10],
                    allocationSampleIds: [1, 2, 4],
                    allocationSamples: {
                        ids: [1, 2, 3, 4],
                        sizes: [16, 32, 48, 64],
                        scriptIds: [1, 1, 1, 1],
                        scriptOffsets: [5, 10, 5, 15],
                        types: [1, 2, 1, 2],
                        typesDict: { 1: 'STRING', 2: 'FIXED_ARRAY' },
                        spaces: [1, 1, 2, 2],
                        spacesDict: { 1: 'new_space', 2: 'old_space' }
                    },
                    allocationGc: { [1 << 2 | 1]: [3] }
                }
            }
        }
    ]
};

// The model scripts read the model by names of its fields, filters and attributes, so they break silently when
// the model renames one; each script runs over a trace that has the data it reads
describe('model scripts over a trace of a script, its compilation and allocations', () => {
    before(() => model.setData(trace));
    after(() => model.unloadData());

    test('audit-scripts reports the script, the compilation and the allocations of the thread', async () => {
        const { reports } = await auditScripts(model);
        const [report] = reports;

        assert.equal(reports.length, 1);
        assert.equal(report.thread, 'CrRendererMain');
        assert.equal(report.scripts, 1);
        assert.equal(report.compilationRecords, 1);
        assert.equal(report.allocations.count, 4);
    });

    test('analyze-signals counts the signals of the thread and their coverage by compilation events', async () => {
        const { profiles } = await analyzeSignals(model, { options: { json: '' } });
        const rowsOf = title => {
            const section = profiles[0].sections.find(entry => entry.title === title);

            return section.rows;
        };
        const signalCount = row => [row.signal, row.count];
        const coverage = row => [row.category, row.samples, row.insideEvents];

        assert.equal(profiles.length, 1);
        assert.deepEqual(rowsOf('Signals').map(signalCount), [
            ['CPU samples', 3],
            ['Allocations', 4],
            ['Compilation events', 1]
        ]);
        assert.deepEqual(rowsOf('CPU samples: coverage by category').map(coverage), [['script', 3, 0]]);
        assert.deepEqual(rowsOf('Allocations: coverage by category').map(coverage), [['script', 4, 1]]);
    });

    test('alive-allocations totals the alive allocations, and those outside compilation events', async () => {
        const report = await aliveAllocations(model, { options: { thread: 'CrRendererMain' } });

        assert.ok(report.includes('Alive total: 3 allocations, 112 bytes'), report);
        assert.ok(report.includes('Outside compilation total: 2 allocations, 80 bytes'), report);
    });

    test('dump-script-sources writes the source of the script', () => {
        const dir = mkdtempSync(join(tmpdir(), 'cpupro-script-sources-'));

        try {
            const result = dumpScriptSources(model, { options: { dir } });

            assert.deepEqual(result, {
                dir,
                generated: 1,
                original: 0,
                size: scriptSource.length
            });
            assert.deepEqual(readdirSync(dir), ['1.js']);
            assert.equal(readFileSync(join(dir, '1.js'), 'utf8'), scriptSource);
        } finally {
            rmSync(dir, { recursive: true });
        }
    });
});
