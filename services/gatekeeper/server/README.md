# MDIP Gatekeeper REST API server

The Gatekeeper service is responsible for guarding the integrity of the local DID database.
Every DID has an associated sequence of operations, starting with a create operation.
The Gatekeeper ensures that only valid and verified operations are added to the DID database so that it can resolve the correct consensus JSON documents for a given DID.

Operations come from Keymaster clients such as end-user wallets and network mediators such as the Hyperswarm mediator (used to distribute operations between nodes) and Bitcoin mediator (used to impose an objective order on operations for network consensus).

The server verifies secp256k1 signatures in one worker thread. Gatekeeper still resolves signing keys and applies events in order. Requests use the inline verifier if the worker is unavailable or its queue is full.

## Environment variables

| variable | default | description |
| --- | --- | --- |
| `KC_GATEKEEPER_PORT` | 4224 | Service port |
| `KC_GATEKEEPER_DB` | redis | DID database adapter, must be `redis`, `json`, `mongodb`, `sqlite`, or `postgres` |
| `KC_GATEKEEPER_DID_PREFIX` | did:test | Fallback `did:<method>` prefix when a signed create operation does not specify one. Method names use only lowercase letters and digits |
| `KC_GATEKEEPER_REGISTRIES` | local,hyperswarm | Comma-separated registries accepted by this node |
| `KC_GATEKEEPER_JSON_LIMIT` | 4mb | Maximum JSON request-body size accepted by the API |
| `KC_GATEKEEPER_MAX_OP_BYTES` | 65536 | Maximum UTF-8 byte length of a JSON-stringified operation |
| `KC_GATEKEEPER_SERVE_CLIENT` | true | Serve the Gatekeeper web client from the API process |
| `KC_IPFS_URL` | http://localhost:5001/api/v0 | IPFS RPC URL |
| `KC_IPFS_ENABLE` | true | Enable IPFS-backed CAS endpoints |
| `KC_IPFS_CLUSTER_URL` | (no default) | Optional IPFS Cluster API URL |
| `KC_IPFS_CLUSTER_AUTH_HEADER` | (no default) | Optional authorization header sent to IPFS Cluster |
| `KC_GATEKEEPER_GC_INTERVAL` | 15 | Minutes between bounded indexed expiration-cleanup runs (0 to disable scheduled cleanup) |
| `KC_GATEKEEPER_TRUST_PROXY` | false | If true, trust upstream proxy headers when determining client IP (`req.ip`) |
| `KC_GATEKEEPER_RATE_LIMIT_ENABLED` | false | Enable API rate limiting |
| `KC_GATEKEEPER_RATE_LIMIT_WINDOW_VALUE` | 1 | Time window size for rate limiting |
| `KC_GATEKEEPER_RATE_LIMIT_WINDOW_UNIT` | minute | Time unit for rate limiting window: `second`, `minute`, or `hour` |
| `KC_GATEKEEPER_RATE_LIMIT_MAX_REQUESTS` | 600 | Max requests allowed per client during one window |
| `KC_GATEKEEPER_RATE_LIMIT_WHITELIST` | (empty) | Comma-separated IP/CIDR list to bypass limits |
| `KC_GATEKEEPER_RATE_LIMIT_SKIP_PATHS` | /api/v1/ready | Comma-separated API paths excluded from limits |
| `KC_MONGODB_URL` | mongodb://localhost:27017/?replicaSet=rs0 | MongoDB connection string when `KC_GATEKEEPER_DB=mongodb` |
| `KC_REDIS_URL` | redis://localhost:6379 | Redis connection string when `KC_GATEKEEPER_DB=redis` |
| `KC_POSTGRES_URL` | postgresql://mdip:mdip@localhost:5432/mdip | PostgreSQL connection string when `KC_GATEKEEPER_DB=postgres` |
| `KC_POSTGRES_POOL_MAX` | 10 | Maximum number of Gatekeeper PostgreSQL pool connections |
| `KC_POSTGRES_CONNECTION_TIMEOUT_MS` | 3000 | Maximum time to establish or obtain a PostgreSQL connection |
| `KC_POSTGRES_KEEP_ALIVE` | true | Enable TCP keep-alive for PostgreSQL connections |
| `KC_POSTGRES_KEEP_ALIVE_INITIAL_DELAY_MS` | 10000 | Delay before the first PostgreSQL TCP keep-alive probe |
| `KC_POSTGRES_IDLE_TIMEOUT_MS` | 30000 | Close idle PostgreSQL pool connections after this delay. Set to 0 to disable |
| `KC_POSTGRES_MAX_LIFETIME_SECONDS` | 300 | Re-create PostgreSQL connections after this lifetime. Set to 0 to disable |
| `KC_LOG_LEVEL` | info | Log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent` |

## MongoDB deployment requirement

When `KC_GATEKEEPER_DB=mongodb`, Gatekeeper requires MongoDB transactions so DID/block mutations and search-index cursor records commit atomically. MongoDB transactions require a replica set or sharded cluster. A standalone `mongod` is not supported and Gatekeeper will fail during startup.

The repository `docker-compose.yml` starts MongoDB as a single-node replica set named `rs0` and uses `KC_MONGODB_URL=mongodb://mongodb:27017/?replicaSet=rs0` for containers. Its healthcheck waits until the replica set has a writable primary before starting dependent services. Existing Mongo-backed deployments must use a replica set with a reachable primary, or a managed replica-set/sharded MongoDB deployment, before starting Gatekeeper with this adapter.

