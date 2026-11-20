# Patchouli Knowledge (不动的大图书馆)

> 东方幻想乡·帕秋莉·诺蕾姬代号工程：基于自适应群聊频率突发感知的迟智（Post-hoc Deliberate）知识沉淀、llmwiki 知识库与 LLMWiki 知识阅读器插件。
> 架构指引：遵循 `[[共置声明式上下文工程 CDC]]` 规范与 `E:\Codes\AI\AGENTS.md` 六柱架构（位于 `projects/patchouli-knowledge`）。

---

## 1. 核心架构与设计契约

### 1.1 四维闭环

| 维度 | 职责 | 载体 | 对外契约 |
| :--- | :--- | :--- | :--- |
| **① 感知维** | 判定「讨论是否值得沉淀」 | `src/trigger/`（`BaselineEstimator` + `BurstQuiescenceDetector`） | `CadenceMetrics` / `DiscussionSession` |
| **② 判定维** | 萃取知识并给出**无量纲质量信号** | `src/dispatcher/`（`ModelDispatcher`） | `DispatcherResult.qualityScore` + `discardReason` |
| **③ 调节维** | 把质量信号折算成两个物理闸门的微调 | `src/trigger/tuning.ts`（纯函数 AIMD 控制器） | `updateParameters()` → `TuningUpdate` |
| **④ 沉淀维** | 落盘词条、索引、流水与快照，并提供阅览 | `src/wiki/` + `src/web/` + `client/` | `WikiEntry` / `CadenceStateSnapshot` / HTTP API |

四维之间只有**单向信号 + 一条反馈回路**：调度器从不输出参数绝对值，AIMD 控制器从不接触模型，
触发器从不自行改门限。任何一维的输入被破坏，其余三维仍能按既定契约继续工作。

```
[群聊消息流 (QQ / NapCat)]
          │
          ▼
┌────────────────────────────────────────────────────────┐
│  ① 感知维  BurstQuiescenceDetector (自适应频率触发器)   │
│  - 瞬时速率滑窗 (windowSizeSeconds=60)                  │
│  - 动态日常基线 EWMA (α=0.05)                           │
│  - Schmitt Trigger 双门限迟滞比较                       │
│  - IDLE -> BURSTING (峰值静默缓存) -> COOLING (平息观测) │
└─────────────────────────┬──────────────────────────────┘
                          │ 平息观察期满 (quiescenceSeconds)
                          ▼
┌────────────────────────────────────────────────────────┐
│  ② 判定维  ModelDispatcher (大图书馆知识调度器)         │
│  - 优先接入 ChatLuna 体系 (ctx.chatluna / createModel)  │
│  - 独立 API 兜底 (OpenAI-compatible / NewAPI)          │
│  - 确定性噪声清洗 (isNoiseMessage)                     │
│  - 观点碰撞矩阵抽取 (The Debate Matrix)                │
│  - 只回答「值不值钱」：qualityScore + discardReason    │
└───────┬────────────────────────────────────┬───────────┘
        │ ③ 质量信号 (0~1 + 三选一归因)      │ ④ 词条
        ▼                                    ▼
┌──────────────────────────────┐ ┌──────────────────────────────┐
│  ③ 调节维  AIMD 控制器       │ │  WikiEngine (llmwiki 引擎)   │
│  src/trigger/tuning.ts       │ │  - raw/sessions 原始会话 dump│
│  - 加性增 / 乘性减 (+时间衰减)│ │  - wiki/debates 词条 Markdown│
│  - 只调 minBurstRate /       │ │  - index.md 单行 / log.md    │
│    minDiscussionMessages     │ └──────────────┬───────────────┘
│  - 硬限幅 [3,8] / [6,16]     │                │
└──────────────┬───────────────┘                ▼
               │ detector.updateOptions()  ┌──────────────────────────────┐
               │ + saveCadenceState()      │  LocalStore (本地持久化检索) │
               └──────► 回到 ①（闭环）      │  - 元数据倒序索引            │
                                            │  - 自适应节奏快照持久化      │
                                            │  - 关键词 AND 全文检索       │
                                            └──────────────┬───────────────┘
                                                           │
                                                           ▼
┌────────────────────────────────────────────────────────┐
│  LLMWiki 知识阅读器 (/patchouli 与 Console 组件)       │
│  - 瓷白肤白生物膜外壳 + 左侧囊泡导航栏                 │
│  - 词条正文、观点碰撞矩阵、原始引用、监控与参数校准    │
│  - 监控页呈现流量与指标，设置页校准触发器门限          │
└────────────────────────────────────────────────────────┘
```

---

## 2. 篝火模型：一句话理解势能引擎

> 一句话：**每条消息是一根柴。引擎不读心，只看着这堆火烧得多旺、柴有多干，等火自己冷到线以下才动手。**
>
> 本节只用于建立直觉，不替代判据定义（`src/trigger/README.md` §4.7）：比喻之后括号里一律是真实符号与参数名，可对照 §4.1 的配置样例。它对应势能判据（`triggerMode = 'potential'`；`shadow` 模式下仍由频率判据裁决，势能只写进指标快照作对照）。

### 2.1 一根柴：消息的信息量 $I(m)$

柴分干湿。一条消息的「干度」只看两件事：**里面有多少没见过的字词搭配（二元组），以及它有多长**。

