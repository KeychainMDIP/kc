import { jest } from '@jest/globals';
import Gatekeeper from '@mdip/gatekeeper';
import Keymaster, { buildPollNotice, DmailTags, isPollVoter, NoticeTags } from '@mdip/keymaster';
import CipherNode from '@mdip/cipher/node';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory';
import WalletJsonMemory from '@mdip/keymaster/wallet/json-memory';
import HeliaClient from '@mdip/ipfs/helia';
import { NoticeMessage, SearchEngine } from '@mdip/keymaster/types';

class MockSearch implements SearchEngine {
    private results: string[] = [];
    private throwError: boolean = false;

    async setResults(results: string[]): Promise<void> {
        this.results = results;
    }

    async setThrowError(throwError: boolean): Promise<void> {
        this.throwError = throwError;
    }

    async search(query: object): Promise<string[]> {
        if (this.throwError) {
            throw new Error('Search engine error');
        }

        return this.results;
    }
}

let ipfs: HeliaClient;
let gatekeeper: Gatekeeper;
let wallet: WalletJsonMemory;
let cipher: CipherNode;
let keymaster: Keymaster;
let search: MockSearch;

beforeAll(async () => {
    ipfs = new HeliaClient();
    await ipfs.start();
});

afterAll(async () => {
    if (ipfs) {
        await ipfs.stop();
    }
});

beforeEach(() => {
    const db = new DbJsonMemory('test');
    gatekeeper = new Gatekeeper({ db, ipfs, registries: ['local', 'hyperswarm', 'TFTC'] });
    wallet = new WalletJsonMemory();
    cipher = new CipherNode();
    search = new MockSearch();
    keymaster = new Keymaster({ gatekeeper, wallet, cipher, search, passphrase: 'passphrase' });
});

describe('verifyNotice', () => {
    it('should return same notice if valid', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const asset1 = await keymaster.createAsset({});
        const asset2 = await keymaster.createAsset({});

        const notice: NoticeMessage = {
            to: [alice, bob],
            dids: [asset1, asset2],
        };

        const verified = await keymaster.verifyNotice(notice);

        expect(verified).toStrictEqual(notice);
    });

    it('should throw an exception on invalid notice', async () => {
        const alice = await keymaster.createId('Alice');

        const notice: NoticeMessage = {
            to: [],
            dids: [],
        };

        await expect(keymaster.verifyNotice(notice))
            .rejects.toHaveProperty('message', 'Invalid parameter: notice.to');

        const dmail: NoticeMessage = {
            to: [alice],
            dids: [],
        };

        await expect(keymaster.verifyNotice(dmail))
            .rejects.toHaveProperty('message', 'Invalid parameter: notice.dids');
    });
});

describe('createNotice', () => {
    it('should create a valid notice', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const asset1 = await keymaster.createAsset({});
        const asset2 = await keymaster.createAsset({});

        const notice: NoticeMessage = {
            to: [alice, bob],
            dids: [asset1, asset2],
        };

        const did = await keymaster.createNotice(notice);

        expect(did).toBeDefined();
    });
});

describe('updateNotice', () => {
    it('should update a valid notice', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const asset1 = await keymaster.createAsset({});
        const asset2 = await keymaster.createAsset({});

        const notice1: NoticeMessage = {
            to: [alice],
            dids: [asset1],
        };

        const did = await keymaster.createNotice(notice1);

        const notice2: NoticeMessage = {
            to: [alice, bob],
            dids: [asset1, asset2],
        };

        const ok = await keymaster.updateNotice(did, notice2);

        expect(ok).toBe(true);
    });
});

describe('verifyDIDList', () => {
    it('should return same list of valid DIDs', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const charles = await keymaster.createId('Charles');
        const dids = [alice, bob, charles];

        const verified = await keymaster.verifyDIDList(dids);

        expect(verified).toStrictEqual(dids);
    });

    it('should throw an exception on invalid list', async () => {
        await keymaster.createId('Alice');

        await expect(keymaster.verifyDIDList(123 as any))
            .rejects.toHaveProperty('message', 'Invalid parameter: didList');

        await expect(keymaster.verifyDIDList([1, 2, 3] as any))
            .rejects.toHaveProperty('message', 'Invalid parameter: Invalid DID: 1');

        await expect(keymaster.verifyDIDList(['did:mdip:123']))
            .rejects.toHaveProperty('message', 'Invalid parameter: Invalid DID: did:mdip:123');
    });
});

