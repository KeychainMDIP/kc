import { BlockList, isIP } from 'node:net';

export function normalizeIp(ip: string): string {
    const withoutZone = ip.split('%')[0];

    if (withoutZone === '::1') {
        return '127.0.0.1';
    }

    if (withoutZone.startsWith('::ffff:')) {
        return withoutZone.slice(7);
    }

    return withoutZone;
}

export function detectIpFamily(ip: string): 'ipv4' | 'ipv6' | null {
    const version = isIP(ip);

    if (version === 4) {
        return 'ipv4';
    }

    if (version === 6) {
        return 'ipv6';
    }

    return null;
}

export function createWhitelistBlockList(whitelist: string[], log: { warn(message: string): void }): BlockList {
    const blockList = new BlockList();

    for (const entry of whitelist) {
        const [rawAddress, rawPrefixLength] = entry.split('/');
        const address = normalizeIp(rawAddress);
        const family = detectIpFamily(address);

        if (!family) {
            log.warn(`Ignoring invalid rate limit whitelist entry: '${entry}'`);
            continue;
        }

        if (rawPrefixLength !== undefined) {
            const prefixLength = Number.parseInt(rawPrefixLength, 10);

            if (!Number.isInteger(prefixLength)) {
                log.warn(`Ignoring invalid rate limit CIDR entry: '${entry}'`);
                continue;
            }

            try {
                blockList.addSubnet(address, prefixLength, family);
            }
            catch {
                log.warn(`Ignoring invalid rate limit CIDR entry: '${entry}'`);
            }
            continue;
        }

        try {
            blockList.addAddress(address, family);
        }
        catch {
            log.warn(`Ignoring invalid rate limit whitelist entry: '${entry}'`);
        }
    }

    return blockList;
}

export function isRateLimitWhitelistedRequest(req: { ip?: string; socket: { remoteAddress?: string } }, whitelistBlockList: BlockList): boolean {
    const candidates = [req.ip, req.socket.remoteAddress]
        .filter((ip): ip is string => typeof ip === 'string' && ip.length > 0);

    for (const candidate of candidates) {
        const normalizedIp = normalizeIp(candidate);
        const family = detectIpFamily(normalizedIp);

        if (family && whitelistBlockList.check(normalizedIp, family)) {
            return true;
        }
    }

    return false;
}
