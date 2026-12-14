import { typeColor, typeColorComponents, typeOrder, vmFunctionStateTierHotness } from '../prepare/const.js';
import { methods as binMethods } from './bin.js';
import { methods as callTreeMethods, makeDictMask, makeSamplesMask } from './call-tree.js';
import { methods as disassembleMethods } from './disassemble.js';
import { methods as positionTableMethods } from './position-table.js';
import { methods as profileMethods, assertions as profileAssertions, getProfileOrScopeProfile } from './profile.js';
import { methods as samplesMethods } from './samples.js';
import { methods as sourceMethods } from './source.js';
import { methods as ownershipMethods } from './ownership.js';
import { methods as heapSnapshotMethods } from './heap-snapshot.js';
import { methods as filterMethods, assertions as filterAssertions } from './filters.js';
import { methods as viewportMethods } from './viewport.js';
import { methods as scopeMethods } from './scope.js';
import { methods as eventsMethods } from './events.js';
import { methods as signalsMethods } from './signals.js';
import { formatMicrosecondsTime } from '../prepare/misc/time-utils.js';
import { scriptSourceSummary, scriptSourceFunctions, parseScriptSources } from './script-compilation.js';

const sessionColorComponents = new Map();
const sessionColor = new Map();
const abbr = {
    Ignition: 'Ig',
    Sparkplug: 'Sp',
    Maglev: 'Ml',
    Turboprop: 'Tp',
    Turbofan: 'Tf',
    Turboshaft: 'Ts',
    Unknown: '??'
};

// Keys of the events of an attribute accepted by a test of its dictionary entries
function attributeKeysMask(attribute, test) {
    const entriesMask = makeDictMask({ dictionary: attribute.dict }, test);
    const mask = new Uint8Array(attribute.entries.length);

    for (let i = 0; i < mask.length; i++) {
        mask[i] = entriesMask[attribute.entries[i]];
    }

    return mask;
}

function shortNum(current, units, base = 1000) {
    const sign = current < 0 ? '-' : '';
    let unitIdx = 0;

    current = Math.round(Math.abs(current));

    while (current > base && unitIdx < units.length - 1) {
        current /= base;
        unitIdx++;
    }

    const value = unitIdx === 0
        ? current
        : current < 100
            ? current.toFixed(1).replace(/\.0/, '')
            : Math.round(current);

    return sign + value + units[unitIdx];
}

export const assertions = {
    ...profileAssertions,
    ...filterAssertions,
    original: 'script.originalFor'
};
// Event ranges of the runs of the owners a mask selects (by their subjects)
function ownerRuns(owners, mask) {
    const { starts, ends, subjects } = owners;
    const ranges = [];

    for (let i = 0; i < starts.length; i++) {
        if (mask[subjects[i]] !== 0) {
            ranges.push([starts[i], ends[i]]);
        }
    }

    return ranges;
}

