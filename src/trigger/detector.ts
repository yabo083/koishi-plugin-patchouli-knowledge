/**
 * Patchouli Knowledge — 自适应突发 / 平息双门限触发器 (Burst-Quiescence Detector)
 *
 * 职责：
 *  - 为每个群聊独立维护节奏状态机 `IDLE → BURSTING → COOLING → SUMMARIZING`；
 *  - 以物理层滤波后的有效速率与 EWMA 日常基线的双门限迟滞（Schmitt Trigger）判定突发，
 *    并叠加「≥2 名独立发言人且信息熵率 ≥0.6」的硬门限拦截单人刷屏与复读；
 *  - 突发期间静默缓存消息（脱离 IDLE 后基线绝对冻结），冷却期按末尾语义动态延长平息期；
 *  - 缓冲达到 120 条软切片交付，防止无休止积压；平息观察期满后才以
 *    `DiscussionSession` 形式交接给调度器（迟智 / Post-hoc Deliberation）。
 *
 * 非目标：
 *  - 不调用模型、不写磁盘、不做知识抽取（见 `src/dispatcher` 与 `src/wiki`）；
 *  - 不在讨论峰值期间向群内发出任何消息。
 *
 * 契约与算法详见同目录 `README.md`。
 */

import { randomUUID } from 'node:crypto';

import type {
  CadenceMetrics,
  CadencePhase,
  ChatMessage,
  DiscussionSession,
  TriggerOptions,
} from '../types';
import {
  BASELINE_DECAY_HALF_LIFE_MS,
  BaselineEstimator,
  DEFAULT_BASELINE_ALPHA,
  DEFAULT_INITIAL_RATE,
  MIN_BASELINE_FLOOR,
} from './baseline';
import {
  codePointLength,
  evaluateWindowEntries,
  MIN_ENTROPY_RATIO,
  MIN_UNIQUE_SPEAKERS,
  stripMessageMarkup,
} from './filter';
import type { WindowEvaluation } from './filter';

/**
 * 物理层工具与判据常数统一从 detector 再导出，
 * 保证 `src/index.ts` 无需改动即可让外部（测试 / 调度器）取到同一套口径。
 */
export {
  codePointLength,
  effectiveTextLength,
  ENTROPY_PREFIX_LENGTH,
  evaluateWindow,
  evaluateWindowEntries,
  MIN_EFFECTIVE_TEXT_LENGTH,
  MIN_ENTROPY_RATIO,
  MIN_UNIQUE_SPEAKERS,
  stripMessageMarkup,
} from './filter';
export type { WindowEvaluation, WindowMessage } from './filter';

/** TriggerOptions 的默认值（与 `src/types.ts` 注释中的默认口径一致）。 */
export const DEFAULT_TRIGGER_OPTIONS: Readonly<TriggerOptions> = Object.freeze({
  windowSizeSeconds: 60,
  burstMultiplier: 2.5,
  minBurstRate: 6,
  quiescenceSeconds: 300,
  coolingRatioThreshold: 1.1,
  minDiscussionMessages: 12,
  maxBufferMessages: 500,
  baselineEwmaAlpha: DEFAULT_BASELINE_ALPHA,
});

/**
 * 缓冲区软切片阈值：本轮缓冲达到该条数时立即交付一个切片并清空缓冲，
 * 防止无休止积压导致下游超时或超 token（状态机相位保持不变）。
 */
export const BUFFER_SOFT_SLICE_MESSAGES = 120;

/** 动态平息期的采样范围：只检查缓存末尾 3 条消息。 */
export const DYNAMIC_QUIESCENCE_SAMPLE = 3;

/** 动态平息期的基础延长倍率（命中任一信号即生效）。 */
export const QUIESCENCE_EXTENSION_BASE = 1.2;

/** 每多命中一个信号追加的倍率。 */
export const QUIESCENCE_EXTENSION_STEP = 0.25;

/** 动态平息期的延长倍率上限。 */
export const QUIESCENCE_EXTENSION_MAX = 2.2;

/** 「长文思考」判据：末尾样本平均字符长超过该值即视为长文。 */
export const LONG_MESSAGE_THRESHOLD = 50;


/** 突发判定天花板相对倍率（minBurstRate 的 1.8 倍，例如 6 * 1.8 = 10.8 条/分）。 */
export const DEFAULT_MAX_BURST_CEILING_RATIO = 1.8;
/** burstRatio 的分母下限，避免冷启动时除零。 */
const MIN_RATE_DENOMINATOR = 0.1;

/** 浮点比较容差。 */
const RATE_EPSILON = 1e-9;

/** setTimeout 单次最大延时（Node 限制，约 24.8 天）。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** 定时器取消句柄。 */
export type CancelTimer = () => void;

/** 可注入的定时器实现（测试可用假时钟接管）。 */
export type TriggerScheduler = (callback: () => void, delayMs: number) => CancelTimer;

/** 平息结算回调：交出一轮完整讨论。 */
export type QuiescenceHandler = (session: DiscussionSession) => void | Promise<void>;

/** 滑窗条目：原始消息 + 归一化后的逻辑时间（毫秒）。 */
export interface WindowEntry {
  message: ChatMessage;
  at: number;
}

