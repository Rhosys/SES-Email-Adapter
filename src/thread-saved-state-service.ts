import type { AnySignal, Thread } from "./types/index.js";
import { isEmailSignal } from "./types/index.js";
import type { Account } from "./types/index.js";
import type { DbError, Result } from "./errors.js";
import { ok, err, dbError } from "./errors.js";
import type { Logger } from "./logger.js";
import type { SavedStateUpdate } from "./database/thread-database.js";
import { resolveRetention, retentionAfterUnsave, retentionToS3Tag } from "./retention.js";
import type { RetentionDuration } from "./retention.js";

export interface IThreadSavedStateThreadDb {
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

// Past this many signals the cascade is too much work to run inside a request (it makes one S3 tag call
// per object and one DynamoDB write per signal, in series).
const MAX_SIGNALS_BEFORE_ASYNC_WARNING = 3;

/**
 * Applies a thread's save/unsave to everything under it, inline in the request: the extracted content
 * (attachments, inline images, the sanitized display copy) that carries its own S3 lifecycle tag, then every
 * signal (which mirrors the thread so DynamoDB never expires a signal out from under a live thread), and the
 * thread item LAST. The thread's `saved` flag is the commit marker: any failure earlier returns an error with
 * the thread untouched, so a retry redoes the whole (idempotent) job.
 */
export class ThreadSavedStateService {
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

  async apply(thread: Thread, saved: boolean): Promise<Result<void, DbError>> {
    const { accountId } = thread;
    const threadId = thread.id;

    // The thread flag is written last, so equal means a previous call already finished.
    if ((thread.saved === true) === saved) return ok(undefined);

    let accountRetention: RetentionDuration | undefined;
    if (!saved) {
      const accountResult = await this.accountDb.getAccount(accountId);
      if (accountResult.isErr()) return err(accountResult.error);
      accountRetention = accountResult.value?.retentionDuration;
    }

    const signalsResult = await this.threadDb.listAllThreadSignals(accountId, threadId);
    if (signalsResult.isErr()) return err(signalsResult.error);
    const signals = signalsResult.value;

    if (signals.length > MAX_SIGNALS_BEFORE_ASYNC_WARNING) {
      this.logger.reportToDevTeam(
        `Thread saved-state change touched ${signals.length} signals inline in the PATCH request. This cascade (one S3 tag call per attachment plus one DynamoDB write per signal, in series) is only safe for small threads — move it to an async job before threads of this size become common.`,
        { code: "thread_saved_state.inline_cascade_large", accountId, threadId, saved, signalCount: signals.length },
      );
    }

    // Extracted content is tagged at upload from the system default retention, independent of account
    // config (see the processor), so unsaving restores that same tag rather than one derived from the account.
    const contentTag = saved ? null : retentionToS3Tag(resolveRetention({}, null));
    try {
      for (const signal of signals) {
        for (const key of extractedContentKeys(signal)) await this.contentStore.setRetentionTag(key, contentTag);
      }
    } catch (e) {
      return err(dbError(e));
    }

    for (const signal of signals) {
      // Signals that never carried a retention (drafts) never had a ttl — unsaving only clears the flag.
      const update = saved || signal.retentionDuration
        ? this.buildUpdate(saved, accountRetention, signal.createdAt)
        : { saved: false as const };
      const signalWrite = await this.threadDb.setSignalSavedState(accountId, signal.signalLookupId, update);
      if (signalWrite.isErr()) return err(signalWrite.error);
    }

    const threadWrite = await this.threadDb.setThreadSavedState(accountId, threadId, this.buildUpdate(saved, accountRetention, thread.createdAt));
    if (threadWrite.isErr()) return err(threadWrite.error);

    this.logger.info("Thread saved-state applied.", { code: "thread_saved_state.applied", accountId, threadId, saved, signalCount: signals.length });
    return ok(undefined);
  }

  private buildUpdate(saved: boolean, accountRetention: RetentionDuration | undefined, createdAt: string): SavedStateUpdate {
    if (saved) return { saved: true };
    return { saved: false, retention: retentionAfterUnsave(accountRetention, createdAt) };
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
