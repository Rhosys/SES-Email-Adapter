import { describe, it, expect, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DateTime } from "luxon";
import { SESClient } from "@aws-sdk/client-ses";
import { ok, err, dbError } from "../../src/errors.js";
import { ReportDSNFailureToEnvelopeSenderWorker } from "../../src/processor/report-dsn-failure-to-envelope-sender-worker.js";
import { SesExchange } from "../../src/external-exchanges/ses-exchange.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { ExchangesDatabase } from "../../src/database/exchanges-database.js";
import type { ReportSendingFailureError } from "../../src/external-exchanges/provider-adapter.js";
import type { Alias, ExternalMailExchange, ReportDSNFailureToEnvelopeSenderPayload } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import { makeMockAdapters } from "../helpers/provider-adapters.js";

const RECEIVED_AN_HOUR_AGO = DateTime.utc().minus({ hours: 1 }).toISO()!;
const RECEIVED_TWO_DAYS_AGO = DateTime.utc().minus({ days: 2 }).toISO()!;

const PAYLOAD: ReportDSNFailureToEnvelopeSenderPayload = {
  accountId: "acct-1",
  providerMessageId: "0100018abc-inbound",
  recipient: "user@customer.com",
  status: "block_reject",
  receivedAt: RECEIVED_AN_HOUR_AGO,
};
const BOUNCE_SENDER = "MAILER-DAEMON@customer.com";

