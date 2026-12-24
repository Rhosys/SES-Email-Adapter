import { createHash } from "node:crypto"

import { SQSClient, SendMessageCommand, SendMessageBatchCommand } from "@aws-sdk/client-sqs"
import { ok, err, dbError } from "../errors.js"
import type { DbError, Result } from "../errors.js"
import type { ReportDSNFailureToEnvelopeSenderPayload, SqsMessageType } from "../types/index.js"
import type { Logger } from "../logger.js"

const QUEUE_URL = process.env["SIGNAL_QUEUE_URL"]!
const LONG_POLLER_QUEUE_URL = process.env["LONG_POLLER_QUEUE_URL"]!
const REPORT_DSN_FAILURE_QUEUE_URL = process.env["REPORT_DSN_FAILURE_QUEUE_URL"]!

const sqs = new SQSClient({})

// SQS hard limits
const MAX_BATCH_ENTRIES = 10
const MAX_BATCH_BYTES = 256 * 1024

export class SignalQueue {
  private readonly logger: Logger

  constructor(logger: Logger) {
    this.logger = logger
  }

  async send(messageType: SqsMessageType, payload: unknown, options?: { delaySeconds?: number }): Promise<Result<void, DbError>> {
    try {
      await sqs.send(new SendMessageCommand({
        QueueUrl: QUEUE_URL,
        MessageBody: JSON.stringify(payload),
        ...(options?.delaySeconds ? { DelaySeconds: options.delaySeconds } : {}),
        MessageAttributes: {
          messageType: { DataType: "String", StringValue: messageType },
        },
      }))
      return ok(undefined)
    } catch (e) {
      this.logger.warn("SignalQueue: send failed", { code: "signal_queue.send_failed", messageType, error: e })
      return err(dbError(e))
    }
  }

  async sendToLongPoller(messageType: SqsMessageType, payload: unknown): Promise<Result<void, DbError>> {
    try {
      await sqs.send(new SendMessageCommand({
        QueueUrl: LONG_POLLER_QUEUE_URL,
        MessageBody: JSON.stringify(payload),
        MessageAttributes: {
          messageType: { DataType: "String", StringValue: messageType },
        },
      }))
      return ok(undefined)
    } catch (e) {
      this.logger.warn("SignalQueue: sendToLongPoller failed", { code: "signal_queue.send_long_poller_failed", messageType, error: e })
      return err(dbError(e))
    }
  }

  async sendToReportDSNFailureQueue(payload: ReportDSNFailureToEnvelopeSenderPayload): Promise<Result<void, DbError>> {
    const messageType: SqsMessageType = "report_dsn_failure_to_envelope_sender"
    try {
      await sqs.send(new SendMessageCommand({
        QueueUrl: REPORT_DSN_FAILURE_QUEUE_URL,
        MessageBody: JSON.stringify(payload),
        MessageAttributes: {
          messageType: { DataType: "String", StringValue: messageType },
        },
      }))
      return ok(undefined)
    } catch (e) {
      this.logger.warn("SignalQueue: sendToReportDSNFailureQueue failed", { code: "signal_queue.send_report_dsn_failure_failed", payload, error: e })
      return err(dbError(e))
    }
  }

  async sendBatch(messageType: SqsMessageType, entries: Array<{ id: string; payload: unknown }>): Promise<Result<void, DbError>> {
    if (entries.length === 0) return ok(undefined)

    const chunks = chunkEntries(messageType, entries)

    for (const chunk of chunks) {
      try {
        const result = await sqs.send(new SendMessageBatchCommand({
          QueueUrl: QUEUE_URL,
          Entries: chunk.map((e, i) => ({
            Id: sqsSafeId(e.id, i),
            MessageBody: JSON.stringify(e.payload),
            MessageAttributes: {
              messageType: { DataType: "String", StringValue: messageType },
            },
          })),
        }))

        const failed = result.Failed ?? []
        if (failed.length > 0) {
          this.logger.warn("SignalQueue: partial batch failure", { code: "signal_queue.batch_partial_failure", messageType, failedCount: failed.length, failed })
          return err(dbError({ message: `SQS batch: ${failed.length} messages failed`, failed }))
        }
      } catch (e) {
        this.logger.warn("SignalQueue: sendBatch failed", { code: "signal_queue.batch_failed", messageType, chunkSize: chunk.length, error: e })
        return err(dbError(e))
      }
    }

    return ok(undefined)
  }
}

// SQS batch entry ids must be alphanumeric/hyphen/underscore and at most 80 characters, but callers'
// ids (e.g. notificationId) are not guaranteed to satisfy either constraint, so derive a safe id here.
// The index prefix keeps it unique within a single SendMessageBatch call even if hashes collide.
function sqsSafeId(id: string, index: number): string {
  return `${index}-${createHash("sha256").update(id).digest("base64url")}`
}

function chunkEntries(messageType: SqsMessageType, entries: Array<{ id: string; payload: unknown }>): Array<Array<{ id: string; payload: unknown }>> {
  const chunks: Array<Array<{ id: string; payload: unknown }>> = []
  let currentChunk: Array<{ id: string; payload: unknown }> = []
  let currentBytes = 0

  for (const entry of entries) {
    const body = JSON.stringify(entry.payload)
    // Approximate per-entry size: body + message attributes + overhead
    const entryBytes = Buffer.byteLength(body, "utf8") + Buffer.byteLength(messageType, "utf8") + 200

    if (currentChunk.length >= MAX_BATCH_ENTRIES || (currentBytes + entryBytes > MAX_BATCH_BYTES && currentChunk.length > 0)) {
      chunks.push(currentChunk)
      currentChunk = []
      currentBytes = 0
    }

    currentChunk.push(entry)
    currentBytes += entryBytes
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk)
  }

  return chunks
}
