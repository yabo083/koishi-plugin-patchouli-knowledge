# 架构决策记录 (ADR) - Patchouli Knowledge

## ADR-001: 迟智机制（Post-hoc Deliberation）与触发时序选型
- **背景**：群友在思维碰撞和高频交锋时，若机器人实时插话总结会严重破坏交流心流与沉浸感；若全天定时总结则缺乏上下文聚焦度。
- **决策**：引入“迟智”特性。基于**消息频率突发检测（Burst Detection）**捕获讨论热潮，但在热潮峰值保持静默并缓存；当讨论频率回落到常态基准并且持续静默满“平息窗口（Quiescence Window）”后，才真正唤醒调度器执行知识萃取。
- **后果**：兼顾了讨论完整性与无侵扰性，彻底消除插嘴杂音。

## ADR-002: 自适应频率基线（Adaptive Cadence Baseline）
- **背景**：不同 QQ 群的聊天底噪天差地别。水群日常 10 条/分，严肃学术群几天才发几句。静态绝对阈值无法跨群工作。
- **决策**：采用 **EWMA (指数加权移动平均) + 滑动窗口速率估计 + 双门限迟滞比较（Schmitt Trigger 思想）**：
  1. `currentRate`：过去 60 秒瞬时速率（换算为条/分）；
  2. `baselineRate`：长期动态 EWMA 基线；
  3. 突发门限：$Rate > \max(\text{minBurstRate}, \text{baselineRate} \times \text{burstMultiplier})$；
  4. 平息门限：$Rate \le \text{baselineRate} \times \text{coolingRatioThreshold}$ 且静默时间 $\ge \text{quiescenceSeconds}$。
- **后果**：无论群聊节奏多快或多慢，均能准确捕捉相对突发事件并平稳结算。

## ADR-003: 知识沉淀核心形态绑定 llmwiki 规范
- **背景**：总结输出如果只是发在群里，很快会被后续刷屏淹没，无法形成可积累资产。
- **决策**：以 `llmwiki` 标准为核心交付形态。在本地目录自动建立/更新：
  1. 结构化词条文件 (`wiki/debates/<id>.md`)，内含 Status, Date, Tags, 观点碰撞矩阵, 共识与未决分歧, 关键发言原话；
  2. 根目录 `index.md`（每篇单行高密度索引）；
  3. 根目录 `log.md`（沉淀流水记录）。
- **后果**：产出物可无缝被外部 Agent、本地知识库、RAG 及群指令双向查阅。

## ADR-004: 本地轻量化存储设计
- **背景**：依赖外部复杂数据库会增加部署门槛与故障率，但纯内存状态重启会丢上下文。
- **决策**：默认提供基于本地文件系统的持久化引擎（轻量级 JSON / SQLite 双模），同时与 Koishi `ctx.database` 保持解耦，既可作为独立引擎单元测试，亦可无缝挂载于 Koishi 宿主。

## ADR-005: 深度对接 ChatLuna 体系与内测静默原则
- **背景**：本地宿主已有高度成熟的 ChatLuna 大模型基座（`E:\Codes\Koishi\koishi-app\external\chatluna`），重复配置独立 API 会造成维护冗余。同时在群聊内测（`854365377`）场景下，严禁任何未经请求的主动打扰与消息广播。
- **决策**：
  1. 插件声明 `optional: ['chatluna']` 服务依赖。当检测到 `ctx.chatluna` 时，优先通过其 `createChatModel` 与平台客户端调用模型，复用其凭据、通道治理与代理网络；
  2. 保持双轨兼容，缺失 ChatLuna 时平滑降级至自带的 Standalone Direct API 模式；
  3. 贯彻「不动的大图书馆」守则：`notifyOnSummarized` 默认硬性设为 `false`，内测群 `854365377` 在讨论平息后仅落盘知识库，**绝不主动发出任何消息**，所有交互均通过群友主动指令触发。

## ADR-006: WebUI 大图书馆知识展厅与管理员可视化控制台
- **背景**：沉淀出的 llmwiki 知识不仅需要作为文件持久化，还需直观、优雅地向管理员展示，以供审核、查阅观点碰撞图谱、监控各群节奏并在线调优参数。
- **决策**：
  1. 内嵌「不动的大图书馆」东方幻想乡暗色学术魔导主题 Web 展厅，基于 `ctx.router` 提供 `/patchouli` 访问入口；
  2. 界面左侧展示馆藏卷帙目录（支持搜索与按群筛选），右侧展示观点碰撞矩阵（支持者/论据/反驳）、共识分歧网格与群友金句墙；
  3. 集成实时节奏仪表盘与参数调优控制台，支持管理员动态校准触发门限。

## ADR-007: 存储根目录锚定与 llmwiki 真理源（raw/）对齐
- **背景**：`storage.wikiDir` 默认 `./data/llmwiki` 由 `path.resolve(wikiDir)` 解析，实际锚点是**进程 cwd**——systemd / 控制台 / 打包脚本以不同工作目录启动宿主时，同一份配置会落到不同位置；同时本地 llmwiki 仓库的核心模型是「`raw/` 真理源 + `wiki/` 编译产物」，插件此前只产出编译产物，词条无法反查原始讨论。
- **决策**：
  1. `resolveWikiDir(configured, baseDir)` 统一解析：留空 → `path.resolve(baseDir || process.cwd(), 'data/llmwiki')`；相对路径 → 以 `ctx.baseDir` 为锚；绝对路径原样使用。`apply()` 把 `ctx.baseDir` 传给 `PatchouliKnowledgeSystem`，构造期 `ensureWikiLayout()` 建全 `raw/sessions/`、`wiki/debates/`、`.patchouli/` 三段骨架；
  2. 词条编译产物落在 `<wikiDir>/wiki/debates/<id>.md`，`index.md` / `log.md` 在根，与本地 llmwiki 仓库结构一致；
  3. 沉淀时把本轮 `DiscussionSession` dump 成 `<wikiDir>/raw/sessions/<id>.json`（`RawSessionDocument`，剥离 Koishi 事件对象），**已存在即跳过**——真理源只增不改；
  4. 词条头部写入 `Source: raw/sessions/<id>.json` 建立双向可追溯；头部不再渲染 `Metrics:`（规模信息保留在 `store.json.metadata` 与 `log.md`）。
