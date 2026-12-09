import swaggerJsdoc from 'swagger-jsdoc';
import fs from 'fs';

const baseDefinition = {
    openapi: '3.0.0',
    info: {
        title: 'Keymaster API',
        version: '2.2.0',
        description: 'Documentation for Keymaster API'
    },
};

const keymasterSchemas = {
    Error: {
        type: 'object',
        properties: {
            error: { type: 'string' },
        },
    },
    EncryptedMnemonic: {
        type: 'object',
        required: ['salt', 'iv', 'data'],
        properties: {
            salt: { type: 'string', description: 'Base64-encoded salt used for key derivation.' },
            iv: { type: 'string', description: 'Base64-encoded initialization vector for AES-GCM encryption.' },
            data: { type: 'string', description: 'Base64-encoded encrypted mnemonic.' },
        },
    },
    WalletId: {
        type: 'object',
        required: ['did', 'account', 'index'],
        properties: {
            did: { type: 'string' },
            account: { type: 'integer' },
            index: { type: 'integer' },
            held: { type: 'array', items: { type: 'string' } },
            owned: { type: 'array', items: { type: 'string' } },
            dmail: { type: 'object', additionalProperties: true },
            notices: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
    },
    Wallet: {
        type: 'object',
        required: ['version', 'seed', 'counter', 'ids'],
        properties: {
            version: { type: 'integer', enum: [1] },
            seed: {
                type: 'object',
                required: ['mnemonicEnc'],
                properties: {
                    mnemonicEnc: { $ref: '#/components/schemas/EncryptedMnemonic' },
                },
            },
            counter: { type: 'integer' },
            ids: {
                type: 'object',
                additionalProperties: { $ref: '#/components/schemas/WalletId' },
            },
            current: { type: 'string' },
            names: { type: 'object', additionalProperties: { type: 'string' } },
        },
        additionalProperties: true,
    },
    EncryptedWallet: {
        type: 'object',
        required: ['version', 'seed', 'enc'],
        properties: {
            version: { type: 'integer', enum: [1] },
            seed: {
                type: 'object',
                required: ['mnemonicEnc'],
                properties: {
                    mnemonicEnc: { $ref: '#/components/schemas/EncryptedMnemonic' },
                },
            },
            enc: { type: 'string', description: 'Encrypted wallet data (IDs, names, etc.).' },
        },
    },
    LegacyWallet: {
        type: 'object',
        description: 'Legacy v0 wallet accepted for automatic migration to v1.',
        required: ['seed', 'counter', 'ids'],
        properties: {
            version: { type: 'integer', enum: [0] },
            seed: {
                type: 'object',
                required: ['mnemonic', 'hdkey'],
                properties: {
                    mnemonic: { type: 'string' },
                    hdkey: {
                        type: 'object',
                        required: ['xpriv', 'xpub'],
                        properties: {
                            xpriv: { type: 'string' },
                            xpub: { type: 'string' },
                        },
                    },
                },
            },
            counter: { type: 'integer' },
            ids: {
                type: 'object',
                additionalProperties: { $ref: '#/components/schemas/WalletId' },
            },
            current: { type: 'string' },
            names: { type: 'object', additionalProperties: { type: 'string' } },
        },
        additionalProperties: true,
    },
    StoredWallet: {
        oneOf: [
            { $ref: '#/components/schemas/Wallet' },
            { $ref: '#/components/schemas/EncryptedWallet' },
            { $ref: '#/components/schemas/LegacyWallet' },
        ],
    },
    PaymentOutput: {
        type: 'object',
        required: ['address', 'amountSats'],
        properties: {
            role: { type: 'string', minLength: 1, pattern: '\\S', description: 'Optional application-defined recipient role.' },
            address: { type: 'string', minLength: 1, pattern: '\\S' },
            amountSats: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        },
    },
    PaymentInfoInput: {
        type: 'object',
        required: ['network', 'schema', 'subject', 'outputs'],
        properties: {
            network: { type: 'string', enum: ['bitcoin', 'testnet', 'regtest'] },
            schema: { type: 'string', description: 'DID or wallet name of the requested credential schema.' },
            subject: { type: 'string', description: 'DID or wallet name of the credential subject.' },
            outputs: {
                type: 'array',
                minItems: 1,
                items: { $ref: '#/components/schemas/PaymentOutput' },
            },
            validUntil: { type: 'string', format: 'date-time' },
        },
    },
    PaymentInfo: {
        type: 'object',
        required: ['version', 'type', 'network', 'schema', 'subject', 'outputs', 'signature'],
        properties: {
            version: { type: 'integer', enum: [1] },
            type: { type: 'string', enum: ['bitcoin'] },
            network: { type: 'string', enum: ['bitcoin', 'testnet', 'regtest'] },
            schema: { type: 'string', description: 'DID of the requested credential schema.' },
            subject: { type: 'string', description: 'DID of the credential subject.' },
            outputs: {
                type: 'array',
                minItems: 1,
                items: { $ref: '#/components/schemas/PaymentOutput' },
            },
            validUntil: { type: 'string', format: 'date-time' },
            signature: {
                type: 'object',
                required: ['signer', 'signed', 'hash', 'value'],
                properties: {
                    signer: { type: 'string', description: 'DID of the payment terms signer.' },
                    signed: { type: 'string', format: 'date-time' },
                    hash: { type: 'string' },
                    value: { type: 'string' },
                },
            },
        },
    },
};

const keymasterResponses = {
    InternalServerError: {
        description: 'Internal server error.',
        content: {
            'application/json': {
                schema: { $ref: '#/components/schemas/Error' },
            },
        },
    },
};

const gatekeeperOptions = {
    failOnErrors: true,
    definition: {
        ...baseDefinition,
        info: {
            ...baseDefinition.info,
            title: 'Gatekeeper API',
            description: 'Documentation for Gatekeeper API'
        },
        servers: [{ url: 'http://localhost:4224/api/v1', description: 'Local Gatekeeper' }]
    },
    apis: ['services/gatekeeper/server/src/gatekeeper-api.ts']
};

const keymasterOptions = {
    failOnErrors: true,
    definition: {
        ...baseDefinition,
        info: {
            ...baseDefinition.info,
            title: 'Keymaster API'
        },
        components: {
            schemas: keymasterSchemas,
            responses: keymasterResponses,
        },
        servers: [{ url: 'http://localhost:4226/api/v1', description: 'Local Keymaster' }]
    },
    apis: ['services/keymaster/server/src/keymaster-api.ts']
};

const gatekeeperSpec = swaggerJsdoc(gatekeeperOptions);
const keymasterSpec = swaggerJsdoc(keymasterOptions);
fs.writeFileSync('doc/gatekeeper-api.json', JSON.stringify(gatekeeperSpec, null, 2));
fs.writeFileSync('doc/keymaster-api.json', JSON.stringify(keymasterSpec, null, 2));
