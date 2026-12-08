import { createWhitelistBlockList, isRateLimitWhitelistedRequest } from '@mdip/common/rate-limit';
import express, { type RequestHandler } from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';
import rateLimit from 'express-rate-limit';

import Gatekeeper, {
    MAX_OPERATION_PAGE_BYTES,
    MAX_OPERATION_PAGE_COUNT,
    QUEUE_OPERATION_EXCEEDS_PAGE_LIMIT,
} from '@mdip/gatekeeper';
import DbJsonCache from '@mdip/gatekeeper/db/json-cache';
import DbRedis from '@mdip/gatekeeper/db/redis';
import DbSqlite from '@mdip/gatekeeper/db/sqlite';
import DbMongo from '@mdip/gatekeeper/db/mongo';
import DbPostgres, {
    GatekeeperDatabaseUnavailableError,
    GatekeeperReadOnlyError,
} from '@mdip/gatekeeper/db/postgres';
import {
    ExpirationContinuation,
    type GatekeeperDb,
    Operation,
    QueueReadOptions,
    ResolveDIDOptions,
} from '@mdip/gatekeeper/types';
import KuboClient from '@mdip/ipfs/kubo';
import type { IPFSClient } from '@mdip/ipfs/types';
import { childLogger } from '@mdip/common/logger';
import ClusterClient from '@mdip/ipfs/cluster';
import config from './config.js';
import {
    DatabaseUnavailableError,
    databaseUnavailableResponse,
    exportIndexWithReadiness,
    isGatekeeperReady,
    logRequest,
    parseIndexExportRequest,
    parseReadinessRole,
    rateLimitWindowUnits,
    shouldSkipRateLimitPath,
    stopGatekeeper,
    runExpirationCleanup,
} from './helpers.js';

EventEmitter.defaultMaxListeners = 100;

const log = childLogger({ service: 'gatekeeper-server' });

const dbName = 'mdip';
const db = (() => {
    switch (config.db) {
    case 'sqlite': return new DbSqlite(dbName);
    case 'mongodb': return new DbMongo(dbName);
    case 'redis': return new DbRedis(dbName);
    case 'postgres': return new DbPostgres(dbName, config.readOnly);
    case 'json':
    case 'json-cache': return new DbJsonCache(dbName);
    default: throw new Error(`Unsupported DB type: ${config.db}`);
    }
})();

let ipfs: IPFSClient | undefined;
let gatekeeper: Gatekeeper;
const startTime = new Date();
const app = express();
const v1router = express.Router();

if (config.gatekeeperTrustProxy) {
    app.set('trust proxy', true);
}

const whitelistBlockList = createWhitelistBlockList(config.rateLimitWhitelist, log);
const rateLimitWindowUnit = config.rateLimitWindowUnit as keyof typeof rateLimitWindowUnits;
const rateLimitWindowMs = config.rateLimitWindowValue * (rateLimitWindowUnits[rateLimitWindowUnit] ?? rateLimitWindowUnits.minute);

const apiRateLimiter = config.rateLimitEnabled
    ? rateLimit({
        windowMs: rateLimitWindowMs,
        limit: config.rateLimitMaxRequests,
        statusCode: 429,
        message: { error: 'Too many requests' },
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        skip: (req) => {
            if (req.method === 'OPTIONS') {
                return true;
            }

            if (shouldSkipRateLimitPath(req, config.rateLimitSkipPaths)) {
                return true;
            }

            if (config.rateLimitWhitelist.length === 0) {
                return false;
            }

            return isRateLimitWhitelistedRequest(req, whitelistBlockList);
        },
    })
    : null;

if (config.rateLimitEnabled) {
    log.info(`Rate limiting enabled: ${config.rateLimitMaxRequests} requests per ${config.rateLimitWindowValue} ${config.rateLimitWindowUnit}(s)`);
}
else {
    log.info('Rate limiting disabled');
}

app.disable('x-powered-by');
// eslint-disable-next-line sonarjs/cors
app.use(cors());
app.options('/{*corsPreflight}', cors());

app.use(logRequest);
app.use(express.json({ limit: config.jsonLimit }));

// Define __dirname in ES module scope
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const serveClient = (process.env.KC_GATEKEEPER_SERVE_CLIENT ?? 'true').toLowerCase() === 'true';

if (serveClient) {
    const clientBuildDir = path.join(__dirname, '../../client/build');

    // Serve the React frontend
    app.use(express.static(clientBuildDir));

    app.use((req, res, next) => {
        if (!req.path.startsWith('/api')) {
            res.sendFile(path.join(clientBuildDir, 'index.html'));
        } else {
            next();
        }
    });
}

let serverReady = false;

v1router.use((req, res, next) => {
    if (req.path === '/ready' || req.path === '/version' || serverReady) {
        next();
        return;
    }
    res.status(503).json({ error: 'database_unavailable', message: 'Gatekeeper is initializing' });
});

