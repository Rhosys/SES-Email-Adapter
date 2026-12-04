import {
  SESv2Client,
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
  GetAccountCommand,
  PutEmailIdentityConfigurationSetAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  GetTenantCommand,
  CreateTenantCommand,
  ListTenantResourcesCommand,
  CreateTenantResourceAssociationCommand,
} from "@aws-sdk/client-sesv2";
import type { GetEmailIdentityCommandOutput } from "@aws-sdk/client-sesv2";
import { ok, err, dbError } from "../errors.js";
import type { DbError, Result } from "../errors.js";

/** Each piece of our SES setup for a customer domain that ensure() can find wrong and put right. */
export type SesRepair =
  | "identity_created"
  | "identity_recreated"
  | "configuration_set"
  | "mail_from"
  | "tenant_created"
  | "identity_associated"
  | "configuration_set_associated";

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
  ensure(domain: string, accountId: string, dkimRecordVerified: boolean): Promise<Result<{ repairs: SesRepair[] }, DbError>>;
  deregister(domain: string): Promise<Result<void, DbError>>;
}

/** SES gave up looking for the DKIM record; only a new identity makes it look again. */
const ABANDONED_DKIM_STATUSES = new Set(["FAILED", "NOT_STARTED"]);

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

  async ensure(domain: string, accountId: string, dkimRecordVerified: boolean): Promise<Result<{ repairs: SesRepair[] }, DbError>> {
    const repairs: SesRepair[] = [];
    try {
      // Format: arn:aws:ses:{region}:{accountId}:configuration-set/{name}
      const arnParts = this.configurationSetArn.split(":");
      const identityArn = `arn:aws:ses:${arnParts[3]}:${arnParts[4]}:identity/${domain}`;
      const configSetName = this.configurationSetArn.split("/").pop()!;

      let identity = await this.getIdentity(domain);
      if (identity && this.needsRecreate(identity, dkimRecordVerified)) {
        await this.sesv2.send(new DeleteEmailIdentityCommand({ EmailIdentity: domain }));
        identity = null;
        repairs.push("identity_recreated");
      }

      if (!identity) {
        await this.createIdentity(domain, accountId, configSetName);
        if (!repairs.includes("identity_recreated")) repairs.push("identity_created");
      } else if (identity.ConfigurationSetName !== configSetName) {
        await this.sesv2.send(new PutEmailIdentityConfigurationSetAttributesCommand({ EmailIdentity: domain, ConfigurationSetName: configSetName }));
        repairs.push("configuration_set");
      }

      // Custom MAIL FROM is what makes SPF align via the customer's bounce CNAME
      const mailFromDomain = `bounce.${domain}`;
      if (identity?.MailFromAttributes?.MailFromDomain !== mailFromDomain) {
        await this.sesv2.send(new PutEmailIdentityMailFromAttributesCommand({ EmailIdentity: domain, MailFromDomain: mailFromDomain }));
        repairs.push("mail_from");
      }

      // One tenant per account (name = accountId) isolates each customer's sending reputation
      if (await this.createTenantIfMissing(accountId)) repairs.push("tenant_created");

      const associated = await this.listTenantResourceArns(accountId);
      if (!associated.has(identityArn) || !identity) {
        await this.associate(accountId, identityArn);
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

  async deregister(domain: string): Promise<Result<void, DbError>> {
    try {
      await this.sesv2.send(new DeleteEmailIdentityCommand({ EmailIdentity: domain }));

      // The tenant is per-account and may still hold other domains, so it is kept. SES drops the
      // identity's tenant association itself when the identity is deleted.
      return ok(undefined);
    } catch (e: unknown) {
      if (isNotFound(e)) return ok(undefined);
      return err(dbError(e));
    }
  }

  private needsRecreate(identity: GetEmailIdentityCommandOutput, dkimRecordVerified: boolean): boolean {
    const dkim = identity.DkimAttributes;
    const signsWithOurKey = dkim?.SigningAttributesOrigin === "EXTERNAL" && (dkim.Tokens ?? []).includes(this.dkimSelector);
    if (!signsWithOurKey) return true;
    // Re-verifying before the customer's DKIM CNAME resolves would only fail again 72 hours later.
    return dkimRecordVerified && ABANDONED_DKIM_STATUSES.has(dkim?.Status ?? "");
  }

  private async getIdentity(domain: string): Promise<GetEmailIdentityCommandOutput | null> {
    try {
      return await this.sesv2.send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
    } catch (e: unknown) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  private async createIdentity(domain: string, accountId: string, configSetName: string): Promise<void> {
    try {
      await this.sesv2.send(new CreateEmailIdentityCommand({
        EmailIdentity: domain,
        ConfigurationSetName: configSetName,
        Tags: [{ Key: "AccountId", Value: accountId }],
        DkimSigningAttributes: {
          DomainSigningSelector: this.dkimSelector,
          DomainSigningPrivateKey: this.dkimPrivateKey,
        },
      }));
    } catch (e: unknown) {
      // A concurrent ensure for the same domain created it between our read and write
      if (!isAlreadyExists(e)) throw e;
    }
  }

  private async createTenantIfMissing(tenantName: string): Promise<boolean> {
    try {
      await this.sesv2.send(new GetTenantCommand({ TenantName: tenantName }));
      return false;
    } catch (e: unknown) {
      if (!isNotFound(e)) throw e;
    }
    try {
      await this.sesv2.send(new CreateTenantCommand({ TenantName: tenantName, Tags: [{ Key: "AccountId", Value: tenantName }] }));
      return true;
    } catch (e: unknown) {
      if (isAlreadyExists(e)) return false;
      throw e;
    }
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
