import { describe, it, expect, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRehydraProxyServer, type RehydraProxyServer } from "../../src/proxy/index.js";
import { InMemoryKeyProvider } from "../../src/crypto/index.js";
import { InMemoryPIIStorageProvider } from "../../src/storage/index.js";

/** An upstream that streams one frame and then stays quiet until its client leaves. */
function slowUpstream(): Promise<{ server: Server; port: number; closed: Promise<void>; started: Promise<void> }> {
  return new Promise((resolve) => {
    let markClosed!: () => void;
    let markStarted!: () => void;
    const closed = new Promise<void>((r) => { markClosed = r; });
    const started = new Promise<void>((r) => { markStarted = r; });
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "One moment." } }] })}\n\n`);
        markStarted();
      });
      res.on("close", () => { if (!res.writableEnded) markClosed(); });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address !== null ? address.port : 0, closed, started });
    });
  });
}

describe("proxy server", () => {
  let upstream: Awaited<ReturnType<typeof slowUpstream>> | undefined;
  let proxy: RehydraProxyServer | undefined;

  afterEach(async () => {
    await proxy?.close().catch(() => undefined);
    upstream?.server.closeAllConnections();
    upstream?.server.close();
    upstream = undefined;
    proxy = undefined;
  });

  it("ends the upstream call when its client goes away", async () => {
    upstream = await slowUpstream();
    proxy = await createRehydraProxyServer({
      upstream: `http://127.0.0.1:${upstream.port}`,
      port: 0,
      provider: "openai",
      keyProvider: new InMemoryKeyProvider(),
      piiStorageProvider: new InMemoryPIIStorageProvider(),
    });
    const address = proxy.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    const client = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "test", stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: client.signal,
    });
    expect(response.ok).toBe(true);
    await upstream.started;
    await response.body!.getReader().read();

    // The user interrupts. The provider must see its request end too, or
    // the rest of the answer is generated and paid for with nobody reading.
    client.abort();
    const began = Date.now();
    const outcome = await Promise.race([
      upstream.closed.then(() => "closed"),
      new Promise((r) => setTimeout(() => r("still open"), 3000)),
    ]);
    expect(outcome).toBe("closed");
    expect(Date.now() - began).toBeLessThan(1500);
  });
});
