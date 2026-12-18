import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { jest } from '@jest/globals';

const implementations = [
    ['satoshi', 'satoshi-mediator.ts'],
    ['satoshi-inscription', 'inscription-mediator.ts'],
] as const;

function loadFetchBlock(sourcePath: URL, dependencies: Record<string, unknown>) {
    const source = ts.createSourceFile(
        sourcePath.pathname,
        readFileSync(sourcePath, 'utf8'),
        ts.ScriptTarget.ES2022,
        true,
    );
    const names = new Set(['fetchBlock', 'addBlock']);
    const declarations = source.statements.filter(ts.isFunctionDeclaration)
        .filter(declaration => declaration.name && names.has(declaration.name.text));
    const compiled = ts.transpileModule(
        declarations.map(declaration => declaration.getFullText(source)).join('\n'),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
    ).outputText;

    // eslint-disable-next-line sonarjs/code-eval -- Executes only selected declarations from repository source.
    return vm.runInNewContext(`${compiled}\nfetchBlock`, dependencies) as
        (height: number, blockCount: number) => Promise<void>;
}

describe.each(implementations)('%s block scanner persistence', (directory, filename) => {
    function fixture(addBlockResult: boolean) {
        const updateDb = jest.fn(async (_mutate: (db: any) => void) => undefined);
        const run = loadFetchBlock(
            new URL(`../../services/mediators/${directory}/src/${filename}`, import.meta.url),
            {
                REGISTRY: 'registry',
                BlockVerbosity: { JSON_TX_DATA: 2 },
                btcClient: {
                    getBlockHash: async () => 'block-hash',
                    getBlock: async () => ({ time: 10, tx: [] }),
                },
                gatekeeper: { addBlock: async () => addBlockResult },
                jsonPersister: { updateDb },
                config: { startBlock: 1 },
                extractOperations: async () => undefined,
                isValidDID: () => false,
                Buffer,
                log: { debug() {}, error() {} },
            },
        );
        return { run, updateDb };
    }

    it('does not advance its local checkpoint when Gatekeeper refuses the block', async () => {
        const { run, updateDb } = fixture(false);

        await expect(run(4, 10)).rejects.toThrow('Failed to store registry block 4 (block-hash)');
        expect(updateDb).not.toHaveBeenCalled();
    });

    it('advances its local checkpoint only after Gatekeeper stores the block', async () => {
        const { run, updateDb } = fixture(true);
        const state = { discovered: [], height: 0, hash: '', time: '', blocksScanned: 0,
            txnsScanned: 0, blockCount: 0, blocksPending: 0 };
        updateDb.mockImplementation(async mutate => { mutate(state); });

        await run(4, 10);

        expect(state).toMatchObject({ height: 4, hash: 'block-hash', blockCount: 10, blocksPending: 6 });
    });
});
