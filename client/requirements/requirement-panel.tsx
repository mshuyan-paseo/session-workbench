import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { requirementLiveFactsSchema, requirementLiveRpc, requirementRpc, type RequirementLiveFacts, type RequirementView } from "../../shared/contracts";
import { clearableRequirementCount, isRequirementPillVisible } from "../../shared/requirements";
import { RequirementCard } from "./card";
import { requirementLiveViewKey, useRequirementView } from "./requirement-view";
import { fontSizeOf, trackMetrics } from "./theme";
import { formatDisplayError } from "../../shared/sanitize";

/**
 * 一个会话的需求清单面板，从胶囊点开。`seed` 是胶囊已持有的视图，
 * 代理快照尚未进入宿主缓存时先直接展示它（读取中占位）。
 *
 * 对齐 Paseo v0.21.4 原生「任务 / 子代理」轨道面板：宿主弹层/抽屉是「原始画布，不带外边距」，
 * 左缘由行的 marginHorizontal 4 + paddingHorizontal 8 = 12 与宿主抽屉标题 paddingHorizontal 12 对齐；
 * 不再渲染信息栏（摘要/刷新/桌面标题/关闭），宿主已提供抽屉标题，桌面弹层点外部/Esc 关闭。
 * v0.3.1+（dev）：视图经官方 useAgent 从代理 metadata 原生响应式读取，写入后宿主广播即自动
 * 更新，无需挂载 refresh；两个受控写动作仍经 RPC 串行事务落 agent.metadata。
 * 清理操作行放在列表上方、滚动区之外固定可见（原生 ComposerTrackActions 的位置，flexShrink: 0），
 * 下方一条 MenuSeparator 式分隔线（仅当下面还有列表行，flexShrink: 0）。
 * 派单 83：对齐 Paseo v0.22.1 官方原始画布弹层契约——该面板始终挂载纵向 ScrollView，
 * 根容器 flex: 1 / minHeight: 0，滚动区 ScrollView flex: 1 / minHeight: 0（弹性滚动器 flexible=true），
 * 不设固定 maxHeight，由宿主 80% 屏高 / 440 上限约束；长列表在列表区内滚动到底，
 * 绝不 flexGrow: 0（会锁入 intrinsic 无界测高致移动端弹性回弹无法滚到底）。
 *
 * 需求维护以对话中的 Agent 工具为主；面板提供两个受控写动作：
 * ① 「清理已完成/已取消」一键移除已结束条目，完整保留未完成条目且编号序列绝不重置，
 *    R233 起清理到仅剩 1 条或 0 条有效需求时胶囊隐藏并同步关闭面板；
 * ② 点击单条原地手风琴展开（仅展开一条），未完成条目（pending/in_progress/waiting）
 *    可在备注下方「标记完成 / 取消需求」手动关单（set_status 串行事务）。
 * 两个写动作共用 operating/busy 锁防并发竞态；失败在面板内展示错误原文，不吞异常。
 * 展开卫生：手动关单成功后自动收起刚关单的条目；清理后若展开项已被移除则复位展开态。
 */
