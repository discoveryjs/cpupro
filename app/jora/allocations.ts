import type { ProfileLineAttribute, ProfileMemline } from '../prepare/lines/types.js';
import type { Range } from '../prepare/computations/coordinates.js';
import { aggregateAttributes } from '../prepare/lines/attribute-totals.js';
import { getLineColumnMaxima, type LineColumnMaxima } from '../prepare/lines/column-maxima.js';
import { attributeEntryColor, lineBreakdown, methods as binMethods } from './bin.js';
import { resolveScopeProfileLine, resolveScopeProfileLineBreakdown } from './profile.js';
import { deriveScope } from './scope.js';
import { lineExtent, lineViewport } from './viewport.js';

// Allocations of the memline and their attributes: rows and totals of attributes, scales of their histograms and birth
// epochs, read on the scope line's axis through the bins of the memline (see binLineToAxisLine)

// Scales of the rows of histograms of an allocation attribute: highest columns of a duration over the line viewport,
// of the total and of a shown row's track
type ColumnMaxFn = (duration: number, columnStart: number) => number;
type AttributeColumnMax = {
    readonly total: ColumnMaxFn;
    track(index: number): ColumnMaxFn;
};

// The tracks of the values of an attribute (by their dictionary indices), kept so a row reads the same function
function attributeTracks(columnMaxima: LineColumnMaxima, attribute: ProfileLineAttribute) {
    const tracks: ColumnMaxFn[] = [];

    for (let i = 0; i < attribute.dict.length; i++) {
        const track = (duration: number, columnStart: number) =>
            columnMaxima.track(attribute, i, duration, columnStart);

        tracks.push(track);
    }

    return tracks;
}

