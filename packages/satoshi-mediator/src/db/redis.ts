import { Redis } from 'ioredis'
import AbstractDB from "./abstract-db.js";

export default class JsonRedis<State extends object> extends AbstractDB<State> {
    private readonly url: string;
    private readonly dbKey: string;
    private redis?: Redis;

    constructor(registry: string, defaultDb: () => State) {
        super(defaultDb);
        this.url = process.env.KC_REDIS_URL || 'redis://localhost:6379';
        this.dbKey = `sat-mediator/${registry}`;
    }

    async connect(): Promise<void> {
        this.redis = new Redis(this.url);
    }

    async disconnect(): Promise<void> {
        if (this.redis) {
            this.redis.disconnect();
            this.redis = undefined;
        }
    }

    async saveDb(data: State): Promise<boolean> {
        if (!this.redis) {
            throw new Error('Redis client not connected. Call connect() first.');
        }
        await this.redis.set(this.dbKey, JSON.stringify(data));
        return true;
    }

    async loadDb(): Promise<State | null> {
        if (!this.redis) {
            throw new Error('Redis client not connected. Call connect() first.');
        }
        const data = await this.redis.get(this.dbKey);

        if (!data) {
            return null;
        }

        return JSON.parse(data) as State;
    }
}
