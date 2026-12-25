import { ok, err } from "../errors.js";
import type { Result } from "../errors.js";
import type { ProcessorError } from "../errors.js";
import type { ProviderAdapter, ProviderFetchError } from "./provider-adapter.js";
import type { EmxPlatform, ExternalMailExchange } from "../types/index.js";
import { verifyNewestArcSeal } from "./arc-verifier.js";
import type { NewestArcSeal } from "./arc-verifier.js";
import { verifyDkimDomains } from "../isolated/dkim-verifier.js";
import { parseHeaderLines } from "../isolated/email-headers.js";
import { extractAddress } from "../email/address.js";
import { getETLD1 } from "../processor/filter.js";
import type { InboundSignalMessage } from "../processor/incoming-email-processor.js";
import type { Logger } from "../logger.js";
import type { EmailContentStore } from "../content-store.js";
import type { AccountDatabase } from "../database/account-database.js";
import type { ExchangesDatabase } from "../database/exchanges-database.js";

/**
 * The envelope sender of a message an EMX exchange received: the address in the topmost
 * Return-Path header, which the final delivering MTA prepends from MAIL FROM (RFC 5321 §4.4).
 * A sender-supplied copy sits below it. Only the header block is read. "" when absent or null (<>).
 */
export function topmostReturnPath(rawMime: Uint8Array): string {
  const text = new TextDecoder().decode(rawMime);
  const headerEnd = text.search(/\r?\n\r?\n/);
  const headerBlock = headerEnd === -1 ? text : text.slice(0, headerEnd);
  const line = headerBlock.split(/\r?\n/).find(l => /^return-path:/i.test(l));
  return line ? line.slice(line.indexOf(":") + 1).trim().replace(/^<|>$/g, "").trim() : "";
}

/**
 * The domain each known mail server ARC-seals the mail it receives with. Nothing publishes this
 * mapping, so each one is added by hand from what the emx.inbound.arc_seal TRACKs show. An entry
 * for a mailbox address's domain (a Google Workspace or Microsoft 365 tenant) takes precedence over
 * the platform's; IMAP and JMAP servers are listed by the host the user configured.
 */
export interface ArcSealDomains {
  byMailboxDomain: Record<string, string>;
  byPlatform: Partial<Record<EmxPlatform, string>>;
  byHost: Record<string, string>;
}

export const ARC_SEAL_DOMAINS: ArcSealDomains = {
  byMailboxDomain: {},
  byPlatform: { gmail: "google.com", outlook: "microsoft.com" },
  byHost: {},
};

export type MailServer =
  | { kind: "mailbox_domain"; value: string }
  | { kind: "platform"; value: EmxPlatform }
  | { kind: "host"; value: string };

function configuredHost(emx: ExternalMailExchange): string {
  if (emx.platform === "imap") return emx.imapConfig?.host.toLowerCase() ?? "";
  const sessionUrl = emx.jmapConfig?.sessionUrl;
  return sessionUrl && URL.canParse(sessionUrl) ? new URL(sessionUrl).host.toLowerCase() : "";
}

export function expectedArcSealDomain(emx: ExternalMailExchange, domains: ArcSealDomains = ARC_SEAL_DOMAINS): { mailServer: MailServer; expectedSealDomain: string | null } {
  const mailboxDomain = emx.emailAddress.split("@")[1]?.toLowerCase() ?? "";
  const forMailboxDomain = domains.byMailboxDomain[mailboxDomain];
  if (forMailboxDomain) return { mailServer: { kind: "mailbox_domain", value: mailboxDomain }, expectedSealDomain: forMailboxDomain };
  if (emx.platform === "gmail" || emx.platform === "outlook") {
    return { mailServer: { kind: "platform", value: emx.platform }, expectedSealDomain: domains.byPlatform[emx.platform] ?? null };
  }
  const host = configuredHost(emx);
  return { mailServer: { kind: "host", value: host }, expectedSealDomain: domains.byHost[host] ?? null };
}

type Verdict = InboundSignalMessage["dmarcVerdict"];

/** The address in the From header of the raw header block, "" when absent. */
function headerFromAddress(rawMime: Uint8Array): string {
  const text = new TextDecoder().decode(rawMime);
  const headerEnd = text.search(/\r?\n\r?\n/);
  const headerBlock = headerEnd === -1 ? text : text.slice(0, headerEnd);
  const lines = headerBlock.split(/\r?\n(?![ \t])/).map(line => ({ key: line.slice(0, line.indexOf(":")).trim().toLowerCase(), line }));
  const from = parseHeaderLines(lines)["from"]?.[0];
  return from ? extractAddress(from) : "";
}

