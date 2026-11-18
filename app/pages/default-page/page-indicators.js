// input: #.scope.profile
const viewportNote = '\\n\\nIn the viewport, for the samples accepted by the filters.';

export const pageIndicators = {
    view: 'page-indicators',
    content: [
        {
            className: '=`runtime ${runtime.code}`',
            title: 'Runtime',
            hint: markdown(
                '#### Runtime',
                'The runtime is heuristically determined based on modules identified within the profile.'
            ),
            value: '=runtime | code != "unknown" ? name : `Unknown/${engine}`'
        },
        {
            view: 'page-indicator-group',
            content: [
                {
                    title: '="axis".metricName()',
                    hint: markdownMetric('axis', viewportNote),
                    content: viewportValue('=populationViewport.samplesTotal.sum().formatValue()', true)
                },
                {
                    title: 'Samples',
                    hint: markdown(
                        '#### Samples',
                        'The number of samples in the viewport accepted by the filters.',
                        'Each sample represents the CPU\'s state, including the call stack, at a specific time interval, revealing which functions are executing at each point.',
                        'For efficiency, CPUpro merges sequentially identical samples, reducing the workload of processing samples.',
                        '- Captured samples: `{{#.scope.line.sourceInfo.samples}}`',
                        '- Deduplicated samples: `{{#.scope.breakdown.population.samples.size()}}`'
                    ),
                    content: viewportValue('=populationViewport.populationEventCount()')
                },
                {
                    title: 'Sampling interval',
                    hint: markdownMetric('samplingInterval'),
                    value: '=#.scope.line.sourceInfo.samplesInterval',
                    unit: '=#.scope.line.kind = "memory" ? "b" : "μs"'
                }
            ]
        },
        {
            view: 'page-indicator-group',
            content: [
                {
                    title: 'Call tree nodes',
                    hint: 'md:"#### Call tree nodes\\n\\nA **call tree** is a data structure that represents the hierarchy of function calls during the execution of a program. It demostrates the actual sequences of function calls that occurred during the profiling session.\\n\\nThe metric indicates **the size of the tree** (the number of leafs). Typically, the number of distinct functions is less than the call tree\'s size, reflecting multiple calls to the same functions from various parts of the program.\\n\\nCounts the nodes with samples in the viewport accepted by the filters, and their ancestors."',
                    content: viewportValue('=callFrames.dimensionPresence(populationViewport).nodes')
                },
                {
                    title: 'Call frames',
                    hint: 'md:"#### Call frames\\n\\nThe count of unique functions encountered during profiling. This metric helps identify the diversity of function executions regardless of their position in the call stacks.\\n\\nUniqueness is determined by attributes such as `scriptId`, `function name`, `url`, `line number`, and `column number`.\\n\\nCounts the functions of the call tree nodes in the viewport accepted by the filters."',
                    content: viewportValue('=callFrames.dimensionPresence(populationViewport).entries')
                }
            ]
        },
        {
            view: 'page-indicator-group',
            className: 'selected',
            content: {
                view: 'update-on-line-metrics-changes',
                metrics: '=#.scope.line.range',
                content: {
                    view: 'context',
                    when: '#.scope.line.range.ranges != null',
                    content: [
                        {
                            view: 'block',
                            className: 'page-indicator-group-tag'
                        },
                        {
                            view: 'update-on-line-metrics-changes',
                            metrics: '=#.scope.breakdown.populationFiltered',
                            content: {
                                view: 'page-indicator',
                                title: 'Samples',
                                value: '=#.scope.breakdown.populationFiltered.rangeSamples'
                            }
                        },
                        {
                            view: 'page-indicator',
                            title: '="interval".metricName()',
                            value: '=(#.scope.line.range.coverage.sum(=> end - start) or 0).formatValue()',
                            unit: true
                        }
                    ]
                }
            }
        }
    ]
};

function markdown(...lines) {
    return {
        view: 'markdown',
        source: lines.join('\n\n')
    };
}

function markdownMetric(metric, note = '') {
    return {
        view: 'markdown',
        source: '=`#### ${"' + metric + '".metricName()}\\n\\n${"' + metric + '".metricDefinition()}' + note + '`'
    };
}

// A value of the scope breakdown that follows the viewport and filters
function viewportValue(value, unit = false) {
    return {
        view: 'update-on-line-metrics-changes',
        data: '#.scope.breakdown',
        metrics: '=populationViewport',
        debounce: true,
        content: { view: 'text-with-unit', value, unit }
    };
}
