/**
 * 派单 161：贴近真实的虚构通用日报样例（不含任何真实业务/个人数据）。
 * 8 条长短不一的中文条目，含 2 个分组、2 条带说明、1 条长标题。
 */
export function makeDailyReportInput() {
  return {
    title: '选择要写入日报的内容',
    hint: '勾选今天要汇总的工作进展，提交后将按所选条目生成日报',
    groups: [
      { id: 'dev', label: '研发进展' },
      { id: 'ops', label: '协作与运维' },
    ],
    items: [
      {
        id: 'r1',
        groupId: 'dev',
        label: '完成订单导出接口性能优化',
        description: '批量查询响应时间从 2.4s 降至 320ms，已合入主干',
        defaultChecked: true,
      },
      {
        id: 'r2',
        groupId: 'dev',
        label: '修复移动端列表底部裁切问题',
        defaultChecked: true,
      },
      {
        id: 'r3',
        groupId: 'dev',
        label: '梳理支付回调幂等校验逻辑并补充异常重试与超时边界的集成测试用例，确认压测零重复入账',
        defaultChecked: true,
      },
      {
        id: 'r4',
        groupId: 'dev',
        label: '更新新成员本地开发环境配置文档',
      },
      {
        id: 'r5',
        groupId: 'dev',
        label: '评审消息通知模板字段变更方案',
        description: '与产品确认兼容旧版客户端的降级策略',
      },
      {
        id: 'r6',
        groupId: 'ops',
        label: '排查测试环境缓存命中率波动',
        defaultChecked: true,
      },
      {
        id: 'r7',
        groupId: 'ops',
        label: '同步下周版本发布窗口与灰度名单',
      },
      {
        id: 'r8',
        groupId: 'ops',
        label: '跟进第三方短信通道配额预警',
      },
    ],
    actions: [
      { id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true },
      { id: 'skip_today', label: '今天不发', kind: 'secondary', submitsSelections: false },
    ],
  };
}

/** 构造 N 条无说明单行条目（用于精确测量桌面 32px / 手机 40px 行高与 50 条滚动极限）。 */
export function makePlainChoicesInput(n = 6) {
  return {
    title: '选择要写入日报的内容',
    hint: '勾选后点击发送所选',
    items: Array.from({ length: n }, (_, i) => ({
      id: `opt-${i}`,
      label: `工作进展事项 ${i + 1}`,
      ...(i === 0 ? { defaultChecked: true } : {}),
    })),
    actions: [
      { id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true },
      { id: 'skip_today', label: '今天不发', kind: 'secondary', submitsSelections: false },
    ],
  };
}
