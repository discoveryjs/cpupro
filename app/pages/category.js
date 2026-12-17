import { callFramesCol, sessionExpandState, valueCols } from './common.js';
import { heapSnapshotAllocatedExpand, heapSnapshotHoldersExpand } from './default-page/heap-snapshot.js';

const pageContent = [
    {
        view: 'page-header',
        prelude: [
            'badge{ className: "type-badge", text: "Category" }'
        ],
        content: 'h1:name'
    },

    {
        view: 'subject-with-nested-timeline',
        data: '{ subject: @, tree: #.scope.breakdown.categories.all.nodes }'
    },

    {
        view: 'update-on-line-metrics-changes',
        metrics: '=#.scope.breakdown.categories.filtered.dict',
        content: `page-indicator-metrics:#.scope.breakdown.categories | {
            full: all.dict.getEntry(@),
            filtered: filtered.dict.getEntry(@)
        }`
    },

    {
        view: 'expand',
        ...sessionExpandState('category-nested-time-distribution', false),
        className: 'trigger-outside',
        header: [
            'text:`${"nestedValue".metricName()} distribution`',
            { view: 'block', className: 'text-divider' },
            {
                view: 'update-on-line-metrics-changes',
                metrics: '=#.scope.breakdown.categories.filtered.dict',
                content: 'metric:#.scope.breakdown.categories.filtered.dict.getEntry(@).nestedValue'
            }
        ],
        content: `nested-timings-tree:#.scope.breakdown | {
            subject: @,
            tree: categories.tree,
            metrics: callFrames.filtered.dict
        }`
    },

    {
        view: 'context',
        when: 'name in ["script", "chrome-extension"]',
        content: {
            view: 'expand',
            ...sessionExpandState('category-packages', true),
            className: 'trigger-outside',
            header: [
                'text:"Packages "',
                {
                    view: 'update-on-line-metrics-changes',
                    data: '#.scope.breakdown.packages.filtered.dict.entries.[entry.category = @]',
                    metrics: '=#.scope.breakdown.packages.filtered.dict',
                    content: 'sampled-count-total{ count(=> totalValue?), total: size() }'
                }
            ],
            content: {
                view: 'content-filter',
                className: 'table-content-filter',
                data: `
                    #.scope.breakdown | callFrames.filtered.dict.entries
                        .[entry.category = @]
                        .group(=> entry.module)
                        .zip(=> key, modules.filtered.dict.entries, => entry)
                        .({ module: right, callFrames: left.value })
                        .group(=> module.entry.package)
                        .zip(=> key, packages.filtered.dict.entries, => entry)
                        .({ package: right, modules: left.value })
                `,
                content: {
                    view: 'update-on-line-metrics-changes',
                    data: '.[package.entry.name ~= #.filter]',
                    metrics: '=#.scope.breakdown.packages.filtered.dict',
                    content: {
                        view: 'table',
                        data: `.({
                                ...,
                                name: package.entry.name,
                                selfValue: package.selfValue,
                                totalValue: package.totalValue,
                                nestedValue: package.nestedValue
                            })
                            .numericSort(=>-selfValue, =>-totalValue)
                        `,
                        cols: [
                            ...valueCols,
                            {
                                header: 'Package',
                                className: 'subject-name',
                                sorting: 'name asc',
                                content: 'package-badge:package.entry'
                            },
                            {
                                header: 'Modules',
                                className: 'number sampled-numbers',
                                data: 'modules.numericSort(=>-module.selfValue, =>-module.totalValue)',
                                content: 'sampled-count-total{ hideZeroCount: true, count: module.count(=> totalValue?), total: size() }',
                                details: [
                                    {
                                        view: 'table',
                                        className: 'full-width-table',
                                        data: '.({ ..., selfValue: module.selfValue, nestedValue: module.nestedValue, totalValue: module.totalValue })',
                                        cols: [
                                            ...valueCols,
                                            {
                                                header: 'Module',
                                                className: 'subject-name',
                                                sorting: 'module.entry.name ascN',
                                                content: 'module-badge:module.entry'
                                            },
                                            callFramesCol('callFrames.numericSort(=>-selfValue, =>-totalValue)')
                                        ]
                                    }
                                ]
                            },
                            callFramesCol('modules.callFrames.numericSort(=>-selfValue, =>-totalValue)', true)
                        ]
                    }
                }
            }
        }
    },

    {
        view: 'expand',
        ...sessionExpandState('category-modules', true),
        className: 'trigger-outside',
        header: [
            'text:"Modules "',
            {
                view: 'update-on-line-metrics-changes',
                data: '#.scope.breakdown.modules.filtered.dict.entries.[entry.category = @]',
                metrics: '=#.scope.breakdown.modules.filtered.dict',
                content: 'sampled-count-total{ count(=> totalValue?), total: size() }'
            }
        ],
        content: {
            view: 'content-filter',
            className: 'table-content-filter',
            data: `
                #.scope.breakdown | callFrames.filtered.dict.entries
                    .[entry.category = @]
                    .group(=> entry.module)
                    .zip(=> key, modules.filtered.dict.entries, => entry)
                    .({ module: right, name: right.entry.name, callFrames: left.value })
                    .sort(name ascN)
            `,
            content: {
                view: 'update-on-line-metrics-changes',
                data: '.[name ~= #.filter]',
                metrics: '=#.scope.breakdown.modules.filtered.dict',
                content: {
                    view: 'table',
                    data: `
                        .({
                            ...,
                            selfValue: module.selfValue,
                            totalValue: module.totalValue,
                            nestedValue: module.nestedValue
                        })
                        .numericSort(=>-selfValue, =>-totalValue)
                    `,
                    cols: [
                        ...valueCols,
                        {
                            header: 'Module',
                            className: 'subject-name',
                            sorting: 'name ascN',
                            content: 'module-badge:module.entry'
                        },
                        callFramesCol('callFrames.numericSort(=>-selfValue, =>-totalValue)')
                    ]
                }
            }
        }
    },

    {
        view: 'flamechart-expand',
        ...sessionExpandState('category-flame-graphs', true),
        tree: '=#.scope.breakdown.categories.tree',
        value: '='
    },

    heapSnapshotHoldersExpand('category'),
    heapSnapshotAllocatedExpand('category')
];

discovery.page.define('category', {
    view: 'switch',
    data: '#.scope.profile.categories[=>name = #.id]',
    content: [
        { when: 'no $', content: {
            view: 'alert-warning',
            content: 'md:"No category with id \\"{{#.id}}\\" is found\\n\\n[Back to index page](#)"'
        } },
        { content: pageContent }
    ]
});
