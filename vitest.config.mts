import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { compileWat } from './scripts/wat-compile.mjs';

const useUsage = process.env.CPUPRO_TEST_FULL_DICTIONARY !== '1';
// V8 13.6 of Node 24 crashes in GC now and then on a garbage slot of the baseline prologue frame
// (nodejs/node#62393, fixed by V8 0b94a9fd, which Node 25 has); NODE_OPTIONS rejects the flag. Drop it once tests
// no longer run on Node below 25
const nodeMajor = Number(process.versions.node.split('.')[0]);
const execArgv = nodeMajor < 25 ? ['--no-sparkplug'] : [];

export default defineConfig({
    plugins: [{
        name: 'cpupro-test-assets',
        enforce: 'pre',
        resolveId(source, importer) {
            if (source.endsWith('.wasm') && importer) {
                const filename = resolve(dirname(importer), source);
                if (existsSync(filename.replace(/\.wasm$/, '.wat'))) {
                    return filename;
                }
            }
            if (source.endsWith('/workers/index.js')) {
                return fileURLToPath(new URL('./test/setup/parse-worker.ts', import.meta.url));
            }
            if (source === '@discoveryjs/discovery') {
                return fileURLToPath(new URL('./test/setup/discovery-utils.ts', import.meta.url));
            }
        },
        async load(id) {
            if (id.endsWith('.wasm')) {
                const watFilename = id.replace(/\.wasm$/, '.wat');
                if (existsSync(watFilename)) {
                    this.addWatchFile(watFilename);
                    const buffer = await compileWat(watFilename);
                    return `export default ${JSON.stringify(Buffer.from(buffer).toString('base64'))};`;
                }
                return `export default ${JSON.stringify(readFileSync(id).toString('base64'))};`;
            }
        }
    }],
    test: {
        environment: 'node',
        globals: false,
        setupFiles: ['./test/setup/node.ts', './test/setup/assert.ts'],
        execArgv,
        include: ['app/**/*.test.{js,ts,mts}', 'lib/**/*.test.{js,ts,mts}', 'test/**/*.test.{js,ts,mts}'],
        projects: [false, true].map(useWasm => ({
            extends: true,
            plugins: [{
                name: 'cpupro-computation-mode',
                enforce: 'pre',
                transform(code, id) {
                    if (id.endsWith('/app/prepare/const.ts')) {
                        return code.replace('export const USE_WASM = true;', `export const USE_WASM = ${useWasm};`);
                    }
                    if (id.endsWith('/app/prepare/computations/sampled-tree-set.ts')) {
                        return code.replace('const useUsage = true;', `const useUsage = ${useUsage};`);
                    }
                }
            }],
            test: {
                name: useWasm ? 'wasm' : 'js',
                provide: { useWasm, useUsage }
            }
        }))
    }
});
