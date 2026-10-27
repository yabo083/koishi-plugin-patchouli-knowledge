# Patchouli Knowledge 演进路线图 (Roadmap)

## Phase 1: 规范检索与架构规划 (Done)
- [x] 查阅全局 CDC 规范与 llmwiki 标准契约
- [x] 确立项目定位与模块划分 (Trigger, Dispatcher, Wiki/Storage, Plugin)
- [x] 定义全局 TypeScript 共享类型系统 (`src/types.ts`)

## Phase 2: 核心引擎与原型实现 (Done)
- [x] 建立 CDC 声明层 (L0 宪法, L1 记忆, L2 模块契约, L4 规格表)
- [x] 研发自适应突发与平息触发器 (`src/trigger/`)
  - [x] EWMA 动态基准速率估算器 (`baseline.ts`)
  - [x] 双门限迟滞突发/平息状态机 (`detector.ts`)
- [x] 研发帕秋莉知识调度器与 Prompt 矩阵 (`src/dispatcher/`)
  - [x] 不动的大图书馆智性沉淀 Prompt 矩阵 (`prompts.ts`)
  - [x] OpenAI 兼容 API 调度执行器 (`dispatcher.ts`)
  - [x] ChatLuna 体系原生服务桥接与模型调用
  - [x] 触发器动态参数自校准机制
- [x] 研发 llmwiki 沉淀与本地存储层 (`src/wiki/`)
  - [x] llmwiki Markdown 模板与 `index.md`/`log.md` 自动维护器 (`engine.ts`)
  - [x] 本地持久化与条目检索仓储 (`storage.ts`)
- [x] 研发 Koishi 插件适配层与指令系统 (`src/plugin/`)
  - [x] 消息事件中间件流式接入
  - [x] 管理与查询指令 (`patchouli.status`, `patchouli.search`, `patchouli.show`, `patchouli.tune`)
  - [x] 内测群 `854365377` 默认白名单与绝对静默守则
- [x] 研发 WebUI 知识档案可视化展厅 (`src/web/`)
  - [x] 东方大图书馆学术魔导暗色交互界面 (`ui.ts`)
  - [x] 路由分发与词条/监控/调参 API (`api.ts`)

## Phase 3: 仿真验证与闭环交付 (Done)
- [x] 模拟多场景时序测试 (暴风讨论、闲聊水群、冷群突发、持续平缓)
- [x] 离线仿真与 LLM 知识萃取质量验证 (9/9 自动化测试全绿)
- [x] WebUI 接口端到端仿真测试
- [x] 严格遵循 CDC 规范与无 any 契约

## Phase 4: 话题边界优化预案 (Planned · 本轮不实施)

> 目标：在**不改动**现有双门限状态机、AIMD 与物理滤波的前提下，为「持续高活跃群」补上话题轴切分能力。
> 本章仅为设计留档；Phase 1~3 的既有行为是本章的约束边界，而非待改对象。

### 4.0 待办：活跃群平息期失效

**实测事实**（线上群 `966138163`）

- 有效速率长期在 5~12 条/分之间波动，**连续 12 分钟**停留在 `BURSTING`，期间没有任何一次足以跨越平息截止点的静默。
- `quiescenceSeconds = 300`，叠加动态语义平息期上限 `QUIESCENCE_EXTENSION_MAX = 2.2`（末尾 3 条命中代码块 / URL / 问句 / 长文时 `1.2 + 0.25 × n`），实际要求 300~660 秒的**连续**静默。
- 因此 `COOLING → SUMMARIZING` 这条「迟智交付」主路径在活跃群中几乎不可达，实际唯一生效的交付口是 `BUFFER_SOFT_SLICE_MESSAGES = 120` 的软切片。
- 软切片的切点由**消息条数**决定，与话题无关：同一批 120 条里混着「立绘质量争议」与「元老画师产能分流」两段并不相干的讨论。

