import type {
  ApplianceItem,
  CategoryConversationState,
  ChatCategory,
  ChatIntent,
  MessageAnalysis,
  SearchCriteria,
  SessionData,
} from "./types.js";
import { detectGeneratorUsbNeed, estimateGeneratorLoad, estimateGeneratorLoadFromAppliances } from "./appliances.js";
import {
  extractBudget,
  extractDepthMm,
  extractDiameterMm,
  extractPower,
  extractWeightKg,
  includesAny,
  normalizeText,
  tokenize,
  unique,
} from "./text.js";
import { hasSparePartKeyword, looksLikeSparePartsFollowUp, looksLikeSparePartsRequest } from "./spareParts.js";
import type { CatalogStore } from "./catalog.js";
import { detectTopicScope } from "./domain.js";

type CategoryHint = {
  category: ChatCategory;
  keywords: string[];
};

const CATEGORY_HINTS: CategoryHint[] = [
  {
    category: "generator",
    keywords: [
      "generator",
      "elektrostanc",
      "rezervnoe pitanie",
      "invertorn",
      "dizeln generator",
      "benzinov generator",
      "gazov generator",
      "kozhuh",
      "konteyner",
      "avr",
      "elektrostarter",
      "elektrostart",
      "avtozapusk",
    ],
  },
  {
    category: "plate",
    keywords: ["vibroplit", "uplotn", "bruschatk", "trotuarnaya plitka", "shcheben", "pesok"],
  },
  {
    category: "rammer",
    keywords: ["vibrotramb", "trambovk", "rammer", "transhe", "stolb"],
  },
  {
    category: "cutter",
    keywords: ["rezchik", "benzorez", "shvonarez", "rez po betonu", "rezka betona"],
  },
  {
    category: "diamond",
    keywords: ["almaz", "koronk", "disk"],
  },
  {
    category: "rebar",
    keywords: ["armatur", "gibk", "rezk armatur", "stanok dlya armatury"],
  },
  {
    category: "spare_parts",
    keywords: [
      "zapchast",
      "raskhodnik",
      "artikul",
      "komplektuyush",
      "sovmestim",
      "detal",
      "kryshka baka",
      "koles",
      "gofr",
      "dvigatel",
      "starter",
      "filtr",
    ],
  },
];

const BRAND_HINTS = [
  "husqvarna",
  "wacker neuson",
  "ammann",
  "tss",
  "fubag",
  "energo",
  "champion",
  "daewoo",
  "a ipower",
  "aipower",
  "kubota",
  "koop",
  "masterpac",
  "redverg",
  "zongshen",
  "vepr",
  "grost",
  "stem techno",
  "bomag",
  "cimar",
];

function createEmptyCriteria(): SearchCriteria {
  return {
    brands: [],
    fuels: [],
    applications: [],
    materials: [],
    surfaces: [],
    mentionedModels: [],
    partNumbers: [],
    equipmentModels: [],
    partDescriptionHints: [],
    applianceSummary: [],
    applianceItems: [],
    applianceKnowledgeNotes: [],
    budgetMin: null,
    budgetMax: null,
    targetPowerKw: null,
    minPowerKw: null,
    maxPowerKw: null,
    estimatedRunningKw: null,
    estimatedPeakKw: null,
    recommendedPowerKw: null,
    targetWeightKg: null,
    minWeightKg: null,
    maxWeightKg: null,
    targetDepthMm: null,
    targetDiameterMm: null,
    phases: null,
    voltage: null,
    voltageConfirmed: null,
    pumpDetailsConfirmed: null,
    needsQuiet: null,
    needsPortable: null,
    needsReserve: null,
    simultaneousLoadConfirmed: null,
    needsAutostart: null,
    needsUsbOutput: null,
    needsInverter: null,
    needsAvr: null,
    wantsCanopy: null,
    wantsContainer: null,
    needsReversible: null,
    wantsStraightPlate: null,
    wantsHandheld: null,
    wantsFloorSaw: null,
    preferBudget: null,
    preferPremium: null,
    compatibilityRequested: null,
    productMode: null,
  };
}

function mergeArray(current: string[] | undefined, patch: string[] | undefined): string[] {
  return unique([...(current || []), ...(patch || [])]);
}

function mergeApplianceItems(
  current: ApplianceItem[] | undefined,
  patch: ApplianceItem[] | undefined,
): ApplianceItem[] {
  const next = new Map<string, ApplianceItem>();

  for (const item of current || []) {
    const key = item.deviceType === "pump" ? "device:pump" : item.id;
    next.set(key, item);
  }

  for (const item of patch || []) {
    const key = item.deviceType === "pump" ? "device:pump" : item.id;
    const existing = next.get(key);

    if (!existing) {
      next.set(key, item);
      continue;
    }

    const existingSpecificity =
      (existing.assumed ? 0 : 1) + (existing.source === "llm" ? 1 : existing.source === "knowledge_store" ? 2 : existing.source === "live_web" ? 3 : 0);
    const incomingSpecificity =
      (item.assumed ? 0 : 1) + (item.source === "llm" ? 1 : item.source === "knowledge_store" ? 2 : item.source === "live_web" ? 3 : 0);

    next.set(key, incomingSpecificity >= existingSpecificity ? item : existing);
  }

  return [...next.values()];
}