export function RequirementPanel({ agentId, theme, layout, close, seed }: PluginComposerPillPopoverProps & { seed?: RequirementView | null }) {
  const call = useRpc(requirementRpc);
  const callLive = useRpc(requirementLiveRpc);
  const view = useRequirementView(agentId, seed);
  const viewKey = requirementLiveViewKey(view);
  // R174 + 242-SW 热修 + R187 r2：实时副行事实只读——可见且非空时挂载读取一次；打开期间需求视图变化
  // （updatedAt / 条目 revision/updatedAt 等视图指纹变动）时重读一次。同一 agent+视图指纹的在途请求去重
  // （切走再切回可复用同一 promise）；旧请求清理失效，迟到/乱序响应按序号丢弃。
  // 同一会话重读期间保留最近一次成功事实并标记 liveStale，由共享派生函数只取肯定结论，避免可见闪烁；
  // 切换会话立即清空；重读失败/超时/非法响应丢弃旧事实；视图为空/隐藏/仅 1 条有效需求（胶囊隐藏）不发请求。
  // 无定时器、无轮询、无订阅、无 metadata 写入。
  // R233：live 读取与胶囊可见性共用同一真相源；胶囊隐藏后绝不发多余 live 请求。
  const shouldReadLive = isRequirementPillVisible(view);
  const [liveRead, setLiveRead] = useState<{ agentId: string; viewKey: string; facts: RequirementLiveFacts } | null>(null);
  const liveRequestSeq = useRef(0);
  const liveInFlight = useRef(new Map<string, Promise<unknown>>());
  const [busy, setBusy] = useState<null | "clear" | "status">(null);
  const [error, setError] = useState<{ kind: "clear" | "status"; message: string } | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const operating = useRef(false);
  // R82：面板自身只请求宿主关闭一次（显式清理到 0 与 effect 自动关闭共用），避免成功清理时重复 close。
  const closeRef = useRef(close);
  closeRef.current = close;
  const closeRequested = useRef(false);
  const requestClose = () => {
    if (closeRequested.current) return;
    closeRequested.current = true;
    closeRef.current();
  };
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);
  const summary = view?.summary;
  const clearableCount = clearableRequirementCount(view);
  const hasRows = Boolean(view && view.items.length > 0);
  // 只沿用同一会话的最近一次成功事实；视图指纹不同即表示当前重读仍在途（liveStale）。
  const sameSessionRead = liveRead && liveRead.agentId === agentId ? liveRead : null;
  const liveFacts = shouldReadLive && sameSessionRead ? sameSessionRead.facts : null;
  const liveStale = liveFacts !== null && sameSessionRead !== null && sameSessionRead.viewKey !== viewKey;

  useEffect(() => {
    const targetAgent = agentId;
    const targetKey = viewKey;
    const seq = ++liveRequestSeq.current;
    if (!shouldReadLive) {
      // R187 r2 选做：视图为空或隐藏时不发 live，并清掉旧会话/旧视图成功事实。
      setLiveRead(null);
      return () => { if (seq === liveRequestSeq.current) liveRequestSeq.current += 1; };
    }
    // 切换会话立即清空，绝不串用；同一会话视图变化保留最近一次成功事实作为刷新中的旧事实。
    setLiveRead(current => current && current.agentId === targetAgent ? current : null);
    const requestKey = `${targetAgent}\u0000${targetKey}`;
    let pending = liveInFlight.current.get(requestKey);
    if (!pending) {
      let tracked: Promise<unknown>;
      tracked = Promise.resolve()
        .then(() => callLive({ agentId: targetAgent }))
        .finally(() => {
          if (liveInFlight.current.get(requestKey) === tracked) liveInFlight.current.delete(requestKey);
        });
      pending = tracked;
      liveInFlight.current.set(requestKey, tracked);
    }
    let active = true;
    void pending.then(raw => {
      // 乱序/迟到丢弃：只有最新一次消费且仍挂载的响应可落位；旧视图或旧会话响应一律忽略。
      if (!active || seq !== liveRequestSeq.current) return;
      const parsed = requirementLiveFactsSchema.safeParse(raw);
      setLiveRead(parsed.success ? { agentId: targetAgent, viewKey: targetKey, facts: parsed.data } : null);
    }, () => {
      // 实时事实是增强项：RPC 失败时静默降级（不弹错、不关闭面板、不重试轮询）。
      if (!active || seq !== liveRequestSeq.current) return;
      setLiveRead(null);
    });
    return () => {
      active = false;
      if (seq === liveRequestSeq.current) liveRequestSeq.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, viewKey, shouldReadLive]);

  /**
   * R82（派单 226）同类横扫：宿主 0.22.4 模块 3680 的弹层由每个注册帧持有，需求胶囊返回 null 只让按钮消失、
   * 不会关闭已打开的抽屉/弹层。桌面端锚定气泡（!compact）在需求胶囊因外部元数据更新隐藏时必须自行 close，
   * 绝不能悬停在旧胶囊坐标；移动端/窄屏 compact 是贴底全宽抽屉，无锚点错位，保持打开实时刷新为空态。
   * error 非空时保留 R2-G5-03 脱敏错误展示；RPC 在途（busy）不抢先关闭，等结果落定后由 error/显式 close 决定。
   * R233：同一真相源 isRequirementPillVisible 覆盖 0 条与仅剩 1 条有效需求；clearClosed 成功后也据此立即收起。
   */
  const pillHidden = !isRequirementPillVisible(view);
  useEffect(() => {
    if (compact || !pillHidden || error !== null || busy !== null) return;
    requestClose();
  }, [compact, pillHidden, error, busy]);

  async function clearClosed() {
    if (operating.current) return;
    operating.current = true; setBusy("clear"); setError(null);
    try {
      const next = await call({ agentId, action: "clear_closed" });
      // 展开卫生：展开项若已不在清理后的清单中，复位展开态，避免残留指向已移除条目。
      setExpandedId(current => current === null || next.items.some(item => item.id === current) ? current : null);
      // R233：清理到仅剩 1 条或 0 条有效需求，胶囊隐藏并立即关闭面板；仍有 >=2 条有效需求则原地展示剩余列表。
      if (!isRequirementPillVisible(next)) requestClose();
    } catch (e) { setError({ kind: "clear", message: formatDisplayError(e) }); }
    finally { operating.current = false; setBusy(null); }
  }

  /** 手动关单：与清理共用 operating 锁；成功后服务端推送最新视图，面板原地更新不关闭，
   * 并自动收起刚关单的条目（展开卫生）；失败保留展开态便于重试。 */
  async function markItem(itemId: string, status: "done" | "cancelled") {
    if (operating.current) return;
    operating.current = true; setBusy("status"); setError(null);
    try {
      await call({ agentId, action: "set_status", itemId, status });
      setExpandedId(current => current === itemId ? null : current);
    } catch (e) { setError({ kind: "status", message: formatDisplayError(e) }); }
    finally { operating.current = false; setBusy(null); }
  }

  /** 手风琴：仅展开一条；再点同一条收起。 */
  function toggleRow(itemId: string) {
    setExpandedId(current => current === itemId ? null : itemId);
  }

  const clearFailed = error?.kind === "clear";
  const clearLabel = summary && summary.done > 0 && summary.cancelled > 0 ? "清理已完成和已取消"
    : summary && summary.done > 0 ? "清理已完成"
    : "清理已取消";
  const trailing = busy === "clear" ? "清理中…" : clearFailed ? "清理失败，点按重试" : String(clearableCount);

  return (
    <View
      testID="requirement-checklist-panel"
      style={{
        width: compact ? "100%" : 380,
        maxWidth: "100%",
        flex: 1,
        minHeight: 0,
        paddingTop: compact ? 0 : 4,
        paddingBottom: 4,
      }}
    >
      {/* 清理操作行：列表上方、滚动区之外固定可见；与列表行同一条轨道尺寸，
          按下或鼠标悬停填充 surface2（原生 rowActive）。仅 clearableCount > 0 时渲染。 */}
      {clearableCount > 0 && (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清理已完成和已取消的需求"
            disabled={busy !== null}
            onPress={() => void clearClosed()}
            onHoverIn={() => setHovered(true)}
            onHoverOut={() => setHovered(false)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              flexShrink: 0,
              gap: m.gap,
              marginHorizontal: m.rowMarginH,
              paddingHorizontal: m.rowPaddingH,
              paddingVertical: m.rowPaddingV,
              minHeight: m.rowMinHeight,
              borderRadius: m.radius,
              backgroundColor: pressed || hovered ? c.surface2 : "transparent",
            })}
          >
            <Icon name="ListX" size={m.actionIcon} color={c.foregroundMuted} />
            <Text style={{ flex: 1, fontSize: base, color: c.foreground }}>{clearLabel}</Text>
            <Text style={{ fontSize: sm, color: clearFailed ? c.statusWarning : c.foregroundMuted }}>{trailing}</Text>
          </Pressable>
          {/* 原生 MenuSeparator 式分隔线：仅当下面还有列表行时显示（divided={rows.length > 0}）。 */}
          {hasRows && <View style={{ height: 1, marginVertical: 4, flexShrink: 0, backgroundColor: c.border }} />}
        </>
      )}
      {/* 写动作失败时在面板内展示脱敏错误提示（清理或手动关单，R2-G5-03），不关闭面板、不吞异常；
          paddingBottom 4（spacing[1]）与下方列表留出呼吸。 */}
      {!!error && (
        <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning, flexShrink: 0, paddingHorizontal: 12, paddingBottom: 4 }}>{error.message}</Text>
      )}
      {/* 滚动区（派单 83）：flex: 1 / minHeight: 0 弹性滚动器，不设固定 maxHeight，由宿主弹层 440 / 底抽屉 80% 屏高约束，长列表在列表区内滚动到底。 */}
      <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingBottom: 4 }}>
        {hasRows
          ? <RequirementCard
              items={view!.items}
              theme={theme}
              compact={compact}
              expandedId={expandedId}
              onToggle={toggleRow}
              busy={busy !== null}
              onSetStatus={(itemId, status) => void markItem(itemId, status)}
              live={liveFacts}
              liveStale={liveStale}
            />
          : <Text style={{ fontSize: sm, color: c.foregroundMuted, paddingHorizontal: 12, paddingVertical: 12 }}>{!view ? "正在读取需求…" : "暂无需求"}</Text>}
      </ScrollView>
    </View>
  );
}
