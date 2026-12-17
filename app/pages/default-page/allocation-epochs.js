import { resolveScopeProfileLine } from '../../jora/profile.js';
import { sessionExpandState } from '../common.js';
import { withScopeValue, scopeValueContent } from './scope-values.js';

// The collection an epoch's allocations were born after
const epochLabel = 'marker | type = 0 ? "start" : (type = 1 ? "minor" : "major") + " #" + epoch';

// Epochs and their allocations by lifespan, an epoch selecting its range
const epochsTable = scopeValueContent('birthEpochRows', {
    view: 'table',
    className: 'allocation-epochs-table',
    data: '#.birthEpochRows.value',
    limit: 50,
    cols: [
        {
            header: 'Born after',
            content: 'text:' + epochLabel
        },
        {
            header: 'Allocated',
            align: 'right',
            sorting: 'value desc',
            content: 'text-with-unit{ value: value.bytes(), unit: true }'
        },
        {
            header: 'By lifespan',
            content: {
                view: 'inline-list',
                className: 'labeled-value-group',
                data: '$total: value; lifespans.[value].({ ..., total: $total })',
                itemConfig: {
                    view: 'labeled-value',
                    color: '=color',
                    text: '=entry',
                    value: 'text:100 * value / total | `${toFixed(2)}%`'
                }
            }
        },
        {
            header: '',
            sorting: false,
            content: {
                view: 'button',
                text: 'Select',
                onClick(el, row, context) {
                    const line = resolveScopeProfileLine('memline', context);

                    line.range.selection.setRange(row.range.start, row.range.end);
                }
            }
        }
    ]
});

// Allocations by the collection they were born after: a birth epoch is a range of the memline, so selecting an epoch
// is a range selection of the memline, which the pages follow
export const allocationEpochs = withScopeValue('birthEpochRows', `=[
    #.scope.breakdown.populationViewport,
    ...#.scope.profile.memline.breakdowns.populationViewport
].[$]`, 'allocationBirthEpochRows()', {
    view: 'expand',
    when: '#.scope.profile.memline.allocationBirthEpochs',
    ...sessionExpandState('default-allocation-epochs', false),
    header: [
        {
            view: 'block',
            className: 'expand-label',
            content: 'text:"Allocation epochs"'
        }
    ],
    content: epochsTable
});
