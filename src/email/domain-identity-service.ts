import {
  SESv2Client,
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
  GetAccountCommand,
  PutEmailIdentityConfigurationSetAttributesCommand,
  PutEmailIdentityDkimAttributesCommand,
  PutEmailIdentityDkimSigningAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  GetTenantCommand,
  CreateTenantCommand,
  ListTenantResourcesCommand,
  CreateTenantResourceAssociationCommand,
  DeleteTenantResourceAssociationCommand,
  GetReputationEntityCommand,
  UpdateReputationEntityPolicyCommand,
} from "@aws-sdk/client-sesv2";
import type { GetEmailIdentityCommandOutput, Tag } from "@aws-sdk/client-sesv2";
import { DateTime } from "luxon";
import { ok, err, dbError } from "../errors.js";
import type { DbError, Result } from "../errors.js";

/** Each piece of our SES setup for a customer domain that ensure() can find wrong and put right. */
export type SesRepair =
  | "identity_created"
  | "dkim_signing_key"
  | "dkim_verification_restarted"
  | "dkim_signing_enabled"
  | "configuration_set"
  | "mail_from"
  | "mail_from_verification_restarted"
  | "tenant_created"
  | "reputation_policy"
  | "identity_associated"
  | "configuration_set_associated";

/** Which of the customer's DNS records the latest check verified; SES verification is only restarted once the record it looks for is in place. */
export interface CustomerDnsReadiness {
  dkimRecordVerified: boolean;
  bounceRecordVerified: boolean;
}

export interface SesSendability {
  verified: boolean;
  dkimEnabled: boolean;
  accountSendingEnabled: boolean;
  detail?: string;
}

export interface DomainIdentityService {
  /**
   * Brings a customer domain's SES setup in line with what sending requires and reports what had to be repaired.
   * Safe to call repeatedly: every step reads first and writes only on drift.
   */
  ensure(domain: string, accountId: string, dns: CustomerDnsReadiness): Promise<Result<{ repairs: SesRepair[] }, DbError>>;
  /** Removes the domain from SES. The account's tenant is kept because other domains of the account may still send through it. */
  deregister(domain: string, accountId: string): Promise<Result<void, DbError>>;
}

/** SES stopped looking for the DNS record (it only looks for 72 hours); only restarting the setup makes it look again. */
const ABANDONED_VERIFICATION_STATUSES = new Set(["FAILED", "NOT_STARTED"]);

function isNotFound(e: unknown): boolean {
  return e instanceof Error && e.name === "NotFoundException";
}

function isAlreadyExists(e: unknown): boolean {
  return e instanceof Error && e.name === "AlreadyExistsException";
}

export class SesDomainIdentityService implements DomainIdentityService {
  constructor(
    private readonly sesv2: SESv2Client,
    private readonly dkimSelector: string,
    private readonly dkimPrivateKey: string,
    private readonly mailDomain: string,
    private readonly configurationSetArn: string,
  ) {}

