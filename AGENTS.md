# AGENTS.md — Patchouli Knowledge (不动的大图书馆) CDC 宪法与路由表

> 代号：Patchouli Knowledge（东方幻想乡·帕秋莉·诺蕾姬）
> 定位：基于自适应群聊频率突发检测的迟智（Post-hoc Deliberate）思维碰撞沉淀与 llmwiki 本地知识库系统。
> 管理模式：遵循 `[[共置声明式上下文工程 CDC]]` 与 `AGENTS.md` 六柱架构（位于 `projects/patchouli-knowledge`）。

---

## 1. 任务路由表 (Context Router)

修改或排查不同模块时，优先加载对应文档，严禁通读全库代码：

| 任务类型 / 涉及模块 | 首要阅读声明文档 (L2/L3) | 关键符号与接口 |
| :--- | :--- | :--- |
| **突发与平息触发机制** | `src/trigger/README.md` | `BurstQuiescenceDetector`, `BaselineEstimator` |
| **模型调度与 Prompt 矩阵** | `src/dispatcher/README.md` | `ModelDispatcher`, `PATCHOULI_SYSTEM_PROMPT` |
| **端点协议（Responses / Chat）** | `src/dispatcher/README.md` §2.5 | `ModelProtocol`, `resolveProtocol`, `protocols/` |
| **llmwiki 条目生成与存储** | `src/wiki/README.md` | `WikiEngine`, `LocalStore` |
| **每日主题调度与日切水位** | `src/plugin/topic-scheduler.ts` | `TopicScheduler`, `TopicRunResult` |
| **群内查询与投递** | `src/plugin/README.md` §2.1 | `AskService`, `toPublicView`, `renderEntryCardPng` |
| **投递与卡片图** | `src/plugin/delivery.ts` / `card.ts` | `deliverElements`, `renderEntryCardPng`, `ctx.delivery` |
| **Koishi 插件绑定与交互** | `src/plugin/README.md` | `apply`, `registerCommands` |
| **时序与契约验证** | `tests/test-suite.md` | E2E 规格表 (BURST-01..05 / TOPIC) |
| **架构决策与踩坑记录** | `.context/{DECISIONS,LESSONS}.md` | ADR-001 ~ ADR-011 |

---

## 2. 核心架构约束与红线 (Inviolable Rules)

0. **绝不向非测试群发送任何消息**（最高优先级，违反即返工）：
   - 本项目的线上实例连着**真实群**。任何由 agent 发起的动作——探针消息、调试指令、卡片推送、
     埋点验证、`send_group_msg`、`send_private_msg`、相册上传、`@` 提及、点赞、表情回应——
     **只允许发往测试群**（见下表）。非测试群上**一次**自发消息就足以打扰真实群友，
     并污染这个插件赖以生存的「真实语料」。
   - 需要产出可见结果（验证卡片渲染、指令回包、投递链路）时，一律发测试群；
     群内没有成员会因此被通知。
   - 需要「真实群」的数据（触发判据、语料分布、投递时序）时，**不得靠发消息制造**：
     用离线回放（`raw/sessions/*.json` 喂 `BurstQuiescenceDetector`）、本地 fixture、
     或读取服务器上已有的日志 / 台账。
   - 机器人自发消息本就不进 `on('message')`（OneBot 上报为 `message_sent`），
     因此「往真群发消息来验证触发链路」**既不达标又扰民**——两件事都不要做。
   - 该约束只针对本仓库 agent 的操作行为；同机其他插件的投递策略不受本文约束
     （它们的群配置与灰度策略见各自仓库）。

   | 分类 | 群号 | agent 能否主动发消息 |
   | :--- | :--- | :--- |
   | **测试群（唯一允许）** | `836510950` | ✅ 可以：验证渲染、指令回包、投递、埋点 |
   | 非测试群（真实群，生产语料） | `966138163` | ❌ 只能被动接收真实群友消息 |
   | 非测试群（真实群，生产语料） | `635492503` | ❌ 只能被动接收真实群友消息 |
   | 非测试群（历史内测白名单） | `854365377` | ❌ 同上 |
   | 其他任何群 | 机器人新加入的群一律按非测试群对待 | ❌ 默认禁止，未列入白名单即不可发 |

   不确定目标群属于哪一类时：**默认按非测试群处理，停手先问用户**。

1. **迟智特性 (Post-hoc Deliberation)**：
   - 严禁在讨论激烈峰值实时打断插话。
   - 触发器必须在“突发讨论”彻底回落至日常基准并度过“平息静默窗口（Quiescence Window）”后方可通知调度器。
2. **llmwiki 契约兼容**：
   - 生成的条目必须严格遵循本地 llmwiki 规范（具备 `Status:`, `Date:`, `Tags:`, 双链 `[[...]]`, 观点矩阵, 原句引证）。
   - 自动增量维护所属目录的 `index.md`（单行摘要）与 `log.md`（追加流水）。
3. **TypeScript 严格无 `any`**：
   - 严禁出现 `: any` 与 `as any`。外部传入未知数据统一用 `unknown` 并使用类型守卫。
4. **CDC 同步防腐**：
   - 修改模块公共方法或算法逻辑时，必须同步更新该模块的 `README.md` 与 `.context/STATE.md`。

---

## 3. 技术栈与运行契约

- **运行时**：Node.js >= 22 (ES2022 / CommonJS), TypeScript >= 5.7
- **包管理**：`pnpm` (结合 mise)
- **底层依赖**：`koishi` (peerDependency >= 4.18.0)
- **测试框架**：Node 原生测试运行器 (`node --test`)

## 4. 发布流程（硬约束，2026-11-23 事故后立）

- 顺序固定：`pnpm build` + `pnpm test` → `pnpm pack` 产物**直装服务器验证**（`yarn add <pkg>@file:/root/pk-test/<tgz>` + 重启）→ 交互/日志确认 → 才 `export-public.mjs` / push / 打 tag。
- 理由：tag 会触发 CI 发布到 npm，不可撤回；当天「边发边验」把两个缺陷版本（0.8.55 / 0.8.56）留在了 npm 上。
- 验证期版本号照常递增、不复用；服务器验证期用 `file:` 依赖，通过后 `yarn add <pkg>@<version>` 归一。
- 一次性部署脚本放 `tmp/`，验证完立即删除（不留在仓库）。

