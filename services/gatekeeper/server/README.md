# MDIP Gatekeeper REST API server

The Gatekeeper service is responsible for guarding the integrity of the local DID database.
Every DID has an associated sequence of operations, starting with a create operation.
The Gatekeeper ensures that only valid and verified operations are added to the DID database so that it can resolve the correct consensus JSON documents for a given DID.

Operations come from Keymaster clients such as end-user wallets and network mediators such as the Hyperswarm mediator (used to distribute operations between nodes) and Bitcoin mediator (used to impose an objective order on operations for network consensus).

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
| `KC_GATEKEEPER_RESET_DB` | false | Explicit `true` resets the selected namespace during every process start |
| `KC_GATEKEEPER_READ_ONLY` | false | PostgreSQL only: start as a fixed reader that never claims write ownership |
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
If a database reset invalidates an active cleanup pass, a new process starts
without that stale continuation.

The lifecycle index is maintained atomically with history changes on every
supported adapter. Existing databases receive a one-time backfill during
startup. Allow that initialization to finish before readiness. No database
reset is required. Setting `KC_GATEKEEPER_GC_INTERVAL=0` disables scheduled
cleanup while retaining normal metadata maintenance. Use one Gatekeeper writer
per authoritative namespace. PostgreSQL enforces that ownership during compatible
rolling deployments; other adapters require one running instance.

`GET /api/v1/db/verify` and `admin verify-db` explicitly run the expensive
integrity audit. `verified` means successfully audited retained DIDs. An
incomplete audit returns an error when dependencies, legacy formats or storage
errors prevent a conclusion. It preserves those uncertain histories, although
earlier completed repairs are not rolled back. Full audits are never scheduled
by garbage collection.

## PostgreSQL rolling updates

Rolling writer handoff is supported only with `KC_GATEKEEPER_DB=postgres`.
All overlapping instances must use the same database, namespace, DID prefix and
registry configuration, and PostgreSQL connections must be direct or use a
session-pooling proxy because ownership uses session advisory locks. Deploy the
first coordinated version with every older, unfenced Gatekeeper stopped. Upgrade
Java consumers before that rollout: older Java clients reject the new status
field. Upgrade importers and mediators before overlap so inconclusive admissions
are replayed.

For the first upgrade to incremental DID resolution, update the writer before
the fixed readers. The writer adds the nullable `chain_confirmed` column at
startup. Existing histories need no backfill, database reset or manual SQL.

Start the replacement while the current writer is still running. Startup waits
for admitted reads and writes, validates the coordination and lifecycle state,
then commits the new owner. The old process remains ready and serves consistent
reads, but it never promotes itself again. Start another compatible instance to
claim ownership if the writer exits. A failed or incompatible takeover leaves
the existing owner unchanged.

`GET /api/v1/status` reports `role` as `writer` or `reader`. Both roles return
ready. Route mutations only to a ready instance whose status says `writer`;
route reads to either role. DID changes, imports, processing, queue access and
clearing, registry listing, verification, CAS writes, block writes and scheduled
cleanup are writer-only. A confirmed reader returns HTTP 503 with
`{"error":"gatekeeper_read_only"}`. Bounded lock contention returns HTTP 503
with `error` set to `database_unavailable`. Version, DID generation and CAS reads
do not require a database guard.

Set `KC_GATEKEEPER_READ_ONLY=true` on PostgreSQL instances that must remain
readers. A compatible writer must initialize the namespace first. A fixed
reader validates the existing coordination, index epoch and lifecycle state but
does not alter the schema, backfill metadata, claim ownership or run expiration
cleanup. It remains a reader if the writer exits; restart it without the setting
to allow it to claim ownership. Read-only mode is rejected for other adapters
and cannot be combined with startup reset.

For load balancing, use two independently health-checked target groups. Check
the reader group directly with `GET /api/v1/ready?role=reader` and the writer
group with `GET /api/v1/ready?role=writer`. Each returns 200 only when the
instance is ready and has the requested role, so the load balancer does not
need to inspect the JSON response. Route unmatched requests to the writer. Send
only these method-and-path combinations to the reader group:

- `GET /api/v1/version`, `/api/v1/status`, `/api/v1/did/:did`,
  `/api/v1/cas/json/:cid`, `/api/v1/cas/text/:cid`,
  `/api/v1/cas/data/:cid`, `/api/v1/block/:registry/latest` and
  `/api/v1/block/:registry/:blockId`;
