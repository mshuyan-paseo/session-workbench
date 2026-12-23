# 会话工作台 — 原始需求档案

- 插件 ID：`session-workbench`
- 最后更新：`2026-12-23`（派单 158：根治测试页面 RN 样式与 Lucide 图标失真，新增 R50「等待用户确认」第一段 REQ-26，不碰 goal 目录与灵动岛）
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：会话目标胶囊可见、可编辑、可删除
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`paseo-island/dispatch-52-session-workbench.md` 第 2/§1 节；2026-12-20 用户实机反馈「当前目标胶囊没有看到编辑，暂停继续，删除等功能只能看到目标文字」，要求参考 Codex 做目标时的功能面板重做，`paseo-island/dispatch-74-sw-codex-panel-and-pause.md`；2026-12-20 用户实机反馈点击「编辑」白屏、「完成」与「删除」功能重复，`paseo-island/dispatch-79-sw-edit-fix-and-real-ui-e2e.md`；2026-12-21 用户确认 R36 目标面板官方 Markdown 渲染并移除面板编辑，`paseo-island/dispatch-106a-r36-sw-markdown.md`）
- 原始需求：会话处于目标模式时，输入框上方显示极简目标胶囊；点开能看到目标全文、状态、当前 Provider/模型与续跑次数；用户可以原地编辑目标（保存即更新胶囊，默认立即通知会话按新目标执行，也可关闭通知），也可以删除目标（二次确认防误触；删除即彻底退出目标模式，正在运行时同步通知 AI 终止循环）；删除/完成/取消/归档后胶囊立即隐藏；操作失败在面板内看到脱敏错误信息。派单 74 用户增补：面板必须提供编辑、暂停/继续、标记完成、删除的完整功能按钮（参考 Codex 目标功能面板，用本插件方式实现），长目标文本绝不可把操作按钮顶出弹层裁切边界。派单 79 用户修订：① 点击「编辑」绝不可白屏（移动端底抽屉静态测高下根容器 flex:1 塌陷根治）；② 「完成」与「删除」功能重复（都停止循环、隐藏胶囊、运行中通知 AI 停止），面板移除「完成」按钮，仅保留编辑/暂停·继续/删除三正交按钮（Codex 目标命令只有 set/pause/resume/clear 四个正交操作，Paseo 0.22.1 app.asar 核实无单独「完成」命令）；服务端 complete RPC 与 AI session_goal_complete 工具保留向后兼容。派单 79 批注 2 修订：退出目标按钮统一改名为与 Codex 一致的「清除」（accessibilityLabel「清除会话目标」，红色危险态与 Trash2 保留；二次确认文案「清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？」；确认按钮「确认清除」/取消「取消清除」）；服务端 action delete 与历史 status deleted 不变保向后兼容。批注 1 修订：白屏已在手机端实证、电脑端尚未测过，要求桌面与移动两端全部操作与边界充分测试（空白禁用保存/返回不丢原目标/保存失败保留草稿/暂停继续切换与失败/清除确认链路/加载与错误态无塌陷/需求面板折叠展开关单清理）。派单 106-A（R36，2026-12-21 用户确认，`paseo-island/dispatch-106a-r36-sw-markdown.md`）修订：① 目标面板查看态改经 Paseo 官方 `<Markdown>` 组件渲染 `goal.text`；② 彻底移除面板「编辑」按钮与原地编辑态，顶部仅保留「暂停/继续」与「清除」，后续修改目标直接在对话里让 AI 调整（或经 Command Center 全屏编辑屏）；③ Command Center `GoalEditScreen`/`GoalEditor`/`useGoalEditorState`（含 SW-1 baseText 防丢草稿）与服务端 `goalControlRpc` `update` 动作完整保留（协议向后兼容）；④ `shared/goal/prompt.ts` 唯一权威常量 `GOAL_MARKDOWN_FORMAT_RULE` 统一接入启动提示、权威规则 6 更新指引与 `session_goal_start`/`session_goal_update` 工具描述（极简 Markdown 排版，零裸 /goal）。
- 验收场景与真实宿主契约：
  1. 真实宿主中目标持久化于 `agent.metadata["session-workbench-goal"]`，客户端经官方 `useAgent` 原生响应式读取，宿主写入广播后 PC/移动端胶囊同步更新，守护进程重启水合后自动恢复；编辑经 RPC 串行事务 `revision+1`，默认通知经 `paseo.agents.ref().send` 携带唯一 `messageId`（`session-workbench:goal-update:<agentId>:<rev>:<nonce>`）与 `activeTurnBehavior: "steer"`；新建目标（set）同样透传界面默认勾选的通知开关，`notify: true` 时按派单 67 语义收口：新建发唯一 `messageId`（`session-workbench:goal-set:<agentId>:<rev>:<nonce>`）启动通知，替换已有生效目标发变更通知（`goal-update`），缺省/false 仅保存，发送失败按「目标已保存，但通知发送失败」明确报错。
     目标创建入口自派单 63 起含面板/Command Center set 与 AI 经确定性边界核实的 `session_goal_start` 自启（REQ-18）；面板 set/update/delete 行为不变，AI 自启额外携带 `origin/rationale/triggerMessageId` 来源字段（旧文档按 user 处理）。
  2. 清除（面板按钮名，批注 2；RPC 仍为 `action: "delete"`）时若会话 `status === "running"`，同步发送唯一 `messageId` 的退出指令（含 `<!-- GOAL_CANCELLED -->` 指引）；空闲清除不发指令；任何待发续跑定时器被取消；面板写操作有互斥锁，失败展示脱敏错误不吞异常。
  3. 派单 79 / 83 / 106-A 面板结构（派单 79 根治编辑白屏 + 批注 2 改名「清除」+ 派单 83 根治移动端下滑反弹无法滚到底部 + 派单 106-A 官方 Markdown 渲染并移除面板编辑，对齐 Codex 与宿主 `MenuSurface` `maxHeight: 440, overflow: hidden` / 底抽屉 80% 屏高裁切边界）：外层容器按 Paseo v0.22.1 官方原始画布弹层双态契约（`popover.tsx:64-67`、`menu-surface.tsx MenuSheetCanvasBody`、`menu-sheet-layout.ts resolveSheetCanvasScrollContentHeight`、`bottom-sheet-scope.tsx getScrollStyleSizing`）——有 `goal`（查看/确认清除双态均挂载纵向 `ScrollView`）时 `flex: 1, minHeight: 0`，由宿主明确高度约束、弹性滚动器 `flexible=true` 可滚到底；`!goal`（加载/错误态，无 `ScrollView`）时 `flexShrink: 1, minHeight: 0`，绝不使用 `flex: 1`（静态自动测高 `rawStaticMeasure { flexShrink: 0 } + rawSheetBodyClipped { flexShrink: 1, minHeight: 0, overflow: hidden }` 无确定高度，Yoga 下 `flex: 1` 即 `flexBasis: 0` 塌陷为 0px 白屏）；无硬编码 `maxHeight`。派单 83 根治：旧 `flexGrow: 0` 滚动器在短目标动态贴合后锁入 `intrinsicScrollHeight`（`bodyTruncated`），更新为长目标时宿主切 `rawStaticMeasure` 无界测高、`scrollLayoutHeight===scrollContentHeight`（可滚余量 0）、外层 80% 屏高 `overflow: hidden` 裁切 → iOS 仅弹性回弹无法滚到底；改 `flex: 1` 后 `intrinsicScrollHeight=false`、`flexible=true`，长目标在正文区内滚动到底。查看态（派单 106-A 起面板只读）：顶部固定操作区（`flexShrink: 0`）承载状态/进度行（执行状态含停止原因 + 已续跑 n 次）与两正交按钮——暂停/继续互斥主控（`Pause`/`Play`：`paused` 或 `stalled` 显示「继续」调 `resume`，否则显示「暂停」调 `pause`）、清除（`Trash2` 红色危险态，accessibilityLabel「清除会话目标」；二次确认在顶部操作区原地展示，文案「清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？」，确认按钮「确认清除」accessibilityLabel「确认清除会话目标」、取消「取消清除」）；「编辑」按钮与原地编辑态彻底移除（修改目标直接在对话里让 AI 经 `session_goal_update` 调整，或经 Command Center 全屏编辑屏），面板任何状态零 `TextInput`、零保存按钮、零通知开关；错误提示位固定在操作区下方、`ScrollView` 上方；中间可滚动正文（`ScrollView flex: 1, minHeight: 0` + `contentContainerStyle={{ paddingBottom: 4 }}`，绝不设 `flexGrow: 1`，无固定 maxHeight，由宿主 440px / 80% 屏高统一约束）经官方 `<Markdown>`（`@getpaseo/plugin/client/ui`，`MarkdownProps = { children: string }`）渲染 `goal.text`，`###` 小标题/`- ` 列表项/`**加粗**` 块级排版由宿主主题/选区/链接行为承载（派单 91 精简不变：滚动正文区仅承载目标全文，不展示 AI 来源与修订历史；来源/理由/历史仅服务端 metadata 留痕供审计）；底部紧凑元信息行（状态 · Provider · 模型，`flexShrink: 0`）。2000/8000 字长目标（含 8000 字长 Markdown）操作按钮在组件树中严格位于 `ScrollView` 之前、永不被裁切。查看/确认清除双态骨架（派单 106-A：面板编辑退役，派单 86 原地就地编辑历史仅保留于全屏编辑器）：双态始终渲染同一棵三段骨架——顶部固定区（`testID goal-panel-header`，`flexShrink: 0`：第一行状态/进度行原位保留 + 第二行同一排按钮槽统一 `minHeight compact?36:28`、`flexDirection row / flexWrap wrap / alignItems center / gap`）→ 中间同一个 `ScrollView` 实例（`testID goal-panel-scroll`，`flex: 1, minHeight: 0`，`keyboardShouldPersistTaps="handled"`，切态零卸载/零重挂载 `hasScrollView` 恒 true，`contentContainerStyle` 仅 `paddingBottom: 4`、双端绝不设 `flexGrow: 1`）→ 底部元信息行（`testID goal-panel-meta`，`flexShrink: 0`，双态原位保留）。确认清除态仅把按钮槽原地切换为「确认清除/取消清除」，官方 Markdown 正文保持挂载；顶部 `accessibilityRole alert` 错误位统一脱敏展示暂停/继续/清除失败。面板任何状态零 `TextInput`、零保存按钮、零通知开关（反向锁定测试）；远程 revision 更新经宿主广播即时刷新 Markdown 正文，只读面板绝不发送 update RPC。全屏 `GoalEditScreen`/`GoalEditor`/`useGoalEditorState`（含 SW-1 baseText 防丢草稿、通知开关默认开启、空白/纯空白禁用保存、保存失败脱敏报错且草稿不丢）完整保留零回归；仅供面板 enterEdit 使用的 `reset` 入口随面板编辑退役一并移除，hook 其余契约零改动。「完成」按钮移除（与「清除」功能重复，Codex 四正交操作 set/pause/resume/clear 无单独完成命令）；服务端 `goalControlRpc` `complete` 动作、`action: "delete"` 与历史 `status: "deleted"`、AI `session_goal_complete` 工具（含 R24 未闭需求守卫）保留，协议与旧数据向后兼容。批注 1：以上全部操作与边界（含暂停/继续连续切换与 RPC 失败脱敏不崩、加载态与清除失败错误态桌面/移动双端无塌陷且错误与关闭按钮可见）在桌面 AnchoredSurface 与移动 BottomSheetScope 双测高真实浏览器 E2E 中完整覆盖。
  4. 派单 74 暂停/完成通知（服务端行为保留，派单 79 后面板不再暴露「完成」按钮，complete 仅经 AI 工具/RPC 调用）：`pause` 仅生效目标可暂停（事务内新鲜读核实，无生效目标直白中文拒绝），写 `loop stalled/user_paused` 并立即取消全部定时器与确认标志；实时快照 `running` 时同步发 `buildGoalPauseMessage()`（`goal-pause` 唯一 messageId，ref=revision），发送失败统一脱敏报错「目标已暂停，但暂停通知发送失败：…」。`complete` 关闭目标清空 loop 后，实时 `running` 时同步发 `buildGoalCompleteNoticeMessage()`（`goal-complete-exit`），发送失败脱敏报错「目标已标记完成，但结束通知发送失败：…」（与 delete 同型）；空闲均不发通知。全部新增文案零裸 /goal。
  5. 派单 100-C SW-1（audit-98-g2 建议修复根治）：Command Center「设置会话目标」打开的全屏编辑屏 `GoalEditScreen` 防丢草稿——仅按 `agentId` 键控（移除 `revision` remount 键）；远程 revision 更新（AI `session_goal_update` 或另一端编辑）到达时：① 草稿未修改（`draft === baseText`）静默同步最新正文并更新基线；② 已有未保存改动（`draft !== baseText`）保留用户草稿不丢弃，并显示温和中文提示「目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。」；本地保存成功后以保存正文刷新基线并清空提示。提示仅在全屏编辑器（`GoalEditorFields`）渲染；面板原地编辑（`GoalPanel`）布局与三态共用骨架零回归。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/engine.test.ts` :: `面板 set 创建目标`
  - `tests/goal/engine.test.ts` :: `set 通知：新建发启动通知；替换生效目标发变更通知（派单 67 语义收口）`
  - `tests/goal/engine.test.ts` :: `set 通知发送失败`
  - `tests/goal/engine.test.ts` :: `删除目标：运行中同步发退出指令`
  - `tests/goal/engine.test.ts` :: `complete/cancel 关闭目标并隐藏胶囊`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalEditScreen`
  - `tests/goal/engine.test.ts` :: `delete 退出指令发送失败：目标已删除且执行态清空，统一脱敏报错，后续无续跑（R2-G5-04）`
  - `tests/goal/pause.test.ts` :: `pause 写 user_paused 并取消全部待发续跑定时器；无生效目标拒绝`
  - `tests/goal/pause.test.ts` :: `pause 运行中发暂停通知（goal-pause 唯一 messageId）；空闲不发`
  - `tests/goal/pause.test.ts` :: `pause 通知发送失败：目标已暂停，统一脱敏报错`
  - `tests/goal/pause.test.ts` :: `complete 运行中发结束通知（goal-complete-exit）；空闲不发`
  - `tests/goal/pause.test.ts` :: `complete 结束通知发送失败：目标已标记完成，统一脱敏报错`
  - `tests/goal/prompt.test.ts` :: `派单 74：暂停/完成通知语义明确（暂停停续跑、完成停循环）`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单79：2000 字超长目标操作栏置顶`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：GoalPanel 查看态经官方 Markdown 渲染`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：含 ###/- /** 的 Markdown 目标原样传入官方 Markdown`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：面板只读反向锁定`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：面板仅 2 个正交按钮`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：查看/确认清除双态三段骨架`
  - `tests/browser.mjs` :: `派单106-A G1: 目标面板顶部操作栏仅 2 个正交按钮`
  - `tests/browser.mjs` :: `派单106-A G3: 查看态经官方 Markdown 块级渲染`
  - `tests/browser.mjs` :: `派单106-A G4: 面板只读`
  - `tests/browser.mjs` :: `派单106-A G5: 确认清除态骨架`
  - `tests/browser.mjs` :: `派单79 G6: 暂停→RPC pause`
  - `tests/browser.mjs` :: `派单79 G7: 清除→原地二次确认`
  - `tests/browser.mjs` :: `派单79 G8: 8000 字长目标`
  - `tests/native-ui.mjs` :: `派单106-A N1: 查看态官方 Markdown 渲染`
  - `tests/native-ui.mjs` :: `派单106-A N2: 短 Markdown 目标`
  - `tests/native-ui.mjs` :: `派单106-A N3: 确认清除态`
  - `tests/native-ui.mjs` :: `派单79 N5: 清除二次确认`
  - `tests/native-ui.mjs` :: `派单79 N6: !goal 加载态`
  - `tests/native-ui.mjs` :: `派单79 N7: 清除失败`
  - `tests/native-ui.mjs` :: `派单79 N8: goal 已空但退出发送失败`
  - `tests/native-ui.mjs` :: `派单83 N13: 8000 字长目标直接打开`
  - `tests/native-ui.mjs` :: `派单83 N14: 长目标四条路径`
  - `tests/native-ui.mjs` :: `派单106-A N15: 长 Markdown 目标 + 软键盘 300px`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单83：!goal 加载态/错误态根容器 flexShrink:1/minHeight:0`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单100-C SW-1: 全屏编辑屏远程 revision+1`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单100-C SW-1: 全屏编辑屏仅按 agentId 键控`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A SW-1: 面板只读零回归`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：全屏编辑屏关闭通知开关后保存 notify:false`
  - `tests/browser.mjs` :: `派单100-C G16: 全屏编辑屏远程 revision+1`
  - `tests/browser.mjs` :: `派单120-B G18 (SW-03): 清除目标保留 active:false/status:deleted/continuationCount:30 后打开全屏编辑屏——走设置会话目标与 action:set`
  - `tests/native-ui.mjs` :: `派单100-C N20: 全屏编辑屏远程 revision+1`
  - `tests/native-ui.mjs` :: `派单120-B N21 (SW-03): 清除目标保留 active:false/status:deleted/continuationCount:30 后打开全屏编辑屏——走设置会话目标与 action:set`
  - `tests/goal/engine.test.ts` :: `SW-03: control(update) 拒绝 active===false（已删除/已完成/已取消）与已归档文档，零写入绝不复活旧计数/旧来源`
  - `tests/ui-structure/goal.structure.test.tsx` :: `SW-03: 已关闭文档（active:false, status:deleted, continuationCount:30）下 goalViewFromMetadata 返回 null，GoalEditScreen 走 set，GoalPanel 渲染 R2-G5-04 错误关闭态`

### REQ-02：切换 Provider、模型或切号重启后目标模式持续执行

> **2026-12-23 派单 154-B R52 运行中远端等待缺口（优先于下方仅“计数掉0后/等待期间”复核口径）**：根因是 `reconcileNow` 的远端等待记录只在会话 `idle/closed` 执行；若本回合运行中先派出远端子会话（`waitingOn` 由0变为大于 `localWaitingOn`）随后主机断线、`waitingOn` 在回合结束前归零，则 `remoteWait` 从未落盘，正常 `completed` 后直接续跑；恢复后主机已 online但宿主 `waitingOn` 尚未回升的窗口也会因无候选主机记录而跳过探针。**改定**：① `onAgentUpdate` 在任何指纹去重/200ms去抖之前，对仍生效、未暂停目标的 running/initializing/nextTurnPending 原始快照且 `waitingOn>localWaitingOn` 立即启动捕获；`reconcileNow` 对 running/initializing 的同条件快照同样落盘（覆盖启动扫描/直接refresh）。捕获复用 `recordAuthoritativeRemoteHosts`/`patchGoal`，运行中只读 `paseo.hosts.list()` 写 `remoteWait` 事实，不排任何轮询/稳定期定时器；相同内容由 `sameJson` 判定不重复写 metadata。② 运行中原始快照入口不被去抖吞并；`onTurnBefore`/`onTurnAfter` 在读写回合事实前等待本会话已启动的捕获落盘，保证“先大于0又立即归0”的同一运行中回合也保留候选主机与 `connectedAt`。③ 候选记录只取已有候选和在线远端主机；若权威观测为正但目录读取失败、无任何可定位主机，则落 `unconfirmed:true`；若无在线候选但目录有未禁用离线/连接中主机，则具名落为 `connectedAt:null` 候选（仅此无法定位情形才使用离线候选，不把无关长期离线主机加入已有在线候选的等待）。④ 回合正常结束后沿用公开 `paseo.hosts.list()/client(serverId).agents.list({labels:{"paseo.parent-agent-id":agentId},includeBackground:true})` 核验记录主机：离线/目录或探针失败/重连稳定期未满/子会话 running或initializing或hasMore 均继续等待，无法核实落 offline或unconfirmed/childrenUnknown 不续跑；`unconfirmed` 无具名候选待目录恢复后先落为具名候选，再经同一探针确认无运行子会话才清除并续跑，绝不只因目录可读就放行。⑤ 从未记录远端等待的目标完全不调用 hosts接口；仅目录中存在离线主机而目标从未派出远端等待，仍按原有正常 completed 续跑一次。⑥ 新增4条先红后绿回归：运行中派出→离线→waitingOn归零→completed 零续跑、61秒/恢复窗口等待、子确结束恰一次；去抖合并窗仍保留事实；目录无在线候选落 unconfirmed/具名离线→恢复须探针；从未派远端子会话+无关主机离线零查询正常续跑。

> **2026-12-23 派单 154-B 旧文档入口迁移（优先于下方各注中关于旧 `loop` 只读换算/写入的描述）**：线上 ≤v0.2.1 把执行结论写在 `loop`，新版不再写该字段。① **唯一解析入口**：`shared/goal/contracts.ts normalizeLegacyGoalDoc`（`goalDocSchema` preprocess，服务端/客户端共用）在读取时一次性迁移旧字段并从结果删除 `loop`；`runtime.ts` 与 `engine.ts` 不再保留分散的旧 loop 兼容分支或写入 `loop:undefined`。② **换算表**：`stalled+user_paused`→`paused:true`；`stalled+user_stopped|max_continuations|turn_failed|quota_wait|send_failed|relay_missed|native_loop_lost|unknown` 等有效原因→`obstruction{reason,since}`；`stalled+agent_closed|agent_error`（旧版误把宿主实时状态当结论）丢弃结论且不得使文档整体解析失败，无可靠上一回合事实保持未知不自动续跑；不认识的旧原因安全归为 `unknown` 阻碍（空/缺失原因不造阻碍），未知/畸形 loop 状态只丢 loop，正文/历史/计数等全部保留。`waiting/resuming` 换算 `lastTurn{outcome:"completed",at:loop.since}`，`resuming` 另写 `continuationIntent{key:"legacy-resuming",...}` 确认窗口；`running/resuming` 且 `continuationCount>=maxContinuations`（无新 lastTurn 事实）换算 `obstruction max_continuations`，与旧 runtime 语义一致。③ **优先与幂等**：文档已有任一新版事实字段（paused/lastTurn/obstruction/continuationIntent/switchRelay 等）时以新字段为准，只丢残留 loop；不修改调用方原始对象，对迁移结果再次解析完全相等。④ **写入行为**：旧 paused 后真实用户普通消息、切模型/Provider/切号落定均不得解除暂停或续跑（只保留 `paused:true`，普通回合完成不耗次），只有显式 `resume`（或真实用户回合中 AI 明确要求继续的 `session_goal_update`）才解除；旧 `user_stopped` 单纯切模型/Provider/切号零接力并保留阻碍，真实用户下一条消息开始新一轮时按 145 口径解除，该轮正常结束后续跑。⑤ **测试样例**：`tests/goal/fixtures/legacy-goal-docs.json` 由 `git archive origin/main(24fc9b8)` 线上旧 `GoalEngine.control/writeLoop` 真实落盘生成（running/waiting/resuming + stalled 旧枚举 11 原因与 null），并收录 fix-154 两次真实隔离宿主 online-sw 原始文档快照；禁止用手写猜形状替代。
> **2026-12-23 派单 145 改定（设计四点五节第 8、9 条，优先于下方 143-B/R56 旧注中冲突内容）**：
> ① **手动停止的解除**：`onTurnAfter` 不再对真实用户回合跳过 `user_stopped`。真实用户消息开始新一轮时（`onTurnBefore` 判定入站为真实 `user_message` 且非等待中的自动回合）立即清除 `user_stopped`；该轮 `completed` 清零计数并清除受阻/无进展/上限后空闲续跑一条（含目标全文），`failed` 转受阻零续跑，再次 `canceled` 重新记 `user_stopped`；手动暂停仍只由用户点「继续」/显式继续解除。自主续跑、子会话通知/其他会话消息/定时任务/无入站消息的回合都不算用户操作，不清除 `user_stopped`。提示文案 `GOAL_STOP_REASON_HINT.user_stopped` 同步改为「直接发消息即可恢复：该轮正常结束后目标继续推进；也可以点「继续」立即恢复。」切换 Provider 后宿主带交接内容（handoff attachment + provider_switch 标记）的首条消息须由真实 0.22.2 宿主确认仍被识别为真实用户消息。真实宿主联调补充：`turn.before` 钩子可能早于实时快照切到 running，真实用户回合开始时除清 `user_stopped` 外同时清空上一回合的旧 `lastTurn`，避免同次 reconcile 再据旧 `canceled/failed` 把刚解除的停止原因写回（回归 `派单145-A7`）。
> ② **切号事实持久编号**：`switch-guard.json` 新增可选 `lastSwitch:{id:string,at:number}`（账号插件仅在确实换到另一账号且事务成功时更新，跨重启保留，不含账号信息）。`SwitchGuard.lastSwitch(provider, agentId)` 只读该持久编号（缺失/非法/非 antigravity 为 null；不因心跳陈旧/PID 退出丢失）。目标文档新增可选 `lastSwitchId`：编号变化且守卫空闲记一次真实切号（清故障类受阻、授予本次接力一次），守卫忙期间零发送且不更新基线；删除内存 `settledSwitch`/`guardLastStatus` 判定，不留两套。**派单146-S S-1 改定**：首次见到编号且目标尚无 `lastSwitchId` 不再一律只记基线——`lastSwitch.at` 不早于目标最近一次回合结果/受阻时间（`lastTurn.at` 与 `obstruction.since` 取较晚者；`lastTurn.at` 是回合结束时间）说明切号发生在其后，首次即按真实切号处理（写编号并 `applySwitchFact`，可清故障受阻并接力一次）；`lastSwitch.at` 早于它，或 `lastTurn`/阻碍两者都没有，才是升级前/守卫重建前的历史编号，只记基线不接力不清受阻。手动暂停/手动停止/上限/无进展等终态仍只记已处理编号不解除、不接力不计数。旧版账号插件无该字段时仅 `switching→idle` 不算切号，不接力，未确认的切换中断还原为真实上一回合结果（受阻/已停等用户）。规则7 仍成立：`quota_wait` 直接恢复 idle 且编号不变不算切换。
> **2026-12-23 派单 150-S（设计四点六，优先于下方旧“实时 error/closed 立即受阻/落盘 agent_closed、agent_error”表述）**：`closed` 仅表示会话未载入内存、`error` 仅旧回合失败镜像，均不是停止原因，不落盘为 `obstruction`（`agent_closed` 枚举/文案删除，旧文档 `agent_closed`/`agent_error` 解析只读兼容并丢弃重判）。`closed` 与 `idle` 同判定：`completed` 稳定满 10 秒（单一常量 `GOAL_CLOSED_STABLE_MS`）后重新读取仍 closed/未归档/条件成立才续跑一次；稳定期内归档/运行/dispose 均零发送且 dispose 清定时器；`failed`/`canceled`/暂停/上限/无进展照旧不续跑；本机子会话与已记录 `remoteWait` 在 closed 同样复核不丢。`error` 有未消费 `switchRelay` 或 `resumeRequestedAt` 时按 idle 判定（切换资格不得被挡住）；否则只现场显示受阻（优先 lastTurn 失败分类，否则 `agent_error` 只读不落盘）。任何发送前最终检查含未归档，已归档会话任何触发零发送且不被取消归档。阻碍写入改为事务内 fresh 的 lastTurn/switchRelay/resumeRequestedAt 与判定时一致且无已落盘阻碍才写，旧快照不覆盖新 `turn_failed`。任何回合开始即清除旧 `lastTurn`，运行中宿主被杀/未收到结束结果时重启不得沿用更早 `completed` 续跑。续跑次数上限规则不变（R57 仍在讨论）。
> **2026-12-23 派单 147-S（R52/R55/R56 根治，优先于下方旧“启动仅由首个 hook/RPC 触发”“暂缓才挂 per-agent watcher、释放后零轮询”表述）**：① **B-1 启动自举**：贡献完成后异步用官方 `@getpaseo/client` 0.22.2 lean client + 共享 `server/local-daemon-connection.ts` 解析本机 daemon，仅调用本插件内部 RPC `goal.wake`（处理器只 `bind(context.paseo)`，返回是否已绑定；不发送消息、不读写目标/会话元数据、不订阅）；该连接不得用于消息/会话读写以免合成续跑被当真实用户消息。任何 hook/RPC 先绑定即取消自举连接；成功即断开。失败/daemon 暂不可连按 0.5/1/2/5/10 秒后退避、之后每 30 秒；仅首次与每第 10 次失败记脱敏日志；不阻塞启动。`dispose` 取消定时器、abort 在途连接、等待 settle，零句柄零残留。`bind()` 内 `startObservation()/startupScan()` 首次失败同样有界退避重试，不能一次失败永久失效。② **B-2 切号常驻观察**：引擎绑定后对 provider 为 `antigravity`/`antigravity/` 且目标可见的会话仅保留**一个全局**守卫观察（`SwitchGuard.observe`），目录 fs.watch + 1500ms 轮询兜底、350ms 去抖；`lastSwitch.id` 变化或忙→空闲落定时对全部此类目标 reconcile 一次；出现目标才启动，最后一个目标关闭/归档/删除或引擎 dispose 即停轮询并闭合句柄；per-agent `watchAgent/unwatchAgent` 旧接口及其分支已彻底删除，只存在 observe 一套机制，GoalEngine 不再持有任何 per-agent 监听。单飞、去重、S-1 时间判定、每次切换至多接力一次、暂停记录 lastSwitchId 但不接力、手动停止/上限/无进展不解除均不变。
> **2026-12-23 派单 143-B 并入 R56（用户新增，design-goal-state-machine.md 四点五节；优先于下方旧注/旧条文中“切 Provider 或模型、切号落定不接力/只按 completed 续跑”的冲突内容）**：用户原话“Antigravity 自动切号、切换 Provider、切换模型，都不能让目标失效；不能自动延续时，要把目标重新设置进去”。切换只认确定事实：切号守卫由忙转落定；会话 Provider 与 `lastActiveProvider` 不同；模型与 `lastActiveModel` 不同（模型切换不重开会话，由 `agent_update` 状态更新识别）；单纯重开会话/宿主重启不算切换。规则：①目标正文、生效、暂停数据不变；②切换造成的 `canceled/failed` 记为切换中断（`lastTurn.interruptedBySwitch`），不记 user_stopped/受阻，切换期间零发送；③切换落定清除故障类受阻（额度/网络/Provider报错/进程退出/会话关闭/续跑发送失败/未送达），不解除手动暂停、用户手动停止、次数上限、连续无进展，不清零计数；④落定后由同一 `decide` 判定：实时运行/排队、等待子会话或等待用户不发，确实空闲且未完成才发送**恰好一条**带目标全文的 `goal-relay`，新会话 `open.before` 仍注入规则全文与 4 工具；⑤幂等键为 `switch:<本次切换id>:<turnId>`，不被切换前已续跑的同一 turnId 阻挡，重复事件/快速连续切换只按最终事实接力一次；⑥接力计入 `continuationCount`，反复切换受上限约束，切换后再次失败转受阻等下一次真实切换或用户；⑦全账号耗尽没有切成（`quota_wait` 直接恢复 idle）不算切换，保持受阻不自动续跑。
> **宿主源码核实（fix-143b/r56-host-cancel-evidence.md）**：运行中切 Provider 经 `interruptRunForSwitch→cancelAgentRunBefore(agentId,"switch")→cancelRun→session.interrupt()`，与手动 Stop `cancelAgentRun(agentId,"stop")→同一 session.interrupt()` 不传 cause；宿主与 Provider 对两者发出同一 `turn_canceled`（ACP/Claude 为 `reason:"Interrupted"`），落定等待者才可能带 `provider switched`；模型切换 `setAgentModel` 不主动取消，若 Provider 内部以 canceled 结束也是同一 reason。取消事件当时无法与手动停止区分，本引擎不用时间间隔猜测，也不事后把普通 user_stopped 覆盖为接力；仅对确定的守卫 switching 期间中断按切换中断处理。该不可区分边界如实列报告待主控。
> **2026-12-23 派单 143-B 改定（依据：design-goal-state-machine.md 主控定稿、dispatch-143-b.md §五）**：原“切号重启/重开空闲自动接力续跑”被状态机取代——是否续跑只看宿主 `agent.turn.after` 的上一回合结果事实与实时等待事实：仅上一回合 `completed`、目标生效未暂停/未停止/次数未用尽、且本机与远端均无等待子会话/后台工作时，由 `decide` 返回 `resuming/continue` 才发送一次；切换 Provider、切号重开、插件重启后若上一回合失败/中止/结果无法确认，一律不自动接力（受阻或状态未知）。旧文档 `loop.state` 只读兼容换算为事实，新写入不再保存运行/接力结论。以下旧验收条文中与本注冲突之处已被取代，保留原文仅作历史追溯。
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`paseo-island/dispatch-52-session-workbench.md` 第 3/§1 节；2026-12-20 用户增补切号重启续跑，线上实测 antigravity-accounts 切号 server restart 后 agy 原生 /goal Stop hook 丢失）
- 原始需求：只要目标仍存在，切换 Provider、切换模型、或切号重启/会话重开恢复后，会话继续以目标模式执行：新 Provider 自动承接最新权威目标；空闲时自动接力续跑，不需要用户重新下达目标；等待子会话/后台任务时不误催。
- 验收场景与真实宿主契约：
  1. `agent.open.before` 检测 `request.provider !== goal.lastActiveProvider` 的真实切换：记录待接力状态（钩子内不 await 对正在打开代理的写入）、清空 `nativeGoalProvider`、写 `loop.resuming`，短延迟（默认 1500ms，可注入时钟）后汇入统一 `reconcile(agentId, {kind:"open.before"})`：经 `refresh()` 确认会话 `idle`、目标仍 active、无等待工作才发送唯一 `messageId` 的接力指令并原子递增 `continuationCount`；首检仍在初始化则不发送，等宿主状态事件再次触发（不再「只检查一次」）。
  2. 同 Provider 切模型（`snapshot.model !== goal.lastActiveModel`）或任何 Provider（含 antigravity）回合完成后通用续跑。派单 67 单轨：废弃原生宽限让出特判，session-workbench 是跨所有 Provider 的唯一权威目标引擎，antigravity 回合结束同样由引擎立即接管续跑（不再等待 8s 宽限、不再写 nativeGoalProvider 标记）。
  3. 切号重启/会话重开（同 Provider `agent.open.before` 且目标仍 active、`reason === "resume" | "create"`）：agy 本地会话 DB 无独立 /goal 持久化、原生 Stop hook 随重启丢失，引擎立即清空 `nativeGoalProvider`，由插件接管短延迟空闲接力与 `agent.turn.after` 续跑；重开后运行中/新轮排队/等待工作时保守不催促。
  4. 派单 58 统一续跑决策：`relay`/`maybeContinue` 合并为单飞 `reconcile`，所有触发源（turn.after 任何 outcome、turn.before、open.before、启动扫描、宿主 agent_update 状态事件、手动 resume、有界重试、接力确认窗口）汇入；插件启动经 `startupScan` 分页扫描全部带目标会话、经官方 `agents.list({subscribe})` 观察接收状态变化（0.22.0/0.22.1 均无插件 status 钩子，故用官方观察而非轮询；0.22.1 钩子清单复核未变），覆盖 daemon/切号重启后内存态丢失。（派单 67 移除原生宽限期触发源。）
  5. 派单 73-A 定长续跑 messageId：真实 Paseo ACP/DSH 会把上一条消息的 messageId 包装为下一轮 turnId（`acp:<messageId>`），续跑 ref 不再拼接任意长度原始 turnId，统一为 `r{revision}-c{continuationCount+1}-{turnId sha256 前 8 位十六进制}`（turnId 为空时 `r{revision}-c{continuationCount+1}`）；续跑 messageId 恒定短定长（<120 字符，宿主 UUID agentId 下约 90 字符），绝不递归嵌套；`lastContinuedTurnId` 仍保存原始 turnId，同一回合防重机制完全保留。其余 sendGoal 调用（set/update/exit 通知与接力）ref 均为 `String(doc.revision)`，经核查无同类隐患。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/engine.test.ts` :: `R56 切换 Provider：上一回合 completed 也按切换接力（同 turnId 已续跑过不受阻）延迟发送一次并原子计数；不改写旧基线直到切换落定`
  - `tests/goal/engine.test.ts` :: `同 Provider 切模型`
  - `tests/goal/engine.test.ts` :: `非 antigravity Provider 回合完成`
  - `tests/goal/engine.test.ts` :: `antigravity 同段回合结束由引擎统一续跑（派单 67 单轨，无原生宽限让出）`
  - `tests/goal/single-track.test.ts` :: `单轨：antigravity /goal 创建不写原生段，回合结束引擎立即续跑（无宽限等待）`
  - `tests/goal/single-track.test.ts` :: `单轨：antigravity 连续多回合持续续跑，不再依赖原生段判定`
  - `tests/goal/reconcile.test.ts` :: `reconcile 单轨：antigravity 回合结束由引擎统一接管，无原生宽限等待`
  - `tests/goal/reconcile.test.ts` :: `reconcile 旧文档兼容：native_loop_lost 阻碍在真实用户回合正常结束后清除并接管`
  - `tests/goal/single-track.test.ts` :: `旧文档兼容：nativeGoalProvider antigravity / native_loop_lost 无损解析并被引擎接管`
  - `tests/goal/engine.test.ts` :: `切号重开：上一回合 completed 事实在位时 resume 重开延迟接力续跑并原子计数`
  - `tests/goal/engine.test.ts` :: `切号重开：reason create 在 completed 事实在位时同样延迟接管；运行中重开不催促`
  - `tests/goal/engine.test.ts` :: `切模型续跑：插件接管后连续多回合持续续跑并清空原生段`
  - `tests/goal/reconcile.test.ts` :: `reconcile open.before：首检仍初始化不发送；拿到 idle 实时事实后按上一次 completed 正常续跑`
  - `tests/goal/reconcile.test.ts` :: `reconcile 启动扫描：只有持久化事实为上一回合 completed 才续上；结果无法确认不猜不续跑`
  - `tests/goal/fingerprint.test.ts` :: `指纹纳入宿主工作字段：waiting → backgroundWork.count 1→0 自动续跑恰好一次`
  - `tests/goal/fingerprint.test.ts` :: `指纹纳入宿主工作字段：waiting → waitingOn 1→0 自动续跑恰好一次`
  - `tests/goal/fingerprint.test.ts` :: `指纹严格区分 undefined 与 0：waitingOn 缺失→0 同样触发 reconcile`
  - `tests/goal/fingerprint.test.ts` :: `指纹去重防反馈环：续跑后仅 metadata 自写入（状态/工作字段不变）不重复续跑`
  - `tests/goal/mid-session.test.ts` :: `真实 ACP 回环：5 轮续跑 messageId 定长 ≤120、无二次嵌套、lastContinuedTurnId ≤128、防重仍有效（派单 73-A）`
  - `tests/goal/r56-switch-continuation.test.ts` :: `派单145-B4（R57改）旧版账号插件无 lastSwitch：仅 switching→idle 不算切号/零接力；取消已停，失败按临时错误等待重试`
  - `tests/goal/r56-switch-continuation.test.ts` :: `派单145-B2/B5/B6 基线不接力；守卫忙时忽略新编号且不写文档；空闲后仅处理一次、重复事件与重启不重发`
  - `tests/goal/r56-switch-continuation.test.ts` :: `派单145-B7/B8 重启后补判新编号：故障受阻清一次并接力；手动暂停/手动停止/上限/无进展不解除；快速多次按最终编号一次`
  - `tests/goal/r56-switch-continuation.test.ts` :: `146-S/S1-① 从无编号到运行中首次切号：取消被识别为切号中断而非用户停止，落定清阻碍并接力一次`
  - `tests/goal/r56-switch-continuation.test.ts` :: `146-S/S1-② 从无编号到额度失败受阻后首次切号：清额度阻碍并接力一次`
  - `tests/goal/r56-switch-continuation.test.ts` :: `146-S/S1-③ 升级后首次读到早于最近回合/受阻的历史编号：只记基线，不接力不清阻碍`
  - `tests/goal/r56-switch-continuation.test.ts` :: `146-S/S1-④ 空闲正常结束后首次切号：原普通续跑保留，本次切换另发且只发一条接力`
  - `tests/goal/r56-switch-continuation.test.ts` :: `146-S/S1-⑤ 重启后补判：无 lastSwitchId 的切号中断 + 已落定较新编号，重启只接力一次`
  - `tests/goal/r56-switch-continuation.test.ts` :: `146-S/S1-⑥ 手动暂停下首次较新编号：记录已处理但保持暂停、零接力零计数`
  - `tests/goal/r147-bootstrap-observer.test.ts` :: `147-S/B1-S1 有界退避：0.5/1/2/5/10 秒后每30秒；仅首次与每第10次记脱敏日志；成功停`
  - `tests/goal/r147-bootstrap-observer.test.ts` :: `147-S/B1-S2 stop/dispose 取消退避定时器并等待在途 attempt；之后零新尝试零定时器`
  - `tests/goal/r147-bootstrap-observer.test.ts` :: `147-S/B1-S3 自举只调用内部 goal.wake：首次失败退避恢复；成功 bind 一次、扫描一次、不读写会话/不发消息`
  - `tests/goal/r147-bootstrap-observer.test.ts` :: `147-S/B1-S4 hook 先到：立即绑定一次、取消在途自举并中止信号；后续 wake 不再重复扫描`
  - `tests/goal/r147-bootstrap-observer.test.ts` :: `147-S/B1-S5 自举在途时 dispose：同步取消定时器、abort 连接、在途 settle 后零句柄零尝试`
  - `tests/goal/state-machine.test.ts` :: `派单145-A7 真实宿主时序回归：turn.before 时实时快照尚未变 running，不据旧 lastTurn=canceled 重新落盘 user_stopped；完成后照常续跑`
  - `tests/goal/r37-switch-guard.test.ts` :: `派单145-B1: lastSwitch 可选持久编号——缺省/旧写入器返回 null，合法对象原样读取，非法形状 fail-open，非 antigravity 不读`
  - `tests/goal/legacy-goal-migration.test.ts` :: `154-B 夹具来源：来自线上旧版 24fc9b8 的真实写入输出，覆盖旧版全部 loop 状态与旧原因`
  - `tests/goal/legacy-goal-migration.test.ts` :: `154-B 唯一入口迁移：全部旧版状态×原因换算为新字段、去掉 loop、保留正文/历史且幂等`
  - `tests/goal/legacy-goal-migration.test.ts` :: `154-B 线上旧版 agent_closed/agent_error 不再消失：未知可见、正文历史完整、更新后无 loop`
  - `tests/goal/legacy-goal-migration.test.ts` :: `154-B 旧 paused：真实用户消息与切模型都不续跑不解除，仅显式继续才发送`
  - `tests/goal/legacy-goal-migration.test.ts` :: `154-B 旧 user_stopped：单纯切模型保持已停零接力；真实用户消息开始解除，正常完成后续跑`
  - `tests/goal/legacy-goal-migration.test.ts` :: `R57-07 旧 running 次数用尽不再停/旧 waiting/旧 resuming 引擎启动语义`
  - `tests/goal/legacy-goal-migration.test.ts` :: `154-B 已有新字段时以新字段为准，仅丢弃 loop；未知原因/状态不使文档消失`

