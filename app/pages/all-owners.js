import { allPageHeader, allPageSummary, allPageTable } from './all-page-common.js';
import { valueCols } from './common.js';

discovery.page.define('owners', [
    {
        view: 'context',
        data: '#.scope.breakdown.owners.filtered.dict',
        modifiers: [
            allPageHeader([
                'h1:"All owners"',
                {
                    view: 'input',
                    name: 'filter',
                    type: 'regexp',
                    placeholder: 'Filter'
                }
            ])
        ],
        content: {
            view: 'update-on-line-metrics-changes',
            debounce: true,
            content: {
                view: 'context',
                data: 'entries.[entry.name ~= #.filter]',
                content: [
                    allPageTable({
                        cols: [
                            ...valueCols,
                            { header: 'Owner',
                                data: 'entry',
                                sorting: 'entry.name ascN',
                                content: 'badge{ text: name, href: marker().href }'
                            }
                        ]
                    }),

                    allPageSummary('text:"Owners:"')
                ]
            }
        }
    }
]);
