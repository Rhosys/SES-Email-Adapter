import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server, type Socket, type AddressInfo } from "node:net";

const serverPort = vi.hoisted(() => ({ value: 0 }));
vi.mock("imapflow", async () => {
  const actual = await vi.importActual<typeof import("imapflow")>("imapflow");
  // ImapConnection hardcodes ports 143/993; redirect the real client to the local fake server.
  return {
    ImapFlow: class extends actual.ImapFlow {
      constructor(options: ConstructorParameters<typeof actual.ImapFlow>[0]) {
        super({ ...options, host: "127.0.0.1", port: serverPort.value, secure: false, doSTARTTLS: false });
      }
    },
  };
});

const { ImapFlow } = await import("imapflow");
const { ImapConnection } = await import("../../src/external-exchanges/imap-adapter.js");

interface FakeImapServer {
  server: Server;
  sockets: Socket[];
}

async function startFakeImapServer(acceptLogin: boolean): Promise<FakeImapServer> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.write("* OK IMAP4rev1 ready\r\n");
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += chunk.toString();
      const lines = buffered.split("\r\n");
      buffered = lines.pop()!;
      for (const line of lines) {
        const [tag, command] = line.split(" ");
        if (command === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
        else if (command === "LOGOUT") socket.end(`* BYE\r\n${tag} OK bye\r\n`);
        else if (command === "LOGIN" || command === "AUTHENTICATE") {
          socket.write(acceptLogin ? `${tag} OK [CAPABILITY IMAP4rev1] authenticated\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        } else socket.write(`${tag} OK done\r\n`);
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  serverPort.value = (server.address() as AddressInfo).port;
  return { server, sockets };
}

const connectionConfig = { host: "imap.example.com", tlsConfig: "TLS" as const, username: "user", password: "secret", timeout: 5_000 };
const unusedClientOptions = { host: "ignored", port: 1, auth: { user: "user", pass: "secret" }, logger: false as const };

describe("real imapflow error reporting", () => {
  let fake: FakeImapServer | undefined;
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => { uncaught.push(e); };

  afterEach(async () => {
    process.off("uncaughtException", onUncaught);
    uncaught.length = 0;
    fake?.sockets.forEach(s => s.destroy());
    await new Promise<void>((resolve) => fake ? fake.server.close(() => resolve()) : resolve());
    fake = undefined;
  });

  it("reports a rejected login only through the connect() rejection and never emits 'error'", async () => {
    fake = await startFakeImapServer(false);
    const client = new ImapFlow(unusedClientOptions);
    const emittedErrors: Error[] = [];
    client.on("error", (e: Error) => emittedErrors.push(e));

    const rejection = await client.connect().then(() => undefined, (e: unknown) => e as Error);
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(rejection).toMatchObject({ authenticationFailed: true });
    expect(emittedErrors).toEqual([]);
  });

  it("emits an asynchronous 'error' event when an established connection is reset by the server", async () => {
    fake = await startFakeImapServer(true);
    const client = new ImapFlow(unusedClientOptions);
    const emittedErrors: NodeJS.ErrnoException[] = [];
    client.on("error", (e: NodeJS.ErrnoException) => emittedErrors.push(e));
    await client.connect();

    fake.sockets.forEach(s => s.resetAndDestroy());

    await vi.waitFor(() => expect(emittedErrors).toHaveLength(1));
    expect(emittedErrors[0]!.code).toBe("ECONNRESET");
  });

  it("ImapConnection returns auth_failed for a rejected login and no uncaught exception follows", async () => {
    fake = await startFakeImapServer(false);
    process.on("uncaughtException", onUncaught);

    const result = await new ImapConnection(connectionConfig).connect();
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(result.isErr() && result.error.kind).toBe("auth_failed");
    expect(uncaught).toEqual([]);
  });

  it("ImapConnection survives the server resetting an established connection without an uncaught exception", async () => {
    fake = await startFakeImapServer(true);
    process.on("uncaughtException", onUncaught);
    const connection = new ImapConnection(connectionConfig);
    const connectResult = await connection.connect();

    fake.sockets.forEach(s => s.resetAndDestroy());
    await new Promise(resolve => setTimeout(resolve, 300));

    expect(connectResult.isOk()).toBe(true);
    expect(uncaught).toEqual([]);
  });

  it("ImapConnection idle returns a classified error when the server resets the connection mid-IDLE", async () => {
    fake = await startFakeImapServer(true);
    const connection = new ImapConnection(connectionConfig);
    await connection.connect();

    const idleResult = connection.idle(10_000);
    await new Promise(resolve => setTimeout(resolve, 200));
    fake.sockets.forEach(s => s.resetAndDestroy());
    const result = await idleResult;

    expect(result.isErr()).toBe(true);
  });
});
