import { jest } from '@jest/globals';
import DIDsDbMemory from '../../services/search-server/src/db/json-memory.ts';
import { INDEX_SYNC_STATE_KEYS } from '../../services/search-server/src/DidIndexer.ts';
import {
    getSearchStatus,
    parseNonNegativeInteger,
    parseOptionalBoolean,
    parseOptionalPositiveInteger,
    rateLimitWindowUnits,
    resolveRequestDidPrefix,
    shouldSkipRateLimitPath,
} from '../../services/search-server/src/index-helpers.ts';

describe('Search Server request DID prefix scope', () => {
    const allowed = ['did:test', 'did:mdip'];

    it('falls back to the configured scope when no prefix is requested', () => {
        expect(resolveRequestDidPrefix(undefined, 'did:mdip', allowed)).toBe('did:mdip');
        expect(resolveRequestDidPrefix(undefined, undefined, allowed)).toBeUndefined();
        expect(resolveRequestDidPrefix(undefined, undefined, [])).toBeUndefined();
    });

    it('returns an allowlisted prefix regardless of the configured scope', () => {
        expect(resolveRequestDidPrefix('did:test', undefined, allowed)).toBe('did:test');
        expect(resolveRequestDidPrefix('did:test', 'did:mdip', allowed)).toBe('did:test');
    });

    it('accepts the configured scope without an allowlist entry', () => {
        expect(resolveRequestDidPrefix('did:mdip', 'did:mdip', [])).toBe('did:mdip');
    });

    it('rejects prefixes outside the allowlist, repeated values and the disabled feature', () => {
        expect(() => resolveRequestDidPrefix('did:arbitrary', undefined, allowed))
            .toThrow('didPrefix must be one of: did:test, did:mdip');
        expect(() => resolveRequestDidPrefix(['did:test', 'did:mdip'], undefined, allowed)).toThrow();
        expect(() => resolveRequestDidPrefix('', undefined, allowed)).toThrow();
        expect(() => resolveRequestDidPrefix('did:test', 'did:mdip', []))
            .toThrow('didPrefix must be one of: none (per-request scope disabled)');
    });
});

describe('Search Server request helpers', () => {
    it('defines the configured time units', () => {
        expect(rateLimitWindowUnits).toEqual({ second: 1000, minute: 60_000, hour: 3_600_000 });
    });

    it('skips exact paths and descendants, not similarly named paths', () => {
        const skip = ['/api/v1/status'];
        expect(shouldSkipRateLimitPath({ originalUrl: '/api/v1/status?detail=true' } as never, skip)).toBe(true);
        expect(shouldSkipRateLimitPath({ originalUrl: '/api/v1/status/live' } as never, skip)).toBe(true);
        expect(shouldSkipRateLimitPath({ originalUrl: '/api/v1/status-other' } as never, skip)).toBe(false);
    });

    it('parses existing optional query values and applies their documented defaults', () => {
        expect(parseNonNegativeInteger('12', 50)).toBe(12);
        expect(parseNonNegativeInteger('0', 50)).toBe(0);
        for (const value of [undefined, '-1', 'bad']) {
            expect(parseNonNegativeInteger(value, 50)).toBe(50);
        }
        expect(parseOptionalBoolean(' TRUE ')).toBe(true);
        expect(parseOptionalBoolean(' false ')).toBe(false);
        expect(parseOptionalBoolean('bad')).toBeUndefined();
        expect(parseOptionalBoolean(undefined)).toBeUndefined();
        expect(parseOptionalPositiveInteger(undefined, 'versionSequence')).toBeUndefined();
        expect(parseOptionalPositiveInteger('3', 'versionSequence')).toBe(3);
        for (const value of ['0', '-1', 'bad']) {
            expect(() => parseOptionalPositiveInteger(value, 'versionSequence'))
                .toThrow('versionSequence must be a positive integer');
        }
    });

    it('reports empty and populated synchronization state without modifying it', async () => {
        const db = new DIDsDbMemory();
        expect(await getSearchStatus(db, 'memory')).toMatchObject({
            ready: true,
            db: 'memory',
            role: 'writer',
            sync: {
                snapshotComplete: false,
                snapshotCursor: null,
                snapshotCheckpointCursor: null,
                changesCursor: null,
                lastSyncStartedAt: null,
                lastSyncCompletedAt: null,
                lastSyncError: null,
                lastSyncMode: null,
                lastPagesProcessed: 0,
                lastDidsChanged: 0,
                lastBlocksStored: 0,
            },
            metrics: { lastRebuiltAt: null, lastError: null },
        });
        const state = {
            snapshotComplete: 'true', snapshotCursor: 'page', snapshotCheckpointCursor: '42', changesCursor: '43',
            lastSyncStartedAt: '2026-09-18T10:00:00Z', lastSyncCompletedAt: '2026-09-18T10:00:01Z',
            lastSyncError: 'retry later', lastSyncMode: 'changes', lastPagesProcessed: '2', lastDidsChanged: '3',
            lastBlocksStored: '4', metricsLastRebuiltAt: '2026-09-18T10:00:02Z', metricsLastError: 'metrics error',
        };
        for (const [name, value] of Object.entries(state)) {
            await db.saveSyncState(INDEX_SYNC_STATE_KEYS[name as keyof typeof state], value);
        }
        const { metricsLastRebuiltAt, metricsLastError, ...sync } = state;
        expect(await getSearchStatus(db, 'memory')).toMatchObject({
            ready: true,
            db: 'memory',
            role: 'writer',
            sync: { ...sync, snapshotComplete: true, lastPagesProcessed: 2, lastDidsChanged: 3, lastBlocksStored: 4 },
            metrics: { lastRebuiltAt: metricsLastRebuiltAt, lastError: metricsLastError },
        });
        expect(await db.loadSyncState(INDEX_SYNC_STATE_KEYS.changesCursor)).toBe('43');
    });

    it('propagates status storage failures rather than reporting success', async () => {
        const db = new DIDsDbMemory();
        jest.spyOn(db, 'getStats').mockRejectedValue(new Error('database unavailable'));
        await expect(getSearchStatus(db, 'memory')).rejects.toThrow('database unavailable');
    });
});
