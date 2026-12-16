import Gatekeeper from '@mdip/gatekeeper';
import Keymaster from '@mdip/keymaster';
import { Poll } from '@mdip/keymaster/types';
import CipherNode from '@mdip/cipher/node';
import DbJsonMemory from '@mdip/gatekeeper/db/json-memory';
import WalletJsonMemory from '@mdip/keymaster/wallet/json-memory';
import { InvalidDIDError } from '@mdip/common/errors';
import HeliaClient from '@mdip/ipfs/helia';
import { jest } from '@jest/globals';

let ipfs: HeliaClient;
let gatekeeper: Gatekeeper;
let wallet: WalletJsonMemory;
let cipher: CipherNode;
let keymaster: Keymaster;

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
    keymaster = new Keymaster({ gatekeeper, wallet, cipher, passphrase: 'passphrase' });
});

describe('pollTemplate', () => {
    it('should return a poll template', async () => {
        const template = await keymaster.pollTemplate();

        const expectedTemplate = {
            type: 'poll',
            version: 1,
            description: 'What is this poll about?',
            roster: 'DID of the eligible voter group',
            options: ['yes', 'no', 'abstain'],
            deadline: expect.any(String),
        };

        expect(template).toStrictEqual(expectedTemplate);
    });
});

const mockJson = {
    key: "value",
    list: [1, 2, 3],
    obj: { name: "some object" }
};

describe('createPoll', () => {
    it('stores the roster DID so a separate wallet can vote without a shared alias', async () => {
        const voter = new Keymaster({ gatekeeper, wallet: new WalletJsonMemory(), cipher, passphrase: 'voter' });
        const alice = await voter.createId('Alice');
        await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, alice);
        await keymaster.addName('roster-alias', roster);
        const template = { ...await keymaster.pollTemplate(), roster: 'roster-alias' };

        const did = await keymaster.createPoll(template);
        expect(template.roster).toBe('roster-alias');
        await keymaster.removeName('roster-alias');
        expect((await voter.resolveAsset(did)).poll).toEqual({ ...template, roster });
        expect((await voter.viewPoll(did)).isEligible).toBe(true);

        await voter.addName('roster-alias', await voter.createGroup('Different group'));
        expect((await voter.getPoll(did))?.roster).toBe(roster);
        const ballot = await voter.votePoll(did, 1);
        await keymaster.updatePoll(ballot);
        expect((await keymaster.viewPoll(did)).results!.final).toBe(true);
    });

    it('reports unknown or non-group roster aliases as invalid rosters', async () => {
        await keymaster.createId('Owner');
        const template = { ...await keymaster.pollTemplate(), roster: 'roster-alias' };
        await expect(keymaster.createPoll(template)).rejects.toThrow('Invalid parameter: poll.roster');
        await keymaster.addName('roster-alias', await keymaster.createSchema());
        await expect(keymaster.createPoll(template)).rejects.toThrow('Invalid parameter: poll.roster');
    });

    it('should create a poll from a valid template', async () => {
        await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const did = await keymaster.createPoll(template);
        const asset = await keymaster.resolveAsset(did) as { poll: Poll };

        expect(asset.poll).toStrictEqual(template);
    });

    it('should not create a poll from an invalid template', async () => {
        await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        {
            const poll = JSON.parse(JSON.stringify(template));
            poll.type = "wrong type";
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            poll.version = 0;
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.version');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            delete poll.description;
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.description');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            delete poll.roster;
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.roster');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            delete poll.options;
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.options');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            poll.options = ['one option'];
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.options');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            poll.options = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.options');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            poll.options = "not a list";
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.options');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            delete poll.deadline;
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.deadline');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));
            poll.deadline = "not a date";
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.deadline');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));

            const now = new Date();
            const lastWeek = new Date();
            lastWeek.setDate(now.getDate() - 7);

            poll.deadline = lastWeek.toISOString();
            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.deadline');
        }

        {
            const poll = JSON.parse(JSON.stringify(template));

            poll.roster = 'did:mock:roster';

            await expect(keymaster.createPoll(poll))
                .rejects.toHaveProperty('message', 'Invalid parameter: poll.roster');
        }
    });
});

