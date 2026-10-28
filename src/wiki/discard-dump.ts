/**
 * Patchouli Knowledge — 丢弃轮次留证（Discard Dump）
 *
 * 存在理由：`discardReason` / `qualityScore` 是**模型自评**，落盘前无法复核。
 * 只留一行日志时，「这轮讨论确实没料」与「判据过严误杀」在事后完全不可区分——
 * 这正是「跑了一整天却零沉淀」无法归因的根因。本模块把被丢弃轮次的消息全集
 * 连同判定依据一起落到 `.patchouli/discards/<date>-<sessionId>.json`。
 *
 * 与 llmwiki 真理源的分工：`raw/sessions/` 按 llmwiki 契约只收编已成词条的轮次；
 * 丢弃轮次属于插件私有排障证据，因此落在 `.patchouli/` 下，**允许轮转删除**。
 *
 * 三种丢弃来源（`kind`）：
 *  - `MODEL`   —— 模型明确判定不值得沉淀，带 `discardReason` + `qualityScore`；
 *  - `FLOOR`   —— 未调用模型，缓冲条数低于 `minDiscussionMessages`（L-01 冷群保护）；
 *  - `FAILURE` —— 运行时失败（模型 / 网络 / 输出不可解析），与「判定为噪声」严格区分。
 */

import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import * as nodePath from 'node:path';

import type { DiscardReason, DiscussionSession } from '../types';
import { formatDate, toRawSessionDocument } from './engine';
import type { RawSessionDocument } from './engine';

/** 留证文件的默认保留个数（超出按写入时间滚动删除，最旧的先删）。 */
export const DISCARD_DUMP_LIMIT = 40;

/** 丢弃来源枚举。 */
export type DiscardKind = 'MODEL' | 'FLOOR' | 'FAILURE';

/** 一轮讨论被丢弃的判定依据。 */
export interface DiscardVerdict {
  kind: DiscardKind;
  /** 仅 `MODEL` 有值：模型给出的结构化归因。 */
  discardReason?: DiscardReason | null;
  /** 模型自评知识密度（`FLOOR` 时无值，不调用模型）。 */
  qualityScore?: number;
  /** 仅 `FAILURE` 有值：人类可读的失败说明。 */
  failureReason?: string;
  /** 仅 `FLOOR` 有值：本轮生效的沉淀条数下限。 */
  minDiscussionMessages?: number;
}

/** 留证文档：与 `raw/sessions/*.json` 同构，外加 `verdict` 段落。 */
export interface DiscardDumpDocument extends RawSessionDocument {
  verdict: DiscardVerdict & { recordedAt: number };
}

export interface SaveDiscardDumpOptions {
  /** `.patchouli/discards/` 绝对路径。 */
  dir: string;
  session: DiscussionSession;
  verdict: DiscardVerdict;
  /** 可注入时钟（默认 `Date.now`），用于 `recordedAt` 与文件名日期。 */
  now?: () => number;
  /** 保留上限，默认 `DISCARD_DUMP_LIMIT`。 */
  limit?: number;
}

export interface SaveDiscardDumpResult {
  /** 本次写入的绝对路径。 */
  path: string;
  /** 因超出保留上限而被删除的绝对路径（旧的在前）。 */
  pruned: string[];
}

/** 推导留证文件名（不含扩展名）：`<YYYY-MM-DD>-<sessionId>`。 */
export function discardDumpName(session: DiscussionSession, nowMs: number): string {
  const at = Number.isFinite(session.startTime) && session.startTime > 0 ? session.startTime : nowMs;
  const stamp = formatDate(new Date(at));
  const id = String(session.sessionId ?? '').trim() || 'session';
  return `${stamp}-${id}`;
}

/**
 * 写入一份丢弃留证并按上限轮转。永不覆写同日同 id 的文件之外的内容——
 * 文件名含 UUID，冲突实际不存在；重复写同名文件会整体替换，属幂等语义。
 */
export async function saveDiscardDump(options: SaveDiscardDumpOptions): Promise<SaveDiscardDumpResult> {
  const { dir, session, verdict } = options;
  const now = options.now ?? Date.now;
  const limit = Math.max(1, Math.floor(options.limit ?? DISCARD_DUMP_LIMIT));
  const recordedAt = now();
  const name = discardDumpName(session, recordedAt);
  const document: DiscardDumpDocument = {
    ...toRawSessionDocument(session, name),
    verdict: { ...verdict, recordedAt },
  };
  await fs.mkdir(dir, { recursive: true });
  const path = nodePath.join(dir, `${name}.json`);
  await fs.writeFile(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const pruned = await pruneDiscardDumps(dir, limit);
  return { path, pruned };
}

/** 读取一份留证（测试与排障用；解析失败抛错）。 */
export async function readDiscardDump(path: string): Promise<DiscardDumpDocument> {
  const text = await fs.readFile(path, 'utf8');
  return JSON.parse(text) as DiscardDumpDocument;
}

/** 列出留证文件的绝对路径，按写入时间升序（最旧在前）。 */
export async function listDiscardDumps(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissingDirError(error)) return [];
    throw error;
  }
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map(async (entry) => {
        const path = nodePath.join(dir, entry.name);
        const stat = await fs.stat(path);
        return { path, mtime: stat.mtimeMs };
      }),
  );
  return files.sort((a, b) => a.mtime - b.mtime).map((item) => item.path);
}

/** 按保留上限滚动删除最旧的留证，返回被删除的路径列表。 */
export async function pruneDiscardDumps(dir: string, limit = DISCARD_DUMP_LIMIT): Promise<string[]> {
  const kept = Math.max(1, Math.floor(limit));
  const files = await listDiscardDumps(dir);
  const overflow = files.slice(0, Math.max(0, files.length - kept));
  const pruned: string[] = [];
  for (const path of overflow) {
    try {
      await fs.unlink(path);
      pruned.push(path);
    } catch (error) {
      if (!isMissingDirError(error)) throw error;
    }
  }
  return pruned;
}

function isMissingDirError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = error.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
