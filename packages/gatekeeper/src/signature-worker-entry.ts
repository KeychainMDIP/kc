import { parentPort } from 'node:worker_threads';
import GatekeeperCipher from './gatekeeper-cipher.js';

const port = parentPort!;
const cipher = new GatekeeperCipher();

port.on('message', (request: [number, Parameters<GatekeeperCipher['verifySig']>] | null) => {
    if (request === null) {
        port.close();
        return;
    }

    const [id, args] = request;
    let result: boolean | Error;
    try {
        result = cipher.verifySig(...args);
    }
    catch (error) {
        result = error instanceof Error ? error : new Error(String(error));
    }
    port.postMessage([id, result]);
});