describe('importNotice', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    async function createCredentialNotice() {
        const alice = await keymaster.createId('Alice');
        await keymaster.createId('Bob');
        const schema = await keymaster.createSchema();
        const bound = await keymaster.bindCredential(schema, alice);
        const first = await keymaster.issueCredential(bound);
        const second = await keymaster.issueCredential(bound);
        const notice = await keymaster.createNotice({ to: [alice], dids: [first, second] });
        await keymaster.setCurrentId('Alice');
        return { first, second, notice };
    }

    it('should retry remaining credentials after a resolution failure and restart', async () => {
        const { first, second, notice } = await createCredentialNotice();
        const resolveDID = gatekeeper.resolveDID.bind(gatekeeper);
        const failure = new Error('ECONNREFUSED');
        const resolve = jest.spyOn(gatekeeper, 'resolveDID').mockImplementation(async (did, options) => {
            if (did === second) {
                throw failure;
            }
            return resolveDID(did, options);
        });

        await expect(keymaster.importNotice(notice)).rejects.toThrow(failure);
        expect(await keymaster.listCredentials()).toStrictEqual([first]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();

        resolve.mockRestore();
        keymaster = new Keymaster({ gatekeeper, wallet, cipher, search, passphrase: 'passphrase' });
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect(await keymaster.listCredentials()).toStrictEqual([first, second]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.CREDENTIAL]);

        const accept = jest.spyOn(keymaster as any, 'acceptCredentialFor');
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect(accept).not.toHaveBeenCalled();
    });

    it('should retry a notice when a later credential was not accepted', async () => {
        const { first, second, notice } = await createCredentialNotice();
        const internal = keymaster as any;
        const acceptCredential = internal.acceptCredentialFor.bind(keymaster);
        const accept = jest.spyOn(internal, 'acceptCredentialFor').mockImplementation(async (...args: unknown[]) => {
            const [did, holder] = args as [string, string];
            return did === second ? false : acceptCredential(did, holder);
        });

        await expect(keymaster.importNotice(notice)).resolves.toBe(false);
        expect(await keymaster.listCredentials()).toStrictEqual([first]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();

        accept.mockRestore();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect(await keymaster.listCredentials()).toStrictEqual([first, second]);
    });

    it.each([2, 3])('should remain retryable when wallet save %s fails', async failAt => {
        const { first, second, notice } = await createCredentialNotice();
        const saveWallet = wallet.saveWallet.bind(wallet);
        const failure = new Error('Wallet storage unavailable');
        let saves = 0;
        const save = jest.spyOn(wallet, 'saveWallet').mockImplementation(async (candidate, overwrite) => {
            if (++saves === failAt) {
                throw failure;
            }
            return saveWallet(candidate, overwrite);
        });

        await expect(keymaster.importNotice(notice)).rejects.toThrow(failure);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();

        save.mockRestore();
        keymaster = new Keymaster({ gatekeeper, wallet, cipher, search, passphrase: 'passphrase' });
        expect(await keymaster.listCredentials()).toStrictEqual(failAt === 2 ? [first] : [first, second]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect(await keymaster.listCredentials()).toStrictEqual([first, second]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.CREDENTIAL]);
    });

    it('should let search retry a partially imported notice', async () => {
        const { first, second, notice } = await createCredentialNotice();
        await search.setResults([notice]);
        const internal = keymaster as any;
        const acceptCredential = internal.acceptCredentialFor.bind(keymaster);
        const accept = jest.spyOn(internal, 'acceptCredentialFor').mockImplementation(async (...args: unknown[]) => {
            const [did, holder] = args as [string, string];
            return did === second ? false : acceptCredential(did, holder);
        });

        await expect(keymaster.searchNotices()).resolves.toBe(true);
        expect(await keymaster.listCredentials()).toStrictEqual([first]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();

        accept.mockRestore();
        await expect(keymaster.searchNotices()).resolves.toBe(true);
        expect(await keymaster.listCredentials()).toStrictEqual([first, second]);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.CREDENTIAL]);
    });

    it('should not complete a notice when a DMail import returns false', async () => {
        const alice = await keymaster.createId('Alice');
        await keymaster.createId('Bob');
        const dmail = await keymaster.createDmail({ to: [alice], cc: [], subject: 'Notice', body: 'Message' });
        const notice = await keymaster.createNotice({ to: [alice], dids: [dmail] });
        await keymaster.setCurrentId('Alice');
        jest.spyOn(keymaster as any, 'importDmailFor').mockResolvedValueOnce(false);

        await expect(keymaster.importNotice(notice)).resolves.toBe(false);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect((await keymaster.fetchIdInfo()).dmail?.[dmail]).toBeDefined();
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.DMAIL]);
    });

    it.each(['false', 'throw'])('should retry a ballot import that fails with %s', async failure => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('PollGroup');
        await keymaster.addGroupMember(roster, alice);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.setCurrentId('Alice');
        const ballot = await keymaster.votePoll(poll, 1);
        const notice = await keymaster.createNotice({ to: [bob], dids: [ballot] });
        await keymaster.setCurrentId('Bob');
        const update = jest.spyOn(keymaster as any, 'updatePollFor');
        if (failure === 'throw') {
            update.mockRejectedValueOnce(new Error('Temporary update failure'));
        } else {
            update.mockResolvedValueOnce(false);
        }

        await expect(keymaster.importNotice(notice)).resolves.toBe(false);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect((await keymaster.getPoll(poll))?.ballots?.[alice].ballot).toBe(ballot);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.BALLOT]);
    });

    it('should not complete a poll notice when saving its alias fails', async () => {
        const alice = await keymaster.createId('Alice');
        await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('PollGroup');
        await keymaster.addGroupMember(roster, alice);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        const notice = await keymaster.createNotice({ to: [alice], dids: [poll] });
        await keymaster.setCurrentId('Alice');
        jest.spyOn(wallet, 'saveWallet').mockRejectedValueOnce(new Error('Wallet storage unavailable'));

        await expect(keymaster.importNotice(notice)).resolves.toBe(false);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect(Object.values(await keymaster.listNames())).toContain(poll);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.POLL]);
    });

    it('should retain a poll alias while retrying later items in a mixed notice', async () => {
        const { first, second, notice } = await createCredentialNotice();
        const alice = (await keymaster.fetchIdInfo()).did;
        const roster = await keymaster.createGroup('PollGroup');
        await keymaster.addGroupMember(roster, alice);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.updateNotice(notice, { to: [alice], dids: [poll, first, second] });
        const internal = keymaster as any;
        const acceptCredential = internal.acceptCredentialFor.bind(keymaster);
        const accept = jest.spyOn(internal, 'acceptCredentialFor').mockImplementation(async (...args: unknown[]) => {
            const [did, holder] = args as [string, string];
            return did === second ? false : acceptCredential(did, holder);
        });
        const addName = jest.spyOn(keymaster, 'addName');
        const recordNotice = jest.spyOn(internal, 'addToNoticesFor');

        await expect(keymaster.importNotice(notice)).resolves.toBe(false);
        expect(Object.values(await keymaster.listNames())).toContain(poll);
        expect(recordNotice).not.toHaveBeenCalled();

        accept.mockRestore();
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect(addName).toHaveBeenCalledTimes(1);
        expect(recordNotice).toHaveBeenCalledTimes(1);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual([NoticeTags.POLL, NoticeTags.CREDENTIAL]);
        expect(await keymaster.listCredentials()).toStrictEqual([first, second]);
    });

    it.each([true, false])('stores mixed notice tags in first-seen order (ballot first: %s)', async ballotFirst => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('PollGroup');
        await keymaster.addGroupMember(roster, alice);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.setCurrentId('Alice');
        const ballot = await keymaster.votePoll(poll, 1);
        const dmail = await keymaster.createDmail({ to: [bob], cc: [], subject: 'Vote', body: 'My ballot' });
        const dids = ballotFirst ? [ballot, poll, dmail] : [dmail, poll, ballot];
        const notice = await keymaster.createNotice({ to: [bob], dids });

        await keymaster.setCurrentId('Bob');
        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect((await keymaster.fetchIdInfo()).notices?.[notice].tags).toStrictEqual(ballotFirst
            ? [NoticeTags.BALLOT, NoticeTags.POLL, NoticeTags.DMAIL]
            : [NoticeTags.DMAIL, NoticeTags.POLL, NoticeTags.BALLOT]);
    });

    it('should leave a notice with no items unrecorded', async () => {
        const alice = await keymaster.createId('Alice');
        const notice = await keymaster.createAsset({ notice: { to: [alice], dids: [] } });

        await expect(keymaster.importNotice(notice)).resolves.toBe(true);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
    });

    it('should import a dmail notice', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail 1',
            body: 'This is a test dmail 1.',
        });

        const notice1: NoticeMessage = {
            to: [alice, bob],
            dids: [dmail],
        };

        const noticeDid = await keymaster.createNotice(notice1);

        await keymaster.setCurrentId('Alice');
        const ok = await keymaster.importNotice(noticeDid);
        expect(ok).toBe(true);

        const wallet = await keymaster.loadWallet();
        const notices = wallet.ids['Alice'].notices;
        expect(notices).toBeDefined();
        expect(notices![noticeDid]).toBeDefined();
        expect(notices![noticeDid].tags).toBeDefined();
        expect(notices![noticeDid].tags.includes(NoticeTags.DMAIL)).toBe(true);

        const dmails = wallet.ids['Alice'].dmail;
        expect(dmails).toBeDefined();
        expect(dmails![dmail]).toBeDefined();
        expect(dmails![dmail].tags).toBeDefined();
        expect(dmails![dmail].tags.includes(DmailTags.INBOX)).toBe(true);
        expect(dmails![dmail].tags.includes(DmailTags.UNREAD)).toBe(true);
    });

    it('addresses nested poll voters once and lets each wallet return a ballot', async () => {
        const owner = await keymaster.createId('Owner');
        const wallets = Array.from({ length: 2 }, () =>
            new Keymaster({ gatekeeper, wallet: new WalletJsonMemory(), cipher, passphrase: 'passphrase' }));
        const alice = await wallets[0].createId('Alice');
        const bob = await wallets[1].createId('Bob');
        const subgroup = await keymaster.createGroup('Subgroup');
        await keymaster.addGroupMember(subgroup, alice);
        await keymaster.addGroupMember(subgroup, bob);
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, subgroup);
        await keymaster.addGroupMember(roster, alice);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });

        const message = await buildPollNotice(keymaster, poll);
        expect(message.dids).toEqual([poll]);
        expect(message.to.sort()).toEqual([alice, bob].sort());
        const notice = await keymaster.createNotice(message);
        expect(await isPollVoter(keymaster, roster, owner)).toBe(false);
        for (const voter of wallets) {
            expect(await voter.importNotice(notice)).toBe(true);
            const id = await voter.fetchIdInfo();
            expect(await isPollVoter(voter, roster, id.did)).toBe(true);
            const ballot = await voter.votePoll(poll, 1, { spoil: id.did === bob });
            const reply = await voter.createNotice({ to: [owner], dids: [ballot] });
            expect(await keymaster.importNotice(reply)).toBe(true);
        }
        await keymaster.publishPoll(poll);
        const results = (await keymaster.getPoll(poll))!.results!;
        expect(results.votes).toEqual({ eligible: 2, received: 2, pending: 0 });
        expect(results.tally.map(t => t.count)).toEqual([1, 1, 0, 0]);
    });

    it('does not address a legacy poll notice to an unrelated wallet-local roster alias', async () => {
        const reader = new Keymaster({ gatekeeper, wallet: new WalletJsonMemory(), cipher, passphrase: 'reader' });
        const voter = await reader.createId('Reader');
        const roster = await reader.createGroup('Unrelated group');
        await reader.addGroupMember(roster, voter);
        await reader.addName('private-voters', roster);

        await keymaster.createId('Owner');
        const poll = { ...await keymaster.pollTemplate(), roster: 'private-voters' };
        const did = await keymaster.createAsset({ poll });
        await expect(buildPollNotice(reader, did)).rejects.toThrow('poll.roster');
    });

    it('requires a poll DID and a non-empty roster to build a notice', async () => {
        await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.addName('private-alias', poll);
        await expect(buildPollNotice(keymaster, 'private-alias')).rejects.toThrow('pollId');
        await expect(buildPollNotice(keymaster, roster)).rejects.toThrow('pollId');
        await expect(buildPollNotice(keymaster, poll)).rejects.toThrow('empty');
    });

    it('should import a poll notice', async () => {
        const alice = await keymaster.createId('Alice');
        await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('PollGroup');
        await keymaster.addGroupMember(roster, alice);

        const template = await keymaster.pollTemplate();
        const pollDID = await keymaster.createPoll({
            ...template,
            roster
        });

        const notice: NoticeMessage = {
            to: [alice],
            dids: [pollDID],
        };

        const noticeDid = await keymaster.createNotice(notice);

        await keymaster.setCurrentId('Alice');
        const ok = await keymaster.importNotice(noticeDid);
        expect(ok).toBe(true);

        const wallet = await keymaster.loadWallet();
        const notices = wallet.ids['Alice'].notices;
        expect(notices).toBeDefined();
        expect(notices![noticeDid]).toBeDefined();
        expect(notices![noticeDid].tags).toBeDefined();
        expect(notices![noticeDid].tags.includes(NoticeTags.POLL)).toBe(true);
    });

    it('rejects a fractional ballot notice without recording it', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, alice);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.setCurrentId('Alice');
        const ballot = await keymaster.encryptJSON({ poll, vote: 1.5 }, bob);
        const notice = await keymaster.createNotice({ to: [bob], dids: [ballot] });

        await keymaster.setCurrentId('Bob');
        expect(await keymaster.importNotice(notice)).toBe(false);
        expect((await keymaster.fetchIdInfo()).notices?.[notice]).toBeUndefined();
        expect((await keymaster.getPoll(poll))?.ballots).toBeUndefined();
    });

    it.each([true, false])('should import a ballot notice with spoil=%s', async spoil => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('PollGroup');
        await keymaster.addGroupMember(roster, alice);

        const template = await keymaster.pollTemplate();
        const pollDID = await keymaster.createPoll({
            ...template,
            roster
        });

        await keymaster.setCurrentId('Alice');
        const ballotDid = await keymaster.votePoll(
            pollDID,
            1,
            { spoil },
        );

        const notice: NoticeMessage = {
            to: [bob],
            dids: [ballotDid],
        };

        const noticeDid = await keymaster.createNotice(notice);

        await keymaster.setCurrentId('Bob');
        const ok = await keymaster.importNotice(noticeDid);
        expect(ok).toBe(true);

        const wallet = await keymaster.loadWallet();
        const notices = wallet.ids['Bob'].notices;
        expect(notices).toBeDefined();
        expect(notices![noticeDid]).toBeDefined();
        expect(notices![noticeDid].tags).toBeDefined();
        expect(notices![noticeDid].tags.includes(NoticeTags.BALLOT)).toBe(true);
        expect((await keymaster.viewPoll(pollDID)).results!.tally[spoil ? 0 : 1].count).toBe(1);
    });

    it('should import a credential notice', async () => {
        const alice = await keymaster.createId('Alice');
        await keymaster.createId('Bob');

        const mockSchema = {
            "$schema": "http://json-schema.org/draft-07/schema#",
            "properties": {
                "email": {
                    "format": "email",
                    "type": "string"
                }
            },
            "required": [
                "email"
            ],
            "type": "object"
        };

        const schema = await keymaster.createSchema(mockSchema);
        const bc = await keymaster.bindCredential(schema, alice);
        const vc = await keymaster.issueCredential(bc);

        const notice: NoticeMessage = {
            to: [alice],
            dids: [vc],
        };

        const noticeDid = await keymaster.createNotice(notice);

        await keymaster.setCurrentId('Alice');
        const ok = await keymaster.importNotice(noticeDid);
        expect(ok).toBe(true);

        const wallet = await keymaster.loadWallet();
        const notices = wallet.ids['Alice'].notices;
        expect(notices).toBeDefined();
        expect(notices![noticeDid]).toBeDefined();
        expect(notices![noticeDid].tags).toBeDefined();
        expect(notices![noticeDid].tags.includes(NoticeTags.CREDENTIAL)).toBe(true);

        const held = wallet.ids['Alice'].held;
        expect(held).toBeDefined();
        expect(held!.includes(vc)).toBe(true);
    });

    it('should return true if notice already imported', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail',
            body: 'This is a test dmail.',
        });

        const notice1: NoticeMessage = {
            to: [alice, bob],
            dids: [dmail],
        };

        const did = await keymaster.createNotice(notice1);

        await keymaster.setCurrentId('Alice');
        await keymaster.importNotice(did);
        const ok = await keymaster.importNotice(did);

        expect(ok).toBe(true);
    });

    it('should not import notice if current ID is not a recipient', async () => {
        const alice = await keymaster.createId('Alice');
        await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [],
            subject: 'Test Dmail 2',
            body: 'This is a test dmail 2.',
        });

        const notice1: NoticeMessage = {
            to: [alice],
            dids: [dmail],
        };

        const did = await keymaster.createNotice(notice1);

        await keymaster.setCurrentId('Bob');
        const ok = await keymaster.importNotice(did);

        expect(ok).toBe(false);
    });

    it('should not import non-notice', async () => {
        const alice = await keymaster.createId('Alice');
        const ok = await keymaster.importNotice(alice);

        expect(ok).toBe(false);
    });

    it('should not import unknown notice', async () => {
        const alice = await keymaster.createId('Alice');

        const notice: NoticeMessage = {
            to: [alice],
            dids: [alice],
        };

        const did = await keymaster.createNotice(notice);
        const ok = await keymaster.importNotice(did);

        expect(ok).toBe(false);
    });
});

