import assert from "node:assert/strict";
import { catalogStore } from "../src/chat/catalog.js";
import {
  getPreferredCatalogItemImages,
  hasModelSpecificCatalogImage,
  isSuspiciouslySharedCatalogImageUrl,
} from "../src/chat/catalogImageHeuristics.js";
import { resolveExplicitItem } from "../src/chat/references.js";
import { extractCandidateProductImagesFromHtml } from "../src/chat/productImages.js";
import { normalizeText } from "../src/chat/text.js";
import type { CatalogItem } from "../src/chat/types.js";

const preferredQueries = ["sunreka 4000is", "zongshen kb 5000e", "champion igg950"];

function chooseSampleItems(): CatalogItem[] {
  const selected: CatalogItem[] = [];
  const seenIds = new Set<string>();

  for (const query of preferredQueries) {
    const item = resolveExplicitItem(normalizeText(query), "general", catalogStore);
    if (item && !seenIds.has(item.id)) {
      selected.push(item);
      seenIds.add(item.id);
    }
  }

  for (const item of catalogStore.byCatalogCategory.generators) {
    if (selected.length >= 3) {
      break;
    }

    if (!item.images.length || seenIds.has(item.id) || !hasModelSpecificCatalogImage(item)) {
      continue;
    }

    selected.push(item);
    seenIds.add(item.id);
  }

  return selected;
}

async function fetchHtml(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });

  assert.ok(response.ok, `live image QA could not fetch product page: ${url}`);
  return await response.text();
}

const sampleItems = chooseSampleItems();
assert.ok(sampleItems.length >= 2, "live image QA needs at least two generator items with images");

for (const item of sampleItems) {
  const localImages = getPreferredCatalogItemImages(item);
  assert.ok(localImages.length > 0, `local catalog must retain images for live QA: ${item.name}`);
  assert.equal(
    isSuspiciouslySharedCatalogImageUrl(localImages[0]!),
    false,
    `preferred local image must not be a suspicious shared asset: ${item.name} -> ${localImages[0]}`,
  );

  const html = await fetchHtml(item.url);
  const liveImages = extractCandidateProductImagesFromHtml(html, item.url);
  assert.ok(liveImages.length > 0, `live page must expose model images: ${item.url}`);

  const overlap = localImages.slice(0, 4).filter((imageUrl) => liveImages.includes(imageUrl));
  assert.ok(
    overlap.length > 0,
    `local image set must overlap with current site images for ${item.name}\nlocal=${localImages.join(", ")}\nlive=${liveImages.join(", ")}`,
  );
}

console.log("Live product image QA passed.");