$$
I(m) = \ln\bigl(1+|G|\bigr)\cdot\frac{|G\setminus G_{\text{recent}}|}{|G|+1}\cdot\min\Bigl(1,\frac{|G|}{L-1}\Bigr)
$$

- $G$：本条消息去重后的二元组集合；$L$ 是归一化后的记号数（URL 折叠成 `url:<host>`、代码行折叠成 `code:<hash>`）；
- $G_{\text{recent}}$：最近 `recentK = 20` 条消息的二元组并集——**同样的搭配第二次出现就不再算「新」**；
- 实质字符不足 `minChars = 4`（纯表情、单字回复、标点刷屏）或 $L \le 1$ 时，$I(m) = 0$。

| 柴 | 为什么 | 结果 |
| :--- | :--- | :--- |
| **干柴**：新词多、术语密、长句解释 | 二元组大量落在 $G_{\text{recent}}$ 之外 | $I(m)$ 高，火苗明显抬升 |
| **湿柴**：复读、灌水、刷屏 | 二元组几乎都在最近 20 条里出现过 | $I(m) \approx 0$，添了等于没添 |

### 2.2 一堆火：能量 $E$、参与度 $S_{\text{turn}}$ 与火势 $Q$

消息的信息量汇进一个**漏桶**：每条消息按 $I(m)$ 记到自己的发言人名下，总势能 $E=\sum_u E_u$。
火苗不添柴就会熄，而且是指数衰减，时间常数 $\tau = 240\,\text{s}$：

$$
E(t) = E(t_0)\cdot 2^{-\frac{t-t_0}{\tau}}
\qquad\Longrightarrow\qquad \text{每 240 秒（4 分钟）火势减半}
$$

只看 $E$ 会被一个人烧穿：单人连续输出同样能把能量堆得很高。于是再乘一个**参与度**
$S_{\text{turn}}\in[0,1]$——各发言人能量份额 $p_u = E_u/E$ 的归一化熵 $H = -\sum_u p_u\ln p_u$：

$$
Q = E\cdot S_{\text{turn}},
\qquad
S_{\text{turn}} = \min\Bigl(1,\ \frac{H}{\ln 2}\Bigr)
$$

- 一个人自说自话：$H=0 \Rightarrow S_{\text{turn}}=0 \Rightarrow Q=0$，烧得再旺也不算讨论；
- 两个人势均力敌地你来我往：$S_{\text{turn}}\approx 1$，火势几乎不打折。

$Q$ 就是引擎眼里的**火势**，单位 nat、没有上界；它以 `quality` 字段出现在 `CadenceMetrics.potential` 快照里（`shadow` 模式的对照数据即来源于此）。

### 2.3 火势的成色：信息密度 $\rho$

只看火势大，会奖励「量大管饱的湿柴」。第二个指标是**平均每根柴还剩多少信息量**：

$$
\rho = \frac{E}{N}
$$

$N$ 是按同一衰减核维护的消息计数，因此 $\rho$ 与 $E$ 同步衰减，单位 nat/条。$\rho$ 高说明这堆火是靠干货烧起来的；$\rho$ 低则说明火苗看着旺、柴却是潮的——那是复读与灌水堆出来的高度。

### 2.4 两条线：点燃线 $\Theta_{\text{burst}}$ 与冷却线 $\Theta_{\text{cool}}$

引擎只画两条水平线，火势穿过它们才算数：

$$
\Theta_{\text{burst}} = \max\bigl(\theta_{\min},\ b_Q\cdot\text{burstMultiplier}\bigr),
\qquad
\Theta_{\text{cool}} = \text{coolingRatioThreshold}\cdot\max\Bigl(\frac{\theta_{\min}}{\text{burstMultiplier}},\ b_Q\Bigr)
$$

- $\theta_{\min}$（`thetaMin`，代码默认 20，线上标定 **28**）：再怎么安静的群，火势也要过这条绝对地板；
- $b_Q$：逐群 EWMA 学出来的**势能基线**，与消息速率基线是两个完全独立的估计器；`burstMultiplier = 2.5` 是加在它上面的倍率；
- `coolingRatioThreshold = 1.1`：冷却线贴着基线，比点燃线低一大截，两条线之间就是迟滞带。

**点燃**要同时过两关：$Q > \Theta_{\text{burst}}$ **且** $\rho \ge \rho_{\min}$（`rhoMin = 1.2` nat/条）。只过火势、不过密度，说明这轮是虚旺——不点燃。

```mermaid
flowchart LR
    M["一条消息"] -->|"干柴：I(m) 高"| E["火势 E<br/>τ = 240s 衰减"]
    M -->|"湿柴：复读 / 灌水"| X["I(m) ≈ 0<br/>几乎不添柴"]
    E --> Q["Q = E × S_turn"]
    E --> R["ρ = E / N"]
    Q -->|"Q > Θ_burst 且 ρ ≥ rhoMin"| B["点燃 → BURSTING<br/>静默录制，不发言"]
    B -->|"火势跌到 Θ_cool 以下"| C["COOLING<br/>平息观察 300s"]
    C -->|"消息数 ≥ minDiscussionMessages"| S["交给判定维萃取"]
    C -->|"太少"| Z["丢弃，不产生词条"]
```

