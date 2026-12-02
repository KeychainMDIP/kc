import AbstractDB from '../../packages/satoshi-mediator/src/db/abstract-db.ts';

type MediatorDb = { height: number };

class TestDB extends AbstractDB<MediatorDb> {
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

describe('Satoshi mediator database lifecycle', () => {
    it('waits for an active update before disconnecting', async () => {
        const db = new TestDB(() => ({ height: 0 }));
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
        const db = new TestDB(() => ({ height: 0 }));
        const stopping = db.stop();

        await expect(db.updateDb(data => { data.height = 42; }))
            .rejects
            .toThrow('Database is stopping');
        await stopping;
        await db.stop();

        expect(db.data).toBeNull();
        expect(db.disconnectCount).toBe(1);
    });
});
