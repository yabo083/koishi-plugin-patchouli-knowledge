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

## Phase 4: 话题边界优化预案 (Done · 2026-11-10 落地：L0 + noteBoundary + sliceAt；L1/L2 见 Phase 7 §7.5.10 opt-in)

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
| **L2 裁决** | 判决模型（首选本地 `jev.service` TypeSafe 端点，备选 chat 模型），给定 tail 20~30 条纯文本，返回切点下标或 `null` | **仅在 L0 / L1 报出候选点时**调用一次；经验频率每 10~20 分钟 1 次 | 本地 ~1.3 s/批；云端大模型 7~31 秒（现状实测） | `{"boundaryIndex": number \| null, "reason": string}` |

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

引入 `jev-like` 判决模型——**首选 bren9np 同机已部署的 `jev.service`（Jev-Style-0.8B-Decision-v3，0.8B 本地 CPU，`POST 127.0.0.1:5070/v1/systemone`，opt-in）**，云端 `typesafe-ai/jev` 或普通 chat 模型为备选——不是增加链路复杂度，而是**重构决策重心**：

1. **前置 Gatekeeper 消除 70% 的大模型无效调度**：
   - 现状：平息时必须直接唤醒全尺寸大模型（Gemini 3.8 Flash / GPT-4o），耗时 11~31s，消耗 2000~4000 tokens；线上日志表明大量调度最终仅给出 `shouldDiscard: true`（闲聊与碎片），算力与时延 100% 浪费。
   - 介入后：平息时先由 jev 跑轻量二元判决（本地 `jev.service` 实测 ~1.3 s/批，`{"isValuable": false, "reason": "LOW_DENSITY"}`），拦截 70% 的低价值轮次，大模型调度频次直接下降至原来的 1/4~1/3，且无需大模型兼职做舍弃归因。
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

**首选：bren9np 本地 TypeSafe 端点**（`jev.service`，opt-in，事实见 §7.5.10）：

```ts
// POST http://127.0.0.1:5070/v1/systemone  ·  Authorization: Bearer $JEV_API_KEY
interface SystemOneRequest {
  model: string;   // 别名任意（jev-local），服务端不校验
  state: string;   // 渲染后的纯文本 tail（20~30 条）
  questions: Record<string, { type: 'noul' | 'choice'; instructions: string; criteria?: unknown }>;
}

// 门控（PreDispatchGate）：
//   questions: { valuable: { type:'noul', instructions:'这段群聊讨论是否包含值得沉淀的知识密度？' } }
//   -> answers.valuable = { type:'noul', noul: P(true) }          // P(true) >= τ 即放行大模型
// 边界裁决（Boundary Judge）：
//   questions: { boundary: { type:'choice', instructions:'…',
//     criteria: { '3':'在消息3之后发生话题切换', '7':'…', 'none':'连续讨论，不切' } } }
//   -> answers.boundary = { choice, probabilities, confidence }   // 'none' 即无切点
//   （同一 state 下多个 questions 并行评估；候选下标由 L0 词汇凝聚波谷给出，非全序列穷举）
```

**备选：任意 chat-completion 模型**（本地 llama.cpp / Ollama / 云端）用极简切分裁判 Prompt（temperature: 0, maxTokens: 32）：

```ts
export const JEV_BOUNDARY_PROMPT = `你是对话切分裁判。阅读以下同一群聊的连续消息列表，判断其中是否存在明显的话题切换点。
若存在，返回切换后第一条消息的局部索引（1 到 N-1）；若为连续讨论或日常闲聊，返回 null。
只输出单行 JSON：{"boundaryIndex": number | null, "reason": "5字以内说明"}`;

export interface JevDecision {
  boundaryIndex: number | null; // 话题切点局部下标
  reason: string;               // 切分或不切的简要归因
}
```

### 4.5 硬性约束与降级原则

1. **L2 必须异步解耦**：判决模型调用（本地 CPU ~1.3 s/批，云端公网 RTT 300~1000ms）绝不能阻塞 `onMessage` 热路径，必须由独立任务队列异步调度，结果以 `BoundarySignal` 回灌给 `detector.noteBoundary` 做**回溯切分**；
2. **无条件降级安全**：`judge.enabled` 未开、本地 `jev.service` 未运行、鉴权被拒、网络超时、限流或响应不可解析，**一律视为「无边界」**，系统无缝降级为当前行为（等待自然平息或 120 条软切片），绝不阻塞消息主循环；
3. **纯文本输入**：仅读取 `msg.content` 剥离后的纯文本 tail（20~30 条），不碰富元素树。

### 4.6 实施顺序与激活触发点 (Activation Plan)

> **激活触发点**：下次开启 Phase 4 话题切分课题、或需要降低云端调度成本时直接以此契约激活实施。

1. **阶段 1：L0 确定性词汇凝聚**（纯确定性微秒级算法，独立离线验证）；
2. **阶段 2：`detector.noteBoundary` 回溯切片能力**（`sliceAt` 事务与相位不变单测）；
3. **阶段 3：本地 jev 端点接入与异步队列（opt-in）**（`judge.enabled` 默认关；首选 TypeSafe `/v1/systemone` questions 契约，chat prompt 仅作备选后端的方言，接通回退降级守则）；
4. **阶段 4：L1 嵌入（可选）**（按需引入，仅当 L0 假阳性偏高时作为预滤波）。
## Phase 5: 知识常青与图谱归约预案 (Knowledge Consolidation & Grooming · Done · 2026-11-02 落地)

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

### 5.5 状态（2026-11-02 晚更新）

> 每日「帕秋莉的回想」已**彻底移除**：不再生成 `Kind: recall` 词条，不再注册 `.recall` 指令 / `/api/recall` 端点，也不再保留 `RecallConsolidator` / `RecallScheduler`。跨时间知识整理统一由 Phase 6 的「主题」聚合承担；既有 recall 词条已从线上库删除，归并产生的普通 debate 词条保留。

## Phase 6: 对外阅读端点与群聊交互接口预案 (Knowledge Delivery & Group Retrieval Interface · Done · 2026-11-02 落地)

> 目标：为普通群成员与跨端场景建立安全、低打扰、易访问的沉淀知识查阅端口。
> 核心矛盾：当前 WebUI (`/patchouli`) 混杂未鉴权的管理写接口，无法直接对外开放；群聊环境多人共享注意力，个人助理式的常驻自然语言对话极易造成刷屏污染与幻觉误导。

