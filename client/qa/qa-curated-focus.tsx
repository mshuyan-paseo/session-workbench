import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { Icon, Markdown, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, useAgent, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { sessionWorkbenchSettings } from "../../shared/settings.ts";
import { useKeyboardBeacon } from "./keyboard-beacon.tsx";
import { resolveDomScrollElement, scrollToY, isDomScrollNode } from "./qa-focus-shared.ts";
import { QaComposerSheet } from "./qa-composer-sheet.tsx";
import { formatSubmission, type Anchor, type Annotation, type Scope } from "../../shared/model.ts";
import {
  CHOICES_METADATA_KEY, actionSubmitsSelections, choicesDocSchema, choicesRpc, deriveChoiceCardView, isLocalDeferPlaceholder,
  type ChoiceCardView, type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, QA_OUTBOX_METADATA_KEY, parseQaStoredProjection, qaControlRpc,
  isQaOutboxFailedCompensatedByOlderSent, qaAnnotationLocatorKey, resolveQaOutboxRecovery,
  type QaDoc, type QaOutboxDoc, type QaRenderedBlock, type QaRenderedRound, type QaTopic,
} from "../../shared/qa-contract.ts";
import { isQaPureUnread, projectQaCuratedStream, qaEntrySeqOf, qaReadUpToSeq, type QaCuratedEntry } from "../../shared/qa-stream.ts";
import { qaAnswersRpc } from "../../shared/qa-answers.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { ChoiceCardSurface, type QaFocusCardDraftState } from "../choices/choice-card.tsx";
import { choiceDraftKey, clearChoiceDraft, getChoiceDraft, setChoiceDraft } from "../choices/draft-store.ts";
import { QaImage, qaImageCacheKeyOf } from "./qa-image.tsx";
import { QaGalleryLightbox, buildQaTopicsGallerySlides, type QaGallerySlide } from "./qa-gallery-lightbox.tsx";
import { QaRoundImageStrip, groupQaRoundRenderUnits } from "./qa-round-image-strip.tsx";
import { useMultilineInputAutosize } from "./use-multiline-input-autosize.ts";
import { deriveLegacyQaEntries, legacyAnswerItemsOf, legacyAnswerTopicId, type LegacyAnswerInboxEntry, type LegacyChoiceInboxEntry } from "./qa-model.ts";
import { resolveUserBubbleLabelStyle, resolveUserBubbleStyle } from "./qa-user-bubble.ts";
import {
  useKeyboardInset, fontOf, QA_ANNOTATION_OWNER, qaFocusAnnotationMessageId, QaAnnotatedText, filterQaRoundsAfterConsumption,
  type QaKeyboardInsetRuntime,
} from "./qa-focus-shared.tsx";
import { subscribeQaKeydown } from "./web.ts";
import type { PluginRuntime } from "../annotations/runtime.ts";
import type { AnnotationSession } from "../annotations/sessions.ts";
import { EditorModal } from "../annotations/editor-modal.tsx";
import { type SkippedAnnotationCleanup } from "./annotation-cleanup.ts";
import { applyConfirmedSubmissionCleanup, type FrozenSubmissionSnapshot } from "./qa-submission-cleanup.ts";
import {
  applyMonotonicQaSnapshot, createMonotonicQaSnapshotState, deriveQaSendDisabledReason,
  isLegacyAnswerOptimisticallyRead, isTopicOptimisticallyRead, planQaBatchSubmit, selectCardsForBatchSubmit,
  shouldAutoLeaveAfterQaAction, shouldFollowContentGrowth,
  type MonotonicQaSnapshotState, type OptimisticReadMarker,
} from "./qa-focus-guards.ts";
import { useQaImages, QaImageBar, toHostImages } from "./image-attach/index.ts";
import { QaImagePickerButton } from "./image-attach/qa-image-bar.tsx";
import { QA_IMAGE_SUBMISSION_ID_REGEX, type QaHostImage, type QaImageItem } from "../../shared/qa-images.ts";

export type QaFocusScreenProps = PluginScreenProps & {
  runtime?: PluginRuntime;
  /** R192 仅测试注入：把真实 useKeyboardInset 的原生/Web 通道接到真实入口 QaCuratedFocusScreen 上。 */
  keyboardInsetRuntime?: QaKeyboardInsetRuntime;
};

interface PreviewImage { slides: QaGallerySlide[]; initialKey: string; }
type QaFocusedInputTarget = "followup" | { kind: "card"; cardId: string; topicId: string };
const QA_SCROLL_BASE_BOTTOM_PADDING = 28;
const QA_SCROLL_CARD_BOTTOM_GAP = 12;
const QA_SCROLL_CARD_TOP_GAP = 12;

const NO_ANNOTATION_SUBSCRIBE = () => () => {};
const NO_ANNOTATION_SNAPSHOT = () => 0;
const MAX_TIMER_MS = 2_147_483_000;

/** R185 r2 + R191 r2：复用 qa-submission-cleanup.ts 冻结快照类型，保证所有送达收敛路径共享同一份快照契约。 */
type FrozenImageSubmission = FrozenSubmissionSnapshot;
type ActiveImageSubmission = { status: "unknown" | "failed"; frozen: FrozenImageSubmission };

function createImageSubmissionId(): string {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let suffix = "";
    try {
      const cryptoApi = (globalThis as any).crypto;
      if (cryptoApi && typeof cryptoApi.randomUUID === "function") suffix = String(cryptoApi.randomUUID()).replaceAll("-", "");
      else if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        cryptoApi.getRandomValues(bytes);
        for (let index = 0; index < bytes.length; index += 1) suffix += Number(bytes[index]).toString(16).padStart(2, "0");
      }
    } catch { /* fallback below */ }
    if (suffix.length < 16) suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    const candidate = `qis_${suffix.replace(/[^A-Za-z0-9]/g, "").slice(0, 48)}`;
    if (QA_IMAGE_SUBMISSION_ID_REGEX.test(candidate)) return candidate;
  }
  return `qis_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 18)}`;
}
/**
 * R184 recovered-annotation provenance: session -> (draft note id -> failed-job origin id). A restored annotation
 * keeps its note id across remote snapshots and edits, so remounting focus never duplicates it even if the user
 * edited its question. WeakMap keyed by session keeps hosts isolated and releases memory with the session.
 */
const recoveredAnnotationOrigins = new WeakMap<AnnotationSession, Map<string, string>>();

function sameAnnotationAnchor(left: Anchor, right: Anchor): boolean {
  return left.messageId === right.messageId && left.rowId === right.rowId
    && left.start === right.start && left.end === right.end && left.quote === right.quote
    && left.prefix === right.prefix && left.suffix === right.suffix;
}

type RoundsState = {
  rounds: QaRenderedRound[];
  nextCursor: string | null;
  loadState: "loading" | "ready" | "error";
  error: string | null;
  contextComplete: boolean;
  revision: number;
};

function pendingCardsOfTopic(topic: QaTopic, choices: ChoicesDoc | null, at: number): StoredChoiceCard[] {
  if (!topic.awaiting) return [];
  const cards = choices?.cards;
  if (!cards) return [];
  const out: StoredChoiceCard[] = [];
  for (const id of topic.awaiting.cardIds) {
    const card = cards[id];
    if (!card) continue;
    if (!(card.expiresAt > at)) continue;
    const state = deriveChoiceCardView(card, at, false).state;
    // F-REV-R191-R2-02：带图直发超时后的 pending 卡（state==="sending"）仍是未完成待确认卡，
    // 冷重开专注页时必须纳入快照展示且不得被当成纯未读项露出「✓ 已读」。
    if (state === "awaiting" || state === "send_failed" || state === "sending") out.push(card);
  }
  return out;
}

/** R174 r2 opening snapshot predicate: unfinished cursor entry OR still has a pending card. */
export function qaEntryIncomplete(topic: QaTopic, doc: Pick<QaDoc, "readUpToSeq"> | null, choices: ChoicesDoc | null, at: number): boolean {
  const awaiting = topic.awaiting;
  const hasPending = awaiting !== null && awaiting.expiresAt > at && awaiting.cardIds.length > 0
    && (choices === null || pendingCardsOfTopic(topic, choices, at).length > 0);
  if (hasPending) return true;
  // R174 r3 audit #9: per-entry unread bit is the single source of truth shared with server review/capsule.
  // The scalar readUpToSeq is only a cumulative ACK and must never hide a still-unread earlier entry.
  return isQaPureUnread(topic);
}

/** Pure opening snapshot helper (chronological curated order). */
export function computeQaFocusEntrySnapshot(doc: QaDoc | null, choices: ChoicesDoc | null, at: number): string[] {
  if (!doc) return [];
  return projectQaCuratedStream(doc)
    .filter(entry => qaEntryIncomplete(entry.topic, doc, choices, at))
    .map(entry => entry.topicId);
}

const QA_IMAGE_SUBMISSIONS_METADATA_KEY = "session-workbench-qa-image-submissions";
interface PersistedPendingImageSummary {
  readonly submissionId: string;
  readonly messageId: string;
  readonly kind: "image" | "cards";
  readonly updatedAt: number;
}
function readPersistedPendingImageSummary(
  metadata: Record<string, unknown> | undefined,
  agentId: string,
): PersistedPendingImageSummary | null {
  const raw = metadata?.[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1 || doc.agentId !== agentId || !Array.isArray(doc.submissions)) return null;
  for (let i = doc.submissions.length - 1; i >= 0; i -= 1) {
    const item = doc.submissions[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.status !== "pending") continue;
    if (typeof rec.submissionId !== "string" || !QA_IMAGE_SUBMISSION_ID_REGEX.test(rec.submissionId)) continue;
    if (typeof rec.messageId !== "string" || rec.messageId.length === 0) continue;
    if (rec.kind !== "image" && rec.kind !== "cards") continue;
    const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
    return { submissionId: rec.submissionId, messageId: rec.messageId, kind: rec.kind, updatedAt };
  }
  return null;
}

/** F-REV-R191-R3-04：按 submissionId 读取持久化账本中的权威记录（供元数据订阅感知迟到 sent/failed 终态）。 */
function readImageSubmissionRecordById(
  metadata: Record<string, unknown> | undefined,
  agentId: string,
  submissionId: string,
): { status: "pending" | "sent" | "failed"; failureReason?: string; resolvedSupersededCardIds?: string[] } | null {
  const raw = metadata?.[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1 || doc.agentId !== agentId || !Array.isArray(doc.submissions)) return null;
  for (let i = doc.submissions.length - 1; i >= 0; i -= 1) {
    const item = doc.submissions[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.submissionId !== submissionId) continue;
    if (rec.status !== "pending" && rec.status !== "sent" && rec.status !== "failed") continue;
    const failureReason = typeof rec.failureReason === "string" && rec.failureReason.length > 0 ? rec.failureReason : undefined;
    const resolvedSupersededCardIds = Array.isArray(rec.resolvedSupersededCardIds)
      ? rec.resolvedSupersededCardIds.filter((id): id is string => typeof id === "string") : undefined;
    return { status: rec.status, ...(failureReason !== undefined ? { failureReason } : {}), ...(resolvedSupersededCardIds !== undefined ? { resolvedSupersededCardIds } : {}) };
  }
  return null;
}

/** I-8 孤儿迟到成功提示：读取最新一条已放弃但之后迟到实际送达的记录（非错误中性提醒）。 */
function readLateSettledAfterAbandonSummary(
  metadata: Record<string, unknown> | undefined,
  agentId: string,
): PersistedPendingImageSummary | null {
  const raw = metadata?.[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1 || doc.agentId !== agentId || !Array.isArray(doc.submissions)) return null;
  for (let i = doc.submissions.length - 1; i >= 0; i -= 1) {
    const item = doc.submissions[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.status !== "sent" || rec.lateSettledAfterAbandon !== true) continue;
    if (typeof rec.submissionId !== "string" || !QA_IMAGE_SUBMISSION_ID_REGEX.test(rec.submissionId)) continue;
    if (typeof rec.messageId !== "string" || rec.messageId.length === 0) continue;
    if (rec.kind !== "image" && rec.kind !== "cards") continue;
    const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
    return { submissionId: rec.submissionId, messageId: rec.messageId, kind: rec.kind, updatedAt };
  }
  return null;
}

function sameDraftState(a: QaFocusCardDraftState, b: QaFocusCardDraftState): boolean {
  return a.cardId === b.cardId && a.mode === b.mode && a.filled === b.filled && Boolean(a.touched) === Boolean(b.touched) && a.text === b.text && a.note === b.note
    && (a.selectedSecondaryActionId ?? null) === (b.selectedSecondaryActionId ?? null)
    && a.error === b.error && a.busy === b.busy && a.selectedIds.length === b.selectedIds.length
    && a.selectedIds.every((id, i) => id === b.selectedIds[i]);
}

/**
 * R174 r2 unified focus page over the single curated Q&A stream.
 *  - entry snapshot at open: only entrySeq > readUpToSeq || hasPendingCard; completed history never rendered;
 *  - in-session retention: initial snapshot ∪ new arrivals stay on this screen after explicit completion (已提交/已读);
 *  - every card is a local draft form; the bottom 发送 is the only send outlet -> qa.control submit_batch;
 *  - no implicit markRead (scroll/leave/select are inert); explicit 发送 / ✓已读 are the only consumption buttons;
 *  - success never remounts/resets the ScrollView or auto-scrolls; R184 amendment removed the legacy floating
 *    pending-locator entirely and restored the original unobstructed top padding.
 */