describe('testPoll', () => {
    it('should return true only for a poll DID', async () => {
        const agentDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const poll = await keymaster.createPoll(template);
        let isPoll = await keymaster.testPoll(poll);
        expect(isPoll).toBe(true);

        isPoll = await keymaster.testPoll(agentDid);
        expect(isPoll).toBe(false);

        isPoll = await keymaster.testPoll(rosterDid);
        expect(isPoll).toBe(false);

        // @ts-expect-error Testing invalid usage, missing arg
        isPoll = await keymaster.testPoll();
        expect(isPoll).toBe(false);

        // @ts-expect-error Testing invalid usage, missing arg
        isPoll = await keymaster.testPoll(100);
        expect(isPoll).toBe(false);

        isPoll = await keymaster.testPoll('did:test:mock');
        expect(isPoll).toBe(false);
    });
});

describe('listPolls', () => {
    it('should return list of polls', async () => {
        await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const poll1 = await keymaster.createPoll(template);
        const poll2 = await keymaster.createPoll(template);
        const poll3 = await keymaster.createPoll(template);
        const schema1 = await keymaster.createSchema();
        // add a bogus DID to trigger the exception case
        await keymaster.addToOwned('did:test:mock');

        const polls = await keymaster.listPolls();

        expect(polls.includes(poll1)).toBe(true);
        expect(polls.includes(poll2)).toBe(true);
        expect(polls.includes(poll3)).toBe(true);
        expect(polls.includes(schema1)).toBe(false);
    });
});

describe('getPoll', () => {
    it('should return the specified poll', async () => {
        await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const did = await keymaster.createPoll(template);
        const poll = await keymaster.getPoll(did);

        expect(poll).toStrictEqual(template);
    });

    it('should return null on invalid id', async () => {
        const did = await keymaster.createId('Bob');
        const poll = await keymaster.getPoll(did);

        expect(poll).toBeNull();
    });

    it('should return old style poll (TEMP during did:test)', async () => {
        await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const did = await keymaster.createAsset(template);
        const poll = await keymaster.getPoll(did);

        expect(poll).toStrictEqual(template);
    });

    it('should return null if non-poll DID specified', async () => {
        const agentDID = await keymaster.createId('Bob');
        const group = await keymaster.getPoll(agentDID);

        expect(group).toBe(null);
    });

    it('should raise an exception if no poll DID specified', async () => {
        // @ts-expect-error Testing invalid usage, missing arg
        await expect(keymaster.getPoll()).rejects.toHaveProperty('message', InvalidDIDError.type);
    });
});

