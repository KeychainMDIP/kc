import CipherNode from '@mdip/cipher/node';
import Gatekeeper from '@mdip/gatekeeper';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory.ts';
import type { Operation } from '@mdip/gatekeeper/types';
import { jest } from '@jest/globals';

import InMemoryOperationSyncStore from '../../services/mediators/hyperswarm/src/db/memory.ts';
import NegentropyAdapter, {
    type ReconciliationWindow,
} from '../../services/mediators/hyperswarm/src/negentropy/adapter.ts';
import {
    encodeNegentropyFrame,
    normalizePeerCapabilities,
    type PeerCapabilities,
} from '../../services/mediators/hyperswarm/src/negentropy/protocol.ts';
import { MDIP_EPOCH_SECONDS } from '../../services/mediators/hyperswarm/src/sync-mapping.ts';
import {
    decodeFramedMessages,
    encodeFramedMessage as encodeTransportFrame,
} from '../../services/mediators/hyperswarm/src/transport-framing.ts';
import TestHelper from '../gatekeeper/helper.ts';
import {
    createMediatorNode,
    getMediatorNodeContext,
    installMediatorMocks,
    type MediatorNode,
} from './hyperswarm-mediator-harness.ts';
import {
    createRecordingDuplexPair,
    type RecordingDuplexPair,
} from './recording-duplex.ts';

export const nativeFrame = (value: string): Uint8Array => Buffer.from(value);

export function reconciliationWindow(message: Record<string, unknown>): ReconciliationWindow {
    const window = message.window as { until: number; limit: number; after?: { ts: number; id: string } };
    return {
        name: 'history_paged',
        fromTs: MDIP_EPOCH_SECONDS,
        toTs: window.until,
        maxRecords: window.limit,
        order: Number(message.windowSeq),
        ...(window.after ? { after: window.after } : {}),
    };
}

export function wireWindow(window: ReconciliationWindow): Record<string, unknown> {
    return {
        until: window.toTs,
        limit: window.maxRecords,
        ...(window.after ? { after: window.after } : {}),
    };
}

installMediatorMocks();

const WIRE_PROTOCOL_VERSION = 2;
export const hash = (char: string) => char.repeat(64);

interface ProtocolNode {
    node: MediatorNode;
    store: InMemoryOperationSyncStore;
    adapter: NegentropyAdapter;
}

export interface AttachedPeer {
    peerKey: string;
    pair: RecordingDuplexPair;
}

export function nextTurn(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

export async function eventually(assertion: () => boolean | Promise<boolean>, turns = 100): Promise<void> {
    for (let turn = 0; turn < turns; turn += 1) {
        if (await assertion()) {
            return;
        }
        await nextTurn();
    }
    throw new Error(`observable mediator condition did not settle after ${turns} turns`);
}

export function compatibleCapabilities(overrides: PeerCapabilities = {}) {
    return normalizePeerCapabilities(overrides);
}

export function peerPing(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        type: 'ping',
        version: WIRE_PROTOCOL_VERSION,
        name: 'peer',
        peerDids: [],
        ...overrides,
    };
}

export function encodeFramedMessage(payload: string | Uint8Array): Buffer {
    if (typeof payload !== 'string') {
        return encodeTransportFrame(payload);
    }
    let value: unknown;
    try {
        value = JSON.parse(payload);
    }
    catch {
        return encodeTransportFrame(payload);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return encodeTransportFrame(payload);
    }
    const message = value as Record<string, unknown>;
    const needsRound = new Set([
        'neg_open', 'neg_msg', 'neg_close',
    ]).has(String(message.type));
    return encodeTransportFrame(JSON.stringify(needsRound && message.round === undefined
        ? { round: 0, ...message }
        : message));
}

export function decodeWrites(pair: RecordingDuplexPair): Array<Record<string, unknown>> {
    return pair.transcript.flatMap(entry => {
        const decoded = decodeFramedMessages(entry.raw);
        return decoded.messages.map(message => JSON.parse(message.toString('utf8')) as Record<string, unknown>);
    });
}

