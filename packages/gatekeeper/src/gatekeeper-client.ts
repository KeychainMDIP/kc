import axiosModule, { AxiosError, type AxiosInstance, type AxiosResponse, type AxiosStatic } from 'axios';
import { childLogger, createConsoleLogger, type LoggerLike } from '@mdip/common/logger';
import { isRetryableHttpError, waitForTimeout } from '@mdip/common/utils';
import {
    BlockId,
    BlockInfo,
    GatekeeperClientOptions,
    GatekeeperInterface,
    GatekeeperEvent,
    GetStatusResult,
    StatusRequestOptions,
    Operation,
    MdipDocument,
    ResolveDIDOptions,
    GetDIDOptions,
    ImportBatchResult,
    IndexExportRequest,
    IndexExportResponse,
    ProcessEventsResult,
    QueueReadOptions,
    VerifyDbResult,
} from './types.js';

const VERSION = '/api/v1';
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

function throwError(error: AxiosError | any): never {
    if (error.response) {
        throw error.response.data;
    }
    throw error.message;
}

async function requestData<R extends AxiosResponse>(send: () => Promise<R>): Promise<R['data']> {
    try {
        return (await send()).data;
    } catch (error) {
        throwError(error);
    }
}

export default class GatekeeperClient implements GatekeeperInterface {
    private API: string;
    private axios: AxiosInstance;
    private log: LoggerLike = childLogger({ service: 'gatekeeper-client' });

    // Factory method
    static async create(options: GatekeeperClientOptions): Promise<GatekeeperClient> {
        const gatekeeper = new GatekeeperClient();
        await gatekeeper.connect(options);
        return gatekeeper;
    }

    constructor() {
        const axios =
            (axiosModule as AxiosStatic & { default?: AxiosInstance })?.default ??
            (axiosModule as AxiosInstance);

        this.API = VERSION;
        this.axios = axios.create({ timeout: DEFAULT_REQUEST_TIMEOUT_MS });
    }

    addCustomHeader(header: string, value: string): void {
        this.axios.defaults.headers.common[header] = value;
    }

    removeCustomHeader(header: string): void {
        delete this.axios.defaults.headers.common[header];
    }

    async connect(options?: GatekeeperClientOptions) {
        const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new Error('timeoutMs must be a positive finite number');
        }

        this.axios.defaults.signal = options?.signal;
        this.axios.defaults.timeout = timeoutMs;

        if (options?.url) {
            this.API = `${options.url}${VERSION}`;
        }

        // Only used for unit testing
        // TBD replace console with a real logging package
        if (options?.console) {
            this.log = createConsoleLogger(options.console);
        }

