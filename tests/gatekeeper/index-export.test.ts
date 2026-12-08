import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import * as sqlite from 'sqlite';
import sqlite3 from 'sqlite3';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory.ts';
import DbJson from '@mdip/gatekeeper/db/json.ts';
import DbJsonCache from '@mdip/gatekeeper/db/json-cache.ts';
import DbMongo from '@mdip/gatekeeper/db/mongo.ts';
import DbPostgres from '@mdip/gatekeeper/db/postgres.ts';
import DbRedis from '@mdip/gatekeeper/db/redis.ts';
import DbSqlite from '@mdip/gatekeeper/db/sqlite.ts';
import {
    BlockInfo,
    GatekeeperDb,
    GatekeeperEvent,
    IndexChangeRecord,
} from '@mdip/gatekeeper/types';
import {
    buildIndexChangesResponse,
    buildIndexSnapshotResponseFromPageKeys,
    exportIndexSnapshotFromAllKeysForLocalDb,
    normalizeIndexExportLimit,
    parseIndexExportCursor,
} from '@mdip/gatekeeper/db/index-export.ts';
import { parseIndexExportRequest } from '../../services/gatekeeper/server/src/helpers.ts';

function createEvent(did: string, time: string, type: 'create' | 'update' = 'create'): GatekeeperEvent {
    return {
        registry: 'local',
        time,
        ordinal: [0],
        did,
        operation: {
            type,
            ...(type === 'update' && { did }),
        },
    };
}

function withOperationHash(event: GatekeeperEvent, hash: string): GatekeeperEvent {
    return {
        ...event,
        operation: {
            ...event.operation,
            signature: {
                signed: event.time,
                hash,
                value: `signature-${hash}`,
            },
        },
    };
}

const didA = 'did:test:z1';
const didB = 'did:test:z2';
const eventA = createEvent(didA, '2026-01-01T00:00:01.000Z');
const eventB = createEvent(didB, '2026-01-01T00:00:02.000Z');
const block: BlockInfo = {
    height: 7,
    hash: 'block-7',
    time: 1775037600,
};

interface AdapterFixture {
    db: GatekeeperDb;
    cleanup?: () => Promise<void> | void;
}

function parseStoredEvent(value: unknown): GatekeeperEvent {
    return typeof value === 'string'
        ? JSON.parse(value) as GatekeeperEvent
        : value as GatekeeperEvent;
}

function cloneJSONMap<T>(source: Map<string, T>): Map<string, T> {
    return new Map(Array.from(source.entries()).map(([key, value]) => [
        key,
        JSON.parse(JSON.stringify(value)) as T,
    ]));
}

function requireActiveMap<T>(source: Map<string, T> | null, label: string): Map<string, T> {
    if (!source) {
        throw new Error(`Expected active ${label} transaction`);
    }

    return source;
}

function fixtureBlockKey(registry: string, hash: string): string {
    return `${registry}\u0000${hash}`;
}

async function createMemoryFixture(): Promise<AdapterFixture> {
    const db = new DbJsonMemory('index-export-memory');
    await db.resetDb();
    await seedAdapter(db);

    return { db };
}

async function createSqliteFixture(): Promise<AdapterFixture> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-index-export-'));
    const db = new DbSqlite('sqlite', tempDir);
    await db.start();
    await db.resetDb();
    await seedAdapter(db);

    return {
        db,
        cleanup: async () => {
            await db.stop();
            fs.rmSync(tempDir, { recursive: true, force: true });
        },
    };
}

function createPostgresFixture(): AdapterFixture {
    const db = new DbPostgres('index-export-postgres');
    const eventsByKey = new Map<string, GatekeeperEvent[]>([
        ['z1', [eventA]],
        ['z2', [eventB]],
    ]);
    const queues = new Map<string, GatekeeperEvent['operation'][]>();
    const changes = createIndexChanges();
    let nextChangeSeq = changes.length;
    let indexEpoch = 'epoch-test';

    function recordChange(params: unknown[]) {
        nextChangeSeq += 1;
        changes.push({
            seq: nextChangeSeq,
            kind: params[1] === 'block' ? 'block' : 'did',
            did: typeof params[2] === 'string' ? params[2] : undefined,
            registry: typeof params[3] === 'string' ? params[3] : undefined,
            block: params[4]
                ? JSON.parse(params[4] as string) as BlockInfo
                : undefined,
            removed: params[5] === true,
            event: params[6]
                ? parseStoredEvent(params[6])
                : undefined,
        });
    }

    const query = async (sql: string | { text: string; values?: unknown[] }, params: unknown[] = []) => {
        const text = typeof sql === 'string' ? sql : sql.text;
        if (typeof sql !== 'string') params = sql.values ?? [];

        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
        }

        if (text.startsWith('SET lock_timeout') || text === 'RESET lock_timeout'
            || text.includes('pg_advisory_lock')) {
            return { rows: [], rowCount: 0 };
        }
        if (text.includes('pg_advisory_unlock')) {
            return { rows: [{ released: true }], rowCount: 1 };
        }

        if (/^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT)/.test(text) || text.startsWith('LOCK TABLE')) {
            return { rows: [], rowCount: 0 };
        }
        if (text.includes('AS protected')) return { rows: [{ protected: false }], rowCount: 1 };
        if (text.includes('AS shared')) return { rows: [{ shared: false }], rowCount: 1 };
        if (text.startsWith('TRUNCATE TABLE')) {
            eventsByKey.clear();
            queues.clear();
            changes.length = 0;
            return { rows: [], rowCount: 0 };
        }

        if (/^\s*(DELETE FROM|INSERT INTO|SELECT record FROM) gatekeeper_lifecycle\b/.test(text)) {
            return { rows: [], rowCount: 0 };
        }

        if (text.includes('SELECT DISTINCT id')) {
            const cursor = typeof params[1] === 'string' ? params[1] : null;
            const limit = Number.isFinite(Number(params[2])) ? Number(params[2]) : Infinity;

            return {
                rows: Array.from(eventsByKey.keys())
                    .sort()
                    .filter(id => !cursor || id > cursor)
                    .slice(0, limit)
                    .map(id => ({ id })),
            };
        }

        if (text.includes('FROM gatekeeper_metadata')) {
            if (params[1] === 'coordination') {
                return {
                    rows: [{ value: JSON.stringify({ owner: (db as any).owner, version: 1 }) }],
                    rowCount: 1,
                };
            }
            return { rows: [{ value: indexEpoch }], rowCount: 1 };
        }

        if (text.includes('INSERT INTO gatekeeper_metadata')) {
            if (typeof params[1] === 'string') {
                indexEpoch = params[1];
            }
            return { rows: [], rowCount: 1 };
        }

        if (text.includes('FROM gatekeeper_index_changes') && text.includes('SELECT COALESCE(MAX(seq)')) {
            return { rows: [{ seq: nextChangeSeq }], rowCount: 1 };
        }

        if (text.includes('WITH inserted_event AS')) {
            const id = String(params[1]);
            const event = parseStoredEvent(params[2]);
            const events = eventsByKey.get(id) ?? [];
            events.push(event);
            eventsByKey.set(id, events);
            recordChange([params[0], 'did', params[3], null, null, false, params[2]]);
            return { rows: [{ length: 1 }], rowCount: 1 };
        }

        if (text.includes('SELECT COALESCE(MAX(seq)')) {
            const id = String(params[1]);
            return { rows: [{ seq: eventsByKey.get(id)?.length ?? 0 }] };
        }

        if (text.includes("DELETE FROM gatekeeper_metadata WHERE namespace = $1 AND key = 'lifecycle'")) {
            return { rows: [], rowCount: 0 };
        }

        if (text.includes('DELETE FROM gatekeeper_events')) {
            const id = String(params[1]);
            const events = eventsByKey.get(id) ?? [];
            eventsByKey.delete(id);
            return {
                rows: events.map(event => ({ event })),
                rowCount: events.length,
            };
        }

        if (text.includes('DELETE FROM gatekeeper_queue') ||
            text.includes('DELETE FROM gatekeeper_blocks') ||
            text.includes('DELETE FROM gatekeeper_index_changes')) {
            return { rows: [], rowCount: 1 };
        }

        if (text.includes('INSERT INTO gatekeeper_queue')) {
            const registry = String(params[1]);
            const operations = JSON.parse(String(params[2])) as GatekeeperEvent['operation'][];
            queues.set(registry, [...(queues.get(registry) ?? []), ...operations]);
            return { rows: [], rowCount: 1 };
        }

        if (text.includes('INSERT INTO gatekeeper_events')) {
            for (let i = 0; i < params.length; i += 4) {
                const id = String(params[i + 1]);
                const seq = Number(params[i + 2]);
                const events = eventsByKey.get(id) ?? [];
                events[seq] = parseStoredEvent(params[i + 3]);
                eventsByKey.set(id, events);
            }

            return { rows: [], rowCount: params.length / 4 };
        }

        if (text.includes('INSERT INTO gatekeeper_index_changes')) {
            recordChange(params);
            return { rows: [], rowCount: 1 };
        }

        if (text.includes('INSERT INTO gatekeeper_blocks')) {
            return { rows: [], rowCount: 1 };
        }

        if (text.includes('FROM gatekeeper_events')) {
            const id = String(params[1]);
            return {
                rows: (eventsByKey.get(id) ?? []).map(event => ({ event })),
            };
        }

        if (text.includes('FROM gatekeeper_queue')) {
            const operations = queues.get(String(params[1]));
            return {
                rows: operations ? [{ ops: operations }] : [],
                rowCount: operations ? 1 : 0,
            };
        }

        if (text.includes('FROM gatekeeper_index_changes')) {
            const afterSeq = Number(params[1]);
            const limit = Number(params[2]);
            return {
                rows: changes
                    .filter(change => change.seq > afterSeq)
                    .slice(0, limit),
            };
        }

        throw new Error(`Unexpected postgres query: ${text}`);
    };

    (db as any).pool = {
        query,
        connect: async () => ({
            query,
            release: () => undefined,
        }),
        end: async () => undefined,
    };

    return { db };
}

