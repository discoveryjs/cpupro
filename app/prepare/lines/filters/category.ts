import { SetAttributeFilter } from '../../computations/attribute-filter.js';
import type { LineTreeDimension, ProfileLineBreakdown } from '../types.js';
import type { FilterComputation } from './types.js';
import type { CpuProCategory } from '../../types.js';
import { typeColor } from '../../const.js';

export function createCategoryFilter(breakdowns: ProfileLineBreakdown[]): FilterComputation {
    const { population } = breakdowns[0];
    const sampleCount = population.samplesCount.length;
    const categories = new Set(breakdowns.map(breakdown => breakdown.categories!));
    const names = new Set<string>();

    for (const { tree } of categories) {
        for (const node of tree.nodes) {
            names.add(tree.dictionary[node].name);
        }
    }

    const options = [...names].map(name => ({
        key: name,
        label: name,
        color: typeColor[name]
    }));

    const { values, classes } = createCategoryClasses(categories, sampleCount);

    return {
        settings: new SetAttributeFilter('category', 'Categories', options),
        domain: 'sample',
        size: sampleCount,
        values,
        compile: settings => compileCategoryFilter(settings, classes)
    };
}

// Samples with the same category in every attribution are always accepted or rejected together,
// so acceptance is prepared per class of such samples rather than per sample.
// Classes are refined by one attribution at a time: a class and a category of the next attribution
// give a cell of a dense table
function createCategoryClasses(categories: Set<LineTreeDimension<CpuProCategory>>, sampleCount: number) {
    const values = new Uint32Array(sampleCount); // all samples start in one class with no categories
    let classes: string[][] = [[]];

    for (const { tree, sampleToNode } of categories) {
        const { nodes, dictionary } = tree;
        const categoryCount = dictionary.length;
        const classIds = new Int32Array(classes.length * categoryCount).fill(-1);
        const refinedClasses: string[][] = [];

        for (let sampleId = 0; sampleId < sampleCount; sampleId++) {
            const classId = values[sampleId];
            const categoryIndex = nodes[sampleToNode[sampleId]];
            const cell = classId * categoryCount + categoryIndex;
            let refinedClassId = classIds[cell];

            if (refinedClassId === -1) {
                const names = [...classes[classId], dictionary[categoryIndex].name];

                refinedClassId = refinedClasses.push(names) - 1;
                classIds[cell] = refinedClassId;
            }

            values[sampleId] = refinedClassId;
        }

        classes = refinedClasses;
    }

    return { values, classes };
}

function compileCategoryFilter(settings: SetAttributeFilter, classes: string[][]) {
    const selected = new Set(settings.selectedKeys);
    const include = settings.mode === 'include';

    return Uint8Array.from(classes, names => names.some(name => selected.has(name)) === include ? 1 : 0);
}
