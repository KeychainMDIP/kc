import { createRequire } from 'node:module';
import CipherNode from '@mdip/cipher/node';
import type { EcdsaJwkPublic } from '@mdip/cipher/types';

type Verify = (signature: Uint8Array, digest: Uint8Array, key: Uint8Array) => boolean;

function loadNativeVerifier(): Verify | undefined {
    try {
        // The package's main entry silently substitutes a different JS verifier.
        return createRequire(import.meta.url)('secp256k1/bindings.js').ecdsaVerify;
    } catch {
        return undefined;
    }
}

const nativeVerify = loadNativeVerifier();

export default class GatekeeperCipher extends CipherNode {
    override verifySig(hash: string, signature: string, jwk: EcdsaJwkPublic): boolean {
        if (nativeVerify && typeof signature === 'string' && /^[0-9a-f]{128}$/i.test(signature) && /^[0-9a-f]{64}$/i.test(hash)) {
            const key = this.convertJwkToCompressedBytes(jwk);
            try {
                return nativeVerify(Buffer.from(signature, 'hex'), Buffer.from(hash, 'hex'), key);
            } catch {
                // Preserve the distinction between an invalid signature and unreadable audit data.
            }
        }
        return super.verifySig(hash, signature, jwk);
    }
}