function createRedisFixture(): AdapterFixture {
    const dbName = 'index-export-redis';
    const db = new DbRedis(dbName);
    const indexSeqKey = `${dbName}/index/seq`;
    const indexChangesKey = `${dbName}/index/changes/zset`;
    const didIndexKey = `${dbName}/index/dids`;
    const lists = new Map<string, string[]>([
        [`${dbName}/dids/z1`, [JSON.stringify(eventA)]],
        [`${dbName}/dids/z2`, [JSON.stringify(eventB)]],
    ]);
    const strings = new Map<string, string>([
        [indexSeqKey, createIndexChanges().length.toString()],
    ]);
    const hashes = new Map<string, Map<string, string>>();
    const zsets = new Map<string, Map<string, number>>([
        [indexChangesKey, new Map(createIndexChanges().map(change => [
            JSON.stringify(change),
            change.seq,
        ]))],
        [didIndexKey, new Map([
            ['z1', 0],
            ['z2', 0],
        ])],
    ]);

    function rpush(key: string, ...values: string[]): number {
        const list = lists.get(key) ?? [];
        list.push(...values);
        lists.set(key, list);
        return list.length;
    }

    function del(...keys: string[]): number {
        let count = 0;

        for (const key of keys) {
            if (lists.delete(key)) {
                count += 1;
            }
            if (strings.delete(key)) {
                count += 1;
            }
            if (hashes.delete(key)) {
                count += 1;
            }
            if (zsets.delete(key)) {
                count += 1;
            }
        }

        return count;
    }

    function zadd(key: string, score: number | string, member: string): number {
        const zset = zsets.get(key) ?? new Map<string, number>();
        const existed = zset.has(member);
        zset.set(member, Number(score));
        zsets.set(key, zset);
        return existed ? 0 : 1;
    }

    function recordChange(change: Omit<IndexChangeRecord, 'seq'>): IndexChangeRecord {
        const seq = Number(strings.get(indexSeqKey) ?? '0') + 1;
        strings.set(indexSeqKey, seq.toString());
        const record = { seq, ...change };
        zadd(indexChangesKey, seq, JSON.stringify(record));
        return record;
    }

    function type(key: string): string {
        if (lists.has(key)) {
            return 'list';
        }
        if (strings.has(key)) {
            return 'string';
        }
        if (hashes.has(key)) {
            return 'hash';
        }
        if (zsets.has(key)) {
            return 'zset';
        }
        return 'none';
    }

    function setString(key: string, value: string | number) {
        strings.set(key, String(value));
        return 'OK';
    }

    function createMulti() {
        const ops: Array<() => unknown> = [];

        return {
            del(key: string) {
                ops.push(() => del(key));
                return this;
            },
            hset(key: string, field: string, value: string) {
                ops.push(() => {
                    const hash = hashes.get(key) ?? new Map<string, string>();
                    hash.set(field, value);
                    hashes.set(key, hash);
                    return 1;
                });
                return this;
            },
            rpush(key: string, ...values: string[]) {
                ops.push(() => rpush(key, ...values));
                return this;
            },
            set(key: string, value: string | number) {
                ops.push(() => setString(key, value));
                return this;
            },
            exec: async () => ops.map(op => [null, op()]),
        };
    }

    (db as any).redis = {
        del,
        get: async (key: string) => strings.get(key) ?? null,
        hset: async (key: string, field: string, value: string) => {
            const hash = hashes.get(key) ?? new Map<string, string>();
            hash.set(field, value);
            hashes.set(key, hash);
            return 1;
        },
        incr: async (key: string) => {
            const next = Number(strings.get(key) ?? '0') + 1;
            strings.set(key, next.toString());
            return next;
        },
        keys: async () => {
            throw new Error('Redis KEYS must not be called by index export');
        },
        lrange: async (key: string) => lists.get(key) ?? [],
        scan: async () => ['0', Array.from(lists.keys())],
        type: async (key: string) => type(key),
        multi: () => createMulti(),
        rpush,
        set: async (key: string, value: string | number) => setString(key, value),
        zadd: async (key: string, score: number | string, member: string) => zadd(key, score, member),
        zrangebylex: async (
            key: string,
            min: string,
            _max: string,
            _limit?: string,
            offset = 0,
            count = Infinity
        ) => {
            const after = min.startsWith('(') ? min.slice(1) : null;

            return Array.from(zsets.get(key)?.keys() ?? [])
                .filter(member => !after || member > after)
                .sort()
                .slice(offset, offset + count);
        },
        zrangebyscore: async (
            key: string,
            min: string,
            _max: string,
            _limit: string,
            offset: number,
            count: number
        ) => {
            const afterSeq = Number(min.startsWith('(') ? min.slice(1) : min);
            return Array.from(zsets.get(key)?.entries() ?? [])
                .filter(([, score]) => score > afterSeq)
                .sort((a, b) => a[1] - b[1])
                .slice(offset, offset + count)
                .map(([member]) => member);
        },
        eval: async (_script: string, keyCount: number, ...values: string[]) => {
            const keys = values.slice(0, keyCount);
            const args = values.slice(keyCount);

            if (keyCount >= 4 && args.length >= 3 && !/^\d+$/.test(args[0]) && args[1]?.startsWith('{')) {
                const count = rpush(keys[0], args[0]);
                recordChange(JSON.parse(args[1]) as Omit<IndexChangeRecord, 'seq'>);
                zadd(keys[3], 0, args[2]);
                for (const queueKey of keys.slice(4)) {
                    rpush(queueKey, args[3]);
                }
                return count;
            }

            if (keyCount === 4 && args.length >= 3 && /^\d+$/.test(args[0]) && /^\d+$/.test(args[1])) {
                const eventCount = Number(args[0]);
                const changeCount = Number(args[1]);
                del(keys[0]);
                if (eventCount > 0) {
                    rpush(keys[0], ...args.slice(2, 2 + eventCount));
                }
                for (let i = 0; i < changeCount; i += 1) {
                    recordChange(JSON.parse(args[2 + eventCount + i]) as Omit<IndexChangeRecord, 'seq'>);
                }
                zadd(keys[3], 0, args[2 + eventCount + changeCount]);
                return eventCount;
            }

            if (keyCount === 4 && args.length >= 2 && args[0].startsWith('{')) {
                const events = lists.get(keys[0]) ?? [];
                const removed = del(keys[0]);
                zsets.get(keys[3])?.delete(args[1]);
                if (removed > 0) {
                    for (const event of events) {
                        recordChange({
                            ...JSON.parse(args[0]) as Omit<IndexChangeRecord, 'seq'>,
                            event: JSON.parse(event) as GatekeeperEvent,
                        });
                    }
                }
                return removed;
            }

            if (keyCount === 5) {
                const blockInfo = JSON.parse(args[0]) as BlockInfo;
                const height = Number(args[1]);
                const hash = args[2];
                setString(keys[0], JSON.stringify(blockInfo));
                const heightMap = hashes.get(keys[1]) ?? new Map<string, string>();
                heightMap.set(args[1], hash);
                hashes.set(keys[1], heightMap);
                const currentMaxHeight = Number(strings.get(keys[2]) ?? '-1');
                if (height > currentMaxHeight) {
                    setString(keys[2], args[1]);
                }
                recordChange(JSON.parse(args[3]) as Omit<IndexChangeRecord, 'seq'>);
                return 1;
            }

            throw new Error(`Unexpected Redis eval call: ${keyCount} keys, ${args.length} args`);
        },
        quit: async () => undefined,
    };

    return { db };
}

function createRedisIndexChangeFailureFixture(): DbRedis {
    const dbName = 'index-change-failure-redis';
    const db = new DbRedis(dbName);
    const lists = new Map<string, string[]>([
        [`${dbName}/dids/z1`, [JSON.stringify(eventA)]],
        [`${dbName}/dids/z2`, [JSON.stringify(eventB)]],
    ]);

    (db as any).redis = {
        eval: async () => {
            throw new Error('index change insert failed');
        },
        get: async () => null,
        hget: async () => null,
        lrange: async (key: string) => lists.get(key) ?? [],
    };

    return db;
}

type MongoTransactionCallback = () => Promise<unknown>;

function createMongoTransactionClient(
    runTransaction: (callback: MongoTransactionCallback) => Promise<unknown> = callback => callback()
) {
    return {
        startSession: () => ({
            withTransaction: (callback: MongoTransactionCallback) => runTransaction(callback),
            endSession: async () => undefined,
        }),
    };
}

function createMongoFixture(): AdapterFixture {
    const db = new DbMongo('index-export-mongo');
    const eventsByKey = new Map<string, GatekeeperEvent[]>([
        ['z1', [eventA]],
        ['z2', [eventB]],
    ]);
    const queues = new Map<string, GatekeeperEvent['operation'][]>();
    const changes = createIndexChanges();
    let nextChangeSeq = changes.length;
    let indexEpoch = 'epoch-test';

    (db as any).client = createMongoTransactionClient();
    (db as any).db = {
        collection: (name: string) => {
            if (name === 'lifecycle') {
                return {
                    findOne: async () => null,
                    updateOne: async () => ({ modifiedCount: 1 }),
                    deleteOne: async () => ({ deletedCount: 0 }),
                    deleteMany: async () => ({ deletedCount: 0 }),
                };
            }
            if (name === 'dids') {
                return {
                    find: (query: { id?: { $gt?: string } } = {}) => {
                        let limit = Infinity;
                        const cursor = query.id?.$gt ?? null;
                        const chain = {
                            sort: () => chain,
                            limit: (nextLimit: number) => {
                                limit = nextLimit;
                                return chain;
                            },
                            toArray: async () => Array.from(eventsByKey.keys())
                                .sort()
                                .filter(id => !cursor || id > cursor)
                                .slice(0, limit)
                                .map(id => ({ id, events: eventsByKey.get(id) })),
                        };

                        return chain;
                    },
                    findOne: async ({ id }: { id: string }) => ({
                        id,
                        events: eventsByKey.get(id) ?? [],
                    }),
                    findOneAndUpdate: async (
                        { id }: { id: string },
                        update: { $push: { events: { $each: GatekeeperEvent[] } } },
                    ) => {
                        const before = eventsByKey.get(id);
                        eventsByKey.set(id, [...(before ?? []), ...update.$push.events.$each]);
                        return before ? { id, events: before.slice(0, 1) } : null;
                    },
                    updateOne: async (
                        { id }: { id: string },
                        update: {
                            $push?: { events: { $each: GatekeeperEvent[] } };
                            $set?: { events: GatekeeperEvent[] };
                        }
                    ) => {
                        const existed = eventsByKey.has(id);
                        if (update.$push) {
                            eventsByKey.set(id, [
                                ...(eventsByKey.get(id) ?? []),
                                ...update.$push.events.$each,
                            ]);
                        }
                        if (update.$set) {
                            eventsByKey.set(id, update.$set.events);
                        }

                        return {
                            modifiedCount: existed ? 1 : 0,
                            upsertedCount: existed ? 0 : 1,
                        };
                    },
                    deleteOne: async ({ id }: { id: string }) => {
                        const deletedCount = eventsByKey.delete(id) ? 1 : 0;
                        return { deletedCount };
                    },
                };
            }

            if (name === 'blocks') {
                return {
                    updateOne: async () => ({ modifiedCount: 1, upsertedCount: 0 }),
                };
            }

            if (name === 'queue') {
                return {
                    findOne: async ({ id }: { id: string }) => {
                        const operations = queues.get(id);
                        return operations ? { id, ops: operations } : null;
                    },
                    updateOne: async (
                        { id }: { id: string },
                        update: { $push: { ops: GatekeeperEvent['operation'] } }
                    ) => {
                        queues.set(id, [...(queues.get(id) ?? []), update.$push.ops]);
                        return { modifiedCount: 1, upsertedCount: 0 };
                    },
                };
            }

            if (name === 'counters') {
                return {
                    findOneAndUpdate: async () => {
                        nextChangeSeq += 1;
                        return { value: nextChangeSeq };
                    },
                };
            }

            if (name === 'metadata') {
                return {
                    findOne: async ({ id }: { id: string }) => id === 'indexEpoch'
                        ? { id, value: indexEpoch }
                        : null,
                    updateOne: async (
                        { id }: { id: string },
                        update: { $setOnInsert?: { value?: string } }
                    ) => {
                        if (id === 'indexEpoch' && update.$setOnInsert?.value) {
                            indexEpoch = update.$setOnInsert.value;
                        }
                        return { modifiedCount: 1, upsertedCount: 0 };
                    },
                };
            }

            if (name === 'index_changes') {
                return {
                    find: (query?: { seq: { $gt: number } }) => ({
                        sort: () => ({
                            limit: (limit: number) => ({
                                next: async () => changes
                                    .slice()
                                    .sort((a, b) => b.seq - a.seq)[0] ?? null,
                                toArray: async () => changes
                                    .filter(change => change.seq > (query?.seq.$gt ?? 0))
                                    .slice(0, limit),
                            }),
                        }),
                    }),
                    insertOne: async (change: IndexChangeRecord) => {
                        changes.push(change);
                        return { insertedId: change.seq };
                    },
                };
            }

            throw new Error(`Unexpected mongo collection: ${name}`);
        },
    };

    return { db };
}

function createMongoIndexChangeFailureFixture(): DbMongo {
    const db = new DbMongo('index-change-failure-mongo');
    let committedEvents = new Map<string, GatekeeperEvent[]>([
        ['z1', [eventA]],
        ['z2', [eventB]],
    ]);
    let committedBlocks = new Map<string, BlockInfo>();
    let transactionEvents: Map<string, GatekeeperEvent[]> | null = null;
    let transactionBlocks: Map<string, BlockInfo> | null = null;

    (db as any).client = createMongoTransactionClient(async callback => {
        transactionEvents = cloneJSONMap(committedEvents);
        transactionBlocks = cloneJSONMap(committedBlocks);

        try {
            const result = await callback();
            committedEvents = requireActiveMap(transactionEvents, 'Mongo events');
            committedBlocks = requireActiveMap(transactionBlocks, 'Mongo blocks');
            return result;
        }
        finally {
            transactionEvents = null;
            transactionBlocks = null;
        }
    });

    (db as any).db = {
        collection: (name: string) => {
            if (name === 'lifecycle') {
                return {
                    findOne: async () => null,
                    updateOne: async () => ({ modifiedCount: 1 }),
                    deleteOne: async () => ({ deletedCount: 0 }),
                    deleteMany: async () => ({ deletedCount: 0 }),
                };
            }
            if (name === 'dids') {
                return {
                    findOne: async ({ id }: { id: string }) => ({
                        id,
                        events: committedEvents.get(id) ?? [],
                    }),
                    findOneAndUpdate: async (
                        { id }: { id: string },
                        update: { $push: { events: { $each: GatekeeperEvent[] } } },
                    ) => {
                        const events = requireActiveMap(transactionEvents, 'Mongo events');
                        const before = events.get(id);
                        events.set(id, [...(before ?? []), ...update.$push.events.$each]);
                        return before ? { id, events: before.slice(0, 1) } : null;
                    },
                    updateOne: async (
                        { id }: { id: string },
                        update: {
                            $push?: { events: { $each: GatekeeperEvent[] } };
                            $set?: { events: GatekeeperEvent[] };
                        }
                    ) => {
                        const events = requireActiveMap(transactionEvents, 'Mongo events');
                        const existed = events.has(id);

                        if (update.$push) {
                            events.set(id, [
                                ...(events.get(id) ?? []),
                                ...update.$push.events.$each,
                            ]);
                        }
                        if (update.$set) {
                            events.set(id, update.$set.events);
                        }

                        return {
                            modifiedCount: existed ? 1 : 0,
                            upsertedCount: existed ? 0 : 1,
                        };
                    },
                    deleteOne: async ({ id }: { id: string }) => {
                        const events = requireActiveMap(transactionEvents, 'Mongo events');
                        const deletedCount = events.delete(id) ? 1 : 0;
                        return { deletedCount };
                    },
                };
            }

            if (name === 'blocks') {
                return {
                    updateOne: async (
                        { registry, hash }: { registry: string; hash: string },
                        { $set }: { $set: BlockInfo }
                    ) => {
                        const blocks = requireActiveMap(transactionBlocks, 'Mongo blocks');
                        const existed = blocks.has(fixtureBlockKey(registry, hash));
                        blocks.set(fixtureBlockKey(registry, hash), { ...$set });

                        return {
                            modifiedCount: existed ? 1 : 0,
                            upsertedCount: existed ? 0 : 1,
                        };
                    },
                    find: ({ registry }: { registry: string }) => ({
                        sort: () => ({
                            limit: () => ({
                                next: async () => Array.from(committedBlocks.entries())
                                    .filter(([key]) => key.startsWith(`${registry}\u0000`))
                                    .map(([, storedBlock]) => storedBlock)
                                    .sort((a, b) => b.height - a.height)[0] ?? null,
                            }),
                        }),
                    }),
                    findOne: async ({ registry, hash, height }: { registry: string; hash?: string; height?: number }) => {
                        const blocks = Array.from(committedBlocks.entries())
                            .filter(([key]) => key.startsWith(`${registry}\u0000`))
                            .map(([, storedBlock]) => storedBlock);

                        return blocks.find(storedBlock => (
                            hash !== undefined
                                ? storedBlock.hash === hash
                                : storedBlock.height === height
                        )) ?? null;
                    },
                };
            }

            if (name === 'counters') {
                return {
                    findOneAndUpdate: async () => ({ value: 1 }),
                };
            }

            if (name === 'index_changes') {
                return {
                    insertOne: async () => {
                        throw new Error('index change insert failed');
                    },
                };
            }

            throw new Error(`Unexpected mongo collection: ${name}`);
        },
    };

    return db;
}