### 6.0 现状缺陷与安全切分 (Security Partitioning)

1. **接口权限断层**：
   - 现状：`POST /patchouli/api/clear`、`POST /patchouli/api/tune`、`POST /patchouli/api/prompt` 挂载于同一公开路由且零鉴权；
   - 改造：严格切分为**管理私享面**与**公开只读面**：
     - `/patchouli/*`（管理面）：绑定 Koishi 后台管理员权限，保留调参、清空、完整监控流水；
     - `/k/*`（公开只读面）：独立前缀，零写操作、零敏感监控信息、不泄露原始聊天流水。

### 6.1 P0: 公开只读词条端点 (`/k/:id`)

1. **载体与定位**：Web 链接是唯一跨平台（QQ / 微信 / 网页 / Discord）且零打扰的信息载体；
2. **页面精简**：复用既有 `renderLibraryHtml` / `organic-runtime`，剔除调参控制台、实时流量脉冲（ECG）与敏感群聊状态；
3. **安全直链契约**：
   ```ts
   // GET /k/:id -> 纯净 HTML 渲染
   // GET /k/api/entries/:id -> 脱敏后的结构化 JSON 视图
   export interface PublicWikiView {
     id: string;
     title: string;
     date: string;
     status: string;
     tags: string[];
     summary: string;
     consensus: string[];
     divergence: string[];
     quotes: Array<{ speaker: string; text: string }>;
   }
   ```

### 6.2 P1: 群内结构化富文本与合并转发 (Rich Forward Delivery)

1. **补齐出站构建能力**：
   - 现状：`src/plugin/rich-message.ts` 仅负责入站富元素解析，缺乏出站渲染能力；
   - 扩展：在 `src/plugin/rich-message.ts` 或新模块补充 `createForwardMessage(nodes)` 构建器；
2. **终结 1800 字符硬截断**：
   - `patchouli.show <id>`：不再直接在聊天流倾倒截断文本，改由 OneBot 节点式合并转发（Forward Message）呈现多节正文（观点碰撞矩阵 + 原话引证），节点末尾附带 `/k/:id` 公开直链；
   - `patchouli.recent` / `patchouli.search`：结果列表末尾统一格式化追加 `▸ 链接: /k/<id>`。

### 6.3 P2: 拟人化馆藏查询门面 (`src/plugin/ask.ts`)

1. **交互定位**：以“不动的大图书馆·帕秋莉”为拟人化语调的**精准检索器**，而非开放域闲聊 Assistant；
2. **触发与会话态契约**：
   ```ts
   export interface AskRequest {
     channelId: string;
     askerId: string;          // 会话选择态与频控依据
     query: string;
     quoteEntryId?: string;    // 引用群内历史卡片时免检索直查
   }

   export type AskOutcome =
     | { kind: 'hit'; entry: PublicWikiView; voiceLine: string; url: string }
     | { kind: 'choices'; candidates: Array<{ id: string; title: string; date: string }> }
     | { kind: 'miss'; voiceLine: string }
     | { kind: 'busy'; retryAfterMs: number };
   ```
3. **三大刚性不变量**：
   - **检索前置，零幻觉**：必须先走 `localStore.searchEntries` 检索本地真实词条；检索为空时**直接返回 `miss` 模板拒答**（`"馆里未曾记载过此事"`），严禁唤醒大模型编造群聊事实；
   - **有界选择态**：若命中多条候选，登记短期内存选择态 `(channelId, askerId)`，TTL 5 分钟，群友后续回复编号直接取件；
   - **极简答复**：群聊内单次文字输出严控在 1~3 行，长文强制引导至 `/k/:id` 或合并转发。
4. **与全局 Notifier 的解耦关系**：
   - `ask.ts` 只产出结构化答复，底层发送优先桥接全局 `koishi-plugin-miyako-delivery`（若宿主已加载），缺失时透明回退至 `session.send`。

### 6.4 落地记录（2026-11-02）

- **公开只读面**：`src/web/public.ts` 注册 `GET /k/:id` 与 `/k/api/entries/:id`；`query.publicListing=true` 时才额外注册 `/k/api/search`、`/k/api/recent`（默认关闭，防止枚举）；只出 `PublicWikiView`（无 channelId / participants / userId / metadata / 原始聊天），`superseded` 对外 404 或过滤；`api/*` 先于 `/:id` 注册。`src/wiki/public-view.ts` 负责 Markdown 章节解析、脱敏与自包含 HTML（74ch、无脚本、无外链）。
- **群内问询**：`src/plugin/ask.ts` 的 `AskService` 严格检索前置：0 条 `miss`、1 条 `hit`、多条 `choices`；选择态 TTL 5 分钟，只有持有状态者发纯数字才消费；同一 asker 3 秒间隔、8 次/分钟。提示词只在归约阶段出现，问询绝不调用模型。
- **卡片与投递**：`src/plugin/card.ts` 用宿主 `ctx.puppeteer` 渲染 720px 卡片（无服务返回 `null`）；`src/plugin/delivery.ts` 优先 `ctx.delivery`，缺失时频道目标降级 `bot.sendMessage`，相册目标结构化失败；`patchouli.show` / `patchouli.ask` 命中优先生图，失败退回文本 + `/k/:id`。
- **相册**：`topicDelivery.albumGroupId/albumId` 非空时，主题卡片经 `miyako-delivery` 的 `upload_image_to_qun_album` 上传；无 puppeteer 时告警跳过，绝不上传占位图。
- **与预案差异**：未实施合并转发（OneBot 节点式）——用户明确以卡片图为主；`patchouli.show` 的 1800 字截断仍保留在文本降级路径。

---

## Phase 7: 跨群信息熵势能触发器与主动书记员模式预案 (Information Potential Trigger & Active Scribe Mode · Done · 2026-11-10 落地，标定见 ADR-016)

