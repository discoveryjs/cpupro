import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Model } from '@discoveryjs/discovery/lib/main/model.js';
import { createProfileFixture } from '../../test/fixtures/profile.js';
import { createRootScope } from '../jora/scope.js';
import setup from '../setup.mjs';
import defineSources from './sources.js';

const model = new Model({ setup });

defineSources(model);

// Two samples of the first function are at the offset 10 of its script, 20 μs of self time
test('the call frame source marks values of the scope breakdown at the locations of the call frame', async () => {
    const { profile, scriptsMap } = await createProfileFixture({ cpuOnly: true });
    const breakdown = profile.timeline!.breakdowns[0];
    const scope = createRootScope([], profile, 'timeline', breakdown.kind);
    const [, first] = breakdown.callFrames!.tree.dictionary;

    scriptsMap.get(1)!.source = 'first() { a(); }\nsecond() { b(); }\n';

    const { text } = await model.textView.renderString(null, { view: 'call-frame-source' }, first, { scope });

    assert.equal(text, '```js\n1 │ first() { /* self: 0.0 ms */a(); }\n```');
});
