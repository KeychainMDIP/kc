import InMemoryOperationSyncStore from '../../services/mediators/hyperswarm/src/db/memory.ts';
import NegentropyAdapter from '../../services/mediators/hyperswarm/src/negentropy/adapter.ts';
import { MAX_NEGENTROPY_FRAME_BYTES } from '../../services/mediators/hyperswarm/src/protocol-limits.ts';
import { Operation } from '@mdip/gatekeeper/types';
import type { OperationSyncStore, SyncStoreCursor, SyncStoreListOptions } from '../../services/mediators/hyperswarm/src/db/types.ts';

const h = (c: string) => c.repeat(64);
const idFromNum = (n: number) => n.toString(16).padStart(64, '0');
const toEpochSeconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const toISOFromEpochSeconds = (ts: number) => new Date(ts * 1000).toISOString();

function makeOp(hashChar: string, signed: string): Operation {
    return {
        type: 'create',
        signature: {
            signed,
            hash: h(hashChar),
            value: `sig-${hashChar}`,
        },
    };
}

function makeOpFromHash(hash: string, signed: string): Operation {
    return {
        type: 'create',
        signature: {
            signed,
            hash,
            value: `sig-${hash.slice(0, 8)}`,
        },
    };
}

async function seedStore(
    store: InMemoryOperationSyncStore,
    records: Array<{ id: string; ts: number; op: Operation }>
): Promise<void> {
    await store.start();
    await store.reset();
    await store.upsertMany(records.map(item => ({
        id: item.id,
        signedTs: item.ts,
        operation: item.op,
    })));
}

async function seedNumericRange(
    store: InMemoryOperationSyncStore,
    start: number,
    endExclusive: number,
    baseTs: number,
): Promise<void> {
    const records = [];
    for (let i = start; i < endExclusive; i++) {
        const id = idFromNum(i);
        records.push({
            id,
            ts: baseTs + i,
            op: makeOpFromHash(id, toISOFromEpochSeconds(baseTs + i)),
        });
    }
    await seedStore(store, records);
}

