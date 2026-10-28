# 开发状态记录 (STATE.md)

- **当前阶段**：Phase 15 增量（丢弃轮次留证 / 线上首日零沉淀归因）
- **Phase 15 增量（丢弃留证 + 首日归因：群聊无料 ≠ 管线损坏）**：
  1. **线上首日事实（bren9np，`/api/telemetry` + journal + `analytics.message` + OneBot `get_group_msg_history` 四源交叉）**：
     - 消息是真的在流：10-26 收 3604 条、10-27 收 3131 条（23:02 小号被冻结，23 时只剩 19 条、其后 0 条到次日 12 时）、10-28 12:30 解冻后恢复（12 时 27 → 13 时 45 → 14 时 218 → 15 时 244 条）。
     - 触发链路也是通的：10-26 七次结算（4 成词条，质量分 0.66/0.68/0.68/0.68）、10-27 八次结算 + 两次缓冲不足、10-28 一次（15:43，104 条 / 峰值 26 条每分）。
     - 零沉淀的直接原因是**判据**而非管线：10-27 的 8 次（26/26/73/34/61/62/70/23/45 条）与 10-28 的 1 次（104 条）全部被模型判 `LOW_DENSITY` / `FRAGMENTED`（质量分 0.15~0.28），零成词条。
     - 唯一可取证的那一轮（10-28 15:43，用 OneBot 历史重建 15:20–15:36 共 119 条）：**15 位发言人、97 条文本平均 7.9 字、19 条纯图**，主题是主播声线 / asmr 起哄、机器人权限摸索、「复活吧我的爱人」式复读、一张网易云电台链接 —— 判定正确，不是误杀。
  2. **两个真缺陷（与判据无关，都会让「有没有料」无法回答）**：
     - **调度模型路由可整体消失**：`chatluna` 的 `xzz` 平台指向 `https://newapi.mikumiku.love/v1`（Cloudflare 后），mihomo 出口节点连不上该域；17:15 重启后 `pullModels` 拉不到列表 → `xzz/gemini-3.8-flash` 不可解析 → `self-check?probe=1` 30s 超时失败。`xzz` 是 `pullModels` 发现型（`additionalModels` 只有 `gemini-3-flash-preview`），发现失败即整条模型路由不可用。修法：mixin 加 `DOMAIN-SUFFIX,mikumiku.love,DIRECT`（重生成 runtime.yaml + 重启 mihomo），实测代理出口 401→2.4s、probe `ok` 9.9s。**直连 IPv4 可用（4s），IPv6 到 CF 不可用（8s 超时），与 [[Koishi ChatLuna 主模型迁到同机 new-api]] 记录的同一条路径一致。**
     - **进程每天重启几十次，而检测器状态全在内存**：10-28 一天 75 个不同 PID（08–11 时 43 次，12 时后 12 次），10-27 18 次。baseline / 窗口 / buffer / 相位 / 平息定时器 / 遥测环形缓冲全部随进程消失 —— 进行中的一轮讨论直接被截断，`/api/telemetry` 的 `traces` 在重启后恒为 0（17:15 那次重启正好抹掉 15:43 那轮的完整追踪）。已持久化的只有 AIMD 两个门限（`CadenceStateSnapshot`）。
  3. **新增丢弃轮次留证（`src/wiki/discard-dump.ts`）**：被判不沉淀的整轮消息不再只留一行日志。落 `<wikiDir>/.patchouli/discards/<YYYY-MM-DD>-<sessionId>.json`（与 `raw/sessions` 同构 + `verdict`），`kind` 三态严格区分 `MODEL`（模型判噪声）/ `FLOOR`（未调模型，缓冲 < `minDiscussionMessages`）/ `FAILURE`（运行时失败，带 `failureReason`，绝不伪造成噪声归因），默认保留 40 份按 mtime 轮转。`layout.ts` 增 `DISCARDS_DIR_NAME` / `WikiLayout.discardsDir` 并在 `ensureWikiLayout` 建目录；`DetectorDiscardInfo` 补 `startTime` / `endTime` / `messages`，否则缓冲不足丢弃永远无法复核是否误杀。
  4. **测试**：新增 `tests/discard-dump.test.mjs`（DISCARD-DUMP-01..06，含「缓冲不足不调模型」与「调度失败不伪造丢弃归因」两条语义断言），全套 **125** 项全绿，`pnpm build` 通过；`src/wiki/README.md` 补 §3.3 / §4.5、`tests/test-suite.md` 补用例表与检查清单第 9 条。
  5. **上线**：`lib/` 覆盖远端实例（先备份旧 lib）+ `flock` 串行重启 `koishi.service`；远端 `.patchouli/discards/` 已由新代码自动创建，`self-check?probe=1` 恢复 `ok`。**下一步观察**：留证积累后逐份对照，才能把「判定正确率」从 1 个样本变成可统计的分布。
  6. **未做（判断留待用户）**：判据本身是否放宽。当前提示词鼓励「诚实舍弃」，而该群高频时段是梗图与短句（平均 7.9 字），天然产出不了「观点碰撞矩阵」；要不要为这类群改沉淀目标（群梗 / 黑话 / 资源链接）是产品决策，不是 bug 修复。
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
