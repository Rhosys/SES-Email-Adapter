import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Resource } from "../../src/types/index.js";
import { createApp } from "../../src/api/app.js";
import { makeAppDeps } from "../helpers/app-deps.js";
import { DateTime } from "luxon";
import { encodeResourceId, isPastEvent } from "../../src/resource/resource-api.js";
import type { AuthService, AccessService } from "../../src/api/app.js";
import type { ResourceDatabase } from "../../src/resource/resource-database.js";
import { ok } from "../../src/errors.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const TEST_ACCOUNT_ID = "acct-resources-001";
const A = `/accounts/${TEST_ACCOUNT_ID}`;

function makeAuth(): AuthService {
  return { verify: vi.fn().mockResolvedValue(ok({ userId: "user-001" })) };
}

function makeAccess(): AccessService & { checkAccess: ReturnType<typeof vi.fn> } {
  return {
    listUsers: vi.fn().mockResolvedValue(ok([])),
    listAccountsForUser: vi.fn().mockResolvedValue(ok([])),
    addUser: vi.fn().mockResolvedValue(ok(undefined)),
    updateUserRole: vi.fn().mockResolvedValue(ok(undefined)),
    removeUser: vi.fn().mockResolvedValue(ok(undefined)),
    checkAccess: vi.fn().mockResolvedValue(undefined),
    createInvite: vi.fn().mockResolvedValue(ok({ inviteId: "inv-test" })),
    getLinkedIdentity: vi.fn().mockResolvedValue(ok({ connectionUserId: "google-sub-12345" })),
    getUserProfile: vi.fn().mockReturnValue(Promise.resolve(ok({}))),
  } as unknown as AccessService & { checkAccess: ReturnType<typeof vi.fn> };
}

function makeResource(overrides: Partial<Resource> = {}): Resource {
  return {
    accountId: TEST_ACCOUNT_ID,
    threadId: "thr-001",
    workflow: "package",
    resourceKey: "123-456",
    status: "active",
    expectedResolutionDate: "2024-07-01T00:00:00Z",
    assets: [],
    createdAt: "2024-06-15T10:00:00Z",
    updatedAt: "2024-06-15T10:00:00Z",
    ...overrides,
  };
}

function makeResourceDb() {
  return {
    saveResource: vi.fn(),
    getResource: vi.fn().mockResolvedValue(ok(null)),
    listResources: vi.fn().mockResolvedValue(ok({ items: [] })),
    listResourcesByThread: vi.fn().mockResolvedValue(ok([])),
    setResourceStatus: vi.fn(),
  };
}

async function req(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer valid-token" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
}

