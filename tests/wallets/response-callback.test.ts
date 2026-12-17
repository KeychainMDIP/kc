import { jest } from '@jest/globals';
import { matchesCallback, prepareResponse as prepareChrome } from '../../apps/chrome-extension/src/utils/responseCallback.ts';
import { prepareResponse as prepareReact } from '../../apps/react-wallet/src/utils/responseCallback.ts';

const url = 'https://verifier.example/callback';
const challenge = 'did:challenge';
const response = 'did:response';

describe.each([
    ['Chrome extension', prepareChrome],
    ['React wallet', prepareReact],
] as const)('%s challenge response', (_, prepare) => {
    const setResponse = jest.fn();
    const keymaster = {
        createResponse: jest.fn(async () => response),
        resolveAsset: jest.fn<() => Promise<unknown>>(),
    };
    let revision = 0;
    const run = () => prepare(keymaster, challenge, () => revision === 0, setResponse);

    beforeEach(() => {
        jest.clearAllMocks();
        revision = 0;
    });

    it('uses only the callback of the challenge that generated the response', async () => {
        keymaster.resolveAsset.mockResolvedValueOnce({ challenge: { callback: url } });
        await expect(run()).resolves.toEqual({ response, callback: url });
        expect(keymaster.createResponse).toHaveBeenCalledWith(challenge, { retries: 10 });
        expect(keymaster.resolveAsset).toHaveBeenCalledWith(challenge);
        expect(setResponse).toHaveBeenCalledWith(response);
    });

    it.each([null, {}, { challenge: {} }, { challenge: { callback: ' ' } }, { challenge: { callback: 1 } }])(
        'keeps a manual response without a valid callback in %p', async asset => {
            keymaster.resolveAsset.mockResolvedValueOnce(asset);
            await expect(run()).resolves.toEqual({ response, callback: '' });
            expect(setResponse).toHaveBeenCalledWith(response);
        },
    );

    it('discards a response that completes after a new interaction', async () => {
        const result = run();
        revision++;
        await expect(result).resolves.toBeUndefined();
        expect(setResponse).not.toHaveBeenCalled();
        expect(keymaster.resolveAsset).not.toHaveBeenCalled();
    });

    it('discards a late destination after the original response was replaced', async () => {
        keymaster.resolveAsset.mockImplementationOnce(async () => {
            revision++;
            return { challenge: { callback: url } };
        });
        await expect(run()).resolves.toBeUndefined();
        expect(setResponse).toHaveBeenCalledWith(response);
    });

    it('keeps the response available if callback lookup fails', async () => {
        keymaster.resolveAsset.mockRejectedValueOnce(new Error('lookup failed'));
        await expect(run()).rejects.toThrow('lookup failed');
        expect(setResponse).toHaveBeenCalledWith(response);
    });
});

describe('Chrome callback restoration', () => {
    const target = { challenge, response, url, currentId: 'Alice', currentDID: 'did:alice' };

    it('requires the original challenge, response and active identity', () => {
        expect(matchesCallback(target, challenge, response, 'Alice', 'did:alice')).toBe(true);
        expect(matchesCallback(target, 'another', response, 'Alice', 'did:alice')).toBe(false);
        expect(matchesCallback(target, challenge, 'another', 'Alice', 'did:alice')).toBe(false);
        expect(matchesCallback(target, challenge, response, 'Bob', 'did:alice')).toBe(false);
        expect(matchesCallback(target, challenge, response, 'Alice', 'did:bob')).toBe(false);
        expect(matchesCallback(target, challenge, response, 'Alice', '')).toBe(false);
        expect(matchesCallback(undefined, challenge, response, 'Alice', 'did:alice')).toBe(false);
        expect(matchesCallback({ ...target, url: ' ' }, challenge, response, 'Alice', 'did:alice')).toBe(false);
        expect(matchesCallback({ ...target, currentDID: '' }, challenge, response, 'Alice', '')).toBe(false);
    });
});
