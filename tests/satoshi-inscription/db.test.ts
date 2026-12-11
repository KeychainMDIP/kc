import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import AbstractDB from '../../services/mediators/satoshi-inscription/src/db/abstract-db.ts';
import JsonSQLite from '../../services/mediators/satoshi-inscription/src/db/sqlite.ts';
import { MediatorDb } from '../../services/mediators/satoshi-inscription/src/types.ts';

class TestDB extends AbstractDB {
    data: MediatorDb | null = null;
    disconnected = false;
    disconnectCount = 0;

    async loadDb(): Promise<MediatorDb | null> {
        return this.data;
    }

    async saveDb(data: MediatorDb): Promise<boolean> {
        this.data = data;
        return true;
    }

    async disconnect(): Promise<void> {
        this.disconnected = true;
        this.disconnectCount++;
    }
}

describe('Satoshi inscription mediator database lifecycle', () => {
    it('waits for an active update before disconnecting', async () => {
        const db = new TestDB();
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        const update = db.updateDb(async data => {
            data.height = 42;
            await blocked;
        });

        await Promise.resolve();
        const stopping = db.stop();
        expect(db.disconnected).toBe(false);

        release();
        await update;
        await stopping;

        expect(db.data?.height).toBe(42);
        expect(db.disconnected).toBe(true);
    });

    it('does not accept updates after shutdown begins', async () => {
        const db = new TestDB();
        const stopping = db.stop();

        await expect(db.updateDb(data => { data.height = 42; }))
            .rejects
            .toThrow('Database is stopping');
        await stopping;
        await db.stop();

        expect(db.data).toBeNull();
        expect(db.disconnectCount).toBe(1);
    });

    it('uses the data folder by default', async () => {
        const connect = jest.spyOn(JsonSQLite.prototype, 'connect').mockResolvedValue();
        await expect(JsonSQLite.create('test')).resolves.toMatchObject({ fileName: 'data/test-mediator.db' });
        expect(new JsonSQLite('test')).toMatchObject({ fileName: 'data/test-mediator.db' });
        connect.mockRestore();
    });

    it('keeps the previous publication acknowledgement when a SQLite replacement fails', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'satoshi-inscription-sqlite-'));
        const db = await JsonSQLite.create('test', folder);
        const state = {
            height: 0, time: '', blockCount: 0, blocksScanned: 0, blocksPending: 0,
            txnsScanned: 0, discovered: [],
            pendingQueueClear: { epoch: 'old', hashes: ['old'] },
        };
        try {
            await expect(db.loadDb()).resolves.toBeNull();
            await db.saveDb(state);
            await (db as any).db.exec(`CREATE TRIGGER fail_json_update BEFORE UPDATE ON json
                BEGIN SELECT RAISE(ABORT, 'save failed'); END`);

            await expect(db.saveDb({
                ...state, pendingQueueClear: { epoch: 'new', hashes: ['new'] },
            })).rejects.toThrow('save failed');

            await expect(db.loadDb()).resolves.toMatchObject({ pendingQueueClear: state.pendingQueueClear });
        }
        finally {
            await db.stop();
            fs.rmSync(folder, { recursive: true, force: true });
        }
        await expect(db.saveDb(state)).rejects.toThrow('SQLite database is not connected');
        await expect(db.loadDb()).rejects.toThrow('SQLite database is not connected');
        await db.disconnect();
    });
});
