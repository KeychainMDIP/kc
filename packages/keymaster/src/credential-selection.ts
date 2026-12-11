import { InvalidParameterError } from '@mdip/common/errors';

export function copyCredentialDids(value: unknown): (string | null)[] | undefined {
    if (value === undefined) {
        return;
    }
    if (!Array.isArray(value)) {
        throw new InvalidParameterError('credentialDids');
    }

    const dids: (string | null)[] = [];
    for (let index = 0; index < value.length; index++) {
        const did: unknown = value[index];
        if (did !== null && typeof did !== 'string') {
            throw new InvalidParameterError(`credentialDids[${index}]`);
        }
        dids.push(did);
    }
    return dids;
}