### 2.5 熄灭之后才动手：为什么叫「迟智」

火势只会单调衰减，所以「哪一刻跌破冷却线」有闭式解，不必反复采样：

$$
t_{\text{cool}} = t_k + \tau\log_2\!\left(\frac{E(t_k)}{\Theta_{\text{cool}}/S_{\text{turn}}}\right)
$$

$t_k$、$E(t_k)$ 取最后一次入环的消息快照。跌破 $\Theta_{\text{cool}}$ 后进入 `COOLING`，还要熬满
`quiescenceSeconds = 300` 秒的平息观察期（内容含代码 / 链接 / 提问 / 长文时按信号最多延长至 2.2 倍），
并且这一轮的消息数达到 `minDiscussionMessages`（默认 12 条，AIMD 在 `[6, 16]` 内微调）才结算，
否则整轮丢弃、什么都不产生。

这就是「**迟智**」（Post-hoc Deliberate）：讨论没沉下来时它一句话都不说，等火真正熄到线以下，才把一整轮的柴灰扫起来交给模型判断值不值得沉淀。成本结构也由此决定——模型只在**熄火之后**被调用一次。

### 2.6 把比喻映射回参数

| 篝火 | 符号 | 参数 / 字段 | 当前值 |
| :--- | :--- | :--- | :--- |
| 一根柴的干度 | $I(m)$ | `messageInformation()`（`recentK` / `minChars`） | 20 条 / 4 字符 |
| 火苗熄灭速度 | $\tau$ | `PotentialConstants.tauSeconds` | 240 s（半衰期） |
| 火势 | $E$ | `PotentialSnapshot.energy` | 逐群累加 |
| 参与度 | $S_{\text{turn}}$ | `PotentialSnapshot.interaction` | $[0,1]$ |
| 有效讨论势能 | $Q$ | `PotentialSnapshot.quality` | ≥ 0，无上界 |
| 柴的干湿 | $\rho$ | `PotentialSnapshot.density` | nat/条 |
| 点燃线 | $\Theta_{\text{burst}}$ | `thetaMin` 与 $b_Q\cdot\text{burstMultiplier}$ 取大 | `28` / 2.5 倍 |
| 密度闸门 | $\rho_{\min}$ | `rhoMin` | 1.2 nat/条 |
| 冷却线 | $\Theta_{\text{cool}}$ | `coolingRatioThreshold` × max(θ_min / 2.5, $b_Q$) | 1.1 × max(11.2, $b_Q$) |
| 平息观察期 | — | `quiescenceSeconds` | 300 s（最长 ×2.2） |
| 结算下限 | — | `minDiscussionMessages` | 12 条（限幅 `[6, 16]`） |

举个具体例子：某群 $b_Q\approx 12$、$\theta_{\min}=28$，于是 $\Theta_{\text{burst}}=\max(28,\ 30)=30$、
$\Theta_{\text{cool}}=1.1\times\max(11.2,\ 12)=13.2$。火要烧过 30 才算点燃，跌回 13.2 才开始观察——
中间 16.8 nat 的落差就是迟滞带，避免火势在门限附近一跳一灭。

---

## 3. 核心特性

### 3.1 迟智特性 (Post-hoc Deliberation)
- **不打扰现场**：群友激烈论战与高频交锋期间，触发器进入 `BURSTING` 阶段仅在内存/缓冲区静默收集讨论上下文，严禁插话打断心流。
- **平息判定 (Quiescence Window)**：当瞬时速率降至常态基准门限以下，并维持平静度过平息观察期（默认 300 秒）且无次级突发，才激活知识萃取。
- **绝对静默红线**：针对内测群 `854365377`，默认 `notifyOnSummarized = false`。沉淀完成后仅落盘并更新数据库与 WebUI，**绝不主动发出任何群聊消息**。

### 3.2 自适应节奏基准 (Adaptive Cadence Baseline)
- 结合滑动窗口（默认 60s）与长期 EWMA 动态基线；
- 静默衰减：基线按真实时间差向底噪指数回归（半衰期 15 分钟，下限 1.0 条/分），隔夜留言不再把白天基线长期顶在高位；
- 双向学习闸门：`IDLE` 期速率低于基线时无条件学习（解除高位死锁），高于基线时须满足斜率限制 + 消息间隔时间加权 α 才小步抬升；
- 突发门限：$Rate > \min\bigl(1.8 \times \text{minBurstRate},\; \max(\text{minBurstRate}, \text{baselineRate} \times \text{burstMultiplier})\bigr)$（绝对天花板防止高位基线锁死慢热讨论）；
- 平息门限：$Rate \le \text{baselineRate} \times \text{coolingRatioThreshold}$；
- 防抖机制：冷却期遇到次级突发自动回弹至 `BURSTING` 延长录制，避免截断论战。
- 门限归属：`minBurstRate` / `minDiscussionMessages` 两个物理闸门由 AIMD 控制器逐轮微调（见 3.3），其余节奏参数（窗口、平息期、缓存上限、EWMA α、触发倍率、回落倍率）**只由配置决定**，运行期不再被自动改写。