  async ensure(domain: string, accountId: string, dns: CustomerDnsReadiness): Promise<Result<{ repairs: SesRepair[] }, DbError>> {
    const repairs: SesRepair[] = [];
    try {
      const identity = await this.findOrCreateIdentity(domain, accountId, repairs);

      const dkim = identity.DkimAttributes;
      const signsWithOurKey = dkim?.SigningAttributesOrigin === "EXTERNAL" && (dkim.Tokens ?? []).includes(this.dkimSelector);
      if (!signsWithOurKey) {
        await this.applyOurDkimKey(domain);
        repairs.push("dkim_signing_key");
      } else if (dns.dkimRecordVerified && ABANDONED_VERIFICATION_STATUSES.has(dkim?.Status ?? "")) {
        // Clearing back to Easy DKIM and re-applying our key is the BYODKIM equivalent of restarting setup.
        await this.sesv2.send(new PutEmailIdentityDkimSigningAttributesCommand({ EmailIdentity: domain, SigningAttributesOrigin: "AWS_SES" }));
        await this.applyOurDkimKey(domain);
        repairs.push("dkim_verification_restarted");
      }
      if (dkim?.SigningEnabled === false) {
        await this.sesv2.send(new PutEmailIdentityDkimAttributesCommand({ EmailIdentity: domain, SigningEnabled: true }));
        repairs.push("dkim_signing_enabled");
      }

      if (identity.ConfigurationSetName !== this.configurationSetName) {
        await this.sesv2.send(new PutEmailIdentityConfigurationSetAttributesCommand({ EmailIdentity: domain, ConfigurationSetName: this.configurationSetName }));
        repairs.push("configuration_set");
      }

      // Custom MAIL FROM is what makes SPF align via the customer's bounce CNAME
      const mailFromDomain = `bounce.${domain}`;
      const mailFrom = identity.MailFromAttributes;
      if (mailFrom?.MailFromDomain !== mailFromDomain) {
        await this.sesv2.send(new PutEmailIdentityMailFromAttributesCommand({ EmailIdentity: domain, MailFromDomain: mailFromDomain }));
        repairs.push("mail_from");
      } else if (dns.bounceRecordVerified && ABANDONED_VERIFICATION_STATUSES.has(mailFrom.MailFromDomainStatus ?? "")) {
        await this.sesv2.send(new PutEmailIdentityMailFromAttributesCommand({ EmailIdentity: domain }));
        await this.sesv2.send(new PutEmailIdentityMailFromAttributesCommand({ EmailIdentity: domain, MailFromDomain: mailFromDomain }));
        repairs.push("mail_from_verification_restarted");
      }

      // One tenant per account (name = accountId) isolates each customer's sending reputation.
      // SES rejects a tenant send unless both the identity and the configuration set are associated with it.
      const tenantArn = await this.findOrCreateTenant(accountId, repairs);
      // Strict pauses a tenant on any reputation finding, so one customer's bad sending stops before it harms the account.
      if (await this.ensureStrictReputationPolicy(tenantArn)) repairs.push("reputation_policy");
      const associated = await this.listTenantResourceArns(accountId);
      if (!associated.has(this.identityArn(domain))) {
        await this.associate(accountId, this.identityArn(domain));
        repairs.push("identity_associated");
      }
      if (!associated.has(this.configurationSetArn)) {
        await this.associate(accountId, this.configurationSetArn);
        repairs.push("configuration_set_associated");
      }

      return ok({ repairs });
    } catch (e: unknown) {
      return err(dbError(e));
    }
  }

  /** SES's own verdict on whether mail can go out as this domain right now; backs the platform healthcheck. */
  async canSendFrom(domain: string): Promise<SesSendability> {
    const identity = await this.sesv2.send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
    const account = await this.sesv2.send(new GetAccountCommand({}));

    const verified = identity.VerifiedForSendingStatus === true;
    const dkimEnabled = identity.DkimAttributes?.Status === "SUCCESS";
    const accountSendingEnabled = account.SendingEnabled === true;

    const problems: string[] = [];
    if (!verified) {
      problems.push(`identity "${domain}" is not verified for sending in SES`);
    }
    if (!dkimEnabled) {
      const status = typeof identity.DkimAttributes?.Status === "string" ? identity.DkimAttributes.Status : "unknown";
      problems.push(`DKIM signing status for "${domain}" is "${status}" — expected "SUCCESS"`);
    }
    if (!accountSendingEnabled) {
      problems.push("account-level sending is disabled in SES");
    }

    if (problems.length > 0) {
      return { verified, dkimEnabled, accountSendingEnabled, detail: problems.join("; ") };
    }
    return { verified, dkimEnabled, accountSendingEnabled };
  }

  async deregister(domain: string, accountId: string): Promise<Result<void, DbError>> {
    try {
      // SES refuses to delete an identity that is still associated with a tenant
      try {
        await this.sesv2.send(new DeleteTenantResourceAssociationCommand({ TenantName: accountId, ResourceArn: this.identityArn(domain) }));
      } catch (e: unknown) {
        if (!isNotFound(e)) throw e;
      }
      try {
        await this.sesv2.send(new DeleteEmailIdentityCommand({ EmailIdentity: domain }));
      } catch (e: unknown) {
        if (!isNotFound(e)) throw e;
      }
      return ok(undefined);
    } catch (e: unknown) {
      return err(dbError(e));
    }
  }

  private get configurationSetName(): string {
    return this.configurationSetArn.split("/").pop()!;
  }

  /** Configuration set ARN format: arn:aws:ses:{region}:{awsAccountId}:configuration-set/{name} */
  private identityArn(domain: string): string {
    const [, , , region, awsAccountId] = this.configurationSetArn.split(":");
    return `arn:aws:ses:${region}:${awsAccountId}:identity/${domain}`;
  }

  private createdTimeTag(): Tag {
    return { Key: "CreatedTime", Value: DateTime.utc().toISO()! };
  }

