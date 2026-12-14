# MDIP Gatekeeper

Gatekeeper is a node library for the MDIP.
It manages a local database of DIDs on the MDIP network.
Gatekeeper verifies secp256k1 signatures with the native Node binding when available
and uses the Noble verifier on other platforms for portability.
Gatekeeper functions are used to Create, Read, Update, and Delete DIDs (CRUD).

## Installation

```bash
npm install @mdip/gatekeeper
```

## Usage

### Library

Construct the library with one of the supported database adapters:

- JSON - @mdip/gatekeeper/db/json
- JSON with memory cache - @mdip/gatekeeper/db/json-cache
- SQLite - @mdip/gatekeeper/db/sqlite
- MongoDB - @mdip/gatekeeper/db/mongo
- Redis - @mdip/gatekeeper/db/redis
- PostgreSQL - @mdip/gatekeeper/db/postgres

The file-backed JSON adapters reject unreadable or malformed existing databases at startup and atomically persist every successful mutation. The cached adapter retains parsed data in memory for reads but writes through to disk before reporting success.

The MongoDB adapter requires a replica set or sharded cluster because DID/block writes and index cursor writes are committed in MongoDB transactions. For local Docker Compose usage, the repository starts MongoDB as a single-node replica set named `rs0`. Standalone MongoDB deployments must be updated before using the adapter.

```js
import Gatekeeper from '@mdip/gatekeeper';
import DbRedis from '@mdip/gatekeeper/db/redis';

const db_redis = new DbRedis('mdip-test');
await db_redis.start();

const gatekeeper = new Gatekeeper({ db: db_redis, ipfsEnabled: false });
const did = 'did:test:z3v8AuaTV5VKcT9MJoSHkSTRLpXDoqcgqiKkwGBNSV4nVzb6kLk';
const docs = await gatekeeper.resolveDID(did);
console.log(JSON.stringify(docs, null, 4));
```

### Expiration cleanup and integrity audits

Gatekeeper maintains a derived index of expiration times and current controller
relationships alongside accepted histories. Adapter startup backfills existing
databases before they are ready. No database reset is needed. Stop older
Gatekeeper writers before upgrading and run one Gatekeeper writer per database
namespace. Backups must include a consistent snapshot of histories and derived
metadata. An incomplete or mismatched index cannot authorize deletion.

`collectExpiredDIDs()` performs bounded expiration cleanup on the concrete
Gatekeeper library. Its result contains `examined`, `expired`, `deferred`,
`hasMore`, and a `continuation` when another page remains. Pass that continuation
to the next call. Reset invalidates old continuations. There is no HTTP endpoint
for this internal maintenance operation.

Cleanup uses the latest accepted state, including unconfirmed updates. It
revalidates due DIDs before physically removing them and emits the existing
index removal records. An expired agent's directly controlled assets are
cleaned in bounded batches before the agent is removed. Partial cascades survive
restart. Renewal stops further cleanup, but already completed removals are not
rolled back. Unavailable or uncertain histories are retained for another
attempt. This does not change whether peers can subsequently re-import expired
histories.

PostgreSQL resets prefer a bulk truncate when the namespace owns all rows in
Gatekeeper's data tables and exclusive access is available. Shared tables, busy
access, row security or user triggers retain namespace-scoped deletion. Metadata
and index sequence behavior are preserved. Resets log the selected strategy.
Quiesce ingestion and other table users during planned resets to allow the bulk
path. This reduces reset WAL, while resynchronization still generates WAL and
requires sufficient archive capacity.

`verifyDb()` is a separate, expensive cryptographic audit. It does not trust a
previous successful audit as proof that stored data is still intact. It may
repair histories with conclusively invalid signatures and perform expiration
cleanup. Missing dependencies, unsupported legacy formats and storage failures
produce an incomplete-audit error rather than a successful verification count
or deletion of uncertain data. Earlier completed repairs are not rolled back if
a later audit step fails. Successful results keep the existing `total`,
`verified`, `expired`, and `invalid` fields. Legacy updates without `previd`
remain supported.