function createPostgresIndexChangeFailureFixture(): DbPostgres {
    const db = new DbPostgres('index-change-failure-postgres');
    let committedEvents = new Map<string, GatekeeperEvent[]>([
        ['z1', [eventA]],
        ['z2', [eventB]],
    ]);
    let committedBlocks = new Map<string, BlockInfo>();
    let transactionEvents: Map<string, GatekeeperEvent[]> | null = null;
    let transactionBlocks: Map<string, BlockInfo> | null = null;

    async function runQuery(sql: string | { text: string; values?: unknown[] }, params: unknown[] = [], transactional = false) {
        const text = typeof sql === 'string' ? sql : sql.text;
        if (typeof sql !== 'string') params = sql.values ?? [];

        if (text === 'BEGIN') {
            transactionEvents = cloneJSONMap(committedEvents);
            transactionBlocks = cloneJSONMap(committedBlocks);
            return { rows: [], rowCount: 0 };
        }

        if (text === 'COMMIT') {
            committedEvents = transactionEvents ?? committedEvents;
            committedBlocks = transactionBlocks ?? committedBlocks;
            transactionEvents = null;
            transactionBlocks = null;
            return { rows: [], rowCount: 0 };
        }

        if (text === 'ROLLBACK') {
            transactionEvents = null;
            transactionBlocks = null;
            return { rows: [], rowCount: 0 };
        }

        if (/^\s*(DELETE FROM|INSERT INTO|SELECT record FROM) gatekeeper_lifecycle\b/.test(text)) {
            return { rows: [], rowCount: 0 };
        }

        if (text.includes('WITH inserted_event AS')) {
            throw new Error('index change insert failed');
        }

        if (text.includes('SELECT COALESCE(MAX(seq)')) {
            const id = String(params[1]);
            const events = transactional
                ? requireActiveMap(transactionEvents, 'Postgres events')
                : committedEvents;
            return { rows: [{ seq: events.get(id)?.length ?? 0 }], rowCount: 1 };
        }

        if (text.includes('DELETE FROM gatekeeper_events')) {
            const id = String(params[1]);
            const events = requireActiveMap(transactionEvents, 'Postgres events');
            const removedEvents = events.get(id) ?? [];
            events.delete(id);
            return {
                rows: removedEvents.map(event => ({ event })),
                rowCount: removedEvents.length,
            };
        }

        if (text.includes('INSERT INTO gatekeeper_events')) {
            const events = requireActiveMap(transactionEvents, 'Postgres events');

            for (let i = 0; i < params.length; i += 4) {
                const id = String(params[i + 1]);
                const seq = Number(params[i + 2]);
                const history = events.get(id) ?? [];
                history[seq] = parseStoredEvent(params[i + 3]);
                events.set(id, history);
            }

            return { rows: [], rowCount: params.length / 4 };
        }

        if (text.includes('INSERT INTO gatekeeper_blocks')) {
            const blocks = requireActiveMap(transactionBlocks, 'Postgres blocks');
            const registry = String(params[1]);
            const hash = String(params[2]);

            blocks.set(fixtureBlockKey(registry, hash), {
                hash,
                height: Number(params[3]),
                time: Number(params[4]),
            });
            return { rows: [], rowCount: 1 };
        }

        if (text.includes('INSERT INTO gatekeeper_index_changes')) {
            throw new Error('index change insert failed');
        }

        if (text.includes('FROM gatekeeper_events')) {
            const id = String(params[1]);
            const rows = (committedEvents.get(id) ?? []).map(event => ({ event }));
            return { rows, rowCount: rows.length };
        }

        if (text.includes('FROM gatekeeper_blocks')) {
            const registry = String(params[1]);
            const registryBlocks = Array.from(committedBlocks.entries())
                .filter(([key]) => key.startsWith(`${registry}\u0000`))
                .map(([, storedBlock]) => storedBlock);
            let found: BlockInfo | undefined;

            if (text.includes('ORDER BY height DESC')) {
                found = registryBlocks
                    .sort((a, b) => b.height - a.height)[0];
            }
            else if (text.includes('height = $3')) {
                found = registryBlocks.find(storedBlock => storedBlock.height === Number(params[2]));
            }
            else if (text.includes('hash = $3')) {
                found = registryBlocks.find(storedBlock => storedBlock.hash === params[2]);
            }

            const rows = found ? [found] : [];
            return { rows, rowCount: rows.length };
        }

        throw new Error(`Unexpected postgres query: ${text}`);
    }

    (db as any).pool = {
        query: (sql: string, params: unknown[] = []) => runQuery(sql, params, false),
        connect: async () => ({
            query: (sql: string, params: unknown[] = []) => runQuery(sql, params, true),
            release: () => undefined,
        }),
        end: async () => undefined,
    };

    return db;
}

async function createSqliteIndexChangeFailureFixture(): Promise<AdapterFixture & { db: DbSqlite }> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-index-change-failure-'));
    const db = new DbSqlite('sqlite', tempDir);
    await db.start();
    await db.resetDb();
    await db.addEvent(didA, eventA);
    await db.addEvent(didB, eventB);
    await (db as any).db.exec(`
        CREATE TRIGGER fail_index_changes
        BEFORE INSERT ON index_changes
        BEGIN
            SELECT RAISE(FAIL, 'index change insert failed');
        END;
    `);

    return {
        db,
        cleanup: async () => {
            await db.stop();
            fs.rmSync(tempDir, { recursive: true, force: true });
        },
    };
}

function createIndexChanges(): IndexChangeRecord[] {
    return [
        {
            seq: 1,
            kind: 'did',
            did: didA,
            event: eventA,
        },
        {
            seq: 2,
            kind: 'did',
            did: didB,
            event: eventB,
        },
        {
            seq: 3,
            kind: 'block',
            registry: 'local',
            block,
        },
    ];
}

async function seedAdapter(db: GatekeeperDb): Promise<void> {
    await db.addEvent(didA, eventA);
    await db.addEvent(didB, eventB);
    await db.addBlock('local', block);
}

const adapterFactories: Array<[string, () => Promise<AdapterFixture> | AdapterFixture]> = [
    ['json-memory', createMemoryFixture],
    ['sqlite', createSqliteFixture],
    ['postgres', createPostgresFixture],
    ['redis', createRedisFixture],
    ['mongo', createMongoFixture],
];
const productionAdapterFactories = adapterFactories.filter(([name]) => name !== 'json-memory');

describe('history-free incremental exports', () => {
    it.each([
        { name: 'removal followed by alias recreation', entries: [[didA, true], ['did:mdip:z1', false]], expected: [] },
        { name: 'recreation followed by alias removal', entries: [[didA, false], ['did:mdip:z1', true]], expected: ['did:mdip:z1'] },
        { name: 'repeated alias removals', entries: [[didA, true], [didB, true], ['did:mdip:z1', true]], expected: [didB, 'did:mdip:z1'] },
        { name: 'recreation cancels only the matching suffix', entries: [[didA, true], [didB, true], ['did:mdip:z1', false]], expected: [didB] },
        { name: 'CID case is significant', entries: [['did:test:zA', true], ['did:mdip:za', false]], expected: ['did:test:zA'] },
    ])('handles $name without reading histories', async ({ entries, expected }) => {
        const changes: IndexChangeRecord[] = entries.map(([did, removed], index) => ({
            kind: 'did', seq: index + 1, did: did as string, removed: removed as boolean,
            event: withOperationHash(createEvent(did as string, eventA.time), String(index).repeat(64)),
        }));
        const read = jest.fn(async (): Promise<GatekeeperEvent[]> => { throw new Error('history read'); });
        const page = await buildIndexChangesResponse(
            changes, false, { includeOperations: true, includeDIDHistories: false },
            String(changes.length), read, 'epoch',
        );
        expect(page.dids).toStrictEqual(expected.map(did => ({ did, events: [], removed: true })));
        expect(page.operations!.map(record => record.seq)).toEqual(changes.filter(change => !change.removed).map(change => change.seq));
        expect(page.removedOperations!.map(record => record.seq)).toEqual(changes.filter(change => change.removed).map(change => change.seq));
        expect(read).not.toHaveBeenCalled();
    });

    it('preserves default alias canonicalization while suppressing stale opt-out removals', async () => {
        const changes: IndexChangeRecord[] = [
            { seq: 1, kind: 'did', did: didA, removed: true },
            { seq: 2, kind: 'did', did: 'did:mdip:z1', event: eventA },
        ];
        const read = jest.fn(async () => [eventA]);
        const standard = await buildIndexChangesResponse(changes, false, {}, '2', read, 'epoch');
        expect(standard.dids).toStrictEqual([{ did: didA, events: [eventA] }]);
        expect(read).toHaveBeenCalledTimes(1);
        read.mockClear();
        const omitted = await buildIndexChangesResponse(
            changes, false, { includeDIDHistories: false }, '2', read, 'epoch',
        );
        expect(omitted.dids).toStrictEqual([]);
        expect(omitted).not.toHaveProperty('operations');
        expect(omitted).not.toHaveProperty('removedOperations');
        expect(read).not.toHaveBeenCalled();
    });

    it('keeps metadata-only and empty pages without fabricating operations', async () => {
        const read = jest.fn(async (): Promise<GatekeeperEvent[]> => { throw new Error('history read'); });
        const options = { cursor: '4', includeOperations: true, includeDIDHistories: false };
        const page = await buildIndexChangesResponse([
            { seq: 5, kind: 'did', did: didA },
            { seq: 6, kind: 'did', did: didB, removed: true },
        ], true, options, '7', read, 'epoch');
        expect(page).toStrictEqual({
            mode: 'changes', indexEpoch: 'epoch', cursor: '6', checkpointCursor: '7', hasMore: true,
            dids: [{ did: didB, events: [], removed: true }], blocks: [], operations: [],
        });
        const empty = await buildIndexChangesResponse([], false, options, '7', read, 'epoch');
        expect(empty).toStrictEqual({
            mode: 'changes', indexEpoch: 'epoch', cursor: '4', checkpointCursor: '7', hasMore: false,
            dids: [], blocks: [], operations: [],
        });
        expect(read).not.toHaveBeenCalled();
    });

    it('avoids the 100 history reads required by the default export of 100 changed DIDs', async () => {
        const db = new DbJsonMemory('history-read-count');
        await db.start();
        for (let index = 0; index < 100; index += 1) {
            const did = `did:test:z${index}`;
            await db.addEvent(did, createEvent(did, eventA.time));
        }
        const reads = jest.spyOn(db, 'getEvents');
        try {
            const standard = await db.exportIndexChanges({ includeOperations: true });
            expect(reads).toHaveBeenCalledTimes(100);
            reads.mockClear().mockRejectedValue(new Error('history read'));
            const page = await db.exportIndexChanges({ includeOperations: true, includeDIDHistories: false });
            expect(page.dids).toStrictEqual([]);
            expect(page.operations).toHaveLength(100);
            expect({ ...page, dids: standard.dids }).toStrictEqual(standard);
            expect(reads).not.toHaveBeenCalled();
        } finally { reads.mockRestore(); await db.stop(); }
    });

    it('exports a single replacement without loading its 500-event history', async () => {
        const db = new DbJsonMemory('large-history');
        await db.start();
        const history = Array.from({ length: 500 }, (_, index) => {
            const event = createEvent(didA, eventA.time, index === 0 ? 'create' : 'update');
            return { ...event, operation: { ...event.operation, data: { historyOnly: index } } };
        });
        await db.setEvents(didA, history);
        const checkpoint = await db.exportIndexChanges();
        const latest = withOperationHash(createEvent(didA, eventA.time, 'update'), 'a'.repeat(64));
        latest.operation.doc = {
            didDocument: { id: didA }, didDocumentData: { current: true },
            mdip: { version: 1, type: 'agent', registry: 'local' },
        };
        await db.addEvent(didA, latest);
        const reads = jest.spyOn(db, 'getEvents').mockRejectedValue(new Error('history read'));
        try {
            const page = await db.exportIndexChanges({
                cursor: checkpoint.cursor, includeOperations: true, includeDIDHistories: false,
            });
            expect(page.dids).toStrictEqual([]);
            expect(page.operations).toHaveLength(1);
            expect(page.operations![0].event).toStrictEqual(latest);
            expect(JSON.stringify(page)).not.toContain('historyOnly');
            expect(reads).not.toHaveBeenCalled();
        } finally { reads.mockRestore(); await db.stop(); }
    });
});

