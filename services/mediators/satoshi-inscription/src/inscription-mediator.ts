import BtcClient, {Block, BlockVerbose, BlockHeader, BlockTxVerbose} from 'bitcoin-core';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
import { gunzipSync } from 'zlib';
import { BIP32Factory } from 'bip32';
import GatekeeperClient from '@mdip/gatekeeper/client';
import JsonFile from './db/jsonfile.js';
import JsonRedis from './db/redis.js';
import JsonMongo from './db/mongo.js';
import JsonSQLite from './db/sqlite.js';
import JsonPostgres from './db/postgres.js';
import config from './config.js';
import { GatekeeperEvent, Operation } from '@mdip/gatekeeper/types';
import Inscription from '@mdip/inscription';
import { childLogger } from '@mdip/common/logger';
import { isRetryableChainError, runService } from './lifecycle.js';
import { importEventBatch } from './import-batch.js';
import {
    AccountKeys,
    MediatorDb,
    MediatorDbInterface,
    DiscoveredItem,
    DiscoveredInscribedItem,
    FundInput,
    InscribedKey,
    BlockVerbosity,
} from './types.js';

const REGISTRY = config.chain + "-Inscription";
const PROTOCOL_TAG = Buffer.from('MDIP', 'ascii');
const SMART_FEE_MODE = "CONSERVATIVE";
const SHUTDOWN_TIMEOUT_MS = 10_000;

const READ_ONLY = config.exportInterval === 0;
const log = childLogger({ service: 'satoshi-inscription-mediator' });

const gatekeeper = new GatekeeperClient();
const btcClient = new BtcClient({
    username: config.user,
    password: config.pass,
    host: `http://${config.host}:${config.port}`,
    ...(READ_ONLY ? {} : { wallet: config.wallet }),
});
const inscription = new Inscription({
    feeMax: config.feeMax,
    network: config.network,
});

bitcoin.initEccLib(ecc);
const bip32 = BIP32Factory(ecc);

let jsonPersister: MediatorDbInterface;
let importRunning = false;
let exportRunning = false;
let shuttingDown = false;
let importTimer: ReturnType<typeof setTimeout> | null = null;
let exportTimer: ReturnType<typeof setTimeout> | null = null;
let chainRetryTimer: ReturnType<typeof setTimeout> | null = null;
let resolveChainRetry: (() => void) | null = null;
let importTask: Promise<void> | null = null;
let exportTask: Promise<void> | null = null;
let cleanupPromise: Promise<void> | null = null;
let pendingExportSave: (() => Promise<void>) | null = null;
const dependencyRequests = new AbortController();

function gatekeeperErrorCode(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const value = error as { error?: unknown; code?: unknown };
    return typeof value.error === 'string' ? value.error
        : typeof value.code === 'string' ? value.code : undefined;
}

function isRetryableGatekeeperError(error: unknown): boolean {
    const code = gatekeeperErrorCode(error);
    return code === 'gatekeeper_read_only' || code === 'database_unavailable'
        || typeof error === 'string' && /socket hang up|ECONNREFUSED|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ESOCKETTIMEDOUT|ETIMEDOUT|ERR_NETWORK|network error|timeout.*exceeded/i.test(error);
}

async function currentIndexEpoch(): Promise<string> {
    return (await gatekeeper.exportIndex({
        mode: 'changes', limit: 1, includeOperations: false, includeDIDHistories: false,
    })).indexEpoch;
}

async function finishPendingQueueClear(): Promise<void> {
    const marker = (await jsonPersister.loadDb())?.pendingQueueClear;
    if (!marker) return;
    try {
        if (!await gatekeeper.clearQueue(REGISTRY, marker.hashes, marker.epoch)) {
            throw new Error(`Failed to acknowledge ${REGISTRY} publication queue`);
        }
    }
    catch (error) {
        if (gatekeeperErrorCode(error) !== 'gatekeeper_index_epoch_changed') throw error;
        log.warn('Discarding stale publication acknowledgement after Gatekeeper epoch change');
    }
    await jsonPersister.updateDb(db => { db.pendingQueueClear = undefined; });
}

async function retryPendingExportSave(): Promise<void> {
    if (!pendingExportSave) return;
    await pendingExportSave();
    pendingExportSave = null;
}

