import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Model } from '@discoveryjs/discovery/lib/main/model.js';
import { createProfileFixture } from '../../../test/fixtures/profile.js';
import { findViews } from '../../../test/helpers/view-config.js';
import { importDefinitions } from '../../../test/helpers/discovery-definitions.js';
import { createRootScope } from '../../jora/scope.js';
import setup from '../../setup.mjs';

type Mark = { kind: string; offset: number; value: unknown; prop: string };

const views = await importDefinitions('view', () => import('./call-frame-source.js'));
const view = views.get('call-frame-source');

const marksQuery = (config: { data?: unknown }) => typeof config.data === 'string' && config.data.includes('$sampleMarks');
const sourceQuery = findViews(view, {}).find(marksQuery).data;
const model = new Model({ setup });

// The first function of a CPU profile fixture, its location in the scope breakdown and the scope of the breakdown,
// its script given a source
async function createFirstFunction() {
    const { profile, scriptsMap } = await createProfileFixture({ cpuOnly: true });
    const breakdown = profile.timeline!.breakdowns[0];
    const scope = createRootScope([], profile, 'timeline', breakdown.kind);
    const [, first] = breakdown.callFrames!.tree.dictionary;
    const { dict } = breakdown.locations!.filtered;
    const location = dict.dictionary.find(entry => entry.callFrame === first)!;

    scriptsMap.get(1)!.source = 'first() { a(); }\nsecond() { b(); }\n';

    return { scope, first, dict, location };
}

// Two samples of the first function are at the offset 10 of its script
test('the call frame source marks the values of the locations of the call frame in the scope breakdown', async () => {
    const { scope, first, dict, location } = await createFirstFunction();
    const { marks } = model.query(sourceQuery, first, { scope }) as { marks: Mark[] };
    const sampleMarks = marks.filter(mark => mark.kind === 'self' || mark.kind === 'nested');

    // The source view skips a mark without an offset
    assert.deepEqual(marks.filter(mark => typeof mark.offset !== 'number'), []);

    assert.deepEqual(sampleMarks.map(mark => [mark.kind, mark.offset, mark.prop]), [['self', 10, 'selfValue']]);
    assert.equal(sampleMarks[0].value, dict.getEntry(location));
});

// Samples of a location without a position (missed data of the profile) are marked at the start of the function
test('a location without an offset is marked as misattributed at the start of its call frame', async () => {
    const { scope, first, location } = await createFirstFunction();

    location.scriptOffset = -1;

    const { marks } = model.query(sourceQuery, first, { scope }) as { marks: (Mark & { className?: string })[] };

    assert.deepEqual(
        marks.filter(mark => mark.kind === 'self').map(mark => [mark.offset, mark.className]),
        [[first.start, 'noloc']]
    );
    assert.deepEqual(marks.filter(mark => typeof mark.offset !== 'number'), []);
});