/**
 * @swagger
 * /ready:
 *   get:
 *     summary: Check if the Gatekeeper service is ready.
 *     parameters:
 *       - in: query
 *         name: role
 *         required: false
 *         schema:
 *           type: string
 *           enum: [writer, reader]
 *         description: Require this instance to have the selected role.
 *     responses:
 *       200:
 *         description: Gatekeeper service is ready.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *       400:
 *         description: Invalid readiness role.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *               example: false
 *       503:
 *         description: Gatekeeper service is not ready.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *               example: false
 *       500:
 *         description: The readiness check failed.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/ready', trackedRoute(async (req, res) => {
    try {
        const requestedRole = parseReadinessRole(req.query.role);
        if (requestedRole === null) {
            res.status(400).json(false);
            return;
        }
        const ready = await isGatekeeperReady(serverReady, db);
        if (!ready || requestedRole === undefined) {
            res.status(ready ? 200 : 503).json(ready);
            return;
        }
        try {
            const role = await getGatekeeperRole();
            observeRole(role);
            const hasRequestedRole = role === requestedRole;
            res.status(hasRequestedRole ? 200 : 503).json(hasRequestedRole);
        }
        catch {
            res.status(503).json(false);
        }
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /version:
 *   get:
 *     summary: Retrieve the API version
 *     responses:
 *       200:
 *         description: The API version number.
 *         content:
 *           application/json:
 *             schema:
 *               type: integer
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/version', trackedRoute(async (req, res) => {
    try {
        res.json(1);
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /status:
 *   get:
 *     summary: Retrieve server status
 *     responses:
 *       200:
 *         description: Status information retrieved successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 role:
 *                   type: string
 *                   enum: [writer, reader]
 *                   description: PostgreSQL write ownership for this instance. Single-instance adapters report writer.
 *                 uptimeSeconds:
 *                   type: integer
 *                   description: The number of seconds since the server started.
 *                 eventsQueue:
 *                   type: object
 *                   description: Live queue counts without operation payloads. DID statistics are available from Search Server /status.
 *                   properties:
 *                     staged:
 *                       type: integer
 *                     pending:
 *                       type: integer
 *                     processing:
 *                       type: integer
 *                     total:
 *                       type: integer
 *                     active:
 *                       type: boolean
 *                 memoryUsage:
 *                   type: object
 *                   description: Memory usage statistics provided by Node.
 *                   properties:
 *                     rss:
 *                       type: integer
 *                       description: Resident Set Size – total memory allocated for the process.
 *                     heapTotal:
 *                       type: integer
 *                       description: Total size of the allocated heap.
 *                     heapUsed:
 *                       type: integer
 *                       description: Actual memory used during execution.
 *                     external:
 *                       type: integer
 *                       description: Memory usage of C++ objects bound to JavaScript objects managed by V8.
 *                     arrayBuffers:
 *                       type: integer
 *                       description: Memory allocated for ArrayBuffers and SharedArrayBuffers.
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/status', guardedRoute('read', async (req, res) => {
    try {
        const status = await getStatus();
        res.json(status);
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /did:
 *   post:
 *     summary: Create, update, or delete a DID
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             oneOf:
 *               - type: object
 *                 required: [ type, created, mdip, signature ]
 *                 properties:
 *                   type:
 *                     type: string
 *                     enum: [ "create" ]
 *                     description: Must be "create" to create a new DID.
 *                   created:
 *                     type: string
 *                     format: date-time
 *                     description: Timestamp of when the operation was created.
 *                   mdip:
 *                     type: object
 *                     required: [ version, type, registry ]
 *                     properties:
 *                       version:
 *                         type: integer
 *                         description: MDIP version (e.g., 1).
 *                       type:
 *                         type: string
 *                         enum: [ "agent", "asset" ]
 *                         description: MDIP type.
 *                       registry:
 *                         type: string
 *                         description: Registry where the DID is created.
 *                       prefix:
 *                         type: string
 *                         pattern: '^did:[a-z0-9]+$'
 *                         description: Optional `did:<method>` prefix override using lowercase letters and digits. If omitted, the server default is used.
 *                       validUntil:
 *                         type: string
 *                         format: date-time
 *                         description: Optional expiration time for ephemeral DIDs.
 *                     description: MDIP metadata fields for creation.
 *                   signature:
 *                     type: object
 *                     description: Cryptographic signature verifying the create operation.
 *                     required: [ value, signed, hash ]
 *                     properties:
 *                       value:
 *                         type: string
 *                         description: The signature value (base64, hex, etc.).
 *                       signed:
 *                         type: string
 *                         format: date-time
 *                         description: When the signature was created.
 *                       signer:
 *                         type: string
 *                         description: The DID of the signer (for asset creation, should match `controller`).
 *                       hash:
 *                         type: string
 *                         description: SHA-256 hash of the operation payload.
 *                   publicJwk:
 *                     type: object
 *                     description: Required if mdip.type = "agent". Contains the public key in JWK format.
 *                   controller:
 *                     type: string
 *                     description: Required if mdip.type = "asset". Must match the `signer` in `signature`.
 *                   data:
 *                     description: Optional arbitrary JSON data for an asset DID.
 *                   blockid:
 *                     type: string
 *                     description: Optional current block hash or identifier used when creating the DID.
 *
 *               - type: object
 *                 required: [ type, did, previd, signature ]
 *                 properties:
 *                   type:
 *                     type: string
 *                     enum: [ "update" ]
 *                     description: Must be "update" to modify an existing DID document.
 *                   did:
 *                     type: string
 *                     description: The DID to update.
 *                   doc:
 *                     type: object
 *                     description: The complete DID document that replaces the current document.
 *                   previd:
 *                     type: string
 *                     description: Reference to the previous version CID/hash.
 *                   blockid:
 *                     type: string
 *                     description: Optional current block hash or identifier.
 *                   signature:
 *                     type: object
 *                     required: [ value, signed, hash ]
 *                     description: Cryptographic signature verifying this update operation.
 *                     properties:
 *                       value:
 *                         type: string
 *                         description: The signature value (base64, hex, etc.).
 *                       signed:
 *                         type: string
 *                         format: date-time
 *                         description: When the signature was created.
 *                       signer:
 *                         type: string
 *                         description: The DID of the signer (often the same as `did`).
 *                       hash:
 *                         type: string
 *                         description: SHA-256 hash of the operation payload.
 *
 *               - type: object
 *                 required: [ type, did, previd, signature ]
 *                 properties:
 *                   type:
 *                     type: string
 *                     enum: [ "delete" ]
 *                     description: Must be "delete" to deactivate an existing DID.
 *                   did:
 *                     type: string
 *                     description: The DID to deactivate.
 *                   previd:
 *                     type: string
 *                     description: Reference to the previous version CID/hash.
 *                   blockid:
 *                     type: string
 *                     description: Optional current block hash or identifier.
 *                   signature:
 *                     type: object
 *                     required: [ value, signed, hash ]
 *                     description: Cryptographic signature verifying this delete operation.
 *                     properties:
 *                       value:
 *                         type: string
 *                         description: The signature value (base64, hex, etc.).
 *                       signed:
 *                         type: string
 *                         format: date-time
 *                         description: When the signature was created.
 *                       signer:
 *                         type: string
 *                         description: The DID of the signer, who must have authority to delete.
 *                       hash:
 *                         type: string
 *                         description: SHA-256 hash of the operation payload.
 *
 *     responses:
 *       200:
 *         description: >
 *           - If `type = "create"`, returns the newly created DID as a string.
 *           - Otherwise (for update or delete), returns a boolean value indicating success.
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: string
 *                   description: A DID string (when a create operation succeeds).
 *                   example: did:mdip:z3v8AuahvBGDMXvCTWedYbxnH6C9ZrsEtEJAvip2XPzcZb8yo6A
 *                 - type: boolean
 *                   description: A success indicator for update/delete operations.
 *                   example: true
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/did', guardedRoute('write', async (req, res) => {
    try {
        const operation = req.body;
        let result;
        if (operation && operation.type === "create") {
            result = await gatekeeper.createDID(operation);
        } else {
            result = await gatekeeper.updateDID(operation);
        }
        res.json(result);
    } catch (error: any) {
        // eslint-disable-next-line sonarjs/no-duplicate-string
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /did/generate:
 *   post:
 *     summary: Generate a DID from an operation (no persistence)
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: An MDIP Operation object.
 *             required: [ type, mdip ]
 *             properties:
 *               type:
 *                 type: string
 *                 description: The operation type. Typically "create" when generating a DID.
 *               created:
 *                 type: string
 *                 format: date-time
 *                 description: Optional creation timestamp (used by create operations elsewhere).
 *               did:
 *                 type: string
 *                 description: Optional DID (usually absent for create when generating).
 *               mdip:
 *                 type: object
 *                 description: MDIP metadata for the operation.
 *                 required: [ version, type, registry ]
 *                 properties:
 *                   version:
 *                     type: integer
 *                     example: 1
 *                   type:
 *                     type: string
 *                     enum: [ agent, asset ]
 *                     example: agent
 *                   registry:
 *                     type: string
 *                     description: Registry name.
 *                     example: local
 *                   prefix:
 *                     type: string
 *                     pattern: '^did:[a-z0-9]+$'
 *                     description: Optional `did:<method>` prefix override using lowercase letters and digits. If omitted, server default is used.
 *                     example: did:test
 *                   validUntil:
 *                     type: string
 *                     format: date-time
 *                     description: Optional expiry timestamp for ephemeral DIDs.
 *               publicJwk:
 *                 type: object
 *                 description: Public key JWK (typically required for agent creates).
 *               controller:
 *                 type: string
 *                 description: Controller DID (typically required for asset creates).
 *               data:
 *                 type: object
 *                 description: Optional arbitrary DID document data (often used for assets).
 *               signature:
 *                 type: object
 *                 description: Optional signature object (not required for mere DID generation).
 *
 *     responses:
 *       200:
 *         description: The generated DID string.
 *         content:
 *           application/json:
 *             schema:
 *               type: string
 *       400:
 *         description: Bad Request (missing or invalid operation).
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 */
v1router.post("/did/generate", trackedRoute(async (req, res) => {
    try {
        const operation = req.body as Operation;

        if (!operation) {
            res.status(400).json({ error: "missing operation" })
            return;
        }

        const did = await gatekeeper.generateDID(operation);
        res.json(did);
    } catch (err: any) {
        res.status(400).json(err?.response?.data ?? err);
    }
}));

