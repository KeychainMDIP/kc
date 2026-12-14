import { jest } from '@jest/globals';

import { MDIP_EPOCH_SECONDS } from '../../services/mediators/hyperswarm/src/sync-mapping.ts';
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
    makeOperations,
    mockTerminalResponder,
    nextTurn,
    peerPing,
} from './hyperswarm-mediator-protocol-fixtures.ts';

describe('hyperswarm mediator transport and session protocol', () => {
    afterEach(cleanupProtocolFixtures);

    it('frames the initial ping and advertises always-on sync capabilities', async () => {
        const protocolNode = await createNode({
            env: {
                KC_HYPR_ORDERED_CATCHUP_ENABLE: 'false',
            },
        });
        const [operation] = await makeOperations(1);
        const latestSignedTimestamp = Math.floor(Date.parse(operation.signature!.signed) / 1000);
        await protocolNode.store.upsertMany([{
            id: operation.signature!.hash,
            signedTs: latestSignedTimestamp,
            operation,
        }]);
        const { peerKey, pair } = attachPeer(protocolNode);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.sendPingToPeer(peerKey));
        expect(pair.transcript).toHaveLength(1);
        expect(pair.transcript[0]).toMatchObject({ messageType: 'ping', framed: true });
        expect(decodeWrites(pair)[0]).toMatchObject({
            version: 2,
            latestTs: latestSignedTimestamp,
            ordered: {
                count: 1,
                sourceReady: false,
            },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(peerPing())),
        ));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.sendPingToPeer(peerKey));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toMatchObject({
            activeSession: { mode: 'negentropy' },
        });
        expect(pair.transcript.map(entry => entry.messageType)).toEqual(
            expect.arrayContaining(['neg_open', 'ping']),
        );
        expect(pair.transcript.every(entry => entry.framed)).toBe(true);
    });

    it.each([
        ['the wall clock when both stores end earlier', null, null],
        ['the local latest timestamp when it is in the future', 1_800_000_000, null],
        ['the peer latest timestamp when it is in the future', null, 1_800_000_000],
    ])('sets the initial window upper bound from %s', async (
        _case,
        localLatestSignedTimestamp,
        peerLatestSignedTimestamp,
    ) => {
        const nowMs = 1_750_000_000_000;
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(nowMs);
        const protocolNode = await createNode({ keyByte: 0x11 });
        const buildSnapshot = jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow');
        if (localLatestSignedTimestamp !== null) {
            const [operation] = await makeOperations(1);
            operation.signature!.signed = new Date(localLatestSignedTimestamp * 1000).toISOString();
            await protocolNode.store.upsertMany([{
                id: operation.signature!.hash,
                signedTs: localLatestSignedTimestamp,
                operation,
            }]);
        }
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        try {
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, peerPing({
                ...(peerLatestSignedTimestamp === null ? {} : { latestTs: peerLatestSignedTimestamp }),
            })));
        }
        finally {
            nowSpy.mockRestore();
        }

        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        expect(buildSnapshot).toHaveBeenCalledWith(expect.objectContaining({ fromTs: MDIP_EPOCH_SECONDS }));
        expect((open?.window as { until?: number } | undefined)?.until).toBe(
            Math.max(
                Math.floor(nowMs / 1000),
                localLatestSignedTimestamp ?? 0,
                peerLatestSignedTimestamp ?? 0,
            ),
        );
    });

    it.each([
        ['missing version', undefined],
        ['version mismatch', 1],
    ])('closes a peer with %s', async (
        _case,
        version,
    ) => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, peerPing({
            version,
        })));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(pair.transcript).toHaveLength(0);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { wireVersionIncompatibilityClosures: 1 } });
    });

    it('ignores removed full-store sync messages', async () => {
        const [operation] = await makeOperations(1);
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            Buffer.concat([
                encodeFramedMessage(JSON.stringify({ type: 'sync', node: 'removed-peer' })),
                encodeFramedMessage(JSON.stringify({ type: 'batch', data: [operation] })),
            ]),
        ));

        expect(protocolNode.node.gatekeeperClient.getDIDs).not.toHaveBeenCalled();
        expect(protocolNode.node.gatekeeperClient.exportBatch).not.toHaveBeenCalled();
        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(await protocolNode.store.count()).toBe(0);
        expect(pair.transcript).toHaveLength(0);
    });

    it.each([
        ['lower local key initiates', 0x11, 0x22, true],
        ['higher local key waits', 0x33, 0x22, false],
    ])('%s', async (_case, localKeyByte, peerKeyByte, shouldInitiate) => {
        const protocolNode = await createNode({ keyByte: localKeyByte });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );

        expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(shouldInitiate);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual(shouldInitiate ? expect.objectContaining({ mode: 'negentropy' }) : null);
    });

    it('buffers fragmented frames and processes coalesced frames in order', async () => {
        const operations = await makeOperations(2);
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey } = attachPeer(protocolNode, {
            overrides: { initialPingReceived: false },
        });
        const pingFrame = encodeFramedMessage(JSON.stringify(peerPing()));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            pingFrame.subarray(0, 3),
        ));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.initialPingReceived,
        )).toBe(false);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            pingFrame.subarray(3),
        ));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.initialPingReceived,
        )).toBe(true);

        const coalesced = Buffer.concat(operations.map(operation => encodeFramedMessage(JSON.stringify({
            type: 'queue',
            operations: [operation],
        }))));
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(peerKey, coalesced),
        );
        await eventually(async () => (await protocolNode.store.count()) === 2);
        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['raw ping without a wire version', false, undefined, true],
        ['framed ping without a wire version', true, undefined, false],
        ['framed ping with an unsupported wire version', true, 1, false],
    ])('closes a %s without starting synchronization', async (
        _case,
        framed,
        version,
        punitive,
    ) => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');
        const ping = peerPing({ version });
        const payload = Buffer.from(JSON.stringify(ping));

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                framed ? encodeFramedMessage(payload) : payload,
            ),
        );

        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(pair.transcript.some(entry => entry.messageType === 'neg_open')).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            transport: {
                protocolViolationCooldowns: punitive ? 1 : 0,
                wireVersionIncompatibilityClosures: punitive ? 0 : 1,
            },
        });
    });

    it('quarantines framed protocol traffic received before a compatible ping', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: { wireVersion: null, initialPingReceived: false },
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                encodeFramedMessage(JSON.stringify({
                    type: 'ordered_catchup_req',
                    sessionId: 'unverified-session',
                    after: null,
                })),
            ),
        );

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(pair.transcript).toHaveLength(0);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
    });

    it('ignores frames coalesced after an incompatible ping', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        const payload = Buffer.concat([
            encodeFramedMessage(JSON.stringify(peerPing({
                version: undefined,
            }))),
            encodeFramedMessage(JSON.stringify(peerPing())),
        ]);

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(peerKey, payload),
        );

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(pair.transcript).toHaveLength(0);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { wireVersionIncompatibilityClosures: 1 } });
    });

    it('terminates a peer that sends a fragmented raw ping', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');
        const rawPing = Buffer.from(JSON.stringify(peerPing()));

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                rawPing.subarray(0, 3),
            ),
        );
        expect(destroySpy).not.toHaveBeenCalled();

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                rawPing.subarray(3),
            ),
        );

        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({
            transport: {
                protocolViolationCooldowns: 1,
            },
        });
    });

    it('rejects an unframed non-ping as the initial message', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey,
                Buffer.from(JSON.stringify({ type: 'queue', operations: [] })),
            ),
        );

        expect(destroySpy).toHaveBeenCalled();
        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
    });

    it('terminates a peer after a malformed framed header', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode);
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(peerKey, Buffer.alloc(4)),
        );

        expect(destroySpy).toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('preserves an incomplete frame without terminating the peer', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');
        const frame = encodeFramedMessage(JSON.stringify(peerPing()));

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            frame.subarray(0, frame.length - 1),
        ));

        expect(destroySpy).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).not.toBeNull();
    });

    it.each([
        ['window range', (open: Record<string, unknown>) => ({
            ...open,
            sessionId: 'invalid-window',
            window: { ...(open.window as Record<string, unknown>), until: MDIP_EPOCH_SECONDS - 1 },
        })],
        ['window ID', (open: Record<string, unknown>) => ({
            ...open,
            sessionId: 'invalid-window-id',
            windowSeq: '',
        })],
        ['window identity', (open: Record<string, unknown>) => ({
            ...open,
            sessionId: 'mismatched-window-id',
            windowSeq: -1,
        })],
        ['initial cursor', (open: Record<string, unknown>) => ({
            ...open,
            sessionId: 'initial-cursor',
            window: {
                ...(open.window as Record<string, unknown>),
                after: { ts: MDIP_EPOCH_SECONDS, id: hash('a') },
            },
        })],
    ])('rejects an invalid framed neg_open %s', async (_case, makeInvalidMessage) => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');
        const buildSnapshot = jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow');
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(makeInvalidMessage(open))),
        ));

        expect(buildSnapshot).not.toHaveBeenCalled();
        expect(pair.transcript).toHaveLength(0);
        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it.each([
        ['neg_msg frame', (open: Record<string, unknown>) => ({
            type: 'neg_msg', continuation: null, sessionId: open.sessionId, windowSeq: open.windowSeq,
            frame: { encoding: 'unsupported', data: '' },
        })],
        ['ops_req IDs', (open: Record<string, unknown>) => ({
            type: 'ops_req', sessionId: open.sessionId, ids: ['invalid'],
        })],
        ['ops_push page', (open: Record<string, unknown>) => ({
            type: 'ops_push', sessionId: open.sessionId, operations: 'invalid',
        })],
        ['neg_close progress', (open: Record<string, unknown>) => ({
            type: 'neg_close', sessionId: open.sessionId, windowSeq: open.windowSeq,
            windowProgress: { cappedByRecords: 'true' },
        })],
    ])('rejects an invalid current %s', async (_case, makeInvalidMessage) => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(
            peerKey,
            makeInvalidMessage(open),
        ));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
    });

    it('rejects an oversized push before looking up its invented session', async () => {
        const protocolNode = await createNode();
        const { peerKey } = attachPeer(protocolNode, {});
        const lookup = jest.spyOn(protocolNode.store, 'getByIds');

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'ops_push',
            sessionId: 'invented-session',
            transferId: 0,
            page: 0,
            hasMore: false,
            operations: Array.from({ length: 301 }, () => ({})),
        }));

        expect(lookup).not.toHaveBeenCalled();
        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('quarantines a peer whose bounded Negentropy frame cannot be decoded', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const createEngine = protocolNode.adapter.createEngineForSnapshot.bind(protocolNode.adapter);
        jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot').mockImplementation(snapshot => {
            const engine = createEngine(snapshot);
            jest.spyOn(engine, 'reconcile').mockRejectedValueOnce(new Error('invalid frame'));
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
            round: 1,
            frame: { encoding: 'utf8', data: 'malformed-negentropy-frame' },
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
    });

    it('rejects queue gossip whose operation ID does not match its content', async () => {
        const [operation] = await makeOperations(1);
        const forged = {
            ...operation,
            signature: { ...operation.signature!, hash: 'f'.repeat(64) },
        };
        const protocolNode = await createNode();
        const { peerKey } = attachPeer(protocolNode, {});

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'queue',
            operations: [forged],
        }));

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(await protocolNode.store.has(forged.signature.hash)).toBe(false);
    });

    it('rejects framed neg_open while ordered catch-up is active', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({
            keyByte: 0x33,
        });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const buildSnapshot = jest.spyOn(protocolNode.adapter, 'buildSnapshotForWindow');
        protocolNode.node.run(
            () => protocolNode.node.mediator.__test.createOrderedCatchupClientSession(peerKey, 'catchup-session'),
        );

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify(open)),
        ));

        expect(buildSnapshot).not.toHaveBeenCalled();
        expect(decodeWrites(pair)).toEqual([
            expect.objectContaining({
                type: 'neg_close',
                sessionId: open.sessionId,
                windowSeq: open.windowSeq,
                outcome: 'busy',
            }),
        ]);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toMatchObject({
            activeSession: { mode: 'ordered_catchup', sessionId: 'catchup-session' },
            orderedCatchupClientSessionId: 'catchup-session',
        });
    });

    it('prefers the largest ready ordered peer over an earlier unready peer', async () => {
        const protocolNode = await createNode({ maxRecords: 4 });
        const first = attachPeer(protocolNode);
        const smaller = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 5, sourceReady: true },
            }) },
        });
        const larger = attachPeer(protocolNode, {
            peerKeyByte: 0x44,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 10, sourceReady: true },
            }) },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(first.peerKey));

        expect(decodeWrites(larger.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'ordered_catchup_req' }),
        ]));
        expect(decodeWrites(first.pair)).toHaveLength(0);
        expect(decodeWrites(smaller.pair)).toHaveLength(0);
    });

    it('interrupts fallback Negentropy when a ready ordered source connects', async () => {
        const protocolNode = await createNode({ maxRecords: 4 });
        const fallback = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(fallback.peerKey));
        expect(decodeWrites(fallback.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'neg_open' }),
        ]));
        const ready = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 10, sourceReady: true },
            }) },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(ready.peerKey));

        expect(decodeWrites(fallback.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'neg_close', outcome: 'busy' }),
        ]));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(fallback.peerKey)?.activeSession,
        )).toBeNull();
        expect(decodeWrites(ready.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'ordered_catchup_req' }),
        ]));
    });

    it('finds a ready ordered source during periodic repair after an earlier peer is delayed', async () => {
        const protocolNode = await createNode({ maxRecords: 4 });
        attachPeer(protocolNode, { overrides: { negentropyRetryAfter: Date.now() + 60_000 } });
        const fallback = attachPeer(protocolNode, { peerKeyByte: 0x33 });
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(fallback.peerKey));
        const ready = attachPeer(protocolNode, {
            peerKeyByte: 0x44,
            overrides: {
                capabilities: compatibleCapabilities({
                    ordered: { count: 10, sourceReady: true },
                }),
            },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.schedulePreferredSyncs());

        expect(decodeWrites(fallback.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'neg_close', outcome: 'busy' }),
        ]));
        expect(decodeWrites(ready.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'ordered_catchup_req' }),
        ]));
    });

    it('counts the store once when active reconciliation has no eligible ordered peer', async () => {
        const protocolNode = await createNode({ maxRecords: 25_000 });
        const count = jest.spyOn(protocolNode.store, 'count').mockResolvedValue(99_000);
        const fallback = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(fallback.peerKey));
        count.mockClear();
        const first = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 100_000, sourceReady: true },
            }) },
        });
        const second = attachPeer(protocolNode, {
            peerKeyByte: 0x44,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 100_100, sourceReady: true },
            }) },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.schedulePreferredSyncs());

        expect(count).toHaveBeenCalledTimes(1);
        expect(decodeWrites(fallback.pair).filter(message => message.type === 'neg_close')).toHaveLength(0);
        expect(decodeWrites(first.pair)).toHaveLength(0);
        expect(decodeWrites(second.pair)).toHaveLength(0);
    });

    it('selects the largest ordered gap with one preselection and one handoff count', async () => {
        const protocolNode = await createNode({ maxRecords: 25_000 });
        const count = jest.spyOn(protocolNode.store, 'count').mockResolvedValue(10);
        const fallback = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(fallback.peerKey));
        count.mockClear();
        const smaller = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 30_000, sourceReady: true },
            }) },
        });
        const larger = attachPeer(protocolNode, {
            peerKeyByte: 0x44,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 40_000, sourceReady: true },
            }) },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.schedulePreferredSyncs());

        expect(count).toHaveBeenCalledTimes(2);
        expect(decodeWrites(fallback.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'neg_close', outcome: 'busy' }),
        ]));
        expect(decodeWrites(smaller.pair)).toHaveLength(0);
        expect(decodeWrites(larger.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'ordered_catchup_req' }),
        ]));
    });

    it('keeps fallback Negentropy when a ready ordered peer is only one percent ahead', async () => {
        const protocolNode = await createNode({ maxRecords: 25_000 });
        jest.spyOn(protocolNode.store, 'count').mockResolvedValue(99_000);
        const fallback = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(fallback.peerKey));
        const ready = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 100_000, sourceReady: true },
            }) },
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(ready.peerKey));

        expect(decodeWrites(fallback.pair).filter(message => message.type === 'neg_close')).toHaveLength(0);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(fallback.peerKey)?.activeSession,
        )).toMatchObject({ mode: 'negentropy' });
        expect(decodeWrites(ready.pair)).toHaveLength(0);
    });

    it('rechecks the ordered gap after draining imports before starting a full transfer', async () => {
        const protocolNode = await createNode({ maxRecords: 25_000 });
        const fallback = attachPeer(protocolNode);
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(fallback.peerKey));
        const ready = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 100_000, sourceReady: true },
            }) },
        });
        jest.spyOn(protocolNode.store, 'count')
            .mockResolvedValueOnce(0)
            .mockResolvedValue(99_000);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(ready.peerKey));

        expect(decodeWrites(fallback.pair)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'neg_close', outcome: 'busy' }),
        ]));
        expect(decodeWrites(ready.pair).filter(message => message.type === 'ordered_catchup_req')).toHaveLength(0);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(ready.peerKey)?.activeSession,
        )).toBeNull();
    });

    it('lets an interrupted responder resume when draining closes the ordered gap', async () => {
        const protocolNode = await createNode({ maxRecords: 25_000 });
        const fallback = attachPeer(protocolNode);
        const remoteOpen = await createRemoteOpen();
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(fallback.peerKey, remoteOpen));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(fallback.peerKey)?.activeSession,
        )).toMatchObject({ mode: 'negentropy', sessionId: remoteOpen.sessionId });
        const ready = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 100_000, sourceReady: true },
            }) },
        });
        jest.spyOn(protocolNode.store, 'count')
            .mockResolvedValueOnce(50_000)
            .mockResolvedValue(50_300);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(ready.peerKey));

        expect(decodeWrites(ready.pair).filter(message => message.type === 'ordered_catchup_req')).toHaveLength(0);
        const resumed = { ...remoteOpen, sessionId: 'resumed-remote-session' };
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(fallback.peerKey, resumed));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(fallback.peerKey)?.activeSession,
        )).toMatchObject({ mode: 'negentropy', sessionId: resumed.sessionId });
        expect(decodeWrites(fallback.pair)).not.toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'neg_close', sessionId: resumed.sessionId, outcome: 'busy' }),
        ]));
    });

    it('drains admitted imports and blocks new Negentropy opens before switching to ordered catch-up', async () => {
        const protocolNode = await createNode({ maxRecords: 4 });
        const fallback = attachPeer(protocolNode);
        const [operation] = await makeOperations(1);
        const remoteOpen = await createRemoteOpen();
        let importing!: () => void;
        let resume!: () => void;
        const started = new Promise<void>(resolve => { importing = resolve; });
        const released = new Promise<void>(resolve => { resume = resolve; });
        const client = protocolNode.node.gatekeeperClient;
        const originalImport = client.importBatch.getMockImplementation()!;
        client.importBatch.mockImplementationOnce(async events => {
            importing();
            await released;
            return originalImport(events);
        });
        const queued = protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(fallback.peerKey, {
            type: 'queue', operations: [operation],
        }));
        await started;
        const ready = attachPeer(protocolNode, {
            peerKeyByte: 0x33,
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 10, sourceReady: true },
            }) },
        });
        const switching = protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(ready.peerKey));

        try {
            await nextTurn();
            expect(decodeWrites(ready.pair)).toHaveLength(0);
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(fallback.peerKey, remoteOpen));
            expect(decodeWrites(fallback.pair)).toEqual(expect.arrayContaining([
                expect.objectContaining({ type: 'neg_close', outcome: 'busy' }),
            ]));
            resume();
            await queued;
            await switching;
            expect(decodeWrites(ready.pair)).toEqual(expect.arrayContaining([
                expect.objectContaining({ type: 'ordered_catchup_req' }),
            ]));
        }
        finally {
            resume();
            await Promise.allSettled([queued, switching]);
        }
    });

    it('does not start ordered catch-up if its source disconnects during the mode switch', async () => {
        const protocolNode = await createNode({ maxRecords: 4 });
        const { peerKey, pair } = attachPeer(protocolNode, {
            overrides: { capabilities: compatibleCapabilities({
                ordered: { count: 10, sourceReady: true },
            }) },
        });
        const count = protocolNode.store.count.bind(protocolNode.store);
        let noteStarted!: () => void;
        let resume!: () => void;
        const started = new Promise<void>(resolve => { noteStarted = resolve; });
        const blocked = new Promise<void>(resolve => { resume = resolve; });
        jest.spyOn(protocolNode.store, 'count')
            .mockImplementationOnce(count)
            .mockImplementationOnce(async () => {
                noteStarted();
                await blocked;
                return count();
            });
        const switching = protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey));

        try {
            await started;
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey, encodeFramedMessage(JSON.stringify({ type: 'unknown' })),
            ));
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
                peerKey, Buffer.from(JSON.stringify({ type: 'queue', operations: [] })),
            ));
            resume();
            await switching;

            expect(decodeWrites(pair)).toHaveLength(0);
            expect(protocolNode.node.run(() => protocolNode.node.mediator.__test.getConnectionState(peerKey)))
                .toBeNull();
            expect(protocolNode.node.run(() => protocolNode.node.mediator.__test.getSyncStatsSnapshot()))
                .toMatchObject({ orderedCatchup: { sessionsStarted: 0 } });
            const healthy = attachPeer(protocolNode, {
                peerKeyByte: 0x33,
                overrides: { capabilities: compatibleCapabilities({
                    ordered: { count: 5, sourceReady: true },
                }) },
            });
            await protocolNode.node.run(() => protocolNode.node.mediator.__test.maybeStartPeerSync(healthy.peerKey));
            expect(decodeWrites(healthy.pair)).toEqual(expect.arrayContaining([
                expect.objectContaining({ type: 'ordered_catchup_req' }),
            ]));
        }
        finally {
            resume();
            await switching;
        }
    });

    it('retries Negentropy on the next periodic pass after an ordered catch-up rejection', async () => {
        const protocolNode = await createNode({ keyByte: 0x11 });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now());

        try {
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
            );
            const firstOpen = decodeWrites(pair).find(message => message.type === 'neg_open');
            expect(firstOpen).toMatchObject({
                sessionId: expect.any(String),
                windowSeq: expect.any(Number),
            });

            await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
                type: 'neg_close', continuation: null,
                sessionId: firstOpen!.sessionId,
                windowSeq: firstOpen!.windowSeq,
                outcome: 'busy',
            }));
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey, 'periodic'),
            );

            const opens = decodeWrites(pair).filter(message => message.type === 'neg_open');
            expect(opens).toHaveLength(2);
            expect(opens[1].sessionId).not.toBe(firstOpen!.sessionId);
        }
        finally {
            nowSpy.mockRestore();
        }
    });

    it('does not retry Negentropy after a peer advertises incompatible capabilities', async () => {
        const protocolNode = await createNode({ keyByte: 0x11 });
        const { peerKey, pair } = attachPeer(protocolNode, { peerKeyByte: 0x22 });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const firstOpen = decodeWrites(pair).find(message => message.type === 'neg_open');
        expect(firstOpen).toMatchObject({
            sessionId: expect.any(String),
            windowSeq: expect.any(Number),
        });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close',
            sessionId: firstOpen!.sessionId,
            windowSeq: firstOpen!.windowSeq,
            outcome: 'busy',
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, peerPing({
            version: 1,
        })));
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey, 'periodic'),
        );

        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(decodeWrites(pair).filter(message => message.type === 'neg_open')).toHaveLength(1);
    });

    it('ignores unknown sessions and rejects an unrecognized current-session window', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }
        const getByIds = jest.spyOn(protocolNode.store, 'getByIds');
        const writesBefore = pair.transcript.length;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'ops_req',
                sessionId: 'unknown-session',
                transferId: 0,
                ids: [hash('a')],
            })),
        ));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({
                type: 'neg_msg', continuation: null,
                sessionId: open.sessionId,
                windowSeq: 'unrecognized-window',
                round: 1,
                frame: 'invalid-frame-must-not-be-decoded',
            })),
        ));

        expect(getByIds).not.toHaveBeenCalled();
        expect(pair.transcript).toHaveLength(writesBefore);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
    });

    it('ignores a stale repeated neg_open without replacing its session', async () => {
        const [operation] = await makeOperations(1);
        const open = await createRemoteOpen([operation]);
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey } = attachPeer(protocolNode, {});
        const createEngine = jest.spyOn(protocolNode.adapter, 'createEngineForSnapshot');
        const framedOpen = encodeFramedMessage(JSON.stringify(open));

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(peerKey, framedOpen),
        );
        const firstSession = protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        );
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.processInboundPeerData(peerKey, framedOpen),
        );

        expect(createEngine).toHaveBeenCalledTimes(1);
        expect(firstSession).toEqual({ mode: 'negentropy', sessionId: open.sessionId });
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual(firstSession);
    });

    it('disconnects a peer that sends an unknown framed message type', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        const destroySpy = jest.spyOn(pair.connectionA, 'destroy');

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.processInboundPeerData(
            peerKey,
            encodeFramedMessage(JSON.stringify({ type: 'future_protocol_message', data: 'ignored' })),
        ));

        expect(pair.transcript).toHaveLength(0);
        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(protocolNode.node.gatekeeperClient.importBatch).not.toHaveBeenCalled();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ transport: { protocolViolationCooldowns: 1 } });
    });

    it('keeps the active Negentropy session when the peer opens another', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open');
        if (!open) {
            throw new Error('expected local neg_open');
        }

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            sessionId: 'remote-session',
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            sessionId: 'remote-session',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });
        expect(decodeWrites(pair).filter(message => (
            message.type === 'neg_close'
            && message.sessionId === 'remote-session'
            && message.outcome === 'busy'
        ))).toEqual([expect.objectContaining({
            type: 'neg_close',
            sessionId: 'remote-session',
            outcome: 'busy',
        })]);

        const writesBefore = pair.transcript.length;
        const importsBefore = protocolNode.node.gatekeeperClient.importBatch.mock.calls.length;
        for (const message of [
            { type: 'neg_msg', continuation: null, sessionId: 'stale', windowSeq: open.windowSeq, frame: open.frame },
            {
                type: 'neg_close', continuation: null,
                sessionId: 'stale', windowSeq: open.windowSeq, outcome: 'complete',
            },
        ]) {
            await protocolNode.node.run(
                () => protocolNode.node.mediator.__test.receiveMsg(peerKey, message),
            );
        }
        expect(pair.transcript).toHaveLength(writesBefore);
        expect(protocolNode.node.gatekeeperClient.importBatch).toHaveBeenCalledTimes(importsBefore);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: open.sessionId });

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close', continuation: null,
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            outcome: 'incomplete',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toBeNull();
    });

    it('keeps an inbound busy close non-punitive', async () => {
        const open = await createRemoteOpen();
        const protocolNode = await createNode({ keyByte: 0x33 });
        const { peerKey, pair } = attachPeer(protocolNode, {});
        mockTerminalResponder(protocolNode);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            type: 'neg_close',
            sessionId: open.sessionId,
            windowSeq: open.windowSeq,
            round: 1,
            outcome: 'busy',
        }));
        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, {
            ...open,
            sessionId: 'retry-before-deadline',
        }));

        expect(pair.connectionA.destroyed).toBe(false);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey)?.activeSession,
        )).toEqual({ mode: 'negentropy', sessionId: 'retry-before-deadline' });
        expect(decodeWrites(pair)).not.toContainEqual(expect.objectContaining({
            type: 'neg_close',
            sessionId: 'retry-before-deadline',
        }));
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getSyncStatsSnapshot(),
        )).toMatchObject({ negentropy: { sessionsFailed: 0 } });
    });

    it('rejects a same-session open that conflicts with the local initiator role', async () => {
        const protocolNode = await createNode();
        const { peerKey, pair } = attachPeer(protocolNode, {});
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.maybeStartPeerSync(peerKey),
        );
        const open = decodeWrites(pair).find(message => message.type === 'neg_open')!;

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(peerKey, open));

        expect(pair.connectionA.destroyed).toBe(true);
        expect(protocolNode.node.run(
            () => protocolNode.node.mediator.__test.getConnectionState(peerKey),
        )).toBeNull();
    });

    it('imports queue gossip, excludes its source locally, and filters known operations', async () => {
        const [knownOperation, newOperation] = await makeOperations(2);
        const protocolNode = await createNode({ keyByte: 0x44 });
        const source = attachPeer(protocolNode, { peerKeyByte: 0x11 });
        const excluded = attachPeer(protocolNode, { peerKeyByte: 0x22 });
        const recipient = attachPeer(protocolNode, { peerKeyByte: 0x33 });

        const queueMessage = {
            type: 'queue',
            operations: [knownOperation],
        };
        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(source.peerKey, queueMessage),
        );
        await eventually(async () => await protocolNode.store.has(knownOperation.signature!.hash));

        expect(source.pair.transcript).toHaveLength(0);
        expect(excluded.pair.transcript.map(entry => entry.messageType)).toEqual(['queue']);
        expect(recipient.pair.transcript.map(entry => entry.messageType)).toEqual(['queue']);
        expect(decodeWrites(excluded.pair)[0]).toMatchObject({
            operations: [knownOperation],
        });

        await protocolNode.node.run(
            () => protocolNode.node.mediator.__test.receiveMsg(source.peerKey, queueMessage),
        );
        expect(excluded.pair.transcript).toHaveLength(1);
        expect(recipient.pair.transcript).toHaveLength(1);

        await protocolNode.node.run(() => protocolNode.node.mediator.__test.receiveMsg(source.peerKey, {
            type: 'queue',
            operations: [knownOperation, newOperation],
        }));
        await eventually(async () => await protocolNode.store.has(newOperation.signature!.hash));

        const lastImport = protocolNode.node.gatekeeperClient.importBatch.mock.calls.at(-1)?.[0] ?? [];
        expect(lastImport.map(event => event.operation.signature?.hash)).toEqual([newOperation.signature!.hash]);
        expect(await protocolNode.store.count()).toBe(2);
        expect(decodeWrites(recipient.pair).at(-1)).toMatchObject({ operations: [newOperation] });
    });

});
