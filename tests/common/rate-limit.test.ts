import { BlockList } from 'node:net';
import { jest } from '@jest/globals';
import { createWhitelistBlockList, detectIpFamily, isRateLimitWhitelistedRequest, normalizeIp } from '@mdip/common/rate-limit';

/* eslint-disable sonarjs/no-hardcoded-ip */

describe('rate limit allowlist', () => {
    const mockLogger = { warn: jest.fn() };
    beforeEach(() => { mockLogger.warn.mockClear(); });

    it('normalizes and classifies IP addresses', () => {
        expect(normalizeIp('::1')).toBe('127.0.0.1');
        expect(normalizeIp('::ffff:192.168.1.10')).toBe('192.168.1.10');
        expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
        expect(detectIpFamily('127.0.0.1')).toBe('ipv4');
        expect(detectIpFamily('2001:db8::1')).toBe('ipv6');
        expect(detectIpFamily('not-an-ip')).toBeNull();
    });

    it('builds a whitelist block list and checks request candidates', () => {
        const blockList = createWhitelistBlockList([
            '127.0.0.1',
            '192.168.0.0/16',
            '2001:db8::/32',
            'not-an-ip',
            '10.0.0.0/not-a-prefix',
            '10.0.0.0/99',
        ], mockLogger);

        expect(isRateLimitWhitelistedRequest({
            ip: '127.0.0.1',
            socket: {},
        }, blockList)).toBe(true);
        expect(isRateLimitWhitelistedRequest({
            ip: '',
            socket: { remoteAddress: '::ffff:192.168.1.10' },
        }, blockList)).toBe(true);
        expect(isRateLimitWhitelistedRequest({
            socket: { remoteAddress: '2001:db8::1' },
        }, blockList)).toBe(true);
        expect(isRateLimitWhitelistedRequest({
            ip: '203.0.113.10',
            socket: { remoteAddress: 'not-an-ip' },
        }, blockList)).toBe(false);
        expect(isRateLimitWhitelistedRequest({ socket: {} }, blockList)).toBe(false);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit whitelist entry: 'not-an-ip'"
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit CIDR entry: '10.0.0.0/not-a-prefix'"
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit CIDR entry: '10.0.0.0/99'"
        );
    });

    it('ignores whitelist addresses rejected by the native block list', () => {
        const addAddress = jest.spyOn(BlockList.prototype, 'addAddress')
            .mockImplementationOnce(() => {
                throw new Error('native rejection');
            });

        try {
            const whitelist = createWhitelistBlockList(['127.0.0.1', '192.0.2.2'], mockLogger);
            expect(whitelist.check('127.0.0.1')).toBe(false);
            expect(whitelist.check('192.0.2.2')).toBe(true);
        }
        finally {
            addAddress.mockRestore();
        }

        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Ignoring invalid rate limit whitelist entry: '127.0.0.1'"
        );
    });
});
