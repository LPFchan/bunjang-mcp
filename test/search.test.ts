import { afterEach, describe, expect, it, vi } from "vitest";
import { searchListings, type BunjangSearchResult, type Env } from "../index";

const env: Env = {
  BUNJANG_BASE_URL: "https://m.bunjang.co.kr",
  BUNJANG_API_BASE_URL: "https://api.bunjang.co.kr",
  BUNJANG_TIMEOUT_SECONDS: "1",
  BUNJANG_USER_AGENT: "test-agent",
};

function product(
  pid: string | number,
  status = "SELLING",
  extra: Record<string, unknown> = {},
) {
  return {
    pid,
    name: "상품 " + pid,
    price: 150000,
    status,
    type: "PRODUCT",
    shop: { uid: 42 },
    ...extra,
  };
}

function payload(data: unknown[], cursor?: string) {
  return {
    data: {
      responses: {
        mainGrid: {
          searchResponse: { data, ...(cursor === undefined ? {} : { cursor, nextCursor: cursor }) },
        },
      },
    },
  };
}

function ok(result: BunjangSearchResult) {
  if (result.outcome === "error") throw new Error(result.error.code);
  return result;
}

afterEach(() => vi.unstubAllGlobals());

describe("searchListings", () => {
  it("sends the native request and filters sold results with disjoint raw counts", async () => {
    const requests: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const request = new Request(input);
        const url = new URL(request.url);
        requests.push(url);
        return Response.json(
          payload([
            product(1, "SOLD_OUT"),
            product(2, "SELLING", { ad: true }),
            { name: "external", type: "EXT_AD" },
            product(3, "MYSTERY"),
          ]),
        );
      }),
    );

    const result = ok(
      await searchListings(env, {
        search_word: " 아이폰 17 ",
        min_price_krw: 150000,
        max_price_krw: 200000,
        statuses: ["sold"],
        include_details: false,
      }),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get("policyKey")).toBe("mw.product.keyword");
    expect(requests[0].searchParams.get("q")).toBe(" 아이폰 17 ");
    expect(requests[0].searchParams.get("size")).toBe("60");
    expect(requests[0].searchParams.get("status")).toBe("SOLD_OUT");
    expect(result.listings.map((listing) => listing.listing_id)).toEqual(["1"]);
    expect(result.scanned_count).toBe(4);
    expect(result.returned_count).toBe(1);
    expect(result.excluded_counts).toEqual({ status: 1, external_ad: 1, unknown_status: 1 });
    expect(result.scanned_count).toBe(
      result.returned_count + Object.values(result.excluded_counts).reduce((a, b) => a + b, 0),
    );
  });

  it("keeps an empty filtered page's native continuation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(payload([product(1, "SELLING")], "native-next"))),
    );
    const result = ok(
      await searchListings(env, { query: "iphone", statuses: ["sold"], include_details: false }),
    );
    expect(result.listings).toEqual([]);
    expect(result.pagination.has_more).toBe(true);
    expect(result.pagination.next_cursor).toBeTruthy();
  });

  it("uses a nonblank search_word exactly and falls back to normalized query when blank", async () => {
    const queries: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        queries.push(new URL(new Request(input).url).searchParams.get("q") ?? "");
        return Response.json(payload([]));
      }),
    );
    await searchListings(env, {
      query: "how much is an iphone 13 mini",
      search_word: "  아이폰 17  ",
      include_details: false,
    });
    await searchListings(env, {
      query: "how much is an iphone 13 mini",
      search_word: "   ",
      include_details: false,
    });
    expect(queries).toEqual(["  아이폰 17  ", "아이폰 13 미니"]);
  });

  it("round-trips a UTF-8 opaque cursor and rejects a mismatched one", async () => {
    const calls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(new Request(input).url);
        calls.push(url);
        return Response.json(payload([product(1)], calls.length === 1 ? "커서-다음" : undefined));
      }),
    );
    const first = ok(await searchListings(env, { query: "아이폰", include_details: false }));
    expect(first.pagination.next_cursor).toBeTruthy();
    const second = ok(
      await searchListings(env, {
        query: "아이폰",
        cursor: first.pagination.next_cursor,
        include_details: false,
      }),
    );
    expect(second.outcome).toBe("ok");
    expect(calls[1].searchParams.get("cursor")).toBe("커서-다음");
    const mismatch = await searchListings(env, {
      query: "갤럭시",
      cursor: first.pagination.next_cursor,
      include_details: false,
    });
    expect(mismatch.outcome).toBe("error");
    if (mismatch.outcome === "error") expect(mismatch.error.code).toBe("cursor_mismatch");
  });

  it("runs seller evidence even when the detail stage partially fails", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(new Request(input).url);
        calls.push(url.pathname);
        if (url.pathname.startsWith("/api/pms/")) return new Response("broken", { status: 500 });
        if (url.pathname.startsWith("/api/ums/")) {
          return Response.json({ data: { stats: { salesCount: 0 } } });
        }
        return Response.json(payload([product(1)]));
      }),
    );
    const result = ok(
      await searchListings(env, {
        query: "아이폰",
        include_seller_evidence: true,
      }),
    );
    expect(result.outcome).toBe("partial");
    expect(result.listings[0].detail_status).toBe("failed");
    expect(result.listings[0].seller_evidence_status).toBe("available");
    expect(result.listings[0].seller_evidence?.source_metrics.salesCount).toBe(0);
    expect(calls.some((path) => path.startsWith("/api/pms/"))).toBe(true);
    expect(calls.some((path) => path.startsWith("/api/ums/"))).toBe(true);
  });

  it("rejects removed paging arguments and unsupported combined native statuses", async () => {
    const deprecated = await searchListings(env, {
      query: "아이폰",
      ...({ offset: 0 } as Record<string, unknown>),
    });
    expect(deprecated.outcome).toBe("error");
    if (deprecated.outcome === "error") expect(deprecated.error.code).toBe("unsupported_filter");
    const combined = await searchListings(env, {
      query: "아이폰",
      statuses: ["sold", "reserved"],
    });
    expect(combined.outcome).toBe("error");
    if (combined.outcome === "error") expect(combined.error.code).toBe("unsupported_filter");
  });
});
