import CipherNode from '@mdip/cipher/node';
import Gatekeeper from '@mdip/gatekeeper';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory.ts';
import type { GatekeeperEvent, Operation } from '@mdip/gatekeeper/types';
import { jest } from '@jest/globals';

import InMemoryOperationSyncStore from '../../services/mediators/hyperswarm/src/db/memory.ts';
import { HYPR_INDEX_SYNC_STATE_KEYS } from '../../services/mediators/hyperswarm/src/bootstrap.ts';
import NegentropyAdapter from '../../services/mediators/hyperswarm/src/negentropy/adapter.ts';
import {
    encodeNegentropyFrame,
    normalizePeerCapabilities,
} from '../../services/mediators/hyperswarm/src/negentropy/protocol.ts';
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
    type TrackedHyperswarm,
} from './hyperswarm-mediator-harness.ts';
import {
    createRecordingDuplexPair,
    type RecordingDuplexPair,
} from './recording-duplex.ts';

const nativeFrame = (value: string): Uint8Array => Buffer.from(value);

installMediatorMocks();

const WIRE_PROTOCOL_VERSION = 2;

interface RunningNode {
    node: MediatorNode;
    store: InMemoryOperationSyncStore;
    startSpy: jest.SpiedFunction<InMemoryOperationSyncStore['start']>;
    stopSpy: jest.SpiedFunction<InMemoryOperationSyncStore['stop']>;
}

interface ConnectedPeer {
    pair: RecordingDuplexPair;
    peerKey: string;
}

function countNegOpenMessages(peer: ConnectedPeer): number {
    return peer.pair.transcript.filter(
        entry => entry.direction === 'a-to-b' && entry.messageType === 'neg_open',
    ).length;
}

function nextTurn(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

async function settle(turns = 5): Promise<void> {
    for (let turn = 0; turn < turns; turn += 1) {
        await nextTurn();
    }
}

async function resetNodeGatekeeper(node: MediatorNode): Promise<void> {
    await node.restartGatekeeper();
}

async function eventually(assertion: () => boolean | Promise<boolean>, turns = 100): Promise<void> {
    for (let turn = 0; turn < turns; turn += 1) {
        if (await assertion()) {
            return;
        }
        await nextTurn();
    }
    throw new Error(`observable mediator condition did not settle after ${turns} turns`);
}

function peerPing(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        type: 'ping',
        version: WIRE_PROTOCOL_VERSION,
        name: 'peer',
        peerDids: [],
        ...overrides,
    };
}

function encodeFramedMessage(payload: string | Uint8Array): Buffer {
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
    const needsRound = new Set(['neg_open', 'neg_msg', 'neg_close']).has(String(message.type));
    return encodeTransportFrame(JSON.stringify(needsRound && message.round === undefined
        ? { round: 0, ...message }
        : message));
}

function queueMessage(operation: Operation): Record<string, unknown> {
    return {
        type: 'queue',
        operations: [operation],
    };
}

