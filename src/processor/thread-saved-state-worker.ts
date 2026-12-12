import { DateTime } from "luxon";
import type { AnySignal, Thread } from "../types/index.js";
import { isEmailSignal } from "../types/index.js";
import type { Account } from "../types/index.js";
import type { DbError, Result } from "../errors.js";
import { ok, err } from "../errors.js";
import type { Logger } from "../logger.js";
import type { SavedStateUpdate } from "../database/thread-database.js";
import { resolveRetention, retentionToS3Tag, retentionTtl } from "./retention.js";
import type { RetentionDuration } from "./retention.js";

export interface ThreadSavedStatePayload {
  accountId: string;
  threadId: string;
  /** The target state: true pins the thread and everything under it; false returns it to normal retention. */
  saved: boolean;
}

export interface IThreadSavedStateThreadDb {
  getThread(accountId: string, threadId: string): Promise<Result<Thread | null, DbError>>;
  listAllThreadSignals(accountId: string, threadId: string): Promise<Result<AnySignal[], DbError>>;
  setThreadSavedState(accountId: string, threadId: string, update: SavedStateUpdate): Promise<Result<void, DbError>>;
  setSignalSavedState(accountId: string, signalLookupId: string, update: SavedStateUpdate): Promise<Result<void, DbError>>;
}

export interface IThreadSavedStateAccountDb {
  getAccount(accountId: string): Promise<Result<Account | null, DbError>>;
}

export interface IThreadSavedStateContentStore {
  setRetentionTag(s3Key: string, retentionTag: string | null): Promise<void>;
}

// An unsaved thread never lands closer than this to expiry — a thread that sat saved for years would
// otherwise come back with a ttl already in the past and be swept almost immediately.
const MIN_TTL_AFTER_UNSAVE_SECONDS = 30 * 24 * 60 * 60;

/**
 * Applies a thread's save/unsave to everything under it: the thread item, every signal (which mirrors
 * the thread so DynamoDB never expires a signal out from under a live thread), and the extracted
 * content (attachments, inline images, the sanitized display copy) that carries its own S3 lifecycle tag.
 * Every step is idempotent, so a retry after a partial failure converges.
 */
export class ThreadSavedStateWorker {
  private readonly threadDb: IThreadSavedStateThreadDb;
  private readonly accountDb: IThreadSavedStateAccountDb;
  private readonly contentStore: IThreadSavedStateContentStore;
  private readonly logger: Logger;

  constructor(deps: { threadDb: IThreadSavedStateThreadDb; accountDb: IThreadSavedStateAccountDb; contentStore: IThreadSavedStateContentStore; logger: Logger }) {
    this.threadDb = deps.threadDb;
    this.accountDb = deps.accountDb;
    this.contentStore = deps.contentStore;
    this.logger = deps.logger;
  }

  async process(payload: ThreadSavedStatePayload): Promise<Result<void, DbError>> {
    const { accountId, threadId, saved } = payload;
    this.logger.info("Thread saved-state: processing", { code: "thread_saved_state.start", accountId, threadId, saved });

    const threadResult = await this.threadDb.getThread(accountId, threadId);
    if (threadResult.isErr()) return err(threadResult.error);
    const thread = threadResult.value;
    if (!thread) {
      this.logger.track("Thread saved-state: thread no longer exists — discarding.", { code: "thread_saved_state.thread_missing", accountId, threadId });
      return ok(undefined);
    }

    // A later toggle may already have superseded this message. The thread's own flag is the source of
    // truth — applying a stale target would undo the newer request.
    if ((thread.saved === true) !== saved) {
      this.logger.track("Thread saved-state: thread's current state no longer matches this message — discarding as stale.", { code: "thread_saved_state.stale", accountId, threadId, saved });
      return ok(undefined);
    }

    let resolved: RetentionDuration | undefined;
    if (!saved) {
      // Unsave restores the account's CURRENT retention, not whatever the thread last recorded: a saved
      // thread is exactly the kind that stopped receiving mail, so its stored duration may be long stale.
      const accountResult = await this.accountDb.getAccount(accountId);
      if (accountResult.isErr()) return err(accountResult.error);
      resolved = resolveRetention({ ...(accountResult.value?.retentionDuration ? { retentionDuration: accountResult.value.retentionDuration } : {}) }, null);
    }

    const threadUpdate = this.buildUpdate(saved, resolved, thread.createdAt);
    const threadWrite = await this.threadDb.setThreadSavedState(accountId, threadId, threadUpdate);
    if (threadWrite.isErr()) return err(threadWrite.error);

    const signalsResult = await this.threadDb.listAllThreadSignals(accountId, threadId);
    if (signalsResult.isErr()) return err(signalsResult.error);

    // Extracted content is tagged at upload from the system default retention, independent of account
    // config (see the processor), so unsaving restores that same tag rather than one derived from `resolved`.
    const restoredContentTag = saved ? null : retentionToS3Tag(resolveRetention({}, null));

    for (const signal of signalsResult.value) {
      // Signals that never carried a retention (drafts) never had a ttl — unsaving only clears the flag.
      const update = saved || signal.retentionDuration
        ? this.buildUpdate(saved, resolved, signal.createdAt)
        : { saved: false as const };
      const signalWrite = await this.threadDb.setSignalSavedState(accountId, signal.signalLookupId, update);
      if (signalWrite.isErr()) return err(signalWrite.error);

      for (const key of extractedContentKeys(signal)) {
        await this.contentStore.setRetentionTag(key, restoredContentTag);
      }
    }

    this.logger.info("Thread saved-state: applied", { code: "thread_saved_state.applied", accountId, threadId, saved, signalCount: signalsResult.value.length });
    return ok(undefined);
  }

  private buildUpdate(saved: boolean, resolved: RetentionDuration | undefined, createdAt: string): SavedStateUpdate {
    if (saved || resolved === undefined) return { saved: true };
    const derived = retentionTtl(resolved, createdAt);
    const floor = Math.floor(DateTime.utc().toSeconds()) + MIN_TTL_AFTER_UNSAVE_SECONDS;
    return { saved: false, retention: { retentionDuration: resolved, ttl: derived === undefined ? undefined : Math.max(derived, floor) } };
  }
}

/** Every extracted-content object a signal owns: attachments, inline images, and the sanitized raw-display copy. */
function extractedContentKeys(signal: AnySignal): string[] {
  if (!isEmailSignal(signal)) return [];
  const keys = [
    ...(signal.data.attachments ?? []).map(a => a.s3Key),
    ...("inlineImages" in signal.data ? (signal.data.inlineImages ?? []).map(i => i.s3Key) : []),
  ];
  // Only inbound mail goes through the sanitizer, which writes the display copy at this deterministic key.
  if (signal.source !== "user") keys.push(`content/accounts/${signal.accountId}/extracted/${signal.signalLookupId}/raw-display.eml`);
  return keys;
}
