import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useAgent, useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  CHOICES_METADATA_KEY, choicesDocSchema, choicesRpc, deriveChoiceCardView,
  type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { qaAnswersRpc } from "../../shared/qa-answers.ts";
import {
  QA_FOCUS_SCREEN_ID, QA_TOPICS_METADATA_KEY, parseQaDocStrict, qaControlRpc,
  type QaDoc, type QaRenderedBlock, type QaRenderedRound,
} from "../../shared/qa-contract.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { ChoiceCardSurface, type QaFocusCardController, type QaFocusCardState } from "../choices/choice-card.tsx";
import { QaImage, pinQaImageUri, unpinQaImageUri, type LoadedQaImage } from "./qa-image.tsx";
import { resolveUserBubbleLabelStyle, resolveUserBubbleStyle } from "./qa-user-bubble.ts";
import {
  deriveUnifiedQaInbox, legacyAnswerItemsOf, legacyChoicesDocOf,
  parseLegacyAnswerId, parseLegacyChoiceId,
} from "./qa-model.ts";
import { clearQaReturnNotice, setQaReturnNotice } from "./qa-return-notice.ts";
import { subscribeQaKeydown } from "./web.ts";

let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }

interface PreviewImage {
  uri: string;
  alt: string;
  fileName?: string;
}

const INITIAL_CARD_UI: QaFocusCardState = {
  busy: false, canSubmit: false, hasExplicitSecondary: false, primaryLabel: "提交", secondaryLabel: "暂不处理", error: null,
};

