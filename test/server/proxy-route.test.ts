import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { createRehydraServer, type ProxyUpstream, type RehydraServer } from "../../src/server/index.js";
import { InMemoryKeyProvider } from "../../src/crypto/index.js";
import { InMemoryPIIStorageProvider } from "../../src/storage/in-memory.js";

const TOKEN = "test-token-0123456789abcdef";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

let upstream: Server;
let upstreamUrl: string;
let seen: Seen[];
let server: RehydraServer;

/** A provider that answers in Anthropic's shape and repeats the last user text. */
async function startUpstream(): Promise<void> {
  seen = [];
  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw === "" ? undefined : JSON.parse(raw);
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    if (req.method !== "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-1" }] }));
      return;
    }
    const last = body.messages.at(-1).content as string;
    if (body.stream === true) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (event: string, data: unknown): void => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      // Cut inside a placeholder
      for (let i = 0; i < last.length; i += 7) {
        send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: last.slice(i, i + 7) } });
      }
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_stop", { type: "message_stop" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: `You said: ${last}` }] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const address = upstream.address();
  upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
}

function start(upstreams: Record<string, ProxyUpstream>): Promise<void> {
  server = createRehydraServer({
    token: TOKEN,
    keyProvider: new InMemoryKeyProvider(),
    piiStorageProvider: new InMemoryPIIStorageProvider(),
    anonymizer: { ner: { mode: "disabled" } },
    upstreams,
  });
  return server.initialize();
}

