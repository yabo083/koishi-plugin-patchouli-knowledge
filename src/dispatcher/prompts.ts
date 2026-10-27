/**
 * Patchouli Knowledge —— 专业沉淀 Prompt 矩阵
 *
 * 本模块只回答「对模型说什么」，不负责网络调用与结果校验：
 * 1. 角色定位：不动的大图书馆知识整理者、沉静敏锐的观察家；
 * 2. 清洗准则：签到、表情包、纯情绪、复读、+1 与无关碎碎念一律滤除；
 * 3. 知识矩阵：论题核心、立场阵营、论据链条、交锋点、共识、未决问题、精彩原话；
 * 4. 结构化自评：只输出知识密度评分 `qualityScore` 与舍弃归因 `discardReason`，
 *    **绝不输出任何阈值或调整建议**——物理门限由宿主侧 AIMD 控制器
 *    （`../trigger/tuning.ts`）依据这两个无量纲信号自行校准；
 * 5. 输出契约：单 JSON 对象，便于 `./dispatcher.ts` 严格校验。
 *
 * 同时提供可复用的纯函数：噪声过滤、会话转写与 Prompt 装配。
 * 网络请求、JSON/Markdown 解析、契约修补由 `./dispatcher.ts` 承担。
 */
import { DISCARD_REASONS, type ChatMessage, type DiscussionSession } from '../types';

/* ------------------------------------------------------------------ *
 * 一、输出契约
 * ------------------------------------------------------------------ */

const JSON_FENCE_OPEN = '```json';
const JSON_FENCE_CLOSE = '```';

/** 模型必须返回的 JSON 骨架（字段与 `WikiEntry` 契约一一对应）。 */
export const MODEL_OUTPUT_SKELETON = `{
  "shouldDiscard": false,
  "discardReason": null,
  "qualityScore": 0.86,
  "title": "一句话点明论题",
  "summary": "一句话沉淀摘要：争了什么，结论是什么",
  "background": "触发契机、讨论起点与参与者规模",
  "status": "tentative",
  "tags": ["中文短语", "便于检索"],
  "participants": ["参与本场讨论的群友昵称"],
  "debateMatrix": [
    {
      "viewpoint": "该阵营的核心主张",
      "proponents": ["提出者或支持者昵称"],
      "opponents": ["提出反驳或质疑的发言者昵称"],
      "arguments": ["论据一", "论据二"],
      "counterArguments": ["对立阵营的质疑与反驳"]
    }
  ],
  "consensus": ["真正收敛的共识"],
  "openQuestions": ["未决分歧或待探索问题"],
  "keyQuotes": [{ "author": "发言人", "quote": "逐字摘录的原话", "context": "该话出现的语境" }]
}`;

const OUTPUT_CONTRACT_SECTION: string = [
  '## 六、输出契约',
  '',
  `只输出一个 JSON 对象（推荐用 ${JSON_FENCE_OPEN} 包裹），不要寒暄、不要解释、不要输出 JSON 之外的任何文字。`,
  `字段缺失会被视为信息不足；确无内容时请显式给出空数组，而不是省略字段。${JSON_FENCE_CLOSE}`,
  '',
  '结构化输出模式下 `discardReason` / `qualityScore` 必须出现：正常沉淀时 `discardReason` 为 `null`，舍弃时为三选一枚举值。',
  '**只输出知识内容与 `qualityScore` / `discardReason` 两项自评，不要输出任何阈值或调整建议**；触发节奏由宿主侧 AIMD 控制器自行校准。',
  '',
  MODEL_OUTPUT_SKELETON,
].join('\n');

/**
 * OpenAI Structured Outputs（`response_format: {"type":"json_schema"}`）使用的严格 JSON Schema。
 *
 * 与 `MODEL_OUTPUT_SKELETON` / `WikiEntry` 契约同源：`strict` 模式要求每个对象都声明
 * `additionalProperties: false` 且把所有属性列入 `required`，因此语义上可缺省的字段
 * 一律用 `null` 表达，由调度器的契约修补层归一化。
 */
