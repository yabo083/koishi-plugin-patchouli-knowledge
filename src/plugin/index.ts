import { promises as fs, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import { Context, Schema, Session } from 'koishi';
import type {
  CadenceStateSnapshot,
  ChatMessage,
  ChatLunaInvoker,
  DiscussionSession,
  DispatcherConfig,
  LatestMessage,
  PatchouliPluginConfig,
  RichMessageElement,
  TrafficPoint,
  TriggerOptions,
  TuningSnapshot,
  WikiStorageConfig,
} from '../types';
import { LATEST_MESSAGE_MAX_CHARS, TRAFFIC_CAPACITY, TRAFFIC_SAMPLE_MS } from '../types';
import { MediaRegistry } from './media-registry';
import { persistCustomPrompt, readCustomPromptFile } from './custom-prompt';
import {
  collectMediaUrls,
  freezeElements,
  parseRichElements,
  redactUrls,
  textFallbackElements,
  type RichMessageContext,
} from './rich-message';
import type { DispatcherRuntimeOptions } from '../dispatcher/dispatcher';
import { BurstQuiescenceDetector } from '../trigger/detector';
import {
  DEFAULT_TUNING_PARAMETERS,
  HIGH_QUALITY_THRESHOLD,
  TUNING_DECAY_FACTOR,
  TUNING_LIMITS,
  updateParameters,
  type TuningSignal,
} from '../trigger/tuning';
import { ModelDispatcher } from '../dispatcher/dispatcher';
import { WikiEngine } from '../wiki/engine';
import { LocalStore } from '../wiki/storage';
import type { WikiEntryRecord } from '../wiki/storage';
import { DEFAULT_WIKI_SUBDIR, ensureWikiLayout, resolveWikiLayout } from '../wiki/layout';
import { saveDiscardDump } from '../wiki/discard-dump';
import type { DiscardVerdict } from '../wiki/discard-dump';
import { registerWebUi, renderTacticalDockComponent } from '../web/api';
import { attachTelemetry } from '../telemetry/inspector';
import type { PatchouliInspector } from '../telemetry/inspector';

/**
 * 自定义系统提示词的持久化读写（`<wikiDir>/.patchouli/custom-prompt.txt`）：
 * 实现位于 `./custom-prompt`，这里从插件公共面导出，
 * 供 `web/api.ts`（悬浮窗设置页保存 / 恢复默认）与测试直接复用。
 */
export {
  persistCustomPrompt,
  readCustomPromptFile,
  resolveCustomPromptPath,
  writeCustomPromptFile,
} from './custom-prompt';

export const name = 'patchouli-knowledge';

/**
 * 解析 llmwiki 根目录。
 *
 * - 绝对路径：原样使用（运维可把知识库挂到任意卷）；
 * - 相对路径：**一律锚定 Koishi 实例的 `ctx.baseDir`**，而不是进程 cwd——
 *   否则 systemd / pm2 之类以 `/` 或任意目录启动宿主时会落到意料之外的位置；
 * - 留空：默认 `<baseDir>/data/llmwiki`，即 Koishi 实例自己的 data 目录。
 */
export function resolveWikiDir(configured: string | undefined, baseDir?: string): string {
  const anchor = typeof baseDir === 'string' && baseDir.trim() !== '' ? baseDir.trim() : process.cwd();
  const raw = typeof configured === 'string' ? configured.trim() : '';
  return resolvePath(anchor, raw.length > 0 ? raw : DEFAULT_WIKI_SUBDIR);
}

interface ChatLunaChatModelInstance {
  invoke(messages: unknown[]): Promise<{ content: unknown }>;
}

interface ChatLunaInvocationResponse {
  ok: boolean;
  reply?: string;
  message?: { content?: unknown };
}

interface ChatLunaHostService {
  createChatModel?(modelName: string): Promise<{ value?: ChatLunaChatModelInstance }>;
  invoke?(input: { message: string; model?: string; persist?: boolean; delivery?: string }): Promise<ChatLunaInvocationResponse>;
  /** 等待平台客户端（模型清单）加载完成；ChatLuna 1.4+ 提供 */
  awaitLoadPlatform?(platformName: string, timeout?: number): Promise<void>;
  /** ChatLuna 插件配置（`defaultModel` 即平台当前默认模型） */
  config?: { defaultModel?: unknown };
  currentConfig?: { defaultModel?: unknown };
}

/**
 * 解析本次实际请求的模型标识：显式配置优先；留空时继承 ChatLuna 平台的当前默认模型
 * （`config.defaultModel`）。因此 ChatLuna 模式下既不需要配置模型名，也不需要 apiKey / baseURL。
 */
function resolveChatLunaModel(host: ChatLunaHostService, configured?: string): string | undefined {
  const explicit = typeof configured === 'string' ? configured.trim() : '';
  if (explicit.length > 0) return explicit;
  for (const cfg of [host.config, host.currentConfig]) {
    const candidate = cfg?.defaultModel;
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

function getChatLunaHost(ctx: Context): ChatLunaHostService | undefined {
  const rawCtx = ctx as unknown;
  if (typeof rawCtx === 'object' && rawCtx !== null && 'chatluna' in rawCtx) {
    const candidate = rawCtx.chatluna;
    if (typeof candidate === 'object' && candidate !== null) {
      return candidate as ChatLunaHostService;
    }
  }
  return undefined;
}

interface LangChainMessageCtor {
  new (content: string): unknown;
}

interface LangChainMessagesModule {
  HumanMessage: LangChainMessageCtor;
  SystemMessage: LangChainMessageCtor;
}

/**
 * ChatLuna 的 `ChatLunaChatModel.invoke()` 直接走 LangChain BaseChatModel，
 * 传入的字面量对象缺少 `getType()` / `additional_kwargs`，会在推理时抛错。
 * 因此优先复用 Koishi 实例内的 `@langchain/core` 构造真实消息；解析失败时退回 duck-typed 对象。
 */
function loadLangChainMessages(baseDir?: string): LangChainMessagesModule | undefined {
  const anchors = [baseDir, process.cwd()].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0);
  for (const anchor of anchors) {
    try {
      const requireFrom = createRequire(joinPath(anchor, 'noop.js'));
      const mod = requireFrom('@langchain/core/messages') as Partial<LangChainMessagesModule> | undefined;
      if (mod && typeof mod.HumanMessage === 'function' && typeof mod.SystemMessage === 'function') {
        return { HumanMessage: mod.HumanMessage, SystemMessage: mod.SystemMessage };
      }
    } catch {
      // 该锚点下没有 @langchain/core，继续尝试下一个
    }
  }
  return undefined;
}

function toLangChainMessages(
  messages: Array<{ role: string; content: string }>,
  baseDir?: string,
): unknown[] {
  const langchain = loadLangChainMessages(baseDir);
  if (langchain) {
    return messages.map((message) =>
      message.role === 'system' ? new langchain.SystemMessage(message.content) : new langchain.HumanMessage(message.content),
    );
  }
  return messages.map((message) => {
    const type = message.role === 'system' ? 'system' : 'human';
    return {
      role: message.role,
      content: message.content,
      getType: () => type,
      _getType: () => type,
    };
  });
}

export type PluginOptions = PatchouliPluginConfig;

/**
 * 非文本 Koishi 元素 → 纯文本占位提示。
 *
 * 预览只服务于监控页只读横条，因此不追求元素语义完整还原：图片 / 语音 / 表情等
 * 一律降级为 `[图片]` 之类可读提示，而不是把原始 markup（含超长图片 URL）甩给前端。
 */
const MESSAGE_ELEMENT_HINTS: Record<string, string> = {
  img: '[图片]',
  image: '[图片]',
  face: '[表情]',
  emoji: '[表情]',
  audio: '[语音]',
  record: '[语音]',
  video: '[视频]',
  file: '[文件]',
  quote: '[引用]',
  message: '[合并转发]',
  br: ' ',
  p: ' ',
};

/** 单个 Koishi 元素标签：`<tag attr="…"/>`、`<tag attr="…">` 或闭合标签 `</tag>`。 */
const MESSAGE_ELEMENT_TAG = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/gu;
const MESSAGE_ATTR = (attrs: string, name: string): string | undefined => {
  const matched = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'u').exec(attrs);
  return matched ? (matched[1] ?? matched[2]) : undefined;
};

/** `@` 元素 → `@名字` / `@全体成员`（无名字时退化为裸 `@`）。 */
function messageAtHint(attrs: string): string {
  const name = MESSAGE_ATTR(attrs, 'name')?.trim();
  if (name) return `@${name}`;
  const type = MESSAGE_ATTR(attrs, 'type')?.trim();
  if (type === 'all') return '@全体成员';
  if (type === 'here') return '@在线成员';
  return '@';
}

/** Koishi markup 文本里的实体反转义（`&lt;` 等），顺序上 `&amp;` 必须最后处理。 */
function unescapeMessageText(text: string): string {
  return text
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, '&');
}