/**
 * @swagger
 * /did/{did}:
 *   get:
 *     summary: Resolve a DID Document
 *
 *     parameters:
 *       - in: path
 *         name: did
 *         required: true
 *         schema:
 *           type: string
 *         description: The DID to resolve.
 *       - in: query
 *         name: versionTime
 *         required: false
 *         schema:
 *           type: string
 *           format: date-time
 *         description: >
 *           Timestamp to return the state of the DID as of this specific time.
 *           A time before the create operation resolves as `notFound`.
 *       - in: query
 *         name: versionSequence
 *         required: false
 *         schema:
 *           type: integer
 *         description: >
 *           Specific version of the DID Document to retrieve. Versioning increments each time an `update` or `delete` operation occurs.
 *       - in: query
 *         name: confirm
 *         required: false
 *         schema:
 *           type: boolean
 *         description: >
 *           If `true`, requires the create and all applied later events to be confirmed by the DID's native registry.
 *           An unconfirmed create resolves as `notFound`.
 *       - in: query
 *         name: verify
 *         required: false
 *         schema:
 *           type: boolean
 *         description: >
 *           If `true`, verifies the signature(s) of the DID operation(s) before returning the DID Document.
 *           If a signature is invalid, an error is thrown.
 *     responses:
 *       200:
 *         description: >
 *           The resolution result. Invalid or unknown DIDs are reported in
 *           `didResolutionMetadata.error` with a 200 response.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               description: The fully-resolved DID Document along with metadata describing its state.
 *               properties:
 *                 didDocument:
 *                   type: object
 *                   description: The DID Document itself.
 *                   properties:
 *                     "@context":
 *                       type: array
 *                       items:
 *                         type: string
 *                       description: DID document context.
 *                     id:
 *                       type: string
 *                       description: The DID.
 *                     controller:
 *                       type: string
 *                       description: The controller DID (for assets).
 *                     verificationMethod:
 *                       type: array
 *                       description: An array of verification methods (keys).
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                             description: Identifier for the verification method.
 *                           controller:
 *                             type: string
 *                             description: The DID or entity controlling this key.
 *                           type:
 *                             type: string
 *                             description: Type of key.
 *                           publicKeyJwk:
 *                             type: object
 *                             description: Public key data in JWK format.
 *                     authentication:
 *                       type: array
 *                       items:
 *                         type: string
 *                       description: Refers to the verification methods used for authentication.
 *                 didDocumentMetadata:
 *                   type: object
 *                   description: Metadata associated with the DID Document.
 *                   properties:
 *                     created:
 *                       type: string
 *                       format: date-time
 *                       description: Timestamp indicating when the DID was created.
 *                     updated:
 *                       type: string
 *                       format: date-time
 *                       description: Timestamp indicating the last update to the DID, if any.
 *                     deleted:
 *                       type: string
 *                       format: date-time
 *                       description: Timestamp of when the DID was deleted (if it was deleted).
 *                     version:
 *                       type: string
 *                       description: Current version number of the DID Document.
 *                     versionId:
 *                       type: string
 *                       description: CID (or similar) identifying the current version’s content.
 *                     canonicalId:
 *                       type: string
 *                       description: The canonical DID if a custom prefix was used.
 *                     confirmed:
 *                       type: boolean
 *                       description: Indicates whether the DID is fully confirmed.
 *                     deactivated:
 *                       type: boolean
 *                       description: Indicates if the DID is deactivated (via a delete operation).
 *                     timestamp:
 *                       type: object
 *                       description: Optional blockchain timestamp bounds for the current operation.
 *                 didResolutionMetadata:
 *                   type: object
 *                   description: Metadata describing the resolution result.
 *                   properties:
 *                     retrieved:
 *                       type: string
 *                       format: date-time
 *                       description: Timestamp indicating when the DID was resolved.
 *                     error:
 *                       type: string
 *                       enum: [ "invalidDid", "notFound" ]
 *                       description: Resolution error for an invalid or unknown DID.
 *                 didDocumentData:
 *                   description: Arbitrary JSON data attached to the DID (for assets).
 *                 mdip:
 *                   type: object
 *                   description: MDIP-specific metadata fields.
 *                   properties:
 *                     type:
 *                       type: string
 *                       enum: [ "agent", "asset" ]
 *                       description: The MDIP type.
 *                     registry:
 *                       type: string
 *                       enum: [ "local", "hyperswarm", "TESS", "TBTC", "TFTC", "Signet", "Signet-Inscription", "BTC-Inscription" ]
 *                       description: Registry in which this DID is maintained.
 *                     version:
 *                       type: integer
 *                       description: Supported MDIP version.
 *                     prefix:
 *                       type: string
 *                       pattern: '^did:[a-z0-9]+$'
 *                       description: DID prefix embedded in the operation, using `did:<method>` with lowercase letters and digits.
 *                     validUntil:
 *                       type: string
 *                       format: date-time
 *                       description: Optional expiration timestamp for ephemeral DIDs.
 *       404:
 *         description: Resolution failed with an exception.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 */
v1router.get('/did/:did', guardedRoute('read', async (req, res) => {
    try {
        const options: ResolveDIDOptions = {};
        const { versionTime, versionSequence, confirm, verify } = req.query;

        if (typeof versionTime === 'string') {
            options.versionTime = versionTime;
        }

        if (typeof versionSequence === 'string') {
            const parsed = parseInt(versionSequence, 10);
            if (!isNaN(parsed)) {
                options.versionSequence = parsed;
            }
        }

        if (confirm) {
            options.confirm = confirm === 'true';
        }

        if (verify) {
            options.verify = verify === 'true';
        }

        const doc = await gatekeeper.resolveDID(req.params.did, options);
        res.json(doc);
    } catch {
        res.status(404).send({ error: 'DID not found' });
    }
}));

