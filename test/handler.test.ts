// The Worker's fetch entry: identity gate, path handling, and the MCP
// handshake for each protocol era this server is expected to serve.

import { describe, expect, it, vi } from "vitest";
import Ajv from "ajv/dist/2020.js";
import worker, { type Env } from "../index";

const env: Env = {
  BUNJANG_BASE_URL: "https://m.bunjang.co.kr",
  BUNJANG_API_BASE_URL: "https://api.bunjang.co.kr",
  BUNJANG_TIMEOUT_SECONDS: "20",
  BUNJANG_USER_AGENT: "test-agent",
};

// What the gateway attaches after it has validated the caller.
const IDENTITY = {
  "x-lost-plus-sub": "acct_123",
  "x-lost-plus-email": "me%40lost.plus",
  "x-lost-plus-name": "%EC%97%AC%EC%9A%B8",
  "x-lost-plus-role": "administrator",
  "x-lost-plus-encoding": "percent-utf8",
};

function mcpRequest(body: unknown, extraHeaders: Record<string, string> = {}, path = "/mcp") {
  return new Request(`https://bunjang.lost.plus${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...IDENTITY,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function initialize(protocolVersion: string) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    },
  };
}

// A 2026-07-28 request is stateless: no initialize, the claim rides in
// params._meta on every request.
function modern(method: string, params: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
      },
    },
  };
}

async function jsonBody(response: Response): Promise<any> {
  const raw = await response.text();
  // The stateless handler may answer as JSON or as a single SSE event.
  const dataLine = raw
    .split("\n")
    .find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5) : raw);
}

describe("identity gate", () => {
  it("refuses a request with no gateway identity", async () => {
    const request = new Request("https://bunjang.lost.plus/mcp", { method: "POST" });
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "no gateway identity" });
  });

  it("refuses a partial identity", async () => {
    const request = mcpRequest(initialize("2025-06-18"), { "x-lost-plus-email": "" });
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(500);
  });

  it("never honours a bearer token on its own", async () => {
    const request = new Request("https://bunjang.lost.plus/mcp", {
      method: "POST",
      headers: { authorization: "Bearer whatever", "content-type": "application/json" },
      body: JSON.stringify(initialize("2025-06-18")),
    });
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(500);
  });
});

describe("paths", () => {
  it("serves nothing but /mcp", async () => {
    for (const path of ["/", "/healthz", "/.well-known/oauth-protected-resource", "/mcp/x"]) {
      const response = await worker.fetch(mcpRequest(initialize("2025-06-18"), {}, path), env);
      expect(response.status, path).toBe(404);
    }
  });

  it("accepts a trailing slash on /mcp", async () => {
    const response = await worker.fetch(mcpRequest(initialize("2025-06-18"), {}, "/mcp/"), env);
    expect(response.status).toBe(200);
  });
});

describe("MCP handshake", () => {
  for (const version of ["2025-06-18", "2025-03-26"]) {
    it(`initializes a ${version} client`, async () => {
      const response = await worker.fetch(mcpRequest(initialize(version)), env);
      expect(response.status).toBe(200);
      const body = await jsonBody(response);
      expect(body.result.protocolVersion).toBe(version);
      expect(body.result.serverInfo.name).toBe("bunjang-mcp");
      expect(body.result.capabilities.tools).toBeDefined();
    });
  }

  it("lists the tool for a legacy client", async () => {
    const response = await worker.fetch(
      mcpRequest(
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { "mcp-protocol-version": "2025-06-18" },
      ),
      env,
    );
    expect(response.status).toBe(200);
    const body = await jsonBody(response);
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "bunjang_search",
      "bunjang_get_seller_evidence",
    ]);
    const schema = body.result.tools[0].inputSchema;
    expect(schema.required).toBeUndefined();
    expect(schema.properties.query.description).toBeTruthy();
    expect(schema.properties.search_word.description).toBeTruthy();
    expect(schema.properties.min_price_krw).toBeDefined();
    expect(schema.properties.cursor).toBeDefined();
    expect(schema.properties.max_listings).toBeUndefined();
    expect(schema.properties.offset).toBeUndefined();
    expect(schema.properties.include_details).toMatchObject({ default: true });
    // Legacy results never carry the 2026 cache fields.
    expect(body.result.ttlMs).toBeUndefined();
  });

  it("lists the tool with a five-minute private cache hint for a 2026-07-28 client", async () => {
    const response = await worker.fetch(
      mcpRequest(modern("tools/list"), {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      }),
      env,
    );
    expect(response.status).toBe(200);
    const body = await jsonBody(response);
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "bunjang_search",
      "bunjang_get_seller_evidence",
    ]);
    expect(body.result.ttlMs).toBe(300_000);
    expect(body.result.cacheScope).toBe("private");
  });

  it("answers server/discover for a 2026-07-28 client", async () => {
    const response = await worker.fetch(
      mcpRequest(modern("server/discover"), {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      }),
      env,
    );
    expect(response.status).toBe(200);
    const body = await jsonBody(response);
    expect(body.result.ttlMs).toBe(300_000);
    expect(body.result.cacheScope).toBe("private");
  });

  it("deduplicates seller evidence requests while preserving one result per input ID", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(new Request(input).url);
      calls.push(url.pathname);
      return Response.json({ data: { stats: { salesCount: 0 } } });
    }) as typeof fetch;
    try {
      const response = await worker.fetch(
        mcpRequest(
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "bunjang_get_seller_evidence",
              arguments: { seller_ids: ["201368", "201368"] },
            },
          },
          { "mcp-protocol-version": "2025-06-18" },
        ),
        env,
      );
      const body = await jsonBody(response);
      expect(body.result.structuredContent.outcome).toBe("ok");
      expect(body.result.structuredContent.sellers).toHaveLength(2);
      expect(body.result.structuredContent.sellers[0].source_metrics.salesCount).toBe(0);
      expect(calls).toEqual(["/api/ums/v1/users/201368/shop-details"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("bounds seller batch concurrency and reports failed versus unavailable evidence", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    let active = 0;
    let maximum = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(new Request(input).url);
      calls.push(url.pathname);
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      if (url.pathname.endsWith("/bad/shop-details")) return new Response("blocked", { status: 503 });
      if (url.pathname.endsWith("/none/shop-details")) {
        return Response.json({ data: { stats: { salesCount: null } } });
      }
      return Response.json({ data: { stats: { salesCount: 0 } } });
    }) as typeof fetch;
    try {
      const sellerIds = [...Array.from({ length: 10 }, (_, index) => String(index)), "bad", "none", "0"];
      const response = await worker.fetch(
        mcpRequest(
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
              name: "bunjang_get_seller_evidence",
              arguments: { seller_ids: sellerIds },
            },
          },
          { "mcp-protocol-version": "2025-06-18" },
        ),
        env,
      );
      const body = await jsonBody(response);
      const result = body.result.structuredContent;
      expect(result.outcome).toBe("partial");
      expect(result.sellers).toHaveLength(sellerIds.length);
      expect(result.sellers.find((seller: { seller_id: string }) => seller.seller_id === "bad")).toMatchObject({
        status: "failed",
        error: { code: "upstream_blocked", retryable: true },
        review_evidence: { status: "not_requested" },
      });
      expect(result.sellers.find((seller: { seller_id: string }) => seller.seller_id === "none")).toMatchObject({
        status: "unavailable",
        source_metrics: { salesCount: null },
      });
      expect(calls).toHaveLength(12);
      expect(maximum).toBeLessThanOrEqual(8);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("validates structured success, partial, and error outputs against advertised schemas", async () => {
    const originalFetch = globalThis.fetch;
    let mode: "success" | "partial" | "error" | "seller-failure" = "success";
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(new Request(input).url).pathname;
      if (mode === "error") return Response.json({ data: {} });
      if (path.startsWith("/api/pms/")) return new Response("broken", { status: 500 });
      if (path.startsWith("/api/ums/")) {
        if (mode === "seller-failure") return new Response("blocked", { status: 503 });
        return Response.json({ data: { stats: { salesCount: 0 } } });
      }
      return Response.json({
        data: {
          responses: {
            mainGrid: {
              searchResponse: {
                data: [{ pid: 1, name: "상품", price: 0, status: "SELLING", type: "PRODUCT", shop: { uid: 9 } }],
              },
            },
          },
        },
      });
    }) as typeof fetch;

    const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
    try {
      for (const era of ["2025-06-18", "2026-07-28"]) {
        const makeBody = (method: string, params: Record<string, unknown>) =>
          era === "2026-07-28"
            ? modern(method, params)
            : { jsonrpc: "2.0", id: 6, method, params };
        const request = (body: unknown) =>
          worker.fetch(
            mcpRequest(body, {
              "mcp-protocol-version": era,
              ...(era === "2026-07-28"
                ? {
                    "mcp-method": "tools/call",
                    "mcp-name": String((body as { params?: { name?: unknown } }).params?.name ?? ""),
                  }
                : {}),
            }),
            env,
          );
        const listResponse = await worker.fetch(
          mcpRequest(makeBody("tools/list", {}), {
            "mcp-protocol-version": era,
            ...(era === "2026-07-28" ? { "mcp-method": "tools/list" } : {}),
          }),
          env,
        );
        const list = await jsonBody(listResponse);
        const searchTool = list.result.tools.find((tool: { name: string }) => tool.name === "bunjang_search");
        const sellerTool = list.result.tools.find(
          (tool: { name: string }) => tool.name === "bunjang_get_seller_evidence",
        );
        const validateSearch = ajv.compile(searchTool.outputSchema);
        const validateSeller = ajv.compile(sellerTool.outputSchema);

        mode = "success";
        const success = await jsonBody(
          await request(
            makeBody("tools/call", {
              name: "bunjang_search",
              arguments: { query: "아이폰", include_details: false },
            }),
          ),
        );
        expect(validateSearch(success.result.structuredContent), JSON.stringify(validateSearch.errors)).toBe(true);
        expect(success.result.structuredContent.outcome).toBe("ok");

        mode = "partial";
        const partial = await jsonBody(
          await request(
            makeBody("tools/call", {
              name: "bunjang_search",
              arguments: { query: "아이폰", include_seller_evidence: true },
            }),
          ),
        );
        expect(validateSearch(partial.result.structuredContent), JSON.stringify(validateSearch.errors)).toBe(true);
        expect(partial.result.structuredContent.outcome).toBe("partial");

        mode = "error";
        const error = await jsonBody(
          await request(
            makeBody("tools/call", {
              name: "bunjang_search",
              arguments: { query: "아이폰", include_details: false },
            }),
          ),
        );
        expect(validateSearch(error.result.structuredContent), JSON.stringify(validateSearch.errors)).toBe(true);
        expect(error.result.structuredContent.outcome).toBe("error");

        mode = "success";
        const seller = await jsonBody(
          await request(
            makeBody("tools/call", {
              name: "bunjang_get_seller_evidence",
              arguments: { seller_ids: ["9"] },
            }),
          ),
        );
        expect(validateSeller(seller.result.structuredContent), JSON.stringify(validateSeller.errors)).toBe(true);
        expect(seller.result.structuredContent.outcome).toBe("ok");

        mode = "seller-failure";
        const sellerFailure = await jsonBody(
          await request(
            makeBody("tools/call", {
              name: "bunjang_get_seller_evidence",
              arguments: { seller_ids: ["9"] },
            }),
          ),
        );
        expect(
          validateSeller(sellerFailure.result.structuredContent),
          JSON.stringify(validateSeller.errors),
        ).toBe(true);
        expect(sellerFailure.result.structuredContent.outcome).toBe("partial");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns a tool error rather than an HTTP error when Bunjang is unreachable", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("network down");
    }) as typeof fetch;
    try {
      const args = { query: "아이폰", include_details: false };

      const legacy = await worker.fetch(
        mcpRequest(
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "bunjang_search", arguments: args },
          },
          { "mcp-protocol-version": "2025-06-18" },
        ),
        env,
      );
      expect(legacy.status).toBe(200);
      const legacyBody = await jsonBody(legacy);
      expect(legacyBody.result.isError).toBe(true);
      expect(legacyBody.result.content[0].text).toMatch(/upstream_blocked/);

      // Same call on the 2026-07-28 wire: the tool name also rides in Mcp-Name.
      const modernCall = await worker.fetch(
        mcpRequest(modern("tools/call", { name: "bunjang_search", arguments: args }), {
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "bunjang_search",
        }),
        env,
      );
      expect(modernCall.status).toBe(200);
      const modernBody = await jsonBody(modernCall);
      expect(modernBody.result.isError).toBe(true);
      expect(modernBody.result.content[0].text).toMatch(/upstream_blocked/);
    } finally {
      globalThis.fetch = original;
    }
  });
});