- **后果**：配置与部署目录解耦，插件运行时目录可预测；词条具备可复核的原始讨论出处；`raw/` 与 `wiki/` 的职责边界与本地 llmwiki 规范完全一致，可被外部 Agent 以同一套联想/检索协议读取。

## ADR-008: 每日「帕秋莉的回想」= 定时 + 确定性聚类 + 单次归约
- **背景**：Phase 5 需要把流式碎片词条演进为常青词条，但完整 Map-Reduce（先全库扫、再逐组 Reduce）每天要多次唤醒大模型，且候选发现若交给模型会引入不可复核的合并。
- **决策**：
  1. 调度只在每日 04:00 按群触发一次；归约窗口为「最近 24h 新词条」，上下文为 30 天内 `tentative|open` 的旧词条；
  2. 候选簇由纯确定性算法产出（标签 Jaccard ≥ `mergeThreshold`，或标题共享 ≥2 个 2 字词），模型**只能在给定簇内归并**；
  3. 一次模型调用同时产出当日 `recall` 与簇内 `merges`，减少调用次数；越界 merge 逐条丢弃而不是整轮失败；
  4. 落盘顺序固定为「归并常青词条 → 源词条 superseded / 索引移除 / 流水 → 回想词条」；模型失败 / JSON 不可解析零写入；
  5. 幂等键 = 同日同群的 recall 词条 id；日切水位独立落盘，重启补跑、成功封盘、失败 30 分钟退避。
- **后果**：单群每日至多一次模型调用；合并可复核（源 id 必须在候选簇内）；失败不会留下半成品；代价是跨簇的语义相近碎片当天不会被合并，需等标签/标题信号出现。

## ADR-009: 投递设施统一命名为 `miyako-delivery`
- **背景**：目标宿主 bren9np 已加载 `@koishijs/plugin-notifier`（Console 通知中心），`ctx.notifier` 被占用；基础设施插件需要独立命名空间。
- **决策**：
  1. 包名 `koishi-plugin-miyako-delivery`、插件名 `miyako-delivery`、服务名 `miyako-delivery` 三者统一；
  2. 所有消费方只读 `ctx['miyako-delivery']`；`patchouli` 的桥接层 `src/plugin/delivery.ts` **只认该服务**：缺失返回 `NO_DELIVERY_SERVICE`、缺 `broadcast` 返回 `NO_BROADCAST`，不再有 `bot.sendMessage` 降级；
  3. 相册语义唯一实现于 miyako-delivery（`get_qun_album_list` + `upload_image_to_qun_album`），卡片 HTML→PNG 渲染留在调用方，符合「不做渲染 DSL」红线。
- **后果**：与宿主既有通知服务共存；跨插件契约是结构化类型，不需要运行时互相 import。

## ADR-010: ~~公开只读面与管理面物理切分~~（已废止 · 2026-11-10）
- **背景**：曾用独立前缀 `/k` 承载公开只读阅读面（词条 HTML、脱敏 JSON、长图），与管理面 `/patchouli` 切分，避免调参写接口与阅读面共用同一鉴权语境。
- **废止原因**：公开只读面全链路无人引用（卡片不再回链、群内也无指令指向它），留着只是额外的对外暴露面与运维负担；群内问询服务同期删除。
- **现状**：插件只注册 `/patchouli/*`（绑 Koishi 后台管理员），词条经 `GET /patchouli/api/card/:id` 出长图；卡片内不含任何 URL，群聊不输出直链。
- **保留结论**：管理面写接口一律绑管理员；长图渲染失败返回 `null` 并透明回退无图版式（不伪造图片）。

## ADR-011: LLM 端点协议做成可插拔 Seam，默认 OpenAI Responses
- **背景**：原实现把 `POST /chat/completions` 的 URL、`messages` / `max_tokens` / `response_format` 与 `choices[0].message.content` 解析硬编码在 `ModelDispatcher.postCompletion`。OpenAI 已主推 Responses API（`input` / `max_output_tokens` / `text.format` / `output_text`），今后还可能出现新协议；每次换协议都改主链路不可维护。
- **决策**：
  1. 抽出 `ModelProtocol` 接口（`url / build / parse / isFormatRejection`），每个协议一个模块，集中注册在 `protocols/index.ts`；
  2. 默认协议改为 `responses`，`chat-completions` 保留为兼容选项；未知 id 回退 `responses` 并告警；
  3. `ModelDispatcher` 只保留传输职责：fetch、超时、取消、可重试错误、400 格式降级；请求体与响应解析完全委托协议；
  3.1 默认 Responses 走 **SSE 流式**（`stream:true`），协议 `read()` 负责事件流解析；公益站按流式与缓存命中判别，非流式长请求有封号风险；
  3.2 请求携带固定 `prompt_cache_key`，并解析 `cached_tokens` 以确认缓存命中；`store:false` 只关闭留存、不影响前缀缓存；
  4. ChatLuna 通道不经协议层（由 ChatLuna 适配器决定），插件只做启动校验与日志提示；
  5. `DispatcherConfig.responseFormat` 语义改为「输出格式」，由协议映射到 `text.format` 或 `response_format`，业务层无需感知协议差异。
- **后果**：新增协议只需一个模块 + 注册表一行 + 配置枚举；`dispatcher` 的解析分支不再随协议增长；代价是协议模块之间不共享请求字段（由各自模块承担映射），并需要为每个协议维护一份响应解析测试。