describe('viewPoll', () => {
    it('waits for every eligible voter in a nested roster before publishing', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        await keymaster.createId('Owner');
        const subgroup = await keymaster.createGroup('Subgroup');
        await keymaster.addGroupMember(subgroup, alice);
        await keymaster.addGroupMember(subgroup, bob);
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, subgroup);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });

        async function submit(name: string) {
            await keymaster.setCurrentId(name);
            expect((await keymaster.viewPoll(poll)).isEligible).toBe(true);
            const ballot = await keymaster.votePoll(poll, 1);
            await keymaster.setCurrentId('Owner');
            await keymaster.updatePoll(ballot);
        }

        await submit('Alice');
        expect((await keymaster.viewPoll(poll)).results).toMatchObject({
            votes: { eligible: 2, received: 1, pending: 1 }, final: false,
        });
        await expect(keymaster.publishPoll(poll)).rejects.toThrow('poll not final');
        await submit('Bob');
        await keymaster.publishPoll(poll);
        expect((await keymaster.getPoll(poll))!.results).toMatchObject({
            votes: { eligible: 2, received: 2, pending: 0 }, final: true,
        });
    });

    it('counts each agent once across overlapping groups, legacy groups and cycles', async () => {
        const owner = await keymaster.createId('Owner');
        const other = await keymaster.createId('Other');
        const roster = await keymaster.createGroup('Roster');
        const shared = await keymaster.createAsset({ name: 'Legacy', members: [owner, roster, other] });
        const nested = await keymaster.createGroup('Nested');
        await keymaster.updateAsset(nested, { group: { name: 'Nested', members: [shared] } });
        const asset = await keymaster.createSchema();
        await keymaster.updateAsset(roster, { group: { name: 'Roster', members: [shared, nested, owner, asset] } });
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });

        const resolve = jest.spyOn(keymaster, 'resolveDID');
        const view = await keymaster.viewPoll(poll);
        expect(view.isEligible).toBe(true);
        expect(view.results!.votes).toEqual({ eligible: 2, received: 0, pending: 2 });
        for (const did of [roster, shared, nested, owner, other, asset]) {
            expect(resolve.mock.calls.filter(([id]) => id === did)).toHaveLength(1);
        }
    });

    it('excludes a removed voter from live results without discarding their ballot', async () => {
        const alice = await keymaster.createId('Alice');
        const bob = await keymaster.createId('Bob');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, alice);
        await keymaster.addGroupMember(roster, bob);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.setCurrentId('Alice');
        const ballot = await keymaster.votePoll(poll, 1);
        await keymaster.setCurrentId('Bob');
        await keymaster.updatePoll(ballot);
        await keymaster.removeGroupMember(roster, alice);

        const results = (await keymaster.viewPoll(poll)).results!;
        expect(results.votes).toEqual({ eligible: 1, received: 0, pending: 1 });
        expect(results.tally[1].count).toBe(0);
        expect(results.ballots).toEqual([]);
        await expect(keymaster.publishPoll(poll)).rejects.toThrow('poll not final');
        expect((await keymaster.getPoll(poll))!.ballots![alice].ballot).toBe(ballot);
        await keymaster.addGroupMember(roster, alice);
        expect((await keymaster.viewPoll(poll)).results!.votes!.received).toBe(1);
    });

    it('excludes a deactivated agent from eligibility, submission and live results', async () => {
        const voter = await keymaster.createId('Voter');
        await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, voter);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        await keymaster.setCurrentId('Voter');
        const ballot = await keymaster.votePoll(poll, 1);
        await keymaster.revokeDID(voter);

        expect((await keymaster.viewPoll(poll)).isEligible).toBe(false);
        await expect(keymaster.votePoll(poll, 2)).rejects.toThrow('voter not in roster');
        await keymaster.setCurrentId('Owner');
        await expect(keymaster.updatePoll(ballot)).rejects.toThrow('voter not in roster');
        expect((await keymaster.viewPoll(poll)).results!.votes!.eligible).toBe(0);
    });

    it('preserves empty roster and deadline finality', async () => {
        const owner = await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        const template = { ...await keymaster.pollTemplate(), roster };
        const poll = await keymaster.createPoll(template);
        expect((await keymaster.viewPoll(poll)).results).toMatchObject({
            votes: { eligible: 0, received: 0, pending: 0 }, final: true,
        });
        await keymaster.addGroupMember(roster, owner);
        await keymaster.updateAsset(poll, { poll: { ...template, deadline: new Date(0).toISOString() } });
        await expect(keymaster.publishPoll(poll)).resolves.toBe(true);
        expect((await keymaster.getPoll(poll))!.results!.votes!.pending).toBe(1);
    });

    it('does not publish a partial result when a roster member cannot be resolved', async () => {
        const voter = await keymaster.createId('Voter');
        await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, voter);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        const resolve = keymaster.resolveDID.bind(keymaster);
        jest.spyOn(keymaster, 'resolveDID').mockImplementation(async did =>
            did === voter ? { didResolutionMetadata: { error: 'unavailable' } } : resolve(did));

        await expect(keymaster.publishPoll(poll)).rejects.toThrow('Invalid parameter: poll.roster');
        expect((await keymaster.getPoll(poll))!.results).toBeUndefined();

        await keymaster.updateAsset(roster, { group: { name: 'Roster', members: ['did:test:missing'] } });
        await expect(keymaster.viewPoll(poll)).rejects.toThrow('Invalid parameter: poll.roster');

        await keymaster.updateAsset(roster, { group: null });
        await expect(keymaster.publishPoll(poll)).rejects.toThrow('Invalid parameter: poll.roster');
    });

    it('should return a valid view from a new poll', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const did = await keymaster.createPoll(template);
        const view = await keymaster.viewPoll(did);

        expect(view.deadline).toBe(template.deadline);
        expect(view.description).toBe(template.description);
        expect(view.options).toStrictEqual(template.options);
        expect(view.hasVoted).toBe(false);
        expect(view.isEligible).toBe(true);
        expect(view.isOwner).toBe(true);
        expect(view.voteExpired).toBe(false);
        expect(view.results!.ballots).toStrictEqual([]);
        expect(view.results!.tally.length).toBe(4);
        expect(view.results!.votes!.eligible).toBe(1);
        expect(view.results!.votes!.pending).toBe(1);
        expect(view.results!.votes!.received).toBe(0);
        expect(view.results!.final).toBe(false);
    });

    it('should throw on invalid poll id', async () => {
        const did = await keymaster.createId('Bob');

        await expect(keymaster.viewPoll(did)).rejects.toHaveProperty('message', 'Invalid parameter: pollId');
    });
});