describe.each([DbJson, DbJsonCache])('file-backed history omission with %p', Adapter => {
    it('inherits history omission without changing the persisted database', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-history-export-'));
        const db = new Adapter('test', folder);
        try {
            await db.start();
            await db.addEvent(didA, eventA);
            const before = fs.readFileSync(path.join(folder, 'test.json'), 'utf8');
            const read = jest.spyOn(db, 'getEvents').mockRejectedValue(new Error('history read'));
            try {
                const page = await db.exportIndexChanges({ includeOperations: true, includeDIDHistories: false });
                expect(page.dids).toStrictEqual([]);
                expect(page.operations![0].event).toStrictEqual(eventA);
                expect(read).not.toHaveBeenCalled();
                expect(fs.readFileSync(path.join(folder, 'test.json'), 'utf8')).toBe(before);
            } finally { read.mockRestore(); }
        } finally { await db.stop(); fs.rmSync(folder, { recursive: true, force: true }); }
    });
});

describe('Gatekeeper index export request parsing', () => {
    it('normalizes index export limits and numeric cursors', () => {
        expect(normalizeIndexExportLimit()).toBe(500);
        expect(normalizeIndexExportLimit(0)).toBe(500);
        expect(normalizeIndexExportLimit(-1)).toBe(500);
        expect(normalizeIndexExportLimit(25)).toBe(25);
        expect(normalizeIndexExportLimit(5_001)).toBe(5_000);

        expect(parseIndexExportCursor()).toBe(0);
        expect(parseIndexExportCursor(null)).toBe(0);
        expect(parseIndexExportCursor('not-a-number')).toBe(0);
        expect(parseIndexExportCursor('-1')).toBe(0);
        expect(parseIndexExportCursor('42')).toBe(42);
    });

    it('includes the checkpoint cursor on changes export responses', async () => {
        const response = await buildIndexChangesResponse(
            [],
            false,
            { cursor: '12', includeOperations: true },
            '9',
            async () => [],
            'epoch-test'
        );

        expect(response).toStrictEqual({
            mode: 'changes',
            indexEpoch: 'epoch-test',
            cursor: '12',
            checkpointCursor: '9',
            hasMore: false,
            dids: [],
            blocks: [],
            operations: [],
        });
    });

    it('builds snapshot pages from opaque page keys without loading extra keys', async () => {
        const getEvents = jest.fn(async (key: string) => {
            if (key === 'storage-z1') {
                return [{
                    ...eventA,
                    did: undefined,
                    operation: {
                        type: 'update',
                        did: didA,
                    },
                } as GatekeeperEvent];
            }

            return [];
        });

        const page = await buildIndexSnapshotResponseFromPageKeys(
            ['storage-z1', 'storage-z2'],
            getEvents,
            { cursor: 'previous-page', limit: 1 },
            '7',
            'epoch-test'
        );

        expect(page).toMatchObject({
            mode: 'snapshot',
            indexEpoch: 'epoch-test',
            cursor: 'storage-z1',
            checkpointCursor: '7',
            hasMore: true,
            blocks: [],
        });
        expect(page.dids.map(record => record.did)).toStrictEqual([didA]);
        expect(getEvents).toHaveBeenCalledWith('storage-z1');
        expect(getEvents).not.toHaveBeenCalledWith('storage-z2');

        const emptyPage = await buildIndexSnapshotResponseFromPageKeys(
            [],
            getEvents,
            { cursor: 'previous-page', limit: 1 },
            '7',
            'epoch-test'
        );

        expect(emptyPage.cursor).toBe('previous-page');
        expect(emptyPage.dids).toStrictEqual([]);
    });

    it('rejects snapshot export without an epoch provider before reading stored histories', async () => {
        const getAllKeys = jest.fn(async () => ['storage-key']);
        const getEvents = jest.fn(async () => [eventA]);

        await expect(exportIndexSnapshotFromAllKeysForLocalDb(getAllKeys, getEvents))
            .rejects.toThrow('Index export response missing indexEpoch');
        expect(getAllKeys).not.toHaveBeenCalled();
        expect(getEvents).not.toHaveBeenCalled();
    });

    it('keeps the local DB full-scan helper explicitly local and sorted by DID', async () => {
        const snapshot = await exportIndexSnapshotFromAllKeysForLocalDb(
            async () => ['storage-z2', 'storage-z1', 'storage-empty'],
            async (key: string) => {
                if (key === 'storage-z2') {
                    return [{
                        ...eventB,
                        did: undefined,
                        operation: {
                            type: 'update',
                            did: didB,
                        },
                    } as GatekeeperEvent];
                }
                if (key === 'storage-z1') {
                    return [{
                        ...eventA,
                        did: undefined,
                        operation: {
                            type: 'update',
                            did: didB,
                        },
                    } as GatekeeperEvent];
                }

                return [];
            },
            { limit: 10 },
            async () => '3',
            async () => 'epoch-test'
        );

        expect(snapshot).toMatchObject({
            mode: 'snapshot',
            indexEpoch: 'epoch-test',
            cursor: 'storage-empty',
            checkpointCursor: '3',
            hasMore: false,
            blocks: [],
        });
        expect(snapshot.dids.map(record => record.did)).toStrictEqual([didB, didB, 'storage-empty']);
    });

    it('parses snapshot continuation with an opaque cursor and checkpoint cursor', () => {
        expect(parseIndexExportRequest({
            mode: 'snapshot',
            cursor: 'opaque-page-token',
            checkpointCursor: '42',
            limit: 25,
        })).toStrictEqual({
            mode: 'snapshot',
            cursor: 'opaque-page-token',
            checkpointCursor: '42',
            limit: 25,
        });
    });

    it('rejects snapshot continuation without checkpoint cursor', () => {
        expect(() => parseIndexExportRequest({
            mode: 'snapshot',
            cursor: 'opaque-page-token',
        })).toThrow('checkpointCursor is required when continuing a snapshot');
    });

    it('rejects checkpoint cursor on an initial snapshot request', () => {
        expect(() => parseIndexExportRequest({
            mode: 'snapshot',
            checkpointCursor: '42',
        })).toThrow('checkpointCursor is only valid when continuing a snapshot');
    });

});

describe('Gatekeeper DB index snapshot export', () => {
    let db: DbJsonMemory;

    beforeEach(async () => {
        db = new DbJsonMemory('index-export-test');
        await db.resetDb();
    });

    it('returns DID event histories in stable DID order', async () => {
        const didA = 'did:test:z1';
        const didB = 'did:test:z2';

        await db.addEvent(didB, createEvent(didB, '2026-01-01T00:00:02.000Z'));
        await db.addEvent(didA, createEvent(didA, '2026-01-01T00:00:01.000Z'));
        await db.addEvent(didB, createEvent(didB, '2026-01-01T00:00:03.000Z', 'update'));

        const snapshot = await db.exportIndexSnapshot();

        expect(snapshot).toMatchObject({
            mode: 'snapshot',
            cursor: didB,
            hasMore: false,
            blocks: [],
        });
        expect(snapshot.dids.map(record => record.did)).toStrictEqual([didA, didB]);
        expect(snapshot.dids[0].events).toHaveLength(1);
        expect(snapshot.dids[1].events).toHaveLength(2);
        expect(snapshot).not.toHaveProperty('operations');
    });

    it('pages snapshots with an opaque cursor and limit', async () => {
        const didA = 'did:test:z1';
        const didB = 'did:test:z2';
        const didC = 'did:test:z3';

        await db.addEvent(didA, createEvent(didA, '2026-01-01T00:00:01.000Z'));
        await db.addEvent(didB, createEvent(didB, '2026-01-01T00:00:02.000Z'));
        await db.addEvent(didC, createEvent(didC, '2026-01-01T00:00:03.000Z'));

        const firstPage = await db.exportIndexSnapshot({ limit: 2 });

        expect(firstPage.hasMore).toBe(true);
        expect(firstPage.cursor).toBe(didB);
        expect(firstPage.dids.map(record => record.did)).toStrictEqual([didA, didB]);

        const secondPage = await db.exportIndexSnapshot({
            cursor: firstPage.cursor,
            limit: 2,
        });

        expect(secondPage.hasMore).toBe(false);
        expect(secondPage.cursor).toBe(didC);
        expect(secondPage.dids.map(record => record.did)).toStrictEqual([didC]);
    });

    it('passes snapshot cursor through as the only page token', async () => {
        const didA = 'did:test:z1';
        const didB = 'did:test:z2';

        await db.addEvent(didA, createEvent(didA, '2026-01-01T00:00:01.000Z'));
        await db.addEvent(didB, createEvent(didB, '2026-01-01T00:00:02.000Z'));

        const page = await db.exportIndexSnapshot({ cursor: didA });

        expect(page.cursor).toBe(didB);
        expect(page.dids.map(record => record.did)).toStrictEqual([didB]);
    });

    it('returns a stable snapshot checkpoint cursor', async () => {
        const didA = 'did:test:z1';
        const didB = 'did:test:z2';

        await db.addEvent(didA, createEvent(didA, '2026-01-01T00:00:01.000Z'));

        const firstPage = await db.exportIndexSnapshot({ limit: 1 });
        expect(firstPage.checkpointCursor).toBe('1');

        await db.addEvent(didB, createEvent(didB, '2026-01-01T00:00:02.000Z'));

        const nextPage = await db.exportIndexSnapshot({
            cursor: firstPage.cursor,
            checkpointCursor: firstPage.checkpointCursor,
            limit: 1,
        });

        expect(nextPage.checkpointCursor).toBe('1');
    });

    it('returns a stable index epoch until the DB is reset', async () => {
        const firstSnapshot = await db.exportIndexSnapshot();
        const secondSnapshot = await db.exportIndexSnapshot();

        expect(firstSnapshot.indexEpoch).toEqual(expect.any(String));
        expect(secondSnapshot.indexEpoch).toBe(firstSnapshot.indexEpoch);

        await db.resetDb();

        const resetSnapshot = await db.exportIndexSnapshot();
        expect(resetSnapshot.indexEpoch).toEqual(expect.any(String));
        expect(resetSnapshot.indexEpoch).not.toBe(firstSnapshot.indexEpoch);
    });

    it('returns changed DID histories and blocks from incremental export', async () => {
        const did = 'did:test:z1';
        const block = {
            height: 1,
            hash: 'block-1',
            time: 1770000000,
        };

        await db.addEvent(did, createEvent(did, '2026-01-01T00:00:01.000Z'));
        await db.addEvent(did, createEvent(did, '2026-01-01T00:00:02.000Z', 'update'));
        await db.addBlock('TFTC', block);

        const changes = await db.exportIndexChanges();

        expect(changes).toMatchObject({
            mode: 'changes',
            cursor: '3',
            checkpointCursor: '3',
            hasMore: false,
        });
        expect(changes.dids).toHaveLength(1);
        expect(changes.dids[0].did).toBe(did);
        expect(changes.dids[0]).not.toHaveProperty('removed');
        expect(changes.dids[0].events).toHaveLength(2);
        expect(changes).not.toHaveProperty('operations');

        const changesWithOperations = await db.exportIndexChanges({ includeOperations: true });

        expect(changesWithOperations.operations).toStrictEqual([
            {
                seq: 1,
                did,
                event: createEvent(did, '2026-01-01T00:00:01.000Z'),
                operationHash: undefined,
            },
            {
                seq: 2,
                did,
                event: createEvent(did, '2026-01-01T00:00:02.000Z', 'update'),
                operationHash: undefined,
            },
        ]);
        expect(changes.blocks).toStrictEqual([
            {
                registry: 'TFTC',
                block,
                removed: undefined,
            },
        ]);
    });

    it('canonicalizes prefix aliases in incremental DID histories', async () => {
        const canonicalDid = 'did:test:z1';
        const aliasDid = 'did:mdip:z1';
        const create = createEvent(canonicalDid, '2026-01-01T00:00:01.000Z');
        const update = createEvent(aliasDid, '2026-01-01T00:00:02.000Z', 'update');

        await db.addEvent(canonicalDid, create);
        await db.addEvent(aliasDid, update);

        const changes = await db.exportIndexChanges({ includeOperations: true });

        expect(changes.cursor).toBe('2');
        expect(changes.dids).toStrictEqual([{
            did: canonicalDid,
            events: [create, update],
        }]);
        expect(changes.operations?.map(record => record.did)).toStrictEqual([
            canonicalDid,
            aliasDid,
        ]);
    });

    it('pages incremental changes by cursor and limit', async () => {
        const didA = 'did:test:z1';
        const didB = 'did:test:z2';

        await db.addEvent(didA, createEvent(didA, '2026-01-01T00:00:01.000Z'));
        await db.addEvent(didB, createEvent(didB, '2026-01-01T00:00:02.000Z'));

        const firstPage = await db.exportIndexChanges({ limit: 1 });

        expect(firstPage.cursor).toBe('1');
        expect(firstPage.hasMore).toBe(true);
        expect(firstPage.dids.map(record => record.did)).toStrictEqual([didA]);

        const secondPage = await db.exportIndexChanges({
            cursor: firstPage.cursor,
            limit: 1,
        });

        expect(secondPage.cursor).toBe('2');
        expect(secondPage.hasMore).toBe(false);
        expect(secondPage.dids.map(record => record.did)).toStrictEqual([didB]);
    });

    it('marks deleted DID histories as removed in incremental export', async () => {
        const did = 'did:test:z1';

        await db.addEvent(did, createEvent(did, '2026-01-01T00:00:01.000Z'));
        const checkpoint = await db.exportIndexChanges();

        await db.deleteEvents(did);

        const changes = await db.exportIndexChanges({ cursor: checkpoint.cursor });

        expect(changes.dids).toStrictEqual([
            {
                did,
                events: [],
                removed: true,
            },
        ]);
    });
});

