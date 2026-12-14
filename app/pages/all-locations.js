import { allPageHeader, allPageTable, allPageSummary } from './all-page-common.js';
import { valueCols } from './common.js';

discovery.page.define('locations', [
    {
        view: 'context',
        data: '#.scope.breakdown | locations or callFrames | filtered.dict',
        modifiers: [
            allPageHeader([
                'h1:"All locations"'
            ])
        ],
        content: {
            view: 'update-on-line-metrics-changes',
            debounce: true,
            content: {
                view: 'context',
                data: 'entries',
                content: [
                    allPageTable({
                        limit: 50,
                        cols: [
                            ...valueCols,
                            // Columns of objects have no order of their own: without a sorting of their own, a table
                            // compares all their rows on each render to find one
                            {
                                header: 'Call frame',
                                sorting: 'entry.callFrame.name ascN',
                                content: 'call-frame-badge:entry.callFrame'
                            },
                            {
                                header: '',
                                context: '{ ...#, locationLine: entry.callFrame.script.source[entry.callFrame.start:entry.scriptOffset].split(/\\r\\n?|\\n/).size() }',
                                data: 'entry.callFrame',
                                sorting: false,
                                contentWhen: 'hasSource()',
                                details: {
                                    view: 'call-frame-source',
                                    postRender(el, _, data, context) {
                                        const numEl = el.querySelector(`:scope .view-source__lines span:nth-child(${context.locationLine})`);
                                        if (numEl) {
                                            numEl.classList.add('selected');
                                            numEl.parentNode.nextSibling?.style.setProperty('z-index', '1');
                                        }
                                    }
                                }
                            },
                            {
                                header: 'Location in source',
                                sorting: false,
                                content: 'location-source:entry'
                            },
                            {
                                header: '',
                                sorting: false,
                                content: 'link{ href: entry.marker("call-frame-position").href, text: "location →" }'
                            }
                        ]
                    }),

                    allPageSummary('text:"Locations:"')
                ]
            }
        }
    }
]);