Expiration repair within an audit also has a finite work budget. A large
expiration backlog may remain afterward. Such retained DIDs can be counted as
cryptographically verified even though a later cleanup cycle will remove them.

### Import performance

Imports reuse the target history already read and cache the CIDs of stored
operations by their exact contents. Each Gatekeeper instance retains at most
10,000 cache entries and 64 MiB of accounted string data. Cache structures and
temporary allocations require additional memory. Least recently used entries
are evicted, and a successful database reset clears the cache.

Within one `processEvents()` page, repeated updates to the same DID can reuse
its history after a successful append. The page has an 8 MiB budget measured
in serialized UTF-8 JSON. Larger histories fall back to database reads.
An intervening write or maintenance lock on the same DID invalidates reuse.
Controller resolution and public reads continue to use the database.

Incoming operation CIDs and signatures are still verified. Explicit database
audits recompute historical CIDs independently of the import cache.

### Bounded event imports

Imported events use a bounded transient page and a bounded retained-pending
queue. `importBatch()` reports retryable admission backpressure through
`capacityDeferredIndices` and identifies events already held by Gatekeeper
through `processedIndices`. Callers must retry capacity-deferred inputs later.

`processEvents()` returns one bounded page. Call it again while `hasMore` is
true, handling each result before requesting the next page. A false `hasMore`
with a non-zero `pending` count means the retained events are waiting for a
missing controller or predecessor and should not be retried immediately.
Retained events are retried when their target or a traversed controller changes,
including local submissions and DID-prefix aliases. Unidentified or unusually
large dependency sets are conservatively retried after any DID mutation.
Unrelated arrivals do not repeatedly revalidate known, unchanged dependencies.
`rejectedEvents` identifies the exact rejected envelopes, including their registry
and ordering metadata. A rejection of the same signed operation in another
envelope does not prove a submitted native confirmation was rejected.

### Client

`getQueue(registry)` returns the current publication-queue head page, not the
complete queue. A non-empty page contains at most 300 operations, and the exact
UTF-8 byte length of its serialized JSON array is at most 512 KiB, including
brackets and commas. Pass `{ limit, maxBytes }` to request a smaller page,
clear the returned operations after successful publication, then read again to
obtain the next page. Re-reading before clearing returns the same head page. An
empty queue returns `[]` even when `maxBytes` is less than two because no
operation page is published.

Incremental `exportIndex()` requests include changed DID histories by default.
Set `includeDIDHistories: false` in changes mode to skip those history reads and
receive only per-page DID removal records in `dids`. Set `includeOperations: true`
independently to receive ordered operations and operation removals. Snapshots
always include histories. See the [API documentation](../../services/gatekeeper/server/README.md#index-export)
for cursor handling and an example.

The GatekeeperClient is used to communicate with a Gatekeeper REST API service.

```js
import GatekeeperClient from '@mdip/gatekeeper/client';

// Try connecting to the gatekeeper service every second,
// and start reporting (chatty) if not connected after 5 attempts
const gatekeeper = new GatekeeperClient();
await gatekeeper.connect({
    url: 'http://gatekeeper-host:4224',
    waitUntilReady: true,
    intervalSeconds: 1,
    chatty: false,
    becomeChattyAfter: 5
});

const did = 'did:test:z3v8AuaTV5VKcT9MJoSHkSTRLpXDoqcgqiKkwGBNSV4nVzb6kLk';
const docs = await gatekeeper.resolveDID(did);
console.log(JSON.stringify(docs, null, 4));
```

Client requests time out after 60 seconds by default. Set `timeoutMs` to use a
different positive, finite deadline. Long-running services can pass an `AbortSignal` as
`signal`. Aborting it cancels active requests and readiness waits.
