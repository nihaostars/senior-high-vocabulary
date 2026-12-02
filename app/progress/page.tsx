"use client";

import { useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import {
  db,
  ensureDb,
  clearLevelRecords,
  exportProgress,
  importProgress,
  todayStr,
  type WordRecord,
  type WordStatus,
} from "@/lib/db";
import { getWords, getWordMap, type Word } from "@/lib/words";
import { playAudio } from "@/lib/speech";
import { useLevel } from "@/components/useLevel";
import { ChevronDown, ChevronUp, Download, Upload } from "lucide-react";

type ExportType = "en" | "zh" | "both";

const EXPORT_LABELS: Record<ExportType, { title: string; left: string; right: string }> = {
  en: { title: "纯英文", left: "英文单词", right: "中文释义（默写）" },
  zh: { title: "纯中文", left: "中文释义", right: "英文单词（默写）" },
  both: { title: "中英对照", left: "英文单词", right: "中文释义" },
};

function escapeHtml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br/>");
}

/** 将一个批次的单词导出为 Word 表格（.doc），type 决定三列内容组合 */
function downloadWord(words: Word[], type: ExportType, batchIndex: number) {
  const cfg = EXPORT_LABELS[type];
  const rows = words
    .map((w) => {
      const left = type === "zh" ? w.meaning : w.word;
      const right = type === "both" ? w.meaning : "";
      return `<tr><td>${escapeHtml(left)}</td><td>${escapeHtml(right)}</td></tr>`;
    })
    .join("\n");

  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />
<title>${cfg.title}</title>
<style>
@page { size: A4; margin: 2cm; }
body { font-family: "Times New Roman", SimSun, serif; }
h1 { font-size: 20px; text-align: center; margin-bottom: 16px; }
table { width: 100%; border-collapse: collapse; text-align: center; }
td { border: 1px solid black; padding: 10px; font-size: 16px; }
td.head { background: #f2f2f2; font-weight: bold; }
</style>
</head>
<body>
<h1>第 ${batchIndex} 次学习 · ${cfg.title}默写表</h1>
<table>
<tr><td class="head">${cfg.left}</td><td class="head">${cfg.right}</td></tr>
${rows}
</table>
</body>
</html>`;

  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const blob = new Blob(["\ufeff", html], {
    type: "application/msword;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${cfg.title}_第${batchIndex}次学习_${date}.doc`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

interface BatchGroup {
  batchId: number; // 0 表示历史学习（老数据无批次）
  records: WordRecord[];
  mastered: number;
}

/** 状态徽标 */
function StatusBadge({ status, reviewCount }: { status: WordStatus; reviewCount: number }) {
  let text = "待学习";
  let cls = "bg-slate-200 text-slate-600";
  if (status === "mastered") {
    text = "已掌握";
    cls = "bg-emerald-100 text-emerald-700";
  } else if (status === "forgotten") {
    text = "未记住";
    cls = "bg-red-100 text-red-600";
  } else if (status === "learning" && reviewCount === 0) {
    text = "刚学完";
    cls = "bg-amber-100 text-amber-700";
  } else if (status === "learning" && reviewCount > 0) {
    text = "复习中";
    cls = "bg-blue-100 text-blue-700";
  }
  return (
    <span className={`shrink-0 rounded-full px-3 py-1 text-sm font-bold ${cls}`}>
      {text}
    </span>
  );
}

function WordRow({ record, level }: { record: WordRecord; level: "senior" | "junior" }) {
  const word: Word | undefined = getWordMap(level).get(record.id);
  if (!word) return null;
  return (
    <div className="flex items-center gap-4 rounded-lg bg-slate-50 px-4 py-3">
      <button
        onClick={() => playAudio(word.word)}
        className="min-w-0 flex-1 text-left"
        title="点击发音"
      >
        <span className="text-xl font-bold text-slate-800">{word.word}</span>
        <span className="ml-3 text-base text-slate-500">
          {word.pos} {word.meaning}
        </span>
      </button>
      <StatusBadge status={record.status} reviewCount={record.reviewCount} />
    </div>
  );
}

export default function ProgressPage() {
  const { level } = useLevel();
  const [openBatch, setOpenBatch] = useState<number | null>(null);

  // 实时读取当前词库的 IndexedDB，聚合看板数据 + 按 batchId 分组
  const data = useLiveQuery(
    async () => {
      await ensureDb();
      const records = await db.records.where("level").equals(level).toArray();
      const today = todayStr();
      const stats = {
        total: getWords(level).length, // 总词数（目标）
        learned: records.length, // 累计已学
        todayLearned: records.filter((r) => r.learnedDate === today).length, // 今日已学
        needReview: records.filter(
          (r) => r.status === "learning" || r.status === "forgotten"
        ).length, // 需复习
      };
      const map = new Map<number, WordRecord[]>();
      for (const r of records) {
        const key = r.batchId ?? 0;
        if (!map.has(key)) map.set(key, []);
        map.get(key)!.push(r);
      }
      const list: BatchGroup[] = [...map.entries()].map(([batchId, recs]) => ({
        batchId,
        records: recs,
        mastered: recs.filter((r) => r.status === "mastered").length,
      }));
      // 批次按时间倒序（最新的最前），历史学习（0）永远垫底
      list.sort((a, b) => b.batchId - a.batchId);
      return { stats, groups: list };
    },
    [level]
  );

  const handleReset = async () => {
    if (!window.confirm("确定要清空当前词库的学习记录吗？此操作不可恢复。")) return;
    await clearLevelRecords(level);
    setOpenBatch(null);
  };

  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  // 导出全部进度为 JSON 备份文件
  const handleExport = async () => {
    const backup = await exportProgress();
    if (backup.records.length === 0) {
      window.alert("还没有任何学习记录可以导出");
      return;
    }
    const blob = new Blob([JSON.stringify(backup, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `单词学习进度_${todayStr()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // 导入 JSON 备份：可选合并或覆盖
  const handleImportFile = async (file: File) => {
    setImporting(true);
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const count = Array.isArray(json?.records) ? json.records.length : 0;
      if (count === 0) throw new Error("备份文件里没有可导入的学习记录");
      const merge = window.confirm(
        `备份包含 ${count} 条记录。\n\n点击「确定」= 合并（保留现有记录，同名单词以备份为准）\n点击「取消」= 覆盖（先清空全部记录再导入）`
      );
      const n = await importProgress(json, merge ? "merge" : "replace");
      window.alert(`导入成功，共 ${n} 条学习记录`);
      setOpenBatch(null);
    } catch (e) {
      window.alert(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const groups = data?.groups;
  const wordMap = useMemo(() => getWordMap(level), [level]);

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6 py-6">
      <h1 className="text-3xl font-bold">学习进度</h1>

      {/* 顶部数据看板 */}
      <div className="flex flex-col gap-4 rounded-2xl bg-white p-6 shadow">
        <div className="text-center">
          <p className="text-5xl font-extrabold text-slate-800">
            {data?.stats.total ?? "…"}
            <span className="ml-1 text-lg font-normal text-slate-400">词</span>
          </p>
          <p className="mt-1 text-base text-slate-500">总词数（目标）</p>
        </div>
        <div className="grid grid-cols-3 gap-3 border-t border-slate-100 pt-4 text-center">
          <div>
            <p className="text-3xl font-extrabold text-blue-600">
              {data?.stats.learned ?? "…"}
            </p>
            <p className="mt-1 text-sm text-slate-500">累计已学</p>
          </div>
          <div>
            <p className="text-3xl font-extrabold text-emerald-600">
              {data?.stats.todayLearned ?? "…"}
            </p>
            <p className="mt-1 text-sm text-slate-500">今日已学</p>
          </div>
          <div>
            <p className="text-3xl font-extrabold text-amber-500">
              {data?.stats.needReview ?? "…"}
            </p>
            <p className="mt-1 text-sm text-slate-500">需复习</p>
          </div>
        </div>
      </div>

      <h2 className="text-xl font-bold text-slate-700">详细学习档案</h2>

      {groups === undefined && (
        <p className="py-16 text-center text-xl text-slate-400">加载中…</p>
      )}

      {groups?.length === 0 && (
        <p className="py-16 text-center text-xl text-slate-400">
          还没有学习记录，先去学前检测吧
        </p>
      )}

      {groups?.map((g, i) => {
        const isOpen = openBatch === g.batchId;
        const isHistory = g.batchId === 0;
        // 列表已按 batchId 降序，第 1 条即最近一次学习
        const title = isHistory
          ? "历史学习"
          : `第 ${i + 1} 次学习${i === 0 ? "（最近）" : ""}`;
        const dateText = isHistory
          ? ""
          : new Date(g.batchId).toLocaleDateString("zh-CN");
        return (
          <div key={g.batchId} className="overflow-hidden rounded-2xl bg-white shadow">
            <button
              onClick={() => setOpenBatch(isOpen ? null : g.batchId)}
              className="flex w-full items-center gap-3 px-5 py-4 text-left hover:bg-slate-50"
            >
              <div className="min-w-0 flex-1">
                <p className="text-xl font-bold text-slate-800">{title}</p>
                <p className="mt-1 text-base text-slate-500">
                  本组共 {g.records.length} 词，已掌握 {g.mastered} 词
                  {dateText && ` ｜ ${dateText}`}
                </p>
              </div>
              {isOpen ? (
                <ChevronUp className="h-6 w-6 shrink-0 text-slate-400" />
              ) : (
                <ChevronDown className="h-6 w-6 shrink-0 text-slate-400" />
              )}
            </button>
            {isOpen && (
              <div className="flex flex-col gap-2 border-t border-slate-100 p-4">
                {g.records.map((r) => (
                  <WordRow key={r.id} record={r} level={level} />
                ))}

                {/* 导出该批次的默写表 */}
                <div className="mt-2 flex flex-wrap gap-2 border-t border-slate-100 pt-3">
                  {(["en", "zh", "both"] as const).map((t) => (
                    <button
                      key={t}
                      onClick={() => {
                        const ws = g.records
                          .map((r) => wordMap.get(r.id))
                          .filter((w): w is Word => Boolean(w));
                        downloadWord(ws, t, i + 1);
                      }}
                      className="flex items-center gap-1 rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-base font-bold text-slate-600 hover:bg-slate-100"
                    >
                      <Download className="h-4 w-4" />
                      导出{EXPORT_LABELS[t].title}表
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })}

      {/* 进度备份：导出 / 导入 */}
      <div className="rounded-2xl bg-white p-5 shadow">
        <h2 className="text-xl font-bold text-slate-700">进度备份</h2>
        <p className="mt-1 text-base text-slate-500">
          学习记录只存在当前浏览器里。换电脑、换浏览器或迁移到线上网站时，先导出再在新环境导入即可。
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            onClick={handleExport}
            className="flex items-center gap-2 rounded-xl border-2 border-teal-500 bg-white px-5 py-3 text-lg font-bold text-teal-600 hover:bg-teal-50"
          >
            <Download className="h-5 w-5" />
            导出进度
          </button>
          <button
            onClick={() => fileRef.current?.click()}
            disabled={importing}
            className="flex items-center gap-2 rounded-xl bg-teal-600 px-5 py-3 text-lg font-bold text-white hover:bg-teal-700 disabled:opacity-60"
          >
            <Upload className="h-5 w-5" />
            {importing ? "导入中…" : "导入进度"}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleImportFile(f);
            }}
          />
        </div>
      </div>

      {/* 重置数据（仅当前词库，不影响另一个词库） */}
      <button
        onClick={handleReset}
        className="mt-4 rounded-2xl bg-red-500 py-3 text-xl font-bold text-white hover:bg-red-600"
      >
        清空当前词库学习记录
      </button>
    </div>
  );
}
