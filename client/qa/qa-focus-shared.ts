/**
 * R210 follow-up: in real react-native-web the ref of <ScrollView> is an imperative wrapper
 * (typically {scrollTo, scrollToEnd, getScrollableNode, getNativeScrollRef}), not the DOM node.
 * Resolve the actual scrollable element explicitly before reading live geometry. Structural /
 * native hosts may return nothing at all, in which case callers keep their no-DOM fallback.
 */
export function isDomScrollNode(element: any): boolean {
  return !!element
    && typeof element.getBoundingClientRect === "function"
    && typeof element.scrollTop === "number";
}

/**
 * Resolution order (pure, defensive for host wrappers):
 *  1) the ref itself is already a DOM scroll node;
 *  2) wrapper.getScrollableNode() returns DOM node;
 *  3) wrapper.getNativeScrollRef() returns DOM node;
 *  4) from childHintEl (card DOM / activeElement) walk parentElement upward to the nearest DOM
 *     node that is actually scrollable in Y (computed overflow-y auto/scroll/overlay or overflow
 *     content). This also supports the extreme compatibility case where a wrapper has none of the
 *     getter methods at all.
 */
export function resolveDomScrollElement(scroll: any, childHintEl?: any): any | null {
  if (isDomScrollNode(scroll)) return scroll;
  for (const method of ["getScrollableNode", "getNativeScrollRef"] as const) {
    try {
      if (typeof scroll?.[method] === "function") {
        const candidate = scroll[method]();
        if (isDomScrollNode(candidate)) return candidate;
      }
    } catch { /* incompatible host wrapper: continue with next strategy */ }
  }
  let parent = childHintEl && typeof childHintEl === "object" ? childHintEl.parentElement : null;
  while (parent) {
    if (isDomScrollNode(parent)) {
      let scrollable = false;
      try {
        const view = parent.ownerDocument?.defaultView;
        const computed = typeof view?.getComputedStyle === "function" ? view.getComputedStyle(parent) : null;
        scrollable = computed?.overflowY === "auto" || computed?.overflowY === "scroll" || computed?.overflowY === "overlay";
      } catch { /* ignore */ }
      try {
        const sh = Number(parent.scrollHeight);
        const ch = Number(parent.clientHeight);
        scrollable = scrollable || (Number.isFinite(sh) && Number.isFinite(ch) && sh > ch + 1);
      } catch { /* ignore */ }
      if (scrollable) return parent;
    }
    parent = parent.parentElement;
  }
  return null;
}

/**
 * R210: prefer the RN ScrollView handle's scrollTo({x,y,animated}); only when that method is
 * absent fall back to the resolved DOM element's native scrollTo or direct scrollTop assignment.
 */
export function scrollToY(scroll: any, domScroll: any, desiredY: number, animated = true): void {
  if (typeof scroll?.scrollTo === "function") {
    scroll.scrollTo({ x: 0, y: desiredY, animated });
    return;
  }
  if (!domScroll) return;
  if (typeof domScroll.scrollTo === "function") {
    try {
      domScroll.scrollTo({ left: 0, top: desiredY, behavior: animated ? "smooth" : "auto" });
      return;
    } catch { /* fall through to direct assignment */ }
  }
  domScroll.scrollTop = desiredY;
}
