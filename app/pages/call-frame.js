const { SubsetCallTree, AncestorSubsetCallTree } = require('../prepare/computations/call-tree.js');
const { SubsetTreeMetrics, AncestorSubsetTreeMetrics } = require('../prepare/computations/metrics.js');
const { sessionExpandState } = require('./common.js');
const { heapSnapshotHoldersExpand } = require('./default-page/heap-snapshot.js');
const { resolveScopeProfileLine, resolveScopeProfileLineBreakdown } = require('../jora/profile.js');

const descendantTree = {
    view: 'block',
    content: [
        'h5:"Nested call sites"',
        {
            view: 'tree',
            className: 'call-tree',
            context: `{ ...#, consolidatedValueTree: #.consolidateCallFrames
                ? #.subsetTreeValues
                : #.scopeTreeMetrics
            }`,
            data: `
                #.consolidatedValueTree
                    .select('nodes', @, not #.consolidateCallFrames)
                    .[totalValue]
                    .sort(totalValue desc, selfValue desc)
            `,
            children: `
                #.consolidatedValueTree
                    .select('children', node.nodeIndex)
                    .[totalValue]
                    .sort(totalValue desc, selfValue desc, node.value.name ascN)
            `,
            item: {
                view: 'context',
                content: [
                    {
                        view: 'switch',
                        content: [
                            { when: 'node.value.id = +#.id', content: {
                                view: 'block',
                                className: 'self',
                                content: 'text:node.value.name'
                            } },
                            { content: [
                                'call-frame-kind-badge:node.value',
                                'auto-link:node.value'
                            ] }
                        ]
                    },
                    // { view: 'text', when: 'node.subtreeSize', data: '` (${node.subtreeSize}) `' },
                    // {
                    //     view: 'block',
                    //     className: 'grouped',
                    //     data: 'grouped.size()',
                    //     whenData: '$ > 1',
                    //     content: 'text:"×" + $'
                    // },
                    {
                        view: 'self-value'
                    },
                    {
                        view: 'nested-value',
                        data: 'nestedValue',
                        whenData: true
                    },
                    // { view: 'total-time', when: 'children', data: 'totalValue' },
                    {
                        view: 'context',
                        when: 'node.value.id != +#.id',
                        content: [
                            'module-badge:node.value',
                            'call-frame-loc-badge:node.value'
                        ]
                    }
                ]
            }
        }
    ]
};

const ancestorsTree = {
    view: 'block',
    content: [
        'h5:"Ancestor call sites"',
        {
            view: 'tree',
            className: 'call-tree',
            expanded: 3,
            context: `{
                $secondaryLine: secondaryLine(#.primaryLineType = "timeline" ? "memline" : "timeline");

                ...#,
                ancestorTree: #.consolidateCallFrames
                    ? #.ancestorSubsetTreeValues
                    : #.scopeTreeMetrics,
                $secondaryLine,
                secondaryTree: #.consolidateCallFrames
                    ? #.secondaryAncestorSubsetTreeValues
                    : #.secondaryTreeMetrics
            }`,
            data: `
                #.ancestorTree
                    .select('nodes', @)
                    .[totalValue]
                    .sort(totalValue desc)
            `,
            children: `
                #.ancestorTree
                    .select(#.consolidateCallFrames ? 'children' : 'parent', node.nodeIndex)
                    .[totalValue]
                    .sort(totalValue desc, selfValue desc, node.value.name ascN)
            `,
            item: {
                view: 'context',
                content: [
                    {
                        view: 'switch',
                        content: [
                            { when: 'node.value.id = +#.id', content: {
                                view: 'block',
                                className: 'self',
                                content: 'text:node.value.name'
                            } },
                            { content: [
                                'call-frame-kind-badge:node.value',
                                'auto-link:node.value'
                            ] }
                        ]
                    },
                    // { view: 'text', when: '#.consolidateCallFrames and node.subtreeSize', data: '` (${node.subtreeSize}) `' },
                    // {
                    //     view: 'block',
                    //     className: 'grouped',
                    //     data: 'grouped.size()',
                    //     whenData: '$ > 1',
                    //     content: 'text:"×" + $'
                    // },
                    {
                        view: 'total-value'
                    },
                    {
                        view: 'total-value',
                        when: '#.secondaryTree',
                        data: '#.secondaryTree.getMetrics(node.nodeIndex)',
                        line: '=#.secondaryLine'
                    },
                    {
                        view: 'context',
                        when: 'node.value.id != +#.id',
                        content: [
                            'module-badge:node.value',
                            'call-frame-loc-badge:node.value'
                        ]
                    }
                ]
            }
        }
    ]
};