/**
 * @deprecated
 * This endpoint is deprecated in favour of POST /did,
 * which accepts { type: "update" } or { type: "delete" } operations.
 *
 * @swagger
 * /did/{did}:
 *   post:
 *     summary: Update an existing DID (deprecated)
 *     deprecated: true
 *
 *     parameters:
 *       - in: path
 *         name: did
 *         required: true
 *         schema:
 *           type: string
 *         description: The DID to update.
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ type, did, previd, signature ]
 *             properties:
 *               type:
 *                 type: string
 *                 enum: [ "update" ]
 *                 description: Must be `"update"` for this operation.
 *               did:
 *                 type: string
 *                 description: The DID being updated. Must match the path parameter `{did}`.
 *               doc:
 *                 type: object
 *                 description: The complete DID Document that replaces the current document.
 *               previd:
 *                 type: string
 *                 description: Reference to the previous version.
 *               signature:
 *                 type: object
 *                 description: Cryptographic signature.
 *
 *     responses:
 *       200:
 *         description: A boolean indicating if the update was accepted.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/did/:did', guardedRoute('write', async (req, res) => {
    try {
        const operation = req.body;
        const ok = await gatekeeper.updateDID(operation);
        res.json(ok);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @deprecated
 * This endpoint is deprecated in favour of POST /did,
 * which accepts { type: "delete" } operations.
 *
 * @swagger
 * /did/{did}:
 *   delete:
 *     summary: Delete a DID (deprecated)
 *     deprecated: true
 *     parameters:
 *       - in: path
 *         name: did
 *         required: true
 *         schema:
 *           type: string
 *         description: The DID to delete.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ type, did, previd, signature ]
 *             properties:
 *               type:
 *                 type: string
 *                 enum: [ "delete" ]
 *                 description: Must be "delete" to deactivate the DID.
 *               did:
 *                 type: string
 *                 description: The DID being deleted.
 *               signature:
 *                 type: object
 *                 description: Cryptographic signature.
 *               previd:
 *                 type: string
 *                 description: Reference to the previous version.
 *     responses:
 *       200:
 *         description: A boolean indicating whether the deletion was accepted and processed.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.delete('/did/:did', guardedRoute('write', async (req, res) => {
    try {
        const operation = req.body;
        const ok = await gatekeeper.deleteDID(operation);
        res.json(ok);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /dids/:
 *   post:
 *     summary: Retrieve a list of DIDs or DID Documents.
 *
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               dids:
 *                 type: array
 *                 description: A list of specific DIDs to check. If omitted, all known DIDs are retrieved.
 *                 items:
 *                   type: string
 *               updatedAfter:
 *                 type: string
 *                 format: date-time
 *                 description: Only return DIDs/DID Docs updated *after* this time.
 *               updatedBefore:
 *                 type: string
 *                 format: date-time
 *                 description: Only return DIDs/DID Docs updated *before* this time.
 *               confirm:
 *                 type: boolean
 *                 description: If true, only return DID Docs that are fully confirmed.
 *               verify:
 *                 type: boolean
 *                 description: If true, verifies signatures during DID resolution. If signature checks fail, an error is thrown.
 *               resolve:
 *                 type: boolean
 *                 description: If true, return DID Documents instead of just string identifiers.
 *
 *     responses:
 *       200:
 *         description: An array of DIDs or DID Documents.
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: array
 *                   description: An array of DID strings.
 *                   items:
 *                     type: string
 *                 - type: array
 *                   description: An array of DID Document objects (if `resolve` is true).
 *                   items:
 *                     type: object
 *                     properties:
 *                       "@context":
 *                         type: string
 *                       didDocument:
 *                         type: object
 *                         description: DID Document contents
 *                       didDocumentMetadata:
 *                         type: object
 *                       mdip:
 *                         type: object
 *
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/dids/', guardedRoute('read', async (req, res) => {
    try {
        const dids = await gatekeeper.getDIDs(req.body);
        res.json(dids);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /index/export:
 *   post:
 *     summary: Export a paginated DID index snapshot or incremental change batch.
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ mode ]
 *             properties:
 *               mode:
 *                 type: string
 *                 enum: [ snapshot, changes ]
 *               cursor:
 *                 type: string
 *                 nullable: true
 *                 description: Opaque snapshot cursor or incremental change cursor.
 *               checkpointCursor:
 *                 type: string
 *                 nullable: true
 *                 description: Snapshot-only high-water change cursor returned by the first snapshot page and required on continuation pages.
 *               limit:
 *                 type: integer
 *                 minimum: 1
 *               includeOperations:
 *                 type: boolean
 *                 description: Changes-only. Include event-level operation records for consumers that need replay order.
 *               includeDIDHistories:
 *                 type: boolean
 *                 default: true
 *                 description: Changes-only. Set false to omit live DID histories and return only per-page DID removal records in dids. Independent of includeOperations. Snapshots always include histories.
 *
 *     responses:
 *       200:
 *         description: Index export page.
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: object
 *                   required: [ mode, indexEpoch, cursor, checkpointCursor, hasMore, dids, blocks ]
 *                   properties:
 *                     mode:
 *                       type: string
 *                       enum: [ snapshot ]
 *                     indexEpoch:
 *                       type: string
 *                       description: Local Gatekeeper index epoch. Changes when the backing index database is reset or replaced.
 *                     cursor:
 *                       type: string
 *                       nullable: true
 *                       description: Opaque snapshot page cursor. Clients must store and pass it back without interpretation.
 *                     checkpointCursor:
 *                       type: string
 *                       nullable: true
 *                       description: Snapshot high-water change cursor returned on every snapshot page.
 *                     hasMore:
 *                       type: boolean
 *                     dids:
 *                       type: array
 *                       items:
 *                         type: object
 *                     blocks:
 *                       type: array
 *                       items:
 *                         type: object
 *                 - type: object
 *                   required: [ mode, indexEpoch, cursor, checkpointCursor, hasMore, dids, blocks ]
 *                   properties:
 *                     mode:
 *                       type: string
 *                       enum: [ changes ]
 *                     indexEpoch:
 *                       type: string
 *                       description: Local Gatekeeper index epoch. Changes when the backing index database is reset or replaced.
 *                     cursor:
 *                       type: string
 *                       nullable: true
 *                       description: Incremental change cursor.
 *                     checkpointCursor:
 *                       type: string
 *                       nullable: true
 *                       description: Change high-water cursor returned with the page.
 *                     hasMore:
 *                       type: boolean
 *                     dids:
 *                       type: array
 *                       description: Changed DID histories by default. When includeDIDHistories is false, only per-page DID removals, consolidated by canonical DID suffix, are returned.
 *                       items:
 *                         type: object
 *                     blocks:
 *                       type: array
 *                       items:
 *                         type: object
 *                     operations:
 *                       type: array
 *                       description: Optional ordered operation records. Returned only when includeOperations is true.
 *                       items:
 *                         type: object
 *                     removedOperations:
 *                       type: array
 *                       description: Optional ordered operation removals. Returned only when includeOperations is true.
 *                       items:
 *                         type: object
 *       400:
 *         description: Invalid request body.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *       503:
 *         description: Gatekeeper database is unavailable.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                 message:
 *                   type: string
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 */
v1router.post('/index/export', guardedRoute('read', async (req, res) => {
    let request: ReturnType<typeof parseIndexExportRequest>;

    try {
        request = parseIndexExportRequest(req.body);
    } catch (error: any) {
        res.status(400).json({ error: error.message ?? String(error) });
        return;
    }

    try {
        const response = await exportIndexWithReadiness(db, request);
        res.json(response);
    } catch (error: any) {
        if (error instanceof DatabaseUnavailableError) {
            log.warn({ err: error.cause ?? error }, 'Index export database unavailable');
            res.status(503).json(databaseUnavailableResponse());
            return;
        }

        log.error({ err: error }, 'Index export error');
        res.status(500).json({ error: error.toString() });
    }
}));

