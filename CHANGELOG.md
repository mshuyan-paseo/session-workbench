# Changelog

## Unreleased

### R191 → v0.8.12（DeepSeek 接替）：问答面板方案 A 底栏重构 + 规则 A「发完即走、胶囊归零」原子收口 + iOS 软键盘避让根治

- 基线：`v0.8.11 = c14bf77`，严格基于上一版干净体验基准 `v0.8.10 = 59ba2403` 演进；撤销 `v0.8.11` 三处体验退化，只保留经真机验证的图片灯箱、相册选图压缩桥接、带图单飞防重发状态机。
- **方案 A 底栏**：选图入口内嵌输入框左侧同一圆角边框盒（`surface0` 同底色 + `foregroundMuted` 浅灰细线图标，40×40 热区，消灭 `accent` 大黑块与独占行）；纯问答未读左侧紧凑 64px「✓ 已读」，有待处理卡片时隐藏；仅当已选图片 `items.length > 0` 时在主输入行上方渲染 48px 横向缩略图条（右上角 ×），0 图严格不渲染占位 View；取消选图静默无「已取消选择图片」废话提示，真实错误仍保留。
- **规则 A 发送语义**：底栏为空 → `v0.8.10` 一键确认全部已填卡；显式触碰且已填卡 + 追问 → 同包提交；从未触碰的默认勾选卡/未填必填卡 + 追问文字/批注/图片 → `submit_batch.supersedeCardIds` 在同一原子事务把追问真实送达并收口未触碰卡为 `superseded`（旧版 legacy 未接管卡 `answered_in_chat`），**绝不伪造 `selectedIds` 或 `<session-workbench-choices submitted>` 选择块**；成功后 `pendingCount = unreadCount = actionableCount = 0`、清空草稿与图片、立刻自动回主、问答胶囊立刻消失；发送失败保留全部内容，带图超时 `unknown` 保留「查询状态 / 放弃待确认」防重发状态机。失败回翻与迟到成功重新收口均持久化 `supersededCardIds`，兼容旧客户端缺省字段。
- **iOS 键盘避让根治**：真实 iOS 以原生 `KeyboardAvoidingView behavior="padding"` 为第一防线（宿主编译器实测外部依赖可用），并与 `useKeyboardInset` 互斥防双倍；`screenHeight` 不可用时合法键盘高度改用安全上限 1200 封顶绝不归零；iOS 实测容器底边仍被键盘覆盖时，表观容器收缩不再误判 `alreadyAdjusted` 清零 `paddingBottom`；`Dimensions`/`Keyboard`/`KeyboardAvoidingView` 改具名导入。
- 版本号保持 `0.8.11`、不发版、不打 tag；完整需求与验收绑定见 `REQUIREMENTS.md` REQ-93。

## v0.8.11

- 已发布基线（tag `v0.8.11`，`@getpaseo/plugin 0.22.4`）：R191/R192/R195 合并、带图提交统一状态机与迟到收敛等（详见 `OVERVIEW.md` 版本说明与 `REQUIREMENTS.md` REQ-89/90/91/92）。