**结论**：频率维度（`effectiveRate` / `uniqueSpeakers` / `entropyRatio`）已经足够刻画「热度」，它缺的不是更多阈值，而是**话题轴**信号。热度高 ≠ 话题单一，把两者混在一个维度上判断，只能靠「攒够 120 条」来兜底——这既不是切分语义，也不是止血方案。

### 4.1 设计：异步话题边界标注器 (Boundary Annotator)

#### 定位

- 边界是**带时间戳的事实**（"t 时刻前后不是同一个话题"），不是流水线环节。判定边界必须读到后文，因此它在流式场景里天然滞后；把它硬塞进 `onMessage` 同步链路只会把延迟搬进热路径。
- 语义层**只标注**，不切分、不改相位、不碰缓冲。切分仍由 `detector` 这个唯一执行器（actuator）完成，保持「单一裁决点」的既有结构。
- 标注器可在 `BURSTING` / `COOLING` 任意相位运行，与状态机解耦。

#### 契约

```ts
/** 语义层给出的边界标注：时刻 + 置信度 + 信号来源。 */
interface BoundarySignal {
  at: number;
  confidence: number;
  source: 'lexical' | 'embedding' | 'judge';
}

// detector 新增入口（新增的公开方法，不改动既有方法签名）
noteBoundary(channelId: string, at: number, confidence: number): void;
```

#### 行为与不变量

1. `noteBoundary` 先做**幂等与陈旧过滤**：`confidence` 低于阈值、`at` 不落在当前缓冲区间、或 `at <= lastSettledTime` 的标注直接丢弃。
2. 对 `at` 做**单调水位**推进：同一缓冲内命中多个边界时只按最早的切点交付，剩余部分留待下一次标注，避免一次回调里连环切片。
3. 切分动作复用 `flushSlice` 的**交付与记账语义**（`sessionId`、`completedSessions += 1`、`lastSettledTime` 推进、`invokeHandler` 异常隔离），但按切点拆包：把 `at >= boundary` 的消息作为独立 `DiscussionSession` 交出，其 `endTime` 取该段最后一条消息时刻，而非当前 `sessionLastMessageTime`；`sessionStartTime` / `sessionLastMessageTime` / `peakRate` 重置到切点。实现上落为一个新的私有方法（如 `sliceAt(state, at)`），`flushSlice` 保持「整包交付」原义不变。
4. **相位不变**：仍在 `BURSTING` 就还是 `BURSTING`，仍在 `COOLING` 就还是 `COOLING`，不进入 `SUMMARIZING`，不重算 `t_cool`、不重置定时器。
5. **判据不变**：`BURSTING` / `COOLING` 的进入与退出、`uniqueSpeakers ≥ 2`、`entropyRatio ≥ 0.6`、`minDiscussionMessages` 比较、AIMD 的 `TUNING_LIMITS` 与步进全部零改动。标注器只改变「一段会话从哪里断开」，不改变「什么时候算讨论」。
6. `noteBoundary` 必须是**同步、无 await、无模型调用**的入口；语义层在异步结果回来后再调用它，因此 31 秒的裁决延迟不会进入消息主循环。

#### 副作用收益：`FRAGMENTED` 自激回路消失

当前软切片的半截尾巴经常被模型判为 `FRAGMENTED`（"话题刚起就被打断"），而 `tuning.ts` 对 `FRAGMENTED` 的步进是 `minDiscussionMessages +2`、`minBurstRate -0.2`，限幅 `[6, 16]`——于是 `12 → 14 → 16` 单向爬升，切点更靠后、尾巴更碎，下轮更容易再判 `FRAGMENTED`。这是**用错维度补错维度**的典型正反馈。

边界标注上线后，「讨论到哪算完」由边界决定，而不是由 `minDiscussionMessages` 这条粗糙闸门硬凑；长会话不再整包丢给模型评判「是否完整」，`FRAGMENTED` 的触发面自然收窄。`minDiscussionMessages` 回落到它原本的职责：**过滤过短的误触发**，而不是兼职做话题切分。

