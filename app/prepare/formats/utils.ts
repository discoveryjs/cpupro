export type NumericArrayOrder = 'consecutive' | 'ascending' | 'unordered';

// Consecutive values have a step of one; ascending values may include gaps or repeats. The first step of ascending
// values other than one is given by the index of the value after it, -1 for values of other orders
export function getNumericArrayOrder(values: ArrayLike<number>): { order: NumericArrayOrder; gapIndex: number } {
    let gapIndex = -1;
    let previous = values[0] ?? 0;

    for (let index = 1; index < values.length; index++) {
        const current = values[index];

        if (current < previous) {
            return { order: 'unordered', gapIndex: -1 };
        }

        if (current !== previous + 1 && gapIndex === -1) {
            gapIndex = index;
        }

        previous = current;
    }

    if (gapIndex === -1) {
        return { order: 'consecutive', gapIndex };
    }

    return { order: 'ascending', gapIndex };
}