async function createPersister(): Promise<MediatorDbInterface> {
    let persister: MediatorDbInterface | undefined;

    try {
        if (config.db === 'redis') {
            const db = new JsonRedis(REGISTRY);
            persister = db;
            await db.connect();
        }
        else if (config.db === 'mongodb') {
            const db = new JsonMongo(REGISTRY);
            persister = db;
            await db.connect();
        }
        else if (config.db === 'sqlite') {
            const db = new JsonSQLite(REGISTRY);
            persister = db;
            await db.connect();
        }
        else if (config.db === 'postgres') {
            const db = new JsonPostgres(REGISTRY);
            persister = db;
            await db.connect();
        }
        else {
            persister = new JsonFile(REGISTRY);
        }
    }
    catch (error) {
        if (persister) {
            await persister.stop().catch(() => {});
        }
        throw error;
    }

    return persister!;
}

async function loadDb(): Promise<MediatorDb> {
    const newDb: MediatorDb = {
        height: 0,
        time: "",
        blockCount: 0,
        blocksScanned: 0,
        blocksPending: 0,
        txnsScanned: 0,
        discovered: [],
    };

    const db = await jsonPersister.loadDb();

    return db || newDb;
}

async function getBlockTxCount(hash: string, header?: BlockHeader): Promise<number> {
    if (typeof header?.nTx === 'number') {
        return header.nTx;
    }

    const block = await btcClient.getBlock(hash, BlockVerbosity.JSON) as Block;
    return Array.isArray(block.tx) ? block.tx.length : 0;
}

async function resolveScanStart(blockCount: number): Promise<number> {
    const db = await loadDb();

    if (!db.hash) {
        return db.height ? db.height + 1 : config.startBlock;
    }

    let header: BlockHeader | undefined;
    try {
        header = await btcClient.getBlockHeader(db.hash) as BlockHeader;
    } catch {
        header = undefined;
    }

    if ((header?.confirmations ?? 0) > 0) {
        return db.height + 1;
    }

    log.warn(`Reorg detected at height ${db.height}, rewinding to a confirmed block...`);

    let height = db.height;
    let hash = db.hash;
    let txnsToSubtract = 0;

    while (hash && height >= config.startBlock) {
        let currentHeader: BlockHeader;
        try {
            currentHeader = await btcClient.getBlockHeader(hash) as BlockHeader;
        } catch {
            break;
        }

        if ((currentHeader.confirmations ?? 0) > 0) {
            const resolvedHeight = currentHeader.height ?? height;
            const resolvedTime = currentHeader.time ? new Date(currentHeader.time * 1000).toISOString() : '';
            const resolvedHash = hash;
            const resolvedBlocksPending = blockCount - resolvedHeight;
            const resolvedTxnsToSubtract = txnsToSubtract;
            await jsonPersister.updateDb((data) => {
                data.height = resolvedHeight;
                data.hash = resolvedHash;
                data.time = resolvedTime;
                data.blocksScanned = Math.max(0, resolvedHeight - config.startBlock + 1);
                data.txnsScanned = Math.max(0, data.txnsScanned - resolvedTxnsToSubtract);
                data.blockCount = blockCount;
                data.blocksPending = resolvedBlocksPending;
            });
            return resolvedHeight + 1;
        }

        txnsToSubtract += await getBlockTxCount(hash, currentHeader);

        if (!currentHeader.previousblockhash) {
            break;
        }

        hash = currentHeader.previousblockhash;
        height = (currentHeader.height ?? height) - 1;
    }

    const fallbackHeight = config.startBlock;
    let fallbackHash = '';
    let fallbackTime = '';

    try {
        fallbackHash = await btcClient.getBlockHash(fallbackHeight);
        const fallbackHeader = await btcClient.getBlockHeader(fallbackHash) as BlockHeader;
        fallbackTime = fallbackHeader.time ? new Date(fallbackHeader.time * 1000).toISOString() : '';
    } catch {
        fallbackHash = '';
    }

    await jsonPersister.updateDb((data) => {
        data.height = fallbackHeight;
        if (fallbackHash) {
            data.hash = fallbackHash;
        }
        data.time = fallbackTime;
        data.blocksScanned = 0;
        data.txnsScanned = 0;
        data.blockCount = blockCount;
        data.blocksPending = blockCount - fallbackHeight;
    });

    return fallbackHeight + 1;
}

