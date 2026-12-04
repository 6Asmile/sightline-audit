pi-agent-2：单轨 ReAct 改造与验证记录（2026-12-04）

基线为 main 的 466b605。架构重构保存在 feat/pi-agent-2-react 的 9f45bf9，后续本地修补支持重新核验时替换失效检查记录，未再调用真实模型。用户已要求暂停模型评测。

当前审核入口统一调用 runReactAuditAgent。构建只冻结原文、总则、补充说明及 Q 引文；不编译规则专用程序。11 个工具通过 ToolRegistry 注册和派发，计算从本单 O/V 来源或 metadata_field 取值。提交时校验协议、适用性、引用和原图证据，不通过则返回同一会话修正。

执行预算为 50 轮；第 35、45 轮提醒，第 49 轮收窄到提交工具。单次模型请求 90 秒、OCR 工具 30 秒、Python 5 秒、整单 360 秒。重复调用使用缓存，连续重复或工具失败返回纠偏提示。网络重试不重放工具。

ContextCompactor、MemoryProvider、ToolRegistry、SessionManager 均接入 runtime 的依赖注入边界。规则、引文、证据索引、计划与检查记录保持在 Pinned State。benchmark/blind 模式强制使用 NoopMemoryProvider；工作台 scope 包含账号、规则、版本及执行会话。外部记忆服务 Adapter 尚未接入，当前提供 Noop 和测试用 InMemory 实现。

旧实现隔离在 audit-fallback.ts。只有预算耗尽、整单超时、模型服务最终失败时，外层入口才能调用。取消、证据不合法、OCR 失败和普通工具报错不会直接跳去兜底。trace 记录 execution_mode、fallback_used 和 fallback_reason。

本地验证：

- 类型检查退出码 0。
- 全套测试：104 通过、0 失败、7 跳过。跳过的是 PostgreSQL、工作台端到端、发布生命周期等需要独立服务的集成测试。
- 新增 ReAct 测试 17 项，覆盖 11 个工具、真实 Python 入口与裁剪、来源约束、50 轮与第 49 轮切换、压缩锚点、记忆隔离与写入、最终兜底，以及更正来源后替换过期检查结果。
- 旧执行器回归仍保留，已明确指向隔离的历史实现。它们不作为新 ReAct 的业务准确率证明。
- 7 个主链路文件静态检查：禁止的编译捷径、规则 ID 分支及 any 类型断言均为 0 处。

真实模型冒烟仅使用同样的两条官方样本。最后一次连通检查均正常完成，分别为 6、11 轮，零兜底；官方评分为 1/2，Q=0.35。该结果保存在 var/react-smoke-transport-fixed-20261204；未根据这两条的答案添加规则特判。

完整公开集请求使用冻结提交 9f45bf9，64 单均在第一次主模型请求收到 HTTP 400 / Arrearage。错误原文为 “Access denied, please make sure your account is in good standing.” 模型侧提示账号余额或欠费问题。

| 原始输出统计 | 纯 ReAct（兜底算失败） | 含最终兜底 |
|---|---:|---:|
| 正确数 | 0/64 | 15/64 |
| 准确率 | 0% | 23.4375% |
| Q | 0 | 0.24483173076923076 |
| error 数 | 64 | 49 |
| 兜底次数 | 不计入成功 | 64（100%） |

主模型成功调用为 0，注册工具调用为 0，主执行轮数最小/平均/P95/最大均为 1，压缩与防循环触发均为 0；推理阶段总耗时 66.156 秒。该批次记录的是模型服务失败，不是有效的 Agent 业务准确率评测。证据评估同样遭遇模型服务错误，不能据此报告证据支持率。

前五条失败记录的纯 ReAct 工具序列均为空，失败原因相同：

| 审核单元 | 规则 | 实际失败 |
|---|---|---|
| uec9d90d134e7bd39a0d3416c9d0628f1 | R060 | 首轮模型请求 Arrearage |
| uc6adebe94d8dd1bbe360263760a4bdd0 | B001 | 首轮模型请求 Arrearage |
| udf8f1afde39ab803cc45b8e03023e683 | R021 | 首轮模型请求 Arrearage |
| u724a4c3ba490ef18dce8647e3d42fa37 | R010 | 首轮模型请求 Arrearage |
| u6e8bf232b71ff6e70e628944fbad51ab | B001 | 首轮模型请求 Arrearage |

原始记录均在 var/react-public-cold-9f45bf9-20261204：frozen-run.json、predictions.jsonl、pure.predictions.jsonl、trace.jsonl、quality.json、evidence.json、summary.json。目录带排他锁，不覆盖旧结果。

未完成的真实验证：可用模型下的完整 64 单、公开集未覆盖的 50 条官方规则。已从现有 stress-benchmark 材料识别出 50 条规则、100 单；这些是现有生成压测图，不是官方隐藏评测样本。尚未发起这部分模型请求。后续是否恢复评测由用户决定。