/**
 * 把 `ChatMessage.content`（Koishi 文本 markup）压成单行纯文本预览。
 *
 * 仅做字符串剥离，不引入 markup 解析器：元素替换为占位提示、其余标签直接去掉、
 * 实体反转义、连续空白折叠为单个空格，最后按码点截断到 `LATEST_MESSAGE_MAX_CHARS`
 * 字符（超长时以 `…` 收尾，保证结果不超过上限）。
 */
export function toMessagePreview(content: string, maxChars: number = LATEST_MESSAGE_MAX_CHARS): string {
  if (typeof content !== 'string' || content.length === 0) return '';
  const stripped = content.replace(MESSAGE_ELEMENT_TAG, (match, tag: string, attrs: string) => {
    // 闭合标签只剥除、不重复产出占位提示（`</img>` 不得再补一个 `[图片]`）。
    if (match.startsWith('</')) return '';
    const name = tag.toLowerCase();
    if (name === 'at') return messageAtHint(attrs);
    return MESSAGE_ELEMENT_HINTS[name] ?? '';
  });
  const text = unescapeMessageText(stripped).replace(/\s+/gu, ' ').trim();
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.trunc(maxChars)) : LATEST_MESSAGE_MAX_CHARS;
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return chars.slice(0, limit - 1).join('') + '…';
}

interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
}

interface ConsoleEntryHandle {
  id: string;
}

interface ConsoleService {
  addEntry(files: string): ConsoleEntryHandle;
  config?: { uiPath?: string };
}

/**
 * 将「不动的大图书馆」LLMWiki 知识阅读器作为 Console 下属组件注入。
 *
 * @koishijs/plugin-console 的静态服务会对 `@plugin-<entry>/index.js` 请求做越权校验：
 * `if (!filename.startsWith(root) && !filename.includes('node_modules')) return ctx.status = 403`
 * （见 plugin-console/lib/node/index.js）。因此 `addEntry` 必须收到**绝对路径**，
 * 且该路径必须落在 Koishi 实例根目录或 node_modules 之内，否则前端必然 403。
 *
 * 编译产物位于 `<pkg>/lib/plugin/index.js`，故 `../../client/dist` 即包内的客户端产物目录；
 * 以依赖方式安装时它天然位于 `.../node_modules/koishi-plugin-patchouli-knowledge/client/dist`。
 */
export function registerConsoleEntry(ctx: Context, logger: PluginLogger): void {
  // Koishi 的 Context 类型未声明 console 服务（由 @koishijs/plugin-console 以依赖注入方式提供），
  // 这里把插件上下文窄化为可选的 console 服务契约，并在使用前做运行时存在性校验。
  const consoleHost = ctx as unknown as { console?: ConsoleService };
  const consoleService = consoleHost.console;
  if (!consoleService || typeof consoleService.addEntry !== 'function') {
    return;
  }

  const entryDir = joinPath(__dirname, '..', '..', 'client', 'dist');
  const entryFile = joinPath(entryDir, 'index.js');
  if (!existsSync(entryFile)) {
    logger.warn(`[Patchouli] 未找到 Console 阅读器产物，跳过注入: ${entryFile}`);
    return;
  }

  if (!entryDir.replace(/\\/g, '/').includes('node_modules')) {
    logger.warn(
      `[Patchouli] Console 组件目录不在 node_modules 内 (${entryDir})，plugin-console 的静态服务会以 403 拒绝该资源，请以依赖方式安装本插件`
    );
  }

  const handle = consoleService.addEntry(entryDir);
  const uiPath = (consoleService.config?.uiPath ?? '/plugins').replace(/\/+$/, '');
  logger.info(`[Patchouli] LLMWiki 阅读器 Console 组件已挂载: ${uiPath}/@plugin-${handle.id}/index.js`);
}

/**
 * ChatLuna 分支：继承平台渠道与凭据，模型由 ChatLuna 已配置的资源实时下拉选择，
 * 因此完全不呈现、也不校验 `baseURL` / `apiKey`，也不再挂接任何 ChatLuna 角色预设
 * ——系统提示词固定使用内置最高品质的帕秋莉提示词，需要改动就去悬浮窗设置页
 * （`POST <base>/api/prompt`），控制台配置表单不提供任何提示词项。
 */
const chatLunaDispatcherSchema = Schema.object({
  provider: Schema.const('chatluna').description('继承 ChatLuna 平台渠道与凭据'),
  model: Schema.dynamic('model').description('ChatLuna 平台模型（从已有渠道实时下拉选择）'),
});

/** Standalone 分支：直连 OpenAI 兼容端点，凭据与响应协议必须显式声明。 */
const standaloneDispatcherSchema = Schema.object({
  provider: Schema.const('standalone').required(),
  baseURL: Schema.string()
    .default('https://api.openai.com/v1')
    .description('OpenAI 兼容 API 基础地址（可含 /v1，插件会自动拼出 /chat/completions）'),
  apiKey: Schema.string()
    .role('secret')
    .required()
    .description('API Key（standalone 直连模式必填；绝不写入日志或词条）'),
  model: Schema.string()
    .default('gpt-4o-mini')
    .description('模型标识符（手填，如 gpt-4o-mini / deepseek-chat / qwen-plus）'),
  responseFormat: Schema.union(['json_object', 'structured', 'text'] as const)
    .default('json_object')
    .description(
      '响应协议：json_object（OpenAI JSON 模式，默认）| structured（Structured Outputs 严格 JSON Schema，字段最完整）| text（纯文本，靠 Prompt 约束并本地解析）',
    ),
});

