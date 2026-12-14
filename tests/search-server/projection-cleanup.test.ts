import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import Postgres from '../../services/search-server/src/db/postgres.ts';
import Sqlite from '../../services/search-server/src/db/sqlite.ts';
import type { DIDProjectionUpdate } from '../../services/search-server/src/types.ts';
import { createSeedEvent } from './db-seed.ts';
import { mockPostgresPool } from './postgres-mock.ts';

const suffix = 'projection-cleanup';
const storedDid = `did:test:${suffix}`;
const replacementDid = `did:mdip:${suffix}`;
const survivorDid = 'did:test:projection-survivor';

function projection(did: string): DIDProjectionUpdate {
    const credentialDid = `${did}-credential`;
    const event = createSeedEvent(did);
    event.operation.mdip!.prefix = did.slice(0, did.lastIndexOf(':'));
    event.operation.mdip!.type = 'agent';

    return {
        did,
        events: [event],
        doc: {
            didDocumentData: {
                manifest: {
                    [credentialDid]: { credential: { publicName: 'Alice' } },
                },
            },
        },
        publishedCredentials: [{
            holderDid: did,
            credentialDid,
            schemaDid: 'did:test:projection-schema',
            issuerDid: 'did:test:projection-issuer',
            subjectDid: did,
            revealed: true,
            updatedAt: '2026-04-01T10:00:00.000Z',
        }],
        didPrefixReferences: ['did:test:projection-reference'],
        challengeReceipts: [{
            receiptDid: did,
            attesterDid: 'did:test:projection-attester',
            schemaDid: 'did:test:projection-schema',
            requesterDid: 'did:test:projection-requester',
            responseCommitment: 'projection-commitment',
            updatedAt: '2026-04-01T10:00:00.000Z',
        }],
    };
}

interface InspectionDatabase {
    exec(sql: string): Promise<void>;
    get<T>(sql: string, params: unknown[]): Promise<T>;
}

async function projectionPresence(db: InspectionDatabase, did: string): Promise<Record<string, boolean>> {
    const didSuffix = did.slice(did.lastIndexOf(':') + 1);
    const present = async (sql: string, parameter: string): Promise<boolean> =>
        Boolean((await db.get<{ present: number }>(sql, [parameter])).present);

    return {
        events: await present('SELECT EXISTS(SELECT 1 FROM did_events WHERE did = ?) AS present', did),
        docs: await present('SELECT EXISTS(SELECT 1 FROM did_docs WHERE did = ?) AS present', did),
        credentials: await present('SELECT EXISTS(SELECT 1 FROM published_credentials WHERE holder_did = ?) AS present', did),
        schemas: await present('SELECT EXISTS(SELECT 1 FROM identity_schemas WHERE did = ?) AS present', did),
        fields: await present('SELECT EXISTS(SELECT 1 FROM identity_fields WHERE did = ?) AS present', did),
        references: await present('SELECT EXISTS(SELECT 1 FROM did_prefix_references WHERE source_did = ?) AS present', did),
        receipts: await present('SELECT EXISTS(SELECT 1 FROM challenge_receipts WHERE receipt_did = ?) AS present', did),
        classification: Boolean((await db.get<{ present: number }>(
            'SELECT EXISTS(SELECT 1 FROM did_classifications WHERE suffix = ? AND did = ?) AS present',
            [didSuffix, did]
        )).present),
    };
}

const allPresent = {
    events: true,
    docs: true,
    credentials: true,
    schemas: true,
    fields: true,
    references: true,
    receipts: true,
    classification: true,
};
const allAbsent = Object.fromEntries(Object.keys(allPresent).map(key => [key, false]));

const cleanupCases = [
    {
        name: 'ordinary removal',
        update: (): DIDProjectionUpdate => ({ did: storedDid, events: [], removed: true }),
    },
    {
        name: 'stored-prefix replacement',
        update: (): DIDProjectionUpdate => projection(replacementDid),
    },
];

