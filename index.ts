import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { identityFrom } from "@lpfchan/gateway-identity";
import { z } from "zod";

export interface Env {
  BUNJANG_BASE_URL?: string;
  BUNJANG_API_BASE_URL?: string;
  BUNJANG_TIMEOUT_SECONDS?: string;
  BUNJANG_USER_AGENT?: string;
}

export type Status = "on_sale" | "reserved" | "sold" | "removed" | "unknown";
export type RequestedStatus = "on_sale" | "reserved" | "sold";
export type Sort = "recent" | "price_low" | "price_high";
type JsonRecord = Record<string, unknown>;

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const API_BASE = "https://api.bunjang.co.kr";
const PAGE_SIZE = 60;
const CONCURRENCY = 8;
const MAX_CURSOR_LENGTH = 4096;
const MAX_NATIVE_CURSOR_LENGTH = 2048;
const SERVER_VERSION = "0.2.0";

const word = (pattern: string) =>
  new RegExp("(?<![\\p{L}\\p{N}_])" + pattern + "(?![\\p{L}\\p{N}_])", "gu");

const PHRASES: Array<[RegExp, string]> = [
  [word("apple watch"), "애플워치"],
  [word("airpods max"), "에어팟맥스"],
  [word("airpods pro"), "에어팟프로"],
  [word("airpods"), "에어팟"],
  [word("galaxy z fold"), "갤럭시z폴드"],
  [word("galaxy z flip"), "갤럭시z플립"],
  [word("galaxy"), "갤럭시"],
  [word("iphone"), "아이폰"],
  [word("ipad"), "아이패드"],
  [word("macbook"), "맥북"],
  [word("pro max"), "프로맥스"],
  [word("plus"), "플러스"],
  [word("ultra"), "울트라"],
  [word("mini"), "미니"],
  [word("pro"), "프로"],
  [word("max"), "맥스"],
];

const NOISE = [
  "how much does",
  "how much do",
  "how much is",
  "how much are",
  "how much",
  "what is the price of",
  "price of",
  "going for",
  "go for",
  "go these days",
  "these days",
  "worth",
  "selling for",
  "used",
  "second hand",
  "price",
  "current",
  "does",
  "do",
  "is",
  "are",
  "for",
  "the",
  "a",
  "an",
].map(word);

export function normalizeSearchWord(query: string): string {
  const text = query.trim();
  if (!text) throw new Error("query must not be blank");
  let value = text.toLowerCase();
  value = value.replace(/[?!.:,/()[\]{}]+/g, " ");
  for (const [pattern, replacement] of PHRASES) value = value.replace(pattern, replacement);
  for (const pattern of NOISE) value = value.replace(pattern, " ");
  value = value.replace(/[^0-9a-zA-Z가-힣]+/g, " ").trim();
  if (value) return value;
  const fallback = text.replace(/[^0-9a-zA-Z가-힣]+/g, " ").trim();
  if (!fallback) throw new Error("query did not contain a usable search term");
  return fallback;
}

function record(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  return text === "" ? null : text;
}

function descriptionValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function sourceDate(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function intOrNull(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && Number.isInteger(value) ? value : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  if (!/^-?\d+$/.test(raw) && !/^-?\d{1,3}(,\d{3})*$/.test(raw)) return null;
  const cleaned = raw.replace(/,/g, "");
  const number = Number(cleaned);
  return Number.isFinite(number) && Number.isInteger(number) ? number : null;
}

function priceOrNull(value: unknown): number | null {
  const number = intOrNull(value);
  return number !== null && number >= 0 ? number : null;
}

function now(): string {
  return new Date().toISOString();
}

function safeId(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return String(value);
  }
  if (typeof value !== "string" || !value || value.length > 128) return null;
  if (!/^[A-Za-z0-9:_-]+$/.test(value)) return null;
  return value;
}

export function normalizeStatus(value: unknown): Status {
  const raw = typeof value === "string" ? value.toUpperCase() : "";
  if (raw === "SELLING" || raw === "ON_SALE") return "on_sale";
  if (raw === "RESERVED") return "reserved";
  if (raw === "SOLD_OUT" || raw === "SOLD") return "sold";
  return "unknown";
}

const ErrorCodes = [
  "authentication_required",
  "upstream_blocked",
  "rate_limited",
  "timeout",
  "parse_failed",
  "invalid_query",
  "unsupported_filter",
  "cursor_mismatch",
] as const;
type ErrorCode = (typeof ErrorCodes)[number];

const EvidenceErrorSchema = z.object({
  code: z.string(),
  retryable: z.boolean(),
});
const DetailErrorSchema = z.object({ code: z.string() });

