import assert from "node:assert/strict";
import { catalogStore } from "../src/chat/catalog.js";
import {
  getPreferredCatalogItemImages,
  getSuspiciousSharedImageThreshold,
  hasModelSpecificCatalogImage,
  isSuspiciouslySharedCatalogImageUrl,
} from "../src/chat/catalogImageHeuristics.js";
import { isRelevantProductImageUrl } from "../src/chat/productImages.js";
import { createChatService, createSessionData } from "../src/chat/service.js";

function assertCatalogImageCoverage(): void {
  const itemsWithImages = catalogStore.items.filter((item) => item.images.length > 0);
  const itemsWithSpecificImages = catalogStore.items.filter((item) => hasModelSpecificCatalogImage(item));
  const generatorItemsWithSpecificImages = catalogStore.byCatalogCategory.generators.filter((item) =>
    hasModelSpecificCatalogImage(item),
  );

  assert.ok(itemsWithImages.length >= 500, `catalog image coverage is unexpectedly low: ${itemsWithImages.length}`);
  assert.ok(
    itemsWithSpecificImages.length >= 3000,
    `catalog must retain model-specific images instead of only shared assets: ${itemsWithSpecificImages.length}`,
  );
  assert.ok(
    generatorItemsWithSpecificImages.length >= 2000,
    `generator image coverage is unexpectedly low after shared-image filtering: ${generatorItemsWithSpecificImages.length}`,
  );

  for (const item of itemsWithSpecificImages.slice(0, 300)) {
    const preferredImages = getPreferredCatalogItemImages(item);
    assert.ok(preferredImages.length > 0, `preferred image set must not be empty: ${item.url}`);
    assert.ok(
      isRelevantProductImageUrl(preferredImages[0]!),
      `preferred catalog image must be a model photo instead of a generic asset: ${item.url} -> ${preferredImages[0]}`,
    );
    assert.equal(
      isSuspiciouslySharedCatalogImageUrl(preferredImages[0]!),
      false,
      `preferred catalog image must not be an overused shared asset (threshold ${getSuspiciousSharedImageThreshold()}): ${item.url} -> ${preferredImages[0]}`,
    );
  }
}

async function assertGeneratorCardsUseCatalogModelImages(): Promise<void> {
  const service = createChatService(null);
  const session = createSessionData();

  await service.handleMessage({ message: "nuzhen generator", session });
  await service.handleMessage({ message: "dlya dachi nasos holodilnik i 3 lampochki", session });
  await service.handleMessage({ message: "vse 220, nasos i holodilnik mogut startovat vmeste", session });
  const result = await service.handleMessage({ message: "model nasosa ne znayu", session });

  const products = result.products || [];
  assert.ok(products.length >= 3, "generator recommendation must return product cards with model images");

  for (const product of products) {
    assert.ok(product.imageUrl, `product card must include an image: ${product.itemName}`);
    assert.ok(
      isRelevantProductImageUrl(product.imageUrl!),
      `product card image must be a real model photo: ${product.itemName} -> ${product.imageUrl}`,
    );
    assert.equal(
      isSuspiciouslySharedCatalogImageUrl(product.imageUrl!),
      false,
      `product card image must not reuse a suspicious shared asset: ${product.itemName} -> ${product.imageUrl}`,
    );

    const item = catalogStore.items.find((entry) => entry.url === product.itemUrl);
    assert.ok(item, `product card URL must resolve to a catalog item: ${product.itemUrl}`);

    const localImages = getPreferredCatalogItemImages(item!);
    assert.ok(localImages.length > 0, `catalog item must retain at least one sanitized model image: ${item!.name}`);
    assert.ok(
      localImages.includes(product.imageUrl!),
      `product card image must come from the preferred model-image set: ${item!.name}`,
    );
  }
}

assertCatalogImageCoverage();
await assertGeneratorCardsUseCatalogModelImages();

console.log("Product image QA passed.");