describe('NegentropyAdapter', () => {
    it('returns null window stats and snapshot before any rebuilds', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, []);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        expect(adapter.getLastWindowStats()).toBeNull();
        expect(adapter.getCurrentSnapshot()).toBeNull();
    });

    it('loads and builds from store', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, [
            // eslint-disable-next-line sonarjs/no-duplicate-string
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
            // eslint-disable-next-line sonarjs/no-duplicate-string
            { id: h('b'), ts: 2000, op: makeOp('b', '2026-02-09T11:00:00.000Z') },
        ]);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
        });

        const stats = adapter.getStats();
        expect(stats.loaded).toBe(2);
        expect(stats.skipped).toBe(0);
        expect(stats.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('builds from sorted keys without loading full records', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, [
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
        ]);
        const iterateSortedKeys = store.iterateSortedKeys.bind(store);
        let keyReads = 0;

        store.iterateSortedKeys = async options => {
            keyReads += 1;
            return iterateSortedKeys(options);
        };
        store.getByIds = async () => {
            throw new Error('full records must not be loaded');
        };

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
        });

        expect(adapter.getStats().loaded).toBe(1);
        expect(keyReads).toBeGreaterThanOrEqual(2);
    });

    it('uses constructor defaults when optional settings are omitted', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, [
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
        ]);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
        });

        expect(adapter.getStats().frameSizeLimit).toBe(MAX_NEGENTROPY_FRAME_BYTES);
    });

    it('sets wantUint8ArrayOutput on the underlying negentropy instance', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, [
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
        ]);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
        });

        const snapshot = adapter.getCurrentSnapshot();
        expect(snapshot).not.toBeNull();
        const engine = adapter.createEngineForSnapshot(snapshot!);

        expect(engine.getInstance().wantUint8ArrayOutput).toBe(true);
    });

    it('reconciles two stores and reports have/need ids', async () => {
        const storeA = new InMemoryOperationSyncStore();
        const storeB = new InMemoryOperationSyncStore();

        await seedStore(storeA, [
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
            { id: h('b'), ts: 2000, op: makeOp('b', '2026-02-09T11:00:00.000Z') },
            // eslint-disable-next-line sonarjs/no-duplicate-string
            { id: h('c'), ts: 3000, op: makeOp('c', '2026-02-09T12:00:00.000Z') },
        ]);

        await seedStore(storeB, [
            { id: h('b'), ts: 2000, op: makeOp('b', '2026-02-09T11:00:00.000Z') },
            { id: h('c'), ts: 3000, op: makeOp('c', '2026-02-09T12:00:00.000Z') },
            { id: h('d'), ts: 4000, op: makeOp('d', '2026-02-09T13:00:00.000Z') },
        ]);

        const adapterA = await NegentropyAdapter.create({
            syncStore: storeA,
            frameSizeLimit: 0,
        });
        const adapterB = await NegentropyAdapter.create({
            syncStore: storeB,
            frameSizeLimit: 0,
        });

        let msg: Uint8Array | null = await adapterA.initiate();
        const have = new Set<string>();
        const need = new Set<string>();

        for (let i = 0; i < 20 && msg !== null; i++) {
            const response = await adapterB.respond(msg);
            if (response === null) {
                break;
            }
            const round = await adapterA.reconcile(response);

            for (const id of round.haveIds) {
                have.add(typeof id === 'string' ? id : Buffer.from(id).toString('hex'));
            }
            for (const id of round.needIds) {
                need.add(typeof id === 'string' ? id : Buffer.from(id).toString('hex'));
            }

            msg = round.nextMsg;
        }

        expect(have.has(h('a'))).toBe(true);
        expect(need.has(h('d'))).toBe(true);
    });

    it('throws when frameSizeLimit is invalid', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, []);

        await expect(() => NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 1024,
        })).rejects.toThrow('frameSizeLimit');
    });

    it('rejects an invalid iteration limit', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, []);

        await expect(() => NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
            iterateLimit: 0,
        })).rejects.toThrow('iterateLimit');
    });

    it('throws if initiate/reconcile called before adapter has been built', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, []);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        await expect(adapter.initiate()).rejects.toThrow('not initialized');
        await expect(adapter.reconcile(Buffer.from('msg'))).rejects.toThrow('not initialized');
    });

    it('skips invalid sync rows when rebuilding a window', async () => {
        const validId = h('a');
        const validTs = toEpochSeconds('2026-02-13T00:00:00.000Z');
        const rows: SyncStoreCursor[] = [
            { id: 'invalid-id', ts: validTs },
            { id: validId, ts: Number.NaN },
            { id: validId, ts: validTs },
        ];

        const stubStore: OperationSyncStore = {
            start: async () => undefined,
            stop: async () => undefined,
            reset: async () => undefined,
            deleteBySyncOrder: async () => 0,
            upsertMany: async () => ({ inserted: 0, updated: 0 }),
            applySyncPage: async () => ({ inserted: 0, updated: 0, deleted: 0 }),
            loadSyncState: async () => null,
            loadSyncStateByPrefix: async () => [],
            saveSyncState: async () => undefined,
            getByIds: async () => [],
            has: async () => false,
            count: async () => rows.length,
            countOrdered: async () => 0,
            getLatestSignedTimestamp: async () => validTs,
            iterateSortedKeys: async (options: SyncStoreListOptions = {}) => {
                if (options.after) {
                    return [];
                }
                return rows;
            },
            iterateOrdered: async () => [],
        };

        const adapter = await NegentropyAdapter.create({
            syncStore: stubStore,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        const stats = await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: Number.MIN_SAFE_INTEGER,
            toTs: Number.MAX_SAFE_INTEGER,
            maxRecords: 100,
            order: 0,
        });

        expect(stats.loaded).toBe(1);
        expect(stats.skipped).toBe(2);
    });

    it('caps records per window and emits window stats', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, [
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
            { id: h('b'), ts: 2000, op: makeOp('b', '2026-02-09T11:00:00.000Z') },
            { id: h('c'), ts: 3000, op: makeOp('c', '2026-02-09T12:00:00.000Z') },
        ]);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        const stats = await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: 0,
            toTs: 5000,
            maxRecords: 2,
            order: 0,
        });

        expect(stats.loaded).toBe(2);
        expect(stats.skipped).toBe(0);
        expect(stats.cappedByRecords).toBe(true);
        expect(stats.windowName).toBe('history_paged');
    });

    it('does not let skipped rows consume capped window capacity', async () => {
        const rows: SyncStoreCursor[] = [
            { id: 'not-a-sync-id', ts: 1000 },
            { id: h('b'), ts: 2000 },
            { id: h('c'), ts: Number.NaN },
            { id: h('d'), ts: 4000 },
            { id: h('e'), ts: 5000 },
        ];

        const stubStore: OperationSyncStore = {
            async start() {},
            async stop() {},
            async reset() {},
            async deleteBySyncOrder() { return 0; },
            async upsertMany() { return { inserted: 0, updated: 0 }; },
            async applySyncPage() { return { inserted: 0, updated: 0, deleted: 0 }; },
            async loadSyncState() { return null; },
            async loadSyncStateByPrefix() { return []; },
            async saveSyncState() {},
            async getByIds() { return []; },
            async has() { return false; },
            async count() { return rows.length; },
            async countOrdered() { return 0; },
            async getLatestSignedTimestamp() { return 5000; },
            async iterateSortedKeys(options: SyncStoreListOptions = {}) {
                if (options.after) {
                    return [];
                }
                return rows;
            },
            async iterateOrdered() { return []; },
        };

        const adapter = await NegentropyAdapter.create({
            syncStore: stubStore,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        const stats = await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: 0,
            toTs: 6000,
            maxRecords: 2,
            order: 0,
        });

        expect(stats.loaded).toBe(2);
        expect(stats.skipped).toBe(2);
        expect(stats.cappedByRecords).toBe(true);
        expect(stats.lastCursor).toStrictEqual({ ts: 4000, id: h('d') });
    });

    it('supports cursor-based pagination for capped windows', async () => {
        const store = new InMemoryOperationSyncStore();
        const baseTs = toEpochSeconds('2026-02-09T00:00:00.000Z');
        await seedNumericRange(store, 0, 5, baseTs);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        const first = await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: baseTs,
            toTs: baseTs + 10,
            maxRecords: 2,
            order: 0,
        });

        expect(first.loaded).toBe(2);
        expect(first.cappedByRecords).toBe(true);
        expect(first.lastCursor).toStrictEqual({ ts: baseTs + 1, id: idFromNum(1) });

        const second = await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: baseTs,
            toTs: baseTs + 10,
            maxRecords: 2,
            order: 1,
            after: first.lastCursor ?? undefined,
        });

        expect(second.loaded).toBe(2);
        expect(second.cappedByRecords).toBe(true);
        expect(second.lastCursor).toStrictEqual({ ts: baseTs + 3, id: idFromNum(3) });

        const third = await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: baseTs,
            toTs: baseTs + 10,
            maxRecords: 2,
            order: 2,
            after: second.lastCursor ?? undefined,
        });

        expect(third.loaded).toBe(1);
        expect(third.cappedByRecords).toBe(false);
        expect(third.lastCursor).toStrictEqual({ ts: baseTs + 4, id: idFromNum(4) });
    });

    it('keeps a window engine stable when another snapshot is built on the same adapter', async () => {
        const storeA = new InMemoryOperationSyncStore();
        const storeB = new InMemoryOperationSyncStore();
        const baseTs = toEpochSeconds('2026-02-09T00:00:00.000Z');
        await seedNumericRange(storeA, 0, 3, baseTs);
        await seedNumericRange(storeB, 0, 3, baseTs);

        const adapterA = await NegentropyAdapter.create({
            syncStore: storeA,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });
        const adapterB = await NegentropyAdapter.create({
            syncStore: storeB,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        const windowA = {
            name: 'history_paged',
            fromTs: baseTs,
            toTs: baseTs + 10,
            maxRecords: 10,
            order: 0,
        } as const;
        const windowB = {
            name: 'history_paged',
            fromTs: baseTs + 1,
            toTs: baseTs + 10,
            maxRecords: 10,
            order: 1,
        } as const;

        const localSnapshot = await adapterA.buildSnapshotForWindow(windowA);
        const remoteSnapshot = await adapterB.buildSnapshotForWindow(windowA);
        const localEngine = adapterA.createEngineForSnapshot(localSnapshot);
        const remoteEngine = adapterB.createEngineForSnapshot(remoteSnapshot);

        const firstMsg = await localEngine.initiate();
        const response = await remoteEngine.respond(firstMsg);
        expect(response).not.toBeNull();

        const otherSnapshot = await adapterA.buildSnapshotForWindow(windowB);
        const otherEngine = adapterA.createEngineForSnapshot(otherSnapshot);
        await expect(otherEngine.initiate()).resolves.not.toBeNull();

        const round = await localEngine.reconcile(response!);
        expect(round.nextMsg).toBeNull();
        expect(round.haveIds).toHaveLength(0);
        expect(round.needIds).toHaveLength(0);
    });

    it('supports interleaved engines for different windows on the same adapter', async () => {
        const storeA = new InMemoryOperationSyncStore();
        const storeB = new InMemoryOperationSyncStore();
        const baseTs = toEpochSeconds('2026-02-09T00:00:00.000Z');
        await seedNumericRange(storeA, 0, 4, baseTs);
        await seedNumericRange(storeB, 0, 4, baseTs);

        const adapterA = await NegentropyAdapter.create({
            syncStore: storeA,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });
        const adapterB = await NegentropyAdapter.create({
            syncStore: storeB,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        const windowA = {
            name: 'history_paged',
            fromTs: baseTs,
            toTs: baseTs + 10,
            maxRecords: 10,
            order: 0,
        } as const;
        const windowB = {
            name: 'history_paged',
            fromTs: baseTs + 1,
            toTs: baseTs + 10,
            maxRecords: 10,
            order: 1,
        } as const;

        const localSnapshotA = await adapterA.buildSnapshotForWindow(windowA);
        const localSnapshotB = await adapterA.buildSnapshotForWindow(windowB);
        const remoteSnapshotA = await adapterB.buildSnapshotForWindow(windowA);
        const remoteSnapshotB = await adapterB.buildSnapshotForWindow(windowB);

        const localEngineA = adapterA.createEngineForSnapshot(localSnapshotA);
        const localEngineB = adapterA.createEngineForSnapshot(localSnapshotB);
        const remoteEngineA = adapterB.createEngineForSnapshot(remoteSnapshotA);
        const remoteEngineB = adapterB.createEngineForSnapshot(remoteSnapshotB);

        const firstMsgA = await localEngineA.initiate();
        const firstMsgB = await localEngineB.initiate();

        const responseB = await remoteEngineB.respond(firstMsgB);
        const responseA = await remoteEngineA.respond(firstMsgA);

        expect(responseA).not.toBeNull();
        expect(responseB).not.toBeNull();

        const roundB = await localEngineB.reconcile(responseB!);
        const roundA = await localEngineA.reconcile(responseA!);

        expect(roundA.nextMsg).toBeNull();
        expect(roundA.haveIds).toHaveLength(0);
        expect(roundA.needIds).toHaveLength(0);
        expect(roundB.nextMsg).toBeNull();
        expect(roundB.haveIds).toHaveLength(0);
        expect(roundB.needIds).toHaveLength(0);
    });

    it('returns cloned last-window stats snapshots after a rebuild', async () => {
        const store = new InMemoryOperationSyncStore();
        await seedStore(store, [
            { id: h('a'), ts: 1000, op: makeOp('a', '2026-02-09T10:00:00.000Z') },
        ]);

        const adapter = await NegentropyAdapter.create({
            syncStore: store,
            frameSizeLimit: 0,
            deferInitialBuild: true,
        });

        await adapter.rebuildForWindow({
            name: 'history_paged',
            fromTs: 0,
            toTs: 2000,
            maxRecords: 10,
            order: 0,
        });

        const snapshotA = adapter.getLastWindowStats();
        expect(snapshotA).not.toBeNull();
        snapshotA!.windowName = 'mutated';

        const snapshotB = adapter.getLastWindowStats();
        expect(snapshotB).not.toBeNull();
        expect(snapshotB!.windowName).toBe('history_paged');
    });
});
