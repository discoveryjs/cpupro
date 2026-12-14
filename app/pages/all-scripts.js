import { allPageHeader, allPageTable } from './all-page-common.js';
import { scriptColumns, scriptSummaries } from './scripts-common.js';

discovery.page.define('scripts', {
    view: 'context',
    modifiers: [
        allPageHeader([
            'h1:"All scripts"',
            { view: 'input', name: 'filter', type: 'regexp', placeholder: 'Filter scripts' },
            { view: 'checkbox', name: 'originals', content: 'text:"Include source-map originals"' },
            { view: 'checkbox', name: 'utfOnly', content: 'text:"Include UTF-16 only scripts"' }
        ])
    ],
    content: {
        view: 'context',
        // scripts of the thread, with the original scripts of their source maps when included; scripts are parsed
        // on demand, only those that are listed and not parsed yet
        data: `
            $entries: (#.scope.profile.thread.scripts or []).[script];
            $originals: #.originals
                ? $entries.script.originals.({ script: $, compilation: null })
                : [];

            ($entries + $originals)
                .[script.url ~= #.filter]
                .parseScriptSources()
        `,
        content: {
            view: 'context',
            data: `${scriptSummaries}.[no #.utfOnly or bytesPerChar > 1]`,
            content: pageContent()
        }
    }
});

function pageContent() {
    return [
        allPageTable({
            data: 'sort(byteLength ?? -1 desc, script.url ascN)',
            emptyText: 'No scripts',
            cols: scriptColumns
        }),

        {
            view: 'block', className: 'all-page-summary scripts-summary',
            content: [
                { view: 'block', content: ['text:"Scripts: "', 'text-numeric:size()'] },
                { view: 'block', content: ['text:"Source bytes: "', 'text:sum(=>byteLength or 0).bytes()'] },
                { view: 'block', content: ['text:"Observed compiled: "', 'text:.[compiledBytes is number] | size() ? sum(=>compiledBytes).bytes() : "Unavailable"'] }
            ]
        }
    ];
}