export function requestedOpsPush(
    pair: RecordingDuplexPair,
    operations: Operation[],
    overrides: Record<string, unknown> = {},
): Record<string, unknown> {
    const request = decodeWrites(pair).filter(message => message.type === 'ops_req').at(-1);
    if (!request) {
        throw new Error('expected an active ops_req');
    }
    return {
        type: 'ops_push',
        sessionId: request.sessionId,
        transferId: request.transferId,
        page: 0,
        hasMore: false,
        operations,
        ...overrides,
    };
}

export async function deliverAuthorizedPush(
    protocolNode: ProtocolNode,
    peerKey: string,
    pair: RecordingDuplexPair,
    open: Record<string, unknown>,
    operations: Operation[],
): Promise<void> {
    const ids = operations.map(operation => operation.signature!.hash);
    let request = decodeWrites(pair).filter(message => (
        message.type === 'ops_req'
        && Array.isArray(message.ids)
        && ids.every(id => (message.ids as string[]).includes(id))
    )).at(-1);
    if (!request) {
        const transferId = decodeWrites(pair).filter(message => (
            message.type === 'ops_offer' || message.type === 'ops_req'
        )).length;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_offer',
            sessionId: open.sessionId,
            transferId,
            ids,
        }));
        request = decodeWrites(pair).filter(message => message.type === 'ops_req').at(-1);
    }
    if (!request) {
        throw new Error('expected an authorized ops_req');
    }
    await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
        peerKey,
        requestedOpsPush(pair, operations),
    ));
}

export async function makeOperations(count: number): Promise<Operation[]> {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('hyperswarm-protocol-fixtures'),
        didPrefix: 'did:test',
        ipfsEnabled: false,
        registries: ['hyperswarm'],
    });
    const cipher = new CipherNode();
    const helper = new TestHelper(gatekeeper, cipher);
    const operations: Operation[] = [];

    for (let index = 0; index < count; index += 1) {
        const operation = await helper.createAgentOp(cipher.generateRandomJwk(), {
            registry: 'hyperswarm',
        });
        operation.signature!.signed = new Date(Date.now() - ((count - index + 1) * 60_000)).toISOString();
        operations.push(operation);
    }
    return operations;
}

export async function makeLegacyUpdateWithoutPrevid(): Promise<Operation> {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('hyperswarm-protocol-legacy-update-fixture'),
        didPrefix: 'did:test',
        ipfsEnabled: false,
        registries: ['hyperswarm'],
    });
    const cipher = new CipherNode();
    const helper = new TestHelper(gatekeeper, cipher);
    const keys = cipher.generateRandomJwk();
    const create = await helper.createAgentOp(keys, { registry: 'hyperswarm' });
    const did = await gatekeeper.createDID(create);
    const document = await gatekeeper.resolveDID(did);
    document.didDocumentData = { legacy: true };
    return helper.createUpdateOp(keys, did, document, { excludePrevid: true });
}

export async function makeModernUpdateWithMissingPredecessor(): Promise<Operation> {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('hyperswarm-protocol-modern-missing-predecessor-fixture'),
        didPrefix: 'did:test',
        ipfsEnabled: false,
        registries: ['hyperswarm'],
    });
    const cipher = new CipherNode();
    const helper = new TestHelper(gatekeeper, cipher);
    const keys = cipher.generateRandomJwk();
    const create = await helper.createAgentOp(keys, { registry: 'hyperswarm' });
    const did = await gatekeeper.createDID(create);
    const document = await gatekeeper.resolveDID(did);
    document.didDocumentData = { modern: true };
    return helper.createUpdateOp(keys, did, document);
}

export function makeStructurallyRejectedOperation(): Operation {
    const cipher = new CipherNode();
    const unsignedOperation: Operation = {
        type: 'create',
        created: '2026-01-01T00:00:00.000Z',
        mdip: {
            version: 1,
            type: 'agent',
            registry: 'hyperswarm',
        },
    };
    const hashValue = cipher.hashJSON(unsignedOperation);
    return {
        ...unsignedOperation,
        signature: {
            hash: hashValue,
            signed: '2026-01-01T00:00:00.000Z',
            value: 'invalid-signature',
        },
    };
}

