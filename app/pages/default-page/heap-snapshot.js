import { sessionExpandState } from '../common.js';

// input: a heap snapshot
export const heapObjectLink = {
    view: 'link',
    href: '=id.pageLink("heap-object")',
    text: '=`${name or "(" + type + ")"} @${id}`'
};

// The objects of a class, the first of them in their order
const classObjects = {
    view: 'table',
    data: 'objects[:100].(#.heapSnapshot.objects[$])',
    limit: 25,
    cols: [
        { header: 'Object', content: heapObjectLink },
        { header: 'Self size', align: 'right', content: 'text:selfSize.bytes()' },
        { header: 'Retained size', align: 'right', content: 'text:snapshot.retainedSizes[index].bytes()' }
    ]
};

// The tree of classes under the root by tree metrics (#.classPaths): a node's class, the number of its objects, their
// self sizes and retained sizes, children by retained size
const classPathsTree = expanded => ({
    view: 'tree',
    expanded,
    limitLines: 15,
    data: '#.classPaths.select("children", 0).sort(totalValue desc)',
    children: '#.classPaths.select("children", node.nodeIndex).sort(totalValue desc)',
    item: {
        view: 'block',
        className: 'heap-class-path',
        content: [
            'text:node.value.name',
            'html:" &middot; "',
            'text-numeric:#.classPaths.samplesCount[node.nodeIndex]',
            'text:" objects, "',
            'text:selfValue.bytes()',
            'text:" self, "',
            'text:totalValue.bytes()',
            'text:" retained"'
        ]
    }
});

// The paths of classes to the objects of a class in the dominator tree, up to the root
const classRetainingPaths = {
    view: 'context',
    context: '{ ...#, classPaths: retainingPaths.metrics }',
    content: [
        'md:"Paths of classes from the root to the objects of the class in the dominator tree: a path keeps the objects alone. A chain of objects of one class is one step."',
        classPathsTree(3)
    ]
};

// input: a location of an allocation, or null for an unknown one
export const allocationSiteContent = [
    { view: 'text', when: 'no $', data: '"(unknown)"' },
    { view: 'call-frame-badge', when: '$', data: 'callFrame' },
    { view: 'text', when: '$ and line >= 0', data: '`:${line + 1}:${column + 1}`' },
    { view: 'link', when: '$', href: '=marker("call-frame-position").href', text: 'location →' }
];