export function mergeCriteria(base: SearchCriteria, patch: Partial<SearchCriteria>): SearchCriteria {
  const hasOwnField = <Key extends keyof SearchCriteria>(field: Key): boolean =>
    Object.prototype.hasOwnProperty.call(patch, field);

  return {
    ...base,
    ...patch,
    brands: mergeArray(base.brands, patch.brands),
    fuels: mergeArray(base.fuels, patch.fuels),
    applications: mergeArray(base.applications, patch.applications),
    materials: mergeArray(base.materials, patch.materials),
    surfaces: mergeArray(base.surfaces, patch.surfaces),
    mentionedModels: mergeArray(base.mentionedModels, patch.mentionedModels),
    partNumbers: mergeArray(base.partNumbers, patch.partNumbers),
    equipmentModels: mergeArray(base.equipmentModels, patch.equipmentModels),
    partDescriptionHints: mergeArray(base.partDescriptionHints, patch.partDescriptionHints),
    applianceSummary: mergeArray(base.applianceSummary, patch.applianceSummary),
    applianceItems: mergeApplianceItems(base.applianceItems, patch.applianceItems),
    applianceKnowledgeNotes: mergeArray(base.applianceKnowledgeNotes, patch.applianceKnowledgeNotes),
    budgetMin: hasOwnField("budgetMin") ? (patch.budgetMin ?? null) : base.budgetMin,
    budgetMax: hasOwnField("budgetMax") ? (patch.budgetMax ?? null) : base.budgetMax,
    targetPowerKw: patch.targetPowerKw ?? base.targetPowerKw,
    minPowerKw: patch.minPowerKw ?? base.minPowerKw,
    maxPowerKw: patch.maxPowerKw ?? base.maxPowerKw,
    estimatedRunningKw: patch.estimatedRunningKw ?? base.estimatedRunningKw,
    estimatedPeakKw: patch.estimatedPeakKw ?? base.estimatedPeakKw,
    recommendedPowerKw: patch.recommendedPowerKw ?? base.recommendedPowerKw,
    targetWeightKg: patch.targetWeightKg ?? base.targetWeightKg,
    minWeightKg: patch.minWeightKg ?? base.minWeightKg,
    maxWeightKg: patch.maxWeightKg ?? base.maxWeightKg,
    targetDepthMm: patch.targetDepthMm ?? base.targetDepthMm,
    targetDiameterMm: patch.targetDiameterMm ?? base.targetDiameterMm,
    phases: patch.phases ?? base.phases,
    voltage: patch.voltage ?? base.voltage,
    voltageConfirmed: patch.voltageConfirmed ?? base.voltageConfirmed,
    pumpDetailsConfirmed: patch.pumpDetailsConfirmed ?? base.pumpDetailsConfirmed,
    needsQuiet: patch.needsQuiet ?? base.needsQuiet,
    needsPortable: patch.needsPortable ?? base.needsPortable,
    needsReserve: patch.needsReserve ?? base.needsReserve,
    simultaneousLoadConfirmed: patch.simultaneousLoadConfirmed ?? base.simultaneousLoadConfirmed,
    needsAutostart: patch.needsAutostart ?? base.needsAutostart,
    needsUsbOutput: patch.needsUsbOutput ?? base.needsUsbOutput,
    needsInverter: patch.needsInverter ?? base.needsInverter,
    needsAvr: patch.needsAvr ?? base.needsAvr,
    wantsCanopy: patch.wantsCanopy ?? base.wantsCanopy,
    wantsContainer: patch.wantsContainer ?? base.wantsContainer,
    needsReversible: patch.needsReversible ?? base.needsReversible,
    wantsStraightPlate: patch.wantsStraightPlate ?? base.wantsStraightPlate,
    wantsHandheld: patch.wantsHandheld ?? base.wantsHandheld,
    wantsFloorSaw: patch.wantsFloorSaw ?? base.wantsFloorSaw,
    preferBudget: patch.preferBudget ?? base.preferBudget,
    preferPremium: patch.preferPremium ?? base.preferPremium,
    compatibilityRequested: patch.compatibilityRequested ?? base.compatibilityRequested,
    productMode: patch.productMode ?? base.productMode,
  };
}

export function refreshGeneratorAggregateCriteria(criteria: SearchCriteria): SearchCriteria {
  if (!criteria.applianceItems.length) {
    return criteria;
  }

  const loadEstimate = estimateGeneratorLoadFromAppliances(criteria.applianceItems, {
    needsUsbOutput: criteria.needsUsbOutput === true,
    householdScenario: true,
    staggeredHeavyLoads: criteria.simultaneousLoadConfirmed === false,
  });

  if (!loadEstimate) {
    return criteria;
  }

  return {
    ...criteria,
    applianceItems: loadEstimate.appliances,
    applianceSummary: loadEstimate.summary,
    estimatedRunningKw: Number((loadEstimate.totalRunningWatts / 1000).toFixed(2)),
    estimatedPeakKw: Number((loadEstimate.totalPeakWatts / 1000).toFixed(2)),
    recommendedPowerKw: loadEstimate.recommendedComfortKw,
    targetPowerKw: loadEstimate.recommendedComfortKw,
    minPowerKw: loadEstimate.recommendedMinKw,
    maxPowerKw: Number(
      (
        loadEstimate.recommendedComfortKw <= 3.5
          ? loadEstimate.recommendedComfortKw + 1.2
          : loadEstimate.recommendedComfortKw + 2
      ).toFixed(1),
    ),
  };
}

export function createCategoryState(): CategoryConversationState {
  return {
    criteria: createEmptyCriteria(),
    askedFieldKeys: [],
    pendingQuestionKey: null,
    pendingQuestionText: null,
    pendingQuestionFacts: [],
    lastRecommendedIds: [],
    selectedItemId: null,
    leadName: null,
    leadPhone: null,
    candidatePool: [],
    currentShortlist: [],
    shortlistStrategy: null,
    lastRankingCriterion: null,
  };
}

