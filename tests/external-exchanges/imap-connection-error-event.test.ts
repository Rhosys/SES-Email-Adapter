import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

// ImapFlow is an EventEmitter. When the server drops a failed login, imapflow's close()
// emits "error" from a setImmediate, outside any awaited call our try/catch wraps.
const clients = vi.hoisted(() => [] as EventEmitter[]);
vi.mock("imapflow", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    ImapFlow: class extends Emitter {
      constructor() {
        super();
        clients.push(this);
      }
    },
  };
});

const { ImapConnection } = await import("../../src/external-exchanges/imap-adapter.js");

describe("ImapConnection and imapflow's asynchronous 'error' event", () => {
  it("attaches no 'error' listener, so an 'error' imapflow emits is thrown as an uncaught exception that crashes the process", () => {
    new ImapConnection({ host: "imap.example.com", tlsConfig: "TLS", username: "user", password: "pass", timeout: 30_000 });
    const client = clients[0]!;
    const connectionError = Object.assign(new Error("Connection not available"), { code: "NoConnection", authenticationFailed: true });

    expect(client.listenerCount("error")).toBe(0);
    expect(() => client.emit("error", connectionError)).toThrow("Connection not available");
  });
});
