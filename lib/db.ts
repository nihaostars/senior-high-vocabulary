import Dexie, { type Table } from "dexie";
import type { Level } from "@/lib/level";

export type WordStatus =
  | "pending_learn"
  | "learning"
  | "mastered"
  | "forgotten";

export interface WordRecord {
  id: string; // 对应词库 JSON 中的 id
  level: Level; // 词库级别：senior / junior，与 id 共同构成复合主键，防止同词跨词库冲突
  status: WordStatus;
  learnedDate: string; // 学习该词的日期，格式 YYYY-MM-DD
  reviewCount: number; // 复习次数，复习正确 +1，>=3 视为掌握
  batchId?: number; // 学习批次（每组一个，时间戳）；老数据缺省视为最旧批次
  updatedAt: number;
  // 旧版字段（不再写入，保留仅为兼容读取）
  box?: number;
  nextReview?: number;
}

type RecordKey = string;

class WordDatabase extends Dexie {
  records!: Table<WordRecord, RecordKey>;

  constructor() {
    super("word-learning");
    this.version(1).stores({
      records: "id, status, nextReview",
    });
    // v2：5 天周期滚动复习结构
    this.version(2)
      .stores({
        records: "id, status, learnedDate",
      })
      .upgrade(async (tx) => {
        await tx
          .table("records")
          .toCollection()
          .modify((rec: Record<string, unknown>) => {
            if (rec.status === "unknown") rec.status = "learning";
            rec.learnedDate = (rec.learnedDate as string) ?? todayStr();
            rec.reviewCount = (rec.reviewCount as number) ?? 0;
          });
      });
    // v3：双词库隔离——新增 level 字段与索引（主键仍为 id，初高中 id 前缀不同不会冲突）
    this.version(3)
      .stores({
        records: "id, level, status, learnedDate, batchId, [level+status]",
      })
      .upgrade(async (tx) => {
        await tx
          .table("records")
          .toCollection()
          .modify((rec: Record<string, unknown>) => {
            rec.level = rec.level ?? "senior";
          });
      });
  }
}

export const db = new WordDatabase();

let dbOpenPromise: Promise<void> | null = null;

/**
 * 打开数据库。历史版本曾错误地把主键改成复合键（IndexedDB 不支持改主键），
 * 遇到这种不兼容的旧库时删除重建，避免页面卡死或报错。
 */
export async function ensureDb(): Promise<void> {
  if (typeof window === "undefined") return;
  if (!dbOpenPromise) {
    dbOpenPromise = (async () => {
      try {
        await db.open();
      } catch (e) {
        const name = (e as { name?: string })?.name;
        if (name === "UpgradeError" || name === "VersionError") {
          console.warn("[db] 旧数据库结构不兼容，正在重建…");
          await Dexie.delete("word-learning");
          await db.open();
        } else {
          throw e;
        }
      }
    })();
  }
  return dbOpenPromise;
}

// 其他标签页占用旧连接导致升级被阻塞时，数据库会一直挂起，这里显式提示
db.on("blocked", () => {
  console.warn("[db] IndexedDB 被其他标签页占用，请关闭其他页面后刷新");
});

export const DAY_MS = 24 * 60 * 60 * 1000;

/** 旧版 Leitner 间隔常量，/progress 页面仍在使用 */
export const BOX_INTERVALS: Record<number, number> = {
  1: 1,
  2: 2,
  3: 4,
  4: 7,
  5: 15,
};

