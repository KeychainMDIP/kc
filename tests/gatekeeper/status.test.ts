import { jest } from '@jest/globals';
import CipherNode from '@mdip/cipher/node';
import Gatekeeper from '@mdip/gatekeeper';
import Memory from '@mdip/gatekeeper/db/json-memory';
import TestHelper from './helper.ts';

describe('lightweight queue status', () => {
    const db = new Memory('status');
    let gatekeeper: Gatekeeper;
    let helper: TestHelper;

    beforeEach(async () => {
        await db.resetDb();
        await db.initializeLifecycleIndex();
        gatekeeper = new Gatekeeper({ db, ipfsEnabled: false });
        helper = new TestHelper(gatekeeper, new CipherNode());
    });
    afterEach(() => { jest.restoreAllMocks(); });

    async function queueAgent() {
        const cipher = new CipherNode();
        const operation = await helper.createAgentOp(cipher.generateRandomJwk(), { registry: 'hyperswarm' });
        await gatekeeper.importBatch([{ registry: 'hyperswarm', time: operation.created!, operation }]);
    }

    it('reports staging, deferred work and active processing without reading DID histories', async () => {
        await queueAgent();
        const getDIDs = jest.spyOn(gatekeeper, 'getDIDs');
        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 1, pending: 0, processing: 0, total: 1, active: false });
        const importEvent = jest.spyOn(gatekeeper, 'importEvent').mockResolvedValue('deferred' as any);
        await gatekeeper.processEvents();
        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 0, pending: 1, processing: 0, total: 1, active: false });
        await gatekeeper.processEvents();
        expect(importEvent).toHaveBeenCalledTimes(1);

        // The mocked deferral has an unknown dependency, so a real mutation wakes its conservative watch.
        await gatekeeper.createDID(await helper.createAgentOp(new CipherNode().generateRandomJwk()));

        let release!: () => void;
        let started!: () => void;
        const working = new Promise<void>(resolve => { started = resolve; });
        const resume = new Promise<void>(resolve => { release = resolve; });
        importEvent.mockImplementationOnce(async () => { started(); await resume; return 'merged' as any; });
        const processing = gatekeeper.processEvents();
        await working;
        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 0, pending: 0, processing: 1, total: 1, active: true });
        release();
        await processing;
        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 0, pending: 0, processing: 0, total: 0, active: false });
        expect(getDIDs).not.toHaveBeenCalled();
    });

    it('restores queue counts after a processing failure', async () => {
        await queueAgent();
        jest.spyOn(gatekeeper, 'importEvent').mockRejectedValue(new Error('temporary storage failure'));
        await expect(gatekeeper.processEvents()).rejects.toThrow('temporary storage failure');
        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 1, pending: 0, processing: 0, total: 1, active: false });
    });

    it('counts page reservations and concurrent admissions without losing accepted work', async () => {
        await queueAgent();
        await queueAgent();
        let release!: () => void;
        let started!: () => void;
        const working = new Promise<void>(resolve => { started = resolve; });
        const resume = new Promise<void>(resolve => { release = resolve; });
        jest.spyOn(gatekeeper, 'importEvent')
            .mockResolvedValue('merged' as any)
            .mockResolvedValueOnce('merged' as any)
            .mockImplementationOnce(async () => { started(); await resume; return 'merged' as any; });
        const processing = gatekeeper.processEvents();
        try {
            await working;
            expect(gatekeeper.getQueueStatus()).toEqual({ staged: 0, pending: 0, processing: 2, total: 2, active: true });
            await queueAgent();
            expect(gatekeeper.getQueueStatus()).toEqual({ staged: 1, pending: 0, processing: 2, total: 3, active: true });
        } finally { release(); await processing; }
        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 1, pending: 0, processing: 0, total: 1, active: false });
        await gatekeeper.processEvents();
        expect(gatekeeper.getQueueStatus().total).toBe(0);
    });

    it('stages a previously deferred event object again after restart', async () => {
        await queueAgent();
        const importEvent = jest.spyOn(gatekeeper, 'importEvent').mockResolvedValue('deferred' as any);
        await gatekeeper.processEvents();
        const event = importEvent.mock.calls[0][0];
        expect(gatekeeper.getQueueStatus().pending).toBe(1);

        await db.resetDb();
        await db.initializeLifecycleIndex();
        gatekeeper = new Gatekeeper({ db, ipfsEnabled: false });
        await gatekeeper.importBatch([event]);

        expect(gatekeeper.getQueueStatus()).toEqual({ staged: 1, pending: 0, processing: 0, total: 1, active: false });
    });
});
