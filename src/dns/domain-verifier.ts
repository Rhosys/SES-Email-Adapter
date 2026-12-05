import { DateTime } from "luxon";
import { checkDomain } from "./dns-checker.js";
import { isSystemAccount } from "../database/system-account-db.js";
import type { DomainIdentityService } from "../email/domain-identity-service.js";
import type { DbError, Result } from "../errors.js";
import type { Logger } from "../logger.js";
import type { DnsRecord, Domain } from "../types/index.js";

interface DomainHealthStore {
  updateDomainHealth(accountId: string, domainName: string, health: { records: DnsRecord[]; lastCheckedAt: string; lastHealthyAt?: string }): Promise<Result<Domain, DbError>>;
}

export interface DomainVerifier {
  /**
   * Checks a domain's DNS, repairs our SES setup for it, and stores the per-record result.
   * The single path behind both the user's "Re-check DNS" and the scheduled health check, so the
   * two can never disagree about what a domain is able to do.
   */
  verify(domain: Domain): Promise<Result<Domain, DbError>>;
}

export class DnsDomainVerifier implements DomainVerifier {
  constructor(
    private readonly accountDb: DomainHealthStore,
    private readonly domainIdentityService: DomainIdentityService,
    private readonly logger: Logger,
  ) {}

  async verify(domain: Domain): Promise<Result<Domain, DbError>> {
    const records = await checkDomain(domain);

    // Platform domains are provisioned by Terraform; repairing their identities from here would fight it.
    // The DNS result is stored whatever SES says: the records are verified if they exist.
    if (!isSystemAccount(domain.accountId)) {
      const isVerified = (name: string) => records.some((r) => r.name === name && r.status === "verified");
      const ensureResult = await this.domainIdentityService.ensure(domain.domain, domain.accountId, {
        dkimRecordVerified: isVerified(`mail._domainkey.${domain.domain}`),
        bounceRecordVerified: isVerified(`bounce.${domain.domain}`),
      });
      if (ensureResult.isErr()) {
        this.logger.error("Failed to ensure SES setup for domain — sends from it may fail until the next check repairs it", {
          code: "domain_verifier.ses_ensure_failed", domain, records, error: ensureResult.error,
        });
      } else if (ensureResult.value.repairs.length > 0) {
        this.logger.info("Repaired SES setup for domain", {
          code: "domain_verifier.ses_repaired", accountId: domain.accountId, domain: domain.domain, repairs: ensureResult.value.repairs,
        });
      }
    }

    const now = DateTime.utc().toISO()!;
    return this.accountDb.updateDomainHealth(domain.accountId, domain.domain, {
      records,
      lastCheckedAt: now,
      ...(records.every((r) => r.status === "verified") ? { lastHealthyAt: now } : {}),
    });
  }
}