async function extractOperations(
    txn: BlockTxVerbose, height: number, index: number, timestamp: string,
): Promise<DiscoveredInscribedItem | undefined> {
    try {
        const txid = txn.txid;
        const slices: Buffer[] = [];

        txn.vin.forEach((vin, vinIdx) => {
            if (!vin.txinwitness || vin.txinwitness.length < 3) {
                return;
            }

            const tapScriptHex = vin.txinwitness[vin.txinwitness.length - 2];
            const buf = Buffer.from(tapScriptHex, 'hex');
            if (!buf.includes(PROTOCOL_TAG)) {
                return;
            }

            const decomp = bitcoin.script.decompile(buf) || [];
            const tagIdx = decomp.findIndex(
                el => Buffer.isBuffer(el) && (el as Buffer).equals(PROTOCOL_TAG)
            );
            if (tagIdx === -1) {
                return;
            }

            const chunkBufs: Buffer[] = [];
            for (let j = tagIdx + 1; j < decomp.length; j++) {
                const el = decomp[j];
                if (typeof el === 'number') {
                    break;
                }
                chunkBufs.push(el as Buffer);
            }

            if (chunkBufs.length) {
                slices[vinIdx] = Buffer.concat(chunkBufs);
            }
        });

        const orderedSlices = slices.filter(Boolean);
        if (orderedSlices.length === 0) {
            return;
        }

        const payload = Buffer.concat(orderedSlices);
        if (!payload.length) {
            return;
        }

        let ops: unknown;
        try {
            const marker = payload[0];
            let raw: Buffer;

            if (marker === 0x01) {
                // gzip(JSON)
                raw = gunzipSync(payload.subarray(1));
            } else if (marker === 0x00) {
                // plain JSON (utf8)
                raw = payload.subarray(1);
            } else {
                return;
            }

            ops = JSON.parse(raw.toString('utf8'));
        } catch (e) {
            log.warn(`bad payload at ${txid}:${index} – ${e}`);
            return;
        }

        const isOp = (o: any): o is Operation =>
            o && typeof o === 'object' &&
            ['create', 'update', 'delete'].includes(o.type);

        if (!Array.isArray(ops) || ops.some(o => !isOp(o))) {
            log.warn(`invalid Operation array at ${txid}:${index}`);
            return;
        }

        const events: GatekeeperEvent[] = ops.map((op, i) => ({
            registry : REGISTRY,
            time : timestamp,
            ordinal : [height, index, i],
            operation : op,
            blockchain : {
                height,
                index: index,
                txid,
                batch: '(witness)',
                opidx: i
            }
        }));

        return { events };
    }
    catch (error) {
        log.error({ error }, 'Error fetching txn');
    }
}

async function fetchBlock(height: number, blockCount: number): Promise<void> {
    try {
        const blockHash = await btcClient.getBlockHash(height);
        const block = await btcClient.getBlock(blockHash, BlockVerbosity.JSON_TX_DATA) as BlockVerbose;
        const timestamp = new Date(block.time * 1000).toISOString();
        const discovered: DiscoveredInscribedItem[] = [];

        for (let i = 0; i < block.tx.length; i++) {
            const tx = block.tx[i];

            log.debug(`${height} ${String(i).padStart(4)} ${tx.txid}`);

            const asm: string | undefined = tx.vout?.[0]?.scriptPubKey?.asm;
            if (!asm || !asm.startsWith('OP_RETURN 4d44495001')) {
                continue;
            }

            const item = await extractOperations(tx, height, i, timestamp);
            if (item) discovered.push(item);
        }

        await addBlock(height, blockHash, block.time);
        await jsonPersister.updateDb((db) => {
            db.discovered.push(...discovered);
            db.height = height;
            db.hash = blockHash;
            db.time = timestamp;
            db.blocksScanned = height - config.startBlock + 1;
            db.txnsScanned += block.tx.length;
            db.blockCount = blockCount;
            db.blocksPending = blockCount - height;
        });
    } catch (error) {
        log.error({ error }, 'Error fetching block');
        throw error;
    }
}