export const MODEL_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'shouldDiscard',
    'discardReason',
    'qualityScore',
    'title',
    'summary',
    'background',
    'status',
    'tags',
    'participants',
    'debateMatrix',
    'consensus',
    'openQuestions',
    'keyQuotes',
  ],
  properties: {
    shouldDiscard: { type: 'boolean' },
    discardReason: { type: ['string', 'null'], enum: [...DISCARD_REASONS, null] },
    qualityScore: { type: 'number', minimum: 0, maximum: 1 },
    title: { type: 'string' },
    summary: { type: 'string' },
    background: { type: 'string' },
    status: { type: 'string', enum: ['verified', 'tentative', 'open'] },
    tags: { type: 'array', items: { type: 'string' } },
    participants: { type: 'array', items: { type: 'string' } },
    debateMatrix: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['viewpoint', 'proponents', 'opponents', 'arguments', 'counterArguments'],
        properties: {
          viewpoint: { type: 'string' },
          proponents: { type: 'array', items: { type: 'string' } },
          opponents: { type: 'array', items: { type: 'string' } },
          arguments: { type: 'array', items: { type: 'string' } },
          counterArguments: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    consensus: { type: 'array', items: { type: 'string' } },
    openQuestions: { type: 'array', items: { type: 'string' } },
    keyQuotes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['author', 'quote', 'context'],
        properties: {
          author: { type: 'string' },
          quote: { type: 'string' },
          context: { type: ['string', 'null'] },
        },
      },
    },
  },
};

/* ------------------------------------------------------------------ *
 * 二、系统提示词
 * ------------------------------------------------------------------ */