### REQ-03：续跑不误催、不盲续、有上限
> **2026-12-23 派单 145 改定（设计四点五.8、§五.2）**：手动停止（`user_stopped`）改由真实用户的下一条消息解除——该消息开始新一轮时即清除，正常结束按正常流程续跑一次，失败转受阻零续跑，再次中止重新记为已停；手动暂停仍只由「继续」/显式要求继续解除。非真实用户回合（自主续跑、子会话通知、其他会话消息、定时任务、无入站消息）不清除 `user_stopped` 也不清零计数。下方 143-B 注中“真实用户回合正常结束不解除被中止”的旧表述被本条取代。
> **2026-12-23 派单 143-B 改定（依据：design-goal-state-machine.md §四–§七、dispatch-143-b.md §五；用户原话“任何失败都停在受阻等用户，不重试、不探测、不依据账号切换或其他会话的情况恢复”）**：① 退役失败退避重试、额度恢复自动续跑、异常中断后的自动接力；任何失败（额度耗尽、网络超时、Provider 报错、进程退出、发送失败、会话关闭、被中止）零续跑、零重试、零次数消耗，胶囊如实显示真实原因。② 只有三条同时满足才续跑：上一回合正常结束（宿主 `turn.after outcome.kind=completed`，不靠 idle 推断）、目标未完成（未暂停/未停止/次数未用尽）、无等待中的子会话或后台工作（本机+远端）。③ 次数上限含义改为无人参与时连续自动续跑次数，默认为 30；真实用户消息即清零；连续 3 次自动续跑回合无工具调用/需求状态变化/子会话变化 → 已停·没有新进展。④ 远端断线/无法确认子会话结束视为仍在等待，不设等待上限，到期也绝不续跑，仅如实显示主机离线。⑤ 只有用户点继续、真实用户回合中 AI 明确调用 `session_goal_update`，或真实用户回合正常结束（清除受阻/无进展/次数上限，不解除手动暂停与被中止）才解除对应停止原因。以下旧条文与本节冲突处已被取代。
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §1 续跑引擎条款）
- 原始需求：等待子会话回调或后台工作时正常挂起，不被插件催促；用户手动 Stop（canceled）或回合失败（failed）绝不盲目续跑；续跑达到上限（默认 30）自动停止，目标仍保留等待用户处置。
- 验收场景与真实宿主契约：
  1. 续跑前检查 `snapshot.waitingOn/localWaitingOn`（真实 Paseo 0.22.0 实证、0.22.1 agent-projections 复核未变：等待远程/本机子会话回调时 status 仍 idle、backgroundWork 为空、本机 agents.list 查不到远程子会话，waitingOn 才是权威）、`snapshot.backgroundWork.count === 0` 且 `paseo.agents.list({ filter: { labels: { "paseo.parent-agent-id": agentId } } })` 无 running/initializing 子会话；列表读不全或读失败一律保守视为有等待工作。
  2. 派单 58：任何 outcome 都汇入 `reconcile` 并把结果写进 `loop`，不再静默 return。`completed` 空闲续跑；`canceled`（用户手动 Stop，reason 依 provider 而定无保证 "user" 值，0.22.0 实证、保守口径沿用至 0.22.1，故任何 canceled 保守记 `user_stopped`）绝不自动恢复、只能手动 resume；`failed` 记 `turn_failed` 并有界重试（默认 3 次，退避 30s/2min/5min 可配置，计数持久化于 `loop.attempts`，回合真正开始清零）；`continuationCount >= maxContinuations` 记 `max_continuations` 只能手动 resume（resume 清零计数）；会话 running/`nextTurnPending` 写 running 不续跑；error/closed 记 `agent_error`/`agent_closed` 有界重试（closed 发送续跑消息即重开，0.22.0 实测）；`turnId`/`revision` 防重 + 单飞 + 确认窗口（`confirmPending`）保证并发触发只续跑一次。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/engine.test.ts` :: `等待活跃子会话或后台工作`
  - `tests/goal/engine.test.ts` :: `跨主机子会话等待：waitingOn/localWaitingOn 优先于 idle 判定`
  - `tests/goal/engine.test.ts` :: `canceled（用户 Stop）与 failed`
  - `tests/goal/engine.test.ts` :: `续跑次数含义改为无人参与连续自动续跑次数：真实用户消息清零后重新续跑（达到上限停止见 reconcile 套件）`
  - `tests/goal/engine.test.ts` :: `切换 Provider 后会话运行中`
  - `tests/goal/reconcile.test.ts` :: `reconcile 回合失败（R57改）：落盘 turn_failed 并进入等待重试，零耗次；到计划点自动续跑一次`
  - `tests/goal/reconcile.test.ts` :: `reconcile 手动 Stop：user_stopped 不自动恢复`
  - `tests/goal/reconcile.test.ts` :: `reconcile 续跑上限（R57改）：无总次数上限，第31个自动回合仍继续并计数31；resume清零重新计数`
  - `tests/goal/reconcile.test.ts` :: `reconcile 并发：多触发源同时到达只续跑一次`
  - `tests/goal/reconcile.test.ts` :: `reconcile 会话 error/closed（147-S 契约更新为150）：实时状态绝不落盘成阻碍，error 无资格现场显示受阻，closed 同 idle`

### REQ-04：/goal 命令识别与目标自动关闭
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §1 多入口感知条款）
- 原始需求：在支持原生 `/goal` 的 Provider（如 Antigravity）中输入 `/goal <目标>` 自动激活目标模式，`/goal clear` 或 `/goal cancel` 退出；AI 回复输出 `<!-- GOAL_COMPLETE -->` 或 `<!-- GOAL_CANCELLED -->` 时目标自动关闭、胶囊隐藏。
  （派单 67 修订：/goal 主路径改为客户端 addSlashCommand("goal") 发送前全权接管，见 REQ-21；服务端 turn.before/turn.after 识别保留为 CLI/离线兜底。）
- 验收场景与真实宿主契约：
  1. `agent.turn.before` 与 `agent.turn.after` 经 `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` 读取本轮 `user_message`，按 `/^\s*\/goal(?:\s+([\s\S]+))?$/i` 匹配；两钩子重复识别同一目标幂等（不重复 bump revision）。
  2. 完成/取消标记在回合结束后立即置 `active: false` 与对应 status，宿主广播后全端胶囊隐藏，且不再续跑；标记检测先剥离 CommonMark 围栏代码块（```/~~~，含未闭合保守吞尾）、缩进代码行与行内代码跨度，AI 在解释规则或代码示例中引用标记绝不关闭正在进行的目标。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/parse.test.ts` :: `/goal 目标文本识别`
  - `tests/goal/parse.test.ts` :: `/goal clear 与 /goal cancel`
  - `tests/goal/parse.test.ts` :: `detectGoalMarker：行内代码与围栏代码块中的标记一律返回 null`
  - `tests/goal/engine.test.ts` :: `/goal 激活目标：记录 Provider/模型；原生段标记统一 null（派单 67 单轨）`
  - `tests/goal/engine.test.ts` :: `GOAL_COMPLETE / GOAL_CANCELLED 标记`
  - `tests/goal/engine.test.ts` :: `代码块/行内代码中的标记不误关闭目标`
  - `tests/browser.mjs` :: `派单79 G7: 清除→原地二次确认`
  - `tests/native-ui.mjs` :: `派单79 N5: 清除二次确认`

### REQ-05：目标模式工具与权威规则注入（启动/更新/完成/取消）
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §1 agent.open.before 注入条款）
- 原始需求：目标激活期间每次打开交互根会话都注入目标模式权威规则：胶囊最新目标全文为唯一权威目标，高于任何历史或 Stop hook 旧文本；未全部实测验证完成前不提前停止；等待子会话时不误判完成；并提供目标工具；无原生 `/goal` 的 Provider（Claude/DSH 等）可经 Command Center「设置会话目标」创建目标。（派单 63 返工 1 修订：工具不再只有完成/取消——交互式根会话始终注入 `session_goal_start`（REQ-18），目标生效时另注入 `session_goal_update`（REQ-20）与完成/取消工具及完整权威规则。）（派单 73-A 修订：真实宿主仅在进程打开时触发一次 open.before——交互式根会话无论是否已有生效目标始终注入全部 4 个目标工具，无生效目标时 update/complete/cancel 确定性拒绝；启动/变更/接力/续跑四条结构化消息自包含退出契约。）
- 验收场景与真实宿主契约：
  1. 仅交互根会话注入（后台、非交互、含 `paseo.parent-agent-id` 标签的子会话排除）；交互式根会话无论当前是否已有生效目标，始终注入全部 4 个目标工具 `session_goal_start` / `session_goal_update` / `session_goal_complete` / `session_goal_cancel`（派单 73-A：真实宿主仅在进程打开时触发一次 `agent.open.before`，中途经 /goal、面板、Command Center 或 session_goal_start 激活的目标必须能在同会话生命周期内用同一批工具实例更新/关闭），各工具遵守 `disabledTools`；无生效目标时仅注入简短提示（含目标启动后可用的管理工具/标记指引），目标生效时另注入完整权威规则；按 `capabilities` 条件注入：`tools === false` 不附工具、`appendSystemPrompt === false` 不注入规则；规则文本始终包含标记回退输出方式。
  2. `session_goal_complete` / `session_goal_cancel` 工具 execute 经引擎 `closeVerified` 确定性守卫（派单 73-A，与 startVerified/updateVerified 同型）：插件未停止 → 仅交互式根会话 → 事务内新鲜读核实 goalVisible，无生效目标 fail-closed 返回「本会话当前没有生效目标，无需关闭」（零写入、绝不覆盖历史文档），存在生效目标时关闭目标并清空 loop（取消定时器、清理 confirmPending/confirmIdleScan）；失败返回脱敏结构化错误。`session_goal_start` 成功返回的 message 同步告知：后续如需调整可调 `session_goal_update`，全部完成并经实测验证后可调 `session_goal_complete` 或输出 `<!-- GOAL_COMPLETE -->` 退出。面板/RPC 的 control complete/cancel 行为保持不变；`session_goal_start` 的确定性边界见 REQ-18，`session_goal_update` 见 REQ-20；Command Center 项打开目标设置屏，经 `session-workbench.goal.control` RPC 创建/编辑。（派单 77 R24 修订：`session_goal_complete` 增加未闭需求前置守卫——接入需求回调且仍有未关闭需求时默认 fail-closed 拒绝（零写入、目标保持生效、返回 id/status/title/doneWhen 精简列表），传 `allowOpenRequirements: true` 且附非空 `openRequirementsReason` 才放行并返回留痕摘要；`session_goal_cancel` 与面板手动完成不受守卫影响，详见 REQ-22。）
  3. 派单 73-A 自包含退出契约：`buildGoalStartMessage` / `buildGoalUpdateMessage` / `buildGoalRelayMessage` / `buildGoalContinuationMessage` 四条结构化消息全部明确携带「目标全部完成并经实测验证后，调用 `session_goal_complete` 工具或在回复中输出 `<!-- GOAL_COMPLETE -->`；中途需调整目标请调用 `session_goal_update`；若用户已取消/删除目标，请立即停止并调用 `session_goal_cancel` 或输出 `<!-- GOAL_CANCELLED -->`」，不依赖系统提示注入时机；严格维持零裸 /goal 字样。
  4. 派单 106-A（R36）极简 Markdown 排版规范：`shared/goal/prompt.ts` 导出唯一权威常量 `GOAL_MARKDOWN_FORMAT_RULE`（`###` 小标题划分核心板块、`- ` 短列表项、少量 `**加粗**` 突出关键词、板块间空行、每条精炼置顶；禁宽表格/大段代码块/冗长日志/内部哈希，兼顾桌面弹层与手机抽屉可读性），统一接入 `buildGoalStartHint()`、`buildGoalModePrompt()` 规则 6 更新指引与 `session_goal_start`/`session_goal_update` 工具描述——四处逐字共用同一规范文本（禁止各写一份），全部零裸 /goal；目标面板查看态经官方 `<Markdown>` 渲染该排版正文。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/engine.test.ts` :: `open.before 注入权威规则与启动/更新/完成/取消工具`
  - `tests/goal/engine.test.ts` :: `capabilities 降级`
  - `tests/goal/engine.test.ts` :: `后台/子会话/非交互会话不注入；无目标或已归档注入全部 4 工具但后三者确定性拒绝（派单 73-A）`
  - `tests/goal/engine.test.ts` :: `目标工具`
  - `tests/goal/start.test.ts` :: `start 注入：无目标根会话拿全部 4 个目标工具；子会话/后台/非交互什么都拿不到（派单 73-A）`
  - `tests/goal/start.test.ts` :: `update 注入：目标生效时根会话拿到 start/update/complete/cancel 与权威规则`
  - `tests/goal/mid-session.test.ts` :: `中途激活契约：无目标根会话单次 open.before 拿到全部 4 个目标工具（派单 73-A）`
  - `tests/goal/mid-session.test.ts` :: `无生效目标：update/complete/cancel 确定性拒绝零写入；历史文档绝不覆盖（派单 73-A）`
  - `tests/goal/mid-session.test.ts` :: `closeVerified 边界：子会话/后台会话调用 complete/cancel 拒绝零写入（派单 73-A）`
  - `tests/goal/mid-session.test.ts` :: `忠实单次 open.before 生命周期：中途 start → 续跑自包含 → 同一工具实例 update/complete → 后续 0 续跑（派单 73-A）`
  - `tests/goal/mid-session.test.ts` :: `capabilities.tools=false：凭续跑消息的 <!-- GOAL_COMPLETE --> 标记关闭目标（派单 73-A）`
  - `tests/goal/prompt.test.ts` :: `派单 73-A：启动/变更/接力/续跑四条消息自包含退出契约（更新/完成/取消工具与标记）`
  - `tests/goal/prompt.test.ts` :: `派单106-A：极简 Markdown 排版规范统一接入启动提示与权威规则更新指引`
  - `tests/goal/markdown-format.test.ts` :: `派单106-A：session_goal_start / session_goal_update 工具描述接入极简 Markdown 排版规范`
  - `tests/goal/markdown-format.test.ts` :: `派单106-A：四处接入点共用同一权威排版规范文本`
  - `tests/goal/r24-linkage.test.ts` :: `R24 完成守卫：有未关需求默认拒绝（零写入、目标保持生效、返回待处理精简列表）`
  - `tests/goal/r24-linkage.test.ts` :: `R24 完成守卫：无未关需求直接放行；面板手动完成与 session_goal_cancel 畅通无阻`
  - `tests/browser.mjs` :: `派单106-A G4: 面板只读`