function newFollowRequestId(): string {
  try {
    const cryptoObj = (globalThis as any)?.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") return String(cryptoObj.randomUUID());
  } catch { /* fallback below */ }
  return `qa-follow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function fontOf(theme: PluginTheme) {
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lg = theme.fontSize?.lg ?? 16;
  return { c, base, sm, lg, lineH: base + 7, smLineH: sm + 5 };
}

/**
 * R145 全屏问答专注页（官方 client.addScreen；screenId = session-workbench-qa-focus）：
 * 浅色/跟随宿主 theme.colors 的极简阅读面；R166 起用户文本与卡片回执统一为右对齐收窄、明暗专属底色 + 1px 边框 + 「我」标签的清晰聊天气泡，
 * AI 原文保持全宽无框干净 Markdown，形成一眼可辨的“我 / AI”对比；
 * 有待选卡片时自然衔接在原文最下方（透明无外层卡片）；无待选时底部单行 [✓ 已读][继续追问… ↑]。
 * 操作成功立即 navigation.openAgent 返回主会话；仍有剩余写轻提示；Esc 关闭大图/返回；⌘/Ctrl+Enter 提交。
 */
export function QaFocusScreen({ params, theme, layout, host, navigation }: PluginScreenProps) {
  const topicId = (params as any)?.topicId as string | undefined;
  const resolvedAgentId = ((params as any)?.agentId as string | undefined) ?? "";
  const hostId = (host as { id?: string } | undefined)?.id ?? "web";
  const compact = Boolean((layout as any)?.compact);
  const { c, base, sm, lg, lineH, smLineH } = fontOf(theme);
  const rpc = useRpc(qaControlRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const legacyChoicesRpc = useRpc(choicesRpc);
  const legacyChoicesRpcRef = useRef(legacyChoicesRpc);
  legacyChoicesRpcRef.current = legacyChoicesRpc;
  const legacyAnswersRpc = useRpc(qaAnswersRpc);
  const legacyAnswersRpcRef = useRef(legacyAnswersRpc);
  legacyAnswersRpcRef.current = legacyAnswersRpc;

  const metadata = useAgent(resolvedAgentId, (agent: any) => agent?.metadata) as Record<string, unknown> | undefined;
  const rawQa = metadata?.[QA_TOPICS_METADATA_KEY];
  const qaDoc = useMemo<QaDoc | null>(() => (rawQa === undefined || rawQa === null ? null : parseQaDocStrict(rawQa, resolvedAgentId)), [rawQa, resolvedAgentId]);
  const choicesDoc = useMemo<ChoicesDoc | null>(() => {
    const raw = metadata?.[CHOICES_METADATA_KEY];
    if (raw === undefined || raw === null) return null;
    const parsed = choicesDocSchema.safeParse(raw);
    return parsed.success && parsed.data.agentId === resolvedAgentId ? parsed.data : null;
  }, [metadata, resolvedAgentId]);
  const topic = qaDoc && topicId && Object.hasOwn(qaDoc.topics, topicId) ? qaDoc.topics[topicId]! : null;
  const legacyChoiceId = parseLegacyChoiceId(topicId);
  const legacyAnswerId = parseLegacyAnswerId(topicId);
  const isLegacyRoute = legacyChoiceId !== null || legacyAnswerId !== null;
  const legacyChoices = useMemo<ChoicesDoc | null>(() => legacyChoicesDocOf(metadata, resolvedAgentId), [metadata, resolvedAgentId]);
  const legacyCard = legacyChoiceId !== null && legacyChoices ? legacyChoices.cards[legacyChoiceId] ?? null : null;
  const legacyAnswer = useMemo(() => {
    if (legacyAnswerId === null) return null;
    return legacyAnswerItemsOf(metadata, resolvedAgentId).find(item => item.answerId === legacyAnswerId) ?? null;
  }, [legacyAnswerId, metadata, resolvedAgentId]);
  const legacyRounds = useMemo<QaRenderedRound[]>(() => {
    if (legacyCard) {
      return [{
        turnId: `legacy-${legacyCard.cardId}`,
        blocks: [
          { kind: "text", role: "user", text: legacyCard.title },
          { kind: "text", role: "assistant", text: legacyCard.hint?.trim().length ? legacyCard.hint : "请在下方确认卡片中完成选择。" },
        ],
      } as QaRenderedRound];
    }
    if (legacyAnswer) {
      const blocks: QaRenderedBlock[] = [{ kind: "text", role: "user", text: legacyAnswer.question }];
      let answerText = legacyAnswer.answer;
      if (typeof legacyAnswer.detail === "string" && legacyAnswer.detail.trim().length > 0) answerText += `\n\n---\n\n${legacyAnswer.detail}`;
      blocks.push({ kind: "text", role: "assistant", text: answerText });
      return [{ turnId: `legacy-answer-${legacyAnswer.answerId}`, blocks } as QaRenderedRound];
    }
    return [];
  }, [legacyCard, legacyAnswer]);

  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    setTickNow(Date.now());
    const expiresAt = topic?.awaiting?.expiresAt ?? legacyCard?.expiresAt;
    if (expiresAt === undefined) return undefined;
    const delay = expiresAt - Date.now();
    if (delay <= 0) return undefined;
    const timer = setTimeout(() => setTickNow(Date.now()), Math.min(delay + 10, 2_147_483_000));
    return () => clearTimeout(timer);
  }, [topic?.awaiting?.expiresAt, legacyCard?.expiresAt, qaDoc?.updatedAt]);

  const unifiedView = useMemo(() => deriveUnifiedQaInbox(metadata, resolvedAgentId, qaDoc, tickNow), [metadata, resolvedAgentId, qaDoc, tickNow]);
  const legacyActiveCount = useMemo(() => unifiedView.active.filter(item => item.kind !== "v3").length, [unifiedView]);
  const activeCountRef = useRef(unifiedView.active.length);
  activeCountRef.current = unifiedView.active.length;
  const legacyCountRef = useRef(legacyActiveCount);
  legacyCountRef.current = legacyActiveCount;

  const pendingCards = useMemo<StoredChoiceCard[]>(() => {
    if (legacyChoiceId !== null) {
      if (!legacyCard || !(legacyCard.expiresAt > tickNow)) return [];
      const state = deriveChoiceCardView(legacyCard, tickNow, false).state;
      return state === "awaiting" || state === "send_failed" ? [legacyCard] : [];
    }
    if (!topic?.awaiting) return [];
    const cards = choicesDoc?.cards ?? {};
    const list: StoredChoiceCard[] = [];
    for (const cardId of topic.awaiting.cardIds) {
      const card = cards[cardId];
      if (!card) continue;
      if (!(card.expiresAt > tickNow)) continue;
      const state = deriveChoiceCardView(card, tickNow, false).state;
      if (state === "awaiting" || state === "send_failed") list.push(card);
    }
    return list;
  }, [legacyChoiceId, legacyCard, topic, choicesDoc, tickNow]);
  const hasPending = pendingCards.length > 0;

  // 原文按需拉取（服务端从私有归档/权威时间线读取），按游标追加最终展示全量 rounds。
  const [rounds, setRounds] = useState<QaRenderedRound[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contextComplete, setContextComplete] = useState(true);
  const loadingRef = useRef(false);
  const querySeqRef = useRef(0);
  const reloadKey = topic && !isLegacyRoute ? `${resolvedAgentId}:${topicId}:${topic.revision}` : "";

  useEffect(() => {
    if (isLegacyRoute) {
      // R145-r2 D6：存量 choices / qa-answers 由旧 metadata 直接渲染，绝不调用 v3 get_topic 或伪造 v3 文档。
      setRounds([]); setNextCursor(null); setLoadState("ready"); setLoadError(null); setContextComplete(true);
      return undefined;
    }
    if (!topicId || !topic) { setRounds([]); setNextCursor(null); setLoadState("idle"); return undefined; }
    let cancelled = false;
    const seq = ++querySeqRef.current;
    loadingRef.current = true;
    setRounds([]); setNextCursor(null); setLoadState("loading"); setLoadError(null);
    (async () => {
      try {
        const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId });
        if (cancelled || seq !== querySeqRef.current) return;
        if (!res || res.ok !== true) {
          setLoadError(typeof res?.error === "string" ? res.error : "原文加载失败");
          setLoadState("error");
          return;
        }
        setRounds(Array.isArray(res.rounds) ? res.rounds : []);
        setNextCursor(typeof res.nextCursor === "string" ? res.nextCursor : null);
        setContextComplete(res.contextComplete !== false);
        setLoadState("ready");
      } catch (error) {
        if (cancelled || seq !== querySeqRef.current) return;
        setLoadError(formatDisplayError(error));
        setLoadState("error");
      } finally {
        if (!cancelled && seq === querySeqRef.current) loadingRef.current = false;
      }
    })();
    return () => { cancelled = true; if (seq === querySeqRef.current) loadingRef.current = false; };
  }, [reloadKey, resolvedAgentId, topicId, isLegacyRoute]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingRef.current || !topicId || isLegacyRoute) return;
    const seq = querySeqRef.current;
    loadingRef.current = true;
    setLoadState("loading");
    setLoadError(null);
    try {
      const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId, cursor: nextCursor });
      if (seq !== querySeqRef.current) return;
      if (!res || res.ok !== true) {
        setLoadError(typeof res?.error === "string" ? res.error : "原文加载失败");
        setLoadState("error");
        return;
      }
      setRounds(prev => {
        const seen = new Set(prev.map(r => r.turnId));
        const appended = (Array.isArray(res.rounds) ? res.rounds as QaRenderedRound[] : []).filter(r => !seen.has(r.turnId));
        return [...prev, ...appended];
      });
      setNextCursor(typeof res.nextCursor === "string" ? res.nextCursor : null);
      setContextComplete(res.contextComplete !== false);
      setLoadState("ready");
    } catch (error) {
      if (seq === querySeqRef.current) { setLoadError(formatDisplayError(error)); setLoadState("error"); }
    } finally {
      if (seq === querySeqRef.current) loadingRef.current = false;
    }
  }, [nextCursor, resolvedAgentId, topicId]);

  const [followText, setFollowText] = useState("");
  // R145-r3 D5：clientRequestId 绑定发送前正文；同正文重试复用，任何非空正文编辑立即换新 ID，成功/清空/切题重置。
  const followDraftRef = useRef<{ topicId: string; text: string; id: string } | null>(null);
  const [busy, setBusy] = useState<"read" | "follow" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  const focusControllerRef = useRef<QaFocusCardController | null>(null);
  const [cardUi, setCardUi] = useState<QaFocusCardState>(INITIAL_CARD_UI);
  const cardUiEquals = (a: QaFocusCardState, b: QaFocusCardState) =>
    a.busy === b.busy && a.canSubmit === b.canSubmit && a.hasExplicitSecondary === b.hasExplicitSecondary
    && a.primaryLabel === b.primaryLabel && a.secondaryLabel === b.secondaryLabel && a.error === b.error;
  const onFocusStateChange = useCallback((next: QaFocusCardState) => {
    setCardUi(prev => (cardUiEquals(prev, next) ? prev : next));
  }, []);

  const followTopicKey = isLegacyRoute ? "" : (topic?.topicId ?? "");
  useEffect(() => {
    followDraftRef.current = null;
    setFollowText("");
    setError(null);
  }, [followTopicKey]);

  const leave = useCallback(() => {
    try { navigation?.openAgent({ agentId: resolvedAgentId, serverId: hostId }); } catch { /* 旧宿主无导航时忽略 */ }
  }, [navigation, resolvedAgentId, hostId]);

  const handleReceipt = useCallback((receipt: any) => {
    const v3Remaining = typeof receipt?.remainingActionable === "number" ? receipt.remainingActionable : 0;
    const remaining = v3Remaining + legacyCountRef.current;
    if (remaining > 0) setQaReturnNotice(hostId, resolvedAgentId, { remaining });
    else clearQaReturnNotice(hostId, resolvedAgentId);
    leave();
  }, [hostId, resolvedAgentId, leave]);

  const finishLegacyAction = useCallback((beforeCount: number) => {
    const remaining = Math.max(0, beforeCount - 1);
    if (remaining > 0) setQaReturnNotice(hostId, resolvedAgentId, { remaining });
    else clearQaReturnNotice(hostId, resolvedAgentId);
    leave();
  }, [hostId, resolvedAgentId, leave]);

  const topicRevision = topic?.revision ?? 0;
  const markRead = useCallback(async () => {
    if (legacyAnswerId !== null) {
      if (!legacyAnswer || busy) return;
      const beforeCount = activeCountRef.current;
      setBusy("read"); setError(null);
      try {
        const res: any = await legacyAnswersRpcRef.current({ agentId: resolvedAgentId, action: "mark_read", answerId: legacyAnswer.answerId });
        if (!res || res.ok !== true) { setError(formatDisplayError(res?.error ?? "标已读失败")); return; }
        finishLegacyAction(beforeCount);
      } catch (e) {
        setError(formatDisplayError(e));
      } finally {
        setBusy(null);
      }
      return;
    }
    if (!topic || busy) return;
    setBusy("read"); setError(null);
    try {
      const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "mark_read", topicId: topic.topicId, expectedRevision: topicRevision });
      if (!res || res.ok !== true) { setError(formatDisplayError(res?.error ?? "标已读失败")); return; }
      handleReceipt(res);
    } catch (e) {
      setError(formatDisplayError(e));
    } finally {
      setBusy(null);
    }
  }, [legacyAnswerId, legacyAnswer, busy, resolvedAgentId, finishLegacyAction, topic, topicRevision, handleReceipt]);

  const followUp = useCallback(async () => {
    if (!topic || busy === "follow") return;
    const raw = followText;
    if (raw.trim().length === 0) return;
    const draftKey = topic.topicId;
    if (!followDraftRef.current || followDraftRef.current.topicId !== draftKey || followDraftRef.current.text !== raw) {
      followDraftRef.current = { topicId: draftKey, text: raw, id: newFollowRequestId() };
    }
    const clientRequestId = followDraftRef.current.id;
    setBusy("follow"); setError(null);
    try {
      const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "follow_up", topicId: topic.topicId, text: raw, clientRequestId });
      if (!res || res.ok !== true) { setError(formatDisplayError(res?.error ?? "追问失败")); return; }
      followDraftRef.current = null;
      setFollowText("");
      handleReceipt(res);
    } catch (e) {
      setError(formatDisplayError(e));
    } finally {
      setBusy(null);
    }
  }, [topic, busy, followText, resolvedAgentId, handleReceipt]);

  const submitChoice = useCallback(async (payload: { cardId: string; actionId: string; selectedIds: string[]; note?: string }) => {
    if (legacyChoiceId !== null) {
      const beforeCount = activeCountRef.current;
      setError(null);
      const res: any = await legacyChoicesRpcRef.current({
        agentId: resolvedAgentId, action: "submit", cardId: payload.cardId, actionId: payload.actionId,
        selectedIds: payload.selectedIds, ...(payload.note !== undefined ? { note: payload.note } : {}),
      });
      if (!res || res.ok === false || res.card?.state === "send_failed" || res.card?.submission?.sendFailed === true) {
        throw new Error(typeof res?.error === "string" ? res.error : "提交失败");
      }
      finishLegacyAction(beforeCount);
      return;
    }
    if (!topicId) throw new Error("问答事项不存在");
    setError(null);
    const res: any = await rpcRef.current({
      agentId: resolvedAgentId, action: "submit_choice", topicId, cardId: payload.cardId, actionId: payload.actionId,
      selectedIds: payload.selectedIds, expectedRevision: topicRevision, ...(payload.note !== undefined ? { note: payload.note } : {}),
    });
    if (!res || res.ok !== true) throw new Error(typeof res?.error === "string" ? res.error : "提交失败");
    handleReceipt(res);
  }, [legacyChoiceId, resolvedAgentId, topicId, topicRevision, handleReceipt, finishLegacyAction]);

  const deferOrSecondary = useCallback(() => {
    if (cardUi.busy) return;
    if (cardUi.hasExplicitSecondary) {
      return focusControllerRef.current?.submitSecondary();
    }
    leave();
    return undefined;
  }, [cardUi.busy, cardUi.hasExplicitSecondary, leave]);

  useEffect(() => subscribeQaKeydown((event: any) => {
    if (event?.key === "Escape") {
      if (preview) { setPreview(null); event.preventDefault?.(); }
      else { leave(); }
      return;
    }
    if ((event?.metaKey || event?.ctrlKey) && event?.key === "Enter") {
      if (hasPending) {
        if (cardUi.canSubmit) { event.preventDefault?.(); void focusControllerRef.current?.submitPrimary(); }
      } else if (!busy) {
        event.preventDefault?.();
        void followUp();
      }
    }
  }), [preview, leave, hasPending, cardUi.canSubmit, busy, followUp]);

  useEffect(() => {
    if (!preview) return undefined;
    pinQaImageUri(preview.uri);
    return () => { unpinQaImageUri(preview.uri); };
  }, [preview]);

  if (!topic && !(legacyChoiceId !== null && legacyCard) && !(legacyAnswerId !== null && legacyAnswer)) {
    return (
      <View testID="qa-focus-screen" style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH, textAlign: "center" }}>该问答事项不存在或暂不可用</Text>
      </View>
    );
  }

  const paddingX = compact ? 16 : 32;
  const maxWidth = 860;
  const displayRounds = isLegacyRoute ? legacyRounds : rounds;
  const readDisabled = legacyAnswerId !== null
    ? busy === "read" || !legacyAnswer
    : busy === "read" || !topic || (!topic.unreadAssistant && topic.awaiting === null);
  const sendDisabled = busy === "follow" || followText.trim().length === 0;
  const secondaryLabel = cardUi.hasExplicitSecondary ? cardUi.secondaryLabel : "暂不处理";
  const primaryDisabled = !cardUi.canSubmit || cardUi.busy;

  const renderBlock = (round: QaRenderedRound, block: QaRenderedBlock, index: number) => {
    if (block.kind === "text") {
      if (block.role === "user") {
        return (
          <View key={`${round.turnId}-${index}`} testID="qa-user-message" style={resolveUserBubbleStyle(theme, compact)}>
            <Text testID="qa-user-label" style={resolveUserBubbleLabelStyle(theme)}>我</Text>
            <Markdown>{block.text}</Markdown>
          </View>
        );
      }
      return (
        <View key={`${round.turnId}-${index}`} style={{ width: "100%", minWidth: 0 }}>
          <Markdown>{block.text}</Markdown>
        </View>
      );
    }
    if (block.kind === "user_action") {
      const lines: string[] = [];
      if (block.selectedLabels.length > 0) lines.push(`你选择了：${block.selectedLabels.join("、")}`);
      else if (block.textMode) lines.push(block.note ? `回答：${block.note}` : "已提交回答");
      else if (block.actionLabel) lines.push(`你点了：${block.actionLabel}`);
      if (block.note && !block.textMode) lines.push(`补充：${block.note}`);
      return (
        <View key={`${round.turnId}-${index}`} testID="qa-user-action" style={resolveUserBubbleStyle(theme, compact)}>
          <Text testID="qa-user-label" style={resolveUserBubbleLabelStyle(theme)}>我</Text>
          {lines.map((line, i) => (
            <Text key={i} selectable style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{line}</Text>
          ))}
        </View>
      );
    }
    // image block
    const alignSelf = block.role === "user" ? "flex-end" : "flex-start";
    return (
      <View key={`${round.turnId}-${index}`} style={{ alignSelf, maxWidth: "100%" }}>
        <QaImage
          agentId={resolvedAgentId} topicId={topicId ?? ""} turnId={round.turnId} blockIndex={index}
          alt={block.alt} {...(block.fileName ? { fileName: block.fileName } : {})} theme={theme} compact={compact}
          onOpen={(image: LoadedQaImage) => setPreview({ uri: image.uri, alt: image.alt, ...(image.fileName ? { fileName: image.fileName } : {}) })}
        />
      </View>
    );
  };

  const renderRound = (round: QaRenderedRound, roundIndex: number) => (
    <View key={`${round.turnId}-${roundIndex}`} testID={`qa-round-${round.turnId}`} style={{ width: "100%", gap: compact ? 10 : 12 }}>
      {round.blocks.map((block, index) => renderBlock(round, block, index))}
    </View>
  );

  return (
    <View testID="qa-focus-screen" style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, position: "relative" }}>
      <ScrollView
        testID="qa-focus-scroll"
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ alignSelf: "center", width: "100%", maxWidth, paddingHorizontal: paddingX, paddingTop: compact ? 16 : 24, paddingBottom: 28, gap: compact ? 18 : 24 }}
        scrollEventThrottle={200}
        onScroll={(event: any) => {
          const native = event?.nativeEvent;
          if (!native || !nextCursor || loadingRef.current) return;
          const { contentOffset, contentSize, layoutMeasurement } = native;
          if (!contentOffset || !contentSize || !layoutMeasurement) return;
          if (contentOffset.y + layoutMeasurement.height >= contentSize.height - 180) void loadMore();
        }}
      >
        {displayRounds.length > 0 ? displayRounds.map(renderRound) : null}
        {displayRounds.length === 0 && loadState === "loading" ? (
          <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>正在加载原文…</Text>
        ) : null}
        {displayRounds.length === 0 && loadState === "ready" && !contextComplete ? (
          <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>该事项原文暂不可用（宿主已清理且本地归档缺失）。</Text>
        ) : null}
        {displayRounds.length === 0 && loadState === "error" ? (
          <View style={{ gap: 10, alignItems: "flex-start" }}>
            <Text style={{ color: c.statusDanger, fontSize: base, lineHeight: lineH }}>{loadError ?? "原文加载失败"}</Text>
            <Pressable testID="qa-load-retry" accessibilityRole="button" accessibilityLabel="重试加载原文" onPress={() => { setLoadState("idle"); setLoadError(null); setRounds([]); setNextCursor(null); const seq = ++querySeqRef.current; loadingRef.current = true; setLoadState("loading"); (async () => { try { const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId: topicId ?? "" }); if (seq !== querySeqRef.current) return; if (!res || res.ok !== true) { setLoadError(res?.error ?? "原文加载失败"); setLoadState("error"); return; } setRounds(Array.isArray(res.rounds) ? res.rounds : []); setNextCursor(typeof res.nextCursor === "string" ? res.nextCursor : null); setContextComplete(res.contextComplete !== false); setLoadState("ready"); } catch (e) { if (seq === querySeqRef.current) { setLoadError(formatDisplayError(e)); setLoadState("error"); } } finally { if (seq === querySeqRef.current) loadingRef.current = false; } })(); }} style={{ minHeight: 40, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: c.border, justifyContent: "center" }}>
              <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>重试</Text>
            </Pressable>
          </View>
        ) : null}
        {displayRounds.length > 0 && loadState === "error" ? (
          <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{loadError ?? "原文加载失败"}</Text>
        ) : null}
        {displayRounds.length > 0 && !contextComplete && loadState !== "error" ? (
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>部分原文暂不可用。</Text>
        ) : null}
        {nextCursor !== null ? (
          <Pressable
            testID="qa-load-more"
            accessibilityRole="button"
            accessibilityLabel="加载更多原文"
            disabled={loadState === "loading"}
            onPress={() => { void loadMore(); }}
            style={{ alignSelf: "center", minHeight: 40, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: c.border, justifyContent: "center", alignItems: "center", opacity: loadState === "loading" ? 0.55 : 1 }}
          >
            <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>{loadState === "loading" ? "加载中…" : "加载更多原文"}</Text>
          </Pressable>
        ) : null}
        {nextCursor === null && loadState === "ready" && hasPending ? pendingCards.map((card, index) => (
          <View key={card.cardId} testID={`qa-focus-choices-${card.cardId}`} style={{ width: "100%", gap: 8 }}>
            <ChoiceCardSurface
              agentId={resolvedAgentId}
              hostId={hostId}
              view={deriveChoiceCardView(card, tickNow, false)}
              interactive={index === 0}
              testID={`qa-focus-card-${card.cardId}`}
              theme={theme}
              layout={layout}
              hideActionBar
              plainChrome
              submitChoice={index === 0 ? submitChoice : undefined}
              focusControllerRef={index === 0 ? focusControllerRef : undefined}
              onFocusStateChange={index === 0 ? onFocusStateChange : undefined}
            />
          </View>
        )) : null}
      </ScrollView>

      <View testID="qa-focus-toolbar" style={{ borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.surface0, paddingHorizontal: paddingX, paddingTop: 10, paddingBottom: compact ? 12 : 10 }}>
        <View style={{ width: "100%", maxWidth, alignSelf: "center", gap: 6 }}>
          {hasPending ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Pressable
                testID="qa-focus-defer"
                accessibilityRole="button"
                accessibilityLabel={secondaryLabel}
                disabled={cardUi.busy}
                onPress={deferOrSecondary}
                style={({ pressed }) => ({
                  minHeight: compact ? 46 : 40, paddingHorizontal: 16, borderRadius: 10, borderWidth: 1, borderColor: c.border,
                  backgroundColor: pressed ? c.surface1 : "transparent", justifyContent: "center", alignItems: "center", opacity: cardUi.busy ? 0.55 : 1,
                })}
              >
                <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{secondaryLabel}</Text>
              </Pressable>
              <Pressable
                testID="qa-focus-primary"
                accessibilityRole="button"
                accessibilityLabel="提交"
                disabled={primaryDisabled}
                onPress={() => focusControllerRef.current?.submitPrimary()}
                style={({ pressed }) => ({
                  flex: 1, minHeight: compact ? 46 : 40, paddingHorizontal: 18, borderRadius: 10, borderWidth: 1, borderColor: c.accent,
                  backgroundColor: pressed ? c.surface2 : c.accent, justifyContent: "center", alignItems: "center", opacity: primaryDisabled ? 0.45 : 1,
                })}
              >
                <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: lineH, fontWeight: "600" }}>提交</Text>
              </Pressable>
            </View>
          ) : (
            <View testID="qa-focus-followup-row" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                testID="qa-mark-read"
                accessibilityRole="button"
                accessibilityLabel="已读"
                disabled={readDisabled}
                onPress={markRead}
                style={({ pressed }) => ({
                  minHeight: compact ? 44 : 40, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, borderColor: c.border,
                  backgroundColor: pressed ? c.surface1 : "transparent", justifyContent: "center", alignItems: "center", opacity: readDisabled ? 0.5 : 1,
                })}
              >
                <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{"✓ 已读"}</Text>
              </Pressable>
              {legacyAnswerId === null ? (
                <>
                  <TextInput
                    testID="qa-followup-input"
                    accessibilityLabel="继续追问"
                    multiline
                    value={followText}
                    onChangeText={(value: string) => {
                      const next = String(value ?? "");
                      setFollowText(next);
                      if (next.length === 0) {
                        followDraftRef.current = null;
                        return;
                      }
                      const bound = followDraftRef.current;
                      if (bound && bound.topicId === followTopicKey && bound.text !== next) {
                        followDraftRef.current = { topicId: followTopicKey, text: next, id: newFollowRequestId() };
                      }
                    }}
                    editable={busy !== "follow"}
                    placeholder="继续追问…"
                    placeholderTextColor={c.foregroundMuted}
                    maxLength={8000}
                    style={{
                      flex: 1, minWidth: 0, minHeight: compact ? 44 : 40, maxHeight: 120,
                      color: c.foreground, fontSize: base, lineHeight: lineH, backgroundColor: c.surface0,
                      borderWidth: 1, borderColor: c.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: compact ? 9 : 7,
                    }}
                  />
                  <Pressable
                    testID="qa-followup-send"
                    accessibilityRole="button"
                    accessibilityLabel="发送追问"
                    disabled={sendDisabled}
                    onPress={followUp}
                    style={({ pressed }) => ({
                      minWidth: compact ? 44 : 40, minHeight: compact ? 44 : 40, borderRadius: 10, borderWidth: 1, borderColor: c.border,
                      backgroundColor: pressed ? c.surface2 : c.surface1, justifyContent: "center", alignItems: "center", opacity: sendDisabled ? 0.45 : 1,
                    })}
                  >
                    <Text style={{ color: c.foreground, fontSize: lg, lineHeight: lg + 4 }}>↑</Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          )}
          {error ? (
            <Text testID="qa-focus-error" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{error}</Text>
          ) : null}
          {hasPending && cardUi.error ? (
            <Text testID="qa-focus-card-error" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{cardUi.error}</Text>
          ) : null}
        </View>
      </View>

      {preview ? (
        <View testID="qa-image-preview" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 100, backgroundColor: c.surface0, justifyContent: "center", alignItems: "center", padding: compact ? 12 : 24 }}>
          <Pressable
            testID="qa-image-preview-close"
            accessibilityRole="button"
            accessibilityLabel="关闭大图"
            onPress={() => setPreview(null)}
            style={{ position: "absolute", top: compact ? 12 : 18, right: compact ? 12 : 24, zIndex: 101, minWidth: 44, minHeight: 44, borderRadius: 22, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, justifyContent: "center", alignItems: "center" }}
          >
            <Text style={{ color: c.foreground, fontSize: 22, lineHeight: 26 }}>×</Text>
          </Pressable>
          {RNImage
            ? <RNImage source={{ uri: preview.uri }} style={{ width: "100%", height: "100%" }} resizeMode="contain" accessibilityLabel={preview.alt || preview.fileName || "大图预览"} />
            : <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>{preview.alt || preview.fileName || "大图预览"}</Text>}
          {preview.fileName || preview.alt ? (
            <Text numberOfLines={1} style={{ position: "absolute", bottom: compact ? 14 : 18, left: compact ? 12 : 24, right: compact ? 12 : 24, textAlign: "center", color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>
              {preview.fileName ?? preview.alt}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export { QA_FOCUS_SCREEN_ID };
export { resolveUserBubbleStyle, resolveUserBubbleLabelStyle };
