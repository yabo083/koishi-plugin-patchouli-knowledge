# 开发状态记录 (STATE.md)

- **当前阶段**：Phase 4 / 7 / 8 与 dispatcher 技术债落地（2026-11-10，roadmap 全量 Planned → Done）
- **0.8.33 内联数学摊平（2026-11-16）**：`2026-11-16-session-f1dc24ad93` 的长图卡片「论据」里出现字面量 `$\rightarrow$`——不是乱码也不是字体缺失，而是模型把推导链写成 LaTeX（`敌方导弹无法锁定隐匿目标 $\rightarrow$ …`），而卡片 / 展厅 / 外部 Agent 全是纯文本渲染，没有 KaTeX。新增 `src/wiki/plain-text.ts`：`plainText()` 把成对数学定界符（`$…$` / `$$…$$` / `\(…\)` / `\[…\]`）内的已知命令映射成 Unicode（`\rightarrow`→`→`、`\le`→`≤`、`\times`→`×`、希腊字母…），未知命令去反斜杠保留词干，`\text{…}` 只留内容；成对美元之间没有 LaTeX 记号（价格 `$5`）时原样返回，函数幂等。接入四处：`engine.sanitizeInline / renderNarrative / sanitizeBlockquote`（落盘就干净）、`public-view.cleanInline` + `emptyView`（卡片与脱敏视图）、`web/api.buildEntryDetail`（展厅详情解析）。提示词三处（完整 / 精简 / 主题）新增「纯文本排版」红线，箭头直接写 `→`。测试 350→354（PLAIN-01..04：单元、落盘、`toPublicView` 卡片路径、`GET /api/entries/:id`）；实机 `renderEntryLongImageHtml` 用真实词条出图已无 `\rightarrow`。数据不迁移：旧词条在读取侧摊平。
- **0.8.39 审查整改（2026-11-17）**：对抗性审查（devin/swe-2 × 2 交叉 r4/ds4.1f × 2）抓到 4 项，全修：①`readErrorBody` 分类用 2000 字符（原 300），否则 Gemini 的 `error.details[].fieldViolations[].field`（`generation_config.response_schema`）被截断，格式拒绝被误判成「端点不支持」——既不降级也不重发；面向日志另截 300。②`tokensUsed` 跨契约重试改为**累加**（原取最后一次，成本口径系统性低估）。③`repairMessages` 回灌原文改 JSON 字符串字面量（原 `<previous>` 围栏可被模型自己闭合 → 伪造指令直驱 shouldDiscard/写库判定）。④`CONTRACT_REPAIR_INSTRUCTIONS` 字段清单纠错：删 `parameterFeedback`/`isKnowledge`（schema 无此键，structured 会拒收额外字段）、`keyQuotes` 嵌套键改 `author/quote/context`、`status` 枚举改 `open/tentative/verified`（原写 settled）、补「只写列出的键」。README 同步清掉已不存在的 `parameterFeedback` 描述并补 `contractRetries`。测试 360（新增 DISPATCH-13 token 累加、DISPATCH-14 注入面、PROTOCOL-07 长 body 降级）；0.8.39 已部署。
- **0.8.38 走 Gemini 原生 + responseSchema（2026-11-17）**：按用户口径撤掉 0.8.36 的键名归一化（属防御性编程：契约本就要求人类可读输出，兼容畸形键是替模型擦屁股），只保留 `contractRetries` 强化提示词重试。定位过程：最小提示词 → 键名正常；换 `gemini-3.8-flash` → 同样 leet（排除模型差异）；分段二分 → 系统提示词（含契约段）单独即可触发，说明是模型对字段名的风格化行为。**正解是用协议原生约束**：`gemini` 协议在 `structured` 模式下把 `MODEL_OUTPUT_JSON_SCHEMA` 翻译成 Gemini 方言（去 `additionalProperties`、联合类型→`nullable`、补 `propertyOrdering`）作为 `generationConfig.responseSchema` 下发，键名由解码器强制。实测（真实会话，`/v1beta` + `gemini` + `structured`）：hydrogen 与 3.8-flash **首轮 15 键全对、零重试**。koishi.yml 已切 `baseURL=/v1beta`、`protocol=gemini`、`responseFormat=structured`。测试 357 绿（PROTOCOL-06 守 schema 方言翻译）；0.8.38 已部署。
- **0.8.36 契约韧性：键名归一化 + 强化提示词重试（2026-11-17）**：新端点 `gemini-4-hydrogen` 实测把契约键名写成 leet + 同形替换（`sh0vldD1sc4rd` / `qv4l1tySc0r3` / `st4tvs` / `c0ns3nsvs`），JSON 合法但字段全空 → 整轮被判「无知识要素」，模型本意的 `LOW_DENSITY` 舍弃反而被记成运行时失败。两层修：①`parseModelOutput` 入口做键名折叠归一化（leet `0/1/3/4/5/7` + 同形 `u↔v`、`l↔i` → 与契约键名双向同折；精确命中 → 有界模糊（≥6 容 1、≥12 容 2，最近命中唯一）；匹配不到原样保留，只改键不改值，递归 3 层）；实测线上那份输出 13/13 键正确映射，端到端从「失败」变「模型明确舍弃 LOW_DENSITY」。②`dispatcher.contractRetries`（默认 1，钳制 0~3）：契约未通过时追加「上一次原始输出 + 失败原因 + 逐字符字段名清单（禁止 leet/同形/下划线/中文键名）」重发；结果带 `contractRetries` 供排障。测试 358 绿（DISPATCH-09~12）；0.8.36 已部署 bren9np。
- **0.8.35 对抗性审查整改（2026-11-17）**：双 reviewer（UI + 后端）并行审查抓出 1 blocker + 2 major + 3 minor，全修：①`tip`→`tipAttr` 拼写错（organic-runtime 设置页 100% ReferenceError 崩溃，已上生产 lib）；②`dispatchMargin`/`potentialAutoTuning` 消费侧从全局 config 改读**逐群生效 options**（`detector.getOptions`/`before`），面板调校从此真生效；③`TRIGGER_OPTION_KEYS` 补 `densityMultiplier`/`peakCoolFraction`/`dispatchMargin` 三键 + `potentialAutoTuning`/`triggerMode` 布尔/字符串通道（重启不丢调校与引擎）；④`engineDraft`/`tuneDraft`/`autotuneDraft` 三层草稿防「点模式按钮整页重渲染丢未保存编辑」+「A 群草稿泄漏到 B 群」+「autotune 开关模式往返被吞」；⑤删 `IDS.tuneBurst/tuneQuiet` 死代码；⑥WEBUI-24 补引擎契约双端守卫 token（F1 类拼写回归从此有护栏）。测试 354 绿；0.8.35 已部署 bren9np。
- **0.8.34 引擎参数面板化 + potentialPeak 台账（2026-11-17）**：按用户要求把触发器参数收进自有 Console 组件（不依赖 koishi Schema 面板）。设置页「触发器门限」整段重做为「触发器引擎」：模式三选一（rate/potential/shadow）由 `engineDraft` 草稿持有、点「保存并校准」才随参数一起 `POST /api/tune`（`resolveOptions` 原生接受 `triggerMode`，热生效迁移基线）；参数按模式分组——通用（burst/quiet/minMessages）+ rate（minBurstRate）+ potential（thetaMin/rhoMin/densityMultiplier/peakCoolFraction/dispatchMargin）+ shadow 两组并列附 `potentialAutoTuning` 开关。`tune()` 改为 data-role→服务端键的收集表，隐藏分组一律跳过不覆盖。同步修：①`ShadowSessionRecord` 增 `potentialPeak`（`finalized` 且观测到峰值才写，旧记录形状不变），`dispatchMargin` 从此可离线标定（peakQ/Θ_burst 分布）；②Schema 补 `densityMultiplier`/`peakCoolFraction` 两项声明（此前只有 dispatchMargin，面板改不了但默认值兜底）。双端同源（client/dist + organic-runtime 各一份实现），WEBUI-24 断言改字段 token 级（`field()` 参数化模板不再产字面 data-role）。354 测试绿；0.8.34 已部署 bren9np。
- **0.8.32/0.8.33 线上验证与 b_ρ 修复（2026-11-17）**：0.8.32（11-15 部署，含四增强）跑 3.6 天后第二轮对照（49h→96h、127→511 裁决点）。**θ_min=28 判定有效**：部署后 38 次调度 15 成功（39%，剔除 11 次基础设施失败为 56%）；模型判废 12 次清一色 LOW_DENSITY 8/FRAGMENTED 4、质量分 ≤0.38，成功轮 ≥0.50，判废与成功之间出现干净分界——「调度精确率」从 0.8.30 的 7% 翻到新台阶，新引擎+新门限组合是分离轴。peakCoolFraction 在线生效（BURSTING 期 Θ_cool≈12.8≈峰值×0.5）；`session.potentialPeak` 未落 session 台账字段（ShadowSessionRecord 未扩字段，待补）。**发现两个线上缺陷并修复**：①`b_ρ` 被误套 Q 的 15 分钟半衰期静默衰减，低消息量群里学到值被磨到 ≈3e-7，ρ_eff 恒退化为 rhoMin——ρ 是消息属性，静默期无消息无衰减，已删 `densityBaseline.decay` 并加 POTENTIAL-13 静默回归；②`densityMultiplier`/`peakCoolFraction`/`dispatchMargin` 未进插件 Schema（plugin/index.ts 只有 dispatchMargin），面板无法配置，默认值兜底所以没炸但要补 Schema。**基础设施问题（非引擎）**：11 次 dispatch 失败全是上游 `model_not_found`/`fetch failed`——`miku_codex` 组的 `gemini/gemini-3.8-flash` 与 `gemma-4-31b-it` 渠道断（用户同期报「gemini 走旧渠道」），与引擎判定无关。0.8.33 已部署（含 b_ρ 修复 + 0.8.32 未带的 provider 二值化与 LaTeX 摊平）。 **dispatcher 独立端点（2026-11-17 晚）**：`provider: custom` + `https://long.moyuu.cc/v1` + `gemini-4-hydrogen`（Responses 协议），self-check `baseURLUsed=.../responses`、14.4s 返回 OK；此前官 key 经 ChatLuna 走 free tier 每天 20 次配额、撞满后降级到 `miku_codex` 断链的双重故障解除。
- **0.8.32 dispatcher 面板二值化 + 协议自动探测（2026-11-15）**：①配置面板回到**条件表单**但这次是通的——`provider` 只暴露 `chatluna` / `custom`（`standalone` / `auto` 留在枚举里 `meta.hidden`，否则旧配置过不了 `resolveConfig` 直接加载失败），ChatLuna 分支只渲染 `model: Schema.dynamic('model')`（与 ChatLuna 自身 `defaultModel`、livingmemory `mainModel` 同源，选「无」= 继承平台默认），custom 分支才有 `baseURL` / `apiKey` / `model`；②两条实测约束决定形状并写进 `src/plugin/README.md §3.1`：**ChatLuna 分支的 `Schema.const('chatluna')` 不能 `.required()`**（provider 等于公共默认值时控制台会省略该键，required 让分支塌成空白并把配置存成 `{}`），**分区标题只能挂在第一个 intersect 元素上**（intersect 的 meta 会被复制到每个元素，挂在本身会重复渲染标题）；③`DispatcherConfig.provider` 归一化 `chatluna` / `custom`（旧 `auto` → chatluna 且保留异常回退、`standalone` → custom，统一走 `normalizeDispatcherProvider`），`route` 语义与遥测字段不变；④端点协议新增 `auto`（默认）与 `gemini`：auto 先在 Gemini 端点（host `generativelanguage.googleapis.com` / 路径含 `v1beta`）走原生 `models/<m>:generateContent`，否则 Responses → Chat Completions，只在「端点不接受该协议」（404/405、400 未识别端点）时顺延并缓存首个成功协议；Gemini 用 `x-goog-api-key` 头、`systemInstruction` + `contents[]` + `generationConfig`。测试 342→350（CONFIG-01..07 重写为条件表单契约；新增 PROTOCOL-06..11、DISPATCH-07/08）。面板实测：chatluna 只剩模型下拉、custom 显示三字段、两向切换与保存均正常（本地 Koishi 4.18.11 + plugin-console 5.30.11 复现验证）。
- **shadow 对照与 Θ_min 再标定（2026-11-13，结论已修正）**：拉回 bren9np `observability/shadow-2026-11-1{1,2,3}.jsonl`（49 h／2 群／1860 条／127 裁决点／79 digest）：rate ready 30、potential ready 52（only-potential 37、only-rate 15，agree 75）；14 轮结算 → 14 次调度 → **1 篇词条**（LOW_DENSITY 9 / FRAGMENTED 4，质量分均值 0.25，成功 0.78）。第一版结论「potential 过滤不了误触、建议抬 ρ_min」按裁决时刻采样成立但**口径错误**——用 96 份 `raw/sessions` + 40 份 `discards` 全量回放证明 ρ 与判别无关（A 与 C2 的 ρ@maxQ 完全重叠：1.26 vs 1.39 中位带），分离轴是 Θ 且 20 定低了；详见 **ADR-021**。已把 `thetaMin` 线上改为 **28**（`koishi.yml` 锚点 + `store.json` 两群 cadence 同步，restart 后 `burstThreshold:28`/`coolThreshold:12.32` 已见账）：C2 误触率 63%→11%、A 召回 89%，三天窗口内调度精确率 86%；`minBurstRate` 锚点保持 6 作对照。`potential` 切换继续挂起，新门限下再观察 ≥3 天。顺带修 `scripts/shadow-report.mjs`：`session.delivered` 语义是「结算出会话对象」不是「投递到群」，原「投递条数合计」虚报产出，改标「进入调度的轮次」。
- **0.8.31 势能引擎四增强 + 调度质量门（2026-11-13）**：①密度基线 `b_ρ`——`densityBaseline` 独立 `BaselineEstimator`（冷启动 0），学习闸门与 `b_Q` 三层同构（IDLE 才学 / 突发冻结 / 下行无条件 / 上行滞回 ×1.3+0.5 且样本 < ρ_min×0.85 / 20 样本预热 / 静默衰减）；`ρ_eff = max(rhoMin, densityMultiplier × b_ρ)`（新参数 `trigger.densityMultiplier`，默认 1，0=只用固定下限；ADR-021 证伪「抬 ρ_min 跨群分离」后让下限随本群量级浮动，不证伪单群差异）。②峰值比例冷却 `Θ_cool' = min(max(Θ_cool, peak×peakCoolFraction), Θ_burst×0.99)`（新参数 `trigger.peakCoolFraction` 默认 0.5）：高势能场次残余仍高即确认回落、不被 τ 长尾拖住；封顶保证迟滞带恒成立，`sessionPeakQuality` 在 BURSTING/COOLING 逐条更新、结算后清零、触发消息自身播种。③边界势能折半 `PotentialTracker.applyBoundary(0.5)`：`E` 与 `N` 同乘系数故 ρ 不变，`recent`/`gramCounts` 清空，跨话题术语不再被旧窗口判重复；`noteBoundary → sliceAt` 交付后接线，`lastPotential` 同步刷新（否则冷却闭式解仍用折半前 E）。④调度质量门 `trigger.dispatchMargin`（默认 0=关）：结算后 `peakQ < Θ_burst × margin` 则跳过云端调度并落 `DiscardKind='GATE'` 留证（judge 之前短路，连本地裁判都不调）；**门不做 AIMD 步进**——自家门不构成证据，否则「门越紧→门限越高」自激。⑤AIMD `LOW_DENSITY` 按 `qualityScore` 连续化：`thetaMin += 0.5+2.5×(1-q)` / `minBurstRate += 0.1+0.4×(1-q)`，评分缺失/非法退化固定步进。契约：`PotentialMetrics` +`baselineDensity`/`rhoEff`（必填）、`TriggerVerdicts.potential` 同步、`session.potentialPeak`、`ShadowPotentialSide` 新增字段（旧记录缺省）；遥测 `PotentialVector` 扩为七元组，NEAR_MISS 与 headline 改用 `ρ_eff`（修掉遗留双口径）。测试 334→342（POTENTIAL-13..16、TUNING-11、GATE-06..08）。README 第 2 章「篝火模型」直觉讲解。