> 目标：用一套**零模型、纯确定性、$O(1)$/消息**的数学公式，取代单纯依赖「60 秒滑窗条数频率」的触发假设，使**「高频短句交锋的大群」**与**「低频长文深聊的小群」**在同一套物理定律下准确触发沉淀；同时提供零侵入的「主动书记员模式（`log on / log off`）」与 Phase 4 切片器复用。
>
> **实现前必读 §7.5 审阅勘误**：7.1 的固定门限、字面熵分母、缺失的冷却判据与 7.4 的部分验收指标已被数值复核推翻，冲突处以 §7.5 为准。

### 7.0 现状缺陷与理论根源 (Root Cause Diagnosis)

1. **「频率 = 信息量」假设在小群失灵（实测一周仅沉淀 2 条）**：
   - 现有 `BurstQuiescenceDetector` 使用固定滑窗 $W = 60\text{s}$ 计算 $r_{\text{eff}} = \frac{n_{\text{eff}} \times 60}{W}$，且受 `minBurstRate = 6`（AIMD 下界 `3.0`）硬门限约束。
   - **物理盲区**：在 3~5 人的高质量小群中，群友阅读前文 + 撰写 150 字推演平均耗时 90~150 秒（$r_{\text{eff}} \approx 0.4 \sim 0.7\text{ 条/分}$）。在 60 秒滑窗内永远只有 0~1 条消息，既过不了 `minBurstRate`，也凑不齐同窗 `uniqueSpeakers >= 2`（第 2 人回复时第 1 人的消息已滑出 60 秒窗口），导致高价值慢速讨论被 100% 漏检。
2. **现有 `entropyRatio` 并非信息熵**：
   - `filter.ts` 中的 `entropyRatio = prefixes.size / effectiveMessages` 仅统计「前 32 字符不完全相同的消息占比」。
   - 水群连发 10 条 4 字短句（`「确实如此」「哈哈哈哈」「我也觉得」`）只要字面不完全重复，`entropyRatio` 恒为满分 `1.00`；它只能拦截 Ctrl+V 复读机，无法区分「高密度论证」与「花式接梗灌水」。
3. **理论参照（公开文献依据）**：
   - **Kleinberg (2002)《Bursty and Hierarchical Structure in Streams》**：连续流突发检测不应依赖固定窄时间窗计数，而应使用指数衰减脉冲累加（Leaky Integrator / Hawkes Intensity）跨时间尺度聚合能量；
   - **Genzel & Charniak (2002) / Xu & Reitter (2018)**：话语信息密度取决于相对于局部上下文的**条件新颖度（Novelty / Surprisal）**，即当前消息引入的未见 $n$-gram 比例；
   - **群体交互熵（Turn-Taking Shannon Entropy）**：真正的讨论要求信息量在多名参与者之间均衡分布，而非单人长文独白 + 旁人单字附和。

---

### 7.1 核心数学公式：三元信息势能模型 (Tri-Factor Information Potential)

本模型完全在 `src/trigger/` 内以纯函数实现，**不调用任何 LLM / Embedding，单条消息计算耗时 $< 0.1\text{ms}$**。

#### 1. 单条消息信息量 $I(m_k)$（字面熵 × 上下文新颖度 × 对数长度）

对剥离 Satori / CQ 标签与空白后的纯文本 $t_k$（实质字符数 $L_k = \text{effectiveTextLength}(t_k)$）：
- 若 $L_k < 4$，则 $I(m_k) = 0$（沿用现有噪声底线）。
- 提取 $t_k$ 的字符二元组（character 2-gram）集合 $G_k = \{t_k[i..i+2]\}$；维护频道最近 $K = 20$ 条有效消息的二元组滑动并集 $G_{\text{recent}}$。

定义三项乘子：
1. **对数信息容量**（压缩超长复制粘贴，奖励实质长文）：
   $$C(m_k) = \ln\bigl(1 + |G_k|\bigr)$$
2. **局部上下文新颖率（Conditional Novelty）**（精准击穿接梗、车轱辘话、半句复读）：
   $$\nu(m_k) = \frac{|G_k \setminus G_{\text{recent}}|}{|G_k| + 1} \in [0, 1)$$
3. **字面归一化香农熵（Normalized Character Entropy）**（拦截「啊啊啊啊啊啊」「11112222」等伪长文）：
   $$h(m_k) = \min\left(1,\; \frac{-\sum_{c \in \Sigma(t_k)} p(c)\log_2 p(c)}{3.5}\right) \in [0, 1]$$
   （注：中文/英文正常语句字面熵通常 $\ge 3.5\text{ bits}$，固定分母 $3.5$ 使正常语句饱和为 $1$，重复字符刷屏趋近于 $0$。）

**单条消息有效信息量（单位：nat-grams）**：
$$I(m_k) = C(m_k) \cdot \nu(m_k) \cdot h(m_k)$$

> **物理直观对照**：
> - **复读机 / 接梗**：$\nu(m_k) = 0 \implies I(m_k) = 0$；
> - **「哈哈哈哈哈哈」**：$h(m_k) \approx 0 \implies I(m_k) \approx 0$；
> - **水群 5 字短句**（$|G_k|=4, \nu=0.8, h=1$）：$I(m_k) = \ln(5) \times 0.8 \approx 1.28$；
> - **小群 120 字深度推演**（$|G_k|\approx 110, \nu=0.9, h=1$）：$I(m_k) = \ln(111) \times 0.9 \approx 4.24$（**1 条长文干货的信息脉冲 $\approx 3.3$ 条水群短句**）。

#### 2. 跨尺度漏桶势能累加器 $E(t)$（取代 60s 硬窗口条数计数）

设第 $k$ 条消息到达时刻为 $t_k$（毫秒），上一条消息时刻为 $t_{k-1}$，时间差 $\Delta t_k = \max(0, t_k - t_{k-1})$。
引入**信息势能半衰期常数 $\tau_{\text{info}} = 240\,\text{s}$（4 分钟）**（衰减时间常数 $\lambda = \frac{\ln 2}{\tau_{\text{info}}}$）：

$$E(t_k) = E(t_{k-1}) \cdot 2^{-\frac{\Delta t_k}{\tau_{\text{info}}}} + I(m_k)$$

任意时刻 $t \ge t_k$ 的实时残余势能为：
$$E(t) = E(t_k) \cdot 2^{-\frac{t - t_k}{\tau_{\text{info}}}}$$

