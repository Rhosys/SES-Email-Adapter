import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  SESv2Client,
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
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
import type { GetEmailIdentityCommandOutput } from "@aws-sdk/client-sesv2";
import { SesDomainIdentityService } from "../../src/email/domain-identity-service.js";

const sesMock = mockClient(SESv2Client);

const DOMAIN = "customer.example";
const ACCOUNT = "acc-1";
const CONFIG_SET_ARN = "arn:aws:ses:eu-central-1:111122223333:configuration-set/email-catcher-sending";
const IDENTITY_ARN = `arn:aws:ses:eu-central-1:111122223333:identity/${DOMAIN}`;
const DNS_READY = { dkimRecordVerified: true, bounceRecordVerified: true };
const DNS_MISSING = { dkimRecordVerified: false, bounceRecordVerified: false };
const ISO_8601_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function sesError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

function healthyIdentity(overrides: Partial<GetEmailIdentityCommandOutput> = {}): GetEmailIdentityCommandOutput {
  return {
    $metadata: {},
    ConfigurationSetName: "email-catcher-sending",
    DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: "SUCCESS", SigningEnabled: true },
    MailFromAttributes: { MailFromDomain: `bounce.${DOMAIN}`, MailFromDomainStatus: "SUCCESS", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" },
    ...overrides,
  };
}

const TENANT_ARN = "arn:aws:ses:eu-central-1:111122223333:tenant/acc-1/tn-123";
const STRICT_POLICY_ARN = "arn:aws:ses:eu-central-1:aws:reputation-policy/strict";

function serveHealthySetup(identity: GetEmailIdentityCommandOutput = healthyIdentity()): void {
  sesMock.on(GetEmailIdentityCommand).resolves(identity);
  sesMock.on(GetTenantCommand).resolves({ Tenant: { TenantName: ACCOUNT, TenantArn: TENANT_ARN } });
  sesMock.on(GetReputationEntityCommand).resolves({ ReputationEntity: { ReputationManagementPolicy: STRICT_POLICY_ARN } });
  sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [{ ResourceArn: IDENTITY_ARN }, { ResourceArn: CONFIG_SET_ARN }] });
}

const READS = new Set(["GetEmailIdentityCommand", "GetTenantCommand", "GetReputationEntityCommand", "ListTenantResourcesCommand"]);

function writesMade(): string[] {
  return sesMock.calls().map((c) => c.args[0].constructor.name).filter((name) => !READS.has(name));
}

const service = new SesDomainIdentityService(new SESv2Client({}), "mail", "PRIVATE-KEY", "platform.email.rhosys.cloud", CONFIG_SET_ARN);

beforeEach(() => {
  sesMock.reset();
});

