import { catalogStore } from "./catalog.js";
import { sanitizeProductImageUrls } from "./productImages.js";
import type { CatalogItem } from "./types.js";

const SHARED_IMAGE_MIN_COUNT = 25;
const SHARED_IMAGE_USAGE_RATIO = 0.05;

const imageUsageCounts = new Map<string, number>();

for (const item of catalogStore.items) {
  const normalized = new Set(sanitizeProductImageUrls(item.images || [], item.url));
  for (const url of normalized) {
    imageUsageCounts.set(url, (imageUsageCounts.get(url) || 0) + 1);
  }
}

const suspiciousSharedImageThreshold = Math.max(
  SHARED_IMAGE_MIN_COUNT,
  Math.floor(catalogStore.items.length * SHARED_IMAGE_USAGE_RATIO),
);

function rankBySpecificity(urls: string[]): string[] {
  return [...new Set(urls)].sort((left, right) => {
    const usageDelta = getCatalogImageUsageCount(left) - getCatalogImageUsageCount(right);
    if (usageDelta !== 0) {
      return usageDelta;
    }

    return left.localeCompare(right, "en");
  });
}

export function getCatalogImageUsageCount(url: string): number {
  return imageUsageCounts.get(url) || 0;
}

export function isSuspiciouslySharedCatalogImageUrl(url: string): boolean {
  return getCatalogImageUsageCount(url) >= suspiciousSharedImageThreshold;
}

export function getModelSpecificImageUrls(urls: string[]): string[] {
  return rankBySpecificity(urls.filter((url) => !isSuspiciouslySharedCatalogImageUrl(url)));
}

export function getPreferredCatalogItemImages(item: CatalogItem): string[] {
  const sanitized = sanitizeProductImageUrls(item.images || [], item.url);
  const specific = getModelSpecificImageUrls(sanitized);
  return specific.length ? specific : rankBySpecificity(sanitized);
}

export function hasModelSpecificCatalogImage(item: CatalogItem): boolean {
  return getModelSpecificImageUrls(sanitizeProductImageUrls(item.images || [], item.url)).length > 0;
}

export function getSuspiciousSharedImageThreshold(): number {
  return suspiciousSharedImageThreshold;
}