async function scanBlocks(): Promise<void> {
    let blockCount = await btcClient.getBlockCount();

    log.info(`current block height: ${blockCount}`);

    let start = await resolveScanStart(blockCount);

    for (let height = start; height <= blockCount && !shuttingDown; height++) {
        log.debug(`${height}/${blockCount} blocks (${(100 * height / blockCount).toFixed(2)}%)`);
        await fetchBlock(height, blockCount);
        blockCount = await btcClient.getBlockCount();
    }
}

async function importBatch(item: DiscoveredInscribedItem): Promise<{
    update: DiscoveredInscribedItem;
    capacityDeferred: boolean;
} | undefined> {
    if (item.imported && item.processed) {
        return;
    }

    const events = item.events;
    if (events.length === 0) {
        return;
    }

    let logObj: DiscoveredItem = {
        height: item.events[0].ordinal![0],
        index: item.events[0].blockchain!.index!,
        time: item.events[0].time,
        txid: item.events[0].blockchain!.txid!,
    };

    let update: DiscoveredInscribedItem = { ...item };
    let capacityDeferred = false;

    try {
        const result = await importEventBatch(gatekeeper, events);
        update.imported = result.imported;
        capacityDeferred = result.capacityDeferred;
        if (result.complete) {
            update.processed = result.processed;
        }
        logObj = { ...logObj, imported: update.imported, processed: update.processed };
    } catch (error) {
        if (shuttingDown) return;
        if (isRetryableGatekeeperError(error)) {
            return { update, capacityDeferred: true };
        }
        update.error = JSON.stringify(`Error importing inscribed batch: ${error}`);
        logObj = { ...logObj, error: update.error };
    }

    log.debug({ logObj }, 'inscription log');
    return { update, capacityDeferred };
}

function sameItem(a: InscribedKey, b: InscribedKey) {
    return a.height === b.height && a.index === b.index && a.txid === b.txid;
}

function keyFromItem(item: DiscoveredInscribedItem): InscribedKey {
    return {
        height: item.events[0]!.blockchain!.height!,
        index: item.events[0]!.blockchain!.index!,
        txid: item.events[0]!.blockchain!.txid!,
    };
}

async function importBatches(): Promise<boolean> {
    const db = await loadDb();

    // Later batches can supply dependencies that release Gatekeeper's pending capacity.
    for (const item of db.discovered ?? []) {
        if (shuttingDown) {
            break;
        }

        const result = await importBatch(item);
        if (!result) {
            continue;
        }
        const { update } = result;

        await jsonPersister.updateDb((db) => {
            const list = db.discovered ?? [];
            const idx = list.findIndex(d => sameItem(keyFromItem(d), keyFromItem(update)));
            if (idx >= 0) {
                list[idx] = update;
            }
        });
    }

    return true;
}

async function extractCommitHex(revealHex: string) {

    const revealTx = bitcoin.Transaction.fromHex(revealHex);

    let commitTxid: string | undefined;

    for (const inp of revealTx.ins) {
        const w = inp.witness;
        if (!w || w.length < 3) {
            continue;
        }

        const tScript = Buffer.from(w[w.length - 2]);
        if (!tScript.includes(PROTOCOL_TAG)) {
            continue;
        }

        if (!commitTxid) {
            commitTxid = Buffer.from(inp.hash).reverse().toString('hex');
            break;
        }
    }

    if (!commitTxid) {
        throw new Error('no Taproot-inscription inputs found in reveal tx');
    }

    const wtx = await btcClient.getTransaction(commitTxid).catch(() => undefined);
    if (wtx?.hex) {
        return wtx.hex;
    }

    return await btcClient.getRawTransaction(commitTxid, 0) as string;
}

