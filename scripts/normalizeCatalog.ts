import fs from "node:fs/promises";
import path from "node:path";
import { buildStructuredAttributes } from "../src/chat/catalogSpecs.js";
import { sanitizeProductImageUrls } from "../src/chat/productImages.js";
import type { ProductSpec, StructuredCatalogAttributes } from "../src/chat/types.js";

type CleanCatalogItem = {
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
  rawSpecs?: ProductSpec[];
  rawSpecsBlock?: string | null;
  structuredAttributes?: StructuredCatalogAttributes;
};

type NormalizedCatalogItem = {
  url: string;
  name: string;
  brand: string | null;
  categoryRaw: string | null;
  categoryNormalized: string | null;
  breadcrumbs: string[];
  shortDescription: string | null;
  sku: string | null;
  priceText: string | null;
  priceValue: number | null;
  availability: string | null;
  images: string[];
  sourceType: "jsonld" | "html";
  sourceUrl: string;
  sourceTimestamp: string;
  rawSpecs: ProductSpec[];
  rawSpecsBlock: string | null;
  structuredAttributes: StructuredCatalogAttributes;
  powerKw: number | null;
  weightKg: number | null;
  fuel: string | null;
  inverter: boolean;
  avr: boolean;
  portable: boolean;
  reversible: boolean;
  inContainer: boolean;
  inCanopy: boolean;
  phases: number | null;
  useHints: string[];
};

function compact(value?: string | null): string | null {
  const text = (value || "").replace(/\s+/g, " ").trim();
  return text || null;
}

function lower(value?: string | null): string {
  return (value || "").toLowerCase();
}