export async function makeDependencyChain(): Promise<Operation[]> {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('hyperswarm-protocol-dependency-fixtures'),
        didPrefix: 'did:test',
        ipfsEnabled: false,
        registries: ['hyperswarm'],
    });
    const cipher = new CipherNode();
    const helper = new TestHelper(gatekeeper, cipher);
    const keys = cipher.generateRandomJwk();
    const controller = await helper.createAgentOp(keys, { registry: 'hyperswarm' });
    const controllerDid = await gatekeeper.createDID(controller);
    const asset = await helper.createAssetOp(controllerDid, keys, { registry: 'hyperswarm' });
    const assetDid = await gatekeeper.createDID(asset);
    const document = await gatekeeper.resolveDID(assetDid);
    document.didDocumentData = { version: 2 };
    const update = await helper.createUpdateOp(keys, assetDid, document);
    await gatekeeper.updateDID(update);
    const deletion = await helper.createDeleteOp(keys, assetDid);
    await gatekeeper.deleteDID(deletion);
    const operations = [controller, asset, update, deletion];
    await gatekeeper.resetDb();
    return operations;
}

export async function makeLargeAssetOperations(count: number, payloadBytes: number): Promise<Operation[]> {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('hyperswarm-protocol-large-fixtures'),
        didPrefix: 'did:test',
        ipfsEnabled: false,
        registries: ['hyperswarm'],
    });
    const cipher = new CipherNode();
    const helper = new TestHelper(gatekeeper, cipher);
    const keys = cipher.generateRandomJwk();
    const controller = await helper.createAgentOp(keys, { registry: 'hyperswarm' });
    const controllerDid = await gatekeeper.createDID(controller);
    const operations: Operation[] = [];

    for (let index = 0; index < count; index += 1) {
        const operation = await helper.createAssetOp(controllerDid, keys, { registry: 'hyperswarm' });
        operation.data = `${index}:${'x'.repeat(payloadBytes)}`;
        const unsigned = { ...operation };
        delete unsigned.signature;
        const hashValue = cipher.hashJSON(unsigned);
        operation.signature = {
            signer: controllerDid,
            signed: new Date(Date.parse(operation.created!) + index + 1).toISOString(),
            hash: hashValue,
            value: cipher.signHash(hashValue, keys.privateJwk),
        };
        await gatekeeper.createDID(operation);
        operations.push(operation);
    }
    await gatekeeper.resetDb();
    return operations;
}


const nodes: MediatorNode[] = [];
const pairs: RecordingDuplexPair[] = [];
let nodeNumber = 0;

export async function createNode(options: {
    keyByte?: number;
    env?: Record<string, string | undefined>;
    maxRecords?: number;
    maxRounds?: number;
} = {}): Promise<ProtocolNode> {
    const maxRecords = options.maxRecords ?? 16;
    const maxRounds = options.maxRounds ?? 8;
    const node = await createMediatorNode({
        name: `protocol-node-${++nodeNumber}`,
        publicKey: Buffer.alloc(32, options.keyByte ?? 0x11),
        env: {
            KC_HYPR_NEGENTROPY_MAX_RECORDS_PER_WINDOW: String(maxRecords),
            KC_HYPR_NEGENTROPY_MAX_ROUNDS_PER_SESSION: String(maxRounds),
            ...options.env,
        },
    });
    nodes.push(node);

    const store = new InMemoryOperationSyncStore();
    await store.start();
    const adapter = await NegentropyAdapter.create({
        syncStore: store,
        deferInitialBuild: true,
    });
    node.run(() => {
        const context = getMediatorNodeContext();
        context.syncStore = store;
        context.negentropyAdapter = adapter;
        node.mediator.__test.setSyncStore(store);
        node.mediator.__test.setNegentropyAdapter(adapter);
    });
    return { node, store, adapter };
}

