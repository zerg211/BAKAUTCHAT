import fs from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { load } from "cheerio";
import { buildRawSpecsBlock, buildStructuredAttributes } from "../src/chat/catalogSpecs.js";
import { extractProductPageSnapshotFromHtml } from "../src/chat/productPage.js";
import { extractCandidateProductImagesFromHtml, sanitizeProductImageUrls } from "../src/chat/productImages.js";
import type { ProductSpec } from "../src/chat/types.js";

type SitemapUrlEntry = {
  loc: string;
  lastmod: string | null;
};

type SyncedCatalogItem = {
  url: string;
  name: string;
  brand: string | null;
  category: string | null;
  breadcrumbs: string[];
  shortDescription: string | null;
  sku: string | null;
  priceText: string | null;
  availability: string | null;
  images: string[];
  sourceType: "jsonld" | "html";
  sourceUrl: string;
  sourceTimestamp: string;
  rawSpecs: ProductSpec[];
  rawSpecsBlock: string | null;
  structuredAttributes: ReturnType<typeof buildStructuredAttributes>;
};

const BASE_URL = "https://bakautprof.ru";
const SITEMAP_URL = `${BASE_URL}/sitemap.xml`;
const REQUEST_DELAY_MS = 80;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_CONCURRENCY = 6;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compact(value?: string | null): string | null {
  const text = (value || "").replace(/\s+/g, " ").trim();
  return text || null;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function normalizePageUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl, BASE_URL);
    if (url.hostname !== "bakautprof.ru") return null;
    url.hash = "";
    if (url.pathname.endsWith("//")) {
      url.pathname = url.pathname.replace(/\/+$/, "/");
    }

    return url.toString();
  } catch {
    return null;
  }
}

function normalizeAssetUrl(rawUrl?: string | null, baseUrl = BASE_URL): string | null {
  if (!rawUrl) return null;

  try {
    const url = new URL(rawUrl, baseUrl);
    if (url.hostname !== "bakautprof.ru") {
      return null;
    }

    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function isCatalogProductCandidate(url: string): boolean {
  if (!url.startsWith(`${BASE_URL}/catalog/`)) return false;
  if (url.includes("/filter/")) return false;
  if (url.includes("?")) return false;

  const parts = new URL(url).pathname.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  if (parts[0] !== "catalog") return false;

  return parts.length >= 3 || /[_0-9-]/.test(parts[1] || "");
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      return null;
    }

    return await response.text();
  } catch {
    return null;
  }
}

function parseXmlLocEntries(xml: string): SitemapUrlEntry[] {
  const parsed = xmlParser.parse(xml) as {
    sitemapindex?: { sitemap?: Array<{ loc?: string; lastmod?: string }> | { loc?: string; lastmod?: string } };
    urlset?: { url?: Array<{ loc?: string; lastmod?: string }> | { loc?: string; lastmod?: string } };
  };

  const sitemapEntries = asArray(parsed.sitemapindex?.sitemap).map((entry) => ({
    loc: entry?.loc || "",
    lastmod: entry?.lastmod || null,
  }));
  const urlEntries = asArray(parsed.urlset?.url).map((entry) => ({
    loc: entry?.loc || "",
    lastmod: entry?.lastmod || null,
  }));

  return [...sitemapEntries, ...urlEntries]
    .map((entry) => ({
      loc: normalizePageUrl(entry.loc) || "",
      lastmod: compact(entry.lastmod),
    }))
    .filter((entry) => Boolean(entry.loc));
}

function parseJsonLdBlocks(html: string): unknown[] {
  const $ = load(html);
  const nodes: unknown[] = [];

  $("script[type='application/ld+json']").each((_, element) => {
    const raw = $(element).html();
    if (!raw) return;

    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        nodes.push(...parsed);
      } else {
        nodes.push(parsed);
      }
    } catch {
      // ignore malformed blocks
    }
  });

  return nodes;
}

function extractJsonLdProduct(html: string): {
  name: string | null;
  brand: string | null;
  priceText: string | null;
  availability: string | null;
  sku: string | null;
  images: string[];
  category: string | null;
  description: string | null;
} | null {
  const nodes = parseJsonLdBlocks(html);

  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const typedNode = node as Record<string, unknown>;
    const rawType = typedNode["@type"];
    const types = Array.isArray(rawType) ? rawType : [rawType];
    const normalizedTypes = types
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.toLowerCase());

    if (!normalizedTypes.includes("product")) {
      continue;
    }

    const brand =
      typeof typedNode.brand === "string"
        ? compact(typedNode.brand)
        : compact((typedNode.brand as { name?: string } | undefined)?.name);

    const imageField = typedNode.image;
    const images = unique(
      asArray(imageField)
        .map((value) => (typeof value === "string" ? normalizeAssetUrl(value) : null))
        .filter(Boolean) as string[],
    );

    const offers = typedNode.offers as Record<string, unknown> | undefined;
    const price =
      compact(typeof offers?.price === "number" ? String(offers.price) : (offers?.price as string | undefined)) || null;
    const priceCurrency = compact(offers?.priceCurrency as string | undefined);
    const priceText = price ? `${price}${priceCurrency === "RUB" ? " ₽" : ""}` : null;

    return {
      name: compact(typedNode.name as string | undefined),
      brand,
      priceText,
      availability: compact(offers?.availability as string | undefined),
      sku: compact(typedNode.sku as string | undefined),
      images,
      category: compact((typedNode.category as string | undefined) || (typedNode.additionalType as string | undefined)),
      description: compact(typedNode.description as string | undefined),
    };
  }

  return null;
}

