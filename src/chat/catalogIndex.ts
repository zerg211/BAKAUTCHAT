import type {
  CatalogIndexCategory,
  CatalogItem,
  ChatCategory,
  NormalizedCatalogAttributes,
  RawCatalogItem,
} from "./types.js";
import { includesAny, normalizeText, tokenize, unique } from "./text.js";
import { looksLikeSparePartsRequest } from "./spareParts.js";

export type CatalogStore = {
  items: CatalogItem[];
  byChatCategory: Record<ChatCategory, CatalogItem[]>;
  byCatalogCategory: Record<CatalogIndexCategory, CatalogItem[]>;
  bySubcategory: Record<string, CatalogItem[]>;
  facets: {
    brands: string[];
    fuels: string[];
    categories: CatalogIndexCategory[];
    subcategories: string[];
  };
  meta: {
    sourceFile: string;
    totalItems: number;
    categoryCounts: Record<string, number>;
    subcategoryCounts: Record<string, number>;
  };
};

type TaxonomyRule = {
  roots: string[];
  category: CatalogIndexCategory;
  subcategory: string;
  chatCategory: ChatCategory | null;
  productTypes: string[];
  label: string;
};

type CatalogTaxonomy = {
  category: CatalogIndexCategory;
  subcategory: string;
  chatCategory: ChatCategory | null;
  productTypes: string[];
  categoryRoot: string;
  label: string;
};

const TAXONOMY_RULES: TaxonomyRule[] = [
  {
    roots: [
      "benzinovye_generatory",
      "dizelnye_generatory",
      "invertornye_generatory",
      "gazovye_generatory",
      "svarochnye_generatory",
      "akkumulyatornye_elektrostantsii",
    ],
    category: "generators",
    subcategory: "generator",
    chatCategory: "generator",
    productTypes: ["generator"],
    label: "Генераторы",
  },
  {
    roots: ["bloki_avr", "kozhukhi_dlya_generatora"],
    category: "power_accessories",
    subcategory: "generator_accessories",
    chatCategory: "spare_parts",
    productTypes: ["generator_accessory"],
    label: "Аксессуары для генераторов",
  },
  {
    roots: ["vibroplity", "vibrotrambovki", "katki"],
    category: "compaction",
    subcategory: "compaction_equipment",
    chatCategory: null,
    productTypes: ["compaction_equipment"],
    label: "Оборудование для уплотнения",
  },
  {
    roots: ["rezchiki"],
    category: "cutting",
    subcategory: "cutters",
    chatCategory: "cutter",
    productTypes: ["cutter"],
    label: "Резчики",
  },
  {
    roots: ["almaznye_diski", "almaznye_koronki", "abrazivnye_diski"],
    category: "diamond_tools",
    subcategory: "diamond_tools",
    chatCategory: "diamond",
    productTypes: ["diamond_tool"],
    label: "Алмазный инструмент",
  },
  {
    roots: ["stanki_dlya_rezki_i_gibki_armatury"],
    category: "rebar_equipment",
    subcategory: "rebar_machines",
    chatCategory: "rebar",
    productTypes: ["rebar_machine"],
    label: "Оборудование для арматуры",
  },
  {
    roots: ["raskhodniki", "zapchasti", "komplektuyushchie", "aksessuary"],
    category: "spare_parts",
    subcategory: "spare_parts",
    chatCategory: "spare_parts",
    productTypes: ["spare_part"],
    label: "Запчасти и расходники",
  },
  {
    roots: ["vibratory", "zatirochnye_mashiny"],
    category: "concrete_equipment",
    subcategory: "concrete_equipment",
    chatCategory: "general",
    productTypes: ["concrete_equipment"],
    label: "Оборудование для бетона",
  },
  {
    roots: ["otboynye_molotki_i_kopery"],
    category: "demolition",
    subcategory: "demolition_tools",
    chatCategory: "general",
    productTypes: ["demolition_tool"],
    label: "Демонтажный инструмент",
  },
];

function buildId(item: RawCatalogItem, index: number): string {
  if (item.sku) {
    return item.sku;
  }

  if (item.structuredAttributes.article) {
    return item.structuredAttributes.article;
  }

  try {
    const pathname = new URL(item.url).pathname;
    const slug = pathname.split("/").filter(Boolean).pop();
    if (slug) {
      return slug;
    }
  } catch {
    // noop
  }

  return `catalog-${index}`;
}