/**
 * @swagger
 * /dids/remove:
 *   post:
 *     summary: Remove one or more DIDs
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: array
 *             items:
 *               type: string
 *               description: A valid DID.
 *
 *     responses:
 *       200:
 *         description: Indicates whether the operation succeeded.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/dids/remove', guardedRoute('write', async (req, res) => {
    try {
        const dids = req.body;
        const response = await gatekeeper.removeDIDs(dids);
        res.json(response);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /dids/export:
 *   post:
 *     summary: Export events for one or more DIDs
 *
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               dids:
 *                 type: array
 *                 description: A list of DIDs to export. If omitted, all known DIDs are exported.
 *                 items:
 *                   type: string
 *
 *     responses:
 *       200:
 *         description: Returns an array of arrays, where each sub-array contains the event objects for a single DID.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               description: Each element corresponds to a DID's event list.
 *               items:
 *                 type: array
 *                 description: An array of event objects for a single DID.
 *                 items:
 *                   type: object
 *                   description: A single event in the DID's event history.
 *                   properties:
 *                     registry:
 *                       type: string
 *                       description: The registry.
 *                     time:
 *                       type: string
 *                       format: date-time
 *                       description: Timestamp indicating when this event occurred.
 *                     ordinal:
 *                       oneOf:
 *                         - type: integer
 *                           description: A single integer ordinal (often 0 if unused)
 *                         - type: array
 *                           description: A tuple of integers for multi-part ordinal keys
 *                           items:
 *                             type: integer
 *                     operation:
 *                       type: object
 *                       description: The DID operation that defines changes.
 *                     did:
 *                       type: string
 *                       description: The DID this event belongs to.
 *
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/dids/export', guardedRoute('read', async (req, res) => {
    try {
        const { dids } = req.body;
        const response = await gatekeeper.exportDIDs(dids);
        res.json(response);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /dids/import:
 *   post:
 *     summary: Import one or more DIDs
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: array
 *             description: >
 *               An array where each item is itself an array of event objects corresponding
 *               to a single DID’s history.
 *             items:
 *               type: array
 *               description: A list of all events that define one DID's state.
 *               items:
 *                 type: object
 *                 required: [ did, operation, registry, time ]
 *                 properties:
 *                   did:
 *                     type: string
 *                     description: The DID these events belong to.
 *                   operation:
 *                     type: object
 *                     description: The DID operation including signatures and other data.
 *                     properties:
 *                       type:
 *                         type: string
 *                         description: The operation type ("create", "update", or "delete").
 *                       created:
 *                         type: string
 *                         format: date-time
 *                         description: Creation timestamp (if `type = "create"`).
 *                       mdip:
 *                         type: object
 *                         description: MDIP metadata.
 *                       publicJwk:
 *                         type: object
 *                         description: Public key in JWK format (required for agent creates).
 *                       signature:
 *                         type: object
 *                         description: Cryptographic signature
 *                     required:
 *                       - type
 *                       - signature
 *                   registry:
 *                     type: string
 *                     description: The registry this event belongs to.
 *                   time:
 *                     type: string
 *                     format: date-time
 *                     description: Timestamp when this event was recorded.
 *                   ordinal:
 *                     oneOf:
 *                       - type: integer
 *                         description: A single integer ordinal (often 0 if unused)
 *                       - type: array
 *                         description: A tuple of integers for multi-part ordinal keys
 *                         items:
 *                           type: integer
 *
 *     responses:
 *       200:
 *         description: Summary of the import operation.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               description: Object containing counts of how many events were queued, processed (duplicates), rejected, and the current queue total.
 *               properties:
 *                 queued:
 *                   type: integer
 *                   description: Number of new events queued.
 *                 processed:
 *                   type: integer
 *                   description: Number of events already staged, processing, or retained pending.
 *                 processedIndices:
 *                   type: array
 *                   description: Zero-based indexes of those already-pending events in `dids.flat()` order.
 *                   items:
 *                     type: integer
 *                 rejected:
 *                   type: integer
 *                   description: Number of events that failed validation (bad signature, size limit, etc.).
 *                 rejectedIndices:
 *                   type: array
 *                   description: Zero-based indexes of rejected events in the original submitted batch order (for importDIDs this is `dids.flat()` order).
 *                   items:
 *                     type: integer
 *                 capacityDeferred:
 *                   type: integer
 *                   description: Number of valid events refused because transient admission capacity was full.
 *                 capacityDeferredIndices:
 *                   type: array
 *                   description: Zero-based indexes of retryable capacity-refused events in `dids.flat()` order.
 *                   items:
 *                     type: integer
 *                 total:
 *                   type: integer
 *                   description: Total number of staged, processing, and retained-pending events.
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/dids/import', guardedRoute('write', async (req, res) => {
    try {
        const dids = req.body;
        const response = await gatekeeper.importDIDs(dids);
        res.json(response);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /batch/export:
 *   post:
 *     summary: Export non-local DID events in a single sorted batch
 *
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               dids:
 *                 type: array
 *                 description: A list of DIDs to export. If omitted, all known DIDs are used for exporting.
 *                 items:
 *                   type: string
 *
 *     responses:
 *       200:
 *         description: A single sorted array of all non-local events for the specified DIDs.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               description: Each item is an event object, sorted by the signature’s signed timestamp.
 *               items:
 *                 type: object
 *                 properties:
 *                   registry:
 *                     type: string
 *                     description: Registry for this event. Local registry events are excluded.
 *                   time:
 *                     type: string
 *                     format: date-time
 *                     description: When this event was recorded in the database.
 *                   ordinal:
 *                     oneOf:
 *                       - type: integer
 *                         description: A single integer ordinal (often 0 if unused)
 *                       - type: array
 *                         description: A tuple of integers for multi-part ordinal keys
 *                         items:
 *                           type: integer
 *                   operation:
 *                     type: object
 *                     description: Details of the DID operation.
 *                     properties:
 *                       type:
 *                         type: string
 *                         description: The operation type.
 *                       did:
 *                         type: string
 *                         description: The DID for which this event applies.
 *                       signature:
 *                         type: object
 *                         description: Cryptographic signature.
 *                   did:
 *                     type: string
 *                     description: The DID this event belongs to, generally matching operation.did.
 *
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/batch/export', guardedRoute('read', async (req, res) => {
    try {
        const dids = req.body?.dids;
        const response = await gatekeeper.exportBatch(dids);
        res.json(response);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /batch/import:
 *   post:
 *     summary: Import a batch of DID events
 *
 *     parameters:
 *       - in: header
 *         name: X-MDIP-Index-Epoch
 *         required: false
 *         schema:
 *           type: string
 *         description: Expected index epoch from index export. Old-epoch work is rejected after a database reset.
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: array
 *             description: An array of event objects representing DID operations.
 *             items:
 *               type: object
 *               required: [ did, operation, registry, time ]
 *               properties:
 *                 did:
 *                   type: string
 *                   description: The DID to which this event pertains.
 *                 operation:
 *                   type: object
 *                   description: A DID operation, such as "create", "update", or "delete".
 *                   properties:
 *                     type:
 *                       type: string
 *                       description: Operation type.
 *                       example: "create"
 *                     created:
 *                       type: string
 *                       format: date-time
 *                       description: Timestamp when the DID was created (if `type = "create"`).
 *                     mdip:
 *                       type: object
 *                       description: MDIP metadata (type, version, registry).
 *                     publicJwk:
 *                       type: object
 *                       description: Public key in JWK format, required for "agent" creation.
 *                     signature:
 *                       type: object
 *                       description: Cryptographic signature.
 *                 registry:
 *                   type: string
 *                   description: The registry to which this event belongs.
 *                   example: "local"
 *                 time:
 *                   type: string
 *                   format: date-time
 *                   description: Timestamp when the event was recorded.
 *                 ordinal:
 *                   oneOf:
 *                     - type: integer
 *                       description: A single integer ordinal (often 0 if unused)
 *                     - type: array
 *                       description: A tuple of integers for multi-part ordinal keys
 *                       items:
 *                         type: integer
 *
 *     responses:
 *       200:
 *         description: An object summarizing how many events were queued, processed, rejected, and the current queue size.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 queued:
 *                   type: integer
 *                   description: Number of new, valid events that were queued.
 *                 processed:
 *                   type: integer
 *                   description: Number of events already staged, processing, or retained pending.
 *                 processedIndices:
 *                   type: array
 *                   description: Zero-based indexes of those already-pending events in the submitted batch.
 *                   items:
 *                     type: integer
 *                 rejected:
 *                   type: integer
 *                   description: Number of events that failed validation.
 *                 rejectedIndices:
 *                   type: array
 *                   description: Zero-based indexes of rejected events in the original submitted batch order.
 *                   items:
 *                     type: integer
 *                 capacityDeferred:
 *                   type: integer
 *                   description: Number of valid events refused because transient admission capacity was full.
 *                 capacityDeferredIndices:
 *                   type: array
 *                   description: Zero-based indexes of retryable capacity-refused events in the submitted batch.
 *                   items:
 *                     type: integer
 *                 total:
 *                   type: integer
 *                   description: Total number of staged, processing, and retained-pending events.
 *
 *       409:
 *         description: The expected index epoch changed. Refresh the index and discard old synchronization work.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   enum: [gatekeeper_index_epoch_changed]
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/batch/import', guardedRoute('write', async (req, res) => {
    try {
        const batch = req.body;
        const response = await gatekeeper.importBatch(batch, req.get('X-MDIP-Index-Epoch'));
        res.json(response);
    } catch (error: any) {
        if (error?.code === 'gatekeeper_index_epoch_changed') {
            res.status(409).json({ error: error.code });
            return;
        }
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /queue/{registry}:
 *   get:
 *     summary: Retrieve the queued events for a specific registry
 *
 *     parameters:
 *       - in: path
 *         name: registry
 *         required: true
 *         schema:
 *           type: string
 *         description: >
 *           The name of the registry whose queue is being retrieved.
 *           Valid values may include "local", "hyperswarm", "TBTC", "TFTC", etc.
 *       - in: query
 *         name: limit
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 300
 *           default: 300
 *         description: Maximum operations to return in the head page.
 *       - in: query
 *         name: maxBytes
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 524288
 *           default: 524288
 *         description: >
 *           Maximum exact UTF-8 byte length of a non-empty serialized operation
 *           array, including brackets and commas. An empty queue still returns [].
 *
 *     responses:
 *       200:
 *         description: The bounded head page of queued event objects for the specified registry.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 description: An individual event in the queue.
 *                 properties:
 *                   registry:
 *                     type: string
 *                     description: The registry to which the event belongs.
 *                   time:
 *                     type: string
 *                     format: date-time
 *                     description: Timestamp when this event was added to the queue.
 *                   ordinal:
 *                     oneOf:
 *                       - type: integer
 *                         description: A single integer ordinal (often 0 if unused)
 *                       - type: array
 *                         description: A tuple of integers for multi-part ordinal keys
 *                         items:
 *                           type: integer
 *                   operation:
 *                     type: object
 *                     description: Details of the DID operation.
 *                     properties:
 *                       type:
 *                         type: string
 *                         description: The operation type.
 *                       did:
 *                         type: string
 *                         description: The DID to which this event applies.
 *                       signature:
 *                         type: object
 *                         description: Cryptographic signature.
 *                   did:
 *                     type: string
 *                     description: The DID that this queue event references (often identical to `operation.did`).
 *
 *       400:
 *         description: Invalid queue page limit.
 *       409:
 *         description: The head operation exceeds the requested queue page byte limit.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   enum: [queue_operation_exceeds_page_limit]
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/queue/:registry', guardedRoute('write', async (req, res) => {
    try {
        const options: QueueReadOptions = {};
        for (const [name, maximum] of [
            ['limit', MAX_OPERATION_PAGE_COUNT],
            ['maxBytes', MAX_OPERATION_PAGE_BYTES],
        ] as const) {
            const raw = req.query[name];
            if (raw === undefined) {
                continue;
            }
            if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) {
                res.status(400).json({ error: `invalid_${name}` });
                return;
            }
            const value = Number(raw);
            if (!Number.isSafeInteger(value) || value > maximum) {
                res.status(400).json({ error: `invalid_${name}` });
                return;
            }
            options[name] = value;
        }
        const queue = await gatekeeper.getQueue(req.params.registry, options);
        res.json(queue);
    } catch (error: any) {
        if (error?.code === QUEUE_OPERATION_EXCEEDS_PAGE_LIMIT) {
            res.status(409).json({ error: error.code });
            return;
        }
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /queue/{registry}/clear:
 *   post:
 *     summary: Remove specified DIDs from the queue
 *
 *     parameters:
 *       - in: header
 *         name: X-MDIP-Index-Epoch
 *         required: false
 *         schema:
 *           type: string
 *         description: Expected index epoch from index export. Old-epoch work is rejected after a database reset.
 *       - in: path
 *         name: registry
 *         required: true
 *         schema:
 *           type: string
 *         description: >
 *           The name of the registry from which events will be cleared.
 *           Must be a valid, supported registry.
 *
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             oneOf:
 *               - type: array
 *                 description: An array of SHA-256 hashes of queued operations to remove.
 *                 items:
 *                   type: string
 *               - type: array
 *                 description: An array of DID operation event objects to remove from the queue.
 *                 items:
 *                   type: object
 *                   description: A queued DID operation event.
 *                   properties:
 *                     type:
 *                       type: string
 *                       description: The operation type.
 *                     did:
 *                       type: string
 *                       description: The DID targeted by this operation.
 *                     doc:
 *                       type: object
 *                       description: The (optional) DID document content, present if type is "update" or "create" with doc data.
 *                     previd:
 *                       type: string
 *                       description: Reference to the previous version for update and delete operations.
 *                     signature:
 *                       type: object
 *                       description: Cryptographic signature.
 *                   required:
 *                     - type
 *                     - did
 *                     - signature
 *
 *     responses:
 *       200:
 *         description: Whether the specified events were cleared successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *       409:
 *         description: The expected index epoch changed. Refresh the index and discard old synchronization work.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   enum: [gatekeeper_index_epoch_changed]
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/queue/:registry/clear', guardedRoute('write', async (req, res) => {
    try {
        const eventsOrHashes = req.body;
        const queue = await gatekeeper.clearQueue(req.params.registry, eventsOrHashes, req.get('X-MDIP-Index-Epoch'));
        res.json(queue);
    } catch (error: any) {
        if (error?.code === 'gatekeeper_index_epoch_changed') {
            res.status(409).json({ error: error.code });
            return;
        }
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /registries:
 *   get:
 *     summary: Retrieve supported registries
 *     responses:
 *       200:
 *         description: An array of registry names.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: string
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/registries', guardedRoute('write', async (req, res) => {
    try {
        const registries = await gatekeeper.listRegistries();
        res.json(registries);
    } catch (error: any) {
        log.error({ error }, 'Request error');
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /db/verify:
 *   get:
 *     summary: Verify stored DID signatures and repair conclusively invalid histories
 *
 *     responses:
 *       200:
 *         description: Cryptographic audit and expiry-repair results. Missing dependencies or unsupported historical formats return an incomplete-audit error without deleting those histories.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: integer
 *                   description: The total number of DIDs that were checked.
 *                 verified:
 *                   type: integer
 *                   description: The count of successfully audited DIDs retained.
 *                 expired:
 *                   type: integer
 *                   description: The count of expired DIDs and their dependencies that were removed.
 *                 invalid:
 *                   type: integer
 *                   description: The count of histories with conclusively invalid signatures that were removed.
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/db/verify', guardedRoute('write', async (req, res) => {
    try {
        const response = await gatekeeper.verifyDb();
        res.json(response);
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /events/process:
 *   post:
 *     summary: Process queued events
 *     description: >
 *       Processes one bounded page of queued events, importing them if they are valid (adding or merging).
 *       Call again while `hasMore` is true. If `processEvents` is already running, it may return
 *       `{ busy: true }` to indicate that processing is in progress.
 *
 *     parameters:
 *       - in: header
 *         name: X-MDIP-Index-Epoch
 *         required: false
 *         schema:
 *           type: string
 *         description: Expected index epoch from index export. Old-epoch work is rejected after a database reset.
 *
 *     responses:
 *       200:
 *         description: >
 *           A summary of how many events were added, merged, rejected, or still pending in the queue.
 *           Or `{ busy: true }` if processing is already underway.
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: object
 *                   properties:
 *                     busy:
 *                       type: boolean
 *                       description: Indicates that the processing is already in progress.
 *                 - type: object
 *                   properties:
 *                     added:
 *                       type: integer
 *                       description: Number of newly imported events.
 *                     merged:
 *                       type: integer
 *                       description: Number of duplicate events merged.
 *                     rejected:
 *                       type: integer
 *                       description: Number of events that failed validation.
 *                     pending:
 *                       type: integer
 *                       description: Number of retained unresolved events after this page.
 *                     hasMore:
 *                       type: boolean
 *                       description: True when another bounded processing page can run immediately.
 *                     capacityDeferred:
 *                       type: integer
 *                       description: Number of staged events refused from retained pending capacity.
 *                     capacityDeferredHashes:
 *                       type: array
 *                       description: Content-verified operation hashes for retryable capacity-refused events.
 *                       items:
 *                         type: string
 *                     acceptedHashes:
 *                       type: array
 *                       description: Lower-case signature hashes of events accepted during this processing run (added or merged).
 *                       items:
 *                         type: string
 *                     acceptedEvents:
 *                       type: array
 *                       description: Events accepted during this processing run (added or merged).
 *                       items:
 *                         type: object
 *                     rejectedOperations:
 *                       type: array
 *                       description: Operations rejected during this processing run.
 *                       items:
 *                         type: object
 *                     rejectedEvents:
 *                       type: array
 *                       description: Exact event envelopes rejected during this processing run, including registry and ordering metadata.
 *                       items:
 *                         type: object
 *       409:
 *         description: The expected index epoch changed. Refresh the index and discard old synchronization work.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   enum: [gatekeeper_index_epoch_changed]
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/events/process', guardedRoute('write', async (req, res) => {
    try {
        const response = await gatekeeper.processEvents(req.get('X-MDIP-Index-Epoch'));
        res.json(response);
    } catch (error: any) {
        if (error?.code === 'gatekeeper_index_epoch_changed') {
            res.status(409).json({ error: error.code });
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /cas/json:
 *   post:
 *     summary: Adds a JSON object to the CAS (Content Addressable Storage)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *       description: The JSON object to store in the CAS
 *
 *     responses:
 *       200:
 *         description: >
 *           A CID (Content Identifier) for the added JSON object in base58btc format
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *               example: z3v8AuahvBGDMXvCTWedYbxnH6C9ZrsEtEJAvip2XPzcZb8yo6A
 *
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       503:
 *         description: IPFS is disabled. The response body is `IPFS disabled`.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/cas/json', guardedRoute('write', async (req, res) => {
    try {
        const response = await gatekeeper.addJSON(req.body);
        res.send(response);
    } catch (error: any) {
        // eslint-disable-next-line sonarjs/no-duplicate-string
        if (error?.message?.includes('IPFS disabled')) {
            res.status(503).send('IPFS disabled');
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /cas/json/{cid}:
 *   get:
 *     summary: Retrieve a JSON object from the CAS (Content Addressable Storage)
 *     parameters:
 *       - in: path
 *         name: cid
 *         required: true
 *         schema:
 *           type: string
 *         description: The CID (Content Identifier) of the JSON object to retrieve
 *     responses:
 *       200:
 *         description: Successfully retrieved the JSON object
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       500:
 *         description: Internal Server Error
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       503:
 *         description: IPFS is disabled. The response body is `IPFS disabled`.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/cas/json/:cid', trackedRoute(async (req, res) => {
    try {
        const response = await gatekeeper.getJSON(req.params.cid);
        res.json(response);
    } catch (error: any) {
        if (error?.message?.includes('IPFS disabled')) {
            res.status(503).send('IPFS disabled');
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /cas/text:
 *   post:
 *     summary: Adds text to the CAS (Content Addressable Storage)
 *     requestBody:
 *       required: true
 *       content:
 *         text/plain:
 *           schema:
 *             type: string
 *       description: The text to store in the CAS
 *
 *     responses:
 *       200:
 *         description: >
 *           A CID (Content Identifier) for the added text in base58btc format
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *               example: zb2rhoVn27TzH1yQD1Bux7XKxaUBp3Rwzvd8Re9Shp4bEGokf
 *
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       503:
 *         description: IPFS is disabled. The response body is `IPFS disabled`.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/cas/text', express.text({ type: 'text/plain', limit: '10mb' }), guardedRoute('write', async (req, res) => {
    try {
        const response = await gatekeeper.addText(req.body);
        res.send(response);
    } catch (error: any) {
        if (error?.message?.includes('IPFS disabled')) {
            res.status(503).send('IPFS disabled');
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /cas/text/{cid}:
 *   get:
 *     summary: Retrieve text from the CAS (Content Addressable Storage)
 *     parameters:
 *       - in: path
 *         name: cid
 *         required: true
 *         schema:
 *           type: string
 *         description: The CID (Content Identifier) of the text to retrieve
 *     responses:
 *       200:
 *         description: Successfully retrieved the text
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       500:
 *         description: Internal Server Error
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       503:
 *         description: IPFS is disabled. The response body is `IPFS disabled`.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/cas/text/:cid', trackedRoute(async (req, res) => {
    try {
        const response = await gatekeeper.getText(req.params.cid);
        res.send(response);
    } catch (error: any) {
        if (error?.message?.includes('IPFS disabled')) {
            res.status(503).send('IPFS disabled');
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /cas/data:
 *   post:
 *     summary: Adds an octet-stream to the CAS (Content Addressable Storage)
 *     requestBody:
 *       required: true
 *       content:
 *         application/octet-stream:
 *           schema:
 *             type: string
 *             format: binary
 *       description: The data to store in the CAS
 *
 *     responses:
 *       200:
 *         description: >
 *           A CID (Content Identifier) for the added data in base58btc format
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *               example: zdj7WnZAJEYaTTvvDRXCfDpN8raDkX63VrrZBTpV5fw4cVciw
 *
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       503:
 *         description: IPFS is disabled. The response body is `IPFS disabled`.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/cas/data', express.raw({ type: 'application/octet-stream', limit: '10mb' }), guardedRoute('write', async (req, res) => {
    try {
        const data = req.body;
        const response = await gatekeeper.addData(data);
        res.send(response);
    } catch (error: any) {
        if (error?.message?.includes('IPFS disabled')) {
            res.status(503).send('IPFS disabled');
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /cas/data/{cid}:
 *   get:
 *     summary: Retrieve data from the CAS (Content Addressable Storage)
 *     parameters:
 *       - in: path
 *         name: cid
 *         required: true
 *         schema:
 *           type: string
 *         description: The CID (Content Identifier) of the data to retrieve
 *     responses:
 *       200:
 *         description: Successfully retrieved the data
 *         content:
 *           application/octet-stream:
 *             schema:
 *               type: string
 *               format: binary
 *       500:
 *         description: Internal Server Error
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       503:
 *         description: IPFS is disabled. The response body is `IPFS disabled`.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/cas/data/:cid', trackedRoute(async (req, res) => {
    try {
        const response = await gatekeeper.getData(req.params.cid);
        res.set('Content-Type', 'application/octet-stream');
        res.send(response);
    } catch (error: any) {
        if (error?.message?.includes('IPFS disabled')) {
            res.status(503).send('IPFS disabled');
            return;
        }
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /block/{registry}/latest:
 *   get:
 *     summary: Retrieve the latest block for a specific registry
 *     parameters:
 *       - in: path
 *         name: registry
 *         required: true
 *         schema:
 *           type: string
 *         description: The name of the registry to retrieve the latest block from.
 *     responses:
 *       200:
 *         description: Successfully retrieved the latest block.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 hash:
 *                   type: string
 *                   description: The hash of the latest block.
 *                 height:
 *                   type: integer
 *                   description: The height of the latest block.
 *                 time:
 *                   type: integer
 *                   description: The timestamp of the latest block in seconds since the Unix epoch.
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/block/:registry/latest', guardedRoute('read', async (req, res) => {
    try {
        const { registry } = req.params;
        const block = await gatekeeper.getBlock(registry);
        res.json(block);
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /block/{registry}/{blockId}:
 *   get:
 *     summary: Retrieve a specific block for a given registry
 *     parameters:
 *       - in: path
 *         name: registry
 *         required: true
 *         schema:
 *           type: string
 *         description: The name of the registry to retrieve the block from.
 *       - in: path
 *         name: blockId
 *         required: true
 *         schema:
 *           oneOf:
 *             - type: string
 *               description: The hash of the block.
 *             - type: integer
 *               description: The height of the block.
 *         description: >
 *           The identifier of the block to retrieve. Can be either a block hash (string) or a block height (integer).
 *     responses:
 *       200:
 *         description: Successfully retrieved the block.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 hash:
 *                   type: string
 *                   description: The hash of the block.
 *                 height:
 *                   type: integer
 *                   description: The height of the block.
 *                 time:
 *                   type: integer
 *                   description: The timestamp of the block in seconds since the Unix epoch.
 *                 timeISO:
 *                   type: string
 *                   format: date-time
 *                   description: The timestamp of the block in ISO 8601 format.
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.get('/block/:registry/:blockId', guardedRoute('read', async (req, res) => {
    try {
        const { registry, blockId } = req.params;
        const parsedBlockId = /^\d+$/.test(blockId) ? parseInt(blockId, 10) : blockId;
        const block = await gatekeeper.getBlock(registry, parsedBlockId);
        res.json(block);
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

/**
 * @swagger
 * /block/{registry}:
 *   post:
 *     summary: Add a new block to a specific registry
 *     parameters:
 *       - in: path
 *         name: registry
 *         required: true
 *         schema:
 *           type: string
 *         description: The name of the registry to which the block will be added.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - hash
 *               - height
 *               - time
 *             properties:
 *               hash:
 *                 type: string
 *                 description: The hash of the block.
 *               height:
 *                 type: integer
 *                 description: The height of the block.
 *               time:
 *                 type: integer
 *                 description: The timestamp of the block in seconds since the Unix epoch.
 *     responses:
 *       200:
 *         description: Successfully added the block.
 *         content:
 *           application/json:
 *             schema:
 *               type: boolean
 *               example: true
 *       500:
 *         description: Internal Server Error.
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 */
v1router.post('/block/:registry', guardedRoute('write', async (req, res) => {
    try {
        const { registry } = req.params;
        const block = req.body;
        const ok = await gatekeeper.addBlock(registry, block);
        res.json(ok);
    } catch (error: any) {
        res.status(500).send(error.toString());
    }
}));

