import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const startNode = fileURLToPath(new URL('../../start-node', import.meta.url));

describe('start-node', () => {
    let folder: string;
    let dockerLog: string;

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-start-node-'));
        dockerLog = path.join(folder, 'docker.log');
        const bin = path.join(folder, 'bin');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf 'RESET=%s|' "\${KC_SEARCH_SERVER_RESET_DB-}" >> "\${DOCKER_LOG}"
printf 'GK_RESET=%s|' "\${KC_GATEKEEPER_RESET_DB-}" >> "\${DOCKER_LOG}"
printf 'GK_READ_ONLY=%s|' "\${KC_GATEKEEPER_READ_ONLY-}" >> "\${DOCKER_LOG}"
printf '%s ' "$@" >> "\${DOCKER_LOG}"
printf '\n' >> "\${DOCKER_LOG}"
`, { mode: 0o755 });
        fs.writeFileSync(path.join(folder, '.env'), [
            'KC_IPFS_ENABLE=false',
            'KC_SEARCH_SERVER_RESET_DB=false',
            'KC_GATEKEEPER_RESET_DB=false',
            'KC_GATEKEEPER_READ_ONLY=false',
            '',
        ].join('\n'));
    });

    afterEach(() => {
        fs.rmSync(folder, { recursive: true, force: true });
    });

    async function run(args: string[]) {
        return execFileAsync(startNode, args, {
            cwd: folder,
            env: {
                ...process.env,
                DOCKER_LOG: dockerLog,
                PATH: `${path.join(folder, 'bin')}:${process.env.PATH}`,
            },
        });
    }

    function dockerCalls(): string[] {
        if (!fs.existsSync(dockerLog)) return [];
        return fs.readFileSync(dockerLog, 'utf8').trim().split('\n');
    }

    it('starts Search with reset enabled in the long-running process', async () => {
        await run(['search-server', '--reset-db']);

        expect(dockerCalls()).toEqual([
            'RESET=false|GK_RESET=false|GK_READ_ONLY=false|compose --profile ipfs down ',
            'RESET=false|GK_RESET=false|GK_READ_ONLY=false|compose down ',
            'RESET=false|GK_RESET=false|GK_READ_ONLY=false|compose build search-server ',
            'RESET=true|GK_RESET=false|GK_READ_ONLY=false|compose up search-server',
        ]);
    });

    it('preserves ordinary startup and its configured reset environment', async () => {
        fs.writeFileSync(path.join(folder, '.env'), [
            'KC_IPFS_ENABLE=false',
            'KC_SEARCH_SERVER_RESET_DB=true',
            'KC_GATEKEEPER_RESET_DB=false',
            'KC_GATEKEEPER_READ_ONLY=false',
            '',
        ].join('\n'));
        await run(['search-server']);

        expect(dockerCalls()).toEqual([
            'RESET=true|GK_RESET=false|GK_READ_ONLY=false|compose --profile ipfs down ',
            'RESET=true|GK_RESET=false|GK_READ_ONLY=false|compose down ',
            'RESET=true|GK_RESET=false|GK_READ_ONLY=false|compose build search-server ',
            'RESET=true|GK_RESET=false|GK_READ_ONLY=false|compose up search-server',
        ]);
    });

    it('rejects reset when Search Server is not explicitly selected', async () => {
        await expect(run(['gatekeeper', '--reset-db'])).rejects.toMatchObject({
            code: 2,
            stderr: expect.stringContaining('--reset-db requires search-server'),
        });
        expect(dockerCalls()).toEqual([]);
    });

    it('rejects repeated reset options before invoking Docker', async () => {
        await expect(run(['search-server', '--reset-db', '--reset-db'])).rejects.toMatchObject({
            code: 2,
            stderr: expect.stringContaining('--reset-db may be specified only once'),
        });
        expect(dockerCalls()).toEqual([]);
    });

    it('starts Gatekeeper with a one-process startup reset', async () => {
        await run(['gatekeeper', '--reset-gatekeeper-db']);

        expect(dockerCalls()).toEqual([
            'RESET=false|GK_RESET=false|GK_READ_ONLY=false|compose --profile ipfs down ',
            'RESET=false|GK_RESET=false|GK_READ_ONLY=false|compose down ',
            'RESET=false|GK_RESET=false|GK_READ_ONLY=false|compose build gatekeeper ',
            'RESET=false|GK_RESET=true|GK_READ_ONLY=false|compose up gatekeeper',
        ]);
    });

    it('requires Gatekeeper to be explicitly selected for its reset', async () => {
        await expect(run(['--reset-gatekeeper-db'])).rejects.toMatchObject({
            code: 2,
            stderr: expect.stringContaining('--reset-gatekeeper-db requires gatekeeper'),
        });
        expect(dockerCalls()).toEqual([]);
    });

    it('rejects a repeated Gatekeeper reset option', async () => {
        await expect(run(['gatekeeper', '--reset-gatekeeper-db', '--reset-gatekeeper-db'])).rejects.toMatchObject({
            code: 2,
            stderr: expect.stringContaining('--reset-gatekeeper-db may be specified only once'),
        });
        expect(dockerCalls()).toEqual([]);
    });

    it('can reset explicitly selected Gatekeeper and Search together', async () => {
        await run(['gatekeeper', 'search-server', '--reset-gatekeeper-db', '--reset-db']);

        expect(dockerCalls().at(-1)).toBe(
            'RESET=true|GK_RESET=true|GK_READ_ONLY=false|compose up gatekeeper search-server'
        );
    });

    it('preserves ordinary read-only Gatekeeper startup', async () => {
        fs.writeFileSync(path.join(folder, '.env'), [
            'KC_IPFS_ENABLE=false',
            'KC_GATEKEEPER_RESET_DB=false',
            'KC_GATEKEEPER_READ_ONLY=true',
            '',
        ].join('\n'));

        await run(['gatekeeper']);

        expect(dockerCalls().at(-1)).toBe(
            'RESET=|GK_RESET=false|GK_READ_ONLY=true|compose up gatekeeper'
        );
    });

    it.each([
        ['reset option', 'KC_GATEKEEPER_RESET_DB=false', ['gatekeeper', '--reset-gatekeeper-db']],
        ['reset environment', 'KC_GATEKEEPER_RESET_DB=" TRUE "', ['gatekeeper']],
    ] as const)('rejects read-only Gatekeeper with %s before invoking Docker', async (_name, reset, args) => {
        fs.writeFileSync(path.join(folder, '.env'), [
            'KC_IPFS_ENABLE=false',
            reset,
            'KC_GATEKEEPER_READ_ONLY=" TRUE "',
            '',
        ].join('\n'));

        await expect(run([...args])).rejects.toMatchObject({
            code: 2,
            stderr: expect.stringContaining('read-only Gatekeeper cannot reset the database'),
        });
        expect(dockerCalls()).toEqual([]);
    });

    it('ignores Gatekeeper-only conflicts when Gatekeeper is not selected', async () => {
        fs.writeFileSync(path.join(folder, '.env'), [
            'KC_IPFS_ENABLE=false',
            'KC_GATEKEEPER_RESET_DB=true',
            'KC_GATEKEEPER_READ_ONLY=true',
            '',
        ].join('\n'));

        await run(['search-server']);

        expect(dockerCalls().at(-1)).toBe(
            'RESET=|GK_RESET=true|GK_READ_ONLY=true|compose up search-server'
        );
    });

    it('treats an invalid read-only value as false', async () => {
        fs.writeFileSync(path.join(folder, '.env'), [
            'KC_IPFS_ENABLE=false',
            'KC_GATEKEEPER_RESET_DB=true',
            'KC_GATEKEEPER_READ_ONLY=invalid',
            '',
        ].join('\n'));

        await run(['gatekeeper']);

        expect(dockerCalls().at(-1)).toBe(
            'RESET=|GK_RESET=true|GK_READ_ONLY=invalid|compose up gatekeeper'
        );
    });
});
