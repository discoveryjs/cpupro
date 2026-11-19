import { sessionExpandState, valueCols } from './common.js';
import { heapSnapshotHoldersExpand } from './default-page/heap-snapshot.js';

const pageContent = [
    {
        view: 'page-header',
        prelude: [
            'badge{ className: "type-badge", text: "Module" }',
            'badge{ className: "category-badge", text: category.name, href: category.marker().href, color: category.name.color() }',
            'package-badge'
        ],
        content: 'h1:packageRelPath or name or path'
    },

    {
        view: 'subject-with-nested-timeline',
        data: '{ subject: @, tree: scopeBreakdown().modules.all.nodes }'
    },

    {
        view: 'update-on-line-metrics-changes',
        metrics: '=scopeBreakdown().modules.filtered.dict',
        content: `page-indicator-metrics:scopeBreakdown().modules | {
            full: all.dict.entries[=>entry = @],
            filtered: filtered.dict.entries[=>entry = @]
        }`
    },

    {
        view: 'expand',
        className: 'trigger-outside script-source',
        context: '{ ...#, currentScript: script }',
        ...sessionExpandState('module-source', false),
        header: [
            'text:"Source"',
            { view: 'block', className: 'text-divider' },
            { view: 'switch', content: [
                { when: 'script.hasSource()', content: 'html:`<span style="color: #888">${script.source.size().bytes(true)}</html>`' },
                { content: 'html:`<span style="color: #888">(unavailable)</span>`' }
            ] }
        ],
        content: 'script-source:script'
    },

    {
        view: 'expand',
        ...sessionExpandState('module-nested-time-distribution', false),
        className: 'trigger-outside',
        header: [
            'text:`${"nestedValue".metricName()} distribution`',
            { view: 'block', className: 'text-divider' },
            {
                view: 'update-on-line-metrics-changes',
                metrics: '=scopeBreakdown().modules.filtered.dict',
                content: 'duration:scopeBreakdown().modules.filtered.dict.entries[=>entry=@].nestedValue'
            }
        ],
        content: `nested-timings-tree:scopeBreakdown() | {
            subject: @,
            tree: modules.tree,
            metrics: modules.filtered.dict
        }`
    },

    {
        view: 'expand',
        ...sessionExpandState('module-call-frames', true),
        className: 'trigger-outside',
        header: [
            'text:"Call frames "',
            {
                view: 'update-on-line-metrics-changes',
                data: 'scopeBreakdown().callFrames.filtered.dict.entries.[entry.module = @]',
                metrics: '=scopeBreakdown().callFrames.filtered.dict',
                content: 'sampled-count-total{ count(=> totalValue?), total: size() }'
            }
        ],
        content: {
            view: 'content-filter',
            className: 'table-content-filter',
            data: `
                scopeBreakdown() | callFrames.filtered.dict.entries
                    .[entry.module = @]
                    .zip(=> entry, line.profile.codesByCallFrame, => callFrame)
                    .({
                        $entry: left.entry;

                        ...,
                        $entry,
                        name: $entry.name,
                        moduleName: $entry.module.name,
                        loc: $entry.loc
                    })
            `,
            content: {
                view: 'update-on-line-metrics-changes',
                metrics: '=scopeBreakdown().callFrames.filtered.dict',
                content: {
                    view: 'table',
                    data: `
                        .[name ~= #.filter]
                        .({
                            ...,
                            selfValue: left.selfValue,
                            nestedValue: left.nestedValue,
                            totalValue: left.totalValue
                        })
                        .sort(selfValue desc, totalValue desc, loc ascN)
                    `,
                    cols: [
                        ...valueCols,
                        {
                            header: '',
                            colWhen: '$[=>right]',
                            sorting: 'right.hotness | $ = "hot" ? 3 : $ = "warm" ? 2 : $ = "cold" ? 1 : 0 desc',
                            data: 'right',
                            contentWhen: 'hotness = "hot" or hotness = "warm"',
                            content: 'code-hotness-icon:topTier'
                        },
                        { header: 'Kind',
                            content: 'call-frame-kind-badge:left.entry.kind'
                        },
                        { header: 'Call frame',
                            className: 'subject-name',
                            sorting: 'name ascN',
                            content: {
                                view: 'badge',
                                data: 'entry.marker() | { text: title, href, match: #.filter }',
                                content: 'text-match'
                            }
                        },
                        { header: 'Loc',
                            sorting: 'loc ascN',
                            data: 'entry',
                            content: ['module-badge', 'call-frame-loc-badge']
                        }
                    ]
                }
            }
        }
    },

    {
        view: 'flamechart-expand',
        ...sessionExpandState('module-flame-graphs', true),
        tree: '=scopeBreakdown().modules.tree',
        value: '='
    },

    heapSnapshotHoldersExpand('module')
];

discovery.page.define('module', {
    view: 'switch',
    context: '{ ...#, scopeProfile: #.primaryProfile }',
    data: '#.scopeProfile.modules[=>id = +#.id]',
    content: [
        { when: 'no $', content: {
            view: 'alert-warning',
            content: 'md:"No module with id \\"{{#.id}}\\" is found\\n\\n[Back to index page](#)"'
        } },
        { content: pageContent }
    ]
});
