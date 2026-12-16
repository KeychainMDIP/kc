# MDIP Keymaster

Keymaster is a client library for the MDIP.
It manages a wallet with any number of identities.

## Installation

```bash
npm install @mdip/keymaster
```

## Usage

### Library

Construct the library with three dependencies:

- a configured gatekeeper instance
- a wallet database
- a cipher library (@mdip/cipher/node for servers or @mdip/cipher/web for web browsers)

Install the Gatekeeper and cipher packages when using Keymaster as an embedded library:

```bash
npm install @mdip/gatekeeper @mdip/cipher
```

#### Node application

```js
import GatekeeperClient from '@mdip/gatekeeper/client';
import WalletJson from '@mdip/keymaster/wallet/json';
import CipherNode from '@mdip/cipher/node';
import Keymaster from '@mdip/keymaster';

const gatekeeper = new GatekeeperClient();
await gatekeeper.connect({
    url: 'http://gatekeeper-host:4224',
    waitUntilReady: true,
    intervalSeconds: 5,
    chatty: true,
});
const wallet = new WalletJson();
const cipher = new CipherNode();
const passphrase = 'SuperSecurePassphrase';
const keymaster = new Keymaster({
    gatekeeper,
    wallet,
    cipher,
    passphrase,
    didPrefix: 'did:test'
});

const newId = await keymaster.createId('Bob');
```

#### Browser wallet

```js
import GatekeeperClient from '@mdip/gatekeeper/client';
import WalletWeb from '@mdip/keymaster/wallet/web';
import CipherWeb from '@mdip/cipher/web';
import Keymaster from '@mdip/keymaster';

const gatekeeper = new GatekeeperClient();
await gatekeeper.connect({
    url: 'http://gatekeeper-host:4224',
    waitUntilReady: true,
    intervalSeconds: 5,
    chatty: true
});
const wallet = new WalletWeb();
const cipher = new CipherWeb();
const passphrase = 'SuperSecurePassphrase';
const keymaster = new Keymaster({
    gatekeeper,
    wallet,
    cipher,
    passphrase,
    didPrefix: 'did:test'
});

const newId = await keymaster.createId('Bob');
```

### Client

The KeymasterClient is used to communicate with a keymaster REST API service.

```js
import KeymasterClient from '@mdip/keymaster/client';

const keymaster = new KeymasterClient();
await keymaster.connect({
    url: 'http://keymaster-host:4226',
    waitUntilReady: true,
    intervalSeconds: 5,
    chatty: true
});

const newId = await keymaster.createId('Bob');
```

`KeymasterClient` and `SearchClient` requests time out after 60 seconds by
default. Set `timeoutMs` to use a different positive, finite deadline. Long-running
services can pass an `AbortSignal` as `signal`. Aborting it cancels active
requests and readiness waits.

### Polls

You can pass a group DID or a wallet alias as `roster` to `createPoll`.
The poll stores the group DID so other wallets can resolve it.

Use `isPollVoter(keymaster, rosterDid, voterDid)` to check eligibility.
`buildPollNotice(keymaster, pollDid)` returns a message addressed to the
individual voters for use with `createNotice`. It requires a stored roster DID
because legacy aliases can refer to different groups in different wallets.
Both helpers are exported from `@mdip/keymaster`.

Polls count each active agent DID once across the current roster and its
subgroups. Removing a voter excludes their ballot from live results. Adding
the voter back makes the stored ballot count again. Published results are a
snapshot. The owner can publish once everyone has voted or the deadline passes.

Use `votePoll(pollDid, 1, { spoil: true })` to create a spoiled ballot. The option
number is ignored. A spoiled ballot counts as received and appears in the
`spoil` tally at index zero.

### Wallet cleanup

`fixWallet()` removes malformed DIDs and entries whose resolved DID document is
deactivated. If resolution fails, including a `notFound` result, cleanup stops
without saving any removals. A DID missing from one Gatekeeper may not have
synchronized yet. If cleanup removes the current identity, it selects the first
remaining identity, or clears `current` if none remain.
