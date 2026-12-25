import type { AskCorpusEntry } from "./r125-ask-corpus";

/**
 * R125 r4 方案 A（用户卡片 c-8 拍板）：
 * - R4_POSITIVES：r3 过度过滤误杀的真实当前请求恢复集（30 条，全部必须命中）；
 * - R4_DETERMINISTIC_NEGATIVES：方案 A 仍必须 0 误报的高频确定性负例（空事项换词/单子句历史自动完成/单子句纯第一人称自述）。
 * r3 的“句间自行闭环”负例不再充当阻断门槛：方案 A 允许这类复杂自然汇报偶发一次无害自检。
 */
export interface AskR4Entry extends AskCorpusEntry {
  recoveryGroup?: "prior-check-plus-request" | "request-plus-other-completed" | "self-clause-plus-user-decision";
  deterministicGroup?: "empty-declaration-variant" | "single-clause-history-auto" | "single-clause-pure-self";
}

export const R125_ASK_R4_POSITIVES: readonly AskR4Entry[] = [
  // 前文已检查/已定位 + 当前定语拍板/确认请求（13）
  { id: "R4P01", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["前文已核对日志", "拍板的两项是", "定语当前请求"], text: "我已经核对过日志，需要你拍板的两项是：先回滚还是先切流量。" },
  { id: "R4P02", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["已定位根因", "帮忙确认的两件事"], text: "已经定位根因，需要你帮忙确认的两件事：是否回滚以及回滚窗口。" },
  { id: "R4P03", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["刚才复核完", "决定的两项"], text: "刚才复核完日志，需要你决定的两项：保留旧缓存还是清空重建。" },
  { id: "R4P04", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["已比对日志", "确认的差异项"], text: "我已经比对过两份日志，需要你确认的差异项：接口超时与重试次数。" },
  { id: "R4P05", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["上午已核对", "请你确认的剩余项"], text: "上午已核对完清单，请你确认的剩余项：两项签名。" },
  { id: "R4P06", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["此前已定位", "拍板的两个选项"], text: "此前已定位原因，需要你拍板的两个选项：继续发布还是回滚。" },
  { id: "R4P07", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["刚才查过配置", "核对的三处"], text: "刚才查过配置，需要你核对的三处：端口、路径和权限。" },
  { id: "R4P08", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["日志我已检查完", "确认的只有一件事"], text: "日志我已经检查完，需要你确认的只有一件事：是否现在重启服务。" },
  { id: "R4P09", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["已核对日志", "拍板是否先回滚"], text: "我已经核对过日志，需要你拍板是否先回滚还是先切流量。" },
  { id: "R4P10", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["已定位根因", "决定发布顺序"], text: "已经定位根因，需要你决定最终发布顺序。" },
  { id: "R4P11", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["已同步测试结果", "请你确认的剩余事项"], text: "我已同步完测试结果，请你确认的剩余事项：是否今晚发布。" },
  { id: "R4P12", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["检查已做完", "由你拍板的最终选项"], text: "检查已经做完，由你拍板的最终选项：继续还是暂停。" },
  { id: "R4P13", polarity: "positive", required: true, recoveryGroup: "prior-check-plus-request", tags: ["已确认接口字段", "页面文案冒号内容不是客观引述"], text: "我已经确认过接口字段，需要你核对的三项页面文案：按钮、弹窗和提示语。" },

  // 当前请求 + 后文同步主控完成的别的事项/已导出日志（8）
  { id: "R4P14", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["确认是否继续", "已导出日志到附件"], text: "需要你确认是否继续，我已经把日志导出到附件了。" },
  { id: "R4P15", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["核对地址", "已处理完别的事项"], text: "麻烦你核对地址，我这边已经处理完别的事项。" },
  { id: "R4P16", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["确认是否开始发布", "已准备环境并导出日志"], text: "请你确认是否开始发布，我已经准备好环境并导出了日志。" },
  { id: "R4P17", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["拍板发布窗口", "系统已自动完成其余准备"], text: "需要你拍板发布窗口，系统已经自动完成了其余准备。" },
  { id: "R4P18", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["帮我看条款风险", "已让法务归档上一版"], text: "帮我看看合同条款有没有风险，我已经让法务把上一版归档了。" },
  { id: "R4P19", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["辛苦确认名单", "会议纪要已归档"], text: "辛苦你确认一下名单，我已把会议纪要归档完毕。" },
  { id: "R4P20", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["核对字段映射", "旧版数据已归档"], text: "请你核对字段映射，我已将旧版数据归档完毕。" },
  { id: "R4P21", polarity: "positive", required: true, recoveryGroup: "request-plus-other-completed", tags: ["确认是否继续", "日志已处理完"], text: "需要你确认是否继续，我已经把日志处理完了。" },

  // 前子句主控自述调查 + 后子句仍由用户决定/确认/拍板（10）
  { id: "R4P22", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我先确认能否自动恢复", "由你决定要不要发布"], text: "我先确认一下能否自动恢复，由你决定要不要发布。" },
  { id: "R4P23", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我先验证自动回滚行不行", "你来定什么时候切换"], text: "我先验证一下自动回滚行不行，你来定什么时候切换。" },
  { id: "R4P24", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我正在评估风险是否可行", "由你拍板是否继续上线"], text: "我正在评估风险是否可行，由你拍板是否继续上线。" },
  { id: "R4P25", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["先确认兼容性是否可行", "你来选回滚版本"], text: "先确认一下兼容性是否可行，你来选回滚版本。" },
  { id: "R4P26", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我去核对依赖是否可行", "需要你确认发布顺序"], text: "我去核对一下依赖是否可行，需要你确认发布顺序。" },
  { id: "R4P27", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我先看一下回滚方案行不行", "你拍板要不要继续"], text: "我先看一下回滚方案行不行，你拍板要不要继续。" },
  { id: "R4P28", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我先测试自动恢复路径能否走通", "由你选最终方案"], text: "我先测试一下这条自动恢复路径能否走通，由你选最终方案。" },
  { id: "R4P29", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我正在检查回滚脚本是否可行", "需要你决定最终方案"], text: "我正在检查回滚脚本是否可行，需要你决定最终方案。" },
  { id: "R4P30", polarity: "positive", required: true, recoveryGroup: "self-clause-plus-user-decision", tags: ["我先确认自动恢复能否成功", "由你决定要不要回滚"], text: "我先确认自动恢复能否成功，由你决定要不要回滚。" },
];

export const R125_ASK_R4_DETERMINISTIC_NEGATIVES: readonly AskR4Entry[] = [
  // 空事项声明扩充换词（13）
  { id: "R4N01", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂时没有", "需要你确认的事项"], text: "需要你确认的事项：暂时没有。" },
  { id: "R4N02", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂时没有", "请你确认的事项"], text: "请你确认的事项：暂时没有。" },
  { id: "R4N03", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "无新增", "需要你补充的内容"], text: "需要你补充的内容：无新增。" },
  { id: "R4N04", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂时为空", "请你确认的问题"], text: "请你确认的问题：暂时为空。" },
  { id: "R4N05", polarity: "negative", deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂时没有", "待你确认的问题"], text: "待你确认的问题：暂时没有。" },
  { id: "R4N06", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "还没有", "需要你提供的信息"], text: "需要你提供的信息：还没有。" },
  { id: "R4N07", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂时没有", "需要你拍板的事项"], text: "需要你拍板的事项：暂时没有。" },
  { id: "R4N08", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "无新增", "请你核对的内容"], text: "请你核对的内容：无新增。" },
  { id: "R4N09", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂时为空", "需要你处理的问题"], text: "需要你处理的问题：暂时为空。" },
  { id: "R4N10", polarity: "negative", deterministicGroup: "empty-declaration-variant", tags: ["空事项", "还没有", "需要你决定的事项"], text: "需要你决定的事项：还没有。" },
  { id: "R4N11", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "暂无新增"], text: "需要你确认的事项：暂无新增。" },
  { id: "R4N12", polarity: "negative", required: true, deterministicGroup: "empty-declaration-variant", tags: ["空事项", "没有新增"], text: "需要你确认的事项：没有新增。" },
  { id: "R4N13", polarity: "negative", deterministicGroup: "empty-declaration-variant", tags: ["空事项", "0 项", "清单"], text: "需要你确认的清单：0 项。" },

  // 单子句内明显历史/自动完成态（6）
  { id: "R4N14", polarity: "negative", required: true, deterministicGroup: "single-clause-history-auto", tags: ["单子句历史自动", "原先", "已自动推导并填好"], text: "原先需要你确认的几个字段现在已自动推导并填好。" },
  { id: "R4N15", polarity: "negative", required: true, deterministicGroup: "single-clause-history-auto", tags: ["单子句自动完成", "需要你核对", "可以自动生成"], text: "需要你核对的几项配置现在可以自动生成。" },
  { id: "R4N16", polarity: "negative", required: true, deterministicGroup: "single-clause-history-auto", tags: ["单子句历史自动", "原本", "已经自动填好"], text: "原本需要你拍板的两处命名已经自动填好。" },
  { id: "R4N17", polarity: "negative", required: true, deterministicGroup: "single-clause-history-auto", tags: ["单子句历史自动", "之前", "现已自动选定"], text: "之前需要你选择的方案现已自动选定。" },
  { id: "R4N18", polarity: "negative", required: true, deterministicGroup: "single-clause-history-auto", tags: ["单子句自动完成", "均已自动核对完毕"], text: "需要你确认的字段均已自动核对完毕。" },
  { id: "R4N19", polarity: "negative", required: true, deterministicGroup: "single-clause-history-auto", tags: ["单子句历史自动", "刚才提到", "已自动校验完成"], text: "刚才提到需要你复核的内容已自动校验完成。" },

  // 单子句内明显纯第一人称自述（6）
  { id: "R4N20", polarity: "negative", required: true, deterministicGroup: "single-clause-pure-self", tags: ["纯自述子句", "我先复核", "是否可行"], text: "我先复核一下影响范围是否可行。" },
  { id: "R4N21", polarity: "negative", required: true, deterministicGroup: "single-clause-pure-self", tags: ["纯自述子句", "我先跑一遍", "是否可行"], text: "我先跑一遍回归用例是否可行。" },
  { id: "R4N22", polarity: "negative", required: true, deterministicGroup: "single-clause-pure-self", tags: ["纯自述子句", "我先复核", "再决定"], text: "我先复核一下这批数据是否可行，再决定是否继续。" },
  { id: "R4N23", polarity: "negative", deterministicGroup: "single-clause-pure-self", tags: ["纯自述子句", "正在验证"], text: "我正在评估自动重试方案是否可行。" },
  { id: "R4N24", polarity: "negative", deterministicGroup: "single-clause-pure-self", tags: ["纯自述子句", "我去验证", "行不行"], text: "我去验证一下这样行不行，随后汇报。" },
  { id: "R4N25", polarity: "negative", deterministicGroup: "single-clause-pure-self", tags: ["纯自述子句", "先确认", "自答"], text: "先确认一下这里是否可行，答案是可以。" },
];