### REQ-06：需求清单工具与提示词（继承 requirement-checklist）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `requirement-checklist` 仓库（OVERVIEW.md「内置工具」节，v0.4.0）；工具名兼容由 `dispatch-52-session-workbench.md` 第 4 条用户批准
- 原始需求：交互式根会话自动注入 `requirement_upsert` 与 `requirement_list` 两个工具（工具名与 cross-host-orchestrator 等提示词 100% 兼容）：用户陆续提出的需求被自动归集、按编号合并覆写为最新唯一要求、状态实时流转（pending/in_progress/waiting/done/cancelled），防止长会话遗漏与前后矛盾；整批校验一次写入，任一条非法整批拒绝。（派单 77 R24 修订：工具回显默认精简——`requirement_upsert` 与 `requirement_list` 不再回吐全量 4000 字 detail，改为精简条目并始终附带确定性 nudges 提醒；每条需求可写一句话 doneWhen 完成判据；提示词明确区分「修改原未完成需求的前提 → 更新原 id」与「新问题/新功能/可独立验收的新阶段 → 单开新条并写清 doneWhen」，不再诱导往旧大条无限叠加。）
- 验收场景与真实宿主契约：
  1. 真实宿主 `agent.open.before` 仅对交互根会话注入，尊重 `capabilities.tools/disabledTools/appendSystemPrompt`；编号 R1..Rn 单调签发永不复用，单会话 200 条上限；未知 id 明确报错列出有效编号。
  2. 并发 upsert 经按 agentId 串行事务 + 每次写入前新鲜读，不丢更新；损坏/归属不符 fail-closed 保留原数据；归档会话直接写入时恢复可见。
  3. 派单 77（R24）：upsert/list 默认回显精简条目（严格不含 detail/createdAt）且始终返回 nudges（无提醒为空数组）；list 支持 includeDetail:true 取全文与 ids（≤50）精确筛选，summary/openIds/nudges 始终基于全量清单；upsert 入参 doneWhen ≤300 字、传空串/纯空白清空删除字段、未传保留，staleTurns 禁止传入（.strict() 拒收），被触碰条目 staleTurns 归零（仅原值非 0 时清零）；nudges 三类确定性提醒——陈旧在办（in_progress 且 staleTurns≥3、排除本批 touchedIds）、雪球膨胀（未关闭且 detail≥800 字或 revision≥6）、缺完成判据（in_progress 且 doneWhen 缺失/纯空白）；旧 metadata（无 doneWhen/staleTurns）100% 无损兼容。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/upsert.test.ts` :: `按 id 合并覆写`
  - `tests/requirements/upsert.test.ts` :: `未知 id 整批拒绝`
  - `tests/requirements/list.test.ts` :: `open 返回 pending`
  - `tests/requirements/injection.test.ts` :: `交互根会话获得两个工具`
  - `tests/requirements/store.test.ts` :: `同会话并发 upsert 串行写入`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `默认回显为精简数组：绝不含 detail/createdAt，始终携带 nudges（无提醒为空数组）`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `doneWhen 清空语义：传空串或纯空白删除字段，未传保留，非空 trim 后覆写`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `upsert 更新后 staleTurns 归零（仅原值非 0 时清零）；未触碰条目保持；新增不带 staleTurns`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `includeDetail:true 返回原文 detail；ids 精确筛选且与状态筛选可叠加`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `陈旧在办提醒：in_progress 且 staleTurns>=3 才提醒；本批 touchedIds 排除；waiting/pending 不触发`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `雪球膨胀提醒：未关闭且 detail>=800 或 revision>=6；已结束条目不提醒`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `缺完成判据提醒：in_progress 且 doneWhen 缺失/纯空白才提醒`

### REQ-07：需求胶囊与面板交互（继承 requirement-checklist）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `requirement-checklist` 仓库（OVERVIEW.md「面板设计」节，v0.3.0/v0.4.0）
- 原始需求：输入框上方「需求 · X/Y」胶囊（全完成/全取消/只剩待确认各有口径），点开面板按轨道几何展示需求行；waiting 待确认态醒目；单条手风琴展开看进展备注；未完成项可手动标记完成/取消；已结束项一键清理，清理到 0 胶囊自动收起；视图经官方 useAgent 原生响应式，重启后自动恢复，绝不串会话。（派单 77 R24 修订：展开态在 latestNote 上方克制展示「完成标准：doneWhen」一行，让用户看到做到哪一步即关单；折叠态视觉 100% 保持原样。）
- 验收场景与真实宿主契约：
  1. G2 真实渲染结构门禁覆盖胶囊显隐口径、面板全状态、手风琴与手动关单、清理交互、compact/wide 几何、按钮绝不嵌套按钮。
  2. 手动关单与清理经 RPC 串行事务落 metadata，宿主广播全端；失败面板内展示脱敏错误提示不吞异常（派单 69 R2-G5-03 统一经 sanitizeError，消除与 REQ-15 的措辞矛盾）；busy/operating 锁防重入。
  3. 派单 77（R24）：展开态有非空 doneWhen 时在 latestNote 上方以同左缩进（statusIcon+gap）与次要字色渲染「完成标准：…」一行；旧条目无 doneWhen/纯空白不渲染；折叠态渲染树与无 doneWhen 时逐字节一致（wide/compact 双布局）。
  4. 派单 83（R27 移动端下滑反弹根治，同类一并修复）：该面板始终挂载纵向 `ScrollView`，根容器 `flex: 1, minHeight: 0`、滚动区 `ScrollView flex: 1, minHeight: 0` + `contentContainerStyle={{ paddingBottom: 4 }}`（Paseo v0.22.1 官方画布弹层契约，弹性滚动器 `flexible=true`），无固定 maxHeight；顶部清理操作行 `Pressable`、分隔线 `View`、错误位 `Text` 均 `flexShrink: 0`，受限高度下绝不被挤压。移动底抽屉 2 条短列表动态贴合（`resolvedHeight<640`、`intrinsicScrollHeight=false`），30 条长列表（R1–R30 含 2 条已完成）`scroll.scrollHeight>clientHeight+50`、滚到底后 R30 严格落在可见抽屉内、「清理已完成」钉顶，点击 R30 展开并「标记完成 R30」生效；桌面 3 条短列表贴合 `<440`、30 条钳位 440 滚到底 R30 落在 `REQ_SHELL` 内且清理栏钉住。
- 验证级别：`auto`
- 自动化验证：
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：混合`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `结构卫生`
  - `tests/requirements/client.test.ts` :: `requirementPill 文案口径`
  - `tests/requirements/set-status.test.ts` :: `set_status`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：写失败错误经统一脱敏——无明文秘密、保留可读提示（R2-G5-03）`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：展开态有 doneWhen 在 latestNote 上方渲染「完成标准：」行；无 doneWhen 不渲染`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：折叠态视觉 100% 保持原样——doneWhen 不改变折叠态任何节点（wide/compact）`
  - `tests/browser.mjs` :: `派单79 R1: 需求面板折叠态不显示「完成标准：」`
  - `tests/browser.mjs` :: `派单79 R2: 点击「标记完成」`
  - `tests/browser.mjs` :: `派单79 R3: 点击「清理已完成」`
  - `tests/browser.mjs` :: `派单79 R4: 全部关单后清理到空清单`
  - `tests/browser.mjs` :: `派单83 R5: 桌面 30 条长需求列表`
  - `tests/native-ui.mjs` :: `派单83 N16: 需求面板移动底抽屉`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `派单83：需求面板双态滚动契约`
  - `tests/requirements/client.test.ts` :: `滚动区：flex 1 / minHeight 0`
  - `tests/requirements/client.test.ts` :: `固定顶部（派单83）：清理操作行 / 分隔线 / 错误位 flexShrink 0`

### REQ-08：需求旧数据无损迁移（双键兼容 + 旧账本）
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` 第 4/§2 节）；旧账本迁移逻辑继承自 `requirement-checklist`（历史提交与文档还原，待用户核对）
- 原始需求：历史会话的需求数据零丢失：优先读新键 `session-workbench-requirements`，新键不存在时无缝回退旧键 `requirement-checklist`；首次写入迁至新键且旧键原样保留可安全回滚；极早期 `plugin-settings/requirement-checklist` 文件账本继续一次性无损迁入。
- 验收场景与真实宿主契约：
  1. 服务端读路径与客户端 useAgent 派生都双键回退；新键优先；损坏的新键不回退旧键（fail-closed）。
  2. 旧账本迁移：已有新/旧 metadata 键的代理跳过绝不覆盖；已删除代理跳过记警告；索引损坏目录扫描兜底；全部成功才写标记，失败幂等重试；旧文件原样保留。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/legacy-key.test.ts` :: `只有旧键`
  - `tests/requirements/legacy-key.test.ts` :: `首次写入迁至新键`
  - `tests/requirements/legacy-key.test.ts` :: `旧文件账本迁移`
  - `tests/requirements/migration.test.ts` :: `多会话逐条无损迁入`

### REQ-09：桌面 Web 聊天批注（继承 chat-annotations）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `chat-annotations` 仓库（OVERVIEW.md 首段至 v0.3.7 节，v0.5.0）
- 原始需求：桌面/浏览器中选中聊天文字右键「批注」写问题；原文高亮与图标可改可删；全部待发送批注维护成一个官方汇总附件随原输入框发送；动态 CommonMark 围栏与结束标签中和保证引用内容永远是数据；流式漂移按四级安全回退重定位；锚点缺失/不唯一时降级手动引用并上报结构化诊断；`Mod+Shift+A` 与 Command Center 可达；操作失败走官方 useToast。
- 验收场景与真实宿主契约：
  1. 真实 Chromium E2E（verify:ui test:browser）覆盖选区建批注、汇总附件内容与顺序、编辑/删除、发送后清理、双主机隔离、锚点退化诊断、失败提示。
  2. 围栏结构单测覆盖反引号碰撞、大小写结束标签、伪造标题、多行问题围栏 opener 中和。
  3. 派单 100-C SW-2（audit-98-g2 可选优化）：`renderMarks` 每帧每 pane 只构建一次 `messageId→元素` 索引（O(消息数)），批注循环改 O(1) 查表，消除原 O(批注数×消息数) 逐条全量过滤；锚点/rowId/排除列表语义与唯一命中判定不变，既有浏览器 E2E 回归全绿。
  4. 派单 134-C SW-01（测试资产健壮性，非生产缺陷，不适用生产红基线）：browser E2E 收尾有界且故障隔离——`browser.close()` 与 `server.closeAllConnections?.()`+`server.close()` 各带 5s 有限超时与 try/catch（close 拒绝/超时强杀残留浏览器进程保证确定性退出），失败仅记脱敏诊断（home 前缀归一为 `~` 后经统一 sanitizeError 漏斗限长），收尾瞬时竞态绝不把主结果（现 `57/57 PASS`）翻成非确定退出码，也绝不吞掉主流程自身抛出的失败（catch 原样重抛、finally 永不抛出）。验收：连续 3 次 `node tests/browser.mjs` 均 `57/57 PASS` 且 `exit=0`（135-B/137-B 后计数）。
  5. 派单 135-B R1（WCAG 可读性验收）：真实 Paseo 0.22.2 浅/深主题令牌下，对既有界面每个可见文字节点按 WCAG 算对比度（正文 ≥4.5:1、次要 foregroundMuted ≥3:1），浅/深两套都跑、阈值不得调低；browser 与 native-ui 双端真实无头浏览器/原生生命周期断言零违规。
  6. 派单 137-B（SW-R46-03/05/06/07，测试资产健壮性+探针加固）：默认证据目录收回 `tmpdir()`（仅显式 `R1_EVIDENCE_DIR` 写指定路径，绝不默认覆写仓外战役证据）；native-ui 收尾移植 SW-01 有界模式（5s 帽+SIGKILL+closeAllConnections+故障隔离）；browser catch 诊断 `page.evaluate` 独立 try/catch（页面已死不覆盖原始主错误）；`tests/host-theme.mjs` effectiveBg 沿祖先链完整 alpha 合成至不透明层/文档根主题底色（消除白底假定，半透明叠深色底单测先红后绿）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/browser.mjs` :: `selection context menu creates the aggregate attachment`
  - `tests/browser.mjs` :: `send with body rides the official attachment`
  - `tests/annotations/model.test.ts` :: `a quote containing a triple-backtick fence`
  - `tests/annotations/model.test.ts` :: `closing tags in the quote are neutralised`
  - `tests/annotations/attachment-sync.test.ts` :: `expectedItem is null without drafts`
  - `tests/shared/host-theme.test.ts` :: `SW-R46-07: 浅文字+半透明深色层+深色不透明祖先 → 完整合成深色底，零误报`
  - `tests/shared/host-theme.test.ts` :: `SW-R46-07: 多层半透明迭代合成至不透明深色祖先，零误报`
  - `tests/shared/test-asset-contract.test.ts` :: `SW-R46-03: 默认证据目录收回 tmpdir，绝不默认覆写仓外 choice-card-135`
  - `tests/shared/test-asset-contract.test.ts` :: `SW-R46-05: native-ui 收尾移植 SW-01 有界模式（5s 帽+SIGKILL+closeAllConnections+故障隔离）`
  - `tests/shared/test-asset-contract.test.ts` :: `SW-R46-06: browser catch 诊断 page.evaluate 包 try/catch，页面已死不覆盖原始主错误`

### REQ-10：手机端聊天批注与降级（继承 chat-annotations）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `chat-annotations` 仓库（OVERVIEW.md「手机端」节）
- 原始需求：手机端完成回复下方有「批注」入口，流式消息完全跳过；长按选字原生菜单出现「批注」项；私有表面缺失/损坏时静默降级不影响渲染与发送，只记一条脱敏警告并经 RPC 上报主机；无法锚定的选区弹提示不打开编辑器；Command Center「手动添加批注」列出本机在线会话粘贴引用创建。
- 验收场景与真实宿主契约：
  1. 原生 React 生命周期 E2E（verify:ui test:native-ui）覆盖流式跳过、菜单 present/absent/broken/late、官方附件同步、手动页只列本宿主前台会话。
  2. 降级上报节流与恢复契约由选区菜单单测锁定；诊断只含原因码不含选区文字。派单 67 §5 C2：降级 console 公告与上报 detail 均经统一脱敏（sanitizeText），绝不直出原始错误对象/明文秘密。
- 验证级别：`auto`
- 自动化验证：
  - `tests/native-ui.mjs` :: `private surface present`
  - `tests/native-ui.mjs` :: `private surface broken`
  - `tests/annotations/native-selection-menu.test.ts` :: `an empty sync pass is reported only after repeated passes`
  - `tests/annotations/native-selection-menu-race.test.ts` :: `C3-A: a late rejection of an older transient report`
  - `tests/annotations/native-selection-menu.test.ts` :: `C2 脱敏：降级 console 公告与上报 detail 不含原始错误对象与明文秘密`

### REQ-11：批注草稿跨端同步与主机存储（继承 chat-annotations）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `chat-annotations` 仓库（OVERVIEW.md 草稿存储段）
- 原始需求：未发送批注统一保存在连接主机，PC/浏览器/手机读写同一份草稿，任一端增删改其他端经官方订阅实时同步；快照携带 epoch 与单调 seq，重启/乱序不回退旧状态；写入失败不保存并原样显示错误；应用重载后草稿恢复为附件。
- 验收场景与真实宿主契约：
  1. 服务端存储串行队列 + 原子写（临时文件 rename），只有真实持久化的变更才推进 seq 并通知 watcher；订阅注册与初始快照原子同队。
  2. 客户端丢弃同 epoch 旧 seq、接受新 epoch 重置；延迟 RPC 响应不回退更新的推送；retain/release 引用计数与 10 秒空闲宽限不泄漏订阅。
- 验证级别：`auto`
- 自动化验证：
  - `tests/annotations/mobile-storage.test.ts` :: `epoch is per instance`
  - `tests/annotations/mobile-storage.test.ts` :: `watch delivers the initial snapshot atomically`
  - `tests/annotations/sessions.test.ts` :: `stale pushes within one epoch are dropped`
  - `tests/annotations/sessions.test.ts` :: `a phone add/update/remove/clear reaches the loaded PC session`
  - `tests/annotations/server.test.ts` :: `the state subscription pushes an initial snapshot`

### REQ-12：批注归档保护与保守清理（继承 chat-annotations）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `chat-annotations` 仓库（OVERVIEW.md v0.5.0/v0.4.0 节）
- 原始需求：归档工作区前若有未发送批注草稿先警告阻止非强制归档，用户确认后才清理；只清理宿主明确确认归档（archivedAt）会话的草稿，仅「列表里看不到」不清理（projectless 会话不可见不等于结束）；不完整遍历零删除；派单 100-C L-5 修订：manifest 底线抬升 `>=0.22.0`（四机统一 0.22.1），移除 <0.22.0 旧宿主降级分支——`workspace.archive.before` 为底线内必然支持的钩子，宿主拒绝时加载即失败（fail-fast），绝不静默降级；旧持久化数据兼容不动。
- 验收场景与真实宿主契约：
  1. `workspace.archive.before` 只读统计（v2 优先于遗留孪生文件不重复计数），有草稿返回警告；`agent.archive.after` 才真正清理。
  2. 启动清扫带 includeArchived 全量分页，50 页上限/无 cursor 视为不完整零删除；失败记警告下次重试。
- 验证级别：`auto`
- 自动化验证：
  - `tests/annotations/server.test.ts` :: `workspace.archive.before warns with the unsent draft count`
  - `tests/annotations/server.test.ts` :: `an agent merely absent from the archived-inclusive list keeps its drafts`
  - `tests/annotations/server.test.ts` :: `an incomplete 50-page agent walk removes no drafts`
  - `tests/annotations/server.test.ts` :: `L-5: a host rejecting workspace.archive.before fails the load`

### REQ-13：批注草稿目录无损迁移
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §3 草稿无损迁移条款）
- 原始需求：新插件存储目录 `plugin-data/session-workbench` 尚无草稿而旧 `chat-annotations` 目录存在草稿时，自动只读拷贝迁移；严禁删除旧目录，确保可安全回滚；新目录已有数据绝不覆盖。
- 验收场景与真实宿主契约：
  1. 迁移先于任何存储读写完成；逐文件原子拷贝（临时文件 rename），单文件失败隔离记脱敏警告不阻塞；兼容真实旧默认目录 `chat-annotations-mobile` 与极早期 `chat-annotations`。
  2. 注入自定义存储目录的测试夹具绝不触碰真实用户目录。
- 验证级别：`auto`
- 自动化验证：
  - `tests/annotations/draft-migration.test.ts` :: `旧目录草稿只读拷贝到新目录`
  - `tests/annotations/draft-migration.test.ts` :: `新目录已有草稿数据`
  - `tests/annotations/draft-migration.test.ts` :: `兼容极早期 chat-annotations 目录`

### REQ-14：目标与需求并发写同一 metadata 绝不互相覆盖
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §0 MetadataTransactionManager 条款）
- 原始需求：目标状态与需求清单并发读写同一会话 metadata 时互不覆盖：按 agentId 串行事务，每次事务内新鲜读、只改本模块键、写回；单次失败不锁死队列。
- 验收场景与真实宿主契约：
  1. 目标引擎与需求服务共享同一管理器实例；同会话交错并发 set/update/upsert 后两键数据各自完整、编号与 revision 连续。
  2. 不同会话互不阻塞；dispose 等待在途落定并拒绝新事务；未绑定宿主上下文时明确报错。
- 验证级别：`auto`
- 自动化验证：
  - `tests/shared/metadata-tx.test.ts` :: `目标与需求共享同一管理器`
  - `tests/shared/metadata-tx.test.ts` :: `同会话并发读改写串行`
  - `tests/shared/metadata-tx.test.ts` :: `单次事务失败不毒化队列`

### REQ-15：全插件统一脱敏限长
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §0 shared/sanitize.ts 条款）
- 原始需求：所有日志与错误展示经唯一脱敏入口：Bearer、URL 凭据、api_key/token/secret/password 键值、≥32 位秘密串先脱敏再限长 200 字符，绝不输出凭据明文。
- 验收场景与真实宿主契约：
  1. 服务端钩子/引擎/迁移的警告日志与面板错误展示都经 sanitizeText/sanitizeError；换行折叠单行。
     派单 69 R2-G5-03 收敛：需求面板/批注编辑弹窗/批注胶囊 toast/会话错误态/Web 批注错误展示与需求工具 errorResult 全部经唯一脱敏入口，无原始 error.message/String(err) 直出。
  2. 正常中文错误信息不被误脱敏。
- 验证级别：`auto`
- 自动化验证：
  - `tests/shared/sanitize.test.ts` :: `Bearer 令牌脱敏`
  - `tests/shared/sanitize.test.ts` :: `URL 内嵌凭据脱敏`
  - `tests/shared/sanitize.test.ts` :: `先脱敏再限长 200 字符`
  - `tests/goal/engine.test.ts` :: `后台失败零 unhandledRejection`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：写失败错误经统一脱敏——无明文秘密、保留可读提示（R2-G5-03）`
  - `tests/ui-structure/annotations.structure.test.tsx` :: `编辑弹窗：保存失败错误经统一脱敏——无明文秘密、弹窗保留（R2-G5-03）`
  - `tests/annotations/sessions.test.ts` :: `subscription close and load failures surface sanitized errors (R2-G5-03)`
  - `tests/requirements/upsert.test.ts` :: `存储异常时工具错误经统一脱敏——无明文秘密、保留可读提示（R2-G5-03）`
  - `tests/browser.mjs` :: `派单106-A G11: 全屏编辑屏保存 RPC 失败脱敏提示错误且保留用户草稿不丢`
  - `tests/browser.mjs` :: `a failed host write shows the error and leaves the stored drafts unchanged`
  - `tests/browser.mjs` :: `CA-B1: a failed copy rides the official useToast bridge, never a self-drawn toast`
  - `tests/shared/sanitize.test.ts` :: `SW-R46-04: JSON 引号键短秘密脱敏（保留 JSON 形态，与母版 S9 同口径）`

### REQ-16：进程安全与生命周期
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`dispatch-52-session-workbench.md` §1 进程安全与生命周期条款）
- 原始需求：后台/延迟 Promise 绝不产生 unhandledRejection；统一捕获并脱敏节流记录；插件停止/重载时取消全部定时器与在途标志、解除全部已注册钩子（含 workspace.archive.before，不得泄漏）；所有 send 的 messageId 含 agentId+action+revision/turnId+随机后缀，绝不触发 Paseo 0.22.0/0.22.1 agent_request_key_conflict（0.22.1 delivery/message-receipts 判重契约复核未变）。
- 验收场景与真实宿主契约：
  1. 注入时钟与失败注入下后台链路零 unhandledRejection（process 级监听断言）；dispose 后到期定时器不再发送。
  2. send 替身严格还原 0.22.0/0.22.1 判重契约（同 id 同文本幂等、同 id 不同文本永久冲突；0.22.1 复核未变），引擎连续续跑 messageId 绝不重复。
     派单 73-A：续跑 messageId 的 ref 改为定长 `r{revision}-c{序号}-{turnId sha256 前 8 位十六进制}`（turnId 为空不带哈希段），不再拼接任意长度原始 turnId，杜绝真实 ACP 回环（acp:<messageId> 包装）下的递归嵌套膨胀；messageId 仍唯一且防重安全。
  3. 统一入口 cleanup 解除全部五个钩子（含 0.22.0 引入、0.22.1 复核在位的 workspace.archive.before）。派单 100-C L-5：移除 <0.22.0 降级分支，宿主拒绝 workspace.archive.before 时加载即失败（fail-fast，绝不静默降级）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/engine.test.ts` :: `后台失败零 unhandledRejection`
  - `tests/goal/engine.test.ts` :: `send 判重契约`
  - `tests/goal/mid-session.test.ts` :: `真实 ACP 回环：5 轮续跑 messageId 定长 ≤120、无二次嵌套、lastContinuedTurnId ≤128、防重仍有效（派单 73-A）`
  - `tests/goal/engine.test.ts` :: `dispose 取消全部定时器`
  - `tests/shared/unified-server.test.ts` :: `统一入口：workspace.archive.before 注册且 dispose 时解除`
  - `tests/shared/unified-server.test.ts` :: `统一入口：L-5 底线 >=0.22.0`
  - `tests/goal/r37-switch-guard.test.ts` :: `SW-06: GoalEngine.startObservation 与 dispose 竞态在 agents.list 返回后立即 release 订阅且不挂载`
  - `tests/ui-structure/goal.structure.test.tsx` :: `SW-06: createGoalLiveStore.start 与 stop 竞态在 agents.list 返回后立即 release 订阅且不挂载`

