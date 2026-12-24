import { DateTime } from "luxon";
import { ok, err, errorMessage } from "../errors.js";
import type { DbError, Result } from "../errors.js";
import type { Logger } from "../logger.js";
import type { AccountDatabase } from "../database/account-database.js";
import type { ExchangesDatabase } from "../database/exchanges-database.js";
import type { InboundExchangeAdapter, ProviderAdapter, ReportSendingFailureError } from "../external-exchanges/provider-adapter.js";
import type { SesExchange } from "../external-exchanges/ses-exchange.js";
import type { EmxPlatform, ReportDSNFailureToEnvelopeSenderPayload } from "../types/index.js";

interface ReportDSNFailureToEnvelopeSenderWorkerDeps {
  logger: Logger;
  accountDb: AccountDatabase;
  exchangesDb: ExchangesDatabase;
  adapters: Record<EmxPlatform, ProviderAdapter>;
  sesExchange: SesExchange;
}

/**
 * Tells the authenticated envelope sender of a refused inbound email, by DSN, that it was not
 * delivered. Runs off its own queue because SES SendBounce allows one call per second.
 */
export class ReportDSNFailureToEnvelopeSenderWorker {
  private readonly logger: Logger;
  private readonly accountDb: AccountDatabase;
  private readonly exchangesDb: ExchangesDatabase;
  private readonly adapters: Record<EmxPlatform, ProviderAdapter>;
  private readonly sesExchange: SesExchange;

  constructor(deps: ReportDSNFailureToEnvelopeSenderWorkerDeps) {
    this.logger = deps.logger;
    this.accountDb = deps.accountDb;
    this.exchangesDb = deps.exchangesDb;
    this.adapters = deps.adapters;
    this.sesExchange = deps.sesExchange;
  }

  async process(payload: ReportDSNFailureToEnvelopeSenderPayload): Promise<Result<void, DbError | ReportSendingFailureError>> {
    const adapterResult = await this.resolveInboundExchangeAdapter(payload.accountId, payload.recipient);
    if (adapterResult.isErr()) return err(adapterResult.error);

    const bounceSender = `MAILER-DAEMON@${payload.recipient.split("@")[1] ?? ""}`;
    const logContext = { payload, bounceSender };

    const result = await adapterResult.value.reportDSNFailureToEnvelopeSender({ providerMessageId: payload.providerMessageId, recipient: payload.recipient, bounceSender, status: payload.status });
    if (result.isOk()) {
      this.logger.reportToDevTeam("DSN failure report sent to the authenticated envelope sender.", { code: "report_dsn_failure_to_envelope_sender.sent", ...logContext, sesDeliveryConfirmationMessageId: result.value.sesDeliveryConfirmationMessageId });
      return ok(undefined);
    }

    const failure = result.error;
    switch (failure.kind) {
      case "report_dsn_failure_unsupported":
        this.logger.info("DSN failure report not supported by the exchange that delivered this email.", { code: "report_dsn_failure_to_envelope_sender.unsupported", ...logContext });
        return ok(undefined);
      case "report_dsn_failure_rejected":
        if (DateTime.fromISO(payload.receivedAt).plus({ hours: 24 }) < DateTime.utc()) {
          this.logger.reportToDevTeam(`DSN failure report not sent: the SES 24-hour SendBounce window expired: ${errorMessage(failure.cause)}`, { code: "report_dsn_failure_to_envelope_sender.window_expired", ...logContext, error: failure });
          return ok(undefined);
        }
        this.logger.reportToDevTeam(`DSN failure report rejected by SES: ${errorMessage(failure.cause)}`, { code: "report_dsn_failure_to_envelope_sender.rejected", ...logContext, error: failure });
        return ok(undefined);
      case "report_dsn_failure_throttled":
        this.logger.reportToDevTeam(`DSN failure report throttled by SES; SQS redelivers: ${errorMessage(failure.cause)}`, { code: "report_dsn_failure_to_envelope_sender.throttled", ...logContext, error: failure });
        return err(failure);
      case "report_dsn_failure_failed":
        this.logger.reportToDevTeam(`DSN failure report failed at SES; SQS redelivers: ${errorMessage(failure.cause)}`, { code: "report_dsn_failure_to_envelope_sender.failed", ...logContext, error: failure });
        return err(failure);
    }
  }

  /** The adapter that delivered mail to this alias, resolved the way ReplySenderService routes a send from it. */
  private async resolveInboundExchangeAdapter(accountId: string, recipient: string): Promise<Result<InboundExchangeAdapter, DbError>> {
    const aliasResult = await this.accountDb.getAlias(accountId, recipient);
    if (aliasResult.isErr()) return err(aliasResult.error);
    const emxId = aliasResult.value?.emxId;
    if (!emxId) return ok(this.sesExchange);

    const emxResult = await this.exchangesDb.getExternalExchange(accountId, emxId);
    if (emxResult.isErr()) return err(emxResult.error);
    const emx = emxResult.value;
    if (!emx || emx.status !== "active") return ok(this.sesExchange);
    return ok(this.adapters[emx.platform]);
  }
}