export function attachPeer(
    protocolNode: ProtocolNode,
    options: {
        peerKeyByte?: number;
        overrides?: Record<string, unknown>;
    } = {},
): AttachedPeer {
    const publicKeyB = Buffer.alloc(32, options.peerKeyByte ?? 0x22);
    const peerKey = publicKeyB.toString('hex');
    const pair = createRecordingDuplexPair({
        publicKeyA: protocolNode.node.publicKey,
        publicKeyB,
        receiveAtA: async () => undefined,
        receiveAtB: async () => undefined,
    });
    pairs.push(pair);

    protocolNode.node.run(() => protocolNode.node.mediator.__test.addConnection(peerKey, {
        connection: pair.connectionA,
        capabilities: compatibleCapabilities(),
        initialPingReceived: true,
        ...options.overrides,
    }));
    return { peerKey, pair };
}

export async function createRemoteOpen(operations: Operation[] = []): Promise<Record<string, unknown>> {
    const source = await createNode();
    if (operations.length > 0) {
        await source.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
    }
    const peer = attachPeer(source, {});
    await source.node.run(() => source.node.mediator.__test.maybeStartPeerSync(peer.peerKey));
    const open = decodeWrites(peer.pair).find(message => message.type === 'neg_open');
    if (!open) {
        throw new Error('expected remote neg_open fixture');
    }
    return open;
}

export function mockTerminalResponder(protocolNode: ProtocolNode): void {
    const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
    jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementation(snapshot => {
        const engine = createEngine(snapshot);
        jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
            nextMsg: null,
            haveIds: [],
            needIds: [],
        });
        return engine;
    });
}

export async function startRequestedTransfer(
    protocolNode: ProtocolNode,
    peerKey: string,
    pair: RecordingDuplexPair,
    operations: Operation[],
): Promise<Record<string, unknown>> {
    const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
    jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
        const engine = createEngine(snapshot);
        jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
            nextMsg: null,
            haveIds: [],
            needIds: operations.map(operation => operation.signature!.hash),
        });
        return engine;
    });
    await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
    const open = decodeWrites(pair).find(message => message.type === 'neg_open');
    if (!open) {
        throw new Error('expected local neg_open');
    }
    await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
        type: 'neg_msg', continuation: null,
        sessionId: open.sessionId,
        windowSeq: open.windowSeq,
        frame: encodeNegentropyFrame(nativeFrame('request-operations')),
    }));
    return open;
}

export function replaceWithOrderedSession(
    protocolNode: ProtocolNode,
    peerKey: string,
    sessionId = 'replacement-session',
): AttachedPeer {
    protocolNode.node.run(() => protocolNode.node.mediator.__test.disconnectPeer(peerKey));
    const replacement = attachPeer(protocolNode, {});
    protocolNode.node.run(
        () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, sessionId),
    );
    return replacement;
}

export async function expectFailedNegentropySessionCanRetry(
    protocolNode: ProtocolNode,
    peerKey: string,
    failedSessionId: unknown,
): Promise<void> {
    expect(protocolNode.node.run(
        () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
    )).toBeNull();
    const replacement = attachPeer(protocolNode, {});
    expect(replacement.peerKey).toBe(peerKey);

    await protocolNode.node.run(
        () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
    );

    const opensAfter = decodeWrites(replacement.pair).filter(message => message.type === 'neg_open');
    expect(opensAfter).toHaveLength(1);
    expect(opensAfter[0]?.sessionId).not.toBe(failedSessionId);
    expect(protocolNode.node.run(
        () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
    )).toEqual({ mode: 'negentropy', sessionId: opensAfter[0]?.sessionId });
}


export async function cleanupProtocolFixtures(): Promise<void> {
    for (const pair of pairs.splice(0).reverse()) {
        await pair.destroy();
    }
    for (const node of nodes.splice(0).reverse()) {
        await node.dispose();
    }
    jest.restoreAllMocks();
}