/**
 * 调度器条件表单：`provider` 决定呈现哪一个分支。
 *
 * `Schema.intersect` 负责公共字段 + 条件分支的顺序求值，`Schema.union` 依据
 * `Schema.const(provider)` 精确匹配；未命中的分支字段在面板中完全不渲染，也不参与校验。
 */
const dispatcherSchema = Schema.intersect([
  Schema.object({
    provider: Schema.union(['chatluna', 'standalone'] as const)
      .default('chatluna')
      .description(
        'AI 接入基座：chatluna（继承 ChatLuna 渠道/凭据，模型实时下拉）| standalone（直连 OpenAI 兼容 API）',
      ),
    temperature: Schema.number().default(0.3).description('采样温度'),
    maxTokens: Schema.number().default(3000).description('单次总结最大生成 Token'),
    enableAutoTuning: Schema.boolean().default(true).description('允许调度器根据群聊特征自动微调触发参数'),
  }).description('大模型调度器：provider = chatluna 时继承平台凭据；provider = standalone 时直连 API'),
  Schema.union([chatLunaDispatcherSchema, standaloneDispatcherSchema]),
]);

export const Config: Schema<PluginOptions> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否全局启用沉淀监听'),
  channels: Schema.array(Schema.string()).default(['854365377', '966138163']).description('群聊白名单（默认包含内测群 854365377 与 966138163，留空则对所有群生效）'),
  notifyOnSummarized: Schema.boolean().default(false).description('【绝对静默原则】沉淀完成后是否在群内轻提示（默认 false，内测期间严禁主动打扰）'),
  trigger: Schema.object({
    windowSizeSeconds: Schema.number().default(60).description('瞬时滑动窗口（秒）'),
    burstMultiplier: Schema.number().default(2.5).description('突发讨论倍率阈值'),
    minBurstRate: Schema.number().default(6).description('触发突发的最低绝对速率（条/分）'),
    quiescenceSeconds: Schema.number().default(300).description('平息静默观察期（秒）'),
    coolingRatioThreshold: Schema.number().default(1.1).description('回落常态倍率下限'),
    minDiscussionMessages: Schema.number().default(12).description('单次有效沉淀最低消息条数'),
    maxBufferMessages: Schema.number().default(500).description('最大缓存消息数'),
    baselineEwmaAlpha: Schema.number().default(0.05).description('动态基线 EWMA 平滑系数'),
  }).description('自适应突发与平息触发器配置'),
  dispatcher: dispatcherSchema,
  storage: Schema.object({
    wikiDir: Schema.string()
      .default(DEFAULT_WIKI_SUBDIR)
      .description(
        'llmwiki 知识库根目录：相对路径按 Koishi 实例 baseDir 锚定解析（默认 data/llmwiki），绝对路径原样使用',
      ),
    databasePath: Schema.string().description('本地持久化索引数据库/存储路径（可选，默认 <wikiDir>/.patchouli/store.json）'),
  }).description('本地持久化与 Wiki 存储配置'),
  observability: Schema.object({
    discardDumps: Schema.boolean()
      .default(false)
      .description(
        '把被判定不沉淀的整轮讨论留证到 <wikiDir>/.patchouli/discards/（排障用；默认关闭，开启后仍受 40 份 / 8 MiB / 单条 2000 字三重上限）',
      ),
  }).description('可观测性与排障留证（内存侧遥测恒定开启且有硬上限，本项只管落盘）'),
}) as unknown as Schema<PluginOptions>;

export class PatchouliKnowledgeSystem {
  public readonly detector: BurstQuiescenceDetector;
  public readonly dispatcher: ModelDispatcher;
  public readonly wikiEngine: WikiEngine;
  public readonly localStore: LocalStore;
  /**
   * 可观测性 AOP 检查器：挂载即通过实例级猴子补丁织入触发器 / 调度器 / AIMD 关键路径，
   * `dispose()` 时 100% 还原（原型方法与内部状态与从未挂载完全一致）。
   * 只产生 trace 与快照，绝不参与任何决策。
   */
  public readonly inspector: PatchouliInspector;
  /** 解析后的 llmwiki 根目录绝对路径（相对配置按 `baseDir` 锚定）。 */
  public readonly wikiDir: string;
  /** `.patchouli/discards/`：被判定不沉淀的轮次留证目录。 */
  private readonly discardsDir: string;
  public readonly config: PluginOptions;
  /**
   * 启动期异步初始化的完成信号：目录骨架 + 自定义提示词回灌。
   * 构造期间即启动，恒为 resolve（失败已在内部降级），可安全 `await`。
   */
  public readonly ready: Promise<void>;

  /**
   * 按频道的 5 秒流量桶：`bucketStart(ms) -> 该桶内被接受的群消息条数`。
   * 写入只发生在消息被接受时，读取只做桶展开——不触碰触发器状态机。
   */
  private readonly trafficBuckets = new Map<string, Map<number, number>>();
  /** 按频道的「已监测起点」桶（对齐 5 秒边界）；不在表中的群一律不产出数据点。 */
  private readonly trafficMonitorStart = new Map<string, number>();
  /**
   * 每群至多 1 条最新消息预览（按接受顺序覆盖）。
   * 只驻留内存、随进程结束消失；绝不落盘，也不参与沉淀流程。
   */
  private readonly latestMessages = new Map<string, LatestMessage>();
  /**
   * 同源媒体代理的 opaqueId 登记表：唯一写入点是 `recordLatestMessage`，
   * 因此只登记「本缓存消息里出现过的公网 http(s) 媒体地址」，`dispose()` 清空。
   */
  public readonly mediaRegistry = new MediaRegistry();
  /**
   * 每群 AIMD 上次校准时刻（epoch 毫秒）：只作为时间向心力衰减的基准，
   * 启动时由持久化快照的 `updatedAt` 回灌，`dispose()` 清空。
   */
  private readonly tuningClocks = new Map<string, number>();