/** The overall result of one method in an Authentication-Results value: pass if any entry passed, else fail if any failed, else GRAY. */
function sealedVerdict(authenticationResults: string, method: "dkim" | "dmarc"): Verdict {
  const withoutComments = authenticationResults.replace(/\([^)]*\)/g, "");
  const results = [...withoutComments.matchAll(new RegExp(`(?:^|;)\\s*${method}=([a-z]+)`, "gi"))].map(m => m[1]!.toLowerCase());
  if (results.includes("pass")) return "PASS";
  if (results.includes("fail")) return "FAIL";
  return "GRAY";
}

/**
 * The SES-style verdicts for an EMX exchange email, which never passed through SES. A DKIM signature
 * we verify ourselves that aligns with the From domain proves both. Otherwise the email's own mail
 * server's results are used, but only from an ARC set sealed by the domain listed for that server
 * and verified; anything else carries nothing trustworthy and is GRAY.
 */
export async function emxVerdicts(rawMime: Uint8Array, newestArcSeal: NewestArcSeal, expectedSealDomain: string | null, logger: Logger): Promise<{ dkimVerdict: Verdict; dmarcVerdict: Verdict }> {
  const fromOrganisation = getETLD1(headerFromAddress(rawMime));
  const verifiedDkimDomains = await verifyDkimDomains(Buffer.from(rawMime), undefined, logger);
  if (fromOrganisation && verifiedDkimDomains.some(domain => getETLD1(domain) === fromOrganisation)) return { dkimVerdict: "PASS", dmarcVerdict: "PASS" };
  const trusted = expectedSealDomain !== null && newestArcSeal.result === "pass" && newestArcSeal.sealDomain === expectedSealDomain && newestArcSeal.authenticationResults;
  if (!trusted) return { dkimVerdict: "GRAY", dmarcVerdict: "GRAY" };
  return { dkimVerdict: sealedVerdict(newestArcSeal.authenticationResults!, "dkim"), dmarcVerdict: sealedVerdict(newestArcSeal.authenticationResults!, "dmarc") };
}

export interface EmxInboundPayload {
  source: "gmail" | "outlook" | "imap" | "jmap";
  providerMessageId: string;
  emxId: string;
  accountId: string;
}

export interface EmxProcessor {
  processInbound(msg: InboundSignalMessage, receiveCount: number): Promise<Result<void, { kind: string; [key: string]: unknown }>>;
}

interface EmxInboundWorkerDeps {
  logger: Logger;
  emailContentStore: EmailContentStore;
  adapters: Record<EmxPlatform, ProviderAdapter>;
  accountDb: AccountDatabase;
  exchangesDb: ExchangesDatabase;
  processor: EmxProcessor;
}

export class EmxInboundWorker {
  private readonly logger: Logger;
  private readonly emailContentStore: EmailContentStore;
  private readonly adapters: Record<EmxPlatform, ProviderAdapter>;
  private readonly accountDb: AccountDatabase;
  private readonly exchangesDb: ExchangesDatabase;
  private readonly processor: EmxProcessor;

  constructor(deps: EmxInboundWorkerDeps) {
    this.logger = deps.logger;
    this.emailContentStore = deps.emailContentStore;
    this.adapters = deps.adapters;
    this.accountDb = deps.accountDb;
    this.exchangesDb = deps.exchangesDb;
    this.processor = deps.processor;
  }