function message(session: string, text: string, extra: { headers?: Record<string, string>; stream?: boolean; path?: string } = {}): Promise<Response> {
  return server.handle(
    new Request(`http://rehydra/v1/sessions/${session}/proxy/claude${extra.path ?? "/v1/messages"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Rehydra-Token": TOKEN, "x-api-key": "provider-key", ...extra.headers },
      body: JSON.stringify({ model: "m", stream: extra.stream === true, messages: [{ role: "user", content: text }] }),
    }),
  );
}

function api(method: string, path: string, body?: unknown, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }): Promise<Response> {
  return server.handle(
    new Request(`http://rehydra${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

beforeEach(async () => {
  await startUpstream();
  await start({ claude: { url: upstreamUrl, provider: "anthropic" } });
});

afterEach(async () => {
  await server.dispose();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe("server mode: session proxy routes", () => {
  it("should anonymize what goes to the provider and rehydrate what comes back", async () => {
    const response = await message("s1", "Write to anna@example.com", { path: "/v1/messages?beta=true" });

    expect(response.status).toBe(200);
    expect(seen[0]!.url).toBe("/v1/messages?beta=true");
    expect(seen[0]!.body.messages[0].content).toBe('Write to <PII type="EMAIL" id="1"/>');
    const data = (await response.json()) as any;
    expect(data.content[0].text).toBe("You said: Write to anna@example.com");
  });

  it("should rehydrate a streamed answer", async () => {
    const response = await message("s1", "Write to anna@example.com now", { stream: true });

    const text = await response.text();
    const said = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)))
      .map((event) => event.delta?.text ?? "")
      .join("");
    expect(said).toBe("Write to anna@example.com now");
    expect(JSON.stringify(seen[0]!.body)).not.toContain("anna@example.com");
  });

  it("should share the session's placeholders with anonymize and rehydrate", async () => {
    // Known to the session before the model ever sees it
    const first = (await (await api("POST", "/v1/sessions/s1/anonymize", { text: "bert@example.com" })).json()) as any;
    expect(first.text).toBe('<PII type="EMAIL" id="1"/>');

    await message("s1", "Compare bert@example.com with anna@example.com");
    expect(seen[0]!.body.messages[0].content).toBe('Compare <PII type="EMAIL" id="1"/> with <PII type="EMAIL" id="2"/>');

    // And what the proxy route learned is there for a later rehydrate call
    const shown = (await (await api("POST", "/v1/sessions/s1/rehydrate", { text: '<PII type="EMAIL" id="2"/>', caller: "display" })).json()) as any;
    expect(shown.text).toBe("anna@example.com");
  });

  it("should keep sessions apart", async () => {
    await message("s1", "Write to anna@example.com");
    const other = await message("s2", 'Who is <PII type="EMAIL" id="1"/>?');

    const data = (await other.json()) as any;
    expect(data.content[0].text).not.toContain("anna@example.com");
  });

  it("should take the server's token in its own header and leave Authorization to the provider", async () => {
    const response = await message("s1", "hi", { headers: { Authorization: "Bearer provider-oauth-token" } });

    expect(response.status).toBe(200);
    expect(seen[0]!.headers.authorization).toBe("Bearer provider-oauth-token");
    expect(seen[0]!.headers["x-api-key"]).toBe("provider-key");
    expect(seen[0]!.headers["x-rehydra-token"]).toBeUndefined();
  });

  it("should refuse a proxy request without the token header, also when Authorization carries the token", async () => {
    const withBearer = await message("s1", "hi", { headers: { "X-Rehydra-Token": "", Authorization: `Bearer ${TOKEN}` } });
    const wrong = await message("s1", "hi", { headers: { "X-Rehydra-Token": "wrong-token-0123456789" } });

    expect(withBearer.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("should accept the token header on the other routes too", async () => {
    const response = await api("POST", "/v1/sessions/s1/anonymize", { text: "anna@example.com" }, { "X-Rehydra-Token": TOKEN });

    expect(response.status).toBe(200);
  });

  it("should pass on only the usual headers by default", async () => {
    await message("s1", "hi", { headers: { "User-Agent": "client/1.2", "X-App": "cli", "anthropic-beta": "feature-1" } });

    expect(seen[0]!.headers["anthropic-beta"]).toBe("feature-1");
    expect(seen[0]!.headers["x-app"]).toBeUndefined();
    expect(seen[0]!.headers["user-agent"]).not.toBe("client/1.2");
  });

  it("should pass on every header but its own when told to", async () => {
    await server.dispose();
    await start({ claude: { url: upstreamUrl, provider: "anthropic", forwardHeaders: "all" } });

    await message("s1", "hi", { headers: { "User-Agent": "client/1.2", "X-App": "cli" } });

    expect(seen[0]!.headers["user-agent"]).toBe("client/1.2");
    expect(seen[0]!.headers["x-app"]).toBe("cli");
    expect(seen[0]!.headers["x-rehydra-token"]).toBeUndefined();
    expect(seen[0]!.headers.host).toBe(new URL(upstreamUrl).host);
  });

  it("should append the path to an upstream that has one", async () => {
    await server.dispose();
    await start({ claude: { url: `${upstreamUrl}/gateway/`, provider: "anthropic" } });

    await message("s1", "hi");

    expect(seen[0]!.url).toBe("/gateway/v1/messages");
  });

  it("should pass a request without a body through", async () => {
    const response = await api("GET", "/v1/sessions/s1/proxy/claude/v1/models", undefined, { "X-Rehydra-Token": TOKEN });

    expect(response.status).toBe(200);
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.url).toBe("/v1/models");
    expect(((await response.json()) as any).data[0].id).toBe("model-1");
  });

  it("should answer 404 for an upstream it does not know", async () => {
    const response = await api("POST", "/v1/sessions/s1/proxy/other/v1/messages", { messages: [] }, { "X-Rehydra-Token": TOKEN });

    expect(response.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it("should refuse a session id it would refuse elsewhere", async () => {
    const response = await api("POST", "/v1/sessions/bad%20id/proxy/claude/v1/messages", { messages: [] }, { "X-Rehydra-Token": TOKEN });

    expect(response.status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it("should refuse upstreams it cannot use at startup", () => {
    const make = (upstreams: Record<string, ProxyUpstream>) => () =>
      createRehydraServer({
        token: TOKEN,
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        upstreams,
      });

    expect(make({ claude: { url: "api.anthropic.com" } })).toThrow("absolute URL");
    expect(make({ claude: { url: "ftp://example.com" } })).toThrow("http or https");
    expect(make({ "bad name": { url: "https://example.com" } })).toThrow("Upstream names");
  });
});
