// Configs of the pages or views that modules define, by their names. The `discovery` global the modules define them
// on exists only while they're imported, and other globals stay as they are. Unlike evaluateModule(), the modules
// keep their imports
export async function importDefinitions(kind: 'page' | 'view', importModules: () => Promise<unknown>) {
    const global = globalThis as { discovery?: unknown };
    const definitions = new Map<string, unknown>();
    const define = (name: string, config: unknown) => {
        definitions.set(name, config);
    };

    global.discovery = { [kind]: { define } };

    try {
        await importModules();
    } finally {
        delete global.discovery;
    }

    return definitions;
}
