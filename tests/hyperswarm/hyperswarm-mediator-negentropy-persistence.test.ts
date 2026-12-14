import CipherNode from '@mdip/cipher/node';
import type { Operation } from '@mdip/gatekeeper/types';
import { jest } from '@jest/globals';

import {
    decodeNegentropyFrame,
    encodeNegentropyFrame,
} from '../../services/mediators/hyperswarm/src/negentropy/protocol.ts';
import {
    buildInitialHistoryWindow,
    buildNextHistoryPage,
} from '../../services/mediators/hyperswarm/src/negentropy/windows.ts';
import { MDIP_EPOCH_SECONDS } from '../../services/mediators/hyperswarm/src/sync-mapping.ts';
import { decodeFramedMessages } from '../../services/mediators/hyperswarm/src/transport-framing.ts';
import {
    type AttachedPeer,
    attachPeer,
    cleanupProtocolFixtures,
    createNode,
    createRemoteOpen,
    decodeWrites,
    deliverAuthorizedPush,
    encodeFramedMessage,
    eventually,
    expectFailedNegentropySessionCanRetry,
    makeDependencyChain,
    makeLegacyUpdateWithoutPrevid,
    makeModernUpdateWithMissingPredecessor,
    makeOperations,
    makeStructurallyRejectedOperation,
    mockTerminalResponder,
    nativeFrame,
    requestedOpsPush,
    wireWindow,
} from './hyperswarm-mediator-protocol-fixtures.ts';

