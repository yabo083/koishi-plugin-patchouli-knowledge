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