  async process(payload: EmxInboundPayload, sqsMessageId: string, receiveCount: number): Promise<Result<void, ProviderFetchError | ProcessorError>> {
    const { source, providerMessageId, emxId, accountId } = payload;
    this.logger.info("emx_inbound: processing message", { code: "emx.inbound.start", source, providerMessageId, emxId, accountId });
    // IMAP/JMAP UIDs are only unique within a single mailbox — use emxId as namespace to prevent cross-exchange collisions
    const namespace = source === "imap" || source === "jmap" ? emxId : source;
    const compositeMailMessageId = `${namespace}-${providerMessageId}`;
    const s3Key = `emails/${namespace}/${providerMessageId}`;

    const adapter = this.adapters[source];
    if (!adapter) {
      this.logger.error("emx_inbound: unknown source platform", { code: "emx.inbound.unknown_source", source, emxId });
      return ok(undefined);
    }

    const emxResult = await this.exchangesDb.getExternalExchange(accountId, emxId);
    if (emxResult.isErr()) {
      this.logger.error(`emx_inbound: failed to load EMX record: ${emxResult.error.message}`, { code: "emx.inbound.emx_load_failed", source, emxId, error: emxResult.error });
      return err({ kind: "provider_fetch_failed", cause: emxResult.error });
    }
    const emx = emxResult.value;
    if (!emx) {
      this.logger.error("emx_inbound: EMX not found", { code: "emx.inbound.emx_not_found", source, emxId });
      return err({ kind: "provider_fetch_failed", cause: "EMX not found" });
    }

    // The adapter resolves its own credentials from `emx` — a missing or unusable identity
    // surfaces as a fetch failure below, same as any other fetch problem.
    const fetchResult = await adapter.fetchMessage(providerMessageId, emx);
    if (fetchResult.isErr()) {
      const error = fetchResult.error;
      if (error.kind === "provider_token_expired") {
        this.logger.warn("emx_inbound: provider token expired, skipping", { code: "emx.inbound.token_expired", source, providerMessageId, emxId });
        return ok(undefined);
      }
      this.logger.error(`emx_inbound: fetch failed [${error.kind}]`, { code: "emx.inbound.fetch_failed", source, providerMessageId, emxId, error });
      return err(error);
    }

    await this.emailContentStore.saveRawEmail(s3Key, fetchResult.value.rawMime);

    const newestArcSeal = await verifyNewestArcSeal(Buffer.from(fetchResult.value.rawMime), undefined, this.logger);
    const { mailServer, expectedSealDomain } = expectedArcSealDomain(emx);
    const verdicts = await emxVerdicts(fetchResult.value.rawMime, newestArcSeal, expectedSealDomain, this.logger);
    this.logArcSeal({ emx, mailServer, expectedSealDomain, newestArcSeal, verdicts, context: { source, accountId, emxId, providerMessageId, sqsMessageId, receiveCount, s3Key, compositeMailMessageId } });

    const message: InboundSignalMessage = {
      expectedAccountId: accountId,
      s3Key,
      compositeMailMessageId,
      idempotencyKey: sqsMessageId,
      timestamp: fetchResult.value.receivedAt,
      primaryRecipient: emx.emailAddress,
      ...verdicts,
      providerMessageId,
      envelopeSender: topmostReturnPath(fetchResult.value.rawMime),
    };

    const processResult = await this.processor.processInbound(message, receiveCount);
    if (processResult.isErr() && processResult.error.kind === "no_account_for_recipient") {
      this.logger.reportToDevTeam("EMX inbound: no alias found for recipient, attempting self-heal.", {
        code: "emx.inbound.no_account_for_recipient.self_heal",
        source, providerMessageId, emxId, accountId, emailAddress: emx.emailAddress,
      });
      const ensureResult = await this.accountDb.ensureAlias(accountId, emx.emailAddress, "allow_all", null, emxId);
      if (ensureResult.isErr()) {
        this.logger.error(`EMX inbound: self-heal ensureAlias failed: ${ensureResult.error.message}`, { code: "emx.inbound.self_heal_failed", emxId, accountId, error: ensureResult.error });
      }
      return err({ kind: "provider_fetch_failed", cause: "Alias missing — self-heal attempted, retrying" });
    }
    if (processResult.isErr()) return err(processResult.error as ProcessorError);
    this.logger.info("emx_inbound: processed successfully", { code: "emx.inbound.processed", source, providerMessageId, emxId, accountId, processResult: processResult.value });
    return ok(undefined);
  }

