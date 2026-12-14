import type { SetAttributeFilter, Acceptance, PreparedAttributeFilter } from '../../computations/attribute-filter.js';
import type { ProfileLineBreakdown } from '../types.js';

export type FilterComputation = {
    settings: SetAttributeFilter;
    domain: PreparedAttributeFilter['domain'];
    size: number;
    values?: PreparedAttributeFilter['values'];
    compile(settings: SetAttributeFilter): Acceptance;
};
// A filter computation of a line with the breakdowns whose populations it filters
export type LineFilterComputation = FilterComputation & {
    breakdowns: ProfileLineBreakdown[];
};
