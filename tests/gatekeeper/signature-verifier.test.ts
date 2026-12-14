import { jest } from '@jest/globals';
import GatekeeperCipher from '../../packages/gatekeeper/src/gatekeeper-cipher.ts';

// Wycheproof ecdsa_secp256k1_sha256_p1363_test.json, tcId 1 and its low-S equivalent.
const key = {
    kty: 'EC', crv: 'secp256k1',
    x: 'uDj_ROW8F3vyEYnQdmCC_J2EMiaIf8l2A3EQC37iCm8',
    y: '8MnXW_unsxpryhl0SW7rVt41cHGVXYPEsbraoLIYMuk',
} as const;
const digest = 'bb5a52f42f9c9261ed4361f59422a1e30036e7c32b270c8807a419feca605023';
const r = '813ef79ccefa9a56f7ba805f0e478584fe5f0dd5f567bc09b5123ccbc9832365';
const lowS = r + '6ff18a52dcc0336f7af62400a6dd9b810732baf1ff758000d6f613a556eb31ba';
const highS = r + '900e75ad233fcc908509dbff5922647db37c21f4afd3203ae8dc4ae7794b0f87';

describe('Gatekeeper signature verification', () => {
    const cipher = new GatekeeperCipher();

    it('verifies a prehashed Keymaster-compatible signature and enforces low-S', () => {
        expect(cipher.verifySig(digest, lowS.toUpperCase(), key)).toBe(true);
        expect(cipher.verifySig(digest, highS, key)).toBe(false);
        expect(cipher.verifySig('00'.repeat(32), lowS, key)).toBe(false);
        expect(cipher.verifySig(digest, 'ff'.repeat(64), key)).toBe(false);
    });

    it('retains decoding errors for malformed signatures, including non-ASCII hex lookalikes', () => {
        expect(() => cipher.verifySig(digest, lowS.slice(2), key)).toThrow();
        expect(() => cipher.verifySig(digest, lowS.replace('a', '\u0161'), key)).toThrow();
    });

    it.each([true, false])('selects the verifier when the native binding is available: %s', async available => {
        const ecdsaVerify = jest.fn(() => false);
        const load = jest.fn(() => {
            if (available) return { ecdsaVerify };
            throw new Error('native binding unavailable');
        });
        jest.unstable_mockModule('node:module', () => ({ createRequire: () => load }));
        jest.resetModules();
        try {
            const { default: Cipher } = await import('../../packages/gatekeeper/src/gatekeeper-cipher.ts');
            // Only the native stub rejects this valid signature.
            expect(new Cipher().verifySig(digest, lowS, key)).toBe(!available);
            expect(load).toHaveBeenCalledWith('secp256k1/bindings.js');
            expect(ecdsaVerify).toHaveBeenCalledTimes(available ? 1 : 0);
        } finally { jest.unstable_unmockModule('node:module'); }
    });
});
