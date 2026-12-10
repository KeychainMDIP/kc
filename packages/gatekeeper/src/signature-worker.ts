import { Worker } from 'node:worker_threads';
import { childLogger } from '@mdip/common/logger';
import GatekeeperCipher from './gatekeeper-cipher.js';

type SignatureArguments = Parameters<GatekeeperCipher['verifySig']>;
type SignatureResult = boolean | Error;

const MAX_PENDING_CHECKS = 64;

export default class GatekeeperSignatureWorker {
    private readonly worker?: Worker;
    private readonly exited?: Promise<void>;
    private readonly cipher = new GatekeeperCipher();
    private readonly log = childLogger({ service: 'gatekeeper-signature-worker' });
    private readonly pending = new Map<number, (result?: SignatureResult) => void>();
    private nextId = 0;
    private available = true;

    constructor() {
        let worker: Worker;
        try {
            const entry = new URL('../esm/signature-worker-entry.js', import.meta.url);
            // A data URL can load the worker even when Node inherits --input-type from stdin or eval.
            const bootstrap = encodeURIComponent(`import ${JSON.stringify(entry.href)}`);
            worker = new Worker(new URL(`data:text/javascript,${bootstrap}`));
        } catch (error) {
            this.unavailable(error);
            return;
        }

        this.worker = worker;
        worker.once('message', () => this.log.info('Signature verification worker active'));
        worker.on('message', ([id, result]: [number, SignatureResult]) => this.pending.get(id)?.(result));
        worker.on('messageerror', error => this.unavailable(error));
        worker.on('error', error => this.unavailable(error));
        this.exited = new Promise(resolve => worker.once('exit', code => {
            this.unavailable(new Error(`Signature worker exited with code ${code}`));
            resolve();
        }));
    }

    private unavailable(error: unknown): void {
        if (this.available) {
            this.available = false;
            this.log.warn({ error }, 'Signature worker unavailable, using inline verification');
        }
        for (const resolve of this.pending.values()) resolve();
    }

    readonly verify = async (...args: SignatureArguments): Promise<boolean> => {
        const worker = this.worker;
        if (!worker || !this.available || this.pending.size >= MAX_PENDING_CHECKS) {
            return this.cipher.verifySig(...args);
        }

        const id = this.nextId++;
        let result: SignatureResult | undefined;
        try {
            result = await new Promise<SignatureResult | undefined>(resolve => {
                this.pending.set(id, resolve);
                worker.postMessage([id, args]);
            });
        }
        catch {
            // A failed postMessage does not tell us whether the signature is valid.
        }
        finally {
            this.pending.delete(id);
        }

        if (typeof result === 'boolean') return result;
        if (result) throw result;
        return this.cipher.verifySig(...args);
    };

    async stop(): Promise<void> {
        this.available = false;
        // Closing the message port lets native verification finish before the worker exits.
        this.worker?.postMessage(null);
        await this.exited;
    }
}
