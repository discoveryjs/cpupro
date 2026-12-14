import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import jora from 'jora';
import * as scriptFunctions from '../prepare/misc/script-function-resolution.js';
import { methods } from '../jora/index.mjs';
import { createRootScope } from '../jora/scope.js';
import { createScript } from '../prepare/preprocessing/scripts.js';
import { parseScriptFixture } from '../../test/fixtures/scripts.js';
import { findView } from '../../test/helpers/view-config.js';

const pages = {};
vi.stubGlobal('discovery', { page: { define(name, config) {
    pages[name] = config;
} } });
try {
    await import('./module.js');
} finally {
    vi.unstubAllGlobals();
}

const query = jora.setup({ methods });
const section = findView(pages.module, { view: 'expand', when: 'script' });
const parser = vi.spyOn(scriptFunctions, 'prepareScriptSources').mockResolvedValue(undefined);

// A thread of a script and the original of its source map, which the thread doesn't list
function createThread() {
    const script = createScript(1, 'bundle.js', 'function bundle() {}');
    const original = createScript(2, 'original.ts', 'function original() {}');

    parseScriptFixture(script);
    parseScriptFixture(original);
    original.originalFor = script;

    return { script, original, thread: { scripts: [{ script, compilation: null }], compilations: [] } };
}

test('the script section of a module shows the entry of its script in the thread, an original by itself', () => {
    const { script, original, thread } = createThread();
    const context = { scope: createRootScope([], { thread }, null, null) };

    assert.equal(query(section.data)({ script }, context), thread.scripts[0]);
    assert.deepEqual(query(section.data)({ script: original }, context), { script: original, compilation: null });
});

test('the script of a module is parsed only when its section is expanded and summarized as on the scripts page', async () => {
    const { script, thread } = createThread();
    const context = { scope: createRootScope([], { thread }, null, null) };
    const entry = query(section.data)({ script }, context);

    parser.mockClear();
    query(section.header[2].slice(5))(entry, context);
    assert.equal(parser.mock.calls.length, 0);

    const parsed = await query(section.content.data)(entry, context);
    const [row] = query(section.content.content.data)(parsed, context);

    assert.deepEqual(parser.mock.calls, [[[script]]]);
    assert.equal(row.script, script);
    assert.equal(row.functions, 1);
});
