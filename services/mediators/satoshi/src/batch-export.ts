import { childLogger } from '@mdip/common/logger';
import type GatekeeperClient from '@mdip/gatekeeper/client';
import type KeymasterClient from '@mdip/keymaster/client';
import type { RegisteredItem } from './types.js';

const log = childLogger({ service: 'satoshi-mediator' });

export async function exportQueuedBatch(
    gatekeeper: Pick<GatekeeperClient, 'getQueue' | 'clearQueue'>,
    keymaster: Pick<KeymasterClient, 'createAsset'>,
    registry: string,
    controller: string | undefined,
    broadcast: (did: string) => Promise<string | undefined>,
): Promise<RegisteredItem | undefined> {
    let batch = await gatekeeper.getQueue(registry);

    while (batch.length > 0) {
        let did: string;
        try {
            did = await keymaster.createAsset({ batch }, { registry: 'hyperswarm', controller });
        } catch (error) {
            // Keymaster forwards Gatekeeper's size rejection in the HTTP response body.
            if ((error as { error?: unknown } | null)?.error !== 'Error: Invalid operation: size') {
                throw error;
            }
            if (batch.length === 1) {
                throw new Error(`${registry} operation ${batch[0].signature?.hash} exceeds the signed batch size limit`);
            }
            batch = batch.slice(0, Math.ceil(batch.length / 2));
            continue;
        }

        log.debug({ registry, did, count: batch.length }, 'export batch');
        const txid = await broadcast(did);
        if (txid && await gatekeeper.clearQueue(registry, batch)) {
            return { did, txid };
        }
        return;
    }

    log.debug(`empty ${registry} queue`);
}