## ADR-012: 词条以讨论脉络为主体、结构化栏目降为索引
- **背景**：旧词条过于碎片化——一句话摘要、一两句背景、矩阵卡片、项目符号与引文之间没有连续叙事，读者无法顺着时间线理解群聊讨论如何展开；回想词条已带 `narrative` / `related` 但管理面板从不渲染，反而被空的「暂无观点矩阵 / 暂无原始引用」大占位块占满。
- **决策**：
  1. `WikiEntry.narrative` 升格为双语义主体字段：`debate` 词条为第三人称旁观者语气的讨论脉络（3~5 段、以时间为轴、原话用「」署名嵌入），`recall` 词条保持第一人称回想；Markdown 渲染顺序为脉络先行——`## 讨论脉络`（recall 为 `## 回想`）置于 `## 观点碰撞矩阵` 之前；
  2. 新增 `glossary` 字段（名词注：群内黑话 / 专有名词的语境释义），沉淀词条与回想 / 归并词条共用同一套归一化（去重、缺字段丢弃、上限 8 条），Markdown 渲染为摘句前的 `## 名词注`；
  3. 观点矩阵与引文保留在数据与 Markdown（llmwiki 契约要求），但 Web 详情页中矩阵降为默认折叠的 `<details>` 争点对照、空栏目整体隐藏、回想词条永不展示摘句；
  4. 管理面板详情页重排为「导语 + 起因行 → 讨论脉络/回想 → 相关线索（recall）→ 争点对照（折叠）→ 落点双列 → 名词注 → 摘句」；公开阅读页同步同一顺序；
  5. 生成预算上调：插件默认 `maxTokens` 3000 → 6000，以容纳 600~1200 字脉络；
  6. 阅读区视觉收口：相关线索 / 落点 / 名词注统一为无外框、发丝线分隔的扁平结构，附录争点改为固定列宽对照表（# / 立场 / 支持 / 质疑 / 论据 / 反驳）；回想列表使用琥珀 scroll-text 图标，与词条的 green spore 图标区分；正文内联昵称放大到 0.95em。
- **后果**：输出更长、生成成本上升；旧词条没有 `narrative` 时详情页回退展示 `## 背景` 小节，不丢内容；Markdown 解析方（API 详情、公开视图）同时接受 `## 讨论脉络` 与 `## 回想`。
- **修订（Phase 14）**：线上词条仍呈发言点名式流水账——脉络 Prompt 改为「按问题如何推进」组织（每段对应论证一步、段首点明争点、每段点名 ≤3 人、禁止逐人罗列、段间因果/转折承接）；新增署名规范（昵称原文不加括号引号，「」只用于逐字原话）与名词注「只依原文含义、禁止外部知识补全、不收通用词」红线；争点对照每条一句 ≤50 字。详情页矩阵与摘句进一步合并为单个「附录」折叠区（无脉络旧词条默认展开）；管理面板拆分「回想」独立页签（`kind` 优先、id 形态回退，归并常青词条留在词条页），正文经 `mentionize` 把群友昵称渲染为内联胶囊；相关线索改为序号行+摘要的整行按钮、超 8 条折叠。

## ADR-014: 以跨时间「主题」替代每日回想
- **背景**：旧「帕秋莉的回想」每天把当日词条做一次汇总，再按候选簇归并并 superseded 源词条。实际运行后用户指出：这更像日记，而不是最初设想的「全局校准者」——它没有跨时间持续识别同一主题、把新旧词条归入长期主题。
- **决策**：
  1. 普通 `debate` 词条只承担时刻沉淀；新增 `kind:'topic'` 作为长期聚合视图，由每日主题校准作业维护；
  2. 校准只处理尚未进入任何主题时间轴的普通词条，按标签/标题确定性分组（已有主题优先），每组一次模型调用写主题综述与时间轴贡献；已有主题沿用 id 追加，新主题派生稳定 id；
  3. 不再生成每日 `recall` 词条，**不**把源词条标 superseded、不改写源词条；主题 Markdown 用 `## 主题综述` + `## 时间轴`；
  4. 聚类采用完全链接并剔除高频通用词，避免「明日方舟」这类通用标签把整个群聊串成巨主题；
  5. 前端页签「回想」改为「主题」，主题详情使用竖向时间轴；公开页同构。
- **后果**：旧 recall 词条仅保留兼容读取，不进入主题页；主题数量取决于候选分组的语义一致性，宁可少建也不硬合并；每次校准只处理未归档词条，天然幂等。

## ADR-015: 相册候选走 `ctx.schema.set` + `Schema.dynamic`；知识周报 cron 由上层配置、底层调度
- **背景**：旧实现把相册候选写死在模块级 `Config`（`bootAlbumOptions()` 读 `process.cwd()` 的缓存）里，运行时再用 `Config.dict.topicDelivery.dict.albums.inner = ...` 就地改写 Schema。schemastery 的 Schema 不可变约定被绕过，且**没有任何事件通知 Console**——`console.services.packages` 只在 `internal/fork` / `hmr/reload` 时重播，因此新建相册后必须重启插件或重开页面才出现在「添加项目」下拉里；缓存路径还绑死 cwd，配置了自定义 `wikiDir` 时启动候选永远为空。此外知识周报的 cron 表达式硬编码在 `scheduleCron('30 4 * * 1')`，宿主无法改期。
- **决策**：
  1. 配置项改为 `Schema.array(Schema.dynamic(ALBUM_SCHEMA_KEY))`；`ctx.schema.set(ALBUM_SCHEMA_KEY, albumSchemaUnion(...))` 注入候选（`SchemaService.set` 发 `internal/schema` → Console `SchemaProvider.refresh()` → 向在线页面广播），改名 / 新增相册**无需重启**；
  2. 探测范围从 `channels` 白名单扩到「白名单 ∪ `get_group_list` 全部群」（上限 40）：相册是投递目标，监听白名单不是它的必要条件；
  3. 探测结果按群合并旧缓存（本轮为空的群保留旧候选），退群才丢弃；缓存落 `<wikiDir>/.patchouli/albums.json`，apply 先读、ready 后真探测、此后 15 分钟复探；
  4. union 首位固定空值：Console「添加项目」用第一个 const 当新行默认值，新行必须默认不上传；
  5. `topicDelivery.cron` 成为知识周报的排程规则（默认 `30 4 * * 1`），`miyako-delivery` 只提供 `scheduleCron(expr, run, { timeZone: 'Asia/Shanghai' })`；表达式无效时不注册并留告警，不静默改期；
  6. 去重键从「ISO 周」改为**触发分钟桶**：同一分钟内的重载不重复上传，cron 改成每日 / 每月也不会被「本周已跑」误拦。