### 4.2 三层成本梯度

不给每条消息都调模型。三层的分工是「廉价层常态跑、昂贵层只在候选点上跑一次」：

| 层级 | 手段 | 触发频率 | 单次成本 | 输出 |
| :--- | :--- | :--- | :--- | :--- |
| **L0 词汇凝聚** | 字符 n-gram / BM25 重叠率（TextTiling 风格），比较相邻滑窗的词汇重合度落差 | 每条消息（或每批新消息） | 微秒级，纯确定性，零依赖 | 候选切点 `{ at, score }`，或「无候选」 |
| **L1 嵌入** | `bge-small-zh` ONNX 本地推理，滑窗句向量余弦落差 | 每条，或每 5 条批量 | 毫秒级，本地 CPU | 候选切点 + 连续落差分数 |
| **L2 裁决** | 决策模型（现有 ChatLuna / OpenAI 兼容链路），给定 tail 20~30 条纯文本，返回切点下标或 `null` | **仅在 L0 / L1 报出候选点时**调用一次；经验频率每 10~20 分钟 1 次 | 7~31 秒（现状模型实测） | `{"boundaryIndex": number \| null, "reason": string}` |

```mermaid
graph LR
  A[onMessage 热路径] -->|同步, 微秒| B[L0 词汇凝聚]
  B -->|无候选| A
  B -->|候选点| C[L1 嵌入 可选]
  C -->|落差不足, 丢弃| A
  C -->|确认候选| D[L2 异步裁决 队列]
  D -->|31s 后回灌| E[BoundarySignal]
  E --> F[detector.noteBoundary]
  F --> G[sliceAt → flushSlice 语义交付]
  G -.->|相位不变| A
```

- L0 是**主信号**：确定、可重放、可离线验证，因此先落地。
- L1 只用于压掉 L0 的假阳性；没有 L1 时 L2 的调用次数仍然受「每 10~20 分钟 1 次」限流。
- L2 的输入是**纯文本 tail**，因此裁决粒度是「这 20~30 条内部有没有断点」，不依赖任何富元素结构。

### 4.3 jev-like 轻量判决模型定位与量化收益 (待激活预案)

引入 `jev-like`（如 `openrouter/typesafe/jev-1.14` 或等价轻量判决模型，如 7B/8B 级分类模型）不是增加链路复杂度，而是**重构决策重心**：

1. **前置 Gatekeeper 消除 70% 的大模型无效调度**：
   - 现状：平息时必须直接唤醒全尺寸大模型（Gemini 3.8 Flash / GPT-4o），耗时 11~31s，消耗 2000~4000 tokens；线上日志表明大量调度最终仅给出 `shouldDiscard: true`（闲聊与碎片），算力与时延 100% 浪费。
   - 介入后：平息时先由 jev 跑 300ms 轻量二元判决（`{"isValuable": false, "reason": "LOW_DENSITY"}`），拦截 70% 的低价值轮次，大模型调度频次直接下降至原来的 1/4~1/3，且无需大模型兼职做舍弃归因。
2. **废除脆弱的启发式硬编码规则**：
   - 现状：在 `src/trigger/` 中手写了末尾平均字符长度（`> 50`）、代码块/问号正则、Shannon 字符熵率等 ~200 行伪语义代码，本质是用硬编码代偿语义理解，极易失效。
   - 介入后：这些规则统一收敛为给 jev 的单次二元判决，状态机大幅精简。
3. **收益对比矩阵**：

