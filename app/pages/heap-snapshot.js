import { heapSnapshotSummary } from './default-page/heap-snapshot.js';

// A heap snapshot of the data by its index, the first one by default; a session of profiles shows its snapshots here
discovery.page.define('heap-snapshot', {
    view: 'context',
    data: 'heapSnapshots[#.id ? +#.id : 0]',
    content: {
        view: 'switch',
        content: [
            { when: 'no $', content: 'alert-warning:`No heap snapshot ${#.id} found`' },
            { content: heapSnapshotSummary }
        ]
    }
});
