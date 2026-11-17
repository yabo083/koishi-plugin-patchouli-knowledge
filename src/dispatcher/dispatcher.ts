/**
 * Patchouli Knowledge —— 模型调度器
 *
 * 职责：
 * 1. 接收触发器结算出的 `DiscussionSession`，装配 Prompt 矩阵（`./prompts.ts`）；
 * 2. 通过 Node 原生 fetch 调用可插拔端点协议（`auto` 时按端点形状自动探测：
 *    Gemini 端点 → `gemini`，其余 → `responses`，都可顺延到 `chat-completions`），
 *    传输层统一处理超时 / 重试 / 输出格式降级；
 * 3. 解析模型返回的 JSON 或 Markdown，严格校验并修补为 `WikiEntry` 契约对象；
 * 4. 输出 `DispatcherResult`（`entry` / `qualityScore` / `discardReason` / `tokensUsed`）；
 * 5. 全链路降级：JSON 代码块 → 裸 JSON → Markdown 结构、字段缺失修补、非知识讨论安全舍弃。
 *
 * 模型只提供无量纲自评信号（`qualityScore` + `discardReason`）：调度器**不接收也不透传**
 * 任何触发器参数建议，物理门限由宿主侧 AIMD 控制器（`../trigger/tuning.ts`）消费这些信号。
 *
 * 红线：不出现 `: any` / `as any`；所有外部数据以 `unknown` 进入并经类型守卫收敛。
 */
import type {
  ChatMessage,
  ChatLunaInvoker,
  DiscardReason,
  DiscussionSession,
  DispatcherConfig,
  DispatcherResult,
  ModelProbeResult,
  WikiDebatePoint,
  WikiEntry,
} from '../types';
import {
  buildMessages,
  filterNoiseMessages,
  formatLocalDate,
  isNoiseMessage,
  resolveSystemPrompt,
  truncateText,
  type PromptBuildOptions,
  type PromptMessage,
} from './prompts';
import {
  DEFAULT_PROTOCOL_ID,
  isProtocolId,
  normalizeBaseURL,
  protocolUrl,
  resolveProtocolChain,
  ProtocolParseError,
  type ModelProtocol,
  type ProtocolCompletion,
  type ProtocolFormat,
  type ProtocolId,
} from './protocols';

export {
  DEFAULT_DISPATCHER_BASE_URL,
  DEFAULT_PROTOCOL_ID,
  MODEL_PROTOCOLS,
  chatCompletionsUrl,
  geminiBaseURL,
  geminiProtocol,
  geminiUrl,
  isGeminiEndpoint,
  isProtocolId,
  normalizeBaseURL,
  protocolUrl,
  resolveProtocol,
  resolveProtocolChain,
} from './protocols';
export type { ModelProtocol, ProtocolFormat, ProtocolId } from './protocols';

/* ------------------------------------------------------------------ *
 * 通道归一化（历史配置兼容）
 * ------------------------------------------------------------------ */

export type DispatcherProvider = 'chatluna' | 'custom';

/**
 * 历史 provider 值收敛：
 * - `custom` / `standalone` → `custom`（旧 standalone 直连语义）；
 * - `chatluna` / `auto` / 未知 → `chatluna`（`auto` 的「优先 ChatLuna，异常回退自定义端点」语义保留）。
 */
export function normalizeDispatcherProvider(value: unknown): DispatcherProvider {
  if (value === 'custom' || value === 'standalone') return 'custom';
  return 'chatluna';
}

/* ------------------------------------------------------------------ *
 * 一、对外运行时类型
 * ------------------------------------------------------------------ */

/** 可注入的 fetch 实现，便于离线测试与宿主代理。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DispatcherLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

/** 非契约（不属于插件配置）的运行时注入项，用于测试与宿主适配。 */
export interface DispatcherRuntimeOptions {
  /** 自定义 fetch；默认使用 Node 原生 fetch */
  fetch?: FetchLike;
  /** ChatLuna 桥接调用器（当接入 ChatLuna 体系时优先通过此调用器推理） */
  chatluna?: ChatLunaInvoker;
  /** 单次请求超时（毫秒，默认 120000；流式长推理需要更宽裕的窗口） */
  timeoutMs?: number;
  /** 可重试错误（网络/限流/5xx）的最大重试次数（默认 1） */
  maxRetries?: number;
  /** 首次重试的退避基数（毫秒，默认 800，指数退避） */
  retryDelayMs?: number;
  /** 是否请求结构化 JSON 输出（默认 true；按协议映射到 text.format 或 response_format，端点拒绝时自动降级） */
  jsonMode?: boolean;
  /** 允许注入的日志器，绝不记录消息正文与密钥 */
  logger?: DispatcherLogger;
}

/** 归一化后的输出格式三态；`structured` 走严格 JSON Schema。 */
export type ResponseFormatMode = ProtocolFormat;

export interface DispatchOptions extends PromptBuildOptions {
  /** 外部取消信号（例如插件卸载或队列清理） */
  signal?: AbortSignal;
}

export interface ParsedModelOutput {
  /** 解析出的结构；undefined 表示既非 JSON 也非可识别的 Markdown */
  payload?: Record<string, unknown>;
  source: 'json' | 'markdown' | 'none';
}

export interface EntryBuildContext {
  session: DiscussionSession;
  /** 用于日期兜底，默认取当前时间 */
  now?: number;
}

/* ------------------------------------------------------------------ *
 * 二、传输层错误（内部类型，便于区分重试与降级）
 * ------------------------------------------------------------------ */

class ModelResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelResponseError';
  }
}

class RetryableTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableTransportError';
  }
}

class JsonModeUnsupportedError extends Error {
  constructor() {
    super('端点不支持当前输出格式');
    this.name = 'JsonModeUnsupportedError';
  }
}

/**
 * 端点明确不认识当前协议（路由不存在 / 方法不支持 / 路径非法）。
 *
 * 这是自动探测链**唯一**的顺延条件；凭据错误、限流、5xx、网络错误与输出格式降级
 * 都不会切换协议。
 */
class ProtocolUnsupportedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`端点不支持当前协议（HTTP ${status}）`);
    this.name = 'ProtocolUnsupportedError';
    this.status = status;
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super('请求已被取消');
    this.name = 'RequestAbortedError';
  }
}

/* ------------------------------------------------------------------ *
 * 三、类型守卫与通用工具
 * ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function toText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const matched = /[-+]?\d+(?:\.\d+)?/u.exec(value);
    if (matched) {
      const parsed = Number(matched[0]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/**
 * 归一化模型的知识密度评分：输出恒在 `[0,1]`。
 * 容忍百分制（`[10,100]` 自动除以 100）与数字字符串；不可解析时返回 undefined。
 */
export function normalizeQualityScore(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  if (parsed === undefined) return undefined;
  const scaled = parsed >= 10 && parsed <= 100 ? parsed / 100 : parsed;
  return Math.round(clampNumber(scaled, 0, 1) * 1000) / 1000;
}

/**
 * 归一化舍弃归因（容忍中文/英文自由文本）。
 * 该值决定宿主 AIMD 的收紧方向，因此必须收敛到三选一枚举；未知归因按 LOW_DENSITY 处理。
 */
export function normalizeDiscardReason(value: unknown): DiscardReason {
  const text = (toText(value) ?? '').toLowerCase();
  if (/noise|spam|repeat|flood|复读|刷屏|发癫|灌水|表情|噪声|噪音/u.test(text)) return 'NOISE_SPAM';
  if (/fragment|interrupt|truncat|碎片|打断|截断|切太早|过早/u.test(text)) return 'FRAGMENTED';
  return 'LOW_DENSITY';
}

