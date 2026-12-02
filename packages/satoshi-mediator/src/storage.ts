import JsonFile from './db/jsonfile.js';
import JsonMongo from './db/mongo.js';
import JsonPostgres from './db/postgres.js';
import JsonRedis from './db/redis.js';
import JsonSQLite from './db/sqlite.js';

export { JsonFile };

export async function createPersister<State extends object>(
    backend: string, registry: string, mediator: string, initialDb: () => State,
) {
    let db;
    switch (backend) {
    case 'mongodb': db = new JsonMongo(registry, initialDb); break;
    case 'postgres': db = new JsonPostgres(registry, initialDb, mediator); break;
    case 'redis': db = new JsonRedis(registry, initialDb); break;
    case 'sqlite': db = new JsonSQLite(registry, initialDb); break;
    default: return new JsonFile(registry, initialDb);
    }

    try {
        await db.connect();
        return db;
    } catch (error) {
        await db.stop().catch(() => {});
        throw error;
    }
}
