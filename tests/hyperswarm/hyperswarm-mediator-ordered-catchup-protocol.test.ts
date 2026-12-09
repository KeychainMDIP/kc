import type { Operation } from '@mdip/gatekeeper/types';
import { jest } from '@jest/globals';

import { HYPR_INDEX_SYNC_STATE_KEYS } from '../../services/mediators/hyperswarm/src/bootstrap.ts';
import { decodeFramedMessages } from '../../services/mediators/hyperswarm/src/transport-framing.ts';
import {
    attachPeer,
    cleanupProtocolFixtures,
    compatibleCapabilities,
    createNode,
    createRemoteOpen,
    decodeWrites,
    encodeFramedMessage,
    eventually,
    hash,
    makeDependencyChain,
    makeLargeAssetOperations,
    makeOperations,
    nextTurn,
    replaceWithOrderedSession,
} from './hyperswarm-mediator-protocol-fixtures.ts';

describe('hyperswarm mediator ordered catch-up protocol', () => {
    afterEach(cleanupProtocolFixtures);

    it('serves ordered catch-up pages and validates request cursors', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany(operations.map((operation, index) => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            syncOrder: index + 1,
            operation,
        })));
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.sendOrderedCatchupPage(peerKey, {
            type: 'ordered_catchup_req',
            sessionId: 'server-session',
        } as any));
        const push = decodeWrites(pair).at(-1);
        expect(push).toMatchObject({
            type: 'ordered_catchup_push',
            sessionId: 'server-session',
            hasMore: false,
            cursor: { syncOrder: 2, id: operations[1].signature!.hash },
        });
        expect((push?.operations as Operation[]).map(operation => operation.signature!.hash)).toEqual(
            operations.map(operation => operation.signature!.hash),
        );

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toMatchObject({
            orderedCatchupServerSessionId: null,
            orderedCatchupServerLastActivity: 0,
        });

        const writesBefore = pair.transcript.length;
        for (const cursor of [-1, 'bad', { syncOrder: -1, id: hash('a') }, { syncOrder: 1, id: 'bad' }]) {
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.sendOrderedCatchupPage(peerKey, {
                type: 'ordered_catchup_req',
                sessionId: 'invalid-session',
                after: cursor,
            } as any));
        }
        expect(pair.transcript).toHaveLength(writesBefore);
    });

    it('requests an ordered catch-up continuation while the current page imports', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        const processEvents = protocolNode.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        if (!processEventsImplementation) {
            throw new Error('Gatekeeper processEvents implementation is unavailable');
        }
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        processEvents.mockImplementationOnce(async () => {
            markStarted();
            await blocked;
            return processEventsImplementation();
        });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'paced-session'),
        );

        const delivery = protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'paced-session',
                cursor: { syncOrder: 1, id: operation.signature!.hash },
                hasMore: true,
                operations: [operation],
            })),
        ));

        try {
            await started;
            expect(decodeWrites(pair)).toEqual([
                expect.objectContaining({
                    type: 'ordered_catchup_req',
                    sessionId: 'paced-session',
                    after: { syncOrder: 1, id: operation.signature!.hash },
                }),
            ]);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'paced-session' });
            expect(await protocolNode.store.has(operation.signature!.hash)).toBe(false);

            release();
            await delivery;

            await eventually(() => protocolNode.store.has(operation.signature!.hash));
            expect(decodeWrites(pair)).toEqual([
                expect.objectContaining({
                    type: 'ordered_catchup_req',
                    sessionId: 'paced-session',
                    after: { syncOrder: 1, id: operation.signature!.hash },
                }),
            ]);
        }
        finally {
            release();
            await delivery.catch(() => undefined);
        }
    });

    it('falls back after Gatekeeper backpressure and later restarts without skipping refused data', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode({
            keyByte: 0x11,
            env: { KC_HYPR_NEGENTROPY_INTERVAL: '1' },
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 2, sourceReady: true },
                }),
            },
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 1,
            processed: 0,
            rejected: 0,
            total: 1,
            rejectedIndices: [],
            processedIndices: [],
            capacityDeferred: 1,
            capacityDeferredIndices: [1],
        });
        const processEvents = protocolNode.node.gatekeeperClient.processEvents;
        processEvents.mockResolvedValueOnce({
            added: 1,
            merged: 0,
            rejected: 0,
            pending: 0,
            acceptedHashes: [operations[0].signature!.hash],
            acceptedEvents: [{
                registry: 'hyperswarm',
                time: operations[0].created!,
                operation: operations[0],
            }],
            hasMore: false,
        });
        const startedAt = Date.now();
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'capacity-session'),
        );

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'capacity-session',
                cursor: { syncOrder: 2, id: operations[1].signature!.hash },
                hasMore: true,
                operations: operations,
            })),
        ));
        await eventually(() => protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.orderedCatchupClientSessionId === null,
        ));
        await eventually(() => decodeWrites(pair).some(message => message.type === 'neg_open'));

        expect(processEvents).toHaveBeenCalledTimes(1);
        expect(await protocolNode.store.has(operations[0].signature!.hash)).toBe(true);
        expect(await protocolNode.store.has(operations[1].signature!.hash)).toBe(false);
        const capacityState = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        );
        expect(capacityState).toMatchObject({
            orderedCatchupRetryAfter: expect.any(Number),
            activeSession: expect.objectContaining({ mode: 'negentropy' }),
        });
        expect(capacityState!.orderedCatchupRetryAfter).toBeGreaterThanOrEqual(startedAt + 1_000);

        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'busy',
        }));

        const retryAfter = capacityState!.orderedCatchupRetryAfter as number;
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(retryAfter + 1);
        try {
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey, 'periodic'),
            );
            const requests = decodeWrites(pair).filter(message => message.type === 'ordered_catchup_req');
            const retry = requests.at(-1)!;
            expect(retry).toMatchObject({ type: 'ordered_catchup_req' });
            expect(retry.after).toBeUndefined();
            expect(retry.sessionId).not.toBe('capacity-session');

            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_push',
                    sessionId: retry.sessionId,
                    cursor: { syncOrder: 2, id: operations[1].signature!.hash },
                    hasMore: false,
                    operations: operations,
                })),
            ));
            await eventually(async () => await protocolNode.store.has(operations[1].signature!.hash));
            expect(protocolNode.node.gatekeeperClient.importBatch.mock.calls.at(-1)?.[0])
                .toHaveLength(1);
            expect(protocolNode.node.gatekeeperClient.importBatch.mock.calls.at(-1)?.[0]?.[0].operation)
                .toStrictEqual(operations[1]);
        }
        finally {
            nowSpy.mockRestore();
        }
    });

    it('ignores ordered catch-up pushes after a terminal page while its import drains', async () => {
        const [acceptedOperation, lateOperation] = await makeOperations(2);
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
        });
        const processEvents = protocolNode.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        if (!processEventsImplementation) {
            throw new Error('Gatekeeper processEvents implementation is unavailable');
        }
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        processEvents.mockImplementationOnce(async () => {
            markStarted();
            await blocked;
            return processEventsImplementation();
        });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'terminal-import-session'),
        );

        const finalPage = {
            type: 'ordered_catchup_push',
            sessionId: 'terminal-import-session',
            cursor: { syncOrder: 1, id: acceptedOperation.signature!.hash },
            hasMore: false,
            operations: [acceptedOperation],
        };
        const sendPage = async (message: Record<string, unknown>) => protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify(message)),
            ),
        );

        try {
            await sendPage(finalPage);
            await started;
            await sendPage(finalPage);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'terminal-import-session' });

            await sendPage({
                ...finalPage,
                cursor: { syncOrder: 2, id: lateOperation.signature!.hash },
                operations: [lateOperation],
            });
            expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'terminal-import-session' });

            release();
            await eventually(() => protocolNode.store.has(acceptedOperation.signature!.hash));
            await eventually(() => protocolNode.node.run(
                () => (protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession as {
                    mode?: string;
                } | null)?.mode !== 'ordered_catchup',
            ));
            await nextTurn();

            expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);
            expect(await protocolNode.store.has(lateOperation.signature!.hash)).toBe(false);
        }
        finally {
            release();
        }
    });

    it('rebuilds the Negentropy adapter only after ordered catch-up imports finish', async () => {
        const operations = await makeOperations(3);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const buildSnapshotForWindow = protocolNode.adapter.buildSnapshotForWindow.bind(protocolNode.adapter);
        let lastBuiltRecordCount = 0;
        const buildSnapshot = jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow').mockImplementation(async window => {
            const snapshot = await buildSnapshotForWindow(window);
            lastBuiltRecordCount = snapshot.stats.loaded;
            return snapshot;
        });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'deferred-prebuild-session'),
        );

        const sendPage = async (index: number, hasMore: boolean) => protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_push',
                    sessionId: 'deferred-prebuild-session',
                    cursor: { syncOrder: index + 1, id: operations[index].signature!.hash },
                    hasMore,
                    operations: [operations[index]],
                })),
            ),
        );

        await sendPage(0, true);
        await eventually(() => protocolNode.store.has(operations[0].signature!.hash));
        await sendPage(1, true);
        await eventually(() => protocolNode.store.has(operations[1].signature!.hash));
        await nextTurn();
        expect(buildSnapshot).not.toHaveBeenCalled();

        await sendPage(2, false);
        await eventually(() => decodeWrites(pair).some(message => message.type === 'neg_open'));

        expect(buildSnapshot).toHaveBeenCalledTimes(1);
        expect(lastBuiltRecordCount).toBe(3);
    });

    it('drops prefetched ordered catch-up pages after a retryable import result', async () => {
        const operations = await makeOperations(3);
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        protocolNode.node.gatekeeperClient.isReady.mockImplementationOnce(async () => {
            markStarted();
            await blocked;
            return false;
        });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'retryable-session'),
        );

        const sendPage = async (index: number) => protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_push',
                    sessionId: 'retryable-session',
                    cursor: { syncOrder: index + 1, id: operations[index].signature!.hash },
                    hasMore: true,
                    operations: [operations[index]],
                })),
            ),
        );

        try {
            await sendPage(0);
            await started;
            await sendPage(1);
            await sendPage(2);
            expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();

            release();
            await eventually(() => protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession === null,
            ));
            await nextTurn();
            await nextTurn();

            expect(protocolNode.node.gatekeeperClient.isReady).toHaveBeenCalledTimes(1);
            expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
            for (const operation of operations) {
                expect(await protocolNode.store.has(operation.signature!.hash)).toBe(false);
            }
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
            )).toMatchObject({
                activeSession: null,
                orderedCatchupClientSessionId: null,
            });

            const importsBefore = protocolNode.node.gatekeeperClient.importBatch.mock.calls.length;
            await sendPage(0);
            expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(importsBefore);
            expect(pair.transcript).toHaveLength(2);
        }
        finally {
            release();
        }
    });

    it('drops prefetched pages when a replaced ordered catch-up session returns retryable', async () => {
        const operations = await makeOperations(3);
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const initialPeer = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        protocolNode.node.gatekeeperClient.isReady.mockImplementationOnce(async () => {
            markStarted();
            await blocked;
            return false;
        });
        protocolNode.node.run(() => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
            initialPeer.peerKey,
            'replaced-retryable-session',
        ));

        const sendPage = async (index: number) => protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                initialPeer.peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_push',
                    sessionId: 'replaced-retryable-session',
                    cursor: { syncOrder: index + 1, id: operations[index].signature!.hash },
                    hasMore: true,
                    operations: [operations[index]],
                })),
            ),
        );

        try {
            await sendPage(0);
            await started;
            await sendPage(1);
            await sendPage(2);
            const replacement = replaceWithOrderedSession(
                protocolNode,
                initialPeer.peerKey,
                'replacement-after-retryable',
            );

            release();
            await nextTurn();
            await nextTurn();

            expect(protocolNode.node.gatekeeperClient.isReady).toHaveBeenCalledTimes(1);
            expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
            for (const operation of operations) {
                expect(await protocolNode.store.has(operation.signature!.hash)).toBe(false);
            }
            expect(decodeWrites(replacement.pair)).toStrictEqual([]);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'replacement-after-retryable' });
        }
        finally {
            release();
        }
    });

    it('does not continue an ordered catch-up page on a replacement connection', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const initialPeer = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        const processEvents = protocolNode.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        if (!processEventsImplementation) {
            throw new Error('Gatekeeper processEvents implementation is unavailable');
        }
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        processEvents.mockImplementationOnce(async () => {
            markStarted();
            await blocked;
            return processEventsImplementation();
        });
        protocolNode.node.run(() => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
            initialPeer.peerKey,
            'stale-import-session',
        ));
        const delivery = protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            initialPeer.peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'stale-import-session',
                cursor: { syncOrder: 1, id: operation.signature!.hash },
                hasMore: true,
                operations: [operation],
            })),
        ));

        try {
            await started;
            expect(decodeWrites(initialPeer.pair)).toEqual([
                expect.objectContaining({
                    type: 'ordered_catchup_req',
                    sessionId: 'stale-import-session',
                    after: { syncOrder: 1, id: operation.signature!.hash },
                }),
            ]);
            protocolNode.node.run(() => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey));
            const replacement = attachPeer(protocolNode, { peerKeyByte: 0x22 });
            protocolNode.node.run(() => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                replacement.peerKey,
                'replacement-session',
            ));

            release();
            await delivery;
            await eventually(() => protocolNode.store.has(operation.signature!.hash));

            expect(decodeWrites(replacement.pair)).toStrictEqual([]);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'replacement-session' });
        }
        finally {
            release();
            await delivery.catch(() => undefined);
        }
    });

    it('closes ordered catch-up clients when request sends fail', async () => {
        const [continuationOperation] = await makeOperations(1);
        const initialNode = await createNode({
            keyByte: 0x33,
            maxRecords: 4,
        });
        const initialPeer = attachPeer(initialNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 5, sourceReady: true },
                }),
            },
        });
        const initialWrite = jest.spyOn(initialPeer.pair.connectionA, 'write').mockImplementation(() => {
            throw new Error('initial request write failed');
        });

        await initialNode.node.run(
            () => initialNode.node.mediator.__test.maybeStartPeerSync(initialPeer.peerKey),
        );
        expect(initialWrite).toHaveBeenCalledTimes(1);
        expect(initialNode.node.run(
            () => initialNode.node.mediator.__test.getConnectionState(initialPeer.peerKey),
        )).toBeNull();

        const continuationNode = await createNode({
            keyByte: 0x33,
        });
        const continuationPeer = attachPeer(continuationNode, {
            peerKeyByte: 0x22,
        });
        continuationNode.node.run(
            () => continuationNode.node.mediator.__test.createOrderedCatchupClientSession(
                continuationPeer.peerKey,
                'continuation-session',
            ),
        );
        const continuationWrite = jest.spyOn(continuationPeer.pair.connectionA, 'write').mockImplementation(() => {
            throw new Error('continuation request write failed');
        });

        await continuationNode.node.run(() => continuationNode.node.mediator.__test.processInboundPeerData(
            continuationPeer.peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'continuation-session',
                cursor: { syncOrder: 1, id: continuationOperation.signature!.hash },
                hasMore: true,
                operations: [continuationOperation],
            })),
        ));
        expect(continuationWrite).toHaveBeenCalledTimes(1);
        expect(continuationNode.node.run(
            () => continuationNode.node.mediator.__test.getConnectionState(continuationPeer.peerKey),
        )).toBeNull();
        await nextTurn();
        expect(initialNode.node.gatekeeperClient.exportIndex).not.toHaveBeenCalled();
        expect(continuationNode.node.gatekeeperClient.exportIndex).not.toHaveBeenCalled();
    });

    it.each(['ordered_catchup_push', 'ordered_catchup_done'] as const)(
        'clears ordered catch-up server state when sending %s fails',
        async failedType => {
            const operations = failedType === 'ordered_catchup_push' ? await makeOperations(1) : [];
            const protocolNode = await createNode();
            if (operations.length > 0) {
                await protocolNode.store.upsertMany([{
                    id: operations[0].signature!.hash,
                    signedTs: Math.floor(Date.parse(operations[0].signature!.signed) / 1000),
                    syncOrder: 1,
                    operation: operations[0],
                }]);
            }
            const { peerKey, pair } = attachPeer(protocolNode, {
                overrides: {
                    capabilities: compatibleCapabilities({
                        ordered: { count: 0, sourceReady: false },
                    }),
                },
            });
            const write = jest.spyOn(pair.connectionA, 'write').mockImplementation(() => {
                throw new Error(`${failedType} write failed`);
            });

            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_req',
                    sessionId: 'send-failure-session',
                })),
            ));

            expect(write).toHaveBeenCalledTimes(1);
            const attemptedChunk = write.mock.calls[0]?.[0] as Uint8Array;
            expect(JSON.parse(
                decodeFramedMessages(Buffer.from(attemptedChunk)).messages[0].toString('utf8'),
            )).toMatchObject({ type: failedType, sessionId: 'send-failure-session' });
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
            )).toBeNull();
            await nextTurn();
            expect(protocolNode.node.gatekeeperClient.exportIndex).not.toHaveBeenCalled();
        },
    );

    it('rejects a second ordered catch-up client during post-import transition', async () => {
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const exportIndex = protocolNode.node.gatekeeperClient.exportIndex;
        const exportIndexImplementation = exportIndex.getMockImplementation();
        if (!exportIndexImplementation) {
            throw new Error('Gatekeeper exportIndex implementation is unavailable');
        }
        const applySyncPage = jest.spyOn(protocolNode.store, 'applySyncPage');
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        exportIndex.mockImplementationOnce(async request => {
            markStarted();
            await blocked;
            return exportIndexImplementation(request);
        });

        try {
            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                    peerKey,
                    'first-complete-session',
                ),
            );
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_done',
                    sessionId: 'first-complete-session',
                })),
            ));
            await started;

            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                    peerKey,
                    'duplicate-complete-session',
                ),
            );
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_done',
                    sessionId: 'duplicate-complete-session',
                })),
            ));
            await nextTurn();

            expect(exportIndex).toHaveBeenCalledTimes(1);
            expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
            )).toMatchObject({
                orderedCatchup: {
                    sessionsStarted: 1,
                    sessionsCompleted: 0,
                    sessionsFailed: 0,
                },
            });

            release();
            await eventually(() => applySyncPage.mock.calls.length === 1);
            await eventually(() => pair.transcript.some(entry => entry.messageType === 'neg_open'));
            expect(exportIndex).toHaveBeenCalledTimes(1);
            expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(1);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toEqual(expect.objectContaining({ mode: 'negentropy' }));
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
            )).toMatchObject({
                orderedCatchup: {
                    sessionsStarted: 1,
                    sessionsCompleted: 1,
                    sessionsFailed: 0,
                },
            });
        }
        finally {
            release();
        }
    });

    it('records one failure when a peer disconnects during ordered catch-up post-import', async () => {
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const exportIndex = protocolNode.node.gatekeeperClient.exportIndex;
        const exportIndexImplementation = exportIndex.getMockImplementation();
        if (!exportIndexImplementation) {
            throw new Error('Gatekeeper exportIndex implementation is unavailable');
        }
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>(resolve => {
            release = resolve;
        });
        exportIndex.mockImplementationOnce(async request => {
            markStarted();
            await blocked;
            return exportIndexImplementation(request);
        });

        try {
            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                    peerKey,
                    'disconnect-post-import-session',
                ),
            );
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_done',
                    sessionId: 'disconnect-post-import-session',
                })),
            ));
            await started;
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
            )).toMatchObject({
                orderedCatchup: {
                    sessionsStarted: 1,
                    sessionsCompleted: 0,
                    sessionsFailed: 0,
                },
            });

            protocolNode.node.run(() => protocolNode.node.mediator.__test.disconnectPeer(peerKey));
            await eventually(() => {
                const stats = protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
                ) as { orderedCatchup: { sessionsFailed: number } };
                return stats.orderedCatchup.sessionsFailed === 1;
            });

            release();
            await Promise.allSettled(exportIndex.mock.results.map(result => result.value));
            await nextTurn();
            await nextTurn();

            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
            )).toMatchObject({
                orderedCatchup: {
                    sessionsStarted: 1,
                    sessionsCompleted: 0,
                    sessionsFailed: 1,
                },
                syncDurationMs: { sessions: 1 },
            });
            expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);
        }
        finally {
            release();
        }
    });

    it('blocks other peers until ordered catch-up imports and index sync hand off to Negentropy', async () => {
        const [operation] = await makeOperations(1);
        const remoteOpen = await createRemoteOpen();
        const protocolNode = await createNode({
            keyByte: 0x11,
        });
        const catchupPeer = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const otherPeer = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: {
                capabilities: compatibleCapabilities(),
            },
        });
        const processEvents = protocolNode.node.gatekeeperClient.processEvents;
        const processEventsImplementation = processEvents.getMockImplementation();
        const exportIndex = protocolNode.node.gatekeeperClient.exportIndex;
        const exportIndexImplementation = exportIndex.getMockImplementation();
        const createEngine = jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot');
        if (!processEventsImplementation || !exportIndexImplementation) {
            throw new Error('Gatekeeper client implementation is unavailable');
        }
        let markProcessStarted!: () => void;
        const processStarted = new Promise<void>(resolve => {
            markProcessStarted = resolve;
        });
        let releaseProcess!: () => void;
        const processBlocked = new Promise<void>(resolve => {
            releaseProcess = resolve;
        });
        let markExportStarted!: () => void;
        const exportStarted = new Promise<void>(resolve => {
            markExportStarted = resolve;
        });
        let releaseExport!: () => void;
        const exportBlocked = new Promise<void>(resolve => {
            releaseExport = resolve;
        });
        processEvents.mockImplementationOnce(async () => {
            markProcessStarted();
            await processBlocked;
            return processEventsImplementation();
        });
        exportIndex.mockImplementationOnce(async request => {
            markExportStarted();
            await exportBlocked;
            return exportIndexImplementation(request);
        });
        let orderedDelivery: Promise<void> | null = null;

        try {
            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                    catchupPeer.peerKey,
                    'draining-session',
                ),
            );
            orderedDelivery = protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                catchupPeer.peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_push',
                    sessionId: 'draining-session',
                    cursor: { syncOrder: 1, id: operation.signature!.hash },
                    hasMore: false,
                    operations: [operation],
                })),
            ));
            await processStarted;

            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(otherPeer.peerKey),
            );
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                otherPeer.peerKey,
                encodeFramedMessage(JSON.stringify(remoteOpen)),
            ));
            expect(decodeWrites(otherPeer.pair)).toEqual([
                expect.objectContaining({
                    type: 'neg_close',
                    sessionId: remoteOpen.sessionId,
                    windowSeq: remoteOpen.windowSeq,
                    outcome: 'busy',
                }),
            ]);
            expect(createEngine).not.toHaveBeenCalled();
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(otherPeer.peerKey)?.activeSession,
            )).toBeNull();

            releaseProcess();
            await orderedDelivery;
            await exportStarted;
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(otherPeer.peerKey),
            );
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                catchupPeer.peerKey,
                encodeFramedMessage(JSON.stringify(remoteOpen)),
            ));
            expect(decodeWrites(catchupPeer.pair)).toEqual([
                expect.objectContaining({
                    type: 'neg_close',
                    sessionId: remoteOpen.sessionId,
                    windowSeq: remoteOpen.windowSeq,
                    outcome: 'busy',
                }),
            ]);
            expect(createEngine).not.toHaveBeenCalled();
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(catchupPeer.peerKey)?.activeSession,
            )).toBeNull();

            releaseExport();
            await eventually(() => catchupPeer.pair.transcript.some(entry => entry.messageType === 'neg_open'));

            expect(decodeWrites(catchupPeer.pair).filter(message => message.type === 'neg_open')).toHaveLength(1);
            expect(decodeWrites(otherPeer.pair).filter(message => message.type === 'neg_open')).toHaveLength(0);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(catchupPeer.peerKey)?.activeSession,
            )).toEqual(expect.objectContaining({ mode: 'negentropy' }));
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(otherPeer.peerKey, 'periodic'),
            );
            expect(decodeWrites(otherPeer.pair).filter(message => (
                message.type === 'neg_open' || message.type === 'ordered_catchup_req'
            ))).toHaveLength(0);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(otherPeer.peerKey),
            )).toMatchObject({
                syncStarted: false,
                activeSession: null,
            });

            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.disconnectPeer(catchupPeer.peerKey),
            );
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(otherPeer.peerKey, 'periodic'),
            );
            await eventually(() => otherPeer.pair.transcript.some(entry => entry.messageType === 'neg_open'));
        }
        finally {
            releaseProcess();
            releaseExport();
            await orderedDelivery?.catch(() => undefined);
        }
    });

    it('does not start Negentropy when ordered catch-up index sync fails', async () => {
        const protocolNode = await createNode({
            keyByte: 0x11,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const applySyncPage = jest.spyOn(protocolNode.store, 'applySyncPage');
        const exportIndex = protocolNode.node.gatekeeperClient.exportIndex;
        exportIndex.mockRejectedValueOnce(new Error('index sync failed'));
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                peerKey,
                'failed-index-session',
            ),
        );

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_done',
                sessionId: 'failed-index-session',
            })),
        ));
        await eventually(() => exportIndex.mock.calls.length === 1);
        await Promise.allSettled(exportIndex.mock.results.map(result => result.value));
        await eventually(() => {
            const stats = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
            ) as { orderedCatchup: { sessionsFailed: number } };
            return stats.orderedCatchup.sessionsFailed === 1;
        });

        expect(applySyncPage).not.toHaveBeenCalled();
        expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('applies index reset handling before completing ordered catch-up', async () => {
        const protocolNode = await createNode({ keyByte: 0x22 });
        const { peerKey } = attachPeer(protocolNode, {
            peerKeyByte: 0x11,
            overrides: {
                capabilities: compatibleCapabilities(),
            },
        });
        const index = await protocolNode.node.gatekeeperDb.exportIndexSnapshot({
            limit: 500,
        });
        if (!index.indexEpoch) {
            throw new Error('Gatekeeper index epoch is unavailable');
        }
        await protocolNode.store.saveSyncState(HYPR_INDEX_SYNC_STATE_KEYS.snapshotComplete, 'true');
        await protocolNode.store.saveSyncState(HYPR_INDEX_SYNC_STATE_KEYS.changesCursor, '999');
        await protocolNode.store.saveSyncState(HYPR_INDEX_SYNC_STATE_KEYS.gatekeeperIndexEpoch, index.indexEpoch);
        const reset = jest.spyOn(protocolNode.store, 'reset');

        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                peerKey,
                'reset-index-session',
            ),
        );
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toMatchObject({ syncStarted: true });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_done',
                sessionId: 'reset-index-session',
            })),
        ));
        await eventually(() => reset.mock.calls.length === 1);

        const state = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        );
        expect(state?.activeSession).not.toEqual({
            mode: 'ordered_catchup',
            sessionId: 'reset-index-session',
        });
    });

    it.each(['status lookup', 'page lookup'] as const)(
        'does not send an ordered catch-up response after a Gatekeeper reset during %s',
        async boundary => {
            const [operation] = await makeOperations(1);
            const protocolNode = await createNode({ keyByte: 0x22 });
            await protocolNode.store.upsertMany([{
                id: operation.signature!.hash,
                signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                syncOrder: 1,
                operation,
            }]);
            const serverPeer = attachPeer(protocolNode, {
                peerKeyByte: 0x11,
                overrides: {
                    capabilities: compatibleCapabilities({
                        ordered: { count: 0, sourceReady: false },
                    }),
                },
            });
            const resetPeer = attachPeer(protocolNode, {
                peerKeyByte: 0x33,
                overrides: {
                    capabilities: compatibleCapabilities({
                        ordered: { count: 0, sourceReady: false },
                    }),
                },
            });
            const index = await protocolNode.node.gatekeeperDb.exportIndexSnapshot({
                limit: 500,
            });
            if (!index.indexEpoch) {
                throw new Error('Gatekeeper index epoch is unavailable');
            }
            await protocolNode.store.saveSyncState(HYPR_INDEX_SYNC_STATE_KEYS.snapshotComplete, 'true');
            await protocolNode.store.saveSyncState(HYPR_INDEX_SYNC_STATE_KEYS.changesCursor, '999');
            await protocolNode.store.saveSyncState(HYPR_INDEX_SYNC_STATE_KEYS.gatekeeperIndexEpoch, index.indexEpoch);
            const reset = jest.spyOn(protocolNode.store, 'reset');
            let noteStarted!: () => void;
            const started = new Promise<void>(resolve => {
                noteStarted = resolve;
            });
            let release!: () => void;
            const blocked = new Promise<void>(resolve => {
                release = resolve;
            });

            if (boundary === 'status lookup') {
                const count = protocolNode.store.count.bind(protocolNode.store);
                jest.spyOn(protocolNode.store, 'count').mockImplementationOnce(async () => {
                    noteStarted();
                    await blocked;
                    return count();
                });
            }
            else {
                const iterateOrdered = protocolNode.store.iterateOrdered.bind(protocolNode.store);
                jest.spyOn(protocolNode.store, 'iterateOrdered').mockImplementationOnce(async options => {
                    noteStarted();
                    await blocked;
                    return iterateOrdered(options);
                });
            }

            const staleRequest = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.sendOrderedCatchupPage(serverPeer.peerKey, {
                    type: 'ordered_catchup_req',
                    sessionId: 'reset-stale-server-session',
                } as any),
            );
            try {
                await started;
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                        resetPeer.peerKey,
                        'reset-trigger-session',
                    ),
                );
                await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                    resetPeer.peerKey,
                    encodeFramedMessage(JSON.stringify({
                        type: 'ordered_catchup_done',
                        sessionId: 'reset-trigger-session',
                    })),
                ));
                await eventually(() => reset.mock.calls.length === 1);
                await eventually(() => protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(
                        serverPeer.peerKey,
                    )?.orderedCatchupServerSessionId,
                ) === null);
                release();
                await staleRequest;
            }
            finally {
                release();
                await staleRequest.catch(() => undefined);
            }

            expect(decodeWrites(serverPeer.pair).filter(
                message => message.sessionId === 'reset-stale-server-session',
            )).toHaveLength(0);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(serverPeer.peerKey),
            )).toMatchObject({
                orderedCatchupServerSessionId: null,
                activeSession: null,
            });
        },
    );

    it.each(['status lookup', 'page lookup'] as const)(
        'does not send an ordered catch-up response on a replacement connection after %s',
        async boundary => {
            const [operation] = await makeOperations(1);
            const protocolNode = await createNode();
            await protocolNode.store.upsertMany([{
                id: operation.signature!.hash,
                signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                syncOrder: boundary === 'page lookup' ? 1 : undefined,
                operation,
            }]);
            const initialPeer = attachPeer(protocolNode, {
                overrides: {
                    capabilities: compatibleCapabilities({
                        ordered: { count: 0, sourceReady: false },
                    }),
                },
            });
            let noteStarted!: () => void;
            const started = new Promise<void>(resolve => {
                noteStarted = resolve;
            });
            let release!: () => void;
            const blocked = new Promise<void>(resolve => {
                release = resolve;
            });

            if (boundary === 'status lookup') {
                const count = protocolNode.store.count.bind(protocolNode.store);
                jest.spyOn(protocolNode.store, 'count').mockImplementationOnce(async () => {
                    noteStarted();
                    await blocked;
                    return count();
                });
            }
            else {
                const iterateOrdered = protocolNode.store.iterateOrdered.bind(protocolNode.store);
                jest.spyOn(protocolNode.store, 'iterateOrdered').mockImplementationOnce(async options => {
                    noteStarted();
                    await blocked;
                    return iterateOrdered(options);
                });
            }

            const request = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.sendOrderedCatchupPage(initialPeer.peerKey, {
                    type: 'ordered_catchup_req',
                    sessionId: 'stale-server-session',
                } as any),
            );
            let replacementState: Record<string, unknown> | null = null;
            let replacementMessages: Record<string, unknown>[] = [];
            try {
                await started;
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
                const replacement = attachPeer(protocolNode, {});
                release();
                await request;
                replacementState = protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey),
                );
                replacementMessages = decodeWrites(replacement.pair);
            }
            finally {
                release();
                await request.catch(() => undefined);
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
            }

            expect(replacementState).toMatchObject({
                orderedCatchupServerSessionId: null,
                activeSession: null,
            });
            expect(replacementMessages).toHaveLength(0);
        },
    );

    it('continues an admitted ordered session while new rows await sync order', async () => {
        const operations = await makeOperations(302);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany(operations.slice(0, 301).map((operation, index) => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            syncOrder: index + 1,
            operation,
        })));
        const count = jest.spyOn(protocolNode.store, 'count');
        const countOrdered = jest.spyOn(protocolNode.store, 'countOrdered');
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const request = {
            type: 'ordered_catchup_req',
            sessionId: 'admitted-session',
        };

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(request)),
        ));
        const firstPush = decodeWrites(pair).find(message => message.type === 'ordered_catchup_push');
        expect(firstPush).toMatchObject({ hasMore: true });

        await protocolNode.store.upsertMany([{
            id: operations[301].signature!.hash,
            signedTs: Math.floor(Date.parse(operations[301].signature!.signed) / 1000),
            operation: operations[301],
        }]);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({ ...request, after: firstPush?.cursor })),
        ));

        const messages = decodeWrites(pair);
        const pushes = messages.filter(message => message.type === 'ordered_catchup_push');
        expect(pushes).toHaveLength(2);
        expect(pushes[1]).toMatchObject({
            hasMore: false,
            operations: [operations[300]],
        });
        expect(messages.some(message => message.type === 'ordered_catchup_done')).toBe(false);
        expect(count).toHaveBeenCalledTimes(1);
        expect(countOrdered).toHaveBeenCalledTimes(1);
    });

    it.each([300, 301])('serves an ordered catch-up history of %i operations without gaps', async count => {
        const operations = await makeOperations(count);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany(operations.map((operation, index) => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            syncOrder: index + 1,
            operation,
        })));
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const request = {
            type: 'ordered_catchup_req',
            sessionId: `page-${count}`,
        };

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(request)),
        ));
        let pushes = decodeWrites(pair).filter(message => message.type === 'ordered_catchup_push');
        expect((pushes[0].operations as Operation[])).toHaveLength(Math.min(count, 300));
        expect(pushes[0].hasMore).toBe(count > 300);

        if (count === 301) {
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({ ...request, after: pushes[0].cursor })),
            ));
            pushes = decodeWrites(pair).filter(message => message.type === 'ordered_catchup_push');
            expect(pushes[1]).toMatchObject({
                hasMore: false,
                cursor: { syncOrder: 301, id: operations[300].signature!.hash },
            });
        }

        const delivered = count === 301
            ? [...pushes[0].operations as Operation[], ...pushes[1].operations as Operation[]]
            : pushes[0].operations as Operation[];
        expect(delivered.map(operation => operation.signature!.hash)).toStrictEqual(
            operations.map(operation => operation.signature!.hash),
        );
    });

    it('limits an ordered catch-up page by encoded operation bytes', async () => {
        const operations = await makeLargeAssetOperations(10, 55_000);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany(operations.map((operation, index) => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            syncOrder: index + 1,
            operation,
        })));
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        const request = { type: 'ordered_catchup_req', sessionId: 'byte-page' };

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(request)),
        ));
        let pushes = decodeWrites(pair).filter(message => message.type === 'ordered_catchup_push');
        const firstPage = pushes[0].operations as Operation[];
        const firstPageBytes = Buffer.byteLength(JSON.stringify(firstPage), 'utf8');
        expect(firstPage.length).toBeLessThan(operations.length);
        expect(firstPageBytes).toBeLessThanOrEqual(512 * 1024);
        expect(Buffer.byteLength(JSON.stringify([
            ...firstPage,
            operations[firstPage.length],
        ]), 'utf8')).toBeGreaterThan(512 * 1024);
        expect(pushes[0].hasMore).toBe(true);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({ ...request, after: pushes[0].cursor })),
        ));
        pushes = decodeWrites(pair).filter(message => message.type === 'ordered_catchup_push');
        expect(pushes[1].hasMore).toBe(false);
        expect([
            ...firstPage,
            ...pushes[1].operations as Operation[],
        ].map(operation => operation.signature!.hash)).toStrictEqual(
            operations.map(operation => operation.signature!.hash),
        );
    });

    it('persists deferred asset dependencies when a later ordered page supplies the controller', async () => {
        const [controller, asset, update, deletion] = await makeDependencyChain();
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 0, sourceReady: false },
                }),
            },
        });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'dependency-session'),
        );

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'dependency-session',
                cursor: { syncOrder: 1, id: asset.signature!.hash },
                hasMore: true,
                operations: [asset],
            })),
        ));
        await eventually(() => protocolNode.node.gatekeeperClient.processEvents.mock.calls.length >= 1);
        expect(await protocolNode.store.count()).toBe(0);
        expect(decodeWrites(pair).at(-1)).toMatchObject({
            type: 'ordered_catchup_req',
            sessionId: 'dependency-session',
            after: { syncOrder: 1, id: asset.signature!.hash },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'dependency-session',
                cursor: { syncOrder: 2, id: controller.signature!.hash },
                hasMore: true,
                operations: [controller],
            })),
        ));
        await eventually(() => protocolNode.node.gatekeeperClient.processEvents.mock.calls.length >= 2);
        await eventually(async () => (await protocolNode.store.count()) === 2);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'dependency-session',
                cursor: { syncOrder: 3, id: update.signature!.hash },
                hasMore: true,
                operations: [update],
            })),
        ));
        await eventually(async () => (await protocolNode.store.count()) === 3);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'dependency-session',
                cursor: { syncOrder: 4, id: deletion.signature!.hash },
                hasMore: false,
                operations: [deletion],
            })),
        ));
        await eventually(async () => (await protocolNode.store.count()) === 4);

        expect((await protocolNode.store.iterateSortedKeys({ limit: 10 })).map(row => row.id).sort()).toStrictEqual(
            [controller, asset, update, deletion].map(operation => operation.signature!.hash).sort(),
        );
    });

    it.each([
        ['equal', 2, 2],
        ['regressing', 2, 1],
        ['missing', 2, undefined],
    ])('closes an ordered catch-up session on a %s cursor', async (caseName, firstOrder, nextOrder) => {
        const operations = await makeOperations(2);
        const firstCursor = { syncOrder: firstOrder, id: operations[0].signature!.hash };
        const nextCursor = nextOrder === undefined
            ? undefined
            : {
                syncOrder: nextOrder,
                id: caseName === 'equal'
                    ? operations[0].signature!.hash
                    : operations[1].signature!.hash,
            };
        const nextOperation = caseName === 'equal' ? operations[0] : operations[1];
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'cursor-session'),
        );
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'cursor-session',
                cursor: firstCursor,
                hasMore: true,
                operations: [operations[0]],
            })),
        ));
        await eventually(async () => await protocolNode.store.has(operations[0].signature!.hash));
        const writesBefore = pair.transcript.length;
        const importsBefore = protocolNode.node.gatekeeperClient.importBatch.mock.calls.length;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ordered_catchup_push',
                sessionId: 'cursor-session',
                cursor: nextCursor,
                hasMore: true,
                operations: [nextOperation],
            })),
        ));
        await nextTurn();

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(pair.transcript).toHaveLength(writesBefore);
        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(importsBefore);
    });

    it('rejects unsupported ordered catch-up and finishes empty or unready requests', async () => {
        const request = {
            type: 'ordered_catchup_req',
            sessionId: 'server-session',
        } as any;
        const orderedCapabilities = compatibleCapabilities({
            ordered: { count: 0, sourceReady: false },
        });

        const unsupportedNode = await createNode();
        const unsupportedPeer = attachPeer(unsupportedNode, {});
        await unsupportedNode.node.run(
            () => unsupportedNode.node.mediator.__test.sendOrderedCatchupPage(unsupportedPeer.peerKey, request),
        );
        expect(unsupportedPeer.pair.transcript).toHaveLength(0);

        const emptyNode = await createNode();
        const emptyPeer = attachPeer(emptyNode, {
            overrides: { capabilities: orderedCapabilities },
        });
        await emptyNode.node.run(
            () => emptyNode.node.mediator.__test.sendOrderedCatchupPage(emptyPeer.peerKey, request),
        );
        expect(decodeWrites(emptyPeer.pair).at(-1)).toMatchObject({ type: 'ordered_catchup_done' });

        const [operation] = await makeOperations(1);
        const unorderedNode = await createNode();
        await unorderedNode.store.upsertMany([{
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        }]);
        const unorderedPeer = attachPeer(unorderedNode, {
            overrides: { capabilities: orderedCapabilities },
        });
        await unorderedNode.node.run(
            () => unorderedNode.node.mediator.__test.sendOrderedCatchupPage(unorderedPeer.peerKey, request),
        );
        expect(decodeWrites(unorderedPeer.pair).at(-1)).toMatchObject({ type: 'ordered_catchup_done' });
    });

    it('handles ordered catch-up push, done, stale sessions, and invalid cursors', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'client-session'),
        );

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ordered_catchup_push',
            sessionId: 'stale-session',
            cursor: { syncOrder: 1, id: operation.signature!.hash },
            hasMore: true,
            operations: [operation],
        }));
        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ordered_catchup_push',
            sessionId: 'client-session',
            cursor: { syncOrder: 1, id: operation.signature!.hash },
            hasMore: true,
            operations: [operation],
        }));
        await eventually(async () => await protocolNode.store.has(operation.signature!.hash));
        expect(decodeWrites(pair).at(-1)).toMatchObject({
            type: 'ordered_catchup_req',
            sessionId: 'client-session',
            after: { syncOrder: 1, id: operation.signature!.hash },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ordered_catchup_done',
            sessionId: 'stale-session',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'ordered_catchup', sessionId: 'client-session' });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ordered_catchup_push',
            sessionId: 'client-session',
            cursor: { syncOrder: -1, id: hash('a') },
            hasMore: false,
            operations: [],
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
    });
});