describe('SQLite DID projection cleanup', () => {
    let directory: string;
    let db: Sqlite;
    let inspection: InspectionDatabase;

    beforeEach(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-projection-cleanup-'));
        db = new Sqlite('test.db', directory);
        await db.connect();
        inspection = (db as unknown as { db: InspectionDatabase }).db;
        await db.applyIndexPage({ dids: [projection(storedDid), projection(survivorDid)], blocks: [] });
    });

    afterEach(async () => {
        await db.disconnect();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it.each(cleanupCases)('cleans all projections during $name', async ({ name, update }) => {
        expect(await projectionPresence(inspection, storedDid)).toEqual(allPresent);

        await db.applyIndexPage({ dids: [update()], blocks: [] });

        expect(await projectionPresence(inspection, storedDid)).toEqual(allAbsent);
        expect(await projectionPresence(inspection, survivorDid)).toEqual(allPresent);
        if (name === 'stored-prefix replacement') {
            expect(await projectionPresence(inspection, replacementDid)).toEqual(allPresent);
        }
    });

    it.each(cleanupCases)('rolls back failed cleanup during $name', async ({ update }) => {
        await inspection.exec(`CREATE TRIGGER fail_projection_cleanup BEFORE DELETE ON challenge_receipts
            WHEN OLD.receipt_did = '${storedDid}'
            BEGIN SELECT RAISE(ABORT, 'projection cleanup failed'); END`);

        await expect(db.applyIndexPage({ dids: [update()], blocks: [] }))
            .rejects.toThrow('projection cleanup failed');

        expect(await projectionPresence(inspection, storedDid)).toEqual(allPresent);
        expect(await projectionPresence(inspection, survivorDid)).toEqual(allPresent);
        expect(await projectionPresence(inspection, replacementDid)).toEqual(allAbsent);
    });
});

function postgresHarness(failCleanup = false): {
    db: Postgres;
    query: jest.Mock<(sql: string, params?: unknown[]) => Promise<{ rowCount: number; rows: unknown[] }>>;
} {
    const query = jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT event FROM did_events')) return { rowCount: 0, rows: [] };
        if (sql.includes('SELECT did FROM did_classifications')) {
            return { rowCount: 1, rows: [{ did: storedDid }] };
        }
        if (failCleanup && sql === 'DELETE FROM challenge_receipts WHERE receipt_did = $1'
            && params[0] === storedDid) {
            throw new Error('projection cleanup failed');
        }
        return { rowCount: 0, rows: [] };
    });
    const db = new Postgres('postgresql://example');
    (db as unknown as { pool: unknown }).pool = mockPostgresPool(db, {
        connect: jest.fn(async () => ({ query, release: jest.fn() })),
    });
    return { db, query };
}

describe('PostgreSQL DID projection cleanup', () => {
    it.each(cleanupCases)('uses full-DID and suffix keys during $name', async ({ update }) => {
        const { db, query } = postgresHarness();

        await db.applyIndexPage({ dids: [update()], blocks: [] });

        for (const [sql, key] of [
            ['DELETE FROM did_events WHERE did = $1', storedDid],
            ['DELETE FROM did_docs WHERE did = $1', storedDid],
            ['DELETE FROM published_credentials WHERE holder_did = $1', storedDid],
            ['DELETE FROM identity_schemas WHERE did = $1', storedDid],
            ['DELETE FROM identity_fields WHERE did = $1', storedDid],
            ['DELETE FROM did_prefix_references WHERE source_did = $1', storedDid],
            ['DELETE FROM challenge_receipts WHERE receipt_did = $1', storedDid],
            ['DELETE FROM did_classifications WHERE suffix = $1', suffix],
        ]) {
            expect(query).toHaveBeenCalledWith(sql, [key]);
        }
        expect(query).toHaveBeenCalledWith('COMMIT');
    });

    it.each(cleanupCases)('rolls back failed cleanup during $name', async ({ update }) => {
        const { db, query } = postgresHarness(true);

        await expect(db.applyIndexPage({ dids: [update()], blocks: [] }))
            .rejects.toThrow('projection cleanup failed');

        expect(query).toHaveBeenCalledWith('ROLLBACK');
        expect(query).not.toHaveBeenCalledWith('COMMIT');
    });
});