### REQ-17：目标胶囊如实反映执行状态并可恢复
> **2026-12-23 派单 145 同步**：手动停止解除与提示文案——真实用户发消息开始新一轮即解除 `user_stopped`，面板/胶囊提示由 `GOAL_STOP_REASON_HINT.user_stopped` 给出新口径「直接发消息即可恢复：该轮正常结束后目标继续推进；也可以点「继续」立即恢复。」，不再出现只能点「继续」才能恢复的旧说法；手动暂停提示保持“普通对话不会解除暂停”。切号/切换后的「即将继续」「运行中」「受阻」「已停」仍全部由同一 `decide` 输出。
> **2026-12-23 派单 143-B 改定（依据：design-goal-state-machine.md，取代 deriveGoalRuntime 与 loop 结论）**：目标文档只保留事实与计数（意图/暂停 `paused`、宿主上一回合结果 `lastTurn`、阻碍 `obstruction`、计数、发送前写入的 `continuationIntent`/`continuedTurnIds`），状态一律由 `shared/goal/runtime.ts decide(facts, now)` 纯函数按 11 级顺序现算：隐藏→已暂停→状态未知(无实时快照)→等待你确认(未处理权限/显式确认)→运行中(实时在跑且有排队回合且无未解除停止原因)→未运行·原因(会话在跑但目标受阻/已停，不因对话变绿)→等待子任务(含主机离线注明)→受阻·具体原因→已停·原因→续跑(仅上一回合 completed 等条件命中，唯一允许发送续跑的状态)→状态未知。引擎/胶囊/面板共用同一函数与文案；灵动岛契约见报告由主控安排接入。旧 `loop.state` 只读兼容换算，新写入不再保存结论。以下旧验收条文中与本注冲突之处已被取代。
- 状态：`active`
- 来源：用户原始指令（2026-12-19，派单 58 `paseo-island/dispatch-58-goal-runtime-truth.md` §一原话要点）
- 原始需求：目标胶囊应该和实际是否以目标模式运行的状态保持一致。无论切会话、切 provider 还是切账号，让会话以目标模式运行时，如果运行过程中或切换时出现任何意外，导致实际并没有以目标模式运行，胶囊中应如实显示，而不是虚假显示。目标还在、但会话没有以目标模式运行时，应该有机制让会话恢复到以目标模式运行。
- 验收场景与真实宿主契约：
  1. 两层模型（§3.1）：意图层 `active/status/text` 语义不变；目标文档新增可选 `loop {state:running|waiting|resuming|stalled, reason, since, attempts, lastTurnId}`（旧文档无此字段也必须解析，不升 schema version，不破坏 REQ-14 并发写保护）。显示用唯一判定 `shared/goal/runtime.ts deriveGoalRuntime(doc, liveSnapshot, now)` 客户端胶囊与服务端 reconcile 共用：绿色·运行中（实时 status running 或 nextTurnPending）、蓝色·等待中（实时 idle 且 waitingOn/localWaitingOn/backgroundWork.count>0）、黄色·接力中（loop.resuming 且 since 在默认 30s 可配置窗口内）、红色·未运行（其余，原因取 loop.reason；持久化 running/resuming 而实时空闲超窗 → relay_missed/unknown）。铁律：绿色/蓝色只能由实时快照证明，持久化记录只解释停下原因。
  2. 客户端降级口径（§3.1，0.22.0 实证；0.22.1 SDK contracts.d.ts 字节级一致、宿主投影复核未变）：`useAgent` 投影含 status/backgroundWork/metadata，不含 nextTurnPending/waitingOn/localWaitingOn（SDK contracts.d.ts:81-110 + 宿主 createPluginAgentSnapshot 投影）。胶囊在 useAgent 之外复用官方 `usePaseo().agents.list({subscribe})` 观察实时补齐这三字段（client/goal/live-runtime.ts），再喂同一 deriveGoalRuntime。nextTurnPending 因活体投影 idle+pendingTurnClaim→running（agent-projections.js:66）降级不丢绿色覆盖。返工 1 §3：等待字段 undefined = 未知（绝不当 0）；空闲 + backgroundWork 已知为 0 + 等待字段未知时，持久化 loop.state==="waiting" 显示蓝色（服务端全量快照判定且每次状态变化重写），否则按现有红/黄规则，任何情况不得显绿；服务端始终全量快照、行为不变。
  3. 服务端统一 reconcile（§3.2）：删除 relay/maybeContinue 分散路径，单飞 + turnId/revision 防重 + 确认窗口；所有触发源汇入；决策表每步写 loop；有界重试计数持久化（回合开始清零）；sendGoal 抛错记 send_failed 有界重试；窗口内无回合开始记 relay_missed 有界重试。宿主无插件 status 钩子（0.22.0 lifecycle.d.ts:190-246，0.22.1 该文件字节级一致、钩子清单复核未变），状态变化经官方 agents.list({subscribe}) 的 agent_update 获得（agent-manager.js emitState→session.js forwardLiveAgent），故不加轮询兜底。（派单 67 移除原生 antigravity 8s 宽限让出分支：单轨引擎统一接管；nativeGoalProvider/native_loop_lost 仅保留 schema 兼容旧文档，新写入统一 null；closeGoal 关闭目标时显式清空 loop。）
  4. 手动恢复（§3.3）：`goalControlInputSchema` 新增 `action:"resume"`，清除停止原因与重试计数（max_continuations 清零 continuationCount）后立即强制检查并返回最新文档；派单 67 收紧：仅生效目标（active 且未归档）可恢复，deleted/completed/cancelled 历史目标一律拒绝复活。胶囊红色时面板展示直白中文原因（GOAL_STOP_REASON_LABEL）与「继续」按钮（派单 74 统一主控，accessibilityLabel「继续目标模式」，调 resume），带 operating 互斥锁，失败展示脱敏错误。胶囊文案 `目标 · 运行中|等待子任务|接力中|已暂停|未运行 · 摘要`，颜色取宿主原生色板令牌（statusSuccess/accent/statusWarning/statusDanger），不硬编码色值。
  5. 切会话（§3.4）：胶囊与面板严格绑定当前 agentId（useGoalView/useGoalRuntime 按 agentId 键控、GoalPanel key={agentId}），切会话不残留上一会话状态/编辑态，有结构测试锁定。
  6. 返工 1（派单 58-rework-1，客户端显示层 4 处失真，服务端不动）：① deriveGoalRuntime 返回 `recheckAt`（resuming 时 loop.since+windowMs，否则 null），useGoalRuntime 据此设定时器到点强制重渲染、依赖变化/卸载清理，接力窗口到期不再停留「接力中」；② live store 改标准外部 store（subscribe(listener)+getSnapshot(agentId)，同 agentId 值未变返回同一引用、仅值真正变化通知），客户端经 useSyncExternalStore 读取，不再借碰巧的 useAgent 重渲染；③ 等待字段未知≠0（见场景 2），补表驱动用例；④ canceled 原因码保持 user_stopped（兼容已持久化文档）、恢复语义不变，仅显示文案改为「回合被中止（手动停止或切换导致）；会话重开后会自动恢复，也可以点恢复」，面板同步，不再写死「你手动停止了会话」。
  7. 派单 74 手动暂停态：`goalStopReasonSchema` 新增 `user_paused`（`goalLoopStateSchema` 4 态不变、`version: 1` 不变，旧文档 100% 兼容；与 `paseo-island-reporter` 的 `loop.state === "stalled"` 判定天然兼容，暂停态绝不误占灵动岛）。`deriveGoalRuntime` 在可见性/实时快照检查之后最先判断 `user_paused`——即使点暂停时当前回合还在收尾（实时 running/排队/等待/error/closed）也返回 `{ state: "paused", reason: "user_paused", recheckAt: null }`，胶囊「目标 · 已暂停 · 摘要」、面板橙色状态 + 「继续」按钮。暂停期间 reconcile 铁壁守卫：除显式 `resume` 外任何触发源（turn.before / turn.after 任何 outcome / agent-update / open.before / startupScan / retry / confirm）绝不覆写 `user_paused`、绝不自动续跑；`onOpenBefore` 暂停保护：切 Provider 或重开不写 `loop.resuming`、不排接力定时器（仍注入 4 工具以便点「继续」后立即可用），异步接力落盘前再守一道新鲜读暂停检查。只有显式 resume（面板 RPC 或 /goal resume CLI 兜底）解除暂停并立即续跑。
  8. 派单 137-B SW-R46-01（必修·异步窗竞态根治）：`writeLoop` 与续跑增量 tx 新鲜读除复查 `!fresh || !fresh.active` 外复查停机终态（`user_paused/user_stopped/max_continuations`），正常在途 reconcile 绝不覆写；`sendGoal` 前新鲜读守卫中止已落盘的停机态/已关闭/同回合防重。`hasActiveWork`/`getOpenRequirements` 异步窗内注入真实 pause/Stop/达上限最坏时序对抗回归先红后绿；显式 resume 与 open.before 切号恢复（对 blocked 的 allowOverride）不受破坏，`user_paused` 仅 resume 经自身事务清除。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/runtime.test.ts` :: `decide 旧文档兼容：loop.state 换算为事实、不再写回结论，旧 waiting 正常续跑、旧 running 空闲不猜`
  - `tests/goal/runtime.test.ts` :: `decide 5 运行中：只有实时在跑/有排队回合且无未解除停止原因才绿`
  - `tests/goal/runtime.test.ts` :: `decide 7 等待子任务：本机/后台/远端等待事实与主机离线说明`
  - `tests/goal/runtime.test.ts` :: `decide 旧文档兼容：loop.state 换算为事实、不再写回结论，旧 waiting 正常续跑、旧 running 空闲不猜`
  - `tests/goal/runtime.test.ts` :: `decide 10 续跑：仅上一回合 completed 且以上都不命中才 action=continue`
  - `tests/goal/runtime.test.ts` :: `decide 9 已停：被中止/连续无进展/不可恢复/过频/重试期限 → 已停 · 原因，等用户（max_continuations 旧上限视为不存在）`
  - `tests/goal/single-track.test.ts` :: `closeGoal 复位：delete/complete/cancel 均清除暂停/阻碍/续跑意图且结果与落盘均无 loop`
  - `tests/goal/single-track.test.ts` :: `closeGoal 复位：/goal clear 同样将旧 loop 迁移清除且新落盘无 loop`
  - `tests/goal/single-track.test.ts` :: `resume 拒绝：已删除/已完成/已取消目标不得复活`
  - `tests/goal/single-track.test.ts` :: `resume 拒绝：无目标文档同样报错`
  - `tests/goal/reconcile.test.ts` :: `reconcile sendGoal 失败（R57改）：按临时错误 send_failed 排计划、零耗次；发送恢复后到点自动重试一条`
  - `tests/goal/reconcile.test.ts` :: `reconcile 确认窗口内无回合开始（R57改）：转 relay_missed 临时错误并排下一计划；同失败回合可按新计划重试一次`
  - `tests/goal/reconcile.test.ts` :: `reconcile 会话 error/closed（147-S 契约更新为150）：实时状态绝不落盘成阻碍，error 无资格现场显示受阻，closed 同 idle`
  - `tests/goal/reconcile.test.ts` :: `reconcile 真实用户回合正常结束：清除受阻与计数，重新满足三条件后续跑`
  - `tests/goal/live-runtime.test.ts` :: `live store 降级：paseo 缺省或 list 失败时 get 返回 null`
  - `tests/goal/live-runtime.test.ts` :: `返工1 §2：值变化通知订阅者`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 已停/受阻：展示真实原因与恢复提示 + 继续按钮，点击经 RPC resume（REQ-17 / 派单 143-B）`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 恢复失败：脱敏错误展示不吞异常`
  - `tests/ui-structure/goal.structure.test.tsx` :: `切会话不残留：胶囊与面板严格绑定当前 agentId`
  - `tests/ui-structure/goal.structure.test.tsx` :: `返工1 §1（143-B/R57）：旧 loop.resuming 续跑确认窗口到期自动重渲染，从紧凑「续跑中」转为受阻·续跑未生效`
  - `tests/ui-structure/goal.structure.test.tsx` :: `返工1 §2：store 更新经 useSyncExternalStore 触发重渲染`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPill 胶囊文案随实时执行状态变化`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 清除成功但退出发送失败：goal 为空且有错误时展示脱敏提示与关闭按钮，不出现读取占位（R2-G5-04）`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A批注：全屏编辑屏空白/纯空白输入禁用「保存目标」`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单106-A：面板只读反向锁定`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单79批注：暂停 RPC 失败脱敏报错不崩`
  - `tests/browser.mjs` :: `派单106-A G9: 全屏编辑屏空白/纯空白输入禁用「保存目标」`
  - `tests/browser.mjs` :: `派单106-A G10: 面板只读反向锁定`
  - `tests/browser.mjs` :: `派单106-A G11: 全屏编辑屏保存 RPC 失败脱敏提示错误且保留用户草稿不丢`
  - `tests/browser.mjs` :: `派单79 G12: 暂停/继续连续切换`
  - `tests/browser.mjs` :: `派单79 G13: 加载态与清除失败错误态桌面边界内完整可见`
  - `tests/native-ui.mjs` :: `派单106-A N9: 面板只读反向锁定`
  - `tests/native-ui.mjs` :: `派单106-A N10: 远程 revision+1 广播`
  - `tests/native-ui.mjs` :: `派单106-A N11: 全屏编辑屏保存 RPC 失败脱敏提示错误且保留用户草稿不丢`
  - `tests/native-ui.mjs` :: `派单79 批注 N12: 暂停/继续连续切换`
  - `tests/native-ui.mjs` :: `派单83 N13: 8000 字长目标直接打开`
  - `tests/native-ui.mjs` :: `派单83 N14: 长目标四条路径`
  - `tests/native-ui.mjs` :: `派单106-A N15: 长 Markdown 目标 + 软键盘 300px`
  - `tests/goal/runtime.test.ts` :: `decide 2 已暂停：paused 事实最先命中，即使实时 running/有权限请求/有阻碍`
  - `tests/goal/runtime.test.ts` :: `decide 文案与提示：状态标签表齐全，受阻/已停都有恢复指引，无进展上限为 3`
  - `tests/goal/pause.test.ts` :: `暂停期间 turn.before / turn.after(completed) 保持 user_paused 零覆写零续跑`
  - `tests/goal/pause.test.ts` :: `暂停期间 agent-update 保持 user_paused 零续跑`
  - `tests/goal/pause.test.ts` :: `暂停期间 open.before（切 Provider 或重开）不写 resuming、不排接力，仍注入 4 工具`
  - `tests/goal/pause.test.ts` :: `暂停期间 startupScan 保持 user_paused 零续跑`
  - `tests/goal/pause.test.ts` :: `仅显式 resume 解除暂停并立即续跑（面板 RPC 与 /goal resume CLI 同语义）`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单74：running 显示暂停并调用 pause`
  - `tests/ui-structure/goal.structure.test.tsx` :: `派单74/R57：goalPillLabel paused 态以「已暂停」开头（即使实时 running），AI 来源保留在无障碍标签`
  - `tests/goal/pause-race.test.ts` :: `R46-01: hasActiveWork 异步窗内真实 pause 不被覆写、零续跑、计数不变`
  - `tests/goal/pause-race.test.ts` :: `R46-01: getOpenRequirements 异步窗内真实 pause 不被覆写、零续跑`
  - `tests/goal/pause-race.test.ts` :: `R46-01: 异步窗内 user_stopped 落盘不被覆写、零续跑`
  - `tests/goal/pause-race.test.ts` :: `R57-07: 异步窗内旧 max_continuations 落盘在 R57 读取时视为不存在、零续跑`
  - `tests/goal/pause-race.test.ts` :: `R46-01: pause 落窗后显式 resume 仍解除并立即续跑（合法恢复不破坏)`
  - `tests/goal/pause-race.test.ts` :: `R46-01（143-B 改契约）: open.before 重开不再自动接力覆盖 user_stopped/失败等停止原因，只如实保持已停`
  - `tests/goal/pause-race.test.ts` :: `R1-A: pause 插入原双事务间隙（守卫后/写resuming前）绝不照发 sendGoal`
  - `tests/goal/pause-race.test.ts` :: `R1-B: sendGoal 期间 pause 成功返回后零 confirm 定时器且无 confirmPending`
  - `tests/goal/pause-race.test.ts` :: `R1-C: sendGoal 期间 pause 且发送失败时 stallAndRetry 不覆写 user_paused 且零 retry 定时器`
  - `tests/goal/runtime.test.ts` :: `decide 1 隐藏：无目标/已删除/已取消/已完成/已归档都隐藏`
  - `tests/goal/runtime.test.ts` :: `decide 4 等待你确认：未处理权限请求/显式确认优先于运行中与等待子任务`
  - `tests/goal/runtime.test.ts` :: `decide 优先级：暂停 > 未知(无快照) > 等待你 > 运行中/对话中 > 等待子任务 > 受阻/已停 > 续跑`
  - `tests/goal/state-machine.test.ts` :: `R55（R57改）停下后普通对话：显示未运行·真实原因，不因对话变绿；真实用户回合正常结束才清零恢复续跑`
  - `tests/goal/state-machine.test.ts` :: `派单145-A1/A2 手动停止由下一条真实用户消息解除：回合开始即清 user_stopped，该轮正常结束后续跑一条并核对目标全文`
  - `tests/goal/state-machine.test.ts` :: `派单145-A3/A4 手动停止后用户消息的回合失败转受阻零续跑、再次被中止重新记为已停`
  - `tests/goal/state-machine.test.ts` :: `派单145-A5/A6 手动暂停不被真实用户消息解除；自主续跑/子会话通知/无入站消息等非真实用户回合不清除 user_stopped`
  - `tests/goal/state-machine.test.ts` :: `R55/R143-B 用户明确要求继续：真实用户回合中 session_goal_update 清除停止原因与计数、恢复循环；工具返回值说明已恢复`
  - `tests/goal/state-machine.test.ts` :: `R55 自主续跑触发的 session_goal_update 不清零、不恢复停止原因；工具返回值说明未恢复`
  - `tests/goal/state-machine.test.ts` :: `派单143-B 错误分类（R57改）：网络/Provider报错/进程退出/额度/发送失败均落事实并等待重试；error 无资格仅现场只读受阻；不可恢复直接停`
  - `tests/goal/state-machine.test.ts` :: `派单143-B 防空转：连续 3 次自动续跑回合无工具调用/需求变化/子会话变化 → 已停·没有新进展；有工具调用即重置计数`
  - `tests/goal/state-machine.test.ts` :: `派单143-B/R57-04 幂等与重启：每个正常结束回合最多续跑一次；已发出途中重启不重发；未落定 sentAt 重启进入核对中且不换编号`
  - `tests/goal/state-machine.test.ts` :: `派单143-B §七 随机事件序列（固定种子）：约束始终成立——失败绝不发送、每回合至多一次、发送必计数、受阻后无用户操作不恢复`
  - `tests/goal/remote-wait.test.ts` :: `R52 主机一直离线：连续 1 小时零续跑零耗次，胶囊如实显示主机离线；恢复后仍按三条件判定`
  - `tests/goal/remote-wait.test.ts` :: `R52 多主机：正常等待期间不抹掉离线的 B，A 完成仍因 B 等待，长时间零续跑且只点名 B`
  - `tests/goal/remote-wait.test.ts` :: `R52 运行中派出远端子会话后主机离线：waitingOn 归零且回合正常结束也不误续跑；恢复后子在跑仍等，子确结束恰续跑一次`
  - `tests/goal/remote-wait.test.ts` :: `R52 运行中 waitingOn 一瞬升高随即归零（快照/去抖合并窗）：仍保留远端事实不误续跑，恢复后核验子结束才续跑一次`
  - `tests/goal/remote-wait.test.ts` :: `R52 运行中观察到远端等待但主机目录已无在线候选：无法核实按等待离线处理，不误续跑；恢复探针确认子结束后恰一次`
  - `tests/goal/remote-wait.test.ts` :: `R52 从未派出远端子会话的目标：即使存在长期离线的无关主机，也零查询不受阻并正常续跑一次`
  - `tests/goal/live-runtime.test.ts` :: `live store：从 agent_update upsert 补齐 waitingOn/localWaitingOn/nextTurnPending`
  - `tests/goal/live-runtime.test.ts` :: `live store：重连 snapshot 重新播种；stop 后清空`

### REQ-18：用户要求目标模式运营时 AI 可经确定性边界核实自启目标
- 状态：`active`
- 来源：用户原始指令（2026-12-20 两条批注，派单 63 返工 1；批注 2 否决了原「逐字引用 + 意图词」核实方案）
- 原始需求：用户两条批注原文（派单 63 返工 1，批注 2 否决原「逐字引用 + 意图词」方案）——
  1. 「不必用用户原话。不论用户以什么形式设置目标，AI 都应在充分理解用户目标后，用最合适的方式整理成目标；后续执行中，AI 自己发现的补充、用户给出的新要求或补充，AI 都应重新整理并更新目标。」
  2. 「不必出现“目标模式”“/goal”“goal mode”等字样。只要 AI 理解用户是让它以目标模式运行，就可以触发。」
- 验收场景与真实宿主契约：
  1. `session_goal_start(text, rationale)`：text 为 AI 充分理解后整理的完整目标正文（1–8000 字，建议含目标、成功标准、关键约束，不是用户原话摘抄）；rationale 一句话判断依据（必填 ≤500 字，写入文档供审计）。交互式根会话 `agent.open.before` 始终注入该工具与简短提示；子会话、后台、非交互会话不注入任何目标工具。意图由 AI 判断，程序只守确定性边界。
  2. 确定性边界（程序判定，任一不过拒绝且不写任何数据）：① 只允许交互式根会话调用（`context.agent.parentAgentId/background` + 新鲜快照 `labels["paseo.parent-agent-id"]`/`background`，与 onOpenBefore 一致）；② 已有生效目标拒绝并提示改用 `session_goal_update`（事务内新鲜读再守一道）；③ 本回合必须由真实用户消息触发——`latestInboundMessage` 从 tail wholeTurns 页取最新入站消息：`user_message` 且 messageId/clientMessageId 均不带 `session-workbench:` 前缀 → 允许；本插件续跑/接力消息（前缀命中）、其他会话消息/通知/定时任务（宿主投影为 `tool_call`，callId 前缀 `paseo-agent-message:` / `paseo-system:` / `paseo-change-request:`）、整页无入站消息 → 一律拒绝；读取失败 fail-closed 拒绝。宿主依据（0.22.0，解包副本与安装 asar SHA256 全等；0.22.1 envelope.js 投影前缀与 tool_call 判定复核未变）：session.js:8630-8754、agent-subscriptions/index.js:315-329、envelope.js:104-112/253-266/285-368、agent-manager.js:196-207/6273-6301、agent-prompt.js:281-282/351-353；真实时间线样本与夹具溯源见 `artifacts/goal-zero/fix-63/_scratch/trigger-source-evidence.md`。
  3. 通过后沿用 set 事务新建（revision 递增），写入 `origin: "ai"`、`rationale`、`triggerMessageId`（触发消息的宿主稳定标识 messageId/clientMessageId）；不发送 set 通知（AI 正处回合中），之后由 reconcile 照常接管续跑；已完成/已取消/已删除（非生效）文档不阻止新建。
     派单 73-A：成功返回的 message 同步告知后续如需调整可调 `session_goal_update`，全部完成并经实测验证后可调 `session_goal_complete` 或输出 `<!-- GOAL_COMPLETE -->` 退出目标模式。
  4. 胶囊清楚标出「AI 根据你的消息启动」（执行状态仍在）；服务端持久化 `origin/rationale/triggerMessageId` 与胶囊提示保留，目标面板滚动区不再展示来源与理由（2026-12-20 用户明确精简，派单 91）；用户一键删除即彻底退出（沿用现有删除语义）；旧文档无 origin 按 user 处理。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/start.test.ts` :: `start 成功：根会话 + 真实用户消息触发 → origin ai、rationale、triggerMessageId 落盘，不发通知`
  - `tests/goal/start.test.ts` :: `start 成功：antigravity 回放用户消息（user_message_chunk 形状）同样认可`
  - `tests/goal/start.test.ts` :: `start 拒绝：子会话调用（parentAgentId 或 parent 标签）→ 不写数据`
  - `tests/goal/start.test.ts` :: `start 拒绝：后台会话调用 → 不写数据`
  - `tests/goal/start.test.ts` :: `start 拒绝：已有生效目标 → 拒绝并提示改用 session_goal_update，不写数据`
  - `tests/goal/start.test.ts` :: `start 允许：目标已完成/已删除（非生效）时可新建，revision 递增`
  - `tests/goal/start.test.ts` :: `start fail-closed：时间线读取失败 → 拒绝且不写入`
  - `tests/goal/start.test.ts` :: `start 参数边界：text 1–8000 字、rationale 必填限长 500 由 schema 强制`
  - `tests/goal/start.test.ts` :: `start 注入：无目标根会话拿全部 4 个目标工具；子会话/后台/非交互什么都拿不到（派单 73-A）`
  - `tests/goal/start.test.ts` :: `start 之后回合结束由 reconcile 照常接管续跑`
  - `tests/goal/mid-session.test.ts` :: `忠实单次 open.before 生命周期：中途 start → 续跑自包含 → 同一工具实例 update/complete → 后续 0 续跑（派单 73-A）`
  - `tests/goal/trigger-source.test.ts` :: `触发判定：真实用户消息（UUID/回放 chunk 形状）→ user`
  - `tests/goal/trigger-source.test.ts` :: `触发判定：本插件续跑/接力消息（session-workbench 前缀）→ plugin`
  - `tests/goal/trigger-source.test.ts` :: `触发判定：agent_message/通知/heartbeat/change-request → non-user`
  - `tests/goal/trigger-source.test.ts` :: `触发判定：跳过 assistant/reasoning/普通工具调用，取最新入站；空页 → null`
  - `tests/goal/trigger-source.test.ts` :: `触发判定：混合回合取最新入站（通知在后 → non-user；用户在后 → user）`
  - `tests/goal/trigger-source.test.ts` :: `start 拒绝：本插件续跑消息触发的回合 → 拒绝且不写数据`
  - `tests/goal/trigger-source.test.ts` :: `start 拒绝：其他会话通知消息触发的回合 → 拒绝且不写数据`
  - `tests/goal/trigger-source.test.ts` :: `start 拒绝：通知 steer 进用户回合（最新入站是通知）→ 拒绝`
  - `tests/goal/trigger-source.test.ts` :: `start 允许：续跑之后用户新消息 steer 进来（最新入站是真实用户）→ 成功`
  - `tests/goal/trigger-source.test.ts` :: `start 拒绝：整页无入站消息（纯 AI 输出回合）→ 拒绝且不写数据`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 来源精简（派单91）：origin ai + rationale + history 齐全时滚动区仅展示 goal.text，整个面板绝不渲染来源/理由（REQ-18）`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPill 胶囊（R57）：可见文案状态词优先，AI 来源完整保留在无障碍标签/提示（REQ-18）`
  - `tests/browser.mjs` :: `派单79 G8: 8000 字长目标`
  - `tests/native-ui.mjs` :: `派单83 N13: 8000 字长目标直接打开`

### REQ-20：AI 持续整理并更新目标，修订历史可审计
- 状态：`active`
- 来源：用户原始指令（2026-12-20 批注 1，同 REQ-18；派单 63 返工 1 §B）
- 原始需求：用户批注原文「后续执行中，AI 自己发现的补充、用户给出的新要求或补充，AI 都应重新整理并更新目标。」（派单 63 返工 1 §B）
- 验收场景与真实宿主契约：
  1. `session_goal_update(text, changeNote)` 交互式根会话始终注入（派单 73-A：真实宿主仅触发一次 open.before，中途激活的目标必须可更新）；只允许交互式根会话调用（判定同 REQ-18）；text 为重新整理后的最新完整目标正文（覆写，不是追加碎片，1–8000 字），changeNote 一句话变更说明（必填 ≤500 字）。
  2. 每次更新 revision+1 并写入修订历史 `{ text, changeNote, source: "ai" | "user", at }`，服务端持久化保留最近 20 条 `history` 供审计（GOAL_HISTORY_LIMIT），目标面板滚动区不再展示修订历史（2026-12-20 用户明确精简，派单 91）；用户面板手动编辑走 control update：历史 source user、默认仍发送变更通知（既有语义不变）；AI 更新绝不向本会话发送目标变更消息（避免自激循环）。
  3. 注入提示词补充：用户提出新要求或补充、AI 发现关键补充时调用 update 重新整理；不得借更新删掉用户明确提出的要求或降低验收标准，确需取舍时先问用户。「胶囊最新目标是最高权威」规则不变。
  4. 无生效目标时调用 update 确定性拒绝且不写数据（fail-closed，绝不覆盖历史文档）；工具本身仍随交互式根会话注入（派单 73-A）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/start.test.ts` :: `update 成功：覆写正文、revision 递增、修订历史 source ai，绝不发送变更消息`
  - `tests/goal/start.test.ts` :: `update 历史有上限：保留最近 20 条，超出丢弃最旧`
  - `tests/goal/start.test.ts` :: `update 拒绝：无生效目标时仍注入但调用确定性拒绝且不写数据（派单 73-A）`
  - `tests/goal/start.test.ts` :: `update 拒绝：子会话调用 → 不写数据`
  - `tests/goal/start.test.ts` :: `update 注入：目标生效时根会话拿到 start/update/complete/cancel 与权威规则`
  - `tests/goal/start.test.ts` :: `用户手动编辑回归：仍发送变更消息，修订历史 source user`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 修订历史精简（派单91）：多条 history 时面板绝不渲染修订历史/changeNote/历史正文，滚动区仅目标全文（REQ-20）`
  - `tests/browser.mjs` :: `派单79 G8: 8000 字长目标`
  - `tests/native-ui.mjs` :: `派单83 N14: 长目标四条路径`

### REQ-19：插件离线期间输入的 /goal 不丢失
- 状态：`active`
- 来源：用户原始指令（2026-12-20）；加注：主控在线上发现的缺口（用户最早在 Antigravity 用原生 /goal 开启目标模式时插件尚未安装，该命令未被记录，切换 Provider 后无机制回到目标模式）
- 原始需求：插件不在线期间输入的 /goal 不能丢失：插件启动或会话重开时，没有目标文档的根会话应回查时间线找回最后的 /goal 并恢复目标模式；用户已删除的目标绝不复活。（派单 63 §2.4）
- 验收场景与真实宿主契约：
  1. 插件启动扫描（startupScan）与 `agent.open.before`（reason resume/create）时，对没有目标文档的交互式根会话回查时间线最后 N 条 `user_message`（默认 50，`offlineLookbackUsers` 可配置；tail/before 分页 + wholeTurns，单页 100 条、最多 10 页有界读取），找到最后一条 `/goal <文本>` 或 `/goal clear|cancel`。
  2. 最后一条是 `/goal <文本>` 且其后 assistant 消息无 `GOAL_COMPLETE` / `GOAL_CANCELLED` 标记（沿用 detectGoalMarker 的代码块剥离规则，被代码块包裹的不算）→ 补建目标（`origin: "user"`）并按 reconcile 规则恢复：启动扫描立即 reconcile；open.before 钩子内绝不 await 对正在打开会话的写入，异步补建后短延迟（默认 1500ms）汇入 reconcile。
  3. 最后一条是 clear/cancel，或其后出现完成/取消标记 → 不做任何事；已有目标文档（含 completed/cancelled/deleted/损坏）的会话一律不回查，避免把删掉的目标复活；事务内新鲜读再次确认无文档才写，并发出现文档绝不覆盖。
     派单 74：回查仅对设目标（set）生效——最后一条是 `/goal pause` 或 `/goal resume` 同样不补建，绝不复活已关闭目标。
  4. 回查失败（读取超时或报错）只记脱敏日志，不阻塞会话打开与启动扫描（零 unhandledRejection）；子会话（labels 判定）与后台会话（宿主默认列表排除）不参与回查。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/offline.test.ts` :: `离线回查：无目标文档且最后 /goal X 无完成标记 → 启动扫描补建 origin user 并续跑`
  - `tests/goal/offline.test.ts` :: `离线回查：open.before resume 异步补建不 await 写入，补建本身不自动接力（无 completed 事实）；宿主补报正常结束后续跑；refresh 不回查`
  - `tests/goal/offline.test.ts` :: `离线回查：补建后会话运行中不催促`
  - `tests/goal/offline.test.ts` :: `离线回查：/goal 之后出现 GOAL_COMPLETE → 不补建`
  - `tests/goal/offline.test.ts` :: `离线回查：代码块包裹的 GOAL_COMPLETE 不算 → 仍补建`
  - `tests/goal/offline.test.ts` :: `离线回查：/goal 之后出现 GOAL_CANCELLED → 不补建`
  - `tests/goal/offline.test.ts` :: `离线回查：最后一条命令是 /goal clear 或 cancel → 不补建`
  - `tests/goal/offline.test.ts` :: `离线回查：已有 deleted 文档绝不复活（completed/cancelled/损坏同样）`
  - `tests/goal/offline.test.ts` :: `离线回查：窗口内无 /goal 命令 → 不补建`
  - `tests/goal/offline.test.ts` :: `离线回查：/goal 超出最后 N 条 user_message 窗口 → 不补建（有界回查）`
  - `tests/goal/offline.test.ts` :: `离线回查：读取失败只记脱敏日志，不阻塞启动扫描与会话打开`
  - `tests/goal/offline.test.ts` :: `离线回查：子会话与后台会话不参与回查`
  - `tests/goal/pause.test.ts` :: `离线回查：/goal pause 或 resume 绝不补建目标、绝不复活已关闭目标`

### REQ-21：客户端斜杠命令全权接管 /goal，单一权威目标架构
- 状态：`active`
- 来源：用户原始指令（2026-12-20 批注正式拍板，`batch: 22cfec1d-273b-4c42-b36e-bf3666789f24` 批注 2「同意」；派单 67。主控已核实 Paseo 0.22.0 web-ui 客户端源码及 agy 1.6.1 全文扫描 /goal 误触事实）
- 原始需求：将目标模式升级为单一权威架构——由客户端 `addSlashCommand("goal")` 在消息发出前全权拦截并接管 `/goal`，彻底杜绝底层 provider（Claude/Antigravity/Codex/OMP）原生 `/goal` 劫持、双轨状态漂移及 Stop hook 无视跨主机 waitingOn 空转烧额度。
- 验收场景与真实宿主契约：
  1. 客户端注册 `addSlashCommand({ name:"goal", context:"agent", description:"设置、恢复或清除当前会话目标（由会话工作台统一接管）", argumentHint:"<目标内容> | pause | resume | clear（留空打开面板）" })`（argumentHint 派单 74 对齐 Codex 四子命令）；宿主依据（0.22.0 web-ui 主控核实；0.22.1 web bundle 复核未变）：拦截发生在发送前（命中短路执行插件回调，不调发送接口），优先级 Paseo 内置客户端命令 > 插件命令 > Provider 原生命令，自动补全 mergeSlashCommandSources 跳过 provider 广播的同名 /goal。派单 100-C L-5：manifest 底线抬升 >=0.22.0（addSlashCommand 自 0.22.0 在位、四机统一 0.22.1），移除旧宿主缺失守卫直接注册，cleanup 纳入 removers；宿主缺失该 API 时加载即失败（fail-fast）。
  2. 单一权威解析纯函数 `parseGoalSlashArgs`（shared/goal/parse.ts，客户端与单测共用）：trim 空 → open（openScreen session-goal-edit + agentId）；clear/cancel 整词忽略大小写 → delete RPC；pause 整词忽略大小写 → pause RPC（派单 74）；resume 整词忽略大小写 → resume RPC；其余非空文本 → set RPC（notify:true），超 8000 字抛清晰中文错误（不前端截断、不静默吞掉）。服务端 `parseGoalCommand` 与 `applyCommand` 同步识别 `/goal pause`、`/goal resume` 为 CLI（paseo send）兜底，与面板 RPC 完全同语义（派单 74）。
  3. control 语义收口：set notify:true 新建发启动通知、替换生效目标发变更通知；resume 仅生效目标可恢复（拒绝复活 deleted/completed/cancelled）；closeGoal（delete/complete/cancel//goal clear）显式清空 loop，杜绝关闭后残留过期执行态。
  4. 废弃双轨 nativeGoalProvider 宽限让出特判：移除 applyCommand 原生段写入与 reconcileNow native-grace 分支及相关死代码（nativeGraceMs/reopened/native-grace 触发源）；schema 保留 nativeGoalProvider（null/string）与 native_loop_lost 容忍旧历史文档，不升 version，新写入统一 null；服务端 turn.before/turn.after applyCommand 与 recoverOfflineGoal 保留为 CLI（paseo send）/插件离线兜底。
  5. 插件提示词与消息模板零裸 /goal 字样（agy 1.6.1 会扫描任意提示词文本中的 /goal 误激活原生循环）：全部构造器在不含 /goal 的输入下输出零 /goal 匹配，用户 doc.text 原样透传不改；续跑/接力消息含自检验收纪律（宣告完成前逐条对照成功标准核验真实执行/测试证据，禁止凭记忆或未实测宣称完成）。
  6. C2 日志脱敏自检：全仓 console.(log|warn|error) 无原始错误对象/未脱敏 .message/.stack/String(err) 直出；本轮收敛 native-selection-menu 降级公告与 failureText（经 sanitizeText）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/parse.test.ts` :: `parseGoalSlashArgs：空参打开设置面板`
  - `tests/goal/parse.test.ts` :: `parseGoalSlashArgs：clear/cancel 整词忽略大小写 → delete`
  - `tests/goal/parse.test.ts` :: `parseGoalSlashArgs：resume 整词忽略大小写 → resume`
  - `tests/goal/parse.test.ts` :: `parseGoalSlashArgs：目标文本 trim 后 set（多行保留）`
  - `tests/goal/parse.test.ts` :: `parseGoalSlashArgs：超 8000 字抛清晰中文错误（不截断不静默）`
  - `tests/goal/parse.test.ts` :: `parseGoalSlashArgs：pause 整词忽略大小写 → pause`
  - `tests/goal/parse.test.ts` :: `parseGoalCommand：/goal pause 与 /goal resume → pause/resume（CLI 兜底）`
  - `tests/ui-structure/goal-slash.structure.test.tsx` :: `slash 注册契约：name goal、context agent、description 与 argumentHint 按派单 67/74`
  - `tests/ui-structure/goal-slash.structure.test.tsx` :: `slash 空参打开设置面板（openScreen session-goal-edit + agentId）`
  - `tests/ui-structure/goal-slash.structure.test.tsx` :: `slash clear/cancel 整词忽略大小写 → RPC delete；resume → RPC resume`
  - `tests/ui-structure/goal-slash.structure.test.tsx` :: `slash pause 整词忽略大小写 → RPC pause（派单 74）`
  - `tests/ui-structure/goal-slash.structure.test.tsx` :: `slash 目标文本 → RPC set notify:true；超 8000 字拒绝且不截断不静默`
  - `tests/ui-structure/goal-slash.structure.test.tsx` :: `slash L-5 底线 >=0.22.0：无 addSlashCommand 的宿主加载即失败`
  - `tests/requirements/client.test.ts` :: `统一入口注册需求胶囊（连同目标/批注入口），cleanup 正确注销全部注册`
  - `tests/goal/prompt.test.ts` :: `提示词零裸 /goal：全部构造器在干净输入下输出零 /goal 匹配`
  - `tests/goal/prompt.test.ts` :: `提示词零裸 /goal：用户目标文本原样透传（不改用户自己写的内容）`
  - `tests/goal/prompt.test.ts` :: `续跑与接力提示包含自检验收纪律（逐条对照成功标准、禁止凭记忆宣称完成）`
  - `tests/browser.mjs` :: `派单106-A G3: 查看态经官方 Markdown 块级渲染`

