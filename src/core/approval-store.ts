import { join } from "node:path";
import type { ApprovalKind, ApprovalRecord } from "./types.js";
import { readJsonFile, writeJsonAtomic } from "./util.js";

interface ApprovalFile {
  version: 1;
  records: ApprovalRecord[];
}

export interface ApprovalSqlite {
  listApprovals(taskId: string): ApprovalRecord[];
  appendApproval(record: ApprovalRecord): void;
  replaceLatestApproval(record: ApprovalRecord): void;
}

export class ApprovalStore {
  constructor(
    private readonly dir: string,
    private readonly sqlite?: ApprovalSqlite,
  ) {}

  private path(taskId: string): string {
    return join(this.dir, "approvals", `${taskId}.json`);
  }

  private async readFileRecords(taskId: string): Promise<ApprovalRecord[]> {
    const data = await readJsonFile<ApprovalFile>(this.path(taskId), {
      version: 1,
      records: [],
    });
    return data.records ?? [];
  }

  private async writeFileRecords(taskId: string, records: ApprovalRecord[]): Promise<void> {
    await writeJsonAtomic(this.path(taskId), {
      version: 1,
      records,
    } satisfies ApprovalFile);
  }

  async list(taskId: string): Promise<ApprovalRecord[]> {
    if (!this.sqlite) return this.readFileRecords(taskId);
    const records = this.sqlite.listApprovals(taskId);
    if (records.length > 0) return records;
    const legacy = await this.readFileRecords(taskId);
    if (legacy.length > 0) {
      for (const record of legacy) this.sqlite.appendApproval(record);
      return legacy;
    }
    return [];
  }

  async latest(taskId: string, kind: ApprovalKind): Promise<ApprovalRecord | undefined> {
    const records = await this.list(taskId);
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index];
      if (record && record.kind === kind) return record;
    }
    return undefined;
  }

  async append(record: ApprovalRecord): Promise<void> {
    if (this.sqlite) {
      this.sqlite.appendApproval(record);
      await this.writeFileRecords(record.taskId, this.sqlite.listApprovals(record.taskId));
      return;
    }
    const records = await this.readFileRecords(record.taskId);
    records.push(record);
    await this.writeFileRecords(record.taskId, records);
  }

  async replaceLatest(record: ApprovalRecord): Promise<void> {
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