describe('votePoll', () => {
    it('should return a valid ballot', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1);
        const ballot = await keymaster.decryptJSON(ballotDid);

        const expectedBallot = {
            poll: pollDid,
            vote: 1,
        };

        expect(ballot).toStrictEqual(expectedBallot);
    });

    it('should allow a spoiled ballot', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1, { spoil: true });
        const ballot = await keymaster.decryptJSON(ballotDid);

        const expectedBallot = {
            poll: pollDid,
            vote: 0,
        };

        expect(ballot).toStrictEqual(expectedBallot);

        await keymaster.updatePoll(ballotDid);
        await keymaster.publishPoll(pollDid);
        const results = (await keymaster.getPoll(pollDid))!.results!;
        expect(results.tally[0]).toStrictEqual({ vote: 0, option: 'spoil', count: 1 });
        expect(results.votes).toStrictEqual({ eligible: 1, received: 1, pending: 0 });
        expect(results.ballots).toBeUndefined();

        await keymaster.publishPoll(pollDid, { reveal: true });
        expect((await keymaster.getPoll(pollDid))!.results!.ballots).toMatchObject([
            { voter: bobDid, ballot: ballotDid, vote: 0, option: 'spoil' },
        ]);

        await keymaster.updatePoll(await keymaster.votePoll(pollDid, 1));
        expect((await keymaster.viewPoll(pollDid)).results!.tally.map(t => t.count)).toEqual([0, 1, 0, 0]);
        await keymaster.updatePoll(ballotDid);
        expect((await keymaster.viewPoll(pollDid)).results!.tally.map(t => t.count)).toEqual([1, 0, 0, 0]);
    });

    it.each([0, 1.5, 5])('should not return a ballot for invalid vote %s without spoil', async vote => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const pollDid = await keymaster.createPoll(template);

        await expect(keymaster.votePoll(pollDid, vote))
            .rejects.toHaveProperty('message', 'Invalid parameter: vote');
    });

    it('should not return a ballot for an ineligible voter', async () => {
        await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        const template = await keymaster.pollTemplate();

        template.roster = rosterDid;

        const pollDid = await keymaster.createPoll(template);

        await expect(keymaster.votePoll(pollDid, 5))
            .rejects.toHaveProperty('message', 'Invalid parameter: voter not in roster');
    });

    it('should throw on an invalid poll id', async () => {
        const did = await keymaster.createId('Bob');

        await expect(keymaster.votePoll(did, 1)).rejects.toHaveProperty('message', 'Invalid parameter: pollId');
    });
});

