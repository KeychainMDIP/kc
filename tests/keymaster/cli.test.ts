import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

describe('Keychain CLI dispatch', () => {
    const requests: { path: string; body: unknown }[] = [];
    const resultDid = 'did:test:created';
    const server = createServer(async (request, response) => {
        response.setHeader('Content-Type', 'application/json');

        if (request.url === '/api/v1/ready') {
            response.end(JSON.stringify({ ready: true }));
            return;
        }

        if (request.method === 'POST' && (request.url === '/api/v1/challenge' || request.url === '/api/v1/response')) {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk);
            requests.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
            response.end(JSON.stringify({ did: resultDid }));
            return;
        }

        response.statusCode = 500;
        response.end(JSON.stringify({ error: 'Command failed' }));
    });

    beforeAll(async () => {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
    });

    afterAll(() => {
        server.closeAllConnections();
        server.close();
    });

    async function runCli(...args: string[]) {
        const { port } = server.address() as AddressInfo;
        const child = spawn(process.execPath, ['scripts/keychain-cli.js', ...args], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                KC_KEYMASTER_URL: `http://127.0.0.1:${port}`,
            },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => stdout += chunk);
        child.stderr.on('data', chunk => stderr += chunk);

        const [exitCode] = await once(child, 'close');
        return { exitCode, stdout, stderr };
    }

    it('prints command errors without changing the exit status', async () => {
        const { exitCode, stdout, stderr } = await runCli('list-ids');

        expect(exitCode).toBe(0);
        expect(stdout).toBe('');
        expect(stderr.trim()).toBe('Command failed');
    });

    it.each([
        {
            args: ['create-challenge', '--registry', 'local'],
            path: '/api/v1/challenge',
            body: { challenge: {}, options: { registry: 'local' } },
        },
        {
            args: ['create-challenge-cc', 'did:test:schema', '-n', 'challenge-name', '-r', 'local'],
            path: '/api/v1/challenge',
            body: { challenge: { credentials: [{ schema: 'did:test:schema' }] }, options: { name: 'challenge-name', registry: 'local' } },
        },
        {
            args: ['create-response', 'did:test:challenge', '--registry', 'local'],
            path: '/api/v1/response',
            body: { challenge: 'did:test:challenge', options: { registry: 'local' } },
        },
        {
            args: ['create-response', 'did:test:challenge'],
            path: '/api/v1/response',
            body: { challenge: 'did:test:challenge', options: {} },
        },
    ])('sends the expected Keymaster request for $args', async ({ args, path, body }) => {
        const { exitCode, stdout, stderr } = await runCli(...args);

        expect(exitCode).toBe(0);
        expect(stderr).toBe('');
        expect(stdout.trim()).toBe(resultDid);
        expect(requests.shift()).toEqual({ path, body });
    });

    it('rejects an explicitly empty registry before creating a response', async () => {
        const { exitCode, stderr } = await runCli('create-response', 'did:test:challenge', '--registry=');

        expect(exitCode).toBe(1);
        expect(stderr).toContain('registry must not be empty');
        expect(requests).toHaveLength(0);
    });
});