const ALIAS: Alias = {
  id: "user@customer.com",
  accountId: "acct-1",
  aliasAddress: "user@customer.com",
  domain: "customer.com",
  aliasName: "user",
  unknownSenderPolicy: "allow_all",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const EXCHANGE: ExternalMailExchange = {
  id: "emx-1",
  accountId: "acct-1",
  platform: "imap",
  emailAddress: "user@customer.com",
  status: "active",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function makeWorker() {
  const logger = createMockLogger();
  const accountDb = mock<AccountDatabase>();
  const exchangesDb = mock<ExchangesDatabase>();
  const adapters = makeMockAdapters();
  const sesExchange = new SesExchange(new SESClient({ region: "eu-central-1" }));
  vi.spyOn(sesExchange, "reportDSNFailureToEnvelopeSender").mockResolvedValue(ok({ sesDeliveryConfirmationMessageId: "0100018def-dsn" }));
  accountDb.getAlias.mockResolvedValue(ok(ALIAS));
  exchangesDb.getExternalExchange.mockResolvedValue(ok(null));
  const worker = new ReportDSNFailureToEnvelopeSenderWorker({ logger, accountDb, exchangesDb, adapters, sesExchange });
  return { worker, logger, accountDb, exchangesDb, adapters, sesExchange };
}

function codes(logger: ReturnType<typeof createMockLogger>, method: string): unknown[] {
  return logger.calls.filter(c => c.method === method).map(c => c.context?.["code"]);
}

describe("ReportDSNFailureToEnvelopeSenderWorker", () => {
  it("reports the failure through SES from MAILER-DAEMON at the recipient's own domain, and INFO-logs it as sent", async () => {
    const h = makeWorker();

    const result = await h.worker.process(PAYLOAD);

    expect(result.isOk()).toBe(true);
    expect(h.sesExchange.reportDSNFailureToEnvelopeSender).toHaveBeenCalledWith({ providerMessageId: PAYLOAD.providerMessageId, recipient: PAYLOAD.recipient, bounceSender: BOUNCE_SENDER, status: PAYLOAD.status });
    expect(h.logger.calls).toContainEqual({ method: "info", message: expect.any(String), context: { code: "report_dsn_failure_to_envelope_sender.sent", payload: PAYLOAD, bounceSender: BOUNCE_SENDER, sesDeliveryConfirmationMessageId: "0100018def-dsn" } });
  });

  describe("resolveInboundExchangeAdapter — the adapter that delivered mail to this alias", () => {
    it.each([
      { label: "no alias", alias: null, exchange: null },
      { label: "an alias without an exchange", alias: ALIAS, exchange: null },
      { label: "an alias whose exchange no longer exists", alias: { ...ALIAS, emxId: "emx-1" }, exchange: null },
      { label: "an alias whose exchange is not active", alias: { ...ALIAS, emxId: "emx-1" }, exchange: { ...EXCHANGE, status: "activation_failed" as const } },
    ])("$label → SES", async ({ alias, exchange }) => {
      const h = makeWorker();
      h.accountDb.getAlias.mockResolvedValue(ok(alias));
      h.exchangesDb.getExternalExchange.mockResolvedValue(ok(exchange));

      await h.worker.process(PAYLOAD);

      expect(h.sesExchange.reportDSNFailureToEnvelopeSender).toHaveBeenCalledTimes(1);
      expect(h.adapters.imap.reportDSNFailureToEnvelopeSender).not.toHaveBeenCalled();
    });

    it("an alias whose exchange is active → that platform's adapter, which INFO-logs unsupported and acknowledges", async () => {
      const h = makeWorker();
      h.accountDb.getAlias.mockResolvedValue(ok({ ...ALIAS, emxId: "emx-1" }));
      h.exchangesDb.getExternalExchange.mockResolvedValue(ok(EXCHANGE));
      vi.mocked(h.adapters.imap.reportDSNFailureToEnvelopeSender).mockResolvedValue(err({ kind: "report_dsn_failure_unsupported" }));

      const result = await h.worker.process(PAYLOAD);

      expect(result.isOk()).toBe(true);
      expect(h.sesExchange.reportDSNFailureToEnvelopeSender).not.toHaveBeenCalled();
      expect(h.adapters.imap.reportDSNFailureToEnvelopeSender).toHaveBeenCalledTimes(1);
      expect(codes(h.logger, "info")).toContain("report_dsn_failure_to_envelope_sender.unsupported");
    });

    it("returns the alias read failure so SQS redelivers", async () => {
      const h = makeWorker();
      h.accountDb.getAlias.mockResolvedValue(err(dbError("ddb down")));

      const result = await h.worker.process(PAYLOAD);

      expect(result.isErr()).toBe(true);
      expect(h.sesExchange.reportDSNFailureToEnvelopeSender).not.toHaveBeenCalled();
    });

    it("returns the exchange read failure so SQS redelivers", async () => {
      const h = makeWorker();
      h.accountDb.getAlias.mockResolvedValue(ok({ ...ALIAS, emxId: "emx-1" }));
      h.exchangesDb.getExternalExchange.mockResolvedValue(err(dbError("ddb down")));

      const result = await h.worker.process(PAYLOAD);

      expect(result.isErr()).toBe(true);
      expect(h.sesExchange.reportDSNFailureToEnvelopeSender).not.toHaveBeenCalled();
    });
  });

  describe("SES SendBounce failures are TRACKed with the payload, bounce sender and error", () => {
    it.each([
      { label: "a rejection within 24h of receipt (e.g. the recipient's domain is not verified for sending)", receivedAt: RECEIVED_AN_HOUR_AGO, code: "report_dsn_failure_to_envelope_sender.rejected" },
      { label: "a rejection more than 24h after receipt", receivedAt: RECEIVED_TWO_DAYS_AGO, code: "report_dsn_failure_to_envelope_sender.window_expired" },
    ])("$label → TRACK $code and acknowledge", async ({ receivedAt, code }) => {
      const h = makeWorker();
      const failure: ReportSendingFailureError = { kind: "report_dsn_failure_rejected", cause: new Error("Email address is not verified.") };
      vi.mocked(h.sesExchange.reportDSNFailureToEnvelopeSender).mockResolvedValue(err(failure));
      const payload = { ...PAYLOAD, receivedAt };

      const result = await h.worker.process(payload);

      expect(result.isOk()).toBe(true);
      expect(h.logger.calls).toContainEqual({ method: "track", message: expect.any(String), context: { code, payload, bounceSender: BOUNCE_SENDER, error: failure } });
    });

    it.each([
      { kind: "report_dsn_failure_throttled" as const, code: "report_dsn_failure_to_envelope_sender.throttled" },
      { kind: "report_dsn_failure_failed" as const, code: "report_dsn_failure_to_envelope_sender.failed" },
    ])("$kind → TRACK $code and return the error so SQS redelivers", async ({ kind, code }) => {
      const h = makeWorker();
      const failure: ReportSendingFailureError = { kind, cause: new Error("ses") };
      vi.mocked(h.sesExchange.reportDSNFailureToEnvelopeSender).mockResolvedValue(err(failure));

      const result = await h.worker.process(PAYLOAD);

      expect(result._unsafeUnwrapErr()).toEqual(failure);
      expect(h.logger.calls).toContainEqual({ method: "track", message: expect.any(String), context: { code, payload: PAYLOAD, bounceSender: BOUNCE_SENDER, error: failure } });
    });
  });
});
