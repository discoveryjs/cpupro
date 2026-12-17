const { AncestorSubsetCallTree } = require('../prepare/computations/call-tree.js');
const { AncestorSubsetTreeMetrics } = require('../prepare/computations/metrics.js');
const { sessionExpandState } = require('./common.js');
const { heapSnapshotAllocatedExpand } = require('./default-page/heap-snapshot.js');

// Call sites leading to the location: its ancestors in the tree of locations, merged by location
const ancestorsTree = {
    view: 'tree',
    className: 'call-tree',
    expanded: 3,
    data: `
        #.ancestorTree
            .select('nodes', @)
            .[totalValue]
            .sort(totalValue desc)
    `,
    children: `
        #.ancestorTree
            .select('children', node.nodeIndex)
            .[totalValue]
            .sort(totalValue desc, selfValue desc, node.value.callFrame.name ascN)
    `,
    item: {
        view: 'context',
        content: [
            'call-frame-badge:node.value.callFrame',
            {
                view: 'link',
                data: 'node.value | { href: marker("call-frame-position").href, text: locationLoc() }',
                when: 'node.value.id != +#.id',
                whenData: 'text'
            },
            'total-value'
        ]
    }
};

const pageContent = [
    {
        view: 'page-header',
        prelude: [
            'badge{ className: "type-badge", text: "Location" }',
            'badge{ className: "category-badge", text: callFrame.category.name, href: callFrame.category.marker().href, color: callFrame.category.name.color() }',
            'package-badge:callFrame',
            'badge{ text: callFrame.module | packageRelPath or path or "module", href: callFrame.module.marker().href }'
        ],
        content: [
            'call-frame-badge:callFrame',
            'h1:callFrame.name + locationLoc()'
        ]
    },

    {
        view: 'subject-with-nested-timeline',
        data: '{ subject: @, tree: #.scope.breakdown.locations.all.nodes }'
    },

    {
        view: 'update-on-line-metrics-changes',
        metrics: '=#.scope.breakdown.locations.filtered.dict',
        content: `page-indicator-metrics:#.scope.breakdown.locations | {
            full: all.dict.entries[=>entry = @],
            filtered: filtered.dict.entries[=>entry = @]
        }`
    },

    {
        view: 'expand',
        className: 'trigger-outside script-source',
        ...sessionExpandState('location-source', true),
        header: 'text:"Source"',
        content: 'location-source'
    },

    {
        view: 'expand',
        when: '#.scope.line | lineAttribute("allocationType") and lineAttribute("allocationLifespan")',
        className: 'trigger-outside',
        ...sessionExpandState('location-allocations-matrix', false),
        header: 'text:"Allocation types"',
        content: {
            view: 'update-on-line-metrics-changes',
            data: '{ location: @, matrix: #.scope.breakdown | locations.all.nodes.allocationsMatrix(population, @) }',
            metrics: '=#.scope.breakdown.locations.filtered.dict',
            content: {
                view: 'allocation-samples-matrix',
                data: `
                    $filtered: #.scope.breakdown | locations.filtered.nodes.allocationsMatrix(
                        populationFiltered,
                        @.location
                    );

                    matrix.($type; $filtered[=>type = $type] or { $type })
                `
            }
        }
    },

    {
        view: 'expand',
        ...sessionExpandState('location-ancestors', true),
        className: 'trigger-outside',
        header: 'text:"Ancestor call sites"',
        content: {
            view: 'update-on-line-metrics-changes',
            metrics: '=#.scope.breakdown.locations.filtered.dict',
            debounce: 50,
            content: {
                view: 'context',
                context(data, context) {
                    context.ancestorTree.recompute();

                    return context;
                },
                content: ancestorsTree
            }
        }
    },

    heapSnapshotAllocatedExpand('location')
];

discovery.page.define('location', {
    view: 'switch',
    data: '#.scope.breakdown.locations.all.dict.dictionary[=>id = +#.id]',
    content: [
        { when: 'no $', content: {
            view: 'alert-warning',
            content: 'md:"No location with id \\"{{#.id}}\\" is found in the breakdown\\n\\n[Back to index page](#)"'
        } },
        { content: {
            view: 'context',
            context(data, context) {
                const treeMetrics = context.scope.breakdown.locations.filtered.nodes;

                return {
                    ...context,
                    ancestorTree: new AncestorSubsetTreeMetrics(
                        new AncestorSubsetCallTree(treeMetrics.tree, data),
                        treeMetrics
                    )
                };
            },
            content: pageContent
        } }
    ]
});