if (apiRateLimiter) {
    app.use('/api', apiRateLimiter);
}

app.use('/api/v1', v1router);

app.use('/api', (req, res) => {
    log.warn(`Warning: Unhandled API endpoint - ${req.method} ${req.originalUrl}`);
    res.status(404).json({ message: 'Endpoint not found' });
});

let shuttingDown = false;
const startupAbort = new AbortController();
let gcTimer: ReturnType<typeof setTimeout> | undefined;
let gcContinuation: ExpirationContinuation | undefined;
let server: ReturnType<typeof app.listen> | undefined;
let shutdownPromise: Promise<void> | undefined;
let shutdownExitCode = 0;
const activeWork = new Set<Promise<unknown>>();

function trackActiveWork<T>(task: Promise<T>) {
    activeWork.add(task);
    task.then(
        () => activeWork.delete(task),
        () => activeWork.delete(task),
    );
    return task;
}

function trackedRoute(
    handler: RequestHandler<Record<string, string>>,
): RequestHandler<Record<string, string>> {
    return (req, res, next) =>
        trackActiveWork(Promise.resolve(handler(req, res, next)));
}

function guardedRoute(
    mode: 'read' | 'write',
    handler: RequestHandler<Record<string, string>>,
): RequestHandler<Record<string, string>> {
    return trackedRoute(async (req, res, next) => {
        try {
            const work = () => Promise.resolve(handler(req, res, next));
            if (db instanceof DbPostgres) {
                await (mode === 'read' ? db.withRead(work) : db.withWrite(work));
            }
            else {
                await work();
            }
        }
        catch (error) {
            if (error instanceof GatekeeperReadOnlyError) {
                observeRole('reader');
                res.status(503).json({ error: 'gatekeeper_read_only' });
                return;
            }
            if (error instanceof GatekeeperDatabaseUnavailableError) {
                res.status(503).json({ error: 'database_unavailable', message: error.message });
                return;
            }
            throw error;
        }
    });
}