export const methods = {
    binAllocationAttribute(name: ProfileLineAttribute['name'], binCount = 500) {
        const line = resolveScopeProfileLine('memline', this.context);

        if (!line) {
            return [];
        }

        const attribute = line.attributes.find(attribute => attribute.name === name);

        return attribute
            ? binMethods.binLineToAxisLine.call(this, line, attribute, undefined, binCount)
            : [];
    },

    // Rows of an allocation attribute in dictionary order with their totals over the whole line: unlike bins,
    // they don't depend on the viewport or filters, so their set and order are kept while zooming
    allocationAttributeRows(name: ProfileLineAttribute['name']) {
        const line = resolveScopeProfileLine('memline', this.context);
        const attribute = line?.attributes.find(attribute => attribute.name === name);
        // Base populations of the line's breakdowns hold all of its events, so the first one gives the line's
        // totals; a line without populations has no rows, as it has no histograms
        const breakdown = line?.breakdowns[0];

        if (!attribute || !breakdown) {
            return [];
        }

        const totals = aggregateAttributes(breakdown.population, [attribute]).samplesTotal;

        return attribute.dict.map((entry, index) => ({
            index,
            entry,
            color: attributeEntryColor(entry),
            value: totals[index]
        }));
    },

    // Allocations by their birth epochs, a row per run of the memline's allocationBirthEpochs: the marker of the
    // collection they were born after, the range of the run on the memline axis and its sizes by lifespan in the
    // viewport and the filters of the memline, as totals of sections are, whatever the window of histograms
    // PERF: A run is a range of the axis, so its lifespans are the totals of the attribute over the range
    allocationBirthEpochRows() {
        const line = resolveScopeProfileLine('memline', this.context) as ProfileMemline | null;
        const epochs = line?.allocationBirthEpochs ?? null;
        const lifespan = line?.attributes.find(attribute => attribute.name === 'allocationLifespan');
        const breakdown = line?.breakdowns[0];

        if (!line || epochs === null || !lifespan || !breakdown) {
            return [];
        }

        const { cumulative, cumulativeEnd } = breakdown.population;
        const origin = lineExtent(line).start;
        const position = (event: number) => event < cumulative.length
            ? origin + cumulative[event]
            : origin + cumulativeEnd;
        const rows: {
            marker: (typeof epochs.dict)[number];
            range: Range;
            value: number;
            lifespans: { entry: unknown; color: string; value: number }[];
        }[] = [];

        for (let i = 0; i < epochs.starts.length; i++) {
            const range = { start: position(epochs.starts[i]), end: position(epochs.ends[i]) };
            const context = { ...this.context, scope: deriveScope(this.context.scope, { line, viewport: range }) };
            const lifespans = binMethods.binLineToAxisLine.call({ ...this, context }, line, lifespan, undefined, 1, 'populationViewport')
                .map(({ entry, color, value }) => ({ entry, color, value }));

            rows.push({
                marker: epochs.dict[epochs.groups[i]],
                range,
                value: lifespans.reduce((sum, lifespan) => sum + lifespan.value, 0),
                lifespans
            });
        }

        return rows;
    },

    // Birth epochs as intervals of the scope line's axis, marks of the collections between them: the range of a run on
    // the memline, or of the events its allocations map to on another line; none when the mapping isn't monotonic. An
    // epoch without allocations, a collection right after another, is a point at the start of the next epoch, or after
    // the last allocation
    allocationBirthEpochIntervals() {
        const scopeLine = resolveScopeProfileLine(null, this.context);
        const line = resolveScopeProfileLine('memline', this.context) as ProfileMemline | null;
        const epochs = line?.allocationBirthEpochs ?? null;
        const axisBreakdown = scopeLine?.breakdowns[0];

        if (!scopeLine || !line || epochs === null || !axisBreakdown) {
            return [];
        }

        const mapping = scopeLine === line
            ? null
            : line.mappings[scopeLine.type] ?? null;

        if (scopeLine !== line && (mapping === null || !mapping.nondecreasing)) {
            return [];
        }

        const { cumulative, cumulativeEnd } = axisBreakdown.population;
        const origin = lineExtent(scopeLine).start;
        const position = (event: number) => event < cumulative.length
            ? origin + cumulative[event]
            : origin + cumulativeEnd;
        // The end of the axis events of allocations up to one, and the first axis event of an allocation; past the last
        // allocation, where its axis events end
        const axisEnd = (allocationEnd: number) => mapping === null
            ? allocationEnd
            : mapping.targets[allocationEnd - 1] + 1;
        const axisStart = (allocation: number) => mapping === null
            ? allocation
            : allocation < mapping.targets.length
                ? mapping.targets[allocation]
                : axisEnd(allocation);
        const intervals: ({ marker: (typeof epochs.dict)[number] } & Range)[] = [];

        for (let i = 0; i < epochs.starts.length; i++) {
            const start = position(axisStart(epochs.starts[i]));
            const end = epochs.ends[i] > epochs.starts[i]
                ? position(axisEnd(epochs.ends[i]))
                : start;

            intervals.push({
                marker: epochs.dict[epochs.groups[i]],
                start,
                end
            });
        }

        return intervals;
    },

    // Totals of an allocation attribute in the viewport populations of the scope line and the memline, as a single
    // bin over the scope line viewport; unlike bins, they don't depend on the window of histogram data
    viewportAllocationAttribute(name: ProfileLineAttribute['name']) {
        const scopeLine = resolveScopeProfileLine(null, this.context);
        const line = resolveScopeProfileLine('memline', this.context);
        const attribute = line?.attributes.find(attribute => attribute.name === name);

        if (!scopeLine || !line || !attribute) {
            return [];
        }

        const context = {
            ...this.context,
            scope: deriveScope(this.context.scope, { viewport: lineViewport(scopeLine) })
        };

        return binMethods.binLineToAxisLine.call({ ...this, context }, line, attribute, undefined, 1, 'populationViewport');
    },

    // The highest column of a duration over the line viewport, of each track of an allocation attribute and of their
    // total: histograms of any window of the viewport scale to them, so panning never changes a scale and columns of
    // another merge level get maximums of their own. A track read for a bound (the share of the shared scale its own
    // scale shows below) may give a column at or above it. Null when allocations have no positions on the scope axis
    allocationAttributeColumnMax(name: ProfileLineAttribute['name']): AttributeColumnMax | null {
        const scopeLine = resolveScopeProfileLine(null, this.context);
        const line = resolveScopeProfileLine('memline', this.context);
        const attribute = line?.attributes.find(attribute => attribute.name === name);

        if (!scopeLine || !line || !attribute) {
            return null;
        }

        const scopeBreakdown = resolveScopeProfileLineBreakdown(null, null, this.context);
        const columnMaxima = getLineColumnMaxima(
            line,
            lineBreakdown(line, scopeBreakdown).populationViewport,
            scopeLine,
            lineBreakdown(scopeLine, scopeBreakdown).populationViewport
        );

        if (columnMaxima === null) {
            return null;
        }

        const total = (duration: number, columnStart: number) => columnMaxima.total(duration, columnStart);
        const tracks = attributeTracks(columnMaxima, attribute);

        // The attribute is computed with others once a histogram is rendered with its scales, before any of them is
        // drawn: attributes of all shown sections are taken in one walk, of collapsed ones not at all. Rows taking
        // their track are shown, so a walk of a level takes all rows shown
        return {
            get total() {
                columnMaxima.register(attribute);
                return total;
            },
            track(index: number) {
                columnMaxima.show(attribute, index);
                return tracks[index];
            }
        };
    },

    // The highest column of a shown row's track (by its dictionary index) of the column maxima of an attribute
    columnMaxTrack(columnMax: AttributeColumnMax | null, index: number) {
        return columnMax?.track(index) ?? null;
    }
};