function detectBreadcrumbs($: ReturnType<typeof load>): string[] {
  return unique(
    $(".breadcrumb a, .breadcrumbs a, [itemprop='itemListElement'] a")
      .map((_, element) => compact($(element).text()))
      .get()
      .filter(Boolean) as string[],
  );
}

function detectAvailability($: ReturnType<typeof load>, bodyText: string): string | null {
  const selectorText = compact(
    $("[class*='availability'], [class*='stock'], [class*='status'], [data-entity='availability']").first().text(),
  );
  if (selectorText) return selectorText;

  const normalized = bodyText.toLowerCase();
  if (normalized.includes("в наличии")) return "В наличии";
  if (normalized.includes("под заказ")) return "Под заказ";
  if (normalized.includes("нет в наличии")) return "Нет в наличии";
  return null;
}

function detectSku($: ReturnType<typeof load>, specs: ProductSpec[], bodyText: string, fallbackSku: string | null): string | null {
  if (fallbackSku) return fallbackSku;

  const specMatch = specs.find((spec) => /артикул|код товара/i.test(spec.label));
  if (specMatch?.value) {
    return compact(specMatch.value);
  }

  const selectorText = compact($("[class*='article'], [class*='sku']").first().text());
  if (selectorText) {
    const normalized = selectorText.replace(/^Артикул\s*:?\s*/i, "").trim();
    if (normalized) return normalized;
  }

  const bodyMatch = bodyText.match(/Артикул\s*:?\s*([A-Za-zА-Яа-я0-9._/-]+)/i);
  return bodyMatch?.[1] ? compact(bodyMatch[1]) : null;
}

function detectBrand($: ReturnType<typeof load>, bodyText: string, fallbackBrand: string | null): string | null {
  if (fallbackBrand) return fallbackBrand;

  const selectorText = compact($("[class*='brand']").first().text());
  if (selectorText) return selectorText;

  const bodyMatch = bodyText.match(/Бренд\s*:?\s*([A-Za-zА-Яа-я0-9 ._-]+)/i);
  return bodyMatch?.[1] ? compact(bodyMatch[1]) : null;
}

function looksLikeProductPage(
  url: string,
  name: string | null,
  priceText: string | null,
  sku: string | null,
  specs: ProductSpec[],
  bodyText: string,
): boolean {
  if (!isCatalogProductCandidate(url)) return false;
  if (!name) return false;

  const hasProductSignal =
    specs.length >= 4 ||
    Boolean(priceText) ||
    Boolean(sku) ||
    /в корзину|купить в 1 клик|оставить заявку|заказать звонок/i.test(bodyText);

  const hasListingSignal =
    /показать еще|по умолчанию|сортировка|фильтр/i.test(bodyText) &&
    !/артикул|характеристик|технические характеристики/i.test(bodyText);

  return hasProductSignal && !hasListingSignal;
}

async function collectSitemapUrls(): Promise<SitemapUrlEntry[]> {
  const rootXml = await fetchText(SITEMAP_URL);
  if (!rootXml) {
    throw new Error(`Could not fetch sitemap index: ${SITEMAP_URL}`);
  }

  const sitemapEntries = parseXmlLocEntries(rootXml);
  const urls: SitemapUrlEntry[] = [];

  for (const sitemapEntry of sitemapEntries) {
    const xml = await fetchText(sitemapEntry.loc);
    if (!xml) continue;

    for (const entry of parseXmlLocEntries(xml)) {
      if (!isCatalogProductCandidate(entry.loc)) continue;
      urls.push(entry);
    }
  }

  const deduped = new Map<string, SitemapUrlEntry>();
  for (const entry of urls) {
    if (!deduped.has(entry.loc)) {
      deduped.set(entry.loc, entry);
    }
  }

  return [...deduped.values()];
}

