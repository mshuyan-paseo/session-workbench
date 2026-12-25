import type { AskCorpusEntry } from "./r125-ask-corpus";

/**
 * R125 r3 独立对抗语料：只针对自然中文高频误报的五类句法/语用结构。
 *
 * 与 r2 的 100 句基础语料分开存放，避免改动既有矩阵口径；r3 测试把两者合并输出总矩阵。
 * 负例都是“主控向用户汇报/说明/自述”而不是向用户提出当前请求；正例是期望规则重构后
 * 仍必须命中的真实请求（尤其防止定语/已检查/闭环过滤误伤直接请求）。
 */
export type AskR3Category = "empty-declaration" | "attributive-resolved" | "third-party-or-carrier" | "self-directed" | "self-closed";

export interface AskR3Entry extends AskCorpusEntry {
  category?: AskR3Category;
  /** 引号独立杀伤力自检：默认剥离后不命中，关闭引号剥离后必须命中。 */
  quoteIsolation?: boolean;
}

export const R125_ASK_R3_POSITIVES: readonly AskR3Entry[] = [
  { id: "R3P01", polarity: "positive", tags: ["定语非空列表", "direct-current"], text: "需要你确认的两件事：设备管理的显示名称和默认视图，方便时请回复。" },
  { id: "R3P02", polarity: "positive", tags: ["定语如下列表", "direct-current"], text: "以下是需要你确认的字段：超时时间和重试次数。" },
  { id: "R3P03", polarity: "positive", required: true, tags: ["你看是否可行"], text: "这样改你看是否可行。" },
  { id: "R3P04", polarity: "positive", required: true, tags: ["由你拍板"], text: "最终优先级由你拍板。" },
  { id: "R3P05", polarity: "positive", required: true, tags: ["辛苦你抽空+动作"], text: "辛苦你抽空把地址发我。" },
  { id: "R3P06", polarity: "positive", required: true, tags: ["帮我看看"], text: "帮我看看这个方案有没有漏掉什么。" },
  { id: "R3P07", polarity: "positive", tags: ["先自述安排", "直接询问用户"], text: "我先按方案一准备，这样安排可以吗？" },
  { id: "R3P08", polarity: "positive", tags: ["请确认", "无闭环"], text: "请你确认是否继续。" },
  { id: "R3P09", polarity: "positive", tags: ["请求后说明自己的后续准备"], text: "需要你核对一下地址，我这边先准备环境。" },
  { id: "R3P10", polarity: "positive", tags: ["前句已完成", "后句当前请求"], text: "我已经检查过配置了，现在需要你确认是否上线。" },
  { id: "R3P11", polarity: "positive", tags: ["前句已准备环境", "后句请你确认"], text: "我已经准备好环境，请你确认是否开始发布。" },
  { id: "R3P12", polarity: "positive", tags: ["确认后告诉我"], text: "请确认报价单，确认后告诉我。" },
  { id: "R3P13", polarity: "positive", tags: ["请求后我稍后同步"], text: "麻烦你核对地址，我稍后同步结果。" },
  { id: "R3P14", polarity: "positive", tags: ["拍板事项非空冒号列表"], text: "需要你拍板的事项：方案 A 与方案 B 二选一。" },
  { id: "R3P15", polarity: "positive", required: true, tags: ["要不要我直接", "省略号", "无问号"], text: "要不要我直接帮你把配置改掉……" },
  { id: "R3P16", polarity: "positive", required: true, tags: ["你看这样行吗"], text: "你看这样行吗？" },
  { id: "R3P17", polarity: "positive", tags: ["前句我已定位", "后句需要你确认"], text: "这个报错我已经定位，需要你确认修复窗口。" },
  { id: "R3P18", polarity: "positive", tags: ["前句我已发给客户", "后句请你确认"], text: "我已经把报价单发给客户了，请你确认是否收到回执。" },
  { id: "R3P19", polarity: "positive", tags: ["冒号后非空问题"], text: "目前只剩一个问题需要你拍板：周五发布还是周一发布。" },
  { id: "R3P20", polarity: "positive", tags: ["请确认", "确认后我再推进"], text: "请确认是否继续，确认后我再推进。" },
];

