import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { jest } from '@jest/globals';

const implementations = [
    ['satoshi', 'satoshi-mediator.ts'],
    ['satoshi-inscription', 'inscription-mediator.ts'],
] as const;

function loadFinishPendingQueueClear(sourcePath: URL, dependencies: Record<string, unknown>) {
    const source = ts.createSourceFile(
        sourcePath.pathname,
        readFileSync(sourcePath, 'utf8'),
        ts.ScriptTarget.ES2022,
        true,
    );
    const names = new Set(['gatekeeperErrorCode', 'finishPendingQueueClear']);
    const declarations = source.statements.filter(ts.isFunctionDeclaration)
        .filter(declaration => declaration.name && names.has(declaration.name.text));
    const compiled = ts.transpileModule(
        declarations.map(declaration => declaration.getFullText(source)).join('\n'),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
    ).outputText;

    // eslint-disable-next-line sonarjs/code-eval -- Executes only selected declarations from repository source.
    return vm.runInNewContext(`${compiled}\nfinishPendingQueueClear`, dependencies) as () => Promise<void>;
}

describe.each(implementations)('%s publication acknowledgement', (directory, filename) => {
    function fixture(clearQueue: (registry: string, hashes: string[], epoch: string) => Promise<boolean>) {
        const state: { pendingQueueClear?: { epoch: string; hashes: string[] } } = {
            pendingQueueClear: { epoch: 'epoch-1', hashes: ['hash-1'] },
        };
        const run = loadFinishPendingQueueClear(
            new URL(`../../services/mediators/${directory}/src/${filename}`, import.meta.url),
            {
                REGISTRY: 'registry',
                gatekeeper: { clearQueue },
                jsonPersister: {
                    loadDb: async () => structuredClone(state),
                    updateDb: async (mutate: (db: typeof state) => void) => mutate(state),
                },
                log: { warn() {} },
            },
        );
        return { run, state };
    }

    it('retries the exact saved hashes and epoch after restart', async () => {
        const clearQueue = jest.fn(async () => true);
        const { run, state } = fixture(clearQueue);

        await run();

        expect(clearQueue).toHaveBeenCalledWith('registry', ['hash-1'], 'epoch-1');
        expect(state.pendingQueueClear).toBeUndefined();
    });

    it('retains the acknowledgement when the routed instance refuses the clear', async () => {
        const { run, state } = fixture(async () => {
            throw { error: 'gatekeeper_read_only' };
        });

        await expect(run()).rejects.toEqual({ error: 'gatekeeper_read_only' });
        expect(state.pendingQueueClear).toEqual({ epoch: 'epoch-1', hashes: ['hash-1'] });
    });

    it('drops an acknowledgement that belongs to a replaced Gatekeeper epoch', async () => {
        const { run, state } = fixture(async () => {
            throw { error: 'gatekeeper_index_epoch_changed' };
        });

        await run();

        expect(state.pendingQueueClear).toBeUndefined();
    });
});