describe('hyperswarm mediator Negentropy persistence protocol', () => {
    afterEach(cleanupProtocolFixtures);

    it('keeps rejected push lookups linear', async () => {
        const cipher = new CipherNode();
        const operations = Array.from({ length: 1_001 }, (_, index) => {
            const unsigned = {
                type: 'create' as const,
                created: '2026-01-01T00:00:00.000Z',
                mdip: { version: 1, type: 'agent' as const, registry: 'hyperswarm' },
                data: index,
            };
            return {
                ...unsigned,
                signature: {
                    hash: cipher.hashJSON(unsigned),
                    signed: '2026-01-01T00:00:00.000Z',
                    value: 'signature',
                },
            } as Operation;
        });
        const requestedIds = operations.map(operation => operation.signature!.hash);
        const protocolNode = await createNode({ maxRecords: requestedIds.length });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: requestedIds,
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockImplementation(async events => ({
            queued: 0,
            processed: 0,
            rejected: events.length,
            total: 0,
            rejectedIndices: events.map((_, index) => index),
        }));
        const getByIds = protocolNode.store.getByIds.bind(protocolNode.store);
        const lookupSizes: number[] = [];
        jest.spyOn(protocolNode.store, 'getByIds').mockImplementation(async ids => {
            lookupSizes.push(ids.length);
            return getByIds(ids);
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('persistence-confirmation')),
        }));

        let offset = 0;
        while (offset < operations.length) {
            const request = decodeWrites(pair).filter(message => message.type === 'ops_req').at(-1)!;
            const requested = request.ids as string[];
            for (let page = 0; page * 300 < requested.length; page += 1) {
                const count = Math.min(300, requested.length - (page * 300));
                const data = operations.slice(offset, offset + count);
                offset += count;
                await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                    ...requestedOpsPush(pair, data),
                    transferId: request.transferId,
                    page,
                    hasMore: ((page + 1) * 300) < requested.length,
                }));
            }
        }

        expect(lookupSizes.length).toBeGreaterThan(0);
        expect(Math.max(...lookupSizes)).toBeLessThanOrEqual(300);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });
        expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(2);
        expect(decodeWrites(pair).some(message => (
            message.type === 'neg_close' && message.outcome === 'complete'
        ))).toBe(false);
    });

    it('persists terminal Gatekeeper rejects after accepted history and completes the session', async () => {
        const [acceptedOperation, rejectedOperation] = await makeOperations(2);
        const acceptedId = acceptedOperation.signature!.hash;
        const rejectedId = rejectedOperation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [acceptedId, rejectedId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 2,
            processed: 0,
            rejected: 0,
            total: 2,
            rejectedIndices: [],
        });
        protocolNode.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            added: 1,
            merged: 0,
            rejected: 1,
            pending: 0,
            acceptedHashes: [acceptedId],
            acceptedEvents: [],
            rejectedOperations: [rejectedOperation],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('terminal-reject')),
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [acceptedOperation, rejectedOperation]),
        ));

        const records = await protocolNode.store.getByIds([acceptedId, rejectedId]);
        expect(records).toHaveLength(2);
        expect(records.find(record => record.id === acceptedId)?.syncOrder).toBeUndefined();
        expect(records.find(record => record.id === rejectedId)?.syncOrder).toBe(Number.MAX_SAFE_INTEGER);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('terminally indexes an unresolved pre-v0.5 update without previd at final completion', async () => {
        const operation = await makeLegacyUpdateWithoutPrevid();
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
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

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('legacy-without-previd')),
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operation]),
        ));

        expect((await protocolNode.store.getByIds([operationId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));
    });

    it('completes when terminal work finds an unresolved operation already stored normally', async () => {
        const operation = await makeLegacyUpdateWithoutPrevid();
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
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
        const getByIds = protocolNode.store.getByIds.bind(protocolNode.store);
        let operationLookups = 0;
        jest.spyOn(protocolNode.store, 'getByIds').mockImplementation(async ids => {
            if (ids.includes(operationId) && ++operationLookups === 2) {
                await protocolNode.store.upsertMany([{
                    id: operationId,
                    signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                    operation,
                }]);
                return [];
            }
            return getByIds(ids);
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('normally-stored-terminal-candidate')),
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operation]),
        ));

        expect(operationLookups).toBe(3);
        expect((await getByIds([operationId]))[0].syncOrder).toBeUndefined();
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('leaves a modern update with an unknown predecessor unresolved', async () => {
        const operation = await makeModernUpdateWithMissingPredecessor();
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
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

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('modern-missing-predecessor')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);

        expect(await protocolNode.store.has(operationId)).toBe(false);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
    });

    it('fails a session before retained unresolved operation bytes exceed the limit', async () => {
        const cipher = new CipherNode();
        const operations = Array.from({ length: 5 }, (_, index) => {
            const created = new Date(Date.parse('2026-01-01T00:00:00.000Z') + index).toISOString();
            const unsigned: Operation = {
                type: 'create',
                created,
                mdip: {
                    version: 1,
                    type: 'asset',
                    registry: 'hyperswarm',
                },
                data: `${index}:${'x'.repeat(430 * 1024)}`,
            };
            return {
                ...unsigned,
                signature: {
                    signed: created,
                    hash: cipher.hashJSON(unsigned),
                    value: 'test-signature',
                },
            } as Operation;
        });
        const ids = operations.map(operation => operation.signature!.hash);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: ids,
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockImplementation(async events => ({
            queued: events.length,
            processed: 0,
            rejected: 0,
            total: events.length,
            rejectedIndices: [],
        }));
        protocolNode.node.gatekeeperClient.processEvents.mockImplementation(async () => ({
            added: 0,
            merged: 0,
            rejected: 0,
            pending: 1,
            acceptedHashes: [],
            acceptedEvents: [],
        }));

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('large-unresolved-operations')),
        }));

        for (const [page, operation] of operations.entries()) {
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
                peerKey,
                requestedOpsPush(pair, [operation], {
                    page,
                    hasMore: page < operations.length - 1,
                }),
            ));
        }

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(4);
    });

    it('fails a session before retaining more than 1,000 unresolved operations', async () => {
        const cipher = new CipherNode();
        const operations = Array.from({ length: 1_001 }, (_, index) => {
            const created = new Date(Date.parse('2026-01-01T00:00:00.000Z') + index).toISOString();
            const unsigned: Operation = {
                type: 'create',
                created,
                mdip: {
                    version: 1,
                    type: 'asset',
                    registry: 'hyperswarm',
                },
                data: index,
            };
            const operation: Operation = {
                ...unsigned,
                signature: {
                    signed: created,
                    hash: cipher.hashJSON(unsigned),
                    value: 'test-signature',
                },
            };
            return operation;
        });
        const ids = operations.map(operation => operation.signature!.hash);
        const protocolNode = await createNode({ maxRecords: operations.length });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: ids,
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockImplementation(async events => ({
            queued: events.length,
            processed: 0,
            rejected: 0,
            total: events.length,
            rejectedIndices: [],
        }));
        protocolNode.node.gatekeeperClient.processEvents.mockImplementation(async () => ({
            added: 0,
            merged: 0,
            rejected: 0,
            pending: 1,
            acceptedHashes: [],
            acceptedEvents: [],
        }));

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('many-unresolved-operations')),
        }));

        for (let offset = 0, page = 0; offset < 1_000; offset += 300, page += 1) {
            const data = operations.slice(offset, Math.min(offset + 300, 1_000));
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
                peerKey,
                requestedOpsPush(pair, data, {
                    page,
                    hasMore: offset + data.length < 1_000,
                }),
            ));
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operations[1_000]]),
        ));

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(4);
    });

    it('closes a Negentropy session as incomplete after Gatekeeper backpressure', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 0,
            processed: 0,
            rejected: 0,
            total: 0,
            rejectedIndices: [],
            processedIndices: [],
            capacityDeferred: 1,
            capacityDeferredIndices: [0],
        });
        const processEvents = protocolNode.node.gatekeeperClient.processEvents;

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('capacity-backpressure')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);

        expect(processEvents).toHaveBeenCalledTimes(1);
        expect(await protocolNode.store.has(operationId)).toBe(false);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'ops_ack',
            page: 0,
            incomplete: true,
        }));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('does not split an incomplete window after a remote round cap', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('next-frame'),
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 0,
            processed: 0,
            rejected: 0,
            total: 0,
            rejectedIndices: [],
            processedIndices: [],
            capacityDeferred: 1,
            capacityDeferredIndices: [0],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('capacity-before-round-cap')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'round_limit',
        }));

        expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(1);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('does not split an incomplete window after reaching the local round cap', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode({ maxRounds: 1 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: nativeFrame('next-frame'),
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 0,
            processed: 0,
            rejected: 0,
            total: 0,
            rejectedIndices: [],
            processedIndices: [],
            capacityDeferred: 1,
            capacityDeferredIndices: [0],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('capacity-before-local-round-cap')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 2,
            frame: encodeNegentropyFrame(nativeFrame('local-round-cap')),
        }));

        expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(1);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('does not accept remote completion after responder-side Gatekeeper backpressure', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 0,
            processed: 0,
            rejected: 0,
            total: 0,
            rejectedIndices: [],
            processedIndices: [],
            capacityDeferred: 1,
            capacityDeferredIndices: [0],
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'ops_ack',
            incomplete: true,
        }));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            negentropy: {
                sessionsCompleted: 0,
                sessionsFailed: 0,
            },
        });
    });

    it('closes a backpressured Negentropy session when its close message cannot be sent', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 0,
            processed: 0,
            rejected: 0,
            total: 0,
            rejectedIndices: [],
            processedIndices: [],
            capacityDeferred: 1,
            capacityDeferredIndices: [0],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('capacity-backpressure-send-failure')),
        }));
        jest.spyOn(pair.connectionA, 'write').mockImplementation(() => {
            throw new Error('write failed');
        });
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('uses a previously deferred operation rejected by a later batch as a terminal fork root', async () => {
        const [trigger, , root, child] = await makeDependencyChain();
        const rootId = root.signature!.hash;
        const childId = child.signature!.hash;
        const triggerId = trigger.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [rootId, childId, triggerId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch
            .mockResolvedValueOnce({
                queued: 2,
                processed: 0,
                rejected: 0,
                total: 2,
                rejectedIndices: [],
            })
            .mockResolvedValueOnce({
                queued: 1,
                processed: 0,
                rejected: 0,
                total: 1,
                rejectedIndices: [],
            });
        protocolNode.node.gatekeeperClient.processEvents
            .mockResolvedValueOnce({
                added: 0,
                merged: 0,
                rejected: 0,
                pending: 2,
                acceptedHashes: [],
                acceptedEvents: [],
            })
            .mockResolvedValueOnce({
                added: 1,
                merged: 0,
                rejected: 1,
                pending: 1,
                acceptedHashes: [triggerId],
                acceptedEvents: [],
                rejectedOperations: [root],
            });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('delayed-terminal-root')),
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...requestedOpsPush(pair, [root, child]),
            hasMore: true,
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...requestedOpsPush(pair, [trigger]),
            page: 1,
        }));

        expect((await protocolNode.store.getByIds([rootId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect((await protocolNode.store.getByIds([childId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect(await protocolNode.store.has(triggerId)).toBe(true);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));
    });

    it.each([
        ['deferred', { added: 0, merged: 0, rejected: 0, pending: 1 }],
        ['processed but unproven', { added: 0, merged: 0, rejected: 0, pending: 0 }],
        ['legacy rejection count without operations', { added: 0, merged: 0, rejected: 1, pending: 0 }],
    ])('does not persist %s operations as terminal rejects', async (_case, processResult) => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operationId],
            });
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockResolvedValueOnce({
            queued: 1,
            processed: 0,
            rejected: 0,
            total: 1,
            rejectedIndices: [],
        });
        protocolNode.node.gatekeeperClient.processEvents.mockResolvedValueOnce({
            ...processResult,
            acceptedHashes: [],
            acceptedEvents: [],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('non-terminal-reject')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);

        expect(await protocolNode.store.has(operationId)).toBe(false);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
    });

    it('terminally indexes a structurally rejected operation and completes the final window', async () => {
        const rejectedOperation = makeStructurallyRejectedOperation();
        const rejectedId = rejectedOperation.signature!.hash;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [rejectedId],
            });
            return engine;
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('rejected-final-window')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [rejectedOperation]);

        expect((await protocolNode.store.getByIds([rejectedId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'complete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('does not let a structural reject reserve a mismatched operation ID', async () => {
        const [legitimateOperation] = await makeOperations(1);
        const legitimateId = legitimateOperation.signature!.hash;
        const malformedOperation = { ...legitimateOperation };
        delete malformedOperation.publicJwk;
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [legitimateId],
            });
            return engine;
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('mismatched-operation-id')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [malformedOperation]);

        expect(await protocolNode.store.has(legitimateId)).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
        expect(decodeWrites(pair)).not.toContainEqual(expect.objectContaining({ type: 'neg_close' }));
        expect(await protocolNode.node.gatekeeper.getDIDs()).toHaveLength(0);
    });

    it('advances past a terminal structural rejection across capped windows', async () => {
        const [localA, localB, rejectedOperation] = await makeOperations(3);
        const rejectedId = rejectedOperation.signature!.hash;
        const protocolNode = await createNode({ maxRecords: 1 });
        await protocolNode.store.upsertMany([localA, localB].map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        const outcomes = [
            { nextMsg: null, haveIds: [], needIds: [rejectedId] },
            { nextMsg: null, haveIds: [], needIds: [] },
            { nextMsg: null, haveIds: [], needIds: [] },
        ];
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementation(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce(outcomes.shift()!);
            return engine;
        });
        protocolNode.node.gatekeeperClient.importBatch.mockImplementationOnce(async events => ({
            queued: 0,
            processed: 0,
            rejected: events.length,
            total: 0,
            rejectedIndices: events.map((_, index) => index),
        }));

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const firstOpen = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!firstOpen) {
            throw new Error('expected first neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: firstOpen.sessionId,
            windowSeq: firstOpen.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('rejected-capped-window')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, firstOpen, [rejectedOperation]);

        const opens = decodeWrites(pair).filter(message => message.type === 'neg_open');
        expect(opens).toHaveLength(2);
        expect(opens[1]).toMatchObject({
            sessionId: firstOpen.sessionId,
            windowSeq: 1,
            window: { after: expect.any(Object) },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: opens[1].sessionId,
            windowSeq: opens[1].windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('second-capped-window')),
        }));

        const finalOpen = decodeWrites(pair).filter(message => message.type === 'neg_open')[2];
        expect(finalOpen).toMatchObject({
            sessionId: firstOpen.sessionId,
            windowSeq: 2,
            window: { after: expect.any(Object) },
        });
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: finalOpen.sessionId,
            windowSeq: finalOpen.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('final-window-after-terminal-reject')),
        }));

        expect((await protocolNode.store.getByIds([rejectedId]))[0].syncOrder)
            .toBe(Number.MAX_SAFE_INTEGER);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            sessionId: firstOpen.sessionId,
            windowSeq: finalOpen.windowSeq,
            outcome: 'complete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('reuses capped history windows but always rebuilds the dynamic tail', async () => {
        const operations = await makeOperations(13);
        const protocolNode = await createNode({ maxRecords: 2 });
        await protocolNode.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const buildSnapshot = jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow');
        mockTerminalResponder(protocolNode);

        const completeSession = async ({ peerKey, pair }: AttachedPeer): Promise<number> => {
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
            );

            let completedWindows = 0;
            while (protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )) {
                const open = decodeWrites(pair)
                    .filter(message => message.type === 'neg_open')[completedWindows];
                if (!open) {
                    throw new Error('expected next negentropy window');
                }
                completedWindows += 1;
                await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                    type: 'neg_msg', continuation: null,
                    sessionId: open.sessionId,
                    windowSeq: open.windowSeq,
                    frame: encodeNegentropyFrame(nativeFrame(`complete-window-${completedWindows}`)),
                }));
            }
            return completedWindows;
        };

        const firstPeer = attachPeer(protocolNode);
        expect(await completeSession(firstPeer)).toBe(7);
        expect(buildSnapshot).toHaveBeenCalledTimes(7);

        protocolNode.node.run(() => protocolNode.node.mediator.__test.disconnectPeer(firstPeer.peerKey));
        const secondPeer = attachPeer(protocolNode);
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
        try {
            expect(await completeSession(secondPeer)).toBe(7);
        }
        finally {
            nowSpy.mockRestore();
        }
        expect(buildSnapshot).toHaveBeenCalledTimes(8);

        protocolNode.node.run(() => protocolNode.node.mediator.__test.disconnectPeer(secondPeer.peerKey));
        const thirdPeer = attachPeer(protocolNode);
        const [newOperation] = await makeOperations(1);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(thirdPeer.peerKey, {
            type: 'queue',
            operations: [newOperation],
        }));
        await eventually(() => protocolNode.store.has(newOperation.signature!.hash));

        expect(await completeSession(thirdPeer)).toBe(7);
        expect(buildSnapshot).toHaveBeenCalledTimes(15);
    });

    it('retains only canonical responder history windows', async () => {
        const operations = await makeOperations(13);
        const protocolNode = await createNode({ maxRecords: 2 });
        await protocolNode.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const buildSnapshot = jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow');
        mockTerminalResponder(protocolNode);
        const { peerKey } = attachPeer(protocolNode);
        const toTs = Math.floor(Date.now() / 1000);
        const windows = [buildInitialHistoryWindow(MDIP_EPOCH_SECONDS, toTs, 2)];
        for (let order = 1; order < 7; order += 1) {
            const operation = operations[(order * 2) - 1];
            windows.push(buildNextHistoryPage(windows[order - 1], {
                ts: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                id: operation.signature!.hash,
            }, order));
        }
        const sendWindows = async (sessionId: string, selected = windows): Promise<void> => {
            for (const [round, window] of selected.entries()) {
                await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                    type: 'neg_open',
                    sessionId,
                    windowSeq: window.order,
                    window: wireWindow(window),
                    round,
                    frame: encodeNegentropyFrame(nativeFrame(`${sessionId}-${window.order}`)),
                    ...(round === 0 ? {} : { previousContinuation: window.after ?? null }),
                }));
            }
            const lastWindow = selected.at(-1);
            if (lastWindow) {
                await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                    type: 'neg_close',
                    sessionId,
                    windowSeq: lastWindow.order,
                    outcome: 'complete',
                }));
            }
        };

        await sendWindows('canonical-first');
        expect(buildSnapshot).toHaveBeenCalledTimes(7);

        await sendWindows('canonical-second');
        expect(buildSnapshot).toHaveBeenCalledTimes(7);

        const arbitraryWindow = { ...windows[0], order: 100 };
        await sendWindows('arbitrary-first', [arbitraryWindow]);
        await sendWindows('arbitrary-second', [arbitraryWindow]);
        expect(buildSnapshot).toHaveBeenCalledTimes(7);

        await sendWindows('canonical-third');
        expect(buildSnapshot).toHaveBeenCalledTimes(7);
    });

    it('closes a session when sending neg_open throws', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        jest.spyOn(pair.connectionA, 'write').mockImplementation(() => {
            throw new Error('write failed');
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it.each(['ops_req', 'neg_close'] as const)(
        'closes an incomplete session when sending %s fails and permits repair',
        async failedType => {
            const [operation] = await makeOperations(1);
            const protocolNode = await createNode();
            const peerNode = await createNode({ keyByte: 0x33 });
            if (failedType === 'neg_close') {
                await protocolNode.store.upsertMany([{
                    id: operation.signature!.hash,
                    signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                    operation,
                }]);
            }
            await peerNode.store.upsertMany([{
                id: operation.signature!.hash,
                signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
                operation,
            }]);
            const { peerKey, pair } = attachPeer(protocolNode, {});
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
            );
            const open = decodeWrites(pair).find(message => message.type === 'neg_open');
            if (!open) {
                throw new Error('expected local neg_open');
            }
            const peerSnapshot = await peerNode.adapter.buildSnapshotForWindow(open.window as any);
            const peerEngine = peerNode.adapter.createEngineForSnapshot(peerSnapshot);
            const peerOutcome = await peerEngine.reconcile(decodeNegentropyFrame(open.frame as any));
            if (peerOutcome.nextMsg === null) {
                throw new Error(`expected peer response before ${failedType}`);
            }
            const write = jest.spyOn(pair.connectionA, 'write').mockImplementationOnce(() => {
                throw new Error(`${failedType} write failed`);
            });

            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'neg_msg', continuation: null,
                    sessionId: open.sessionId,
                    windowSeq: open.windowSeq,
                    round: 1,
                    frame: encodeNegentropyFrame(peerOutcome.nextMsg!),
                })),
            ));

            const attemptedChunk = write.mock.calls[0]?.[0] as Uint8Array;
            expect(JSON.parse(
                decodeFramedMessages(Buffer.from(attemptedChunk)).messages[0].toString('utf8'),
            )).toMatchObject({ type: failedType, sessionId: open.sessionId });
            await expectFailedNegentropySessionCanRetry(protocolNode, peerKey, open.sessionId);
        },
    );

    it('closes an incomplete session when sending neg_msg fails and permits repair', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen([operation]);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const write = jest.spyOn(pair.connectionA, 'write').mockImplementationOnce(() => {
            throw new Error('neg_msg write failed');
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(open)),
        ));

        const attemptedChunk = write.mock.calls[0]?.[0] as Uint8Array;
        expect(JSON.parse(
            decodeFramedMessages(Buffer.from(attemptedChunk)).messages[0].toString('utf8'),
        )).toMatchObject({ type: 'neg_msg', continuation: null, sessionId: open.sessionId });
        await expectFailedNegentropySessionCanRetry(protocolNode, peerKey, open.sessionId);
    });

    it('closes an incomplete session when sending ops_push fails and permits repair', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany([{
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        }]);
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [operation.signature!.hash],
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('offer-for-failed-push')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;
        const write = jest.spyOn(pair.connectionA, 'write').mockImplementationOnce(() => {
            throw new Error('ops_push write failed');
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ops_req',
                sessionId: open.sessionId,
                transferId: offer.transferId,
                ids: [operation.signature!.hash],
            })),
        ));

        const attemptedChunk = write.mock.calls[0]?.[0] as Uint8Array;
        expect(JSON.parse(
            decodeFramedMessages(Buffer.from(attemptedChunk)).messages[0].toString('utf8'),
        )).toMatchObject({ type: 'ops_push', sessionId: open.sessionId });
        await expectFailedNegentropySessionCanRetry(protocolNode, peerKey, open.sessionId);
    });

});
