import {
    MdipDocument,
    ResolveDIDOptions,
} from '@mdip/gatekeeper/types';
import {
    Challenge,
    ChallengeResponse,
    CheckWalletResult,
    CreateAssetOptions,
    DmailItem,
    DmailMessage,
    FileAssetOptions,
    CreateResponseOptions,
    EncryptOptions,
    FileAsset,
    FixWalletResult,
    Group,
    GroupVault,
    GroupVaultOptions,
    ImageAsset,
    IssueCredentialsOptions,
    KeymasterClientOptions,
    KeymasterInterface,
    NoticeMessage,
    PaymentInfo,
    PaymentInfoInput,
    Poll,
    PublishChallengeReceiptOptions,
    StoredWallet,
    VerifiableCredential,
    ViewPollResult,
    WaitUntilReadyOptions,
    WalletFile,
    WalletEncFile,
} from './types.js'

import { Buffer } from 'buffer';
import axiosModule, { AxiosError, type AxiosInstance, type AxiosStatic } from 'axios';
import { requestData, throwError } from './http.js';
import { childLogger, createConsoleLogger, type LoggerLike } from '@mdip/common/logger';
import { isRetryableHttpError, waitForTimeout } from '@mdip/common/utils';

const VERSION = '/api/v1';
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export default class KeymasterClient implements KeymasterInterface {
    private API: string = "/api/v1";
    private axios: AxiosInstance;
    private log: LoggerLike = childLogger({ service: 'keymaster-client' });

    constructor() {
        const axios =
            (axiosModule as AxiosStatic & { default?: AxiosInstance })?.default ??
            (axiosModule as AxiosInstance);

        this.axios = axios.create({ timeout: DEFAULT_REQUEST_TIMEOUT_MS });
    }

    // Factory method
    static async create(options: KeymasterClientOptions): Promise<KeymasterClient> {
        const keymaster = new KeymasterClient();
        await keymaster.connect(options);
        return keymaster;
    }

    async connect(options: KeymasterClientOptions = {}): Promise<void> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new Error('timeoutMs must be a positive finite number');
        }

        this.axios.defaults.signal = options.signal;
        this.axios.defaults.timeout = timeoutMs;

        if (options.url) {
            this.API = `${options.url}${VERSION}`;
        }

        // Only used for unit testing
        // TBD replace console with a real logging package
        if (options.console) {
            this.log = createConsoleLogger(options.console);
        }

        if (options.waitUntilReady) {
            await this.waitUntilReady(options);
        }
    }

    async waitUntilReady(options: WaitUntilReadyOptions = {}): Promise<void> {
        let { intervalSeconds = 5, chatty = false, becomeChattyAfter = 0, maxRetries = 0 } = options;
        let ready = false;
        let retries = 0;

        if (chatty) {
            this.log.info(`Connecting to Keymaster at ${this.API}`);
        }

        while (!ready) {
            ready = await this.isReady(options.signal);

            retries += 1;

            if (!ready && maxRetries > 0 && retries > maxRetries) {
                throw new Error(`Keymaster did not become ready after ${retries} attempts`);
            }

            if (!ready) {
                if (chatty) {
                    this.log.debug('Waiting for Keymaster to be ready...');
                }
                await waitForTimeout(intervalSeconds * 1000, options.signal);
            }

            if (!chatty && becomeChattyAfter > 0 && retries > becomeChattyAfter) {
                this.log.info(`Connecting to Keymaster at ${this.API}`);
                chatty = true;
            }
        }

        if (chatty) {
            this.log.info('Keymaster service is ready!');
        }
    }

    async isReady(signal?: AbortSignal): Promise<boolean> {
        try {
            const response = await this.axios.get(`${this.API}/ready`, signal ? { signal } : undefined);
            return response.data.ready;
        }
        catch (error) {
            if (isRetryableHttpError(error)) {
                return false;
            }
            throw error;
        }
    }

    async loadWallet(): Promise<WalletFile> {
        const result = await requestData(() => this.axios.get(`${this.API}/wallet`));
        return result.wallet;
    }

    async saveWallet(
        wallet: StoredWallet,
        overwrite?: boolean
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/wallet`, { wallet, overwrite }));
        return result.ok;
    }

    async newWallet(
        mnemonic?: string,
        overwrite = false
    ): Promise<WalletFile> {
        const result = await requestData(() => this.axios.post(`${this.API}/wallet/new`, { mnemonic, overwrite }));
        return result.wallet;
    }

    async backupWallet(): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/wallet/backup`));
        return result.ok;
    }

    async recoverWallet(did?: string): Promise<WalletFile> {
        const result = await requestData(() => this.axios.post(`${this.API}/wallet/recover`, { did }));
        return result.wallet;
    }

    async checkWallet(): Promise<CheckWalletResult> {
        const result = await requestData(() => this.axios.post(`${this.API}/wallet/check`));
        return result.check;
    }

    async fixWallet(): Promise<FixWalletResult> {
        const result = await requestData(() => this.axios.post(`${this.API}/wallet/fix`));
        return result.fix;
    }

    async decryptMnemonic(): Promise<string> {
        const result = await requestData(() => this.axios.get(`${this.API}/wallet/mnemonic`));
        return result.mnemonic;
    }

    async listRegistries(): Promise<string[]> {
        const result = await requestData(() => this.axios.get(`${this.API}/registries`));
        return result.registries;
    }

    async getCurrentId(): Promise<string | undefined> {
        const result = await requestData(() => this.axios.get(`${this.API}/ids/current`));
        return result.current;
    }

    async setCurrentId(name: string): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/ids/current`, { name }));
        return result.ok;
    }

    async listIds(): Promise<string[]> {
        const result = await requestData(() => this.axios.get(`${this.API}/ids`));
        return result.ids;
    }

    async rotateKeys(): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/keys/rotate`));
        return result.ok;
    }

    async encryptMessage(
        msg: string,
        receiver: string,
        options: EncryptOptions = {}
    ) {
        const result = await requestData(() => this.axios.post(`${this.API}/keys/encrypt/message`, { msg, receiver, options }));
        return result.did;
    }

    async decryptMessage(did: string): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/keys/decrypt/message`, { did }));
        return result.message;
    }

    async encryptJSON(
        json: unknown,
        receiver: string,
        options?: EncryptOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/keys/encrypt/json`, { json, receiver, options }));
        return result.did;
    }

    async decryptJSON(did: string): Promise<unknown> {
        const result = await requestData(() => this.axios.post(`${this.API}/keys/decrypt/json`, { did }));
        return result.json;
    }

    async createId(
        name: string,
        options?: { registry?: string }
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/ids`, { name, options }));
        return result.did;
    }

    public async removeId(id: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/ids/${encodeURIComponent(id)}`));
        return result.ok;
    }

    async renameId(
        id: string,
        name: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/ids/${encodeURIComponent(id)}/rename`, { name }));
        return result.ok;
    }

    async backupId(id?: string): Promise<boolean> {
        try {
            if (!id) {
                id = await this.getCurrentId();
            }
            const response = await this.axios.post(`${this.API}/ids/${encodeURIComponent(String(id))}/backup`);
            return response.data.ok;
        }
        catch (error) {
            throwError(error);
        }
    }

    async recoverId(did: string): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/ids/${encodeURIComponent(did)}/recover`));
        return result.recovered;
    }

    async listNames(): Promise<Record<string, string>> {
        const result = await requestData(() => this.axios.get(`${this.API}/names`));
        return result.names;
    }

    async addName(name: string, did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/names`, { name, did }));
        return result.ok;
    }

    async getName(name: string): Promise<string | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/names/${encodeURIComponent(name)}`));
        return result.did;
    }

    async removeName(name: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/names/${encodeURIComponent(name)}`));
        return result.ok;
    }

    async resolveDID(
        id: string,
        options?: ResolveDIDOptions
    ): Promise<MdipDocument> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/did/${encodeURIComponent(id)}?${queryParams.toString()}`);
                return response.data.docs;
            }
            else {
                const response = await this.axios.get(`${this.API}/did/${encodeURIComponent(id)}`);
                return response.data.docs;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async revokeDID(id: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/did/${encodeURIComponent(id)}`));
        return result.ok;
    }

    async createAsset(
        data: unknown,
        options?: CreateAssetOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/assets`, { data, options }));
        return result.did;
    }

    async cloneAsset(
        id: string,
        options?: CreateAssetOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/assets/${encodeURIComponent(id)}/clone`, { options }));
        return result.did;
    }

    async listAssets(owner?: string): Promise<string[]> {
        const result = await requestData(() => this.axios.get(`${this.API}/assets`, { params: { owner } }));
        return result.assets;
    }

    async resolveAsset(id: string, options?: ResolveDIDOptions): Promise<unknown | null> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/assets/${encodeURIComponent(id)}?${queryParams.toString()}`);
                return response.data.asset;
            }
            else {
                const response = await this.axios.get(`${this.API}/assets/${encodeURIComponent(id)}`);
                return response.data.asset;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async updateAsset(id: string, data: Record<string, unknown>): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/assets/${encodeURIComponent(id)}`, { data }));
        return result.ok;
    }

    async transferAsset(id: string, controller: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/assets/${encodeURIComponent(id)}/transfer`, { controller }));
        return result.ok;
    }

    async createChallenge(challenge: Challenge = {}, options: { registry?: string; validUntil?: string } = {}) {
        const result = await requestData(() => this.axios.post(`${this.API}/challenge`, { challenge, options }));
        return result.did;
    }

    async createPaymentInfo(input: PaymentInfoInput): Promise<PaymentInfo> {
        try {
            const response = await this.axios.post(`${this.API}/payment-info`, input);
            return response.data.paymentInfo;
        }
        catch (error) {
            throwError(error);
        }
    }

    async createResponse(
        challenge: string,
        options?: CreateResponseOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/response`, { challenge, options }));
        return result.did;
    }

    async verifyResponse(
        responseDID: string,
        options?: { retries?: number; delay?: number; publish?: boolean }
    ): Promise<ChallengeResponse> {
        const result = await requestData(() => this.axios.post(`${this.API}/response/verify`, { response: responseDID, options }));
        return result.verify;
    }

    async publishChallengeReceipts(
        responseDID: string,
        options?: PublishChallengeReceiptOptions
    ): Promise<string[]> {
        const result = await requestData(() => this.axios.post(`${this.API}/response/receipts`, { response: responseDID, options }));
        return result.dids;
    }

    async createGroup(
        name: string,
        options?: CreateAssetOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/groups`, { name, options }));
        return result.did;
    }

    async getGroup(group: string): Promise<Group | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/groups/${encodeURIComponent(group)}`));
        return result.group;
    }

    public async addGroupMember(
        group: string,
        member: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/groups/${encodeURIComponent(group)}/add`, { member }));
        return result.ok;
    }

    async removeGroupMember(
        group: string,
        member: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/groups/${encodeURIComponent(group)}/remove`, { member }));
        return result.ok;
    }

    async testGroup(
        group: string,
        member?: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/groups/${encodeURIComponent(group)}/test`, { member }));
        return result.test;
    }

    async listGroups(owner?: string): Promise<string[]> {
        try {
            if (owner) {
                const response = await this.axios.get(`${this.API}/groups?owner=${encodeURIComponent(owner)}`);
                return response.data.groups;
            }
            else {
                const response = await this.axios.get(`${this.API}/groups`);
                return response.data.groups;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async createSchema(
        schema?: unknown,
        options?: CreateAssetOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/schemas`, { schema, options }));
        return result.did;
    }

    async getSchema(id: string): Promise<unknown | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/schemas/${encodeURIComponent(id)}`));
        return result.schema;
    }

    async setSchema(
        id: string,
        schema: unknown
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/schemas/${encodeURIComponent(id)}`, { schema }));
        return result.ok;
    }

    async testSchema(id: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/schemas/${encodeURIComponent(id)}/test`));
        return result.test;
    }

    async listSchemas(owner?: string): Promise<string[]> {
        try {
            if (owner) {
                const response = await this.axios.get(`${this.API}/schemas?owner=${encodeURIComponent(owner)}`);
                return response.data.schemas;
            }
            else {
                const response = await this.axios.get(`${this.API}/schemas`);
                return response.data.schemas;
            }

        }
        catch (error) {
            throwError(error);
        }
    }

    async createTemplate(schemaId: string): Promise<Record<string, unknown>> {
        const result = await requestData(() => this.axios.post(`${this.API}/schemas/${encodeURIComponent(schemaId)}/template`));
        return result.template;
    }

    async testAgent(id: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/agents/${encodeURIComponent(id)}/test`));
        return result.test;
    }

    async bindCredential(
        schema: string,
        subject: string,
        options?: {
            validFrom?: string;
            validUntil?: string;
            credential?: Record<string, unknown>;
        }
    ): Promise<VerifiableCredential> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/bind`, { schema, subject, options }));
        return result.credential;
    }

    async issueCredential(
        credential: Partial<VerifiableCredential>,
        options?: IssueCredentialsOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/issued`, { credential, options }));
        return result.did;
    }

    async sendCredential(
        did: string,
        options?: CreateAssetOptions
    ): Promise<string | null> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/issued/${encodeURIComponent(did)}/send`, { options }));
        return result.did;
    }

    async updateCredential(
        did: string,
        credential: VerifiableCredential
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/issued/${encodeURIComponent(did)}`, { credential }));
        return result.ok;
    }

    async listCredentials(id?: string): Promise<string[]> {
        const result = await requestData(() => this.axios.get(`${this.API}/credentials/held`, { params: { id } }));
        return result.held;
    }

    async acceptCredential(did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/held`, { did }));
        return result.ok;
    }

    async getCredential(did: string): Promise<VerifiableCredential | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/credentials/held/${encodeURIComponent(did)}`));
        return result.credential;
    }

    async removeCredential(did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/credentials/held/${encodeURIComponent(did)}`));
        return result.ok;
    }

    async publishCredential(
        did: string,
        options?: { reveal?: boolean }
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/held/${encodeURIComponent(did)}/publish`, { options }));
        return result.ok;
    }

    async unpublishCredential(did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/credentials/held/${encodeURIComponent(did)}/unpublish`));
        return result.ok;
    }

    async listIssued(issuer?: string): Promise<string[]> {
        const result = await requestData(() => this.axios.get(`${this.API}/credentials/issued`, { params: { issuer } }));
        return result.issued;
    }

    async revokeCredential(did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/credentials/issued/${encodeURIComponent(did)}`));
        return result.ok;
    }

    async pollTemplate(): Promise<Poll> {
        const result = await requestData(() => this.axios.get(`${this.API}/templates/poll`));
        return result.template;
    }

    async createPoll(
        poll: Poll,
        options?: CreateAssetOptions
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/polls`, { poll, options }));
        return result.did;
    }

    public async getPoll(pollId: string): Promise<Poll | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/polls/${encodeURIComponent(pollId)}`));
        return result.poll;
    }

    async viewPoll(pollId: string): Promise<ViewPollResult> {
        const result = await requestData(() => this.axios.get(`${this.API}/polls/${encodeURIComponent(pollId)}/view`));
        return result.poll;
    }

    async votePoll(
        pollId: string,
        vote: number,
        options?: {
            spoil?: boolean;
            registry?: string;
            validUntil?: string
        }
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/polls/${encodeURIComponent(pollId)}/vote`, { vote, options }));
        return result.did;
    }

    async updatePoll(ballot: string): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/polls/update`, { ballot }));
        return result.ok;
    }

    async publishPoll(
        pollId: string,
        options?: { reveal?: boolean }
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/polls/${encodeURIComponent(pollId)}/publish`, { options }));
        return result.ok;
    }

    async unpublishPoll(pollId: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/polls/${encodeURIComponent(pollId)}/unpublish`));
        return result.ok;
    }

    async createImage(
        data: Buffer,
        options: CreateAssetOptions = {}
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/images`, data, {
            headers: {
                // eslint-disable-next-line
                'Content-Type': 'application/octet-stream',
                'X-Options': JSON.stringify(options), // Pass options as a custom header
            }
        }));
        return result.did;
    }

    async updateImage(
        id: string,
        data: Buffer
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/images/${encodeURIComponent(id)}`, data, {
            headers: {
                'Content-Type': 'application/octet-stream'
            }
        }));
        return result.ok;
    }

    async getImage(id: string): Promise<ImageAsset | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/images/${encodeURIComponent(id)}`));
        return result.image;
    }

    async testImage(id: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/images/${encodeURIComponent(id)}/test`));
        return result.test;
    }

    async createDocument(
        data: Buffer,
        options: FileAssetOptions = {}
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/documents`, data, {
            headers: {
                'Content-Type': 'application/octet-stream',
                'X-Options': JSON.stringify(options), // Pass options as a custom header
            }
        }));
        return result.did;
    }

    async updateDocument(
        id: string,
        data: Buffer,
        options: FileAssetOptions = {}
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/documents/${encodeURIComponent(id)}`, data, {
            headers: {
                'Content-Type': 'application/octet-stream',
                'X-Options': JSON.stringify(options), // Pass options as a custom header
            }
        }));
        return result.ok;
    }

    async getDocument(id: string): Promise<FileAsset | null> {
        const result = await requestData(() => this.axios.get(`${this.API}/documents/${encodeURIComponent(id)}`));
        return result.document;
    }

    async testDocument(id: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/documents/${encodeURIComponent(id)}/test`));
        return result.test;
    }

    async createGroupVault(options: GroupVaultOptions = {}): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/groupVaults`, { options }));
        return result.did;
    }

    async getGroupVault(id: string, options?: ResolveDIDOptions): Promise<GroupVault> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/groupVaults/${encodeURIComponent(id)}?${queryParams.toString()}`);
                return response.data.groupVault;
            }
            else {
                const response = await this.axios.get(`${this.API}/groupVaults/${encodeURIComponent(id)}`);
                return response.data.groupVault;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async testGroupVault(id: string, options?: ResolveDIDOptions): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/groupVaults/${encodeURIComponent(id)}/test`, { options }));
        return result.test;
    }

    async addGroupVaultMember(
        vaultId: string,
        memberId: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/members`, { memberId }));
        return result.ok;
    }

    async removeGroupVaultMember(
        vaultId: string,
        memberId: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/members/${encodeURIComponent(memberId)}`));
        return result.ok;
    }

    async listGroupVaultMembers(vaultId: string): Promise<Record<string, any>> {
        const result = await requestData(() => this.axios.get(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/members`));
        return result.members;
    }

    async addGroupVaultItem(
        vaultId: string,
        name: string,
        buffer: Buffer
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/items`, buffer, {
            headers: {
                // eslint-disable-next-line
                'Content-Type': 'application/octet-stream',
                'X-Options': JSON.stringify({ name }), // Pass name as a custom header
            }
        }));
        return result.ok;
    }

    async removeGroupVaultItem(
        vaultId: string,
        name: string
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(name)}`));
        return result.ok;
    }

    async listGroupVaultItems(vaultId: string, options?: ResolveDIDOptions): Promise<Record<string, any>> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/items?${queryParams.toString()}`);
                return response.data.items;
            }
            else {
                const response = await this.axios.get(`${this.API}/groupVaults/${encodeURIComponent(vaultId)}/items`);
                return response.data.items;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async getGroupVaultItem(vaultId: string, name: string, options?: ResolveDIDOptions): Promise<Buffer | null> {
        try {
            let url = `${this.API}/groupVaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(name)}`;
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                url += `?${queryParams.toString()}`;
            }

            const response = await this.axios.get(url, {
                responseType: 'arraybuffer'
            });

            if (!response.data || (Buffer.isBuffer(response.data) && response.data.length === 0)) {
                return null;
            }

            return Buffer.from(response.data);
        } catch (error) {
            const axiosError = error as AxiosError;

            // Return null for 404 Not Found
            if (axiosError.response && axiosError.response.status === 404) {
                return null;
            }

            if (axiosError.response && axiosError.response.data instanceof Uint8Array) {
                const textDecoder = new TextDecoder();
                const errorMessage = textDecoder.decode(axiosError.response.data);
                axiosError.response.data = JSON.parse(errorMessage);
            }
            throwError(axiosError);
        }
    }

    async listDmail(): Promise<Record<string, DmailItem>> {
        const result = await requestData(() => this.axios.get(`${this.API}/dmail`));
        return result.dmail;
    }

    async createDmail(
        message: DmailMessage,
        options: GroupVaultOptions = {}
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/dmail`, { message, options }));
        return result.did;
    }

    async updateDmail(
        did: string,
        message: DmailMessage
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/dmail/${encodeURIComponent(did)}`, { message }));
        return result.ok;
    }

    async sendDmail(did: string): Promise<string | null> {
        const result = await requestData(() => this.axios.post(`${this.API}/dmail/${encodeURIComponent(did)}/send`));
        return result.did;
    }

    async fileDmail(
        did: string,
        tags: string[]
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/dmail/${encodeURIComponent(did)}/file`, { tags }));
        return result.ok;
    }

    async removeDmail(did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/dmail/${encodeURIComponent(did)}`));
        return result.ok;
    }

    async getDmailMessage(did: string, options?: ResolveDIDOptions): Promise<DmailMessage | null> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/dmail/${encodeURIComponent(did)}?${queryParams.toString()}`);
                return response.data.message;
            }
            else {
                const response = await this.axios.get(`${this.API}/dmail/${encodeURIComponent(did)}`);
                return response.data.message;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async listDmailAttachments(did: string, options?: ResolveDIDOptions): Promise<Record<string, any>> {
        try {
            if (options) {
                const queryParams = new URLSearchParams(options as Record<string, string>);
                const response = await this.axios.get(`${this.API}/dmail/${encodeURIComponent(did)}/attachments?${queryParams.toString()}`);
                return response.data.attachments;
            }
            else {
                const response = await this.axios.get(`${this.API}/dmail/${encodeURIComponent(did)}/attachments`);
                return response.data.attachments;
            }
        }
        catch (error) {
            throwError(error);
        }
    }

    async addDmailAttachment(did: string, name: string, buffer: Buffer): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/dmail/${encodeURIComponent(did)}/attachments`, buffer, {
            headers: {
                // eslint-disable-next-line
                'Content-Type': 'application/octet-stream',
                'X-Options': JSON.stringify({ name }), // Pass name as a custom header
            }
        }));
        return result.ok;
    }

    async removeDmailAttachment(did: string, name: string): Promise<boolean> {
        const result = await requestData(() => this.axios.delete(`${this.API}/dmail/${encodeURIComponent(did)}/attachments/${encodeURIComponent(name)}`));
        return result.ok;
    }

    async getDmailAttachment(did: string, name: string): Promise<Buffer | null> {
        try {
            const response = await this.axios.get(`${this.API}/dmail/${encodeURIComponent(did)}/attachments/${encodeURIComponent(name)}`, {
                responseType: 'arraybuffer'
            });

            if (!response.data || (Buffer.isBuffer(response.data) && response.data.length === 0)) {
                return null;
            }

            return Buffer.from(response.data);
        } catch (error) {
            const axiosError = error as AxiosError;

            // Return null for 404 Not Found
            if (axiosError.response && axiosError.response.status === 404) {
                return null;
            }

            if (axiosError.response && axiosError.response.data instanceof Uint8Array) {
                const textDecoder = new TextDecoder();
                const errorMessage = textDecoder.decode(axiosError.response.data);
                axiosError.response.data = JSON.parse(errorMessage);
            }
            throwError(axiosError);
        }
    }

    async importDmail(did: string): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/dmail/import`, { did }));
        return result.ok;
    }

    async createNotice(
        message: NoticeMessage,
        options: CreateAssetOptions = {}
    ): Promise<string> {
        const result = await requestData(() => this.axios.post(`${this.API}/notices`, { message, options }));
        return result.did;
    }

    async updateNotice(
        did: string,
        message: NoticeMessage
    ): Promise<boolean> {
        const result = await requestData(() => this.axios.put(`${this.API}/notices/${encodeURIComponent(did)}`, { message }));
        return result.ok;
    }

    async refreshNotices(): Promise<boolean> {
        const result = await requestData(() => this.axios.post(`${this.API}/notices/refresh`));
        return result.ok;
    }

    async exportEncryptedWallet(): Promise<WalletEncFile> {
        const result = await requestData(() => this.axios.get(`${this.API}/export/wallet/encrypted`));
        return result.wallet;
    }
}