const SellerEvidenceSchema = z.object({
  marketplace: z.literal("bunjang"),
  seller_id: z.string(),
  checked_at: z.string(),
  status: z.enum(["available", "unavailable", "failed"]),
  source_metrics: z.object({ salesCount: z.number().int().nullable() }),
  safe_trade_count: z.object({
    value: z.null(),
    status: z.enum(["unavailable", "failed"]),
    reason: z.string(),
  }),
  review_evidence: z.object({
    status: z.enum(["not_requested", "unavailable", "failed"]),
    events: z.array(z.record(z.string(), z.unknown())),
    scan_complete: z.boolean().nullable(),
  }),
  error: EvidenceErrorSchema.nullable().optional(),
});

const ListingSchema = z.object({
  marketplace: z.literal("bunjang"),
  listing_id: z.string(),
  listing_url: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  price_krw: z.number().int().nonnegative().nullable(),
  status: z.enum(["on_sale", "reserved", "sold", "removed", "unknown"]),
  raw_status: z.string().nullable(),
  seller_id: z.string().nullable(),
  category: z.object({ id: z.string().nullable(), name: z.string().nullable() }),
  observed_at: z.string(),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
  sold_at: z.null(),
  detail_status: z.enum(["not_requested", "available", "unavailable", "failed"]),
  detail_checked_at: z.string().nullable(),
  detail_error: DetailErrorSchema.nullable(),
  seller_evidence_status: z.enum(["not_requested", "available", "unavailable", "failed"]),
  seller_checked_at: z.string().nullable(),
  seller_error: EvidenceErrorSchema.nullable(),
  seller_evidence: SellerEvidenceSchema.nullable(),
  thumbnail_url: z.string().nullable(),
  image_urls: z.array(z.string()),
  promoted_marketplace_product: z.boolean().nullable(),
  condition: z.string().nullable(),
  category_name: z.string().nullable(),
  brand_name: z.string().nullable(),
  seller_name: z.string().nullable(),
  official_seller: z.boolean().nullable(),
  favorite_count: z.number().int().nullable(),
  chat_count: z.number().int().nullable(),
  view_count: z.number().int().nullable(),
  free_shipping: z.boolean().nullable(),
  in_person: z.boolean().nullable(),
  care: z.boolean().nullable(),
  ad: z.boolean().nullable(),
});

const PaginationSchema = z.object({
  native_page_size: z.number().int().positive(),
  raw_count: z.number().int().nonnegative(),
  next_cursor: z.string().nullable(),
  has_more: z.boolean().nullable(),
  total_count: z.object({
    value: z.number().int().nullable(),
    kind: z.enum(["exact", "estimated", "unavailable"]),
  }),
});

const SearchDataShape = {
  page_observed_at: z.string(),
  effective_request: z.record(z.string(), z.unknown()),
  applied_filters: z.object({
    price: z.object({
      upstream: z.enum(["range", "none", "unsupported"]),
      post_filter: z.boolean(),
    }),
    status: z.object({
      requested: z.array(z.enum(["on_sale", "reserved", "sold"])).nullable(),
      upstream: z.enum(["include_sold", "include_reserved", "exclude_sold", "none"]),
      post_filter: z.array(z.enum(["on_sale", "reserved", "sold"])).nullable(),
    }),
  }),
  scanned_count: z.number().int().nonnegative(),
  returned_count: z.number().int().nonnegative(),
  excluded_counts: z.object({
    status: z.number().int().nonnegative(),
    external_ad: z.number().int().nonnegative(),
    unknown_status: z.number().int().nonnegative(),
  }),
  listings: z.array(ListingSchema),
  pagination: PaginationSchema,
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
};

const SearchOutputSchema = z
  .union([
    z.object({ outcome: z.literal("ok"), ...SearchDataShape }),
    z.object({ outcome: z.literal("partial"), ...SearchDataShape }),
    z.object({
      outcome: z.literal("error"),
      effective_request: z.record(z.string(), z.unknown()).optional(),
      error: z.object({
        code: z.enum(ErrorCodes),
        retryable: z.boolean(),
        retry_after_seconds: z.number().int().nonnegative().optional(),
        message: z.string().optional(),
      }),
      request_cursor: z.string().nullable(),
      pagination: z.object({ has_more: z.null(), next_cursor: z.null() }),
    }),
  ])
  .meta({ type: "object" });

type Listing = z.infer<typeof ListingSchema>;
export type BunjangSearchResult = z.infer<typeof SearchOutputSchema>;

export interface SearchInput {
  query?: string;
  search_word?: string;
  min_price_krw?: number;
  max_price_krw?: number;
  statuses?: RequestedStatus[];
  sort?: Sort;
  cursor?: string | null;
  include_details?: boolean;
  include_seller_evidence?: boolean;
}