async function parseCatalogPage(entry: SitemapUrlEntry): Promise<SyncedCatalogItem | null> {
  const html = await fetchText(entry.loc);
  if (!html) return null;

  const snapshot = extractProductPageSnapshotFromHtml(html, entry.loc);
  const jsonLd = extractJsonLdProduct(html);
  const $ = load(html);
  const bodyText = snapshot.text;
  const specs = snapshot.specs;
  const breadcrumbs = detectBreadcrumbs($);
  const sku = detectSku($, specs, bodyText, jsonLd?.sku || null);
  const priceText =
    jsonLd?.priceText ||
    compact($("[class*='price']").first().text()) ||
    compact(bodyText.match(/(\d[\d\s]+)\s*₽/)?.[0] || null);
  const brand = detectBrand($, bodyText, jsonLd?.brand || null);
  const name = jsonLd?.name || snapshot.title;
  const shortDescription =
    jsonLd?.description ||
    compact($("[itemprop='description'], .product-detail-text, .catalog-detail-text, .detail-text").first().text()) ||
    null;
  const extractedImages = extractCandidateProductImagesFromHtml(html, entry.loc);
  const fallbackImages = sanitizeProductImageUrls(
    unique(
      [
        ...(jsonLd?.images || []),
        ...$("img")
          .map((_, element) => normalizeAssetUrl($(element).attr("src") || "", entry.loc))
          .get(),
      ].filter(Boolean) as string[],
    ),
    entry.loc,
  );
  const images = unique([...extractedImages, ...fallbackImages]).slice(0, 8);
  const category =
    jsonLd?.category ||
    breadcrumbs[breadcrumbs.length - 1] ||
    breadcrumbs[breadcrumbs.length - 2] ||
    null;
  const availability = detectAvailability($, bodyText);

  if (!looksLikeProductPage(entry.loc, name, priceText, sku, specs, bodyText)) {
    return null;
  }

  const structuredAttributes = buildStructuredAttributes({
    name,
    categoryRaw: category,
    categoryNormalized: category,
    shortDescription,
    specs,
  });

  return {
    url: entry.loc,
    name,
    brand,
    category,
    breadcrumbs,
    shortDescription,
    sku,
    priceText,
    availability,
    images,
    sourceType: jsonLd ? "jsonld" : "html",
    sourceUrl: entry.loc,
    sourceTimestamp: entry.lastmod || new Date().toISOString(),
    rawSpecs: specs,
    rawSpecsBlock: buildRawSpecsBlock(specs),
    structuredAttributes,
  };
}

async function processWithConcurrency<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) {
          break;
        }

        results[index] = await worker(items[index]!, index);
        await sleep(REQUEST_DELAY_MS);
      }
    }),
  );

  return results;
}

function buildJsonl(items: SyncedCatalogItem[]): string {
  return items.map((item) => JSON.stringify(item)).join("\n") + "\n";
}

async function main() {
  const startedAt = new Date().toISOString();
  console.log(`Catalog sync started at ${startedAt}`);

  const sitemapUrls = await collectSitemapUrls();
  console.log(`Collected ${sitemapUrls.length} catalog URLs from sitemap`);

  const parsed = await processWithConcurrency(
    sitemapUrls,
    async (entry, index) => {
      if ((index + 1) % 100 === 0) {
        console.log(`Processed ${index + 1}/${sitemapUrls.length} sitemap URLs`);
      }

      return parseCatalogPage(entry);
    },
    MAX_CONCURRENCY,
  );

  const items = parsed.filter((item): item is SyncedCatalogItem => Boolean(item));
  const dedupedByUrl = new Map<string, SyncedCatalogItem>();
  for (const item of items) {
    if (!dedupedByUrl.has(item.url)) {
      dedupedByUrl.set(item.url, item);
    }
  }

  const finalItems = [...dedupedByUrl.values()].sort((left, right) => left.name.localeCompare(right.name, "ru"));
  const byCategory = finalItems.reduce<Record<string, number>>((acc, item) => {
    const key = item.category || "unknown";
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});

  const outputDir = path.join(process.cwd(), "data");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(outputDir, "catalog.json"), JSON.stringify(finalItems, null, 2), "utf8");
  await fs.writeFile(path.join(outputDir, "catalog.jsonl"), buildJsonl(finalItems), "utf8");
  await fs.writeFile(
    path.join(outputDir, "catalog.sync.stats.json"),
    JSON.stringify(
      {
        startedAt,
        finishedAt: new Date().toISOString(),
        sitemapUrlCount: sitemapUrls.length,
        productCount: finalItems.length,
        categoryCounts: byCategory,
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(`Catalog sync complete. Saved ${finalItems.length} products.`);
  console.log(`Files: ${path.join(outputDir, "catalog.json")} and ${path.join(outputDir, "catalog.jsonl")}`);
}

main().catch((error) => {
  console.error("Fatal catalog sync error:", error);
  process.exit(1);
});