- **0.8.30 会话持久化与 7 天有效期（2026-11-11）**：会话表从纯内存改为落盘——`.patchouli/sessions.json` 只存 `sha256(sid)` 与 `{createdAt, expiresAt}`（0600、原子 rename、串行写），构造时同步载入，因此重启不再要求重新输入令牌。有效期 12h→**7 天**（滑动续期，过半续满；续期即落盘，避免重启回退到期时间）；上限 64→256（7 天窗口下多设备/多标签页）；文件写入 `fingerprint = sha256(version + apiToken)`，**令牌轮换即整批作废**；版本不符/指纹不符/解析失败一律按空表处理，过期条目在载入时逐条丢弃。新增 `TokenAuthority.flush()` 供测试与优雅关闭。测试 332→334（AUTH-22 重启后同票据仍有效且文件不含票据原文、AUTH-23 7 天有效期 + 轮换即失效）。
- **0.8.29 全量审计（2026-11-11）**：五区并行只读审计（脱敏卡片 / 触发引擎 / 插件主循环 / 数据层 / Web 与调度器），6 个修复切片并发落地。P0×5：①`mask.ts` 别名二次替换（逐名 split/join 会把已生成假名再改一次，`张三→魂魄妖梦` 遇 `妖梦→铃仙` 时产出不存在的「魂魄铃仙」）→ 单次交替正则 + 按 `[[…]]` 切流；②单字名线索左右不镜像导致「。夜说」「句尾」整类漏判 → 线索集补句读与 EOS；③`card.ts` chipify 在整段 HTML 上替换，`masked:false` 下假名可打穿自身 chip 标记与概念链 → 按标签/实体/双链 token 化；④台账 `close()` 丢弃在途队列（含最后一条 digest）→ 一律排空；⑤bootstrap 采信可伪造的 `x-forwarded-for` → 仅 loopback 对端采信且取最右一跳。P1×8：守卫 fail open（无 `router.use` 时不注册 /api/*）、`storage.load` 与首次 commit 竞争、`media.take` TOCTOU、`used/` 冷却锚 mtime 失效、`ensureFilled` 单飞失效、`invokeRaw` 把词条 schema 强加给主题校准、精简与主题提示词缺 `[[昵称]]` 契约、ready 告警仍称「bot 直发」。P2：回溯环时基混用（逻辑时间 vs 原始 timestamp）、`thetaMin=0` 可楔死 potential、`boundary.reportedAts` 无界、settleDue 异常无隔离、persist 临时名冲突、死导出与死常量清理、62 条用例补登记 test-suite.md。门禁 332/332，决策见 ADR-020。
- **0.8.28 脱敏结构优先（2026-11-11）**：撤掉 0.8.24 引入的「单字非 ASCII 名不进名单」守卫（那会让单字昵称在正文裸奔），改为结构优先——prompt 契约要求正文提到群友写成 `[[昵称]]` 双链，`mask.ts` 对双链内容做字典精确替换（任意长度、单字同样精确，概念双链原样保留），卡片渲染只剥人名双链括号。裸名规则降为兼容层：多字整串替换，单字走「左线索（串首/标点/引号/连词）+ 右线索（说话动词/顿号/句读）」上下文门，宁可漏判也不改写 `深夜`/`十六夜咲夜`。测试 299→301（MASK-12 双链精确替换、LONGIMAGE-09 渲染剥离）。决策见 ADR-019。
- **0.8.27 引擎对照公平化 + 黑盒效率（2026-11-11）**：①AIMD 新增 `TuningTarget='both'`，`trigger.potentialAutoTuning`（默认 false）开启后 `shadow` 同时步进 `minBurstRate` 与 `thetaMin`（同一控制器/时钟/信号，`minDiscussionMessages` 只加一次、衰减只算一次）——此前 shadow 只调 `minBurstRate`，势能侧仅吃时间衰减，比较时天然被让子；②`session` / `dispatch` 记录新增 `triggerMode` 分组键，`evaluateVerdicts` 与 inspector 的 AIMD 重放同步该 target 推导（否则 `AIMD_TUNED.clamped` 会与实际不符）；③报告新增「引擎效率（黑盒口径）」：发起次数 = 主判据 ready 次数（potential 模式看 potential.ready，其余看 rate.ready），有效产出 = 同模式 `dispatch.success`，shadow 期的势能 ready 记为「未接管」不进分子分母；④新鲜度行处理未来时间戳（时钟偏移/回放不再显示负数小时）。测试 298→299（`TUNING-10`：both 双步进且不双倍衰减/双倍消息步进）。
- **0.8.26 判据台账补全（2026-11-11）**：0.8.25 只记 `decision` / `session`，回答不了「真产出多少 / 参数漂移 / 门限定得高低」。新增三类记录：①`dispatch`（调度回执：成功、质量分、丢弃原因、耗时，失败文本截 200 字符）——与 `session` 合起来才是「触发→产出」漏斗；②`config`（参数快照，每进程每群一条 + 每次 AIMD 再记一条）——门限会漂移，跨天比较必须分段；③`digest`（每小时极值：maxQ / maxρ / maxRate / 两侧 ready 消息数 / NEAR_MISS）——标定 Θ_min 与 ρ_min 的分布数据，体积与消息量无关。三张表用 `episodeId` join。`/api/status.observability` 暴露 `{written,failed,lastWriteAt}` 供断流告警；报告脚本新增调度产出、标定分布、参数快照与「最新记录 N 小时前」新鲜度行。测试 298（TELEMETRY-12 扩为 config 唯一性 + 跨小时 digest）。另修测试竞态：异步 append 与 `fs.rm` 抢目录，改 `maxRetries` 重试并在删除前 `close+flush`。
- **协作红线：非测试群只读（2026-11-11）**：AGENTS.md §2 新增红线第 0 条——agent 出站动作（消息 / 相册 / @ / 点赞）只允许发测试群 `836510950`；`966138163` / `635492503` / `854365377` 及机器人新加入的任何群一律只读。起因：为验证 shadow 遥测向生产群连发 10 条探针，既打扰群友又无效（自发消息走 `message_sent`，不进 `on('message')`）。真实数据改用离线回放 / 服务端日志。决策记录见 ADR-018。
- **0.8.25 判据持久化（2026-11-11）**：内存遥测重启即清零，无法支撑「三天后两套判据对照」。新增 `src/telemetry/shadow-ledger.ts`——`<wikiDir>/.patchouli/observability/shadow-YYYY-MM-DD.jsonl` 追加式台账：①`decision` 记录每个裁决点的双判据结论（`rate.ready` / `potential.ready` 与全部阈值、`agree`），只在结论跳变或相位迁移时写一条；②`session` 记录每轮结算的 `messages` / `peakRate` / `delivered` / `reason`，是「各沉淀多少」的唯一口径。两侧取值统一走新增的 `detector.evaluateVerdicts()`（与状态机共用 `burstThreshold` / `evaluateWindowEntries` / `potentialMetricsOf`，`SHADOW-LEDGER-07` 锁死单公式）。分片 8MB 续写、保留 14 天、启动 `sweep`、串行队列、目录懒创建、ENOENT 重建重试一次；落点经 `attachTelemetry(system,{onRecord})` 注入，异常只计 `inspector.errors`。对照报告：`node scripts/shadow-report.mjs [--dir] [--days N] [--channel id] [--json]`。测试 297→298（`SHADOW-LEDGER-01..07` / `TELEMETRY-12`）。
- **0.8.21~0.8.24 卡片版式与脱敏增量（2026-11-11）**：
  - 0.8.21（MASK-07/08/09）：真名名单改 `participants ∪ raw/sessions userName`（权威来源，补齐模型归纳漏掉的人）；ASCII 昵称按词边界命中（`1527` 的 `7` 不动），中文昵称整串替换（`与千聆进一步` 这类紧贴汉字的常态必须命中）；单字符守卫防误伤。
  - 0.8.22：综述正文里只被提到、没进金句/观点矩阵的假名也能包 chip——`renderEntryLongImageHtml` 新增 `knownNames`（假名形态），pipeline 用 `extraNames.map(maskName)` 透传；LONGIMAGE-08 锁定。
  - 0.8.23：章节头重做（左侧 3px 竖强调条 + 20px 等宽馆藏分类号 58% 透明度 + 15.5px/600 章节名 + 向右淡出引导线）；`.sec p:not([class])` 首行缩进 2em；看板娘参数换成用户调定值（bust top -44/w516/op .63，focus 449,326,hem .43；reading bottom -44/w562/op .56，focus 76,452,blur 23,hem .75）。
  - 0.8.24（本轮）：`chipify` 吃掉人名两侧字面空格（修 justify 拉伸缺口，ASCII 邻居补 `&#8202;`）；`.nm` 改 `display:inline` + `padding:1px .3em` 零 margin；支持/质疑改纯图标胶囊（▲绿 `#7ee8b7` / ▼红 `#ff9b8e`，立场色是全卡唯一不随 `--pk-accent-h`/`nameHue` 漂移的语义色）；论据/反驳拆盒中盒改左侧 2px 竖线引文（绿/红与徽标同系）；时间轴加竖向淡出轴线 + 每节点 5px 光点；chip 配色莫兰迪化（40% 饱和防荧光药丸）；眉题改 `#序号 // PATCHOULI KNOWLEDGE` 左对齐书脊式；正文色 `rgba(240,243,250,.96)` + 首节抬层（看板娘高光区可读性）。
- **0.8.20 初始化来源限制（2026-11-10）**：首次初始化只接受 loopback / 私网来源——对端地址与 `x-forwarded-for` 最左跳都必须判为私网（IPv4 10/172.16-31/192.168/169.254、IPv6 ::1/fc00::/7/fe80::/10、`::ffff:` 映射），否则 **423** 并提示改在配置里填 `security.apiToken`；`AUTH-16/17` 覆盖，部署产物实测 publicPeer/viaTunnel 均 blocked、local ok。
- **0.8.19 首次初始化与公开可用性（2026-11-10）**：`security.apiToken` 留空且无落盘密钥时，`/session` 报 `bootstrapRequired`，面板弹「首次初始化」——可留空由服务端生成 32B 随机串或自定义（≥16 字符），密钥只显示一次并写入 `<wikiDir>/.patchouli/api-token.txt`（POSIX 0600），随后自动登录；已初始化后 `/bootstrap` 恒 409。启动日志给出引导提示；`AUTH-11..15` 覆盖生成/弱口令/409/重启恢复/`bootstrapRequired`。
- **0.8.17 令牌体系与前端门禁（2026-11-10）**：①服务端改为**会话制**——`apiToken` 只留服务端，`POST /login` 换 32 字节会话票据（12h、过半滑动续期、上限 64、登出/重启即失效），新增 `GET /session`、`POST /logout`，守卫失败语义由 403 改为 **401**；②前端 `src/web/auth-bootstrap.ts` 页面与 Console 浮窗共用：**打开即弹模态**（无未过期票据时不发业务请求），输入后换会话存 localStorage，401 自动重弹；浏览器不再保存长期令牌；③`AUTH-01..10` 覆盖签发/续期/过期/吊销/上限/守卫。
- **0.8.15 投递契约收紧（2026-11-10）**：`miyako-delivery` 定为生态基础设施，桥接层删除全部降级路径——无服务一律 `NO_DELIVERY_SERVICE`（不再 bot 直发）、无 `broadcast` 一律 `NO_BROADCAST`（不再逐个退化）；`sendViaBot`/`listBots`/`pickSender`/`parseChannelAddress` 等约 100 行连同 `BotHandle` 类型一并删除。
- **0.8.14 派生数据不做兼容（2026-11-10）**：按「只有消息记录值得保」的原则，删掉 `CardSequence` 的旧版全局 `{next,map}` 迁移与「空桶认领」分支——结构不符即当空表、每群重新从 1 数；`/api/status` 也不再为测试替身做缺省兜底（替身补齐 `media`）。`CARDSEQ-07` 随之删除。
- **0.8.13 治理补丁（2026-11-10）**：①投递重试改走 `miyako-delivery.broadcast`（一次 Write-Ahead + 每目标指数退避），仅透传 `retry:{maxAttempts:4,baseDelayMs:3000}`，不自建队列；②**全部管理面 API 加鉴权**（`security.apiToken` 未配置即 403 fail closed；Bearer / x-api-token / `?token` / 登录换 HttpOnly Cookie 四路，页面 `?token=` 引导自动持久化）；③配置合并 `topicDelivery`+`entryDelivery` → `albumDelivery`（词条与主题共用一个相册列表），清掉 `query.enabled/askEnabled/cardImages` 残留键；④素材池遥测进 `/api/status.media`（两侧水位 + `produced/failed/consumed/swept`）。
- **产品决策：周报 → 讨论沉淀（2026-11-10，0.8.10）**：①页眉序号改为**按群独立计数**（`channels[<群号>]` 分桶、每群从 1 开始、同一词条恒同号、旧全局文件自动迁移）；②词条改为**每轮讨论沉淀后立即**投递到选定群相册（`entryDelivery.enabled`，相册复用 `topicDelivery.albums`），知识周报只保留主题、维持按周 cron；②出图收成单一路径 `src/plugin/card-pipeline.ts`（管理面导出与群内投递共用）；③灰度改道 `entryDelivery.redirectChannelId`：非空时所有词条卡片改发该群聊天、不进相册——本次先指向私人测试群 `836510950`，观察一周后清空恢复正常投递；④新增 `ENTRY-DELIVER-01..05`。
- **卡片版式与素材池（2026-11-10，0.8.x）**：①页眉左侧改为**独立自然数序号** `#1/#2/…`（新增 `src/media/card-sequence.ts`：首次渲染分配、同一词条恒同号、`<wikiDir>/.patchouli/card-seq.json` 持久化 `{next,map}`、读写串行，重启接着数），页脚删除品牌与 id，改为一句**一言**；②新增 `src/media/pool.ts`——背景图与一言走固定目录解耦生产/消费（`<mediaDir>/{image,saying}/{pending,used}`）：水位 `lowWater` 触发批量补货、消费按文件名 FIFO、在线读完即删、离线模式消费入 `used/` 并按 `cooldownHours` 环形回收；渲染器不再联网（`fetchBackdrop` 删除，底图以 `data:` URI 传入），取不到素材就出无图 / 无页脚版式；③控制台新增「卡片素材池」分组（离线模式 / 水位 / 批量 / 冷却 / 来源），启动 `prefillMedia()` 不阻塞挂载；④导出画布等于卡片本体——`.sheet` 承接 `border-radius:26px + overflow:hidden`，底图裁在圆角内，修掉「矩形底图 + 圆角卡片」的溢出观感；⑤新增 `MEDIA-01..07` / `CARDSEQ-01..06`，`LONGIMAGE-01` 增补页眉 / 页脚断言与 `saying` 转发回归；⑥`AskService` / 群内短卡 / 编号取件整链路删除，`patchouli.status` 收归 `adminUsers`；⑦素材来源默认改为**匿名公开端点**、可选 `media.apiKey`（secret，默认空，仅作 `key` 参数附加，不落盘不进日志），仓库不再预置任何密钥（此前 0.8.8 的默认 URL 内置过一枚 key，按已泄露处理）；⑧对外暴露面清零：插件只注册 `/patchouli/*`，无任何公开端点，roadmap / DECISIONS（ADR-010 废止）/ 插件 README 同步为「已下线」。
- **Phase 4/7/8 + 技术债增量（2026-11-10）**：
  1. **技术债：dispatcher 表单改扁平 Schema**。`src/plugin/index.ts` 的 `Schema.intersect([公共段, Schema.union([三分支])])` 合并为单个 `Schema.object`：`provider` + 公共段四字段 + standalone 端点四字段**始终存在**，写回不再被分支默认值覆盖（线上两次静默退回 chatluna 的根因）。`protocol` / `responseFormat` 仍 `.hidden()` 作高级覆盖；`baseURL` / `apiKey` **保持可见**——扁平单实例无法按 provider 条件渲染，若一并收起则 standalone 用户在控制台无处填写（`CONFIG-02` 直接断言这两个 `meta.hidden === false`）。`CONFIG-01..05` 按新形状重写，新增 `CONFIG-07`（`provider:'standalone'` 解析 → 二次/三次写回幂等）。
  2. **Phase 4 L0 词汇凝聚**：`src/trigger/boundary.ts`（新增）——TextTiling 风格 5 条/块、Dice 重合度、局部极小 + 落差 + 绝对上限三重判据，输出 `{at, score}`；流式实现为**增量**结构（每条消息一次 tokenize、只留最近 3 块与 3 个落差、`pending` 队列），2000 条实测 54ms，且逐条 `push` 结果与批量 `detectBoundaries` 逐位一致。`detector.noteBoundary(channelId, at, confidence)` 与私有 `sliceAt` 落地：置信度/相位/区间/`lastSettledTime`/单调水位 `lastBoundaryAt` 五重过滤，切点前段以 `partial:true` 交付、**相位不变**、复用 `flushSlice` 的记账语义（`sessionId` / `completedSessions` / `lastSettledTime`），`flushSlice` 原义零改动。
  3. **Phase 7 势能触发器**：`src/trigger/potential.ts`（新增）——`I = C·ν·h`（`h` 按 §7.5.3 改为 `|G|/(L-1)`）、漏桶 `E(t)`（τ=240s）、`N(t)` 与密度 `ρ`、逐发言人同核衰减 `E_u`（`E := ΣE_u` 恒成立）、`N_equiv`、冷却闭式 `potentialCrossingAt`、URL/代码块归一化（PUA 记号做 bigram、另存人类可读文本给 L2 tail）。`BurstQuiescenceDetector` 增 `triggerMode: 'rate'|'potential'|'shadow'`（默认 `rate`，rate 路径经 1040 次差分比较证明与改前逐位一致）、`thetaMin`/`rhoMin`、逐群 Q 基线（`initialRate=0`）、建仓回溯环（10 分钟内 + 400 条上限）、`N_equiv` 结算下限（`|buffer| ≥ 4` 且 `max(|buffer|, ⌊N_equiv⌋) ≥ minDiscussionMessages`）。**冷却门限实现期修正**：`Θ_cool = coolingRatioThreshold × max(thetaMin/burstMultiplier, b_Q)`——按原文 `b_Q·ratio` 在 `b_Q=0` 时给 0，Q 永不精确归零 ⇒ 常驻 BURSTING，实测必挂（详见 ADR-016）。
  4. **Phase 7 主动书记员**：`manualRecording` 锁 + `startManualSession` / `stopManualSession` / `restoreManualSession` / `isManualRecording`；录制期屏蔽一切自动冷却（`BURSTING` 相位锁定），`rearm` 专排「最后消息 + 2h」熔断定时器（不依赖新消息），熔断与 `rec off` 的下限放宽为 `≥ 2` 条。持久化 `src/plugin/scribe.ts`（新增）：`<wikiDir>/.patchouli/scribe/<channelId>.jsonl` 只追加（2000 码点截断、无 `raw`、串行队列）、启动扫描恢复（`≥2` 条恢复、不足 2 条删除、解析失败保留不恢复）、`rec off` / 熔断后清理。指令 `patchouli.rec on|off` + 别名 `自动书记开启/结束`，白名单 `adminUsers`（默认空 = fail closed），只在指令本身回包。
  5. **Phase 8 脱敏与长图**：`src/wiki/mask.ts`（新增）——幻想乡角色池 62 名、`createMasker` 稳定映射（FNV-1a + 线性探测）、伪号 `10`+6 位且不等于任何真实号、`maskPublicView` 覆盖 `participants` / `quotes.speaker` / `proponents` / `opponents` / `@提及` / 5–12 位数字，返回新对象。`src/plugin/card.ts` 追加 `renderEntryLongImageHtml` / `renderEntryLongImagePng`（自包含、零脚本零外链、默认脱敏、`fullPage` 优先、超 `maxHeight` 走视口 + `clip`、任何路径 `page.close()`、无 puppeteer 返回 `null`）。入口：`patchouli.card <id>`（长图 → 720 短卡 → 文本 + `/k/:id` 三级降级）；`src/web/public.ts`（**新增，此前该文件在仓库中根本不存在，ADR-010 记载的公开面一直未实现**）提供 `GET /k/api/entries/:id`、`GET /k/card/:id`（PNG，默认脱敏，无 puppeteer 503）、`GET /k/:id`（自包含页 + 导出长图链接），注册顺序 `api/entries` → `card` → 裸 `/:id`，保留段 `api`/`card` 不回落查库。
  6. **标定（Step 1）**：从 bren9np `<wikiDir>` 拉回 88 份真实会话 + 40 份丢弃轮，按 §7.5.6 重划 A / B1 / C1（仅 `FLOOR`）/ C2（`MODEL`），用 `PotentialTracker` 逐会话回放并扫参，结论与盲区全部写入 **ADR-016**（`Θ_min=20` / `ρ_min=1.2` / `τ=240s` / `burstMultiplier` 保持 2.5）。同一语料再以真实 `BurstQuiescenceDetector` 串流回放：主群 rate 90 突发/117 交付 → potential 52/95（−42%），两个小群召回不变（慢群真实样本 `maxQ=27.3` 被稳定捕获），每轮都正常回到 IDLE。
  7. **验证**：`mise exec -- pnpm build` 零错误；`mise exec -- pnpm test` **265/265 全绿**（存量 192 + 新增 `POTENTIAL-01..09` / `BOUNDARY-01..06` / `JUDGE-01..07` / `GATE-01..05` / `MASK-01..06` / `LONGIMAGE-01..06` / `CONFIG-07` / `AIMD-08` / `TELEMETRY-09..10` / `TUNE-API-03` / `SCRIBE-01..05` / `SCRIBE-STORE-01..10` / `ENTROPY-01..06` / `PUBLIC-CARD-01..05`），全部登记 `tests/test-suite.md`。独立 reviewer 对全量 diff 提了 5 Major + 5 Minor，全部修复并复查（持久化三键往返、书记员交付水位、熔断删档、启动恢复屏障、短卡降级脱敏、shadow AIMD 目标、边界编号语义、伪号撞号、rec 范围校验、势能遥测门限）。
  8. **遗留**：① `'potential'` 模式切换需线上 shadow ≥3 天对照（部署运维，不在本轮）；② ADR-016 记录的两处阈值盲区（冷启动闲聊误触窗口 / 冷启动慢群不触发）属产品决策；③ 本仓库源码中 `patchouli.show` / `.ask` / `.recent` / `.search` / `.tune` 与 `AskService` 的指令入口一直缺失（既有测试只覆盖服务库），roadmap §8.3 的「show/ask 命中升级长图」因此无处可接。
- **0.8.6/0.8.7（2026-11-10）词条长图重设计（CMF / 玻璃化）**：旧模板（暗底 + 9px mono 小节标题 + 五列表格）被判「缺乏设计感」。重写 `renderEntryLongImageHtml`：画布 = 三层环境光（青绿/靛蓝/琥珀）纵向 1320px 无缝平铺 + 低频 `feTurbulence` 噪点（内联 SVG data-URI，仅命名空间，不外链）；面板 = 半透明白 158° 渐变 + `backdrop-filter: blur(26px) saturate(1.45)` + 顶部 1px 高光 + 斜向镜面 sheen + 双层投影（配方取自 aura-music 的 `--glass-fill/blur/hairline/shadow`）；单选暗色均衡模式，不做日夜切换。**人名统一 `.nm` chip**：色相 `FNV-1a(name) % 360`，同名同色、跨词条一致，正文裸写昵称也做最长优先整词包裹。**五列矩阵改为「争点块」**（立场标题 + 支持/质疑 chip 行 + 论据/反驳左栏），720px 下才可读。新增 时间轴（竖轨 + 节点）与 名词注 两个区块。小节改为 `01/02…` 编号 + 12.5px 标题 + 渐隐发丝线。输出改 **JPEG q90**（`renderEntryLongImageJpeg`，与 PNG 共用几何管线）：1440×5130 实测 842 KB，同画质 PNG 2.79 MB。预览页 `docs/preview-cards.html`（3 篇真实词条、已脱敏）。
- **0.8.2（2026-11-10）命令面收敛 + 公开面下线**：只保留 `patchouli.status` / `patchouli.logon` / `patchouli.logoff` 三个子指令（回包「自动书记开始 / 自动书记结束」）；删除 `.rec on|off`、两个中文别名与 `.card`，并去掉 `topicHint` 一整条链路（`detector.startManualSession(channelId)`、`restoreManualSession(channelId, messages, deliveredUpTo?)`、`ScribeMeta` 只剩 `deliveredUpTo`/`updatedAt`）。`src/web/public.ts` 整体删除（`/k/:id`、`/k/api/entries/:id`、`/k/card/:id` 全部下线），长图改走管理面 `GET <base>/api/card/:id`（默认脱敏，无 puppeteer 时 503）。`adminUsers` 去掉 `.hidden()`，控制台插件配置页可直接编辑。词条长图页脚去掉 `/k` 直链，只留词条 id。`lib/` 构建改为先 `pnpm clean`（否则删除的源文件会在 lib 留残留、被打进 tarball）。验证：`tsc` 零错误、`pnpm test` **263/263**；bren9np 实机 `GET /patchouli/api/card/<id>` → 200 `image/png`（1440×3146 / 395 KB，宿主有 puppeteer），`/k/*` 不再是插件路由（落到 Console 的 SPA 兜底）。预览页 `docs/preview-cards.html`（3 篇真实词条、已脱敏）用于人工核对版面。
- **部署（2026-11-10，0.8.1 上线观察）**：Phase 4/7/8 首次上实机，`triggerMode` 设为 **`shadow`**（旧速率判据照常裁决、新势能公式并行只写遥测），行为零变化。流程：本地 `package.json` 0.8.0→0.8.1 → `tsc -b` + `npm pack`（622 KB / 155 文件）→ `local-packages/koishi-plugin-patchouli-knowledge-0.8.1.tgz` → 实例 `package.json` 依赖行、`package-lock.json` 根依赖与 `node_modules/koishi-plugin-patchouli-knowledge` 条目（version/resolved/integrity，sha512 由 tgz 现算）同步 → `tar -xzf --strip-components=1` 解包进 `node_modules`（**不跑 npm install**）→ `koishi.yml` 的 `trigger` 块插入 `triggerMode: shadow` → `flock` 重启。备份 `/root/backups/patchouli-0.8.1-20261110-144859/`（koishi.yml / package.json / package-lock.json / 旧 node_modules 快照）。
  验收：日志 `loader apply plugin patchouli-knowledge` + `知识周报已排程` + `已接入 ctx['miyako-delivery']`；`/patchouli/api/status` 回 `triggerMode=shadow`、`thetaMin=20`、`rhoMin=1.2`、`potential.{burstThreshold:20, coolThreshold:8.8}`、`tuning.parameters.thetaMin`；`/patchouli/api/telemetry` `attached:true` 且 `gate` 带 `quality/density/baselineQuality/coolThreshold` 五元组；`GET /k/<id>` 200、`/k/api/entries/<id>` 200、`/k/card/<id>` 503（宿主未挂 puppeteer，符合设计）；`self-check?probe=1` → `ok:true`、`xzz/gemini-3.8-flash`、`latencyMs≈27900`。
  观察期入口：`/patchouli` 监控页与 `/api/telemetry` 的 `PHASE_CHANGE` / `NEAR_MISS` 载荷已含势能五元组，可与 `rate` 相位迁移逐条对照；切 `potential` 只需把 `trigger.triggerMode` 改成 `potential` 并重启（`Θ_min` 由 AIMD 以 `[10,60]` 限幅自动微调）；`patchouli.rec` 需先在 `adminUsers` 填入管理员 QQ（默认 `[]` = fail closed）。
  运维事实：`newapi.mikumiku.love` 当日出现一次 Cloudflare **524**（源站超时，chat 请求 28~37s），一次直连 `gemini-3.8-flash` 60s 超时；插件 `self-check` 探针 27.9s 成功，`chatluna` 模型列表拉取失败（`ChatLunaError: 获取模型列表失败 (xzz)`）不影响已知模型 id 的调度。

- **运维事件（2026-11-09）**：线上实例被 11-07 19:23 的 market-next 依赖安装退回 `0.7.5` 代码（0.8.0 此前只用 `lib/` + `client/dist/` 文件覆盖部署，实例 `package.json` 一直声明 0.7.5，`npm install` 按声明重抽 tarball 即静默回滚）。恢复＝本地 `tsc -b` + `npm pack` 出真 `0.8.0` 包 → 覆盖 `local-packages`，同步实例 `package.json` 与 `package-lock.json`（依赖行、lock 根依赖、`node_modules` 条目的 version/resolved/integrity）→ 解包进 `node_modules`（**不跑 npm install**）→ `koishi.yml` 补 `dispatcher.provider: chatluna` 与 `topicDelivery.cron: 30 4 * * 1` → 重启。验收：`知识周报已排程: 30 4 * * 1（Asia/Shanghai）`、`已接入 ctx['miyako-delivery']`、`群相册候选 39 个（覆盖 7 个群）`、`/patchouli/api/self-check?probe=1` 返回 `ok`、Console 出现「知识周报 / 接入基座」。备份 `/root/backups/patchouli-restore-20261109-164753/`（含 0.7.5 node_modules 快照）。
- **Phase 19 增量（2026-11-02，0.8.0）**：「新建推送项探测不到相册」与「周报 cron 不可配」两处线上问题。
  1. **相册候选项的真因是通知链，不是探测**：旧实现运行时直接改写 `Config.dict.topicDelivery.dict.albums.inner`，而 Console 的配置表单读 `console.services.packages` 里的 `runtime.schema`，该数据只在 `internal/fork` / `hmr/reload` 时重播 ⇒ 新建相册后**必须重启插件 / 重开页面**才出现在「添加项目」下拉；另外探测范围只有 `channels` 白名单，机器人新进群 + 建相册根本不在探测集合里；缓存路径绑死 `process.cwd()`，自定义 `wikiDir` 时启动候选为空。线上取证：`albums.json` 只覆盖 4 个白名单群（38 条），而机器人实际在 7 个群。
  2. **改法**：`src/plugin/albums.ts`（新增）——`Schema.array(Schema.dynamic('patchouli.album'))` + `ctx.schema.set(...)` 注入（`SchemaService.set` → `internal/schema` → Console 广播）；探测范围＝白名单 ∪ `get_group_list`（上限 40 群）；按群合并旧缓存（本轮为空的群保留旧候选，退群才丢）；`get_qun_album_list` 翻页兼容 `data.attach_info` / `data.has_more`（旧回退分支只看顶层字段，SnowLuma 的实际响应嵌在 `data` 里 ⇒ 只能拿到第一页 10 条）；缓存落 `<wikiDir>/.patchouli/albums.json`，apply 先读、ready 后真探测、此后 15 分钟复探，**并在 `console/connection` 时按 60s 节流补探一次**（打开控制台即可见新相册）；union 首位固定 `''`（Console 用第一个 const 当新行默认值，新行必须默认「不上传相册」）。
  3. **隐藏 Bot 刷屏修复（跨仓）**：`chatluna-sandbox` 注册了一个 `hidden = true` 的 onebot Bot，`internal` 是 Proxy，任何动作都会抛 `SandboxDomainError: NapCat 基线不支持 OneBot action：_get` 并由它自己打 `[E]`——每次相册探测刷 4~6 行，且 `miyako-delivery` 的 `resolveBot` 按 platform 取第一个 Bot 时会**先拿到这个模拟实例**。修法：`miyako-delivery` 0.3.1 在 `resolveBot` / `listGroupAlbums` 跳过 `hidden === true`；patchouli 的 `probeGroupAlbums` / `listBotGroupIds` 同样过滤。实测重启后 3 分钟窗口内 `NapCat 基线不支持` 计数 **0**，探测仍覆盖 7 群 / 39 候选。
  4. **知识周报 cron**：`src/plugin/weekly-schedule.ts`（新增）+ `topicDelivery.cron`（Schema 顺序第一，默认 `30 4 * * 1`）。底层 `scheduleCron` 来自 `ctx['miyako-delivery']`，表达式与时区（固定 `Asia/Shanghai`）由本插件给；段数不足或宿主解析抛错 ⇒ 不注册 + 告警，绝不静默改期。去重键从 ISO 周改为**触发分钟桶**（`Math.floor(firedAt/60_000)`），cron 改成每天 / 每月不会被「本周已跑」误拦；投递 `scope` 同步改为 `patchouli:weekly-album`。
  5. **验证**：`pnpm build` 通过；`pnpm test` **192 项全绿**（新增 ALBUM-01..09、WEEKLY-01..05、CONFIG-06；`miyako-delivery` 0.3.1 为 31 项）。bren9np 实机（`/root/backups/20261102-pre-album-cron/` 备份 → `lib/` 覆盖 → flock 重启）：日志 `知识周报已排程: 30 4 * * 1（Asia/Shanghai）`、`群相册候选 39 个（本轮新探测 39 个 / 覆盖 7 个群）`；Console 配置页「知识周报」首项为 cron 输入框，相册下拉 **40 个选项**（含此前从未探测过的 `106174958 / 奈亚`），新增行默认「不上传相册（留空即跳过）」。cron 走配置实测：yml 写 `cron: 0 12 * * 0` → 重启日志 `已排程: 0 12 * * 0`，删掉后回默认 `30 4 * * 1`（yml 语义 diff 与备份一致）。打开控制台触发补探实测：22:20:29 多出一次探测日志；60 秒内重开页面无额外探测（节流生效）。

- **Phase 18 增量（2026-11-02）**：
  1. **语义切分**：普通 `debate` 词条只做时刻沉淀；`Kind: topic` 是跨天长期聚合，由每日校准作业把未归档词条归入旧主题或新建主题。**不再生成每日 `recall`**，来源词条**不标 superseded、不改写**。
  2. **内核**：`src/wiki/topics.ts` 的 `TopicCurator`；窗口内未分配词条 → 确定性候选分组（已有主题按标签优先挂靠）→ 一次模型写 `主题综述 + 时间轴贡献` → 已有主题沿用 id 追加时间轴，新主题 `<日期>-topic-<hash>`。`## 主题综述` / `## 时间轴` 落 Markdown，`timeline` 持久化进 `store.json` 与 API 详情。
  3. **聚类修正**：首轮把 43 条「明日方舟」串成单主题——改为**完全链接**（新条目必须与簇内每个成员达阈值）+ 去除高频通用词（如「明日方舟」）后才聚类；实机重建得到 3 个主题（乌萨斯主线 / 泰拉世界观遗产 / 跨作品设定），归入 14 条新词条。
  4. **前端**：「回想」页签改为「主题」，词条页排除 `kind:'topic'`，主题页只列 topic；主题详情为 导语 → 主题综述 → **竖向时间轴** → 落点 → 名词注 → 附录；公开页同构。相关线索、名词注、落点、对照表样式保留并统一为无外框发丝线结构。
  5. **配置稳定性**：dispatcher 条件 Schema 会在配置写回时丢失 `provider: standalone`（被 chatluna 默认值覆盖），改为扁平 Schema；线上按用户要求保持 `provider=chatluna`、`model=xzz/gemini-3.8-flash`，协议字段仅作 standalone 后备。
  6. **delivery 可见性**：`koishi-plugin-delivery` 从折叠的 `group:basic` 移到独立 `group:delivery`（标签「投递服务」、默认展开），Console `/plugins` 已可见其 Schema 配置页。
  7. **验证**：`pnpm build` 通过；`pnpm test` **200 项全绿**；线上 `/api/topics` 实跑创建 3 个主题，`/patchouli` 主题页与时间轴截图核对通过。

- **Phase 17 增量（端点协议可插拔化：默认 OpenAI Responses）**
- **Phase 17 增量（LLM 端点协议 Seam，2026-11-02）**：
  1. **问题**：`ModelDispatcher` 把 URL、请求体（`messages` / `max_tokens` / `response_format`）与响应解析（`choices[0].message.content`）硬编码在传输函数里，换协议必须改主链路。
  2. **拆分**：新增 `src/dispatcher/protocols/`：
     - `types.ts`：`ModelProtocol`（`url / build / parse / isFormatRejection`）、`ProtocolId`、`ProtocolFormat`、`ProtocolParseError`；
     - `responses.ts`：默认协议，`POST {baseURL}/responses`，system → `instructions`、其余 → `input[]`，`max_output_tokens`，结构化输出走 `text.format`；**SSE 流式**（`stream:true`，累加 `response.output_text.delta`，从 `response.completed` 取 usage/完整 output，网关返回 JSON 时自动回退），`prompt_cache_key='patchouli-knowledge'` 稳定缓存路由，解析 `usage.input_tokens_details.cached_tokens` 并打 debug 命中日志；
     - `chat-completions.ts`：旧协议保留为兼容选项（`messages` + `max_tokens` + `response_format`）；
     - `index.ts`：注册表 `MODEL_PROTOCOLS`、`resolveProtocol`（未知 id 回退 `responses`）、`normalizeBaseURL`（同时剥离 `/responses` 与 `/chat/completions`）、`protocolUrl`。
  3. **传输层**：`dispatcher.ts` 只负责 fetch、超时、取消、重试与 400 格式降级；请求体/解析全部委托协议。`protocolId` 成为公开只读字段，`chatUrl` 保留为「当前协议实际端点」的兼容字段。
  4. **配置**：`DispatcherConfig.protocol?: 'responses' | 'chat-completions'`，默认 `responses`；Standalone 表单新增选择项，`responseFormat` 语义改为「输出格式」，由协议映射到各自字段。
  5. **ChatLuna**：不经过协议层（由 ChatLuna 适配器负责）。启动时打印 `dispatcher.protocol 仅对 standalone 生效`；`provider=chatluna` 且服务未就绪时打印明确告警。`/api/self-check` 新增 `protocol` 字段（ChatLuna 回 `chatluna-adapter`）。
  6. **实机部署（bren9np，2026-11-02 11:28–11:38）**：
     - 备份：`/root/backups/20261102-pre-recall/`（`koishi.yml`、`package.json`、旧 tgz、旧 `node_modules/koishi-plugin-patchouli-knowledge`）。
     - patchouli `0.2.2` 覆盖实例；`koishi.yml` 切到 `dispatcher.provider=standalone` + `protocol=responses` + `model=gemini-3.8-flash`（newapi xzz 凭据），新增 `recall` / `recallDelivery` / `query`。
     - `koishi-plugin-delivery`（包名，配置键 `delivery:patch01`）安装并加载；日志确认 `已接入 ctx.delivery`。
     - 启动自检 `?probe=1`：`protocol=responses`、`ok`、约 3.6–5.1s；公开页（当时的前缀）200、`superseded` 404；该面已于 2026-11-10 删除。
     - 手动触发 `POST /patchouli/api/recall`：966138163 归并 **3** 篇常青词条、**12** 篇源词条标 `superseded`（塔露拉强度 / 乌萨斯篇收尾 / 雷德结局三簇）；854365377 生成回想、无归并。`index.md` 旧行已移除，`log.md` 有归并流水。
     - 实机发现并修复：流式读取超过 60s 时 abort 被误分类为「响应不可解析」，导致 966 首次调度失败；改为透传传输错误、默认超时提到 120s，并新增 `PROTOCOL-05` 回归。
  7. **阅读区视觉重整（0.4.1 / 0.4.2）**：相关线索改为无外框分隔行（序号 + 标题/摘要 + 箭头，悬停浅绿），附录改为固定列宽对照表（# / 立场 / 支持 / 质疑 / 论据 / 反驳）+ 竖线摘句，名词注改为两列网格，落点去掉卡片、内联昵称放大到 0.95em；回想列表改用琥珀色 scroll-text 图标，与词条 spore 图标区分。双端同步并由 `WEBUI-23` 锁定。
  8. **验证**：`pnpm build` 通过；`pnpm test` **198 项全绿**。`DISPATCH-04` 断言默认请求 `/responses`、`text.format`、`max_output_tokens`、`instructions`/`input`，并保留 chat-completions 分支断言；新增 `PROTOCOL-01..05`（未知协议回退 / SSE 增量 / 缺 output 回退 / 流式失败 / 超时分类）与 `API-RECALL-01`。另用本地 HTTP SSE 假端点跑通真实 `fetch` 冒烟：请求 `stream:true`、`prompt_cache_key` 正确，增量拼出完整 JSON，`cached_tokens=80` 进日志。其余测试的 mock 响应统一改为 Responses 形状。

- **Phase 16 增量（roadmap Phase 5 / 6 落地，2026-11-02）**：
  1. **每日「帕秋莉的回想」（Phase 5）**：
     - 内核 `src/wiki/recall.ts`：最近 24h 新词条 + 30 天未收敛上下文 → 标签 Jaccard / 标题共享词确定性聚类 → 一次模型调用同时产出 `recall` 与簇内 `merges`；越界 merge 逐条丢弃，模型失败零写入。
     - 词条契约扩展：`kind: 'debate' | 'recall'`、多源 `sources`、`narrative`、`related`、`status: 'superseded'`；`WikiEngine.markSuperseded` 改写正文并移除索引行 / 追加归并流水；单源旧格式 `Source:` 保持兼容。
     - 调度 `src/plugin/recall-scheduler.ts`：本地时区每日 04:00 按群各自成篇；日切水位 `<wikiDir>/.patchouli/recall-state.json`，重启补跑、成功封盘、`model-failed` 30 分钟退避；`runNow(force)` 供 `patchouli.recall`。
     - 提示词 `RECALL_SYSTEM_PROMPT`（闭馆后翻阅残页的第一人称语体）；`ModelDispatcher.invokeRaw` 复用 chatluna/standalone 双轨。
  2. **`koishi-plugin-notifier` 运行时（基础设施）**：从零实现 `DeliveryService`（**服务名 `ctx['miyako-delivery']`**）、JSON Write-Ahead 去重库（`pending` 视为已发）、错误二分与指数退避、多目标独立 Outcome、`gateDailySlot` 日切水位、`quietHours`、`forceSilent`、album 目标（`get_qun_album_list` 反查 + `upload_image_to_qun_album` 逐张 `base64://`）。18 项单测。
     - **关键事实**：目标宿主已装 `@koishijs/plugin-notifier`，其 `NotifierService` 占用 `ctx.notifier`（Console 通知中心）。因此投递服务改用独立命名空间；包名 / 插件名 / 服务名现统一为 `miyako-delivery`，patchouli 只读 `ctx['miyako-delivery']`。
  3. **查询面（Phase 6）**：
     - `src/wiki/public-view.ts` + `src/web/public.ts`：曾注册两条公开只读路由（默认关闭全库枚举），只出脱敏 `PublicWikiView`，`superseded` 对外不存在；两文件已于 2026-11-10 随之删除。
     - `src/plugin/ask.ts`：检索前置、零幻觉；0/1/多命中 → miss/hit/choices；选择态 TTL 5 分钟、仅持态者发纯数字才消费；3 秒 / 8 次每分钟频控。
     - `src/plugin/card.ts`：宿主 `ctx.puppeteer` 渲染 720px 自包含卡片；无服务返回 `null`。`src/plugin/delivery.ts`：优先 `ctx['miyako-delivery']`，缺省频道降级 `bot.sendMessage`，相册结构化失败。
     - 指令：当时的 `patchouli.ask` / `recall` 与列表直链；这些入口与公开面已于 2026-11-10 一并删除。
     - 相册：`recallDelivery.albumGroupId/albumId` 非空时每日回想卡片上传；无 puppeteer 告警跳过。
  4. **验证**：patchouli `pnpm build` 零错误、`pnpm test` **176 项全绿**（新增 RECALL-01..07、RECALL-SCHED-01..05、public-view/ask/card-delivery 共 40 项）；notifier `pnpm build` + `pnpm test` 18 项全绿。额外冒烟：真实 `Koishi App` 启动 → `apply` 注册全部 7 个子指令；`system.runRecall` → 回想词条 → `AskService` 选择态 → `/k/:id` HTML（不含群号）→ 卡片 HTML（无脚本）。
  5. **未做 / 下一步**：① 未部署到 bren9np（需确认后再覆盖 `local-packages` 与 `koishi.yml`）；② Phase 4 话题边界仍为预案；③ WebUI 归约治理看板未实施；④ 合并转发（OneBot 节点式）未实施，按用户要求以卡片图为主。

- **Phase 15 增量（丢弃留证 + 首日归因：群聊无料 ≠ 管线损坏）**：
  1. **线上首日事实（bren9np，`/api/telemetry` + journal + `analytics.message` + OneBot `get_group_msg_history` 四源交叉）**：
     - 消息是真的在流：10-26 收 3604 条、10-27 收 3131 条（23:02 小号被冻结，23 时只剩 19 条、其后 0 条到次日 12 时）、10-28 12:30 解冻后恢复（12 时 27 → 13 时 45 → 14 时 218 → 15 时 244 条）。
     - 触发链路也是通的：10-26 七次结算（4 成词条，质量分 0.66/0.68/0.68/0.68）、10-27 八次结算 + 两次缓冲不足、10-28 一次（15:43，104 条 / 峰值 26 条每分）。
     - 零沉淀的直接原因是**判据**而非管线：10-27 的 8 次（26/26/73/34/61/62/70/23/45 条）与 10-28 的 1 次（104 条）全部被模型判 `LOW_DENSITY` / `FRAGMENTED`（质量分 0.15~0.28），零成词条。
     - 唯一可取证的那一轮（10-28 15:43，用 OneBot 历史重建 15:20–15:36 共 119 条）：**15 位发言人、97 条文本平均 7.9 字、19 条纯图**，主题是主播声线 / asmr 起哄、机器人权限摸索、「复活吧我的爱人」式复读、一张网易云电台链接 —— 判定正确，不是误杀。
  2. **两个真缺陷（与判据无关，都会让「有没有料」无法回答）**：
     - **调度模型路由可整体消失**：`chatluna` 的 `xzz` 平台指向 `https://newapi.mikumiku.love/v1`（Cloudflare 后），mihomo 出口节点连不上该域；17:15 重启后 `pullModels` 拉不到列表 → `xzz/gemini-3.8-flash` 不可解析 → `self-check?probe=1` 30s 超时失败。`xzz` 是 `pullModels` 发现型（`additionalModels` 只有 `gemini-3-flash-preview`），发现失败即整条模型路由不可用。修法：mixin 加 `DOMAIN-SUFFIX,mikumiku.love,DIRECT`（重生成 runtime.yaml + 重启 mihomo），实测代理出口 401→2.4s、probe `ok` 9.9s。**直连 IPv4 可用（4s），IPv6 到 CF 不可用（8s 超时），与 [[Koishi ChatLuna 主模型迁到同机 new-api]] 记录的同一条路径一致。**
     - **进程每天重启几十次，而检测器状态全在内存**：10-28 一天 75 个不同 PID（08–11 时 43 次，12 时后 12 次），10-27 18 次。baseline / 窗口 / buffer / 相位 / 平息定时器 / 遥测环形缓冲全部随进程消失 —— 进行中的一轮讨论直接被截断，`/api/telemetry` 的 `traces` 在重启后恒为 0（17:15 那次重启正好抹掉 15:43 那轮的完整追踪）。已持久化的只有 AIMD 两个门限（`CadenceStateSnapshot`）。
  3. **新增丢弃轮次留证（`src/wiki/discard-dump.ts`）**：被判不沉淀的整轮消息不再只留一行日志。落 `<wikiDir>/.patchouli/discards/<YYYY-MM-DD>-<sessionId>.json`（与 `raw/sessions` 同构 + `verdict`），`kind` 三态严格区分 `MODEL`（模型判噪声）/ `FLOOR`（未调模型，缓冲 < `minDiscussionMessages`）/ `FAILURE`（运行时失败，带 `failureReason`，绝不伪造成噪声归因），默认保留 40 份按 mtime 轮转。`layout.ts` 增 `DISCARDS_DIR_NAME` / `WikiLayout.discardsDir`（目录懒创建，不随骨架预建）；`DetectorDiscardInfo` 补 `startTime` / `endTime` / `messages`，否则缓冲不足丢弃永远无法复核是否误杀。
  4. **测试**：新增 `tests/discard-dump.test.mjs`（DISCARD-DUMP-01..09，含「缓冲不足不调模型」「调度失败不伪造归因」「字节预算至少保留一份」「开关关闭零写入」四条语义断言），全套 **128** 项全绿，`pnpm build` 通过；`src/wiki/README.md` 补 §3.3 / §4.5 / §5 / §6、`tests/test-suite.md` 补用例表与检查清单第 9 条。
  5. **上线**：`lib/` 覆盖远端实例（先备份旧 lib）+ `flock` 串行重启 `koishi.service`；远端 `.patchouli/discards/` 已由新代码自动创建，`self-check?probe=1` 恢复 `ok`。**下一步观察**：留证积累后逐份对照，才能把「判定正确率」从 1 个样本变成可统计的分布。
  6. **空间与开关**：留证是唯一会落盘的观测产物，三重硬上限 + 单一开关。份数 `DISCARD_DUMP_LIMIT=40`、目录字节 `DISCARD_DUMP_MAX_BYTES=8 MiB`（按 size 从最新往旧累计，**至少保留最新一份**，绝不删空）、单条内容 `DISCARD_MESSAGE_MAX_CHARS=2000`（按码点截断，代理对安全）。开关是 `observability.discardDumps`（Schema 默认 `false`，普通用户不需要排障证据）：关闭时 `recordDiscard` 首行短路，**零写入、零目录**（`ensureWikiLayout` 不再预建 `discards/`，改由首次写入懒创建）。内存侧的遥测不在开关内——它驱动监控页且本就有硬上限：全局 trace 300 / 每群 trace 50 / 每群账本 1024 事件 / 每群流量 60 桶 / 每群最新消息 1 条 / 媒体登记 256 项，`dispose()` 全清。
  7. **未做（判断留待用户）**：判据本身是否放宽。当前提示词鼓励「诚实舍弃」，而该群高频时段是梗图与短句（平均 7.9 字），天然产出不了「观点碰撞矩阵」；要不要为这类群改沉淀目标（群梗 / 黑话 / 资源链接）是产品决策，不是 bug 修复。
- **「窗口边缘撕裂」归因收口：不是本项目的渲染 bug，是 Windows DWM / MPO 与 Chromium 合成层的冲突**：
  1. **判别链（逐层排除）**：① 截图（强制重新光栅）拍不到；② Xbox Game Bar 录屏（抓 DWM 合成后的 framebuffer）也拍不到 ⇒ 缺陷不在帧内容里；③ 关掉 Chrome「使用图形加速」后撕裂基本消失、Edge 症状减轻但不消失 ⇒ 落在呈现层；④ `chrome://version` 取证：Chrome 156.0.8078.47 + Windows 11 26H2（build 29000.9711），命令行无 `--disable-gpu-vsync` / `--disable-frame-rate-limit`；⑤ 页面侧取证：`.ptx-window` 到 `<html>` 的祖先链 `transform / filter / backdrop-filter / will-change / contain` 全为空，`dpr = 1.25`，窗口行内几何落在整设备像素（510.4 / 148 → 638 / 185）。
  2. **结论**：Windows 11 24H2 之后的 DWM 多平面叠加（MPO）与 Chromium 合成层在「拖动 promoted 层」时出帧不对齐，社区已知（24H2 起大规模报 Chromium 系应用撕裂 / 局部冻结 / 拖影）。CSS 侧无论如何都改不掉，本仓库不再为此改动样式。
  3. **系统侧修法**：25H2+（含 26H2）在 `HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers` 建 DWORD `DisableOverlays = 1` 并删掉旧键；24H2 及更早用 `HKLM\SOFTWARE\Microsoft\Windows\Dwm` 的 `OverlayMinFPS = 0`（或 `OverlayTestMode = 5`）。改完重启 DWM / 重启系统。浏览器侧保底：关图形加速或换浏览器。
  4. **已落地的代码改进仍然保留**（它们是正确性收益，与本次归因无关）：`.ptx-window` 只管几何与 `translate3d`、圆角 / 边框 / 投影 / `overflow` 下沉到 `.ptx-shell`；拖拽纯合成层平移 + 落点同帧提交 + 手势类延后一帧摘除；`snapPx` 设备像素对齐；`offsetLeft`（取整）改读 `getComputedStyle` 使用值（保留分数像素）；主题原语提到 `state` 之前（修掉 var 提升导致的整页停摆）。
- **拖拽撕裂真因定案（横向拖动最明显、日夜皆有只是暗色不明显）+ 运行时初始化崩溃修复**：
  1. **真因不是样式，是拖拽的写入路径**：旧版 `pointermove` → `schedulePlace(left, top)` → `placeFrame` 每帧写行内 `left / top`，等于每帧让 820×560 的整窗（近白渐变底 + 1px 发丝线边框 + 双层投影 + 全部卡片文本）重新布局并重新光栅化。125% / 150% 缩放下 1 CSS px = 1.25 / 1.5 设备 px，每写一次就把整窗的像素相位推 1.25 / 1.5 设备 px，竖边那条 1px 发丝线与全部字形逐帧重算抗锯齿，边缘在「1 行实线 / 两行各半」之间来回跳，观感就是未开垂直同步的撕裂。横向拖动最刺眼：竖边是唯一被整体搬运且相位敏感的 1px 线；纵向拖动时上下边沿落在投影的柔和斜坡里，同样的抖动看不出来 —— 历次把问题归到边框色 / 内层圆角 / 投影 / SVG 图层上都没修好，正是因为它们都不在这条路径上。
  2. **修法（`client/dist/index.js` + `src/web/organic-runtime.ts` 双端同源）**：拖拽是纯平移 → 起手帧把整窗钉进独立合成层（`.is-dragging` 上 `will-change: transform` + 行内 `translate3d(0,0,0)`），此后每帧只写 `translate3d(dx, dy, 0)`，零布局零重绘；落点在同一帧写 `left / top` 并把 transform 归零，**手势类延后一帧再摘**（否则浏览器会把刚清掉的 translate3d 当过渡起点，在落点处长出一次「回弹」补间）。缩放仍走 `left / top / width / height`：尺寸变化本来就要重新光栅，提升合成层只会多付一次全幅重光栅。
  3. **设备像素对齐**：新增 `snapPx(v) = round(v · dpr) / dpr`，`placeFrame` / `applyGeometry` / `applyDrag` 全走它 —— 1.25 / 1.5 缩放下边框只有一种像素形态，合成层位移永远是整设备像素，不会被合成器双线性重采样而发虚。
  4. **顺带修掉一个会让整页停摆的回归**：`organic-runtime.ts` 的 `state` 首个字段就调用 `detectHostDark()`，而 `DARK_TOKENS` / `LIGHT_TOKENS` / `THEME_KEY` 是 `var` 声明且排在 `state` 之后 —— var 提升让数组此刻是 `undefined`，`tokenTheme` 读 `.length` 抛 `TypeError`，独立页 `/patchouli` 与 Console 内嵌组件的整个运行时在初始化那一行停摆（视窗空、主题不生效、手势全失效）。三条原语已提到 `state` 之前，与 `VIEW_KEY` 遵循同一条规则。
  5. **验证**：新增 `WEBUI-21`（双端同源断言：拖拽帧只写 `translate3d` 且不碰 `style.left/top`、`is-dragging` 提升而 `is-resizing` 不提升、手势态零材质重写、`snapPx` 存在、主题令牌先于 `state` 的 `detectHostDark()` 调用）；`mise exec -- pnpm test` **119** 项全绿，`pnpm build` 通过。真机无头 Chromium（DPR 1.25、暗宿主 + 日间模式）实测：拖动中 `left/top` 恒定 `1204px`、`transform` 逐帧递增，抬手后 `left = 1214.4px`、`getBoundingClientRect().left` 与之逐位相同、`transform` 为空、`is-dragging` 于下一帧摘除且无回弹；独立页同结果（504px → 552px）。产物已覆盖远端实例并重启 `koishi.service`（console 200、插件页 200、零 patchouli 报错）。
- **窗口边缘撕裂根治 + 单版心排布 + 宿主深色优先（本机截图取证）**：
  1. **真因（用户截图 `local://pasted-image-8dfa80e3e8aefaf1.png`）**：窗口右上角与右边缘外侧漂浮着几根绿色弧线——那是 `.ptx-field` 等势线的 `<path>`（坐标从 -200 画到 1100，超出 `viewBox 0 0 900 560`）叠加 GPU `transform` 持续动画后在合成层里溢出到窗口外的大底，并在边框处被硬裁切断成错位发丝线；`.ptx-film` 的 `feTurbulence` 全屏滤镜是每帧重光栅的第二来源。
  2. **治理（彻底删除，不留降级路径）**：`organic-runtime.ts` / `client/dist/index.js` 删除 `<svg class="ptx-film">` 与 `<svg class="ptx-field">` 全部标记；`organic.ts` 删除 `EQUIPOTENTIAL_PATHS` / `FieldLayerSeed` / `EQUIPOTENTIAL_LAYERS` / `organicFieldLayers` 与 `OrganicIds.film / field`；`organic-style.ts` 删除 `.ptx-film` / `.ptx-field` / `.ptx-field-layer`、`@keyframes ptxFieldDrift` / `ptxFieldFlow`、夜间 `.is-dark` 透明度覆盖与 `prefers-reduced-motion` 的场线静止规则。窗面从此只有实体冷炭灰/瓷白底色 + `1px solid var(--hairline-strong)` 干净封闭。（`.ptx-field-row` 是监控页的表单行，与被删图层无关，保留。）
  3. **单版心（820px）**：`960px / 720px / 82ch` 三档各自居中是左缘参差的根因。统一为 `.ptx-vhead`（`margin: 0 auto 12px`）、`.ptx-strip`（`0 auto 10px`）、`.ptx-settings-page`（`0 auto`），与 `.ptx-spores / .ptx-panel / .ptx-message-preview / .ptx-tiles / .ptx-tune / .ptx-meta / .ptx-sec / .ptx-editor / .ptx-dormant` 共用 `max-width: 820px; width: 100%; margin-inline: auto`；`.ptx-settings-row` 与编辑器 100% 满铺。另加兜底 `.ptx-viewport > *`（正文标题行 / 标签行 / 操作条 / 发言人行及未来新增阶段块）保证所有直接子块左缘永远同一条线。
  4. **宿主深色优先**：`detectHostDark()` 的 class 语义令牌扩为 `dark / theme-dark / is-dark / dark-theme`（浅色对称），显式声明优先于 body 亮度；新增唯一裁决点 `desiredTheme()` = 本会话手动选择 > 宿主深色 > 持久化偏好 > 浅色——控制台深底下残留的旧 `patchouli-theme = light` 不再把窗口锁成白板，日 / 月按钮仍可在本会话内覆盖。
  5. **验证**：`mise exec -- pnpm build` 通过；`mise exec -- pnpm test` 118 项全绿。
- **Phase 14 增量（LLMWiki 阅读器 UI 收敛）**：
  1. **底栏双槽位单向滑入（`src/web/organic-runtime.ts` / `organic-style.ts`）**：彻底删除外层长轨道 `.ptx-ticker-track` 与 `TICKER_ROW` 累加位移，`.ptx-ticker` 自身即唯一裁切矩形（`position: relative` / 28px / `overflow: hidden` / 上下 2px 羽化遮罩），`.ptx-trow` 绝对定位在同一槽位。静态时容器内恒有一个 `.is-active` 行；步进时新节点以 `.is-entering`（下方 `translateY(100%)`）追加、强制读一次几何后于 `requestAnimationFrame` 内改判 `.is-active` 并把旧节点转 `.is-leaving`（`translateY(-100%)`），400ms 后旧节点 `remove()`。`stepTicker` 起步先清理被吞帧残留的非激活节点（后台标签页暂停 rAF 时自愈），离场节点立即 `tabindex=-1`，若持有焦点则在移除时把焦点交给新激活行——首尾循环不再反向回滚，Tab 焦点永不落进幽灵节点。
  2. **群聊范围记忆（`patchouli-channel-scope`）**：`readStoredChannel()` 容错读到 `all`；`pickChannel` 落库，`loadChannels` 发现记忆中的群已不存在时回落「全部」并同步纠正记忆后再重拉词条（`return loadEntries()`），避免用失效范围请求空列表。
  3. **设置页「索引视图」配置项**：设置页新增 `索引视图` 分区，复用同一枚 `renderViewToggle()` 胶囊（`data-act="view-mode"` + `aria-pressed`），与索引标题行右端切换块双向绑定同一份 `patchouli-view-mode` 状态。
  4. **页签收敛**：`TAB_SPECS`（页面 / 内嵌组件）与 `STAGES`（Console 客户端）移除 `matrix` / `quotes`，侧栏只剩 `entries` / `metrics` 两个核心页签，齿轮设置页平级；`render` 的两个独立阶段分支与 `enterStage` 的 `ensureDetail` 分支一并删除，词条详情页 `panoramaHtml` 仍完整展示「观点碰撞矩阵」与「原始引用」。
  5. **双端同步与测试**：`src/web/*` 与 `client/dist/index.js` 逐条对齐（样式同样改写到 `#patchouli-organic-root` 前缀）；`tests/webui.test.mjs` 页签数量断言 4 → 2，新增 `WEBUI-20` 覆盖四项契约；全套 **111** 项单测 100% 绿灯，`mise exec -- pnpm build` 通过。
- **富消息合并转发 1200 误报治理**：
  1. **真因**：NapCat 对纯数字 forward id 仅走 5000 条 FIFO 内存表，消息被冲掉或内层转发时恒回 1200；原代码在 `get_forward_msg` 抛错时未区分业务常态与系统故障，全量冒泡至 `safeResolve` 打印 `[W]` 告警日志。
  2. **修复**：`normalizeForward` 引入 `isUnavailableMessageError` 判定分流；`retcode 1200` 时**零 warning 日志**，静默降级为 `[合并转发不可用]`；仅在发生网络断连、超时等真故障时告警并标记 `[合并转发]（展开失败）`。新增测试 `FORWARD-UNAVAILABLE` / `FORWARD-FAILURE`，全套 113 项单测全绿。
- **Phase 13 增量（可观测性 AOP）**：
  1. **契约与缓冲（`src/telemetry/types.ts` / `ring-buffer.ts`）**：新增 `TelemetryTrace / ChannelTelemetrySnapshot / GateStatus / BaselineLedgerSnapshot / MomentumMetrics / TelemetrySnapshot` 全套契约；`RingBuffer<T>` 定容 FIFO（默认 300，`push / toArray / size / clear`，非法容量抛 `RangeError`）。全局时间基准固定为**触发器逻辑时间**（最后一条被观测消息的逻辑时刻），只有 `durationMs` / `generatedAt` 用墙钟——离线仿真与真实运行同口径。
  2. **账本与动量（`ledger.ts`）**：`BaselineLedger` 以有界环形缓冲记录 1 小时窗口 `(since, now]` 内的 `decayDelta / downwardDelta / upwardDelta / acceptedDown / acceptedUp / rejectedHysteresis / rejectedPrewarm`（拒绝归因只在「消息真的推进状态机」且前后均 `IDLE` 时判定：学习闸门冻结 → `prewarm`，上行滞回 → `hysteresis`）；`MomentumTracker` 累积 $\Delta r = r_t - r_{t-1}$，导出 `velocity / netMomentum / avgGain / avgLoss / rsi`（Wilder 14 步，样本不足返回 `null`，零变化返回中性 50，分母恒加 $\epsilon$，输出永不为 NaN / Infinity）。
  3. **AOP 检查器（`inspector.ts`）**：`PatchouliInspector` 以**实例级**原地替换织入 `detector.onMessage`（闸门向量 / 动量 / 账本 / NEAR_MISS + 3 分钟逻辑时间频控 / 相位变迁）、`startBurst` / `enterCooling`（`PHASE_CHANGE` / `COOLING_REARM`：延长倍率与剩余秒数）、`finalize` + `invokeHandler`（`SESSION_FINALIZED` / `SESSION_DISCARDED`，并给 `DiscussionSession` 贴 `WeakMap` traceId）、`dispatcher.dispatch`（`DISPATCH_RESULT`：耗时 / 质量分 / 丢弃归因）、`applyAimdTuning`（`AIMD_TUNED`：前后值 / 命中分支 / `clamped`——以同一纯函数 `updateParameters` 用完全重建的入参重放，`clamped` 与主流程逐位一致）、`baseline.record / decay`（精确增量）。`dispose()` 逆序还原：原型方法一律 `delete` 自有属性，`hasOwnProperty` 与原型同一性完全回到挂载前；所有观测包在 `try/catch`，异常只累加 `errors`，绝不影响主流程。
  4. **接线**：`PatchouliKnowledgeSystem` 构造即 `this.inspector = attachTelemetry(this)`，`dispose()` 先还原补丁再销毁被织入对象；`registerWebUi` 暴露 `GET <base>/api/telemetry`（未挂载 / 测试替身回 `createEmptyTelemetrySnapshot()` 基础空结构）；`trigger/detector.ts` 导出 `burstThreshold()`，让遥测的 NEAR_MISS 与 PHASE_CHANGE 瞬态向量复用同一判据（不另立第二套门限公式）。
  5. **测试**：新增 `tests/telemetry.test.mjs`（TELEMETRY-01..08：环形缓冲 FIFO、动量与 RSI 除零安全、账本聚合与窗口裁剪、生命周期端到端事件链连续、NEAR_MISS 频控、补丁 100% 还原、挂载语法糖与自定义阈值、`/api/telemetry` 双宿主契约），全套 **109** 项单测 100% 绿灯，`mise exec -- pnpm build` 零警告。
- **Phase 11 增量（触发感知维三层正交加固）**：
  1. **真实时间差（Δt）静默基线衰减 (Time-Aware EWMA)**：针对长静默（如 22:00~01:27 深夜无消息）导致历史高基线冻结、次日/深夜讨论漏检的缺陷，引入指数衰减 `decay(channelId, MIN_BASELINE_FLOOR, exp(-silentMs / BASELINE_DECAY_HALF_LIFE_MS))`。消息到达且距离上次基线更新超过 `windowSizeSeconds`（60s）时，先将基线向 `MIN_BASELINE_FLOOR = 1.0` 衰减（半衰期 `BASELINE_DECAY_HALF_LIFE_MS = 15min`），跨夜或数小时静默后基线自然回落到底噪，彻底消除高位初值残留。
  2. **绝对爆发速率天花板 (Absolute Burst Ceiling)**：`burstThreshold` 新增 `options.minBurstRate * DEFAULT_MAX_BURST_CEILING_RATIO (1.8)` 上界封顶（默认 `minBurstRate=6` 时天花板 `10.8 条/分`）。即使历史基线异常偏高，只要客观讨论速率突破 10.8 条/分（多人高熵讨论），强制判定进入 `BURSTING`，杜绝 20+/m 这类脱离物理常理的虚高门限。
  3. **IDLE 阶段双向非对称学习闸门**：
     - **下行无条件收敛**：当 `rate <= baselineRate` 时无条件更新 EWMA（`alphaScale = 1.0`），确保高位基线在遭遇低速闲聊流时顺畅回落，根除滞回死锁。
     - **上行严苛滞回与预热冻结**：当 `rate > baselineRate` 时，必须同时满足 `rate <= baselineRate * 1.3 + 0.5`（限制单步爬坡斜率）且 `rate < options.minBurstRate * 0.85`（接近爆发门限 85% 即冻结上行，基线不再跟涨抬门限）。
     - **连击采样抑制**：上行学习时将平滑系数按消息到达间隔折算 `alphaScale = min(1.0, dtMs / 15_000)`，防止 1 分钟内密集消息连击刷高基线。
  4. **测试与回归**：新增 `tests/trigger-decay-ceiling.test.mjs`，包含 `DECAY-A`（966138163 慢热重放与 3 小时静默衰减，在 01:28 正常触发突发）与 `DECAY-B`（4.5 高基线喂 3.0/m 流正常向下收敛），全套 101 项单测 100% 绿灯。
- **Phase 10 增量（四维架构重构与 AIMD 闭环）**：
  1. **架构分层**：明确四个维度与单向信号契约——① 感知维 `BurstQuiescenceDetector`（只管何时该沉淀）、② 判定维 `ModelDispatcher`（只管这轮值不值钱、值多少）、③ 调节维 `src/trigger/tuning.ts` 纯函数 AIMD 控制器（只管两个物理闸门怎么动）、④ 沉淀维 `WikiEngine` / `LocalStore` / Web 阅读器（只管落盘与呈现）。四维之间只允许「质量信号 → 门限步进 → 触发器」一条反馈回路，任何一维都不再越权。
  2. **调度器输出契约重写**：`DispatcherResult` 删除 `parameterFeedback`（连同 `sanitizeParameterFeedback` / `TUNABLE_PARAMETER_SPECS` / `renderTunableParameterTable` 等一整套「模型给绝对值」的路径），改为 `qualityScore: number`（0~1，**成功 / 丢弃 / 失败三态恒存在**）+ `discardReason: DiscardReason | null`（`NOISE_SPAM` / `LOW_DENSITY` / `FRAGMENTED`，配套常量 `DISCARD_REASONS`）+ `failureReason?: string`（仅运行时失败的人类可读说明）。核心动因：旧路径里模型每轮都只能把门限往上推，触发次数与沉淀量单调递减到死锁。
  3. **非对称 AIMD 控制器**：`updateParameters(current, llmResult, anchor, now)` 纯函数——先按 `0.85^小时` 做时间向心力回落，再叠加本轮步进：`LOW_DENSITY` 收紧（`minBurstRate +0.25` / `minDiscussionMessages +1`）、`FRAGMENTED` 要求完整度（`+2` / `-0.2`）、`NOISE_SPAM` 物理零步进、`qualityScore >= 0.8` 放宽（`-0.15` / `-0.5`）、运行时失败 `NEUTRAL`。输出恒夹在 `minBurstRate ∈ [3,8]`、`minDiscussionMessages ∈ [6,16]`，越界键写入 `clamped`。
  4. **主流程接线（`src/plugin/index.ts`）**：`handleQuiescence` 不再向调度器传 `currentTriggerOptions`；结算后按「成功 / 主动舍弃 / 运行时失败」三态分别记录 `qualityScore` / `discardReason` / `failureReason`，随后统一走 `applyAimdTuning()`：读该群上次校准时刻（内存时钟，重启由 `CadenceStateSnapshot.updatedAt` 回灌）→ `updateParameters` → `detector.updateOptions` → `saveCadenceState`（`updatedAt = tuning.lastUpdated`）→ 输出含 `action` / 步进前后值 / `decayFactor` / `clamped` 的 AIMD 日志。`enableAutoTuning=false` 时整条回路跳过（沉淀照常）。新增只读 `getTuningSnapshot()`、落盘复用 `persistCadenceState()`、外部落盘后同步时钟 `noteCadenceUpdate()`；`.status` 命令与 `.tune` 命令同步暴露 / 复用新契约。
  5. **HTTP 契约**：`GET /api/status` 新增 `tuning`（两个门限 + `limits` + `decayFactor` + `highQualityThreshold` + `lastUpdated`），`options` 仍为完整 `TriggerOptions`；`POST /api/tune` 对两个闸门按硬限幅夹紧（两者均为连续值，统一保留 3 位小数），响应回传 `clamped` 与新的 `tuning`，并刷新 AIMD 时间基准。宿主缺少控制器方法时（测试替身 / 旧宿主）按常量回退，响应结构恒定。
  6. **四维不变式**：调度器永不输出参数绝对值；控制器永不接触模型；触发器永不自行改门限；停手即衰减——任何一条被破坏都会退化为旧版「单向调死」。
- **悬浮胶囊拖动增量（用户报告"胶囊无法拖动"）**：
  1. **手势内核**：胶囊默认由 CSS 锚定 `right / bottom`；`pointerdown`（仅左键 / `isPrimary`）即 `setPointerCapture`，位移 ≥5px（平方距离）才判拖动并加**唯一**状态类 `.is-dragging`，此后 `pointermove` 只写 `left / top`（rAF 合并写入），首帧把当前位置换算成 `left / top` 并把 `right / bottom` 置 `auto`。
  2. **几何**：四边按 `MARGIN = 14px` 夹紧，起点与宽高取 `.is-dragging` 生效后的布局盒（`transform: none` 已收掉入场缩放动画，胶囊在动画中被抓也不会跳一格），宽高缓存后 resize / 每帧不再强制重排；`pointerup` 先落定最后一帧 pending 再释放捕获，`pointercancel` / `lostpointercapture` 三处共同收尾。
  3. **抑制与可达性**：拖动后的那一次 `click` 在 `window` 捕获阶段吞掉（`preventDefault` + `stopPropagation`），不展开、不冒泡到宿主委托；标记在每次 `pointerdown` 与任意后续 click 上作废，`detail === 0`（键盘 Enter / Space）永不抑制，普通点击与键盘展开不受影响。`pointerdown` 仅 `stopPropagation`、不 `preventDefault`，窗口拖拽 / 路由不会接管胶囊手势，按钮保留原生焦点。
  4. **会话内保持**：位置只写在胶囊行内样式，不落 localStorage；最小化 / 展开 / 关闭 / 重开共用同一元素，位置天然保留；关闭态胶囊 `!is-visible` 不参与命中测试；`window resize` 用独立监听器重新夹紧自定义位置（未改窗口几何 resize 函数）。
  5. **样式**：`src/web/organic-style.ts` 与 `client/dist/index.js` 双端同步——`.ptx-pill` 加 `touch-action: none`，`.ptx-pill.is-dragging` 为 `transition: none / transform: none / cursor: grabbing`。正常态背景曲线、按钮无形变、最大化 / 最小化 / 关闭与 8 向缩放一字未动。
- **窗口手势合成面增量（resize / drag 重绘修复）**：
  1. **症状与根因**：拖动边缘缩放时窗口"先断裂再快速重绘"。真实 Chrome trace 显示逐帧 Paint / RasterTask 集中在本窗三处全尺寸合成——全窗 `backdrop-filter: blur(16px) saturate(128%)` 每帧重新采样背景、SVG `feTurbulence` 噪点薄膜随尺寸重新光栅化（`numOctaves 3`，单帧峰值最大）、场等势线的径向 `mask-image` 重新光栅化；几何写入与材质重绘因此不同步。
  2. **手势期轻量表面（仅 `.is-dragging` / `.is-resizing` 生效）**：`backdrop-filter: none`，背景换成同色不透明等价（`#ffffff → #fffdf8 → #fafbf6`，边框与主体观感一致），48px 大模糊投影收敛为紧凑同色一层；缩放时额外 `display: none` 摘掉 `.ptx-film` 与 `.ptx-field`（拖拽不改变纹理光栅尺寸，材质保持连续）。正常态模糊、噪点与场线流动一字未改，松手即恢复。`src/web/organic-style.ts` 与 `client/dist/index.js` 双端同步。
  3. **终结次序**：新增 `settleGesture(final)`——先 `cancelAnimationFrame` 撤销排队帧，用 `pointerup` 终止坐标（或最后一帧待写几何）同步落定最终几何，**之后**才摘除手势类；`pointerup` / `pointercancel` / `lostpointercapture` 三处共用，杜绝旧 rAF 在模糊恢复后回放上一帧尺寸。缩放的目标几何抽成 `resizeTarget(x, y)` 由 move 与 up 共用，终止帧不再停在倒数第二帧。
  4. **未做**：不引入 `contain: paint`（会裁掉外溢 6px 的手柄热区）、不加 `will-change` / `translateZ(0)` 假优化、不用 outline 或 transform 缩放替代真 resize；容器 `container-type: inline-size` 已隐含 layout containment。
  5. **测试**：新增 `WEBUI-19`（手势期合成面 + 终结次序，双端断言）与 `tests/test-suite.md` 的 `WINDOW-GESTURE` 用例；像素级帧时序由主代理在真实浏览器对比 trace。
- **Phase 9 增量**：
  1. **最新消息缓存（纯内存）**：`PatchouliKnowledgeSystem` 新增 `latestMessages: Map<channelId, LatestMessage>`，写入点与 5 秒流量桶同源——`onIncomingMessage` 的**实际接受路径**（`enabled` + 白名单校验之后），因此白名单外群聊连缓存都不产生。每群至多 1 条、按接受顺序覆盖，绝不落盘、不写 `raw/sessions/`，`dispose()` 清空。
  2. **字段最小化与文本安全**：新增 `LatestMessage` 契约（`src/types.ts`：`id / channelId / userName / content / timestamp`），**不含 `userId` 与 `raw`**；`getLatestMessage(channelId)` 返回副本，无消息返回 `null`，读取不触碰触发器状态机。新增导出函数 `toMessagePreview(content, maxChars?)` 做**简单字符串剥离**（`<img/>`→`[图片]`、`<at name>`→`@名字`、`<face/>`→`[表情]`、`<audio/>`→`[语音]`、`<video/>`→`[视频]`、`<file/>`→`[文件]`、`<quote/>`→`[引用]`、其余标签剥除），再实体反转义、空白折叠，并按码点截断到 `LATEST_MESSAGE_MAX_CHARS`（1000，超出以 `…` 收尾）。前端一律 `textContent` 渲染。
  3. **HTTP 契约**：`GET /api/status` 附带 `latestMessage`（跟随群筛选，缺省群回落 `854365377`）；新增 `GET /api/latest?limit=<1..20>`（缺省 20，越界收敛，新增常量 `LATEST_ENTRIES_LIMIT`），恒定调用 `localStore.getRecentEntries(undefined, limit)`，**独立于关键词检索与群聊筛选**，直接回传 `WikiEntryRecord[]` 裸数组（最新在前），供底栏轮播。
  4. **测试**：新增 `tests/latest.test.mjs`（LATEST-01..05：群过滤与无消息 `null`、发送者文本与副本、1000 字符截断与代理对安全、`/api/latest` 排序与 limit 收敛转交、路由转交契约）；`tests/api.test.mjs` 与 `tests/webui.test.mjs` 的 `/api/status` mock 补齐 `getLatestMessage` 并断言附带契约。
- **Phase 8 增量**：
  1. **存储根目录解析**：新增 `resolveWikiDir(configured, baseDir)`（`src/plugin/index.ts`）。`storage.wikiDir` 缺省为 `data/llmwiki`；相对路径**一律以 `ctx.baseDir` 为锚**（回退 `process.cwd()`），绝对路径原样使用。`apply()` 把 `ctx.baseDir` 作为 `PatchouliKnowledgeSystem` 第 5 个参数传入，构造时 `ensureWikiLayout()` 建全 `raw/sessions/`、`wiki/debates/`、`.patchouli/` 并打印解析后的绝对路径。
  2. **目录架构对齐本地 llmwiki**：`src/wiki/layout.ts` 统一推导布局；词条从 `<wikiDir>/debates/` 迁到 `<wikiDir>/wiki/debates/<id>.md`；`index.md` / `log.md` 仍在根；插件私有仓储仍在 `.patchouli/`。
  3. **真理源 `raw/`**：`WikiEngine.saveEntry(entry, { session })` 先写 `<wikiDir>/raw/sessions/<id>.json`（`RawSessionDocument`：`version/id/sessionId/channelId/startTime/endTime/peakRate/triggerReason/messageCount/messages`，剥离 `ChatMessage.raw` 的 Koishi 事件对象），**已存在则跳过、绝不覆写**；另导出 `saveSessionDump()` / `readSessionDump()`。
  4. **词条格式彻底对齐**：头部新增 `Source: raw/sessions/<id>.json`，移除 `Metrics:` 行（规模信息留在 `store.json.metadata` 与 `log.md`）；章节名改为 `## 背景` 与 `## 原始言论 / 金句采撷`（原 `## 讨论背景` / `## 群友金句 / 关键言论`）。
  5. **测试**：新增 `tests/layout.test.mjs`（LAYOUT-01..04）；`WIKI-01` 增加 raw dump 结构 / `Source:` / 章节名 / 真理源不覆写断言；`SYSTEM-E2E` 改为断言 `wiki/debates` + `raw/sessions` 双落盘与三段骨架目录。全套 35 项绿灯。
  6. **远端**：`/root/.koishi/data/llmwiki` 存量数据迁移至 `/root/.koishi/data/instances/default/data/llmwiki`（`debates/` → `wiki/debates/`，`store.json` 内 `path` 重写），`koishi.yml` 的 `storage.wikiDir` 指向新目录。
- **Phase 6 增量**：
  1. **条件化配置面板**：`dispatcher` 改为 `Schema.intersect` + `Schema.union` 判别 `provider`。`chatluna` 分支只声明 `model: Schema.dynamic('model')` 与 `chatlunaPreset: Schema.dynamic('preset').default('sydney')`，不渲染也不校验 `baseURL` / `apiKey`；`standalone` 分支声明 `baseURL`（默认 `https://api.openai.com/v1`）、必填 `apiKey`（`role: secret`）、手填 `model`（默认 `gpt-4o-mini`）与 `responseFormat`。`provider` 不再暴露 `auto`，但类型层保留以兼容旧配置。
  2. **OpenAI 响应协议**：`responseFormat = json_object | structured | text`。`structured` 使用 `MODEL_OUTPUT_JSON_SCHEMA`（`strict: true`）走 Structured Outputs；端点返回 400 并提及 `response_format` / `json_schema` 时自动降级为纯文本重发；`probe()` 固定走 `text`，避免自检被 JSON Schema 拒绝。
  3. **发言人全链路**：`WikiEntry.participants: string[]`（模型名单 ∪ 会话清洗后发言人，去重上限 40）、`WikiDebatePoint.opponents?: string[]`。Prompt 骨架与契约段落要求模型显式输出两者；`LocalStore` 持久化 `participants`；词条头部渲染 `Participants: [[A]], [[B]]`；矩阵反驳列追加 `(质疑者: X)`，细分小节渲染 `- **质疑/反驳** (质疑者: X)：`。
  4. **Web 解析修复**：`/api/entries/:id` 的 Markdown 解析改为匹配现行 `#### N. 观点` 结构（旧实现匹配 `###` 导致矩阵恒为空），补上 `opponents`、`Participants` 行与有序列表共识解析。
  5. **测试扩展**：新增 `tests/config.test.mjs`（CONFIG-01..05）、`tests/api.test.mjs`（API-ENTRY-01）、`DISPATCH-03/04`，`WIKI-01` 增加发言人断言。
- **Phase 5 增量**：
  1. **ChatLuna 零配置凭据**：`dispatcher.apiKey` / `baseURL` 仅在 standalone 直连模式使用，Schema 显式标注；ChatLuna 通道从不读取二者。`dispatcher.model` 留空即继承 `chatluna.config.defaultModel`（远端实测继承 `deepseek/deepseek-flash`，783ms 返回 OK）。
  2. **框架级群聊作用域**：消息监听改挂 `ctx.intersect((s) => !s.isDirect && channels.includes(s.channelId))`，非白名单群/私聊在框架层被过滤，回调不执行；`channels` 默认 `['854365377', '966138163']`，两群均保持 `notifyOnSummarized: false`。
  3. **分群筛选与广义检索**：`LocalStore.searchEntries` 默认 `view='full'`（元数据未命中再穿透 Markdown 正文），新增 `listChannels()`；`/api/channels` 汇总白名单 ∪ 已沉淀群；独立页面与 Console 组件顶栏均提供群聊下拉 + 即时检索输入（180ms 防抖）。
  4. **控制台自检与依赖锁定**：新增 `/api/self-check?probe=1`（模型路由 + 真实最小调用取证）；插件以 `file:../../../local-packages/koishi-plugin-patchouli-knowledge-0.1.0.tgz` 写入实例 `package.json` dependencies，由控制台本地发现转为受管依赖，避免更新其他插件时被覆盖。
- **Phase 7 增量（有机未来主义 · 亮白高级质感）**：
  1. **视觉骨架复用**：新增 `src/web/organic.ts`（图标 / 场等势线 / ECG / 8 参数休眠细胞核 / 结构化 ID）与 `src/web/organic-style.ts`（唯一样式源），`ui.ts` 与 `tactical-dock.ts` 退化为薄封装；`organic-runtime.ts` 同时驱动独立页面与 Console 组件，避免三套实现漂移。
  2. **材质方向修正（用户拍板）**：由深海黑曜石改为瓷白生物膜（`--bg-porcelain #f4f6f2` / `--bg-membrane rgba(255,255,255,0.97)`），保留非对称囊泡曲率、噪点薄膜、场等势线、ECG 脉冲、`HOMEOSTASIS // IDLE` 呼吸胶囊与粘弹性缓动；底栏核心按钮改为扁平实心叶绿素圆钮（去除拟物高光）。
  3. **可读性与图标修正**：全局字阶整体上调约 2–3px（正文 14px / 卡片标题 15px / 展卷标题 20px / 指标值 19px），字体栈切换为 Inter / Segoe UI Variable / PingFang SC / 微软雅黑 UI 组合，数字统一等宽；图标改用 Lucide 图标集（ISC，24px 网格 / 2px 圆头描边，全内联 `currentColor`），替换手绘细描边图标。
  4. **发言人链路补齐**："`participants`（词条级）+ `proponents`（支持）+ `opponents`（质疑）+ `keyQuotes.author`（引文署名）"统一去重，渲染为 `NODE // 群友` 标签；观点矩阵分色（支持=叶绿素绿，质疑=琥珀）。
  5. **信息密度**：右上角新增「词条 / 群聊 / 群友 / 最近沉淀」场域指标条；原始引用改为自适应双列网格；正文限定 74ch 阅读行宽。
- **已交付核心成果**：
  1. **自适应突发与平息触发器 (`src/trigger/`)**：基于滑动窗口瞬时速率与 EWMA 动态基线的 Schmitt Trigger 迟滞状态机，精准实现“迟智”（高潮保持静默缓存、平息观察期满交接调度）。
  2. **帕秋莉知识调度器 (`src/dispatcher/`)**：东方大图书馆专业沉淀 Prompt 矩阵、确定性噪声清洗、观点碰撞矩阵提取，以及无量纲质量信号（`qualityScore` + `discardReason`）输出。
  3. **ChatLuna 体系深度对接 (`src/dispatcher/` & `src/plugin/`)**：声明 optional chatluna 依赖，支持优先复用 ChatLuna 模型平台与通道凭据，并具备独立 API 自动降级双轨能力。
  4. **llmwiki 规范沉淀与存储引擎 (`src/wiki/`)**：严格遵循 llmwiki 契约（双链 `[[...]]`、单行 `index.md` 原地维护、流水 `log.md` 追溯）与本地 JSON 高效检索。
  5. **LLMWiki 知识阅读器 (`src/web/` & `client/`)**：有机未来主义瓷白生物膜外壳（非对称生物圆角 `28px 16px 28px 20px`、囊泡按钮 hover 反转圆角、SVG `feTurbulence` 噪点薄膜、贝塞尔场等势线、底栏 ECG 心电脉冲、顶栏 `HOMEOSTASIS // IDLE` 呼吸胶囊、`cubic-bezier(0.22,1,0.36,1)` 粘弹性缓动），叶绿素绿 `#0fa36b` / 深海青 `#0e8f86` / 琥珀 `#b8791e` 语义点缀；休眠胚胎与孢子网格就地切换，四页签（词条 / 矩阵 / 引用 / 监控）全就地渲染，说明文字收敛于 `:hover` 浮层；通过 `ctx.console.addEntry` 以 node_modules 绝对路径注入 Console 下属组件（静置 5 秒自动收回为呼吸胶囊），并作为 `/plugins/0848oh` 页面内的就地阅读器运行。
  6. **内测与静默红线 (`854365377`)**：默认配置白名单锁定内测群，默认硬性开启绝对静默（`notifyOnSummarized: false`），不主动发出任何消息。
- **测试验收**：`node --test` 全套单元 / 集成 / E2E 仿真测试（含 CONFIG-01..05、LAYOUT-01..04、DISPATCH-01..04、AIMD-01..07、SYSTEM-AIMD-01、TUNE-API-01..02、API-ENTRY-01、WIKI-01、SYSTEM-E2E）；严格 TypeScript 无 any，零编译警告；页面与 Console 组件已在无头 Chromium 中实测渲染、四页签就地切换、拖拽钳制、5 秒自动收回与胶囊展开。
- **下一步**：在内测群 `854365377` 部署挂载并观察真实群聊节奏。
- **Phase 11 增量（Web 词条编辑 / 删除 / 清空 API，切片 2）**：
  1. **`PUT /api/entries/:id`**：请求体 `{ title?, summary?, status?, tags?, markdown? }` 逐字段校验（`status ∈ verified|tentative|open`；`tags` 去空白去重；空补丁 / 空标题 / 空正文一律 400），先 `getEntry` 判 404；正文优先交 `WikiEngine.updateEntryMarkdown(id, markdown, indexMeta?)`（改标题 / 摘要时第三参只带真正改动的字段，用于重写 `index.md` 单行索引），引擎缺该能力时直接覆写 `record.path ?? entryPath(id)`；元数据交 `LocalStore.updateEntry`（宿主缺失时回退 `saveEntry`；首次写入正文顺带回填 `path`）；响应与 `GET /api/entries/:id` 同构（`markdown` + `debateMatrix` / `consensus` / `openQuestions` / `keyQuotes` / `participants`）。
  2. **`DELETE /api/entries/:id`**：先判存在性（404），优先 `system.deleteEntry(id)`；否则按 `WikiEngine.deleteEntry(id, title)` → `LocalStore.deleteEntry(id)` 依次回退（引擎无删除能力时补删 `record.path` 防孤儿），成功恒回 `{ ok: true, id }`，能力全缺 500。
  3. **`POST /api/clear`**：优先 `system.clearKnowledgeBase()`，否则 `WikiEngine.clearAllEntries()` → `LocalStore.clearEntries()`；成功恒回 `{ ok: true, message: '知识库已清空，保留默认骨架' }`。
  4. **宿主能力探测**：新增 `readCapability` 泛型（`unknown` + 类型断言，无 `any`，绑定 `this`）与 `registerVerb`（路由缺 `put` / `delete` 时静默降级，既有 GET 路由不受影响）；`GET /api/entries/:id` 与 PUT 共用 `buildEntryDetail`，详情契约单点维护。
  5. **测试**：新增 `tests/api-edit.test.mjs`（API-EDIT-00..08：能力缺失降级、元数据编辑、正文与索引同步、请求体校验、旧宿主回退、删除系统层 / 回退链 / 校验、清空三级回退），`tests/test-suite.md` 同步用例表。
- **Phase 12 增量（知识库治理全链路、诊断可观测性、夜间主题与交互重构）**：
  1. **底层引擎治理能力**：`WikiEngine` 增加 `deleteEntry(id, title?)`、`clearAllEntries()`（保留骨架与 `.patchouli`）、`updateEntryMarkdown`；`LocalStore` 增加 `deleteEntry`、`updateEntry`、`clearEntries`（保留 cadence 调参状态）；`PatchouliKnowledgeSystem` 统一编排并暴露 `deleteEntry` 与 `clearKnowledgeBase`。
  2. **诊断与 AIMD 反馈隔离**：`DetectorConfig` 增加 `onDiscard`，平息时消息数不足 `minDiscussionMessages` 抛出诊断日志，彻底消灭静默盲区；`DiscussionSession` 新增 `partial?: boolean`，软切片交付（120 条）强制标记为 `true` 并被插件层排除在 `applyAimdTuning` 之外，根除了 `12 → 14 → 16` 的自激抬升死锁。
  3. **OneBot 兼容性镜像行过滤**：新增 `deduplicateQuoteMirrorText`，自动识别并过滤 OneBot 协议在 `reply` 后注入的被引用消息纯文本镜像行，修复了引用回复被重复渲染两行的视觉 bug。
  4. **UI 交互与夜间主题重构**：
     - 修复表单纵向 `flex: 1 1 240px` 导致的 200px 巨大留白；
     - 恢复窗口硬裁剪 `overflow: hidden; border-radius: 14px;` 与 8px 内嵌手柄，根治拖拽断裂与底色突变；
     - 全套夜间主题（深青黑底色、荧光葱绿、`localStorage` 持久化与日/月无缝切换）；
     - 底栏核心按钮改为全局唯一刷新按钮、顶栏 `ptx-phase` 胶囊点击直跳监控页签、群聊筛选自绘 listbox 取代原生 select。
- **演进预案留档（已写入 `roadmap.md`，日后实施）**：
  1. **Phase 4 话题边界优化预案 (Boundary Annotator & Jev-like Gatekeeper，待激活)**：L0 词汇凝聚 + L2 异步决策模型（如 `openrouter/typesafe/jev-1.14`），前置拦截 70% 低价值会话、消除 ~200 行伪启发式硬编码规则，并将 120 条条数硬切升级为单论题精准切分；外部 API 鉴权/网络失败一律无条件降级；下次开启相关课题时直接以此契约激活实施。
  2. **Phase 5 知识常青与图谱归约预案 (Knowledge Consolidation & Grooming)**：真理源 `raw/sessions/` 永久不可变，词条作为物化视图支持多源溯源（`Sources: [...]`）；通过标签 Jaccard 相似度与主实体拓扑零成本聚类候选合并集，由 `WikiConsolidator` 读取多个 raw 消息流提交大模型进行二次综合归约，将碎片词条合并为演进式常青词条。
- **Phase 13 增量（词条结构重排：讨论脉络为主体）**：
  1. **数据契约**：`WikiEntry` 新增 `glossary`（名词注 `{term,note}[]`）；`narrative` 升格为双语义主体（debate=第三人称讨论脉络，recall=第一人称回想），段落以空行分隔。
  2. **Prompt 契约**：`MODEL_OUTPUT_SKELETON` / `MODEL_OUTPUT_JSON_SCHEMA` 字段序调整为 `narrative` 先于 `debateMatrix`、新增 `glossary`（均入 `required`）；系统提示字段规范重写——导语 ≤60 字、起因 ≤80 字、脉络 3~5 段 / 600~1200 字第三人称、争点对照每方 1~2 条、名词注 0~6 条、原话 2~4 条；精简提示与 `buildAnalysisPrompt` 同步。回想 Prompt 骨架补 `glossary` 与归并项 `narrative`。
  3. **解析与归一化**：`dispatcher.ts` 导出 `coerceNarrative`（保段落空行、`\r\n` 归一、上限 4000 字）与 `coerceGlossary`（缺字段丢弃、去重、上限 8 条），recall 词条与归并词条共用；`hasSubstance` 认叙事为实质内容。
  4. **Markdown**：`## 讨论脉络`（recall 为 `## 回想`）位于 `## 背景` 之后、`## 观点碰撞矩阵` 之前；`## 名词注` 位于摘句之前；空字段省略小节。
  5. **详情 API**：`GET /api/entries/:id` 从正文解析 `narrative` / `glossary` / `related` / `kind`。
  6. **管理面板与公开页**：详情重排为 导语+起因 → 脉络/回想 → 相关线索（recall，可点击跳转）→ 争点对照（默认折叠 `<details>`，开合态跨重绘保持）→ 落点双列（已收敛/仍悬而未决）→ 名词注 → 摘句（recall 永不显示）；空栏目不再渲染大占位块；`client/dist/index.js` 同步同构实现；公开页同一顺序。
  7. **生成预算**：插件默认 `maxTokens` 3000 → 6000（脉络长度要求）。
  8. **兼容性**：旧词条无 `narrative` 时详情页保留 `背景` 小节兜底；矩阵与摘句仍完整保留在数据与 Markdown（llmwiki 契约）。
- **Phase 14 增量（叙事质量二轮 + 回想页签 + 昵称胶囊 + 线索重排）**：
  1. **Prompt 收紧**：讨论脉络改为「按问题如何推进」组织（3~5 段、700~1400 字、每段点名 ≤3 人、段间因果/转折承接、末段写实落点），明文禁止「A 指出…；B 则…」逐人罗列；新增署名规范——群友直接写昵称原文、不加「」『』/引号/括号（「」只用于逐字原话），沉淀 §三、精简提示与回想 §二事实红线同步；名词注禁止用外部知识补全作品设定/年份/活动名/别称、不收通用词（沉淀、精简、回想与归并四处同规则）；争点对照每条一句 ≤50 字。
  2. **详情页重排（沉淀词条）**：导语(+起因) → 讨论脉络 → 落点 → 名词注 → **附录**——争点对照与摘句合并为单个 `<details class="ptx-appendix">`（summary 行列出内含物；两者皆空整区消失；**无脉络旧词条默认展开**）；开合态经 `state.folds`（key→bool，`data-fold` 捕获监听）跨整页重绘保持；公开页同款附录折叠。
  3. **回想页签**：TAB_SPECS 增加 `recalls`（scroll-text 图标）；`isRecallEntry` 以 `kind` 优先、id 形态回退（`^\d{4}-\d{2}-\d{2}-recall-` 且非 `-recall-merge-`——归并常青词条留在词条页）；`state.listStage` 记住进入正文的来源页签，返回键与页签高亮回到它；两个列表共用搜索/群聊/视图切换，底栏统计按过滤后列表计算；回想列表有独立空态文案。
  4. **正文昵称胶囊**：`mentionize(text, names)`（转义→联合正则命中「昵称」/裸昵称→占位符→「…」原话高亮→还原为 `<span class="ptx-node is-inline">`）应用于脉络段落、起因/背景、落点列表、名词注释义、争点对照论点行；字母数字边界的昵称要求相邻字符非字母数字（「7」不误伤「17」）；公开页不上胶囊（隐私）。
  5. **相关线索重排**：序号（两位补零）+ 标题 + 一行摘要 + 箭头的整行按钮；未命中索引降级为「未入索引」旗标行；超过 8 条折叠进「其余 N 条」。
  6. **镜像**：`client/dist/index.js` 全量同步；测试新增 PROMPT-R2/WEBUI-R2/MENTION 用例。


## 2026-11-02 阅读面板运行时旋钮补齐
- 设置页新增「主题校准」：`hour/minute/lookbackDays/mergeThreshold/minEntries` 五输入 + 保存，走 `GET/POST <base>/api/topics/settings`；只读状态行展示 provider / protocol / model 与 `lastRun` 的创建 / 更新 / 归入计数。
- 运行时覆盖值原子落盘 `<wikiDir>/.patchouli/topics-settings.json`（version 1），启动时 `Object.assign(config.recall, overlay)` 回灌；调度器持有同一配置对象，因此保存即热生效。
- 设置页新增第二套「主题聚合提示词」编辑器，`POST /api/prompt { customTopicPrompt }` 独立落盘 `.patchouli/custom-topic-prompt.txt`，与词条提示词互不覆盖。
- 触发器门限增加 `minDiscussionMessages`（6–16）；设置页仍不含 provider / baseURL / apiKey / model / wikiDir / channels / 投递目标，凭据与部署边界留在 Console。
- 验证：`pnpm build` + 203/203 测试全绿；远端 `systemctl restart koishi` 后浏览器实测设置页加载、保存 toast 与只读状态行。


## 2026-11-02 配置面减法收口
- Console 只保留部署身份与产品边界：`dispatcher.provider/model`（standalone 分支额外 `baseURL/apiKey`）、`enabled`、`channels`、`recallDelivery`、`query.enabled`、`storage`。
- 隐藏并保留默认值：`trigger.*`（面板按群校准三个旋钮）、`recall.*`（面板管理）、`notifyOnSummarized`、`observability.discardDumps`、`query` 明细、`dispatcher` 的 protocol / responseFormat / temperature / maxTokens / enableAutoTuning。
- 主题校准面板去掉 hour/minute 输入，固定 04:00，仅保留每日开关与回看天数 / 聚类门限 / 最少词条。
- 主题卡状态文案由「x 条时间线」改为「x 条相关词条」。
- 投递设施包更名为 `koishi-plugin-miyako-delivery`（包名 / 插件名 / 服务名统一为 `miyako-delivery`）；远端安装目录与配置键同步更名，旧 `koishi-plugin-delivery` 已移除。


## 2026-11-02 彻底移除「回想」功能
- 删除 `src/wiki/recall.ts`（RecallConsolidator）与 `src/plugin/recall-scheduler.ts`；新增 `src/plugin/topic-scheduler.ts`，只负责每日主题校准的日切水位 / 重试。
- 删除 `RECALL_*` 提示词与 `Kind: recall` 分支；`WikiEntry.kind` 只剩 `debate` / `topic`。
- 配置键 `recall` / `recallDelivery` 更名为 `topics` / `topicDelivery`，日切水位改为 `.patchouli/topics-state.json`。
- 删除 `.recall` 指令、`/api/recall` 端点、`runRecall` 别名、UI 的回忆图标 / 卡片 / 详情分支。
- 线上 2 篇 `Kind: recall` 词条已通过 DELETE 入口删除；归并产生的普通 debate 词条保留。


## 2026-11-02 配色与设置页结构升级
- 新增紫色辅助令牌 `--bio-violet / --bio-violet-strong / --bio-violet-bg / --bio-violet-border`，浅色取 `#7c3aed`、深色取 `#a78bfa`；起因标签、落点栏目标签、附录小标题、表头 / 行标题、日期与待定状态改用紫色。
- 争点对照表头与行标题去掉底色，只保留发丝线分隔。
- 设置页改为双栏：左栏「大纲」自动从各分区标题生成并支持快捷跳转；每个分区标题可点击折叠，折叠态持久化到 `collapsedSections`。
- 验证：双端同源测试 `WEBUI-25`，远端浏览器实测大纲 8 项、折叠类与紫色计算色生效、表头背景透明。


## 2026-11-02 配色收敛：紫为点睛
- 主色仍为葱绿 `#0ea44f`，深色阶改官绿 `#2a6e3f`；辅色加入法翠 `#108b96`、天水碧 `#5aa4ae`、青黛 `#45465e`。
- 紫色只保留两处：`ptx-spore-status.is-open`（`#7c3aed`）与落点「仍悬而未决」标签（`#5b21b6`）；起因、附录标题、表头、行标题、日期、设置大纲全部回到青绿 / 青黛 / 中性墨色。
- 表格表头与行标题保持无底色；时间轴节点改用次级蓝绿。
- 验证：187/187 测试全绿，远端浏览器实测大纲标题为官绿、起因标签为青黛、未决状态为紫色。


## 2026-11-02 投递面收敛（无公开端点）
- 删除 `/k` 公开路由与 `src/web/public.ts`；消息、卡片、命令输出不再带公开链接；保留 `toPublicView` 作为脱敏卡片视图。
- 卡片改为 PNG 输出（`page.screenshot type:'png'`），修复 JPEG 25KB 发糊；同时补 `setViewport({width,height:900})`，并裁到 `.card` 实际高度，修掉底部大片空白。
- 测试群 `836510950`：`patchouli.search` / `patchouli.recent` 自动去掉 channel 过滤；新增 `patchouli.deliver-test` 一次发送文本 / 静默文本 / PNG 卡片 / 群相册；新增 `patchouli.album-weekly`。
- 每周相册改为「周一 04:30 一张本周主题总结卡」，不再逐主题日常上传；`gateDailySlot('patchouli:album-weekly', ISO周键)` 做周去重。
- 远端实测：文本、静默文本、PNG 卡片、群相册均 `ok`；相册 `upload_number` 7；每周总结卡 274KB 上传成功。


## 2026-11-02 指令收敛 / 知识周报下拉 / Console 产物回补
- 群聊指令只保留 `patchouli.status`；其余查询、调参、手动投递命令全部移除。
- `topicDelivery` 收敛为纯「知识周报」：不再有每日频道推送；每周一 04:30 只上传一张本周主题总结卡。
- 相册不再暴露 groupId / albumId / albumName：启动时读 `.patchouli/albums.json` 生成静态下拉，后台探测刷新缓存；控制台只显示「群名（群号）/ 相册名」。
- Console 组件此前“修改丢失”的真因是多次只部署 `lib/` 未部署 `client/dist/`；本次已同时回补，远端文件包含 `ptx-settings-shell` / `decorateSettings` / `bio-violet-strong`。
- 卡片改为 PNG 并修 `setViewport({height:900})`、按 `.card` 实际高度裁剪，解决 1440×1106 JPEG 25KB 发糊与底部空白。


## 2026-11-02 知识周报定稿
- `topicDelivery` 只剩 `albums`；删除每日频道推送与 platform/channels 字段。
- 相册探测改扫 `config.channels` 全量群白名单，不再依赖投递频道；实测一次探测得到 854/966/836 共 13 个相册候选（含 966 的封神榜、wiki每周热点检索汇总、1）。
- 控制台 `albums` 为真实下拉（静态缓存 + `.patchouli/albums.json`），只显示「群名（群号）/ 相册名」，不再暴露 ID；`query` 配置整组隐藏。
- 群聊指令只剩 `patchouli.status`。


## 2026-11-02 知识周报定时器与配置文案收口
- 移除 `cron` 可选服务依赖，新增 `WeeklyAlbumScheduler`：自管本地时区每周一 04:30 的 setTimeout，触发后重排；周去重仍由 `gateDailySlot` 的 ISO 周键负责。这样不再出现「可选服务 cron 未加载」提示，也不受官方 cron 缺陷影响。
- 相册探测改扫全局 `channels`，实测 854/966/836 共 13 个候选；控制台 `albums` 下拉只显示群名/相册名。
- 配置文案只保留短字段提示（群白名单、知识周报目标相册、provider 枚举、model 继承、库路径），删除长句说明；`provider` 的紫色必填标记通过移除分支 `.required()` 消除。
- Console `client/dist` 已重新部署，设置页大纲/折叠/配色恢复。


## 2026-11-02 定时能力下沉 miyako-delivery
- 删除 patchouli 自有的 `WeeklyAlbumScheduler`；`miyako-delivery` 新增 `scheduleCron(expr, run)` 与极简五段 cron 解析器（列表/区间/步长，周 0/7）。
- patchouli 通过 `ctx.inject(['miyako-delivery'])` 注册 `30 4 * * 1`，服务就绪后挂载，服务缺失时告警但不阻断主流程。
- 周去重仍由 `gateDailySlot('patchouli:album-weekly', ISO周键)` 承担；新增 `CRON-01..03` 测试。
- **修订（Phase 19，0.8.0）**：`30 4 * * 1` 不再是硬编码——知识周报 cron 上移到 `topicDelivery.cron`（Console 表单首项），时区固定 `Asia/Shanghai`；去重键由 ISO 周改为触发分钟桶，投递 `scope` 改名 `patchouli:weekly-album`；相册候选改由 `ctx.schema.set` 注入，探测范围扩到机器人所在全部群。


## 2026-11-04 相册探测改为生命周期驱动
- 删除 15 分钟空闲轮询与控制台连接复探；现在只在插件 `ready`（启动 / 重载）探测一次。
- 新主题词条产生时（`TopicCurator` 返回 created/updatedTopicIds 非空）再探测一次，保证周报目标新增条目时刷新候选。
- `refreshAlbumSchema` 去掉了 minGap 节流参数；实测启动日志只出现一次「群相册候选 28 个」。
- 192/192 测试全绿（当次快照计数）。