## Expiration cleanup and database verification

Scheduled garbage collection queries Gatekeeper's lifecycle index for expired
DIDs and their direct dependents. It does not enumerate all DID histories,
calculate statistics, or run a signature audit. Each run handles at most 50
pages of 100 candidate examinations, yielding between pages and preserving
unfinished work for the next cycle. A large history can still make an individual
candidate expensive. The work budget is not a hard time deadline.
If a database reset invalidates an active cleanup pass, the scheduler discards
its stale continuation and immediately restarts within the current page budget.

The lifecycle index is maintained atomically with history changes on every
supported adapter. Existing databases receive a one-time backfill during
startup. Allow that initialization to finish before readiness. No database
reset is required. Setting `KC_GATEKEEPER_GC_INTERVAL=0` disables scheduled
cleanup while retaining normal metadata maintenance. Use one Gatekeeper writer
per authoritative database namespace and stop older writers before upgrading.

`GET /api/v1/db/verify` and `admin verify-db` explicitly run the expensive
integrity audit. `verified` means successfully audited retained DIDs. An
incomplete audit returns an error when dependencies, legacy formats or storage
errors prevent a conclusion. It preserves those uncertain histories, although
earlier completed repairs are not rolled back. Full audits are never scheduled
by garbage collection.

## Database resets

The existing reset endpoint retains its namespace scope and response. PostgreSQL
can clear Gatekeeper's bulk-data tables with `TRUNCATE` when they contain no other
namespace and exclusive access is immediately available. Otherwise it uses
scoped deletes. Row security, user triggers or unavailable truncate privileges
also retain the scoped path. The reset strategy is logged after commit.

Pause ingestion and other table users before a planned reset to allow the bulk
path reliably. It briefly locks those tables. Reset still regenerates the index
epoch and initializes empty lifecycle state, causing consumers to rebuild through
their existing epoch checks. Other namespaces and unrelated metadata are retained.

Bulk reset reduces deletion WAL. Reimporting operations and rebuilding downstream
stores still generate WAL, so the PostgreSQL archive pipeline must keep up.

## Lightweight status and DID statistics

`GET /api/v1/status` reports Gatekeeper uptime, process memory, and live queue
counts.

```json
{
  "uptimeSeconds": 120,
  "eventsQueue": { "staged": 2, "pending": 3, "processing": 1, "total": 6, "active": true },
  "memoryUsage": { "rss": 100000000, "heapTotal": 80000000, "heapUsed": 60000000, "external": 10000000, "arrayBuffers": 5000000 }
}
```

Queue categories are disjoint. `staged` means admitted work awaiting processing,
`pending` means retained work waiting after a deferred import, and
`processing` means events reserved by the active processing page. `total` is their
sum. Raw operation bodies are not included. Memory counters are byte counts.

## Bounded event imports

Gatekeeper reserves a transient admission window of at most 300 events and
1.25 MiB of serialized event data. Its retained pending queue holds at most
10,000 events and 64 MiB. Existing pending events are retained when capacity is
full. New events that cannot fit are refused with retryable capacity outcomes.

`POST /api/v1/batch/import` and `POST /api/v1/dids/import` return
`capacityDeferred` and `capacityDeferredIndices` for refused inputs. Callers
must retain and retry those inputs later. `processedIndices` identifies events
already held by Gatekeeper, which may still be awaiting validation or a
dependency. These indices follow submitted batch order, with DID histories
flattened for `/dids/import`. Admission does not prove durable acceptance.