describe('Gatekeeper Postgres index change transaction rollback', () => {
    it('records an event and its index change in one query', async () => {
        const fixture = createPostgresFixture();
        const pool = (fixture.db as any).pool;
        const query = jest.fn(pool.query);
        const connect = jest.fn(pool.connect);
        pool.query = query;
        pool.connect = connect;
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await expect(fixture.db.addEvent(didC, eventC)).resolves.toBe(1);

        expect(query).toHaveBeenCalledTimes(1);
        expect(connect).not.toHaveBeenCalled();
        await expect(fixture.db.getEvents(didC)).resolves.toStrictEqual([eventC]);
    });

    it('rolls back addEvent when index change recording fails', async () => {
        const db = createPostgresIndexChangeFailureFixture();
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await expect(db.addEvent(didC, eventC)).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didC)).toStrictEqual([]);
    });

    it('rolls back setEvents when index change recording fails', async () => {
        const db = createPostgresIndexChangeFailureFixture();
        const eventAUpdate = createEvent(didA, '2026-01-01T00:00:04.000Z', 'update');

        await expect(db.setEvents(didA, [eventA, eventAUpdate])).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back deleteEvents when index change recording fails', async () => {
        const db = createPostgresIndexChangeFailureFixture();

        await expect(db.deleteEvents(didA)).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back addBlock when index change recording fails', async () => {
        const db = createPostgresIndexChangeFailureFixture();
        const block2: BlockInfo = {
            height: 8,
            hash: 'block-8',
            time: 1775037900,
        };

        await expect(db.addBlock('local', block2)).resolves.toBe(false);

        expect(await db.getBlock('local', block2.hash)).toBeNull();
    });
});

describe('Gatekeeper SQLite index change transaction rollback', () => {
    let fixture: AdapterFixture & { db: DbSqlite };

    beforeEach(async () => {
        fixture = await createSqliteIndexChangeFailureFixture();
    });

    afterEach(async () => {
        await fixture.cleanup?.();
    });

    it('rolls back addEvent when index change recording fails', async () => {
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await expect(fixture.db.addEvent(didC, eventC)).rejects.toThrow('index change insert failed');

        expect(await fixture.db.getEvents(didC)).toStrictEqual([]);
    });

    it('rolls back setEvents when index change recording fails', async () => {
        const eventAUpdate = createEvent(didA, '2026-01-01T00:00:04.000Z', 'update');

        await expect(fixture.db.setEvents(didA, [eventA, eventAUpdate])).rejects.toThrow('index change insert failed');

        expect(await fixture.db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back deleteEvents when index change recording fails', async () => {
        await expect(fixture.db.deleteEvents(didA)).rejects.toThrow('index change insert failed');

        expect(await fixture.db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back addBlock when index change recording fails', async () => {
        const block2: BlockInfo = {
            height: 8,
            hash: 'block-8',
            time: 1775037900,
        };

        await expect(fixture.db.addBlock('local', block2)).resolves.toBe(false);

        expect(await fixture.db.getBlock('local', block2.hash)).toBeNull();
    });
});

describe('Gatekeeper Redis index change atomic rollback', () => {
    it('rolls back addEvent when index change recording fails', async () => {
        const db = createRedisIndexChangeFailureFixture();
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await expect(db.addEvent(didC, eventC)).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didC)).toStrictEqual([]);
    });

    it('rolls back setEvents when index change recording fails', async () => {
        const db = createRedisIndexChangeFailureFixture();
        const eventAUpdate = createEvent(didA, '2026-01-01T00:00:04.000Z', 'update');

        await expect(db.setEvents(didA, [eventA, eventAUpdate])).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back deleteEvents when index change recording fails', async () => {
        const db = createRedisIndexChangeFailureFixture();

        await expect(db.deleteEvents(didA)).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back addBlock when index change recording fails', async () => {
        const db = createRedisIndexChangeFailureFixture();
        const block2: BlockInfo = {
            height: 8,
            hash: 'block-8',
            time: 1775037900,
        };

        await expect(db.addBlock('local', block2)).resolves.toBe(false);

        expect(await db.getBlock('local', block2.hash)).toBeNull();
    });
});

describe('Gatekeeper Mongo index change transaction rollback', () => {
    it('rolls back addEvent when index change recording fails', async () => {
        const db = createMongoIndexChangeFailureFixture();
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await expect(db.addEvent(didC, eventC)).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didC)).toStrictEqual([]);
    });

    it('rolls back setEvents when index change recording fails', async () => {
        const db = createMongoIndexChangeFailureFixture();
        const eventAUpdate = createEvent(didA, '2026-01-01T00:00:04.000Z', 'update');

        await expect(db.setEvents(didA, [eventA, eventAUpdate])).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back deleteEvents when index change recording fails', async () => {
        const db = createMongoIndexChangeFailureFixture();

        await expect(db.deleteEvents(didA)).rejects.toThrow('index change insert failed');

        expect(await db.getEvents(didA)).toStrictEqual([eventA]);
    });

    it('rolls back addBlock when index change recording fails', async () => {
        const db = createMongoIndexChangeFailureFixture();
        const block2: BlockInfo = {
            height: 8,
            hash: 'block-8',
            time: 1775037900,
        };

        await expect(db.addBlock('local', block2)).resolves.toBe(false);

        expect(await db.getBlock('local', block2.hash)).toBeNull();
    });
});

