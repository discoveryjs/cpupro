import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import jora from 'jora';
import * as scriptFunctions from '../prepare/misc/script-function-resolution.js';
import { methods } from '../jora/index.mjs';
import { createRootScope } from '../jora/scope.js';
import { createScript } from '../prepare/preprocessing/scripts.js';
import { parseScriptFixture } from '../../test/fixtures/scripts.js';
import { contentQuery, findContent, findView } from '../../test/helpers/view-config.js';
import { importDefinitions } from '../../test/helpers/discovery-definitions.js';

const pages = await importDefinitions('page', () => import('./module.js'));

const query = jora.setup({ methods });
const section = findView(pages.get('module'), { view: 'expand', when: 'script' });
const scriptEntry = query(section.data);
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

    assert.equal(scriptEntry({ script }, context), thread.scripts[0]);
    assert.deepEqual(scriptEntry({ script: original }, context), { script: original, compilation: null });
});

test('the script of a module is parsed only when its section is expanded and summarized as on the scripts page', async () => {
    const { script, thread } = createThread();
    const context = { scope: createRootScope([], { thread }, null, null) };
    const entry = scriptEntry({ script }, context);
    const headerUrl = contentQuery(query, findContent(section.header, 'text:script.url'));

    parser.mockClear();
    headerUrl(entry, context);
    assert.equal(parser.mock.calls.length, 0);

    const parsed = await query(section.content.data)(entry, context);
    const [row] = query(section.content.content.data)(parsed, context);

    assert.deepEqual(parser.mock.calls, [[[script]]]);
    assert.equal(row.script, script);
    assert.equal(row.functions, 1);
});