- **后果**：表单候选项的唯一来源变成 `ctx.schema`，`Config` 恢复为纯声明；探测对外部 QQ 接口的依赖被限制在 15 分钟一次、7 个群；代价是每 15 分钟一次 `get_qun_album_list` 调用，且 union 长度随群相册总数增长（上限 400）。

## ADR-016: 势能触发器默认阈值由真实语料分布标定（τ=240s / Θ_min=20 / ρ_min=1.2）
- **背景**：Phase 7 要求 `Θ_min` / `burstMultiplier` / `ρ_min` / `τ` 一律由回放分布报告给出，禁止拍脑袋；§7.5.1 已用解析式证明固定 `Θ=10` 会让闲聊常驻 BURSTING，但没给出可用数值。
- **语料**：bren9np 实例 `<wikiDir>`（`/root/.koishi/data/instances/default/data/llmwiki`）拉回本机 `tmp/`：**88 份 `raw/sessions/*.json`**（正样本 A，85 份来自群 966138163）、**40 份 `.patchouli/discards/*.json`**（其中 `FLOOR` 8 / `MODEL·LOW_DENSITY` 15 / `MODEL·FRAGMENTED` 12 / `FAILURE` 5）、慢群 635492503 真实会话 2 份。
- **样本口径修正**（依 §7.5.6）：`C1`（结构性噪声）**只取 `kind=FLOOR`**；`FAILURE` 是运行时失败、对内容无判定，不参与误触率；`C2`（语义低价值）取 `kind=MODEL`，只比较「不高于旧模型」。`B1` 用 A 集时间戳 ×10 拉稀合成，仅作旁证——它改变节奏不改变内容，不能代表真实慢群（下文盲区二）。
- **方法**：临时脚本 `tmp/replay-calibrate.mjs`（交付前删除）逐会话按时间升序喂 `PotentialTracker`，记录逐条 `(E, N, ρ, S_turn, Q)` 与冻结门限下的触发布尔，输出分位数与敏感性网格。
- **实测分布**（`maxQ` / `maxρ`，单位：nat / 无量纲）：

| 样本 | n | maxQ p10 / p50 / p90 | maxρ p10 / p50 / p90 |
| :--- | ---: | :--- | :--- |
| A 真实已沉淀 | 88 | 29.7 / 62.7 / 92.1 | 1.27 / 1.54 / 1.73 |
| B1 A×10 拉稀 | 88 | 9.1 / 13.9 / 19.2 | 1.31 / 1.67 / 1.99 |
| C1 结构性噪声 | 8 | 6.2 / 9.7 / 10.4 | 1.18 / 1.29 / 1.52 |
| C2 语义低价值 | 27 | 17.5 / 26.8 / 39.4 | 1.12 / 1.32 / 1.70 |
| 慢群真实 635492503 | 2 | 25.3 / 26.2 / 26.2 | 1.49 / 1.81 / 1.81 |
| 合成·高多样性闲聊 6 条/分 | — | 55.3（稳态） | 1.67 |
| 合成·高多样性闲聊 3 条/分 | — | 28.5（稳态） | 1.65 |
| 合成·慢速深聊 5×120 字 / 90s | — | 10.9 | 3.43 |

- **取值**：
  1. `τ_info = 240s` 保留（§7.1 定值；上表 90s 间隔保留 77% 势能，实测深聊确能累到 10 以上）；
  2. `Θ_min = 20`：`maxQ` 在 C1 与 A 之间留出 10.4 → 29.7 的空档，20 落在空档内；
  3. `ρ_min = 1.2`：A 的 `maxρ` p10=1.27，取值必须低于它，否则正样本被自己的密度判据毙掉；
  4. `burstMultiplier = 2.5` 保留：全局倍率在 A（62.7）与高多样性闲聊（55.3）之间无法分离，逐群 `b_Q` 才是分离手段（§7.5.1 的原始主张）；扫参显示 `ρ_min ≥ 2.2` 会把 A 召回打到 9%，故倍率不作为主旋钮。
- **冻结门限下的召回/误触**（`Θ=20, ρ=1.2`）：A **98.9%**、B1 5.7%、C1 **0%**、C2 55.6%（旧频率模型对 C2 的触发率是 100%，故未劣化）。旧频率模型：A 100%、B1 **0%**（拉稀后 60s 窗内恒 1 条）。
- **已量化盲区（如实记录，非缺陷掩盖）**：
  1. **B1 的 ≥90% 召回不可达**：任何 `Θ ≤ 20` 都达不到（B1 的 p90 只有 19.2），根因是内容而非阈值——拉稀后的短句 `I≈1.3`，漏桶只能积到 14 上下。§7.5.6 已预告，本 ADR 用数据确认。
  2. **冷启动慢群不触发**：合成「5 条 120 字 / 90s」`maxQ=10.9 < 20`。逐群 `b_Q` 从 0 起步时 `Θ_burst = max(20, ·) = 20`，仍被 `Θ_min` 挡住。要覆盖这一场景必须下调 `Θ_min` 到 10 量级，代价见盲区三。
  3. **冷启动窗口的闲聊误触**：高多样性闲聊 6 条/分稳态 `Q≈55 > 20`。一旦 `b_Q` 学到该量级（`Θ_burst = 137`）即自动关闭，但装上插件后的前几分钟存在误触窗口；把 `Θ_min` 抬到 60 可消除该窗口，代价是盲区二变成永久性。
  4. **两盲区互斥**：固定 `Θ_min` 无法同时满足「不误触活跃闲聊」与「捕获少量高密度长文」，因为二者在 `Q` 上的间距小于 `ρ` 能提供的分离度（A 的 ρ 1.27~1.73 与闲聊 1.67 重叠）。**这是产品决策**，本轮按 roadmap 原文实现单一路径（`Q > Θ_burst` **且** `ρ ≥ ρ_min`），决策留档待定。
