import { program } from 'commander';
import fs from 'fs';
import dotenv from 'dotenv';

import GatekeeperClient from '@mdip/gatekeeper/client';
import CipherNode from '@mdip/cipher/node';

dotenv.config();

const gatekeeperURL = process.env.KC_GATEKEEPER_URL || 'http://localhost:4224';
const gatekeeper = new GatekeeperClient();
const cipher = new CipherNode();
const MAX_GATEKEEPER_RETRIES = 5;

function gatekeeperErrorCode(error) {
    return error && typeof error === 'object' ? error.error ?? error.code : undefined;
}

async function writerRequest(request) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await request();
        }
        catch (error) {
            const code = gatekeeperErrorCode(error);
            if ((typeof error !== 'string'
                && code !== 'gatekeeper_read_only' && code !== 'database_unavailable')
                || attempt + 1 >= MAX_GATEKEEPER_RETRIES) throw error;
            await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
        }
    }
}

function eventFingerprint(event) {
    const envelope = { ...event };
    delete envelope.did;
    delete envelope.opid;
    return cipher.hashJSON(envelope);
}

async function processEventPages(events = []) {
    const requestedHashes = new Set(events.map(event => event.operation?.signature?.hash)
        .filter(hash => typeof hash === 'string').map(hash => hash.toLowerCase()));
    const deferredHashes = new Set();
    const acceptedHashes = new Set();
    const rejectedEvents = new Set();
    while (true) {
        const response = await writerRequest(() => gatekeeper.processEvents());
        console.log(JSON.stringify(response, null, 4));
        if (response.busy) {
            throw new Error('Gatekeeper is already processing events');
        }
        const hashes = response.capacityDeferredHashes ?? [];
        if (response.capacityDeferred > 0 && hashes.length === 0) {
            throw new Error('Gatekeeper did not identify capacity-deferred operations');
        }
        for (const hash of hashes) {
            const normalized = hash.toLowerCase();
            if (requestedHashes.has(normalized)) deferredHashes.add(normalized);
        }
        for (const hash of response.acceptedHashes ?? []) acceptedHashes.add(hash.toLowerCase());
        for (const event of response.rejectedEvents ?? []) rejectedEvents.add(eventFingerprint(event));
        if (!response.hasMore) return { deferredHashes, acceptedHashes, rejectedEvents };
    }
}

async function importEventBatches(remaining) {
    if (!Array.isArray(remaining)) throw new Error('Batch file must contain an array of events');
    let inconclusivePasses = 0;
    while (remaining.length > 0) {
        const retry = [];
        for (let offset = 0; offset < remaining.length; offset += 100) {
            let chunk = remaining.slice(offset, offset + 100);
            let stalled = false;
            while (chunk.length > 0) {
                const response = await writerRequest(() => gatekeeper.importBatch(chunk));
                console.log(response);
                const deferred = new Set((response.capacityDeferredIndices ?? [])
                    .filter(index => Number.isInteger(index) && index >= 0 && index < chunk.length));
                if (deferred.size !== (response.capacityDeferred ?? deferred.size)) {
                    throw new Error('Gatekeeper did not identify capacity-deferred inputs');
                }
                const rejected = new Set(response.rejectedIndices ?? []);
                const processed = await processEventPages(chunk);
                const unadmitted = [];
                for (const [index, event] of chunk.entries()) {
                    if (rejected.has(index)) continue;
                    const hash = event.operation?.signature?.hash;
                    if (deferred.has(index)) unadmitted.push(event);
                    else if (typeof hash === 'string' && processed.deferredHashes.has(hash.toLowerCase())) retry.push(event);
                    else if (typeof hash === 'string' && processed.acceptedHashes.has(hash.toLowerCase())) continue;
                    else if (processed.rejectedEvents.has(eventFingerprint(event))) continue;
                    else retry.push(event);
                }
                if (stalled && unadmitted.length === chunk.length) {
                    throw new Error('Gatekeeper import capacity remains full. Retry the file when capacity is available.');
                }
                stalled = unadmitted.length === chunk.length;
                chunk = unadmitted;
            }
        }
        if (retry.length === remaining.length) {
            inconclusivePasses += 1;
            if (inconclusivePasses >= MAX_GATEKEEPER_RETRIES) {
                throw new Error(`No conclusive result for ${retry.length} events after writer handoff retries. Retry the file.`);
            }
            await new Promise(resolve => setTimeout(resolve, 100 * inconclusivePasses));
        }
        else {
            inconclusivePasses = 0;
        }
        remaining = retry;
    }
}

