import { scriptColumns, scriptSummaries } from './scripts-common.js';
import { sessionExpandState, valueCols } from './common.js';
import { heapSnapshotAllocatedExpand, heapSnapshotHoldersExpand } from './default-page/heap-snapshot.js';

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
        data: '{ subject: @, tree: #.scope.breakdown.modules.all.nodes }'
    },

    {
        view: 'update-on-line-metrics-changes',
        metrics: '=#.scope.breakdown.modules.filtered.dict',
        content: `page-indicator-metrics:#.scope.breakdown.modules | {
            full: all.dict.getEntry(@),
            filtered: filtered.dict.getEntry(@)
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
        when: 'script',
        className: 'trigger-outside',
        // The entry of the script in its thread holds its compilation; an original of a source map has none
        data: '$script: script; #.scope.profile.thread.scripts[=> script = $script] or { $script, compilation: null }',
        ...sessionExpandState('module-script', false),
        header: [
            'text:"Script"',
            { view: 'block', className: 'text-divider' },
            'text:script.url or "(anonymous script)"'
        ],
        // The script is parsed for its functions when the section is expanded, as on the scripts page
        content: {
            view: 'context',
            data: '[$].parseScriptSources()',
            content: {
                view: 'table',
                data: scriptSummaries,
                cols: scriptColumns
            }
        }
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
                metrics: '=#.scope.breakdown.modules.filtered.dict',
                content: 'duration:#.scope.breakdown.modules.filtered.dict.getEntry(@).nestedValue'
            }
        ],
        content: `nested-timings-tree:#.scope.breakdown | {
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
                data: '#.scope.breakdown.callFrames.filtered.dict.entries.[entry.module = @]',
                metrics: '=#.scope.breakdown.callFrames.filtered.dict',
                content: 'sampled-count-total{ count(=> totalValue?), total: size() }'
            }
        ],
        content: {
            view: 'content-filter',
            className: 'table-content-filter',
            data: `
                #.scope.breakdown | callFrames.filtered.dict.entries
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
                metrics: '=#.scope.breakdown.callFrames.filtered.dict',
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
        tree: '=#.scope.breakdown.modules.tree',
        value: '='
    },

    heapSnapshotHoldersExpand('module'),
    heapSnapshotAllocatedExpand('module')
];

discovery.page.define('module', {
    view: 'switch',
    data: '#.scope.profile.modules[=>id = +#.id]',
    content: [
        { when: 'no $', content: {
            view: 'alert-warning',
            content: 'md:"No module with id \\"{{#.id}}\\" is found\\n\\n[Back to index page](#)"'
        } },
        { content: pageContent }
    ]
});
