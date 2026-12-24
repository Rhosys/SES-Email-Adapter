import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { isInboundEmailSignalData } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

// Signals stored before headers kept every occurrence hold one string per header and none of the
// typed header fields.
const LEGACY_INBOUND_ITEM = {
  pk: "SIG#acct-1#ses-1",
  sk: "ITEM",
  id: "sgn-1",
  signalLookupId: "ses-1",
  threadId: "thr-1",
  accountId: "acct-1",
  source: "email",
  type: "email",
  status: "active",
  labels: [],
  createdAt: "2026-05-01T00:00:00Z",
  data: {
    receivedAt: "2026-05-01T00:00:00Z",
    summary: "s",
    from: { address: "a@example.com" },
    to: [{ address: "me@example.com" }],
    cc: [],
    subject: "hi",
    attachments: [],
    headers: { "message-id": "<m1@example.com>", "x-mailer": "Mailer 1" },
    recipientAddress: "me@example.com",
    tags: [],
    s3Key: "emails/ses-1",
    providerMessageId: "ses-1",
    envelopeSender: "bounces@example.com",
    verifiedDkimDomains: [],
    workflow: "unspecified",
    workflowData: { workflow: "unspecified" },
    actions: [],
  },
};

describe("ThreadDatabase — inbound signals stored before every header occurrence was kept", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  it("reads each stored header value as a one-item list and every typed header field as null", async () => {
    ddbMock.on(GetCommand).resolves({ Item: LEGACY_INBOUND_ITEM });

    const result = await new ThreadDatabase(createMockLogger()).getSignalByMessageId("acct-1", "ses-1");

    const data = result._unsafeUnwrap()!.data;
    if (!isInboundEmailSignalData(data)) throw new Error("expected inbound email data");
    expect(data.headers).toEqual({ "message-id": ["<m1@example.com>"], "x-mailer": ["Mailer 1"] });
    expect(data).toMatchObject({
      messageId: null, inReplyTo: null, references: null, returnPath: null, autoSubmitted: null,
      listUnsubscribe: null, listUnsubscribePost: null, forwardedTo: null, contentLanguage: null, hopCount: null,
    });
  });

  it("leaves a signal stored with header lists and typed fields as it is", async () => {
    const current = {
      ...LEGACY_INBOUND_ITEM,
      data: {
        ...LEGACY_INBOUND_ITEM.data,
        headers: { received: ["from a", "from b"] },
        messageId: "<m1@example.com>", inReplyTo: null, references: ["<a@example.com>"], returnPath: "<>", autoSubmitted: null,
        listUnsubscribe: null, listUnsubscribePost: null, forwardedTo: null, contentLanguage: "de", hopCount: 2,
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: current });

    const result = await new ThreadDatabase(createMockLogger()).getSignalByMessageId("acct-1", "ses-1");

    expect(result._unsafeUnwrap()!.data).toEqual(current.data);
  });
});
