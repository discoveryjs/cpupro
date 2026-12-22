import { exposeGetters } from '../computations/misc.js';

// a string may start with U+FEFF, which isn't a byte order mark there
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

// Strings of a heap snapshot by their indices: a string is taken by get(), all of them are values
export type HeapSnapshotStringTable = {
    readonly length: number;
    get(index: number): string;
    readonly values: string[];
};

// The strings section of a heap snapshot kept as its bytes, JSON strings separated by commas: a string is decoded
// when it's taken, all of them when `values` is read. PERF: Decoding the strings of a snapshot of tens of millions
// of objects takes hundreds of ms and hundreds of MB of heap, while views take a small part of them
export class HeapSnapshotStrings implements HeapSnapshotStringTable {
    readonly bytes: Uint8Array;   // the section between its brackets
    readonly starts: Uint32Array; // per string: the offset of its first byte after the opening quote
    #values: WeakRef<string[]> | null = null;

    constructor(bytes: Uint8Array, starts: Uint32Array) {
        this.bytes = bytes;
        this.starts = starts;

        exposeGetters(this, HeapSnapshotStrings.prototype, ['values']);
    }

    get length() {
        return this.starts.length;
    }

    get(index: number): string {
        const bytes = this.bytes;
        const start = this.starts[index];
        let end = start;

        // an escaped byte is skipped with its "\"
        while (bytes[end] !== 34 /* " */) {
            end += bytes[end] === 92 /* \ */
                ? 2
                : 1;
        }

        const text = textDecoder.decode(bytes.subarray(start, end));

        return text.includes('\\')
            ? JSON.parse('"' + text + '"')
            : text;
    }

    // Kept while something holds them
    get values(): string[] {
        let values = this.#values?.deref();

        if (values === undefined) {
            values = JSON.parse('[' + textDecoder.decode(this.bytes) + ']') as string[];
            this.#values = new WeakRef(values);
        }

        return values;
    }
}

// A string with a quote, a backslash, a control character or a surrogate is written as JSON escapes them
const escapedChars = /["\\\u0000-\u001F\uD800-\uDFFF]/;
const textEncoder = new TextEncoder();

// The strings of an array (the standard form of a snapshot) written as their section: a JSON string each,
// separated by commas, in UTF-8. PERF: Writing millions of strings takes hundreds of ms, and frees the heap
// of the array
export function heapSnapshotStringsOf(values: string[]) {
    const starts = new Uint32Array(values.length);
    let bytes = new Uint8Array(sectionSizeOf(values));
    let offset = 0;

    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        const text = escapedChars.test(value)
            ? JSON.stringify(value).slice(1, -1)
            : value;
        const maxSize = offset + text.length * 3 + 3;

        // a string of characters of more than a byte may outgrow the estimate
        if (maxSize > bytes.length) {
            const grown = new Uint8Array(Math.max(maxSize, bytes.length * 2));

            grown.set(bytes.subarray(0, offset));
            bytes = grown;
        }

        if (i > 0) {
            bytes[offset++] = 44; // ,
        }

        bytes[offset++] = 34; // "
        starts[i] = offset;
        offset += textEncoder.encodeInto(text, bytes.subarray(offset)).written;
        bytes[offset++] = 34; // "
    }

    return new HeapSnapshotStrings(bytes.slice(0, offset), starts);
}

// The size of the section if its characters take a byte each
function sectionSizeOf(values: string[]) {
    let size = 0;

    for (let i = 0; i < values.length; i++) {
        size += values[i].length + 3;
    }

    return size;
}
