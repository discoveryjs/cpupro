import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { Model } from '@discoveryjs/discovery/lib/main/model.js';
import { createProfileFixture } from '../../../test/fixtures/profile.js';
import { findViews } from '../../../test/helpers/view-config.js';
import { createRootScope } from '../../jora/scope.js';
import setup from '../../setup.mjs';

type Mark = { kind: string; offset: number; value: unknown; prop: string };

let view: unknown;
vi.stubGlobal('discovery', { view: { define(name: string, config: unknown) {
    assert.equal(name, 'call-frame-source');
    view = config;
} } });
await import('./call-frame-source.js');
vi.unstubAllGlobals();

const sourceQuery = findViews(view, {})
    .find((config: { data?: unknown }) => typeof config.data === 'string' && config.data.includes('$sampleMarks'))
    .data;
const model = new Model({ setup });

// Two samples of the first function are at the offset 10 of its script
test('the call frame source marks the values of the locations of the call frame in the scope breakdown', async () => {
    const { profile, scriptsMap } = await createProfileFixture({ cpuOnly: true });
    const breakdown = profile.timeline!.breakdowns[0];
    const scope = createRootScope([], profile, 'timeline', breakdown.kind);
    const [, first] = breakdown.callFrames!.tree.dictionary;
    const { dict } = breakdown.locations!.filtered;
    const location = dict.dictionary.find(location => location.callFrame === first)!;

    scriptsMap.get(1)!.source = 'first() { a(); }\nsecond() { b(); }\n';

    const { marks } = model.query(sourceQuery, first, { scope }) as { marks: Mark[] };
    const sampleMarks = marks.filter(mark => mark.kind === 'self' || mark.kind === 'nested');

    // The source view skips a mark without an offset
    assert.deepEqual(marks.filter(mark => typeof mark.offset !== 'number'), []);

    assert.deepEqual(sampleMarks.map(mark => [mark.kind, mark.offset, mark.prop]), [['self', 10, 'selfValue']]);
    assert.equal(sampleMarks[0].value, dict.getEntry(location));
});

// Samples of a location without a position (missed data of the profile) are marked at the start of the function
test('a location without an offset is marked as misattributed at the start of its call frame', async () => {
    const { profile, scriptsMap } = await createProfileFixture({ cpuOnly: true });
    const breakdown = profile.timeline!.breakdowns[0];
    const scope = createRootScope([], profile, 'timeline', breakdown.kind);
    const [, first] = breakdown.callFrames!.tree.dictionary;
    const location = breakdown.locations!.filtered.dict.dictionary.find(location => location.callFrame === first)!;

    scriptsMap.get(1)!.source = 'first() { a(); }\nsecond() { b(); }\n';
    location.scriptOffset = -1;

    const { marks } = model.query(sourceQuery, first, { scope }) as { marks: (Mark & { className?: string })[] };

    assert.deepEqual(
        marks.filter(mark => mark.kind === 'self').map(mark => [mark.offset, mark.className]),
        [[first.start, 'noloc']]
    );
    assert.deepEqual(marks.filter(mark => typeof mark.offset !== 'number'), []);
});