async function importDIDFile(file) {
    try {
        const dids = JSON.parse(fs.readFileSync(file).toString());
        if (!Array.isArray(dids)) throw new Error('DID file must contain an array of histories');
        await importEventBatches(dids.flat());
    }
    catch (error) {
        process.exitCode = 1;
        console.error(error);
    }
}

program
    .version('1.0.0')
    .description('Admin CLI tool')
    .configureHelp({ sortSubcommands: true });

program
    .command('resolve-did <did> [confirm]')
    .description('Return document associated with DID')
    .action(async (did, confirm) => {
        try {
            const doc = await gatekeeper.resolveDID(did, { confirm: !!confirm });
            console.log(JSON.stringify(doc, null, 4));
        }
        catch {
            console.error(`cannot resolve ${did}`);
        }
    });

program
    .command('verify-did <did>')
    .description('Return verified document associated with DID')
    .action(async (did) => {
        try {
            const doc = await gatekeeper.resolveDID(did, { verify: true });
            console.log(JSON.stringify(doc, null, 4));
        }
        catch {
            console.error(`cannot verify ${did}`);
        }
    });

program
    .command('get-dids [updatedAfter] [updatedBefore] [confirm] [resolve]')
    .description('Fetch all DIDs')
    .action(async (updatedAfter, updatedBefore, confirm, resolve) => {
        try {
            let options = {};

            const after = new Date(updatedAfter);

            if (!isNaN(after.getTime())) {
                options.updatedAfter = after.toISOString();
            }

            const before = new Date(updatedBefore);

            if (!isNaN(before.getTime())) {
                options.updatedBefore = before.toISOString();
            }

            if (confirm) {
                options.confirm = confirm === 'true';
            }

            if (resolve) {
                options.resolve = resolve === 'true';
            }

            const dids = await gatekeeper.getDIDs(options);
            console.log(JSON.stringify(dids, null, 4));
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('perf-test [full]')
    .description('DID resolution performance test')
    .action(async (full) => {
        try {
            console.time('getDIDs');
            const dids = await gatekeeper.getDIDs();
            console.timeEnd('getDIDs');

            console.log(`${dids.length} DIDs`);

            console.time('resolveDID(did, { confirm: true })');
            for (const did of dids) {
                await gatekeeper.resolveDID(did, { confirm: true });
            }
            console.timeEnd('resolveDID(did, { confirm: true })');

            let batch = [];
            console.time('getDIDs({ dids: batch, confirm: true, resolve: true })');
            for (const did of dids) {
                batch.push(did);

                if (batch.length > 99) {
                    await gatekeeper.getDIDs({ dids: batch, confirm: true, resolve: true });
                    batch = [];
                }
            }
            await gatekeeper.getDIDs({ dids: batch, confirm: true, resolve: true });
            console.timeEnd('getDIDs({ dids: batch, confirm: true, resolve: true })');

            console.time('resolveDID(did, { confirm: false })');
            for (const did of dids) {
                await gatekeeper.resolveDID(did, { confirm: false });
            }
            console.timeEnd('resolveDID(did, { confirm: false })');

            batch = [];
            console.time('getDIDs({ dids: batch, confirm: false, resolve: true })');
            for (const did of dids) {
                batch.push(did);

                if (batch.length > 99) {
                    await gatekeeper.getDIDs({ dids: batch, confirm: false, resolve: true });
                    batch = [];
                }
            }
            await gatekeeper.getDIDs({ dids: batch, confirm: false, resolve: true });
            console.timeEnd('getDIDs({ dids: batch, confirm: false, resolve: true })');

            console.time('exportDIDs');
            await gatekeeper.exportDIDs(dids);
            console.timeEnd('exportDIDs');

            if (full) {
                console.time('resolveDID(did, { verify: true })');
                for (const did of dids) {
                    await gatekeeper.resolveDID(did, { verify: true });
                }
                console.timeEnd('resolveDID(did, { verify: true })');

                batch = [];
                console.time('getDIDs({ dids: batch, verify: true, resolve: true })');
                for (const did of dids) {
                    batch.push(did);

                    if (batch.length > 99) {
                        await gatekeeper.getDIDs({ dids: batch, verify: true, resolve: true });
                        batch = [];
                    }
                }
                await gatekeeper.getDIDs({ dids: batch, verify: true, resolve: true });
                console.timeEnd('getDIDs({ dids: batch, verify: true, resolve: true })');
            }
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('export-did <did>')
    .description('Export DID to file')
    .action(async (did) => {
        try {
            const ops = await gatekeeper.exportDIDs([did]);
            console.log(JSON.stringify(ops, null, 4));
        }
        catch (error) {
            console.error(error.message);
        }
    });

program
    .command('import-did <file>')
    .description('Import and process DID from file')
    .action(importDIDFile);

program
    .command('export-dids')
    .description('Export all DIDs')
    .action(async () => {
        try {
            const response = await gatekeeper.exportDIDs();
            console.log(JSON.stringify(response, null, 4));
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('import-dids <file>')
    .description('Import and process DIDs from file')
    .action(importDIDFile);

program
    .command('export-batch')
    .description('Export all events in a batch')
    .action(async () => {
        try {
            const response = await gatekeeper.exportBatch();
            console.log(JSON.stringify(response, null, 4));
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('import-batch-file <file> [registry]')
    .description('Import and process batch of events')
    .action(async (file, registry) => {
        if (!registry) {
            registry = 'local';
        }

        try {
            const contents = fs.readFileSync(file).toString();
            let remaining = JSON.parse(contents);
            if (!Array.isArray(remaining)) throw new Error('Batch file must contain an array of events');
            for (const event of remaining) event.registry = registry;

            await importEventBatches(remaining);
        }
        catch (error) {
            process.exitCode = 1;
            console.error(error);
        }
    });

program
    .command('hash-dids <file>')
    .description('Compute hash of batch')
    .action(async (file) => {
        try {
            const contents = fs.readFileSync(file).toString();
            const batch = JSON.parse(contents);

            // Have to sort before the hash
            //batch.sort((a, b) => a[0].time - b[0].time);
            batch.sort((a, b) => new Date(a[0].operation.signature.signed) - new Date(b[0].operation.signature.signed));

            const hash = cipher.hashJSON(batch);
            console.log(hash);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('show-queue <registry>')
    .description('Show the current bounded queue page for a registry')
    .action(async (registry) => {
        try {
            const batch = await gatekeeper.getQueue(registry);
            console.log(JSON.stringify(batch, null, 4));
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('verify-db')
    .description('Audit stored DID signatures and repair invalid or expired histories')
    .action(async () => {
        try {
            const response = await gatekeeper.verifyDb();
            console.log(`${JSON.stringify(response)}`);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('list-registries')
    .description('List supported registries')
    .action(async () => {
        try {
            const response = await gatekeeper.listRegistries();
            console.log(JSON.stringify(response, null, 4));
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('process-events')
    .description('Process events queue')
    .action(async () => {
        try {
            await processEventPages();
        }
        catch (error) {
            process.exitCode = 1;
            console.error(error);
        }
    });

program
    .command('get-status')
    .description('Report Gatekeeper operational status (DID counts: Search Server /api/v1/status)')
    .action(async () => {
        try {
            const response = await gatekeeper.getStatus();
            console.log(JSON.stringify(response, null, 4));
        }
        catch (error) {
            console.error(error);
        }
    });


program
    .command('cas-add-text <text>')
    .description('Add text to the CAS')
    .action(async (text) => {
        try {
            const cid = await gatekeeper.addText(text);
            console.log(cid);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('cas-get-text <cid>')
    .description('Get text from the CAS')
    .action(async (cid) => {
        try {
            const text = await gatekeeper.getText(cid);
            console.log(text);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('cas-add-file <file>')
    .description('Add a file to the CAS')
    .action(async (file) => {
        try {
            const data = fs.readFileSync(file);
            const cid = await gatekeeper.addData(data);
            console.log(cid);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('cas-get-file <cid> <file>')
    .description('Get a file from the CAS')
    .action(async (cid, file) => {
        try {
            const data = await gatekeeper.getData(cid);
            fs.writeFileSync(file, data);
            console.log(`Data written to ${file}`);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('cas-add-json <file>')
    .description('Add JSON file to the CAS')
    .action(async (file) => {
        try {
            const contents = fs.readFileSync(file);
            const json = JSON.parse(contents.toString());
            const cid = await gatekeeper.addJSON(json);
            console.log(cid);
        }
        catch (error) {
            console.error(error);
        }
    });

program
    .command('cas-get-json <cid>')
    .description('Get JSON from the CAS')
    .action(async (cid) => {
        try {
            const json = await gatekeeper.getJSON(cid);
            console.log(JSON.stringify(json, null, 2));
        } catch (error) {
            console.error(error);
        }
    });

program
    .command('get-block <registry> [blockHeightOrHash]')
    .description('Get block info for registry')
    .action(async (registry, blockHeightOrHash) => {
        try {
            const block = await gatekeeper.getBlock(registry, blockHeightOrHash);
            console.log(JSON.stringify(block, null, 2));
        } catch (error) {
            console.error(error);
        }
    });

async function run() {
    gatekeeper.connect({ url: gatekeeperURL });
    program.parse(process.argv);
}

run();
