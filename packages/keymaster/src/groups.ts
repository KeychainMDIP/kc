import { InvalidParameterError, KeymasterError } from '@mdip/common/errors';
import type { MdipDocument } from '@mdip/gatekeeper/types';
import { isValidDID } from '@mdip/ipfs/utils';
import type { Group, KeymasterInterface, NoticeMessage } from './types.js';

export function groupFromDocument(doc: MdipDocument): Group | null {
    if (!doc.didDocument?.controller || doc.didDocumentMetadata?.deactivated || !doc.didDocumentData) {
        return null;
    }

    // Legacy groups stored members directly on the asset.
    const asset = doc.didDocumentData as Group & { group?: Group };
    return asset.members ? asset : asset.group ?? null;
}

function isActiveAgent(doc: MdipDocument): boolean {
    return doc.mdip?.type === 'agent' && !doc.didDocumentMetadata?.deactivated;
}

export async function isPollVoter(
    keymaster: Pick<KeymasterInterface, 'testGroup' | 'resolveDID'>,
    roster: string,
    voter: string
): Promise<boolean> {
    return !!voter && await keymaster.testGroup(roster, voter) && isActiveAgent(await keymaster.resolveDID(voter));
}

export async function resolvePollRoster(
    keymaster: Pick<KeymasterInterface, 'resolveDID'>,
    roster: string
): Promise<Set<string>> {
    const voters = new Set<string>();
    // Set iteration visits newly added members once, even in cyclic or shared groups.
    const members = new Set([roster]);
    for (const did of members) {
        const doc = await keymaster.resolveDID(did);
        if (doc.didResolutionMetadata?.error || !doc.didDocument?.id || !doc.mdip) {
            throw new InvalidParameterError('poll.roster');
        }

        const group = groupFromDocument(doc);
        if (group) {
            if (!Array.isArray(group.members) || !group.members.every(isValidDID)) {
                throw new InvalidParameterError('poll.roster');
            }
            for (const member of group.members) {
                members.add(member);
            }
        }
        else if (did === roster) {
            throw new InvalidParameterError('poll.roster');
        }
        else if (isActiveAgent(doc)) {
            voters.add(did);
        }
    }

    return voters;
}

export async function buildPollNotice(
    keymaster: Pick<KeymasterInterface, 'getPoll' | 'resolveDID'>,
    pollDid: string
): Promise<NoticeMessage> {
    const poll = isValidDID(pollDid) && await keymaster.getPoll(pollDid);
    if (!poll) {
        throw new InvalidParameterError('pollId');
    }

    // A legacy poll's private alias could name an unrelated group in this wallet.
    if (!isValidDID(poll.roster)) {
        throw new InvalidParameterError('poll.roster');
    }

    const voters = await resolvePollRoster(keymaster, poll.roster);
    if (voters.size === 0) {
        throw new KeymasterError('Poll roster is empty');
    }

    return { to: [...voters], dids: [pollDid] };
}
