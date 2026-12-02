import { MongoClient, Db, Collection } from 'mongodb';
import AbstractDB from "./abstract-db.js";

export default class JsonMongo<State extends object> extends AbstractDB<State> {
    private client: MongoClient;
    private readonly dbName: string;
    private readonly collectionName: string;
    private db?: Db;
    private collection?: Collection;

    constructor(registry: string, defaultDb: () => State) {
        super(defaultDb);
        const url = process.env.KC_MONGODB_URL || 'mongodb://localhost:27017';
        this.client = new MongoClient(url);
        this.dbName = 'sat-mediator';
        this.collectionName = registry;
    }

    async connect(): Promise<void> {
        await this.client.connect();
        this.db = this.client.db(this.dbName);
        this.collection = this.db.collection(this.collectionName);
    }

    async disconnect(): Promise<void> {
        await this.client.close();
        this.collection = undefined;
        this.db = undefined;
    }

    async saveDb(data: State): Promise<boolean> {
        if (!this.collection) {
            throw new Error('Not connected to MongoDB. Call connect() first.')
        }
        await this.collection.replaceOne({}, data, { upsert: true });
        return true;
    }

    async loadDb(): Promise<State | null> {
        if (!this.collection) {
            throw new Error('Not connected to MongoDB. Call connect() first.')
        }
        const db = await this.collection.findOne({});
        return db as State | null;
    }
}
