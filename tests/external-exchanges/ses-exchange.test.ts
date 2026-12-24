import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SESClient, SendBounceCommand, MessageRejected, SESServiceException } from "@aws-sdk/client-ses";
import { SesExchange } from "../../src/external-exchanges/ses-exchange.js";
import type { DSNEnvelopeSenderReportMessage } from "../../src/external-exchanges/provider-adapter.js";

const REPORT: DSNEnvelopeSenderReportMessage = {
  providerMessageId: "0100018abc-inbound",
  recipient: "user@customer.com",
  bounceSender: "MAILER-DAEMON@customer.com",
  status: "block_reject",
};

const ses = mockClient(SESClient);
const exchange = new SesExchange(new SESClient({ region: "eu-central-1" }));

describe("SesExchange.reportDSNFailureToEnvelopeSender", () => {
  beforeEach(() => {
    ses.reset();
  });

  it("refuses the original inbound message by its SES id and returns the id SES gave the DSN", async () => {
    ses.on(SendBounceCommand).resolves({ MessageId: "0100018def-dsn" });

    const result = await exchange.reportDSNFailureToEnvelopeSender(REPORT);

    expect(result._unsafeUnwrap()).toEqual({ sesDeliveryConfirmationMessageId: "0100018def-dsn" });
    expect(ses.commandCalls(SendBounceCommand)[0]!.args[0].input).toMatchObject({
      OriginalMessageId: "0100018abc-inbound",
      BounceSender: "MAILER-DAEMON@customer.com",
      BouncedRecipientInfoList: [{
        Recipient: "user@customer.com",
        RecipientDsnFields: { Action: "failed", Status: "5.7.1", DiagnosticCode: "smtp; 550 5.7.1 Message refused by recipient policy" },
      }],
    });
  });

  it.each([
    { status: "block_reject" as const },
    { status: "report_violation" as const },
  ])("explains a $status refusal in the DSN", async ({ status }) => {
    ses.on(SendBounceCommand).resolves({ MessageId: "0100018def-dsn" });

    await exchange.reportDSNFailureToEnvelopeSender({ ...REPORT, status });

    expect(ses.commandCalls(SendBounceCommand)[0]!.args[0].input.Explanation).toMatch(/\S/);
  });

  it("maps SES throttling to report_dsn_failure_throttled", async () => {
    const throttling = new SESServiceException({ name: "Throttling", $fault: "client", $metadata: {}, message: "Maximum sending rate exceeded." });
    ses.on(SendBounceCommand).rejects(throttling);

    const result = await exchange.reportDSNFailureToEnvelopeSender(REPORT);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "report_dsn_failure_throttled", cause: throttling });
  });

  it("maps MessageRejected (past the 24h window, or an id SES never received) to report_dsn_failure_rejected", async () => {
    const rejected = new MessageRejected({ $metadata: {}, message: "Message has expired." });
    ses.on(SendBounceCommand).rejects(rejected);

    const result = await exchange.reportDSNFailureToEnvelopeSender(REPORT);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "report_dsn_failure_rejected", cause: rejected });
  });

  it("maps any other failure to report_dsn_failure_failed", async () => {
    const failure = new Error("socket hang up");
    ses.on(SendBounceCommand).rejects(failure);

    const result = await exchange.reportDSNFailureToEnvelopeSender(REPORT);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "report_dsn_failure_failed", cause: failure });
  });
});
