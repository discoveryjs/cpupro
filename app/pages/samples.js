discovery.page.define('samples', {
    view: 'context',
    context: '{ ...#, scope({ viewport: #.scope.line.lineExtent() }) }',
    data: `{
        $line: #.scope.line;
        $totalValue: $line.axisTotal;
        $binCount: 500;
        $sampleBins: $binCount.countSamples();
        $sampleDiscreteBins: $binCount.countSamplesDiscrete();
        $xbins: $binCount.sampleXBins();

        $line,
        $totalValue,
        $binCount,
        $sampleBins,
        $sampleDiscreteBins,
        sampleBinsMax: [$sampleBins.max(), $sampleDiscreteBins.max()].max(),
        sampleXBins: $xbins.bins,
        sampleXBinsMax: $xbins.max
    }`,
    modifiers: [
    ],
    content: [
        {
            view: 'block',
            content: [
                'text:"Samples: " + #.scope.breakdown.population.samples.size()',
                'text:" / Bins: " + binCount',
                'text:" / Bin size: " + (totalValue / binCount).toFixed(1)',
                'text:" / Expected samples per bin: " + (#.scope.breakdown.population.samples.size() / binCount).toFixed(1)',
                'text:" / Actual samples per bin: " + (sampleDiscreteBins | { min(), max() } | `${min} ... ${max}`)',
                'struct:#.scope.breakdown.population.values'
            ]
        },
        {
            view: 'block',
            content: [
                'text:"Sampling interval: " + #.scope.line.sourceInfo.samplesInterval',
                'html:"<br>"'
                // 'text:"Estimated sampling interval: " + #.scope.line.timeDeltas.estimateSamplingInterval().toFixed(0)'
            ]
        },
        {
            view: 'block',
            className: 'timeline',
            content: [
                {
                    view: 'line-ruler',
                    labels: 'top',
                    range: '=#.scope.viewport',
                    segments: '=binCount',
                    rangeManager: '=line.range.selection',
                    details: [
                        // 'text:"Continues: " + sampleBins[#.segmentStart:#.segmentEnd + 1].sum()',
                        // 'html:"<br>"',
                        'text:"Discrete: " + sampleDiscreteBins[#.segmentStart:#.segmentEnd + 1].sum()'
                    ]
                },
                // {
                //     view: 'block',
                //     content: [
                //         'text:"Continues"'
                //     ]
                // },
                // {
                //     view: 'bins-histogram',
                //     bins: '=sampleBins',
                //     max: '=sampleBinsMax',
                //     // binsMax: true,
                //     color: '="#bfbf3ba0"',
                //     height: 75
                // },
                {
                    view: 'block',
                    content: [
                        'text:"Discrete"'
                    ]
                },
                {
                    view: 'bins-histogram',
                    bins: '=sampleDiscreteBins',
                    max: '=sampleBinsMax',
                    // binsMax: true,
                    color: '="#81ad52a0"',
                    height: 75
                }
            ]
        },
        {
            view: 'block',
            className: 'timeline',
            content: [
                {
                    view: 'line-ruler',
                    labels: 'top',
                    range: '=sampleXBinsMax',
                    segments: '=binCount',
                    details: [
                        {
                            view: 'switch',
                            data: '',
                            content: [
                                { when: '#.timeStart != #.timeEnd - 1', content: 'text:`Range: ${#.timeStart}..${#.timeEnd - 1}`' },
                                { content: 'text:`Value: ${#.timeStart}`' }
                            ]
                        },
                        'html:"<br>"',
                        'text:`Samples: ${sampleXBins[#.segmentStart:#.segmentEnd + 1].sum()}`'
                    ]
                },
                {
                    view: 'bins-histogram',
                    bins: '=sampleXBins',
                    color: '="#8db2f8a0"',
                    height: 160
                }
            ]
        }
    ]
});
