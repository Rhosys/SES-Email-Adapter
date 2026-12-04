import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  SESv2Client,
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
  PutEmailIdentityConfigurationSetAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  GetTenantCommand,
  CreateTenantCommand,
  ListTenantResourcesCommand,
  CreateTenantResourceAssociationCommand,
} from "@aws-sdk/client-sesv2";
import type { GetEmailIdentityCommandOutput } from "@aws-sdk/client-sesv2";
import { SesDomainIdentityService } from "../../src/email/domain-identity-service.js";

const sesMock = mockClient(SESv2Client);

const DOMAIN = "customer.example";
const ACCOUNT = "acc-1";
const CONFIG_SET_ARN = "arn:aws:ses:eu-central-1:111122223333:configuration-set/email-catcher-sending";
const IDENTITY_ARN = `arn:aws:ses:eu-central-1:111122223333:identity/${DOMAIN}`;

function sesError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

function healthyIdentity(overrides: Partial<GetEmailIdentityCommandOutput> = {}): GetEmailIdentityCommandOutput {
  return {
    $metadata: {},
    ConfigurationSetName: "email-catcher-sending",
    DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: "SUCCESS" },
    MailFromAttributes: { MailFromDomain: `bounce.${DOMAIN}`, MailFromDomainStatus: "SUCCESS", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" },
    ...overrides,
  };
}

function serveHealthySetup(identity: GetEmailIdentityCommandOutput = healthyIdentity()): void {
  sesMock.on(GetEmailIdentityCommand).resolves(identity);
  sesMock.on(GetTenantCommand).resolves({});
  sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [{ ResourceArn: IDENTITY_ARN }, { ResourceArn: CONFIG_SET_ARN }] });
  sesMock.on(CreateEmailIdentityCommand).resolves({});
  sesMock.on(DeleteEmailIdentityCommand).resolves({});
  sesMock.on(PutEmailIdentityConfigurationSetAttributesCommand).resolves({});
  sesMock.on(PutEmailIdentityMailFromAttributesCommand).resolves({});
  sesMock.on(CreateTenantCommand).resolves({});
  sesMock.on(CreateTenantResourceAssociationCommand).resolves({});
}

function writesMade(): string[] {
  const reads = new Set(["GetEmailIdentityCommand", "GetTenantCommand", "ListTenantResourcesCommand"]);
  return sesMock.calls().map((c) => c.args[0].constructor.name).filter((name) => !reads.has(name));
}

const service = new SesDomainIdentityService(new SESv2Client({}), "mail", "PRIVATE-KEY", "platform.email.rhosys.cloud", CONFIG_SET_ARN);

beforeEach(() => {
  sesMock.reset();
});