function detectIntent(text: string): ChatIntent {
  if (!text) return "unknown";
  const tokens = new Set(tokenize(text));
  const hasGreeting = includesAny(text, ["zdravstvuyte", "dobryy den", "dobryy vecher", "privet"]);
  const hasPurchaseNeed = includesAny(text, [
    "nuzhen",
    "nuzhna",
    "nuzhny",
    "nado",
    "pomog",
    "pomozh",
    "podber",
    "generator",
    "vibroplit",
    "vibrotramb",
    "benzorez",
    "shvonarez",
      "armatur",
      "disk",
      "zapchast",
      "artikul",
      "raskhodnik",
      "nasos",
    "holodilnik",
    "kotel",
    "dlya dachi",
    "dlya doma",
    "garazh",
    "rezerv",
  ]);

  if (hasGreeting && !hasPurchaseNeed) return "greeting";
  if (includesAny(text, ["spasibo", "blagodaryu"])) return "thanks";

  if (includesAny(text, ["o kompanii", "kto vy", "chem zanimaetes", "kakie brendy", "chto prodaete"])) {
    return "company_info";
  }

  if (
    includesAny(text, [
      "schet",
      "zakazat",
      "oformit",
      "svyazat s menedzherom",
      "perezvon",
      "gotov kupit",
      "hochu zakazat",
      "beru",
      "mne podhodit",
      "menya ustraivaet",
      "vse ustraivaet",
      "mozhno oformlyat",
      "oformlyaem",
    ]) ||
    (text.includes("ya gotov") && includesAny(text, ["kupit", "zakazat", "oform"]))
  ) {
    return "contact_request";
  }

  if (includesAny(text, ["nalichie", "v nalichii", "srok postavki", "kogda privezete", "dostavka"])) {
    return "availability";
  }

  if (
    includesAny(text, [
      "otlichaetsya",
      "v chem raznica",
      "raznica mezhdu",
      "kak vybrat",
      "kakoy luchshe",
      "kakaya luchshe",
      "kakoe luchshe",
      "kakie luchshe",
      "podoydet li",
      "podhodit",
      "sovmestim",
      "mozhno li",
      "zachem",
      "pochemu",
      "obyazatelno nuzhen invert",
      "tolko invert",
      "avr reshaet",
      "chem opasny puskovye",
      "chto vazhnee nominal",
      "benzinovyy ili dizel",
      "smysl pereplachivat za dizel",
      "stoit li pereplachivat za dizel",
      "imeet li smysl dizel",
      "raskhod topliv",
      "raskhod benzin",
      "raskhod dizel",
      "skolko zhret",
      "zhret benzin",
      "zapas hoda",
      "na skolko chasov",
      "skolko chasov prorabot",
      "bez dozapravki",
      "avtonomnost",
      "hvatit na",
      "hvatit dlya",
      "hvatat dlya",
      "hvatat na",
      "ulozhitsya v",
      "remont",
      "otremontirovat",
      "servisn",
      "garantiy",
      "gde otremontirovat",
      "chto budet esli slomae",
      "slomaetsya",
      "polomk",
      "rassrochk",
      "kredit",
      "v rassrochku",
      "v kredit",
      "rassrochka est",
      "kredit est",
      "mozhno v rassrochk",
      "mozhno v kredit",
    ])
  ) {
    return "consultation";
  }

  if (includesAny(text, [
    "cena", "skolko stoit", "stoimost", "po chem", "pochem", "byudzhet",
    "ne potyan", "ne natayanyu", "ne natanut", "ne ulozhus", "stesnen v sredstvah",
    "maksimum byudzhet", "maksimum cena", "bolshe ne potyan", "deneg net bolshe",
  ])) {
    return "pricing";
  }

  if (
    includesAny(text, ["sravni", "chto luchshe", "v chem raznica", "chem otlicha"]) ||
    (text.includes(" ili ") && includesAny(text, ["kakoy", "kakaya", "kakie", "luchshe", "sravni", "raznica"]))
  ) {
    return "comparison";
  }

  if (includesAny(text, ["podeshevle", "pokazhi", "drugie", "varianty", "a esli"]) || tokens.has("eshche")) {
    return "refine_search";
  }

  return "product_search";
}

function detectIntentFromRawMessage(message: string): ChatIntent | null {
  const lowered = (message || "").toLowerCase();

  if (
    lowered.includes("почему") ||
    lowered.includes("зачем") ||
    lowered.includes("в чем разница") ||
    lowered.includes("чем отличается")
  ) {
    return "consultation";
  }

  if (
    lowered.includes("сколько стоит") ||
    lowered.includes("цена") ||
    lowered.includes("стоимость") ||
    lowered.includes("бюджет")
  ) {
    return "pricing";
  }

  if (
    lowered.includes("готов купить") ||
    lowered.includes("я готов") ||
    lowered.includes("хочу заказать") ||
    lowered.includes("мне подходит") ||
    lowered.includes("меня устраивает") ||
    lowered.includes("беру") ||
    lowered.includes("можно оформлять") ||
    lowered.includes("оформляем")
  ) {
    return "contact_request";
  }

  return null;
}

function detectBrands(text: string): string[] {
  return BRAND_HINTS.filter((brand) => text.includes(brand));
}

