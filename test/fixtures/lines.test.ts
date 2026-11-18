import assert from 'node:assert/strict';
import { test } from 'vitest';
import { allocationAttributes, findBreakdown, scopeContext } from './lines.js';
import { createLineFixture, createProfileFixture } from './profile.js';
import { lineViewport } from '../../app/jora/viewport.js';

type LifespanAttribute = {
    values: ArrayLike<number>;
    dict: string[];
};
type SpaceAttribute = {
    values: ArrayLike<number>;
    dict: { code: string }[];
};

test('allocation attributes give the lifespans and spaces of the fixture allocation events', async () => {
    const { profile } = await createProfileFixture(allocationAttributes);
    const line = profile.memline!;
    const lifespan = line.attributes.find(entry => entry.name === 'allocationLifespan')! as LifespanAttribute;
    const space = line.attributes.find(entry => entry.name === 'allocationSpace')! as SpaceAttribute;
    const lifespanName = (code: number) => lifespan.dict[lifespan.entries[code]];
    const spaceCode = (code: number) => space.dict[space.entries[code]].code;

    assert.deepEqual([...line.values], [16, 32, 48, 64]);
    assert.deepEqual(Array.from(lifespan.keys, lifespanName), ['alive', 'short-lived', 'alive', 'long-lived']);
    assert.deepEqual(Array.from(space.keys, spaceCode), ['new_space', 'new_space', 'old_space', 'old_space']);
});

test('a breakdown is found by its kind, a missing kind throws', async () => {
    const { profile } = await createProfileFixture();
    const line = profile.memline!;

    assert.equal(findBreakdown(line, 'location').kind, 'location');
    assert.throws(() => findBreakdown(line, 'unknown'), /No breakdown unknown/);
});

test('the scope context of a breakdown is of its line and profile', async () => {
    const { profile, line, breakdown } = await createLineFixture();
    const viewport = { start: 5, end: 15 };

    const { scope } = scopeContext(breakdown, viewport);

    assert.equal(scope.viewport, viewport);
    assert.equal(scope.line, line);
    assert.equal(scope.profile, profile);
    assert.equal(scope.breakdown, breakdown);
    assert.deepEqual(scopeContext(breakdown).scope.viewport, lineViewport(line));
});
