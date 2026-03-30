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

function assertItemShape(): void {
  for (const item of catalogStore.items.slice(0, 50)) {
    assert.ok(item.id, "catalog item must have id");
    assert.ok(item.name, "catalog item must have name");
    assert.ok(item.category, "catalog item must have unified category");
    assert.ok(item.subcategory, "catalog item must have subcategory");
    assert.ok(item.url, "catalog item must have url");
    assert.ok("price" in item, "catalog item must expose price");
    assert.ok("normalizedAttributes" in item, "catalog item must expose normalized attributes");
  }
}

function assertNoDuplicateUrls(): void {
  const seen = new Set<string>();

  for (const item of catalogStore.items) {
    assert.equal(seen.has(item.url), false, `duplicate catalog url detected: ${item.url}`);
    seen.add(item.url);
  }
}

async function assertGeneratorPoolUsesUnifiedIndex(): Promise<void> {
  const service = createChatService(null);
  const session = createSessionData();

  await service.handleMessage({ message: "nuzhen generator", session });
  await service.handleMessage({ message: "na dachu nasos holodilnik i 2 lampochki", session });
  await service.handleMessage({ message: "vse 220, nasos i holodilnik mogut startovat vmeste", session });
  const result = await service.handleMessage({ message: "model nasosa ne znayu", session });

  const generatorState = session.categories.generator;
  assert.ok(generatorState, "generator state must exist after generator flow");
  assert.ok((result.products?.length || 0) >= 3, "default shortlist should show 3-5 relevant models when pool allows");
  assert.ok((result.products?.length || 0) <= 5, "default shortlist should stay compact");
  assert.ok((generatorState?.candidatePool.length || 0) > (generatorState?.currentShortlist.length || 0), "candidate pool must be wider than visible shortlist");
  assert.equal(generatorState?.shortlistStrategy, "initial");
}

function assertCatalogCoverage(): void {
  assert.ok(catalogStore.items.length >= 3500, `unified catalog index is unexpectedly small: ${catalogStore.items.length}`);
  assert.ok(catalogStore.byCatalogCategory.generators.length >= 2500, "generator category must be indexed broadly");
  assert.ok(catalogStore.byCatalogCategory.compaction.length >= 300, "compaction equipment must be indexed");
  assert.ok(catalogStore.byCatalogCategory.cutting.length >= 100, "cutting equipment must be indexed");
  assert.ok(catalogStore.byCatalogCategory.diamond_tools.length >= 100, "diamond tools must be indexed");
  assert.ok(catalogStore.byCatalogCategory.rebar_equipment.length >= 20, "rebar equipment must be indexed");
  assert.ok(catalogStore.byCatalogCategory.spare_parts.length >= 30, "spare parts / consumables must be indexed");
  assert.ok(catalogStore.bySubcategory.diamond_discs?.length, "diamond discs subcategory must exist");
  assert.ok(catalogStore.bySubcategory.diamond_crowns?.length, "diamond crowns subcategory must exist");
}

function assertStructuredGeneratorAttributes(): void {
  const generators = catalogStore.byCatalogCategory.generators;
  const withRatedPower = generators.filter((item) => item.structuredAttributes.ratedPower220Kw !== null);
  const withFuelConsumption = generators.filter((item) => item.structuredAttributes.fuelConsumptionLph !== null);
  const withTankVolume = generators.filter((item) => item.structuredAttributes.tankVolumeL !== null);
  const withStarter = generators.filter((item) => item.structuredAttributes.starterType !== null);

  assert.ok(withRatedPower.length >= 500, "generator records must preserve structured rated power");
  assert.ok(withFuelConsumption.length >= 100, "generator records must preserve structured fuel consumption");
  assert.ok(withTankVolume.length >= 100, "generator records must preserve structured tank volume");
  assert.ok(withStarter.length >= 100, "generator records must preserve structured starter type");
}

function assertRelevantCatalogImages(): void {
  const itemsWithImages = catalogStore.items.filter((item) => item.images.length > 0);
  const itemsWithSpecificImages = catalogStore.items.filter((item) => hasModelSpecificCatalogImage(item));
  const generatorItemsWithSpecificImages = catalogStore.byCatalogCategory.generators.filter((item) =>
    hasModelSpecificCatalogImage(item),
  );

  assert.ok(itemsWithImages.length >= 500, "catalog must retain a broad set of actual product images");
  assert.ok(itemsWithSpecificImages.length >= 3000, "catalog must retain model-specific images after normalization");
  assert.ok(
    generatorItemsWithSpecificImages.length >= 2000,
    "generator catalog must retain model-specific images after normalization",
  );

  for (const item of itemsWithSpecificImages.slice(0, 300)) {
    const preferredImages = getPreferredCatalogItemImages(item);
    assert.ok(preferredImages.length > 0, `catalog item must keep a preferred image set: ${item.url}`);
    assert.ok(
      isRelevantProductImageUrl(preferredImages[0]!),
      `catalog image must point to a model photo instead of a generic asset: ${item.url} -> ${preferredImages[0]}`,
    );
    assert.equal(
      isSuspiciouslySharedCatalogImageUrl(preferredImages[0]!),
      false,
      `catalog image must not use an overused shared asset (threshold ${getSuspiciousSharedImageThreshold()}): ${item.url} -> ${preferredImages[0]}`,
    );
  }
}

assertItemShape();
assertNoDuplicateUrls();
assertCatalogCoverage();
assertStructuredGeneratorAttributes();
assertRelevantCatalogImages();
await assertGeneratorPoolUsesUnifiedIndex();

console.log("Unified catalog index QA passed.");
