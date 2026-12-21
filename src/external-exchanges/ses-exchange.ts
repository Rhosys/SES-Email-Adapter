import { SendBounceCommand, MessageRejected, SESServiceException } from "@aws-sdk/client-ses"
import type { SESClient } from "@aws-sdk/client-ses"
import { ok, err } from "../errors.js"
import type { Result } from "../errors.js"
import type { DSNEnvelopeSenderReportMessage, InboundExchangeAdapter, ReportSendingFailureError, ResponseFromEnvelopeSender } from "./provider-adapter.js"

const EXPLANATIONS: Record<"block_reject" | "report_violation", string> = {
  block_reject: "The recipient does not accept email from this sender.",
  report_violation: "The recipient refused this email and reported it as a policy violation.",
}

/** Mail SES received for us: SES accepted it with a 250, so a DSN through SendBounce is the only way to refuse it. */
export class SesExchange implements InboundExchangeAdapter {
  private readonly ses: SESClient

  constructor(ses: SESClient) {
    this.ses = ses
  }

  async reportDSNFailureToEnvelopeSender(report: DSNEnvelopeSenderReportMessage): Promise<Result<ResponseFromEnvelopeSender, ReportSendingFailureError>> {
    try {
      const result = await this.ses.send(new SendBounceCommand({
        OriginalMessageId: report.providerMessageId,
        BounceSender: report.bounceSender,
        Explanation: EXPLANATIONS[report.status],
        BouncedRecipientInfoList: [{
          Recipient: report.recipient,
          RecipientDsnFields: { Action: "failed", Status: "5.7.1", DiagnosticCode: "smtp; 550 5.7.1 Message refused by recipient policy" },
        }],
      }))
      return ok({ sesDeliveryConfirmationMessageId: result.MessageId ?? "" })
    } catch (e) {
      // SES v1 has no modelled throttling exception; SendBounce's 1 TPS limit surfaces as the "Throttling" error code.
      if (e instanceof SESServiceException && e.name === "Throttling") return err({ kind: "report_dsn_failure_throttled", cause: e })
      if (e instanceof MessageRejected) return err({ kind: "report_dsn_failure_rejected", cause: e })
      return err({ kind: "report_dsn_failure_failed", cause: e })
    }
  }
}
