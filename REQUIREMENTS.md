# 会话工作台 — 原始需求档案

- 插件 ID：`session-workbench`
- 240-B 开发记录（2026-12-25，派单 240-B / R91+R92，基线 `dev` `f129b56` v0.5.9；仅本仓普通提交 `dev`，不发版、不推远端、不改线上插件；版本号留给发版脚本）：需求守卫新增**归属登记 `assignees`**（R91）：`requirement_upsert` 条目可选完整 UUID 的会话 agentId 数组，去重后上限 10、整体覆写、`[]` 清空；存储、精简回显、工具/共享 schema、旧数据与旧账本迁移无损兼容；运行中子会话只要被登记到任一未关闭需求即以登记为准并忽略旧标签（登记到多条则同时覆盖；只登记到已关闭需求或未登记才按标签算），会话结束（非 running/initializing）不再算有人在做；未归属会话=运行中且既未登记到未关闭需求、标签也未指向任何未关闭需求（含标签写错或指向已关闭），提醒正文列出完整 agentId、主机与标题并给出可直接照做的 `requirement_upsert` 传需求 id 与 `assignees` 写法。新增 **requirement_upsert 硬约束**（R92，整批拒绝、零落盘，工具错误在 200 字脱敏限长内点名编号并写明三种以内改法）：①本次把需求从其他状态改为 `in_progress` 时，按本次调用后的结果仍有更小、可推进的 `pending` 需求且无有效「暂不开工：原因」→拒绝；目标 `userPriority:true` 放行，同批一并开工或在 changeNote 写明原因即通过（大小/可推进复用 `requirementSizeRank`/`isAdvanceableRequirement`）；②本次显式设置 `batch`/`area` 新形成大小悬殊（small+large）或跨 area 混批→拒绝；此前已存在的混批、仅因 `size` 随进展变化或状态重开形成的混批不拒绝，保留现有提醒，无关更新不受影响（反事实还原本次显式 batch/area 后冲突仍存在即非本次新造）。需求守卫**再次提醒**（R92.3）：同一组空着事实在上次提醒确认送达后，目标文档持久 `remindedCount`/`remindedTurnId` 与 pending.turnId；主控又正常结束新一轮（turnId 变化）仍未处理可再提醒，同一指纹累计 1→2→3，第 4 次起静默到事实变化/离开空着态；同一回合重复 reconcile 不重发，重启不清零不重复，用户消息优先/探查不完整冻结/手动停止或暂停零提醒等现有规则不变。`agent-tools.ts` 工具描述与注入规则同步替换精简（实测 both=1007 / onlyUpsert=869 / onlyList=233 字符；描述 list=372 / upsert=1100 均不超基线 373/1108）。先红：旧代码上新测试 35 项 **28 失败 / 7 通过**、引擎 27 项 **5 失败 / 22 通过**；实现后见 `artifacts/self-check-240/report-240-B.md`（不入 Git）。
- R76 脱敏母版口径（2026-12-25，随 `v0.5.8` 交付）：本版交付 R88 需求守卫与 R89 目标中止规则重构，脱敏母版保持全舰队稳定基线 `70c3f6abe7fc12ebbf4ea32269afcc7ed1c73404fdad4809de2a7cce48f0ba8f`，与权威 `scripts/templates/private-text-redaction.ts` 逐字节一致；未终审的 `f4a21091…` 草稿已移至独立草稿目录并已 revert 本仓同步提交 `2839cf5`，不计入本版。
- R89-R3 终审归零记录（2026-12-25，依据 `artifacts/self-check-204/r89-goal-cancel-fix/review-r88-r89-joint-r2.md`，基线 `dev` `c0f502d73b0add3c5b199bc47a9137dcdc730869`；开发期版本保持 `0.5.7`，随 `v0.5.8` 发布；本次仅改 SW 并推 `origin/dev`，CHO/共享 `scripts` 未改）：一次闭环 **R2-F1（必修）、R2-F2（修复引入）、R2-S1（建议）**。① **R2-F2**：`processTurnAfter` 入口只在 `seenSeq !== undefined` 且（open 冲突且 `seenSeq<latestOpened`，或 `seenSeq<max(latestOpened,latestCommitted)`）时直接陈旧丢弃；内存从未见过的 `turnId` 严禁入口丢弃或提前占序号。读权威 `observed` 后若 `observed.latestTurnId===event.turnId` 即证实最新整轮，放行正常处理；成功提交后为未见过的合法新回合分配新序号、更新 `latestCommittedTurnSeq`，并把旧回合 after 丢失遗留的 `openTurnId` 清空。新增 A.before→A.after 丢→B.before 丢→仅 B.after(completed) 到达的双丢 hook 回归。② **R2-F1**：仅对 `seenSeq===undefined && observed.latestTurnId!==event.turnId` 的冷启动歧义事件，以 `openTurnId`（若为 observed 最新）或事务内 `fresh.lastTurn`（若为 observed 最新）为 `anchorTurnId`，按需只读一次 `refetch({direction:"tail",limit:10,wholeTurns:true})`；宽页中 event 整轮严格早于 anchor → 100% 陈旧；或宽页最新仍是 anchor、全页不见 event 且 event 为 canceled → 远古取消陈旧；其余（明确 event 晚于 anchor、宽页异常等）保守放行。该昂贵核查正常热态 0 次、仅极罕见歧义分支一次；R57 在途续跑（`preAuth/sending` 非空）时后一“缺席取消”规则不适用，以免误杀用于作废在途旧授权的 synthetic manual-stop（R57-T1 160 例交错矩阵保持全绿）。入口不再提前给未见过的 turnId 写 `seenTurnSeq`；只在成功 `committed` 后登记新序号/推进 committed，瞬时失败/陈旧绝不污染内存序。新增真实 `limit:1` 尾页只含 B 的冷启动旧 A（含 continuationIntent）零写入拒收、冷启动先打开 B 后旧 A 迟到以 open=B 为锚点宽页拒收、已 before 新 C（tail 延迟仍停 B）不误拒并在 tail 追上后续跑恰一次三个回归。③ **R2-S1**：`R89Host.refetch` 重写为忠实 `direction/limit/wholeTurns` 尾分页（仅取末尾 limit 条并向前往前补齐最旧被截断整轮，绝不返回全部历史），冷启动用例自然复现旧引擎红。先红 `logs/r3-red-baseline.log`：R89 套件 **27 项 23 通过 / 4 失败**（N-02c、R2-F2、R2-F1a、R2-F1b）；修复后见 `logs/r3-*` 最终门禁（不入 Git）。
- R89-R2 联合审查整改记录（2026-12-25，依据 `artifacts/self-check-204/r89-goal-cancel-fix/review-r88-r89-joint.md`，基线 `dev` `adabec7746648208aa941d6a0f1aacf8ba707401`；开发期版本保持 `0.5.7`，随 `v0.5.8` 发布；本次仅改 SW 并推 `origin/dev`，CHO/共享 `scripts` 未改）：一次性修净 **N-01（必修）、N-02（必修）、N-03（修复引入）与 S-N01/S-N02（建议）**。① N-01/S-N01：`observeTurnMarker(agentId,message,stop)` 对齐真实 `@getpaseo/client` 0.22.4 `handle.timeline.subscribe` 交付的 `message.payload`——先核对 `raw.agentId`，再取 `raw.event`（无外层 `type:"agent_stream"`）；`turn_canceled` 写布尔标记，`event.type==="error"` 且 `rt.timelineUnsub===stop` 时清失效句柄，下一次合法边界重新订阅。测试替身 `R89Host.emitWire` 只投递真实 `{agentId,event}`，新增 marker true/idle、marker false/running、ready 拒绝与运行期 error 重订回归。② N-02：`AgentRuntime` 增加 `turnSeqCounter/seenTurnSeq(有界128)/latestOpenedTurnSeq/latestCommittedTurnSeq`；`onTurnBefore(t)` 单调分配序号；`processTurnAfter(t)` 入口在 `openTurnId!==null && !==t` 或 `seenSeq<max(latestOpened,latestCommitted)` 时直接判陈旧、记 finished 并返回，不进事务/不动 open；事务内对冷启动以 `fresh.lastTurn` 与有序 raw timeline 整轮比较（持久回合严格更晚才拒收），零写盘；成功 `tx.write` 后才推进 `latestCommitted`。新增 B 正打开 / B 已 completed 且已触发续跑意图后旧 A 首次迟到（marker true/false/无）及冷启动事务内拒收回归，保留既有 A→B 顺序。③ N-03：删除入口提前写 `finishedTurnIds`/清 `openTurnId`；仅明确陈旧或 `committed` 或非 recovered 的同 turnId 同映射持久幂等命中才收口，任何 timeline/事务瞬时异常、`!fresh`、R57-F1 recovered 硬闸早退均不占位。新增瞬时 refetch 失败后同 turnId 重投恢复、recovered 被硬闸拒绝后同 turnId 实时权威正常处理回归。④ S-N02：`dispose()` 置位后 await 已进入的 `lifecycleLanes` 全部 settle 并清空；before/after 在 `tx.write` 前与 post 入口检查 `disposed`，新增 gate 阻塞 onTurnAfter 期间 dispose 不提前完成、放行后零落盘/零发送回归。旧 `engine.test.ts` 三处缺 before 的 t2+ 改为先真实 `turn.before`（自动/外部通知入站、running→idle），不削弱断言；R57-T1 交错矩阵保持全绿。先红基线 `logs/r2-red-baseline.log`：R89 全套 **13 通过 / 10 失败**（N-01a/b/c、N-02a/b/c、N-03a/b、S-N02 及改真形状后原 C02 全部复现）；后绿见 `logs/r2-*` 与最终门禁日志（不入 Git）。
- R89 接入记录（2026-12-24，主控审核批准 `artifacts/self-check-204/r89-goal-cancel-fix/design-r89.md`，基线 `dev` `4fd04d56adee2243e724e27fc9a5193d72263db8` 含 R88 F-01～F-04；随 `v0.5.8` 发布；接入阶段开发期版本保持 `0.5.7`，**仅单改本仓并推 `origin/dev`**，开发阶段不发版、不改 main/tag、不安装/重载、不跑 `sync-gates --apply`/不改共享母版；CHO 零改动）：根治“会话仍在运行但目标永久已停”。安装包只读核实：antigravity 的界面 Stop/`cancel_agent`/CHO `promote("interrupt")`/用户 interrupt 都给钩子同一 `{kind:"canceled",reason:"Canceled by provider"}`，但宿主公开 wire `turn_canceled.nextTurnPending` 仅替换型插队为 `true`；Stop 先 `onStop→hold`、终局 idle/无 pending，替换型不 hold、全程 running+pending→running。SW 新增可选 `lastTurn.interruptedByReplacement` 回合事实；目标引擎用公开 `timeline.subscribe` 有界影子标记 + per-agent 生命周期短临界区 lane + fresh `status/nextTurnPending`/后继 turnId 回退按 `SWITCH > marker true/false > live > successor > terminal` 归因：**仅无后继终止性取消且非 paused 才写 `user_stopped` 锁存**（保持 R88 F-04 `clearRequirementWake:true` 并撤回托管/守卫排队）；**替换型仅记 R**：不写阻碍、不撤任何队列/不清 `requirementWake`、保留限频/失败连续性事实，后继回合正常完成后照常续跑。保留 `externalPlugin completed` 绝不清 `user_stopped` 与 R57-F1 recovered 硬闸；`decide` 在 `user_stopped` 锁存且宿主 running/nextTurnPending 时返回 `stopped` 及如实文案「已停 · 上一回合被中止（会话运行中，目标保持停止）」，其余 conversing 不变。先红基线 14 项中 3 绿 11 红→实现后 14/14；证据与全量门禁日志在 `artifacts/self-check-204/r89-goal-cancel-fix/logs/`（不入 Git）。
- R88 复审核查整改记录（2026-12-24，派单 245-R88，依据 `artifacts/self-check-204/parallel-guard-231/review-r88-diff.md`，基线 `4840b73181daa841ae5a41147192164efb50a2a2`；开发期版本保持 `0.5.7`，仅推 `origin/dev`，随 `v0.5.8` 发布）：集中先红后绿修净 F-01/F-02/F-03/F-04 与 S-01/S-02/S-03、O-01/O-02。① 专用 `goal-requirement-wake` pending 增加持久化 `deadline`（10 分钟确认窗）与最大 6 次有界重试，达限/到期原子释放为可诊断 `abandonedFingerprint`（不冒充已提醒、同事实不自动重建）；`nextWakeAt` 只在主控 idle/closed 且无新一轮时排退避/截止唤醒；删除 `reconcileNow` 的整链独占早退，确认送达/放弃/退避/主控 running 均继续正常状态机与续跑排期。② `handledRequirementIds` 绑定 `turnId` 覆盖整个回合同的多次 reconcile（仅新回合 `onTurnBefore`/evict 重置）。③ `remote-probe` 远端/本机畸形条目与畸形主机目录行恢复严格 fail-closed（`evaluateRemoteWait` childrenUnknown/resolved:false，守卫 failed/localComplete:false/directoryOk:false）。④ `onTurnAfter` canceled→user_stopped 的 `scrubExecution` 传 `clearRequirementWake:true`，手动取消一并清净指纹与普通续跑捎带的 pending。⑤ 建议项：S-01 生产 `getOpenRequirements` 读取失败不再伪装空数组、守卫基线/handled 不可靠整轮降级未知；S-02 真实用户消息判定查询失败 fail-closed 让位；S-03 消费专用 `goal-requirement-wake` 的 `onTurnBefore` 保留 `waitingLocal`；O-01 纯 JS SHA-256 对孤立代理项按 UTF-8 U+FFFD 并与边界长度向量对照；O-02 无开放需求且无 pending 时清净旧已提醒/放弃指纹。先红日志与末次绿日志在 `artifacts/self-check-204/parallel-guard-231/guard/r88-fix-logs/`（不入 Git）。
- R88 接入记录（2026-12-24，派单 231-乙，基线 `dev` `34a8a7e4bf4b75c593cb91a38787f7eeb5bf6587`；开发期版本保持 `0.5.7`，仅推 `origin/dev`，随 `v0.5.8` 发布）：新增 **REQ-40 需求守卫**——主控正常完成一轮且目标生效时，程序用现有子会话探查读取 `create_agent` 写入的 `requirement=R编号` 标签与真实状态，确定性判定空着需求并借目标续跑/等待期一次性提醒主动唤醒主控；同一组事实指纹只提醒一次，覆盖不完整记未知冻结旧指纹，暂停/停止/真实用户抢发零提醒并撤回排队提醒，重启按 `pending`/`remindedFingerprint` 去重。新增纯函数 `shared/requirement-wake.ts`（零 `node:*` 依赖）、`tests/requirements/requirement-wake.test.ts`（21 条）与忠实假宿主 `tests/goal/requirement-wake-engine.test.ts`（12 条，先红后绿）；`server/goal/{engine,delivery,remote-probe}.ts`、`shared/goal/{contracts,runtime}.ts`、`server/requirements/agent-tools.ts`（提示词旧句合并，字数 1046/869/272 零增长）接入。不改变用户可见界面，不新增轮询/常驻定时器。证据日志在 `artifacts/self-check-204/parallel-guard-231/guard/integration-logs/`（不入 Git）。
- 229-1 接入记录（2026-12-24，派单 229-1 第一批）：经 `scripts/sync-gates.mjs --apply --repos` 精确同步新母版 `shared/private-text-redaction.ts`（SHA-256 `70c3f6ab…`）与 560 条共享向量（原 487 条 + 73 条 d229-*，SHA-256 `dcb110af…`）：U1 固定闭集分隔符保 `, ; : < > ( ) [ ] "`、中文标点与空白，ASCII `. - *` 等非分隔符及右侧紧贴无标点中文随跨度整段遮（隐私 `mustNotContain` 零减、仅按 U2 反转 32 条资源/非法字面量旧反断言）；U2 仅放行结构安全 P2 包坐标；U3/U5 由 AG/AE 后续批次接入，本仓不声明 network；cap 由母版 `maxLength` 完成，marker 计入且不切占位符/P2/键值语法（预算边界可回退使行长略短）；`redactEmails:false` 忽略、邮箱默认遮、回调不调用。已知边界（新旧两版均漏，不属本次引入、本轮不扩改）：`alice%40example.com`、全角 `＠`、`alice(comment)@example.com`、`alice@10.0.0`。 本仓 `shared/sanitize.ts` 的 `sanitizeText`/`formatDisplayError` 最终截断改由母版 `maxLength`（marker 计入、不切占位符/P2）并修复本地化前缀被吞后的二遍幂等；`tests/shared/fix-215b-email-master.test.ts` 更新 U1/U2 期望与绑定标题，`tests/shared/fix-228m-master.test.ts` 夹具计数 487→560 并追加 d229 绑定。版本不变，不改版本号/不发版/不重载。
- 历史更新：`2026-12-24`（派单 200 / R74：在独占工作树 `C:\ai-work\sw-r74` 分支 `feat/r74-progressive-choice-card` 基于 `origin/main` v0.5.1 `de41dfbbcc3932168a5ae387f69d8a268605db01` 实现确认卡片「言简意赅 + 按需展开」两层自包含结构：共享契约新增可选 `detail`（≤2000）与选项 `recommended`/`detail`（≤600）并完整透传持久化，旧文档/旧 multi 指纹无损兼容；问题区默认极简仅 `view.detail` 非空时可按需展开多行背景；三模式选项/快捷推荐 `recommended: true` 显示柔和「推荐」小标签与单行副文案，独立同级 `详情 ▸`/`收起 ▾` 不嵌套 Pressable 且绝不误改勾选/单选/输入框态；纯文字问答快捷推荐升级为紧凑条目卡片（主体填 label，详情只看理由）；弹层/抽屉内长文展开中间滚动、底部提交/取消吸底、零横向溢出且 390 可点控件热区≥40；时间线历史卡背景/选项详情仍可按需回看；提示词与工具描述同步分层约束；先红后绿＋全套 10 项门禁＋真实无头浏览器 1280/390 浅深色截图；插件版本保持 `0.5.1`、SDK 保持 `0.22.4`，仅推送功能分支待验收发版 `v0.5.2`，不合 dev/main 不发版不打 tag 不装机）
- 最后更新：`2026-12-25`（`v0.5.8` 发布收口：纳入 R88 需求守卫及 R88 复审核查整改、R89 目标中止规则重构及 R2/R3 终审归零；R76 脱敏母版保持全舰队稳定基线 `70c3f6ab…`（未终审 `f4a21091` 草稿隔离不计入本版）；发布前开发期版本保持 `0.5.7`，由统一测试调度器零绕过执行 `release.mjs 0.5.8` 完成版本元数据/历史标题晋级与全套门禁，随后原子推送 `dev`/`main`/`v0.5.8` 并仅升级公司-pc 该插件；证据 `artifacts/self-check-204/r89-goal-cancel-fix/release-v0.5.8-r2/`，不入 Git）。
- 历史最后更新：`2026-12-24`（派单 226 阶段二 / v0.5.7：阶段一已由主控逐项审查 diff 与证据验收通过，阶段二在本仓工作树先精准同步 228-M 母版——仅执行 `node scripts/sync-gates.mjs --apply --repos session-workbench`，实际内容仅 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，PEM 私钥整块脱敏：多行/CRLF/JSON 转义/不足 32 字末行/未闭合截断 fail-closed，证书/公钥不误伤）、`server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`，共享 `createSanitizedSdkLogger` 默认 `pathMode:"all"` 隐藏全部绝对路径，主目录→`~`、其余→`[路径已隐藏]`、凭据含 PEM→`<REDACTED>`、邮箱→`[邮箱已隐藏]`，显式 `pathMode:"home"` 才保留旧诊断路径；`redactAndCapLog` 公开默认 home 不变）、`tests/shared/path-redaction-vectors.json`（**487 条**，SHA-256 `a494b1f3…`）；新增 `tests/shared/fix-228m-master.test.ts` 三条强回归锁本仓三真实出口 PEM 整块单占位/幂等/证书保留、SDK logger 默认 all 与显式 home opt-in、487 条与三模板 LF 字节一致，`tests/shared/path-redaction-vectors.test.ts` 条数下限与注释由陈旧 237 更新为 487；REQ-35 验收项 9 与绑定、REQ-39 阶段一未发版口径改为随 v0.5.7 发布。全套门禁（typecheck、build:check、check-host-compile --managed-install、全量 npm test 含 verify:ui、check-requirements、check-docs、check-log-sanitize、sync-gates --check --repos session-workbench 0 violations）经 `suite-lock.mjs` 串行通过；功能改动普通提交推 `origin dev`，原版 `scripts/release.mjs 0.5.7` 零绕过发布并原子推送 `dev`/`main`/`tags/v0.5.7`，仅升级公司-pc 的 `session-workbench`；证据 `artifacts/self-check-204/r82-popover-anchor/`（不入 Git）。此前更新：派单 226 / R82 阶段一（已验收并随 v0.5.7 发布）：根治桌面端目标胶囊切槽位后已打开面板锚点错位——只读核实 Paseo 0.22.4 宿主每个注册胶囊帧独立持有 popover，公开 API 仅 `openPopover` 与弹层 `close`、无重锚定能力；`index.client.tsx` 把注册槽位作为 `ownerSlot` 交给 `GoalPanel`，`client/goal/goal-panel.tsx` 在桌面端（`!compact`）且 `ownerSlot` 存在、有效槽位 `goalVisible(goal) ? goalPillSlot(runtime) : 'none'` 已离开旧槽位、无错误且无在途操作时自动 `close()` 旧槽位弹层，严格保留 `!goal && error`（R2-G5-04）错误展示与关闭按钮，compact 手机/窄屏底部抽屉保持打开并实时刷新；同类横扫发现需求面板与批注管理弹层同根因（胶囊因外部状态隐藏后桌面旧锚点弹层残留）并按同一原则修复，待确认面板原本已在 0 张时自行 close 零改动；先红（结构 6 红/118、真实浏览器 7 红 44/51）后绿（结构 118/118、真实浏览器 52/52、R80 回归 18/18）；阶段一证据 `artifacts/self-check-204/r82-popover-anchor/` 不入 Git（阶段二发布与升级证据在其 `release/` 子目录）。此前更新：派单 224-C：v0.5.6 发布后首次续同步共享脱敏母版；经 `sync-gates --apply --repos` 仅同步本批五仓，本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 475 条 `tests/shared/path-redaction-vectors.json`（SHA-256 `728c3557…`）对齐 224-M 正式母版，当前向量计数 475 条；邮箱脱敏默认遮蔽、仅保留三类整域名例外并支持 `emailPlaceholder` 回调，本仓三出口与共享 logger 仍用默认占位符 `[邮箱已隐藏]`；`tests/shared/fix-215b-email-master.test.ts` 追加两条 224-M 强回归并补 REQ-35 验收项 8 与两条绑定；既有测试期望零变更，版本保持 0.5.6，`OVERVIEW.md` 重新建立 `### Unreleased` 并记录本次同步）。此前更新：`2026-12-24`（派单 223 / R81 / v0.5.6：新增 REQ-38——顶栏胶囊按“是否要用户操作、是否常看”重排，用户最终指定顺序为 运行中的会话（宿主固定最前，插件不调整）→ 待确认 → 批注 → 需求 → 目标；目标不会自己继续的 `blocked`/`stopped`/`conversing`/`paused`/`waiting_user` 五态唯一显示在批注之后、需求之前（前位 `session-goal-attention`），其余可见态与 runtime 为空留在末位 `session-goal`，同一工厂两槽任一时刻恰好一枚；批注无草稿时的空根 View 用 `position:'absolute'` 脱离排版、不占间距且仍供 `tagComposerPane` 打标与编辑器容器挂载；R80 的旧顺序描述已被取代并改为指向 REQ-38；阶段一完成实现与定向验证，阶段二经全套门禁后随 v0.5.6 发布（dev/main/tag 同一提交）并仅升级公司-pc 的 session-workbench，其他三台主机与真实界面实测由主控另派。此前更新：`2026-12-24`（派单 221 / R80：新增 REQ-37，待确认胶囊改为直接复用宿主 `ComposerPill`、橙色只保留图标、顶栏胶囊顺序改为 待确认→目标→需求→批注；同步修订 REQ-31 橙色语义与绑定。派单 220-B 阶段二：经 `sync-gates --apply` 同步 220-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 444 条 `tests/shared/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）；五类 220-M 回归先在旧副本取得红基线，同步后定向转绿并补入 REQ-35 绑定；当前状态向量计数 444 条，215/217/218 历史条目数字保持原样；新增 Unreleased/变更记录，版本保持 0.5.4）。此前更新：`2026-12-24`（派单 220-B / 阶段一：219-Z1-05 文档历史更正——按 `HEAD^` 原文把 `OVERVIEW.md` 派单 215-B 条目的共享向量数恢复为当时真实的 292 条（原文误把 218-B 才同步的 217-M 353 条倒写进 215-B 历史），218-B/217-M 历史条目保持 353 条（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）；本档案需求变更记录同步；仅文档改动，版本保持 0.5.4，证据见 `artifacts/self-check-204/fix-220b/`）。此前更新：`2026-12-24`（派单 210 / R79：在独占仓库 `session-workbench` 的 `dev` 分支基于刚发布的 v0.5.3 `493eac5435ef51542e0666d17e3d779b7a5348af` 根治需求清单程序守卫——已有较大需求 in_progress 时本次新增/改小/解阻/置回 pending 的更小可推进 pending 当次 requirement_upsert 必弹顺序提醒；新增确定性分批提醒拦截同 batch 未关闭需求大小悬殊或跨 area 混批；`<session-requirements-open>` 每轮索引末尾透传当前活跃 nudges 短行；零 AI 判断、确定性排序、默认最多 3 条且顺序/分批交替保留名额；先红后绿并同步规则文案；仅普通推送 `origin/dev` 待主控独立发版 v0.5.4，版本号保持 `0.5.3`、不动 `main`、不打 tag、不跑 `release.mjs`、不装机）
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：会话目标胶囊可见、可编辑、可删除
- 状态：`active`
- 来源：用户原始指令（2026-12-19 用户批准，`paseo-island/dispatch-52-session-workbench.md` 第 2/§1 节；2026-12-20 用户实机反馈「当前目标胶囊没有看到编辑，暂停继续，删除等功能只能看到目标文字」，要求参考 Codex 做目标时的功能面板重做，`paseo-island/dispatch-74-sw-codex-panel-and-pause.md`；2026-12-20 用户实机反馈点击「编辑」白屏、「完成」与「删除」功能重复，`paseo-island/dispatch-79-sw-edit-fix-and-real-ui-e2e.md`；2026-12-21 用户确认 R36 目标面板官方 Markdown 渲染并移除面板编辑，`paseo-island/dispatch-106a-r36-sw-markdown.md`）
- 原始需求：会话处于目标模式时，输入框上方显示极简目标胶囊；点开能看到目标全文、状态、当前 Provider/模型与续跑次数；用户可以原地编辑目标（保存即更新胶囊，默认立即通知会话按新目标执行，也可关闭通知），也可以删除目标（二次确认防误触；删除即彻底退出目标模式，正在运行时同步通知 AI 终止循环）；删除/完成/取消/归档后胶囊立即隐藏；操作失败在面板内看到脱敏错误信息。派单 74 用户增补：面板必须提供编辑、暂停/继续、标记完成、删除的完整功能按钮（参考 Codex 目标功能面板，用本插件方式实现），长目标文本绝不可把操作按钮顶出弹层裁切边界。派单 79 用户修订：① 点击「编辑」绝不可白屏（移动端底抽屉静态测高下根容器 flex:1 塌陷根治）；② 「完成」与「删除」功能重复（都停止循环、隐藏胶囊、运行中通知 AI 停止），面板移除「完成」按钮，仅保留编辑/暂停·继续/删除三正交按钮（Codex 目标命令只有 set/pause/resume/clear 四个正交操作，Paseo 0.22.1 app.asar 核实无单独「完成」命令）；服务端 complete RPC 与 AI session_goal_complete 工具保留向后兼容。派单 79 批注 2 修订：退出目标按钮统一改名为与 Codex 一致的「清除」（accessibilityLabel「清除会话目标」，红色危险态与 Trash2 保留；二次确认文案「清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？」；确认按钮「确认清除」/取消「取消清除」）；服务端 action delete 与历史 status deleted 不变保向后兼容。批注 1 修订：白屏已在手机端实证、电脑端尚未测过，要求桌面与移动两端全部操作与边界充分测试（空白禁用保存/返回不丢原目标/保存失败保留草稿/暂停继续切换与失败/清除确认链路/加载与错误态无塌陷/需求面板折叠展开关单清理）。派单 106-A（R36，2026-12-21 用户确认，`paseo-island/dispatch-106a-r36-sw-markdown.md`）修订：① 目标面板查看态改经 Paseo 官方 `<Markdown>` 组件渲染 `goal.text`；② 彻底移除面板「编辑」按钮与原地编辑态，顶部仅保留「暂停/继续」与「清除」，后续修改目标直接在对话里让 AI 调整（或经 Command Center 全屏编辑屏）；③ Command Center `GoalEditScreen`/`GoalEditor`/`useGoalEditorState`（含 SW-1 baseText 防丢草稿）与服务端 `goalControlRpc` `update` 动作完整保留（协议向后兼容）；④ `shared/goal/prompt.ts` 唯一权威常量 `GOAL_MARKDOWN_FORMAT_RULE` 统一接入启动提示、权威规则 6 更新指引与 `session_goal_start`/`session_goal_update` 工具描述（极简 Markdown 排版，零裸 /goal）。
- 验收场景与真实宿主契约：
  > **派单 207-A R78 修订（优先于下文旧口径）**：目标胶囊 `ComposerPill.title`（宿主同时用作无障碍标签与悬停 tooltip）改为只输出 `goalPillTitle(runtime)` 的极简短标题「会话目标 · <短状态>」，绝不把整篇目标/Markdown 原文/原因/日期放进 title（用户原话「悬停不必展示这个面板」，PC 截图显示旧 title 被宿主渲染成盖满半屏的未渲染 Markdown 暗灰大框）；`goalPillAccessibilityLabel` 仅保留为纯完整摘要辅助函数，不再喂给宿主 title。桌面点击打开的 `GoalPanel` 对齐移动端清爽卡片风格（用户原话「pc上的目标面板要按照移动端风格做」）：宽 432px（420–440 内，web 受 `maxWidth:"72vw"` 约束）、水平 12 / 底部 8 / gap 8 留白、字号≥13、按钮高 36/竖向留白 8 与 390px 移动端一致；顶部固定状态与暂停·继续/清除操作栏 + 1px 分隔线、中间官方 Markdown 独立滚动、底部元信息行；有 goal `flex:1` / `!goal` `flexShrink:1` 与 ScrollView 不设 `flexGrow:1` 的双态测高契约零回归。详见 REQ-34。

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

### REQ-06：需求清单工具与提示词（继承 requirement-checklist；派单169 R66 修订）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `requirement-checklist` 仓库（OVERVIEW.md「内置工具」节，v0.4.0）；工具名兼容由 `dispatch-52-session-workbench.md` 第 4 条用户批准
- 原始需求：交互式根会话自动注入 `requirement_upsert` 与 `requirement_list` 两个工具（工具名与 cross-host-orchestrator 等提示词 100% 兼容）：用户陆续提出的需求被自动归集、按编号合并覆写为最新唯一要求、状态实时流转（pending/in_progress/waiting/done/cancelled），防止长会话遗漏与前后矛盾；整批校验一次写入，任一条非法整批拒绝。（派单 77 R24 修订：工具回显默认精简——`requirement_upsert` 与 `requirement_list` 不再回吐全量 4000 字 detail，改为精简条目并始终附带确定性 nudges 提醒；每条需求可写一句话 doneWhen 完成判据；提示词明确区分「修改原未完成需求的前提 → 更新原 id」与「新问题/新功能/可独立验收的新阶段 → 单开新条并写清 doneWhen」，不再诱导往旧大条无限叠加。派单 169 R66 再修订：每项可标 size（small/medium/large，表示剩余工作量）、remaining（还差什么 ≤120 字）、blockedBy [{id,evidence}]（在等谁及代码依据，evidence 必填 ≤200 字）、userPriority/userPriorityReason（仅用户明确要求优先）；upsert 只返回本次实际改动条目、summary、openIds、next 与最多 3 条可执行提醒（顺序不合理、依赖已解除可以开工、doneWhen 缺失），取消按轮数的停滞提醒与膨胀提醒；未关闭索引按剩余工作量新排序逐项精简输出；工具规范新增立项拆分/具体版本/先查代码/如实状态/小需求立即并行/大需求先设计/同插件逐个发版/汇报口径且总字数不增加。）
- 验收场景与真实宿主契约：
  1. 真实宿主 `agent.open.before` 仅对交互根会话注入，尊重 `capabilities.tools/disabledTools/appendSystemPrompt`；编号 R1..Rn 单调签发永不复用，单会话 200 条上限；未知 id 明确报错列出有效编号。
  2. 并发 upsert 经按 agentId 串行事务 + 每次写入前新鲜读，不丢更新；损坏/归属不符 fail-closed 保留原数据；归档会话直接写入时恢复可见。
  3. 派单 77（R24）：upsert/list 默认回显精简条目（严格不含 detail/createdAt）且始终返回 nudges（无提醒为空数组）；list 支持 includeDetail:true 取全文与 ids（≤50）精确筛选，summary/openIds/nudges 始终基于全量清单；upsert 入参 doneWhen ≤300 字、传空串/纯空白清空删除字段、未传保留，staleTurns 禁止传入（.strict() 拒收），被触碰条目 staleTurns 归零（仅原值非 0 时清零）；nudges 三类确定性提醒——陈旧在办（in_progress 且 staleTurns≥3、排除本批 touchedIds）、雪球膨胀（未关闭且 detail≥800 字或 revision≥6）、缺完成判据（in_progress 且 doneWhen 缺失/纯空白）；旧 metadata（无 doneWhen/staleTurns）100% 无损兼容。**派单 169（R66）修订（取代上述旧提醒行为）**：取消陈旧在办（按轮数停滞）与雪球膨胀提醒，staleTurns 仅兼容读取/数据维护、停止在任何工具回显与索引展示；nudges 只保留可执行三类且最多 3 条；工具回显只含本次改动条目，工具规范总字数不增加（R66 初版 1046→1022；并入追加一合并/编批规则后最终实测 1046→1045 字符，见 REQ-28）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/upsert.test.ts` :: `按 id 合并覆写`
  - `tests/requirements/upsert.test.ts` :: `未知 id 整批拒绝`
  - `tests/requirements/list.test.ts` :: `open 返回 pending`
  - `tests/requirements/injection.test.ts` :: `交互根会话获得两个工具`
  - `tests/requirements/store.test.ts` :: `同会话并发 upsert 串行写入`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `默认回显为精简数组：绝不含 detail/createdAt，始终携带 nudges（无提醒为空数组）`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `doneWhen 清空语义：传空串或纯空白删除字段，未传保留，非空 trim 后覆写`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `upsert 更新后 staleTurns 仍归零（仅原值非 0 时清零）；未触碰条目保持；新增不带 staleTurns；旧停滞提醒与回显已取消（R66）`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `includeDetail:true 返回原文 detail；ids 精确筛选且与状态筛选可叠加`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `旧“陈旧在办”停滞提醒已取消：staleTurns 再大也不提醒；数据仍兼容读取`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `旧“雪球膨胀”提醒已取消：detail/revision 再高也不提醒（拆分改由立项拆分规则约束）`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `缺完成判据提醒：in_progress 且 doneWhen 缺失/纯空白才提醒`
  - `tests/requirements/r66-prompt.test.ts` :: `规范总长度不增加（两种工具齐备及裁剪后均不超过派单前字数）`
  - `tests/requirements/r66-prompt.test.ts` :: `立项拆分：拆到能单独上线和验收，doneWhen 写具体版本、不写会变化的“最新版”，标大小与剩余步骤`
  - `tests/requirements/r66-prompt.test.ts` :: `依赖须先查代码：blockedBy 的 evidence 写具体代码位置/接口或同一处代码文件`
  - `tests/requirements/r66-prompt.test.ts` :: `状态如实、小需求立即并行、大需求先设计再拆分、同插件并行开发逐个发版`
  - `tests/requirements/r66-prompt.test.ts` :: `汇报口径：还剩几项、刚关闭哪项、下一个关闭哪项（next）`

### REQ-07：需求胶囊与面板交互（继承 requirement-checklist；派单169 R66 修订面板显示；派单176 R71 需求卡片彻底精简）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——继承自 `requirement-checklist` 仓库（OVERVIEW.md「面板设计」节，v0.3.0/v0.4.0）
- 原始需求：输入框上方「需求 · X/Y」胶囊（全完成/全取消/只剩待确认各有口径），点开面板按轨道几何展示需求行；waiting 待确认态醒目；单条手风琴展开看进展备注；未完成项可手动标记完成/取消；已结束项一键清理，清理到 0 胶囊自动收起；视图经官方 useAgent 原生响应式，重启后自动恢复，绝不串会话。（派单 77 R24 修订：展开态在 latestNote 上方克制展示「完成标准：doneWhen」一行，让用户看到做到哪一步即关单；折叠态视觉 100% 保持原样。派单 169 R66 再修订：面板按唯一纯函数 sortRequirements 的剩余工作量顺序显示；折叠态标题下方显示剩余量大小徽标、还差什么与阻塞时的「等待 Rx」；展开态逐条显示等待依据 evidence，仍显示 doneWhen；只读展示不做拖动，沿用宿主主题样式，桌面与 390 宽不溢出、不增多余留白。**派单 171 R69 再修订（优先于上文默认中/未填写口径，仅改展示，不改排序算法与工具 schema）**：用户 iPhone 真机查看 v0.3.3 面板指出每行下「中 还差：未填写」无意义——只有 `item.remaining?.trim()` 非空才渲染「还差：<内容>」，为空绝不渲染「还差：未填写」；仅 `item.size` 显式设置且条目未关闭才渲染小/中/大徽标，未设的旧数据不画默认兜底「中」（`requirementSizeOf`/`sortRequirements` 仍按默认 `medium` 排序不变）；已关闭条目（`status === "done" || status === "cancelled"`，含已并入）不再渲染剩余大小徽标与「还差：…」，只按需保留有历史意义的「批次：…」「已并入 Rx」等标签；某条没有任何实际要显示的元信息时整行不渲染元信息 `<View>` 容器（连 `marginTop: 2` 都不占，保持紧凑与原生最小行高）。）

> **派单 176（R71）最终口径（优先并取代上文 R66/R69 关于折叠态大小徽标、「还差：…」「等待 Rx」、批次/已并入标签的展示描述；排序算法、工具 schema、共享索引与服务端零改动，详见 REQ-30）**：需求卡片不向用户展示大中小与还差什么，折叠列表只列 [状态图标 + 标题]，标题列唯一子节点为标题 `<Text>`；大小/还差/等待/批次/已并入都不在折叠态渲染，整块元信息行 `hasMeta` 删除；展开态按需保留原要求、已并入 Rx/批次历史标签、开放阻塞的等待依据、完成标准、最新备注与未完成关单按钮，展开态同样不显示大小徽标与「还差：…」。
- 验收场景与真实宿主契约：
  1. G2 真实渲染结构门禁覆盖胶囊显隐口径、面板全状态、手风琴与手动关单、清理交互、compact/wide 几何、按钮绝不嵌套按钮。
  2. 手动关单与清理经 RPC 串行事务落 metadata，宿主广播全端；失败面板内展示脱敏错误提示不吞异常（派单 69 R2-G5-03 统一经 sanitizeError，消除与 REQ-15 的措辞矛盾）；busy/operating 锁防重入。
  3. 派单 77（R24）：展开态有非空 doneWhen 时在 latestNote 上方以同左缩进（statusIcon+gap）与次要字色渲染「完成标准：…」一行；旧条目无 doneWhen/纯空白不渲染；折叠态渲染树与无 doneWhen 时逐字节一致（wide/compact 双布局）。
  4. 派单 83（R27 移动端下滑反弹根治，同类一并修复）：该面板始终挂载纵向 `ScrollView`，根容器 `flex: 1, minHeight: 0`、滚动区 `ScrollView flex: 1, minHeight: 0` + `contentContainerStyle={{ paddingBottom: 4 }}`（Paseo v0.22.1 官方画布弹层契约，弹性滚动器 `flexible=true`），无固定 maxHeight；顶部清理操作行 `Pressable`、分隔线 `View`、错误位 `Text` 均 `flexShrink: 0`，受限高度下绝不被挤压。移动底抽屉 2 条短列表动态贴合（`resolvedHeight<640`、`intrinsicScrollHeight=false`），30 条长列表（R1–R30 含 2 条已完成）`scroll.scrollHeight>clientHeight+50`、滚到底后 R30 严格落在可见抽屉内、「清理已完成」钉顶，点击 R30 展开并「标记完成 R30」生效；桌面 3 条短列表贴合 `<440`、30 条钳位 440 滚到底 R30 落在 `REQ_SHELL` 内且清理栏钉住。
  5. 派单 169（R66）→ 派单 171（R69）→ **派单 176（R71）最终精简口径**：真实结构测试与真实无头 Chromium 桌面 1200/1280 宽、390 宽均验证——行序与共享排序一致（可推进的已开始小项排第一，未设 size 的旧数据仍按默认 medium 参与排序）；折叠态即使显式设置 size small/medium/large 且 remaining 非空，也不渲染小/中/大徽标或「还差：…」，不画「等待 Rx」「批次：」「已并入 Rx」，每行只剩 [状态图标 + 标题]、标题列恰好 1 个子节点即标题 `<Text>`、无元信息换行容器，真实 DOM 行高保持原生最小行高（桌面宽屏 32/触屏 44）；展开态仍逐条显示等待依据 evidence、完成标准、最新备注与未完成项关单按钮，原要求仅已并入项显示，批次/已并入历史标签只在展开详情按需出现，展开态同样无大小/还差且已结束项无关单按钮；长标题/多个等待在 390 宽完整换行且横向零溢出、宿主限高内无多余留白、真实点击展开有效。R69 当时口径已由 R71 取代，最终契约与新增/同步断言见 REQ-30。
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
  - `tests/requirements/client.test.ts` :: `折叠态（派单169 R66；派单171 R69 修订；派单176 R71 精简）：每行恰 1 个手风琴 Pressable，只列 [状态图标 + 标题]，不画小/中/大徽标与「还差：…」也不渲染元信息 View；无备注/关单按钮/隐藏依据/可见 R 前缀`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单169 R66；派单171 R69 修订；派单176 R71 精简）：按剩余工作量排序不变，折叠与展开均不显示大小徽标/还差/等待标签，展开仍可见阻塞依据、完成标准、备注与关单按钮`
  - `tests/browser.mjs` :: `派单169 R66；派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——排序不变、折叠与展开均不画大小/还差/等待/批次/已并入标签，折叠行只剩标题且零溢出，展开仍见阻塞依据/关单按钮`
  - `tests/browser.mjs` :: `派单169 R66；派单176 R71 修订: 390 宽真实无头浏览器——长标题/120字剩余/多个等待/旧数据折叠只剩标题且触屏行高≥44、完整换行零溢出，展开依据仍可见无大小/还差`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：waiting 行 Clock/statusWarning 不弱化、标题 foreground；排序 可推进已开始→可推进待办→等用户→已结束`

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
> **2026-12-25 R89-R3 终审收口（优先于下文 R2 表述中“入口因 openTurnId 异回合直接丢弃”和“冷启动仅比较 limit:1 当前 raw”旧口径）**：① 入口仅淘汰内存明确见过且严格更旧的回合（`seenSeq!==undefined && (openConflictOlder || strictlyOlder)`）；未见过的 turnId 不提前丢弃、不提前分配序号，读 timeline 后若为最新整轮立即按双丢 hook 的新回合正常处理，成功提交才登记新序号/推进 committed/清旧 open。② 仅对未见过的冷启动歧义终局，以最新 `openTurnId` 或持久 `lastTurn` 为锚点按需一次 `limit:10,wholeTurns:true` 宽页核查：明确 event 早于 anchor、或 anchor 仍最新且 canceled 完全缺席 → 拒收零写入；明确晚于或异常无法证明 → 放行；在线已 before 的 C 由内存序直接豁免。R57 在途续跑时保留 synthetic manual-stop 作废旧授权的例外。③ 测试替身按真实 tail/wholeTurns 分页。REQ-17 其余展示/恢复规则、R88 F-01～F-04、CHO 零改均不变；发布前开发期版本 `0.5.7`，上述整改统一随 `v0.5.8` 发布。
> **2026-12-25 R89-R2 联合审查整改（优先于下文 R89 首轮实现细节中与真实 SDK 载荷/迟到终局/dispose 相关的旧口径）**：① 影子订阅直接消费真实 `{agentId,event}` payload（不是外层 `agent_stream` 包装）；`error` 自动 release 后清句柄并允许下次边界重订，ready 拒绝同理。② 迟到旧终局双保险：内存单调回合序（before 分配、after 入口比对 open/latestOpened/latestCommitted，覆盖新回合正在打开与已完成两态）+ 事务内持久 `lastTurn` 对有序 timeline 整轮的冷启动比较；明确陈旧直接丢弃，不写 `user_stopped`、不覆写新回合事实/续跑意图。③ `finishedTurnIds`/`openTurnId` 仅在明确陈旧、真正 `tx.write` 成功或非 recovered 同终态幂等时收口；瞬时异常后可同 turnId 重投恢复，recovered 被 R57-F1 硬闸早退不封杀后续实时权威。④ `dispose()` 等待已进入的 lifecycle lane settle；写盘前与 post 入口检查 disposed，关闭后零 metadata 写入/零 post 发送。R88 F-01～F-04、CHO 零改、版本 `0.5.7` 不变。
> **2026-12-24 R89 目标中止规则重设计（优先于下文所有“canceled 一律 user_stopped”旧口径；设计稿 `artifacts/self-check-204/r89-goal-cancel-fix/design-r89.md`）**：① `canceled` 不再等同用户停止。SW 用宿主公开事实区分 `SWITCH`（切号守卫忙，沿用 R56）／`REPLACED`（CHO `promote("interrupt")`、用户 interrupt 等受控替换：旧回合 wire `turn_canceled.nextTurnPending=true` 或同回合 fresh `running/nextTurnPending` 或后继新 turnId 已出现）／`TERMINAL_CANDIDATE`（无替代证据的终止性取消）。② `lastTurn` 新增可选 `interruptedByReplacement`（不升 version、不改旧字段语义）；`REPLACED` 仅记 canceled+R，**绝不写 `user_stopped`/任何阻碍、绝不撤回被提升/托管/守卫队列、绝不清 `requirementWake`**，保留 `continuationCount/noProgressCount/continuedTurnIds/recentContinuations/failureStreak`；后继回合正常完成即按既有规则续跑。③ 只有 `TERMINAL_CANDIDATE` 且 guard idle 且非 `paused` 才锁存 `obstruction.reason="user_stopped"`、立即作废执行事实（含 R88 `clearRequirementWake:true`）并撤回本插件托管的 goal-continue/goal-relay/goal-requirement-wake；`paused` 下 canceled 仅记诊断 `lastTurn`；`reconcileNow` 回落与 `fingerprintOf` 同步排除 R。④ **`externalPlugin completed` 绝不清 `user_stopped` 的护栏不变**：用户真 Stop 后 3 秒外部通知合法唤起并 completed，目标仍停、零 SW 发送；仅真实用户新消息、点「继续」或真实用户回合明确继续可解。⑤ 展示：`decide` 在 `obstruction.reason="user_stopped"` 且实时 `running` 或 `nextTurnPending` 时返回 `state:"stopped"`、`reason:"user_stopped"`，文案「已停 · 上一回合被中止（会话运行中，目标保持停止）」（空闲稳态仍原短句）；其它受阻/已停原因的 `conversing`（未运行·原因）规则不变。⑥ R57-F1 recovered 硬闸、R57-ST-6 真 Stop 撤回、R37/R56 切号、paused/no_progress 保持；生命周期钩子短临界区串行不包 post reconcile，不削弱 R57-R1 抢占；影子订阅异常/缺失降级 fresh+timeline 回退，dispose/evict 释放。历史已误停文档与“真 Stop 后被外部通知完成”不可区分，升级不自动解锁。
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
  - `tests/goal/reconcile.test.ts` :: `R57第三轮 reconcile sendGoal 连接失败：保留含完整正文的待发记录、零耗次；2秒后用同一份记录重发成功`
  - `tests/goal/reconcile.test.ts` :: `R57第三轮 确认窗口内无权威回合结果：不冒充 relay_missed 自动重试，转状态未知、点继续；原编号不重发`
  - `tests/goal/reconcile.test.ts` :: `reconcile 会话 error/closed（147-S 契约更新为150）：实时状态绝不落盘成阻碍，error 无资格现场显示受阻，closed 同 idle`
  - `tests/goal/reconcile.test.ts` :: `reconcile 真实用户回合正常结束：清除受阻与计数，重新满足三条件后续跑`
  - `tests/goal/live-runtime.test.ts` :: `live store 降级：paseo 缺省或 list 失败时 get 返回 null`
  - `tests/goal/live-runtime.test.ts` :: `返工1 §2：值变化通知订阅者`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 已停/受阻：展示真实原因与恢复提示 + 继续按钮，点击经 RPC resume（REQ-17 / 派单 143-B）`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel 恢复失败：脱敏错误展示不吞异常`
  - `tests/ui-structure/goal.structure.test.tsx` :: `切会话不残留：胶囊与面板严格绑定当前 agentId`
  - `tests/ui-structure/goal.structure.test.tsx` :: `返工1 §1（143-B/R57第三轮）：旧 loop.resuming 续跑确认窗口到期自动重渲染，从紧凑「续跑中」转为状态未知·点继续（不再冒充 relay_missed 自动重试）`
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
  - `tests/goal/pause-race.test.ts` :: `R1-B: sendGoal 期间 pause 成功返回后零 confirm 定时器且不泄漏确认状态`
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
  - `tests/goal/state-machine.test.ts` :: `派单143-B 错误分类（R57改）：网络/Provider报错/进程退出/额度均落事实并等待重试；error 无资格仅现场只读受阻；不可恢复直接停（发送失败由R57第三轮持久待发协议另行测试）`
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
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-1: model not found / unknown model / model does not exist 归为 unrecoverable 且零重试计划`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-2: 纯函数 nextWakeAt 覆盖 6 类唤醒来源、最早优先、未来起点收敛与静默态返回 null`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-3: reconcile 遇短暂宿主错误自动按退避重排、不丢唤醒且全程至多 1 个定时器`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-4: queue.withdraw 成功后完整回滚意图、计数、recentContinuations、continuedTurnIds 与 lastContinuedTurnId（兼容真实 0.22.3 队列项 id 字段）`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-5: 归档/删除/完成/取消/dispose 完整淘汰会话记录与定时器；在途发送期间保留 gen 至结束再淘汰`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-6: 停止目标后不再新受理旧正文——运行中停止转 user_stopped 零后续发送；挂起队列残留在本插件消息被真实用户回合解除前撤回`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-ST-7: 等待重试期间插件重启保持原计划编号/时间/首次失败时间；到点恰好续一次；重启期间已到期恢复后执行一次`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-F1-1: 插件离线期间自动回合被用户取消（idle+finished 但无权威成功终局）→ startupScan 零发送、不落 completed/recovered`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-F1-2: 插件离线期间真实用户回合被取消 → 重启零发送、保持停止、不清空阻碍`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-F1-3: recovered 补判遇已落盘 user_stopped/同 turnId 终态 → 绝不覆盖 lastTurn/不增 noProgress/不清阻碍`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-S1-1: withdrawQueuedPluginMessages 只撤 goal-continue/goal-relay，绝不撤 session-workbench:choices:*`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-S1-2: update 编辑目标作废旧意图后主动撤回挂起队列的续跑消息`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-S1-3: applySwitchFact 切模型作废旧意图后主动撤回挂起队列的续跑消息`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-OPTA-A: 离线窗口半截非空 assistant_message＋idle＋finished → 零续跑、零 recovered:true、零 noProgressCount 自增`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-OPTA-B: 离线窗口末尾 completed tool_call＋idle＋finished → 零续跑、零 recovered:true`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-OPTA-C: 在线已落盘 lastTurn.completed（未续跑完）经重启 startupScan → 确定性恰好续跑一次`
  - `tests/goal/r57-single-timer.test.ts` :: `R57-OPTA-D: 在线已落盘有效 retryPlan 经重启 startupScan → 保持原 id/at/firstFailureAt 到点续跑一次`
  - `tests/goal/runtime.test.ts` :: `decide 6 对话中：目标受阻或已停时真实会话在跑 → 未运行 · 原因，不因对话变绿；R89 user_stopped 锁存例外地如实报已停+会话运行中`
  - `tests/goal/runtime.test.ts` :: `R89 decide：interruptedByReplacement 的 canceled 回合不作为可续跑结果，空闲保守 unknown、不冒充已停；真实结果/显式继续仍可用`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C01 CHO promote 受控插队：旧回合 canceled→interruptedByReplacement，不写 user_stopped、不撤被提升/托管队列，新回合完成后续跑一次`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C02 迟到钩子与无标记回退：标记 true 即使已 idle 仍判替换；无标记用 fresh running/pending 或用已观察回合的后继 timeline`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C03 连续受控插队：每次仅记 replacement 回合事实，不累积锁存；最终 completed 只续跑一次`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C04 用户 interrupt 紧急消息打断旧回合：旧 canceled 仅判替换，不误停；真实用户新回合完成后续跑一次`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C05/C06/C09 真 Stop 稳态锁定；3 秒后外部通知唤醒+completed 不清锁存且展示诚实；仅真实用户新消息恢复`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C10 停止后点「继续」：显式恢复清锁存，外部回合运行中不打断，结束后恰续跑一次`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C11 切号期间 canceled 仍归 SWITCH 而非 replacement/user_stopped，不撤队列`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C12 paused 下 canceled 仅记诊断 lastTurn，不额外写 user_stopped，保持 paused 零发送`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C13 no_progress 等其他停止原因仍走 conversing（未运行·原因），不被本次特殊分支泛化`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C14 R57-F1：recovered completed 不覆盖 user_stopped/canceled，也不覆盖 replacement canceled 事实`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C15 R88 衔接：真 Stop 清 pending/reminded 并撤 guard；replacement 不清 requirementWake、不撤 guard/队列`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C16/C17 重启持久性：真 Stop 锁存重启后仍停且外部 running 不解；replacement R 重启 idle 得 unknown、不回落写 user_stopped`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-C18/C19 并发/乱序与重复：旧 A.canceled 与真实用户 U.before 同拍到达按序提交；旧/重复终局不覆盖新回合、不重复计数`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89 影子订阅随 dispose 释放，无泄漏句柄`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-01a 真实 SDK {agentId,event}：marker true 即使处理时快照已 idle 仍严格判 REPLACED；错投 agentId 被忽略`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-01b 真实 SDK {agentId,event}：nextTurnPending 缺省即 marker false，严格压过 running 回退→写 user_stopped`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-01c / S-N01 ready 拒绝与运行期 error 后：释放失效句柄，下次合法边界重新订阅并恢复真实标记`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-02a 真乱序旧 A 迟到（B 正打开）：marker true/false/无 marker 均丢弃，不写 user_stopped、不动 openTurnId=B`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-02b 真乱序旧 A 迟到（B 已 before+completed 且已触发续跑意图）：marker true/false/无 marker 均丢弃，B 事实与意图原样`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-02c 冷启动/重启无内存序：持久 lastTurn=B 且 timeline 中 B 严格晚于首次迟到的 A → 事务内拒收旧 A 不写盘`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-03a 首次 completed 的 timeline 瞬时异常：不提前占 finished/不丢 openTurnId，故障恢复后同 turnId 重投正常落盘并续跑一次`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 N-03b recovered 被 R57-F1 硬闸早退：不占 finished，随后同 turnId 实时权威仍按原语义落盘`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R2 S-N02 dispose 等待进行中的 lifecycle lane：tx.write 前收口，关闭后绝不写 metadata/发送/清理其它会话`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R3 R2-F2 双丢 hook：A.before 后 A.after 丢失、B.before 也丢失，仅 B.after(completed) 到达仍按新回合落盘并正常续跑`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R3 R2-F1a 冷启动真实 limit:1/wholeTurns 尾页只含 B：旧 A 在更宽尾页中早于 B，含续跑意图在位也必须零写入拒收`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R3 R2-F1b 冷启动后同进程已先打开新 B，旧 A 首次迟到：以 openTurnId=B 为锚点宽页证实 A 更旧，保留 open=B 零写盘`
  - `tests/goal/r89-cancel-attribution.test.ts` :: `R89-R3 R2-F1c 已通过 before 见过的新回合 C（seenSeq=2 > committed）遇到 timeline 尾页延迟仍停 B：不误判冷启动陈旧，正常 completed 落盘并续跑`
  - `tests/goal/requirement-wake-engine.test.ts` :: `R89 守卫衔接：受控插队 replacement 取代旧回合（nextTurnPending=true）只记 R，不清 requirementWake、不撤 guard、不写 user_stopped`
  - `tests/ui-structure/goal.structure.test.tsx` :: `R89 已停锁存遇外部通知短时运行：胶囊仍「已停」不谎称运行中/未运行，面板如实写会话运行中而目标保持停止`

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
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPill 胶囊（R57/R78）：可见文案状态词优先，title 仅保留极简短标题；AI 来源只留服务端留痕，未经 title 泄露（REQ-18）`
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

### REQ-22：需求清单子系统根治改造——精简回显、完成判据、旧提醒收敛与目标联动（派单 77 / R24；派单 169 / R66 修订提醒与索引）
- 状态：`active`
- 来源：用户原始指令（2026-12-20 用户批准，`paseo-island/dispatch-77-sw-requirements-overhaul.md` §1/§3；根因为 goal-zero 战役实测：requirement_upsert 全量 detail 回吐在长会话被截断落盘、切模型/重开后清单黑盒、提示词诱导叠罗汉、目标续跑不带未闭索引、session_goal_complete 不核查 openIds）
- 原始需求：需求清单在长会话中始终可见、可关单、不膨胀：工具回显默认精简（不再回吐全文 detail），每条需求有一句话 doneWhen 完成判据，系统对陈旧/膨胀/缺判据条目给出确定性提醒；每次打开会话 AI 都能看到未关闭需求的精简索引；目标续跑附带同一索引，标记目标完成前默认核查未关闭需求；面板展开态让用户看到「做到哪一步即关单」。（派单 169 R66 修订：用户实际使用时 14 项返回 17 条多为“已停滞 N 轮/持续膨胀”的噪声提醒，停滞轮数把子会话回报触发的回合也计入、数字大但无意义；故取消按轮数停滞提醒与膨胀提醒，只保留可执行的最多 3 条：顺序不合理、依赖已解除可以开工、doneWhen 缺失。未关闭索引与目标续跑继续透传同一精简索引，但改为剩余工作量新排序、每项一行编号/标题/大小/还差什么/等谁，不再输出 doneWhen/latestNote/依据/停滞数；doneWhen 仍保留完整数据供面板展开。目标续跑逻辑与 choices 零改动。派单 176 R71 面板再精简：需求卡片不向用户展示大中小和还差什么，折叠列表只列 [状态图标 + 标题]；批次/已并入历史标签与等待依据只在展开详情按需出现；排序、索引与工具 schema 零改动。）
- 验收场景与真实宿主契约：
  1. requirement_upsert/requirement_list 默认回显精简 items（严格不含 detail；R66 起 upsert 只回本次实际改动的既有/新增/自动解除等待者条目）且始终附带最多 3 条可执行 nudges；list 经 includeDetail:true 取全文、ids（≤50）精确拉取；upsert 的 doneWhen 传空串/纯空白视为清空，staleTurns 禁止入参，被触碰条目停滞计数归零（仅兼容数据维护，不再展示或提醒）。
  2. agent.open.before 对交互根会话在确有未关闭需求且 appendSystemPrompt !== false 时，于需求规范之后追加 <session-requirements-open> 精简索引（默认 ≤12 条，超出附其余 N 条指引；R66 起按剩余工作量新排序，每项一行含编号/标题/大小/还差/等谁，不含 doneWhen/latestNote/依据/停滞数）；metadata 损坏/读取异常按脱敏 warning 静默降级，绝不阻塞会话打开；本次 tools 被禁用时仅注入只读索引（allowToolHints:false），不引导调用被禁工具；无未闭需求不注入。
  3. agent.turn.after 与目标引擎共用同一按 agentId 串行事务管理器：in_progress 条目 staleTurns 静默 +1（封顶 999，不改 revision/条目与文档 updatedAt）；无 in_progress 或全部已达上限零写入、无关会话零 RPC、已归档不累计；失败非致命脱敏警告，绝不向任何会话发消息。（R66：该计数仅旧数据兼容，不再进入提醒、工具回显或注入索引；不改目标续跑触发逻辑。）
  4. 目标回合续跑消息附带精简未闭需求索引并引导每轮自检关单（插件文案零裸斜杠 goal，索引为用户数据透传）；session_goal_complete 有未关需求默认 fail-closed 拒绝（零写入、目标保持生效、返回 id/status/title/doneWhen 精简列表与放行通道指引），allowOpenRequirements:true 且 openRequirementsReason 非空才放行（返回留痕摘要）；面板手动完成与 session_goal_cancel 畅通无阻；未接入需求回调的独立引擎行为与旧版一致。
  5. 共享契约 version 1 不变：doneWhen/staleTurns 均为可选字段，旧 metadata 100% 无损兼容；客户端展开态有 doneWhen 时在 latestNote 上方渲染「完成标准：」行；R66 曾在折叠态新增大小徽标/还差/等待 Rx，**派单 176（R71）起最终口径：折叠列表只列 [状态图标 + 标题]，大小徽标、「还差：…」「等待 Rx」「批次：…」「已并入 Rx」均不进列表，历史标签与等待依据只在展开详情按需显示（见 REQ-07、REQ-27、REQ-30）**；`size`/`remaining`/`blockedBy`/`batch`/`mergedInto` 数据与共享索引格式不变，未知字段经 schema passthrough 保留不丢。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r24-brief-nudges.test.ts` :: `doneWhen 与 staleTurns 为可选字段：旧条目（无新字段）100% 无损兼容`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `requirementBriefItemSchema 严格不含 detail（也不含 createdAt/staleTurns），R66 新字段可选且边界一致`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `默认上限 12 条：超出附一行其余 N 条指引；maxItems 可定制`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `工具入参禁止 staleTurns；doneWhen 超 300 拒收（schema 严格）`
  - `tests/requirements/r24-hooks.test.ts` :: `有未关闭需求：规范提示词之后追加 <session-requirements-open> 索引（派单169 R66：含编号/标题/大小/还差/等谁，不含 doneWhen 与停滞数）`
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
  - `tests/goal/r56-switch-continuation.test.ts` :: `R56 切换解除故障类受阻（额度/网络/Provider报错/未送达）：空闲后接力一次并计数（发送失败已由R57第三轮持久待发协议接管，不再冒充受阻）`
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

### REQ-25：宿主托管安装的清单与编译门禁忠实契约（派单 154-B R53，v0.3.1 必修）

> **2026-12-23 上线事故与改定（依据主控 `artifacts/upgrade-0223/sw030-home-pc.log`、真实 Paseo 0.22.3 安装源码与主控横扫结论）**：v0.3.0 首次新增运行时 `dependencies.@getpaseo/client`（`server/goal/wake-bootstrap.ts` 导入 `@getpaseo/client/node/lean`），但 `paseo-plugin.json` 没有 `build`；真实宿主只在清单声明 `build` 时按 argv 逐条执行安装，故家-pc 更新编译报 `Could not resolve "@getpaseo/client/node/lean"` 并继续运行 v0.2.1。原 `check-host-compile.mjs --managed-install` 不读清单、永远硬编码 `npm ci --omit=dev`，把缺清单安装步骤的真漏洞洗绿；同一托管安装漏洞也导致账号插件 v0.8.2 在笔记本安装失败（清单 `["node","scripts/embed-runtime.mjs"]` 在宿主运行时不可用）。用户要求连门禁一起根治，V0.3.1 patch 仅补 `[["npm","ci","--omit=dev"]]` 及新母版同步，不回退状态机行为。
- 状态：`active`
- 来源：主控 2026-12-23 上线结果与派单补充（用户原始要求：托管安装严格模拟 0.22.3 宿主清单 build，母版与其自测先红后绿，真实隔离宿主 git 安装旧版后真实 `paseo plugin update` 升级并验证旧目标迁移，Node 20.19.0 复跑依赖安装）。
- 原始需求：用户要求工作台能通过 Paseo 宿主正常安装/更新并启动；不得再让缺清单 `build` 或仓库内脚本被 `--managed-install` 假安装带绿。修复清单安装步骤、同步 host-faithful 门禁母版及自测，真实隔离升级成功后才 patch 发版 v0.3.1。
- 验收场景与真实宿主契约：
  1. **宿主源码核实**：Paseo 0.22.3 安装的 `@getpaseo/server/dist/server/server/plugins/manifest.js` 以 argv 非空字符串数组校验可选 `build`；`preparation-build.js runPluginBuild` 对每条形如 `["npm","ci","--omit=dev"]` 的 argv 用干净安装目录为 cwd 逐条执行，无 build 直接返回；`runtime/build` 安装与更新调用链均如此。插件运行时 `dependencies` 不被宿主自动安装，只能由清单 build 自装（或随包携带）。
  2. **清单**：本仓 `paseo-plugin.json.build` 精确 `[["npm","ci","--omit=dev"]]`，运行时 `dependencies.@getpaseo/client` 精确 0.22.3；`requirements.paseo` 保持 `>=0.22.2`。宿主通过 Git 更新到 v0.3.1 时必须自动安装 runtime client并真实编译/running；用户无需删除重装、不丢目标/需求/批注。
  3. **母版门禁（唯一来源 `paseo-plugins-repos/scripts/templates/check-host-compile.mjs`，仅同步本仓 `scripts/check-host-compile.mjs`，其余仓由主控另排）**：静态规则在正常与 managed 两种模式、任何临时复制/安装/编译前生效——有运行时 `dependencies` 却没有任何 npm `ci/install/i` 依赖安装步骤（排除 dry-run/package-lock-only 等非安装选项）→ FAIL；build 命令执行仓库内脚本（脚本解释器指向仓内文件/脚本路径、包管理器 run/exec/test 等脚本运行器、仓内可执行文件或脚本路径）→ FAIL。`--managed-install` 先复制到仓库外全新临时树（排除全部 node_modules/.git），断言副本无 node_modules 且不在原仓库/原仓库 node_modules 解析路径内、移除 `NODE_PATH`，再**逐条原样**执行清单 build argv（不添任何硬编码 npm 参数、不自行补装）；无 build 时零依赖安装；随后用该副本跑真实 0.22.3 宿主编译并核对 runtime @getpaseo/* 已安装且版本精确。失败保留真实命令/状态/输出并 exit≠0；临时树 finally 清理。
  4. **先红后绿证据**：新母版自测 `paseo-plugins-repos/scripts/check-host-compile-selftest.mjs` 在旧母版上 **0/4**（v0.3.0 真实清单未静态拒绝且误执行硬编码安装；v0.8.2 真实清单未拒绝仓内 `scripts/embed-runtime.mjs`；reporter真实清单通过但日志没有逐字执行 `--ignore-scripts`；无依赖 cross-host-orchestrator 被强行 npm ci）→ 新母版 **4/4**绿；新母版直接跑未修的真实 v0.3.0 工作树 normal/managed 均 exit1 指向缺安装步骤，真实 v0.8.2 归档快照 exit1 指向仓内脚本。修后本仓真实 managed-install Node24与免安装 Node20.19.0/npm10.8.2（专用可写 TEMP）均按清单 `npm ci --omit=dev` 成功安装 runtime client 并真实编译 PASS。
  5. **真实升级 E2E**：独立 PASEO_HOME 的真实 Paseo 0.22.3 隔离宿主，从本地 Git 源安装线上 v0.2.1，再用真实 `paseo plugin update` 升级到待发 v0.3.1 提交，确认安装成功、插件 running、旧目标文档迁移正确且原插件进程/数据无损；全程不碰真实主机/生产 daemon。
- 验证级别：`auto` + 隔离真实宿主 E2E（证据 `fix-154/report-154-b.md` 第五阶段、`fix-154/evidence-c`，不入 Git）。
- 自动化验证：
  - `tests/shared/host-install-manifest.test.ts` :: `派单154-B R53 宿主安装契约：运行时依赖 @getpaseo/client 必须由清单 build 的 npm ci --omit=dev 安装，且仓库携带 host-faithful managed-install 母版`
  - 母版自测（不在仓内绑定，维护目录运行）：`paseo-plugins-repos/scripts/check-host-compile-selftest.mjs` 4条历史/对照组用例；证据 `fix-154/evidence-c/host-compile-selftest-{red1,green1}.log`。

### REQ-26：会话交互式多选卡片（通道 A，R48 + R62，独立发版 v0.3.2）
- 状态：`active`
- 来源：用户原话（2026-12-22）：「在会话让我确认的时候，应该用多选卡片的形式，然后让我多选之后点击发送就可以了，不要一下子给我很多文字，然后让我回复 123456 这种的，这样子用户体验特别差。」+ 派单 155/161（含 16:50 追加修正）+ 派单 167（脱离续跑重构、不带 `waiting-user`，基于 `0bf1914` 单独发版 v0.3.2）。
- 原始需求：当会话需要用户从 ≥2 个离散条目中挑选或确认（如日报筛选发送、待办勾选、文件列表确认）时，AI 调用工具弹出交互式多选卡片（支持分组、默认勾选、说明、多个自定义动作按钮如「发送所选 / 今天不发」），用户勾选后一键发送，不再用大段编号文字让用户手打 `123456` 回复。Antigravity、DSH（`dsh-managed`）与定时任务创建的顶层会话均可用；桌面与手机严格按宿主 `layout.compact` 区分提供紧凑美观的交互体验；提交后跨设备/刷新保持已提交摘要，双端并发首写获胜，发送失败保留已选并可重试（不重复发消息），过期/归档明确提示不可提交。
- 验收场景与真实宿主契约：
  1. 工具 `request_user_choices` 经 `agent.open.before` 附着，开放范围与 requirement/goal 同过滤（`shouldInjectChoiceTools`：交互根会话、非 background、非 history、无 `paseo.parent-agent-id` 父标签），尊重 `capabilities.tools/disabledTools/appendSystemPrompt`。0.22.3 宿主源码核实：Antigravity 与 DSH（`dsh-managed`）均经 HTTP MCP 暴露，定时任务顶层会话以 `purpose:"interactive"` 创建且无父标签同样注入；工具立即返回不触发原生 permission 请求，天然兼容定时任务。
  2. 时间线匹配双形态：Antigravity `item.mcp.server==="paseo" && item.mcp.tool===CHOICES_TOOL`；DSH `name` 为 `mcp__paseo__<tool>`/`mcp_paseo_<tool>`/`paseo.<tool>`。`matchChoiceToolCall` 校验 `detail.input` 可被 `choiceCardInputSchema` 解析后才渲染；以 `choiceInputKey` 指纹（服务端/客户端同算）定位 `agent.metadata["session-workbench-choices"]` 权威卡片，不依赖 tool_call output。
  3. 提交态经 `useAgent` 响应式读 `agent.metadata["session-workbench-choices"]`（不烘焙进 transform 缓存）；写入与目标/需求共享按 agentId 串行的 `MetadataTransactionManager`（`createChoiceHandlers` 仅在自建 tx 时销毁 tx，绝不提前销毁共享 tx）；回传经 `agents.ref(agentId).send(text,{messageId,activeTurnBehavior:"steer"})`，确定性 messageId `session-workbench:choices:<agentId>:<cardId>`；归档 `agent.archive.after` 无本模块键零 RPC 跳过，有卡片时标 `archivedAt` 拒绝提交。本版不注册也不依赖 `waiting-user`。
  4. 状态机（派单 161 紧凑简洁设计 + 16:50 追加修正，桌面/手机严格按宿主传入的 `layout.compact` 区分，不靠窗口宽度自判）：awaiting 头部合并为一行（左标题 14/600 最多两行、去掉装饰图标；右灰色「已选 X/Y」，>5 条加无底色文字按钮「全选/清空」，手机热区 ≥40）；有 hint 时紧跟标题间距 2；条目行单行桌面 32 / 手机 40、行距 0、水平内边距 8、圆角 6、16px 实心主题勾/灰色描边勾选框与首行居中对齐、已选不铺灰底（仅桌面悬停/键盘聚焦浅底/焦点框）；多行条目（带说明或换行标题）上下内边距统一为手机 8 / 桌面 6，相邻条目视觉间隔差 ≤4px；长标题自然换行不截断；分组组名 12 灰色、组前 8（首组 0）组后 2；底部按钮桌面 30 / 手机 40、主实心/次描边或无底色/危险用危险色文字、零勾选禁用主按钮并将原因写入无障碍提示（删除“请至少勾选一项后再提交”文本行，勾选前后卡片高度不跳变），服务端同样拒绝零勾选；提交中按钮显示「发送中…」且宽度不跳变、防重复点击；RPC 失败经 `formatDisplayError` 展示中文脱敏错误且零路径泄漏；submitted 收成摘要（头部右侧「已提交」，次行「动作 · N 项 · HH:mm」，所选条目最多 3 行超出「展开全部」，无旧标签/提示；零选纯动作仅显示动作名与时间）；expired/archived 仅标题+右侧状态+一行说明不列条目；send_failed 保留已选摘要 + 红色短句「发送失败」+「重试」（messageId 不变，服务端写脱敏按卡节流 warning）。回传消息固定围栏 `<session-workbench-choices submitted>` + 单行 JSON（cardId/action/selectedIds/submittedAt/messageId）+ 指引。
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
  - `tests/choices/service.test.ts` :: `submit: 首写获胜，回传消息含确定性 messageId 与 queue`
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

### REQ-27：需求清单按剩余工作量最小优先、依赖须有代码依据、被等需求关闭后自动解除、一次只提示下一个该关闭哪项（派单 169 / R66）
- 状态：`active`
- 来源：用户原始诉求与派单 `artifacts/self-check-133/dispatch-169-requirement-order.md`（2026-12-23，方案已定的实现与测试；根因：保证质量前提下用满有效性能、最快做完，未完成需求尽量少，不能因先做大需求让小需求迟迟不开始）。原仓基线 `origin/dev 0bf1914`（v0.3.1）；工作克隆 `C:\ai-work\req-order\session-workbench`，分支 `feat/requirement-order`。
- 原始需求：主控实际使用中 `requirement_upsert` 改一项回吐全部未完成条目与大量“已停滞 N 轮/持续膨胀”提醒、无大小/剩余步骤/依赖看不出先后。用户要求：① 每项新增可选字段 `size`（small/medium/large，表示剩余工作量，可随进展改小或改大）、`remaining`（还差什么，一句话 ≤120 字）、`blockedBy`（[{id,evidence}]，在等谁及依据，evidence 必填 ≤200 字，写具体代码位置、接口或“改同一处代码：<文件>”）、`userPriority`（布尔，仅用户明确要求优先时设置，须带 `userPriorityReason` 用户原话要点）；旧数据无这些字段照常读取、不强制迁移、未知字段不丢、不改已有字段含义。② 程序校验：缺 evidence 拒绝；引用不存在/已关闭/自身拒绝；循环等待拒绝（批量按整批结果判断）；保持整批校验、一次落盘。③ 排序为唯一纯函数，提示词注入、工具返回、面板共用：可推进在前，被阻塞与等用户在后；可推进按 用户指定优先→剩余工作量小到大（未填按 medium）→已开始的先于未开始→编号。④ 被等需求 done/cancelled 后自动移除对应 blockedBy 并在历史里记一条，全部解除恢复可推进但不擅自改 status。⑤ 把较大需求标为 in_progress 时若有可推进、更小、尚未开始的需求，允许保存但提醒列出编号、要求立即并行开始或写明原因（原因写 changeNote，不新增字段），不设同时进行数量上限。⑥ 返回 `next:{id,title,remaining}`：取排序第一的已开始项，没有则取排序第一的可推进项。⑦ 返回与提醒精简：upsert 只回本次改动条目、summary、openIds、next、必要提醒；list 仍可取全部（默认精简）；提醒最多 3 条，只保留可执行的顺序不合理、依赖已解除可以开工、doneWhen 缺失，取消按轮数停滞与膨胀提醒（staleTurns 仅兼容读取、停止展示）；核实 openIds/staleTurns 其他使用方兼容不破坏。⑧ 提示词新增立项拆分到能单独上线验收、doneWhen 写具体版本不写会变化的“最新版”、标大小与剩余步骤、依赖须先查代码、status 如实（没动手就是 pending）、收到更小新需求立即并行开始不叠在大需求分支、大需求先定设计再拆分、同一插件并行开发逐个发版、汇报写明还剩几项/刚关闭哪项/下一个关闭哪项；删除被取代旧句，规范总长度不增加。⑨ 未关闭索引块按新排序逐项一行：编号、标题、大小、还差什么、等谁；不再输出冗长 doneWhen 与停滞数，面板仍可见 doneWhen。⑩ 面板按同一排序显示，每项显示大小、还差什么，被阻塞显示“等待 Rx”，展开可见依据；只读不拖动，沿用宿主原生样式，桌面与 390 宽不溢出、不增多余留白。⑪ 不改 goal 续跑逻辑与 choices；不合 dev、不发版、不升级主机插件、不重启正式 Paseo、不强推、不用 --skip-checks/--force；不删除文件，临时产物列真实路径/数量/大小。

> **2026-12-24 派单 176（R71）面板展示最终口径（取代上文 ⑩、2026-12-23 R69 注与验收 9/10 的旧展示描述；排序算法、返回结构、工具 schema、共享索引与提示词一律不变，见 REQ-30）**：用户明确纠偏需求卡片中不要向用户展示大中小和还差什么，列表只需简洁列出有哪些需求。折叠态每一行只渲染 [状态图标 + 标题]，标题列唯一子节点为标题 `<Text>`；不再渲染 `sizeLabel`（小/中/大徽标）、`remainingText`（「还差：…」）、`blockedLabel`（「等待 Rx」）、`batchLabel`（「批次：…」）、`mergedLabel`（「已并入 Rx」），`hasMeta` 元信息整块删除；已关闭项保留灰化删除线标题，未完成/已结束分隔线保留。展开态按需保留原要求（仅已并入项）、已并入 Rx / 批次：xxx（如有，历史标签只在此展开详情供核对）、等待 Rx 的依据 evidence（仅开放阻塞）、完成标准 doneWhen（如有）、最新备注与未完成项「标记完成 / 取消需求」按钮；展开态同样不显示大小徽标或「还差：…」。`size`、`remaining`、`blockedBy`、`batch`、`mergedInto` 仍完整保留在数据结构、`shared/requirements.ts` 的 `requirementSizeOf`/`sortRequirements`、`requirement_upsert`/`requirement_list` 工具契约与系统提示词中，仅供 AI 内部排序调度；排序顺序不变（显式 small→medium→large、未设旧数据默认 medium、被阻塞/等用户在中间后段、已关闭 done→cancelled→已并入沉底）。

- 验收场景与真实宿主契约：
  1. 共享契约 `shared/contracts.ts`：`requirementSizeSchema` small/medium/large、`requirementBlockedBySchema{id,evidence}`（evidence 非空 ≤200）、条目可选 `size/remaining≤120/blockedBy/userPriority/userPriorityReason≤300`；`requirementItemSchema` 与 `requirementSessionSchema` 使用 `.passthrough()` 保留未知字段；`requirementBriefItemSchema` 不含 detail/createdAt/staleTurns，只输出约定字段。旧文档无新字段照常解析；完整条目仍读取 staleTurns 供兼容。
  2. `shared/requirements.ts` 唯一排序 `sortRequirements`：`isAdvanceableRequirement` = pending/in_progress 且无可推进中的阻塞依赖；分组 rank（可推进 0，被阻塞/等用户 1，closed done→cancelled 沉底），组内 userPriority→size(small0/medium1/large2，未填 medium)→in_progress 先于 pending→R 编号数值升序；`partitionRequirements`、`openRequirementIds`、`nextRequirement`、`formatOpenRequirementsIndex` 全部复用。`next` 取排序后第一项未关闭 in_progress，否则第一项可推进，否则 null；旧条目 remaining 回退空串。
  3. `computeRequirementNudges` 最多 3 条（默认 limit=3），顺序：顺序提醒（仅 markedInProgressIds 或 list 现状评估的 in_progress 较大项，列出可推进/更小/pending 候选编号，要求立即并行开始或 changeNote 写原因）→依赖已解除可以开工（releasedBy 或 latestNote 以 `依赖已解除：` 持久标记且当前可推进）→缺 doneWhen（in_progress 且 doneWhen 缺失/纯空白）。不再产生“已停滞/持续膨胀”旧文案；`toRequirementBriefItem` 不回显 staleTurns。
  4. `formatOpenRequirementsIndex` 按 sortRequirements 输出（默认 ≤12 条+其余 N 条指引），每项严格单行 `- R编号 | 标题(≤60…) | size(未填 medium) | 还差：remaining(未填→未填写，≤120) | 等：等待编号/等用户/无`；不输出 doneWhen、latestNote、evidence、停滞数、状态/修订号；allowToolHints:false 不引导被禁工具。`shared/goal/prompt.ts` 与目标续跑逻辑零改动，仅消费同一索引。
  5. `server/requirements/service.ts` upsert：整批两阶段校验（基础字段/evidence/长度/userPriority 须理由且理由仅随 true→整批模拟应用→显式 blockedBy 引用按整批结果校验不存在/已关闭/自身→自动解除→开放性有向图 DFS 检测循环），任一错误整批拒绝零写入、报错列出有效编号；未知 id/重复 id/title/200 上限/doneWhen 清空/等待状态流转等 R24 语义保留。新字段语义：size 可改大改小；remaining 传空串/纯空白清除、未传保留；blockedBy 传 [] 清除、未传保留、同项重复引用拒绝；userPriority:true 须最终有非空 userPriorityReason（≤300），false 清除理由并保留 false，理由不得脱离 true 单独出现；未知存储字段跨写入保留。工具入参 `.strict()` 拒收 staleTurns 与运行期未知键。
  6. 自动解除：upsert 中未显式重写 blockedBy 的等待者，其指向本批最终 done/cancelled 的引用被移除；`setStatus` 手动 done/cancelled 与 `clearClosed` 清理已关闭条目时同样清理指向已关闭的引用。等待者 `latestNote` 以 `依赖已解除：`（全解除且 pending/in_progress 写明“现在可以开工。”）或 `依赖部分解除：`（列出仍等待编号）记一条历史，revision+1、updatedAt 更新，status 绝不擅改；同批既有 changeNote 合并保留且 ≤300。全部解除且未关闭的等待者恢复可排序为可推进并出现在处理提醒；部分解除/仍被阻塞/等用户/已关闭不误报。upsert 返回本次创建、显式更新与自动解除等待者的精简条目，updatedIds 同步含自动解除者；`next`/`openIds`/items/nudges 均基于写入后终态。
  7. 提示词 `buildRequirementChecklistPrompt`：两种工具齐备总字数派单前实测 1046 → R66 初版 1022 → 并入追加一后最终 1045（仅 upsert 869→868，仅 list 273→261，均不增加），新增立项拆分/doneWhen 具体版本不写最新版/size 与 remaining 语义/依赖先查代码与 evidence/如实状态没动手就是 pending/用户优先须原话/小需求立即并行不叠大需求分支/大需求先设计再拆分/同插件并行开发逐个发版/汇报还剩几项·刚关闭哪项·下一个关闭哪项 next，以及追加一合并与编批规则（见 REQ-28）；删除陈旧与膨胀提醒旧句及被取代措辞；工具含义、裁剪边界（单工具不泄漏另一工具）、当轮关单与 waiting 硬约束保留（压缩措辞后由 r66-prompt/injection 测试按新词更新）。
  8. 返回体积：R46～R65 形态 14 项未完成（10 项在办含旧 staleTurns、4 项旧膨胀噪声），仅改 R1 时旧实现返回 7793 UTF-8 字节；追加一后最终新实现返回 1172 字节（R66 单独时 1161，追加 summary.merged 字段后 +11），下降 85.0%（≥80%），只含改动条目 R1、summary/openIds/next/3 条 doneWhen 缺失提醒；旧 17 条停滞/膨胀/缺判据噪声不再出现。实测日志见 `artifacts/self-check-133/fix-169/logs/r66-red-baseline-metrics.log` 与 `r66-return-size-green.log`。
  9. 面板（**派单 176 R71 最终精简口径**）：`client/requirements/card.tsx` 经 partitionRequirements（→sortRequirements）渲染，排序仍完全取自 shared；行框架/几何/图标/字号保持原生轨道令牌，标题仍 400 字重完整换行。折叠态每一行只剩 [状态图标 + 标题]，标题列恰好 1 个子节点即标题 `<Text>`、无元信息换行容器；即使条目显式设置 `size` 为 small/medium/large 且 `remaining` 非空，也绝不渲染小/中/大徽标或「还差：…」，也不画纯「等待 Rx」「批次：…」「已并入 Rx」；元信息整块 `hasMeta` 删除，桌面宽屏/触屏折叠行高保持原生最小 32/44。展开态仍逐条显示 `等待 Rx 的依据：evidence`（仅开放阻塞），仍显示 doneWhen、最新备注与未完成项关单按钮，按钮不嵌套；仅已并入项显示 `原要求：detail`；批次 `批次：<batch>`（accent）与 `已并入 Rx`（statusWarning）只在展开详情按需显示，已关闭/已并入项仍不显示剩余量且无关单按钮；展开态同样不出现大小徽标或「还差：…」。真实无头 Chromium 桌面 1280 与 390 宽（compact 贴边）通过真实点击/滚动/DOM 结构断言零横向溢出，证据在 `fix-176/screenshots/` 与 `fix-176/evidence/browser-green/`。
  10. 兼容与回归：r24-brief-nudges/r24-hooks/r24-linkage 中绑定旧停滞/膨胀提醒、旧索引字段与旧排序的断言按 R66 新需求更新并保留数据兼容断言（非为变绿削弱）：staleTurns 归零/封顶/静默累计数据测试全部保留，doneWhen 清空与面板展开仍保留；旧数据读取/更新不补新字段、新字段重启恢复、多会话隔离、同会话并发串行不丢字段/依赖均自动化。派单 171（R69）曾按当时口径更新面板断言；**派单 176（R71）按用户最终纠偏再次同步全部面板旧断言并新增专项正/反向断言（见 REQ-30）**：显式 small/medium/large 与非空 remaining 不再被硬校验显示，改为反向锁定折叠态与展开态均不出现小/中/大徽标及「还差：…」、折叠标题列恰好 1 个子节点即标题 `<Text>`、无元信息换行容器、行高等于原生最小 32/44；排序顺序与旧数据默认 medium、`size`/`remaining`/`blockedBy`/`batch`/`mergedInto` 数据保留、展开依据/doneWhen/最新备注/原要求/历史标签/关单按钮与按钮不嵌套全部继续正向断言，未削弱任何有效断言；共享索引/工具返回的「未填写」语义不在 UI 范围，r24/r66/r67/goal 等服务端、共享与工具契约断言全部保持原样通过；`shared/`、`server/` 零改动。派单169 派单文件与报告不进 Git。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r66-order.test.ts` :: `新字段全部可选：旧条目/旧文档无这些字段照常解析；合法边界通过`
  - `tests/requirements/r66-order.test.ts` :: `未知字段不丢：文档顶层、条目与依赖项的未来字段经解析/回显/写回仍保留，精简回显不泄漏`
  - `tests/requirements/r66-order.test.ts` :: `可推进在前，被阻塞与等用户在后；可推进按 用户指定优先→剩余工作量小到大→已开始先于未开始→编号`
  - `tests/requirements/r66-order.test.ts` :: `编号按数值升序（R2 在 R10 前）；同键稳定；被关闭需求不计为阻塞`
  - `tests/requirements/r66-order.test.ts` :: `next：取排序第一的已开始项；没有则取排序第一的可推进项；全被阻塞/等用户时为 null`
  - `tests/requirements/r66-order.test.ts` :: `openRequirementIds 按新排序输出未关闭编号；partition 与 sort 共用同一顺序`
  - `tests/requirements/r66-order.test.ts` :: `取消停滞与膨胀提醒：staleTurns 再大、detail/revision 再高也不提醒；数据仍可读取`
  - `tests/requirements/r66-order.test.ts` :: `顺序不合理：把较大需求标为 in_progress 时，列出可推进、更小、尚未开始的编号，要求立即并行或写明原因`
  - `tests/requirements/r66-order.test.ts` :: `依赖已解除可以开工：只提醒真正恢复可推进的等待者；仍有其他阻塞或等用户时不误报`
  - `tests/requirements/r66-order.test.ts` :: `doneWhen 缺失仅对 in_progress；提醒总数封顶 3 条且顺序确定`
  - `tests/requirements/r66-order.test.ts` :: `每项一行：编号、标题、大小、还差什么、等谁；按新排序；不再输出 doneWhen、停滞数、备注与依据`
  - `tests/requirements/r66-order.test.ts` :: `默认上限 12 条按新排序截断；溢出指引保留工具禁用边界`
  - `tests/requirements/r66-order.test.ts` :: `新字段保存/更新/清除语义；upsert 只返回本次改动条目，带 summary/openIds/next/必要提醒`
  - `tests/requirements/r66-order.test.ts` :: `校验：缺 evidence、超长、非法大小、userPriority 缺理由或无端理由一律整批拒绝零写入`
  - `tests/requirements/r66-order.test.ts` :: `校验：blockedBy 引用不存在/已关闭/自身拒绝；批量按整批结果判断（同批关闭后被引用也拒绝，同批重开可引用）`
  - `tests/requirements/r66-order.test.ts` :: `校验：两项、三项、同批形成的循环等待一律拒绝；无环链与解除后可推进`
  - `tests/requirements/r66-order.test.ts` :: `工具入参 schema 收录新字段并保持严格：staleTurns 仍禁传，超限/缺依据在契约层拒收`
  - `tests/requirements/r66-order.test.ts` :: `被等需求 done 后自动移除对应 blockedBy 并记历史；仍有阻塞时不误报可开工，不改 status`
  - `tests/requirements/r66-order.test.ts` :: `最后一项依赖取消后全部解除：恢复可推进、提醒可以开工、next 指向它而不是已完成/阻塞项`
  - `tests/requirements/r66-order.test.ts` :: `面板手动 set_status 关单同样自动解除：等待者移除引用、记历史、不改状态；RPC 后 list 可提示开工`
  - `tests/requirements/r66-order.test.ts` :: `等待者自身处于 waiting 或已完成时自动解除不擅自改状态；部分解除记部分历史`
  - `tests/requirements/r66-order.test.ts` :: `旧数据无新字段：读取/排序/列表照常，更新不强制迁移补字段`
  - `tests/requirements/r66-order.test.ts` :: `新字段经 upsert 写入后未知字段保留、重启（服务重建）后依赖/自动解除终态与 next 完整恢复`
  - `tests/requirements/r66-order.test.ts` :: `多会话隔离：同编号需求的字段、依赖、排序、next 与自动解除互不串扰`
  - `tests/requirements/r66-order.test.ts` :: `并发更新：同会话串行不丢字段/依赖，关闭与写入按队列顺序收敛；跨会话互不影响`
  - `tests/requirements/r66-prompt.test.ts` :: `规范总长度不增加（两种工具齐备及裁剪后均不超过派单前字数）`
  - `tests/requirements/r66-prompt.test.ts` :: `立项拆分：拆到能单独上线和验收，doneWhen 写具体版本、不写会变化的“最新版”，标大小与剩余步骤`
  - `tests/requirements/r66-prompt.test.ts` :: `依赖须先查代码：blockedBy 的 evidence 写具体代码位置/接口或同一处代码文件`
  - `tests/requirements/r66-prompt.test.ts` :: `状态如实、小需求立即并行、大需求先设计再拆分、同插件并行开发逐个发版`
  - `tests/requirements/r66-prompt.test.ts` :: `汇报口径：还剩几项、刚关闭哪项、下一个关闭哪项（next）`
  - `tests/requirements/r66-prompt.test.ts` :: `被取代的旧句已删除：不再要求陈旧/膨胀提醒，不再按轮数催办`
  - `tests/requirements/r66-prompt.test.ts` :: `工具裁剪边界保持：仅一种工具时不泄漏另一种工具名`
  - `tests/requirements/r66-return-size.test.ts` :: `只返回本次改动条目等必要字段；返回字节数较旧实现减少 80% 以上`
  - `tests/requirements/contracts.test.ts` :: `openIds 含 pending / in_progress / waiting，按新执行顺序输出（派单169 R66）`
  - `tests/requirements/contracts.test.ts` :: `open 组可推进在前（同为 medium 时已开始先于未开始），等用户在后；closed 组 done 先于 cancelled 保持稳定`
  - `tests/requirements/client.test.ts` :: `折叠态（派单169 R66；派单171 R69 修订；派单176 R71 精简）：每行恰 1 个手风琴 Pressable，只列 [状态图标 + 标题]，不画小/中/大徽标与「还差：…」也不渲染元信息 View；无备注/关单按钮/隐藏依据/可见 R 前缀`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单169 R66；派单171 R69 修订；派单176 R71 精简）：按剩余工作量排序不变，折叠与展开均不显示大小徽标/还差/等待标签，展开仍可见阻塞依据、完成标准、备注与关单按钮`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：waiting 行 Clock/statusWarning 不弱化、标题 foreground；排序 可推进已开始→可推进待办→等用户→已结束`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel：折叠态视觉 100% 保持原样——doneWhen 不改变折叠态任何节点（wide/compact）`
  - `tests/browser.mjs` :: `派单169 R66；派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——排序不变、折叠与展开均不画大小/还差/等待/批次/已并入标签，折叠行只剩标题且零溢出，展开仍见阻塞依据/关单按钮`
  - `tests/browser.mjs` :: `派单169 R66；派单176 R71 修订: 390 宽真实无头浏览器——长标题/120字剩余/多个等待/旧数据折叠只剩标题且触屏行高≥44、完整换行零溢出，展开依据仍可见无大小/还差`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `旧“陈旧在办”停滞提醒已取消：staleTurns 再大也不提醒；数据仍兼容读取`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `旧“雪球膨胀”提醒已取消：detail/revision 再高也不提醒（拆分改由立项拆分规则约束）`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `upsert 更新后 staleTurns 仍归零（仅原值非 0 时清零）；未触碰条目保持；新增不带 staleTurns；旧停滞提醒与回显已取消（R66）`
  - `tests/requirements/r24-brief-nudges.test.ts` :: `不再展示停滞轮数与备注：staleTurns/latestNote 不进未闭索引，doneWhen 仍保留在完整数据供面板展开`
  - `tests/requirements/r24-hooks.test.ts` :: `有未关闭需求：规范提示词之后追加 <session-requirements-open> 索引（派单169 R66：含编号/标题/大小/还差/等谁，不含 doneWhen 与停滞数）`
  - `tests/goal/r24-linkage.test.ts` :: `R24 续跑联动：有未闭需求时续跑消息附带 <session-requirements-open> 精简索引（零裸斜杠 goal）`
  - `tests/goal/r24-linkage.test.ts` :: `R24 统一入口：turn.after 停滞累计与目标续跑协同（同一 tx），续跑携带最新未闭索引`

### REQ-28：需求合并与编批——同插件同批开发逐个验收，同一件事合并保留原话，已并入可查可拆回（派单 169 追加一，2026-12-23 20:10）
- 状态：`active`
- 来源：用户追加规则（派单 `artifacts/self-check-133/dispatch-169-requirement-order.md` 末尾“追加一：合并与编批”，主控 2026-12-23 20:10 同步，用户已同意；与上文冲突处以追加一为准）。诉求：同一件事不要拆成多项分头做，同一插件不要改完一次隔段时间又重来；但不能因同属一个插件让小需求等大需求。基线仍为 `origin/dev 0bf1914`，同一分支 `feat/requirement-order`，中途 WIP 提交 `d1e1a90` 由主控代提交保护，不改写历史不强推。
- 原始需求：① 规则写入提示词且简短：说的是同一件事或必须一起验收→合并成一项，保留双方原话和全部要求；同一插件、改动位置相近、完成时间相近→编成一批一起开发/测试/发版，各自验收和关闭；同一插件但大小悬殊或互不相关→同时开发，先完成先发，不互相等；新需求遇同插件仍在写代码则加入当前批，已进入最后测试或发版则紧接着做下一版。② 新增可选字段 `area`（所属插件或模块短文本，比较忽略大小写和首尾空格）、`batch`（批次名短文本，同批表示同一次发版）、`mergedInto`（已并入的需求编号）；旧数据照常读取。③ 存储层为兼容旧版插件，被并入项 `status` 写 `cancelled` 并带 `mergedInto`；对外一律显示“已并入 Rx”，summary 单独计 `merged`，不计入完成也不计入取消。④ 程序负责：(a) 新增需求或首次填写 area 时返回同 area 未完成需求（编号、标题、大小、还差什么、batch，最多 5 条）供 AI 决定合并/编批/分开；没有同类不返回，不额外产生提醒、不重复刷屏。(b) 合并由 upsert 对被并入项传 `mergedInto`：目标必须存在且未关闭、不得是自身、不得成环、目标自身不得已被并入；程序把被并入项 detail、doneWhen 和历史保留为目标可查来源，不自动拼接成重复正文；目标 detail 与 doneWhen 由 AI 在同一批更新为合并后完整要求，未更新目标 detail 则拒绝。(c) 其他需求 blockedBy 指向被并入项自动改指目标；若因此指向自身则移除并记历史。(d) 被并入项不可再直接改内容；允许拆回（清空 mergedInto 恢复原状态），拆回后原内容完整。(e) 排序仍按单项剩余工作量，同批不改变排序，不让小项被大项拖后。⑤ 面板：同批显示同一批次标签；已并入的收在已关闭区显示“已并入 Rx”，可展开看原要求；桌面和 390 宽不溢出。⑥ 测试：合并保留原文与历史、目标未更新 detail 被拒、成环/自并/并入已关闭项被拒、依赖改指、拆回、同批排序不变、旧数据与旧版插件读取新数据不报错、同 area 提示不重复刷屏；真实夹具卡片样式并入多选卡片、续跑状态机并入续跑新规则；提示词总长度仍不增加；先红后绿。
- 验收场景与真实宿主契约：
  1. 共享契约：`requirementItemSchema` 新可选 `area ≤80 / batch ≤80 / mergedInto ≤32`；内部 `mergedFromStatus` 只用于拆回恢复原状态，不进 brief/工具入参/面板。`requirementSummarySchema` 新增必填 `merged ≥0`：`activeTotal = pending+inProgress+waiting+done`（不含 merged/cancelled），`total = activeTotal+cancelled+merged`；`toRequirementBriefItem` 收录 area/batch/mergedInto；`isMergedRequirement` 以非空 mergedInto 判定，`isOpenRequirement` 排除已并入，`isClosedRequirement` 含已并入。旧版插件 schema（不识别新字段）读取新存储文档成功并剥离未知字段，看到被并入项 status=cancelled 不报错；新 schema 正常读取旧数据不强制迁移。summary.merged 不计完成/取消，clearable=d done+cancelled 不含 merged；仅 merged 的会话 activeTotal=0 不算 completed，胶囊显示「需求 · 已并入 N」。
  2. 排序唯一实现 `sortRequirements`：batch/area/mergedInto 不参与比较，同批小项仍按单项剩余工作量排前；已并入项在 closed 区沉底（done → cancelled → merged）；openIds/next/索引/可执行提醒均排除已并入项。
  3. 服务 `upsert` 整批原子：新字段进入请求 schema `.strict()`（mergedInto 接受目标编号或空串/null 拆回，mergedFromStatus 拒收）；area/batch 写入 trim、空串清除，area 比较键 trim+lowercase。基本校验后整批模拟应用，再按整批最终结果校验合并图（DFS 成环报「并入关系成环」、自并报自身、目标不存在/已关闭/已并入拒绝）；目标条目必须在本批显式提供非空 detail，否则报错含目标编号与 detail 整批零写入；被并入项合并条目不得夹带改写原文/判据/历史/状态的字段。合并成功仅改 storage status=cancelled、mergedInto、mergedFromStatus=原状态、revision+1/updatedAt，detail/doneWhen/latestNote 原样保留；程序不把源正文拼进目标，目标 detail/doneWhen 完全取 AI 同批写入。被并入项后续任何直接内容/状态/area/batch/重复并入改动被拒（错误含已并入/拆回），唯一允许 `mergedInto` 清空（""/纯空白/null）拆回：恢复 mergedFromStatus（缺省 pending）、删除 mergedInto/内部位、revision+1，原文/判据/历史/尺寸/剩余量/area/batch 原样，之后可正常更新；也可再次并入并再次拆回。面板手动 set_status 对已并入项同样拒绝；clearClosed 只清 done/cancelled，保留已并入来源（不让清理按钮清除可查原文），幂等；已并入项保留自己的 blockedBy 历史不被关闭自动解除改写。
  4. 依赖改指：整批合并生效后，开放且未并入的需求的 blockedBy 条目若指向被并入项，自动把 id 改指 mergedInto 目标并原样保留 evidence；改指后指向自身则移除（含目标自己原本等待被并入源的情形）；改指后重复目标引用去重只留一条；等待者 revision+1/updatedAt 更新并在 latestNote 记 `依赖改指：…`/`依赖移除：…` 历史（与同批显式 changeNote 合并保留）；仍等开放目标故不误报依赖已解除可开工；目标之后关闭时正常走自动解除。已并入/已关闭项原记录不动。改指后最终图仍按既有循环等待规则复检。
  5. 同 area 提示：仅对本批新增条目（最终有 area）或既有条目“首次填写 area”（原 area 为空/纯空白且本次写入非空）触发；返回 `sameArea:[{id,title,size,remaining,batch}]`，size 用有效剩余量（未填 medium），remaining 旧数据回退空串，batch 未填 null；候选为最终状态同 area（忽略大小写/首尾空格）的其他未完成（pending/in_progress/waiting 且未并入）条目，按 sortRequirements 排序取前 5；无候选则响应完全不含 sameArea；不是 nudges、不占 3 条提醒上限；已填 area 后再次更新、重复提交同 area、大小写变化均不重复返回；清空 area 后再次首次填写可重新提示。
  6. 提示词：`buildRequirementChecklistPrompt` 合并/编批规则写入 upsert 分支（两工具齐备与仅 upsert 均携带，仅 list 不泄漏任何 upsert 字段词）；同一件事或须一起验收→合并成一项·保留双方原话与全部要求·传 mergedInto·同批用目标 detail+doneWhen 写全（未更新目标 detail 拒）·清空 mergedInto 可拆回原状态；同插件改动/完工时间近→同 batch 一起开发测试发版各自验收关闭；大小悬殊/无关→同时开发先完成先发；同插件写码中新需求进当前批，最后测试/发版中紧接下一版；area 标插件/模块、batch 标同次发版，新增/首填 area 看 sameArea 定合并/编批/分开。为容纳追加规则再次压缩旧句，最终总字数两工具齐备 1046→1045、仅 upsert 869→868、仅 list 273→261（均不增加）；工具入参/描述同步新字段与 summary.merged/sameArea。
  7. 面板（**派单 176 R71 最终精简口径，取代追加一初版与 R69 的面板展示描述**）：`client/requirements/card.tsx` 折叠列表只列 [状态图标 + 标题]，带 `batch` 的行、已并入项（存储 cancelled+mergedInto）与普通行一样不进列表展示任何标签；已并入项仍收在已关闭区，无障碍标签保留 `…，已并入 Rx` 而非“已取消”，折叠不展示原文正文，也不显示其显式 size/remaining/批次或已并入视觉标签。点击展开后才按需显示：`原要求：<detail>`（仅已并入项）、`批次：<batch>`（主题 accent，同批同文案）与 `已并入 Rx`（statusWarning）历史标签行（如有；无批次/已并入时不渲染该行）、保留的 `完成标准：doneWhen` 与历史 latestNote；普通带批次开放项展开显示自己的批次与完成标准/备注/关单按钮；已关闭/已并入行无等待依据/关单按钮。展开态同样不显示任何大小徽标或「还差：…」，即使显式填过 small/large/remaining 也不泄露。同批不改变排序。真实无头 Chromium 桌面 1200/1280 与 390 宽（compact 贴边）验证行序不变、折叠每行只剩标题且桌面行高 32/触屏行高 44、折叠态无批次/已并入/小/中/大/还差/等待标签、展开可见原要求/批次/已并入历史标签/完成标准/历史备注、已并入无关单按钮、390 展开换行零溢出，并留前后对比截图（`fix-176/screenshots/`，不入 Git）。
  8. 先红后绿证据：追加一新增 `tests/requirements/r67-merge-batch.test.ts` 在 d1e1a90 旧实现上红基线 `fix-169/logs/r67-red-baseline.log`（12 条中 11 失败：契约缺字段/merged 统计、同 area、合并保留、各项校验、拆回、clearClosed、依赖改指与去重、同批排序全部红；唯一通过的是本就需要保留的旧式同批无变化对照）→ 实现后 `r67-core-green2.log` 12/12，新增 schema 后 `r67-schema-green.log` 与 r66-prompt 合跑 21/21；真实浏览器 `browser-run3-r67.log` 64 checks PASS。完整门禁证据见报告（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r67-merge-batch.test.ts` :: `新字段可选且旧条目照常解析；精简回显收录 area/batch/mergedInto 但不泄漏内部恢复位/未知字段`
  - `tests/requirements/r67-merge-batch.test.ts` :: `summary 单独计 merged：不计完成、不计取消；total 含 merged；仅 merged 不算 completed`
  - `tests/requirements/r67-merge-batch.test.ts` :: `已并入（存储 status=cancelled+mergedInto）对外不进 openIds/next/可推进排序/可执行提醒；旧版插件读取新数据不报错`
  - `tests/requirements/r67-merge-batch.test.ts` :: `工具入参 schema 收录 area/batch/mergedInto：合并传目标编号、拆回可传空串或 null，边界严格且拒收内部恢复位/未知键`
  - `tests/requirements/r67-merge-batch.test.ts` :: `新增返回同 area 未完成项（编号/标题/大小/还差/batch，按新排序）；无同类不返回；再次更新不重复返回；size 进展形成同批 small+large 按 R79 仅弹一条分批提醒`
  - `tests/requirements/r67-merge-batch.test.ts` :: `最多返回 5 条且只含同 area 未完成项（不含自身/已关闭/已并入），按剩余工作量排序`
  - `tests/requirements/r67-merge-batch.test.ts` :: `卡片样式并入多选卡片：保留原文/判据/历史；目标同批写全 detail+doneWhen；summary.merged=1 不计完成取消`
  - `tests/requirements/r67-merge-batch.test.ts` :: `校验：目标未更新 detail/目标不存在/已关闭/已并入/自并/成环一律整批拒绝零写入`
  - `tests/requirements/r67-merge-batch.test.ts` :: `被并入项不可直接改内容/状态/再并入；清空 mergedInto 拆回原状态，原文/判据/历史完整，之后可正常更新`
  - `tests/requirements/r67-merge-batch.test.ts` :: `拆回原状态覆盖 in_progress/waiting；clearClosed 保留已并入来源供查询，只清 done/cancelled`
  - `tests/requirements/r67-merge-batch.test.ts` :: `其他需求 blockedBy 指向被并入项自动改指目标并保留依据；目标自身因此指向自身则移除并记历史`
  - `tests/requirements/r67-merge-batch.test.ts` :: `改指去重：本就等待目标又等待被并入项时只保留一个目标引用，仍保持阻塞`
  - `tests/requirements/r67-merge-batch.test.ts` :: `同批不改变按剩余工作量的排序：batch/area 不参与比较；同批小项仍先于大项，合并沉底`
  - `tests/requirements/r66-prompt.test.ts` :: `追加一合并与编批：同一件事/须一起验收合并保留原话要求，同插件近完成时间编同批各自验收关闭，大小悬殊先完成先发，新需求进当前批或紧接下一版，area/batch/sameArea/mergedInto 入规范`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单169 追加一；派单176 R71 精简）：折叠列表只列标题不显示批次/已并入，展开详情可见原要求、批次/已并入历史标签、完成标准与历史备注，同批不改变剩余工作量排序`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单169 R66；派单171 R69 修订；派单176 R71 精简）：按剩余工作量排序不变，折叠与展开均不显示大小徽标/还差/等待标签，展开仍可见阻塞依据、完成标准、备注与关单按钮`
  - `tests/browser.mjs` :: `派单169 追加一 R67；派单176 R71 修订: 桌面真实无头浏览器——折叠只列标题不显示批次/已并入，已并入收在已关闭区，展开可见原要求/批次/已并入历史标签/完成标准且零溢出`
  - `tests/browser.mjs` :: `派单169 追加一 R67；派单176 R71 修订: 390 宽真实无头浏览器——折叠只剩标题且触屏行高 44 零溢出，展开已并入项/开放项详情完整可读（批次/已并入历史标签只在展开出现）`
  - `tests/browser.mjs` :: `派单169 R66；派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——排序不变、折叠与展开均不画大小/还差/等待/批次/已并入标签，折叠行只剩标题且零溢出，展开仍见阻塞依据/关单按钮`
  - `tests/browser.mjs` :: `派单169 R66；派单176 R71 修订: 390 宽真实无头浏览器——长标题/120字剩余/多个等待/旧数据折叠只剩标题且触屏行高≥44、完整换行零溢出，展开依据仍可见无大小/还差`
  - `tests/requirements/r66-return-size.test.ts` :: `只返回本次改动条目等必要字段；返回字节数较旧实现减少 80% 以上`
  - `tests/requirements/contracts.test.ts` :: `activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled`

### REQ-29：需求面板元信息克制展示（派单 171 / R69，v0.3.4；展示口径已由派单 176 / R71 最终精简取代）
- 状态：`active`
- 来源：用户在 iPhone 真机查看 `v0.3.3` 需求清单面板后反馈每行下面显示「中  还差：未填写」没有意义，要求去掉无意义占位行。派单 171 / R69（基于 `session-workbench v0.3.3` `da7a566`，发版 `v0.3.4`，工作克隆 `C:\ai-work\sw-r69`）。随后用户在派单 176（R71）明确纠偏：需求卡片中不要展示大中小和还差什么，列表只需简洁列出有哪些需求；本条的最终有效展示口径由 R71 收敛，见 REQ-30。
- 原始需求：R69 当时要求：① 只有 `remaining.trim()` 非空才渲染「还差：<内容>」，绝不渲染「还差：未填写」；② `size` 未显式设置不画默认「中」徽标（共享 `requirementSizeOf`/`sortRequirements` 仍按默认 medium 排序）；③ 已关闭/已并入不显示剩余大小与还差，只保留批次/已并入历史标签；④ 无元信息时不渲染元信息容器。**派单 176（R71）最终修订（取代 R69 的显式 size/remaining/等待 Rx/批次/已并入仍绘制的口径）**：需求卡片不向用户展示大中小与「还差：…」，折叠列表只列 [状态图标 + 标题]，任何状态都不渲染大小徽标或剩余量；历史标签/等待依据/原要求只在展开详情按需出现。排序算法、工具 schema、共享索引与服务端零改动。
- 验收场景与真实宿主契约：
  1. 旧数据与占位：未设 `size`/`remaining` 的旧条目不画默认「中」也不画「还差：未填写」；缺失、空串、纯空白的 `remaining` 一律不产生任何「还差：」文本；`requirementSizeOf({size:undefined})` 仍返回 `"medium"`，旧数据仍按默认 medium 参与 `sortRequirements` 排序。
  2. 显式大小与非空剩余量（R71 最终口径）：即使条目显式设置 `size: "small" | "medium" | "large"` 且 `remaining` 非空，折叠态与展开态都不得渲染小/中/大徽标或「还差：…」，也不得泄露 remaining 原文；折叠行标题列只有 1 个子节点即标题 `<Text>`，整行只剩 [状态图标 + 标题]，无 `flexDirection:"row", flexWrap:"wrap"` 元信息容器，桌面宽屏行高保持原生最小 32、触屏 compact 保持 44。
  3. 折叠态不再绘制任何附加标签：纯「等待 Rx」、「批次：…」、「已并入 Rx」均不进入列表；已并入项仍收在已关闭区，无障碍标签仍保留 `…，已并入 Rx`（不显示已取消），已关闭/已并入仍保留灰化删除线标题与未完成/已结束中间分隔线。
  4. 展开态按需核对：原要求（仅已并入项）、已并入 Rx/批次历史标签（如有，仅此处出现）、等待 Rx 的依据 evidence（仅开放阻塞）、完成标准 doneWhen（如有）、最新备注与未完成项关单按钮全部保留；已关闭/已并入无按钮；展开态仍无大小/还差。
  5. 先红后绿证据：R69 时期证据在 `artifacts/self-check-133/fix-171/`；R71 最终精简在旧 v0.3.4 `9657d3e` 上重跑更新后的 R69/R71 断言报红并在实现后全绿，详见 REQ-30 与 `artifacts/self-check-133/fix-176/red-r71.log`（不入 Git）。
  6. 断言同步：`client.test.ts`、`requirement.structure.test.tsx`、`browser.mjs`、`r69-meta-display.test.ts` 旧 R69 断言按最终口径改写为「折叠只剩标题 / 展开无徽标与还差」，同时保留并加强排序、展开依据/doneWhen/原要求/历史标签/关单按钮、无溢出与行高断言；服务端/共享/r66/r67/goal 测试不受影响全部原样通过。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r69-meta-display.test.ts` :: `派单176 R71 修订（原派单171 R69）：旧数据未设 size/remaining 不画默认「中」或「还差：未填写」，每行只剩标题且无元信息容器`
  - `tests/requirements/r69-meta-display.test.ts` :: `派单176 R71 修订（原派单171 R69）：显式 small/medium/large 与非空 remaining 在折叠与展开都不画徽标或「还差：…」，折叠标题列仅标题 Text`
  - `tests/requirements/r69-meta-display.test.ts` :: `派单176 R71 修订（原派单171 R69）：只填 remaining 不补默认徽标，纯空白不渲染，显式大小与非空还差一律不向用户展示`
  - `tests/requirements/r69-meta-display.test.ts` :: `派单176 R71 修订（原派单171 R69）：已关闭 done/cancelled 折叠只剩标题、展开仍隐藏显式 size/remaining；带批次或已并入的历史标签只在展开详情出现`
  - `tests/requirements/r69-meta-display.test.ts` :: `派单176 R71 修订（原派单171 R69）：被阻塞项折叠只列标题（不画「等待 Rx」），展开逐条显示等待依据且无大小/还差`
  - `tests/requirements/r69-meta-display.test.ts` :: `派单176 R71 修订（原派单171 R69）：排序口径不变——未设 size 的旧条目仍按默认 medium 参与排序，显式 size 照常决定顺序但面板不画徽标`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单176 R71 精简；原派单171 R69 修订）：显式大小与非空还差一律不渲染——旧数据/显式项折叠只剩标题且标题列仅标题 Text，展开仍见备注/关单按钮但无徽标/还差`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单176 R71 精简；原派单171 R69 修订）：已关闭/已并入折叠只剩标题，批次/已并入历史标签只在展开详情按需显示，仍无大小/还差且已结束无关单按钮`
  - `tests/browser.mjs` :: `派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——显式大小/还差、等待/批次/已并入标签一律不绘制，折叠行只剩标题且标题列仅标题 Text，零溢出`
  - `tests/browser.mjs` :: `派单171 R69；派单176 R71 修订: 390 宽真实无头浏览器——折叠只剩标题且触屏行高 44、零溢出，展开已并入项仍显示原要求/批次/已并入历史标签/判据/备注且无大小/还差/关单按钮`
  - `tests/requirements/client.test.ts` :: `折叠态（派单169 R66；派单171 R69 修订；派单176 R71 精简）：每行恰 1 个手风琴 Pressable，只列 [状态图标 + 标题]，不画小/中/大徽标与「还差：…」也不渲染元信息 View；无备注/关单按钮/隐藏依据/可见 R 前缀`

### REQ-30：需求卡片彻底精简——不向用户展示大中小与「还差：…」，列表只简洁列出有哪些需求（派单 176 / R71）
- 状态：`active`
- 来源：用户在派单 176（R71）明确纠偏：v0.3.4（R69）虽然隐藏了「未填写」与默认「中」，但只要需求填了 `size` 与 `remaining`，面板列表仍把「小/中/大」徽标与「还差：…」画在每条需求下方；用户要求需求卡片中不要向用户展示大中小和还差什么，列表只需要简洁列出有哪些需求就可以。工作克隆 `C:\ai-work\sw-r71`，先独立完成并红绿验证后普通推送 `feat/req-card-minimal`（`01ab0e19`）；主控亲自核查 diff 与 1280/390 前后对比截图验收通过后，按派单 180 合并已发布 `origin/main` v0.4.0（R57，`744313a92accc5972b16f8bbff41231bb1636889`），并由官方 `scripts/release.mjs 0.4.1` 经 `suite-lock.mjs` 零绕过原子发版 `session-workbench v0.4.1`、普通推送 `origin/dev`/`origin/main`/`v0.4.1`/`feat/req-card-minimal`。不升级任何主机、不重启正式 Paseo、不删除文件、不触碰其他工作树、不提交临时文件，日志/截图不入 Git。
- 原始需求：① 折叠态列表只简洁列出有哪些需求：彻底移除标题下方的 `sizeLabel`（小/中/大徽标）、`remainingText`（「还差：…」）、`blockedLabel`（「等待 Rx」）、`batchLabel`（「批次：…」）与 `mergedLabel`（「已并入 Rx」）整块元信息行（`hasMeta` 整块删除），每一行回归极致清爽的 [状态图标 + 需求标题]，与原生 Paseo 任务轨道行几何一致（无多余换行、无第二行噪音）；保留已关闭项（done/cancelled）的灰化删除线标题、未完成/已结束中间分隔线、`item.id` 与状态文案在 `accessibilityLabel` 中。② 点击展开态按需保留必要详情：`原要求`（仅已并入项）、`已并入 Rx` / `批次：xxx`（如有，历史标签放进展开详情里供按需核对；开放目标自己的批次同样只在展开显示）、`等待 Rx 的依据：…`（如有开放阻塞）、`完成标准：…`（如有）、`最新备注`、未完成条目的「标记完成 / 取消需求」按钮；展开态也绝不展示大/中/小或「还差：…」。③ `size`、`remaining`、`blockedBy`、`batch`、`mergedInto` 仍须完整保留在数据结构、`shared/requirements.ts` 排序算法、`requirement_upsert` / `requirement_list` 工具契约与系统提示词中供 AI 内部排序调度；`shared/`、`server/`、工具 schema、排序规则 `sortRequirements`、多选卡片 `client/choices/*`、目标胶囊 `client/goal/*` 零改动。④ 同步更新旧断言与文档（`REQUIREMENTS.md`、`OVERVIEW.md`），先红后绿，经 `suite-lock.mjs` 跑全套门禁，证据统一放 `artifacts/self-check-133/fix-176/`。⑤ 若需对齐公司-pc 当前宿主 Paseo `0.22.4` 使 `check-host-compile` 通过，可将 `@getpaseo/client` 与 `@getpaseo/plugin` 精确对齐 `0.22.4`（同步 `package-lock.json` 与 SDK pin 测试），插件自身 `version` 保持 `0.3.4` 不改。
- 验收场景与真实宿主契约：
  1. 折叠态（`client/requirements/card.tsx`）：每行只渲染状态图标（Circle/CircleDot/Clock/CircleCheck/CircleX，size 16）与标题 `<Text>`；标题列（`flex:1, minWidth:0`）恰好 1 个子节点且就是标题 `<Text>`，无第二行元信息 View；`SIZE_LABEL`、`sizeLabel`、`remainingText`、`blockedLabel`、`hasMeta` 与元信息换行行删除。真实无头 Chromium（真实 React DOM + 宿主主题令牌）桌面 1280/1200 与 390 宽（compact）验证：即使 10 条夹具同时含显式 `small`/`medium`/`large` 与非空 `remaining`、批次、已并入、阻塞，折叠 DOM 标题列 `children.length === 1`、标题节点无元素子节点、整行文本叶子只有标题、无 `flex-wrap:wrap` 元信息行、无小/中/大徽标、无以「还差：」开头的文本、无「未填写」、无纯「等待 Rx」/「批次：」/「已并入 Rx」视觉标签；旧数据行不崩且没有占位噪音；桌面折叠行高保持原生最小 32、390 触屏行高 44。
  2. 展开态：真实点击单条手风琴展开（再点/点他行收起，仅展开一条，展开块是标题行兄弟节点按钮不嵌套）。开放显式项展开仍见 `批次：v0.3.4`（自己的批次）、`完成标准：…`、最新备注（无备注回退「暂无进展备注」）与「标记完成 / 取消需求」按钮；开放阻塞项展开逐条见 `等待 R2 的依据：…`（证据原文保留），无纯「等待 Rx」标签；已并入项展开见 `原要求：detail`、`已并入 Rx`（statusWarning）、`批次：…`（accent）、保留的完成标准与历史备注，且无关单按钮；done/cancelled 项展开仍可看批次（如有）、完成标准/历史备注但无按钮、无大小/还差；已取消且无历史标签项展开无历史标签行。以上所有展开状态下仍不出现小/中/大徽标或「还差：…」，也不泄露存量 remaining 原文；长标题/多行依据/历史标签在 390 宽完整换行、横向零溢出，真实 DOM 实测均有截图与快照证据。
  3. 数据、排序与契约不变：条目上的 `size`/`remaining`/`blockedBy`/`batch`/`mergedInto` 原样保留且组件只读不改写；显式 small/medium/large 与未设 size 的旧数据仍按 `requirementSizeOf`/`requirementSizeRank`/`sortRequirements` 唯一规则排序（小项先于旧数据/中项，大项靠后；被阻塞/等用户在中间后段；已关闭 done→cancelled→已并入沉底；batch/area 不参与排序；同批不改变顺序）；`accessibilityLabel` 仍为 `${id} ${title}，${状态文案}`，已并入项状态文案仍 `已并入 Rx` 而非已取消。`git diff` 证明 `shared/`、`server/`、`package.json` 版本字段 `0.3.4`、`paseo-plugin.json`、工具 schema、提示词、`client/choices/*`、`client/goal/*` 零改动（仅依赖 pin 对齐条目见第 6 项）。
  4. 旧断言同步（逐条如实列出，绝不削弱其他有效断言）：`tests/requirements/client.test.ts` 折叠态用例改标题并注明 R71，原「只有标题/无元信息 View/无 badge/无还差/无等待/无备注/无关单按钮/排序」断言全部保留；`tests/ui-structure/requirement.structure.test.tsx` 的 R66 排序/依据用例、R67 批次/已并入用例、R69 两条元信息用例按最终口径改写标题与展示断言——原先断言「折叠渲染小/中/大/还差/等待/批次/已并入」全部改为「折叠只剩标题、标题列仅标题 Text、无徽标/还差/等待标签」，原先对空元信息容器/行高的断言扩展为所有行一律无元信息容器；同时保留并正向断言排序顺序、展开阻塞依据逐条可见、原要求仅已并入显示、批次/已并入历史标签移入展开详情、完成标准、历史备注、未完成项标记完成/取消按钮存在且已结束项无按钮、按钮不嵌套、无横向溢出、390 触屏行高（R69/R67 单行 44、R66 长标题 ≥44）；`tests/browser.mjs` 的 R66 桌面/390、R67 桌面/390、R69 桌面/390 六条旧检查全部同步标题与断言（折叠只剩标题、展开历史标签/依据/原要求/完成标准/备注、已并入无关单按钮、390 行高与零溢出），并新增 R71 桌面 1280 与 390 宽两条专项真实浏览器检查；`tests/requirements/r69-meta-display.test.ts` 由 7 条旧 R69 展示断言重写为 6 条 R71 最终口径回归（旧数据占位、显式大小/还差隐藏、仅 remaining/空白、已关闭/已并入历史标签只进展开、阻塞依据、排序口径），标题保留「派单176 R71 修订（原派单171 R69）」溯源。新增 `tests/requirements/r71-card-minimal.test.ts` 4 条；`tests/native-ui.mjs` 经检查只覆盖面板几何/手势/关单等，无大小/还差/等待/批次旧断言，未改。服务端/共享 `r24-*`/`r66-*`/`r67-merge-batch`/goal 联调测试全部原样通过，未削弱任何有效断言。
  5. 先红后绿真实证据（统一存 `artifacts/self-check-133/fix-176/`，不入 Git）：在未改动的旧 v0.3.4 `9657d3e` `card.tsx` 上，新增 `r71-card-minimal.test.ts` 4 条中前 3 条报红（旧折叠面板实际收到 `批次：v0.3.4/小/还差：只差回归与实测/中/大/等待 R1/已并入 R1` 等；展开态仍收到 `小`、`等待 R2`、`还差：…`；合并/关闭项折叠仍收到批次/已并入标签），第 4 条排序/数据守护通过；同步后的 `r69-meta-display.test.ts` 多条报红，两文件合计 8 failed / 2 passed。真实结构测试 `requirement.structure.test.tsx` 在旧代码上 31 条中 4 条 R71 相关用例报红、27 条既有有效用例通过（失败均为旧实现多渲染 `小/中/大`、`还差：…`、`批次：`、`已并入` 或 `等待 Rx`）。真实无头 Chromium `tests/browser.mjs` 旧实现前 45 条既有检查全部 PASS，到新增 R71 桌面 1280 检查因旧 DOM 标题列 `2 !== 1` 报红（断言标题列仅标题一个子节点）。实现 `client/requirements/card.tsx` 后：新增 R71 单测 4/4 与 R69 回归 6/6 共 10/10 绿；真实结构全文件 31/31 绿；真实浏览器全套 68 checks PASS（含 R71 桌面 1280/390 新检查与同步后的 R66/R67/R69 六条真实浏览器检查，`evidence/browser-red/` 与 `evidence/browser-green/` 留痕）。红日志汇总 `red-r71.log`，各原始日志在 `logs/`。
  6. 合并 v0.4.0 与零绕过原子发版 v0.4.1：主控验收 R71 后，`git fetch origin` 核实 `origin/main` = `origin/dev` = `744313a92accc5972b16f8bbff41231bb1636889`（v0.4.0，R57），在 `feat/req-card-minimal` 上执行 `git merge origin/main`；仅 `OVERVIEW.md`、`REQUIREMENTS.md`、`tests/shared/host-install-manifest.test.ts` 三处内容冲突，均已合并解决——保留 v0.4.0 R57 发布说明与全部 R57 需求/变更记录、保留 R71 说明与 REQ-30、SDK pin 同时保留 R57 的 `0.22.4` 说明与 R71 的 devDependency 对齐断言；`tests/browser.mjs` 自动合并同时完整保留 R57-P1/P2 与 R71 六条修订及两条新增检查（全套 70 checks）。`git diff 744313a..HEAD -- shared/goal/ server/goal/ client/goal/ client/choices/ shared/choices.ts server/choices/` 完全为空，R57 业务代码与 `744313a` 逐字节一致；R71 的 `client/requirements/card.tsx` 与 R71/R69 单测、结构测试、`client.test.ts` 相对 `01ab0e19` 零差异。合并后联合回归与发版门禁全绿：typecheck；build:check（`host=0.22.4 installedSdk=0.22.4`，35 client-reachable source files U1/U3/U4/U5a clean）；`check-host-compile --managed-install`；`test:unit` 1018/1018；`test:vitest` 21 files/253 tests；`test:ui-structure` 4 files/85 tests（含 R57 goal 结构测试与 requirement 31/31）；`verify:ui`（browser 70 checks、native React lifecycle 37 checks、choices-browser 52 checks、choices-native 13 checks）；`check-requirements`；`check-docs`；`check-log-sanitize`。经 `suite-lock.mjs` 执行官方零绕过 `node scripts/release.mjs 0.4.1`：脚本无 `--skip-*`，内部强制跑完 typecheck/build:check/--managed-install/test（unit+vitest+ui-structure+verify:ui）/check-requirements/check-docs/check-log-sanitize 后，将 `package.json`/`package-lock.json`/`paseo-plugin.json` 精确升至 `0.4.1`（清单描述前缀 `v0.4.1`）、将 `OVERVIEW.md` 的 `### Unreleased` 晋为 `### v0.4.1（当日）`，在单一原子发布树中创建 `Release v0.4.1` 提交与带注释 tag `v0.4.1` 并原子推进本地 dev/main/tag；随后普通推送 `origin/dev`、`origin/main`、`v0.4.1` 与 `origin/feat/req-card-minimal`，回读 `git ls-remote` 三 refs 均指向同一 release commit，工作树干净。SDK 保持 `@getpaseo/client`/`@getpaseo/plugin` 精确 `0.22.4`，`requirements.paseo` 保持 `>=0.22.2`；完整发版日志 `artifacts/self-check-133/fix-176/logs/release-v041.log`（不入 Git）。全程不安装到任何主机、不升级主机插件、不重启正式 Paseo、不删除文件、不提交临时文件、不触碰其他工作树。
  7. 文档与截图：`REQUIREMENTS.md` 新增 REQ-30 并同步 REQ-07/22/27/28/29 展示口径、全部绑定与变更记录（完整保留 v0.4.0 R57 的条目、绑定与历史记录）；`OVERVIEW.md` 现时态需求面板说明保持 R71 最终口径、SDK pin 为 `0.22.4`，保留 v0.4.0 的 R57 发布说明并在 `### Unreleased` 写入 v0.4.1 R71 发布说明（由官方发版脚本晋为 `### v0.4.1（当日）`）。真实无头 Chromium 前后对比截图在 `artifacts/self-check-133/fix-176/screenshots/`：`before-desktop1280-{light,dark}[-expanded-open|-expanded-merged]`、`before-mobile390-{light,dark}[-bottom|-expanded-open|-expanded-merged]`、`after-desktop1280-*`、`after-mobile390-*`（真实 fixture/真实组件/宿主主题令牌，非手绘）；`before-*` 可见旧版每条下方的小/中/大、还差、等待、批次与已并入两行噪音，`after-*` 折叠只剩清爽标题行（桌面壳体 410→320、390 触屏 440→424），展开可见批次/原要求/完成标准/历史备注而不再出现大小与还差。仅通过官方原子发布流程推向 dev/main/tag 与功能分支，不升级任何主机、不重启正式 Paseo、不删除文件、不提交临时文件。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r71-card-minimal.test.ts` :: `派单176 R71：折叠态只列 [状态图标 + 标题]——显式 small/medium/large 与非空 remaining 不渲染小/中/大徽标或「还差：…」，无等待/批次/已并入标签，折叠行标题列仅 1 个子节点即标题 Text`
  - `tests/requirements/r71-card-minimal.test.ts` :: `派单176 R71：点击展开后仍按需展示阻塞依据/批次/完成标准/最新备注/关单按钮，但展开态也不渲染大小徽标与「还差：…」`
  - `tests/requirements/r71-card-minimal.test.ts` :: `派单176 R71：已并入/已关闭项展开后才显示原要求、已并入 Rx 与批次等历史标签，不显示任何大小/还差，且不渲染关单按钮`
  - `tests/requirements/r71-card-minimal.test.ts` :: `派单176 R71：排序与数据契约不被 UI 精简改变——sortRequirements 仍按显式 size/旧数据默认 medium 排序，条目上的 size/remaining/blockedBy/batch/mergedInto 原样保留`
  - `tests/browser.mjs` :: `派单176 R71: 桌面 1280 真实无头浏览器——显式 small/medium/large 与非空 remaining 在折叠态和展开态都不渲染小/中/大徽标或「还差：…」，折叠行标题列仅 1 个子节点即标题 Text，展开仍见依据/原要求/批次/完成标准/备注/关单按钮`
  - `tests/browser.mjs` :: `派单176 R71: 390 宽真实无头浏览器——显式大小与非空 remaining 仍不出现于折叠/展开态，折叠行标题列仅 1 个子节点即标题 Text、触屏行高 44、长文本零溢出`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单169 R66；派单171 R69 修订；派单176 R71 精简）：按剩余工作量排序不变，折叠与展开均不显示大小徽标/还差/等待标签，展开仍可见阻塞依据、完成标准、备注与关单按钮`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `panel（派单169 追加一；派单176 R71 精简）：折叠列表只列标题不显示批次/已并入，展开详情可见原要求、批次/已并入历史标签、完成标准与历史备注，同批不改变剩余工作量排序`
  - `tests/browser.mjs` :: `派单169 R66；派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——排序不变、折叠与展开均不画大小/还差/等待/批次/已并入标签，折叠行只剩标题且零溢出，展开仍见阻塞依据/关单按钮`
  - `tests/browser.mjs` :: `派单169 R66；派单176 R71 修订: 390 宽真实无头浏览器——长标题/120字剩余/多个等待/旧数据折叠只剩标题且触屏行高≥44、完整换行零溢出，展开依据仍可见无大小/还差`
  - `tests/browser.mjs` :: `派单169 追加一 R67；派单176 R71 修订: 桌面真实无头浏览器——折叠只列标题不显示批次/已并入，已并入收在已关闭区，展开可见原要求/批次/已并入历史标签/完成标准且零溢出`
  - `tests/browser.mjs` :: `派单169 追加一 R67；派单176 R71 修订: 390 宽真实无头浏览器——折叠只剩标题且触屏行高 44 零溢出，展开已并入项/开放项详情完整可读（批次/已并入历史标签只在展开出现）`
  - `tests/requirements/client.test.ts` :: `折叠态（派单169 R66；派单171 R69 修订；派单176 R71 精简）：每行恰 1 个手风琴 Pressable，只列 [状态图标 + 标题]，不画小/中/大徽标与「还差：…」也不渲染元信息 View；无备注/关单按钮/隐藏依据/可见 R 前缀`


### REQ-31：R50 统一「待确认 · N」胶囊、单一三模式卡片、子会话硬禁、并发 queue、按卡撤回与目标模式防空转（派单 184，未发版仅功能分支；派单 221 / R80 修订：直接复用宿主 ComposerPill，图标橙色、其余跟随宿主）
- 状态：`active`
- 来源：用户定稿 R50（派单 184，2026-12-24）：将所有需要用户拍板、选择或回答的事项统一收口到 `session-workbench` 顶栏胶囊「待确认 · N」与单一卡片体系，并打通目标模式防空转与跨仓元数据真相源（供后续 `paseo-island-reporter` 与 `remote-workspaces-sidebar` 直接零轮询读取）。
- 原始需求：顶栏「待确认 · N」胶囊 `addComposerPillItem`（pendingCount===0 返回 null 彻底隐藏；>0 直接复用宿主 ComposerPill 渲染「待确认 · N」，橙色只保留在图标（statusWarning），几何/字号/字重/文字/边框/背景/悬停/打开态/弹层锚定/无障碍全部跟随宿主（派单 221 / R80 修订，用户原话：“这里你有必要非要自绘吗？直接复用本身的胶囊是否更简单？”）；单卡直展、多卡默认第1张展开其余折叠标题条可点击切换，答完移出减计数并自动展开下一张，全部答完自动关闭；未提交草稿存客户端运行时内存 Map 键 `${hostId}:${agentId}:${cardId}` 严禁 localStorage，仅在提交成功/卡片撤回或过期/会话归档时清理；时间线原卡保留并实时同步状态，旧卡无 mode 默认 multi）；`request_user_choices` 三模式合一（multi 兼容 groups/items/actions/defaultChecked；single 互斥单选圆点、多个 defaultChecked:true schema 明确拒绝；text 纯文字问答、items 可省略或 0–8 快捷推荐、actions 省略默认主按钮 submit「提交回答」submitsSelections:true；allowNote/notePlaceholder/noteRequired，三模式可选补充说明，text 默认强制输入框且空回答禁提提示，多选/单选非空 note 随 submission 回传，回传 JSON 含非空 note）；子会话程序级双层硬拦截（注入阶段 shouldInjectChoiceTools 覆盖 parentAgentId/parentAgent/paseo.parent-agent-id/paseo.parent-server-id/dsh-orchestrator.role==="worker"；工具执行前实时核验 `paseo.agents.get(agentId)`，无 get 的 SDK 0.22.4 以 ref.refresh 同权威兜底，命中即 isError 清晰中文要求回报父会话/主控、零写盘零元数据零发送）；并发不空等与 queue 提交即刻消计数（submission 事务内先落盘，sendFailed 亦不再计入待确认；回传 activeTurnBehavior:"queue"）；新增轻量工具 `resolve_user_choices` `{cardId,reason?:"answered_in_chat"|"withdrawn"|"superseded",note?}` 按卡精准标记 resolved（不影响他卡、已提交卡不可撤回明确报错、已撤回幂等零写）；ttlHours 默认 72h（1–168）到期自动过期退场，统一以 expiresAt > now 为准；目标模式防空转（活跃目标+pendingChoicesCount>0：running 或 waitingOn>0 继续运行/等待子会话；非 running 且无在跑子会话 decide 返回 waiting_user/action none、recheckAt=earliestExpiresAt；ChoiceService 创建/提交/撤回后主动 onChoicesChanged 通知 GoalEngine 立即重评估并刷新唯一调度定时器；卡片全部处理或到期后恢复流转）；独占键 `agent.metadata["session-workbench-choices"]` 经同一 MetadataTransactionManager 串行读写，shared/choices.ts 导出权威纯函数 `summarizePendingChoices(rawMetadataValue, now)` 返回 `{ count, cardIds, earliestExpiresAt }` 唯一口径 doc.archivedAt===null 且 card.submission===null && card.resolved==null && card.expiresAt>now，ChoicesDoc/卡片含 mode/resolved/submission/expiresAt 与 updatedAt，零破坏旧已提交文档；同步更新 `buildChoicePrompt`（三模式统一卡片、发卡后可继续执行不依赖任务无需干等、resolve 撤回约定、子会话回报父会话、保留 Claude 原生 AskUserQuestion 不重复调用）与 REQUIREMENTS/OVERVIEW（Unreleased，不改历史版本）；插件版本保持 0.4.1、SDK 保持 0.22.4，仅普通推送 `origin/feat/r50-pending-choices-capsule` 待验收，不合并 dev/main、不发版不打 tag、不安装主机。
- 验收场景与真实宿主契约：
  1. 共享契约 `summarizePendingChoices` 唯一定义（归档零待确认、submission 非空含 sendFailed 不计、resolved 非空不计、expiresAt > now 严格边界、非法/空输入 fail-closed 零计数、cardIds 按 createdAt 升序、earliestExpiresAt 取最早）；旧 v0.4.1 文档无 mode/resolved 无损解析默认 multi；旧 multi inputKey 指纹格式保持不变；resolved/mode/note 视图派生与 expiresAt>now 边界一致。
  2. 三模式入参：默认 mode multi 旧调用零破坏；single 多个 defaultChecked:true schema 拒绝并带明确中文说明；text 省略/空 items 与 actions 默认主按钮 submit「提交回答」kind primary submitsSelections true、快捷推荐 0–8 条（9 条拒绝）；allowNote/notePlaceholder/noteRequired 三模式可配置且长度受限；入参/存储/视图 schema 均严格承载 mode/allowNote/notePlaceholder/noteRequired/resolved/submission.note。
  3. 服务端：single 提交最多 1 项且服务端拒绝 >1；text 空回答对提交类动作拒绝、noteRequired:false 允许空；多选/单选 note 去首尾空白非空落盘并进回传 JSON、纯空白不携带；sendFailed 首次提交即落盘 submission，summarizePendingChoices 立即减计数（不再计待确认），重试 activeTurnBehavior/messageId/note 保持不变；回传统一 queue；resolve 按卡精准、已撤回幂等零写、已提交拒绝零写、未知卡明确报错；创建/提交/撤回每次成功变更通知 onChoicesChanged，幂等不重复通知。
  4. 子会话双层硬拦截：shouldInjectChoiceTools 对 parentAgentId/parentAgent/paseo.parent-agent-id/paseo.parent-server-id/dsh-orchestrator.role worker 全部不注入且不注入提示词；服务端 request_user_choices 与 resolve_user_choices 执行前实时调用 paseo.agents.get（旧 SDK 0.22.4 无 get 时回退 ref.refresh），命中任一子会话信号返回 isError:true 与清晰中文要求回报父会话/主控，零 setMetadata/零 refresh 写副作用/零 send；根会话正常放行。
  5. 目标模式：decide 在活跃目标+pendingChoicesCount>0 时 running/nextTurnPending 仍 running、waitingOn>0 仍 waiting、idle/closed/error 且无在跑子会话时 waiting_user/action none/recheckAt=earliestExpiresAt；pending 清零恢复 resuming/continue；paused 仍优先。nextWakeAt 仅在最早到期时刻唤醒 waiting_user，running 不挂空转唤醒。GoalEngine 在 waiting_user 零续跑发送、唯一到期定时器、到期自动恢复一次；ChoiceService onChoicesChanged 创建后停在等待、提交 queue 回传后恢复续跑、resolve 撤回同样驱动重评估。
  6. 客户端真实无头浏览器（桌面 1280 与 390 窄屏、浅/深色）：无待确认时胶囊返回 null 不占位；橙色只保留在待确认图标并取宿主主题 statusWarning（浅/深精确色值），文字与边框/背景及几何交互跟随宿主，与目标/需求/批注三枚胶囊完全一致；单卡直展无折叠条；多卡默认第1张展开其余折叠标题条、点击切换、提交后移出减计数并自动展开下一张、全部答完自动关闭胶囊消失；single 为 radio 圆点互斥最多 1 项；text 展示快捷推荐+输入框、点击快捷填入文案可再编辑、空回答提交禁用并有无障碍提示、提交携带 note/selectedIds 为空/queue；多选/单选可选补充说明 placeholder 生效并回传；草稿关闭重开保留、运行时内存 Map 不写 localStorage、提交成功/过期/归档清理；TTL 到期胶囊按时消失时间线显示已过期；时间线原卡保留实时同步已提交/已撤回；多卡/长列表弹层溢出可滚动到底、无横向溢出、390 胶囊遵循宿主规格 minHeight 32（桌面/手机一致，不再放大），弹层内全部可点热区≥40；顶栏胶囊按待确认→目标→需求→批注排序；浅/深真实主题可读性扫描零违规并留截图。
- 验证级别：`auto`
- 自动化验证：
  - `tests/choices/r50-contract.test.ts` :: `R50 汇总: summarizePendingChoices 已导出且非法/空输入零计数`
  - `tests/choices/r50-contract.test.ts` :: `R50 汇总: 唯一口径 archivedAt===null + submission===null + resolved==null + expiresAt>now`
  - `tests/choices/r50-contract.test.ts` :: `R50 schema: mode 默认 multi 向后兼容；single 多个 defaultChecked 明确拒绝`
  - `tests/choices/r50-contract.test.ts` :: `R50 schema: text 模式 items/actions 可省略，默认主按钮提交回答；快捷推荐 0–8 条`
  - `tests/choices/r50-contract.test.ts` :: `R50 schema: allowNote/notePlaceholder/noteRequired 三模式可配置`
  - `tests/choices/r50-contract.test.ts` :: `R50 view: resolved/mode/note 派生与 expiresAt>now 边界`
  - `tests/choices/r50-contract.test.ts` :: `R50 message: 非空 note 一并携带，空 note 向后兼容旧消费方`
  - `tests/choices/r50-contract.test.ts` :: `R50 prompt: 说明三模式统一卡片、发卡后可继续执行、resolve 撤回与原生 AskUserQuestion 约定`
  - `tests/choices/r50-contract.test.ts` :: `R50 filter: 子会话全部信号（parentAgentId/parentAgent/parent-server-id/dsh worker）均不注入`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: 根会话附着 request_user_choices + resolve_user_choices 与统一提示词`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: single/content 落盘字段与默认 text 主按钮，旧 multi 省略 mode 兼容`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: single 提交最多 1 项；真实提交以 queue 回传即刻消计数并通知 Goal 回调`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: 多选/单选补充说明非空随 submission 落盘并进入回传 JSON；纯空白不携带`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: text 模式空回答拒绝/有文字或快捷文案通过；noteRequired:false 允许空提交`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: sendFailed 不再计入待确认（即刻消计数）；重试保持 queue/messageId/note`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: resolve_user_choices 按卡精准撤回、已撤回幂等零写、已提交拒绝、未知卡明确报错`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: 子会话双层硬拦截——request/resolve 执行前实时核验 agents.get，命中 isError 且零写盘零发送`
  - `tests/choices/r50-service.test.ts` :: `R50 服务: 缺少 agents.get 时仍经 ref.refresh 实时核验子会话并零写盘；根会话正常放行`
  - `tests/goal/r50-pending-choices.test.ts` :: `R50 decide: 活跃目标 + 未回答卡 + idle/waitingOn=0 → waiting_user/action none/recheckAt=最早到期`
  - `tests/goal/r50-pending-choices.test.ts` :: `R50 decide: running 并发推进或 waitingOn>0 等待子会话时不被待确认卡片卡住；清零后恢复原流转`
  - `tests/goal/r50-pending-choices.test.ts` :: `R50 nextWakeAt: waiting_user 待确认卡只在最早到期时刻唤醒，running 时不挂空转唤醒`
  - `tests/goal/r50-pending-choices.test.ts` :: `R50 引擎: 待确认卡使 GoalEngine 停在 waiting_user，零续跑空转；最早卡到期后自动恢复续跑一次`
  - `tests/goal/r50-pending-choices.test.ts` :: `R50 引擎: 创建/提交卡片经 ChoiceService.onChoicesChanged 实时驱动 GoalEngine（waiting_user → 恢复流转）`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 无待确认卡时顶栏胶囊彻底隐藏（返回 null，不占位）`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 有待确认卡直接复用宿主 ComposerPill 渲染图标 statusWarning 的「待确认 · N」胶囊，单卡点击直接展开内容`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 多卡默认展开第1张、其余折叠标题条，可点击切换；提交后移出减计数并自动展开下一张，全部答完自动关闭`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 单选模式视觉为互斥圆点，点 A 自动取消、最多 1 项选中；补充说明随卡回传`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 纯文字问答快捷推荐点击即填入文字框、可再编辑；空回答禁提并提示，提交携带 note`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 多选补充说明可选——关闭抽屉重开不丢草稿（运行时内存 Map，不写 localStorage），提交成功后清理`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 卡片过期自动退场——胶囊按时消失、草稿清理，时间线显示已过期`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 时间线原卡保留并实时同步提交/撤回状态`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 归档会话清理草稿并隐藏胶囊`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 弹层溢出时内部可滚动到底，不水平溢出`
  - `tests/choices-r50-browser.mjs` :: `R50 390窄屏: 胶囊遵循宿主规格高度32、图标橙色语义、单卡直展、文字问答快捷填入全链路`
  - `tests/choices-r50-browser.mjs` :: `R50 390窄屏: 多卡切换/提交切下一张/全部关闭，所有点击热区≥40且无横向溢出`
  - `tests/choices-r50-browser.mjs` :: `R50 390窄屏: 草稿关闭重开保留、提交后清理；长弹层溢出可滚动`


### REQ-32：R196 根治目标胶囊待确认投影与单选模式无障碍 selected 缺陷（派单 196，待验收 v0.5.1）
- 状态：`active`
- 来源：派单 196（2026-12-24）家-pc 真实 Paseo 0.22.4 桌面端实测 `session-workbench v0.5.0`（`aedc2ab7`）暴露的两处前端投影/无障碍缺陷；主链（子会话硬禁、102.8 秒 0 续跑防空转、草稿/单选/纯问答/queue 并发/主动撤回/侧边栏与灵动岛橙色联动）均已通过。
- 原始需求：①**缺陷 1（目标胶囊前端漏传待确认卡片状态）**：服务端引擎已正确进入 `waiting_user` 停止续跑，但前端底栏目标胶囊仍错误显示「续跑中」（无障碍标签「目标，即将继续」）而不是「等待你确认」。根因是 `client/goal/goal-view.ts` 的 `useGoalRuntime` 构造客户端 `GoalLiveSnapshot` 时漏传 `pendingChoicesCount`/`pendingChoicesEarliestExpiresAt`，且 `client/goal/live-runtime.ts` 的 `GoalLiveStore` 未观察 `agent.metadata["session-workbench-choices"]`。统一根治：live-runtime 与 goal-view 均使用 `shared/choices.ts` 唯一权威 `summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], now)`，同时兼容 `useAgent` 的 `snapshot.metadata` 与 `GoalLiveStore` 全量快照 `metadata`，两端各自校验有效 `ChoicesDoc` 后优选 `updatedAt` 最新有效文档（损坏的较新值不得覆盖有效状态；缺 metadata 的增量更新保留既有待确认投影），把 `pendingChoicesCount`/`pendingChoicesEarliestExpiresAt` 传入客户端 `GoalLiveSnapshot`；`useGoalRuntime` 及胶囊/目标面板在 `pendingChoicesCount>0` 且非 running / `waitingOn===0` 时经唯一 `decide()` 精确得到 `state:"waiting_user"`，目标胶囊显示「等待你确认」绝不显示「续跑中」；`recheckAt`（最早到期 `earliestExpiresAt`）到点自动触发重算更新，不卡死「等待你确认」；`running` 或 `waitingOn>0` 仍显示「运行中」/「等待子会话」，与服务端 `decide()` 100% 同一套语义；提交/撤回/归档/过期后恢复续跑流转。②**缺陷 2（单选模式无障碍 `selected` 属性）**：桌面 UIA 读取单选卡片选项 `RadioButton` 时 `selected` 始终为 false（视觉勾选与提交正确）。根治：`client/choices/choice-card.tsx` 对 `single` 单选项的 `Pressable` 同步设置 `accessibilityState={{ selected: checked, checked }}`（复选模式保持 `{ checked }`），真实无头浏览器单选选中项 `aria-selected="true"` 且 `aria-checked="true"`、未选中及互斥切换后的原选项为 false，同时仅 1 项为 true。
- 验收场景与真实宿主契约：
  1. 单元（`GoalLiveStore`）：从 `paseo.agents.list` 全量快照 metadata 观察有效待确认卡并派生 `pendingChoicesCount=1` 与 `pendingChoicesEarliestExpiresAt`；缺 metadata 的 agent_update 保留既有投影；提交/撤回/归档更新后重算清零并通知；过期/损坏 fail-closed 零待确认；choices 内容等价的同值更新不通知且引用稳定。
  2. 真实组件结构（`useGoalRuntime`/`GoalPill`/`GoalPanel`）：仅有 `useAgent snapshot.metadata` 时 idle+待确认卡显示「等待你确认」、无障碍标签包含「等待你确认」且不含「即将继续/续跑中」；仅有 `GoalLiveStore` 全量 metadata 时同样显示「执行：等待你确认」；两端冲突时优选 `updatedAt` 最新有效文档、损坏较新值不覆盖有效待确认、最新已提交后恢复「即将继续」；running 显示「运行中」，`waitingOn>0` 经真实 store 显示「等待子任务」且 waitingOn 归零回到「等待你确认」；提交/撤回/归档恢复「续跑中」；`recheckAt` 到期仅靠定时器自动从「等待你确认」恢复「续跑中」。
  3. 真实无头浏览器（桌面 1200 宽，`verify:ui` 的 `tests/browser.mjs`）：真实目标胶囊 DOM 文案与 `aria-label` 在活跃目标+待确认卡 idle 无子会话时显示「等待你确认」绝非「续跑中/即将继续」；切 running 显示「运行中」、waitingOn>0 显示「等待子会话」、归零回到「等待你确认」；提交落盘、撤回、TTL 到期（不改 metadata 仅定时重算）后均恢复「续跑中」；截图 `r196-goal-pill-waiting-user.png`。
  4. 真实无头浏览器（桌面 1280 宽，`tests/choices-r50-browser.mjs`）：单选卡片选中项 `aria-selected="true"` 且 `aria-checked="true"`，未选中项均 false，点选 B 自动取消 A 后仅 B 双 true 且同时仅 1 项 aria-selected=true。
- 验证级别：`auto`
- 自动化验证：
  - `tests/goal/r196-live-runtime-choices.test.ts` :: `R196 live store: 从全量快照 metadata 观察待确认卡片数量与最早到期，并随 agent_update 更新`
  - `tests/goal/r196-live-runtime-choices.test.ts` :: `R196 live store: 已过期/已归档/损坏 metadata fail-closed 零待确认，且同值更新不重复通知`
  - `tests/ui-structure/r196-fix.structure.test.tsx` :: `R196 缺陷1: GoalPill 经 useAgent snapshot.metadata 读取待确认卡片——idle 无子会话显示「等待你确认」，绝非「续跑中」`
  - `tests/ui-structure/r196-fix.structure.test.tsx` :: `R196 缺陷1: running / waitingOn>0 优先保持运行中 / 等待子任务；waitingOn 归零回到「等待你确认」`
  - `tests/ui-structure/r196-fix.structure.test.tsx` :: `R196 缺陷1: GoalLiveStore 全量快照 metadata 同样可驱动等待你确认（useAgent metadata 缺失）`
  - `tests/ui-structure/r196-fix.structure.test.tsx` :: `R196 缺陷1: 两端 metadata 冲突时优选 updatedAt 最新的有效文档；损坏的较新值不覆盖有效状态`
  - `tests/ui-structure/r196-fix.structure.test.tsx` :: `R196 缺陷1: 提交/撤回/归档后恢复续跑流转；recheckAt 最早到期时刻自动重算，不卡死「等待你确认」`
  - `tests/ui-structure/r196-fix.structure.test.tsx` :: `R196 缺陷2: single 单选 Pressable 同步 accessibilityState.selected/checked；复选保持仅 checked`
  - `tests/browser.mjs` :: `R196 缺陷1 桌面真实无头浏览器: 活跃目标+待确认卡 idle 无子会话→底栏目标胶囊显示等待你确认（绝非续跑中）；running/waitingOn>0 保持运行中/等待子会话；提交/撤回/过期后恢复`
  - `tests/choices-r50-browser.mjs` :: `R196 缺陷2 桌面1280: 单选模式无障碍——选中项 aria-selected="true" 且 aria-checked="true"，其余 false，点选互斥同步`


### REQ-33：R74 确认卡片「言简意赅 + 按需展开」两层自包含结构（派单 200，待验收 v0.5.2）
- 状态：`active`
- 来源：派单 200（2026-12-24）。用户反馈确认卡片偏短（只有一句话），拍板采纳「言简意赅 + 按需展开」两层自包含决策卡方案：平时一眼扫完重点直接拍板，哪块看不懂点哪块原地展开完整背景或选项利弊，不翻聊天记录、不把默认界面撑成文字墙。独立工作树 `C:\ai-work\sw-r74` 分支 `feat/r74-progressive-choice-card` 基于 `origin/main` v0.5.1 `de41dfbbcc3932168a5ae387f69d8a268605db01`；插件版本保持 `0.5.1`、SDK 保持 `0.22.4`，仅普通推送功能分支待主控验收后授权发版 `v0.5.2`。
- 原始需求：①共享契约 `shared/choices.ts` 新增 `MAX_CARD_DETAIL_LENGTH=2000`、`MAX_ITEM_DETAIL_LENGTH=600`；`choiceCardInputSchema` 新增可选 `detail?: string`（trim、≤2000、支持多行分段、空串按未提供处理或裁剪），`hint` 保持精简导语；`choiceItemSchema` 新增可选 `recommended?: boolean` 与 `detail?: string`（trim、≤600、支持多行分段）；`StoredChoiceCard`/`ChoiceCardView`/`choicesDocSchema`/`server/choices/service.ts` 完整透传持久化，旧已提交/未提交文档缺省无损解析，`choiceInputKey` 旧 multi 无新字段时向后兼容。②问题区默认只显示粗体 `title` 与简短 `hint`（如有）；仅 `view.detail` 非空时在标题/导语下方渲染一行极淡紧凑折叠开关 `▸ 查看背景与依据`（展开 `▾ 收起背景`，带 `accessibilityState={{ expanded }}`），点击原地展开/收起保留换行分段的多行背景正文；未填 `detail` 绝不渲染按钮。③选项/快捷推荐区三模式统一受益：选项默认仅展示选择框/单选圆点 + 短结论 `label` +（`recommended===true`）柔和强调色「推荐」小标签 +（如有 `description`）1 行副文案；有 `item.detail` 时在选项行内提供独立同级轻量触发器 `详情 ▸`（展开 `收起 ▾`），严禁把触发器 `Pressable` 嵌套在选中 `Pressable` 内，点击详情只展开/收起该项详述且绝不改变勾选/单选状态；纯文字问答快捷推荐升级为紧凑推荐条目卡片（左可点主体展示 label+可选推荐标签+1 行 description，点主体把 label 填入下方文字框可微调后提交；右侧独立同级 `详情 ▸` 只展开完整推荐理由、不覆盖输入框）。④滚动与吸底：`PendingChoicesPanel`（顶栏胶囊弹层/手机底抽屉）与 `ChoiceCardSurface` 中同时展开长背景与多个选项详情时，中间内容区平滑纵向滚动、零横向溢出，底部操作按钮栏（提交/取消）始终吸底可见、绝不被挤出可视区；390 触屏下所有可点控件（背景展开、选项主体、独立详情、提交）高度/热区 ≥40；多卡列表折叠标题条仍只展示简短 title。⑤时间线历史卡片（提交/撤回/过期后）保持可读，如有背景或选项详情仍可按需展开回看。⑥`buildChoicePrompt` 与 `request_user_choices` 工具 description 精炼更新：卡片必须自包含且分层填写，title/hint/item.label/item.description 言简意赅、突出结论与核心取舍（默认一眼能选）；前因后果、背景前提与复杂利弊放进默认折叠的卡片 detail（≤2000 字）与选项 detail（≤600 字）；有推荐方案时设 `recommended: true` 并置顶；确保用户点开胶囊不翻聊天记录就能看懂并拍板。
- 验收场景与真实宿主契约：
  1. 共享契约单测：常量 2000/600；卡片 detail 与选项 recommended/detail 可选、trim、多行分段保留、恰限通过超限拒收、空串/纯空白按未提供处理；旧已提交/未提交文档无新字段无损解析，带新字段文档经 `choicesDocSchema`/`deriveChoiceCardView`/`ChoiceService.createCard`/`control get` 完整透传持久化；旧 multi 与 single 指纹不变、新字段不参与指纹。
  2. 真实组件结构：背景默认折叠且仅 detail 非空出现 `▸ 查看背景与依据`/`▾ 收起背景` + `accessibilityState.expanded`，展开保留换行，未填 detail 无按钮；`recommended===true` 才出现「推荐」小标签，description 为单行副文案；三模式下详情触发器与选中/填入区为同级兄弟、整棵组件树零 Pressable 嵌套。
  3. 真实点击流：点击多选/单选选项 `详情 ▸` 仅展开/收起该项详述，勾选/互斥单选/aria-selected 状态不变；点选择区仍正常切换；纯文字问答点独立详情不填入/不覆盖输入框，点推荐条目主体把 label 填入文字框且可继续编辑/提交。
  4. 真实无头浏览器（桌面 1280、390 窄屏，浅/深色）：默认极简高度克制；背景折叠展开换行分段可见；选项详情独立按钮不误改选中态；文字推荐条目为占行宽紧凑卡片（非窄药丸）；同时展开长背景+多个长选项详情后中间滚动容器 `scrollHeight > clientHeight` 且可滚到底，底部提交/取消按钮在视口/弹层/面板/卡片边界内、滚动前后位置稳定；卡片/弹层/页面零横向溢出；390 下所有可点控件高度≥40。
  5. 时间线历史卡：已提交/发送失败摘要中所选项详情可展开，已过期/已撤回/已归档仍只读不渲染选择框/单选框，背景与带 detail 的选项经只读「选项详情回看」可按需展开；多卡折叠标题条仍只显示 title。
  6. 工具与提示词：`buildChoicePrompt`（≤6 行）与 `request_user_choices` 工具 description 明确自包含分层填写、精简摘要、前因后果/利弊入折叠 detail≤2000/≤600、recommended:true 并置顶、无需翻聊天记录即可拍板；既有 R50 提示词语义、旧 multi 行为与 R48/R50/R196 全部门禁零回归。
- 验证级别：`auto`
- 自动化验证：
  - `tests/choices/r74-contract.test.ts` :: `R74 契约: 导出 MAX_CARD_DETAIL_LENGTH=2000 与 MAX_ITEM_DETAIL_LENGTH=600`
  - `tests/choices/r74-contract.test.ts` :: `R74 契约: 卡片 detail 可选、trim、支持多行分段；≤2000 通过、2001 拒收；空串按未提供处理`
  - `tests/choices/r74-contract.test.ts` :: `R74 契约: 选项 schema 新增可选 recommended/detail（trim、多行分段、≤600 通过、601 拒收）`
  - `tests/choices/r74-contract.test.ts` :: `R74 契约: 旧文档（已提交/未提交）无新字段无损解析；带 detail/recommended 的新文档完整保留`
  - `tests/choices/r74-contract.test.ts` :: `R74 契约: choiceInputKey 旧 multi 指纹向后兼容，新字段不参与指纹`
  - `tests/choices/r74-contract.test.ts` :: `R74 提示词: buildChoicePrompt 明确自包含分层填写、精简摘要、折叠 detail 上限与 recommended 置顶`
  - `tests/choices/r74-contract.test.ts` :: `R74 工具/服务: request_user_choices 描述分层约束；服务完整透传持久化新字段并返回视图`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: 详情触发器与选中/填入区为同级兄弟，三模式均严禁 Pressable 嵌套`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: 背景默认折叠，仅 detail 非空时渲染 ▸ 查看背景与依据；点击原地展开保留换行与 expanded，未填 detail 绝不渲染按钮`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: recommended===true 才渲染柔和「推荐」小标签，description 为单行简洁副文案`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: 点击选项「详情 ▸」只展开/收起该项详述，绝不改变多选/单选状态；点选择区仍正常切换`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: 纯文字问答推荐条目为紧凑卡片（label+推荐+单行 description），点主体填入 label；点独立详情只展开理由、不覆盖输入框`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: 时间线历史卡（已提交/发送失败/已过期/已撤回）保持可读，背景与选项详情仍可按需展开回看`
  - `tests/ui-structure/r74-choice-card.structure.test.tsx` :: `R74 结构: 紧凑布局（390xp）背景开关/详情按钮/选项/提交按钮触摸热区≥40，且带 maxHeight 时卡片保持 minHeight:0 可收缩`
  - `tests/choices-r74-browser.mjs` :: `R74 桌面1280: 默认极简——仅标题+简短导语+推荐小标签+单行副文案；background/选项详情默认折叠，无详情项无按钮`
  - `tests/choices-r74-browser.mjs` :: `R74 桌面1280: 背景折叠开关 ▸ 查看背景与依据 ↔ ▾ 收起背景（aria-expanded），原地展开保留换行分段，再点收起`
  - `tests/choices-r74-browser.mjs` :: `R74 桌面1280: 选项独立「详情 ▸」只展开/收起该项详述，绝不改变当前勾选/单选态；点选择区仍正常勾选`
  - `tests/choices-r74-browser.mjs` :: `R74 桌面1280: 同时展开长背景+多个长选项详情——中间内容区可滚动、底部提交/取消吸底在视口内、零横向溢出`
  - `tests/choices-r74-browser.mjs` :: `R74 桌面1280: 纯文字问答推荐条目升级为紧凑卡片——label+推荐+单行 description；点主体填 label，点独立详情只展开理由不覆盖输入框`
  - `tests/choices-r74-browser.mjs` :: `R74 桌面1280: 时间线历史卡（提交/过期）保持可读，背景与选项详情仍可按需展开回看`
  - `tests/choices-r74-browser.mjs` :: `R74 390窄屏: 默认精简、背景/选项详情可点开、推荐标签可见；所有可点控件热区≥40且零横向溢出`
  - `tests/choices-r74-browser.mjs` :: `R74 390窄屏: 同时展开长背景+多个长选项详情——中间可纵向滚动、底部提交/取消吸底始终在视口内、零横向溢出`
  - `tests/choices-r74-browser.mjs` :: `R74 390窄屏: 纯文字问答推荐条目卡片——点主体填入 label、点独立详情只展开理由不覆盖输入框，控件热区≥40且零横向溢出`
### REQ-34：R78 PC 目标胶囊悬停收敛为极简短标题 + 桌面目标面板对齐移动端清爽卡片风格（派单 207-A，2026-12-24 用户新需求）
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 207-A R78）——用户原话「pc上的目标面板要按照移动端风格做」且明确「悬停不必展示这个面板」，附 PC 截图：悬停目标胶囊时宿主把 `ComposerPill.title` 渲染成盖满半屏的未渲染 Markdown/Markdown 纯文本暗灰 tooltip。
- 原始需求：R78 用户新需求（原话「pc上的目标面板要按照移动端风格做」且明确「悬停不必展示这个面板」）：①取消悬停大框——在 `index.client.tsx` 与 `client/goal/goal-view.ts` 把传给 `ComposerPill` 的 `title` 收敛为极简短标题（`会话目标` 或 `会话目标 · <短状态>`，如 `会话目标 · 运行中`/`会话目标 · 等待你确认`/`会话目标 · 等待重试`，≤24 字），绝不再把整篇 `doc.text`/Markdown 原文/原因/日期/次数拼进 `ComposerPill.title`，对齐需求胶囊 `title:"需求清单"` 的克制风格；若保留纯无障碍摘要函数 `goalPillAccessibilityLabel` 也不得将长正文作为 `ComposerPill.title`；②PC 点击目标面板对齐移动端风格——桌面 `GoalPanel` 宽 420–440px（取 432，受 `maxWidth:"72vw"` 约束）、与移动端一致的留白/字号/按钮高度与视觉层次、顶部固定状态与暂停继续/清除操作栏+1px分隔线+中间官方 Markdown 独立滚动+底部元信息行，保持双态测高契约零回归；③全屏编辑屏与只读三段骨架零回归。
  1. **根治①（取消悬停大框）细则**：在 `index.client.tsx` 与 `client/goal/goal-view.ts` 中，将传给 `ComposerPill` 的 `title` 收敛为极简短标题（`会话目标` 或 `会话目标 · <短状态>`），绝不再把整篇 `doc.text`/Markdown 原文拼进 `ComposerPill.title`；对齐需求胶囊 `title: "需求清单"` 的克制风格。若仍保留纯无障碍摘要函数 `goalPillAccessibilityLabel`，仅供面板/测试等辅助使用，不得作为 `ComposerPill.title` 触发悬停大面板。
  2. **根治②（PC 点击目标面板对齐移动端风格）**：核对 `client/goal/goal-panel.tsx`（以及移动端 `compact=true` 与桌面 `compact=false` 的差异），把桌面端点击打开的 `GoalPanel` 统一对齐移动端清爽卡片风格——更舒适的桌面宽度（420–440px，取 432px，并受 `maxWidth:"72vw"` 约束，560px 窄桌面视口实测收至 403.2px）、与移动端一致的清爽留白/字号/按钮高度与视觉层次（水平 12、底部 8、gap 8；状态/按钮/元信息字号≥13；按钮 `minHeight:36`、竖向留白 8、圆角 6、1px 描边）、顶部固定状态与「暂停/继续」「清除」操作栏 + 1px 分隔线 + 中间官方 `<Markdown>` 独立滚动正文区 + 底部元信息行；保持双态测高契约（`goal ? flex:1 : flexShrink:1`、`ScrollView` 不设 `flexGrow:1`、`contentContainerStyle` 仅 `paddingBottom:4`）零回归。
  3. 全屏 `GoalEditScreen`/`GoalEditor`（Command Center 设置目标）行为与 SW-1 防丢草稿不变；暂停/继续/清除二次确认与只读三段骨架零回归。
- 验收场景与真实宿主契约：
  1. 真实宿主 `ComposerPill` 把 `title` 同时作为无障碍标签与悬停 tooltip（tests/browser-host.jsx 的 `aria-label={title}` 忠实复现）；目标正文无论多长、是否 Markdown、是否 AI 自启，`title` 只能是对应运行时短状态词映射的 `会话目标 · <短状态>`，不得出现 `###`、正文摘要、原因、日期或「AI 根据你的消息启动」。可见 `label` 仍为 `goalPillLabel` 短状态（等待重试为本地时间+续跑）。
  2. 桌面 `GoalPanel` 在 1280 浅/深色下宽 432px、`maxWidth` 为 72vw、字号/按钮高度/留白与 390px 移动端一致；浅/深主题真实切换、长 Markdown 正文块级渲染并在中间 ScrollView 独立滚动、顶部操作栏与底部元信息固定不裁切；403.2px 约束实测生效；`!goal` 加载态桌面/移动端均 `flexShrink:1` 无 `flex:1` 塌陷。
  3. 证据：红基线旧代码 `tests/browser.mjs` 在 R57-P1 实测 `aria-label='目标，网络超时 · 2026-12-24 11:06 重试 · 短目标：…'` 与期望 `会话目标 · 等待重试` 不符（`artifacts/self-check-204/fix-207a/logs/red-207a-r78-browser.log`）；旧 UI 结构 4 红（`red-207a-r78-structure.log`）；修后结构 43/43、真实无头浏览器 72 checks 全 PASS，截图落盘 `artifacts/self-check-204/fix-207a/screenshots/`：`r78-desktop-light-1280.png`、`r78-desktop-dark-1280.png`、`r78-goal-panel-light-1280.png`、`r78-goal-panel-dark-1280.png`、`r78-mobile-390-light.png`、`r78-goal-panel-mobile-390.png`、`r78-goal-pill-light-1280.png`、`r78-goal-pill-dark-1280.png`、`r78-goal-pill-mobile-390.png` 与 `r78-evidence.json`（胶囊 title/label、面板几何/字号/按钮高度对比）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/ui-structure/goal.structure.test.tsx` :: `R78 胶囊 title 收敛`
  - `tests/ui-structure/goal.structure.test.tsx` :: `R78 桌面 GoalPanel 对齐移动端卡片`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPanel：桌面 R78 卡片宽 432`
  - `tests/ui-structure/goal.structure.test.tsx` :: `GoalPill 胶囊（R57/R78）`
  - `tests/browser.mjs` :: `R78 真实无头浏览器`
  - `tests/browser.mjs` :: `R57追加-P1/R78 等待重试胶囊`
  - `tests/browser.mjs` :: `R57-P2 汇总`

### REQ-35：派单 207-A 阶段二根治——R50×R57 答卡身份、缺省动作语义、锁外发送/超时、节流与淘汰边界、远端迟到句柄、底线抬升与邮箱/SDK logger（S-01～S-06 / C-03 / C-04）
- 状态：`active`
- 来源：权威审计 `artifacts/self-check-204/audit-205-a.md` S-01（必修）、S-02（建议必修）、S-03（高价值）、S-04/S-05/S-06（可选优化）、C-03/C-04（底线抬升与现时态）；用户派单 207-A。
- 原始需求：派单 207-A 阶段二集中根治 S-01～S-06 / C-03 / C-04：S-01 唯一身份识别只认 `session-workbench:goal-continue:` 与 `session-workbench:goal-relay:`（不认 `session-workbench:choices:`），用户答卡按真实用户主动交互回合处理（不置 autoTurn、不累计续跑/无进展计数，清零进度并清除可恢复阻碍，手动暂停仍不被解除）；S-02 在 `shared/choices.ts` 建唯一权威 `actionSubmitsSelections(action)` 统一前后端省略口径（主要动作默认提交、次要动作默认不提交）；S-03 `ChoiceService.submit` 将 `send()` 移出元数据事务锁，两阶段落盘+锁外有界超时发送+失败短事务回写 `sendFailed:true` 保留 submission 与幂等 messageId；S-04 warning 节流键 `${agentId}:${cardId}` 且有界 256、S-05 过期未提交卡纳入 MAX_CARDS 淘汰候选、S-06 `hosts.client` 3s 超时后迟到 routed API 立即 dispose；C-03 `requirements.paseo` 抬至 `>=0.22.4`、同步共享门禁/连接模板、删 `guardMainSession` 的 `agents.get` 死分支与旧措辞；全部 `redactPrivateText`/`formatDisplayError` 出口遮蔽普通邮箱；自建 `createLeanHostClient` 注入 `createSanitizedSdkLogger`；`OVERVIEW.md` 增 `### Unreleased` 且版本号保持 0.5.2。
  1. **S-01 细则**：唯一身份识别只认 `session-workbench:goal-continue:` 与 `session-workbench:goal-relay:`；用户答卡（`session-workbench:choices:*`）按真实用户主动交互回合处理——不置 autoTurn、不累计续跑/无进展计数，清零进度并清除可恢复阻碍（手动暂停仍不被解除）。
  2. **S-02**：`shared/choices.ts` 唯一权威 `actionSubmitsSelections(action)`；显式布尔优先，省略时主要动作默认提交、次要动作（secondary）默认不提交；schema 归一化/服务端校验/客户端禁用与载荷共用，前后端与旧持久化卡一致。
  3. **S-03**：`ChoiceService.submit` 将 `send()` 移出 metadata 事务锁——阶段 1 短事务落盘提交态后立即释放锁；锁外有界超时发送；失败/超时进短事务标记 `sendFailed:true`（保留已有 submission 不回退 pending、幂等 messageId 不变、重试同号）；慢/挂 send 不阻塞同会话目标/需求写入。
  4. **S-04/S-05/S-06**：warning 节流键 `${agentId}:${cardId}` 且有界 256、dispose 清空；过期未提交卡纳入 `MAX_CARDS` 淘汰候选、活跃未过期待确认卡永不淘汰；`hosts.client` 3s 超时后迟到 routed API 立即 `dispose()`。
  5. **C-03/C-04**：`requirements.paseo` 抬至 `>=0.22.4` 并同步共享门禁/连接模板；删除 `guardMainSession` 的 `agents.get` 死分支与 0.22.4「旧宿主」措辞；全部 `redactPrivateText`/`formatDisplayError`/`sanitizeText`/`sanitizeError` 出口遮蔽普通邮箱（含句末标点紧邻形态）；自建 `createLeanHostClient` 注入共享 `createSanitizedSdkLogger`。
- 验收场景与真实宿主契约：
  1. 忠实 `R57FakeHost`（`messageId.startsWith("session-workbench:")` 投影与真实 0.22.4 宿主一致）+ 真实 `GoalEngine`/`MetadataTransactionManager`：活跃目标连续 3 次纯文本答卡 `noProgressCount` 恒 0、无 `autoTurn`、无 `no_progress`；`goal-continue/goal-relay` 仍累计无进展；真实用户消息与答卡均清除 `no_progress`/`turn_failed` 阻碍并清零计数；暂停不被答卡解除。
  2. `ChoiceService`/`ChoiceStore`/真实 `MetadataTransactionManager`：慢 send 挂起期间同 agent 目标 + 需求写入在 send 释放前完成；在途重复提交只发送一次且首写获胜；挂死 send 有界超时返回 `send_failed` 保留 submission，重试同 messageId 恢复，迟到 reject 零未处理拒绝；跨会话同 `c-1` 首次失败各自告警且邮箱/凭据脱敏；300 个不同键后节流表稳定 256 并淘汰最旧键；22 张含 5 张过期未提交+17 张活跃卡创建新卡后淘汰 3 张最旧过期卡、活跃卡全保留；全活跃超限时绝不淘汰活跃卡。
  3. 远端探针：真实 `evaluateRemoteWait` 在 `hosts.client` 超过 3s 未返回时 fail-closed `childrenUnknown`，迟到 resolve 后 `dispose` 恰好 1 次、不再查询；快速路径用完即释放 1 次。
  4. 真实浏览器：`choices-r50-browser.mjs` 新增 S-02 桌面 1280 回归——省略 `submitsSelections` 的缺省主动作勾选后提交携带所选；缺省次要动作（暂不决定）多选零勾选与文本空回答均可提交并关闭面板（旧代码红→修后 15/15）。
  5. 收口：`sync-gates --check --repos session-workbench,paseo-island-reporter` PASS；`guardMainSession` 源码无 `agents.get` 分支；共享 SDK logger 与 213-M 共享母版统一邮箱遮罩断言通过（派单 215-B 已移除 207-A 本地残余邮箱正则兜底，`sanitizeText`/`sanitizeError`/`formatDisplayError` 与 wake-bootstrap 自定义 sink 全部只经唯一共享母版）。
  6. **217-M 续同步与五类边界强回归（派单 218-B）**：`sync-gates --apply --repos session-workbench` 将 `shared/private-text-redaction.ts`（SHA-256 `dbf9a776…`）与 353 条向量同步为 217-M 根治版。`redactPrivateText(input,{redactEmails:true})`、`sanitizeText`、`sanitizeError(new Error(input))`、`formatDisplayError(new Error(input))` 精确输出并幂等：`SMTP rejected alice@example.com-please` → `SMTP rejected [邮箱已隐藏]-please`；`alice@example.中国`、`alice&bob@example.com`、`"alice ops"@example.com` → `[邮箱已隐藏]`（展示前缀 `操作失败：`）；`联系 alice@例子.公司失败` → `联系 [邮箱已隐藏]失败`，尾词「失败」绝不被吞；`icon@2x.webp`、`left-pad@1.3.0-rc` 及句内形态原样保留。`tests/shared/fix-215b-email-master.test.ts` 两条 218-B 强回归绑定如下。
  7. **220-M 定稿母版同步与五类边界强回归（派单 220-B 阶段二）**：`sync-gates --apply` 将 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 444 条 `tests/shared/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）同步为 220-M 定稿版；当前向量计数 444 条，215/217/218 历史条目数字保持原样。`redactPrivateText`/`sanitizeText`/`sanitizeError`/`formatDisplayError` 对引号内含 @ 的 `"alice@example.com"@example.org`、域字面量 `user@[192.168.1.1]`、真实 `.mov` 后缀 `alice@example.mov` 整封遮为 `[邮箱已隐藏]`（展示前缀 `操作失败：`）；新增已委派中文 TLD `alice@example.网站优化` → `[邮箱已隐藏]优化` 保留尾词「优化」；资源名 `clip@2x.mov` 原样保留不误遮；全部精确输出并幂等。`tests/shared/fix-215b-email-master.test.ts` 两条 220-M 强回归在旧副本红基线 6/8、同步后定向 8/8 绿，绑定如下。
  8. **224-M 正式母版续同步与默认遮蔽收紧回归（派单 224-C）**：`sync-gates --apply --repos`（仅本批五仓）将 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 475 条 `tests/shared/path-redaction-vectors.json`（SHA-256 `728c3557…`）同步为 224-M 正式母版；该轮向量计数 475 条（原 444 条追加 31 条 `d224-*`，历史条目数字保持原样；**当前计数已随 228-M 增至 487 条，见验收项 9**）。契约改为默认遮蔽、仅放行三类整域名例外（资源扩展名、数字密度资源名、完整版本号）；混写变音符/组合符 IDN、版本前缀真实 TLD、预发布词表外真实 TLD（`dev`/`next`/`zip` 等）与 `com1`/`co1m`/`com2024年` 数字尾标签整封遮为 `[邮箱已隐藏]`（展示 `操作失败：[邮箱已隐藏]`）并保留句末标点、词缀与正文词；完整版本 `pkg@2.0.0-beta.1`/`pkg@1.3.0-rc`、资源扩展名 `report@example.docx`/`icon@example.woff2`、数字密度资源 `clip@2x.mov`/`data@2x.map`、常见非地址令牌 `pkg@1.2.3`/`actions/checkout@v4.1.1` 及非邮箱形态 `alice@example.c`/`alice@example.com1.2` 原样保留，无新增业务日志误伤。`tests/shared/fix-215b-email-master.test.ts` 两条 224-M 强回归经共享母版与 `redactPrivateText`/`sanitizeText`/`sanitizeError`/`formatDisplayError` 精确断言并幂等，同步后的母版上定向与全套门禁均通过；既有测试期望零变更，无需适配旧断言；绑定如下。
  9. **228-M 母版精准同步（PEM 私钥整块脱敏 + SDK 诊断日志默认 `mode:"all"`；派单 226 阶段二，v0.5.7）**：仅执行 `node scripts/sync-gates.mjs --apply --repos session-workbench`（严禁全局 `--apply`），实际内容变化仅三项共享模板：`shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，同步后完整 `13a1fb2628dfe8560e439c0331f41fac309b2d61801c3f612d5d7a80b76587e`，103810B）、`server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`，48854B）、`tests/shared/path-redaction-vectors.json`（**487 条**，SHA-256 `a494b1f3…`，133830B）；其余门禁/发布脚本被 --apply 以同内容重写但 Git 无差异，`package.json` 未改。母版新增：PEM 私钥块（`-----BEGIN <TYPE> PRIVATE KEY-----` / `PGP PRIVATE KEY BLOCK` 等，含 CRLF、JSON 转义换行、不足 32 字末行、未闭合截断 fail-closed）整块替换为单个占位符，证书/公钥不误伤；共享 `createSanitizedSdkLogger` 默认 `pathMode:"all"`——主目录路径→`~`，其余 POSIX/Windows/自定义盘符/UNC 绝对路径→`[路径已隐藏]`，凭据含 PEM→`<REDACTED>`、邮箱→`[邮箱已隐藏]`，仅显式 `pathMode:"home"` 才保留旧非主目录诊断路径；`redactAndCapLog` 公开默认 `mode:"home"` 兼容契约不变。本仓核实：`tests/shared/path-redaction-vectors.test.ts` 原下限 237 不因 487 失败但已陈旧，更新注释/下限为 487 并纳入 `d228m-*`；新增 `tests/shared/fix-228m-master.test.ts` 三条强回归（同步后的母版上先跑定向 3/3 通过），锁定三真实出口的 PEM 整块单占位/前后文保留/幂等/证书保留、SDK logger 默认 all 隐藏全部绝对路径及显式 home opt-in、487 条与三模板 LF 字节一致。全套门禁（typecheck、build:check、check-host-compile --managed-install、全量 npm test 含 verify:ui、check-requirements、check-docs、check-log-sanitize、sync-gates --check --repos session-workbench 0 violations）经 `suite-lock.mjs` 串行通过后，普通提交推 `origin dev`，再由原版 `scripts/release.mjs 0.5.7` 零绕过发布 v0.5.7 并原子推送 dev/main/tag，仅升级公司-pc 的 `session-workbench`；证据 `artifacts/self-check-204/r82-popover-anchor/release/`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/shared/fix-228m-master.test.ts` :: `228-M PEM 私钥整块脱敏：sanitizeText / sanitizeError / formatDisplayError 将多行 PEM 整块替换为单个占位符并保留前后文，幂等且不误伤证书`
  - `tests/shared/fix-228m-master.test.ts` :: `228-M SDK 诊断日志默认 mode=all：createSanitizedSdkLogger 未传 pathMode 时隐藏全部绝对路径（POSIX/Windows/UNC），主目录→~、凭据含 PEM→<REDACTED>、邮箱遮蔽；显式 pathMode=home 才保留非主目录诊断路径`
  - `tests/shared/fix-228m-master.test.ts` :: `228-M/229-1 同步清单：本仓向量夹具为 560 条（原 487 + 73 条 d229-*）且含 d228m-* PEM 整块/证书对照向量，同步后的母版文件与模板字节一致（LF 归一）`
  - `tests/shared/path-redaction-vectors.test.ts` :: `path-redaction anchor: full-width punctuation hard boundary keeps guidance (win-cjk-guidance)`
  - `tests/shared/path-redaction-vectors.test.ts` :: `path-redaction anchor: long prefix crosses the cap boundary with no fragment (win-unquoted-space)`
  - `tests/goal/r57-r50-cross.test.ts` :: `S-01 红绿基线`
  - `tests/goal/r57-r50-cross.test.ts` :: `S-01 对照`
  - `tests/goal/r57-r50-cross.test.ts` :: `S-01 阻碍恢复`
  - `tests/goal/r57-r50-cross.test.ts` :: `S-01 暂停保护`
  - `tests/choices/audit-s02-defaults.test.ts` :: `S-02 契约`
  - `tests/choices/audit-s02-defaults.test.ts` :: `S-02 schema 归一化`
  - `tests/choices/audit-s02-defaults.test.ts` :: `S-02 服务端多选`
  - `tests/choices/audit-s02-defaults.test.ts` :: `S-02 服务端文本`
  - `tests/choices/audit-s02-defaults.test.ts` :: `S-02 服务端旧文档兼容`
  - `tests/choices-r50-browser.mjs` :: `派单207-A S-02 桌面真实浏览器`
  - `tests/choices/audit-s03-hardening.test.ts` :: `S-03 对抗`
  - `tests/choices/audit-s03-hardening.test.ts` :: `S-03 并发幂等`
  - `tests/choices/audit-s03-hardening.test.ts` :: `S-03 有界超时与失败回写`
  - `tests/choices/audit-s03-hardening.test.ts` :: `S-04 warning 节流键含 agentId`
  - `tests/choices/audit-s03-hardening.test.ts` :: `S-04 warning 节流表有界`
  - `tests/choices/audit-s03-hardening.test.ts` :: `S-05 MAX_CARDS 淘汰`
  - `tests/goal/audit-s06-remote-probe-dispose.test.ts` :: `S-06 超时后迟到路由 API 立即释放`
  - `tests/goal/audit-s06-remote-probe-dispose.test.ts` :: `S-06 正常快速路径`
  - `tests/shared/audit-r207a-email-logger.test.ts` :: `R207A 邮箱横扫`
  - `tests/shared/audit-r207a-email-logger.test.ts` :: `R207A SDK logger`
  - `tests/shared/audit-r207a-email-logger.test.ts` :: `R207A 自建 lean client`
  - `tests/shared/fix-215b-email-master.test.ts` :: `215-B SW (229-1 U1): shared master masks sentence-final/Markdown/ASCII-suffix spans with closed delimiters`
  - `tests/shared/fix-215b-email-master.test.ts` :: `215-B SW: sanitizeText/sanitizeError/formatDisplayError mask alice@example.com. forms through the sole shared master`
  - `tests/shared/fix-215b-email-master.test.ts` :: `215-B SW (229-1 U2): @2x asset names are masked; exact P2 package left-pad@1.3.0-rc stays readable`
  - `tests/shared/fix-215b-email-master.test.ts` :: `215-B SW: 0–220 char prefix scan keeps the 200-char cap and never leaks alice@example.com. fragments`
  - `tests/shared/fix-215b-email-master.test.ts` :: `218-B SW: 217-M master masks hyphen-suffix, IDN, ampersand and quoted-local emails with exact boundaries`
  - `tests/shared/fix-215b-email-master.test.ts` :: `218-B SW (229-1 U2): asset multipliers are masked; exact P2 left-pad@1.3.0-rc stays readable through production funnels`
  - `tests/shared/fix-215b-email-master.test.ts` :: `220-M SW: quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD are masked exactly and idempotently through production funnels`
  - `tests/shared/fix-215b-email-master.test.ts` :: `220-M SW (229-1 U2): clip@2x.mov resource multiplier is masked and idempotent through SW production funnels`
  - `tests/shared/fix-215b-email-master.test.ts` :: `224-M SW: mixed IDN, version-prefixed real TLD and digit-suffix labels are masked whole and idempotently through production funnels`
  - `tests/shared/fix-215b-email-master.test.ts` :: `224-M SW (229-1 U2): asset/non-P2 forms are masked; exact P2 versions/coordinates stay readable through production funnels`
  - `tests/shared/host-install-manifest.test.ts` :: `派单154-B R53 宿主安装契约`


### REQ-36：R79 需求清单程序守卫彻底根治——顺序提醒触达面、确定性分批提醒与未闭索引活跃提醒透传（派单 210，待主控验收后独立发版 v0.5.4）
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 210 / R79；基线 dev v0.5.3 `493eac5435ef51542e0666d17e3d779b7a5348af`，独占可写 `session-workbench` 的 `dev` 分支，仅普通推送 `origin/dev` 待主控验收后独立发版 v0.5.4；本派单不改版本号 `0.5.3`、不动 `main`、不打 tag、不跑 `release.mjs`、不装机）。
- 原始需求：用户实测发现已有 `large` 大需求处于 `in_progress` 时，中途新来一个 `small` 小需求并被标为 `pending` 或放进大任务的 `batch`，当前插件程序层返回 `nudges: []` 未拦住，导致小需求被大任务批次拖延。用户要求从插件程序层彻底根治，保持完全确定性、零 AI 判断、排序稳定、总条数上限清晰且关键提醒不被挤掉：① **顺序提醒**：已有较大需求在 `in_progress` 时，当次 `requirement_upsert` 新增更小可推进 `pending`、把已有 `pending` 的 `size` 改小、取消阻塞/解除依赖（含显式清空或依赖关闭自动解除）或把状态置回 `pending` 产生更小可推进候选，必须当次立即弹「顺序提醒」，点名更小需求编号，要求立刻并行开始、不要叠在大需求上等待；仅给已在办大需求补一句进展 `remaining`、未触碰更小可推进候选时不无故重复轰炸，但 `requirement_list` 仍按全量清单评估所有顺序不合理项。② **分批提醒**：同一个非空 `batch` 下存在 ≥2 条未关闭（open，含 pending/in_progress/waiting 且未并入）需求，同时含 `small` 与 `large`（size 排名极差 ≥2），或含两个及以上不同非空 `area`（去首尾空白、忽略大小写）时，程序确定性产生「分批提醒」，在 `requirement_list` 与涉及该 `batch` 的 `requirement_upsert` 中均生效；文案点名批次名与冲突条目编号，明确要求「将更小或独立模块的需求清空/拆出该 batch，先完成先发版关闭，不要被大任务拖住」。同插件同 `area` 且大小相近（small+small、medium+medium、small+medium）的合理编批不得误报，已关闭/已取消/已并入项不参与告警。③ **未闭索引透传**：每轮系统提示词 `<session-requirements-open>` 末尾，当 `computeRequirementNudges(items)` 非空时追加紧凑的「待处理提醒：」短行（最多 3 条，每条含前缀 ≤220 字符、严格单行），同步呈现当前活跃的顺序提醒/分批提醒/依赖已解除/缺 `doneWhen`；`nudges` 为空时完全不增加任何多余行，保持既有索引精简风格与零噪声。④ `agent-tools.ts` 的规则文案（规则 6 / 规则 8，以及仅 list / 仅 upsert 的分支）与工具描述同步「分批提醒」「先完成先发」「清空/拆出」口径，规范总长度仍不超过既有上限。
- 验收场景与真实宿主契约：
  1. **顺序提醒纯函数**：`computeRequirementNudges(items, options)` 扩展 `candidateChangedIds`（本次实际新产生或进一步改小的可推进 pending 候选）与 `touchedBatchNames`（本次 upsert 涉及的批次）。既有 large/medium `in_progress` 目标未被本次标为 `in_progress` 时，仅当最终为 pending 且可推进、size 严格更小、且编号在 `candidateChangedIds` 中才弹提醒，点名目标与本次更小候选，文案含「已在 in_progress」「立即并行」「不要叠在大需求上等待」；仅传入 `candidateChangedIds` 的纯函数调用同口径，不伪装成本次新标 `in_progress`。仍被阻塞或 `waiting` 的候选不触发；只改大需求 `remaining` 时服务端不把未触碰的既有小 pending 放入候选集合，因此当次零重复顺序提醒，而全量 `computeRequirementNudges(items)` 与 `requirement_list` 仍报告。
  2. **顺序提醒服务层**：真实 `RequirementService.upsert`/`requirement_list`（官方工具入口与落盘 metadata）回归：已有 large `in_progress` 时新建 small pending、已有 pending 从 large 改小为 small、显式 `blockedBy: []` 解阻、被等需求 `done` 触发自动解除并同时保留「依赖已解除」、小需求从 `waiting` 置回 `pending`，五种当次 `requirement_upsert` 均必弹顺序提醒；只给在办大项补 `remaining` 当次不重复，`requirement_list` 仍报告；提醒不改变原有排序、状态与落盘字段。
  3. **分批提醒纯函数**：只按 `isOpenRequirement` 统计未关闭项；同一非空 `batch`（去首尾空白后精确分组）≥2 条且 size 排名极值差 ≥2 或非空 `area` 去空白小写后 ≥2 个不同值即触发，同一 batch 只出一条；同 area 的 small+small、medium+medium、small+medium、medium+large 不误报，缺失/纯空白 area 不计跨 area，缺失/纯空白 batch 不参与，done/cancelled/merged(cancelled+mergedInto) 均不参与；大小悬殊与跨 area 同时命中合并为一条并保留两类原因；文案含「分批提醒：」、批次名、相关开放条目编号（最多列 8 条，超出标总数）、size 与 area 信息，以及「将更小或独立模块的需求清空/拆出该 batch」「先完成先发版关闭」「不要被大任务拖住」。
  4. **提醒优先级与长度边界**：默认 `limit=3`，顺序提醒与分批提醒为高优先类别并交替保留名额（顺序→分批轮转），仅当二者耗尽后才补入依赖已解除与缺 `doneWhen`；多条顺序提醒不会把分批提醒挤出，顺序+分批+doneWhen 可同时各占 1 条，`limit=2` 保留顺序与分批，`limit=0` 为空，重复调用结果全等且不修改入参。`formatOpenRequirementsIndex` 复用同一 `computeRequirementNudges(items)`，仅活跃提醒非空时在条目/溢出指引之后、闭合标签之前逐条追加 `待处理提醒：<单行>`，每行含前缀长度 ≤ `OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS=220`，长标题（160 字）、80 字批次名、80 字 area 与 10 条超大批次下仍单行且有界；无活跃提醒时输出与既有精简格式逐字一致、零新增行。
  5. **规则文案单一权威**：`buildRequirementChecklistPrompt` 两工具齐备 1046 字、仅 upsert 869 字、仅 list 272 字（均 ≤ R66 既有上限 1046/869/273）；规则 6 明确「大小悬殊或跨area不得同batch→同时开发，先完成先发」，规则 8 明确「分批提醒→清空/拆出更小或独立模块，先完成先发版关闭」，仅 list 分支也说明分批提醒先完成先发；`requirement_list`/`requirement_upsert` 工具描述同步四类提醒（顺序/分批/依赖已解除/缺 doneWhen）与拆批口径，同时保留既有合并、同插件同批、当前批/下一版等断言。
  6. **服务端分批与防噪声**：`requirement_upsert` 仅对本次实际涉及（创建、显式更新、合并恢复/改指、依赖自动解除的等待者所属，含变更前与变更后）的非空 batch 评估分批提醒；冲突批次内新增/改小/跨 area/改回 open 当次必弹并落盘，之后仅改无关 batch 的条目零分批噪声，`requirement_list` 始终全量报告所有冲突批次；已关闭项被忽略，关闭冲突中的小项后当次与后续 list 的分批提醒消失；同 area 大小相近合理编批在 upsert 与 list 均零误报，新增不同 area 的同批中项后当次立即提醒且点名全部开放冲突编号。
  7. **先红后绿与门禁证据**：在未改生产代码的旧 v0.5.3（`493eac54`）上先新增 `tests/requirements/r79-guards.test.ts` 并运行：25 条中 20 红 5 绿（5 条绿均为防误报/零噪声/不重复对照，20 条新守卫与规则断言全部红），红基线日志 `artifacts/self-check-204/fix-210/red-r79.log`（不入 Git）。实现后 R79 25/25 绿、`r66-prompt.test.ts` 8/8 绿、全量 `test:vitest` 22 文件 278/278 绿；旧 `r67-merge-batch` 中仅一条表达旧版「同批 small+large 的 nudges 为空」的断言按 R79 新口径加强为「sameArea 仍不占 nudges，但该混批当次仅弹一条分批提醒」。全套门禁经 `suite-lock.mjs` 串行执行，日志落盘 `artifacts/self-check-204/fix-210/`（不入 Git），本派单仅提交并普通推送 `origin/dev`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirements/r79-guards.test.ts` :: `R79 顺序提醒：已有大需求在办，本次新建 small 可推进 pending 立即弹提醒并点名新需求`
  - `tests/requirements/r79-guards.test.ts` :: `R79 顺序提醒：已有 pending 条目改小为更小尺寸后立即提醒（large→small / medium→small）`
  - `tests/requirements/r79-guards.test.ts` :: `R79 顺序提醒：解阻后的可推进小 pending 当次提醒；仍被阻塞或 waiting 不误报`
  - `tests/requirements/r79-guards.test.ts` :: `R79 顺序提醒：只给在办大需求补进展不重复轰炸，requirement_list 全量视角仍报告`
  - `tests/requirements/r79-guards.test.ts` :: `R79 分批提醒：同 batch 混入 small+large 未关闭需求立即点名批次冲突编号并给出拆批口径`
  - `tests/requirements/r79-guards.test.ts` :: `R79 分批提醒：同 batch 跨不同非空 area（忽略大小写与首尾空格）立即提醒，不靠大小悬殊`
  - `tests/requirements/r79-guards.test.ts` :: `R79 分批提醒：同 area 且 small/small、medium/medium、small/medium、medium/large 合理编批不误报`
  - `tests/requirements/r79-guards.test.ts` :: `R79 分批提醒：已关闭、已并入、缺失或空白 batch 均不参与混批告警`
  - `tests/requirements/r79-guards.test.ts` :: `R79 分批提醒：大小悬殊与跨 area 同时命中只生成一条提醒且信息完整`
  - `tests/requirements/r79-guards.test.ts` :: `R79 提醒上限：多条顺序提醒不挤掉分批提醒，默认最多 3 条且结果确定`
  - `tests/requirements/r79-guards.test.ts` :: `R79 提醒上限：顺序、分批、doneWhen 同时活跃时均保留，limit 截断仍优先高优先类别`
  - `tests/requirements/r79-guards.test.ts` :: `R79 未闭索引：有活跃顺序与分批提醒时末尾追加「待处理提醒：」短行，最多 3 条`
  - `tests/requirements/r79-guards.test.ts` :: `R79 未闭索引：依赖已解除与缺 doneWhen 活跃时同样透传且每条严格单行`
  - `tests/requirements/r79-guards.test.ts` :: `R79 未闭索引：无活跃 nudges 时零多余行，输出与既有精简格式逐字一致`
  - `tests/requirements/r79-guards.test.ts` :: `R79 未闭索引：超长标题、超大批次与长 area 下提醒仍单行且有严格长度上限`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：已有大需求在办，新来 small pending 当次 upsert 立即弹顺序提醒且 list 同步`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：已有 pending 从 large 改小为 small 当次 upsert 立即弹顺序提醒`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：显式清空 blockedBy 解阻小 pending 当次 upsert 立即弹顺序提醒`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：依赖自动解除的小 pending 当次同时弹顺序提醒与依赖已解除`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：小需求状态置回 pending 当次 upsert 立即弹顺序提醒`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：用户指定优先的大需求放行开工（R92.1）；之后只给在办大需求补 remaining 不重复弹顺序提醒，requirement_list 全量仍报告`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端分批：同 batch 混入 small+large 时 upsert 与 list 立即提醒，已关闭项忽略且关闭后消失`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端分批：同 area 大小相近合理编批不误报；显式把不同 area 新编入同批被 R92.2 拒绝且整批零落盘`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端分批：已有冲突 batch 仅在被本次 upsert 涉及时提醒，无关条目零噪声，list 始终全量报告`
  - `tests/requirements/r79-guards.test.ts` :: `R79 规则文案：工具规范与工具描述统一分批提醒与先完成先发拆批口径，规范总长度仍守既有上限`
  - `tests/requirements/r67-merge-batch.test.ts` :: `同批 small+large 按 R79 仅弹一条分批提醒`


### REQ-37：R80 待确认胶囊直接复用宿主 ComposerPill、橙色只保留图标，顶栏胶囊按重要性排序（派单 221；其中胶囊顺序与批注空 View 摆放已被 R81/REQ-38 取代）
- 状态：`active`
- 来源：用户 iPhone 截图反馈（派单 221 / R80，2026-12-24，基线 `dev` HEAD `2296441`，隔离 worktree `.work/r80-pill` 分支 `feat/r80-pill` 阶段一实现与真实浏览器写测；不改版本号 `0.5.4`、不推送、不合并、不打 tag、不运行发版、不安装或重载插件）。
- 原始需求：用户原话一：“待确认这个胶囊太大了，跟别的胶囊风格要一致，颜色可以保留，而且，我希望更重要的胶囊放在前面。”用户原话二（方案变更）：“这里你有必要非要自绘吗？直接复用本身的胶囊是否更简单？”最终口径（优先于派单最初的“按宿主规格自绘同几何”方案，原自绘对齐改动未落地）：① `client/choices/pending-choices.tsx` 的 `PendingChoicesPill` 直接渲染 `@getpaseo/plugin/client/ui` 的 `ComposerPill`，与需求、目标胶囊写法一致，删掉自绘 `Pressable`/`Text` 与全部尺寸样式；`label` 为「待确认 · N」，0 张仍返回 `null` 彻底隐藏，点击仍打开原 `PendingChoicesPanel`。② 橙色只保留在图标：SDK 0.22.4 的 `icon` 支持组件（`PluginIconProps: { size, color }`），传入 `MessageSquareText` 图标组件，尺寸原样使用宿主传入的 `size`，颜色固定取 `theme.colors.statusWarning`；组件引用按颜色 `useMemo` 稳定，避免每次渲染重新挂载；文字与边框/背景/几何/悬停/按下/打开态/弹层锚定/无障碍全部跟随宿主，不做任何绕过或额外包裹。③ ~~`index.client.tsx` 胶囊注册顺序改为 待确认 → 目标 → 需求 → 批注；批注组件无草稿时仍挂空 View（含编辑器容器）放最后减少前面空隙~~（**该顺序与空 View 摆放已被 R81/REQ-38 取代**：现注册顺序为 待确认 → 批注 → 目标停下位 → 需求 → 目标末位，目标停下时在批注之后需求之前；批注空 View 无草稿时以 `position:'absolute'` 脱离排版不占间距，有草稿时布局照旧；所有清理函数仍由同一 `removers` 完整执行，批注 DOM 标记/Pane 跟踪仍由自身 Ref 驱动，不受注册顺序影响）。④ 只改上述生产文件、对应测试替身/用例与 REQUIREMENTS/OVERVIEW；不改面板、不改其他胶囊、不改 `scripts/` 与其他仓。
- 验收场景与真实宿主契约：
  1. 宿主 0.22.4 真实契约（从本机已装客户端 bundle `D:\software\Paseo\resources\app-dist\_expo\static\js\web\index-dce8ff286672cf877bc45ef7a9c5ed08.js` 只读求值/摘录，模块 2263 `ComposerPill`、2265 `Pill`、350 主题；探针 `artifacts/self-check-204/r80-pill/tools/extract-host-pill-contract.mjs` 与 `host-pill-contract-extracted.json`）：桌面与手机同一 `Pill` 规格——`minHeight 32`、`paddingHorizontal spacing[3]=12`、`paddingVertical spacing[1]=4`、`gap spacing[2]=8`、`borderRadius["2xl"]=16`、`borderWidth[1]=1`、常态背景 `surface1`/悬停或按下或 raised 为 `surface2`、边框 `borderAccent`、图标容器 16×16/图标 `PILL_ICON_SIZE=14`、文字 `fontSize.sm=12` 不设字重与行高且单行省略、`maxWidth 160`/`flexShrink 1`/`minWidth 0`；`ComposerPill` 以 `title?.trim() || label.trim()` 作为可访问名，`icon` 可为 Lucide 名称/内联 SVG/组件（组件收到 `size=14`、`color=foregroundMuted`），打开且仍锚定本胶囊时进入 raised（surface2），桌面 `PluginPopoverSurface(side:"top", align:"start", offset:12)` 锚定到胶囊，compact（手机）仍为底部抽屉。
  2. 组件结构（真实 `PendingChoicesPill` + UI 结构替身）：有待确认卡时恰好渲染一个宿主 `ComposerPill`，`label` 为「待确认 · N」，只传 `icon`/`label`/`onPress`，不传 `title`（宿主默认取 label 作可访问名）、不传 `style`、不自绘 `Pressable`/`Text`/`View`；图标组件对宿主传入的 `size` 原样输出 `MessageSquareText`，忽略宿主默认前景色而取当前主题 `statusWarning`（浅色 `#7b5d39`、深色 `#c09664`）；同一胶囊实例普通重渲染与计数变化时图标组件引用保持同一函数（不重新挂载），主题颜色变化才生成新引用；0 张时返回 `null`；`onPress` 仍以原 `PendingChoicesPanel` 作为弹层内容。
  3. 注册与清理：~~统一入口实际 `addComposerPillItem` 顺序为 `choices-pending` → `session-goal` → `requirement-checklist` → `annotations`~~（**顺序已被 R81/REQ-38 取代**：实际注册顺序为 `choices-pending` → `annotations` → `session-goal-attention` → `requirement-checklist` → `session-goal`；`cleanup()` 仍逐个调用全部解除函数（含全部五个胶囊、附件源、屏幕、Command Center、斜杠命令、时间线渲染器/转换器、动作与快捷键）；批注组件仍真实显示「批注 · N」胶囊并完成自身 DOM 标记，现排第二，无草稿时根 View 脱离排版，有草稿时布局照旧）。
  4. 真实无头 Chromium（`tests/choices-r80-browser.mjs` 挂载统一入口注册的四个真实胶囊组件，由忠实宿主 `ComposerPill` 替身按真实 0.22.4 规格渲染；桌面 1280×900 与手机 390×844、浅色与深色四组合）：四胶囊高度、字号、字重、行高、左右/上下内边距、gap、图标容器与图标尺寸、圆角、边框宽度全部相等并命中宿主规格（实测均为高度 32、字号 12px、字重 400、行高 normal、padding 4px 12px、gap 8px、图标容器 16×16、图标 14×14、圆角 16px、边框 1px）；颜色仅待确认图标为当前主题 `statusWarning`（浅 `rgb(123, 93, 57)`、深 `rgb(192, 150, 100)`），其它三枚图标、待确认文字、四枚边框与背景均跟随宿主（文字 `foregroundMuted`、边框 `borderAccent`、背景 `surface1`），待确认文字颜色/边框颜色与目标胶囊相等且不等于橙色；~~DOM 顺序与从左到右 x 严格递增均为 待确认→目标→需求→批注~~（**顺序断言已被 R81/REQ-38 取代**：R80 浏览器用例已按平时顺序更新为 待确认→批注→需求→目标，另一序与空 View 间距、两序全部规格由 `tests/choices-r81-browser.mjs` 覆盖；其余颜色、尺寸、打开态与弹层断言保持不削弱）；手机 390 下 `window.innerWidth=390`、轨道 `scrollLeft=0`、待确认位于最左 x=17..120.03 完整落在视口与轨道可视区 [17,373] 内、图标与文字均未裁切且中心命中胶囊；复用宿主后悬停背景变 `surface2`，点击打开原待确认面板时胶囊保持 raised（`surface2`、`data-host-popover-open=true`），桌面弹层位于该胶囊正上方 12px 且左缘对齐锚点（实测弹层 top=551/bottom=821，胶囊 top=833）、手机为贴底全宽抽屉（bottom=844、left=0/right=390），关闭后退出打开态并恢复 `surface1`。
  5. 测试替身失真修正（旧替身正是漏检原因）：旧 `tests/browser-host.jsx` 与 `tests/native-ui.mjs` 的 `ComposerPill` 只是无尺寸、无内边距、无圆角、无图标、无悬停态、无锚定的裸 `<button>`，`tests/choices-host.jsx` 没有导出 `ComposerPill`，导致旧自绘待确认胶囊（手机 40 高、14px/600）在真实宿主规格对照下本应暴露的不一致从未被测试看见；现新增单一权威替身 `tests/shared/host-composer-pill.jsx`（按模块 2263/2265 绘制并模拟 raised、桌面锚定与手机抽屉帧），`browser-host`、`choices-host` 与 `native-ui` 共用，`tests/host-theme.mjs` 增补从真实 bundle 求值的 `hostPillTokens`；旧 R50/R74 浏览器用例改用宿主无障碍名定位、去除“文字或边框为橙色/手机胶囊高度≥40”旧断言，按本次用户决定改为“图标橙色、其余跟随宿主，手机高度 32”；R50 的隐藏/点击打开面板/计数变化/提交切换/TTL/归档等既有回归全部保留并通过（15/15）。
  6. 先红后绿实测与证据（均 `artifacts/self-check-204/r80-pill/`，不入 Git）：旧 `dev` 生产代码（`2296441`）上先更新替身与用例——`logs/red-client-test.log` 注册顺序 1 项红（47/48 其余通过）、`logs/red-annotations-structure.log` 注册/解除顺序 1 项红（6 项其余通过）、新增 `r80-pending-pill.structure` 4 项红、`logs/red-r80-browser.log` 与 `screenshots/before-measurements.json` 记录 R80 浏览器 18 项全红（0/18）；旧实测：待确认桌面高度 32 但字号 14px/字重 600/行高 18px、上下内边距 5px/gap 6px、文字与边框 `rgb(123,93,57)` 橙色、图标容器 14×14，手机高度 40px/上下内边距 8px/宽 111.14px，排在最右 x=309.23..420.38 超出 390 视口，桌面锚定/打开态属性缺失；修复后 `logs/green-typecheck.log` 0 错、`logs/green-client-test.log` 48/48、`logs/green-r80-structure.log` 11/11（含 annotations 7 + r80 4）、`logs/green-choices-r50-browser.log` 15/15、`logs/green-r80-browser.log` 18/18 与 `screenshots/after-measurements.json`（四胶囊实测均高度 32、字号 12px、字重 400、行高 normal、padding 4px 12px、gap 8px、圆角 16px、边框 1px、图标容器 16×16/图标 14×14；手机待确认 x=17..120.03、轨道 [17,373]、scrollLeft=0；桌面弹层锚定 gap=12、左缘对齐；手机抽屉贴底全宽）。修改前后手机与桌面浅/深色截图：`screenshots/before-{desktop,mobile}-{light,dark}-{pills,pending-open}.png` 与 `screenshots/after-{desktop,mobile}-{light,dark}-{pills,pending-open}.png`（真实无头 Chromium：缺 Playwright 内置 Chromium 时按既定策略回退系统 Edge，同一真实浏览器内核）。全套回归（browser/native-ui/choices-browser/choices-native/choices-r74/choices-r80）与文档门禁日志见同目录 `logs/green-verify-ui.log` 等。
- 验证级别：`auto`
- 自动化验证：
  - `tests/ui-structure/r80-pending-pill.structure.test.tsx` :: `R80 结构: 待确认胶囊渲染宿主 ComposerPill（label 待确认 · N），不自绘 Pressable/Text，也不向宿主传尺寸样式`
  - `tests/ui-structure/r80-pending-pill.structure.test.tsx` :: `R80 结构: 图标组件把宿主传入的 size 原样交给 MessageSquareText，颜色只取主题 statusWarning（忽略宿主默认前景色）`
  - `tests/ui-structure/r80-pending-pill.structure.test.tsx` :: `R80 结构: 图标组件引用按 statusWarning 颜色 useMemo 稳定——普通重渲染与计数变化不换引用，颜色变化才更新`
  - `tests/ui-structure/r80-pending-pill.structure.test.tsx` :: `R80 结构: 0 张待确认仍彻底隐藏（不渲染 ComposerPill），点击宿主胶囊仍打开原 PendingChoicesPanel`
  - `tests/requirements/client.test.ts` :: `统一入口注册需求胶囊（连同目标/批注入口），cleanup 正确注销全部注册`
  - `tests/ui-structure/annotations.structure.test.tsx` :: `统一入口注册：contribute 注册 annotations 胶囊，cleanup 注销全部注册`
  - `tests/choices-r80-browser.mjs` :: `R80 ${tag}: 四胶囊统一复用宿主 ComposerPill，按 R81 平时顺序从待确认→批注→需求→目标 注册并从左到右排列`
  - `tests/choices-r80-browser.mjs` :: `R80 ${tag}: 待确认与目标/需求/批注胶囊的高度、字号、字重、左右内边距、图标尺寸、圆角、边框宽度全部相等并命中宿主 0.22.4 规格`
  - `tests/choices-r80-browser.mjs` :: `R80 ${tag}: 橙色只保留在待确认图标（statusWarning），文字/边框/背景与其它三枚一致跟随宿主`
  - `tests/choices-r80-browser.mjs` :: `手机 390 宽度下不横向滚动即可完整看到最前的待确认胶囊（整胶囊与文字均未裁切、中心可命中）`
  - `tests/choices-r80-browser.mjs` :: `复用宿主 ComposerPill 后悬停/打开态/弹层锚定与无障碍由宿主接管`
  - `tests/choices-r50-browser.mjs` :: `R50 桌面1280: 有待确认卡直接复用宿主 ComposerPill 渲染图标 statusWarning 的「待确认 · N」胶囊，单卡点击直接展开内容`
  - `tests/choices-r50-browser.mjs` :: `R50 390窄屏: 胶囊遵循宿主规格高度32、图标橙色语义、单卡直展、文字问答快捷填入全链路`


### REQ-38：R81 顶栏胶囊按“是否要用户操作、是否常看”重排——平时 待确认→批注→需求→目标，目标停下时排在批注之后、需求之前（派单 223，v0.5.6）
- 状态：`active`
- 来源：用户原话反馈（派单 223 / R81，2026-12-24，基线 `dev`=`origin/dev`=`5fcacb9` v0.5.5；阶段一直接在 `session-workbench` 的 `dev` 上实现并取得先红后绿定向证据；阶段二随 v0.5.6 经全套门禁、普通提交推送 `origin dev`、原版 `release.mjs` 原子发布并核对 `dev`/`main`/tag `v0.5.6` 同一提交，随后仅升级公司-pc 的 `session-workbench` 一个插件；其他三台主机与真实界面实测由主控另派；证据 `artifacts/self-check-204/r81-pill-order/` 不入 Git）。
- 原始需求：用户原话一：“胶囊的顺序应该考虑：这个胶囊是否需要用户去操作，以及是否需要用户经常从中获取信息。比较重要的：1. 有需要回答的问题；2. 有几个子会话在运行；3. 有几个需求未完成。但是像‘目标’这种，我只是时不时去确认一下，没有停下来就可以了。所以你把‘目标’放在了‘需求’前面，我认为是不合理的。希望你了解我的根本诉求，重新设计这几个胶囊的展示顺序。”用户随后明确指定（优先于上文排名口径）：“我觉得顺序应该是运行中的会话、待确认批注、需求目标”。最终口径：① 平时插件胶囊顺序为 待确认 → 批注 → 需求 → 目标；运行中的子会话由宿主固定在所有插件胶囊之前，插件不能也不需要调整。② 目标“不会自己继续”时（`blocked`/`stopped`/`conversing`/`paused`/`waiting_user`）显示在批注之后、需求之前；其余状态（`running`/`waiting`/`resuming`/`verifying`/`waiting_retry`/`unknown`、runtime 为空）显示在最后；无目标/隐藏态不显示。③ 用一个穷举全部 `GoalDecisionState` 的纯函数判定位置（`Record<GoalDecisionState, GoalPillSlot>`，新增状态由 typecheck 强制补齐），不写散落字符串判断；同一 `createGoalPillItem` 工厂注册前后两个位置，保留 `session-goal` 为末位 id、前位用 `session-goal-attention`，任一时刻恰好一个渲染、另一个返回 `null`；不新增颜色、文案或自绘样式。④ 批注排在第二位，无草稿时其空根 `View` 脱离排版（`position:'absolute'`），不产生多余间距：待确认与其后胶囊间距正常，待确认也不显示时首个胶囊前不得有多余空隙；不得影响 `tagComposerPane`、选区标记与原生端编辑器容器，有草稿时布局照旧。⑤ 同步更新 R80 顺序断言、测试、截图与文档（REQ-37 被取代的顺序描述改为指向本条）。
- 验收场景与真实宿主契约：
  1. 真实宿主契约（只读核实本机已装 Paseo 0.22.4 客户端 bundle `index-dce8ff286672cf877bc45ef7a9c5ed08.js`）：宿主从左到右固定为 后台任务、心跳、父会话、任务列表、子会话 → 插件 `addComposerPillItem`（按注册顺序）→ 其他，子会话胶囊由宿主自带且已在插件之前；插件只重排自己的注册。模块 3680 `PluginComposerPillItems` 为每个注册项建立独立帧（key=`${plugin.id}/${item.id}:${workspace}:${agent}`）并分别持有 `popover`/`popoverOpen` 状态、经 `ComposerPillItemFrameContext.Provider` 渲染 `[Component, popover]`（Provider 不产生 DOM）；组件返回 `null` 时该帧不渲染按钮但帧本身仍在，弹层状态由帧持有。模块 2263/2265 `ComposerPill`/`Pill` 规格不变（详见 REQ-37 及 `artifacts/self-check-204/r80-pill/`）。R81 只读探针与摘录在 `artifacts/self-check-204/r81-pill-order/tools/`（`inspect-host-pill-frame.mjs`、`host-pill-frame-modules.json`、`host-pill-testid.json`、`host-popover-anchor.json` 等）。
  2. 位置判定纯函数与两槽隔离：`client/goal/goal-view.ts` 新增导出 `GoalPillSlot = "none" | "attention" | "rest"` 与 `goalPillSlot(runtime?)`，内部 `GOAL_PILL_SLOT: Record<GoalDecisionState, GoalPillSlot>` 穷举全部 12 态——`hidden → "none"`；`paused`/`blocked`/`stopped`/`conversing`/`waiting_user → "attention"`；`running`/`waiting`/`resuming`/`verifying`/`waiting_retry`/`unknown → "rest"`；`goalPillSlot(null/undefined) === "rest"`。`index.client.tsx` 的 `createGoalPillItem(store, slot)` 同一工厂注册 `session-goal-attention`（`title:"会话目标"`，attentive 前位）与 `session-goal`（`title:"会话目标"`，末位）；组件仍先 `if (!goalVisible(goal)) return null`，再 `if (goalPillSlot(runtime) !== slot) return null`；`ComposerPill` 仍只传 `icon:"Target"`、`title:goalPillTitle(runtime)`、`label:goalPillLabel(goal,runtime,now)`、`onPress` 打开原 `GoalPanel`，不新增颜色/文案/样式。旧 `tests/ui-structure/goal.structure.test.tsx` 与 `tests/ui-structure/r196-fix.structure.test.tsx` 的 `pillComponent("session-goal")` 助手改为同时挂载两槽以代表逻辑目标胶囊（任一状态仍恰好一枚），既有断言不削弱。
  3. 注册与解除顺序：统一入口实际 `addComposerPillItem` 顺序为 `choices-pending` → `annotations` → `session-goal-attention` → `requirement-checklist` → `session-goal`；`cleanup()` 仍逐个调用全部解除函数（含五个胶囊、附件源、屏幕、Command Center、斜杠命令、时间线渲染器/转换器、动作与快捷键），无泄漏。
  4. 每个目标状态恰好一枚且位置正确：结构用例穷举 `GoalDecisionState` 全 12 态。`paused`/`blocked`/`stopped`/`conversing`/`waiting_user` 只有前位组件渲染一枚宿主 `ComposerPill`，`running`/`waiting`/`resuming`/`verifying`/`waiting_retry`/`unknown` 只有末位组件渲染一枚；两槽同时挂载合计恒为一枚，文案/短标题/图标/点击能力保持原样（`waiting_retry` 仍为本地 `HH:mm 续跑` + 标题「会话目标 · 等待重试」）；无快照、无目标、已归档、已完成、已删除均两槽不渲染。真实无头 Chromium 状态矩阵逐个种子 11 个可见状态，实测每个状态 `goalCount=1`、testId 与预期槽位一致、极简短标题一致，且停在位目标 x 小于需求、末位目标 x 大于需求。
  5. 批注空根 View 脱离排版：`client/annotations/annotations.tsx` 的 `AnnotationPillItem` 仍始终返回唯一根 `<View ref={paneRef} collapsable={false}>`（`EditorModal` 仍在其中），仅当 `drafts.length === 0` 时 `style={DETACHED_EMPTY_PANE_STYLE}`（`{ position:'absolute' }`）；有草稿时 `style===undefined`，原有流式布局与 `ComposerPill` 完全照旧。真实 Chromium 实测无草稿时根 View `position:absolute`、尺寸 `0×0`、`containsPill=false`；有草稿时 `position:static`、`91.031×32` 且包住真实批注胶囊；删除/提交后重回 `absolute/0×0`。`tagComposerPane` 仍把包含聊天区与输入框的最近祖先 pane（夹具 `data-testid="r81-pane"`）打上唯一 `data-ca-scope`/`data-ca-owner`（agentId=a1）；真实选区右键批注保存后出现真实 `[data-ca-marker][aria-label="打开批注：…"]` 与官方聚合附件「批注 · 1」，删除草稿后标记与胶囊消失而 pane 仍保持标记。
  6. 真实无头 Chromium 布局矩阵（`tests/choices-r81-browser.mjs` + `tests/choices-r81-fixture.jsx`，忠实宿主 `HostComposerPill`/轨道 gap 4px；桌面 1280×900 与手机 390×844、浅色与深色四组合全跑）：① 平时有草稿（运行中目标）可见顺序 待确认→批注→需求→目标，文案「待确认 · 1 / 批注 · 1 / 需求 · 0/2 / 运行中」，末位 id `session-goal`、标题「会话目标 · 运行中」；② 目标已暂停有草稿时顺序切换为 待确认→批注→目标（停下位 `session-goal-attention`，文案「已暂停」、标题「会话目标 · 已暂停」）→需求，末位槽 0 个、停下位恰 1 个，批注标记不受影响；③ 所有可见胶囊实测高度 32px、minHeight 32、maxWidth 160、flexShrink 1、minWidth 0、padding 4px 12px、gap 8px、图标容器 16×16/图标与 SVG 14×14、字号 12px、字重 400、行高 normal、圆角 16px、边框 1px solid；文字 `foregroundMuted`、边框 `borderAccent`、背景 `surface1` 跟随主题，仅待确认图标为 `statusWarning`（浅/深主题令牌同 REQ-37）；文字均未截断；四组合全部通过。④ 间距：有草稿两序相邻间距均 4px；无草稿且有目标停下时 待确认→目标（停下位）→需求 间距 4px/4px；无草稿且目标运行中时 待确认→需求→目标 间距 4px/4px（待确认与紧随其后的需求之间不因空批注多占位）；待确认与批注都不显示时，需求（末位为运行中目标）或停下位目标（后随需求）为首枚可见胶囊，`first.left === track.left`（桌面 231/231、手机 17/17），前置空隙实测 0px；所有场景 `window.innerWidth` 等于视口、手机 `scrollLeft=0`。手机 390 下四枚总宽沿用宿主横向轨道可滚动（主截图固定在最左，另存滚到轨道末端的补充截图完整展示末位胶囊）。⑤ 截图见 `artifacts/self-check-204/r81-pill-order/screenshots/r81-{desktop|mobile}-{light|dark}-{normal|attention}.png` 及手机 `*-track-end.png`，实测 JSON `r81-measurements.json`。
  7. （**R82（派单 226，REQ-39）已取代本条桌面端口径**：桌面端切槽位后旧槽位弹层自动关闭、从第三位新胶囊重新打开时正确锚定；compact 手机/窄屏底部抽屉保持打开并实时刷新。下列为 R81 阶段一历史实测记录。）目标面板打开时状态在两组之间切换（如实记录）：`tests/choices-r81-browser.mjs` 在桌面与手机各实测从末位运行中胶囊打开 `GoalPanel`→面板内点「暂停目标模式」→RPC `pause` 成功、目标短状态「已暂停」、唯一渲染在 `session-goal-attention`、合计恰一枚、无 toast 错误/面板错误；再点「继续目标模式」→RPC `resume` 成功、恢复「运行中」唯一渲染在末位 `session-goal`、合计恰一枚、无报错。实测弹层**保持打开不关闭**（两视口、两方向；`panelCount=1`、`panelOpen=true`），由原 `session-goal` 注册帧继续持有，内容随状态更新（暂停后显示「执行：已暂停」与继续按钮，继续后显示「执行：运行中」与暂停按钮）。`GoalPanel` 只读、`editableFieldsInPanel=0`（R36 起无原地编辑输入，不存在会丢失的正在编辑目标文本；全屏 `GoalEditScreen` 不经该弹层）。如实记录细项：夹具中暂停后旧帧 `raised=false`，弹层仍锚定在原末位位置（`pillId=session-goal`、`anchorTestId=…-session-goal`、rect left 445.234/bottom 811），而新停下位胶囊已在前面；继续回到末位后旧帧重新挂上胶囊，但该帧未因 ref 重挂触发再渲染，夹具观测 `raised=false`、几何为未锚定回退 rect（left 24/right 456/top 656/bottom 804）。真实已安装宿主在阶段一未部署/未重载，真实宿主下弹层保持/关闭、锚定与 raised 表现列入阶段二真机实测未验项；既有 `tests/browser.mjs` 的 G6/G12 真实夹具回归仍 72 checks 全绿。
  8. 先红后绿与回归证据（均 `artifacts/self-check-204/r81-pill-order/logs/`，不入 Git）：旧生产代码（未改 `index.client.tsx`/`goal-view.ts`/`annotations.tsx`）先更新/新增测试并跑红——`red-typecheck.log` 2 错（`goalPillSlot`/`GoalPillSlot` 尚未导出）、`red-r81-structure.log` 3/3 红、`red-annotations-structure.log` 6 通过/2 红（新增空 View 结构 + 注册顺序）、`red-client-test.log` 47 通过/1 红（注册顺序）、`red-r80-browser.log` 10/18（8 红：平时顺序与图标映射）、`red-r81-browser.log` 6/15 通过（四组合初始空 View 及顺序/间距红，且旧代码无 `session-goal-attention` 导致切序步骤超时）。实现后：`green-typecheck.log` 0 错；`green-r81-annotations-structure.log` 2 文件 11/11；`green-goal-r196-structure.log` 2 文件 49/49；`green-client-test.log` 48/48；`green-r80-browser.log` 18/18；`green-r81-browser.log` 43/43；`green-browser-main.log` 72 checks 全通过；`green-native-ui.log` 原生 React 生命周期 37/37 通过。阶段一仅跑上述定向门禁与 `check-requirements`/`check-docs`；阶段二 v0.5.6 发布前再经 `suite-lock` 串行全套门禁（typecheck、build:check、check-host-compile --managed-install、npm test 含完整 verify:ui、check-requirements、check-docs、check-log-sanitize）全部通过，日志在 `artifacts/self-check-204/r81-pill-order/release/`（不入 Git）；随后普通提交推送 `origin dev`，原版 `release.mjs` 零绕过发布 v0.5.6 并仅升级公司-pc 该插件。
- 验证级别：`auto`
- 自动化验证：
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R81 纯函数: goalPillSlot 穷举全部 GoalDecisionState——停下五态在批注后需求前，其余可见态与 runtime 为空在末位`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R81 注册与解除: 待确认 → 批注 → 目标（停下位）→ 需求 → 目标（末位），同一工厂两槽且 cleanup 全部解除`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R81 目标状态矩阵: 每个 GoalDecisionState 恰好一个目标胶囊且落在正确槽位（停下五态前位、其余末位；hidden/无目标两槽皆空）`
  - `tests/ui-structure/annotations.structure.test.tsx` :: `R81 批注结构: 无草稿时仍保留根 View（pane Ref 与编辑器容器宿主）但脱离排版（position absolute），有草稿时恢复常规流式布局`
  - `tests/requirements/client.test.ts` :: `统一入口注册需求胶囊（连同目标/批注入口），cleanup 正确注销全部注册`
  - `tests/ui-structure/annotations.structure.test.tsx` :: `统一入口注册：contribute 注册 annotations 胶囊，cleanup 注销全部注册`
  - `tests/choices-r80-browser.mjs` :: `R80 ${tag}: 四胶囊统一复用宿主 ComposerPill，按 R81 平时顺序从待确认→批注→需求→目标 注册并从左到右排列`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 无草稿时批注根 View 仍被 tagComposerPane 标记且 position absolute 零尺寸脱离排版`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 真实选区右键批注可保存并出现 data-ca-marker 与批注胶囊（批注功能与选区标记正常）`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 平时顺序 待确认→批注→需求→目标（运行中在末位），四胶囊从左到右排列且命中宿主规格`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 目标已暂停时顺序切换为 待确认→批注→目标→需求，目标位于批注之后需求之前且尺寸不变`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 删除草稿后批注胶囊隐藏、标记消失且空 View 重回脱离排版`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 无草稿且有目标停下时 待确认→目标→需求 间距与标准间距一致（空 View 不占位）`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 无草稿且目标运行中时 待确认→需求→目标 间距与标准间距一致（空 View 不占位）`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 待确认与批注都不显示时 需求为首个胶囊且紧贴轨道起点无多余前置空隙`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 待确认不显示且目标停下时 目标为首个胶囊紧贴轨道起点、位于需求之前无多余前置空隙`
  - `tests/choices-r81-browser.mjs` :: `R81 浏览器状态矩阵: 真实 Chromium 逐个种子 11 个可见 GoalDecisionState，每个状态恰好一枚目标胶囊且停在正确槽位`
  - `tests/choices-r81-browser.mjs` :: `R81 ${tag}: 运行中目标面板已打开（末位胶囊锚定，只读面板无编辑输入）`

### REQ-39：R82 目标胶囊切槽位后桌面端已打开面板锚点错位根治——旧槽位弹层自动关闭、新槽位重新锚定，手机底部抽屉保持打开实时刷新（派单 226 阶段一已验收、阶段二随 v0.5.7 发布并升级公司-pc）
- 状态：`active`
- 来源：家-pc 真实 Paseo 桌面端实测反馈（`session-workbench v0.5.6`，提交 `ecb24ed`；派单 226 / R82 阶段一/阶段二，2026-12-24，基线 `dev` HEAD `f6683b0`）：宽屏桌面端从末位胶囊 `session-goal` 打开目标面板，点「暂停目标模式」后唯一目标胶囊正确移到第三位 `session-goal-attention`（显示「已暂停」），但原末位槽位持有的目标弹层仍停在旧坐标（实测 `x=1099`）与新胶囊（`x=981`）横向完全错开并悬在需求胶囊上方；此前 223 浏览器夹具也观测到旧槽位弹层在继续回末位后锚点几何退化为未锚定回退值（`left: 24`、`raised: false`）。阶段一仅改 `session-workbench` 工作树并取得先红后绿定向证据，主控已逐项审查 diff 与证据验收通过；阶段二随 **v0.5.7** 发布：先普通提交功能改动并推 `origin dev`，再由原版 `scripts/release.mjs 0.5.7` 零绕过发布 v0.5.7、原子推送 `refs/heads/dev`/`refs/heads/main`/`refs/tags/v0.5.7`，并经一次 `paseo plugin update session-workbench --yes` 仅升级公司-pc 的 `session-workbench`（不触碰顶层 `scripts/` 与其他 9 个仓库、不读 `secrets/`）；证据 `artifacts/self-check-204/r82-popover-anchor/` 不入 Git。
- 原始需求：目标胶囊在「末位 `session-goal`」与「停下位 `session-goal-attention`」之间切换后，桌面端已打开的旧槽位锚定弹层绝不能残留或悬停在旧胶囊坐标；桌面端从新胶囊再次打开面板时必须正确锚定到新胶囊；由面板按钮或外部状态推送触发的切槽同样适用；R2-G5-04 的 `!goal && error` 报错态必须继续展示脱敏错误与关闭按钮、绝不被自动误关；手机/窄屏（`compact: true`）底部抽屉没有水平胶囊锚点，点暂停/继续后保持打开并实时刷新状态与主控按钮；其余胶囊在隐藏/切换时不得残留错位弹层。
- 验收场景与真实宿主契约：
  1. **宿主公开契约只读核实（无更优官方重锚定 API）**：本机已装 Paseo 0.22.4 客户端 bundle `D:\software\Paseo\resources\app-dist\_expo\static\js\web\index-dce8ff286672cf877bc45ef7a9c5ed08.js` 模块 3680 `PluginComposerPillItems` 为每个注册项建独立帧（`popover`/`popoverOpen` 状态、`showPopover`、`close`），弹层内容收到的 props 为 `{...hostProps, workspaceId, agentId, close, openScreen}`，胶囊组件收到 `{...hostProps, workspaceId, agentId, openScreen, openPopover}`；`usePluginPopoverAnchor` 返回的 `triggerRef/anchorTo/offerAnchor/releaseAnchor/anchorToFallback` 是宿主内部帧机制，不暴露给插件。`node_modules/@getpaseo/plugin@0.22.4/dist/client/contracts.d.ts` 中 `PluginComposerPillItemProps` 只有 `openPopover(Content)`，`PluginComposerPillPopoverProps` 只有基类 `close()`/`openScreen`/`params` 等，`composer.d.ts` 无任何重锚定导出。结论：公开 API 仅 `openPopover` 与弹层 `close`，无公开重锚定 API，按已定方案实施；摘录与探针存 `artifacts/self-check-204/r82-popover-anchor/host-contract/`。
  2. **根因与真实复现**：`index.client.tsx` 的 `createGoalPillItem(store, slot)` 用双槽位实现位置切换；`goalPillSlot(runtime)` 改变时旧槽位组件返回 `null` 卸载 `<ComposerPill>`，但宿主帧仍持有 popover 且不会自动关闭。旧生产代码真实无头 Chromium 实测（`green-evidence` 同夹具的 `red-evidence/red-r82-final-measurements.json`）：桌面端暂停后新胶囊在第三位 `left=338.031/top=823`，旧 `session-goal` 帧弹层仍为 `left=445.234, bottom=811（top=638）, panelCount=1, panelOpen=true, raised=false`；继续回末位后旧弹层几何退化为未锚定回退 `left=24, bottom=804, raised=false`，与派单描述一致。
  3. **生产修复（仅 `session-workbench`）**：① `index.client.tsx`：`createGoalPillItem(store, slot)` 渲染 `<GoalPanel key={agentId} {...props} store={store} ownerSlot={slot} />`，两个注册槽位分别传自身 `slot`。② `client/goal/goal-panel.tsx`：`GoalPanel` 增可选 prop `ownerSlot?: Exclude<GoalPillSlot, "none">`；计算 `activeSlot = goalVisible(goal) ? goalPillSlot(runtime) : "none"`；在 `useEffect` 中当且仅当 `!compact && ownerSlot && activeSlot !== ownerSlot && !error && !busy` 时调用 `requestClose()`（面板自身对宿主 `close` 至多请求一次，显式清除成功与自动关闭共用闸门，避免重复 close）。`busy` 保护覆盖「宿主广播先到、RPC 随后失败」的清除在途竞态：等结果落定后若 `error` 非空则保留报错弹层；R2-G5-04 的 `!goal && error` 报错态继续展示脱敏错误与「关闭」按钮，只有用户主动关闭才 `close()`。`compact === true` 手机/窄屏底部抽屉绝不自动关闭，内容随 `useGoalView/useGoalRuntime` 实时刷新。
  4. **同类胶囊横扫结论**：`PendingChoicesPanel`（`client/choices/pending-choices.tsx`）已有 `useEffect` 在 `summary.count === 0 && pendingKey === ""` 时 `close()`，胶囊隐藏时面板自行关闭，无残留，无需改动。`RequirementPill`→`RequirementPanel`：需求胶囊在需求文档被移除/清空/归档隐藏时返回 `null`，宿主帧仍保留锚定面板会悬停旧坐标，属同类真实缺陷——`client/requirements/requirement-panel.tsx` 增 `pillHidden = requirementPill(view) === null`，仅桌面端 `!compact && pillHidden && error === null && busy === null` 时 `requestClose()`；清理到 0 的既有显式 `close()` 仍保留并与自动关闭共用一次性闸门；`compact` 保持抽屉打开并实时刷新为「暂无需求」；写失败/清理在途报错保留脱敏错误不被误关（R2-G5-03）。批注胶囊 `client/annotations/annotations.tsx`：草稿清空（例如用户移除输入框聚合附件触发对账清理或远端存储变更）后根 View 仍挂载但 `ComposerPill` 隐藏，`Manager` 管理弹层仍由宿主帧保留会悬停旧锚点，属同类真实缺陷——`Manager` 在仅桌面端 `!compact && notes.length === 0 && !session.error` 时经一次性闸门 `close()`；`compact` 保持抽屉打开并实时刷新为「0 条批注 / 暂无待发送批注」。无关模块未动。
  5. **结构测试先红后绿**：旧生产代码（`f6683b0`）未改时先更新/新增测试并跑红——`red-ui-structure.log`：8 个文件 118 项中 6 红 112 绿（`r81-pill-order.structure` 新增 6 项中 4 红：槽位归属 `ownerSlot=undefined`、桌面 rest→attention 与 attention→rest `close` 0 次、桌面外部隐藏 `activeSlot=none` `close` 0 次；`requirement.structure` 新增 2 项中桌面外部隐藏 1 红；`annotations.structure` 新增 2 项中桌面管理弹层 1 红；手机保持打开两枚、报错保护两枚为对照项旧代码即绿）。实现后 `green-ui-structure.log`：8 文件 118/118 全绿（goal.structure 43、r196 6、r81-pill-order 9、requirement 33、annotations 10、r80 4、r74 7、goal-slash 6），既有 R81 断言零削弱。
  6. **真实无头 Chromium 目标面板切槽（`tests/choices-r81-browser.mjs`）**：桌面 `1280×900`：从末位「运行中」胶囊打开面板（`panelCount=1`，弹层 `left=445.234/bottom=811`，胶囊 `raised=true`）→ 点「暂停目标模式」→ `pause` RPC 成功、唯一目标胶囊移至第三位 `session-goal-attention`（文案「已暂停」，`left=338.031/top=823`）→ 旧槽位弹层自动关闭（`panelCount=0`、`panelOpen=false`、`popoverHosts=[]`、新胶囊 `raised=false`），不悬停旧锚点；随后从第三位「已暂停」胶囊打开面板 → `panelCount=1`、弹层由 `session-goal-attention` 帧持有、`pillId=session-goal-attention`、`placement=anchored`、新胶囊 `raised=true`，弹层 `left=338.031` 与新胶囊 `left=338.031` 对齐、`bottom=811` 在新胶囊 `top=823` 上方 12px（实测锚定 delta 0），内容「执行：已暂停」并显示「继续」；点「继续目标模式」→ `resume` RPC 成功、唯一胶囊回末位 `session-goal`（「运行中」，`left=445.234/top=823`）→ 第三位旧弹层自动关闭（`panelCount=0`、`popoverHosts=[]`、新末位胶囊 `raised=false`）。手机 `390×844`（`compact:true`）：同一底部抽屉从末位「运行中」打开 → 点暂停 → 唯一胶囊移到第三位「已暂停」，抽屉保持打开（`panelCount=1`、`panelOpen=true`、`placement=bottom-sheet`、`rect 0,0,390×844`）并实时刷新为「执行：已暂停」+「继续」按钮；点继续 → 胶囊回末位「运行中」，抽屉仍保持打开（`panelCount=1`）并实时刷新为「执行：运行中」+「暂停」按钮；全程无 toast 错误、面板无报错、恒一枚目标胶囊。
  7. **后台外部推送与报错保护（真实 Chromium 桌面）**：不经面板按钮直接 `fixture` 外部状态推送——`running→paused`（rest→attention）旧末位弹层自动关闭、唯一胶囊在第三位「已暂停」；`paused→running`（attention→rest）第三位旧弹层自动关闭、唯一胶囊回末位「运行中」；`running→stopped`（`user_stopped`，先清掉待确认卡避免唯一 `decide()` 优先判 `waiting_user`）旧末位弹层自动关闭、唯一胶囊在第三位「已停」；三次均 `panelCount=0`、`popoverHosts=[]`、新胶囊 `raised=false`、零目标写 RPC、无 toast 错误。报错态：桌面打开面板→注入 `failNextGoalRpc(..., {clearGoal:true})`→点「清除会话目标」→「确认清除会话目标」→`delete` RPC 失败且目标已被广播隐藏（`goalPills=0`）→ 240ms 后 `panelCount=1`、`panelOpen=true`、`popoverHosts=1`、`[role=alert]` 展示「目标已删除，但退出指令发送失败：宿主暂时不可用」、无「正在读取会话目标」占位、「关闭目标面板」按钮可见；点关闭后才 `panelCount=0`、无残留弹层（R2-G5-04 保持）。
  8. **同类胶囊真实 Chromium 与回归**：需求胶囊桌面 `1280×900` 打开真实 `RequirementPanel`（宿主弹层 `pillId=requirement-checklist/anchored`、胶囊 raised）→ 外部移除需求文档隐藏胶囊 → 桌面 `panelCount=0`、`popoverHosts=[]`、不悬停旧锚点；手机 `390×844` 同一底部抽屉保持打开（`bottom-sheet`、390×844）并实时刷新「暂无需求」。批注胶囊桌面：真实 `seedAnnotationDraft` → 聚合附件发布并被批注会话真实观察 → 打开管理弹层（宿主弹层 `pillId=annotations/anchored`、「1 条批注」、胶囊 raised）→ 外部移除输入框聚合附件触发对账清理草稿、胶囊隐藏 → 桌面 `popoverHosts=[]`、旧管理弹层自动卸载；手机保持底部抽屉打开并实时刷新为「0 条批注 / 暂无待发送批注」。真实浏览器先红后绿：旧生产代码 51 项中 7 红 44 绿（桌面目标面板暂停/继续 2 项、桌面外部推送 3 项、桌面需求/批注同类残余 2 项；手机抽屉保持与报错态保护等 44 项通过），实现后 `green-r81-browser.log` 52/52 全绿（新增的「从第三位重新打开面板锚定」桌面检查在旧代码因旧弹层未关走不到该分支，修后执行并通过），`green-r80-browser.log` 18/18 无回归；`green-typecheck.log` 0 错。证据均在 `artifacts/self-check-204/r82-popover-anchor/`（`logs/`、`red-evidence/`、`green-evidence/`、`screenshots/`，不入 Git）。
  9. **阶段二随 v0.5.7 发布并精准同步 228-M 母版**：主控验收阶段一后放行阶段二，授权仅限 `session-workbench`。仅执行 `node scripts/sync-gates.mjs --apply --repos session-workbench` 同步 228-M（PEM 私钥整块脱敏 + SDK 诊断日志默认 `pathMode:"all"`；实际内容变化仅 `shared/private-text-redaction.ts`、`server/local-daemon-connection.ts`、`tests/shared/path-redaction-vectors.json` 487 条，详见 REQ-35 验收项 9）；补 `tests/shared/fix-228m-master.test.ts` 三条与向量下限 487。经 `suite-lock.mjs` 串行全套门禁（typecheck、build:check、check-host-compile --managed-install、全量 `npm test` 含全部 verify:ui、check-requirements、check-docs、check-log-sanitize、`sync-gates --check --repos session-workbench` 0 violations）通过；提交功能改动并普通推送 `origin dev`（证据文件不入 Git）；核对 `scripts/release.mjs` 与 HEAD/模板一致且未改脚本后，经 `suite-lock` 执行原版 `node scripts/release.mjs 0.5.7`（无任何绕过参数）生成发布提交与 tag `v0.5.7`，执行 `git push --atomic origin refs/heads/dev refs/heads/main refs/tags/v0.5.7`，`git ls-remote origin` 回读 `dev == main == refs/tags/v0.5.7^{}` 且工作树干净；记录升级前全部插件快照/daemon PID/startedAt/`daemon.log` 字节偏移后执行一次 `paseo plugin update session-workbench --yes`，回读仅 `session-workbench` 升至 `v0.5.7`/`running`/提交号等于发布提交，其余插件未变、daemon 未重启、新增日志该插件零错误/零警告。发布门禁过程中首次 `release.mjs 0.5.7` 暴露既有 `tests/browser.mjs` 聚合附件就绪等待不足的测试时序缺陷（非产品缺陷）：已仅修测试为等待已发布 `identifier==='批注 · 2'` 且正文含「第二问」，断言未放宽，随后重新通过全套门禁并由原版发布脚本成功发布。阶段二证据 `artifacts/self-check-204/r82-popover-anchor/release/SUMMARY-R82-STAGE2.md`（完整失败日志、根因诊断、修复后全套门禁与发布回读，不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R82 槽位归属: 目标胶囊两个注册槽位分别把自身 slot 作为 ownerSlot 交给 GoalPanel`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R82 桌面末端→停下位: 运行中面板打开后目标暂停切槽，旧末位弹层自动关闭（close 恰一次）`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R82 桌面停下位→末端: 从第三位已暂停胶囊打开面板后目标恢复运行，旧停下位弹层自动关闭（close 恰一次）`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R82 桌面外部隐藏: 目标被清除/归档导致 goal 不可见（activeSlot=none）时旧弹层自动关闭`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R82 手机/窄屏保持打开: 同一底部抽屉内运行中→已暂停→运行中实时刷新状态文案与主控按钮，绝不自动关闭`
  - `tests/ui-structure/r81-pill-order.structure.test.tsx` :: `R82 报错保护（R2-G5-04）: 桌面清除成功但退出发送失败、目标已隐藏且面板报错时不被自动误关，用户点关闭按钮才关闭`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `R82 同类 需求面板: 需求胶囊因外部状态隐藏后——桌面旧锚点弹层自动关闭，手机底部抽屉保持打开并实时刷新为空态`
  - `tests/ui-structure/requirement.structure.test.tsx` :: `R82 同类 需求面板报错保护（R2-G5-03）: 清理已使胶囊隐藏但 RPC 报错时，桌面旧锚点弹层保留脱敏错误不被自动误关`
  - `tests/ui-structure/annotations.structure.test.tsx` :: `R82 同类 批注管理弹层: 草稿清空、批注胶囊隐藏后桌面端旧锚点管理弹层自动关闭`
  - `tests/ui-structure/annotations.structure.test.tsx` :: `R82 同类 批注管理弹层: 草稿清空、批注胶囊隐藏后手机底部抽屉保持打开并实时刷新为 0 条`
  - `tests/choices-r81-browser.mjs` :: `R82 ${tag}: 面板内点暂停后切到停下位恰一枚目标胶囊不报错；桌面旧槽位弹层自动关闭、手机抽屉保持打开并实时刷新`
  - `tests/choices-r81-browser.mjs` :: `R82 ${tag}: 从第三位「已暂停」胶囊重新打开面板——弹层正确打开并锚定在第三位新胶囊正上方 12px`
  - `tests/choices-r81-browser.mjs` :: `R82 ${tag}: 面板内点继续后（${resumedFrom}）恢复运行中末位、恰一枚目标胶囊、操作成功不报错；桌面第三位旧弹层自动关闭、手机抽屉保持打开并实时刷新`
  - `tests/choices-r81-browser.mjs` :: `R82 桌面外部推送: 运行中→已暂停（rest→attention）不经按钮也自动关闭旧末位弹层，胶囊唯一移到第三位`
  - `tests/choices-r81-browser.mjs` :: `R82 桌面外部推送: 已暂停→运行中（attention→rest）不经按钮也自动关闭第三位旧弹层，胶囊唯一回末位`
  - `tests/choices-r81-browser.mjs` :: `R82 桌面外部推送: 运行中→已停（rest→attention，user_stopped）同样自动关闭旧末位弹层`
  - `tests/choices-r81-browser.mjs` :: `R82 桌面报错保护（R2-G5-04）: 清除成功但退出发送失败、目标已隐藏时面板保留展示脱敏错误与关闭按钮，不被自动误关`
  - `tests/choices-r81-browser.mjs` :: `R82 同类横扫 ${reqTag}: 需求胶囊因外部状态隐藏后，桌面旧锚点弹层自动关闭、手机抽屉保持打开并实时刷新为空态`
  - `tests/choices-r81-browser.mjs` :: `R82 同类横扫 ${annTag}: 批注草稿清空、批注胶囊隐藏后，桌面旧锚点管理弹层自动关闭、手机抽屉保持打开并实时刷新为 0 条`

### REQ-40：R88 需求守卫——空着没人做的需求由程序主动唤醒主控（派单 231-乙接入，随 `v0.5.8` 发布；R88 首轮整改、R89 目标中止规则重构已纳入本版；R76 母版保持稳定基线 `8d87cd82…`，`f4a21091` 草稿隔离不计入）

> **派单 240-B（R91+R92，2026-12-25）改定，优先于下文旧口径（并入 REQ-41）**：① 归属登记新增 `requirement_upsert.assignees`，运行中子会话只要被登记到任一未关闭需求即以登记为准并忽略其旧 `requirement` 标签；未登记（或只登记到已关闭需求）才按标签算；会话结束不再算有人在做；未归属会话=运行中且未登记到未关闭需求、标签也未指向任何未关闭需求（含写错/指向已关闭），提醒列出完整 agentId、主机、标题并给出 `requirement_upsert` 传该需求 id 与 `assignees` 的写法。② 同一组空着事实不再只提醒一次：上次提醒送达后主控又正常结束新的一轮仍未处理可再次提醒，同一指纹累计最多 3 次（持久 `remindedCount`/`remindedTurnId`，重启不清零、同回合不重发），第 4 次起静默到事实变化；用户消息优先、探查不完整冻结、手动停止/暂停零提醒等规则不变。③ 同时新增 R92 `requirement_upsert` 开工顺序与分批硬约束（整批拒绝、零落盘），工具描述与提示词同步替换精简。完整条款、验收与测试绑定见 REQ-41。
- 状态：`active`
- 来源：用户原始要求「保证质量的前提下，尽可能地去发挥主机的性能，能同时做的尽可能同时去做」「找到违反这个规则的根因，不希望以后再去违反，从根本上永远解决」；主控根因定稿 `artifacts/self-check-204/parallel-guard-231/design-231.md` 乙节与 `guard/integration-design-231b.md`；主控已审核通过设计与纯函数原型（Linux 复跑 20/20 全绿）后正式放行接入（R88）。
- 原始需求：主控在 `create_agent` 的 `labels` 写 `requirement=R编号`（可多个，ASCII 逗号分隔）作为唯一归属事实来源，不新增由主控手工维护的需求字段；守卫用现有本机+远端子会话探查读回标签与真实状态，确定性判定「空着」需求：未关闭、非 waiting、无生效中的 blockedBy、没有运行中的带该标签子会话、主控自己本轮也未处理；探查失败或主机离线记「未知」，既不得当作空着也不得当作有人在做。主控一轮正常结束且目标生效时，若存在空着需求，由目标续跑机制主动发提醒列出编号与依据，要求立即开工、设真实依赖或写明原因；同一组事实只提醒一次，事实变化（会话结束、依赖解除、需求新增/改写）才再提醒；不轮询、不新增常驻定时器；用户暂停/手动停止目标、上一回合非正常完成或真实用户消息刚到达时零提醒并撤回排队提醒。运行中未带 `requirement` 标签的子会话单独列出提示补归属，不影响旧会话。主控写明的「暂不开工：」原因若引用会话，该会话结束后原因自动失效、需求重新算空着并再次提醒。不改变用户可见界面、不增加卡片或通知；提示词总长不增加，旧句合并。
- 验收场景与真实宿主契约：
  1. **标签写读前提（只读源码 + 真机实测）**：Paseo 0.22.4 `create_agent` 的 `labels: z.record(z.string(), z.string()).optional()`，调用方策略仅拒绝 `paseo.` 前缀；本机经 `agents.list` 读回真实运行中子会话 `requirement=R86/R87/R88`，家-pc 经 `hosts.client("srv_590uIxJJq6yM")` 读回自定义 `dsh-orchestrator.*` 标签；`agent.turn.after` 的 `agent.metadata` 原样携带完整需求文档与目标文档，子会话事实经回调上下文 `context.paseo` 查询。
  2. **纯函数唯一判定 `shared/requirement-wake.ts`**：零 I/O、零定时器、零随机/时钟依赖、零 `node:*` 导入（纯 JS SHA-256 固定向量锁定）；`judgeRequirementWake(facts)` 输出逐条状态表（closed → waiting_user → blocked → busy → main_handled → deferred/原因过期 → unknown → empty）与确定性指纹（empty 需求按 R 编号数值顺序的 `id:status:revision` 哈希前 16 位）；`parseRequirementLabels` ASCII 逗号分隔去空白去重保序；多需求共用一个会话时运行中同时覆盖、结束后同时变空一次列全；未带/空白标签运行中子会话仅进入 `unassignedRunningChildren`，不阻塞需求不触发单独提醒。
  3. **触发点与投递架构**：只在现有 `onTurnAfter` 正常 completed 回合、现有 `onAgentUpdate → wakeParentOnChildChange`、现有远端等待复核与 `startupScan` 唤醒内评估，不新增轮询/常驻定时器；普通无等待场景将提醒追加到现有 `goal-continue` 正文（不另发消息），等待其他子会话 `hasWaitingWork` 时普通续跑仍被原规则抑制，仅以专用一次性 `goal-requirement-wake`（`messageId` 前缀 `session-workbench:goal-requirement-wake:`，`queue` 语义）提醒空着需求；该消息属 `plugin-control` 非自动续跑，不写 `continuationIntent`/`continuationCount`/`awaitingAutoTurn`/`autoTurn`/`noProgressCount`/`continuedTurnIds`/`retryPlan`，不清 `waitingLocal`/`remoteWait`。主控自动续跑回合正常结束同样是正常结束，不把更早的真实用户历史误判成用户抢发。
  4. **去重持久化与重启恢复**：目标文档 `agent.metadata["session-workbench-goal"]` 新增可选 `requirementWake: { remindedFingerprint?, remindedAt?, pending? }`（`shared/goal/contracts.ts`，旧文档无损、UI 零改动）；普通续跑捎带的提醒与续跑意图同事务落 `pending`、`commitAcceptedContinuation` 转写 `remindedFingerprint`，撤回/未受理不写；等待期专用提醒写前落盘 `pending{fingerprint,messageId,text,at,attempts,lastAttemptAt}`，受理确认后转写指纹并清 pending；`nextWakeAt` 仅为专用 pending 增加退避来源，沿用现有唯一会话定时器。已观测离开空着态（如主控派了带标签子会话但未改需求修订号）清旧指纹，该会话结束后同一修订号可重新提醒；覆盖不完整时冻结旧指纹。重启后 `remindedFingerprint` 同事实零新增；遗留 `pending` 用 `lookupContinuationOutcome` 按原 messageId 核对/续传，已送达不重发、未发送沿用原编号恰好一次，随后指纹去重。
  5. **让位与撤回**：用户暂停、停止/取消/完成/关闭/归档目标、目标改写、显式继续或真实用户回合 scrub 时清空守卫状态并撤回仍排队的守卫消息（`withdrawQueuedPluginMessages` 只额外识别守卫前缀，仍绝不误撤 `choices:` 或其它插件通知）；真实用户消息刚到达或主控未 settled 时零提醒让位。
  6. **原因过期**：原因写 `requirement_upsert.changeNote` 落 `latestNote`，仅识别「暂不开工：」/「暂不开工:」非空正文前缀；正文出现完整会话 UUID 即引用会话，全部仍 `running/initializing` 才暂缓；任一引用会话已观测为非运行，或覆盖完整探查中引用会话消失，原因失效并重新算空着；`verdict.expiredSessionIds` 只记录真正失效的引用会话，提醒文案只点名这些会话，绝不把仍在运行的引用会话说成已结束；覆盖不完整且引用缺失记未知不提醒；无会话引用的原因持续有效直到被改写/清空/关单，普通备注不算原因。
  7. **提示词零增长**：`server/requirements/agent-tools.ts` 将原因格式并入原句并压缩旧措辞，`buildRequirementChecklistPrompt` 实测 both=1046 / onlyUpsert=869 / onlyList=272 字，与接入前实测完全一致；`r66-prompt.test.ts` 与 `r79-guards.test.ts` 等字数/文案门禁全部通过；工具 schema 不新增字段。
  8. **先红后绿与门禁**：忠实假宿主 `tests/goal/requirement-wake-engine.test.ts` 覆盖主控真实空等一次且只一次、自动续跑回合、子会话结束后重提醒、等待本地/远端子会话专用提醒不污染续跑与等待事实、全依赖/waiting 零提醒、远端离线未知冻结旧指纹、暂停/停止/用户抢发撤回、重启 `remindedFingerprint`/`pending` 去重；旧基线 `34a8a7e` 上先红，接入后全绿，日志在 `guard/integration-logs/`（不入 Git）。纯函数 21 条（含主控审码要求的 `expiredSessionIds` 多会话仅列失效者文案断言与纯 JS SHA-256 向量）通过 vitest；`tests/goal/*`、`tests/requirements/*`、类型/构建/宿主编译/文档/脱敏/需求绑定/共享门禁全部通过后普通提交推 `origin/dev`，不发版不改 main/tag 不安装重载。
  9. **已知边界**：子会话在测试调度器排队时宿主状态仍为 `running`，算有人在做，守卫不误报；等待超时 10 分钟退出并回报由甲测试调度器负责。仅观察主控直接子会话；主控自己直接干活但不派单也不更新需求账本时程序不可观测，按空着提醒一次。任一启用远端离线/探查失败整组空着判未知（保守漏提醒不误报），长期下线旧注册应在宿主目录禁用。原因仅识别完整 UUID，无会话引用的原因无法自动过期；程序不判断原因是否合理。远端字面 `requirement=` 首次真实写入读回、真实宿主等待中 `queue` 立即起回合与发版前全量/真实 UI E2E 留待后续实测，本轮未声称完成。
- 验证级别：`auto`
- 渲染面：`host-native`（理由：R88 为纯服务端目标引擎/需求守卫逻辑与结构化 plugin-control 文本消息，复用宿主原生会话与消息渲染，客户端零改动、零新增自绘组件，用户可见界面/胶囊/卡片/通知均无变化。）
- 自动化验证：
  - `tests/requirements/requirement-wake.test.ts` :: `必测反例·今天的真实场景：一条需求标 in_progress、子会话已结束，另有可开工需求 → 必须唤醒主控一次且只一次`
  - `tests/requirements/requirement-wake.test.ts` :: `必测反例·子会话在排队：仍是 running/initializing → 该需求算有人在做，不能当空着（10 分钟退出由甲调度器保证）`
  - `tests/requirements/requirement-wake.test.ts` :: `必测反例·所有剩余需求都有真实依赖或在等用户 → 不提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `必测反例·远端主机离线 → 记未知，不误报为有人在做也不误报为空着`
  - `tests/requirements/requirement-wake.test.ts` :: `必测反例·用户停止目标 → 零提醒（手动暂停同理）`
  - `tests/requirements/requirement-wake.test.ts` :: `多需求共用一个会话：运行中同时覆盖多条；结束后一次提醒列全，且只再提醒一次`
  - `tests/requirements/requirement-wake.test.ts` :: `会话结束与提醒发送同时发生：结束事件恰逢提醒在途/重复投递，只有一个提醒被确认；先看到运行中也不会漏`
  - `tests/requirements/requirement-wake.test.ts` :: `探查只拿到部分主机：已探到的运行中子会话仍算有人在做，但其余需求一律未知不提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `重启后不重复提醒：持久化的已提醒指纹经序列化恢复后抑制同一事实组；事实变化才再提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `用户刚发消息时让位：有真实用户消息待处理时零提醒且不记指纹；之后主控正常结束同一事实仍能提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `未归属的运行中子会话（R91：未登记且标签未指向未关闭需求）单独列出完整 agentId、主机与标题并给出 requirement_upsert/assignees 写法；不影响旧会话也不阻塞任何需求`
  - `tests/requirements/requirement-wake.test.ts` :: `原因过期：写明「暂不开工：」并引用运行中会话时暂缓；该会话结束后原因自动失效、需求重新算空着并提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `原因过期边界：引用多个会话时任一结束即失效；引用会话在完整探查中消失视为已结束；覆盖不完整时不冒充失效也不提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `原因解析：只认「暂不开工：」/「暂不开工:」前缀；无会话引用的原因持续有效直到被改写；普通备注不算原因`
  - `tests/requirements/requirement-wake.test.ts` :: `原因引用会话同时该需求有带标签的运行中子会话：有人在做优先；会话结束后原因过期并重新变为空着`
  - `tests/requirements/requirement-wake.test.ts` :: `主控本轮自己处理过的需求不算空着；其他空着照常提醒；下一轮仍无人执行会重新提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `状态表优先级与旧数据：closed/merged > waiting > blocked > busy > main_handled > deferred > unknown > empty`
  - `tests/requirements/requirement-wake.test.ts` :: `指纹确定性：输入顺序/标签顺序/空白不影响同一事实组；空着集合成员、状态或修订变化才产生新指纹`
  - `tests/requirements/requirement-wake.test.ts` :: `提醒正文：列编号与依据、要求立即开工/设真实依赖/写原因；消息命名空间属于插件通知而非自动续跑`
  - `tests/requirements/requirement-wake.test.ts` :: `不修改入参：判定前后深拷贝一致`
  - `tests/requirements/requirement-wake.test.ts` :: `纯 JS SHA-256 指纹哈希：零 node 依赖且与标准向量/非 ASCII 字节一致`
  - `tests/goal/requirement-wake-engine.test.ts` :: `① 真实空等场景：in_progress 子会话已结束且另有可开工需求 → 主控被唤醒；忽略后下一正常回合再次提醒（R92.3，上限 3）`
  - `tests/goal/requirement-wake-engine.test.ts` :: `①-b 自动续跑回合正常结束也是主控正常结束：不会把更早的真实用户历史误判成用户抢发，事实变化照常再提醒`
  - `tests/goal/requirement-wake-engine.test.ts` :: `①-c 空着提醒后主控派了带标签子会话（即使没改需求修订号）→ 清旧指纹；该会话结束 → 同一修订号也能重新提醒`
  - `tests/goal/requirement-wake-engine.test.ts` :: `② 等待其他子会话：普通续跑仍被抑制，专用 goal-requirement-wake 只提醒空着需求，不动计数/等待事实`
  - `tests/goal/requirement-wake-engine.test.ts` :: `②-b 等待远端子会话：recordRemoteHosts 写入的 remoteWait 不被专用提醒清空或改写`
  - `tests/goal/requirement-wake-engine.test.ts` :: `③ 所有剩余需求都有真实依赖或在等用户 → 零守卫提醒，普通续跑照常且不写去重字段`
  - `tests/goal/requirement-wake-engine.test.ts` :: `④ 远端主机离线：空着需求记未知，不提醒、不清空也不改写已持久化的旧指纹`
  - `tests/goal/requirement-wake-engine.test.ts` :: `⑤-暂停 用户暂停目标：撤回排队中的守卫提醒并清空守卫状态，零新增提醒`
  - `tests/goal/requirement-wake-engine.test.ts` :: `⑤-停止 用户停止/取消目标：撤回排队守卫提醒、清空状态、零新增提醒`
  - `tests/goal/requirement-wake-engine.test.ts` :: `⑤-用户插话 真实用户消息刚到达：让位并撤回排队守卫提醒、清空守卫状态，不抢占用户回合`
  - `tests/goal/requirement-wake-engine.test.ts` :: `⑤-重启 remindedFingerprint：重启后同一事实不重复提醒，且不改写已送达指纹`
  - `tests/goal/requirement-wake-engine.test.ts` :: `⑤-重启 pending：已落盘待发提醒（含已送达但未回写）按原 messageId 核对/续传恰好一次，随后指纹去重`
  - `tests/requirements/requirement-wake.test.ts` :: `abandonedFingerprint：有界放弃的同一事实不自动重建提醒，事实变化或正常离开空着态后可重新开始`
  - `tests/goal/requirement-wake-engine.test.ts` :: `F-01a 专用提醒确认失败一次后送达完成：不独占 reconcile，正常 goal-continue 按期发送且 running 时不空转定时器`
  - `tests/goal/requirement-wake-engine.test.ts` :: `F-01b 专用提醒确认持续 unknown：有界上限后落盘释放为 abandoned，不无限轮询也不堵死正常续跑`
  - `tests/goal/requirement-wake-engine.test.ts` :: `F-02 同一回合重复 reconcile 仍保留 main_handled：onChoicesChanged 二次触发绝不重提醒或误报 R83 未处理`
  - `tests/goal/requirement-wake-engine.test.ts` :: `F-04a 手动取消运行中的 guard 回合（turn.after canceled）：terminal user_stopped 清净 requirementWake`
  - `tests/goal/requirement-wake-engine.test.ts` :: `F-04b 普通续跑捎带 pending 且确认 lookup_only 后手动取消：continuationIntent 与 requirementWake.pending 一并清净无孤儿`
  - `tests/goal/requirement-wake-engine.test.ts` :: `②-c S-03 专用提醒被宿主真实消费进入 guard 回合后 waitingLocal 保留，续跑计数仍为零`
  - `tests/goal/requirement-wake-engine.test.ts` :: `S-01 需求读取失败不当作确实为空：基线不可靠时本轮守卫降级不误报，下一正常回合恢复`
  - `tests/goal/requirement-wake-engine.test.ts` :: `S-02 真实用户消息判定查询失败时 fail-closed 让位：本轮零提醒，不抢发`
  - `tests/goal/requirement-wake-engine.test.ts` :: `O-02 所有开放需求已关闭而清空清单时，旧 remindedFingerprint 一并清净`
  - `tests/goal/requirement-wake-probe.test.ts` :: `F-03 远端畸形条目严格 fail-closed：{agent: undefined}/null、缺 id、缺 status、畸形 labels 均判 failed/childrenUnknown`
  - `tests/goal/requirement-wake-probe.test.ts` :: `F-03 远端正常规范条目行为不变：running 阻塞等待、idle 放行且覆盖 complete`
  - `tests/goal/requirement-wake-probe.test.ts` :: `F-03 本机畸形/缺 id 条目严格 fail-closed：localComplete:false 且不静默忽略运行中子会话`
  - `tests/goal/requirement-wake-probe.test.ts` :: `F-03 主机目录行畸形（缺 serverId 等）不得静默跳过：observation.directoryOk:false 判不完整`

### REQ-41：R91 归属登记 + R92 需求 upsert 硬约束与守卫再次提醒（派单 240-B，v0.6.0 候选，开发期版本保持 `0.5.9`）
- 状态：`active`
- 来源：派单 240-B（`artifacts/self-check-240/240-B-sw-rules.md`，2026-12-25；主控已核实 `agent.create.before` 无 labels、`agent.open.before` 在目标主机且会误伤孙会话，故全部在主控侧需求服务与守卫完成，不做创建时拦截）。R91/R92 为新的用户原始要求，取代 REQ-40 中「标签为唯一归属来源」「同一组事实只提醒一次」等旧口径；REQ-20/REQ-28/REQ-36 的既有提醒继续保留，仅在本次未违反新硬约束的开放/旧混批/进展混批上生效。
- 原始需求：**R91 归属登记**：① `requirement_upsert` 条目新增 `assignees`：会话 agentId 数组（完整 UUID、去重、上限 10、整体覆写、`[]` 清空）；存储、精简回显、旧数据读取、迁移与各处 schema 同步支持；旧数据没有该字段照常可读。② 守卫判定：运行中的子会话只要被登记到某条未关闭需求，就以登记为准、忽略它的旧标签；没登记的仍按标签算；会话结束后不再算有人在做。③ 未归属会话 = 运行中，既没有登记到未关闭需求，标签也没有指向任何未关闭需求（含标签写错、指向已关闭需求）；提醒正文列出完整 agentId、主机与标题，并给出可直接照做的写法：`requirement_upsert` 传该需求 id 与 `assignees`。**R92 硬约束（整批拒绝、零落盘；错误信息点名编号并写明三种以内的改法）**：① 本次调用把某需求从其他状态改为 `in_progress`，而按本次调用后的结果仍有更小、可推进的 `pending` 需求，且后者没有有效的「暂不开工：原因」→拒绝；同一次调用里一并开工或写明原因即通过；目标需求 `userPriority: true` 时放行；大小与可推进判断复用现有 `requirementSizeRank`/`isAdvanceableRequirement`。② 本次调用显式设置 `batch` 或 `area`，新形成大小悬殊（small+large）或跨 area 的混批→拒绝；此前已存在的混批、仅因 `size` 随进展变化形成的混批不拒绝，保留现有提醒；无关更新不受影响。③ 守卫再次提醒：同一组空着事实，在上次提醒送达后主控又正常结束了新的一轮却仍未处理时，可再次提醒，同一组事实累计最多 3 次，之后静默到事实变化；计数须持久化，重启不清零、不重复发送；用户消息优先、探查不完整不提醒、手动停止不提醒等现有规则全部不变。**文案与文档**：`agent-tools.ts` 工具描述与注入规则同步更新，用替换和精简、不净增篇幅；`REQUIREMENTS.md`、`OVERVIEW.md`（本仓无 `CHANGELOG.md`，按共享 `check-docs` 规则版本说明唯一源为 `OVERVIEW.md`）与测试绑定同一提交更新，版本号留给发版脚本；只本地提交 `dev`，不推送、不发版、不改线上插件。
- 验收场景与真实宿主契约：
  1. **R91 契约与迁移**：`shared/contracts.ts` 的 `requirementItemSchema`/`requirementBriefItemSchema` 新增可选 `assignees`（完整 UUID、≤10），旧条目/旧文档无该字段 100% 可读；`server/requirements/agent-tools.ts` 入参 schema 收录并拒绝畸形；`server/requirements/service.ts` 整批校验完整 UUID、去重后 ≤10、小写规范化、整体覆写、只改其他字段保留、`[]` 删除字段；`toRequirementBriefItem` 仅在非空时回显副本；`cloneItem` 复制数组；`MERGED_LOCKED_FIELDS` 含 `assignees`（被并入项不可改、合并/拆回不得夹带）；旧账本迁移复用同一 schema 无损保留。
  2. **R91 守卫覆盖判定**：`shared/requirement-wake.ts` 的 `computeActiveChildCoverage` 只纳入 `running/initializing`；完整 agentId 大小写不敏感匹配未关闭需求的 `assignees`（已并入/done/cancelled 不算未关闭）；命中登记只覆盖登记的那些需求并忽略旧标签，登记多条同时覆盖；只登记到已关闭需求或未登记仍按标签，且标签只对仍存在且未关闭的需求有效；会话 idle/closed/error/missing 或重新变空后不再算有人在做；远端同名 agentId 与登记一致覆盖；本机/远端重复同一 agentId 在 `activeChildIds` 去重。
  3. **R91 未归属会话与提醒**：运行中且覆盖集为空（未登记，标签空白/写错/指向不存在或已关闭需求）进入 `unassignedRunningChildren`（按 hostId+agentId 去重、排序）；正文逐条列出完整 agentId、主机 `hostId`、标题（缺失写「（无标题）」，换行折叠），最多展开 12 条并注明其余数量；给出示例 JSON `{"items":[{"id":"<空着需求id>","assignees":["<完整agentId>"]}]}` 与 `requirement_upsert`/`assignees` 说明；已登记会话不再列入且其需求算 busy；只有未归属会话而无空着需求时不单独发消息；`server/goal/remote-probe.ts` 远端探测带回 `agent.title/name`，`server/goal/engine.ts` 把 `item.assignees` 与 `state.remindedCount/remindedTurnId`、`lastTurn.turnId` 传入纯函数。
  4. **R92.1 开工顺序**：`RequirementService.upsert` 在整批校验、合并/改指/自动解除/循环检测之后、写盘之前统一评估最终清单；仅对本次显式把新条目或非 `in_progress` 既有条目置为 `in_progress` 的编号检查（已是 `in_progress` 的继续更新、重复传 `in_progress` 不触发）；候选为最终 `status=pending`、`isAdvanceableRequirement`（未关闭、非 waiting、无生效 blockedBy）、`requirementSizeRank` 严格小于目标；已有有效 `parseDeferReason(latestNote)`（`暂不开工：`/`暂不开工:` 非空）不阻挡，空原因/普通备注不豁免；目标最终 `userPriority===true` 放行；同批把候选一并开工或同批写原因即通过；多个候选中任一未写原因即拒并只点名未解决者；拒绝错误点名目标与更小 pending 编号并给出一并开工/changeNote 写原因/目标 userPriority:true+userPriorityReason 三种改法。
  5. **R92.2 分批硬约束**：按最终未关闭（非 merged/done/cancelled）条目的非空 `batch`（trim 精确）分组，复用 `requirementSizeRank` 极差 ≥2 或 `requirementAreaKey` ≥2 个非空 area 的现有混批口径；评估每一最终冲突批次：调用前该批已存在任一冲突（旧混批）→放行；把本次显式设置 `batch`/`area` 的条目还原为调用前值做反事实，若冲突仍存在（仅因 size 随进展变化、状态重开等非显式编批原因）→放行并保留现有 `computeRequirementNudges` 分批提醒；仅当冲突由本次显式 batch/area 新造成才拒绝；拒绝零落盘并点名批次、冲突成员编号/大小/area 及移出/统一/拆分三种以内改法；合理编批（同 area、rank 差 ≤1）、清空/移出 batch、无关更新、显式重设与旧值相同均不受影响。
  6. **整批拒绝与零落盘**：任一条基本校验、合并/依赖校验或 R92.1/R92.2 硬约束失败都在 `tx.write` 之前抛错，不改变 `items`/`nextSeq`/`revision`/metadata 写入次数；被拒批次中合法新条目/合法更新一并回滚（仅内存副本）；之后按放行方式重试可成功；并发 upsert 经共享事务管理器串行，不同需求 assignees 不丢、同一需求整体覆写收敛为最后一次、一笔被拒不阻塞另一笔合法写入。
  7. **R92.3 持久计数与再次提醒**：`RequirementWakeFacts.turn.turnId` 与 `previous.remindedCount/remindedTurnId` 进入纯判定；`judgeRequirementWake` 输出 `nextRemindedCount`；新指纹从 1 起，同指纹上次已送达且计数 <3、当前 turnId 与 `remindedTurnId` 不同（主控又正常结束新一轮）才提醒 `previousCount+1`；同一回合重复评估、计数达 3、待确认 `already_pending`、已放弃 `abandoned_same_facts` 均静默；用户 justMessaged 为 `yield_user` 不改写计数、探查不完整 `observation_incomplete` 冻结旧指纹/计数、目标暂停/停止/关闭或回合非正常完成/主控未 settled 为 `inactive` 保留计数；旧文档无计数/轮次按已提醒 1 次兼容，脏计数收敛到 1..3；事实变化（新增/修订/处理导致空着集合变化）新指纹重置为 1；离开空着态 `nextRememberedFingerprint=null`、`nextRemindedCount=0`。`shared/goal/contracts.ts` 的 `goalRequirementWakeSchema` 持久可选 `remindedCount(1..3)/remindedTurnId`，`goalRequirementWakePendingSchema` 持久可选 `turnId`；`server/goal/engine.ts` 的 `requirementWakeDeliveredState` 在专用提醒确认送达或普通续跑捎带受理（`commitAcceptedContinuation`）时原子转写计数与送达回合，`createDedicatedRequirementWake` 拒绝并发已推进/已达上限的重复创建；`fingerprintOf` 纳入新字段，`clearRequirementWakeRemembered` 清理新字段，真实用户消息/暂停/停止/归档的既有清理与撤回不变。
  8. **文案与文档**：`buildRequirementChecklistPrompt` 规则同步 `assignees` 登记覆盖旧标签、更小可推进 pending 禁改 `in_progress` 的三种放行/豁免、显式 batch/area 新混批拒、守卫同事实最多提醒 3 次；实测 both=1007 / onlyUpsert=869 / onlyList=233（均 ≤ 基线 1046/869/273）；`requirement_list` 描述 372（≤373）、`requirement_upsert` 描述 1100（≤1108）新增 assignees 与硬约束口径；`OVERVIEW.md` 更新现时态说明与 `### Unreleased` 版本说明。
  9. **测试证据**：旧代码 `f129b56` 红基线：新需求定向套件（服务/纯函数）35 项 28 失败 7 通过（7 项通过为原本就应放行的正控/无违规场景），引擎 `tests/goal/requirement-wake-engine.test.ts` 27 项 5 失败 22 通过（新增 5 项全红）；穷尽放行/拒绝/整批零落盘/旧数据/迁移/登记覆盖旧标签/远端同名/idle 后变空/标签指向已关闭/第 1-4 次与重启/提醒期间用户消息/并发 upsert 等场景；实现后定向与全套门禁绿见报告 `artifacts/self-check-240/report-240-B.md`（不入 Git）。
- 验证级别：`auto`
- 渲染面：`host-native`（理由：R91/R92 为需求存储契约、Agent 工具 schema/描述、服务端硬约束、目标引擎守卫状态纯函数与持久字段，不新增或改动客户端组件、胶囊、卡片、通知或用户可见布局；`assignees` 仅随精简 items 数据回显。）
- 自动化验证：
  - `tests/requirements/r91-r92-service.test.ts` :: `旧数据无 assignees 照常解析；合法完整 UUID 数组可选；非法格式/超 10 个被 schema 拒绝`
  - `tests/requirements/r91-r92-service.test.ts` :: `精简回显保留 assignees（无值/空数组不出现），仍不泄漏 detail 与未知字段`
  - `tests/requirements/r91-r92-service.test.ts` :: `新增/更新 assignees：完整覆写、去重、小写规范化、[] 清空；只改其他字段时保留；精简与全文回显同步`
  - `tests/requirements/r91-r92-service.test.ts` :: `assignees 校验：非完整 UUID、非数组、去重后超过 10 个一律整批拒绝零落盘；10 个通过`
  - `tests/requirements/r91-r92-service.test.ts` :: `旧文档（无 assignees 字段）读取/列表/更新照常；被并入项不可改 assignees，合并时也不能夹带 assignees`
  - `tests/requirements/r91-r92-service.test.ts` :: `工具入参 schema 收录 assignees 并拒绝畸形输入`
  - `tests/requirements/r91-r92-service.test.ts` :: `旧账本迁移无损保留 assignees，同时旧数据（无该字段）照常可读`
  - `tests/requirements/r91-r92-service.test.ts` :: `本次把大需求从 pending 改为 in_progress，仍有更小可推进 pending 且未写明原因 → 拒绝并点名编号与三类改法，整批零落盘`
  - `tests/requirements/r91-r92-service.test.ts` :: `放行一：同一次调用把更小 pending 一并改为 in_progress`
  - `tests/requirements/r91-r92-service.test.ts` :: `放行二：同一次调用给更小 pending 写明「暂不开工：原因」；此前已写明的有效原因同样放行`
  - `tests/requirements/r91-r92-service.test.ts` :: `放行三：目标需求 userPriority:true（同批设置或此前已持久化）即放行`
  - `tests/requirements/r91-r92-service.test.ts` :: `无效原因（空原因/无前缀）不算写明；被阻塞或 waiting 的更小 pending 不阻挡；同尺寸与更大 pending 不阻挡`
  - `tests/requirements/r91-r92-service.test.ts` :: `新建即 in_progress 的大需求、从 done 重开为 in_progress 同样受约束；已是 in_progress 的继续更新不触发`
  - `tests/requirements/r91-r92-service.test.ts` :: `多个更小 pending 中只要有一个未写明原因就拒绝，错误只点名未解决者并给出三种以内改法`
  - `tests/requirements/r91-r92-service.test.ts` :: `显式把 large 放进已有 small 的 batch → 新形成大小悬殊混批，拒绝并点名批次与编号，整批零落盘`
  - `tests/requirements/r91-r92-service.test.ts` :: `显式把不同 area 的条目放进同一 batch → 新形成跨 area 混批，拒绝；area 比较忽略大小写与首尾空格`
  - `tests/requirements/r91-r92-service.test.ts` :: `显式 batch 把既有条目移入另一批造成新混批、或显式 area 改写既有条目造成跨 area → 拒绝`
  - `tests/requirements/r91-r92-service.test.ts` :: `放行一：此前已存在的混批不拒绝（命中旧批、追加同类或显式重设旧 batch 值均保留原提醒）`
  - `tests/requirements/r91-r92-service.test.ts` :: `放行二：仅因 size 随进展变化形成的混批不拒绝，保留现有分批提醒（不显式设 batch/area 或仅重设同值）`
  - `tests/requirements/r91-r92-service.test.ts` :: `放行三：无关更新、合理编批（同 area 大小相近）、清空/移出 batch 均不受影响`
  - `tests/requirements/r91-r92-service.test.ts` :: `并发登记不同需求的 assignees 全部保留；同一需求并发整体覆写按队列顺序收敛为最后一次`
  - `tests/requirements/r91-r92-service.test.ts` :: `并发 upsert 中一笔违反硬约束整批拒绝零落盘，另一笔合法写入照常生效`
  - `tests/requirements/r91-r92-service.test.ts` :: `同一批既把大项改 in_progress 又显式编入混批：整批零落盘，脱敏限长内同时点名两类编号/批次并给三种改法`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 登记覆盖旧标签：运行中子会话登记在未关闭需求上，只按登记算，旧标签指向的另一需求变空着`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 登记覆盖旧标签：登记到多个未关闭需求同时覆盖；登记匹配忽略大小写`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 没登记的仍按标签算；登记到已关闭需求不覆盖旧标签（旧标签指向未关闭需求仍算有人在做）`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 会话结束后不再算有人在做：登记仍在但子会话 idle/closed/missing → 需求重新变空并提醒`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 同名会话在远端：按完整 agentId 登记覆盖远端子会话的旧标签；本机与远端同名 ID 都按登记算`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 标签指向已关闭需求或写错：运行中子会话算未归属，提醒列出完整 agentId、主机与标题`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 未归属会话：未登记且标签空白/逗号/指向不存在需求；登记到未关闭需求后立即不再列入`
  - `tests/requirements/r91-assignment-wake.test.ts` :: `R91 只有已归属会话在跑且没有空着需求 → 不因未归属提示单独打扰；未归属提示与空着提醒共用一条消息`
  - `tests/requirements/r92-repeat-wake.test.ts` :: `R92.3 第 1/2/3 次提醒逐轮递增，第 4 次起静默到事实变化；同一回合重复评估绝不重复提醒`
  - `tests/requirements/r92-repeat-wake.test.ts` :: `R92.3 重启恢复：持久化的计数与轮次经 JSON 往返后继续生效，不在重启时重复发送，也不清零`
  - `tests/requirements/r92-repeat-wake.test.ts` :: `R92.3 旧文档只有 remindedFingerprint 没有计数/轮次：按已提醒 1 次兼容，下一正常新回合可第 2 次，累计仍封顶 3`
  - `tests/requirements/r92-repeat-wake.test.ts` :: `R92.3 待确认/已放弃优先于再次提醒；让位用户、探查不完整、手动停止/暂停/非正常结束等现有规则不变`
  - `tests/requirements/r92-repeat-wake.test.ts` :: `R92.3 主控本轮处理了部分需求导致指纹变化：按新事实组重新计为第 1 次；只剩同一事实组时沿用旧计数`
  - `tests/goal/requirement-wake-engine.test.ts` :: `R91 引擎接线：运行中子会话登记在 R83 assignees 上，旧标签指向 R84 也以登记为准，只提醒真正空着的 R84`
  - `tests/goal/requirement-wake-engine.test.ts` :: `R91 引擎接线：远端运行中子会话未归属时列出完整 agentId、主机、标题与 requirement_upsert/assignees 写法`
  - `tests/goal/requirement-wake-engine.test.ts` :: `R92.3 第 1/2/3 次提醒逐轮递增并持久计数，同回合重复评估不重发，第 4 次起静默到事实变化`
  - `tests/goal/requirement-wake-engine.test.ts` :: `R92.3 重启恢复：持久计数在插件重启后不清零、启动扫描不重复发送，下一正常回合继续第 3 次后封顶`
  - `tests/goal/requirement-wake-engine.test.ts` :: `R92.3 提醒期间真实用户发消息：用户优先、撤队列并清净旧守卫状态；用户回合正常结束后才允许重新提醒`
  - `tests/goal/requirement-wake-engine.test.ts` :: `① 真实空等场景：in_progress 子会话已结束且另有可开工需求 → 主控被唤醒；忽略后下一正常回合再次提醒（R92.3，上限 3）`
  - `tests/goal/requirement-wake-engine.test.ts` :: `①-b 自动续跑回合正常结束也是主控正常结束：不会把更早的真实用户历史误判成用户抢发，事实变化照常再提醒`
  - `tests/requirements/requirement-wake.test.ts` :: `未归属的运行中子会话（R91：未登记且标签未指向未关闭需求）单独列出完整 agentId、主机与标题并给出 requirement_upsert/assignees 写法；不影响旧会话也不阻塞任何需求`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端顺序：用户指定优先的大需求放行开工（R92.1）；之后只给在办大需求补 remaining 不重复弹顺序提醒，requirement_list 全量仍报告`
  - `tests/requirements/r79-guards.test.ts` :: `R79 服务端分批：同 area 大小相近合理编批不误报；显式把不同 area 新编入同批被 R92.2 拒绝且整批零落盘`
  - `tests/requirements/r79-guards.test.ts` :: `R79 规则文案：工具规范与工具描述统一分批提醒与先完成先发拆批口径，规范总长度仍守既有上限`
  - `tests/requirements/r67-merge-batch.test.ts` :: `新增返回同 area 未完成项（编号/标题/大小/还差/batch，按新排序）；无同类不返回；再次更新不重复返回；size 进展形成同批 small+large 按 R79 仅弹一条分批提醒`
  - `tests/requirements/r66-order.test.ts` :: `被等需求 done 后自动移除对应 blockedBy 并记历史；仍有阻塞时不误报可开工，不改 status`
  - `tests/requirements/r66-order.test.ts` :: `最后一项依赖取消后全部解除：恢复可推进、提醒可以开工、next 指向它而不是已完成/阻塞项`
  - `tests/requirements/r66-order.test.ts` :: `面板手动 set_status 关单同样自动解除：等待者移除引用、记历史、不改状态；RPC 后 list 可提示开工`

## 非目标与显式取舍

- R48 v0.3.2 独立发版时不做自由文本输入且不向子会话/background/非交互会话开放、不含 R50 目标等待；R50 已随 v0.5.0 以 text 纯文字问答、子会话程序级双层硬拦截与目标模式 `waiting_user` 防空转补齐，R196（REQ-32，待随 v0.5.1 发版）进一步补齐客户端目标胶囊待确认投影与单选无障碍 selected；只读会话无 workspace.write 权限时模型退回文字编号列表。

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

- `2026-12-24`（派单 226 阶段二测试门禁稳定性补丁，v0.5.7 发布前；仅测试文件，无产品行为改动）：首次原版 `release.mjs 0.5.7` 在 `verify:ui` 既有 `tests/browser.mjs` 第二检查点失败（`[session-workbench]` 胶囊已是「批注 · 2」且 `attachmentCount('a1')===1`，但立即读取的已发布聚合附件 `identifier` 仍是旧修订「批注 · 1」）。经查为**测试缺陷**而非产品缺陷：`tests/browser-host.jsx` 按真实宿主节奏通过 `setTimeout` 异步发布 `state.attachments`，旧测试仅等待 `attachmentCount===1`；加入第二问时旧/新修订计数均为 1，高负载（并行槽位任务 + Edge 回退）下发布定时器晚于断言，读到旧快照。修复仅改 `tests/browser.mjs`：该检查点改为等待 `attachmentItems('a1')` 恰 1 项且 `identifier === '批注 · 2'`、`text` 含「第二问」的发布就绪门后再执行原有断言；原断言逐条保留未削弱，未改产品代码/脚本。诊断与重跑证据 `artifacts/self-check-204/r82-popover-anchor/release/DIAGNOSIS-test-browser-attachment-publish.md`；修复后重跑全套门禁与发布日志在 `release/logs/`，`OVERVIEW.md` Unreleased 同步记录本条。

- `2026-12-24`（派单 226 阶段二，v0.5.7 发布：在阶段一基础上仅限 `session-workbench` 工作树精准同步 228-M、补测、全套门禁、普通提交推 `origin dev`、原版 `scripts/release.mjs 0.5.7` 零绕过发版并原子推送 `dev`/`main`/`tags/v0.5.7`、仅升级公司-pc 该插件；证据 `artifacts/self-check-204/r82-popover-anchor/release/` 不入 Git）：**精准同步 228-M 共享母版（PEM 私钥整块脱敏 + SDK 诊断日志默认 `pathMode:"all"`）并随 v0.5.7 发布 R82 修复**。仅执行 `node scripts/sync-gates.mjs --apply --repos session-workbench`，实际内容变化三项共享模板：`shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，103810B；整块遮蔽 PEM 私钥 armour+全部正文含不足 32 字末行、CRLF/JSON 转义/未闭合截断 fail-closed，证书/公钥保留）、`server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`，48854B；`createSanitizedSdkLogger` 默认 all：主目录→`~`、其余 POSIX/Windows/自定义盘符/UNC→`[路径已隐藏]`、PEM/凭据→`<REDACTED>`、邮箱遮蔽，显式 `pathMode:"home"` 才保留旧非主目录诊断路径；`redactAndCapLog` 公开默认 home 不变）、`tests/shared/path-redaction-vectors.json`（**当前 487 条**，SHA-256 `a494b1f3…`，133830B，新增 `d228m-*` 10 条）；其余门禁/发布脚本与模板本来一致，被 --apply 重写后 Git 无差异，`package.json` 未改。测试：`tests/shared/path-redaction-vectors.test.ts` 硬编码下限/注释 237→487；新增 `tests/shared/fix-228m-master.test.ts` 三条强回归（定向 3/3 通过）：三真实出口 `sanitizeText`/`sanitizeError`/`formatDisplayError` 多行、CRLF、未闭合截断合成 PEM 整块替换为单个占位符且前后诊断保留/幂等/证书不误伤；`createSanitizedSdkLogger` 默认 all 对对象/消息内 POSIX、Windows、UNC 路径全部遮蔽且主目录 `~`、PEM `<REDACTED>`、sk- 凭据 `<REDACTED>`、邮箱 `[邮箱已隐藏]`，显式 `pathMode:"home"` 才保留非主目录诊断路径；487 条向量及三模板 LF 字节一致。文档：REQ-35 验收项 9 + 三条绑定与当前向量数说明，REQ-39 标题/来源/验收项 9 改为 v0.5.7 发布口径，顶栏最后更新、本变更记录、`OVERVIEW.md` 两条 `v0.5.7` 发布条目（发布脚本将 `### Unreleased` 原子提升为 `### v0.5.7（2026-12-24）`）。全套门禁经 `suite-lock.mjs` 串行通过（详见 `release/SUMMARY-R82-STAGE2.md` 与 `release/logs/`）；发布与升级回读证据同目录（不入 Git）。
- `2026-12-24`（派单 226 / R82 阶段一，后由阶段二随 v0.5.7 发布；当时基线 `dev` HEAD `f6683b0`、版本保持 `0.5.6`，仅改 `session-workbench` 工作树：不提交、不推送、不动 `main`/tag、不发版、不安装或重载插件；证据 `artifacts/self-check-204/r82-popover-anchor/` 不入 Git）：**桌面端目标胶囊切槽位后已打开面板锚点错位根治**。家-pc 真实桌面端实测 v0.5.6 暂停目标后旧末位弹层滞留旧坐标（x=1099 vs 新胶囊 x=981）；只读核实 Paseo 0.22.4 宿主模块 3680 每注册帧独立持有 popover，公开 API 仅 `openPopover`/`close` 无重锚定。新增 REQ-39 并更新顶栏最后更新；REQ-38 第 7 条桌面端“保持打开”口径标注被 REQ-39 取代，R81 三槽位相关绑定中两条改由 REQ-39 新标题承接（其余 R81 绑定与断言零削弱）。生产仅改四处：① `index.client.tsx` `createGoalPillItem` 向 `GoalPanel` 传 `ownerSlot={slot}`；② `client/goal/goal-panel.tsx` `GoalPanel` 增可选 `ownerSlot?: Exclude<GoalPillSlot,"none">`，`activeSlot = goalVisible(goal) ? goalPillSlot(runtime) : "none"`，`useEffect` 仅在 `!compact && ownerSlot && activeSlot !== ownerSlot && !error && !busy` 时经一次性闸门 `requestClose()` 关闭旧槽位弹层；`busy` 防清除在途广播先到但 RPC 失败时误关，`!goal && error`（R2-G5-04）保留脱敏错误与关闭按钮，`compact` 手机/窄屏抽屉保持打开实时刷新；③ 同类横扫 `client/requirements/requirement-panel.tsx`：外部隐藏需求胶囊时仅桌面端无错误无在途操作自动 `requestClose()`（与既有清理到 0 显式关闭共用闸门避免双关），compact 保持打开实时刷新「暂无需求」，报错保留（R2-G5-03）；④ `client/annotations/annotations.tsx` `Manager`：草稿归零且无 `session.error` 时仅桌面端一次性自动 `close()`，compact 保持打开实时刷新「0 条批注 / 暂无待发送批注」。`PendingChoicesPanel` 原已自关零改动。测试：`r81-pill-order.structure.test.tsx` 新增 6 项（R82 槽位归属/两向切槽/外部隐藏/compact 保持/报错保护），`requirement.structure.test.tsx` 新增 2 项，`annotations.structure.test.tsx` 新增 2 项；`choices-r81-browser.mjs` 将原目标面板切换段按新契约更新为 R82 断言并新增第三位重新锚定、桌面外部推送 3 向、R2-G5-04 报错保护与需求/批注同类真实浏览器场景。先红后绿：旧生产代码 `red-ui-structure.log` 6 红 112 绿（118 项）、`red-r81-browser.log` 7 红 44/51（旧桌面弹层 panelCount=1/popover left=445.234 或退化 left=24）；修复后 `green-typecheck.log` 0 错、`green-ui-structure.log` 118/118、`green-r81-browser.log` 52/52、`green-r80-browser.log` 18/18。`OVERVIEW.md` 在 `### Unreleased` 新增本条记录；证据含 `host-contract/`、`logs/`、`red-evidence/`、`green-evidence/`、`screenshots/`。

- `2026-12-24`（派单 224-C：224-M 正式母版续同步与默认遮蔽收紧回归；基线 dev v0.5.6 `ecb24ed`，仅普通推送 `origin dev`、版本保持 0.5.6、不改 main/tag、不跑 release、不装机）：v0.5.6 发布后首次续同步；经 `node scripts/sync-gates.mjs --apply --repos session-workbench,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator,paseo-island-reporter` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 `tests/shared/path-redaction-vectors.json`（475 条，SHA-256 `728c3557…`）与 224-M 正式母版逐字节一致；**当前向量计数 475 条**（原 444 条 + 31 条 `d224-*`），历史条目数字保持原样；共享 `server/local-daemon-connection.ts` 本次输出与仓内既有文件逐字节一致，`package.json` 内容与 HEAD 相同（仅 --apply 重写后 stat 变化，提交不包含）。224-M 邮箱脱敏默认遮蔽、仅保留三类整域名例外（80 项未委派资源扩展名、数字密度资源名、预发布标识受限的完整版本号）并新增 `emailPlaceholder` 回调（本仓未使用回调，仍为默认 `[邮箱已隐藏]`）。`tests/shared/fix-215b-email-master.test.ts` 追加两条 224-M 强回归（只在同步后的母版上验证，未另测旧副本红基线）：经共享母版与 `redactPrivateText`/`sanitizeText`/`sanitizeError`/`formatDisplayError` 精确断言并幂等，收紧侧覆盖混写 IDN、版本前缀真实 TLD、`dev`/`next`/`zip` 等非词表真实 TLD 与 `com1`/`co1m`/`com2024年` 数字尾标签整封遮蔽并保留外部标点/词缀/正文；放宽侧回归锁定完整版本、资源扩展名、数字密度资源名、非地址令牌与非邮箱形态原样。既有测试期望零变更；REQ-35 新增验收项 8 与两条绑定；`OVERVIEW.md` 在 `### v0.5.6` 之前重新建立 `### Unreleased` 记录本次同步；全套门禁经 `suite-lock.mjs` 串行执行通过；证据日志见 `artifacts/self-check-204/fix-224c/`（不入 Git）。

- `2026-12-24`（派单 223 / R81，v0.5.6，基线 `dev`=`origin/dev`=`5fcacb9` v0.5.5；阶段一直接在 `session-workbench` 的 `dev` 上实现并取得先红后绿定向证据，阶段二经 suite-lock 串行全套门禁后普通提交推送 `origin dev`、原版 `release.mjs` 零绕过发布并核对 `dev`/`main`/tag `v0.5.6` 同一提交，仅升级公司-pc 的 `session-workbench`；其他三台主机与真实界面实测由主控另派；证据 `artifacts/self-check-204/r81-pill-order/` 不入 Git）：**顶栏胶囊按“是否要用户操作、是否常看”重排**。用户指出把「目标」放在「需求」前不合理，随后明确指定“我觉得顺序应该是运行中的会话、待确认批注、需求目标”。新增 REQ-38 并收录两句原话，REQ-37 中已被取代的顺序与空 View 摆放描述改为指向 REQ-38，旧 R80 绑定标题同步更新；顶栏最后更新与 `OVERVIEW.md` 新增 `### Unreleased`。生产仅改三处：① `client/goal/goal-view.ts` 新增 `GoalPillSlot` 与穷举纯函数 `goalPillSlot(runtime?)`（内部 `Record<GoalDecisionState, GoalPillSlot>` 覆盖全 12 态，`hidden→none`、`paused/blocked/stopped/conversing/waiting_user→attention`、其余可见态`→rest`，runtime 为空 `→rest`）；② `index.client.tsx` 的 `createGoalPillItem(store, slot)` 同一工厂注册 `session-goal-attention` 与 `session-goal` 两槽，组件先 `goalVisible` 再按 `goalPillSlot(runtime)!==slot` 返回 `null`，文案/图标/标题/弹层零改动；注册顺序改为 `choices-pending → annotations → session-goal-attention → requirement-checklist → session-goal`，`removers` 统一清理不变；③ `client/annotations/annotations.tsx` 根 View 在 `drafts.length===0` 时使用 `position:'absolute'` 的 `DETACHED_EMPTY_PANE_STYLE`（paneRef、`collapsable={false}`、EditorModal 容器与标签跟踪均保留），有草稿时 `style===undefined` 布局照旧。测试：新增 `tests/ui-structure/r81-pill-order.structure.test.tsx`（纯函数全态、注册/解除顺序、11 个可见状态两槽隔离与 hidden/无目标）、`tests/choices-r81-browser.mjs` + `tests/choices-r81-fixture.jsx`（真实无头 Chromium：真实选区右键批注保存/删除与 `data-ca-marker`、四组合两序布局与宿主规格、无草稿间距/零前置空隙、状态矩阵、目标面板打开时暂停/继续切换）；`package.json` 增 `test:choices-r81-browser` 并纳入 `verify:ui`；更新 `tests/requirements/client.test.ts`（五个胶囊注册调用与顺序）、`tests/ui-structure/annotations.structure.test.tsx`（新增 R81 空 View 结构断言、注册/解除顺序）、`tests/ui-structure/goal.structure.test.tsx` 与 `tests/ui-structure/r196-fix.structure.test.tsx`（逻辑目标胶囊助手同时挂载两槽）、`tests/browser-host.jsx` GoalPillGallery（同时挂载两槽还原真实投影）、`tests/choices-r80-browser.mjs` 仅按新平时顺序更新顺序/图标/文案断言，其余尺寸、颜色、悬停、打开态、弹层锚定断言不削弱。先红后绿：旧生产代码未改时 `red-typecheck.log` 2 错、`red-r81-structure.log` 3 红、`red-annotations-structure.log` 2 红/6 绿、`red-client-test.log` 1 红/47 绿、`red-r80-browser.log` 10/18（8 红）、`red-r81-browser.log` 6/15 通过；实现后 `green-typecheck.log` 0 错、`green-r81-annotations-structure.log` 11/11、`green-goal-r196-structure.log` 49/49、`green-client-test.log` 48/48、`green-r80-browser.log` 18/18、`green-r81-browser.log` 43/43、`green-browser-main.log` 72 checks 全绿、`green-native-ui.log` 37/37。实测要点：两序相邻间距均 4px（含无草稿时待确认→需求与待确认→停下位目标），空根 View 0×0 且 `position:absolute`、有草稿时 static 91.031×32；待确认与批注都不显示时首个可见胶囊 left 与轨道 left 完全相等（桌面 231、手机 17），无前置空隙；手机 390 下 `scrollLeft=0`、待确认完整可见，四枚总宽沿用宿主横向轨道可滚动，主截图外另存 `*-track-end.png`。目标面板打开时状态切换：桌面与手机均点暂停/继续 RPC 成功、无报错、恒一枚目标胶囊；弹层实测**保持打开**（由原 `session-goal` 帧持有，内容随状态更新；只读面板无编辑输入不丢草稿），但夹具观测到暂停后旧帧 `raised=false` 仍用旧锚点、继续回末位后 `raised=false` 且几何落回未锚定回退位置——真实已安装宿主的该弹层锚定/raised 表现与真实界面视觉由主控另派的真机实测确认（公司-pc 阶段二只负责升级并回读版本/提交号/running 与新增日志）。阶段二随 v0.5.6 发布：经 suite-lock 串行全套门禁（typecheck、build:check、check-host-compile --managed-install、npm test（含完整 verify:ui）、check-requirements、check-docs、check-log-sanitize）通过后，普通提交推送 `origin dev`，原版 `release.mjs` 零绕过发布并核对 `dev`/`main`/tag `v0.5.6` 指向同一提交；随后仅在授权主机升级公司-pc 的 `session-workbench` 一个插件；其他三台主机与真实界面实测由主控另派。发布与升级证据见 `artifacts/self-check-204/r81-pill-order/release/`。

- `2026-12-24`（派单 221 / R80，基线 `dev` `2296441`，隔离 worktree `.work/r80-pill` 分支 `feat/r80-pill`，阶段一本地提交不推送/不合并/不改版本号/不发版/不装机）：**待确认胶囊直接复用宿主 ComposerPill + 橙色只保留图标 + 重要胶囊排前**。派单最初方案为按宿主规格自绘同几何，主控核实用户纠偏后变更方案（用户原话“这里你有必要非要自绘吗？直接复用本身的胶囊是否更简单？”），原自绘对齐改动未落地。新增 REQ-37，并同步修订 REQ-31 胶囊橙色语义为「图标橙色，其余跟随宿主」与两条 R50 浏览器绑定标题、顶栏最后更新时间。生产仅改 `client/choices/pending-choices.tsx`（`PendingChoicesPill` 删自绘 Pressable/Text/全部尺寸样式，直接渲染宿主 `ComposerPill`，`label`「待确认 · N」、0 张返回 null、点击仍开原 `PendingChoicesPanel`；`icon` 为该颜色 `useMemo` 稳定的 `MessageSquareText` 组件，`size` 用宿主传入值、颜色取 `theme.colors.statusWarning`）与 `index.client.tsx`（`registerChoicePill` 移入 `removers` 胶囊区首位，注册顺序 待确认→目标→需求→批注；全部清理函数仍完整执行；批注空 View/编辑器容器殿后且 DOM 标记不受顺序影响）。测试替身根治：旧 `tests/browser-host.jsx` 的 `ComposerPill` 是无尺寸/无图标/无圆角/无锚定的裸 button（`tests/choices-host.jsx` 无 `ComposerPill`）导致旧自绘胶囊的放大与橙色文字/边框漏检；新增 `tests/shared/host-composer-pill.jsx` 单一忠实替身（真实 0.22.4 规格、主题令牌、图标组件、悬停/按下/raised、桌面锚定与手机抽屉帧），`browser-host`/`choices-host`/`native-ui` 共用（`tests/native-ui.mjs` 旧裸 button 替身同步替换，替换后原生 37/37 通过），`tests/host-theme.mjs` 增加从真实 bundle 求值的 `hostPillTokens`；`browser-host` 另补 `seedChoices`/`seedAnnotationDraft`/`setLayout` 与每胶囊帧宿主。测试更新：`tests/requirements/client.test.ts` 注册调用序列与顺序断言、`tests/ui-structure/annotations.structure.test.tsx` 注册/解除顺序断言、`tests/choices-r50-browser.mjs` 改用宿主无障碍名定位并断言图标 statusWarning/文字边框背景跟随宿主/手机高度 32、`tests/choices-r74-browser.mjs` 改用无障碍名定位、新增 `tests/ui-structure/r80-pending-pill.structure.test.tsx` 4 条与 `tests/choices-r80-browser.mjs`+`tests/choices-r80-fixture.jsx` 18 项（桌面 1280/手机 390 × 浅/深，并纳入 `package.json` 的 `test:choices-r80-browser` 与 `verify:ui`）。先红后绿：旧代码上 client 1 红（47/48）、annotations 结构 1 红（6/7）、r80 结构 4 红、R80 浏览器 18 项全红（0/18），红基线 `artifacts/self-check-204/r80-pill/logs/red-*.log`；修复后定向测试全绿、R80 浏览器 18/18、R50 浏览器 15/15，修改前/后真实截图与实测 JSON 在 `artifacts/self-check-204/r80-pill/screenshots/`（不入 Git）。旧待确认桌面高度 32 但字号 14/600/行高 18、上下内边距 5/gap 6、文字与边框橙色、图标容器 14；手机高度 40/上下内边距 8、排最右 x=309.23..420.38 超出 390 视口。修复后四胶囊统一高度 32、字号 12px、字重 400、行高 normal、padding 4px 12px、gap 8px、圆角 16px、边框 1px、图标容器 16×16/图标 14×14；待确认最左 x=17..120.03、手机轨道 [17,373] 且 scrollLeft=0、文字未截断；仅待确认图标为 statusWarning（浅 `rgb(123, 93, 57)`/深 `rgb(192, 150, 100)`），文字 `rgb(113, 113, 122)`/`rgb(161, 165, 164)`、边框/背景同其他三枚；桌面弹层锚定胶囊上方 12px（实测 top=551/bottom=821，胶囊 top=833，左缘对齐），手机贴底全宽抽屉（bottom=844/left=0/right=390），悬停/打开 raised 背景为 surface2，关闭恢复 surface1。阶段二合入 dev、全套门禁与发版留待主控续派。
- `2026-12-24`（派单 220-B 阶段二：220-M 定稿母版同步与五类边界回归；基线 dev v0.5.4 `2296441` + 阶段一补充改动，仅普通推送 `origin dev`、版本保持 0.5.4、不改 main/tag、不跑 release、不装机）：经 `sync-gates --apply --repos`（仅五仓）同步定稿母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 444 条 `tests/shared/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）；**当前向量计数 444 条**，215/217/218 历史条目数字保持原样。`tests/shared/fix-215b-email-master.test.ts` 追加两条 220-M 强回归（旧副本红基线 6/8 → 同步后定向 8/8 绿），经共享母版与三个真实生产出口精确断言并幂等：引号内含 @ 的 `"alice@example.com"@example.org` → `[邮箱已隐藏]`；域字面量 `user@[192.168.1.1]` → `[邮箱已隐藏]`；`alice@example.网站优化` → `[邮箱已隐藏]优化` 保留「优化」；`alice@example.mov` → `[邮箱已隐藏]`；`clip@2x.mov` 原样保留。REQ-35 新增验收项 7 与两条绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；证据 `artifacts/self-check-204/fix-220b/stage2/`（不入 Git）。
- `2026-12-24`（派单 220-B 阶段一：219-Z1-05 文档历史更正，版本保持 0.5.4，仅推 `origin dev` 前阶段一仅文档改动）：按 `git show HEAD^:OVERVIEW.md` 原文把 `OVERVIEW.md` 派单 215-B 历史条目的共享向量数由 218-B 误改写的 353 恢复为当时真实的 292（`tests/shared/path-redaction-vectors.json`（292 条向量）同步为本轮 213-M 根治版）；218-B/217-M 历史条目保持 353（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）。`REQUIREMENTS.md` 顶栏最后更新与本条同步。五仓 `mkdtemp`/`os.tmpdir` 横扫复核本仓 `tests/`：注解/目标/需求夹具均在 `finally`、`afterEach cleanupFixtureRoots()`、`dispose()`、`onTestFinished`、`t.after` 中等待删除且失败会抛出；浏览器/原生 UI 的默认 `*-evidence` 目录为有意保留的审计证据输出，不改。未改运行时代码/依赖/版本/`scripts/`/共享脱敏母版。补充结构清扫：将误置在 `## 需求变更记录` 标题之前的 218-B 变更记录移回标题之后；REQ-25 的 `- 验证级别` 行移到验收编号列表末尾（`- 自动化验证` 之前），REQ-35 第 6 条编号验收项移回 `- 验证级别` 之前；只移动整行、不改写任何内容，移动前后每文件物理行排序多重集完全相等。阶段一证据见 `artifacts/self-check-204/fix-220b/`（不入 Git）。

- `2026-12-24`（派单 218-B，阶段二终轮收敛 B 批；基线 dev v0.5.4 `ca9721f`，仅普通推送 `origin dev`、版本保持 0.5.4、不改 main、不打 tag、不运行 `release.mjs`、不安装/重载线上插件）：续同步 217-M 共享脱敏母版 `shared/private-text-redaction.ts`（SHA-256 `dbf9a776…`）与 353 条 `tests/shared/path-redaction-vectors.json`；`tests/shared/fix-215b-email-master.test.ts` 追加两条 218-B 强回归锁定五类输入在三出口的精确输出、幂等与尾词保留，以及 `icon@2x.webp`/`left-pad@1.3.0-rc` 不误伤。先红 `artifacts/self-check-204/fix-218b/red-218b.log`（六仓 30 FAIL）后绿 `green-218b.log`（42/42 PASS）；全套门禁经 `suite-lock.mjs` 串行锁通过，证据均不入 Git。

- `2026-12-24`（派单 210 / R79，基线 dev v0.5.3 `493eac5435ef51542e0666d17e3d779b7a5348af`，独占可写 `session-workbench` 的 `dev`，仅普通推送 `origin/dev` 待主控验收后独立发版 v0.5.4；不改版本号 `0.5.3`、不动 `main`、不打 tag、不跑 `release.mjs`、不装机）：**需求清单程序守卫彻底根治**。新增 REQ-36（R79）：① `shared/requirements.ts` 的 `computeRequirementNudges` 扩展 `candidateChangedIds` / `touchedBatchNames`：既有较大需求在 `in_progress` 时，本次新增、改小、清空 blockedBy/依赖自动解除或把状态置回 `pending` 产生的更小可推进 pending 当次即弹「顺序提醒」，点名新候选并要求立即并行、不要叠在大需求上等待；只补大需求进展不重复轰炸，全量 list/索引仍评估所有既有顺序问题。② 新增确定性「分批提醒」：同一非空 batch 的未关闭需求含 small+large（排名极差≥2）或 ≥2 个不同非空 area（trim+忽略大小写）即提醒，点名批次与冲突编号并要求「将更小或独立模块的需求清空/拆出该 batch，先完成先发版关闭，不要被大任务拖住」；同 area 大小相近与已关闭/已取消/已并入项零误报。③ 默认最多 3 条，顺序与分批交替优先保留名额，依赖解除/缺 doneWhen 随后补入，排序稳定可复现。④ `formatOpenRequirementsIndex` 在 `<session-requirements-open>` 末尾仅当活跃 nudges 非空时追加最多 3 条严格单行「待处理提醒：」短行，每条含前缀 ≤220 字符；无 nudges 时输出逐字不变零多余行。⑤ `server/requirements/service.ts` upsert 仅把本次真正新产生/改小/解阻/置回 pending 的可推进候选交给顺序提醒，并按本次实际涉及（创建、显式更新、合并恢复/改指、自动解除等待者，含变更前后）的 batch 触发分批提醒；`requirement_list` 全量报告。⑥ `server/requirements/agent-tools.ts` 规则 6/8（含仅 list 分支）与两工具描述同步「分批提醒」「先完成先发」「清空/拆出」口径，规范长度保持两工具齐备 1046、仅 upsert 869、仅 list 272（≤旧上限 1046/869/273）。先红后绿：旧 v0.5.3 生产代码未改时新增 `tests/requirements/r79-guards.test.ts` 25 条，20 红 5 绿对照（5 绿均为防误报/零噪声/不重复对照），红基线 `artifacts/self-check-204/fix-210/red-r79.log`；实现后 R79 25/25、全量 `test:vitest` 22 文件 278/278 绿。旧 `r67-merge-batch` 仅一条旧版「同批 small+large nudges 为空」断言按 R79 加强为 mixedBatch 仅弹一条分批提醒并保留 sameArea 断言。同步新增 REQ-36、更新顶栏最后更新与 REQ-28 对应绑定、`OVERVIEW.md` 新增 `### Unreleased` 记录 R79（版本号保持 `0.5.3`）；全套门禁经 `suite-lock.mjs` 串行执行并落盘 `artifacts/self-check-204/fix-210/`（不入 Git）。

- `2026-12-24`（派单 207-A / R78 + S-01～S-06 + C-03/C-04，基线 dev v0.5.2 `28d6539f`，仅推 `dev` 不发版不改版本号/不动 main/不打 tag/不装机）：**阶段二集中根治**。新增 REQ-34（R78：目标胶囊 `ComposerPill.title` 改 `goalPillTitle(runtime)` 极简短标题「会话目标 · 短状态」≤24 字，根治 PC 悬停长 Markdown tooltip；桌面 GoalPanel 宽 432 受 maxWidth 72vw 约束、与移动端一致的字号≥13/按钮高 36/留白，三段骨架与双态测高零回归；旧 `goalPillAccessibilityLabel` 悬停原文断言按 R78 需求依据同步为短 title 断言，纯函数保留为辅助摘要不再喂给宿主）与 REQ-35（S-01 唯一 `isGoalManagedMessageId` 仅认 goal-continue/goal-relay + `user-card` 用户交互语义，S-02 `actionSubmitsSelections` 统一省略口径，S-03 submit 两阶段锁外有界发送+失败短事务回写，S-04 节流键 `${agentId}:${cardId}` 有界 256，S-05 过期未提交卡纳入淘汰，S-06 迟到 routed API 立即 dispose；C-03 manifest >=0.22.4 + 清 `agents.get` 死分支，`wake-bootstrap` 注入共享 `createSanitizedSdkLogger`，邮箱横扫新增残余邮箱兜底覆盖句末标点）。先红后绿：旧代码新增定向测试 13 红 2 绿对照 → 修后 17/17；旧 UI 结构 4 红 → goal.structure 43/43；旧真实浏览器捕获旧长 title 红基线 → browser 72/72；旧 S-02 浏览器红 → choices-r50-browser 15/15。全套门禁与证据 `artifacts/self-check-204/fix-207a/`（不入 Git）。

- `2026-12-24`（派单 200 / R74，独立工作树 `C:\ai-work\sw-r74` 分支 `feat/r74-progressive-choice-card` 基于 `origin/main` v0.5.1 `de41dfbbcc3932168a5ae387f69d8a268605db01`；仅普通推送功能分支待主控验收后授权发版 `v0.5.2`，不合 dev/main、不发版、不打 tag、不装机，插件版本保持 `0.5.1`、SDK 保持 `0.22.4`）：**确认卡片「言简意赅 + 按需展开」两层自包含结构**。先红后绿：在旧 v0.5.1 生产代码未改时先写 R74 测试并跑红基线——`tests/choices/r74-contract.test.ts` 7 条全红（新常量缺失、schema 拒收 detail/recommended、旧提示词缺分层约束、工具描述/服务未透传），`tests/ui-structure/r74-choice-card.structure.test.tsx` 7 条全红（无背景折叠开关/推荐标签/独立详情按钮与历史回看），真实无头浏览器 `tests/choices-r74-browser.mjs` 0 条通过（旧 `storedChoiceCardSchema.strict()` 拒绝持久化卡片 detail 导致待确认胶囊不渲染）；红日志 `artifacts/self-check-133/fix-200/red-r74.log` 不入 Git。实现：①`shared/choices.ts` 导出 `MAX_CARD_DETAIL_LENGTH=2000`/`MAX_ITEM_DETAIL_LENGTH=600`，`choiceCardInputSchema.detail`、`choiceItemSchema.recommended/detail` 可选 trim 限长，`storedChoiceCardSchema`/`choiceCardViewSchema`/`deriveChoiceCardView` 完整透传，`choiceInputKey` 不改；`buildChoicePrompt` 仍为 6 行并新增自包含/分层/精简摘要/折叠 detail 上限/recommended 置顶/不翻聊天记录约束；`server/choices/agent-tools.ts` 同步 description。②`server/choices/service.ts` 持久化卡片 detail（空串/纯空白不落字段），选项新字段随 items 原样落盘，`client/choices/choices-view.ts` 预览视图同步透传。③`client/choices/choice-card.tsx`：头部在标题/导语下方仅 `view.detail` 非空时渲染 `▸ 查看背景与依据` ↔ `▾ 收起背景`（`accessibilityState.expanded`，紧凑 40/桌面 24 热区）；背景正文与选项区进入中间纵向 `ScrollView`（保留换行 pre-wrap；多行/桌面 420、手机 360 既有高度规则不变）；选项行改为外层横向行「左选中区 `flex:1` + 右侧同级独立 `详情 ▸`/`收起 ▾`」，严禁嵌套 Pressable，点详情仅切换该项详述不触碰草稿；`recommended===true` 才显示柔和 accent 混合底色的「推荐」小标签（自动选对比度≥4.5 的主题前景色，浅/深色均通过 WCAG 扫描）；description 单行省略；纯文字问答快捷推荐由窄药丸改为纵向紧凑推荐条目卡片（flex:1 主体 label+推荐+单行 description，点击填 label；右侧独立详情按钮只展开理由不覆盖输入框），输入框与推荐条目一起进入可滚动中间区；历史卡（已提交/发送失败/已过期/已归档/已撤回）保留背景折叠，已提交/发送失败摘要中所选项可展开详述，终态只读以「选项详情回看」列出带 detail 的选项并可按需展开（不渲染任何 checkbox/radio 选择控件）。④`client/choices/pending-choices.tsx` 把列表可见高度预算（桌面 480/手机 560）作为 `maxHeight` 传给展开的 `ChoiceCardSurface`，卡片根 `minHeight:0` 可收缩，头部与底部操作栏固定在滚动区外；同时展开长背景与多个长选项详情时中间滚动、提交/取消吸底在视口与弹层/面板/卡片内、位置稳定，零横向溢出；多卡折叠标题条保持仅 title。⑤测试宿主 `tests/choices-host.jsx` 同步持久化 card detail、映射 `aria-expanded`、Text 以 pre-wrap 保留换行（仅测试替身）。全套 10 项门禁（`suite-lock.mjs` 串行锁零绕过）与真实无头浏览器 1280/390 浅深色截图证据存 `artifacts/self-check-133/fix-200/screenshots/`（均不入 Git），结果见 `fix-200/gates-r74.log`。
- `2026-12-24`（派单 196 / R196，独立工作树 `C:\ai-work\sw-r50` 分支 `feat/r50-goal-pill-waiting-user-fix` 基于 `origin/main` v0.5.0 `aedc2ab7ca26c1ceaf4a122b93ca799daf0b0d4a`，暂不发版不合 dev/main 不打 tag 不装机，插件版本保持 0.5.0、SDK 保持 0.22.4）：**根治家-pc 真机实测暴露的两处前端投影/无障碍缺陷**。先红后绿（旧 v0.5.0 生产代码未改）：新增 `tests/goal/r196-live-runtime-choices.test.ts` 2 条全红（GoalLiveStore 未观察 metadata，pendingChoicesCount 为 undefined）；新增 `tests/ui-structure/r196-fix.structure.test.tsx` 6 条全红（真实 GoalPill 在 idle+待确认卡时显示「续跑中」非「等待你确认」、GoalPanel 显示「即将继续」非「等待你确认」，单选 Pressable accessibilityState 仅 `{checked:false}` 缺 `selected`）；`tests/choices-r50-browser.mjs` 新增 R196 单选无障碍检查在旧代码失败（前 10 条既有 PASS 后 `aria-selected` 期望 'false' 实际 null）；`tests/browser.mjs` 新增 R196 真实目标胶囊检查在旧代码失败（前 70 条既有 PASS 后 5s 等待「等待你确认」超时，页面实际渲染「续跑中」+「待确认 · 1」）；红日志 `artifacts/self-check-133/fix-196/red-196.log` 不入 Git。实现：①`client/goal/live-runtime.ts`：`GoalLiveFields` 增加 `metadata`/`pendingChoicesCount`/`pendingChoicesEarliestExpiresAt`；`apply` 兼容全量快照 metadata 与缺 metadata 的增量 upsert（保留既有有效 metadata），调用 `shared/choices.ts summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], Date.now())` 派生；`sameFields` 比较等待字段、待确认派生值及 choices 元数据签名（同内容新对象更新不通知、引用稳定，损坏/过期 fail-closed）。②`client/goal/goal-view.ts`：新增导出纯函数 `pendingChoicesLiveFromMetadata(metadataFromAgent, metadataFromStore, now)`，两端取 `agent.metadata[CHOICES_METADATA_KEY]`，以 `choicesDocSchema` 校验有效后优选 `updatedAt` 最新有效文档（损坏不覆盖有效），统一 `summarizePendingChoices(raw, now)` 返回 `{ pendingChoicesCount, pendingChoicesEarliestExpiresAt }`；`useGoalRuntime` 将二者传入客户端 `GoalLiveSnapshot` 并以同一 `now` 调 `decide()`；已有 `goalPillRefreshAt`/定时器按 `recheckAt` 到点强制重渲染，到期自动重算。③`client/choices/choice-card.tsx`：单选行 `accessibilityState={isSingle ? { selected: checked, checked } : { checked }}`；`tests/choices-host.jsx` Pressable 替身补 `aria-selected={accessibilityState?.selected}` 供真实浏览器断言。④`tests/choices-r50-browser.mjs` 新增 R196 缺陷2 桌面 1280 真实浏览器 aria-selected/aria-checked 互斥同步检查；`tests/browser.mjs` 新增 R196 缺陷1 桌面真实无头目标胶囊检查（idle 待确认→等待你确认，running→运行中，waitingOn>0→等待子会话，提交/撤回/TTL 过期自动恢复续跑并产出截图 `r196-goal-pill-waiting-user.png`）；`test:choices-r50-browser` 仍纳入 `verify:ui`。⑤`OVERVIEW.md` 追加 `### Unreleased` 与现时态「前端目标投影与单选无障碍（R196，Unreleased）」说明、历史版本未改；`REQUIREMENTS.md` 新增 REQ-32 并同步非目标与变更记录。全套门禁与真实无头回归结果见 `artifacts/self-check-133/fix-196/gates-196.log`（不入 Git）。
- `2026-12-24`（派单 184 / R50 主仓开发，独立工作树 `C:\ai-work\sw-r50` 分支 `feat/r50-pending-choices-capsule`，基于 `origin/main` v0.4.1 `f2d6c23cea3aee59131811ed336e1103f83c46d7`，未发版未合 dev/main 未打 tag 未安装主机，插件版本保持 0.4.1、SDK 保持 0.22.4）：**统一待确认胶囊 + 单一三模式卡片 + 子会话硬禁 + queue 并发提交 + 按卡撤回/TTL + 目标模式防空转 + 跨仓权威元数据**。先红后绿：在旧 v0.4.1 生产代码上先写完整 R50 红基线（`tests/choices/r50-contract.test.ts` 9、`tests/choices/r50-service.test.ts` 9、`tests/goal/r50-pending-choices.test.ts` 5 共 23 单元测试 0 通过/23 失败；`tests/choices-r50-browser.mjs` 因新客户端 `client/choices/pending-choices.tsx` 尚未存在构建失败；红日志 `artifacts/self-check-133/fix-184/red-r50.log` 不入 Git）。实现：①`shared/choices.ts` 导出权威 `summarizePendingChoices(rawMetadataValue, now): {count:number; cardIds:string[]; earliestExpiresAt:number|null}`（唯一口径 `doc.archivedAt===null && card.submission===null && card.resolved==null && card.expiresAt>now`，fail-closed 零汇总）；`choiceCardInputSchema` 支持 `mode: multi|single|text`（默认 multi，single 多 defaultChecked 拒绝，text 省略 items/actions 默认「提交回答」、快捷推荐 ≤8）、`allowNote/notePlaceholder/noteRequired`、`resolve_user_choices` 入参 schema；存储/视图加 `mode/allowNote/notePlaceholder/noteRequired/resolved/submission.note`，旧文档默认 multi 无损解析，`expiresAt > now` 边界统一；`buildChoiceSubmitMessage` 非空 note 入 JSON；`buildChoicePrompt` 更新三模式/继续执行无需干等/resolve/子会话/Claude 原生 AskUserQuestion；`shouldInjectChoiceTools` 覆盖 parentAgentId/parentAgent/parent-server-id/dsh worker 全部子会话信号。②`server/choices/*`：`ChoiceService` create/submit/resolve/queue 回传（activeTurnBehavior:"queue"）、submission 先落盘 sendFailed 即消计数、重试保持 messageId/note、resolve 精准按卡/已撤回幂等零写/已提交拒绝、失败脱敏节流；`agent-tools` 新增 `resolve_user_choices`，两工具执行前实时核验 agents.get（旧 SDK 无 get 用 ref.refresh 兜底）命中子会话 isError 中文提示零写盘零发送；`index.server.ts` 注入 `onChoicesChanged` 回调。③`shared/goal/runtime.ts` + `server/goal/engine.ts`：GoalLiveSnapshot 新增 pendingChoicesCount/pendingChoicesEarliestExpiresAt，liveOf/fingerprintOf 用 summarizePendingChoices 派生；decide 在非 running 且无等待工作且有待确认卡时返回 waiting_user/action none/recheckAt=earliestExpiresAt（running/waitingOn>0 不受阻），nextWakeAt 按最早到期唤醒；GoalEngine.onChoicesChanged 立即 reconcile，ChoiceService 创建/提交/撤回后主动通知。④`client/choices/*`：新增 `draft-store.ts` 运行时内存 Map（键 `${hostId}:${agentId}:${cardId}`，无 localStorage，提交/撤回/过期/归档清理）、`pending-choices.tsx` 顶栏橙色 statusWarning「待确认 · N」胶囊与单卡直展/多卡折叠切换/自动切下一张/全部关闭弹层、`choice-card.tsx` 三模式合一（单选圆点互斥、text 快捷填入输入框/空回答禁提提示、补充说明输入框与回传摘要、时间线实时同步已撤回/已过期/已提交/send_failed），`index.client.tsx` 注册胶囊，`index.server.ts` queue 接线。⑤`REQUIREMENTS.md` 新增 REQ-31 并同步 REQ-26 绑定/非目标；`OVERVIEW.md` 追加 `### Unreleased` 与现时态说明，历史版本说明未改。⑥测试与真实无头浏览器：`tests/choices-r50-browser.mjs` 新增 `test:choices-r50-browser` 纳入 `verify:ui`，桌面 1280 + 390 窄屏 × 浅/深色 13 项交互断言 + 28 张真实截图（`artifacts/self-check-133/fix-184/screenshots/` 不入 Git）；全套门禁与截图证据见 `fix-184/gates-r50.log`（不入 Git）。
- `2026-12-24`（派单 176 R71 经主控验收通过 → 派单 180 合并发版：在独占克隆 `C:\ai-work\sw-r71` 分支 `feat/req-card-minimal` 先完成 R71（`01ab0e19`）并红绿验证；随后合并已发布 `origin/main` v0.4.0（R57，`744313a92accc5972b16f8bbff41231bb1636889`），经官方 `scripts/release.mjs 0.4.1` 在 `suite-lock.mjs` 互斥锁内零绕过原子发版 **`session-workbench v0.4.1`**，普通推送 `origin/dev`、`origin/main`、`v0.4.1`、`feat/req-card-minimal`；本版用户可见变化仅 R71）：**需求卡片彻底精简——列表只列出有哪些需求，不再展示大中小和「还差：…」**。用户明确纠偏：R69 虽去掉「未填写」与默认「中」，显式设置 size 与 remaining 后仍把「小/中/大」徽标与「还差：…」画在每条下方，要求需求卡片中不要展示这些，列表只需简洁列出有哪些需求。仅改 `client/requirements/card.tsx` 展示与测试/文档：折叠态移除 `sizeLabel`/`remainingText`/`blockedLabel`/`batchLabel`/`mergedLabel` 整块元信息行（`hasMeta` 整块删除），每行只剩 [状态图标 + 标题]，标题列唯一子节点即标题 `<Text>`；保留已关闭项灰化删除线标题、未完成/已结束分隔线与 `accessibilityLabel`（含编号与状态文案，已并入仍显示「已并入 Rx」）。展开态按需保留原要求（仅已并入）、已并入 Rx/批次历史标签（如有，只进展开详情）、开放阻塞的等待依据、完成标准、最新备注与未完成关单按钮；展开态同样不显示大小徽标或「还差：…」。`size`/`remaining`/`blockedBy`/`batch`/`mergedInto` 仍完整保留在数据结构、`shared/requirements.ts` 排序、`requirement_upsert`/`requirement_list` 工具契约与系统提示词供 AI 内部调度，工具 schema、`sortRequirements`、`server/requirements/`、`client/choices/*`、`client/goal/*` 零改动；R57 的 `shared/goal/`、`server/goal/`、`client/goal/`、`client/choices/`、`shared/choices.ts`、`server/choices/` 相对 `744313a` 逐字节一致。先红后绿：旧 v0.3.4 `9657d3e` 未改 `card.tsx` 上新增 `tests/requirements/r71-card-minimal.test.ts` 前三条红、排序/数据守护绿，与更新后的 `r69-meta-display.test.ts` 合计 8 failed/2 passed；真实结构测试 4 failed/27 passed；真实无头 Chromium 前 45 条既有检查 PASS 后新增 R71 桌面检查因旧 DOM 标题列 `2 !== 1` 报红（`artifacts/self-check-133/fix-176/red-r71.log`，不入 Git）。实现后 R71/R69 单测 10/10、真实结构全文件 31/31、真实浏览器全套 68 checks PASS；同步更新 `client.test.ts`、`requirement.structure.test.tsx` R66/R67/R69 四条、`browser.mjs` R66/R67/R69 六条并新增 R71 桌面 1280/390 两条真实浏览器检查，有效断言（排序、展开依据、原要求、完成标准、关单按钮、无溢出、390 触控行高）全部保留并加强；新增 REQ-30，修订 REQ-07/22/27/28/29 的 UI 口径与测试绑定。R71 测试均为 Node 原生单测/真实结构/真实无头 Chromium。合并 v0.4.0 时仅 `OVERVIEW.md`、`REQUIREMENTS.md`、`tests/shared/host-install-manifest.test.ts` 三处内容冲突，均已合并保留双方内容；`tests/browser.mjs` 自动合并同时保留 R57-P1/P2 与 R71 全部检查。合并后联合回归全绿：typecheck；build:check（`host=0.22.4 installedSdk=0.22.4`，35 client-reachable source files clean）；`check-host-compile --managed-install`；`test:unit` 1018/1018；`test:vitest` 21 files/253 tests；`test:ui-structure` 4 files/85 tests；`verify:ui`（browser 70 checks、native React lifecycle 37、choices-browser 52、choices-native 13）；`check-requirements`；`check-docs`；`check-log-sanitize`。官方 `scripts/release.mjs 0.4.1` 零绕过完成全部强制门禁并原子创建 `Release v0.4.1` 提交与带注释 tag `v0.4.1`：`package.json`/`package-lock.json`/`paseo-plugin.json` 精确 `0.4.1`（清单描述前缀 `v0.4.1`），`OVERVIEW.md` 的 `### Unreleased` 晋为 `### v0.4.1（当日）`，SDK 保持精确 `0.22.4`、`requirements.paseo >=0.22.2`；真实前后对比截图存 `fix-176/screenshots/`，完整发版/门禁日志存 `fix-176/logs/release-v041.log`（均不入 Git）。全程仅用 `C:\ai-work\sw-r71`，不安装主机、不升级主机插件、不重启正式 Paseo、不删除文件、不提交临时文件、不触碰其他工作树。
- `2026-12-23`（派单 173 / 合并 `origin/main` **v0.3.4** `9657d3ef`＋SDK 对齐宿主 0.22.4，仅推 `feat/goal-cadence` 不发版不打 tag 不合 dev/main）：①干净合并 R69（需求面板元信息去占位行，`client/requirements/card.tsx`＋`tests/requirements/r69-meta-display.test.ts` 等自动并入，R57 未改这些文件无回退）；REQUIREMENTS 冲突并列保留 R57 与 R69 记录；OVERVIEW 新增 `### Unreleased` 完整承载 R57 现时态与方案 A 保守边界。②**插件自身版本保持 main 的 0.3.4 不变**；因公司-pc 宿主已升级 **Paseo 0.22.4**，`check-host-compile` 要求宿主/声明/已装 SDK 三者精确相等，故把运行时依赖 `@getpaseo/client` 与 devDep `@getpaseo/plugin` 由 0.22.3 对齐 **0.22.4**（package-lock 同步），`paseo-plugin.json`（build/`requirements.paseo>=0.22.2`）保持与 main 逐字节一致；同步更新 `tests/shared/host-install-manifest.test.ts` 的 SDK 版本 pin 0.22.3→0.22.4（断言强度不变）。此为宿主升级所需的依赖对齐，非发版、非插件版本变更。对齐后 build:check/managed-install host=0.22.4 全绿。
- `2026-12-23`（派单 173 / **用户卡片 c-1 正式拍板方案 A**，仅推 `feat/goal-cadence` 不发版不合 dev）：独立终审（review-r57-final.md 第十章）以 0.22.3 宿主源码＋真实隔离 daemon 铁证：取消不回滚已流出的半截 `assistant_message`、也不删 `completed tool_call`，且 running→idle 一律写 `attentionReason:"finished"`（acp-agent.js:2744/2865、agent-stream-coalescer、agent-manager.js:5708/6033/6435），公开接口无法区分离线窗口内“正常完成”与“手动取消”。**方案 A**：①彻底废除离线窗口盲猜 finished 的补判自动续跑——删除 `hasCompletedTurnTerminal`（delivery.ts）及 `reconcileMissedTurn` 凭 finished 合成 `onTurnAfter(completed,recovered:true)` 的分支（同时消除终审 10.8 第2条 recovered 与实时 canceled 竞态根源）；离线 finished 一律保守停未知，不盲猜、不自动续跑、不自增 noProgressCount、不伪造 completed/recovered。②完整保留确定性重启恢复：在线已落盘 `lastTurn.completed` 经重启由 decide 恰好续一次（R57-OPTA-C）；在线已落盘有效 `retryPlan` 经重启按原 id/at/firstFailureAt 到点续跑（R57-OPTA-D）——均不依赖离线补判。③`reconcileMissedTurn` 仅保留基线登记与 error 镜像 failed 回落（受 recovered 硬不变量保护，不覆盖已停/已暂停）；离线未知回合不遗留死 autoTurn（真实用户消息 onTurnBefore  scrub 清除）。先红后绿：红基线 `fix-151/logs/r57-optA-red.log`（OPTA-A/B 红、C/D 绿）→ 全绿。新增永久回归 R57-OPTA-A/B/C/D 并同步绑定；按方案 A 同步更新 2 条依赖离线盲猜的旧正例（r57-round4-regressions「T2 整轮 finished 补判」→「T2/方案A 离线不盲猜」、「续派2 tool_call-only 补判」→「续派2/方案A 基线识别仍不限类型但离线不盲猜」，保留 tool_call 基线识别有效断言，未削弱其他）。**shared/goal 契约零变化**（停止原因/状态/重试模式无新增变更，灵动岛夹具无需刷新）。全量 tests/goal 342/342 绿。**两类已知宿主/传输边界（诚实告知，主控放行，非缺陷补丁）**：①宿主 `cancelAgent` 仅中断活动 run——失败重试等待期（wait-stop）或授权待发毫秒窗（stop@pending）调用原始取消，宿主无活动 run 可中断、不产生取消事件（not_running），界面空闲态亦无 Stop 按钮；控制目标应使用面板「暂停/编辑/删除」。②在途派发毫秒窗编辑（edit@pending）——若旧正文在点击编辑前已进入宿主在途派发（already_dispatching，跨进程管道物理不可撤回），该在途旧回合等价于运行中编辑，完成后下一轮续跑严格使用新正文，编辑后插件不重发旧正文；主控已逐毫秒核查放行。两者均不做人为延迟补丁。
- `2026-12-23`（派单 170 终审整改 / R57-F1 P0 根治＋S1 收敛，仅推 `feat/goal-cadence` 不发版不合 dev）：**R57-F1**（补判把“取消/中止后的 finished”误判正常完成、离线停止后自动复活）先红后绿根治。宿主 0.22.3 权威区分核实：`checkAndSetAttention` 只要 running→idle 即写 `attentionReason:"finished"`（agent-manager.js:6447/6458），取消回合同样 finished；`onStreamTurnCanceled` 置 idle/error（:6049）；公开时间线无 turn_completed/turn_canceled 终局条目（它们是流事件，protocol agent-types.d.ts:405/437），`turnMetrics` 仅在 turn_completed 且有 metrics 时盖章（:5854-5857）非通用。故①`reconcileMissedTurn` 的 finished 分支新增权威成功终局闸门 `hasCompletedTurnTerminal`（delivery.ts）：仅当该回合末尾为非空 assistant_message 或 completed tool_call 才补判 completed，末尾 canceled/running/failed tool 或无终局项保守停未知绝不自动续跑；②`onTurnAfter` 事务内 recovered 硬不变量：拿到最新持久文档后凡 paused/obstruction（尤其 user_stopped）或同 turnId 已 canceled/failed 终态，绝不覆盖 lastTurn/不增 noProgressCount/不清阻碍。**S1**：`withdrawQueuedPluginMessages` 前缀收窄为仅 `session-workbench:goal-continue:`/`goal-relay:`（绝不误撤 v0.3.2 多选卡片 `session-workbench:choices:*`）；`update` 编辑与 `applySwitchFact` 切号/切模型作废旧意图后同样主动撤回挂起队列消息。新增永久回归 R57-F1-1/2/3、R57-S1-1/2/3（先红基线 `.r57-logs/f1-s1-red-baseline.log` 6 红→全绿），同步 REQ-17 绑定。全量 tests/goal 338/338 绿、typecheck 通过；正常完成/tool failed 补判正例（r57-round4-regressions T2/续派2）保持绿。
- `2026-12-23`（派单 164 收尾 / 主控裁决落地，仅推 `feat/goal-cadence` 不发版不合 dev）：主控亲自核实三条异议源码全部成立，正式授权修正 `tests/goal/r57-round4-interleaving.test.ts` 两处计数不变量（原 `pendingQueueFor+actualDeliveriesFor` 未过滤消息类型，把 `goal-complete-exit` 等控制通知计为续跑，与 `continuations()` 只计续跑/接力的口径不一致）。新增 `acceptedContinuationCount` 辅助：宿主排队+已投递只按「【目标模式续跑」/「【目标模式接力」正文统计，与 `continuationCount` 语义严格一致；其余断言（旧授权零送达、同轮至多一条受理、随机双操作固定种子）未削弱。修正后交错 2/2 绿、typecheck 与 check-requirements（bindings=444）通过、完整 test:unit 972/972 全绿。驱动侧异议 2/3（项1-unknown 通过式、fake-agy gate_start 取消失真）主控另派 a83ff9ac 修复复跑，本会话不动 fix-154。
- `2026-12-23`（派单 164 接续 / R57 单一定时器重构收尾，提交 `4c15c7d`，仅推 `feat/goal-cadence` 不发版不合 dev）：① **停止后不再新受理旧正文**：核实 0.22.3 宿主 `delivery.js` Stop 仅把队列挂起保留（`hold`），后续任一提示受理会放行旧正文；新增 `GoalEngine.withdrawQueuedPluginMessages`，在执行事实作废边界（`onTurnBefore` 真实用户抢先、`onTurnAfter` canceled→`user_stopped`、`pauseGoal`、`closeGoal`、`archive`）主动 `queue.list`+`withdraw` 本插件前缀的挂起消息，best-effort 不新增定时器/不改计数。② **永久回归**：`tests/goal/r57-single-timer.test.ts` 新增 R57-ST-6（运行中停止转 user_stopped 推进 10 分钟零新发送＋挂起队列残留在真实用户回合解除前撤回，先红后绿）、R57-ST-7（插件重启保持原计划 id/at/firstFailureAt、到点恰好续一次、重启期间已到期恢复后执行一次），同步 REQ-17 绑定（bindings=444）。③ **门禁**：typecheck/build:check（host 0.22.3）/check-requirements/check-log-sanitize/check-docs 全绿；test:unit 972/971、vitest 196/196、ui-structure 81/81、verify:ui（浏览器回退 msedge＋native-ui 37）绿；灵动岛全量 201/201（classify+跨仓契约 36/36，夹具与 WIP shared 一致无需重生成）。唯一红为测试方 `r57-round4-interleaving.test.ts` 随机双操作 #3/#31 不变量把 `goal-complete-exit` 退出通知（steer 直投）计为续跑（探针证实零续跑发送、计数 0 正确），按派单「不改测试方断言、异议留主控」处理。④ **真实隔离 0.22.3 daemon**（run-all.mjs，证据 `C:\ai-work\r57\.r57-live\evidence`，driver_error=0）：7 通过/3 产品红/1 不支持；项2 模型不存在零重试转绿、项5 重启计划保持绿、项4/6/8/9/real1m 绿；项1-unknown 与项3-pending stop 红经源码/证据定位为驱动侧（项1 驱动把信息性 `planAlreadyConsumedByDueRetry` 计入通过式而计划实际完整保留；项3-pending 假 provider `gate_start` 不注册 pending 致 `session/cancel` 失真，真实运行中停止 run-stop 已绿），项3 wait-stop 为主控已裁决非缺陷。engine.ts 相对 24f3fbc 净减 475 行（2688→2213），server/goal+shared/goal 合计 4789→4795（+6，拆分不虚减）。
- `2026-12-23`（派单 164 / R57 第四轮单一定时器状态机重构，仅推 `feat/goal-cadence` 不发版不合 dev）：① **单一内存记录与唯一定时器**：`server/goal/engine.ts` 删除原多套定时器与分散账本（`timers`/`retryWake`/`closedWait`/`waitPollDue`/`Level`/`Timer`/`localReleaseWait`/`Ready`/`confirmPending` 等），收敛为每会话唯一 `AgentRuntime` 与唯一 `reschedule(agentId)` 调度入口；纯函数 `nextWakeAt(doc, live, facts, now)` 落盘于 `shared/goal/runtime.ts`，统一计算重试计划、未受理待发退避与 10 分钟截止、已受理确认窗、本机子会话清空稳定窗、closed 10 秒稳定窗及远端探测下一次唤醒，未来起点按 `now` 收敛；`reconcile` 异常按退避重排不丢唤醒，归档/删除/完成/取消/`dispose` 淘汰会话记录（在途发送期间保留 `gen` 至结束再删）。② **拆分与清理**：抽出 `server/goal/remote-probe.ts`（在途请求合并、零额外定时器、按 `paseo.parent-agent-id` 完整翻页）与 `server/goal/delivery.ts`（不限条目类型的 `hostTurnBaseline`/`hostReadyForDelivery`、排队归属判定 `settleDispatchedOwnership`、撤回完整回滚 `rollbackWithdrawnDoc`）；删除 `shared/goal/cadence.ts` 4 条死正则与 `engine.ts` 无生产者 `relay_missed` 死分支。③ **缺口根治**：修复 `model <name> not found`/`unknown model`/`model does not exist` 分诊为 `unrecoverable` 零重试；`normalizeLegacyGoalDoc` 统一迁移旧 d472 无正文编号意图为 `delivery_unknown` 并为无 `baselineAt` 但有 `lastTurn` 的旧目标补基线；系统时钟回拨未来待发戳持久收敛；`queue.withdraw` 成功完整回滚意图、计数、`recentContinuations`、`continuedTurnIds`、`lastContinuedTurnId`；核实 0.22.3 宿主源码确认空闲 `cancelAgent` 无事件且界面无 Stop 按钮。测试：`tests/goal/r57-single-timer.test.ts` 5 条单测锁定上述契约，同步 REQ-17/REQ-23 绑定。

- `2026-12-23`（派单156追加16:05，R57第三轮胶囊短状态，独立提交，仅推feat/goal-cadence不发版不删文件）：实测旧胶囊“状态词 · 24字摘要/原因”在宿主160px下把状态截断。先红 `fix-151/live-r57/pill-short-red-unit.log`（旧 goalPillLabel 仍输出“运行中 · 摘要”）、`pill-short-red-browser.log`（真实浏览器 desktop running scrollWidth=305 > clientWidth=144）。`client/goal/goal-view.ts` 的可见投影只消费唯一 `decide()` 的 runtime.state/recheckAt：运行中/等待子会话/等待你确认/已暂停/已停/续跑中/核对中/受阻/状态未知/未运行；waiting_retry 只显示本地“HH:mm 续跑”“明天 HH:mm 续跑”“MM-DD HH:mm 续跑”，不再显示重试原因、限额、摘要、次数或“目标 ·”前缀；完整原因/绝对日期/全文只在面板和以“目标，”开头的无障碍标签/tooltip。真实浏览器 R57追加-P1/P2 覆盖15行（含今天/明天/更远、全部可见状态）桌面1200与390宽，每行断言 `scrollWidth <= clientWidth`、整词可见、完整短文案与无障碍全文；`goal.structure.test.tsx` 41/41；截图 `fix151/evidence/r57-round3-capsule-short/`。其余第三轮真实验收缺口仍沿用上条记录，不由本UI提交冒充完成。

- `2026-12-23`（派单 171 / R69，独立小修，基于 `v0.3.3` `da7a566`，干净克隆 `C:\ai-work\sw-r69`，发版 `v0.3.4`）：**需求面板元信息克制展示，去掉无意义「中 还差：未填写」占位**。仅改 `client/requirements/card.tsx` 展示与测试/文档：只有 `remaining.trim()` 非空且未关闭才画 `还差：…`；只有显式 `size` 且未关闭才画小/中/大徽标（未设旧数据不画默认「中」，`requirementSizeOf`/`sortRequirements` 仍按 medium 排序，shared/工具 schema 零改动）；已关闭 done/cancelled/已并入不再画剩余大小与还差，只按需保留「批次：…」「已并入 Rx」；无任何可显示元信息时整行不渲染元信息 View（桌面 32/触屏 44 原生最小行高，不占 marginTop:2）。先红后绿：旧 v0.3.3 上新增 `tests/requirements/r69-meta-display.test.ts` 7/7 红、结构 R69 2/2 红、真实无头 Chromium 前 49 条 PASS 后新增 R69 桌面检查实际收到旧数据行 `中`+`还差：未填写` 而红（`artifacts/self-check-133/fix-171/red-r69.log`）；实现后新增单测 7/7、结构全文件 31/31、真实浏览器全套 66 checks PASS（桌面 1280 与 390 宽 R69 专项验证 DOM 空元信息列仅 1 子节点/最小行高/零溢出）。按新需求更新旧 client/structure/browser 断言（反向锁定默认中/未填写不出现、空元信息容器为 0，显式 size/remaining、等待 Rx、批次/已并入、展开内容等有效正向断言全部保留并加强）。`OVERVIEW.md` 现时态描述同步并新增 `### Unreleased`；新增 REQ-29，修订 REQ-07/REQ-27/REQ-28 叙述。前后对比截图（桌面 1280/手机 390×浅/深，真实宿主主题令牌）、日志、报告均在 `artifacts/self-check-133/fix-171/`（不入 Git）。
- `2026-12-23`（派单 169 追加一：合并与编批，主控 20:10 同步用户已同意；同一分支 `feat/requirement-order`，基于主控代提交保护的 WIP `d1e1a90` 继续，不改写历史/不强推，仅推功能分支停下待审）：**同插件同批开发逐个验收、同一件事合并保留原话、已并入可查可拆回、不因同批让小项等大项**。先红后绿：`r67-red-baseline.log` 追加一12条中11红 → 实现后 `r67-core-green2.log` 12/12 + schema `r67-schema-green.log` 21/21（含提示词），真实无头 Chromium `browser-run3-r67.log` 64 checks PASS。改动：①`shared/contracts.ts` 条目新增可选 `area≤80/batch≤80/mergedInto≤32` 与内部恢复位 `mergedFromStatus`（不进 brief/入参/面板），summary schema 新增 `merged`，brief 收录 area/batch/mergedInto；`shared/requirements.ts` `isMergedRequirement`、summary merged 单列不计完成/取消、total=activeTotal+cancelled+merged、closed 区 done→cancelled→merged 沉底、openIds/next/索引/提醒排除已并入、batch/area 不参与 `sortRequirements`，胶囊仅 merged 显示「需求 · 已并入 N」。②`server/requirements/service.ts` upsert 整批校验合并图（成环/自并/目标不存在/已关闭/已并入/目标未同批写非空 detail 均拒绝零写入；被并入项合并条目不得夹带改写原文历史）；合并只写 storage status=cancelled+mergedInto+mergedFromStatus 并保留 detail/doneWhen/latestNote；被并入项不可直接改内容/状态/再并入，只允许清空 mergedInto（""/null）拆回恢复原状态且原文判据历史完整；set_status 拒改已并入，clear_closed 保留已并入来源；开放等待者 blockedBy 指向被并入项自动改指目标保留 evidence，自指移除、重复去重并记 latestNote 历史，后续目标关闭仍自动解除；新增/首次填 area 返回 `sameArea`（同 area 忽略大小写/首尾空格未完成项 ≤5 按新排序，含编号/标题/有效大小/剩余量/batch|null；无同类字段不出现，不占提醒不刷屏）。③`agent-tools.ts` 入参/描述收录新字段与规则，规范最终两工具 1046→1045、仅 upsert 869→868、仅 list 273→261 均不增。④`client/requirements/card.tsx` 显示 `批次：<batch>` accent、已并入行 `已并入 Rx`（非已取消）收已关闭区、展开显示 `原要求：detail` 与保留判据/历史，已关闭/已并入无等待/依据/关单按钮；R66 的 remaining 用 flexBasis0+flexGrow1 占满右侧余宽避免徽标独占一行。⑤测试替身 browser-host/native-ui 同步新字段、set_status 拒已并入、clear_closed 保留 merged；新增 REQ-28、r67 回归、结构测试、真实浏览器桌面/390 检查与前后截图。报告与日志在 `artifacts/self-check-133/fix-169/`（不入 Git）。
- `2026-12-23`（派单 169 / R66，基线 dev `0bf1914` / v0.3.1，独立分支 `feat/requirement-order`，仅推功能分支后停下等主控看差异与截图，不合 dev 不发版不改版本号）：**需求清单按剩余工作量最小优先、依赖须写代码依据、被等需求关闭自动解除、每次只提示下一个该关闭哪项**。先红后绿：新增 `r66-order/r66-prompt/r66-return-size` 在旧实现上红基线 `fix-169/logs/r66-red-baseline.log`（32 失败；提示词旧 1046/869/273 字符；14 项改 1 项旧返回 7793 字节含全部 14 项与 17 条停滞/膨胀/缺判据噪声）→ 实现后全绿（`r66-core-third.log` 32/32；`r66-return-size-green.log` R66 单独时新 1161 字节、下降 85.1%；并入追加一后最终 `final-npm-test.log` 实测新 1172 字节、下降 85.0%，仍远大于 80% 门槛）。改动：①`shared/contracts.ts` 新增可选 `size/remaining/blockedBy[{id,evidence}]/userPriority/userPriorityReason`，不持久化 schema 校验写入语义在服务层；条目/文档 `.passthrough()` 保留未知字段；精简条目移除 staleTurns。②`shared/requirements.ts` 唯一排序 `sortRequirements`（可推进优先、被阻塞/等用户在后、已结束沉底；用户指定优先→剩余量 small/medium/large（未填 medium）→已开始先于未开始→R 编号数值），`partitionRequirements/openRequirementIds/nextRequirement/formatOpenRequirementsIndex` 共用；索引每项一行 `编号 | 标题 | 大小 | 还差：remaining | 等：等待编号/用户/无`，不输出 doneWhen/latestNote/evidence/staleTurns。③`computeRequirementNudges` 只保留顺序不合理、依赖已解除可以开工、doneWhen 缺失，默认上限 3；取消停滞/膨胀提醒，staleTurns 仅数据兼容静默维护，brief/索引/提醒不再展示。④`server/requirements/service.ts` 整批校验新字段并一次落盘：evidence 必填 ≤200、remaining ≤120、userPriority:true 须 userPriorityReason、false 清理由、引用不存在/已关闭/自身拒绝、按整批最终状态判循环（开放节点 DFS 报路径）；upsert 被等需求 done/cancelled 时对未显式重写 blockedBy 的等待者自动移除对应项，latestNote 以 `依赖已解除：`/`依赖部分解除：` 记历史、revision+1、不改 status，只回本次实际改动条目+summary/openIds/next+nudges；setStatus/clearClosed 同样自动解除。⑤`agent-tools.ts` 工具规范重写压缩新增立项拆分/具体版本不写“最新版”/size/remaining/依赖先查代码/status 如实/用户优先原话/小需求立即并行/大需求先设计再拆分/同插件并行开发逐个发版/汇报口径，R66 初版字数 1046→1022（仅 upsert 869→845、仅 list 273→261），并入同日追加一后最终 1046→1045（仅 upsert 869→868、仅 list 273→261，见 REQ-28）；工具入参收录新字段并保持 `.strict()`。⑥`client/requirements/card.tsx` 按同一排序渲染，标题下显示大小徽标、等待 Rx、还差：remaining，展开逐条展示等待依据，doneWhen 仍可在面板展开；沿用主题与轨道几何，wide/compact 不溢出。目标续跑/choices/索引目标联动零逻辑改动，仅共享索引格式随 R66 更新；既有 r24 系列与目标联动测试按新提醒/新索引/新排序更新并保留数据兼容断言。真实无头 Chromium 62 checks PASS（含桌面与 390 宽 R66 真点击/换行/零横向溢出），工作台全套门禁与截图证据见 `artifacts/self-check-133/fix-169/report-169.md`（不入 Git）。
- `2026-12-23`（派单 167，R48 + R62 多选卡片脱离续跑重构、不带 `waiting-user`，基于 `0bf1914` 独立发版 **v0.3.2**）：① 新增 **REQ-26**（避开 `0bf1914` 已占用的 REQ-25 托管安装门禁），从 `feat/choice-card-r57` 纯净移植 `shared/choices.ts`、`server/choices/**`（取 `87043fb`，零 `waiting-user` 依赖）、`client/choices/**`（取 `bc58bd7`，含派单 161 紧凑设计与 16:50 显式滚动提示/多行行距一致修正）、`tests/choices*` 与 `tests/shared/rn-test-primitives.jsx`（测试页面 RN-web 样式展开与真实 Lucide 图标保真），并接入 `index.server.ts`/`index.client.tsx`/`package.json`；② `goal` 运行时与协议目录（`shared/goal/**`、`server/goal/**`、`client/goal/**`）零改动，仅同步测试桩（`tests/goal/r147-bootstrap-observer.test.ts` RPC 总数 8→9 与结构测试客户端替身 `addTimelineRenderer`/`addTimelineTransformer`）；③ 同步门禁母版 `scripts/check-docs.mjs`、`scripts/check-host-compile.mjs` 与 `server/local-daemon-connection.ts`；④ 经真实 Paseo 0.22.3 隔离网页端完成桌面与 390 宽「显示 → 勾选 → 提交 → 会话收到所选内容」全链路实测与全套门禁验收后按选项 B 发版 v0.3.2。
- `2026-12-23`（派单 154-B R53 上线安装事故修复，基线 dev `v0.3.0`/`4766385`，patch 目标 v0.3.1）：家-pc真实Git更新v0.3.0失败仍运行v0.2.1（日志`artifacts/upgrade-0223/sw030-home-pc.log`: `server/goal/wake-bootstrap.ts:1:37 Could not resolve "@getpaseo/client/node/lean"`）。根因：v0.3.0新增运行时依赖但`paseo-plugin.json`缺`build`，真实Paseo0.22.3宿主不自动装dependencies；门禁`--managed-install`不看清单永远硬编码`npm ci --omit=dev`掩盖缺陷。修复：①本仓清单补`build:[["npm","ci","--omit=dev"]]`；②母版`paseo-plugins-repos/scripts/templates/check-host-compile.mjs`（真实0.22.3 `manifest.js`/`preparation-build.js`核实）新增静态审计（runtime deps无npm安装步骤FAIL；build执行仓内脚本FAIL）及host-faithful managed-install（仓库外干净副本、无NODE_PATH/仓库node_modules逃逸断言、逐条原样执行清单build、无build零安装、再真实编译）；新增维护自测`scripts/check-host-compile-selftest.mjs`，旧母版红0/4→新母版绿4/4；未修真实v0.3.0 normal/managed与真实v0.8.2快照均静态exit1；reporter(含`--omit=dev --ignore-scripts`)与无依赖cross-host真实编译PASS；修后本仓Node24与免安装Node20.19.0/npm10.8.2均按清单`npm ci --omit=dev`装出runtime client并编译PASS（Node20首次共享系统TEMP mkdtemp EPERM环境失败日志保留，改专用可写TEMP后成功；npm EBADENGINE仅针对dev-only锁内包的warn exit0）；③`sync-gates --apply --repos session-workbench`只同步工作台，其他仓旧母版未动；④新增REQ-25与仓内安装契约回归；真实隔离宿主v0.2.1 Git安装→`paseo plugin update` v0.3.1安装/运行/旧目标迁移证据见`fix-154/report-154-b.md`第五阶段；正式v0.3.1发版待互斥门禁通过后原子推送。业务运行代码与v0.3.0用户可见行为零回退。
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