export const methods = {
    ...binMethods,
    ...callTreeMethods,
    ...disassembleMethods,
    ...positionTableMethods,
    ...samplesMethods,
    ...sourceMethods,
    ...profileMethods,
    ...ownershipMethods,
    ...heapSnapshotMethods,
    ...filterMethods,
    ...viewportMethods,
    ...scopeMethods,
    ...eventsMethods,
    ...signalsMethods,
    scriptSourceSummary,
    scriptSourceFunctions,
    parseScriptSources,

    order(value) {
        return typeOrder[value] || 100;
    },
    color(value, comp) {
        const dict = comp ? typeColorComponents : typeColor;
        return dict[value] || dict.unknown;
    },
    // FIXME: temporary solution
    colorRand(value, comp) {
        const dict = comp ? typeColorComponents : typeColor;
        const map = comp ? sessionColorComponents : sessionColor;

        if (!map.has(value)) {
            const keys = Object.keys(dict);
            map.set(value, dict[keys[Math.floor(Math.random() * keys.length)]]);
        }

        return map.get(value);
    },
    abbr(value) {
        return abbr[value] || value;
    },
    hotness(tier) {
        return vmFunctionStateTierHotness[tier] || 'unknown';
    },
    toFixed(value, prec = 2) {
        return Number(value).toFixed(prec);
    },
    percent(value, prec = 2) {
        return (100 * value).toFixed(prec) + '%';
    },
    totalPercent(value, prec = 2) {
        const totalTime = (this.context.context || this.context)?.data?.totalTime; // the method can be invoked in struct annotation context
        const percent = 100 * value / totalTime;
        const min = 1 / Math.pow(10, prec || 1);
        return percent >= min ? percent.toFixed(prec || 1) + '%' : percent !== 0 ? '<' + min + '%' : '0%';
    },
    duration(value) {
        const totalTime = (this.context.context || this.context)?.data?.totalTime; // the method can be invoked in struct annotation context
        const percent = 100 * value / totalTime;
        return (value / 1000).toFixed(1) + 'ms' + (percent >= 0.01 ? ' / ' + percent.toFixed(2) + '%' : '');
    },
    ms(value) {
        return (value / 1000).toFixed(1) + 'ms';
    },
    kb(value) {
        return (value / 1000).toFixed(1) + 'Kb';
    },
    bytes(current, bytes = 'b', base = 1000) {
        if (typeof bytes !== 'string') {
            bytes = bytes ? 'b' : '';
        }
        return shortNum(current, [bytes, 'Kb', 'Mb', 'Gb'], base);
    },
    shortNum(current) {
        return shortNum(current, ['', 'K', 'M', 'G']);
    },
    formatMicrosecondsTime,
    formatMicrosecondsTimeFixed(value, duration) {
        return formatMicrosecondsTime(value, duration, true);
    },
    zip(left, leftValue = value => value, right, rightValue = value => value) {
        const map = new Map(left.map(element => [leftValue(element), { left: element, right: null }]));

        for (const element of right) {
            const entry = map.get(rightValue(element));

            if (entry !== undefined) {
                entry.right = element;
            }
        }

        return [...map.values()];
    },
    getEntry(source, subject) {
        if (typeof source?.getEntry === 'function') {
            return source.getEntry(subject);
        }
    },
    updownSum(values, getValue = value => value) {
        let up = 0;
        let down = 0;

        if (Array.isArray(values) && values.length > 1) {
            let prev = getValue(values[0]);
            for (let i = 1; i < values.length; i++) {
                const value = getValue(values[i]);

                if (value > prev) {
                    up += value - prev;
                } else if (value < prev) {
                    down += prev - value;
                }

                prev = value;
            }
        }

        return { up, down };
    },
    allocationsMatrix(source, sampleTimings, test, profile) {
        const memline = getProfileOrScopeProfile(profile, this.context)?.memline;
        const allocationTypeAttribute = memline?.attributes.find(attr => attr.name === 'allocationType') || null;
        const allocationLifespanAttribute = memline?.attributes.find(attr => attr.name === 'allocationLifespan') || null;

        if (!allocationTypeAttribute || !allocationLifespanAttribute) {
            return [];
        }

        // Keys of events give their dictionary entries through the entries of attributes
        const {
            keys: lifespanCodes,
            entries: lifespanEntries,
            dict: valueLifespansDict
        } = allocationLifespanAttribute;
        const {
            keys: typeCodes,
            entries: typeEntries,
            dict: valueTypesDict
        } = allocationTypeAttribute;
        const { samples, values, sinkId, boundaryCuts } = sampleTimings;
        const timespanCount = valueLifespansDict.length;
        const typeCount = valueTypesDict.length;
        const counts = new Uint32Array(timespanCount * typeCount);
        const sums = new Float64Array(timespanCount * typeCount); // sums of event values go beyond 2^32
        const mins = new Uint32Array(timespanCount * typeCount);
        const maxs = new Uint32Array(timespanCount * typeCount);
        // Owners of allocations select their runs, values of a dictionary and samples select events
        const ownerMask = source.subjects
            ? makeDictMask({ dictionary: source.dict }, test)
            : null;
        const sampleIds = ownerMask !== null
            ? null
            : source.dict ? source.keys : samples;
        const samplesMask = ownerMask !== null
            ? null
            : source.dict
                ? attributeKeysMask(source, test)
                : makeSamplesMask(source, test, 1);
        const ranges = ownerMask !== null
            ? ownerRuns(source, ownerMask)
            : [[0, values.length]];
        const result = [];
        let cutIndex = 0;

        for (let i = 0; i < ranges.length; i++) {
            const rangeEnd = ranges[i][1];
            let start = ranges[i][0];

            while (cutIndex < boundaryCuts.length && boundaryCuts[cutIndex].index < start) {
                cutIndex++;
            }

            while (start < rangeEnd) {
                const cut = cutIndex < boundaryCuts.length && boundaryCuts[cutIndex].index < rangeEnd
                    ? boundaryCuts[cutIndex]
                    : null;
                const end = cut ? cut.index : rangeEnd;

                for (let eventIndex = start; eventIndex < end; eventIndex++) {
                    if (samples[eventIndex] !== sinkId && (sampleIds === null || samplesMask[sampleIds[eventIndex]] !== 0)) {
                        const value = values[eventIndex];

                        if (value !== 0) {
                            const index = typeEntries[typeCodes[eventIndex]] * timespanCount + lifespanEntries[lifespanCodes[eventIndex]];

                            counts[index]++;
                            sums[index] += value;
                            mins[index] = mins[index] ? Math.min(mins[index], value) : value;
                            maxs[index] = Math.max(maxs[index], value);
                        }
                    }
                }

                if (cut) {
                    const value = values[end] - cut.value;

                    if (value !== 0 && samples[end] !== sinkId && (sampleIds === null || samplesMask[sampleIds[end]] !== 0)) {
                        const index = typeEntries[typeCodes[end]] * timespanCount + lifespanEntries[lifespanCodes[end]];

                        counts[index]++;
                        sums[index] += value;
                        mins[index] = mins[index] ? Math.min(mins[index], value) : value;
                        maxs[index] = Math.max(maxs[index], value);
                    }

                    cutIndex++;
                    start = end + 1;
                } else {
                    start = end;
                }
            }
        }

        for (let i = 0; i < valueTypesDict.length; i++) {
            const entry = {
                type: valueTypesDict[i],
                total: {
                    count: 0,
                    sum: 0,
                    min: Infinity,
                    max: 0
                }
            };

            for (let j = 0; j < valueLifespansDict.length; j++) {
                const index = i * timespanCount + j;
                const count = counts[index];

                if (count > 0) {
                    entry.total.count += counts[index];
                    entry.total.sum += sums[index];
                    entry.total.min = Math.min(entry.total.min, mins[index]);
                    entry.total.max = Math.max(entry.total.max, maxs[index]);
                }

                entry[valueLifespansDict[j]] = {
                    count: counts[index],
                    sum: sums[index],
                    min: mins[index],
                    max: maxs[index]
                };
            }

            if (entry.total.count) {
                result.push(entry);
            }
        }
        return result;
    },

    selectCountersWithOuters(counters, start, end) {
        const firstIndex = counters?.findIndex(counter => counter.tm >= start) ?? -1;
        const lastIndex = counters?.findLastIndex(counter => counter.tm <= end) ?? -1;

        if (firstIndex === -1 || lastIndex === -1) {
            return [];
        }

        const result = counters.slice(firstIndex, lastIndex + 1);

        if (firstIndex > 0) {
            const outerCounter = counters[firstIndex - 1];
            const firstCounter = counters[firstIndex];
            const fraction = (start - outerCounter.tm) / (firstCounter.tm - outerCounter.tm);
            const value = outerCounter.value +
                (firstCounter.value - outerCounter.value) * fraction;

            result.unshift({ tm: start, value, event: outerCounter.event });
        } else {
            result.unshift({ tm: start, value: counters[firstIndex].value, event: counters[firstIndex].event });
        }

        if (lastIndex < counters.length - 1) {
            const outerCounter = counters[lastIndex + 1];
            const lastCounter = counters[lastIndex];
            const fraction = (end - lastCounter.tm) / (outerCounter.tm - lastCounter.tm);
            const value = lastCounter.value +
                (outerCounter.value - lastCounter.value) * fraction;

            result.push({ tm: end, value, event: outerCounter.event });
        } else {
            result.push({ tm: end, value: counters[lastIndex].value, event: counters[lastIndex].event });
        }

        return result;
    },

    combineCounters(counters, identity = () => undefined) {
        const defaultId = Symbol('default');
        const lastValues = new Map();
        const result = [];
        let value = 0;

        for (const counter of counters.toSorted((a, b) => a.tm - b.tm)) {
            const id = identity(counter) ?? defaultId;
            const lastValue = lastValues.get(id) ?? 0;
            const delta = counter.value - lastValue;

            value += delta;

            result.push({
                tm: counter.tm,
                value,
                event: counter.event
            });

            lastValues.set(id, counter.value);
        }

        return result;
    }
};

// import { trackExecutionTime } from './jora-methods-bench.js';
// TIMINGS && trackExecutionTime(methods, ['select', 'selectBy', 'subtreeSamples', 'nestedValues', 'binCalls']);