function detectApplications(text: string): string[] {
  const applications: string[] = [];

  if (includesAny(text, ["dom", "dach", "kottedzh"])) applications.push("dom");
  if (includesAny(text, ["garazh", "garage"])) applications.push("garazh");
  if (includesAny(text, ["rezerv", "otklyuch", "avariyn"])) applications.push("rezerv");
  if (includesAny(text, ["stroyk", "obekt", "stroit"])) applications.push("stroyka");
  if (includesAny(text, ["vyezd", "s soboy", "mobil"])) applications.push("vyezd");
  if (includesAny(text, ["magazin", "torgov", "sklad", "lavka", "ofis"])) applications.push("magazin");
  if (includesAny(text, ["bruschatk", "trotuarn", "plitk"])) applications.push("bruschatka");
  if (includesAny(text, ["shcheben", "pesok", "grunt"])) applications.push("uplotnenie grunta");
  if (includesAny(text, ["transhe", "uzkiy"])) applications.push("transheya");
  if (includesAny(text, ["beton", "asfalt", "kirpich", "kamen"])) applications.push("rezka materialov");
  if (text.includes("armatur")) applications.push("armatura");
  if (text.includes("svark")) applications.push("svarka");

  return applications;
}

function detectMaterials(text: string): string[] {
  const materials: string[] = [];

  if (text.includes("beton")) materials.push("beton");
  if (text.includes("zhelezobeton")) materials.push("zhelezobeton");
  if (text.includes("asfalt")) materials.push("asfalt");
  if (text.includes("kamen")) materials.push("kamen");
  if (text.includes("kirpich")) materials.push("kirpich");
  if (text.includes("armatur")) materials.push("armatura");

  return materials;
}

function detectSurfaces(text: string): string[] {
  const surfaces: string[] = [];

  if (includesAny(text, ["bruschatk", "trotuarn", "plitk"])) surfaces.push("bruschatka");
  if (text.includes("pesok")) surfaces.push("pesok");
  if (text.includes("shcheben")) surfaces.push("shcheben");
  if (text.includes("grunt")) surfaces.push("grunt");
  if (text.includes("asfalt")) surfaces.push("asfalt");

  return surfaces;
}

function detectPartNumbers(text: string): string[] {
  const tokens = tokenize(text);
  const partNumbers = new Set<string>();

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1] || "";

    if (/^\d{7,12}$/.test(token)) {
      partNumbers.add(token);
    }

    if (/^\d{6,10}$/.test(token) && /^\d{1,4}$/.test(next)) {
      partNumbers.add(`${token}-${next}`);
      partNumbers.add(`${token}${next}`);
    }
  }

  return [...partNumbers];
}

function detectEquipmentModelHints(text: string, brands: string[]): string[] {
  const tokens = tokenize(text);
  const modelTokens = tokens.filter((token) => /[a-z]{2,}\d+[a-z0-9-]*/.test(token));
  const hints = new Set<string>(modelTokens);

  for (const brand of brands) {
    for (const model of modelTokens) {
      hints.add(`${brand} ${model}`);
    }
  }

  return [...hints].slice(0, 8);
}

function detectSparePartDescriptionHints(text: string): string[] {
  const hints: string[] = [];
  const starterAsFeature = includesAny(text, ["elektrostarter", "elektrostart", "ruchnoy zapusk", "ruchnoy start"]);
  const patterns: Array<[string, string]> = [
    ["kryshk", "kryshka"],
    ["bak", "bak"],
    ["vody", "dlya vody"],
    ["gofr", "gofra"],
    ["filtr", "filtr"],
    ["remen", "remen"],
    ["proklad", "prokladka"],
    ["karbyurat", "karbyurator"],
    ["dvigatel", "dvigatel"],
    ["starter", "starter"],
    ["shlang", "shlang"],
    ["korpus", "korpus"],
  ];

  for (const [needle, label] of patterns) {
    if (text.includes(needle)) {
      if (label === "starter" && starterAsFeature) {
        continue;
      }

      hints.push(label);
    }
  }

  if (text.includes("kryshk") && text.includes("bak")) {
    hints.push("kryshka baka");
  }

  if (text.includes("kryshk") && text.includes("vody")) {
    hints.push("kryshka baka dlya vody");
  }

  return unique(hints);
}

function detectCategoryFromKeywords(text: string): { category: ChatCategory; score: number } {
  let best: { category: ChatCategory; score: number } = { category: "general", score: 0 };

  for (const hint of CATEGORY_HINTS) {
    const score = hint.keywords.reduce(
      (sum, keyword) => (text.includes(keyword) ? sum + keyword.split(" ").length : sum),
      0,
    );

    if (score > best.score) {
      best = { category: hint.category, score };
    }
  }

  return best;
}

function detectExplicitCategoryCue(text: string): ChatCategory | null {
  if (looksLikeSparePartsRequest(text)) return "spare_parts";
  if (includesAny(text, ["generator", "elektrostanc"])) return "generator";
  if (text.includes("vibroplit")) return "plate";
  if (text.includes("vibrotramb")) return "rammer";
  if (includesAny(text, ["benzorez", "shvonarez", "rezchik"])) return "cutter";
  if (includesAny(text, ["almaz", "koronk", "disk"])) return "diamond";
  if (text.includes("armatur")) return "rebar";
  return null;
}

function detectCategoryFromCatalog(text: string, store: CatalogStore): { category: ChatCategory; score: number } {
  const tokens = tokenize(text).filter((token) => token.length >= 3);
  if (!tokens.length) return { category: "general", score: 0 };

  const scores = new Map<ChatCategory, number>();

  for (const item of store.items) {
    if (!item.chatCategory || item.chatCategory === "general") continue;

    let overlap = 0;
    const itemTokens = item.searchableTokens;

    for (const token of tokens) {
      const matched = itemTokens.some(
        (itemToken) =>
          itemToken === token ||
          (token.length >= 5 && itemToken.startsWith(token)) ||
          (itemToken.length >= 6 && token.startsWith(itemToken)),
      );

      if (matched) {
        overlap += token.length >= 6 ? 3 : token.length >= 4 ? 2 : 1;
      }
    }

    if (overlap > 0) {
      scores.set(item.chatCategory, Math.max(scores.get(item.chatCategory) || 0, overlap));
    }
  }

  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (!sorted.length) return { category: "general", score: 0 };
  return { category: sorted[0][0], score: sorted[0][1] };
}

