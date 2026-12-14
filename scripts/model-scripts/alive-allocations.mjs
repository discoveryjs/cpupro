const functionTable = {
    view: 'table',
    cols: [
        { header: 'Self bytes', content: 'text:selfBytes' },
        { header: 'Total bytes', content: 'text:totalBytes' },
        { header: 'Function', content: 'text:name' },
        { header: 'Script', content: 'text:url' },
        { header: 'Start', content: 'text:start' }
    ]
};

const functionRows = `
    callFrames.filtered.dict.entries
        .[totalValue]
        .sort(selfValue desc, totalValue desc)
        .({
            name: entry.name,
            url: entry.script.url or "",
            start: entry.start,
            selfBytes: selfValue,
            totalBytes: totalValue
        })
`;

export default async function aliveAllocations(model, { options }) {
    if (!options.thread) {
        throw new Error('Specify --option thread=<name|tid>');
    }

    const tid = Number(options.thread);
    const profiles = model.data.profiles.filter(profile =>
        profile.thread.name === options.thread || profile.thread.tid === tid
    );

    if (profiles.length !== 1) {
        throw new Error(`Thread ${options.thread} matched ${profiles.length} profiles; select one profile by thread ID`);
    }

    const profile = profiles[0];
    const line = profile.memline;

    if (!line) {
        throw new Error(`Thread ${options.thread} has no allocation population`);
    }

    const attributes = model.query(`{
        type: lineAttribute("allocationType"),
        space: lineAttribute("allocationSpace"),
        lifespan: lineAttribute("allocationLifespan"),
        stage: lineAttribute("allocationCompilationStage")
    }`, line, model.getContext());

    if (!attributes.lifespan || !attributes.type || !attributes.space) {
        throw new Error('Allocation lifespan, type and space attributes are required');
    }

    if (!attributes.stage?.dict.includes('none')) {
        throw new Error('Recorded compilation stages are required to exclude covered allocations');
    }

    const limit = options.limit === undefined ? 50 : Number(options.limit);

    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error('The function table limit must be a positive integer');
    }

    // Scopes of the locations of the whole line, apart from the ranges and filters the line shares with views
    const alivePatch = {
        line,
        breakdown: 'location',
        filters: { allocationLifespan: ['alive'] }
    };
    const scopes = model.query(`{
        alive: scope($),
        outside: scope({ ...$, filters: { ...filters, allocationCompilationStage: ["none"] } })
    }`, alivePatch, model.getContext());
    const breakdown = scopes.alive.breakdown;

    if (!breakdown?.callFrames) {
        throw new Error('The locations breakdown is unavailable');
    }

    const aliveReport = await model.queryChain(() => ({ attributes, breakdown })).query(`{
        types: attributes.type.attributeSampleTotals(breakdown.populationFiltered).sort(size desc),
        spaces: attributes.space.attributeSampleTotals(breakdown.populationFiltered).sort(size desc),
        functions: breakdown.(${functionRows})
    }`).render([
        { view: 'h2', content: 'text:"Alive allocations by type"' },
        { view: 'table', data: 'types.[count]', limit: false, cols: [
            { header: 'Type', content: 'text:entry' },
            { header: 'Count', content: 'text:count' },
            { header: 'Bytes', content: 'text:size' }
        ] },
        { view: 'h2', content: 'text:"Alive allocations by space"' },
        { view: 'table', data: 'spaces.[count]', limit: false, cols: [
            { header: 'Space', content: 'text:entry.name' },
            { header: 'Count', content: 'text:count' },
            { header: 'Bytes', content: 'text:size' }
        ] },
        { view: 'h2', content: `text:"Alive allocations by function (locations, top ${limit} by self bytes)"` },
        { ...functionTable, data: 'functions', limit },
        { view: 'text', data: 'types | `Alive total: ${sum(=>count)} allocations, ${sum(=>size)} bytes`' }
    ]);

    const outsideReport = await model.queryChain(() => ({ attributes, breakdown: scopes.outside.breakdown })).query(`{
        types: attributes.type.attributeSampleTotals(breakdown.populationFiltered),
        functions: breakdown.(${functionRows})
    }`).render([
        { view: 'h2', content: `text:"Alive allocations by function outside compilation events (top ${limit} by self bytes)"` },
        { ...functionTable, data: 'functions', limit },
        { view: 'text', data: 'types | `Outside compilation total: ${sum(=>count)} allocations, ${sum(=>size)} bytes`' }
    ]);

    const { thread } = profile;

    return `# ${thread.name} (pid=${thread.pid}, tid=${thread.tid})\n\n${aliveReport.text}\n\n${outsideReport.text}`;
}