/** 单个群聊的节奏状态（对外的只读快照结构）。 */
export interface GroupCadenceState {
  channelId: string;
  phase: CadencePhase;
  /** 该群生效中的触发参数（逐群可热更新）。 */
  options: TriggerOptions;
  /** 瞬时速率滑窗（按逻辑时间升序）。 */
  window: WindowEntry[];
  /** 本轮讨论缓存（仅 BURSTING / COOLING 期间累积）。 */
  buffer: ChatMessage[];
  /** 本轮讨论起始时间（毫秒）。 */
  sessionStartTime: number;
  /** 本轮讨论最后一条被缓存消息的时间（毫秒）。 */
  sessionLastMessageTime: number;
  /** 本轮观测到的峰值瞬时速率（条/分）。 */
  peakRate: number;
  /** 本轮突发波数（主突发 = 1，每次次级突发 +1）。 */
  burstCount: number;
  /** 进入 COOLING 的时刻（毫秒，逻辑时间）。 */
  coolingSince: number | null;
  /** 平息观察期截止时刻（毫秒，逻辑时间）。 */
  quiescenceDeadline: number | null;
  /** 本轮平息期采用的动态延长倍率（1 = 未延长，范围 1.2~2.2 表示已延长）。 */
  quiescenceFactor: number;
  /** 最后一条消息的逻辑时间（毫秒）。 */
  lastMessageTime: number;
  /** 最后一次观测消息时的墙钟时间（毫秒），用于把「无消息的静默」折算进逻辑时间。 */
  lastObservedWallClock: number;
  /** 上一轮已结算讨论的结束时刻，作为新会话缓存的起点（防重复沉淀）。 */
  lastSettledTime: number;
  /** 本轮突发的触发依据（人类可读）。 */
  triggerReason: string;
  /** 因超出 maxBufferMessages 而丢弃的消息数。 */
  droppedMessages: number;
  /** 已完成（成功交接或判定不足）的讨论轮数。 */
  completedSessions: number;
  /** 该群累计观测消息数。 */
  totalMessages: number;
  /** 上次基线更新/静默结算的逻辑时刻（毫秒，0 表示未初始化）。 */
  lastBaselineUpdateTs: number;
}

/**
 * 判定不足而丢弃一轮讨论时的诊断信息。
 *
 * 触发条件：平息结算时缓冲区消息数 `< minDiscussionMessages`（冷群 / 短对话保护）。
 * 该分支不产出词条、不调用模型，若完全静默运维将无法区分「没触发」与「插件损坏」，
 * 因此把判定依据整体交给 `DetectorConfig.onDiscard` 记入日志。
 */
export interface DetectorDiscardInfo {
  /** 群聊 / 频道 ID。 */
  channelId: string;
  /** 缓冲区中被丢弃的消息条数。 */
  messageCount: number;
  /** 本轮生效的最低沉淀消息数门限。 */
  minDiscussionMessages: number;
  /** 本轮观测到的峰值瞬时速率（条/分）。 */
  peakRate: number;
  /** 本轮突发的触发依据（人类可读，含次级突发波数）。 */
  triggerReason: string;
  /** 本轮讨论起始时刻（毫秒，逻辑时间）。 */
  startTime: number;
  /** 本轮最后一条被缓存消息的时刻（毫秒，逻辑时间）。 */
  endTime: number;
  /**
   * 被丢弃的消息全集（只读副本）。
   *
   * 没有内容就无法复核「缓冲不足」是冷群短对话还是门限过高的误杀，
   * 因此诊断口一并交出消息，由宿主决定是否留证落盘。
   */
  messages: ChatMessage[];
}

export interface DetectorConfig {
  /** 触发参数（缺省项取 DEFAULT_TRIGGER_OPTIONS）。 */
  options?: Partial<TriggerOptions>;
  /** 平息结算回调（必填）。 */
  onQuiescence: QuiescenceHandler;
  /**
   * 判定不足丢弃一轮讨论时的诊断回调（可选）。
   *
   * 只用于可观测性：不参与状态机决策，回调抛出的异常会被转交 `onError`，绝不影响相位迁移。
   */
  onDiscard?: (info: DetectorDiscardInfo) => void;
  /** 回调/定时器异常处理（默认 console.error）。 */
  onError?: (error: unknown) => void;
  /** 注入共享的基线估算器（默认内部新建）。 */
  baseline?: BaselineEstimator;
  /** 可注入时钟（毫秒），默认 Date.now。 */
  now?: () => number;
  /** 可注入定时器（默认 setTimeout + unref）。 */
  scheduler?: TriggerScheduler;
}

interface OptionRule {
  min: number;
  max: number;
  integer?: boolean;
}

const OPTION_RULES: Record<keyof TriggerOptions, OptionRule> = {
  windowSizeSeconds: { min: 1, max: 86_400 },
  burstMultiplier: { min: 1, max: 1_000 },
  minBurstRate: { min: 0, max: 100_000 },
  quiescenceSeconds: { min: 0, max: 604_800 },
  coolingRatioThreshold: { min: 0, max: 1_000 },
  // AIMD 的高价值放宽分支会给出 11.5 这类连续阈值：比较语义是
  // `messages.length < minDiscussionMessages`，小数等价于「至少 ceil(x) 条」，无需取整。
  minDiscussionMessages: { min: 0, max: 100_000 },
  maxBufferMessages: { min: 1, max: 100_000, integer: true },
  baselineEwmaAlpha: { min: 1e-4, max: 1 },
};

const OPTION_KEYS = Object.keys(OPTION_RULES) as Array<keyof TriggerOptions>;

/**
 * 合并并严格校验触发参数。
 * 越界/非数值/非整数一律抛 RangeError（不做静默纠正）。
 */