> **为什么漏桶积分能统一大群与小群？**
> - **大群高频争论**（每 6 秒 1 条短句，$I \approx 1.5$）：10 条消息（1 分钟）累积 $E \approx 13.8$；
> - **小群慢速深聊**（每 90 秒 1 条 120 字长文，$I \approx 4.2$）：由于 $\tau_{\text{info}} = 240\text{s}$，间隔 90 秒保留 $2^{-90/240} \approx 77\%$ 势能！连续 5 条深度长文（历时 6 分钟，在旧 60s 窗口下 $r_{\text{eff}}$ 恒为 1 条/分）累积势能：
>   $$E_5 \approx 4.2 \times (1 + 0.77 + 0.77^2 + 0.77^3 + 0.77^4) \approx 13.3$$
> - **结论**：无需按群手工分类，**60 秒 10 条短句交锋**与 **6 分钟 5 条长文推演**在漏桶积分器下收敛到**同一量级的势能值（$\sim 13$）**！

#### 3. 群体交互香农熵 $S_{\text{turn}}$（防单人贴长文或「1 人演讲 + 1 人嗯嗯」）

在活跃观测窗（保留最近 $M=12$ 条有效消息或 $E(t)$ 贡献项）中，记发言人 $u$ 贡献的累计信息量为 $W_u = \sum_{k \in u} I(m_k)$，总信息量 $W_{\text{total}} = \sum_u W_u$，发言人信息占比 $p_u = \frac{W_u}{W_{\text{total}}}$。

定义**信息加权发言人香农熵**：
$$H_{\text{speaker}} = -\sum_{u} p_u \ln p_u$$
归一化交互系数（以双人势均力敌交锋 $H = \ln 2 \approx 0.693$ 为满分基准）：
$$S_{\text{turn}} = \min\left(1,\; \frac{H_{\text{speaker}}}{\ln 2}\right) \in [0, 1]$$

- **单人独白 / 连贴 10 段设定**：$p_1 = 1 \implies H_{\text{speaker}} = 0 \implies S_{\text{turn}} = 0$（无论发多少字都绝不触发）；
- **1 人发 500 字长文 + 另 1 人回 4 字「原来如此」**：$p_1 \approx 0.92, p_2 \approx 0.08 \implies H_{\text{speaker}} \approx 0.28 \implies S_{\text{turn}} \approx 0.40$（大幅压制伪双人互动）；
- **$\ge 2$ 人实质性来回交锋**：$H_{\text{speaker}} \ge \ln 2 \implies S_{\text{turn}} = 1.0$。

#### 4. 综合触发判据与动态消息数折算

定义**有效讨论势能**：
$$\mathcal{Q}(t) = E(t) \cdot S_{\text{turn}}$$

1. **双轨触发门限（兼容现有架构或独立切换）**：
   - 当 $\mathcal{Q}(t) > \Theta_{\text{potential}}$（默认 $\Theta_{\text{potential}} = 10.0$，或大于群日常势能基线 $b_E \times \text{burstMultiplier}$）时，状态机由 `IDLE` 进入 `BURSTING`；
   - **首次建仓回溯（Pre-roll Seeding）**：针对小群慢热讨论，第 1 条长文到达时 $\mathcal{Q}(t_1)$ 尚未越过门限，第 3~4 条到达时才越过门限——此时建仓**必须将观测窗内（自上次结算 `lastSettledTime` 以来、对当前势能有贡献的最近 $\le 10\text{ min}$ 消息）一并播入 `buffer`**，绝不能丢弃讨论开头的第 1~2 条发起长文！
2. **等效讨论条数折算（解开小群 `minDiscussionMessages = 12` 死锁）**：
   - 小群一场深度思辨可能只有 5~6 条百字长文，若硬卡 `messages.length >= 12` 会在平息时被 `onDiscard(FLOOR)` 误杀。
   - 定义单轮会话的**等效消息数（Effective Message Count）**：
     $$N_{\text{equiv}} = \sum_{m_k \in \text{buffer}} \text{clamp}\left(\frac{I(m_k)}{I_{\text{ref}}},\; 0.5,\; 3.0\right) \quad (I_{\text{ref}} = 1.5)$$
   - 一条 150 字的高熵长文可折算为 $2.5 \sim 3.0$ 条等效消息；平息结算条件改为：
     $$\max\bigl(|\text{buffer}|,\; \lfloor N_{\text{equiv}} \rfloor\bigr) \ge \text{minDiscussionMessages} \quad \text{且} \quad |\text{buffer}| \ge 4$$
   - 这样 5 条百字长文交锋（$N_{\text{equiv}} \approx 13 \ge 12$，且物理条数 $\ge 4$）即可合法通过平息结算！

---

### 7.2 主动书记员模式（`log on / log off`）与自动切片防爆

> 来源：群友「朔风」提出的跑团/研讨会主动记录需求，与「安静学派」被动监听正交互补。

1. **状态机零侵入扩展**：
   - 在 `GroupCadenceState` 新增布尔锁 `manualRecording: boolean`（默认 `false`）。
   - 指令接口：
     - `patchouli.rec on [topicHint]`（别名 `自动书记开启`）：将当前群置为 `manualRecording = true`，若处于 `IDLE` 则立即切入 `BURSTING`（`triggerReason = "主动书记员模式开启"`），冻结基线学习。
     - `patchouli.rec off`（别名 `自动书记结束`）：解除 `manualRecording = false`，立即调用 `finalize()` 交付当前缓冲区的 `DiscussionSession`（不受 `minDiscussionMessages` 下限拦截，只要 `buffer.length >= 2` 即交付）。
2. **防上下文爆炸保护（与 Phase 4 切片器合流）**：
   - 主动开启期间，`manualRecording === true` **阻止**状态机因静默超期自动退出 `BURSTING`（即屏蔽 `BURSTING -> COOLING -> IDLE` 自然冷却，容许跑团/会议中场休息 15 分钟）；
   - 但**保留并强化双层切片保护**：
     1. 若 Phase 4 的 `BoundaryAnnotator`（L0 词汇凝聚波谷）检测到明显话题转移且当前缓冲 $\ge 25$ 条，自动触发 `sliceAt(state, boundaryAt)` 交付前一段，相位继续保持 `BURSTING`；
     2. 硬上限兜底：缓冲满 `BUFFER_SOFT_SLICE_MESSAGES = 120` 条时照常触发 `flushSlice()` 软切片交付；
     3. 安全熔断 TTL：若开启后连续静默超过 `MAX_MANUAL_IDLE_MS = 2 * 3600_000`（2 小时无人说话），自动结算并关闭 `manualRecording`，防止忘记关指令导致无限挂起。

