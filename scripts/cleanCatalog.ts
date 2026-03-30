import fs from "node:fs/promises";
import path from "node:path";
import { sanitizeProductImageUrls } from "../src/chat/productImages.js";

type RawCatalogItem = {
  url?: string;
  name?: string;
  brand?: string | null;
  category?: string | null;
  breadcrumbs?: string[];
  shortDescription?: string | null;
  sku?: string | null;
  priceText?: string | null;
  availability?: string | null;
  images?: string[];
  sourceType?: "jsonld" | "html";
  sourceUrl?: string;
  sourceTimestamp?: string;
  rawSpecs?: Array<{ label?: string; value?: string }>;
  rawSpecsBlock?: string | null;
  structuredAttributes?: Record<string, unknown>;
};

function compact(value?: string | null): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

function normalizeUrl(value?: string | null): string {
  return (value || "").trim().toLowerCase();
}

function isLikelyCatalogProductUrl(url: string): boolean {
  if (!url.includes("/catalog/")) return false;
  if (url.includes("/filter/") || url.includes("?")) return false;

  const pathname = url.replace(/^https?:\/\/[^/]+/i, "");
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "catalog") return false;

  return parts.length >= 3 || /[_0-9-]/.test(parts[1] || "");
}

function hasProductSignals(item: RawCatalogItem): boolean {
  const name = compact(item.name);
  const description = compact(item.shortDescription);
  const url = normalizeUrl(item.url);
  const rawSpecsLength = Array.isArray(item.rawSpecs) ? item.rawSpecs.length : 0;

  if (!name || !url || !isLikelyCatalogProductUrl(url)) return false;

  return Boolean(
    rawSpecsLength >= 3 ||
      compact(item.priceText) ||
      compact(item.sku) ||
      /generator|vibroplit|disk|koronk|rezchik|stanki|zapch|raskhod/i.test(`${name} ${description} ${url}`),
  );
}

function normalizeItem(item: RawCatalogItem): RawCatalogItem {
  const url = compact(item.url);

  return {
    url,
    name: compact(item.name),
    brand: compact(item.brand) || null,
    category: compact(item.category) || null,
    breadcrumbs: Array.isArray(item.breadcrumbs)
      ? [...new Set(item.breadcrumbs.map((entry) => compact(entry)).filter(Boolean))]
      : [],
    shortDescription: compact(item.shortDescription) || null,
    sku: compact(item.sku) || null,
    priceText: compact(item.priceText) || null,
    availability: compact(item.availability) || null,
    images: Array.isArray(item.images) ? sanitizeProductImageUrls(item.images, url || "") : [],
    sourceType: item.sourceType || "html",
    sourceUrl: compact(item.sourceUrl) || url,
    sourceTimestamp: compact(item.sourceTimestamp) || new Date().toISOString(),
    rawSpecs: Array.isArray(item.rawSpecs)
      ? item.rawSpecs
          .map((spec) => ({
            label: compact(spec.label),
            value: compact(spec.value),
          }))
          .filter((spec) => spec.label && spec.value)
      : [],
    rawSpecsBlock: compact(item.rawSpecsBlock) || null,
    structuredAttributes: item.structuredAttributes || {},
  };
}

function qualityScore(item: RawCatalogItem): number {
  let score = 0;

  if (item.url) score += 5;
  if (item.name) score += 5;
  if (item.sku) score += 3;
  if (item.priceText) score += 2;
  if (item.rawSpecs?.length) score += Math.min(6, item.rawSpecs.length);
  if (item.images?.length) score += Math.min(4, item.images.length);
  if (item.availability) score += 1;
  if (item.brand) score += 1;

  return score;
}

function dedupe(items: RawCatalogItem[]): RawCatalogItem[] {
  const byIdentity = new Map<string, RawCatalogItem>();

  for (const item of items) {
    const url = compact(item.url);
    const name = compact(item.name).toLowerCase();
    const sku = compact(item.sku);
    const key = url || (sku ? `${name}::${sku}` : name);
    if (!key) continue;

    const existing = byIdentity.get(key);
    if (!existing || qualityScore(item) > qualityScore(existing)) {
      byIdentity.set(key, item);
    }
  }

  return [...byIdentity.values()];
}

async function main() {
  const inputPath = path.join(process.cwd(), "data", "catalog.json");
  const outputPath = path.join(process.cwd(), "data", "catalog.cleaned.json");

  const raw = JSON.parse(await fs.readFile(inputPath, "utf8")) as RawCatalogItem[];
  const normalized = raw.map(normalizeItem);
  const filtered = normalized.filter(hasProductSignals);
  const deduped = dedupe(filtered).sort((left, right) => compact(left.name).localeCompare(compact(right.name), "ru"));

  await fs.writeFile(outputPath, JSON.stringify(deduped, null, 2), "utf8");

  console.log(`Catalog clean input: ${raw.length}`);
  console.log(`Catalog clean filtered: ${filtered.length}`);
  console.log(`Catalog clean deduped: ${deduped.length}`);
  console.log(`File: ${outputPath}`);
}

main().catch((error) => {
  console.error("Catalog clean error:", error);
  process.exit(1);
});