// The sites of the allocations of the objects of a class, the objects of no allocation make the rest
const classAllocationSites = {
    view: 'context',
    data: '#.heapSnapshot.heapSnapshotAllocationSites(index)',
    content: [
        'md:"Sites of the allocations a capture paired with the objects of the class. The rest of the objects were allocated before the capture or out of its sight."',
        {
            view: 'table',
            data: 'sites',
            limit: 15,
            cols: [
                { header: 'Allocation site', content: { view: 'context', data: 'location', content: allocationSiteContent } },
                { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' },
                { header: 'Allocated', align: 'right', sorting: 'size desc', content: 'text:size.bytes()' }
            ]
        },
        'text:`The rest: ${rest.count} objects, ${rest.selfSize.bytes()}`'
    ]
};

// The location of a function in its module, the root or the unknown holder has none
export const heapHolderLocation = [
    { view: 'module-badge', when: 'line >= 0', data: 'module' },
    { view: 'text', when: 'line >= 0', data: '`:${line + 1}:${column + 1}`' }
];

const metricCols = [
    { header: 'Sized objects', align: 'right', sorting: 'samples desc', content: 'text-numeric:samples' },
    { header: 'Self size', align: 'right', sorting: 'selfValue desc', content: 'text:selfValue.bytes()' }
];

// The objects by the modules or packages of their holders, the largest first
// Tables of the objects of the classes the class filter selects follow its changes
const filtered = content => ({
    view: 'update-on-line-metrics-changes',
    metrics: '=breakdown.populationFiltered',
    debounce: true,
    content
});

const dimensionTable = (header, dimension, badge) => filtered({
    view: 'table',
    data: `breakdown.${dimension}.dict.filtered.entries.[samples].numericSort(=>-selfValue)`,
    limit: 15,
    cols: [
        { header, className: 'main', content: `${badge}:entry` },
        ...metricCols
    ]
});

// Holder entries by their functions; a row makes the holder it shows
const holderCols = [
    { header: 'Function', content: 'text:#.heapSnapshot.holders[index].name' },
    { header: 'Location', content: { view: 'context', data: '#.heapSnapshot.holders[index]', content: heapHolderLocation } },
    ...metricCols
];

// The objects by their holders, the largest first
const holdersTable = filtered({
    view: 'table',
    data: 'breakdown.holders.[samples].numericSort(=>-selfValue)',
    limit: 15,
    cols: holderCols
});

// The objects the root holds alone by the functions they are kept via on their shortest paths from the root
const rootViaTable = filtered({
    view: 'table',
    data: 'breakdown.rootVia.[samples].numericSort(=>-selfValue)',
    limit: 15,
    cols: [
        { header: 'Via function', content: 'text:"(root) via " + #.heapSnapshot.holders[index].name' },
        ...holderCols.slice(1)
    ]
});

// A class selects its objects for the holders, alone or with others
const classFilterCol = {
    header: 'Holders',
    content: [
        {
            view: 'checkbox',
            checked: '=#.heapSnapshot.breakdown.classFilter.filterOptionEnabled(index + "")',
            onChange: '=$key: index + ""; => #.heapSnapshot.breakdown.classFilter.setFilterOption($key, $)'
        },
        {
            view: 'button',
            text: 'Only',
            onClick: '=$key: index + ""; => #.heapSnapshot.breakdown.classFilter.setFilterSelection("include", [$key])'
        }
    ]
};

const classFilterSummary = {
    view: 'update-on-line-metrics-changes',
    metrics: '=[breakdown.classFilter, breakdown.groupFilter]',
    content: [
        {
            view: 'block',
            data: 'breakdown.classFilter',
            content: [
                'text:filterActive() ? `Objects of ${options.[#.heapSnapshot.breakdown.classFilter.filterOptionEnabled(key)].size()} of ${options.size()} classes ` : "Objects of all classes "',
                { view: 'button', when: 'filterActive()', text: 'All classes', onClick: '=$filter: $; => $filter.allowAllFilter()' }
            ]
        },
        {
            view: 'block',
            when: 'breakdown.groupFilter.filterActive()',
            data: 'breakdown.groupFilter',
            content: [
                'text:`in ${options.[#.heapSnapshot.breakdown.groupFilter.filterOptionEnabled(key)].label.join(", ")} `',
                { view: 'button', text: 'All objects', onClick: '=$filter: $; => $filter.allowAllFilter()' }
            ]
        }
    ]
};

// The holders of the objects of a group alone
const groupHoldersButton = key => ({
    view: 'button',
    text: 'Show their holders',
    onClick: `=$filter: breakdown.groupFilter; => $filter.setFilterSelection("include", ["${key}"])`
});

// Objects by their links, classes, holders and sizes
const objectsTable = (data, sorting) => ({
    view: 'table',
    data,
    limit: 15,
    cols: [
        { header: 'Object', content: heapObjectLink },
        { header: 'Class', content: 'text:class.name' },
        { header: 'Holder', content: 'text:holder.name' },
        { header: 'Retained size', align: 'right', sorting, content: 'text:snapshot.retainedSizes[index].bytes()' },
        { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' }
    ]
});

const objectGroups = [
    'h2:"Largest objects"',
    'md:"Objects of the largest retained sizes; an object a listed one dominates is in its retained size, so it isn\'t listed."',
    objectsTable('largestObjects.(#.heapSnapshot.objects[$])', 'snapshot.retainedSizes[index] desc'),
    {
        view: 'expand',
        header: 'text:"Duplicate strings"',
        content: [
            'md:duplicateStrings | `${objectCount} string objects of ${strings.size()} contents waste ${wasted.bytes()}, the self sizes of all objects of a content but one. Strings longer than 1024 characters are cut by the snapshot, so strings of their prefix make a group.`',
            groupHoldersButton('duplicate-strings'),
            {
                view: 'table',
                data: 'duplicateStrings.groups',
                limit: 15,
                cols: [
                    { header: 'String', content: 'text:value.size() > 120 ? value[:120] + "…" : value' },
                    { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                    { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' },
                    { header: 'Wasted', align: 'right', sorting: 'wasted desc', content: 'text:wasted.bytes()' }
                ]
            }
        ]
    },
    {
        view: 'expand',
        header: 'text:"Detached DOM nodes"',
        content: [
            'md:`${detached.objectCount} detached nodes, kept by ${detached.roots.size()} of them whose dominators aren\'t detached`',
            groupHoldersButton('detached'),
            objectsTable(
                'detached.roots.(#.heapSnapshot.objects[$]).sort(snapshot.retainedSizes[index] desc)',
                'snapshot.retainedSizes[index] desc'
            )
        ]
    },
    {
        view: 'expand',
        header: 'text:"Shapes"',
        content: [
            'md:"Objects by their shapes (V8\'s hidden classes), the most shared first."',
            {
                view: 'table',
                data: 'shapes.groups',
                limit: 15,
                cols: [
                    { header: 'Shape', content: { view: 'context', data: '#.heapSnapshot.objects[shape]', content: heapObjectLink } },
                    { header: 'Class', content: 'text:#.heapSnapshot.objects[object].class.name' },
                    { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                    { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' }
                ]
            }
        ]
    }
];

// The objects held by the functions of a dictionary entry of a kind (module, package, category, callFrame) in the heap
// snapshots of the scope session
export const heapSnapshotHoldersExpand = kind => ({
    view: 'expand',
    when: '#.scope.session.heapSnapshots',
    className: 'trigger-outside',
    ...sessionExpandState('heap-snapshot-holders', true),
    header: 'text:"Heap snapshot objects held"',
    content: {
        view: 'list',
        data: `
            $subject: $;
            #.scope.session.heapSnapshots.({
                heapSnapshot: $,
                index: #.data.heapSnapshots.indexOf($),
                holders: heapSnapshotHolders("${kind}", $subject)
            })
        `,
        item: {
            view: 'context',
            context: '{ ...#, heapSnapshot }',
            content: [
                {
                    view: 'block',
                    content: [
                        {
                            view: 'text-numeric',
                            data: `
                                holders
                                    ? \`\${holders.sum(=> samples)} sized objects of \${holders.sum(=> selfValue).bytes()} held by \${holders.size()} functions \`
                                    : "No objects held by its functions "
                            `
                        },
                        { view: 'link', href: '=index.pageLink("heap-snapshot")', text: 'heap snapshot →' }
                    ]
                },
                {
                    view: 'table',
                    when: 'holders',
                    data: 'holders',
                    limit: 15,
                    cols: holderCols
                }
            ]
        }
    }
});

// The objects alive in a session's snapshots that an entry of the dictionary allocated, by their holders and classes
export const heapSnapshotAllocatedExpand = kind => ({
    view: 'expand',
    when: '#.scope.session.heapSnapshots.[allocations]',
    className: 'trigger-outside',
    ...sessionExpandState('heap-snapshot-allocated', true),
    header: 'text:"Heap snapshot objects allocated here"',
    content: {
        view: 'list',
        data: `
            $subject: $;
            #.scope.session.heapSnapshots.[allocations].({
                heapSnapshot: $,
                index: #.data.heapSnapshots.indexOf($),
                allocated: heapSnapshotAllocated("${kind}", $subject)
            })
        `,
        item: {
            view: 'context',
            context: '{ ...#, heapSnapshot }',
            content: [
                {
                    view: 'block',
                    content: [
                        {
                            view: 'text-numeric',
                            data: `
                                allocated.count
                                    ? \`\${allocated.count} objects alive of \${allocated.selfSize.bytes()}, retaining \${allocated.retainedSize.bytes()} \`
                                    : "No objects alive allocated here "
                            `
                        },
                        { view: 'link', href: '=index.pageLink("heap-snapshot")', text: 'heap snapshot →' }
                    ]
                },
                {
                    view: 'hstack',
                    when: 'allocated.count',
                    content: [
                        {
                            view: 'table',
                            data: 'allocated.holders',
                            limit: 15,
                            cols: [
                                { header: 'Held by', content: { view: 'context', data: 'holder', content: ['text:name', ...heapHolderLocation] } },
                                { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                                { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' }
                            ]
                        },
                        {
                            view: 'table',
                            data: 'allocated.classes',
                            limit: 15,
                            cols: [
                                { header: 'Class', content: 'text:class.name' },
                                { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                                { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' }
                            ]
                        }
                    ]
                }
            ]
        }
    }
});

export const heapSnapshotSummary = {
    view: 'context',
    context: '{ ...#, heapSnapshot: $ }',
    content: [
        {
            view: 'page-indicators',
            content: [
                {
                    title: 'Objects',
                    hint: 'md:"#### Objects\\n\\nThe number of nodes of the snapshot: objects of the heap and synthetic nodes (roots and their groups)."',
                    value: '=nodes.length'
                },
                {
                    title: 'References',
                    hint: 'md:"#### References\\n\\nThe number of edges of the snapshot: references from an object to another one, by a property, an element, a context variable or an internal field."',
                    value: '=edges.length'
                },
                {
                    title: 'Self size',
                    hint: 'md:"#### Self size\\n\\nThe sum of the self sizes of all objects: the memory each object holds by itself, without the objects it references."',
                    content: 'text:selfSize.bytes()'
                },
                {
                    title: 'Classes',
                    hint: 'md:"#### Classes\\n\\nObjects and natives are classed by their constructor names, other nodes by their types."',
                    value: '=classes.count(=> count > 0)'
                }
            ]
        },
        'h2:"Classes"',
        {
            view: 'update-on-line-metrics-changes',
            metrics: '=breakdown.classFilter',
            content: {
                view: 'table',
                data: 'classes.[count > 0].sort(selfSize desc)',
                limit: 50,
                cols: [
                    { header: 'Class', content: 'text:name', details: classObjects },
                    { header: 'Type', content: 'text:type' },
                    { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                    {
                        header: 'Self size',
                        align: 'right',
                        sorting: 'selfSize desc',
                        content: 'text:selfSize.bytes()',
                        details: classAllocationSites,
                        detailsWhen: '#.heapSnapshot.allocations'
                    },
                    {
                        header: 'Retained size',
                        align: 'right',
                        sorting: '#.heapSnapshot.classTree.classMetrics.totalValues[index] desc',
                        content: 'text:#.heapSnapshot.classTree.classMetrics.totalValues[index].bytes()',
                        details: classRetainingPaths
                    },
                    classFilterCol
                ]
            }
        },
        {
            view: 'expand',
            className: 'trigger-outside',
            header: 'text:"Dominators by class"',
            content: {
                view: 'context',
                context: '{ ...#, classPaths: classTree.metrics }',
                content: [
                    'md:"The dominator tree with objects aggregated by the paths of their classes: an object keeps alone the objects under it. A chain of objects of one class is one step; objects out of reach of strong references aren\'t in the tree."',
                    {
                        view: 'flamechart',
                        tree: '=classTree.tree',
                        timings: '=classTree.metrics',
                        rootContent: ['text:root.name', 'text:" "', 'text:rootValue.bytes()'],
                        tooltipContent: ['text:node.value.name', 'html:"<br>"', 'text:`${totalValue.bytes()} retained, ${selfValue.bytes()} self`'],
                        detailsContent: ['text:(value or node.value).name', 'text:" "', 'text:`${totalValue.bytes()} retained, ${selfValue.bytes()} self`']
                    },
                    classPathsTree(2)
                ]
            }
        },
        'h2:"Holders"',
        'md:"The function an object\'s memory is attributed to: the function of its location (a closure\'s function, the constructor of an object), else the holder of the object that alone keeps it. Memory the roots keep without a located object is held by `(root)`. Holders count objects of a size: V8 gives objects of read-only space no size, they hold no memory."',
        classFilterSummary,
        dimensionTable('Package', 'packages', 'package-badge'),
        dimensionTable('Module', 'modules', 'module-badge'),
        {
            view: 'expand',
            header: 'text:"Functions"',
            content: holdersTable
        },
        {
            view: 'expand',
            header: 'text:"(root) via a shortest path"',
            content: [
                'md:"The objects held by `(root)` by the function they are kept via: the holder of the nearest object held by a function on a shortest path to them from the root. A shortest path keeps an object, but not alone: no function holds it alone, as several paths from the roots reach it."',
                rootViaTable
            ]
        },
        ...objectGroups,
        'h2:"Types"',
        {
            view: 'table',
            data: 'nodeTypes.[count > 0].sort(selfSize desc)',
            cols: [
                { header: 'Type', content: 'text:name' },
                { header: 'Objects', align: 'right', sorting: 'count desc', content: 'text-numeric:count' },
                { header: 'Self size', align: 'right', sorting: 'selfSize desc', content: 'text:selfSize.bytes()' }
            ]
        }
    ]
};