---

### 7.3 本地 CPU 轻量裁判（System-1 Gatekeeper）接口预留

针对讨论中提到的「全部消息先进本地 CPU 跑的 jev-like 系统 1 模型」：
- **架构定界**：System-1 模型**不放在 `onMessage` 同步热路径**（避免每条水群消息都消耗 CPU），而是挂载在两个低频节点（均为 **opt-in**，`judge.enabled` 默认 `false`——未启用时门控直通、边界裁决不触发，行为与现状完全一致）：
  1. **平息结算前门控（Pre-Dispatch Gate）**：当 7.1 的纯公式触发平息结算、准备调用云端大模型（Gemini 3.8 Flash）前，先过裁判判定 `{ isValuable: boolean, probability, discardReason }`；若判为闲聊则直接走 `recordDiscard(MODEL)`，省下 100% 云端大模型 Token。
  2. **主动/长讨论切片点确认（L2 Boundary Judge）**：见 Phase 4.2。
- **首选后端 = bren9np 同机本地服务**：`POST http://127.0.0.1:5070/v1/systemone`（`jev.service`，TypeSafe System One 协议形状，事实见 §7.5.10）；云端 `typesafe-ai/jev` 仅为备选。两者收进同一个 `PreDispatchGate` 抽象；实测 ~1.3 s/批判决，「< 200 ms」不写入验收。

---

### 7.4 可测试与可验证方案（供后续 Agent 直接执行的验收契约）

后续实现 Agent 必须按以下三步完成开发与验证，全部通过方可声明 Phase 7 完成：

#### Step 1: 离线真实语料回放探针（开工前基准验证，放 `tmp/` 用后即焚）
在修改 `src/trigger/` 之前或期间，编写临时回放脚本读取线上已落盘的真实数据：
- **正样本集 A（高频中大群）**：`data/llmwiki/raw/sessions/*.json`（如 `966138163` 群已沉淀的 29~120 条讨论会话）；
- **正样本集 B（低频高价值小群合成/抽样）**：将正样本集 A 中单条字数 $>40$ 字的深度讨论时间戳拉稀 $10\times$（即原本 6 秒 1 条改为 60~120 秒 1 条，模拟小群慢速推演）；
- **负样本集 C（真实舍弃轮次与噪声）**：`.patchouli/discards/*.json`（如 15 位群友平均 7.9 字起哄、复读机、单人长文独白）。
- **验证指标**：
  - 旧频率模型在「正样本集 B（拉稀 $10\times$）」上的触发召回率为 **0%**；
  - 新三元信息势能公式在**同一组默认参数**（$\tau_{\text{info}}=240\text{s}, \Theta_{\text{potential}}=10.0$）下，必须同时满足：**正样本集 A 召回率 $100\%$、正样本集 B 召回率 $\ge 90\%$、负样本集 C 误触率 $0\%$**。

#### Step 2: 单元测试规格表（须追加至 `tests/trigger-entropy.test.mjs` 与 `tests/test-suite.md`）

| 用例 ID | 场景描述 | 输入刺激序列 | 必须通过的断言 (Assertions) |
| :--- | :--- | :--- | :--- |
| **ENTROPY-01** | 单条信息量三因子正交 | ① 纯复读（与前条同 bi-gram）；② 单字符重复 `"啊啊啊啊啊啊啊啊"`（20 字）；③ 正常 10 字短句；④ 150 字全新论述长文 | ① $I(m)=0$（$\nu=0$）；② $I(m) < 0.2$（$h \to 0$）；③ $1.0 < I(m) < 2.5$；④ $I(m) > 3.8$，且长文单条等效消息数 $\ge 2.5$ |
| **ENTROPY-02** | 小群慢速深聊触发与回溯建仓 | 3 名群友每 **90 秒**发 1 条 120 字深度推演，共 5 条（总历时 6 分钟，任何 60s 窗内最多 1 条消息） | 第 3~4 条时 $\mathcal{Q}(t) > \Theta_{\text{potential}}$ 进入 `BURSTING`；**`buffer` 必须回溯包含第 1~2 条发起长文（共 5 条全齐）**；平息后等效消息数 $N_{\text{equiv}} \ge 12$，成功触发 `onQuiescence` 交付 5 条完整会话（绝不走 `onDiscard`） |
| **ENTROPY-03** | 单人独白与伪双人拦截 | ① 单人连发 10 条 200 字高熵长文；② A 发 5 条 200 字长文，B 仅回 1 条 `"确实如此"` | ① $H_{\text{speaker}} = 0 \implies S_{\text{turn}} = 0 \implies \mathcal{Q}(t) = 0$，恒 `IDLE`；② $S_{\text{turn}} < 0.45$，压制后 $\mathcal{Q}(t) \le \Theta_{\text{potential}}$，不误触 |
| **ENTROPY-04** | 花式接梗/车轱辘话拦截 | 4 名群友围绕同一句 15 字烂梗做微调复读（每条改 1~2 个字，前 32 字不完全相同），1 分钟发 12 条 | 旧 `entropyRatio` 为 `1.0`，但新公式因 $G_k \setminus G_{\text{recent}}$ 极小导致 $\nu(m_k) < 0.25$，累计 $\mathcal{Q}(t) < \Theta_{\text{potential}}$，恒 `IDLE` |
| **SCRIBE-01** | 主动书记员模式启停 | 调用 `startManualSession(channelId)` → 间隔 10 分钟发 4 条消息 → 调用 `stopManualSession(channelId)` | 开启即入 `BURSTING`；中间 10 分钟静默**不会**自动平息丢弃；结束时立即触发 `onQuiescence` 交付全部 4 条消息，相位回 `IDLE` |
| **SCRIBE-02** | 主动模式软切片与 2h 熔断 | 开启主动模式后：① 连发 125 条消息；② 随后静默 2 小时 1 分钟并推进 `tick()` | ① 第 120 条触发 `partial: true` 软切片交付，相位仍为 `BURSTING` 且 `manualRecording` 保持 `true`；② 超过 2 小时静默自动熔断结算剩余 5 条并复位 `IDLE` |