const SearchInputSchema = z
  .object({
    query: z
      .string()
      .max(512)
      .optional()
      .describe(
        "Natural-language search, such as `used iPhone 15 Pro 256GB`. Common English product names are translated to Korean, and filler words and punctuation are dropped.",
      ),
    search_word: z
      .string()
      .max(512)
      .optional()
      .describe("Exact search text, sent to Bunjang unchanged. Overrides query."),
    min_price_krw: z.number().int().nonnegative().optional(),
    max_price_krw: z.number().int().nonnegative().optional(),
    statuses: z.array(z.enum(["on_sale", "reserved", "sold"])).max(3).optional(),
    sort: z.enum(["recent", "price_low", "price_high"]).default("recent"),
    cursor: z.string().nullable().optional(),
    include_details: z.boolean().default(true),
    include_seller_evidence: z.boolean().default(false),
  })
  .strict();

const SellerBatchSchema = z
  .object({
    seller_ids: z
      .array(z.string().trim().regex(/^[A-Za-z0-9:_-]{1,128}$/))
      .min(1)
      .max(100),
  })
  .strict();

class DomainError extends Error {
  constructor(
    public readonly code: ErrorCode,
    public readonly retryable: boolean,
    public readonly retryAfter?: number,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "DomainError";
  }
}

function configFrom(env: Env) {
  const seconds = Number.parseFloat(env.BUNJANG_TIMEOUT_SECONDS || "20");
  const timeoutMs = Math.max(1, Math.round((Number.isFinite(seconds) ? seconds : 20) * 1000));
  return {
    timeoutMs,
    apiBase: (env.BUNJANG_API_BASE_URL || API_BASE).replace(/\/+$/, ""),
    pageBase: (env.BUNJANG_BASE_URL || "https://m.bunjang.co.kr").replace(/\/+$/, ""),
    userAgent: env.BUNJANG_USER_AGENT || DEFAULT_USER_AGENT,
  };
}

function classify(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return new DomainError("timeout", true, undefined, "Bunjang request timed out");
  }
  return new DomainError("upstream_blocked", true, undefined, "Bunjang request could not be completed");
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new DomainError("timeout", true, undefined, "Bunjang request timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function getJson(
  config: ReturnType<typeof configFrom>,
  path: string,
  params: Record<string, string>,
): Promise<unknown> {
  const url = new URL(config.apiBase + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        accept: "application/json",
        "accept-language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
        origin: config.pageBase,
        referer: config.pageBase + "/",
        "user-agent": config.userAgent,
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    throw classify(error);
  }

  if (response.status === 401) {
    throw new DomainError("authentication_required", false, undefined, "Bunjang returned HTTP 401");
  }
  if (response.status === 403) {
    throw new DomainError("upstream_blocked", false, undefined, "Bunjang returned HTTP 403");
  }
  if (response.status === 429) {
    const retryAfterHeader = response.headers.get("retry-after")?.trim() || null;
    const retryAfter = retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
    throw new DomainError(
      "rate_limited",
      true,
      Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined,
      "Bunjang rate limited the request",
    );
  }
  if (response.status >= 500) {
    throw new DomainError("upstream_blocked", true, undefined, "Bunjang returned HTTP " + response.status);
  }
  if (!response.ok) {
    throw new DomainError("upstream_blocked", false, undefined, "Bunjang returned HTTP " + response.status);
  }

  try {
    return await withTimeout(response.json(), config.timeoutMs);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    const classified = classify(error);
    if (classified.code === "timeout") throw classified;
    throw new DomainError("parse_failed", false, undefined, "Bunjang returned invalid JSON");
  }
}

function effectiveSearchWord(input: { query?: string; search_word?: string }): string {
  if (typeof input.search_word === "string" && input.search_word.trim()) return input.search_word;
  if (typeof input.query === "string" && input.query.trim()) {
    try {
      return normalizeSearchWord(input.query);
    } catch (error) {
      throw new DomainError(
        "invalid_query",
        false,
        undefined,
        error instanceof Error ? error.message : "Invalid query",
      );
    }
  }
  throw new DomainError("invalid_query", false, undefined, "Provide query or a nonblank search_word");
}

function requestedStatuses(input: SearchInput): RequestedStatus[] | null {
  const values = [...new Set(input.statuses ?? [])];
  return values.length ? values : null;
}

function cursorKey(input: SearchInput, searchWord: string) {
  return {
    version: 1,
    platform: "bunjang",
    search_word: searchWord,
    min_price_krw: input.min_price_krw ?? null,
    max_price_krw: input.max_price_krw ?? null,
    statuses: [...(requestedStatuses(input) ?? [])].sort(),
    sort: input.sort ?? "recent",
    native_page_size: PAGE_SIZE,
  };
}

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
  const binary = atob(
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4),
  );
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

