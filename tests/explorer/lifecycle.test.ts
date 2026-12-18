import { createRequire } from 'node:module';
import { jest } from '@jest/globals';
import {
    clampEventPage, defaultEventDates, eventPageCount, eventTimeBounds,
} from '../../services/explorer/src/events.js';
import {
    createLatestRequest,
    isRetryableHttpStatus,
    startPolling,
} from '../../services/explorer/src/lifecycle.js';

const require = createRequire(new URL('../../services/explorer/package.json', import.meta.url));
const { matchPath } = require('react-router-dom');

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => {
        resolve = done;
    });
    return { promise, resolve };
}

async function waitFor(check: () => boolean) {
    const deadline = Date.now() + 1_000;
    while (!check()) {
        expect(Date.now()).toBeLessThan(deadline);
        await new Promise(resolve => setImmediate(resolve));
    }
}

describe('Explorer event filters', () => {
    it('uses the current UTC date and leap day at midnight on March 1', () => {
        jest.useFakeTimers({ now: new Date('2024-03-01T00:00:00Z') });
        try {
            expect(defaultEventDates()).toEqual({ dateFrom: '2024-02-29', dateTo: '2024-03-01' });
        } finally {
            jest.useRealTimers();
        }
    });

    it.each([
        ['2026-12-15T00:15:00+09:00', '2026-12-13', '2026-12-14'],
        ['2026-12-31T21:30:00-08:00', '2026-12-31', '2027-01-01'],
        ['2026-03-08T23:30:00Z', '2026-03-07', '2026-03-08'],
        ['2026-11-02T00:30:00Z', '2026-11-01', '2026-11-02'],
    ])('defaults to yesterday and today in UTC at %s', (instant, dateFrom, dateTo) => {
        expect(defaultEventDates(Date.parse(instant))).toEqual({ dateFrom, dateTo });
    });

    it('includes both ends of the selected UTC days with strict Search Server bounds', () => {
        const { updatedAfter, updatedBefore } = eventTimeBounds('2024-02-28', '2024-02-29');
        const times = [
            '2024-02-27T23:59:59.999Z',
            '2024-02-28T00:00:00.000Z',
            '2024-02-29T23:59:59.999Z',
            '2024-03-01T00:00:00.000Z',
        ];
        expect(times.filter(time => time > updatedAfter! && time < updatedBefore!)).toEqual(times.slice(1, 3));
    });

    it('leaves cleared dates open-ended', () => {
        expect(eventTimeBounds('', '2026-12-31')).toStrictEqual({
            updatedAfter: undefined, updatedBefore: '2027-01-01T00:00:00.000Z',
        });
        expect(eventTimeBounds('2026-01-01', '')).toStrictEqual({
            updatedAfter: '2025-12-31T23:59:59.999Z', updatedBefore: undefined,
        });
    });

    it('keeps the last four-digit year visible under text comparison', () => {
        expect(eventTimeBounds('', '9999-12-30').updatedBefore).toBe('9999-12-31T00:00:00.000Z');
        expect(eventTimeBounds('', '9999-12-31').updatedBefore).toBeUndefined();
    });

    it('clamps a disappearing third page without moving an in-range page', () => {
        expect(clampEventPage(2, 101, 50)).toBe(2);
        expect(clampEventPage(2, 100, 50)).toBe(1);
        expect(clampEventPage(2, 49, 50)).toBe(0);
        expect(clampEventPage(2, 0, 50)).toBe(0);
        expect(eventPageCount(0, 50)).toBe(1);
        expect(clampEventPage(0, 101, 50)).toBe(0);
    });
});

describe('Explorer browser lifecycle', () => {
    it('accepts a trailing slash on the Events route', () => {
        expect(matchPath('/events', '/events')).toBeTruthy();
        expect(matchPath('/events', '/events/')).toBeTruthy();
        expect(matchPath('/events', '/network')).toBeNull();
    });

    it('serializes polling and aborts active work when stopped', async () => {
        const requests: Array<ReturnType<typeof deferred<number>>> = [];
        const signals: AbortSignal[] = [];
        const results: number[] = [];

        const stop = startPolling({
            intervalMs: 0,
            run(signal) {
                signals.push(signal);
                const request = deferred<number>();
                requests.push(request);
                return request.promise;
            },
            onResult(result) {
                results.push(result);
                return true;
            },
            onError() {
                return true;
            },
        });

        await waitFor(() => requests.length === 1);
        await new Promise(resolve => setImmediate(resolve));
        expect(requests).toHaveLength(1);

        requests[0].resolve(1);
        await waitFor(() => requests.length === 2);
        expect(results).toEqual([1]);

        stop();
        expect(signals[0].aborted).toBe(true);
        requests[1].resolve(2);
        await new Promise(resolve => setImmediate(resolve));
        expect(results).toEqual([1]);
        expect(requests).toHaveLength(2);
    });

    it('stops polling after a permanent result', async () => {
        let calls = 0;
        const stop = startPolling({
            intervalMs: 0,
            async run() {
                calls += 1;
                return false;
            },
            onResult(retry) {
                return retry;
            },
            onError() {
                return true;
            },
        });

        await waitFor(() => calls === 1);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(calls).toBe(1);
        stop();
    });

    it('retries transient polling errors and stops after a permanent error', async () => {
        let calls = 0;
        const errors: unknown[] = [];
        const stop = startPolling({
            intervalMs: 0,
            async run() {
                calls += 1;
                throw new Error(`failure ${calls}`);
            },
            onResult() {
                return true;
            },
            onError(error) {
                errors.push(error);
                return errors.length === 1;
            },
        });

        await waitFor(() => calls === 2);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(errors).toHaveLength(2);
        expect(calls).toBe(2);
        stop();
    });

    it('classifies retryable readiness failures', () => {
        expect(isRetryableHttpStatus(undefined)).toBe(true);
        expect(isRetryableHttpStatus(408)).toBe(true);
        expect(isRetryableHttpStatus(429)).toBe(true);
        expect(isRetryableHttpStatus(500)).toBe(true);
        expect(isRetryableHttpStatus(401)).toBe(false);
        expect(isRetryableHttpStatus(404)).toBe(false);
    });

    it('keeps only the latest request current', () => {
        const requests = createLatestRequest();
        const first = requests.start();
        const second = requests.start();

        expect(first.signal.aborted).toBe(true);
        expect(requests.isCurrent(first)).toBe(false);
        expect(requests.isCurrent(second)).toBe(true);

        requests.finish(first);
        expect(requests.isCurrent(second)).toBe(true);

        second.abort();
        expect(requests.isCurrent(second)).toBe(false);
        requests.finish(second);
        expect(requests.isCurrent(second)).toBe(false);

        const third = requests.start();
        requests.abort();
        requests.abort();
        expect(third.signal.aborted).toBe(true);
        expect(requests.isCurrent(third)).toBe(false);
    });
});