`POST /api/v1/events/process` attempts at most 300 events and 512 KiB per page.
Consume each page and call again while `hasMore` is true. A false `hasMore` with
non-zero `pending` means work is waiting for dependencies and should not be
retried immediately. `capacityDeferredHashes` identifies operations that could
not be retained after processing, so callers can retry them later. A busy
response or client timeout does not cancel the server's active processing.
`rejectedEvents` identifies the exact failed event envelopes. Match their registry
and ordering metadata when attributing rejection to a submitted confirmation.

Deploy Gatekeeper and its mediators together for this processing contract.
The admin file-import commands drain processing pages and retain refused inputs
for bounded retries. No database reset is required.

## Bounded publication queue reads

`GET /api/v1/queue/{registry}` returns the current queue head page rather than
the complete publication queue. A non-empty page contains at most 300
operations, and the exact UTF-8 byte length of its serialized JSON array is at
most 512 KiB, including brackets and commas. Optional `limit` and `maxBytes`
query parameters may request smaller positive bounds, but cannot raise those
server maximums. An empty queue returns `[]` even when `maxBytes` is less than
two because no operation page is published.

Clear a successfully published page with
`POST /api/v1/queue/{registry}/clear`, then read again for the next page.
Reading again before clearing returns the same head page. If the first operation
cannot fit within the requested byte bound, the read returns HTTP 409 with
`{ "error": "queue_operation_exceeds_page_limit" }` and leaves the queue
unchanged.

## Event requests across a database reset

`POST /api/v1/batch/import`, `POST /api/v1/events/process` and
`POST /api/v1/queue/{registry}/clear` accept the optional
`X-MDIP-Index-Epoch` header. Use the `indexEpoch` returned by index export to
bind work to that database generation. A reset drains active event work before
clearing the database. Requests carrying the previous epoch then return HTTP
409 with `{ "error": "gatekeeper_index_epoch_changed" }` and make no changes.
Discard old queued synchronization work and refresh the index before retrying.
Requests without this header retain their existing behavior.


## Index export

`POST /api/v1/index/export` supports paginated snapshots and incremental changes.
Snapshots always contain DID histories. Changes include histories by default.
To request operations without loading complete histories, send:

```json
{
  "mode": "changes",
  "cursor": "1234",
  "limit": 500,
  "includeOperations": true,
  "includeDIDHistories": false
}
```

`includeDIDHistories` defaults to true. When false, `dids` contains only per-page
removal records shaped as `{ "did": "...", "events": [], "removed": true }`,
or an empty array. The last change for each canonical DID suffix wins across
prefix aliases, so recreation under an alias cancels an earlier removal in the
same page. These records describe the selected page, not a separate lookup of
current DID existence. Signed operations and their DID labels remain unchanged.

The two options are independent. Setting `includeDIDHistories` to false does
not enable `includeOperations`. When operations are requested, `operations` is
an array even when empty, and `removedOperations` is omitted when empty.
`blocks`, cursors, `indexEpoch` and `hasMore` retain their existing meanings.
Continue while `hasMore` is true even when `dids` or `operations` is empty.
Pass returned cursors back unchanged. After a snapshot, use its
`checkpointCursor` as the first changes cursor. Restart the snapshot when
`indexEpoch` changes.

Omitting the new option preserves existing responses. Older servers that already
support operation exports may ignore it and continue returning histories.
Search Server uses the default histories. No database reset is needed for this
option.

### Index export limitation

`POST /api/v1/index/export` is intended to let consumers sync DID event histories using a cursor to avoid full database reads. Snapshot export includes DID events, the checkpoint cursor used to continue with incremental changes, and an `indexEpoch` that changes when the backing index database is reset or replaced. It does not currently include Gatekeeper's blockchain table.

Consumers can rebuild DID documents and preserve accepted DID operation order from the event stream, but resolved DID metadata may omit chain timestamp proof bounds that require blockchain lookups, including block `height`, `hash`, and `time`.

## IPFS disabled mode

Set `KC_IPFS_ENABLE=false` to run Gatekeeper without IPFS. In this mode:

- DID generation, event storage, and resolution continue without IPFS
- CAS endpoints (`/api/v1/cas/*`) return `503 IPFS disabled`
