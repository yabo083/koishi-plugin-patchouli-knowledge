/**
 * Patchouli Knowledge - 群聊问询服务（检索前置、零幻觉）
 *
 * 语义：群友问「馆里有没有关于 X 的记载」时，只把**已经沉淀进库**的词条回给他。
 * 因此流程永远是「先检索、再取件」：
 *   1. 关键词检索本地仓储 → 过滤 `superseded`；
 *   2. 0 条 → miss；1 条 → hit；多条 → 登记候选（按编号取件）并回 choices；
 *   3. 命中后读词条正文投影为 `PublicWikiView`，并生成 1~3 行中文口播。
 *
 * 问答是本服务唯一的模型外输出面，绝不由模型自由发挥：没有命中就说没有。
 */

import type { WikiEntryRecord } from '../wiki/storage';
import { toPublicView, type PublicWikiView } from '../wiki/public-view';

/** 问询所需的最小仓储面（`LocalStore` 结构兼容）。 */
export interface AskStoreLike {
  getEntry(id: string): Promise<WikiEntryRecord | undefined>;
  searchEntries(
    keyword: string,
    channelId?: string,
    options?: { view?: 'meta' | 'full'; limit?: number },
  ): Promise<WikiEntryRecord[]>;
}

export interface AskHost {
  localStore: AskStoreLike;
  wikiEngine?: { readEntry(id: string): Promise<string | undefined> };
}

export interface AskRequest {
  channelId: string;
  askerId: string;
  query: string;
  /** 群友直接引用某条词条（回复消息）时跳过检索，按 id 直取。 */
  quoteEntryId?: string;
}

export interface AskCandidate {
  id: string;
  title: string;
  date: string;
}

export type AskOutcome =
  | { kind: 'hit'; view: PublicWikiView; voiceLine: string }
  | { kind: 'choices'; candidates: AskCandidate[] }
  | { kind: 'miss'; voiceLine: string }
  | { kind: 'busy'; retryAfterMs: number };

export interface AskServiceOptions {
  /** 公开网关基路径，默认 `/k`。 */
  /** 公开网关对外主机（含协议），省略则给出站内相对路径。 */
  /** 候选选择态存活时间，默认 5 分钟。 */
  selectionTtlMs?: number;
  /** 同一问询者的最小提问间隔，默认 3 秒。 */
  minIntervalMs?: number;
  /** 同一问询者每分钟最多提问次数，默认 8 次。 */
  maxPerMinute?: number;
  /** 可注入时钟（毫秒），便于测试。 */
  now?: () => number;
}

interface ResolvedOptions {
  selectionTtlMs: number;
  minIntervalMs: number;
  maxPerMinute: number;
  now: () => number;
}

interface SelectionState {
  candidates: AskCandidate[];
  expiresAt: number;
}

const MISS_VOICE = '馆里未曾记载过此事。';
const STALE_VOICE = '这一页已经翻过去了。';
/** 候选上限：编号必须一眼可读，超过 5 条就只给最靠前的。 */
const MAX_CANDIDATES = 5;
const RATE_WINDOW_MS = 60_000;

/** 命中口播里摘要的最大长度（字），保证 2 行内可读完。 */
const VOICE_SUMMARY_LIMIT = 60;
const VOICE_TITLE_LIMIT = 32;