function isShortFollowUp(text: string): boolean {
  if (!text) return false;
  const compact = text.trim();
  return compact.length <= 20 || includesAny(compact, ["da", "net", "podeshevle", "pokazhi", "eshche"]);
}

function isContextualFollowUp(text: string): boolean {
  if (!text) return false;

  const tokens = tokenize(text);
  const startsLikeFollowUp = /^(a\s+|nu\s+|togda\s+|i\s+)/.test(text);
  const hasQuestionCue = includesAny(text, [
    "skolko",
    "kak",
    "kakoy",
    "kakaya",
    "kakie",
    "pochemu",
    "zachem",
    "podoydet",
    "potrebl",
  ]);

  return tokens.length <= 7 && (startsLikeFollowUp || hasQuestionCue);
}

function shouldUseStickyCategory(
  text: string,
  intent: ChatIntent,
  explicitCategory: ChatCategory | null,
  detectedCategory: ChatCategory,
  session: SessionData,
): boolean {
  if (
    session.stickyCategory === "spare_parts" &&
    detectedCategory !== "spare_parts" &&
    looksLikeSparePartsFollowUp(text)
  ) {
    return true;
  }

  if (explicitCategory || session.stickyCategory === "general" || detectedCategory === session.stickyCategory) {
    return false;
  }

  const followUpIntent =
    intent === "refine_search" ||
    intent === "consultation" ||
    intent === "comparison" ||
    intent === "pricing" ||
    intent === "availability" ||
    intent === "contact_request";

  if (
    session.stickyCategory === "generator" &&
    detectedCategory !== "generator" &&
    !includesAny(text, ["vibroplit", "vibrotramb", "benzorez", "shvonarez", "almaz", "koronk", "armatur"])
  ) {
    const generatorFollowUpCue = includesAny(text, [
      "dom",
      "dach",
      "rezerv",
      "nasos",
      "holodilnik",
      "morozil",
      "kotel",
      "svet",
      "shum",
      "sosedi",
      "ruchn",
      "elektrostarter",
      "elektrostart",
      "avtozapusk",
      "invert",
      "avr",
      "kvt",
      "kw",
      "slab",
      "vprityk",
      "zapas",
      "nadezh",
      "podeshevle",
      "deshevle",
      "byudzhet",
      "ssylk",
      "oformlen",
      "schet",
      "sleduyushchiy shag",
      "raskhod",
      "topliv",
      "ves",
      "massa",
      "gabar",
      "razmer",
      "rassrochk",
      "kredit",
      "remont",
      "servis",
      "garantiy",
      "zavodit",
      "bak",
      "chas",
    ]);

    if (generatorFollowUpCue) {
      return true;
    }
  }

  return isShortFollowUp(text) || isContextualFollowUp(text) || followUpIntent;
}

function detectMentionedModels(text: string, store: CatalogStore): string[] {
  const tokens = tokenize(text).filter((token) => token.length >= 3);
  if (!tokens.length) return [];

  const hits: string[] = [];
  for (const item of store.items) {
    const overlap = tokens.filter((token) => item.searchableText.includes(token)).length;
    if (overlap >= 2) {
      hits.push(item.name);
    }
  }

  return unique(hits).slice(0, 5);
}

function detectFuelPreferences(text: string, category: ChatCategory): string[] {
  const fuels: string[] = [];

  if (category === "generator") {
    const wantsDiesel = includesAny(text, ["dizel generator", "generator dizel", "nuzhen dizel", "imenno dizel", "dizelnyy generator"]);
    const wantsBenzin = includesAny(text, ["benzin generator", "generator benzin", "nuzhen benzin", "imenno benzin", "benzinovyy generator"]);
    const wantsGas =
      includesAny(text, ["gazov generator", "generator na gaz", "nuzhen gazov", "imenno gazov", "gazovyy generator"]) &&
      !includesAny(text, ["gazovyy kotel", "gaz kotel"]);

    if (wantsDiesel || (text.includes("dizel") && !includesAny(text, ["benzorez", "dizelnoe toplivo dlya"])) ) fuels.push("dizel");
    if (wantsBenzin || text.includes("benzin")) fuels.push("benzin");
    if (wantsGas) fuels.push("gaz");
  } else {
    if (text.includes("dizel")) fuels.push("dizel");
    if (text.includes("benzin")) fuels.push("benzin");
    if (text.includes("gaz")) fuels.push("gaz");
  }

  if (text.includes("akkumulyator")) fuels.push("akkumulyator");
  if (category !== "generator" && text.includes("elektr")) fuels.push("elektro");

  return unique(fuels);
}

function detectSimultaneousLoadConfirmed(text: string): boolean | null {
  const tentative = includesAny(text, ["navern", "mozhet byt", "skoree", "primerno", "vozmozhno", "pokhozh", "poka"]);
  const explicitNonSimultaneous = includesAny(text, [
    "ne odnovremen",
    "po otdelnosti",
    "po otdelno",
    "po ocheredi",
    "otdelno",
    "ne srazu",
    "inogda",
    "redko",
  ]);
  const explicitSimultaneous =
    includesAny(text, [
      "odnovremen", "odnovremenno", "vse vmeste", "vse odnovremenno",
      "vse srazu", "vmeste", "vse rabotaet", "vse vklyuch",
    ]) ||
    (text.includes("srazu") && !includesAny(text, ["ne srazu"]));

  if (tentative && explicitNonSimultaneous) {
    return null;
  }

  if (explicitNonSimultaneous) {
    return false;
  }

  if (tentative && explicitSimultaneous) {
    return null;
  }

  if (explicitSimultaneous) {
    return true;
  }

  return null;
}