### 3.3 非对称 AIMD 闭环调节 (Adaptive Tuning)
- **模型只给信号，不给数字**：调度器每轮只输出 `qualityScore`（0~1 知识密度）与 `discardReason`（`NOISE_SPAM` / `LOW_DENSITY` / `FRAGMENTED`，成功时为 `null`）。旧版让模型直接给 `parameterFeedback` 绝对值的做法已彻底移除——它只会单向抬门限，最终把触发调到死锁。
- **两个闸门、非对称步进**（`src/trigger/tuning.ts`，纯函数、不碰存储）：
  - `LOW_DENSITY`（日常闲聊误触）：$minBurstRate +0.25$、$minDiscussionMessages +1$（收紧）；
  - `FRAGMENTED`（切太早 / 话题碎散）：$minDiscussionMessages +2$、$minBurstRate -0.2$（要求更完整的会话，但容忍更慢的节奏）；
  - `NOISE_SPAM`（复读 / 表情 / 发癫）：物理门限**零步进**，交给确定性噪声清洗拦截；
  - 成功且 `qualityScore >= 0.8`：$minBurstRate -0.15$、$minDiscussionMessages -0.5$（放宽，让同类讨论更易再次触发）；
  - 运行时失败（网络 / 超时 / 输出不可解析，`discardReason === null` 且 `qualityScore === 0`）：`NEUTRAL`，不抬也不放宽。
- **时间向心力**：每轮先按 $0.85^{\text{小时}}$ 把两个门限向配置锚点回落，再叠加本轮步进。即使连续误判把门限推到上限，只要停手一段时间参数也会自己走回基线——从机制上打破「越调越死」。
- **硬限幅**：输出恒落在 `minBurstRate ∈ [3.0, 8.0]`、`minDiscussionMessages ∈ [6, 16]`（两个门限都是**连续值**：`minDiscussionMessages` 可以是 `11.5` 这样的「半条」，取整会吃掉 `-0.5` 的高价值放宽步进）；越界被夹回的字段写进 `TuningUpdate.clamped` 并打进日志。
- **持久化**：`updateParameters()` 的 `lastUpdated` 直接写入该群 `CadenceStateSnapshot.updatedAt`（`.patchouli/store.json`），重启后回灌为时间衰减基准，既不丢停摆期也不重复叠加步进。
- **可观测**：`GET /api/status` 的 `tuning` 字段给出当前两个门限、硬限幅区间、衰减底数、高价值阈值与 `lastUpdated`；`POST /api/tune` 手动校准同样受硬限幅约束，并刷新时间基准。
- **总开关**：`dispatcher.enableAutoTuning: false` 关闭整条调节回路（沉淀与监控不受影响）。

### 3.4 深度对接 ChatLuna 体系
- 自动探测宿主 `ctx.chatluna` 服务（`optional: ['chatluna']`）；
- 优先通过 `ctx.chatluna.createChatModel()` 获取模型实例进行纯语义推理，完全复用 ChatLuna 的渠道凭据、负载均衡与代理配置；
- **ChatLuna 模式下不需要配置 `apiKey` / `baseURL`**：凭据与渠道全部由 ChatLuna 平台的 platformService 接管，插件从不读取这两项；
- `dispatcher.chatlunaModel` 留空时自动继承 ChatLuna 平台的当前默认模型（`config.defaultModel`），也可显式写成 `<platform>/<model>`；
- `dispatcher.customModel` 是端点侧的模型名，两条通道**各用各的键**：ChatLuna 模型 id 绝不会被当作端点模型名发出（0.8.43 及以前共用一个 `model`，切 provider 会互相覆盖）；
- ChatLuna 调用异常时不再跨通道回退端点：要么修好 ChatLuna 通道，要么把 `provider` 切到 `custom` 并填端点参数；
- **端点协议只作用于 custom**：默认 `auto` 自动探测——先试 OpenAI Responses（`POST /responses`，`input` + `max_output_tokens` + `text.format`，**SSE 流式**，`prompt_cache_key` 稳定缓存路由），Gemini 端点（`generativelanguage.googleapis.com` / `/v1beta`）直接走原生 `models/<m>:generateContent`，两者都不被端点接受时回退 `chat-completions`；探测结果在首次成功后固定，可显式钉死 `responses` / `gemini` / `chat-completions`。ChatLuna 通道由 ChatLuna 自身适配器负责，启动日志会明确提示，`provider=chatluna` 而服务缺失时打印告警。

### 3.5 llmwiki 规范沉淀
- 目录架构与本地 `llmwiki` 仓库逐字对齐（`wikiDir` 默认落在 Koishi 实例 data 目录下的 `llmwiki`）：

```
<wikiDir>/
├── index.md                  # 导航层：- [[标题]] - YYYY-MM-DD 摘要（单行，原地更新）
├── log.md                    # 时间流水：- 2026-10-25 21:23 [群] 沉淀条目 [[标题]] (共 N 条消息)
├── raw/sessions/<id>.json    # 真理源：本轮 DiscussionSession 原始消息 dump（只增不改）
├── wiki/debates/<id>.md      # 编译产物：llmwiki 词条
├── .patchouli/store.json     # 插件私有仓储：词条元数据 + 各群节奏快照
└── .patchouli/custom-prompt.txt  # 自定义系统提示词（悬浮窗设置页写入，插件启动时回灌）
```