/** 按别名顺序取第一个非空字段。 */
function pickField(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const value = record[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  return '未知错误';
}

function redactSecrets(text: string, secret?: string): string {
  let output = text.replace(/sk-[A-Za-z0-9_-]{8,}/gu, 'sk-***');
  if (secret && secret.length >= 4) output = output.split(secret).join('***');
  return output;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** 列表字段容错：数组、换行分隔字符串、序号对象（`{"0": ...}`）都可以收敛为字符串数组。 */
function toStringList(value: unknown, maxItems: number, maxLength: number): string[] {
  const candidates: unknown[] = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/\r?\n+/u)
      : asRecord(value)
        ? Object.values(value as Record<string, unknown>)
        : [];
  const items: string[] = [];
  for (const candidate of candidates) {
    const text = toText(candidate);
    if (!text) continue;
    items.push(truncateText(text, maxLength));
    if (items.length >= maxItems) break;
  }
  return dedupeStrings(items);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new RequestAbortedError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new RequestAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/* ------------------------------------------------------------------ *
 * 四、端点与配置归一化
 * ------------------------------------------------------------------ */

export const DEFAULT_TEMPERATURE = 0.35;
export const DEFAULT_MAX_TOKENS = 2_048;
export const DEFAULT_TIMEOUT_MS = 120_000;
/** 模型未给出可解析评分时的中性值（不触发 AIMD 的放宽分支）。 */
export const DEFAULT_QUALITY_SCORE = 0.5;
/** 契约校验未通过时的默认追加重试次数（每次重试 = 一次完整模型调用）。 */
export const DEFAULT_CONTRACT_RETRIES = 1;

/**
 * 契约重试的强化指令（追加在原始对话之后）。
 *
 * 字段名用「逐字符」列白，并显式点名 leet / 同形替换 / 下划线 / 中文键名四类畸形——
 * 实测端点会把 `shouldDiscard` 写成 `sh0vldD1sc4rd`，仅说「请输出 JSON」完全无效。
 */
export const CONTRACT_REPAIR_INSTRUCTIONS = [
  '按要求重新输出，逐条满足下列约束：',
  '1. 只输出一个 JSON 对象（可包在 ```json 围栏内），不要输出任何解释、标题、寒暄或正文。',
  '2. 键名必须逐字符等于下列英文键。禁止 leet 替换（0/o、1/i、3/e、4/a、5/s、7/t）、禁止同形替换（u/v、l/i）、禁止下划线或驼峰改写、禁止中文键名、禁止大小写变形：',
  '   shouldDiscard, discardReason, isKnowledge, qualityScore, title, summary, background, narrative, status, tags, participants, debateMatrix, consensus, openQuestions, glossary, keyQuotes, parameterFeedback',
  '3. 嵌套键名：debateMatrix 条目 = viewpoint / proponents / arguments / opponents / counterArguments；glossary 条目 = term / note；keyQuotes 条目 = text / author。',
  '4. status 只能取 open / tentative / settled 之一。',
  '5. 若这一轮不值得沉淀：shouldDiscard 必须为 true 且 discardReason 非空（NOISE_SPAM / LOW_DENSITY / FRAGMENTED / OFF_TOPIC），其余字段可为空数组。',
  '6. 若值得沉淀：summary 与 narrative 至少一项非空，且 debateMatrix / consensus / openQuestions / keyQuotes 至少一项非空。',
].join('\n');

function resolveApiKey(configKey?: string): string | undefined {
  const direct = configKey?.trim();
  if (direct) return direct;
  const fromEnv = process.env.PATCHOULI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

/* ------------------------------------------------------------------ *
 * 五、输出解析：JSON 优先，Markdown 降级
 * ------------------------------------------------------------------ */

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** 从首个 `{` 起做括号配对（跳过字符串内与转义后的括号）。 */
function extractBalancedObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let cursor = start; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, cursor + 1);
    }
  }
  return undefined;
}

function extractJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  const fencePattern = /```(?:json|JSON)?\s*\n?([\s\S]*?)```/gu;
  let match: RegExpExecArray | null = fencePattern.exec(text);
  while (match !== null) {
    const body = match[1].trim();
    if (body.length > 0) candidates.push(body);
    match = fencePattern.exec(text);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) candidates.push(trimmed);
  const balanced = extractBalancedObject(text);
  if (balanced && !candidates.includes(balanced)) candidates.push(balanced);
  return candidates;
}

type SectionKey =
  | 'title'
  | 'summary'
  | 'background'
  | 'matrix'
  | 'participants'
  | 'consensus'
  | 'open'
  | 'quotes'
  | 'quality'
  | 'tags'
  | 'status'
  | 'discard'
  | 'narrative'
  | 'glossary'
  | 'other';

const SECTION_MATCHERS: ReadonlyArray<{ key: SectionKey; pattern: RegExp }> = [
  { key: 'status', pattern: /状态|status/iu },
  { key: 'narrative', pattern: /讨论脉络|主题综述|脉络|narrative/iu },
  { key: 'glossary', pattern: /名词注|术语|glossary|terminology/iu },
  { key: 'title', pattern: /标题|title/iu },
  { key: 'summary', pattern: /摘要|概要|一句话|总结|summary|tl;?dr/iu },
  { key: 'background', pattern: /背景|起因|语境|background|context/iu },
  { key: 'matrix', pattern: /观点|立场|阵营|矩阵|碰撞|交锋|辩论|debate|matrix|viewpoint/iu },
  { key: 'participants', pattern: /参与者|参与群友|发言人|participants?|出席者|speakers?/iu },
  { key: 'consensus', pattern: /共识|结论|一致|consensus|conclusion/iu },
  { key: 'open', pattern: /未决|开放问题|待解|遗留|分歧|open\s*question|unresolved/iu },
  { key: 'quotes', pattern: /原话|原句|引语|金句|关键发言|quote/iu },
  { key: 'quality', pattern: /知识密度|密度评分|质量评分|自评|quality|score/iu },
  { key: 'tags', pattern: /标签|tags?/iu },
  { key: 'discard', pattern: /舍弃|丢弃|discard/iu },
];

function classifyHeading(text: string): SectionKey | undefined {
  for (const matcher of SECTION_MATCHERS) {
    if (matcher.pattern.test(text)) return matcher.key;
  }
  return undefined;
}

function splitInlineList(text: string): string[] {
  return text
    .split(/[、,，;；/]/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 8);
}

function stripBullet(line: string): string {
  const matched = /^(?:[-*+]|\d+[.)])\s+(.*)$/u.exec(line);
  return matched ? matched[1].trim() : line.trim();
}