#### Step 3: 工程门禁与 CDC 同步
1. `mise exec -- pnpm build`（`tsc --noEmit` 零错误，严格无 `any`）；
2. `mise exec -- pnpm test`（存量 200 项测试 + 新增 `ENTROPY-01..04` / `SCRIBE-01..02` 全部绿灯）；
3. 同步更新 `src/trigger/README.md` §4 算法公式、`tests/test-suite.md` 与 `.context/STATE.md`，并通过 CDC 文档防腐检查。

---

### 7.5 审阅勘误与补强（2026-11-10，**与 7.1~7.4 冲突处以本节为准**）

> 复核方法：对 7.1 的公式逐项代入数值（Node 现算，结果见各条），并对照 `src/trigger/*`、`.context/STATE.md` 的线上事实。下列问题不修正会导致实现后**比现状更差**。

#### 7.5.1 【阻断级】固定门限 $\Theta_{\text{potential}}=10$ 会让任何「正常闲聊」常驻 `BURSTING`

- 漏桶在稳态速率 $R$ 条/分、平均信息量 $\bar I$ 下收敛到 $E_{\text{ss}} = \bar I \cdot R \cdot \tau_{\text{info}} / (60 \ln 2) \approx 5.77\,\bar I R$（$\tau=240\text{s}$）。
- 实算（$\bar I = 1.3$，即普通 5~8 字闲聊）：**2 条/分 → 15.0；6 条/分 → 45.0；10 条/分 → 75.0**。全部远超 10。
- 根因：$\nu$（新颖率）只能拦**重复**，拦不住**不重复的闲聊**——日常短句的 bi-gram 天然大多是新的。7.1 把「新颖」误当成了「有价值」。
- 后果：`966138163` 这类 5~12 条/分的群会永远停在 `BURSTING`、永不冷却，只剩 120 条软切片——这正是 Phase 4.0 已记录的病，且会更严重。
- **修正**：
  1. 门限必须逐群自适应，复用现有 `BaselineEstimator` 的全部语义（IDLE 才学、突发期冻结、下行无条件学、上行滞回、静默衰减），只是学习对象从速率 $r$ 换成势能 $\mathcal Q$：
     $\Theta_{\text{burst}} = \max(\Theta_{\min},\ b_{\mathcal Q}\cdot \text{burstMultiplier})$，$\Theta_{\text{cool}} = b_{\mathcal Q}\cdot \text{coolingRatioThreshold}$。
  2. **不要**照搬现有 `DEFAULT_MAX_BURST_CEILING_RATIO = 1.8` 天花板：势能基线在活跃群里本来就高，固定天花板会重新制造「常驻 BURSTING」。天花板如需保留，必须相对 $b_{\mathcal Q}$ 定义，数值由 7.5.6 回放标定。
  3. 增加第二维**信息密度** $\rho(t) = E(t) / N(t)$，其中 $N(t_k) = N(t_{k-1})\cdot 2^{-\Delta t_k/\tau} + 1$（同核衰减的消息计数），即「近期单条平均信息量」。触发须同时满足 $\mathcal Q > \Theta_{\text{burst}}$ **且** $\rho \ge \rho_{\min}$。这是纯词面层面唯一能把「闲聊」与「论证」分开的量（闲聊 $\rho \approx 1.0\sim1.5$，论证长句 $\rho \gtrsim 2.5$）。$\rho_{\min}$ **不得拍脑袋**，必须由 7.5.6 的分布报告给出。

#### 7.5.2 【阻断级】7.1 没有定义冷却判据

7.1 只写了进入 `BURSTING`，没有写何时进入 `COOLING`。补：`BURSTING → COOLING` 当 $\mathcal Q(t) \le \Theta_{\text{cool}}$（用 $E(t)$ 的闭式残余值，可像现有 `coolingCrossing` 一样解析求出精确回落时刻：$t_{\text{cool}} = t_k + \tau \log_2\bigl(E(t_k)/\Theta_{\text{cool}}\bigr)$）；`COOLING → SUMMARIZING` 仍需静默满 `quiescenceSeconds`。

#### 7.5.3 字面熵 $h$ 的分母错误，会重复惩罚短句

- 长度为 $n$ 的串，字面熵上界是 $\log_2 n$。分母固定 3.5 bits 要求至少约 12 个不同字符才能饱和。
- 实算：「确实如此」$h=0.57$、「我也觉得是这样的」$h=0.86$、「这个机制其实是后勤问题」$h=0.99$。短句已被 $C=\ln(1+|G|)$ 惩罚过一次，$h$ 又惩罚一次，7.1 注释「正常语句饱和为 1」不成立。
- **修正**：$h$ 只承担「拦重复字符刷屏」这一职责，改用 bi-gram 类型/记号比：$h(m_k) = |G_k| \,/\, (L_k - 1)$（`哈哈哈哈` → 1/3，`11112222` → 3/7，正常句 ≈ 1）。

#### 7.5.4 输入归一化未定义（会让 URL / 代码块虚高）

- bi-gram 只取实质字符（与 `effectiveTextLength` 同一字符类 `[\p{L}\p{N}\p{M}]`），英文统一小写；
- URL 整体替换为单个占位记号（贡献固定、按域名去重），代码块按行哈希折叠——否则一条 80 字符链接的 bi-gram 新颖率接近 1，被算成「长文干货」；
- $G_{\text{recent}}$ 用 `Map<bigram, refcount>` + 最近 $K$ 条的 FIFO 实现增删，单条复杂度 $O(L_k)$（7.1 写的 $O(1)$ 不准确，但足够快）。

#### 7.5.5 交互熵改为与势能同核衰减

7.1 的 $S_{\text{turn}}$ 用「最近 $M=12$ 条」窗口，与 $E(t)$ 的指数核口径不一致（慢群 12 条可能跨 30 分钟）。改为逐发言人衰减累加器 $E_u(t_k) = E_u(t_{k-1})\cdot 2^{-\Delta t_k/\tau} + [u_k = u]\cdot I(m_k)$，$p_u = E_u / \sum E_u$。$E = \sum_u E_u$ 恒成立，状态只需每群一个 `Map<userId, number>`，并在 $E_u$ 低于 $10^{-3}$ 时删除以防无界增长。

