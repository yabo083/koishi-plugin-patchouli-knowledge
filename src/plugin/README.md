# Patchouli Knowledge - 插件与交互层 (L2 Specification)

> 路径：`src/plugin/`
> 职责：对接 Koishi 框架事件循环、NapCat QQ 消息流接入、生命周期管控与群交互指令。

---

## 1. 架构与交互流

```mermaid
sequenceDiagram
    autonumber
    actor User as 群友 (QQ / NapCat)
    participant Koishi as Koishi 宿主
    participant Plugin as PatchouliKnowledgeSystem
    participant Detector as 触发器状态机
    participant Dispatcher as 模型调度器
    participant Storage as Wiki & 本地存储

    User->>Koishi: 发送群聊消息
    Koishi->>Plugin: ctx.on('message') 触发
    Plugin->>Detector: onMessage(ChatMessage)
    Note over Detector: 频率突发检测 -> 缓冲讨论上下文 -> 迟智平息
    Detector-->>Plugin: onQuiescence(DiscussionSession)
    Plugin->>Dispatcher: dispatch(session)
    Dispatcher-->>Plugin: DispatcherResult (WikiEntry + qualityScore + discardReason)
    Plugin->>Storage: WikiEngine.saveEntry & LocalStore.saveEntry
    Plugin->>Detector: AIMD 控制器 updateParameters (闭环动态调节)
    Plugin-->>User: ctx.broadcast (沉淀成功通知轻提示)
```

---

## 2. 导出指令集

| 指令 | 级别 | 参数 | 功能描述 |
| :--- | :--- | :--- | :--- |
| `patchouli.status` | 群友 | 无 | 查看当前群聊的实时瞬时速率、EWMA 常态基线、突发倍率与状态机阶段 |
| `patchouli.recent` | 群友 | `[limit:number]` | 查看当前群最近写入的 llmwiki 词条清单 |
| `patchouli.search` | 群友 | `<keyword:text>` | 检索包含指定关键词的词条（标题/摘要/标签） |
| `patchouli.show` | 群友 | `<id:string>` | 阅读指定词条的正文、观点碰撞矩阵与原始引用 |
| `patchouli.tune` | 管理员 | `<key> <value>` | 校准触发器参数并立即持久化到本地状态表 |

---

## 3. 对外接口与生命周期契约

- `name = 'patchouli-knowledge'`
- `Config: Schema<PluginOptions>`
- `apply(ctx: Context, config: PluginOptions): void`
- `PatchouliKnowledgeSystem`: 核心服务聚合类，可脱离 Koishi 独立测试与模拟驱动。知识库编辑 / 删除 / 清空由 `deleteEntry(id): Promise<boolean>` 与 `clearKnowledgeBase(): Promise<void>` 两个门面方法统一编排（词条 md + raw dump + index/log 托管行 + `.patchouli` 元数据），并保留各群 `cadence` 节奏快照。
- `PatchouliKnowledgeSystem.inspector`: 可观测性 AOP 检查器（`src/telemetry`），构造即通过实例级猴子补丁织入 `detector.onMessage / startBurst / enterCooling / finalize / invokeHandler`、`dispatcher.dispatch`、`applyAimdTuning` 与 `baseline.record / decay`，`dispose()` 逆序 100% 还原（原型方法与 `hasOwnProperty` 全部回到挂载前）。只产出 trace 与 `GET <base>/api/telemetry` 快照，**不参与任何决策**，观测异常只累加 `errors` 计数。

### 3.1 配置 Schema 条件联动（`Schema.intersect` + `Schema.union`）

`dispatcher` 由「公共字段 + 条件分支」的 intersect 树构成，`provider` 是唯一判别键：

