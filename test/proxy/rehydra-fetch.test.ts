import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { createRehydraFetch } from "../../src/proxy/rehydra-fetch.js";
import { InMemoryKeyProvider } from "../../src/crypto/index.js";
import { InMemoryPIIStorageProvider } from "../../src/storage/in-memory.js";

/**
 * Create a mock LLM HTTP server that echoes back the received prompt
 * in an OpenAI-compatible response format.
 */
function createMockLLMServer(): Promise<{ server: Server; port: number; receivedBodies: unknown[] }> {
  return new Promise((resolve) => {
    const receivedBodies: unknown[] = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      const rawBody = Buffer.concat(chunks).toString();

      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        // Non-JSON body (e.g., GET requests)
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      receivedBodies.push(body);

      const isStreaming = body.stream === true;
      const msgs = (body.messages as any[]) ?? [];
      const userMsg = msgs.find((m: any) => m.role === "user");
      const prompt = userMsg?.content ?? "no content";

      if (isStreaming) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        });

        // Send SSE chunks
        const words = `Echo: ${prompt}`.split(" ");
        for (const word of words) {
          const chunk = {
            choices: [{ delta: { content: word + " " } }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: `Echo: ${prompt}`,
            },
          }],
        }));
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve({ server, port, receivedBodies });
    });
  });
}