describe("SesDomainIdentityService.ensure", () => {
  it("makes no changes when every piece of the SES setup is already correct", async () => {
    serveHealthySetup();

    const result = await service.ensure(DOMAIN, ACCOUNT, true);

    expect(result._unsafeUnwrap()).toEqual({ repairs: [] });
    expect(writesMade()).toEqual([]);
  });

  it("creates the full setup for a domain SES has never seen", async () => {
    serveHealthySetup();
    sesMock.on(GetEmailIdentityCommand).rejects(sesError("NotFoundException"));
    sesMock.on(GetTenantCommand).rejects(sesError("NotFoundException"));
    sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [] });

    const result = await service.ensure(DOMAIN, ACCOUNT, false);

    expect(result._unsafeUnwrap().repairs).toEqual(["identity_created", "mail_from", "tenant_created", "identity_associated", "configuration_set_associated"]);
    const create = sesMock.commandCalls(CreateEmailIdentityCommand)[0]!.args[0].input;
    expect(create).toMatchObject({
      EmailIdentity: DOMAIN,
      ConfigurationSetName: "email-catcher-sending",
      DkimSigningAttributes: { DomainSigningSelector: "mail", DomainSigningPrivateKey: "PRIVATE-KEY" },
    });
    expect(sesMock.commandCalls(CreateTenantCommand)[0]!.args[0].input.TenantName).toBe(ACCOUNT);
  });

  it("finishes the remaining setup when the identity exists but an earlier attempt stopped partway", async () => {
    serveHealthySetup(healthyIdentity({ MailFromAttributes: undefined }));
    sesMock.on(GetTenantCommand).rejects(sesError("NotFoundException"));
    sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [] });

    const result = await service.ensure(DOMAIN, ACCOUNT, false);

    expect(result._unsafeUnwrap().repairs).toEqual(["mail_from", "tenant_created", "identity_associated", "configuration_set_associated"]);
    expect(sesMock.commandCalls(CreateEmailIdentityCommand)).toHaveLength(0);
  });

  it("points the identity back at our configuration set when it has drifted", async () => {
    serveHealthySetup(healthyIdentity({ ConfigurationSetName: "something-else" }));

    const result = await service.ensure(DOMAIN, ACCOUNT, true);

    expect(result._unsafeUnwrap().repairs).toEqual(["configuration_set"]);
    expect(sesMock.commandCalls(PutEmailIdentityConfigurationSetAttributesCommand)[0]!.args[0].input).toEqual({ EmailIdentity: DOMAIN, ConfigurationSetName: "email-catcher-sending" });
  });

  it("restores the bounce MAIL FROM when it has drifted", async () => {
    serveHealthySetup(healthyIdentity({ MailFromAttributes: { MailFromDomain: "mail.other.example", MailFromDomainStatus: "SUCCESS", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" } }));

    const result = await service.ensure(DOMAIN, ACCOUNT, true);

    expect(result._unsafeUnwrap().repairs).toEqual(["mail_from"]);
    expect(sesMock.commandCalls(PutEmailIdentityMailFromAttributesCommand)[0]!.args[0].input).toEqual({ EmailIdentity: DOMAIN, MailFromDomain: `bounce.${DOMAIN}` });
  });

  it("re-associates only the resource missing from the account's tenant", async () => {
    serveHealthySetup();
    sesMock.on(ListTenantResourcesCommand).resolves({ TenantResources: [{ ResourceArn: CONFIG_SET_ARN }] });

    const result = await service.ensure(DOMAIN, ACCOUNT, true);

    expect(result._unsafeUnwrap().repairs).toEqual(["identity_associated"]);
    expect(sesMock.commandCalls(CreateTenantResourceAssociationCommand).map((c) => c.args[0].input.ResourceArn)).toEqual([IDENTITY_ARN]);
  });

  it("reads every page of the tenant's resources before deciding an association is missing", async () => {
    serveHealthySetup();
    sesMock.on(ListTenantResourcesCommand, { TenantName: ACCOUNT }).resolvesOnce({ TenantResources: [{ ResourceArn: CONFIG_SET_ARN }], NextToken: "page-2" });
    sesMock.on(ListTenantResourcesCommand, { TenantName: ACCOUNT, NextToken: "page-2" }).resolves({ TenantResources: [{ ResourceArn: IDENTITY_ARN }] });

    const result = await service.ensure(DOMAIN, ACCOUNT, true);

    expect(result._unsafeUnwrap().repairs).toEqual([]);
  });

  describe("SES gave up verifying DKIM", () => {
    it.each(["FAILED", "NOT_STARTED"])("recreates the identity when SES reports %s and the customer's DKIM record now resolves", async (status) => {
      serveHealthySetup(healthyIdentity({ DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: status as "FAILED" } }));

      const result = await service.ensure(DOMAIN, ACCOUNT, true);

      expect(result._unsafeUnwrap().repairs).toEqual(["identity_recreated", "mail_from", "identity_associated"]);
      expect(writesMade().slice(0, 2)).toEqual(["DeleteEmailIdentityCommand", "CreateEmailIdentityCommand"]);
    });

    it("leaves the identity alone while the customer's DKIM record is still missing, since SES would fail again", async () => {
      serveHealthySetup(healthyIdentity({ DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: "FAILED" } }));

      const result = await service.ensure(DOMAIN, ACCOUNT, false);

      expect(result._unsafeUnwrap().repairs).toEqual([]);
      expect(sesMock.commandCalls(DeleteEmailIdentityCommand)).toHaveLength(0);
    });

    it.each(["PENDING", "TEMPORARY_FAILURE"])("leaves the identity alone while SES is still checking (%s)", async (status) => {
      serveHealthySetup(healthyIdentity({ DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Tokens: ["mail"], Status: status as "PENDING" } }));

      const result = await service.ensure(DOMAIN, ACCOUNT, true);

      expect(result._unsafeUnwrap().repairs).toEqual([]);
      expect(sesMock.commandCalls(DeleteEmailIdentityCommand)).toHaveLength(0);
    });
  });

  it("recreates an identity that is not signing with our DKIM key, because customer CNAMEs only point at ours", async () => {
    serveHealthySetup(healthyIdentity({ DkimAttributes: { SigningAttributesOrigin: "AWS_SES", Tokens: ["abc", "def", "ghi"], Status: "PENDING" } }));

    const result = await service.ensure(DOMAIN, ACCOUNT, false);

    expect(result._unsafeUnwrap().repairs[0]).toBe("identity_recreated");
    expect(sesMock.commandCalls(CreateEmailIdentityCommand)).toHaveLength(1);
  });

  it("returns an error when SES cannot be read, without attempting any change", async () => {
    serveHealthySetup();
    sesMock.on(GetEmailIdentityCommand).rejects(sesError("TooManyRequestsException"));

    const result = await service.ensure(DOMAIN, ACCOUNT, true);

    expect(result.isErr()).toBe(true);
    expect(writesMade()).toEqual([]);
  });
});