```ts
Schema.intersect([
  Schema.object({ provider: Schema.union(['chatluna', 'standalone']).default('chatluna'), temperature, maxTokens, enableAutoTuning }),
  Schema.union([
    Schema.object({            // chatluna
      provider: Schema.const('chatluna'),
      model: Schema.dynamic('model'),
    }),
    Schema.object({            // standalone
      provider: Schema.const('standalone'),
      baseURL: Schema.string().default('https://api.openai.com/v1'),
      apiKey: Schema.string().role('secret').required(),
      model: Schema.string().default('gpt-4o-mini'),
      responseFormat: Schema.union(['json_object', 'structured', 'text']).default('json_object'),
    }),
  ]),
])
```

约束与实测行为：

- **chatluna 分支不声明 `baseURL` / `apiKey` / `responseFormat`**：控制台不渲染、Schema 不校验；
  即使配置里残留旧值也不会进入该分支的解析结果。
- `Schema.dynamic('model')` 由 ChatLuna 的实时资源提供下拉选项；模型留空即继承
  `chatluna.config.defaultModel`。ChatLuna 的角色预设（如 `sydney`）与本插件专属的帕秋莉
  提示词严重违和，因此**彻底移除**，不再作为调用参数透传。
- **配置表单不含任何提示词项**：`systemPromptPreset` 与 `customSystemPrompt` 已彻底删除，
  公共字段只剩 provider / model / temperature / maxTokens / enableAutoTuning；
  全新安装默认使用内置最高品质帕秋莉提示词（`PATCHOULI_SYSTEM_PROMPT`）。
- 自定义提示词只由悬浮窗设置页写内存 + 落盘（`POST <base>/api/prompt` →
  `<wikiDir>/.patchouli/custom-prompt.txt`，原子写入），`PatchouliKnowledgeSystem`
  构造即 `void` 启动 `ready` 并在骨架建好后回灌该文件；「恢复默认」清空内存并删除文件。
  公共面：`saveCustomPrompt(prompt)` / `restoreCustomPrompt()` / `ready`，以及
  `persistCustomPrompt` / `readCustomPromptFile` / `writeCustomPromptFile` / `resolveCustomPromptPath`。
- **standalone 分支的 `apiKey` 为必填**：缺失时 `Config({ dispatcher: { provider: 'standalone' } })`
  直接抛 `ValidationError`；`baseURL` / `model` / `responseFormat` 均带默认值。
- chatluna 分支的 `provider: Schema.const('chatluna')` **刻意不加 `.required()`**：
  schemastery 的 `intersect` 会把原始 `{}` 直接传给 union，若首分支拒绝空数据，
  全新安装（配置为空）会整体校验失败。依赖顶层 `provider` 默认值完成收敛。
- `provider` 不再暴露旧的 `auto`：`DispatcherConfig` 仍保留该值以兼容历史配置，
  `ModelDispatcher.provider` 缺省即退化为 `auto` 语义。

### 3.2 存储根目录解析与 llmwiki 骨架

`storage.wikiDir` 由导出的 `resolveWikiDir(configured, baseDir)` 统一解析（`apply()` 传入 `ctx.baseDir`，
同时作为 `PatchouliKnowledgeSystem` 的第 5 个构造参数，脱离 Koishi 的单元测试可显式注入）：

| 配置值 | 解析结果 |
| :--- | :--- |
| 留空 / 空白串（`Config` 默认即 `data/llmwiki`） | `path.resolve(baseDir \|\| process.cwd(), 'data/llmwiki')` |
| 相对路径（`data/llmwiki` / `./wiki-store` / `../shared/llmwiki`） | `path.resolve(baseDir, value)` —— **恒以 Koishi 实例 `ctx.baseDir` 为锚**，绝不依赖进程 cwd |
| 绝对路径（如 `/root/.koishi/data/instances/default/data/llmwiki`） | 原样使用（`path.resolve` 对绝对路径幂等） |

系统构造时立即 `ensureWikiLayout(wikiDir)` 建全 `raw/sessions/`、`wiki/debates/`、`.patchouli/`
三段骨架（失败仅 `logger.warn`，不阻断插件加载），并把解析后的绝对路径写入启动日志：
`[Patchouli] llmwiki 存储根目录: <abs path>`。