- 词条头部固定为 `Status: / Date: / Tags: / Channel: / Source: raw/sessions/<id>.json / Participants:`，正文固定七段：`## 摘要`、`## 背景`、`## 观点碰撞矩阵`（含 `### 论据细分`）、`## 共识与结论`、`## 未决分歧与开放思考`、`## 原始言论 / 金句采撷`；
- `raw/sessions/<id>.json` 只写一次：同一词条 id 重复沉淀时词条与索引可覆写，原始会话 dump 绝不覆写；
- 自动增量维护根目录下 `index.md`，单行格式：`- [[标题]] - YYYY-MM-DD 摘要`，同标题原地更新，绝不重复追加；
- 自动追加 `log.md` 流水记录。

### 3.6 LLMWiki 知识阅读器
- 独立页面：`http://<host>:<port>/patchouli`；
- Console 下属组件：插件配置页 `/plugins/<id>` 内就地渲染；右上角提供最大化 / 还原、最小化、关闭。最小化与关闭同义：窗口收回后退场，右下悬浮球成为收回态下的唯一入口（点击即展开并恢复原位，路由轮询不会自动弹开）。悬浮球可自由拖动：指针位移超过 5px 才判定为拖动，位置四边夹紧在视口内（边距 14px），仅在当前会话保留（不写本地存储）；拖动结束那一次 click 被抑制、不会展开面板，普通点击与键盘 Enter / Space 仍照常展开。
- 视觉呈现：浅色阅读面板、绿色操作强调、固定圆角控件，侧栏只保留词条 / 监控两个核心页签（观点碰撞矩阵与原始引用完整收进词条正文），页签与正文统一字号和布局；提高正文与辅助信息对比度，减少多重投影与泛光。所有图标内联，无外部字体依赖。
- 动效契约：按钮悬停和按下只改变颜色、边框与明暗，不缩放、不位移、不改变圆角；窗口内不再有任何全窗装饰图层（噪点薄膜与场等势线已彻底移除，窗面由实体底色 + 发丝线干净封闭），减弱动效时不播放任何持续动画。
- 合成路径：窗口本体不采样背板模糊（背景色与页面底色接近，blur 收益极低却要求每次尺寸变化重新采样整块背板，是缩放时“边缘断裂后重绘”的来源）；背板模糊只保留在尺寸恒定的悬浮胶囊上。窗口内也去掉了全部全窗 SVG 图层（`feTurbulence` 噪点薄膜与溢出场线的等势线动画）——它们每帧重新光栅化，且超出 viewBox 的描边会在合成层里溢出到窗口外侧、被边框切断成错位发丝线（这类溢出描边会在窗口外侧画出碎线，按此移除；但用户反复报的「边缘撕裂」最终查明发生在系统呈现层，见本节末「已知环境问题」）。拖动与缩放期间材质与投影保持不变，只关闭过渡并把缩放光标钉在整页上（几何每帧才追上指针，光标不会在缩放方向与箭头间闪动）；拖拽是纯平移，起手把整窗提升为独立合成层后每帧只写 `translate3d`，落点在同一帧写 `left / top` 并清空 transform（手势类延后一帧摘除，避免把刚清掉的位移当成过渡起点补间），所有几何经 `round(v · dpr) / dpr` 对齐整设备像素；缩放仍走 `left / top / width / height`（尺寸变化本来就要重新光栅，提升合成层只会多付一次全幅重光栅）；松手（含 `pointercancel` / 捕获丢失）先落定最终几何再结束手势，不会回放旧帧。
- 阅读内容：摘要（Summary）、背景（Background）、观点碰撞矩阵（论点 / 支持者 / 质疑者 / 论据 / 反驳）、共识与结论（Consensus）、未决分歧（Open Questions）、原始引用（Key Quotes）；索引 `index.md` 与流水日志 `log.md` 随词条写入同步维护；
- 发言人链路：参与者、支持者、质疑者与引文作者去重汇总，直接显示姓名；支持与质疑分色。左下角与收回胶囊不展示固定群号，群聊范围仅在筛选器与监控上下文呈现。
- 文案与状态：使用「就绪 / 突发采样 / 平息观察 / 沉淀生成 / 连接中断」等中文状态，移除装饰性双斜杠与生理术语；空态区分尚无词条、无搜索结果、未选择词条和连接失败。
- 分群筛选：顶栏群聊下拉（全部 / 各内测群）即时刻分数据源，`/api/channels` 汇总配置白名单与已沉淀词条涉及的群聊；选中的群写入 `patchouli-channel-scope`，下次打开沿用同一范围（记忆中的群已消失时自动回落「全部」并纠正记忆）；
- 广义检索：顶栏关键词输入即时就地匹配，先命中标题 / 摘要 / 标签，未命中项再穿透 Markdown 正文（背景、观点碰撞矩阵、共识、分歧、原始引用），`/api/entries?keyword=...&scope=meta` 可退回纯元数据检索；
- 索引布局：词条索引标题行右端提供卡片 / 列表分段切换（26px 胶囊、24×22 双按钮，几何恒定），选择持久化到 `patchouli-view-mode`（缺省卡片），设置页「索引视图」提供同一份状态的双向绑定配置项；列表模式为单列紧凑横向条（最小 46px、垂直居中、标题单行截断省略并隐藏多行摘要，保留日期 / 状态 / 向右箭头），三端共用同一份状态与样式。
- 编辑与治理：`PUT /api/entries/:id` 接受 `{ title?, summary?, status?, tags?, markdown? }`（`status` 仅 verified / tentative / open），正文按需落盘并触发 `index.md` 单行索引同步，响应回传与 `GET /api/entries/:id` 完全同构的详情（含解析出的观点矩阵 / 共识 / 分歧 / 金句）；`DELETE /api/entries/:id` 删除词条正文、原始会话与元数据；`POST /api/clear` 清空知识库并保留目录骨架与群聊节奏快照。宿主缺少对应能力时按 `LocalStore` / `WikiEngine` 逐级回退，绝不伪造成功；
- 面板设置：侧栏底部齿轮进入独立设置页，集中控制闲置自动收纳、最新词条轮播条数（默认6，范围1–20）与间隔（默认5秒，范围3–60秒）；修改立即生效并保存到当前站点的 `patchouli.panel-settings`。设置页左栏提供「大纲」快捷跳转，每个分区可单独折叠；另设「触发器门限」分区，就地校准当前群聊的突发倍率、平息等待与沉淀下限 `minDiscussionMessages`；Console 不再展示 `trigger.*` 与 `topics.*`，其余触发参数全部内部常量（走 `POST /api/tune`，保存即热生效）；「主题校准」分区可调每日触发时刻、回看天数、聚类门限与最少词条（`GET/POST /api/topics/settings`，落盘 `.patchouli/topics-settings.json`，保存即热生效），并用只读状态行展示 provider / protocol / model 与上轮创建 / 更新 / 归入计数；凭据、模型路由、库路径、投递目标与白名单仍只在 Console。监控页只做观测，不再承载调参控件。可拖动窗口四边与四角调整尺寸，最小尺寸随视口缩小。
- 系统提示词：**控制台配置表单不提供任何提示词项**（`dispatcher.provider` 只有 `chatluna` / `custom`：前者下面只剩模型下拉，后者才有 baseURL / apiKey / model；temperature / maxTokens / responseFormat / enableAutoTuning / protocol 全部内部常量），默认即内置最高品质的帕秋莉专属知识沉淀提示词（`PATCHOULI_SYSTEM_PROMPT`）；要改就去悬浮窗设置页「系统提示词」区，编辑卡片复用原生 `.ptx-editor` + `.ptx-input.ptx-editor-area.ptx-editor-md` 组件（等宽字面量、随内容增高到上限后内部滚动），状态行区分「默认预设生效中 / 自定义提示词生效中」。读写走 `GET/POST <base>/api/prompt`，保存即热生效（无需重启），并原子落盘到 `<wikiDir>/.patchouli/custom-prompt.txt`；同端点以 `customTopicPrompt` 独立管理「主题聚合提示词」（落盘 `.patchouli/custom-topic-prompt.txt`），两套提示词互不覆盖；插件启动时自动回灌，跨服务重启不丢失；「恢复默认」清空内存并删除该文件。与 ChatLuna 的角色预设彻底解耦。
- 管理端：群聊频率监控、AIMD 门限与触发器参数校准全部就地完成，绝不跳转外部页面；监控页呈现实时流量、四项检测指标与当前两个物理闸门、硬限幅区间、时间衰减底数与上次校准时刻（`/api/status` 的 `tuning` 字段），门限本身在设置页「触发器门限」区校准，`POST /api/tune` 的两个闸门按键自动夹进硬限幅并刷新时间基准，响应回传夹紧字段；非法取值（宿主抛 `RangeError`）归 400，不伪装成服务端故障；`/api/status` 的 `observability` 对缺台账能力的宿主回 `{written:0,failed:0,lastWriteAt:null}`，不让监控页整页 500；
- 实时流量图：位于监控页上方，四项指标位于其下。横轴为真实本地时间（服务器墙钟对齐），持续滚动显示最近5分钟；纵轴为每个5秒周期接收到的消息条数，使用整数刻度。最多60个闭合周期，未监测历史留空，已监测静默周期为真实0；四项检测器指标仍分别使用条/分、倍率与缓存条数。
- 无闪烁局部更新：首次进入监控页才创建 DOM；后续轮询、手动刷新与分群切换只修改指标文本、坐标标签和同一个 SVG path，不重建面板。最新消息根据消息 ID 与富消息元素指纹更新，仅新消息才重建预览节点。正在播放/展开内容得以保留；后台回前台立即获取快照，不按请求次数追加历史。缺失周期不补造 0。
- 采样接口：`/api/status` 与 `GET /api/series?channelId=<群号>&limit=<1..60>`（缺省 60，上限 60）均回传 `traffic: { timestamp, count }[]`（`timestamp` 为该 5 秒桶起始的服务器墙钟毫秒、严格对齐 5 秒刻度，`count` 为该闭合桶内被 `onIncomingMessage` 接受的消息条数）、`sampleMs: 5000` 与 `serverTime`（响应生成时刻）；已监测但无消息的桶为真实 0，未监测区间不产出数据点。
- 当前群最新消息：流量图下方、指标磁贴上方，显示发送者、时间和富消息内容；支持图片放大、可展开合并转发、视频/音频原生控件、卡片封面与安全链接、引用、表情、文件及 @。媒体仅接受 HTTP(S)，不自动播放；用户内容用文本节点渲染。被引用的原消息已撤回或过期时显示「引用消息不可用」并保留引用者名字，不写告警日志。消息在每群内存仅保留一条，服务重启后重新等待。
- 底栏轮播：移除装饰脉冲，独立轮播最新若干篇词条，点击直接阅读；`GET /api/latest?limit=<1..20>` 获取最新序列，不受索引搜索或群聊过滤影响，每30秒刷新序列。结构为双槽位单向滑入：容器内恒定只有一个激活行，步进时下一节点自下方滑入、旧节点向上滑出后 400ms 直接移出 DOM——没有长轨道，因而没有首尾循环的反向倒退回滚，Tab 焦点也只会落在当前唯一可见的条目上。
- 已知环境问题（**非本插件缺陷**）：Windows 11 24H2 及之后（实测 26H2 / build 29000）的 DWM 多平面叠加（MPO）与 Chromium 系合成层冲突，表现为**拖动浮层窗口时边缘撕裂 / 拖影**，只在真机肉眼可见——截图（强制重新光栅）与 Xbox Game Bar 录屏（抓 DWM 合成后的 framebuffer）都拍不到，因为缺陷发生在送显阶段。判别与处置：① 关掉 Chrome「在可用时使用图形加速」后消失；② 同机 Edge 症状减轻但不消失；③ 页面侧可排除——窗口祖先链无 `transform / filter / backdrop-filter / will-change / contain`，几何对齐整设备像素，拖动期间帧间隔稳定无丢帧。修法在系统侧：25H2+ 在 `HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers` 建 DWORD `DisableOverlays = 1` 并清除旧键，24H2 及更早用 `HKLM\SOFTWARE\Microsoft\Windows\Dwm` 的 `OverlayMinFPS = 0`（或 `OverlayTestMode = 5`），改完重启；浏览器侧保底为关闭图形加速。详见 `.context/STATE.md` 与 `.context/LESSONS.md` L-06。