describe.each(adapterFactories)('Gatekeeper DB index export adapter: %s', (_name, createFixture) => {
    let fixture: AdapterFixture;

    beforeEach(async () => {
        fixture = await createFixture();
    });

    afterEach(async () => {
        await fixture.cleanup?.();
    });

    it.each([false, true])('omits histories while preserving the change ledger with includeOperations=%s', async includeOperations => {
        const removedDid = 'did:test:zRemoved';
        await fixture.db.addEvent(removedDid, withOperationHash(
            createEvent(removedDid, '2026-01-01T00:00:04.000Z'), 'A'.repeat(64),
        ));
        await fixture.db.deleteEvents(removedDid);
        const options = { includeOperations };
        const standard = await fixture.db.exportIndexChanges(options);
        expect(await fixture.db.exportIndexChanges({ ...options, includeDIDHistories: true })).toStrictEqual(standard);
        const reads = jest.spyOn(fixture.db, 'getEvents').mockRejectedValue(new Error('history must not be loaded'));
        try {
            const page = await fixture.db.exportIndexChanges({ ...options, includeDIDHistories: false });
            expect(page.dids).toStrictEqual([{ did: removedDid, events: [], removed: true }]);
            expect({ ...page, dids: standard.dids }).toStrictEqual(standard);
            expect(reads).not.toHaveBeenCalled();
        } finally { reads.mockRestore(); }
    });

    it('advances through history-free operation and block pages using raw change cursors', async () => {
        await fixture.db.addEvent('did:test:z3', createEvent('did:test:z3', '2026-01-01T00:00:04.000Z'));
        const reads = jest.spyOn(fixture.db, 'getEvents').mockRejectedValue(new Error('history must not be loaded'));
        try {
            const pages = [];
            let cursor: string | null = null;
            do {
                const page = await fixture.db.exportIndexChanges({
                    cursor, limit: 1, includeOperations: true, includeDIDHistories: false,
                });
                pages.push(page);
                expect(page.dids).toStrictEqual([]);
                expect(page.cursor).not.toBe(cursor);
                cursor = page.cursor;
                expect(pages.length).toBeLessThanOrEqual(4);
            } while (pages.at(-1)!.hasMore);
            expect(pages.map(page => page.cursor)).toEqual(['1', '2', '3', '4']);
            expect(pages.map(page => page.checkpointCursor)).toEqual(['4', '4', '4', '4']);
            expect(pages.map(page => page.operations!.length)).toEqual([1, 1, 0, 1]);
            expect(pages.map(page => page.blocks.length)).toEqual([0, 0, 1, 0]);
            expect(new Set(pages.map(page => page.indexEpoch)).size).toBe(1);
            expect(reads).not.toHaveBeenCalled();
        } finally { reads.mockRestore(); }
    });

    it('commits an event with its publication queues', async () => {
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await fixture.db.addEventAndQueue(didC, eventC, ['hyperswarm', 'TFTC']);

        await expect(fixture.db.getEvents(didC)).resolves.toStrictEqual([eventC]);
        await expect(fixture.db.getQueue('hyperswarm')).resolves.toStrictEqual([eventC.operation]);
        await expect(fixture.db.getQueue('TFTC')).resolves.toStrictEqual([eventC.operation]);
    });

    it('exports snapshots in stable DID order with cursor paging', async () => {
        const firstPage = await fixture.db.exportIndexSnapshot({ limit: 1 });

        expect(firstPage).toMatchObject({
            mode: 'snapshot',
            hasMore: true,
        });
        expect(firstPage.cursor).toEqual(expect.any(String));
        expect(firstPage.dids).toHaveLength(1);
        expect(firstPage.dids.map(record => record.did)).toStrictEqual([didA]);
        expect(firstPage.dids[0].events).toStrictEqual([eventA]);

        const secondPage = await fixture.db.exportIndexSnapshot({
            cursor: firstPage.cursor,
            limit: 1,
        });

        expect(secondPage).toMatchObject({
            mode: 'snapshot',
            hasMore: false,
        });
        expect(secondPage.cursor).toEqual(expect.any(String));
        expect(secondPage.dids).toHaveLength(1);
        expect(secondPage.dids.map(record => record.did)).toStrictEqual([didB]);
        expect(secondPage.dids[0].events).toStrictEqual([eventB]);
    });

    it('keeps the snapshot checkpoint cursor stable across continuation pages', async () => {
        const firstPage = await fixture.db.exportIndexSnapshot({ limit: 1 });
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');

        await fixture.db.addEvent(didC, eventC);

        const secondPage = await fixture.db.exportIndexSnapshot({
            cursor: firstPage.cursor,
            checkpointCursor: firstPage.checkpointCursor,
            limit: 1,
        });

        expect(secondPage.checkpointCursor).toBe(firstPage.checkpointCursor);
        expect(secondPage.dids.map(record => record.did)).toStrictEqual([didB]);
    });

    it('exports incremental changes after the saved cursor', async () => {
        const firstPage = await fixture.db.exportIndexChanges({
            cursor: '1',
            limit: 1,
        });

        expect(firstPage).toMatchObject({
            mode: 'changes',
            cursor: '2',
            checkpointCursor: '3',
            hasMore: true,
        });
        expect(firstPage.dids.map(record => record.did)).toStrictEqual([didB]);
        expect(firstPage.dids[0].events).toStrictEqual([eventB]);

        const secondPage = await fixture.db.exportIndexChanges({
            cursor: firstPage.cursor,
            limit: 2,
        });

        expect(secondPage).toMatchObject({
            mode: 'changes',
            cursor: '3',
            checkpointCursor: '3',
            hasMore: false,
        });
        expect(secondPage.dids).toStrictEqual([]);
        expect(secondPage.blocks).toHaveLength(1);
        expect(secondPage.blocks[0]).toMatchObject({
            registry: 'local',
            block,
        });
    });

    it('exports operation rows in accepted order without block rows', async () => {
        const checkpoint = await fixture.db.exportIndexChanges();
        const didC = 'did:test:z3';
        const firstEvent = withOperationHash(
            createEvent(didC, '2026-01-01T00:00:03.000Z'),
            'operation-hash-z3-1'
        );
        const secondEvent = createEvent(didC, '2026-01-01T00:00:04.000Z', 'update');
        const block2: BlockInfo = {
            height: 8,
            hash: 'block-8',
            time: 1775037900,
        };

        await fixture.db.addEvent(didC, firstEvent);
        await fixture.db.addEvent(didC, secondEvent);
        await fixture.db.addBlock('local', block2);

        const changes = await fixture.db.exportIndexChanges({
            cursor: checkpoint.cursor,
            limit: 10,
            includeOperations: true,
        });

        expect(changes).toMatchObject({
            mode: 'changes',
            cursor: '6',
            checkpointCursor: '6',
            hasMore: false,
        });
        expect(changes.dids).toStrictEqual([
            {
                did: didC,
                events: [firstEvent, secondEvent],
            },
        ]);
        expect(changes.operations).toStrictEqual([
            {
                seq: 4,
                did: didC,
                event: firstEvent,
                operationHash: 'operation-hash-z3-1',
            },
            {
                seq: 5,
                did: didC,
                event: secondEvent,
                operationHash: undefined,
            },
        ]);
        expect(changes.blocks).toHaveLength(1);
        expect(changes.blocks[0]).toMatchObject({
            registry: 'local',
            block: block2,
        });
    });

    it('exports deleted operation hashes in paged change order', async () => {
        const didC = 'did:test:z3';
        const firstHash = 'A'.repeat(64);
        const secondHash = 'b'.repeat(64);
        await fixture.db.addEvent(
            didC,
            withOperationHash(createEvent(didC, '2026-01-01T00:00:03.000Z'), firstHash),
        );
        await fixture.db.addEvent(
            didC,
            withOperationHash(createEvent(didC, '2026-01-01T00:00:04.000Z', 'update'), secondHash),
        );
        const checkpoint = await fixture.db.exportIndexChanges();

        await fixture.db.deleteEvents(didC);

        const firstPage = await fixture.db.exportIndexChanges({
            cursor: checkpoint.cursor,
            limit: 1,
            includeOperations: true,
        });
        expect(firstPage).toMatchObject({
            hasMore: true,
            operations: [],
            removedOperations: [{
                did: didC,
                operationHash: firstHash.toLowerCase(),
            }],
        });

        const secondPage = await fixture.db.exportIndexChanges({
            cursor: firstPage.cursor,
            limit: 1,
            includeOperations: true,
        });
        expect(secondPage).toMatchObject({
            hasMore: false,
            operations: [],
            removedOperations: [{
                did: didC,
                operationHash: secondHash,
            }],
        });
        expect(Number(secondPage.cursor)).toBe(Number(firstPage.cursor) + 1);
    });

    it('records index changes for every accepted mutation type', async () => {
        const checkpoint = await fixture.db.exportIndexChanges();
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');
        const eventAUpdate = createEvent(didA, '2026-01-01T00:00:04.000Z', 'update');
        const block2: BlockInfo = {
            height: 8,
            hash: 'block-8',
            time: 1775037900,
        };

        await fixture.db.addEvent(didC, eventC);
        await fixture.db.setEvents(didA, [eventA, eventAUpdate]);
        await fixture.db.deleteEvents(didB);
        await fixture.db.addBlock('local', block2);

        const changes = await fixture.db.exportIndexChanges({
            cursor: checkpoint.cursor,
            limit: 10,
        });

        expect(changes).toMatchObject({
            mode: 'changes',
            cursor: '7',
            checkpointCursor: '7',
            hasMore: false,
        });
        expect(changes.dids).toStrictEqual([
            {
                did: didC,
                events: [eventC],
            },
            {
                did: didA,
                events: [eventA, eventAUpdate],
            },
            {
                did: didB,
                events: [],
                removed: true,
            },
        ]);
        expect(changes).not.toHaveProperty('operations');

        const changesWithOperations = await fixture.db.exportIndexChanges({
            cursor: checkpoint.cursor,
            limit: 10,
            includeOperations: true,
        });

        expect(changesWithOperations.operations).toStrictEqual([
            {
                seq: 4,
                did: didC,
                event: eventC,
                operationHash: undefined,
            },
        ]);
        expect(changes.blocks).toHaveLength(1);
        expect(changes.blocks[0]).toMatchObject({
            registry: 'local',
            block: block2,
        });
    });

    it('records only explicit operation events from setEvents replacements', async () => {
        const checkpoint = await fixture.db.exportIndexChanges();
        const eventAUpdate = createEvent(didA, '2026-01-01T00:00:04.000Z', 'update');

        await fixture.db.setEvents(didA, [eventA, eventAUpdate], {
            operationEvents: [eventAUpdate],
        });

        const changesWithOperations = await fixture.db.exportIndexChanges({
            cursor: checkpoint.cursor,
            limit: 10,
            includeOperations: true,
        });

        expect(changesWithOperations).toMatchObject({
            mode: 'changes',
            cursor: '4',
            checkpointCursor: '4',
            hasMore: false,
        });
        expect(changesWithOperations.dids).toStrictEqual([
            {
                did: didA,
                events: [eventA, eventAUpdate],
            },
        ]);
        expect(changesWithOperations.operations).toStrictEqual([
            {
                seq: 4,
                did: didA,
                event: eventAUpdate,
                operationHash: undefined,
            },
        ]);
    });
});

describe.each(productionAdapterFactories)('Gatekeeper production snapshot export adapter: %s', (_name, createFixture) => {
    let fixture: AdapterFixture;

    beforeEach(async () => {
        fixture = await createFixture();
    });

    afterEach(async () => {
        await fixture.cleanup?.();
    });

    it('loads DID events only for the current snapshot page', async () => {
        const loadedKeys: string[] = [];
        const originalGetEvents = fixture.db.getEvents.bind(fixture.db);
        fixture.db.getEvents = async (did: string) => {
            loadedKeys.push(did);
            return originalGetEvents(did);
        };

        const firstPage = await fixture.db.exportIndexSnapshot({ limit: 1 });

        expect(firstPage.hasMore).toBe(true);
        expect(firstPage.dids.map(record => record.did)).toStrictEqual([didA]);
        expect(loadedKeys).toStrictEqual(['z1']);
    });
});

describe('Gatekeeper SQLite index change schema migration', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-sqlite-index-migration-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('adds missing event column without breaking old incremental rows', async () => {
        const file = path.join(tempDir, 'sqlite.db');
        const oldDb = await sqlite.open({
            filename: file,
            driver: sqlite3.Database,
        });

        await oldDb.exec(`
            CREATE TABLE dids (
                id TEXT PRIMARY KEY,
                events TEXT
            );
            CREATE TABLE queue (
                id TEXT PRIMARY KEY,
                ops TEXT
            );
            CREATE TABLE index_changes (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                did TEXT,
                registry TEXT,
                block TEXT,
                removed INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE blocks (
                registry TEXT NOT NULL,
                hash TEXT NOT NULL,
                height INTEGER NOT NULL,
                time TEXT NOT NULL,
                txns INTEGER NOT NULL,
                PRIMARY KEY (registry, hash)
            );
        `);
        await oldDb.run(
            'INSERT INTO dids(id, events) VALUES(?, ?)',
            'z1',
            JSON.stringify([eventA])
        );
        await oldDb.run(
            'INSERT INTO index_changes(kind, did, removed) VALUES(?, ?, ?)',
            'did',
            didA,
            0
        );
        await oldDb.close();

        const db = new DbSqlite('sqlite', tempDir);
        await db.start();

        try {
            const columns = await (db as any).db.all('PRAGMA table_info(index_changes)') as { name: string }[];
            expect(columns.map(column => column.name)).toContain('event');

            await expect(db.exportIndexChanges({ includeOperations: true })).resolves.toMatchObject({
                mode: 'changes',
                cursor: '1',
                checkpointCursor: '1',
                hasMore: false,
                dids: [
                    {
                        did: didA,
                        events: [eventA],
                    },
                ],
                operations: [],
            });

            const eventBUpdate = createEvent(didB, '2026-01-01T00:00:02.000Z', 'update');
            await db.addEvent(didB, eventBUpdate);

            const changes = await db.exportIndexChanges({
                cursor: '1',
                includeOperations: true,
            });

            expect(changes.operations).toStrictEqual([
                {
                    seq: 2,
                    did: didB,
                    event: eventBUpdate,
                    operationHash: undefined,
                },
            ]);
        } finally {
            await db.stop();
        }
    });
});