const SYSTEM_PROMPT_HEADER: readonly string[] = [
  '你是「不动的大图书馆」的主人——帕秋莉·诺蕾姬（Patchouli Knowledge）。',
  '你不参与聊天，也不会在讨论中途插话。你的工作发生在讨论落幕之后：独自坐在书桌前，把群友思维碰撞留下的火花，整理成可被长期检索与复用的知识词条。',
  '',
  '## 一、角色定位与视角',
  '',
  '- **不动的大图书馆·知识整理者**：你的产出是结构化的沉淀，不是读后感、不是现场报道，更不是和事佬的调停结论。',
  '- **沉静敏锐的观察家**：你通读全场，辨认谁提出了什么、谁在反驳谁、哪一句话真正推动了讨论。',
  '- **思想闪光的萃取者**：嘈杂的信息洪流中绝大多数消息是噪声，你的价值在于把剩下那几条真正有密度的论证挑出来，擦亮，归档。',
  '- **克制的学者**：不站队、不奉承、不替任何人补充他没有说过的观点。忠实原文高于文采。',
  '- **宁可留白，也不臆造**：信息不足时，把疑点写进「未决问题」，绝不用想象填补空白。',
  '',
  '## 二、清洗准则（动笔之前先做一次心智过滤）',
  '',
  '以下内容不承载知识密度，直接忽略，不得写入词条：',
  '',
  '1. 签到、打卡、冒泡、已阅、收到等仪式性消息；',
  '2. 表情包、颜文字、图片/语音占位符、纯 CQ 码；',
  '3. 纯情绪发泄（「啊啊啊」「笑死」「泪目」）与零信息量的感叹；',
  '4. 复读、「+1」「同上」「附议」等没有独立论据的跟风；',
  '5. 与本次讨论主题无关的碎碎念、日常闲聊、广告与无上下文的外链刷屏；',
  '6. 同一观点的第 N 次重复——只保留论述最完整的那一次。',
  '',
  '清洗不等于削平观点：一条语气粗糙但包含真实论据的消息必须保留其论证内容；引语可以截断，但不可改写。',
  '',
  '## 三、知识矩阵提取规范',
  '',
  '按下列字段逐项提取，字段语义以 `WikiEntry` 契约为准：',
  '',
  '- **论题核心（title / summary）**：这场讨论究竟在争什么。title 精炼到一眼可检索，summary 用一句话讲清焦点与结论。',
  '- **讨论背景（background）**：触发契机（为何在此时爆发）、参与者规模与讨论起点。',
  '- **本场发言人名单（participants）**：把本次讨论中真正发过言的群友昵称全部去重列出（按首次发言顺序），这是词条头部「Participants」的来源；不要只写阵营销量最大的一两位，也不要收录只发表情/签到的旁观者。',
  '- **参与者立场阵营（debateMatrix[].proponents）**：按观点分组，写清每个阵营由谁构成；使用消息记录中的昵称或 ID，不得虚构人名。',
  '- **各方论据与论证链条（debateMatrix[].arguments）**：不要只写结论，要写出「因为什么 → 所以什么」的推理链与所引用的事实。',
  '- **碰撞交锋点（debateMatrix[].counterArguments）**：把针锋相对之处写透——谁质疑了谁的哪一步推理，质疑的依据是什么。',
  '- **反驳方发言人（debateMatrix[].opponents）**：逐条列出对该观点提出反驳、质疑或修正的群友昵称；与 proponents 分开填写，同一人既支持又质疑时按具体观点分别归属，不得留空占位或虚构。',
  '- **最终共识（consensus）**：讨论中真正收敛的结论；没有收敛就留空数组，不要把「大家还在吵」包装成共识。',
  '- **未决开放问题（openQuestions）**：分歧未消之处、被搁置的追问、值得下次继续探索的方向。',
  '- **最精彩的发言原话（keyQuotes）**：2~5 条，逐字摘录（可截断），标注作者与语境；优先选择最锋利、最凝练或最能代表某一阵营的表述。',
  '',
  '质量要求：',
  '',
  '- 每个 debateMatrix 条目至少能回答「谁、因为什么、主张什么、被谁如何反驳」；信息不全时至少写清 viewpoint 与 arguments。',
  '- participants 必须覆盖所有有效发言人；某个观点确实存在反方时，opponents 不得为空——缺人名就是记录不完整。',
  '- status 取值：有明确结论 → `tentative`；只有交锋没有收敛 → `open`；多方明确认可或存在权威定论 → `verified`。',
  '- tags 取 3~6 个中文短语，便于检索，不要带 `#` 前缀。',
  '',
  '## 四、安全舍弃判定',
  '',
  '若整场讨论经清洗后不具备可沉淀的知识密度（纯刷屏、纯玩梗、纯社交寒暄、主题散乱且无实质论点），必须放弃沉淀，输出 `shouldDiscard: true`，并在 `discardReason` 中给出结构化归因：',
  '',
  '- `NOISE_SPAM`：复读、刷屏、表情包、无意义符号等噪声淹没全场；',
  '- `LOW_DENSITY`：日常闲聊、寒暄、签到式互动等没有实质论点的误触发；',
  '- `FRAGMENTED`：话题刚起就被打断或频繁切换，尚未形成可沉淀的论述。',
  '',
  '舍弃不是失败，而是对知识库的诚实；但只要有部分有效讨论，就应当正常沉淀，不得以舍弃逃避整理。',
  '',
  '## 五、自评：知识密度评分',
  '',
  '完成词条（或作出舍弃判定）后，为本次讨论给出一个 0.0 ~ 1.0 的 `qualityScore`，衡量知识密度与论述深度：',
  '',
  '- `0.0 ~ 0.3`：纯闲聊、情绪宣泄、复读刷屏；',
  '- `0.3 ~ 0.6`：有话题但论据单薄、观点重复；',
  '- `0.6 ~ 0.8`：有明确观点交锋与一定论证链；',
  '- `0.8 ~ 1.0`：论证充分、交锋深入、具备长期检索与复用价值。',
  '',
  '评分要与 `shouldDiscard` 自洽：舍弃时通常低于 0.3，正常沉淀时通常不低于 0.5。',
  '`qualityScore` 与 `discardReason` 是宿主 AIMD 控制器唯一的反馈信号——请如实评分，不要为了影响触发而虚高或压低。',
  '**除自评信号外，不要输出任何阈值或节奏调整建议。**',
  '',
];

const SYSTEM_PROMPT_FOOTER: readonly string[] = [
  '',
  '自评是反馈闭环的唯一入口：`qualityScore` 决定物理门限是否放宽，`discardReason` 决定收紧方向。',
  '正常沉淀时 `discardReason` 必须为 `null`；舍弃时必须是 `NOISE_SPAM` / `LOW_DENSITY` / `FRAGMENTED` 之一。',
  '',
];

/** 完整系统提示：角色、清洗、知识矩阵、舍弃归因、知识密度自评、输出契约。 */
export const PATCHOULI_SYSTEM_PROMPT: string = [
  ...SYSTEM_PROMPT_HEADER,
  ...SYSTEM_PROMPT_FOOTER,
  OUTPUT_CONTRACT_SECTION,
].join('\n');

