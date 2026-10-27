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
