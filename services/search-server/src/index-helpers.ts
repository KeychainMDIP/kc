import { readDatabase } from './db/db-utils.js';
import type { Request } from "express";

import { isValidDID } from "@mdip/ipfs/utils";
import type { DIDsDb, IdentityListOptions, SearchStatsOptions } from "./types.js";

export const rateLimitWindowUnits = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
} as const;

export function resolveRequestDidPrefix(
    value: unknown,
    configuredPrefix: string | undefined,
    allowedPrefixes: string[]
): string | undefined {
    if (value === undefined || (value !== '' && value === configuredPrefix)) {
        return configuredPrefix;
    }

    if (typeof value !== 'string' || !allowedPrefixes.includes(value)) {
        const allowed = allowedPrefixes.length > 0 ? allowedPrefixes.join(', ') : 'none (per-request scope disabled)';
        throw new Error(`didPrefix must be one of: ${allowed}`);
    }

    return value;
}

export function shouldSkipRateLimitPath(req: Request, skipPaths: string[]): boolean {
    const pathOnly = req.originalUrl.split('?')[0];

    return skipPaths.some(skipPath =>
        pathOnly === skipPath || pathOnly.startsWith(`${skipPath}/`));
}

export function parseNonNegativeInteger(value: unknown, fallback: number): number {
    const parsed = Number.parseInt(String(value ?? ''), 10);

    if (Number.isInteger(parsed) && parsed >= 0) {
        return parsed;
    }

    return fallback;
}

export function parseIdentityListOptions(query: Record<string, unknown>): IdentityListOptions {
    const { schemaDid } = query;
    if (schemaDid !== undefined && (typeof schemaDid !== 'string' || !isValidDID(schemaDid))) {
        throw new Error('schemaDid must be a DID');
    }

    const fields = query.fields === undefined ? []
        : Array.isArray(query.fields) ? query.fields : [query.fields];
    if (fields.some(field => typeof field !== 'string' || field.length === 0)) {
        throw new Error('fields must contain non-empty field names');
    }

    for (const name of ['limit', 'offset']) {
        const value = query[name];
        if (value !== undefined && (typeof value !== 'string' || !/^\d+$/.test(value)
            || !Number.isSafeInteger(Number(value)))) {
            throw new Error(`${name} must be a non-negative integer`);
        }
    }

    return {
        schemaDid,
        fields: [...new Set(fields as string[])],
        limit: Math.min(Number(query.limit ?? 50), 500),
        offset: Number(query.offset ?? 0),
    };
}

export function parseOptionalBoolean(value: unknown): boolean | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
        return true;
    }

    if (normalized === 'false') {
        return false;
    }

    return undefined;
}

export function parseOptionalPositiveInteger(value: unknown, fieldName: string): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const parsed = Number.parseInt(String(value), 10);

    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`${fieldName} must be a positive integer`);
    }

    return parsed;
}

export async function getSearchStatus(didDb: DIDsDb, dbName: string, options?: SearchStatsOptions) {
    return readDatabase(didDb, async () => ({
        ready: true,
        db: dbName,
        role: await didDb.getRole?.() ?? 'writer',
        ...await didDb.getStats(options),
    }));
}
