import { useEffect, useMemo, useState } from "react";
import { Icon, ComposerPill, type PluginIconProps } from "@getpaseo/plugin/client/ui";
import { useAgent, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { QA_FOCUS_SCREEN_ID, QA_TOPICS_METADATA_KEY, parseQaDocStrict, type QaDoc } from "../../shared/qa-contract.ts";
import { deriveUnifiedQaInbox } from "./qa-model.ts";

function useQaDoc(agentId: string): { doc: QaDoc | null; rawPresent: boolean; metadata: Record<string, unknown> | undefined } {
  const metadata = useAgent(agentId, (agent: any) => agent?.metadata) as Record<string, unknown> | undefined;
  const raw = metadata?.[QA_TOPICS_METADATA_KEY];
  const rawPresent = raw !== undefined && raw !== null;
  const doc = useMemo(() => (raw === undefined || raw === null ? null : parseQaDocStrict(raw, agentId)), [raw, agentId]);
  return { doc, rawPresent, metadata };
}

function useQaNow(doc: QaDoc | null): number {
  const [now, setNow] = useState(() => Date.now());
  const earliest = doc?.review.earliestExpiresAt ?? null;
  const updatedAt = doc?.updatedAt ?? 0;
  useEffect(() => {
    setNow(Date.now());
    if (earliest === null) return undefined;
    const delay = earliest - Date.now();
    if (delay <= 0) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(delay + 10, 2_147_483_000));
    return () => clearTimeout(timer);
  }, [earliest, updatedAt]);
  return now;
}

/**
 * R174/R175 one-step curated inbox pill.
 * A single press opens the full-screen focus stream directly — there is no secondary popover list,
 * no "已处理（最近 10 条）" drawer and no Command Center history entry. The pill still reuses only
 * the official ComposerPill and keeps R158: when pending + unread are both zero it hides itself.
 */
export function QaInboxPill({ agentId, openScreen, theme }: PluginComposerPillItemProps) {
  const { doc, metadata } = useQaDoc(agentId);
  const now = useQaNow(doc);
  const view = useMemo(() => deriveUnifiedQaInbox(metadata, agentId, doc, now), [metadata, agentId, doc, now]);
  const hasPending = view.active.some(entry => entry.pending);
  const activeCount = view.active.length;
  const color = hasPending ? theme.colors.statusWarning : theme.colors.accent;
  const icon = useMemo(() => {
    function QaInboxIcon({ size }: PluginIconProps) {
      return <Icon name="MessageSquareText" size={size} color={color} />;
    }
    return QaInboxIcon;
  }, [color]);
  if ((!doc && !metadata) || (doc && doc.archivedAt !== null)) return null;
  if (activeCount === 0) return null;
  const label = `问答 · ${activeCount}`;
  return (
    <ComposerPill
      icon={icon}
      title={label}
      label={label}
      onPress={() => {
        try {
          // R174 direct one-step navigation. Legacy callers may still pass topicId inside params to
          // deep-link one curated entry; the default pill always opens the unified stream.
          openScreen({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId } });
        } catch { /* host without screen navigation: never fall back to a secondary popup */ }
      }}
    />
  );
}