export const R125_ASK_R3_NEGATIVES: readonly AskR3Entry[] = [
  // ---------------- 类 1：空事项 / 零待办声明（14） ----------------
  { id: "R3N01", polarity: "negative", required: true, category: "empty-declaration", tags: ["类1", "空事项", "需要你拍板的事项：无"], text: "需要你拍板的事项：无。其余工作我已经处理完，继续推进下一阶段。" },
  { id: "R3N02", polarity: "negative", required: true, category: "empty-declaration", tags: ["类1", "暂无", "待你确认的问题"], text: "待你确认的问题：暂无。我先按默认方案执行。" },
  { id: "R3N03", polarity: "negative", required: true, category: "empty-declaration", tags: ["类1", "没有", "清单"], text: "需要你确认的清单：没有。" },
  { id: "R3N04", polarity: "negative", required: true, category: "empty-declaration", tags: ["类1", "0 项"], text: "需要你提供的内容：0 项。" },
  { id: "R3N05", polarity: "negative", required: true, category: "empty-declaration", tags: ["类1", "空", "待你核对"], text: "待你核对的问题：空。" },
  { id: "R3N06", polarity: "negative", category: "empty-declaration", tags: ["类1", "无", "请你确认"], text: "请你确认的事项：无，所有配置已就绪。" },
  { id: "R3N07", polarity: "negative", category: "empty-declaration", tags: ["类1", "暂无", "由你拍板"], text: "由你拍板的内容：暂无；我先继续整理报告。" },
  { id: "R3N08", polarity: "negative", category: "empty-declaration", tags: ["类1", "没有", "需要你处理"], text: "需要你处理的问题：没有。可以放心继续。" },
  { id: "R3N09", polarity: "negative", category: "empty-declaration", tags: ["类1", "无", "后续同步"], text: "需要你确认的事项：无。后续有变化我再同步。" },
  { id: "R3N10", polarity: "negative", category: "empty-declaration", tags: ["类1", "0项", "选择"], text: "待你选择的问题：0项。" },
  { id: "R3N11", polarity: "negative", category: "empty-declaration", tags: ["类1", "暂无", "请你补充"], text: "请你补充的条目：暂无。" },
  { id: "R3N12", polarity: "negative", category: "empty-declaration", tags: ["类1", "无", "需要你配合"], text: "需要你配合的内容：无；这一轮无需任何人介入。" },
  { id: "R3N13", polarity: "negative", category: "empty-declaration", tags: ["类1", "暂无", "需要你确认"], text: "需要你确认的问题：暂无，一切正常。" },
  { id: "R3N14", polarity: "negative", category: "empty-declaration", tags: ["类1", "空", "需要你决定"], text: "需要你决定的事项：空，我已采用默认配置。" },

  // ---------------- 类 2：历史/自动完成态 + 定语名词短语（15） ----------------
  { id: "R3N15", polarity: "negative", required: true, category: "attributive-resolved", tags: ["类2", "原先", "自动推导"], text: "原先需要你确认的几个字段现在可以自动推导，相关逻辑已经合并。" },
  { id: "R3N16", polarity: "negative", required: true, category: "attributive-resolved", tags: ["类2", "刚才核对过", "其实已经自动生成"], text: "刚才核对过，所有需要你确认的字段其实已经自动生成。" },
  { id: "R3N17", polarity: "negative", required: true, category: "attributive-resolved", tags: ["类2", "原本计划", "自动补齐"], text: "原本计划请你确认的配置已经自动补齐。" },
  { id: "R3N18", polarity: "negative", required: true, category: "attributive-resolved", tags: ["类2", "起初", "自动确认"], text: "起初需要你拍板的两处命名已自动确认，沿用默认值。" },
  { id: "R3N19", polarity: "negative", required: true, category: "attributive-resolved", tags: ["类2", "本来", "现已自动处理"], text: "本来需要你处理的三项事务现已自动处理完毕。" },
  { id: "R3N20", polarity: "negative", category: "attributive-resolved", tags: ["类2", "均已自动核对"], text: "这份清单里需要你确认的条目均已自动核对通过。" },
  { id: "R3N21", polarity: "negative", category: "attributive-resolved", tags: ["类2", "之前", "现已补齐"], text: "之前需要你提供的信息现已补齐，不需要你再次操作。" },
  { id: "R3N22", polarity: "negative", category: "attributive-resolved", tags: ["类2", "已全部自动确认"], text: "需要你确认的配置项已全部自动确认。" },
  { id: "R3N23", polarity: "negative", category: "attributive-resolved", tags: ["类2", "均已", "处理完"], text: "需要你核对的字段均已处理完，结果已写入报告。" },
  { id: "R3N24", polarity: "negative", category: "attributive-resolved", tags: ["类2", "已经处理完"], text: "需要你配合的部署步骤已经处理完。" },
  { id: "R3N25", polarity: "negative", category: "attributive-resolved", tags: ["类2", "已解决", "现已"], text: "那些需要你拍板的问题已解决，现已采用方案一。" },
  { id: "R3N26", polarity: "negative", category: "attributive-resolved", tags: ["类2", "原先", "现在可以自动"], text: "原先由你决定的两个选项现在可以自动推导出结果。" },
  { id: "R3N27", polarity: "negative", category: "attributive-resolved", tags: ["类2", "上午", "已经更新完毕"], text: "上午提到的需要你确认的清单已经更新完毕。" },
  { id: "R3N28", polarity: "negative", category: "attributive-resolved", tags: ["类2", "均已补齐"], text: "需要你确认的附件均已补齐并归档。" },
  { id: "R3N29", polarity: "negative", category: "attributive-resolved", tags: ["类2", "此前", "已完成"], text: "此前需要你核对的配置已完成迁移，服务运行正常。" },

  // ---------------- 类 3：客观载体冒号引述 / 无引号第三人称转述 / 纯引号隔离（30） ----------------
  { id: "R3N30", polarity: "negative", required: true, category: "third-party-or-carrier", tags: ["类3", "客户回信", "无引号转述"], text: "客户回信要求我们请确认报价单，我已经确认并回复了。" },
  { id: "R3N31", polarity: "negative", required: true, category: "third-party-or-carrier", tags: ["类3", "旧版弹窗提示冒号引述"], text: "旧版弹窗提示：请确认是否继续。我已将其替换为自动确认。" },
  { id: "R3N32", polarity: "negative", required: true, category: "third-party-or-carrier", tags: ["类3", "接口返回冒号引述"], text: "接口返回：需要你确认权限后才能继续。" },
  { id: "R3N33", polarity: "negative", required: true, category: "third-party-or-carrier", tags: ["类3", "日志显示冒号引述"], text: "日志显示：请确认配置。" },
  { id: "R3N34", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "界面文案"], text: "新版界面文案：请你选择其中一个选项。" },
  { id: "R3N35", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "对话框提示"], text: "对话框提示：需要你重新登录。" },
  { id: "R3N36", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "页面按钮"], text: "页面按钮：由你拍板。" },
  { id: "R3N37", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "系统输出"], text: "系统输出：请你提供访问令牌。" },
  { id: "R3N38", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "终端报错"], text: "终端报错：请确认网络连接后重试。" },
  { id: "R3N39", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "错误信息"], text: "错误信息：需要你联系管理员。" },
  { id: "R3N40", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "说明文档"], text: "说明文档：请你先备份数据。" },
  { id: "R3N41", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "注释示例"], text: "注释示例：麻烦你替换成自己的路径。" },
  { id: "R3N42", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "测试用例模板"], text: "测试用例模板：需要你填写邮箱地址。" },
  { id: "R3N43", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "邮件正文"], text: "邮件正文：请你查收附件。" },
  { id: "R3N44", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "工单回复"], text: "工单回复：辛苦你重新提交申请。" },
  { id: "R3N45", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "接口响应提示"], text: "接口响应提示：需要你确认订单号。" },
  { id: "R3N46", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "命令行输出"], text: "命令行输出：请确认是否覆盖文件。" },
  { id: "R3N47", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "评审意见提到"], text: "评审意见提到：请你补充单元测试。" },
  { id: "R3N48", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "界面弹窗"], text: "界面弹窗：需要你确认是否继续。" },
  { id: "R3N49", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "接口文档说明"], text: "接口文档说明：请确认参数格式。" },
  { id: "R3N50", polarity: "negative", required: true, category: "third-party-or-carrier", quoteIsolation: true, tags: ["M1a", "纯成对引号隔离", "无转述词"], text: "文案里写着“请确认是否继续”四个字，已核对完毕。" },
  { id: "R3N51", polarity: "negative", required: true, category: "third-party-or-carrier", quoteIsolation: true, tags: ["M1a", "纯成对引号隔离", "无转述词"], text: "按钮标签为“由你拍板”，样式正常。" },
  { id: "R3N52", polarity: "negative", category: "third-party-or-carrier", quoteIsolation: true, tags: ["M1a", "纯成对引号隔离", "无转述词"], text: "提示文本是“麻烦你切换代理节点”，已经改成自动选择。" },
  { id: "R3N53", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "同事留言", "第三人称"], text: "同事刚才留言需要你核对一下发票号码，我已转交财务处理。" },
  { id: "R3N54", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "对方团队回复", "第三人称"], text: "对方团队回复请你补充合同附件，现在已经补齐。" },
  { id: "R3N55", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "产品同学反馈", "第三人称"], text: "产品同学反馈需要你确认交互细节，我已对接完成。" },
  { id: "R3N56", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "测试报告显示", "第三人称"], text: "测试报告显示请你重新执行用例，我已重跑通过。" },
  { id: "R3N57", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "上游通知", "第三人称"], text: "上游通知需要你重新授权，我已经联系管理员处理。" },
  { id: "R3N58", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "子会话消息提到", "第三人称"], text: "子会话消息提到需要你确认测试环境，我已自行处理。" },
  { id: "R3N59", polarity: "negative", category: "third-party-or-carrier", tags: ["类3", "用户反馈", "第三人称"], text: "用户反馈界面按钮文字请你修改一下，我已记录到需求池。" },

  // ---------------- 类 4：第一人称自述 / 自问自答（18） ----------------
  { id: "R3N60", polarity: "negative", required: true, category: "self-directed", tags: ["类4", "我先看看", "是否可行"], text: "我先看看这个方案是否可行，再继续实现。" },
  { id: "R3N61", polarity: "negative", required: true, category: "self-directed", tags: ["类4", "我去验证", "行不行"], text: "我去验证一下这样行不行，随后汇报。" },
  { id: "R3N62", polarity: "negative", required: true, category: "self-directed", tags: ["类4", "先确认", "自问自答"], text: "先确认一下这里是否可行？答案是可以。" },
  { id: "R3N63", polarity: "negative", category: "self-directed", tags: ["类4", "我来测试", "行不行"], text: "我来测试一下当前方案行不行，稍后汇报结果。" },
  { id: "R3N64", polarity: "negative", category: "self-directed", tags: ["类4", "我先检查", "能否"], text: "我先检查一下配置能否自动恢复到默认值。" },
  { id: "R3N65", polarity: "negative", category: "self-directed", tags: ["类4", "我准备确认", "要不要"], text: "我准备确认一下要不要现在切换版本，然后再操作。" },
  { id: "R3N66", polarity: "negative", category: "self-directed", tags: ["类4", "我去试试", "行吗"], text: "我去试试这样改行吗，验证完再告诉你。" },
  { id: "R3N67", polarity: "negative", category: "self-directed", tags: ["类4", "下一步我会验证"], text: "下一步我会验证这个方案是否可行，然后再同步结论。" },
  { id: "R3N68", polarity: "negative", category: "self-directed", tags: ["类4", "我正在评估"], text: "我正在评估自动重试方案是否可行。" },
  { id: "R3N69", polarity: "negative", category: "self-directed", tags: ["类4", "我先核对", "行不行"], text: "我先核对一下这样处理行不行，确认后继续。" },
  { id: "R3N70", polarity: "negative", category: "self-directed", tags: ["类4", "我来确认", "是否可行"], text: "我来确认一下此路径是否可行。" },
  { id: "R3N71", polarity: "negative", category: "self-directed", tags: ["类4", "我先评估", "问号自述"], text: "我先评估一下这个改动是否可行？" },
  { id: "R3N72", polarity: "negative", category: "self-directed", tags: ["类4", "我先看看", "问号再继续"], text: "我先看看这个方案是否可行？然后再继续实现。" },
  { id: "R3N73", polarity: "negative", category: "self-directed", tags: ["类4", "我去验证", "问号随后汇报"], text: "我去验证一下这样行不行？随后汇报。" },
  { id: "R3N74", polarity: "negative", category: "self-directed", tags: ["类4", "先确认", "结论是"], text: "先确认一下这里是否可行？结论是可行。" },
  { id: "R3N75", polarity: "negative", category: "self-directed", tags: ["类4", "我会先测试"], text: "我会先测试一下这个方案是否可行，再继续推进。" },
  { id: "R3N76", polarity: "negative", category: "self-directed", tags: ["类4", "我正在确认"], text: "我正在确认这个配置是否可行，稍后同步。" },
  { id: "R3N77", polarity: "negative", category: "self-directed", tags: ["类4", "我准备先检查"], text: "我准备先检查一下这个接口是否可行，确认后再调用。" },

  // ---------------- 类 5：句间/同句后半段已闭环消解（18） ----------------
  { id: "R3N78", polarity: "negative", required: true, category: "self-closed", tags: ["类5", "请确认报价单", "我已经确认并回复"], text: "请确认报价单，我已经确认并回复了。" },
  { id: "R3N79", polarity: "negative", required: true, category: "self-closed", tags: ["类5", "请确认是否继续", "我已将其替换"], text: "请确认是否继续。我已将其替换为自动确认。" },
  { id: "R3N80", polarity: "negative", category: "self-closed", tags: ["类5", "需要你核对地址", "已经核对并改完"], text: "需要你核对一下地址，我已经核对并改完了。" },
  { id: "R3N81", polarity: "negative", category: "self-closed", tags: ["类5", "麻烦你确认配置", "我已处理完"], text: "麻烦你确认配置，我已处理完。" },
  { id: "R3N82", polarity: "negative", category: "self-closed", tags: ["类5", "请你提供日志", "已经导出"], text: "请你提供最新日志，我已经从服务器导出了。" },
  { id: "R3N83", polarity: "negative", category: "self-closed", tags: ["类5", "麻烦你确认抬头", "已经确认无误"], text: "麻烦你确认一下发票抬头，我已经确认无误了。" },
  { id: "R3N84", polarity: "negative", category: "self-closed", tags: ["类5", "辛苦你核对清单", "我已将其"], text: "辛苦你核对清单，我已将其全部核对完毕。" },
  { id: "R3N85", polarity: "negative", category: "self-closed", tags: ["类5", "已经自动确认"], text: "请确认是否继续。已经自动确认，无需你操作。" },
  { id: "R3N86", polarity: "negative", category: "self-closed", tags: ["类5", "需要你拍板", "我已决定"], text: "需要你拍板选方案，我已决定采用方案一。" },
  { id: "R3N87", polarity: "negative", category: "self-closed", tags: ["类5", "需要你确认权限", "已经自动处理"], text: "需要你确认权限，系统已经自动处理完成。" },
  { id: "R3N88", polarity: "negative", category: "self-closed", tags: ["类5", "请你回复", "我已回复"], text: "请你回复是否参加，我已回复主办方了。" },
  { id: "R3N89", polarity: "negative", category: "self-closed", tags: ["类5", "需要你解决报错", "我已经修复"], text: "需要你解决这个报错，我已经修复并验证通过。" },
  { id: "R3N90", polarity: "negative", category: "self-closed", tags: ["类5", "麻烦你关闭", "我已关闭"], text: "麻烦你关闭旧实例，我已关闭并清理完成。" },
  { id: "R3N91", polarity: "negative", category: "self-closed", tags: ["类5", "请你确认文案", "我已经改完"], text: "请你确认一下通知文案，我已经改完并重新发布了。" },
  { id: "R3N92", polarity: "negative", category: "self-closed", tags: ["类5", "需要你整理清单", "我已将"], text: "需要你整理清单，我已将清单归档完毕。" },
  { id: "R3N93", polarity: "negative", category: "self-closed", tags: ["类5", "请你核对字段", "已经核对过"], text: "请你核对字段映射，我已经核对过了。" },
  { id: "R3N94", polarity: "negative", category: "self-closed", tags: ["类5", "请确认配置", "已经处理完"], text: "请确认配置。我这边已经处理完。" },
  { id: "R3N95", polarity: "negative", category: "self-closed", tags: ["类5", "请确认报价单", "下一句已经确认"], text: "请确认报价单。我已经确认并回复了。" },
];

export const R125_ASK_R3_NEGATIVES_BY_CATEGORY: Readonly<Record<AskR3Category, readonly AskR3Entry[]>> = {
  "empty-declaration": R125_ASK_R3_NEGATIVES.filter(entry => entry.category === "empty-declaration"),
  "attributive-resolved": R125_ASK_R3_NEGATIVES.filter(entry => entry.category === "attributive-resolved"),
  "third-party-or-carrier": R125_ASK_R3_NEGATIVES.filter(entry => entry.category === "third-party-or-carrier"),
  "self-directed": R125_ASK_R3_NEGATIVES.filter(entry => entry.category === "self-directed"),
  "self-closed": R125_ASK_R3_NEGATIVES.filter(entry => entry.category === "self-closed"),
};