function normalizeCategory(category?: string | null): string | null {
  const value = compact(category);
  if (!value) return null;

  return value
    .replace(/\s+в москве$/i, "")
    .replace(/\s+в наличии$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parsePrice(priceText?: string | null): number | null {
  const text = compact(priceText);
  if (!text) return null;

  const match = text.match(/(\d[\d\s]*(?:[.,]\d+)?)/);
  if (!match) return null;

  const parsed = Number(match[1]!.replace(/\s+/g, "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : null;
}

function findRawSpecValue(specs: ProductSpec[], needles: string[]): string | null {
  for (const spec of specs) {
    const label = lower(spec.label);
    if (needles.some((needle) => label.includes(needle))) {
      return compact(spec.value);
    }
  }

  return null;
}

function parsePowerKw(name: string, description: string, attributes: StructuredCatalogAttributes): number | null {
  const structured = attributes.maxPowerKw ?? attributes.ratedPower220Kw ?? attributes.ratedPower380Kw;
  if (structured !== null) return structured;

  const source = `${name} ${description}`;
  const match = source.match(/(\d+(?:[.,]\d+)?)\s*квт/i);
  return match ? Number(match[1]!.replace(",", ".")) : null;
}

function parseWeightKg(name: string, description: string, rawSpecs: ProductSpec[], attributes: StructuredCatalogAttributes): number | null {
  if (attributes.weightKg !== null) return attributes.weightKg;
  if (attributes.operatingWeightKg !== null) return attributes.operatingWeightKg;

  const rawSpecWeight = findRawSpecValue(rawSpecs, ["вес в упаковке", "масса", "вес"]);
  if (rawSpecWeight) {
    const rawMatch = rawSpecWeight.match(/(\d+(?:[.,]\d+)?)/);
    if (rawMatch) {
      return Number(rawMatch[1]!.replace(",", "."));
    }
  }

  const source = `${name} ${description}`;
  const match = source.match(/(\d+(?:[.,]\d+)?)\s*кг/i);
  return match ? Number(match[1]!.replace(",", ".")) : null;
}

function detectFuel(name: string, description: string, category: string | null, attributes: StructuredCatalogAttributes): string | null {
  if (attributes.fuelType) return attributes.fuelType;

  const source = lower(`${name} ${description} ${category || ""}`);
  if (source.includes("бенз")) return "benzin";
  if (source.includes("диз")) return "dizel";
  if (source.includes("газ")) return "gaz";
  if (source.includes("аккум")) return "akkumulyator";
  if (source.includes("электро")) return "elektro";
  return null;
}

function detectBrand(name: string, rawSpecs: ProductSpec[], existingBrand?: string | null): string | null {
  const normalizedExisting = compact(existingBrand);
  if (normalizedExisting && normalizedExisting.length <= 48 && !/страна/i.test(normalizedExisting)) {
    return normalizedExisting;
  }

  const specBrand = findRawSpecValue(rawSpecs, ["производитель оборудования", "производитель", "бренд", "торговая марка"]);
  if (specBrand) return specBrand;

  const patterns: Array<[RegExp, string]> = [
    [/wacker\s*neuson/i, "Wacker Neuson"],
    [/husqvarna/i, "Husqvarna"],
    [/ammann/i, "Ammann"],
    [/a-?ipower/i, "A-iPower"],
    [/fubag/i, "Fubag"],
    [/zongshen/i, "Zongshen"],
    [/champion/i, "Champion"],
    [/energo/i, "Energo"],
    [/elemax/i, "Elemax"],
    [/sunreka/i, "SUNREKA"],
    [/tss|тсс/i, "ТСС"],
    [/daewoo/i, "Daewoo"],
    [/kubota/i, "Kubota"],
    [/masterpac/i, "Masterpac"],
  ];

  for (const [pattern, brand] of patterns) {
    if (pattern.test(name)) {
      return brand;
    }
  }

  return null;
}

function detectContainer(rawSpecs: ProductSpec[], source: string): boolean {
  const value = findRawSpecValue(rawSpecs, ["контейнер"]);
  if (value) {
    return /да|есть/i.test(value);
  }

  return /контейнер/i.test(source);
}

function detectCanopy(rawSpecs: ProductSpec[], source: string): boolean {
  const value = findRawSpecValue(rawSpecs, ["тип кожуха", "кожух"]);
  if (value) {
    return !/открыт|без/i.test(value);
  }

  return /кожух/i.test(source);
}

function detectUseHints(source: string): string[] {
  const text = lower(source);
  const hints = new Set<string>();

  if (text.includes("дом")) hints.add("дом");
  if (text.includes("дач")) hints.add("дача");
  if (text.includes("резерв")) hints.add("резерв");
  if (text.includes("строй")) hints.add("стройка");
  if (text.includes("брусчат")) hints.add("брусчатка");
  if (text.includes("плитк")) hints.add("плитка");
  if (text.includes("щеб")) hints.add("щебень");
  if (text.includes("пес")) hints.add("песок");
  if (text.includes("бетон")) hints.add("бетон");
  if (text.includes("асфальт")) hints.add("асфальт");
  if (text.includes("тих")) hints.add("тихий");
  if (text.includes("перенос") || text.includes("компакт")) hints.add("переносной");

  return [...hints];
}

function normalizeItem(item: CleanCatalogItem): NormalizedCatalogItem | null {
  const url = compact(item.url);
  const name = compact(item.name);
  if (!url || !name) return null;

  const categoryRaw = compact(item.category);
  const categoryNormalized = normalizeCategory(item.category);
  const shortDescription = compact(item.shortDescription);
  const rawSpecs = Array.isArray(item.rawSpecs)
    ? item.rawSpecs
        .map((spec) => ({
          label: compact(spec.label) || "",
          value: compact(spec.value) || "",
        }))
        .filter((spec) => spec.label && spec.value)
    : [];
  const structuredAttributes = buildStructuredAttributes({
    name,
    categoryRaw,
    categoryNormalized,
    shortDescription,
    specs: rawSpecs,
  });

  const source = `${name} ${shortDescription || ""} ${categoryNormalized || ""} ${item.rawSpecsBlock || ""}`;
  const portableByPower = (structuredAttributes.maxPowerKw ?? 99) <= 4.2;

  return {
    url,
    name,
    brand: detectBrand(name, rawSpecs, item.brand),
    categoryRaw,
    categoryNormalized,
    breadcrumbs: Array.isArray(item.breadcrumbs)
      ? [...new Set(item.breadcrumbs.map((entry) => compact(entry)).filter(Boolean) as string[])]
      : [],
    shortDescription,
    sku: compact(item.sku) || structuredAttributes.article || null,
    priceText: compact(item.priceText),
    priceValue: parsePrice(item.priceText),
    availability: compact(item.availability),
    images: Array.isArray(item.images) ? sanitizeProductImageUrls(item.images, url) : [],
    sourceType: item.sourceType || "html",
    sourceUrl: compact(item.sourceUrl) || url,
    sourceTimestamp: compact(item.sourceTimestamp) || new Date().toISOString(),
    rawSpecs,
    rawSpecsBlock: compact(item.rawSpecsBlock),
    structuredAttributes,
    powerKw: parsePowerKw(name, shortDescription || "", structuredAttributes),
    weightKg: parseWeightKg(name, shortDescription || "", rawSpecs, structuredAttributes),
    fuel: detectFuel(name, shortDescription || "", categoryNormalized, structuredAttributes),
    inverter: structuredAttributes.inverter === true || /инвертор/i.test(source),
    avr: structuredAttributes.avr === true || /\bавр\b/i.test(source),
    portable: /перенос|компакт/i.test(source) || portableByPower,
    reversible: structuredAttributes.plateType === "reversible" || /реверсив/i.test(source),
    inContainer: detectContainer(rawSpecs, source),
    inCanopy: detectCanopy(rawSpecs, source),
    phases: structuredAttributes.phases,
    useHints: detectUseHints(source),
  };
}

async function main() {
  const inputPath = path.join(process.cwd(), "data", "catalog.cleaned.json");
  const outputPath = path.join(process.cwd(), "data", "catalog.normalized.json");

  const raw = JSON.parse(await fs.readFile(inputPath, "utf8")) as CleanCatalogItem[];
  const normalized = raw
    .map(normalizeItem)
    .filter((item): item is NormalizedCatalogItem => Boolean(item))
    .sort((left, right) => left.name.localeCompare(right.name, "ru"));

  await fs.writeFile(outputPath, JSON.stringify(normalized, null, 2), "utf8");

  console.log(`Catalog normalize input: ${raw.length}`);
  console.log(`Catalog normalize output: ${normalized.length}`);
  console.log(`File: ${outputPath}`);
}

main().catch((error) => {
  console.error("Catalog normalize error:", error);
  process.exit(1);
});
