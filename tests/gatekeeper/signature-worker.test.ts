import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { jest } from '@jest/globals';
import CipherNode from '@mdip/cipher/node';
import Gatekeeper from '@mdip/gatekeeper';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory.ts';
import type SignatureWorker from '../../packages/gatekeeper/src/signature-worker.ts';
import TestHelper from './helper.ts';

const workerModule = fileURLToPath(new URL('../../packages/gatekeeper/dist/esm/signature-worker.js', import.meta.url));
const { default: SignatureVerifier } = await import(workerModule) as { default: typeof SignatureWorker };
const cipher = new CipherNode();

describe('Gatekeeper signature worker', () => {
    it('uses inline verification when the process cannot start workers', () => {
        const key = cipher.generateRandomJwk();
        const hash = cipher.hashJSON({ data: 'test' });
        const signature = cipher.signHash(hash, key.privateJwk);

        execFileSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '--eval', `
            import assert from 'node:assert/strict';
            import SignatureVerifier from ${JSON.stringify(pathToFileURL(workerModule).href)};
            const verifier = new SignatureVerifier();
            assert.equal(await verifier.verify(...${JSON.stringify([hash, signature, key.publicJwk])}), true);
            await verifier.stop();
        `], { timeout: 5_000 });
    });

    it('receives a worker result when the process sets the JS input type', () => {
        const key = cipher.generateRandomJwk();
        const hash = cipher.hashJSON({ data: 'test' });
        const signature = cipher.signHash(hash, key.privateJwk);

        execFileSync(process.execPath, ['--input-type=module', '--eval', `
            import assert from 'node:assert/strict';
            import { once } from 'node:events';
            import { Worker } from 'node:worker_threads';
            import { GatekeeperSignatureWorker } from '@mdip/gatekeeper';
            const postMessage = Worker.prototype.postMessage;
            let reply;
            Worker.prototype.postMessage = function (request) {
                if (request !== null) reply = once(this, 'message');
                return postMessage.call(this, request);
            };
            const verifier = new GatekeeperSignatureWorker();
            try {
                const valid = verifier.verify(...${JSON.stringify([hash, signature, key.publicJwk])});
                assert.deepEqual(await reply, [[0, true]]);
                assert.equal(await valid, true);
            } finally {
                await verifier.stop();
            }
        `], { env: { ...process.env, NODE_OPTIONS: '--input-type=module' }, timeout: 5_000 });
    });

    it('distinguishes valid signatures, invalid signatures and malformed input', async () => {
        const key = cipher.generateRandomJwk();
        const hash = cipher.hashJSON({ data: 'test' });
        const signature = cipher.signHash(hash, key.privateJwk);
        const post = jest.spyOn(Worker.prototype, 'postMessage');
        const verifier = new SignatureVerifier();

        try {
            const valid = verifier.verify(hash, signature, key.publicJwk);
            const worker = post.mock.contexts[0] as Worker;
            const [reply] = await once(worker, 'message');
            expect(reply).toEqual([0, true]);
            await expect(valid).resolves.toBe(true);
            await expect(verifier.verify('00'.repeat(32), signature, key.publicJwk)).resolves.toBe(false);
            await expect(verifier.verify(hash, signature.slice(2), key.publicJwk)).rejects.toThrow();

            const outstanding = verifier.verify(hash, signature, key.publicJwk);
            await verifier.stop();
            await expect(outstanding).resolves.toBe(true);
            await expect(verifier.verify('00'.repeat(32), signature, key.publicJwk)).resolves.toBe(false);
            expect(post).toHaveBeenCalledTimes(5);
        } finally {
            post.mockRestore();
            await verifier.stop();
        }
    });

    it('uses the async verifier for queued events and database audits', async () => {
        const worker = new SignatureVerifier();
        const verify = jest.fn(worker.verify);
        try {
            const gatekeeper = new Gatekeeper({
                db: new DbJsonMemory('signature-worker'),
                ipfsEnabled: false,
                registries: ['local'],
                verifySignatureDigest: verify,
            });
            const key = cipher.generateRandomJwk();
            const operation = await new TestHelper(gatekeeper, cipher).createAgentOp(key);
            const event = { registry: 'local', time: operation.created!, ordinal: [1], operation };
            await expect(gatekeeper.importBatch([event])).resolves.toMatchObject({ queued: 1 });
            await expect(gatekeeper.processEvents()).resolves.toMatchObject({ added: 1, rejected: 0 });
            expect(verify).toHaveBeenCalledWith(operation.signature!.hash, operation.signature!.value, key.publicJwk);

            verify.mockClear();
            await expect(gatekeeper.verifyDb()).resolves.toMatchObject({ verified: 1 });
            expect(verify).toHaveBeenCalled();
        } finally {
            await worker.stop();
        }
    });
});
