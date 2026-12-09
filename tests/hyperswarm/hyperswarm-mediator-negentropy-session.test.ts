import { jest } from '@jest/globals';

import { encodeNegentropyFrame } from '../../services/mediators/hyperswarm/src/negentropy/protocol.ts';
import {
    buildNextHistoryPage,
    buildRoundCapSplitWindow,
} from '../../services/mediators/hyperswarm/src/negentropy/windows.ts';
import { mapOperationToSyncKey } from '../../services/mediators/hyperswarm/src/sync-mapping.ts';
import {
    type AttachedPeer,
    attachPeer,
    cleanupProtocolFixtures,
    compatibleCapabilities,
    createNode,
    createRemoteOpen,
    decodeWrites,
    deliverAuthorizedPush,
    encodeFramedMessage,
    makeLegacyUpdateWithoutPrevid,
    makeOperations,
    mockTerminalResponder,
    nativeFrame,
    reconciliationWindow,
    replaceWithOrderedSession,
    wireWindow,
} from './hyperswarm-mediator-protocol-fixtures.ts';

describe('hyperswarm mediator Negentropy session protocol', () => {
    afterEach(cleanupProtocolFixtures);

    it('starts eligible periodic repair without requiring a timer loop', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                syncStarted: true,
                lastNegentropyAttemptAt: 0,
                negentropySynced: false,
            },
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey, 'periodic'),
        );

        expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual(expect.objectContaining({ mode: 'negentropy' }));
    });

    it('uses Negentropy for a one-window gap between mature stores', async () => {
        const protocolNode = await createNode({
            maxRecords: 25_000,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 275_000, sourceReady: true },
                }),
            },
        });
        jest.spyOn(protocolNode.store, 'count').mockResolvedValue(250_000);
        jest.spyOn(protocolNode.store, 'countOrdered').mockResolvedValue(250_000);

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );

        const messages = decodeWrites(pair);
        expect(messages.filter(message => message.type === 'ordered_catchup_req')).toHaveLength(0);
        expect(messages.filter(message => message.type === 'neg_open')).toHaveLength(1);
    });

    it('serializes peer sync decisions while a store count is pending', async () => {
        const protocolNode = await createNode({
            maxRecords: 4,
        });
        const firstPeer = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 5, sourceReady: true },
                }),
            },
        });
        const secondPeer = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 5, sourceReady: true },
                }),
            },
        });
        const originalCount = protocolNode.store.count.bind(protocolNode.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        const count = jest.spyOn(protocolNode.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return originalCount();
        });

        const firstStart = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(firstPeer.peerKey),
        );

        try {
            await countStarted;
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(secondPeer.peerKey),
            );
            expect(count).toHaveBeenCalledTimes(1);
            expect(decodeWrites(firstPeer.pair)).toHaveLength(0);
            expect(decodeWrites(secondPeer.pair)).toHaveLength(0);

            releaseCount();
            await firstStart;

            expect(decodeWrites(firstPeer.pair).filter(
                message => message.type === 'ordered_catchup_req',
            )).toHaveLength(1);
            expect(decodeWrites(secondPeer.pair)).toHaveLength(0);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(firstPeer.peerKey)?.activeSession,
            )).toEqual(expect.objectContaining({ mode: 'ordered_catchup' }));
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(secondPeer.peerKey),
            )).toMatchObject({
                syncStarted: false,
                activeSession: null,
            });
        }
        finally {
            releaseCount();
            await firstStart.catch(() => undefined);
        }
    });

    it('does not restart Negentropy when an older store count resumes after completion', async () => {
        const remoteOpen = await createRemoteOpen();
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const count = protocolNode.store.count.bind(protocolNode.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(protocolNode.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return count();
        });
        mockTerminalResponder(protocolNode);
        const createEngine = jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot');

        const staleStart = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        try {
            await countStarted;
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, remoteOpen));
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                type: 'neg_close', continuation: null,
                sessionId: remoteOpen.sessionId,
                windowSeq: remoteOpen.windowSeq,
                outcome: 'complete',
            }));
            const engineCount = createEngine.mock.calls.length;
            releaseCount();
            await staleStart;

            expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(0);
            expect(createEngine).toHaveBeenCalledTimes(engineCount);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
            )).toMatchObject({ activeSession: null });
        }
        finally {
            releaseCount();
            await staleStart.catch(() => undefined);
        }
    });

    it('does not replace an ordered session when an older store count resumes', async () => {
        const protocolNode = await createNode({
            maxRecords: 4,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 5, sourceReady: true },
                }),
            },
        });
        const count = protocolNode.store.count.bind(protocolNode.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(protocolNode.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return count();
        });
        const staleStart = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        try {
            await countStarted;
            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                    peerKey,
                    'replacement-session',
                ),
            );
            releaseCount();
            await staleStart;

            expect(decodeWrites(pair).filter(message => message.type === 'ordered_catchup_req')).toHaveLength(0);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toEqual({ mode: 'ordered_catchup', sessionId: 'replacement-session' });
        }
        finally {
            releaseCount();
            await staleStart.catch(() => undefined);
        }
    });

    it('does not start ordered catch-up when an older store count resumes after completion', async () => {
        const remoteOpenFixture = await createRemoteOpen();
        const remoteOpen: Record<string, unknown> = {
            ...remoteOpenFixture,
            window: { ...(remoteOpenFixture.window as object), limit: 4 },
        };
        const protocolNode = await createNode({
            maxRecords: 4,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 5, sourceReady: true },
                }),
            },
        });
        const count = protocolNode.store.count.bind(protocolNode.store);
        let markCountStarted!: () => void;
        const countStarted = new Promise<void>(resolve => {
            markCountStarted = resolve;
        });
        let releaseCount!: () => void;
        const countBlocked = new Promise<void>(resolve => {
            releaseCount = resolve;
        });
        jest.spyOn(protocolNode.store, 'count').mockImplementationOnce(async () => {
            markCountStarted();
            await countBlocked;
            return count();
        });
        mockTerminalResponder(protocolNode);

        const staleStart = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        try {
            await countStarted;
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, remoteOpen));
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                type: 'neg_close', continuation: null,
                sessionId: remoteOpen.sessionId,
                windowSeq: remoteOpen.windowSeq,
                outcome: 'complete',
            }));
            releaseCount();
            await staleStart;

            expect(decodeWrites(pair).filter(message => message.type === 'ordered_catchup_req')).toHaveLength(0);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
            )).toMatchObject({ activeSession: null });
        }
        finally {
            releaseCount();
            await staleStart.catch(() => undefined);
        }
    });

    it('starts periodic Negentropy after an expected catch-up request expires', async () => {
        const operations = await makeOperations(5);
        const remoteOpen = await createRemoteOpen();
        const protocolNode = await createNode({
            keyByte: 0x11,
            maxRecords: 4,
        });
        await protocolNode.store.upsertMany(operations.map((operation, index) => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            syncOrder: index + 1,
            operation,
        })));
        const { peerKey, pair } = attachPeer(protocolNode, {
            peerKeyByte: 0x22,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 1, sourceReady: true },
                }),
            },
        });
        const createEngine = jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot');
        const now = Date.now();
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
        let expiredState: Record<string, unknown> | null = null;

        try {
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
            );
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey, 'periodic'),
            );
            expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);

            const pendingState = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
            );
            const pendingUntil = pendingState?.orderedCatchupServerPendingUntil;
            expect(pendingState).toMatchObject({
                orderedCatchupServerPendingReason: 'cold_start',
                orderedCatchupServerPendingGap: 4,
            });
            expect(typeof pendingUntil).toBe('number');
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify(remoteOpen)),
            ));
            expect(decodeWrites(pair)).toEqual([
                expect.objectContaining({
                    type: 'neg_close',
                    sessionId: remoteOpen.sessionId,
                    windowSeq: remoteOpen.windowSeq,
                    outcome: 'busy',
                }),
            ]);
            expect(createEngine).not.toHaveBeenCalled();
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toBeNull();

            nowSpy.mockReturnValue((pendingUntil as number) + 1);
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey, 'periodic'),
            );
            expiredState = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
            );
        }
        finally {
            nowSpy.mockRestore();
        }

        expect(pair.transcript.filter(entry => entry.messageType === 'neg_open')).toHaveLength(1);
        expect(expiredState).toMatchObject({
            orderedCatchupServerPendingUntil: 0,
            orderedCatchupServerPendingReason: null,
            orderedCatchupServerPendingGap: 0,
            activeSession: { mode: 'negentropy' },
        });
    });

    it('closes a session when a one-record window reaches its round limit', async () => {
        const protocolNode = await createNode({ maxRecords: 1, maxRounds: 1 });
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('continue'),
                haveIds: [],
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode, {});

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open') as any;
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 1,
            frame: encodeNegentropyFrame(nativeFrame('first-round')),
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 2,
            frame: encodeNegentropyFrame(nativeFrame('second-round')),
        }));

        expect(decodeWrites(pair).filter(message => message.type === 'neg_close').at(-1)).toMatchObject({
            outcome: 'round_limit',
        });
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('closes without a continuation when a remote round cap cannot split the window', async () => {
        const protocolNode = await createNode({ maxRecords: 1 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'neg_close', continuation: null,
                sessionId: open.sessionId,
                windowSeq: open.windowSeq,
                outcome: 'round_limit',
            })),
        ));

        expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('waits for the initiator close after responder-side terminal completion', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const getByIds = jest.spyOn(protocolNode.store, 'getByIds');
        mockTerminalResponder(protocolNode);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(open)),
        ));

        expect(pair.transcript).toHaveLength(0);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'neg_close', continuation: null,
                sessionId: open.sessionId,
                windowSeq: open.windowSeq,
                round: 1,
                outcome: 'complete',
            })),
        ));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
        expect(getByIds).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsStarted: 1,
                sessionsCompleted: 1,
                sessionsFailed: 0,
            },
        });
    });

    it('accepts completion after the responder sends its final reconciliation frame', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('continue'),
                haveIds: [],
                needIds: [],
            });
            return engine;
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));

        expect(pair.connectionA.destroyed).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: { sessionsCompleted: 1, sessionsFailed: 0 },
            transport: { protocolViolationCooldowns: 0 },
        });
    });

    it('rejects a continuation that abandons an unfinished responder window', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('continue'),
                haveIds: [],
                needIds: [],
            });
            return engine;
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        const continuationWindow = {
            ...reconciliationWindow(open),
            order: 1,
        };
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            windowSeq: continuationWindow.order,
            round: 1,
            window: wireWindow(continuationWindow),
            previousContinuation: null,
        }));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it.each([
        ['rejects a served-operation continuation below the uncapped window record limit', 16, true],
        ['accepts a served-operation continuation at the uncapped window record limit', 1, false],
    ])('%s', async (
        _case,
        maxRecords,
        rejected,
    ) => {
        const [operation] = await makeOperations(1);
        const remoteOpen = await createRemoteOpen();
        const open: Record<string, unknown> = {
            ...remoteOpen,
            window: {
                ...(remoteOpen.window as Record<string, unknown>),
                limit: maxRecords,
            },
        };
        const protocolNode = await createNode({ keyByte: 0x33, maxRecords });
        await protocolNode.store.upsertMany([{
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        }]);
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('continue'),
                haveIds: [],
                needIds: [],
            });
            return engine;
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: 0,
            ids: [operation.signature!.hash],
        }));
        const push = decodeWrites(pair).find(message => message.type === 'ops_push')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: push.page,
        }));

        const continuationWindow = buildNextHistoryPage(
            reconciliationWindow(open),
            {
                ts: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                id: operation.signature!.hash,
            },
            1,
        );
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            windowSeq: continuationWindow.order,
            round: 1,
            window: wireWindow(continuationWindow),
            previousContinuation: null,
        }));

        expect(pair.connectionA.destroyed).toBe(rejected);
        const connectionState = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        );
        if (rejected) {
            expect(connectionState).toBeNull();
        }
        else {
            expect(connectionState?.activeSession).toEqual({
                mode: 'negentropy',
                sessionId: open.sessionId,
            });
        }
    });

    it.each([
        ['fewer than the window record limit', 1],
        ['the complete window record limit', 2],
    ])('rejects a later capped continuation authorized only by %s', async (_case, requestCount) => {
        const [operationA, operationB, , operationD, operationE] = await makeOperations(5);
        const remoteCursor = {
            ts: Math.floor(Date.parse(operationB.signature!.signed) / 1000),
            id: operationB.signature!.hash,
        };
        const requested = [operationD, operationE].slice(0, requestCount);
        const requestedCursor = {
            ts: Math.floor(Date.parse(requested.at(-1)!.signature!.signed) / 1000),
            id: requested.at(-1)!.signature!.hash,
        };
        const remoteOpen = await createRemoteOpen();
        const open: Record<string, unknown> = {
            ...remoteOpen,
            window: {
                ...(remoteOpen.window as Record<string, unknown>),
                limit: 2,
            },
        };
        const protocolNode = await createNode({ keyByte: 0x33, maxRecords: 2 });
        await protocolNode.store.upsertMany([operationA, operationD, operationE].map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementation(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile')
                .mockResolvedValueOnce({
                    nextMsg: nativeFrame('continue'),
                    haveIds: [],
                    needIds: [],
                })
                .mockResolvedValueOnce({
                    nextMsg: null,
                    haveIds: [],
                    needIds: [],
                });
            return engine;
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: 0,
            ids: requested.map(operation => operation.signature!.hash),
        }));
        const push = decodeWrites(pair).find(message => message.type === 'ops_push')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: push.page,
        }));
        const response = decodeWrites(pair).find(message => message.type === 'neg_msg')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg',
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: response.round,
            frame: encodeNegentropyFrame(nativeFrame('complete-window')),
            continuation: remoteCursor,
        }));

        const continuationWindow = buildNextHistoryPage(
            reconciliationWindow(open),
            requestedCursor,
            1,
        );
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            windowSeq: continuationWindow.order,
            round: Number(response.round) + 1,
            window: wireWindow(continuationWindow),
            previousContinuation: remoteCursor,
        }));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects a round-cap split before the responder reaches its round cap', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('continue'),
                haveIds: [],
                needIds: [],
            });
            return engine;
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        const splitWindow = buildRoundCapSplitWindow(reconciliationWindow(open))!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            windowSeq: splitWindow.order,
            round: 1,
            window: wireWindow(splitWindow),
            previousContinuation: null,
        }));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('accepts the matching split after the responder reaches its round cap', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33, maxRounds: 1 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        let window = 0;
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementation(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce(window++ === 0
                ? { nextMsg: nativeFrame('continue'), haveIds: [], needIds: [] }
                : { nextMsg: null, haveIds: [], needIds: [] });
            return engine;
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 1,
            frame: encodeNegentropyFrame(nativeFrame('round-cap')),
        }));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'round_limit',
        }));

        const splitWindow = buildRoundCapSplitWindow(reconciliationWindow(open))!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            windowSeq: splitWindow.order,
            round: 1,
            window: wireWindow(splitWindow),
            previousContinuation: null,
        }));

        expect(pair.connectionA.destroyed).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });
    });

    it('rejects an arbitrary continuation after a responder window completes', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        const continuationWindow = {
            ...reconciliationWindow(open),
            order: 1,
        };
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            windowSeq: continuationWindow.order,
            round: 1,
            window: wireWindow(continuationWindow),
            previousContinuation: null,
        }));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('accepts remote completion after terminally indexing a pre-v0.5 update without previd', async () => {
        const operation = await makeLegacyUpdateWithoutPrevid();
        const operationId = operation.signature!.hash;
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 1,
            processed: 0,
            rejected: 0,
            total: 1,
            rejectedIndices: [],
        });
        protocolNode.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            added: 0,
            merged: 0,
            rejected: 0,
            pending: 1,
            acceptedHashes: [],
            acceptedEvents: [],
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));

        expect((await protocolNode.store.getByIds([operationId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect(pair.connectionA.destroyed).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsCompleted: 1,
                sessionsFailed: 0,
            },
        });
    });

    it('retains a terminal structural rejection across responder continuation windows', async () => {
        const [rejectedOperation] = await makeOperations(1);
        const fillerOperations = await makeOperations(2);
        const rejectedId = rejectedOperation.signature!.hash;
        const remoteOpenFixture = await createRemoteOpen();
        const open: Record<string, unknown> = {
            ...remoteOpenFixture,
            window: { ...(remoteOpenFixture.window as object), limit: 1 },
        };
        const protocolNode = await createNode({ keyByte: 0x33, maxRecords: 1 });
        const fillerRecords = fillerOperations.map(operation => {
            const mapped = mapOperationToSyncKey(operation);
            if (!mapped.ok) {
                throw new Error(mapped.reason);
            }
            return {
                id: mapped.value.idHex,
                signedTs: mapped.value.ts,
                operation,
            };
        }).sort((a, b) => a.signedTs - b.signedTs || a.id.localeCompare(b.id));
        await protocolNode.store.upsertMany(fillerRecords);
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const getByIds = jest.spyOn(protocolNode.store, 'getByIds');
        mockTerminalResponder(protocolNode);
        protocolNode.node.gatekeeperClient.importBatch.mockImplementationOnce(async events => ({
            queued: 0,
            processed: 0,
            rejected: events.length,
            total: 0,
            rejectedIndices: events.map((_, index) => index),
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [rejectedOperation]);

        const continuationWindow = {
            ...(open.window as Record<string, unknown>),
            after: {
                ts: fillerRecords[0].signedTs,
                id: fillerRecords[0].id,
            },
        };
        const continuation = {
            ...open,
            windowSeq: 1,
            round: 1,
            window: continuationWindow,
            previousContinuation: null,
        };
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerKey, continuation),
        );
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: continuation.windowSeq,
            outcome: 'complete',
        }));

        expect(getByIds.mock.calls.filter(([ids]) => ids.includes(rejectedId))).toHaveLength(2);
        expect((await protocolNode.store.getByIds([rejectedId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
        expect(pair.connectionA.destroyed).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsStarted: 1,
                sessionsCompleted: 1,
                sessionsFailed: 0,
            },
        });
    });

    it('accepts remote completion after an unresolved responder operation is backfilled', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);
        protocolNode.node.gatekeeperClient.importBatch.mockImplementationOnce(async events => ({
            queued: events.length,
            processed: 0,
            rejected: 0,
            total: events.length,
            rejectedIndices: [],
        }));
        protocolNode.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            added: 0,
            merged: 0,
            rejected: 1,
            pending: 0,
            acceptedHashes: [],
            acceptedEvents: [],
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);
        await protocolNode.store.upsertMany([{
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        }]);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsStarted: 1,
                sessionsCompleted: 1,
                sessionsFailed: 0,
            },
        });
    });

    it('fails a responder session without acknowledging a retryable push', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);
        protocolNode.node.gatekeeperClient.importBatch.mockRejectedValueOnce(new Error('temporary import failure'));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);

        expect(await protocolNode.store.has(operation.signature!.hash)).toBe(false);
        expect(decodeWrites(pair).some(message => message.type === 'ops_ack')).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsCompleted: 0,
                sessionsFailed: 1,
            },
        });
    });

    it('does not let a delayed responder completion audit close a replacement session', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const initialPeer = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);
        protocolNode.node.gatekeeperClient.importBatch.mockImplementationOnce(async events => ({
            queued: events.length,
            processed: 0,
            rejected: 0,
            total: events.length,
            rejectedIndices: [],
        }));
        protocolNode.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            added: 0,
            merged: 0,
            rejected: 1,
            pending: 0,
            acceptedHashes: [],
            acceptedEvents: [],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(initialPeer.peerKey, open),
        );
        await deliverAuthorizedPush(protocolNode, initialPeer.peerKey, initialPeer.pair, open, [operation]);

        const getByIds = protocolNode.store.getByIds.bind(protocolNode.store);
        let noteLookupStarted!: () => void;
        const lookupStarted = new Promise<void>(resolve => {
            noteLookupStarted = resolve;
        });
        let releaseLookup!: () => void;
        const lookupBlocked = new Promise<void>(resolve => {
            releaseLookup = resolve;
        });
        jest.spyOn(protocolNode.store, 'getByIds').mockImplementation(async ids => {
            noteLookupStarted();
            await lookupBlocked;
            return getByIds(ids);
        });

        const closing = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(initialPeer.peerKey, {
                type: 'neg_close', continuation: null,
                sessionId: open.sessionId,
                windowSeq: open.windowSeq,
                outcome: 'complete',
            }),
        );
        let replacement: AttachedPeer | null = null;
        try {
            await lookupStarted;
            replacement = replaceWithOrderedSession(protocolNode, initialPeer.peerKey);
            releaseLookup();
            await closing;
        }
        finally {
            releaseLookup();
            await closing.catch(() => undefined);
        }

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(initialPeer.peerKey)?.activeSession,
        )).toEqual({
            mode: 'ordered_catchup',
            sessionId: 'replacement-session',
        });
        expect(replacement).not.toBeNull();
    });

});
