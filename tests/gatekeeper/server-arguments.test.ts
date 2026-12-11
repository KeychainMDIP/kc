import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function loadResetRequested(): (args: string[], configured: boolean, readOnly?: boolean) => boolean {
    const sourcePath = new URL('../../services/gatekeeper/server/src/gatekeeper-api.ts', import.meta.url);
    const source = ts.createSourceFile(
        sourcePath.pathname,
        readFileSync(sourcePath, 'utf8'),
        ts.ScriptTarget.ES2022,
        true,
    );
    const declaration = source.statements.filter(ts.isFunctionDeclaration)
        .find(item => item.name?.text === 'resetRequested');
    expect(declaration).toBeDefined();
    const compiled = ts.transpileModule(declaration!.getFullText(source), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    // eslint-disable-next-line sonarjs/code-eval -- Executes one pure declaration from repository source.
    return vm.runInNewContext(`${compiled}\nresetRequested`) as
        (args: string[], configured: boolean, readOnly?: boolean) => boolean;
}

describe('Gatekeeper startup reset arguments', () => {
    const resetRequested = loadResetRequested();

    it.each([
        [[], false, false],
        [[], true, true],
        [['--reset-db'], false, true],
        [['--reset-db'], true, true],
        [['unrelated'], false, false],
    ] as const)('maps %j with configured=%s to %s', (args, configured, expected) => {
        expect(resetRequested([...args], configured)).toBe(expected);
    });

    it.each([
        ['combined', ['--reset-db', 'unexpected']],
        ['repeated', ['--reset-db', '--reset-db']],
    ] as const)('rejects a %s reset argument', (_name, args) => {
        expect(() => resetRequested([...args], false))
            .toThrow('Usage: node dist/gatekeeper-api.js [--reset-db]');
    });

    it('allows read-only startup without reset intent', () => {
        expect(resetRequested([], false, true)).toBe(false);
    });

    it.each([
        ['environment reset', [], true],
        ['command reset', ['--reset-db'], false],
    ] as const)('rejects %s in read-only mode', (_name, args, configured) => {
        expect(() => resetRequested([...args], configured, true))
            .toThrow('Read-only Gatekeeper cannot reset the database');
    });
});