function detectAutostartNeed(text: string): boolean | null {
  if (
    includesAny(text, [
      "avtozapusk ne nuzhen",
      "bez avtozapuska",
      "ne nuzhen avtozapusk",
      "ruchnoy zapusk dopustim",
      "ruchnoy start dopustim",
      "ruchnoy zapusk ustraivaet",
      "ruchnoy start ustraivaet",
      "ruchnoy zapusk normalno",
      "ruchnoy start normalno",
    ]) ||
    (includesAny(text, ["ruchnoy zapusk", "ruchnoy start"]) && includesAny(text, ["dopustim", "ustraivaet", "normalno"]))
  ) {
    return false;
  }

  if (!includesAny(text, ["avtozapusk", "abp", "ats", "rezervnyy vvod", "avtomaticheskiy zapusk"])) {
    return null;
  }

  if (includesAny(text, ["ne nuzhen avtozapusk", "bez avtozapuska", "avtozapusk ne nuzhen"])) {
    return false;
  }

  return true;
}

function detectPumpDetailsConfirmed(text: string, category: ChatCategory): boolean | null {
  if (category !== "generator") {
    return null;
  }

  if (
    includesAny(text, [
      "ne znayu",
      "ne pomnyu",
      "bez modeli",
      "model ne znayu",
      "moshchnost ne znayu",
      "tochno ne znayu",
    ])
  ) {
    return false;
  }

  const hasPumpType =
    includesAny(text, ["skvazhin", "pogruzh", "drenazh", "cirkulyacion", "cirkulyatsion"]);
  const hasPumpPower =
    /nasos.{0,12}\d+(?:[.,]\d+)?\s*(?:kvt|kw|vt|w)/.test(text) ||
    /\d+(?:[.,]\d+)?\s*(?:kvt|kw|vt|w).{0,12}nasos/.test(text) ||
    /\b\d+(?:[.,]\d+)?\s*(?:kvt|kw|vt|w)\b/.test(text);
  const hasModelLikeTokenNearPump =
    /nasos.{0,24}(?:[a-z]+\d+|\d+[a-z]+)/.test(text) ||
    /(?:[a-z]+\d+|\d+[a-z]+).{0,24}nasos/.test(text);

  if (hasPumpType || hasPumpPower || hasModelLikeTokenNearPump) {
    return true;
  }

  return null;
}

function detectExplicitInverterNeed(text: string): boolean | null {
  if (!includesAny(text, ["invertor", "invertorn", "inverter"])) {
    return null;
  }

  const isMythQuestion =
    text.includes("?") ||
    includesAny(text, [
      "pravda ili net",
      "eto pravda",
      "v chem smysl",
      "stoit li",
      "chital",
      "mne skazali",
      "govoryat",
      "ili net",
      "zachem",
      "pochemu",
    ]);

  if (
    includesAny(text, [
      "ne invertorn",
      "bez invertora",
      "invertor ne nuzhen",
      "invertornyy ne hochu",
      "tolko ne invertorn",
    ])
  ) {
    return false;
  }

  if (
    isMythQuestion &&
    includesAny(text, [
      "tolko invertorn",
      "nuzhen invertorn",
      "obyazatelno invertorn",
      "tolko inverter",
      "nuzhen inverter",
      "obyazatelen inverter",
    ])
  ) {
    return null;
  }

  if (
    includesAny(text, [
      "tolko invertorn",
      "nuzhen invertorn",
      "obyazatelno invertorn",
      "tolko inverter",
      "nuzhen inverter",
      "obyazatelen inverter",
    ])
  ) {
    return true;
  }

  return null;
}

function detectExplicitAvrNeed(text: string): boolean | null {
  if (!text.includes("avr")) {
    return null;
  }

  const isMythQuestion =
    text.includes("?") ||
    includesAny(text, ["pravda ili net", "eto pravda", "chital", "govoryat", "mne skazali", "reshaet vse", "garanti"]);

  if (includesAny(text, ["bez avr", "avr ne nuzhen"])) {
    return false;
  }

  if (isMythQuestion && includesAny(text, ["nuzhen avr", "s avr", "obyazatelno avr"])) {
    return null;
  }

  if (includesAny(text, ["nuzhen avr", "s avr", "obyazatelno avr"])) {
    return true;
  }

  return null;
}

function detectCompatibilityRequested(text: string, category: ChatCategory): boolean | null {
  if (
    category !== "spare_parts" &&
    !includesAny(text, ["sovmestim", "podhodit", "dlya kakih model", "dlya kakogo oborudovaniya"])
  ) {
    return null;
  }

  if (
    includesAny(text, [
      "sovmestim",
      "podhodit",
      "dlya kakih model",
      "dlya kakogo oborudovaniya",
      "dlya moey tehniki",
      "s moey tehnikoy",
    ])
  ) {
    return true;
  }

  return null;
}

