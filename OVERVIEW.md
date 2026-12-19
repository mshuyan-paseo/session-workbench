# 会话工作台

版本 0.1.0，需要 Paseo 守护进程与客户端 0.21.5 或更高版本（清单要求 `>=0.21.5`；SDK pin 对齐 `0.22.0`，devDependency 与 lock 一致，宿主编译门禁三方版本全等）。桌面端（电脑客户端与浏览器 Web）与移动端通用。

会话工作台把三个会话级能力整合为一个统一跨平台插件：会话目标胶囊、需求清单、聊天批注。其余舰队插件保持独立。本插件替代旧 `chat-annotations`（v0.5.0）与 `requirement-checklist`（v0.4.0），旧数据无损迁移、旧工具名完全兼容。

## 会话目标胶囊

会话处于目标模式时，输入框上方显示极简「目标 · 摘要」胶囊（图标 Target，单行截断）。点开面板可见目标全文、状态、当前 Provider/模型与续跑次数（如「已续跑 2/30」）：

- 编辑目标：原地多行输入，「保存后立即通知会话按新目标执行」开关默认开启；保存经串行事务写入 `agent.metadata["session-workbench-goal"]`（revision+1），开启通知时服务端经官方 `send` 发送权威目标变更消息（唯一 messageId，steer）。
- 删除目标：危险按钮 + 二次确认；确认后彻底退出目标模式并取消待发续跑；若会话正在运行，同步发送退出指令（告知 AI 用户已删除目标，若处于 Antigravity `/goal` 循环立即停止并输出 `<!-- GOAL_CANCELLED -->`）。
- 删除/完成/取消/归档后胶囊立即隐藏；失败在面板内展示脱敏错误，绝不吞错。
- 目标由 AI 经核实自启时（`origin: "ai-verified"`），面板如实显示「由 AI 按你的指令启动」与脱敏后的用户原话摘录（截断 200 字）；用户设置与旧文档不显示来源行。

目标模式入口：原生 `/goal <目标>`（Antigravity 等支持原生 goal 的 Provider，`/goal clear` 或 `/goal cancel` 退出）；Command Center「设置会话目标」与面板编辑适用于所有 Provider（Claude/DSH 等无原生 `/goal` 的会话）；AI 经核实自启——用户在最新消息里明确要求以目标模式运行时，AI 可调用 `session_goal_start`（见下）。新建目标同样透传界面默认勾选的「保存后立即通知会话按新目标执行」开关：勾选时发送唯一 messageId 的启动通知让空闲会话立即按新目标执行，关闭则仅保存胶囊；通知发送失败按「目标已保存，但通知发送失败」明确报错。

AI 经核实自启（`session_goal_start`）：交互式根会话始终注入该工具与简短提示。调用必须携带目标全文 `text`（1–8000 字）与用户原话片段 `userQuote`（4–500 字）；插件用程序核实三件事——原话统一空白后逐字出现在最近一条用户消息中（与 /goal 识别相同的 tail wholeTurns 读取）、原话含「目标模式」/`/goal`/`goal mode` 之一（不区分大小写）、调用方是交互式根会话（子会话/后台一律拒绝）——任何一项不过或读取失败都返回直白中文拒绝原因且不写入任何数据。通过后沿用 set 事务创建或整体替换目标（revision 递增），记录来源 `origin: "ai-verified"` 与脱敏截断的原话摘录；不发送 set 通知（AI 正处回合中），回合结束后由统一 reconcile 照常接管续跑。