describe('searchNotices', () => {
    it('should return true if nothing to do', async () => {
        await keymaster.createId('Alice');

        const ok = await keymaster.searchNotices();
        expect(ok).toBe(true);
    });

    it('should return false if search engine not configured', async () => {
        keymaster = new Keymaster({ gatekeeper, wallet, cipher, passphrase: 'passphrase' });
        await keymaster.createId('Alice');

        const ok = await keymaster.searchNotices();
        expect(ok).toBe(false);
    });

    it('should silently skip expired notices', async () => {
        const alice = await keymaster.createId('Alice');

        const notice: NoticeMessage = {
            to: [alice],
            dids: [alice],
        };

        const did = await keymaster.createNotice(notice);
        search.setResults([did]);
        await gatekeeper.removeDIDs([did]);

        const ok = await keymaster.searchNotices();
        expect(ok).toBe(true);
    });

    it('should throw an exception if search engine throws', async () => {
        await keymaster.createId('Alice');

        search.setThrowError(true);

        await expect(keymaster.searchNotices())
            .rejects.toHaveProperty('message', 'Keymaster: Failed to search for notices');
    });
});

describe('cleanupNotices', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('preserves every notice when resolution fails after finding an invalid notice', async () => {
        const alice = await keymaster.createId('Alice');
        const nonNotice = await keymaster.createAsset({});
        const notice = await keymaster.createNotice({ to: [alice], dids: [alice] });
        await keymaster.addToNotices(nonNotice, [NoticeTags.CREDENTIAL]);
        await keymaster.addToNotices(notice, [NoticeTags.CREDENTIAL]);
        const original = JSON.parse(JSON.stringify((await keymaster.fetchIdInfo()).notices));
        const stored = await wallet.loadWallet();
        const resolveDID = gatekeeper.resolveDID.bind(gatekeeper);
        const failure = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        jest.spyOn(gatekeeper, 'resolveDID').mockImplementation(async (did, options) => {
            if (did === notice) {
                throw failure;
            }
            return resolveDID(did, options);
        });

        await expect(keymaster.cleanupNotices()).rejects.toBe(failure);
        expect((await keymaster.fetchIdInfo()).notices).toStrictEqual(original);
        expect(await wallet.loadWallet()).toStrictEqual(stored);
    });

    it('skips a garbage-collected notice and continues cleaning up', async () => {
        const alice = await keymaster.createId('Alice');
        const notice = await keymaster.createNotice({ to: [alice], dids: [alice] }, {
            validUntil: new Date(Date.now() - 60_000).toISOString(),
        });
        const nonNotice = await keymaster.createAsset({});
        await keymaster.addToNotices(notice, [NoticeTags.CREDENTIAL]);
        await keymaster.addToNotices(nonNotice, [NoticeTags.CREDENTIAL]);
        await gatekeeper.collectExpiredDIDs();

        await expect(keymaster.refreshNotices()).resolves.toBe(true);
        expect((await keymaster.fetchIdInfo()).notices).toHaveProperty(notice);
        expect((await keymaster.fetchIdInfo()).notices).not.toHaveProperty(nonNotice);
    });

    it.each(['resolution error', 'missing document'])('preserves notices on %s', async (failure) => {
        const alice = await keymaster.createId('Alice');
        const notice = await keymaster.createNotice({ to: [alice], dids: [alice] });
        await keymaster.addToNotices(notice, [NoticeTags.CREDENTIAL]);
        jest.spyOn(gatekeeper, 'resolveDID').mockResolvedValue(failure === 'resolution error'
            ? { didResolutionMetadata: { error: 'temporarilyUnavailable' } }
            : { didDocument: {} });

        await expect(keymaster.cleanupNotices()).rejects.toThrow('DID resolution failed');
        expect((await keymaster.fetchIdInfo()).notices).toHaveProperty(notice);
    });

    it('removes malformed DID entries and resolved non-notices', async () => {
        await keymaster.createId('Alice');
        const nonNotice = await keymaster.createAsset({});
        await keymaster.addToNotices('not-a-did', [NoticeTags.CREDENTIAL]);
        await keymaster.addToNotices(nonNotice, [NoticeTags.CREDENTIAL]);

        await expect(keymaster.cleanupNotices()).resolves.toBe(true);
        expect((await keymaster.fetchIdInfo()).notices).toStrictEqual({});
    });

    it('removes a notice whose asset no longer has a controller', async () => {
        const alice = await keymaster.createId('Alice');
        const notice = await keymaster.createNotice({ to: [alice], dids: [alice] });
        await keymaster.addToNotices(notice, [NoticeTags.CREDENTIAL]);
        const doc = await keymaster.resolveDID(notice);
        delete doc.didDocument!.controller;
        expect(await keymaster.updateDID(doc)).toBe(true);
        expect(await keymaster.resolveAsset(notice)).toStrictEqual({});

        await expect(keymaster.cleanupNotices()).resolves.toBe(true);
        expect((await keymaster.fetchIdInfo()).notices).not.toHaveProperty(notice);
    });
});