describe('updatePoll', () => {
    it('stores ballots and results in place on a legacy poll', async () => {
        const owner = await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, owner);
        const did = await keymaster.createAsset({ ...await keymaster.pollTemplate(), roster });
        const ballot = await keymaster.votePoll(did, 1, { spoil: true });

        await keymaster.updatePoll(ballot);
        expect((await keymaster.getPoll(did))?.ballots?.[owner].ballot).toBe(ballot);
        await keymaster.publishPoll(did);
        expect((await keymaster.getPoll(did))?.results?.tally[0].count).toBe(1);
        await keymaster.unpublishPoll(did);
        const asset = await keymaster.resolveAsset(did);
        expect(asset.results).toBeUndefined();
        expect(asset.poll).toBeUndefined();
        expect(asset.ballots[owner].ballot).toBe(ballot);
    });

    it('rejects invalid encrypted votes without replacing an accepted ballot', async () => {
        const owner = await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, owner);
        const poll = await keymaster.createPoll({ ...await keymaster.pollTemplate(), roster });
        const valid = await keymaster.votePoll(poll, 3);
        await keymaster.updatePoll(valid);

        for (const vote of [undefined, null, '1', true, 1.5, -1, 4]) {
            const invalid = await keymaster.encryptJSON({ poll, vote }, owner);
            await expect(keymaster.updatePoll(invalid)).rejects.toThrow('Invalid parameter: ballot');
        }
        expect((await keymaster.getPoll(poll))!.ballots![owner].ballot).toBe(valid);
    });

    it('blocks publication of a stored fractional vote until it is replaced', async () => {
        const owner = await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, owner);
        const poll = { ...await keymaster.pollTemplate(), roster };
        const did = await keymaster.createPoll(poll);
        const ballot = await keymaster.encryptJSON({ poll: did, vote: 1.5 }, owner);
        const ballots = { [owner]: { ballot, received: new Date().toISOString() } };
        await keymaster.updateAsset(did, { poll: { ...poll, ballots } });

        await expect(keymaster.viewPoll(did)).rejects.toThrow('Invalid parameter: ballot.vote');
        await expect(keymaster.publishPoll(did)).rejects.toThrow('Invalid parameter: ballot.vote');
        await keymaster.updatePoll(await keymaster.votePoll(did, 1));
        await expect(keymaster.publishPoll(did)).resolves.toBe(true);
    });

    it('should update poll with valid ballot', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();
        template.roster = rosterDid;
        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1);

        const ok = await keymaster.updatePoll(ballotDid);
        const poll = (await keymaster.getPoll(pollDid))!;

        expect(ok).toBe(true);
        expect(poll.ballots![bobDid].ballot).toBe(ballotDid);
    });

    it('should reject non-ballots', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();
        template.roster = rosterDid;
        const pollDid = await keymaster.createPoll(template);

        await expect(keymaster.updatePoll(pollDid))
            .rejects.toHaveProperty('message', 'Invalid parameter: ballot');
    });

    it('should throw on invalid ballot id', async () => {
        const bob = await keymaster.createId('Bob');
        const did = await keymaster.encryptJSON(mockJson, bob);

        await expect(keymaster.updatePoll(did)).rejects.toHaveProperty('message', 'Invalid parameter: ballot');
    });

    it('should throw on invalid poll id', async () => {
        const bob = await keymaster.createId('Bob');

        const ballot = {
            poll: bob,
            vote: 1,
        };

        const did = await keymaster.encryptJSON(ballot, bob);

        await expect(keymaster.updatePoll(did))
            .rejects.toHaveProperty('message', expect.stringContaining('Cannot find poll related to ballot'));
    });
});

