import fs from 'fs';
import AbstractDB from "./abstract-db.js";

export default class JsonFile<State extends object> extends AbstractDB<State> {
    private readonly dataFolder: string;
    private readonly fileName: string;

    constructor(registry: string, defaultDb: () => State, dataFolder = 'data') {
        super(defaultDb);
        this.dataFolder = dataFolder;
        this.fileName = `${dataFolder}/${registry}-mediator.json`;
    }

    async saveDb(data: State): Promise<boolean> {
        if (!fs.existsSync(this.dataFolder)) {
            fs.mkdirSync(this.dataFolder, { recursive: true });
        }

        const tmp = this.fileName + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 4));
        fs.renameSync(tmp, this.fileName);
        return true;
    }

    async loadDb(): Promise<State | null> {
        if (!fs.existsSync(this.fileName)) {
            return null;
        }

        const data = fs.readFileSync(this.fileName, 'utf8');
        return JSON.parse(data) as State;
    }
}