| 维度 | 现状（纯频率 + 状态机启发式） | 引入 jev-like 决策模型后 | 收益量化 |
| :--- | :--- | :--- | :--- |
| **大模型全量调度** | 凡达标必调用大模型（含全部废轮次） | 仅有效候选会话调用大模型 | **调度频次降低 60%~75%** |
| **决策阶段 Token 消耗** | 2000 ~ 4000 tokens（全量 JSON Schema） | 60 ~ 150 tokens（极短 prompt + 1 字段 JSON） | **决策阶段成本降低 95%** |
| **话题切分精度** | 120 条条数硬切（时序连续但语义混杂） | 消息语义边界回溯精准切分 | 消除词条交叉污染 |
| **代码维护负担** | 需持续手工微调正则、字长、平息倍率阈值 | 纯代码缩减，收拢至极简 System Prompt | 删除 ~200 行状态机补丁代码 |

### 4.4 最小落地调用契约

```ts
/** 极简切分裁判 Prompt（temperature: 0, maxTokens: 32） */
export const JEV_BOUNDARY_PROMPT = `你是对话切分裁判。阅读以下同一群聊的连续消息列表，判断其中是否存在明显的话题切换点。
若存在，返回切换后第一条消息的局部索引（1 到 N-1）；若为连续讨论或日常闲聊，返回 null。
只输出单行 JSON：{"boundaryIndex": number | null, "reason": "5字以内说明"}`;

export interface JevDecision {
  boundaryIndex: number | null; // 话题切点局部下标
  reason: string;               // 切分或不切的简要归因
}
```

### 4.5 硬性约束与降级原则

1. **L2 必须异步解耦**：云端 API 公网 RTT（300~1000ms）绝不能阻塞 `onMessage` 热路径，必须由独立任务队列异步调度，结果以 `BoundarySignal` 回灌给 `detector.noteBoundary` 做**回溯切分**；
2. **无条件降级安全**：鉴权被拒（如曾出现的 `openrouter/typesafe/jev-1.14 rejected the account recently`）、网络超时、429 限流或 JSON 不可解析，**一律视为「无边界」**，系统无缝降级为当前行为（等待自然平息或 120 条软切片），绝不阻塞消息主循环；
3. **纯文本输入**：仅读取 `msg.content` 剥离后的纯文本 tail（20~30 条），不碰富元素树。

### 4.6 实施顺序与激活触发点 (Activation Plan)

> **激活触发点**：下次开启 Phase 4 话题切分课题、或需要降低云端调度成本时直接以此契约激活实施。

1. **阶段 1：L0 确定性词汇凝聚**（纯确定性微秒级算法，独立离线验证）；
2. **阶段 2：`detector.noteBoundary` 回溯切片能力**（`sliceAt` 事务与相位不变单测）；
3. **阶段 3：jev-like 云端 API 接入与异步队列**（挂载 `JEV_BOUNDARY_PROMPT`，接通回退降级守则）；
4. **阶段 4：L1 嵌入（可选）**（按需引入，仅当 L0 假阳性偏高时作为预滤波）。
## Phase 5: 知识常青与图谱归约预案 (Knowledge Consolidation & Grooming · Planned · 日后实施)

> 目标：将流式产生的单次碎片词条，经由二级离线归约（Compaction / Consolidation），演进为跨时序演化的常青体系化词条（Evergreen Topic）。
> 核心矛盾：群聊讨论天然具备跨天/跨周长周期反复出现的特性。仅靠流式写入会导致同一论题分散在数个彼此孤立的微型词条中，造成观点割裂与结论陈旧。

### 5.0 真理源与物化视图契约 (Truth Source & Materialized Views)

1. **真理源不可变性 (Truth Source Immutability)**：
   - `<wikiDir>/raw/sessions/<sessionId>.json` 作为原始事件流日志（Append-only Event Log），**永久只增不改、永不物理合并、永不覆写**。
   - 每轮实时沉淀保留当时的完整发言人名单、毫秒时间戳与消息上下文，确保任何时候都能无损重放。