### 3.3 最新消息预览与底栏最新词条契约

监控页横条只展示**当前群最新一条被接受的消息**，全链路只读、纯内存：

- **写入点**：`onIncomingMessage` 的实际接受路径（`enabled` 且命中白名单之后），与 5 秒流量桶同源，
  因此白名单外的群聊连缓存都不产生；每群至多 1 条，**按接受顺序覆盖**，不回溯、不排序。
- **无持久化**：只驻留 `Map<channelId, LatestMessage>`，进程结束即消失，`dispose()` 显式清空；
  绝不写入 `raw/sessions/` 或 `.patchouli/store.json`。
- **字段最小化**：`LatestMessage` 只含 `id / channelId / userName / content / timestamp / elements`，不携带
  `userId`、Koishi `raw` 或原始段 `attrs`；`elements` 是安全 JSON AST，读取返回副本；全链路不持久化；
  无消息时 `latestMessage: null`，异步解析结果按 message id 防旧消息覆盖新消息。
- **文本摘要**：`toMessagePreview(content, maxChars?)`（导出）将 Koishi markup 摘要为单行纯文本；实体反转义、空白折叠，并按码点截断到 1000 字符。它用于旧消费者摘要，不再承担完整媒体渲染。
- **富元素**：`elements[]` 支持 `text / image / quote / forward / card / face / file / record / video / unknown`；只读解析优先 OneBot 原始段与 `session.elements`，再回退 `h.parse(content)`，quote 单独传入。OneBot resolver 仅使用只读 `get_msg / get_forward_msg / get_image`，有超时与次数、递归和元素上限。媒体只接受公网 HTTP(S)，不将 `raw / userId` 暴露至浏览器。
- **媒体代理**：图片及音视频子资源若来源为 HTTP，改写为同源 `/api/media/<opaqueId>`；HTTPS 媒体保留直链。代理只服务当前缓存消息登记的 URL，固定公网 DNS 地址、逐跳校验重定向、拒绝 active content、支持 Range 与正文空闲超时；卡片导航与文件下载不改写为代理。
- **前端渲染**：元素使用 DOM 节点与 `textContent`，不把消息拼进 `innerHTML`；图片可放大、转发可展开、音视频使用原生控件且不自动播放，卡片 / 引用 / 表情 / 文件按元素类型呈现。同一 message id 与元素指纹相同则复用媒体 DOM 节点，轮询不会中断播放或折叠状态。
- **HTTP 暴露**：`GET /api/status?channelId=<群号>` 附带 `latestMessage: LatestMessage | null`
  （跟随群筛选，缺省群回落 `854365377`）；`GET /api/latest?limit=<1..20>`（缺省 20，越界收敛）
  恒定调用 `localStore.getRecentEntries(undefined, limit)`，即**独立于关键词检索与群聊筛选**的
  全局最新词条裸数组（`WikiEntryRecord[]`，最新在前），供底栏轮播使用。

### 3.4 软切片反馈隔离（AIMD 跳过条件）

`handleQuiescence` 里质量信号 → AIMD 门限步进的链路有唯一一个跳过条件：

```ts
if (session.partial === true) {           // 软切片：进行中讨论的中间段
  this.logger?.info(`[Patchouli] 群 ${session.channelId} 软切片交付不参与 AIMD 门限调节…`);
} else {
  await this.applyAimdTuning(session.channelId, { shouldDiscard, discardReason, qualityScore });
}
```

- **为什么**：`flushSlice` 在缓冲满 120 条时切出的是进行中对话的半截尾巴，模型必然判
  `FRAGMENTED`；而该归因的 AIMD 步进是 `minDiscussionMessages +2`，于是
  `12 → 14 → 16` 自激抬升，永久降低后续触发率（线上实证：`FRAGMENTED 0.18` → `12→14`）。