- **后果**：默认值 `'rate'` 模式零变化；`'potential'` 需线上 shadow 对照 ≥3 天再切换（部署运维范围，不在本轮交付内）。标定脚本与语料已在交付前从 `tmp/` 删除，可复现路径见本 ADR 的方法段。
- **相位时间线回放（同一语料、真实 `BurstQuiescenceDetector`、注入时钟与定时器）**：把 88 份会话 + 40 份丢弃轮按 `channelId` 串成连续流（保留真实间隔，共 9756 条），分别以 `triggerMode='rate'` 与 `'potential'` 跑一遍：

| 群 | 条数 | rate 突发 / 交付 | potential 突发 / 交付 | potential `maxQ` / `maxρ` |
| :--- | ---: | :--- | :--- | :--- |
| 966138163 | 9584 | 90 / 117 | **52 / 95** | 129.3 / 3.82 |
| 635492503 | 98 | 4 / 4 | **4 / 4** | 27.3 / 3.46 |
| 854365377 | 74 | 1 / 1 | **1 / 1** | 33.4 / 1.25 |

  结论：两个小群召回完全不变（慢群真实样本 `maxQ=27.3 > 20`，正是要靠势能才能稳定捕获的那类），主活跃群突发数下降 42%，与 §4.3「调度频次降低 60%~75%」（模型侧门控再降一层后的合计口径）方向一致。`potential` 模式在真实流上不会退化成「常驻 BURSTING」——每轮都正常 `BURSTING→IDLE`，`Q` 回落判据（闭式）生效。
- **实现期修正（冷却门限冷启动）**：§7.5.2 的 `Θ_cool = b_Q · coolingRatioThreshold` 在 `b_Q = 0` 时给出 `Θ_cool = 0`，而 Q 的指数衰减在浮点上永不精确归零（发言人能量只在 push 时剪枝），于是 `Q ≤ 0` 永不成立、`potentialCrossingAt` 返回 `null`、`rearm` 不排任何定时器 ⇒ 群**常驻 BURSTING**、只剩 120 条软切片（实测：6 条长文建仓后 tick 80 次仍是 BURSTING，零交付零丢弃）。定稿改为 `Θ_cool = coolingRatioThreshold × max(thetaMin / burstMultiplier, b_Q)`：`b_Q` 高于冷启动下限时退化为原式，冷启动时迟滞带仍成立（`20/2.5×1.1 = 8.8 < 20`）。状态机与遥测共用同一个导出函数 `potentialCoolThreshold`，无第二套口径。

## ADR-017: 脱敏名单取 participants ∪ raw 会话 userName；ASCII 名走词边界、中文名整串替换

- **背景**：灰测转发两次翻车。第一次 `VMNXD` 裸奔在综述——`PublicWikiView` 契约不携带 `participants`，
  `reserveRealNames` 拿不到名单。补了 `extraNames` 后第二次仍有 `7` 裸奔，且 `千聆` 没换。
  根因两条：① 单字符/纯数字昵称被守卫整条跳过；② 边界规则对中文名也生效，
  `与千聆进一步` 左邻是汉字，边界判据直接失败，中文名一个都没换。
- **决定**：
  1. 真名清单 = `record.participants` ∪ `raw/sessions/<id>.json` 的全部 `userName` ∪ 视图结构化字段。
     原始会话的 sender 是权威来源——`participants` 是模型归纳的，会漏人（本例 `7` 在 participants 里，但模型也可能整条不写）。
  2. 替换策略按字符集分，不按长度分：
     - **纯 ASCII 名**（`7` / `Vader` / `VMNXD`）走 `(?<![A-Za-z0-9_])NAME(?![A-Za-z0-9_])`：
       左边挡 `1527` 里的 `7`、`Vaderx` 里的 `Vader`；右边只要求不是 ASCII，所以 `Vader指出` 这种中文紧贴仍命中。
     - **含非 ASCII 的名**（`千聆`、`念。`）走整串替换：中文没有词分隔符，紧贴汉字才是常态。
  3. `canonicalNameKey` 把 `VMNXD 1606987772` → `VMNXD`、`空庭流萤（B服…）` → `空庭流萤`，复合昵称与底名共享假名。
- **已知代价**：`第7回合` 这类「数字紧贴非 ASCII 字符」的写法会被当成昵称替换（`7` 是真实昵称时无法区分）。
  相比把真实昵称留在外发图片里，这个代价可以接受。

## ADR-018: 非测试群只读——agent 不得向真实群发送任何消息

- **背景**：为验证 shadow 判据的线上遥测，agent 向生产群 `966138163` 连发 10 条探针消息。
  两个后果同时成立：① 打扰真实群友；② 目的没达到——机器人自发消息在 OneBot 侧上报为
  `message_sent`，不进 Koishi 的 `on('message')`，遥测里的 `observedMessages` 根本没涨。
- **决定**：
  1. 测试群唯一：`836510950`。探针、调试指令、卡片验证、埋点核对一律只发这里。
  2. 其余一切群（`966138163` / `635492503` / `854365377` / 机器人新加入的任何群）按**只读**对待：
     只能被动接收真实群友消息，agent 不得发起任何出站动作（消息 / 相册 / @ / 点赞）。
  3. 需要真实群侧的数据，用离线回放或读取服务端已有日志 / 台账，不靠「发消息制造」。
  4. 归属不明确时默认非测试群，停手问用户。