async function makeOperations(count: number): Promise<Operation[]> {
    const gatekeeper = new Gatekeeper({
        db: new DbJsonMemory('hyperswarm-lifecycle-fixtures'),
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

describe('hyperswarm mediator startup and lifecycle characterization', () => {
    const nodes: MediatorNode[] = [];
    const pairs: RecordingDuplexPair[] = [];
    let fakeTimersActive = false;
    let nodeNumber = 0;

    async function createRunningNode(options: {
        keyByte?: number;
        env?: Record<string, string | undefined>;
        beforeStart?: (node: MediatorNode, store: InMemoryOperationSyncStore) => Promise<void>;
    } = {}): Promise<RunningNode> {
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, options.keyByte ?? 0x11),
            env: {
                KC_HYPR_NEGENTROPY_MAX_RECORDS_PER_WINDOW: '16',
                KC_HYPR_NEGENTROPY_MAX_ROUNDS_PER_SESSION: '8',
                KC_HYPR_NEGENTROPY_INTERVAL: '1',
                KC_HYPR_EXPORT_INTERVAL: '2',
                ...options.env,
            },
        });
        nodes.push(node);

        const store = new InMemoryOperationSyncStore();
        const startSpy = jest.spyOn(store, 'start');
        const stopSpy = jest.spyOn(store, 'stop');
        node.run(() => {
            getMediatorNodeContext().syncStore = store;
        });
        await options.beforeStart?.(node, store);

        const systemTime = Date.now();
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        jest.setSystemTime(systemTime);
        fakeTimersActive = true;
        await node.run(() => node.mediator.runMediator({ syncStore: store }));

        return { node, store, startSpy, stopSpy };
    }

    function emitConnection(
        running: RunningNode,
        peerKeyByte: number,
    ): ConnectedPeer {
        const publicKeyB = Buffer.alloc(32, peerKeyByte);
        const peerKey = publicKeyB.toString('hex');
        const pair = createRecordingDuplexPair({
            publicKeyA: running.node.publicKey,
            publicKeyB,
            receiveAtA: async () => undefined,
            receiveAtB: async () => undefined,
        });
        pairs.push(pair);
        const swarm = running.node.swarms.at(-1);
        if (!swarm) {
            throw new Error('expected running mediator swarm');
        }
        running.node.run(() => swarm.emit('connection', pair.connectionA));
        return { pair, peerKey };
    }

    async function attachConnection(
        running: RunningNode,
        peerKeyByte: number,
    ): Promise<ConnectedPeer> {
        const peer = emitConnection(running, peerKeyByte);
        const { pair } = peer;
        await eventually(() => pair.transcript.some(entry => entry.messageType === 'ping'));
        return peer;
    }

    async function strikeMalformedFramedPeer(
        running: RunningNode,
        peer: ConnectedPeer,
    ): Promise<void> {
        peer.pair.connectionB.write(Buffer.alloc(4));
        await peer.pair.pumpUntilIdle();
        await settle();
        expect(peer.pair.connectionA.destroyed).toBe(true);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        )).toBeNull();
    }

    async function sendPeerMessage(peer: ConnectedPeer, message: Record<string, unknown>): Promise<void> {
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify(message)));
        await peer.pair.pumpUntilIdle();
    }

    afterEach(async () => {
        for (const pair of pairs.splice(0).reverse()) {
            await pair.destroy();
        }
        await settle();
        if (fakeTimersActive) {
            jest.clearAllTimers();
        }
        for (const node of nodes.splice(0).reverse()) {
            await node.dispose();
        }
        if (fakeTimersActive) {
            jest.useRealTimers();
            fakeTimersActive = false;
        }
        jest.restoreAllMocks();
    });

    it('starts with an in-memory store and leaves IPFS clients disabled', async () => {
        const running = await createRunningNode();
        const swarm = running.node.swarms[0];

        expect(running.startSpy).toHaveBeenCalledTimes(1);
        expect(running.node.gatekeeperClient.connect).toHaveBeenCalledTimes(1);
        expect(running.node.keymasterClient.connect).not.toHaveBeenCalled();
        expect(running.node.kuboClient.connect).not.toHaveBeenCalled();
        expect(running.node.kuboClient.resetPeeringPeers).not.toHaveBeenCalled();
        expect(running.node.swarms).toHaveLength(1);
        expect(swarm.join).toHaveBeenCalledWith(expect.any(Buffer), { client: true, server: true });
        expect(swarm.destroyed).toBe(false);
        expect(running.node.run(() => getMediatorNodeContext().shutdownHook)).toEqual(expect.any(Function));
        expect(jest.getTimerCount()).toBeGreaterThanOrEqual(2);
    });

    it('preserves pre-existing Kubo peering entries during IPFS startup', async () => {
        const existingPeers = [{ ID: 'operator-peer', Addrs: ['/ip4/203.0.113.1/tcp/4001'] }];
        const running = await createRunningNode({
            env: {
                KC_IPFS_ENABLE: 'true',
                KC_NODE_ID: 'node',
            },
            beforeStart: async node => {
                node.keymasterClient.resolveDID.mockResolvedValue({
                    didDocument: { id: 'did:test:node' },
                });
                node.kuboClient.getPeerID.mockResolvedValue('local-peer');
                node.kuboClient.getAddresses.mockResolvedValue(['/ip4/203.0.113.2/tcp/4001']);
                node.kuboClient.getPeeringPeers.mockResolvedValue(existingPeers);
            },
        });

        expect(running.node.kuboClient.connect).toHaveBeenCalledTimes(1);
        expect(running.node.kuboClient.getPeeringPeers).toHaveBeenCalled();
        expect(running.node.kuboClient.resetPeeringPeers).not.toHaveBeenCalled();
        expect(running.node.kuboClient.removePeeringPeer).not.toHaveBeenCalled();
        expect(running.node.keymasterClient.updateAsset).toHaveBeenCalledWith(
            'did:test:node',
            expect.objectContaining({
                node: expect.objectContaining({ name: expect.any(String) }),
            }),
        );
    });

    it('aborts Gatekeeper requests during shutdown', async () => {
        const running = await createRunningNode();
        const options = running.node.gatekeeperClient.connect.mock.calls[0][0] as {
            signal?: AbortSignal;
        };

        expect(options.signal?.aborted).toBe(false);

        await running.node.run(() => running.node.mediator.__test.cleanup());

        expect(options.signal?.aborted).toBe(true);
    });

    it('blocks fallback admissions during a processing outage and retries eligible ordered catch-up after recovery', async () => {
        const running = await createRunningNode();
        const peer = await attachConnection(running, 0x22);
        const [operation] = await makeOperations(1);
        const ordered = { count: 100, sourceReady: true };
        await sendPeerMessage(peer, peerPing({ ordered }));
        const sessionId = running.node.run(() => running.node.mediator.__test.getConnectionState(peer.peerKey))
            ?.orderedCatchupClientSessionId as string;
        expect(sessionId).toEqual(expect.any(String));
        running.node.gatekeeperClient.processEvents.mockResolvedValueOnce({ busy: true });
        const busyStatus = {
            uptimeSeconds: 0, memoryUsage: process.memoryUsage(),
            eventsQueue: { staged: 0, pending: 17, processing: 1, total: 18, active: true },
        };
        running.node.gatekeeperClient.getStatus.mockResolvedValue(busyStatus);
        await sendPeerMessage(peer, {
            type: 'ordered_catchup_push', sessionId,
            operations: [operation], cursor: { syncOrder: 1, id: operation.signature!.hash }, hasMore: true,
        });
        await settle();
        const imports = running.node.gatekeeperClient.importBatch.mock.calls.length;
        const other = await attachConnection(running, 0x33);
        await sendPeerMessage(other, peerPing({ ordered }));
        for (let minute = 0; minute < 5; minute += 1) {
            await sendPeerMessage(peer, peerPing({ ordered }));
            await sendPeerMessage(other, peerPing({ ordered }));
            await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        }
        await settle();
        const outageWindow = {
            until: Math.floor(Date.now() / 1_000),
            limit: 16,
        };
        await sendPeerMessage(other, {
            type: 'neg_open', sessionId: 'inbound-during-outage', windowSeq: 0, round: 0,
            frame: encodeNegentropyFrame(nativeFrame('outage-open')), window: outageWindow,
        });
        await sendPeerMessage(other, queueMessage(operation));
        expect(running.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(imports);
        expect(running.node.gatekeeperClient.processEvents).toHaveBeenCalledTimes(1);
        expect(countNegOpenMessages(other)).toBe(0);
        expect(running.node.run(() => running.node.mediator.__test.getConnectionState(peer.peerKey)))
            .toMatchObject({ orderedCatchupClientSessionId: null });
        running.node.gatekeeperClient.getStatus.mockResolvedValue({
            ...busyStatus, eventsQueue: { ...busyStatus.eventsQueue, processing: 0, active: false },
        });
        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        await settle();
        expect(running.node.run(() => running.node.mediator.__test.getConnectionState(peer.peerKey)))
            .toMatchObject({ orderedCatchupClientSessionId: expect.any(String) });
        expect(running.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(imports);
    });

    it('reconciles gossip skipped during recovery after a peer had already finished synchronizing', async () => {
        const running = await createRunningNode({ keyByte: 0x33 });
        const peer = await attachConnection(running, 0x11);
        const [first, missed] = await makeOperations(2);
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        const createEngine = adapter.createEngineForSnapshot.bind(adapter);
        jest.spyOn(adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [missed.signature!.hash],
            });
            return engine;
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        running.node.run(() => running.node.mediator.__test.addConnection(peer.peerKey, {
            connection: peer.pair.connectionA,
            initialPingReceived: true,
            wireVersion: WIRE_PROTOCOL_VERSION,
            capabilities: normalizePeerCapabilities(),
            syncStarted: true, negentropySynced: true,
        }));
        running.node.gatekeeperClient.processEvents.mockResolvedValueOnce({ busy: true });
        running.node.gatekeeperClient.getStatus.mockResolvedValue({
            uptimeSeconds: 0, memoryUsage: process.memoryUsage(),
            eventsQueue: { staged: 1, pending: 0, processing: 0, total: 1, active: true },
        });
        const firstImport = running.node.run(() => running.node.mediator.__test.receiveMsg(peer.peerKey, queueMessage(first)));
        await settle();
        await running.node.run(() => running.node.mediator.__test.receiveMsg(peer.peerKey, queueMessage(missed)));
        expect(running.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);
        running.node.gatekeeperClient.getStatus.mockResolvedValue({
            uptimeSeconds: 0, memoryUsage: process.memoryUsage(),
            eventsQueue: { staged: 1, pending: 0, processing: 0, total: 1, active: false },
        });
        await running.node.run(() => jest.advanceTimersByTimeAsync(4_000));
        await firstImport;
        await eventually(() => countNegOpenMessages(peer) > 0);
        const open = peer.pair.transcript.filter(entry => entry.messageType === 'neg_open').at(-1)!;
        const message = JSON.parse(decodeFramedMessages(open.raw).messages[0].toString('utf8'));
        await running.node.run(() => running.node.mediator.__test.receiveMsg(peer.peerKey, {
            type: 'neg_msg', continuation: null, sessionId: message.sessionId, windowSeq: message.windowSeq, round: 1,
            frame: encodeNegentropyFrame(nativeFrame('recovery-repair')),
        }));
        const requestEntry = peer.pair.transcript.filter(entry => entry.messageType === 'ops_req').at(-1)!;
        const request = JSON.parse(decodeFramedMessages(requestEntry.raw).messages[0].toString('utf8'));
        await running.node.run(() => running.node.mediator.__test.receiveMsg(peer.peerKey, {
            type: 'ops_push', sessionId: message.sessionId,
            transferId: request.transferId, page: 0, hasMore: false,
            operations: [missed],
        }));
        await eventually(async () => await running.store.has(missed.signature!.hash));
        expect(running.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(2);
        expect(await running.node.gatekeeper.getDIDs()).toHaveLength(2);
    });

    it('cancels the startup retry when shutting down', async () => {
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, 0x12),
            env: { KC_HYPR_EXPORT_INTERVAL: '2' },
        });
        nodes.push(node);
        const store = new InMemoryOperationSyncStore();
        const stopSpy = jest.spyOn(store, 'stop');
        node.gatekeeperClient.exportIndex.mockRejectedValue(new Error('gatekeeper unavailable'));
        node.run(() => {
            getMediatorNodeContext().syncStore = store;
        });
        const systemTime = Date.now();
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        jest.setSystemTime(systemTime);
        fakeTimersActive = true;

        const startup = node.run(() => node.mediator.runMediator({ syncStore: store }));
        await eventually(() => node.gatekeeperClient.exportIndex.mock.calls.length === 1);
        expect(jest.getTimerCount()).toBe(1);

        const shutdown = node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        await node.run(() => shutdown());
        await startup;

        expect(jest.getTimerCount()).toBe(0);
        expect(stopSpy).toHaveBeenCalledTimes(1);
        node.run(() => {
            getMediatorNodeContext().shutdownHook = null;
        });
    });

    it('stops retrying when an in-flight startup refresh fails during shutdown', async () => {
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, 0x16),
        });
        nodes.push(node);
        const store = new InMemoryOperationSyncStore();
        let rejectRefresh!: (error: Error) => void;
        const refreshing = new Promise<never>((_resolve, reject) => {
            rejectRefresh = reject;
        });
        node.gatekeeperClient.exportIndex.mockReturnValueOnce(refreshing);

        const startup = node.run(() => node.mediator.runMediator({ syncStore: store }));
        await eventually(() => node.gatekeeperClient.exportIndex.mock.calls.length === 1);
        const cleanup = node.run(() => node.mediator.__test.cleanup());
        rejectRefresh(new Error('refresh interrupted'));
        await startup;
        await cleanup;

        expect(node.gatekeeperClient.exportIndex).toHaveBeenCalledTimes(1);
    });

    it('retries the initial Gatekeeper index sync after the configured delay', async () => {
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, 0x13),
            env: { KC_HYPR_EXPORT_INTERVAL: '2' },
        });
        nodes.push(node);
        const store = new InMemoryOperationSyncStore();
        node.gatekeeperClient.exportIndex.mockRejectedValueOnce(new Error('gatekeeper unavailable'));
        const systemTime = Date.now();
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        jest.setSystemTime(systemTime);
        fakeTimersActive = true;

        const startup = node.run(() => node.mediator.runMediator({ syncStore: store }));
        await eventually(() => node.gatekeeperClient.exportIndex.mock.calls.length === 1);

        await node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await startup;

        expect(node.gatekeeperClient.exportIndex.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it.each([
        {
            name: 'without a node ID',
            nodeID: '',
            document: {},
            message: 'nodeID is not set. Please set KC_NODE_ID.',
        },
        {
            name: 'when the node DID cannot be resolved',
            nodeID: 'did:test:missing',
            document: {},
            message: 'DID document not found for nodeID: did:test:missing',
        },
        {
            name: 'when the resolved node document has no ID',
            nodeID: 'did:test:invalid',
            document: { didDocument: {} },
            message: 'DID document has no ID for nodeID: did:test:invalid',
        },
    ])('rejects IPFS startup $name', async ({ nodeID, document, message }) => {
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, 0x14),
            env: {
                KC_IPFS_ENABLE: 'true',
                KC_NODE_ID: nodeID,
            },
        });
        nodes.push(node);
        const store = new InMemoryOperationSyncStore();
        const stopSpy = jest.spyOn(store, 'stop');
        node.keymasterClient.resolveDID.mockResolvedValue(document);

        await expect(node.run(
            () => node.mediator.runMediator({ syncStore: store }),
        )).rejects.toThrow(message);
        await node.run(() => node.mediator.__test.cleanup());

        expect(stopSpy).toHaveBeenCalledTimes(1);
    });

    it('removes terminal rejected operations before Gatekeeper bootstrap', async () => {
        const [normalOperation, rejectedOperation] = await makeOperations(2);
        let deleteBySyncOrder!: jest.SpiedFunction<InMemoryOperationSyncStore['deleteBySyncOrder']>;
        const running = await createRunningNode({
            beforeStart: async (_node, store) => {
                await store.start();
                await store.upsertMany([
                    {
                        id: normalOperation.signature!.hash,
                        syncOrder: 1,
                        signedTs: 1,
                        operation: normalOperation,
                    },
                    {
                        id: rejectedOperation.signature!.hash,
                        syncOrder: Number.MAX_SAFE_INTEGER,
                        signedTs: 2,
                        operation: rejectedOperation,
                    },
                ]);
                deleteBySyncOrder = jest.spyOn(store, 'deleteBySyncOrder');
            },
        });

        expect(deleteBySyncOrder).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);
        expect(deleteBySyncOrder.mock.invocationCallOrder[0]).toBeLessThan(
            running.node.gatekeeperClient.exportIndex.mock.invocationCallOrder[0],
        );
        expect(await running.store.has(normalOperation.signature!.hash)).toBe(true);
        expect(await running.store.has(rejectedOperation.signature!.hash)).toBe(false);
    });

    it('rebuilds the import pipeline when normal startup follows seam-only use', async () => {
        const [rejectedOperation] = await makeOperations(1);
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, 0x11),
            env: {
                KC_HYPR_NEGENTROPY_MAX_RECORDS_PER_WINDOW: '16',
                KC_HYPR_NEGENTROPY_MAX_ROUNDS_PER_SESSION: '8',
                KC_HYPR_NEGENTROPY_INTERVAL: '1',
                KC_HYPR_EXPORT_INTERVAL: '2',
            },
        });
        nodes.push(node);
        const store = new InMemoryOperationSyncStore();
        node.run(() => {
            getMediatorNodeContext().syncStore = store;
        });
        await node.run(() => node.mediator.runMediator({
            syncStore: store,
            startLoops: false,
        }));
        await store.upsertMany([{
            id: rejectedOperation.signature!.hash,
            syncOrder: Number.MAX_SAFE_INTEGER,
            signedTs: 1,
            operation: rejectedOperation,
        }]);
        const deleteBySyncOrder = jest.spyOn(store, 'deleteBySyncOrder');

        const systemTime = Date.now();
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        jest.setSystemTime(systemTime);
        fakeTimersActive = true;
        await node.run(() => node.mediator.runMediator());

        expect(deleteBySyncOrder).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);
        expect(await store.has(rejectedOperation.signature!.hash)).toBe(false);
        expect(node.gatekeeperClient.exportIndex).toHaveBeenCalled();
        expect(deleteBySyncOrder.mock.invocationCallOrder[0]).toBeLessThan(
            node.gatekeeperClient.exportIndex.mock.invocationCallOrder[0],
        );
    });

    it('retains removed unordered Gatekeeper history without rebuilding Negentropy', async () => {
        const [operation] = await makeOperations(1);
        let did = '';
        const running = await createRunningNode({
            beforeStart: async node => {
                await node.gatekeeper.importBatch([{
                    registry: 'hyperswarm',
                    time: operation.signature!.signed,
                    operation,
                }]);
                await node.gatekeeper.processEvents();
                did = (await node.gatekeeper.getDIDs())[0] as string;
            },
        });
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        await settle();
        const buildSnapshot = jest.spyOn(adapter, 'buildSnapshotForWindow');
        const original = structuredClone(await running.store.getByIds([operation.signature!.hash]));
        expect(original).toHaveLength(1);
        expect(original[0].syncOrder).toBeUndefined();

        await running.node.gatekeeperDb.deleteEvents(did);
        const { checkpointCursor: checkpoint } = await running.node.gatekeeperDb.exportIndexChanges({ cursor: '0' });
        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await eventually(async () => (
            await running.store.loadSyncState(HYPR_INDEX_SYNC_STATE_KEYS.changesCursor) === checkpoint
        ));
        await settle();
        expect(await running.store.getByIds([operation.signature!.hash])).toEqual(original);
        expect(buildSnapshot).not.toHaveBeenCalled();
    });

    it('handles real swarm connection, close, error, and malformed-data events', async () => {
        const running = await createRunningNode();
        const closedPeer = await attachConnection(running, 0x22);

        expect(closedPeer.pair.transcript[0]).toMatchObject({
            direction: 'a-to-b',
            messageType: 'ping',
            framed: true,
        });
        await sendPeerMessage(closedPeer, peerPing());
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(closedPeer.peerKey),
        )).toMatchObject({ activeSession: { mode: 'negentropy' } });

        running.node.run(() => closedPeer.pair.connectionA.emit('close'));
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(closedPeer.peerKey),
        )).toBeNull();

        const erroredPeer = await attachConnection(running, 0x33);
        running.node.run(() => erroredPeer.pair.connectionA.emit('error', new Error('connection failed')));
        await settle();
        expect(erroredPeer.pair.connectionA.destroyed).toBe(true);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(erroredPeer.peerKey),
        )).toBeNull();

        const malformedPeer = await attachConnection(running, 0x44);
        malformedPeer.pair.connectionB.write(Buffer.alloc(4));
        await malformedPeer.pair.pumpUntilIdle();
        await settle();
        expect(malformedPeer.pair.connectionA.destroyed).toBe(true);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(malformedPeer.peerKey),
        )).toBeNull();
    });

    it('retires a replaced connection without its close removing the replacement', async () => {
        const running = await createRunningNode();
        const original = await attachConnection(running, 0x22);
        await sendPeerMessage(original, peerPing());
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(original.peerKey)?.activeSession,
        )).toMatchObject({ mode: 'negentropy' });

        const replacement = emitConnection(running, 0x22);

        expect(original.pair.connectionA.destroyed).toBe(true);
        running.node.run(() => original.pair.connectionA.emit('close'));
        await eventually(() => replacement.pair.transcript.some(entry => entry.messageType === 'ping'));

        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(replacement.peerKey),
        )).toMatchObject({ activeSession: null });
    });

    it('writes the initial capability ping before synchronization traffic', async () => {
        const running = await createRunningNode();
        const countOrdered = running.store.countOrdered.bind(running.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(running.store, 'countOrdered').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return countOrdered();
        });

        const peer = emitConnection(running, 0x22);
        await countStarted;
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify(peerPing())));
        const inboundDelivery = peer.pair.deliverNext();

        try {
            await settle();
            expect(peer.pair.transcript.filter(entry => entry.direction === 'a-to-b')).toHaveLength(0);
            expect(running.node.run(
                () => running.node.mediator.__test.getConnectionState(peer.peerKey),
            )).toMatchObject({
                initialPingSent: false,
                activeSession: null,
            });
        }
        finally {
            releaseCount();
        }

        await inboundDelivery;
        await eventually(() => peer.pair.transcript.some(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'neg_open',
        ));
        const outboundTypes = peer.pair.transcript
            .filter(entry => entry.direction === 'a-to-b')
            .flatMap(entry => entry.messageTypes);
        expect(outboundTypes[0]).toBe('ping');
        expect(outboundTypes).toContain('neg_open');
    });

    it('escalates cooldowns for repeated malformed framed connections', async () => {
        const running = await createRunningNode({
            env: {
                KC_HYPR_EXPORT_INTERVAL: '3600',
            },
        });
        const peerKeyByte = 0x44;

        await strikeMalformedFramedPeer(running, await attachConnection(running, peerKeyByte));
        const firstRejected = emitConnection(running, peerKeyByte);
        await eventually(() => firstRejected.pair.connectionA.destroyed);

        await running.node.run(() => jest.advanceTimersByTimeAsync(60_001));
        await strikeMalformedFramedPeer(running, await attachConnection(running, peerKeyByte));
        const secondRejected = emitConnection(running, peerKeyByte);
        await eventually(() => secondRejected.pair.connectionA.destroyed);

        await running.node.run(() => jest.advanceTimersByTimeAsync((5 * 60 * 1_000) + 1));
        const accepted = await attachConnection(running, peerKeyByte);
        expect(accepted.pair.connectionA.destroyed).toBe(false);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(accepted.peerKey),
        )).not.toBeNull();
    });

    it('does not clear prior strikes after a valid framed ping', async () => {
        const running = await createRunningNode({
            env: {
                KC_HYPR_EXPORT_INTERVAL: '3600',
            },
        });
        const peerKeyByte = 0x55;

        await strikeMalformedFramedPeer(running, await attachConnection(running, peerKeyByte));
        await running.node.run(() => jest.advanceTimersByTimeAsync(60_001));
        const cleared = await attachConnection(running, peerKeyByte);
        cleared.pair.connectionB.write(encodeFramedMessage(JSON.stringify(peerPing())));
        await cleared.pair.pumpUntilIdle();
        cleared.pair.connectionB.write(Buffer.alloc(4));
        await cleared.pair.pumpUntilIdle();
        await settle();
        expect(cleared.pair.connectionA.destroyed).toBe(true);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(cleared.peerKey),
        )).toBeNull();

        const rejected = emitConnection(running, peerKeyByte);
        await eventually(() => rejected.pair.connectionA.destroyed);

        await running.node.run(() => jest.advanceTimersByTimeAsync((5 * 60 * 1_000) + 1));
        const accepted = await attachConnection(running, peerKeyByte);
        expect(accepted.pair.connectionA.destroyed).toBe(false);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(accepted.peerKey),
        )).not.toBeNull();
    });

    it('temporarily refuses an incompatible peer without a punitive strike', async () => {
        const running = await createRunningNode({
            env: {
                KC_HYPR_EXPORT_INTERVAL: '3600',
            },
        });
        const peer = await attachConnection(running, 0x66);

        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify(peerPing({
            version: undefined,
        }))));
        await peer.pair.pumpUntilIdle();
        await eventually(() => peer.pair.connectionA.destroyed);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        )).toBeNull();

        const rejected = emitConnection(running, 0x66);
        await eventually(() => rejected.pair.connectionA.destroyed);
        expect(running.node.run(
            () => running.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            transport: {
                protocolViolationCooldowns: 0,
                wireVersionIncompatibilityClosures: 1,
                compatibilityConnectionsRejected: 1,
            },
        });

        await running.node.run(() => jest.advanceTimersByTimeAsync(60_001));
        const accepted = await attachConnection(running, 0x66);
        expect(accepted.pair.connectionA.destroyed).toBe(false);
    });

    it('recreates the swarm from the connection loop when no peers remain', async () => {
        const running = await createRunningNode({
            env: { KC_HYPR_EXPORT_INTERVAL: '3600' },
        });
        const firstSwarm = running.node.swarms[0];

        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));

        expect(firstSwarm.destroyed).toBe(true);
        expect(running.node.swarms).toHaveLength(2);
        expect(running.node.swarms[1].destroyed).toBe(false);
        expect(running.node.swarms[1].join).toHaveBeenCalledTimes(1);
    });

    it('does not recreate the swarm after shutdown begins', async () => {
        const running = await createRunningNode({
            env: { KC_HYPR_EXPORT_INTERVAL: '3600' },
        });
        const firstSwarm = running.node.swarms[0];
        let releaseDestroy!: () => void;
        const destroying = new Promise<void>(resolve => {
            releaseDestroy = resolve;
        });
        firstSwarm.destroy.mockImplementationOnce(() => destroying as unknown as void);

        const advance = running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        await eventually(() => firstSwarm.destroy.mock.calls.length === 1);
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        const stopping = running.node.run(() => shutdown());
        releaseDestroy();
        await advance;
        await stopping;

        expect(running.node.swarms).toHaveLength(1);
        expect(firstSwarm.destroyed).toBe(true);
    });

    it('starts periodic repair from the recurring connection loop', async () => {
        const running = await createRunningNode({
            env: { KC_HYPR_EXPORT_INTERVAL: '3600' },
        });
        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        const negOpenEntries = () => peer.pair.transcript.filter(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'neg_open',
        );
        const initialOpenEntry = negOpenEntries().at(-1);
        if (!initialOpenEntry) {
            throw new Error('expected initial neg_open');
        }
        const [initialOpenPayload] = decodeFramedMessages(initialOpenEntry.raw).messages;
        const initialOpen = JSON.parse(initialOpenPayload.toString('utf8')) as {
            sessionId?: unknown;
            windowSeq?: unknown;
        };
        if (typeof initialOpen.sessionId !== 'string' || typeof initialOpen.windowSeq !== 'number') {
            throw new Error('initial neg_open is missing session or window ID');
        }
        const initialNegOpenCount = negOpenEntries().length;

        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'neg_close', continuation: null,
            sessionId: initialOpen.sessionId,
            windowSeq: initialOpen.windowSeq,
            outcome: 'incomplete',
        })));
        await peer.pair.pumpUntilIdle();
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession,
        )).toBeNull();
        expect(negOpenEntries()).toHaveLength(initialNegOpenCount);

        const count = running.store.count.bind(running.store);
        const countSpy = jest.spyOn(running.store, 'count')
            .mockImplementationOnce(count)
            .mockRejectedValueOnce(new Error('transient periodic count failure'))
            .mockImplementation(count);

        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        expect(negOpenEntries()).toHaveLength(initialNegOpenCount);
        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        await eventually(() => {
            const state = running.node.run(
                () => running.node.mediator.__test.getConnectionState(peer.peerKey),
            );
            const sessionId = (state?.activeSession as { sessionId?: string } | null)?.sessionId;
            return typeof sessionId === 'string'
                && sessionId !== initialOpen.sessionId
                && negOpenEntries().length > initialNegOpenCount;
        });

        const repairedState = running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        );
        const repairedSessionId = (repairedState?.activeSession as { sessionId?: string } | null)?.sessionId;
        expect(repairedSessionId).toEqual(expect.any(String));
        expect(repairedSessionId).not.toBe(initialOpen.sessionId);
        expect(negOpenEntries()).toHaveLength(initialNegOpenCount + 1);
        expect(negOpenEntries().at(-1)).toMatchObject({ framed: true });
        expect(countSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it('refreshes idle activity for a requested operation already in the sync store', async () => {
        const [operation, knownOperation] = await makeOperations(2);
        const operationId = operation.signature!.hash;
        const knownOperationId = knownOperation.signature!.hash;
        const running = await createRunningNode({
            env: {
                KC_HYPR_EXPORT_INTERVAL: '3600',
            },
        });
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => {
            getMediatorNodeContext().negentropyAdapter = adapter;
            running.node.mediator.__test.setNegentropyAdapter(adapter);
        });
        const createEngine = adapter.createEngineForSnapshot.bind(adapter);
        jest.spyOn(adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile')
                .mockResolvedValueOnce({
                    nextMsg: nativeFrame('first-response'),
                    haveIds: [],
                    needIds: [operationId],
                })
                .mockResolvedValueOnce({
                    nextMsg: nativeFrame('second-response'),
                    haveIds: [],
                    needIds: [knownOperationId],
                });
            return engine;
        });

        const peer = await attachConnection(running, 0x22);
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify(peerPing())));
        await peer.pair.pumpUntilIdle();
        await eventually(() => peer.pair.transcript.some(entry => entry.messageType === 'neg_open'));
        const openEntry = peer.pair.transcript.find(entry => entry.messageType === 'neg_open')!;
        const [openPayload] = decodeFramedMessages(openEntry.raw).messages;
        const open = JSON.parse(openPayload.toString('utf8')) as {
            sessionId: string;
            windowSeq: string;
        };
        const messages = () => peer.pair.transcript.flatMap(entry => (
            decodeFramedMessages(entry.raw).messages.map(message => (
                JSON.parse(message.toString('utf8')) as {
                    type?: string;
                    transferId?: number;
                    round?: number;
                }
            ))
        ));
        const sendFramed = async (message: Record<string, unknown>): Promise<void> => {
            peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify(message)));
            await peer.pair.pumpUntilIdle();
            await settle();
        };

        await sendFramed({
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 1,
            frame: encodeNegentropyFrame(nativeFrame('first-round')),
        });
        await eventually(() => messages().filter(message => message.type === 'ops_req').length === 1);
        const firstRequest = messages().filter(message => message.type === 'ops_req').at(-1)!;
        await sendFramed({
            type: 'ops_push',
            sessionId: open.sessionId,
            transferId: firstRequest.transferId,
            page: 0,
            hasMore: false,
            operations: [operation],
        });
        await eventually(() => running.store.has(operationId));
        await running.store.upsertMany([{
            id: knownOperationId,
            signedTs: Math.floor(Date.parse(knownOperation.signature!.signed) / 1000),
            operation: knownOperation,
        }]);
        await sendFramed({
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 2,
            frame: encodeNegentropyFrame(nativeFrame('second-round')),
        });
        await eventually(() => messages().filter(message => message.type === 'ops_req').length === 2);
        const secondRequest = messages().filter(message => message.type === 'ops_req').at(-1)!;

        await running.node.run(() => jest.advanceTimersByTimeAsync(119_000));
        await sendFramed({
            type: 'ops_push',
            sessionId: open.sessionId,
            transferId: secondRequest.transferId,
            page: 0,
            hasMore: false,
            operations: [knownOperation],
        });
        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });

        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });

        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        await eventually(() => running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession === null,
        ));
    });

    it('keeps two ordered catch-up batches queued behind the current import', async () => {
        const operations = await makeOperations(4);
        const running = await createRunningNode({
            keyByte: 0x33,
            env: {
                KC_HYPR_EXPORT_INTERVAL: '3600',
            },
        });
        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        )).not.toBeNull();

        const processEvents = running.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        if (!processEventsImplementation) {
            throw new Error('Gatekeeper processEvents implementation is unavailable');
        }
        let markFirstStarted!: () => void;
        const firstStarted = new Promise<void>(resolve => {
            markFirstStarted = resolve;
        });
        let releaseFirst!: () => void;
        const firstBlocked = new Promise<void>(resolve => {
            releaseFirst = resolve;
        });
        let markSecondStarted!: () => void;
        const secondStarted = new Promise<void>(resolve => {
            markSecondStarted = resolve;
        });
        let releaseSecond!: () => void;
        const secondBlocked = new Promise<void>(resolve => {
            releaseSecond = resolve;
        });
        let markThirdStarted!: () => void;
        const thirdStarted = new Promise<void>(resolve => {
            markThirdStarted = resolve;
        });
        processEvents
            .mockImplementationOnce(async () => {
                markFirstStarted();
                await firstBlocked;
                return processEventsImplementation();
            })
            .mockImplementationOnce(async () => {
                markSecondStarted();
                await secondBlocked;
                return processEventsImplementation();
            })
            .mockImplementationOnce(async () => {
                markThirdStarted();
                return processEventsImplementation();
            });

        running.node.run(
            () => running.node.mediator.__test.createOrderedCatchupClientSession(peer.peerKey, 'buffered-session'),
        );
        for (const [index, operation] of operations.slice(0, 3).entries()) {
            peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'buffered-session',
                cursor: { syncOrder: index + 1, id: operation.signature!.hash },
                hasMore: true,
                operations: [operation],
            })));
        }

        try {
            await peer.pair.pumpUntilIdle();
            await firstStarted;
            const requestCount = () => peer.pair.transcript.filter(entry => (
                entry.direction === 'a-to-b' && entry.messageType === 'ordered_catchup_req'
            )).length;
            await eventually(() => requestCount() === 2);
            expect(processEvents).toHaveBeenCalledTimes(1);
            expect(await running.store.has(operations[1].signature!.hash)).toBe(false);
            expect(await running.store.has(operations[2].signature!.hash)).toBe(false);

            releaseFirst();
            await secondStarted;
            await eventually(() => requestCount() === 3);
            peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'buffered-session',
                cursor: { syncOrder: 4, id: operations[3].signature!.hash },
                hasMore: false,
                operations: [operations[3]],
            })));
            await peer.pair.pumpUntilIdle();
            expect(processEvents).toHaveBeenCalledTimes(2);
            expect(await running.store.has(operations[3].signature!.hash)).toBe(false);
            expect(running.node.run(
                () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'buffered-session' });

            releaseSecond();
            await thirdStarted;
            await eventually(async () => {
                const stored = await Promise.all(operations.map(
                    operation => running.store.has(operation.signature!.hash),
                ));
                return stored.every(Boolean);
            });
            await eventually(() => running.node.run(() => {
                const activeSession = running.node.mediator.__test
                    .getConnectionState(peer.peerKey)?.activeSession as { mode?: string } | null | undefined;
                return activeSession?.mode !== 'ordered_catchup';
            }));
            expect(processEvents).toHaveBeenCalledTimes(4);
        }
        finally {
            releaseFirst();
            releaseSecond();
        }
    });

    it('waits for queued imports before refreshing the index and then resumes polling', async () => {
        const operations = await makeOperations(2);
        const running = await createRunningNode();
        const peer = await attachConnection(running, 0x00);
        await sendPeerMessage(peer, peerPing());
        const processEvents = running.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        if (!processEventsImplementation) {
            throw new Error('Gatekeeper processEvents implementation is unavailable');
        }
        let markFirstStarted!: () => void;
        const firstStarted = new Promise<void>(resolve => {
            markFirstStarted = resolve;
        });
        let releaseFirst!: () => void;
        const firstBlocked = new Promise<void>(resolve => {
            releaseFirst = resolve;
        });
        processEvents.mockImplementationOnce(async () => {
            markFirstStarted();
            await firstBlocked;
            return processEventsImplementation();
        });
        const first = running.node.run(
            () => running.node.mediator.__test.receiveMsg(peer.peerKey, queueMessage(operations[0])),
        );
        await firstStarted;
        const second = running.node.run(
            () => running.node.mediator.__test.receiveMsg(peer.peerKey, queueMessage(operations[1])),
        );
        const refreshesBeforeBackoff = running.node.gatekeeperClient.exportIndex.mock.calls.length;
        await running.node.run(() => jest.advanceTimersByTimeAsync(61_000));
        expect(running.node.gatekeeperClient.exportIndex).toHaveBeenCalledTimes(refreshesBeforeBackoff);
        releaseFirst();
        await first;
        await second;
        await eventually(async () => running.node.gatekeeperClient.exportIndex.mock.calls.length > refreshesBeforeBackoff);
        const resumedRefreshes = running.node.gatekeeperClient.exportIndex.mock.calls.length;
        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));

        expect(processEvents).toHaveBeenCalledTimes(2);
        expect(running.node.gatekeeperClient.exportIndex.mock.calls.length).toBeGreaterThan(resumedRefreshes);
    });

    it('expires an idle ordered catch-up server session without closing its connection', async () => {
        const operations = await makeOperations(301);
        const running = await createRunningNode({
            keyByte: 0x33,
            env: {
                KC_HYPR_EXPORT_INTERVAL: '3600',
            },
        });
        await running.store.upsertMany(operations.map((operation, index) => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            syncOrder: index + 1,
            operation,
        })));
        const peer = await attachConnection(running, 0x22);
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify(peerPing({
            ordered: { count: 0, sourceReady: false },
        }))));
        await peer.pair.pumpUntilIdle();

        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'ordered_catchup_req',
            sessionId: 'idle-server-session',
        })));
        await peer.pair.pumpUntilIdle();

        const pushEntry = peer.pair.transcript.find(entry => (
            entry.direction === 'a-to-b' && entry.messageType === 'ordered_catchup_push'
        ));
        if (!pushEntry) {
            throw new Error('expected an ordered catch-up push');
        }
        const [pushPayload] = decodeFramedMessages(pushEntry.raw).messages;
        expect(JSON.parse(pushPayload.toString('utf8'))).toMatchObject({
            type: 'ordered_catchup_push',
            sessionId: 'idle-server-session',
            hasMore: true,
        });
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        )).toMatchObject({
            orderedCatchupServerSessionId: 'idle-server-session',
            orderedCatchupServerLastActivity: expect.any(Number),
        });

        await running.node.run(() => jest.advanceTimersByTimeAsync(3 * 60 * 1_000));
        await eventually(() => running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey)
                ?.orderedCatchupServerSessionId === null,
        ));

        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        )).toMatchObject({
            activeSession: null,
            orderedCatchupServerSessionId: null,
            orderedCatchupServerLastActivity: 0,
        });
        expect(peer.pair.connectionA.destroyed).toBe(false);
    });

    it('flushes Gatekeeper queue entries on the recurring export loop', async () => {
        const [operation] = await makeOperations(1);
        const running = await createRunningNode();
        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        running.node.gatekeeperClient.getQueue.mockResolvedValueOnce([operation]);

        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await eventually(async () => await running.store.has(operation.signature!.hash));

        expect(running.node.gatekeeperClient.getQueue).toHaveBeenCalledWith('hyperswarm', {
            limit: 300,
            maxBytes: 512 * 1024,
        });
        expect(running.node.gatekeeperClient.clearQueue).toHaveBeenCalledWith(
            'hyperswarm',
            [operation],
            (await running.node.gatekeeperDb.getLifecycleMetadata()).epoch,
        );
        expect(peer.pair.transcript).toEqual(expect.arrayContaining([
            expect.objectContaining({ messageType: 'queue', framed: true }),
        ]));
    });

    it('prunes retained persistence retries after an index backfill', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        let persistenceFailed = false;
        const running = await createRunningNode({
            beforeStart: async (node, store) => {
                const upsertMany = store.upsertMany.bind(store);
                jest.spyOn(store, 'upsertMany').mockImplementation(async records => {
                    if (!persistenceFailed && records.some(record => record.id === operationId)) {
                        persistenceFailed = true;
                        throw new Error('transient sync-store failure');
                    }
                    return upsertMany(records);
                });
                node.gatekeeperClient.getQueue
                    .mockResolvedValueOnce([operation])
                    .mockResolvedValue([]);
            },
        });

        expect(persistenceFailed).toBe(true);
        expect(await running.store.has(operationId)).toBe(false);

        await running.node.gatekeeper.createDID(operation);
        const getByIds = jest.spyOn(running.store, 'getByIds');
        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await eventually(async () => await running.store.has(operationId));

        expect(getByIds).toHaveBeenCalledWith([operationId]);
    });

    it('prunes active-session unresolved operations after an index backfill', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const running = await createRunningNode({ keyByte: 0x33 });
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => {
            getMediatorNodeContext().negentropyAdapter = adapter;
            running.node.mediator.__test.setNegentropyAdapter(adapter);
        });
        const createEngine = adapter.createEngineForSnapshot.bind(adapter);
        jest.spyOn(adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [],
            });
            return engine;
        });

        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        const window = {
            until: Math.floor(Date.now() / 1_000),
            limit: 16,
        };
        const sessionId = 'index-backfill-session';
        const windowSeq = 0;
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'neg_open',
            sessionId,
            windowSeq,
            round: 0,
            window,
            frame: encodeNegentropyFrame(nativeFrame('index-backfill-open')),
        })));
        await peer.pair.pumpUntilIdle();

        running.node.gatekeeperClient.importBatch.mockImplementationOnce(async events => ({
            queued: events.length,
            processed: 0,
            rejected: 0,
            total: events.length,
            rejectedIndices: [],
        }));
        running.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            added: 0,
            merged: 0,
            rejected: 1,
            pending: 0,
            acceptedHashes: [],
            acceptedEvents: [],
        });
        const getByIds = jest.spyOn(running.store, 'getByIds');
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'ops_offer',
            sessionId,
            transferId: 0,
            ids: [operationId],
        })));
        await peer.pair.pumpUntilIdle();
        const requestEntry = peer.pair.transcript.filter(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'ops_req',
        ).at(-1)!;
        const [requestPayload] = decodeFramedMessages(requestEntry.raw).messages;
        const request = JSON.parse(requestPayload.toString('utf8')) as { transferId: number };
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'ops_push',
            sessionId,
            transferId: request.transferId,
            page: 0,
            hasMore: false,
            operations: [operation],
        })));
        await peer.pair.pumpUntilIdle();
        expect(await running.store.has(operationId)).toBe(false);
        getByIds.mockClear();

        await running.node.gatekeeper.createDID(operation);
        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await eventually(async () => await running.store.has(operationId));
        expect(getByIds).toHaveBeenCalledWith([operationId]);
        getByIds.mockClear();

        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'neg_close', continuation: null,
            sessionId,
            windowSeq,
            round: 1,
            outcome: 'complete',
        })));
        await peer.pair.pumpUntilIdle();
        await settle();

        expect(getByIds).not.toHaveBeenCalled();
        expect(peer.pair.connectionA.destroyed).toBe(false);
        expect(running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession,
        )).toBeNull();
        expect(running.node.run(
            () => running.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsCompleted: 1,
                sessionsFailed: 0,
            },
        });
    });

    it('bounds failed persistence retries and backfills an evicted operation', async () => {
        const [oldestOperation] = await makeOperations(1);
        const fillerOperations: Operation[] = Array.from({ length: 1_000 }, (_, index) => {
            const signed = new Date(Date.now() - ((1_001 - index) * 1_000)).toISOString();
            return {
                type: 'create',
                created: signed,
                mdip: {
                    version: 1,
                    type: 'agent',
                    registry: 'hyperswarm',
                },
                signature: {
                    signed,
                    hash: (index + 1).toString(16).padStart(64, '0'),
                    value: `test-${index}`,
                },
            };
        });
        const operations = [oldestOperation, ...fillerOperations];
        const newestOperation = operations.at(-1)!;
        let persistenceFailed = false;
        let importedEvents: GatekeeperEvent[] = [];
        let upsertMany!: jest.SpiedFunction<InMemoryOperationSyncStore['upsertMany']>;
        const running = await createRunningNode({
            beforeStart: async (node, store) => {
                const persist = store.upsertMany.bind(store);
                upsertMany = jest.spyOn(store, 'upsertMany')
                    .mockImplementation(async records => {
                        if (!persistenceFailed && records.length === operations.length) {
                            persistenceFailed = true;
                            throw new Error('persistent sync-store failure');
                        }
                        return persist(records);
                    });
                node.gatekeeperClient.getQueue
                    .mockResolvedValueOnce(operations)
                    .mockResolvedValue([]);
                node.gatekeeperClient.importBatch.mockImplementation(async events => {
                    importedEvents = events;
                    return {
                        queued: events.length,
                        processed: 0,
                        rejected: 0,
                        total: events.length,
                        rejectedIndices: [],
                        processedIndices: [],
                        capacityDeferred: 0,
                        capacityDeferredIndices: [],
                    };
                });
                node.gatekeeperClient.processEvents.mockImplementation(async () => {
                    const acceptedEvents = importedEvents;
                    importedEvents = [];
                    return {
                        added: acceptedEvents.length,
                        merged: 0,
                        rejected: 0,
                        pending: 0,
                        acceptedHashes: acceptedEvents.map(event => event.operation.signature!.hash),
                        acceptedEvents,
                        rejectedOperations: [],
                        hasMore: false,
                        capacityDeferred: 0,
                        capacityDeferredHashes: [],
                    };
                });
            },
        });
        expect(persistenceFailed).toBe(true);
        const callsAfterFailure = upsertMany.mock.calls.length;
        const getByIds = jest.spyOn(running.store, 'getByIds');

        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await eventually(() => getByIds.mock.calls.length > 0);
        const retainedIds = getByIds.mock.calls.flatMap(([ids]) => ids);
        expect(retainedIds).toHaveLength(1_000);
        expect(retainedIds).not.toContain(oldestOperation.signature!.hash);
        expect(retainedIds).toContain(newestOperation.signature!.hash);

        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        await sendPeerMessage(peer, queueMessage(oldestOperation));
        await eventually(() => upsertMany.mock.calls.length > callsAfterFailure);
        expect(upsertMany.mock.calls.slice(callsAfterFailure).some(([records]) => (
            records.some(record => record.id === oldestOperation.signature!.hash)
        ))).toBe(true);
        expect(await running.store.has(oldestOperation.signature!.hash)).toBe(true);
    });

    it('resets synchronized state and restarts peer sync after a Gatekeeper epoch change', async () => {
        const [oldOperation, newOperation] = await makeOperations(2);
        let resetSpy: jest.SpiedFunction<InMemoryOperationSyncStore['reset']>;
        const running = await createRunningNode({
            beforeStart: async (node, store) => {
                resetSpy = jest.spyOn(store, 'reset');
                await node.gatekeeper.createDID(oldOperation);
            },
        });
        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        const firstState = running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        );
        const firstSessionId = (firstState?.activeSession as { sessionId?: string } | null)?.sessionId;
        const initialNegOpenCount = countNegOpenMessages(peer);
        expect(firstSessionId).toEqual(expect.any(String));
        expect(initialNegOpenCount).toBeGreaterThan(0);
        expect(await running.store.has(oldOperation.signature!.hash)).toBe(true);

        await resetNodeGatekeeper(running.node);
        await running.node.gatekeeper.createDID(newOperation);
        await running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
        await eventually(async () => await running.store.has(newOperation.signature!.hash));
        await eventually(() => {
            const state = running.node.run(
                () => running.node.mediator.__test.getConnectionState(peer.peerKey),
            );
            const sessionId = (state?.activeSession as { sessionId?: string } | null)?.sessionId;
            return typeof sessionId === 'string'
                && sessionId !== firstSessionId
                && countNegOpenMessages(peer) > initialNegOpenCount;
        });

        expect(resetSpy!).toHaveBeenCalledTimes(1);
        expect(await running.store.has(oldOperation.signature!.hash)).toBe(false);
        const resetState = running.node.run(
            () => running.node.mediator.__test.getConnectionState(peer.peerKey),
        );
        expect(resetState?.initialPingReceived).toBe(true);
        const resetSessionId = (resetState?.activeSession as { sessionId?: string } | null)?.sessionId;
        expect(resetSessionId).toEqual(expect.any(String));
        expect(resetSessionId).not.toBe(firstSessionId);
        expect(countNegOpenMessages(peer)).toBeGreaterThan(initialNegOpenCount);

        const resetWrites = peer.pair.transcript
            .filter(entry => entry.direction === 'a-to-b'
                && (entry.messageType === 'neg_close' || entry.messageType === 'neg_open'))
            .map(entry => ({
                sequence: entry.sequence,
                message: JSON.parse(decodeFramedMessages(entry.raw).messages[0].toString('utf8')) as {
                    type: 'neg_close' | 'neg_open';
                    sessionId: string;
                    outcome?: string;
                },
            }));
        const resetClose = resetWrites.find(({ message }) => message.type === 'neg_close'
            && message.sessionId === firstSessionId);
        const replacementOpen = resetWrites.find(({ message }) => message.type === 'neg_open'
            && message.sessionId === resetSessionId);
        expect(resetClose?.message.outcome).toBe('busy');
        expect(resetClose?.sequence).toBeLessThan(replacementOpen!.sequence);
    });

    it('fences an in-flight Negentropy import before ordered catch-up after a live reset', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const running = await createRunningNode({ keyByte: 0x11 });
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        const createEngine = adapter.createEngineForSnapshot.bind(adapter);
        jest.spyOn(adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));

        const fallbackPeer = await attachConnection(running, 0x22);
        await sendPeerMessage(fallbackPeer, peerPing());
        await eventually(() => countNegOpenMessages(fallbackPeer) === 1);
        const openEntry = fallbackPeer.pair.transcript.find(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'neg_open',
        )!;
        const [openPayload] = decodeFramedMessages(openEntry.raw).messages;
        const open = JSON.parse(openPayload.toString('utf8')) as {
            sessionId: string;
            windowSeq: number;
            round: number;
        };
        await sendPeerMessage(fallbackPeer, {
            type: 'neg_msg',
            continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: open.round + 1,
            frame: encodeNegentropyFrame(nativeFrame('live-reset-round')),
        });
        await eventually(() => fallbackPeer.pair.transcript.some(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'ops_req',
        ));
        const requestEntry = fallbackPeer.pair.transcript.find(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'ops_req',
        )!;
        const [requestPayload] = decodeFramedMessages(requestEntry.raw).messages;
        const request = JSON.parse(requestPayload.toString('utf8')) as { transferId: number };

        const processEvents = running.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        if (!processEventsImplementation) {
            throw new Error('Gatekeeper processEvents implementation is unavailable');
        }
        processEvents.mockClear();
        let markStaleProcessStarted!: () => void;
        const staleProcessStarted = new Promise<void>(resolve => {
            markStaleProcessStarted = resolve;
        });
        let releaseStaleProcess!: () => void;
        const staleProcessBlocked = new Promise<void>(resolve => {
            releaseStaleProcess = resolve;
        });
        processEvents.mockImplementationOnce(async (...args) => {
            markStaleProcessStarted();
            await staleProcessBlocked;
            return processEventsImplementation(...args);
        });

        const stalePush = sendPeerMessage(fallbackPeer, {
            type: 'ops_push',
            sessionId: open.sessionId,
            transferId: request.transferId,
            page: 0,
            hasMore: false,
            operations: [operation],
        });
        let timerAdvance: Promise<void> | null = null;
        let orderedPing: Promise<void> | null = null;

        try {
            await staleProcessStarted;
            await resetNodeGatekeeper(running.node);
            timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));

            const orderedPeer = await attachConnection(running, 0x33);
            orderedPing = sendPeerMessage(orderedPeer, peerPing({
                ordered: { count: 1, sourceReady: true },
            }));
            await nextTurn();

            releaseStaleProcess();
            await stalePush;
            await timerAdvance;
            await orderedPing;

            await eventually(() => running.node.run(
                () => running.node.mediator.__test.getConnectionState(orderedPeer.peerKey)
                    ?.orderedCatchupClientSessionId,
            ) !== null);
            const orderedSessionId = running.node.run(
                () => running.node.mediator.__test.getConnectionState(orderedPeer.peerKey)
                    ?.orderedCatchupClientSessionId,
            ) as string;

            expect(await running.store.has(operationId)).toBe(false);
            expect(await running.node.gatekeeper.getDIDs()).toHaveLength(0);
            expect(fallbackPeer.pair.transcript.some(entry => (
                entry.direction === 'a-to-b' && entry.messageType === 'neg_close'
            ))).toBe(true);

            await sendPeerMessage(orderedPeer, {
                type: 'ordered_catchup_push',
                sessionId: orderedSessionId,
                cursor: { syncOrder: 1, id: operationId },
                hasMore: false,
                operations: [operation],
            });
            await eventually(async () => await running.store.has(operationId));

            expect(await running.node.gatekeeper.getDIDs()).toHaveLength(1);
            expect(processEvents).toHaveBeenCalledTimes(2);
            const [staleEpoch, currentEpoch] = processEvents.mock.calls.map(([epoch]) => epoch);
            expect(staleEpoch).toEqual(expect.any(String));
            expect(currentEpoch).toEqual(expect.any(String));
            expect(currentEpoch).not.toBe(staleEpoch);
        }
        finally {
            releaseStaleProcess();
            await stalePush.catch(() => undefined);
            await timerAdvance?.catch(() => undefined);
            await orderedPing?.catch(() => undefined);
        }
    });

    it('keeps a pending peer-sync reservation while applying a Gatekeeper reset', async () => {
        const [oldOperation, newOperation] = await makeOperations(2);
        let resetSpy!: jest.SpiedFunction<InMemoryOperationSyncStore['reset']>;
        const running = await createRunningNode({
            beforeStart: async (node, store) => {
                resetSpy = jest.spyOn(store, 'reset');
                await node.gatekeeper.createDID(oldOperation);
            },
        });
        const peer = await attachConnection(running, 0x22);
        const count = running.store.count.bind(running.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(running.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return count();
        });
        let timerAdvance: Promise<void> | null = null;
        const pendingPing = sendPeerMessage(peer, peerPing());

        try {
            await countStarted;
            await resetNodeGatekeeper(running.node);
            await running.node.gatekeeper.createDID(newOperation);
            timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
            await eventually(() => resetSpy.mock.calls.length === 1);
            await timerAdvance;

            expect(countNegOpenMessages(peer)).toBe(0);

            releaseCount();
            await pendingPing;
            await eventually(() => countNegOpenMessages(peer) === 1);

            expect(countNegOpenMessages(peer)).toBe(1);
        }
        finally {
            releaseCount();
            await pendingPing.catch(() => undefined);
            await timerAdvance?.catch(() => undefined);
        }
    });

    it('does not restart synchronization when an index reset finishes during shutdown', async () => {
        const [operation] = await makeOperations(1);
        let resetSpy!: jest.SpiedFunction<InMemoryOperationSyncStore['reset']>;
        const running = await createRunningNode({
            beforeStart: async (node, store) => {
                resetSpy = jest.spyOn(store, 'reset');
                await node.gatekeeper.createDID(operation);
            },
        });
        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        const initialNegOpenCount = peer.pair.transcript.filter(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'neg_open',
        ).length;
        const countOrdered = jest.spyOn(running.store, 'countOrdered');
        await resetNodeGatekeeper(running.node);
        const exportIndex = running.node.gatekeeperClient.exportIndex;
        const exportIndexImplementation = exportIndex.getMockImplementation();
        if (!exportIndexImplementation) {
            throw new Error('Gatekeeper exportIndex implementation is unavailable');
        }
        let markRefreshStarted!: () => void;
        const refreshStarted = new Promise<void>(resolve => {
            markRefreshStarted = resolve;
        });
        let releaseRefresh!: () => void;
        const refreshBlocked = new Promise<void>(resolve => {
            releaseRefresh = resolve;
        });
        exportIndex.mockImplementationOnce(async request => {
            markRefreshStarted();
            await refreshBlocked;
            return exportIndexImplementation(request);
        });
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }

        try {
            const timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
            await refreshStarted;
            const shuttingDown = running.node.run(() => shutdown());
            await nextTurn();

            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseRefresh();
            await timerAdvance;
            await shuttingDown;
            expect(resetSpy).toHaveBeenCalledTimes(1);
            expect(countOrdered).not.toHaveBeenCalled();
            expect(peer.pair.transcript.filter(
                entry => entry.direction === 'a-to-b' && entry.messageType === 'neg_open',
            )).toHaveLength(initialNegOpenCount);
            expect(running.node.run(
                () => running.node.mediator.__test.getConnectionState(peer.peerKey),
            )).toBeNull();
            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseRefresh();
        }
    });

    it('waits for active negentropy index-result processing before stopping the sync store', async () => {
        const [operation] = await makeOperations(1);
        const running = await createRunningNode({ keyByte: 0x33 });
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        const createEngine = adapter.createEngineForSnapshot.bind(adapter);
        jest.spyOn(adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [],
            });
            return engine;
        });

        const peer = await attachConnection(running, 0x22);
        await sendPeerMessage(peer, peerPing());
        const sessionId = 'shutdown-index-result-session';
        const window = {
            until: Math.floor(Date.now() / 1_000),
            limit: 16,
        };
        const windowSeq = 0;
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'neg_open',
            sessionId,
            windowSeq,
            round: 0,
            window,
            frame: encodeNegentropyFrame(nativeFrame('shutdown-index-result-open')),
        })));
        await peer.pair.pumpUntilIdle();

        running.node.gatekeeperClient.importBatch.mockImplementationOnce(async events => ({
            queued: events.length,
            processed: 0,
            rejected: 0,
            total: events.length,
            rejectedIndices: [],
        }));
        running.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            added: 0,
            merged: 0,
            rejected: 1,
            pending: 0,
            acceptedHashes: [],
            acceptedEvents: [],
        });
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'ops_offer',
            sessionId,
            transferId: 0,
            ids: [operation.signature!.hash],
        })));
        await peer.pair.pumpUntilIdle();
        const requestEntry = peer.pair.transcript.filter(
            entry => entry.direction === 'a-to-b' && entry.messageType === 'ops_req',
        ).at(-1)!;
        const [requestPayload] = decodeFramedMessages(requestEntry.raw).messages;
        const request = JSON.parse(requestPayload.toString('utf8')) as { transferId: number };
        peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
            type: 'ops_push',
            sessionId,
            transferId: request.transferId,
            page: 0,
            hasMore: false,
            operations: [operation],
        })));
        await peer.pair.pumpUntilIdle();

        const getByIds = running.store.getByIds.bind(running.store);
        let markLookupStarted!: () => void;
        const lookupStarted = new Promise<void>(resolve => {
            markLookupStarted = resolve;
        });
        let releaseLookup!: () => void;
        const lookupBlocked = new Promise<void>(resolve => {
            releaseLookup = resolve;
        });
        jest.spyOn(running.store, 'getByIds').mockImplementationOnce(async ids => {
            markLookupStarted();
            await lookupBlocked;
            return getByIds(ids);
        });
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        let timerAdvance: Promise<void> | null = null;
        let shuttingDown: Promise<void> | null = null;

        try {
            await running.node.gatekeeper.createDID(operation);
            timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
            await lookupStarted;
            shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
            await nextTurn();

            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseLookup();
            await timerAdvance;
            await shuttingDown;
            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseLookup();
            await timerAdvance?.catch(() => undefined);
            await shuttingDown?.catch(() => undefined);
        }
    });

    it.each(['status lookup', 'page lookup'] as const)(
        'waits for an active ordered catch-up %s before stopping the sync store',
        async boundary => {
            const [operation] = await makeOperations(1);
            const running = await createRunningNode({ keyByte: 0x33 });
            await running.store.upsertMany([{
                id: operation.signature!.hash,
                syncOrder: 1,
                signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                operation,
            }]);
            const peer = await attachConnection(running, 0x22);
            await sendPeerMessage(peer, peerPing({
                ordered: { count: 1, sourceReady: true },
            }));

            let markStarted!: () => void;
            const started = new Promise<void>(resolve => {
                markStarted = resolve;
            });
            let release!: () => void;
            const blocked = new Promise<void>(resolve => {
                release = resolve;
            });
            if (boundary === 'status lookup') {
                const count = running.store.count.bind(running.store);
                jest.spyOn(running.store, 'count').mockImplementationOnce(async () => {
                    markStarted();
                    await blocked;
                    return count();
                });
            }
            else {
                const iterateOrdered = running.store.iterateOrdered.bind(running.store);
                jest.spyOn(running.store, 'iterateOrdered').mockImplementationOnce(async options => {
                    markStarted();
                    await blocked;
                    return iterateOrdered(options);
                });
            }

            peer.pair.connectionB.write(encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_req',
                sessionId: `shutdown-${boundary}`,
            })));
            const inboundDelivery = peer.pair.deliverNext();
            const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
            if (!shutdown) {
                throw new Error('expected graceful shutdown callback');
            }
            let shuttingDown: Promise<void> | null = null;

            try {
                await started;
                shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
                await nextTurn();

                expect(running.stopSpy).not.toHaveBeenCalled();
                expect(peer.pair.transcript.some(entry => (
                    entry.direction === 'a-to-b'
                    && (entry.messageType === 'ordered_catchup_push'
                        || entry.messageType === 'ordered_catchup_done')
                ))).toBe(false);

                release();
                await inboundDelivery;
                await shuttingDown;

                expect(running.stopSpy).toHaveBeenCalledTimes(1);
                expect(peer.pair.transcript.some(entry => (
                    entry.direction === 'a-to-b'
                    && (entry.messageType === 'ordered_catchup_push'
                        || entry.messageType === 'ordered_catchup_done')
                ))).toBe(false);
                expect(running.node.run(
                    () => running.node.mediator.__test.getConnectionState(peer.peerKey),
                )).toBeNull();
                running.node.run(() => {
                    getMediatorNodeContext().shutdownHook = null;
                });
            }
            finally {
                release();
                await inboundDelivery.catch(() => undefined);
                await shuttingDown?.catch(() => undefined);
            }
        },
    );

    it('waits for an active background prebuild before stopping the sync store', async () => {
        const [operation] = await makeOperations(1);
        const running = await createRunningNode();
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        const buildSnapshot = adapter.buildSnapshotForWindow.bind(adapter);
        let markBuildStarted!: () => void;
        const buildStarted = new Promise<void>(resolve => {
            markBuildStarted = resolve;
        });
        let releaseBuild!: () => void;
        const buildBlocked = new Promise<void>(resolve => {
            releaseBuild = resolve;
        });
        jest.spyOn(adapter, 'buildSnapshotForWindow').mockImplementationOnce(async window => {
            markBuildStarted();
            await buildBlocked;
            return buildSnapshot(window);
        });
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        let shuttingDown: Promise<void> | null = null;
        let timerAdvance: Promise<void> | null = null;

        try {
            await running.node.gatekeeper.createDID(operation);
            timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
            await buildStarted;
            shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
            await nextTurn();

            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseBuild();
            await timerAdvance;
            await shuttingDown;
            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseBuild();
            await timerAdvance?.catch(() => undefined);
            await shuttingDown?.catch(() => undefined);
        }
    });

    it('does not start a background prebuild from an import drained during shutdown', async () => {
        const [operation] = await makeOperations(1);
        const running = await createRunningNode();
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        const buildSnapshot = jest.spyOn(adapter, 'buildSnapshotForWindow');
        const upsertMany = running.store.upsertMany.bind(running.store);
        let markWriteStarted!: () => void;
        const writeStarted = new Promise<void>(resolve => {
            markWriteStarted = resolve;
        });
        let releaseWrite!: () => void;
        const writeBlocked = new Promise<void>(resolve => {
            releaseWrite = resolve;
        });
        jest.spyOn(running.store, 'upsertMany').mockImplementationOnce(async records => {
            markWriteStarted();
            await writeBlocked;
            return upsertMany(records);
        });
        running.node.gatekeeperClient.getQueue
            .mockResolvedValueOnce([operation])
            .mockResolvedValue([]);
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        let shuttingDown: Promise<void> | null = null;
        let timerAdvance: Promise<void> | null = null;

        try {
            timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
            await writeStarted;
            shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
            await nextTurn();

            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseWrite();
            await timerAdvance;
            await shuttingDown;
            expect(buildSnapshot).not.toHaveBeenCalled();
            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseWrite();
            await timerAdvance?.catch(() => undefined);
            await shuttingDown?.catch(() => undefined);
        }
    });

    it('seals synchronization coordinators before waiting for swarm destruction', async () => {
        const running = await createRunningNode();
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        const buildSnapshot = jest.spyOn(adapter, 'buildSnapshotForWindow');
        const peer = await attachConnection(running, 0x22);
        const count = running.store.count.bind(running.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(running.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return count();
        });
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        const swarm: TrackedHyperswarm = running.node.swarms[0];
        const destroy = swarm.destroy.getMockImplementation();
        if (!destroy) {
            throw new Error('expected fake swarm destroy implementation');
        }
        let markDestroyStarted!: () => void;
        const destroyStarted = new Promise<void>(resolve => {
            markDestroyStarted = resolve;
        });
        let releaseDestroy!: () => void;
        const destroyBlocked = new Promise<void>(resolve => {
            releaseDestroy = resolve;
        });
        swarm.destroy.mockImplementationOnce(async () => {
            markDestroyStarted();
            await destroyBlocked;
            destroy();
        });
        let shuttingDown: Promise<void> | null = null;

        try {
            await sendPeerMessage(peer, peerPing({
                ordered: { count: 100, sourceReady: true },
            }));
            await countStarted;
            shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
            await destroyStarted;

            releaseCount();
            await settle();

            expect(buildSnapshot).not.toHaveBeenCalled();
            expect(peer.pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);
            expect(peer.pair.transcript.some(entry => entry.messageType === 'ordered_catchup_req')).toBe(false);
            expect(running.node.run(
                () => running.node.mediator.__test.getConnectionState(peer.peerKey)?.activeSession,
            )).toBeNull();
            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseDestroy();
            await shuttingDown;
            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseCount();
            releaseDestroy();
            await shuttingDown?.catch(() => undefined);
        }
    });

    it('does not resume a foreground rebuild while shutdown drains an existing rebuild', async () => {
        const [operation] = await makeOperations(1);
        const running = await createRunningNode();
        const adapter = await NegentropyAdapter.create({
            syncStore: running.store,
            deferInitialBuild: true,
        });
        running.node.run(() => running.node.mediator.__test.setNegentropyAdapter(adapter));
        const buildSnapshotForWindow = adapter.buildSnapshotForWindow.bind(adapter);
        let markBuildStarted!: () => void;
        const buildStarted = new Promise<void>(resolve => {
            markBuildStarted = resolve;
        });
        let releaseBuild!: () => void;
        const buildBlocked = new Promise<void>(resolve => {
            releaseBuild = resolve;
        });
        const buildSnapshot = jest.spyOn(adapter, 'buildSnapshotForWindow').mockImplementationOnce(async window => {
            markBuildStarted();
            await buildBlocked;
            return buildSnapshotForWindow(window);
        });
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }
        let shuttingDown: Promise<void> | null = null;
        let timerAdvance: Promise<void> | null = null;

        try {
            await running.node.gatekeeper.createDID(operation);
            timerAdvance = running.node.run(() => jest.advanceTimersByTimeAsync(2_000));
            await buildStarted;

            const peer = await attachConnection(running, 0x22);
            await sendPeerMessage(peer, peerPing());
            await eventually(() => {
                const state = running.node.run(
                    () => running.node.mediator.__test.getConnectionState(peer.peerKey),
                );
                return state?.activeSession !== null;
            });

            shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
            await nextTurn();
            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseBuild();
            await timerAdvance;
            await shuttingDown;
            await settle();

            expect(buildSnapshot).toHaveBeenCalledTimes(1);
            expect(peer.pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);
            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseBuild();
            await timerAdvance?.catch(() => undefined);
            await shuttingDown?.catch(() => undefined);
        }
    });

    it('drains a pending peer-sync decision before stopping the store', async () => {
        const running = await createRunningNode();
        const peer = await attachConnection(running, 0x22);
        const count = running.store.count.bind(running.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(running.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return count();
        });
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }

        const ping = sendPeerMessage(peer, peerPing());
        await countStarted;
        const shuttingDown = Promise.resolve(running.node.run(() => shutdown()));
        try {
            await nextTurn();
            expect(running.stopSpy).not.toHaveBeenCalled();

            releaseCount();
            await ping;
            await shuttingDown;

            expect(running.stopSpy).toHaveBeenCalledTimes(1);
            running.node.run(() => {
                getMediatorNodeContext().shutdownHook = null;
            });
        }
        finally {
            releaseCount();
            await ping.catch(() => undefined);
            await shuttingDown.catch(() => undefined);
        }
    });

    it('destroys the active swarm and stops the injected store during graceful shutdown', async () => {
        const running = await createRunningNode();
        const swarm: TrackedHyperswarm = running.node.swarms[0];
        const shutdown = running.node.run(() => getMediatorNodeContext().shutdownHook);
        if (!shutdown) {
            throw new Error('expected graceful shutdown callback');
        }

        await running.node.run(() => shutdown());

        expect(swarm.destroyed).toBe(true);
        expect(running.stopSpy).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
        await running.node.run(() => jest.advanceTimersByTimeAsync(60_000));
        expect(jest.getTimerCount()).toBe(0);
        running.node.run(() => {
            getMediatorNodeContext().shutdownHook = null;
        });
    });

    it('continues shutdown after swarm destruction fails', async () => {
        const running = await createRunningNode();
        const swarm = running.node.swarms[0];
        const destroy = swarm.destroy.getMockImplementation();
        if (!destroy) {
            throw new Error('expected mock swarm destroy implementation');
        }
        swarm.destroy.mockImplementationOnce(() => {
            throw new Error('destroy failed');
        });

        await running.node.run(() => running.node.mediator.__test.cleanup());
        destroy();

        expect(running.stopSpy).toHaveBeenCalledTimes(1);
    });

    it('resolves cleanup when stopping the sync store fails', async () => {
        const node = await createMediatorNode({
            name: `lifecycle-node-${++nodeNumber}`,
            publicKey: Buffer.alloc(32, 0x15),
        });
        nodes.push(node);
        const store = new InMemoryOperationSyncStore();
        const stopSpy = jest.spyOn(store, 'stop').mockRejectedValueOnce(new Error('stop failed'));
        await node.run(() => node.mediator.runMediator({ syncStore: store, startLoops: false }));

        await expect(node.run(() => node.mediator.__test.cleanup())).resolves.toBeUndefined();

        expect(stopSpy).toHaveBeenCalledTimes(1);
    });
});
