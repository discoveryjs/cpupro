import { callFramesCol, sessionExpandState, valueCols } from './common.js';
import { heapSnapshotAllocatedExpand, heapSnapshotHoldersExpand } from './default-page/heap-snapshot.js';

const pageContent = [
    {
        view: 'page-header',
        prelude: [
            'badge{ className: "type-badge", text: "Package" }',
            'badge{ className: "category-badge", text: category.name, href: category.marker().href, color: category.name.color() }'
        ],
        content: 'h1:name'
    },

    {
        view: 'subject-with-nested-timeline',
        data: '{ subject: @, tree: #.scope.breakdown.packages.all.nodes }'
    },

    {
        view: 'update-on-line-metrics-changes',
        metrics: '=#.scope.breakdown.packages.filtered.dict',
        content: `page-indicator-metrics:#.scope.breakdown.packages | {
            full: all.dict.getEntry(@),
            filtered: filtered.dict.getEntry(@)
        }`
    },

    {
        view: 'expand',
        ...sessionExpandState('package-nested-time-distribution', true),
        className: 'trigger-outside',
        header: [
            'text:`${"nestedValue".metricName()} distribution`',
            { view: 'block', className: 'text-divider' },
            {
                view: 'update-on-line-metrics-changes',
                metrics: '=#.scope.breakdown.packages.filtered.dict',
                content: 'metric:#.scope.breakdown.packages.filtered.dict.getEntry(@).nestedValue'
            }
        ],
        content: `nested-timings-tree:#.scope.breakdown | {
            subject: @,
            tree: packages.tree,
            metrics: packages.filtered.dict
        }`
    },

    {
        view: 'expand',
        ...sessionExpandState('package-modules', true),
        className: 'trigger-outside',
        header: [
            'text:"Modules "',
            {
                view: 'update-on-line-metrics-changes',
                data: '#.scope.breakdown.modules.filtered.dict.entries.[entry.package = @]',
                metrics: '=#.scope.breakdown.modules.filtered.dict',
                content: 'sampled-count-total{ count(=> totalValue?), total: size() }'
            }
        ],
        content: {
            view: 'content-filter',
            data: `
                #.scope.breakdown | callFrames.filtered.dict.entries
                    .[entry.package = @]
                    .group(=> entry.module)
                    .zip(=> key, modules.all.dict.entries, => entry)
                    .({ module: right, name: right.entry | packageRelPath or name, callFrames: left.value })
            `,
            className: 'table-content-filter',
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
                            nestedValue: module.nestedValue,
                            totalValue: module.totalValue
                        })
                        .sort(selfValue desc, totalValue desc)
                    `,
                    cols: [
                        ...valueCols,
                        {
                            header: 'Module',
                            className: 'subject-name',
                            sorting: 'name ascN',
                            content: 'module-badge:module.entry'
                        },
                        callFramesCol('callFrames.sort(selfValue desc, totalValue desc, entry.name ascN)')
                        // { header: 'Histogram', content: {
                        //     view: 'bins-histogram',
                        //     bins: '=#.data.modulesTree.binCalls(entry, 100)',
                        //     max: '=#.data.totalValue / 100',
                        //     binsMax: true,
                        //     color: '=entry.category.name.color()',
                        //     height: 22
                        // } }
                    ]
                }
            }
        }
    },

    {
        view: 'flamechart-expand',
        ...sessionExpandState('package-flame-graphs', true),
        tree: '=#.scope.breakdown.packages.tree',
        value: '='
    },

    heapSnapshotHoldersExpand('package'),
    heapSnapshotAllocatedExpand('package')
];

discovery.page.define('package', {
    view: 'switch',
    data: '#.scope.profile.packages[=>id = +#.id]',
    content: [
        { when: 'no $', content: {
            view: 'alert-warning',
            content: 'md:"No package with id \\"{{#.id}}\\" is found\\n\\n[Back to index page](#)"'
        } },
        { content: pageContent }
    ]
});