function encodeCursor(key: JsonRecord, nativeCursor: string): string {
  const encoded = base64UrlEncode(JSON.stringify({ key, native_cursor: nativeCursor }));
  if (encoded.length > MAX_CURSOR_LENGTH) {
    throw new DomainError("parse_failed", false, undefined, "Bunjang continuation cursor is too large");
  }
  return encoded;
}

function decodeCursor(value: string, key: JsonRecord): string {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new DomainError("cursor_mismatch", false, undefined, "Cursor is malformed");
  }
  try {
    const state = record(JSON.parse(base64UrlDecode(value)));
    const nativeCursor = state.native_cursor;
    if (
      JSON.stringify(state.key) !== JSON.stringify(key) ||
      typeof nativeCursor !== "string" ||
      nativeCursor.length === 0 ||
      nativeCursor.length > MAX_NATIVE_CURSOR_LENGTH ||
      /https?:\/\//i.test(nativeCursor) ||
      /[\u0000-\u001f\u007f]/.test(nativeCursor)
    ) {
      throw new Error("mismatch");
    }
    return nativeCursor;
  } catch {
    throw new DomainError("cursor_mismatch", false, undefined, "Cursor does not match this search");
  }
}

function validateNativeCursor(value: string): string {
  if (
    value.length > MAX_NATIVE_CURSOR_LENGTH ||
    /https?:\/\//i.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    /\s/.test(value)
  ) {
    throw new DomainError("parse_failed", false, undefined, "Bunjang product grid contained a malformed cursor");
  }
  return value;
}

function nativeParams(input: SearchInput, searchWord: string, nativeCursor: string | null): Record<string, string> {
  const params: Record<string, string> = {
    policyKey: "mw.product.keyword",
    q: searchWord,
    size: String(PAGE_SIZE),
    sort:
      input.sort === "price_low"
        ? "price_asc"
        : input.sort === "price_high"
          ? "price_desc"
          : "latest",
  };
  if (input.min_price_krw !== undefined) params.minPrice = String(input.min_price_krw);
  if (input.max_price_krw !== undefined) params.maxPrice = String(input.max_price_krw);
  if (nativeCursor) params.cursor = nativeCursor;

  const statuses = requestedStatuses(input) ?? [];
  if (statuses.includes("sold")) params.status = "SOLD_OUT";
  else if (statuses.includes("reserved")) params.status = "RESERVED";
  return params;
}

type SearchGrid = { items: JsonRecord[]; next_cursor: string | null };

function searchResponseFrom(value: unknown): JsonRecord | null {
  const candidate = record(value);
  const response = record(candidate.searchResponse);
  return Object.keys(response).length ? response : null;
}

function extractSearchGrid(payload: unknown): SearchGrid {
  const data = record(record(payload).data);
  let response: JsonRecord | null = null;

  const mainGrid = record(record(data.responses).mainGrid);
  response = searchResponseFrom(mainGrid);

  if (!response) {
    const searchSpec = record(data.searchSpec);
    const blocks = searchSpec.uiBlockList;
    if (Array.isArray(blocks)) {
      const main = blocks.find((block) => record(block).blockType === "productList.grid.main");
      response = searchResponseFrom(main);
    }
    if (!response) response = searchResponseFrom(searchSpec.mainblock);
  }

  if (!response) {
    throw new DomainError(
      "parse_failed",
      false,
      undefined,
      "Bunjang search response did not contain the main product grid",
    );
  }
  if (!Array.isArray(response.data)) {
    throw new DomainError(
      "parse_failed",
      false,
      undefined,
      "Bunjang product grid did not contain a valid product list",
    );
  }
  if (response.data.some((item) => typeof item !== "object" || item === null || Array.isArray(item))) {
    throw new DomainError("parse_failed", false, undefined, "Bunjang product grid contained a malformed row");
  }

  const cursor = response.cursor;
  const nextCursor = response.nextCursor;
  for (const value of [cursor, nextCursor]) {
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new DomainError("parse_failed", false, undefined, "Bunjang product grid contained a malformed cursor");
    }
  }
  if (typeof cursor === "string" && typeof nextCursor === "string" && cursor !== nextCursor) {
    throw new DomainError("parse_failed", false, undefined, "Bunjang product grid contained conflicting cursors");
  }
  const selected = typeof cursor === "string" ? cursor : typeof nextCursor === "string" ? nextCursor : null;
  return { items: response.data as JsonRecord[], next_cursor: selected ? validateNativeCursor(selected) : null };
}