跨 Provider 持续执行：目标持久化在代理 metadata，切换 Provider 或模型后只要目标仍 active 就继续目标模式。每次打开交互根会话始终注入 `session_goal_start` 与简短启动提示；目标存在时另注入权威规则（胶囊最新目标全文为唯一权威，高于任何历史或 Stop hook 旧文本；未全部实测验证完成前不提前停止；等待子会话/后台工作正常挂起不误判完成）并按宿主 capabilities 附带 `session_goal_complete` / `session_goal_cancel` 工具。真实 Provider 切换后短延迟（默认 1500ms）检查会话空闲且无等待工作即接力续跑；回合完成（仅 completed，绝不在用户 Stop 的 canceled 或 failed 时）且非原生 antigravity 同段时通用续跑，原子递增续跑计数，达到上限（默认 30）自动停止。插件一旦接管续跑即清空原生段标记，后续回合持续负责（不会因模型名再次相等而静默停跑）。等待判定以真实宿主契约为准：`snapshot.waitingOn/localWaitingOn`（等待远程/本机子会话回调时 status 仍 idle、本机列表查不到远程子会话，waitingOn 才是权威）与 `backgroundWork.count`、labels 子会话列表三重检查，任一有等待即不催促。AI 回复输出 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 自动关闭目标；标记检测先剥离围栏代码块、缩进代码与行内代码，AI 在解释规则或代码示例中引用标记不会误关闭正在进行的目标。所有续跑消息携带唯一 messageId（agentId+action+revision/turnId+随机后缀），绝不触发宿主判重冲突；后台 Promise 统一捕获脱敏记录，零 unhandledRejection。

离线 /goal 不丢失：插件不在线期间输入的原生 `/goal` 不会被记录。插件启动扫描与会话重开（`agent.open.before` reason resume/create）时，对没有目标文档的交互式根会话回查时间线最后 N 条用户消息（默认 50 可配置，有界分页）：最后一条 `/goal <文本>` 且其后没有完成/取消标记（代码块包裹的不算）就补建目标（来源 user）并按统一 reconcile 恢复；最后一条是 clear/cancel、其后出现完成/取消标记、或会话已有任何目标文档（含已完成/已取消/已删除）一律不动，绝不复活用户删掉的目标。回查失败只记脱敏日志，不阻塞会话打开。

切号重启恢复（2026-12-20 线上实测）：`agy` 本地会话 DB 无独立 `/goal` 持久化表，原生 `/goal` Stop hook 存于进程内存，会随 `antigravity-accounts` 切号（server restart）丢失。因此同 Provider 发生切号重启/会话重开（`agent.open.before` 且目标仍 active、`reason` 为 `resume` 或 `create`）时，引擎立即清空 `nativeGoalProvider`（不再指望 agy 内存 Stop hook），由插件统一接管短延迟空闲接力检查与 `agent.turn.after` 回合续跑；重开后运行中/已有新轮排队/等待子会话或后台工作时同样保守不催促。

## 需求清单（完整继承 requirement-checklist）

交互式根会话自动注入 `requirement_upsert` 与 `requirement_list` 工具（工具名与 cross-host-orchestrator 等提示词 100% 兼容；后台/子会话/非交互不注入，尊重宿主工具策略）。用户陆续提出的需求自动归集、按 R1..Rn 编号合并覆写为最新唯一要求、状态实时流转（pending/in_progress/waiting/done/cancelled），整批校验一次写入，防止长会话遗漏与前后矛盾。

输入框上方「需求 · X/Y」胶囊（全完成/全取消/只剩待确认各有口径），点开面板按原生任务轨道几何展示：waiting 待确认醒目、单条手风琴展开进展备注、未完成项手动标记完成/取消、已结束项一键清理（清理到 0 胶囊自动收起）。视图经官方 useAgent 原生响应式读取，宿主广播全端同步，守护进程重启水合后自动恢复，绝不串会话。

无损双键兼容：优先读新键 `session-workbench-requirements`，新键不存在时无缝回退旧键 `requirement-checklist`；首次写入迁至新键，旧键原样保留可安全回滚。极早期 `PASEO_HOME/plugin-settings/requirement-checklist` 文件账本继续一次性无损迁入（已有新/旧键跳过绝不覆盖、损坏隔离、失败幂等重试、旧文件原样保留）。