function getCategoryRoot(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    return pathname.split("/").filter(Boolean)[1] || "";
  } catch {
    return "";
  }
}

function categoryFromText(text: string): ChatCategory | null {
  if (!text) return null;

  if (looksLikeSparePartsRequest(text)) return "spare_parts";
  if (text.includes("vibroplit")) return "plate";
  if (text.includes("vibrotramb")) return "rammer";
  if (text.includes("rezchik") || text.includes("shvonarez") || text.includes("benzorez")) return "cutter";
  if (text.includes("almaz") || text.includes("koronk") || text.includes("disk")) return "diamond";
  if (text.includes("armatur")) return "rebar";

  if ((text.includes("generator") || text.includes("elektrostanc")) && !text.includes("blok avr") && !text.includes("kozhuh")) {
    return "generator";
  }

  return null;
}

function parseBladeSizeInch(name: string): number | null {
  const match = name.match(/(?:\/|^)(12|14|16)(?:"|$)/);
  if (match) {
    return Number(match[1]);
  }

  const normalized = normalizeText(name);
  const mmMatch = normalized.match(/\b(115|125|180|200|230|300|350|400|450)\s*mm\b/i);
  if (!mmMatch) {
    return null;
  }

  const diameter = Number(mmMatch[1]);
  if (diameter <= 320) return 12;
  if (diameter <= 380) return 14;
  return 16;
}

function parseBladeDiameterMm(name: string): number | null {
  const normalized = normalizeText(name);
  const mmMatch = normalized.match(/\b(115|125|180|200|230|300|350|370|400|450)\s*(?:mm|kh|x)/i);
  return mmMatch ? Number(mmMatch[1]) : null;
}

function parseRebarCapacityMm(name: string): number | null {
  const match = name.match(/\b(?:gw|gq|bx|cx|g)\s*[- ]?(\d{2,3})\b/i);
  return match ? Number(match[1]) : null;
}

function detectColor(searchableText: string): string | null {
  const colors: Array<[string, string]> = [
    ["krasn", "red"],
    ["sini", "blue"],
    ["chern", "black"],
    ["oranzh", "orange"],
    ["zhelt", "yellow"],
    ["zelen", "green"],
    ["bely", "white"],
    ["sery", "gray"],
  ];

  for (const [pattern, value] of colors) {
    if (searchableText.includes(pattern)) {
      return value;
    }
  }

  return null;
}

function detectSizeClass(item: RawCatalogItem): NormalizedCatalogAttributes["sizeClass"] {
  const weight = item.weightKg ?? null;
  const power = item.powerKw ?? null;

  if ((weight !== null && weight <= 35) || (power !== null && power <= 2.5)) {
    return "compact";
  }

  if ((weight !== null && weight >= 120) || (power !== null && power >= 8)) {
    return "heavy";
  }

  if (weight !== null || power !== null) {
    return "mid";
  }

  return null;
}

function detectPriceBand(price: number | null): NormalizedCatalogAttributes["priceBand"] {
  if (price === null) return null;
  if (price < 30_000) return "budget";
  if (price < 120_000) return "mid";
  if (price < 500_000) return "premium";
  return "enterprise";
}

function detectModelTokens(item: RawCatalogItem): string[] {
  const source = [item.name, item.sku, item.url].filter(Boolean).join(" ");
  const modelLikeTokens = tokenize(source).filter((token) => /[a-z]+\d+|\d+[a-z]+/.test(token));
  return unique(modelLikeTokens);
}

function detectProductTypes(searchableText: string, fallbackTypes: string[]): string[] {
  const productTypes = new Set(fallbackTypes);

  if (searchableText.includes("generator")) productTypes.add("generator");
  if (searchableText.includes("vibroplit")) productTypes.add("plate");
  if (searchableText.includes("vibrotramb")) productTypes.add("rammer");
  if (searchableText.includes("benzorez") || searchableText.includes("shvonarez") || searchableText.includes("rezchik")) {
    productTypes.add("cutter");
  }
  if (searchableText.includes("almaz") || searchableText.includes("koronk") || searchableText.includes("disk")) {
    productTypes.add("diamond_tool");
  }
  if (searchableText.includes("armatur")) productTypes.add("rebar_machine");
  if (searchableText.includes("zatirochn")) productTypes.add("power_trowel");
  if (searchableText.includes("vibrator")) productTypes.add("concrete_vibrator");
  if (searchableText.includes("molotok") || searchableText.includes("koper")) productTypes.add("demolition_tool");
  if (searchableText.includes("zapch") || searchableText.includes("raskhod")) productTypes.add("spare_part");

  return [...productTypes];
}

function resolveTaxonomy(item: RawCatalogItem, searchableText: string): CatalogTaxonomy {
  const categoryRoot = getCategoryRoot(item.url);
  const matchedRule = TAXONOMY_RULES.find((rule) => rule.roots.includes(categoryRoot));

  if (matchedRule) {
    let chatCategory = matchedRule.chatCategory;

    if (categoryRoot === "vibroplity") chatCategory = "plate";
    if (categoryRoot === "vibrotrambovki") chatCategory = "rammer";

    return {
      category: matchedRule.category,
      subcategory:
        categoryRoot === "benzinovye_generatory"
          ? "petrol_generators"
          : categoryRoot === "dizelnye_generatory"
            ? "diesel_generators"
            : categoryRoot === "invertornye_generatory"
              ? "inverter_generators"
              : categoryRoot === "gazovye_generatory"
                ? "gas_generators"
                : categoryRoot === "svarochnye_generatory"
                  ? "welding_generators"
                  : categoryRoot === "akkumulyatornye_elektrostantsii"
                    ? "battery_power_stations"
                    : categoryRoot === "vibroplity"
                      ? "plates"
                      : categoryRoot === "vibrotrambovki"
                        ? "rammers"
                        : categoryRoot === "katki"
                          ? "rollers"
                          : categoryRoot === "almaznye_diski"
                            ? "diamond_discs"
                            : categoryRoot === "almaznye_koronki"
                              ? "diamond_crowns"
                              : categoryRoot === "abrazivnye_diski"
                                ? "abrasive_discs"
                                : categoryRoot === "rezchiki"
                                  ? "cutters"
                                  : categoryRoot === "stanki_dlya_rezki_i_gibki_armatury"
                                    ? "rebar_machines"
                                    : categoryRoot === "bloki_avr"
                                      ? "avr_blocks"
                                      : categoryRoot === "kozhukhi_dlya_generatora"
                                        ? "generator_canopies"
                                        : categoryRoot === "raskhodniki"
                                          ? "consumables"
                                          : matchedRule.subcategory,
      chatCategory: chatCategory ?? categoryFromText(searchableText),
      productTypes: matchedRule.productTypes,
      categoryRoot,
      label: matchedRule.label,
    };
  }

  const detectedChatCategory = categoryFromText(searchableText);

  if (detectedChatCategory === "generator") {
    return {
      category: "generators",
      subcategory: "generator",
      chatCategory: "generator",
      productTypes: ["generator"],
      categoryRoot,
      label: "Генераторы",
    };
  }

  if (detectedChatCategory === "diamond") {
    return {
      category: "diamond_tools",
      subcategory: "diamond_tools",
      chatCategory: "diamond",
      productTypes: ["diamond_tool"],
      categoryRoot,
      label: "Алмазный инструмент",
    };
  }

  return {
    category: "other",
    subcategory: categoryRoot || "other",
    chatCategory: detectedChatCategory,
    productTypes: ["catalog_item"],
    categoryRoot,
    label: "Прочий ассортимент",
  };
}

function buildNormalizedAttributes(
  item: RawCatalogItem,
  taxonomy: CatalogTaxonomy,
  searchableText: string,
  bladeSizeInch: number | null,
  rebarCapacityMm: number | null,
): NormalizedCatalogAttributes {
  const modelTokens = detectModelTokens(item);

  return {
    categoryRoot: taxonomy.categoryRoot,
    categoryLabel: taxonomy.label,
    subcategorySlug: taxonomy.subcategory,
    subcategoryLabel: item.categoryNormalized || taxonomy.label,
    productTypes: detectProductTypes(searchableText, taxonomy.productTypes),
    keywords: unique(tokenize(searchableText).slice(0, 48)),
    modelTokens,
    useHints: item.useHints,
    powerKw: item.powerKw,
    weightKg: item.weightKg,
    fuel: item.fuel,
    inverter: item.inverter,
    avr: item.avr,
    portable: item.portable,
    reversible: item.reversible,
    inContainer: item.inContainer,
    inCanopy: item.inCanopy,
    phases: item.phases,
    bladeSizeInch,
    bladeDiameterMm: parseBladeDiameterMm(item.name),
    rebarCapacityMm,
    color: detectColor(searchableText),
    sizeClass: detectSizeClass(item),
    priceBand: detectPriceBand(item.priceValue),
  };
}

export function buildCatalogIndexItems(rawItems: RawCatalogItem[]): CatalogItem[] {
  return rawItems.map((item, index) => {
    const searchableText = normalizeText(
      [
        item.name,
        item.sku,
        item.structuredAttributes.article,
        item.brand,
        item.categoryRaw,
        item.categoryNormalized,
        item.breadcrumbs.join(" "),
        item.shortDescription,
        item.rawSpecsBlock,
        item.availability,
        item.structuredAttributes.application,
        item.structuredAttributes.partType,
        item.structuredAttributes.compatibleModels.join(" "),
        item.useHints.join(" "),
        item.url,
      ]
        .filter(Boolean)
        .join(" "),
    );
    const bladeSizeInch = parseBladeSizeInch(item.name);
    const rebarCapacityMm = parseRebarCapacityMm(item.name);
    const taxonomy = resolveTaxonomy(item, searchableText);
    const normalizedAttributes = buildNormalizedAttributes(item, taxonomy, searchableText, bladeSizeInch, rebarCapacityMm);
    const searchableTokens = unique([...tokenize(searchableText), ...normalizedAttributes.modelTokens]);

    return {
      ...item,
      id: buildId(item, index),
      category: taxonomy.category,
      subcategory: taxonomy.subcategory,
      price: item.priceValue,
      chatCategory: taxonomy.chatCategory,
      searchableText,
      searchableTokens,
      bladeSizeInch,
      rebarCapacityMm,
      isHandheldCutter: searchableText.includes("benzorez") || searchableText.includes("ruchn"),
      isFloorCutter: searchableText.includes("shvonarez") || searchableText.includes("telezh"),
      isStraightPlate: searchableText.includes("pryamohod") || (searchableText.includes("vibroplit") && !item.reversible),
      normalizedAttributes,
    };
  });
}

function pushToRecordArray<T>(record: Record<string, T[]>, key: string, value: T): void {
  if (!record[key]) {
    record[key] = [];
  }

  record[key]!.push(value);
}

export function buildCatalogStore(items: CatalogItem[], sourceFile: string): CatalogStore {
  const byChatCategory: Record<ChatCategory, CatalogItem[]> = {
    generator: [],
    plate: [],
    rammer: [],
    cutter: [],
    diamond: [],
    rebar: [],
    spare_parts: [],
    general: [],
  };
  const byCatalogCategory: Record<CatalogIndexCategory, CatalogItem[]> = {
    generators: [],
    compaction: [],
    cutting: [],
    diamond_tools: [],
    rebar_equipment: [],
    spare_parts: [],
    power_accessories: [],
    concrete_equipment: [],
    demolition: [],
    other: [],
  };
  const bySubcategory: Record<string, CatalogItem[]> = {};
  const brands = new Set<string>();
  const fuels = new Set<string>();
  const categoryCounts: Record<string, number> = {};
  const subcategoryCounts: Record<string, number> = {};

  for (const item of items) {
    byCatalogCategory[item.category].push(item);
    pushToRecordArray(bySubcategory, item.subcategory, item);

    if (item.chatCategory) {
      byChatCategory[item.chatCategory].push(item);
    } else {
      byChatCategory.general.push(item);
    }

    if (item.brand) brands.add(item.brand);
    if (item.fuel) fuels.add(item.fuel);

    categoryCounts[item.category] = (categoryCounts[item.category] || 0) + 1;
    subcategoryCounts[item.subcategory] = (subcategoryCounts[item.subcategory] || 0) + 1;
  }

  return {
    items,
    byChatCategory,
    byCatalogCategory,
    bySubcategory,
    facets: {
      brands: [...brands].sort((a, b) => a.localeCompare(b, "ru")),
      fuels: [...fuels].sort((a, b) => a.localeCompare(b, "ru")),
      categories: Object.keys(byCatalogCategory) as CatalogIndexCategory[],
      subcategories: Object.keys(bySubcategory).sort((a, b) => a.localeCompare(b, "ru")),
    },
    meta: {
      sourceFile,
      totalItems: items.length,
      categoryCounts,
      subcategoryCounts,
    },
  };
}