  private async findOrCreateIdentity(domain: string, accountId: string, repairs: SesRepair[]): Promise<GetEmailIdentityCommandOutput> {
    const existing = await this.getIdentity(domain);
    if (existing) return existing;
    try {
      await this.sesv2.send(new CreateEmailIdentityCommand({
        EmailIdentity: domain,
        ConfigurationSetName: this.configurationSetName,
        Tags: [{ Key: "AccountId", Value: accountId }, this.createdTimeTag()],
        DkimSigningAttributes: {
          DomainSigningSelector: this.dkimSelector,
          DomainSigningPrivateKey: this.dkimPrivateKey,
        },
      }));
      repairs.push("identity_created");
    } catch (e: unknown) {
      // It exists after all; whatever state it is in gets checked below like any other identity.
      if (!isAlreadyExists(e)) throw e;
    }
    const identity = await this.getIdentity(domain);
    if (!identity) throw new Error(`SES identity "${domain}" was not found after creating it`);
    return identity;
  }

  private async applyOurDkimKey(domain: string): Promise<void> {
    await this.sesv2.send(new PutEmailIdentityDkimSigningAttributesCommand({
      EmailIdentity: domain,
      SigningAttributesOrigin: "EXTERNAL",
      SigningAttributes: { DomainSigningSelector: this.dkimSelector, DomainSigningPrivateKey: this.dkimPrivateKey },
    }));
  }

  private async getIdentity(domain: string): Promise<GetEmailIdentityCommandOutput | null> {
    try {
      return await this.sesv2.send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
    } catch (e: unknown) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  private async findOrCreateTenant(tenantName: string, repairs: SesRepair[]): Promise<string> {
    const existing = await this.getTenantArn(tenantName);
    if (existing) return existing;
    try {
      await this.sesv2.send(new CreateTenantCommand({ TenantName: tenantName, Tags: [{ Key: "AccountId", Value: tenantName }, this.createdTimeTag()] }));
      repairs.push("tenant_created");
    } catch (e: unknown) {
      // It exists after all; it is checked below like any other tenant.
      if (!isAlreadyExists(e)) throw e;
    }
    const tenantArn = await this.getTenantArn(tenantName);
    if (!tenantArn) throw new Error(`SES tenant "${tenantName}" was not found after creating it`);
    return tenantArn;
  }

  private async getTenantArn(tenantName: string): Promise<string | null> {
    try {
      const res = await this.sesv2.send(new GetTenantCommand({ TenantName: tenantName }));
      return res.Tenant?.TenantArn ?? null;
    } catch (e: unknown) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  /** SES-managed policy ARN format: arn:aws:ses:{region}:aws:reputation-policy/{none|standard|strict} */
  private get strictReputationPolicyArn(): string {
    const [, , , region] = this.configurationSetArn.split(":");
    return `arn:aws:ses:${region}:aws:reputation-policy/strict`;
  }

  private async ensureStrictReputationPolicy(tenantArn: string): Promise<boolean> {
    const entity = await this.sesv2.send(new GetReputationEntityCommand({ ReputationEntityType: "RESOURCE", ReputationEntityReference: tenantArn }));
    if (entity.ReputationEntity?.ReputationManagementPolicy === this.strictReputationPolicyArn) return false;
    await this.sesv2.send(new UpdateReputationEntityPolicyCommand({
      ReputationEntityType: "RESOURCE",
      ReputationEntityReference: tenantArn,
      ReputationEntityPolicy: this.strictReputationPolicyArn,
    }));
    return true;
  }

  private async listTenantResourceArns(tenantName: string): Promise<Set<string>> {
    const arns = new Set<string>();
    let nextToken: string | undefined;
    do {
      const page = await this.sesv2.send(new ListTenantResourcesCommand({ TenantName: tenantName, ...(nextToken ? { NextToken: nextToken } : {}) }));
      for (const resource of page.TenantResources ?? []) {
        if (resource.ResourceArn) arns.add(resource.ResourceArn);
      }
      nextToken = page.NextToken;
    } while (nextToken);
    return arns;
  }

  private async associate(tenantName: string, resourceArn: string): Promise<void> {
    try {
      await this.sesv2.send(new CreateTenantResourceAssociationCommand({ TenantName: tenantName, ResourceArn: resourceArn }));
    } catch (e: unknown) {
      if (!isAlreadyExists(e)) throw e;
    }
  }
}