### 3.7 跨时间「主题」聚合
- 普通 `debate` 词条是**时刻沉淀**的原子记录，保留在词条页；主题是跨天的长期聚合视图（`Kind: topic`），由每日 04:00 的校准作业维护；
- 作业扫描回看窗口内**尚未归入任何主题**的普通词条，先用「标签 Jaccard + 标题共享词」做确定性候选分组（已有主题优先挂靠），再由一次模型调用写主题综述与时间轴贡献；
- 主题词条正文为 `## 主题综述` + `## 时间轴`（`- YYYY-MM-DD 《标题》 — 贡献`），网页端用竖向时间轴渲染（圆点 + 竖线 + 可点击来源词条）；
- 来源词条**不标 superseded、不改写**，仍出现在词条页；主题沿用已有 id 追加时间轴，新主题 id 为 `<日期>-topic-<hash>`；
- 幂等：已进入时间轴的条目不再参与；模型失败 / JSON 不可解析零写入；日切水位在 `.patchouli/topics-state.json`；
- 手动触发：`POST /patchouli/api/topics`，body `{ "channelId"?: "...", "force"?: true }`；**手动触发同样写日切水位**，当天 04:00 不会再把同一群跑一遍。

### 3.8 群内查询与投递
- 每日主题校准只写库，不做频道推送；**知识周报**按 `topicDelivery.cron` 的 cron 表达式（默认每周一 04:30，`Asia/Shanghai`）向所选群相册上传一张近 7 天主题总结卡，不逐主题日常灌相册；
- 调度器由 `ctx['miyako-delivery'].scheduleCron` 提供，**触发规则归本插件**：改表达式保存即重新排程；表达式无效时不排程并留告警，绝不静默改期；
- 相册候选由插件自动探测（白名单群 ∪ 机器人所在全部群，每 15 分钟复探一次），通过 `ctx.schema.set('patchouli.album', …)` 注入控制台 `Schema.dynamic` 下拉，**在线页面即时生效**，不需要重启插件；单群探测失败时保留该群上一次的候选；
- 测试群 `836510950` 是唯一跨群读取全库的群：`.search` / `.recent` 在该群自动去掉 channel 过滤；
- 测试群可发 `patchouli.deliver-test` 一次验证文本、静默文本、PNG 卡片与相册四种形态；
- `patchouli.ask <问题>`：**检索前置、零幻觉**——先查本地真实词条，0 条直接答「馆里未曾记载过此事」，绝不唤醒模型编造；1 条直接命中，多条按编号选择（TTL 5 分钟，只有持选择态的问询者发纯数字才会被消费），同一问询者最小间隔 3 秒 / 每分钟 8 次；
- 命中优先输出卡片图（宿主提供 puppeteer 时），否则回 1~3 行纯文本；卡片为自包含 PNG（米白底、720px 宽、无脚本无外链），超长按底部截断；不再输出任何公开链接；
- 不提供公开只读网页 / JSON 端点；知识只在群内以文字或卡片图交付，管理面仍是鉴权的 `/patchouli`（守卫以 `use` 中间件挂在 `<base>/api`；宿主 router 没有 `use` 时不注册任何 `/api/*` 路由并告警，绝不 fail open）；
- 投递优先桥接宿主 `ctx['miyako-delivery']`（koishi-plugin-miyako-delivery **>= 0.3.1**，从 0.3.1 起跳过 `hidden` 的模拟 Bot）；服务缺失时**频道 / 相册投递一律失败**（`NO_DELIVERY_SERVICE`，不降级为 `bot.sendMessage`，自 0.8.15 起没有 bot 直发路径），批量投递另要求 `broadcast`。

