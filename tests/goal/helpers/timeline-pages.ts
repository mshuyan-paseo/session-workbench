/**
 * R225 test-only adapter: production now consumes only the 0.23.0 timeline.pages() async iterable.
 * Many legacy fixtures still model the public host timeline as a single/looping `refetch()` fake.
 * Attach a pages() generator on the same object (preserving later monkeypatches of `.refetch`) so
 * existing protection/budget tests exercise the real pages() production path without a second
 * production fallback branch.
 */
export function withPages(timeline: any): any {
  if (typeof timeline.pages === "function") return timeline;
  timeline.pages = async function* pages(options: any = {}) {
    let direction = options.direction ?? "tail";
    let cursor = options.cursor;
    for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
      const page = await timeline.refetch({ ...options, direction, ...(cursor ? { cursor } : {}) });
      yield page;
      const payload = page?.payload ?? page;
      if (!payload || payload.error || payload.hasOlder !== true) return;
      if (!payload.startCursor || typeof payload.startCursor !== "object") {
        throw new Error("timeline page cursor missing while hasOlder=true");
      }
      cursor = payload.startCursor;
      direction = "before";
    }
    throw new Error("timeline pages guard exceeded");
  };
  return timeline;
}