- **落点**：写入 `AGENTS.md` §2 红线第 0 条（含群号分类表），是本项目对 agent 行为的最高优先级约束。
- **范围**：只约束本仓库 agent 的操作；同机其他插件的投递策略由各自仓库定义。

## ADR-019: 脱敏改为「结构优先」——人名走双链，查表替代 NER

- **背景**：脱敏一直是输出侧后处理，只能靠文本规则去「找」名字。中文没有词边界，每遇到一种新形态就打一个补丁：
  ASCII 词边界（`1527` 里的 `7`）、复合昵称底名、单字中文名（`夜` vs `深夜`）、chip 两侧空格。
  单字名尤其无解：整串替换会改写所有含该字的词，不替换会漏人。
- **决定**：
  1. **把「谁被提到」变成结构信号**：prompt 契约要求正文提到群友时一律写 `[[昵称]]`（llmwiki 双链，
     与 Participants 行同一约定）。
  2. 脱敏先处理双链：`[[昵称]]` 的内容做**字典精确查表**替换——任意长度、单字不再特殊，
     概念双链（`[[数值膨胀]]`）原样保留。
  3. 渲染侧只剥**人名**双链的括号并交给 chipify，概念双链保留可见。
  4. 裸名规则降级为兼容层（旧词条 / 模型漏写链接）：多字整串替换；单字走左右双线索上下文门
     （左：串首/标点/引号/连词；右：说话动词/顿号/句读），宁可漏判也不改写正常中文。
- **理由**：字典查表是 O(1) 精确匹配，不依赖分词、不依赖语料；每新增一种昵称形态都不再需要新规则。
  旧词条的裸名由兼容层覆盖，行为不回归。
- **残余风险**：单字昵称若在正文里以裸名出现且不在提及语境（如「夜很生气」），仍会漏判——
  这类文本与普通词汇不可区分，任何本地启发式都无法两全；双链化后该形态应随词条重生成而消失。

## ADR-020: 全量审计（5 区并行）与「结构优先」修复原则

- **背景**：0.8.21~0.8.28 是连续八次小步修补，没人对全库做过一次横切审计。审计按文件边界切成五区并行（脱敏/卡片、触发引擎、插件主循环、数据层、Web/API），每区只读、要求给出 `文件:行号`、可复现输入与「确认无问题」段落。
- **关键发现（均已修）**：
  1. **P0 别名二次替换**（`mask.ts`）：逐名 `split/join` 会让后处理的名字命中先写入的假名——`张三→魂魄妖梦`、`妖梦→铃仙` 时正文出现不存在的「魂魄铃仙」。改为**一个交替正则、一次 replace**，替换结果不回流；同一根因下 `[[概念链]]` 被裸名规则打穿也一并修掉（按 `[[…]]` 切流，链内只做字典替换）。
  2. **P0 单字名线索集不完整**：`夜` 在「。夜说」「句尾」处漏判。线索集改为**左右镜像**（含句读与 EOS）。
  3. **P0 chipify 在整段 HTML 上替换**：`masked:false` 下名字可打穿自身 chip 标记（`class="nm"`、`--nm-bg`）。改为按标签/实体/双链 token 化，只替换文本片段。
  4. **P0 台账 `close()` 丢队列**：`dispose` 时在途记录（含最后一条 digest）全部静默丢弃。改为一律排空，`closed` 只拦新记录。
  5. **P0 bootstrap 的 XFF 可伪造**：公网直连自填 `X-Forwarded-For: 127.0.0.1` 可拿到管理密钥。改为只有 loopback 对端才采信 XFF，且取最右一跳。
  6. **P1 守卫 fail open**：宿主 router 无 `use` 时守卫静默不装但路由照注册。改为不注册并告警。
  7. **P1 并发**：`storage.load` 与首次 commit 竞争吞首条写入；`media.take` 的 list→read→unlink 是 TOCTOU（两群可拿同一张图）；`used/` 冷却锚定 mtime 导致回收失效；`ensureFilled` 单飞失效。
  8. **P1 口径错误**：`invokeRaw` 在 `structured` 下把**词条 schema** 强加给主题校准（必定失败）；精简/主题提示词未同步 `[[昵称]]` 契约；ready 告警还写着已被删除的「bot 直发」降级。
  9. **P2 时基混用**：建仓回溯环用逻辑时间算 cutoff 却拿原始 timestamp 过滤，时钟漂移会让势能种子永久为空。
- **修复原则**：不允许「再加一条特例」。同一类问题必须收敛到**一个结构**——匹配收敛到单次交替正则，文本收敛到 token 流，安全边界收敛到「谁能写这个字段」。
- **门禁**：`tsc` 零错误、`pnpm test` 332/332；新增 30 条用例（含每条 P0 的复现回归）。


## ADR-021: 势能门限线上再标定——Θ_min 20→28，ρ_min 保持 1.2（2026-11-13）

- **背景**：shadow 跑满 49 h 后按「三天对照」拉出数据，结论与 ADR-016 的方向相反——线上 `potential.ready` 52 次 > `rate.ready` 30 次，势能更激进而非更保守。首次汇报曾建议「抬 ρ_min 到 1.6–1.8」，本次用全量语料回放证伪该建议，并给出修正值。
- **语料**：bren9np 拉回 **`raw/sessions/` 96 份**（A，含 11-11~13 新增 8 份）+ **`discards/` 40 份**（C1=FLOOR 4、C2=MODEL 35、FAILURE 1）。三天 ledger 的 sessionId 可与 discard 文件名一一对上，唯一成功沉淀落在 `raw/sessions/2026-11-13-session-5eee259bab.json`。
- **方法**：临时脚本按时间升序逐会话喂 `PotentialTracker`，扫 `Θ×ρ` 网格；冻结门限口径 `Q > Θ 且 ρ ≥ ρ_min` 与线上 `evaluateVerdicts` 同式（`b_Q` 远低于 `Θ_min`，自适应项不参与）。
- **合并后分布**（maxQ / maxρ / ρ@maxQ，nat / 无量纲）：

