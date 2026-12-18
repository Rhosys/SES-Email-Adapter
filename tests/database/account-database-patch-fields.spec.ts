import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { AccountDatabase } from "../../src/database/account-database.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

// Pins what PATCH bodies the request schemas accept but the update methods never write.
describe("PATCH fields accepted by the schema but not written", () => {
  let db: AccountDatabase;
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });
    ddbMock.on(GetCommand).resolves({ Item: {} });
    db = new AccountDatabase(createMockLogger());
  });

  it("updateView never writes layout (UpdateViewRequest accepts it, so PATCH /views returns 200 and drops it)", async () => {
    await db.updateView("acct-1", "view-1", { layout: [{ column: "subject" }] });

    const expression = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input.UpdateExpression;
    expect(expression).not.toContain("layout");
  });

  it("updateLabel never writes applyInstruction (UpdateLabelRequest accepts it); with nothing else to set it only reads", async () => {
    await db.updateLabel("acct-1", "label-1", { applyInstruction: "Apply to invoices" });

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
  });

  it("updateLabel never writes name (UpdateLabelRequest accepts it)", async () => {
    await db.updateLabel("acct-1", "label-1", { name: "renamed", color: "red" });

    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input.UpdateExpression).toBe("SET color = :color");
  });

  it("updateAccount already clears digest and the calendar forwarding target on null", async () => {
    await db.updateAccount("acct-1", { digest: null, defaultCalendarInviteForwardingTargetId: null });

    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input.UpdateExpression).toContain("REMOVE digest, defaultCalendarInviteForwardingTargetId");
  });
});