const pageContent = [
    {
        view: 'page-header',
        prelude: [
            'call-frame-kind-badge',
            // 'badge{ className: "type-badge", text: "Call frame" }',
            'badge{ className: "category-badge", text: module.category.name, href: module.category.marker().href, color: module.category.name.color() }',
            'package-badge',
            'badge{ text: module | packageRelPath or path or "module", href: module.marker().href }',
            'call-frame-loc-badge'
        ],
        content: [
            {
                view: 'code-hotness-icon',
                data: 'scopeProfile().codesByCallFrame[=> callFrame = @]',
                whenData: 'hotness in ["hot", "warm"]',
                tier: '=topTier'
            },
            { view: 'h1', when: 'not regexp', data: 'name' },
            {
                view: 'source',
                when: 'regexp',
                data: '{ content: regexp | size() <= 256 ?: `${$[:256]}…`, syntax: "regexp", lineNum: false }',
                className: data => data.content.length > 256 ? 'too-long' : ''
            }
        ]
    },

    {
        view: 'timeline-profiles',
        data: '#.profiles',
        startTime: '=.[not disabled].primaryLine().axisStart.min()',
        endTime: '=.[not disabled].primaryLine().axisEnd.max()',
        whenData: 'size() > 1'
    },

    {
        view: 'subject-with-nested-timeline',
        data: '{ subject: @, tree: scopeBreakdown().callFrames.all.nodes }'
    },

    {
        view: 'update-on-line-metrics-changes',
        metrics: '=scopeBreakdown().callFrames.filtered.dict',
        content: `page-indicator-metrics:{
            full: scopeBreakdown().callFrames.all.dict.entries[=>entry = @],
            filtered: scopeBreakdown().callFrames.filtered.dict.entries[=>entry = @]
        }`
    },

    {
        view: 'expand',
        when: 'primaryLine().type = "timeline"',
        className: 'trigger-outside call-frame-codes',
        data: 'scopeProfile().codesByCallFrame[=> callFrame = @].codes',
        ...sessionExpandState('callframe-codes', true, '$'),
        header: [
            'text:"Codes"',
            { view: 'block', className: 'text-divider' },
            { view: 'switch', content: [
                { when: 'size()', content: 'text:size()' },
                { content: 'html:`<span style="color: #888">(unavailable)</span>`' }
            ] }
        ],
        content: {
            view: 'call-frame-codes-table',
            limit: { start: 5, tolerance: 3, base: false }
        }
    },

    {
        view: 'expand',
        when: 'scopeLine("memline") | lineAttribute("allocationType") and lineAttribute("allocationLifespan")',
        className: 'trigger-outside',
        data: '{ callFrame: @, matrix: scopeBreakdown() | callFrames.all.nodes.allocationsMatrix(population, @) }',
        ...sessionExpandState('callframe-allocations-matrix', false, '$'),
        header: 'text:"Allocation types"',
        content: {
            view: 'update-on-line-metrics-changes',
            metrics: '=scopeBreakdown().callFrames.filtered.dict',
            content: {
                view: 'allocation-samples-matrix',
                data: `
                    $filtered: scopeBreakdown() | callFrames.filtered.nodes.allocationsMatrix(
                        populationFiltered,
                        @.callFrame
                    );

                    matrix.($type; $filtered[=>type = $type] or { $type })
                `
            }
        }
    },

    {
        view: 'expand',
        className: 'trigger-outside script-source',
        context: '{ ...#, currentCallFrame: $ }',
        expanded: '=#.currentCallFrame.hasSource() and "getSessionSetting".callAction("cpupro-call-frame-source", true)',
        onToggle: '=#.currentCallFrame.hasSource() ?=> "setSessionSetting".callAction("cpupro-call-frame-source", $)',
        header: [
            'text:"Source"',
            { view: 'block', className: 'text-divider' },
            { view: 'switch', content: [
                { when: 'regexp', content: 'text-with-unit{ value: regexp.size() | bytes(), unit: true }' },
                { when: 'hasSource()', content: 'text-with-unit{ value: end - start | bytes(), unit: true }' },
                { content: 'html:`<span style="color: #888">(unavailable)</span>`' }
            ] }
        ],
        content: 'call-frame-source'
    },

    {
        view: 'expand',
        ...sessionExpandState('callframe-nested-time-distribution', true),
        className: 'trigger-outside',
        header: [
            'text:`${"nestedValue".metricName()} distribution`',
            { view: 'block', className: 'text-divider' },
            {
                view: 'update-on-line-metrics-changes',
                metrics: '=scopeBreakdown().callFrames.filtered.dict',
                content: 'metric:scopeBreakdown().callFrames.filtered.dict.entries[=>entry=@].nestedValue'
            }
        ],
        content: `nested-timings-tree:scopeBreakdown() | {
            subject: @,
            tree: callFrames.tree,
            metrics: callFrames.filtered.dict
        }`
    },

    {
        view: 'context',
        modifiers: [
            // {
            //     view: 'checkbox',
            //     name: 'groupByRef',
            //     checked: true,
            //     content: 'text:"Group call sites"'
            // }
        ],
        content: {
            view: 'expand',
            ...sessionExpandState('callframe-call-trees', true),
            className: 'trigger-outside',
            header: 'text:"Call trees"',
            content: {
                view: 'context',
                modifiers: [
                    {
                        view: 'checkbox',
                        name: 'consolidateCallFrames',
                        checked: true,
                        content: 'text:"Consolidate call frames"'
                    }
                ],
                content: {
                    view: 'update-on-line-metrics-changes',
                    metrics: '=scopeBreakdown().callFrames.filtered.dict',
                    debounce: 50,
                    content: {
                        view: 'hstack',
                        className: 'trees',
                        context(data, context) {
                            if (context.consolidateCallFrames) {
                                context.subsetTreeValues.recompute();
                                context.ancestorSubsetTreeValues.recompute();
                                context.secondaryAncestorSubsetTreeValues?.recompute();
                            }

                            return context;
                        },
                        content: [
                            descendantTree,
                            ancestorsTree
                        ]
                    }
                }
            }
        }
    },

    {
        view: 'flamechart-expand',
        ...sessionExpandState('callframe-flame-graphs', true),
        tree: '=scopeBreakdown().callFrames.tree',
        subsetTreeValues: '=#.subsetTreeValues'
    },

    heapSnapshotHoldersExpand('callFrame')
];