| 样本 | n | maxQ p10 / p50 / p90 | maxρ p50 | ρ@maxQ p10 / p50 / p90 |
| --- | ---: | --- | --- | --- |
| A 已沉淀 | 96 | 29.2 / 61.1 / 89.7 | 2.18 | 1.26 / 1.53 / 1.73 |
| C1 结构性噪声 | 4 | 4.1 / 8.4 / 9.7 | 1.52 | 0.98 / 1.00 / 1.23 |
| C2 语义低价值 | 35 | 15.7 / 22.9 / 27.9 | 2.07 | 1.15 / 1.39 / 1.78 |

- **关键事实：ρ 不可作为分离轴**。A 的 `ρ@maxQ`（p10=1.26）与 C2（中位 1.39）完全重叠——判废样本同样高交互、高 `ρ@maxQ`，只是 `Q` 峰值低。`ρ_min` 任何 1.4+ 的取值都先伤 A 再伤 C2：`ρ_min=1.6` 时 A 71%/C2 34%，`ρ_min=2.0` 时 A 18%/C2 3%，`ρ_min=2.2` 时 A 6%。「抬 ρ_min」被证伪，ADR-016 里 1.2 的取值本身就是对的（它只是兜底不设限，分离全靠 `Θ`）。
- **取值**：`Θ_min = 28`——恰好落在 C2 p90（27.9）与 A p10（29.2）的空档里；`ρ_min = 1.2` 不动。冻结门限实测：
  - **全量**：A **89%**（85/96）、C1 **0%**、C2 **11%**（4/35）。
  - **三天窗口**（8 份成功 + 17 份判废）：触发 7/25，其中 6 真成功 + 1 判废漏网（105 条灌水 `maxQ=58.4`，内容型高 Q 只能靠模型门控）；**调度精确率 86%**，误触成本下降 94%。漏掉的 2 份成功 `maxQ` 25.2 / 26.7，属接受范围（C2 误判率 93% 证明 20~28 区间基本是模型判废区）。
  - 旁证：θ=25 为 A 94%/C2 31%（C2 偏多），θ=30 为 A 85%/C2 11%（多杀 4 个 A）；28 是该语料上的最大分离点。
- **与 ledger 结论的口径差异**：ledger 的 `potential.ready` 记的是「裁决时刻」布尔，session 级口径应该用「整轮 maxQ」——三天 13 条判废轮的回放 maxQ 与 A 分布重叠很小，正是「会话内瞬时过阈但整轮不达标」的形态；之前「potential 过滤不了误触」是按裁决时刻采样的伪证。
- **部署落点**：`thetaMin` 可经 `koishi.yml` 配置，`updateParameters` 的锚点即 `config.trigger`；但 `store.json` 的 `cadence.<群>.options` 逐群持久化会覆盖 yml，故两处同步：`koishi.yml` 的 `trigger` 块补 `thetaMin: 28 / rhoMin: 1.2`，`store.json` 两群 `options.thetaMin` 22.941/19.963 → 28。flock 重启后 `config` startup 记录与 `burstThreshold:28`（cool 12.32）已见账。**`minBurstRate` 锚点保持 6 不动**：作为 shadow 对照组，rate 侧漂移只由反馈驱动，校准变量保持单因子。
- **遗留**：①`potential` 切换决策仍待观察——新门限下 shadow 再跑 ≥3 天，若 potential-ready episode 的 dispatch 精确率显著高于 rate 再切；②B1 拉稀与冷启动慢群盲区在 Θ=28 下等比恶化（已在 ADR-016 量化，接受）；③`TUNING_LIMITS.thetaMin=[10,60]` 与 `minBurstRate=[3,8]` 不随本次变更，AIMD 可在区间内继续漂移。

## ADR-022: 运行时状态与宿主 config 解耦——控制台启停被翻成 reload 的根因（2026-11-23）

- **现象**：控制台点「停止」后 `koishi.yml` 写入 `~` 前缀，1–2 秒后被写回启用并重新 `apply`；点「启动」后实例在跑（日志有初始化输出）但左侧状态点仍是灰的，偶发「此插件已在运行且不可重用」。手工 restart 可恢复。
- **观测**：`DEBUG=koishi:loader*,cordis:registry*` 下抓到 18:04:07–18:04:37 的序列——`unload` 与 `apply` 交替、`koishi.yml` 的 mtime 每次随之更新；把实例从 `group:xik6k5 › group:fqaogn` 移到 `plugins` 顶层后 loader 仍把位置写回原嵌套处，说明层级不是根因。
- **根因**：插件在运行期改写宿主 `config` 对象（`Object.assign(this.config.topics, overlay)`、`config.dispatcher.customSystemPrompt = …`）。Koishi loader 在启停时会序列化/比较这棵配置树，运行期写入被当作「配置变更」，把用户点下的「停止」翻成 reload；apply 期异步任务（相册探测 / 索引重建 / 端点握手）在卸载后仍触达 `ctx.schema.set`，cordis 抛 `cannot create effect on inactive context`，事务中断 → 内存里的键前缀（`~xxx`）与 yml 不一致。
- **修法**：`PatchouliKnowledgeSystem` 持有 `topicRuntime`（`config.topics` 的深拷贝）与 `promptOverrides`；`TopicScheduler` 拿 `system.topicConfig` 的实时引用，热更新不重建实例。`ModelDispatcher` 增 `setPromptOverrides` / `customSystemPromptText` / `topicPrompt`，`systemPrompt` 改读覆盖而非 `config`。`persistCustomPrompt` / `persistTopicPrompt` 只落盘并返回规范化值，由 system 推进覆盖；Web API 改调 `system.saveCustomPrompt` / `saveTopicPrompt`。
- **契约**：新增 `CONFIG-READONLY-01`（启动回灌与运行期热更新后宿主 `config` 逐字节不变，同时运行时值与调度器解析即刻生效）；`API-PROMPT-*` 断言改测运行时覆盖，并显式断言宿主 `config.dispatcher.customSystemPrompt` 保持 `undefined`。
- **不变量**：① 对 `ctx` / 宿主 `config` 的写入只允许发生在插件自有字段；② `dispose()` 逐项容错、绝不抛（0.8.53）；③ apply 期异步任务的每个 `await` 之后必须检查 `disposed`。
- **补充（0.8.55）**：「已在运行且不可重用」这条横幅另有独立成因——`@koishijs/plugin-config` 的渲染条件是 `runtime.id && !runtime.forkable && current.disabled`，`forkable` 即插件的 `export const reusable`。未导出时默认 `false`，于是**任何停用态**都会挂这条警告，与是否真的残留实例无关。插件状态全在 `apply()` 闭包与 `PatchouliKnowledgeSystem` 内、`dispose()` 逐项还原，因此导出 `reusable = true` 是安全且必需的；新增 `PLUGIN-REUSABLE-01` 固化。