function detectPreferenceSignals(
  text: string,
  category: ChatCategory,
  applications: string[],
): Pick<SearchCriteria, "preferBudget" | "preferPremium" | "needsQuiet"> {
  const reserveLike = category === "generator" && applications.includes("rezerv");

  const preferBudget = includesAny(text, [
    "podeshevle",
    "deshevle",
    "maksimalno podeshevle",
    "byudzhetnee",
    "byudzhetn",
    "vazhnee deshevle",
    "glavnoe deshevle",
  ])
    ? true
    : null;

  const needsQuiet = includesAny(text, [
    "potishe",
    "ne shum",
    "tih",
    "kompaktnee",
    "shum vazhen",
    "shumnyy ne hochu",
    "sosedi",
  ])
    ? true
    : null;

  const preferPremium = includesAny(text, [
    "poluchshe",
    "moshchnee",
    "professional",
    "nadezhnee",
    "spokoynyy zapas",
    "uverennyy zapusk",
    "pod rezerv",
    "vazhnee pod rezerv",
    "udobnee pod rezerv",
    "gotov podnyatsya po byudzhetu",
    "gotov podnyat byudzhet",
    "gotov doplatit",
    "gotov dobavit po byudzhetu",
  ]) || (reserveLike && includesAny(text, ["vazhnee rezerv", "imenno pod rezerv"]))
    ? true
    : null;

  return {
    preferBudget: preferBudget === true ? true : preferPremium === true ? false : null,
    preferPremium: preferPremium === true ? true : preferBudget === true ? false : null,
    needsQuiet,
  };
}

function isGeneratorPowerBandQuestion(text: string): boolean {
  const powerMentions = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:kvt|kw|vt|w)/g)];
  const multiplePowerMentions = powerMentions.length >= 2;

  return (
    multiplePowerMentions &&
    (text.includes("?") ||
      includesAny(text, [
        "v kakuyu storonu smotret",
        "hvatit za glaza",
        "ne hochu kupit slab",
        "potom pozhalet",
        "vprityk",
      ]))
  );
}

export function extractCriteriaForCategory(text: string, category: ChatCategory, store: CatalogStore): Partial<SearchCriteria> {
  const normalizedText = normalizeText(text);
  const power = extractPower(text);
  const weight = extractWeightKg(text);
  const budget = extractBudget(text);
  const brands = detectBrands(normalizedText);
  const fuels = detectFuelPreferences(normalizedText, category);
  const applications = detectApplications(normalizedText);
  const loadEstimate = category === "generator" || includesAny(normalizedText, ["generator", "elektrostanc", "dacha", "dom", "garazh", "rezerv", "nasos", "lampoch", "usb"])
    ? estimateGeneratorLoad(text)
    : null;
  const ignoreExplicitGeneratorPower = category === "generator" && isGeneratorPowerBandQuestion(normalizedText);
  const preferences = detectPreferenceSignals(normalizedText, category, applications);
  const pumpDetailsConfirmed = detectPumpDetailsConfirmed(normalizedText, category);

  const patch: Partial<SearchCriteria> = {
    brands,
    fuels,
    applications,
    materials: detectMaterials(normalizedText),
    surfaces: detectSurfaces(normalizedText),
    mentionedModels: detectMentionedModels(normalizedText, store),
    partNumbers: detectPartNumbers(normalizedText),
    equipmentModels: detectEquipmentModelHints(normalizedText, brands),
    partDescriptionHints: detectSparePartDescriptionHints(normalizedText),
    applianceSummary: loadEstimate?.summary || [],
    applianceItems: loadEstimate?.appliances || [],
    applianceKnowledgeNotes: [],
    targetPowerKw: ignoreExplicitGeneratorPower ? null : power.target,
    minPowerKw: ignoreExplicitGeneratorPower ? null : power.min,
    maxPowerKw: ignoreExplicitGeneratorPower ? null : power.max,
    estimatedRunningKw: loadEstimate ? Number((loadEstimate.totalRunningWatts / 1000).toFixed(2)) : null,
    estimatedPeakKw: loadEstimate ? Number((loadEstimate.totalPeakWatts / 1000).toFixed(2)) : null,
    recommendedPowerKw: loadEstimate?.recommendedComfortKw || null,
    targetWeightKg: weight.target,
    minWeightKg: weight.min,
    maxWeightKg: weight.max,
    targetDepthMm: extractDepthMm(text),
    targetDiameterMm: extractDiameterMm(text),
    preferBudget: preferences.preferBudget,
    preferPremium: preferences.preferPremium,
    simultaneousLoadConfirmed: detectSimultaneousLoadConfirmed(text),
    needsAutostart: detectAutostartNeed(normalizedText),
    pumpDetailsConfirmed,
    compatibilityRequested: detectCompatibilityRequested(normalizedText, category),
  };

  if (budget.detected) {
    patch.budgetMin = budget.min;
    patch.budgetMax = budget.max;
    // When buyer sets an explicit max budget, treat it as "prefer budget" for sorting
    if (budget.max !== null && patch.preferBudget !== false) {
      patch.preferBudget = true;
    }
  }

  if (category === "spare_parts" && !patch.partDescriptionHints?.length && hasSparePartKeyword(normalizedText)) {
    patch.partDescriptionHints = tokenize(normalizedText).filter((token) => token.length >= 4).slice(0, 2);
  }

  if (category === "generator" && patch.targetPowerKw === null && loadEstimate?.recommendedComfortKw) {
    patch.targetPowerKw = loadEstimate.recommendedComfortKw;
  }

  if (category === "generator" && patch.minPowerKw === null && loadEstimate?.recommendedMinKw) {
    patch.minPowerKw = loadEstimate.recommendedMinKw;
  }

  if (category === "generator" && patch.maxPowerKw === null && loadEstimate?.recommendedComfortKw) {
    patch.maxPowerKw = Number((loadEstimate.recommendedComfortKw <= 3.5 ? loadEstimate.recommendedComfortKw + 1.2 : loadEstimate.recommendedComfortKw + 2).toFixed(1));
  }

  if (preferences.needsQuiet === true || includesAny(normalizedText, ["tih", "ne shum", "potishe"])) patch.needsQuiet = true;
  if (includesAny(normalizedText, ["perenos", "legk", "mobil", "s soboy"])) patch.needsPortable = true;
  if (
    includesAny(normalizedText, [
      "rezerv",
      "otklyuch",
      "avariyn",
      "na sluchay otklyucheniya",
      "pri otklyuchenii",
      "rezervnoe pitanie",
    ])
  ) {
    patch.needsReserve = true;
  }
  if ((category === "generator" && detectGeneratorUsbNeed(normalizedText)) || normalizedText.includes("usb")) patch.needsUsbOutput = true;
  if (loadEstimate?.needsUsbOutput) patch.needsUsbOutput = true;
  const explicitInverterNeed = detectExplicitInverterNeed(normalizedText);
  if (explicitInverterNeed !== null) patch.needsInverter = explicitInverterNeed;
  const explicitAvrNeed = detectExplicitAvrNeed(normalizedText);
  if (explicitAvrNeed !== null) patch.needsAvr = explicitAvrNeed;
  if (normalizedText.includes("kozhuh")) patch.wantsCanopy = true;
  if (normalizedText.includes("konteyner")) patch.wantsContainer = true;

  const explicitlyNotThreePhase = includesAny(normalizedText, ["ne trehfaz", "ne 380"]);

  if (!explicitlyNotThreePhase && includesAny(normalizedText, ["380", "trehfaz"])) {
    patch.phases = 3;
    patch.voltage = 380;
    patch.voltageConfirmed = true;
  } else if (includesAny(normalizedText, ["220", "odnofaz"])) {
    patch.phases = 1;
    patch.voltage = 220;
    patch.voltageConfirmed = true;
  } else if (category === "generator" && includesAny(normalizedText, ["dom", "dach", "garazh", "rezerv", "lampoch", "holodilnik", "nasos", "usb", "magazin", "kassa", "kondicion", "split"])) {
    patch.phases = 1;
    patch.voltage = 220;
    patch.voltageConfirmed = true;
  }

  if (
    category === "generator" &&
    (loadEstimate?.householdScenario || (!!loadEstimate && loadEstimate.recommendedComfortKw <= 4.5 && !patch.applications?.includes("stroyka")))
  ) {
    if (!patch.applications?.includes("rezerv")) {
      patch.needsPortable ??= true;
    }
    patch.needsQuiet ??= patch.needsUsbOutput ? true : patch.needsQuiet;
  }

  if (category === "generator" && patch.needsUsbOutput === true) {
    patch.needsInverter ??= true;
    patch.phases ??= 1;
    patch.voltage ??= 220;
  }

  if (category === "plate") {
    if (includesAny(normalizedText, ["revers", "reversiv"])) patch.needsReversible = true;
    if (includesAny(normalizedText, ["pryamohod", "ne revers"])) patch.wantsStraightPlate = true;
  }

  if (category === "cutter") {
    if (includesAny(normalizedText, ["ruchn", "benzorez"])) patch.wantsHandheld = true;
    if (includesAny(normalizedText, ["shvonarez", "telezh"])) patch.wantsFloorSaw = true;
  }

  if (category === "rebar") {
    if (normalizedText.includes("gibk")) patch.productMode = "bend";
    if (normalizedText.includes("rezk")) patch.productMode = "cut";
  }

  return patch;
}

