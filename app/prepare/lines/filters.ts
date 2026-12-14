import { SetAttributeFilter, type PreparedAttributeFilter } from '../computations/attribute-filter.js';
import type { PopulationFilter } from '../computations/population-filter.js';
import type { ProfileLine, ProfileLineBreakdown } from './types.js';
import type { FilterComputation, LineFilterComputation } from './filters/types.js';
import { createCategoryFilter } from './filters/category.js';
import { createAttributeFilter } from './filters/attribute.js';

const breakdownFilterFactories = {
    categories: createCategoryFilter
};

type PreparedComputation = LineFilterComputation & {
    targets: PopulationFilter[];
    revision?: number;
    result?: PreparedAttributeFilter;
};

// Viewports and histogram windows of breakdowns apply the same prepared filters
function filterTargets(breakdowns: ProfileLineBreakdown[]) {
    const targets = breakdowns.flatMap(breakdown => [
        breakdown.populationViewport.filter,
        breakdown.populationWindow.filter
    ]);

    return [...new Set(targets)];
}

// The acceptance of settings by the computation of a filter, as populations read it. Values are read from the
// computation, as a line keys the values of its attributes by signatures once it has them (see createAttributeFilter)
function prepareFilter(computation: FilterComputation, settings: SetAttributeFilter): PreparedAttributeFilter {
    return {
        key: settings.key,
        domain: computation.domain,
        size: computation.size,
        get values() {
            return computation.values;
        },
        accepts: settings.active
            ? computation.compile(settings)
            : null
    };
}

export function prepareLineFilters(line: ProfileLine) {
    const { filters, breakdowns, attributes } = line;
    const targets = filterTargets(breakdowns);
    const computations: PreparedComputation[] = [];
    const include = (computation: FilterComputation | null, filtered: ProfileLineBreakdown[]) => {
        if (!computation) {
            return;
        }

        const candidate = computation.settings;
        const settings = filters.get(candidate.key);

        if (settings instanceof SetAttributeFilter) {
            settings.addOptions(candidate.options);
            computation.settings = settings;
        } else {
            filters.add(candidate);
        }

        computations.push(Object.assign(computation, {
            breakdowns: filtered,
            targets: filterTargets(filtered)
        }));
    };

    filters.batch(() => {
        const populationBreakdowns = new Map<PopulationFilter, ProfileLine['breakdowns']>();

        for (const breakdown of breakdowns) {
            const target = breakdown.populationViewport.filter;
            const sources = populationBreakdowns.get(target);

            if (sources) {
                sources.push(breakdown);
            } else {
                populationBreakdowns.set(target, [breakdown]);
            }
        }

        for (const sources of populationBreakdowns.values()) {
            for (const createFilter of Object.values(breakdownFilterFactories)) {
                include(createFilter(sources), sources);
            }
        }

        for (const attribute of attributes) {
            include(createAttributeFilter(attribute, line.values.length), breakdowns);
        }
    });

    line.filterComputations = computations;

    const update = () => {
        for (const computation of computations) {
            const { settings } = computation;

            if (computation.revision !== settings.revision) {
                computation.result = prepareFilter(computation, settings);
                computation.revision = settings.revision;
            }
        }

        for (const target of targets) {
            target.batch(() => {
                for (const computation of computations) {
                    if (computation.targets.includes(target)) {
                        if (filters.get(computation.settings.key) === computation.settings) {
                            target.set(computation.result!);
                        } else {
                            target.remove(computation.settings.key);
                        }
                    }
                }
            });
        }
    };

    update();

    return filters.subscribe(update);
}

// Filters of the populations of a breakdown that accept options of filters of its line by their keys, apart from
// the line's shared settings: a selection of a filter includes the options it names
export function selectionFilters(
    line: ProfileLine,
    breakdown: ProfileLineBreakdown,
    selection: Record<string, string[]>
) {
    const keys = Object.keys(selection);
    const result: PreparedAttributeFilter[] = [];

    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const computation = line.filterComputations.find(entry =>
            entry.settings.key === key && entry.breakdowns.includes(breakdown)
        );

        if (computation === undefined) {
            throw new Error(`No filter ${key} of the ${breakdown.kind} breakdown of the ${line.type} line`);
        }

        const { label, options } = computation.settings;
        const settings = new SetAttributeFilter(key, label, options);

        settings.setSelection('include', selection[key]);
        result.push(prepareFilter(computation, settings));
    }

    return result;
}
