import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

describe('Keychain CLI dispatch', () => {
    const requests: { path: string; body: unknown }[] = [];
    const resultDid = 'did:test:created';
    const didPaths = new Set([
        '/api/v1/challenge',
        '/api/v1/response',
        '/api/v1/keys/encrypt/message',
        '/api/v1/polls/test-poll/vote',
    ]);
    const server = createServer(async (request, response) => {
        response.setHeader('Content-Type', 'application/json');

        if (request.url === '/api/v1/ready') {
            response.end(JSON.stringify({ ready: true }));
            return;
        }

        if (request.method === 'POST' && request.url && didPaths.has(request.url)) {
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
        {
            args: ['encrypt-message', 'hello', 'did:test:recipient', '--registry', 'local'],
            path: '/api/v1/keys/encrypt/message',
            body: { msg: 'hello', receiver: 'did:test:recipient', options: { registry: 'local' } },
        },
        {
            args: ['encrypt-message', 'hello', 'did:test:recipient'],
            path: '/api/v1/keys/encrypt/message',
            body: { msg: 'hello', receiver: 'did:test:recipient', options: {} },
        },
        {
            args: ['encrypt-file', 'share/schema/email.json', 'did:test:recipient', '-r', 'local'],
            path: '/api/v1/keys/encrypt/message',
            body: { msg: readFileSync('share/schema/email.json', 'utf8'), receiver: 'did:test:recipient', options: { registry: 'local' } },
        },
        {
            args: ['vote-poll', 'test-poll', '2', '--registry=local'],
            path: '/api/v1/polls/test-poll/vote',
            body: { vote: 2, options: { spoil: false, registry: 'local' } },
        },
        {
            args: ['vote-poll', 'test-poll', '2', 'spoil', '-r', 'local'],
            path: '/api/v1/polls/test-poll/vote',
            body: { vote: 2, options: { spoil: true, registry: 'local' } },
        },
        {
            args: ['vote-poll', 'test-poll', '2'],
            path: '/api/v1/polls/test-poll/vote',
            body: { vote: 2, options: { spoil: false } },
        },
    ])('sends the expected Keymaster request for $args', async ({ args, path, body }) => {
        const { exitCode, stdout, stderr } = await runCli(...args);

        expect(exitCode).toBe(0);
        expect(stderr).toBe('');
        expect(stdout.trim()).toBe(resultDid);
        expect(requests.shift()).toEqual({ path, body });
    });

    it.each([
        { args: ['create-response', 'did:test:challenge'] },
        { args: ['encrypt-message', 'hello', 'did:test:recipient'] },
        { args: ['encrypt-file', 'share/schema/email.json', 'did:test:recipient'] },
        { args: ['vote-poll', 'test-poll', '2'] },
    ])('rejects an explicitly empty registry for $args', async ({ args }) => {
        const { exitCode, stderr } = await runCli(...args, '--registry=');

        expect(exitCode).toBe(1);
        expect(stderr).toContain('registry must not be empty');
        expect(requests).toHaveLength(0);
    });
});