function isExternalAd(item: JsonRecord): boolean {
  const type = typeof item.type === "string" ? item.type.toUpperCase() : "";
  const adType = typeof item.adType === "string" ? item.adType.toUpperCase() : "";
  return type === "EXT_AD" || adType === "EXT_AD";
}

function thumbnailUrlFromTemplate(value: unknown): string | null {
  return typeof value === "string" && value ? value.replace("{cnt}", "1").replace("{res}", "360") : null;
}

function originalImageUrls(value: unknown, count: number): string[] {
  if (typeof value !== "string" || !value || count < 1) return [];
  const template = value.replace("_w{res}", "").replace("{res}", "");
  return Array.from({ length: Math.min(count, 50) }, (_, index) =>
    template.replace("{cnt}", String(index + 1)),
  );
}

function promotionFlag(item: JsonRecord): boolean | null {
  for (const key of ["promoted", "isPromoted", "ad"]) {
    if (typeof item[key] === "boolean") return item[key] as boolean;
  }
  return null;
}

function parseSearchListing(item: JsonRecord, observedAt = now()): Listing {
  const listingId = safeId(item.pid);
  if (!listingId) {
    throw new DomainError("parse_failed", false, undefined, "Bunjang listing did not contain a safe pid");
  }

  const shop = record(item.shop);
  const category = record(item.category);
  const sellerId = safeId(shop.uid ?? item.uid);
  const thumbnail = thumbnailUrlFromTemplate(item.productImage);
  const categoryId = safeId(item.categoryId ?? category.id);

  return {
    marketplace: "bunjang",
    listing_id: listingId,
    listing_url: "https://m.bunjang.co.kr/products/" + encodeURIComponent(listingId),
    title: typeof item.name === "string" ? item.name : "",
    description: null,
    price_krw: priceOrNull(item.price),
    status: normalizeStatus(item.status),
    raw_status: textOrNull(item.status),
    seller_id: sellerId,
    category: { id: categoryId, name: textOrNull(item.categoryName ?? category.name) },
    observed_at: observedAt,
    created_at: sourceDate(item.createdAt),
    updated_at: sourceDate(item.updatedAt),
    sold_at: null,
    detail_status: "not_requested",
    detail_checked_at: null,
    detail_error: null,
    seller_evidence_status: "not_requested",
    seller_checked_at: null,
    seller_error: null,
    seller_evidence: null,
    thumbnail_url: thumbnail,
    image_urls: thumbnail ? [thumbnail] : [],
    promoted_marketplace_product: promotionFlag(item),
    condition: textOrNull(item.condition),
    category_name: textOrNull(item.categoryName ?? category.name),
    brand_name: textOrNull(item.brandName ?? record(item.brand).name),
    seller_name: textOrNull(shop.name),
    official_seller: typeof shop.isOfficialSeller === "boolean" ? shop.isOfficialSeller : null,
    favorite_count: intOrNull(item.favoriteCount),
    chat_count: intOrNull(item.buntalkCount),
    view_count: intOrNull(item.viewCount),
    free_shipping: typeof item.freeShipping === "boolean" ? item.freeShipping : null,
    in_person: typeof item.inPerson === "boolean" ? item.inPerson : null,
    care: typeof item.care === "boolean" ? item.care : null,
    ad: typeof item.ad === "boolean" ? item.ad : null,
  };
}

export function parseSearchResponse(payload: unknown): {
  total_count: null;
  next_cursor: string | null;
  listings: Listing[];
} {
  const grid = extractSearchGrid(payload);
  const observed = now();
  const listings: Listing[] = [];
  for (const item of grid.items) {
    if (isExternalAd(item)) continue;
    listings.push(parseSearchListing(item, observed));
  }
  return { total_count: null, next_cursor: grid.next_cursor, listings };
}

export interface ProductDetail {
  description: string | null;
  image_urls: string[];
  condition: string | null;
  category_name: string | null;
  brand_name: string | null;
  seller_name: string | null;
  view_count: number | null;
  free_shipping: boolean | null;
  in_person: boolean | null;
  created_at: string | null;
  updated_at: string | null;
}