export function QaCuratedFocusScreen({ params, theme, layout, host, navigation, runtime, keyboardInsetRuntime }: QaFocusScreenProps) {
  const resolvedAgentId = ((params as any)?.agentId as string | undefined) ?? "";
  const hostId = (host as { id?: string } | undefined)?.id ?? "web";
  const compact = Boolean((layout as any)?.compact);
  const webPaneRef = useRef<any>(null);
  // v0.8.13：Paseo 0.22.4 的根 KeyboardShiftProvider/KeyboardTranslateView 未向插件公开，公开 layout 也无键盘 inset；
  // 插件原生固定底栏统一由 useKeyboardInset 订阅公开 RN Keyboard 真实 frame 高度驱动根 paddingBottom（legacy 入口同源）。
  const keyboardInset = useKeyboardInset(useMemo<QaKeyboardInsetRuntime>(() => ({
    layout,
    containerRef: webPaneRef,
    ...(keyboardInsetRuntime ?? {}),
  }), [layout, keyboardInsetRuntime]));
  // R193（REQ-95/REQ-96；返工#1 S-06 收口）：唯一宿主设置开关 keyboardBeacon（默认关闭），
  // 开启后独立信标订阅公开 RN Keyboard 事件并经插件 RPC 写日志（真机取证）。
  // 方案A 无开关：原生 iOS/Android 无条件走 SDK Modal 底部抽屉（用户 c-120 拍板完整实现）；
  // 桌面/移动 Web 保持 v0.8.13 内联输入。发送/outbox/幂等/图片/批注/重试/自动回主语义零变化。
  const settings = useSettings(sessionWorkbenchSettings);
  const beaconEnabled = settings.status === "ready" && settings.values.keyboardBeacon === true;
  // R193 方案A（REQ-96，用户拍板完整实现）：仅原生 iOS/Android 走 SDK Modal 底部抽屉（键盘交宿主）；
  // 桌面/移动 Web 保持 v0.8.13 内联输入，行为不变。
  const composerSheetEnabled = Platform.OS === "ios" || Platform.OS === "android";
  const beacon = useKeyboardBeacon({ enabled: beaconEnabled, screen: "qa-curated-focus", resolution: keyboardInset });
  const [composerSheetOpen, setComposerSheetOpen] = useState(false);
  const keyboardHeightRef = useRef(0);
  keyboardHeightRef.current = keyboardInset.keyboardHeight;
  const { c, base, sm, lg, lineH, smLineH } = fontOf(theme);
  const rpc = useRpc(qaControlRpc);
  // R185 phase 2: memory-only bottom-bar image picker (web paste/drop listeners unmount with this screen).
  const qaImages = useQaImages();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  // R174 r3 regression #2: uncovered legacy pending choice cards share the unified curated stream + bottom send.
  const legacyChoicesRpc = useRpc(choicesRpc);
  const legacyChoicesRpcRef = useRef(legacyChoicesRpc);
  legacyChoicesRpcRef.current = legacyChoicesRpc;
  // R174 r4 #3: uncovered unread legacy qa-answers share the same curated stream + explicit consumption.
  const legacyAnswersRpc = useRpc(qaAnswersRpc);
  const legacyAnswersRpcRef = useRef(legacyAnswersRpc);
  legacyAnswersRpcRef.current = legacyAnswersRpc;

  const metadata = useAgent(resolvedAgentId, (agent: any) => agent?.metadata) as Record<string, unknown> | undefined;
  const annotationWorkspaceId = useAgent(resolvedAgentId, (agent: any) => agent?.workspaceId) as string | undefined;
  const annotationScope = useMemo<Scope | null>(() => (
    runtime && resolvedAgentId && annotationWorkspaceId
      ? { serverId: hostId, agentId: resolvedAgentId, workspaceId: annotationWorkspaceId }
      : null
  ), [runtime, resolvedAgentId, annotationWorkspaceId, hostId]);
  const annotationSession: AnnotationSession | null = runtime && annotationScope ? runtime.registry.get(annotationScope) : null;
  const annotationRevision = useSyncExternalStore(
    annotationSession ? annotationSession.subscribe : NO_ANNOTATION_SUBSCRIBE,
    annotationSession ? () => annotationSession.revision : NO_ANNOTATION_SNAPSHOT,
    annotationSession ? () => annotationSession.revision : NO_ANNOTATION_SNAPSHOT,
  );
  void annotationRevision;
  const annotationCleanupSkipsRef = useRef<SkippedAnnotationCleanup[]>([]);
  useEffect(() => {
    if (!annotationSession) return undefined;
    const release = annotationSession.retain();
    void annotationSession.load().catch(() => { /* surfaced through session.error */ });
    return release;
  }, [annotationSession]);
  const openAnnotationEditor = useCallback((anchor: Anchor, note?: Annotation) => {
    if (!runtime || !annotationScope) return;
    runtime.editor.openEditor(annotationScope, anchor, note, QA_ANNOTATION_OWNER);
  }, [runtime, annotationScope]);

  const rawQa = metadata?.[QA_TOPICS_METADATA_KEY];
  const rawQaState = metadata?.[QA_STATE_METADATA_KEY];
  const rawLegacyQaOutbox = metadata?.[QA_OUTBOX_METADATA_KEY];
  const qaProjection = useMemo(() => (
    rawQa === undefined || rawQa === null
      ? null
      : parseQaStoredProjection(rawQa, rawQaState, resolvedAgentId, rawLegacyQaOutbox)
  ), [rawQa, rawQaState, rawLegacyQaOutbox, resolvedAgentId]);
  // Public doc + private state hydrate the plugin's working view; old dirty public docs are tolerated read-only
  // until the server self-heal write removes their extras.
  const rawQaDoc = qaProjection?.qa ?? null;
  const qaOutbox = qaProjection?.state.outbox ?? null;
  const rawChoicesDoc = useMemo<ChoicesDoc | null>(() => {
    const raw = metadata?.[CHOICES_METADATA_KEY];
    if (raw === undefined || raw === null) return null;
    const parsed = choicesDocSchema.safeParse(raw);
    return parsed.success && parsed.data.agentId === resolvedAgentId ? parsed.data : null;
  }, [metadata, resolvedAgentId]);

  const [tickNow, setTickNow] = useState(() => Date.now());
  // R195 seq57：复用 v0.8.5 qa-focus-flow 的 docRevision 只进不退保护 + 本窗口单卡终态锁，
  // 任何已完成/已撤回卡片收到更旧快照重放时绝不变回待确认、绝不允许再次提交。
  const snapshotGuardRef = useRef<MonotonicQaSnapshotState | null>(null);
  if (snapshotGuardRef.current === null) {
    snapshotGuardRef.current = createMonotonicQaSnapshotState(resolvedAgentId);
  }
  const { qaDoc, choicesDoc } = useMemo(
    () => applyMonotonicQaSnapshot(snapshotGuardRef.current!, resolvedAgentId, rawQaDoc, rawChoicesDoc, tickNow),
    [resolvedAgentId, rawQaDoc, rawChoicesDoc, tickNow],
  );
  useEffect(() => {
    setTickNow(Date.now());
    const earliest = qaDoc?.review.earliestExpiresAt ?? null;
    if (earliest === null) return undefined;
    const delay = earliest - Date.now();
    if (delay <= 0) return undefined;
    const timer = setTimeout(() => setTickNow(Date.now()), Math.min(delay + 10, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [qaDoc?.review.earliestExpiresAt, qaDoc?.updatedAt]);

  const legacyActive = useMemo(() => {
    if (!qaDoc || qaDoc.archivedAt !== null) return [] as Array<LegacyChoiceInboxEntry | LegacyAnswerInboxEntry>;
    return deriveLegacyQaEntries(metadata, resolvedAgentId, qaDoc, tickNow);
  }, [metadata, resolvedAgentId, qaDoc, tickNow]);
  const legacyActiveChoices = legacyActive.filter((entry): entry is LegacyChoiceInboxEntry => entry.kind === "legacy_choice");
  const legacyActiveAnswers = legacyActive.filter((entry): entry is LegacyAnswerInboxEntry => entry.kind === "legacy_answer");
  const legacySnapshotRef = useRef<Map<string, StoredChoiceCard>>(new Map());
  const [legacyRetainedIds, setLegacyRetainedIds] = useState<string[]>(() => {
    const ids: string[] = [];
    for (const entry of legacyActiveChoices) {
      if (!legacySnapshotRef.current.has(entry.cardId)) { legacySnapshotRef.current.set(entry.cardId, entry.card); ids.push(entry.cardId); }
    }
    return ids;
  });
  const legacyAnswerSnapshotRef = useRef<Map<string, LegacyAnswerInboxEntry>>(new Map());
  const [legacyAnswerRetainedIds, setLegacyAnswerRetainedIds] = useState<string[]>(() => {
    const ids: string[] = [];
    for (const entry of legacyActiveAnswers) {
      if (!legacyAnswerSnapshotRef.current.has(entry.answerId)) { legacyAnswerSnapshotRef.current.set(entry.answerId, entry); ids.push(entry.answerId); }
    }
    return ids;
  });
  useEffect(() => {
    if (!qaDoc || qaDoc.archivedAt !== null) return;
    let addedCards = false;
    let addedAnswers = false;
    for (const entry of legacyActive) {
      if (entry.kind === "legacy_choice") {
        if (legacySnapshotRef.current.has(entry.cardId)) continue;
        legacySnapshotRef.current.set(entry.cardId, entry.card);
        addedCards = true;
      } else {
        if (legacyAnswerSnapshotRef.current.has(entry.answerId)) continue;
        legacyAnswerSnapshotRef.current.set(entry.answerId, entry);
        addedAnswers = true;
      }
    }
    if (addedCards) setLegacyRetainedIds([...legacySnapshotRef.current.keys()]);
    if (addedAnswers) setLegacyAnswerRetainedIds([...legacyAnswerSnapshotRef.current.keys()]);
  }, [legacyActive, qaDoc]);
  const legacyVisibleCards = legacyRetainedIds
    .map(id => choicesDoc?.cards[id] ?? legacySnapshotRef.current.get(id))
    .filter((card): card is StoredChoiceCard => Boolean(card));

  const stream = useMemo(() => projectQaCuratedStream(qaDoc), [qaDoc]);
  const initialSnapshotRef = useRef<{ knownRevisions: Map<string, number> } | null>(null);
  const retainedSetRef = useRef<Set<string>>(new Set());
  const [retainedIds, setRetainedIds] = useState<string[]>(() => {
    if (!qaDoc) return [];
    const ids = computeQaFocusEntrySnapshot(qaDoc, choicesDoc, Date.now());
    initialSnapshotRef.current = { knownRevisions: new Map(projectQaCuratedStream(qaDoc).map(e => [e.topicId, e.topic.revision])) };
    retainedSetRef.current = new Set(ids);
    return ids;
  });

  // Lock the open snapshot once metadata is available, then append only genuinely new/updated arrivals for this visit.
  useEffect(() => {
    if (!qaDoc) return;
    if (initialSnapshotRef.current === null) {
      const ids = computeQaFocusEntrySnapshot(qaDoc, choicesDoc, tickNow);
      initialSnapshotRef.current = { knownRevisions: new Map(projectQaCuratedStream(qaDoc).map(e => [e.topicId, e.topic.revision])) };
      retainedSetRef.current = new Set(ids);
      setRetainedIds(ids);
      return;
    }
    const known = initialSnapshotRef.current.knownRevisions;
    const additions: string[] = [];
    for (const entry of projectQaCuratedStream(qaDoc)) {
      if (retainedSetRef.current.has(entry.topicId)) continue;
      if (!qaEntryIncomplete(entry.topic, qaDoc, choicesDoc, tickNow)) continue;
      const openRevision = known.get(entry.topicId);
      if (openRevision === undefined || entry.topic.revision !== openRevision) additions.push(entry.topicId);
    }
    if (additions.length > 0) {
      for (const id of additions) retainedSetRef.current.add(id);
      setRetainedIds([...retainedSetRef.current]);
    }
  }, [qaDoc, choicesDoc, tickNow]);

  const visibleEntries = useMemo(() => stream.filter(entry => retainedSetRef.current.has(entry.topicId)), [stream, retainedIds]);
  const hasFocusContent = visibleEntries.length > 0 || legacyVisibleCards.length > 0 || legacyAnswerRetainedIds.length > 0;

  useEffect(() => {
    if (!hasFocusContent || !runtime || !annotationSession || !annotationScope) return undefined;
    const releaseHost = runtime.editor.activateHost(QA_ANNOTATION_OWNER);
    return () => {
      releaseHost();
      if (runtime.editor.getEditing()?.owner === QA_ANNOTATION_OWNER) runtime.editor.closeEditor();
    };
  }, [hasFocusContent, runtime, annotationSession, annotationScope]);

  useEffect(() => {
    if (Platform.OS !== "web" || !runtime || !annotationScope) return;
    const el = webPaneRef.current as any;
    try {
      const serialized = JSON.stringify(annotationScope);
      if (el?.dataset) { el.dataset.caScope = serialized; el.dataset.caOwner = runtime.instanceId; }
      else if (typeof el?.setAttribute === "function") { el.setAttribute("data-ca-scope", serialized); el.setAttribute("data-ca-owner", runtime.instanceId); }
    } catch { /* non-DOM test doubles keep declarative markers only */ }
  }, [runtime, annotationScope]);

  /* ----------------------------- optimistic in-session completion ----------------------------- */
  const [optimisticCards, setOptimisticCards] = useState<Record<string, {
    action: string; selectedIds: string[]; note?: string; submittedAt: number;
    /** v0.8.12 规则 A：未触碰卡随本次 send 被服务端收口为 superseded/answered_in_chat 的本地乐观终态（绝无提交）。 */
    superseded?: boolean;
    /** F-04：写入乐观 superseded 时的权威 ChoicesDoc.updatedAt 基线；后续权威回翻撤销该乐观覆盖。 */
    supersededBaselineUpdatedAt?: number;
    /** R184: only the legacy synchronous success path may mask a stale broadcast failure. Queued failures must show real send_failed. */
    allowOverrideFailed?: boolean;
  }>>({});
  const [optimisticRead, setOptimisticRead] = useState<Record<string, OptimisticReadMarker>>({});
  // R195 seq56：页面未关时同话题收到新助手回合（revision/turnCount/lastAssistantTurnId 前进且 unread=true）
  // 立即清理过期乐观已读，无需退出重开。
  useEffect(() => {
    if (!qaDoc) return;
    setOptimisticRead(prev => {
      let changed = false;
      let next: Record<string, OptimisticReadMarker> | null = null;
      for (const [id, marker] of Object.entries(prev)) {
        if (marker.kind === "v3") {
          const currentTopic = qaDoc.topics[id];
          if (currentTopic && !isTopicOptimisticallyRead(currentTopic, marker)) {
            if (!next) next = { ...prev };
            delete next[id];
            changed = true;
          }
        }
      }
      return changed && next ? next : prev;
    });
  }, [qaDoc]);
  // F-04：乐观 superseded 只是短暂等待权威帧的投影，绝不能覆盖服务端真实状态。
  //  - 权威 ChoicesDoc 已显示该卡为规则 A 终态：删除本地覆盖，直接由权威文档呈现；
  //  - 权威文档已更新（updatedAt 前进）但该卡不再是终态（典型：后台确定性失败回翻为 awaiting/send_failed）：
  //    立即删除乐观覆盖，让恢复的原始卡重新可见、可交互、可重试。
  useEffect(() => {
    if (!choicesDoc) return;
    setOptimisticCards(prev => {
      let changed = false;
      let next: typeof prev | null = null;
      for (const [cardId, optimistic] of Object.entries(prev)) {
        if (!optimistic.superseded) continue;
        const card = choicesDoc.cards[cardId];
        const authoritativeTerminal = Boolean(card && !card.submission
          && (card.resolved?.reason === "superseded" || card.resolved?.reason === "answered_in_chat"));
        const baseline = optimistic.supersededBaselineUpdatedAt ?? Number.POSITIVE_INFINITY;
        const rolledBackOrSupersededByAuthority = choicesDoc.updatedAt > baseline && !authoritativeTerminal;
        if (!authoritativeTerminal && !rolledBackOrSupersededByAuthority) continue;
        if (!next) next = { ...prev };
        delete next[cardId];
        changed = true;
      }
      return changed && next ? next : prev;
    });
  }, [choicesDoc]);
  const optimisticAppliesTo = useCallback((card: StoredChoiceCard): boolean => {
    const optimistic = optimisticCards[card.cardId];
    if (!optimistic) return false;
    if (optimistic.superseded) {
      if (card.submission !== null && card.submission !== undefined) return false;
      if (card.resolved !== null && card.resolved !== undefined) return false;
      // 权威 choices 已前进但仍非终态 → 这是失败回翻/其他权威结果，乐观覆盖立即失效（不等待 effect 清理）。
      if (choicesDoc && choicesDoc.updatedAt > (optimistic.supersededBaselineUpdatedAt ?? Number.POSITIVE_INFINITY)) return false;
      return true;
    }
    if (!card.submission) return true;
    // A background-delivery rollback (send_failed) is authoritative: never mask it with an earlier optimistic tick.
    return card.submission.sendFailed === true && optimistic.allowOverrideFailed === true;
  }, [optimisticCards, choicesDoc]);
  const effectiveCardView = useCallback((card: StoredChoiceCard): ChoiceCardView => {
    const optimistic = optimisticCards[card.cardId];
    if (optimistic?.superseded && optimisticAppliesTo(card)) {
      return deriveChoiceCardView({ ...card, resolved: { at: optimistic.submittedAt, reason: "superseded" } }, tickNow, false);
    }
    if (optimistic && optimisticAppliesTo(card)) {
      const projection: StoredChoiceCard = {
        ...card,
        submission: {
          action: optimistic.action, selectedIds: [...optimistic.selectedIds],
          ...(optimistic.note ? { note: optimistic.note } : {}),
          messageId: "optimistic-batch", submittedAt: optimistic.submittedAt, delivery: "sent", sendFailed: false,
        },
      };
      return deriveChoiceCardView(projection, tickNow, false);
    }
    return deriveChoiceCardView(card, tickNow, false);
  }, [optimisticCards, optimisticAppliesTo, tickNow]);

  const pendingCardsFor = useCallback((topic: QaTopic): StoredChoiceCard[] => {
    if (!topic.awaiting || !choicesDoc) return [];
    const out: StoredChoiceCard[] = [];
    for (const id of topic.awaiting.cardIds) {
      const card = choicesDoc.cards[id];
      if (!card) continue;
      if (optimisticAppliesTo(card)) continue;
      if (!(card.expiresAt > tickNow)) continue;
      const state = deriveChoiceCardView(card, tickNow, false).state;
      if (state === "awaiting" || state === "send_failed") out.push(card);
    }
    return out;
  }, [choicesDoc, optimisticAppliesTo, tickNow]);

  /** F-REV-R191-R2-02：含带图直发待确认（sending/delivery:"pending"）的活跃未完成卡，用于隐藏「✓ 已读」与防误退主聊。 */
  const activeUnfinishedCardsFor = useCallback((topic: QaTopic): StoredChoiceCard[] => {
    if (!topic.awaiting || !choicesDoc) return [];
    const out: StoredChoiceCard[] = [];
    for (const id of topic.awaiting.cardIds) {
      const card = choicesDoc.cards[id];
      if (!card) continue;
      if (optimisticAppliesTo(card)) continue;
      if (!(card.expiresAt > tickNow)) continue;
      const state = deriveChoiceCardView(card, tickNow, false).state;
      if (state === "awaiting" || state === "send_failed" || state === "sending") out.push(card);
    }
    return out;
  }, [choicesDoc, optimisticAppliesTo, tickNow]);

  // Cards ever seen pending on a retained entry stay rendered in place after server completion (已提交 summary).
  const entryCardsRef = useRef<Map<string, string[]>>(new Map());
  const cardsForEntry = (entry: QaCuratedEntry): StoredChoiceCard[] => {
    const cards = choicesDoc?.cards;
    if (!cards) return [];
    let list = entryCardsRef.current.get(entry.topicId);
    if (!list) { list = []; entryCardsRef.current.set(entry.topicId, list); }
    for (const id of entry.topic.awaiting?.cardIds ?? []) {
      if (cards[id] && !list.includes(id)) list.push(id);
    }
    return list.map(id => cards[id]).filter(Boolean) as StoredChoiceCard[];
  };

  /* ----------------------------- per-entry rounds loading ----------------------------- */
  const [roundsByTopic, setRoundsByTopic] = useState<Record<string, RoundsState>>({});
  const roundsRef = useRef(roundsByTopic);
  roundsRef.current = roundsByTopic;
  const roundSeqRef = useRef<Record<string, number>>({});
  const fetchTopicRounds = useCallback((topic: QaTopic, preserve: boolean) => {
    const topicId = topic.topicId;
    const seq = (roundSeqRef.current[topicId] ?? 0) + 1;
    roundSeqRef.current[topicId] = seq;
    setRoundsByTopic(prev => {
      const cur = prev[topicId];
      if (cur && preserve) return { ...prev, [topicId]: { ...cur, revision: topic.revision, error: null, loadState: "ready" } };
      return { ...prev, [topicId]: { rounds: [], nextCursor: null, loadState: "loading", error: null, contextComplete: cur?.contextComplete ?? true, revision: topic.revision } };
    });
    (async () => {
      try {
        const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId });
        if (seq !== roundSeqRef.current[topicId]) return;
        if (!res || res.ok !== true) {
          setRoundsByTopic(prev => {
            const cur = prev[topicId];
            if (!cur) return prev;
            return { ...prev, [topicId]: { ...cur, loadState: "error", error: typeof res?.error === "string" ? res.error : "原文加载失败" } };
          });
          return;
        }
        setRoundsByTopic(prev => {
          const cur = prev[topicId];
          if (!cur || cur.revision !== topic.revision) return prev;
          const incoming = filterQaRoundsAfterConsumption(topic, Array.isArray(res.rounds) ? res.rounds as QaRenderedRound[] : []);
          // R184 in-session retention: once rounds are visible during this visit they stay mounted in place even
          // after the server watermark advances on partial submit; only freshly opened snapshots drop old rounds.
          const keepExisting = preserve && cur.rounds.length > 0;
          let rounds: QaRenderedRound[];
          if (keepExisting) {
            const seen = new Set(cur.rounds.map(round => round.turnId));
            rounds = [...cur.rounds, ...incoming.filter(round => !seen.has(round.turnId))];
          } else {
            rounds = incoming;
          }
          return {
            ...prev,
            [topicId]: {
              rounds,
              nextCursor: typeof res.nextCursor === "string" ? res.nextCursor : null,
              loadState: "ready", error: null, contextComplete: res.contextComplete !== false, revision: topic.revision,
            },
          };
        });
      } catch (error) {
        if (seq !== roundSeqRef.current[topicId]) return;
        setRoundsByTopic(prev => {
          const cur = prev[topicId];
          if (!cur) return prev;
          return { ...prev, [topicId]: { ...cur, loadState: "error", error: formatDisplayError(error) } };
        });
      }
    })();
  }, [resolvedAgentId]);

  useEffect(() => {
    if (!hasFocusContent) return;
    for (const entry of visibleEntries) {
      const topic = entry.topic;
      const cur = roundsRef.current[topic.topicId];
      if (cur && cur.revision === topic.revision) continue;
      fetchTopicRounds(topic, Boolean(cur));
    }
  }, [visibleEntries, hasFocusContent, fetchTopicRounds]);

  const loadMoreTopic = useCallback(async (topic: QaTopic) => {
    const topicId = topic.topicId;
    const cur = roundsRef.current[topicId];
    if (!cur || !cur.nextCursor || cur.loadState === "loading") return;
    const seq = roundSeqRef.current[topicId] ?? 0;
    setRoundsByTopic(prev => {
      const current = prev[topicId];
      if (!current) return prev;
      return { ...prev, [topicId]: { ...current, loadState: "loading", error: null } };
    });
    try {
      const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId, cursor: cur.nextCursor });
      if (seq !== (roundSeqRef.current[topicId] ?? 0)) return;
      if (!res || res.ok !== true) {
        setRoundsByTopic(prev => ({ ...prev, [topicId]: { ...prev[topicId]!, loadState: "error", error: typeof res?.error === "string" ? res.error : "原文加载失败" } }));
        return;
      }
      setRoundsByTopic(prev => {
        const current = prev[topicId];
        if (!current) return prev;
        const seen = new Set(current.rounds.map(r => r.turnId));
        const incoming = filterQaRoundsAfterConsumption(topic, Array.isArray(res.rounds) ? res.rounds as QaRenderedRound[] : []);
        const appended = incoming.filter(r => !seen.has(r.turnId));
        return {
          ...prev,
          [topicId]: {
            ...current, rounds: [...current.rounds, ...appended],
            nextCursor: typeof res.nextCursor === "string" ? res.nextCursor : null,
            contextComplete: res.contextComplete !== false, loadState: "ready", error: null,
          },
        };
      });
    } catch (error) {
      if (seq !== (roundSeqRef.current[topicId] ?? 0)) return;
      setRoundsByTopic(prev => ({ ...prev, [topicId]: { ...prev[topicId]!, loadState: "error", error: formatDisplayError(error) } }));
    }
  }, [resolvedAgentId]);

  /* ----------------------------- scroll + draft aggregation ----------------------------- */
  const scrollRef = useRef<any>(null);
  const scrollOffsetRef = useRef(0);
  const scrollViewportHeightRef = useRef(0);
  const scrollContentHeightRef = useRef(0);
  const cardLayoutsRef = useRef<Record<string, { y: number; height: number; topicId: string }>>({});
  // R210: real DOM nodes for each card wrapper. Web uses live geometry (not cached onLayout y,
  // which react-native-web does not refresh when siblings above grow but this card's box is unchanged).
  const cardDomRefsRef = useRef<Record<string, any>>({});
  const entryOffsetsRef = useRef<Record<string, { y: number; height: number }>>({});
  const autoPositionReleasedRef = useRef(false);
  const autoPositionedRef = useRef(false);
  const submitStartedRef = useRef(false);
  // R192: 精确跟踪当前聚焦的输入目标：底栏追问 "followup" 或聊天记录中的具体卡片。ref 供 rAF/布局回调同步读取；
  // state 仅用于聚焦切换时更新 ScrollView contentContainerStyle 的底部可滚动余量。
  const focusedInputRef = useRef<QaFocusedInputTarget | null>(null);
  const [focusedInputState, setFocusedInputState] = useState<QaFocusedInputTarget | null>(null);
  const followInputContentHeightRef = useRef(0);
  const userDraggingScrollRef = useRef(false);
  const userBrowsingScrollRef = useRef(false);
  const inputScrollHandleRef = useRef<{ kind: "raf" | "timeout"; id: any } | null>(null);
  const relaxAutoPosition = useCallback(() => {
    autoPositionReleasedRef.current = true;
    autoPositionedRef.current = true;
  }, []);
  const markUserManualDragStart = useCallback(() => {
    relaxAutoPosition();
    userDraggingScrollRef.current = true;
    userBrowsingScrollRef.current = true;
  }, [relaxAutoPosition]);
  const markUserManualDragEnd = useCallback(() => {
    userDraggingScrollRef.current = false;
  }, []);
  const markUserManualWheel = useCallback(() => {
    relaxAutoPosition();
    userBrowsingScrollRef.current = true;
  }, [relaxAutoPosition]);

  const [cardDrafts, setCardDrafts] = useState<Record<string, QaFocusCardDraftState>>({});
  const handleDraftChange = useCallback((next: QaFocusCardDraftState) => {
    setCardDrafts(prev => {
      const cur = prev[next.cardId];
      if (cur && sameDraftState(cur, next)) return prev;
      return { ...prev, [next.cardId]: next };
    });
  }, []);

  const legacyPendingCards = legacyVisibleCards.filter(card => {
    if (optimisticAppliesTo(card)) return false;
    const state = effectiveCardView(card).state;
    return state === "awaiting" || state === "send_failed";
  });
  const legacyActiveUnfinishedCards = legacyVisibleCards.filter(card => {
    if (optimisticAppliesTo(card)) return false;
    const state = effectiveCardView(card).state;
    return state === "awaiting" || state === "send_failed" || state === "sending";
  });
  const allVisiblePending = [...visibleEntries.flatMap(entry => pendingCardsFor(entry.topic)), ...legacyPendingCards];
  const allActiveUnfinished = [...visibleEntries.flatMap(entry => activeUnfinishedCardsFor(entry.topic)), ...legacyActiveUnfinishedCards];
  const hasPending = allActiveUnfinished.length > 0;
  const filledPending = allVisiblePending.filter(card => cardDrafts[card.cardId]?.filled === true);
  // R174 r4 #3: retained legacy answers stay in the visit snapshot; consumption is optimistic + authoritative.
  // qa-answers mark_read removes the item, so a missing current item also means consumed. The namespaced
  // optimistic key prevents qa-1 answer IDs from colliding with qa-1 v3 topic IDs.
  const legacyAnswersNow = legacyAnswerItemsOf(metadata, resolvedAgentId);
  const legacyVisibleAnswerEntries = legacyAnswerRetainedIds
    .map(answerId => {
      const entry = legacyAnswerSnapshotRef.current.get(answerId);
      if (!entry) return null;
      const current = legacyAnswersNow.find(item => item.answerId === answerId);
      const optimistic = isLegacyAnswerOptimisticallyRead(current, optimisticRead[legacyAnswerTopicId(answerId)]);
      const consumed = optimistic || !current || current.read === true;
      return { key: legacyAnswerTopicId(answerId), entry, answer: current ?? entry.answer, consumed };
    })
    .filter((item): item is { key: string; entry: LegacyAnswerInboxEntry; answer: LegacyAnswerInboxEntry["answer"]; consumed: boolean } => item !== null);
  const unreadLegacyAnswers = legacyVisibleAnswerEntries.filter(item => !item.consumed).map(item => item.answer);
  const unreadPureTopics = visibleEntries
    .filter(entry => activeUnfinishedCardsFor(entry.topic).length === 0 && entry.topic.unreadAssistant && !isTopicOptimisticallyRead(entry.topic, optimisticRead[entry.topicId]))
    .map(entry => entry.topic);
  const annotationDrafts: Annotation[] = annotationSession && annotationScope ? annotationSession.store.drafts(annotationScope) : [];
  const annotationError = annotationSession?.error ?? "";

  const maybeAutoPosition = useCallback((animated = false) => {
    if (autoPositionReleasedRef.current || autoPositionedRef.current || submitStartedRef.current) return;
    const scroll = scrollRef.current;
    if (!scroll) return;
    try {
      const firstPending = allVisiblePending[0];
      // R210: on the Web DOM prefer live geometry for one-shot auto-positioning. Fall back to
      // onLayout caches on native/structural hosts or before real layout boxes exist.
      const firstDom = firstPending ? cardDomRefsRef.current[firstPending.cardId] : null;
      // RNW ref may be an imperative wrapper; resolve its underlying DOM node (or nearest
      // scrollable ancestor of the card) before reading live geometry.
      const domScroll = resolveDomScrollElement(scroll, firstDom);
      if (isDomScrollNode(firstDom) && domScroll) {
        const cardRect = firstDom.getBoundingClientRect();
        const scrollRect = domScroll.getBoundingClientRect();
        const liveTop = cardRect.top - scrollRect.top + domScroll.scrollTop;
        if (cardRect.height > 0 && scrollRect.height > 0 && Number.isFinite(liveTop)) {
          scrollToY(scroll, domScroll, Math.max(0, liveTop - QA_SCROLL_CARD_TOP_GAP), animated);
          autoPositionedRef.current = true;
          return;
        }
      }
      const firstLayout = firstPending ? cardLayoutsRef.current[firstPending.cardId] : undefined;
      const y = firstLayout ? firstLayout.y + (entryOffsetsRef.current[firstLayout.topicId]?.y ?? 0) : undefined;
      if (firstPending && y !== undefined && Number.isFinite(y) && typeof scroll.scrollTo === "function") {
        scroll.scrollTo({ x: 0, y: Math.max(0, y - 12), animated });
        autoPositionedRef.current = true;
        return;
      }
      if (!firstPending && visibleEntries.length > 0 && visibleEntries.every(entry => {
        const st = roundsRef.current[entry.topicId];
        return st && st.loadState === "ready" && st.nextCursor === null;
      }) && typeof scroll.scrollToEnd === "function") {
        scroll.scrollToEnd({ animated });
        autoPositionedRef.current = true;
      }
    } catch { /* structural host without imperative scroll */ }
  }, [allVisiblePending, visibleEntries]);

  const cancelPendingInputScroll = useCallback(() => {
    const pending = inputScrollHandleRef.current;
    if (!pending) return;
    const g = globalThis as any;
    try {
      if (pending.kind === "raf" && typeof g.cancelAnimationFrame === "function") g.cancelAnimationFrame(pending.id);
      else clearTimeout(pending.id);
    } catch { /* ignore */ }
    inputScrollHandleRef.current = null;
  }, []);
  const scrollFocusedInputIntoView = useCallback((animated = true) => {
    cancelPendingInputScroll();
    const g = globalThis as any;
    const run = () => {
      inputScrollHandleRef.current = null;
      const target = focusedInputRef.current;
      if (target === null) return;
      const scroll = scrollRef.current;
      if (!scroll) return;
      try {
        const targetCardEl = target === "followup" ? null : cardDomRefsRef.current[target.cardId];
        const hintDoc = targetCardEl?.ownerDocument ?? scroll?.ownerDocument ?? (g as any).document;
        // R210 follow-up: resolve the real DOM element behind a react-native-web imperative
        // ScrollView handle. Fall back to nearest scrollable ancestor from the card when even
        // getScrollableNode/getNativeScrollRef are absent.
        // R3-S-01: for a card target only the outer card DOM may be an ancestor hint. Never use
        // activeElement: a text-mode textarea can live inside the card's INNER ScrollView, and
        // resolving that small inner scroller would corrupt outer-page geometry. If the outer
        // card ref is unavailable and the handle has no DOM getter, fall through to no-DOM logic.
        const domScroll = target === "followup"
          ? resolveDomScrollElement(scroll, hintDoc?.activeElement)
          : resolveDomScrollElement(scroll, targetCardEl);
        // S-01：优先读取滚动容器实时测量的 clientHeight/scrollHeight（避免 rAF 早于 ResizeObserver/onLayout
        // 触发时沿用键盘弹起前旧高度而少滚一个键盘高度），无 DOM 测量值时回退 onLayout 缓存。
        const liveClientH = Number(domScroll?.clientHeight);
        const liveScrollH = Number(domScroll?.scrollHeight);
        if (Number.isFinite(liveClientH) && liveClientH > 0) scrollViewportHeightRef.current = liveClientH;
        if (Number.isFinite(liveScrollH) && liveScrollH > 0) scrollContentHeightRef.current = liveScrollH;
        const viewportHeight = scrollViewportHeightRef.current;
        const contentHeight = scrollContentHeightRef.current;
        if (target === "followup") {
          // 底栏追问：聊天列表滚到底部，让最新内容紧贴随键盘上移的输入栏上方。
          if (viewportHeight > 0 && contentHeight > viewportHeight && typeof scroll.scrollTo === "function") {
            scroll.scrollTo({ x: 0, y: Math.max(0, contentHeight - viewportHeight), animated });
          } else {
            scroll.scrollToEnd?.({ animated });
          }
          return;
        }
        const card = cardLayoutsRef.current[target.cardId];
        const entry = entryOffsetsRef.current[target.topicId];
        // R210: on a real DOM scroll container, always measure the actually focused input with
        // live rects + live scrollTop. Never use stale entry.y+card.y, and never pull the viewport
        // back to the card title when the focused bottom input is already safely visible.
        if (domScroll) {
          const cardEl = targetCardEl;
          const doc = domScroll.ownerDocument ?? hintDoc;
          const activeEl = doc?.activeElement;
          const isTextControl = (el: any) => !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable === true);
          let targetEl: any = null;
          if (activeEl && isTextControl(activeEl) && typeof domScroll.contains === "function" && domScroll.contains(activeEl)
            && (!cardEl || typeof cardEl.contains !== "function" || cardEl.contains(activeEl))) targetEl = activeEl;
          if (!targetEl && cardEl && typeof cardEl.getBoundingClientRect === "function") {
            // Native/React focus can reach our handler a frame before DOM activeElement updates:
            // fall back to the focused card's own input control, then to the card box itself.
            let controls: any[] = [];
            try { controls = Array.from(cardEl.querySelectorAll?.('textarea,input,[contenteditable="true"]') ?? []); } catch { /* ignore */ }
            targetEl = controls.find(el => el === activeEl) ?? controls.find(el => el.getAttribute?.("aria-label") === "补充说明")
              ?? controls.find(el => el.getAttribute?.("aria-label") === "回答内容") ?? controls[0] ?? cardEl;
          }
          if (targetEl && typeof targetEl.getBoundingClientRect === "function") {
            const scrollRect = domScroll.getBoundingClientRect();
            const targetRect = targetEl.getBoundingClientRect();
            if (scrollRect.height > 0 && targetRect.height > 0) {
              const safeTop = scrollRect.top + QA_SCROLL_CARD_TOP_GAP;
              const safeBottom = scrollRect.bottom - QA_SCROLL_CARD_BOTTOM_GAP;
              // Already fully inside the focused-input safe zone: preserve the user's position exactly.
              if (targetRect.top >= safeTop - 0.5 && targetRect.bottom <= safeBottom + 0.5) return;
              let delta = 0;
              const bottomOverflow = targetRect.bottom - safeBottom;
              const topOverflow = safeTop - targetRect.top;
              if (bottomOverflow > 0.5) {
                // Keyboard/bottom bar covers the input: scroll DOWN only the minimum amount, never
                // so far that the input's top edge leaves the safe viewport above.
                const roomAbove = Math.max(0, targetRect.top - safeTop);
                delta = Math.min(bottomOverflow, roomAbove);
              } else if (topOverflow > 0.5) {
                // The focused input itself is genuinely above the viewport: scroll UP minimally.
                const roomBelow = Math.max(0, safeBottom - targetRect.bottom);
                delta = -Math.min(topOverflow, roomBelow);
              }
              if (Math.abs(delta) <= 0.5) return;
              const currentTop = domScroll.scrollTop;
              const liveMax = typeof domScroll.scrollHeight === "number" && typeof domScroll.clientHeight === "number"
                ? Math.max(0, domScroll.scrollHeight - domScroll.clientHeight) : Number.POSITIVE_INFINITY;
              const desiredY = Math.max(0, Math.min(Number.isFinite(liveMax) ? liveMax : Number.POSITIVE_INFINITY, currentTop + delta));
              if (Math.abs(desiredY - currentTop) <= 0.5) return;
              scrollToY(scroll, domScroll, desiredY, animated);
              scrollOffsetRef.current = desiredY;
              return;
            }
          }
        }
        if (!card || !entry || !(card.height > 0) || !(viewportHeight > 0)) return;
        // 卡片 onLayout 的 y 相对所属 entry；entry 相对 ScrollView content 顶部（entry style 均带 position:"relative"，
        // 保证原生 Yoga 与 react-native-web/测试 DOM 的 offsetParent 语义一致）。绝对卡片矩形才是滚动计算依据。
        const cardTop = entry.y + card.y;
        const cardBottom = cardTop + card.height;
        const maxScroll = contentHeight > 0 ? Math.max(0, contentHeight - viewportHeight) : Number.POSITIVE_INFINITY;
        const minY = Math.max(0, cardBottom - viewportHeight + QA_SCROLL_CARD_BOTTOM_GAP);
        const topLimit = cardTop - QA_SCROLL_CARD_TOP_GAP;
        // R210 no-DOM fallback (native/structural): the focused bottom input zone is the target,
        // not the whole card. A user who scrolled past the title while the bottom input remains
        // visible stays put. Only cover the bottom input area (or recover it when truly above).
        const current = scrollOffsetRef.current;
        const inputZoneHeight = Math.min(card.height, 96);
        const inputBottom = cardBottom;
        const inputTop = Math.max(cardTop, cardBottom - inputZoneHeight);
        const desiredBottomY = Math.max(0, inputBottom - viewportHeight + QA_SCROLL_CARD_BOTTOM_GAP);
        const clampedBottomY = Number.isFinite(maxScroll) ? Math.min(desiredBottomY, maxScroll) : desiredBottomY;
        if (Number.isFinite(current) && current < clampedBottomY - 0.5) {
          scroll.scrollTo?.({ x: 0, y: Math.max(0, clampedBottomY), animated });
          return;
        }
        const inputAboveY = Math.max(0, inputTop - QA_SCROLL_CARD_TOP_GAP);
        if (Number.isFinite(current) && current > inputAboveY + 0.5 && current > clampedBottomY - 0.5) {
          const clampedTopY = Number.isFinite(maxScroll) ? Math.min(inputAboveY, maxScroll) : inputAboveY;
          scroll.scrollTo?.({ x: 0, y: Math.max(0, clampedTopY), animated });
        }
      } catch { /* 旧宿主/结构替身无命令式滚动时保持可输入 */ }
    };
    if (typeof g.requestAnimationFrame === "function") {
      const id = g.requestAnimationFrame(run);
      inputScrollHandleRef.current = { kind: "raf", id };
    } else {
      const id = setTimeout(run, 0);
      inputScrollHandleRef.current = { kind: "timeout", id };
    }
  }, [cancelPendingInputScroll]);
  useEffect(() => () => { cancelPendingInputScroll(); }, [cancelPendingInputScroll]);
  const handleCardInputFocus = useCallback((cardId: string, topicId: string) => {
    userBrowsingScrollRef.current = false;
    const target: QaFocusedInputTarget = { kind: "card", cardId, topicId };
    focusedInputRef.current = target;
    setFocusedInputState(target);
    scrollFocusedInputIntoView(true);
  }, [scrollFocusedInputIntoView]);
  const handleCardInputBlur = useCallback((cardId: string) => {
    const current = focusedInputRef.current;
    if (current !== null && current !== "followup" && current.cardId === cardId) {
      focusedInputRef.current = null;
      setFocusedInputState(null);
      cancelPendingInputScroll();
    }
  }, [cancelPendingInputScroll]);
  const handleFollowupInputFocus = useCallback(() => {
    userBrowsingScrollRef.current = false;
    focusedInputRef.current = "followup";
    setFocusedInputState("followup");
    scrollFocusedInputIntoView(true);
  }, [scrollFocusedInputIntoView]);
  const handleFollowupInputBlur = useCallback(() => {
    if (focusedInputRef.current === "followup") {
      focusedInputRef.current = null;
      setFocusedInputState(null);
      cancelPendingInputScroll();
    }
  }, [cancelPendingInputScroll]);
  // R192：恢复 R174 切到 curated 入口时漏迁的键盘高度监听：0→>0 或增高时重新把当前聚焦输入滚入可视区。
  // 仅当有真实聚焦目标时才触发；键盘收起（→0）与用户手动浏览历史绝不抢滚动。
  const previousKeyboardHeightRef = useRef(0);
  useEffect(() => {
    const previous = previousKeyboardHeightRef.current;
    const current = keyboardInset.keyboardHeight;
    previousKeyboardHeightRef.current = current;
    if (current > 0 && focusedInputRef.current !== null && (previous <= 0 || current > previous + 0.5)) {
      userBrowsingScrollRef.current = false;
      scrollFocusedInputIntoView(true);
    }
  }, [keyboardInset.keyboardHeight, scrollFocusedInputIntoView]);
  // 键盘激活且聚焦的是聊天记录卡片时，给 ScrollView 内容底部留足可滚动余量（至少一个键盘高度），
  // 让靠下的卡片/增高的多行输入框也能继续上移，不被 maxScroll 边界卡住。底栏追问不预留，保持最新内容紧贴底栏。
  const cardKeyboardReserve = focusedInputState !== null && focusedInputState !== "followup" && keyboardInset.keyboardHeight > 0
    ? Math.max(0, Math.ceil(keyboardInset.keyboardHeight))
    : 0;
  const contentBottomPadding = QA_SCROLL_BASE_BOTTOM_PADDING + cardKeyboardReserve;

  /* ----------------------------- explicit bottom send / read ----------------------------- */
  const [followText, setFollowText] = useState("");
  const followTextRef = useRef("");
  // v0.8.15 返工#1 MF-02/03：抽屉外部清空信号，仅 CAS 真正清空原文时递增（用户删到空绝不递增）。
  const [composerResetSeq, setComposerResetSeq] = useState(0);
  // v0.8.15：ref 为正文唯一实时权威（底栏/抽屉 onChangeText 直写）；state 仅用于预览/sendDisabled，
  // 抽屉输入期间按空/非空切换节流刷新（非受控 TextInput 不回绑 value），关闭抽屉时同步预览。
  // 绝不在渲染期把 state 回写 ref（否则节流后的旧 state 会覆盖正在输入的草稿）。
  const [busy, setBusy] = useState<"send" | "read" | null>(null);
  /** 结果待确认的内联提示（非错误色）；非空时发送按钮始终可用于按原快照查询/重试同一 submissionId。 */
  const [pendingNotice, setPendingNotice] = useState<string | null>(null);
  const activeImageSubmissionRef = useRef<ActiveImageSubmission | null>(null);
  const cleanedSubmissionIdsRef = useRef<Set<string>>(new Set());
  const persistedPendingImage = useMemo(
    () => readPersistedPendingImageSummary(metadata, resolvedAgentId),
    [metadata, resolvedAgentId],
  );
  const lateSettledAfterAbandon = useMemo(
    () => readLateSettledAfterAbandonSummary(metadata, resolvedAgentId),
    [metadata, resolvedAgentId],
  );
  const [dismissedLateSentIds, setDismissedLateSentIds] = useState<string[]>([]);
  const activeLateSettledNotice = lateSettledAfterAbandon && !dismissedLateSentIds.includes(lateSettledAfterAbandon.submissionId)
    ? lateSettledAfterAbandon
    : null;
  // F-04 + 缺口 2：若客户端冷重启/重开丢失本地冻结快照但服务端持久账本存在 pending 记录，
  // 明确告知原图未留存，仅提供「查询状态」与「放弃待确认」，绝不诱导无效重试。
  const recoveredPendingImage = busy === "send" ? null : persistedPendingImage;
  const effectivePendingNotice = pendingNotice ?? (
    recoveredPendingImage
      ? "结果待确认：页面已重开，原图未留存。可点击「查询状态」核实宿主是否已收到，或点击「放弃待确认」后继续发送新消息。"
      : null
  );
  const pendingSubmissionIdForActions = activeImageSubmissionRef.current?.status === "unknown"
    ? activeImageSubmissionRef.current.frozen.submissionId
    : (recoveredPendingImage?.submissionId ?? null);
  const [reconcilingPending, setReconcilingPending] = useState<"check" | "abandon" | null>(null);
  const followInputRef = useRef<any>(null);
  const followAutosize = useMultilineInputAutosize({
    value: followText, platform: Platform?.OS, compact, lineHeight: lineH,
    minHeight: compact ? 44 : 40, paddingVertical: compact ? 9 : 7, borderWidth: 0, maxHeightPx: 120,
    alwaysScrollableFallback: true, alwaysScrollEnabled: true, externalRef: followInputRef,
  });
  // R192：底栏追问框多行增高（onContentSizeChange）时，若当前聚焦的正是它，需要再次滚到底部保持最新内容紧贴输入栏。
  const handleFollowupInputContentSizeChange = useCallback((first: any, second?: number) => {
    let nextHeight: number;
    if (typeof first === "number") {
      nextHeight = Number(second);
    } else {
      const native = first?.nativeEvent ?? first;
      nextHeight = Number(native?.contentSize?.height ?? native?.height ?? first?.height);
    }
    followAutosize.onContentSizeChange(first, second);
    const previousHeight = followInputContentHeightRef.current;
    if (Number.isFinite(nextHeight) && nextHeight > 0) {
      followInputContentHeightRef.current = nextHeight;
      if (previousHeight > 0 && nextHeight > previousHeight + 0.5 && focusedInputRef.current === "followup") {
        scrollFocusedInputIntoView(true);
      }
    }
  }, [followAutosize, scrollFocusedInputIntoView]);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  const hasComposerPayloadNow = annotationDrafts.length > 0 || followText.trim().length > 0 || qaImages.items.length > 0;
  // S-REV-R191-R2-03：与 sendBatch 使用完全同一的 selectCardsForBatchSubmit 判定每张卡是否会随当前发送一并提交。
  const willSubmitCardIds = useMemo(
    () => new Set(selectCardsForBatchSubmit(allVisiblePending, cardDrafts, hasComposerPayloadNow).map(card => card.cardId)),
    [allVisiblePending, cardDrafts, hasComposerPayloadNow],
  );
  const sendDisabled = busy !== null || reconcilingPending !== null || (pendingNotice === null && filledPending.length === 0 && !hasComposerPayloadNow);
  const sendDisabledReason = deriveQaSendDisabledReason({
    sendDisabled,
    busy,
    pendingCards: allVisiblePending,
    filledPendingCount: filledPending.length,
    hasText: followText.trim().length > 0,
    hasImages: qaImages.items.length > 0,
    hasAnnotations: annotationDrafts.length > 0,
  });
  const readDisabled = busy !== null || (unreadPureTopics.length === 0 && unreadLegacyAnswers.length === 0);

  /* --------------------- R184 terminal background failure input recovery --------------------- */
  const restoredFailureJobsRef = useRef<Set<string>>(new Set());
  const restoringFailureAnnotationsRef = useRef<Set<string>>(new Set());
  // Cards: first-phase clearing removed the local draft; a durable send_failed submission is the retry source of truth.
  // Restore ONLY when no same-signature draft exists, so a user who already re-edited is never overwritten.
  useEffect(() => {
    if (!choicesDoc) return;
    for (const card of Object.values(choicesDoc.cards)) {
      const submission = card.submission;
      if (!submission || submission.sendFailed !== true || submission.delivery !== "failed") continue;
      const mode = card.mode ?? "multi";
      const signature = `${mode}\u0001${card.title}\u0001${card.items.map(item => item.id).join(",")}\u0001${card.actions.map(action => action.id).join(",")}`;
      const key = choiceDraftKey(hostId, resolvedAgentId, card.cardId);
      const existing = getChoiceDraft(key);
      if (existing && existing.signature === signature) continue;
      const action = card.actions.find(candidate => candidate.id === submission.action);
      const selectedSecondaryActionId = action && action.kind === "secondary" && !isLocalDeferPlaceholder(action) ? action.id : null;
      setChoiceDraft(key, {
        selectedIds: mode === "text" ? [] : [...submission.selectedIds],
        text: mode === "text" ? (submission.note ?? "") : "",
        note: mode === "text" ? "" : (submission.note ?? ""),
        selectedSecondaryActionId,
        signature,
        // R184 + R191 F-02：send_failed 回灌的是用户上次显式提交失败的草稿，标记 touched:true 以支持连同回灌底栏正文一键重试。
        touched: true,
      });
    }
  }, [choicesDoc, hostId, resolvedAgentId]);
  // Pure text / annotations: the server-persisted failed outbox job restores the raw composer body, annotation drafts,
  // and clears stale optimistic-read bits for topics whose server unread bit was rolled back by the failure.
  useEffect(() => {
    if (!qaOutbox) return;
    const failed = [...qaOutbox.jobs].reverse().filter(job => job.status === "failed");
    if (failed.length === 0) return;
    let restoredFollowText = false;
    for (const job of failed) {
      const key = `${resolvedAgentId}:${job.jobId}`;
      if (restoredFailureJobsRef.current.has(key)) continue;
      // R203 rework #1: one shared rule set with server canonicalization decides which parts of this failed
      // recovery are already compensated/superseded. includeUnsent:true also hides pieces covered by an in-flight
      // retry/edited resend; unrelated same-topic successes with different content never hide still-uncompensated drafts.
      const recoveryView = resolveQaOutboxRecovery(job, qaOutbox.jobs, { includeUnsent: true });
      const cardSuperseded = job.kind === "cards" && Boolean(choicesDoc) && job.cardIds.some(id => {
        const submission = choicesDoc?.cards[id]?.submission;
        return !submission || submission.messageId !== job.messageId || submission.delivery !== "failed";
      });
      // Older same-key/byte-identical evidence that the host completed the message proves a newer locally-failed
      // retry was already delivered; never rehydrate it as unsent input.
      const compensatedByOlderSent = isQaOutboxFailedCompensatedByOlderSent(job, qaOutbox.jobs);
      // Resolved tombstones / fully compensated failed drafts never rehydrate anything (not even stale optimistic-read rollback).
      if (recoveryView.resolved || cardSuperseded || compensatedByOlderSent) {
        restoredFailureJobsRef.current.add(key);
        continue;
      }
      if (qaDoc) {
        const rolledBackUnread = (job.topicEffects ?? [])
          .filter(effect => effect.previousUnreadAssistant && qaDoc.topics[effect.topicId]?.unreadAssistant === true)
          .map(effect => effect.topicId);
        if (rolledBackUnread.length > 0) {
          setOptimisticRead(prev => {
            let changed = false;
            const next = { ...prev };
            for (const topicId of rolledBackUnread) {
              if (next[topicId]) { delete next[topicId]; changed = true; }
            }
            return changed ? next : prev;
          });
        }
      }
      const recovery = recoveryView.recovery;
      if (!recovery || ((typeof recovery.followText !== "string" || recovery.followText.length === 0)
        && !(recovery.annotations && recovery.annotations.length > 0))) {
        restoredFailureJobsRef.current.add(key);
        continue;
      }
      if (typeof recovery?.followText === "string" && recovery.followText.length > 0 && !restoredFollowText) {
        // R2-MF-01（v0.8.15 返工#2）：以实时权威 followTextRef 为唯一当前正文，绝不用滞后 state 回写 ref。
        const current = followTextRef.current;
        if (current.length > 0) {
          // 用户已有正在输入/待发内容：完全保留 current（仅同步预览 state），不覆盖、不递增 resetSeq、不打断输入。
          setFollowText(current);
        } else {
          // 仅空稿时才恢复 failed job 快照，并显式递增 resetSeq 让已打开的非受控抽屉当帧显示恢复稿。
          followTextRef.current = recovery.followText;
          setFollowText(recovery.followText);
          setComposerResetSeq(n => n + 1);
        }
        restoredFollowText = true;
      }
      if (recovery?.annotations && recovery.annotations.length > 0) {
        if (!annotationSession || !annotationScope) continue;
        if (!restoringFailureAnnotationsRef.current.has(key)) {
          restoringFailureAnnotationsRef.current.add(key);
          void (async () => {
            try {
              let origins = recoveredAnnotationOrigins.get(annotationSession);
              if (!origins) { origins = new Map<string, string>(); recoveredAnnotationOrigins.set(annotationSession, origins); }
              // R203 rework #2 (R2-MF-03): AnnotationStore allows several different-question notes on the SAME anchor.
              // The per-anchor local occurrence keeps their provenance ids distinct while staying stable when other
              // anchors are partially pruned (index shift) or any question text is edited.
              const anchorCounts = new Map<string, number>();
              for (let index = 0; index < recovery.annotations!.length; index += 1) {
                const item = recovery.annotations![index]!;
                const anchorKey = qaAnnotationLocatorKey(item.anchor);
                const occurrence = anchorCounts.get(anchorKey) ?? 0;
                anchorCounts.set(anchorKey, occurrence + 1);
                const originId = `${job.jobId}:${anchorKey}:${occurrence}`;
                const draftsNow = annotationSession.store.drafts(annotationScope);
                const activeIds = new Set(draftsNow.map(note => note.id));
                for (const noteId of [...origins.keys()]) if (!activeIds.has(noteId)) origins.delete(noteId);
                // Provenance survives question edits: the same restored draft (same note id) is never added twice on remount.
                if ([...origins.values()].includes(originId)) continue;
                const alreadyThere = draftsNow.find(note => note.question === item.question && sameAnnotationAnchor(note.anchor, item.anchor as Anchor));
                if (alreadyThere) { origins.set(alreadyThere.id, originId); continue; }
                const beforeIds = activeIds;
                await annotationSession.add(item.anchor as Anchor, item.question);
                const added = annotationSession.store.drafts(annotationScope).find(note => !beforeIds.has(note.id));
                if (added) origins.set(added.id, originId);
              }
              restoredFailureJobsRef.current.add(key);
            } catch {
              // Keep the job recoverable: a later metadata/session refresh retries annotation rehydration.
            } finally {
              restoringFailureAnnotationsRef.current.delete(key);
            }
          })();
        }
        continue;
      }
      restoredFailureJobsRef.current.add(key);
    }
  }, [qaOutbox, qaDoc, choicesDoc, annotationSession, annotationScope, resolvedAgentId]);

  const leave = useCallback(() => {
    try { navigation?.openAgent({ agentId: resolvedAgentId, serverId: hostId }); } catch { /* old host without navigation */ }
  }, [navigation, resolvedAgentId, hostId]);

  const buildCardPayload = (card: StoredChoiceCard, draft: QaFocusCardDraftState) => {
    const actions = card.actions.filter(a => !isLocalDeferPlaceholder(a));
    const primary = actions.find(a => a.kind === "primary") ?? actions.find(a => actionSubmitsSelections(a)) ?? actions[0];
    const secondaryId = draft.selectedSecondaryActionId;
    const secondary = secondaryId
      ? card.actions.find(a => a.id === secondaryId && a.kind === "secondary" && !isLocalDeferPlaceholder(a))
      : undefined;
    const action = secondary ?? primary;
    if (!action) return null;
    const mode = card.mode ?? "multi";
    const submits = actionSubmitsSelections(action);
    const cleanNote = mode === "text" ? draft.text.trim().slice(0, 4000) : draft.note.trim().slice(0, 4000);
    const validIds = new Set(card.items.map(item => item.id));
    const selectedIds = mode === "text" || !submits ? [] : draft.selectedIds.filter(id => validIds.has(id));
    return {
      cardId: card.cardId,
      actionId: action.id,
      selectedIds,
      ...(cleanNote.length > 0 ? { note: cleanNote } : {}),
    };
  };

  const sendBatch = useCallback(async () => {
    if (busy !== null) return;
    // R185 r2: freeze every byte of this explicit user intent. Cleanup and retries only ever touch this snapshot.
    const outgoingImages = qaImages.getItems().slice();
    const hostImages = toHostImages(outgoingImages);
    const hasImages = hostImages.length > 0;
    const pendingNow = visibleEntries.flatMap(entry => pendingCardsFor(entry.topic));
    const legacyPendingNow = legacyVisibleCards.filter(card => {
      if (optimisticAppliesTo(card)) return false;
      const state = effectiveCardView(card).state;
      return state === "awaiting" || state === "send_failed";
    });
    const raw = followTextRef.current;
    const notesToSend = annotationSession && annotationScope ? annotationSession.store.drafts(annotationScope) : [];
    const annotationBatchId = annotationSession && annotationScope ? annotationSession.store.batchId(annotationScope) : undefined;
    const withAnnotations = notesToSend.length > 0 && typeof annotationBatchId === "string" && annotationBatchId.length > 0;
    const hasRaw = raw.trim().length > 0;
    // v0.8.12 规则 A（发完即走、胶囊归零）：
    //  - 底栏为空 → 按 v0.8.10 一键确认全部 filled===true 的卡；
    //  - 底栏有文字/批注/图片 → 仅提交用户显式触碰且已填的卡；其余待处理卡（未触碰默认卡/未填必填卡等）
    //    放进 supersedeCardIds 由服务端同事务收口为终态，绝不伪造 selectedIds，也绝不留卡导致不回主。
    const hasComposerPayload = withAnnotations || hasRaw || hasImages;
    const v3PendingIds = new Set(pendingNow.map(card => card.cardId));
    const legacyPendingIds = new Set(legacyPendingNow.map(card => card.cardId));
    const batchPlan = planQaBatchSubmit([...pendingNow, ...legacyPendingNow], cardDrafts, hasComposerPayload);
    const filledNow = batchPlan.submitCards.filter(card => v3PendingIds.has(card.cardId));
    const legacyFilledNow = batchPlan.submitCards.filter(card => legacyPendingIds.has(card.cardId) && !v3PendingIds.has(card.cardId));
    const supersedeCardIds = batchPlan.supersedeCardIds;
    const legacySupersedeCardIds = supersedeCardIds.filter(id => legacyPendingIds.has(id) && !v3PendingIds.has(id));
    const active = activeImageSubmissionRef.current;
    const retryingUnknown = active?.status === "unknown";
    if (!retryingUnknown && filledNow.length === 0 && legacyFilledNow.length === 0 && !withAnnotations && !hasRaw && !hasImages) return;
    const cardsPayload: Array<{ cardId: string; actionId: string; selectedIds: string[]; note?: string }> = [];
    if (!retryingUnknown) {
      for (const card of filledNow) {
        const draft = cardDrafts[card.cardId];
        if (!draft) continue;
        const payload = buildCardPayload(card, draft);
        if (payload) cardsPayload.push(payload);
      }
    }
    // Legacy (not-yet-v3-adopted) cards keep their historical per-card choices RPC, but are filled/cleared from
    // the SAME bottom composer and the SAME local draft store, so v3+legacy submit as one explicit user action.
    const legacyPayloads: typeof cardsPayload = [];
    if (!retryingUnknown) {
      for (const card of legacyFilledNow) {
        const draft = cardDrafts[card.cardId];
        if (!draft) continue;
        const payload = buildCardPayload(card, draft);
        if (payload) legacyPayloads.push(payload);
      }
    }
    if (!retryingUnknown && cardsPayload.length === 0 && legacyPayloads.length === 0 && !withAnnotations && !hasRaw && !hasImages) return;
    const sentDraftSnapshots = withAnnotations ? notesToSend.map(note => ({ id: note.id, revision: note.revision, question: note.question })) : [];
    let payloadText: string | undefined;
    if (!retryingUnknown) {
      if (withAnnotations) {
        try {
          payloadText = formatSubmission(raw, notesToSend, annotationBatchId!);
        } catch (formatError) {
          setError(formatDisplayError(formatError));
          return;
        }
      } else if (hasRaw) {
        payloadText = raw;
      }
    }
    // R184 retry snapshot: raw composer text + annotation drafts that will be CAS-cleaned right after queued ack.
    // It never changes the wire payload; a terminal background failure uses it to rehydrate editable inputs.
    const recoveryAnnotations = withAnnotations
      ? notesToSend.map(note => ({ question: note.question, anchor: { ...note.anchor } }))
      : [];
    const recovery = raw.length > 0 || recoveryAnnotations.length > 0
      ? {
          ...(raw.length > 0 ? { followText: raw } : {}),
          ...(recoveryAnnotations.length > 0 ? { annotations: recoveryAnnotations } : {}),
        }
      : undefined;
    // Current-screen pure Q&A maximum entrySeq (entries with no pending card). Cards with pending cards are never consumed by cursor.
    const pureSeqs = visibleEntries.filter(entry => pendingCardsFor(entry.topic).length === 0).map(entry => qaEntrySeqOf(entry.topic));
    const consumeUnreadUpToSeq = retryingUnknown ? undefined : pureSeqs.length > 0 ? Math.max(...pureSeqs) : undefined;
    const currentSignature = JSON.stringify({
      v: 2,
      raw,
      cards: cardsPayload,
      legacy: legacyPayloads,
      payloadText: payloadText ?? null,
      annotations: sentDraftSnapshots,
      images: outgoingImages.map(item => [item.id, item.mimeType, item.data.length]),
      cursor: consumeUnreadUpToSeq ?? null,
      supersede: supersedeCardIds,
    });
    let frozen: FrozenImageSubmission;
    if (retryingUnknown && active) {
      // Until a definite result arrives, the button can only query/retry the original frozen submission.
      // Content edited/appended after the timeout stays in the composer untouched and is never sent under a new id.
      frozen = active.frozen;
    } else if (active && active.status === "failed" && hasImages && active.frozen.signature === currentSignature) {
      // Deterministic failure is terminal; an unchanged one-click retry keeps the same identifier/messageId.
      frozen = active.frozen;
    } else {
      frozen = {
        submissionId: createImageSubmissionId(),
        signature: currentSignature,
        submittedAt: Date.now(),
        outgoingImages, hostImages, hasImages, rawText: raw,
        ...(payloadText !== undefined ? { payloadText } : {}),
        cardsPayload, legacyPayloads, withAnnotations, sentDraftSnapshots,
        supersedeCardIds, legacySupersedeCardIds,
        ...(recovery !== undefined ? { recovery } : {}),
        ...(consumeUnreadUpToSeq !== undefined ? { consumeUnreadUpToSeq } : {}),
      };
    }
    const attemptCards = frozen.cardsPayload;
    const attemptSubmitAt = frozen.submittedAt;
    const submittedIds = new Set(attemptCards.map(card => card.cardId));
    const legacyAnswersToConsume = unreadLegacyAnswers.map(answer => ({ answerId: answer.answerId, updatedAt: answer.updatedAt }));
    let anyDelivered = false;
    const legacySubmittedIds = new Set<string>();
    // F-03/F-04：只有服务端回执明确列出的实际收口卡才可被乐观投影、清理或排除出待处理计数。
    const confirmedSupersedeIds = new Set<string>();
    let legacyAnswersConsumed = 0;
    let v3Accepted = false;
    let anyDeliveryFailure = false;
    let shouldAutoLeave = false;
    submitStartedRef.current = true;
    relaxAutoPosition();
    setBusy("send");
    setError(null);
    try {
      const hasV3Work = attemptCards.length > 0 || frozen.withAnnotations || frozen.rawText.trim().length > 0 || frozen.hasImages || frozen.supersedeCardIds.length > 0;
      if (hasV3Work) {
        let res: any;
        try {
          res = await rpcRef.current({
            agentId: resolvedAgentId, action: "submit_batch", cards: attemptCards,
            ...(frozen.payloadText !== undefined ? { text: frozen.payloadText } : {}),
            ...(frozen.consumeUnreadUpToSeq !== undefined ? { consumeUnreadUpToSeq: frozen.consumeUnreadUpToSeq } : {}),
            ...(frozen.supersedeCardIds.length > 0 ? { supersedeCardIds: frozen.supersedeCardIds } : {}),
            ...(frozen.recovery !== undefined ? { recovery: frozen.recovery } : {}),
            ...(frozen.hasImages ? { images: frozen.hostImages, submissionId: frozen.submissionId } : {}),
          });
        } catch (transportError) {
          if (frozen.hasImages) {
            // Transport timeout/disconnect while image bytes were in flight is never a confirmed failure.
            activeImageSubmissionRef.current = { status: "unknown", frozen };
            setPendingNotice("结果待确认：上一条发送可能已送达，尚未收到确定回执；原图片、文字、卡片和批注均已保留。再次点击「发送」将按同一提交查询/重试，不会重复送达，也不会把之后修改的内容当作新消息发出。");
            return;
          }
          throw transportError;
        }
        if (!res || res.ok !== true) {
          if (frozen.hasImages && res?.code === "SEND_FAILED") {
            // Definite host rejection: a terminal result, so editing and sending again may allocate a new identifier.
            activeImageSubmissionRef.current = { status: "failed", frozen };
            setPendingNotice(null);
            setError(formatDisplayError(res.error ?? "发送失败"));
            return;
          }
          if (frozen.hasImages && res?.code === "SEND_UNKNOWN") {
            if (retryingUnknown && active) {
              // 本次本来就复用已落盘的 activeImageSubmissionRef，维持原待确认态
              activeImageSubmissionRef.current = { status: "unknown", frozen: active.frozen };
              setPendingNotice("结果待确认：上一条带图消息尚未收到确定回执；再次点击「发送」只会查询/重试原提交，不会以新标识重发修改后的内容。");
            } else {
              // F-REV-R191-R3-01：本次新提交未被服务端落盘就被已有 pending 拦住，严禁把未落盘的新 frozen 写入 activeImageSubmissionRef！
              // 保持 pendingSubmissionIdForActions 继续指向持久化账本中的旧 pending ID，并引导用户先查询或放弃，不篡改当前新草稿。
              setError(formatDisplayError(res.error ?? "上一条带图消息结果待确认，请先点击「查询状态」或「放弃待确认」后再发送新消息"));
            }
            return;
          }
          setError(formatDisplayError(res?.error ?? "发送失败"));
          return;
        }
        if (frozen.hasImages && res.delivery === "unknown") {
          // Honest pending state: keep every byte and the same submissionId; no cleanup, no optimistic consumption.
          activeImageSubmissionRef.current = { status: "unknown", frozen };
          setPendingNotice("结果待确认：上一条发送可能已送达，尚未收到确定回执；原图片、文字、卡片和批注均已保留。再次点击「发送」将按同一提交查询/重试，不会重复送达，也不会把之后修改的内容当作新消息发出。");
          return;
        }
        anyDelivered = true;
        // R184: server first phase already persisted review=0 and returned delivery:"queued" (or idempotent "sent").
        v3Accepted = true;
        if (Array.isArray(res.resolvedSupersededCardIds)) {
          for (const cardId of res.resolvedSupersededCardIds) {
            if (typeof cardId === "string") confirmedSupersedeIds.add(cardId);
          }
        }
        if (frozen.hasImages) {
          cleanedSubmissionIdsRef.current.add(frozen.submissionId);
          activeImageSubmissionRef.current = null;
          setPendingNotice(null);
        }
        // F-REV-R191-R2-03 / I-5：所有收敛到 sent/queued 的路径统一调用唯一送达清理函数（CAS 清图片/批注/正文/卡片草稿/乐观态）。
        await applyConfirmedSubmissionCleanup({
          frozen,
          resolvedSupersedeCardIds: [...confirmedSupersedeIds],
          choicesBaselineUpdatedAt: choicesDoc?.updatedAt ?? 0,
          hostId,
          agentId: resolvedAgentId,
          qaImages,
          annotationSession,
          annotationScope,
          followTextRef,
          followText,
          setFollowText,
          onFollowTextCleared: () => setComposerResetSeq(n => n + 1),
          pendingNow,
          cardDrafts,
          buildCardPayload,
          visibleEntries,
          pendingCardsFor: activeUnfinishedCardsFor,
          setOptimisticCards,
          setOptimisticRead,
          onCleanupSkips: skipped => { annotationCleanupSkipsRef.current = skipped; },
        });
      }
      for (const payload of frozen.legacyPayloads) {
        try {
          const legacyRes: any = await legacyChoicesRpcRef.current({
            agentId: resolvedAgentId, action: "submit", cardId: payload.cardId, actionId: payload.actionId,
            selectedIds: payload.selectedIds, ...(payload.note !== undefined ? { note: payload.note } : {}),
          } as any);
          if (!legacyRes || legacyRes.ok === false || legacyRes.card?.state === "send_failed" || legacyRes.card?.submission?.sendFailed === true) {
            throw new Error(typeof legacyRes?.error === "string" ? legacyRes.error : "提交失败");
          }
          clearChoiceDraft(choiceDraftKey(hostId, resolvedAgentId, payload.cardId));
          setOptimisticCards(prev => ({
            ...prev,
            [payload.cardId]: { action: payload.actionId, selectedIds: [...payload.selectedIds], ...(payload.note !== undefined ? { note: payload.note } : {}), submittedAt: attemptSubmitAt, allowOverrideFailed: true },
          }));
          anyDelivered = true;
          legacySubmittedIds.add(payload.cardId);
        } catch (legacyError) {
          setError(formatDisplayError(legacyError));
          anyDeliveryFailure = true;
          break;
        }
      }
      // R174 r4 #3: a successful explicit bottom send also consumes every visible unread legacy answer via its
      // own legacy qa-answers mark_read write-back (same "随发送显式消费" rule as pure v3 unread).
      if (anyDelivered && legacyAnswersToConsume.length > 0) {
        for (const answer of legacyAnswersToConsume) {
          try {
            const answerRes: any = await legacyAnswersRpcRef.current({ agentId: resolvedAgentId, action: "mark_read", answerId: answer.answerId } as any);
            if (!answerRes || answerRes.ok !== true) throw new Error(typeof answerRes?.error === "string" ? answerRes.error : "标已读失败");
            const key = legacyAnswerTopicId(answer.answerId);
            setOptimisticRead(prev => ({ ...prev, [key]: { kind: "legacy_answer", updatedAt: answer.updatedAt } }));
            legacyAnswersConsumed += 1;
          } catch (answerError) {
            setError(formatDisplayError(answerError));
            anyDeliveryFailure = true;
            break;
          }
        }
      }
      // v0.8.12 规则 A：未被 v3 接管的旧版 legacy 卡随追问一并收口。带 v3 工作的单已由 submit_batch 服务端在同事务
      // 原子设为 answered_in_chat（再次 resolve 幂等零写）；仅 legacy 提交的单在此显式调用 ChoiceService.resolve。
      if (anyDelivered && frozen.legacySupersedeCardIds && frozen.legacySupersedeCardIds.length > 0) {
        for (const cardId of frozen.legacySupersedeCardIds) {
          if (confirmedSupersedeIds.has(cardId)) continue;
          try {
            const resolveRes: any = await legacyChoicesRpcRef.current({
              agentId: resolvedAgentId, action: "resolve", cardId, reason: "answered_in_chat",
            } as any);
            if (!resolveRes || !resolveRes.card) throw new Error(typeof resolveRes?.error === "string" ? resolveRes.error : "旧版卡片收口失败");
            confirmedSupersedeIds.add(cardId);
          } catch (resolveError) {
            setError(formatDisplayError(resolveError));
            anyDeliveryFailure = true;
            break;
          }
        }
      }
      // R184 experience rule: if this explicit send left zero unfinished items on the visit snapshot,
      // return to main chat immediately. R185 r2: any still-unsent image, composer text or annotation draft
      // (for example appended while the send was in flight, or edited while a prior submission was pending)
      // forbids auto-leaving; otherwise unmounting would silently discard those unsent bytes.
      // F-03：回主判定只认服务端权威实际收口结果；请求候选里被拒绝收口的 send_failed 卡仍在 remaining 中。
      const supersededCardIdSet = confirmedSupersedeIds;
      const remainingPendingAfterSend = [
        ...visibleEntries.flatMap(entry => activeUnfinishedCardsFor(entry.topic)).filter(card => !submittedIds.has(card.cardId) && !supersededCardIdSet.has(card.cardId)),
        ...legacyActiveUnfinishedCards.filter(card => !legacySubmittedIds.has(card.cardId) && !supersededCardIdSet.has(card.cardId)),
      ];
      const remainingPureUnreadAfterSend = visibleEntries.filter(entry => {
        if (activeUnfinishedCardsFor(entry.topic).length > 0) return false;
        if (!entry.topic.unreadAssistant || isTopicOptimisticallyRead(entry.topic, optimisticRead[entry.topicId])) return false;
        return !(v3Accepted && frozen.consumeUnreadUpToSeq !== undefined && qaEntrySeqOf(entry.topic) <= frozen.consumeUnreadUpToSeq);
      });
      const remainingLegacyAnswers = legacyAnswersToConsume.length - legacyAnswersConsumed;
      const liveAnnotationDrafts = annotationSession && annotationScope ? annotationSession.store.drafts(annotationScope) : [];
      const hasUnsentImages = qaImages.getItems().length > 0;
      const hasUnsentText = followTextRef.current.trim().length > 0;
      const hasUnsentAnnotations = liveAnnotationDrafts.length > 0;
      shouldAutoLeave = (hasV3Work ? v3Accepted : true)
        && shouldAutoLeaveAfterQaAction({
          hasFailure: anyDeliveryFailure,
          remainingPendingCount: remainingPendingAfterSend.length,
          remainingUnreadCount: remainingPureUnreadAfterSend.length + remainingLegacyAnswers,
          hasUnsentImages,
          hasUnsentText,
          hasUnsentAnnotations,
        });
    } catch (e) {
      setError(formatDisplayError(e));
    } finally {
      setBusy(null);
      if (shouldAutoLeave) leave();
    }
  }, [busy, qaImages, visibleEntries, pendingCardsFor, activeUnfinishedCardsFor, legacyVisibleCards, legacyActiveUnfinishedCards, unreadLegacyAnswers, effectiveCardView, optimisticAppliesTo, optimisticRead, cardDrafts, choicesDoc, followText, annotationSession, annotationScope, resolvedAgentId, hostId, relaxAutoPosition, leave]);
  // v0.8.16：抽屉仅「完成」确认编辑并关抽屉，绝不发送；唯一最终提交入口为底栏右下角「发送」。
  // 关闭（完成/遮罩/下滑/系统返回）时把抽屉实时草稿同步回预览 state；followTextRef 始终为唯一实时权威。
  // 原「抽屉内发送 + sheetSendPendingRef/sheetSendAttempt + 落定自动关抽屉」状态机随抽屉不再发送整体移除（死代码精简）。
  const handleComposerSheetOpenChange = useCallback((open: boolean) => {
    if (!open) setFollowText(followTextRef.current);
    setComposerSheetOpen(open);
  }, []);
  const reconcilePendingImage = useCallback(async (mode: "check" | "abandon") => {
    if (busy !== null || reconcilingPending !== null) return;
    const targetId = pendingSubmissionIdForActions;
    if (!targetId) return;
    setReconcilingPending(mode);
    setError(null);
    try {
      const res: any = await rpcRef.current({
        agentId: resolvedAgentId,
        action: "reconcile_pending_image",
        submissionId: targetId,
        mode,
      });
      if (!res || res.ok !== true) {
        setError(formatDisplayError(res?.error ?? (mode === "abandon" ? "放弃待确认提交失败" : "查询待确认状态失败")));
        return;
      }
      if (res.delivery === "sent") {
        const active = activeImageSubmissionRef.current;
        if (active && active.frozen.submissionId === targetId && !cleanedSubmissionIdsRef.current.has(targetId)) {
          cleanedSubmissionIdsRef.current.add(targetId);
          const pendingNow = visibleEntries.flatMap(entry => pendingCardsFor(entry.topic));
          // F-REV-R191-R2-03 / I-5：复用与 sendBatch 完全一致的唯一送达清理函数，连同批注快照与卡片草稿一次清干净。
          await applyConfirmedSubmissionCleanup({
            frozen: active.frozen,
            resolvedSupersedeCardIds: Array.isArray(res.resolvedSupersededCardIds) ? res.resolvedSupersededCardIds : [],
            choicesBaselineUpdatedAt: choicesDoc?.updatedAt ?? 0,
            hostId,
            agentId: resolvedAgentId,
            qaImages,
            annotationSession,
            annotationScope,
            followTextRef,
            followText,
            setFollowText,
            onFollowTextCleared: () => setComposerResetSeq(n => n + 1),
            pendingNow,
            cardDrafts,
            buildCardPayload,
            visibleEntries,
            pendingCardsFor: activeUnfinishedCardsFor,
            setOptimisticCards,
            setOptimisticRead,
            onCleanupSkips: skipped => { annotationCleanupSkipsRef.current = skipped; },
          });
          activeImageSubmissionRef.current = null;
        } else if (active && active.frozen.submissionId === targetId) {
          activeImageSubmissionRef.current = null;
        }
        setPendingNotice(null);
        return;
      }
      if (res.delivery === "failed") {
        activeImageSubmissionRef.current = null;
        setPendingNotice(null);
        return;
      }
      setPendingNotice("结果待确认：宿主尚未确认收到上一条带图提交。可稍后再次查询状态，或点击「放弃待确认」后继续发送新消息。");
    } catch (e) {
      setError(formatDisplayError(e));
    } finally {
      setReconcilingPending(null);
    }
  }, [busy, reconcilingPending, pendingSubmissionIdForActions, resolvedAgentId, hostId, qaImages, annotationSession, annotationScope, followText, visibleEntries, pendingCardsFor, activeUnfinishedCardsFor, cardDrafts, choicesDoc]);

  const markVisibleRead = useCallback(async () => {
    if (busy !== null) return;
    const targets = visibleEntries
      .filter(entry => activeUnfinishedCardsFor(entry.topic).length === 0 && entry.topic.unreadAssistant && !isTopicOptimisticallyRead(entry.topic, optimisticRead[entry.topicId]))
      .map(entry => entry.topic);
    const legacyTargets = unreadLegacyAnswers.map(answer => ({ answerId: answer.answerId, updatedAt: answer.updatedAt }));
    if (targets.length === 0 && legacyTargets.length === 0) return;
    const pendingNow = visibleEntries.flatMap(entry => activeUnfinishedCardsFor(entry.topic));
    const legacyPendingNow = legacyVisibleCards.filter(card => {
      if (optimisticAppliesTo(card)) return false;
      const state = effectiveCardView(card).state;
      return state === "awaiting" || state === "send_failed" || state === "sending";
    });
    relaxAutoPosition();
    setBusy("read");
    setError(null);
    let anyReadFailure = false;
    let shouldAutoLeave = false;
    try {
      const consumed: Array<{ id: string; marker: OptimisticReadMarker }> = [];
      const consumedV3Ids = new Set<string>();
      const consumedLegacyAnswerIds = new Set<string>();
      for (const target of targets) {
        try {
          const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "mark_read", topicId: target.topicId, expectedRevision: target.revision });
          if (!res || res.ok !== true) {
            setError(formatDisplayError(res?.error ?? "标已读失败"));
            anyReadFailure = true;
            break;
          }
          const receiptRev = typeof res.topicRevision === "number" && Number.isFinite(res.topicRevision)
            ? res.topicRevision
            : target.revision + 1;
          consumedV3Ids.add(target.topicId);
          consumed.push({
            id: target.topicId,
            marker: {
              kind: "v3",
              confirmedRevision: Math.max(target.revision, receiptRev),
              turnCount: target.turnCount,
              lastAssistantTurnId: target.lastAssistantTurnId ?? null,
            },
          });
        } catch (e) {
          setError(formatDisplayError(e));
          anyReadFailure = true;
          break;
        }
      }
      // R174 r4 #3: legacy answers are consumed through the authoritative legacy qa-answers mark_read RPC;
      // IDs are namespaced in optimisticRead so qa-7 answer never collides with qa-7 v3 topic.
      if (!anyReadFailure) {
        for (const target of legacyTargets) {
          try {
            const res: any = await legacyAnswersRpcRef.current({ agentId: resolvedAgentId, action: "mark_read", answerId: target.answerId } as any);
            if (!res || res.ok !== true) {
              setError(formatDisplayError(res?.error ?? "标已读失败"));
              anyReadFailure = true;
              break;
            }
            consumedLegacyAnswerIds.add(target.answerId);
            consumed.push({
              id: legacyAnswerTopicId(target.answerId),
              marker: { kind: "legacy_answer", updatedAt: target.updatedAt },
            });
          } catch (e) {
            setError(formatDisplayError(e));
            anyReadFailure = true;
            break;
          }
        }
      }
      if (consumed.length > 0) {
        setOptimisticRead(prev => {
          const next = { ...prev };
          for (const item of consumed) next[item.id] = item.marker;
          return next;
        });
      }
      const remainingPureUnreadAfterRead = visibleEntries.filter(entry => {
        if (activeUnfinishedCardsFor(entry.topic).length > 0) return false;
        if (!entry.topic.unreadAssistant || isTopicOptimisticallyRead(entry.topic, optimisticRead[entry.topicId])) return false;
        return !consumedV3Ids.has(entry.topicId);
      });
      const remainingLegacyAnswersAfterRead = legacyTargets.length - consumedLegacyAnswerIds.size;
      const liveAnnotationDrafts = annotationSession && annotationScope ? annotationSession.store.drafts(annotationScope) : [];
      shouldAutoLeave = shouldAutoLeaveAfterQaAction({
        hasFailure: anyReadFailure,
        remainingPendingCount: pendingNow.length + legacyPendingNow.length,
        remainingUnreadCount: remainingPureUnreadAfterRead.length + remainingLegacyAnswersAfterRead,
        hasUnsentImages: qaImages.getItems().length > 0,
        hasUnsentText: followTextRef.current.trim().length > 0,
        hasUnsentAnnotations: liveAnnotationDrafts.length > 0,
      });
    } finally {
      setBusy(null);
      if (shouldAutoLeave) leave();
    }
  }, [busy, visibleEntries, activeUnfinishedCardsFor, legacyVisibleCards, optimisticAppliesTo, effectiveCardView, unreadLegacyAnswers, optimisticRead, annotationSession, annotationScope, qaImages, resolvedAgentId, relaxAutoPosition, leave]);

  // F-REV-R191-R3-04：元数据订阅实时感知活跃待确认（unknown）带图提交的迟到终态变迁：
  //  - 迟到确定性拒绝（host_rejected）→ 解锁为 failed，原样重试沿用原 ID、改选/编辑内容则按新签名发新选择，绝不静默提交旧冻结选项；
  //  - 迟到放弃/超时结算（user_abandoned/reconcile_timeout）→ 清空 active 锁定与待确认横幅；
  //  - 迟到送达（sent）→ 立即调用唯一清理函数 applyConfirmedSubmissionCleanup CAS 清净原图、批注快照、未改动正文与卡片草稿。
  const lateConvergeContextRef = useRef({
    qaImages, annotationSession, annotationScope, followText, visibleEntries, pendingCardsFor, activeUnfinishedCardsFor, cardDrafts,
  });
  lateConvergeContextRef.current = {
    qaImages, annotationSession, annotationScope, followText, visibleEntries, pendingCardsFor, activeUnfinishedCardsFor, cardDrafts,
  };
  useEffect(() => {
    if (busy === "send") return;
    const active = activeImageSubmissionRef.current;
    if (!active || active.status !== "unknown") return;
    const targetId = active.frozen.submissionId;
    const rec = readImageSubmissionRecordById(metadata, resolvedAgentId, targetId);
    if (!rec || rec.status === "pending") return;
    if (rec.status === "failed") {
      if (rec.failureReason === "user_abandoned" || rec.failureReason === "reconcile_timeout") {
        activeImageSubmissionRef.current = null;
      } else {
        activeImageSubmissionRef.current = { status: "failed", frozen: active.frozen };
      }
      setPendingNotice(null);
      return;
    }
    if (rec.status === "sent") {
      activeImageSubmissionRef.current = null;
      setPendingNotice(null);
      if (cleanedSubmissionIdsRef.current.has(targetId)) return;
      cleanedSubmissionIdsRef.current.add(targetId);
      const ctx = lateConvergeContextRef.current;
      const pendingNow = ctx.visibleEntries.flatMap(entry => ctx.pendingCardsFor(entry.topic));
      void applyConfirmedSubmissionCleanup({
        frozen: active.frozen,
        resolvedSupersedeCardIds: Array.isArray(rec.resolvedSupersededCardIds) ? rec.resolvedSupersededCardIds : [],
        choicesBaselineUpdatedAt: choicesDoc?.updatedAt ?? 0,
        hostId,
        agentId: resolvedAgentId,
        qaImages: ctx.qaImages,
        annotationSession: ctx.annotationSession,
        annotationScope: ctx.annotationScope,
        followTextRef,
        followText: ctx.followText,
        setFollowText,
        onFollowTextCleared: () => setComposerResetSeq(n => n + 1),
        pendingNow,
        cardDrafts: ctx.cardDrafts,
        buildCardPayload,
        visibleEntries: ctx.visibleEntries,
        pendingCardsFor: ctx.activeUnfinishedCardsFor,
        setOptimisticCards,
        setOptimisticRead,
        onCleanupSkips: skipped => { annotationCleanupSkipsRef.current = skipped; },
      });
    }
  }, [metadata, resolvedAgentId, hostId, busy, choicesDoc]);

  const sendBatchRef = useRef<() => Promise<void>>(async () => {});
  sendBatchRef.current = sendBatch;
  const canSendRef = useRef(false);
  canSendRef.current = !sendDisabled;
  useEffect(() => subscribeQaKeydown((event: any) => {
    if (event?.key === "Escape") {
      if (preview) { setPreview(null); event.preventDefault?.(); }
      else { leave(); event.preventDefault?.(); }
      return;
    }
    if ((event?.metaKey || event?.ctrlKey) && event?.key === "Enter") {
      if (canSendRef.current) { event.preventDefault?.(); void sendBatchRef.current(); }
    }
  }), [preview, leave]);

  /* ----------------------------- render ----------------------------- */
  if (!qaDoc || qaDoc.archivedAt !== null) {
    return (
      <View testID="qa-focus-screen" style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH, textAlign: "center" }}>该问答事项不存在或暂不可用</Text>
      </View>
    );
  }

  const renderPendingRecoveryBox = () => (
    effectivePendingNotice ? (
      <View
        testID="qa-pending-notice-box"
        style={{ gap: 6, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 7 }}
      >
        <Text
          testID="qa-pending-notice"
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}
        >
          {effectivePendingNotice}
        </Text>
        {pendingSubmissionIdForActions ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Pressable
              testID="qa-pending-check"
              accessibilityRole="button"
              accessibilityLabel="查询状态"
              disabled={busy !== null || reconcilingPending !== null}
              onPress={() => { void reconcilePendingImage("check"); }}
              style={{ minHeight: compact ? 36 : 30, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, justifyContent: "center", opacity: busy !== null || reconcilingPending !== null ? 0.5 : 1 }}
            >
              <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>{reconcilingPending === "check" ? "查询中…" : "查询状态"}</Text>
            </Pressable>
            <Pressable
              testID="qa-pending-abandon"
              accessibilityRole="button"
              accessibilityLabel="放弃待确认"
              disabled={busy !== null || reconcilingPending !== null}
              onPress={() => { void reconcilePendingImage("abandon"); }}
              style={{ minHeight: compact ? 36 : 30, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, justifyContent: "center", opacity: busy !== null || reconcilingPending !== null ? 0.5 : 1 }}
            >
              <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>{reconcilingPending === "abandon" ? "处理中…" : "放弃待确认"}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    ) : null
  );

  const renderLateSettledNotice = () => (
    activeLateSettledNotice ? (
      <View
        testID="qa-late-sent-notice"
        style={{ gap: 6, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 7, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
      >
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, flex: 1 }}
        >
          此前放弃的带图提交实际已送达，请留意聊天记录，无需重复发送。
        </Text>
        <Pressable
          testID="qa-late-sent-dismiss"
          accessibilityRole="button"
          accessibilityLabel="知道了"
          onPress={() => {
            const id = activeLateSettledNotice.submissionId;
            setDismissedLateSentIds(prev => (prev.includes(id) ? prev : [...prev, id]));
          }}
          style={{ minHeight: compact ? 32 : 26, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, justifyContent: "center" }}
        >
          <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>知道了</Text>
        </Pressable>
      </View>
    ) : null
  );

  if (visibleEntries.length === 0 && legacyVisibleCards.length === 0 && legacyAnswerRetainedIds.length === 0) {
    return (
      <View
        ref={webPaneRef}
        testID="qa-focus-screen"
        onLayout={keyboardInset.onLayout}
        style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, alignItems: "center", justifyContent: "center", padding: 24, gap: 12, paddingBottom: keyboardInset.paddingBottom }}
      >
        <Text testID="qa-focus-empty" style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH, textAlign: "center" }}>暂无未处理问答</Text>
        {effectivePendingNotice || activeLateSettledNotice || error ? (
          <View style={{ width: "100%", maxWidth: 860, gap: 8 }}>
            {renderPendingRecoveryBox()}
            {renderLateSettledNotice()}
            {error ? <Text testID="qa-focus-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{error}</Text> : null}
          </View>
        ) : null}
      </View>
    );
  }

  const paddingX = compact ? 16 : 32;
  const maxWidth = 860;
  const annotationDraftsNow = annotationDrafts;
  const webPaneAttrs = Platform.OS === "web" && runtime && annotationScope
    ? { dataSet: { caScope: JSON.stringify(annotationScope), caOwner: runtime.instanceId } }
    : {};

  const openQaGalleryAt = (topicId: string, turnId: string, blockIndex: number) => {
    // R255 / REQ-123: 当前问答专注页所有可见话题的已加载图片汇成同一队列，可跨话题左右滑切。
    // R257: inline 大图与 strip 缩略图共用同一 qaImageCacheKeyOf(agentId, topicId, turnId, blockIndex, 0)。
    const slides = buildQaTopicsGallerySlides(visibleEntries, roundsByTopic, resolvedAgentId);
    const initialKey = qaImageCacheKeyOf(resolvedAgentId, topicId, turnId, blockIndex, 0);
    setPreview({ slides, initialKey });
  };

  const renderBlock = (round: QaRenderedRound, block: QaRenderedBlock, index: number, topicId: string) => {
    if (block.kind === "text") {
      const messageId = qaFocusAnnotationMessageId(round.turnId, index);
      const messageNotes = annotationDraftsNow.filter(note => note.anchor.messageId === messageId);
      const annotatedBody = runtime && annotationScope && annotationSession && block.text.trim().length > 0
        ? <QaAnnotatedText runtime={runtime} scope={annotationScope} notes={messageNotes} messageId={messageId} text={block.text} theme={theme} onOpenEditor={openAnnotationEditor} />
        : <Markdown>{block.text}</Markdown>;
      if (block.role === "user") {
        return (
          <View key={`${round.turnId}-${index}`} testID="qa-user-message" style={resolveUserBubbleStyle(theme, compact)}>
            <Text testID="qa-user-label" style={resolveUserBubbleLabelStyle(theme)}>我</Text>
            {annotatedBody}
          </View>
        );
      }
      return <View key={`${round.turnId}-${index}`} style={{ width: "100%", minWidth: 0 }}>{annotatedBody}</View>;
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
          {lines.map((line, i) => <Text key={i} selectable style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{line}</Text>)}
        </View>
      );
    }
    // R257: inline big image / user attachment = clean full-width adaptive rounded image (chat-aligned).
    return (
      <View key={`${round.turnId}-${index}`} style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}>
        <QaImage agentId={resolvedAgentId} topicId={topicId} turnId={round.turnId} blockIndex={index} alt={block.alt} {...(block.fileName ? { fileName: block.fileName } : {})} theme={theme} compact={compact}
          display={block.display === "strip" ? "strip" : "inline"}
          onOpen={() => openQaGalleryAt(topicId, round.turnId, index)} />
      </View>
    );
  };

  const renderRound = (round: QaRenderedRound, roundIndex: number, topicId: string) => (
    <View key={`${round.turnId}-${roundIndex}`} testID={`qa-round-${round.turnId}`} style={{ width: "100%", gap: compact ? 10 : 12 }}>
      {groupQaRoundRenderUnits(round.blocks).map(unit => (
        unit.kind === "image_strip" ? (
          <QaRoundImageStrip
            key={`strip-${round.turnId}-${unit.items[0]?.index ?? 0}`}
            agentId={resolvedAgentId}
            topicId={topicId}
            turnId={round.turnId}
            items={unit.items}
            theme={theme}
            compact={compact}
            onOpen={blockIndex => openQaGalleryAt(topicId, round.turnId, blockIndex)}
          />
        ) : renderBlock(round, unit.block, unit.index, topicId)
      ))}
    </View>
  );

  const focusScreen = (
    <View
      ref={webPaneRef}
      testID="qa-focus-screen"
      {...(webPaneAttrs as any)}
      onLayout={(event: any) => {
        keyboardInset.onLayout(event);
        beacon.reportLayout("qa-focus-screen", event?.nativeEvent?.layout ?? {});
      }}
      style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, position: "relative", paddingBottom: keyboardInset.paddingBottom }}
    >
      <ScrollView
        ref={scrollRef}
        testID="qa-focus-scroll"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onScrollBeginDrag={markUserManualDragStart}
        onScrollEndDrag={markUserManualDragEnd}
        onMomentumScrollEnd={markUserManualDragEnd}
        onTouchStart={relaxAutoPosition}
        {...({ onWheel: markUserManualWheel } as any)}
        style={{ flex: 1, minHeight: 0 }}
        onLayout={(event: any) => {
          const height = Number(event?.nativeEvent?.layout?.height);
          if (Number.isFinite(height) && height > 0 && height !== scrollViewportHeightRef.current) {
            const hadMeasured = scrollViewportHeightRef.current > 0;
            scrollViewportHeightRef.current = height;
            if (hadMeasured && keyboardHeightRef.current > 0 && focusedInputRef.current !== null && !userDraggingScrollRef.current && !userBrowsingScrollRef.current) scrollFocusedInputIntoView(true);
          }
        }}
        onContentSizeChange={(_width: number, height: number) => {
          const nextHeight = Number(height);
          if (Number.isFinite(nextHeight) && nextHeight > 0 && nextHeight !== scrollContentHeightRef.current) {
            const prevHeight = scrollContentHeightRef.current;
            scrollContentHeightRef.current = nextHeight;
            maybeAutoPosition(false);
            // R192 必修 1：原文异步到达或上方内容增高把已聚焦输入框推到键盘下方时重新滚回可见；
            // 用户正在手动拖拽或滚轮浏览历史时绝不抢滚动。
            if (prevHeight > 0 && Math.abs(nextHeight - prevHeight) > 0.5 && shouldFollowContentGrowth({
              hasFocusedInput: focusedInputRef.current !== null,
              keyboardHeight: keyboardHeightRef.current,
              userDragging: userDraggingScrollRef.current,
              userBrowsing: userBrowsingScrollRef.current,
            })) {
              scrollFocusedInputIntoView(true);
            }
          }
        }}
        contentContainerStyle={{ alignSelf: "center", width: "100%", maxWidth, paddingHorizontal: paddingX, paddingTop: compact ? 16 : 24, paddingBottom: contentBottomPadding, gap: compact ? 18 : 24 }}
        scrollEventThrottle={100}
        onScroll={(event: any) => {
          const native = event?.nativeEvent;
          if (!native) return;
          const { contentOffset } = native;
          if (contentOffset && typeof contentOffset.y === "number") scrollOffsetRef.current = contentOffset.y;
          // R174 r2 explicit-only consumption: scrolling is reading only. NEVER markRead/advance cursor here.
        }}
      >
        {visibleEntries.map(entry => {
          const topic = entry.topic;
          const roundsState = roundsByTopic[entry.topicId];
          const entriesCards = cardsForEntry(entry);
          const remainingPending = activeUnfinishedCardsFor(topic);
          const consumed = isTopicOptimisticallyRead(topic, optimisticRead[entry.topicId]) || (!topic.unreadAssistant && remainingPending.length === 0);
          return (
            <View
              key={entry.topicId}
              testID={`qa-entry-${entry.topicId}`}
              onLayout={(event: any) => {
                const layoutValue = event?.nativeEvent?.layout;
                const y = Number(layoutValue?.y);
                const height = Number(layoutValue?.height);
                if (Number.isFinite(y) && Number.isFinite(height)) {
                  const prevEntry = entryOffsetsRef.current[entry.topicId];
                  entryOffsetsRef.current[entry.topicId] = { y, height };
                  maybeAutoPosition(false);
                  const target = focusedInputRef.current;
                  if (prevEntry && Math.abs(y - prevEntry.y) > 0.5 && target !== null && target !== "followup" && target.topicId === entry.topicId && shouldFollowContentGrowth({
                    hasFocusedInput: true,
                    keyboardHeight: keyboardHeightRef.current,
                    userDragging: userDraggingScrollRef.current,
                    userBrowsing: userBrowsingScrollRef.current,
                  })) {
                    scrollFocusedInputIntoView(true);
                  }
                }
              }}
              style={{ width: "100%", gap: compact ? 10 : 12, position: "relative" }}
            >
              <View style={{ minHeight: 20, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flex: 1, minWidth: 0 }}>{topic.title}</Text>
                {consumed ? (
                  <Text testID={`qa-entry-status-${entry.topicId}`} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>已读</Text>
                ) : null}
              </View>
              {roundsState && roundsState.rounds.length > 0 ? roundsState.rounds.map((round, idx) => renderRound(round, idx, entry.topicId)) : null}
              {(!roundsState || roundsState.rounds.length === 0) && (!roundsState || roundsState.loadState === "loading") ? (
                <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>正在加载原文…</Text>
              ) : null}
              {roundsState && roundsState.loadState === "error" && roundsState.rounds.length === 0 ? (
                <View style={{ gap: 10, alignItems: "flex-start" }}>
                  <Text style={{ color: c.statusDanger, fontSize: base, lineHeight: lineH }}>{roundsState.error ?? "原文加载失败"}</Text>
                  <Pressable testID={`qa-load-retry-${entry.topicId}`} accessibilityRole="button" accessibilityLabel="重试加载原文" onPress={() => { const cur = roundsRef.current[entry.topicId]; fetchTopicRounds(topic, Boolean(cur && cur.rounds.length > 0)); }} style={{ minHeight: 40, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: c.border, justifyContent: "center" }}>
                    <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>重试</Text>
                  </Pressable>
                </View>
              ) : null}
              {roundsState && roundsState.rounds.length > 0 && roundsState.loadState === "error" ? (
                <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{roundsState.error ?? "原文加载失败"}</Text>
              ) : null}
              {roundsState && roundsState.loadState === "ready" && !roundsState.contextComplete && roundsState.rounds.length > 0 ? (
                <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>部分原文暂不可用。</Text>
              ) : null}
              {roundsState && roundsState.nextCursor !== null ? (
                <Pressable testID={`qa-load-more-${entry.topicId}`} accessibilityRole="button" accessibilityLabel="加载更多原文" disabled={roundsState.loadState === "loading"} onPress={() => { void loadMoreTopic(topic); }} style={{ alignSelf: "center", minHeight: 40, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: c.border, justifyContent: "center", alignItems: "center", opacity: roundsState.loadState === "loading" ? 0.55 : 1 }}>
                  <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>{roundsState.loadState === "loading" ? "加载中…" : "加载更多原文"}</Text>
                </Pressable>
              ) : null}
              {entriesCards.map(card => {
                const view = effectiveCardView(card);
                const measured = cardLayoutsRef.current[card.cardId];
                const submitted = view.state === "submitted" || view.state === "sending";
                return (
                  <View
                    key={card.cardId}
                    ref={(node: any) => { if (node) cardDomRefsRef.current[card.cardId] = node; else delete cardDomRefsRef.current[card.cardId]; }}
                    testID={`qa-focus-choices-${card.cardId}`}
                    onLayout={(event: any) => {
                      const layoutValue = event?.nativeEvent?.layout;
                      const y = Number(layoutValue?.y);
                      const height = Number(layoutValue?.height);
                      if (Number.isFinite(y) && Number.isFinite(height) && height > 0) {
                        const previous = cardLayoutsRef.current[card.cardId];
                        cardLayoutsRef.current[card.cardId] = { y, height, topicId: entry.topicId };
                        if (card.cardId === allVisiblePending[0]?.cardId) maybeAutoPosition(false);
                        if (previous && height > previous.height + 0.5) {
                          const target = focusedInputRef.current;
                          if (target !== null && target !== "followup" && target.kind === "card" && target.cardId === card.cardId) {
                            userBrowsingScrollRef.current = false;
                            scrollFocusedInputIntoView(true);
                          }
                        } else if (previous && Math.abs(y - previous.y) > 0.5) {
                          const target = focusedInputRef.current;
                          if (target !== null && target !== "followup" && target.kind === "card" && target.cardId === card.cardId && shouldFollowContentGrowth({
                            hasFocusedInput: true,
                            keyboardHeight: keyboardHeightRef.current,
                            userDragging: userDraggingScrollRef.current,
                            userBrowsing: userBrowsingScrollRef.current,
                          })) {
                            scrollFocusedInputIntoView(true);
                          }
                        }
                      }
                    }}
                    style={{ width: "100%", gap: 8, ...(submitted && measured && measured.height > 0 ? { minHeight: measured.height } : {}) }}
                  >
                    <ChoiceCardSurface
                      agentId={resolvedAgentId}
                      hostId={hostId}
                      view={view}
                      interactive={view.state === "awaiting" || view.state === "send_failed"}
                      testID={`qa-focus-card-${card.cardId}`}
                      theme={theme}
                      layout={layout}
                      hideActionBar
                      plainChrome
                      willSubmitWithComposer={willSubmitCardIds.has(card.cardId)}
                      onDraftChange={handleDraftChange}
                      onInputFocus={() => handleCardInputFocus(card.cardId, entry.topicId)}
                      onInputBlur={() => handleCardInputBlur(card.cardId)}
                    />
                  </View>
                );
              })}
            </View>
          );
        })}
        {/*
          R174 r3 regression #2: legacy pending choice cards not covered by any v3 topic/cardBinding stay visible
          in this same stream with the same ChoiceCardSurface draft form. They use the same draft store and the
          same bottom 发送; completion is persisted via the legacy choices RPC and becomes an in-place 已提交 card.
        */}
        {legacyVisibleCards.map(card => {
          const view = effectiveCardView(card);
          const measured = cardLayoutsRef.current[card.cardId];
          const submitted = view.state === "submitted" || view.state === "sending";
          const legacyTopicKey = `legacy:${card.cardId}`;
          return (
            <View
              key={`legacy-${card.cardId}`}
              testID={`qa-entry-${legacyTopicKey}`}
              onLayout={(event: any) => {
                const layoutValue = event?.nativeEvent?.layout;
                const y = Number(layoutValue?.y);
                const height = Number(layoutValue?.height);
                if (Number.isFinite(y) && Number.isFinite(height)) {
                  const prevEntry = entryOffsetsRef.current[legacyTopicKey];
                  entryOffsetsRef.current[legacyTopicKey] = { y, height };
                  maybeAutoPosition(false);
                  const target = focusedInputRef.current;
                  if (prevEntry && Math.abs(y - prevEntry.y) > 0.5 && target !== null && target !== "followup" && target.topicId === legacyTopicKey && shouldFollowContentGrowth({
                    hasFocusedInput: true,
                    keyboardHeight: keyboardHeightRef.current,
                    userDragging: userDraggingScrollRef.current,
                    userBrowsing: userBrowsingScrollRef.current,
                  })) {
                    scrollFocusedInputIntoView(true);
                  }
                }
              }}
              style={{ width: "100%", gap: compact ? 10 : 12, position: "relative" }}
            >
              <View style={{ minHeight: 20, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flex: 1, minWidth: 0 }}>{card.title ?? "旧版待确认"}</Text>
                {submitted ? (
                  <Text testID={`qa-entry-status-${legacyTopicKey}`} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>已提交</Text>
                ) : null}
              </View>
              <View
                ref={(node: any) => { if (node) cardDomRefsRef.current[card.cardId] = node; else delete cardDomRefsRef.current[card.cardId]; }}
                testID={`qa-focus-choices-${card.cardId}`}
                onLayout={(event: any) => {
                  const layoutValue = event?.nativeEvent?.layout;
                  const y = Number(layoutValue?.y);
                  const height = Number(layoutValue?.height);
                  if (Number.isFinite(y) && Number.isFinite(height) && height > 0) {
                    const previous = cardLayoutsRef.current[card.cardId];
                    cardLayoutsRef.current[card.cardId] = { y, height, topicId: legacyTopicKey };
                    if (card.cardId === allVisiblePending[0]?.cardId) maybeAutoPosition(false);
                    if (previous && height > previous.height + 0.5) {
                      const target = focusedInputRef.current;
                      if (target !== null && target !== "followup" && target.kind === "card" && target.cardId === card.cardId) {
                        userBrowsingScrollRef.current = false;
                        scrollFocusedInputIntoView(true);
                      }
                    } else if (previous && Math.abs(y - previous.y) > 0.5) {
                      const target = focusedInputRef.current;
                      if (target !== null && target !== "followup" && target.kind === "card" && target.cardId === card.cardId && shouldFollowContentGrowth({
                        hasFocusedInput: true,
                        keyboardHeight: keyboardHeightRef.current,
                        userDragging: userDraggingScrollRef.current,
                        userBrowsing: userBrowsingScrollRef.current,
                      })) {
                        scrollFocusedInputIntoView(true);
                      }
                    }
                  }
                }}
                style={{ width: "100%", gap: 8, ...(submitted && measured && measured.height > 0 ? { minHeight: measured.height } : {}) }}
              >
                <ChoiceCardSurface
                  agentId={resolvedAgentId}
                  hostId={hostId}
                  view={view}
                  interactive={view.state === "awaiting" || view.state === "send_failed"}
                  testID={`qa-focus-card-${card.cardId}`}
                  theme={theme}
                  layout={layout}
                  hideActionBar
                  plainChrome
                  willSubmitWithComposer={willSubmitCardIds.has(card.cardId)}
                  onDraftChange={handleDraftChange}
                  onInputFocus={() => handleCardInputFocus(card.cardId, legacyTopicKey)}
                  onInputBlur={() => handleCardInputBlur(card.cardId)}
                />
              </View>
            </View>
          );
        })}
        {/*
          R174 r4 #3: uncovered unread legacy qa-answers are first-class unfinished entries in the same curated
          stream. They share the open snapshot/retention, render question + answer + detail, and flip in place
          to 已读 on explicit ✓已读 or successful bottom send via the legacy qa-answers mark_read write-back.
        */}
        {legacyVisibleAnswerEntries.map(({ key, entry, answer, consumed }) => {
          const detail = typeof answer.detail === "string" ? answer.detail.trim() : "";
          const answerBody = detail.length > 0 ? `${answer.answer}\n\n---\n\n${detail}` : answer.answer;
          return (
            <View key={key} testID={`qa-entry-${key}`} style={{ width: "100%", gap: compact ? 10 : 12 }}>
              <View style={{ minHeight: 20, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flex: 1, minWidth: 0 }}>{entry.title}</Text>
                {consumed ? (
                  <Text testID={`qa-entry-status-${key}`} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>已读</Text>
                ) : null}
              </View>
              <View testID={`qa-legacy-answer-question-${answer.answerId}`} style={resolveUserBubbleStyle(theme, compact)}>
                <Text testID="qa-user-label" style={resolveUserBubbleLabelStyle(theme)}>我</Text>
                <Text selectable style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{answer.question}</Text>
              </View>
              <View testID={`qa-legacy-answer-body-${answer.answerId}`} style={{ width: "100%", minWidth: 0 }}>
                <Markdown>{answerBody}</Markdown>
              </View>
            </View>
          );
        })}
      </ScrollView>

      <View
        testID="qa-focus-toolbar"
        onLayout={(event: any) => beacon.reportLayout("qa-focus-toolbar", event?.nativeEvent?.layout ?? {})}
        style={{ borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.surface0, paddingHorizontal: paddingX, paddingTop: 10, paddingBottom: compact ? 12 : 10 }}
      >
        <View style={{ width: "100%", maxWidth, alignSelf: "center", gap: 6 }}>
          {annotationDraftsNow.length > 0 && annotationSession && annotationScope ? (
            <View testID="qa-focus-annotation-bar" style={{ width: "100%", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                testID="qa-focus-annotation-summary"
                accessibilityRole="button"
                accessibilityLabel={`批注草稿 ${annotationDraftsNow.length} 条，点击查看第一条`}
                onPress={() => { const first = annotationDraftsNow[0]; if (first) openAnnotationEditor(first.anchor, first); }}
                style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 36, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, flexShrink: 0 }}
              >
                <Icon name="MessageSquareText" size={15} color={c.accent} />
                <Text testID="qa-focus-annotation-count" style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, fontWeight: "600" }}>{`批注 · ${annotationDraftsNow.length}`}</Text>
              </Pressable>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1, minWidth: 0 }} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {annotationDraftsNow.map(note => (
                  <Pressable
                    key={note.id}
                    testID={`qa-focus-annotation-chip-${note.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`调整批注：${note.question}`}
                    onPress={() => openAnnotationEditor(note.anchor, note)}
                    hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                    style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 36, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, maxWidth: compact ? 190 : 260 }}
                  >
                    <Icon name="MessageSquarePlus" size={14} color={c.accent} />
                    <Text numberOfLines={1} style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, maxWidth: compact ? 150 : 220 }}>{note.question}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null}
          {annotationError ? (
            <Text testID="qa-focus-annotation-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{annotationError}</Text>
          ) : null}
          {/* v0.8.12 Plan A：仅当 items.length>0 才渲染 48px 缩略图条；0 图时 QaImageBar(showPicker=false) 返回 null（无占位 View）。
              选图入口内嵌到下方主输入行同一个圆角边框盒的输入框左侧（surface0 底色 + 浅灰细线图标）。 */}
          <QaImageBar images={qaImages} theme={theme} compact={compact} showPicker={false} />
          <View testID="qa-focus-followup-row" style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
            {!hasPending ? (
              <Pressable
                testID="qa-mark-read"
                accessibilityRole="button"
                accessibilityLabel="已读"
                disabled={readDisabled}
                onPress={markVisibleRead}
                style={({ pressed }: any) => ({
                  width: 64, minWidth: 64, minHeight: compact ? 44 : 40, paddingHorizontal: 0, flexShrink: 0,
                  borderRadius: 10, borderWidth: 1, borderColor: c.border,
                  backgroundColor: pressed ? c.surface1 : "transparent", justifyContent: "center", alignItems: "center", opacity: readDisabled ? 0.5 : 1,
                })}
              >
                <Text numberOfLines={1} style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{"✓ 已读"}</Text>
              </Pressable>
            ) : null}
            <View
              testID="qa-followup-composer-box"
              style={{
                flex: 1, minWidth: 0, flexDirection: "row", alignItems: "flex-end",
                borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0,
              }}
            >
              {composerSheetEnabled ? (
                <Pressable
                  testID="qa-image-add-button"
                  accessibilityRole="button"
                  accessibilityLabel="添加图片"
                  onPress={() => setComposerSheetOpen(true)}
                  style={{ width: 40, height: 40, minWidth: 40, minHeight: 40, borderRadius: 10, backgroundColor: c.surface0, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                >
                  <Icon name="ImagePlus" size={20} color={qaImages.items.length > 0 ? c.foreground : c.foregroundMuted} />
                </Pressable>
              ) : (
                <QaImagePickerButton images={qaImages} theme={theme} compact={compact} />
              )}
              {composerSheetEnabled ? (
                <Pressable
                  testID="qa-followup-input"
                  accessibilityRole="button"
                  accessibilityLabel="继续追问"
                  onPress={() => setComposerSheetOpen(true)}
                  style={{ flex: 1, minWidth: 0, minHeight: compact ? 44 : 40, justifyContent: "center", paddingHorizontal: compact ? 4 : 6, paddingVertical: compact ? 9 : 7 }}
                >
                  <Text numberOfLines={1} style={{ color: followText.trim().length > 0 ? c.foreground : c.foregroundMuted, fontSize: base, lineHeight: lineH }}>
                    {followText.trim().length > 0 ? followText : "继续追问…"}
                  </Text>
                </Pressable>
              ) : (
                <TextInput
                  ref={followAutosize.setRef}
                  testID="qa-followup-input"
                  accessibilityLabel="继续追问"
                  multiline
                  numberOfLines={1}
                  scrollEnabled={followAutosize.scrollEnabled}
                  onContentSizeChange={handleFollowupInputContentSizeChange}
                  onFocus={handleFollowupInputFocus}
                  onBlur={handleFollowupInputBlur}
                  value={followText}
                  onChangeText={(value: string) => {
                    const next = String(value ?? "");
                    followTextRef.current = next;
                    setFollowText(next);
                    const scrollComposer = () => followAutosize.scrollToEnd();
                    if (typeof (globalThis as any).requestAnimationFrame === "function") (globalThis as any).requestAnimationFrame(scrollComposer);
                    else setTimeout(scrollComposer, 0);
                  }}
                  editable={busy !== "send"}
                  placeholder="继续追问…"
                  placeholderTextColor={c.foregroundMuted}
                  maxLength={8000}
                  style={{
                    flex: 1, minWidth: 0, minHeight: compact ? 44 : 40, maxHeight: 120,
                    ...followAutosize.style,
                    color: c.foreground, fontSize: base, lineHeight: lineH, backgroundColor: "transparent",
                    borderWidth: 0, paddingHorizontal: compact ? 4 : 6, paddingVertical: compact ? 9 : 7,
                    // S-01：Web 聚焦不绘制浏览器默认方形黑框；外轮廓只由同一圆角 composer 边框盒承担。
                    ...(Platform.OS === "web" ? ({ outlineStyle: "none", outlineWidth: 0, outlineColor: "transparent", boxShadow: "none" } as any) : null),
                  }}
                />
              )}
            </View>
            <Pressable
              testID="qa-followup-send"
              accessibilityRole="button"
              accessibilityLabel="发送"
              accessibilityHint={sendDisabledReason}
              {...(Platform.OS === "web" && sendDisabledReason ? { "aria-description": sendDisabledReason } as any : {})}
              disabled={sendDisabled}
            onPress={() => { void sendBatch(); }}
              style={({ pressed }: any) => ({
                minWidth: compact ? 60 : 64, minHeight: compact ? 44 : 40, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, borderColor: c.accent,
                backgroundColor: pressed ? c.surface2 : c.accent, justifyContent: "center", alignItems: "center", opacity: sendDisabled ? 0.45 : 1, flexShrink: 0,
              })}
            >
              <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: lineH, fontWeight: "600" }}>发送</Text>
            </Pressable>
          </View>
          {renderPendingRecoveryBox()}
          {renderLateSettledNotice()}
          {error ? <Text testID="qa-focus-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{error}</Text> : null}
        </View>
      </View>

      {preview ? (
        <QaGalleryLightbox slides={preview.slides} initialKey={preview.initialKey} theme={theme} compact={compact} layout={layout} onClose={() => setPreview(null)} />
      ) : null}
      {composerSheetEnabled ? (
        <QaComposerSheet
          open={composerSheetOpen}
          onOpenChange={handleComposerSheetOpenChange}
          theme={theme}
          compact={compact}
          text={followText}
          resetSeq={composerResetSeq}
          onTextChange={(next: string) => {
            // v0.8.15 真机中文 IME：实时写 ref；仅空/非空切换（影响 sendDisabled）才刷新父渲染，
            // 拼音组合态期间绝不把受控 value 推回原生 TextInput（抽屉 TextInput 为非受控 defaultValue+稳定 key）。
            followTextRef.current = next;
            const wasEmpty = followText.trim().length === 0;
            const nowEmpty = next.trim().length === 0;
            if (wasEmpty !== nowEmpty) setFollowText(next);
          }}
          editable={busy !== "send"}
          onDone={() => handleComposerSheetOpenChange(false)}
          images={qaImages}
          annotationDrafts={annotationDraftsNow}
          onOpenAnnotation={annotationSession && annotationScope ? (note) => openAnnotationEditor(note.anchor, note) : undefined}
          annotationError={annotationError}
          error={error}
          pendingNotice={pendingNotice}
        />
      ) : null}
      {runtime && annotationSession && annotationScope ? (
        <EditorModal runtime={runtime} session={annotationSession} theme={theme} owner={QA_ANNOTATION_OWNER} hostToken={QA_ANNOTATION_OWNER} />
      ) : null}
    </View>
  );
  return focusScreen;
}