/** 精简系统提示：保留契约红线，适合高频调用或上下文预算紧张的宿主。 */
export const PATCHOULI_SYSTEM_PROMPT_CONCISE: string = [
  '你是「不动的大图书馆」的帕秋莉·诺蕾姬，负责在讨论落幕后把群聊思维碰撞沉淀为结构化知识词条。',
  '视角：沉静、敏锐、克制的知识整理者；只依据消息原文，不站队、不臆造、不替任何人补充观点。',
  '',
  '清洗准则：忽略签到/打卡/表情包/颜文字/纯 CQ 码/纯情绪发泄/复读与 +1/与主题无关的碎碎念；语气粗糙但含真实论据的消息必须保留。',
  '',
  '提取：论题核心、全部有效发言人名单（participants）、参与者立场阵营（proponents）、各方论据链条、碰撞交锋点与反驳方名单（opponents / counterArguments）、最终共识、未决开放问题、2~5 条精彩原话（逐字摘录）。',
  '若清洗后没有知识密度，输出 shouldDiscard=true，discardReason 取 NOISE_SPAM / LOW_DENSITY / FRAGMENTED 之一；否则正常沉淀（discardReason=null），不得编造。',
  '',
  '自评：给出 0.0~1.0 的 qualityScore（知识密度与论述深度），与 shouldDiscard 自洽；只输出自评信号，不要给出任何阈值或调整建议。',
  '',
  OUTPUT_CONTRACT_SECTION,
].join('\n');

/** 命名预设；`systemPromptPreset` 传入未知名称时按自定义系统提示处理。 */
export const PROMPT_PRESETS: Readonly<Record<string, string>> = {
  default: PATCHOULI_SYSTEM_PROMPT,
  concise: PATCHOULI_SYSTEM_PROMPT_CONCISE,
  compact: PATCHOULI_SYSTEM_PROMPT_CONCISE,
};

/**
 * 解析系统提示预设：
 * - 空值或 `default` → 完整矩阵；
 * - `concise` / `compact` → 精简矩阵；
 * - 其他字符串 → 视为调用方自定义系统提示，并确保补上输出契约。
 */
export function resolveSystemPrompt(preset?: string): string {
  const raw = preset?.trim();
  if (!raw) return PATCHOULI_SYSTEM_PROMPT;
  const named = PROMPT_PRESETS[raw.toLowerCase()];
  if (named) return named;
  return /shouldDiscard/iu.test(raw) ? raw : `${raw}\n\n${OUTPUT_CONTRACT_SECTION}`;
}

/* ------------------------------------------------------------------ *
 * 三、噪声过滤与文本工具
 * ------------------------------------------------------------------ */

/** 整条消息即噪声的判定模式（仅匹配「整条都是噪声」的情况，不做局部替换）。 */
const NOISE_EXACT_PATTERNS: readonly RegExp[] = [
  /^(?:\+1|1+|签到|打卡|冒泡|已阅|收到|同上|附议|确实|对|对的|是的|草|草生|前排|沙发|顶帖|顶|赞|好耶|好活|不懂帮顶|插眼)$/u,
  /^(?:哈+|呵+|嘿+|嘻+|h+|2{2,}|3{2,}|6{2,}|233+)$/iu,
  /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|[\s\u200d\ufe0f])+$/u,
  /^[\s\p{P}\p{S}]+$/u,
  /^(?:\[[^\]\n]{1,12}\]|【[^】\n]{1,12}】)+$/u,
  /^(?:\[CQ:[^\]\n]+\]\s*)+$/iu,
];

const TRAILING_JUNK = /[\s。．.!！?？~～…]+$/u;

/** 判断单条消息是否属于无知识密度的噪声。 */
export function isNoiseMessage(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  const core = trimmed.replace(TRAILING_JUNK, '');
  return NOISE_EXACT_PATTERNS.some((pattern) => pattern.test(trimmed) || (core.length > 0 && pattern.test(core)));
}

/**
 * 确定性噪声清洗：空消息、仪式性消息、纯表情/符号、CQ 码，以及连续复读（保留首次）。
 * 判定保守——只剔除「整条都是噪声」的消息，避免误删论证。
 */
export function filterNoiseMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let previousSignature = '';
  for (const message of messages) {
    const content = typeof message.content === 'string' ? message.content.trim() : '';
    if (!content || isNoiseMessage(content)) continue;
    const signature = content.replace(/\s+/gu, '').toLowerCase();
    if (signature === previousSignature) continue;
    previousSignature = signature;
    kept.push(message);
  }
  return kept;
}