export function parseProductDetail(payload: unknown): ProductDetail {
  const root = record(payload);
  const data = record(root.data);
  const product = record(data.product);
  if (!Object.keys(product).length) {
    throw new DomainError(
      "parse_failed",
      false,
      undefined,
      "Bunjang product response did not contain product data",
    );
  }
  const category = record(product.category);
  const brand = record(product.brand);
  const trade = record(product.trade);
  const metrics = record(product.metrics);
  if (!safeId(product.pid) || !Object.keys(product).some((key) =>
    ["name", "description", "price", "imageUrl", "saleStatus", "updatedAt", "category", "metrics"].includes(key),
  )) {
    throw new DomainError("parse_failed", false, undefined, "Bunjang product response contained malformed product data");
  }
  return {
    description: descriptionValue(product.description),
    image_urls: originalImageUrls(product.imageUrl, intOrNull(product.imageCount) ?? 0),
    condition: textOrNull(product.condition),
    category_name: textOrNull(category.name),
    brand_name: textOrNull(brand.name),
    seller_name: textOrNull(record(data.shop).name),
    view_count: intOrNull(metrics.viewCount),
    free_shipping:
      typeof product.freeShipping === "boolean"
        ? product.freeShipping
        : typeof trade.freeShipping === "boolean"
          ? trade.freeShipping
          : null,
    in_person:
      typeof product.inPerson === "boolean"
        ? product.inPerson
        : typeof trade.inPerson === "boolean"
          ? trade.inPerson
          : null,
    created_at: sourceDate(product.createdAt),
    updated_at: sourceDate(product.updatedAt),
  };
}

function errorDetails(error: unknown): { code: string; retryable: boolean } {
  const value = error instanceof DomainError ? error : classify(error);
  return { code: value.code, retryable: value.retryable };
}

async function mapConcurrent<T>(ids: string[], fn: (id: string) => Promise<T>): Promise<Map<string, T>> {
  const values = new Map<string, T>();
  let next = 0;
  async function lane() {
    while (true) {
      const index = next++;
      if (index >= ids.length) return;
      const id = ids[index];
      values.set(id, await fn(id));
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => lane()));
  return values;
}

async function enrichDetails(config: ReturnType<typeof configFrom>, listings: Listing[]): Promise<boolean> {
  const ids = [...new Set(listings.map((listing) => listing.listing_id))];
  const failed = await mapConcurrent(ids, async (id) => {
    const checked = now();
    try {
      const detail = parseProductDetail(
        await getJson(config, "/api/pms/v1/products/" + encodeURIComponent(id) + "/detail/web", {}),
      );
      for (const listing of listings) {
        if (listing.listing_id !== id) continue;
        listing.description = detail.description;
        if (detail.image_urls.length) listing.image_urls = detail.image_urls;
        if (detail.condition !== null) listing.condition = detail.condition;
        if (detail.category_name !== null) {
          listing.category_name = detail.category_name;
          listing.category.name = detail.category_name;
        }
        if (detail.brand_name !== null) listing.brand_name = detail.brand_name;
        if (detail.seller_name !== null) listing.seller_name = detail.seller_name;
        if (detail.view_count !== null) listing.view_count = detail.view_count;
        if (detail.free_shipping !== null) listing.free_shipping = detail.free_shipping;
        if (detail.in_person !== null) listing.in_person = detail.in_person;
        if (detail.created_at !== null && listing.created_at === null) listing.created_at = detail.created_at;
        if (detail.updated_at !== null && listing.updated_at === null) listing.updated_at = detail.updated_at;
        listing.detail_status = "available";
        listing.detail_checked_at = checked;
        listing.detail_error = null;
      }
      return false;
    } catch (error) {
      const failure = errorDetails(error);
      for (const listing of listings) {
        if (listing.listing_id !== id) continue;
        listing.detail_status = "failed";
        listing.detail_checked_at = checked;
        listing.detail_error = { code: failure.code };
      }
      return true;
    }
  });
  return [...failed.values()].some(Boolean);
}

type SellerEvidence = z.infer<typeof SellerEvidenceSchema>;

async function fetchSeller(config: ReturnType<typeof configFrom>, sellerId: string): Promise<SellerEvidence> {
  const checked = now();
  try {
    const root = record(
      await getJson(config, "/api/ums/v1/users/" + encodeURIComponent(sellerId) + "/shop-details", {}),
    );
    const data = record(root.data);
    const stats = record(data.stats);
    if (!Object.keys(data).length || !Object.keys(stats).length) {
      throw new DomainError("parse_failed", false, undefined, "Bunjang seller response did not contain stats");
    }
    const rawSales = stats.salesCount;
    if (rawSales !== undefined && rawSales !== null && intOrNull(rawSales) === null) {
      throw new DomainError(
        "parse_failed",
        false,
        undefined,
        "Bunjang seller response contained malformed salesCount",
      );
    }
    const salesCount = rawSales === undefined || rawSales === null ? null : intOrNull(rawSales);
    if (salesCount !== null && salesCount < 0) {
      throw new DomainError(
        "parse_failed",
        false,
        undefined,
        "Bunjang seller response contained a negative salesCount",
      );
    }
    const status = salesCount === null ? "unavailable" : "available";
    return {
      marketplace: "bunjang",
      seller_id: sellerId,
      checked_at: checked,
      status,
      source_metrics: { salesCount },
      safe_trade_count: { value: null, status: "unavailable", reason: "equivalence_unverified" },
      review_evidence: { status: "not_requested", events: [], scan_complete: null },
    };
  } catch (error) {
    const failure = errorDetails(error);
    return {
      marketplace: "bunjang",
      seller_id: sellerId,
      checked_at: checked,
      status: "failed",
      source_metrics: { salesCount: null },
      safe_trade_count: { value: null, status: "failed", reason: failure.code },
      review_evidence: { status: "not_requested", events: [], scan_complete: null },
      error: failure,
    };
  }
}

