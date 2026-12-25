import type { Range } from '../../app/prepare/computations/coordinates.js';
import type { ProfileLine, ProfileLineAttribute, ProfileLineBreakdown } from '../../app/prepare/lines/types.js';
import { createLineMapping } from '../../app/prepare/computations/line-mapping.js';
import { createLineFixture, type ProfileFixtureOptions } from './profile.js';
import { createRootScope, deriveScope } from '../../app/jora/scope.js';

// Allocation attributes of `createProfileFixture()`, whose allocation events weigh 16, 32, 48 and 64 bytes:
// events 0 and 2 are alive, event 1 is short-lived and event 3 long-lived; events 0 and 1 are in new space,
// events 2 and 3 in old space
export const allocationAttributes: ProfileFixtureOptions = {
    allocationGc: [0, 1, 0, 2],
    allocationSpaces: [1, 1, 2, 2],
    allocationSpaceNames: { 1: 'new_space', 2: 'old_space' }
};

// Entries of attribute values that are the indices of their dictionary entries
export function dictEntries(dict: unknown[]) {
    return Uint32Array.from(dict, (_, index) => index);
}

// An attribute of a line whose keys are the indices of its dictionary entries, without the values a line defines
// for queries
export function dictAttribute(
    name: ProfileLineAttribute['name'],
    keys: Uint8Array | Uint32Array,
    dict: ProfileLineAttribute['dict']
) {
    return {
        name,
        keys,
        entries: dictEntries(dict),
        dict
    } as ProfileLineAttribute;
}

// The breakdown of a line by its kind
export function findBreakdown(line: ProfileLine, kind: string) {
    const breakdown = line.breakdowns.find(entry => entry.kind === kind);

    if (breakdown === undefined) {
        throw new Error('No breakdown ' + kind);
    }

    return breakdown;
}

// The attribute of a line by its name
export function findAttribute<Name extends ProfileLineAttribute['name']>(line: ProfileLine, name: Name) {
    const attribute = line.attributes.find(entry => entry.name === name);

    if (attribute === undefined) {
        throw new Error('No attribute ' + name);
    }

    return attribute as Extract<ProfileLineAttribute, { name: Name }>;
}

// The context a page gives views and Jora methods for the scope of a breakdown, with a viewport requested when it's
// given
export function scopeContext(breakdown: ProfileLineBreakdown, viewport: Range | null = null) {
    const emptyScope = createRootScope([], null, null, null);

    return {
        scope: deriveScope(emptyScope, { breakdown, viewport })
    };
}

// Events at 125–150 by default (values 10, 10, 5 of sample IDs 0, 1, 0), scoped to the viewport 100–200
export async function createContext(
    options: Parameters<typeof createLineFixture>[0] = {},
    viewport: Range | null = { start: 100, end: 200 }
) {
    const { breakdown } = await createLineFixture({ origin: 125, ...options });

    return scopeContext(breakdown, viewport);
}

export async function createMappedSource(
    axis: ProfileLine,
    values = new Uint32Array([3, 4, 5]),
    mapping = new Uint32Array([0, 1, 2]),
    samples = Uint32Array.from(values, (_, i) => i)
) {
    const { line: source, breakdown } = await createLineFixture({ type: 'memline', values, samples });
    const axisEvents = Uint32Array.from({ length: axis.values.length }, (_, i) => i);
    const { memlineToTimeline, timelineToMemline } = createLineMapping(source, mapping, axis, axisEvents);

    source.mappings[axis.type] = memlineToTimeline;
    axis.mappings[source.type] = timelineToMemline;

    return { source, viewport: breakdown.populationViewport };
}