### REQ-22：需求清单子系统根治改造——精简回显、完成判据、停滞预警与目标联动（派单 77 / R24）
- 状态：`active`
- 来源：用户原始指令（2026-12-20 用户批准，`paseo-island/dispatch-77-sw-requirements-overhaul.md` §1/§3；根因为 goal-zero 战役实测：requirement_upsert 全量 detail 回吐在长会话被截断落盘、切模型/重开后清单黑盒、提示词诱导叠罗汉、目标续跑不带未闭索引、session_goal_complete 不核查 openIds）
- 原始需求：需求清单在长会话中始终可见、可关单、不膨胀：工具回显默认精简（不再回吐全文 detail），每条需求有一句话 doneWhen 完成判据，系统对陈旧/膨胀/缺判据条目给出确定性提醒；每次打开会话 AI 都能看到未关闭需求的精简索引；目标续跑附带同一索引，标记目标完成前默认核查未关闭需求；面板展开态让用户看到「做到哪一步即关单」。
- 验收场景与真实宿主契约：
  1. requirement_upsert/requirement_list 默认回显精简 items（严格不含 detail）且始终附带 nudges；list 经 includeDetail:true 取全文、ids（≤50）精确拉取；upsert 的 doneWhen 传空串/纯空白视为清空，staleTurns 禁止入参，被触碰条目停滞计数归零。
  2. agent.open.before 对交互根会话在确有未关闭需求且 appendSystemPrompt !== false 时，于需求规范之后追加 <session-requirements-open> 精简索引（默认 ≤12 条，超出附其余 N 条指引）；metadata 损坏/读取异常按脱敏 warning 静默降级，绝不阻塞会话打开；本次 tools 被禁用时仅注入只读索引（allowToolHints:false），不引导调用被禁工具；无未闭需求不注入。
  3. agent.turn.after 与目标引擎共用同一按 agentId 串行事务管理器：in_progress 条目 staleTurns 静默 +1（封顶 999，不改 revision/条目与文档 updatedAt）；无 in_progress 或全部已达上限零写入、无关会话零 RPC、已归档不累计；失败非致命脱敏警告，绝不向任何会话发消息。
  4. 目标回合续跑消息附带精简未闭需求索引并引导每轮自检关单（插件文案零裸斜杠 goal，索引为用户数据透传）；session_goal_complete 有未关需求默认 fail-closed 拒绝（零写入、目标保持生效、返回 id/status/title/doneWhen 精简列表与放行通道指引），allowOpenRequirements:true 且 openRequirementsReason 非空才放行（返回留痕摘要）；面板手动完成与 session_goal_cancel 畅通无阻；未接入需求回调的独立引擎行为与旧版一致。
  5. 共享契约 version 1 不变：doneWhen/staleTurns 均为可选字段，旧 metadata 100% 无损兼容；客户端折叠态视觉 100% 不变，展开态有 doneWhen 时在 latestNote 上方渲染「完成标准：」行。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r24-brief-nudges.test.ts` :: `doneWhen 与 staleTurns 为可选字段：旧条目（无新字段）100% 无损兼容`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `requirementBriefItemSchema 严格不含 detail（也不含 createdAt），字段边界与完整条目一致`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `默认上限 12 条：超出附一行其余 N 条指引；maxItems 可定制`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `工具入参禁止 staleTurns；doneWhen 超 300 拒收（schema 严格）`
  - `tests/requirements/r24-hooks.test.ts` :: `有未关闭需求：规范提示词之后追加 <session-requirements-open> 索引（含 id/status/doneWhen）`
  - `tests/requirements/r24-hooks.test.ts` :: `metadata 损坏：脱敏 warning 降级，不注入索引但绝不阻塞会话打开（工具照常）`
  - `tests/requirements/r24-hooks.test.ts` :: `工具被宿主禁用（capabilities.tools:false）：仅注入只读索引，不引导调用被禁工具`
  - `tests/requirements/r24-hooks.test.ts` :: `in_progress 条目 staleTurns +1；不改 revision/updatedAt（条目与文档）；其他状态不动`
  - `tests/requirements/r24-hooks.test.ts` :: `封顶 999：已达上限不再变化且不做冗余写入`
  - `tests/requirements/r24-hooks.test.ts` :: `无 in_progress 条目零写入；无文档/已归档零写入；无关会话零 RPC`
  - `tests/requirements/r24-hooks.test.ts` :: `静默纪律：累计全程只读快照与写 metadata，绝不向任何会话发送消息`
  - `tests/goal/r24-linkage.test.ts` :: `R24 续跑联动：有未闭需求时续跑消息附带 <session-requirements-open> 精简索引（零裸斜杠 goal）`
  - `tests/goal/r24-linkage.test.ts` :: `R24 续跑联动：无未闭需求不附带索引；回调读取失败安全降级不阻断续跑`
  - `tests/goal/r24-linkage.test.ts` :: `R24 完成守卫：allowOpenRequirements:true 缺原因/纯空白原因一律拒绝零写入`
  - `tests/goal/r24-linkage.test.ts` :: `R24 完成守卫：allowOpenRequirements:true 且原因非空放行，返回留痕摘要`
  - `tests/goal/r24-linkage.test.ts` :: `R24 统一入口：turn.after 停滞累计与目标续跑协同（同一 tx），续跑携带最新未闭索引`
  - `tests/goal/r24-linkage.test.ts` :: `R24 统一入口：完成守卫经真实接线生效——有未关需求拒绝，面板完成畅通`
  - `tests/browser.mjs` :: `派单79 R1: 需求面板折叠态不显示「完成标准：」`
  - `tests/browser.mjs` :: `派单79 R2: 点击「标记完成」`
  - `tests/native-ui.mjs` :: `派单83 N16: 需求面板移动底抽屉`

### REQ-23：切号期间禁止目标续跑打扰切号，落定后按需续跑（R37）
> **2026-12-23 派单 145 改定（设计四点五.9），派单146-S S-1 补充**：账号切号是否发生不再由内存观察 `switching→idle` 判定（删除 `settledSwitch`/`guardLastStatus`），改读守卫文件持久 `lastSwitch:{id,at}` 并与目标文档 `lastSwitchId` 比较：编号变化且守卫空闲才算一次切换（清故障受阻、每次至多一条 `goal-relay`）；守卫忙只保证零发送并保持观察，不写基线；重启后同样补判。**首次见到编号（目标尚无 `lastSwitchId`，常见于装上新版后或守卫文件重建后的第一次真实切号）按事实时间判定**：`lastSwitch.at >= max(lastTurn.at, obstruction.since)`（只取存在者；`lastTurn.at` 为回合结束时间）→ 切号发生在最近结果/受阻之后，按真实切号写编号并 `applySwitchFact`；`lastSwitch.at` 更早或两者皆无 → 升级前历史编号，只记基线不接力不清阻碍。暂停/手动停止/上限/无进展等既有规则不变（只记编号、不解除、不接力不计数）。旧版账号插件无该字段时不识别切号、不接力，未确认的切换中断还原为真实回合结果停在受阻/已停等用户。守卫 fail-open/三态 `status`/`isBusy`/`watchAgent` 去抖与生命周期语义保持不变；`quota_wait` 直接恢复 idle（编号不变）仍不算切换。
> **2026-12-23 派单 143-B 并入 R56（design-goal-state-machine.md 四点五节）**：本节与下方 143-B 改定注及旧条文中“quota_wait 落盘后释放监听”“切号期间失败/中止落定后按最后事实落盘受阻/已停、不自动接力”“落定只发 goal-continue”等冲突内容被本条取代。真实账号切号（守卫 `switching` 进行中→落定 idle，或 `quota_wait` 中先观察到进入 `switching` 再落定）是确定切换事实：切号期间零发送；由切号造成的 `canceled/failed` 记切换中断，不落 user_stopped/turn_failed/其他受阻；落定清除故障类受阻（含此前额度/网络/报错/发送失败等），保留手动暂停/用户停止/次数上限/无进展；空闲未完成时经 `decide` 返回 `resuming/continue` 发送恰好一条 `goal-relay`（带目标全文，计入续跑次数），账号插件已续上运行/排队时零重复；`quota_wait` 直接恢复 idle 不算真实切号，保持受阻不自动续跑。引擎在额度等待期间保留守卫监听以识别后续真实 `switching→idle`，该监听释放见 dispose/pause/终态/close；监听轮询是外部守卫观察，不是按时间自动恢复。
> **2026-12-23 派单 143-B 改定（依据：design-goal-state-machine.md §四；dispatch-143-b.md §五）**：切号守卫读取器 fail-open 契约保留；引擎侧总闸仍保证真实切号进行中零发送、不写 loop 结论；`quota_wait` 如实落盘受阻原因“额度已用完”并释放监听；切号期间失败/中止先只记 `lastTurn` 事实，落定后按最后事实落盘受阻/已停，绝不自动恢复；账号插件自行续上并正常结束的回合按正常流程判定，本引擎不重复发送、不探测其他会话或额度来恢复。旧“canceled 不记 user_stopped / 落定空闲自动续跑一次 / 写 loop.resuming”等被取代。
- 状态：`active`
- 来源：用户原始指令（2026-12-21 `paseo-island/dispatch-107c-r37-switch-goal-sync.md` R37；本机 cage daemon.log 第一手实证 2026-12-20T23:10:33Z–23:11:02Z：antigravity-accounts 开始切号关闸仅 1.08 秒后，本插件不知情发出 goal-continue 合成续跑撞 agy-bridge 闸门触发假 turn_failed 与手机推送，被拦消息还在切号完成后被盲目原样补发；重载触发的 open.before 1500ms 接力定时器与 turn_failed 30s 重试定时器同样在切号窗口内撞闸或与切号插件自动续跑冲突）。
- 原始需求：antigravity 真实切号期间，目标引擎绝不发送任何合成消息（续跑/接力/有界重试/open.before 接力定时器）打扰切号；切号诱发的 canceled 绝不误判为用户手动停止，闸门报错/agent_error/agent_closed 绝不记 turn_failed 或消耗重试次数；切号落定后按最新权威快照重判——已被切号插件自动续跑、等待子任务、已暂停、已停止、达上限的会话零发送，确实空闲且未被自动续跑的会话才发送一条最新目标续跑消息。切号前已 user_stopped/max_continuations 的目标落定后仍保持阻断不乱恢复。R34（-32042 软额度出错态）与 R36（官方 Markdown 查看态与移除编辑）既有行为零回归。
- 验收场景与真实宿主契约：
  1. `server/goal/switch-guard.ts` 读取器（零三方运行依赖，纯 node:fs/path/os，路径/时钟/PID 存活检测可注入）：默认路径为 resolvePaseoHome 下 `plugin-data/antigravity-accounts/switch-guard.json`；fail-open 铁律——文件不存在/读取失败/JSON 非法/version 不符/provider 不符/字段类型非法（含可选布尔 quotaWaiting 非布尔）/写入进程 PID 已死（process.kill(pid,0) ESRCH；EPERM 视为存活）/心跳陈旧（now-updatedAt 超 5 分钟；仅 pendingResume 且非 active 非关闸非 quotaWaiting 形态用 90 秒短 TTL）一律放行；仅 antigravity 与 antigravity/ 前缀 provider 受约束，其他 provider 恒放行。派单 109-B（F4）：解析可选布尔 quotaWaiting（缺省 false 兼容旧写入器），新增三态权威 `status(provider, agentId): "idle"|"switching"|"quota_wait"`，isBusy === status !== "idle"。
  2. busy 三条件（status 三态口径）：switching——active 且相位 draining/switching/reloading/resuming，或关闸且该会话不在 allowedAgentIds 已核验放行名单（覆盖 recovery 未核验会话），或（非 quotaWaiting 的）pendingResumeAgentIds 含该会话且在 90s settle TTL 内（等待切号插件自己的续跑/补发落定，避免重复续跑）；quota_wait——!active && !gateBlocked && quotaWaiting===true && pendingResumeAgentIds 含该会话且在 5min 心跳 TTL 内（全账号耗尽等待额度恢复，写侧 30s 心跳保鲜）；idle——其余全部（严格 fail-open）。
  3. reconcile 总闸位于 user_paused 铁壁守卫之后、canceled/stallAndRetry/sendContinuation 判定之前：guardStatus !== idle 时 deferForSwitch 取消该会话全部 retry/confirm/open.before 定时器与确认标志、登记守卫监听，绝不发送任何消息；switching 温和写 loop resuming（接力中，保留 attempts/lastTurnId），quota_wait 诚实写 loop stalled/quota_wait（派单 109-B F4：直白中文「所有账号额度已用尽，等待账号额度恢复后自动续跑」，不消耗重试、已是 stalled/quota_wait 不重复刷写）；终态 user_stopped/max_continuations 绝不覆写。turn.before/running/nextTurnPending 仍照常写 running 并释放监听。open.before 撞切号（含 quota_wait）时严禁启动 1500ms 接力定时器（仍注入全部 4 个目标工具与规则，user_paused 保护保留）。quota_wait 不在 blocked 终态名单（仅 user_stopped/max_continuations 阻断自动恢复），账号恢复切号落定后由 switch-settled 按需自动续跑零重复。
  4. watchAgent 仅在有会话因切号被暂缓时启动监听（无暂缓会话零常驻轮询零句柄）：目录级 fs.watch（容错不可用环境）+ 有界 1500ms 轮询兜底（防跨平台/原子 rename 丢事件）；busy→idle 经 350ms 去抖（可注入）二次确认仍 idle 后自动 unwatch 并回调 switch-settled；dispose/pause/archive/close 均释放监听句柄。
  5. switch-settled 落定重判（拉取最新权威快照）：running/nextTurnPending → 写 running 零重复发送；hasActiveWork → 写 waiting 零发送；user_paused/user_stopped/max_continuations/已归档/已关闭目标 → 零发送；确实 idle 且无活跃子任务且未被自动续跑 → 恰好一条最新 goal-continue 续跑消息（error/closed 会话同恢复触发语义，发送即重开）。
  6. 派单 109-B（F4）quota_wait 诚实展示全链路：shared/goal/contracts.ts goalStopReasonSchema 新增 "quota_wait"（goalLoopStateSchema 4 态不变，与 paseo-island-reporter 的 stalled 判定天然兼容）；shared/goal/runtime.ts GOAL_STOP_REASON_LABEL 新增直白中文文案，deriveGoalRuntime 在实时 error 且 loop stalled/quota_wait 时保留 quota_wait 原因（不被通用 agent_error 盖掉）；面板经 GOAL_STOP_REASON_LABEL 自动渲染该原因。跨插件契约：antigravity-accounts 写侧 quotaWaiting 字段（REQ-10 场景 5）+ isSyntheticGoalResumeText 文本兜底双行前缀由 tests/goal/prompt.test.ts 契约锁死断言锁定（F2）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/r37-switch-guard.test.ts` :: `R37-A1: 文件缺失/损坏 JSON/version 不符/provider 不符/字段非法一律 fail-open 放行`
  - `tests/goal/r37-switch-guard.test.ts` :: `R37-A2: 仅 antigravity 与 antigravity/ 前缀受守卫约束，其他 provider 恒放行`
  - `tests/goal/r37-switch-guard.test.ts` :: `R37-A3: 写入进程 PID 已死一律放行；存活（含跨权限 EPERM 口径）才约束`
  - `tests/goal/r37-switch-guard.test.ts` :: `R37-A4: 心跳陈旧超 5 分钟放行；仅 pendingResume 且非 active 非关闸时用 90 秒短 TTL`
  - `tests/goal/r37-switch-guard.test.ts` :: `R37-A5: active 四相位约束；recovery 关闸约束未放行会话、放行已核验会话；pendingResume 约束自身`
- `tests/goal/r37-switch-guard.test.ts` :: `R37-A6: observe 检测 busy→idle 经去抖二次确认后回调恰好一次且保持常驻`
- `tests/goal/r37-switch-guard.test.ts` :: `R37-A6b: observe 去抖窗口内回到 busy 则取消落定，恢复 idle 后重新去抖回调`
- `tests/goal/r37-switch-guard.test.ts` :: `R37-A7: observe 返回的取消函数与 dispose 彻底释放监听，落定不再回调`
- `tests/goal/r37-switch-guard.test.ts` :: `R37-A8: 无 observe 订阅时零轮询零句柄，isBusy 仍按需读取`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B0: 非 antigravity provider 不受守卫影响，回合完成照常续跑`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B1: 真实切号进行中（draining/switching/reloading/recovery）任何触发源零发送零结论写入`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B2（派单145 改契约）: 切号期间 canceled 是切换中断暂不落 user_stopped；落定且持久编号变化后清除/不落阻碍并空闲接力恰好一次`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B3（R57改）：普通失败按临时错误排重试计划、零耗次；切号期间暂缓发送，守卫落定后按真实切号/计划处理`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B4（派单145 改契约）: 切号结束但 pendingResumeAgentIds 仍含该会话时继续等待；落定移除且编号变化后按切换接力恰好发送一条带目标全文的接力`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B5a: 落定时切号插件已自动续跑（running/nextTurnPending）→ 零重复发送，胶囊显示运行中`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B5b: 落定时会话在等待子任务 → 等待子任务零发送`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B5c: 落定时目标已手动暂停 → 零发送保持已暂停`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B5d: 落定时空闲且未被自动续跑 → 只发一条最新续跑消息，重复落定不重发`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B6（派单145 改契约）: 切号前已 user_stopped / max_continuations 的目标，真实切号落定后仍保持阻断不误恢复`
- `tests/goal/r37-engine-state.test.ts` :: `R37-B7（147-S B-2 改契约）: pause 保留唯一常驻观察并记录已处理编号；archive/close/dispose 无可见目标即释放，落定不再触发续跑`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B8: open.before 撞切号——completed 事实在位才暂缓不排 1500ms 定时器，仍注入全部 4 工具与规则；暂停保护保留`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B9: 守卫文件缺失/陈旧时引擎放行，completed 事实照常触发续跑`
  - `tests/goal/r37-switch-guard.test.ts` :: `R37-A9: quotaWaiting 文件 → status quota_wait；非布尔 fail-open；缺省兼容旧写入器；PID 死放行`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B10（R57改）：全耗尽 quota_wait 期间零发送零耗次，落盘额度阻碍并进入等待重试计划`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B10b（R57改）：账号恢复后额度计划仍在等待重试；到点自动续跑恰好一次（点继续可立即恢复另测）`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B11: quota_wait 不覆写 user_stopped/max_continuations，暂停意图保留且不挂监听`
  - `tests/goal/runtime.test.ts` :: `decide 8 受阻：失败回合/发送失败/额度用尽分别如实显示具体原因；agent_closed 死文案删除`
  - `tests/goal/prompt.test.ts` :: `派单 109-B F2（R57改）：续跑仅显示序号不再带/30，接力头部保持；双行头精确匹配`
  - `tests/browser.mjs` :: `派单143-B G17（R57改）真实浏览器：等待重试与频繁停下两状态，桌面1200与390宽文案不溢出、截图留存`
- `tests/goal/r37-switch-guard.test.ts` :: `R37-A10 (SW-01): observe 三态——switching ↔ quota_wait 动态跃迁立即回调 status 且保持常驻`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B12（R56 改契约）: switching 动态跃迁 quota_wait → 同步落盘 quota_wait 并保留监听识别真实切号；quota_wait 直接恢复 idle 不算切换、不续跑`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B13（R57改）: 暂停/被中止/无进展/不可恢复终态在 onOpenBefore 切 Provider 与重开时不覆写、不排接力定时器`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B14: quota_wait 下 onOpenBefore 重开不排定时器、不自动恢复；阻碍保留等用户`
  - `tests/goal/r37-engine-state.test.ts` :: `R37-B15: closeVerified（AI 工具 complete/cancel）释放 switchGuard watcher，落定零发送`

  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 空闲切 Provider：切换落定发送恰好一条含目标全文的接力；目标数据不变；同一 turnId 已续跑过也不被挡住`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 模型切换（不重开会话）：会话状态更新识别 model 与 lastActiveModel 不同，同一流程恰一条接力；重复事件不重发`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 连续快速切换两次：只按最终 Provider 接力恰好一次，目标全文仍送达`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 等待子会话时切换：切换落定不发送；子会话结束后仍由本次切换接力一次`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 切换解除故障类受阻（额度/网络/Provider报错/发送失败/未送达）：空闲后接力一次并计数`
  - `tests/goal/r56-switch-continuation.test.ts` :: `150-A closed completed：稳定满10秒后重新读取才续跑1次；期间归档/运行/dispose 零发送`
  - `tests/goal/r56-switch-continuation.test.ts` :: `150-B closed×{failed,canceled,暂停,上限,无进展,等本机/远端子会话}：均不续跑`
  - `tests/goal/r56-switch-continuation.test.ts` :: `150-C 已归档任何触发零发送、不被取消归档；error 有切换资格恰好接力1次、无资格零发送且不落盘`
  - `tests/goal/r56-switch-continuation.test.ts` :: `150-D 旧快照阻碍写入不覆盖新 turn_failed；旧文档 agent_closed/agent_error 兼容不再落盘`
  - `tests/goal/r56-switch-continuation.test.ts` :: `150-E 固定种子随机序列：closed 只有 completed 且持续稳定满期才续跑，其余状态恒零发送`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 不解除暂停/用户手动停止/不可恢复/无进展：切换落定零接力，目标数据保留`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 切换后再次失败（R57改）：按临时错误转等待重试，不因同一轮切换立即重发；下一次真实切换才清故障并接力`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 反复切换（R57改）：不限总次数，接力计入已续跑次数，每次真实切换仍继续发送一条`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 账号切号守卫由忙转落定：切号期间 canceled/failed 不当成用户停止或受阻；落定后空闲接力一次`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 切号落定时账号插件已续上（running/nextTurnPending）：零重复发送，胶囊显示运行中；该回合完成后正常流程继续`
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 自动切号解除额度受阻：守卫 quota_wait 落盘受阻 → 真实切号 switching→idle 落定清除并接力；单纯额度恢复 idle 不算切换`

### REQ-24：错误与告警文本统一显示漏斗（面板/toast 路径脱敏与中文说明）
> **2026-12-23 派单 145 改定（dispatch-144 接入做法；关闭 SW-Z2-01 与日志门禁 3 个声明项）**：`shared/sanitize.ts` 不再自带任何路径/凭据正则，统一委托共享母版 `shared/private-text-redaction.ts`（`sync-gates --apply --repos session-workbench` 按字节同步，三模板 SHA-256 与 `fix-144/shared-ready.md` 一致）。`sanitizeText`/`sanitizeError` 现为日志/抛错/RPC payload/agent 工具结果/降级公告的唯一出口：`mode:"all"` 路径整段遮为 `[路径已隐藏]`（含主目录、撇号路径、带空格括号路径、UNC/`file:///`/POSIX）、凭据 `[REDACTED]`、邮箱 `[邮箱已隐藏]`、控制字符/换行折为空格、先脱敏后限长 200（`…` 计入）；`formatDisplayError` 保留 fs 错误码中文映射（分类在脱敏前用原始错误完成）、`操作失败：`前缀、空白折叠、先脱敏后限长与幂等，修复 SW-Z2-01。用户正文/目标全文/需求内容不经该出口，由各自存储原样保留（`tests/shared/redaction-145.test.ts` 三条真实持久化路径回归）。旧条文中“各仓独立实现、不跨仓 import”“sanitizeText/sanitizeError 保留正文功能性路径”被本条取代；显示漏斗 wiring 锁不变。`paseoGates.sanitizers` 仍为母版声明的三个精确名称：`sanitizeText`/`sanitizeError` 由收紧后的日志门禁直接执行路径/邮箱/凭据组合哨兵通过；本地非导出 `failureText`（真实降级公告出口）按实际用途以 `paseoGates.sanitizerTests.failureText={file:"tests/annotations/native-selection-menu.test.ts",needle:"派单145-C5 failureText 行为：…"}` 声明真实行为测试，测试断言路径/邮箱/凭据三类哨兵不残留且保留失败原因。未放宽任何门禁规则。
- 状态：`active`
- 来源：用户原始指令（2026-12-22 派单 139 扩展，依据 audit-138-z2 横扫结论与主控核对）。
- 原始需求：所有把错误、告警文本显示给用户的出口（批注/目标/需求面板 setError、session.error、toast.error/notify、web 错误元素 textContent）都经过本仓唯一显示漏斗 `shared/sanitize.ts` 的 `formatDisplayError`；绝对路径不得出现；Node fs 错误码给中文；未识别英文保留脱敏后的细节并加中文说明；脱敏先于截断。规则与 MFO/RWS 一致（各仓独立实现，不跨仓 import）。**显示与正文分离**：`sanitizeText/sanitizeError` 仍用于服务端日志、抛错正文、RPC payload 与 agent 工具结果（会被发送/持久化/再次匹配），绝不加入路径脱敏，以免改写用户批注/目标/需求正文里的功能性路径。
- 验收场景与真实宿主契约：
  1. `formatDisplayError` 语义与 MFO/RWS 一致：fs 错误码（EACCES/EPERM/EBUSY/ENOENT/EMFILE/ENFILE/EIO/EISDIR/ENOTDIR + 通用 E*/UNKNOWN）映射中文；引号内绝对路径整体脱敏、无引号绝对路径跨空格延伸脱敏（Windows 正反斜杠/UNC/file:///POSIX，含空格/中文目录，宁多遮不漏；**全角标点 ，。；：！？、 为路径硬边界**，路径后指引正文保留，派单 139 补充）；凭据脱敏沿用本仓既有规则（Bearer/URL 凭据/敏感键值/≥32 位长串）；非中文开头加 `操作失败：` 前缀，中文结果幂等通过；先脱敏后限长 200；正常 URL、`audio/mpeg`、`and/or`、含 `/` 普通文字不误伤；对象 message 提取。
  2. 显示与正文分离：`sanitizeText/sanitizeError` 保留正文功能性路径（目标工作目录、批注引用路径），仅 `formatDisplayError` 脱敏路径；wiring 锁静态扫描保证未来新增显示出口绕过漏斗（含误用 sanitizeError/sanitizeText 或裸 err.message）即变红，清空（''/null）与非错误 textContent（样式/标签/引用）不误报。
  3. 真实无头浏览器：桌面宽屏批注写入失败携带 fs 错误/含空格私有路径 → 中文分类像素可读且零路径；390 宽移动端同契约。
- 验证级别：`auto`
- 自动化验证：
  - `tests/shared/display-funnel.test.ts` :: `display-funnel: fs error codes map to Chinese without leaking the path`
  - `tests/shared/display-funnel.test.ts` :: `display-funnel: unquoted absolute paths with spaces are fully redacted (R1 semantics)`
  - `tests/shared/display-funnel.test.ts` :: `display-funnel: credentials redacted, unknown gains Chinese prefix, Chinese passes through`
  - `tests/shared/display-funnel.test.ts` :: `display-funnel: normal URLs / MIME / slash prose safe; redaction precedes truncation`
  - `tests/shared/display-funnel.test.ts` :: `派单145-C2/C4: sanitizeText/sanitizeError 作为日志与错误出口统一遮罩路径/邮箱/凭据，不再保留绝对路径`
  - `tests/shared/display-funnel.test.ts` :: `派单145-C1 SW-Z2-01 回归: formatDisplayError 整段遮罩撇号路径、含空格括号路径、纯字母尾词，并保留原因与中文指引`
  - `tests/shared/display-funnel.test.ts` :: `派单145-C1 凭据: formatDisplayError 遮罩带前缀变量名、撇号/空格路径内的配置与邮箱，保留失败说明`
  - `tests/shared/sanitize.test.ts` :: `派单145-C2/C5: sanitizeText 与 sanitizeError 遮罩带空格路径、撇号路径、邮箱、带前缀变量名与全角凭据，保留原因且不改占位形态`
  - `tests/shared/redaction-145.test.ts` :: `派单145-C3: 批注正文、目标全文、需求内容经真实持久化原样保留，绝不经日志/错误脱敏改写`
  - `tests/annotations/native-selection-menu.test.ts` :: `派单145-C5 failureText 行为：原生选区菜单降级 console 日志与上报 detail 遮罩带空格/撇号路径、邮箱和带前缀凭据，保留失败原因`
  - `tests/shared/display-funnel-wiring.test.ts` :: `wiring: every client error-display exit uses formatDisplayError (no raw/body-funnel bypass)`
  - `tests/shared/display-funnel-wiring.test.ts` :: `wiring: display sinks never use the body/log funnel sanitizeError/sanitizeText`
  - `tests/browser.mjs` :: `R139: 桌面宽屏批注写入失败携带 fs 错误与私有路径——中文分类像素可读且零路径`
  - `tests/browser.mjs` :: `R139: 桌面宽屏批注写入失败含空格私有路径——整体脱敏零残片`
  - `tests/browser.mjs` :: `R139: 390 宽移动端批注写入失败含私有路径——错误像素可读且零路径`
  - `tests/shared/path-redaction-vectors.test.ts` :: `path-redaction anchor: full-width punctuation hard boundary keeps guidance (win-cjk-guidance)`
  - `tests/shared/path-redaction-vectors.test.ts` :: `path-redaction anchor: long prefix crosses the cap boundary with no fragment (win-unquoted-space)`

