export default abstract class AbstractDB<State> {
    constructor(private readonly defaultDb: () => State) {}

    private lock: Promise<void> = Promise.resolve();
    private stopPromise: Promise<void> | null = null;

    abstract loadDb(): Promise<State | null>;
    abstract saveDb(db: State): Promise<boolean>;

    async updateDb(mutator: (db: State) => void | Promise<void>): Promise<void> {
        if (this.stopPromise) {
            throw new Error('Database is stopping');
        }

        const run = async () => {
            const db = (await this.loadDb()) ?? this.defaultDb();
            await mutator(db);
            await this.saveDb(db);
        };
        const chained = this.lock.then(run, run);
        this.lock = chained.catch(() => {});
        return chained;
    }

    stop(): Promise<void> {
        if (!this.stopPromise) {
            this.stopPromise = this.lock.then(() => this.disconnect());
            this.lock = this.stopPromise.catch(() => {});
        }

        return this.stopPromise;
    }

    protected async disconnect(): Promise<void> { }

}
