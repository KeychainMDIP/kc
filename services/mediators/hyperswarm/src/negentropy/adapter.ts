import { createRequire } from 'module';
import { childLogger } from '@mdip/common/logger';
import type { SyncStoreCursor } from '../db/types.js';
import type { OperationSyncStore } from '../db/types.js';
import { MAX_NEGENTROPY_FRAME_BYTES } from '../protocol-limits.js';
import {
    cloneCursor,
    cloneWindow,
    cloneWindowStats,
} from './windows.js';

const log = childLogger({ service: 'hyperswarm-negentropy-adapter' });

const MIN_FRAME_SIZE_LIMIT = 4096;
const DEFAULT_ITERATE_LIMIT = 1000;
const require = createRequire(import.meta.url);

type NegentropyFrameValue = Uint8Array;
type NegentropyFrameMessage = NegentropyFrameValue | null;
type NegentropyIdValue = string | Uint8Array;
type NegentropyFrameList = Array<NegentropyIdValue>;
type NegentropyStorageValue = string | Uint8Array | Buffer;

interface NegentropyInstance {
    wantUint8ArrayOutput?: boolean;
    initiate(): Promise<NegentropyFrameValue>;
    reconcile(
        msg: NegentropyFrameValue
    ): Promise<[NegentropyFrameValue | null, NegentropyFrameList, NegentropyFrameList]>;
}

interface NegentropyStorageVectorInstance {
    insert(timestamp: number, id: NegentropyStorageValue): void;
    seal(): void;
}

interface NegentropyModule {
    Negentropy: new (storage: NegentropyStorageVectorInstance, frameSizeLimit?: number) => NegentropyInstance;
    NegentropyStorageVector: new () => NegentropyStorageVectorInstance;
}

export interface NegentropyAdapterOptions {
    syncStore: OperationSyncStore;
    frameSizeLimit?: number;
    iterateLimit?: number;
    deferInitialBuild?: boolean;
}

export interface ReconciliationWindow {
    name: string;
    fromTs: number;
    toTs: number;
    maxRecords: number;
    order: number;
    after?: SyncStoreCursor;
}

export interface NegentropyReconcileResult {
    nextMsg: NegentropyFrameMessage;
    haveIds: NegentropyFrameList;
    needIds: NegentropyFrameList;
}

export interface NegentropyAdapterStats {
    loaded: number;
    skipped: number;
    durationMs: number;
    frameSizeLimit: number;
}

export interface NegentropyWindowStats extends NegentropyAdapterStats {
    windowName: string;
    fromTs: number;
    toTs: number;
    rounds: number;
    completed: boolean;
    cappedByRecords: boolean;
    cappedByRounds: boolean;
    lastCursor: SyncStoreCursor | null;
}

export interface NegentropyWindowSnapshot {
    window: ReconciliationWindow;
    stats: NegentropyWindowStats;
    storage: NegentropyStorageVectorInstance;
}

export class NegentropyWindowEngine {
    private readonly ne: NegentropyInstance;

    constructor(
        mod: NegentropyModule,
        snapshot: NegentropyWindowSnapshot,
        frameSizeLimit: number,
    ) {
        this.ne = new mod.Negentropy(snapshot.storage, frameSizeLimit);
        this.ne.wantUint8ArrayOutput = true;
    }

    getInstance(): NegentropyInstance {
        return this.ne;
    }

    async initiate(): Promise<NegentropyFrameValue> {
        return this.ne.initiate();
    }

    async reconcile(msg: NegentropyFrameValue): Promise<NegentropyReconcileResult> {
        const [nextMsg, haveIds, needIds] = await this.ne.reconcile(msg);
        return { nextMsg, haveIds, needIds };
    }

    async respond(msg: NegentropyFrameValue): Promise<NegentropyFrameValue | null> {
        const result = await this.reconcile(msg);
        return result.nextMsg;
    }
}

export default class NegentropyAdapter {
    private readonly syncStore: OperationSyncStore;
    private readonly frameSizeLimit: number;
    private readonly iterateLimit: number;
    private readonly mod: NegentropyModule;
    private currentSnapshot: NegentropyWindowSnapshot | null = null;
    private currentEngine: NegentropyWindowEngine | null = null;
    private stats: NegentropyAdapterStats = {
        loaded: 0,
        skipped: 0,
        durationMs: 0,
        frameSizeLimit: 0,
    };
    private lastWindowStats: NegentropyWindowStats | null = null;

    static async create(options: NegentropyAdapterOptions): Promise<NegentropyAdapter> {
        const adapter = new NegentropyAdapter(options);
        if (!options.deferInitialBuild) {
            await adapter.rebuildFromStore();
        }
        return adapter;
    }

    constructor(options: NegentropyAdapterOptions) {
        this.syncStore = options.syncStore;
        this.frameSizeLimit = options.frameSizeLimit ?? MAX_NEGENTROPY_FRAME_BYTES;
        this.iterateLimit = options.iterateLimit ?? DEFAULT_ITERATE_LIMIT;
        this.mod = loadNegentropyModule();

        if (this.frameSizeLimit !== 0 && this.frameSizeLimit < MIN_FRAME_SIZE_LIMIT) {
            throw new Error(`negentropy frameSizeLimit must be 0 or >= ${MIN_FRAME_SIZE_LIMIT}`);
        }

        assertPositiveInteger(this.iterateLimit, 'iterateLimit');
    }

