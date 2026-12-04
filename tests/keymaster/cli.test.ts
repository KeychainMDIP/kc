import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

describe('Keychain CLI dispatch', () => {
    const server = createServer((request, response) => {
        response.setHeader('Content-Type', 'application/json');

        if (request.url === '/api/v1/ready') {
            response.end(JSON.stringify({ ready: true }));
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

    it('prints command errors without changing the exit status', async () => {
        const { port } = server.address() as AddressInfo;
        const child = spawn(process.execPath, ['scripts/keychain-cli.js', 'list-ids'], {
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

        expect(exitCode).toBe(0);
        expect(stdout).toBe('');
        expect(stderr.trim()).toBe('Command failed');
    });
});