- `POST /api/v1/did/generate`, `/api/v1/dids`, `/api/v1/index/export`,
  `/api/v1/dids/export` and `/api/v1/batch/export`.

Do not route application requests by HTTP method alone: queue reads, registry
listing and database verification are writer-only GET requests, while the
export routes above are reader-safe POST requests. This does not affect health
checks, which use the readiness URLs and HTTP status only. Keep those URLs as
direct target-group health checks rather than shared-listener routing rules.
This design requires a layer-7 load balancer that can route by method and path
and health-check the same backend independently in both groups.

A rollback to an older unfenced binary requires stopping every coordinated
instance first. Redis, MongoDB, SQLite and JSON still require one Gatekeeper
process per authoritative database.

## Startup database reset

The public reset endpoint, SDK method and `admin reset-db` command have been
removed. Reset is now an explicit process-start operation. Either command below
resets once before that process becomes ready, and the same process then remains
the writer:

```bash
node dist/gatekeeper-api.js --reset-db
KC_GATEKEEPER_RESET_DB=true node dist/gatekeeper-api.js
```

The flag must be the process's only argument and may appear once. For local
Compose use, the repository wrapper has a separate destructive option so the
Search reset flag cannot erase Gatekeeper data:

```bash
./start-node gatekeeper --reset-gatekeeper-db
```

Read-only mode and either reset mechanism are mutually exclusive. `start-node`
rejects the combination before stopping the current Compose stack.

`start-node` stops Compose and is not a rolling-deployment tool. A reset flag or
true environment value retained in a Deployment, container definition or
ConfigMap command resets again on every restart. An external ConfigMap launcher
must execute a reset subcommand as a consumed one-time operation and then leave
the continuing Gatekeeper process running; merely changing an `.env`-style
Deployment value requires a redeploy and is not one-time consumption.

Pause importers and exporters before reset and wait for in-flight blockchain
broadcast acknowledgements. PostgreSQL waits for active guarded work, resets the
namespace and publishes its new epoch atomically. It uses `TRUNCATE` only when no
other namespace occupies the shared tables and falls back to scoped deletes for
shared data, row security, triggers, privilege limits or lock contention. Redis
deletion is incremental; the other single-instance adapters use their existing
scoped reset. Any failure aborts startup. Bulk reset reduces deletion WAL, but
reimport and downstream rebuilds still generate WAL.

After an explicit reset, restart the affected Satoshi mediators after Gatekeeper
is ready so their startup block sync and reimport pass run. Under Compose, set the
chain-specific input (`KC_BTC_REIMPORT`, `KC_TBTC_REIMPORT`, `KC_TFTC_REIMPORT`,
`KC_SIGNET_REIMPORT`, or `KC_SIGNET_INS_REIMPORT`) and recreate that mediator if
it was disabled. Plain Satoshi batches also need their batch assets and controller
dependencies restored; the inscription mediator retains its operation envelopes.
Hyperswarm and Search recover through the changed index epoch. Local-only DID
histories require a backup or another retained source. Ordinary same-epoch writer
handoff requires none of these reset recovery steps.

## Lightweight status and DID statistics

`GET /api/v1/status` reports Gatekeeper uptime, process memory, live queue
counts, and the instance's writer or reader role.

```json
{
  "uptimeSeconds": 120,
  "eventsQueue": { "staged": 2, "pending": 3, "processing": 1, "total": 6, "active": true },
  "memoryUsage": { "rss": 100000000, "heapTotal": 80000000, "heapUsed": 60000000, "external": 10000000, "arrayBuffers": 5000000 },
  "role": "writer"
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

During a PostgreSQL handoff, the old writer can acknowledge admission before its
process-local queue is discarded. Callers must retain each submitted envelope
until a matching accepted hash or exact rejected envelope is observed. If
processing on the routed writer is inconclusive, replay unresolved inputs with
bounded retries. Treat `gatekeeper_read_only` and `database_unavailable` as
retryable handoff outcomes; do not advance peer or chain checkpoints for them.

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
bind work to that database generation. A startup reset waits for active guarded
event work before clearing the database. Requests carrying the previous epoch then return HTTP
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