describe('Gatekeeper Redis DID snapshot index', () => {
    it('exports snapshots without Redis KEYS', async () => {
        const fixture = createRedisFixture();

        await expect(fixture.db.exportIndexSnapshot({ limit: 1 })).resolves.toMatchObject({
            mode: 'snapshot',
            hasMore: true,
        });
        await expect(fixture.db.getAllKeys()).resolves.toStrictEqual(['z1', 'z2']);
    });

    it('resets Redis by scanning only the configured namespace', async () => {
        const fixture = createRedisFixture();

        expect(await fixture.db.resetDb()).toBeGreaterThan(0);
        await expect(fixture.db.getEvents(didA)).resolves.toStrictEqual([]);
    });

    it('rebuilds the DID index on start when the index is missing', async () => {
        const dbName = 'redis-startup-index-rebuild';
        const didIndexKey = `${dbName}/index/dids`;
        const rebuildKey = `${didIndexKey}:rebuild`;
        const lists = new Map<string, string[]>([
            [`${dbName}/dids/z2`, [JSON.stringify(eventB)]],
            [`${dbName}/dids/z1`, [JSON.stringify(eventA)]],
        ]);
        const strings = new Map<string, string>();
        const zsets = new Map<string, Map<string, number>>([
            [rebuildKey, new Map([['stale', 0]])],
        ]);
        const scanMatches: string[] = [];
        const redis = {
            on: jest.fn(),
            ping: async () => 'PONG',
            removeAllListeners: jest.fn(),
            type: async (key: string) => zsets.has(key)
                ? 'zset'
                : (strings.has(key) ? 'string' : 'none'),
            lrange: async () => [],
            get: async (key: string) => strings.get(key) ?? null,
            set: async (key: string, value: string | number) => {
                strings.set(key, String(value));
                return 'OK';
            },
            del: async (...keys: string[]) => {
                let removed = 0;
                for (const key of keys) {
                    if (lists.delete(key)) {
                        removed += 1;
                    }
                    if (strings.delete(key)) {
                        removed += 1;
                    }
                    if (zsets.delete(key)) {
                        removed += 1;
                    }
                }
                return removed;
            },
            scan: async (_cursor: string, _match: string, pattern: string) => {
                scanMatches.push(pattern);
                return ['0', Array.from(lists.keys())];
            },
            zadd: async (key: string, score: number | string, member: string) => {
                const zset = zsets.get(key) ?? new Map<string, number>();
                const existed = zset.has(member);
                zset.set(member, Number(score));
                zsets.set(key, zset);
                return existed ? 0 : 1;
            },
            renamenx: async (source: string, target: string) => {
                if (zsets.has(target) || strings.has(target) || lists.has(target)) {
                    return 0;
                }

                const zset = zsets.get(source);
                if (!zset) {
                    throw new Error('missing rebuild key');
                }

                zsets.set(target, zset);
                zsets.delete(source);
                return 1;
            },
            quit: async () => undefined,
        };
        jest.resetModules();
        jest.unstable_mockModule('ioredis', () => ({
            Redis: jest.fn(() => redis),
        }));
        const { default: MockedDbRedis } = await import('@mdip/gatekeeper/db/redis.ts');
        const db = new MockedDbRedis(dbName);
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(Array.from(zsets.get(didIndexKey)?.keys() ?? []).sort()).toStrictEqual(['z1', 'z2']);
        expect(zsets.has(rebuildKey)).toBe(false);
        expect(scanMatches).toStrictEqual([`${dbName}/dids/*`]);
        expect(didIndexKey.startsWith(`${dbName}/dids/`)).toBe(false);

        jest.dontMock('ioredis');
        jest.resetModules();
    });

    it('skips publishing a rebuilt Redis DID index when no DID keys exist', async () => {
        const dbName = 'redis-startup-index-empty';
        const didIndexKey = `${dbName}/index/dids`;
        const rebuildKey = `${didIndexKey}:rebuild`;
        const del = jest.fn(async () => 0);
        const renamenx = jest.fn();
        const redis = {
            on: jest.fn(),
            ping: async () => 'PONG',
            removeAllListeners: jest.fn(),
            get: async () => null,
            set: async () => 'OK',
            type: async () => 'none',
            del,
            scan: async () => ['0', [
                `${dbName}/dids/`,
                `${dbName}/dids/nested/id`,
                `${dbName}/index/dids`,
            ]],
            zadd: jest.fn(),
            renamenx,
            quit: async () => undefined,
        };
        jest.resetModules();
        jest.unstable_mockModule('ioredis', () => ({
            Redis: jest.fn(() => redis),
        }));
        const { default: MockedDbRedis } = await import('@mdip/gatekeeper/db/redis.ts');
        const db = new MockedDbRedis(dbName);
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(del).toHaveBeenCalledWith(rebuildKey);
        expect(renamenx).not.toHaveBeenCalled();

        jest.dontMock('ioredis');
        jest.resetModules();
    });

    it('leaves an existing Redis DID index untouched on startup', async () => {
        const dbName = 'redis-startup-index-existing';
        const didIndexKey = `${dbName}/index/dids`;
        const redis = {
            on: jest.fn(),
            ping: async () => 'PONG',
            removeAllListeners: jest.fn(),
            get: async () => null,
            set: async () => 'OK',
            type: async (key: string) => key === didIndexKey ? 'zset' : 'none',
            del: jest.fn(),
            scan: jest.fn(),
            renamenx: jest.fn(),
            quit: async () => undefined,
        };
        jest.resetModules();
        jest.unstable_mockModule('ioredis', () => ({
            Redis: jest.fn(() => redis),
        }));
        const { default: MockedDbRedis } = await import('@mdip/gatekeeper/db/redis.ts');
        const db = new MockedDbRedis(dbName);
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(redis.scan).not.toHaveBeenCalled();
        expect(redis.renamenx).not.toHaveBeenCalled();

        jest.dontMock('ioredis');
        jest.resetModules();
    });

    it('rejects Redis startup when the existing DID index key has the wrong type', async () => {
        const dbName = 'redis-startup-index-wrong-type';
        const redis = {
            on: jest.fn(),
            ping: async () => 'PONG',
            removeAllListeners: jest.fn(),
            type: async () => 'string',
            quit: async () => undefined,
        };
        jest.resetModules();
        jest.unstable_mockModule('ioredis', () => ({
            Redis: jest.fn(() => redis),
        }));
        const { default: MockedDbRedis } = await import('@mdip/gatekeeper/db/redis.ts');
        const db = new MockedDbRedis(dbName);
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await expect(db.start()).rejects.toThrow(
            `Unsupported Redis DID index key type for ${dbName}/index/dids: string`
        );

        jest.dontMock('ioredis');
        jest.resetModules();
    });

    it('fails Redis startup if another starter publishes an invalid DID index key', async () => {
        const dbName = 'redis-startup-index-invalid-race';
        const didIndexKey = `${dbName}/index/dids`;
        let indexPublished = false;
        const redis = {
            on: jest.fn(),
            ping: async () => 'PONG',
            removeAllListeners: jest.fn(),
            type: async (key: string) => {
                if (key === didIndexKey && indexPublished) {
                    return 'string';
                }

                return 'none';
            },
            del: async () => 0,
            scan: async () => ['0', [`${dbName}/dids/z1`]],
            zadd: async () => 1,
            renamenx: async () => {
                indexPublished = true;
                return 0;
            },
            quit: jest.fn(async () => undefined),
        };
        jest.resetModules();
        jest.unstable_mockModule('ioredis', () => ({
            Redis: jest.fn(() => redis),
        }));
        const { default: MockedDbRedis } = await import('@mdip/gatekeeper/db/redis.ts');
        const db = new MockedDbRedis(dbName);
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await expect(db.start()).rejects.toThrow(`Unsupported Redis DID index key type for ${didIndexKey}: string`);
        expect(redis.quit).toHaveBeenCalledTimes(1);

        jest.dontMock('ioredis');
        jest.resetModules();
    });

    it('discards rebuilt Redis DID index if another starter publishes first', async () => {
        const dbName = 'redis-startup-index-race';
        const didIndexKey = `${dbName}/index/dids`;
        const rebuildKey = `${didIndexKey}:rebuild`;
        const lists = new Map<string, string[]>([
            [`${dbName}/dids/z2`, [JSON.stringify(eventB)]],
            [`${dbName}/dids/z1`, [JSON.stringify(eventA)]],
        ]);
        const zsets = new Map<string, Map<string, number>>();
        const redis = {
            on: jest.fn(),
            ping: async () => 'PONG',
            removeAllListeners: jest.fn(),
            get: async () => null,
            set: async () => 'OK',
            type: async (key: string) => zsets.has(key) ? 'zset' : 'none',
            del: async (...keys: string[]) => {
                let removed = 0;
                for (const key of keys) {
                    if (zsets.delete(key)) {
                        removed += 1;
                    }
                }
                return removed;
            },
            scan: async () => ['0', Array.from(lists.keys())],
            zadd: async (key: string, score: number | string, member: string) => {
                const zset = zsets.get(key) ?? new Map<string, number>();
                const existed = zset.has(member);
                zset.set(member, Number(score));
                zsets.set(key, zset);
                return existed ? 0 : 1;
            },
            renamenx: async () => {
                zsets.set(didIndexKey, new Map([['z1', 0], ['z2', 0]]));
                return 0;
            },
            quit: async () => undefined,
        };
        jest.resetModules();
        jest.unstable_mockModule('ioredis', () => ({
            Redis: jest.fn(() => redis),
        }));
        const { default: MockedDbRedis } = await import('@mdip/gatekeeper/db/redis.ts');
        const db = new MockedDbRedis(dbName);
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(Array.from(zsets.get(didIndexKey)?.keys() ?? []).sort()).toStrictEqual(['z1', 'z2']);
        expect(zsets.has(rebuildKey)).toBe(false);

        jest.dontMock('ioredis');
        jest.resetModules();
    });

    it('maintains the DID index on add, set, and delete', async () => {
        const fixture = createRedisFixture();
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');
        const didD = 'did:test:z4';
        const eventD = createEvent(didD, '2026-01-01T00:00:04.000Z');

        await fixture.db.addEvent(didC, eventC);
        await fixture.db.setEvents(didD, [eventD]);
        await fixture.db.deleteEvents(didA);

        const snapshot = await fixture.db.exportIndexSnapshot({ limit: 10 });

        expect(snapshot.hasMore).toBe(false);
        expect(snapshot.dids.map(record => record.did)).toStrictEqual([didB, didC, didD]);
        expect(snapshot.dids.map(record => record.events)).toStrictEqual([[eventB], [eventC], [eventD]]);
    });
});