## ADR-023: 包入口不得有 default 导出——loader 的 unwrapExports 会吃掉全部插件元数据（2026-11-23）

- **现象**：控制台「停止」后 yml 写成 `~id`，但左栏状态点不变灰、详情页黄条「此插件已在运行且不可重用」常驻；对照同实例另外 10 个 `~` 停用插件一切正常，只有本插件异常。`export const reusable = true` 加了也不生效。
- **根因**：`@koishijs/loader` 的 `unwrapExports(module) = module?.default || module`。包入口 `src/index.ts` 写了 `export default apply`，于是 loader 拿到的插件对象是**裸 `apply` 函数**，`reusable` / `Config` / `inject` / `name` 全部丢失。`MainScope.setup()` 读 `this.plugin['reusable']` 得 `undefined` → `isReusable=false` → `isForkable=false`。
- **连带后果**：① 黄条条件 `runtime.id && !runtime.forkable && current.disabled` 恒成立（0.8.55/0.8.56 的 `reusable` 导出被 default 短路，所以“加了也没用”）；② 状态点读 `forks[key].status`，非 forkable 插件启停作用在**共享的 MainScope runtime** 上，`runtime.id` 要等 `children` 清空才消失，客户端拿不到"已停"的快照，表现为点了不变灰；③ `inject` 声明失效，插件不再按服务依赖排序启动；④ 官方插件（esbuild 命名空间产物，无 default）全部正常，故“只有我们异常”。
- **修法**：删除 `export default apply`，入口只做命名空间导出（`apply` / `name` / `Config` / `schema` / `inject` / `reusable`）。实测诊断 `[diag] forkable=true`（修复前 `forkable=n/a`，修复后 `true`），0.8.59 起启动单次 `apply`、零回弹。
- **契约**：`PLUGIN-ENTRY-02`——用 `createRequire` 读 `lib/index.js`，断言 `default === undefined` 且 `apply`/`reusable`/`inject`/`Config` 都挂在模块对象上。
- **判据（可复用）**：Koishi 插件只要出现「启停 UI 不跟随 + 横幅常驻 + 其他插件正常」，先查包入口是否存在 `default` 导出（含 `module.exports = apply` 且把元数据挂在函数上的写法），再看 `reusable/config/inject` 是否真的被 loader 读到。

## ADR-024: 配置分层——插件页只留五块，深度参数进自建面板（2026-11-23）

- **背景**：配置表单 30+ 字段平铺，用户判定「太冗杂」。折叠方案在该版本不可用：`.collapse(true)` 挂在 `intersect` 子段上被强制 `foldable:false`；挂在顶层字段上虽渲染成折叠面板，但点「展开以编辑」后内容不出现（只有 `...` 菜单的「展开」能恢复），属 `el-collapse-transition` 与 `v-show` 叠加的组件缺陷。
- **结构**：插件页只留 `modelConfig`（置顶）/ `enabled` / `subscriptions`（表格）/ `features`（`entries`/`weekly`/`topics`/`media` 四个启停总闸）/ `storage.wikiDir` / `security.apiToken`；其余字段 `.hidden()`，值仍保留。`features` 只控制「此刻是否运行」，关掉不解构任何参数。
- **覆盖层**：深度参数（`trigger`/`topics`/`media`/`query`/`judge`）由自建面板写入 `<wikiDir>/.patchouli/settings.json`，读取顺序「覆盖 > config」，**不写宿主 config**（守 ADR-022）。
- **表格渲染**：`Schema.array(Schema.object(primitive))` 必须链 `.role('table')` 才走 table 组件（`schemastery-vue/src/index.ts` 的注册条件），否则退化成每行一张展开卡片——这是「加了行却不是表格」的直接原因；`adminUsers` 这类 `string[]` 加同一 role 后是无表头单列表格。
- **文案**：description 只留格式与单位，删掉解释性长句。`triggerMode` 可见枚举只留 `potential` / `rate`，`shadow` 以 `.hidden()` 保留在 union 里（旧配置必须能加载）。
- **补充（0.8.73，多对多订阅）**：单值 `target` 无法表达「一个群的产出投多个相册」与「多个群投同一相册」。改为 `targets: string[]`（元素 `@chat` 或 `群号/相册ID`，空数组 = 只沉淀不投递），旧 `target` 单值读取时归一为 `[target]`。订阅编辑搬进浮窗的「订阅」视图：目标为标签式 chip 列表，`+` 弹出候选（本群聊天 / 机器人可见的群相册，显示 `群名 · 相册名`），候选来自相册探测缓存并经 `GET /patchouli/api/albums` 暴露；保存走 `POST /patchouli/api/subscriptions` 写入覆盖层（settings.json），优先级「覆盖 > 宿主 config」，不写宿主配置。Koishi 插件页的表格保留给直接改 yml 的场景。