function truncate(text: string, limit: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`;
}

function isVisible(record: WikiEntryRecord): boolean {
  return String(record.status ?? '') !== 'superseded';
}

function toCandidate(record: WikiEntryRecord): AskCandidate {
  return { id: record.id, title: record.title, date: record.date };
}

/** 解析群友回复的编号（`1` / `2.` / `3、` 等宽容写法）；非编号返回 `undefined`。 */
function parseSelection(raw: string): number | undefined {
  const matched = /^\s*(\d{1,2})\s*[.、)）]?\s*$/u.exec(raw);
  if (matched === null) return undefined;
  const index = Number.parseInt(matched[1], 10);
  return Number.isInteger(index) && index >= 1 && index <= MAX_CANDIDATES ? index : undefined;
}

/**
 * 群聊问询服务。
 *
 * 候选选择态与频控状态只在内存驻留：进程重启即作废，绝不落盘。
 */
export class AskService {
  private readonly host: AskHost;
  private readonly options: ResolvedOptions;
  /** `channelId \0 askerId` → 待选候选。 */
  private readonly selections = new Map<string, SelectionState>();
  /** askerId → 最近一分钟内的提问时刻（升序）。 */
  private readonly recentAsks = new Map<string, number[]>();

  constructor(host: AskHost, options: AskServiceOptions = {}) {
    this.host = host;
    this.options = {
      selectionTtlMs: Math.max(1, options.selectionTtlMs ?? 5 * 60_000),
      minIntervalMs: Math.max(0, options.minIntervalMs ?? 3_000),
      maxPerMinute: Math.max(1, options.maxPerMinute ?? 8),
      now: options.now ?? Date.now,
    };
  }

  /** 处理一次问询。 */
  async ask(request: AskRequest): Promise<AskOutcome> {
    const throttled = this.throttle(request.askerId);
    if (throttled !== undefined) return throttled;

    const quoteEntryId = typeof request.quoteEntryId === 'string' ? request.quoteEntryId.trim() : '';
    if (quoteEntryId !== '') {
      const record = await this.loadRecord(quoteEntryId);
      if (record === undefined || !isVisible(record)) return { kind: 'miss', voiceLine: MISS_VOICE };
      return this.hit(record);
    }

    const query = typeof request.query === 'string' ? request.query.trim() : '';
    if (query === '') return { kind: 'miss', voiceLine: MISS_VOICE };

    const matches = (await this.search(query)).filter(isVisible);
    const first = matches[0];
    if (first === undefined) return { kind: 'miss', voiceLine: MISS_VOICE };
    if (matches.length === 1) return this.hit(first);

    const candidates = matches.slice(0, MAX_CANDIDATES).map(toCandidate);
    this.selections.set(this.selectionKey(request.channelId, request.askerId), {
      candidates,
      expiresAt: this.options.now() + this.options.selectionTtlMs,
    });
    return { kind: 'choices', candidates };
  }

  /**
   * 群友回复编号 `1..N` 时取件。
   *
   * 选择态一被消费（无论命中还是过期/越界）即清空；非编号输入不消费选择态，
   * 群里的正常闲聊不会把候选列表冲掉。
   */
  async select(channelId: string, askerId: string, input: string): Promise<AskOutcome> {
    const key = this.selectionKey(channelId, askerId);
    const state = this.selections.get(key);
    if (state === undefined) return { kind: 'miss', voiceLine: STALE_VOICE };

    const index = parseSelection(input);
    if (index === undefined) return { kind: 'miss', voiceLine: STALE_VOICE };

    this.selections.delete(key);
    if (this.options.now() >= state.expiresAt) return { kind: 'miss', voiceLine: STALE_VOICE };

    const chosen = state.candidates[index - 1];
    if (chosen === undefined) return { kind: 'miss', voiceLine: STALE_VOICE };

    const record = await this.loadRecord(chosen.id);
    if (record === undefined || !isVisible(record)) return { kind: 'miss', voiceLine: STALE_VOICE };
    return this.hit(record);
  }

  /** 释放全部内存态（插件卸载时调用）。 */
  dispose(): void {
    this.selections.clear();
    this.recentAsks.clear();
  }

  /**
   * 当前是否登记了未过期的选择态。
   *
   * 消息中间件在消费编号前必须先用它判定——`select()` 对无选择态的输入同样返回
   * `miss`，直接调用会把群友的正常发言误判成「这一页已经翻过去了」。
   */
  public hasSelection(channelId: string, askerId: string): boolean {
    const key = this.selectionKey(channelId, askerId);
    const state = this.selections.get(key);
    if (state === undefined) return false;
    if (this.options.now() >= state.expiresAt) {
      this.selections.delete(key);
      return false;
    }
    return true;
  }

  private selectionKey(channelId: string, askerId: string): string {
    return `${channelId}\u0000${askerId}`;
  }

  private async loadRecord(id: string): Promise<WikiEntryRecord | undefined> {
    try {
      return await this.host.localStore.getEntry(id);
    } catch {
      return undefined;
    }
  }

  /** 检索失败按「未记载」处理：问询绝不能把仓储异常抛给群聊。 */
  private async search(keyword: string): Promise<WikiEntryRecord[]> {
    try {
      return await this.host.localStore.searchEntries(keyword);
    } catch {
      return [];
    }
  }

  private async hit(record: WikiEntryRecord): Promise<AskOutcome> {
    let markdown: string | undefined;
    if (this.host.wikiEngine !== undefined) {
      try {
        markdown = await this.host.wikiEngine.readEntry(record.id);
      } catch {
        markdown = undefined;
      }
    }
    const view = toPublicView(record, markdown);
    const lines = [`馆藏《${truncate(view.title, VOICE_TITLE_LIMIT)}》，记于 ${view.date}。`];
    const summary = truncate(view.summary, VOICE_SUMMARY_LIMIT);
    if (summary !== '') lines.push(summary);
    return { kind: 'hit', view, voiceLine: lines.join('\n') };
  }

  /** 频率限制：同一 asker 的最小间隔与每分钟配额；放行时登记本次时刻。 */
  private throttle(askerId: string): AskOutcome | undefined {
    const now = this.options.now();
    const calls = (this.recentAsks.get(askerId) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    this.recentAsks.set(askerId, calls);

    const last = calls[calls.length - 1];
    if (last !== undefined && now - last < this.options.minIntervalMs) {
      return { kind: 'busy', retryAfterMs: Math.max(1, last + this.options.minIntervalMs - now) };
    }
    const oldest = calls[0];
    if (calls.length >= this.options.maxPerMinute && oldest !== undefined) {
      return { kind: 'busy', retryAfterMs: Math.max(1, oldest + RATE_WINDOW_MS - now) };
    }

    calls.push(now);
    return undefined;
  }
}
