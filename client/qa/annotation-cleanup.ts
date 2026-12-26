import type { AnnotationSession } from "../annotations/sessions.ts";

/**
 * SW v0.8.5 r3 F-242-R2-01 + S-02.
 *
 * A sent annotation can only be removed by its host-conditional identity: id + the exact revision
 * that was serialized into the outgoing follow-up. The host AnnotationStore.remove(scope, id,
 * revision) is already a compare-and-swap (revision is the expectedRevision; a newer remote revision
 * is rejected without deleting it). We deliberately never call scope-wide clear(): a local mirror can
 * be stale while another window/session revision or draft is already persisted on the host.
 *
 * Every sent snapshot is attempted independently. A stale/removed/conflicted note is recorded in
 * `skipped` and the loop continues with the remaining sent notes, so one concurrent edit never blocks
 * cleanup of the other unchanged drafts. This function never throws for a per-note failure.
 */
export interface SentAnnotationSnapshot {
  id: string;
  revision: number;
  question: string;
}

export interface SkippedAnnotationCleanup extends SentAnnotationSnapshot {
  reason: string;
}

export interface AnnotationCleanupResult {
  removed: SentAnnotationSnapshot[];
  skipped: SkippedAnnotationCleanup[];
}

type ConditionalAnnotationRemover = Pick<AnnotationSession, "remove">;

export async function cleanupSentAnnotationSnapshots(
  session: ConditionalAnnotationRemover,
  snapshots: readonly SentAnnotationSnapshot[],
): Promise<AnnotationCleanupResult> {
  const removed: SentAnnotationSnapshot[] = [];
  const skipped: SkippedAnnotationCleanup[] = [];
  for (const sent of snapshots) {
    try {
      // HostSession.remove forwards this revision to the host store as the expectedRevision guard.
      await session.remove(sent.id, sent.revision);
      removed.push({ id: sent.id, revision: sent.revision, question: sent.question });
    } catch (error) {
      skipped.push({
        id: sent.id, revision: sent.revision, question: sent.question,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { removed, skipped };
}
