import pino, { type Logger, type LoggerOptions, type ChildLoggerOptions } from 'pino';

import { asError, getLogLevel, resolveEnv, type Env } from './logger-shared.js';
export { asError, createConsoleLogger, getLogLevel, type LoggerLike, type LogLevel } from './logger-shared.js';

export function getPrettyEnabled(): boolean {
    return false;
}

export function createLogger(
    options: LoggerOptions = {},
    env: Env = resolveEnv(),
): Logger {
    const resolvedLevel = options.level ?? getLogLevel(env);

    const loggerOptions: LoggerOptions = {
        ...options,
        level: resolvedLevel,
    };

    return pino(loggerOptions);
}

export let logger = createLogger();

export function setLogger(next: Logger): void {
    logger = next;
}

export function childLogger(bindings: Record<string, unknown>, options?: ChildLoggerOptions): Logger {
    return logger.child(bindings, options);
}

export function logError(err: unknown, msg?: string, log: Logger = logger): void {
    const error = asError(err);
    log.error({ err: error }, msg ?? error.message);
}