#### 7.5.6 Step 1 回放验收的指标需要改

1. **负样本集 C 的「误触率 0%」不可达且自相矛盾**：`.patchouli/discards/` 里 `kind=MODEL` 的轮次（如 10-28 那轮 104 条 / 15 人 / 均 7.9 字）是**语义**上的低价值，纯词面公式判不出来。拆成：
   - **C1 结构性噪声**（复读、单人独白、单字刷屏、`kind=FLOOR`）：新公式误触率必须为 0；
   - **C2 语义低价值**（`kind=MODEL` 的 `LOW_DENSITY`）：只报告触发率，要求**不高于旧模型**；把它降到 0 是 7.3 门控的职责，不是 L0 公式的。
2. **数据位置**：真实语料在 bren9np 实例的 `<wikiDir>`（Koishi 资源管理器显示为 `/data/llmwiki/`），不在本机。拉回本机项目 `tmp/` 回放，用完删除，禁止提交。`observability.discardDumps` 默认关闭，C 集可能很少——先在服务器上开启采集一段时间。
3. **B 集不能只靠「时间戳拉稀 10×」合成**：拉稀只改变节奏不改变内容，证明不了真实小群的行为。至少补一组真实慢群样本（用 OneBot `get_group_msg_history` 拉取，STATE Phase 15 已用过此法）。
4. 回放脚本必须**输出分布报告**（每会话的 $\max\mathcal Q$、$\rho$、$S_{\text{turn}}$、$E_{\text{ss}}$ 与相位时间线），$\Theta_{\min}$ / `burstMultiplier` / $\rho_{\min}$ / $\tau$ 由报告标定后写进 `DEFAULT_*` 常量，并把标定依据写入 `.context/DECISIONS.md` 新 ADR。

#### 7.5.7 测试断言的脆弱点

- **ENTROPY-02** 对内容极敏感：实算 $\nu=0.9$ 时 5 条长文 $E$ 序列为 4.2 / 7.5 / 10.0 / 12.0 / 13.5、$N_{\text{equiv}}=14.1$（通过）；但 $\nu=0.7$（同话题长文共享术语，很常见）时为 3.3 / 5.8 / 7.8 / 9.3 / 10.5、$N_{\text{equiv}}=11.0 < 12$（**失败**）。用例输入必须是仓库内固定的 fixture 文本（`tests/fixtures/slow-debate.json`），断言值由公式现算并写死，不能用「120 字深度推演」这种描述。
- **ENTROPY-01 ③**（10 字短句 $1.0 < I < 2.5$）在 7.5.3 修正 $h$ 之后需重算区间。
- **新增 ENTROPY-05（稳态闲聊不触发）**：同一群 30 分钟内持续 6 条/分、每条 5~8 字互不重复的闲聊 → 相位恒 `IDLE`，$b_{\mathcal Q}$ 收敛，无 `onQuiescence`。这条用例直接锁住 7.5.1。
- **新增 ENTROPY-06（活跃群可冷却）**：在 ENTROPY-05 的底噪上叠加 3 分钟高密度争论 → 进入 `BURSTING`；争论停止、底噪继续 → 必须在 $\le$ `quiescenceSeconds` × 2.2 + $\tau$ 内完成结算，不得只靠软切片交付。

#### 7.5.8 上线方式：先影子模式，后切换

- 新增 `trigger.mode: 'rate' | 'potential' | 'shadow'`，默认 `'rate'`（现状零变化）；
- `'shadow'`：旧状态机照常裁决，新公式并行计算，结果只写遥测（扩展 `PatchouliInspector` 的 `NEAR_MISS` / `PHASE_CHANGE` 向量，加入 $\mathcal Q,\rho,S_{\text{turn}},b_{\mathcal Q}$），在 `/api/telemetry` 和监控页可见。线上至少跑满 3 天，对比两套判据的触发时刻差异后再切 `'potential'`；
- `burstThreshold()` 是遥测与状态机共用的判据，切换后必须让遥测读同一个新函数，不能出现两套门限口径（STATE Phase 13 约束）；
- AIMD（`tuning.ts`）当前调的是 `minBurstRate`（条/分），在 `'potential'` 模式下没有意义。改为调 $\Theta_{\min}$ 与 `minDiscussionMessages`，并按 7.5.6 的标定结果重新定 `TUNING_LIMITS`。

#### 7.5.9 主动书记员模式的两处缺口

1. **进程重启会丢整场记录**：STATE Phase 15 实测 bren9np 单日 75 个不同 PID，检测器状态全在内存。一场 2~3 小时的跑团几乎必然跨越重启。`manualRecording` 期间的缓冲必须追加写到 `<wikiDir>/.patchouli/scribe/<channelId>.jsonl`（只追加，`rec off` / 熔断结算后删除），启动时恢复 `manualRecording` 与缓冲。补用例 **SCRIBE-03**：开启 → 写 10 条 → 销毁并重建系统实例 → 再写 5 条 → `rec off` 交付 15 条。
2. **权限**：`rec on/off` 会改变整群的录制行为，须限制为配置白名单（参照 MC 桥接的 `adminUsers` 默认空 = fail closed），并在开启/结束时回一条确认——这是用户主动请求的回复，不违反 ADR-005 的静默原则，但只能回复指令本身，不能产生额外广播。

#### 7.5.10 7.3 的事实更正（2026-11-10 二轮修正：本地 jev 端点已实机存在）