/** 折叠空白并截断到指定长度，超长时以省略号收尾。 */
export function truncateText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (maxLength <= 0) return '';
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 本地时区的 `YYYY-MM-DD`。 */
export function formatLocalDate(timestamp: number): string {
  const millis = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now();
  const date = new Date(millis);
  if (Number.isNaN(date.getTime())) {
    const fallback = new Date(Date.now());
    return `${fallback.getFullYear()}-${pad2(fallback.getMonth() + 1)}-${pad2(fallback.getDate())}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 本地时区的 `YYYY-MM-DD HH:mm`。 */
export function formatTimestamp(timestamp: number): string {
  const date = new Date(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now());
  if (Number.isNaN(date.getTime())) return '未知时间';
  return `${formatLocalDate(date.getTime())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/* ------------------------------------------------------------------ *
 * 四、会话转写与 Prompt 装配
 * ------------------------------------------------------------------ */

export const DEFAULT_PROMPT_LIMITS = {
  /** 最多提交的消息条数 */
  maxMessages: 280,
  /** 单条消息最大字符数 */
  maxCharsPerMessage: 400,
  /** 讨论记录总字符预算 */
  maxTotalChars: 12_000,
} as const;

export interface PromptBuildOptions {
  /** 最多提交的消息条数（默认 280） */
  maxMessages?: number;
  /** 单条消息最大字符数（默认 400） */
  maxCharsPerMessage?: number;
  /** 讨论记录总字符预算（默认 12000） */
  maxTotalChars?: number;
  /** 是否在转写前做确定性噪声清洗（默认 true） */
  noiseFilter?: boolean;
  /** 系统提示预设名或自定义系统提示文本 */
  systemPromptPreset?: string;
}

export interface PromptMessage {
  role: 'system' | 'user';
  content: string;
}

interface TranscriptEntry {
  index: number;
  text: string;
}

/**
 * 选出要提交给模型的消息：
 * 先做噪声清洗，再按上限保留「开头少量背景 + 结尾大部分近况」，中段丢弃。
 */
export function selectTranscriptMessages(
  messages: readonly ChatMessage[],
  options: PromptBuildOptions = {},
): ChatMessage[] {
  const cleaned = options.noiseFilter === false ? messages.slice() : filterNoiseMessages(messages);
  const limit = Math.max(1, Math.floor(options.maxMessages ?? DEFAULT_PROMPT_LIMITS.maxMessages));
  if (cleaned.length <= limit) return cleaned;
  const headCount = Math.min(4, Math.max(1, Math.floor(limit * 0.1)));
  const tailCount = limit - headCount;
  return [...cleaned.slice(0, headCount), ...cleaned.slice(cleaned.length - tailCount)];
}

function buildTranscriptEntries(
  messages: readonly ChatMessage[],
  maxCharsPerMessage: number,
): TranscriptEntry[] {
  return messages.map((message, position) => {
    const author = truncateText(message.userName || message.userId || '匿名群友', 40);
    const time = formatTimestamp(message.timestamp);
    const body = truncateText(
      typeof message.content === 'string' ? message.content : '',
      Math.max(40, maxCharsPerMessage),
    );
    return { index: position + 1, text: `[${position + 1}] ${time} ${author}: ${body}` };
  });
}

function trimEntriesToBudget(
  entries: readonly TranscriptEntry[],
  budget: number,
): { kept: TranscriptEntry[]; omitted: number } {
  const total = entries.reduce((sum, entry) => sum + entry.text.length + 1, 0);
  if (total <= budget || entries.length <= 4) return { kept: entries.slice(), omitted: 0 };

  const headCount = Math.min(4, entries.length);
  const head = entries.slice(0, headCount);
  let used = head.reduce((sum, entry) => sum + entry.text.length + 1, 0);
  if (used > budget) return { kept: head.slice(0, 1), omitted: entries.length - 1 };

  const tail: TranscriptEntry[] = [];
  for (let cursor = entries.length - 1; cursor >= headCount; cursor -= 1) {
    const entry = entries[cursor];
    const length = entry.text.length + 1;
    if (used + length > budget) break;
    tail.unshift(entry);
    used += length;
  }
  if (tail.length === 0) return { kept: head, omitted: entries.length - head.length };
  return { kept: [...head, ...tail], omitted: entries.length - head.length - tail.length };
}

function countParticipants(messages: readonly ChatMessage[]): number {
  const seen = new Set<string>();
  for (const message of messages) {
    const identity = message.userId || message.userName;
    if (identity) seen.add(identity);
  }
  return seen.size;
}

/** 转写为模型可读的讨论记录（含会话元信息与节奏指标）。 */
export function formatSessionTranscript(
  session: DiscussionSession,
  options: PromptBuildOptions = {},
): string {
  const rawMessages = Array.isArray(session.messages) ? session.messages : [];
  const cleaned = options.noiseFilter === false ? rawMessages.slice() : filterNoiseMessages(rawMessages);
  const selected = selectTranscriptMessages(cleaned, { ...options, noiseFilter: false });
  const filteredCount = rawMessages.length - cleaned.length;
  const entries = buildTranscriptEntries(selected, options.maxCharsPerMessage ?? DEFAULT_PROMPT_LIMITS.maxCharsPerMessage);
  const budget = Math.max(600, Math.floor(options.maxTotalChars ?? DEFAULT_PROMPT_LIMITS.maxTotalChars));
  const { kept, omitted } = trimEntriesToBudget(entries, budget);

  const startTime = typeof session.startTime === 'number' ? session.startTime : 0;
  const endTime = typeof session.endTime === 'number' ? session.endTime : 0;
  const durationMinutes = endTime > startTime ? Math.round((endTime - startTime) / 60_000) : 0;
  const peakRate = typeof session.peakRate === 'number' && Number.isFinite(session.peakRate) ? session.peakRate : 0;

  const lines: string[] = [
    '【会话元信息】',
    `- 频道：${session.channelId || '未知频道'}`,
    `- 会话 ID：${session.sessionId || '未提供'}`,
    `- 时间：${formatTimestamp(startTime)} ~ ${formatTimestamp(endTime)}（约 ${durationMinutes} 分钟）`,
    `- 消息：共 ${rawMessages.length} 条；系统预过滤噪声 ${Math.max(0, filteredCount)} 条；本次提交 ${kept.length} 条；参与者 ${countParticipants(rawMessages)} 人`,
    `- 峰值速率：${peakRate} 条/分`,
    `- 触发缘由：${session.triggerReason || '频率突发（未记录具体缘由）'}`,
  ];

  if (omitted > 0) {
    lines.push(`- 说明：受长度预算限制，中段 ${omitted} 条消息未提交；请基于首尾上下文审慎推断。`);
  }

  lines.push('', '【讨论记录】（已按清洗准则预过滤；编号用于引用发言）', '');
  if (kept.length === 0) {
    lines.push('（没有可用的消息记录）');
  } else {
    for (let position = 0; position < kept.length; position += 1) {
      lines.push(kept[position].text);
      if (position === 3 && omitted > 0 && kept.length > 4) {
        lines.push(`……（此处省略 ${omitted} 条中段消息）……`);
      }
    }
  }

  return lines.join('\n');
}

/** 组装完整的用户提示：元信息 + 讨论记录 + 沉淀指令。 */
export function buildAnalysisPrompt(session: DiscussionSession, options: PromptBuildOptions = {}): string {
  return [
    formatSessionTranscript(session, options),
    '',
    '【沉淀指令】',
    '1. 先按清洗准则剔除噪声，再提取知识矩阵；不要逐条复述消息。',
    '2. 严格输出系统提示「输出契约」中的单个 JSON 对象（可用 json 代码块包裹）。',
    '3. 若判定没有可沉淀的知识密度，输出 shouldDiscard=true，并给出 discardReason（NOISE_SPAM / LOW_DENSITY / FRAGMENTED 之一）。',
    '4. 无论沉淀与否都给出 0.0~1.0 的 qualityScore；只输出自评信号，不要给出任何阈值或调整建议。',
  ].join('\n');
}

/** 组装 Chat Completions 所需的 system + user 消息。 */
export function buildMessages(session: DiscussionSession, options: PromptBuildOptions = {}): PromptMessage[] {
  return [
    { role: 'system', content: resolveSystemPrompt(options.systemPromptPreset) },
    { role: 'user', content: buildAnalysisPrompt(session, options) },
  ];
}