function createGatekeeper(): Gatekeeper {
    return new Gatekeeper({
        db,
        ipfs,
        didPrefix: config.didPrefix,
        registries: config.registries,
        maxOpBytes: config.maxOpBytes,
        ipfsEnabled: config.ipfsEnabled,
    });
}

let observedRole: 'writer' | 'reader' = 'writer';

function observeRole(role: 'writer' | 'reader'): void {
    if (role === 'reader' && observedRole === 'writer') {
        gatekeeper = createGatekeeper();
        gcContinuation = undefined;
        if (gcTimer) {
            clearTimeout(gcTimer);
            gcTimer = undefined;
        }
        log.info('Gatekeeper became a reader; discarded local ingress state and stopped garbage collection');
    }
    observedRole = role;
}

function shutdown(exitCode = 0): Promise<void> {
    shutdownExitCode = Math.max(shutdownExitCode, exitCode);

    if (shutdownPromise) {
        return shutdownPromise;
    }

    serverReady = false;
    shuttingDown = true;
    startupAbort.abort();

    if (gcTimer) {
        clearTimeout(gcTimer);
        gcTimer = undefined;
    }

    shutdownPromise = stopGatekeeper(server, activeWork, db).finally(() => {
        process.exit(shutdownExitCode);
    });

    return shutdownPromise;
}

