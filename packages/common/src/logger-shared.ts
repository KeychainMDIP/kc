import type { Logger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
export type LoggerLike = Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>;

const DEFAULT_LEVEL: LogLevel = 'info';
const LEVEL_ALIASES: Record<string, LogLevel> = {
    warning: 'warn',
};
const LEVELS = new Set<LogLevel>([
    'fatal',
    'error',
    'warn',
    'info',
    'debug',
    'trace',
    'silent',
]);

export function createConsoleLogger(consoleLike: {
    debug?: (...args: unknown[]) => void;
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
    log?: (...args: unknown[]) => void;
}): LoggerLike {
    const base = consoleLike.log?.bind(consoleLike);
    const wrap = (fn?: (...args: unknown[]) => void, fallback?: (...args: unknown[]) => void) => {
        if (fn) {
            return (...args: unknown[]) => fn(...args);
        }
        if (fallback) {
            return (...args: unknown[]) => fallback(...args);
        }
        return () => {};
    };

    return {
        debug: wrap(consoleLike.debug?.bind(consoleLike), base),
        info: wrap(consoleLike.info?.bind(consoleLike), base),
        warn: wrap(consoleLike.warn?.bind(consoleLike), base),
        error: wrap(consoleLike.error?.bind(consoleLike), base),
    };
}

function normalizeLevel(level?: string): LogLevel {
    if (!level) {
        return DEFAULT_LEVEL;
    }

    const normalized = level.toLowerCase();
    const alias = LEVEL_ALIASES[normalized];

    if (alias) {
        return alias;
    }

    if (LEVELS.has(normalized as LogLevel)) {
        return normalized as LogLevel;
    }

    return DEFAULT_LEVEL;
}

export type Env = Record<string, string | undefined>;

export function resolveEnv(): Env {
    const maybeProcess = (globalThis as { process?: { env?: Env } }).process;
    return maybeProcess?.env ?? {};
}

export function getLogLevel(env: Env = resolveEnv()): LogLevel {
    return normalizeLevel(env.KC_LOG_LEVEL);
}

export function asError(err: unknown): Error {
    if (err instanceof Error) {
        return err;
    }

    if (typeof err === 'string') {
        return new Error(err);
    }

    try {
        return new Error(JSON.stringify(err));
    } catch {
        return new Error(String(err));
    }
}