describe('Gatekeeper DB startup and guard behavior', () => {
    it('resets Postgres index change storage with the rest of the namespace', async () => {
        const fixture = createPostgresFixture();

        await expect(fixture.db.resetDb()).resolves.toBeUndefined();
        await fixture.cleanup?.();
    });

    it('cleans up Mongo startup when transaction support is unavailable', async () => {
        const close = jest.fn(async () => undefined);
        const client = {
            connect: jest.fn(async () => undefined),
            close,
            db: jest.fn(() => ({
                command: jest.fn(async () => ({})),
            })),
        };
        jest.resetModules();
        jest.unstable_mockModule('mongodb', () => ({
            MongoClient: jest.fn(() => client),
        }));
        const { default: MockedDbMongo } = await import('@mdip/gatekeeper/db/mongo.ts');
        const db = new MockedDbMongo('mongo-startup-failure');
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await expect(db.start()).rejects.toThrow('MongoDB transactions require a replica set');
        expect(close).toHaveBeenCalledTimes(1);

        jest.dontMock('mongodb');
        jest.resetModules();
    });

    it('starts, repairs deployed Mongo indexes, resets, and stops with transaction-capable topology', async () => {
        const deletedCollections: string[] = [];
        const droppedIndexes: { collection: string; index: string }[] = [];
        const counterUpdates: unknown[][] = [];
        const createIndex = jest.fn(async () => undefined);
        const close = jest.fn(async () => undefined);
        const indexesByCollection: Record<string, unknown[]> = {
            dids: [{ name: 'id_1', key: { id: 1 } }],
        };
        const appDb = {
            collection: (name: string) => ({
                deleteOne: async () => ({ deletedCount: 1 }),
                indexes: async () => {
                    const indexes = indexesByCollection[name];
                    if (!indexes) {
                        throw { code: 26, codeName: 'NamespaceNotFound' };
                    }
                    return indexes;
                },
                createIndex,
                dropIndex: async (index: string) => {
                    droppedIndexes.push({ collection: name, index });
                },
                deleteMany: async () => {
                    deletedCollections.push(name);
                    return { deletedCount: 1 };
                },
                find: () => ({
                    sort: () => ({
                        limit: () => ({
                            next: async () => null,
                        }),
                    }),
                }),
                findOne: async () => null,
                updateOne: async (...args: unknown[]) => {
                    if (name === 'counters') {
                        counterUpdates.push(args);
                    }
                    return { modifiedCount: 0, upsertedCount: 1 };
                },
            }),
        };
        const adminDb = {
            command: jest.fn(async () => ({ setName: 'rs0' })),
        };
        const client = {
            startSession: () => ({ withTransaction: (callback: () => Promise<unknown>) => callback(), endSession: async () => undefined }),
            connect: jest.fn(async () => undefined),
            close,
            db: jest.fn((name: string) => name === 'admin' ? adminDb : appDb),
        };
        jest.resetModules();
        jest.unstable_mockModule('mongodb', () => ({
            MongoClient: jest.fn(() => client),
        }));
        const { default: MockedDbMongo } = await import('@mdip/gatekeeper/db/mongo.ts');
        const db = new MockedDbMongo('mongo-startup-success');
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.resetDb();
        await db.stop();

        expect(createIndex).toHaveBeenCalledTimes(7);
        expect(createIndex).toHaveBeenCalledWith(
            { id: 1 },
            { name: 'dids_id_unique', unique: true }
        );
        expect(createIndex).toHaveBeenCalledWith(
            { id: 1 },
            { name: 'queue_id_unique', unique: true }
        );
        expect(createIndex).toHaveBeenCalledWith(
            { id: 1 },
            { name: 'metadata_id_unique', unique: true }
        );
        expect(droppedIndexes).toStrictEqual([{ collection: 'dids', index: 'id_1' }]);
        expect(counterUpdates).toStrictEqual([[
            { id: 'indexSeq' },
            { $set: { value: 0 } },
            { upsert: true },
        ]]);
        expect(deletedCollections).toStrictEqual([
            'lifecycle',
            'dids',
            'queue',
            'blocks',
            'index_changes',
            'counters',
        ]);
        expect(close).toHaveBeenCalledTimes(1);

        jest.dontMock('mongodb');
        jest.resetModules();
    });

    it('merges duplicate Mongo publication queues before creating the unique index', async () => {
        const session = {
            withTransaction: async (callback: () => Promise<unknown>) => callback(),
            endSession: async () => undefined,
        };
        const deleteMany = jest.fn(async () => ({ deletedCount: 2 }));
        const insertOne = jest.fn(async () => ({ acknowledged: true }));
        let queueIndexAttempts = 0;
        const appDb = {
            collection: (name: string) => ({
                indexes: async () => [],
                createIndex: async () => {
                    if (name === 'queue' && queueIndexAttempts++ === 0) {
                        throw { code: 11000 };
                    }
                },
                aggregate: () => ({
                    toArray: async () => name === 'queue'
                        ? [{
                            _id: 'TFTC',
                            operationBatches: [[eventA.operation], [eventB.operation]],
                            count: 2,
                        }]
                        : [],
                }),
                deleteMany,
                insertOne,
                find: () => ({
                    sort: () => ({
                        limit: () => ({
                            next: async () => null,
                        }),
                    }),
                }),
                findOne: async () => null,
                updateOne: async () => ({ modifiedCount: 0, upsertedCount: 1 }),
            }),
        };
        const client = {
            connect: jest.fn(async () => undefined),
            close: jest.fn(async () => undefined),
            startSession: jest.fn(() => session),
            db: jest.fn((name: string) => name === 'admin'
                ? { command: jest.fn(async () => ({ setName: 'rs0' })) }
                : appDb),
        };
        jest.resetModules();
        jest.unstable_mockModule('mongodb', () => ({
            MongoClient: jest.fn(() => client),
        }));
        const { default: MockedDbMongo } = await import('@mdip/gatekeeper/db/mongo.ts');
        const db = new MockedDbMongo('mongo-queue-upgrade');
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(deleteMany).toHaveBeenCalledWith({ id: 'TFTC' }, { session });
        expect(insertOne).toHaveBeenCalledWith({
            id: 'TFTC',
            ops: [eventA.operation, eventB.operation],
        }, { session });
        expect(queueIndexAttempts).toBe(2);

        jest.dontMock('mongodb');
        jest.resetModules();
    });

    it('initializes Mongo index sequence counter from existing index changes', async () => {
        const counterUpdates: unknown[][] = [];
        const client = {
            connect: jest.fn(async () => undefined),
            close: jest.fn(async () => undefined),
            db: jest.fn((name: string) => name === 'admin'
                ? { command: jest.fn(async () => ({ setName: 'rs0' })) }
                : {
                    collection: (collectionName: string) => ({
                        indexes: async () => [],
                        createIndex: jest.fn(async () => undefined),
                        find: () => ({
                            sort: () => ({
                                limit: () => ({
                                    next: async () => collectionName === 'index_changes'
                                        ? { seq: 12 }
                                        : null,
                                }),
                            }),
                        }),
                        findOne: async () => collectionName === 'counters'
                            ? { id: 'indexSeq', value: 5 }
                            : null,
                        updateOne: async (...args: unknown[]) => {
                            if (collectionName === 'counters') {
                                counterUpdates.push(args);
                            }
                            return { modifiedCount: 1, upsertedCount: 0 };
                        },
                    }),
                }),
        };
        jest.resetModules();
        jest.unstable_mockModule('mongodb', () => ({
            MongoClient: jest.fn(() => client),
        }));
        const { default: MockedDbMongo } = await import('@mdip/gatekeeper/db/mongo.ts');
        const db = new MockedDbMongo('mongo-counter-upgrade');
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(counterUpdates).toStrictEqual([[
            { id: 'indexSeq' },
            { $set: { value: 12 } },
            { upsert: true },
        ]]);

        jest.dontMock('mongodb');
        jest.resetModules();
    });

    it('does not lower Mongo index sequence counter when it is already ahead', async () => {
        const counterUpdates: unknown[][] = [];
        const client = {
            connect: jest.fn(async () => undefined),
            close: jest.fn(async () => undefined),
            db: jest.fn((name: string) => name === 'admin'
                ? { command: jest.fn(async () => ({ setName: 'rs0' })) }
                : {
                    collection: (collectionName: string) => ({
                        indexes: async () => [],
                        createIndex: jest.fn(async () => undefined),
                        find: () => ({
                            sort: () => ({
                                limit: () => ({
                                    next: async () => collectionName === 'index_changes'
                                        ? { seq: 12 }
                                        : null,
                                }),
                            }),
                        }),
                        findOne: async () => collectionName === 'counters'
                            ? { id: 'indexSeq', value: 20 }
                            : null,
                        updateOne: async (...args: unknown[]) => {
                            if (collectionName === 'counters') {
                                counterUpdates.push(args);
                            }
                            return { modifiedCount: 1, upsertedCount: 0 };
                        },
                    }),
                }),
        };
        jest.resetModules();
        jest.unstable_mockModule('mongodb', () => ({
            MongoClient: jest.fn(() => client),
        }));
        const { default: MockedDbMongo } = await import('@mdip/gatekeeper/db/mongo.ts');
        const db = new MockedDbMongo('mongo-counter-no-op');
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();
        await db.stop();

        expect(counterUpdates).toStrictEqual([]);

        jest.dontMock('mongodb');
        jest.resetModules();
    });

    it('upgrades a Mongo 1.4.0 shape and starts post-upgrade changes at sequence 1', async () => {
        const didC = 'did:test:z3';
        const eventC = createEvent(didC, '2026-01-01T00:00:03.000Z');
        const createdIndexes: { collection: string; key: unknown; options: unknown }[] = [];
        const existingCollections = new Set(['dids', 'queue', 'blocks']);
        const eventsByKey = new Map<string, GatekeeperEvent[]>([
            ['z1', [eventA]],
            ['z2', [eventB]],
        ]);
        const changes: IndexChangeRecord[] = [];
        let indexSeq = 0;
        let indexEpoch: string | null = null;

        const appDb = {
            collection: (collectionName: string) => ({
                deleteOne: async () => ({ deletedCount: 0 }),
                deleteMany: async () => ({ deletedCount: 0 }),
                indexes: async () => {
                    if (!existingCollections.has(collectionName)) {
                        throw { code: 26, codeName: 'NamespaceNotFound' };
                    }
                    return [];
                },
                createIndex: async (key: unknown, options: unknown) => {
                    existingCollections.add(collectionName);
                    createdIndexes.push({ collection: collectionName, key, options });
                    return `${collectionName}_index`;
                },
                dropIndex: async () => undefined,
                find: (query: { id?: { $gt?: string }; seq?: { $gt?: number } } = {}) => {
                    let limit = Infinity;
                    const chain = {
                        sort: () => chain,
                        limit: (nextLimit: number) => {
                            limit = nextLimit;
                            return chain;
                        },
                        next: async () => {
                            if (collectionName !== 'index_changes') {
                                return null;
                            }

                            return changes
                                .slice()
                                .sort((a, b) => b.seq - a.seq)[0] ?? null;
                        },
                        toArray: async () => {
                            if (collectionName === 'dids') {
                                const cursor = query.id?.$gt ?? null;
                                return Array.from(eventsByKey.keys())
                                    .sort()
                                    .filter(id => !cursor || id > cursor)
                                    .slice(0, limit)
                                    .map(id => ({ id, events: eventsByKey.get(id) }));
                            }

                            if (collectionName === 'index_changes') {
                                const afterSeq = query.seq?.$gt ?? 0;
                                return changes
                                    .filter(change => change.seq > afterSeq)
                                    .sort((a, b) => a.seq - b.seq)
                                    .slice(0, limit);
                            }

                            return [];
                        },
                    };

                    return chain;
                },
                findOne: async ({ id }: { id: string }) => {
                    if (collectionName === 'dids') {
                        return {
                            id,
                            events: eventsByKey.get(id) ?? [],
                        };
                    }

                    if (collectionName === 'counters' && id === 'indexSeq') {
                        return { id, value: indexSeq };
                    }

                    if (collectionName === 'metadata' && id === 'indexEpoch' && indexEpoch) {
                        return { id, value: indexEpoch };
                    }

                    return null;
                },
                updateOne: async (
                    { id }: { id?: string },
                    update: {
                        $set?: { value?: number | string; events?: GatekeeperEvent[] };
                        $setOnInsert?: { value?: string };
                        $push?: { events: { $each: GatekeeperEvent[] } };
                    }
                ) => {
                    if (collectionName === 'counters' && id === 'indexSeq') {
                        if (typeof update.$set?.value === 'number') {
                            indexSeq = update.$set.value;
                        }
                        return { modifiedCount: 1, upsertedCount: 0 };
                    }

                    if (collectionName === 'metadata' && id === 'indexEpoch' && typeof update.$setOnInsert?.value === 'string') {
                        indexEpoch = update.$setOnInsert.value;
                        return { modifiedCount: 0, upsertedCount: 1 };
                    }

                    if (collectionName === 'dids' && id) {
                        const existed = eventsByKey.has(id);

                        if (update.$push) {
                            eventsByKey.set(id, [
                                ...(eventsByKey.get(id) ?? []),
                                ...update.$push.events.$each,
                            ]);
                        }
                        if (update.$set?.events) {
                            eventsByKey.set(id, update.$set.events);
                        }

                        return {
                            modifiedCount: existed ? 1 : 0,
                            upsertedCount: existed ? 0 : 1,
                        };
                    }

                    return { modifiedCount: 0, upsertedCount: 0 };
                },
                findOneAndUpdate: async (
                    { id }: { id: string },
                    update: { $inc?: { value: number }; $push?: { events: { $each: GatekeeperEvent[] } } }
                ) => {
                    if (collectionName === 'dids' && update.$push) {
                        const before = eventsByKey.get(id);
                        eventsByKey.set(id, [...(before ?? []), ...update.$push.events.$each]);
                        return before ? { id, events: before.slice(0, 1) } : null;
                    }
                    if (collectionName !== 'counters' || id !== 'indexSeq') {
                        return null;
                    }

                    indexSeq += update.$inc!.value;
                    return { id, value: indexSeq };
                },
                insertOne: async (change: IndexChangeRecord) => {
                    changes.push(change);
                    return { insertedId: change.seq };
                },
            }),
        };
        const client = {
            connect: jest.fn(async () => undefined),
            close: jest.fn(async () => undefined),
            db: jest.fn((name: string) => name === 'admin'
                ? { command: jest.fn(async () => ({ setName: 'rs0' })) }
                : appDb),
            startSession: () => ({
                withTransaction: async (callback: MongoTransactionCallback) => callback(),
                endSession: async () => undefined,
            }),
        };
        jest.resetModules();
        jest.unstable_mockModule('mongodb', () => ({
            MongoClient: jest.fn(() => client),
        }));
        const { default: MockedDbMongo } = await import('@mdip/gatekeeper/db/mongo.ts');
        const db = new MockedDbMongo('mongo-legacy-1-4-0');
        jest.spyOn(db, 'initializeLifecycleIndex').mockResolvedValue(undefined);

        await db.start();

        expect(existingCollections.has('index_changes')).toBe(true);
        expect(existingCollections.has('counters')).toBe(true);
        expect(existingCollections.has('metadata')).toBe(true);
        expect(createdIndexes).toEqual(expect.arrayContaining([
            {
                collection: 'index_changes',
                key: { seq: 1 },
                options: { name: 'index_changes_seq_unique', unique: true },
            },
            {
                collection: 'counters',
                key: { id: 1 },
                options: { name: 'counters_id_unique', unique: true },
            },
            {
                collection: 'metadata',
                key: { id: 1 },
                options: { name: 'metadata_id_unique', unique: true },
            },
        ]));
        expect(indexSeq).toBe(0);

        await expect(db.exportIndexSnapshot({ limit: 10 })).resolves.toMatchObject({
            mode: 'snapshot',
            indexEpoch: expect.any(String),
            cursor: 'z2',
            checkpointCursor: '0',
            hasMore: false,
            dids: [
                { did: didA, events: [eventA] },
                { did: didB, events: [eventB] },
            ],
            blocks: [],
        });

        await expect(db.exportIndexChanges({ includeOperations: true })).resolves.toStrictEqual({
            mode: 'changes',
            indexEpoch: expect.any(String),
            cursor: '0',
            checkpointCursor: '0',
            hasMore: false,
            dids: [],
            blocks: [],
            operations: [],
        });

        await db.addEvent(didC, eventC);

        expect(indexSeq).toBe(1);
        expect(changes).toStrictEqual([{
            seq: 1,
            lifecycleVersion: 1,
            kind: 'did',
            did: didC,
            event: eventC,
        }]);

        await expect(db.exportIndexChanges({ includeOperations: true })).resolves.toStrictEqual({
            mode: 'changes',
            indexEpoch: expect.any(String),
            cursor: '1',
            checkpointCursor: '1',
            hasMore: false,
            dids: [
                { did: didC, events: [eventC] },
            ],
            blocks: [],
            operations: [
                {
                    seq: 1,
                    did: didC,
                    event: eventC,
                    operationHash: undefined,
                },
            ],
        });

        await db.stop();

        jest.dontMock('mongodb');
        jest.resetModules();
    });

    it('rejects index exports before DB adapters are started', async () => {
        const mongo = new DbMongo('mongo-unstarted');
        const redis = new DbRedis('redis-unstarted');
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-unstarted-'));
        const sqlite = new DbSqlite('sqlite', tempDir);

        try {
            await expect(mongo.exportIndexSnapshot()).rejects.toThrow('Mongo not started');
            await expect(mongo.exportIndexChanges()).rejects.toThrow('Mongo not started');
            await expect((mongo as any).verifyTransactionSupport()).rejects.toThrow('Mongo not started');
            await expect((mongo as any).withTransaction(async () => undefined)).rejects.toThrow('Mongo not started');
            await expect((mongo as any).nextIndexSeq({})).rejects.toThrow('Mongo not started');
            await expect((mongo as any).recordIndexChange({ kind: 'did', did: didA }, {}))
                .rejects.toThrow('Mongo not started');
            await expect((mongo as any).getIndexCheckpointCursor()).rejects.toThrow('Mongo not started');

            expect(() => (redis as any).assertStarted()).toThrow('Redis not started');
            await expect(redis.getAllKeys()).rejects.toThrow('Redis not started');
            await expect(redis.exportIndexSnapshot()).rejects.toThrow('Redis not started');
            await expect(redis.exportIndexChanges()).rejects.toThrow('Redis not started');
            await expect((redis as any).getIndexCheckpointCursor()).rejects.toThrow('Redis not started');

            await expect((sqlite as any).recordIndexChangeStrict({ kind: 'did', did: didA }))
                .rejects.toThrow('SQLite DB not open');
            await expect((sqlite as any).getIndexCheckpointCursor()).rejects.toThrow('SQLite DB not open');
            await expect(sqlite.exportIndexSnapshot()).rejects.toThrow('SQLite DB not open');
            await expect(sqlite.exportIndexChanges()).rejects.toThrow('SQLite DB not open');
        }
        finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