export function analyzeMessage(message: string, session: SessionData, store: CatalogStore): MessageAnalysis {
  const normalizedMessage = normalizeText(message);
  const intent = detectIntentFromRawMessage(message) || detectIntent(normalizedMessage);
  const explicitCategory = detectExplicitCategoryCue(normalizedMessage);
  const keywordCategory = detectCategoryFromKeywords(normalizedMessage);
  const catalogCategory = detectCategoryFromCatalog(normalizedMessage, store);

  let category: ChatCategory = explicitCategory || "general";
  let usesStickyCategory = false;

  if (!explicitCategory) {
    if (keywordCategory.score >= catalogCategory.score && keywordCategory.score > 0) {
      category = keywordCategory.category;
    } else if (catalogCategory.score > 0) {
      // Catalog-only detection is a weak signal: don't override an established sticky context
      if (session.stickyCategory === "general") {
        category = catalogCategory.category;
      }
      // When sticky is set, leave category as "general" — shouldUseStickyCategory or the
      // general-to-sticky fallback below will restore the correct domain
    }
  }

  if (
    shouldUseStickyCategory(normalizedMessage, intent, explicitCategory, category, session)
  ) {
    category = session.stickyCategory;
    usesStickyCategory = true;
  }

  if (category === "general" && isShortFollowUp(normalizedMessage) && session.stickyCategory !== "general") {
    category = session.stickyCategory;
    usesStickyCategory = true;
  }

  if (category === "general" && isContextualFollowUp(normalizedMessage) && session.stickyCategory !== "general") {
    category = session.stickyCategory;
    usesStickyCategory = true;
  }

  if (category === "general" && intent === "refine_search" && session.stickyCategory !== "general") {
    category = session.stickyCategory;
    usesStickyCategory = true;
  }

  const topicScope = detectTopicScope(message, intent, category, session.stickyCategory);

  return {
    rawMessage: message,
    normalizedMessage,
    intent,
    category,
    topicScope,
    usesStickyCategory,
    criteriaPatch: extractCriteriaForCategory(message, category, store),
  };
}
