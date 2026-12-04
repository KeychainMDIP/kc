import { EventEmitter } from 'events';
import { Server } from 'http';
import { BlockList } from 'net';
import { jest } from '@jest/globals';
import type { GatekeeperDb, IndexExportResponse } from '@mdip/gatekeeper/types';

/* eslint-disable sonarjs/no-hardcoded-ip */

const mockLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

jest.unstable_mockModule('@mdip/common/logger', () => ({
    childLogger: jest.fn(() => mockLogger),
}));

let helpers: typeof import('../../services/gatekeeper/server/src/helpers.ts');

beforeAll(async () => {
    helpers = await import('../../services/gatekeeper/server/src/helpers.ts');
});

beforeEach(() => {
    jest.clearAllMocks();
});

function createResponse(statusCode: number, contentLength?: number | string): EventEmitter & {
    statusCode: number;
    getHeader: jest.Mock;
} {
    const response = new EventEmitter() as EventEmitter & {
        statusCode: number;
        getHeader: jest.Mock;
    };

    response.statusCode = statusCode;
    response.getHeader = jest.fn(() => contentLength);

    return response;
}

describe('gatekeeper server helpers', () => {
    const expirationPass = {
        epoch: 'test-epoch', cutoff: 1000, dueComplete: false, jobsComplete: false,
    };

    it('drains expiration pages and retains their bounded work totals', async () => {
        const collectExpiredDIDs = jest.fn<() => Promise<import('@mdip/gatekeeper/types').CollectExpiredDIDsResult>>()
            .mockResolvedValueOnce({ examined: 100, expired: 90, deferred: 10, hasMore: true, continuation: expirationPass })
            .mockResolvedValueOnce({ examined: 3, expired: 2, deferred: 1, hasMore: false });
        await expect(helpers.runExpirationCleanup({ collectExpiredDIDs }, () => false)).resolves.toEqual({
            examined: 103, expired: 92, deferred: 11, hasMore: false, continuation: undefined,
        });
        expect(collectExpiredDIDs).toHaveBeenNthCalledWith(2, { limit: 100, continuation: expirationPass });
    });

    it('bounds a scheduled expiration run and resumes its saved continuation', async () => {
        const collectExpiredDIDs = jest.fn<() => Promise<import('@mdip/gatekeeper/types').CollectExpiredDIDsResult>>()
            .mockResolvedValue({ examined: 100, expired: 1, deferred: 0, hasMore: true, continuation: expirationPass });
        const result = await helpers.runExpirationCleanup({ collectExpiredDIDs }, () => false, expirationPass);
        expect(collectExpiredDIDs).toHaveBeenCalledTimes(50);
        expect(result).toEqual({ examined: 5000, expired: 50, deferred: 0, hasMore: true, continuation: expirationPass });
    });

    it('stops expiration collection between pages during shutdown', async () => {
        let stopping = false;
        const collectExpiredDIDs = jest.fn(async () => {
            stopping = true;
            return { examined: 1, expired: 1, deferred: 0, hasMore: true, continuation: expirationPass };
        });
        await expect(helpers.runExpirationCleanup({ collectExpiredDIDs }, () => stopping)).resolves.toMatchObject({
            examined: 1, expired: 1, hasMore: true, continuation: expirationPass,
        });
        expect(collectExpiredDIDs).toHaveBeenCalledTimes(1);
        await helpers.runExpirationCleanup({ collectExpiredDIDs }, () => true, expirationPass);
        expect(collectExpiredDIDs).toHaveBeenCalledTimes(1);
    });

    it('preserves the error cause and already completed expiration work', async () => {
        const failure = new Error('database unavailable');
        const collectExpiredDIDs = jest.fn<() => Promise<import('@mdip/gatekeeper/types').CollectExpiredDIDsResult>>()
            .mockResolvedValueOnce({ examined: 1, expired: 1, deferred: 0, hasMore: true, continuation: expirationPass })
            .mockRejectedValueOnce(failure);
        await expect(helpers.runExpirationCleanup({ collectExpiredDIDs }, () => false)).rejects.toMatchObject({
            cause: failure, progress: { examined: 1, expired: 1, hasMore: true, continuation: expirationPass },
        });
    });

    it('restarts a reset-invalidated expiration pass once from fresh state', async () => {
        const reset = new Error('Expiration pass invalidated by database reset');
        let calls = 0;
        const collectExpiredDIDs = jest.fn(async () => {
            calls += 1;
            if (calls < 50) {
                return { examined: 1, expired: 1, deferred: 0, hasMore: true, continuation: expirationPass };
            }
            if (calls === 50) {
                throw new Error('Expiration collection interrupted', { cause: reset });
            }
            return { examined: 2, expired: 1, deferred: 1, hasMore: false };
        });

        await expect(helpers.runExpirationCleanup({ collectExpiredDIDs }, () => false, expirationPass))
            .resolves.toEqual({ examined: 2, expired: 1, deferred: 1, hasMore: false, continuation: undefined });
        expect(collectExpiredDIDs).toHaveBeenNthCalledWith(51, { limit: 100, continuation: undefined });
    });

    it('does not loop when a restarted expiration pass is reset again', async () => {
        const reset = new Error('Expiration pass invalidated by database reset');
        const collectExpiredDIDs = jest.fn(async () => { throw reset; });

        await expect(helpers.runExpirationCleanup({ collectExpiredDIDs }, () => false, expirationPass))
            .rejects.toMatchObject({ cause: reset });
        expect(collectExpiredDIDs).toHaveBeenCalledTimes(2);
    });

    it('rejects a non-progressing collector response instead of looping', async () => {
        const collectExpiredDIDs = jest.fn(async () => ({ examined: 0, expired: 0, deferred: 1, hasMore: true }));
        await expect(helpers.runExpirationCleanup({ collectExpiredDIDs }, () => false)).rejects.toThrow('Expiration cleanup failed');
        expect(collectExpiredDIDs).toHaveBeenCalledTimes(1);
    });

    it('logs successful, client error, and server error requests', () => {
        const req = { method: 'GET', originalUrl: '/ready' };
        const next = jest.fn();
        const ok = createResponse(200, 42);
        const missing = createResponse(404, '19');
        const failed = createResponse(500);

        helpers.logRequest(req as never, ok as never, next);
        helpers.logRequest(req as never, missing as never, next);
        helpers.logRequest(req as never, failed as never, next);

        ok.emit('finish');
        missing.emit('finish');
        failed.emit('finish');

        expect(next).toHaveBeenCalledTimes(3);
        expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('GET /ready 200'));
        expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining(' - 42'));
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('GET /ready 404'));
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(' - 19'));
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('GET /ready 500'));
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining(' - -'));
    });

    it('normalizes and classifies IP addresses', () => {
        expect(helpers.normalizeIp('::1')).toBe('127.0.0.1');
        expect(helpers.normalizeIp('::ffff:192.168.1.10')).toBe('192.168.1.10');
        expect(helpers.normalizeIp('fe80::1%eth0')).toBe('fe80::1');
        expect(helpers.detectIpFamily('127.0.0.1')).toBe('ipv4');
        expect(helpers.detectIpFamily('2001:db8::1')).toBe('ipv6');
        expect(helpers.detectIpFamily('not-an-ip')).toBeNull();
    });

    it('builds a whitelist block list and checks request candidates', () => {
        const blockList = helpers.createWhitelistBlockList([
            '127.0.0.1',
            '192.168.0.0/16',
            '2001:db8::/32',
            'not-an-ip',
            '10.0.0.0/not-a-prefix',
            '10.0.0.0/99',
        ]);

        expect(helpers.isRateLimitWhitelistedRequest({
            ip: '127.0.0.1',
            socket: {},
        } as never, blockList)).toBe(true);
        expect(helpers.isRateLimitWhitelistedRequest({
            ip: '',
            socket: { remoteAddress: '::ffff:192.168.1.10' },
        } as never, blockList)).toBe(true);
        expect(helpers.isRateLimitWhitelistedRequest({
            socket: { remoteAddress: '2001:db8::1' },
        } as never, blockList)).toBe(true);
        expect(helpers.isRateLimitWhitelistedRequest({
            ip: '203.0.113.10',
            socket: { remoteAddress: 'not-an-ip' },
        } as never, blockList)).toBe(false);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit whitelist entry: 'not-an-ip'"
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit CIDR entry: '10.0.0.0/not-a-prefix'"
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit CIDR entry: '10.0.0.0/99'"
        );
    });

    it('ignores whitelist addresses rejected by the native block list', () => {
        const addAddress = jest.spyOn(BlockList.prototype, 'addAddress')
            .mockImplementationOnce(() => {
                throw new Error('native rejection');
            });

        try {
            helpers.createWhitelistBlockList(['127.0.0.1']);
        }
        finally {
            addAddress.mockRestore();
        }

        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit whitelist entry: '127.0.0.1'"
        );
    });

    it('matches exact and nested rate-limit skip paths without query strings', () => {
        expect(helpers.shouldSkipRateLimitPath({
            originalUrl: '/api/v1/ready?verbose=true',
        } as never, ['/api/v1/ready'])).toBe(true);
        expect(helpers.shouldSkipRateLimitPath({
            originalUrl: '/api/v1/status/live',
        } as never, ['/api/v1/status'])).toBe(true);
        expect(helpers.shouldSkipRateLimitPath({
            originalUrl: '/api/v1/status-live',
        } as never, ['/api/v1/status'])).toBe(false);
    });

    it('checks database liveness before reporting ready', async () => {
        const db = {
            isReady: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
        };

        await expect(helpers.isGatekeeperReady(false, db)).resolves.toBe(false);
        expect(db.isReady).not.toHaveBeenCalled();

        await expect(helpers.isGatekeeperReady(true, db)).resolves.toBe(true);
        expect(db.isReady).toHaveBeenCalledTimes(1);

        db.isReady.mockResolvedValue(false);
        await expect(helpers.isGatekeeperReady(true, db)).resolves.toBe(false);

        db.isReady.mockRejectedValue(new Error('db down'));
        await expect(helpers.isGatekeeperReady(true, db)).resolves.toBe(false);
    });

    it('keeps database shutdown blocked for work added during draining', async () => {
        let closeServer = () => {};
        let finishFirst = () => {};
        const server = {
            close: jest.fn((callback: () => void) => {
                closeServer = callback;
                return server;
            }),
        } as unknown as Server;
        const first = new Promise<void>(resolve => {
            finishFirst = resolve;
        });
        const activeWork = new Set<Promise<unknown>>();
        const stopDatabase = jest.fn<() => Promise<void>>().mockResolvedValue();
        const shutdown = helpers.drainServer(server, activeWork).then(async () => {
            await stopDatabase();
        });

        activeWork.add(first);
        closeServer();
        await Promise.resolve();
        expect(stopDatabase).not.toHaveBeenCalled();

        let finishSecond = () => {};
        const second = new Promise<void>(resolve => {
            finishSecond = resolve;
        });
        activeWork.add(second);
        finishFirst();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(stopDatabase).not.toHaveBeenCalled();

        finishSecond();
        await shutdown;
        expect(stopDatabase).toHaveBeenCalledTimes(1);
    });

    it('reports a server close failure after maintenance drains', async () => {
        const closeError = new Error('close failed');
        let closeServer = () => {};
        let finishMaintenance = () => {};
        const server = {
            close: jest.fn((callback: (error?: Error) => void) => {
                closeServer = () => callback(closeError);
                return server;
            }),
        } as unknown as Server;
        const maintenance = new Promise<void>(resolve => {
            finishMaintenance = resolve;
        });
        const drain = helpers.drainServer(server, new Set([maintenance]));

        closeServer();
        finishMaintenance();

        await expect(drain).rejects.toBe(closeError);
    });

    it('stops the database when the server has not started', async () => {
        const stop = jest.fn<() => Promise<void>>().mockResolvedValue();

        await helpers.stopGatekeeper(undefined, new Set(), { stop });

        expect(stop).toHaveBeenCalledTimes(1);
    });

    it('stops the database after a server close failure', async () => {
        const closeError = new Error('close failed');
        const server = {
            close: jest.fn((callback: (error?: Error) => void) => {
                callback(closeError);
                return server;
            }),
        } as unknown as Server;
        const stop = jest.fn<() => Promise<void>>().mockResolvedValue();

        await helpers.stopGatekeeper(server, new Set(), { stop });

        expect(mockLogger.error).toHaveBeenCalledWith(
            { error: closeError },
            'Error closing Gatekeeper server',
        );
        expect(stop).toHaveBeenCalledTimes(1);
    });

    it('reports a database stop failure', async () => {
        const stopError = new Error('stop failed');
        const stop = jest.fn<() => Promise<void>>().mockRejectedValue(stopError);

        await helpers.stopGatekeeper(undefined, new Set(), { stop });

        expect(mockLogger.error).toHaveBeenCalledWith(
            { error: stopError },
            'Error stopping Gatekeeper database',
        );
    });

    it('classifies database connectivity errors', () => {
        expect(helpers.isDatabaseConnectivityError('ECONNREFUSED')).toBe(false);

        expect(helpers.isDatabaseConnectivityError({
            name: 'MongoServerSelectionError',
            message: 'getaddrinfo ENOTFOUND mongodb',
        })).toBe(true);

        expect(helpers.isDatabaseConnectivityError({
            name: 'Error',
            cause: {
                code: 'ECONNREFUSED',
                message: 'connect ECONNREFUSED 127.0.0.1:27017',
            },
        })).toBe(true);

        expect(helpers.isDatabaseConnectivityError({
            name: 'AggregateError',
            errors: [
                { name: 'ValidationError', message: 'request body must be an object' },
                { name: 'Error', message: 'connect ETIMEDOUT 127.0.0.1:27017' },
            ],
        })).toBe(true);

        expect(helpers.isDatabaseConnectivityError({
            name: 'ValidationError',
            message: 'request body must be an object',
        })).toBe(false);

        expect(helpers.databaseUnavailableResponse()).toStrictEqual({
            error: 'database_unavailable',
            message: 'Gatekeeper database is unavailable while exporting index',
        });
    });

    it('exports index only when the database is ready', async () => {
        const response: IndexExportResponse = {
            mode: 'changes',
            indexEpoch: 'epoch-test',
            cursor: '1',
            checkpointCursor: '1',
            hasMore: false,
            dids: [],
            blocks: [],
        };
        const db = {
            isReady: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
            exportIndexSnapshot: jest.fn<GatekeeperDb['exportIndexSnapshot']>(),
            exportIndexChanges: jest.fn<GatekeeperDb['exportIndexChanges']>()
                .mockResolvedValue(response),
        };

        await expect(helpers.exportIndexWithReadiness(db, { mode: 'changes' }))
            .rejects.toBeInstanceOf(helpers.DatabaseUnavailableError);
        expect(db.exportIndexChanges).not.toHaveBeenCalled();

        db.isReady.mockResolvedValue(true);
        const request = { mode: 'changes' as const, cursor: '0', includeOperations: true, includeDIDHistories: false };
        await expect(helpers.exportIndexWithReadiness(db, request))
            .resolves.toStrictEqual(response);
        expect(db.exportIndexChanges).toHaveBeenCalledWith(request);
    });

    it('converts export-time database connectivity errors to unavailable errors', async () => {
        const mongoError = {
            name: 'MongoServerSelectionError',
            message: 'server selection timed out',
        };
        const applicationError = new Error('bad cursor');
        const db = {
            isReady: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
            exportIndexSnapshot: jest.fn<GatekeeperDb['exportIndexSnapshot']>(),
            exportIndexChanges: jest.fn<GatekeeperDb['exportIndexChanges']>()
                .mockRejectedValueOnce(mongoError)
                .mockRejectedValueOnce(applicationError),
        };

        await expect(helpers.exportIndexWithReadiness(db, { mode: 'changes' }))
            .rejects.toMatchObject({
                name: 'DatabaseUnavailableError',
                cause: mongoError,
            });

        await expect(helpers.exportIndexWithReadiness(db, { mode: 'changes' }))
            .rejects.toBe(applicationError);
    });

    it('routes ready snapshot requests to the snapshot exporter', async () => {
        const response: IndexExportResponse = {
            mode: 'snapshot', indexEpoch: 'epoch-test', cursor: null,
            checkpointCursor: '5', hasMore: false, dids: [], blocks: [],
        };
        const db = {
            isReady: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
            exportIndexSnapshot: jest.fn<GatekeeperDb['exportIndexSnapshot']>().mockResolvedValue(response),
            exportIndexChanges: jest.fn<GatekeeperDb['exportIndexChanges']>(),
        };
        const request = { mode: 'snapshot' as const, limit: 10 };

        await expect(helpers.exportIndexWithReadiness(db, request)).resolves.toBe(response);
        expect(db.exportIndexSnapshot).toHaveBeenCalledWith(request);
        expect(db.exportIndexChanges).not.toHaveBeenCalled();
    });

    it('parses optional strings and positive integers', () => {
        expect(helpers.parseOptionalString(undefined, 'cursor')).toBeUndefined();
        expect(helpers.parseOptionalString(null, 'cursor')).toBeNull();
        expect(helpers.parseOptionalString('abc', 'cursor')).toBe('abc');
        expect(() => helpers.parseOptionalString(1, 'cursor')).toThrow('cursor must be a string or null');

        expect(helpers.parseOptionalPositiveInteger(undefined, 'limit')).toBeUndefined();
        expect(helpers.parseOptionalPositiveInteger(null, 'limit')).toBeUndefined();
        expect(helpers.parseOptionalPositiveInteger(25, 'limit')).toBe(25);
        expect(helpers.parseOptionalPositiveInteger('30', 'limit')).toBe(30);
        expect(() => helpers.parseOptionalPositiveInteger(0, 'limit'))
            .toThrow('limit must be a positive integer');
        expect(() => helpers.parseOptionalPositiveInteger(1.5, 'limit'))
            .toThrow('limit must be a positive integer');
        expect(() => helpers.parseOptionalPositiveInteger({}, 'limit'))
            .toThrow('limit must be a positive integer');
    });

    it('parses optional booleans', () => {
        expect(helpers.parseOptionalBoolean(undefined, 'includeOperations')).toBeUndefined();
        expect(helpers.parseOptionalBoolean(null, 'includeOperations')).toBeUndefined();
        expect(helpers.parseOptionalBoolean(true, 'includeOperations')).toBe(true);
        expect(helpers.parseOptionalBoolean(false, 'includeOperations')).toBe(false);
        expect(helpers.parseOptionalBoolean('true', 'includeOperations')).toBe(true);
        expect(helpers.parseOptionalBoolean('false', 'includeOperations')).toBe(false);
        expect(() => helpers.parseOptionalBoolean('yes', 'includeOperations'))
            .toThrow('includeOperations must be a boolean');
    });

    it('parses and rejects index export request shapes', () => {
        expect(helpers.parseIndexExportRequest({
            mode: 'snapshot',
            limit: '10',
        })).toStrictEqual({
            mode: 'snapshot',
            cursor: undefined,
            checkpointCursor: undefined,
            limit: 10,
        });
        expect(helpers.parseIndexExportRequest({
            mode: 'changes',
            cursor: null,
            limit: 2,
            includeOperations: true,
        })).toStrictEqual({
            mode: 'changes',
            cursor: null,
            limit: 2,
            includeOperations: true,
            includeDIDHistories: undefined,
        });
        expect(() => helpers.parseIndexExportRequest(null)).toThrow('request body must be an object');
        expect(() => helpers.parseIndexExportRequest([])).toThrow('request body must be an object');
        expect(() => helpers.parseIndexExportRequest({ mode: 'other' }))
            .toThrow('mode must be "snapshot" or "changes"');
        expect(() => helpers.parseIndexExportRequest({ mode: 'changes', cursor: 12 }))
            .toThrow('cursor must be a string or null');
        expect(() => helpers.parseIndexExportRequest({ mode: 'changes', includeOperations: 'yes' }))
            .toThrow('includeOperations must be a boolean');
        expect(() => helpers.parseIndexExportRequest({ mode: 'snapshot', limit: -1 }))
            .toThrow('limit must be a positive integer');
    });

    it.each([
        [undefined, undefined], [null, undefined], [true, true], [false, false], ['true', true], ['false', false],
    ])('parses the optional history flag %p', (value, expected) => {
        expect(helpers.parseIndexExportRequest({ mode: 'changes', includeDIDHistories: value }))
            .toStrictEqual({ mode: 'changes', cursor: undefined, limit: undefined,
                includeOperations: undefined, includeDIDHistories: expected });
    });

    it.each([0, 1, [], {}, 'yes', 'FALSE', ''])('rejects a malformed history flag %p', value => {
        expect(() => helpers.parseIndexExportRequest({ mode: 'changes', includeDIDHistories: value }))
            .toThrow('includeDIDHistories must be a boolean');
    });

    it('ignores the history flag for snapshots', () => {
        expect(helpers.parseIndexExportRequest({ mode: 'snapshot', includeDIDHistories: 'invalid' }))
            .toStrictEqual({ mode: 'snapshot', cursor: undefined, checkpointCursor: undefined, limit: undefined });
    });
});
