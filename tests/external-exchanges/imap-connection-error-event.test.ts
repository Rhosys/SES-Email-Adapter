import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const clients = vi.hoisted(() => [] as Array<EventEmitter & { release: ReturnType<typeof vi.fn> }>);
vi.mock("imapflow", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    ImapFlow: class extends Emitter {
      release = vi.fn();
      constructor() {
        super();
        clients.push(this);
      }
      async getMailboxLock() { return { release: this.release }; }
    },
  };
});

const { ImapConnection } = await import("../../src/external-exchanges/imap-adapter.js");

const connectionConfig = { host: "imap.example.com", tlsConfig: "TLS" as const, username: "user", password: "pass", timeout: 30_000 };
const noConnectionError = () => Object.assign(new Error("Connection not available"), { code: "NoConnection", authenticationFailed: true });

describe("ImapConnection and imapflow's asynchronous 'error' event", () => {
  it("listens for 'error' so an event emitted outside any awaited call does not throw", () => {
    new ImapConnection(connectionConfig);
    const client = clients.at(-1)!;

    expect(client.listenerCount("error")).toBeGreaterThan(0);
    expect(() => client.emit("error", noConnectionError())).not.toThrow();
  });

  it("listens for 'error' on the TLS-less (STARTTLS-disabled) client as well", () => {
    new ImapConnection({ ...connectionConfig, tlsConfig: "DISABLED" });
    const client = clients.at(-1)!;

    expect(() => client.emit("error", noConnectionError())).not.toThrow();
  });

  it("idle returns the classified error and releases the lock when the connection errors while idling", async () => {
    const connection = new ImapConnection(connectionConfig);
    const client = clients.at(-1)!;

    const idleResult = connection.idle(60_000);
    await vi.waitFor(() => expect(client.listenerCount("exists")).toBe(1));
    client.emit("error", noConnectionError());
    const result = await idleResult;

    expect(result.isErr() && result.error.kind).toBe("auth_failed");
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.listenerCount("exists")).toBe(0);
  });

  it("idle leaves no extra 'error' listeners behind after new mail arrives", async () => {
    const connection = new ImapConnection(connectionConfig);
    const client = clients.at(-1)!;
    const listenersBeforeIdle = client.listenerCount("error");

    const idleResult = connection.idle(60_000);
    await vi.waitFor(() => expect(client.listenerCount("exists")).toBe(1));
    client.emit("exists", { path: "INBOX", count: 2, prevCount: 1 });
    const result = await idleResult;

    expect(result.isOk() && result.value).toBe("new_mail");
    expect(client.listenerCount("error")).toBe(listenersBeforeIdle);
  });
});
