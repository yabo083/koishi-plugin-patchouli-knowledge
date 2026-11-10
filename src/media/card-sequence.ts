/**
 * 词条卡片的对外序号（**按群独立计数**）。
 *
 * 每个群一条独立自然数序列（1, 2, 3…），与词条 id 无关；同一个词条只在**首次渲染**
 * 时分配一次，之后重复出图沿用同一个号。
 *
 * 落盘 `<patchouliDir>/card-seq.json`：
 * ```json
 * { "version": 2, "channels": { "<channelId>": { "next": 3, "map": { "<entryId>": 1 } } } }
 * ```
 * 旧版全局文件（`{ next, map }`）在读取时自动迁到 `channels[""]`，已有词条继续沿用原号。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 单个群的序号序列。 */
interface ChannelSequence {
  /** 该群下一个可分配的自然数（从 1 开始）。 */
  next: number;
  /** 该群内「词条 id → 序号」。 */
  map: Record<string, number>;
}

interface SequenceFile {
  version: 2;
  channels: Record<string, ChannelSequence>;
}

export interface CardSequenceOptions {
  /** 序号文件路径；空串表示只做内存计数（测试 / 无盘场景）。 */
  file: string;
}

const EMPTY_FILE: SequenceFile = { version: 2, channels: {} };

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1;
}

function readChannel(raw: unknown): ChannelSequence | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as { next?: unknown; map?: unknown };
  const next = isPositiveInteger(record.next) ? Math.floor(record.next) : 1;
  const map: Record<string, number> = {};
  if (typeof record.map === 'object' && record.map !== null) {
    for (const [key, value] of Object.entries(record.map)) {
      if (isPositiveInteger(value)) map[key] = Math.floor(value);
    }
  }
  return { next, map };
}

/**
 * 解析序号文件；损坏时从空表开始，绝不抛。
 *
 * 兼容旧版全局结构（`{ next, map }`）：整体迁到 `channels[""]`，保证老词条不换号。
 */
function parseSequence(raw: string): SequenceFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { version: 2, channels: {} };
  }
  if (typeof parsed !== 'object' || parsed === null) return { version: 2, channels: {} };

  const record = parsed as { version?: unknown; channels?: unknown; next?: unknown; map?: unknown };
  if (record.version === 2 && typeof record.channels === 'object' && record.channels !== null) {
    const channels: Record<string, ChannelSequence> = {};
    for (const [channelId, value] of Object.entries(record.channels)) {
      const channel = readChannel(value);
      if (channel !== undefined) channels[channelId] = channel;
    }
    return { version: 2, channels };
  }

  // 旧版迁移：不知道原群号，统一放进空 key 桶；分配时先查全部桶，老号因此保持不变。
  const legacy = readChannel(record);
  return legacy === undefined ? { version: 2, channels: {} } : { version: 2, channels: { '': legacy } };
}

/** 读取或初始化序号文件。 */
async function readSequence(file: string): Promise<SequenceFile> {
  if (file === '') return { version: 2, channels: {} };
  try {
    const state = parseSequence(await readFile(file, 'utf8'));
    return state;
  } catch {
    return { ...EMPTY_FILE, channels: {} };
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

  /** 读取当前映射（不分配）；返回「群 → { 词条 → 序号 }」的浅拷贝。 */
  public async snapshot(): Promise<Readonly<Record<string, Readonly<Record<string, number>>>>> {
    const state = await this.load();
    const result: Record<string, Readonly<Record<string, number>>> = {};
    for (const [channelId, channel] of Object.entries(state.channels)) result[channelId] = { ...channel.map };
    return result;
  }

  /** 某群当前的下一个序号（观测用；不存在时返回 1）。 */
  public async nextOf(channelId: string): Promise<number> {
    const state = await this.load();
    return state.channels[channelId]?.next ?? 1;
  }

  /**
   * 取该词条在**所属群**里的序号；首次出现时分配该群的下一个自然数并落盘。
   *
   * 已经分配过的词条（含旧版迁移过来的）无论传入哪个群都返回原号；
   * 同一 id 并发调用只会拿到同一个号。
   */
  public async allocate(entryId: string, channelId: string): Promise<number> {
    const run = async (): Promise<number> => {
      const state = await this.load();
      const key = channelId.trim();

      // 已有号：直接沿用。若它还躺在迁移遗留的空 key 桶里，顺手搬回真实群桶，
      // 否则该群后续新词条会从 1 重新开始、与这个老号撞车。
      for (const [bucketId, channel] of Object.entries(state.channels)) {
        const existing = channel.map[entryId];
        if (existing === undefined) continue;
        if (bucketId === '' && key !== '') {
          delete channel.map[entryId];
          if (Object.keys(channel.map).length === 0) delete state.channels[''];
          const target = state.channels[key] ?? { next: 1, map: {} };
          target.map[entryId] = existing;
          target.next = Math.max(target.next, existing + 1);
          state.channels[key] = target;
          await writeSequence(this.file, state);
        }
        return existing;
      }

      const channel = state.channels[key] ?? { next: 1, map: {} };
      const assigned = channel.next;
      channel.next = assigned + 1;
      channel.map[entryId] = assigned;
      state.channels[key] = channel;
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
