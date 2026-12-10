import type { WaitUntilReadyOptions } from '@mdip/common/utils';
import { EcdsaJwkPublic } from '@mdip/cipher/types';
import { IPFSClient } from "@mdip/ipfs/types";

export const MAX_OPERATION_PAGE_COUNT = 300;
export const MAX_OPERATION_PAGE_BYTES = 512 * 1024;
export const QUEUE_OPERATION_EXCEEDS_PAGE_LIMIT = 'queue_operation_exceeds_page_limit';

export interface QueueReadOptions {
    limit?: number;
    maxBytes?: number;
}

export interface JsonDbFile {
    dids: Record<string, GatekeeperEvent[]>
    queue?: Record<string, Operation[]>
    blocks?: Record<string, any>
    hashes?: Record<string, any>
    indexSeq?: number;
    indexChanges?: IndexChangeRecord[];
    indexEpoch?: string;
    lifecycle?: Record<string, DIDLifecycle>;
    expirationJobs?: Record<string, ExpirationJob>;
    lifecycleMetadata?: LifecycleMetadata;
}

export interface ImportBatchResult {
    queued: number;
    processed: number;
    rejected: number;
    total: number;
    rejectedIndices: number[];
    capacityDeferred?: number;
    capacityDeferredIndices?: number[];
    processedIndices?: number[];
}

export interface ProcessEventsResult {
    busy?: boolean;
    added?: number;
    merged?: number;
    rejected?: number;
    pending?: number;
    acceptedHashes?: string[];
    acceptedEvents?: GatekeeperEvent[];
    rejectedOperations?: Operation[];
    rejectedEvents?: GatekeeperEvent[];
    hasMore?: boolean;
    capacityDeferred?: number;
    capacityDeferredHashes?: string[];
}

export interface VerifyDbResult {
    total: number;
    verified: number;
    expired: number;
    invalid: number;
}

export interface ResolveDIDOptions {
    versionTime?: string;
    versionSequence?: number;
    confirm?: boolean;
    verify?: boolean;
}

export interface CheckDIDsResultByType {
    agents: number;
    assets: number;
    confirmed: number;
    unconfirmed: number;
    ephemeral: number;
    invalid: number;
}

export interface CheckDIDsResult {
    total: number;
    byType: CheckDIDsResultByType;
    byRegistry: Record<string, number>;
    byVersion: Record<string, number>;
    eventsQueue: GatekeeperEvent[];
}

export interface GetDIDOptions {
    dids?: string[];
    updatedAfter?: string;
    updatedBefore?: string;
    confirm?: boolean;
    verify?: boolean;
    resolve?: boolean;
}

export interface GatekeeperEvent {
    registry: string;
    time: string;
    ordinal?: number[];
    operation: Operation;
    did?: string;
    opid?: string;
    blockchain?: MdipRegistration;
}

export interface SetEventsOptions {
    operationEvents?: GatekeeperEvent[];
}

export type GenerateCID = (operation: unknown) => Promise<string>;
export type GenerateDID = (operation: Operation) => Promise<string>;
export type GetBlock = (registry: string, block?: BlockId) => Promise<BlockInfo | null>;
export type VerifyCreateOperation = (operation: Operation) => Promise<boolean>;
export type VerifyUpdateOperation = (operation: Operation, doc: MdipDocument) => Promise<boolean>;

export interface GenerateDocFromOperationOptions {
    defaultDID?: string;
    didPrefix?: string;
    generateCID?: GenerateCID;
    generateDID?: GenerateDID;
}

export interface ResolveDIDFromEventsParams {
    did?: string;
    events: GatekeeperEvent[];
    options?: ResolveDIDOptions;
    didPrefix?: string;
    generateCID?: GenerateCID;
    generateDID?: GenerateDID;
    getBlock?: GetBlock;
    verifyCreateOperation?: VerifyCreateOperation;
    verifyUpdateOperation?: VerifyUpdateOperation;
    now?: () => Date;
}

export type IndexExportMode = 'snapshot' | 'changes';

export type IndexChangeKind = 'did' | 'block';

export interface IndexChangeRecord {
    seq: number;
    kind: IndexChangeKind;
    did?: string;
    registry?: string;
    block?: BlockInfo;
    event?: GatekeeperEvent;
    removed?: boolean;
    lifecycleVersion?: number;
}

export interface IndexExportSnapshotRequest {
    mode: 'snapshot';
    cursor?: string | null;
    checkpointCursor?: string | null;
    limit?: number;
}

export interface IndexExportChangesRequest {
    mode: 'changes';
    cursor?: string | null;
    limit?: number;
    includeOperations?: boolean;
    includeDIDHistories?: boolean;
}

export type IndexExportRequest = IndexExportSnapshotRequest | IndexExportChangesRequest;