export function normalizeTriggerOptions(
  partial: Partial<TriggerOptions> = {},
  base: TriggerOptions = DEFAULT_TRIGGER_OPTIONS,
): TriggerOptions {
  const merged: TriggerOptions = { ...base };

  for (const key of OPTION_KEYS) {
    const provided = partial[key];
    if (provided === undefined) {
      continue;
    }
    if (typeof provided !== 'number' || !Number.isFinite(provided)) {
      throw new RangeError(`[patchouli/trigger] ${key} 必须是有限数值，收到 ${String(provided)}`);
    }
    const rule = OPTION_RULES[key];
    if (rule.integer === true && !Number.isInteger(provided)) {
      throw new RangeError(`[patchouli/trigger] ${key} 必须是整数，收到 ${provided}`);
    }
    if (provided < rule.min || provided > rule.max) {
      throw new RangeError(
        `[patchouli/trigger] ${key} 必须落在 [${rule.min}, ${rule.max}]，收到 ${provided}`,
      );
    }
    merged[key] = provided;
  }

  if (merged.coolingRatioThreshold >= merged.burstMultiplier) {
    throw new RangeError(
      `[patchouli/trigger] coolingRatioThreshold(${merged.coolingRatioThreshold}) 必须小于 ` +
        `burstMultiplier(${merged.burstMultiplier})，否则迟滞区间失效`,
    );
  }

  return merged;
}

/**
 * 突发判定门限：受封顶天花板保护的动态门限。
 *
 * 导出供可观测性（`src/telemetry`）复用同一判据 —— 遥测的 NEAR_MISS 与 PHASE_CHANGE
 * 瞬态向量必须与状态机使用完全一致的 `threshold`，否则「擦肩而过」的判定会出现系统性偏差。
 */
export function burstThreshold(options: TriggerOptions, baselineRate: number): number {
  const dynamic = Math.max(options.minBurstRate, baselineRate * options.burstMultiplier);
  const ceiling = options.minBurstRate * DEFAULT_MAX_BURST_CEILING_RATIO;
  return Math.min(ceiling, dynamic);
}

/** 平息判定门限：Rate ≤ baselineRate × coolingRatioThreshold。 */
function coolingRate(options: TriggerOptions, baselineRate: number): number {
  return baselineRate * options.coolingRatioThreshold;
}

/**
 * 平息门限对应的窗口内最大消息条数。
 * 窗口速率 rate = count × 60 / windowSizeSeconds，故 count ≤ rate × windowSizeSeconds / 60。
 */
function coolingMaxCount(options: TriggerOptions, baselineRate: number): number {
  const rate = coolingRate(options, baselineRate);
  return Math.max(0, Math.floor((rate * options.windowSizeSeconds) / 60 + RATE_EPSILON));
}

/** 动态平息期的四类语义信号。 */
export interface QuiescenceSignals {
  /** 末尾消息包含代码块（```）。 */
  codeBlock: boolean;
  /** 末尾消息包含 URL（http/https）。 */
  url: boolean;
  /** 末尾消息以问号结尾（? / ？）。 */
  question: boolean;
  /** 末尾样本平均字符长 > `LONG_MESSAGE_THRESHOLD`。 */
  longForm: boolean;
}

/** 动态平息期的结算结果。 */
export interface DynamicQuiescence {
  /** 实际采用的平息时长（秒）。 */
  seconds: number;
  /** 相对 `quiescenceSeconds` 的倍率；无信号时为 1。 */
  factor: number;
  /** 命中的语义信号。 */
  signals: QuiescenceSignals;
  /** 实际参与统计的末尾消息条数。 */
  sampleSize: number;
}