---

## 4. 安装与配置

### 4.1 引入插件
在 Koishi 项目配置文件中添加插件：

```yaml
plugins:
  patchouli-knowledge:
    enabled: true
    channels:
      - '854365377'          # 内测群号（留空则对所有群生效）
      - '966138163'          # 内测群号（默认白名单，同样绝对静默）
    notifyOnSummarized: false # 绝对静默原则（严禁主动往群内发消息）
    trigger:
      windowSizeSeconds: 60   # 瞬时滑动窗口 (秒)
      burstMultiplier: 2.5    # 突发讨论倍率
      minBurstRate: 6         # 触发突发的最低绝对速率 (条/分)
      quiescenceSeconds: 300  # 平息静默观察期 (秒)
      coolingRatioThreshold: 1.1 # 回落到日常基准的判定比率
      minDiscussionMessages: 12  # 有效沉淀的最少消息条数
      maxBufferMessages: 500  # 缓冲区最大容纳消息数
      baselineEwmaAlpha: 0.05 # 基准平滑因子
    dispatcher:
      provider: chatluna     # chatluna (继承平台凭据与模型清单) | custom (自定义端点，协议自动探测)
      # --- provider: chatluna ---
      # model：控制台下拉直接来自 ChatLuna 已加载的模型清单（ChatLuna 的 model 动态 Schema，
      #        与 ChatLuna 自身 defaultModel / livingmemory mainModel 同源）；「无」= 继承平台 defaultModel
      model: 无
      # 此分支不呈现、不校验 baseURL / apiKey / protocol，凭据与端点协议完全由 ChatLuna 平台接管
      # --- provider: custom ---
      # baseURL: https://api.openai.com/v1        # 也可以是 Gemini 原生 https://generativelanguage.googleapis.com/v1beta
      # apiKey: sk-xxx                            # role: secret
      # model: gpt-5                              # 端点侧的模型名（自由文本）
      # protocol: auto                            # auto (默认，Responses → Gemini → Chat Completions) | responses | gemini | chat-completions
      # responseFormat: json_object               # json_object | structured | text（按协议映射到各自的格式字段）
      temperature: 0.3
      maxTokens: 3000
      # 系统提示词不在这里配置：默认即内置最高品质的帕秋莉专属提示词
      # 若要自定义，请到悬浮窗设置页「系统提示词」保存（落盘 .patchouli/custom-prompt.txt，重启不丢失）
      enableAutoTuning: true  # 允许宿主 AIMD 控制器按 qualityScore / discardReason 微调两个物理闸门
    storage:
      wikiDir: data/llmwiki  # 相对路径按 Koishi 实例 baseDir 锚定；绝对路径原样使用
                             # 默认 data/llmwiki → <baseDir>/data/llmwiki
    topics:                  # 每日「主题校准」
      enabled: true
      hour: 4                # 本地时区 04:00，按群各自校准
      minute: 0
      mergeThreshold: 0.5    # 标签 Jaccard 候选簇门限
      minEntries: 1          # 窗口内可归入词条少于此数则跳过
      lookbackDays: 30       # 回看未收敛旧词条的天数
      maxSessionsPerRun: 20
      maxMessagesPerSession: 60
    topicDelivery:           # 知识周报（相册需要宿主加载 koishi-plugin-miyako-delivery）
      cron: '30 4 * * 1'     # 五段 cron，按 Asia/Shanghai 解释；改完保存即重新排程
      albums: []             # 目标相册：控制台下拉选择（自动探测白名单群 ∪ 机器人所在群）
    query:
      enabled: true
      askEnabled: true
      cardImages: true       # 宿主有 puppeteer 时查询结果直接出卡片图
      cardMaxHeight: 3000
```

---

## 5. 指令体系（管理员与群查阅）

| 指令 | 作用 | 示例 |
| :--- | :--- | :--- |
| `patchouli.status` | 查看当前群的瞬时速率、EWMA 基线、突发倍率、状态机阶段与 AIMD 双闸门（含上次校准时刻） | `patchouli.status` |

---

## 6. 本地开发与测试运行

```bash
# 依赖安装
pnpm install

# 严格编译构建
npm run build

# 执行自动化测试套件（node --test；含四维闭环与 AIMD 用例）
npm test

# TypeScript 纯类型检查
npm run typecheck
```

---

## 7. CDC 上下文导航表 (Context Map)

- L0: `AGENTS.md` (宪法与任务路由)
- L1: `roadmap.md` & `.context/{DECISIONS,STATE,LESSONS}.md`
- L2: `src/trigger/README.md` (自适应突发数学原理与状态机)
- L2: `src/dispatcher/README.md` (Prompt 矩阵与 ChatLuna 调度时序)
- L2: `src/wiki/README.md` (llmwiki 契约与单行索引规范)
- L2: `src/plugin/README.md` (Koishi 交互与生命周期)
- L4: `tests/test-suite.md` (核心行为测试规格)
