import { includesAny, normalizeText, tokenize } from "./text.js";

const SPARE_PART_KEYWORDS = [
  "zapchast",
  "raskhodnik",
  "artikul",
  "komplektuyush",
  "detal",
  "koles",
  "kryshk",
  "gofr",
  "filtr",
  "remen",
  "proklad",
  "starter",
  "dvigatel",
  "karbyurat",
  "shlang",
  "korpus",
  "podshipnik",
  "svech",
  "kolpak",
];

const SPARE_PART_BRANDS = [
  "husqvarna",
  "wacker neuson",
  "ammann",
  "tss",
  "fubag",
  "champion",
  "daewoo",
  "grost",
  "redverg",
];

const EQUIPMENT_FAMILY_CUES = [
  "benzogenerator",
  "generator",
  "elektrostanc",
  "vibroplit",
  "vibrotramb",
  "benzorez",
  "shvonarez",
  "rezchik",
  "katok",
];

const PRODUCT_SELECTION_CUES = [
  "220",
  "380",
  "kvt",
  "kw",
  "kg",
  "pesok",
  "shcheben",
  "bruschatk",
  "asfalt",
  "beton",
  "kirpich",
  "diametr",
  "glubin",
  "rezerv",
  "dom",
  "dach",
  "garazh",
  "stroyk",
  "moshchn",
  "nasos",
  "holodilnik",
  "kotel",
  "lampoch",
];

const FULL_PRODUCT_TERMS = [
  "generator",
  "benzogenerator",
  "elektrostanc",
  "vibroplit",
  "vibrotramb",
  "benzorez",
  "shvonarez",
  "rezchik",
  "disk",
  "koronk",
  "armatur",
];

function isGeneratorStarterPreference(text: string): boolean {
  const normalized = normalizeText(text);
  if (!includesAny(normalized, ["elektrostarter", "elektrostart", "ruchnoy zapusk", "ruchnoy start"])) {
    return false;
  }

  return !includesAny(normalized, [
    "zapchast",
    "raskhodnik",
    "artikul",
    "detal",
    "kupit starter",
    "nuzhen starter",
    "gde nayti starter",
  ]);
}

export function hasSparePartKeyword(text: string): boolean {
  const normalized = normalizeText(text);
  return includesAny(normalized, SPARE_PART_KEYWORDS);
}

export function mentionsEquipmentFamily(text: string): boolean {
  const normalized = normalizeText(text);
  return includesAny(normalized, EQUIPMENT_FAMILY_CUES);
}

function looksLikeGenericPartForEquipment(text: string): boolean {
  const normalized = normalizeText(text);
  const match = normalized.match(
    /\b(?:nuzhen|nuzhna|nuzhny|nado|ishchu|gde kupit|kupit)\s+([a-z0-9-]+(?:\s+[a-z0-9-]+){0,2})\s+dlya\s+(?:benzogenerator\w*|generator\w*|elektrostanc\w*|vibroplit\w*|vibrotramb\w*|benzorez\w*|shvonarez\w*|rezchik\w*|katk\w*)/,
  );

  if (!match) {
    return false;
  }

  return !includesAny(match[1], FULL_PRODUCT_TERMS);
}

export function looksLikeSparePartsRequest(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) {
    return false;
  }

  if (isGeneratorStarterPreference(normalized)) {
    return false;
  }

  if (hasSparePartKeyword(normalized)) {
    return true;
  }

  if (!mentionsEquipmentFamily(normalized)) {
    return false;
  }

  if (looksLikeGenericPartForEquipment(normalized)) {
    return true;
  }

  const hasEquipmentTarget = /\bdlya\s+(?:benzogenerator\w*|generator\w*|elektrostanc\w*|vibroplit\w*|vibrotramb\w*|benzorez\w*|shvonarez\w*|rezchik\w*|katk\w*)/.test(
    normalized,
  );

  return hasEquipmentTarget && tokenize(normalized).length <= 6 && !includesAny(normalized, PRODUCT_SELECTION_CUES);
}

export function looksLikeSparePartsFollowUp(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) {
    return false;
  }

  if (isGeneratorStarterPreference(normalized)) {
    return false;
  }

  if (looksLikeSparePartsRequest(normalized)) {
    return true;
  }

  if (hasSparePartKeyword(normalized)) {
    return true;
  }

  if (includesAny(normalized, SPARE_PART_BRANDS) && tokenize(normalized).length <= 4) {
    return true;
  }

  return mentionsEquipmentFamily(normalized) && tokenize(normalized).length <= 4;
}
