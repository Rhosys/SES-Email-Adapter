import type { DbError, Result } from "../errors.js";
import type { Logger } from "../logger.js";
import type { SideEffectPayload } from "./incoming-email-processor.js";
import type { SignalQueue } from "../messaging/signal-queue.js";
import type { ReportDSNFailureToEnvelopeSenderPayload } from "../types/index.js";

export class SqsDispatcher {
  private readonly queue: SignalQueue;
  private readonly logger: Logger;

  constructor(queue: SignalQueue, logger: Logger) {
    this.queue = queue;
    this.logger = logger;
  }

  async sendMessage(payload: SideEffectPayload): Promise<Result<void, DbError>> {
    this.logger.trackPoint("sqs_send_start");
    const result = await this.queue.send("side_effect", payload);
    if (result.isOk()) {
      this.logger.trackPoint("sqs_send_complete");
    }
    return result;
  }

  async sendReportDSNFailure(payload: ReportDSNFailureToEnvelopeSenderPayload): Promise<Result<void, DbError>> {
    return this.queue.sendToReportDSNFailureQueue(payload);
  }
}
