/**
 * 词条卡片的对外序号。
 *
 * 与词条 id 无关的独立自然数序列（1, 2, 3…），只在**首次渲染**该词条时分配一次，
 * 之后重复出图沿用同一个号——同一个词条在不同时间发到群里是同一张卡。
 *
 * 落盘一份 `<patchouliDir>/card-seq.json`：`{ next, map }`。进程重启后继续接着数，
 * 不会因为重启把编号重置成 1。读写都串行化，避免并发渲染时互相覆盖。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

interface SequenceFile {
  /** 下一个可分配的自然数（从 1 开始）。 */
  next: number;
  /** 词条 id → 已分配序号。 */
  map: Record<string, number>;
}

export interface CardSequenceOptions {
  /** 序号文件路径；空串表示只做内存计数（测试 / 无盘场景）。 */
  file: string;
}

/** 读取或初始化序号文件；损坏时从 1 重新开始，绝不抛。 */
async function readSequence(file: string): Promise<SequenceFile> {
  if (file === '') return { next: 1, map: {} };
  try {
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof raw !== 'object' || raw === null) return { next: 1, map: {} };
    const record = raw as Partial<SequenceFile>;
    const next = typeof record.next === 'number' && Number.isFinite(record.next) && record.next >= 1
      ? Math.floor(record.next)
      : 1;
    const map: Record<string, number> = {};
    if (typeof record.map === 'object' && record.map !== null) {
      for (const [key, value] of Object.entries(record.map)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 1) map[key] = Math.floor(value);
      }
    }
    return { next, map };
  } catch {
    return { next: 1, map: {} };
  }
}

/** 原子落盘（先写临时文件再改名）。 */
async function writeSequence(file: string, state: SequenceFile): Promise<void> {
  if (file === '') return;
  const temp = `${file}.tmp`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temp, JSON.stringify(state), 'utf8');
    await rename(temp, file);
  } catch {
    // 落盘失败只影响跨重启连续性，内存里的序号仍然有效。
  }
}

export class CardSequence {
  private readonly file: string;
  private loaded: Promise<SequenceFile> | undefined;
  /** 串行化：所有分配排队执行，避免读-改-写互相覆盖。 */
  private chain: Promise<unknown> = Promise.resolve();

  public constructor(options: CardSequenceOptions) {
    this.file = options.file;
  }

  /** 读取当前映射（不分配）；文件不存在时返回空表。 */
  public async snapshot(): Promise<Readonly<Record<string, number>>> {
    return { ...(await this.load()).map };
  }

  /**
   * 取该词条的序号；首次出现时分配下一个自然数并落盘。
   *
   * 同一个 id 并发调用只会拿到同一个号。
   */
  public async allocate(entryId: string): Promise<number> {
    const run = async (): Promise<number> => {
      const state = await this.load();
      const existing = state.map[entryId];
      if (existing !== undefined) return existing;
      const assigned = state.next;
      state.next = assigned + 1;
      state.map[entryId] = assigned;
      await writeSequence(this.file, state);
      return assigned;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<SequenceFile> {
    this.loaded ??= readSequence(this.file);
    return this.loaded;
  }
}

/** 词条序号文件的默认路径（相对 `.patchouli/`）。 */
export const CARD_SEQ_FILE_NAME = 'card-seq.json';

/** 由插件私有目录推出序号文件路径（纯路径运算）。 */
export function cardSequencePath(patchouliDir: string): string {
  return join(patchouliDir, CARD_SEQ_FILE_NAME);
}