const CODE_BLOCK_PATTERN = /```/;
const URL_PATTERN = /https?:\/\//i;
const TRAILING_QUESTION_PATTERN = /[?？]\s*$/;

/**
 * 动态语义平息期：技术交锋往往以代码块 / 链接 / 长段论证推进，且常以问句收尾；
 * 若直接按固定 quiescenceSeconds 结算，会在对方长思考期间截断讨论。
 *
 * 规则：检查末尾 `DYNAMIC_QUIESCENCE_SAMPLE` 条消息的纯文本，
 * 命中代码块 / URL / 问号结尾 / 长文（平均 > 50 字）四类信号时，
 * 倍率 = min(2.2, 1.2 + 0.25 × 命中数)；无信号返回 1，完全不延长。
 */
export function computeDynamicQuiescence(
  messages: readonly ChatMessage[],
  quiescenceSeconds: number,
): DynamicQuiescence {
  if (
    typeof quiescenceSeconds !== 'number' ||
    !Number.isFinite(quiescenceSeconds) ||
    quiescenceSeconds < 0
  ) {
    throw new RangeError(
      `[patchouli/trigger] quiescenceSeconds 必须是非负有限数值，收到 ${String(quiescenceSeconds)}`,
    );
  }

  const start = Math.max(0, messages.length - DYNAMIC_QUIESCENCE_SAMPLE);
  let codeBlock = false;
  let url = false;
  let question = false;
  let charTotal = 0;
  let sampleSize = 0;

  for (let index = start; index < messages.length; index += 1) {
    const text = stripMessageMarkup(messages[index].content);
    if (text.length === 0) {
      continue;
    }
    if (!codeBlock && CODE_BLOCK_PATTERN.test(text)) {
      codeBlock = true;
    }
    if (!url && URL_PATTERN.test(text)) {
      url = true;
    }
    if (!question && TRAILING_QUESTION_PATTERN.test(text)) {
      question = true;
    }
    charTotal += codePointLength(text);
    sampleSize += 1;
  }

  const avgCharLength = sampleSize > 0 ? charTotal / sampleSize : 0;
  const longForm = sampleSize > 0 && avgCharLength > LONG_MESSAGE_THRESHOLD;
  const signals: QuiescenceSignals = { codeBlock, url, question, longForm };

  let matched = 0;
  if (codeBlock) matched += 1;
  if (url) matched += 1;
  if (question) matched += 1;
  if (longForm) matched += 1;

  const factor =
    matched === 0
      ? 1
      : Math.min(
          QUIESCENCE_EXTENSION_MAX,
          QUIESCENCE_EXTENSION_BASE + QUIESCENCE_EXTENSION_STEP * matched,
        );

  return { seconds: quiescenceSeconds * factor, factor, signals, sampleSize };
}

function describeBurst(
  threshold: number,
  baselineRate: number,
  multiplier: number,
  evaluation: WindowEvaluation,
): string {
  const rateText = evaluation.effectiveRate.toFixed(2);
  const thresholdText = threshold.toFixed(2);
  const baselineText = baselineRate.toFixed(2);
  return (
    `有效速率 ${rateText} 条/分 > 触发门限 ${thresholdText} 条/分` +
    `（基线 ${baselineText} 条/分 × ${multiplier}）` +
    `｜独立发言人 ${evaluation.uniqueSpeakers}，信息熵率 ${evaluation.entropyRatio.toFixed(2)}`
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

const defaultScheduler: TriggerScheduler = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  if (typeof handle === 'object' && handle !== null && typeof handle.unref === 'function') {
    handle.unref();
  }
  return () => clearTimeout(handle);
};

/**
 * 双门限迟滞的突发 / 平息状态机。
 *
 * 典型生命周期（BURST-02 → BURST-03/04）：
 * ```ts
 * const detector = new BurstQuiescenceDetector({
 *   options: { quiescenceSeconds: 300 },
 *   onQuiescence: async (session) => { await dispatcher.dispatch(session); },
 * });
 * ctx.on('message', (session) => detector.onMessage(toChatMessage(session)));
 * ```
 */
export class BurstQuiescenceDetector {
  private readonly defaults: TriggerOptions;
  private readonly states = new Map<string, GroupCadenceState>();
  private readonly timers = new Map<string, CancelTimer>();
  private readonly handler: QuiescenceHandler;
  private readonly onDiscard: ((info: DetectorDiscardInfo) => void) | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly clock: () => number;
  private readonly scheduler: TriggerScheduler;

  /** 内部（或外部注入）的日常基线估算器。 */
  readonly baseline: BaselineEstimator;

  constructor(config: DetectorConfig) {
    if (typeof config.onQuiescence !== 'function') {
      throw new TypeError('[patchouli/trigger] onQuiescence 回调必填');
    }
    this.defaults = normalizeTriggerOptions(config.options ?? {});
    this.handler = config.onQuiescence;
    const onDiscard = config.onDiscard;
    if (onDiscard !== undefined && typeof onDiscard !== 'function') {
      throw new TypeError('[patchouli/trigger] onDiscard 必须是函数');
    }
    this.onDiscard = onDiscard;
    this.onError = config.onError;
    this.clock = config.now ?? ((): number => Date.now());
    this.scheduler = config.scheduler ?? defaultScheduler;
    this.baseline =
      config.baseline ??
      new BaselineEstimator({
        alpha: this.defaults.baselineEwmaAlpha,
        initialRate: DEFAULT_INITIAL_RATE,
        sampleWindowSeconds: this.defaults.windowSizeSeconds,
      });
  }

  /** 已跟踪的群聊数量。 */
  get size(): number {
    return this.states.size;
  }

  /** 已跟踪的群聊 ID 列表。 */
  channelIds(): string[] {
    return [...this.states.keys()];
  }

  /** 是否已进入跟踪状态。 */
  hasChannel(channelId: string): boolean {
    return this.states.has(channelId);
  }

  /**
   * 接收一条群聊消息，推进状态机并返回该群最新节奏度量。
   *
   * 幂等性：窗口内重复的 `message.id` 会被忽略（仅重算度量，不重复计数）。
   * 时序：若本条消息的时间戳已越过上一轮的平息截止点，会**先**结算上一轮再处理本条。
   */
  onMessage(message: ChatMessage): CadenceMetrics {
    const channelId = message.channelId;
    if (typeof channelId !== 'string' || channelId.length === 0) {
      throw new TypeError('[patchouli/trigger] ChatMessage.channelId 不能为空');
    }

    const state = this.ensureState(channelId);
    const at = this.normalizeMessageTime(state, message.timestamp);

    // 1) 先按新时间结算旧状态（可能在此触发上一轮的平息回调）。
    this.settleDue(state, at);

    // 2) SUMMARIZING 只是交接闩锁：新消息视为新一轮节奏的起点。
    if (state.phase === 'SUMMARIZING') {
      state.phase = 'IDLE';
    }

    // 3) 去重（窗口内的重投消息）。
    if (this.isDuplicate(state, message)) {
      this.rearm(state);
      return this.metrics(state, at);
    }

    // 3.5) 时间衰减（静默底噪回归）：
    // 若距离上次基线更新超过一个采样窗口，先面向底噪执行真实时间指数衰减。
    if (state.lastBaselineUpdateTs > 0) {
      const windowMs = state.options.windowSizeSeconds * 1000;
      const silentMs = Math.max(0, at - state.lastBaselineUpdateTs - windowMs);
      if (silentMs > 0) {
        const decay = Math.exp(-silentMs / BASELINE_DECAY_HALF_LIFE_MS);
        this.baseline.decay(channelId, MIN_BASELINE_FLOOR, decay);
      }
    }
    state.lastBaselineUpdateTs = at;

    const prevMessageTime = state.lastMessageTime;
    state.window.push({ message, at });
    state.lastMessageTime = Math.max(state.lastMessageTime, at);
    state.lastObservedWallClock = this.clock();
    state.totalMessages += 1;
    this.pruneWindow(state, at);

    const rate = this.currentRate(state, at);
    const baselineRate = this.baseline.getRate(channelId);
    const options = state.options;
    const threshold = burstThreshold(options, baselineRate);
    const evaluation = evaluateWindowEntries(state.window, options.windowSizeSeconds, at);

    // 物理层硬门限：速率之外还必须多发言人 + 低复读（信息熵）。
    const burstReady =
      evaluation.effectiveRate > threshold &&
      evaluation.uniqueSpeakers >= MIN_UNIQUE_SPEAKERS &&
      evaluation.entropyRatio >= MIN_ENTROPY_RATIO;

    // 4) 基线学习（三层加固双向学习闸门）：
    //    只在 IDLE 且本条样本不构成突发时更新。
    //    - 下行无条件学习（rate <= baseline）：允许基线回落至底噪，防止高位死锁；
    //    - 上行严苛滞回（rate > baseline）：必须同时满足斜率限制与预热冻结，且按消息间隔缩放 alpha。
    if (state.phase === 'IDLE' && !burstReady) {
      const isDownside = rate <= baselineRate + RATE_EPSILON;
      const isUpsideAllowed =
        rate <= baselineRate * 1.3 + 0.5 + RATE_EPSILON &&
        rate < options.minBurstRate * 0.85;

      if (isDownside || isUpsideAllowed) {
        let alphaScale = 1.0;
        if (!isDownside) {
          const dtMs = prevMessageTime > 0 ? Math.max(0, at - prevMessageTime) : 15_000;
          alphaScale = Math.min(1.0, dtMs / 15_000);
        }
        this.learn(state, rate, at, alphaScale);
      }
    }

    // 5) 讨论进行中：继续缓存。
    if (state.phase === 'BURSTING' || state.phase === 'COOLING') {
      this.appendToBuffer(state, message, at);
      state.peakRate = Math.max(state.peakRate, rate);
    }

    // 6) 状态迁移。
    if (state.phase === 'IDLE') {
      if (burstReady) {
        this.startBurst(state, rate, at, threshold, baselineRate, evaluation);
      }
    } else if (state.phase === 'BURSTING') {
      if (rate <= coolingRate(options, baselineRate) + RATE_EPSILON) {
        this.enterCooling(state, this.coolingCrossing(state, at));
      }
    } else if (state.phase === 'COOLING') {
      if (burstReady) {
        // 次级突发：争论未结束，回弹到 BURSTING 并重置平息计时。
        this.resumeBurst(state, rate, threshold, baselineRate, evaluation);
      }
    }

    // 7) 极端情形下的兜底结算（例如回弹后立刻又满足平息条件）。
    this.settleDue(state, at);
    this.rearm(state);
    return this.metrics(state, at);
  }

  /**
   * 读取某群的节奏度量；缺省按「逻辑当前时间」结算（定时器失效时可作为手动驱动）。
   * 传入 `at` 可用于离线仿真推进时间。
   */
  getStatus(channelId: string, at?: number): CadenceMetrics {
    const state = this.states.get(channelId);
    if (!state) {
      const baselineRate = this.baseline.getRate(channelId);
      return {
        currentRate: 0,
        baselineRate,
        baselineDeviation: this.baseline.getDeviation(channelId),
        burstRatio: 0,
        lastMessageTime: 0,
        phase: 'IDLE',
        bufferedCount: 0,
      };
    }

    const now =
      at !== undefined && Number.isFinite(at)
        ? Math.max(at, state.lastMessageTime)
        : this.logicalNow(state);

    this.settleDue(state, now);
    this.rearm(state);
    return this.metrics(state, now);
  }

  /**
   * 逐群热更新触发参数（AIMD 控制器输出的 `parameters` 可直接回灌）。
   * 返回更新后的度量快照。
   */
  updateOptions(channelId: string, options: Partial<TriggerOptions>): CadenceMetrics {
    const state = this.ensureState(channelId);
    state.options = normalizeTriggerOptions(options, state.options);
    this.baseline.configure(channelId, {
      alpha: state.options.baselineEwmaAlpha,
      sampleWindowSeconds: state.options.windowSizeSeconds,
    });

    const now = this.logicalNow(state);
    this.pruneWindow(state, now);
    this.trimBuffer(state);

    if (state.phase === 'COOLING') {
      const since = state.coolingSince ?? state.lastMessageTime;
      const dynamic = this.currentQuiescence(state);
      state.quiescenceFactor = dynamic.factor;
      state.quiescenceDeadline = since + dynamic.seconds * 1000;
    }

    this.settleDue(state, now);
    this.rearm(state);
    return this.metrics(state, now);
  }

  /**
   * 显式推进逻辑时间：检查所有群的平息截止点。
   * 生产环境由定时器自动调用；离线仿真/测试可传入逻辑时间做确定性推进。
   */
  tick(at?: number): void {
    const explicit = at !== undefined && Number.isFinite(at) ? at : undefined;
    for (const state of this.states.values()) {
      const now = explicit === undefined ? this.logicalNow(state) : Math.max(explicit, state.lastMessageTime);
      try {
        this.settleDue(state, now);
      } catch (error) {
        this.reportError(error);
      }
      this.rearm(state);
    }
  }

  /** 结束 SUMMARIZING 闩锁，允许纯 IDLE 度量复位（不传则清理全部群）。 */
  completeSummarizing(channelId?: string): void {
    if (channelId === undefined) {
      for (const state of this.states.values()) {
        if (state.phase === 'SUMMARIZING') {
          state.phase = 'IDLE';
          this.clearTimer(state.channelId);
        }
      }
      return;
    }
    const state = this.states.get(channelId);
    if (!state || state.phase !== 'SUMMARIZING') {
      return;
    }
    state.phase = 'IDLE';
    this.clearTimer(channelId);
  }

  /** 读取某群状态的防御性快照（数组均复制，外部修改不影响内部）。 */
  getState(channelId: string): GroupCadenceState | undefined {
    const state = this.states.get(channelId);
    if (!state) {
      return undefined;
    }
    return {
      ...state,
      options: { ...state.options },
      window: state.window.map((entry) => ({ message: entry.message, at: entry.at })),
      buffer: state.buffer.slice(),
    };
  }
  /** 读取某群当前生效的触发参数（未开始跟踪时返回默认参数的副本）。 */
  getOptions(channelId: string): TriggerOptions {
    const state = this.states.get(channelId);
    return { ...(state ? state.options : this.defaults) };
  }

  /** 重置单个群聊；不传 channelId 时清空全部（含基线）。 */
  reset(channelId?: string): void {
    if (channelId === undefined) {
      for (const cancel of this.timers.values()) {
        cancel();
      }
      this.timers.clear();
      this.states.clear();
      this.baseline.reset();
      return;
    }
    this.clearTimer(channelId);
    this.states.delete(channelId);
    this.baseline.reset(channelId);
  }

  /** 停止所有定时器并清空状态（插件卸载时调用）。 */
  dispose(): void {
    this.reset();
  }

  // ---------------------------------------------------------------------------
  // 内部实现
  // ---------------------------------------------------------------------------

  private ensureState(channelId: string): GroupCadenceState {
    const existing = this.states.get(channelId);
    if (existing) {
      return existing;
    }

    const state: GroupCadenceState = {
      channelId,
      phase: 'IDLE',
      options: { ...this.defaults },
      window: [],
      buffer: [],
      sessionStartTime: 0,
      sessionLastMessageTime: 0,
      peakRate: 0,
      burstCount: 0,
      coolingSince: null,
      quiescenceDeadline: null,
      quiescenceFactor: 1,
      lastMessageTime: 0,
      lastObservedWallClock: this.clock(),
      lastSettledTime: 0,
      triggerReason: '',
      droppedMessages: 0,
      completedSessions: 0,
      totalMessages: 0,
      lastBaselineUpdateTs: this.baseline.getLastTimestamp(channelId),
    };
    this.states.set(channelId, state);
    this.baseline.configure(channelId, {
      alpha: state.options.baselineEwmaAlpha,
      sampleWindowSeconds: state.options.windowSizeSeconds,
    });
    return state;
  }

  /**
   * 逻辑当前时间：
   * 有消息时 = 最后消息逻辑时间 + 距上次观测的墙钟流逝（把「静默」也算进时间轴）；
   * 无消息时 = 墙钟时间。
   */
  private logicalNow(state: GroupCadenceState): number {
    if (state.totalMessages === 0) {
      return this.clock();
    }
    const elapsed = Math.max(0, this.clock() - state.lastObservedWallClock);
    return state.lastMessageTime + elapsed;
  }

  /** 归一化消息时间：非法值回退到墙钟，乱序消息夹紧到逻辑当前时间（时间不倒流）。 */
  private normalizeMessageTime(state: GroupCadenceState, raw: number): number {
    const wall = this.clock();
    const candidate = Number.isFinite(raw) && raw > 0 ? raw : wall;
    if (state.totalMessages === 0) {
      return candidate;
    }
    const logical = state.lastMessageTime + Math.max(0, wall - state.lastObservedWallClock);
    return Math.max(candidate, logical);
  }

  private isDuplicate(state: GroupCadenceState, message: ChatMessage): boolean {
    if (typeof message.id !== 'string' || message.id.length === 0) {
      return false;
    }
    return state.window.some((entry) => entry.message.id === message.id);
  }

  /** 丢弃窗口外条目（窗口按逻辑时间升序）。 */
  private pruneWindow(state: GroupCadenceState, at: number): void {
    const boundary = at - state.options.windowSizeSeconds * 1000;
    let drop = 0;
    while (drop < state.window.length && state.window[drop].at <= boundary) {
      drop += 1;
    }
    if (drop > 0) {
      state.window.splice(0, drop);
    }
  }

  /** 瞬时速率（条/分）：窗口内条数 × 60 / windowSizeSeconds。 */
  private currentRate(state: GroupCadenceState, at: number): number {
    const windowMs = state.options.windowSizeSeconds * 1000;
    const boundary = at - windowMs;
    let count = 0;
    for (let index = state.window.length - 1; index >= 0; index -= 1) {
      if (state.window[index].at > boundary) {
        count += 1;
      } else {
        break;
      }
    }
    return (count * 60) / state.options.windowSizeSeconds;
  }

  /**
   * 计算「若此后无新消息，速率首次回落到平息门限」的精确时刻。
   * 窗口内第 (n - maxCount) 老的消息滑出窗口的那一刻，条数恰为 maxCount。
   */
  private coolingCrossing(state: GroupCadenceState, at: number): number {
    const baselineRate = this.baseline.getRate(state.channelId);
    const maxCount = coolingMaxCount(state.options, baselineRate);
    const length = state.window.length;

    if (length <= maxCount) {
      // 当前已满足回落条件：冷却自最后一条消息起算。
      return Math.max(state.sessionStartTime, state.lastMessageTime);
    }

    const index = length - maxCount - 1;
    const entry = state.window[index];
    if (entry === undefined) {
      return at;
    }
    return entry.at + state.options.windowSizeSeconds * 1000 + 1;
  }

  /**
   * 仅 IDLE 期把本次样本写入 EWMA。
   * 非 IDLE 期（BURSTING / COOLING / SUMMARIZING）由 baseline 的学习闸门绝对冻结，
   * 这里也不再调用，避免水群峰值把长期底噪刷高、造成后续漏检。
   */
  private learn(state: GroupCadenceState, rate: number, at: number, alphaScale = 1.0): void {
    this.baseline.record(state.channelId, at, { sampleRate: rate, learn: true, alphaScale });
  }

  private startBurst(
    state: GroupCadenceState,
    rate: number,
    at: number,
    threshold: number,
    baselineRate: number,
    evaluation: WindowEvaluation,
  ): void {
    const options = state.options;
    // 把「触发本次突发的滑窗消息」一并纳入讨论缓存，避免丢掉开场论点。
    const seed = state.window.filter((entry) => entry.at > state.lastSettledTime);
    const overflow = Math.max(0, seed.length - options.maxBufferMessages);
    const kept = overflow > 0 ? seed.slice(overflow) : seed;

    state.phase = 'BURSTING';
    state.buffer = kept.map((entry) => entry.message);
    state.droppedMessages += overflow;
    state.sessionStartTime = kept.length > 0 ? kept[0].at : at;
    state.sessionLastMessageTime = at;
    state.peakRate = rate;
    state.burstCount = 1;
    state.coolingSince = null;
    state.quiescenceDeadline = null;
    state.quiescenceFactor = 1;
    state.triggerReason = describeBurst(threshold, baselineRate, options.burstMultiplier, evaluation);
    // 突发期基线绝对冻结：脱离 IDLE 后不再接受任何 EWMA 样本。
    this.baseline.setLearning(state.channelId, false);
    this.clearTimer(state.channelId);

    // 开场滑窗本身可能已经达到软切片阈值（超长预热窗口）。
    if (state.buffer.length >= BUFFER_SOFT_SLICE_MESSAGES) {
      this.flushSlice(state, at);
    }
  }

  private resumeBurst(
    state: GroupCadenceState,
    rate: number,
    threshold: number,
    baselineRate: number,
    evaluation: WindowEvaluation,
  ): void {
    state.phase = 'BURSTING';
    state.burstCount += 1;
    state.peakRate = Math.max(state.peakRate, rate);
    state.coolingSince = null;
    state.quiescenceDeadline = null;
    state.quiescenceFactor = 1;
    state.triggerReason =
      `次级突发（第 ${state.burstCount} 波）：` +
      describeBurst(threshold, baselineRate, state.options.burstMultiplier, evaluation);
    this.baseline.setLearning(state.channelId, false);
    this.clearTimer(state.channelId);
  }

  private enterCooling(state: GroupCadenceState, since: number): void {
    const dynamic = this.currentQuiescence(state);
    state.phase = 'COOLING';
    state.coolingSince = since;
    state.quiescenceFactor = dynamic.factor;
    state.quiescenceDeadline = since + dynamic.seconds * 1000;
    this.clearTimer(state.channelId);
  }

  /** 当前平息策略：优先检查本轮缓存末尾，缓存为空时回落到滑窗末尾。 */
  private currentQuiescence(state: GroupCadenceState): DynamicQuiescence {
    const tail = state.buffer.length > 0 ? state.buffer : state.window.map((entry) => entry.message);
    return computeDynamicQuiescence(tail, state.options.quiescenceSeconds);
  }

  private appendToBuffer(state: GroupCadenceState, message: ChatMessage, at: number): void {
    state.buffer.push(message);
    state.sessionLastMessageTime = Math.max(state.sessionLastMessageTime, at);
    this.trimBuffer(state);
    // 缓冲区防爆软切片：达到阈值立即交付一个切片，相位保持不变。
    if (state.buffer.length >= BUFFER_SOFT_SLICE_MESSAGES) {
      this.flushSlice(state, at);
    }
  }

  /**
   * 缓冲区软切片：把当前缓存作为独立片段交接给下游并清空缓存。
   *
   * 与 `finalize` 的区别：**不改变相位**（仍为 BURSTING / COOLING），
   * 讨论继续累积下一段；已交付片段计入 `completedSessions` 并推进 `lastSettledTime`，
   * 避免下一轮突发把旧消息重复纳入种子缓冲。
   */
  private flushSlice(state: GroupCadenceState, at: number): void {
    if (state.buffer.length === 0) {
      return;
    }
    const messages = state.buffer.slice();
    const endTime = Math.max(state.sessionStartTime, state.sessionLastMessageTime);
    const reason =
      `${state.triggerReason || '讨论进行中'}；缓冲区软切片交付` +
      `（${messages.length} ≥ ${BUFFER_SOFT_SLICE_MESSAGES} 条）`;

    const session: DiscussionSession = {
      sessionId: randomUUID(),
      channelId: state.channelId,
      startTime: state.sessionStartTime,
      endTime,
      messages,
      peakRate: state.peakRate,
      triggerReason: reason,
      // 软切片只是进行中讨论的中间段：语义不完整，禁止作为 AIMD 门限调节依据。
      partial: true,
    };

    state.buffer = [];
    state.sessionStartTime = at;
    state.sessionLastMessageTime = at;
    state.peakRate = 0;
    state.lastSettledTime = Math.max(state.lastSettledTime, endTime);
    state.completedSessions += 1;
    this.invokeHandler(session);
  }

  private trimBuffer(state: GroupCadenceState): void {
    const max = state.options.maxBufferMessages;
    if (state.buffer.length <= max) {
      return;
    }
    const overflow = state.buffer.length - max;
    state.buffer.splice(0, overflow);
    state.droppedMessages += overflow;
  }

  /**
   * 按逻辑时间结算：
   *  - BURSTING 且速率已回落到平息门限 → COOLING（冷却起点取精确回落时刻，而非「发现时刻」）；
   *  - COOLING 且越过 quiescenceDeadline → 交接给回调，进入 SUMMARIZING（或判定不足而丢弃）。
   */
  private settleDue(state: GroupCadenceState, at: number): void {
    if (state.phase === 'IDLE' || state.phase === 'SUMMARIZING') {
      this.pruneWindow(state, at);
      return;
    }

    this.pruneWindow(state, at);
    const baselineRate = this.baseline.getRate(state.channelId);

    if (state.phase === 'BURSTING') {
      const rate = this.currentRate(state, at);
      if (rate > coolingRate(state.options, baselineRate) + RATE_EPSILON) {
        return;
      }
      this.enterCooling(state, this.coolingCrossing(state, at));
    }

    if (state.phase === 'COOLING') {
      const deadline = state.quiescenceDeadline;
      if (deadline !== null && at >= deadline) {
        this.finalize(state);
      }
    }
  }

  /**
   * 结算一轮讨论：
   *  - 消息数不足 minDiscussionMessages → 判定丢弃（`onDiscard` 诊断）并回到 IDLE（L-01 冷群/短对话保护）；
   *  - 否则移交缓冲区、进入 SUMMARIZING 并调用 onQuiescence（迟智交付点）。
   */
  private finalize(state: GroupCadenceState): void {
    const options = state.options;
    const messages = state.buffer.slice();
    const startTime = state.sessionStartTime;
    const endTime = Math.max(state.sessionStartTime, state.sessionLastMessageTime);
    const peakRate = state.peakRate;
    const reason =
      state.burstCount > 1
        ? `${state.triggerReason}；本轮共 ${state.burstCount} 波突发`
        : state.triggerReason;

    state.buffer = [];
    state.coolingSince = null;
    state.quiescenceDeadline = null;
    state.quiescenceFactor = 1;
    state.lastSettledTime = Math.max(state.lastSettledTime, endTime);
    this.clearTimer(state.channelId);
    // 讨论结算后回到 IDLE / SUMMARIZING，解冻基线学习。
    this.baseline.setLearning(state.channelId, true);
    this.resetSessionTracking(state);

    if (messages.length < options.minDiscussionMessages) {
      // 诊断先于相位迁移：即使回调抛错，也必须照常回到 IDLE（错误只转交 onError）。
      this.reportDiscard({
        channelId: state.channelId,
        messageCount: messages.length,
        minDiscussionMessages: options.minDiscussionMessages,
        peakRate,
        triggerReason: reason,
        startTime,
        endTime,
        messages: messages.slice(),
      });
      state.phase = 'IDLE';
      return;
    }

    const session: DiscussionSession = {
      sessionId: randomUUID(),
      channelId: state.channelId,
      startTime,
      endTime,
      messages,
      peakRate,
      triggerReason: reason,
      // 平息结算交付的是完整一轮讨论：AIMD 可据此正常调节门限。
      partial: false,
    };

    state.phase = 'SUMMARIZING';
    state.completedSessions += 1;
    this.invokeHandler(session);
  }

  /**
   * 把「判定不足而丢弃」的判定依据交给诊断回调。
   * 回调是纯观测口：任何异常都转交 `reportError`，绝不外溢到消息主循环。
   */
  private reportDiscard(info: DetectorDiscardInfo): void {
    if (!this.onDiscard) {
      return;
    }
    try {
      this.onDiscard(info);
    } catch (error) {
      this.reportError(error);
    }
  }

  private resetSessionTracking(state: GroupCadenceState): void {
    state.sessionStartTime = 0;
    state.sessionLastMessageTime = 0;
    state.peakRate = 0;
    state.burstCount = 0;
    state.triggerReason = '';
  }

  private invokeHandler(session: DiscussionSession): void {
    try {
      const result = this.handler(session);
      if (isPromiseLike(result)) {
        void Promise.resolve(result).catch((error: unknown) => {
          this.reportError(error);
        });
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportError(error: unknown): void {
    if (this.onError) {
      try {
        this.onError(error);
      } catch {
        // 错误处理器自身异常不再外溢，避免污染消息主循环。
      }
      return;
    }
    console.error('[patchouli-knowledge/trigger] 平息结算失败:', error);
  }

  private metrics(state: GroupCadenceState, at: number): CadenceMetrics {
    const currentRate = this.currentRate(state, at);
    const baselineRate = this.baseline.getRate(state.channelId);
    return {
      currentRate,
      baselineRate,
      baselineDeviation: this.baseline.getDeviation(state.channelId),
      burstRatio: currentRate / Math.max(baselineRate, MIN_RATE_DENOMINATOR),
      lastMessageTime: state.lastMessageTime,
      phase: state.phase,
      bufferedCount: state.buffer.length,
    };
  }

  /** 依据当前相位安排下一次「必须重新求值」的时刻。 */
  private rearm(state: GroupCadenceState): void {
    this.clearTimer(state.channelId);
    if (state.phase !== 'BURSTING' && state.phase !== 'COOLING') {
      return;
    }

    const now = this.logicalNow(state);
    let target: number | null;
    if (state.phase === 'COOLING') {
      target = state.quiescenceDeadline;
    } else {
      target = this.rateWatchTime(state);
    }
    if (target === null || !Number.isFinite(target)) {
      return;
    }

    const delay = Math.max(1, Math.min(target - now, MAX_TIMER_DELAY_MS));
    const channelId = state.channelId;
    const cancel = this.scheduler(() => {
      this.timers.delete(channelId);
      const current = this.states.get(channelId);
      if (!current) {
        return;
      }
      try {
        this.settleDue(current, this.logicalNow(current));
      } catch (error) {
        this.reportError(error);
      }
      this.rearm(current);
    }, delay);

    this.timers.set(channelId, cancel);
  }

  /**
   * BURSTING 期间的「速率回落观察点」：
   * 若无新消息，窗口内第 (n - maxCount) 老的消息滑出的时刻即进入 COOLING 的时刻。
   */
  private rateWatchTime(state: GroupCadenceState): number | null {
    const baselineRate = this.baseline.getRate(state.channelId);
    const maxCount = coolingMaxCount(state.options, baselineRate);
    const length = state.window.length;
    if (length <= maxCount) {
      return this.logicalNow(state);
    }
    const entry = state.window[length - maxCount - 1];
    if (entry === undefined) {
      return null;
    }
    return entry.at + state.options.windowSizeSeconds * 1000 + 1;
  }

  private clearTimer(channelId: string): void {
    const cancel = this.timers.get(channelId);
    if (cancel) {
      this.timers.delete(channelId);
      try {
        cancel();
      } catch (error) {
        this.reportError(error);
      }
    }
  }
}