describe("createRehydraFetch", () => {
  let mockServer: { server: Server; port: number; receivedBodies: unknown[] } | null = null;

  afterEach(async () => {
    if (mockServer !== null) {
      await new Promise<void>((resolve) => {
        mockServer!.server.close(() => resolve());
      });
      mockServer = null;
    }
  });

  it("should anonymize request and rehydrate non-streaming response", async () => {
    mockServer = await createMockLLMServer();
    const { port, receivedBodies } = mockServer;

    const storage = new InMemoryPIIStorageProvider();
    const keyProvider = new InMemoryKeyProvider();

    const rehydraFetch = createRehydraFetch({
      keyProvider,
      piiStorageProvider: storage,
      provider: "openai",
      getSessionId: async () => "test-session",
    });

    const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test",
        messages: [{ role: "user", content: "Contact john@example.com please" }],
      }),
    });

    expect(response.ok).toBe(true);

    // Verify the request sent to the mock server was anonymized
    const sentBody = receivedBodies[0] as any;
    const sentUserMsg = (sentBody.messages as any[]).find((m: any) => m.role === "user");
    expect(sentUserMsg.content).toContain('<PII type="EMAIL"');
    expect(sentUserMsg.content).not.toContain("john@example.com");

    // Verify the response was rehydrated
    const data = await response.json() as any;
    const content = data.choices[0].message.content;
    // The echo response contains the anonymized text, which gets rehydrated
    expect(content).toContain("john@example.com");
  });

  // Responses get real values restored in tool-call arguments, so clients send
  // them back in the next request's history. They must not reach the provider.
  it("should anonymize OpenAI tool-call arguments in request history", async () => {
    mockServer = await createMockLLMServer();
    const { port, receivedBodies } = mockServer;

    const rehydraFetch = createRehydraFetch({
      keyProvider: new InMemoryKeyProvider(),
      piiStorageProvider: new InMemoryPIIStorageProvider(),
      provider: "openai",
      getSessionId: async () => "test-session",
    });

    await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test",
        messages: [
          { role: "user", content: "Email the report" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_1",
              type: "function",
              function: { name: "send_email", arguments: JSON.stringify({ to: "john@example.com" }) },
            }],
          },
          { role: "tool", tool_call_id: "call_1", content: "sent" },
        ],
      }),
    });

    const sent = JSON.stringify(receivedBodies[0]);
    expect(sent).not.toContain("john@example.com");
    const assistant = ((receivedBodies[0] as any).messages as any[]).find((m) => m.role === "assistant");
    const toolCall = assistant.tool_calls[0];
    expect(JSON.parse(toolCall.function.arguments).to).toMatch(/^<PII type="EMAIL" id="\d+"\/>$/);
  });

  it("should anonymize Anthropic tool_use input in request history", async () => {
    mockServer = await createMockLLMServer();
    const { port, receivedBodies } = mockServer;

    const rehydraFetch = createRehydraFetch({
      keyProvider: new InMemoryKeyProvider(),
      piiStorageProvider: new InMemoryPIIStorageProvider(),
      provider: "anthropic",
      getSessionId: async () => "test-session",
    });

    await rehydraFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test",
        max_tokens: 100,
        messages: [
          { role: "user", content: "Email the report" },
          {
            role: "assistant",
            content: [{
              type: "tool_use",
              id: "toolu_1",
              name: "send_email",
              input: { to: "john@example.com", attempts: 1 },
            }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sent" }],
          },
        ],
      }),
    });

    const sent = JSON.stringify(receivedBodies[0]);
    expect(sent).not.toContain("john@example.com");
    const input = (receivedBodies[0] as any).messages[1].content[0].input;
    expect(input.to).toMatch(/^<PII type="EMAIL" id="\d+"\/>$/);
    expect(input.attempts).toBe(1);
  });

  // fetch() decompresses upstream bodies and the proxy rewrites them, so the
  // upstream content-length and content-encoding no longer describe the body.
  // Forwarded as-is, clients truncate the body or try to gunzip plain text.
  describe("with a compressing upstream", () => {
    let gzipServer: Server | null = null;

    afterEach(async () => {
      if (gzipServer !== null) {
        await new Promise<void>((resolve) => gzipServer!.close(() => resolve()));
        gzipServer = null;
      }
    });

    async function startGzipServer(): Promise<number> {
      gzipServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { stream?: boolean; messages: Array<{ content: string }> };
        const prompt = body.messages[body.messages.length - 1]!.content;
        const payload = body.stream === true
          ? `data: ${JSON.stringify({ choices: [{ delta: { content: `Echo: ${prompt}` } }] })}\n\ndata: [DONE]\n\n`
          : JSON.stringify({ choices: [{ message: { role: "assistant", content: `Echo: ${prompt}` } }] });
        const compressed = gzipSync(payload);
        res.writeHead(200, {
          "Content-Type": body.stream === true ? "text/event-stream" : "application/json",
          "Content-Encoding": "gzip",
          "Content-Length": String(compressed.length),
        });
        res.end(compressed);
      });
      await new Promise<void>((resolve) => gzipServer!.listen(0, "127.0.0.1", () => resolve()));
      const addr = gzipServer.address();
      return typeof addr === "object" && addr !== null ? addr.port : 0;
    }

    for (const stream of [false, true]) {
      it(`should drop stale length and encoding headers (${stream ? "SSE" : "JSON"})`, async () => {
        const port = await startGzipServer();
        const rehydraFetch = createRehydraFetch({
          keyProvider: new InMemoryKeyProvider(),
          piiStorageProvider: new InMemoryPIIStorageProvider(),
          provider: "openai",
          getSessionId: async () => "test-session",
        });

        const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "test", stream, messages: [{ role: "user", content: "Mail john@example.com" }] }),
        });

        expect(response.headers.get("content-encoding")).toBeNull();
        expect(response.headers.get("content-length")).toBeNull();
        expect(await response.text()).toContain("john@example.com");
      });
    }
  });

  // Providers reject earlier thinking when the system prompt differs from the
  // request that produced it, so the instruction must not appear only once PII does.
  it("should send the same system prompt on turns with and without PII", async () => {
    mockServer = await createMockLLMServer();
    const { port, receivedBodies } = mockServer;
    const rehydraFetch = createRehydraFetch({
      keyProvider: new InMemoryKeyProvider(),
      piiStorageProvider: new InMemoryPIIStorageProvider(),
      provider: "anthropic",
      getSessionId: async () => "test-session",
    });
    const attribution = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.316" };
    const send = (content: string): Promise<Response> =>
      rehydraFetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "test", max_tokens: 100, system: [attribution], messages: [{ role: "user", content }] }),
      });

    await send("Hello there");
    await send("Mail john@example.com");

    const [first, second] = receivedBodies as Array<{ system: unknown[] }>;
    expect(first!.system).toEqual(second!.system);
    expect(first!.system[0]).toEqual(attribution);
    expect(first!.system).toHaveLength(2);
  });

  it("should pass through non-POST requests unchanged", async () => {
    mockServer = await createMockLLMServer();
    const { port } = mockServer;

    const rehydraFetch = createRehydraFetch({
      keyProvider: new InMemoryKeyProvider(),
      piiStorageProvider: new InMemoryPIIStorageProvider(),
    });

    const response = await rehydraFetch(`http://127.0.0.1:${port}/health`, {
      method: "GET",
    });

    // Should pass through (server will return something, but the point is no error)
    expect(response).toBeDefined();
  });

  it("should handle streaming SSE responses", async () => {
    mockServer = await createMockLLMServer();
    const { port, receivedBodies } = mockServer;

    const storage = new InMemoryPIIStorageProvider();
    const keyProvider = new InMemoryKeyProvider();

    const rehydraFetch = createRehydraFetch({
      keyProvider,
      piiStorageProvider: storage,
      provider: "openai",
      getSessionId: async () => "stream-session",
    });

    const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test",
        messages: [{ role: "user", content: "Contact john@example.com please" }],
        stream: true,
      }),
    });

    expect(response.ok).toBe(true);

    // Verify request was anonymized
    const sentBody = receivedBodies[0] as any;
    const sentUserMsg = (sentBody.messages as any[]).find((m: any) => m.role === "user");
    expect(sentUserMsg.content).toContain('<PII type="EMAIL"');

    // Read the SSE stream
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let fullText = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      fullText += decoder.decode(value, { stream: true });
    }

    // The stream should contain rehydrated content
    expect(fullText).toContain("data:");
  });

  it("should auto-detect provider from URL", async () => {
    // Just verify no errors — auto-detection defaults to OpenAI
    mockServer = await createMockLLMServer();
    const { port } = mockServer;

    const rehydraFetch = createRehydraFetch({
      keyProvider: new InMemoryKeyProvider(),
      piiStorageProvider: new InMemoryPIIStorageProvider(),
      // No provider specified — auto-detect
    });

    const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test",
        messages: [{ role: "user", content: "Hello world" }],
      }),
    });

    expect(response.ok).toBe(true);
  });

  it("should persist PII map to storage", async () => {
    mockServer = await createMockLLMServer();
    const { port } = mockServer;

    const storage = new InMemoryPIIStorageProvider();
    const keyProvider = new InMemoryKeyProvider();

    const rehydraFetch = createRehydraFetch({
      keyProvider,
      piiStorageProvider: storage,
      getSessionId: async () => "persist-test",
    });

    await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test",
        messages: [{ role: "user", content: "Email john@example.com" }],
      }),
    });

    const exists = await storage.exists("persist-test");
    expect(exists).toBe(true);
  });

  describe("onAnonymize hook", () => {
    it("reports detected PII types and counts (never raw values)", async () => {
      mockServer = await createMockLLMServer();
      const { port } = mockServer;

      const calls: any[] = [];
      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "hook-test",
        onAnonymize: (info) => calls.push(info),
      });

      await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [
            { role: "user", content: "Email john@example.com and jane@example.com" },
          ],
        }),
      });

      expect(calls).toHaveLength(1);
      const info = calls[0];
      expect(info.method).toBe("POST");
      expect(info.url).toContain("/v1/chat/completions");
      expect(info.countsByType.EMAIL).toBe(2);
      expect(info.totalEntities).toBe(2);
      // The hook must never receive the raw PII values
      expect(JSON.stringify(info)).not.toContain("john@example.com");
    });

    it("fires with zero counts when no PII is present", async () => {
      mockServer = await createMockLLMServer();
      const { port } = mockServer;

      const calls: any[] = [];
      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "hook-empty-test",
        onAnonymize: (info) => calls.push(info),
      });

      await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Hello world" }],
        }),
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].totalEntities).toBe(0);
      expect(calls[0].countsByType).toEqual({});
    });

    it("does not fire for non-POST requests", async () => {
      mockServer = await createMockLLMServer();
      const { port } = mockServer;

      const calls: any[] = [];
      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        onAnonymize: (info) => calls.push(info),
      });

      await rehydraFetch(`http://127.0.0.1:${port}/health`, { method: "GET" });

      expect(calls).toHaveLength(0);
    });
  });

  describe("error handling", () => {
    it("should return 400 for malformed request body", async () => {
      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
      });

      // Send a POST with invalid JSON but correct content-type
      const response = await rehydraFetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not valid json{{{",
      });

      expect(response.status).toBe(400);
      const data = await response.json() as any;
      expect(data.error.type).toBe("rehydra_proxy_error");
      expect(data.error.message).toContain("Invalid JSON");
    });

    it("should return 502 when upstream is unreachable", async () => {
      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
      });

      // Point to a port that's not listening
      const response = await rehydraFetch("http://127.0.0.1:1/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });

      expect(response.status).toBe(502);
      const data = await response.json() as any;
      expect(data.error.type).toBe("rehydra_proxy_error");
      expect(data.error.message).toContain("Upstream LLM unreachable");
    });

    it("should pass through upstream response when it returns invalid JSON", async () => {
      mockServer = await createMockLLMServer();
      // Override the server to return invalid JSON
      mockServer.server.close();
      mockServer = await new Promise((resolve) => {
        const server = createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("not json at all");
        });
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          const port = typeof addr === "object" && addr !== null ? addr.port : 0;
          resolve({ server, port, receivedBodies: [] });
        });
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });

      // Should pass through the raw response, not crash
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toBe("not json at all");
    });
  });

  describe("tool call rehydration", () => {
    /**
     * Create a mock server with a custom request handler.
     */
    function createCustomMockServer(
      handler: (body: Record<string, unknown>, res: ServerResponse) => void,
    ): Promise<{ server: Server; port: number; receivedBodies: unknown[] }> {
      return new Promise((resolve) => {
        const receivedBodies: unknown[] = [];

        const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk as Buffer);
          }
          const rawBody = Buffer.concat(chunks).toString();

          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
          }
          receivedBodies.push(body);
          handler(body, res);
        });

        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          const port = typeof addr === "object" && addr !== null ? addr.port : 0;
          resolve({ server, port, receivedBodies });
        });
      });
    }

    it("should rehydrate tool call arguments in non-streaming response", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        // Echo the full prompt as tool call arguments so PII tags are included
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{
                id: "call_1",
                type: "function",
                function: {
                  name: "send_email",
                  arguments: JSON.stringify({ to: prompt }),
                },
              }],
            },
          }],
        }));
      });
      const { port, receivedBodies } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "tool-call-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
        }),
      });

      expect(response.ok).toBe(true);

      // Verify request was anonymized
      const sentBody = receivedBodies[0] as any;
      const sentUserMsg = (sentBody.messages as any[]).find((m: any) => m.role === "user");
    expect(sentUserMsg.content).toContain('<PII type="EMAIL"');
      expect(sentUserMsg.content).not.toContain("john@example.com");

      // Verify tool call arguments were rehydrated
      const data = await response.json() as any;
      const args = JSON.parse(data.choices[0].message.tool_calls[0].function.arguments);
      expect(args.to).toContain("john@example.com");
    });

    it("should rehydrate tool call arguments whose placeholder a provider escaped", async () => {
      // Go's encoding/json writes < and > as \u003c and \u003e, PHP writes
      // / as \/: a gateway that re-serializes arguments sends these.
      const escaped = (json: string): string =>
        json.replace(/</g, "\\u003c").replace(/>/g, "\\u003E").replace(/\//g, "\\/");
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{
                id: "call_1",
                type: "function",
                function: {
                  name: "send_email",
                  // A literal backslash before "u003c" is text, not an escape
                  arguments: escaped(JSON.stringify({ to: prompt, note: "keep \\u003c as it is" })),
                },
              }],
            },
          }],
        }));
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "tool-call-escaped-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
        }),
      });

      expect(response.ok).toBe(true);
      const data = await response.json() as any;
      const raw = data.choices[0].message.tool_calls[0].function.arguments as string;
      expect(raw).not.toContain("PII");
      const args = JSON.parse(raw);
      expect(args.to).toBe("Email john@example.com");
      expect(args.note).toBe("keep \\u003c as it is");
    });

    it("should rehydrate tool call arguments in streaming response", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";
        const argsJson = JSON.stringify({ to: prompt });

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });

        // Send tool call in multiple SSE chunks
        // First chunk: id + name
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "send_email" } }] } }],
        })}\n\n`);

        // Send arguments in pieces
        const mid = Math.floor(argsJson.length / 2);
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(0, mid) } }] } }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(mid) } }] } }],
        })}\n\n`);

        res.write("data: [DONE]\n\n");
        res.end();
      });
      const { port, receivedBodies } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "tool-stream-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
          stream: true,
        }),
      });

      expect(response.ok).toBe(true);

      // Verify request was anonymized
      const sentBody = receivedBodies[0] as any;
      const sentUserMsg = (sentBody.messages as any[]).find((m: any) => m.role === "user");
      expect(sentUserMsg.content).not.toContain("john@example.com");

      // Read the full stream and collect tool call argument fragments
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let fullStream = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        fullStream += decoder.decode(value, { stream: true });
      }

      // The rehydrated stream should contain the original email
      expect(fullStream).toContain("john@example.com");
    });

    it("should handle interleaved multi-tool-call streaming", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });

        // First chunk: tool call ids + names
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [
            { index: 0, id: "call_1", type: "function", function: { name: "send_email" } },
            { index: 1, id: "call_2", type: "function", function: { name: "lookup" } },
          ] } }],
        })}\n\n`);

        // Interleaved arguments — both echo the full prompt which contains PII tags
        const args0 = JSON.stringify({ to: prompt });
        const args1 = JSON.stringify({ query: prompt });

        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args0 } }] } }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: args1 } }] } }],
        })}\n\n`);

        res.write("data: [DONE]\n\n");
        res.end();
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "interleaved-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
          stream: true,
        }),
      });

      expect(response.ok).toBe(true);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let fullStream = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        fullStream += decoder.decode(value, { stream: true });
      }

      // Both tool calls should have rehydrated arguments
      expect(fullStream).toContain("john@example.com");
    });

    it("should rehydrate streamed tool call arguments whose placeholder a provider escaped", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";
        // As Go's encoding/json writes it, with a literal backslash kept apart
        const argsJson = JSON.stringify({ to: prompt, note: "a \\u003c b" })
          .replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "send_email" } }] } }],
        })}\n\n`);
        // Three characters at a time, so every escape is cut in two somewhere
        for (let i = 0; i < argsJson.length; i += 3) {
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(i, i + 3) } }] } }],
          })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "span-escaped-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
          stream: true,
        }),
      });
      expect(response.ok).toBe(true);

      // What the client's tool receives is the fragments put together
      let args = "";
      for (const line of (await response.text()).split("\n")) {
        if (!line.startsWith("data: {")) continue;
        const chunk = JSON.parse(line.slice(6)) as any;
        for (const tc of chunk.choices?.[0]?.delta?.tool_calls ?? []) args += tc.function?.arguments ?? "";
      }
      expect(args).not.toContain("PII");
      expect(JSON.parse(args)).toEqual({ to: "Email john@example.com", note: "a \\u003c b" });
    });

    it("should handle PII tags spanning tool call argument chunks", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";
        const argsJson = JSON.stringify({ to: prompt });

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });

        // First chunk: id + name
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "send_email" } }] } }],
        })}\n\n`);

        // Split the arguments right in the middle of the <PII tag
        const piiStart = argsJson.indexOf("<PII");
        if (piiStart !== -1) {
          const splitPoint = piiStart + 4; // after "<PII"
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(0, splitPoint) } }] } }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(splitPoint) } }] } }],
          })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson } }] } }],
          })}\n\n`);
        }

        res.write("data: [DONE]\n\n");
        res.end();
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "span-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
          stream: true,
        }),
      });

      expect(response.ok).toBe(true);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let fullStream = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        fullStream += decoder.decode(value, { stream: true });
      }

      // Even though the PII tag was split across chunks, it should be rehydrated
      expect(fullStream).toContain("john@example.com");
    });

    it("should flush Anthropic tool call buffer before content_block_stop", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const prompt = ((body.messages as any[]) ?? []).find((m: any) => m.role === "user")?.content ?? "";
        // Build arguments with two PII refs: the first completes, the second is
        // intentionally split so the buffer holds an incomplete tag at stop time.
        const argsJson = `{"to":"${prompt}","cc":"${prompt}"}`;

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });

        res.write(`event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "send_email", input: {} },
        })}\n\n`);

        // Find the SECOND <PII and split right after it so the buffer holds
        // an incomplete tag when content_block_stop arrives.
        const firstPII = argsJson.indexOf("<PII");
        const secondPII = argsJson.indexOf("<PII", firstPII + 1);
        const splitPoint = secondPII !== -1 ? secondPII + 4 : Math.floor(argsJson.length / 2);

        res.write(`event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: argsJson.slice(0, splitPoint) },
        })}\n\n`);

        // Don't send the rest — go straight to stop so the buffer is non-empty
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({
          type: "content_block_stop",
          index: 0,
        })}\n\n`);

        res.write(`event: message_stop\ndata: ${JSON.stringify({
          type: "message_stop",
        })}\n\n`);

        res.end();
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "anthropic",
        getSessionId: async () => "anthropic-stop-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": "sk-ant-test",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-20250514",
          messages: [{ role: "user", content: "Email john@example.com" }],
          stream: true,
        }),
      });

      expect(response.ok).toBe(true);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const events: string[] = [];
      let raw = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
      }

      for (const block of raw.split("\n\n").filter(Boolean)) {
        events.push(block);
      }

      // The first PII tag should be rehydrated (it completed in the delta)
      const emailIdx = events.findIndex((e) => e.includes("john@example.com"));
      expect(emailIdx).toBeGreaterThanOrEqual(0);

      // The buffered tail should be flushed BEFORE content_block_stop
      const stopIdx = events.findIndex((e) => e.includes("content_block_stop"));
      expect(stopIdx).toBeGreaterThan(0);

      // The flush event (containing the incomplete tail) must precede stop
      const flushIdx = events.findIndex((e, i) =>
        i > emailIdx && e.includes("input_json_delta"),
      );
      if (flushIdx !== -1) {
        expect(flushIdx).toBeLessThan(stopIdx);
      }
    });

    it("should flush tool call buffer at stream end for OpenAI", async () => {
      mockServer = await createCustomMockServer((body, res) => {
        const msgs = (body.messages as any[]) ?? [];
        const userMsg = msgs.find((m: any) => m.role === "user");
        const prompt = userMsg?.content ?? "";
        // Build arguments containing two PII refs; split after the second <PII
        // so the buffer is non-empty when [DONE] arrives.
        const argsJson = `{"to":"${prompt}","cc":"${prompt}"}`;

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });

        // First chunk: id + name
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "send_email" } }] } }],
        })}\n\n`);

        // Send arguments up through the second incomplete <PII tag
        const firstPII = argsJson.indexOf("<PII");
        const secondPII = argsJson.indexOf("<PII", firstPII + 1);
        const splitPoint = secondPII !== -1 ? secondPII + 4 : Math.floor(argsJson.length / 2);

        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(0, splitPoint) } }] } }],
        })}\n\n`);

        // End stream without completing the second tag
        res.write("data: [DONE]\n\n");
        res.end();
      });
      const { port } = mockServer;

      const rehydraFetch = createRehydraFetch({
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
        provider: "openai",
        getSessionId: async () => "openai-flush-test",
      });

      const response = await rehydraFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "Email john@example.com" }],
          stream: true,
        }),
      });

      expect(response.ok).toBe(true);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let fullStream = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        fullStream += decoder.decode(value, { stream: true });
      }

      // The first PII tag should be rehydrated in the delta event
      expect(fullStream).toContain("john@example.com");
      // The buffered incomplete tail should be flushed at stream end (not lost)
      expect(fullStream).toContain("<PII");
    });
  });
});