export interface IndexExportSnapshotOptions {
    cursor?: string | null;
    checkpointCursor?: string | null;
    limit?: number;
}

export interface IndexExportChangesOptions {
    cursor?: string | null;
    limit?: number;
    includeOperations?: boolean;
    includeDIDHistories?: boolean;
}

export interface IndexExportDIDRecord {
    did: string;
    events: GatekeeperEvent[];
    removed?: boolean;
}

export interface IndexExportBlockRecord {
    registry: string;
    block: BlockInfo;
    removed?: boolean;
}

export interface IndexExportOperationRecord {
    seq: number;
    did: string;
    event: GatekeeperEvent;
    operationHash?: string;
}

export interface IndexExportRemovedOperationRecord {
    seq: number;
    did: string;
    operationHash: string;
}

export interface IndexExportBaseResponse {
    indexEpoch: string;
    cursor: string | null;
    hasMore: boolean;
    dids: IndexExportDIDRecord[];
    blocks: IndexExportBlockRecord[];
    operations?: IndexExportOperationRecord[];
    removedOperations?: IndexExportRemovedOperationRecord[];
}

export interface IndexExportSnapshotResponse extends IndexExportBaseResponse {
    mode: 'snapshot';
    checkpointCursor: string | null;
}

export interface IndexExportChangesResponse extends IndexExportBaseResponse {
    mode: 'changes';
    checkpointCursor: string | null;
}

export type IndexExportResponse = IndexExportSnapshotResponse | IndexExportChangesResponse;

export interface DIDLifecycle {
    suffix: string;
    did: string;
    revision: string;
    type?: 'agent' | 'asset';
    expiresAt?: number;
    controller?: string;
    unresolved?: boolean;
    controllerUnknown?: boolean;
}

export interface ExpirationJob extends DIDLifecycle {
    dependentCursor?: string;
}

export interface LifecycleMetadata {
    version: number;
    epoch: string;
    complete: boolean;
    checkedCursor: string;
    backfillCursor?: string;
}

export interface DueDIDCursor {
    expiresAt: number;
    suffix: string;
}

export interface DeleteEventsOptions {
    epoch: string;
    revision: string;
}

export interface ExpirationContinuation {
    epoch: string;
    cutoff: number;
    dueCursor?: DueDIDCursor;
    jobCursor?: string;
    dueComplete: boolean;
    jobsComplete: boolean;
    next?: 'due' | 'job';
}

export interface CollectExpiredDIDsOptions {
    limit?: number;
    continuation?: ExpirationContinuation;
}

export interface CollectExpiredDIDsResult {
    examined: number;
    expired: number;
    deferred: number;
    hasMore: boolean;
    continuation?: ExpirationContinuation;
}

export interface GatekeeperDb {
    start(): Promise<void>;
    stop(): Promise<void>;
    isReady(): Promise<boolean>;
    resetDb(): Promise<void | number | JsonDbFile>;
    addEvent(did: string, event: GatekeeperEvent): Promise<void | number>;
    addEventAndQueue(did: string, event: GatekeeperEvent, queueRegistries: string[]): Promise<void | number>;
    getEvents(did: string): Promise<GatekeeperEvent[]>;
    setEvents(did: string, events: GatekeeperEvent[], options?: SetEventsOptions): Promise<number | void>;
    deleteEvents(did: string, expected?: DeleteEventsOptions): Promise<void | number>;
    initializeLifecycleIndex(): Promise<void>;
    getLifecycleMetadata(): Promise<LifecycleMetadata>;
    getLifecycle(did: string): Promise<DIDLifecycle | null>;
    getDueDIDs(cutoff: number, limit: number, after?: DueDIDCursor): Promise<DIDLifecycle[]>;
    getControlledDIDs(controller: string, limit: number, after?: string): Promise<DIDLifecycle[]>;
    hasUnresolvedLifecycle(): Promise<boolean>;
    getExpirationJob(suffix: string): Promise<ExpirationJob | null>;
    getExpirationJobs(limit: number, after?: string): Promise<ExpirationJob[]>;
    saveExpirationJob(suffix: string, job: ExpirationJob | null): Promise<void>;
    getAllKeys(): Promise<string[]>;
    queueOperation(registry: string, op: Operation): Promise<number>;
    getQueue(registry: string, limit?: number): Promise<Operation[]>;
    clearQueue(registry: string, batch: Operation[]): Promise<boolean>;
    addBlock(registry: string, blockInfo: BlockInfo): Promise<boolean>;
    getBlock(registry: string, blockId?: BlockId): Promise<BlockInfo | null>;
    exportIndexSnapshot(options?: IndexExportSnapshotOptions): Promise<IndexExportResponse>;
    exportIndexChanges(options?: IndexExportChangesOptions): Promise<IndexExportResponse>;
}