        if (options?.waitUntilReady) {
            await this.waitUntilReady(options);
        }
    }

    async waitUntilReady(options: GatekeeperClientOptions) {
        let { intervalSeconds = 5, chatty = false, becomeChattyAfter = 0, maxRetries = 0 } = options;
        let ready = false;
        let retries = 0;

        if (chatty) {
            this.log.info(`Connecting to gatekeeper at ${this.API}`);
        }

        while (!ready) {
            ready = await this.isReady(options.signal);

            retries += 1;

            if (!ready && maxRetries > 0 && retries > maxRetries) {
                throw new Error(`Gatekeeper did not become ready after ${retries} attempts`);
            }

            if (!ready) {
                if (chatty) {
                    this.log.debug('Waiting for Gatekeeper to be ready...');
                }
                await waitForTimeout(intervalSeconds * 1000, options.signal);
            }

            if (!chatty && becomeChattyAfter > 0 && retries > becomeChattyAfter) {
                this.log.info(`Connecting to gatekeeper at ${this.API}`);
                chatty = true;
            }
        }

        if (chatty) {
            this.log.info('Gatekeeper service is ready!');
        }
    }

    async listRegistries(): Promise<string[]> {
        return requestData(() => this.axios.get(`${this.API}/registries`));
    }

    async resetDb(): Promise<boolean> {
        return requestData(() => this.axios.get(`${this.API}/db/reset`));
    }

    async verifyDb(): Promise<VerifyDbResult> {
        return requestData(() => this.axios.get(`${this.API}/db/verify`));
    }

    async isReady(signal?: AbortSignal): Promise<boolean> {
        try {
            const response = await this.axios.get(`${this.API}/ready`, signal ? { signal } : undefined);
            return response.data;
        }
        catch (error) {
            if (isRetryableHttpError(error)) {
                return false;
            }
            throw error;
        }
    }

    async getVersion(): Promise<number> {
        return requestData(() => this.axios.get(`${this.API}/version`));
    }

    async getStatus(options: StatusRequestOptions = {}): Promise<GetStatusResult> {
        for (const value of [options.timeoutMs, options.maxResponseBytes]) {
            if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
                throw new Error('Status request limits must be positive safe integers');
            }
        }
        return requestData(() => this.axios.get(`${this.API}/status`, {
            timeout: options.timeoutMs,
            maxContentLength: options.maxResponseBytes,
            ...(options.signal ? { signal: options.signal } : {}),
        }));
    }

    async createDID(operation: Operation): Promise<string> {
        return requestData(() => this.axios.post(`${this.API}/did`, operation));
    }

    async resolveDID(did: string, options?: ResolveDIDOptions): Promise<MdipDocument> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/did/${did}?${queryParams.toString()}`);
                return response.data;
            }
            else {
                const response = await this.axios.get(`${this.API}/did/${did}`);
                return response.data;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    // eslint-disable-next-line sonarjs/no-identical-functions
    async updateDID(operation: Operation): Promise<boolean> {
        return requestData(() => this.axios.post(`${this.API}/did`, operation));
    }

    // eslint-disable-next-line sonarjs/no-identical-functions
    async deleteDID(operation: Operation): Promise<boolean> {
        return requestData(() => this.axios.post(`${this.API}/did`, operation));
    }

    async getDIDs(options?: GetDIDOptions): Promise<string[] | MdipDocument[]> {
        return requestData(() => this.axios.post(`${this.API}/dids`, options));
    }

    async exportDIDs(dids?: string[]): Promise<GatekeeperEvent[][]> {
        return requestData(() => this.axios.post(`${this.API}/dids/export`, { dids }));
    }

    async importDIDs(dids: GatekeeperEvent[][]): Promise<ImportBatchResult> {
        return requestData(() => this.axios.post(`${this.API}/dids/import`, dids));
    }

    async exportIndex(request: IndexExportRequest): Promise<IndexExportResponse> {
        return requestData(() => this.axios.post(`${this.API}/index/export`, request));
    }

    async exportBatch(dids?: string[]): Promise<GatekeeperEvent[]> {
        return requestData(() => this.axios.post(`${this.API}/batch/export`, { dids }));
    }

    async importBatch(batch: GatekeeperEvent[], expectedIndexEpoch?: string): Promise<ImportBatchResult> {
        return requestData(() => this.axios.post(`${this.API}/batch/import`, batch,
            expectedIndexEpoch === undefined ? undefined : {
                headers: { 'X-MDIP-Index-Epoch': expectedIndexEpoch },
            }));
    }

    async removeDIDs(dids: string[]): Promise<boolean> {
        return requestData(() => this.axios.post(`${this.API}/dids/remove`, dids));
    }

    async getQueue(registry: string, options: QueueReadOptions = {}): Promise<Operation[]> {
        return requestData(() => this.axios.get(`${this.API}/queue/${registry}`, { params: options }));
    }

    async clearQueue(registry: string, events: Operation[] | string[], expectedIndexEpoch?: string): Promise<boolean> {
        return requestData(() => this.axios.post(`${this.API}/queue/${registry}/clear`, events,
            expectedIndexEpoch === undefined ? undefined : {
                headers: { 'X-MDIP-Index-Epoch': expectedIndexEpoch },
            }));
    }

    async processEvents(expectedIndexEpoch?: string): Promise<ProcessEventsResult> {
        return requestData(() => this.axios.post(`${this.API}/events/process`, undefined,
            expectedIndexEpoch === undefined ? undefined : {
                headers: { 'X-MDIP-Index-Epoch': expectedIndexEpoch },
            }));
    }

    async addJSON(data: object): Promise<string> {
        return requestData(() => this.axios.post(`${this.API}/cas/json`, data));
    }

    async getJSON(cid: string): Promise<object> {
        return requestData(() => this.axios.get(`${this.API}/cas/json/${cid}`));
    }

    async addText(data: string): Promise<string> {
        return requestData(() => this.axios.post(`${this.API}/cas/text`, data, {
            headers: {
                'Content-Type': 'text/plain'
            }
        }));
    }

    async getText(cid: string): Promise<string> {
        return requestData(() => this.axios.get(`${this.API}/cas/text/${cid}`));
    }

    async addData(data: Buffer): Promise<string> {
        return requestData(() => this.axios.post(`${this.API}/cas/data`, data, {
            headers: {
                'Content-Type': 'application/octet-stream'
            }
        }));
    }

    async getData(cid: string): Promise<Buffer> {
        try {
            const response = await this.axios.get(`${this.API}/cas/data/${cid}`, {
                responseType: 'arraybuffer'
            });
            return Buffer.from(response.data);
        } catch (error) {
            const axiosError = error as AxiosError;
            if (axiosError.response && axiosError.response.data instanceof Uint8Array) {
                const textDecoder = new TextDecoder();
                const errorMessage = textDecoder.decode(axiosError.response.data);
                axiosError.response.data = JSON.parse(errorMessage);
            }
            throwError(axiosError);
        }
    }

    async getBlock(registry: string, block?: BlockId): Promise<BlockInfo | null> {
        try {
            const url = block !== undefined
                ? `${this.API}/block/${registry}/${block}`
                : `${this.API}/block/${registry}/latest`;
            const response = await this.axios.get(url);
            return response.data;
        } catch (error) {
            throwError(error);
        }
    }

    async addBlock(registry: string, block: BlockInfo): Promise<boolean> {
        return requestData(() => this.axios.post(`${this.API}/block/${registry}`, block));
    }

    async generateDID(operation: Operation): Promise<string> {
        return requestData(() => this.axios.post(`${this.API}/did/generate`, operation));
    }
}
