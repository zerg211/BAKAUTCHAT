import type { ProductSpec, StructuredCatalogAttributes } from "./types.js";
import { includesAny, normalizeText, unique } from "./text.js";

type StructuredCatalogInput = {
  name: string;
  categoryRaw?: string | null;
  categoryNormalized?: string | null;
  shortDescription?: string | null;
  specs?: ProductSpec[];
};

function compact(value?: string | null): string | null {
  const text = (value || "").replace(/\s+/g, " ").trim();
  return text || null;
}

function toSpecMap(specs: ProductSpec[]): Map<string, string> {
  const map = new Map<string, string>();

  for (const spec of specs) {
    const label = compact(spec.label);
    const value = compact(spec.value);
    if (!label || !value) continue;

    const normalizedLabel = normalizeText(label);
    if (!normalizedLabel) continue;
    if (!map.has(normalizedLabel)) {
      map.set(normalizedLabel, value);
    }
  }

  return map;
}

function getSpecValue(specs: Map<string, string>, needles: string[]): string | null {
  for (const [label, value] of specs.entries()) {
    if (needles.some((needle) => label.includes(needle))) {
      return value;
    }
  }

  return null;
}

function parseNumber(value?: string | null): number | null {
  if (!value) return null;

  const match = value.replace(/\s+/g, " ").match(/(\d+(?:[.,]\d+)?)/);
  if (!match) return null;

  const parsed = Number(match[1]!.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBoolean(value?: string | null): boolean | null {
  if (!value) return null;

  const normalized = normalizeText(value);
  if (!normalized) return null;

  if (
    includesAny(normalized, [
      "da",
      "est",
      "v komplekte",
      "s avtozapuskom",
      "s elektricheskim zapuskom",
      "s elektrostarterom",
      "reversivn",
      "invertorn",
      "s bakom",
    ])
  ) {
    return true;
  }

  if (
    includesAny(normalized, [
      "net",
      "bez",
      "otsutstvuet",
      "ne predusmotren",
      "ne ustanovlen",
      "bez bak",
      "bez avtozapuska",
    ])
  ) {
    return false;
  }

  return null;
}

function parsePhases(value?: string | null): number | null {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (includesAny(normalized, ["trehfaz", "3 faz", "380"])) return 3;
  if (includesAny(normalized, ["odnofaz", "1 faz", "220", "230"])) return 1;
  return null;
}

function parseFuelType(value?: string | null): string | null {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (normalized.includes("benzin")) return "benzin";
  if (normalized.includes("dizel")) return "dizel";
  if (normalized.includes("gaz")) return "gaz";
  if (normalized.includes("akkumulyator")) return "akkumulyator";
  if (normalized.includes("elektr")) return "elektro";
  return null;
}

function detectGeneratorType(text: string): string | null {
  if (text.includes("invertorn")) return "inverter";
  if (text.includes("svarochn")) return "welding";
  if (text.includes("gazov")) return "gas";
  if (text.includes("dizeln")) return "diesel";
  if (text.includes("benzin")) return "gasoline";
  return null;
}

function parseVoltage(value?: string | null): string | null {
  if (!value) return null;
  const normalized = compact(value);
  return normalized;
}

function parseStarterType(value?: string | null): string | null {
  if (!value) return null;
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (includesAny(normalized, ["ruchn", "manual"])) {
    if (includesAny(normalized, ["elektro", "electric"])) {
      return "manual_electric";
    }

    return "manual";
  }

  if (includesAny(normalized, ["elektro", "electric"])) return "electric";
  if (includesAny(normalized, ["avtozapus", "ats"])) return "automatic";
  return compact(value);
}

function parseWetOrDry(value?: string | null): string | null {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (includesAny(normalized, ["mokry", "water"])) return "wet";
  if (includesAny(normalized, ["suho", "dry"])) return "dry";
  return compact(value);
}

function parsePlateType(value?: string | null): string | null {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (normalized.includes("revers")) return "reversible";
  if (includesAny(normalized, ["pryamohod", "forward"])) return "forward";
  return compact(value);
}

function parseCompatibleModels(value?: string | null): string[] {
  if (!value) return [];

  return unique(
    value
      .split(/[,;]+/)
      .map((part) => compact(part))
      .filter(Boolean) as string[],
  );
}

export function buildRawSpecsBlock(specs: ProductSpec[]): string | null {
  if (!specs.length) return null;

  const block = specs
    .map((spec) => {
      const label = compact(spec.label);
      const value = compact(spec.value);
      return label && value ? `${label}: ${value}` : null;
    })
    .filter(Boolean)
    .join("\n");

  return block || null;
}

export function buildStructuredAttributes(input: StructuredCatalogInput): StructuredCatalogAttributes {
  const specs = toSpecMap(input.specs || []);
  const fullText = normalizeText(
    [input.name, input.shortDescription, input.categoryRaw, input.categoryNormalized, buildRawSpecsBlock(input.specs || [])]
      .filter(Boolean)
      .join(" "),
  );

  const ratedPower220Value =
    getSpecValue(specs, ["nominalnaya pri 220", "nominalnaya pri 230", "moshchnost nominalnaya pri 220", "moshchnost nominalnaya pri 230"]) ||
    null;
  const ratedPower380Value =
    getSpecValue(specs, ["nominalnaya pri 380", "moshchnost nominalnaya pri 380"]) ||
    null;
  const ratedPowerValue =
    ratedPower220Value ||
    ratedPower380Value ||
    getSpecValue(specs, ["nominalnaya moshchnost", "nom moshchn", "moshchnost, kvt"]) ||
    null;
  const maxPowerValue =
    getSpecValue(specs, ["max moshchn", "maksimalnaya moshchnost", "pik moshchn"]) ||
    null;
  const operatingWeightValue =
    getSpecValue(specs, ["rabochaya massa", "rabochiy ves", "ves oborudovaniya"]) ||
    null;

  const starterValue = getSpecValue(specs, ["starter", "tip zapuska", "tip zapuska dvigatelya"]);
  const fuelValue = getSpecValue(specs, ["vid topliva", "toplivo", "tip topliva"]);
  const phasesValue = getSpecValue(specs, ["chislo faz", "fazy", "napryazhenie"]);
  const voltageValue = getSpecValue(specs, ["napryazhenie", "vyhodnoe napryazhenie"]);
  const engineBrandValue = getSpecValue(specs, ["proizvoditel oborudovaniya", "proizvoditel", "dvigatel"]);
  const engineModelValue = getSpecValue(specs, ["model dvigatelya"]);
  const plateTypeValue = getSpecValue(specs, ["tip plity", "tip vibroplity"]);
  const partCompatibilityValue = getSpecValue(specs, ["sovmestim", "podhodit dlya", "primenyaetsya dlya"]);
  const waterTankValue = getSpecValue(specs, ["bak dlya vody", "sistema orosheniya", "vodynoy bak"]);
  const isPlateLike = includesAny(fullText, ["vibroplit", "vibrotramb"]);

  return {
    generatorType: detectGeneratorType(fullText),
    fuelType: parseFuelType(fuelValue || input.name || input.categoryNormalized || null),
    ratedPower220Kw:
      parseNumber(ratedPower220Value) ??
      (parsePhases(phasesValue) === 1 ? parseNumber(ratedPowerValue) : null),
    ratedPower380Kw:
      parseNumber(ratedPower380Value) ??
      (parsePhases(phasesValue) === 3 ? parseNumber(ratedPowerValue) : null),
    maxPowerKw: parseNumber(maxPowerValue),
    phases: parsePhases(phasesValue || voltageValue || input.name || input.categoryNormalized || null),
    voltage: parseVoltage(voltageValue),
    starterType: parseStarterType(starterValue),
    autostart: parseBoolean(getSpecValue(specs, ["avtozapusk"])),
    tankVolumeL: parseNumber(getSpecValue(specs, ["emkost toplivnogo baka", "obem baka", "toplivnyy bak", "bak topliva"])),
    fuelConsumptionLph: parseNumber(getSpecValue(specs, ["rashod topliva", "rashod, l ch", "rashod l ch"])),
    avr: parseBoolean(getSpecValue(specs, ["avr"])),
    inverter: parseBoolean(getSpecValue(specs, ["invertorn", "inverter"])) ?? fullText.includes("invertorn"),
    noiseLevelDb: parseNumber(getSpecValue(specs, ["uroven shuma", "shum, db", "shum db"])),
    weightKg: parseNumber(getSpecValue(specs, ["ves", "massa"])),
    dimensionsMm: compact(getSpecValue(specs, ["gabarit", "razmery", "dlina", "shirina", "vysota"])),
    engineBrand: compact(engineBrandValue),
    engineModel: compact(engineModelValue),
    operatingWeightKg: parseNumber(operatingWeightValue),
    plateType: isPlateLike ? parsePlateType(plateTypeValue || input.name || input.categoryNormalized || null) : null,
    centrifugalForceKn: parseNumber(getSpecValue(specs, ["centrobezhnaya sila", "sila udara"])),
    compactionDepthMm: parseNumber(getSpecValue(specs, ["glubina uplotneniya", "glubina upl"])),
    plateWidthMm: parseNumber(getSpecValue(specs, ["shirina plity", "shirina osnovaniya"])),
    travelSpeedMpm: parseNumber(getSpecValue(specs, ["skorost", "rabochaya skorost"])),
    waterTank: parseBoolean(waterTankValue),
    diameterMm: parseNumber(getSpecValue(specs, ["diametr", "diametr diska", "diametr koronki"])),
    boreMm: parseNumber(getSpecValue(specs, ["posadochnoe otverstie", "posadochnyy diametr", "bore"])),
    material: compact(getSpecValue(specs, ["material obrabotki", "material", "naznachenie"])) || null,
    cuttingType: compact(getSpecValue(specs, ["tip reza", "rez"])) || null,
    wetOrDry: parseWetOrDry(getSpecValue(specs, ["mokryy sukhoy rez", "tip reza", "ohlazhdenie"])),
    segmentType: compact(getSpecValue(specs, ["segment", "tip segmenta"])) || null,
    application: compact(getSpecValue(specs, ["primenenie", "naznachenie"])) || null,
    article: compact(getSpecValue(specs, ["artikul", "kod tovara"])),
    compatibleModels: parseCompatibleModels(partCompatibilityValue),
    partType: compact(getSpecValue(specs, ["tip zapchasti", "naimenovanie"])),
    notes: compact(getSpecValue(specs, ["primechanie", "osobennosti"])),
  };
}
