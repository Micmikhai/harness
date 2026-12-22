/* ==========================================================================
   UNDO  (src/agent/undo.ts)
   Before edit/write changes a file, the loop saves a snapshot of that file
   (its bytes as base64, tagged with the turn's id). /undo finds the newest
   turn with un-restored snapshots and puts every touched file back the way
   it was at the start of that turn:

   - file existed before  -> write the saved bytes back
   - file was newly created -> delete it

   If a file was edited several times in one turn, the earliest snapshot for
   that file is the one that counts, because it is the state before the turn.
   Calling /undo again rolls back the turn before that one, and so on.
   ========================================================================== */

import { readFile, rm, writeFile } from "node:fs/promises";
import type { SessionStore, SnapshotRow } from "../session/store.ts";

export interface UndoResult {
  turnId: string;
  /** Files whose old contents were written back. */
  restored: string[];
  /** Files that did not exist before the turn and were deleted. */
  deleted: string[];
  /** Files that could not be restored, with the reason. */
  failed: { path: string; message: string }[];
}

export async function undoLastTurn(store: SessionStore, sessionId: string): Promise<UndoResult | null> {
  const turnId = store.latestUndoableTurn(sessionId);
  if (!turnId) return null;

  const snapshots = store.snapshotsForTurn(sessionId, turnId);
  if (snapshots.length === 0) return null;

  // First snapshot per path = the state at the start of this turn.
  const firstByPath = new Map<string, SnapshotRow>();
  for (const snapshot of snapshots) {
    if (!firstByPath.has(snapshot.path)) firstByPath.set(snapshot.path, snapshot);
  }

  const restored: string[] = [];
  const deleted: string[] = [];
  const failed: { path: string; message: string }[] = [];
  const handledIds: number[] = [];

  for (const snapshot of firstByPath.values()) {
    try {
      if (snapshot.existed) {
        const bytes = Buffer.from(snapshot.beforeData ?? "", "base64");
        await writeFile(snapshot.path, bytes);
        restored.push(snapshot.path);
      } else {
        // Only delete if it is still a file on disk.
        try {
          await readFile(snapshot.path);
          await rm(snapshot.path, { force: true });
          deleted.push(snapshot.path);
        } catch {
          // already gone: nothing to delete
        }
      }
      // Mark every snapshot for this path as restored once the file is fixed.
      for (const candidate of snapshots) {
        if (candidate.path === snapshot.path) handledIds.push(candidate.id);
      }
    } catch (error) {
      failed.push({ path: snapshot.path, message: error instanceof Error ? error.message : String(error) });
    }
  }

  if (handledIds.length > 0) store.markSnapshotsRestored(handledIds);
  return { turnId, restored, deleted, failed };
}
