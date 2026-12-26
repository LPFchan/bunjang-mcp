import { describe, expect, it } from "vitest";
import { normalizeSearchWord, parseProductDetail, parseSearchResponse } from "../index";

function grid(response: Record<string, unknown>) {
  return { data: { responses: { mainGrid: { searchResponse: response } } } };
}

describe("normalizeSearchWord", () => {
  it("normalizes the existing natural-language query behavior", () => {
    expect(normalizeSearchWord("how much does used iPhone 13 mini go these days?")).toBe(
      "아이폰 13 미니",
    );
    expect(normalizeSearchWord("아이폰 13 미니")).toBe("아이폰 13 미니");
    expect(normalizeSearchWord("iPhone 14 Pro Max 256GB, unlocked")).toBe(
      "아이폰 14 프로맥스 256gb unlocked",
    );
  });

  it("keeps word boundaries and storage units", () => {
    expect(normalizeSearchWord("SN550 2TB")).toBe("sn550 2tb");
    expect(normalizeSearchWord("18TB HDD SATA")).toBe("18tb hdd sata");
    expect(normalizeSearchWord("DDR5 32GB")).toBe("ddr5 32gb");
    expect(normalizeSearchWord("used for the")).toBe("used for the");
  });

  it("rejects blank and punctuation-only queries", () => {
    expect(() => normalizeSearchWord("   ")).toThrow();
    expect(() => normalizeSearchWord("?!")).toThrow(/usable search term/);
  });
});

describe("parseSearchResponse", () => {
  it("uses one native grid, retains promoted products, and excludes only external ads", () => {
    const result = parseSearchResponse(
      grid({
        data: [
          {
            pid: 1,
            name: "promoted",
            price: 100,
            status: "SELLING",
            type: "PRODUCT",
            ad: true,
            productImage: "https://media.example/1_{cnt}_w{res}.jpg",
            shop: { uid: 9, isOfficialSeller: false },
            care: true,
          },
          { name: "shopping ad", type: "EXT_AD", price: 1000 },
          { pid: "unknown-1", name: "unknown", price: " ", status: "MYSTERY", type: "PRODUCT" },
        ],
        cursor: "다음페이지",
      }),
    );

    expect(result.total_count).toBeNull();
    expect(result.next_cursor).toBe("다음페이지");
    expect(result.listings).toHaveLength(2);
    expect(result.listings[0].listing_id).toBe("1");
    expect(result.listings[0].promoted_marketplace_product).toBe(true);
    expect(result.listings[0].care).toBe(true);
    expect(result.listings[1].status).toBe("unknown");
    expect(result.listings[1].price_krw).toBeNull();
  });

  it("accepts the legacy searchSpec main block and rejects malformed rows", () => {
    const legacy = {
      data: {
        searchSpec: {
          mainblock: { searchResponse: { data: [{ pid: 7, name: "legacy", price: 1 }] } },
        },
      },
    };
    expect(parseSearchResponse(legacy).listings[0].listing_id).toBe("7");
    expect(() => parseSearchResponse(grid({ data: [{}] }))).toThrow(/safe pid/);
    expect(() => parseSearchResponse({ data: { responses: { mainGrid: {} } } })).toThrow(
      /main product grid/,
    );
    expect(() => parseSearchResponse(grid({ data: {}, cursor: "bad" }))).toThrow(
      /valid product list/,
    );
  });
});

describe("parseProductDetail", () => {
  it("preserves an explicitly empty description and source metadata", () => {
    const result = parseProductDetail({
      data: {
        product: {
          pid: 7,
          description: "",
          imageUrl: "https://media.example/product_{cnt}_w{res}.jpg",
          imageCount: 2,
          condition: "USED",
          metrics: { viewCount: 6 },
          category: { name: "스마트폰" },
          brand: { name: "애플" },
          trade: { freeShipping: true, inPerson: false },
        },
        shop: { name: "seller" },
      },
    });
    expect(result.description).toBe("");
    expect(result.image_urls).toHaveLength(2);
    expect(result.condition).toBe("USED");
    expect(result.free_shipping).toBe(true);
    expect(result.in_person).toBe(false);
  });

  it("rejects an absent product envelope", () => {
    expect(() => parseProductDetail({ data: {} })).toThrow(/product data/);
  });
});
