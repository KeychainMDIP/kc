import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { jest } from '@jest/globals';
import { Pool } from 'pg';
import CipherNode from '@mdip/cipher/node';
import Gatekeeper, { resolveDIDFromEvents } from '@mdip/gatekeeper';
import TestHelper from './helper.ts';
import DbPostgres, {
    GatekeeperDatabaseUnavailableError,
    GatekeeperReadOnlyError,
} from '@mdip/gatekeeper/db/postgres.ts';
import type { GatekeeperEvent } from '@mdip/gatekeeper/types';

const fixtureURL = process.env.KC_LIFECYCLE_POSTGRES_TEST_URL;
const describePostgres = fixtureURL ? describe : describe.skip;

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

function event(suffix: string): GatekeeperEvent {
    return {
        did: `did:test:${suffix}`,
        registry: 'local',
        time: '2026-01-01T00:00:00.000Z',
        operation: {
            type: 'create',
            created: '2026-01-01T00:00:00.000Z',
            mdip: { version: 1, type: 'agent', registry: 'local' },
        },
    };
}

describePostgres('Gatekeeper PostgreSQL rolling coordination', () => {
    let admin: Pool;
    let raw: Pool;
    let schema: string;
    let namespace: string;
    let previousURL: string | undefined;
    const adapters: DbPostgres[] = [];

    beforeAll(() => { admin = new Pool({ connectionString: fixtureURL }); });
    beforeEach(async () => {
        schema = `gatekeeper_rolling_${randomUUID().replaceAll('-', '')}`;
        namespace = `namespace_${randomUUID().replaceAll('-', '')}`;
        // eslint-disable-next-line sonarjs/sql-queries -- generated hexadecimal fixture schema.
        await admin.query(`CREATE SCHEMA "${schema}"`);
        const url = new URL(fixtureURL!);
        url.searchParams.set('options', `-c search_path=${schema}`);
        previousURL = process.env.KC_POSTGRES_URL;
        process.env.KC_POSTGRES_URL = url.toString();
        raw = new Pool({ connectionString: url.toString(), max: 1 });
    });
    afterEach(async () => {
        await Promise.allSettled(adapters.splice(0).map(adapter => adapter.stop()));
        await raw.end();
        // eslint-disable-next-line sonarjs/sql-queries -- only the generated fixture schema is removed.
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        if (previousURL === undefined) delete process.env.KC_POSTGRES_URL;
        else process.env.KC_POSTGRES_URL = previousURL;
    });
    afterAll(async () => { await admin.end(); });

    async function open(name = namespace, reset = false, readOnly = false): Promise<DbPostgres> {
        const adapter = new DbPostgres(name, readOnly);
        adapters.push(adapter);
        await adapter.start(reset);
        return adapter;
    }

    it('matches replay through legacy edits, local publication, confirmation and deletion', async () => {
        const writer = await open();
        const reader = await open(namespace, false, true);
        const gatekeeper = new Gatekeeper({ db: writer, ipfsEnabled: false });
        const replica = new Gatekeeper({ db: reader, ipfsEnabled: false });
        const cipher = new CipherNode();
        const helper = new TestHelper(gatekeeper, cipher);
        const keys = cipher.generateRandomJwk();
        const create = await helper.createAgentOp(keys, { registry: 'hyperswarm', prefix: 'did:test' });
        const did = await gatekeeper.generateDID(create);
        const first = { registry: 'hyperswarm', time: create.created!, operation: create };
        await expect(writer.withWrite(() => gatekeeper.importEvent(first))).resolves.toBe('added');

        async function check(version: number, confirmed: boolean) {
            const events = await writer.getEvents(did);
            expect(events).toHaveLength(version);
            const versionId = await gatekeeper.generateCID(events.at(-1)!.operation);
            const actual = await reader.withRead(() => replica.resolveDID(did));
            const replay = await resolveDIDFromEvents({
                did, events,
                now: () => new Date(actual.didResolutionMetadata!.retrieved!),
            });
            expect(actual).toStrictEqual(replay);
            expect(actual.didDocumentMetadata).toMatchObject({
                version: String(version), canonicalId: did, confirmed, versionId,
            });
            return actual;
        }

        const initial = await check(1, true);
        initial.didDocumentData = { legacy: true };
        const legacy = await helper.createUpdateOp(keys, did, initial, { excludePrevid: true });
        await expect(writer.withWrite(() => gatekeeper.importEvent({
            operation: legacy, registry: 'hyperswarm', time: legacy.signature!.signed,
        }))).resolves.toBe('added');
        const second = await check(2, true);
        second.didDocumentData = { local: true };
        second.mdip!.validUntil = '2099-01-01T00:00:00Z';
        const local = await helper.createUpdateOp(keys, did, second);
        await expect(writer.withWrite(() => gatekeeper.updateDID(local))).resolves.toBe(true);
        expect(await writer.getQueue('hyperswarm')).toEqual([local]);
        const third = await check(3, false);
        third.didDocumentData = { latest: true };
        const update = await helper.createUpdateOp(keys, did, third);
        const linked = { operation: update, registry: 'hyperswarm', time: '2020-01-01T00:00:00Z' };
        await expect(writer.withWrite(() => gatekeeper.importEvent(linked))).resolves.toBe('added');
        expect((await check(4, false)).didDocumentData).toEqual({ latest: true });
        expect((await replica.resolveDID(did, { confirm: true })).didDocumentMetadata?.version).toBe('2');
        expect((await replica.resolveDID(did, { versionSequence: 3 })).didDocumentData).toEqual({ local: true });
        await expect(writer.withWrite(() => gatekeeper.importEvent(linked))).resolves.toBe('merged');
        expect((await writer.exportIndexChanges({ includeOperations: true })).operations).toHaveLength(4);

        await expect(writer.withWrite(() => gatekeeper.importEvent({
            operation: local, registry: 'hyperswarm', time: local.signature!.signed,
        }))).resolves.toBe('added');
        await check(4, true);
        const deletion = await helper.createDeleteOp(keys, did);
        await expect(writer.withWrite(() => gatekeeper.deleteDID(deletion))).resolves.toBe(true);
        const deleted = await check(5, false);
        expect(deleted.didDocumentMetadata?.deactivated).toBe(true);
        expect(deleted.mdip?.validUntil).toBe('2099-01-01T00:00:00Z');
    });

    it('upgrades a populated writer in place before admitting upgraded readers', async () => {
        const old = await open();
        const did = 'did:test:z1';
        const anchor = event('z1');
        await old.withWrite(() => old.addEventAndQueue(did, anchor, ['hyperswarm']));
        const before = await old.exportIndexSnapshot();
        await raw.query('ALTER TABLE gatekeeper_events DROP COLUMN chain_confirmed');

        await expect(open(namespace, false, true)).rejects.toThrow('Start the Gatekeeper writer');
        expect(await old.getRole()).toBe('writer');
        const writer = await open();
        const reader = await open(namespace, false, true);
        expect(await old.getRole()).toBe('reader');
        expect(await writer.getRole()).toBe('writer');
        expect(await reader.exportIndexSnapshot()).toEqual(before);
        expect(await reader.readHead(did)).toMatchObject({ confirmed: null, anchor, tip: anchor });
        expect(await writer.getQueue('hyperswarm')).toEqual([anchor.operation]);
        const { rows } = await raw.query("SELECT value::jsonb->'version' AS version FROM gatekeeper_metadata WHERE key = 'coordination'");
        expect(rows).toEqual([{ version: 1 }]);
    });

    it('refuses an unsafe confirmation default before reset or reader startup', async () => {
        const writer = await open();
        await writer.addEvent('did:test:z1', event('z1'));
        await raw.query('ALTER TABLE gatekeeper_events ALTER COLUMN chain_confirmed SET DEFAULT false');
        await expect(open(namespace, true)).rejects.toThrow('chain_confirmed');
        await expect(open(namespace, false, true)).rejects.toThrow('chain_confirmed');
        expect(await writer.getRole()).toBe('writer');
        expect(await writer.getEvents('did:test:z1')).toHaveLength(1);
    });

    it('reads the actual latest row across snapshots, replacements, raw writes and restart', async () => {
        const writer = await open();
        const reader = await open(namespace, false, true);
        const other = await open(namespace + '_other');
        const anchor = event('z1');
        const did = anchor.did!;
        const update = { ...anchor, operation: { type: 'update' as const, did } };
        expect(await reader.readHead(did)).toBeNull();
        await writer.addEvent(did, anchor);
        const first = (await reader.readHead(did))!;
        expect(first).toMatchObject({ token: { seq: 0 }, confirmed: null, anchor, tip: anchor });
        await writer.appendWithConfirmation(did, update, [], true, first.token);
        // @ts-expect-error A JavaScript caller must not turn a stale append into an unchecked write.
        await expect(writer.appendWithConfirmation(did, update, [], null, first.token)).rejects.toThrow(TypeError);
        const second = (await reader.readHead('did:mdip:z1'))!;
        expect(second).toMatchObject({ token: { seq: 1 }, confirmed: true, anchor, tip: update });
        expect(await other.readHead(did)).toBeNull();
        const local = { ...update, registry: 'hyperswarm' };
        await writer.appendWithConfirmation(did, local, ['hyperswarm'], false, second.token);
        expect(await writer.getQueue('hyperswarm')).toEqual([local.operation]);
        expect(await writer.getEvents(did)).toEqual([anchor, update, local]);
        const replacement = await open();
        const third = (await replacement.readHead(did))!;
        expect(third).toMatchObject({ token: { seq: 2 }, confirmed: false, anchor, tip: local });
        for (const db of [reader, writer]) {
            await expect(db.appendWithConfirmation(did, update, [], true, third.token))
                .rejects.toBeInstanceOf(GatekeeperReadOnlyError);
        }
        await reader.withRead(async () => {
            expect(await reader.readHead(did)).toEqual(third);
            await replacement.setEvents(did, [anchor, update, update]);
            expect(await reader.readHead(did)).toEqual(third);
        });
        expect(await reader.readHead(did)).toMatchObject({ confirmed: null, tip: update });
        await replacement.addEvent(did, local);
        expect(await reader.readHead(did)).toMatchObject({ token: { seq: 3 }, confirmed: null, tip: local });
        await replacement.resetDb();
        expect(await reader.readHead(did)).toBeNull();
    });

    it('discards stale appends and rolls back publication together with the event', async () => {
        const writer = await open();
        const anchor = event('z1');
        const did = anchor.did!;
        const update = { ...anchor, operation: { type: 'update' as const, did } };
        await writer.setEvents(did, [anchor, update]);

        const state = () => Promise.all([
            writer.getEvents(did), writer.getLifecycle(did), writer.getQueue('hyperswarm'),
            writer.exportIndexChanges({ includeOperations: true }),
        ]);
        for (const change of [
            () => writer.setEvents(did, [{ ...anchor, registry: 'hyperswarm' }, update]),
            () => writer.addEvent(did, update),
            () => writer.deleteEvents(did),
        ]) {
            const head = (await writer.readHead(did))!;
            await change();
            const before = await state();
            await expect(writer.appendWithConfirmation(did, update, ['hyperswarm'], true, head.token))
                .rejects.toBeInstanceOf(GatekeeperDatabaseUnavailableError);
            expect(await state()).toEqual(before);
        }
        expect(await writer.readHead(did)).toBeNull();
        await writer.addEvent(did, anchor);
        const first = (await writer.readHead(did))!;
        const before = await state();
        await raw.query("ALTER TABLE gatekeeper_queue ADD CHECK (id <> 'hyperswarm')");
        await expect(writer.appendWithConfirmation(did, update, ['hyperswarm'], false, first.token))
            .rejects.toMatchObject({ code: '23514' });
        expect(await state()).toEqual(before);
        await writer.appendWithConfirmation(did, update, [], true, first.token);
        const { epoch } = await writer.getLifecycleMetadata();
        const { revision } = (await writer.getLifecycle(did))!;
        expect(await writer.deleteEvents(did, { epoch, revision })).toBe(2);
        expect(await writer.readHead(did)).toBeNull();
    });

    it('hands write ownership to the new instance while the old instance remains a reader', async () => {
        const a = await open();
        await a.withWrite(() => a.addEvent('did:test:z1', event('z1')));
        const epoch = (await a.withRead(() => a.exportIndexChanges())).indexEpoch;

        const b = await open();

        expect(await a.getRole()).toBe('reader');
        expect(await b.getRole()).toBe('writer');
        await expect(a.withRead(() => a.getEvents('did:test:z1'))).resolves.toHaveLength(1);
        await expect(a.withWrite(() => a.addEvent('did:test:z2', event('z2'))))
            .rejects.toBeInstanceOf(GatekeeperReadOnlyError);
        await expect(b.withWrite(() => b.addEvent('did:test:z2', event('z2')))).resolves.toBe(1);
        expect((await b.withRead(() => b.exportIndexChanges())).indexEpoch).toBe(epoch);

        await b.stop();
        expect(await a.getRole()).toBe('reader');
    });

    it('keeps a fixed reader out of writer ownership across replacements', async () => {
        const writer = await open();
        await writer.withWrite(() => writer.addEvent('did:test:z1', event('z1')));

        const reader = await open(namespace, false, true);

        expect(await writer.getRole()).toBe('writer');
        expect(await reader.getRole()).toBe('reader');
        await expect(reader.withRead(() => reader.getEvents('did:test:z1'))).resolves.toHaveLength(1);
        await expect(reader.withWrite(() => reader.addEvent('did:test:z2', event('z2'))))
            .rejects.toBeInstanceOf(GatekeeperReadOnlyError);

        await writer.stop();
        expect(await reader.getRole()).toBe('reader');

        const replacement = await open();
        expect(await replacement.getRole()).toBe('writer');
        expect(await reader.getRole()).toBe('reader');
    });

    it('does not initialize an empty namespace for a fixed reader', async () => {
        const reader = new DbPostgres(namespace, true);
        adapters.push(reader);

        await expect(reader.start()).rejects.toBeInstanceOf(GatekeeperDatabaseUnavailableError);

        const metadata = await raw.query("SELECT to_regclass('gatekeeper_metadata') AS table_name");
        expect(metadata.rows[0].table_name).toBeNull();
    });

    it('rejects incompatible coordination metadata for a fixed reader without changing data', async () => {
        const writer = await open();
        await writer.withWrite(() => writer.addEvent('did:test:z1', event('z1')));
        await raw.query(
            "UPDATE gatekeeper_metadata SET value = $1 WHERE namespace = $2 AND key = 'coordination'",
            [JSON.stringify({ owner: 'future-writer', version: 2 }), namespace]
        );
        const reader = new DbPostgres(namespace, true);
        adapters.push(reader);

        await expect(reader.start()).rejects.toBeInstanceOf(GatekeeperDatabaseUnavailableError);

        const events = await raw.query('SELECT event FROM gatekeeper_events WHERE namespace = $1', [namespace]);
        expect(events.rows).toHaveLength(1);
    });

    it('waits for admitted writer work before takeover', async () => {
        const a = await open();
        const did = 'did:test:z1';
        const entered = deferred();
        const resume = deferred();
        const writing = a.withWrite(async () => {
            await a.addEvent(did, event('z1'));
            const head = (await a.readHead(did))!;
            entered.resolve();
            await resume.promise;
            await a.appendWithConfirmation(did, { ...head.tip, operation: { type: 'update', did } }, [], true, head.token);
        });
        await entered.promise;

        const b = new DbPostgres(namespace);
        adapters.push(b);
        let claimed = false;
        const takeover = b.start().then(() => { claimed = true; });
        await delay(50);
        expect(claimed).toBe(false);

        resume.resolve();
        await Promise.all([writing, takeover]);
        expect(await b.withRead(() => b.getEvents(did))).toHaveLength(2);
        expect((await b.readHead(did))?.confirmed).toBe(true);
    });

    it('does not claim ownership when shutdown cancels a queued takeover', async () => {
        const a = await open();
        const entered = deferred();
        const resume = deferred();
        const writing = a.withWrite(async () => {
            entered.resolve();
            await resume.promise;
        });
        await entered.promise;
        const b = new DbPostgres(namespace);
        adapters.push(b);
        const abort = new AbortController();
        const takeover = b.start(false, abort.signal);

        abort.abort();
        resume.resolve();

        await expect(takeover).rejects.toMatchObject({ name: 'AbortError' });
        await writing;
        expect(await a.getRole()).toBe('writer');
    });

    it('rolls back reset and ownership when shutdown cancels before commit', async () => {
        const a = await open();
        await a.withWrite(() => a.addEvent('did:test:z1', event('z1')));
        const b = new DbPostgres(namespace);
        adapters.push(b);
        const abort = new AbortController();
        const saveCoordination = (b as any).saveCoordination.bind(b);
        jest.spyOn(b as any, 'saveCoordination').mockImplementation(async client => {
            await saveCoordination(client);
            abort.abort();
        });

        await expect(b.start(true, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });

        expect(await a.getRole()).toBe('writer');
        await expect(a.withRead(() => a.getEvents('did:test:z1'))).resolves.toHaveLength(1);
    });

    it('resets one namespace after active reads finish without touching another namespace', async () => {
        const a = await open();
        const other = await open(`${namespace}_other`);
        await a.withWrite(() => a.addEvent('did:test:z1', event('z1')));
        await other.withWrite(() => other.addEvent('did:test:other', event('other')));
        const oldEpoch = (await a.withRead(() => a.exportIndexChanges())).indexEpoch;
        const entered = deferred();
        const resume = deferred();
        const reading = a.withRead(async () => {
            expect(await a.getEvents('did:test:z1')).toHaveLength(1);
            entered.resolve();
            await resume.promise;
            expect(await a.getEvents('did:test:z1')).toHaveLength(1);
        });
        await entered.promise;

        const b = new DbPostgres(namespace);
        adapters.push(b);
        let resetComplete = false;
        const reset = b.start(true).then(() => { resetComplete = true; });
        await delay(50);
        expect(resetComplete).toBe(false);

        resume.resolve();
        await Promise.all([reading, reset]);
        expect(await a.withRead(() => a.getEvents('did:test:z1'))).toEqual([]);
        expect(await other.withRead(() => other.getEvents('did:test:other'))).toHaveLength(1);
        expect((await b.withRead(() => b.exportIndexChanges())).indexEpoch).not.toBe(oldEpoch);
    });

    it('selects one writer when compatible contenders start concurrently', async () => {
        await open();
        const contenders = Array.from({ length: 2 }, () => new DbPostgres(namespace));
        adapters.push(...contenders);

        await Promise.all(contenders.map(adapter => adapter.start()));

        const roles = await Promise.all(contenders.map(adapter => adapter.getRole()));
        expect(roles.filter(role => role === 'writer')).toHaveLength(1);
    });

    it('leaves the current writer in place when lifecycle state requires an offline upgrade', async () => {
        const a = await open();
        await a.withWrite(() => a.addEvent('did:test:z1', event('z1')));
        await raw.query(
            "UPDATE gatekeeper_metadata SET value = '{}' WHERE namespace = $1 AND key = 'lifecycle'",
            [namespace]
        );
        const b = new DbPostgres(namespace);
        adapters.push(b);

        await expect(b.start()).rejects.toBeInstanceOf(GatekeeperDatabaseUnavailableError);

        expect(await a.getRole()).toBe('writer');
        await expect(a.withWrite(() => a.addEvent('did:test:z2', event('z2')))).resolves.toBe(1);
    });

    it('rejects reset against incompatible coordination metadata without deleting data', async () => {
        const a = await open();
        await a.withWrite(() => a.addEvent('did:test:z1', event('z1')));
        await raw.query(
            "UPDATE gatekeeper_metadata SET value = $1 WHERE namespace = $2 AND key = 'coordination'",
            [JSON.stringify({ owner: 'future-writer', version: 2 }), namespace]
        );
        const b = new DbPostgres(namespace);
        adapters.push(b);

        await expect(b.start(true)).rejects.toBeInstanceOf(GatekeeperDatabaseUnavailableError);

        const events = await raw.query(
            'SELECT event FROM gatekeeper_events WHERE namespace = $1',
            [namespace]
        );
        expect(events.rows).toHaveLength(1);
    });
});