/** 今天的日期字符串 YYYY-MM-DD（本地时区） */
export function todayStr(): string {
  const d = new Date();
  const m = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

async function getOrNew(id: string, level: Level): Promise<WordRecord> {
  await ensureDb();
  const existing = await db.records.get(id);
  return (
    existing ?? {
      id,
      level,
      status: "learning",
      learnedDate: todayStr(),
      reviewCount: 0,
      updatedAt: Date.now(),
    }
  );
}

/** 标记为待学习（学前检测打叉，进入 /learn 学习队列）；同一次检测共用一个 batchId */
export async function markPendingLearn(id: string, level: Level, batchId?: number) {
  const rec = await getOrNew(id, level);
  rec.status = "pending_learn";
  rec.learnedDate = todayStr();
  rec.reviewCount = 0;
  if (batchId !== undefined) rec.batchId = batchId;
  rec.updatedAt = Date.now();
  await db.records.put(rec);
}

/** 标记为学习中（课前检测打叉 / 宝盒红色箭头） */
export async function markUnknown(id: string, level: Level) {
  const rec = await getOrNew(id, level);
  rec.status = "learning";
  rec.learnedDate = todayStr();
  rec.reviewCount = 0;
  rec.updatedAt = Date.now();
  await db.records.put(rec);
}

/** 标记为刚学完、待复习（宝盒绿色箭头） */
export async function markLearning(id: string, level: Level) {
  const rec = await getOrNew(id, level);
  rec.status = "learning";
  rec.learnedDate = todayStr();
  rec.reviewCount = 0;
  rec.updatedAt = Date.now();
  await db.records.put(rec);
}

/** 标记为已掌握（宝盒绿色箭头 / 学前检测打勾） */
export async function markMastered(id: string, level: Level, batchId?: number) {
  const rec = await getOrNew(id, level);
  rec.status = "mastered";
  if (batchId !== undefined) rec.batchId = batchId;
  rec.updatedAt = Date.now();
  await db.records.put(rec);
}

/** 复习认识：reviewCount + 1，达到 3 次则掌握 */
export async function reviewKnow(id: string, level: Level) {
  const rec = await getOrNew(id, level);
  rec.reviewCount += 1;
  if (rec.reviewCount >= 3) {
    rec.status = "mastered";
  }
  rec.updatedAt = Date.now();
  await db.records.put(rec);
}

/** 复习不认识：标记遗忘，reviewCount 重置为 0 */
export async function reviewForgot(id: string, level: Level) {
  const rec = await getOrNew(id, level);
  rec.status = "forgotten";
  rec.reviewCount = 0;
  rec.updatedAt = Date.now();
  await db.records.put(rec);
}

/**
 * 生成复习池（滑动窗口）：取当前词库中最近 5 个学习批次
 * （batchId 从大到小前 5 个）里 status 为 learning 或 forgotten 的单词 id。
 * 无 batchId 的老数据按最旧批次（0）处理，会被新批次自动挤出。
 */
export async function buildReviewPoolIds(level: Level): Promise<string[]> {
  await ensureDb();
  const records = await db.records.where("level").equals(level).toArray();
  const recentBatches = new Set(
    [...new Set(records.map((r) => r.batchId ?? 0))]
      .sort((a, b) => b - a)
      .slice(0, 5)
  );
  return records
    .filter(
      (r) =>
        recentBatches.has(r.batchId ?? 0) &&
        (r.status === "learning" || r.status === "forgotten")
    )
    .map((r) => r.id);
}

/** 清空当前词库的全部学习记录（不影响另一个词库的进度） */
export async function clearLevelRecords(level: Level) {
  await ensureDb();
  await db.records.where("level").equals(level).delete();
}

// ---------------- 进度备份（导出 / 导入） ----------------

const BACKUP_VERSION = 1;

export interface ProgressBackup {
  version: number;
  exportedAt: string;
  records: WordRecord[];
}

/** 导出全部学习记录（含两个词库），用于换设备 / 迁移到线上网站 */
export async function exportProgress(): Promise<ProgressBackup> {
  await ensureDb();
  const records = await db.records.toArray();
  return { version: BACKUP_VERSION, exportedAt: new Date().toISOString(), records };
}

const VALID_STATUS: WordStatus[] = [
  "pending_learn",
  "learning",
  "mastered",
  "forgotten",
];

/**
 * 导入备份记录。
 * mode: "merge" 合并（同 id 覆盖，保留其余）；"replace" 先清空再写入
 */
export async function importProgress(
  data: unknown,
  mode: "merge" | "replace"
): Promise<number> {
  await ensureDb();
  const backup = data as Partial<ProgressBackup> | null;
  if (!backup || !Array.isArray(backup.records)) {
    throw new Error("备份文件格式不正确");
  }

  const valid: WordRecord[] = [];
  for (const raw of backup.records as unknown as Record<string, unknown>[]) {
    if (!raw || typeof raw.id !== "string" || !raw.id) continue;
    valid.push({
      id: raw.id,
      level: raw.level === "junior" ? "junior" : "senior",
      status: VALID_STATUS.includes(raw.status as WordStatus)
        ? (raw.status as WordStatus)
        : "learning",
      learnedDate:
        typeof raw.learnedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.learnedDate)
          ? raw.learnedDate
          : todayStr(),
      reviewCount:
        typeof raw.reviewCount === "number" && raw.reviewCount >= 0
          ? raw.reviewCount
          : 0,
      batchId: typeof raw.batchId === "number" ? raw.batchId : undefined,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
    });
  }

  if (valid.length === 0) throw new Error("备份文件里没有可导入的学习记录");

  await db.transaction("rw", db.records, async () => {
    if (mode === "replace") await db.records.clear();
    await db.records.bulkPut(valid);
  });
  return valid.length;
}