### REQ-25：通用多选卡片——会话需用户挑选/确认时弹勾选卡片（R48，Antigravity 与 DSH 均可用）
- 状态：`active`
- 来源：用户原始指令（2026-12-22 派单 135-A/B 三句原话：①「在会话让我确认的时候，应该用多选卡片的形式，让我选择哪些是用来发送的，而不要一下子给我很多文字，我看不过来」；②「我希望 antigravity 和 DSH 都能支持多选卡片」；③「按照你的建议做到这个插件里」；2026-12-23 派单 155 移植到 R57 基线 `feat/choice-card-r57`）。设计依据 `design-135a.md`（通道 A）：v1 不做自由文本、TTL 默认 72h（1–168 可调）、每会话保留最近 20 张（未提交不淘汰）、保留「至少一个 submitsSelections:true 动作」refine。
- 原始需求：会话需要用户从 ≥2 个离散条目中挑选或确认时，优先弹出可勾选的多选卡片（分组标题 + 勾选行 + 默认勾选 + 动作按钮），替代长段文字让用户逐条回复；Antigravity、DSH 与定时任务创建的顶层会话都要可用。用户勾选后点动作按钮提交，会话收到结构化消息并继续；卡片转「已提交（所选条目 + 所点动作 + 时间）」只读回显，刷新/换设备后仍显示已提交；双端并发提交首写获胜不重复发消息；发送失败可重试（messageId 不变）；过期/归档只读提示；提交异常走统一显示漏斗脱敏展示且零路径泄漏。工具实际附着时注入简短主动使用指引（≤6 行），未附着不注入。所有文案纯文本渲染防注入，UI 令牌取自宿主主题。
- 验收场景与真实宿主契约：
  1. 工具 `request_user_choices` 经 `agent.open.before` 附着，开放范围与 requirement/goal 同过滤（`shouldInjectChoiceTools`：交互根会话、非 background、非 history、无 `paseo.parent-agent-id` 父标签），尊重 `capabilities.tools/disabledTools/appendSystemPrompt`。0.22.3 宿主源码核实：Antigravity 与 DSH（`dsh-managed`）均基于 `runAcpProvider` 经 `plugin-provider.js:1956-1965` 声明 `supportsMcpServers:true`/`supportsAppendSystemPrompt:true`，由 `agent-manager.js:6707-6739` 产出 `capabilities.tools:true` 并经 HTTP MCP（`plugin-tools.js:5-41` + `acp-internal/connection.js:652-756`）暴露；定时任务顶层会话由 `schedule/service.js:870-886` 创建（仅带 `paseo.schedule-id`/`paseo.schedule-run` 无父标签、`background:false`）并由 `agent-manager.js:1540-1547` 以 `purpose:"interactive"` 打开，同样注入；工具立即返回不触发原生 permission 请求，规避 `schedule/service.js:839-841,905-907` 遇 permission 判失败与工具超时。
  2. 时间线匹配双形态：Antigravity `item.mcp.server==="paseo" && item.mcp.tool===CHOICES_TOOL`（`builtin-plugins/antigravity-provider/server/tool-calls.ts:489-519` 归一为 `paseo.<tool>`）；DSH `name` 为 `mcp__paseo__<tool>`/`mcp_paseo_<tool>`/`paseo.<tool>`（`acp-internal/connection.js:2855`）。`matchChoiceToolCall` 校验 `detail.input` 可被 `choiceCardInputSchema` 解析后才渲染；以 `choiceInputKey` 指纹（服务端/客户端同算）定位 `agent.metadata["session-workbench-choices"]` 权威卡片，不依赖 tool_call output。
  3. 提交态经 `useAgent` 响应式读 `agent.metadata["session-workbench-choices"]`（不烘焙进 transform 缓存）；写入与目标/需求共享按 agentId 串行的 `MetadataTransactionManager`（`createChoiceHandlers` 仅在自建 tx 时销毁 tx，绝不提前销毁共享 tx）；回传经 `agents.ref(agentId).send(text,{messageId,activeTurnBehavior:"steer"})`，确定性 messageId `session-workbench:choices:<agentId>:<cardId>`；归档 `agent.archive.after` 无本模块键零 RPC 跳过，有卡片时标 `archivedAt` 拒绝提交。
  4. 状态机（派单 161 紧凑简洁设计 + 16:50 追加修正，桌面/手机严格按宿主传入的 `layout.compact` 区分，不靠窗口宽度自判）：awaiting 头部合并为一行（左标题 14/600 最多两行、去掉装饰图标；右灰色「已选 X/Y」，>5 条加无底色文字按钮「全选/清空」，手机热区 ≥40）；有 hint 时紧跟标题间距 2；条目行单行桌面 32 / 手机 40、行距 0、水平内边距 8、圆角 6、16px 实心主题勾/灰色描边勾选框与首行居中对齐、已选不铺灰底（仅桌面悬停/键盘聚焦浅底/焦点框）；多行条目（带说明或换行标题）上下内边距统一为手机 8 / 桌面 6，保证相邻条目视觉间隔差 ≤4px；长标题自然换行不截断；分组组名 12 灰色、组前 8（首组 0）组后 2；底部按钮桌面 30 / 手机 40、主实心/次描边或无底色/危险用危险色文字、零勾选禁用主按钮并将原因写入无障碍提示（删除“请至少勾选一项后再提交”文本行，勾选前后卡片高度不跳变），服务端同样拒绝零勾选；提交中按钮显示「发送中…」且宽度不跳变、防重复点击；RPC 失败经 `formatDisplayError` 展示中文脱敏错误且零路径泄漏；submitted 收成摘要（头部右侧「已提交」，次行「动作 · N 项 · HH:mm」，所选条目最多 3 行超出「展开全部」，无旧标签/提示；零选纯动作仅显示动作名与时间）；expired/archived 仅标题+右侧状态+一行说明不列条目；send_failed 保留已选摘要 + 红色短句「发送失败」+「重试」（messageId 不变，服务端写脱敏按卡节流 warning）。回传消息固定围栏 `<session-workbench-choices submitted>` + 单行 JSON（cardId/action/selectedIds/submittedAt/messageId）+ 指引。
  5. 入参上限整批拒绝：title≤120、hint≤300、items 1–50（id≤32 字符集 `^[a-z0-9][a-z0-9_-]*$`、label≤160、description≤300）、groups≤8、actions 1–4（label≤40）、ttlHours 1–168；items/actions id 唯一、groupId 必须存在、至少一个 `submitsSelections:true`。每会话保留最近 20 张，超出只淘汰最旧已提交卡、未提交卡绝不淘汰。
  6. 移动端与可读性（派单 161 修订触屏行高：由 44pt 调整为 40pt，依据是本设计条目行与行相连、行距 0 且整行可点；其余可读性与布局门槛均不放宽）：内联时间线条目，卡片圆角 12 / 1px 边框 / 内边距 12 / 区块间距 8 / 无阴影；手机所有可点元素（勾选行、全选/清空、底部动作、展开全部、下方还有内容）高度 ≥40pt；列表滚动容器 `flexShrink:1, minHeight:0`，基于实际测量内容高度与滚动位置判定（桌面最大高度 420、手机 360；超出部分不足 1 行半直接完整显示不出现滚动；仍需滚动且未到底时下沿固定占位显示细分隔线与灰色小字「下方还有内容」，点击向下滚动一屏，滚到底后隐藏且底部按钮不跳动），50 条可滚到底且头部与按钮始终可见、390 宽不溢出；浅/深真实主题下全部状态可见文字 WCAG 对比度达标（正文 ≥4.5:1、次要 ≥3:1）；键盘 Tab/空格可操作。测试默认证据目录收回 `tmpdir()`，收尾采用 5s 有界超时 + SIGKILL + `closeAllConnections`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/choices/contract.test.ts` :: `schema: 合法最小卡片通过`
  - `tests/choices/contract.test.ts` :: `schema: 至少一个 submitsSelections:true 动作（refine）`
  - `tests/choices/contract.test.ts` :: `schema: items 1–50、groups≤8、actions 1–4 上限`
  - `tests/choices/contract.test.ts` :: `schema: 标题≤120、label≤160、description≤300、id≤32 且字符集`
  - `tests/choices/contract.test.ts` :: `schema: ttlHours 1–168，缺省默认 72`
  - `tests/choices/contract.test.ts` :: `schema: groupId 必须存在于 groups`
  - `tests/choices/contract.test.ts` :: `inputKey: 同入参同指纹、与字段顺序无关、不同入参不同指纹`
  - `tests/choices/contract.test.ts` :: `matcher: Antigravity mcp 形态命中`
  - `tests/choices/contract.test.ts` :: `matcher: DSH 三种 name 拼法均命中（mcp__paseo__ / mcp_paseo_ / paseo.）`
  - `tests/choices/contract.test.ts` :: `matcher: 非本工具 / input 不可解析 → 不命中`
  - `tests/choices/contract.test.ts` :: `matcher: 其它 MCP server 不误匹配`
  - `tests/choices/contract.test.ts` :: `view: awaiting / submitted / expired / archived / send_failed`
  - `tests/choices/contract.test.ts` :: `message: 固定围栏 + JSON 含 cardId/action/selectedIds/messageId`
  - `tests/choices/contract.test.ts` :: `prompt: 含工具名时注入简短指引（≤6 行），不含时不注入`
  - `tests/choices/contract.test.ts` :: `filter: 交互根会话（含定时任务顶层会话）注入；background/非交互/父标签拒绝`
  - `tests/shared/unified-server.test.ts` :: `统一入口：R48 工具经真实 open.before 链提供给 Antigravity、DSH 与定时任务顶层会话（子会话/background 不附着）`
  - `tests/choices/service.test.ts` :: `create: 工具立即返回 awaiting_user + cardId，落盘 metadata`
  - `tests/choices/service.test.ts` :: `create: 非法入参整批拒绝 isError，不落盘`
  - `tests/choices/service.test.ts` :: `submit: 首写获胜，回传消息含确定性 messageId 与 steer`
  - `tests/choices/service.test.ts` :: `submit: 重复提交幂等，首写获胜不产生第二条消息`
  - `tests/choices/service.test.ts` :: `submit: 未知 actionId 或未知 selectedIds 拒绝，不落盘不发消息`
  - `tests/choices/service.test.ts` :: `submit: 纯动作 submitsSelections false 不携带勾选`
  - `tests/choices/service.test.ts` :: `submit: send 失败转 send_failed，选择保留，可重试且 messageId 不变`
  - `tests/choices/service.test.ts` :: `submit: 已过期卡片拒绝提交`
  - `tests/choices/service.test.ts` :: `archive: 归档后卡片视图 archived，提交拒绝`
  - `tests/choices/service.test.ts` :: `prune: 超过 20 张淘汰最旧已提交卡，未提交卡不淘汰`
  - `tests/choices/service.test.ts` :: `concurrency: 同卡并发提交首写获胜，仅一条消息`
  - `tests/choices/service.test.ts` :: `openBefore: 交互根会话附着工具与提示词`
  - `tests/choices/service.test.ts` :: `openBefore: background 与父标签会话不附着`
  - `tests/choices/service.test.ts` :: `openBefore: capabilities.tools false 不附着工具`
  - `tests/choices/service.test.ts` :: `metadata 键独占：不触碰其它模块键`
  - `tests/choices/service.test.ts` :: `submit: 提交类动作零勾选服务端拒绝（不只客户端禁用）`
  - `tests/choices/service.test.ts` :: `submit: 发送失败写脱敏 warning 日志且按卡节流`
  - `tests/choices/service.test.ts` :: `dispose: 共享 MetadataTransactionManager 不被 choices.dispose 提前销毁`
  - `tests/choices-browser.mjs` :: `桌面: Antigravity mcp 形态渲染日报多选卡片（标题+2 分组+8 勾选行且全部可见无截断）`
  - `tests/choices-browser.mjs` :: `桌面: 紧凑行高 32±1、行间距 0、勾选框可区分且已选行不铺灰底、按钮左右内边距≥10px、可见边框`
  - `tests/choices-browser.mjs` :: `桌面: 勾选前后卡片高度不变；零勾选禁用主按钮并写入无障碍提示`
  - `tests/choices-browser.mjs` :: `桌面: 头部单行「已选 X/Y」+「全选/清空」无底色文字按钮`
  - `tests/choices-browser.mjs` :: `桌面: DSH name 形态渲染卡片与长标题自然换行不溢出`
  - `tests/choices-browser.mjs` :: `桌面: 勾选切换（真实点击）与键盘 Tab/空格操作`
  - `tests/choices-browser.mjs` :: `桌面: 提交中显示「发送中…」且按钮宽度不跳变、防重复点击`
  - `tests/choices-browser.mjs` :: `桌面: 提交后收成紧凑摘要（含 3 行折叠与「展开全部」、无旧标签与提示）`
  - `tests/choices-browser.mjs` :: `桌面: 纯动作「今天不发」仅显示动作名与时间，不携带勾选`
  - `tests/choices-browser.mjs` :: `桌面: 超出不足 1 行半（14 条=448px < 420+48）直接完整显示，不出现滚动与提示`
  - `tests/choices-browser.mjs` :: `桌面: 恰好落在行边界仍需滚动时显示分隔线+「下方还有内容」，点击滚一屏，到底隐藏且按钮不跳动`
  - `tests/choices-browser.mjs` :: `桌面: 50 项长列表最大高度 420 显示「下方还有内容」，点击可滚、滚到底提示消失且按钮不跳动`
  - `tests/choices-browser.mjs` :: `桌面: 已过期只读（标题+右侧状态+一行说明，不列条目）`
  - `tests/choices-browser.mjs` :: `桌面: 会话已归档只读（标题+右侧状态+一行说明，不列条目）`
  - `tests/choices-browser.mjs` :: `桌面: 发送失败保留已选摘要、红色短句「发送失败」、按钮「重试」（messageId 不变）`
  - `tests/choices-browser.mjs` :: `桌面: 提交 RPC 报错经 formatDisplayError 脱敏展示且零路径泄漏`
  - `tests/choices-browser.mjs` :: `桌面: 并发提交首写获胜，仅一条消息`
  - `tests/choices-browser.mjs` :: `桌面: 跨页同步（第二页见已提交态）`
  - `tests/choices-browser.mjs` :: `手机: 行高 40±1、行间距 0、所有可点元素高度≥40px`
  - `tests/choices-browser.mjs` :: `手机: 渲染+勾选+全选+提交+展开全部全链路（含可点热区≥40）`
  - `tests/choices-browser.mjs` :: `手机: 多行条目（带说明/换行标题）上下内边距统一为 8，相邻条目视觉间隔差≤4px`
  - `tests/choices-browser.mjs` :: `手机: 超出不足 1 行半（10 条=400px < 360+60）直接完整显示，不出现滚动与提示`
  - `tests/choices-browser.mjs` :: `手机: 50 条长列表最大高度 360 显示「下方还有内容」（高≥40），滚到底隐藏且按钮不跳动`
  - `tests/choices-browser.mjs` :: `手机: 卡片与长标题不溢出 390 窄屏 viewport`
  - `tests/choices-native.mjs` :: `原生: 勾选行触控命中区 40±1pt 且行间距 0（派单 161 紧凑设计）`
  - `tests/choices-native.mjs` :: `原生: 全部可点按钮命中区 ≥40pt（含全选与底部动作）`
  - `tests/choices-native.mjs` :: `原生: 滚动容器 flexShrink:1/minHeight:0/maxHeight:360（不塌陷，含下方还有内容提示）`
  - `tests/choices-native.mjs` :: `原生: 长列表滚到底末条可见且提示消失按钮不跳动`
  - `tests/choices-native.mjs` :: `原生: 窄屏卡片不溢出且提交摘要完整`
  - `tests/shared/test-asset-contract.test.ts` :: `SW-R46-05-choices: choices-browser/choices-native 收尾同步 SW-01 有界模式（5s 帽+SIGKILL+closeAllConnections+故障隔离）`

### REQ-26：「等待用户确认」唯一事实数据、轻量文字确认工具与精确清除（R50 第一段）
- 状态：`active`
- 来源：派单 155 设计（`artifacts/self-check-133/design-waiting-user.md` 主控批准）+ 派单 158（`artifacts/self-check-133/dispatch-158-r50-impl.md` 第一段修订，本段不碰 `shared/goal/**`、`server/goal/**`、`client/goal/**` 与灵动岛）。
- 原始需求：在 `agent.metadata["session-workbench-waiting-user"]` 维护会话级唯一的「等待用户确认」事实（来源为未提交多选卡片 + 轻量纯文字确认工具 `request_user_confirmation`），附一句摘要与过期时间；在用户回复、卡片提交、模型撤销、归档或过期后准确清除，排除子会话通知、跨会话消息、定时任务、变更请求更新、续跑消息与卡片提交消息；不误清同回合新建卡片；提示词精简合并且不与 Claude 原生提问重复登记。
- 验收场景与真实宿主契约：
  1. 唯一存储键 `agent.metadata["session-workbench-waiting-user"]`（`shared/waiting-user.ts`），与 `choices`/`requirements`/`goal` 共享同一按 `agentId` 串行的 `MetadataTransactionManager`，并发写互不覆盖；损坏或归属不符读侧返回 `null` 绝不抛错、写侧保护原数据不覆写。过期完全由读侧纯函数 `deriveActiveWaitingUser`/`deriveExpiredWaitingUser` 按当前时间现算（本段不写目标停机事实）。
  2. 两大来源：① `ChoiceService.createCard` 同事务原子写入 `card:<cardId>`（摘要取 `card.title`、过期取 `card.expiresAt`）；`ChoiceService.submit` 仅在发送成功（`sendFailed===false`）后同事务移除对应 `card:<cardId>`（多张卡提交一张另一张保留；发送失败保留待重试成功后清除）；② 轻量工具 `request_user_confirmation`（与 `request_user_choices` 同开放范围）：`action:"wait"` 执行前查实时快照 `pendingPermissions` 防重（Claude 原生提问在位时跳过不写盘），覆盖更新 `text_confirm` 不动卡片；`action:"clear"` 默认仅撤销 `text_confirm`，撤销指定卡片必须传 `cardId`，不提供 `scope:"all"`。不挂 `agent.permission.before`。
  3. 合并提示词 `buildUserConfirmationPrompt` ≤4 行，仅工具实际附着时一次性注入，不与多选卡片重复，含 Claude `AskUserQuestion` 防重说明。
  4. 精确清除（对照 Paseo 0.22.3 源码：`envelope.js:293-366`、`agent-manager.js:201-205`、`sqlite-backend.js:144`、`source-row.js:2-16` 毫秒 ISO 时间戳 + 单调 `seqStart`）：同一清除函数 `WaitingUserService.reconcileUserReplies` 同时接入 `agent.turn.before` 与 `agent.turn.after`（`completed`/`failed`/`canceled` 全覆盖），读取本回合全部入站消息；排除 `paseo-agent-message:` / `paseo-system:` / `paseo-change-request:` 及 `session-workbench:` 插件合成消息；仅清除 `item.createdAt < 用户消息时间` 的等待项（同毫秒同刻以时间线先后为准，判不出先后保守保留，绝不误清同回合先消息后新建卡片，且覆盖运行中插话与 `turn.before` 空时间线）；读时间线失败保留等待并在下一次钩子放宽窗口补判（无轮询）；归档 `agent.archive.after` 清空并记 `archivedAt`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/waiting-user/contract.test.ts` :: `R50 schema: request_user_confirmation wait/clear 契约与禁止 scope:all`
  - `tests/waiting-user/contract.test.ts` :: `R50 parse: 损坏或归属不符的 metadata 返回 null 且绝不抛错`
  - `tests/waiting-user/contract.test.ts` :: `R50 derive: 读侧按时间判定活跃与自然过期（归档优先屏蔽）`
  - `tests/waiting-user/contract.test.ts` :: `R50 inbound: 识别全部入站并严格排除子会话通知/跨会话消息/定时任务/变更请求/续跑/卡片提交`
  - `tests/waiting-user/contract.test.ts` :: `R50 ordering: item.createdAt < 用户消息时间清除；同回合先消息后建卡保留；同刻以时间线先后为准；判不出保留`
  - `tests/waiting-user/contract.test.ts` :: `R50 prompt: 合并后提示词≤4行、按附着工具按需生成、含 Claude 原生提问防重说明`
  - `tests/waiting-user/service.test.ts` :: `R50 必测 1: 用户回复但 turn.before 读到空时间线 → 回合结束后（completed/failed/canceled）清除`
  - `tests/waiting-user/service.test.ts` :: `R50 必测 2: 运行中插入用户消息 → 该回合结束后清除（即使无新 turn.before）`
  - `tests/waiting-user/service.test.ts` :: `R50 必测 3: 同一回合先收到用户消息、后新建卡片 → 卡片等待保留`
  - `tests/waiting-user/service.test.ts` :: `R50 必测 4: 子会话通知/跨会话消息/定时任务/变更请求/续跑消息/卡片提交消息均不误清`
  - `tests/waiting-user/service.test.ts` :: `R50 必测 5: 两张卡片提交一张另一张保留；发送失败保留、重试成功后清除`
  - `tests/waiting-user/service.test.ts` :: `R50 修订 #3/#4: clear 默认只撤 text_confirm、撤卡须给 cardId；原生 pendingPermissions 防重不写盘`
  - `tests/waiting-user/service.test.ts` :: `R50 必测 6: 读取时间线失败保留等待并在下一次钩子补判（零轮询）；归档清除；损坏数据不抛错；与需求/目标并发写互不覆盖`
  - `tests/shared/unified-server.test.ts` :: `统一入口：R48 工具经真实 open.before 链提供给 Antigravity、DSH 与定时任务顶层会话（子会话/background 不附着）`

## 非目标与显式取舍

- 多选卡片 v1 不做自由文本输入；不向子会话/background/非交互会话开放（与 requirement/goal 同过滤；只读会话无 workspace.write 权限时模型退回文字编号列表）。

- 其余 9 个插件保持独立，不并入本插件（2026-12-19 用户批准）。
- 目标续跑上限默认 30：达到后只停续跑、不自动关闭目标，等待用户处置（派单 §1 明确）。
- ~~原生 antigravity `/goal` 同段不与 agy Stop hook 抢跑~~（已废弃，派单 67 用户拍板）：单一权威架构，客户端斜杠命令发送前接管 /goal，引擎跨所有 Provider 统一续跑，不再做原生让出；旧 nativeGoalProvider/native_loop_lost 仅保留 schema 兼容。
- 旧需求键与旧批注目录一律保留不删：以可安全回滚为优先，接受少量冗余存储（派单 §2/§3 明确）。
- 需求清单面板不提供新增/编辑输入：需求登记与合并以对话中的 Agent 工具为主，面板仅两个受控写动作（继承 requirement-checklist 既定设计）。
- 手机端原生选区菜单依赖少量私有运行时表面，带特性检测与静默降级；这是用户已接受的唯一私有面例外（继承 chat-annotations 既定取舍）。
- 本插件不安装/不重载自身：派单 52 禁止安装/更新/卸载插件与重启 Paseo，真实宿主加载验证以 `--managed-install` 模拟与宿主编译门禁为准。
- AI 自启目标的意图由 AI 判断（用户批注：不必用户原话、不必意图词字样），程序只守确定性边界（根会话 / 无生效目标 / 真实用户消息触发）；AI 误判意图的风险由提示词与 rationale 审计约束，不做语义校验（派单 63 返工 1 既定取舍）。
- 触发来源判定的宿主边界：其他插件经 SDK 直发（无 source）的消息与用户消息在宿主层不可区分，不在排除范围；用户消息含保留语法时宿主打 user-message 标记并投影回 user_message，仍按用户消息处理（envelope.js:48-49/127-130/311-312）。
- Claude Code 的原生 /goal（会话级 Stop hook，/goal clear 清除）本次不处理，留待 64-G5 复查后统一方案（主控 2026-12-20 口径，不扩大本次范围）。

## 需求变更记录

- `2026-12-23`（派单 161 追加修正，`feat/choice-card-r57`，仅改 `client/choices/choice-card.tsx` 与卡片测试/文档，不改 `goal/`、协议与服务端，不合 dev 不发版）：主控复核真实界面截图后修正两处设计缺陷（先红后绿，红日志 `artifacts/self-check-133/fix-151/evidence-choice-card/red-baseline-161-amend.log`）：① **显式滚动提示与高度放宽**：放弃脆弱的“露半行”设计，列表最大高度提高到桌面 `420` / 手机 `360`（普通 8～10 条尽量不滚），基于实际内容高度与滚动位置判定（不按条数估算）——超出不足 1 行半（桌面 48 / 手机 60）直接完整显示不滚动，仍需滚动且未到底时下沿以固定高度占位显示细分隔线与灰色小字「下方还有内容」（点击向下滚动一屏，滚到底后隐藏且底部按钮零跳动）；② **行距节奏一致**：通过标题 `onLayout` 识别换行条目，多行条目（带说明或换行标题）上下内边距统一为手机 8 / 桌面 6，单行条目保持 40 / 32，相邻条目视觉间隔差 ≤4px。重拍全部对比图、四态拼图及真实 0.22.3 桌面与 390 宽实图。

- `2026-12-23`（派单 161，多选卡片紧凑简洁视觉重设计，`feat/choice-card-r57`，仅改 `client/choices/**` 与卡片测试/文档，不改 `goal/`、协议与服务端，不合 dev 不发版）：响应用户“上下间距过大”反馈，严格按宿主 `layout.compact` 区分桌面/手机重构 `client/choices/choice-card.tsx`——① 头部合并为一行（左标题 14/600 最多两行、去装饰图标，右灰色「已选 X/Y」+ 超阈值无底色文字按钮「全选/清空」），有 hint 时紧跟间距 2；② 条目行桌面 32 / 手机 40（触屏行高由 44 调至 40，依据派单 161 行与行相连、行距 0 且整行可点）、16px 实心主题勾/灰色描边勾选框与首行居中对齐、已选行不铺灰底（桌面悬停/键盘聚焦浅底/焦点框）、带说明时行内上下各 6 不强限高、长标题自然换行不截断；③ 分组组前 8（首组 0）组后 2；列表滚动上限桌面 304 / 手机 300（露出半行提示可滚，不足不留空白）；④ 底部按钮桌面 30 / 手机 40，删除“请至少勾选一项后再提交”行防勾选高度跳变（零选禁用主按钮并写入无障碍提示），提交中显示「发送中…」且宽度不跳变；⑤ 提交后收成紧凑摘要（「动作 · N 项 · HH:mm」+ 最多 3 行可「展开全部」，无旧标签/提示；纯动作仅动作名与时间）；过期/归档标题+状态+说明不列条目；发送失败保留摘要 + 红色「发送失败」+「重试」。先红后绿（红日志 `artifacts/self-check-133/fix-151/evidence-choice-card/red-baseline-161.log`）并出真实 5c444e1 vs 新版对比图及四态拼图（`evidence-choice-card/redesign/`）。

- `2026-12-23`（派单 158，测试页面视觉保真根治 + R50 第一段实现，`feat/choice-card-r57`，不碰 `goal/` 目录与灵动岛、不合 dev 不发版）：① 测试页面视觉失真先红后绿根治（红日志 `artifacts/self-check-133/fix-151/evidence-choice-card/red-baseline-158-ui.log`）：新建 `tests/shared/rn-test-primitives.jsx`（按 react-native-web 语义展开 `paddingHorizontal/Vertical`/`marginHorizontal/Vertical`/`borderStyle:solid` + 真实 Lucide 24×24 SVG 图标），同步接入 `tests/choices-host.jsx`、`tests/browser-host.jsx`、`tests/native-ui.mjs`；`tests/choices-browser.mjs` 新增视觉保真硬断言并重拍桌面/390 宽/深色截图，既有 UI 断言零回归。② 新增 **REQ-26**（R50 第一段，红日志 `artifacts/self-check-133/fix-151/evidence-choice-card/red-baseline-158-r50.log`）：新增 `shared/waiting-user.ts` 与 `server/waiting-user/{store,service,agent-tools,index}.ts`，`ChoiceService` 同事务原子同步等待项，`index.server.ts` 接入 `open.before`/`turn.before`/`turn.after`/`archive.after`/`dispose`（不挂 `agent.permission.before`、不增 RPC）；`request_user_confirmation` 仅支持 `wait`（原生 `pendingPermissions` 防重）与 `clear`（默认仅撤 `text_confirm`，撤卡须给 `cardId`，无 `scope:"all"`）；同一清除函数在 `turn.before`/`turn.after`（completed/failed/canceled）读取回合全部入站并依据 0.22.3 毫秒时间戳+同刻时间线先后精准清除，读失败保留并下次钩子补判（零轮询）；合并提示词 ≤4 行不重复。真实 0.22.3 隔离 daemon 实测见 `artifacts/self-check-133/fix-151/report-170-choice-card.md`。

- `2026-12-23`（派单 155，R48 多选卡片移植到 R57 基线 `feat/choice-card-r57`，不合 dev 不发版）：新增 **REQ-25**（原旧分支编号 REQ-24 与当前基线显示漏斗 REQ-24 冲突，重编为 REQ-25）。完整移植 `shared/choices.ts`、`server/choices/{store,service,agent-tools,index}.ts`、`client/choices/{choices-view,choice-card,timeline}.tsx`、`index.server.ts`、`index.client.tsx` 与全套单测/真实浏览器/原生布局 E2E，并按 0.22.3 宿主与当前基线规范先红后绿修复适配缺口（红基线日志留存 `artifacts/self-check-133/fix-151/evidence-choice-card/red-baseline-155.log`，不入 Git）：① `client/choices/choice-card.tsx` 错误展示改走 `formatDisplayError`（红基线 `display-funnel-wiring` 2 失败→全绿，新增提交报错零路径泄漏浏览器断言）；② `server/choices/index.ts` `dispose()` 仅在自建 tx 时销毁 `MetadataTransactionManager`（红基线共享 tx 提前销毁→绿），`archiveAfter` 无本模块键零 RPC 跳过；③ `tests/choices-browser.mjs` 与 `tests/choices-native.mjs` 默认证据目录收回 `tmpdir()` 并接入 SW-01 有界收尾（红基线 `test-asset-contract` SW-R46-03/05 2 失败→绿）；④ 对照 0.22.3 宿主源码证实 Antigravity、DSH 与定时任务顶层会话均注入工具，新增统一入口 `open.before` 集成测试（红基线去掉接入代码 1 失败→绿）与定时任务标签过滤单测；⑤ 桌面与 390 宽截图落盘 `artifacts/self-check-133/fix-151/evidence-choice-card/`（不入 Git）。真实 Antigravity/DSH/定时任务在线会话实测由主控后续安排。

- `2026-12-23`（派单 154-B R52 补洞，基线 dev `dabc915`，独立提交，仅推 dev 不发版不改版本号）：**先红后绿证实主控疑点**。红基线 `fix-154/evidence-b/r52-running-remote-red1.log`：新增4条中3红1绿——①运行中 waitingOn 升高后断线归零、正常 completed，旧代码 `remoteWait` 始终 undefined；②等待一升高立即归零（200ms去抖合并窗），旧代码同样无事实；③运行中目录已无在线候选，旧代码无事实无法保持等待；④从未派远端子会话+无关主机离线原代码即绿（零hosts查询正常续跑）。修复 `server/goal/engine.ts` 小范围：`GoalHostRow.enabled?`；新增 `remoteCaptures` 收敛运行中快照捕获；`observeRunningRemoteWait` 在 `onAgentUpdate` 指纹去重/去抖前入口捕获；`captureRunningRemoteWait` 复用 `recordAuthoritativeRemoteHosts`/`patchGoal`，sameJson 不重复写；`onTurnBefore/onTurnAfter` 先 `settleRemoteCaptures`；`reconcileNow` 运行中 positive 权威快照同样记录（只写事实不排轮询）；`remoteWaitCandidates` 仅已有候选/在线主机，或全无候选时的未禁用离线候选；目录失败/完全无可定位主机返回 `unconfirmed`；`evaluateRemoteWait` 对 `unconfirmed` 空候选目录恢复后先具名再稳定期+探针，不再仅据目录可读放行；`unconfirmed` 后续走同一轮询核验路径。绿：`r52-running-remote-green-final.log` 24/24；全 goal `r52-goal-tests-green1.log` 275/275；`r52-typecheck2.log` 通过；R52 后 `npm run build:check` → `r52-build-check.log` PASS（host=0.22.3 installedSdk=0.22.3，serverBytes=5047692）。**真实隔离双守护进程** `fix-154/logs/r52verify-master-1797997134736/result-r52.json` `ok:true`（控制台 `evidence-b/r52-real-dual-daemon-console-final.log`）：两套全新 PASEO_HOME 真实 Paseo 0.22.3 daemon，master `srv_Z5GCT2utgn_A` 注册 cage `srv_RTiLid5jLrR3` online，routed `hosts.client(cage).agents.create(parent={master,serverId})` 在 cage 启动真实 running 子会话，master父 running 实际 `waitingOn=1/localWaitingOn=0` 时待发引擎已落 `remoteWait.hosts[cage].connectedAt=2026-12-23T03:39:56.445Z`。经官方 `hosts.update(enabled:false)` 断开连接后 host disabled、cage子进程保持 running、master父仍 running 而真实 `waitingOn` 降为0；父回合在断线中正常 completed（goal `lastTurn.outcome=completed`、`remoteWait.offline=["cage"]`、计数0），断线实际保持61019ms，期间多次采样自动目标续跑提示 **0**。重新启用后新连接 `connectedAt=2026-12-23T03:41:13.211Z`，高频真实采样捕获 **online 但 waitingOn 未恢复窗口**：host=online,parent=idle,waitingOn=0 两条（1797997273225、1797997273240），31ms后（1797997273256）才回升 waitingOn=1；随后保持子会话 running 观察10余秒仍0自动续跑，恢复稳定期+真实远端探针保持等待；cage取消子会话至 idle 后 master waitingOn=0，真实提示日志1797997288258仅产生一条 `【目标模式续跑 1/30】`（携带完整目标、behavior=hang），最终 `continuationCount=1,active=true,awaitingAutoTurn=true,remoteWait` 已清除，全程自动目标续跑总数为1。证据级别如实注明：确定性假 agy 不调用真实 agent-message MCP 工具，夹具在隔离 master 的持久 `agent_subscriptions` 表预置 awaited 关系后重启 master，由真实 host 代码恢复订阅并真实计算 waitingOn；断线用真实 host 公开开关断开连接而非物理拔网；其余引擎/实际宿主钩子/通知/探针均真实。跨仓复验 `paseo-island-reporter` 7/7（`reporter-contract-after-r52.log`）。
- `2026-12-23`（派单 151-S / R57 及主控追加，设计 design-goal-state-machine.md 四点七；变基最新 origin/dev 489b92c（含 0e1d7b4 运行中远端等待），仅推 feat/goal-cadence 不发版）：**取消新续跑总次数上限，改为有界节奏自动重试与频繁保护；真实用户抢先消息按身份归属**。① 临时失败（网络/进程/Provider/发送失败/未知）按 1、2、5、10、30 分钟后稳态每30分钟重试，自首次失败满24小时停 `retry_exhausted`；任意回合正常结束清零失败串。② 额度失败优先解析真实 Claude/SDK 限额文案的时区重置时刻或 Paseo 用量窗口第二来源：有重置在重置后60～120秒内错峰续跑；未知每30分钟、满8天停；守卫转 `quota_wait` 重新分类不重复计失败。③ 不可恢复错误（登录/密钥/权限/模型不存在/上下文超限）立即停 `unrecoverable` 零计划零自动重发。④ 任意5分钟内已发5次停 `too_frequent`，点继续/真实用户消息清频率并立即恢复。⑤ 唯一持久化 `retryPlan` 到点自动续跑一次；重启/休眠不丢不重，暂停/归档/真实新回合/切号成功/子会话等待按规则作废或延后；界面只显示已续跑次数，续跑标题不再带 /30。⑥ 旧字段迁移不改：旧 `loop` 归一完全沿用 dev 154-B `normalizeLegacyGoalDoc`；旧字段 `maxContinuations` 解析只读保留、新文档不写；迁移出的旧 `max_continuations` 终态只读显示，运行时不据此限制新续跑。⑦ 主控追加抢先消息竞态：`continuationIntent` 授权即持久本次实际发送唯一 `messageId` 并在发送原样复用；`onTurnBefore` 以入站 `messageId/clientMessageId` 对照已发送续跑编号及插件前缀判归属，真实用户 UUID 即使 `awaitingAutoTurn=true` 也必须按真实新回合清零已续跑计数/频率/失败串、作废自动意图与自动回合基线，不再误吞旧自动失败为连续失败或误记上限；插件自身续跑编号仍归自动回合保留失败串。测试：`tests/goal/r57-cadence.test.ts` 9 条纯规则（固定种子随机唯一计划与最终 dev 迁移语义对齐）；引擎层 R57-E1..E5、切号 R57-G1..G2、抢先竞态 R57-R1/R2（在修复前代码实测 2 红，修复后 2 绿）；dev 154-B legacy-goal-migration 7 条迁移测试保留并通过（仅两处续跑头部断言随无 /30 更新、超窗旧 resuming 期望按 R57 等待重试更新，不改迁移实现）。真实隔离宿主（安装 CLI 实测为 0.22.3，见报告环境偏差）验证临时失败自动重试恢复清零、真实限额文字到点续跑、计划中优雅重启一次、不可恢复零重发；⑧ 复测保留 0e1d7b4 全部 R52 运行中远端捕获并新增 R57-W1..W3：有未解除远端等待/断线未确认时，transient 五档退避及 quota_reset/quota_unknown 到点均不挂唤醒、不发送、不耗计划；等待确认解除后原到期计划恰好续跑一次（修复前3红，修复后3绿），dev remote-wait 24条全过另加3条。浏览器桌面/390 留图。⑨ **胶囊文案（主控 R57 定稿，待终审一起提交，尚未提交）**：真实宿主 0.22.3 `ComposerPill` 固定 maxWidth160 + 单行省略；可见 label 改为状态/关键时间在前：等待重试临时「HH:mm 重试 · 网络超时」、限额「HH:mm 续跑 · 限额」（去掉“目标 · ”前缀和摘要，只允许末尾原因截断）；非今天本地日期用「明天 HH:mm」「MM-DD HH:mm」，hook 在下一次本地零点强制重渲染；其他状态用紧凑状态词（运行中/等待子会话/已暂停/已停/等待用户/续跑中）+ 剩余宽度摘要，状态词不被裁。完整原因、绝对本地日期时间与目标全文保留在 ComposerPill title（真实宿主 accessibilityLabel+tooltip）、可见胶囊的 label 传完整 `goalPillAccessibilityLabel`，GoalPanel 执行行展示完整 `goalRuntimeDetailText`。
- `2026-12-23`（派单151-S / R57 独立终审集中修复，feat/goal-cadence，与胶囊定稿一并提交；不合并 dev、不发版）：① **R57-03 唯一清理入口** `clearExecutionFacts` + `GoalEngine.scrubExecution`：set/update/updateVerified/resume/手动停止/真实用户抢先/完成取消删除/归档统一清 retryPlan、failureStreak、recentContinuations、continuationIntent、awaiting/autoTurn、resumeRequestedAt 并取消定时器；保留项仅由显式 options 决定；暂停只搁置并显式保留 recent 以持续限频。② **R57-05/06 等待解耦**：decide 只要 hasWaitingWork 即返回 waiting（running 分支先返回不发送），error 镜像不再绕过等待；引擎对 idle/closed/error 的等待事实都复核远端探针/本机子会话，未解除时只保留 2s 有界轮询、零发送，解除后同一计划恰好一次。③ **R57-04 未知结果核对**：真实宿主 0.22.3 `MessageReceipts.send/accept` 以 sha256([\"send\",agentId,messageId]) 串行去重，`agent_request_outcome_unknown` 表示回执未决；官方 SDK `ref.timeline.refetch` 与 `ref.queue.list` 可核验同一身份。授权/撤回/受理确认一律按 messageId（修复 authKey `plan:`/`switch:` 与发送后 `key` 比对失配）；缺 sentAt 且非本进程在途进入 verifying「核对中」，时间线/队列查到即确认送达，查询失败/超限/超时继续核对不发送；仅权威 absent、空闲稳定满确认窗才用原 messageId 与原动作正文重发，绝不新开计划换号。④ **R57-01/02 分诊**：认证/缺密钥/签出/模型/上下文结构化码与文案不可恢复；quota 专用码/文案优先于通用限流码及“sign in to increase quota”；DSH `RATE_LIMIT`/429/过载/5xx 临时；周限额 `resets Monday 9am (America/Los_Angeles)` 等全称/缩写/可选 at 按 IANA 墙钟取下一次，当天刚过≤10 分钟视刚重置、过久取下周，跨 DST 用日历日+偏移换算，非法/缺失时区返回 null。⑤ **R57-07 旧总次数上限退役**：唯一迁移 `normalizeLegacyGoalDoc` 清除旧 max obstruction 且不再把旧 count>=max 换算为停止；running 且无真实 lastTurn 保持未知不续跑；waiting/确实 completed 且未归档且无等待的旧目标各按 5 分钟 5 次限频续跑一次；`STOPPED_REASONS` 与灵动岛生成契约终止集合去掉 max（旧枚举只读兼容）。⑥ **R57-08 时钟**：recentContinuations 未来时间戳按仍在窗口内计数，回拨不释放名额；已武装的最终重试唤醒若先于回拨墙钟到达，按单调定时器到点将同一 plan.at 收敛至当前，不提前连发也不无限后移。红基线/实现后探针/门禁日志见 `artifacts/self-check-133/fix-151/evidence-r57-blockers/`（不入 Git），报告见 `fix-151/report-151-s.md`。测试绑定：`tests/goal/r57-cadence.test.ts` 新增 R57-终审A/D/F，`tests/goal/runtime.test.ts`、`remote-wait.test.ts`、`state-machine.test.ts`、`legacy-goal-migration.test.ts`、`pause-race.test.ts` 同步新契约；灵动岛 `39606d2` 漂移守卫 198/198。
- `2026-12-23`（派单 154-B 发版前置，基线 dev `0dce6c6`，独立提交，仅推 dev 不发版不改版本号）：本机宿主已为 `0.22.3`，按 `check-host-compile` 依赖/宿主对齐要求，将 `package.json` 中既有 `@getpaseo/*` 精确升级——runtime `dependencies.@getpaseo/client`、`devDependencies.@getpaseo/plugin` 均 `0.22.2→0.22.3`；`package-lock.json` 同步 root pins、integrity/resolved 及传递 `@getpaseo/protocol`、`@getpaseo/relay` `0.22.3`。`paseo-plugin.json requirements.paseo` 保持 `>=0.22.2`，不改版本号/tag/main、不动 `scripts/` 母版、历史记录中的旧版本叙述保留。现时态 `OVERVIEW.md` 头部 SDK pin 同步 `0.22.3` 并在 Unreleased 入档。实跑 `npm run typecheck` PASS；`npm run build:check` PASS：`[check-host-compile] PASS host=0.22.3 installedSdk=0.22.3 id=session-workbench clientBytes=141582 serverBytes=5043927 compileMs=9353` + `UI contract check passed (fast hint): 30 client-reachable source files; U1/U3/U4/U5a clean`。证据 `fix-154/evidence-b/sw-sdk-0223-typecheck.log`、`sw-sdk-0223-build-check.log`、`sw-sdk-0223-{client,plugin}-install.log`。
- `2026-12-23`（派单 154-B，基线 dev `a1dbfe8` / v0.2.1，仅推 dev 不发版不改版本号）：**旧线上目标文档唯一入口迁移，根治升级丢暂停/停止与误续跑**。红基线 `fix-154/evidence-b/legacy-migration-red.log`（新回归 7 条中 6 红：整份 agent_closed 解析 NULL、旧 paused 普通消息/切模型被抹掉并真发 goal-continue/goal-relay、旧 user_stopped 切模型误接力、新字段优先/未知原因等）→ 修复后 `legacy-migration-green1.log` 7/7 绿。`shared/goal/contracts.ts`：新增 `normalizeLegacyGoalDoc`，`goalDocSchema` preprocess 把旧 `loop` 换算为 paused/obstruction/lastTurn/continuationIntent 并删除 loop，新字段优先、未知原因安全归 unknown、结果幂等且不改原对象；`rawGoalDocSchema`/`GoalDoc` 移除 loop、新写入不再保存旧结论。`shared/goal/runtime.ts`：`obstructionOf/pausedOf/lastTurnOf/decide` 删除全部旧 loop 兼容分支，只消费迁移后的新事实。`server/goal/engine.ts`：删除 `onTurnBefore/onTurnAfter/applySwitchFact` 等全部 `loop:undefined` 写入与 `hadStop` 旧 loop 分支，行为由入口迁移统一承载。`tests/goal/fixtures/legacy-goal-docs.json` 由线上旧版 `24fc9b8` 真实 `GoalEngine.control/writeLoop` 生成 15 份（各状态×旧原因含 null）并收录真实宿主 online-sw 快照 8 份；新增 `tests/goal/legacy-goal-migration.test.ts` 7 条锁定全部换算/幂等/新字段优先/未知安全/旧 paused 普通消息与切模型零发送仅 resume 解除/旧 stopped 切模型零接力且真实用户消息恢复/旧 running 次数用尽·waiting·resuming 语义/agent_closed 正文与历史更新后完整。既有 runtime/reconcile/pause-race/remote-wait/single-track/engine/pause/r37/UI 结构测试按新契约改为经入口迁移或直接使用新事实，不削弱断言。定向 `node --experimental-strip-types --test tests/goal/*.test.ts` 271/271、`npm run typecheck`、goal UI structure 36/36 通过；真实隔离宿主升级复测与报告见 `artifacts/self-check-133/fix-154/report-154-b.md`（不入 Git）。

- `2026-12-23`（派单 143-B，基线 dev `73e26dd`，依据 `artifacts/self-check-133/design-goal-state-machine.md` 主控定稿与 `dispatch-143-b.md` §五；仅推 dev 不发版不改版本号）：**目标模式状态机重写（R52 + R55）**——`shared/goal/runtime.ts` 用纯函数 `decide(facts, now)` 取代 `deriveGoalRuntime`，11 级顺序现算隐藏/已暂停/未知/等待你确认/运行中/对话中未运行·原因/等待子任务(主机离线注明)/受阻/已停/续跑/未知，引擎与胶囊/面板共用；`shared/goal/contracts.ts` 只增可选事实字段（paused/lastTurn/obstruction/noProgressCount/continuationIntent/continuedTurnIds/resumeRequestedAt/remoteWait/waitingLocal/awaitingAutoTurn/autoTurn），旧文档 version 1 无损读取、旧 loop.state 只读换算不再写回；`server/goal/engine.ts` 清理有界重试/失败退避/额度恢复自动续跑/异常自动接力/loop 结论写入，任何失败零续跑零重试零耗次停在受阻显示真实原因，仅 decide 的 resuming+continue 能发送一次续跑（发送前重取实时事实、发送前写 turnId 幂等键与意图、失败不耗次转受阻、确认超时只转受阻不重发）；连续无进展 3 次转已停；`session_goal_update` 在真实用户回合中清除停止原因与计数并返回 restored，自主续跑更新不清零；R52 远端等待改事实记录（hosts/offline/unconfirmed/childrenUnknown/stableUntil），断线/探针失败/主机持续离线一律继续等待、无到期续跑，主机恢复且稳定后探针确认无运行子会话才按三条件判定。测试：新增 `tests/goal/state-machine.test.ts`（错误分类七例、恢复、自主更新、防空转、幂等重启、固定种子随机事件序列约束）、重写 `runtime.test.ts`（decide 表驱动覆盖 11 行与相邻优先级、旧文档兼容）与 `remote-wait.test.ts`（断线 13s/稳定期/闪断/离线 1 小时/探针失败/多主机/重启）；旧 engine/reconcile/pause/pause-race/r37/offline/UI 结构断言按新契约改写（未删除用例、未削弱断言），新增 `r37-engine-state.test.ts` 承接 B 组。证据 `artifacts/self-check-133/fix-143b/`。

- `2026-12-22`（派单 139 补充，基线 dev `99b9d77`，仅推 dev 不发版、不切分支、不碰 feat/choice-card）：**三仓统一路径脱敏验收样例**——20 条合成样例入仓 `tests/shared/path-redaction-vectors.json` 夹具（运行时不引用仓外文件），`tests/shared/path-redaction-vectors.test.ts` 逐条断言 mustNotContain/mustContain/幂等 + 自适应长前缀跨越 200 字符截断边界（先脱敏后截断、零残片）。`shared/sanitize.ts` 的 `formatDisplayError` 按规则把全角标点 ，。；：！？、 纳入无引号路径起点字符类与续段分隔符（硬边界），路径后指引正文「，请检查权限后重试」保留（不写样例特判）；`sanitizeText/sanitizeError` 正文契约零改动。先红后绿：win-cjk-guidance base 1 红（39/40）→ 修后样例 40/40、显示漏斗/wiring/sanitize 单测全绿。REQ-24 验收 1 补全角硬边界口径并补绑 3 条。证据见 `fix-139/sw-vectors-*.log`。
- `2026-12-22`（派单 139 扩展，基线 dev `336d8cd`，仅推 dev 不发版、不改版本号、不打 tag、不切分支、不碰 feat/choice-card）：**错误/告警显示统一漏斗（新增 REQ-24，显示与正文分离）**——`shared/sanitize.ts` 抽出 `redactCredentials` 共用 helper，新增显示专用 `formatDisplayError`（与 MFO/RWS 同语义：fs 错误码中文、引号/无引号跨空格绝对路径脱敏、凭据脱敏、`操作失败：` 中文前缀、先脱敏后限长 200、幂等、对象 message 提取）；`sanitizeText/sanitizeError` 行为零改动（仍用于日志/抛错正文/RPC payload/agent 工具结果，保留正文功能性路径）。切换 6 个客户端显示出口（annotations/editor-modal/sessions/web/goal-panel/requirement-panel）到 `formatDisplayError`。新增 wiring 锁（绕过漏斗或误用正文漏斗即红，清空与非错误 textContent 不误报）+ 漏斗单测 5 条 + 真实浏览器桌面 2 条/390 宽 1 条零路径像素断言。先红后绿：还原生产跑红（wiring 2 红 + 漏斗单测导入失败 + 浏览器路径泄漏逐字复现）→ 还原后单测 16/16、浏览器 60/60 全绿。证据见 `fix-139/sw-*.log`、`sw-production.diff`。
- `2026-12-22`（派单 137-B 返工 R1，主控验收发现 SW-R46-01 残余窗口，基线 dev `674536d`，追加提交仅推 dev 不发版）：① R1-A 双事务 TOCTOU——`sendContinuation` 新鲜读守卫（!active/turnId 防重/达上限/停机终态）与写 resuming 合并同一 `tx.run`（零间隙），未获准写入立即 return 不发送；另加发送前终检覆盖合并事务提交后到 sendGoal 的瞬窗。② R1-B/C 定时器泄漏——`writeLoop` 改返回 `Promise<boolean>`（被拦截 false/写入或幂等一致 true），`stallAndRetry` 收 false 立即 return 不挂 retry；后置增量 tx 仅真正提交（postSendCommitted）才设 confirmPending/注册 confirm。新增 pause-race R1-A/B/C 3 条最坏时序（674536d 上 3 红→绿）。REQ-17 绑定同步。全门禁绿 + sync-gates 0 违规。证据 `fix-137b/sw-r1-red.log`/`sw-r1-green.log`/`sw-r1-gates.log`。
- `2026-12-22`（派单 137-B，R46 集中根治，audit-136-z2 立项，基线 dev `14e2c72` / v0.2.1，仅推 dev 不发版）：① SW-R46-01 必修——`server/goal/engine.ts` `writeLoop`/续跑增量 tx 新鲜读复查停机终态（user_paused/user_stopped/max_continuations，正常在途 reconcile 绝不覆写；仅显式合法恢复可覆盖 blocked，user_paused 仅 resume 自身事务清除），`sendContinuation` 于 `sendGoal` 前增新鲜读守卫，根治 hasActiveWork/getOpenRequirements 异步窗竞态；新增 `tests/goal/pause-race.test.ts` 6 条最坏时序对抗（旧代码 5 红→绿）。② SW-R46-04——`shared/sanitize.ts` SECRET_KEY_VALUE 键侧容忍 JSON 闭引号、值侧接受带引号串（与母版 S9 同口径），sanitize.test.ts 增 JSON 引号键用例（红→绿）。③ SW-R46-07——`tests/host-theme.mjs` effectiveBg 沿祖先链完整 alpha 合成至不透明层/文档根主题底色；新增 `tests/shared/host-theme.test.ts` 真实浏览器 4 用例（旧 3 红→绿）。④ SW-R46-03/05/06——browser/native-ui 默认证据目录收回 tmpdir、native-ui 移植 SW-01 有界收尾、browser catch 诊断保护；新增 `tests/shared/test-asset-contract.test.ts` 契约锁（3 红→绿）。⑤ SW-R46-02——REQ-09 场景 4 计数 57/57 + 135-B WCAG 验收入档绑定、OVERVIEW/browser 注释同步、index.server.ts 陈旧 0.22.1 注释纠偏。⑥ C1——manifest `requirements.paseo` >=0.22.0→>=0.22.2（母版 137-M 已就绪，--apply 同步门禁）。REQ-09/15/17 绑定同步。红基线与全门禁证据 `artifacts/self-check-133/fix-137b/`（不入 Git）。
- `2026-12-22`（派单 134-C，SW-01 可选优化，audit-133-g1 立项，基线 dev `24fc9b8a` / v0.2.1，仅推 dev 不发版）：`tests/browser.mjs` 收尾健壮化——finally 中裸 `await browser.close(); await server.close()` 拆为带 5s 有限超时与 try/catch 的故障隔离收尾（先 browser.close，再 server.closeAllConnections?.()+server.close；close 拒绝/超时强杀残留浏览器进程），失败仅记脱敏诊断（home 前缀→~ 归一后经统一 sanitizeError 漏斗），收尾瞬时竞态不再把 55/55 PASS 主结果翻成非确定 exit 1，也绝不吞掉主流程自身失败。属测试资产健壮性改动，不适用生产红基线；改后连续 3 次 `node tests/browser.mjs` 均 55/55 PASS 且 exit=0。REQ-09 增补验收场景 4。生产代码零改动。

- `2026-12-21`：派单 120-B（SW-01～SW-06 根治 + SDK 0.22.2 对齐，audit-117-g2 立项，基线 dev `ddc128c6` / v0.2.0，仅推 dev 不发版）：① SW-01：`server/goal/switch-guard.ts` watcher 追踪三态 `lastStatus` 并在 `switching ↔ quota_wait` 跃迁时立即回调 `onStatusChange`（保持 watcher 不取消）；`server/goal/engine.ts` `deferForSwitch` 接入 `switch-status` 重判。② SW-02：`onOpenBefore` 同步判定与异步 `tx.run` 统一豁免 `user_paused`/`user_stopped`/`max_continuations` 三种停机终态，守卫判定改用三态 `status()`，`quota_wait` 写入/保持 `stalled/quota_wait` 并持续 watch。③ SW-03：先修正 `tests/browser-host.jsx` 与 `tests/native-ui.mjs` 失真 `clearGoal` 替身（写入 `active:false/status:"deleted"/loop:undefined` 不删键），再于 `client/goal/goal-view.ts` 与 `client/goal/goal-panel.tsx` 统一按 `goalVisible` 归一，`server/goal/engine.ts` `control("update")` 拒绝非生效/已归档文档防止旧计数/旧来源复活；同步修订 G15/N18 断言并新增 G18/N21。④ SW-04：`@getpaseo/plugin` 精确升至 `0.22.2` 并同步 lockfile，`requirements.paseo` 保持 `>=0.22.0`，更新 `OVERVIEW.md:3`。⑤ SW-05：`closeVerified` 补齐 `this.switchGuard?.unwatchAgent(agentId)`。⑥ SW-06：`GoalEngine.startObservation` 与 `createGoalLiveStore.start` 在 `await agents.list` 返回后立即复查停机态并释放订阅句柄。红基线落盘 `artifacts/self-check-0222/fix-120-b/red-baseline.log`（不入 Git）。

- `2026-12-21`：派单 109-B（F4 建议根治 + F2 跨插件契约锁死，audit-108b 立项，基线 dev `02ced87e` / v0.1.12，仅推 dev 不发版）：REQ-23 增补。① F4：`shared/goal/contracts.ts` goalStopReasonSchema 新增 "quota_wait"（4 态不变，reporter 天然兼容）；`shared/goal/runtime.ts` GOAL_STOP_REASON_LABEL 新增「所有账号额度已用尽，等待账号额度恢复后自动续跑」，deriveGoalRuntime 实时 error + stalled/quota_wait 保留 quota_wait 原因不被 agent_error 盖掉；`server/goal/switch-guard.ts` 解析可选布尔 quotaWaiting（非布尔 fail-open、缺省 false 兼容旧写入器），新增三态权威 status（idle/switching/quota_wait，quota_wait 用 5min 心跳 TTL、非 quotaWaiting 待续跑用 90s settle TTL），isBusy === status !== idle；`server/goal/engine.ts` reconcileNow 总闸查询 guardStatus，quota_wait 诚实写 stalled/quota_wait（零发送零耗次、不重复刷写、终态保护），switching 维持 resuming，落定 idle 后 switch-settled 按需续跑。根治全账号耗尽 wait 期间写侧 30s 心跳 < 90s resume-only TTL 导致的永久假黄「接力中」。② F2 契约锁死：`tests/goal/prompt.test.ts` 新增断言锁定 buildGoalContinuationMessage/buildGoalRelayMessage 双行头部精确匹配 antigravity-accounts isSyntheticGoalResumeText 兜底正则（防未来改文案悄然漂移）。新增 A9/B10/B10b/B11 + runtime 回归（先红后绿：旧代码 A9 status 缺失红、B10 写 resuming 红、runtime agent_error 盖掉红），证据 artifacts/wave6/fix-109b/red-baseline.txt（不入 Git）。写侧 quotaWaiting 发布与文本兜底判别由 antigravity-accounts REQ-10 承接（同派单）。R36/R37 既有行为零回归（goal 全套 187 单测全绿）。
- `2026-12-21`：派单 107-C（R37，基线 dev `42514c88` / v0.1.12，仅推 dev 不发版）：新增 REQ-23。① 新增 `server/goal/switch-guard.ts` 切号守卫读取器（零三方运行依赖；fail-open：缺失/损坏/PID 死亡/心跳陈旧一律放行；仅 antigravity 系 provider 受约束；busy 三条件；watchAgent 仅有暂缓会话时启动 fs.watch+有界 1500ms 轮询，busy→idle 350ms 去抖二次确认后回调并自动释放）；② `server/goal/engine.ts` 新增 switchGuard 可选注入与 switch-settled 触发源、deferForSwitch 暂缓助手、reconcile 切号总闸（user_paused 铁壁守卫之后：busy 期间零发送、canceled 不误判 user_stopped、闸门错误不消耗 attempts、温和写 resuming、终态停止原因不覆写）、open.before 撞切号不排 1500ms 接力定时器（4 工具与规则照常注入）、running 分支释放监听、pause/archive/close/dispose 释放句柄；③ `index.server.ts` 接线 createSwitchGuard({ log })。切号权威侧守卫文件发布与合成续跑过滤由 antigravity-accounts REQ-10 承接（同派单）。先红后绿：红基线（守卫模块缺失红）落盘 artifacts/wave5/r37-switch-goal/red-baseline.txt（不入 Git）；R36（REQ-01/05/17/21）与 goal 全套既有测试零回归。
- `2026-12-21`：派单 106-A（R36，用户确认目标面板官方 Markdown 渲染并移除面板编辑；基线 dev `b6035110` / v0.1.12，仅推 dev 不发版）：① `GoalPanel` 查看态滚动区改经官方 `<Markdown>`（`@getpaseo/plugin/client/ui`，`MarkdownProps = { children: string }`）渲染 `goal.text`；② 彻底移除面板「编辑」按钮、`mode==="edit"` 分支、`enterEdit`/`cancelEdit`、面板内 `useGoalEditorState` 调用与编辑态错误分支，`mode` 简化为 `"view" | "confirm-delete"`，顶部仅暂停/继续 + 清除，清理 `Platform` 等不再使用的导入；③ 双态测高契约完整保留（有 goal `flex:1/minHeight:0`、`contentContainerStyle` 仅 `paddingBottom:4` 绝不 `flexGrow:1`；!goal `flexShrink:1/minHeight:0`）；④ Command Center `GoalEditScreen`/`GoalEditor`/`useGoalEditorState`（含 SW-1 baseText 防丢草稿）与服务端 `goalControlRpc` `update`/`complete` 动作零回归（仅移除面板专用 `reset` 入口）；⑤ `shared/goal/prompt.ts` 新增唯一权威常量 `GOAL_MARKDOWN_FORMAT_RULE` 并统一接入 `buildGoalStartHint()`、`buildGoalModePrompt()` 规则 6 与 `session_goal_start`/`session_goal_update` 工具描述（零裸 /goal）。测试同步升级：结构测试改官方 Markdown/只读反向锁定/双态骨架契约，面板编辑边界用例迁移至全屏编辑屏（G9/G11/N11），新增 `tests/goal/markdown-format.test.ts` 与 `tests/shared/markdown-blocks.jsx` 块级渲染替身（浏览器/原生共用，纯文本逐字保真）；`tests/native-ui.mjs` Markdown 替身升级块级渲染时完整保留 chat-annotations 私有选区 `attach` 钩子与 `data-markdown="true"` 包装（选区用例红绿两态均零回归）。先红后绿：未改生产源码基线上单测 3 红、结构 7 红、browser G1 红、native N1 红（`artifacts/wave5/r36-sw/red-baseline.txt`）；根治后全门禁绿 + verify:ui 5 连跑。REQ-01/05/17/21 同步修订并绑定新测试。
- `2026-12-20`：派单 100-C（R31，audit-98-g2 SW-1 建议修复 + SW-2 可选优化根治 + L-5 旧宿主兼容精简；基线 dev `db46998` / v0.1.11，仅推 dev 不发版）：① SW-1 全屏目标编辑屏防丢草稿——GoalEditScreen 移除 revision remount 键（仅按 agentId 键控），useGoalEditorState 新增 baseText 权威基线追踪：远程 revision 更新时未修改草稿（draft === baseText）静默同步最新正文、已修改草稿保留不丢弃并显示温和提示「目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。」，本地保存成功后以保存正文刷新基线/草稿并清空提示；提示仅 GoalEditorFields 渲染，面板原地编辑三态共用骨架零回归。② SW-2 Web 批注高亮 renderMarks 每帧每 pane 只建一次 messageId→元素索引，批注循环改 O(1) 查表（O(消息+批注)），锚点/rowId/排除列表语义不变。③ L-5 manifest 底线 >=0.21.5 → >=0.22.0（四机统一 0.22.1），移除三处 <0.22.0 旧宿主降级分支（index.server.ts workspace.archive.before try/catch、index.client.tsx addSlashCommand 缺失守卫、同类横扫发现的 server/annotations/index.ts createAnnotationsServer try/catch），对应三处单测改为 fail-fast 契约（宿主拒绝底线内必然支持的 API 时加载即失败）；旧账本/旧格式数据迁移与兼容代码零改动。先红后绿：旧 db46998 代码上新结构用例红（草稿被远程修订重置为最新正文）、browser G16 / native N20 红（温和提示永不出现），证据 artifacts/optimize-check-97/fix-100c-sw-ag-dsh/；根治后全门禁绿 + verify:ui 5 连跑 0 失败。REQ-01/09/12/16/21 同步修订并绑定新测试。
- `2026-12-20`：派单 91（R30，用户明确精简目标面板查看态；基线 dev `44facc4` / v0.1.10，仅推 dev 不发版）：目标面板滚动区（查看态）仅展示目标正文 `goal.text`，彻底移除「目标来源（AI 根据你的消息启动 · 理由）」与「修订历史（最近 N 条）」渲染块；服务端持久化契约零改动——`agent.metadata["session-workbench-goal"]` 仍完整记录 `origin/rationale/triggerMessageId/history`（最近 20 条）供审计，GoalPill 胶囊「AI 根据你的消息启动」提示保留，顶部固定区（goal-panel-header）、原地编辑态、底部元信息（goal-panel-meta）与双态测高契约原位不动。REQ-01 验收场景 3、REQ-18 验收场景 4、REQ-20 验收场景 2 按新需求改写，REQ-18/REQ-20 结构绑定同步至反向锁定测试（origin ai + rationale + 多条 history 齐全时滚动区仅 goal.text，整个面板零渲染来源/理由/修订历史/changeNote/历史正文）；browser G8 / native N13/N14 底部哨兵移至 8000 字 goal.text 正文末尾（DOM Range 精确量取哨兵字形矩形，滚到底仍严格落在可见边界内），metadata 仍种入 origin ai + rationale + 3 条 history 并锁定零渲染；G4/N2 增补保存后新正文恰现一次、仅存于 history 的旧正文零渲染、metadata history 忠实递增断言（G14/G15/R6 与 N17/N18/N19 服务端替身契约回归不变）。先红后绿：旧 44facc4 未改 goal-panel.tsx 上更新后测试红基线实测在案（结构 2/70 红、browser G4 红、native N2 红，artifacts/goal-zero/fix-91/red-baseline.txt）；根治后全套门禁全绿（typecheck 0 错、单测 300/300、vitest 196/196、UI 结构 70/70、verify:ui 5 连跑 0 失败 browser 52/native 33、build:check、check-host-compile --managed-install、check-requirements/check-docs/check-log-sanitize 全 PASS），git diff 44facc4 -- server/ shared/ index.server.ts 为空。
- `2026-12-20`：派单 89-B（R3-G4-01 根治，仅测试替身与文档，零生产运行时代码改动）：两套 UI E2E 的目标/需求控制 RPC 替身（`tests/browser-host.jsx` hostGoalRpc/hostRequirementRpc、`tests/native-ui.mjs` nativeGoalRpc/nativeRequirementRpc）严格对齐真实服务端契约——set 替换重置续跑计数/历史/loop/来源并保留 createdAt/revision（engine.ts:517-557）、update 历史末条写新正文/changeNote trim 回退默认/复活非生效文档/上限 20/无文档拒绝（engine.ts:324-351）、需求 set_status 无文档与已归档拒绝/未知编号列有效编号/同状态幂等/写固定 latestNote（service.ts:106-132），clear_closed 对齐 service.ts:88-98。新增 RPC 直调契约回归 browser G14/G15/R6 与 native N17/N18/N19（与生产 useRpc 同一替身入口），先红后绿（旧替身 G14/N17 continuationCount actual 7≠0 红基线、既有 47+30 断言全过；根治后全绿）；G4/N2 四处保存后正文断言同步为 exact 精确匹配（替身历史忠实写新正文后正文与历史同含新文本，语义不变、定位更严、非削弱）。全套门禁全绿（typecheck/单测 300/vitest 196/UI 结构 70/verify:ui 5 连跑 browser 52 native 33/build:check/managed-install/三门禁），git diff 生产目录为空。需求条目与既有绑定不变（无需求语义变更）；证据见 artifacts/goal-zero/fix-89B/report.md。
- `2026-12-20`：派单 82-C（R26 共享门禁 U0–U5 升级）：按 U1「UI 需求禁纯静态绑定」为命中 UI 词且仓内已有真实浏览器/原生 E2E 的 active/auto 条目如实补齐 real 绑定（沿用 REQ-17 既定「真实渲染/交互层 + 逻辑/结构测试」惯例，仅补绑既有真实用例，未改生产代码、未新增测试、未弱化规则）：REQ-04（胶囊隐藏）→ browser G7 清除关闭弹层 / native N5 清除关闭面板；REQ-05（胶囊最新目标全文唯一权威、面板显示）→ browser G4 修改保存后面板显示新目标；REQ-15（面板/弹窗/胶囊 toast 脱敏错误展示）→ browser G11 保存失败脱敏保留草稿、a failed host write 批注编辑错误、CA-B1 官方 useToast 桥；REQ-18（胶囊标 AI 来源、面板显示 rationale）→ browser G8 / native N13（LONG_GOAL_PATCH origin ai + rationale 真实渲染）；REQ-20（面板修订历史可查看）→ browser G8 / native N14（修订历史末条哨兵真实滚到底可见）；REQ-21（斜杠空参打开面板）→ browser G3 编辑面真实渲染（slash 拦截/解析逻辑仍由 goal-slash.structure 与 parse 绑定覆盖）；REQ-22（面板展开态完成判据）→ browser R1 展开完成标准/关单按钮、R2 标记完成、native N16 移动底抽屉。逐条依据见 artifacts/goal-zero/r26-fix-82C/report.md。
- `2026-12-20`：首版档案。REQ-01..05/08/13/14/15/16 依据用户 2026-12-19 批准的 dispatch-52（3 合 1 整合）；REQ-06/07/09/10/11/12 无损继承 requirement-checklist 与 chat-annotations 原始需求（历史提交与文档还原，待用户核对），来源已逐条注明。绑定测试随本次实现一并落库。
- `2026-12-20`：吸纳并行审计成果（`artifacts/goal-zero/r1-audit-G3.md` chat-annotations 部分、`r1-audit-G4.md` requirement-checklist 部分）：G3-08（manifest 过度声称公开 API）→ OVERVIEW 明确披露手机端原生选区菜单为带降级的已批准私有面例外，manifest 描述不再声称全公开 API；G4-04（文档版本滞后）→ OVERVIEW 头部版本 0.1.0 与 package.json/清单一致、SDK 叙述 0.22.0 与 pin 一致；G3-01 同类（void 异步逃逸 unhandledRejection）→ 目标引擎 track/catch、批注清扫 catch、迁移 catch 全覆盖并有 process 级零 unhandledRejection 回归（REQ-16）；G4-05 同类（日志无限长）→ 全日志经 sanitize 限长 200（REQ-15）；G4-06 同类（自由文本无上限）→ 目标文本 max 8000、需求字段继承既有 max；G4-07 同类（硬编码字号）→ 目标面板全部字号经 fontSizeOf 数值回退。
- `2026-12-20`：R20 增补（用户同日指令，线上实测依据）：① G3-08 措辞一次写准——`paseo-plugin.json` description 与 OVERVIEW 如实写明「桌面端基于公开插件 API；手机端原生选区菜单为带降级的批准私有面例外，其余能力均走公开 API」（REQ-09/10 披露口径）；② REQ-02 扩展切号重启恢复：同 Provider `agent.open.before` reason resume/create 且目标仍 active 时立即清空 nativeGoalProvider，插件接管短延迟空闲接力与回合续跑（agy 本地会话 DB 无独立 /goal 持久化、Stop hook 随切号重启丢失），新增红绿回归 `切号重开：同 Provider resume…`（先红后绿实测）与 `切号重开：reason create…`；③ 按 requirements-spec 完成 Dimension 0 逐条宿主契约与替身忠实度核验，结果记入 report-52.md。
- `2026-12-20`：主控验收返工（第 2 轮，Dimension 0 对照真实 Paseo 0.22.0 源码抓出 5 项偏差，全部 TDD 先红后绿根治）：① REQ-03 补 `waitingOn/localWaitingOn` 权威等待检查（agent-projections.js:189-194,261-262：等待远程子会话时 status 仍 idle、本机 list 查不到，waitingOn 才是权威）；② REQ-02 修复切模型续跑接管后未清 nativeGoalProvider 导致第 3 回合静默停跑（maybeContinue 写回同时置 null）；③ REQ-04 新增 detectGoalMarker 剥离围栏/缩进/行内代码后检测标记，代码示例引用不再误关闭目标；④ REQ-01 set 动作透传 notify（默认勾选生效），notify:true 发 goal-set 启动通知、失败同 update 语义报错，设置屏文案按实际通知与否准确表述；⑤ REQ-16 统一入口 workspace.archive.before 解除函数纳入 cleanup（重载泄漏回归）。红基线 7+1 失败实测在案，绿结果 177 单测 + 40 G2 全过。
- `2026-12-20`：派单 58（用户 2026-12-19 原始指令）新增 REQ-17「目标胶囊如实反映执行状态并可恢复」：两层模型（意图层 + 可选 loop 执行记录）、客户端/服务端共用纯函数 deriveGoalRuntime（绿/蓝只由实时快照证明的铁律）、统一单飞 reconcile 取代 relay/maybeContinue（所有触发源汇入 + 有界重试 + 原生宽限期 + 接力确认窗口 + 启动扫描 + 官方 agent_update 状态观察）、手动 resume 动作与红色面板原因/恢复按钮、切会话严格键控。同步修订 REQ-02（接力不再「只检查一次」、补统一 reconcile/启动扫描/状态观察）与 REQ-03（任何 outcome 汇入 reconcile 写 loop，canceled 保守记 user_stopped 不自动恢复、failed 有界重试）。客户端 useAgent 投影缺 waitingOn/localWaitingOn/nextTurnPending 经 0.22.0 源码实证，采用官方 agents.list({subscribe}) 观察补齐并记录降级口径。全部新测试先红后绿（runtime 模块缺失红、reconcile 旧引擎 13 红、live-runtime 模块缺失红、客户端结构旧代码 3 红），证据见 report-58.md。
- `2026-12-20`：派单 58 返工 1（主控验收发现客户端显示层 4 处失真，服务端 reconcile 已通过审查不动）：① deriveGoalRuntime 增 recheckAt + useGoalRuntime 定时重渲染，接力 30s 窗口到期自动转红（不再停留「接力中」）；② live store 改标准外部 store（subscribe/getSnapshot 稳定引用）+ useSyncExternalStore，store 更新即响应式重渲染；③ 等待字段 undefined=未知绝不当 0，空闲+backgroundWork 已知 0+等待未知+持久化 waiting → 蓝色（绝不显绿），服务端全量快照行为不变；④ user_stopped 原因码与恢复语义不变，文案改「回合被中止（手动停止或切换导致）；会话重开后会自动恢复，也可以点恢复」，面板同步。REQ-17 验收场景 2/6 与绑定同步更新。4 处各先红后绿（回退源文件实测 node 14 红 + UI 3 红），时间窗口用例连跑 20 次全过，证据见 report-58.md「返工 1」。
- `2026-12-20`：派单 63（用户 2026-12-20 原始指令「我希望我明确让你用目标模式运营的时候，你可以自己启动目标模式」）新增 REQ-18「用户明确要求时 AI 可经核实自启目标模式」与 REQ-19「插件离线期间输入的 /goal 不丢失」（后者来源加注主控线上发现的缺口）。新增 `session_goal_start` 工具（原话逐字 + 意图词 + 交互式根会话三重程序核实，任一不过拒绝且不写入）、目标文档可选 `origin/originQuote` 来源字段（旧文档按 user）、面板来源显示、启动扫描与 open.before（resume/create）的离线 /goal 有界回查补建（已有任何文档一律不复活）。同步修订 REQ-01（创建入口含 AI 自启）与 REQ-05（工具不再只有完成/取消，注入契约更新）。全部新测试先红后绿（node 红基线 20 失败 + UI 1 失败实测在案），核实用例连跑 20 次全过，证据见 report-63.md。
- `2026-12-20`：派单 63 返工 1（用户批注否决「逐字引用 + 意图词」方案，主控设计修正优先）：REQ-18 按批注重写——`session_goal_start(text, rationale)` 意图由 AI 判断，程序只守确定性边界（根会话 / 已有生效目标拒绝并提示 update / 本回合必须由真实用户消息触发）；删除 userQuote、逐字与意图词校验及 shared/goal/intent.ts；origin 改 `"ai"`，新增 rationale/triggerMessageId，删除 originQuote。触发来源判定先对照 0.22.0 宿主源码核实（session.js / envelope.js / agent-manager.js / agent-prompt.js / agent-subscriptions，文件:行号与真实时间线样本见 _scratch/trigger-source-evidence.md，解包副本与安装 asar SHA256 全等）：通知/其他会话消息/定时任务经宿主投影为 tool_call 而非 user_message，本插件消息按 messageId 前缀识别。新增 REQ-20 `session_goal_update(text, changeNote)`：目标生效时注入、覆写正文、修订历史最近 20 条（source ai/user）、AI 更新不发变更消息、用户手动编辑仍发通知；提示词禁止借更新删要求/降标准。胶囊标出「AI 根据你的消息启动」，面板显示 rationale 与修订历史。REQ-19 离线回查不变。返工新测试先红后绿（node 红基线 20 失败 + UI 3 失败实测在案），触发来源判定测试连跑 20 次全绿取代原逐字核实连跑要求。
- `2026-12-20`：派单 67（用户批注拍板 batch 22cfec1d 批注 2「同意」）新增 REQ-21「客户端斜杠命令全权接管 /goal，单一权威目标架构」：addSlashCommand("goal") 发送前拦截（context agent，兼容守卫 + cleanup），parseGoalSlashArgs 单一权威解析（空参开面板/clear/cancel→delete/resume→resume/文本→set notify:true/超 8000 拒绝）；control 收口（set 替换发变更通知、resume 拒绝复活历史目标、closeGoal 清空 loop）；废弃 nativeGoalProvider 宽限让出特判与 native-grace/reopened/nativeGraceMs 死代码（schema 保留旧字段兼容，新写入统一 null，服务端兜底保留）；插件文案零裸 /goal + 续跑/接力自检验收纪律；C2 收敛 native-selection-menu 降级公告/failureText 经 sanitizeText。同步修订 REQ-01（set 通知语义）、REQ-02/REQ-17（单轨与 resume 收紧、closeGoal 复位）、REQ-04（客户端主路径 + 服务端兜底）、REQ-10（C2 脱敏）及非目标。新测试先红后绿（node 14 红 + UI 5 红 + C2 1 红实测在案），时序/引擎新测试连跑 20 次全绿；仅提交推送 dev，不发版不动 main/tag（等待 65-E 门禁同步后统一 v0.1.4）。
- `2026-12-20`：派单 69（64-G5 独立复查 R2-G5-01..04 一次根治，主控已核实 4 条属实）：① R2-G5-01 fingerprintOf 纳入宿主自有实时工作字段（waitingOn/localWaitingOn/backgroundWork.count/nextTurnPending，严格区分 undefined 与 0），等待态工作清零自动续跑不再被去重吞掉，新增 4 条指纹时序回归（连跑 20 次）；② R2-G5-02 OVERVIEW 头部去硬编码版本，版本单一权威由 package.json/清单与版本说明节承载；③ R2-G5-03 需求面板/批注编辑弹窗/胶囊 toast/会话错误态/Web 错误展示/需求工具 errorResult 统一经 sanitizeError/sanitizeText，REQ-07「展示错误原文」修订为「展示脱敏错误提示」消除与 REQ-15 矛盾；④ R2-G5-04 运行中 delete 退出指令发送失败统一结构化中文报错（目标已删除…），面板 goal 空+错误时优先展示脱敏错误与关闭按钮、不再渲染读取占位。全部先红后绿（node 5 红 + vitest 1 红 + UI 3 红实测在案），REQ-01/02/07/15/17 绑定同步。
- `2026-12-20`：派单 73-A（派单 72 在公司-pc 真实 Paseo 0.22.0 宿主实测 v0.1.5 基线 d4d8194 暴露的两处必修级真机缺陷根治，证据 artifacts/goal-zero/e2e-72/report.md）：① 缺陷 A——交互式根会话 agent.open.before 无论是否已有生效目标始终注入全部 4 个目标工具（真实宿主仅在进程打开时触发一次 open.before，中途激活目标不再必空转 30/30）；新增 closeVerified 确定性守卫（complete/cancel 改调，无生效目标 fail-closed 零写入绝不覆盖历史文档，有生效目标关闭并清空 loop，面板/RPC control 不变）；session_goal_start 成功返回同步告知更新/完成退出指引；启动/变更/接力/续跑四条结构化消息全部自包含退出契约（session_goal_update / session_goal_complete / <!-- GOAL_COMPLETE --> / session_goal_cancel / <!-- GOAL_CANCELLED -->），维持零裸 /goal。② 缺陷 B——续跑 messageId ref 改定长 r{revision}-c{序号}-{turnId sha256 前 8 位}（turnId 为空不带哈希段），根治真实 ACP/DSH 把上一条 messageId 包装为下一轮 turnId（acp:<messageId>）导致的 30 层递归嵌套膨胀；lastContinuedTurnId 防重完全保留；其余 sendGoal 调用核查均为 String(doc.revision) 无同类隐患。REQ-05/02/18/20 修订并绑定新测试（REQ-16 messageId 口径同步加注）。7 条新回归全部先红后绿（mid-session 6 条红基线 + prompt 退出契约 1 条红基线实测在案）；既有 7 处旧契约断言按新契约同步更新（3 处工具注入数量 + 4 处 messageId 格式，未削弱其他断言）；全套门禁全绿，新回归文件连跑 20 次 0 失败；仅提交推送 dev，不发版不动 main/tag。
- `2026-12-20`：派单 74（用户实机反馈「当前目标胶囊没有看到编辑，暂停继续，删除等功能只能看到目标文字」，要求参考 Codex 目标功能面板重做；主控查证 Paseo 0.22.0 安装包源码确认两处根因：PluginPopoverSurface→MenuSurface maxHeight 440 overflow hidden 裁切 + 缺暂停/继续与标记完成）：① 共享契约新增 user_paused 停止原因与 pause 控制动作（goalLoopStateSchema 4 态不变、version 1 不变，旧文档 100% 兼容，与 paseo-island-reporter 的 stalled 判定天然兼容）；deriveGoalRuntime 最先判断 user_paused 返回 paused（即使实时 running），胶囊「目标 · 已暂停 · 摘要」。② 引擎 pause 闭环（事务内新鲜读核实、写 stalled/user_paused、取消定时器与确认标志、运行中发 goal-pause 暂停通知、发送失败统一脱敏报错）+ reconcileNow 铁壁守卫（除显式 resume 外零覆写零续跑）+ onOpenBefore 暂停保护（不写 resuming、不排接力、仍注入 4 工具，异步落盘前再守新鲜读暂停检查）；complete 运行中发 goal-complete-exit 结束通知（与 delete 同型）。③ 斜杠命令对齐 Codex 四子命令（pause/resume/clear/set），argumentHint 更新为「<目标内容> | pause | resume | clear（留空打开面板）」，parseGoalCommand/applyCommand CLI 兜底同语义，离线回查仅对设目标生效。④ GoalPanel 结构重做：顶部固定操作区（状态/进度 + 编辑 Pencil/暂停·继续 Pause·Play/完成 CheckCircle2/删除 Trash2 + 错误位 + 1px 分隔线，flexShrink 0）→ 中间有界滚动正文（flex 1/minHeight 0/maxHeight 230/320）→ 底部元信息行；外层 maxHeight 432 对齐宿主 MenuSurface 440；编辑模式 TextInput minHeight 88/maxHeight 150/180、返回/保存同行。REQ-01/17/19/21 修订并绑定新测试；全部新测试先红后绿（服务端 15 条断言红 + prompt 缺导出文件级红、UI 6 红实测在案）；既有 3 处旧契约断言按新契约同步（argumentHint 1 处 + 恢复按钮 accessibilityLabel 2 处，未削弱其他断言）；全套门禁全绿，新引擎/状态回归连跑 20 次 0 失败；仅提交推送 dev，不发版不动 main/tag。
- `2026-12-20`：派单 76-C（四机升级 Paseo 0.22.1 后 SDK 对齐，仅推 dev 不发版）：devDependency `@getpaseo/plugin` 0.22.0 → 0.22.1，lock 同步（plugin/protocol/client/relay 四包均 0.22.1，未引入 zod-aot）；OVERVIEW 头部 SDK 基线叙述同步 0.22.1，Unreleased 追加 76-C 条目（派单 74 内容原样保留）。真实 0.22.1 宿主只读复核：21/21 锚点 PASS；SDK client/contracts.d.ts 与 server/lifecycle.d.ts 与 0.22.0 字节级一致（dist 差异仅 ACP 内部 observer-session-tree 新增）；addSlashCommand 注册校验与 mergeSlashCommandSources 合并优先级（内置>插件>Provider，同名跳过）未变；MenuSurface maxHeight 440 弹层结构未变；waitingOn/localWaitingOn/nextTurnPending 投影、agent_request_key_conflict 判重（delivery/message-receipts）、workspace.archive.before 钩子、通知/定时任务 tool_call 投影前缀均复核在位；EnrichedMarkdownManager 选区菜单接口经上游 v0.22.0/v0.22.1 标签源码对比未变（ManagerInterface/NativeComponent 字节全等）。本文件仅同步现时态口径（REQ-02/03/16/17/18/21 的宿主版本引用加注 0.22.1 复核），历史证据与变更记录原文不动；无行为改动，测试绑定不变。
- `2026-12-20`：派单 77（R24，用户 2026-12-20 批准从插件程序与契约层彻底改造需求清单子系统，基线 dev 9d934d4）：① 共享契约 version 1 向后兼容扩展——requirementItemSchema 新增可选 doneWhen（≤300 字完成判据）与 staleTurns（0–999 只读停滞计数，工具入参禁传），新增 RequirementBriefItem 精简条目类型与 schema（严格不含 detail）；② shared/requirements 新增纯函数 toRequirementBriefItem/computeRequirementNudges/formatOpenRequirementsIndex；requirement_upsert 回显改精简数组并始终返回 nudges，doneWhen 空串/纯空白清空、被触碰条目 staleTurns 归零；requirement_list 默认精简、includeDetail:true 取全文、ids（≤50）精确筛选；提示词与工具描述重写——区分「改原需求前提更新原 id」与「可独立验收的新阶段单开新条写清 doneWhen」，收到 nudges/未闭索引第一时间核查关单，不再诱导叠罗汉；③ agent.open.before 从请求携带的 metadata 快照（0.22.1 SDK 核实）确定性解析未闭需求，在需求规范后注入 <session-requirements-open> 索引（≤12 条+溢出指引），损坏脱敏降级不阻塞打开，tools 被禁时仅只读索引不引导被禁工具；agent.turn.after 与目标共用同一串行事务静默累计 in_progress 停滞轮数（封顶 999、不改 revision/updatedAt、无 in_progress 零写入、无关会话零 RPC、绝不发消息）；④ 目标联动——GoalEngine 新增 getOpenRequirements 只读回调（index.server 接线、失败降级空数组），回合续跑附带精简未闭索引（零裸斜杠 goal），session_goal_complete 有未关需求默认 fail-closed 拒绝（零写入+精简待处理列表），allowOpenRequirements:true 须附非空 openRequirementsReason 才放行并留痕；面板手动完成与 session_goal_cancel 不受影响；⑤ 客户端展开态在 latestNote 上方克制渲染「完成标准：doneWhen」行，折叠态视觉 100% 不变。新增 REQ-22，修订 REQ-05/06/07 并绑定新测试。全部新测试先红后绿（需求侧 34 红、目标联动 9 条红、UI 2 红实测在案）；既有旧契约断言按新契约同步更新 4 处（upsert.test 精简回显 2 处改经 includeDetail/readDoc 核验全文、list.test 空会话 toEqual 补 nudges:[]、lifecycle.test 钩子注册面补 agent.turn.after），未削弱其他有效断言；全套门禁全绿（typecheck 0 错、node 300/300、vitest 195/195、UI 结构 65/65、verify:ui、build:check、check-host-compile --managed-install 真实 0.22.1、check-requirements、check-docs、check-log-sanitize），新增/核心联动测试连跑 20 次 0 失败；仅提交推送 dev，不发版不动 main/tag，不安装/重载任何主机插件。
- `2026-12-20`：派单 79（用户实机反馈点击「编辑」白屏、「完成」与「删除」功能重复；基线 dev 70c2937 / v0.1.7）：① 根治 GoalPanel 编辑白屏——外层容器去 `flex: 1`/硬编码 maxHeight 432 改 `flexShrink: 1, minHeight: 0`（对齐 RequirementPanel），查看态正文 ScrollView 改 `flexGrow: 0, flexShrink: 1` 由宿主 440px/80% 屏高统一约束；编辑态重构为固定标题 + ScrollView 包裹输入区（进入编辑不卸载 ScrollView，hasScrollView 恒 true，不触发 BottomSheetScope 静态测高切换）+ 底部固定「返回/保存目标」按钮行；编辑器拆为共享 hook（useGoalEditorState）+ 输入区/按钮行子组件，面板编辑态与全屏 GoalEditScreen 零重复逻辑；!goal 加载/错误态同样无 flex:1 塌陷。② 移除冗余「完成」按钮与面板内 complete() 函数，顶部仅保留编辑/暂停·继续/删除三正交按钮（Codex 目标命令只有 set/pause/resume/clear 四正交操作，Paseo 0.22.1 app.asar byte offset 28815771 核实无单独完成命令；「完成」与「删除」都停止循环、隐藏胶囊、运行中通知 AI 停止，仅内部状态字符串不同）；服务端 goalControlRpc complete 动作与 AI session_goal_complete 工具（含 R24 未闭需求守卫）保留向后兼容。③ 补齐真实 UI 渲染与交互 E2E（先红后绿）——browser-host/fixture 扩展忠实 0.22.1 AnchoredSurface（max-height 440/overflow hidden）+ boundedContent + MenuPage(rawPage) 壳体与代理 metadata 写入广播 RPC 替身，新增目标面板 G1–G8（50 字/8000 字短长目标 × 打开/编辑/保存/返回/暂停/继续/删除确认全点击链路 + 440px 边界内 getBoundingClientRect 测高）与需求面板 R1–R4（折叠/展开完成标准/标记完成/清理到空关闭）；native-ui 忠实还原 MenuSurface P()/BottomSheetScope 双模式测高（registerScroll 计数、reportLayoutHeight/reportContentHeight、hasScrollView=A.current>0、静态测高 flex:1/flexBasis:0 塌陷布局不变式），新增 N1–N8（查看→编辑 ScrollView 持续挂载/保存/返回/暂停继续/删除确认/!goal 加载态/删除失败错误态/goal 空+错误 R2-G5-04）。红基线实测在案：旧代码 browser G1 失败（4 按钮含「标记目标已完成」）、native N1 失败（点击编辑 hasScrollView true→false）；修复后全绿。④ 结构测试同步——移除「完成」按钮旧断言（写明 Codex 源码依据），新增三正交按钮/外层 flexShrink:1 无 flex:1/编辑态 ScrollView 持续挂载且输入区内按钮外断言，RPC complete schema 兼容断言保留。REQ-01/07 修订并绑定新测试。全套门禁全绿，verify:ui 连跑 5 次 0 失败；仅提交推送 dev，不发版不动 main/tag，不安装/重载任何主机插件。iPhone 原生真机触控/物理软键盘项待用户确认（hybrid 边界，见报告未验证项）。
- `2026-12-20`：派单 79 补充修订（用户批注 1 & 2，派单 §五；基线 dev b22ffb1）：① 批注 2——退出目标按钮统一改名与 Codex clear 一致的「清除」：主按钮「清除」（accessibilityLabel「清除会话目标」，红色危险态 + Trash2 保留）、二次确认文案「清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？」、确认按钮「确认清除」（确认清除会话目标）/取消「取消清除」；服务端 action delete 与历史 status deleted 不变保向后兼容；结构/浏览器/原生测试与 REQUIREMENTS/OVERVIEW 同步改名。② 批注 1——手机端已实证白屏、电脑端尚未测过，补齐桌面 + 移动双端全部操作与边界：浏览器新增 G9–G13（空白/纯空白禁用保存、编辑改字返回不丢原目标且无 update RPC、保存失败脱敏且保留草稿、暂停/继续连续切换 ×2 与 RPC 失败脱敏不崩仍可用、!goal 加载态与清除失败错误态 440px 边界内完整可见无塌陷 R2-G5-04）；原生新增 N9–N13（同型移动端用例 + 8000 字长目标底抽屉查看/编辑均无 flex:1 塌陷、编辑元素像素高度>0）；Pressable 替身补 aria-disabled 透传以断言禁用态。需求面板边界（折叠/展开/关单/清理清零关闭）按派单 §五 由浏览器 R1–R4 完整覆盖。改名先红后绿实测在案：旧「删除」代码上结构 7 失败（清除断言）、浏览器 G1 失败（actual 删除会话目标 vs expected 清除会话目标）、原生 N5 超时（找不到清除按钮）；改名后全绿，全套门禁复跑全过，verify:ui 再连跑 5 次 0 失败；仅提交推送 dev，不发版不动 main/tag。
- `2026-12-20`：派单 83（R27，用户 iPhone 真机实测 v0.1.8 反馈「手机端查看较长目标向下滑动立即反弹、无法滑到最下方查看所有目标」；基线 dev 448419a / v0.1.8）：根治移动端目标面板与同类需求面板下滑反弹无法滚到底部。主控已核验 Paseo v0.22.1 上游真实源码定界根因——旧 GoalPanel/RequirementPanel 误用根 `flexShrink:1` + `ScrollView flexGrow:0/flexShrink:1`：短目标动态贴合时 `bodyTruncated=(bodyHeight-contentEndY>1)` 锁入 `intrinsicScrollHeight`，更新为长目标时宿主切 `rawStaticMeasure{flexShrink:0}` 无界自动测高，`ScrollView` 撑到完整 `scrollContentHeight`（`scrollLayoutHeight===scrollContentHeight`，可滚余量 0），外层 `rawSheetScrollFrame{overflow:hidden}` 裁切在 80% 屏高，且 `getScrollStyleSizing` 因 `flexGrow:0` 判 `flexible=false` → iOS 仅弹性回弹永远滚不到底。① GoalPanel 根容器双态（有 goal 挂载 ScrollView 时 `flex:1,minHeight:0`；!goal 无 ScrollView 时 `flexShrink:1,minHeight:0` 绝不 flex:1），查看/确认清除/编辑态 ScrollView 均改 `flex:1,minHeight:0` + `contentContainerStyle={{paddingBottom:4}}`（编辑态保留 keyboardShouldPersistTaps="handled"），顶底固定区维持 flexShrink:0；② 同类 RequirementPanel 一并根治（始终挂载 ScrollView，根 `flex:1,minHeight:0`、ScrollView `flex:1,minHeight:0`+paddingBottom:4，顶部清理行/分隔线/错误位 flexShrink:0）；annotations Manager 横向 ScrollView 宿主不注册横向滚动器无需改。③ 测试先红后绿——native-ui BottomSheetScope 忠实升级还原 MenuSheetCanvasBody 双态测高 + resolveSheetCanvasScrollContentHeight（bodyTruncated/intrinsic 锁存）+ getScrollStyleSizing（flexible）+ MenuPage(raw="fill"|true)/rawEndMarker/rawStaticMeasure/rawSheetScrollFrame + 动态贴合 Math.min(maxHeight,resolved.height)（maxHeight=0.8*windowHeight-keyboardHeight），暴露 nativeSetSheetKeyboardHeight/__sheetMetrics 探针，支持 ?workbench=goal|requirements 真实挂载；升级 N13 新增 N14（直接打开/短更新变长/!goal 过渡/编辑返回四路径滚到底哨兵）/N15（编辑+软键盘 300px）/N16（需求 2 短 30 长滚到底 R30 可见清理栏钉顶展开关单）；browser G2 补短目标贴合<440、G8 升级 8000 字+哨兵+修订历史滚到底顶底钉住、新增 R5 桌面 30 条长列表；结构/client 单测旧 flexShrink:1/flexGrow:0 断言按 v0.22.1 双态契约同步更新（不削弱其他断言）。替身保真修正：RN lineHeight 绝对像素（CSS 无单位会当 fontSize 乘数致行高失真）转 px、ScrollView contentContainerStyle 内容容器、onContentSizeChange 上报内容容器真实高度（非 scrollHeight=max(内容,视口)）。红基线实测在案（旧 448419a 代码：native N13 intrinsicScrollHeight=true/flexible=false/scrollLayoutHeight===scrollContentHeight 锁死、结构 3 红、client 3 红；桌面 AnchoredSurface 固定有界壳体旧代码本就可滚，browser 为回归守卫）；修复后全绿，全套门禁通过，verify:ui 连跑 5 次 0 失败；仅提交推送 dev，不发版不动 main/tag，不安装/重载任何主机插件、不重启 daemon。iPhone 真机滚动/回弹手势属 device-only 待用户复测（见报告未验证项）。
- `2026-12-20`：派单 86（R28，用户 iPhone 真机确认 v0.1.9 下滑反弹彻底修好后提出「我希望点击编辑的时候，还是在这个面板进行编辑，只不过上面那一排按钮变成点击编辑之后的按钮输入框布局。整个面板的布局都不要动，否则会有点突兀」；基线 dev eb0ba6d / v0.1.9）：GoalPanel「编辑」改造为原地就地编辑，整张面板三段骨架不动。① 有 goal 时查看/确认清除/编辑三态始终渲染同一棵三段骨架（顶部固定区 goal-panel-header：第一行状态/进度行原位保留 + 第二行同一排按钮槽统一 minHeight compact?36:28、flexDirection row/flexWrap wrap/alignItems center/gap；中间同一个 ScrollView 实例 goal-panel-scroll flex:1/minHeight:0 keyboardShouldPersistTaps=handled 切态零卸载/零重挂载 hasScrollView 恒 true；底部元信息行 goal-panel-meta flexShrink:0 三态原位保留）；编辑态仅把按钮槽原地切换为「保存」（主色填充 c.accent+c.accentForeground、Icon Check、accessibilityLabel 保存会话目标、保存中显示「保存中…」、空白/纯空白草稿或 busy 禁用）+「取消」（复用 ActionButton 与查看态同尺寸描边、accessibilityLabel 取消编辑会话目标、不发 update RPC 恢复查看态原目标完整保留）+ 同排轻量「保存后通知」开关（accessibilityRole switch、accessibilityLabel 保存后立即通知会话按新目标执行、accessibilityState checked、Icon CheckSquare/Square、默认 true 可切换、不单独占整行窄屏/大字号安全换行）；中间正文原地替换为多行 TextInput（accessibilityLabel 会话目标全文：原生端 Platform.OS!=='web' scrollEnabled=false、无硬 maxHeight、minHeight 120 由 BottomSheetTextInput/UITextView 按内容自然撑高、滚动交由外层唯一 ScrollView 零嵌套冲突，contentContainerStyle 绝不设 flexGrow:1 防短目标误拉满 80% 屏高；桌面 Web 端 flex:1/minHeight 160 填满 440px 中间区、编辑态 contentContainerStyle flexGrow:1）；移除多余「编辑会话目标」内部标题（宿主底抽屉已有「会话目标」标题）与仅供面板用的 GoalPanelEditor 包装，面板直接复用 useGoalEditorState（新增 reset：进入编辑以最新 goal.text 重置草稿、notify=true、清空旧错误，保存成功切回查看态）；查看态与编辑态共用同一个顶部 accessibilityRole alert 错误位，保存/暂停/清除失败统一脱敏展示，保存失败保持 mode==="edit" 且草稿不丢。全屏 GoalEditor/GoalEditScreen 原有功能与测试零回归。② 测试先红后绿——native-ui BottomSheetScope 增 scrollMountCount/scrollUnmountCount 探针、TextInput 替身 scrollEnabled=false 时以 scrollHeight 忠实模拟 UITextView 自然撑高、Pressable 替身透传 accessibilityState→aria-checked；升级 N1（无内部标题/状态进度行与元信息行像素可见 height>0/保存·取消·通知三按钮严格位于输入框上方 bottom<=input.top+8 且 top 与查看态编辑按钮偏差<=2px/进入编辑 mount===1 unmount===0/50 字短目标编辑态 resolvedHeight<640）、N2（关掉通知开关保存 RPC notify:false + 退出编辑零卸载）、N3/N10/N11（取消标签同步 取消编辑会话目标 + N11 保存失败保持编辑态错误共用顶部 header）、N13（8000 字编辑态无硬 maxHeight 自然撑高>180 intrinsic=false flexible=true 零卸载）、N15（软键盘 300px 保存/取消/通知严格落在缩减抽屉内且物理点击保存生效，编辑切态前后挂载计数不变）；browser G3（无标题/状态进度行与元信息行 440px 内可见/三按钮严格位于 textarea 上方且 top 对齐<=2px）、G4（notify:false 载荷）、G5/G10/G11（取消标签同步 + G11 错误位 header）、G8（8000 字编辑态 textarea>=160 顶底钉住三按钮在输入框上方）；结构测试重写为派单 86 三段骨架顺序契约（保存/取消/保存后通知严格位于 ScrollView 之前、底部元信息位于 ScrollView 之后、TextInput 在 ScrollView 内、原生 scrollEnabled=false 无硬 maxHeight minHeight 120 且 contentContainerStyle 无 flexGrow:1 / web flex:1 minHeight 160、无内部标题），并经 Platform.OS 切换验证原生分支。红基线实测在案（旧 eb0ba6d 未改 goal-panel.tsx：结构 4 红 [无标题断言×2 + 缺取消编辑会话目标×2]、browser G3 红 [内部标题 1!==0]、native N1 红 [goal-panel-header testID 缺失超时]，原始日志 artifacts/goal-zero/fix-86/red-baseline.txt）；修复后全绿（结构 70/70、browser 49/49、native 30/30）。③ REQUIREMENTS REQ-01 验收场景 3 重写为原地就地编辑契约、REQ-01/REQ-17 绑定关键字随用例改名同步（派单79：编辑态 ScrollView 持续挂载→派单86：编辑态三段骨架原地切换、返回→取消×3）；OVERVIEW 版本说明节顶部新增裸 ### Unreleased。10 项门禁全绿，verify:ui 连跑 5 次 0 失败；仅提交推送 dev，不发版不动 main/tag，不安装/更新/重载任何主机插件、不重启 daemon，绝不触碰正在运行的 85-Rollout-4Fixes（664d0800）或任何安装目录。iPhone 真机原地编辑/软键盘触感属 device-only 待用户复测（见报告未验证项）。