- **云端 jev**：`typesafe-ai/jev` 是 Vercel AI Gateway 上的云端评估模型（`POST /v4/ai/evaluation-model`，32K state，ZDR 付费墙，见 llmwiki [[Vercel AI Gateway Jev Evaluation Endpoint]]），不是本地模型——此条仍成立。
- **本地 jev（已在 bren9np 实机运行，与 Koishi 同机）**：`jev.service`（`/srv/services/jev/`，systemd 常驻，`MemoryMax=4G`），`POST http://127.0.0.1:5070/v1/systemone`，**TypeSafe System One 兼容**请求/响应形状（`{state, questions}`，`type ∈ noul|choice|score`，纯文本拒 `box`/`assets`），后端 `Jev-Style-0.8B-Decision-v3` GGUF（0.8B / Q4_K_M / llama.cpp CPU / 8 线程 / `JEV_N_CTX=32768`），输出带校准概率。Bearer 鉴权 `JEV_API_KEY`（`.env`，600 权限）。实测：冷启动 ~8 s、单批 3 问题 ~1.3 s、全局单锁串行、321M RSS（峰值 922M）。「< 200 ms」仍不得写进验收；~1.3 s/批对迟智语义（平息后才结算、L2 每 10~20 分钟一次）足够。
- **opt-in，非必需**：jev（本地或云端）**不是**任何路径的必备组件。`judge.enabled` 默认 `false`：未启用时门控恒 `valuable: true` 直通、边界裁决不触发（L0 候选仅记遥测）；启用但请求失败/超时/响应不可解析，一律「放行到大模型」或「无边界」，不得翻成「丢弃」——否则服务故障会被翻译成「全是水」或「全是边界」。
- **协议注意**：本地端点说 TypeSafe `{state, questions}` 方言，**不是** OpenAI chat-completion——Phase 4.4 的 `JEV_BOUNDARY_PROMPT` 那套 chat 提示词不能直接发给它；判决要改写成 questions 形态（门控 = 一个 `noul` 问题取 `P(true)`；边界 = `choice` over 候选下标，或逐候选点 `noul`）。chat prompt 形态仅当后端换成普通 chat 模型（llama.cpp / Ollama / 云端）时适用，两者共用一个 `PreDispatchGate` 抽象。
- **数据边界**：本地路径数据不出本机，云端网关方案才涉及第三方数据出境（仍需独立开关说明）。

---

## Phase 8: 词条卡片长图生成与敏感信息脱敏预案 (Entry Card Long-Image & PII Masking · Done · 2026-11-10 落地)

> 目标：将**任意词条**按统一模板渲染为风格化长图（现代 UI、便于阅读），并在渲染管线中内置敏感信息过滤——用内置角色名集随机替换所有真实用户名后再出图。
> 与现状的关系：Phase 6 落地的 `src/plugin/card.ts` 已有基于 `ctx.puppeteer` 的 720px 卡片渲染（`renderEntryCardPng`），本阶段在其上扩展为「长图 + 脱敏」的通用能力，而非另起炉灶。

### 8.1 长图渲染管线

1. **输入**：任意 `WikiEntry`（不限 `Kind`），经 `src/wiki/public-view.ts` 的章节解析产出结构化视图（观点矩阵 / 共识 / 分歧 / 原句引证）；
2. **模板**：单一 HTML 模板 + 令牌化样式（配色 / 字体 / 间距可配），分页按内容高度自适应拉长，puppeteer `fullPage` 截长图；
3. **UI 要求**：现代排版（清晰层级、引证卡片化、标签徽章、页脚品牌与 `/k/:id` 直链），暗色学术魔导基调与现有展厅一致；
4. **降级**：无 puppeteer 时返回 `null` 走既有文本降级路径，绝不出占位图。

### 8.2 敏感信息过滤（PII Masking）

1. **内置角色名集**：仓库内置一份幻想乡角色名表（如 `雷米莉亚` / `十六夜咲夜` / `雾雨魔理沙` …），作为替换池；同一词条内同一真实用户名**稳定映射**到同一假名（`Map<realName, alias>`），不同词条重新洗牌；
2. **替换范围**：渲染前对所有将要出图的文本统一过一遍脱敏器——发言人名、引证署名、正文中 `@提及`、QQ 号 / 群号等数字标识；
3. **实现边界**：脱敏器是纯函数模块（如 `src/plugin/mask.ts` 或 `src/wiki/mask.ts`），不碰真理源 `raw/sessions/*.json`，只作用于出图 / 对外视图层；词条文件本体是否脱敏另行决策；
4. **验收**：用含真实群友昵称与 QQ 号的词条出图，图中不得出现任何原始用户名；同一词条内替换前后指代一致。

### 8.3 触发入口

- 指令：`patchouli.card <id>` 显式出长图；`patchouli.show` / `patchouli.ask` 命中时可升级使用长图模板；
- WebUI / `/k/:id` 页面可选挂载「导出长图」按钮，走同一管线。

---

## 技术债：dispatcher 配置表单改扁平 Schema (Tech Debt · Done · 2026-11-10 落地，CONFIG-07 回归)

**目标文件**：`src/plugin/index.ts` 的 `dispatcherSchema`（当前是 `Schema.intersect([公共段的 provider, Schema.union([chatluna / standalone / auto 三个分支])])`）。

**问题（线上已复现两次）**：条件表单在配置写回时会把 `dispatcher.provider` 覆盖回公共段默认值 `chatluna`，重启后静默退回 ChatLuna 通道。2026-11-09 恢复事故时线上 `koishi.yml` 的 `dispatcher` 段**完全没有 `provider` 键**，只能靠默认值推定为 chatluna；`0.7.5` 时期的扁平实现没有这个现象。

**改法**：合并成单个 `Schema.object`，所有字段始终存在、写回稳定，运行时再按 `provider` 取舍。
- `provider`：`Schema.union(['auto', 'chatluna', 'standalone']).default('chatluna')`
- `protocol` / `baseURL` / `apiKey` / `responseFormat`：只对 standalone 生效；chatluna 分支用 `.hidden()` 收起而不是删字段
- `model` / `temperature` / `maxTokens` / `enableAutoTuning`：公共段
- 直接平铺复用文件里已有的 `dispatcherCommonFields()` / `dispatcherStandaloneFields()`，删除 `Schema.intersect` 与三条 `Schema.const(...)` 判别分支。

**验收**：
1. `tests/config.test.mjs` 的 `branches` / `visibleKeys` 断言按新形状重写，并新增核心回归：`Config({ dispatcher: { provider: 'standalone', apiKey: 'sk-test' } })` 解析后 `provider === 'standalone'`（现有 intersect 断言覆盖不到这条）；
2. 控制台保存一次后回读 `koishi.yml`，`dispatcher.provider` 与 `topicDelivery.cron` 都还在；
3. `node --test "tests/*.test.mjs"` 全绿。

**顺带**：线上部署不再用 `lib/` + `client/dist/` 覆盖，任何版本变更都 `npm pack` 出同版本 tarball 并同步实例 `package.json`（见 `.context/STATE.md` 的 2026-11-09 运维事件）。