describe('refreshNotices', () => {
    it('should return true if nothing to do', async () => {
        await keymaster.createId('Alice');

        const ok = await keymaster.refreshNotices();
        expect(ok).toBe(true);
    });

    it('should return true if notice already imported', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail 3',
            body: 'This is a test dmail 3.',
        });

        const notice: NoticeMessage = {
            to: [alice, bob],
            dids: [dmail],
        };

        const did = await keymaster.createNotice(notice);

        await keymaster.setCurrentId('Alice');
        await keymaster.importNotice(did);

        const ok = await keymaster.refreshNotices();
        expect(ok).toBe(true);
    });

    it('should remove revoked notices', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail 4',
            body: 'This is a test dmail 4.',
        });

        const notice: NoticeMessage = {
            to: [alice, bob],
            dids: [dmail],
        };

        const did = await keymaster.createNotice(notice);

        await keymaster.setCurrentId('Alice');
        await keymaster.importNotice(did);

        await keymaster.setCurrentId('Bob');
        await keymaster.revokeDID(did);

        await keymaster.setCurrentId('Alice');
        const ok = await keymaster.refreshNotices();

        expect(ok).toBe(true);
        expect((await keymaster.fetchIdInfo()).notices).not.toHaveProperty(did);
    });

    it('should remove expired notices', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail 4',
            body: 'This is a test dmail 4.',
        });

        const notice: NoticeMessage = {
            to: [alice, bob],
            dids: [dmail],
        };

        const did = await keymaster.createNotice(notice, {
            validUntil: new Date(Date.now() - 60_000).toISOString(),
        });

        await keymaster.setCurrentId('Alice');
        await keymaster.importNotice(did);

        const ok = await keymaster.refreshNotices();

        expect(ok).toBe(true);
        expect((await keymaster.fetchIdInfo()).notices).not.toHaveProperty(did);
    });

    it('should import notices from search results', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail 5',
            body: 'This is a test dmail 5.',
        });

        const notice = await keymaster.sendDmail(dmail) || '';
        search.setResults([notice]);

        await keymaster.setCurrentId('Alice');
        const ok = await keymaster.refreshNotices();
        expect(ok).toBe(true);

        const id = await keymaster.fetchIdInfo();
        expect(id.notices).toBeDefined();
        expect(notice in id.notices!).toBeTruthy();

        const dmailbox = await keymaster.listDmail();
        expect(dmailbox).toBeDefined();
        expect(dmail in dmailbox).toBeTruthy();
    });

    it('should skip notices that are already imported', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Charles');
        const dmail = await keymaster.createDmail({
            to: [alice],
            cc: [bob],
            subject: 'Test Dmail 6',
            body: 'This is a test dmail 6.',
        });

        const notice = await keymaster.sendDmail(dmail) || '';
        search.setResults([notice]);

        await keymaster.setCurrentId('Alice');
        await keymaster.refreshNotices();
        await keymaster.refreshNotices();

        const id = await keymaster.fetchIdInfo();
        expect(id.notices).toBeDefined();
        expect(notice in id.notices!).toBeTruthy();
    });
});