    async rebuildFromStore(): Promise<NegentropyAdapterStats> {
        const snapshot = await this.buildWindowSnapshot({
            name: 'full_history',
            fromTs: Number.MIN_SAFE_INTEGER,
            toTs: Number.MAX_SAFE_INTEGER,
            maxRecords: Number.MAX_SAFE_INTEGER,
            order: 0,
        });
        this.useSnapshot(snapshot);

        const stats = snapshot.stats;

        return {
            loaded: stats.loaded,
            skipped: stats.skipped,
            durationMs: stats.durationMs,
            frameSizeLimit: stats.frameSizeLimit,
        };
    }

    async rebuildForWindow(window: ReconciliationWindow): Promise<NegentropyWindowStats> {
        const snapshot = await this.buildWindowSnapshot(window);
        this.useSnapshot(snapshot);
        return cloneWindowStats(snapshot.stats);
    }

    async buildSnapshotForWindow(window: ReconciliationWindow): Promise<NegentropyWindowSnapshot> {
        return this.buildWindowSnapshot(window);
    }

    createEngineForSnapshot(snapshot: NegentropyWindowSnapshot): NegentropyWindowEngine {
        return new NegentropyWindowEngine(
            this.mod,
            snapshot,
            this.frameSizeLimit,
        );
    }

    getCurrentSnapshot(): NegentropyWindowSnapshot | null {
        if (!this.currentSnapshot) {
            return null;
        }

        return {
            window: cloneWindow(this.currentSnapshot.window),
            stats: cloneWindowStats(this.currentSnapshot.stats),
            storage: this.currentSnapshot.storage,
        };
    }

    useSnapshot(snapshot: NegentropyWindowSnapshot): NegentropyWindowEngine {
        this.currentSnapshot = {
            window: cloneWindow(snapshot.window),
            stats: cloneWindowStats(snapshot.stats),
            storage: snapshot.storage,
        };
        this.currentEngine = this.createEngineForSnapshot(snapshot);
        this.stats = {
            loaded: snapshot.stats.loaded,
            skipped: snapshot.stats.skipped,
            durationMs: snapshot.stats.durationMs,
            frameSizeLimit: snapshot.stats.frameSizeLimit,
        };
        this.lastWindowStats = cloneWindowStats(snapshot.stats);
        return this.currentEngine;
    }

    getStats(): NegentropyAdapterStats {
        return { ...this.stats };
    }

    getLastWindowStats(): NegentropyWindowStats | null {
        return this.lastWindowStats
            ? cloneWindowStats(this.lastWindowStats)
            : null;
    }

    async initiate(): Promise<Uint8Array> {
        if (!this.currentEngine) {
            throw new Error('negentropy adapter not initialized');
        }
        return this.currentEngine.initiate();
    }

    async reconcile(msg: Uint8Array): Promise<NegentropyReconcileResult> {
        if (!this.currentEngine) {
            throw new Error('negentropy adapter not initialized');
        }
        return this.currentEngine.reconcile(msg);
    }

    async respond(msg: Uint8Array): Promise<Uint8Array | null> {
        const result = await this.reconcile(msg);
        return result.nextMsg;
    }

    private async buildWindowSnapshot(window: ReconciliationWindow): Promise<NegentropyWindowSnapshot> {
        const startedAt = Date.now();
        const storage = new this.mod.NegentropyStorageVector();

        let loaded = 0;
        let skipped = 0;
        let processed = 0;
        let cappedByRecords = false;
        let after = cloneCursor(window.after) ?? undefined;
        let lastCursor = cloneCursor(window.after);

        while (true) {
            const rows = await this.syncStore.iterateSortedKeys({
                after,
                limit: this.iterateLimit,
                fromTs: window.fromTs,
                toTs: window.toTs,
            });

            if (rows.length === 0) {
                break;
            }

            for (const row of rows) {
                if (processed >= window.maxRecords) {
                    cappedByRecords = true;
                    break;
                }

                if (!isValidSyncId(row.id) || !Number.isFinite(row.ts)) {
                    skipped += 1;
                    continue;
                }

                processed += 1;
                lastCursor = cloneCursor({ ts: row.ts, id: row.id });
                storage.insert(row.ts, row.id);
                loaded += 1;
            }

            const last = rows[rows.length - 1];
            after = { ts: last.ts, id: last.id };

            if (cappedByRecords) {
                break;
            }
        }

        storage.seal();

        const durationMs = Date.now() - startedAt;
        const stats: NegentropyAdapterStats = {
            loaded,
            skipped,
            durationMs,
            frameSizeLimit: this.frameSizeLimit,
        };

        const windowStats: NegentropyWindowStats = {
            ...stats,
            windowName: window.name,
            fromTs: window.fromTs,
            toTs: window.toTs,
            rounds: 0,
            completed: true,
            cappedByRecords,
            cappedByRounds: false,
            lastCursor,
        };

        (log as any).debug?.(
            {
                windowName: window.name,
                fromTs: window.fromTs,
                toTs: window.toTs,
                loaded,
                skipped,
                durationMs,
                cappedByRecords,
                frameSizeLimit: this.frameSizeLimit,
            },
            'negentropy adapter rebuilt'
        );

        return {
            window: cloneWindow(window),
            stats: cloneWindowStats(windowStats),
            storage,
        };
    }
}

function isValidSyncId(id: string): boolean {
    return typeof id === 'string' && /^[a-f0-9]{64}$/i.test(id);
}

function assertPositiveInteger(value: number, name: string): void {
    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive integer`);
    }
}

function loadNegentropyModule(): NegentropyModule {
    const cjs = require('./Negentropy.cjs');
    const Negentropy = cjs?.Negentropy;
    const NegentropyStorageVector = cjs?.NegentropyStorageVector;

    if (typeof Negentropy !== 'function' || typeof NegentropyStorageVector !== 'function') {
        throw new Error('Invalid local negentropy module exports');
    }

    return { Negentropy, NegentropyStorageVector };
}