function scheduleGc() {
    if (!shuttingDown) {
        gcTimer = setTimeout(() => {
            if (!shuttingDown) {
                trackActiveWork(gcLoop());
            }
        }, config.gcInterval * 60 * 1000);
    }
}

async function gcLoop() {
    const startedAt = Date.now();
    try {
        const collect = () => runExpirationCleanup(gatekeeper, () => shuttingDown, gcContinuation);
        const response = db instanceof DbPostgres ? await db.withWrite(collect) : await collect();
        gcContinuation = response.continuation;
        log.info({
            examined: response.examined, expired: response.expired, deferred: response.deferred,
            hasMore: response.hasMore, durationMs: Date.now() - startedAt,
        }, `DID expiration cleanup complete, waiting ${config.gcInterval} minutes`);
    }
    catch (err) {
        if (err instanceof GatekeeperReadOnlyError) {
            observeRole('reader');
            return;
        }
        // Durable agent jobs preserve partial cascades even if this pass must restart.
        gcContinuation = undefined;
        log.error({ err }, 'Error in DID expiration cleanup');
    }
    finally {
        if (observedRole === 'writer') scheduleGc();
    }
}

async function getStatus() {
    const role = await getGatekeeperRole();
    observeRole(role);
    return {
        uptimeSeconds: Math.round((Date.now() - startTime.getTime()) / 1000),
        eventsQueue: gatekeeper.getQueueStatus(),
        memoryUsage: process.memoryUsage(),
        role,
    };
}

async function getGatekeeperRole(): Promise<'writer' | 'reader'> {
    return db instanceof DbPostgres ? db.getRole() : 'writer';
}

async function main(resetDb = config.resetDb) {
    log.info(`Starting KeychainMDIP Gatekeeper with db (${config.db})`);

    if (shuttingDown) {
        return;
    }

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server = app.listen(config.port, () => {
            server!.off('error', onError);
            resolve();
        });
        server.once('error', onError);
    });
    log.info(`Server is listening on port ${config.port} while Gatekeeper initializes`);
    server!.on('error', error => {
        log.error({ error }, 'HTTP server error');
        void shutdown(1);
    });

    if (shuttingDown) return;

    ipfs = config.ipfsEnabled
        ? (config.ipfsClusterURL
            ? await ClusterClient.create({
                kuboUrl: config.ipfsURL,
                clusterUrl: config.ipfsClusterURL,
                clusterAuthHeader: config.ipfsClusterAuthHeader,
                waitUntilReady: true,
                intervalSeconds: 5,
                chatty: true,
            })
            : await KuboClient.create({
                url: config.ipfsURL,
                waitUntilReady: true,
                intervalSeconds: 5,
                chatty: true,
            }))
        : undefined;

    if (shuttingDown) return;
    if (resetDb) log.warn('Gatekeeper startup database reset is enabled');
    await (db as GatekeeperDb).start(resetDb, startupAbort.signal);
    if (shuttingDown) return;
    gatekeeper = createGatekeeper();
    observedRole = await getGatekeeperRole();

    if (observedRole === 'reader') {
        log.info('DID garbage collection disabled on reader');
    }
    else if (config.gcInterval > 0) {
        log.info(`Starting DID garbage collection in ${config.gcInterval} minutes`);
        scheduleGc();
    }
    else {
        log.info(`DID garbage collection disabled`);
    }

    log.info(`DID prefix: ${JSON.stringify(gatekeeper.didPrefix)}`);
    log.info(`Supported registries: ${JSON.stringify(gatekeeper.supportedRegistries)}`);
    serverReady = true;
    log.info(`Gatekeeper is ready on port ${config.port}`);
}

function resetRequested(args: string[], configured: boolean, readOnly = false): boolean {
    const count = args.filter(arg => arg === '--reset-db').length;
    if (count > 0 && (count !== 1 || args.length !== 1)) {
        throw new Error('Usage: node dist/gatekeeper-api.js [--reset-db]');
    }
    const requested = configured || count === 1;
    if (requested && readOnly) {
        throw new Error('Read-only Gatekeeper cannot reset the database');
    }
    return requested;
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

process.on('uncaughtException', (error) => {
    log.error({ error }, 'Unhandled exception caught');
    void shutdown(1);
});

process.on('unhandledRejection', (reason, promise) => {
    log.error({ reason, promise }, 'Unhandled rejection caught');
    void shutdown(1);
});

let start: () => Promise<void>;
try {
    const resetDb = resetRequested(process.argv.slice(2), config.resetDb, config.readOnly);
    start = () => main(resetDb);
}
catch (error) {
    start = async () => {
        log.error((error as Error).message);
        await shutdown(1);
    };
}

start().catch((error) => {
    if (shuttingDown) {
        return;
    }
    log.error({ error }, 'Failed to start Gatekeeper server');
    void shutdown(1);
});