## 聊天批注（完整继承 chat-annotations）

桌面/浏览器选中聊天文字右键「批注」写问题；原文高亮与图标可改可删；全部待发送批注维护成一个官方汇总附件（`<chat-annotations>` 块）随原输入框发送，正文可留空；发送与发送后清理由 Paseo 完成，手动移除附件同步清空草稿。动态 CommonMark 围栏（按原文最长反引号序列加长）与结束标签中和保证引用内容永远是数据；流式漂移按四级安全回退重定位；聊天窗格联合锚点缺失或无法唯一归属时降级手动引用并经 `web.annotations.diagnostic` 上报结构化诊断（仅原因码/匹配数，不含选区文字）。`Mod+Shift+A` 与 Command Center 可达；操作失败走官方 useToast 桥。

手机端：完成回复下方「批注」入口，流式消息完全跳过；长按选字原生菜单「批注」项。**披露（与旧插件一致的已批准例外）**：原生选区菜单注入依赖少量私有运行时表面（React 内部实例句柄、Fabric 属性接口、宿主 Markdown 选区菜单属性），隔离在单一原生专属文件并带特性检测——缺失/形状不符/注入失败时静默降级，不影响渲染、选区与发送，用户仍可用消息「批注」按钮与手动引用；降级只记一条脱敏警告并经 RPC 上报主机日志。桌面端与其余手机端能力均基于公开插件 API。Command Center「手动添加批注」列出本机在线会话粘贴引用创建。

未发送草稿统一保存在连接主机（`plugin-data/session-workbench` 下按会话隔离的 v2 存储），PC/浏览器/手机经官方订阅 `annotations.state.watch` 实时同步；快照携带 epoch 与单调 seq，重启/乱序不回退旧状态；写入失败不保存并原样显示错误。归档保护：`workspace.archive.before` 先警告未发送草稿阻止非强制归档（低于 0.22.0 宿主优雅降级），用户确认后才由 `agent.archive.after` 清理；启动清扫只清理宿主明确确认归档（archivedAt）会话的草稿，不完整遍历零删除。

草稿无损迁移：新目录尚无草稿而旧 `plugin-data/chat-annotations-mobile`（兼容极早期 `chat-annotations`）存在草稿时，启动自动只读拷贝迁移；严禁删除旧目录，确保可安全回滚；新目录已有数据绝不覆盖。

## 共享基础设施

- `shared/sanitize.ts`：全插件唯一日志脱敏限长入口（Bearer、URL 凭据、敏感键值、≥32 位秘密串先脱敏再限长 200 字符）。
- `server/metadata-tx.ts`：按 agentId 串行的 MetadataTransactionManager，目标与需求共享，事务内新鲜读、只改本模块键、写回；单次失败不毒化队列。
- 统一入口合并同名钩子（agent.open.before / turn.before / turn.after / archive.after / workspace.archive.before 各注册一次），返回完整幂等清理：全部钩子解除函数（含 workspace.archive.before）纳入 cleanup，重载/停止零泄漏。

## 数据与边界

目标与需求数据存放于官方代理 metadata，随代理存亡，卸载插件不丢数据；批注草稿存放于主机 plugin-data。本插件零运行时依赖（全部 SDK 引用由宿主外部化），不触碰网络配置，不安装/重载其他插件。原始需求档案与测试绑定见 `REQUIREMENTS.md`（遵循 `paseo-island/requirements-spec.md`）。

## 开发与验证

```powershell
npm.cmd run typecheck
npm.cmd run build:check
npm.cmd test
node scripts/check-host-compile.mjs . --managed-install
```

`npm test` 串联：node 原生单测（批注继承套件 + 目标引擎/事务/脱敏/迁移）、vitest 需求套件、G2 UI 结构门禁（GoalPanel/RequirementPanel/批注胶囊与编辑弹窗）、verify:ui（真实 Chromium 浏览器 E2E + 原生 React 生命周期）。