  constructor(
    config: PluginOptions,
    private readonly logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void },
    private readonly onNotify?: (channelId: string, text: string) => Promise<void>,
    dispatcherRuntime?: DispatcherRuntimeOptions,
    baseDir?: string,
  ) {
    this.config = config;
    this.wikiDir = resolveWikiDir(config.storage.wikiDir, baseDir);
    this.discardsDir = resolveWikiLayout(this.wikiDir).discardsDir;
    this.wikiEngine = new WikiEngine({ wikiDir: this.wikiDir });
    this.localStore = new LocalStore({ ...config.storage, wikiDir: this.wikiDir });
    this.dispatcher = new ModelDispatcher(config.dispatcher, dispatcherRuntime);

    this.detector = new BurstQuiescenceDetector({
      options: config.trigger,
      onQuiescence: async (session: DiscussionSession) => {
        await this.handleQuiescence(session);
      },
      onDiscard: (info) => {
        // 缓冲不足丢弃是「什么都没发生」的唯一解释来源：必须留痕，否则无法区分未触发与故障。
        this.logger?.info(
          `[Patchouli] 群 ${info.channelId} 讨论不足未沉淀：缓冲 ${info.messageCount} 条 < 下限 ` +
            `${info.minDiscussionMessages} 条（峰值 ${info.peakRate.toFixed(1)}/m）`,
        );
        // 留证不参与任何决策：内部自吞异常，`void` 掉也绝不会产生未处理的 rejection。
        void this.recordDiscard(
          {
            sessionId: `floor-${info.channelId}-${info.endTime}`,
            channelId: info.channelId,
            startTime: info.startTime,
            endTime: info.endTime,
            messages: info.messages,
            peakRate: info.peakRate,
            triggerReason: info.triggerReason,
            partial: false,
          },
          { kind: 'FLOOR', minDiscussionMessages: info.minDiscussionMessages },
        );
      },
    });

    // 可观测性挂载点：所有依赖（detector / dispatcher / config）就绪后才织入，
    // 早于任何异步恢复流程，确保启动期的调参 / 消息同样被观测到。
    this.inspector = attachTelemetry(this);

    // 目录骨架建好之后立刻回灌自定义提示词：调度器持有配置对象的实时引用，
    // 因此回灌完成即生效，且跨服务重启不丢失。
    this.ready = this.initialize();
    void this.restorePersistedCadenceStates();
    this.markWhitelistedChannelsMonitored();
  }

  /**
   * 启动期异步初始化：建全 llmwiki 骨架，再回灌 `<wikiDir>/.patchouli/custom-prompt.txt`。
   * 两段都自带错误降级，`ready` 恒为 resolve —— 调用方可以安全 `await`。
   */
  private async initialize(): Promise<void> {
    await this.ensureStorageLayout();
    await this.restoreCustomPrompt();
  }

  /**
   * 用落盘的自定义提示词回灌实时配置；文件不存在 / 为空时清空为内置提示词。
   * 读取失败只告警并保留内存现值，绝不让启动流程失败。
   */
  public async restoreCustomPrompt(): Promise<void> {
    try {
      const prompt = await readCustomPromptFile(this.wikiDir);
      this.config.dispatcher.customSystemPrompt = prompt;
      if (prompt.length > 0) {
        this.logger?.info(
          `[Patchouli] 已载入自定义系统提示词（.patchouli/custom-prompt.txt，${prompt.length} 字符），内置提示词被整段覆盖`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn(`[Patchouli] 读取自定义系统提示词失败，沿用内置提示词: ${msg}`);
    }
  }

  /**
   * 保存自定义提示词：原子落盘 + 热更新实时配置（空白内容 = 恢复默认并删除落盘文件）。
   * 悬浮窗设置页的「保存并应用」/「恢复默认」都走这一条路径。
   */
  public async saveCustomPrompt(prompt: string): Promise<void> {
    await persistCustomPrompt(this.wikiDir, this.config.dispatcher, prompt);
  }

  /**
   * 白名单群在启动时即登记为已监测（静默周期产出真实 0）。
   * 起点取**下一个 5 秒整刻度**，避免把启动当刻的半截桶冒充完整采样。
   */
  private markWhitelistedChannelsMonitored(): void {
    if (!this.config.enabled) return;
    const startBucket = Math.ceil(Date.now() / TRAFFIC_SAMPLE_MS) * TRAFFIC_SAMPLE_MS;
    for (const channelId of this.config.channels) {
      if (!this.trafficMonitorStart.has(channelId)) {
        this.trafficMonitorStart.set(channelId, startBucket);
      }
    }
  }

  /**
   * 把一条被接受的群消息计入其所属的服务器墙钟 5 秒桶。
   *
   * 起点只在「尚未监测」或「本条消息早于已登记起点」时才登记：
   * 白名单静默群的半截启动桶因此不会被伪造成 0，而半桶内真实到达的消息仍保留实际计数。
   * 桶按 `Date.now()` 定位，已闭合的桶永不回溯改写；同时裁剪窗口外的旧桶。
   */
  private recordTraffic(channelId: string): void {
    try {
      const bucket = Math.floor(Date.now() / TRAFFIC_SAMPLE_MS) * TRAFFIC_SAMPLE_MS;
      const monitorStart = this.trafficMonitorStart.get(channelId);
      if (monitorStart === undefined || bucket < monitorStart) {
        this.trafficMonitorStart.set(channelId, bucket);
      }

      let buckets = this.trafficBuckets.get(channelId);
      if (!buckets) {
        buckets = new Map<number, number>();
        this.trafficBuckets.set(channelId, buckets);
      }
      buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);

      const floor = bucket - TRAFFIC_CAPACITY * TRAFFIC_SAMPLE_MS;
      for (const key of buckets.keys()) {
        if (key < floor) buckets.delete(key);
      }
    } catch (error) {
      // 流量统计仅用于展示，异常不得影响消息处理与沉淀主流程；但绝不静默吞错。
      const detail = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`[Patchouli] 流量桶写入失败（仅影响监控曲线）: ${redactUrls(detail)}`);
    }
  }

  /**
   * 读取某群的流量序列（副本，按时间升序）。
   *
   * 纯读：只按 `now` 展开已闭合的桶，不调用 detector、不推进状态机。
   * 已监测但无消息的桶补真实 0；未监测的周期不出现；从未跟踪的群返回空数组。
   */
  public getTraffic(channelId: string, limit: number = TRAFFIC_CAPACITY, now: number = Date.now()): TrafficPoint[] {
    const monitorStart = this.trafficMonitorStart.get(channelId);
    if (monitorStart === undefined) return [];

    const requested = Number.isFinite(limit) ? Math.trunc(limit) : TRAFFIC_CAPACITY;
    const cap = Math.max(1, Math.min(TRAFFIC_CAPACITY, requested));
    const currentBucket =
      Math.floor((Number.isFinite(now) ? now : Date.now()) / TRAFFIC_SAMPLE_MS) * TRAFFIC_SAMPLE_MS;
    const lastClosed = currentBucket - TRAFFIC_SAMPLE_MS;
    if (lastClosed < monitorStart) return [];

    const buckets = this.trafficBuckets.get(channelId);
    const earliest = Math.max(monitorStart, lastClosed - (cap - 1) * TRAFFIC_SAMPLE_MS);
    const points: TrafficPoint[] = [];
    for (let timestamp = earliest; timestamp <= lastClosed; timestamp += TRAFFIC_SAMPLE_MS) {
      points.push({ timestamp, count: buckets?.get(timestamp) ?? 0 });
    }
    return points;
  }

  /**
   * 缓存本群最新一条被接受的消息预览（每群至多 1 条，按接受顺序覆盖）。
   *
   * 只保留 `id / channelId / userName / content / timestamp / elements`：`raw`（Koishi 事件对象）
   * 与 `userId` 一律不进入缓存，避免把无关隐私字段暴露给浏览器。
   * `content` 先剥离 Koishi markup 并截断，`elements` 深冻结（缓存内视为不可变，读取可安全共享引用）；
   * 同时把元素里的公网媒体地址登记进 `mediaRegistry`（旧条目的 opaqueId 立即失效）。
   */
  private recordLatestMessage(msg: ChatMessage, elements: readonly RichMessageElement[]): void {
    const frozen = freezeElements(elements);
    this.latestMessages.set(msg.channelId, {
      id: msg.id,
      channelId: msg.channelId,
      userName: msg.userName,
      content: toMessagePreview(msg.content),
      timestamp: msg.timestamp,
      elements: frozen,
    });
    this.mediaRegistry.setChannelMedia(msg.channelId, collectMediaUrls(frozen));
  }

  /**
   * 读取某群最新一条消息预览（副本）；从未接受过消息的群返回 `null`。
   * 纯读：不触碰触发器状态机，也不产生任何副作用。
   * `elements` 为深冻结的不可变树，副本与缓存安全共享引用。
   */
  public getLatestMessage(channelId: string): LatestMessage | null {
    const cached = this.latestMessages.get(channelId);
    return cached === undefined ? null : { ...cached };
  }

  /** 加载即建全 llmwiki 骨架：`raw/sessions/`、`wiki/debates/`、`.patchouli/`。 */
  private async ensureStorageLayout(): Promise<void> {
    try {
      await ensureWikiLayout(this.wikiDir);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn(`[Patchouli] 初始化 llmwiki 目录结构失败 (${this.wikiDir}): ${msg}`);
    }
  }

  private async restorePersistedCadenceStates(): Promise<void> {
    try {
      const snapshots = await this.localStore.listCadenceStates();
      for (const snap of snapshots) {
        if (snap.options && Object.keys(snap.options).length > 0) {
          this.detector.updateOptions(snap.channelId, snap.options);
        }
        // 快照时间即 AIMD 的上次校准时刻：重启不重置时间衰减，也不重复叠加步进。
        if (Number.isFinite(snap.updatedAt)) {
          this.tuningClocks.set(snap.channelId, snap.updatedAt);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn(`[Patchouli] 恢复自适应基线快照失败: ${msg}`);
    }
  }

  /**
   * 接受一条群消息（`enabled` + 白名单校验之后的唯一入口）。
   *
   * 时序契约：
   *   1. **同步**完成流量桶计数、文本兜底预览落地与 detector 投递——异步富解析绝不阻塞它们；
   *   2. 随后在内部完成富元素解析（只读 `get_msg` / `get_forward_msg` / `get_image`，无任何 RPC 暴露），
   *      失败一律转成元素上的可见 error 文本，绝不造假 URL / 假图片，也不向外抛错；
   *   3. 富结果只在「该群缓存仍是本条消息 id」时写入——晚到的旧解析不会覆盖新消息。
   *
   * `context` 只用于本次解析（OneBot 原始段、Koishi 元素、引用对象、只读通道），
   * 绝不持久化，也绝不写入 `ChatMessage.raw`。
   */
  public async onIncomingMessage(msg: ChatMessage, context?: RichMessageContext): Promise<void> {
    if (!this.config.enabled) return;
    if (this.config.channels.length > 0 && !this.config.channels.includes(msg.channelId)) {
      return;
    }

    // 只统计真正被接受的群消息；写入只落到当前 5 秒桶，绝不推进 detector 状态机。
    this.recordTraffic(msg.channelId);
    this.recordLatestMessage(msg, textFallbackElements(toMessagePreview(msg.content)));
    this.detector.onMessage(msg);

    try {
      const elements = await parseRichElements(
        { ...context, content: context?.content ?? msg.content },
        { warn: (message) => this.logger?.warn(`[Patchouli] ${message}`) },
      );
      const current = this.latestMessages.get(msg.channelId);
      if (!current || current.id !== msg.id) return;
      this.recordLatestMessage(msg, elements);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`[Patchouli] 富消息解析失败，保留纯文本预览: ${redactUrls(detail)}`);
    }
  }

  /**
   * 抛开「触发 → 沉淀」两维之后的第三维：闭环调节。
   *
   * 调度器每轮只交付无量纲质量信号（`qualityScore` + `discardReason`），
   * 由宿主 AIMD 控制器把它们折算成两个物理闸门（`minBurstRate` /
   * `minDiscussionMessages`）的微小步进，并立即持久化到该群的节奏快照。
   * 运行时失败同样进来一次：零分且非丢弃的信号只触发时间向心力衰减，
   * 不会把门限继续往上抬。
   */
  private async applyAimdTuning(channelId: string, signal: TuningSignal): Promise<void> {
    if (this.config.dispatcher.enableAutoTuning === false) return;

    const before = this.detector.getOptions(channelId);
    const tuning = updateParameters(
      { ...before, lastUpdated: this.tuningClocks.get(channelId) },
      signal,
      this.config.trigger,
    );

    this.detector.updateOptions(channelId, tuning.parameters);
    this.tuningClocks.set(channelId, tuning.lastUpdated);

    const updated = this.detector.getOptions(channelId);
    await this.localStore.saveCadenceState({
      channelId,
      options: updated,
      metrics: this.detector.getStatus(channelId),
      updatedAt: tuning.lastUpdated,
    });

    const step =
      `minBurstRate ${before.minBurstRate}→${tuning.parameters.minBurstRate}, ` +
      `minDiscussionMessages ${before.minDiscussionMessages}→${tuning.parameters.minDiscussionMessages}`;
    this.logger?.info(
      `[Patchouli] AIMD 调节 (群 ${channelId}): ${tuning.action} | ${step} | 时间衰减 ×${tuning.decayFactor.toFixed(3)}` +
        (tuning.clamped.length > 0 ? ` | 触及物理边界: ${tuning.clamped.join(', ')}` : ''),
    );
  }

  /**
   * 把一轮被丢弃的讨论连同判定依据留证到 `.patchouli/discards/<date>-<sessionId>.json`。
   *
   * 为什么必须留证：`discardReason` / `qualityScore` 是模型自评，事后无法复核。
   * 只留一行日志时，「这轮确实没料」与「判据过严误杀」不可区分。
   *
   * 开关：`observability.discardDumps`，缺省关闭——普通用户不需要排障证据，
   * 也不该为此付磁盘。开启后仍受份数 / 字节 / 单条长度三重硬上限约束。
   * 纯观测路径：任何 IO 异常都降级为告警，绝不影响沉淀主流程与 AIMD 闭环。
   */
  private async recordDiscard(session: DiscussionSession, verdict: DiscardVerdict): Promise<void> {
    if (this.config.observability?.discardDumps !== true) return;
    try {
      const saved = await saveDiscardDump({ dir: this.discardsDir, session, verdict });
      if (saved.pruned.length > 0) {
        this.logger?.info(`[Patchouli] 丢弃留证已轮转：移除 ${saved.pruned.length} 份最早文件`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn(`[Patchouli] 丢弃留证写入失败: ${msg}`);
    }
  }

  private async handleQuiescence(session: DiscussionSession): Promise<void> {
    this.logger?.info(
      `[Patchouli] 群 ${session.channelId} 讨论平息，开启迟智沉淀。消息数: ${session.messages.length}，峰值速率: ${session.peakRate.toFixed(1)}/m`
    );

    try {
      // 调度器不再接收 / 产出任何参数建议：它只回答「这轮值不值钱、值多少」。
      const result = await this.dispatcher.dispatch(session);
      const quality = `质量分 ${result.qualityScore.toFixed(2)}`;

      if (result.success && result.entry) {
        // 1. 原始会话 dump (raw/sessions/<id>.json) + Markdown 词条 (wiki/debates/<id>.md) + index.md / log.md
        const writeRes = await this.wikiEngine.saveEntry(result.entry, { session });
        // 2. 写入本地结构化存储库
        await this.localStore.saveEntry(result.entry, writeRes.entryPath);

        this.logger?.info(
          `[Patchouli] 知识沉淀成功: 《${result.entry.title}》 -> ${writeRes.entryPath}` +
            ` (raw: ${writeRes.rawSessionPath}${writeRes.rawSessionCreated ? '' : '，已存在未覆写'}；${quality})`,
        );

        // 3. 是否在群内轻量播报
        if (this.config.notifyOnSummarized && this.onNotify) {
          const notifyText =
            `[PATCHOULI] llmwiki 知识阅读器\n` +
            `已生成并写入新词条：《${result.entry.title}》\n` +
            `摘要：${result.entry.summary}\n` +
            `指令：patchouli.show ${result.entry.id}`;
          await this.onNotify(session.channelId, notifyText);
        }
      } else if (result.discardReason !== null) {
        // 模型明确判定不值得沉淀：归因枚举本身即调节信号。
        this.logger?.info(`[Patchouli] 本轮讨论主动舍弃 (${result.discardReason}，${quality})`);
        await this.recordDiscard(session, {
          kind: 'MODEL',
          discardReason: result.discardReason,
          qualityScore: result.qualityScore,
        });
      } else {
        // 运行时失败 / 取消 / 输出不可解析：与「判定为噪声」严格区分。
        this.logger?.warn(`[Patchouli] 本轮调度未产出词条 (${quality}): ${result.failureReason ?? '未知原因'}`);
        await this.recordDiscard(session, {
          kind: 'FAILURE',
          qualityScore: result.qualityScore,
          failureReason: result.failureReason ?? '未知原因',
        });
      }

      // 4. 闭环第三维：质量信号 → AIMD 门限步进 → 该群快照持久化
      if (session.partial === true) {
        // 软切片交付的是进行中讨论的中间段，语义必然不完整（模型通常判 FRAGMENTED）。
        // 若据此步进 AIMD，会形成「切得越碎 → 门限越高 → 越难再触发」的自激抬升。
        this.logger?.info(
          `[Patchouli] 群 ${session.channelId} 软切片交付不参与 AIMD 门限调节` +
            `（片段 ${session.messages.length} 条，${quality}）`,
        );
      } else {
        await this.applyAimdTuning(session.channelId, {
          shouldDiscard: result.discardReason !== null,
          discardReason: result.discardReason,
          qualityScore: result.qualityScore,
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.error(`[Patchouli] 沉淀处理发生异常: ${msg}`);
    } finally {
      this.detector.completeSummarizing(session.channelId);
    }
  }

  /**
   * 某群当前 AIMD 门限的只读视图（`GET /api/status` 的 `tuning` 字段）。
   * 纯读：不推进状态机、不落盘。
   */
  public getTuningSnapshot(channelId: string): TuningSnapshot {
    const options = this.detector.getOptions(channelId);
    return {
      parameters: {
        minBurstRate:
          typeof options.minBurstRate === 'number' ? options.minBurstRate : DEFAULT_TUNING_PARAMETERS.minBurstRate,
        minDiscussionMessages:
          typeof options.minDiscussionMessages === 'number'
            ? options.minDiscussionMessages
            : DEFAULT_TUNING_PARAMETERS.minDiscussionMessages,
      },
      limits: TUNING_LIMITS,
      decayFactor: TUNING_DECAY_FACTOR,
      highQualityThreshold: HIGH_QUALITY_THRESHOLD,
      lastUpdated: this.tuningClocks.get(channelId) ?? null,
    };
  }

  /**
   * 把某群当前生效的触发参数与度量快照落盘（管理员手动校准复用），
   * 并同步 AIMD 时间基准——刚手动设定的门限不会在下一轮被当作陈旧值向锚点衰减。
   */
  public async persistCadenceState(channelId: string, updatedAt: number = Date.now()): Promise<CadenceStateSnapshot> {
    const saved = await this.localStore.saveCadenceState({
      channelId,
      options: this.detector.getOptions(channelId),
      metrics: this.detector.getStatus(channelId),
      updatedAt,
    });
    this.tuningClocks.set(channelId, updatedAt);
    return saved;
  }

  /**
   * 记录一次「外部已自行落盘」的校准时刻（`/api/tune` 沿用既有 store 写入路径时使用），
   * 只同步 AIMD 的时间衰减基准，不重复写盘。
   */
  public noteCadenceUpdate(channelId: string, updatedAt: number): void {
    this.tuningClocks.set(channelId, updatedAt);
  }

  /**
   * 删除单个知识词条：词条 Markdown、原始会话 dump、`index.md` / `log.md` 托管行
   * 与 `.patchouli/store.json` 元数据一并清除。
   *
   * 返回是否确实删除了任意一项；`id` 不存在时返回 `false`（幂等）。
   * 各群节奏快照不受影响。
   */
  public async deleteEntry(id: string): Promise<boolean> {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TypeError('PatchouliKnowledgeSystem.deleteEntry: id 必填');
    }

    const record = await this.localStore.getEntry(id);
    const wikiResult = await this.wikiEngine.deleteEntry(id, record?.title);
    const storeDeleted = await this.localStore.deleteEntry(id);
    return wikiResult.ok || storeDeleted;
  }

  /**
   * 清空知识库：全部词条产物（Markdown / 原始 dump / 索引 / 流水）与元数据清单。
   *
   * 保留 `wiki/debates`、`raw/sessions`、`.patchouli` 目录骨架，以及各群节奏快照
   * （AIMD 学到的门限不随知识库清空丢失）。
   */
  public async clearKnowledgeBase(): Promise<void> {
    await this.wikiEngine.clearAllEntries();
    await this.localStore.clearEntries();
  }

  public dispose(): void {
    // 先还原猴子补丁，再销毁被织入对象：保证卸载过程中不会调用到已清空的遥测状态。
    this.inspector.dispose();
    this.trafficBuckets.clear();
    this.trafficMonitorStart.clear();
    this.latestMessages.clear();
    this.mediaRegistry.clear();
    this.tuningClocks.clear();
    this.detector.dispose();
  }
}

export const inject = {
  optional: ['chatluna', 'server', 'router', 'console'],
};
export function apply(ctx: Context, config: PluginOptions): void {
  const logger = ctx.logger('patchouli');

  // ChatLuna 服务位于注入作用域内：Koishi 4.18 的服务按配置分组隔离，插件 ctx 直接读取会得到 undefined，
  // 因此必须在 ctx.inject(['chatluna']) 的回调里取得句柄。
  let chatlunaHost: ChatLunaHostService | undefined;
  ctx.inject(['chatluna'], (injectedCtx: Context) => {
    chatlunaHost = getChatLunaHost(injectedCtx);
    if (chatlunaHost) {
      logger.info('[Patchouli] 已接入 ChatLuna 服务，知识萃取将经由模型适配器调度');
    }
  });

  const chatlunaInvoker: ChatLunaInvoker = async ({ messages, model }) => {
    const host = chatlunaHost;
    if (!host) {
      throw new Error('ChatLuna 服务尚未就绪');
    }
    const configuredModel = (model || config.dispatcher.model || '').trim();
    const targetModel = resolveChatLunaModel(host, configuredModel);
    const inherited = configuredModel.length === 0;
    if (!targetModel) {
      throw new Error(
        'ChatLuna 未声明默认模型：请在 ChatLuna 面板选择默认模型，或在本插件 dispatcher.model 显式填写（ChatLuna 模式下无需 apiKey / baseURL）'
      );
    }
    const separatorIndex = targetModel.indexOf('/');
    const platformName = separatorIndex > 0 ? targetModel.slice(0, separatorIndex) : targetModel;

    // ChatLuna 的平台客户端（模型清单）是异步装载的，未就绪时 createChatModel 会返回空模型
    if (typeof host.awaitLoadPlatform === 'function') {
      try {
        await host.awaitLoadPlatform(platformName, 30_000);
      } catch (err: unknown) {
        logger.warn(`[Patchouli] 等待 ChatLuna 平台 ${platformName} 就绪超时: ${String(err)}`);
      }
    }

    if (typeof host.createChatModel === 'function') {
      try {
        const modelRef = await host.createChatModel(targetModel);
        const chatModel = modelRef?.value;
        if (chatModel && typeof chatModel.invoke === 'function') {
          const startedAt = Date.now();
          const res = await chatModel.invoke(toLangChainMessages(messages, ctx.baseDir));
          const content = typeof res?.content === 'string' ? res.content : JSON.stringify(res?.content ?? '');
          logger.info(
            `[Patchouli] ChatLuna 调用成功: model=${targetModel}${inherited ? '（继承平台默认）' : ''} 耗时=${Date.now() - startedAt}ms 输出=${content.length} 字符`
          );
          return { content };
        }
        logger.warn(`[Patchouli] ChatLuna 未能实例化模型 ${targetModel}，尝试 invoke 兜底`);
      } catch (err: unknown) {
        logger.warn(`[Patchouli] ChatLuna createChatModel 失败，尝试 invoke 兜底: ${String(err)}`);
      }
    }
    if (typeof host.invoke === 'function') {
      const userPrompt = messages.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`).join('\n\n');
      const startedAt = Date.now();
      const res = await host.invoke({
        message: userPrompt,
        model: targetModel,
        persist: false,
        delivery: 'silent',
      });
      const reply = res.reply ?? (typeof res.message?.content === 'string' ? res.message.content : undefined);
      if (reply) {
        logger.info(
          `[Patchouli] ChatLuna invoke 成功: model=${targetModel}${inherited ? '（继承平台默认）' : ''} 耗时=${Date.now() - startedAt}ms 输出=${reply.length} 字符`
        );
        return { content: reply };
      }
    }
    throw new Error(`ChatLuna 无法为模型 ${targetModel} 提供有效响应`);
  };
  const system = new PatchouliKnowledgeSystem(
    config,
    logger,
    async (channelId: string, text: string) => {
      // 静默红线二次防线：严禁未经允许向群发任何广播
      if (!config.notifyOnSummarized) return;
      await ctx.broadcast([channelId], text);
    },
    { chatluna: chatlunaInvoker },
    ctx.baseDir,
  );
  logger.info(`[Patchouli] llmwiki 存储根目录: ${system.wikiDir}`);
  // 挂载「不动的大图书馆」WebUI 词条阅读页与管理 API
  const tryRegisterWeb = () => {
    try {
      registerWebUi(ctx, system, '/patchouli');
    } catch (err: unknown) {
      logger.warn(`[Patchouli] 挂载 WebUI 路由异常: ${String(err)}`);
    }
  };
  tryRegisterWeb();
  ctx.on('ready', () => {
    tryRegisterWeb();
  });

  // LLMWiki 阅读器以 Console 下属组件形式就地注入（绝对 node_modules 路径，静态服务放行 200），
  // 仅当 @koishijs/plugin-console 就绪后注册，避免无效条目污染控制台。
  ctx.inject(['console'], (consoleCtx: Context) => {
    try {
      registerConsoleEntry(consoleCtx, logger);
    } catch (err: unknown) {
      logger.warn(`[Patchouli] 注入 Console 阅读器组件异常: ${String(err)}`);
    }
  });

  ctx.on('dispose', () => {
    system.dispose();
  });
  // 监听群聊消息：使用 Koishi 框架级作用域过滤（ctx.intersect）。
  // 白名单非空时，只有命中 channels 的群聊上下文才会分发 message 事件到本插件：
  // 非白名单群、私聊连回调都不会执行，框架层直接丢弃而非回调内丢弃。
  const channelScope = (session: Session): boolean =>
    !session.isDirect &&
    !!session.channelId &&
    (config.channels.length === 0 || config.channels.includes(session.channelId));

  ctx.intersect(channelScope).on('message', async (session: Session) => {
    if (!session.channelId) return;

    const rawContent = session.content?.trim();
    if (!rawContent) return;

    const msg: ChatMessage = {
      id: session.messageId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      channelId: session.channelId,
      userId: session.userId ?? 'unknown',
      userName: session.username ?? session.event?.user?.name ?? session.userId ?? '群友',
      content: rawContent,
      timestamp: session.timestamp ?? Date.now(),
      raw: session.event,
    };

    await system.onIncomingMessage(msg, {
      // 只读通道：真实 OneBot 适配器的 bot.internal（仅 get_msg / get_forward_msg / get_image）
      onebot: session.bot?.internal,
      // 原始 OneBot 消息段：字段最全，作为首选解析输入（仅内存使用，绝不落盘）
      rawMessage: session.event?._data?.message,
      elements: session.elements,
      // Session.content 会把首部 quote 元素剥离到 event.message.quote，必须单独传入
      quote: session.quote,
    });
  });

  // 注册群聊指令体系
  const cmd = ctx.command('patchouli', '「不动的大图书馆」llmwiki 词条沉淀与查阅系统')
    .action(() => {
      return (
        `[PATCHOULI] llmwiki 知识阅读器 // Patchouli Knowledge\n` +
        `基于群聊频率自适应突发检测的迟智知识沉淀与 llmwiki 词条生成系统。\n\n` +
        `[WEB] 词条阅读端点：/patchouli\n\n` +
        `可用指令：\n` +
        `- patchouli.status: 查看当前群实时速率与基线状态\n` +
        `- patchouli.recent [条数]: 查看最近写入的词条\n` +
        `- patchouli.search <关键词>: 检索词条\n` +
        `- patchouli.show <词条ID>: 阅读词条正文、观点碰撞矩阵与原始引用\n` +
        `- patchouli.tune <参数> <数值>: [管理员] 校准触发器参数`
      );
    });

  cmd.subcommand('.status', '查看当前群聊的自适应频率与沉淀状态')
    .action(async ({ session }) => {
      if (!session?.channelId) return '请在群聊中使用此指令。';
      const m = system.detector.getStatus(session.channelId);
      const opts = system.detector.getOptions(session.channelId);
      const tuning = system.getTuningSnapshot(session.channelId);
      const tunedAt =
        tuning.lastUpdated === null ? '从未校准' : new Date(tuning.lastUpdated).toISOString();

      return (
        `[METRICS] 群聊频率监控\n` +
        `群聊: ${session.channelId}\n` +
        `当前状态: ${m.phase}\n` +
        `瞬时速率: ${m.currentRate.toFixed(2)} 条/分\n` +
        `常态基准: ${m.baselineRate.toFixed(2)} 条/分\n` +
        `突发倍率: ${m.burstRatio.toFixed(2)}x (门限: ${opts.burstMultiplier}x)\n` +
        `缓冲区消息数: ${m.bufferedCount} 条\n` +
        `平息静默期设定: ${opts.quiescenceSeconds} 秒\n` +
        `AIMD 闸门: 保底 ${tuning.parameters.minBurstRate.toFixed(2)} 条/分 ` +
        `| 沉淀下限 ${tuning.parameters.minDiscussionMessages} 条 ` +
        `(上次校准: ${tunedAt})`
      );
    });

  cmd.subcommand('.recent [limit:number]', '查看最近写入的 llmwiki 词条')
    .action(async ({ session }, limit = 5) => {
      const channelId = session?.channelId;
      const count = Math.min(Math.max(1, limit ?? 5), 20);
      const entries: WikiEntryRecord[] = await system.localStore.getRecentEntries(channelId, count);

      if (entries.length === 0) {
        return '本群暂无词条记录。当群聊讨论触发突发并平息后，将自动写入 llmwiki 词条。';
      }

      const lines = entries.map((e, idx) => {
        const tags = e.tags?.length ? ` [${e.tags.join(', ')}]` : '';
        return `${idx + 1}. 《${e.title}》(${e.date})${tags}\n   ID: ${e.id}\n   摘要: ${e.summary}`;
      });

      return `[ENTRIES] 最近词条 (共 ${entries.length} 篇)\n` + lines.join('\n\n');
    });

  cmd.subcommand('.search <keyword:text>', '按关键词检索 llmwiki 词条')
    .action(async ({ session }, keyword) => {
      if (!keyword?.trim()) return '请输入搜索关键词，例如: patchouli.search 架构';
      const entries: WikiEntryRecord[] = await system.localStore.searchEntries(keyword.trim(), session?.channelId);

      if (entries.length === 0) {
        return `未检索到包含「${keyword}」的词条。`;
      }

      const lines = entries.slice(0, 10).map((e, idx) => {
        return `${idx + 1}. 《${e.title}》(${e.date})\n   ID: ${e.id}\n   摘要: ${e.summary}`;
      });

      return `[SEARCH] 检索结果: ${keyword} (匹配 ${entries.length} 篇)\n` + lines.join('\n\n');
    });

  cmd.subcommand('.show <id:string>', '阅读指定词条的正文与观点碰撞矩阵')
    .action(async (_, id) => {
      if (!id?.trim()) return '请指定词条 ID，例如: patchouli.show 2026-10-25-ai-debate';
      const record: WikiEntryRecord | undefined = await system.localStore.getEntry(id.trim());

      if (!record) {
        return `未找到 ID 为「${id}」的词条。`;
      }

      // 若有落盘的 Markdown 原文，直接读取原文展示；否则基于 record 结构化展示
      if (record.path) {
        try {
          const content = await fs.readFile(record.path, 'utf8');
          // 群聊消息长度防护：若超过 1800 字符做自适应截断
          if (content.length > 1800) {
            return content.slice(0, 1750) + '\n\n...（篇幅过长已自动截断，完整内容请在本地 wiki 查看）';
          }
          return content;
        } catch {
          // 降级使用 record 摘要
        }
      }

      let text = `[ENTRY] 《${record.title}》\n`;
      text += `日期: ${record.date} | 状态: ${record.status} | 群聊: ${record.channelId}\n`;
      if (record.tags?.length) text += `标签: ${record.tags.map((t: string) => `[[${t}]]`).join(' ')}\n`;
      if (record.participants?.length) {
        text += `发言人: ${record.participants.map((name: string) => `[[${name}]]`).join(' ')}\n`;
      }
      text += `\n【摘要 Summary】\n${record.summary}\n`;
      text += `\n【规模】共 ${record.metadata.messageCount} 条发言，${record.metadata.participantCount} 位成员参与。`;
      return text.trim();
    });

  cmd.subcommand('.tune <key:string> <value:number>', '【管理员】校准该群的触发器参数')
    .action(async ({ session }, key, value) => {
      if (!session?.channelId) return '请在群聊中操作。';
      if (!key || typeof value !== 'number' || Number.isNaN(value)) {
        return '用法: patchouli.tune <burstMultiplier|quiescenceSeconds|minBurstRate|coolingRatioThreshold> <数值>';
      }

      const allowedKeys: (keyof TriggerOptions)[] = [
        'burstMultiplier',
        'quiescenceSeconds',
        'minBurstRate',
        'coolingRatioThreshold',
        'minDiscussionMessages',
        'windowSizeSeconds',
      ];

      if (!allowedKeys.includes(key as keyof TriggerOptions)) {
        return `不支持调节参数「${key}」，可选: ${allowedKeys.join(', ')}`;
      }

      const tunedKey = key as keyof TriggerOptions;
      const updatePayload: Partial<TriggerOptions> = { [tunedKey]: value };
      system.detector.updateOptions(session.channelId, updatePayload);
      const updated = await system.persistCadenceState(session.channelId);

      return `[OK] 参数校准成功: ${key} 已设为 ${value} (已持久化；当前 ${key}=${String(updated.options[tunedKey])})`;
    });
}
export const schema = Config;

export interface PatchouliPlugin {
  (ctx: Context, config: PluginOptions): void;
  Config: typeof Config;
  schema: typeof Config;
  inject: typeof inject;
}

const typedApply = apply as unknown as PatchouliPlugin;
typedApply.Config = Config;
typedApply.schema = Config;
typedApply.inject = inject;