export interface GatekeeperOptions {
    db: GatekeeperDb,
    ipfs?: IPFSClient,
    console?: typeof console,
    didPrefix?: string,
    maxOpBytes?: number,
    maxQueueSize?: number,
    registries?: string[],
    ipfsEnabled?: boolean,
    verifySignatureDigest?: (hash: string, signature: string, key: EcdsaJwkPublic) => boolean | Promise<boolean>,
}

export interface CheckDIDsOptions {
    chatty?: boolean;
    dids?: string[];
}

export interface ImportEventsResult {
    added: number;
    merged: number;
    rejected: number;
    acceptedHashes: string[];
    acceptedEvents: GatekeeperEvent[];
    rejectedOperations?: Operation[];
}

export interface GatekeeperClientOptions extends WaitUntilReadyOptions {
    url?: string;
    console?: typeof console;
    timeoutMs?: number;
    waitUntilReady?: boolean;
}

export interface GetStatusResult {
    uptimeSeconds: number;
    eventsQueue: EventQueueStatus;
    memoryUsage: NodeJS.MemoryUsage;
}

export interface EventQueueStatus {
    staged: number;
    pending: number;
    processing: number;
    total: number;
    active: boolean;
}

export interface StatusRequestOptions {
    timeoutMs?: number;
    maxResponseBytes?: number;
    signal?: AbortSignal;
}

export interface GatekeeperInterface {
    listRegistries(): Promise<string[]>;
    resetDb(): Promise<boolean>;
    verifyDb(options?: { chatty?: boolean }): Promise<VerifyDbResult>;
    createDID(operation: Operation): Promise<string>;
    resolveDID(did: string, options?: ResolveDIDOptions): Promise<MdipDocument>;
    updateDID(operation: Operation): Promise<boolean>;
    deleteDID(operation: Operation): Promise<boolean>;
    getDIDs(options?: GetDIDOptions): Promise<string[] | MdipDocument[]>;
    exportDIDs(dids?: string[]): Promise<GatekeeperEvent[][]>;
    importDIDs(dids: GatekeeperEvent[][]): Promise<ImportBatchResult>;
    removeDIDs(dids: string[]): Promise<boolean>;
    exportBatch(dids?: string[]): Promise<GatekeeperEvent[]>;
    importBatch(batch: GatekeeperEvent[], expectedIndexEpoch?: string): Promise<ImportBatchResult>;
    processEvents(expectedIndexEpoch?: string): Promise<ProcessEventsResult>;
    getQueue(registry: string, options?: QueueReadOptions): Promise<Operation[]>;
    clearQueue(registry: string, events: Operation[] | string[], expectedIndexEpoch?: string): Promise<boolean>;
    addData(data: Buffer): Promise<string>;
    getData(cid: string): Promise<Buffer | null>;
    addJSON(json: object): Promise<string>;
    getJSON(cid: string): Promise<object | null>;
    addText(text: string): Promise<string>;
    getText(cid: string): Promise<string | null>;
    getBlock(registry: string, block?: BlockId): Promise<BlockInfo | null>;
    addBlock(registry: string, block: BlockInfo): Promise<boolean>;
    generateDID(operation: Operation): Promise<string>;
}

export interface MdipRegistration {
    height?: number;
    index?: number;
    txid?: string;
    batch?: string;
    opidx?: number;
}

export interface Mdip {
    version: number;
    type: 'agent' | 'asset';
    registry: string;
    validUntil?: string;
    prefix?: string;
    opid?: string;
    registration?: MdipRegistration;
    created?: string;
}

export interface DocumentMetadata {
    created?: string;
    updated?: string;
    canonicalId?: string;
    versionId?: string;
    version?: string;
    confirmed?: boolean;
    deactivated?: boolean;
    deleted?: string;
    timestamp?: any;
}

export interface MdipDocument {
    didDocument?: {
        '@context'?: string[];
        id?: string;
        controller?: string,
        verificationMethod?: Array<{
            id?: string,
            controller?: string,
            type?: string,
            publicKeyJwk?: EcdsaJwkPublic,
        }>,
        authentication?: string[],
    },
    didDocumentMetadata?: DocumentMetadata,
    didResolutionMetadata?: {
        contentType?: string;
        retrieved?: string;
        error?: string;
    },
    didDocumentData?: unknown,
    mdip?: Mdip,
}

export interface Signature {
    signer?: string;
    signed: string;
    hash: string;
    value: string;
}

export interface Operation {
    type: 'create' | 'update' | 'delete';
    created?: string;
    signature?: Signature;
    mdip?: Mdip;
    publicJwk?: EcdsaJwkPublic;
    controller?: string;
    doc?: MdipDocument;
    previd?: string;
    did?: string,
    data?: unknown;
    blockid?: string;
}

export type BlockId = number | string;

export interface BlockInfo {
    height: number;
    hash: string;
    time: number;
}
