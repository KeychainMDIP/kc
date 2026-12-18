import { jest } from '@jest/globals';
import nock from 'nock';
import CipherNode from '@mdip/cipher/node';
import Gatekeeper from '@mdip/gatekeeper';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory';
import type { Operation } from '@mdip/gatekeeper/types';
import Keymaster from '@mdip/keymaster';
import KeymasterClient from '@mdip/keymaster/client';
import type { CreateAssetOptions } from '@mdip/keymaster/types';
import WalletJsonMemory from '@mdip/keymaster/wallet/json-memory';
import { exportQueuedBatch } from '../../services/mediators/satoshi/src/batch-export.ts';

const registry = 'TFTC';
const controller = 'mediator';

async function setup(maxOpBytes: number) {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('batch-export'), ipfsEnabled: false,
        registries: ['hyperswarm', registry], maxOpBytes,
    });
    const keymaster = new Keymaster({
        gatekeeper, wallet: new WalletJsonMemory(), cipher: new CipherNode(), passphrase: 'test',
    });
    await keymaster.createId(controller, { registry: 'hyperswarm' });

    // Mirror POST /assets so the real client receives the same error body as the mediator.
    const url = 'http://keymaster.test';
    nock(url).persist().post('/api/v1/assets').reply(async (_, body) => {
        const { data, options } = body as { data: unknown; options: CreateAssetOptions };
        try {
            return [200, { did: await keymaster.createAsset(data, options) }];
        } catch (error) {
            return [500, { error: String(error) }];
        }
    });
    const client = await KeymasterClient.create({ url });
    const broadcast = jest.fn(async (did: string) => 'tx-' + did);
    const run = () => exportQueuedBatch(gatekeeper, client, registry, controller, broadcast);
    return { gatekeeper, keymaster, client, broadcast, run };
}

afterEach(() => { nock.cleanAll(); });

describe('Satoshi batch export', () => {
    it('broadcasts only the fitting prefix and exports the remainder next time', async () => {
        const { gatekeeper, keymaster, client, broadcast, run } = await setup(256 * 1024);
        const create = jest.spyOn(client, 'createAsset');
        for (let i = 0; i < 2; i++) {
            await keymaster.createAsset({ i, body: 'x'.repeat(140_000) }, { registry });
        }
        const page = await gatekeeper.getQueue(registry);
        expect(page).toHaveLength(2);

        for (let i = 0; i < page.length; i++) {
            const item = await run();
            const did = broadcast.mock.calls[i][0];
            expect(item).toEqual({ did, txid: 'tx-' + did });
            expect(await keymaster.resolveAsset(did)).toEqual({ batch: [page[i]] });
            expect(await gatekeeper.getQueue(registry)).toEqual(page.slice(i + 1));
        }
        await expect(run()).resolves.toBeUndefined();
        expect(create).toHaveBeenCalledTimes(3);
        expect(create).toHaveBeenNthCalledWith(1, { batch: page }, { registry: 'hyperswarm', controller });
        expect(broadcast).toHaveBeenCalledTimes(2);
    });

    it('accepts the exact signed byte limit and keeps a single operation one byte over it', async () => {
        const limit = 64 * 1024;
        const { gatekeeper, keymaster, broadcast, run } = await setup(limit);

        // Measure the signed wrapper so the test does not assume a fixed overhead.
        await keymaster.createAsset({ body: '' }, { registry });
        const sample = await run();
        const [event] = await gatekeeper.exportDID(sample!.did);
        const bytes = limit - Buffer.byteLength(JSON.stringify(event.operation));
        const body = 'é'.repeat(Math.floor(bytes / 2)) + 'x'.repeat(bytes % 2);
        await keymaster.createAsset({ body }, { registry });
        const exact = await run();
        const [accepted] = await gatekeeper.exportDID(exact!.did);
        expect(Buffer.byteLength(JSON.stringify(accepted.operation))).toBe(limit);

        await keymaster.createAsset({ body: body + 'x' }, { registry });
        const page = await gatekeeper.getQueue(registry);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(limit);

        await expect(run()).rejects.toThrow(`${page[0].signature!.hash} exceeds the signed batch size limit`);
        expect(broadcast).toHaveBeenCalledTimes(2);
        expect(await gatekeeper.getQueue(registry)).toEqual(page);
    });
});

describe('Satoshi export failure handling', () => {
    const page: Operation[] = Array.from({ length: 5 }, (_, i) => ({ type: 'create', data: i }));
    const gatekeeper = {
        getQueue: async () => page,
        clearQueue: jest.fn(async () => true),
    };
    const keymaster = { createAsset: jest.fn(async () => 'asset') };
    const broadcast = jest.fn<() => Promise<string | undefined>>().mockResolvedValue('tx');
    const run = () => exportQueuedBatch(gatekeeper, keymaster, registry, controller, broadcast);
    const sizeError = { error: 'Error: Invalid operation: size' };

    beforeEach(() => { jest.clearAllMocks(); });

    it('halves repeatedly without reordering or retrying after success', async () => {
        keymaster.createAsset.mockRejectedValueOnce(sizeError).mockRejectedValueOnce(sizeError);
        await expect(run()).resolves.toEqual({ did: 'asset', txid: 'tx' });
        expect(keymaster.createAsset).toHaveBeenCalledTimes(3);
        expect(keymaster.createAsset).toHaveBeenNthCalledWith(2, { batch: page.slice(0, 3) }, expect.anything());
        expect(keymaster.createAsset).toHaveBeenNthCalledWith(3, { batch: page.slice(0, 2) }, expect.anything());
        expect(broadcast).toHaveBeenCalledTimes(1);
        expect(gatekeeper.clearQueue).toHaveBeenCalledWith(registry, page.slice(0, 2));
    });

    it.each([new Error('timeout'), { error: 'Error: Invalid operation: signature' }])(
        'propagates %p without creating a second asset', async error => {
            keymaster.createAsset.mockRejectedValueOnce(error);
            await expect(run()).rejects.toBe(error);
            expect(keymaster.createAsset).toHaveBeenCalledTimes(1);
            expect(broadcast).not.toHaveBeenCalled();
            expect(gatekeeper.clearQueue).not.toHaveBeenCalled();
        },
    );

    it('keeps the queue when no transaction was broadcast', async () => {
        broadcast.mockResolvedValueOnce(undefined);
        await expect(run()).resolves.toBeUndefined();
        expect(gatekeeper.clearQueue).not.toHaveBeenCalled();
    });

    it('never treats a broadcast error as an asset rejection', async () => {
        broadcast.mockRejectedValueOnce(sizeError);
        await expect(run()).rejects.toBe(sizeError);
        expect(keymaster.createAsset).toHaveBeenCalledTimes(1);
        expect(gatekeeper.clearQueue).not.toHaveBeenCalled();
    });

    it('does not split or rebroadcast on a failed clear', async () => {
        gatekeeper.clearQueue.mockResolvedValueOnce(false);
        await expect(run()).resolves.toBeUndefined();
        expect(broadcast).toHaveBeenCalledTimes(1);
        expect(gatekeeper.clearQueue).toHaveBeenCalledWith(registry, page);
    });
});
