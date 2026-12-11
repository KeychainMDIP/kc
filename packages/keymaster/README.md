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

### Select credentials for a challenge response

Pass `credentialDids` to `createResponse()` to present specific held credentials:

```js
const responseDid = await keymaster.createResponse(challengeDid, {
    credentialDids: [null, chosenCredentialDid],
});
```

Each position refers to the same entry in `challenge.credentials`, including
when a schema is requested more than once. A `null` or omitted trailing entry
keeps automatic selection of the first valid match in wallet order; it does not
skip the request. Omit the option to select automatically for every request.
An explicit DID must be held by the responder and pass the usual subject,
schema, issuer, validity and signature checks. Invalid selections reject the
request before any presentations are created, with no automatic substitution.

For `KeymasterClient` or `POST /api/v1/response`, upgrade the Keymaster server
before relying on explicit selection. Older servers ignore the option.

### Wallet cleanup

`fixWallet()` removes malformed DIDs and entries whose resolved DID document is
deactivated. If resolution fails, including a `notFound` result, cleanup stops
without saving any removals. A DID missing from one Gatekeeper may not have
synchronized yet. If cleanup removes the current identity, it selects the first
remaining identity, or clears `current` if none remain.
