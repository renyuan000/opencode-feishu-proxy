import { join } from "node:path";
import { readJsonFile, writeJsonAtomic } from "./util.js";
export class ApprovalStore {
    dir;
    sqlite;
    constructor(dir, sqlite) {
        this.dir = dir;
        this.sqlite = sqlite;
    }
    path(taskId) {
        return join(this.dir, "approvals", `${taskId}.json`);
    }
    async readFileRecords(taskId) {
        const data = await readJsonFile(this.path(taskId), {
            version: 1,
            records: [],
        });
        return data.records ?? [];
    }
    async writeFileRecords(taskId, records) {
        await writeJsonAtomic(this.path(taskId), {
            version: 1,
            records,
        });
    }
    async list(taskId) {
        if (!this.sqlite)
            return this.readFileRecords(taskId);
        const records = this.sqlite.listApprovals(taskId);
        if (records.length > 0)
            return records;
        const legacy = await this.readFileRecords(taskId);
        if (legacy.length > 0) {
            for (const record of legacy)
                this.sqlite.appendApproval(record);
            return legacy;
        }
        return [];
    }
    async latest(taskId, kind) {
        const records = await this.list(taskId);
        for (let index = records.length - 1; index >= 0; index--) {
            const record = records[index];
            if (record && record.kind === kind)
                return record;
        }
        return undefined;
    }
    async append(record) {
        if (this.sqlite) {
            this.sqlite.appendApproval(record);
            await this.writeFileRecords(record.taskId, this.sqlite.listApprovals(record.taskId));
            return;
        }
        const records = await this.readFileRecords(record.taskId);
        records.push(record);
        await this.writeFileRecords(record.taskId, records);
    }
    async replaceLatest(record) {
        if (this.sqlite) {
            this.sqlite.replaceLatestApproval(record);
            await this.writeFileRecords(record.taskId, this.sqlite.listApprovals(record.taskId));
            return;
        }
        const records = await this.list(record.taskId);
        for (let index = records.length - 1; index >= 0; index--) {
            const existing = records[index];
            if (existing && existing.kind === record.kind) {
                records[index] = record;
                await this.writeFileRecords(record.taskId, records);
                return;
            }
        }
        records.push(record);
        await this.writeFileRecords(record.taskId, records);
    }
}
//# sourceMappingURL=approval-store.js.map