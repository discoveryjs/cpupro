export type Listener = { fn: () => void };
export class Observer {
    #subscriptions: Listener[] = [];

    subscribe(fn: () => void) {
        let listener: Listener | null = { fn };
        this.#subscriptions.push(listener);

        return () => {
            if (listener !== null) {
                this.#subscriptions = this.#subscriptions.filter(el => el !== listener);
                listener = null;
            }
        };
    }

    notify() {
        for (const { fn } of this.#subscriptions) {
            fn();
        }
    }
}

// Jora reads own properties: expose prototype getters as own enumerable properties
export function exposeGetters(target: object, prototype: object, names: string[]) {
    for (let i = 0; i < names.length; i++) {
        const { get } = Object.getOwnPropertyDescriptor(prototype, names[i])!;

        Object.defineProperty(target, names[i], {
            enumerable: true,
            get: get!.bind(target)
        });
    }
}

export function binarySearch(array: Uint32Array, value: number): number {
    let left = 0;
    let right = array.length - 1;

    while (left <= right) {
        const mid = (left + right) >> 1;
        const midValue = array[mid];

        if (midValue === value) {
            return mid;
        }

        if (midValue < value) {
            left = mid + 1;
        } else {
            right = mid - 1;
        }
    }

    return right === -1 ? 0 : right;
}

export function lowerBound(values: ArrayLike<number>, value: number, upper = false) {
    let start = 0;
    let end = values.length;

    while (start < end) {
        const middle = (start + end) >>> 1;

        if (upper ? values[middle] <= value : values[middle] < value) {
            start = middle + 1;
        } else {
            end = middle;
        }
    }

    return start;
}

// lowerBound when the values before an index are below the value: doubling steps from the index find an end of
// the search, halving finds the result in it, so a value near the index reads a few values
export function lowerBoundFrom(values: ArrayLike<number>, value: number, from: number) {
    let start = from;
    let end = from;
    let size = 1;

    while (end < values.length && values[end] < value) {
        start = end + 1;
        end += size;
        size *= 2;
    }

    end = Math.min(end, values.length);

    while (start < end) {
        const middle = (start + end) >>> 1;

        if (values[middle] < value) {
            start = middle + 1;
        } else {
            end = middle;
        }
    }

    return start;
}

// Starts of the events of every step of nondecreasing values of events: the first event whose value is at least
// so many steps, plus the end of the events for the last step
export function stepStarts(values: Uint32Array | Float64Array, stepCount: number, step: number) {
    const starts = new Uint32Array(stepCount + 1);
    let start = 0;

    // PERF: Steps of nondecreasing values follow each other closely, so the start of a step is searched from the start
    // of the one before it, reading a few values near it rather than all of them
    for (let i = 0; i < stepCount; i++) {
        start = lowerBoundFrom(values, i * step, start);
        starts[i] = start;
    }

    starts[stepCount] = values.length;

    return starts;
}

// Runs of events [starts[i], ends[i]) of a group each, in event order
export type IntervalRuns = {
    starts: Uint32Array;
    ends: Uint32Array;
    groups: Uint32Array;
};

// Runs of events of the innermost of intervals over them. Intervals [starts[i], ends[i]) of events come by their
// starts, an interval before those starting at the same event inside it, so the innermost interval over an event is
// the last one over it: the top of a stack of the intervals over the events swept so far. A run takes the group of
// its interval and continues the run before it of the same group
export function intervalRuns(starts: ArrayLike<number>, ends: ArrayLike<number>, groups: ArrayLike<number>): IntervalRuns {
    const runStarts: number[] = [];
    const runEnds: number[] = [];
    const runGroups: number[] = [];
    const stack: number[] = [];
    let position = 0;
    // Events from the position to an end are of the group of an interval
    const addRun = (end: number, interval: number) => {
        if (end <= position) {
            return;
        }

        const group = groups[interval];
        const last = runEnds.length - 1;

        if (last >= 0 && runEnds[last] === position && runGroups[last] === group) {
            runEnds[last] = end;
        } else {
            runStarts.push(position);
            runEnds.push(end);
            runGroups.push(group);
        }

        position = end;
    };
    // Intervals over the events up to a position give their runs, those ending before it leave the stack
    const sweep = (until: number) => {
        while (stack.length > 0) {
            const top = stack[stack.length - 1];

            if (ends[top] > until) {
                addRun(until, top);
                break;
            }

            addRun(ends[top], top);
            stack.pop();
        }

        position = Math.max(position, until);
    };

    for (let i = 0; i < starts.length; i++) {
        if (ends[i] > starts[i]) {
            sweep(starts[i]);
            stack.push(i);
        }
    }

    sweep(Infinity);

    return {
        starts: Uint32Array.from(runStarts),
        ends: Uint32Array.from(runEnds),
        groups: Uint32Array.from(runGroups)
    };
}
