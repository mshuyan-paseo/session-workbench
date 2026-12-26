import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { QA_MULTILINE_NATURAL_MAX_LINES, deriveMultilineInputScroll } from "../../shared/qa-stream.ts";

/**
 * R174 r3 audit #2: real DOM scrollHeight-driven multiline autosize shared by card note/text inputs and the
 * unified bottom composer. On web it measures the actual <textarea> content height:
 *   natural = scrollHeight + borders (box-sizing: border-box)
 *   height  = clamp(max(minHeight, natural), maxHeightPx ?? lineHeight*12 + vertical padding/borders)
 * <=12 lines grow naturally with the content (no inner scroll); >12 lines cap at ~12 lines, enable inner
 * overflow scrolling, and keep the caret/bottom in view while typing.
 * Native/structure environments without a DOM node fall back to the existing logical line prediction (never crash).
 */
export interface MultilineInputAutosizeOptions {
  value: string;
  platform?: string;
  compact?: boolean;
  lineHeight: number;
  minHeight: number;
  paddingVertical?: number;
  borderWidth?: number;
  maxLines?: number;
  maxHeightPx?: number;
  charsPerLine?: number;
  alwaysScrollableFallback?: boolean;
  /** Fixed bottom composer stays internally scrollable even on one line (independent bounded scroll). */
  alwaysScrollEnabled?: boolean;
  externalRef?: { current: any };
}

interface MeasuredInputBox {
  height: number;
  maxHeight: number;
  capped: boolean;
}

export function useMultilineInputAutosize(options: MultilineInputAutosizeOptions) {
  const {
    value, platform, compact = false, lineHeight, minHeight,
    paddingVertical = compact ? 8 : 6, borderWidth = 1,
    maxLines = QA_MULTILINE_NATURAL_MAX_LINES, maxHeightPx, charsPerLine,
    alwaysScrollableFallback = false, alwaysScrollEnabled = false, externalRef,
  } = options;
  const isWeb = platform === "web";
  const inputRef = useRef<any>(null);
  const [measured, setMeasured] = useState<MeasuredInputBox | null>(null);
  const fallback = deriveMultilineInputScroll(value, compact, charsPerLine);
  const fallbackMaxHeight = maxHeightPx ?? (lineHeight * maxLines + paddingVertical * 2 + borderWidth * 2);
  const fallbackScroll = alwaysScrollableFallback ? true : fallback.scrollEnabled;

  const setMeasuredIfChanged = useCallback((next: MeasuredInputBox) => {
    setMeasured(prev => (prev && Math.abs(prev.height - next.height) < 0.25 && Math.abs(prev.maxHeight - next.maxHeight) < 0.25 && prev.capped === next.capped ? prev : next));
  }, []);

  const setRef = useCallback((node: any) => {
    inputRef.current = node;
    if (externalRef) externalRef.current = node;
  }, [externalRef]);

  const measureDom = useCallback(() => {
    if (!isWeb) return;
    const el = inputRef.current;
    if (!el || typeof el.scrollHeight !== "number" || !el.style) return;
    const doc = el.ownerDocument;
    const cs = doc?.defaultView?.getComputedStyle ? doc.defaultView.getComputedStyle(el) : null;
    const px = (raw: string | undefined, fallbackValue: number): number => {
      const parsed = raw === undefined ? NaN : Number.parseFloat(raw);
      return Number.isFinite(parsed) ? parsed : fallbackValue;
    };
    const padTop = cs ? px(cs.paddingTop, paddingVertical) : paddingVertical;
    const padBottom = cs ? px(cs.paddingBottom, paddingVertical) : paddingVertical;
    const borderTop = cs ? px(cs.borderTopWidth, borderWidth) : borderWidth;
    const borderBottom = cs ? px(cs.borderBottomWidth, borderWidth) : borderWidth;
    const liveLineHeight = cs ? px(cs.lineHeight, lineHeight) : lineHeight;
    const borderY = borderTop + borderBottom;
    const maxHeight = maxHeightPx ?? (liveLineHeight * maxLines + padTop + padBottom + borderY);
    // Height 0 forces the textarea to report the full intrinsic content height through scrollHeight.
    el.style.boxSizing = "border-box";
    el.style.height = "0px";
    el.style.overflowY = "hidden";
    const contentHeight = el.scrollHeight;
    const natural = contentHeight + borderY;
    const capped = natural > maxHeight + 0.5;
    const scrollable = capped || alwaysScrollEnabled;
    const target = Math.max(minHeight, Math.min(natural, maxHeight));
    el.style.height = `${target}px`;
    el.style.overflowY = scrollable ? "auto" : "hidden";
    if (scrollable && doc && doc.activeElement === el) {
      // Keep the newest typed lines/caret visible inside the bounded box.
      el.scrollTop = contentHeight;
    }
    setMeasuredIfChanged({ height: target, maxHeight, capped });
  }, [isWeb, lineHeight, minHeight, paddingVertical, borderWidth, maxLines, maxHeightPx, alwaysScrollEnabled, setMeasuredIfChanged]);

  useLayoutEffect(() => {
    measureDom();
  }, [measureDom, value, compact, charsPerLine]);

  const onContentSizeChange = useCallback((first: any, second?: number) => {
    // RN native/plugin UI passes a TextInputContentSizeChangeEvent; the web DOM double may pass (width,height).
    let contentHeight: number;
    if (typeof first === "number") {
      contentHeight = Number(second);
    } else {
      const native = first?.nativeEvent ?? first;
      contentHeight = Number(native?.contentSize?.height ?? native?.height ?? first?.height);
    }
    if (!isWeb || !Number.isFinite(contentHeight) || contentHeight <= 0) return;
    const borderY = borderWidth * 2;
    const maxHeight = maxHeightPx ?? (lineHeight * maxLines + paddingVertical * 2 + borderY);
    const natural = contentHeight + borderY;
    const capped = natural > maxHeight + 0.5;
    const scrollable = capped || alwaysScrollEnabled;
    const target = Math.max(minHeight, Math.min(natural, maxHeight));
    const el = inputRef.current;
    if (el && typeof el.scrollHeight === "number" && el.style) {
      el.style.height = `${target}px`;
      el.style.overflowY = scrollable ? "auto" : "hidden";
      const doc = el.ownerDocument;
      if (scrollable && doc && doc.activeElement === el) el.scrollTop = el.scrollHeight;
    }
    setMeasuredIfChanged({ height: target, maxHeight, capped });
  }, [isWeb, lineHeight, paddingVertical, borderWidth, maxLines, maxHeightPx, minHeight, alwaysScrollEnabled, setMeasuredIfChanged]);

  const scrollToEnd = useCallback(() => {
    const el = inputRef.current;
    if (el && typeof el.scrollTop === "number") el.scrollTop = el.scrollHeight;
  }, []);

  const domStyle: Record<string, unknown> = isWeb && measured
    ? { height: measured.height, maxHeight: measured.maxHeight, overflowY: measured.capped || alwaysScrollEnabled ? "auto" : "hidden", resize: "none" }
    : { ...(fallbackScroll ? { maxHeight: fallbackMaxHeight } : {}), ...(isWeb ? { resize: "none" } : {}) };

  return {
    setRef,
    inputRef,
    scrollToEnd,
    onContentSizeChange,
    scrollEnabled: isWeb && measured ? (measured.capped || alwaysScrollEnabled) : fallbackScroll,
    domMeasured: isWeb && measured !== null,
    style: domStyle,
  };
}
