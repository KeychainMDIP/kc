import pino, { type Logger, type LoggerOptions, type ChildLoggerOptions } from 'pino';
import pinoPretty from 'pino-pretty';

import { asError, getLogLevel, resolveEnv, type Env } from './logger-shared.js';
export { asError, createConsoleLogger, getLogLevel, type LoggerLike, type LogLevel } from './logger-shared.js';

export function getPrettyEnabled(): boolean {
    return true;
}

export function createLogger(
    options: LoggerOptions = {},
    env: Env = resolveEnv(),
): Logger {
    const resolvedLevel = options.level ?? getLogLevel(env);

    const loggerOptions: LoggerOptions = {
        ...options,
        level: resolvedLevel,
        serializers: {
            error: error => {
                if (typeof error?.message !== 'string') {
                    return error;
                }
                // Request and response properties can contain credentials or private data.
                const diagnosticError = {
                    constructor: error.constructor,
                    name: error.name,
                    message: error.message,
                    stack: error.stack,
                    cause: typeof error.cause === 'function' ? () => error.cause() : error.cause,
                };
                const serialized = pino.stdSerializers.err(diagnosticError);
                return {
                    type: serialized.type,
                    message: serialized.message,
                    stack: serialized.stack,
                    code: error.code,
                };
            },
            ...options.serializers,
        },
    };

    if (options.transport !== undefined && options.transport !== null) {
        return pino(loggerOptions);
    }

    const stream = pinoPretty({
        colorize: false,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname,service',
        singleLine: true,
        errorLikeObjectKeys: ['err'],
    });

    return pino(loggerOptions, stream);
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