  private logArcSeal(arc: { emx: ExternalMailExchange; mailServer: MailServer; expectedSealDomain: string | null; newestArcSeal: NewestArcSeal; verdicts: { dkimVerdict: Verdict; dmarcVerdict: Verdict }; context: Record<string, unknown> }): void {
    const { emx, mailServer, expectedSealDomain, newestArcSeal, verdicts } = arc;
    const logContext = { ...arc.context, mailServer, expectedSealDomain, newestArcSeal, emx, ...verdicts };
    const platform = emx.platform;
    const mailServerLabel = mailServer.kind === "platform" ? mailServer.value : `${mailServer.kind === "host" ? "host" : "mailbox domain"} ${mailServer.value}`;
    const email = `EMX ${platform} email (mail server ${mailServerLabel}, mailbox domain ${emx.emailAddress.split("@")[1]?.toLowerCase() ?? ""})`;
    const newestSeal = newestArcSeal.result === "none" ? "no seal" : `${newestArcSeal.result} by ${newestArcSeal.sealDomain ?? "an unnamed domain"}`;
    const results = newestArcSeal.result === "none" || !newestArcSeal.authenticationResults ? "none" : sealedResults(newestArcSeal.authenticationResults);
    const purpose = `the email reached us through ${platform}, not SES, so the mail server's ARC seal is the only record of the SPF, DKIM and DMARC checks it made on arrival.`;
    const outcome = `the email's verdicts are DKIM ${verdicts.dkimVerdict}, DMARC ${verdicts.dmarcVerdict}.${verdicts.dmarcVerdict === "GRAY" ? " It is processed, but its sender is never trusted for auto-unsubscribe." : ""}`;

    if (expectedSealDomain === null) {
      this.logger.reportToDevTeam(
        `[ACTION REQUIRED] ${email} has no pinned ARC sealing domain; newest seal: ${newestSeal}; sealed results: ${results}.`
        + ` Why reported: ${purpose} A seal is trusted only from the domain pinned for that mail server, so with none pinned this seal was ignored, and ${outcome} The same is true of every email from this mail server until it is pinned.`
        + " Research: the domain this mail server seals with, from the provider's documentation or the newest seal on several emails from it, and that the domain belongs to the provider."
        + " Action: add it to ARC_SEAL_DOMAINS (byHost for an IMAP or JMAP host, byMailboxDomain for a hosted tenant) and cite that evidence in the entry; the research is done when the entry cites it, and this TRACK stops once that is deployed."
        + " Assumptions: the mail server ARC-seals the email it receives with a domain it controls, and nothing publishes which domain that is."
        + " Why this TRACK exists: pinning is added by hand, and this TRACK is how we learn which mail servers still need an entry.",
        { code: "emx.inbound.arc_seal.unmapped_mail_server", ...logContext },
      );
      return;
    }
    if (newestArcSeal.result !== "pass") {
      this.logger.reportToDevTeam(
        `${email} arrived without a verified ARC seal from its pinned sealing domain ${expectedSealDomain}; newest seal: ${newestSeal}; sealed results: ${results}.`
        + ` Why reported: ${purpose} Without it, ${outcome}`
        + ` Research: whether ${platform} still seals the email it receives with ${expectedSealDomain}, and whether this email reached the mailbox without passing through the receiving server of ${platform} (imported, moved in from another mailbox, or sent from the mailbox itself) or was altered after it was sealed.`
        + ` Action: none if the email never passed through the receiving server of ${platform}; if ${platform} no longer seals with ${expectedSealDomain}, change or remove its ARC_SEAL_DOMAINS entry and cite the evidence in the entry.`
        + ` Assumptions: every email ${platform} receives carries its seal by ${expectedSealDomain}, and the raw MIME we fetch is the same bytes it sealed.`
        + " Why this TRACK exists: to notice a pinned mail server stop sealing, which would otherwise silently turn every email from it GRAY.",
        { code: "emx.inbound.arc_seal.unsealed", ...logContext },
      );
      return;
    }
    if (newestArcSeal.sealDomain !== expectedSealDomain) {
      const sealDomain = newestArcSeal.sealDomain ?? "an unnamed domain";
      this.logger.reportToDevTeam(
        `${email} was sealed and verified by ${sealDomain}, not by its pinned ARC sealing domain ${expectedSealDomain}; sealed results: ${results}.`
        + ` Why reported: ${purpose} A verified seal proves only that whoever controls the sealing domain's DNS signed it, and anyone can seal with a domain they own, which is why a seal is trusted only from the domain pinned for that mail server. This seal was ignored, so ${outcome}`
        + ` Research: whether ${sealDomain} is the sealing domain of ${mailServer.value} (the provider's documentation, who owns the domain, and whether other emails from ${mailServer.value} carry the same seal) or belongs to a relay or forwarder in between.`
        + ` Action: if it is, change the ARC_SEAL_DOMAINS entry for ${mailServer.value} to ${sealDomain} and cite that evidence in the entry; the research is done when the entry cites it, and this TRACK stops once that is deployed. If it is not, change nothing.`
        + " Assumptions: each mail server seals with one stable domain, and the newest seal on the email is the one the mail server added."
        + " Why this TRACK exists: to notice a mail server changing its sealing domain, which would otherwise silently turn every email from it GRAY.",
        { code: "emx.inbound.arc_seal.mismatch", ...logContext },
      );
      return;
    }
    this.logger.info(`EMX exchange email sealed and verified by ${expectedSealDomain}, as listed for ${mailServer.value}.`, { code: "emx.inbound.arc_seal.matched", ...logContext });
  }
}

/** Each method's result in an Authentication-Results value, without its properties: "dkim=pass, spf=pass, dmarc=fail". */
function sealedResults(authenticationResults: string): string {
  const results = authenticationResults.replace(/\([^)]*\)/g, "").split(";")
    .map(segment => /^\s*([a-z][a-z0-9-]*)=([a-z]+)\b/i.exec(segment))
    .filter(match => match !== null)
    .map(match => `${match[1]!.toLowerCase()}=${match[2]!.toLowerCase()}`);
  return results.length > 0 ? results.join(", ") : "none";
}