async function getAccountXprvsFromCore(): Promise<AccountKeys> {
    const { descriptors } = await btcClient.listDescriptors(true);

    let rootXprv: string | undefined;
    let parsedCoin: number | undefined;
    let parsedAccount: number | undefined;

    for (const { desc } of descriptors) {
        const xprvMatch = desc.match(/\((?:\[.*?])?([xt]prv[1-9A-HJ-NP-Za-km-z]+)(?:\/(\d+)h\/(\d+)h\/(\d+)h)?/);
        if (!xprvMatch) {
            continue;
        }

        rootXprv = xprvMatch[1];

        if (xprvMatch[2] && xprvMatch[3] && xprvMatch[4]) {
            parsedCoin    = parseInt(xprvMatch[3], 10);
            parsedAccount = parseInt(xprvMatch[4], 10);
        }
        break;
    }

    if (!rootXprv) {
        throw new Error('Could not locate any xprv/tprv in wallet descriptors.');
    }

    const isTestnet = ['testnet', 'signet', 'regtest'].includes(String(config.network));
    const coin = parsedCoin ?? (isTestnet ? 1 : 0);
    const account = parsedAccount ?? 0;

    const net = bitcoin.networks[config.network];
    const root = bip32.fromBase58(rootXprv, net);

    const bip86Node = root.derivePath(`m/86'/${coin}'/${account}'`);
    const bip84Node = root.derivePath(`m/84'/${coin}'/${account}'`);

    return {
        bip86: bip86Node.toBase58(),
        bip84: bip84Node.toBase58(),
    };
}

async function getUnspentOutputs() {
    const unspentOutputs = (await btcClient.listUnspent()).sort((a, b) => a.amount - b.amount);

    const utxos: FundInput[] = [];
    for (const unspent of unspentOutputs) {
        if (!unspent.address) {
            continue;
        }
        const addrInfo = await btcClient.getAddressInfo(unspent.address);
        if (!addrInfo.hdkeypath || !addrInfo.desc) {
            continue;
        }
        if (addrInfo.desc.startsWith('wpkh(')) {
            utxos.push({
                type: 'p2wpkh',
                txid: unspent.txid,
                vout: unspent.vout,
                amount: Math.round(unspent.amount * 1e8),
                hdkeypath: addrInfo.hdkeypath,
            });
        } else if (addrInfo.desc.startsWith('tr(')) {
            utxos.push({
                type: 'p2tr',
                txid: unspent.txid,
                vout: unspent.vout,
                amount: Math.round(unspent.amount * 1e8),
                hdkeypath: addrInfo.hdkeypath,
            });
        }
    }

    return utxos;
}

async function getEntryFromMempool(txids: string[]) {
    if (!txids.length) {
        throw new Error('RBF: empty array');
    }

    for (let i = txids.length - 1; i >= 0; i--) {
        const txid = txids[i];
        const entry = await btcClient.getMempoolEntry(txid).catch(() => undefined);
        if (entry) {
            if (entry.fees.modified >= config.feeMax) {
                throw new Error('RBF: Pending reveal transaction already at max fee');
            }
            return { entry, txid };
        }
    }

    throw new Error('RBF: Cannot find pending reveal transaction in mempool');
}

async function checkPendingTransactions(): Promise<boolean> {
    const db = await loadDb();
    if (!db.pendingTaproot) {
        return false;
    }

    const isMined = async (txid: string) => {
        const tx = await btcClient.getTransaction(txid).catch(() => undefined);
        return !!(tx && tx.blockhash);
    };

    const checkPendingTxs = async (txids: string[]) => {
        for (let i = 0; i < txids.length; i++) {
            if (await isMined(txids[i])) {
                return i;
            }
        }
        return -1;
    }

    if (db.pendingTaproot.commitTxid) {
        const mined = await checkPendingTxs([db.pendingTaproot.commitTxid]);
        if (mined >= 0) {
            await jsonPersister.updateDb((db) => {
                if (db.pendingTaproot) {
                    db.pendingTaproot.commitTxid = undefined;
                }
            });
        } else {
            log.debug(`pendingTaproot commitTxid ${db.pendingTaproot.commitTxid}`);
        }
    }

    if (db.pendingTaproot.revealTxids?.length) {
        const mined = await checkPendingTxs(db.pendingTaproot.revealTxids);
        if (mined >= 0) {
            await jsonPersister.updateDb((db) => {
                db.pendingTaproot = undefined;
            });
            return false;
        } else {
            log.debug(`pendingTaproot revealTxid ${db.pendingTaproot.revealTxids.at(-1)}`);
        }
    }

    return true;
}

async function replaceByFee(): Promise<boolean> {
    const db = await loadDb();

    if (!db.pendingTaproot?.revealTxids || !(await checkPendingTransactions())) {
        return false;
    }

    if (!config.rbfEnabled) {
        return true;
    }

    const blockCount = await btcClient.getBlockCount();
    if (db.pendingTaproot.blockCount + config.feeConf >= blockCount) {
        return true;
    }

    const { entry: revealEntry, txid: revealTxid } = await getEntryFromMempool(db.pendingTaproot.revealTxids);
    const revealHex = await btcClient.getRawTransaction(revealTxid, 0) as string;
    const commitHex = await extractCommitHex(revealHex);

    const feeResp = await btcClient.estimateSmartFee(config.feeConf, SMART_FEE_MODE);
    const estSatPerVByte = feeResp.feerate ? Math.ceil(feeResp.feerate * 1e5) : config.feeFallback;

    const currFeeSat = Math.round(revealEntry.fees.modified * 1e8);
    const curSatPerVb = Math.floor(currFeeSat / revealEntry.vsize);

    const utxos = await getUnspentOutputs();
    const keys = await getAccountXprvsFromCore();

    log.info('Bump Fees');

    const newRevealHex = await inscription.bumpTransactionFee(
        db.pendingTaproot.hdkeypath,
        utxos,
        curSatPerVb,
        estSatPerVByte,
        keys,
        commitHex,
        revealHex
    );
    const newRevealTxid = await btcClient.sendRawTransaction(newRevealHex);

    await jsonPersister.updateDb((db) => {
        if (db.pendingTaproot?.revealTxids?.length) {
            db.pendingTaproot.revealTxids.push(newRevealTxid);
            db.blockCount = blockCount;
        }
    });

    log.info(`Reveal TXID: ${newRevealTxid}`);

    return true;
}

async function checkExportInterval(): Promise<boolean> {
    const db = await loadDb();

    if (!db.lastExport) {
        await jsonPersister.updateDb((data) => {
            if (!data.lastExport) {
                data.lastExport = new Date().toISOString();
            }
        });
        return true;
    }

    const lastExport = new Date(db.lastExport).getTime();
    const now = Date.now();
    const elapsedMinutes = (now - lastExport) / (60 * 1000);

    return (elapsedMinutes < config.exportInterval);
}

async function fundWalletMessage() {
    const walletInfo = await btcClient.getWalletInfo();

    if (walletInfo.balance < config.feeMax) {
        const address = await btcClient.getNewAddress('funds', 'bech32m');
        log.warn(`Wallet has insufficient funds (${walletInfo.balance}). Send ${config.chain} to ${address}`);
    }
}

async function anchorBatch(): Promise<void> {

    try {
        await retryPendingExportSave();
        await finishPendingQueueClear();
    }
    catch (error) {
        log.error({ error }, 'Unable to finish publication acknowledgement');
        return;
    }

    if (await checkExportInterval()) {
        return;
    }

    if (await replaceByFee()) {
        return;
    }

    try {
        await fundWalletMessage();
    } catch (error) {
        log.error({ error }, 'Error generating new address');
        return;
    }

    const epoch = await currentIndexEpoch();
    const queue = await gatekeeper.getQueue(REGISTRY);

    if (queue.length === 0) {
        log.debug(`empty ${REGISTRY} queue`);
        return;
    }

    try {
        if (!await gatekeeper.clearQueue(REGISTRY, [], epoch)) {
            throw new Error(`Failed to validate ${REGISTRY} publication queue`);
        }
        const blockCount = await btcClient.getBlockCount();
        const taprootAddr = await btcClient.getNewAddress('', 'bech32m');
        const tapInfo = await btcClient.getAddressInfo(taprootAddr);
        if (!tapInfo.hdkeypath) {
            throw new Error("Taproot information missing hdkeypath");
        }
        const feeResp = await btcClient.estimateSmartFee(config.feeConf, SMART_FEE_MODE);
        const estSatPerVByte = feeResp.feerate ? Math.ceil(feeResp.feerate * 1e5) : config.feeFallback;
        const utxos = await getUnspentOutputs();
        const keys = await getAccountXprvsFromCore();
        const payload = Buffer.from(JSON.stringify(queue), 'utf8');

        const { commitHex, revealHex, batch } = await inscription.createTransactions(
            payload,
            tapInfo.hdkeypath,
            utxos,
            estSatPerVByte,
            keys,
        );

        log.debug({ batch }, 'export batch');

        const commitTxid = await btcClient.sendRawTransaction(commitHex);
        const revealTxid = await btcClient.sendRawTransaction(revealHex);

        log.info(`Commit TXID ${commitTxid}`);
        log.info(`Reveal TXID ${revealTxid}`);

        const hashes = batch.flatMap(operation => operation.signature?.hash ?? []);
        pendingExportSave = () => jsonPersister.updateDb(async (db) => {
            db.pendingTaproot = {
                commitTxid: commitTxid,
                revealTxids: [revealTxid],
                hdkeypath: tapInfo.hdkeypath!,
                blockCount
            };
            db.pendingQueueClear = { epoch, hashes };
            db.lastExport = new Date().toISOString();
        });
        await retryPendingExportSave();
        await finishPendingQueueClear();
    } catch (err) {
        log.error({ error: err }, 'Taproot anchor error');
    }
}

async function importLoop(): Promise<void> {
    if (shuttingDown) {
        return;
    }

    if (importRunning) {
        scheduleImportLoop();
        log.debug(`import loop busy, waiting ${config.importInterval} minute(s)...`);
        return;
    }

    importRunning = true;

    try {
        await scanBlocks();
        await importBatches();
    } catch (error: any) {
        log.error({ error }, 'Error in importLoop');
    } finally {
        importRunning = false;
        if (!shuttingDown) {
            log.debug(`import loop waiting ${config.importInterval} minute(s)...`);
            scheduleImportLoop();
        }
    }
}

async function exportLoop(): Promise<void> {
    if (shuttingDown) {
        return;
    }

    if (exportRunning) {
        scheduleExportLoop();
        log.debug(`Export loop busy, waiting ${config.exportInterval} minute(s)...`);
        return;
    }

    exportRunning = true;

    try {
        await anchorBatch();
    } catch (error) {
        log.error({ error }, 'Error in exportLoop');
    } finally {
        exportRunning = false;
        if (!shuttingDown) {
            log.debug(`export loop waiting ${config.exportInterval} minute(s)...`);
            scheduleExportLoop();
        }
    }
}

async function runImportLoop(): Promise<void> {
    const task = importLoop();
    importTask = task;

    try {
        await task;
    }
    finally {
        if (importTask === task) {
            importTask = null;
        }
    }
}

async function runExportLoop(): Promise<void> {
    const task = exportLoop();
    exportTask = task;

    try {
        await task;
    }
    finally {
        if (exportTask === task) {
            exportTask = null;
        }
    }
}

function scheduleImportLoop(): void {
    if (shuttingDown) {
        return;
    }

    importTimer = setTimeout(() => {
        importTimer = null;
        void runImportLoop();
    }, config.importInterval * 60 * 1000);
}

function scheduleExportLoop(): void {
    if (shuttingDown) {
        return;
    }

    exportTimer = setTimeout(() => {
        exportTimer = null;
        void runExportLoop();
    }, config.exportInterval * 60 * 1000);
}

async function waitForChainRetry(): Promise<void> {
    await new Promise<void>(resolve => {
        resolveChainRetry = resolve;
        chainRetryTimer = setTimeout(() => {
            chainRetryTimer = null;
            resolveChainRetry = null;
            resolve();
        }, 2000);
    });
}

async function waitForChain(): Promise<void> {

    log.info(`Connecting to ${config.chain} node on ${config.host}:${config.port} using wallet '${config.wallet}'`);

    while (!shuttingDown) {
        try {
            const blockchainInfo = await btcClient.getBlockchainInfo() as { chain?: string };
            log.debug({ blockchainInfo }, 'Blockchain Info');

            if (blockchainInfo.chain !== config.rpcChain) {
                throw new Error(
                    `Configured ${config.chain} mediator requires RPC chain '${config.rpcChain}', received '${blockchainInfo.chain}'`
                );
            }

            break;
        } catch (error) {
            if (!isRetryableChainError(error)) {
                throw error;
            }
            log.debug(`Waiting for ${config.chain} node...`);
            await waitForChainRetry();
        }
    }

    if (shuttingDown || READ_ONLY) {
        return;
    }

    try {
        await btcClient.createWallet(config.wallet!);
        log.info(`Wallet '${config.wallet}' created successfully.`);
    } catch (error: any) {
        // If wallet already exists, log a message
        if (error.message.includes("already exists")) {
            log.info(`Wallet '${config.wallet}' already exists.`);
        } else {
            throw error;
        }
    }

    const walletInfo = await btcClient.getWalletInfo();
    log.debug({ walletInfo }, 'Wallet Info');

    await fundWalletMessage();
}

async function addBlock(height: number, hash: string, time: number): Promise<void> {
    if (!await gatekeeper.addBlock(REGISTRY, { hash, height, time })) {
        throw new Error(`Failed to store ${REGISTRY} block ${height} (${hash})`);
    }
}

async function syncBlocks(): Promise<void> {
    const latest = await gatekeeper.getBlock(REGISTRY);
    const currentMax = latest ? latest.height : config.startBlock;
    const blockCount = await btcClient.getBlockCount();

    log.info(`current block height: ${blockCount}`);

    for (let height = currentMax; height <= blockCount; height++) {
        const blockHash = await btcClient.getBlockHash(height);
        const block = await btcClient.getBlock(blockHash) as Block;
        log.debug(`${height}/${blockCount} blocks (${(100 * height / blockCount).toFixed(2)}%)`);
        await addBlock(height, blockHash, block.time);
    }
}

async function main() {
    const jsonFile = new JsonFile(REGISTRY);
    jsonPersister = await createPersister();

    if (shuttingDown) {
        return;
    }

    if (config.db !== 'json') {
        const jsonDb = await jsonPersister.loadDb();
        const fileDb = await jsonFile.loadDb();

        if (!jsonDb && fileDb) {
            await jsonPersister.updateDb(db => {
                Object.assign(db, fileDb);
            });
            log.info(`Database upgraded to ${config.db}`);
        }
        else {
            log.info(`Persisting to ${config.db}`);
        }
    }

    if (config.reimport) {
        await jsonPersister.updateDb(db => {
            for (const item of db.discovered) {
                delete item.imported;
                delete item.processed;
                delete item.error;
            }
        });
    }

    await waitForChain();

    if (shuttingDown) {
        return;
    }

    await gatekeeper.connect({
        url: config.gatekeeperURL,
        signal: dependencyRequests.signal,
        waitUntilReady: true,
        intervalSeconds: 5,
        chatty: true,
    });

    if (shuttingDown) {
        return;
    }

    await syncBlocks();

    if (shuttingDown) {
        return;
    }

    if (config.importInterval > 0) {
        log.info(`Importing operations every ${config.importInterval} minute(s)`);
        scheduleImportLoop();
    }

    if (!READ_ONLY) {
        log.info(`Exporting operations every ${config.exportInterval} minute(s)`);
        log.info(`Txn fees (${REGISTRY}): conf target: ${config.feeConf}, maximum: ${config.feeMax}, fallback Sat/Byte: ${config.feeFallback}`);
        scheduleExportLoop();
    }
}

function clearTimers(): void {
    if (importTimer) {
        clearTimeout(importTimer);
        importTimer = null;
    }
    if (exportTimer) {
        clearTimeout(exportTimer);
        exportTimer = null;
    }
    if (chainRetryTimer) {
        clearTimeout(chainRetryTimer);
        chainRetryTimer = null;
    }
    resolveChainRetry?.();
    resolveChainRetry = null;
}

function cleanup(): Promise<void> {
    if (cleanupPromise) {
        return cleanupPromise;
    }

    shuttingDown = true;
    dependencyRequests.abort();
    clearTimers();

    cleanupPromise = (async () => {
        const results = await Promise.allSettled([importTask, exportTask].filter(Boolean));
        for (const result of results) {
            if (result.status === 'rejected') {
                log.error({ error: result.reason }, 'Mediator loop shutdown error');
            }
        }

        if (jsonPersister) {
            try {
                await jsonPersister.stop();
            }
            catch (error) {
                log.error({ error }, 'Database shutdown error');
            }
        }
    })();

    return cleanupPromise;
}

runService({ start: main, cleanup, log, timeoutMs: SHUTDOWN_TIMEOUT_MS });
