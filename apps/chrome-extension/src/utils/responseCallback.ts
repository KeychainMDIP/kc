import type { KeymasterInterface } from "@mdip/keymaster/types";
import type { AxiosError } from "axios";

export function callbackErrorMessage(error: unknown): string {
    const failure = error as AxiosError<{ error?: unknown; message?: unknown }> | null;
    const data = failure?.response?.data;
    for (const candidate of [data?.error, data?.message, failure?.message]) {
        const message = typeof candidate === "string" ? candidate.trim() : "";
        if (message && !message.startsWith("<")) {
            return message.slice(0, 500);
        }
    }
    return "Failed to send response";
}

export async function prepareResponse(
    keymaster: Pick<KeymasterInterface, "createResponse" | "resolveAsset">,
    challenge: string,
    isCurrent: () => boolean,
    setResponse: (did: string) => void,
) {
    const response = await keymaster.createResponse(challenge, { retries: 10 });
    if (!isCurrent()) {
        return;
    }

    // A response can still be exchanged manually if callback lookup fails.
    setResponse(response);
    const asset = await keymaster.resolveAsset(challenge) as { challenge?: { callback?: unknown } } | null;
    if (!isCurrent()) {
        return;
    }

    const url = asset?.challenge?.callback;
    return { response, callback: typeof url === "string" ? url.trim() : "" };
}

export type StoredCallback = {
    url: string;
    challenge: string;
    response: string;
    currentId: string;
    currentDID: string;
};

export function matchesCallback(
    target: StoredCallback | undefined,
    challenge: string,
    response: string,
    currentId: string,
    currentDID: string,
): target is StoredCallback {
    return !!(challenge && response && currentId && currentDID &&
        typeof target?.url === "string" && target.url.trim() &&
        target.challenge === challenge && target.response === response &&
        target.currentId === currentId && target.currentDID === currentDID);
}