discovery.page.define('call-frame', {
    view: 'switch',
    context: '{ ...#, scopeProfile: #.primaryProfile, scopeLine: #.scopeProfile.primaryLine() }',
    data: 'scopeBreakdown().callFrames.all.dict.dictionary[=>id = +#.id]',
    content: [
        { when: 'no $', content: {
            view: 'alert-warning',
            content: 'md:"No call frame with id \\"{{#.id}}\\" is found\\n\\n[Back to index page](#)"'
        } },
        { content: {
            view: 'context',
            context: (data, context) => {
                const scopeBreakdown = resolveScopeProfileLineBreakdown(null, null, context);
                const scopeLine = resolveScopeProfileLine(null, context);
                const scopeProfile = scopeLine.profile;
                const populationFiltered = scopeBreakdown.populationFiltered;
                const scopeTreeMetrics = scopeBreakdown.callFrames.filtered.nodes;
                const findRelatedTree = line => line.breakdowns.find(tree =>
                    tree.callFrames.tree === scopeTreeMetrics.tree
                );
                const secondaryLine = scopeProfile.lines.find(
                    line => (
                        line !== scopeLine &&
                        findRelatedTree(line)
                    )
                ) ?? null;
                const secondaryTreeMetrics = secondaryLine
                    ? findRelatedTree(secondaryLine).callFrames.filtered.nodes
                    : null;

                const ancestorTree = new AncestorSubsetCallTree(scopeTreeMetrics.tree, data);

                return {
                    ...context,
                    scopeTreeMetrics,
                    secondaryTreeMetrics,
                    subsetTreeValues: new SubsetTreeMetrics(
                        new SubsetCallTree(scopeTreeMetrics.tree, data),
                        populationFiltered,
                        scopeTreeMetrics
                    ),
                    ancestorSubsetTreeValues: new AncestorSubsetTreeMetrics(
                        ancestorTree,
                        scopeTreeMetrics
                    ),
                    secondaryTree: secondaryTreeMetrics,
                    secondaryAncestorSubsetTreeValues: secondaryTreeMetrics
                        ? new AncestorSubsetTreeMetrics(
                            ancestorTree,
                            secondaryTreeMetrics
                        )
                        : null
                };
            },
            content: pageContent
        } }
    ]
});