describe('publishPoll', () => {
    it('rejects a stored ballot changed to reference another poll', async () => {
        const voter = await keymaster.createId('Voter');
        await keymaster.createId('Owner');
        const roster = await keymaster.createGroup('Roster');
        await keymaster.addGroupMember(roster, voter);
        const template = { ...await keymaster.pollTemplate(), roster };
        const poll = await keymaster.createPoll(template);
        const other = await keymaster.createPoll({ ...template, description: 'Other poll' });
        await keymaster.addName('first-poll', poll);
        await keymaster.setCurrentId('Voter');
        const ballot = await keymaster.votePoll(poll, 1);
        const replacement = await keymaster.votePoll(other, 2);
        await keymaster.setCurrentId('Owner');
        await keymaster.updatePoll(ballot);
        expect((await keymaster.viewPoll('first-poll')).results!.final).toBe(true);

        await keymaster.setCurrentId('Voter');
        await keymaster.updateAsset(ballot, await keymaster.resolveAsset(replacement));
        await keymaster.setCurrentId('Owner');
        await expect(keymaster.publishPoll('first-poll', { reveal: true })).rejects.toThrow('Invalid parameter: ballot');
        expect((await keymaster.getPoll(poll))!.results).toBeUndefined();
    });

    it('should publish results to poll', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();
        template.roster = rosterDid;
        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1);
        await keymaster.updatePoll(ballotDid);
        const ok = await keymaster.publishPoll(pollDid);

        const poll = (await keymaster.getPoll(pollDid))!;

        expect(ok).toBe(true);
        expect(poll.results!.final).toBe(true);
        expect(poll.results!.votes!.eligible).toBe(1);
        expect(poll.results!.votes!.pending).toBe(0);
        expect(poll.results!.votes!.received).toBe(1);
        expect(poll.results!.tally.length).toBe(4);
        expect(poll.results!.tally[0]).toStrictEqual({
            vote: 0,
            option: 'spoil',
            count: 0,
        });
        expect(poll.results!.tally[1]).toStrictEqual({
            vote: 1,
            option: 'yes',
            count: 1,
        });
        expect(poll.results!.tally[2]).toStrictEqual({
            vote: 2,
            option: 'no',
            count: 0,
        });
        expect(poll.results!.tally[3]).toStrictEqual({
            vote: 3,
            option: 'abstain',
            count: 0,
        });
    });

    it('should reveal results to poll', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();
        template.roster = rosterDid;
        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1);
        await keymaster.updatePoll(ballotDid);
        const ok = await keymaster.publishPoll(pollDid, { reveal: true });
        const poll = (await keymaster.getPoll(pollDid))!;

        expect(ok).toBe(true);
        expect(poll.results!.ballots!.length).toBe(1);
        expect(poll.results!.ballots![0]).toStrictEqual({
            ballot: ballotDid,
            voter: bobDid,
            vote: 1,
            option: 'yes',
            received: expect.any(String),
        });
    });
});

describe('unpublishPoll', () => {
    it('should remove results from poll', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();
        template.roster = rosterDid;
        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1);
        await keymaster.updatePoll(ballotDid);
        await keymaster.publishPoll(pollDid);
        const ok = await keymaster.unpublishPoll(pollDid);

        const poll = (await keymaster.getPoll(pollDid))!;

        expect(ok).toBe(true);
        expect(poll.results).toBe(undefined);
    });

    it('should throw when non-owner tries to update poll', async () => {
        const bobDid = await keymaster.createId('Bob');
        const rosterDid = await keymaster.createGroup('mockRoster');
        await keymaster.addGroupMember(rosterDid, bobDid);
        const template = await keymaster.pollTemplate();
        template.roster = rosterDid;
        const pollDid = await keymaster.createPoll(template);
        const ballotDid = await keymaster.votePoll(pollDid, 1);
        await keymaster.updatePoll(ballotDid);
        await keymaster.publishPoll(pollDid);
        await keymaster.createId('Alice');

        await expect(keymaster.unpublishPoll(pollDid))
            .rejects.toHaveProperty('message', `Invalid parameter: ${pollDid}`);
    });
});
