import type { Operation } from '@mdip/gatekeeper/types';
import { jest } from '@jest/globals';

import {
    decodeNegentropyFrame,
    encodeNegentropyFrame,
} from '../../services/mediators/hyperswarm/src/negentropy/protocol.ts';
import {
    attachPeer,
    cleanupProtocolFixtures,
    compatibleCapabilities,
    createNode,
    createRemoteOpen,
    decodeWrites,
    deliverAuthorizedPush,
    encodeFramedMessage,
    eventually,
    hash,
    makeLargeAssetOperations,
    makeOperations,
    mockTerminalResponder,
    nativeFrame,
    nextTurn,
    replaceWithOrderedSession,
    requestedOpsPush,
    startRequestedTransfer,
} from './hyperswarm-mediator-protocol-fixtures.ts';

describe('hyperswarm mediator Negentropy transfer protocol', () => {
    afterEach(cleanupProtocolFixtures);

    it('serves one bounded requested page per matching acknowledgement', async () => {
        const operations = await makeOperations(301);
        const protocolNode = await createNode({ maxRecords: operations.length });
        await protocolNode.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: operations.map(operation => operation.signature!.hash),
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('offer-page')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;
        const lookupSizes: number[] = [];
        const getByIds = protocolNode.store.getByIds.bind(protocolNode.store);
        jest.spyOn(protocolNode.store, 'getByIds').mockImplementation(async ids => {
            lookupSizes.push(ids.length);
            return getByIds(ids);
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: offer.transferId,
            ids: offer.ids,
        }));

        let pushes = decodeWrites(pair).filter(message => message.type === 'ops_push');
        expect(pushes).toHaveLength(1);
        expect(pushes[0]).toMatchObject({ page: 0, hasMore: true });
        expect((pushes[0].operations as Operation[])).toHaveLength(300);
        expect(Math.max(...lookupSizes)).toBeLessThanOrEqual(32);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: 0,
        }));
        pushes = decodeWrites(pair).filter(message => message.type === 'ops_push');
        expect(pushes).toHaveLength(2);
        expect(pushes[1]).toMatchObject({ page: 1, hasMore: false });
        expect((pushes[1].operations as Operation[])).toHaveLength(1);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: 0,
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('serves byte-bounded requested pages one at a time', async () => {
        const operations = await makeLargeAssetOperations(10, 55_000);
        const protocolNode = await createNode({ maxRecords: operations.length });
        await protocolNode.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: operations.map(operation => operation.signature!.hash),
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('offer-byte-pages')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: offer.transferId,
            ids: offer.ids,
        }));

        let pushes = decodeWrites(pair).filter(message => message.type === 'ops_push');
        expect(pushes).toHaveLength(1);
        expect(pushes[0]).toMatchObject({ page: 0, hasMore: true });
        expect(Buffer.byteLength(JSON.stringify(pushes[0].operations), 'utf8')).toBeLessThanOrEqual(512 * 1024);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: 0,
        }));
        pushes = decodeWrites(pair).filter(message => message.type === 'ops_push');
        expect(pushes).toHaveLength(2);
        expect(pushes[1]).toMatchObject({ page: 1, hasMore: false });
        expect(Buffer.byteLength(JSON.stringify(pushes[1].operations), 'utf8')).toBeLessThanOrEqual(512 * 1024);
        expect(pushes.flatMap(message => (message.operations as Operation[]).map(
            operation => operation.signature!.hash,
        )).sort()).toEqual(operations.map(operation => operation.signature!.hash).sort());

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: 1,
        }));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close',
            outcome: 'complete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('rejects the next reconciliation frame while a transfer is outstanding', async () => {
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
                nextMsg: nativeFrame('next-frame'),
                haveIds: [operation.signature!.hash],
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('first-round')),
        }));
        expect(decodeWrites(pair).some(message => message.type === 'ops_offer')).toBe(true);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 2,
            frame: encodeNegentropyFrame(nativeFrame('early-next-round')),
        }));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects a round-cap close while a transfer is outstanding', async () => {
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
                nextMsg: nativeFrame('next-frame'),
                haveIds: [operation.signature!.hash],
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('first-round')),
        }));
        expect(decodeWrites(pair).some(message => message.type === 'ops_offer')).toBe(true);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'round_limit',
        }));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('requests the same needed operation only once per window', async () => {
        const [operation] = await makeOperations(1);
        const operationId = operation.signature!.hash;
        const protocolNode = await createNode();
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile')
                .mockResolvedValueOnce({
                    nextMsg: nativeFrame('next-frame'),
                    haveIds: [],
                    needIds: [operationId],
                })
                .mockResolvedValueOnce({
                    nextMsg: null,
                    haveIds: [],
                    needIds: [operationId],
                });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('first-round')),
        }));
        await deliverAuthorizedPush(protocolNode, peerKey, pair, open, [operation]);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('second-round')),
        }));

        expect(decodeWrites(pair).filter(message => message.type === 'ops_req')).toHaveLength(1);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close',
            outcome: 'complete',
        }));
    });

    it('rejects operation data outside the active request', async () => {
        const [requested, unsolicited] = await makeOperations(2);
        const protocolNode = await createNode();
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [requested.signature!.hash],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('request-operation')),
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [unsolicited]),
        ));

        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects operation data when no request is active', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_push',
            sessionId: open.sessionId,
            transferId: 0,
            page: 0,
            hasMore: false,
            operations: [operation],
        }));

        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(decodeWrites(pair).some(message => message.type === 'ops_ack')).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects an operation page for the wrong request', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operation.signature!.hash],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('wrong-request')),
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operation], { transferId: 1 }),
        ));

        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects duplicate operations within one requested page', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        await startRequestedTransfer(protocolNode, peerKey, pair, operations);
        const acknowledgementsBefore = decodeWrites(pair).filter(message => message.type === 'ops_ack').length;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operations[0], operations[0]], { hasMore: true }),
        ));

        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(
            acknowledgementsBefore,
        );
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects an operation repeated across requested pages', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        await startRequestedTransfer(protocolNode, peerKey, pair, operations);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operations[0]], { hasMore: true }),
        ));
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(1);
        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operations[0]], { page: 1 }),
        ));

        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('retires request authorization after acknowledging the final page', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        await startRequestedTransfer(protocolNode, peerKey, pair, [operation]);
        const push = requestedOpsPush(pair, [operation]);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, push));
        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, push));

        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(1);
        expect(decodeWrites(pair).filter(message => message.type === 'ops_ack')).toHaveLength(1);
    });

    it('rejects a non-final page that delivered every requested operation', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operation.signature!.hash],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('false-continuation')),
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operation], { hasMore: true }),
        ));

        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('fails a missing final requested operation without quarantining the peer', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [],
                needIds: [operation.signature!.hash],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('missing-operation')),
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, []),
        ));

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'incomplete',
        }));
        expect(pair.connectionA.destroyed).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 0 } });
    });

    it('accepts a deferred empty offer response and closes the window incomplete', async () => {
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
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('deferred-offer')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: offer.transferId,
            ids: [],
            incomplete: true,
        }));

        expect(decodeWrites(pair).some(message => message.type === 'ops_push')).toBe(false);
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('serves a partial deferred offer response before closing incomplete', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: operations.map(operation => operation.signature!.hash),
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('partial-deferred-offer')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;
        const requestedId = (offer.ids as string[])[0];

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: offer.transferId,
            ids: [requestedId],
            incomplete: true,
        }));
        const push = decodeWrites(pair).find(message => message.type === 'ops_push')!;
        expect(push).toMatchObject({ page: 0, hasMore: false });
        expect((push.operations as Operation[]).map(operation => operation.signature!.hash)).toEqual([requestedId]);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: 0,
        }));

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'incomplete',
        }));
    });

    it('closes incomplete when a requested page acknowledgement reports backpressure', async () => {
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
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('deferred-ack')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: offer.transferId,
            ids: offer.ids,
        }));
        const push = decodeWrites(pair).find(message => message.type === 'ops_push')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: push.transferId,
            page: push.page,
            incomplete: true,
        }));

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('rejects an offer response containing an ID outside the offer', async () => {
        const [offered, unsolicited] = await makeOperations(2);
        const protocolNode = await createNode();
        await protocolNode.store.upsertMany([{
            id: offered.signature!.hash,
            signedTs: Math.floor(Date.parse(offered.signature!.signed) / 1000),
            operation: offered,
        }]);
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockResolvedValueOnce({
                nextMsg: null,
                haveIds: [offered.signature!.hash],
                needIds: [],
            });
            return engine;
        });
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('invalid-offer-subset')),
        }));
        const offer = decodeWrites(pair).find(message => message.type === 'ops_offer')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: offer.transferId,
            ids: [unsolicited.signature!.hash],
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects repeated offered IDs after acknowledging the first offer', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        await protocolNode.store.upsertMany([{
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        }]);
        mockTerminalResponder(protocolNode);
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_offer',
            sessionId: open.sessionId,
            transferId: 0,
            ids: [operation.signature!.hash],
        }));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'ops_req',
            transferId: 0,
            ids: [],
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_offer',
            sessionId: open.sessionId,
            transferId: 1,
            ids: [operation.signature!.hash],
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('notifies the offering peer when checking an operation fails', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        mockTerminalResponder(protocolNode);
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        jest.spyOn(protocolNode.store, 'getByIds').mockRejectedValueOnce(new Error('lookup failed'));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_offer',
            sessionId: open.sessionId,
            transferId: 0,
            ids: [hash('a')],
        }));

        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close', continuation: null,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('bounds cumulative offers within the active window', async () => {
        const operations = await makeOperations(2);
        const remoteOpen = await createRemoteOpen();
        const open: Record<string, unknown> = {
            ...remoteOpen,
            window: { ...(remoteOpen.window as object), limit: 1 },
        };
        const protocolNode = await createNode({ keyByte: 0x33, maxRecords: 1 });
        mockTerminalResponder(protocolNode);
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_offer',
            sessionId: open.sessionId,
            transferId: 0,
            ids: [operations[0].signature!.hash],
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            requestedOpsPush(pair, [operations[0]]),
        ));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({ type: 'ops_ack', page: 0 }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_offer',
            sessionId: open.sessionId,
            transferId: 1,
            ids: [operations[1].signature!.hash],
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('bounds cumulative direct requests within the active window', async () => {
        const operations = await makeOperations(2);
        const remoteOpen = await createRemoteOpen();
        const open: Record<string, unknown> = {
            ...remoteOpen,
            window: { ...(remoteOpen.window as object), limit: 1 },
        };
        const protocolNode = await createNode({ keyByte: 0x33, maxRecords: 1 });
        await protocolNode.store.upsertMany(operations.map(operation => ({
            id: operation.signature!.hash,
            signedTs: Math.floor(Date.parse(operation.signature!.signed) / 1000),
            operation,
        })));
        mockTerminalResponder(protocolNode);
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: 0,
            ids: [operations[0].signature!.hash],
        }));
        const firstPush = decodeWrites(pair).find(message => message.type === 'ops_push')!;
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_ack',
            sessionId: open.sessionId,
            transferId: 0,
            page: firstPush.page,
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: 1,
            ids: [operations[1].signature!.hash],
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('rejects a direct operation request sent to the session initiator', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_req',
            sessionId: open.sessionId,
            transferId: 0,
            ids: [hash('a')],
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('blocks every new inbound session until the repair delay expires', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        mockTerminalResponder(protocolNode);
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        expect(decodeWrites(pair)).toContainEqual(expect.objectContaining({
            type: 'neg_close',
            outcome: 'busy',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();

        const nextOpen = { ...open, sessionId: 'new-session-after-repair' };
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
        try {
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, nextOpen));
        }
        finally {
            nowSpy.mockRestore();
        }

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: nextOpen.sessionId });
    });

    it('ignores stale control rounds and quarantines a future round', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 0,
            frame: encodeNegentropyFrame(nativeFrame('ignored-stale-frame')),
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 2,
            frame: open.frame,
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('admits one inbound session globally and sends one busy response per slot generation', async () => {
        const openA = await createRemoteOpen();
        const openB = { ...await createRemoteOpen(), sessionId: 'second-remote-session' };
        const protocolNode = await createNode({ keyByte: 0x33 });
        mockTerminalResponder(protocolNode);
        const peerA = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        const peerB = attachPeer(protocolNode, { peerKeyByte: 0x11 });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerA.peerKey, openA),
        );
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerB.peerKey, openB),
        );
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerB.peerKey, openB),
        );

        expect(decodeWrites(peerB.pair).filter(message => (
            message.type === 'neg_close' && message.outcome === 'busy'
        ))).toHaveLength(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerB.peerKey)?.activeSession,
        )).toBeNull();

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerA.peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: openA.sessionId,
            windowSeq: openA.windowSeq,
            outcome: 'incomplete',
        }));
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerB.peerKey, openB),
        );

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerB.peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: openB.sessionId });
    });

    it('releases the global slot when an inbound snapshot build fails', async () => {
        const openA = await createRemoteOpen();
        const openB = { ...await createRemoteOpen(), sessionId: 'session-after-snapshot-failure' };
        const protocolNode = await createNode({ keyByte: 0x33 });
        jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow')
            .mockRejectedValueOnce(new Error('snapshot failed'));
        const peerA = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        const peerB = attachPeer(protocolNode, { peerKeyByte: 0x11 });

        await expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerA.peerKey, openA),
        )).rejects.toThrow('snapshot failed');
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerA.peerKey)?.activeSession,
        )).toBeNull();

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerB.peerKey, openB),
        );
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerB.peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: openB.sessionId });
    });

    it('offers periodic synchronization opportunities in peer-key order and advances past a disconnect', async () => {
        const protocolNode = await createNode({ keyByte: 0x11 });
        const ready = {
            syncStarted: true,
            lastNegentropyAttemptAt: 0,
            negentropySynced: false,
        };
        const first = attachPeer(protocolNode, { peerKeyByte: 0x22, overrides: ready });
        const second = attachPeer(protocolNode, { peerKeyByte: 0x33, overrides: ready });
        const third = attachPeer(protocolNode, { peerKeyByte: 0x44, overrides: ready });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.schedulePreferredSyncs(),
        );
        const firstOpen = decodeWrites(first.pair).find(message => message.type === 'neg_open')!;
        expect(firstOpen).toBeDefined();

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(first.peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: firstOpen.sessionId,
            windowSeq: firstOpen.windowSeq,
            outcome: 'incomplete',
        }));
        await eventually(() => decodeWrites(second.pair).some(message => message.type === 'neg_open'));

        protocolNode.node.run(() => protocolNode.node.mediator.__test.disconnectPeer(second.peerKey));
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.schedulePreferredSyncs(),
        );
        await eventually(() => decodeWrites(third.pair).some(message => message.type === 'neg_open'));
    });

    it.each(['snapshot rebuild', 'initiator reconciliation'] as const)(
        'does not open a stale window after its session is replaced during %s',
        async boundary => {
            const protocolNode = await createNode();
            const initialPeer = attachPeer(protocolNode, {});
            let noteAwaitStarted!: () => void;
            const awaitStarted = new Promise<void>(resolve => {
                noteAwaitStarted = resolve;
            });
            let releaseAwait!: () => void;
            const awaitBlocked = new Promise<void>(resolve => {
                releaseAwait = resolve;
            });
            if (boundary === 'snapshot rebuild') {
                const buildSnapshot = protocolNode.adapter.buildSnapshotForWindow.bind(protocolNode.adapter);
                jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow').mockImplementationOnce(async window => {
                    noteAwaitStarted();
                    await awaitBlocked;
                    return buildSnapshot(window);
                });
            }
            else {
                const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
                jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
                    const engine = createEngine(snapshot);
                    const initiate = engine.initiate.bind(engine);
                    jest.spyOn(engine, 'initiate').mockImplementationOnce(async () => {
                        noteAwaitStarted();
                        await awaitBlocked;
                        return initiate();
                    });
                    return engine;
                });
            }

            const start = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(initialPeer.peerKey),
            );
            let oldSessionId: unknown;
            let replacementState: Record<string, unknown> | null = null;
            let replacementMessages: Record<string, unknown>[] = [];
            try {
                await awaitStarted;
                oldSessionId = (protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(initialPeer.peerKey),
                )?.activeSession as { sessionId?: unknown } | null)?.sessionId;
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
                const replacementPeer = attachPeer(protocolNode, {});
                protocolNode.node.run(() => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(
                    replacementPeer.peerKey,
                    'replacement-session',
                ));

                releaseAwait();
                await start;
                replacementState = protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(replacementPeer.peerKey),
                );
                replacementMessages = decodeWrites(replacementPeer.pair);
            }
            finally {
                releaseAwait();
                await start.catch(() => undefined);
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
            }

            expect(typeof oldSessionId).toBe('string');
            expect(replacementState?.activeSession).toEqual({
                mode: 'ordered_catchup',
                sessionId: 'replacement-session',
            });
            expect(replacementMessages.some(message => message.sessionId === oldSessionId)).toBe(false);
        },
    );

    it.each(['count', 'countOrdered'] as const)(
        'does not start sync on a replacement connection after awaiting %s',
        async method => {
            const operations = method === 'countOrdered' ? await makeOperations(1) : [];
            const protocolNode = await createNode({
                maxRecords: 1,
            });
            if (operations.length > 0) {
                await protocolNode.store.upsertMany([{
                    id: operations[0].signature!.hash,
                    signedTs: Math.floor(Date.parse(operations[0].signature!.signed) / 1000),
                    syncOrder: 1,
                    operation: operations[0],
                }]);
            }
            const peerOperationCount = method === 'count' ? 1 : 0;
            const initialPeer = attachPeer(protocolNode, {
                overrides: {
                    capabilities: compatibleCapabilities({
                        ordered: { count: peerOperationCount, sourceReady: peerOperationCount > 0 },
                    }),
                },
            });
            const original = protocolNode.store[method].bind(protocolNode.store);
            let noteStarted!: () => void;
            const started = new Promise<void>(resolve => {
                noteStarted = resolve;
            });
            let release!: () => void;
            const blocked = new Promise<void>(resolve => {
                release = resolve;
            });
            jest.spyOn(protocolNode.store, method).mockImplementationOnce(async () => {
                noteStarted();
                await blocked;
                return original();
            });

            const start = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(initialPeer.peerKey),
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
                await start;
                replacementState = protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey),
                );
                replacementMessages = decodeWrites(replacement.pair);
            }
            finally {
                release();
                await start.catch(() => undefined);
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
            }

            expect(replacementState).toMatchObject({
                syncStarted: false,
                activeSession: null,
                orderedCatchupServerPendingSince: 0,
                orderedCatchupServerPendingReason: null,
            });
            expect(replacementMessages).toHaveLength(0);
        },
    );

    it('recovers from a missing background snapshot with the queued rebuild', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const buildSnapshot = protocolNode.adapter.buildSnapshotForWindow.bind(protocolNode.adapter);
        let buildCalls = 0;
        let markFirstBuildStarted!: () => void;
        const firstBuildStarted = new Promise<void>(resolve => {
            markFirstBuildStarted = resolve;
        });
        let releaseFirstBuild!: () => void;
        const firstBuildBlocked = new Promise<void>(resolve => {
            releaseFirstBuild = resolve;
        });
        let markSecondBuildFinished!: () => void;
        const secondBuildFinished = new Promise<void>(resolve => {
            markSecondBuildFinished = resolve;
        });
        jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow').mockImplementation(async window => {
            const call = ++buildCalls;
            if (call === 1) {
                markFirstBuildStarted();
                await firstBuildBlocked;
                return null as never;
            }

            try {
                return await buildSnapshot(window);
            }
            finally {
                if (call === 2) {
                    markSecondBuildFinished();
                }
            }
        });
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now());

        try {
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({ type: 'queue', operations: [operations[0]] })),
            ));
            await firstBuildStarted;
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({ type: 'queue', operations: [operations[1]] })),
            ));
            await eventually(async () => (await protocolNode.store.count()) === 2);
            await nextTurn();

            releaseFirstBuild();
            await eventually(() => buildCalls >= 2);
            await secondBuildFinished;
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
            );

            expect(buildCalls).toBe(3);
            expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(true);
            expect(protocolNode.node.run(
                () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
            )).toEqual(expect.objectContaining({ mode: 'negentropy' }));
        }
        finally {
            releaseFirstBuild();
            nowSpy.mockRestore();
        }
    });

    it('defers a queued background rebuild until ordered catch-up completes', async () => {
        const operations = await makeOperations(3);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const buildSnapshot = protocolNode.adapter.buildSnapshotForWindow.bind(protocolNode.adapter);
        let buildCalls = 0;
        let markFirstBuildStarted!: () => void;
        const firstBuildStarted = new Promise<void>(resolve => {
            markFirstBuildStarted = resolve;
        });
        let releaseFirstBuild!: () => void;
        const firstBuildBlocked = new Promise<void>(resolve => {
            releaseFirstBuild = resolve;
        });
        let markFirstBuildFinished!: () => void;
        const firstBuildFinished = new Promise<void>(resolve => {
            markFirstBuildFinished = resolve;
        });
        let lastBuiltRecordCount = 0;
        jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow').mockImplementation(async window => {
            buildCalls += 1;
            const call = buildCalls;
            if (call === 1) {
                markFirstBuildStarted();
                await firstBuildBlocked;
            }
            const snapshot = await buildSnapshot(window);
            lastBuiltRecordCount = snapshot.stats.loaded;
            if (call === 1) {
                markFirstBuildFinished();
            }
            return snapshot;
        });

        const send = async (message: Record<string, unknown>) => protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(peerKey, message),
        );

        try {
            await send({ type: 'queue', operations: [operations[0]] });
            await firstBuildStarted;
            protocolNode.node.run(
                () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'deferred-build-session'),
            );
            await send({
                type: 'ordered_catchup_push',
                sessionId: 'deferred-build-session',
                cursor: { syncOrder: 1, id: operations[1].signature!.hash },
                hasMore: true,
                operations: [operations[1]],
            });
            await eventually(() => protocolNode.store.has(operations[1].signature!.hash));

            releaseFirstBuild();
            await firstBuildFinished;
            await nextTurn();
            expect(buildCalls).toBe(1);

            await send({
                type: 'ordered_catchup_push',
                sessionId: 'deferred-build-session',
                cursor: { syncOrder: 2, id: operations[2].signature!.hash },
                hasMore: false,
                operations: [operations[2]],
            });
            await eventually(() => decodeWrites(pair).some(message => message.type === 'neg_open'));

            expect(buildCalls).toBe(2);
            expect(lastBuiltRecordCount).toBe(3);
        }
        finally {
            releaseFirstBuild();
        }
    });

    it.each(['responder snapshot', 'frame reconciliation'] as const)(
        'does not send stale traffic after replacement during %s',
        async boundary => {
            const operations = await makeOperations(1);
            const open = await createRemoteOpen(operations);
            const protocolNode = await createNode({ keyByte: 0x33 });
            const initialPeer = attachPeer(protocolNode, {});
            const remoteOpen = open as any;
            const probeSnapshot = await protocolNode.adapter.buildSnapshotForWindow(remoteOpen.window);
            const probeEngine = protocolNode.adapter.createEngineForSnapshot(probeSnapshot);
            const probeOutcome = await probeEngine.reconcile(decodeNegentropyFrame(remoteOpen.frame));
            const reconciliationWouldRespond = probeOutcome.nextMsg !== null;
            let noteStarted!: () => void;
            const started = new Promise<void>(resolve => {
                noteStarted = resolve;
            });
            let release!: () => void;
            const blocked = new Promise<void>(resolve => {
                release = resolve;
            });
            const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);

            if (boundary === 'responder snapshot') {
                const buildSnapshot = protocolNode.adapter.buildSnapshotForWindow.bind(protocolNode.adapter);
                jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow').mockImplementationOnce(async window => {
                    noteStarted();
                    await blocked;
                    return buildSnapshot(window);
                });
            }
            else {
                jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementationOnce(snapshot => {
                    const engine = createEngine(snapshot);
                    const reconcile = engine.reconcile.bind(engine);
                    jest.spyOn(engine, 'reconcile').mockImplementationOnce(async frame => {
                        noteStarted();
                        await blocked;
                        return reconcile(frame);
                    });
                    return engine;
                });
            }

            const inbound = protocolNode.node.run(
                () => protocolNode.node.mediator.__test.receiveMsg(initialPeer.peerKey, open),
            );
            let oldSessionId: unknown;
            let replacementState: Record<string, unknown> | null = null;
            let replacementMessages: Record<string, unknown>[] = [];
            try {
                await started;
                oldSessionId = (protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(initialPeer.peerKey),
                )?.activeSession as { sessionId?: unknown } | null)?.sessionId;
                const replacement = replaceWithOrderedSession(protocolNode, initialPeer.peerKey);
                release();
                await inbound;
                replacementState = protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey),
                );
                replacementMessages = decodeWrites(replacement.pair);
            }
            finally {
                release();
                await inbound.catch(() => undefined);
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
            }

            expect(typeof oldSessionId).toBe('string');
            expect(reconciliationWouldRespond).toBe(true);
            expect(replacementState?.activeSession).toEqual({
                mode: 'ordered_catchup',
                sessionId: 'replacement-session',
            });
            expect(replacementMessages.some(message => message.sessionId === oldSessionId)).toBe(false);
        },
    );

    it.each(['completes', 'fails'] as const)(
        'does not send a stale transfer message when operation lookup %s after replacement',
        async lookupOutcome => {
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
            const initialPeer = attachPeer(protocolNode, {});
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(initialPeer.peerKey),
            );
            const open = decodeWrites(initialPeer.pair).find(message => message.type === 'neg_open');
            if (!open) {
                throw new Error('expected local neg_open');
            }
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(initialPeer.peerKey, {
                type: 'neg_msg', continuation: null,
                sessionId: open.sessionId,
                windowSeq: open.windowSeq,
                frame: encodeNegentropyFrame(nativeFrame('offer-operation')),
            }));
            const offer = decodeWrites(initialPeer.pair).find(message => message.type === 'ops_offer');
            if (!offer) {
                throw new Error('expected local ops_offer');
            }
            const getByIds = protocolNode.store.getByIds.bind(protocolNode.store);
            let noteLookupStarted!: () => void;
            const lookupStarted = new Promise<void>(resolve => {
                noteLookupStarted = resolve;
            });
            let releaseLookup!: () => void;
            const lookupBlocked = new Promise<void>(resolve => {
                releaseLookup = resolve;
            });
            jest.spyOn(protocolNode.store, 'getByIds').mockImplementationOnce(async ids => {
                noteLookupStarted();
                await lookupBlocked;
                if (lookupOutcome === 'fails') {
                    throw new Error('lookup failed');
                }
                return getByIds(ids);
            });

            const request = protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
                initialPeer.peerKey,
                {
                    type: 'ops_req',
                    sessionId: open.sessionId,
                    transferId: offer.transferId,
                    ids: [operation.signature!.hash],
                },
            ));
            let replacementState: Record<string, unknown> | null = null;
            let replacementMessages: Record<string, unknown>[] = [];
            try {
                await lookupStarted;
                const replacement = replaceWithOrderedSession(protocolNode, initialPeer.peerKey);
                releaseLookup();
                await request;
                replacementState = protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey),
                );
                replacementMessages = decodeWrites(replacement.pair);
            }
            finally {
                releaseLookup();
                await request.catch(() => undefined);
                protocolNode.node.run(
                    () => protocolNode.node.mediator.__test.disconnectPeer(initialPeer.peerKey),
                );
            }

            expect(replacementState?.activeSession).toEqual({
                mode: 'ordered_catchup',
                sessionId: 'replacement-session',
            });
            expect(replacementMessages.some(message => message.sessionId === open.sessionId)).toBe(false);
        },
    );

    it('does not let a stale ops_push write failure close a replacement session', async () => {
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
        const initialPeer = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(initialPeer.peerKey),
        );
        const open = decodeWrites(initialPeer.pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(initialPeer.peerKey, {
            type: 'neg_msg', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            frame: encodeNegentropyFrame(nativeFrame('offer-operation')),
        }));
        const offer = decodeWrites(initialPeer.pair).find(message => message.type === 'ops_offer');
        if (!offer) {
            throw new Error('expected local ops_offer');
        }

        let markWriteStarted!: () => void;
        const writeStarted = new Promise<void>(resolve => {
            markWriteStarted = resolve;
        });
        jest.spyOn(initialPeer.pair.connectionA, 'write').mockImplementation((() => {
            markWriteStarted();
            return true;
        }) as typeof initialPeer.pair.connectionA.write);

        const request = protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            initialPeer.peerKey,
            {
                type: 'ops_req',
                sessionId: open.sessionId,
                transferId: offer.transferId,
                ids: [operation.signature!.hash],
            },
        ));
        await writeStarted;
        const replacement = replaceWithOrderedSession(protocolNode, initialPeer.peerKey);
        await request;

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(replacement.peerKey)?.activeSession,
        )).toEqual({ mode: 'ordered_catchup', sessionId: 'replacement-session' });
        expect(decodeWrites(replacement.pair).some(message => message.sessionId === open.sessionId)).toBe(false);
    });

});