2. **词条是物化视图 (Materialized Views)**：
   - `<wikiDir>/wiki/debates/<id>.md` 是由一个或多个 `raw` 会话文件通过 Prompt 编译投影出来的视图。
   - 词条头部规范扩展：`Source:` 字段从单值升级为支持多源溯源数组：
     ```markdown
     # 明日方舟克莱门莎强度与配队综合评测

     Status: verified
     Date: 2026-10-26
     Sources:
       - raw/sessions/2026-10-25-session-8b6d3b58ca.json
       - raw/sessions/2026-10-26-session-c3d12702b0.json
     Tags: [[明日方舟]], [[干员评测]], [[元素损伤]]
     ```
   - 被合并吸收的历史碎片词条：标记为 `Status: superseded`，注入 `Merged-Into: [[主词条标题]]`，并在正文头部给出跳转链接，或按需归档至 `wiki/archive/`。

### 5.1 Map-Reduce 两阶段归约流程

```mermaid
graph TD
  A[群聊突发讨论流] -->|实时触发| B[Map阶段: 实时捕获]
  B --> C[raw/sessions/<id>.json 真理源日志]
  B --> D[wiki/debates/<id>.md 碎片候选词条]
  
  D --> E[候选合并集发现算法]
  E -->|Jaccard相似度 >= 0.5 或 主实体同根| F[待归约候选组 CandidateGroup]
  
  F --> G[Reduce阶段: 离线整理作业 WikiConsolidator]
  C -->|按时间戳升序合并消息流| G
  G -->|提交高智力模型综合重写| H[常青综合词条 Evergreen WikiEntry]
  
  H --> I[覆写/创建主词条]
  H --> J[旧碎片词条标记 superseded / 归档]
  H --> K[index.md 索引行合并 & log.md 追加 compaction 流水]
```

### 5.2 零成本候选合并集发现算法 (Candidate Clustering)

无需预先调用昂贵大模型全量扫库，采用轻量级两阶段确定性拓扑过滤：
1. **标签集合 Jaccard 相似度**：$J(A, B) = \frac{|Tags_A \cap Tags_B|}{|Tags_A \cup Tags_B|} \ge 0.5$；
2. **主干实体命中**：标题中提取的 `[[实体名]]` 双链拓扑指向同一父节点，或标题切词交集大于等于 2 个领域关键词；
3. **时间跨度筛选**：优先扫描近 7~30 天内产生、状态为 `tentative` 或 `open` 的碎片讨论。

### 5.3 整理引擎契约 (`src/wiki/consolidator.ts`)

```ts
export interface ConsolidateTarget {
  /** 待合并的目标主词条 ID（缺省则自动派生新常青 ID） */
  targetEntryId?: string;
  /** 参与归约的历史词条 ID 列表 */
  sourceEntryIds: string[];
}

export interface ConsolidateResult {
  consolidatedEntry: WikiEntry;
  supersededEntryIds: string[];
  rawSessionPaths: string[];
}

export class WikiConsolidator {
  /**
   * 将多篇关联碎片词条及其底层 raw 会话合并为单篇高阶常青词条。
   * 1. 并发调阅各词条绑定的 raw/sessions/*.json；
   * 2. 平铺消息流并按 timestamp 单调升序去重；
   * 3. 提交 dispatchConsolidation 生成涵盖「观点演进时间线、终局共识、遗留分歧」的综合词条；
   * 4. 事务写回：更新主词条、将旧词条标记 superseded 并更新 index.md 与 log.md 审计流水。
   */
  async consolidateTopic(target: ConsolidateTarget): Promise<ConsolidateResult>;
}
```

### 5.4 治理与交互入口预案

1. **自动化批处理**：夜间维护作业（Cron / 后台低优先级队列）自动计算候选组，若合并置信度极高可自动归约；
2. **WebUI 治理看板**：在设置页或专设的「知识整理」视窗中展示待合并建议卡片：
   - 列出候选词条的时间跨度、发言人数与关键交锋点；
   - 提供「一键合并」与「保留独立」控制权；
   - 合并完成后即时刷新词条拓扑，历史词条保留重定向指针。