async function enrichSellers(config: ReturnType<typeof configFrom>, listings: Listing[]): Promise<boolean> {
  const ids = [...new Set(listings.map((listing) => listing.seller_id).filter((id): id is string => id !== null))];
  const values = await mapConcurrent(ids, (id) => fetchSeller(config, id));
  let partial = false;
  for (const listing of listings) {
    listing.seller_checked_at = now();
    if (!listing.seller_id) {
      listing.seller_evidence_status = "unavailable";
      listing.seller_error = { code: "missing_seller_id", retryable: false };
      partial = true;
      continue;
    }
    const evidence = values.get(listing.seller_id);
    if (!evidence) {
      listing.seller_evidence_status = "failed";
      listing.seller_error = { code: "seller_fetch_failed", retryable: true };
      partial = true;
      continue;
    }
    listing.seller_evidence = evidence;
    listing.seller_evidence_status = evidence.status;
    listing.seller_checked_at = evidence.checked_at;
    listing.seller_error = evidence.error ?? null;
    if (evidence.status === "failed") partial = true;
  }
  return partial;
}

async function fetchSellerBatch(config: ReturnType<typeof configFrom>, ids: string[]) {
  return mapConcurrent([...new Set(ids)], (id) => fetchSeller(config, id));
}

function errorResult(error: unknown, requestCursor: string | null, effectiveRequest?: JsonRecord): BunjangSearchResult {
  const value = error instanceof DomainError ? error : classify(error);
  const result: Extract<BunjangSearchResult, { outcome: "error" }> = {
    outcome: "error",
    error: {
      code: value.code,
      retryable: value.retryable,
      ...(value.retryAfter === undefined ? {} : { retry_after_seconds: value.retryAfter }),
      message: value.message,
    },
    request_cursor: requestCursor,
    pagination: { has_more: null, next_cursor: null },
  };
  if (effectiveRequest) result.effective_request = effectiveRequest;
  return result;
}

type SearchRow =
  | { external: true; listing: null }
  | { external: false; listing: Listing };

function filterListings(rows: SearchRow[], input: SearchInput) {
  const requested = requestedStatuses(input);
  const excluded = { status: 0, external_ad: 0, unknown_status: 0 };
  const listings: Listing[] = [];
  for (const row of rows) {
    if (row.external) {
      excluded.external_ad++;
      continue;
    }
    if (requested) {
      if (row.listing.status === "unknown") {
        excluded.unknown_status++;
        continue;
      }
      if (!requested.includes(row.listing.status as RequestedStatus)) {
        excluded.status++;
        continue;
      }
    }
    listings.push(row.listing);
  }
  return { requested, excluded, listings };
}

