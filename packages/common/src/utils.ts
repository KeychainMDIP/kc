export function copyJSON<T>(json: T): T {
    return JSON.parse(JSON.stringify(json)) as T;
}

export function compareOrdinals(a: number[], b: number[]): -1 | 0 | 1 {
    // An ordinal is a list of integers
    // Return -1 if a < b, 0 if a == b, 1 if a > b

    const minLength = Math.min(a.length, b.length);

    for (let i = 0; i < minLength; i++) {
        if (a[i] < b[i]) {
            return -1;
        }
        if (a[i] > b[i]) {
            return 1;
        }
    }

    // If all compared elements are equal, the longer list is considered greater
    if (a.length < b.length) {
        return -1;
    }

    if (a.length > b.length) {
        return 1;
    }

    return 0;
}

const retryableHttpStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
const retryableNetworkCodes = new Set([
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ERR_NETWORK',
    'ESOCKETTIMEDOUT',
    'ETIMEDOUT',
]);

export function isRetryableHttpError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }

    const { code, response } = error as {
        code?: unknown;
        response?: { status?: unknown };
    };

    if (response) {
        return typeof response.status === 'number' && retryableHttpStatuses.has(response.status);
    }

    return typeof code === 'string' && retryableNetworkCodes.has(code);
}

export function waitForTimeout(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
            if (timeout !== undefined) {
                clearTimeout(timeout);
            }
            reject(signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        };

        if (signal?.aborted) {
            abort();
            return;
        }

        timeout = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
        }, ms);

        signal?.addEventListener('abort', abort, { once: true });
    });
}

export interface WaitUntilReadyOptions {
    signal?: AbortSignal;
    intervalSeconds?: number;
    chatty?: boolean;
    becomeChattyAfter?: number;
    maxRetries?: number;
}

export async function waitForService(
    options: WaitUntilReadyOptions,
    isReady: (signal?: AbortSignal) => Promise<boolean>,
    messages: {
        connecting(): void;
        waiting(): void;
        ready(): void;
        service: string;
    },
): Promise<void> {
    const { intervalSeconds = 5, becomeChattyAfter = 0, maxRetries = 0 } = options;
    let chatty = options.chatty ?? false;
    let attempts = 0;
    let ready = false;

    if (chatty) messages.connecting();

    while (!ready) {
        ready = await isReady(options.signal);
        attempts++;
        if (!ready) {
            if (maxRetries > 0 && attempts > maxRetries) {
                throw new Error(`${messages.service} did not become ready after ${attempts} attempts`);
            }
            if (chatty) messages.waiting();
            await waitForTimeout(intervalSeconds * 1000, options.signal);
        }
        if (!chatty && becomeChattyAfter > 0 && attempts > becomeChattyAfter) {
            messages.connecting();
            chatty = true;
        }
    }

    if (chatty) messages.ready();
}