describe("SesDomainIdentityService.ensure", () => {
  it("makes no changes when every piece of the SES setup is already correct", async () => {
    serveHealthySetup();

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result._unsafeUnwrap()).toEqual({ repairs: [] });
    expect(writesMade()).toEqual([]);
  });

  describe("a domain SES has never seen", () => {
    beforeEach(() => {
      serveHealthySetup();
      sesMock.on(GetEmailIdentityCommand)
        .rejectsOnce(sesError("NotFoundException"))
        .resolves(healthyIdentity({ MailFromAttributes: undefined, DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: "PENDING", SigningEnabled: true } }));
      sesMock.on(GetTenantCommand).rejectsOnce(sesError("NotFoundException")).resolves({ Tenant: { TenantName: ACCOUNT, TenantArn: TENANT_ARN } });
      sesMock.on(GetReputationEntityCommand).resolves({ ReputationEntity: { ReputationManagementPolicy: "arn:aws:ses:eu-central-1:aws:reputation-policy/standard" } });
      sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [] });
    });

    it("creates the identity signing with our key and configuration set, then the rest of the setup", async () => {
      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_MISSING);

      expect(result._unsafeUnwrap().repairs).toEqual(["identity_created", "mail_from", "tenant_created", "reputation_policy", "identity_associated", "configuration_set_associated"]);
      expect(sesMock.commandCalls(CreateEmailIdentityCommand)[0]!.args[0].input).toMatchObject({
        EmailIdentity: DOMAIN,
        ConfigurationSetName: "email-catcher-sending",
        DkimSigningAttributes: { DomainSigningSelector: "mail", DomainSigningPrivateKey: "PRIVATE-KEY" },
      });
      expect(sesMock.commandCalls(CreateTenantResourceAssociationCommand).map((c) => c.args[0].input)).toEqual([
        { TenantName: ACCOUNT, ResourceArn: IDENTITY_ARN },
        { TenantName: ACCOUNT, ResourceArn: CONFIG_SET_ARN },
      ]);
    });

    it("tags the identity and the tenant with the account and an ISO8601 CreatedTime", async () => {
      await service.ensure(DOMAIN, ACCOUNT, DNS_MISSING);

      for (const tags of [sesMock.commandCalls(CreateEmailIdentityCommand)[0]!.args[0].input.Tags, sesMock.commandCalls(CreateTenantCommand)[0]!.args[0].input.Tags]) {
        expect(tags).toContainEqual({ Key: "AccountId", Value: ACCOUNT });
        expect(tags?.find((t) => t.Key === "CreatedTime")?.Value).toMatch(ISO_8601_UTC);
      }
    });
  });

  it("checks the identity SES reports when creating it says it already exists, without recreating it", async () => {
    serveHealthySetup();
    sesMock.on(GetEmailIdentityCommand).rejectsOnce(sesError("NotFoundException")).resolves(healthyIdentity({ ConfigurationSetName: "something-else" }));
    sesMock.on(CreateEmailIdentityCommand).rejects(sesError("AlreadyExistsException"));

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result._unsafeUnwrap().repairs).toEqual(["configuration_set"]);
    expect(sesMock.commandCalls(DeleteEmailIdentityCommand)).toHaveLength(0);
  });

  it("fails when the identity still cannot be found after creating it", async () => {
    serveHealthySetup();
    sesMock.on(GetEmailIdentityCommand).rejects(sesError("NotFoundException"));

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result.isErr()).toBe(true);
  });

  it("finishes the remaining setup when the identity exists but an earlier attempt stopped partway", async () => {
    serveHealthySetup(healthyIdentity({ MailFromAttributes: undefined }));
    sesMock.on(GetTenantCommand).rejectsOnce(sesError("NotFoundException")).resolves({ Tenant: { TenantName: ACCOUNT, TenantArn: TENANT_ARN } });
    sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [] });

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result._unsafeUnwrap().repairs).toEqual(["mail_from", "tenant_created", "identity_associated", "configuration_set_associated"]);
    expect(sesMock.commandCalls(CreateEmailIdentityCommand)).toHaveLength(0);
  });

  it("points the identity back at our configuration set when it has drifted", async () => {
    serveHealthySetup(healthyIdentity({ ConfigurationSetName: "something-else" }));

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result._unsafeUnwrap().repairs).toEqual(["configuration_set"]);
    expect(sesMock.commandCalls(PutEmailIdentityConfigurationSetAttributesCommand)[0]!.args[0].input).toEqual({ EmailIdentity: DOMAIN, ConfigurationSetName: "email-catcher-sending" });
  });

  it("associates only the resource missing from the account's tenant, including our configuration set", async () => {
    serveHealthySetup();
    sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [{ ResourceArn: IDENTITY_ARN }] });

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result._unsafeUnwrap().repairs).toEqual(["configuration_set_associated"]);
    expect(sesMock.commandCalls(CreateTenantResourceAssociationCommand).map((c) => c.args[0].input)).toEqual([{ TenantName: ACCOUNT, ResourceArn: CONFIG_SET_ARN }]);
  });

  describe("tenant reputation policy", () => {
    it.each(["standard", "none"])("moves a tenant on the %s policy to strict", async (policy) => {
      serveHealthySetup();
      sesMock.on(GetReputationEntityCommand).resolves({ ReputationEntity: { ReputationManagementPolicy: `arn:aws:ses:eu-central-1:aws:reputation-policy/${policy}` } });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual(["reputation_policy"]);
      expect(sesMock.commandCalls(UpdateReputationEntityPolicyCommand)[0]!.args[0].input).toEqual({
        ReputationEntityType: "RESOURCE",
        ReputationEntityReference: TENANT_ARN,
        ReputationEntityPolicy: STRICT_POLICY_ARN,
      });
    });

    it("reads the policy of the account's tenant by its ARN", async () => {
      serveHealthySetup();

      await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(sesMock.commandCalls(GetReputationEntityCommand)[0]!.args[0].input).toEqual({ ReputationEntityType: "RESOURCE", ReputationEntityReference: TENANT_ARN });
    });

    it("leaves a tenant already on strict alone", async () => {
      serveHealthySetup();

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual([]);
      expect(sesMock.commandCalls(UpdateReputationEntityPolicyCommand)).toHaveLength(0);
    });

    it("checks the tenant SES reports when creating it says it already exists", async () => {
      serveHealthySetup();
      sesMock.on(GetTenantCommand).rejectsOnce(sesError("NotFoundException")).resolves({ Tenant: { TenantName: ACCOUNT, TenantArn: TENANT_ARN } });
      sesMock.on(CreateTenantCommand).rejects(sesError("AlreadyExistsException"));

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual([]);
    });
  });

  it("reads every page of the tenant's resources before deciding an association is missing", async () => {
    serveHealthySetup();
    sesMock.on(ListTenantResourcesCommand, { TenantName: ACCOUNT }).resolvesOnce({ TenantResources: [{ ResourceArn: CONFIG_SET_ARN }], NextToken: "page-2" });
    sesMock.on(ListTenantResourcesCommand, { TenantName: ACCOUNT, NextToken: "page-2" }).resolves({ TenantResources: [{ ResourceArn: IDENTITY_ARN }] });

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result._unsafeUnwrap().repairs).toEqual([]);
  });

  describe("DKIM", () => {
    function withDkim(dkim: NonNullable<GetEmailIdentityCommandOutput["DkimAttributes"]>): void {
      serveHealthySetup(healthyIdentity({ DkimAttributes: dkim }));
    }

    it("puts our BYODKIM key back in place when the identity signs with anything else", async () => {
      withDkim({ SigningAttributesOrigin: "AWS_SES", Tokens: ["abc", "def", "ghi"], Status: "PENDING", SigningEnabled: true });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_MISSING);

      expect(result._unsafeUnwrap().repairs).toEqual(["dkim_signing_key"]);
      expect(sesMock.commandCalls(PutEmailIdentityDkimSigningAttributesCommand).map((c) => c.args[0].input)).toEqual([
        { EmailIdentity: DOMAIN, SigningAttributesOrigin: "EXTERNAL", SigningAttributes: { DomainSigningSelector: "mail", DomainSigningPrivateKey: "PRIVATE-KEY" } },
      ]);
      expect(sesMock.commandCalls(DeleteEmailIdentityCommand)).toHaveLength(0);
    });

    it.each(["FAILED", "NOT_STARTED"] as const)("restarts verification by clearing and re-applying our key when SES reports %s and the customer's DKIM record resolves", async (status) => {
      withDkim({ SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: status, SigningEnabled: true });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual(["dkim_verification_restarted"]);
      expect(sesMock.commandCalls(PutEmailIdentityDkimSigningAttributesCommand).map((c) => c.args[0].input.SigningAttributesOrigin)).toEqual(["AWS_SES", "EXTERNAL"]);
      expect(sesMock.commandCalls(DeleteEmailIdentityCommand)).toHaveLength(0);
    });

    it("does not restart verification while the customer's DKIM record is still missing, since SES would only fail again", async () => {
      withDkim({ SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: "FAILED", SigningEnabled: true });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_MISSING);

      expect(result._unsafeUnwrap().repairs).toEqual([]);
    });

    it.each(["PENDING", "TEMPORARY_FAILURE"] as const)("leaves DKIM alone while SES is still checking (%s)", async (status) => {
      withDkim({ SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: status, SigningEnabled: true });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual([]);
    });

    it("turns DKIM signing back on when it was switched off", async () => {
      withDkim({ SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: "SUCCESS", SigningEnabled: false });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual(["dkim_signing_enabled"]);
      expect(sesMock.commandCalls(PutEmailIdentityDkimAttributesCommand)[0]!.args[0].input).toEqual({ EmailIdentity: DOMAIN, SigningEnabled: true });
    });
  });

  describe("MAIL FROM", () => {
    function withMailFrom(mailFrom: GetEmailIdentityCommandOutput["MailFromAttributes"]): void {
      serveHealthySetup(healthyIdentity({ MailFromAttributes: mailFrom }));
    }

    it("sets the bounce MAIL FROM when it points anywhere else", async () => {
      withMailFrom({ MailFromDomain: "mail.other.example", MailFromDomainStatus: "SUCCESS", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual(["mail_from"]);
      expect(sesMock.commandCalls(PutEmailIdentityMailFromAttributesCommand).map((c) => c.args[0].input)).toEqual([{ EmailIdentity: DOMAIN, MailFromDomain: `bounce.${DOMAIN}` }]);
    });

    it("restarts verification by clearing and setting it again when SES gave up and the customer's bounce record resolves", async () => {
      withMailFrom({ MailFromDomain: `bounce.${DOMAIN}`, MailFromDomainStatus: "FAILED", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" });

      const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

      expect(result._unsafeUnwrap().repairs).toEqual(["mail_from_verification_restarted"]);
      expect(sesMock.commandCalls(PutEmailIdentityMailFromAttributesCommand).map((c) => c.args[0].input)).toEqual([
        { EmailIdentity: DOMAIN },
        { EmailIdentity: DOMAIN, MailFromDomain: `bounce.${DOMAIN}` },
      ]);
    });

    it("does not restart verification while the customer's bounce record is still missing", async () => {
      withMailFrom({ MailFromDomain: `bounce.${DOMAIN}`, MailFromDomainStatus: "FAILED", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" });

      const result = await service.ensure(DOMAIN, ACCOUNT, { dkimRecordVerified: true, bounceRecordVerified: false });

      expect(result._unsafeUnwrap().repairs).toEqual([]);
    });
  });

  it("returns an error when SES cannot be read, without attempting any change", async () => {
    serveHealthySetup();
    sesMock.on(GetEmailIdentityCommand).rejects(sesError("TooManyRequestsException"));

    const result = await service.ensure(DOMAIN, ACCOUNT, DNS_READY);

    expect(result.isErr()).toBe(true);
    expect(writesMade()).toEqual([]);
  });
});

describe("SesDomainIdentityService.deregister", () => {
  it("removes the identity from the account's tenant before deleting it, because SES refuses otherwise", async () => {
    sesMock.on(DeleteTenantResourceAssociationCommand).resolves({});
    sesMock.on(DeleteEmailIdentityCommand).resolves({});

    const result = await service.deregister(DOMAIN, ACCOUNT);

    expect(result.isOk()).toBe(true);
    expect(writesMade()).toEqual(["DeleteTenantResourceAssociationCommand", "DeleteEmailIdentityCommand"]);
    expect(sesMock.commandCalls(DeleteTenantResourceAssociationCommand)[0]!.args[0].input).toEqual({ TenantName: ACCOUNT, ResourceArn: IDENTITY_ARN });
  });

  it("keeps the account's tenant and configuration set association for its other domains", async () => {
    sesMock.on(DeleteTenantResourceAssociationCommand).resolves({});
    sesMock.on(DeleteEmailIdentityCommand).resolves({});

    await service.deregister(DOMAIN, ACCOUNT);

    expect(sesMock.commandCalls(DeleteTenantResourceAssociationCommand).map((c) => c.args[0].input.ResourceArn)).not.toContain(CONFIG_SET_ARN);
  });

  it("succeeds when the association and the identity are already gone", async () => {
    sesMock.on(DeleteTenantResourceAssociationCommand).rejects(sesError("NotFoundException"));
    sesMock.on(DeleteEmailIdentityCommand).rejects(sesError("NotFoundException"));

    const result = await service.deregister(DOMAIN, ACCOUNT);

    expect(result.isOk()).toBe(true);
  });

  it("does not delete the identity when removing its tenant association fails", async () => {
    sesMock.on(DeleteTenantResourceAssociationCommand).rejects(sesError("TooManyRequestsException"));

    const result = await service.deregister(DOMAIN, ACCOUNT);

    expect(result.isErr()).toBe(true);
    expect(sesMock.commandCalls(DeleteEmailIdentityCommand)).toHaveLength(0);
  });
});