describe("Resources API", () => {
  let resourceDb: ReturnType<typeof makeResourceDb>;
  let access: ReturnType<typeof makeAccess>;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    resourceDb = makeResourceDb();
    access = makeAccess();
    app = createApp(makeAppDeps({
      resourceDb: resourceDb as unknown as ResourceDatabase,
      auth: makeAuth(),
      access,
      logger: createMockLogger(),
    }));
  });

  describe("GET /accounts/:accountId/resources", () => {
    it("queries the active and complete statuses, never suggested, when no status param is provided", async () => {
      resourceDb.listResources.mockResolvedValue(ok({ items: [makeResource()] }));

      const res = await req(app, "GET", `${A}/resources`);

      expect(res.status).toBe(200);
      expect(resourceDb.listResources).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "active", {});
      expect(resourceDb.listResources).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "complete", {});
      const body = await res.json() as { resources: unknown[] };
      expect(resourceDb.listResources).toHaveBeenCalledTimes(2);
      // Called for both statuses — each returns 1 item, merged = 2
      expect(body.resources).toHaveLength(2);
    });

    it("spans every resource workflow when workflow is omitted", async () => {
      resourceDb.listResources.mockResolvedValue(ok({
        items: [makeResource({ workflow: "package" }), makeResource({ workflow: "travel", resourceKey: "UA123" })],
      }));

      const res = await req(app, "GET", `${A}/resources`);
      const body = await res.json() as { resources: Array<{ workflow: string }> };

      // Both statuses queried, each returns package+travel = 4 total (2 per status)
      expect(body.resources.map(r => r.workflow).sort()).toEqual(["package", "package", "travel", "travel"]);
    });

    it("omits stored items whose workflow no longer produces resources (notice)", async () => {
      const items = [makeResource({ workflow: "package" }), makeResource({ workflow: "notice", resourceKey: "2026-12-24" })];
      resourceDb.listResources.mockResolvedValue(ok({ items }));
      resourceDb.listResourcesByThread.mockResolvedValue(ok(items));

      for (const path of [`${A}/resources?status=active`, `${A}/threads/thr-001/resources`]) {
        const body = await (await req(app, "GET", path)).json() as { resources: Array<{ workflow: string }> };
        expect(body.resources.map(r => r.workflow)).toEqual(["package"]);
      }
    });

    it("filters the DB result set to the requested workflow (GSI is not workflow-scoped)", async () => {
      resourceDb.listResources.mockResolvedValue(ok({
        items: [makeResource({ workflow: "package" }), makeResource({ workflow: "travel", resourceKey: "UA123" })],
      }));

      const res = await req(app, "GET", `${A}/resources?workflow=package`);

      expect(resourceDb.listResources).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "active", {});
      expect(resourceDb.listResources).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "complete", {});
      const body = await res.json() as { resources: Array<{ workflow: string }> };
      // 2 "package" items (1 from each status query)
      expect(body.resources).toHaveLength(2);
      expect(body.resources.every(r => r.workflow === "package")).toBe(true);
    });

    it("passes an explicit status through", async () => {
      resourceDb.listResources.mockResolvedValue(ok({ items: [] }));

      await req(app, "GET", `${A}/resources?workflow=package&status=complete`);

      expect(resourceDb.listResources).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "complete", {});
    });

    it("passes dateFrom/dateTo through for the native range query (e.g. today/this week across all workflows)", async () => {
      resourceDb.listResources.mockResolvedValue(ok({ items: [] }));

      await req(app, "GET", `${A}/resources?dateFrom=2024-07-01&dateTo=2024-07-04`);

      expect(resourceDb.listResources).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "active", {
        dateFrom: "2024-07-01", dateTo: "2024-07-04",
      });
    });

    it("maps each resource's public id to an encoded threadId+sk composite", async () => {
      resourceDb.listResources.mockResolvedValue(ok({ items: [makeResource()] }));

      const res = await req(app, "GET", `${A}/resources?workflow=package`);
      const body = await res.json() as { resources: Array<{ resourceId: string; threadId: string }> };

      expect(body.resources[0]!.resourceId).toBe(encodeResourceId("thr-001", "package#123-456"));
      expect(body.resources[0]!.threadId).toBe("thr-001");
    });

    it("400s on a workflow that never produces a resource (e.g. auth)", async () => {
      const res = await req(app, "GET", `${A}/resources?workflow=auth`);
      expect(res.status).toBe(400);
      expect(resourceDb.listResources).not.toHaveBeenCalled();
    });

    it("400s on an unrecognized status value", async () => {
      const res = await req(app, "GET", `${A}/resources?workflow=package&status=bogus`);
      expect(res.status).toBe(400);
      expect(resourceDb.listResources).not.toHaveBeenCalled();
    });

    it("400s on status=suggested — suggestions are only listed for their own thread", async () => {
      const res = await req(app, "GET", `${A}/resources?status=suggested`);
      expect(res.status).toBe(400);
      expect(resourceDb.listResources).not.toHaveBeenCalled();
    });

    it("authorizes the list route against the account-level URI (no resourceId to scope to)", async () => {
      resourceDb.listResources.mockResolvedValue(ok({ items: [] }));
      await req(app, "GET", `${A}/resources?workflow=package`);
      expect(access.checkAccess).toHaveBeenCalledWith("user-001", `accounts/${TEST_ACCOUNT_ID}/resources`, "resources:read");
    });
  });

  describe("GET /accounts/:accountId/threads/:threadId/resources", () => {
    it("omits past events but keeps upcoming events and past non-event resources", async () => {
      resourceDb.listResourcesByThread.mockResolvedValue(ok([
        makeResource({ workflow: "events", resourceKey: "past", title: "Past meetup", expectedResolutionDate: "2020-01-01" }),
        makeResource({ workflow: "events", resourceKey: "future", title: "Future meetup", expectedResolutionDate: "2999-01-01" }),
        makeResource({ workflow: "payments", resourceKey: "inv-1", expectedResolutionDate: "2020-01-01" }),
      ]));

      const res = await req(app, "GET", `${A}/threads/thr-001/resources`);

      expect(res.status).toBe(200);
      const body = await res.json() as { resources: Array<{ title?: string; workflow: string }> };
      expect(body.resources.map(r => r.title ?? r.workflow).sort()).toEqual(["Future meetup", "payments"]);
    });

    it("returns suggested events", async () => {
      resourceDb.listResourcesByThread.mockResolvedValue(ok([
        makeResource({ workflow: "events", resourceKey: "Meetup", title: "Meetup", status: "suggested", expectedResolutionDate: DateTime.utc().plus({ days: 4 }).toISO() }),
      ]));

      const body = await (await req(app, "GET", `${A}/threads/thr-001/resources`)).json() as { resources: Array<{ status: string }> };
      expect(body.resources.map(r => r.status)).toEqual(["suggested"]);
    });

    it("omits past events regardless of status", async () => {
      resourceDb.listResourcesByThread.mockResolvedValue(ok([
        makeResource({ workflow: "events", resourceKey: "a", title: "Active", status: "active", expectedResolutionDate: "2020-01-01" }),
        makeResource({ workflow: "events", resourceKey: "c", title: "Complete", status: "complete", expectedResolutionDate: "2020-01-02" }),
      ]));

      const res = await req(app, "GET", `${A}/threads/thr-001/resources`);
      const body = await res.json() as { resources: unknown[] };
      expect(body.resources).toHaveLength(0);
    });

    it("does not filter past events from the account-wide list endpoint", async () => {
      resourceDb.listResources.mockResolvedValue(ok({
        items: [makeResource({ workflow: "events", resourceKey: "past", expectedResolutionDate: "2020-01-01" })],
      }));

      const res = await req(app, "GET", `${A}/resources?status=active`);
      const body = await res.json() as { resources: unknown[] };
      expect(body.resources).toHaveLength(1);
    });
  });

  describe("isPastEvent", () => {
    const now = DateTime.fromISO("2026-09-30T10:00:00Z", { zone: "utc" });

    it("only applies to the events workflow", () => {
      expect(isPastEvent(makeResource({ workflow: "travel", expectedResolutionDate: "2020-01-01T00:00:00.000Z" }), now)).toBe(false);
    });

    it("compares expectedResolutionDate to now, ignoring displayDate", () => {
      expect(isPastEvent(makeResource({ workflow: "events", displayDate: "2026-10-05", expectedResolutionDate: "2026-09-30T09:59:00.000Z" }), now)).toBe(true);
      expect(isPastEvent(makeResource({ workflow: "events", displayDate: "2020-01-01", expectedResolutionDate: "2026-09-30T10:01:00.000Z" }), now)).toBe(false);
    });

    it("does not hide events with an unparseable date", () => {
      expect(isPastEvent(makeResource({ workflow: "events", expectedResolutionDate: "not-a-date" }), now)).toBe(false);
    });
  });

  describe("GET /accounts/:accountId/resources/:resourceId", () => {
    it("404s on a malformed/undecodable resourceId", async () => {
      const res = await req(app, "GET", `${A}/resources/not-a-real-id`);
      expect(res.status).toBe(404);
      expect(resourceDb.getResource).not.toHaveBeenCalled();
    });

    it("decodes the id, fetches by threadId+sk, and returns 200 on a match", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource()));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "GET", `${A}/resources/${resourceId}`);

      expect(res.status).toBe(200);
      expect(resourceDb.getResource).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "thr-001", "package#123-456");
    });

    it("404s when getResource returns null", async () => {
      resourceDb.getResource.mockResolvedValue(ok(null));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "GET", `${A}/resources/${resourceId}`);

      expect(res.status).toBe(404);
    });

    it("404s when the decoded resource belongs to a different account (tenant isolation)", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource({ accountId: "acct-other" })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "GET", `${A}/resources/${resourceId}`);

      expect(res.status).toBe(404);
    });

    it("authorizes against the specific resourceId, not just the account-level URI", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource()));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      await req(app, "GET", `${A}/resources/${resourceId}`);

      expect(access.checkAccess).toHaveBeenCalledWith("user-001", `accounts/${TEST_ACCOUNT_ID}/resources/${resourceId}`, "resources:read");
    });
  });

  describe("PATCH /accounts/:accountId/resources/:resourceId", () => {
    it("404s on a malformed/undecodable resourceId, never touches the DB", async () => {
      const res = await req(app, "PATCH", `${A}/resources/not-a-real-id`, { status: "complete" });
      expect(res.status).toBe(404);
      expect(resourceDb.getResource).not.toHaveBeenCalled();
      expect(resourceDb.setResourceStatus).not.toHaveBeenCalled();
    });

    it("404s when the resource does not exist, without calling setResourceStatus", async () => {
      resourceDb.getResource.mockResolvedValue(ok(null));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "complete" });

      expect(res.status).toBe(404);
      expect(resourceDb.setResourceStatus).not.toHaveBeenCalled();
    });

    it("404s when the resource belongs to a different account (tenant isolation)", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource({ accountId: "acct-other" })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "complete" });

      expect(res.status).toBe(404);
      expect(resourceDb.setResourceStatus).not.toHaveBeenCalled();
    });

    it("400s on an invalid status value", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource()));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "bogus" });

      expect(res.status).toBe(400);
      expect(resourceDb.setResourceStatus).not.toHaveBeenCalled();
    });

    it("marks a resource complete: decodes id, verifies existence, calls setResourceStatus, returns 200", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource()));
      resourceDb.setResourceStatus.mockResolvedValue(ok(makeResource({ status: "complete", resolvedAt: "2024-06-16T00:00:00Z" })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "complete" });

      expect(res.status).toBe(200);
      expect(resourceDb.setResourceStatus).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "thr-001", "package#123-456", "complete");
      const body = await res.json() as { status: string; resolvedAt?: string };
      expect(body.status).toBe("complete");
      expect(body.resolvedAt).toBe("2024-06-16T00:00:00Z");
    });

    it("reopens a resource: marks active, resolvedAt disappears", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource({ status: "complete", resolvedAt: "2024-06-16T00:00:00Z" })));
      resourceDb.setResourceStatus.mockResolvedValue(ok(makeResource({ status: "active" })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "active" });

      expect(res.status).toBe(200);
      expect(resourceDb.setResourceStatus).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "thr-001", "package#123-456", "active");
      const body = await res.json() as { status: string; resolvedAt?: string };
      expect(body.status).toBe("active");
      expect(body.resolvedAt).toBeUndefined();
    });

    it("404s (not a phantom 200) when the row vanishes between the existence check and the write", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource()));
      resourceDb.setResourceStatus.mockResolvedValue(ok(null));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "complete" });

      expect(res.status).toBe(404);
    });

    it("authorizes against the specific resourceId, not just the account-level URI", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource()));
      resourceDb.setResourceStatus.mockResolvedValue(ok(makeResource({ status: "complete" })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "complete" });

      expect(access.checkAccess).toHaveBeenCalledWith("user-001", `accounts/${TEST_ACCOUNT_ID}/resources/${resourceId}`, "resources:write");
    });

    it("cascades a compound id's status change to every collapsed member", async () => {
      const primary = makeResource({ workflow: "events", resourceKey: "taylor-swift-concert-tour", title: "Taylor Swift Concert Tour", displayDate: "2024-07-01T20:00:00Z", updatedAt: "2024-06-16T10:00:00Z" });
      const member = makeResource({ workflow: "events", resourceKey: "taylor-swift-concert", title: "Taylor Swift Concert", displayDate: "2024-07-01T19:00:00Z" });
      resourceDb.getResource.mockResolvedValue(ok(primary));
      resourceDb.listResourcesByThread.mockResolvedValue(ok([primary, member]));
      resourceDb.setResourceStatus.mockImplementation((_a: string, _t: string, sk: string) =>
        Promise.resolve(ok(sk === "events#taylor-swift-concert-tour"
          ? { ...primary, status: "complete", resolvedAt: "2024-06-16T00:00:00Z" }
          : { ...member, status: "complete", resolvedAt: "2024-06-16T00:00:00Z" })));
      const compoundId = encodeResourceId("thr-001", "events#taylor-swift-concert-tour", true);

      const res = await req(app, "PATCH", `${A}/resources/${compoundId}`, { status: "complete" });

      expect(res.status).toBe(200);
      expect(resourceDb.setResourceStatus).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "thr-001", "events#taylor-swift-concert-tour", "complete");
      expect(resourceDb.setResourceStatus).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "thr-001", "events#taylor-swift-concert", "complete");
      const body = await res.json() as { resourceId: string; status: string };
      expect(body.resourceId).toBe(compoundId);
      expect(body.status).toBe("complete");
    });

    it("404s a compound id whose primary no longer survives the recomputed collapse", async () => {
      const primary = makeResource({ workflow: "events", resourceKey: "gone", title: "Gone" });
      resourceDb.getResource.mockResolvedValue(ok(primary));
      resourceDb.listResourcesByThread.mockResolvedValue(ok([]));
      const compoundId = encodeResourceId("thr-001", "events#gone", true);

      const res = await req(app, "PATCH", `${A}/resources/${compoundId}`, { status: "complete" });

      expect(res.status).toBe(404);
      expect(resourceDb.setResourceStatus).not.toHaveBeenCalled();
    });
  });

  // The API must never reveal that content is stored in S3. Assets backed by a stored file
  // are exposed as a CDN download URL; the storage key must not appear in any response.
  describe("asset exposure", () => {
    const pkpassAsset = {
      type: "pkpass" as const,
      label: "Boarding pass",
      rawValue: "M1DOE/JOHN",
      sourceSignalId: "sig-001",
      s3Key: "content/accounts/acct-1/extracted/msg-1/0",
      extractedAt: "2024-06-15T10:00:00Z",
    };

    it("exposes a stored asset as a CDN url and never leaks the storage key", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource({ assets: [pkpassAsset] })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "GET", `${A}/resources/${resourceId}`);
      const body = await res.json() as { assets: Array<Record<string, unknown>> };

      expect(body.assets[0]!["url"]).toBe("https://cdn.test/content/accounts/acct-1/extracted/msg-1/0");
      expect(body.assets[0]).not.toHaveProperty("s3Key");
      expect(JSON.stringify(body)).not.toContain("s3Key");
    });

    it("omits url entirely for assets whose payload is self-contained in rawValue", async () => {
      const qrAsset = { type: "qr_code" as const, label: "QR code", rawValue: "https://example.com/t/abc", sourceSignalId: "sig-001", extractedAt: "2024-06-15T10:00:00Z" };
      resourceDb.getResource.mockResolvedValue(ok(makeResource({ assets: [qrAsset] })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "GET", `${A}/resources/${resourceId}`);
      const body = await res.json() as { assets: Array<Record<string, unknown>> };

      expect(body.assets[0]).not.toHaveProperty("url");
      expect(body.assets[0]!["rawValue"]).toBe("https://example.com/t/abc");
    });

    it("applies the same url mapping on the list endpoint", async () => {
      resourceDb.listResources.mockResolvedValue(ok({ items: [makeResource({ assets: [pkpassAsset] })] }));

      const res = await req(app, "GET", `${A}/resources`);
      const body = await res.json() as { resources: Array<{ assets: Array<Record<string, unknown>> }> };

      expect(body.resources[0]!.assets[0]!["url"]).toBe("https://cdn.test/content/accounts/acct-1/extracted/msg-1/0");
      expect(JSON.stringify(body)).not.toContain("s3Key");
    });

    it("applies the same url mapping on the PATCH response", async () => {
      resourceDb.getResource.mockResolvedValue(ok(makeResource({ assets: [pkpassAsset] })));
      resourceDb.setResourceStatus.mockResolvedValue(ok(makeResource({ status: "complete", assets: [pkpassAsset] })));
      const resourceId = encodeResourceId("thr-001", "package#123-456");

      const res = await req(app, "PATCH", `${A}/resources/${resourceId}`, { status: "complete" });
      const body = await res.json() as { assets: Array<Record<string, unknown>> };

      expect(body.assets[0]!["url"]).toBe("https://cdn.test/content/accounts/acct-1/extracted/msg-1/0");
      expect(JSON.stringify(body)).not.toContain("s3Key");
    });
  });
});