- **跳过范围**：只跳过 `applyAimdTuning`（既不调 `updateParameters`，也不写 `saveCadenceState`），
  时间衰减基准 `tuningClocks` 不受影响；词条落盘与群内播报照常。
- **非 partial 会话**（`partial === false`，即 `finalize` 交付的完整一轮讨论）照常调节，
  因此本条隔离不会削弱正常的自校准闭环。
- **缓冲不足未沉淀**：`DetectorConfig.onDiscard` 已接到 `logger.info`，文案形如
  `[Patchouli] 群 <id> 讨论不足未沉淀：缓冲 N 条 < 下限 M 条（峰值 R/m）`；
  这是「本轮什么都没发生」的唯一解释来源，与插件故障严格可区分。

---

## 4. 宿主服务接入契约（Koishi 4.18 实测）

- **HTTP 路由**：Koishi 4.18 的 `ctx.router` 只是 `server` 服务的别名，插件作用域内实测为 `undefined`；
  `server` 服务本身继承 Koa Router，因此 `registerWebUi()` 取 `ctx.router ?? ctx.server` 注册 `/patchouli`。
- **ChatLuna**：`chatluna` 服务在插件 ctx 上不可见（服务按配置分组隔离），必须在
  `ctx.inject(['chatluna'], (injectedCtx) => …)` 回调内取句柄；桥接调用器常驻，触发时再解析平台。
- **模型就绪**：`chatluna.awaitLoadPlatform(platform, 30_000)` 之后 `createChatModel('<platform>/<model>')`
  才能拿到可用模型；未等待是「模型名对但实例为空」的根因。
- **消息体**：`ChatLunaChatModel.invoke()` 走 LangChain，必须传 `@langchain/core` 的
  `SystemMessage` / `HumanMessage` 实例（字面量对象会抛 `message.getType is not a function`）。
  实现从 `ctx.baseDir`（回退 cwd）用 `createRequire` 解析实例内的 `@langchain/core/messages`。
- **凭据继承**：ChatLuna 通道只透传模型标识，**从不读取 `apiKey` / `baseURL`**；`dispatcher.model`
  留空时回退到 `chatluna.config.defaultModel`（平台当前默认模型），因此控制台里无需填写任何渠道参数。
- **群聊作用域**：消息监听注册在 `ctx.intersect(...)` 子上下文上（`!isDirect && channels.includes(channelId)`），
  非白名单群与私聊在框架层被直接过滤，事件回调根本不会执行；`onIncomingMessage` 内保留白名单二次校验。
- **静默红线**：`notifyOnSummarized: false` 时 `onNotify` 直接返回，全链路不发任何群消息。

---

## 5. Console 下属组件注入契约（403 根因与解法）

`@koishijs/plugin-console` 的静态服务对 `@plugin-<entry>/…` 请求做越权校验
（`plugin-console/lib/node/index.js`）：

```js
if (!filename2.startsWith(this.root) && !filename2.includes('node_modules')) return ctx.status = 403;
```

- `this.root` 是 **plugin-console 自身** 的 `dist` 目录，插件的客户端产物永远不会以它开头；
- 因此 `addEntry()` 必须收到**包含 `node_modules` 的绝对路径**，否则前端必然 403；
- 实现：`registerConsoleEntry(ctx, logger)` 以 `__dirname/../../client/dist` 解析产物目录，校验
  `client/dist/index.js` 存在后调用 `ctx.console.addEntry(entryDir)`，并记录
  `${uiPath}/@plugin-<entry.id>/index.js` 便于实测取证；
- 注入时机：`ctx.inject(['console'], …)`，仅在控制台服务就绪后注册，避免产生无效条目；
  `inject.optional` 已声明 `console`，未安装控制台时静默跳过；
- 客户端产物 `client/dist/index.js` 为纯 ESM（`export default function (ctx)`），零外部依赖，
  不使用 `window.open` 与 iframe，静置 5 秒自动收回为右下角胶囊徽章（可拖动，位置仅当前会话保留）。
