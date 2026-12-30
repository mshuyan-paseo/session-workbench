import React from "react";
import { ScrollView, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { QaRenderedBlock } from "../../shared/qa-contract.ts";
import { QaImage } from "./qa-image.tsx";

/**
 * R257: round-body unit grouping for QA focus screens.
 * Consecutive `kind:"image" && display==="strip"` blocks render as ONE horizontally scrollable
 * thumbnail row (`qa-round-image-strip`, chat-aligned 88×64 desktop / 72×56 compact tiles).
 * `display !== "strip"` (inline big image or user attachment) stays an independent full-width
 * adaptive rounded image rendered by QaImage. Original block indexes are preserved so gallery
 * slides / qaImageCacheKeyOf stay exact.
 */
export type QaImageBlock = Extract<QaRenderedBlock, { kind: "image" }>;

export interface QaRoundImageStripItem {
  readonly block: QaImageBlock;
  readonly index: number;
}

export type QaRoundRenderUnit =
  | { readonly kind: "block"; readonly block: QaRenderedBlock; readonly index: number }
  | { readonly kind: "image_strip"; readonly items: readonly QaRoundImageStripItem[] };

export function groupQaRoundRenderUnits(blocks: readonly QaRenderedBlock[] | null | undefined): QaRoundRenderUnit[] {
  const units: QaRoundRenderUnit[] = [];
  if (!Array.isArray(blocks)) return units;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block && block.kind === "image" && block.display === "strip") {
      const items: QaRoundImageStripItem[] = [{ block, index: i }];
      while (i + 1 < blocks.length) {
        const next = blocks[i + 1]!;
        if (!next || next.kind !== "image" || next.display !== "strip") break;
        i += 1;
        items.push({ block: next, index: i });
      }
      units.push({ kind: "image_strip", items });
    } else if (block) {
      units.push({ kind: "block", block, index: i });
    }
  }
  return units;
}

export interface QaRoundImageStripProps {
  agentId: string;
  topicId: string;
  turnId: string;
  items: readonly QaRoundImageStripItem[];
  theme: PluginTheme;
  compact?: boolean;
  onOpen: (blockIndex: number) => void;
}

export function QaRoundImageStrip({ agentId, topicId, turnId, items, theme, compact, onOpen }: QaRoundImageStripProps) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      testID="qa-round-image-strip"
      accessibilityLabel="问答附图条"
      style={{ marginTop: 2, maxWidth: "100%", width: "100%", flexGrow: 0, alignSelf: "stretch" }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      {items.map(item => (
        <View key={`${turnId}-${item.index}`} testID={`qa-round-image-strip-item-${item.index}`} style={{ flexShrink: 0 }}>
          <QaImage
            agentId={agentId}
            topicId={topicId}
            turnId={turnId}
            blockIndex={item.index}
            alt={item.block.alt}
            {...(item.block.fileName ? { fileName: item.block.fileName } : {})}
            theme={theme}
            compact={compact}
            display="strip"
            onOpen={() => onOpen(item.index)}
          />
        </View>
      ))}
    </ScrollView>
  );
}