export async function searchListings(env: Env, input: SearchInput): Promise<BunjangSearchResult> {
  const requestCursor = input.cursor ?? null;
  let searchWord = "";
  let effectiveRequest: JsonRecord | undefined;
  try {
    const legacy = input as SearchInput & Record<string, unknown>;
    if ("offset" in legacy || "max_listings" in legacy) {
      throw new DomainError(
        "unsupported_filter",
        false,
        undefined,
        "offset and max_listings are no longer supported",
      );
    }
    if (
      input.min_price_krw !== undefined &&
      input.max_price_krw !== undefined &&
      input.min_price_krw > input.max_price_krw
    ) {
      throw new DomainError("invalid_query", false, undefined, "min_price_krw must not exceed max_price_krw");
    }
    const statuses = requestedStatuses(input) ?? [];
    if (statuses.includes("sold") && statuses.includes("reserved")) {
      throw new DomainError("unsupported_filter", false, undefined, "Bunjang accepts SOLD_OUT or RESERVED, not both");
    }

    searchWord = effectiveSearchWord(input);
    const key = cursorKey(input, searchWord);
    const nativeCursor = input.cursor ? decodeCursor(input.cursor, key) : null;
    const params = nativeParams(input, searchWord, nativeCursor);
    effectiveRequest = params;

    const grid = extractSearchGrid(await getJson(configFrom(env), "/api/search/v8/web/search", params));
    const observedAt = now();
    const rows: SearchRow[] = [];
    for (const item of grid.items) {
      const external = isExternalAd(item);
      if (external) rows.push({ listing: null, external: true });
      else rows.push({ listing: parseSearchListing(item, observedAt), external: false });
    }
    const filtered = filterListings(rows, input);

    // Detail and seller stages are independent. A detail failure must not
    // prevent seller evidence from running for the same page.
    let partial = false;
    if (input.include_details !== false && filtered.listings.length) {
      partial = (await enrichDetails(configFrom(env), filtered.listings)) || partial;
    }
    if (input.include_seller_evidence && filtered.listings.length) {
      partial = (await enrichSellers(configFrom(env), filtered.listings)) || partial;
    }
    for (const listing of filtered.listings) {
      if (input.include_details === false) listing.detail_status = "not_requested";
      if (!input.include_seller_evidence) {
        listing.seller_evidence_status = "not_requested";
        listing.seller_checked_at = null;
        listing.seller_error = null;
        listing.seller_evidence = null;
      }
    }

    const nextCursor = grid.next_cursor ? encodeCursor(key, grid.next_cursor) : null;
    const upstreamStatus = statuses.includes("sold")
      ? "include_sold"
      : statuses.includes("reserved")
        ? "include_reserved"
        : "none";
    return {
      outcome: partial ? "partial" : "ok",
      page_observed_at: observedAt,
      effective_request: params,
      applied_filters: {
        price: {
          upstream: input.min_price_krw === undefined && input.max_price_krw === undefined ? "none" : "range",
          post_filter: false,
        },
        status: { requested: filtered.requested, upstream: upstreamStatus, post_filter: filtered.requested },
      },
      scanned_count: grid.items.length,
      returned_count: filtered.listings.length,
      excluded_counts: filtered.excluded,
      listings: filtered.listings,
      pagination: {
        native_page_size: PAGE_SIZE,
        raw_count: grid.items.length,
        next_cursor: nextCursor,
        has_more: grid.next_cursor ? true : false,
        total_count: { value: null, kind: "unavailable" },
      },
      warnings: [
        {
          code: "classification_boundary",
          message: "Marketplace search does not classify model, condition, accessory, or transaction eligibility.",
        },
      ],
    };
  } catch (error) {
    return errorResult(error, requestCursor, effectiveRequest);
  }
}

const SellerOutputSchema = z
  .union([
    z.object({ outcome: z.literal("ok"), sellers: z.array(SellerEvidenceSchema) }),
    z.object({ outcome: z.literal("partial"), sellers: z.array(SellerEvidenceSchema) }),
  ])
  .meta({ type: "object" });

function toolResult(value: object, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>,
    ...(isError ? { isError: true } : {}),
  };
}

function buildServer(env: Env): McpServer {
  const server = new McpServer(
    { name: "bunjang-mcp", version: SERVER_VERSION },
    {
      cacheHints: {
        "tools/list": { ttlMs: 300_000, cacheScope: "private" },
        "server/discover": { ttlMs: 300_000, cacheScope: "private" },
      },
    },
  );

  server.registerTool(
    "bunjang_search",
    {
      description:
        "Search one native Bunjang page of up to 60 entries. Defaults to details enabled and seller evidence disabled. Use the opaque cursor to request the next native page.",
      inputSchema: SearchInputSchema,
      outputSchema: SearchOutputSchema,
    },
    async (args) => {
      const result = await searchListings(env, args as SearchInput);
      return toolResult(result, result.outcome === "error");
    },
  );

  server.registerTool(
    "bunjang_get_seller_evidence",
    {
      description:
        "Fetch Bunjang shop salesCount evidence for each seller ID. Review evidence is not requested in P0; salesCount is not converted to a protected-payment count.",
      inputSchema: SellerBatchSchema,
      outputSchema: SellerOutputSchema,
    },
    async ({ seller_ids }) => {
      const values = await fetchSellerBatch(configFrom(env), seller_ids);
      const sellers = seller_ids.map((id) => values.get(id)!);
      const outcome = sellers.some((seller) => seller.status === "failed") ? "partial" : "ok";
      return toolResult({ outcome, sellers });
    },
  );

  return server;
}

function refused(): Response {
  return Response.json(
    { error: "no gateway identity", detail: "this service is only reachable through the gateway" },
    { status: 500 },
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (identityFrom(request.headers) === null) return refused();
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (path !== "/mcp") return new Response("not found", { status: 404 });
    return createMcpHandler(() => buildServer(env)).fetch(request);
  },
};