function parseQuoteLine(input: string): { author: string; quote: string } | undefined {
  const line = input.replace(/^>\s*/u, '').trim();
  if (!line) return undefined;

  const authorFirst = /^(.{1,40}?)\s*[:：]\s*[「“"](.+)[」”"]$/u.exec(line);
  if (authorFirst) {
    const author = authorFirst[1].trim();
    const quote = authorFirst[2].trim();
    if (quote) return { author: author || '未署名', quote };
  }

  const quoteFirst = /^[「“"']?(.+?)[」”"']?\s*(?:——|—|–|--|by)\s*(.+)$/u.exec(line);
  if (quoteFirst) {
    const quote = quoteFirst[1].trim();
    const author = quoteFirst[2].trim();
    if (quote) return { author: author || '未署名', quote };
  }

  const bare = line.replace(/^[「“"']+|[」”"']+$/gu, '').trim();
  return bare.length >= 4 ? { author: '未署名', quote: bare } : undefined;
}

function assignDebateLine(point: WikiDebatePoint, line: string): void {
  const proponents = /^(?:支持者|提出者|主张者|拥护者|阵营|proponents?)\s*[:：]\s*(.+)$/iu.exec(line);
  if (proponents) {
    point.proponents.push(...splitInlineList(proponents[1]));
    return;
  }
  const opponents = /^(?:质疑者|反驳者|反对者|反对方|opponents?|challengers?|critics?|dissenters?)\s*[:：]\s*(.+)$/iu.exec(line);
  if (opponents) {
    (point.opponents ??= []).push(...splitInlineList(opponents[1]));
    return;
  }
  const argument = /^(?:论据|论证|理由|依据|支撑|arguments?)\s*[:：]\s*(.+)$/iu.exec(line);
  if (argument) {
    point.arguments.push(argument[1].trim());
    return;
  }
  const counter = /^(?:反驳|质疑|反对|反方|counter(?:Arguments?)?)\s*[:：]\s*(.+)$/iu.exec(line);
  if (counter) {
    (point.counterArguments ??= []).push(counter[1].trim());
    return;
  }
  point.arguments.push(line);
}

/**
 * Markdown 降级解析：识别常见中文/英文小节标题，抽取词条要素、舍弃归因与知识密度评分。
 * 结构完全不匹配时返回 undefined。
 */
export function parseMarkdownAnalysis(text: string): Record<string, unknown> | undefined {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  const result: Record<string, unknown> = {};
  const summary: string[] = [];
  const background: string[] = [];
  const narrative: string[] = [];
  const glossaryLines: string[] = [];
  const consensus: string[] = [];
  const openQuestions: string[] = [];
  const participants: string[] = [];
  const tags: string[] = [];
  const points: WikiDebatePoint[] = [];
  const quotes: Array<{ author: string; quote: string }> = [];
  let qualityScore: number | undefined;

  let section: SectionKey = 'other';
  let matrixLevel = 0;
  let currentPoint: WikiDebatePoint | undefined;
  let sawStructure = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(line);
    if (heading) {
      const level = heading[1].length;
      const headingText = heading[2].trim();

      if (section === 'matrix' && level > matrixLevel) {
        currentPoint = {
          viewpoint:
            headingText.replace(/^(?:观点|立场|阵营)\s*[一二三四五六七八九十\d]*\s*[:：]\s*/u, '').trim() ||
            headingText,
          proponents: [],
          arguments: [],
        };
        points.push(currentPoint);
        sawStructure = true;
        continue;
      }

      const key = classifyHeading(headingText);
      if (key) {
        section = key;
        if (key === 'matrix') {
          matrixLevel = level;
          currentPoint = undefined;
        }
        if (key === 'title') {
          const value = headingText.replace(/^.*?[:：]\s*/u, '').trim();
          if (value && !/^标题$/u.test(value)) result.title = value;
        }
        if (key === 'discard') {
          const inlineReason = headingText.split(/[:：]/u).slice(1).join('：').trim();
          if (inlineReason && !/不适用|无需|否|false|正常沉淀/iu.test(inlineReason)) {
            result.discardReason = normalizeDiscardReason(inlineReason);
            result.shouldDiscard = true;
          }
        }
        sawStructure = true;
        continue;
      }

      if (level === 1 && typeof result.title !== 'string') {
        result.title = headingText;
        section = 'title';
        sawStructure = true;
        continue;
      }
      section = 'other';
      continue;
    }

    const bullet = /^(?:[-*+]|\d+[.)])\s+/u.test(line);
    const body = stripBullet(line);

    switch (section) {
      case 'title':
        if (typeof result.title !== 'string') result.title = body;
        break;
      case 'summary':
        summary.push(body);
        break;
      case 'background':
        background.push(body);
        break;
      case 'narrative':
        narrative.push(body);
        break;
      case 'glossary':
        glossaryLines.push(body);
        break;
      case 'consensus':
        consensus.push(body);
        break;
      case 'participants':
        participants.push(...splitInlineList(body.replace(/\[\[|\]\]/gu, '')));
        break;
      case 'open':
        openQuestions.push(body);
        break;
      case 'tags':
        tags.push(...splitInlineList(body.replace(/^#/u, '')));
        break;
      case 'status': {
        const status = normalizeStatus(body);
        if (status) result.status = status;
        break;
      }
      case 'discard': {
        if (!/不适用|无需|否|false|正常沉淀/iu.test(body)) {
          if (typeof result.discardReason !== 'string') result.discardReason = normalizeDiscardReason(body);
          result.shouldDiscard = true;
        }
        break;
      }
      case 'quotes': {
        const looksLikeQuote = bullet || body.startsWith('>') || /^[「“"]/u.test(body);
        if (!looksLikeQuote) break;
        const parsedQuote = parseQuoteLine(line);
        if (parsedQuote) quotes.push(parsedQuote);
        break;
      }
      case 'matrix': {
        if (!currentPoint) {
          currentPoint = { viewpoint: '整体交锋', proponents: [], arguments: [] };
          points.push(currentPoint);
        }
        assignDebateLine(currentPoint, body);
        break;
      }
      case 'quality': {
        const parsed = normalizeQualityScore(body);
        if (parsed !== undefined) qualityScore = parsed;
        break;
      }
      default:
        break;
    }
  }

  if (summary.length > 0) result.summary = truncateText(summary.join(' '), 300);
  if (background.length > 0) result.background = truncateText(background.join(' '), 800);
  if (narrative.length > 0) result.narrative = narrative.join('\n\n');
  if (glossaryLines.length > 0) {
    const glossary = glossaryLines
      .map((line) => /^\*\*(.+?)\*\*\s*[:：]\s*(.+)$/u.exec(line) ?? /^(.+?)\s*[:：]\s*(.+)$/u.exec(line))
      .map((match) => (match ? { term: match[1].trim(), note: match[2].trim() } : undefined))
      .filter((item): item is { term: string; note: string } => item !== undefined);
    if (glossary.length > 0) result.glossary = glossary;
  }
  if (consensus.length > 0) result.consensus = consensus;
  if (openQuestions.length > 0) result.openQuestions = openQuestions;
  if (participants.length > 0) result.participants = dedupeStrings(participants);
  if (tags.length > 0) result.tags = dedupeStrings(tags);
  if (points.length > 0) result.debateMatrix = points;
  if (quotes.length > 0) result.keyQuotes = quotes;
  if (qualityScore !== undefined) result.qualityScore = qualityScore;

  if (!sawStructure && points.length === 0 && quotes.length === 0) return undefined;
  return result;
}

/** 解析模型原始输出：JSON（代码块/裸对象）优先，失败后降级到 Markdown 结构。 */
export function parseModelOutput(text: string): ParsedModelOutput {
  const raw = typeof text === 'string' ? text.replace(/^\uFEFF/u, '') : '';
  if (!raw.trim()) return { source: 'none' };

  for (const candidate of extractJsonCandidates(raw)) {
    const parsed = tryParseJson(candidate);
    const record = asRecord(parsed);
    if (record) return { payload: normalizeModelPayloadKeys(record), source: 'json' };
  }

  const markdown = parseMarkdownAnalysis(raw);
  if (markdown) return { payload: normalizeModelPayloadKeys(markdown), source: 'markdown' };
  return { source: 'none' };
}

/* ------------------------------------------------------------------ *
 * 五·五、输出键名归一化（leet / 同形替换 / 大小写收敛）
 *
 * 实测端点（`long.moyuu.cc` + `gemini-4-hydrogen`）会把契约字段名写成
 * `sh0vldD1sc4rd` / `qv4l1tySc0r3` / `d3b4t3M4tr1x`，并把 `u` 写成 `v`
 * （`st4tvs`、`c0ns3nsvs`）。JSON 合法、字段一个都读不到 → 整轮被判「无知识要素」。
 *
 * 这里在解析入口做确定性归一化：**只改键名，不改任何值**；匹配不到已知字段的键
 * 原样保留（绝不猜测语义）。归一化对比较双方施加同一套折叠（0/o、3/e、1/i、4/a、
 * u/v、l/i），因此折叠不会制造歧义。
 * ------------------------------------------------------------------ */

/** 契约可识别键名的全集（`pickField` 实际会读的名字 + 常见别名）。 */
const CONTRACT_KEYS: readonly string[] = [
  'shouldDiscard',
  'discardReason',
  'isKnowledge',
  'qualityScore',
  'title',
  'summary',
  'background',
  'narrative',
  'status',
  'tags',
  'participants',
  'debateMatrix',
  'consensus',
  'openQuestions',
  'glossary',
  'keyQuotes',
  'parameterFeedback',
  'metadata',
  'id',
  'date',
  'isNoise',
  'knowledgeDensity',
  'viewpoint',
  'proponents',
  'supporters',
  'arguments',
  'opponents',
  'counterArguments',
  'rebuttals',
  'text',
  'author',
  'term',
  'note',
  'question',
  'context',
  'definition',
  'meaning',
  'quote',
];

/** 单侧折叠：小写 → 去非字母数字 → leet 数字还原 → 同形字母归一。 */
function foldContractKey(key: string): string {
  return key
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '')
    .replace(/4/gu, 'a')
    .replace(/0/gu, 'o')
    .replace(/3/gu, 'e')
    .replace(/1/gu, 'i')
    .replace(/5/gu, 's')
    .replace(/7/gu, 't')
    .replace(/8/gu, 'b')
    .replace(/9/gu, 'g')
    .replace(/v/gu, 'u')
    .replace(/l/gu, 'i');
}

const CONTRACT_KEY_INDEX: ReadonlyMap<string, string> = (() => {
  const index = new Map<string, string>();
  for (const key of CONTRACT_KEYS) {
    const folded = foldContractKey(key);
    if (!index.has(folded)) index.set(folded, key);
  }
  return index;
})();

/** 有界编辑距离（超过 `budget` 直接返回 `budget + 1`，避免全表 DP）。 */
function boundedEditDistance(a: string, b: string, budget: number): number {
  if (Math.abs(a.length - b.length) > budget) return budget + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * 畸变键名 → 契约键名；识别不出时返回 `undefined`（调用方保留原键）。
 *
 * 顺序：折叠后精确命中 → 有界模糊匹配（长度 ≥6 允许 1 处差异，≥12 允许 2 处，
 * 且最近命中必须唯一——并列即放弃，不做猜测）。
 */
export function canonicalizeContractKey(raw: string): string | undefined {
  const folded = foldContractKey(raw);
  if (!folded) return undefined;
  const exact = CONTRACT_KEY_INDEX.get(folded);
  if (exact) return exact;
  if (folded.length < 6) return undefined;
  const budget = folded.length >= 12 ? 2 : 1;
  let best: string | undefined;
  let bestDistance = budget + 1;
  let tied = false;
  for (const [candidate, original] of CONTRACT_KEY_INDEX) {
    const distance = boundedEditDistance(folded, candidate, budget);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = original;
      tied = false;
    } else if (distance === bestDistance) {
      tied = true;
    }
  }
  return bestDistance <= budget && !tied ? best : undefined;
}

/**
 * 递归归一化模型输出的对象键名（最深 3 层，覆盖矩阵条目 / 名词注 / 引语条目）。
 *
 * 同一层归一化后撞名时保留先到者：模型输出出现重复语义键本身就是畸形输入，
 * 后到者无法判断是否更可信，丢弃比覆盖安全。
 */
export function normalizeModelPayloadKeys<T>(value: T, depth = 0): T {
  if (depth > 3 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeModelPayloadKeys(item, depth + 1)) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    const target = canonicalizeContractKey(key) ?? key;
    if (target in output) continue;
    output[target] = normalizeModelPayloadKeys(item, depth + 1);
  }
  return output as unknown as T;
}

/* ------------------------------------------------------------------ *
 * 六、契约对象构造与字段修补
 * ------------------------------------------------------------------ */

function readDiscardSignal(payload: Record<string, unknown>): DiscardReason | undefined {
  const flag = pickField(payload, ['shouldDiscard', 'should_discard', 'discard', 'isNoise', 'is_noise']);
  const knowledge = pickField(payload, [
    'isKnowledge',
    'is_knowledge',
    'isKnowledgeDiscussion',
    'knowledgeable',
  ]);
  const reason = pickField(payload, ['discardReason', 'discard_reason', 'reason', '舍弃原因', '舍弃理由']);

  const flagIsTrue =
    flag === true || (typeof flag === 'string' && /^(?:true|yes|1|是|舍弃|丢弃)$/iu.test(flag.trim()));
  const knowledgeIsFalse =
    knowledge === false ||
    knowledge === 0 ||
    (typeof knowledge === 'string' && /^(?:false|no|0|否|不是|无)$/iu.test(knowledge.trim()));

  if (!flagIsTrue && !knowledgeIsFalse) return undefined;
  return normalizeDiscardReason(reason);
}

/** 读取模型自评的知识密度（0~1）；缺失或不可解析时返回 undefined。 */
function readQualityScore(payload: Record<string, unknown>): number | undefined {
  return normalizeQualityScore(
    pickField(payload, [
      'qualityScore',
      'quality_score',
      'knowledgeDensity',
      'densityScore',
      '知识密度评分',
      '质量评分',
      '评分',
    ]),
  );
}

function coerceDebatePoints(value: unknown): WikiDebatePoint[] {
  const points: WikiDebatePoint[] = [];
  for (const candidate of asArray(value)) {
    if (points.length >= 8) break;
    const record = asRecord(candidate);
    if (!record) {
      const text = toText(candidate);
      if (text) points.push({ viewpoint: truncateText(text, 200), proponents: [], arguments: [] });
      continue;
    }
    const viewpoint = truncateText(
      toText(pickField(record, ['viewpoint', 'stance', 'title', '观点', '立场', '主张', '主题'])) ?? '',
      200,
    );
    const proponents = toStringList(
      pickField(record, ['proponents', 'supporters', '支持者', '提出者', '主张者', '阵营']),
      8,
      40,
    );
    const supporting = toStringList(
      pickField(record, ['arguments', 'points', '论据', '论证', '理由', '依据']),
      8,
      300,
    );
    const counter = toStringList(
      pickField(record, ['counterArguments', 'counter_arguments', 'rebuttals', '反驳', '质疑', '反对']),
      8,
      300,
    );
    const opponents = toStringList(
      pickField(record, [
        'opponents',
        'opponent',
        'challengers',
        'critics',
        'dissenters',
        '质疑者',
        '反驳者',
        '反对方',
        '反对者',
      ]),
      8,
      40,
    );
    if (!viewpoint && supporting.length === 0 && counter.length === 0 && opponents.length === 0) continue;
    const point: WikiDebatePoint = {
      viewpoint: viewpoint || truncateText(supporting[0] ?? counter[0] ?? opponents[0], 200),
      proponents,
      arguments: supporting,
    };
    if (opponents.length > 0) point.opponents = opponents;
    if (counter.length > 0) point.counterArguments = counter;
    points.push(point);
  }
  return points;
}

/** 词条主体叙事的上限（字符）。 */
const NARRATIVE_MAX_CHARS = 4_000;
/** 名词注条目上限与字段长度上限。 */
const GLOSSARY_MAX_ITEMS = 8;
const GLOSSARY_TERM_MAX_CHARS = 24;
const GLOSSARY_NOTE_MAX_CHARS = 160;

/**
 * 归一化讨论脉络 / 主题综述正文：保留段落空行（`\r\n` 归一、≥3 个换行折叠为段落分隔），
 * 不做单行化截断，只在超长时按字符数截断。供沉淀词条与主题综述共用。
 */
export function coerceNarrative(value: unknown): string {
  const raw = toText(value);
  if (!raw) return '';
  const normalized = raw
    .replace(/\r\n?/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return normalized.length > NARRATIVE_MAX_CHARS ? normalized.slice(0, NARRATIVE_MAX_CHARS).trimEnd() : normalized;
}

/**
 * 归一化名词注：只收 `{term, note}`（容忍 `词` / `释义` 键）对象，缺字段的条目丢弃；
 * term ≤24 字、note ≤160 字，按 term 去重，最多保留 8 条。供沉淀词条与主题聚合共用。
 */
export function coerceGlossary(value: unknown): NonNullable<WikiEntry['glossary']> {
  const items: NonNullable<WikiEntry['glossary']> = [];
  const seen = new Set<string>();
  for (const candidate of asArray(value)) {
    if (items.length >= GLOSSARY_MAX_ITEMS) break;
    const record = asRecord(candidate);
    if (!record) continue;
    const term = truncateText(toText(pickField(record, ['term', 'word', 'name', '词', '名词', '术语'])) ?? '', GLOSSARY_TERM_MAX_CHARS);
    const note = truncateText(toText(pickField(record, ['note', 'meaning', 'definition', '释义', '含义', '解释'])) ?? '', GLOSSARY_NOTE_MAX_CHARS);
    if (!term || !note || seen.has(term)) continue;
    seen.add(term);
    items.push({ term, note });
  }
  return items;
}

function coerceKeyQuotes(value: unknown): WikiEntry['keyQuotes'] {
  const items: WikiEntry['keyQuotes'] = [];
  const candidates = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/\r?\n+/u)
      : [];
  for (const candidate of candidates) {
    if (items.length >= 5) break;
    if (typeof candidate === 'string') {
      const quote = truncateText(candidate, 300);
      if (quote) items.push({ author: '未署名', quote });
      continue;
    }
    const record = asRecord(candidate);
    if (!record) continue;
    const quote = truncateText(
      toText(pickField(record, ['quote', 'text', '原话', '发言', 'content'])) ?? '',
      300,
    );
    if (!quote) continue;
    const author = truncateText(
      toText(pickField(record, ['author', 'speaker', 'userName', '作者', '发言人'])) ?? '未署名',
      40,
    );
    const context = toText(pickField(record, ['context', '背景', '语境', 'scene']));
    items.push(context ? { author, quote, context: truncateText(context, 160) } : { author, quote });
  }
  return items;
}

function normalizeStatus(value: unknown): WikiEntry['status'] | undefined {
  const text = toText(value)?.toLowerCase();
  if (!text) return undefined;
  if (/未决|未确认|争议|unresolved|open/u.test(text)) return 'open';
  if (/verified|confirmed|已确认|确认|定论|公认/u.test(text)) return 'verified';
  if (/tentative|pending|暂定|待定|初步|暂时/u.test(text)) return 'tentative';
  return undefined;
}

function isIsoDate(value: string): boolean {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!matched) return false;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function resolveDate(payload: Record<string, unknown>, session: DiscussionSession, now: number): string {
  const raw = toText(pickField(payload, ['date', '日期', 'createdAt', 'created_at']))?.replace(/[/.]/gu, '-');
  if (raw && isIsoDate(raw)) return raw;
  const endTime = typeof session.endTime === 'number' && session.endTime > 0 ? session.endTime : now;
  return formatLocalDate(endTime);
}

function sanitizeEntryId(value: unknown): string | undefined {
  const text = toText(value);
  if (!text) return undefined;
  const id = text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 96)
    .replace(/-+$/u, '');
  return id.length > 0 ? id : undefined;
}

function buildEntryId(date: string, title: string, sessionId: string): string {
  const words = title.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  let slug = words.slice(0, 5).join('-');
  if (!slug) {
    const compactId = sessionId.toLowerCase().replace(/[^a-z0-9]+/gu, '').slice(0, 10);
    slug = compactId ? `session-${compactId}` : 'discussion';
  }
  return `${date}-${slug}`.slice(0, 96).replace(/-+$/u, '');
}

function resolveStatus(
  payload: Record<string, unknown>,
  consensus: readonly string[],
): WikiEntry['status'] {
  return normalizeStatus(pickField(payload, ['status', '状态'])) ?? (consensus.length > 0 ? 'tentative' : 'open');
}

function deriveTitle(summary: string, session: DiscussionSession, date: string): string {
  const headline = summary.split(/[，。；;,、!?！？\n]/u)[0]?.trim();
  if (headline && headline.length >= 2) return truncateText(headline, 30);
  const firstMessage = (Array.isArray(session.messages) ? session.messages : []).find(
    (message: ChatMessage) => typeof message.content === 'string' && message.content.trim().length > 0,
  );
  if (firstMessage) {
    const snippet = truncateText(firstMessage.content, 30);
    if (snippet && !isNoiseMessage(snippet)) return snippet;
  }
  return `群聊讨论沉淀 · ${date}`;
}

/**
 * 从会话消息推导发言人名单（按首次有效发言顺序去重）。
 * 只统计清洗后仍有实质内容的消息，避免签到/表情党污染「Participants」名单。
 */
function deriveParticipants(session: DiscussionSession): string[] {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const speakers: string[] = [];
  for (const message of filterNoiseMessages(messages)) {
    const identity = truncateText(message.userName || message.userId || '', 40);
    if (!identity) continue;
    speakers.push(identity);
  }
  return dedupeStrings(speakers).slice(0, 40);
}

function buildFallbackBackground(session: DiscussionSession, date: string): string {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const participants = deriveParticipants(session);
  const reason = session.triggerReason || '消息频率突发';
  const channel = session.channelId || '未知频道';
  return `${date} 于频道 ${channel} 发生的一次讨论（触发缘由：${reason}），共 ${messages.length} 条消息、${participants.length} 位参与者。`;
}

function buildMetadata(session: DiscussionSession): WikiEntry['metadata'] {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const participants = new Set<string>();
  for (const message of messages) {
    const identity = message.userId || message.userName;
    if (identity) participants.add(identity);
  }
  const startTime = typeof session.startTime === 'number' ? session.startTime : 0;
  const endTime = typeof session.endTime === 'number' ? session.endTime : startTime;
  const durationMinutes = endTime > startTime ? Math.round((endTime - startTime) / 60_000) : 0;
  const peakRate =
    typeof session.peakRate === 'number' && Number.isFinite(session.peakRate)
      ? Math.round(session.peakRate * 100) / 100
      : 0;
  return {
    messageCount: messages.length,
    participantCount: participants.size,
    durationMinutes,
    peakRate,
  };
}

/**
 * 将模型输出修补为 `WikiEntry`：
 * - 缺 title / background / tags 时用会话事实兜底；
 * - 缺 id 时按「日期 + 英文 slug」生成；缺 status 时按共识有无推断；
 * - 所有列表字段做去重、截断、上限裁剪；
 * - 完全没有任何知识要素时返回 undefined（调用方据此安全舍弃）。
 */
export function buildWikiEntry(
  payload: Record<string, unknown>,
  context: EntryBuildContext,
): WikiEntry | undefined {
  const { session } = context;
  const now = typeof context.now === 'number' && Number.isFinite(context.now) ? context.now : Date.now();
  const date = resolveDate(payload, session, now);

  const debateMatrix = coerceDebatePoints(
    pickField(payload, ['debateMatrix', 'debate_matrix', 'debatePoints', '观点矩阵', '碰撞矩阵', '辩论矩阵']),
  );
  const consensus = toStringList(pickField(payload, ['consensus', '共识', '结论', 'conclusions']), 12, 300);
  const openQuestions = toStringList(
    pickField(payload, ['openQuestions', 'open_questions', 'unresolved', '未决问题', '开放问题', '待探索问题']),
    12,
    300,
  );
  const keyQuotes = coerceKeyQuotes(
    pickField(payload, ['keyQuotes', 'key_quotes', 'quotes', '关键发言', '精彩原话', '原句采撷']),
  );
  const summary = truncateText(toText(pickField(payload, ['summary', '摘要', '一句话摘要', 'tl;dr'])) ?? '', 300);
  const narrative = coerceNarrative(pickField(payload, ['narrative', '讨论脉络', '脉络', '叙述']));
  const glossary = coerceGlossary(pickField(payload, ['glossary', 'terms', '名词注', '术语']));

  const hasSubstance =
    summary.length > 0 ||
    narrative.length > 0 ||
    debateMatrix.length > 0 ||
    consensus.length > 0 ||
    openQuestions.length > 0 ||
    keyQuotes.length > 0;
  if (!hasSubstance) return undefined;

  const title = truncateText(
    toText(pickField(payload, ['title', '标题', 'name'])) ?? deriveTitle(summary, session, date),
    80,
  );
  const background = truncateText(
    toText(pickField(payload, ['background', '背景', 'context', '起因'])) ??
      buildFallbackBackground(session, date),
    800,
  );
  const rawTags = toStringList(pickField(payload, ['tags', '标签', 'keywords']), 8, 24).map((tag) =>
    tag.replace(/^#+/u, '').trim(),
  );
  const tags = dedupeStrings(rawTags.filter((tag) => tag.length > 0));
  const id = sanitizeEntryId(pickField(payload, ['id', 'entryId', 'identifier', '词条ID'])) ??
    buildEntryId(date, title, session.sessionId);

  // 发言人全链路：模型给出的名单优先，再与会话事实合并去重，
  // 防止模型漏人导致词条头部「Participants」不完整。
  const modelParticipants = toStringList(
    pickField(payload, [
      'participants',
      'participantNames',
      'speakers',
      '参与者',
      '参与群友',
      '发言人',
      '出席者',
    ]),
    40,
    40,
  );
  const participants = dedupeStrings([...modelParticipants, ...deriveParticipants(session)]).slice(0, 40);
  const metadata = buildMetadata(session);
  if (participants.length > 0) metadata.participantCount = participants.length;

  return {
    id,
    title,
    channelId: session.channelId || '',
    date,
    status: resolveStatus(payload, consensus),
    tags: tags.length > 0 ? tags : ['群聊讨论'],
    summary,
    background,
    participants,
    debateMatrix,
    consensus,
    openQuestions,
    keyQuotes,
    metadata,
    ...(narrative.length > 0 ? { narrative } : {}),
    ...(glossary.length > 0 ? { glossary } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * 八、响应体提取
 *
 * 具体形状由 `this.protocol.parse()` 负责；调度器只消费统一的三字段结果。
 * ------------------------------------------------------------------ */

interface CompletionResponse extends ProtocolCompletion {}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const body = await response.text();
    return truncateText(body.replace(/\s+/gu, ' '), 300);
  } catch {
    return '';
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/**
 * 400 里的凭据错误：Gemini 的 `API key not valid` 之类即便文案含 not found / invalid
 * 也绝不视为「协议缺失」，否则一次配错密钥会白跑整条探测链。
 */
const CREDENTIAL_REJECTION_PATTERN =
  /(api[ _-]?key not valid|api_key_invalid|invalid api key|incorrect api key|unauthenticated|permission denied)/iu;

/** 端点不实现该路由的形状文案（new-api / one-api / 各厂商网关的常见措辞）。 */
const UNSUPPORTED_ENDPOINT_PATTERN =
  /(unknown url|unknown endpoint|unknown method|no route|not found|not_found|unsupported|not supported|invalid endpoint|invalid url|does not exist|unrecognized)/iu;

/* ------------------------------------------------------------------ *
 * 九、调度器
 * ------------------------------------------------------------------ */

/**
 * 帕秋莉的模型调度器。
 *
 * ```ts
 * const dispatcher = new ModelDispatcher({ model: 'gpt-4o-mini', apiKey, baseURL });
 * const result = await dispatcher.dispatch(session);
 * if (result.success && result.entry) await wiki.write(result.entry);
 * // 宿主 AIMD 控制器消费 result.discardReason / result.qualityScore
 * ```
 */
export class ModelDispatcher {
  /**
   * 当前生效协议的实际端点（字段名为兼容旧调用方保留）。
   * 自动探测成功后随生效协议变化；Gemini 的 URL 内嵌模型名。
   */
  get chatUrl(): string {
    return protocolUrl(this.activeProtocol, this.config.baseURL, this.model);
  }

  /** 当前生效的端点协议 id；尚未发出任何请求时为主候选（Gemini 端点 → `gemini`，否则 `responses`）。 */
  get protocolId(): ProtocolId {
    return this.activeProtocol.id;
  }

  /** 显式模型标识；留空 = 继承 ChatLuna 平台默认模型 */
  readonly model: string;
  readonly temperature: number;
  readonly maxTokens: number;

  /** 自动探测链：链首为主候选，顺延只在「协议不被端点支持」时发生。 */
  private readonly protocolChain: readonly ModelProtocol[];
  /** 当前生效协议（探测成功后固定，后续请求直接复用）。 */
  private activeProtocol: ModelProtocol;
  private readonly apiKey?: string;
  /** 配置对象的实时引用：系统提示词（尤其是 `customSystemPrompt`）必须随热更新即时生效。 */
  private readonly config: DispatcherConfig;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  /** 契约校验未通过时的追加重试次数（0 = 不重试）。 */
  private readonly contractRetries: number;
  private readonly responseFormat: ResponseFormatMode;
  private readonly logger?: DispatcherLogger;
  private readonly provider: DispatcherProvider;
  private readonly chatlunaInvoker?: ChatLunaInvoker;
  constructor(config: DispatcherConfig, runtime: DispatcherRuntimeOptions = {}) {
    // 模型标识允许留空：ChatLuna 模式下留空即继承平台的默认模型（config.defaultModel），
    // 只有回退到自定义端点时才必须具备显式模型（见 complete()）。
    this.model = typeof config.model === 'string' ? config.model.trim() : '';
    this.logger = runtime.logger;
    const chain = resolveProtocolChain({
      baseURL: config.baseURL,
      model: this.model,
      protocol: config.protocol,
    });
    this.protocolChain = chain;
    this.activeProtocol = chain[0];
    if (config.protocol !== undefined && config.protocol !== 'auto' && !isProtocolId(config.protocol)) {
      this.logger?.warn?.(
        `[patchouli] 未知端点协议 "${String(config.protocol)}"，已回退 ${DEFAULT_PROTOCOL_ID}`,
      );
    }
    this.temperature = clampNumber(
      typeof config.temperature === 'number' && Number.isFinite(config.temperature)
        ? config.temperature
        : DEFAULT_TEMPERATURE,
      0,
      2,
    );
    this.maxTokens = Math.round(
      clampNumber(
        typeof config.maxTokens === 'number' && Number.isFinite(config.maxTokens)
          ? config.maxTokens
          : DEFAULT_MAX_TOKENS,
        128,
        32_000,
      ),
    );
    this.config = config;
    this.apiKey = resolveApiKey(config.apiKey);

    this.fetchImpl = runtime.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = Math.max(1_000, Math.floor(runtime.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.maxRetries = Math.max(0, Math.floor(runtime.maxRetries ?? 1));
    this.retryDelayMs = Math.max(0, Math.floor(runtime.retryDelayMs ?? 800));
    this.contractRetries = Math.round(
      clampNumber(
        typeof config.contractRetries === 'number' && Number.isFinite(config.contractRetries)
          ? config.contractRetries
          : DEFAULT_CONTRACT_RETRIES,
        0,
        3,
      ),
    );
    this.responseFormat = runtime.jsonMode === false ? 'text' : (config.responseFormat ?? 'json_object');
    this.provider = normalizeDispatcherProvider(config.provider);
    this.chatlunaInvoker = runtime.chatluna;
  }

  /**
   * 执行一次沉淀调度。所有可预期失败都收敛为 `DispatcherResult.success === false`，
   * 不向调用方抛出网络/解析异常；只有构造期配置错误才抛异常。
   */
  async dispatch(session: DiscussionSession, options: DispatchOptions = {}): Promise<DispatcherResult> {
    const rawMessages = Array.isArray(session.messages) ? session.messages : [];
    if (rawMessages.length === 0) {
      return {
        success: false,
        qualityScore: 0,
        discardReason: null,
        failureReason: '会话为空：没有可供沉淀的消息',
      };
    }

    const kept = filterNoiseMessages(rawMessages);
    if (kept.length === 0) {
      return {
        success: false,
        qualityScore: 0,
        discardReason: null,
        failureReason: `会话共 ${rawMessages.length} 条消息，全部为签到/表情/复读等无知识密度噪声，放弃沉淀`,
      };
    }
    if (kept.length < 2) {
      return {
        success: false,
        qualityScore: 0,
        discardReason: null,
        failureReason: '有效消息不足 2 条，无法构成可沉淀的思维碰撞',
      };
    }

    const { signal, ...rest } = options;
    const promptOptions: PromptBuildOptions = {
      ...rest,
      // 显式入参 > 自定义提示词（热更新）> 内置帕秋莉提示词
      systemPromptPreset: options.systemPromptPreset ?? (this.customPrompt || undefined),
    };

    const baseMessages = buildMessages(session, promptOptions);
    let completion: CompletionResponse | undefined;
    let tokensUsed: number | undefined;
    /** 本次调度因契约未通过而追加的重试次数（0 = 一次即通过）。 */
    let attempts = 0;
    let lastFailure = '';

    for (;;) {
      const messages =
        attempts === 0
          ? baseMessages
          : this.repairMessages(
              baseMessages,
              completion?.text ?? '',
              lastFailure,
              completion?.finishReason === 'length',
            );

      try {
        completion = await this.complete(messages, signal);
      } catch (error) {
        const reason =
          error instanceof RequestAbortedError
            ? '调度已取消（AbortSignal 触发）'
            : `模型调度失败：${this.redact(describeError(error))}`;
        this.logger?.warn?.(`[patchouli] ${reason}`);
        return {
          success: false,
          qualityScore: 0,
          discardReason: null,
          failureReason: reason,
          ...(tokensUsed === undefined ? {} : { tokensUsed }),
          ...(attempts > 0 ? { contractRetries: attempts } : {}),
        };
      }

      tokensUsed = completion.tokensUsed ?? tokensUsed;
      if (completion.finishReason === 'length') {
        this.logger?.warn?.('[patchouli] 模型输出因 maxTokens 被截断，解析可能降级');
      }

      let payload: Record<string, unknown> | undefined;
      try {
        const parsed = parseModelOutput(completion.text);
        payload = parsed.payload;
        this.logger?.debug?.(`[patchouli] 模型输出解析来源：${parsed.source}`);
      } catch (error) {
        this.logger?.warn?.(`[patchouli] 解析模型输出异常：${describeError(error)}`);
      }

      if (!payload) {
        lastFailure = '模型输出既非合法 JSON，也未识别出 Markdown 知识结构';
      } else {
        // 模型只提供无量纲自评；这里不做任何参数换算，物理门限由宿主 AIMD 控制器负责。
        const discardReason = readDiscardSignal(payload);
        if (discardReason) {
          return {
            success: false,
            qualityScore: readQualityScore(payload) ?? 0,
            discardReason,
            ...(tokensUsed === undefined ? {} : { tokensUsed }),
            ...(attempts > 0 ? { contractRetries: attempts } : {}),
          };
        }

        let entry: WikiEntry | undefined;
        try {
          entry = buildWikiEntry(payload, { session });
        } catch (error) {
          this.logger?.warn?.(`[patchouli] 词条契约转换异常：${describeError(error)}`);
        }

        if (entry) {
          if (attempts > 0) {
            this.logger?.info?.(`[patchouli] 第 ${attempts} 次契约重试后输出通过校验`);
          }
          return {
            success: true,
            entry,
            qualityScore: readQualityScore(payload) ?? DEFAULT_QUALITY_SCORE,
            discardReason: null,
            ...(tokensUsed === undefined ? {} : { tokensUsed }),
            ...(attempts > 0 ? { contractRetries: attempts } : {}),
          };
        }
        lastFailure = '模型输出缺少摘要、观点矩阵、共识、原话等任何知识要素，按噪声舍弃';
      }

      if (attempts >= this.contractRetries) {
        return {
          success: false,
          qualityScore: 0,
          discardReason: null,
          failureReason: lastFailure,
          ...(tokensUsed === undefined ? {} : { tokensUsed }),
          ...(attempts > 0 ? { contractRetries: attempts } : {}),
        };
      }
      attempts += 1;
      this.logger?.warn?.(
        `[patchouli] 契约校验未通过（${lastFailure}），第 ${attempts}/${this.contractRetries} 次重试并下发强化契约提示词`,
      );
    }
  }

  /**
   * 契约重试的追加轮次：把上一次原始输出与具体失败原因回灌给模型，并重申逐字符字段名。
   *
   * 刻意用「user 角色追加一段」而不是 assistant 回放 + user 追问：协议层（Responses /
   * Gemini / Chat Completions）对 assistant 中位消息的支持不一致，而自检历史消息越多
   * 也越容易被端点侧改写；单条 user 追加在三种协议下行为一致。
   */
  private repairMessages(
    base: readonly PromptMessage[],
    previous: string,
    reason: string,
    truncated: boolean,
  ): PromptMessage[] {
    const observed = previous.trim();
    const segments = [
      '【契约校验未通过，重新输出】',
      truncated ? '上一次输出因长度上限被截断（maxOutputTokens）：请显著压缩篇幅后重发。' : '',
      `上一次输出的问题：${reason}`,
      observed ? `上一次的原始输出（仅供你对照修正，不要在回复里复述）：\n<previous>\n${truncateText(observed, 4000)}\n</previous>` : '',
      CONTRACT_REPAIR_INSTRUCTIONS,
    ].filter((part) => part.length > 0);
    return [...base, { role: 'user', content: segments.join('\n\n') }];
  }

  /** 本次调度/自检实际使用的通道：chatluna 继承平台凭据 / standalone 直连 API。 */
  get route(): 'chatluna' | 'standalone' {
    return this.chatlunaInvoker && this.provider === 'chatluna' ? 'chatluna' : 'standalone';
  }

  /** 是否显式配置了模型标识；留空表示由 ChatLuna 平台默认模型接管。 */
  get hasExplicitModel(): boolean {
    return this.model.length > 0;
  }

  /**
   * 当前生效的系统提示词：自定义提示词非空时整段覆盖内置帕秋莉提示词。
   * 每次读取都取配置的实时值，因此 `POST /api/prompt` 写入后下一轮沉淀即刻生效。
   */
  get systemPrompt(): string {
    return resolveSystemPrompt(this.customPrompt || undefined);
  }

  /** 已配置的自定义系统提示词（去空白）；空串表示使用内置帕秋莉提示词。 */
  private get customPrompt(): string {
    const raw = this.config.customSystemPrompt;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  /**
   * 统一的模型调用通道：
   * - chatluna 通道把模型标识原样透传给桥接器（留空即由平台默认模型接管），完全不读取 apiKey / baseURL；
   * - provider=chatluna 时仅在 ChatLuna 异常时才降级到自定义端点，此时必须显式配置模型
   *   （旧配置值 `auto` 的语义保留在此）；
   * - provider=custom 时恒走自定义端点，从不触碰 ChatLuna。
   */
  private async complete(
    messages: readonly PromptMessage[],
    signal?: AbortSignal,
    formatOverride?: ResponseFormatMode,
  ): Promise<CompletionResponse> {
    if (this.route === 'chatluna') {
      const invoker = this.chatlunaInvoker;
      if (!invoker) throw new Error('ChatLuna 通道不可用');
      try {
        const res = await invoker({
          messages: [...messages],
          model: this.model,
          temperature: this.temperature,
          maxTokens: this.maxTokens,
        });
        return { text: res.content, tokensUsed: res.tokensUsed };
      } catch (chatlunaErr) {
        if (!this.hasExplicitModel) {
          throw new Error(`ChatLuna 调度异常，且未配置独立模型（dispatcher.model 为空）：${describeError(chatlunaErr)}`);
        }
        this.logger?.warn?.(`[patchouli] ChatLuna 调度异常，降级回退至自定义端点: ${describeError(chatlunaErr)}`);
        return this.requestChat(messages, signal, formatOverride);
      }
    }

    if (!this.hasExplicitModel) {
      throw new Error('未配置模型（dispatcher.model 为空），无法执行沉淀');
    }
    return this.requestChat(messages, signal, formatOverride);
  }

  /**
   * 连通性自检：用最小提示词真实调用一次模型。
   * 仅用于运维取证（WebUI `/api/self-check?probe=1`），不产生词条、不写库。
   */
  async probe(signal?: AbortSignal): Promise<ModelProbeResult> {
    const startedAt = Date.now();
    const messages: PromptMessage[] = [
      { role: 'system', content: '连通性自检。仅回复两个字符：OK' },
      { role: 'user', content: 'ping' },
    ];
    try {
      const completion = await this.complete(messages, signal, 'text');
      return {
        ok: true,
        route: this.route,
        protocol: this.protocolId,
        model: this.model,
        latencyMs: Date.now() - startedAt,
        content: truncateText(completion.text.trim(), 200),
      };
    } catch (error) {
      return {
        ok: false,
        route: this.route,
        protocol: this.protocolId,
        model: this.model,
        latencyMs: Date.now() - startedAt,
        error: this.redact(describeError(error)),
      };
    }
  }

  /**
   * 直接透传一次模型调用（不解析、不校验、不落库）。
   *
   * 供主题聚合等外挂归约流程复用同一通道与重试 / 降级策略：
   * chatluna 与 standalone 双轨、输出格式降级、SSE 流式解析、可重试传输错误全部由 `complete()` 承担。
   * 失败原样向上抛（由调用方决定是否降级为 `model-failed`），绝不吞异常。
   *
   * 输出格式固定为 `json_object`（宿主关闭 JSON 模式时才是 `text`），刻意不复用 `responseFormat`：
   * `structured` 下发的是**词条** `MODEL_OUTPUT_JSON_SCHEMA`（required 15 个词条字段、`additionalProperties: false`），
   * 而主题校准要的是 `{ topics: [...] }`——形状对不上，模型只能补出词条字段或被迫报错，主题校准必然失败。
   * 主题输出改由提示词骨架 + 本地校验兜底，词条主路径（`dispatch()`）才继续用 structured 严格契约。
   */
  async invokeRaw(
    messages: readonly PromptMessage[],
    signal?: AbortSignal,
  ): Promise<{ text: string; tokensUsed?: number }> {
    const format: ResponseFormatMode = this.responseFormat === 'text' ? 'text' : 'json_object';
    const completion = await this.complete(messages, signal, format);
    return completion.tokensUsed === undefined
      ? { text: completion.text }
      : { text: completion.text, tokensUsed: completion.tokensUsed };
  }

  private redact(text: string): string {
    return redactSecrets(text, this.apiKey);
  }

  private async requestChat(
    messages: readonly PromptMessage[],
    signal?: AbortSignal,
    formatOverride?: ResponseFormatMode,
  ): Promise<CompletionResponse> {
    let attempt = 0;
    let format: ResponseFormatMode = formatOverride ?? this.responseFormat;

    for (;;) {
      if (signal?.aborted) throw new RequestAbortedError();
      try {
        const completion = await this.postCompletion(messages, format, signal);
        if (completion.cachedTokens !== undefined && completion.cachedTokens > 0) {
          this.logger?.info?.(
            `[patchouli] ${this.activeProtocol.label} 缓存命中 ${completion.cachedTokens} tokens`,
          );
        }
        return completion;
      } catch (error) {
        if (error instanceof ProtocolParseError) throw new ModelResponseError(error.message);
        if (signal?.aborted) throw new RequestAbortedError();
        if (error instanceof ProtocolUnsupportedError) {
          // postCompletion 只在探测链还有候选时抛这个错误；守卫仅防止链被改坏后原地打转。
          if (!this.advanceProtocol(error.status)) {
            throw new ModelResponseError(`端点不支持该协议路由（HTTP ${error.status}）`);
          }
          attempt = 0;
          continue;
        }
        if (error instanceof JsonModeUnsupportedError && format !== 'text') {
          this.logger?.debug?.(
            `[patchouli] ${this.activeProtocol.label} 不支持 ${format} 输出，降级为纯文本 JSON 输出`,
          );
          format = 'text';
          continue;
        }
        if (!(error instanceof RetryableTransportError) || attempt >= this.maxRetries) throw error;
        attempt += 1;
        this.logger?.warn?.(
          `[patchouli] 模型请求失败，第 ${attempt}/${this.maxRetries} 次重试：${describeError(error)}`,
        );
        await sleep(this.retryDelayMs * 2 ** (attempt - 1), signal);
      }
    }
  }

  /**
   * 顺延自动探测链到下一个候选协议。
   * @returns 是否发生了切换（`false` 表示已到链尾，当前协议确实不可用）
   */
  private advanceProtocol(status: number): boolean {
    const next = this.nextProtocol();
    if (next === undefined) return false;
    // 只记录协议切换与状态码：不落消息正文，也不落密钥。
    this.logger?.warn?.(
      `[patchouli] 端点不支持 ${this.activeProtocol.label}（HTTP ${status}），切换为 ${next.label}`,
    );
    this.activeProtocol = next;
    return true;
  }

  /** 探测链上当前协议之后的下一个候选；显式协议与链尾均为 `undefined`。 */
  private nextProtocol(): ModelProtocol | undefined {
    const index = this.protocolChain.indexOf(this.activeProtocol);
    return index < 0 ? undefined : this.protocolChain[index + 1];
  }

  /** 4xx 是否意味着「这个端点没有这条协议」（而非凭据 / 格式 / 限流问题）。 */
  private isEndpointRejection(status: number, detail: string): boolean {
    if (status === 404 || status === 405) return true;
    if (status !== 400) return false;
    if (this.activeProtocol.isFormatRejection(detail)) return false;
    if (CREDENTIAL_REJECTION_PATTERN.test(detail)) return false;
    return UNSUPPORTED_ENDPOINT_PATTERN.test(detail);
  }

  private async postCompletion(
    messages: readonly PromptMessage[],
    format: ResponseFormatMode,
    external?: AbortSignal,
  ): Promise<ProtocolCompletion> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    external?.addEventListener('abort', onAbort, { once: true });

    try {
      const request = this.activeProtocol.build({
        baseURL: normalizeBaseURL(this.config.baseURL),
        apiKey: this.apiKey,
        model: this.model,
        messages,
        temperature: this.temperature,
        maxTokens: this.maxTokens,
        format,
      });

      const response = await this.fetchImpl(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await readErrorBody(response);
        if (response.status === 400 && format !== 'text' && this.activeProtocol.isFormatRejection(detail)) {
          throw new JsonModeUnsupportedError();
        }
        // 只有在探测链还有候选时才把「端点不认识这条路由」当成协议不匹配；
        // 显式协议 / 链尾仍按原来的 HTTP 失败语义返回，文案与旧行为一致。
        if (this.nextProtocol() !== undefined && this.isEndpointRejection(response.status, detail)) {
          throw new ProtocolUnsupportedError(response.status);
        }
        const message = `模型接口返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`;
        if (isRetryableStatus(response.status)) throw new RetryableTransportError(message);
        throw new ModelResponseError(message);
      }

      return await this.activeProtocol.read(response);
    } catch (error) {
      if (
        error instanceof ModelResponseError ||
        error instanceof RetryableTransportError ||
        error instanceof JsonModeUnsupportedError ||
        error instanceof ProtocolUnsupportedError ||
        error instanceof ProtocolParseError
      ) {
        throw error;
      }
      if (timedOut) throw new RetryableTransportError(`模型请求超时（${this.timeoutMs} ms）`);
      if (external?.aborted) throw new RequestAbortedError();
      throw new RetryableTransportError(`模型网络请求失败：${this.redact(describeError(error))}`);
    } finally {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    }
  }
}
